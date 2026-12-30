import test from 'node:test';
import assert from 'node:assert/strict';
import { createQianyuAgent } from '../src/v3/qianyu/agent.js';
import { createProposalBook } from '../src/v3/qianyu/plans.js';
import { planSelectedHistoryReplacement } from '../src/v3/qianyu/selected-planner.js';
import { effectiveSummary } from '../src/v3/memory-snapshot.js';

function fixture() {
  const data = { identity: { chatId: 'chat', rootRevision: 1 }, profileWritable: false, rows: [{ ref: 'M1', seq: 1, messageIndex: 0,
    floorId: 'floor', editable: true, memoryId: 'memory', summary: { text: '甲要求向左移动，并担心挡路。', source: 'ai' },
    raw: [{ role: 'AI', text: '甲要求向左移动。乙问会不会挡路。' }], positionCount: 5, sourceLocationReference: { label: '门口' }, events: [] }],
  people: [], events: [], places: [], stateHistory: [], currentState: [] };
  let writes=0, reads=0;
  const adapter = { read: async () => { reads++;return structuredClone(data); }, previewSelected: async (scope, entries) => ({ status: 'ready', entries }),
    applySelected: async plan => { writes++;for (const e of plan.entries) data.rows[0].summary.text = e.after;data.identity.rootRevision++;return {status:'saved'}; } };
  return { adapter, data, writes:()=>writes, reads:()=>reads };
}
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('千语同一对话取证、修订草案，旧确认拒绝，仅用户确认实际写入', async () => {
  const h=fixture(), calls=[];let next=0;
  const replies=[{tool_calls:[toolCall('1','read_floor',{refs:['M1']})]},
    {tool_calls:[toolCall('2','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',reason:'旧草案',locationEffect:'preserve'})]}, {content:'有一处草案。'},
    {tool_calls:[toolCall('3','read_floor',{refs:['M1']})]},
    {tool_calls:[toolCall('4','propose_edit',{kind:'summary',ref:'M1',revise:'P1',from:'并担心挡路',to:'乙担心挡路',reason:'原话把担心归给乙',locationEffect:'preserve'})]}, {content:'已修订草案。'}];
  const agent=createQianyuAgent({adapter:h.adapter,complete:async request=>{calls.push(request.messages);return replies[next++];}});
  await agent.send('核对摘要');const old=agent.state().plan;assert.equal(h.writes(),0);assert.equal(h.reads(),1,'一次发送中的所有工具共用只读快照');
  await agent.send('这里还是不对，再查一下');assert.ok(calls[4].some(m=>m.role==='tool'&&m.content.includes('乙问会不会挡路')));
  const plan=agent.state().plan;assert.equal(plan.entries[0].after,'甲要求向左移动，乙担心挡路。');
  await agent.confirm(old.token,['P1']);assert.match(agent.state().error,/方案或聊天已变化/);assert.equal(h.writes(),0);
  await agent.confirm(plan.token,['P1']);assert.equal(h.writes(),1);assert.equal(agent.state().result.readback[0].exact,true);
});

test('取消允许重新提出，已排除所选文字不能被自动覆盖', async () => {
  const h=fixture(), snapshot=await h.adapter.read(), book=createProposalBook();
  const change={kind:'summary',ref:'M1',from:'并担心挡路',to:'乙担心挡路',reason:'纠正归属',locationEffect:'preserve'};
  book.add(snapshot,change);book.withdraw(['P1']);book.add(snapshot,change);assert.equal(book.active().length,1);
  book.exclude(['P2']);assert.throws(()=>book.add(snapshot,change),/用户排除/);
});

test('原生选择规划普通事实保留位置证据，场景修订沿原失效规则', () => {
  const memory={ id:'mem',floorId:'floor',narrativeGeneration:1,recordStatus:'active',summary:{aiText:'甲说了。\n仍在门口。',effectiveSource:'ai'},
    spatialFacts:{positions:[{subjectEntityId:'甲'}],containments:[]},sourceLocationReference:{label:'门口'} };
  const source={root:{narrativeGeneration:1},floorMemories:[memory]};
  const options={source,scope:'memories',effectiveSummary,isEditableFloor:()=>true};
  const edit={kind:'summary',memoryId:'mem',before:memory.summary.aiText,after:'乙说了。\n仍在门口。',reason:'归属修订'};
  const keep=planSelectedHistoryReplacement(options,[{...edit,locationEffect:'preserve'}]).changes[0];
  assert.deepEqual(keep.spatialFacts,memory.spatialFacts);assert.deepEqual(keep.sourceLocationReference,memory.sourceLocationReference);
  const changed=planSelectedHistoryReplacement(options,[{...edit,after:'甲说了。\n仍在走廊。',locationEffect:'rederive'}]).changes[0];
  assert.equal(changed.sourceLocationReference,null);assert.equal(changed.spatialFacts?.positions?.length??0,0);
});

test('用户通过自然语言撤回一项草案，其余修改继续等待整批确认',async()=>{
  const h=fixture();
  const second=structuredClone(h.data.rows[0]);Object.assign(second,{ref:'M2',floorId:'floor2',memoryId:'memory2'});h.data.rows.push(second);
  const replies=[{tool_calls:[
    toolCall('1','propose_edit',{kind:'summary',ref:'M1',from:'并担心挡路',to:'乙担心挡路',reason:'查证',locationEffect:'preserve'}),
    toolCall('2','propose_edit',{kind:'summary',ref:'M2',from:'甲要求',to:'乙要求',reason:'查证',locationEffect:'preserve'})]}, {content:'两项待确认。'},
    {tool_calls:[toolCall('3','withdraw_proposal',{ids:['P1']})]}, {content:'保留第一楼，只修改第二楼。'},
    {tool_calls:[toolCall('4','current_proposals',{})]}, {content:'沿用原方案。'}];
  let i=0;const agent=createQianyuAgent({adapter:h.adapter,complete:async()=>replies[i++]});
  await agent.send('核对摘要');await agent.send('保留第一楼');await agent.send('再看看');
  assert.deepEqual(agent.state().plan.ready,['P2']);assert.equal(agent.state().plan.carried,true);assert.equal(agent.state().proposals[0].status,'withdrawn');assert.equal(h.writes(),0);
});

test('原生参数格式错误按调用ID回送模型修正，接受普通自然语言答复',async()=>{
 const h=fixture(),requests=[];let count=0;
 const agent=createQianyuAgent({adapter:h.adapter,complete:async request=>{requests.push(request.messages);count++;
  if(count===1)return{role:'assistant',content:'我先查资料。',tool_calls:[{id:'broken',type:'function',function:{name:'read_floor',arguments:'{"refs":123}'}}]};
  if(count===2)return{role:'assistant',content:'',tool_calls:[toolCall('valid','read_floor',{refs:['M1']})]};return{role:'assistant',content:'甲提出移动，乙担心挡路。'};}});
 await agent.send('他们怎么想的?');assert.match(requests[1].find(m=>m.tool_call_id==='broken').content,/参数 refs 格式无效/);assert.ok(requests[2].some(m=>m.role==='tool'&&m.tool_call_id==='valid'&&m.content.includes('乙问会不会挡路')));assert.equal(agent.state().messages.at(-1).content,'甲提出移动，乙担心挡路。');assert.equal(h.writes(),0);
});


test('千语回复规范进入真实模型消息，Markdown 原文保留给后续上下文',async()=>{
  const h=fixture(), requests=[];
  const answer='## 核对结果\n原文明确写了 **乙** 担心挡路。\n<剧情标签>';
  const agent=createQianyuAgent({adapter:h.adapter,complete:async request=>{
    requests.push(request.messages);
    return{content:requests.length===1?answer:'继续核对。'};
  }});
  await agent.send('核对一下');
  assert.equal(agent.state().messages.at(-1).content,answer);
  assert.match(requests[0][0].content,/不要编造剧情、楼号、人物动机、工具结果或已检查的范围/);
  assert.match(requests[0][0].content,/防御性套话/);
  assert.match(requests[0][0].content,/待确认修改/);
  await agent.send('再核对一下');
  assert.ok(requests[1].some(message=>message.role==='assistant'&&message.content===answer));
});

