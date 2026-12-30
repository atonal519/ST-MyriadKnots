import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureShardReads } from '../src/v3/tt-shard-reads.js';
import { describeTiming } from '../src/tt-first-send.js';

test('第 105 页到限，495 片分 124 批，退出时保留在途批及已核验进度', () => {
  let now=5500;
  const meter=measureShardReads(()=>now,495,4);
  let exit,validating;
  for(let i=0;i<124;i++) {
    const batch=meter.begin(now,4*i,Math.min(4,495-i*4));
    batch.vectorPath('batch');
    if(i===17)exit=meter.progress();
    const window=batch.window();
    window.mark('queued');now+=5;window.mark('dequeued');now+=10;window.mark('entered');
    window.issue('private-key');now+=5;window.issue('private-key');
    now+=25;window.returned({secret:'ignored'});now+=5;window.returned({secret:'ignored'});
    now+=2;window.mark('leaving');now+=2;
    batch.readDone(true);
    if(i===17)validating=meter.progress();
    now+=4;batch.finish(true);now+=3;
  }
  assert.deepEqual(exit,{unit:'batch',planned:124,started:18,returned:17,verified:17,remaining:107});
  assert.equal(validating.returned,18);
  assert.equal(validating.remaining,107);
  assert.equal(meter.progress().remaining,0);
  const p=meter.totals;
  assert.equal(p.samples.length,124);assert.equal(p.samples.at(-1)[p.columns.indexOf('size')],3);
  assert.equal(p.nativeSpanMs,35*124);assert.equal(p.nativeSumMs,60*124);
  assert.equal(p.queueMs,5*124);assert.equal(p.lockMs,10*124);assert.equal(p.otherMs,4*124);
  assert.equal(p.checkMs,4*124);assert.equal(p.gapMs,3*123);
  assert.equal(p.wallMs,p.totalMs+p.checkMs+p.gapMs);
  assert.doesNotMatch(JSON.stringify(p),/private|secret|ignored/);
});

test('并行单读的排队覆盖其他请求的锁和原生调用，只计算一次墙钟时间',()=>{
  let now=0;
  const p=measureShardReads(()=>now,2,4), b=p.begin(now,0,2);
  b.vectorPath('parallel');
  const a=b.single(), c=b.single();
  a.mark('queued');c.mark('queued');now=1;a.mark('dequeued');now=3;a.mark('entered');
  a.mark('nativeStart');now=10;a.mark('nativeEnd');a.mark('leaving');a.finish();
  c.mark('dequeued');now=12;c.mark('entered');c.mark('nativeStart');
  now=19;c.mark('nativeEnd');c.mark('leaving');c.finish();
  now=20;b.readDone(true);now=22;b.finish(true);
  const s=p.totals;
  assert.deepEqual([s.wallMs,s.totalMs,s.queueMs,s.lockMs,s.nativeSpanMs,s.otherMs,s.requestSumMs],[22,20,1,4,14,1,29]);
});

test('未通过校验和未成功返回的批次均保留为未完成，明细超限后仍记录峰值',()=>{
  let now=0;
  const p=measureShardReads(()=>now,520,4);
  for(let i=0;i<130;i++){
    const b=p.begin(now,i*4,4);
    b.vectorPath('private-trace');
    now+=i+1;b.readDone(i!==129);b.finish(i<128);
  }
  assert.deepEqual(p.progress(),{unit:'batch',planned:130,started:130,returned:129,verified:128,remaining:2});
  assert.equal(p.totals.samples.length,128);assert.equal(p.totals.omitted,2);
  assert.equal(p.totals.slowest.offset,516);
  assert.equal(p.totals.unclassified,130);
  assert.doesNotMatch(JSON.stringify(p.totals),/private-trace/);
});

test('同一加载的两个前台等待分别保留退出进度，发布不改写前次超时',()=>{
  const firstSend={vectorAtIntercept:{},queries:[{loadId:8,loadWaiter:1}]},send={queries:[{loadId:8,loadWaiter:2}]};
  const events=[
    {action:'create',at:100}, {action:'deadline',waiter:1,at:100},
    {action:'pageRead',pagesRead:105,pages:204,stop:'budget',timeouts:0,waitMs:5261},
    {action:'localChecked',hits:525,missing:495},
    {action:'backfillStart',at:6100},
    {action:'consumer_detached',reason:'timeout',at:15929,waiter:1,backfill:{verified:17,planned:124,remaining:107}},
    {action:'deadline',waiter:2,at:80100},
    {action:'publish',at:87381,result:'ready'},
    {action:'consumer_detached',reason:'complete',at:87382,waiter:2,backfill:{verified:124,planned:124,remaining:0}},
  ].map(e=>({...e,loadId:8}));
  const report=describeTiming({vectorState:{},firstSend,send,sendCount:2,timeline:{events}});
  assert.match(report.向量分片,/单页超时 0 次.*累计等待达到上限 1 次.*5261ms/);
  assert.match(report.首发向量进度,/开始补读 6000ms.*超时 15829ms.*剩 107 批.*发布 87281ms/);
  assert.match(report.最近一次向量进度,/前台结束等待.*本轮等待 7282ms.*剩 0 批/);
  assert.doesNotMatch(report.最近一次向量进度,/剩 107|超时/);
  send.queries[0].indexMemoryHit=true;
  assert.equal(describeTiming({vectorState:{},firstSend,send,sendCount:2,timeline:{events}}).最近一次向量进度,undefined);
});

test('退出时间早于本机核验时不推算批数，全部命中时也不误报补读',()=>{
  const firstSend={vectorAtIntercept:{},queries:[{loadId:42,loadWaiter:1}]};
  const exit={loadId:42,action:'consumer_detached',reason:'timeout',waiter:1,at:15100,backfill:null};
  const events=[{action:'create',loadId:42,at:100},{action:'deadline',loadId:42,at:100,waiter:1},exit];
  const report=()=>describeTiming({vectorState:{},firstSend,sendCount:1,timeline:{events}}).首发向量进度;
  assert.match(report(),/待补数量未定/);
  exit.fullLocal=true;
  assert.match(report(),/无需补读/);
  assert.doesNotMatch(report(),/待补数量未定/);
});
