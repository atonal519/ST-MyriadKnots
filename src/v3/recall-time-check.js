import { monotonic, observeStalls } from '../tt-timing.js';
import { receiptPhaseLabels, swipeGates, swipeChecks } from '../tt-first-send.js';
import { auditPoint, safeTimeAudit, safeTimeOutcome } from './recall-time-audit.js';
import { safeModelAudit } from './recall-model-audit.js';

const stages = ['key', 'annual', 'publication', 'read', 'body', 'replay', 'qianshi', 'compute', 'verify'];
const missReasons = ['cold', 'version', 'body', 'context', 'unreadable'];
const safeNumbers = (input, keys) => Object.fromEntries(keys.filter(key => Number.isFinite(input?.[key]) && input[key] >= 0).map(key => [key, input[key]]));

// One observer per live attempt. Only fixed phase names and aggregate times
// are copied. No source text, host identifiers or cross-round state.
const waits = ['scheduler','timer','postTask','stageScheduler','stageTimer'];
const localPhases = ['history', 'fragments', 'characters', 'candidates', 'parse', 'selection', 'background'];
const workPhases = ['input', 'source', ...localPhases, 'semantic', 'model', 'verify', ...Object.keys(receiptPhaseLabels)];
const intervalNames = [...workPhases, 'projection', 'sourceCheck', 'references', 'hostCheck', 'seal'];
const maxSpans = 48, maxReturns = 24;
const safeIntervals = (rows, wait) => rows.slice(0, wait ? maxReturns : maxSpans).flatMap(row => {
  if (!row || !(wait ? waits : intervalNames).includes(row.phase)) return [];
  if (!Number.isFinite(row.fromMs) || row.fromMs < 0 || !Number.isFinite(row.toMs) || row.toMs < row.fromMs) return [];
  return [{ phase: row.phase, fromMs: row.fromMs, toMs: row.toMs,
    ...(workPhases.includes(row.parent) && { parent: row.parent }) }];
});
export function observeRecallWork(timings, signal) {
  const work = timings.recallWork = { stages: {}, hidden: Boolean(globalThis.document?.hidden) };
  let phase = 'input', previous = phase, start = monotonic(), closed = false, local = 0;
  const stop = observeStalls({}, gap => {
    if (gap > (work.maxHeartbeatGapMs ?? -1)) {
      work.maxHeartbeatGapMs = gap;
      work.from = previous;
      work.to = phase;
    }
    previous = phase;
    if (globalThis.document?.hidden) work.hidden = true;
  });
  let releaseTasks, phases, trace;
  function observeTasks(timeline) {
    if (closed || !timeline?.measureTasks || phases) return;
    phases = [[start, phase]];
    releaseTasks = timeline.measureTasks((at, duration) => {
      trace?.task(at, duration);
      if (at < phases[0][0]) return;
      let key;
      for (let i = phases.length - 1; i >= 0; i--) if (phases[i][0] <= at) { key = phases[i][1]; break; }
      if (!key) return;
      const row = ((work.longTasks ??= {})[key] ??= { count: 0, totalMs: 0, peakMs: 0 });
      row.count++;
      row.totalMs += duration;
      row.peakMs = Math.max(row.peakMs, duration);
    });
    trace = timeline.beginYieldTrace?.(Boolean(releaseTasks));
  }
  const origin = start;
  const offset = t => Math.round(Math.max(0, t - origin) * 10) / 10;
  function record(name, from, to, parent, wait = false) {
    if (closed || !Number.isFinite(from) || !Number.isFinite(to)) return;
    const rows = wait ? (work.returns ??= []) : (work.intervals ??= []);
    if (rows.length >= (wait ? maxReturns : maxSpans)) {
      const key = wait ? 'omittedReturns' : 'omittedIntervals';
      work[key] = (work[key] ?? 0) + 1;
      return;
    }
    rows.push({ phase: name, fromMs: offset(from), toMs: offset(Math.max(from, to)), ...(parent && { parent }) });
  }
  function section(name) {
    const parent = phase, from = monotonic();
    return () => record(name, from, monotonic(), parent);
  }
  function mark(next) {
    if (closed || !workPhases.includes(next)) return;
    const now = monotonic();
    const duration = Math.max(0, now - start);
    if (next !== phase || duration > 0) record(phase, start, now);
    if (phase === 'receiptTime') trace?.receiptTime(start,now);
    work.stages[phase] = (work.stages[phase] ?? 0) + Math.round(duration);
    // Only disjoint selector intervals. Nested vector stages and storage
    // waits are reported separately, never added to their parent.
    if (localPhases.includes(phase)) {
      local += duration;
      work.localMs = Math.round(local);
    }
    start = now;
    if (phases && next !== phase) {
      if (phases.length === 64) phases.shift();
      phases.push([now, next]);
    }
    phase = next;
  }
  function end() {
    if (closed) return;
    mark(phase);
    closed = true;
    releaseTasks?.();
    trace?.stop();
    stop();
    signal.removeEventListener('abort', end);
  }
  if (signal.aborted) end();
  else signal.addEventListener('abort', end, { once: true });
  // Aggregate only fixed local stages. These intervals are inside wall time.
  function yielded(ms, method, at, before) {
    if (closed || !localPhases.includes(phase) || !Number.isFinite(ms)) return;
    trace?.wait(at, ms, phase);
    const row = ((work.pauses ??= {})[phase] ??= { count: 0, waitMs: 0, peakMs: 0 });
    row.count++;
    row.waitMs += Math.max(0, ms);
    row.peakMs = Math.max(row.peakMs, ms);
    if (!waits.includes(method)) return;
    if (work.returns?.length === maxReturns) work.omittedReturns = (work.omittedReturns ?? 0) + 1;
    else record(method, at, at + ms, phase, true);
    const stats = ((row.methods ??= {})[method] ??= { count:0, waitMs:0, peakMs:0 });
    stats.count++;
    stats.waitMs += Math.max(0, ms);
    if (ms >= stats.peakMs) {
      stats.peakMs = ms;
      stats.fromMs = Math.max(0, at - origin);
      stats.toMs = stats.fromMs + ms;
      stats.before = before;
      stats.after = yielded.screen();
    }
  }
  // 0 unknown, 1 foreground and focused, 2 visible without focus, 3 hidden.
  yielded.screen = () => {
    try {
      const d = globalThis.document;
      return d?.hidden ? 3 : typeof d?.hasFocus !== 'function' ? 0 : d.hasFocus() ? 1 : 2;
    } catch { return 0; }
  };
  yielded.step = (at, end) => {
    if (closed || !localPhases.includes(phase)) return;
    const row = ((work.steps ??= {})[phase] ??= { count:0, peakMs:0 });
    row.count++;
    if (end - at >= row.peakMs) {
      row.peakMs = end - at;
      row.fromMs = Math.max(0, at - origin);
      row.toMs = row.fromMs + row.peakMs;
    }
  };
  return { mark, end, yielded, observeTasks, section };
}

