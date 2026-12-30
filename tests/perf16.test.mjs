import test from 'node:test';
import assert from 'node:assert/strict';
import { observeRecallWork, projectionDiagnostic } from '../src/v3/recall-time-check.js';
import { describeTiming } from '../src/tt-first-send.js';

function replace(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}
test('perf16 disjoint wall time and nested waits survive truncation and release watchers', t => {
  let now = 100, listeners = 0, timers = 0;
  replace(t, 'performance', { now: () => now });
  replace(t, 'document', { hidden: false, addEventListener() { listeners++; }, removeEventListener() { listeners--; } });
  replace(t, 'setInterval', () => { timers++; return 1; });
  replace(t, 'clearInterval', () => { timers--; });
  for (let i = 0; i < 12; i++) {
    const timings = {}, signal = new AbortController();
    const monitor = observeRecallWork(timings, signal.signal);
    now += 1;
    monitor.mark('characters');
    for (let k = 0; k < 100; k++) {
      monitor.yielded(3, 'timer', now, 1);
      now += 5;
    }
    monitor.mark('candidates');
    monitor.yielded(20, 'scheduler', now, 1);
    now += 30;
    monitor.mark('semantic');
    now += 15;
    monitor.mark('verify');
    const end = monitor.section('projection');
    now += 6;
    end();
    now += 3;
    if (i%2) signal.abort();
    monitor.end();
    const work = projectionDiagnostic(timings).recallWork;
    assert.equal(work.returns.length, 24);
    assert.equal(work.omittedReturns, 77);
    assert.equal(work.pauses.characters.count, 100);
    assert.equal(work.pauses.characters.waitMs, 300);
    assert.equal(work.pauses.candidates.waitMs, 20);
    assert.equal(work.pauses.candidates.methods.scheduler.fromMs, 501);
    assert.equal(work.pauses.candidates.methods.scheduler.toMs, 521);
    assert.equal(work.localMs, 530);
    assert.deepEqual(work.stages, { input:1, characters:500, candidates:30, semantic:15, verify:9 });
    const totals = work.intervals.filter(row => !row.parent).reduce((n,row) => n + row.toMs - row.fromMs, 0);
    assert.equal(totals, 555);
    assert.deepEqual(work.intervals.find(row => row.phase === 'projection'),
      { phase:'projection', fromMs:546, toMs:552, parent:'verify' });
    const summary = describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{any:'finished'}}},null,{ recallWork:work });
    assert.match(summary.计时口径, /截断/);
    assert.match(summary.阶段内让行.join(' '), /人物与实体 100 次，共 300ms/);
    assert.match(summary.召回分段.join(' '), /提交核验内的时间投影 546–552/);
    assert.equal(listeners, 0);
    assert.equal(timers, 0);
    const saved = JSON.stringify(timings);
    monitor.mark('selection');
    monitor.yielded(500, 'timer', now, 1);
    assert.equal(JSON.stringify(timings), saved);
  }
});

test('perf16 only known fields cross either diagnostics copy surface', () => {
  const bad = 'PRIVATE-CONTENT';
  const raw = { recallWork: { stages:{history:1}, intervals:Array(100).fill({ phase:'history', parent:bad, fromMs:0, toMs:2, text:bad }),
    returns:[{phase:bad,fromMs:0,toMs:5}] },
    timeProjections: [{ phase:'commit', exit:bad, cacheMiss:'unreadable', audit: {
      [bad]:bad, lookup:{sourceTag:bad,contextTag:3,readable:false,timeTag:bad,clearedBy:bad},
      verified:{ timeTag:'fa123456cdab',reason:'olderHead',rootRevision:3,entry:false,unsafe:bad } } }],
    timeOutcome:{ selected:1,removed:0,blocked:1,retained:0,accepted:false,reason:'versionChanged',unknown:bad,
      timeDependencyDisposition:[{index:0,action:'blocked',kind:'reminder',scope:'ranking',reason:'dependencyUnknown',text:bad},
        {index:1,action:'blocked',kind:'reminder',scope:bad,reason:'dependencyUnknown'}] } };
  const safe = projectionDiagnostic(raw);
  assert.deepEqual(safe.timeOutcome.timeDependencyDisposition,
    [{index:0,action:'blocked',kind:'reminder',scope:'ranking',reason:'dependencyUnknown'}]);
  assert.equal(safe.recallWork.intervals.length, 48);
  assert.equal(safe.recallWork.returns.length, 0);
  assert.deepEqual(safe.timeProjections[0].audit.lookup, {contextTag:3,readable:false});
  assert.equal(safe.timeProjections[0].audit.verified.timeTag,'fa123456cdab');
  const summary = describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{any:'finished'}}},null,safe);
  assert.doesNotMatch(JSON.stringify({safe,summary}),/PRIVATE-CONTENT/);
  assert.match(summary.最近时间核验[0], /写入中暂不可读/);
  assert.match(summary.最终时间项, /未提交.*移除 0.*拦截 1.*读取代次已变化/);
});
