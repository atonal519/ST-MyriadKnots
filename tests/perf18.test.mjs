import assert from 'node:assert/strict';
import {test} from 'node:test';
import {makeSource,queryContext} from './tt-recall-work-fixture.js';
import {selectRecall} from '../src/v3/recall-selector.js';
import {createSelectionEvidence,validReplay,matchesReplay,sameReminderInputs} from '../src/v3/recall-selection-evidence.js';
import {safeTimeOutcome} from '../src/v3/recall-time-audit.js';
import {boundedSelection,scoringInputs} from '../src/v3/recall-pair-proof.js';

test('perf21 corpus includes ordered tokens, N, document frequency and all query groups',()=>{
  const key=(a,b='same car',q='same same')=>scoringInputs({reminders:[
    {itemId:'first',rankText:a},{itemId:'second',rankText:b}]},{text:q},0);
  const sample=key('ＳＡＭＥ！ same dog');
  assert.equal(sample,key('same same dog'));
  const [,groups,,n,total,avg,df]=JSON.parse(sample);
  assert.equal(n,2);
  assert.equal(total,5);
  assert.equal(avg,2.5);
  assert.deepEqual(df,[['same',2],['dog',1],['car',1]]);
  assert.deepEqual(groups[0][1],[['same',2]]);
  assert.notEqual(sample,key('dog same same'));
  assert.notEqual(sample,key('same same dog','same car','same'));
  assert.notEqual(sample,key('same same egg'));
  for (const n of [0,1,3])assert.throws(()=>scoringInputs({reminders:Array(n).fill({rankText:'same'})},{},0));
  assert.throws(()=>key('x'.repeat(2049)));
});
test('perf21 local replay fails closed on cancellation, step cap or a slow final step',()=>{
  const stop=new AbortController();
  let count=0,time=0;
  const endless={next(){ count++; return {done:false}; }};
  assert.equal(boundedSelection(endless,null,()=>0),undefined);
  assert.equal(count,512);
  const run=step=>boundedSelection({next:step},stop.signal,()=>time);
  assert.equal(run(()=>({done:true,value:1})),1);
  assert.equal(run(()=>{time+=16;return {done:true,value:1};}),undefined);
  assert.equal(run(()=>{time+=16;return {done:false};}),undefined);
  assert.equal(run(()=>{stop.abort();return {done:true,value:1};}),undefined);
  assert.equal(run(()=>assert.fail('aborted')),undefined);
});
test('perf21 diagnostic contains only a known proof and bounded counters',()=>{
  const values={selectionGate:'identical',selectionProof:'bounded-replay',pairMs:2,pairRuns:1};
  assert.deepEqual(safeTimeOutcome(values),values);
  assert.deepEqual(safeTimeOutcome({selectionGate:'raw',selectionProof:'personal',pairMs:Infinity,pairRuns:2}),{});
});

