import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLoadTimeline} from '../src/tt-load-timeline.js';
import {observeRecallWork,projectionDiagnostic} from '../src/v3/recall-time-check.js';
import {estimateRecallTokens} from '../src/v3/recall-text.js';

// 固定 v2.0.8 的计数规则，避免依赖额外的原版工作目录。
function estimateTokensV208(value) {
  const text = String(value ?? '');
  let total = 0, latinRun = 0;
  const flushLatin = () => { if (latinRun) { total += Math.ceil(latinRun / 4); latinRun = 0; } };
  for (const character of text) {
    if (/^[A-Za-z0-9_]$/u.test(character)) { latinRun += 1; continue; }
    flushLatin();
    if (/\s/u.test(character)) continue;
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(character)) total += 1;
    else total += 0.5;
  }
  flushLatin();
  return Math.ceil(total);
}

test('sync12 TT 各次召回独立统计长任务，详情截断后继续计量，取消后释放',t=>{
 const prev=globalThis.PerformanceObserver; t.after(()=>{if(prev)globalThis.PerformanceObserver=prev;else delete globalThis.PerformanceObserver});
 let cb,active=0;
 globalThis.PerformanceObserver=class{
  static supportedEntryTypes=['longtask'];
  constructor(fn){cb=fn}
  observe(){active++} takeRecords(){return []} disconnect(){active--}
 };
 const timeline=createLoadTimeline(0,()=>performance.now(),()=>()=>{});
 for(let n=0;n<8;n++){
   const timings={}, ctrl=new AbortController();
   const m=observeRecallWork(timings,ctrl.signal);m.observeTasks(timeline);
   m.mark('history');m.yielded(150);m.yielded(25);
   m.mark('model');const startTime=performance.now();
   const handle=timeline.work();handle?.finish();
   assert.equal(active,1);
   cb({getEntries:()=>Array.from({length:150},()=>({startTime,duration:120+n}))});
   m.mark('selection');m.yielded(77);if(n%2)ctrl.abort();else m.end();
   assert.equal(active,0);
   const d=projectionDiagnostic(timings);
   assert.deepEqual(d.recallWork.longTasks.model,{count:150,totalMs:150*(120+n),peakMs:120+n});
   assert.equal(d.recallWork.pauses.history.waitMs,175);assert.equal(d.recallWork.pauses.selection.peakMs,77);
 }
 assert.equal(timeline.snapshot().tasks.length,128);
 timeline.close();
});
test('sync12 预算计数逐项等价，含单独代理项与扩展汉字',()=>{
 let x=9833;
 const chars=['X','x','3','_',' ','.','\n','\r','\t','\u3000','阿','\ud800','\udfff','𠮷','한','β','☂','。','京','。','🐈','カ','⻑','\uFEFF'];
 for(let i=0;i<20000;i++){
   let text='';
   for(let j=0;j<i%96;j++){x=(Math.imul(x,1664525)+1013904223)>>>0;text+=chars[x%chars.length]}
   assert.equal(estimateRecallTokens(text),estimateTokensV208(text));
 }
});