test('千语跨刷新恢复本聊天对话、草案与勾选，旧 token 及变化后的记录拒绝保存',async()=>{
  const {createQianyuRuntime}=await import('../src/v3/qianyu/runtime.js');
  const h=fixture(), store=new Map();let chatId='one', account='reader', modelCalls=0;
  const storage={getItem:async key=>structuredClone(store.get(key)??null),setItem:async(key,data)=>store.set(key,structuredClone(data)),removeItem:async key=>store.delete(key)};
  const create=()=>createQianyuRuntime({identity:()=>({chatId,hostChatId:chatId}),accountHandle:()=>account,conversationStore:storage,adapterFactory:()=>h.adapter,complete:async()=>{modelCalls++;return modelCalls===1?{tool_calls:[toolCall('persistence-1','propose_edit',{kind:'summary',ref:'M1',from:'并担心挡路',to:'乙担心挡路',reason:'原文',locationEffect:'preserve'})]}:{content:'草案已生成。'};}});
  const wait=async predicate=>{for(let i=0;i<60;i++){if(predicate())return;await new Promise(r=>setImmediate(r));}assert.fail('等待千语状态超时');};
  const first=create();await first.send('核查摘要');const original=first.getState().plan;await wait(()=>[...store.values()][0]?.selected.length===1&&[...store.values()][0]?.messages.length===2);
  const restored=create();restored.refresh();await wait(()=>!restored.getState().loading&&restored.getState().messages.length===2);assert.deepEqual(restored.getState().plan.selected,['P1']);assert.equal(modelCalls,2);
  const fresh=restored.getState().plan;assert.notEqual(fresh.token,original.token);
  await wait(()=>[...store.values()][0]?.selected.includes('P1'));const restoredAgain=create();restoredAgain.refresh();await wait(()=>!restoredAgain.getState().loading&&restoredAgain.getState().plan?.token);assert.notEqual(restoredAgain.getState().plan.token,fresh.token);await restoredAgain.confirm(fresh.token,['P1']);assert.match(restoredAgain.getState().error,/方案或聊天已变化/);assert.equal(h.writes(),0);
  await restored.confirm(original.token,['P1']);assert.match(restored.getState().error,/方案或聊天已变化/);assert.equal(h.writes(),0);
  h.data.rows[0].summary.text='其他页面刚刚更新了摘要。';h.data.identity.rootRevision++;
  const stale=create();stale.refresh();await wait(()=>!stale.getState().loading&&stale.getState().messages.length>=2);assert.match(stale.getState().plan.error,/无法直接恢复/);assert.equal(h.writes(),0);
  chatId='two';stale.refresh();await wait(()=>!stale.getState().loading);assert.equal(stale.getState().messages.length,0);
  chatId='one';account='different';stale.refresh();await wait(()=>!stale.getState().loading);assert.equal(stale.getState().messages.length,0);
  account='reader';stale.refresh();await wait(()=>!stale.getState().loading);assert.ok(stale.getState().messages.length>=2);
  await stale.clear();assert.equal(stale.getState().messages.length,0);assert.equal(store.size,0);assert.equal(modelCalls,2);
});

test('人物删除草案不能与同人合并、改名、档案、状态或待办绑定同时确认',()=>{
  const snapshot=fixture().data;
  snapshot.profileWritable=true;snapshot.profileReadable=true;snapshot.peopleWorkspace={deletedEntityIds:[]};snapshot.cseAnchorFloorId='floor';
  snapshot.people=[{ref:'R:1',entityId:'1',name:'甲',aliases:[],profileEditable:true,profile:{name:'甲'},hasAvatar:false},{ref:'R:2',entityId:'2',name:'乙',aliases:[],profileEditable:true,profile:null,hasAvatar:false}];
  snapshot.currentState=[{subjectEntityId:'1',core:[],adaptive:[],situational:[{id:'s1',text:'担忧',visibility:'private'}]},{subjectEntityId:'2',core:[],adaptive:[],situational:[]}];
  const book=createProposalBook(),add=input=>book.addDomain(snapshot,{reason:'作者确认',...input});
  const deletion=add({kind:'people_delete',ref:'R:1'});
  const conflicts=[add({kind:'people_merge',ref:'R:1',targetRef:'R:2',fields:{profileSource:'source'}}),book.add(snapshot,{kind:'profile_name',ref:'R:1',to:'甲某',reason:'纠正'}),add({kind:'profile_update',ref:'R:1',fields:{occupation:'船员'}}),add({kind:'state_change',ref:'R:1',category:'situational',stateIds:['s1'],fields:{text:'期待'}}),add({kind:'state_change',ref:'R:2',category:'situational',fields:{text:'信赖甲',visibility:'private',towardRef:'R:1'}}),add({kind:'todo_create',fields:{title:'还书',description:'交还旧书',peopleRefs:['R:1']}})];
  for(const p of conflicts)assert.throws(()=>book.makePreview(snapshot,[deletion.id,p.id]),/重叠/);
  const independent=add({kind:'people_delete',ref:'R:2'});assert.equal(book.makePreview(snapshot,[deletion.id,independent.id]).entries.length,2);
});

test('前情和近期事项的只读结果不使无关摘要草案确认误判过期',()=>{
  const snapshot=fixture().data,book=createProposalBook();
  snapshot.prequel={available:true,fingerprint:'prequel'};
  snapshot.time={available:true,revision:12,epoch:3};
  book.add(snapshot,{kind:'summary',ref:'M1',from:'并担心挡路',to:'乙担心挡路',reason:'核对',locationEffect:'preserve'});
  const plan=book.makePreview(snapshot);
  const withoutOptional=structuredClone(snapshot);delete withoutOptional.prequel;delete withoutOptional.time;
  assert.equal(book.confirmPlan(withoutOptional,plan.token,plan.selected)[0].after,'甲要求向左移动，乙担心挡路。');
});

test('旧版自动失效草案重新核对后默认勾选可用项，保留明确排除',async()=>{
  const h=fixture(), snapshot=await h.adapter.read();
  snapshot.profileWritable=true;snapshot.profileReadable=true;snapshot.peopleWorkspace={deletedEntityIds:[],profileIds:[],avatarIds:[],selectedIds:[]};
  snapshot.people=['甲','乙','丙'].map((name,i)=>({ref:`R:${i}`,entityId:String(i),name,aliases:[],profile:null,profileEditable:true,hasAvatar:false,orderIndex:i}));
  snapshot.currentState=[];
  const original=createProposalBook();
  for(const person of snapshot.people)original.addDomain(snapshot,{kind:'people_delete',ref:person.ref,reason:'清理'});
  const restored=original.list();
  restored[0].status='stale';restored[0].base.person.orderIndex=0;delete restored[0].intent;
  restored[1].status='stale';delete restored[1].intent;
  restored[2].status='excluded';
  snapshot.people=snapshot.people.filter(p=>p.name!=='乙');snapshot.people[0].orderIndex=4;
  const agent=createQianyuAgent({adapter:{read:async()=>structuredClone(snapshot)},restored:{messages:[],proposals:restored,selected:[]},complete:async()=>assert.fail('重新核对不请求模型')});
  await agent.restorePreview();
  assert.deepEqual(agent.state().plan.items.map(p=>p.id),['P1','P2']);
  assert.deepEqual(agent.state().plan.ready,['P1']);
  const plan=agent.state().plan;
  assert.equal(plan.items[0].status,'active');assert.equal(plan.items[1].status,'stale');
  assert.match(plan.blocked.P2,/原修改对象已不存在/);assert.deepEqual(plan.ready,['P1']);
  assert.deepEqual(agent.state().plan.ready,['P1']);
  assert.equal(agent.state().proposals[2].status,'excluded');
  const explicitlyUnchecked=createQianyuAgent({adapter:{read:async()=>structuredClone(snapshot)},restored:{messages:[],proposals:restored,selected:[],unchecked:['P1']},complete:async()=>assert.fail('不调用模型')});
  await explicitlyUnchecked.restorePreview();assert.deepEqual(explicitlyUnchecked.state().plan.ready,[]);
  assert.equal(explicitlyUnchecked.state().proposals.find(p=>p.id==='P1').status,'excluded');
});