const row = {itemId:'qa-only-key',type:'deadline',distance:0,rankText:'归还钥匙',text:'月湾档案员今日归还钥匙'};
function prepared(count=1) {
  const source=makeSource(count);
  source.cseChanges=[];
  source.timeProjection={reminders:[row],corrections:{},fingerprint:'sha256:'+'a'.repeat(64)};
  return source;
}
async function simulate(change, source=prepared()) {
  const ev=createSelectionEvidence(source);
  const before=JSON.stringify(source);
  let other;
  const result=selectRecall({source,queryContext,contextSize:32000,selectionEvidence:{
    capture(frame){
      const pair=ev.capture(frame);
      if(pair)return {capture(b){
        other=b.result;
        pair.capture(change?change(structuredClone(b)):b);
      }};
    }
  }});
  const receipt={...source,timeDependencies:{...result.timeDependencies,renderPlan:{limits:result.limits}},
    selectedFloors:result.floors,selectedStates:result.states,selectedCseChanges:result.cseChanges,
    selectedLocationReferences:result.locationReferences,storylines:result.storylines,
    stages:result.stages,injectionText:result.injectionText};
  const cert=await ev.seal(receipt,result);
  assert.equal(JSON.stringify(source),before);
  assert.doesNotMatch(JSON.stringify(cert),/qa-only|月湾|访客|归还|floor-|memory-/);
  return {cert,receipt,other};
}
test('perf18 compare the exact B prompt and signed source bindings after re-rendering',async()=>{
  const {cert,receipt,other}=await simulate();
  assert.equal(validReplay(cert),true);
  assert.ok(Object.isFrozen(cert));
  const rendered={...receipt,injectionText:other.injectionText};
  assert.ok(await matchesReplay(cert,rendered));
  assert.equal(await matchesReplay(cert,{...rendered,selectedFloors:[]}),false);
  assert.equal(await matchesReplay(cert,{...rendered,injectionText:' '+other.injectionText}),false);
  assert.equal(validReplay({...cert,ranking:undefined}),false);
  assert.equal(validReplay({...cert,inputCount:2}),false);
});
for(const [name,change] of Object.entries({
  score:b=>{b.recentHistory[0].score=87;},
  candidate:b=>{b.recentHistory[0].floorId='different';},
  mapping:b=>{b.source.entities[0].displayName='different';},
  budget:b=>{b.result.limits.estimatedTokenBudget++;},
  clipping:b=>{b.result.stages.recentSummaryDroppedByBudget++;},
  binding:b=>{b.result.floors[0].floorId='different';},
}))test('perf18 same prompt alone does not prove equivalence after changing '+name,async()=>{
  const {cert,other}=await simulate(b=>{change(b);return b;});
  assert.ok(other.injectionText);
  assert.equal(cert.replayCount,1);
  assert.equal(cert.reason,'different');
  assert.equal(validReplay(cert),false);
});
test('perf18 never replays large or multiple inputs and skips an empty time layer',async()=>{
  const large=await simulate(null,prepared(33));
  assert.equal(large.cert.replayCount,0);
  assert.equal(validReplay(large.cert),false);
  const source=prepared();
  source.timeProjection.reminders.push({...row,itemId:'qa-only-second'});
  const multiple=await simulate(null,source);
  assert.equal(multiple.cert.inputCount,2);
  assert.equal(multiple.cert.replayCount,0);
  assert.equal(validReplay(multiple.cert),false);
  source.timeProjection.reminders=[];
  assert.equal(createSelectionEvidence(source),undefined);
});
test('perf18 diagnostics only accept a short hex digest, an enumerated proof and known fields',()=>{
  assert.deepEqual(safeTimeOutcome({receiptSourceReuse:'QA-PRIVATE',selectionReuse:'raw',timeProjectionReuse:'independent-slice'}),{});
  assert.deepEqual(safeTimeOutcome({proof:'QA-PRIVATE',evidenceTag:'a'.repeat(64),inputs:'raw'}),{});
  assert.deepEqual(safeTimeOutcome({proof:'unproven',evidenceTag:'a'.repeat(12),modelInput:'raw'}),
    {proof:'unproven',evidenceTag:'a'.repeat(12)});
});
test('perf20 counters ignore text, nested records, non-integers, and out-of-range values',()=>{
  const input={multi:1,scored:2,ranked:1,bindings:3,notReselected:1,sourceBlocked:0};
  const out=safeTimeOutcome({batchStats:{...input, unknownKey:'private',deleted:-1,state:NaN,place:Infinity,
    cut:1.5,replayMs:9e8,added:[],before:{id:'private'},titleOnly:'private',content:'private'}});
  assert.deepEqual(out,{batchStats:input});
});
test('perf18 external providers with unchanged version labels cannot hide reminder edits',async()=>{
  const source=prepared();
  source.timeProjection.reminders.push({...row,itemId:'second'});
  const {cert}=await simulate(null,source);
  assert.equal(cert.projection,undefined);
  assert.ok(await sameReminderInputs(cert,structuredClone(source.timeProjection)));
  source.timeProjection.reminders[1].rankText='changed but same id and rendered text';
  assert.equal(await sameReminderInputs(cert,source.timeProjection),false);
  assert.equal(await sameReminderInputs(cert,null),false);
});
