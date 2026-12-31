import assert from 'node:assert/strict';
import test from 'node:test';
import {entryClassifier,startYieldTrace} from '../src/tt-yield-trace.js';
import {createLoadTimeline} from '../src/tt-load-timeline.js';
import {observeRecallWork,projectionDiagnostic} from '../src/v3/recall-time-check.js';
import {describeTiming} from '../src/tt-first-send.js';

const page='https://tt.invalid/';
const path=page+'scripts/extensions/third-party/';
const bundle=path+'QA-Only/dist/qqj-app.js?v=excluded';
const external=path+'QA-Second/main.js?excluded=1';
const host=page+'scripts/extensions.js';
test('回执核时没有选材让行也单独统计，跨边界按交集计算，不能把整段都记给入口',()=>{
  const {Observer,active}=fixtures();
  const t=startYieldTrace(0,100,{Observer,page,bundle});
  t.receiptTime(125,225);t.receiptTime(200,240);
  t.task(100,70);t.task(210,80);
  active.get('long-animation-frame').queue.push({scripts:[
    script(host,100,70),script(bundle,190,32),script(external,230,30),
  ]});
  t.stop();
  const v=t.snapshot();
  assert.equal(v.waitCount,0);assert.equal(v.waitMs,0);assert.equal(v.longTaskMs,0);
  assert.deepEqual(v.receiptTime,{elapsedMs:115,longTaskMs:75,qqj:12,host:45,thirdParty:10,unknown:0,unreported:8});
  const seen=describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{}},timeline:{yieldAttribution:v}});
  assert.equal(seen.最近观测的选材让行,undefined);
  assert.match(seen.最近观测的回执时间核验,/115ms.*75ms.*千千结入口.*宿主入口.*其他插件入口/);
});
test('固定容量内跳过零时长，保留最早的五次并列最长等待，精确区分脚本重叠',()=>{
  const {Observer,active}=fixtures();
  const t=startYieldTrace(0,0,{Observer,page,bundle});
  for(let i=0;i<700;i++) t.wait(i*10,0.3,'history');
  for(let i=0;i<8;i++) t.wait(7000+i*100,90,'selection');
  t.wait(7900,0,'history');t.task(7210,50);
  active.get('long-animation-frame').queue.push({scripts:[script(host,7210,50)]});
  t.stop();const value=t.snapshot();
  assert.equal(value.waitCount,708);assert.equal(value.waitMs,930);
  assert.deepEqual(value.longest.map(x=>x.atMs),[7000,7100,7200,7300,7400]);
  assert.equal(value.longest[2].host,50);assert.equal(value.host,50);
});
function script(sourceURL,startTime=0,duration=10) {
  return {windowAttribution:'self',sourceURL,startTime,duration,sourceFunctionName:'NotToCopy'};
}
function fixtures() {
  const active=new Map();
  class Observer {
    static supportedEntryTypes=['longtask','long-animation-frame'];
    constructor(f) {this.call=f;this.queue=[]}
    observe({type}) {this.type=type;active.set(type,this)}
    takeRecords(){return this.queue.splice(0)}
    disconnect(){active.delete(this.type)}
  }
  return {active,Observer};
}
test('区分同源的安装目录、宿主入口和第三方，匿名、跨域、共享及嵌套入口不猜测',()=>{
  const owner=entryClassifier(bundle,page);
  assert.equal(owner(script(bundle)),'qqj');
  assert.equal(owner(script(path+'QA-Only/dist/chunk.js')),'qqj');
  assert.equal(owner(script(path+'QA-Only-copy/dist/qqj-app.js')),'thirdParty');
  assert.equal(owner(script(external)),'thirdParty');
  for(const url of ['https://tt.invalid.example/script.js','https://tt.invalid@other.invalid/script.js',
      page+'scripts/../script.js',page+'scripts/%2e%2e/script.js',page+'scripts/a\\b.js'])
    assert.equal(owner(script(url)),'unknown');
  for(const url of [host,page+'script.js',page+'tauri-bridge.js',page+'tauri/main/routes/extensions-routes.js'])assert.equal(owner(script(url)),'host');
  for(const url of ['',null,'blob:'+host,'https://other.invalid/script.js','data:text/javascript,void(0)',page+'lib.js',page+'assets/app.js',path+'QA-Only%2fother/a.js',path+'%xx/name.js',page+'scripts/extensions/test/index.js'])assert.equal(owner(script(url)),'unknown');
  assert.equal(owner({...script(host),windowAttribution:'same-origin-descendant'}),'unknown');
  assert.equal(entryClassifier('blob:'+bundle,page)(script(bundle)),'unknown');
  assert.equal(entryClassifier(bundle,page)(script(page+'scripts/lib/helper.js')),'unknown');
  const tauri='tauri://localhost/';
  assert.equal(entryClassifier(bundle.replace(page,tauri),tauri)(script(bundle.replace(page,tauri))),'qqj');
});
test('三重区间求交，重复记录不叠加，冲突和缺报分开，输出没有路径或正文',()=>{
  const {Observer,active}=fixtures();
  const t=startYieldTrace(100,150,{Observer,page,bundle});
  t.wait(90,5,'history');t.wait(190,200,'characters');t.wait(290,20,'history');
  t.wait(400,110,'selection');t.wait(600,200,'model');
  t.task(170,190);t.task(170,190);t.task(340,95);t.task(440,90);
  const scripts=[script(bundle,150,90),script(bundle,165,75),script(external,220,65),
    script(host,300,80),script('',402,12),script(external,450,70)];
  const f=active.get('long-animation-frame');
  f.queue.push({scripts});
  t.stop();t.stop();f.call({getEntries:()=>[{scripts}]});
  const v=t.snapshot();
  assert.equal(active.size,0);
  assert.equal(v.waitCount,2);assert.equal(v.waitMs,310);
  assert.equal(v.longTaskMs,305);
  assert.equal(v.qqj,30);assert.equal(v.thirdParty,105);
  assert.equal(v.host,80);assert.equal(v.unknown,32);assert.equal(v.unreported,58);
  assert.equal(v.longest[0].phase,'characters');assert.equal(v.longest[0].atMs,90);
  assert.equal(v.frames,1);
  const out=JSON.stringify(v);
  assert.doesNotMatch(out,/excluded|QA-|http|NotToCopy|\.js|sourceURL/);
  const summary=describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{}},timeline:{yieldAttribution:v}});
  assert.match(summary.最近观测的选材让行,/千千结入口.*宿主入口.*其他插件入口/);
});
test('能力缺失、采样失败和超限时保留可核实区间，不误报入口',()=>{
  for(const Observer of [null,class {static supportedEntryTypes=['long-animation-frame'];observe(){throw Error('unavailable')}disconnect(){}}]){
    const t=startYieldTrace(0,0,{Observer,page,bundle});
    t.wait(0,85,'history');t.task(0,80);t.stop();
    const v=t.snapshot();assert.equal(v.frameSupported,false);assert.equal(v.unreported,80);
  }
  const {Observer,active}=fixtures(),t=startYieldTrace(0,0,{Observer,page,bundle});
  for(let i=0;i<4100;i++)t.wait(i*2,1,'history');
  for(let i=0;i<1040;i++)t.task(i*2,1);
  active.get('long-animation-frame').queue.push(...Array.from({length:520},()=>({scripts:[]})));
  t.stop();
  const v=t.snapshot();assert.equal(v.partial,true);assert.equal(v.frames,512);
  assert.equal(v.waitCount,4096);assert.equal(v.longTaskMs,1024);assert.equal(v.longest.length,5);
});
test('PERF-01 索引共用帧观察器，超时页取并集，跨超时的慢批分别计入，后台仍观测，切档释放',ctx=>{
  const {Observer,active}=fixtures(), prior=globalThis.PerformanceObserver;
  ctx.after(()=>{if(prior)globalThis.PerformanceObserver=prior;else delete globalThis.PerformanceObserver});
  globalThis.PerformanceObserver=Observer;
  let now=1200;
  const line=createLoadTimeline(1000,()=>now,()=>()=>{});
  const release=line.watch(), foreground=line.beginYieldTrace(true);
  const frames=active.get('long-animation-frame');
  const probe=line.beginIndexTrace(4);
  assert.equal(frames,active.get('long-animation-frame'));
  probe.cache(200,400);
  probe.fault({page:36,startMs:220,timerMs:350});
  probe.fault({page:37,startMs:300,timerMs:396});
  active.get('longtask').queue.push({startTime:1250,duration:140});
  frames.queue.push({scripts:[script('',1250,110)]});
  probe.phase('queue',400,451,'unsafe-input');
  now=1500; probe.timeout();
  probe.phase('lock',451,600);
  probe.phase('native',610,642);
  probe.phase('native',700,810);
  foreground.stop();
  assert.equal(active.size,2);
  active.get('longtask').queue.push({startTime:1480,duration:302});
  frames.queue.push({scripts:[script(host,1500,150)]});
  probe.finish();release();assert.equal(active.size,0);
  const stats=line.snapshot().indexAttribution;
  assert.equal(stats.loadId,4);assert.equal(stats.partial,false);assert.equal(stats.finished,true);
  assert.equal(stats.stages.cache.longTaskMs,140);
  assert.equal(stats.stages.faults.elapsedMs,176);assert.equal(stats.stages.faults.noAddress,110);
  assert.equal(stats.stages.queue.elapsedMs,51);assert.equal(stats.stages.lock.longTaskMs,20);
  assert.equal(stats.stages.lockAfter.longTaskMs,100);assert.equal(stats.stages.nativeAfter.elapsedMs,142);
  assert.equal(stats.stages.nativeAfter.longTaskMs,114);
  assert.doesNotMatch(JSON.stringify(stats),/unsafe-input|tt\.invalid/);
  const watch=line.watch(), next=line.beginIndexTrace(5);line.close();watch();next.finish();
  assert.equal(active.size,0);assert.equal(line.snapshot().indexAttribution.partial,true);
});