test('有一项摘要基线失效时独立差异仍可确认，本地重核重新定位旧短语',async()=>{
  const h=fixture(),other=structuredClone(h.data.rows[0]);
  Object.assign(other,{ref:'M2',floorId:'floor2',memoryId:'memory2',messageIndex:2});other.summary.text='乙准备送书。';h.data.rows.push(other);
  h.adapter.applySelected=async plan=>{for(const entry of plan.entries)h.data.rows.find(r=>r.floorId===entry.floorId).summary.text=entry.after;return {status:'saved'};};
  let turn=0;const agent=createQianyuAgent({adapter:h.adapter,complete:async()=>++turn===1?{tool_calls:[
    toolCall('first','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',locationEffect:'preserve',reason:'核对'}),
    toolCall('second','propose_edit',{kind:'summary',ref:'M2',from:'送书',to:'还书',locationEffect:'preserve',reason:'核对'})]}:{content:'两项待确认。'}});
  await agent.send('核对两条');const old=agent.state().plan;
  h.data.rows[0].summary.text='周五。甲要求向左移动，并担心挡路。';h.data.identity.rootRevision++;
  await agent.confirm(old.token,old.ready);
  assert.deepEqual(agent.state().result.completed,['P2']);assert.equal(h.data.rows[1].summary.text,'乙准备还书。');
  assert.equal(agent.state().plan.items[0].id,'P1');
  const reviewed=agent.state().plan;assert.deepEqual(reviewed.ready,['P1']);assert.equal(reviewed.entries[0].before,'周五。甲要求向左移动，并担心挡路。');
  assert.equal(reviewed.entries[0].after,'周五。乙要求向左移动，并担心挡路。');assert.notEqual(reviewed.token,old.token);assert.equal(turn,3,'基线变化后自动进入一次工具对话');
});

test('千语共享包裹符诊断读取未登记AI选中回复，原生试跑、隐私过滤、过期与实际设置保存',async()=>{
  const {createMemoryAdapter}=await import('../src/v3/qianyu/memory-adapter.js');
  const {createSettingsStore}=await import('../src/settings.js');
  const {sanitizeMemoryContent}=await import('../src/memory-content-sanitizer.js');
  const extensionSettings={'schedule-planner':{bodyWrappers:{keepTags:'',extraTags:'sidebar'},otherRule:'保留'}};
  let writes=0,fail=false;
  const settings=createSettingsStore({extensionSettings,save:()=>{if(fail)throw Error('模拟设置保存失败');writes++;}});
  writes=0;
  const selected='<think><content>SECRET-REASON</content></think><x>甲在桥边等乙。</x><sidebar>状态栏SECRET-SIDEBAR</sidebar>';
  const chat=[{is_user:true,mes:'SECRET-USER'},{is_user:false,mes:'SECRET-OLD-SWIPE',swipes:['SECRET-OLD-SWIPE',selected],swipe_id:1}];
  const adapter=createMemoryAdapter({store:{readReachable:async()=>({status:'missing'})},memoryRuntime:{getQianshiSnapshot:()=>({})},identity:()=>({chatId:'chat'}),settings,hostSnapshot:()=>({chat})});
  const delta={keepAdd:['x'],messageIndexes:[1]};
  let turn=0;const seen=[];
  const agent=createQianyuAgent({adapter,complete:async request=>{
    seen.push(request.messages);
    if(++turn===1)return{tool_calls:[toolCall('read','wrapper_samples',{messageIndexes:[1],excerpt:true})]};
    if(turn===2)return{tool_calls:[toolCall('preview','wrapper_preview',{fields:delta,excerpt:true})]};
    if(turn===3)return{tool_calls:[toolCall('proposal','propose_change',{kind:'wrapper_update',fields:delta,reason:'选中回复的正文试跑'})]};
    if(turn===6)return{tool_calls:[toolCall('retry','propose_change',{kind:'wrapper_update',revise:'P1',fields:delta,reason:'作者说明存储恢复，重新核对'})]};
    return{content:'试跑后正文得以保留。'};
  }});
  await agent.send('这一楼正文没有了，帮我查包裹符');
  const sources=seen.flatMap(messages=>messages.filter(m=>m.role==='tool').map(m=>m.content)).join('\n');
  assert.match(sources,/甲在桥边等乙/);
  for(const secret of ['SECRET-USER','SECRET-OLD-SWIPE','SECRET-REASON','SECRET-SIDEBAR'])assert.ok(!sources.includes(secret),secret);
  const plan=agent.state().plan;assert.equal(plan.ready.length,1);assert.equal(writes,0);
  assert.equal(plan.entries[0].localSamples[0].after,sanitizeMemoryContent(selected,{keepTags:'x',extraTags:'sidebar'}));
  assert.equal(plan.entries[0].localSamples[0].before,'（空）');
  settings.updateWrappers({extraTags:'sidebar,footer'});const beforeSave=writes;
  await agent.confirm(plan.token,plan.ready);assert.equal(writes,beforeSave);assert.ok(agent.state().result.changed.P1);
  const reviewed=agent.state().plan;
  assert.match(reviewed.items[0].to,/sidebar,footer/);
  assert.notEqual(reviewed.token,plan.token);
  fail=true;await agent.confirm(reviewed.token,reviewed.ready);
  assert.equal(agent.state().result.completed.length,0);assert.equal(settings.wrappers().keepTags,'');
  assert.equal(agent.state().plan,null);assert.equal(agent.state().proposals.find(item=>item.id==='P1').status,'deferred');
  fail=false;await agent.send('存储恢复了，再核对包裹规则');const ready=agent.state().plan;
  await agent.confirm(ready.token,ready.ready);assert.equal(agent.state().result.status,'saved');
  assert.equal(agent.state().result.readback[0].exact,true);assert.deepEqual(settings.wrappers(),{keepTags:'x',extraTags:'sidebar,footer'});
  assert.equal(extensionSettings['schedule-planner'].otherRule,'保留');assert.equal(turn,7);
  assert.equal(chat[1].swipes[1],selected);
  assert.ok(!JSON.stringify(agent.exportConversation()).includes('SECRET-REASON'));
});

