// Only injected into the TT private transport by the isolated harness.
// V3 still owns prefix selection, aggregate validity, replay and root publication.
import { verified } from './codec.mjs';
import { batchPages } from './batches.mjs';
import { NAMESPACE } from '../../src/constants.js';
import { isUuid, sha256 } from '../../src/identity.js';
import { DATA, entriesOf, fitsPage, isPage, sizeOf } from '../../src/tt-pages.js';

export const BLOCKS = 'qqj-cow-lab-v1';
export const REF = 'qqj-cow-ref-v1';
const BATCH_REF = 'qqj-cow-ref-v2';
const JSON_SLOT = 'qqj-tt-json-v2';
const MAX = 160 * 1024;
const MAX_ROWS = 64;
const DENSE_ROWS = 256;
const collection = id => 'chat-' + id;
// Only complete V3 cold records can move. Large slots and hot metadata keep their original routing.
export function packable(entry, owner, split = false) {
  if (entry.namespace !== DATA || entry.value?.format !== JSON_SLOT || !fitsPage(entry)) return false;
  const slot = JSON.parse(entry.value.serialized), data = slot.current?.data;
  const prefix = { floor:'v3-floor-', floorMemory:'v3-floor-memory-', stateDelta:'v3-state-delta-', index:split ? ['v3-index',data?.kind,data?.shard,''].join('-') : null }[data?.recordType];
  return Boolean(prefix && isUuid(data.id) && data.schemaVersion === 3 && slot.namespace === NAMESPACE &&
    !slot.trash?.length && slot.collection === owner && collection(data.chatId) === owner && slot.recordId === prefix + data.id);
}
function check(valid) {
  if (!valid) throw Object.assign(new Error('Missing, damaged or misplaced TT history'), { status: 500 });
}

// Replace properties in place. Rebuilding via a sorted object or a spread
// with the owner appended can break V3's order-sensitive JSON fingerprints.
function separate(entry) {
  if (entry.namespace !== DATA || entry.value?.format !== JSON_SLOT) return;
  const slot = JSON.parse(entry.value.serialized);
  const data = slot.current?.data;
  if (slot.namespace !== NAMESPACE || slot.trash?.length || data?.schemaVersion !== 3
    || !isUuid(data.chatId) || slot.collection !== collection(data.chatId) || !isUuid(data.id)) return;
  let payload;
  if (data.recordType === 'floor' && slot.recordId === 'v3-floor-' + data.id && data.content) {
    payload = data.content;
    data.content = null;
  } else if (data.recordType === 'floorMemory' && slot.recordId === 'v3-floor-memory-' + data.id
    && isUuid(data.narrativeGeneration)) {
    payload = { ...data, chatId: null, narrativeGeneration: null };
    slot.current.data = [data.chatId, data.narrativeGeneration];
  } else return;
  return { entry, slot, body: JSON.stringify([slot.recordId, payload]) };
}

function join(stub, row) {
  const slot = JSON.parse(stub);
  const [recordId, payload] = row;
  check(recordId === slot.recordId && slot.namespace === NAMESPACE);
  const local = slot.current.data;
  if (Array.isArray(local)) {
    check(payload.recordType === 'floorMemory' && 'v3-floor-memory-' + payload.id === recordId
      && payload.chatId === null && payload.narrativeGeneration === null && isUuid(local[1]));
    slot.current.data = { ...payload, chatId: local[0], narrativeGeneration: local[1] };
  } else {
    check(local.recordType === 'floor' && 'v3-floor-' + local.id === recordId && local.content === null);
    local.content = payload;
  }
  check(isUuid(slot.current.data.chatId) && collection(slot.current.data.chatId) === slot.collection);
  return slot;
}

const checksum = (entry, ref) => sha256(JSON.stringify([entry.namespace, entry.table, entry.key, ref.block, ref.index, ref.stub]));

