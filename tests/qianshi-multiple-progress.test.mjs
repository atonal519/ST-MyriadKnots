import test from 'node:test';
import assert from 'node:assert/strict';
import { compileQianshiDelta, createQianshiCandidateIndex, prepareQianshiCandidates, projectQianshiGraph, projectTimedQianshiGraph, projectQianshiTimeline, projectQianshiRecall, hasUnfinishedQianshiHistory, publicQianshiSnapshot } from '../src/v3/qianshi-domain.js';
import { linkedDeadline, projectTime } from '../src/v3/time-engine.js';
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

test('时间核验分段投影保留原顺序和关联，取消不返回半张图', async () => {
  const { prior } = await fixture();
  const source = { floors: [], floorMemories: [], entities: [] };
  for (let i = 1; i <= 160; i++) {
    source.floors.push(floor(i));
    source.floorMemories.push(memory(i, i === 1 ? prior : undefined));
  }
  const expected = projectQianshiGraph(source);
  let checks = 0;
  const graph = await projectTimedQianshiGraph(source, {}, { cancelled: () => { checks++; return false; } });
  assert.ok(checks > 2);
  assert.ok(graph.matters.length >= 3);
  assert.deepEqual(graph, expected);
  checks = 0;
  assert.equal(await projectTimedQianshiGraph(source, {}, { cancelled: () => ++checks > 2 }), null);
});

test('术后继续观察时可结清旧排期，新日期按改期楼锚定，刻度人工日期优先', async () => {
  const start = await compile(1, [{ title: '手术及住院观察', description: '需按时到院手术', status: 'planned', matter: true,
    storyTime: '2030-04-20 17:00', scheduledTime: '2030-04-21 08:30' }]);
  const source = { floors: [floor(1)], floorMemories: [memory(1, start)], entities: [] };
  const query = { canonicalContent: '手术完成后继续住院观察' };
  const index = createQianshiCandidateIndex();
  const candidates = () => {
    const hot = index.prepare(source, query);
    assert.deepEqual(hot, prepareQianshiCandidates(source, query));
    return hot.bindings;
  };
  const advance = async (n, storyTime, description, schedule = {}) => {
    const bindings = candidates();
    const delta = await compile(n, [{ title: '手术及住院观察', description, status: 'inProgress', matter: true, storyTime,
      links: [{ candidateKey: bindings[0].key, kind: 'progress', status: 'inProgress', following: true, ...schedule }] }], bindings);
    assert.equal(delta.status, 'ready');
    source.floors.push(floor(n)); source.floorMemories.push(memory(n, delta));
    return projectQianshiGraph(source).matters[0];
  };
  const original = projectTime('2030-04-21 08:30');
  const deadline = { type: 'deadline', dueTime: original, observationTime: projectTime('2030-04-20') };
  const unchanged = await advance(2, '2030-04-21 08:15', '已完成入院手续，仍等手术');
  assert.equal(unchanged.scheduledTime, '2030-04-21 08:30');
  const cleared = await advance(3, '2030-04-21 14:00', '手术已完成，目前住院观察', { scheduleChange: 'cleared' });
  assert.equal(cleared.scheduledTime, null);
  assert.equal(cleared.origin.scheduledTime, '2030-04-21 08:30');
  assert.equal(linkedDeadline(deadline, cleared).due, null);
  assert.equal(linkedDeadline({ ...deadline, manualFields: ['dueTime'] }, cleared).due.date, original.date);
  assert.doesNotMatch(projectQianshiRecall(source, { selectedMatterIds: [cleared.matterId] }).text, /08:30/u);
  const later = await advance(4, '2030-04-22 09:00', '继续观察，暂无约定时间');
  assert.equal(later.scheduleChange, 'cleared');
  assert.equal(linkedDeadline(deadline, later).due, null);
  await advance(5, '2030-04-22 14:00', '已新约复诊', { scheduleChange: 'replaced', scheduledTime: '明天15:00' });
  const replaced = await advance(6, '2030-04-23 09:00', '仍依新约准备复诊');
  assert.equal(linkedDeadline(deadline, replaced).due.date, '2030-04-23');
  for (const matter of [cleared, later, replaced]) {
    for (const dueTime of ['2030-04-21 09:30', '2030-04-22 07:00', '明天七点会合，后天检查']) {
      assert.equal(linkedDeadline({ ...deadline, dueTime: projectTime(dueTime) }, matter).due.raw, dueTime);
    }
    const newer = { ...deadline, sourceRefs: [{ floorId: id(6) }] };
    assert.equal(linkedDeadline(newer, matter, null, new Map([[id(6), 6]])).due.date, original.date);
    assert.equal(linkedDeadline({ ...deadline, observationTime: projectTime('2030-04-23') }, matter).due.date, original.date);
  }
  assert.match(projectQianshiRecall(source, { selectedMatterIds: [replaced.matterId] }).text, /明天15:00.*2030-04-22/u);
  start.manualEventOverrides = [{ eventId: start.events[0].id, scheduledTime: '2030-04-24 16:00' }];
  const manual = projectQianshiGraph(source).matters[0];
  assert.equal(manual.scheduledTime, '2030-04-24 16:00');
  assert.equal(manual.scheduleManuallyEdited, true);
});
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
 const narrative=d.events.find(e=>e.title==='另条进展');
 assert.deepEqual(d.events.filter(e=>e.narrativeEventId===narrative.id).map(e=>e.matterId),[bindings[1].matterId],'前条歧义不影响后条正常单progress，重复相同引用仅保存一次');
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
 assert.deepEqual(d.events.filter(e=>e.narrativeEventId).map(e=>e.title).sort(),candidates.bindings.slice(0,2).map(b=>`完成${b.title}`).sort());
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
 const p=projectQianshiGraph(source),m=p.matters.find(m=>m.matterId===impact.matterId);assert.equal(m.description,'仍在整理搬家物品');assert.equal(m.title,'仍在整理搬家物品');assert.equal(m.currentNarrativeEventId,impact.id);
 const recall=projectQianshiRecall(source,{selectedEventIds:[r.id,impact.id]});assert.deepEqual(recall.eventIds,[d.events[0].id]);
});