test('保存回执中断后用真实目标回读识别已生效项，不重复写入',async()=>{
  const {executeConfirmed}=await import('../src/v3/qianyu/plans.js');
  const h=fixture(),book=createProposalBook(),snapshot=await h.adapter.read();
  book.add(snapshot,{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',reason:'作者确认',locationEffect:'preserve'});
  const plan=book.makePreview(snapshot),write=h.adapter.applySelected;
  h.adapter.applySelected=async selected=>{await write(selected);throw Error('模拟回执中断');};
  const result=await executeConfirmed(h.adapter,book,plan.token,plan.selected);
  assert.equal(h.writes(),1);assert.equal(result.status,'saved');assert.equal(result.readback[0].exact,true);
  assert.match(result.details[0].receiptWarning,/回执中断/);assert.equal(book.active().length,0);
});

test('包裹符读取拒绝同一会话键尚未更新时的其他宿主聊天原文',async()=>{
  const {createMemoryAdapter}=await import('../src/v3/qianyu/memory-adapter.js');
  const settings={wrappers:()=>({keepTags:'content',extraTags:''}),updateWrappers:()=>assert.fail('读取不会保存')};
  const adapter=createMemoryAdapter({store:{readReachable:async()=>({status:'missing'})},memoryRuntime:{getQianshiSnapshot:()=>({})},
    identity:()=>({chatId:'first',hostChatId:'first-chat'}),settings,
    hostSnapshot:()=>({chatId:'second-chat',chat:[{is_user:false,mes:'另一聊天正文'}]})});
  const result=await adapter.read({modules:['wrappers']});
  assert.deepEqual(result.wrappers,{available:false});
});

test('30项草案通过自然语言撤回17项，剩余13项整批一次确认',async()=>{
  const h=fixture();
  h.data.rows=Array.from({length:30},(_,index)=>({...structuredClone(h.data.rows[0]),ref:`M${index+1}`,floorId:`floor-${index}`,memoryId:`memory-${index}`}));
  const withdrawn=Array.from({length:17},(_,i)=>`P${i+1}`);
  const responses=[{tool_calls:h.data.rows.map((row,i)=>toolCall(`p-${i}`,'propose_edit',{kind:'summary',ref:row.ref,from:'甲要求',to:'乙要求',reason:'核对',locationEffect:'preserve'}))},{content:'30项草案'},
    {tool_calls:[toolCall('keep','withdraw_proposal',{ids:withdrawn})]},{content:'保留前17项，剩余13项可确认。'}];
  let calls=0;const agent=createQianyuAgent({adapter:h.adapter,complete:async()=>responses[calls++]});
  h.adapter.applySelected=async plan=>{for(const entry of plan.entries)h.data.rows.find(r=>r.floorId===entry.floorId).summary.text=entry.after;return {status:'saved'};};
  await agent.send('核对全档');const original=agent.state().plan;assert.equal(original.ready.length,30);
  await agent.send('保留前17条，剩余一起改');
  const final=agent.state().plan;assert.equal(final.ready.length,13);
  assert.notEqual(final.token,original.token);assert.equal(agent.state().proposals.filter(p=>p.status==='withdrawn').length,17);
  await agent.confirm(original.token,original.ready);assert.equal(h.data.rows.filter(row=>row.summary.text.startsWith('乙')).length,0);
  await agent.confirm(final.token,final.ready);
  assert.equal(agent.state().result.completed.length,13);
  assert.deepEqual(h.data.rows.filter(row=>row.summary.text.startsWith('乙')).map(row=>row.ref),Array.from({length:13},(_,i)=>`M${i+18}`));
});

test('旧批排除的人物不会重新删除，后续自然语言新请求仍允许另提资料修订',async()=>{
  const h=fixture();
  h.data.profileWritable=true;h.data.profileReadable=true;h.data.peopleWorkspace={deletedEntityIds:[],profileIds:[],avatarIds:[],selectedIds:[]};
  h.data.people=[{ref:'R:1',entityId:'1',name:'甲',aliases:[],profile:{occupation:'助理'},profileEditable:true,hasAvatar:false}];
  const book=createProposalBook(),snapshot=await h.adapter.read();
  book.addDomain(snapshot,{kind:'people_delete',ref:'R:1',reason:'清理'});
  book.add(snapshot,{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',locationEffect:'preserve',reason:'核对'});
  let calls=0;const agent=createQianyuAgent({adapter:h.adapter,restored:{messages:[],proposals:book.list(),selected:['P2'],unchecked:['P1']},complete:async()=>[
    {tool_calls:[toolCall('profile','propose_change',{kind:'profile_update',ref:'R:1',fields:{occupation:'管理员'},reason:'作者新请求'})]},
    {content:'已提出资料修改。'}
  ][calls++]});
  await agent.restorePreview();const first=agent.state().plan;assert.deepEqual(first.ready,['P2']);
  assert.equal(agent.state().proposals[0].status,'excluded');assert.match(agent.state().messages[0].content,/排除/);
  await agent.confirm(first.token,first.ready);assert.equal(agent.state().proposals[0].status,'excluded');
  await agent.send('刚才没有删除甲，现在帮我把职业改成管理员');
  assert.equal(agent.state().plan.items.length,1);assert.equal(agent.state().plan.items[0].kind,'profile_update');assert.equal(agent.state().plan.items[0].id,'P3');
  assert.equal(agent.state().proposals[0].status,'excluded');assert.equal(h.data.people[0].profile.occupation,'助理');
});

test('旧版30项勾选迁移排除27项，持久化刷新不复活且无需模型',async()=>{
  const {createQianyuRuntime}=await import('../src/v3/qianyu/runtime.js');
  const h=fixture();
  h.data.rows=Array.from({length:30},(_,i)=>({...structuredClone(h.data.rows[0]),ref:`M${i+1}`,floorId:`floor-${i}`,memoryId:`memory-${i}`}));
  const book=createProposalBook(),snapshot=await h.adapter.read();
  for(const row of snapshot.rows)book.add(snapshot,{kind:'summary',ref:row.ref,from:'甲要求',to:'乙要求',locationEffect:'preserve',reason:'查证'});
  const selected=['P3','P9','P30'],legacy={version:1,messages:[{role:'user',content:'整理30项'}],proposals:book.list(),selected,unchecked:book.list().filter(p=>!selected.includes(p.id)).map(p=>p.id)};
  let value=legacy,modelCalls=0;
  const storage={getItem:async()=>structuredClone(value),setItem:async(_key,data)=>{await new Promise(resolve=>setImmediate(resolve));value=structuredClone(data);},removeItem:async()=>{}};
  const create=()=>createQianyuRuntime({identity:()=>({chatId:'chat',hostChatId:'chat'}),conversationStore:storage,adapterFactory:()=>h.adapter,
    complete:async()=>{modelCalls++;return {content:'保留现有方案。'};}});
  const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve));}assert.fail('等待迁移完成');};
  const first=create();first.refresh();await wait(()=>!first.getState().loading&&value.batchMode);
  assert.deepEqual(first.getState().plan.ready,selected);assert.equal(value.proposals.filter(p=>p.status==='excluded').length,27);
  assert.ok(value.messages.some(m=>m.content.includes('27 项')));assert.equal(modelCalls,0);
  const restored=create();restored.refresh();await wait(()=>!restored.getState().loading&&restored.getState().plan?.token);
  assert.deepEqual(restored.getState().plan.ready,selected);assert.equal(restored.getState().messages.length,value.messages.length);
  await restored.send('继续核对');assert.deepEqual(restored.getState().plan.ready,selected);assert.equal(modelCalls,1);
});

test('千语摘要草案分别说明错误引用、排除、归档、来源不可用、无摘要和只读', () => {
  const snapshot = fixture().data, row = snapshot.rows[0], book = createProposalBook();
  const edit = { kind: 'summary', ref: 'M1', from: '甲要求', to: '乙要求', reason: '核对', locationEffect: 'preserve' };
  assert.throws(() => book.add(snapshot, { ...edit, ref: 'M358' }), /read_floor.*messageIndexes.*M 编号/);
  for (const [fields, reason] of [
    [{ excluded: true, summary: null }, /已排除/],
    [{ frozen: true }, /已归档/],
    [{ sourceUnavailable: true, summary: null }, /来源无法核验/],
    [{ summary: null }, /没有摘要/],
    [{}, /只读/],
  ]) {
    assert.throws(() => book.add({ ...snapshot, rows: [{ ...row, editable: false, ...fields }] }, edit), reason);
  }
  assert.deepEqual(book.active(), []);
});

test('千语按酒馆楼号核查原文变化，保留已存摘要并阻止错源草案', async () => {
  const { floorEvidence } = await import('../src/v3/qianyu/evidence.js');
  const h = fixture(), host = { chat: [{ is_user: false, mes: '变更后的原文' }] };
  h.adapter.queryEvidence = (snapshot, name, args) => floorEvidence(snapshot, host, name, args);
  const unavailable = { ...h.data, rows: [{ ...h.data.rows[0], sourceUnavailable: true }] };
  const [unverified] = floorEvidence(unavailable, host, 'read_floor', { messageIndexes: [0] });
  assert.equal(unverified.status, 'sourceUnavailable');
  assert.equal(unverified.ref, null);
  const calls = [], replies = [
    { tool_calls: [toolCall('1', 'read_floor', { messageIndexes: [0] })] },
    { tool_calls: [toolCall('2', 'propose_edit', { kind: 'summary', ref: 'M1', from: '甲要求', to: '乙要求', reason: '核对', locationEffect: 'preserve' })] },
    { content: '来源无法核对。' },
  ];
  const agent = createQianyuAgent({ adapter: h.adapter, complete: async request => {
    calls.push(request.messages);
    return replies.shift();
  } });
  await agent.send('核查第0楼');
  const results = calls.at(-1).filter(message => message.role === 'tool');
  assert.match(results[0].content, /sourceUnavailable/);
  assert.match(results[1].content, /摘要已保存.*无法核对/);
  assert.equal(h.writes(), 0);
  assert.equal(h.data.rows[0].summary.text, '甲要求向左移动，并担心挡路。');
});