export function createHistoryLab(mode = true, runBytes) {
  const split = mode === 'split';
  const local = mode === 'local' || split, owned = mode === 'owned';
  const address = (hash, table) => ({ namespace: BLOCKS, table: owned ? table : 'immutable', key: 'b-' + hash });
  const stats = { blocksCreated: 0, rowsSealed: 0, rowsReused: 0, inline: 0 };
  let scope, instance, device, prepare;
  // A fork is allowed to reuse only rows actually read from its declared source.
  // A cold child read needs neither the source table nor this temporary map.
  async function fork(source, target, run) {
    check(!scope && isUuid(source) && isUuid(target) && source !== target);
    const table = id => sha256(JSON.stringify([NAMESPACE, collection(id)])).then(hash => 'r-' + hash);
    scope = { source: collection(source), target: collection(target), rows: new Map(), window: new Map(), ids: new Map() };
    try {
      scope.from = await table(source);
      scope.to = await table(target);
      const result = await run();
      check(!scope.tail);
      return result;
    } finally {
      if (scope.tail) instance?.invalidate();
      scope = undefined;
    }
  }
  function adapter(paged, native) {
    if (instance) { check(device === native); return instance; }
    device = native;
    const base = batchPages(native, paged, runBytes);
    const cache = new Map();
    let cachedBytes = 0;
    async function block(hash, table) {
      check(/^[0-9a-f]{64}$/.test(hash));
      const id = owned ? table + '/' + hash : hash;
      const cached = cache.get(id);
      if (cached) return cached.pending;
      const pending = (async () => {
        const item = await native.tryGetJson(address(hash, table));
        check(item.found && typeof item.value === 'string' && await sha256(item.value) === hash);
        const rows = JSON.parse(item.value);
        check(Array.isArray(rows) && rows.length > 0 && rows.length <= DENSE_ROWS);
        // Cache verified strings only. Decoded objects must never escape into later reads.
        return rows.map(row => JSON.stringify(row));
      })();
      const item = { pending, bytes: 0 };
      cache.set(id, item);
      pending.then(rows => {
        if (cache.get(id) !== item) return;
        item.bytes = rows.reduce((s, row) => s + row.length * 2, 0);
        cachedBytes += item.bytes;
        while (cachedBytes > 16 * 1024 * 1024 || cache.size > 192) {
          const key = cache.keys().next().value;
          cachedBytes -= cache.get(key).bytes;
          cache.delete(key);
        }
      }, () => { if (cache.get(id) === item) cache.delete(id); });
      return pending;
    }
    async function resolve(entry, value) {
      if (value?.format !== REF && value?.format !== BATCH_REF) return value;
      check(!local && entry.namespace === DATA && Number.isInteger(value.index) && value.index >= 0
        && (value.format === BATCH_REF ? verified(value) : await checksum(entry, value) === value.check));
      const row = (await block(value.block, entry.table))[value.index];
      check(row);
      const slot = join(value.stub, JSON.parse(row));
      if (!owned && scope && slot.collection === scope.source) {
        if (scope.rows.size < 16384) scope.rows.set(slot.recordId, { block: value.block, index: value.index, body: row });
      }
      return { format: JSON_SLOT, serialized: JSON.stringify(slot) };
    }
    async function link(part, hash, index) {
      const ref = { format: REF, block: hash, index, stub: JSON.stringify(part.slot) };
      if (scope && part.entry.table === scope.to) ref.format = BATCH_REF;
      else ref.check = await checksum(part.entry, ref);
      return { ...part.entry, value: ref };
    }
    async function seal(parts, output, guard) {
      // Immutable file first. A failed page write can leave an orphan, never
      // a pointer to a not-yet-published block. The lab never collects orphans.
      const text = '[' + parts.map(part => part.body).join(',') + ']';
      const hash = await sha256(text);
      const location = address(hash, parts[0].entry.table);
      guard();
      const existing = await native.tryGetJson(location);
      if (existing.found) check(existing.value === text);
      else {
        await native.setJson({ ...location, value: text });
        stats.blocksCreated++;
        check((await native.tryGetJson(location)).value === text);
      }
      await Promise.all(parts.map(async (part, index) => {
        output[part.position] = await link(part, hash, index);
      }));
      stats.rowsSealed += parts.length;
    }
    async function encode(entries, guard, preparing = false, dense = false) {
      const capacity = dense ? 384 * 1024 : MAX;
      const output = entries.slice();
      let parts = [], bytes = 2;
      const reuse = [];
      for (const [position, entry] of entries.entries()) {
        const part = separate(entry);
        if (!part) continue;
        const prior = scope && part.slot.collection === scope.target && scope.rows.get(part.slot.recordId);
        if (prior && prior.body === part.body) {
          reuse.push([position, part, prior]);
          continue;
        }
        // Do not emit a new physical file on every ordinary single-row write.
        const cost = sizeOf(part.body) + 1;
        if ((!preparing && entries.length === 1) || cost > capacity - 2) { stats.inline++; continue; }
        if (parts.length === (dense ? DENSE_ROWS : MAX_ROWS) || bytes + cost > capacity) {
          await seal(parts, output, guard);
          parts = []; bytes = 2;
        }
        parts.push({ ...part, position });
        bytes += cost;
      }
      if (parts.length && (preparing || parts.length > 1)) await seal(parts, output, guard);
      await Promise.all(reuse.map(async ([position, part, prior]) => {
        output[position] = await link(part, prior.block, prior.index);
      }));
      stats.rowsReused += reuse.length;
      guard();
      return output.map((item, i) => fitsPage(item) ? item : entries[i]);
    }
    async function insert(entries, guard) {
      if (scope && entries.some(o => o.table === scope.from)) scope.window.clear();
      if (local) {
        if (!scope) return base.insert(entries, guard);
        const rows = [], other = [];
        for (const entry of entries) {
          if (entry.table !== scope.to || !packable(entry, scope.target, split)) {
            other.push(entry);
            continue;
          }
          const kind = split ? JSON.parse(entry.value.serialized).current.data.recordType : 'mixed';
          if (scope.kind !== kind) {
            if (rows.length) await base.publish(rows.splice(0), guard, scope);
            await base.seal(scope);
            scope.kind = kind;
          }
          rows.push(entry);
        }
        if (rows.length) await base.publish(rows, guard, scope);
        return base.insert(other, guard);
      }
      const output = await encode(entries, guard);
      if (!scope) return base.insert(output, guard);
      const shared = output.filter(entry => entry.value.format === BATCH_REF);
      if (shared.length) await base.publish(shared, guard, scope);
      return base.insert(output.filter(entry => entry.value.format !== BATCH_REF), guard);
    }
    // Optional, offline-only preparation on a *copy* of a .21 fixture. Pages
    // remain independently readable during interruption. Never touch loose
    // legacy files, roots, other tables or generations with trash.
    prepare = async (id, dense) => {
      check(!local && !scope && isUuid(id));
      const table = 'r-' + await sha256(JSON.stringify([NAMESPACE, collection(id)]));
      const target = { namespace: DATA, table };
      let changed = 0, batch = [], pages = [];
      const flush = async () => {
        const encoded = await encode(batch, () => {}, true, dense);
        for (const { loc, before, start, size } of pages) {
          const output = encoded.slice(start, start + size);
          if (output.every((entry, i) => entry === batch[start + i])) continue;
          const value = { ...before, rows: output.map(o => [o.key, o.value]) };
          check(JSON.stringify((await native.tryGetJson(loc)).value) === JSON.stringify(before));
          await native.setJson({ ...loc, value });
          changed++;
        }
        batch = []; pages = [];
      };
      for (const key of (await native.listKeys(target)).sort()) {
        if (!isPage(key)) continue;
        const loc = { ...target, key };
        const before = (await native.tryGetJson(loc)).value;
        const entries = entriesOf(loc, before).map(([key, value]) => ({ ...target, key, value }));
        for (const entry of entries) {
          const part = separate(entry);
          if (part) check(part.slot.collection === collection(id) && entry.key === 'r-' + await sha256(part.slot.recordId));
        }
        pages.push({ loc, before, start: batch.length, size: entries.length });
        batch.push(...entries);
        if (batch.length >= (dense ? 1024 : 256)) await flush();
      }
      if (batch.length) await flush();
      instance.invalidate();
      return changed;
    };
    instance = {
      ...base, insert,
      direct: {
        ...base.direct,
        async setJson(entry) {
          if (entry.table === scope?.to) await base.seal(scope);
          return base.direct.setJson(entry);
        },
      },
      async listKeys(o) {
        if (o.table === scope?.to) await base.seal(scope);
        return base.listKeys(o);
      },
      async physicalKeys(o) {
        if (o.table === scope?.to) await base.seal(scope);
        return base.physicalKeys(o);
      },
      // CAS updates, trash and manual edits leave the shared block untouched.
      // The transport writes the new full local slot through base.setJson.
      async tryGetJson(entry, window) {
        // Scope is a frozen source snapshot during this isolated fork only.
        if (scope && entry.namespace === DATA && entry.table === scope.from) {
          window = scope.window;
          while (window.size >= 384) window.delete(window.keys().next().value);
        }
        if (scope?.tail && entry.table === scope.to && scope.tail.ids.has(entry.key))
          await base.seal(scope);
        const found = await base.tryGetJson(entry, window);
        return found.found ? { found: true, value: await resolve(entry, found.value) } : found;
      },
      async physicalEntries(entry) {
        const pairs = await base.physicalEntries(entry);
        return Promise.all(pairs.map(async ([key, value]) => [key, await resolve({ ...entry, key }, value)]));
      },
      setJson(entry) { scope?.window.clear(); return base.setJson(entry); },
      deleteJson(entry) { scope?.window.clear(); return base.deleteJson(entry); },
      invalidate(options) { scope?.window.clear(); cache.clear(); cachedBytes = 0; base.invalidate(options); },
    };
    return instance;
  }
  // Only the pure address calculation is shared between source and target.
  // Never reuse a revision check, a missing key or a root read.
  adapter.keyFor = id => {
    const ids = scope?.ids;
    if (ids?.has(id)) return ids.get(id);
    const hash = sha256(id).then(result => 'r-' + result);
    if (ids && ids.size < 16384) ids.set(id, hash);
    return hash;
  };
  return { fork, adapter, stats, prepare: (id, dense = false) => prepare(id, dense), invalidate: () => instance?.invalidate() };
}
