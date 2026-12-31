import test from 'node:test';
import assert from 'node:assert/strict';
import {createTimeStore} from '../src/v3/time-runtime.js';
import {TIME_HEAD_ID} from '../src/v3/time-engine.js';
import {createProjectionCheck,projectionDiagnostic} from '../src/v3/recall-time-check.js';
import {queuedTimeFixture} from './tt-time-recall-fixture.js';
import {coverageAudit,safeCoverage} from '../src/v3/recall-coverage-audit.js';
import {modelTimeParts} from '../src/v3/recall-model-audit.js';
import {describeTiming} from '../src/tt-first-send.js';

function setup(t,platform){
  const clock={now:0};
  for(const [key,value] of Object.entries({performance:{now:()=>clock.now},navigator:{userAgentData:{platform}},
    __TAURITAVERN__:platform==='ST'?undefined:{api:{extension:{store:{}}}}})){
    const prior=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>prior?Object.defineProperty(globalThis,key,prior):delete globalThis[key]);
  }
  return {clock,...queuedTimeFixture({createTimeStore,headId:TIME_HEAD_ID,clock,size:360})};
}
for(const platform of ['Windows','Android','ST'])for(const scenario of ['registration','stop','deadline','expireDuringGet',
  'reset','ordinary','sharing','newContent','missing','wrongOrder','wrongGeneration','reentered','noCertificate','unconfirmed','failed',
  'wrongSourceVersion','lostResponse','source','partial','manual','anotherChat','noFirstHead','conflict']){
  test('perf25 '+platform+' 263/343ms '+scenario,async t=>{
    const f=setup(t,platform);
    const {chatId:id,store,client,calls,clock}=f;
    await store.read(id); f.reset();
    const controller=new AbortController();
    const check=createProjectionCheck(scenario==='source'?'source':'commit',controller.signal,15000);
    check.step('read');
    if(scenario!=='noCertificate')check.selectedHead=scenario==='wrongSourceVersion'?2:1;
    const lock=Promise.withResolvers(),gate=Promise.withResolvers(),put=client.put,get=client.get;
    let epoch;
    client.get=async(...args)=>{
      const r=await get(...args);
      if(calls.heads===1){
        await lock.promise;
        if(scenario==='noFirstHead')return {data:null,revision:0};
      }else{
        clock.now+=41;
        if(scenario==='missing')return {data:null,revision:0};
        if(scenario==='wrongOrder')r.data.batchIds.reverse();
        if(scenario==='wrongGeneration')r.generationId='other';
        if(scenario==='conflict')r.revision++;
        if(scenario==='expireDuringGet')clock.now=15000;
        if(scenario==='reentered')store.invalidate(id);
      }
      return r;
    };
    client.put=async(...args)=>{
      await gate.promise;
      if(scenario==='failed')throw Object.assign(Error('reject'),{ttWriteSubmitted:false});
      const result=await put(...args);
      if(scenario==='lostResponse')throw Error('lost');
      if(scenario==='unconfirmed')result.generationId='other';
      return result;
    };
    const checking=store.read(id,{timeCheck:check,onVersion:v=>{epoch=v}});
    const shared=scenario==='sharing'&&store.read(id);
    clock.now=263;
    const head={...f.head,lastRun:{status:scenario==='partial'?'partial':'running',manual:scenario==='manual'}};
    if(scenario==='newContent')head.batchIds.push('more');
    const writing=store.putHead(id,head,1,undefined,scenario!=='ordinary');
    clock.now=343;lock.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    const during=check.snapshot('inProgress');
    assert.equal(during.read.invalidatedMs,263);
    if(scenario==='registration'&&platform!=='ST')assert.equal(during.headRecheck,'waiting');
    clock.now=scenario==='deadline'?15000:441;
    if(scenario==='stop')controller.abort();
    if(scenario==='reset')store.invalidate();
    if(scenario==='anotherChat')store.invalidate('different');
    gate.resolve();
    if(scenario==='failed')await assert.rejects(writing,/reject/);else await writing;
    const value=await checking;
    const timing=check.finish(value?'ready':'unavailable');
    const safe=projectionDiagnostic({timeProjections:[timing]}).timeProjections[0];
    assert.equal(safe.budgetMs,15000);
    assert.doesNotMatch(JSON.stringify(safe),/synthetic|v3-time-batch|checked|generationId|lastRun/);
    // Other consumers and native ST finish the original batch read.
    assert.equal(calls.reads.length,shared || platform==='ST' && scenario!=='noFirstHead'?360:0);
    assert.equal(calls.writes,scenario==='failed'?0:1);
    if(shared)assert.equal((await shared).revision,1);
    if(scenario==='registration'&&platform!=='ST'){
      assert.deepEqual([value.revision,value.batches.length,epoch,calls.heads,safe.headRecheck,safe.headRecheckMs],[2,360,2,2,'confirmed',139]);
      assert.equal(value.head.lastRun.status,'running');
      assert.equal(safe.cacheHit,false);
      value.batches[0].label='test';
      assert.notEqual((await store.read(id)).batches[0].label,'test');
    }else{
      assert.equal(value,null);
      assert.notEqual(safe.headRecheck,'confirmed');
      const extra=platform!=='ST'&&['missing','wrongOrder','wrongGeneration','reentered','expireDuringGet','conflict'].includes(scenario);
      assert.equal(calls.heads,extra||scenario==='lostResponse'?2:1);
    }
  });
}

