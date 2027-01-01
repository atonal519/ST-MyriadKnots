import { recordAttempt, trackQuery, trackRecallRoot, trackOpeningRoot } from './tt-first-send.js';
import { createLoadTimeline } from './tt-load-timeline.js';
import { observeFrames, vectorTrace, snapshotOpen, observedRequest } from './tt-open-metrics.js';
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
    onSample?.(gap, previous, now, type);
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

// Only the page can report a long task. A late heartbeat can also be
// caused by scheduling or visibility, so the two measurements stay separate.
function observeGenerationTail(send) {
  const doc = globalThis.document;
  if (!doc?.addEventListener || !doc.removeEventListener || doc.hidden !== false) return;
  const start = monotonic(), limit = 90000;
  const stats = send.afterGeneration = { taskSupported: false, taskCount: 0, observedMs: 0 };
  let observer, closed = false;
  const collect = entries => {
    for (const entry of entries) {
      const from = Math.max(0, entry.startTime - start);
      const to = Math.min(limit, entry.startTime + entry.duration - start);
      if (!(to > from)) continue;
      stats.taskCount++;
      if (to - from > (stats.maxTaskMs ?? 0)) {
        stats.maxTaskMs = to - from;
        stats.maxTaskAtMs = from;
      }
    }
  };
  if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
    try {
      observer = new PerformanceObserver(list => { if (!closed) collect(list.getEntries()); });
      observer.observe({ type: 'longtask' });
      stats.taskSupported = true;
    } catch { observer?.disconnect?.(); observer = null; }
  }
  const stopBeat = observeStalls(stats, (gap, previous, now, type) => {
    if (closed) return;
    stats.observedMs = Math.min(limit, ms(now - start));
    if (gap === stats.maxHeartbeatGapMs) stats.maxHeartbeatGapAtMs = ms(previous - start);
    if (type === 'freeze' || doc.hidden || now - start >= limit) stop();
  });
  function stop() {
    if (closed) return;
    closed = true;
    stats.observedMs = Math.min(limit, elapsed(start));
    stopBeat();
    if (observer) {
      try { collect(observer.takeRecords()); } catch { /* optional final sample */ }
      observer.disconnect();
      observer = null;
    }
    stats.finished = true;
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
  const stopFrames = observeFrames(data, start);
  const stages = data.stages = {};
  const pages = new Map();
  const io = data.io = { windows: 0, reads: 0, pages: 0, unknownSizes: 0, estimatedBytes: 0,
    waitMs: 0, heldMs: 0, nativeMs: 0, tailMs: 0, repeatAcrossBatches: 0, repeatWithinBatch: 0, repeatAcrossTypes: 0 };
  const hits = data.cache = {};
  let graphPhase = false, batch = 0, ended = false, fingerprintStart = 0, fingerprints = 0;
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
    addStage(key, duration) { if (!ended) stages[key] = (stages[key] ?? 0) + duration; },
    // Count only the portions still outstanding when the reader needed
    // this batch. Callback gaps include browser scheduling and page work.
    idbRead(type, rows, begin, first, collected, end, needed) {
      if (ended || !['floor', 'floorMemory', 'entity', 'stateDelta', 'currentState', 'index'].includes(type)
        || !Number.isSafeInteger(rows) || rows < 1 || rows > 64
        || ![begin, first, collected, end, needed].every(Number.isFinite)
        || first < begin || collected < first || end < collected || needed < begin || needed > end) return;
      const info = data.idbWait ??= { batches: 0, waitMs: 0, beforeMs: 0, receiveMs: 0, finishMs: 0 };
      const waitMs = end - needed;
      const beforeMs = Math.max(0, first - needed);
      const receiveMs = Math.max(0, collected - Math.max(first, needed));
      const finishMs = end - Math.max(collected, needed);
      info.batches++;
      info.waitMs += waitMs;
      info.beforeMs += beforeMs;
      info.receiveMs += receiveMs;
      info.finishMs += finishMs;
      if (waitMs > (info.slowest?.waitMs ?? 0)) {
        info.slowest = { type, rows, atMs: ms(begin - start), totalMs: end - begin,
          overlapMs: needed - begin, waitMs, beforeMs, receiveMs, finishMs };
      }
    },
    graphPhase(value) { graphPhase = value; },
    rootRead: () => trackOpeningRoot(data, () => ended, monotonic),
    count(key, n = 1) { if (!ended) data[key] = (data[key] ?? 0) + n; },
    stage(key, begin, end) {
      if (ended) return;
      const duration = (end ?? monotonic()) - begin;
      stages[key] = (stages[key] ?? 0) + duration;
      if (key === 'graphYieldMs') {
        const phase = graphPhase ? 'graphPauseMs' : 'recordYieldMs';
        stages[phase] = (stages[phase] ?? 0) + duration;
      }
      if (key === 'scanYieldMs' || key === 'graphYieldMs' || key === 'displayYieldMs' || key === 'idbBatchMs' || key === 'cacheCheckBatchMs') {
        const peaks = data.peaks ??= {};
        if (!peaks[key] || peaks[key].ms < duration) peaks[key] = { ms: duration, atMs: ms(begin - start) };
      }
      if (key === 'candidateScanMs' && data.priorVector) data.priorVector.scanEndMs ??= at();
    },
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
  const rewriteSources = new Set(['chat-session', 'recall', 'foundation', 'story-time', 'people-workspace',
    'vector-index', 'chat-memory-management', 'storage-management', 'memory-transfer', 'vector-api',
    'memory-depends-on-target', 'model-prepare-or-verify', 'other-model-request', 'chat-or-target']);
  let rewriteWait, waitStart, waitSequence, lastRewriteCheck, stopTail;
  const jobs = new Set();
  let generationId = 0, lastVectorEnd = null;
  const current = () => pending ?? (active?.retired ? null : active);
  const priorState = data => data.priorVector ? (data.priorVector.endMs != null ? 'finished' : 'running')
    : data.vectorState?.previousEnded === true ? 'finished' : 'notObserved';
  const activity = data => ({
    prior: priorState(data),
    any: jobs.size ? 'running' : lastVectorEnd == null ? 'notObserved' : 'finished',
    ...(!jobs.size && lastVectorEnd != null && { sinceEndMs: elapsed(lastVectorEnd) }),
  });
  function observePrior(session) {
    session.data.vectorState ??= { previousEnded: lastVectorEnd != null && !jobs.size };
    session.data.vectorState.atEvent ??= activity(session.data).any;
    if (!jobs.size) return;
    const row = session.data.priorVector ??= { observedMs: elapsed(session.start) };
    if (row.endMs != null) return;
    const observation = { row, start: session.start, remaining: jobs.size };
    for (const job of jobs) job.observation = observation;
  }
  // Track even a queued old-chat task starting after a switch. Only the
  // matching open may receive its detailed counters. No retained chat key.
  function trackJob() {
    const job = {};
    jobs.add(job);
    return () => {
      if (!jobs.delete(job)) return;
      lastVectorEnd = monotonic();
      const prior = job.observation;
      if (!prior || --prior.remaining || current()?.data.priorVector !== prior.row) return;
      prior.row.endMs = elapsed(prior.start);
      prior.row.afterScanMs = prior.row.scanEndMs == null ? 0 : Math.max(0, prior.row.endMs - prior.row.scanEndMs);
    };
  }
  let active = null, previous = null, pending, clicked, bound = false;
  let openId = 0, commitId = 0, lastCommit = null;
  // Keep one sample of each writer. The following CSE commit used to
  // overwrite the evidence for the memory save that preceded it.
  const commits = {};
  const onClick = event => {
    const item = event.target?.closest?.('#chat .recentChat[data-file]');
    if (!item || event.target.closest('.renameChat,.deleteChat,.pinChat,.recentChatsSettings')) return;
    const file = item.getAttribute('data-file')?.trim();
    if (file) clicked = { file, time: monotonic() };
  };
  return {
    // The host may spend seconds switching chats before CHAT_CHANGED.
    // Only defer optional work, never hold a storage lock or start a timer.
    opening() {
      if (!bound) return false;
      const now=monotonic();
      return Boolean((clicked && now-clicked.time < 15000) || (pending && now-pending.start < 30000)
        || (active && !active.retired && !active.data.status && now-active.start < 30000));
    },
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
      active?.timeline?.close();
      pending?.timeline?.close();
      stopTail?.(); stopTail = undefined;
      rewriteWait = lastRewriteCheck = undefined;
      delete commits.memory;
      delete commits.cse;
      if (active) { active.retired = true; active.target = null; }
      active?.finish('cancelled');
      pending = null;
    },
    change(file) {
      this.cancel();
      if (!file) return;
      const event = monotonic();
      const match = clicked?.file === String(file).trim() && event - clicked.time < 180000;
      const start = match ? clicked.time : event;
      pending = { start, data: { id: ++openId, origin: match ? 'recentClick' : 'chatChanged', eventMs: ms(event - start) } };
      observePrior(pending);
      clicked = null;
    },
    beforeMemory() {
      if (!pending) return;
      const owner = pending, start = monotonic();
      let ready;
      return {
        identityReady() {
          if (owner !== pending) return;
          ready = monotonic();
          owner.data.preload = { beforeMs: ms(start - owner.start - owner.data.eventMs), identityMs: ms(ready - start) };
        },
        prepared() {
          if (owner === pending && ready !== undefined) owner.data.preload.callbackMs = elapsed(ready);
        },
      };
    },
    begin() {
      if (active && !active.data.status && !pending) return active;
      const start = pending?.start ?? monotonic();
      if (active?.data.status === 'idle') {
        const { id, origin, snapshotMs, syncMs, totalMs, io } = active.data;
        previous = { id, origin, snapshotMs, syncMs, totalMs, reads: io.reads };
      }
      const data = pending?.data ?? { id: ++openId, origin: 'memoryStart' };
      data.startMs = elapsed(start);
      pending = null;
      active?.timeline?.close();
      stopTail?.(); stopTail = undefined;
      active = openTrace(data, start);
      observePrior(active);
      data.vectorState.atOpen = priorState(data);
      return active;
    },
    prepare() {
      const open = current();
      if (!open) return;
      const { data, start } = open;
      const send = data.send, entered = monotonic();
      return status => {
        if (current()?.data !== data) return;
        const at = elapsed(start);
        if (status === 'ready') data.firstPrepareReadyMs ??= at;
        if (send && send === data.send && send.interceptorEndMs == null) {
          send.prepareWaitMs = (send.prepareWaitMs ?? 0) + monotonic() - entered;
          send.prepareReturns = (send.prepareReturns ?? 0) + 1;
          send.lastPrepareMs = at;
          if (status === 'ready') send.firstPrepareReadyMs ??= at;
        }
      };
    },
    generationStart() {
      stopTail?.(); stopTail = undefined;
      const session = current();
      if (!session) return;
      return { id: ++generationId, openId: session.data.id, at: monotonic() - session.start, vector: activity(session.data) };
    },
    intercept(type, generation) {
      const open = current();
      if (!open || ![undefined, 'normal', 'regenerate', 'continue', 'swipe'].includes(type)) return;
      const data = open.data, start = open.start, at = () => monotonic() - start;
      stopTail?.(); stopTail = undefined;
      const interceptorMs = at();
      if (data.send && data.send.endMs == null) data.send.cutoffMs ??= interceptorMs;
      // Keep a bounded record per displaced operation, never any request body.
      if (data.send && data.send !== data.firstSend && data.send.type !== (type ?? 'normal')) {
        (data.previousByType ??= {})[data.send.type] = data.send;
      }
      if (data.previousByType) delete data.previousByType[type ?? 'normal'];
      const send = data.send = { type: type ?? 'normal', interceptorMs, vectorAtIntercept: activity(data) };
      data.firstSend ??= send;
      data.sendCount = (data.sendCount ?? 0) + 1;
      if (generation?.openId === data.id) {
        send.generation = generation.id;
        send.hostStartMs = generation.at;
        send.hostToInterceptorMs = Math.max(0, interceptorMs - generation.at);
        send.vectorAtHostStart = generation.vector;
      }
      const end = status => {
        if (current()?.data !== data || send.interceptorEndMs != null) return;
        send.interceptorEndMs = at();
        send.interceptorDurationMs = send.interceptorEndMs - interceptorMs;
        send.vectorAtRelease = activity(data);
        if (['ready', 'empty', 'skipped', 'stale', 'error', 'cancelled', 'stopped'].includes(status)) send.outcome = status;
        delete send.pendingStep;
      };
      end.attempt = (timings, attempt) => recordAttempt(send, timings, attempt);
      end.root = (phase, attempt) => trackRecallRoot(send, phase, attempt, monotonic);
      end.step = step => { send.pendingStep = step; };
      return end;
    },
    streamStarted() {
      const open = current(), send = open?.data.send;
      if (!send?.generation || send.firstStreamMs != null || send.interceptorEndMs == null || send.endMs != null || send.cutoffMs != null) return;
      send.firstStreamMs = monotonic() - open.start;
      send.toFirstStreamMs = Math.max(0, send.firstStreamMs - send.interceptorEndMs);
    },
    endGeneration(stopped, generation, readRequests) {
      const open = current(), send = open?.data.send;
      if (!send || send.endMs != null || send.generation !== generation?.id) return;
      send.endMs = monotonic() - open.start;
      send.endedAt = Date.now();
      if (!stopped && send.generation && send.cutoffMs == null) {
        stopTail?.();
        stopTail = observeGenerationTail(send);
      }
      if (stopped) send.interrupted = true;
      else if (send.interceptorEndMs != null) {
        send.afterInterceptorMs = Math.max(0, send.endMs - send.interceptorEndMs);
        send.observedHttp = observedRequest(open.start, send, readRequests);
      }
    },
    // Keep only phase durations and fixed categories. A pending event has
    // no verified owner yet, so don't count it as a confirmed same-chat read.
    peopleRead(chatId, source) {
      const session = current();
      if (!session || !chatId || session.data.send || (session.target && session.target !== chatId)) return;
      const { data, start } = session;
      const atMs = elapsed(start);
      // onPrepared refreshes the people workspace just after memory.start.
      if (data.status && (source !== 'refresh' || atMs > data.totalMs + 2000)) return;
      const reads = data.peopleReads ??= [];
      if (reads.length >= 8) { data.omittedPeopleReads = (data.omittedPeopleReads ?? 0) + 1; return; }
      const row = { source: ['projection','recall','history','bridge','refresh','operation'].includes(source) ? source : 'direct',
        atMs, sameChat: session.target === chatId };
      reads.push(row);
      let queued, lock, native;
      return {
        mark(phase) {
          const at = monotonic();
          if (phase === 'queued') queued = at;
          if (phase === 'dequeued' && queued != null) row.queueMs = ms(at - queued);
          if (phase === 'webLock') lock = at;
          if (phase === 'entered' && lock != null) row.lockMs = ms(at - lock);
          if (phase === 'sharedPeople') row.shared = true;
          if (phase === 'nativeStart') { native = at; row.submitted = true; }
          if (phase === 'nativeEnd' && native != null) row.nativeMs = ms(at - native);
        },
        finish(outcome, revision) {
          if (active?.data === data && active.target === chatId) {
            row.sameChat = true;
            // Compare completed independent reads only. A revision number is
            // diagnostic evidence, never authority to reuse a later result.
            if (row.submitted && outcome === 'ok' && Number.isSafeInteger(revision)) {
              if (active.peopleRevision != null) row.sameRevision = active.peopleRevision === revision;
              active.peopleRevision = revision;
            }
          }
          row.outcome = ['ok','absent'].includes(outcome) ? outcome : 'failed';
          row.totalMs = Math.max(0, elapsed(start) - atMs);
        },
      };
    },
    query() { return trackQuery(current()?.data.send); },
    indexTimeline(chatId) {
      const open = current();
      if (!chatId || open?.target !== chatId) return;
      return open.timeline ??= createLoadTimeline(open.start, monotonic, observeStalls);
    },
    trackJob,
    vector(chatId) {
      if (!active || active.retired || !chatId || active.target !== chatId) return;
      const trace = vectorTrace(active);
      const end = trackJob();
      return { ...trace, finish(status, info) {
        trace.finish(status, info);
        end();
      } };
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
      if (kind === 'memory' || kind === 'cse') commits[kind] = info;
      let since, phase;
      function mark(next) {
        const at = monotonic();
        if (phase) {
          const stages = info.stages ??= {};
          stages[phase] = (stages[phase] ?? 0) + Math.max(0, at - since);
        }
        since = at;
        phase = next;
      }
      return {
        kind,
        start() { info.queueMs = elapsed(start); mark('dependencies'); },
        mark(next) {
          if (['dependencies','prepare','validate','records','checkpoint','readback','verify','proof','root','refresh'].includes(next)) mark(next);
        },
        root() { return { ...info, beforeGetMs: elapsed(start) }; },
        end() { mark(null); info.totalMs = elapsed(start); stop(); },
      };
    },
    rewriteProbe(source, sequence = 0, ticket = true) {
      // A public bridge check without a TT job ticket must not be counted
      // as time spent waiting on a particular rewrite.
      lastRewriteCheck = { at: Date.now(), ticket: Boolean(ticket),
        blocker: source === null ? null : rewriteSources.has(source) ? source : 'floor-memory' };
      if (!ticket) return;
      if (sequence !== waitSequence) {
        waitSequence = sequence;
        rewriteWait = undefined;
      }
      if (source === null) {
        if (rewriteWait && !rewriteWait.released) {
          rewriteWait.observedMs = elapsed(waitStart);
          rewriteWait.released = true;
        }
        return;
      }
      const code = rewriteSources.has(source) ? source : 'floor-memory';
      if (!rewriteWait || rewriteWait.released) {
        waitStart = monotonic();
        rewriteWait = { first: code, probes: 0, released: false };
      }
      rewriteWait.last = code;
      rewriteWait.probes += 1;
      rewriteWait.observedMs = elapsed(waitStart);
    },
    snapshot(detail = false) {
      // Keep the last actual open (and its cancellation) until the next one
      // begins. A CHAT_CHANGED event alone has no display commit to report.
      const snapshot = session => {
        const data = snapshotOpen(session);
        if (data?.vectorState) data.vectorState = { ...data.vectorState, priorNow: priorState(data), now: activity(data).any };
        return data;
      };
      const value = round({ open: snapshot(active), pending: snapshot(pending), previous, lastCommit, rewriteWait, lastRewriteCheck,
        ...(detail && lastCommit && { commits }) });
      if (detail && active?.timeline) {
        const timeline = active.timeline.snapshot();
        value.open.timeline = typeof globalThis.structuredClone === 'function' ? structuredClone(timeline) : JSON.parse(JSON.stringify(timeline));
      }
      return value;
    },
  };
}