test('旧前置承诺供同次提取辨认独立兑现，原交付仍跟进且已立项不回流', async () => {
 const delivery=await compile(1,[{title:'交付成片',description:'下月3日交付',status:'planned',matter:true,following:true,scheduledTime:'2030-01-03'}]);
 const matterId=delivery.events[0].matterId;
 const promise=await compile(2,[{title:'如果顺路就去接人',description:'顺路时到楼下等候',status:'planned',matter:false,following:true},{title:'无继续意向',description:'另一条普通安排',status:'planned',matter:false,following:false}]);
 const source={floors:[floor(1),floor(2)],floorMemories:[memory(1,delivery),memory(2,promise)],entities:[]};
 for (const time of ['2030-01-16', null]) {
   const revised={...source,recallSchedules:{[matterId]:{time}}};
   assert.equal(projectQianshiGraph(revised).matters.find(row=>row.matterId===matterId).scheduledTime,time);
   const text=projectQianshiRecall(revised,{selectedMatterIds:[matterId]}).text;
   assert.doesNotMatch(text,/2030-01-03/);
   if (time) assert.ok(text.includes(time));
 }
 const options={canonicalContent:'夜里他按约把人送到了家门口。',includeFollowUpIntents:true};
 const index=createQianshiCandidateIndex();
 index.prepare({...source,floors:source.floors.slice(0,1),floorMemories:source.floorMemories.slice(0,1)}, options);
 const candidates=index.prepare(source,options);
 assert.deepEqual(candidates,prepareQianshiCandidates(source,options));
 assert.equal(candidates.request.filter(row=>row.followUpIntent).length,1);
 const intent=candidates.bindings.find(row=>row.followUpIntent);
 const newEvent=await compile(3,[{title:'接送完成',description:'按此前的约定送到了家',status:'completed',matter:true,following:false,
   links:[{candidateKey:intent.key,kind:'context'}]}],candidates.bindings);
 assert.equal(newEvent.status,'ready');
 assert.equal(newEvent.events[0].updatesMatter,true);
 assert.notEqual(newEvent.events[0].matterId,matterId);
 assert.deepEqual(newEvent.events[0].continuesFromEventIds,[promise.events[0].id]);
 const closedGraph={...source,floors:[...source.floors,floor(3)],floorMemories:[...source.floorMemories,memory(3,newEvent)]};
 const projected=projectQianshiGraph(closedGraph);
 assert.equal(projected.matters.find(row=>row.matterId===matterId).following,true);
 assert.equal(projected.matters.find(row=>row.matterId===matterId).scheduledTime,'2030-01-03');
 assert.equal(projected.matters.find(row=>row.matterId===newEvent.events[0].matterId).status,'completed');
 assert.match(projectQianshiRecall(closedGraph,{queryContext:{text:'交付成片',latestUserText:'交付成片'}}).text,/2030-01-03/u);
 assert.ok(!index.prepare(closedGraph,options).bindings.some(row=>row.followUpIntent));
 const paused={...source,floorMemories:[memory(1,delivery),memory(2,{...promise,trackingOverrides:[{matterId:promise.events[0].matterId,following:false}]})]};
 assert.ok(!prepareQianshiCandidates(paused,options).bindings.some(row=>row.followUpIntent));
 const old={...source,floors:[...source.floors,floor(11)]};
 assert.ok(!prepareQianshiCandidates(old,options).bindings.some(row=>row.followUpIntent));
});