const live={chatId:'private-chat',headCheckpointId:'private-head',narrativeGeneration:'private-gen',rootRevision:7,floorMemories:[]};
const row=(from,to,extra={})=>({floorId:'private-floor',canonicalFingerprint:'private-body',timeSourceFingerprint:'private-clock',
  userInputFingerprint:'private-user',from,to,totalCharacters:12,...extra});
function parts(groups,ordinal=5){
  const batches=groups.map((bodyReads,i)=>({id:'x'+i,cutoffFloorId:'private-floor',changes:[],bodyReads}));
  return modelTimeParts({head:{batchIds:batches.map(x=>x.id)},batches,batchRecords:batches.map(({id})=>({id,revision:1}))},
    'annual',0,null,new Map([['private-floor',ordinal]]),'private-floor');
}
const base=parts([[row(0,12)]]);
const compare=(after,active=live,d={})=>coverageAudit(base,after,{},null,live,{directory:true,kind:'directory',...d},active);
test('perf25 精确比较同楼同版本区间并集、批次及顺序，诊断脱敏',()=>{
  for(const groups of [[[row(0,6),row(6,12)]],[[row(6,12)],[row(0,7)]],[[row(0,12)],[row(0,12)]]]){
    const c=compare(parts(groups));
    assert.equal(c.status,'read-index-representation-only');
    assert.notEqual(c.before.rawReadRangesFingerprint,c.after.rawReadRangesFingerprint);
    assert.equal(c.before.canonicalCoverageFingerprint,c.after.canonicalCoverageFingerprint);
    assert.equal(c.after.readBatches,groups.length);
    assert.deepEqual(safeCoverage(c),c);
    assert.doesNotMatch(JSON.stringify(c),/private|batchIds|floorId/);
    const label=describeTiming({firstSend:{vectorAtIntercept:{}},vectorState:{}},null,{modelAudit:{coverage:c}}).模型选材核对;
    assert.match(label,/已读区间并集相同/);
  }
});
test('perf25 缺口、变更正文、来源、AI序号、根或绑定变化不算等价',()=>{
  const split=parts([[row(0,6),row(6,12)]]);
  for(const active of ['chatId','narrativeGeneration','headCheckpointId','rootRevision'].map(k=>({...live,[k]:null})))
    assert.equal(compare(split,active).status,'coverage-change');
  for(const key of ['bindings','annual','records','other','dependenciesChanged','floorsChanged','partial','manual'])
    assert.equal(compare(split,live,{[key]:true}).status,'coverage-change');
  for(const other of [parts([[row(0,5),row(6,12)]]),parts([[row(0,12)]],6),
    ...['memoryId','canonicalFingerprint','timeSourceFingerprint','userInputFingerprint'].map(k=>parts([[row(0,12,{[k]:'different'})]]))]){
    const d=compare(other);
    assert.equal(d.status,'coverage-change');
    // Deliberately forge a display-tag collision. Classification stays exact.
    other.scope.summary.canonicalCoverageFingerprint=d.before.canonicalCoverageFingerprint;
    assert.equal(compare(other).status,'coverage-change');
  }
  assert.equal(compare(parts([Array(65).fill(row(0,1))])),undefined);
});