test('千语楼号0、最近未登记AI、排除楼和历史召回定位保持实际聊天证据',async()=>{
  const {floorEvidence,readHistoricalRecall}=await import('../src/v3/qianyu/evidence.js');
  const {RECALL_RECEIPT_KEY}=await import('../src/v3/recall-receipt.js');
  const snapshot=fixture().data,snapshotRow=snapshot.rows[0];
  snapshotRow.raw[0].messageIndex=0;
  const receipt={schemaVersion:4,chatId:'chat',userMessageIndex:1,injectionText:'旧注入原文',selectedFloors:[{floorId:'floor',assistantSeq:1}],selectedStates:[]};
  const host={chat:[{is_user:false,mes:snapshotRow.raw[0].text},{is_user:true,mes:'进行调查',extra:{[RECALL_RECEIPT_KEY]:receipt}},
    {is_user:false,mes:'<content>未稳定原文</content><think>隐藏</think>'},{is_user:false,mes:'排除秘文',extra:{qianqianjie_memory_excluded:true}}]};
  const byIndex=floorEvidence(snapshot,host,'read_floor',{messageIndexes:[0,2,3,999]});
  assert.equal(byIndex[0].ref,'M1');assert.equal(byIndex[0].status,'ready');
  assert.equal(byIndex[1].status,'noSummary');assert.equal(byIndex[1].raw.at(-1).text,'未稳定原文');
  assert.equal(byIndex[2].status,'excluded');assert.deepEqual(byIndex[2].raw,[]);
  assert.equal(byIndex[3].status,'sourceUnavailable');
  const recent=floorEvidence(snapshot,host,'list_floors',{recent:true,limit:1});
  assert.equal(recent.entries[0].messageIndex,3);assert.equal(recent.next,1);
  assert.equal(floorEvidence(snapshot,host,'read_floor',{cursor:recent.next}).entries[0].messageIndex,2);
  for(const messageIndex of [undefined,1,2]){
    const overview=await readHistoricalRecall(snapshot,host,{messageIndex});
    assert.equal(overview.userMessageIndex,1);assert.deepEqual(overview.assistantMessageIndexes,[2,3]);
    assert.equal(overview.legacyReadOnly,true);assert.equal(overview.sourceFloors[0].sourceMessageIndex,0);
  }
  const result=await readHistoricalRecall(snapshot,host,{messageIndex:2,section:'injection',limit:3});
  assert.equal(result.text,'旧注入');assert.equal(result.next,3);
  assert.equal((await readHistoricalRecall(snapshot,host,{section:'injection',cursor:result.next})).text,'原文');
  receipt.chatId='different';assert.equal((await readHistoricalRecall(snapshot,host,{})).status,'invalidReceipt');
  assert.equal((await readHistoricalRecall(snapshot,host,{messageIndex:0})).status,'noUser');
  host.chat.push({is_user:true,is_system:false,mes:'临时重写',extra:{auto_rewrite_temporary:{id:'rewrite-case',sourceIndex:3,kind:'studio-feedback'}}},{is_user:false,mes:'临时回复'});
  assert.equal(floorEvidence(snapshot,host,'read_floor',{messageIndexes:[5]})[0].status,'sourceUnavailable');
  assert.equal((await readHistoricalRecall(snapshot,host,{messageIndex:5})).status,'sourceUnavailable');
  snapshotRow.excluded=true;host.chat[0].mes='已改变的排除正文';
  assert.equal(floorEvidence(snapshot,host,'read_floor',{messageIndexes:[0]})[0].status,'excluded');
  assert.deepEqual(floorEvidence(snapshot,host,'read_floor',{messageIndexes:[0]})[0].raw,[]);

});

test('千语真实runtime连续41轮工具、超十万字符首份资料与追问完整传到模型，刷新仍只保存可见历史',async()=>{
  const {createQianyuRuntime}=await import('../src/v3/qianyu/runtime.js');
  const {createCompactApiClient}=await import('../src/compact-api-client.js');
  const {createApiResolver,createTaskRouter}=await import('../src/api-routing.js');
  const {createSettingsStore}=await import('../src/settings.js');
  const h=fixture(), longSource='首份完整原文：'+'长来源'.repeat(40000)+'。末尾证据';
  h.adapter.queryEvidence=(_snapshot,_name,args)=>({text:args.messageIndexes[0]===0?longSource:`第${args.messageIndexes[0]}份回包`});
  const requests=[],toolTurns=41,reasoning='模型当时的推理仅本页使用',answer='已查证全部资料。'+ '完整答复。'.repeat(1500)+'尾声';
  const responses=[
    ...Array.from({length:toolTurns},(_,index)=>({tool_calls:[toolCall(`read-${index}`,'read_floor',{messageIndexes:[index]})]})),
    {content:answer,reasoning_content:reasoning},
    {tool_calls:[toolCall('read-0','read_floor',{messageIndexes:[100]})]},
    {content:'追加查证完成。'},
    {content:'刷新后继续查证。'},
    {httpStatus:503},
    {content:'手动重试已收到答复。'},
  ];
  const settings=createSettingsStore({extensionSettings:{qianqianjie:{apiUrl:'https://offline.invalid/v1',apiKey:'fixture-key',apiModel:'fixture',apiStream:false,apiQianqianjieRetryCount:0}},save(){}});
  const compactClient=createCompactApiClient({processingPrompt:()=>'',fetchImpl:async(_url,options)=>{
    requests.push(JSON.parse(options.body).messages);
    const message=responses.shift();
    assert.ok(message);
    if(message.httpStatus)return Response.json({error:'fixture unavailable'},{status:message.httpStatus});
    return Response.json({choices:[{message:{role:'assistant',...message},finish_reason:message.tool_calls?'tool_calls':'stop'}]});
  }});
  const router=createTaskRouter({resolver:createApiResolver({settings}),compactClient});
  let saved=null;
  const conversationStore={async getItem(){return structuredClone(saved);},async setItem(_key,value){saved=structuredClone(value);},async removeItem(){saved=null;}};
  const create=()=>createQianyuRuntime({identity:()=>({chatId:'chat',hostChatId:'chat'}),adapterFactory:()=>h.adapter,conversationStore,generateQianyuTask:router.generateQianyuTask});
  const runtime=create();
  await runtime.send('调查整档，逐步查证');
  assert.equal(runtime.getState().error,'');
  assert.equal(requests.length,42);
  assert.equal(runtime.getState().messages.at(-1).content,answer);
  const firstResult=JSON.stringify({text:longSource});
  for(let index=1;index<=toolTurns;index++){
    const history=requests[index],results=history.filter(message=>message.role==='tool');
    assert.equal(results.length,index);
    assert.equal(results[0].content,firstResult);
    assert.equal(results.at(-1).tool_call_id,`read-${index-1}`);
    assert.deepEqual(history.flatMap(message=>message.tool_calls?.map(call=>call.id)??[]),results.map(message=>message.tool_call_id));
  }
  assert.ok(JSON.stringify(requests[toolTurns]).length>100000);

  await runtime.send('追加追问，不重做此前调查');
  assert.equal(requests.length,44);
  assert.equal(runtime.getState().messages.at(-1).content,'追加查证完成。');
  const followup=requests.at(-1);
  assert.ok(followup.some(message=>message.content==='调查整档，逐步查证'));
  assert.ok(followup.some(message=>message.content==='追加追问，不重做此前调查'));
  assert.ok(followup.some(message=>message.content===answer&&message.reasoning_content===reasoning));
  assert.equal(followup.find(message=>message.tool_call_id==='read-0').content,firstResult);
  assert.ok(followup.some(message=>message.tool_call_id==='read-0_1'));
  assert.equal(h.reads(),2);
  assert.equal(h.writes(),0);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(saved.messages.length,4);
  assert.ok(!JSON.stringify(saved).includes(longSource));
  assert.ok(!JSON.stringify(saved).includes(reasoning));
  const reloaded=create();reloaded.refresh();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reloaded.getState().messages.length,4);
  assert.equal(requests.length,44);
  await reloaded.send('刷新后追问');
  assert.equal(requests.length,45);
  assert.ok(requests.at(-1).some(message=>message.content===answer));
  assert.ok(!requests.at(-1).some(message=>message.role==='tool'||message.reasoning_content));
  await reloaded.send('这次请求失败');
  assert.equal(requests.length,46);
  assert.equal(reloaded.getState().busy,false);
  assert.match(reloaded.getState().error,/API 服务暂时异常/u);
  await reloaded.send('手动重试');
  assert.equal(requests.length,47);
  assert.equal(reloaded.getState().messages.at(-1).content,'手动重试已收到答复。');
  assert.equal(responses.length,0);
});

