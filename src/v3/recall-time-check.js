import { monotonic, observeStalls } from '../tt-timing.js';

const stages = ['key', 'annual', 'publication', 'read', 'body', 'replay', 'qianshi', 'compute', 'verify'];
const safeNumbers = (input, keys) => Object.fromEntries(keys.filter(key => Number.isFinite(input?.[key]) && input[key] >= 0).map(key => [key, input[key]]));

// One observer per live attempt. Only fixed phase names and aggregate times
// are copied. No source text, host identifiers or cross-round state.
const workPhases = ['input', 'source', 'history', 'semantic', 'characters', 'candidates', 'model', 'parse', 'selection', 'background', 'verify'];
export function observeRecallWork(timings, signal) {
  const work = timings.recallWork = { stages: {}, hidden: Boolean(globalThis.document?.hidden) };
  let phase = 'input', previous = phase, start = monotonic(), closed = false;
  const stop = observeStalls({}, gap => {
    if (gap > (work.maxHeartbeatGapMs ?? -1)) {
      work.maxHeartbeatGapMs = gap;
      work.from = previous;
      work.to = phase;
    }
    previous = phase;
    if (globalThis.document?.hidden) work.hidden = true;
  });
  function mark(next) {
    if (closed || !workPhases.includes(next)) return;
    const now = monotonic();
    work.stages[phase] = (work.stages[phase] ?? 0) + Math.max(0, Math.round(now - start));
    start = now;
    phase = next;
  }
  function end() {
    if (closed) return;
    mark(phase);
    closed = true;
    stop();
    signal.removeEventListener('abort', end);
  }
  if (signal.aborted) end();
  else signal.addEventListener('abort', end, { once: true });
  return { mark, end };
}

// Used for copied diagnostics only. These details stay out of persistent recall receipts.
export function projectionDiagnostic(timings) {
  const result = safeNumbers(timings, ['pendingStepMs', 'commitBodyMatchMs', 'commitAuxiliaryMs']);
  const work = timings?.recallWork;
  if (work?.stages) result.recallWork = {
    stages: safeNumbers(work.stages, workPhases), hidden: work.hidden === true,
    ...safeNumbers(work, ['maxHeartbeatGapMs']),
    from: workPhases.includes(work.from) ? work.from : null,
    to: workPhases.includes(work.to) ? work.to : null,
  };
  if (Array.isArray(timings?.timeProjections)) {
    result.timeProjections = timings.timeProjections.slice(0, 3).map(item => ({
      phase: ['source', 'commit'].includes(item?.phase) ? item.phase : null,
      status: ['ready', 'unavailable', 'timeout', 'stopped', 'inProgress'].includes(item?.status) ? item.status : null,
      stage: stages.includes(item?.stage) ? item.stage : null,
      cacheHit: item?.cacheHit === true,
      ...safeNumbers(item, ['totalMs', 'budgetMs', 'maxHeartbeatGapMs', ...stages.map(stage => stage + 'Ms')]),
      ...(item?.read && { read: {
        owner: ['source', 'commit', 'time'].includes(item.read.owner) ? item.read.owner : null,
        shared: item.read.shared === true, snapshotHit: item.read.snapshotHit === true,
        ...safeNumbers(item.read, ['id', 'epoch', 'joins', 'joinedMs', 'sinceInvalidationMs', 'invalidatedMs', 'batches', 'reusedBatches', 'windows', 'reads', 'queueMs', 'nativeMs']),
      } }),
    }));
  }
  return result;
}

// A deadline belongs to one foreground consumer. Never propagate its cancellation
// to the shared time store, its native reads or the FIFO protecting writes.
export function createProjectionCheck(phase, signal, budgetMs = null) {
  const start = monotonic(), wallStart = Date.now();
  const data = { phase, budgetMs, cacheHit: false };
  let stage = 'key', since = start, closed = false, read;
  const stop = observeStalls(data);
  const expired = () => budgetMs !== null && (monotonic() - start >= budgetMs || Date.now() - wallStart >= budgetMs);
  const elapsed = from => Math.max(0, Math.round(monotonic() - from));
  const snapshot = status => ({
    ...data, stage, status, totalMs: elapsed(start), [stage + 'Ms']: elapsed(since),
    ...(read && { read: read() }),
  });
  return {
    phase, expired,
    cancelled: () => closed || signal?.aborted || expired(),
    step(next) {
      if (closed) return;
      data[stage + 'Ms'] = elapsed(since);
      stage = next;
      since = monotonic();
    },
    hit() { data.cacheHit = true; },
    trackRead(snapshotRead) { read = snapshotRead; },
    snapshot,
    finish(status) {
      closed = true;
      stop();
      const result = snapshot(status);
      read = null;
      return result;
    },
  };
}

// The owner and any joiners see the same counters. Snapshots are detached when
// the observer stops, even if the native operation finishes much later.
export function createTimeReadTrace(id, owner, epoch, invalidatedAt) {
  const start = monotonic();
  const data = { id, owner, epoch, joins: 0, batches: 0, windows: 0, queueMs: 0, nativeMs: 0, reads: 0 };
  if (invalidatedAt != null) data.sinceInvalidationMs = Math.round(start - invalidatedAt);
  let inQueue, inBridge;
  const elapsed = from => Math.max(0, monotonic() - from);
  const mark = name => {
    if (name === 'queued') { data.windows++; inQueue = monotonic(); }
    if (name === 'entered' && inQueue != null) { data.queueMs += elapsed(inQueue); inQueue = null; }
    if (name === 'nativeStart') { inBridge = monotonic(); data.reads++; }
    if (name === 'nativeEnd' && inBridge != null) { data.nativeMs += elapsed(inBridge); inBridge = null; }
  };
  return {
    id, owner, mark,
    window() {
      // Each TT group runs in parallel. Count the span from the first issue to
      // the last return once, not the sum of its overlapping native reads.
      let last;
      return {
        mark(name) {
          if (name === 'leaving' && inBridge != null) {
            data.nativeMs += Math.max(0, (last ?? monotonic()) - inBridge);
            inBridge = null;
          }
          mark(name);
        },
        issue() { inBridge ??= monotonic(); data.reads++; },
        returned() { last = monotonic(); },
      };
    },
    batch() { data.batches++; },
    reuse(count) { data.reusedBatches = count; },
    obsoleteRecall: () => data.invalidatedMs != null && (owner === 'commit' || owner === 'source') && data.joins === 0,
    hit() { data.snapshotHit = true; },
    invalidate() { data.invalidatedMs ??= Math.round(elapsed(start)); },
    observe(check, shared) {
      if (shared) data.joins++;
      const joinedMs = Math.round(elapsed(start));
      check?.trackRead(() => ({ ...data, shared, joinedMs,
        queueMs: Math.round(data.queueMs + (inQueue == null ? 0 : elapsed(inQueue))),
        nativeMs: Math.round(data.nativeMs + (inBridge == null ? 0 : elapsed(inBridge))) }));
    },
  };
}
