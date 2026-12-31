import test from 'node:test';
import { createTtTiming } from '../src/tt-timing.js';
import assert from 'node:assert/strict';
import { sha256 } from '../src/identity.js';
import { createBackendClient } from '../src/backend-client.js';
import { createTauriBackendFetch } from '../src/tauri-backend.js';
import { createVectorIndex, VECTOR_INDEX_ID, VECTOR_SHARD_PREFIX } from '../src/v3/vector-index.js';

const config = { url: 'https://vector.invalid/v1', model: 'fixture-model', key: 'fixture-key', dimensions: null };
const hash = async value => `sha256:${await sha256(value)}`;
async function fixture({ capability = true, getMany = true, ttTiming } = {}) {
  const source = { status: 'ready', chatId: 'aaaa1111-aaaa-4aaa-8aaa-000000000001', narrativeGeneration: 'vector-generation', rawSources: [] };
  const records = new Map(), slots = new Map(), batches = [], requests = [], nativeReads = [];
  const modelKey = await hash(JSON.stringify([config.url, config.model, config.dimensions])), ids = [];
  for (let index = 0; index < 9; index++) {
    const text = `第${index + 1}楼保留的苹果配方。`, fingerprint = await hash(text);
    const raw = { floorId: `floor-${index}`, assistantSeq: index + 1, floorMemoryId: `memory-${index}`,
      memoryFloorId: `floor-${index}`, memoryAssistantSeq: index + 1, canonicalContent: text, fingerprint };
    source.rawSources.push(raw);
    const id = VECTOR_SHARD_PREFIX + String(index + 1).padStart(40, '0'); ids.push(id);
    records.set(id, { schemaVersion: 1, recordType: 'vectorCache', chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey,
      rows: [{ witness: { floorId: raw.floorId, assistantSeq: raw.assistantSeq, floorMemoryId: raw.floorMemoryId,
        memoryFloorId: raw.memoryFloorId, memoryAssistantSeq: raw.memoryAssistantSeq, fingerprint, offset: 0, length: text.length, textFingerprint: fingerprint },
      vector: Buffer.from(new Float32Array([1, 0]).buffer).toString('base64') }] });
  }
  records.set(VECTOR_INDEX_ID, { schemaVersion: 1, recordType: 'vectorCache', chatId: source.chatId, narrativeGeneration: source.narrativeGeneration,
    modelKey, dimensions: 2, shardIds: ids, chunkCount: ids.length });
  let active = 0, maximum = 0, health = 0, embeddings = 0, beforeRead = null, failure = null, identity = { chatId: source.chatId };
  const key = options => `${options.namespace}/${options.table}/${options.key}`;
  const native = {
    async tryGetJson(options) {
      const value = slots.get(key(options)), slot = value?.serialized ? JSON.parse(value.serialized) : null;
      nativeReads.push(slot?.recordId ?? 'missing'); active++; maximum = Math.max(maximum, active);
      try { await beforeRead?.(slot); await new Promise(resolve => setTimeout(resolve,4)); return value ? { found: true, value: structuredClone(value) } : { found: false }; }
      finally { active--; }
    },
    async setJson(options) { slots.set(key(options), structuredClone(options.value)); },
    async deleteJson() { assert.fail('冷读取不能删除'); }, async listKeys(o) { return [...slots.keys()].filter(k=>k.startsWith(o.namespace+'/'+o.table+'/')).map(k=>k.split('/').at(-1)); }, async listTables() { return []; },
  };

  globalThis.__TAURITAVERN__={api:{extension:{store:native}}};
  globalThis.fetch=()=>assert.fail("only mock native");
  const client=createBackendClient();
  await client.health();
  for (const [id,data] of records)await client.put('chat-'+source.chatId,id,data,0);
  // An unnegotiated second client exercises the real parallel GET fallback
  // against the same in-memory TT storage, with no network traffic.
  const legacy = createBackendClient();
  const selected = !getMany ? { get: legacy.get.bind(legacy) } : capability ? client : {
    get: legacy.get.bind(legacy),
    getMany: (collection,ids,options) => legacy.getMany(collection,ids,{...options,negotiate:false}),
  };
  const index=createVectorIndex({ttTiming,client:selected,configProvider:()=>config,api:{embed:async()=>[[1,0]]},identityProvider:()=>identity,currentRoot:()=>source});
  return {index,source};
}
import {createLoadTimeline} from '../src/tt-load-timeline.js';
import {describeTiming} from '../src/tt-first-send.js';
function samples(p) {
  return p.samples.map(values => Object.fromEntries(p.columns.map((name,i)=>[name,values[i]])));
}
function clean(t,key){
  const prior=Object.getOwnPropertyDescriptor(globalThis,key);
  t.after(()=>{if(prior)Object.defineProperty(globalThis,key,prior);else delete globalThis[key];});
}
test('插桩通过 TT 原生适配器与存储锁，记录分段数字及有界逐批统计',async t=>{
  for(const k of ['navigator','__TAURITAVERN__','fetch'])clean(t,k);
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(_,cb)=>{await new Promise(r=>setTimeout(r,5));return cb()}}}});
  const ttTiming=createTtTiming();const open=ttTiming.begin();
  t.after(()=>ttTiming.cancel());const f=await fixture({ttTiming});open.target=f.source.chatId;open.finish('idle');
  const done=ttTiming.intercept('normal',ttTiming.generationStart());
  const result=await f.index.query({source:f.source,queryContext:{text:'QA'}});done('ready');
  assert.equal(result.diagnostic.status,'ready');assert.equal(result.candidates.length,9);
  const s=ttTiming.snapshot(true).open,profile=s.timeline.events.find(e=>e.action==='readProfile');
  assert.ok(profile);assert.equal(profile.observed,3);assert.equal(profile.batches,3);assert.ok(profile.lockMs>=6);assert.ok(profile.nativeSpanMs>=5);
  assert.equal(profile.totalMs,profile.queueMs+profile.lockMs+profile.nativeSpanMs+profile.otherMs);
  assert.equal(profile.batchReads, 3);
  assert.equal(profile.verified, 3);
  assert.equal(profile.parallelReads, 0);
  assert.equal(profile.samples.length, 3);
  assert.deepEqual(samples(profile).map(b => b.size), [4,4,1]);
  assert.ok(samples(profile).every(b => b.mode==='batch' && b.verified && b.checkMs>=0 && b.gapMs>=0));
  assert.ok(profile.nativeSumMs >= profile.nativeSpanMs);
  const exit=s.timeline.events.find(e=>e.action==='consumer_detached' && e.purpose==='query');
  assert.equal(exit.backfill.remaining,0);
  assert.equal(exit.waiter,s.firstSend.queries[0].loadWaiter);
  const owner=s.timeline.indexAttribution;
  assert.equal(owner.loadId,profile.loadId);
  assert.equal(owner.finished,true);
  assert.ok(owner.stages.lock.elapsedMs>=10);
  assert.ok(owner.stages.native.elapsedMs>0);
  assert.ok(describeTiming(s).首发索引期间的脚本入口.some(row=>row.includes('补读等锁')));
  assert.match(describeTiming(s).首发向量进度,/开始补读.*前台.*剩 0 批.*发布/);
  assert.doesNotMatch(JSON.stringify(profile),/aaaa1111|vector-chat|mock|recordId|witness|apple|苹果/);
  assert.match(describeTiming(s).首发向量补读,/3 批.*最慢批/);
  console.log('mock-profile',JSON.stringify(profile));
});
for (const mode of ['parallel','single']) test('TT 单读路径分开统计总经过和单笔累加 ' + mode, async t => {
  for (const name of ['navigator','__TAURITAVERN__','fetch']) clean(t,name);
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(_,cb)=>{
    await new Promise(r=>setTimeout(r,2)); return cb();
  }}}});
  const ttTiming=createTtTiming(),open=ttTiming.begin();
  t.after(()=>ttTiming.cancel());
  const f=await fixture({ttTiming,capability:false,getMany:mode==='parallel'});
  open.target=f.source.chatId;open.finish('idle');
  const done=ttTiming.intercept('normal',ttTiming.generationStart());
  const result=await f.index.query({source:f.source,queryContext:{text:'QA'}});
  done('ready');
  assert.equal(result.candidates.length,9);
  const openReport=ttTiming.snapshot(true).open;
  const stats=openReport.timeline.events.find(e=>e.action==='readProfile');
  assert.equal(stats.batches,mode==='parallel'?3:9);
  assert.equal(stats[mode+'Reads'],stats.batches);
  assert.equal(stats.verified,stats.batches);
  assert.equal(stats.observed,stats.batches);
  assert.equal(stats.batchReads+stats.unclassified,0);
  assert.ok(samples(stats).every(row=>row.verified && row.mode===mode && row.nativeSpanMs>=1 && row.lockMs>=0));
  assert.ok(stats.requestSumMs>stats.wallMs);
  assert.equal(stats.totalMs,stats.queueMs+stats.lockMs+stats.nativeSpanMs+stats.otherMs);
  if(mode==='parallel')assert.equal(stats.wallMs,stats.totalMs+stats.checkMs+stats.gapMs);
  else assert.ok(stats.totalMs>stats.wallMs);
  assert.match(describeTiming(openReport).首发向量补读,/含校验总经过.*单读请求累加/);
  assert.doesNotMatch(JSON.stringify(stats),/aaaa1111|vector-chat|mock|recordId|witness|apple|苹果/);
});
test('超过长任务明细容量时保留总数、时长及晚到峰值',t=>{
  clean(t,'PerformanceObserver');let add;
  globalThis.PerformanceObserver=class {
    static supportedEntryTypes=['longtask'];
    constructor(cb){add=cb} observe(){}takeRecords(){return []}disconnect(){}
  };
  const line=createLoadTimeline(0,()=>0,()=>()=>{}), stop=line.watch();
  add({getEntries:()=>Array.from({length:345},(_,i)=>({startTime:i*100,duration:i===344?1740:60}))});
  stop();const data=line.snapshot();
  assert.equal(data.dropped,217);assert.equal(data.tasks.length,128);
  assert.deepEqual(data.taskTotals,{count:345,durationMs:344*60+1740,peakMs:1740,peakAtMs:34400});
});