test('一次性场景可结清前楼明确跟进的独立意向，冲突判断只保场景', async () => {
  const prior = await compile(1, [
    { title: '交付成片', description: '下月3日交付', status: 'planned', matter: true, following: true, scheduledTime: '2030-01-03' },
    { title: '收工后接送', description: '如果顺路就接人回家', status: 'planned', matter: false, following: true },
    { title: '整理工具', description: '准备整理工具', status: 'planned', matter: false, following: false },
  ]);
  const source = { floors: [floor(1)], floorMemories: [memory(1, prior)], entities: [] };
  const options = { canonicalContent: '整理工具之后把器材送到了大厅；收工后顺路把她接回了家。', includeFollowUpIntents: true, includeEventContextCandidates: true };
  const { bindings } = prepareQianshiCandidates(source, options);
  const intent = bindings.find(row => row.followUpIntent);
  const ordinary = bindings.find(row => row.originEventId === prior.events[2].id);
  assert.ok(ordinary);
  const progress = { candidateKey: intent.key, kind: 'progress', description: '按先前约定把她接回了家。', status: 'completed', actionStatus: 'completed', following: false };
  const box = { key: 'box', title: '送器材到大厅', description: '器材送到了大厅。', status: 'completed', matter: false, following: false };
  const delta = await compile(2, [{ ...box, links: [progress] }], bindings);
  assert.equal(delta.status, 'ready');
  const [narrative, effect] = delta.events;
  assert.equal(narrative.updatesMatter, false);
  assert.equal(effect.narrativeEventId, narrative.id);
  assert.deepEqual(effect.continuesFromEventIds, [prior.events[1].id]);
  assert.equal(effect.status, 'completed');
  const updated = { ...source, floors: [...source.floors, floor(2)], floorMemories: [...source.floorMemories, memory(2, delta)] };
  const delivery = projectQianshiGraph(updated).matters.find(row => row.matterId === prior.events[0].matterId);
  assert.equal(delivery.following, true);
  assert.equal(delivery.scheduledTime, '2030-01-03');
  assert.ok(!prepareQianshiCandidates(updated, options).bindings.some(row => row.followUpIntent));
  for (const links of [[{ ...progress, following: true }], [progress, { ...progress, status: 'cancelled' }], [{ ...progress, candidateKey: ordinary.key }], [{ ...progress, targetKey: ordinary.key }]]) {
    const bad = await compile(2, [{ ...box, links }], bindings);
    assert.equal(bad.status, 'partial');
    assert.equal(bad.events.length, 1);
    assert.equal(bad.events[0].id, narrative.id);
  }
});

test('省略关联类型的转述不结束旧事项，明确的旧式接续仍生效', async () => {
 const {bindings,reachable}=await fixture();
 for (const kind of [undefined,null,'context','progress','continues']) {
   const link=kind==='continues'?{continues:['candidate-1']}:{links:[{candidateKey:'candidate-1',...(kind===undefined?{}:{kind})}]};
   const d=await compile(2,[{...scene,matter:false,status:'occurred',...link}],bindings);
   const matter=projectQianshiGraph(reachable(d)).matters.find(row=>row.matterId===bindings[0].matterId);
   assert.equal(d.events.length,1);assert.equal(matter.following,!['progress','continues'].includes(kind));
 }
});

