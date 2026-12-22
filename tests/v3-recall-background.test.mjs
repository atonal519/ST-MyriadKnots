import test from 'node:test';
import assert from 'node:assert/strict';
import { appendRecallBackground, buildRecallBackgroundCandidates } from '../src/v3/recall-background.js';
import { selectRecall, estimateRecallTokens } from '../src/v3/recall-selector.js';

const queryContext = { text:'今晚在窗边喝茶', latestUserText:'今晚在窗边喝茶', messageCount:1 };
const memory = (seq, summary, people = ['a']) => ({ floorId:`floor-${seq}`, floorMemoryId:`memory-${seq}`, assistantSeq:seq, sourceFloorIds:[`floor-${seq}`], sourceAssistantSeqs:[seq], summary,
  chronology:[], participants:people.map(entityId=>({entityId,presence:'present'})), locations:[], exactAnchors:[], commitments:[], openLoops:[], events:[], actions:[], observations:[], privateCognition:[], informationTransfers:[] });
function fixture() {
 const memories=[memory(1,'旧桥修缮最初因为河水冲垮桥墩。'),memory(2,'旧桥修缮已经完工，村民恢复过河。'),memory(3,'海边来信约定核实祖父身份。',['b']),memory(4,'海边来信核实祖父身份已经有了结果，亲属互相承认。',['b']),...Array.from({length:4},(_,i)=>memory(i+5,`窗边喝茶近期接续${i}`))];
 const source={status:'ready',chatId:'chat',entities:[{entityId:'a',entityType:'person',displayName:'甲',aliases:[]},{entityId:'b',entityType:'person',displayName:'乙',aliases:[]}],floorMemories:memories,currentState:[],cseChanges:[],coverage:{stableAiFloors:8,stableThroughAssistantSeq:8,rememberedAiFloors:8,missingAssistantSeq:[],cseCurrent:true,memoryComplete:true,cseThroughAssistantSeq:8}};
 const record=(seq,description)=>({eventId:`event-${seq}`,floorId:`floor-${seq}`,assistantSeq:seq,title:'旧桥修缮',description,status:seq===1?'inProgress':'completed'});
 source.qianshiBackgroundLines=[{lineId:'bridge',matterId:'bridge',title:'旧桥修缮',status:'completed',following:false,records:[record(1,memories[0].summary),record(2,memories[1].summary)]}];
 return source;
}
const foreground = source => selectRecall({source,queryContext,contextSize:20000,selectedHistoryCandidates:[],selectedCseCandidates:[]});
const appendSelected = input => appendRecallBackground({ ...input, selectedBackgroundCandidates: buildRecallBackgroundCandidates(input) });

test('正选独立旧线的端点，前景不被挤出',()=>{
 const source=fixture(),base=foreground(source),result=appendSelected({source,selection:base,queryContext,contextSize:20000});
 assert.ok(result.stages.backgroundLineCount>=2);
 for(const text of ['河水冲垮桥墩','恢复过河','核实祖父身份','亲属互相承认'])assert.match(result.injectionText,new RegExp(text));
 for(const floor of base.floors)assert.ok(result.floors.some(value=>value.floorId===floor.floorId));
 assert.match(result.injectionText,/如果接回/u); assert.ok(estimateRecallTokens(result.injectionText)<=8000);
 assert.equal(JSON.stringify(source),JSON.stringify(fixture()),'只读来源');
});

test('明确排除的同份摘要和同Q事项、已有正文、人工取消跟进不由背景恢复',()=>{
 const source=fixture();source.bodyMatch={coveredFloorIds:['floor-3','floor-4'],recentBodyFloorIds:['floor-3','floor-4']};
 const base=foreground(source),result=appendSelected({source,selection:base,queryContext,contextSize:20000,excludedQianshiCandidates:[{matterIds:['bridge'],eventIds:[]}]});
 assert.equal(result.stages.backgroundLineCount??0,0);
 const disabled=fixture();disabled.qianshiBackgroundLines[0].trackingOverride=false;
 const filtered=appendSelected({source:disabled,selection:foreground(disabled),queryContext,contextSize:20000,excludedHistoryCandidates:[{value:{floorId:'floor-3',kind:'summary',text:disabled.floorMemories[2].summary}},{value:{floorId:'floor-4',kind:'summary',text:disabled.floorMemories[3].summary}}]});
 assert.doesNotMatch(filtered.injectionText,/河水冲垮桥墩|恢复过河|祖父身份/u);
});

