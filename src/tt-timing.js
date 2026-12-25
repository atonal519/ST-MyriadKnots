import { observeFrames, vectorTrace, snapshotOpen } from './tt-open-metrics.js';
// Only counters, relative times and operation classes leave this module.
// Each open owns its own observations, including jobs that finish after a switch.
export const monotonic = () => globalThis.performance?.now?.() ?? Date.now();
const ms = n => Math.max(0, Math.round(n));
const elapsed = start => ms(monotonic() - start);
const round = value => JSON.parse(JSON.stringify(value, (_, n) => typeof n === 'number' ? Math.round(n) : n));

const watchers = new Set();
let beat = null;
function pulse(event) {
  const now = monotonic();
  for (const watch of watchers) watch(now, event?.type);
}
const visibilityEvents = ['visibilitychange', 'freeze', 'resume'];
export function observeStalls(data, onSample) {
  const doc = globalThis.document;
  if (!doc?.addEventListener || !doc.removeEventListener) return () => {};
  let previous = monotonic();
  const begin = previous;
  const sample = (now, type) => {
    const gap = ms(now - previous);
    data.maxHeartbeatGapMs = Math.max(data.maxHeartbeatGapMs ?? 0, gap);
    onSample?.(gap);
    previous = now;
    if (type === 'freeze' || (type === 'visibilitychange' && doc.hidden)) data.lastHiddenAt = Date.now();
    if (type === 'resume' || (type === 'visibilitychange' && !doc.hidden)) data.lastVisibleAt = Date.now();
    if (type === 'freeze') data.freezeAt = Date.now();
    if (type === 'resume') data.resumeAt = Date.now();
    if (now - begin > 300000) stop();
  };
  function stop() {
    if (!watchers.delete(sample)) return;
    sample(monotonic());
    if (!watchers.size) {
      clearInterval(beat);
      beat = null;
      for (const event of visibilityEvents) doc.removeEventListener(event, pulse);
    }
  }
  watchers.add(sample);
  if (watchers.size === 1) {
    for (const event of visibilityEvents) doc.addEventListener(event, pulse);
    beat = setInterval(pulse, 250);
    beat?.unref?.();
  }
  return stop;
}

// The bridge returns parsed objects, not wire byte counts. Estimate payload
// UTF-8 from a small prefix, without serializing the page or retaining its rows.
function measurePayload(value, window) {
  let units = 0, sampled = 0, bytes = 0;
  const take = str => {
    if (typeof str !== 'string') return;
    units += str.length;
    for (let i = 0; i < str.length && sampled < 512; i++, sampled++) {
      const code = str.charCodeAt(i);
      bytes += code < 128 ? 1 : code < 2048 ? 2 : code >= 0xd800 && code <= 0xdfff ? 2 : 3;
    }
  };
  if (Array.isArray(value?.rows)) {
    for (const row of value.rows) take(row?.[1]?.serialized);
  } else take(value?.serialized);
  if (!sampled) window.unknownSizes++;
  else window.estimatedBytes += Math.round(units * bytes / sampled);
}

function openTrace(data, start) {
  const stop = observeStalls(data);
  const stopFrames = observeFrames(data);
  const stages = data.stages = {};
  const pages = new Map();
  const io = data.io = { windows: 0, reads: 0, pages: 0, unknownSizes: 0, estimatedBytes: 0,
    waitMs: 0, heldMs: 0, nativeMs: 0, tailMs: 0, repeatAcrossBatches: 0, repeatWithinBatch: 0, repeatAcrossTypes: 0 };
  const hits = data.cache = {};
  let batch = 0, ended = false, fingerprintStart = 0, fingerprints = 0;
  const at = () => elapsed(start);
  function makeWindow(type, batchId) {
    const w = { type, batch: batchId, reads: 0, pages: 0, repeats: 0, unknownSizes: 0, estimatedBytes: 0 };
    let queued, entered, first, last;
    return {
      mark(name) {
        if (name === 'queued') queued = monotonic();
        if (name === 'entered') entered = monotonic();
        if (name !== 'leaving' || ended) return;
        const end = monotonic();
        w.waitMs = entered - queued;
        w.heldMs = end - entered;
        w.nativeMs = last == null ? 0 : last - first;
        w.tailMs = last == null ? 0 : end - last;
        io.windows++;
        for (const key of ['reads', 'pages', 'unknownSizes', 'estimatedBytes', 'waitMs', 'heldMs', 'nativeMs', 'tailMs']) io[key] += w[key];
        if (!io.slowest || w.waitMs + w.heldMs > io.slowest.waitMs + io.slowest.heldMs) io.slowest = w;
        const group = w.repeats ? 'repeated' : 'other';
        const row = io[group] ??= { windows: 0, nativeMs: 0, maxNativeMs: 0 };
        row.windows++;
        row.nativeMs += w.nativeMs;
        row.maxNativeMs = Math.max(row.maxNativeMs, w.nativeMs);
      },
      issue(page, owner = type) {
        first ??= monotonic();
        w.reads++;
        if (!page || ended) return;
        w.pages++;
        const prev = pages.get(page);
        if (prev) {
          w.repeats++;
          if (prev.type !== owner) io.repeatAcrossTypes++;
          else if (prev.batchId === batchId) io.repeatWithinBatch++;
          else io.repeatAcrossBatches++;
        }
        if (pages.size < 2048 || prev) pages.set(page, { type: owner, batchId });
        else io.pageHistoryTruncated = true;
      },
      returned(value) {
        last = monotonic();
        if (!ended && value) measurePayload(value, w);
      },
    };
  }
  return {
    data, at, start,
    count(key, n = 1) { if (!ended) data[key] = (data[key] ?? 0) + n; },
    stage(key, begin) { if (!ended) stages[key] = (stages[key] ?? 0) + monotonic() - begin; },
    fingerprint(begin) {
      if (begin) { if (!fingerprints++) fingerprintStart = monotonic(); }
      else if (--fingerprints === 0) this.stage('bodyVerifyMs', fingerprintStart);
    },
    mixedBatch(types) {
      for (const type of types) {
        const entry = hits[type] ??= { hit: 0, miss: 0, manifest: false };
        entry.miss++;
      }
      io.mixedWindows = true;
      const batchId = ++batch;
      return { types, window: () => makeWindow('mixed', batchId) };
    },
    batch(type, manifest, count, missing) {
      const entry = hits[type] ??= { hit: 0, miss: 0, manifest };
      entry.hit += count - missing;
      entry.miss += missing;
      const batchId = ++batch;
      return { window: () => makeWindow(type, batchId) };
    },
    cacheJob(kind, job) {
      const info = data[kind] = { startMs: at(), duringLoad: !ended };
      void Promise.resolve(job).then(() => { info.endMs = at(); }, () => { info.endMs = at(); info.failed = true; });
    },
    snapshot() { if (!ended) data.snapshotMs ??= at(); },
    finish(status) {
      if (ended) return;
      ended = true;
      data.status = status;
      data.totalMs = at();
      if (data.snapshotMs != null) data.syncMs = data.totalMs - data.snapshotMs;
      pages.clear();
      stop();
      stopFrames();
    },
  };
}

