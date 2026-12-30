import { intervalUnion } from '../tt-load-timeline.js';

const columns = Object.freeze(['offset','size','mode','at','totalMs','queueMs','lockMs','nativeSpanMs',
  'otherMs','checkMs','gapMs','nativeSumMs','requestSumMs','verified']);

// The adapter reads up to four shards per logical batch. When getMany falls
// back to individual GETs their queue waits can overlap earlier native reads.
// Attribute each wall-clock interval once, in native, lock, queue order.
function phasesFor(row, phases, start) {
  const complete = phases.filter(p => p.queued != null && p.dequeued != null && p.entered != null && p.leaving != null);
  if (!complete.length) return;
  const at = time => Math.max(0, Math.min(row.totalMs, Math.round(time - start)));
  // Normal TT batches have one shared lock and ordered phase boundaries.
  // Avoid sorting intervals or retaining a copy of the phase trace for them.
  if (complete.length === 1) {
    const p = complete[0];
    row.queueMs = Math.max(0, at(p.dequeued) - at(p.queued));
    row.lockMs = Math.max(0, at(p.entered) - at(p.dequeued));
    if (p.first != null && p.last != null) row.nativeSpanMs = Math.max(0, at(p.last) - at(p.first));
    if (p.issued && p.issued === p.returned) row.nativeSumMs = Math.round(Math.max(0, p.nativeSum));
    row.otherMs = Math.max(0, row.totalMs - row.queueMs - row.lockMs - (row.nativeSpanMs ?? 0));
    return;
  }
  const covered = [];
  let prior = 0;
  function charge(from, to) {
    for (const p of complete) if (p[from] != null && p[to] != null) covered.push([at(p[from]), at(p[to])]);
    const total = intervalUnion(covered).reduce((sum, [a,b]) => sum + b - a, 0);
    const delta = total - prior;
    prior = total;
    return delta;
  }
  row.nativeSpanMs = charge('first', 'last');
  row.lockMs = charge('dequeued', 'entered');
  row.queueMs = charge('queued', 'dequeued');
  row.otherMs = row.totalMs - prior;
  if (complete.some(p => p.issued) && complete.every(p => p.issued === p.returned)) {
    row.nativeSumMs = Math.round(Math.max(0, complete.reduce((sum,p) => sum + p.nativeSum, 0)));
  }
}

export function measureShardReads(clock, missing, groupSize, probe) {
  const grouped = groupSize > 1;
  const planned = Math.ceil(missing / groupSize);
  const unit = grouped ? 'batch' : 'single';
  const totals = { unit, planned, batches: 0, verified: 0, observed: 0, batchReads: 0, parallelReads: 0,
    singleReads: 0, unclassified: 0, totalMs: 0, queueMs: 0, lockMs: 0, otherMs: 0,
    checkMs: 0, gapMs: 0, slowest: null, columns, samples: [], omitted: 0 };
  let started = 0, returned = 0, firstStart, lastEnd;
  // Round shared boundaries, not every sub-millisecond duration separately.
  const sinceStart = at => Math.round(at - firstStart);
  return {
    totals,
    // Return numbers by value. A late publication must never mutate the
    // earlier foreground snapshot, even if another query joins this load.
    progress: () => ({ unit, planned, started, returned, verified: totals.verified, remaining: planned - totals.verified }),
    begin(start, offset, size) {
      firstStart ??= start;
      ++started;
      const row = { offset, size, mode: grouped ? 'unknown' : 'single', at: start,
        gapMs: lastEnd == null ? 0 : Math.max(0, sinceStart(start) - sinceStart(lastEnd)) };
      const phases = [];
      let readEnd, closed = false;
      const window = () => {
        const phase = { issued: 0, returned: 0, nativeSum: 0 };
        phases.push(phase);
        const issue = () => {
          if (closed) return;
          const now = clock();
          phase.first ??= now;
          phase.nativeSum -= now;
          phase.issued++;
        };
        const finish = () => {
          if (closed) return;
          phase.last = clock();
          phase.nativeSum += phase.last;
          phase.returned++;
        };
        return {
          mark(name, ahead) {
            if (closed) return;
            if (probe && name==='queued' && typeof ahead==='function') {
              try {
                const front = ahead('frontKind');
                phase.firstKind = typeof front === 'string' ? front : front?.first?.kind;
              } catch { /* observational only */ }
            }
            if (name === 'nativeStart') issue();
            else if (name === 'nativeEnd') finish();
            else if (name === 'queued' || name === 'dequeued' || name === 'entered' || name === 'leaving') phase[name] = clock();
          },
          issue, returned: finish,
        };
      };
      return {
        window,
        vectorPath(mode) {
          if (mode === 'batch' || mode === 'parallel') row.mode = mode;
        },
        single() {
          const t = clock(), { mark } = window();
          return { mark, finish() {
            if (!closed) row.requestSumMs = (row.requestSumMs ?? 0) + Math.max(0, Math.round(clock() - t));
          } };
        },
        readDone(ok) {
          readEnd = clock();
          closed = true;
          if (ok) returned++;
        },
        finish(verified) {
          lastEnd = clock();
          row.totalMs = Math.max(0, sinceStart(readEnd) - sinceStart(start));
          row.checkMs = Math.max(0, sinceStart(lastEnd) - sinceStart(readEnd));
          row.verified = verified;
          if (verified) totals.verified++;
          totals.batches++;
          if (row.mode === 'batch') totals.batchReads++;
          else if (row.mode === 'parallel') totals.parallelReads++;
          else if (row.mode === 'single') totals.singleReads++;
          else totals.unclassified++;
          phasesFor(row, phases, start);
          if (probe && phases.length === 1 && row.mode === 'batch') {
            const p=phases[0];
            probe.phase('queue',p.queued,p.dequeued,p.firstKind);
            probe.phase('lock',p.dequeued,p.entered);
            probe.phase('native',p.first,p.last);
          }
          if (row.queueMs != null) totals.observed++;
          totals.wallMs = Math.max(0, sinceStart(lastEnd));
          for (const key of ['totalMs','queueMs','lockMs','nativeSpanMs','otherMs','nativeSumMs','requestSumMs','checkMs','gapMs']) {
            if (row[key] != null) totals[key] = (totals[key] ?? 0) + row[key];
          }
          if (!totals.slowest || row.totalMs > totals.slowest.totalMs) totals.slowest = row;
          // 495 missing shards need 124 batches. Keep the overall counts and
          // slowest batch even for a larger archive or an old single-read client.
          if (totals.samples.length < 128) totals.samples.push(columns.map(key => row[key] ?? null));
          else totals.omitted++;
        },
      };
    },
  };
}
