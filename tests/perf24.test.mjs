import assert from 'node:assert/strict';
import test from 'node:test';
import {coverageAudit,safeCoverage} from '../src/v3/recall-coverage-audit.js';
import {modelTimeParts,createModelAudit,safeModelAudit} from '../src/v3/recall-model-audit.js';
import {bindTimeProof} from '../src/v3/recall-time-audit.js';
import {evaluateTimeBatches} from '../src/v3/time-engine.js';
import {describeTiming} from '../src/tt-first-send.js';

const read=(floorId,from=0,to=12)=>({floorId,from,to,totalCharacters:12,canonicalFingerprint:'private-canonical',userInputFingerprint:'private-user'});
const origin={id:'time-a',sourceRefs:[{floorId:'origin'}],stateRefs:[{sourceFloorId:'state'}]};
const receipt={selectedFloors:[{floorId:'story',rawWitnesses:[{floorId:'raw'}]}],
  selectedStates:[{sourceFloorId:'person'}],selectedLocationReferences:[{sourceFloorId:'place'}],
  selectedCseChanges:[{floorId:'delta',before:{sourceFloorId:'previous'},after:{sourceFloorId:'next'}}]};
const selected={mode:'selected',reminders:[{itemId:origin.id}],corrections:[],
  renderPlan:{floors:[{floorId:'story',items:[{sourceFloorIds:['grouped']}]}]}};
const source={floorMemories:[{floorId:'story',sourceFloorIds:['summary']}]};
const difference={kind:'append',directory:true};
function parts(bodyReads=[],opts={}) {
  const batches=[{id:'a',changes:opts.items??[origin],dependencies:[{floorId:'dependency'}],cutoffFloorId:'cutoff'},
    {id:opts.id??'b',changes:[],cutoffFloorId:'cutoff',bodyReads}];
  const stored={batches,head:{batchIds:batches.map(b=>b.id)},batchRecords:batches.map(b=>({id:b.id,revision:1}))};
  const sequences=opts.sequences??new Map(bodyReads.map(r=>[r.floorId,r.floorId==='far'?23:2]));
  return modelTimeParts(stored,'annual',0,null,sequences,opts.currentFloor??'current');
}
const check=(a,b,extra={})=>coverageAudit(a,b,extra.deps??selected,extra.receipt??receipt,source,
  {...difference,...extra.diff},extra.live??source);
const arrive=(f,options)=>check(parts(),parts([read(f)]),options);