test('千事姓名只绑定人物，标题或正文为对象时仅跳过坏事件', async () => {
  const place = { id: id(40), entityType: 'place', displayName: '长安', aliases: [], status: 'established', recordStatus: 'active' };
  const event = { ...scene, people: ['长安'] };
  for (const entities of [[place], [place, { ...place, id: id(41), entityType: 'person' }]]) {
    const delta = await compile(1, [event, { ...scene, key:'two', title:{} }, { ...scene, key:'three', description:{} }], [], { entities });
    assert.equal(delta.events.length, 1);
    assert.deepEqual(delta.events[0].people, [{ name: '长安', entityId: entities[1]?.id ?? null }]);
  }
});

test('明确新计划只有背景关联时独立跟进，旧事项不被改写，转述仍只记历史', async () => {
  const { bindings, reachable } = await fixture();
  const prior = bindings[0], link = { candidateKey: prior.key, kind: 'context', status: 'inProgress', following: false };
  const plan = { title: '约好去咖啡馆', description: '次日在咖啡馆碰面', status: 'planned', matter: true, following: true, links: [link] };
  const delta = await compile(2, [plan], bindings);
  const event = delta.events[0], graph = projectQianshiGraph(reachable(delta));
  assert.equal(delta.status, 'ready');
  assert.notEqual(event.matterId, prior.matterId);
  assert.deepEqual(event.continuesFromEventIds, prior.latestEventIds);
  assert.equal(event.updatesMatter, true);
  assert.equal(graph.matters.find(row => row.matterId === event.matterId).following, true);
  assert.equal(graph.matters.find(row => row.matterId === prior.matterId).status, 'planned');
  assert.equal(delta.relations.length, 0);
  assert.match(projectQianshiRecall(reachable(delta), { selectedMatterIds: [event.matterId] }).text, /咖啡馆/u);
  for (const patch of [{status:'occurred'},{matter:false},{following:false}]) {
    const context = await compile(2, [{ ...plan, ...patch }], bindings);
    assert.equal(context.events[0].updatesMatter, false);
    assert.equal(context.events[0].matterId, prior.matterId);
  }
});