test('千语中途停止原生多工具调用并可续问，后续工具不执行，已有结果仍完整配对',async()=>{
  const {createQianyuRuntime}=await import('../src/v3/qianyu/runtime.js');
  const h=fixture(),reads=[],requests=[];
  let markStarted;
  const started=new Promise(resolve=>{markStarted=resolve;});
  h.adapter.queryEcho=async(_snapshot,_name,args,signal)=>{
    reads.push(args.messageIndexes[0]);
    if(reads.length===1)return {evidence:'第一份已查证'};
    markStarted();
    return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  const runtime=createQianyuRuntime({identity:()=>({chatId:'chat',hostChatId:'chat'}),adapterFactory:()=>h.adapter,complete:async request=>{
    requests.push(request.messages);
    if(requests.length===1)return{tool_calls:[0,1,2].map(index=>toolCall(`echo-${index}`,'echo_links',{messageIndexes:[index]}))};
    return{content:'已从前一份证据继续。'};
  }});
  const work=runtime.send('调查');
  await started;
  runtime.stop();
  await work;
  assert.equal(requests.length,1);
  assert.deepEqual(reads,[0,1]);
  assert.equal(runtime.getState().busy,false);
  assert.match(runtime.getState().messages.at(-1).content,/已停止/u);
  assert.equal(h.writes(),0);

  await runtime.send('继续查证');
  const results=requests[1].filter(message=>message.role==='tool');
  assert.deepEqual(results.map(message=>[message.tool_call_id,JSON.parse(message.content)]),[
    ['echo-0',{evidence:'第一份已查证'}],['echo-1',{error:'调用已停止'}],['echo-2',{error:'调用已停止'}],
  ]);
  assert.equal(runtime.getState().messages.at(-1).content,'已从前一份证据继续。');
});

test('千语模型请求失败、工具读取故障均结束任务，下一条消息继续用已有回包且聊天间隔离',async()=>{
  const {createQianyuRuntime}=await import('../src/v3/qianyu/runtime.js');
  const h=fixture(),requests=[];
  let chatId='A',attempt=0,readFails=false,markStarted;
  const started=new Promise(resolve=>{markStarted=resolve;});
  h.adapter.queryEvidence=()=>{
    if(readFails)throw Object.assign(Error('后端断网'),{code:'BACKEND_NETWORK'});
    return {evidence:'已经成功取得的资料'};
  };
  const runtime=createQianyuRuntime({identity:()=>({chatId,hostChatId:chatId}),adapterFactory:()=>h.adapter,complete:async request=>{
    requests.push({chatId,messages:request.messages});
    attempt++;
    if(attempt===1)return{tool_calls:[toolCall('first','read_floor',{messageIndexes:[0]})]};
    if(attempt===2)throw Object.assign(Error('网络故障'),{code:'QQJ_NETWORK'});
    if(attempt===3)return{tool_calls:[toolCall('failed-read','read_floor',{messageIndexes:[0]}),toolCall('unattempted','read_floor',{messageIndexes:[1]})]};
    if(attempt===4){markStarted();return new Promise((_resolve,reject)=>request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true}));}
    return{content:'其他聊天的独立回复。'};
  }});
  await runtime.send('A 的委托');
  assert.equal(attempt,2);
  assert.equal(runtime.getState().busy,false);
  assert.match(runtime.getState().error,/无法连接 API/u);
  readFails=true;
  await runtime.send('继续核对');
  assert.equal(attempt,3);
  assert.equal(runtime.getState().busy,false);
  assert.match(runtime.getState().error,/记忆存储连接失败/u);
  assert.ok(requests[2].messages.some(message=>message.tool_call_id==='first'&&message.content.includes('已经成功取得的资料')));

  const old=runtime.send('再次继续');
  await started;
  const previous=requests[3].messages.filter(message=>message.role==='tool');
  assert.deepEqual(previous.slice(-2).map(message=>[message.tool_call_id,JSON.parse(message.content)]),[
    ['failed-read',{error:'记忆存储连接失败，请稍后重试。'}],['unattempted',{error:'本轮后续调用未执行。'}],
  ]);
  chatId='B';
  runtime.invalidate();
  await old;
  assert.equal(attempt,4);
  assert.deepEqual(runtime.getState().messages,[]);
  await runtime.send('B 的委托');
  assert.equal(attempt,5);
  assert.ok(!requests.at(-1).messages.some(message=>message.role==='tool'||message.content==='A 的委托'));
  chatId='A';runtime.refresh();
  assert.equal(runtime.getState().busy,false);
  assert.ok(runtime.getState().messages.some(message=>message.content==='A 的委托'));
  assert.equal(h.writes(),0);
});

test('千语runtime取消与成功确认均按用户操作，不额外发模型请求',async()=>{
  const {createQianyuRuntime}=await import('../src/v3/qianyu/runtime.js');
  const h=fixture();let calls=0;
  const runtime=createQianyuRuntime({identity:()=>({chatId:'chat',hostChatId:'chat'}),adapterFactory:()=>h.adapter,complete:async()=>{
    calls++;
    return calls%2?{tool_calls:[toolCall('draft','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',reason:'核对',locationEffect:'preserve'})]}:{content:'一项待确认。'};
  }});
  await runtime.send('先提草案');
  await runtime.cancel();
  assert.equal(calls,2);assert.equal(h.writes(),0);assert.equal(runtime.getState().plan,null);
  await runtime.send('重新提出');
  const plan=runtime.getState().plan;
  assert.equal(h.writes(),0);
  await runtime.confirm(plan.token,plan.ready);
  assert.equal(h.writes(),1);assert.equal(calls,4);
  assert.equal(runtime.getState().result.readback[0].exact,true);
});

test('千语明确确认旧过滤后的收件关系可用原名单生效，清空时预览原始与生效名单', async()=>{
  const {createFactProposal,verifyFactProposal,factProposalWitness}=await import('../src/v3/qianyu/fact-plans.js');
  const data=fixture().data;data.factEntities=[{ref:'R:a',entityId:'a',displayName:'甲',entityType:'person',selectable:true},{ref:'R:b',entityId:'b',displayName:'乙',entityType:'person',selectable:true}];
  const item={itemId:'item',fromEntityId:'a',toEntityIds:['b'],effectiveToEntityIds:[],claimText:'转达内容',channel:'told',evidenceRefs:[]};
  data.rows[0].evidence={transfers:[item]};
  const request={kind:'evidence_record',ref:'M1',recordType:'informationTransfers',itemId:'item',fields:{toRefs:['R:b']}};
  const proposal=createFactProposal(data,request),entry={...proposal,base:factProposalWitness(data,proposal)};
  assert.match(proposal.from,/实际接收者：乙/);
  assert.match(proposal.from,/生效接收者：（空）/);
  assert.match(proposal.to,/生效接收者：乙/);
  assert.equal(verifyFactProposal(data,entry),false);
  const clearing=createFactProposal(data,{...request,fields:{toRefs:[]}});
  assert.match(clearing.from,/实际接收者：乙/);assert.match(clearing.to,/实际接收者：（空）/);
  item.deliverySourceInvalid=true;assert.throws(()=>createFactProposal(data,request),/修改字段无效/);
  delete item.deliverySourceInvalid;delete item.effectiveToEntityIds;
  assert.equal(verifyFactProposal(data,entry),true);
  assert.throws(()=>createFactProposal(data,request),/修改字段无效/);
});

test('千语事项与独立历史事件分开查询、旧伪事项草案仅排除、已满足状态不自动固定', async()=>{
  const {readTools}=await import('../src/v3/qianyu/memory-adapter.js');
  const {recheckInput}=await import('../src/v3/qianyu/recheck.js');
  const h=fixture(),snap=h.data;
  snap.events=[{id:'historical',ref:'E:historical',title:'历史动作',status:'occurred',actionStatus:'occurred',sourceFloorId:'floor',matterId:null},
    {id:'origin',ref:'E:origin',title:'真实进展',status:'completed',actionStatus:'completed',sourceFloorId:'floor',matterId:'real',updatesMatter:true,narrativeEventId:'historical'}];
  snap.matters=[{ref:'T:legacy-singleton:historical',matterId:'legacy-singleton:historical',synthetic:true,title:'历史动作',status:'occurred',origin:{eventId:'historical'}},
    {ref:'T:real',matterId:'real',synthetic:false,title:'真实事项',status:'completed',manualStatusOverride:null,following:false,origin:{eventId:'origin'}}];
  const query=readTools(snap,'events',{limit:1});
  assert.equal(query.matters.total,1);assert.equal(query.matters.entries[0].ref,'T:real');
  assert.equal(query.events.entries[0].recordScope,'historyEvent');assert.deepEqual(query.events.entries[0].relatedMatterRefs,['T:real']);
  assert.equal(readTools(snap,'events',{cursor:1,limit:1}).events.entries[0].matterRef,'T:real');
  const book=createProposalBook();
  assert.throws(()=>book.addDomain(snap,{kind:'matter_status',ref:'T:legacy-singleton:historical',fields:{status:'completed'}}),/临时分组/);
  assert.throws(()=>book.addDomain(snap,{kind:'matter_status',ref:'T:real',fields:{status:'completed'}}),/无需修改/);
  const fixed=book.addDomain(snap,{kind:'matter_status',ref:'T:real',fields:{status:'completed',fixed:true}});
  assert.equal(fixed.data.fixed,true);assert.equal(recheckInput(snap,fixed).fields.fixed,true);
  const oldSaved=[{id:'P2',kind:'matter_status',ref:'T:legacy-singleton:historical',data:{matterId:'legacy-singleton:historical',value:'completed'},base:{origin:'historical',value:null},status:'active',from:'已发生',to:'已完成',intent:{kind:'matter_status',ref:'T:legacy-singleton:historical',fields:{status:'completed'}}},
    {id:'P3',kind:'matter_status',ref:'T:real',data:{matterId:'real',value:'completed'},base:{origin:'origin',value:null},status:'active',from:'自动',to:'已完成',intent:{kind:'matter_status',ref:'T:real',fields:{status:'completed'}}},
    fixed];
  const agent=createQianyuAgent({adapter:h.adapter,complete:async()=>assert.fail('恢复不得请求模型'),restored:{version:1,messages:[],proposals:oldSaved,selected:['P1','P2','P3'],batchMode:true}});
  await agent.restorePreview();
  assert.deepEqual(agent.state().plan.ready,['P1']);
  assert.equal(agent.state().proposals.find(p=>p.id==='P2').status,'excluded');
  assert.equal(agent.state().proposals.find(p=>p.id==='P3').status,'excluded');
  assert.equal(agent.state().messages.filter(m=>m.content.includes('临时分组')).length,1);
  const next=createQianyuAgent({adapter:h.adapter,complete:async()=>assert.fail('恢复不得请求模型'),restored:agent.exportConversation()});await next.restorePreview();
  assert.equal(next.state().messages.filter(m=>m.content.includes('临时分组')).length,1);
});