test('预算满不裁已经入选的前景',()=>{
 const source=fixture(),base=foreground(source);
 const result=appendSelected({source,selection:base,queryContext,contextSize:20000,reservedTokens:8000-estimateRecallTokens(base.injectionText)});
 assert.equal(result.injectionText,base.injectionText);assert.deepEqual(result.floors,base.floors);
});

test('近期许多孤立日常不挤掉久远多楼线和Q未收录的摘要线，最新被拒不单带旧安排',()=>{
 const source=fixture();
 for(let i=0;i<35;i++)source.qianshiBackgroundLines.unshift({lineId:`daily-${i}`,matterId:`daily-${i}`,title:'当日例行动作',status:'occurred',following:false,
  records:[{eventId:`daily-event-${i}`,floorId:'floor-4',assistantSeq:4,description:`当日普通动作${i}已发生。`}]});
 const result=appendSelected({source,selection:foreground(source),queryContext,contextSize:20000});
 assert.equal(result.stages.backgroundLineCount,2);assert.doesNotMatch(result.injectionText,/当日普通动作/);
 const rejected=appendSelected({source,selection:foreground(source),queryContext,contextSize:20000,
  excludedHistoryCandidates:[{value:{kind:'event',floorId:'floor-2',text:'旧桥修缮已经完工，村民恢复过河。'}}]});
 assert.doesNotMatch(rejected.injectionText,/河水冲垮桥墩/,'结局不可用时不单带旧计划');
});

test('同楼另一个Q被拒不连坐独立事项，旧状态与已取消文字冲突时省略状态标签',()=>{
 const source=fixture(),line=source.qianshiBackgroundLines[0];
 source.qianshiBackgroundLines.push({...line,lineId:'other',matterId:'other',records:line.records.map(row=>({...row,eventId:`other-${row.eventId}`,description:'同楼订餐事项的独立记录。'}))});
 line.status='inProgress';line.following=false;line.records[1].description='这次旧桥施工安排已取消，不再跟进该安排。';
 const result=appendSelected({source,selection:foreground(source),queryContext,contextSize:20000,
  excludedQianshiCandidates:[{matterIds:['other'],eventIds:[]}]});
 assert.match(result.injectionText,/施工安排已取消/);assert.doesNotMatch(result.injectionText,/截至该来源的记录状态：进行中/);
 assert.ok(result.storylines.every(row=>row.title.length<=160));
});

test('只有共同主角不把不相干摘要拼成旧线；保留否定与知情范围原文',()=>{
 const source=fixture();source.qianshiBackgroundLines=[];
 source.floorMemories[0].summary='甲在旧码头核对一封密信，只有甲见过信件，乙并不知道。';
 source.floorMemories[1].summary='甲在旧码头核对密信后销毁信件，仍没有告诉乙。';
 source.floorMemories[2].summary='甲吃了一碗面。';source.floorMemories[3].summary='甲整理好了衣柜。';
 const result=appendSelected({source,selection:foreground(source),queryContext,contextSize:20000});
 assert.equal(result.stages.backgroundLineCount,1);assert.match(result.injectionText,/乙并不知道/);assert.match(result.injectionText,/仍没有告诉乙/);
 assert.doesNotMatch(result.injectionText,/碗面|衣柜/);
});