test('PERF-01 十轮停止、取消及切档均释放两个观察器，截断 128 条详情不影响让行聚合',ctx=>{
  const {Observer,active}=fixtures();
  const prior=globalThis.PerformanceObserver;
  ctx.after(()=>{if(prior)globalThis.PerformanceObserver=prior;else delete globalThis.PerformanceObserver});
  globalThis.PerformanceObserver=Observer;
  const line=createLoadTimeline(0,()=>performance.now(),()=>()=>{});
  for(let i=0;i<10;i++){
    const ctrl=new AbortController(),timings={},m=observeRecallWork(timings,ctrl.signal);
    m.observeTasks(line);m.mark('history');
    const at=performance.now()+1;
    m.yielded(16000,'timer',at,1);
    assert.equal(active.size,2);
    active.get('longtask').queue.push(...Array.from({length:150},(_,j)=>({startTime:at+100*j,duration:80})));
    if(i===9)line.close();
    if(i%2)ctrl.abort();else m.end();
    assert.equal(active.size,0);
    const result=line.snapshot();
    assert.equal(result.tasks.length,128);
    assert.equal(result.yieldAttribution.waitCount,1);
    assert.equal(result.yieldAttribution.longTaskMs,12000);
    assert.equal(result.yieldAttribution.finished,true);
    assert.doesNotMatch(JSON.stringify(projectionDiagnostic(timings)),/yieldAttribution/);
  }
});