test('单事项接续独立保留场景与进展，热冷候选、同批后楼和召回沿各自归属', async () => {
  const {prior,reachable}=await fixture();
  prior.events[1].scheduledTime='2030-04-08 18:00';
  prior.events[0].object='烤箱';
  prior.events[1].people=[{entityId:null,name:'阿岚'}];
  const old={floors:[floor(1)],floorMemories:[memory(1,prior)],entities:[]};
  const index=createQianshiCandidateIndex(), options={canonicalContent:'搬家'};
  const {bindings}=index.prepare(old,options);
  const binding=bindings.find(row=>row.matterId===prior.events[1].matterId);
  const progress={candidateKey:binding.key,kind:'progress',status:'inProgress',following:true,title:'搬家已安排车辆',description:'车辆已到仍要搬完家具。'};
  const raw={...scene,people:['司机'],object:'车票',title:'在路口见面',description:'两人在路口见面时谈及车辆已到。',status:'occurred',matter:false,following:false,scheduledTime:null,links:[progress]};
  const compiledBindings=[];
  const delta=await compile(2,[raw],bindings,{compiledBindings});
  assert.equal(delta.status,'ready');
  const [narrative,impact]=delta.events;
  assert.equal(narrative.title,raw.title);
  assert.equal(narrative.description,raw.description);
  assert.equal(narrative.status,'occurred');
  assert.equal(narrative.following,false);
  assert.equal(impact.narrativeEventId,narrative.id);
  assert.equal(impact.title,progress.title);
  assert.equal(narrative.object,'车票');
  assert.equal(narrative.people[0].name,'司机');
  assert.equal(impact.object,null);
  assert.deepEqual(impact.people,prior.events[1].people);
  assert.equal(impact.description,progress.description);
  assert.equal(impact.status,'inProgress');
  assert.equal(impact.following,true);
  assert.equal(impact.scheduledTime,prior.events[1].scheduledTime);
  assert.equal(compiledBindings[0].event.id,impact.id);
  const source=reachable(delta);
  const candidates=index.prepare(source,options);
  assert.deepEqual(candidates,prepareQianshiCandidates(source,options));
  const next=candidates.request.find(row=>row.title===progress.title);
  assert.equal(next.latestProgress.description,progress.description);
  assert.equal(next.latestProgress.scheduledTime,prior.events[1].scheduledTime);
  const recall=projectQianshiRecall(source,{selectedEventIds:[narrative.id,impact.id],selectedMatterIds:[impact.matterId]});
  assert.deepEqual(recall.eventIds,[narrative.id]);
  assert.match(recall.text,/在路口见面[\s\S]*搬家.*计划时间：2030-04-08 18:00.*车辆已到仍要搬完家具/u);
  for(const status of ['completed','cancelled']){
    const done=await compile(2,[{...raw,links:[{...progress,status,following:false}]}],bindings);
    const matter=projectQianshiGraph(reachable(done)).matters.find(row=>row.matterId===impact.matterId);
    assert.equal(matter.status,status);
    assert.equal(matter.following,false);
  }
  const brief=await compile(2,[{...raw,links:[{candidateKey:binding.key,kind:'progress',status:'inProgress'}]}],bindings);
  assert.equal(brief.events[1].description,raw.description);
  const explicit=await compile(2,[{...raw,matter:true,actionStatus:'completed',
    links:[{candidateKey:binding.key,kind:'progress',status:'inProgress',description:progress.description}]}],bindings);
  assert.equal(explicit.events[1].following,false);
  assert.equal(explicit.events[1].actionStatus,'completed');
  const rejudged=await compile(2,[{...raw,key:'record-1'},{...impact,key:'record-2',matter:true,links:[progress]}],bindings,
    {recordBindings:delta.events.map((event,i)=>({key:`record-${i+1}`,event}))});
  assert.deepEqual(rejudged.events,delta.events);
  const direct=await compile(2,[{...scene,matter:true,status:'inProgress',continues:[binding.key]}],bindings);
  assert.equal(direct.events.length,1);
  assert.equal(direct.events[0].scheduledTime,prior.events[1].scheduledTime);
  const sceneOnly=await compile(2,[{...raw,scheduledTime:'2030-04-10'}],bindings);
  assert.deepEqual(sceneOnly.events.map(event=>event.scheduledTime),['2030-04-10',prior.events[1].scheduledTime]);
  const separateDate=await compile(2,[{...raw,scheduledTime:'2030-04-10',links:[{...progress,scheduledTime:'2030-04-12'}]}],bindings);
  assert.deepEqual(separateDate.events.map(event=>event.scheduledTime),['2030-04-10','2030-04-12']);
  const rescheduled=await compile(2,[{...raw,matter:true,scheduledTime:'2030-04-11'}],bindings);
  assert.deepEqual(rescheduled.events.map(event=>event.scheduledTime),['2030-04-11',prior.events[1].scheduledTime],'分开的场景排期不覆盖整线');
  for (const time of ['2030-04-15',null]) {
    const edited=structuredClone(prior);
    edited.manualEventOverrides=[{eventId:prior.events[1].id,scheduledTime:time}];
    const seed={...old,floorMemories:[memory(1,edited)]};
    const cache=createQianshiCandidateIndex();
    const manual=cache.prepare(seed,options);
    const continued=await compile(2,[{...raw,scheduledTime:'2030-04-10'}],manual.bindings);
    const updated={...seed,floors:[floor(1),floor(2)],floorMemories:[...seed.floorMemories,memory(2,continued)]};
    const matter=projectQianshiGraph(updated).matters.find(row=>row.matterId===impact.matterId);
    assert.equal(matter.scheduledTime,time);
    assert.equal(matter.scheduleEventId,prior.events[1].id);
    assert.deepEqual(cache.prepare(updated,options),prepareQianshiCandidates(updated,options));
  }
  const second=bindings.find(row=>row.matterId===prior.events[0].matterId);
  const shared=await compile(2,[{...raw,scheduledTime:'2030-04-12',links:[progress,{...progress,candidateKey:second.key,scheduledTime:'2030-04-13'}]}],bindings);
  assert.deepEqual(shared.events.map(event=>event.object),['车票',null,'烤箱']);
  assert.deepEqual(shared.events[1].people,prior.events[1].people);
  assert.deepEqual(shared.events.map(event=>event.scheduledTime),['2030-04-12',prior.events[1].scheduledTime,'2030-04-13']);
});