test('千语确认后混合结果主动沿原生工具链查证修订，已保存项目不会再次写入',async()=>{
  const h=fixture(),other=structuredClone(h.data.rows[0]);
  Object.assign(other,{ref:'M2',floorId:'floor2',memoryId:'memory2',messageIndex:2});other.summary.text='乙准备送书。';h.data.rows.push(other);
  const nativeWrites=[];
  h.adapter.writeCoreBatch=async(snapshot,entries)=>{
    nativeWrites.push(entries.map(e=>({ids:e.ids,after:e.after})));
    const passed=entries.filter(e=>nativeWrites.length!==1||e.ids[0]==='P1');
    for(const e of passed)h.data.rows.find(r=>r.floorId===e.floorId).summary.text=e.after;
    return {applied:passed.map(e=>({id:e.ids[0]})),failed:entries.filter(e=>!passed.includes(e)).map(e=>({id:e.ids[0],code:'V3_MEMORY_SUMMARY_TOO_LONG',message:'摘要文字需要精简。'}))};
  };
  const reqs=[];let i=0;
  const agent=createQianyuAgent({adapter:h.adapter,complete:async req=>{
    reqs.push(req.messages);
    const replies=[
      {tool_calls:[
        toolCall('a','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',locationEffect:'preserve',reason:'核对'}),
        toolCall('b','propose_edit',{kind:'summary',ref:'M2',from:'送书',to:'交还图书',locationEffect:'preserve',reason:'核对'}),
      ]},{content:'两项待确认。'},
      {content:'处理中间说明，不需要出现在界面。',tool_calls:[toolCall('c','current_proposals',{ids:['P2']}),toolCall('d','read_floor',{refs:['M2']})]},
      {tool_calls:[toolCall('e','propose_edit',{kind:'summary',ref:'M2',from:'送书',to:'还书',revise:'P2',locationEffect:'preserve',reason:'按原文使用简短文字'})]},
      {content:'第一项已保存，第二项改为更简短的方案，待作者确认。'}
    ];
    return replies[i++];
  }});
  await agent.send('核对之前这两项摘要');
  assert.equal(i,2);
  const plan=agent.state().plan;await agent.confirm(plan.token,plan.ready);
  assert.equal(i,5,'点击确认后无需用户再次发言，发生原生多轮工具');
  assert.equal(agent.state().messages.length,3,'确认续办只显示一条最终自然语言答复');
  assert.equal(reqs[2].at(-1).role,'user');
  assert.match(reqs[2].at(-1).content,/界面确认事件/);assert.match(reqs[2].at(-1).content,/V3_MEMORY_SUMMARY_TOO_LONG/);
  assert.ok(reqs[2].some(m=>m.role==='user'&&m.content==='核对之前这两项摘要'));
  assert.equal(nativeWrites.length,1);assert.deepEqual(agent.state().result.completed,['P1']);
  assert.deepEqual(agent.state().plan.ready,['P2']);assert.equal(agent.state().plan.entries[0].after,'乙准备还书。');
  assert.equal(agent.state().proposals.find(p=>p.id==='P1').status,'saved');
  const revised=agent.state().plan;await agent.confirm(revised.token,revised.ready);
  assert.equal(i,5,'全成功不额外请求模型');
  assert.equal(nativeWrites.length,2);assert.deepEqual(nativeWrites[1].map(e=>e.ids),[['P2']]);
  assert.equal(h.data.rows[1].summary.text,'乙准备还书。');
});

test('千语确认后原样失败不再展示可写卡，刷新保留原因且后续对话可以修订',async()=>{
  const h=fixture();
  h.adapter.writeCoreBatch=async()=>({applied:[],failed:[{id:'P1',message:'所选字段已变化，请核对',code:'V3_MEMORY_REPLACEMENT_STALE'}]});
  let i=0;const make=restored=>createQianyuAgent({adapter:h.adapter,restored,complete:async()=>{
    i++;
    if(i===1)return{tool_calls:[toolCall('a','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',locationEffect:'preserve',reason:'核对'})]};
    if(i===3)return{tool_calls:[toolCall('same','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',revise:'P1',locationEffect:'preserve',reason:'核对后没有变化'})]};
    return{content:i===4?'目前没有可确认的新差异。':'待核对。'};
  }});
  const agent=make();await agent.send('核对这项');const plan=agent.state().plan;
  await agent.confirm(plan.token,plan.ready);
  assert.equal(i,4);assert.equal(agent.state().plan,null);assert.equal(agent.state().messages.length,3);
  assert.equal(agent.state().proposals[0].status,'deferred');
  assert.ok(agent.exportConversation().messages.find(message=>message.confirmation)?.confirmation.items.some(item=>item.code==='V3_MEMORY_REPLACEMENT_STALE'));
  const restored=make(agent.exportConversation());await restored.restorePreview();
  assert.equal(i,4);assert.equal(restored.state().plan,null);
  assert.equal(restored.state().proposals[0].status,'deferred');
  const seen=[];const next=createQianyuAgent({adapter:h.adapter,restored:restored.exportConversation(),complete:async req=>{
    seen.push(req.messages);return seen.length===1?{tool_calls:[toolCall('history','current_proposals',{ids:['P1']})]}:seen.length===2?{tool_calls:[toolCall('revise','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'丙要求',locationEffect:'preserve',revise:'P1',reason:'用户新指正'})]}:{content:'已提出丙的修改草案。'};
  }});
  await next.send('我确认是丙提出，请继续');
  assert.match(seen[0].find(m=>m.content.includes('界面确认事件')).content,/V3_MEMORY_REPLACEMENT_STALE/);
  assert.ok(seen[0].some(m=>m.role==='assistant'&&m.content==='目前没有可确认的新差异。'));
  assert.deepEqual(next.state().plan.ready,['P1']);assert.equal(h.writes(),0);
});

test('千语网络故障或无法读回不主动请求模型，保留实际结果与待查意图',async()=>{
  for(const mode of ['network','readback']){
    const h=fixture();let i=0,attempted=false;
    const read=h.adapter.read;h.adapter.read=async()=>{if(mode==='readback'&&attempted)throw Object.assign(Error('网络读取失败'),{code:'BACKEND_NETWORK'});return read();};
    h.adapter.writeCoreBatch=async()=>{attempted=true;if(mode==='network')throw Object.assign(Error('网络超时'),{code:'BACKEND_TIMEOUT'});return{applied:[{id:'P1'}],failed:[]};};
    const agent=createQianyuAgent({adapter:h.adapter,complete:async()=>++i===1?{tool_calls:[toolCall('a','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',locationEffect:'preserve',reason:'核对'})]}:{content:'一项待确认。'}});
    await agent.send('核对摘要');const plan=agent.state().plan;await agent.confirm(plan.token,plan.ready);
    assert.equal(i,2);assert.equal(agent.state().plan,null);
    const report=agent.exportConversation().messages.find(m=>m.confirmation).confirmation;
    assert.equal(report.items[0].outcome,mode==='network'?'unknown':'committedUnverified');
  }
});

