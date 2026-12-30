import { createFrameFeed, startYieldTrace } from './tt-yield-trace.js';

// One clock per open. No body, key, URL, host identifier or Error enters the log.
// Keep the interval data separate from ordinary view refreshes. Only an explicit
// diagnostic copy needs to merge the intervals and materialize the detail.
const round = n => Math.round(n * 1000) / 1000;
export function intervalUnion(spans) {
  const result = [];
  for (const [a, b] of spans.slice().sort((l, r) => l[0] - r[0])) {
    if (!(b > a)) continue;
    const last = result.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(b, last[1]);
    else result.push([a, b]);
  }
  return result;
}
function overlap(left, right) {
  let i = 0, j = 0, total = 0;
  while (i < left.length && j < right.length) {
    const [a, b] = left[i], [c, d] = right[j];
    total += Math.max(0, Math.min(b, d) - Math.max(a, c));
    if (b < d) i++;
    else j++;
  }
  return round(total);
}

export function createLoadTimeline(origin, clock, observeStalls) {
  const now = () => round(clock() - origin);
  const events = [], spans = [], slices = [], pools = [], beats = [], tasks = [];
  let users = 0, stopBeat, observer, closed = false, dropped = 0, attempt = 0, yieldTrace;
  const keep = (list, item, max) => { if (list.length < max) list.push(item); else dropped++; };
  // Preserve peaks even after the bounded detail buffer fills.
  const taskTotals = { count: 0, durationMs: 0, peakMs: 0, peakAtMs: 0 };
  const taskListeners = new Set();
  let feed, indexTrace;
  // Keep one bounded query load independent of the most recent selection.
  // The storage queue, Web Locks and the native callback run in sequence for
  // the normal TT batch path. Intersect only the time each one actually held.
  function beginIndexTrace(loadId) {
    if (closed) return;
    indexTrace?.finish(true);
    const trace=startYieldTrace(origin,clock(),{index:true,feed:feed??=createFrameFeed(),taskAvailable:Boolean(observer)});
    const parts={}, ahead={}, faults=[];
    let finished=false, partial=false, timeoutAt;
    taskListeners.add(trace.task);
    function add(name,from,to){
      if(finished || !Number.isFinite(from) || !Number.isFinite(to) || to<=from) return;
      const rows=parts[name]??=[];
      if(rows.length>=3*512){partial=true;return;}
      const n=rows.length;
      if(n && from+origin<=rows[n-2]) rows[n-2]=Math.max(rows[n-2],to+origin);
      else rows.push(from+origin,to+origin,name);
    }
    const probe={
      loadId, now,
      timeout(){ if(!finished) timeoutAt??=now(); },
      cache(from,to){add('cache',from,to);},
      fault(row){
        if(finished || faults.length>=4) return;
        faults.push(row);
      },
      phase(name,from,to,first){
        if(finished || !Number.isFinite(from) || !Number.isFinite(to) || !['queue','lock','native'].includes(name)) return;
        if(name==='queue' && to-from>=50){
          // This is the head at enqueue time, not the exclusive owner of the wait.
          const key=['read','timeRead','rootRead','batchRead','put','batchPut','maintenance','empty'].includes(first)?first:'unconfirmed';
          const group=ahead[key]??={count:0,waitMs:0,maxMs:0};
          group.count++;
          group.waitMs=round(group.waitMs+to-from);
          if (to-from>group.maxMs) { group.maxMs=round(to-from); group.atMs=round(from); }
        }
        add(name,from,Math.min(to,timeoutAt??to));
        if(timeoutAt!=null) add(name+'After',Math.max(from,timeoutAt),to);
      },
      finish(cut=false){
        if(finished) return;
        finished=true;
        try { if(observer) addTasks(observer.takeRecords()); } catch { partial=true; }
        taskListeners.delete(trace.task);
        trace.stop(cut||partial);
      },
      snapshot(){
        const ranges=intervalUnion(faults.map(f=>[f.startMs,f.timerMs]));
        const timedOut=ranges.flatMap(([a,b])=>[a+origin,b+origin,'faults']);
        const stats=trace.snapshot({...parts,faults:timedOut});
        const queue=Object.fromEntries(Object.entries(ahead).map(([k,v])=>[k,{...v}]));
        return {loadId, ...stats,partial:partial||stats.partial,ahead:queue,faults:faults.map(row=>({...row}))};
      },
    };
    indexTrace=probe;
    return probe;
  }
  const addTasks = entries => {
    for (const entry of entries) if (entry.startTime >= origin) {
      for (const sink of taskListeners) sink(entry.startTime, entry.duration);
      taskTotals.count++;
      taskTotals.durationMs += entry.duration;
      if (entry.duration > taskTotals.peakMs) {
        taskTotals.peakMs = entry.duration;
        taskTotals.peakAtMs = round(entry.startTime - origin);
      }
      keep(tasks, [round(entry.startTime - origin), round(entry.startTime - origin + entry.duration)], 128);
    }
  };
  const supported = globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask') === true;
  function stop() {
    stopBeat?.(); stopBeat = null;
    if (observer) { addTasks(observer.takeRecords()); observer.disconnect(); observer = null; }
  }
  function watch() {
    if (closed) return () => {};
    if (++users === 1) {
      const watchStart = clock();
      stopBeat = observeStalls({}, (gap, start, end, event) => {
        if (gap >= 250 || event) keep(beats, [round(start - origin), round(end - origin), event ?? 'beat'], 256);
        if (end - watchStart >= 300000) {
          observer?.disconnect(); observer = null;
          yieldTrace?.stop(true);
          indexTrace?.finish(true);
        }
      });
      if (supported) try {
        observer = new PerformanceObserver(list => addTasks(list.getEntries()));
        observer.observe({ type: 'longtask' });
      } catch { observer = null; }
    }
    let done = false;
    return () => { if (!done && --users === 0) stop(); done = true; };
  }
  function event(loadId, action, info = {}) {
    if (!closed) keep(events, { loadId, action, at: now(), ...info }, 192);
  }
  // [loadId, kind, start, end, index, count, decodeMs, normalizeMs, assembleMs].
  // Each active shard includes validation. Its three components are disjoint.
  function span(id, kind, start, index = 0, count = 0, row) {
    if (closed) return;
    const end = now();
    const point = [id, kind, start, end, index, count];
    if (row) point.push(round(row.decode), round(row.normalize), round(row.assemble));
    keep(spans, point, 4096);
  }
  function work() {
    if (closed || attempt >= 3) return;
    const id = ++attempt, end = watch();
    let pool, mode, start, finished = false, resumeLoad;
    const switchTo = (next, at = now()) => {
      if (pool && mode) {
        const elapsed = at - start;
        pool[mode + 'Ms'] = round(pool[mode + 'Ms'] + elapsed);
        if (mode === 'active') pool.maxSliceMs = Math.max(pool.maxSliceMs, round(elapsed));
        keep(slices, [id, pool.name, mode, start, at], 2048);
      }
      mode = next; start = at;
    };
    function finish() {
      if (finished) return;
      finished = true;
      switchTo(null);
      if (pool) pool.end = start;
      resumeLoad?.(); resumeLoad = null;
      end();
    }
    return {
      hold(release) { if (finished) release(); else resumeLoad = release; },
      enter(name, input = 0, inputChars = 0) {
        if (finished) return;
        switchTo('active');
        if (pool) pool.end = start;
        pool = { id, name, start, input, inputChars, output: 0, outputChars: 0,
          activeMs: 0, yieldMs: 0, asyncMs: 0, yields: 0, maxSliceMs: 0, backgroundCandidateSteps: 0 };
        keep(pools, pool, 64);
      },
      output(count, chars) { if (pool && !finished) { pool.output = count; pool.outputChars = chars; } },
      background() { if (pool && !finished) pool.backgroundCandidateSteps++; },
      wait(type) {
        if (!pool || finished) return;
        if (type === 'yield') pool.yields++;
        switchTo(type);
      },
      resume() { if (pool && !finished) switchTo('active'); },
      finish,
    };
  }
  return {
    now, event, span, watch, work, beginIndexTrace,
    beginYieldTrace(taskAvailable) {
      if (closed) return;
      yieldTrace?.stop();
      yieldTrace = startYieldTrace(origin,clock(),{taskAvailable,feed:feed??=createFrameFeed()});
      return yieldTrace;
    },
    measureTasks(sink) {
      if (!supported || closed) return;
      const done = watch();
      if (!observer) { done(); return; }
      taskListeners.add(sink);
      return () => {
        if (observer) addTasks(observer.takeRecords());
        taskListeners.delete(sink);
        done();
      };
    },
    close() { closed = true; stop(); yieldTrace?.stop(); indexTrace?.finish(true); taskListeners.clear(); },
    snapshot() {
      if (observer) addTasks(observer.takeRecords());
      const active = intervalUnion(spans.filter(s => ['local', 'remote', 'flat', 'verify'].includes(s[1])).map(s => [s[2], s[3]]));
      // Index loading commonly finishes before selection. Skip all pool
      // intersections in that case, while preserving every detail row.
      const concurrent = active.length && slices.length && active.at(-1)[1] > slices[0][3]
        && active[0][0] < slices.at(-1)[4];
      const selected = concurrent ? slices.filter(s => s[1] !== 'fragments') : [];
      const windows = list => intervalUnion(list.map(s => [s[3], s[4]]));
      const rows = pools.map(pool => {
        if (!concurrent || pool.start >= active.at(-1)[1] || pool.end <= active[0][0])
          return { ...pool, loadOverlapMs:0, yieldOverlapMs:0 };
        const parts = slices.filter(s => s[0] === pool.id && s[1] === pool.name);
        return { ...pool, loadOverlapMs: overlap(active, windows(parts)),
          yieldOverlapMs: overlap(active, windows(parts.filter(s => s[2] === 'yield'))) };
      });
      return { dropped, taskTotals: { ...taskTotals }, longTaskSupported: supported, events, spans, slices, pools: rows, beats, tasks,
        ...(yieldTrace && { yieldAttribution: yieldTrace.snapshot() }),
        ...(indexTrace && { indexAttribution: indexTrace.snapshot() }),
        loadOverlapMs: overlap(active, windows(selected)),
        yieldOverlapMs: overlap(active, windows(selected.filter(s => s[2] === 'yield'))),
        longTaskOverlapMs: active.length ? overlap(active, intervalUnion(tasks)) : 0,
        heartbeatOverlapMs: active.length ? overlap(active, intervalUnion(beats)) : 0 };
    },
  };
}
