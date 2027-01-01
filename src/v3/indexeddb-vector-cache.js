import { API_BASE, NAMESPACE } from '../constants.js';
import { sha256 } from '../identity.js';
import { recallTurn, ttDaily } from '../tt-daily.js';

const FORMAT = 'qqj-vector-cache-1';
const SLOT_COUNT = 4;
const MAX_SLOT_BYTES = 16 * 1024 * 1024;
// A single, fixed bank for the most recent large TT index across all chats.
// The four legacy slots stay readable. No new store or host schema changes.
const PAGE_BYTES = 512 * 1024, PAGE_COUNT = 256, PAGE_WAIT_MS = 5000;
const DIRECTORY = 'tt-directory', PAGED = 'qqj-vector-pages-1';
const pageKey = n => 'tt-page-' + n;
function pageWidth({ data }) {
  const rowSize = 4 * Math.ceil(data.dimensions * 4 / 3) + 640;
  if (!(data.chunkCount * rowSize > MAX_SLOT_BYTES)) return 0;
  return Math.min(8, Math.floor(PAGE_BYTES / (16 * rowSize + 1024)));
}
const encoder = new TextEncoder();

function within(promise, timeout) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })])
    .catch(() => null).finally(() => clearTimeout(timer));
}

export function createIndexedDbVectorCache({
  localForage, accountHandleProvider, originProvider = () => globalThis.location?.origin, maxSlotBytes = MAX_SLOT_BYTES,
  ioTimeoutMs = 900, paged = ttDaily() && maxSlotBytes === MAX_SLOT_BYTES,
} = {}) {
  let ready;
  const instance = () => ready ??= within(Promise.resolve().then(async () => {
    if (!localForage?.INDEXEDDB || typeof localForage.createInstance !== 'function') return null;
    const storage = localForage.createInstance({ name: 'qqj-v3-vector-cache', storeName: 'vector_shards', driver: localForage.INDEXEDDB });
    await storage.ready();
    return storage.driver() === localForage.INDEXEDDB ? storage : null;
  }), ioTimeoutMs);
  const account = () => String(accountHandleProvider?.() ?? '').trim();
  async function slotFor(chatId, expectedAccount) {
    const origin = originProvider?.();
    if (!origin || !chatId || !expectedAccount || account() !== expectedAccount) return null;
    const owner = await sha256(JSON.stringify([origin, API_BASE, NAMESPACE, expectedAccount, chatId]));
    return { owner, key: `slot-${Number.parseInt(owner.slice(0, 2), 16) % SLOT_COUNT}` };
  }
  function indexKey(context, manifest) {
    const data = manifest.data;
    return sha256(JSON.stringify([context.configSignature, data.narrativeGeneration,
      manifest.generationId ?? null, data.modelKey, data.rebuildId ?? null, data.dimensions]));
  }
  async function storedShards(storage, slot, index, ids) {
    const entry = await storage.getItem(slot.key);
    if (entry?.format !== FORMAT || entry.owner !== slot.owner || entry.index !== index || typeof entry.body !== 'string'
      || entry.body.length > maxSlotBytes || entry.digest !== await sha256(entry.body)) return null;
    let shards;
    try { shards = JSON.parse(entry.body); } catch { return null; }
    const allowed = new Set(ids);
    return Array.isArray(shards) ? new Map(shards.filter(row => Array.isArray(row) && row.length === 2 && allowed.has(row[0]))) : null;
  }
  let invalidation = 0, writer = Promise.resolve(), queued = 0;
  const matches = (entry, slot, index, width) => entry?.format === PAGED && entry.owner === slot.owner
    && entry.index === index && entry.width === width && Number.isInteger(entry.pages) && entry.pages > 0 && entry.pages <= PAGE_COUNT;
  async function readPage(storage, n, slot, index, timing) {
    const entry = await storage.getItem(pageKey(n));
    if (timing) {
      timing.storageEndMs = timing.now();
      if (timing.fault) timing.fault.storageEndMs = timing.storageEndMs;
    }
    if (!entry || entry.owner !== slot.owner || entry.index !== index || typeof entry.body !== 'string'
      || entry.body.length > PAGE_BYTES || entry.digest !== await sha256(entry.body)) return [];
    try {
      const page = JSON.parse(entry.body);
      if (page.owner === slot.owner && page.index === index && Array.isArray(page.rows)) return page.rows;
    } catch { /* A bad page is a miss. */ }
    return [];
  }
  async function pagedStore(context, manifest, options) {
    const epoch = invalidation;
    const current = () => epoch === invalidation && account() === context.account && (options.current?.() ?? true);
    const slot = await slotFor(context.chatId, context.account);
    const storage = slot && await instance();
    if (!storage || !current()) return null;
    const index = await indexKey(context, manifest);
    const head = await storage.getItem(DIRECTORY);
    if (!current()) return null;
    return { storage, slot, index, current, head };
  }
  async function readPages(context, manifest, width, options) {
    const state = await within(pagedStore(context, manifest, options), ioTimeoutMs);
    if (!state) return null;
    const { storage, slot, index, current, head } = state;
    if (!matches(head, slot, index, width)) return null;
    const ids = manifest.data.shardIds;
    const pages = Math.min(head.pages, Math.ceil(ids.length / width));
    const result = new Map();
    let hits = 0, read = 0, wait = 0, timeouts = 0, errors = 0, empty = 0;
    let attempted = 0, firstFault = null, stop = 'complete', window = 1, slow = 0;
    // If the observed wait would exhaust the existing budget, start a bounded
    // read-ahead even on intermittent delays. Keep a normal task turn when
    // decoding alone already occupies a substantial part of a frame.
    const adaptive = pages >= 32 && options.consume && ttDaily();
    let consumedMs = 0, proving = false, recovered = false, probes = 0, restored = 0;
    // A timer does not cancel IDB. Keep only completion flags, never consume
    // late results. Every unresolved timeout continues to occupy a slot.
    const timedOut = [];
    let secondFault = null;
    // Only inside a requested large-index load. Bound in-flight IDB reads,
    // validate pages independently, and consume in directory order.
    const pending = [];
    function request(n, limit = ioTimeoutMs) {
      const started = Date.now();
      let timer;
      const marker = { n, settled: false };
      // A page can be waiting for the storage callback OR for its digest.
      // A late return updates only times. It never feeds the expired page back.
      const probe = rolling && options.indexProbe;
      const timing = probe ? { now:probe.now, startMs:probe.now() } : null;
      const read = readPage(storage, n, slot, index, timing).then(rows => {
        marker.settled = true;
        if (timing?.fault) timing.fault.checkedMs = timing.now();
        return { rows };
      }, () => ({ fault: 'error' }));
      return Promise.race([
        read,
        new Promise(resolve => { timer = setTimeout(() => {
          // Observe physical completion without retaining any late bytes.
          if (rolling) marker.finished = read.then(() => marker.settled);
          if (timing) {
            const timerMs = timing.now();
            timing.fault = { page:n+1, startMs:timing.startMs, timerMs, limitMs:limit,
              pending:timing.storageEndMs == null ? 'storage' : 'digest',
              ...(timing.storageEndMs != null && {storageEndMs:timing.storageEndMs}) };
            // Speculative requests beyond the stopping point do not count.
            marker.detail = timing.fault;
          }
          resolve({ fault: 'timeout', marker });
        }, limit); }),
      ]).then(value => ({ ...value, elapsed: Math.max(0, Date.now() - started) }))
        .finally(() => clearTimeout(timer));
    }
    // A slow head page must not leave all other IDB slots idle. Only a live
    // TT query can refill on completion. Bound the queue to 12 pages including
    // the head, with at most four reads. Keep delivery strictly in ID order.
    const rolling = adaptive && options.recoverTail === true && typeof options.foreground === 'function';
    const liveQuery = () => rolling && current() && drainingLive();
    // Only a single contiguous burst in a previously healthy large cache.
    // An entire window can be late, leaving no pending successor. Charge
    // physical completion to the same budget before trying ONE fresh gap.
    // A renderer pause can hold all four IDB callbacks. This drains callbacks
    // only, never extends a page lifetime or the overall wait deadline.
    let burstBudget = Math.min(300, ioTimeoutMs / 3);
    async function settleBurst() {
      if (!liveQuery() || wait >= PAGE_WAIT_MS) return false;
      if (timedOut.every(gap => gap.settled)) return true;
      if (burstBudget <= 0) return false;
      const start = Date.now();
      const limit = Math.min(PAGE_WAIT_MS - wait, burstBudget);
      const done = await within(Promise.all(timedOut.map(gap => gap.finished)), limit);
      const cost = Math.max(0, Date.now() - start);
      burstBudget -= cost;
      wait += cost;
      return done?.every(Boolean) && liveQuery() && wait < PAGE_WAIT_MS;
    }
    let yieldMs = 0, longestYieldMs = 0, yields = 0;
    const turn = rolling && recallTurn(ms => {
      yields++;
      yieldMs += ms;
      longestYieldMs = Math.max(longestYieldMs, ms);
    }, 'adaptive');
    let slice = Date.now(), flying = 0, highWater = 0, refills = 0, waitingSince = null, ahead = rolling, singleProof = -1;
    let failures = 0, budgetReady = 0;
    const drainingLive = () => !globalThis.document?.hidden && options.foreground();
    const yieldSlice = rolling ? () => {
      if (globalThis.document?.hidden || Date.now() - slice < 7) return null;
      return turn().then(() => { slice = Date.now(); });
    } : null;
    function enqueue() {
      flying++;
      const page = { ready: null };
      page.read = request(attempted++).then(value => {
        flying--;
        if (value.fault || !value.rows?.length) { failures++; ahead = false; }
        // Only remember a completed page while the head still has wait budget.
        // A late completion during decode or a yield cannot enter this set.
        if (ahead && !globalThis.document?.hidden
          && wait + (waitingSince === null ? 0 : Math.max(0, Date.now() - waitingSince)) < PAGE_WAIT_MS) page.ready = value;
        // On an otherwise fast cache, overlap just the next read with decode.
        if (page.ready && attempted >= 6 && attempted < pages && flying < window && pending.length < (window === 1 ? 1 : 11)) {
          try {
            if (options.foreground() && current()) { refills++; enqueue(); }
          } catch { ahead = false; }
        }
        return value;
      });
      pending.push(page);
      highWater = Math.max(highWater, pending.length);
    }
    try {
      for (let n = 0; n < pages && current(); n++) {
        const draining = stop === 'budget';
        let resultPage;
        if (draining) {
          // Never issue or await another read. Use only the consecutive prefix
          // already verified by readPage and still owned by this live query.
          resultPage = pending.shift()?.ready;
          if (!resultPage || !drainingLive()) break;
        } else {
          const start = waitingSince = Date.now();
          while (!proving && attempted < pages && pending.length < Math.max(1, window - (recovered ? timedOut.filter(gap => !gap.settled).length : timeouts))) enqueue();
          const headPage = pending.shift();
          const waiting = rolling && !headPage.ready ? Date.now() : null;
          resultPage = await headPage.read;
          const end = Date.now();
          wait += Math.max(0, end - start);
          // Keep charging the entire wait to the original 5 s deadline.
          // Do not charge an outstanding read a second time as decode work.
          // A page that was already ready never resets our active slice.
          if (waiting !== null) slice += Math.max(0, end - waiting);
          waitingSince = null;
        }
        let { rows, fault, elapsed, marker } = resultPage;
        let freshGap = false;
        if (!current()) break;
        if (fault) {
          firstFault ??= n + 1;
          if (fault === 'timeout') {
            timeouts++;
            timedOut.push(marker);
            if (marker.detail) options.indexProbe.fault(marker.detail);
          }
          else errors++;
          if (rolling && timeouts === 1 && !errors && hits >= 8 * width && pending.length) singleProof = n + 1;
          if (timeouts + errors >= 2) {
            secondFault ??= n + 1;
            const burst = timeouts >= 3 && timeouts <= 4 && firstFault + timeouts === n + 2
              && !empty && !recovered && !errors && liveQuery() && wait < PAGE_WAIT_MS;
            if (!adaptive || options.recoverTail !== true || errors || hits < 8 * width
              || (timeouts > 2 && !burst)) {
              stop = 'faults'; break;
            }
            proving = true;
            if (burst && !await settleBurst()) { stop = 'faults'; break; }
            if (!pending.length) {
              if (!burst || n + 1 >= pages || !liveQuery()) { stop = 'faults'; break; }
              const start = Date.now();
              probes++;
              const retry = await request(n, Math.min(PAGE_WAIT_MS - wait, ioTimeoutMs));
              wait += Math.max(0, Date.now() - start);
              if (retry.marker?.detail) options.indexProbe.fault({...retry.marker.detail, retry:true});
              if (retry.fault || wait >= PAGE_WAIT_MS || !liveQuery()) { stop = 'faults'; break; }
              // Verify this new response at its original offset through the
              // normal consume path. Never issue a second retry for this gap.
              timedOut.pop();
              freshGap = true;
              ({rows, elapsed} = retry);
              fault = null;
            }
          }
        }
        if (!fault) {
          slow = elapsed >= 35 ? slow + 1 : 0;
          if (slow >= 3 || (rolling && window === 2 && wait * pages >= (n + 1) * 4600)) window = 4;
          else if (adaptive && window === 1 && n >= 5 && wait * pages >= (n + 1) * 4200) {
            window = consumedMs >= 8 * read ? 2 : 4;
          }
          if (rolling && ahead && n >= 5 && !failures && !globalThis.document?.hidden && options.foreground()) {
            // Submit two successors while the cache is healthy. Even after
            // adjacent timeouts a previously issued page can prove recovery.
            // Do not add probes after a failure or grow the four-read cap.
            window = Math.max(window, consumedMs < 8 * read || elapsed >= 80 ? 4 : 3);
          }
          const allowed = ids.slice(n * width, (n + 1) * width);
          const data = new Map(rows.filter(row => Array.isArray(row) && row.length === 2 && allowed.includes(row[0])));
          if (draining && data.size !== allowed.length) break;
          read++;
          if (proving && data.size !== allowed.length) { stop = 'faults'; break; }
          if (!data.size) empty++;
          hits += data.size;
          if (options.consume) {
            if (rolling) {
              // A full queue can contain only completed pages. Once we take
              // its head, reuse one vacated slot while decoding. Completion
              // handlers alone cannot refill a queue with no reads in flight.
              if (ahead && window > 1 && pending.length < 11 && attempted < pages
                && flying < window && wait < PAGE_WAIT_MS && !globalThis.document?.hidden
                && options.foreground() && current()) { refills++; enqueue(); }
              const pause = yieldSlice();
              if (pause) await pause;
            } else if (window > 1 && !globalThis.document?.hidden) await new Promise(resolve => setTimeout(resolve, 0));
            if (!current() || (draining && !drainingLive())) break;
            const started = adaptive && window === 1 ? Date.now() : null;
            const valid = await options.consume(n * width, allowed, data, yieldSlice);
            if (draining) {
              if (valid !== true) break;
              budgetReady++;
            }
            if (proving) {
              if (valid === false || (rolling && valid !== true)) { stop = 'faults'; break; }
              if (freshGap) restored++;
              proving = false;
              recovered = true;
            }
            if (n === singleProof && data.size === allowed.length && valid === true) recovered = true;
            if (rolling && recovered && !ahead && !proving && timeouts === failures && timedOut.every(gap => gap.settled)) ahead = true;
            if (started !== null) consumedMs += Math.max(0, Date.now() - started);
          }
          else for (const [id, value] of data) result.set(id, value);
        }
        if (!draining && wait >= PAGE_WAIT_MS && n + 1 < pages) {
          stop = 'budget';
          ahead = false;
          if (!rolling || failures || empty) break;
        }
      }
    } finally { ahead = false; }
    // Only revisit gaps once the original reads have settled and
    // the rest of the directory has passed. A fresh verified page is placed
    // at its original manifest offset, never taken from the expired read.
    const retryCurrent = () => current() && !globalThis.document?.hidden && (!rolling || options.foreground());
    if (recovered && stop === 'complete' && read + timedOut.length === pages && !globalThis.document?.hidden) {
      for (const gap of timedOut) {
        if (!gap.settled || wait >= PAGE_WAIT_MS || !retryCurrent()) break;
        probes++;
        const start = Date.now();
        const retry = await request(gap.n, Math.min(PAGE_WAIT_MS - wait, ioTimeoutMs));
        wait += Math.max(0, Date.now() - start);
        if (retry.marker?.detail) {
          retry.marker.detail.retry = true;
          options.indexProbe.fault(retry.marker.detail);
        }
        if (retry.fault || !retryCurrent() || wait > PAGE_WAIT_MS) break;
        const allowed = ids.slice(gap.n * width, (gap.n + 1) * width);
        const fresh = new Map(retry.rows.filter(row => Array.isArray(row) && row.length === 2 && allowed.includes(row[0])));
        if (fresh.size !== allowed.length) break;
        await new Promise(resolve => setTimeout(resolve, 0));
        if (!retryCurrent()) break;
        const accepted = await options.consume(gap.n * width, allowed, fresh, yieldSlice);
        if (accepted === false) break;
        restored++; hits += fresh.size; read++;
      }
    }
    options.report?.({ pagesRead: read, pages, hits, capped: ids.length > PAGE_COUNT * width, waitMs: wait,
      attempted, timeouts, errors, empty, firstFault, secondFault, probes, restored, recovered,
      ...(rolling ? { refills, highWater, budgetReady, yields, yieldMs: Math.round(yieldMs),
        longestYieldMs: Math.round(longestYieldMs) } : {}), stop: current() ? stop : 'cancelled' });

    return current() ? result : null;
  }
  async function read(context, manifest, options = {}) {
    const width = paged && pageWidth(manifest);
    if (width) {
      const pages = await readPages(context, manifest, width, options);
      if (pages || options.current?.() === false) return pages;
    }
    const legacy = await within(Promise.resolve().then(async () => {
      const slot = await slotFor(context.chatId, context.account);
      const storage = slot && await instance();
      if (!storage) return null;
      const shards = await storedShards(storage, slot, await indexKey(context, manifest), manifest.data.shardIds);
      return account() === context.account ? shards : null;
    }), ioTimeoutMs);
    if (width) options.report?.({ legacy: true, hits: legacy?.size ?? 0, capped: manifest.data.shardIds.length > PAGE_COUNT * width });
    return legacy;
  }
  async function writePages(context, manifest, records, width, options) {
    const state = await within(pagedStore(context, manifest, options), ioTimeoutMs);
    if (!state) return;
    const { slot, index, storage, current, head } = state;
    const ids = manifest.data.shardIds, changed = new Map(records);
    const pages = Math.min(PAGE_COUNT, Math.ceil(ids.length / width));
    const reuse = matches(head, slot, index, width);
    if (!reuse && changed.size < ids.length) return;
    if (!reuse && globalThis.navigator?.storage?.estimate) {
      const estimate = await within(Promise.resolve().then(() => globalThis.navigator.storage.estimate()), ioTimeoutMs);
      if (estimate && estimate.quota - estimate.usage < pages * PAGE_BYTES + 32 * 1024 * 1024) {
        options.report?.({ lowSpace: true, written: 0 });
        return;
      }
    }
    let written = 0, skipped = 0;
    for (let n = 0; n < pages && current(); n++) {
      const group = ids.slice(n * width, (n + 1) * width);
      if (!group.some(id => changed.has(id))) continue;
      const previous = reuse && n < head.pages && group.some(id => !changed.has(id))
        ? await within(readPage(storage, n, slot, index), ioTimeoutMs) : [];
      if (!previous || !current()) return;
      const retained = new Map(previous);
      const rows = group.filter(id => changed.has(id) || retained.has(id)).map(id => [id, changed.get(id) ?? retained.get(id)]);
      const body = JSON.stringify({ owner: slot.owner, index, rows });
      if (encoder.encode(body).length > PAGE_BYTES) { skipped += rows.length; continue; }
      const digest = await sha256(body);
      if (!current()) return;
      const saved = await within(storage.setItem(pageKey(n), { owner: slot.owner, index, body, digest }), ioTimeoutMs);
      if (!saved) { options.report?.({ written, skipped, failed: true }); return; }
      written++;
    }
    if (!current() || !written) return;
    const saved = await within(storage.setItem(DIRECTORY, { format: PAGED, owner: slot.owner, index, width, pages }), ioTimeoutMs);
    options.report?.({ written, skipped, capped: ids.length > pages * width, failed: !saved });
  }
  async function write(context, manifest, records, options = {}) {
    const width = paged && pageWidth(manifest);
    if (width) {
      // Bound queued work and keep a late full write from overwriting a newer tail.
      if (queued >= 2) return null;
      const epoch = invalidation;
      queued++;
      writer = writer.then(() => {
        if (epoch === invalidation && options.current?.() !== false) return writePages(context, manifest, records, width, options);
      }).catch(() => null).finally(() => { queued--; });
      return writer;
    }
    return within(Promise.resolve().then(async () => {
      const slot = await slotFor(context.chatId, context.account);
      const storage = slot && await instance();
      if (!storage) return null;
      const index = await indexKey(context, manifest), ids = manifest.data.shardIds;
      let shards = records;
      if (records.length !== ids.length) {
        const previous = await storedShards(storage, slot, index, ids);
        if (previous) shards = [...new Map([...previous, ...records])];
      }
      let bytes = 2;
      const parts = [];
      for (const row of shards) {
        const part = JSON.stringify(row), size = encoder.encode(part).length + Number(parts.length > 0);
        if (bytes + size > maxSlotBytes) continue;
        parts.push(part);
        bytes += size;
      }
      if (!parts.length) return null;
      const body = `[${parts.join(',')}]`;
      const digest = await sha256(body);
      if (account() !== context.account) return null;
      // 四个独立槽位只保存派生向量。槽位碰撞只会重新读取正式记录。
      return storage.setItem(slot.key, { format: FORMAT, owner: slot.owner, index, digest, body });
    }), ioTimeoutMs);
  }
  function sourceProof(context, manifest, sourceFingerprint, remember = false) {
    return within(Promise.resolve().then(async () => {
      if (!Number.isSafeInteger(manifest.revision) || manifest.revision < 1) return null;
      const slot = await slotFor(context.chatId, context.account);
      const storage = slot && await instance();
      if (!storage) return null;
      // 单独读小记录，后台检查不必为核对来源读取整份分片缓存。
      const key = `source-${slot.key}`;
      const { shardIds, chunkCount } = manifest.data;
      const digest = await sha256(JSON.stringify([slot.owner, await indexKey(context, manifest),
        manifest.revision, shardIds, chunkCount, sourceFingerprint]));
      if (account() !== context.account) return null;
      if (remember) return storage.setItem(key, { owner: slot.owner, digest });
      const entry = await storage.getItem(key);
      return account() === context.account && entry?.owner === slot.owner && entry.digest === digest;
    }), ioTimeoutMs);
  }
  async function invalidateIdentity({ chatId } = {}) {
    invalidation++;
    return within(Promise.resolve().then(async () => {
      const expectedAccount = account();
      const slot = await slotFor(chatId, expectedAccount);
      const storage = slot && await instance();
      if (!storage) return;
      for (const key of [slot.key, `source-${slot.key}`]) {
        if ((await storage.getItem(key))?.owner === slot.owner && account() === expectedAccount) await storage.removeItem(key);
      }
      if (paged && account() === expectedAccount) {
        if ((await storage.getItem(DIRECTORY))?.owner === slot.owner && account() === expectedAccount) await storage.removeItem(DIRECTORY);
        const keys = (await storage.keys()).filter(key => /^tt-page-\d+$/u.test(key));
        for (const key of keys) {
          if (account() !== expectedAccount) return;
          if ((await storage.getItem(key))?.owner === slot.owner && account() === expectedAccount) await storage.removeItem(key);
        }
      }
    }), ioTimeoutMs);
  }
  return Object.freeze({ read, write,
    matchesSource: (context, manifest, fingerprint) => sourceProof(context, manifest, fingerprint),
    rememberSource: (context, manifest, fingerprint) => sourceProof(context, manifest, fingerprint, true),
    invalidateIdentity });
}