test('同场意向和局部坏值保留有效进展，场景的计划时点不套给整线', async () => {
  const { prior, bindings, reachable } = await fixture();
  bindings[1].latestScheduledTime = '月底';
  const plan = { key: 'plan', title: '约看样车', description: '两人约明早看车。', matter: true,
    scheduledTime: '明早', status: 'planned', actionStatus: 'intended', following: true };
  const progress = { candidateKey: bindings[1].key, kind: 'progress', status: 'inProgress',
    actionStatus: 'intended', following: true, description: '开始张罗车辆，尚需运走家具。' };
  const context = { candidateKey: bindings[2].key, kind: 'context' };
  const result = await compile(2, [{ ...plan, links: [context, progress] }], bindings);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.events.map(e => [e.status, e.actionStatus, e.scheduledTime]), [
    ['planned', 'planned', '明早'], ['inProgress', 'planned', '月底']]);
  const source = reachable(result);
  const next = prepareQianshiCandidates(source, { canonicalContent: '搬家' });
  const candidate = next.request.find(row => row.origin.title === '搬家');
  assert.equal(candidate.origin.status, 'planned');
  assert.equal(candidate.latestProgress.description, progress.description.normalize('NFKC'));
  assert.equal(candidate.latestProgress.scheduledTime, '月底');
  const multi = await compile(2, [{ ...plan, actionStatus: 'attempted', links: [
    { ...progress, actionStatus: 'interrupted' },
    { candidateKey: bindings[0].key, kind: 'progress', status: 'completed', actionStatus: 'completed' },
    { candidateKey: bindings[2].key, kind: 'progress', status: 'maybe', following: false },
  ] }], bindings);
  assert.equal(multi.status, 'partial');
  assert.deepEqual(multi.events.map(e => [e.matterId, e.status, e.actionStatus]), [
    [null, 'planned', 'unknown'], [prior.events[1].matterId, 'inProgress', 'unknown'],
    [prior.events[0].matterId, 'completed', 'completed']]);
  assert.equal(multi.relations.length, 2);
  assert.equal(projectQianshiGraph(reachable(multi)).matters.find(m => m.matterId === prior.events[2].matterId).status, 'planned');
  const priorEvent = { ...prior.events[0], actionStatus: 'planned' };
  const rejudged = await compile(2, [{ ...plan, key: 'record-1', actionStatus: 'invalid' }], bindings,
    { recordBindings: [{ key: 'record-1', event: priorEvent }] });
  assert.equal(rejudged.events[0].actionStatus, 'planned');
});

test('旧档复制的分项标题只在起点保留，当前进展用于待办、候选和回执重投影', async () => {
  const { prior, bindings, reachable } = await fixture();
  const origin = prior.events[1];
  origin.title = bindings[1].title = '搬家尚在商议';
  origin.description = '如能借到货车就搬到河边，租金每月八百。';
  const index = createQianshiCandidateIndex();
  const query = { canonicalContent: '搬家尚在商议' };
  index.prepare({ floors: [floor(1)], floorMemories: [memory(1,prior)], entities: [] }, query);
  const progress = { candidateKey: bindings[1].key, kind: 'progress', status: 'inProgress', following: true,
    description: '已启程，今晚在桥边休息。' };
  const delta = await compile(2, [{ ...scene, title: '路上闲谈', links: [progress] }], bindings);
  const impact = delta.events.find(event => event.narrativeEventId);
  impact.title = origin.title;
  const source = reachable(delta);
  const raw = structuredClone(source);
  const current = () => projectQianshiGraph(source).matters.find(row => row.matterId === origin.matterId);
  assert.equal(current().title, impact.description);
  assert.equal(current().origin.title, origin.title);
  const candidates = index.prepare(source, query);
  assert.deepEqual(candidates, prepareQianshiCandidates(source, query));
  assert.equal(candidates.request[0].latestProgress.title, impact.description);
  const pending = projectQianshiRecall(source, { selectedMatterIds: [origin.matterId] });
  assert.match(pending.text, /已启程,今晚在桥边休息。最近剧情记录/u);
  assert.match(pending.text, /最初情况（仅供追溯）：如能借到货车.*八百/u);
  assert.doesNotMatch(pending.text, /尚在商议|路上闲谈/u);
  const history = projectQianshiRecall(source, { selectedEventIds: [origin.id] });
  assert.match(history.text, /当时记录.*搬家尚在商议/u);
  assert.doesNotMatch(history.text, /事项状态：进行中/u);
  assert.deepEqual(source, raw);
  delta.manualEventOverrides = [{ eventId: impact.id, title: '人工标题' }];
  assert.equal(current().title, '人工标题');
});
