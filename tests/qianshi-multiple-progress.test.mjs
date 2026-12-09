import test from 'node:test';
import assert from 'node:assert/strict';
import { compileQianshiDelta, projectQianshiGraph, projectQianshiTimeline, projectQianshiRecall, hasUnfinishedQianshiHistory, publicQianshiSnapshot } from '../src/v3/qianshi-domain.js';
const id = n => `${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`;
const floor = n => ({id:id(n),assistantSeq:n,hostLocator:{messageIndex:n*2},content:{canonicalContent:'场景'}});
const memory = (n,d) => ({id:id(n+100),floorId:id(n),recordStatus:'active',chronology:[],qianshiDelta:d});
const compile = (n,events,bindings=[],extra={}) => compileQianshiDelta({floor:floor(n),packet:{qianshi:{events,order:[]}},candidateBindings:bindings,...extra}).then(structuredClone);
async function fixture() {
  const prior=await compile(1,[{key:'a',title:'修烤箱',description:'烤箱待修',status:'planned',matter:true},{key:'b',title:'搬家',description:'搬家待办',status:'planned',matter:true},{key:'c',title:'家宴',description:'下周家宴',status:'planned',matter:true}]);
  const bindings=prior.events.map((e,i)=>({key:`candidate-${i+1}`,kind:'matter',title:e.title,matterId:e.matterId,latestEventIds:[e.id]}));
  const reachable=d=>({floors:[floor(1),floor(2)],floorMemories:[memory(1,prior),memory(2,d)],entities:[]});
  return {prior,bindings,reachable};
}
const scene={key:'event-1',title:'准备搬家',description:'烤箱已修好，两人仍在整理搬家物品，并提及下周家宴。',status:'completed',matter:true};
test('同场三个事项分别保存状态，context不改变状态，时间线与召回保留一条场景',async()=>{
 const {prior,bindings,reachable}=await fixture();
 const d=await compile(2,[{...scene,links:[{candidateKey:'candidate-1',kind:'progress',status:'completed',description:'烤箱已修好',following:false},{candidateKey:'candidate-2',kind:'progress',status:'inProgress',description:'仍在整理搬家物品',following:true},{candidateKey:'candidate-3',kind:'context'}]}],bindings);
 assert.equal(d.status,'ready');
 const p=projectQianshiGraph(reachable(d));
 assert.equal(p.matters.find(m=>m.matterId===prior.events[0].matterId).status,'completed');
 assert.equal(p.matters.find(m=>m.matterId===prior.events[1].matterId).status,'inProgress');
 assert.equal(p.matters.find(m=>m.matterId===prior.events[1].matterId).description,'仍在整理搬家物品');
 assert.equal(p.matters.find(m=>m.matterId===prior.events[2].matterId).status,'planned');
 const narrative=d.events.find(e=>!e.narrativeEventId);
 assert.equal(d.events.filter(e=>e.narrativeEventId===narrative.id).length,2);
 const recalled=projectQianshiRecall(reachable(d),{selectedEventIds:d.events.map(e=>e.id)});
 assert.deepEqual(recalled.eventIds,[narrative.id]);
 const timeline=projectQianshiTimeline(p);
 assert.equal(JSON.stringify(timeline).includes('narrativeEventId'),false);
});
test('旧式多个progress共用completed只保场景，明确的逐项判断仍接收',async()=>{
 const {bindings,reachable}=await fixture();
 const d=await compile(2,[{...scene,links:[{candidateKey:'candidate-1',kind:'progress',status:'completed',description:'烤箱已修好'},{candidateKey:'candidate-2',kind:'progress'}]}],bindings);
 assert.equal(d.status,'partial'); assert.equal(d.associationReviewRequired,true);
 assert.equal(d.events.length,2); assert.equal(hasUnfinishedQianshiHistory({qianshiDelta:d}),true);
 const p=projectQianshiGraph(reachable(d));
 assert.equal(p.matters.find(m=>m.matterId===bindings[1].matterId).status,'planned');
 assert.equal(p.coverage.partialFloors,1); assert.equal(p.coverage.completeFloors,1);
 assert.match(d.reason,/场景|事件/); assert.match(d.reason,/整理/);
});
test('一个progress加不同context沿旧单进展状态接收',async()=>{
 const {bindings}=await fixture();
 const d=await compile(2,[{...scene,links:[{candidateKey:'candidate-1',kind:'progress'},{candidateKey:'candidate-3',kind:'context'}]}],bindings);
 assert.equal(d.status,'ready'); assert.equal(d.events.length,1);assert.equal(d.events[0].matterId,bindings[0].matterId);assert.equal(d.events[0].status,'completed');
});
test('未知候选不丢场景、不阻其他确定的逐项结果',async()=>{
 const {bindings}=await fixture();
 const d=await compile(2,[{...scene,links:[{candidateKey:'candidate-1',kind:'progress',status:'completed',description:'烤箱已修好'},{candidateKey:'candidate-999',kind:'progress',status:'inProgress',description:'仍在整理'}]}],bindings);
 assert.equal(d.status,'partial');assert.equal(d.events.length,2);assert.equal(d.associationReviewRequired,true);
});
test('旧楼明确引用冲突可定向整理，其他保旧partial保持完成',()=>{
 const old={status:'partial',reason:'1 项内容未能完整整理：第 1 件事件引用了不存在或互相冲突的旧事项，本条未保存。',events:[{id:id(1)}],relations:[]};
 assert.equal(hasUnfinishedQianshiHistory({qianshiDelta:old}),true);
 assert.equal(hasUnfinishedQianshiHistory({qianshiDelta:{...old,reason:'原记录已保留，部分先后关系未保存。'}}),false);
});
test('未知关联类型及同事项冲突只阻对应关联，重复相同引用兼容',async()=>{
 const {bindings,reachable}=await fixture();
 const good={candidateKey:'candidate-2',kind:'progress',status:'inProgress',description:'仍在准备搬家'};
 const d=await compile(2,[{...scene,links:[{candidateKey:'candidate-1',kind:'progress',status:'completed',description:'已完成'},{candidateKey:'candidate-1',kind:'progress',status:'planned',description:'尚未做'},good,{candidateKey:'candidate-3',kind:'bad'}]},{...scene,key:'event-2',title:'另条进展',links:[good,good]}],bindings);
 assert.equal(d.status,'partial');const p=projectQianshiGraph(reachable(d));
 assert.equal(p.matters.find(m=>m.matterId===bindings[0].matterId).status,'planned');
 assert.equal(p.matters.find(m=>m.matterId===bindings[1].matterId).status,'inProgress');
 assert.equal(d.events.filter(e=>e.matterId===bindings[0].matterId).length,0);
 assert.equal(d.events.find(e=>e.title==='另条进展').matterId,bindings[1].matterId,'前条歧义不影响后条正常单progress');
});
test('删除共用场景一并撤影响和相关边，不制造悬空异常',async()=>{
 const {bindings,reachable}=await fixture();const d=await compile(2,[{...scene,links:bindings.slice(0,2).map(b=>({candidateKey:b.key,kind:'progress',description:'各自已完成',status:'completed'}))}],bindings);
 const narrative=d.events.find(e=>!e.narrativeEventId);d.deletedEventIds=[narrative.id];
 const p=projectQianshiGraph(reachable(d));assert.equal(p.events.length,3);assert.deepEqual(p.diagnostics.degradedFloorIds,[]);
 assert.equal(p.deletedEvents.length,3);
});
test('生产候选保独立事项题目，人工完成优先且后补旧时间不倒退',async()=>{
 const {prior,reachable}=await fixture();
 const {prepareQianshiCandidates}=await import('../src/v3/qianshi-domain.js');
 prior.events.forEach(e=>e.storyTime='2026-09-01 09:00');
 prior.manualMatterStatusOverrides=[{matterId:prior.events[0].matterId,status:'completed'}];
 const source={floors:[floor(1)],floorMemories:[memory(1,prior)],entities:[]};
 const candidates=prepareQianshiCandidates(source,{canonicalContent:'搬家家宴修烤箱'});
 assert.ok(!candidates.bindings.some(b=>b.matterId===prior.events[0].matterId),'人工结束不继续向模型索要重复完成');
 const d=await compile(2,[{...scene,storyTime:'2026-08-31 09:00',links:candidates.bindings.slice(0,2).map(b=>({candidateKey:b.key,kind:'progress',status:'completed',description:`完成${b.title}`}))}],candidates.bindings);
 const p=projectQianshiGraph(reachable(d));
 for(const b of candidates.bindings.slice(0,2))assert.equal(p.matters.find(m=>m.matterId===b.matterId).status,'planned','迟到的早期完成不盖晚期现状');
 assert.equal(p.matters.find(m=>m.matterId===prior.events[0].matterId).status,'completed');
 assert.deepEqual(d.events.filter(e=>e.narrativeEventId).map(e=>e.title).sort(),candidates.bindings.slice(0,2).map(b=>b.title).sort());
});
test('聚合摘要的逐事项影响仍归真实来源楼，不复制context或场景动作状态',async()=>{
 const {bindings}=await fixture();const d=await compile(2,[{...scene,sourceFloorKey:'floor-3',actionStatus:'completed',links:[{candidateKey:'candidate-1',kind:'progress',status:'completed',description:'烤箱已修好'},{candidateKey:'candidate-2',kind:'progress',status:'inProgress',description:'搬家仍在准备'}]}],bindings,{sourceFloorBindings:[{floorKey:'floor-2',floorId:id(2)},{floorKey:'floor-3',floorId:id(3)}]});
 assert.equal(d.status,'ready');assert.ok(d.events.every(e=>e.sourceFloorId===id(3)));
 assert.equal(d.events.find(e=>e.matterId===bindings[1].matterId).actionStatus,undefined);
});
test('旧回包逐项有状态缺独立说明仍接收明确结果，用短状态保唯一场景',async()=>{
 const {bindings}=await fixture();const d=await compile(2,[{...scene,links:[{candidateKey:'candidate-1',kind:'progress',status:'completed'},{candidateKey:'candidate-2',kind:'progress',status:'inProgress'}]}],bindings);
 assert.equal(d.status,'ready');assert.deepEqual(d.events.filter(e=>e.narrativeEventId).map(e=>[e.status,e.description]),[['completed','事项状态：已完成。'],['inProgress','事项状态：进行中。']]);
});
test('末尾跟进沿每个事项自己的进展说明与题目，回忆叙事仍指单场景',async()=>{
 const {bindings,reachable}=await fixture();const d=await compile(2,[{...scene,links:[{candidateKey:'candidate-1',kind:'progress',status:'completed',description:'烤箱已修好'},{candidateKey:'candidate-2',kind:'progress',status:'inProgress',description:'仍在整理搬家物品'}]}],bindings);
 const impact=d.events.find(e=>e.matterId===bindings[1].matterId),r={...impact,id:id(99),sourceFloorId:id(3),status:'inProgress',following:true,description:'跟进复核(截至第 3 个 AI 楼):仍有后续',continuesFromEventIds:[impact.id]};delete r.narrativeEventId;
 const source=reachable(d);source.floors.push(floor(3));source.floorMemories.push(memory(3,{...d,events:[r],relations:[{id:id(98),type:'progress',fromEventId:impact.id,toEventId:r.id,certainty:'explicit'}]}));source.followingReviewEventIds=[r.id];
 const p=projectQianshiGraph(source),m=p.matters.find(m=>m.matterId===impact.matterId);assert.equal(m.description,'仍在整理搬家物品');assert.equal(m.title,'搬家');assert.equal(m.currentNarrativeEventId,impact.id);
 const recall=projectQianshiRecall(source,{selectedEventIds:[r.id,impact.id]});assert.deepEqual(recall.eventIds,[d.events[0].id]);
});