test('perf24 区间去重并独立标出边界，不把中间空白算成已读',()=>{
  const a=parts([read('spare',0,4),read('far')]);
  const b=parts([read('far'),read('spare',0,4),read('far')],{id:'other'});
  const c=check(a,b);
  assert.equal(c.status,'unchanged');
  assert.deepEqual(c.before,c.after);
  assert.deepEqual([c.after.coverageStart,c.after.coverageEnd,c.after.floors,c.after.records],[2,23,2,2]);
  assert.equal(c.addedRecords,0);
  assert.match(c.after.coverageFingerprint,/^[a-f0-9]{8}$/);
  const extended=check(a,parts([read('spare',0,4),read('spare',4,12),read('far')]));
  assert.deepEqual([extended.status,extended.addedFloors,extended.addedRecords,extended.removedRecords],['coverage-change',0,1,0]);
  assert.notEqual(extended.before.coverageFingerprint,extended.after.coverageFingerprint);
});
test('perf24 同一楼层换内容版本、序号、时间或用户来源仍能识别，移出也复核',()=>{
  const row=read('origin'),a=parts([row]);
  for (const b of [parts([row],{sequences:new Map([['origin',3]])}),...['canonicalFingerprint','timeSourceFingerprint',
    'userInputFingerprint'].map(key=>parts([{...row,[key]:'another'}]))]){
    const d=check(a,b);
    assert.deepEqual([d.addedRecords,d.removedRecords,d.addedFloors,d.removedFloors,d.selectedDependency],[1,1,0,0,'touch']);
  }
  const lost=check(a,parts());
  assert.deepEqual([lost.removedFloors,lost.removedRecords,lost.after.coverageEnd,lost.selectedDependency],[1,1,undefined,'touch']);
});
test('perf24 时间、校正、前序、归并摘要、状态、地点和选中正文来源均计入',()=>{
  for(const f of ['cutoff','dependency','origin','state','story','raw','summary','person','place','delta','previous','next','grouped'])
    assert.equal(arrive(f).selectedDependency,'touch',f);
  assert.equal(arrive('origin',{deps:{mode:'selected',reminders:[],corrections:[{itemId:origin.id}]}}).selectedDependency,'touch');
  const newer={...origin,sourceRefs:[{floorId:'replacement'}]};
  assert.equal(check(parts(),parts([read('replacement')],{items:[newer]})).selectedDependency,'touch');
  const d=check(parts(),parts([read('origin')],{items:[newer]}));
  assert.equal(d.selectedDependency,'touch');
});
test('perf24 直接无交集、可能背景、无法核实分开，绝不把背景记为安全',()=>{
  assert.equal(arrive('spare').selectedDependency,'no-overlap');
  const background=arrive('spare',{live:{floorMemories:[{floorId:'other',sourceFloorIds:['spare']}]}});
  assert.equal(background.selectedDependency,'possible-background');
  assert.equal(arrive('current').selectedDependency,'unknown');
  for (const extra of [{receipt:{}},{receipt:{...receipt,qianshiProgress:{}}},
    {receipt:{...receipt,selectedFloors:[{floorId:'x',backgroundRefs:[{}]}]}},
    {live:{floorMemories:Array(193).fill({floorId:'test'})}},
    {deps:{...selected,reminders:[{itemId:'unavailable'}]}},
    ...['partial','priorFailure','bindings','other','order','manual','records','annual','edits'].map(k=>({diff:{[k]:true}}))])
    assert.equal(arrive('spare',extra).selectedDependency,'unknown');
  const label=describeTiming({firstSend:{vectorAtIntercept:{}},vectorState:{}},null,{modelAudit:{coverage:background}}).模型选材核对;
  assert.match(label,/可能触碰背景来源/);
});
test('perf24 无效区间、超量、缺序号、缺来源均不推断完整覆盖',()=>{
  for(const rows of [[read('x',8,4)],[read('x',0,13)],Array(65).fill(read('x'))])
    assert.equal(check(parts(),parts(rows)),undefined);
  const result=check(parts(),parts([read('x')],{sequences:new Map()}));
  assert.equal(result.after.coverageStart,undefined);
  assert.equal(result.selectedDependency,'unknown');
  assert.equal(check(parts(),parts([read('x')],{items:Array(49).fill(origin)})).selectedDependency,'unknown');
});
test('perf24 仅导出短标签、数字和固定类型，不保存内部引用或原始来源',()=>{
  const c=arrive('private-floor');
  const result=safeCoverage({...c,selectedDependency:'private',extra:'private',after:{...c.after,floorId:'private'}});
  assert.equal(result.selectedDependency,'unknown');
  assert.doesNotMatch(JSON.stringify(result),/private|origin|cutoff|sourceRefs|canonical/);
  assert.equal(safeCoverage({...c,addedFloors:-1}),undefined);
  assert.equal(safeCoverage({...c,after:{...c.after,coverageFingerprint:'private-user'}}),undefined);
  assert.equal(safeCoverage({...c,removedRecords:65}),undefined);
  assert.deepEqual(safeModelAudit({coverage:c}).coverage,c);
});
test('perf24 日期回放沿用已建索引，只统计可达且通过校验的阅读记录',()=>{
  const floor={id:'valid',assistantSeq:33},scope=new Map();
  const batch={cutoffFloorId:'valid',bodyReads:[read('valid'),read('missing'),read('invalid',3,1)]};
  const unreachable={...batch,cutoffFloorId:'absent',bodyReads:[read('invalid')]};
  const input=[batch,unreachable],ctx={floors:[floor,{id:'invalid',assistantSeq:4}]};
  const before=evaluateTimeBatches(input,ctx);
  assert.deepEqual(evaluateTimeBatches(input,ctx,scope),before);
  assert.deepEqual([...scope],[['valid',33]]);
});
test('perf24 索引超时、根变化或核验缺失时不报无交集，下一次核验清除旧信号',()=>{
  const make=(r,rows)=>{
    const value={fingerprint:'fingerprint-'+r,reminders:[{itemId:origin.id}],corrections:{}};
    const p=parts(rows,{id:'b'+r});
    bindTimeProof(value,()=>{},r,()=>{},null,{parts:p,covered:false,stored:{batches:[]}});
    return value;
  };
  const before=make(1,[]),after=make(2,[read('spare')]);
  for(const kind of ['ready','timeout','root','missing']){
    const timings={timeProjections:[{phase:'commit',cacheHit:false,audit:{verified:{matched:kind!=='missing'}}}]};
    let root=3;
    const audit=createModelAudit({},()=>({root,index:'resident',load:1,epoch:4}),timings);
    audit.phase('model');audit.vector({status:kind==='timeout'?'VECTOR_INDEX_LOAD_TIMEOUT':'ready'});audit.phase('parse');
    if (kind==='root') root++;
    audit.commit(before,after,selected,receipt,source,source);
    assert.equal(timings.modelAudit.coverage.selectedDependency,kind==='ready'?'no-overlap':'unknown');
    audit.commit(after,null,selected,receipt,source,source);
    assert.equal(timings.modelAudit.coverage,undefined);
  }
});
