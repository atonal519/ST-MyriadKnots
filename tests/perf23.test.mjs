import test from 'node:test';
import assert from 'node:assert/strict';
import { bindTimeProof } from '../src/v3/recall-time-audit.js';
import { compareModelTime, modelTimeParts, safeModelAudit } from '../src/v3/recall-model-audit.js';
import { evaluateTimeBatches } from '../src/v3/time-engine.js';

function projection(ids,rev=1,options={}) {
  const batches=ids.map((id,i)=>({id,changes:[],cutoffFloorId:'f',...options.rows?.[i]}));
  const stored={revision:rev,head:{batchIds:ids,chatId:'mock'},batches,batchRecords:ids.map((id,i)=>({id,revision:options.versions?.[i]??1}))};
  const value={reminders:[{itemId:'private-item',label:options.label??'private-label'}],fingerprint:'tag'+rev};
  const parts=modelTimeParts(stored,'annual',options.corrections??0,options.publication);
  bindTimeProof(value,()=>{},rev,()=>{},null,{stored,covered:false,parts});
  return value;
}
const diff=(a,b)=>compareModelTime(a,b,{reminders:a.reminders});
const base=projection(['a','b']);
test('perf23 目录追加、重排、替换、缩短与混合写入分开记录',()=>{
  for (const [layout,ids] of [['append',['a','b','c']],['reorder',['b','a']],['replace',['a','c']],
    ['shorter',['a']],['mixed',['x','a','b']]]) {
    const d=diff(base,projection(ids,2));
    assert.equal(d.layout,layout);assert.equal(d.records,false);
  }
  assert.equal(diff(base,projection(['b','a'],2,{versions:[2,1]})).records,true);
  const both=diff(base,projection(['a','b','c'],2,{versions:[2,1,1]}));
  assert.equal(both.kind,'other');assert.equal(both.records,true);assert.equal(both.appended,1);
});
test('perf23 追加阅读记录、普通变化、手动和部分处理分别统计，原有提醒变化优先',()=>{
  const rows={2:{bodyReads:[{floorId:'private-floor'}]},3:{manualEdit:true,changes:[{}]},
    4:{status:'partial',changes:[{}]},5:{changes:[{}]}};
  const d=diff(base,projection(['a','b','c','d','e','f','g'],3,{rows,label:'new'}));
  assert.equal(d.kind,'selected');
  assert.deepEqual([d.appended,d.empty,d.body,d.edits,d.manual,d.partial],[5,2,1,1,1,1]);
  const audit=safeModelAudit({difference:{...d,raw:rows,ids:['private-id']}});
  assert.deepEqual(audit.difference,d);
  assert.doesNotMatch(JSON.stringify(audit),/private|floorId|raw|ids/);
  assert.deepEqual(safeModelAudit({difference:{layout:'private',appended:3}}).difference,{kind:'unknown'});
  assert.equal(diff(base,projection(['a','b','c'],3,{rows:{2:{bodyReads:'bad'}}})).empty,undefined);
});
test('perf23 缺失版本、重复编号、目录倒退、同一目录版本冲突时不作判断',()=>{
  for (const probe of [projection(['a','b','a'],2),projection(['a','b','c'],2,{versions:[1,0,1]}),
    projection(['a','b','c'],1),projection(['','b'],2),projection(['a'.repeat(129)],2)])
    assert.deepEqual(diff(base,probe),{kind:'unknown'});
  assert.deepEqual(diff(projection(['b'],2),base),{kind:'unknown'});
  assert.equal(modelTimeParts({head:{batchIds:['a']},batches:[{}],batchRecords:[{id:'stale',revision:1}]},'',0),null);
});
test('perf23 超限不判断投影等价，独立目录最多 512 批，新增明细最多 24 批',()=>{
  const ids=Array.from({length:513},(_,i)=>'id-'+i);
  for(const n of [24,360,511]){
    const d=diff(projection(ids.slice(0,n)),projection(ids.slice(0,n+1),3));
    assert.deepEqual([d.kind,d.appended,d.empty],['unknown',1,1]);
  }
  assert.deepEqual(diff(projection(ids.slice(0,512)),projection(ids,2)),{kind:'unknown'});
  const many=diff(projection(ids.slice(0,3)),projection(ids.slice(0,28),2));
  assert.equal(many.appended,25);assert.equal(many.empty,undefined);
  const long=diff(base,projection(['a','b','c'],2,{label:'x'.repeat(40000)}));
  assert.equal(long.kind,'unknown');assert.equal(long.appended,1);assert.equal(long.selected,undefined);
});
test('perf23 重复阅读、覆盖变化、楼号与依赖变化互相独立，越界时省略',()=>{
  const row={sourceKeys:['test-private-key'],dependencies:[{floorId:'f',memoryId:'private-memory'}],
    bodyReads:[{floorId:'f',from:0,to:7,totalCharacters:8,canonicalFingerprint:'private-content'}],
    clockWitnesses:[{floorId:'f',clockContentFingerprint:'private-clock'}]};
  const first=projection(['a'],1,{rows:[row]});
  const check=r=>diff(first,projection(['a','b'],2,{rows:[row,r]}));
  const same=check(row);
  assert.deepEqual([same.coverageChanged,same.floorsChanged,same.dependenciesChanged],[false,false,false]);
  const more=check({...row,bodyReads:[{...row.bodyReads[0],to:8}]});
  assert.deepEqual([more.coverageChanged,more.floorsChanged,more.dependenciesChanged],[true,false,false]);
  for(const r of [{sourceKeys:['new']},{clockWitnesses:[{floorId:'f',clockContentFingerprint:'other'}]},
    {dependencies:[{floorId:'f',memoryId:'other'}]}]){
    const d=check({...row,...r});
    assert.deepEqual([d.coverageChanged,d.floorsChanged,d.dependenciesChanged],[false,false,true]);
  }
  assert.equal(check({...row,cutoffFloorId:'another'}).floorsChanged,true);
  assert.equal(check({...row,dependencies:Array(65).fill(row.dependencies[0])}).dependenciesChanged,undefined);
  assert.equal(check({...row,bodyReads:[{...row.bodyReads[0],to:9}]}).coverageChanged,undefined);
  assert.doesNotMatch(JSON.stringify(same),/private/);
});
test('perf23 写入来源只对应本档本次成功发布，拒绝误认其他头、记录或未授权字段',()=>{
  const witness={revision:3,id:'c',chatId:'mock',writer:'retry',sameAttempt:true,priorFailure:true};
  const select=publication=>diff(base,projection(['a','b','c'],3,{publication}));
  assert.equal(select(witness).writer,'retry');
  for(const change of [{revision:2},{chatId:'other'},{id:'previous'}])
    assert.equal(select({...witness,...change}).writer,undefined);
  const redacted=safeModelAudit({timeProjectionReuse:'private',difference:{...select(witness),writer:'private',sameAttempt:'private'}});
  assert.doesNotMatch(JSON.stringify(redacted),/private|writer|sameAttempt|timeProjectionReuse/);
});
test('perf23 回放只复制最终事项，拒绝失效前序和整组冲突，保留独立更新和已读范围',()=>{
  const change=(id,key,prior)=>({id,observationKey:key,previousObservationKey:prior,nested:{key}});
  const row=(id,changes)=>({id,cutoffFloorId:'f',sourceKeys:[id],changes});
  const first=row('one',[change('a','a1'),change('b','b1')]);
  const second=row('two',[change('a','a2','a1'),change('b','b2','b1')]);
  const invalid=row('bad',[change('a','a3','a2'),change('b','b3','b1'),change('c','c1')]);
  invalid.mergeGroups=[{itemIds:['a','b']}];
  const final=row('three',[change('a','a4','a2')]);
  final.bodyReads=[{floorId:'f',canonicalFingerprint:'body',from:0,to:8,totalCharacters:8}];
  const input=[first,second,invalid,final], source={floors:[{id:'f'}]};
  const before=structuredClone(input);
  const r=evaluateTimeBatches(input,source);
  assert.deepEqual(r.items.map(i=>i.observationKey),['a4','b2','c1']);
  assert.deepEqual([...r.processedSourceKeys],['one','two','three']);
  assert.deepEqual(r.validBatches,[first,second,final]);
  assert.equal(r.bodyReads.get('f').length,1);
  r.items[0].nested.key='edited';
  assert.deepEqual(input,before);
  assert.equal(evaluateTimeBatches(input,source).items[0].nested.key,'a4');
  assert.throws(()=>evaluateTimeBatches([{...first,mergeGroups:{}}],source),TypeError);
});