export function createTtTiming() {
  let active = null, previous = null, pending, clicked, bound = false;
  let openId = 0, commitId = 0, lastCommit = null;
  const onClick = event => {
    const item = event.target?.closest?.('#chat .recentChat[data-file]');
    if (!item || event.target.closest('.renameChat,.deleteChat,.pinChat,.recentChatsSettings')) return;
    const file = item.getAttribute('data-file')?.trim();
    if (file) clicked = { file, time: monotonic() };
  };
  return {
    bind(enabled) {
      if (enabled && !bound) globalThis.document?.addEventListener?.('click', onClick, true);
      if (!enabled) {
        if (bound) globalThis.document?.removeEventListener?.('click', onClick, true);
        this.cancel();
        clicked = null;
      }
      bound = Boolean(enabled);
    },
    cancel() {
      if (active) { active.retired = true; active.target = null; }
      active?.finish('cancelled');
      pending = null;
    },
    change(file) {
      this.cancel();
      if (!file) return;
      const event = monotonic();
      const match = clicked?.file === String(file).trim() && event - clicked.time < 180000;
      pending = { origin: match ? 'recentClick' : 'chatChanged', time: match ? clicked.time : event, event };
      clicked = null;
    },
    begin() {
      if (active && !active.data.status && !pending) return active;
      const start = pending?.time ?? monotonic();
      if (active?.data.status === 'idle') {
        const { id, origin, snapshotMs, syncMs, totalMs, io } = active.data;
        previous = { id, origin, snapshotMs, syncMs, totalMs, reads: io.reads };
      }
      const data = { id: ++openId, origin: pending?.origin ?? 'memoryStart',
        eventMs: pending ? ms(pending.event - start) : undefined, startMs: elapsed(start) };
      pending = null;
      active = openTrace(data, start);
      return active;
    },
    prepare() {
      const open = active;
      if (!open || open.retired) return;
      const send = open.data.send;
      return status => {
        if (open.retired || active !== open) return;
        const at = open.at();
        if (status === 'ready') open.data.firstPrepareReadyMs ??= at;
        if (send && send === open.data.send && send.interceptorEndMs == null) {
          send.prepareReturns = (send.prepareReturns ?? 0) + 1;
          send.lastPrepareMs = at;
          if (status === 'ready') send.firstPrepareReadyMs ??= at;
        }
      };
    },
    intercept(type) {
      const open = active;
      if (!open || open.retired || ![undefined, 'normal', 'regenerate', 'continue', 'swipe'].includes(type)) return;
      const send = open.data.send = { interceptorMs: monotonic() - open.start };
      return () => { send.interceptorEndMs = monotonic() - open.start; };
    },
    endGeneration(stopped) {
      const send = active?.data.send;
      if (!send || send.endMs != null) return;
      send.endMs = monotonic() - active.start;
      if (stopped) send.interrupted = true;
    },
    vector(chatId) {
      if (active && !active.retired && chatId && active.target === chatId) return vectorTrace(active);
    },
    vectorScan(chatId) {
      const open = active;
      if (!open || open.retired || !chatId || open.target !== chatId) return;
      const begin = monotonic();
      return () => {
        const row = open.data.vectorScan ??= { count: 0, totalMs: 0 };
        row.count++;
        row.totalMs += monotonic() - begin;
      };
    },
    commit(kind, ahead) {
      const start = monotonic();
      const info = { id: ++commitId, kind, ahead };
      const stop = observeStalls(info);
      lastCommit = info;
      return {
        kind,
        start() { info.queueMs = elapsed(start); },
        root() { return { ...info, beforeGetMs: elapsed(start) }; },
        end() { info.totalMs = elapsed(start); stop(); },
      };
    },
    snapshot() {
      return round({ open: snapshotOpen(active), previous, lastCommit });
    },
  };
}
