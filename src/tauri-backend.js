import { monotonic } from './tt-timing.js';
import { isUuid, sha256 } from './identity.js';
import { selectedCollection } from './solo-target.js';
import { API_BASE, NAMESPACE } from './constants.js';
import { fitsPage, pagedStore, DATA as STORAGE_NAMESPACE, EXPIRY as EXPIRY_NAMESPACE } from './tt-pages.js';
import { createTtMaintenance, packableChatSlot } from './tt-maintenance.js';

// This transport is private to the BaiNiao client; it never replaces window.fetch.

const EXPIRY_COMPLETE = 'complete';
// A legacy backend resumes before all r- tables if it sees this cursor.
const EXPIRY_CURSOR = 'expiry-index';
const LOCKS = Symbol.for('qqj.bainiao.tt.locks.v1');
const LISTING_VERSIONS = Symbol.for('qqj.bainiao.tt.listings.v1');
const error = (status, message) => Object.assign(new Error(message), { status });
const abort = signal => { if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError'); };
const encoder = new TextEncoder();
const BATCH_WRITE_LIMIT = 64, BATCH_WRITE_BYTES = 1048576, WRITE_CONCURRENCY = 4;
const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;

// Rust JSON maps may reorder object fields. Upstream fingerprints include their
// insertion order, so carry the complete JS serialization across the native ABI.
const encodeSlot = slot => ({ format: 'qqj-tt-json-v2', serialized: JSON.stringify(slot) });
function decodeSlot(value) {
  if (value?.format !== 'qqj-tt-json-v2') return { slot: value, legacy: true };
  if (typeof value.serialized !== 'string') throw error(500, 'Invalid stored serialization');
  try { return { slot: JSON.parse(value.serialized), legacy: false }; }
  catch { throw error(500, 'Invalid stored serialization'); }
}

async function recoverLegacyIndex(record) {
  if (record?.schemaVersion !== 3 || record.recordType !== 'index' || !Array.isArray(record.entries)) return;
  const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  if (!record.entries.every(entry => exactKeys(entry, ['key', 'refs']) && Array.isArray(entry.refs)
    && entry.refs.every(ref => exactKeys(ref, ['recordType', 'recordId', 'itemId'])))) return;
  const entries = record.entries.map(entry => ({ key: entry.key, refs: entry.refs.map(ref => ({
    recordType: ref.recordType, recordId: ref.recordId, itemId: ref.itemId,
  })) }));
  // Only restore the known upstream field order when the ORIGINAL checksum
  // matches. Never replace a fingerprint, ID, value, or array order to force it.
  if (`sha256:${await sha256(JSON.stringify([record.kind, record.shard, entries]))}` === record.contentFingerprint) record.entries = entries;
}

function abortable(operation, signal) {
  if (!signal) return operation();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(operation).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function isTauriStorageSegment(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && encoder.encode(value).length <= 512
    && value !== '.' && value !== '..' && !/[/\\\u0000-\u001f\u007f]/u.test(value);
}

function segment(value) {
  if (!isTauriStorageSegment(value)) throw error(400, 'Invalid record key');
  return value;
}
function revision(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw error(400, 'Invalid expectedRevision');
  return value;
}
function envelope(value) {
  if (!value || value.schemaVersion !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1
    || typeof value.generationId !== 'string' || typeof value.createdAt !== 'string'
    || typeof value.updatedAt !== 'string' || !Object.hasOwn(value, 'data')) throw error(500, 'Invalid stored envelope');
  return value;
}

// The FIFO remains shared across clients. Keep just the outstanding operation
// classes and their phase, never request bodies, table names or record keys.
const queueTrace = Symbol.for('qqj.bainiao.tt.queueTrace.v1');
const batchSources = new Set(['foundation', 'open', 'commit', 'time', 'vectorQuery', 'vectorUpdate', 'vectorCopy', 'transfer', 'listing']);
const batchTypes = new Set(['floor', 'floorMemory', 'index', 'entity', 'stateDelta', 'currentState', 'baseline', 'mixed', 'openingMetadata']);
function trackQueue(queues, name, kind, mark, readType, batch) {
  const all = queues[queueTrace] ??= new Map();
  if (!all.has(name)) all.set(name, new Set());
  const line = all.get(name);
  const entry = { kind, readType, batch, phase: 'queued', at: monotonic() };
  const ahead = mode => {
    // Index queries need just the first operation, even with a long backlog.
    if (mode === 'frontKind') {
      const front = line.values().next().value;
      if (!front || front === entry) return 'empty';
      if (front.readType === 'time' || front.batch?.source === 'time') return 'timeRead';
      return front.kind;
    }
    const counts = {}, readTypes = {}, batches = [];
    let first = null;
    for (const item of line) {
      if (item === entry) break;
      counts[item.kind] = (counts[item.kind] ?? 0) + 1;
      if (item.kind === 'read' && item.readType) readTypes[item.readType] = (readTypes[item.readType] ?? 0) + 1;
      if (item.kind === 'batchRead' && batches.length < 4) {
        // Share the queue with older clients. Never copy a caller's raw label or keys.
        const { source, size, type } = item.batch ?? {};
        batches.push({ source: batchSources.has(source) ? source : 'other',
          ...(batchTypes.has(type) && { type }), size: Number.isInteger(size) && size > 0 && size <= 8 ? size : null,
          phase: item.phase, phaseMs: Math.round(monotonic() - item.at) });
      }
      first ??= { kind: item.kind, phase: item.phase, phaseMs: Math.round(monotonic() - item.at) };
    }
    return { counts, first, ...(counts.read && { readTypes }), ...(batches.length && { batches }) };
  };
  line.add(entry);
  mark?.('queued', ahead);
  return {
    phase(phase) {
      entry.phase = phase;
      entry.at = monotonic();
      mark?.(phase);
    },
    done() {
      line.delete(entry);
      if (!line.size) all.delete(name);
    },
  };
}
// Only the last people GET can admit an opening root and one identical
// pre-grant GET. Any intervening operation changes the queue tail. No values
// survive this lock and no request may run before the browser grants it.
const peopleReads = new WeakMap();
async function locked(globalRef, name, action, kind = 'maintenance', mark, readSignal, readType, batch, pairing) {
  const queues = globalRef[LOCKS] ??= new Map();
  const trace = trackQueue(queues, name, kind, mark, readType, batch);
  const previous = queues.get(name) ?? Promise.resolve();
  const partner = pairing && peopleReads.get(previous);
  if (partner && partner.store === pairing.store && partner.collection === pairing.collection) {
    if (pairing.root && !partner.joined) {
      try {
        trace.phase('dequeued');
        abort(readSignal);
        partner.joined = true;
        const start = async () => {
          abort(readSignal);
          trace.phase('pairedPeople');
          trace.phase('entered');
          return action();
        };
        if (partner.waiting) {
          trace.phase('webLock');
          return await new Promise((resolve, reject) => {
            partner.admit = () => { partner.drain = start().then(resolve, reject); };
            // A rejected Web Lock never invokes its callback.
            partner.pending.catch(reject);
          });
        }
        const joined = start();
        partner.drain = joined.then(() => {}, () => {});
        return await joined;
      } finally { trace.phase('leaving'); trace.done(); }
    }
    if (pairing.people && partner.waiting && !partner.follower && typeof structuredClone === 'function') {
      try {
        abort(readSignal);
        partner.follower = { signal: readSignal };
        trace.phase('sharedPeople');
        const value = await partner.pending;
        abort(readSignal);
        return structuredClone(value);
      } finally { trace.phase('leaving'); trace.done(); }
    }
  }
  const run = async () => {
    trace.phase('entered');
    if (!pairing?.people) {
      try { return await action(); } finally { trace.phase('leaving'); }
    }
    pairing.waiting = false;
    peopleReads.set(settled, pairing);
    try {
      pairing.admit?.();
      // Each caller still races its own abort in fetch(). Skip the underlying
      // read only when neither participant needs it anymore.
      const sharedSignal = pairing.follower && {
        get aborted() { return readSignal?.aborted && pairing.follower.signal?.aborted; },
      };
      return await action(sharedSignal);
    } finally {
      peopleReads.delete(settled);
      if (pairing.drain) await pairing.drain;
      trace.phase('leaving');
    }
  };
  const pending = previous.catch(() => {}).then(() => {
    trace.phase('dequeued');
    if (readSignal) abort(readSignal);
    if (globalRef.navigator?.locks?.request) {
      trace.phase('webLock');
      if (pairing?.people) {
        pairing.waiting = true;
        pairing.pending = pending;
        peopleReads.set(settled, pairing);
      }
      return globalRef.navigator.locks.request(name, run);
    }
    return run();
  });
  const settled = pending.then(() => {}, () => {}).finally(() => {
    if (pairing?.people) peopleReads.delete(settled);
    trace.done();
    if (queues.get(name) === settled) queues.delete(name);
  });
  queues.set(name, settled);
  return pending;
}

export function isTauriTavern(globalRef = globalThis) {
  return Boolean(globalRef.__TAURITAVERN__ || globalRef.__TAURITAVERN_MAIN_READY__);
}

export function createTauriBackendFetch({ globalRef = globalThis, writePages = true, labAdapter = null } = {}) {
  if (labAdapter && globalRef === globalThis) throw new Error('TT storage labs require an isolated host');
  const listingVersions = globalRef[LISTING_VERSIONS] ??= new WeakMap();
  let trashSweep = null;
  let expirySweep = null;
  const ready = async () => {
    await (globalRef.__TAURITAVERN__?.ready ?? globalRef.__TAURITAVERN_MAIN_READY__);
    const store = globalRef.__TAURITAVERN__?.api?.extension?.store;
    for (const method of ['tryGetJson', 'setJson', 'deleteJson', 'listKeys', 'listTables']) {
      if (typeof store?.[method] !== 'function') throw new Error('TT 本地存储接口不可用，请确认 TauriTavern 版本并重启应用');
    }
    return labAdapter ? labAdapter(pagedStore(store), store) : pagedStore(store);
  };
  const options = (table, key) => ({ namespace: STORAGE_NAMESPACE, table, key });
  const tableFor = async (namespace, collection) => `r-${await sha256(JSON.stringify([namespace, collection]))}`;
  const keyFor = labAdapter?.keyFor ?? (async recordId => `r-${await sha256(recordId)}`);
  const expiryOptions = (table, key) => ({ namespace: EXPIRY_NAMESPACE, table, key });
  const expiryPrefix = timestamp => String(Math.max(0, timestamp)).padStart(16, '0');
  async function insertOne(store, entry, signal, single) {
    const failures = await store.insert([entry], () => abort(signal), single);
    if (failures.has(entry.key)) throw failures.get(entry.key);
  }
  async function indexTrash(store, indexTable, table, key, items, signal, collection) {
    const times = new Set(items.map(item => Date.parse(item.expiresAt)).filter(Number.isFinite));
    if (!times.size) return;
    const locator = await keyFor(`${table}:${key}`);
    for (const time of times) {
      abort(signal);
      const o = expiryOptions(indexTable, `${expiryPrefix(time)}-${locator}`);
      const entry = { ...o, value: { table, key } };
      if (writePages && store.insert && collection?.startsWith('chat-') && isUuid(collection.slice(5))) {
        const prior = await store.tryGetJson(o);
        if (prior?.found === false) await insertOne(store, entry, signal);
        else if (prior?.found !== true || prior.value?.table !== table || prior.value?.key !== key)
          throw error(500, 'Invalid expiry locator');
      } else await store.setJson(entry);
    }
  }
  const validateSlot = (value, namespace, collection, recordId) => {
    if (!value || value.format !== 'qqj-tt-record-v1' || value.namespace !== namespace
      || (collection !== undefined && value.collection !== collection)
      || (recordId !== undefined && value.recordId !== recordId) || !Array.isArray(value.trash)
      || !Object.hasOwn(value, 'current')) throw error(500, 'Invalid stored record');
    segment(value.collection); segment(value.recordId);
    if (value.current !== null) envelope(value.current);
    for (const item of value.trash) {
      envelope(item?.envelope);
      if (item.namespace !== value.namespace || item.collection !== value.collection || item.recordId !== value.recordId
        || item.trashId !== `${item.envelope.generationId}-${item.envelope.revision}`) throw error(500, 'Invalid trash record');
    }
    return value;
  };
  const unpack = async (value, namespace, collection, recordId) => {
    const decoded = decodeSlot(value);
    const slot = validateSlot(decoded.slot, namespace, collection, recordId);
    if (decoded.legacy) {
      await recoverLegacyIndex(slot.current?.data);
      for (const item of slot.trash) await recoverLegacyIndex(item.envelope.data);
    }
    return slot;
  };
  const read = async (store, table, key, namespace, collection, recordId, readWindow, mark, meter, readSignal) => {
    // A root is always a standalone publication marker. Never read an
    // unrelated page or enumerate a directory to check its revision.
    const source = recordId === 'v3-root' && store.direct ? store.direct : store;
    let result;
    mark?.('nativeStart');
    if (readSignal) abort(readSignal);
    try {
      result = (readWindow || meter) && source === store
        ? await source.tryGetJson(options(table, key), readWindow, meter)
        : await source.tryGetJson(options(table, key));
    } finally { mark?.('nativeEnd'); }
    if (readSignal) abort(readSignal);
    if (result?.found === false) return null;
    if (result?.found !== true) throw error(500, 'Invalid storage response');
    return unpack(result.value, namespace, collection, recordId);
  };
  async function sweepSlot(store, namespace, table, key, signal, { buildTable = null, cutoff } = {}) {
    let slot;
    try {
      const entry = await store.tryGetJson(options(table, key));
      abort(signal);
      if (entry?.found === false) return { deleted: 0, failed: 0 };
      if (entry?.found !== true) throw error(500, 'Invalid storage response');
      const { slot: decoded, legacy } = decodeSlot(entry.value);
      if (decoded?.namespace !== namespace) return { deleted: 0, failed: 0 };
      slot = validateSlot(decoded, namespace);
      if (key !== await keyFor(slot.recordId) || table !== await tableFor(namespace, slot.collection)) {
        throw error(500, 'Stored record identity mismatch');
      }
      if (legacy) {
        await recoverLegacyIndex(slot.current?.data);
        for (const item of slot.trash) await recoverLegacyIndex(item.envelope.data);
      }
    } catch (failure) {
      if (signal?.aborted || failure?.name === 'AbortError') throw failure;
      return { deleted: 0, failed: 1 };
    }
    let failed = 0;
    const expired = [], retained = [];
    const expiresThrough = cutoff ?? Date.now();
    for (const item of slot.trash) {
      const expiresAt = Date.parse(item.expiresAt);
      if (!Number.isFinite(expiresAt)) { failed += 1; retained.push(item); }
      else if (expiresAt <= expiresThrough) expired.push(item);
      else retained.push(item);
    }
    try {
      if (buildTable && retained.length) await indexTrash(store, buildTable, table, key, retained, signal, slot.collection);
    } catch (failure) {
      if (signal?.aborted || failure?.name === 'AbortError') throw failure;
      failed += 1;
    }
    if (!expired.length) return { deleted: 0, failed };
    const nextSlot = { ...slot, trash: retained };
    abort(signal);
    try {
      if (nextSlot.current || nextSlot.trash.length) await store.setJson({ ...options(table, key), value: encodeSlot(nextSlot) });
      else await store.deleteJson(options(table, key));
      return { deleted: expired.length, failed };
    } catch { return { deleted: 0, failed: failed + expired.length }; }
  }
  const emptySlot = (namespace, collection, recordId) => ({ format: 'qqj-tt-record-v1', namespace, collection, recordId, current: null, trash: [] });
  const saveSlot = async (store, table, key, existing, namespace, collection, recordId, body, signal, stage, ttCoreProof, mark, readWindow) => {
    const slot = existing ?? emptySlot(namespace, collection, recordId);
    const expected = revision(body?.expectedRevision), actual = slot.current?.revision ?? 0;
    if (actual !== expected) throw error(409, 'Revision conflict');
    if (!Object.hasOwn(body, 'data') || actual === Number.MAX_SAFE_INTEGER) throw error(400, 'Invalid record data or revision');
    const timestamp = new Date().toISOString();
    const generationId = slot.current?.generationId ?? globalRef.SillyTavern?.getContext?.()?.uuidv4?.() ?? globalRef.crypto?.randomUUID?.();
    if (!generationId) throw error(500, 'UUID unavailable');
    slot.current = { schemaVersion: 1, revision: actual + 1, generationId,
      createdAt: slot.current?.createdAt ?? timestamp, updatedAt: timestamp, data: body.data };
    // Optional, fixed-size evidence on the current root only. Do not copy it
    // from an earlier revision, write derived rows or add a storage key.
    if (recordId === 'v3-root' && typeof ttCoreProof === 'string' && /^v1:[0-9a-f]{64}$/.test(ttCoreProof)) {
      slot.current.coreProof = ttCoreProof;
    }
    abort(signal);
    // A persisted empty slot or one with archived generations still owns its
    // address. Only a real native miss is eligible for automatic placement.
    const fresh = existing === null;
    const entry = { ...options(table, key), value: encodeSlot(slot) };
    if (mark) {
      mark('beforeWrite');
      abort(signal);
      mark('writeStart');
    }
    if (fresh) listingVersions.set(store.versionOwner ?? store, {});
    if (fresh && writePages && store.insert && packableChatSlot(slot) && fitsPage(entry)) {
      if (stage) stage(entry);
      else {
        if (readWindow) mark('packedInsert');
        await insertOne(store, entry, signal, readWindow ? { readWindow, mark } : null);
      }
    } else if (fresh && readWindow && store.direct) {
      // Absence was checked above in the same lock. A standalone oversized
      // checkpoint does not need a second directory scan.
      mark('beforeNativePut');
      abort(signal);
      mark('nativePutStart');
      await store.direct.setJson(entry);
      mark('nativePutEnd');
    } else if (slot.recordId === 'v3-root' && store.direct) await store.direct.setJson(entry);
    else await store.setJson(entry);
    mark?.('writeEnd');
    return slot.current;
  };
  const dispatch = async (url, init) => {
    if (typeof url !== 'string' || !url.startsWith(`${API_BASE}/v1/`)) throw error(400, 'Unsupported local backend URL');
    const parts = url.slice(`${API_BASE}/v1/`.length).split('/').map(value => {
      try { return decodeURIComponent(value); } catch { throw error(400, 'Invalid URL'); }
    });
    const method = init.method ?? 'GET';
    const signal = init.signal;
    abort(signal);
    const adapter = await ready();
    // No packed files outside UUID chat tables. Keep the direct backend for
    // ordinary collections (including identity bindings) and injected clients.
    const recordRoute = parts[0] === 'records' || parts[0] === 'record-batch';
    const store = recordRoute && !(parts[1] === NAMESPACE && parts[2]?.startsWith('chat-') && isUuid(parts[2].slice(5)))
      ? adapter.direct : adapter;
    abort(signal);
    if (parts.length === 1 && parts[0] === 'health' && method === 'GET') {
      await store.listTables({ namespace: STORAGE_NAMESPACE });
      return { ok: true, plugin: { id: 'st-bainiaodata', name: 'Bainiao Data (TT)', version: '0.1.0-tt.3' },
        api: { current: 1, supported: [1] }, storage: { scope: 'tauritavern-data-root', envelopeSchemaVersion: 1 },
        capabilities: { records: true, recordList: true, recordBatchRead: true, recordBatchWrite: true, optimisticRevision: true, atomicReplace: true, trash: true,
          trashRestore: true, permanentDelete: true, trashGc: true, pagination: false, batchTransactions: false },
        adapter: { version: 3, revisionScope: 'single-app-runtime' } };
    }
    const namespace = segment(parts[1]);
    if (namespace === 'system-trash') throw error(400, 'Reserved namespace');
    const lockName = `${STORAGE_NAMESPACE}:${namespace}`;
    if (parts[0] === 'records' && parts.length === 3 && method === 'GET') {
      const records = [];
      // Release the shared queue between native records so other chats can load.
      for await (const record of fetch.iterRecords(namespace, segment(parts[2]), { signal })) records.push(record);
      return records.sort((a, b) => a.recordId.localeCompare(b.recordId));
    }
    if (parts[0] === 'record-batch' && parts.length === 3) {
      if (method === 'PUT') {
        if (typeof init.body !== 'string' || encoder.encode(init.body).length > BATCH_WRITE_BYTES) throw error(400, 'Batch exceeds 1MiB');
        let body;
        try { body = JSON.parse(init.body); } catch { throw error(400, 'Invalid JSON'); }
        if (!Array.isArray(body?.records) || body.records.length < 1 || body.records.length > BATCH_WRITE_LIMIT) throw error(400, 'Invalid batch');
        const collection = segment(parts[2]);
        const records = body.records.map(item => {
          if (!item || !Object.hasOwn(item, 'data')) throw error(400, 'Invalid record data');
          return { recordId: segment(item.recordId), expectedRevision: revision(item.expectedRevision), data: item.data };
        });
        if (new Set(records.map(item => item.recordId)).size !== records.length) throw error(400, 'Duplicate record ID');
        return locked(globalRef, lockName, async () => {
          abort(signal);
          const table = await tableFor(namespace, collection), results = new Array(records.length);
          const inserts = new Map();
          let cursor = 0;
          async function worker() {
            while (cursor < records.length) {
              abort(signal);
              const index = cursor++, item = records[index];
              try {
                const key = await keyFor(item.recordId);
                abort(signal);
                const slot = await read(store, table, key, namespace, collection, item.recordId);
                abort(signal);
                results[index] = { recordId: item.recordId, status: 200, envelope: await saveSlot(store, table, key, slot, namespace, collection, item.recordId, item, signal,
                  entry => inserts.set(index, entry)) };
              } catch (cause) {
                abort(signal);
                const status = [400, 409].includes(cause?.status) ? cause.status : 500;
                results[index] = { recordId: item.recordId, status, error: status === 409 ? 'revision_conflict' : 'storage_error',
                  message: status === 409 ? 'Revision conflict' : 'Unable to save record' };
              }
            }
          }
          // Submitted native writes cannot be cancelled; drain every worker before releasing the namespace queue.
          const workers = await Promise.allSettled(Array.from({ length: Math.min(WRITE_CONCURRENCY, records.length) }, worker));
          abort(signal);
          const failed = workers.find(item => item.status === 'rejected');
          if (failed) throw failed.reason;
          if (inserts.size) {
            const staged = [...inserts].sort(([a], [b]) => a - b);
            const failures = await store.insert(staged.map(([, entry]) => entry), () => abort(signal));
            for (const [index, entry] of staged) if (failures.has(entry.key)) {
              results[index] = { recordId: records[index].recordId, status: 500, error: 'storage_error', message: 'Unable to save record' };
            }
          }
          return results;
        }, 'batchPut');
      }
      if (method !== 'POST') throw error(405, 'Unsupported method');
      let body;
      try { body = JSON.parse(init.body); } catch { throw error(400, 'Invalid JSON'); }
      if (!Array.isArray(body?.recordIds) || body.recordIds.length < 1 || body.recordIds.length > 64) throw error(400, 'Invalid recordIds');
      const ids = body.recordIds.map(segment), collection = segment(parts[2]);
      const table = await tableFor(namespace, collection), results = new Array(ids.length);
      const mixed = init.ttBatch?.types;
      const fast = namespace === NAMESPACE && (selectedCollection(collection) || (mixed && collection.startsWith('chat-') && isUuid(collection.slice(5))));
      const order = ids.map((_, i) => i);
      const hashes = fast ? await Promise.all(ids.map(keyFor)) : null;
      if (fast) {
        order.sort((a, b) => compareText(hashes[a], hashes[b]));
        store.groupReadWindow?.(STORAGE_NAMESPACE, table, hashes, order);
      }
      for (let start = 0; start < ids.length; start += 8) {
        abort(signal);
        const meter = init.ttBatch?.window();
        // Let queued roots/writes run between groups, never during native reads.
        await locked(globalRef, lockName, async () => {
          abort(signal);
          const readWindow = fast ? new Map() : null;
          const workers = await Promise.allSettled(order.slice(start, start + 8).map(async index => {
            abort(signal);
            const recordId = ids[index];
            try {
              const key = hashes?.[index] ?? await keyFor(recordId);
              abort(signal);
              const trace = mixed ? { issue: page => meter.issue(page, mixed[index]), returned: meter.returned } : meter;
              const slot = await read(store, table, key, namespace, collection, recordId, readWindow, index === 0 ? init.ttTimeMark : null, trace, signal);
              abort(signal);
              results[index] = slot?.current ? { recordId, status: 200, envelope: slot.current }
                : { recordId, status: 404, error: 'not_found', message: 'Record not found' };
            } catch {
              abort(signal);
              results[index] = { recordId, status: 500, error: 'storage_error', message: 'Unable to read record' };
            }
          }));
          // Submitted reads must all finish before a copying write can enter.
          abort(signal);
          const failed = workers.find(worker => worker.status === 'rejected');
          if (failed) throw failed.reason;
        }, 'batchRead', meter?.mark ?? init.ttTimeMark, signal, null, { source: init.ttBatchSource, type: init.ttBatchType, size: Math.min(8, ids.length - start) });
      }
      return results;
    }
    const collectExpired = parts[0] === 'trash' && parts.length === 3 && parts[2] === 'collect-expired';
    if (collectExpired) {
      if (method !== 'POST') throw error(405, 'Unsupported method');
      let body;
      try { body = JSON.parse(init.body); } catch { throw error(400, 'Invalid JSON'); }
      const limit = body?.limit ?? 32;
      const cursor = body?.cursor ?? null;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw error(400, 'Invalid collection limit');
      if (cursor !== null && (!cursor || typeof cursor !== 'object' || Array.isArray(cursor))) throw error(400, 'Invalid collection cursor');
      let afterTable = cursor === null ? null : segment(cursor.table);
      let afterKey = cursor === null ? null : segment(cursor.key);
      const scanId = body?.scanId == null ? null : segment(body.scanId);
      const rebuildIndex = cursor === null && body?.expiryIndex === 'rebuild';
      const indexTable = (body?.expiryIndex === true || rebuildIndex) && scanId !== null ? await keyFor(namespace) : null;
      let buildingIndex = Boolean(indexTable && (cursor === null || cursor.buildingExpiryIndex === true));
      if (indexTable && (cursor === null || afterTable === EXPIRY_CURSOR)) {
        // The cached sweep and the due list are shared state; only touch them under the lock.
        const cached = await locked(globalRef, lockName, async () => {
          abort(signal);
          let indexed = expirySweep;
          expirySweep = null;
          if (!indexed || indexed.store !== store || indexed.scanId !== scanId
            || indexed.table !== indexTable || indexed.afterKey !== afterKey) {
            const keys = await store.listKeys(expiryOptions(indexTable));
            abort(signal);
            if (!Array.isArray(keys)) throw error(500, 'Invalid expiry index listing');
            indexed = null;
            if (keys.includes(EXPIRY_COMPLETE) && rebuildIndex) {
              await store.deleteJson(expiryOptions(indexTable, EXPIRY_COMPLETE));
            } else if (keys.includes(EXPIRY_COMPLETE)) {
              const cutoff = Date.now();
              const dueThrough = expiryPrefix(cutoff);
              const due = keys.filter(key => key !== EXPIRY_COMPLETE && (afterKey === null || compareText(key, afterKey) > 0)
                && compareText(key.slice(0, 16), dueThrough) <= 0).sort(compareText);
              indexed = { store, scanId, table: indexTable, cutoff, due, start: 0 };
            }
          }
          return indexed;
        });
        if (cached) {
          const { due, start, cutoff } = cached;
          const checked = new Map();
          let scanned = 0, deleted = 0, failed = 0;
          // Each due entry gets its own lock window so foreground writes can interleave.
          for (const key of due.slice(start, start + limit)) {
            const outcome = await locked(globalRef, lockName, async () => {
              abort(signal);
              scanned += 1;
              let entry;
              try {
                if (/^\d{16}-r-[a-f\d]{64}$/u.test(key)) entry = await store.tryGetJson(expiryOptions(indexTable, key));
              } catch (failure) {
                if (signal?.aborted || failure?.name === 'AbortError') throw failure;
              }
              abort(signal);
              const { table, key: recordKey } = entry?.value ?? {};
              if (entry?.found !== true || !/^r-[a-f\d]{64}$/u.test(table) || !/^r-[a-f\d]{64}$/u.test(recordKey)) {
                // The records still hold the truth. A damaged index must be rebuilt.
                await store.deleteJson(expiryOptions(indexTable, EXPIRY_COMPLETE));
                await store.deleteJson(expiryOptions(indexTable, key));
                return { damaged: true, result: { scanned, deleted, failed: failed + 1, nextCursor: null, complete: true } };
              }
              const address = `${table}:${recordKey}`;
              if (!checked.has(address)) {
                const result = await sweepSlot(store, namespace, table, recordKey, signal, { cutoff });
                checked.set(address, result);
                deleted += result.deleted;
                failed += result.failed;
              }
              if (!checked.get(address).failed) {
                abort(signal);
                try { await store.deleteJson(expiryOptions(indexTable, key)); }
                catch { failed += 1; }
              }
              return null;
            });
            if (outcome) return outcome.result;
          }
          const complete = due.length <= start + limit;
          const nextCursor = complete ? null : { table: EXPIRY_CURSOR, key: due[start + limit - 1] };
          if (!complete) {
            await locked(globalRef, lockName, async () => {
              abort(signal);
              expirySweep = { ...cached, afterKey: nextCursor.key, start: start + limit };
            });
          }
          return { scanned, deleted, failed, nextCursor, complete };
        }
        if (afterTable === EXPIRY_CURSOR) {
          afterTable = null;
          afterKey = null;
          buildingIndex = true;
        }
      }
      // Enumerate once, then sweep every slot in its own lock window.
      const scanState = await locked(globalRef, lockName, async () => {
        abort(signal);
        const version = listingVersions.get(store);
        const previous = trashSweep;
        trashSweep = null;
        const resumed = scanId !== null && previous?.scanId === scanId && previous.store === store
          && previous.namespace === namespace && previous.version === version
          && previous.cursor.table === afterTable && previous.cursor.key === afterKey;
        let tables, startTable = 0, startKey = 0;
        if (resumed) {
          tables = previous.tables;
          startTable = previous.tableIndex;
          startKey = previous.keyIndex;
        } else {
          const listedTables = await store.listTables({ namespace: STORAGE_NAMESPACE });
          abort(signal);
          if (!Array.isArray(listedTables)) throw error(500, 'Invalid storage listing');
          tables = [...listedTables].map(segment).sort(compareText);
        }
        return { version, previous, resumed, tables, startTable, startKey };
      });
      const { version, previous, resumed, tables, startTable, startKey } = scanState;
      let scanned = 0, deleted = 0, failed = 0, nextCursor = null, hasMore = false, continuation = null;
      outer: for (let tableIndex = startTable; tableIndex < tables.length; tableIndex += 1) {
        const table = tables[tableIndex];
        if (afterTable !== null && compareText(table, afterTable) < 0) continue;
        let keys;
        if (resumed && tableIndex === startTable) {
          keys = previous.keys;
        } else {
          keys = await locked(globalRef, lockName, async () => {
            abort(signal);
            const listedKeys = await store.listKeys({ namespace: STORAGE_NAMESPACE, table });
            abort(signal);
            if (!Array.isArray(listedKeys)) throw error(500, 'Invalid storage listing');
            return [...listedKeys].map(segment).sort(compareText);
          });
        }
        for (let keyIndex = tableIndex === startTable ? startKey : 0; keyIndex < keys.length; keyIndex += 1) {
          const key = keys[keyIndex];
          if (!resumed && table === afterTable && compareText(key, afterKey) <= 0) continue;
          if (scanned >= limit) {
            hasMore = true;
            if (scanId !== null) continuation = {
              scanId, store, namespace, version, cursor: nextCursor, tables, tableIndex, keys, keyIndex,
            };
            break outer;
          }
          const result = await locked(globalRef, lockName, async () => {
            abort(signal);
            return sweepSlot(store, namespace, table, key, signal, { buildTable: buildingIndex ? indexTable : null });
          });
          scanned += 1;
          nextCursor = { table, key };
          deleted += result.deleted;
          failed += result.failed;
        }
      }
      return locked(globalRef, lockName, async () => {
        abort(signal);
        if (buildingIndex) {
          const indexFailed = failed > 0 || cursor?.indexFailed === true;
          if (hasMore) Object.assign(nextCursor, { buildingExpiryIndex: true, indexFailed });
          else if (!indexFailed) await store.setJson({ ...expiryOptions(indexTable, EXPIRY_COMPLETE), value: true });
        }
        // Only enumerate once per sweep; every slot is still read under the lock.
        trashSweep = continuation;
        return { scanned, deleted, failed, nextCursor: hasMore ? nextCursor : null, complete: !hasMore };
      });
    }
    // Native replacement can fall back to copy; reads must still wait for writes.
    const mark = init.ttRootMark ?? init.ttTimeMark ?? init.ttSummaryWriteMark ?? (method === 'GET' ? init.ttShardMark : null);
    const single = !labAdapter && store === adapter && method === 'GET' && parts[0] === 'records'
      && parts.length === 4 && namespace === NAMESPACE;
    const people = single && parts[3] === 'v3-people-workspace';
    const root = single && parts[3] === 'v3-root' && init.ttOpeningRoot === true;
    const pairing = people || root ? { people, root, store, collection: parts[2] } : null;
    // Resolve immutable addresses while waiting for the lock. No native calls
    // or payload reads happen until admission. Do not retain failed lookups.
    const address = single ? Promise.all([tableFor(namespace, segment(parts[2])), keyFor(segment(parts[3]))]) : null;
    address?.catch(() => {});
    return locked(globalRef, lockName, async (readSignal = signal) => {
      abort(readSignal);
      const permanent = parts.length === 5 && parts[4] === 'permanent';
      if (parts[0] === 'records' && ([3, 4].includes(parts.length) || permanent)) {
        if (permanent && method !== 'DELETE') throw error(405, 'Unsupported method');
        const collection = segment(parts[2]);
        const recordId = segment(parts[3]);
        const [table, key] = address ? await address : [await tableFor(namespace, collection), await keyFor(recordId)];
        if (method === 'GET') abort(readSignal);
        const readWindow = method === 'PUT' && (init.ttSummaryWriteMark || (init.ttTimeMark && recordId.startsWith('v3-time-batch-')))
          && store.insert ? new Map() : null;
        const slot = await read(store, table, key, namespace, collection, recordId, readWindow, mark, null, method === 'GET' ? readSignal : null);
        if (method === 'GET') {
          if (!slot?.current) throw error(404, 'Record not found');
          return slot.current;
        }
        if (!['PUT', 'DELETE'].includes(method)) throw error(405, 'Unsupported method');
        let body;
        try { body = JSON.parse(init.body); } catch { throw error(400, 'Invalid JSON'); }
        if (method === 'PUT') return saveSlot(store, table, key, slot, namespace, collection, recordId, body, signal, null, init.ttCoreProof, mark, readWindow);
        const expected = revision(body?.expectedRevision);
        if (method === 'DELETE' && !slot?.current) throw error(404, 'Record not found');
        const actual = slot.current?.revision ?? 0;
        if (actual !== expected) throw error(409, 'Revision conflict');
        if (permanent) {
          // Upstream permanent deletion removes only the current generation;
          // older soft-deleted generations in the same slot remain restorable.
          slot.current = null;
          abort(signal);
          if (slot.trash.length) await store.setJson({ ...options(table, key), value: encodeSlot(slot) });
          else {
            listingVersions.set(store.versionOwner ?? store, {});
            await store.deleteJson(options(table, key));
          }
          return { permanentlyDeleted: true, deletedRevision: actual };
        }
        const timestamp = new Date().toISOString();
        const current = slot.current;
        const trashId = `${current.generationId}-${current.revision}`;
        const trash = { trashId, namespace, collection, recordId, generationId: current.generationId, revision: current.revision,
          originalPath: `${namespace}/${collection}/${recordId}.json`, deletedAt: timestamp, deletedRevision: current.revision,
          expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(), envelope: current };
        const existing = slot.trash.find(item => item.trashId === trashId);
        if (existing && JSON.stringify(existing.envelope) !== JSON.stringify(current)) throw error(409, 'Trash conflict');
        if (!existing) slot.trash.push(trash);
        slot.current = null;
        const result = { trashId, deletedAt: (existing ?? trash).deletedAt, deletedRevision: current.revision };
        // Current record and deleted generations live in ONE file: delete cannot
        // lose data between a separate trash write and an unlink on iOS suspension.
        abort(signal);
        // Write the derived entry first. A failed slot commit leaves a harmless stale candidate.
        await indexTrash(store, await keyFor(namespace), table, key, [existing ?? trash], signal, collection);
        abort(signal);
        await store.setJson({ ...options(table, key), value: encodeSlot(slot) });
        return result;
      }
      if (parts[0] === 'trash' && ((parts.length === 2 && method === 'GET')
        || (parts.length === 4 && parts[3] === 'restore' && method === 'POST'))) {
        const tables = await store.listTables({ namespace: STORAGE_NAMESPACE });
        if (!Array.isArray(tables)) throw error(500, 'Invalid storage listing');
          const entries = [];
        // Tables from other BaiNiao namespaces are not part of this query.
          for (const table of tables) {
            const keys = await store.listKeys({ namespace: STORAGE_NAMESPACE, table });
            if (!Array.isArray(keys)) throw error(500, 'Invalid storage listing');
            for (const key of keys) {
              // Keep large trash scans sequential and stop between native reads after cancellation.
              abort(signal);
              const found = await store.tryGetJson(options(table, key));
              abort(signal);
            if (found?.found !== true) throw error(500, 'Missing stored record');
            if (decodeSlot(found.value).slot?.namespace !== namespace) continue;
            const slot = await unpack(found.value, namespace);
            if (key !== await keyFor(slot.recordId) || table !== await tableFor(namespace, slot.collection)) throw error(500, 'Stored record identity mismatch');
            for (const trash of slot.trash) entries.push({ table, key, slot, trash });
          }
        }
        if (method === 'GET') return entries.map(({ trash: { envelope: unused, ...rest } }) => rest)
          .sort((a, b) => a.trashId.localeCompare(b.trashId));
        const trashId = segment(parts[2]);
        const entry = entries.find(item => item.trash.trashId === trashId);
        if (!entry) throw error(404, 'Trash record not found');
        const { table, key, slot, trash } = entry;
        if (slot.current && JSON.stringify(slot.current) !== JSON.stringify(trash.envelope)) throw error(409, 'Record already exists');
        slot.current = trash.envelope;
        slot.trash = slot.trash.filter(item => item.trashId !== trashId);
        abort(signal);
        await store.setJson({ ...options(table, key), value: encodeSlot(slot) });
        return slot.current;
      }
      throw error(404, 'Unsupported local backend route');
    }, init.ttRootMark ? 'rootRead' : method === 'GET' ? 'read' : method === 'PUT' ? 'put' : 'maintenance',
      mark, method === 'GET' ? signal : null, init.ttReadType, undefined, pairing);
  };
  const fetch = async (url, init = {}) => {
    try {
      // Native writes already submitted cannot be cancelled. Keep their lock
      // until completion even if the caller times out, as with an HTTP write.
      // Native reads and request bodies are freshly parsed JSON; their values
      // already belong to this request, without another full serialization.
      const value = await abortable(() => dispatch(url, init), init.signal);
      return { ok: true, status: 200, json: async () => value };
    } catch (cause) {
      if (!Number.isInteger(cause?.status)) throw cause;
      return { ok: false, status: cause.status, json: async () => ({ message: cause.message }) };
    }
  };
  // Only the key list survives between reads; consumers never hold the namespace lock.
  fetch.iterRecords = (rawNamespace, rawCollection, { signal: outerSignal } = {}) => {
    const namespace = segment(rawNamespace), collection = segment(rawCollection);
    if (namespace === 'system-trash') throw error(400, 'Reserved namespace');
    const lockName = `${STORAGE_NAMESPACE}:${namespace}`;
    let store, table, keys, position = 0, closed = false, buffered = [];
    const emitted = new Set();
    // Keep each native read window small so queued foreground writes get the lock between pages.
    const nextPage = (limit, signal = outerSignal) =>
      abortable(async () => {
        if (closed) return { done: true };
        abort(outerSignal); abort(signal);
        store ??= await ready(); table ??= await tableFor(namespace, collection);
        if (!keys) keys = await locked(globalRef, lockName, async () => {
          abort(outerSignal); abort(signal);
          const listed = await store.physicalKeys({ namespace: STORAGE_NAMESPACE, table });
          abort(outerSignal); abort(signal);
          if (!Array.isArray(listed)) throw error(500, 'Invalid storage listing');
          return listed;
        });
        if (buffered.length) return { done: false, value: buffered.splice(0, limit) };
        while (position < keys.length) {
          const page = keys.slice(position, position + limit);
          position += page.length;
          const records = await locked(globalRef, lockName, async () => {
            abort(outerSignal); abort(signal);
            const settled = await Promise.allSettled(page.map(async key => {
              const rows = await store.physicalEntries(options(table, key));
              const result = [];
              for (const [logical, value] of rows) {
                abort(outerSignal); abort(signal);
                const slot = await unpack(value, namespace, collection);
                if (logical !== await keyFor(slot.recordId)) throw error(500, 'Stored record identity mismatch');
                if (slot.current) result.push({ recordId: slot.recordId, ...slot.current });
              }
              return result;
            }));
            return settled.map(result => {
              if (result.status === 'rejected') throw result.reason;
              return result.value;
            }).flat().filter(record => {
              if (emitted.has(record.recordId)) return false;
              emitted.add(record.recordId);
              return true;
            });
          });
          abort(outerSignal); abort(signal);
          if (records.length) {
            buffered = records;
            return { done: false, value: buffered.splice(0, limit) };
          }
        }
        closed = true; keys = null;
        return { done: true };
      }, signal);
    return {
      [Symbol.asyncIterator]() { return this; },
      async next(signal) {
        const page = await nextPage(1, signal);
        return page.done ? page : { done: false, value: page.value[0] };
      },
      nextBatch: signal => nextPage(4, signal),
      async return() { closed = true; keys = null; buffered = []; emitted.clear(); return { done: true }; },
    };
  };
  // Native maintenance cannot inspect experimental references. Never use it on a lab store.
  if (!labAdapter) fetch.maintenance = createTtMaintenance({ globalRef, unpack, decodeSlot, keyFor, tableFor,
    io: task => locked(globalRef, STORAGE_NAMESPACE + ':' + NAMESPACE, task),
    invalidate() {
      const store = pagedStore(globalRef.__TAURITAVERN__.api.extension.store);
      listingVersions.set(store, {});
      trashSweep = expirySweep = null;
    },
  });
  return fetch;
}