test('千语确认后自主工具对话可以停止，仅留一条实际结果说明',async()=>{
  const h=fixture();h.adapter.writeCoreBatch=async()=>({applied:[],failed:[{id:'P1',message:'原修改需要调整',code:'V3_MEMORY_EXACT_ANCHOR_INVALID'}]});
  let calls=0,markStarted;
  const started=new Promise(resolve=>{markStarted=resolve;});
  const agent=createQianyuAgent({adapter:h.adapter,complete:async req=>{
    calls++;
    if(calls===1)return{tool_calls:[toolCall('a','propose_edit',{kind:'summary',ref:'M1',from:'甲要求',to:'乙要求',locationEffect:'preserve',reason:'核对'})]};
    if(calls===2)return{content:'一项待确认。'};
    markStarted();
    return new Promise((resolve,reject)=>req.signal.addEventListener('abort',()=>reject(new DOMException('已停止','AbortError')),{once:true}));
  }});
  await agent.send('核对摘要');
  const plan=agent.state().plan,work=agent.confirm(plan.token,plan.ready);
  await started;assert.equal(agent.state().busy,true);assert.equal(agent.state().messages.length,2);
  agent.stop();await work;
  assert.equal(calls,3);assert.equal(agent.state().messages.length,3);
  assert.match(agent.state().messages.at(-1).content,/已停止后续核对/);
  assert.equal(agent.state().plan,null);assert.equal(agent.state().proposals[0].status,'deferred');
});

test('Studio 千语查阅和拟稿可并行，确认写入到读回完成才释放', async () => {
  const {createQianyuRuntime}=await import('../src/v3/qianyu/runtime.js');
  const h=fixture(), entered=Promise.withResolvers(), save=Promise.withResolvers();
  const commit=h.adapter.applySelected;
  h.adapter.applySelected=async plan=>{entered.resolve();await save.promise;return commit(plan);};
  let calls=0;
  const runtime=createQianyuRuntime({identity:()=>({chatId:'chat',hostChatId:'host'}),adapterFactory:()=>h.adapter,
    complete:async()=>{
      assert.equal(runtime.hasStudioBlockingActivity(),false);
      return ++calls===1?{tool_calls:[toolCall('save-guard','propose_edit',{kind:'summary',ref:'M1',from:'并担心挡路',to:'乙担心挡路',reason:'原文',locationEffect:'preserve'})]}:{content:'草案已生成。'};
    }});
  await runtime.send('核查摘要');
  const plan=runtime.getState().plan;
  assert.equal(runtime.hasStudioBlockingActivity(),false);
  const confirming=runtime.confirm(plan.token,['P1']);
  try {
    await entered.promise;
    assert.equal(runtime.hasStudioBlockingActivity(),true);
  } finally { save.resolve();await confirming; }
  assert.equal(h.writes(),1);
  assert.equal(runtime.hasStudioBlockingActivity(),false);
});

test('独立人物确认后仅在授权续查时读取新编号，目录可写的完整快照允许新建', async () => {
  for (const followup of ['', '复核文学社老师的旧别名']) {
    const h=fixture();
    h.data.profileWritable=true;
    h.data.people=[{ref:'R:old',entityId:'old',name:'周琳',aliases:['周老师'],profile:null}];
    const replies=[
      {tool_calls:[toolCall('create','propose_change',{kind:'people_create',fields:{name:'周老师',...(followup?{followup}:{})},reason:'文学社老师是另一人'})]},
      {content:'请确认建档。'},
      {tool_calls:[toolCall('query','people',{})]},
      {content:'已查到新编号。'},
    ];
    h.adapter.writeDomain=async (snapshot,entry)=>{
      h.data.people.push({ref:'R:new',entityId:'new',name:entry.data.name,aliases:[]});
      h.data.identity.rootRevision++;
      return {status:'saved',entityId:'new'};
    };
    const calls=[];
    const agent=createQianyuAgent({adapter:h.adapter,complete:async request=>{calls.push(request.messages);return replies.shift();}});
    await agent.send('新建独立人物周老师'+followup);
    const plan=agent.state().plan;
    assert.equal(h.data.people.length,1);
    assert.ok(plan,JSON.stringify(agent.state().error));
    await agent.confirm(plan.token,['P1']);
    assert.equal(h.data.people.length,2);
    assert.equal(calls.length,followup?4:2);
    if(followup)assert.ok(calls.at(-1).some(message=>message.role==='tool'&&message.content.includes('R:new')));
  }
});

test('双丝网更换主体为单个提案，保留旁人条目且可写入空主体', async () => {
  const {stateCorrections,verifyStateGroup}=await import('../src/v3/qianyu/domain-plans.js');
  const {data}=fixture();
  data.people=['乙','丙','丁'].map((name,i)=>({name,entityId:String(i),ref:'R:'+i}));
  data.cseAnchorFloorId='anchor';
  const moved={id:'m',text:'期待交接',visibility:'private',towardEntityId:'2'};
  const kept={id:'k',text:'等待审批',visibility:'private'};
  data.currentState=[{subjectEntityId:'0',core:[],adaptive:[],situational:[kept,moved]}];
  const book=createProposalBook();
  const entry=book.addDomain(data,{kind:'state_change',ref:'R:0',category:'situational',stateIds:['m'],fields:{subjectRef:'R:1'},reason:'核对归属'});
  const groups=stateCorrections(data,[entry]);
  assert.deepEqual(groups.map(group=>group.edits.situational.map(item=>item.text)),[['等待审批'],['期待交接']]);
  assert.equal(groups[1].edits.situational[0].towardEntityId,'2');
  assert.equal(groups[1].edits.situational[0].itemId,null);
  data.currentState[0].situational=[kept];
  data.currentState.push({subjectEntityId:'1',situational:[{...moved,id:'new'}]});
  for (const group of groups) assert.ok(verifyStateGroup(data,group.entityId,group.expected));
});

test('千语以本档唯一标记和当前候选核对旧摘要，兼容直接消息和宿主单条包装', async () => {
  const { floorEvidence } = await import('../src/v3/qianyu/evidence.js');
  const { MESSAGE_FLOOR_ANCHOR_KEY } = await import('../src/v3/message-floor-anchor.js');
  const { MESSAGE_MEMORY_EXCLUSION_KEY } = await import('../src/v3/memory-exclusion.js');
  const snapshot = fixture().data, row = snapshot.rows[0];
  const floorId = row.floorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const chatId = snapshot.identity.chatId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const anchor = { schemaVersion: 1, chatId, floorId };
  const message = { is_user: false, mes: '改后的正文。', extra: { [MESSAGE_FLOOR_ANCHOR_KEY]: anchor } };
  const read = (chat, data = snapshot) => floorEvidence(data, { chat }, 'read_floor', { messageIndexes: [0], refs: [row.ref] });
  snapshot.hostLocators = new Map([[floorId, { swipeId: null, selectedSwipeIndex: null }]]);
  const wrapped = { ...message, swipes: [message.mes], swipe_id: 0 };
  for (const item of [message, wrapped, { ...wrapped, swipes: [row.raw[0].text] }]) {
    const [stored, current] = read([item]);
    assert.deepEqual(stored, current);
    assert.equal(current.ref, row.ref);
    assert.equal(current.editable, true);
    assert.equal(current.raw.at(-1).text, item.swipes?.[0] ?? item.mes);
  }
  const foreign = { ...message, extra: { [MESSAGE_FLOOR_ANCHOR_KEY]: { ...anchor, chatId: floorId } } };
  const other = { ...message, extra: { [MESSAGE_FLOOR_ANCHOR_KEY]: { ...anchor, floorId: chatId } } };
  for (const chat of [[{ ...message, extra: {} }], [foreign], [other], [message, message],
    [{ ...wrapped, swipe_info: [other] }], [{ ...wrapped, swipes: ['候选一', '候选二'], swipe_id: 1 }]]) {
    const [stored, current] = read(chat);
    assert.equal(stored.status, 'sourceUnavailable');
    assert.equal(stored.editable, false);
    assert.equal(current.ref, null);
    assert.equal(current.summary, null);
  }
  for (const flags of [{ sourceUnavailable: true }, { frozen: true }]) {
    const [stored, current] = read([message], { ...snapshot, rows: [{ ...row, ...flags, editable: false }] });
    assert.equal(stored.editable, false);
    assert.equal(current.ref, null);
  }
  for (const result of read([{ ...message, extra: { ...message.extra, [MESSAGE_MEMORY_EXCLUSION_KEY]: true } }])) {
    assert.equal(result.status, 'excluded');
    assert.deepEqual(result.raw, []);
    assert.equal(result.summary, null);
  }
});