// Used for copied diagnostics only. These details stay out of persistent recall receipts.
export function projectionDiagnostic(timings) {
  const result = safeNumbers(timings, ['pendingStepMs', 'commitBodyMatchMs', 'commitAuxiliaryMs']);
  if (timings?.reselectionReason) result.reselectionReason = safeTimeOutcome({ reason:timings.reselectionReason }).reason;
  const comparison=timings?.retryComparison;
  if (['duplicate','absent','text','source','correction','missingProof','count','inputs'].includes(comparison?.cause)) {
    result.retryComparison = {cause:comparison.cause,
      ...(['automatic','review','manual'].includes(comparison.latest) && {latest:comparison.latest})};
    for (const key of ['previous','current','oldInputs','newInputs']) {
      const n=comparison[key];
      if (Number.isSafeInteger(n) && n>=0 && n<=1000000) result.retryComparison[key]=n;
    }
  }
  if (timings?.timeOutcome) result.timeOutcome = safeTimeOutcome(timings.timeOutcome);
  if (timings?.modelAudit) result.modelAudit = safeModelAudit(timings.modelAudit);
  const work = timings?.recallWork;
  if (timings?.commitParts) result.commitParts = safeNumbers(timings.commitParts,
    ['start','source','body','auxiliary','time','progress','refs','final','receipt']);
  if (work?.stages) result.recallWork = {
    ...(Array.isArray(work.intervals) && { intervals: safeIntervals(work.intervals, false) }),
    ...(Array.isArray(work.returns) && { returns: safeIntervals(work.returns, true) }),
    ...safeNumbers(work, ['omittedReturns', 'omittedIntervals']),
    ...(work.longTasks && { longTasks: Object.fromEntries(workPhases.filter(p => work.longTasks[p]).map(p =>
      [p, safeNumbers(work.longTasks[p], ['count','totalMs','peakMs'])])) }),
    ...(work.steps && { steps: Object.fromEntries(localPhases.filter(p => work.steps[p]).map(p =>
      [p, safeNumbers(work.steps[p], ['count','peakMs','fromMs','toMs'])])) }),
    ...(work.pauses && { pauses: Object.fromEntries(localPhases.filter(p => work.pauses[p]).map(p => {
      const { methods } = work.pauses[p];
      const row = safeNumbers(work.pauses[p], ['count','waitMs','peakMs']);
      if (methods) row.methods = Object.fromEntries(waits.filter(k => methods[k]).map(k =>
        [k, safeNumbers(methods[k], ['count','waitMs','peakMs','fromMs','toMs','before','after'])]));
      return [p, row];
    })) }),
    stages: safeNumbers(work.stages, workPhases), hidden: work.hidden === true,
    ...safeNumbers(work, ['maxHeartbeatGapMs', 'localMs']),
    from: workPhases.includes(work.from) ? work.from : null,
    to: workPhases.includes(work.to) ? work.to : null,
  };
  if (Array.isArray(timings?.timeProjections)) {
    result.timeProjections = timings.timeProjections.slice(0, 4).map(item => ({
      phase: ['source', 'commit', 'receipt'].includes(item?.phase) ? item.phase : null,
      status: ['ready', 'unavailable', 'timeout', 'stopped', 'inProgress'].includes(item?.status) ? item.status : null,
      stage: stages.includes(item?.stage) ? item.stage : null,
      cacheHit: item?.cacheHit === true,
      ...(Object.hasOwn(swipeGates,item?.swipeGate) && {swipeGate:item.swipeGate}),
      ...(Object.hasOwn(swipeChecks,item?.swipeCheck) && {swipeCheck:item.swipeCheck}),
      ...(['matched','different'].includes(item?.swipeScope) && {swipeScope:item.swipeScope}),
      ...(['waiting','reading','confirmed','blocked'].includes(item?.headRecheck)
        && {headRecheck:item.headRecheck,...safeNumbers(item,['headRecheckMs'])}),
      ...(item?.audit && { audit: safeTimeAudit(item.audit) }),
      ...(item?.exit && { exit: auditPoint({ reason: item.exit }).reason }),
      ...(missReasons.includes(item?.cacheMiss) && { cacheMiss: item.cacheMiss }),
      ...safeNumbers(item, ['bodyRows', 'reusedRows', 'bodyWaitMs', 'qianshiWaitMs', 'bodyTurns', 'qianshiTurns']),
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
    phase, expired, started: start,
    swipeCheck(reason) { if (!closed) data.swipeCheck=reason; },
    swipeGate(gate) { if (!closed) data.swipeGate=gate; },
    swipe(match) { if (!closed) data.swipeScope=match?'matched':'different'; },
    recheck(stage,ms) {
      if (closed) return;
      data.headRecheck=stage;
      data.headRecheckMs=Math.max(0,Math.round(ms));
    },
    point(name, state) {
      if (closed || !['lookup', 'computed', 'precommit', 'verified'].includes(name)) return;
      (data.audit ??= {})[name] = auditPoint({ ...state, atMs: elapsed(start) });
    },
    exit(reason) { if (!closed) data.exit = auditPoint({ reason }).reason; },
    cancelled: () => closed || signal?.aborted || expired(),
    step(next) {
      if (closed) return;
      data[stage + 'Ms'] = elapsed(since);
      stage = next;
      since = monotonic();
    },
    hit() { data.cacheHit = true; },
    miss(reason) { if (!closed && missReasons.includes(reason)) data.cacheMiss = reason; },
    scan(rows, reused) {
      if (closed) return;
      data.bodyRows = rows;
      data.reusedRows = reused;
    },
    pause(ms) {
      if (closed || !['body', 'qianshi'].includes(stage) || !Number.isFinite(ms)) return;
      data[stage + 'Turns'] = (data[stage + 'Turns'] ?? 0) + 1;
      data[stage + 'WaitMs'] = (data[stage + 'WaitMs'] ?? 0) + Math.max(0, ms);
    },
    trackRead(snapshotRead) { read = snapshotRead; },
    snapshot,
    finish(status) {
      closed = true;
      stop();
      if (status === 'timeout' || status === 'stopped') data.exit = status === 'timeout' ? 'timeout' : 'cancelled';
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