test('同次选择B才进入背景，Q材料、无对应主选材、未知键和仅保留R/C均不触发自动填充',async()=>{
 const {selectRecallWithLlm}=await import('../src/v3/recall-llm-selector.js');
 const run=async({ select = false, includeQ = false, makeRequest = true }={})=>{
  const source=fixture();
  if (makeRequest) source.floorMemories[0].events=[{title:'喝茶安排',description:'今晚在窗边喝茶',candidateStatus:'accepted'}];
  if (includeQ) source.qianshiCandidates=[{key:'Q1',kind:'pending',fact:{title:'旧桥修缮',status:'completed',description:source.floorMemories[1].summary,originDescription:source.floorMemories[0].summary},eventIds:[],matterIds:['bridge'],eventRows:[],
   pendingRows:[{matterId:'bridge',assistantSeq:2,line:'- 旧桥修缮已经完成，持续关注村民过河。'}]}];
  let calls=0;
  const result=await selectRecallWithLlm({source,queryContext,contextSize:20000,generateUtilityTask:async options=>{
   calls++;const payload=JSON.parse(options.taskMessages[0].content);
   const bridge=payload.backgroundCandidates.find(row=>row.title==='旧桥修缮');
   assert.equal(Boolean(bridge),!includeQ);
   assert.ok(JSON.stringify(payload.backgroundCandidates).length<=1810);
   return {jsonData:{history_exclude_keys:payload.candidates.map(row=>row.key),state_exclude_keys:[],qianshi_exclude_keys:includeQ?['Q1']:[],
    ...(select?{background_select_keys:[bridge?.key??'B999','B999']}: {})}};
  }});
  assert.equal(calls,Number(makeRequest));return result;
 };
 const selected=await run({select:true});
 assert.match(selected.injectionText,/河水冲垮桥墩/);assert.match(selected.injectionText,/恢复过河/);
 assert.doesNotMatch(selected.injectionText,/祖父身份/);
 for(const options of [{},{includeQ:true,select:true},{makeRequest:false}]){
  assert.doesNotMatch((await run(options)).injectionText,/河水冲垮桥墩|恢复过河|祖父身份/);
 }
});

test('混合多事自动摘要只取完整相关句及邻近上下文，保留紧邻的知情否定',()=>{
 const source=fixture();source.qianshiBackgroundLines=[];
 source.floorMemories[0].summary='甲做了晨练。天气转凉。甲在旧码头核对密信。只有甲见过密信，乙并不知道。密信随后藏好。乙在市场买了木桶。乙准备修门。';
 source.floorMemories[1].summary='乙走过街口。甲在旧码头核对密信后将其销毁。甲没有告诉乙密信下落。甲随后回屋。乙在书摊找到画册。';
 const result=appendSelected({source,selection:foreground(source),queryContext,contextSize:20000});
 assert.match(result.injectionText,/乙并不知道/);assert.match(result.injectionText,/甲没有告诉乙/);assert.doesNotMatch(result.injectionText,/木桶|修门/);
});

test('同一事项不同Q历史键按稳定matterId统一否决和已提供判定',()=>{
 const source=fixture(),base=foreground(source);
 const candidate={key:'Q9',matterIds:[],eventIds:['bridge-middle'],eventRows:[{eventId:'bridge-middle',matterId:'bridge'}]};
 const veto=appendSelected({source,selection:base,queryContext,contextSize:20000,excludedQianshiCandidates:[candidate]});
 assert.doesNotMatch(veto.injectionText,/河水冲垮桥墩|恢复过河/);
 source.qianshiCandidates=[candidate];
 const supplied=appendSelected({source,selection:base,queryContext,contextSize:20000,qianshiProgress:{eventIds:['bridge-middle'],matterIds:[],text:'已提供的桥梁历史'}});
 assert.equal(supplied.floors.flatMap(floor=>floor.items).some(item=>item.qianshiRef?.matterId==='bridge'),false);
});

test('聚合记录用原成员楼标注Q事实，冻结引用仍指向有效聚合记忆',()=>{
 const source=fixture();const aggregate={...source.floorMemories[0],floorId:'aggregate',floorMemoryId:'aggregate-memory',assistantSeq:2,sourceFloorIds:['floor-1','floor-2'],sourceAssistantSeqs:[1,2],summary:'旧桥修缮记录合并保存。'};
 source.floorMemories.splice(0,2,aggregate);
 const result=appendSelected({source,selection:foreground(source),queryContext,contextSize:20000});
 const floor=result.floors.find(row=>row.floorId==='aggregate');assert.equal(floor.floorMemoryId,'aggregate-memory');assert.equal(floor.assistantSeq,2);
 const origin=floor.items.find(row=>row.backgroundRole==='origin');assert.match(origin.text,/原来源 AI #1/);
 assert.match(result.injectionText,/河水冲垮桥墩/);assert.match(result.injectionText,/恢复过河/);
});
