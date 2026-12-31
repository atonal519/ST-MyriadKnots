import { timeRecallProjection } from '../src/v3/time-recall-projection.js';
import * as timeBodyDomain from '../src/v3/time-body.js';
import { createProjectionCheck } from '../src/v3/recall-time-check.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { scanAssistantCandidates, createFloorRecord } from '../src/v3/foundation-domain.js';
import { readTimeBody, readRecentBodyStoryTimes, planTimeBody, timeBodyStart, resolveTimeStart, clockContentFingerprint } from '../src/v3/time-body.js';
import { compileQianshiDelta, projectQianshiRecall, qianshiFrozenRecallWitness } from '../src/v3/qianshi-domain.js';
import { createExtractorEnvelope, normalizeExtractorResponse } from '../src/v3/extractor.js';
import { createTimeRuntime, createTimeStore, prepareTimeRequest } from '../src/v3/time-runtime.js';
import { compileTimeResponse, compileTimeEdit, compileTimeEdits, replayTimeBatches, sanitizeTimeBatchForDeletion, sanitizeTimeHeadForDeletion, timeBodyReads, timeItemFailures, projectTime, formatStoryTime, timeFingerprint, validTimeProjection, normalizeTimeKeywords, serializeTimeRequest, estimateTimeRequestTokens, TIME_INPUT_TOKENS, TIME_SYSTEM_PROMPT, TIME_CURRENT_REVIEW_PROMPT } from '../src/v3/time-engine.js';
import { estimateRecallTokens, selectRecall, buildRecallQueryContext } from '../src/v3/recall-selector.js';
import { projectInlineRecallReceipt } from '../src/ui/inline-projection.js';
import { createV3FoundationView } from '../src/ui/v3-foundation-view.js';
import { MIGRATION_ALIAS_KEY } from '../src/v3/migration-prefix.js';
import { createTauriBackendFetch } from '../src/tauri-backend.js';
import { createBackendClient } from '../src/backend-client.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { createTuiqiaoActivity, readStudioRewriteBlocker, studioInputBoundary } from '../src/v3/studio-rewrite-blocker.js';
const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', PERSON = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
class UiNode {
  constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.textContent = ''; this.className = ''; this.disabled = false; this.value = ''; this.open = false; this.attributes = {}; }
  append(...nodes) { for (const node of nodes) { this.children.push(node); if (node instanceof UiNode) node.parentNode = this; } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  click() { return this.listeners.click?.({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} }); }
  fire(name, event = {}) { return this.listeners[name]?.({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {}, ...event }); }
  contains(target) { return target === this || uiFlatten(this).includes(target); }
  querySelector(selector) { return uiFlatten(this).find(node => selector.startsWith('.') ? node.className.split(' ').includes(selector.slice(1)) : selector.startsWith('[data-') && node.attributes[selector.slice(1, selector.indexOf('='))] === selector.match(/"([^"]+)"/)?.[1]) ?? null; }
  closest(selector) { for (let node = this; node; node = node.parentNode) if (selector.startsWith('.') && node.className.split(' ').includes(selector.slice(1))) return node; return null; }
  getBoundingClientRect() { return { top: 20, bottom: 120, height: 100 }; }
  get classList() { return { add: value => { if (!this.className.split(' ').includes(value)) this.className += `${this.className ? ' ' : ''}${value}`; }, remove: value => { this.className = this.className.split(' ').filter(item => item && item !== value).join(' '); } }; }
}
const uiFlatten = node => [node, ...(node.children ?? []).flatMap(uiFlatten)];
function uiDocument() {
  const clicks = new Set();
  return { activeElement: null, createElement: tag => new UiNode(tag), addEventListener(name, handler) { if (name === 'click') clicks.add(handler); }, removeEventListener(name, handler) { if (name === 'click') clicks.delete(handler); } };
}
function backend() {
  const records = new Map(); let permanentDelete=true,removeHook=null;
  return { records, client: { async health(){return {ok:true,api:{current:1,supported:[1]},capabilities:{records:true,optimisticRevision:true,permanentDelete}};},
    async get(c,id) { const result=records.get(`${c}/${id}`); if (!result) throw Object.assign(new Error('missing'),{status:404}); return structuredClone(result); },
    async put(c,id,data,revision,{signal}={}) { if(signal?.aborted) throw new DOMException('abort','AbortError'); const key=`${c}/${id}`, old=records.get(key); assert.equal(old?.revision??0,revision); const result={data:structuredClone(data),revision:revision+1}; records.set(key,result); return structuredClone(result); },
    async removePermanent(c,id,revision,{signal}={}){if(signal?.aborted)throw new DOMException('abort','AbortError');await removeHook?.(id,revision);const key=`${c}/${id}`,old=records.get(key);if(!old)throw Object.assign(new Error('missing'),{status:404});if(old.revision!==revision)throw Object.assign(new Error('conflict'),{status:409});records.delete(key);return {ok:true};}},
    setPermanentDelete(value){permanentDelete=value;},setRemoveHook(value){removeHook=value;} };
}
const raw = (i, body='陌生人阿岚的手腕擦伤仍疼痛。') => `<!-- QQJ-start | date=2026-05-${String(i+1).padStart(2,'0')} | weekday=周一 | time=08:00 -->${body}<!-- QQJ-end | date=2026-05-${String(i+1).padStart(2,'0')} | weekday=周一 | time=09:00 -->`;
async function harness({ count=2, unstable=false, generate=()=>({changes:[]}), sanitizer={}, tags='', annualSettingsProvider=()=>({ready:false}), memoryStateProvider=null, memoryActivityStateProvider=null, waitForCurrentSummary, storyCalendarProvider, getNonQianshiSourceKey }={}) {
  let chatId=CHAT,on=true,calls=0,busy=true,cse=false,sync='idle', counter=0;
  const chat=[]; for(let i=0;i<count;i++) { chat.push({is_user:false,mes:raw(i)}); if(!unstable||i<count-1) chat.push({is_user:true,mes:'继续'}); }
  let source={status:'ready',root:{chatId:CHAT,narrativeGeneration:'gen',headCheckpointId:'head'},rootRevision:1,floors:[],floorMemories:[],stateDeltas:[],entities:[],capabilities:{}};
  async function seal() { const candidates=await scanAssistantCandidates(chat,{sanitizerOptions:sanitizer,chatId:CHAT}); source.floors=candidates.filter(candidate=>candidate.stabilityProof).map((candidate,i)=>createFloorRecord({candidate,id:`floor-${i+1}`,chatId:CHAT,narrativeGeneration:'gen'})); }
  await seal(); const back=backend(),store=createTimeStore(back),hostAdapter={snapshot:()=>({chat,chatId:'host',context:{chatMetadata:{qianqianjie:{chatId}}}})};
  const options={store,hostAdapter,storyCalendarProvider,newUuid:()=>`test-${++counter}`,foundationStore:{readRoot:async()=>({data:source.root})},session:{identity:()=>({chatId,hostChatId:'host'})},
    getReachable:()=>source,getNonQianshiSourceKey,waitForCurrentSummary,getMemoryState:()=>memoryStateProvider ? memoryStateProvider() : ({memoryWorkBusy:busy,activeCse:cse?{}:null,memorySyncStatus:sync}),sanitizerOptions:()=>sanitizer,storyClockReferenceTags:()=>tags,isEnabled:()=>on,annualSettingsProvider,logger:{warn(){}},
    generateTimeTask:async task=>{calls++;assert.equal(task.transportBudget.remaining,1);assert.equal(task.transportRetries,0);assert.ok(estimateRecallTokens(task.systemPrompt+task.taskMessages[0].content)<=TIME_INPUT_TOKENS);return generate(JSON.parse(task.taskMessages[0].content),calls,task);}};
  if (memoryActivityStateProvider) options.getMemoryActivityState = memoryActivityStateProvider;
  let runtime=createTimeRuntime(options);
  return {get source(){return source;},setSource:value=>{source=value;},chat,store,back,seal,hostAdapter,foundationStore:options.foundationStore,get runtime(){return runtime;},reload(){runtime=createTimeRuntime(options);return runtime;},calls:()=>calls,setChat:value=>chatId=value,setEnabled:value=>on=value,setSync:value=>sync=value,body:()=>readTimeBody(source,hostAdapter.snapshot(),{sanitizerOptions:sanitizer,storyClockReferenceTags:tags})};
}

function mockTimeHost(t) {
  const host=Object.getOwnPropertyDescriptor(globalThis,'__TAURITAVERN__');
  globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
  t.after(()=>{if(host)Object.defineProperty(globalThis,'__TAURITAVERN__',host);else delete globalThis.__TAURITAVERN__});
}
async function priorTimeTurn(options={}) {
  const h=await harness({count:1,unstable:true,...options});
  await h.runtime.runBatch();
  assert.equal(h.calls(),0);
  h.chat.push({is_user:true,mes:'继续'},{is_user:false,mes:raw(1,'新楼尚未稳定')});
  await h.seal();
  assert.equal(h.source.floors.length,1);
  return h;
}

function timeRewriteProbe(h, overrides={}) {
  const {chat}=h;
  return readStudioRewriteBlocker({chat,messageId:2,message:chat[2]},{
    currentHost:h.hostAdapter.snapshot(), timeRuntime:h.runtime, tuiqiao:true,
    memoryRuntime:{getStudioRewriteWaits:()=>[]}, otherActivity:()=>false,
    compactClient:{hasStudioBlockingActivity:()=>false}, ...overrides,
  });
}

test('TT 新楼可在上一楼时间请求、保存、回读与失败收尾期间改写，其他任务和页面仍受保护',async t=>{
  mockTimeHost(t);
  let budget;
  const h=await priorTimeTurn({generate:(_payload,_n,task)=>{ budget=task.transportBudget; check('request'); return {changes:[]}; }});
  const {get,put}=h.back.client, phases=[];
  const old=h.chat[0].mes;
  let lost=false, attempt=0;
  function check(phase) {
    const target=h.chat[2], host=h.hostAdapter.snapshot();
    const allowed=timeRewriteProbe(h);
    const denials=[
      timeRewriteProbe(h,{tuiqiao:false}),
      timeRewriteProbe(h,{otherActivity:()=> 'recall'}),
      timeRewriteProbe(h,{memoryRuntime:{getStudioRewriteWaits:()=>null}}),
      timeRewriteProbe(h,{compactClient:{hasStudioBlockingActivity:()=>true}}),
      timeRewriteProbe(h,{currentHost:{...host,chatId:'another'}}),
    ];
    target.swipe_id=1; denials.push(timeRewriteProbe(h)); delete target.swipe_id;
    target.swipes=[target.mes,'other'];denials.push(timeRewriteProbe(h));delete target.swipes;
    target.extra={qianqianjie_floor:'already-bound'};denials.push(timeRewriteProbe(h));delete target.extra;
    h.chat.push({is_user:true,mes:'再下一条'});denials.push(timeRewriteProbe(h));h.chat.pop();
    h.chat[2]={...target};denials.push(timeRewriteProbe(h));h.chat[2]=target;
    const user=h.chat[1];h.chat[1]={...user};denials.push(timeRewriteProbe(h));h.chat[1]=user;
    h.chat[0].mes='旧楼已编辑';denials.push(timeRewriteProbe(h));h.chat[0].mes=old;
    h.chat[0].swipes=['旧楼页内容已切换'];denials.push(timeRewriteProbe(h));delete h.chat[0].swipes;
    user.swipe_id=1;denials.push(timeRewriteProbe(h));delete user.swipe_id;
    const proof=h.source.floors[0].stability.proof;
    h.source.floors[0]={...h.source.floors[0],stability:{...h.source.floors[0].stability,proof:{...proof,fingerprint:'changed'}}};
    denials.push(timeRewriteProbe(h));
    h.source.floors[0].stability.proof=proof;
    const previous=h.source.root.narrativeGeneration;
    h.source.root.narrativeGeneration='other';denials.push(timeRewriteProbe(h));h.source.root.narrativeGeneration=previous;
    const own=phase==='request'?timeRewriteProbe(h,{compactClient:{hasStudioBlockingActivity:budgets=>!budgets.has(budget)}}):'';
    phases.push({phase,allowed,denials:denials.every(Boolean),own});
  }
  h.back.client.put=async(c,id,data,...args)=>{
    if(id.startsWith('v3-time-batch-')){
      attempt++;
      check('saving');
      lost=true;
      throw Object.assign(new Error('mock'),{code:'BACKEND_TIMEOUT',ttWriteSubmitted:true});
    }
    if(data.lastRun?.status==='failed') check('persist-failure');
    return put(c,id,data,...args);
  };
  h.back.client.get=async(c,id,...args)=>{
    if(lost)check(id.startsWith('v3-time-batch-')?'confirm':'directory');
    return get(c,id,...args);
  };
  await h.runtime.runBatch();
  assert.deepEqual(phases.map(x=>x.phase),['request','saving','confirm','directory','persist-failure']);
  for(const row of phases){
    assert.equal(row.allowed,'',row.phase+' only touches old floors');
    assert.equal(row.own,'',row.phase+' allows its own transport');
    assert.ok(row.denials,row.phase+' must retain safety checks');
  }
  assert.equal(h.calls(),1);assert.equal(attempt,1);
  assert.equal(h.runtime.getState().last.status,'failed');
  assert.equal(h.runtime.getState().last.persisted,true);
  assert.equal(h.runtime.hasStudioBlockingActivity(),false);
});

test('TT 未确认插入只核对最新目录，保留旧批次并拒绝覆盖其他轮次的结果',async t=>{
  mockTimeHost(t);
  for(const mutation of ['same','newer','different-head','different-generation','missing']){
    const h=await harness({count:2});
    const source=await h.body(),[first]=planTimeBody(source,[],{history:true}).groups.flat();
    const batch=await compileTimeResponse({changes:[]},await prepareTimeRequest(source,[],{fragments:[first]}),[]);
    const {get,put}=h.back.client;
    let lost=false, heads=0,checks=0,history=0,errors=0;
    h.back.client.put=async(c,id,data,...args)=>{
      if(id.startsWith('v3-time-batch-')&&id!==batch.id){
        lost=true;
        const key=c+'/v3-time-head',head=h.back.records.get(key);
        if(mutation==='newer'){head.revision++;head.data.lastRun={status:'completed'};}
        if(mutation==='different-head')head.data.lastRun={status:'completed'};
        if(mutation==='different-generation')head.generationId='changed';
        if(mutation==='missing')h.back.records.delete(key);
        throw Object.assign(new Error('mock'),{code:'BACKEND_TIMEOUT',ttWriteSubmitted:true});
      }
      if(lost)errors++;
      const saved=await put(c,id,data,...args);
      h.back.records.get(c+'/'+id).generationId='g1';
      return {...saved,generationId:'g1'};
    };
    h.back.client.get=async(c,id,...args)=>{
      if(lost){if(id===batch.id)history++;else if(id==='v3-time-head')heads++;else checks++;}
      return get(c,id,...args);
    };
    await h.store.putBatch(CHAT,batch);
    await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:[batch.id],bodyStart:{floorId:'floor-1'}},0);
    await h.runtime.runBatch();
    assert.equal(h.calls(),1);assert.equal(h.runtime.getState().last.status,'failed');
    assert.deepEqual([heads,checks,history,errors],[1,1,0,mutation==='same'?1:0],mutation);
    assert.equal(h.runtime.getState().last.persisted,mutation==='same');
    if(mutation==='same'){
      const saved=await h.store.read(CHAT);
      assert.equal(history,0,'unchanged confirmed history also stays warm for the next consumer');
      assert.deepEqual(saved.head.batchIds,[batch.id]);assert.equal(saved.head.lastRun.status,'failed');
      assert.equal(saved.batches.length,1);
    }
  }
});

test('TT 运行标记尚未写成就遇到其他轮次更新，不回扫历史或给其他轮次写失败',async t=>{
  mockTimeHost(t);
  const h=await harness({count:2});
  const source=await h.body(),[first]=planTimeBody(source,[],{history:true}).groups.flat();
  const batch=await compileTimeResponse({changes:[]},await prepareTimeRequest(source,[],{fragments:[first]}),[]);
  await h.store.putBatch(CHAT,batch);
  await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:[batch.id],bodyStart:{floorId:'floor-1'}},0);
  const {get,put}=h.back.client;
  let conflict=false,history=0,writes=0;
  h.back.client.put=async(c,id,data,...args)=>{
    if(data.lastRun?.status==='running'){
      conflict=true;
      const newer=h.back.records.get(c+'/'+id);
      newer.revision++;newer.data.lastRun={status:'completed'};
      throw Object.assign(new Error('conflict'),{status:409,ttWriteSubmitted:false});
    }
    if(conflict)writes++;
    return put(c,id,data,...args);
  };
  h.back.client.get=async(c,id,...args)=>{
    if(conflict&&id===batch.id)history++;
    return get(c,id,...args);
  };
  await h.runtime.runBatch();
  assert.equal(conflict,true);
  assert.deepEqual([h.calls(),history,writes],[0,0,0]);
  assert.equal(h.runtime.getState().last.persisted,false);
  assert.equal((await h.store.read(CHAT)).head.lastRun.status,'completed');
});

test('TT 旧楼时间任务收到模拟推敲探测，改写新楼后仍核验并保存上一楼，改写内容随后可正常入批', {timeout:6000},async t=>{
  mockTimeHost(t);
  const entered=Promise.withResolvers(), reply=Promise.withResolvers(), job=Promise.withResolvers();
  const compactClient=createCompactApiClient({fetchImpl:async()=>{entered.resolve();return reply.promise}});
  const h=await priorTimeTurn({generate:async (payload,n,{transportBudget,signal})=>{
    if(n===1)await compactClient.generateTask({config:{url:'https://fixture.invalid',key:'test',model:'test',timeoutSec:5,stream:false},
      taskMessages:[{role:'user',content:'synthetic'}],transportBudget,signal});
    return bodyModel(payload);
  }});
  const ticket={done:job.promise,roundId:1};
  const root={__TAURITAVERN__:globalThis.__TAURITAVERN__,[Symbol.for('st.tuiqiao.job-state.v1')]:{
    apiVersion:1,probe:({chatId,messageIndex,swipeId})=>chatId==='host'&&messageIndex===2&&swipeId===0?ticket:null}};
  const tracker=createTuiqiaoActivity(h.hostAdapter.snapshot,root);
  const running=h.runtime.runBatch();
  try{
    await entered.promise;
    const target={chat:h.chat,messageId:2,message:h.chat[2]};
    assert.equal(tracker.probe(target),true);
    assert.equal(timeRewriteProbe(h,{compactClient,tuiqiao:tracker.probe(target)}),'');
    assert.ok(timeRewriteProbe(h,{compactClient,tuiqiao:false}));
    h.chat[2].mes=raw(1,'推敲确认后的新内容');
    assert.equal(timeRewriteProbe(h,{compactClient}),'');
  }finally{
    reply.resolve(Response.json({choices:[{message:{content:'{"changes":[]}'}}]}));
    job.resolve('saved');await running;
  }
  const first=await h.store.read(CHAT);
  assert.equal(first.head.lastRun.status,'completed');
  assert.equal(first.batches.length,1);
  assert.equal(first.batches[0].changes.length,1);
  assert.deepEqual(first.batches[0].bodyReads.map(r=>r.floorId),['floor-1']);
  await h.runtime.runBatch();assert.equal(h.calls(),1);
  h.chat.push({is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();
  const saved=await h.store.read(CHAT);
  assert.equal(h.calls(),2);
  assert.deepEqual(saved.batches.flatMap(row=>row.bodyReads.map(r=>r.floorId)),['floor-1','floor-2']);
  assert.equal(saved.batches[1].bodyReads[0].canonicalFingerprint,(await h.body()).bodyFloors[1].canonicalFingerprint);
});

test('TT 新楼写回只给已证实的上一楼任务，排队中新到的楼可写，收尾后不保留许可',async t=>{
  mockTimeHost(t);
  const h=await priorTimeTurn();
  const draft=h.chat.pop(), ready=Promise.withResolvers(),resume=Promise.withResolvers();
  const {get}=h.back.client;
  h.back.client.get=async(...args)=>{ready.resolve();await resume.promise;return get(...args)};
  const task=h.runtime.runBatch();
  try{
    await ready.promise;h.chat.push(draft);
    assert.equal(timeRewriteProbe(h),'');
    assert.ok(timeRewriteProbe(h,{tuiqiao:false}));
    draft.mes=raw(1,'新楼改写不改旧楼');
  }finally{resume.resolve();await task}
  assert.equal(h.calls(),1);
  assert.equal(h.runtime.hasStudioBlockingActivity(),false);
  assert.equal(h.runtime.getStudioRewriteWindow({chat:h.chat,messageId:2,message:draft},h.hostAdapter.snapshot()),null);
  assert.equal((await h.store.read(CHAT)).head.lastRun.status,'empty');
});

test('TT 旧楼时间目录排队前新楼已存在，仅本档已核实的旧起点允许改写，失效后撤销',async t=>{
  mockTimeHost(t);
  for(const mode of ['old','invalidated','switch','missing','replaced']){
    const h=await priorTimeTurn();
    const {get,put}=h.back.client;
    if(mode==='invalidated')h.store.invalidate(CHAT);
    const checks=[],writes=[];
    h.back.client.get=async(c,id,...args)=>{
      if(id==='v3-time-head' && !checks.length){
        checks.push(Boolean(timeRewriteProbe(h)));
        if(mode==='switch'){
          h.store.invalidate(CHAT);
          checks.push(Boolean(timeRewriteProbe(h)));
        }
        if(mode==='missing' || mode==='replaced'){
          h.chat[2].mes=raw(2,'目录返回前完成的改写');
          h.back.records.delete(c+'/'+id);
          if(mode==='replaced'){
            const start=timeBodyStart(await h.body());
            await put(c,id,{schemaVersion:1,chatId:CHAT,batchIds:[],bodyStart:start},0);
          }
        }
      }
      return get(c,id,...args);
    };
    h.back.client.put=async(c,id,data,...args)=>{
      writes.push(Boolean(timeRewriteProbe(h)));
      return put(c,id,data,...args);
    };
    await h.runtime.runBatch();
    assert.deepEqual(checks,mode==='switch'?[false,true]:[mode==='invalidated'],mode);
    if(mode==='missing' || mode==='replaced'){
      assert.equal(h.calls(),0);
      assert.ok(writes.every(Boolean));
      const saved=await h.store.read(CHAT);
      assert.deepEqual(saved.head.bodyStart,timeBodyStart(await h.body()));
    }else assert.equal(h.calls(),1);
  }
});

test('TT 时间任务保护手动整理、首次未绑定、错误身份、已稳定楼和非 TT 宿主', async t=>{
  for(const mode of ['manual','initial','wrong-host','same-floor','st']){
    await t.test(mode,async t=>{
      if(mode!=='st')mockTimeHost(t);
      const probes=[];
      const h=await priorTimeTurn({generate:()=>{
        const target=mode==='same-floor'?0:2;
        const host=h.hostAdapter.snapshot();
        probes.push(readStudioRewriteBlocker({chat:h.chat,messageId:target,message:h.chat[target]},{
          currentHost:mode==='wrong-host'?{...host,context:{chatMetadata:{qianqianjie:{chatId:'different'}}}}:host,
          memoryRuntime:{getStudioRewriteWaits:()=>[]},compactClient:{hasStudioBlockingActivity:()=>false},
          timeRuntime:h.runtime,tuiqiao:true,otherActivity:()=>false,
        }));
        return {changes:[]};
      }});
      if(mode==='initial'){
        const empty=await harness({count:1,unstable:true}),{get,put}=empty.back.client;
        empty.chat.unshift({is_user:false,mes:raw(0)},{is_user:true,mes:'确认'});
        await empty.seal();
        empty.back.client.get=async(...args)=>{probes.push(timeRewriteProbe(empty));return get(...args)};
        empty.back.client.put=async(...args)=>{probes.push(timeRewriteProbe(empty));return put(...args)};
        await empty.runtime.runBatch();
      }else if(mode==='manual')await h.runtime.organize(await h.runtime.prepareHistoryPlan());
      else await h.runtime.runBatch();
      assert.ok(probes.length>0);assert.ok(probes.every(Boolean),mode);
    });
  }
});

test('TT 时间保存迟到确认不会漏记、重复生成或承认已经变化的旧正文',async t=>{
  mockTimeHost(t);
  for(const changeOld of [false,true]){
    const h=await priorTimeTurn({generate:payload=>bodyModel(payload)});
    const {get,put}=h.back.client;
    let writes=0, confirms=0, id;
    h.back.client.put=async(c,key,data,...args)=>{
      const saved=await put(c,key,data,...args);
      if(key.startsWith('v3-time-batch-')){
        writes++;id=key;
        throw Object.assign(new Error('mock'),{code:'BACKEND_TIMEOUT',ttWriteSubmitted:true});
      }
      return saved;
    };
    const permissions=[];
    h.back.client.get=async(c,key,...args)=>{
      if(key===id){
        confirms++;permissions.push(timeRewriteProbe(h));
        h.chat[changeOld?0:2].mes=raw(1,'正文更新');
        if(changeOld)permissions.push(timeRewriteProbe(h));
      }
      return get(c,key,...args);
    };
    await h.runtime.runBatch();
    assert.deepEqual(permissions.map(Boolean),changeOld?[false,true]:[false]);
    assert.equal(h.calls(),1);assert.equal(writes,1);assert.equal(confirms,1);
    const snap=await h.store.read(CHAT);
    assert.equal(snap.head.lastRun.status,changeOld?'failed':'completed');
    assert.equal(snap.batches.length,changeOld?0:1);
    if(!changeOld){
      assert.equal(snap.batches[0].changes.length,1);
      h.reload();await h.runtime.runBatch();assert.equal(h.calls(),1);
    }
  }
});

test('千结全部替换近期事项的名称和描述，冷读可见，旧确认不得覆盖新编辑', async () => {
  const h = await harness({ generate: bodyModel });
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());
  const calls = h.calls();
  const snapshot = await h.runtime.readReplacementItems(h.source);
  const [item] = snapshot.items;
  const edits = [{ itemId: item.id, observationKey: item.observationKey, fields: { label: '右手擦伤', observation: '右手擦伤仍疼痛' } }];
  await h.runtime.replaceItems(edits, snapshot);
  await assert.rejects(h.runtime.replaceItems(edits, snapshot), /近期事项已变化/u);
  h.reload(); await h.runtime.refreshStatus();
  const [saved] = h.runtime.getState().trackedItems;
  assert.equal(saved.label, '右手擦伤'); assert.equal(saved.observation, '右手擦伤仍疼痛');
  assert.equal(h.calls(), calls);
});

test('Studio can overlap an earlier summary while time waits, then waits for time preparation', { timeout: 5000 }, async () => {
  const summaryWait = Promise.withResolvers(), finishSummaryWait = Promise.withResolvers();
  const networkEntered = Promise.withResolvers(), networkReply = Promise.withResolvers();
  const timeReadEntered = Promise.withResolvers(), finishTimeRead = Promise.withResolvers();
  const h = await harness({
    count: 1,
    memoryActivityStateProvider: () => ({ activeExtraction: { floorId: 'floor-1' } }),
    waitForCurrentSummary: floorId => { summaryWait.resolve(floorId); return finishSummaryWait.promise; },
  });
  const draft = { is_user: false, mes: 'Studio target draft' };
  h.chat.push(draft);
  const get = h.back.client.get;
  let holdTimeRead = true;
  h.back.client.get = async (...args) => {
    if (holdTimeRead) {
      holdTimeRead = false;
      timeReadEntered.resolve();
      await finishTimeRead.promise;
    }
    return get(...args);
  };
  const budget = { remaining: 3, used: 0 };
  const compactClient = createCompactApiClient({ fetchImpl: async () => {
    networkEntered.resolve();
    return networkReply.promise;
  } });
  const oldFloor = { hostLocator: { messageIndex: 0 }, stability: { status: 'stable', stabilizedBy: 'nextUser', proof: { messageIndex: 1 } } };
  const earlierFloor = { chat: h.chat, hostChatId: 'host', chatId: CHAT, through: studioInputBoundary([oldFloor]), budget };
  let waits = [earlierFloor];
  const blocker = (target = { chat: h.chat, messageId: 2, message: draft }) => readStudioRewriteBlocker(target, {
    currentHost: h.hostAdapter.snapshot(), compactClient,
    memoryRuntime: { getStudioRewriteWaits: () => waits },
    otherActivity: extra => {
      const pending = h.runtime.getStudioRewriteWaits();
      if (!pending) return 'time';
      extra.push(...pending);
    },
  });

  const running = h.runtime.runBatch();
  const summaryController = new AbortController();
  let request;
  try {
    assert.equal(await summaryWait.promise, 'floor-1');
    assert.equal(h.runtime.getActivityState().busy, true);
    assert.deepEqual(h.runtime.getStudioRewriteWaits(), []);
    request = compactClient.generateTask({
      config: { url: 'https://fixture.invalid', key: 'test', model: 'test', timeoutSec: 5, stream: false },
      taskMessages: [{ role: 'user', content: 'Earlier floor' }], transportBudget: budget, signal: summaryController.signal,
    });
    assert.notEqual(blocker(), '', 'a request in preparation is not a confirmed network wait');
    await networkEntered.promise;
    assert.equal(compactClient.isWaitingForReply(budget), true);
    assert.equal(blocker(), '', 'an earlier same-chat network wait can overlap this Studio target');
    const targetWitness = { ...oldFloor, stability: { status: 'stable', stabilizedBy: 'nextAssistant', proof: { messageIndex: 2 } } };
    waits = [{ ...earlierFloor, through: studioInputBoundary([targetWitness]) }];
    assert.notEqual(blocker(), '', 'an early stabilization witness can depend on the Studio target');
    const noWitness = { ...targetWitness, stability: { status: 'stable', stabilizedBy: 'nextAssistant' } };
    waits = [{ ...earlierFloor, through: studioInputBoundary([noWitness]) }];
    assert.notEqual(blocker(), '', 'an unproven floor boundary still blocks');
    waits = [{ ...earlierFloor, hostChatId: 'other-host' }];
    assert.notEqual(blocker(), '', 'the same chat array can belong to a different host chat');
    waits = null;
    assert.notEqual(blocker(), '', 'unknown memory activity still blocks');
    waits = [earlierFloor];

    finishSummaryWait.resolve(true);
    await timeReadEntered.promise;
    assert.equal(h.runtime.getActivityState().busy, true);
    assert.equal(h.runtime.getStudioRewriteWaits(), null);
    assert.notEqual(blocker(), '', 'preparation for a potentially writing time batch owns the window');
    networkReply.resolve(Response.json({ choices: [{ message: { content: '{"summary":"Earlier floor"}' } }] }));
    await request;
  } finally {
    finishSummaryWait.resolve(false);
    finishTimeRead.resolve();
    summaryController.abort();
    await Promise.allSettled([running, request]);
  }
});

const reviewModel = (request,patch={}) => ({changes:request.trackedItems.map(item=>({itemId:item.id,progression:'截至当前可能仍有轻微不适，未确认恢复。',assessmentReason:'',...patch}))});
const bodyModel = (request,patch={}) => request.currentReview ? reviewModel(request,patch) : ({changes:[{itemId:null,subjectEntityId:null,subjectName:'阿岚',type:'body',label:'手腕擦伤',observation:'手腕擦伤仍疼痛',occurrenceTime:'昨天',dueTime:'',periodDays:null,status:'active',stateRefs:[],progression:'疼痛可能逐渐减轻，仍待新观察确认',sourceKeys:[request.observations[0].sourceKey],...patch}]});

test('时间人物目录归并明确redirect，保同名不同人和人工别名', async () => {
  const h=await harness({count:1}), old='cccccccc-cccc-4ccc-8ccc-cccccccccccc', other='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  h.source.entities=[
    {id:PERSON,entityType:'person',displayName:'阿岚',aliases:[],status:'established',recordStatus:'active'},
    {id:old,entityType:'person',displayName:'阿岚',aliases:[],status:'merged',mergedIntoEntityId:PERSON,recordStatus:'active'},
    {id:other,entityType:'person',displayName:'阿岚',aliases:[],status:'established',recordStatus:'active'},
  ];
  h.source.identityProjection={manualAliasesByEntityId:{[PERSON]:['岚同学']}};
  const source=await h.body(),fragments=planTimeBody(source,[],{history:true}).groups.flat();
  const prepared=await prepareTimeRequest(source,[],{fragments});
  assert.deepEqual(prepared.request.people.map(p=>p.entityId),[PERSON,other]);
  assert.deepEqual(prepared.request.people[0].aliases,['岚同学']);
  h.source.identityProjection={manualAliasesByEntityId:{[PERSON]:['岚老师']}};
  const renamed=await prepareTimeRequest(await h.body(),[],{fragments});
  assert.notEqual(renamed.signature,prepared.signature,'人物目录变化应改变请求签名，不能沿用旧失败或评估资格');
  assert.deepEqual(renamed.sourceKeys,prepared.sourceKeys,'正文来源见证不随身份目录修改');
  await assert.rejects(compileTimeResponse(bodyModel(prepared.request),prepared),error=>error.itemErrors?.some(x=>x.reason==='时间事项人物归属不明确。'));
  const exact=await compileTimeResponse(bodyModel(prepared.request,{subjectEntityId:old}),prepared);
  const directChange = bodyModel(prepared.request, { subjectEntityId: old }).changes[0];
  const { sourceKeys, subjectEntityId, ...rest } = directChange;
  const wrapped = { result: { changes: [{ ...rest, source_keys: sourceKeys, subject_entity_id: subjectEntityId }] } };
  const aliasBatch = await compileTimeResponse({ responseText: JSON.stringify(wrapped) }, prepared);
  assert.deepEqual(aliasBatch.changes, exact.changes);
  wrapped.result.changes[0].sourceKeys = [];
  await assert.rejects(compileTimeResponse({ responseText: JSON.stringify(wrapped) }, prepared), error =>
    error.itemErrors?.some(item => /冲突/u.test(item.reason)));

  assert.equal(exact.changes[0].subjectEntityId,PERSON,'明确旧ID可解析到同一现人物，不能因同名另一人而失效');
});

test('时间旧人物ID事项沿同一item继续更新，删除人物不再进入新候选', async () => {
  const h=await harness({count:1}), old='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  h.source.entities=[{id:old,entityType:'person',displayName:'阿岚',aliases:[],status:'established',recordStatus:'active'}];
  let source=await h.body(),fragments=planTimeBody(source,[],{history:true}).groups.flat();
  let prepared=await prepareTimeRequest(source,[],{fragments});
  const batch=await compileTimeResponse(bodyModel(prepared.request,{subjectEntityId:old}),prepared);
  const original=JSON.stringify(batch), item=batch.changes[0];
  h.source.entities=[{...h.source.entities[0],status:'merged',mergedIntoEntityId:PERSON},
    {id:PERSON,entityType:'person',displayName:'阿岚',aliases:[],status:'established',recordStatus:'active'}];
  source=await h.body();prepared=await prepareTimeRequest(source,[batch],{fragments});
  assert.equal(prepared.request.trackedItems[0].subjectEntityId,PERSON);
  const updated=await compileTimeResponse(bodyModel(prepared.request,{itemId:item.id,subjectEntityId:old}),prepared,[batch]);
  assert.equal(updated.changes[0].id,item.id);assert.equal(updated.changes[0].subjectEntityId,PERSON);
  assert.equal(JSON.stringify(batch),original,'旧批次与见证不回写');
  h.source.identityProjection={deletedEntityIds:[PERSON]};source=await h.body();
  prepared=await prepareTimeRequest(source,[batch],{fragments});
  assert.equal(prepared.request.people.length,0);assert.equal(prepared.request.trackedItems.length,0);
});

test('TT后台慢批读期间，千事模型返回后的来源核验仍能读取root并保存本批', { timeout: 5000 }, async () => {
  const slots = new Map(), slowGroups = Array.from({ length: 8 }, () => {
    let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release };
  });
  let slow = false, entered, submitted = 0, blockedRoots = 0, pendingBatch = null;
  const firstGroup = new Promise(resolve => { entered = resolve; });
  const slotKey = options => `${options.table}/${options.key}`;
  const native = {
    async tryGetJson(options) {
      const value = slots.get(slotKey(options));
      const recordId = value?.serialized ? JSON.parse(value.serialized).recordId : '';
      if (slow && recordId.startsWith('background-')) {
        const index = submitted++;
        if (submitted === 8) entered();
        await slowGroups[Math.floor(index / 8)].promise;
      }
      return value ? { found: true, value: structuredClone(value) } : { found: false };
    },
    async setJson(options) { slots.set(slotKey(options), structuredClone(options.value)); },
    async deleteJson(options) { slots.delete(slotKey(options)); },
    async listKeys() { return []; }, async listTables() { return []; },
  };
  const fetchImpl = createTauriBackendFetch({ globalRef: { crypto: globalThis.crypto,
    __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store: native } } } } });
  const client = createBackendClient({ fetchImpl, timeoutMs: 180 });
  const ids = Array.from({ length: 64 }, (_, index) => `background-${index}`);
  await client.health();
  for (const id of ids) await client.put('background-chat', id, { id }, 0);
  const h = await harness({ count: 1, generate: async () => {
    slow = true;
    pendingBatch = client.getMany('background-chat', ids);
    pendingBatch.catch(() => {});
    await firstGroup;
    return { changes: [] };
  } });
  await client.put('validation-chat', 'v3-root', h.source.root, 0);
  h.foundationStore.readRoot = () => {
    const reading = client.get('validation-chat', 'v3-root');
    if (slow) {
      blockedRoots++;
      // Queue the foreground root before allowing the current native group to finish.
      setImmediate(() => slowGroups[Math.floor((submitted - 1) / 8)].release());
    }
    return reading;
  };
  try {
    await h.runtime.organize(await h.runtime.prepareHistoryPlan());
    const saved = await h.store.read(CHAT);
    assert.ok(blockedRoots >= 2, '模型返回后仍执行原有两次来源核验');
    assert.equal(saved.batches.length, 1);
    assert.equal(saved.batches[0].changes.length, 0);
    assert.equal(saved.head.lastRun.status, 'empty');
    assert.equal(h.runtime.getState().last.failure, undefined);
    assert.ok(submitted < 64, '千事提交不必等待整份后台批读');
  } finally {
    slowGroups.forEach(group => group.release());
    await Promise.allSettled([pendingBatch]);
  }
});

for (const target of ['batch', 'head', 'missing', 'revision']) {
  test('TT 时间事项保存超时核对 ' + target + '，不重复调用也不把其他修订当成成功', async () => {
    const h = await harness({ count:1, generate:() => ({ changes:[] }) });
    const put = h.back.client.put;
    let batchWrites = 0, lost = 0;
    h.back.client.put = async (c,id,data,revision,options) => {
      const isBatch = id.startsWith('v3-time-batch-');
      if (isBatch) batchWrites++;
      if (lost || !(target === 'head' ? data.lastRun?.status === 'empty' : isBatch)) return put(c,id,data,revision,options);
      assert.equal(options.ttTimeStore,true);
      lost++;
      if (target !== 'missing') await put(c,id,data,revision,options);
      if (target === 'revision') h.back.records.get(c + '/' + id).revision++;
      throw Object.assign(new Error('time write timeout'), {name:'TimeoutError',code:'BACKEND_TIMEOUT',ttWriteSubmitted:true});
    };
    const state = await h.runtime.organize(await h.runtime.prepareHistoryPlan());
    const saved = await h.store.read(CHAT);
    const confirmed = target === 'batch' || target === 'head';
    assert.equal(lost,1);
    assert.equal(batchWrites,1);
    assert.equal(h.calls(),1);
    assert.equal(state.last.status,confirmed ? 'empty' : 'failed');
    if (!confirmed) {
      assert.equal(state.last.failure.phase,'saving');
      assert.equal(state.last.failure.code,'BACKEND_TIMEOUT');
    }
    assert.equal(saved.head.batchIds.length,confirmed ? 1 : 0);
    assert.equal(saved.head.lastRun.status,confirmed ? 'empty' : 'failed');
  });
}

test('等待诊断边界下一组来源校验失败不继承上一组saving阶段',async()=>{
  const h=await harness({count:21,generate:()=>({changes:[]})});
  const put=h.back.client.put;let changed=false;
  h.back.client.put=async(...args)=>{const result=await put(...args);const data=args[2];
    if(!changed&&data?.lastRun?.status==='empty'&&data.batchIds?.length===1){changed=true;h.chat[40].mes=raw(20,'真实改变的下一组正文');}
    return result;};
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());
  assert.equal(changed,true);assert.equal(h.runtime.getState().last.failure.phase,'sourceValidation');assert.equal(h.calls(),1);
});

test('等待诊断边界正文与currentReview同轮失败全有窄出口但不改业务失败范围',async()=>{
  const h=await harness({count:21,generate:(request,calls)=>{
    if(calls===1)return {changes:[bodyModel(request).changes[0],bodyModel(request,{sourceKeys:['S99']}).changes[0]]};
    throw Object.assign(new Error('PRIVATE_REVIEW'),{code:request.currentReview?'QQJ_EMPTY':'QQJ_TIMEOUT'});
  }});
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());
  const last=(await h.store.read(CHAT)).head.lastRun;
  assert.equal(last.failedBatchCount,3);assert.equal(last.failedBodyAttempts.length,2);
  assert.equal(last.failureDiagnostics.length,3);assert.equal(last.failureDiagnostics[2].currentReview,true);
  assert.equal(last.failureDiagnostics[2].failure.code,'QQJ_EMPTY');assert.doesNotMatch(JSON.stringify(last.failureDiagnostics),/PRIVATE_REVIEW/u);
});

test('等待诊断时间失败区分请求与编译并沿原保存保留安全码和楼范围',async t=>{
  for(const phase of ['request','compile'])await t.test(phase,async()=>{
    const h=await harness({count:2,generate:()=>{if(phase==='request')throw Object.assign(new Error('PRIVATE_BODY https://secret.invalid'),{code:'QQJ_TIMEOUT',status:504});return {changes:null};}});
    await h.runtime.organize(await h.runtime.prepareHistoryPlan());
    const stored=await h.store.read(CHAT),attempt=stored.head.lastRun.failedBodyAttempts[0];
    assert.equal(attempt.failure.phase,phase);
    assert.equal(attempt.failure.code,phase==='request'?'QQJ_TIMEOUT':'QQJ_TIME_INVALID');
    assert.deepEqual([attempt.fromAssistantSeq,attempt.toAssistantSeq],[1,2]);
    assert.ok(Number.isSafeInteger(attempt.failure.at));
    assert.doesNotMatch(JSON.stringify(attempt.failure),/PRIVATE_BODY|secret.invalid/u);
    assert.equal(h.calls(),1);
  });
});
const rankedItem = (id,{type='deadline',label=id,observation=label,dueTime='',status='active',projection=null}={}) => ({
  id,subjectEntityId:PERSON,subjectName:'阿岚',type,label,status,observation,observationKey:`key-${id}`,
  observationTime:projectTime('2026-05-01'),occurrenceTime:projectTime('2026-05-01'),dueTime:projectTime(dueTime),periodDays:null,sourceRefs:[],stateRefs:[],projection,
});
const rankedSeed = (source,changes,{id='rank-seed',cutoff=source.bodyFloors[0]}={}) => ({schemaVersion:1,chatId:CHAT,id,signature:id,currentTime:cutoff.observationTime,
  cutoffFloorId:cutoff.floorId,cutoffAssistantSeq:cutoff.assistantSeq,sourceKeys:[],dependencies:[],bodyReads:[],changes});

test('正文时间读取跳过排除楼且不让它成为后楼时间参照', async () => {
  const h = await harness({ count: 2 });
  const before = await h.body();
  h.chat[0].extra = { qianqianjie_memory_excluded: true };
  const after = await h.body();
  assert.deepEqual(after.bodyFloors.map(body => body.floorId), ['floor-2']);
  assert.equal(after.bodyFloors.some(body => body.rawContent.includes('2026-05-01')), false);
  assert.notEqual(after.bodySignature, before.bodySignature);
  const recent = await readRecentBodyStoryTimes(h.hostAdapter.snapshot(), { reachable: h.source, limit: 32 });
  assert.equal(recent.some(item => item.floorId === 'floor-1'), false);
});

test('模型明确的今明早晚期限按原观察日与历法保存，保留时段和钟点精度', async () => {
  const calendar = calendarForAxisTest(50);
  const samples = [
    ['2026-05-02 18:00', '今晚', '2026-05-02', null, '2026-05-02 晚上'],
    ['2026-05-02 18:00', '今晚19:30', '2026-05-02', '19:30'],
    ['2026-05-02 18:00', '今晚8:00', '2026-05-02', '20:00'],
    ['2026-12-31 18:00', '明早8:50', '2027-01-01', '08:50'],
    ['2025-02-28 18:00', '明早', '2025-03-01', null],
    ['2024-02-28 18:00', '明早', '2024-03-01', null],
    ['2024-02-28 18:00', '明早', '2024年2月29日', null, null,
      { months: 12, prefix: '', yearTables: [{ year: 2024, days: [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] }] }],
    ['星夜纪7年朔月50日 18:00', '明夜', '星夜纪7年芒月1日', null, '星夜纪7年芒月1日 夜间', calendar],
    ['昭元三十年正月初六 17:30', '明早', '昭元30年1月7日', null],
    ['昭元三十年正月三十 17:30', '明早', null, null],
    ['星期五 20:00', '明早', null, null],
    ['2026-05-02', '明早前后', null, null],
    ['2026-05-02', '明早20:00', null, '20:00'],
    ['2026-05-02', '今晚00:30', null, '00:30'],
  ];
  for (const [observed, rawDue, date, clock, formatted, savedCalendar] of samples) {
    const observationTime = projectTime(observed, null, { calendar: savedCalendar });
    const observedSource = { sourceKey: 'S1', floorId: 'floor-1', assistantSeq: 1, canonicalFingerprint: 'body-1',
      subjectEntityId: PERSON, description: '阿岚与同伴约定见面。', observationTime };
    const prepared = { request: { chatId: CHAT, currentTime: projectTime('2027-01-11'), currentStates: [], trackedItems: [] },
      sourceObservations: [observedSource], identityPeople: [{ entityId: PERSON, name: '阿岚', aliases: [] }],
      floorSequences: new Map([['floor-1', 1]]), existingRecords: [], trackedRecords: [],
      cutoffFloorId: 'floor-1', cutoffAssistantSeq: 1, signature: 'test-deadline', sourceKeys: ['S1'], bodyReads: [] };
    const batch = await compileTimeResponse({ changes: [{ itemId: null, sourceKeys: ['S1'], subjectEntityId: PERSON,
      type: 'deadline', label: '见面', observation: '约好见面', occurrenceTime: '', dueTime: rawDue,
      periodDays: null, status: 'active', stateRefs: [], progression: '' }] }, prepared);
    const [item] = replayTimeBatches([batch], { floors: [{ id: 'floor-1' }], calendar: savedCalendar });
    assert.equal(item.dueTime.date, date, `${observed} / ${rawDue}`);
    assert.equal(item.dueTime.clock, clock);
    assert.equal(item.dueTime.raw, rawDue);
    if (formatted) assert.equal(formatStoryTime(item.dueTime), formatted);
  }
  assert.equal(projectTime('明早', projectTime('2026-05-02')).date, null, '正文时间解析保持独立');
});

test('旧期限冷读沿最初观察不回写，人工明确日期保持，暂停完成删除不送召回', async () => {
  const h = await harness({ count: 2 });
  h.source.entities.push({ id: PERSON, displayName: '阿岚', entityType: 'person', recordStatus: 'active', status: 'active' });
  await h.runtime.createItem({ subjectEntityId: PERSON, type: 'deadline', label: '归还道具', observation: '约好归还道具',
    observationTime: '2026-05-02 17:00', dueTime: '明早8:50' });
  const saved = (await h.store.read(CHAT)).batches[0], first = saved.changes[0];
  assert.deepEqual([first.dueTime.date, first.dueTime.clock, first.dueTime.raw], ['2026-05-03', '08:50', '明早8:50']);
  const old = { ...first, dueTime: projectTime(first.dueTime.raw) };
  const continued = { ...old, observationKey: 'updated', previousObservationKey: old.observationKey,
    observationTime: projectTime('2026-05-06'), manualFields: ['observation'] };
  const oldBatches = [{ ...saved, changes: [old] }, { ...saved, changes: [continued] }];
  const copy = structuredClone(oldBatches), [recalled] = replayTimeBatches(oldBatches, h.source);
  assert.equal(recalled.dueTime.date, '2026-05-03', '不能借后楼的观察日重新解释旧期限');
  assert.deepEqual(oldBatches, copy);
  assert.deepEqual(recalled.sourceRefs, continued.sourceRefs);
  const source = { status: 'ready', chatId: CHAT, entities: [{ entityId: PERSON, displayName: '阿岚', aliases: [], entityType: 'person' }],
    currentState: [], floorMemories: [], cseChanges: [], identityProjection: {}, coverage: { memoryComplete: true, cseCurrent: true },
    bodyMatch: { visibleFloorIds: [], summaryCoveredFloorIds: [] } };
  const current = projectTime('2026-05-06 10:00');
  source.timeProjection = timeRecallProjection([recalled], source, current);
  assert.equal(source.timeProjection.reminders[0].distance, -3);
  const queryContext = buildRecallQueryContext({ coreChat: [{ is_user: true, mes: '阿岚归还道具的约定期限' }] });
  const selected = selectRecall({ source, queryContext, contextSize: 8192 });
  assert.match(selected.injectionText, /\[时间参考\][\s\S]*2026-05-03 08:50.*已过3天.*是否履行以之后的剧情为准/u);
  for (const status of ['completed', 'paused', 'cancelled']) {
    assert.equal(timeRecallProjection([{ ...recalled, status }], source, current).reminders.length, 0);
  }
  assert.equal(replayTimeBatches(oldBatches.map(batch => sanitizeTimeBatchForDeletion(batch, [old.id])), h.source).length, 0);
  const latest = { ...continued, dueTime: { ...projectTime('2026-05-04 08:50'), raw: '明早8:50' }, manualFields: ['dueTime'] };
  assert.equal(replayTimeBatches([oldBatches[0], { ...saved, changes: [latest] }], h.source)[0].dueTime.date, '2026-05-04');
  assert.equal(replayTimeBatches([saved, oldBatches[1]], h.source)[0].dueTime.date, '2026-05-03', '后续旧增量缺日期时沿用已经保存的日期');
  await h.runtime.editItem(first.id, { dueTime: '今夜' }, first.observationKey);
  h.reload(); await h.runtime.refreshStatus();
  const [item] = h.runtime.getState().trackedItems;
  assert.equal(item.dueTime.date, '2026-05-02');
  assert.equal(item.dueTime.minute, null);
  assert.equal(formatStoryTime(item.dueTime), '2026-05-02 夜间');
  assert.equal(h.calls(), 0);
});

test('刻度关联只接受本次千事候选，省略与坏key保留旧关联，null解链且人工操作不改剧情语义', async () => {
  const observation = { sourceKey:'S1', floorId:'floor-1', assistantSeq:1, canonicalFingerprint:'body-1', timeSourceFingerprint:'time-1',
    subjectEntityId:PERSON, description:'阿岚答应明日归还旧书。', observationTime:projectTime('2026-05-01') };
  const candidate = { key:'candidate-1', matterId:'matter-1', originEventId:'event-origin-1' };
  const basePrepared = { request:{chatId:CHAT,currentTime:projectTime('2026-05-01'),currentStates:[],trackedItems:[]}, sourceObservations:[observation],
    identityPeople:[{entityId:PERSON,name:'阿岚',aliases:[]}], floorSequences:new Map([['floor-1',1]]), existingRecords:[], trackedRecords:[],
    qianshiCandidateBindings:[candidate], cutoffFloorId:'floor-1', cutoffAssistantSeq:1, signature:'link', sourceKeys:['S1'], bodyReads:[] };
  const change = { itemId:null, sourceKeys:['S1'], subjectEntityId:PERSON, subjectName:'阿岚', type:'deadline', label:'归还旧书', observation:'答应归还旧书',
    occurrenceTime:'2026-05-01', dueTime:'2026-05-02', periodDays:null, status:'active', stateRefs:[], progression:'', qianshiCandidateKey:'candidate-1' };
  const linkedBatch = await compileTimeResponse({changes:[change]}, basePrepared);
  const linked = linkedBatch.changes[0];
  assert.deepEqual(linked.qianshiRef, {matterId:'matter-1',originEventId:'event-origin-1'});

  const updatePrepared = { ...basePrepared, request:{...basePrepared.request,trackedItems:[{...linked,qianshiRef:undefined,sourceRefs:undefined,stateRefs:undefined}]},
    existingRecords:[linked], trackedRecords:[linked], signature:'update' };
  const update = { ...change, itemId:linked.id, sourceKeys:[], qianshiCandidateKey:'candidate-404' };
  const tolerant = await compileTimeResponse({changes:[{...update,qianshiCandidateKey:['candidate-1']}]}, updatePrepared, [linkedBatch]);
  assert.deepEqual(tolerant.changes[0].qianshiRef,linked.qianshiRef,'单元素数组可无歧义归一');
  for (const badKey of ['candidate-404',['candidate-1','candidate-404'],{key:'candidate-1'},42]) {
    const invalid = await compileTimeResponse({changes:[{...update,qianshiCandidateKey:badKey}]}, updatePrepared, [linkedBatch]);
    assert.deepEqual(invalid.changes[0].qianshiRef, linked.qianshiRef, '未知或坏格式key只忽略关联字段');
  }
  const omitted = await compileTimeResponse({changes:[Object.fromEntries(Object.entries(update).filter(([key]) => key !== 'qianshiCandidateKey'))]}, updatePrepared, [linkedBatch]);
  assert.deepEqual(omitted.changes[0].qianshiRef, linked.qianshiRef, '省略字段保留旧关联');
  const detached = await compileTimeResponse({changes:[{...update,qianshiCandidateKey:null}]}, updatePrepared, [linkedBatch]);
  assert.equal(Object.hasOwn(detached.changes[0],'qianshiRef'),false,'显式null解除关联');

  const reachable = { root:{chatId:CHAT}, floors:[{id:'floor-1',assistantSeq:1}], floorMemories:[], bodyTimes:new Map([['floor-1',projectTime('2026-05-01')]]) };
  for (const fields of [{dueTime:'2026-05-03'},{status:'paused'},{status:'cancelled'},{status:'active'}]) {
    const edited = await compileTimeEdit(linked, fields, reachable, `edit-${Object.values(fields)[0]}`);
    assert.deepEqual(edited.changes[0].qianshiRef, linked.qianshiRef);
  }
});

test('有效千事关联合并刻度当前提醒，明确完成或剧情取消不催，悬空关联保留独立刻度', () => {
  const item = {...rankedItem('linked',{label:'刻度旧名',observation:'约定归还旧书',dueTime:'2026-05-02'}),qianshiRef:{matterId:'matter-1',originEventId:'event-origin-1'}};
  const source = {entities:[{entityId:PERSON,displayName:'阿岚'}],currentState:[],identityProjection:{}};
  const matter = {matterId:'matter-1',status:'inProgress',title:'已从书架取下旧书',description:'准备归还',storyTime:'2026-05-01',scheduledTime:'2026-05-02',object:'旧书',
    origin:{eventId:'event-origin-1',title:'归还旧书',description:'答应归还',storyTime:'2026-05-01'}};
  const active = timeRecallProjection([item],source,projectTime('2026-05-01'),[],{matters:[matter]});
  assert.equal(active.reminders.length,1); assert.deepEqual(active.reminders[0].qianshiRef,item.qianshiRef);
  assert.match(active.reminders[0].text,/千事事项 \/ 已从书架取下旧书（旧书）；原题（仅当时）：归还旧书；刻度/u);
  assert.doesNotMatch(active.reminders[0].text, /刻度旧名/u);
  const manual = timeRecallProjection([{ ...item, manualFields:['label'] }],source,projectTime('2026-05-01'),[],{matters:[matter]});
  assert.match(manual.reminders[0].text, /刻度旧名/u);
  for (const status of ['completed','cancelled']) assert.equal(timeRecallProjection([item],source,projectTime('2026-05-01'),[],{matters:[{...matter,status}]}).reminders.length,0,status);
  for (const projection of [null,{matters:[]},{matters:[{...matter,matterId:'matter-other'}]}]) {
    const ordinary = timeRecallProjection([item],source,projectTime('2026-05-01'),[],projection);
    assert.equal(ordinary.reminders.length,1); assert.equal(ordinary.reminders[0].qianshiRef,undefined); assert.doesNotMatch(ordinary.reminders[0].text,/千事事项/u);
  }
});

test('千事删首条后的旧刻度沿原事项继续，删空后撤提醒；不同事项身份不猜接', () => {
  const ref = { matterId: 'matter-1', originEventId: 'deleted-origin' };
  const item = { ...rankedItem('linked', { label: '归还旧书', dueTime: '2026-05-02' }), qianshiRef: ref };
  const source = { entities: [{ entityId: PERSON, displayName: '阿岚' }], currentState: [], identityProjection: {} };
  const matter = { matterId: ref.matterId, status: 'inProgress', title: '准备归还', origin: { eventId: 'next-event', title: '取得旧书' } };
  const deletedEvents = [{ eventId: ref.originEventId, matterId: ref.matterId }];
  const next = timeRecallProjection([item], source, projectTime('2026-05-01'), [], { matters: [matter], deletedEvents });
  assert.equal(next.reminders.length, 1); assert.deepEqual(next.reminders[0].qianshiRef, ref);
  assert.match(next.reminders[0].text, /千事事项 \/ 准备归还；原题（仅当时）：取得旧书/u);
  assert.equal(timeRecallProjection([item], source, projectTime('2026-05-01'), [], { matters: [], deletedEvents }).reminders.length, 0);
  const unrelated = timeRecallProjection([item], source, projectTime('2026-05-01'), [], { matters: [], deletedEvents: [{ ...deletedEvents[0], matterId: 'other' }] });
  assert.equal(unrelated.reminders.length, 1); assert.equal(unrelated.reminders[0].qianshiRef, undefined);
});

test('千事候选派生图异常局部降级为空，不阻断原刻度请求', async () => {
  const h=await harness({count:1});
  const event = id => ({id,matterId:'matter-bad',updatesMatter:true,title:id,description:id,status:'inProgress',storyTime:'2026-05-01',scheduledTime:null,people:[],object:null,sourceFloorId:'floor-1',continuesFromEventIds:[]});
  h.source.floorMemories=[{id:'memory-bad',floorId:'floor-1',recordStatus:'active',chronology:[],qianshiDelta:{status:'ready',events:[event('event-a'),event('event-b')],relations:[
    {id:'relation-duplicate',type:'before',fromEventId:'event-a',toEventId:'event-b',certainty:'explicit'},
    {id:'relation-duplicate',type:'before',fromEventId:'event-b',toEventId:'event-a',certainty:'explicit'},
  ]}}];
  const body=await h.body(), plan=planTimeBody(body,[],{history:true});
  const prepared=await prepareTimeRequest(body,[],{fragments:plan.groups[0]});
  assert.equal(prepared.request.observations.length,1); assert.deepEqual(prepared.request.qianshiCandidates,[]); assert.deepEqual(prepared.qianshiCandidateBindings,[]);
});

test('.27 实际时间投影分段，迟到读不回填投影缓存，命中后仍校验整档与选中回复', async () => {
  const h = await harness({ count: 3, tags: 'Ti' });
  const recall = { status: 'ready', chatId: CHAT, headCheckpointId: 'head', rootRevision: 1, floorMemories: [], entities: [], currentState: [], identityProjection: {} };
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const get = h.back.client.get;
  let requests = 0;
  h.back.client.get = async (...args) => { requests++; entered.resolve(); await gate.promise; return get(...args); };
  const stopped = createProjectionCheck('commit', null, 1000);
  const late = h.runtime.recallProjection(recall, { timeCheck: stopped });
  await entered.promise;
  assert.equal(stopped.finish('timeout').stage, 'read');
  gate.resolve();
  assert.equal(await late, null);
  const first = createProjectionCheck('source');
  const value = await h.runtime.recallProjection(recall, { timeCheck: first });
  assert.ok(value?.fingerprint);
  const measured = first.finish('ready');
  for (const name of ['key', 'annual', 'read', 'body', 'replay', 'qianshi', 'compute', 'verify']) assert.ok(measured[name + 'Ms'] >= 0, name);
  assert.equal(requests, 2);
  const hit = createProjectionCheck('commit', null, 1000);
  assert.equal(await h.runtime.recallProjection(recall, { timeCheck: hit }), value);
  assert.equal(hit.finish('ready').cacheHit, true);
  assert.equal(requests, 2);
  h.chat[0].swipes = [h.chat[0].mes + '修改'];
  assert.notEqual(await h.runtime.recallProjection(recall), value);
  assert.equal(requests, 3);
});

test('召回时钟取未摘要可见正文；覆盖49变50不推进时间，同root正文或默认swipe变化不复用旧缓存', async () => {
  const h = await harness({ count: 50, tags: 'Ti' });
  h.chat[96].mes = '<Ti>7月19日 20:30</Ti>此前正文。';
  h.chat[98].mes = '<Ti>7月19日 21:40</Ti>最新正文。';
  await h.seal();
  const refs = h.source.floors.map(floor => ({ floorId: floor.id, assistantSeq: floor.assistantSeq }));
  const recall = { status: 'ready', chatId: CHAT, headCheckpointId: 'head', rootRevision: 1, bodyMatchRefs: refs.slice(0,49), floorMemories: [], entities: [], currentState: [], cseChanges: [], identityProjection: {} };
  const first = await h.runtime.recallProjection(recall);
  assert.equal(first.currentTime.clock, '21:40');
  assert.equal(first.currentBodyWitness.hostLocator.messageIndex, 98);
  recall.bodyMatchRefs = refs; recall.headCheckpointId = 'summary-50'; recall.rootRevision = 2;
  const complete = await h.runtime.recallProjection(recall);
  assert.deepEqual(complete.currentTime, first.currentTime);
  assert.equal(complete.fingerprint, first.fingerprint);
  h.chat[98].mes = '<Ti>7月19日 22:10</Ti>最新正文改动。';
  assert.equal((await h.runtime.recallProjection(recall)).currentTime.clock, '22:10');
  h.chat[98].swipes = [h.chat[98].mes];
  assert.equal((await h.runtime.recallProjection(recall)).currentTime.clock, '22:10');
  h.chat[98].swipes[0] = '<Ti>7月19日 22:40</Ti>默认swipe正文改动。';
  assert.equal((await h.runtime.recallProjection(recall)).currentTime.clock, '22:40');
  h.chat[98].is_hidden = true;
  assert.equal((await h.runtime.recallProjection(recall)).currentTime.clock, '20:30');
  assert.equal(h.calls(), 0);
});

test('时间召回复用同一身份下的地图样式更新，人物名字、别名及合并删除仍失效', async () => {
  const h = await harness({ count: 2, tags: 'Ti' });
  h.chat[2].mes = '<Ti>7月19日 20:30</Ti>最新正文。';
  await h.seal();
  const workspace = { placesByEntityId: { hall: { name: '大厅', mapStyle: 'terrain' } }, foundation: { entities: [], facts: [] } };
  const identityProjection = { userEntityId: PERSON, currentNamesByEntityId: { [PERSON]: '阿岚' }, placeWorkspace: workspace };
  const input = { status: 'ready', chatId: CHAT, headCheckpointId: 'head', rootRevision: 1,
    floorMemories: [], entities: [], currentState: [], identityProjection };
  const first = await h.runtime.recallProjection(input);
  assert.equal(first.currentTime.clock, '20:30');
  const visuals = { ...identityProjection, placeWorkspaceRevision: 2, placeWorkspace: { ...workspace,
    placesByEntityId: { hall: { name: '大厅', mapStyle: 'city', facilities: '长椅' } }, foundation: { ...workspace.foundation, facts: [{ text: '设施' }] } } };
  assert.equal(await h.runtime.recallProjection({ ...input, identityProjection: visuals }), first);
  let last = first;
  for (const patch of [{ currentNamesByEntityId: { [PERSON]: '岚' } }, { manualAliasesByEntityId: { [PERSON]: ['安安'] } },
    { userEntityId: null }, { placeWorkspace: { ...workspace, identityRedirectsByEntityId: { hall: 'other' } } },
    { placeWorkspace: { ...workspace, deletionsByEntityId: { hall: { knownThroughFloorId: null, coveredFloorIds: [] } } } }]) {
    const next = await h.runtime.recallProjection({ ...input, identityProjection: { ...identityProjection, ...patch } });
    assert.notEqual(next, last);
    assert.deepEqual(next, first);
    last = next;
  }
  assert.equal(h.calls(), 0);
});

test('千事当前时钟关闭刻度仍只取正文可靠时间，不把摘要 fallback 当当前时间', async () => {
  const h = await harness({ count: 4 });
  h.setEnabled(false);
  const source = { status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' };
  let context = await h.runtime.currentStoryContext(source);
  assert.equal(context.currentTime.date, '2026-05-04');
  assert.equal(context.currentTime.clock, '09:00');
  assert.equal(context.recentStoryTimes.length, 4);
  h.chat[6].mes = '这楼正文没有可识别的故事时间。';
  await h.seal();
  context = await h.runtime.currentStoryContext(source);
  assert.equal(context.currentTime.date, null);
  assert.equal(context.currentTime.clock, null);
  assert.equal(context.lastKnownTime.observationTime.date, '2026-05-03');
  assert.equal(context.lastKnownTime.observationTime.clock, '09:00');
  assert.equal(context.lastKnownTime.assistantSeq, 3);
  assert.equal(context.recentStoryTimes.length, 3);
  h.chat[4].is_hidden = true;
  context = await h.runtime.currentStoryContext(source);
  assert.equal(context.currentTime.date, null);
  assert.equal(context.lastKnownTime.observationTime.date, '2026-05-02');
  assert.equal(context.lastKnownTime.observationTime.clock, '09:00');
  h.setEnabled(true);
  const projection = await h.runtime.recallProjection({ ...source, entities:[], currentState:[], floorMemories:[], identityProjection:{} });
  assert.equal(projection.currentTime.date, null);
  assert.equal(projection.lastKnownTime.assistantSeq, 2);
  assert.equal(context.recentStoryTimes.length, 2);
  assert.equal(h.calls(), 0);
});

test('双正文参考标签保留完整原文合同并以末标签作为当前时间', async () => {
  const h = await harness({ count: 1, tags: 'bbs_start,bbs_end' });
  h.setEnabled(false);
  h.chat[0].mes = '正文继续。<bbs_start><i>2026-05-01</i>\n08:00</bbs_start><section><bbs_end>2026-05-02\n09:30</bbs_end></section>';
  await h.seal();
  const source = { status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' };
  const context = await h.runtime.currentStoryContext(source);
  assert.equal(context.currentTime.date, '2026-05-02');
  assert.equal(context.currentTime.clock, '09:30');
  const body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, '2026-05-02');
  assert.equal(body.bodyFloors[0].observationTime.clock, '09:30');
  assert.equal(h.calls(), 0);
});

test('状态栏在清洗前从目标 AI 楼原文进入时间推演', async () => {
  const h = await harness({ count: 1, sanitizer: { keepTags: ['content'] } });
  h.chat[0].mes = '<content>阿岚继续调查。</content><StatusBar><span>当前状态</span>：2026年5月10日 下午2:30</StatusBar>';
  await h.seal();
  const source = await h.body();
  assert.doesNotMatch(source.bodyFloors[0].content, /2026年5月10日/u, '状态栏按原清洗合同不进入模型正文');
  assert.equal(source.bodyFloors[0].observationTime.date, '2026-05-10');
  assert.equal(source.bodyFloors[0].observationTime.clock, '14:30');
});

test('通用状态行与独立场景头进入楼层和近期时钟，状态结束时间优先于场景开始时间', async () => {
  const cases = [
    ['<Ruan_Status><span>[Time: 2026-09-29 | Tuesday | 19:30 | cloudy]</span></Ruan_Status>阿岚停留。', '2026-09-29', '19:30'],
    ['<Status>[Time: 2026-09-29 | 晚上19:30]</Status>阿岚停留。', '2026-09-29', '19:30'],
    ['<time-box><date>2026-09-29</date><time>晚上19:30</time></time-box>阿岚停留。', '2026-09-29', '19:30'],
    ['|||2026年9月29日 | 19:12 | 雨|||\n正文继续。', '2026-09-29', '19:12'],
    ['|||2026年9月29日 19:12|||<unknown-state>[Time: 2026-09-29 | 19:30]</unknown-state>阿岚停留。', '2026-09-29', '19:30'],
    ['<unknown-shell><date>11月14日</date><time>19:20</time></unknown-shell>阿岚停留。', 'yearless', '19:20'],
    ['<unknown-shell><date>2026年9月29日</date></unknown-shell><other-shell><time>19:20</time></other-shell>阿岚停留。', '2026-09-29', null],
    ['<unknown-shell>【当前状态】01:32</unknown-shell>阿岚停留。', null, null],
  ];
  for (const [rawContent, expectedDate, expectedClock] of cases) {
    const h = await harness({ count: 1 });
    h.chat[0].mes = rawContent;
    await h.seal();
    const body = await h.body();
    if (expectedDate === 'yearless') {
      assert.equal(body.bodyFloors[0].observationTime.year, null, rawContent);
      assert.equal(body.bodyFloors[0].observationTime.month, 11, rawContent);
      assert.equal(body.bodyFloors[0].observationTime.monthDay, 14, rawContent);
    } else assert.equal(body.bodyFloors[0].observationTime.date, expectedDate, rawContent);
    assert.equal(body.bodyFloors[0].observationTime.clock, expectedClock, rawContent);
    const recent = await readRecentBodyStoryTimes(h.hostAdapter.snapshot(), { reachable: h.source, limit: 1 });
    if (expectedDate === 'yearless') {
      assert.equal(recent.at(-1)?.observationTime.year ?? null, null, rawContent);
      assert.equal(recent.at(-1)?.observationTime.month ?? null, 11, rawContent);
      assert.equal(recent.at(-1)?.observationTime.monthDay ?? null, 14, rawContent);
    } else assert.equal(recent.at(-1)?.observationTime.date ?? null, expectedDate, rawContent);
    assert.equal(recent.at(-1)?.observationTime.clock ?? null, expectedClock, rawContent);
    assert.equal(h.calls(), 0);
  }
  assert.equal(projectTime('2026-09-29 晚上19:30').clock, '19:30');
});

test('同父字段容器允许其他包装节点，非法状态日期不压住正文合法时间', async () => {
  for (const rawContent of [
    '<time_bar><section><date>11月14日</date><time>19:20</time></section><note>decorative label</note></time_bar>阿岚停留。',
    '<Status>[Time: 2026-13-44 | 19:30]</Status><content>2026年9月29日 18:00 阿岚停留。</content>',
  ]) {
    const h = await harness({ count: 1 });
    h.chat[0].mes = rawContent;
    await h.seal();
    const body = await h.body();
    const time = body.bodyFloors[0].observationTime;
    if (rawContent.includes('<time_bar>')) {
      assert.equal(time.year, null);
      assert.equal(time.month, 11);
      assert.equal(time.monthDay, 14);
      assert.equal(time.clock, '19:20');
    } else {
      assert.equal(time.date, '2026-09-29');
      assert.equal(time.clock, '18:00');
    }
    const recent = await readRecentBodyStoryTimes(h.hostAdapter.snapshot(), { reachable: h.source, limit: 1 });
    assert.equal(recent.at(-1)?.observationTime.clock, rawContent.includes('<time_bar>') ? '19:20' : '18:00');
  }
});

test('raw无可用戳或状态时才从清洗后的正文开头回退时间', async () => {
  for (const rawContent of [
    '<content>2026年5月10日 14:30 阿岚继续调查。</content>',
    '<!-- SDC-start | date=2026年5月9日 | time=08:00 -->2026年5月10日 14:30 阿岚继续调查。',
  ]) {
    const h = await harness({ count: 1 });
    h.chat[0].mes = rawContent;
    await h.seal();
    const body = await h.body();
    assert.equal(body.bodyFloors[0].observationTime.date, '2026-05-10');
    assert.equal(body.bodyFloors[0].observationTime.clock, '14:30');
    const context = await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' });
    assert.equal(context.currentTime.date, '2026-05-10');
    assert.equal(context.currentTime.clock, '14:30');
    assert.equal(context.recentStoryTimes.at(-1).clock, '14:30');
    assert.equal(h.calls(), 0);
  }
});

test('同楼原文状态栏时间优先于 content 正文中的当前时间', async () => {
  const cases = [
    ['<content>外层<content>内层</content>当前时间：2026年5月1日</content><StatusBar>当前状态：2026年5月2日</StatusBar>', '2026-05-02'],
    ['<StatusBar>当前状态：2026年5月2日</StatusBar><content>外层<content>内层</content>当前时间：5月1日</content>', '2026-05-02'],
    ['<CONTENT>5月1日</CONTENT><content>当前时间：5月1日</content><StatusBar>当前状态：2026年5月2日</StatusBar>', '2026-05-02'],
    ['<!-- QQJ-start | date=2026年5月3日 | weekday=周日 | time=08:00 --><content>当前时间：2026年5月1日</content><StatusBar>当前状态：2026年5月2日</StatusBar><!-- QQJ-end | date=2026年5月3日 | weekday=周日 | time=09:00 -->', '2026-05-03'],
    ['<content>当前时间：2026年5月1日<StatusBar>当前状态：2026年5月2日</StatusBar>', '2026-05-02'],
    ['<content>当前时间：2026年5月1日</content>', '2026-05-01'],
  ];
  for (const [rawContent, expectedDate] of cases) {
    const h = await harness({ count: 1 });
    h.chat[0].mes = rawContent;
    await h.seal();
    const body = await h.body();
    assert.equal(body.bodyFloors[0].observationTime.date, expectedDate, rawContent);
    const context = await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' });
    assert.equal(context.currentTime.date, expectedDate, rawContent);
    assert.equal(context.recentStoryTimes.at(-1).date, expectedDate, rawContent);
    assert.equal(h.calls(), 0);
  }
});

test('冲突戳不降级伪装成当前时间，同 namespace 多段以最后一段作为当前锚', async () => {
  const h = await harness({ count: 1 });
  h.chat[0].mes = '<StatusBar>当前状态：2026年5月12日 12:00</StatusBar><!-- SDC-start | date=2026年5月10日 | weekday=周日 | time=09:00 -->正文<!-- SDC-end | date=2026年5月10日 | weekday=周日 | time=10:00 --><!-- QQJ-start | date=2026年5月10日 | weekday=周日 | time=09:00 -->正文<!-- QQJ-end | date=2026年5月11日 | weekday=周一 | time=11:00 -->';
  await h.seal();
  const conflicted = await h.body();
  assert.equal(conflicted.bodyFloors[0].observationTime.date, null);
  assert.equal(conflicted.bodyFloors[0].timeSourceKind, 'body');

  h.chat[0].mes = '<!-- SDC-start | date=2026年5月9日 | time=08:00 --><StatusBar>当前状态：2026年5月10日 14:30</StatusBar>正文';
  await h.seal();
  const statusFallback = await h.body();
  assert.equal(statusFallback.bodyFloors[0].observationTime.date, '2026-05-10', '残缺高层戳不遮蔽有效状态栏');
  assert.equal(statusFallback.bodyFloors[0].observationTime.clock, '14:30');

  h.chat[0].mes = '<!-- QQJ-start | date=2026年5月10日 | weekday=周日 | time=09:00 -->第一段<!-- QQJ-end | date=2026年5月10日 | weekday=周日 | time=10:00 --><!-- QQJ-start | date=2026年5月11日 | weekday=周一 | time=11:00 -->第二段<!-- QQJ-end | date=2026年5月11日 | weekday=周一 | time=12:00 -->';
  await h.seal();
  const multiple = await h.body();
  assert.equal(multiple.bodyFloors[0].observationTime.date, '2026-05-11');
  assert.equal(multiple.bodyFloors[0].observationTime.clock, '12:00');
});

test('人工时间修订只覆盖所属楼的自动戳，并成为当前/近期时钟', async () => {
  const h = await harness({ count: 2 });
  const [first, second] = h.source.floors;
  h.source.floorMemories = [
    { id: 'memory-first', floorId: first.id, recordStatus: 'active', chronology: [{ time: { kind: 'explicit', sourceText: '2026-04-01 10:00', normalized: null } }] },
    { id: 'memory-second', floorId: second.id, recordStatus: 'active', chronology: [{ time: { kind: 'explicit', sourceText: '2026-04-02 10:00', normalized: null } }] },
  ];
  h.source.run = { diagnostics: { floorProvenance: { [first.id]: { timeEdited: true }, [second.id]: { timeEdited: false } } } };
  const body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, '2026-04-01');
  assert.equal(body.bodyFloors[0].observationTime.clock, '10:00');
  assert.equal(body.bodyFloors[0].timeSourceKind, 'manual');
  assert.equal(body.bodyFloors[1].observationTime.date, '2026-05-02', '邻楼仍使用自身自动时间戳');

  h.source.floorMemories[1].chronology = [{ time: { kind: 'explicit', sourceText: '2026-03-03 11:30', normalized: null } }];
  h.source.run.diagnostics.floorProvenance[second.id].timeEdited = true;
  const context = await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' });
  assert.equal(context.currentTime.date, '2026-03-03');
  assert.equal(context.currentTime.clock, '11:30');
  assert.equal(context.recentStoryTimes.at(-1).date, '2026-03-03');
  const recall = await h.runtime.recallProjection({ status: 'ready', chatId: CHAT, headCheckpointId: 'head', rootRevision: 1,
    floorMemories: h.source.floorMemories.map(memory => ({ ...memory, floorMemoryId: memory.id })), entities: [], currentState: [], identityProjection: {} });
  assert.ok(recall, JSON.stringify(h.runtime.getState().last));
  assert.equal(recall.currentTime.date, '2026-03-03', '回忆投影的旧模型时钟不得压过人工修订');
  assert.equal(h.calls(), 0);
});

test('只有自动摘要 chronology 而无本楼时间戳/状态时不充当当前故事时钟', async () => {
  const h = await harness({ count: 1 });
  h.chat[0].mes = '只有普通剧情正文，没有当前故事时间。';
  await h.seal();
  const floor = h.source.floors[0];
  h.source.floorMemories = [{ id: 'summary-only', floorId: floor.id, recordStatus: 'active', chronology: [{ time: { kind: 'explicit', sourceText: '2026-04-01 10:00', normalized: null } }] }];
  const body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, null);
  assert.equal(body.bodyFloors[0].timeSourceKind, 'unknown');
  assert.equal(await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' }), null);
  h.chat[0].is_hidden = true;
  assert.equal(await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' }), null,
    '隐藏楼的自动 chronology 不回退成可见当前锚');
  assert.equal(h.calls(), 0);
});

test('新版摘要主线时间只在正文无更强时间来源时兜底，旧混合 chronology 与人工清空不回填', async () => {
  const h = await harness({ count: 1 });
  h.chat[0].mes = '正文没有可确认时间。';
  await h.seal();
  const floor = h.source.floors[0];
  h.source.floorMemories = [{ id: 'summary-mainline', floorId: floor.id, recordStatus: 'active', extractorVersion: 'qqj-v3-extractor-prompt-33/schema-3/semantic-compiler-14', chronology: [{ time: { kind: 'relative', sourceText: '2026-04-01 10:00', normalized: null, precision: 'approximate' } }] }];
  let body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, '2026-04-01');
  assert.equal(body.bodyFloors[0].timeSourceKind, 'summary');
  const current = await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' });
  assert.equal(current.currentTime.date, '2026-04-01', '正文无时钟时，当前故事时钟读取也使用新版摘要主线时间');
  assert.equal(current.recentStoryTimes.at(-1).date, '2026-04-01');
  assert.equal(h.calls(), 0, '摘要时间复用现有摘要结果，不增加时间 API');

  h.source.floorMemories[0].extractorVersion = 'qqj-v3-extractor-prompt-34/schema-3/semantic-compiler-14';
  body = await h.body();
  assert.equal(body.bodyFloors[0].timeSourceKind, 'summary', '摘要prompt升版不使33起已稳定的主线时间合同失效');

  h.chat[0].mes = '<StatusBar>当前时间：2026年5月2日 11:30</StatusBar>正文。';
  await h.seal();
  body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, '2026-05-02', '正文当前时间优先于摘要推定');
  assert.equal(body.bodyFloors[0].timeSourceKind, 'body');

  h.chat[0].mes = '正文没有可确认时间。';
  await h.seal();
  h.source.floorMemories[0].extractorVersion = 'qqj-v3-extractor-prompt-32/schema-3/semantic-compiler-14';
  body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, null, '旧混合 chronology 不被解释为本楼当前时间');
  assert.equal(body.bodyFloors[0].timeSourceKind, 'unknown');

  h.source.floorMemories[0].extractorVersion = 'qqj-v3-extractor-prompt-34/schema-3/semantic-compiler-14';
  h.source.floorMemories[0].chronology = [{ time: { kind: 'relative', sourceText: '次日清晨', normalized: '2026-05-03 06:00', precision: 'approximate' } }];
  body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, null, 'approximate normalized 不转成精确日期');
  assert.equal(body.bodyFloors[0].observationTime.minute, null, 'approximate normalized 不补出钟点');

  h.source.floorMemories[0].extractorVersion = 'qqj-v3-extractor-prompt-34/schema-3/semantic-compiler-14';
  h.source.floorMemories[0].chronology = [];
  h.source.run = { diagnostics: { floorProvenance: { [floor.id]: { timeEdited: true } } } };
  body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, null, '人工清空也是人工决定，不由摘要或正文重新填充');
  assert.equal(body.bodyFloors[0].timeSourceKind, 'manual');
  assert.equal(h.calls(), 0);
});

test('start-only摘要编译不把已知起点当篇末，模型另有主线时间时仍使用模型结果', async () => {
  const h = await harness({ count: 1 });
  h.chat[0].mes = '<!-- QQJ-start | date=2026-05-01 | time=08:00 -->正文没有篇末时间。';
  await h.seal();
  const floor = { ...h.source.floors[0], id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', narrativeGeneration: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' };
  h.source.floors[0] = floor;
  const storyClock = { complete: false, singleEnd: false, namespace: 'qqj', start: { raw: '2026-05-01 08:00', date: '2026-05-01', time: '08:00' }, end: null };
  const compile = async time => {
    const envelope = await createExtractorEnvelope({ batchId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', chatId: CHAT,
      narrativeGeneration: floor.narrativeGeneration, checkpointId: null, floor, entities: [], userIdentity: { displayName: '阿岚' }, storyClock });
    return normalizeExtractorResponse({ response: { summary: '本楼摘要。', time }, envelope, floor,
      existingEntities: [], now: '2026-05-01T00:00:00.000Z', expectedScope: envelope.scope });
  };

  let compiled = await compile([]);
  assert.equal(compiled.memory.chronology.length, 0, '没有模型主线或可靠结束时间时，不合成起点时间行');
  h.source.floorMemories = [compiled.memory];
  let body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, null, '实际近期事项读回不把 start-only 当篇末');
  assert.equal(body.bodyFloors[0].timeSourceKind, 'unknown');

  compiled = await compile([{ sourceText: '2026-05-01 10:30', description: '本楼主线结束时间', kind: 'explicit', precision: 'exact' }]);
  h.source.floorMemories = [compiled.memory];
  body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, '2026-05-01');
  assert.equal(body.bodyFloors[0].observationTime.minute, 630, '模型给出可确认主线时仍按该时间兜底');
});

test('时间正文先于摘要读取时保留既有补查边界，不自动增加同楼模型调用', async () => {
  const h = await harness({ count: 1 });
  h.chat[0].mes = '本楼没有可靠时间。';
  await h.seal();
  const first = await h.body(), bodyStart = timeBodyStart(first), firstPlan = planTimeBody(first, [], { start: bodyStart });
  assert.equal(first.bodyFloors[0].timeSourceKind, 'unknown');
  assert.equal(firstPlan.groups.length, 1);
  const bodyReads = firstPlan.groups.flat().map(({ floorId, canonicalFingerprint, timeSourceFingerprint, from, to, totalCharacters }) => ({ floorId, canonicalFingerprint, timeSourceFingerprint, from, to, totalCharacters }));
  const earlierBatch = { cutoffFloorId: first.floors[0].id, dependencies: [{ floorId: first.floors[0].id, canonicalFingerprint: first.floors[0].canonicalFingerprint }], bodyReads };

  h.source.floorMemories = [{ id: 'summary-arrived-later', floorId: first.floors[0].id, recordStatus: 'active', extractorVersion: 'qqj-v3-extractor-prompt-33/schema-3/semantic-compiler-14', chronology: [{ time: { kind: 'explicit', sourceText: '2026-04-01 10:00', precision: 'exact' } }] }];
  const updated = await h.body();
  assert.equal(updated.bodyFloors[0].timeSourceKind, 'summary');
  assert.equal(updated.bodyFloors[0].observationTime.date, '2026-04-01');
  assert.equal(planTimeBody(updated, [earlierBatch], { start: bodyStart }).groups.length, 0, '普通自动路径不重读已有正文版本');
  assert.equal(planTimeBody(updated, [earlierBatch], { history: true }).groups.length, 1, '现有历史补查可按新时间来源回看');
  assert.equal(h.calls(), 0, '本次可见范围只验证读/计划，不调用时间模型');
});

test('摘要晚到不自动重跑已读楼，原历史补查入口读取新版时间并用于请求', async () => {
  const requests = [];
  const h = await harness({ count: 1, generate: request => {
    requests.push(request);
    return request.currentReview ? reviewModel(request, { progression: '仍未确认变化。' }) : bodyModel(request, { progression: '' });
  } });
  h.chat[0].mes = '本楼有明确身体观察，但没有可确认时间。';
  await h.seal();
  await h.runtime.runBatch();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].currentTime.date, null);
  const completedBeforeSummary = h.calls();

  const floor = h.source.floors[0];
  h.source.floorMemories = [{ id: 'arrived-summary', floorId: floor.id, recordStatus: 'active', extractorVersion: 'qqj-v3-extractor-prompt-33/schema-3/semantic-compiler-14', chronology: [{ time: { kind: 'explicit', sourceText: '2026-04-01 10:00', normalized: null, precision: 'exact' } }] }];
  await h.runtime.runBatch();
  assert.equal(h.calls(), completedBeforeSummary, 'foundation刷新后同楼不自动重分析');

  const plan = await h.runtime.prepareHistoryPlan();
  assert.ok(plan.bodyBatchCount >= 1, '原历史补查计划读取更新后的来源时间');
  await h.runtime.organize(plan);
  assert.ok(requests.some(request => request.currentTime.date === '2026-04-01'), '补查请求实际使用新版摘要篇末时间');
  assert.ok(h.calls() > completedBeforeSummary, '只由现有人工补查入口发起后续时间分析');
});

test('人工 chronology 按楼身份跟随正文重排，替换正文不继承旧楼修订', async () => {
  const h = await harness({ count: 2 });
  h.chat[0].mes = raw(0, '楼一独特正文');
  h.chat[2].mes = raw(1, '楼二独特正文');
  await h.seal();
  const [first, second] = h.source.floors;
  h.source.floorMemories = [{ id: 'manual-second', floorId: second.id, recordStatus: 'active', chronology: [{ time: { kind: 'explicit', sourceText: '2026-04-02 10:00', normalized: null } }] }];
  h.source.run = { diagnostics: { floorProvenance: {} } };
  h.source.migrationDescriptor = { frozenFloorIds: [second.id], sourceFloorProvenance: [
    { floorId: second.id, timeEdited: true, storyClockSignature: 'source-clock-signature' },
  ] };

  const originalChat = h.chat.slice();
  h.chat.splice(0, h.chat.length, originalChat[2], originalChat[3], originalChat[0], originalChat[1]);
  let context = await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' });
  assert.equal(context.recentStoryTimes[0].date, '2026-04-02', '重排后仍读取人工修订楼的 chronology');
  assert.equal(context.currentTime.date, '2026-05-01', '最后一楼使用自己的自动时间，不继承旧 messageIndex 的人工值');

  h.chat[0].mes = raw(2, '替换楼的新正文');
  context = await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' });
  assert.equal(context.recentStoryTimes[0].date, '2026-05-03', '无法绑定到旧 floorId 的替换正文不继承旧人工 chronology');
  assert.equal(context.recentStoryTimes[1].date, '2026-05-01', '另一楼的原正文绑定保持独立');
  assert.equal(h.calls(), 0);
});

test('迁移摘要来源将已人工确认的时间见证映射到B活动楼，且B当前人工修改优先', async () => {
  const h = await harness({ count: 1 });
  h.chat[0].mes = raw(0, 'B携带正文仍含自动时钟。');
  await h.seal();
  const candidateFloor = h.source.floors[0];
  const sourceFloor = { ...candidateFloor, id: 'source-manual-floor', hostLocator: { messageIndex: 88 } };
  const liveFloor = { ...candidateFloor, id: 'b-carried-summary-floor', assistantSeq: 2 };
  h.source.floors = [sourceFloor, liveFloor];
  h.source.floorMemories = [{ id: 'b-carried-summary', floorId: liveFloor.id, recordStatus: 'active',
    chronology: [{ time: { kind: 'explicit', sourceText: '2026-04-02 10:00', normalized: null } }] }];
  h.source.run = { diagnostics: { floorProvenance: {} } };
  h.source.migrationDescriptor = { frozenFloorIds: [sourceFloor.id], floorOrigins: [], carriedAliases: [], sourceFloorProvenance: [
    { floorId: sourceFloor.id, timeEdited: true, storyClockSignature: 'source-manual-clock' },
  ], summarySources: [{ targetFloorId: liveFloor.id, sourceFloorId: sourceFloor.id,
    sourceChatId: CHAT, rawFingerprint: liveFloor.content.rawFingerprint }] };
  const body = await h.body();
  assert.equal(body.bodyFloors[0].floorId, liveFloor.id);
  assert.equal(body.bodyFloors[0].timeSourceKind, 'manual');
  assert.equal(body.bodyFloors[0].observationTime.date, '2026-04-02', '来源人工 chronology 优先于B正文旧自动时钟');
  h.source.run.diagnostics.floorProvenance[liveFloor.id] = { timeEdited: false };
  const current = await h.body();
  assert.equal(current.bodyFloors[0].timeSourceKind, 'body', 'B自己的当前provenance优先于冻结来源快照');
});

test('隐藏楼日期不能为后续可见 BBS 钟点补日期', async () => {
  const h = await harness({ count: 2 });
  h.chat[0].is_hidden = true;
  h.chat[2].mes = '<bbs_start>10:30</bbs_start>正文继续。';
  await h.seal();
  const source = await h.body();
  assert.equal(source.bodyFloors[1].observationTime.date, null);
  assert.equal(source.bodyFloors[1].observationTime.clock, '10:30');
  const context = await h.runtime.currentStoryContext({ status: 'ready', chatId: CHAT, narrativeGeneration: 'gen', headCheckpointId: 'head' });
  assert.equal(context.currentTime.date, null);
  assert.equal(context.currentTime.clock, '10:30');
  assert.equal(context.recentStoryTimes.length, 1, '近期可见时钟不纳入隐藏楼');
  assert.equal(h.calls(), 0);
});

test('完整时间戳中的自定义历法期间进入正文时钟视图且不改写旧source指纹输入', async () => {
  const h = await harness({ count: 1 });
  h.chat[0].mes = '<!-- QQJ-start | date=1年夏1日 | weekday=周一 | time=10:15 --><content>当前时间：1年夏1日</content><!-- QQJ-end | date=1年夏1日 | weekday=周一 | time=10:25 -->';
  await h.seal();
  const body = await h.body(), observation = body.bodyFloors[0].observationTime;
  assert.equal(observation.monthDay, 1);
  assert.equal(observation.monthIdentity, '["",1,"夏"]');
  assert.equal(observation.clock, '10:25');
  assert.equal(body.bodyFloors[0].timeSourceFingerprint,
    await timeFingerprint([null, '10:25', '1年夏1日 10:25']));
  const recent = await readRecentBodyStoryTimes(h.hostAdapter.snapshot(), { reachable: h.source, limit: 1 });
  assert.equal(recent.at(-1).observationTime.monthIdentity, observation.monthIdentity);
  assert.equal(h.calls(), 0);
});

test('状态栏范围日期判歧义并阻止后续纯钟点楼继承旧日期', async () => {
  for (const range of ['1年夏1日 周一 10:15-10:25', '1年夏1日到1年夏3日']) {
    const h = await harness({ count: 3 });
    h.chat[0].mes = '<StatusBar>1年夏1日 周一 09:00</StatusBar>第一楼。';
    h.chat[2].mes = `<StatusBar>${range}</StatusBar>第二楼。`;
    h.chat[4].mes = '<bbs_start>10:30</bbs_start>第三楼继续。';
    await h.seal();
    const recent = await readRecentBodyStoryTimes(h.hostAdapter.snapshot(), { reachable: h.source, limit: 3 });
    assert.equal(recent.length, 3, range);
    assert.equal(recent[0].observationTime.monthDay, 1);
    assert.equal(recent[1].observationTime.date, null);
    assert.equal(recent.at(-1)?.observationTime.date, null, range);
    assert.equal(recent.at(-1)?.observationTime.clock, '10:30', range);
    assert.equal(h.calls(), 0);
  }
});

test('时间单层封装只接受明确结束且唯一的完整对象，仍校验来源', async () => {
  const h = await harness({ count: 1 }), source = await h.body();
  const prepared = await prepareTimeRequest(source, [], { fragments: planTimeBody(source, [], { history: true }).groups[0] });
  const packet = bodyModel(prepared.request);
  const compile = (textData, finishReason = 'stop') => compileTimeResponse({ textData, taskMetadata: { finishReason } }, prepared);
  for (const raw of [JSON.stringify([packet]), JSON.stringify(JSON.stringify(packet)), JSON.stringify(packet).replace('}]}', '}}]}')]) {
    const batch = await compile(raw);
    assert.equal(batch.changes.length, 1);
    assert.deepEqual(batch.bodyReads, (await compileTimeResponse(packet, prepared)).bodyReads);
  }
  for (const raw of [JSON.stringify([packet, packet]), JSON.stringify([[packet]]), '[]', '{"changes":[]} {"changes":[]}', 'no-result']) {
    await assert.rejects(compile(raw), { code: 'QQJ_COMPLETION_JSON' });
  }
  await assert.rejects(compile(JSON.stringify([packet]), 'length'), { code: 'QQJ_OUTPUT_TRUNCATED' });
  await assert.rejects(compile(JSON.stringify([packet]), 'content_filter'), { code: 'QQJ_COMPLETION_JSON' });
  await assert.rejects(compile(JSON.stringify([bodyModel(prepared.request,{sourceKeys:['S9']})])), { code: 'QQJ_TIME_INVALID' });
});

test('时间格式错误只在下一楼同一合规批次补入一次，刷新不连发，诊断不含返回原文', async () => {
  const requests = [];
  const h = await harness({ count: 1, generate: (request, n) => {
    requests.push(request);
    return n === 1 ? { textData: '{"private":"SECRET"} {"changes":[]}', taskMetadata: { finishReason: 'stop' } } : bodyModel(request);
  } });
  await h.runtime.runBatch();
  const first = await h.store.read(CHAT);
  assert.equal(first.batches.length, 0);
  assert.equal(first.head.lastRun.failure.code, 'QQJ_COMPLETION_JSON');
  assert.equal(first.head.lastRun.failure.output.shape, 'multiple');
  assert.doesNotMatch(JSON.stringify(first.head.lastRun), /SECRET|private/);
  h.reload(); await h.runtime.runBatch(); assert.equal(h.calls(), 1);
  h.chat.push({ is_user:false, mes:raw(1) }, { is_user:true, mes:'继续' });
  await h.seal(); await h.runtime.runBatch();
  assert.equal(h.calls(), 2);
  assert.equal(requests[1].observations.length, 2);
  assert.equal((await h.runtime.prepareHistoryPlan()).floorCount, 0);
  await h.runtime.runBatch(); assert.equal(h.calls(), 2);
});

test('时间格式错误可单独补查，旧确认、已改正文和 API 故障不套用格式补查', async () => {
  const h = await harness({ count: 3, generate: (r, n) => n === 1 ? { textData: 'bad' } : bodyModel(r) });
  await h.runtime.runBatch();
  h.reload(); await h.runtime.refreshStatus({force:true});
  assert.equal(h.runtime.getState().canRetryTimeBody, true);
  const plan = await h.runtime.prepareHistoryPlan({ failedOnly: true });
  assert.equal(plan.floorCount,1); assert.equal(plan.apiCalls,1);
  await h.runtime.organize(plan); await h.runtime.organize(plan);
  assert.equal(h.calls(),2); assert.equal((await h.runtime.prepareHistoryPlan()).floorCount,2);
  assert.equal(h.runtime.getState().canRetryTimeBody,false);
  for (const kind of ['edit','api','repeat']) {
    const seen = [];
    const f = await harness({ count:1, generate:(r,n) => {
      seen.push(r.observations.length);
      if (kind === 'api' && n === 1) throw Object.assign(new Error(), {code:'QQJ_TIMEOUT'});
      return { textData:'bad' };
    } });
    await f.runtime.runBatch();
    if (kind === 'edit') f.chat[0].mes = raw(0,'完全改写后的正文');
    for (const i of [1,2]) {
      f.chat.push({is_user:false,mes:raw(i)},{is_user:true,mes:'继续'});
      await f.seal(); await f.runtime.runBatch();
    }
    assert.deepEqual(seen,kind === 'repeat' ? [1,2,1] : [1,1,2]);
  }
});

test('旧版正文失败记录字段被存储层重排后仍可按原范围补查一次',async()=>{
  const h=await harness({count:1,generate:(request,n)=>n===1?{textData:'bad'}:bodyModel(request)});
  await h.runtime.runBatch();
  const {head,revision}=await h.store.read(CHAT);
  const attempt=head.lastRun.failedBodyAttempts[0];
  attempt.fragments=attempt.fragments.map(row=>Object.fromEntries(Object.entries(row).reverse()));
  delete attempt.failure.output;
  await h.store.putHead(CHAT,head,revision);
  h.reload();
  const plan=await h.runtime.prepareHistoryPlan({failedOnly:true});
  assert.equal(plan.apiCalls,1);
  await h.runtime.organize(plan);
  assert.equal(h.calls(),2);
  assert.equal((await h.store.read(CHAT)).batches.length,1);
});

test('时间补查确认后改文、换档、变更代次或修改目录，均不得发送旧计划或覆盖失败记录',async()=>{
  for (const change of ['edit','switch','generation','revision']) {
    const h=await harness({count:1,generate:()=>({textData:'no-packet'})});
    await h.runtime.runBatch();
    const plan=await h.runtime.prepareHistoryPlan({failedOnly:true});
    assert.equal(plan.apiCalls,1);
    if(change==='edit'){h.chat[0].mes=raw(0,'下一段完全不同。');await h.seal();}
    if(change==='switch')h.setChat('another');
    if(change==='generation')h.source.root.narrativeGeneration='other-gen';
    if(change==='revision'){const v=await h.store.read(CHAT);await h.store.putHead(CHAT,v.head,v.revision);}
    const before=await h.store.read(CHAT);
    await h.runtime.organize(plan);
    assert.equal(h.calls(),1,change);
    assert.deepEqual(await h.store.read(CHAT),before,change);
  }
});

test('主时间响应复用统一 JSON completion parser', async () => {
  const h = await harness({ count: 1 }), source = await h.body();
  const rows = planTimeBody(source, [], { history: true }).groups[0];
  const prepared = await prepareTimeRequest(source, [], { fragments: [rows[0]] });
  const response = await compileTimeResponse({ textData: 'Here is the JSON:\n```json\n{"changes":[]}\n```' }, prepared);
  assert.deepEqual(response.changes, []);
  await assert.rejects(compileTimeResponse({ textData: '{"changes":[]} {"changes":[]}' }, prepared), error => error.code === 'QQJ_COMPLETION_JSON');
  await assert.rejects(compileTimeResponse({ textData: '{"changes":[', taskMetadata: { finishReason: 'length' } }, prepared), error => error.code === 'QQJ_OUTPUT_TRUNCATED');
});

test('无摘要/CSE正文、新NPC由真实scanner登记，独立召回和楼内参考可见，人工编辑保正文依赖',async()=>{
  const h=await harness({generate:bodyModel}); const plan=await h.runtime.prepareHistoryPlan(); assert.equal(h.calls(),0); await h.runtime.organize(plan);assert.equal(h.calls(),2);
  const stored=await h.store.read(CHAT), body=await h.body(), item=replayTimeBatches(stored.batches,body)[0];assert.equal(item.subjectName,'阿岚');assert.match(item.subjectEntityId,/^time-person-/);assert.equal(item.projection.text,'截至当前可能仍有轻微不适，未确认恢复。');
  assert.equal(h.runtime.getState().coverage.checkedFloors,2);assert.equal(h.source.floorMemories.length,0);assert.equal(h.source.entities.length,0);
  const recall={status:'ready',chatId:CHAT,headCheckpointId:'head',rootRevision:1,bodyMatchRefs:h.source.floors.map(floor=>({floorId:floor.id,assistantSeq:floor.assistantSeq})),floorMemories:[],entities:[],currentState:[],cseChanges:[],identityProjection:{},coverage:{memoryComplete:false,cseCurrent:false},bodyMatch:{visibleFloorIds:[],summaryCoveredFloorIds:[]}};
  recall.timeProjection=await h.runtime.recallProjection(recall);assert.match(recall.timeProjection.reminders[0].text,/阿岚/);
  const selected=selectRecall({source:recall,queryContext:buildRecallQueryContext({coreChat:[{is_user:true,mes:'阿岚手腕擦伤现在怎么样'}]}),contextSize:8192});assert.match(selected.injectionText,/阿岚.*手腕擦伤/);
  assert.equal(projectInlineRecallReceipt({schemaVersion:11,status:selected.status,injectionText:selected.injectionText,selectedFloors:selected.floors,selectedStates:selected.states}).timeReferenceCount,1);
  await h.runtime.editItem(item.id,{label:'人工名称'},item.observationKey);const edited=(await h.store.read(CHAT)).batches.at(-1);assert.equal(edited.dependencies[0].canonicalFingerprint,item.sourceRefs[0].canonicalFingerprint);assert.equal(h.calls(),2);
  h.reload();await h.runtime.refreshStatus();assert.equal(h.runtime.getState().trackedItems[0].label,'人工名称');
});

test('人工更正人物与当前推测写入回放、历史估计时点不变且下一请求读到新值', async () => {
  const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const h = await harness({ count: 1, generate: bodyModel });
  h.source.entities = [{ id: PERSON, entityType: 'person', recordStatus: 'active', displayName: '阿岚', aliases: [] }, { id: OTHER, entityType: 'person', recordStatus: 'active', displayName: '小禾', aliases: [] }];
  await h.runtime.authorizeHistory();
  const original = h.runtime.getState().trackedItems[0], initialStored = await h.store.read(CHAT), oldProjection = structuredClone(replayTimeBatches(initialStored.batches, await h.body())[0].projection), beforeCalls = h.calls();
  assert.equal(original.subjectEntityId, PERSON); assert.ok(oldProjection); assert.equal(original.projectionTime.date, '2026-05-01');
  await h.runtime.editItem(original.id, { subjectEntityId: OTHER }, original.observationKey);
  let stored = await h.store.read(CHAT), replayed = replayTimeBatches(stored.batches, await h.body()), edited = replayed[0];
  assert.equal(edited.subjectEntityId, OTHER); assert.equal(edited.subjectName, '小禾'); assert.deepEqual(edited.stateRefs, []);
  assert.equal(edited.projection.text, oldProjection.text, '只改人物保留原推测');
  assert.equal(edited.projection.applicableFloorId, oldProjection.applicableFloorId); assert.deepEqual(edited.projection.applicableTime, oldProjection.applicableTime);
  assert.notEqual(edited.observationKey, original.observationKey);
  assert.equal(h.runtime.getState().trackedItems[0].subjectEntityId, OTHER, '已保存状态立刻按新人物呈现');
  let prepared = await prepareTimeRequest(await h.body(), stored.batches, { currentReview: true, allowInitialProjection: true });
  assert.equal(prepared.request.trackedItems.find(item => item.id === edited.id).subjectEntityId, OTHER);
  assert.equal(prepared.request.trackedItems.find(item => item.id === edited.id).previousEstimate.text, oldProjection.text);
  assert.deepEqual(prepared.request.trackedItems.find(item => item.id === edited.id).previousEstimate.applicableTime, oldProjection.applicableTime);
  const recalled = timeRecallProjection(replayed, { entities: [{ entityId: OTHER, displayName: '小禾' }], currentState: [], identityProjection: {} }, prepared.request.currentTime);
  assert.match(recalled.reminders[0].text, /小禾/u); assert.match(recalled.reminders[0].text, new RegExp(oldProjection.text));
  const beforeSecondSignature = prepared.signature;
  await h.runtime.editItem(edited.id, { projectionText: '手腕不适有所减轻，恢复仍未确认。' }, edited.observationKey);
  stored = await h.store.read(CHAT); replayed = replayTimeBatches(stored.batches, await h.body()); edited = replayed[0];
  prepared = await prepareTimeRequest(await h.body(), stored.batches, { currentReview: true, allowInitialProjection: true });
  assert.notEqual(edited.observationKey, original.observationKey); assert.notEqual(prepared.signature, beforeSecondSignature);
  assert.equal(prepared.request.trackedItems.find(item => item.id === edited.id).previousEstimate.text, '手腕不适有所减轻，恢复仍未确认。');
  assert.deepEqual(edited.projection.applicableTime, oldProjection.applicableTime);
  await h.runtime.editItem(edited.id, { projectionText: '' }, edited.observationKey);
  stored = await h.store.read(CHAT); replayed = replayTimeBatches(stored.batches, await h.body()); edited = replayed[0];
  assert.equal(edited.projection, null, '清空当前推测后不再回放或召回旧文本'); assert.equal(h.runtime.getState().trackedItems[0].projection, null);
  prepared = await prepareTimeRequest(await h.body(), stored.batches, { currentReview: true, allowInitialProjection: true });
  assert.equal(prepared.request.trackedItems.find(item => item.id === edited.id).previousEstimate, undefined);
  assert.equal(h.calls(), beforeCalls, '人工修订不调用模型');
});

test('人工人物归属只接受现有来源、清旧CSE引用；推测编辑保留时点且归并仍完整', async () => {
  const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', currentTime = projectTime('2026-05-01 09:00');
  const reachable = { root: { chatId: CHAT }, floors: [{ id: 'floor-1', assistantSeq: 1 }], bodyTimes: new Map([['floor-1', currentTime]]),
    entities: [{ id: PERSON, entityType: 'person', recordStatus: 'active', displayName: '阿岚' }, { id: OTHER, entityType: 'person', recordStatus: 'active', displayName: '小禾' }] };
  const item = { ...rankedItem('body-item', { type: 'body', status: 'active' }), subjectName: '阿岚', observationKey: 'old-key',
    sourceRefs: [], stateRefs: [{ stateId: 'old-state', sourceFloorId: 'floor-1' }], projection: { text: '原推测', applicableTime: projectTime('2026-05-01 08:30'), applicableFloorId: 'floor-1', observationKey: 'old-key' } };
  const edited = await compileTimeEdit(item, { subjectEntityId: OTHER, projectionText: '修订推测' }, reachable, 'person-and-projection', [item]);
  assert.equal(edited.changes[0].subjectEntityId, OTHER); assert.equal(edited.changes[0].subjectName, '小禾'); assert.deepEqual(edited.changes[0].stateRefs, []);
  assert.equal(edited.changes[0].projection.text, '修订推测'); assert.deepEqual(edited.changes[0].projection.applicableTime, item.projection.applicableTime);
  assert.equal(edited.changes[0].projection.applicableFloorId, item.projection.applicableFloorId); assert.equal(edited.changes[0].projection.observationKey, edited.changes[0].observationKey);
  await assert.rejects(compileTimeEdit(item, { subjectEntityId: 'not-an-existing-person' }, reachable, 'invalid-person', [item]), /请选择已有的人物归属/u);
  await assert.rejects(compileTimeEdit(item, { projectionText: '超长'.repeat(1001) }, reachable, 'long-projection', [item]), /不能超过2000字/u);
  await assert.rejects(compileTimeEdit(item, { observation: '新的事实', projectionText: '不应附着旧估计' }, reachable, 'changed-facts', [item]), /撤销推测文字修改后/u);
  const factEdited = await compileTimeEdit(item, { observation: '新的事实' }, reachable, 'facts-only', [item]); assert.equal(factEdited.changes[0].projection, null);
  const savedTimePerson = { id: 'other-time-item', subjectEntityId: 'time-person-known', subjectName: '路人甲' };
  const reusedTimePerson = await compileTimeEdit(item, { subjectEntityId: savedTimePerson.subjectEntityId }, reachable, 'existing-time-person', [item, savedTimePerson]);
  assert.equal(reusedTimePerson.changes[0].subjectEntityId, savedTimePerson.subjectEntityId); assert.equal(reusedTimePerson.changes[0].subjectName, '路人甲');
  const primary = { ...item, id: 'primary', mergedItemIds: ['member'] }, member = { ...item, id: 'member', status: 'paused', mergedInto: 'primary' };
  await assert.rejects(compileTimeEdit(primary, { subjectEntityId: OTHER }, reachable, 'main-person', [primary, member]), /恢复追踪所有归并成员/u);
  await assert.rejects(compileTimeEdit(member, { subjectEntityId: OTHER }, reachable, 'member-person', [primary, member]), /先恢复追踪并解除归并/u);
  const detached = await compileTimeEdit(member, { status: 'active', subjectEntityId: OTHER }, reachable, 'member-detach', [primary, member]);
  assert.equal(detached.changes[0].mergedInto, null); assert.equal(detached.changes[0].subjectEntityId, OTHER); assert.deepEqual(detached.changes[0].stateRefs, []);
  assert.deepEqual(detached.changes[1].mergedItemIds, []); assert.equal(detached.changes[1].mergeDescription, null); assert.equal(detached.changes[1].projection, null);
});

test('首次开启冻结未稳定实际当前AI，不扫前楼；稳定后只从当前楼读；无AI等待第一楼',async()=>{
  const h=await harness({count:3,unstable:true});await h.runtime.runBatch();assert.equal(h.calls(),0);const head=(await h.store.read(CHAT)).head;assert.equal(head.bodyStart.floorId,null);assert.equal(head.bodyStart.hostLocator.messageIndex,4);
  h.chat.push({is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();assert.equal(h.calls(),1);const stored=await h.store.read(CHAT);assert.deepEqual(stored.batches[0].bodyReads.map(row=>row.floorId),['floor-3']);assert.equal(h.runtime.getState().coverage.checkedFloors,1);assert.equal(h.runtime.getState().coverage.startAssistantSeq,3);
  const empty=await harness({count:0});await empty.runtime.runBatch();assert.equal((await empty.store.read(CHAT)).head.bodyStart.awaitingFirst,true);empty.chat.push({is_user:false,mes:raw(0)},{is_user:true,mes:'继续'});await empty.seal();await empty.runtime.runBatch();assert.equal(empty.calls(),1);
});

test('未绑定起点先换swipe再稳定时承接正式版本，只读起点之后并持久化且不重读',async()=>{
 for(const oldIndex of [0,null]){
  const h=await harness({count:3,unstable:true}),opening=h.chat[4];
  if(oldIndex===0){opening.swipes=[opening.mes];opening.swipe_id=0;await h.seal();}
  await h.runtime.runBatch();assert.equal(h.calls(),0);const before=structuredClone((await h.store.read(CHAT)).head.bodyStart);
  assert.equal(before.floorId,null);assert.equal(before.hostLocator.selectedSwipeIndex,oldIndex);
  const original=opening.mes,currentIndex=oldIndex===0?2:1;opening.swipes=oldIndex===0?[original,'未选中的中间版本',raw(2,'新版开场：窗边的杯子留下缺口。')]:[original,raw(2,'新版开场：窗边的杯子留下缺口。')];opening.swipe_id=currentIndex;opening.mes=opening.swipes[currentIndex];
  h.chat.push({is_user:true,mes:'继续'},{is_user:false,mes:raw(3)},{is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();
  let stored=await h.store.read(CHAT);assert.equal(h.calls(),1);assert.equal(stored.head.bodyStart.floorId,'floor-3');assert.equal(stored.head.bodyStart.hostLocator.selectedSwipeIndex,currentIndex);
  assert.notEqual(stored.head.bodyStart.rawFingerprint,before.rawFingerprint);assert.deepEqual(stored.batches.flatMap(batch=>batch.bodyReads.map(row=>row.floorId)),['floor-3','floor-4']);
  const saved=structuredClone(stored);h.reload();await h.runtime.runBatch();stored=await h.store.read(CHAT);assert.equal(h.calls(),1);assert.deepEqual(stored.head.bodyStart,saved.head.bodyStart);assert.deepEqual(stored.batches,saved.batches);
  h.chat.push({is_user:false,mes:raw(4)},{is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();stored=await h.store.read(CHAT);assert.equal(h.calls(),2);assert.deepEqual(stored.batches.at(-1).bodyReads.map(row=>row.floorId),['floor-5']);
 }
});

test('旧起点已由历史补录覆盖时只修调度边界，已有batch逐字保留且只处理后续新楼',async()=>{
 const h=await harness({count:3,unstable:true}),opening=h.chat[4];opening.swipes=[opening.mes];opening.swipe_id=0;await h.seal();await h.runtime.runBatch();
 const original=structuredClone((await h.store.read(CHAT)).head.bodyStart);
 opening.swipes.push(raw(2,'另选当前版本'));opening.swipe_id=1;opening.mes=opening.swipes[1];h.chat.push({is_user:true,mes:'继续'},{is_user:false,mes:raw(3)},{is_user:true,mes:'继续'});await h.seal();
 await h.runtime.organize(await h.runtime.prepareHistoryPlan());let stored=await h.store.read(CHAT);assert.equal(h.calls(),1);assert.equal(timeBodyReads(stored.batches,await h.body()).size,4);
 await h.store.putHead(CHAT,{...stored.head,bodyStart:original},stored.revision);const legacy=await h.store.read(CHAT);h.reload();await h.runtime.runBatch();stored=await h.store.read(CHAT);
 assert.equal(h.calls(),1,'已读范围不能再次派模型');assert.equal(stored.head.bodyStart.floorId,'floor-3');assert.deepEqual(stored.head.batchIds,legacy.head.batchIds);assert.deepEqual(stored.batches,legacy.batches);
 h.chat.push({is_user:false,mes:raw(4)},{is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();stored=await h.store.read(CHAT);assert.equal(h.calls(),2);assert.deepEqual(stored.batches.at(-1).bodyReads.map(row=>row.floorId),['floor-5']);
});

test('起点swipe承接只接受同槽完整双指纹见证，保已绑定/删除/当前歧义/未稳定拒绝',async()=>{
 assert.equal(typeof timeBodyDomain.resolveReplacedTimeStart,'function');
 const h=await harness({count:1,unstable:true}),message=h.chat[0];message.swipes=[message.mes];message.swipe_id=0;await h.seal();
 const start=timeBodyStart(await h.body());message.swipes.push(raw(0,'正式新版本'));message.swipe_id=1;message.mes=message.swipes[1];h.chat.push({is_user:true,mes:'继续'});await h.seal();
 const source=await h.body(),host=h.hostAdapter.snapshot();
 const resolve=(saved=start,graph=source,current=host)=>timeBodyDomain.resolveReplacedTimeStart(saved,graph,current);
 assert.equal((await resolve())?.floorId,'floor-1');
 assert.equal(await resolve({...start,floorId:'already-bound'}),null);assert.equal(await resolve({...start,awaitingFirst:true}),null);
 assert.equal(await resolve({...start,rawFingerprint:''}),null);assert.equal(await resolve({...start,canonicalFingerprint:'changed'}),null);
 assert.equal(await resolve({...start,hostLocator:{...start.hostLocator,selectedSwipeIndex:undefined}}),null);
 for(const change of [msg=>{msg.swipes[0]='被修改的旧版本';},msg=>{msg.swipes[1]='读取后又改变的当前版本';},msg=>{delete msg.swipes;},msg=>{msg.swipe_id=0;}]){
  const changed=structuredClone(host);change(changed.chat[0]);assert.equal(await resolve(start,source,changed),null);
 }
 assert.equal(await resolve(start,{...source,bodyFloors:source.bodyFloors.map(body=>({...body,floorId:null}))}),null,'未稳定当前版本不承接');
 assert.equal(await resolve(start,{...source,bodyFloors:[...source.bodyFloors,source.bodyFloors[0]]}),null,'同槽多正式候选不猜');
 const duplicates=[1,2].map(index=>({...source.bodyFloors[0],floorId:`duplicate-${index}`,hostLocator:{messageIndex:index+1},rawFingerprint:start.rawFingerprint,canonicalFingerprint:start.canonicalFingerprint}));
 assert.equal(await resolve(start,{...source,bodyFloors:[...source.bodyFloors,...duplicates]}),null,'当前旧指纹在别处重复仍保歧义');
 const deleted=structuredClone(host);deleted.chat[0]={is_user:false,mes:raw(0,'删除后另占同号消息'),swipes:[raw(0,'别的旧版本'),message.swipes[1]],swipe_id:1};assert.equal(await resolve(start,source,deleted),null);
 const nullStart={...start,hostLocator:{...start.hostLocator,selectedSwipeIndex:null,swipeId:null}};assert.equal((await resolve(nullStart))?.floorId,'floor-1');
});

test('未绑定起点前删楼后仅凭唯一双指纹迁移并持久化，稳定后仍只从原起点开始',async()=>{
  const h=await harness({count:4,unstable:true});await h.runtime.runBatch();let stored=await h.store.read(CHAT);
  const original=structuredClone(stored.head.bodyStart);assert.equal(original.floorId,null);assert.equal(original.hostLocator.messageIndex,6);
  h.chat.splice(0,4);await h.seal();await h.runtime.runBatch();stored=await h.store.read(CHAT);
  assert.equal(h.calls(),0);assert.equal(stored.head.bodyStart.floorId,null);assert.equal(stored.head.bodyStart.hostLocator.messageIndex,2);
  assert.equal(stored.head.bodyStart.rawFingerprint,original.rawFingerprint);assert.equal(stored.head.bodyStart.canonicalFingerprint,original.canonicalFingerprint);
  h.reload();await h.runtime.refreshStatus();assert.equal((await h.store.read(CHAT)).head.bodyStart.hostLocator.messageIndex,2,'重载读回迁移后位置');
  h.chat.push({is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();stored=await h.store.read(CHAT);
  assert.equal(h.calls(),1);assert.equal(stored.head.bodyStart.floorId,'floor-2');assert.equal(stored.head.bodyStart.hostLocator.messageIndex,2);
  assert.deepEqual(stored.batches[0].bodyReads.map(row=>row.floorId),['floor-2'],'起点前仍存在的稳定楼不得补扫');assert.equal(h.runtime.getState().coverage.startAssistantSeq,2);
});

test('未绑定起点移位只接受非空且唯一的raw与canonical双精确命中',()=>{
  const body=(messageIndex,rawFingerprint='raw',canonicalFingerprint='canonical',floorId=null)=>({floorId,hostLocator:{messageIndex,swipeId:0},rawFingerprint,canonicalFingerprint,assistantSeq:messageIndex+1});
  const start={floorId:null,hostLocator:{messageIndex:9,swipeId:0},rawFingerprint:'raw',canonicalFingerprint:'canonical'};
  assert.equal(resolveTimeStart(start,{bodyFloors:[body(2)]})?.hostLocator.messageIndex,2);
  assert.equal(resolveTimeStart(start,{bodyFloors:[body(2),body(3)]}),null,'重复双指纹不猜');
  assert.equal(resolveTimeStart(start,{bodyFloors:[body(2,'changed','canonical')]}),null,'raw变化不恢复');
  assert.equal(resolveTimeStart(start,{bodyFloors:[body(2,'raw','changed')]}),null,'canonical变化不恢复');
  assert.equal(resolveTimeStart({...start,rawFingerprint:''},{bodyFloors:[body(2,'','canonical')]}),null,'空指纹不恢复');
  assert.equal(resolveTimeStart({...start,floorId:'bound'},{bodyFloors:[body(2,'raw','canonical','other')]}),null,'已绑定起点只按floorId，不回退指纹');
});

test('打开与取消计划零API零标记，默认当前追踪不是历史授权；关闭重开保范围',async()=>{
  const h=await harness({count:4});await h.runtime.refreshStatus();assert.equal(h.calls(),0);assert.equal((await h.store.read(CHAT)).head,null);
  const preview=await h.runtime.prepareHistoryPlan();assert.equal(preview.floorCount,4);assert.equal(h.calls(),0);assert.equal((await h.store.read(CHAT)).head,null);
  await h.runtime.runBatch();assert.equal(h.calls(),1);assert.deepEqual((await h.store.read(CHAT)).batches[0].bodyReads.map(row=>row.floorId),['floor-4']);h.setEnabled(false);await h.runtime.stop();h.setEnabled(true);await h.runtime.runBatch();assert.equal(h.calls(),1);
});

test('20楼和完整预算、长楼分片、空成功留痕、第二批失败只补剩余范围',async()=>{
  const h=await harness({count:25,generate:(_,calls)=>{if(calls===2)throw new Error('synthetic');return {changes:[]};}});
  let plan=await h.runtime.prepareHistoryPlan();assert.ok(plan.groups.every(group=>new Set(group.map(row=>row.floorId)).size<=20));assert.ok(plan.batchCount>=2);await h.runtime.organize(plan);
  let stored=await h.store.read(CHAT);assert.equal(stored.batches.length,1);assert.equal(stored.batches[0].changes.length,0);plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.floorCount,25-stored.batches[0].bodyReads.length);await h.runtime.organize(plan);assert.equal((await h.runtime.prepareHistoryPlan()).floorCount,0);
  const long=await harness({count:1});long.chat[0].mes=raw(0,'阿岚观察。\n'+ '长正文。'.repeat(20000));await long.seal();plan=await long.runtime.prepareHistoryPlan();assert.ok(plan.groups.length>1);assert.ok(plan.groups.flat().every(row=>row.to-row.from<row.totalCharacters));
  await long.runtime.organize(plan);stored=await long.store.read(CHAT);const reads=timeBodyReads(stored.batches,await long.body()).get('floor-1').sort((a,b)=>a.from-b.from);assert.equal(reads[0].from,0);assert.equal(reads.at(-1).to,reads[0].totalCharacters);assert.equal(long.runtime.getState().coverage.checkedFloors,1);assert.equal((await long.runtime.prepareHistoryPlan()).apiCalls,0);
});

test('60000完整输入预算优先整楼合批，辅助长材料按剩余空间且无旧字符上限',async()=>{
  assert.equal(TIME_INPUT_TOKENS,60000);
  const h=await harness({count:4});
  for(let i=0;i<4;i++) h.chat[i*2].mes=raw(i,'阿岚观察。\n'+'正文'.repeat(3000));
  await h.seal();const source=await h.body();
  source.entities=[{id:PERSON,entityType:'person',displayName:'阿岚',aliases:['冗长辅助材料'.repeat(10000)]}];
  source.floorMemories=source.floors.map(floor=>({id:`memory-${floor.id}`,floorId:floor.id,recordStatus:'active',summary:{effectiveSource:'user',userText:'辅助摘要'.repeat(10000)}}));
  const plan=planTimeBody(source,[],{history:true});assert.equal(plan.batchCount,1);assert.equal(plan.groups[0].length,4);
  for(const row of plan.groups[0]) {assert.equal(row.from,0);assert.equal(row.to,row.totalCharacters);}
  const prepared=await prepareTimeRequest(source,[],{fragments:plan.groups[0]});
  assert.ok(estimateTimeRequestTokens(prepared.request,TIME_SYSTEM_PROMPT)<=TIME_INPUT_TOKENS);
  assert.deepEqual(prepared.request.observations.map(row=>row.description), source.bodyFloors.map((row,index)=>index === 0 ? row.content : `前置USER[0]：\n继续\nAI正文：\n${row.content.slice('继续\n'.length)}`));
  const ascii=await harness({count:1});ascii.chat[0].mes=raw(0,'A'.repeat(90000));await ascii.seal();
  const asciiSource=await ascii.body(),asciiPlan=planTimeBody(asciiSource,[],{history:true});assert.equal(asciiPlan.batchCount,1);assert.equal(asciiPlan.groups[0][0].to,90000);
  const asciiRequest=await prepareTimeRequest(asciiSource,[],{fragments:asciiPlan.groups[0]});assert.ok(serializeTimeRequest(asciiRequest.request).length>24000);assert.ok(estimateTimeRequestTokens(asciiRequest.request,TIME_SYSTEM_PROMPT)<=TIME_INPUT_TOKENS);
});

test('超长单楼在长元数据下完整分片，每批实际request不超完整预算、区间无漏无重',async()=>{
  const h=await harness({count:1});h.chat[0].mes=raw(0,('超长完整正文。\n').repeat(10000));await h.seal();
  const source=await h.body();source.root.chatId='长聊天身份'.repeat(1000);
  source.bodyFloors[0].rawFingerprint='长元数据'.repeat(1000);source.bodyFloors[0].timeSourceFingerprint='长时间元数据'.repeat(1000);
  const plan=planTimeBody(source,[],{history:true});assert.ok(plan.batchCount>1);
  const rows=plan.groups.flat();let cursor=0;for(const row of rows){assert.equal(row.from,cursor);cursor=row.to;assert.equal(row.description,source.bodyFloors[0].content.slice(row.from,row.to));}
  assert.equal(cursor,source.bodyFloors[0].content.length);
  for(const group of plan.groups){const prepared=await prepareTimeRequest(source,[],{fragments:group});assert.ok(estimateTimeRequestTokens(prepared.request,TIME_SYSTEM_PROMPT)<=TIME_INPUT_TOKENS);}
});

test('已确认范围不被新楼扩展；摘要/CSE普通root推进不丢批；正文或身份变化迟到不写',async()=>{
  for(const change of ['head','body','chat']){
    let release,started;const wait=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);const h=await harness({generate:async()=>{started();await gate;return {changes:[]};}});
    const plan=await h.runtime.prepareHistoryPlan(), run=h.runtime.organize(plan);await wait;
    if(change==='head')h.source.root.headCheckpointId='new-summary-head';if(change==='body')h.chat[0].mes+='正文真的改了';if(change==='chat')h.setChat('other');release();await run;assert.equal((await h.store.read(CHAT)).batches.length,change==='head'?1:0,change);
  }
  const h=await harness({count:2});const plan=await h.runtime.prepareHistoryPlan();h.chat.push({is_user:false,mes:raw(2)},{is_user:true,mes:'继续'});await h.seal();await h.runtime.organize(plan);assert.equal(h.calls(),plan.bodyBatchCount);assert.equal((await h.runtime.prepareHistoryPlan()).floorCount,1);
});

test('正文实际时间从raw自定义参考/嵌套保留取，不补现实年份；每批截止不是历史未来末楼',async()=>{
  const h=await harness({count:22,tags:'SceneTime',sanitizer:{keepTags:['keep']}});h.chat[0].mes='<outer><keep>阿岚受伤。</keep></outer><SceneTime>5月10日 08:00 → 5月11日 09:00</SceneTime>';await h.seal();const source=await h.body();assert.match(source.bodyFloors[0].content,/阿岚/);assert.equal(source.bodyFloors[0].observationTime.monthDay,11);assert.equal(source.bodyFloors[0].observationTime.year,null);
  const plan=await h.runtime.prepareHistoryPlan();const first=await prepareTimeRequest(source,[],{fragments:plan.groups[0]});assert.deepEqual(first.request.currentTime,plan.groups[0].at(-1).observationTime);assert.notEqual(first.request.currentTime.date,source.bodyFloors.at(-1).observationTime.date);
});

test('旧schema正常回放但coverage0；普通正文版本变化不撤回已存批次；人工旧材料不覆盖而新事实可更新',async()=>{
  const h=await harness({count:2});h.source.entities=[{id:PERSON,entityType:'person',displayName:'阿岚',aliases:[]}];const source=await h.body(),plan=planTimeBody(source,[],{history:true}),prepared=await prepareTimeRequest(source,[],{fragments:plan.groups[0]});
  const initial=await compileTimeResponse(bodyModel(prepared.request,{subjectEntityId:PERSON,type:'cycle',periodDays:28,progression:''}),prepared);
  const manual=await compileTimeEdit(initial.changes[0],{label:'人工名称',periodDays:5,status:'cancelled'},source,'manual');
  const same=await prepareTimeRequest(source,[initial,manual],{fragments:plan.groups[0]});const updated=await compileTimeResponse(bodyModel(same.request,{subjectEntityId:PERSON,itemId:manual.changes[0].id,type:'cycle',periodDays:28,label:'模型旧名',status:'active',progression:''}),same);
  assert.equal(updated.changes[0].label,'人工名称');assert.equal(updated.changes[0].periodDays,5);assert.equal(updated.changes[0].status,'cancelled');
  const newer=await prepareTimeRequest(source,[initial,manual],{fragments:[plan.groups[0][1]]});const fresh=await compileTimeResponse(bodyModel(newer.request,{subjectEntityId:PERSON,itemId:manual.changes[0].id,type:'cycle',periodDays:28,label:'新观察',progression:''}),newer);assert.equal(fresh.changes[0].label,'新观察');assert.equal(fresh.changes[0].previousObservationKey,manual.changes[0].observationKey);
  const legacy={...structuredClone(initial),dependencies:[{floorId:'floor-1',memoryId:'memory-1'}],bodyReads:undefined};const legacySource={...source,floorMemories:[{id:'memory-1',floorId:'floor-1',recordStatus:'active'}]};assert.equal(replayTimeBatches([legacy],legacySource).length,1);assert.equal(timeBodyReads([legacy],legacySource).size,0);
  assert.equal(replayTimeBatches([{...initial,dependencies:[{floorId:'missing-floor'}]}],source).length,0);const changed=structuredClone(source);changed.floors[0].canonicalFingerprint='wrong';assert.equal(replayTimeBatches([initial],changed).length,1);
  const relative={...manual.changes[0],observationTime:projectTime('次日',projectTime('2026-05-10')),occurrenceTime:projectTime('昨天',projectTime('2026-05-11'))};const renamed=(await compileTimeEdit(relative,{label:'仅更名'},source,'rename')).changes[0];assert.deepEqual(renamed.observationTime,relative.observationTime);assert.deepEqual(renamed.occurrenceTime,relative.occurrenceTime);
});

test('完整旧楼按保存时覆盖封存；partial 同版续读、改版自动跳过而人工从新版零起',async()=>{
  const h=await harness({count:2}), source=await h.body(), all=planTimeBody(source,[],{history:true}).groups.flat();
  const prepared=await prepareTimeRequest(source,[],{fragments:[all[0]]}), completed=await compileTimeResponse({changes:[]},prepared);
  const oldBody=source.bodyFloors[0], changed=structuredClone(source), changedBody=changed.bodyFloors[0];
  changedBody.content=`${changedBody.content} 新增长度`; changedBody.canonicalFingerprint='canonical-edited'; changedBody.timeSourceFingerprint='clock-edited';
  changed.floors[0].canonicalFingerprint='canonical-edited'; changed.floors[0].timeSourceFingerprint='clock-edited';
  let plan=planTimeBody(changed,[completed],{history:false});
  assert.equal(plan.checkedFloors,1,'原楼完整覆盖依据保存在旧 totalCharacters');
  assert.equal(plan.groups.flat().some(row=>row.floorId===oldBody.floorId),false,'完整旧楼编辑不重新读取');
  plan=planTimeBody(changed,[completed],{history:true});
  assert.equal(plan.groups.flat().find(row=>row.floorId===oldBody.floorId).from,0,'明确人工补查允许按新版从零重读');

  const partial={...completed,id:'partial-old-version',bodyReads:[{...completed.bodyReads[0],from:0,to:Math.max(5,Math.floor(completed.bodyReads[0].to/2))}],status:'partial'};
  const unchangedPlan=planTimeBody(source,[partial],{history:true});
  const sameVersion=unchangedPlan.groups.flat().find(row=>row.floorId===oldBody.floorId);
  assert.equal(sameVersion.from,partial.bodyReads[0].to,'同版本 partial 从已读区间后继续');
  plan=planTimeBody(changed,[partial],{history:false});
  assert.equal(plan.groups.flat().some(row=>row.floorId===oldBody.floorId),false,'自动流程不把旧 partial 接到新正文');
  plan=planTimeBody(changed,[partial],{history:true});
  const manualVersion=plan.groups.flat().find(row=>row.floorId===oldBody.floorId);
  assert.equal(manualVersion.from,0,'明确补查按新版正文从零开始');
});

test('时间戳提醒指纹只覆盖 QQJ/SDC/myknots 注释和已配置成对标签内容',async()=>{
  const base='前文标点，变句号。<!-- QQJ-start | date=2026-05-01 | weekday=周一 | time=08:00 --><!-- QQJ-end | date=2026-05-01 | weekday=周一 | time=09:00 -->'
    +'<!-- SDC-start | date=2026-05-01 | weekday=周一 | time=08:00 --><!-- SDC-end | date=2026-05-01 | weekday=周一 | time=09:00 -->'
    +'<!-- myknots-start | date=2026-05-01 | weekday=周一 | time=08:00 --><!-- myknots-end | date=2026-05-01 | weekday=周一 | time=09:00 -->'
    +'<bbsstart>5月1日 周一 08:00</bbsstart><bbs_start>2026年5月1日 08:00</bbs_start><bbs_end>2026年5月1日 09:00</bbs_end><unknown>不观察</unknown>';
  const fingerprint=await clockContentFingerprint(base,'bbsstart');
  assert.equal(await clockContentFingerprint(base.replace('前文标点，','前文标点。'),'bbsstart'),fingerprint,'标签外普通正文不触发');
  for(const changed of [base.replace('weekday=周一','weekday=周二'),base.replace('<bbsstart>5月1日 周一 08:00','<bbsstart>5月1日 周一 09:00'),base.replace('<bbs_end>2026年5月1日 09:00','<bbs_end>2026年5月1日 10:00'),base.replace('SDC-start | date=2026-05-01','SDC-start | date=2026-05-02'),base.replace('myknots-start | date=2026-05-01','myknots-start | date=2026-05-02'),base.replace('QQJ-start | date=2026-05-01','QQJ-start | date=2026-05-02')]) {
    assert.notEqual(await clockContentFingerprint(changed,'bbsstart'),fingerprint);
  }
  assert.equal(await clockContentFingerprint(base.replace('<unknown>不观察</unknown>','<unknown>改了也不观察</unknown>'),'bbsstart'),fingerprint);
  assert.equal(await clockContentFingerprint(base.replace('5月1日 周一 08:00','5月1日 周一 09:00'),'未配置标签'),await clockContentFingerprint(base,'未配置标签'));
  assert.notEqual(await clockContentFingerprint('<bbsstart>周一<br>08:00</bbsstart>','bbsstart'),await clockContentFingerprint('<bbsstart>周一08:00</bbsstart>','bbsstart'),'br 的换行需进入时间戳见证');
  assert.equal(await clockContentFingerprint('<bbsstart>周一<br>08:00</bbsstart>','bbsstart'),await clockContentFingerprint('<bbsstart>周一\n08:00</bbsstart>','bbsstart'),'指纹换行归一与解析器一致');
});

test('同楼实时戳优先于旧模型currentTime，时间事项与召回随新锚更新',async()=>{
  const h=await harness({count:2,generate:request=>request.currentReview?reviewModel(request):bodyModel(request)});
  await h.runtime.authorizeHistory();
  const stored=await h.store.read(CHAT), source=await h.body(), oldFloor=source.bodyFloors[0];
  const oldRead=planTimeBody(source,[],{history:true}).groups.flat().find(row=>row.floorId===oldFloor.floorId);
  const prepared=await prepareTimeRequest(source,stored.batches,{fragments:[oldRead]});
  const lateOldBatch=await compileTimeResponse({changes:[]},prepared,stored.batches);
  await saveTimeBatch(h,lateOldBatch);
  const currentBatch=stored.batches.findLast(batch=>!batch.manualEdit&&batch.cutoffFloorId==='floor-2');
  assert.ok(currentBatch?.currentTime);
  const beforeItem=h.runtime.getState().trackedItems[0];
  h.chat[2].mes=h.chat[2].mes.replaceAll('date=2026-05-02','date=2026-06-02');await h.seal();
  await h.runtime.refreshStatus({force:true});
  const afterItem=h.runtime.getState().trackedItems[0];
  assert.equal(afterItem.id,beforeItem.id,'正文时钟刷新不替换既有时间事项');
  const recall={status:'ready',chatId:CHAT,headCheckpointId:'head',rootRevision:1,bodyMatchRefs:h.source.floors.map(floor=>({floorId:floor.id,assistantSeq:floor.assistantSeq})),floorMemories:[],entities:[],currentState:[],cseChanges:[],identityProjection:{}};
  const projection=await h.runtime.recallProjection(recall);
  assert.equal(projection.currentTime.date,'2026-06-02');
  assert.equal(projection.currentTime.clock,'09:00');
  assert.notDeepEqual(projection.currentTime,currentBatch.currentTime);
});

test('普通旧正文编辑不提醒；时间戳内容改变只显示提醒、不调用模型，恢复原文自动清除',async()=>{
  const h=await harness({count:1});await h.runtime.authorizeHistory();assert.equal(h.calls(),1);
  await h.runtime.refreshStatus({force:true});assert.equal(h.runtime.getState().clockContentChanged,false);
  const initial=h.chat[0].mes;
  h.chat[0].mes=initial.replace('仍疼痛。','仍疼痛！');await h.seal();await h.runtime.refreshStatus({force:true});
  await h.runtime.runBatch();assert.equal(h.runtime.getState().clockContentChanged,false);assert.equal(h.calls(),1);
  h.chat[0].mes=h.chat[0].mes.replace('weekday=周一','weekday=周二');await h.seal();await h.runtime.refreshStatus({force:true});await h.runtime.runBatch();
  assert.equal(h.runtime.getState().clockContentChanged,true);assert.equal(h.calls(),1);assert.equal(h.runtime.getState().coverage.checkedFloors,1);
  h.chat[0].mes=initial;await h.seal();await h.runtime.refreshStatus({force:true});
  assert.equal(h.runtime.getState().clockContentChanged,false);assert.equal(h.calls(),1);
});

test('旧楼时间戳改动只提示，不撤回已保存推测、当前评估或自动调用',async()=>{
  const h=await harness({count:1,generate:request=>request.currentReview?reviewModel(request):bodyModel(request,{progression:''})});
  await h.runtime.authorizeHistory();assert.equal(h.calls(),2);
  const before=h.runtime.getState().trackedItems[0],stored=await h.store.read(CHAT),attempt=structuredClone(stored.head.currentReviewAttempt);
  h.chat[0].mes=h.chat[0].mes.replace('weekday=周一','weekday=周二');await h.seal();await h.runtime.runBatch();await h.runtime.refreshStatus({force:true});
  const after=h.runtime.getState().trackedItems[0],latest=await h.store.read(CHAT);
  assert.equal(h.calls(),2);assert.equal(after.projection,before.projection);assert.equal(after.assessmentReason,before.assessmentReason);
  assert.deepEqual(latest.head.currentReviewAttempt,attempt);assert.equal(h.runtime.getState().clockContentChanged,true);
});

test('后续新楼更新旧事项时，提交校验比较发起时的旧楼正文见证',async()=>{
  const h=await harness({count:1,generate:(request,calls)=>request.currentReview?reviewModel(request):calls===1?bodyModel(request,{progression:''}):bodyModel(request,{itemId:request.trackedItems[0]?.id,sourceKeys:[],subjectEntityId:request.trackedItems[0]?.subjectEntityId,label:request.trackedItems[0]?.label,observation:request.trackedItems[0]?.observation,type:request.trackedItems[0]?.type,status:'active',periodDays:request.trackedItems[0]?.periodDays,progression:''})});
  await h.runtime.authorizeHistory();assert.equal(h.calls(),2);
  h.chat[0].mes=h.chat[0].mes.replace('仍疼痛。','仍疼痛！');await h.seal();
  h.chat.push({is_user:false,mes:raw(1,'阿岚仍有新的手腕观察。')},{is_user:true,mes:'继续'});await h.seal();
  await h.runtime.runBatch();const stored=await h.store.read(CHAT);
  assert.equal(h.calls(),3);assert.equal(stored.batches.at(-1).cutoffFloorId,'floor-2');
  assert.ok(stored.batches.at(-1).dependencies.some(ref=>ref.floorId==='floor-1'&&ref.canonicalFingerprint),'旧事项历史来源继续保留审计指纹');
  assert.equal(replayTimeBatches(stored.batches,await h.body()).length,1);
});

test('分支仅有效前缀canonical、空changes成功覆盖；二次分支去manual断链不记checked，删尾与正文改动仅失效相关批',async()=>{
  const h=await harness({count:3});const source=await h.body(), groups=planTimeBody(source,[],{history:true}).groups[0];const batches=[];
  for(const fragment of groups){const prepared=await prepareTimeRequest(source,batches,{fragments:[fragment]});const batch=await compileTimeResponse({changes:[]},prepared,batches);batches.push(batch);await h.store.putBatch(CHAT,batch);}
  await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:batches.map(batch=>batch.id),bodyStart:{floorId:'floor-1'}},0);
  await h.store.copyPrefix(CHAT,'child',h.source.floors.slice(0,2));const child=await h.store.read('child');assert.equal(child.batches.length,2);assert.equal(child.head.bodyStart.floorId,'floor-1');assert.equal(timeBodyReads(child.batches,{...source,floors:source.floors.slice(0,2)}).size,2);
  await h.store.copyPrefix('child','empty',[]);assert.equal((await h.store.read('empty')).batches.length,0);assert.equal((await h.store.read('empty')).head.lastAttemptTime,null);
  const changed=structuredClone(source);changed.floors[1].canonicalFingerprint='changed';assert.equal(timeBodyReads(batches,changed).size,3);
  const broken={...batches[1],changes:[{id:'missing-old',observationKey:'new',previousObservationKey:'manual-removed'}]};assert.equal(timeBodyReads([batches[0],broken],source).has('floor-2'),false);
});

test('完全重构单独授权全历史且CSE缺口不gate；无未读正文显式补算机会，成功同key仅一次，人工编辑重开',async()=>{
  const h=await harness({count:3});await h.runtime.authorizeHistory();assert.equal(h.runtime.getState().coverage.checkedFloors,3);
  const itemHost=await harness({count:2,generate:request=>request.currentReview?reviewModel(request):bodyModel(request,{progression:''})});await itemHost.runtime.organize(await itemHost.runtime.prepareHistoryPlan());let plan=await itemHost.runtime.prepareHistoryPlan();assert.equal(plan.apiCalls,0);
  const item=itemHost.runtime.getState().trackedItems[0];await itemHost.runtime.editItem(item.id,{label:'新人工名'},item.observationKey);assert.equal((await itemHost.runtime.prepareHistoryPlan()).apiCalls,1);
  const text=await readFile(new URL('../index.js',import.meta.url),'utf8');assert.match(text,/generateTimeTask: taskRouter.generateRecallTask/);assert.doesNotMatch(text,/onMemoryBatchCommitted:.*timeRuntime/);
});

test('同楼分片两个新伤独立；继承NPC旧键沿显式itemId更新，后续实体同名不迁移旧链',async()=>{
  const h=await harness({count:1});const source=await h.body(), rows=planTimeBody(source,[],{history:true}).groups[0];let prepared=await prepareTimeRequest(source,[],{fragments:rows});const first=await compileTimeResponse(bodyModel(prepared.request,{progression:''}),prepared);
  prepared=await prepareTimeRequest(source,[first],{fragments:rows});const second=await compileTimeResponse(bodyModel(prepared.request,{label:'膝盖新伤',observation:'膝盖新伤',occurrenceTime:'今天',progression:''}),prepared);assert.notEqual(second.changes[0].id,first.changes[0].id);assert.equal(replayTimeBatches([first,second],source).length,2);
  const inherited={...source,root:{...source.root,chatId:'child'}};prepared=await prepareTimeRequest(inherited,[first],{fragments:rows});const update=await compileTimeResponse(bodyModel(prepared.request,{itemId:first.changes[0].id,progression:''}),prepared);assert.equal(update.changes[0].subjectEntityId,first.changes[0].subjectEntityId);assert.equal(update.changes[0].previousObservationKey,first.changes[0].observationKey);
  inherited.entities=[{id:PERSON,entityType:'person',displayName:'阿岚',aliases:[]},{id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',entityType:'person',displayName:'阿岚',aliases:[]}];prepared=await prepareTimeRequest(inherited,[first],{fragments:rows});const appeared=await compileTimeResponse(bodyModel(prepared.request,{subjectEntityId:PERSON,itemId:first.changes[0].id,progression:''}),prepared);assert.equal(appeared.changes[0].subjectEntityId,first.changes[0].subjectEntityId);
});

test('人物目录同名由有效ID消歧；无ID或ID姓名相悖单项隔离并保合法项',async()=>{
  const h=await harness({count:1}),source=await h.body(),other='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  source.entities=[{id:PERSON,entityType:'person',displayName:'阿岚',aliases:['小岚']},{id:other,entityType:'person',displayName:'阿岚',aliases:['阿夏']}];
  const rows=planTimeBody(source,[],{history:true}).groups[0],prepared=await prepareTimeRequest(source,[],{fragments:rows});
  const change=patch=>bodyModel(prepared.request,{progression:'',...patch}).changes[0];
  const validPerson=change({subjectEntityId:PERSON,subjectName:'阿岚',label:'甲方事项'});
  const ambiguous=change({subjectEntityId:null,subjectName:'阿岚',label:'姓名歧义事项'});
  const validOther=change({subjectEntityId:other,subjectName:'阿岚',label:'乙方事项'});
  const conflicting=change({subjectEntityId:PERSON,subjectName:'阿夏',label:'身份冲突事项'});
  const partial=await compileTimeResponse({changes:[validPerson,ambiguous,validOther,conflicting]},prepared);
  assert.equal(partial.status,'partial');assert.deepEqual(partial.changes.map(item=>item.subjectEntityId),[PERSON,other]);assert.deepEqual(partial.itemErrors,[{index:2,reason:'时间事项人物归属不明确。'},{index:4,reason:'时间事项人物归属不明确。'}]);assert.deepEqual(partial.bodyReads,[]);
  await assert.rejects(compileTimeResponse({changes:[ambiguous]},prepared),error=>error.code==='QQJ_TIME_INVALID'&&error.itemErrors[0].reason==='时间事项人物归属不明确。');
});

test('实际召回API resolver接线，时间一批只走recall配置，不读摘要或analysis配置',async()=>{
  const {createTaskRouter}=await import('../src/api-routing.js');let recall=0,utility=0,analysis=0;const router=createTaskRouter({resolver:{resolve:()=>{analysis++;return{kind:'independent',config:{model:'analysis'}};},resolveUtility:()=>{utility++;return{kind:'independent',config:{model:'summary'}};},resolveRecall:()=>{recall++;return{kind:'independent',config:{model:'light-recall'}};}},compactClient:{generateTask:async task=>{assert.equal(task.config.model,'light-recall');return {jsonData:{changes:[]}};}}});
  const h=await harness({generate:(_,__,task)=>router.generateRecallTask(task)});await h.runtime.organize(await h.runtime.prepareHistoryPlan());assert.equal(recall,1);assert.equal(utility,0);assert.equal(analysis,0);
});

test('停止在途零迟到batch，恢复只剩未读；旧key/空字段拒绝，保存head失败旧项保留且可重试，宿主UUID无需原生randomUUID',async()=>{
  let started,release;const begun=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);const h=await harness({generate:async()=>{started();await gate;return {changes:[]};}});const run=h.runtime.organize(await h.runtime.prepareHistoryPlan());await begun;const stopping=h.runtime.stop();release();await Promise.all([run,stopping]);assert.equal((await h.store.read(CHAT)).batches.length,0);assert.equal((await h.runtime.prepareHistoryPlan()).floorCount,2);
  const f=await harness({generate:bodyModel});await f.runtime.organize(await f.runtime.prepareHistoryPlan());const item=f.runtime.getState().trackedItems[0];await assert.rejects(f.runtime.editItem(item.id,{label:''},item.observationKey));await assert.rejects(f.runtime.editItem(item.id,{status:'paused'},'old-key'));
  let fail=true;const original=f.back.client.put;f.back.client.put=async(c,id,...args)=>{if(id==='v3-time-head'&&fail){fail=false;throw new Error('synthetic head failure');}return original(c,id,...args);};
  await assert.rejects(f.runtime.editItem(item.id,{label:'未写入'},item.observationKey));assert.equal(replayTimeBatches((await f.store.read(CHAT)).batches,await f.body())[0].label,item.label);
  const originalCrypto=globalThis.crypto;Object.defineProperty(globalThis,'crypto',{configurable:true,value:{subtle:originalCrypto.subtle}});try{await f.runtime.editItem(item.id,{label:'宿主UUID保存'},item.observationKey);}finally{Object.defineProperty(globalThis,'crypto',{configurable:true,value:originalCrypto});}
  assert.equal(f.runtime.getState().trackedItems[0].label,'宿主UUID保存');assert.equal(f.calls(),2);
});

test('正文canonical不变但raw时间注释在途改动拒绝；补算空fragment同样冻结当前时间见证；历史授权完成后新楼继续',async()=>{
  for(const supplement of [false,true]){
    let release,started;let phase='initial';const begun=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
    const h=await harness({generate:async request=>{if(phase==='initial')return bodyModel(request,{progression:''});started();await gate;return {changes:[]};}});
    if(supplement)await h.runtime.organize(await h.runtime.prepareHistoryPlan());phase='deferred';const before=await h.store.read(CHAT),plan=await h.runtime.prepareHistoryPlan(),run=h.runtime.organize(plan);await begun;
    const target=supplement?h.chat[2]:h.chat[0],canonical=(await h.body()).bodyFloors[supplement?1:0].canonicalFingerprint;target.mes=target.mes.replaceAll('2026-05-','2026-06-');assert.equal((await h.body()).bodyFloors[supplement?1:0].canonicalFingerprint,canonical);release();await run;assert.equal((await h.store.read(CHAT)).batches.length,before.batches.length);
  }
  const h=await harness({count:2});await h.runtime.authorizeHistory();assert.equal(h.calls(),1);h.chat.push({is_user:false,mes:raw(2)},{is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();assert.equal(h.calls(),2);assert.equal(h.runtime.getState().coverage.checkedFloors,3);
});

test('来源ready且memory短sync自动照正文处理，无第二ready也不等CSE；关闭重开不join旧epoch启动读',async()=>{
  const h=await harness({count:1});h.setSync('syncing');const callbacks=new Set();h.runtime.bind({foundationRuntime:{subscribe:listener=>callbacks.add(listener)}});for(const callback of callbacks)callback({status:'ready'});await h.runtime.runBatch();assert.equal(h.calls(),1);h.setSync('idle');assert.equal(h.runtime.getState().trackedItems.length,0);
  const f=await harness({count:1});let release,started,first=true;const begun=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve),original=f.back.client.get;f.back.client.get=async(c,id)=>{if(id==='v3-time-head'&&first){first=false;started();await gate;}return original(c,id);};
  const old=f.runtime.runBatch();await begun;await f.runtime.stop();await f.runtime.runBatch();assert.equal(f.calls(),1);const written=JSON.stringify([...f.back.records]);release();await old;assert.equal(f.calls(),1);assert.equal(JSON.stringify([...f.back.records]),written);
});

test('仅正文时间标签修正使覆盖待补，原观察和人工字段/key不丢；重查成功恢复覆盖，无关排版不重查；分支现时间再核',async()=>{
  let model;const h=await harness({count:2,generate:request=>request.currentReview?reviewModel(request):model?bodyModel(request,{subjectEntityId:model.subjectEntityId,itemId:null,type:'cycle',periodDays:28,label:'手腕擦伤',status:'active',progression:''}):bodyModel(request,{type:'cycle',periodDays:28,progression:''})});
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());let item=h.runtime.getState().trackedItems[0];await h.runtime.editItem(item.id,{label:'人工名称',periodDays:5,status:'cancelled'},item.observationKey);model=(await h.store.read(CHAT)).batches.at(-1).changes[0];const oldKey=model.observationKey;
  h.chat[0].mes=h.chat[0].mes.replaceAll('2026-05-','2026-06-');let plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.floorCount,1);assert.equal(replayTimeBatches((await h.store.read(CHAT)).batches,await h.body())[0].observationKey,oldKey);await h.runtime.organize(plan);item=replayTimeBatches((await h.store.read(CHAT)).batches,await h.body())[0];assert.equal(item.observationKey,oldKey);assert.equal(item.label,'人工名称');assert.equal(item.periodDays,5);assert.equal(item.status,'cancelled');assert.equal((await h.runtime.prepareHistoryPlan()).floorCount,0);
  const collisionPrepared=await prepareTimeRequest(await h.body(),(await h.store.read(CHAT)).batches,{fragments:plan.groups[0]});collisionPrepared.request.trackedItems=[];collisionPrepared.trackedRecords=[];
  const budgetOmitted=await compileTimeResponse(bodyModel(collisionPrepared.request,{itemId:null,type:'cycle',periodDays:28,label:'手腕擦伤',status:'active',progression:''}),collisionPrepared);assert.equal(budgetOmitted.changes[0].observationKey,oldKey);assert.equal(budgetOmitted.changes[0].status,'cancelled');
  h.chat[0].mes+='<!-- layout-only -->';assert.equal((await h.runtime.prepareHistoryPlan()).floorCount,0);
  await h.store.copyPrefix(CHAT,'child',h.source.floors);const copied=await h.store.read('child'),body=await h.body();assert.equal(timeBodyReads(copied.batches,body).size,2);body.floors[0].timeSourceFingerprint='different-child-clock';assert.equal(timeBodyReads(copied.batches,body).has('floor-1'),true);
});

test('确认停留期间当前楼已被自动成功读过，原冻结历史计划只发尚未读片段，不重复付费检查',async()=>{
  const received=[];const h=await harness({count:2,generate:request=>{received.push(request.observations.map(row=>row.floorId));return {changes:[]};}});const plan=await h.runtime.prepareHistoryPlan();await h.runtime.runBatch();assert.deepEqual(received[0],['floor-2']);await h.runtime.organize(plan);assert.deepEqual(received[1],['floor-1']);assert.equal((await h.runtime.prepareHistoryPlan()).apiCalls,0);
});

test('无新观察推算不能复活人工停止项或改名称周期；明确local旧itemId可省姓名仍沿旧主体',async()=>{
  const h=await harness({count:2}),source=await h.body(),rows=planTimeBody(source,[],{history:true}).groups[0],prepared=await prepareTimeRequest(source,[],{fragments:rows});const initial=await compileTimeResponse(bodyModel(prepared.request,{type:'cycle',periodDays:28,progression:''}),prepared),manual=await compileTimeEdit(initial.changes[0],{label:'人工名称',periodDays:5,status:'cancelled'},source,'manual');
  const next=await prepareTimeRequest(source,[initial,manual],{allowInitialProjection:true});const old=manual.changes[0];assert.equal(next.shouldRequest,false);const result=await compileTimeResponse({changes:[{itemId:old.id,subjectEntityId:old.subjectEntityId,type:'cycle',status:'active',sourceKeys:[],label:'旧名',periodDays:28,progression:'错误推算'}]},next);assert.equal(result.changes[0].label,'人工名称');assert.equal(result.changes[0].periodDays,5);assert.equal(result.changes[0].status,'cancelled');assert.equal(result.changes[0].projection,null);
});

test('默认先读当前完成项再补旧疼痛，旧历史保较新观察/停止key；未来证据抑制即使空changes也带依赖，过去分支待补',async()=>{
  for(const empty of [false,true]){
    let old;const h=await harness({count:2,generate:request=>old?empty?{changes:[]}:bodyModel(request,{itemId:old.id,subjectEntityId:old.subjectEntityId,status:'active',observation:'旧楼手腕仍疼痛'}):bodyModel(request,{status:'completed',observation:'当前手腕已恢复',progression:''})});
    h.chat[0].mes=raw(0,'阿岚手腕仍疼痛。');h.chat[2].mes=raw(1,'阿岚手腕已恢复。');await h.seal();await h.runtime.runBatch();old=(await h.store.read(CHAT)).batches[0].changes[0];assert.equal(old.observationTime.date,'2026-05-02');
    await h.runtime.organize(await h.runtime.prepareHistoryPlan());const stored=await h.store.read(CHAT),current=replayTimeBatches(stored.batches,await h.body())[0];assert.equal(current.status,'completed');assert.equal(current.observationKey,old.observationKey);assert.deepEqual(current.observationTime,old.observationTime);assert.equal(h.runtime.getState().coverage.checkedFloors,2);
    assert.ok(stored.batches[1].dependencies.some(ref=>ref.floorId==='floor-2'),'已发送的未来tracked证据必须成为依赖，空changes也不能冒充独立前楼检查');await h.store.copyPrefix(CHAT,`past-${empty}`,h.source.floors.slice(0,1));assert.equal((await h.store.read(`past-${empty}`)).batches.length,0);assert.equal(timeBodyReads((await h.store.read(`past-${empty}`)).batches,{...(await h.body()),floors:(await h.body()).floors.slice(0,1)}).size,0);
  }
});

test('观察F1但生成/人工批截止F2的未来上下文，旧F1重查不清当前projection；空changes也依赖F2防过去分支丢项',async()=>{
  const h=await harness({count:2,generate:bodyModel});await h.runtime.organize(await h.runtime.prepareHistoryPlan());const original=(await h.store.read(CHAT)).batches[0],old=original.changes[0];assert.equal(old.sourceRefs[0].floorId,'floor-1');assert.equal(old.projection.applicableFloorId,'floor-2');
  const source=await h.body(),row=planTimeBody(source,[],{history:true}).groups[0][0],prepared=await prepareTimeRequest(source,[original],{fragments:[row]});const empty=await compileTimeResponse({changes:[]},prepared);assert.ok(empty.dependencies.some(ref=>ref.floorId==='floor-2'));
  const unchanged=await compileTimeResponse(bodyModel(prepared.request,{itemId:old.id,subjectEntityId:old.subjectEntityId,progression:''}),prepared);assert.deepEqual(unchanged.changes[0].projection,old.projection);assert.ok(unchanged.dependencies.some(ref=>ref.floorId==='floor-2'));
  await h.store.putBatch(CHAT,empty);const stored=await h.store.read(CHAT);await h.store.putHead(CHAT,{...stored.head,batchIds:[...stored.head.batchIds,empty.id]},stored.revision);await h.store.copyPrefix(CHAT,'past-origin',h.source.floors.slice(0,1));assert.equal((await h.store.read('past-origin')).batches.length,0);
});


test('短来源与完整键精确等价，未知单项隔离，全坏与顶层坏仍失败，空成功覆盖',async()=>{
  const h=await harness(),source=await h.body(),fragments=planTimeBody(source,[],{history:true}).groups[0];
  const prepared=await prepareTimeRequest(source,[],{fragments});assert.deepEqual(prepared.request.observations.map(row=>row.sourceKey),['S1','S2']);
  const short=await compileTimeResponse(bodyModel(prepared.request),prepared);
  const full=await compileTimeResponse(bodyModel(prepared.request,{sourceKeys:[prepared.sourceKeys[0]]}),prepared);
  assert.deepEqual(short.changes,full.changes);assert.equal(short.changes[0].sourceRefs[0].sourceKey,prepared.sourceKeys[0]);
  const bad={...bodyModel(prepared.request).changes[0],sourceKeys:['S99']};
  const partial=await compileTimeResponse({changes:[bodyModel(prepared.request).changes[0],bad]},prepared);
  assert.equal(partial.status,'partial');assert.equal(partial.changes.length,1);assert.deepEqual(partial.bodyReads,[]);
  assert.deepEqual(partial.itemErrors,[{index:2,reason:'来源编号未在本次请求中出现。'}]);assert.equal(timeBodyReads([partial],source).size,0);
  assert.equal(replayTimeBatches([partial],source).length,1);assert.ok(partial.dependencies.some(ref=>ref.floorId==='floor-1'));
  await assert.rejects(compileTimeResponse({changes:[bad]},prepared),error=>error.code==='QQJ_TIME_INVALID'&&error.itemErrors[0].index===1);
  await assert.rejects(compileTimeResponse({changes:null},prepared));await assert.rejects(compileTimeResponse('not JSON',prepared));
  const programError={get type(){throw new TypeError('internal');}};await assert.rejects(compileTimeResponse({changes:[bodyModel(prepared.request).changes[0],programError]},prepared),TypeError);
  const empty=await compileTimeResponse({changes:[]},prepared);assert.equal(empty.status,undefined);assert.equal(timeBodyReads([empty],source).size,2);
});

test('partial续查来源重编号与数组换序保真实ID/观察及人工停止，遗漏旧项不删除，分支保来源',async()=>{
  const h=await harness({count:3}),source=await h.body(),rows=planTimeBody(source,[],{history:true}).groups[0];
  let prepared=await prepareTimeRequest(source,[],{fragments:rows.slice(1)});
  const initial=await compileTimeResponse({changes:[bodyModel(prepared.request,{sourceKeys:['S1','S2']}).changes[0],bodyModel(prepared.request,{sourceKeys:['unknown']}).changes[0]]},prepared);
  const manual=await compileTimeEdit(initial.changes[0],{label:'人工保留',status:'paused'},source,'manual');
  prepared=await prepareTimeRequest(source,[initial,manual],{fragments:rows});
  const retry=await compileTimeResponse(bodyModel(prepared.request,{sourceKeys:['S3','S2'],observation:'模型换了说法'}),prepared,[initial,manual]);
  assert.equal(retry.changes[0].id,initial.changes[0].id);assert.equal(retry.changes[0].observationKey,manual.changes[0].observationKey);
  assert.equal(retry.changes[0].label,'人工保留');assert.equal(retry.changes[0].status,'paused');assert.equal(replayTimeBatches([initial,manual,retry],source).length,1);
  const empty=await compileTimeResponse({changes:[]},prepared,[initial,manual]);assert.equal(replayTimeBatches([initial,manual,empty],source).length,1);
  await h.store.putBatch(CHAT,initial);await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:[initial.id]},0);
  await h.store.copyPrefix(CHAT,'child',source.floors);const child=await h.store.read('child');assert.equal(child.batches[0].status,'partial');assert.equal(child.head.lastRun.status,'partial');assert.equal(child.head.lastRun.cutoffFloorId,child.batches[0].cutoffFloorId);assert.equal(timeBodyReads(child.batches,source).size,0);
  await h.store.copyPrefix(CHAT,'short-child',source.floors.slice(0,1));assert.equal((await h.store.read('short-child')).batches.length,0);
});

test('partial继续后组与一次收尾，后台不回环，手动只补失败范围，存储异常如实失败',async()=>{
  const requests=[];
  let h;h=await harness({count:25,generate:async(request,calls)=>{
    requests.push(request);
    if(calls===1){void h.runtime.runBatch();return {changes:[bodyModel(request).changes[0],bodyModel(request,{sourceKeys:['S99']}).changes[0]]};}
    return request.currentReview ? reviewModel(request) : {changes:[]};
  }});
  const phases=[];h.runtime.subscribe(state=>phases.push(state.phase));await h.runtime.organize(await h.runtime.prepareHistoryPlan());
  await new Promise(resolve=>setImmediate(resolve));assert.equal(h.calls(),3);assert.ok(phases.includes('saving'));assert.equal(requests.filter(request=>request.currentReview).length,1);
  let stored=await h.store.read(CHAT);assert.equal(stored.head.lastRun.status,'partial');assert.equal(stored.head.lastRun.failedBatchCount,1);assert.equal(stored.batches.length,3);assert.equal(h.runtime.getState().coverage.checkedFloors,5);assert.match(h.runtime.getState().last.message,/本轮 1 批未完成/);
  assert.equal(stored.batches[0].status,'partial');assert.deepEqual(stored.batches[0].bodyReads,[]);assert.equal(stored.batches[1].changes.length,0);assert.equal(stored.head.currentReviewAttempt.status,'completed');
  await h.runtime.runBatch();h.reload();await h.runtime.runBatch();await h.runtime.refreshStatus({force:true});assert.equal(h.calls(),3);assert.equal(h.runtime.getState().last.status,'partial');
  const retryPlan=await h.runtime.prepareHistoryPlan();assert.equal(retryPlan.floorCount,20);await h.runtime.organize(retryPlan);stored=await h.store.read(CHAT);assert.equal(h.calls(),4);assert.equal(stored.head.lastRun.status,'empty');assert.equal(replayTimeBatches(stored.batches,await h.body()).length,1);assert.equal((await h.runtime.prepareHistoryPlan()).floorCount,0);
  assert.equal(requests[3].observations.at(-1).assistantSeq,20,'手动只补失败的首组，不重扫后组');
  const broken=await harness({generate:request=>({changes:[bodyModel(request).changes[0],bodyModel(request,{sourceKeys:['S99']}).changes[0]]})});
  broken.back.client.put=async(c,id,data,revision,options)=>{if(id.startsWith('v3-time-batch-'))throw new Error('storage failed');const key=`${c}/${id}`;const result={data:structuredClone(data),revision:revision+1};broken.back.records.set(key,result);return result;};await broken.runtime.organize(await broken.runtime.prepareHistoryPlan());assert.equal(broken.runtime.getState().last.status,'failed');assert.equal((await broken.store.read(CHAT)).batches.length,0);
});

test('自动时间推演外层失败可见，成功后清除，失效后没有旧提示',async()=>{
  let failAnnual = true;
  const h = await harness({ count: 1, annualSettingsProvider: async () => {
    if (failAnnual) throw new Error('synthetic automatic preparation failure');
    return { ready: false };
  } });
  await h.runtime.runBatch();
  assert.equal(h.runtime.getState().last.automaticFailure, true);
  assert.equal(h.runtime.getState().last.status, 'failed');
  failAnnual = false;
  await h.runtime.runBatch();
  assert.notEqual(h.runtime.getState().last?.automaticFailure, true, '下一次自动准备成功后清掉瞬时失败');
  failAnnual = true;
  await h.runtime.runBatch();
  assert.equal(h.runtime.getState().last.automaticFailure, true);
  h.setChat('other');
  h.runtime.invalidate();
  assert.notEqual(h.runtime.getState().last?.automaticFailure, true, '失效后旧失败不能串到新周期');
});

test('自动时间推演停止时迟到的取消异常不会变成失败提示',async()=>{
  let rejectAnnual;
  let markAnnualStarted;
  const annualStarted = new Promise(resolve => { markAnnualStarted = resolve; });
  const pendingAnnual = new Promise((_, reject) => { rejectAnnual = reject; });
  const h = await harness({ count: 1, annualSettingsProvider: () => { markAnnualStarted(); return pendingAnnual; } });
  const run = h.runtime.runBatch();
  await annualStarted;
  await h.runtime.stop();
  rejectAnnual(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await run;
  assert.notEqual(h.runtime.getState().last?.automaticFailure, true);
});

test('API异常、畸形JSON与全坏事项均只失败本组，后组继续且失败范围不计已读',async()=>{
  for(const [name,first] of [
    ['api',()=>{throw new Error('synthetic api');}],
    ['json',()=> 'not JSON'],
    ['invalid',request=>bodyModel(request,{sourceKeys:['S99']})],
  ]) {
    const requests=[];const h=await harness({count:25,unstable:true,generate:(request,calls)=>{requests.push(request);return calls===1?first(request):{changes:[]};}});
    await h.runtime.organize(await h.runtime.prepareHistoryPlan());const stored=await h.store.read(CHAT),source=await h.body(),reads=timeBodyReads(stored.batches,source);
    assert.equal(h.calls(),2,name);assert.equal(stored.head.lastRun.status,'partial',name);assert.equal(stored.head.lastRun.failedBodyAttempts.length,1,name);assert.equal(stored.batches.length,1,name);
    assert.equal(reads.has('floor-1'),false,name);assert.equal(reads.has('floor-20'),false,name);assert.equal(reads.has('floor-21'),true,name);assert.equal(h.runtime.getState().coverage.checkedFloors,4,name);
    await h.runtime.runBatch();h.reload();await h.runtime.runBatch();assert.equal(h.calls(),2,`${name}同正文不得自动回环`);
    const retry=await h.runtime.prepareHistoryPlan();assert.equal(retry.floorCount,20,name);assert.equal(requests.some(request=>request.currentReview),false,name);
  }
});

test('正文首批异常不阻止后批登记与最终评估，末批成功不掩盖整轮partial',async()=>{
  const requests=[];const h=await harness({count:25,unstable:true,generate:(request,calls)=>{
    requests.push(request);if(calls===1)throw new Error('first body failed');return request.currentReview?reviewModel(request):bodyModel(request,{label:'后组事项',progression:''});
  }});
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());const stored=await h.store.read(CHAT);
  assert.equal(h.calls(),3);assert.deepEqual(requests.map(request=>Boolean(request.currentReview)),[false,false,true]);assert.equal(stored.head.currentReviewAttempt.status,'completed');
  assert.equal(stored.head.lastRun.status,'partial');assert.equal(stored.head.lastRun.failedBatchCount,1);assert.equal(replayTimeBatches(stored.batches,await h.body()).length,1);
  await h.runtime.runBatch();assert.equal(h.calls(),3,'完成后的自动通知不能立即重试失败组或重复最终评估');
});

test('partial同正文不自动重发，新增正文仍正常处理且保留先前成功项',async()=>{
  const requests=[];const h=await harness({count:1,generate:(request,calls)=>{requests.push(request);
    if(calls===1)return {changes:[bodyModel(request).changes[0],bodyModel(request,{sourceKeys:['S99']}).changes[0]]};
    const next=bodyModel(request,{subjectName:'沈砚',label:'膝伤',observation:'沈砚膝伤仍疼痛'});
    next.changes[0].sourceKeys=[request.observations.at(-1).sourceKey];return next;
  }});
  await h.runtime.runBatch();let stored=await h.store.read(CHAT);assert.equal(stored.head.lastRun.status,'partial');assert.equal(h.calls(),1);
  await h.runtime.runBatch();h.reload();await h.runtime.runBatch();await h.runtime.refreshStatus({force:true});assert.equal(h.calls(),1,'同一正文的partial不得自动重发');
  h.chat.push({is_user:false,mes:raw(1,'沈砚膝伤仍疼痛。')},{is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();
  stored=await h.store.read(CHAT);assert.equal(h.calls(),2,'真实新增正文应继续一次正常请求');assert.equal(stored.head.lastRun.status,'completed');
  assert.deepEqual(requests[1].observations.map(row=>row.floorId),['floor-2'],'新楼自动处理请求只携带高水位后的观察楼');
  assert.deepEqual(replayTimeBatches(stored.batches,await h.body()).map(item=>item.label).sort(),['手腕擦伤','膝伤']);
  await h.runtime.runBatch();assert.equal(h.calls(),2,'新正文处理完成后重复通知仍不额外请求');
});

test('失去旧尝试楼后只检查MESSAGE_SENT确认的替代楼，刷新及重复消息不补历史', async () => {
  const calls = [];
  const h = await harness({ count: 4, generate: request => { calls.push(request.observations.map(row => row.floorId)); return { changes: [] }; } });
  await h.runtime.runBatch();
  assert.deepEqual(calls, [['floor-4']]);
  h.chat[6].mes = raw(3, '新补写的当前剧情，和旧楼不同。');
  await h.seal();
  h.source.floors[3] = { ...h.source.floors[3], id: 'replacement-4' };
  const handlers = new Map(), subscribers = [];
  const runtime = h.reload();
  runtime.bind({ eventSource: { on: (event, handler) => handlers.set(event, handler) }, eventTypes: { MESSAGE_SENT: 'sent' },
    foundationRuntime: { subscribe: listener => subscribers.push(listener) } });
  await runtime.runBatch();
  assert.deepEqual(calls, [['floor-4']], '刚加载既不补原空洞也不付费重算同序新楼');
  handlers.get('sent')(7);
  for (const listener of subscribers) listener({ status: 'ready' });
  await runtime.runBatch();
  assert.deepEqual(calls, [['floor-4'], ['replacement-4']]);
  handlers.get('sent')(7);
  await runtime.runBatch();
  assert.deepEqual(calls, [['floor-4'], ['replacement-4']]);
  assert.equal((await runtime.prepareHistoryPlan()).floorCount, 3);
});

test('旧partial按原截止楼恢复尝试范围，不把升级后新增正文误标为已处理',async()=>{
  const h=await harness({count:1,generate:(request,calls)=>{
    if(calls===1)return {changes:[bodyModel(request).changes[0],bodyModel(request,{sourceKeys:['S99']}).changes[0]]};
    const next=bodyModel(request,{subjectName:'沈砚',label:'膝伤',observation:'沈砚膝伤仍疼痛',progression:''});next.changes[0].sourceKeys=[request.observations.at(-1).sourceKey];return next;
  }});
  await h.runtime.runBatch();let stored=await h.store.read(CHAT);assert.equal(stored.head.lastRun.status,'partial');assert.equal(h.calls(),1);
  const legacy={...stored.head,lastRun:{...stored.head.lastRun}};delete legacy.lastRun.sourceScope;await h.store.putHead(CHAT,legacy,stored.revision);
  h.chat.push({is_user:false,mes:raw(1,'沈砚膝伤仍疼痛。')},{is_user:true,mes:'继续'});await h.seal();h.reload();await h.runtime.runBatch();
  stored=await h.store.read(CHAT);assert.equal(h.calls(),2);assert.equal(stored.head.lastRun.cutoffFloorId,'floor-2');
  await h.runtime.runBatch();assert.equal(h.calls(),2,'升级迁移后的同一新正文不得再次请求');
});


test('无新正文当前收尾partial保明确手动重试机会，完整成功才完成',async()=>{
  const h=await harness({generate:(request,calls)=>request.currentReview ? calls===2 ? {changes:[{...reviewModel(request).changes[0],assessmentReason:'时间依据不足',progression:''},{itemId:'unknown',progression:'无效'}]} : reviewModel(request) : bodyModel(request,{progression:''})});
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());let stored=await h.store.read(CHAT);
  assert.equal(stored.head.lastRun.status,'partial');assert.equal(stored.head.lastRun.initialProjectionCheckedSignature,undefined);assert.equal(h.calls(),2);
  await h.runtime.runBatch();assert.equal(h.calls(),2);h.reload();let plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.supplement,true);assert.equal(plan.retryCurrentReview,true);assert.equal(plan.apiCalls,1);
  await h.runtime.organize(plan);stored=await h.store.read(CHAT);assert.equal(h.calls(),3);assert.equal(stored.head.lastRun.status,'completed');assert.equal((await h.runtime.prepareHistoryPlan()).apiCalls,0);assert.equal(h.runtime.getState().trackedItems.length,1);
});


async function seedTimeItems(h,count=19,{paused=0,observation='仍有局部不适'}={}) {
  const source=await h.body(),fragments=planTimeBody(source,[],{history:true}).groups.flat();const batches=[];
  for(let from=0;from<count;from+=40){const prepared=await prepareTimeRequest(source,batches,{fragments});const batch=await compileTimeResponse({changes:Array.from({length:Math.min(40,count-from)},(_,i)=>bodyModel(prepared.request,{label:`事项${from+i}`,observation,status:from+i<paused?'paused':'active',progression:''}).changes[0])},prepared,batches);batch.id=`seed-${from}`;batches.push(batch);await h.store.putBatch(CHAT,batch);}
  await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:batches.map(batch=>batch.id)},0);return {source,batches};
}

test('正文批次在篇末推算并把旧估计作为未确认参考送入下一批', async () => {
  const requests = [];
  const h = await harness({ count: 1, generate: request => {
    requests.push(structuredClone(request));
    if (requests.length === 1) return bodyModel(request, { progression: '手腕仍可能有轻微疼痛，恢复程度未确认。' });
    const item = request.trackedItems.find(row => row.type === 'body');
    assert.ok(item, '已登记的身体事项进入本篇请求');
    if (requests.length === 2) {
      assert.deepEqual(item.previousEstimate, {
        text: '手腕仍可能有轻微疼痛，恢复程度未确认。',
        applicableTime: item.previousEstimate.applicableTime,
      });
      assert.equal(item.previousEstimate.applicableTime.date, '2026-05-01');
      assert.equal(Object.hasOwn(item, 'keywords'), false);
      assert.equal(Object.hasOwn(item, 'tags'), false);
      return { changes: [{ itemId: item.id, sourceKeys: [request.observations[0].sourceKey], subjectEntityId: item.subjectEntityId,
        subjectName: item.subjectName, type: item.type, label: item.label, observation: '手腕仍有酸痛；本篇睡眠八小时后仍不适。',
        occurrenceTime: '', dueTime: '', periodDays: null, status: 'active', stateRefs: [], progression: '睡眠后仍有酸痛，可能逐渐减轻，恢复未确认。' }] };
    }
    return { changes: [{ itemId: item.id, sourceKeys: [], subjectEntityId: item.subjectEntityId,
      subjectName: item.subjectName, type: item.type, label: item.label, observation: '', occurrenceTime: '', dueTime: '',
      periodDays: null, status: 'active', stateRefs: [], progression: '仍可能有轻微酸痛，是否减轻尚未确认。' }] };
  } });

  await h.runtime.runBatch();
  let stored = await h.store.read(CHAT), item = replayTimeBatches(stored.batches, await h.body())[0];
  assert.equal(h.calls(), 1);
  assert.ok(requests[0].observations[0].observationElapsedHours >= 0 && requests[0].observations[0].observationElapsedHours < 6,
    '首次正文观察距篇末不足六小时');
  assert.equal(item.projection.applicableTime.date, '2026-05-01');
  assert.equal(item.projection.applicableTime.clock, '09:00');
  assert.equal(item.projection.text, '手腕仍可能有轻微疼痛，恢复程度未确认。', '正文观察与篇末同刻时允许保存当下估计');

  h.chat.push({ is_user: false, mes: raw(1, '阿岚睡了八小时，手腕仍有酸痛。') }, { is_user: true, mes: '继续' });
  await h.seal(); await h.runtime.runBatch();
  stored = await h.store.read(CHAT); item = replayTimeBatches(stored.batches, await h.body())[0];
  const afterRelevant = structuredClone(item);
  assert.equal(h.calls(), 2, '相关新正文只发一次普通正文分析');
  assert.ok(requests[1].observations[0].observationElapsedHours >= 0 && requests[1].observations[0].observationElapsedHours < 6,
    '相关新观察距篇末不足六小时');
  assert.equal(requests[1].currentReview, undefined, '没有追加收尾评估请求');
  assert.match(item.observation, /原观察|仍有酸痛/u);
  assert.equal(item.projection.applicableTime.date, '2026-05-02');
  assert.equal(item.projection.text, '睡眠后仍有酸痛，可能逐渐减轻，恢复未确认。');

  const threeHoursLater = raw(2, '阿岚整理书桌并把书放回架上。')
    .replace('date=2026-05-03 | weekday=周一 | time=08:00', 'date=2026-05-02 | weekday=周一 | time=11:00')
    .replace('date=2026-05-03 | weekday=周一 | time=09:00', 'date=2026-05-02 | weekday=周一 | time=12:00');
  h.chat.push({ is_user: false, mes: threeHoursLater }, { is_user: true, mes: '继续' });
  await h.seal(); await h.runtime.runBatch();
  stored = await h.store.read(CHAT); item = replayTimeBatches(stored.batches, await h.body())[0];
  assert.equal(h.calls(), 3);
  assert.equal(requests[2].currentReview, undefined);
  assert.equal(requests[2].trackedItems[0].previousEstimate.text, afterRelevant.projection.text);
  assert.equal(requests[2].trackedItems[0].previousEstimate.applicableTime.clock, '09:00');
  assert.deepEqual(item.sourceRefs, afterRelevant.sourceRefs, '无关新正文不替换原观察来源');
  assert.equal(item.observation, afterRelevant.observation, '无关新正文不覆盖原观察');
  assert.equal(item.observationKey, afterRelevant.observationKey);
  assert.equal(item.projection.applicableTime.date, '2026-05-02');
  assert.equal(item.projection.applicableTime.clock, '12:00', '无相关新观察的同项仍可在不到六小时后更新篇末时点');

  h.reload(); await h.runtime.refreshStatus({ force: true });
  const recall = { status: 'ready', chatId: CHAT, headCheckpointId: 'head', rootRevision: 1,
    bodyMatchRefs: h.source.floors.map(floor => ({ floorId: floor.id, assistantSeq: floor.assistantSeq })),
    floorMemories: [], entities: [], currentState: [], cseChanges: [], identityProjection: {},
    coverage: { memoryComplete: false, cseCurrent: false }, bodyMatch: { visibleFloorIds: [], summaryCoveredFloorIds: [] } };
  recall.timeProjection = await h.runtime.recallProjection(recall);
  assert.equal(h.calls(), 3, '冷读召回仅读取已保存推算，不调用模型');
  const selected = selectRecall({ source: recall, queryContext: buildRecallQueryContext({ coreChat: [{ is_user: true, mes: '阿岚手腕现在怎么样' }] }), contextSize: 8192 });
  assert.match(selected.injectionText, /当前推测（2026-05-02 12:00）/u);
  assert.match(selected.injectionText, /当前推测（2026-05-02 12:00）：仍可能有轻微酸痛，是否减轻尚未确认/u);
  assert.equal(requests.length, 3);
});

test('篇末时间未知或倒退时不保存身体状态推算', async () => {
  const h = await harness({ count: 1 });
  const { source } = await seedTimeItems(h, 1);
  const batches = (await h.store.read(CHAT)).batches;
  const body = source.bodyFloors[0];
  const prepared = await prepareTimeRequest(source, batches, { fragments: [body] });
  const item = prepared.request.trackedItems[0];
  const response = { changes: [{ itemId: item.id, sourceKeys: [], subjectEntityId: item.subjectEntityId, subjectName: item.subjectName,
    type: item.type, label: item.label, observation: '', occurrenceTime: '', dueTime: '', periodDays: null, status: 'active', stateRefs: [],
    progression: '可能有所减轻。' }] };
  const unknown = structuredClone(prepared); unknown.request.currentTime = projectTime('');
  assert.equal((await compileTimeResponse(response, unknown, batches)).changes[0].projection, null);
  const backwards = structuredClone(prepared); backwards.request.currentTime = projectTime('2026-04-30 09:00');
  assert.equal((await compileTimeResponse(response, backwards, batches)).changes[0].projection, null);
});

test('无新观察的非身体事项继续沿用原六小时/跨日推算门槛', async () => {
  const observationTime = projectTime('2026-05-01 08:00');
  const item = { id: 'cycle-item', subjectEntityId: PERSON, subjectName: '阿岚', type: 'cycle', label: '周期状态', status: 'active',
    observation: '周期开始', observationKey: 'cycle-key', observationTime, occurrenceTime: observationTime, dueTime: projectTime('2026-05-29'),
    periodDays: 28, sourceRefs: [{ floorId: 'floor-1', canonicalFingerprint: 'cycle-body', sourceKey: 'prior-source' }], stateRefs: [], projection: null };
  const response = { changes: [{ itemId: item.id, sourceKeys: [], subjectEntityId: item.subjectEntityId, subjectName: item.subjectName,
    type: item.type, label: item.label, observation: '', occurrenceTime: '', dueTime: '', periodDays: item.periodDays, status: 'active',
    stateRefs: [], progression: '周期状态可能继续变化。' }] };
  const preparedAt = time => ({ request: { chatId: CHAT, currentTime: projectTime(time), observations: [], trackedItems: [structuredClone(item)],
    people: [{ entityId: PERSON, name: '阿岚', aliases: [] }], currentStates: [] }, sourceObservations: [], identityPeople: [{ entityId: PERSON, name: '阿岚', aliases: [] }],
    floorSequences: new Map([['floor-1', 1]]), existingRecords: [item], trackedRecords: [item], cutoffFloorId: 'floor-1', cutoffAssistantSeq: 1,
    sourceKeys: [], bodyReads: [], signature: 'cycle-projection' });
  assert.equal((await compileTimeResponse(response, preparedAt('2026-05-01 12:00'))).changes[0].projection, null, '四小时仍沿用原门槛');
  assert.ok((await compileTimeResponse(response, preparedAt('2026-05-01 14:00'))).changes[0].projection, '达到六小时后仍可保存原有非身体推算');
});

test('关键词只作事项类型与宽泛主题，退出模型输入且空数组可清旧词', async () => {
  assert.deepEqual(normalizeTimeKeywords([]), [], '显式空数组是清除指令而非无效字段');
  for (const prompt of [TIME_SYSTEM_PROMPT, TIME_CURRENT_REVIEW_PROMPT]) {
    assert.match(prompt, /keywords为可选字符串数组，仅作界面分类标签.*事项类型与宽泛主题.*持续状态.*疲惫.*约定.*出行/u);
    assert.match(prompt, /不得摘录具体动作.*不得把推算结论当标签/u);
    assert.match(prompt, /最多4个、每个不超过16字，不凑数；没有合适标签时返回\[\]/u);
    assert.doesNotMatch(prompt, /trackedItems不含旧关键词|tags:\[\]|保留旧词/u, '提示不混入解析/保存实现说明');
  }
  let reviewCount = 0;
  const requests = [];
  const h = await harness({ count: 1, generate: request => {
    requests.push(request);
    if (!request.currentReview) return bodyModel(request, { keywords: ['持续状态', '疲惫'] });
    reviewCount += 1;
    return reviewCount === 1
      ? reviewModel(request, { keywords: { unexpected: true }, tags: [{ invalid: true }] })
      : reviewModel(request);
  } });
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());
  let item = h.runtime.getState().trackedItems[0];
  assert.deepEqual(item.keywords, ['持续状态', '疲惫']);
  assert.equal(h.runtime.getState().last.status, 'completed', '坏关键词字段不使合法事项失败或覆盖旧词');
  const firstReview = requests.find(request => request.currentReview);
  const firstTransmittedItem = JSON.parse(JSON.stringify(firstReview.trackedItems[0]));
  assert.equal(Object.hasOwn(firstTransmittedItem, 'keywords'), false, '旧关键词不进入分析输入');
  assert.equal(Object.hasOwn(firstTransmittedItem, 'tags'), false, '旧标签别名不进入分析输入');
  await h.runtime.editItem(item.id, { label: '人工校正名称' }, item.observationKey);
  assert.deepEqual(h.runtime.getState().trackedItems[0].keywords, ['持续状态', '疲惫'], '人工改名保留已有标签');
  h.reload(); await h.runtime.refreshStatus();
  assert.deepEqual(h.runtime.getState().trackedItems[0].keywords, ['持续状态', '疲惫'], '保存后的旧词冷读保留');

  let stored = await h.store.read(CHAT);
  const initial = structuredClone(stored.batches[0]);
  const legacy = { ...initial, id: 'legacy-keyword-alias', changes: initial.changes.map(change => {
    const copy = { ...change, tags: ['持续状态', '疲惫'] }; delete copy.keywords; return copy;
  }) };
  await h.store.putBatch(CHAT, legacy);
  await h.store.putHead(CHAT, { ...stored.head, batchIds: [legacy.id] }, stored.revision);
  h.reload(); await h.runtime.refreshStatus();
  assert.deepEqual(h.runtime.getState().trackedItems[0].keywords, ['持续状态', '疲惫'], '兼容旧记录alias冷读');

  stored = await h.store.read(CHAT);
  let prepared = await prepareTimeRequest(await h.body(), stored.batches, { currentReview: true, allowInitialProjection: true });
  const transmitted = JSON.parse(JSON.stringify(prepared.request.trackedItems[0]));
  assert.equal(Object.hasOwn(transmitted, 'keywords'), false);
  assert.equal(Object.hasOwn(transmitted, 'tags'), false);
  const oldWords = ['持续状态', '疲惫'];
  const replacement = await compileTimeResponse(reviewModel(prepared.request, { keywords: ['短期状态', '疲劳'] }), prepared, stored.batches);
  assert.deepEqual(replacement.changes[0].keywords, ['短期状态', '疲劳'], '新有效标签替换正式记录旧词');
  for (const patch of [{}, { keywords: null, tags: null }, { keywords: { invalid: true }, tags: [{ invalid: true }] }]) {
    const compiled = await compileTimeResponse(reviewModel(prepared.request, patch), prepared, stored.batches);
    assert.deepEqual(compiled.changes[0].keywords, oldWords, '省略、null或坏字段保留正式记录旧词');
  }
  const canonicalClear = await compileTimeResponse(reviewModel(prepared.request, { keywords: [] }), prepared, stored.batches);
  const aliasClear = await compileTimeResponse(reviewModel(prepared.request, { tags: [] }), prepared, stored.batches);
  assert.deepEqual(canonicalClear.changes[0].keywords, []);
  assert.deepEqual(aliasClear.changes[0].keywords, [], '显式空tags别名同样清除旧词');
  await saveTimeBatch(h, canonicalClear); h.reload(); await h.runtime.refreshStatus();
  item = h.runtime.getState().trackedItems[0];
  assert.deepEqual(item.keywords, [], '清空旧别名后冷读保留显式空canonical，不能重新显示');
  stored = await h.store.read(CHAT);
  prepared = await prepareTimeRequest(await h.body(), stored.batches, { currentReview: true, allowInitialProjection: true });
  const omittedAfterClear = await compileTimeResponse(reviewModel(prepared.request), prepared, stored.batches);
  assert.deepEqual(omittedAfterClear.changes[0].keywords, [], '后续省略仍保留已清空状态，不从legacy tags复活');

  const emptySource = await h.body(), fragments = planTimeBody(emptySource, [], { history: true }).groups.flat();
  const emptyPrepared = await prepareTimeRequest(emptySource, [], { fragments });
  const untagged = await compileTimeResponse(bodyModel(emptyPrepared.request, { label: '无可靠关键词', keywords: { invalid: true }, tags: { invalid: true } }), emptyPrepared);
  assert.equal(untagged.changes.length, 1); assert.equal(untagged.changes[0].keywords, undefined, '没有有效词时仍正常保存新事项');
});

test('批量人工状态一次保存一个批次并拒绝旧观察键',async()=>{
  const h=await harness(),seed=await seedTimeItems(h,3);await h.runtime.refreshStatus();let state=h.runtime.getState();
  const selected=state.trackedItems.slice(0,2),before=await h.store.read(CHAT);
  await h.runtime.editItems(selected.map(item=>({itemId:item.id,observationKey:item.observationKey,fields:{status:'paused'}})));
  const after=await h.store.read(CHAT),batch=after.batches.at(-1);assert.equal(after.batches.length,before.batches.length+1);assert.equal(batch.changes.length,2);assert.equal(after.revision,before.revision+1);
  state=h.runtime.getState();assert.equal(state.trackedItems.length,1);assert.equal(state.stoppedItems.filter(item=>item.status==='paused').length,2);assert.equal(h.calls(),0);
  await assert.rejects(h.runtime.editItems([{itemId:state.trackedItems[0].id,observationKey:'旧键',fields:{status:'completed'}}]),/事项已变化|来源已失效/u);
  assert.equal((await h.store.read(CHAT)).batches.length,after.batches.length);assert.equal(seed.batches.length,1);
});

test('全局记忆待核对仍读同聊旧事项并允许人工停止，推演保持来源门槛', async () => {
  const h = await harness(); await seedTimeItems(h, 1); await h.runtime.refreshStatus();
  const item = h.runtime.getState().trackedItems[0]; h.setSync('needsReview');
  assert.equal(h.runtime.getState().trackedItems.length, 1);
  assert.equal(h.runtime.getState().canOrganize, false);
  await h.runtime.refreshStatus({force:true});
  await h.runtime.editItem(item.id, {status:'paused'}, item.observationKey);
  assert.equal(h.runtime.getState().stoppedItems.length, 1);
  assert.equal(h.calls(), 0);
});

test('事项人工保存按目标观察键、身份及CAS核对，来源删除与存储失败保原head', async t => {
  for (const fault of ['append', 'deleteSource', 'chat', 'observation', 'read', 'cas']) await t.test(fault, async () => {
    const h = await harness(); await seedTimeItems(h, 1); await h.runtime.refreshStatus();
    const item = h.runtime.getState().trackedItems[0], before = await h.store.read(CHAT);
    h.setSync('needsReview');
    const put = h.back.client.put, get = h.back.client.get;
    if (fault === 'read') h.back.client.get = async () => { throw new Error('模拟读失败'); };
    h.back.client.put = async (...args) => {
      if (args[1].includes('batch')) {
        if (fault === 'append') h.chat.push({is_user:true,mes:'无关新输入'});
        if (fault === 'deleteSource') h.source.floors = [];
        if (fault === 'chat') h.setChat('other-chat');
      }
      if (fault === 'cas' && args[1] === 'v3-time-head') throw Object.assign(new Error('模拟CAS冲突'), {status:409});
      return put(...args);
    };
    const operation = h.runtime.editItem(item.id, {status:'paused'}, fault === 'observation' ? 'old-key' : item.observationKey);
    if (fault === 'append') await operation; else await assert.rejects(operation);
    h.back.client.get = get; const after = await h.store.read(CHAT);
    assert.equal(after.revision, before.revision + Number(fault === 'append')); assert.equal(h.calls(), 0);
  });
});

test('时间refreshStatus只用窄活动状态，ready同步审查错误不读取完整记忆投影', async () => {
  for (const memory of [{status:'ready',memorySyncStatus:'idle'}, {status:'ready',memorySyncStatus:'syncing'},
    {status:'ready',memorySyncStatus:'needsReview'}, {status:'error',memorySyncStatus:'idle'}]) {
    let narrowReads = 0;
    const h = await harness({ memoryStateProvider: () => { throw new Error('不得读取完整UI投影'); },
      memoryActivityStateProvider: () => { narrowReads++; return memory; } });
    await h.runtime.refreshStatus();
    assert.ok(narrowReads > 0);
    assert.equal(h.runtime.getState().status, memory.memorySyncStatus === 'idle' && memory.status === 'ready' ? 'idle' : 'waiting');
    assert.equal(h.calls(), 0);
  }
});

test('每次getState只读取一次记忆状态且下一次调用刷新快照', async () => {
  let reads = 0, memoryState = { memorySyncStatus: 'idle', status: 'ready' };
  const h = await harness({ memoryStateProvider: () => { reads += 1; return memoryState; } });
  assert.equal(h.runtime.getState().status, 'idle'); assert.equal(reads, 1);
  memoryState = { memorySyncStatus: 'syncing', status: 'ready' };
  assert.equal(h.runtime.getState().status, 'waiting'); assert.equal(reads, 2, '不同同步调用读取更新后的状态');
  memoryState = { memorySyncStatus: 'idle', status: 'error' };
  const errorState = h.runtime.getState(); assert.equal(errorState.status, 'waiting'); assert.equal(errorState.canOrganize, false); assert.equal(reads, 3);
  h.setEnabled(false); const beforeDisabled = reads; assert.equal(h.runtime.getState().status, 'disabled'); assert.equal(reads, beforeDisabled, '关闭时保留原零读取快路径');
  assert.equal(h.runtime.getActivityState().status, 'disabled'); assert.equal(reads, beforeDisabled, '关闭时activity同样不读取记忆');
});

test('近期事项编辑按名称与描述分别校验长度，拒绝不写入且保留150/1200字边界', async () => {
  const h = await harness(); await seedTimeItems(h, 1); await h.runtime.refreshStatus();
  const item = h.runtime.getState().trackedItems[0];
  const cases = [
    [{ label: '' }, '事项名称不能为空。'],
    [{ label: '名'.repeat(151) }, '事项名称超过150字，请缩短后保存。'],
    [{ observation: '' }, '事项描述不能为空。'],
    [{ observation: '描'.repeat(1201) }, '事项描述超过1200字，请缩短后保存。'],
    [{ status: 'unknown' }, '事项状态无效，请重新选择。'],
  ];
  for (const [fields, message] of cases) {
    const before = [...h.back.records].map(([key, record]) => [key, record.revision]);
    await assert.rejects(h.runtime.editItem(item.id, fields, item.observationKey), error => error.code === 'QQJ_TIME_EDIT_INVALID' && error.message === message);
    assert.deepEqual([...h.back.records].map(([key, record]) => [key, record.revision]), before, '校验失败不得写入批次或head');
  }
  await h.runtime.editItem(item.id, { label: '名'.repeat(150), observation: '描'.repeat(1200) }, item.observationKey);
  const saved = h.runtime.getState().trackedItems[0]; assert.equal(saved.label.length, 150); assert.equal(saved.observation.length, 1200);
});

test('短期轻微body可由常规或集中评估暂停，非body与新建退休拒绝，恢复后重新活跃',async()=>{
  assert.match(TIME_SYSTEM_PROMPT,/短期、轻微.*retirementReason/u);assert.match(TIME_CURRENT_REVIEW_PROMPT,/retirementReason.*不等于已痊愈/u);
  const h=await harness(),{source,batches}=await seedTimeItems(h,1,{observation:'轻微擦红'});
  let prepared=await prepareTimeRequest(source,batches,{currentReview:true,allowInitialProjection:true});const item=prepared.request.trackedItems[0];
  const retired=await compileTimeResponse({changes:[{itemId:item.id,progression:'',assessmentReason:'',retirementReason:'轻微短期影响经过数日，材料无持续或恶化信号。'}]},prepared,batches);
  assert.equal(retired.changes[0].status,'paused');assert.match(retired.changes[0].retirementReason,/无持续或恶化/u);assert.equal(retired.currentReview.retired,1);assert.equal(retired.currentReview.updated,0);
  let replay=replayTimeBatches([...batches,retired],source);assert.equal(timeRecallProjection(replay,{entities:[],currentState:[],identityProjection:{}},prepared.request.currentTime).reminders.length,0);
  const restored=await compileTimeEdit(replay[0],{status:'active'},source,'restore',replay);assert.equal(restored.changes[0].retirementReason,null);assert.equal(restored.changes[0].status,'active');
  const cycleBatch=structuredClone(batches[0]);cycleBatch.id='cycle-seed';cycleBatch.changes[0].type='cycle';cycleBatch.changes[0].dueTime=projectTime('2026-05-20');
  prepared=await prepareTimeRequest(source,[cycleBatch],{currentReview:true,allowInitialProjection:true});
  await assert.rejects(compileTimeResponse({changes:[{itemId:prepared.request.trackedItems[0].id,progression:'',assessmentReason:'',retirementReason:'时间过去了'}]},prepared,[cycleBatch]),/均无效/u);
  prepared=await prepareTimeRequest(source,[],{fragments:planTimeBody(source,[],{history:true}).groups.flat()});
  const fresh=bodyModel(prepared.request,{progression:'',retirementReason:'刚登记就退出'});await assert.rejects(compileTimeResponse(fresh,prepared),/均无效/u);
  prepared=await prepareTimeRequest(source,batches,{fragments:planTimeBody(source,batches,{history:true}).groups.flat()});
  const regular={changes:[{itemId:item.id,type:'body',status:'active',sourceKeys:[],progression:'',retirementReason:'轻微短期影响已过足够故事时间，未见持续信号'}]};
  assert.equal((await compileTimeResponse(regular,prepared,batches)).changes[0].status,'paused');
});

test('partial错误精确挂到事项，人工编辑保留、移除收敛，后续模型成功清除',async()=>{
  const partialReply=request=>({changes:reviewModel(request).changes.map((change,index)=>index?{...change,sourceKeys:['S1']}:change)});
  const removed=await harness({generate:partialReply});await seedTimeItems(removed,3);await removed.runtime.organize(await removed.runtime.prepareHistoryPlan());
  let state=removed.runtime.getState(),failed=state.trackedItems.find(item=>item.failureReason);assert.equal(state.last.status,'partial');assert.match(failed.failureReason,/当前评估只能更新/);
  await removed.runtime.editItem(failed.id,{label:'人工保留的名称'},failed.observationKey);state=removed.runtime.getState();failed=state.trackedItems.find(item=>item.id===failed.id);assert.equal(failed.label,'人工保留的名称');assert.ok(failed.failureReason,'人工编辑不能冒充模型评估成功');
  await removed.runtime.editItem(failed.id,{status:'cancelled'},failed.observationKey);state=removed.runtime.getState();assert.equal(state.last.status,'partial','移除一个失败项不能清掉另一个失败');assert.equal(state.stoppedItems.find(item=>item.id===failed.id).failureReason,null);
  const remaining=state.trackedItems.find(item=>item.failureReason);await removed.runtime.editItem(remaining.id,{status:'cancelled'},remaining.observationKey);state=removed.runtime.getState();assert.equal(state.last.status,'completed');assert.match(state.last.message,/未完成事项已移除/);

  let call=0;const retried=await harness({generate:request=>++call===1?partialReply(request):reviewModel(request)});const retrySeed=await seedTimeItems(retried,2);await retried.runtime.organize(await retried.runtime.prepareHistoryPlan());
  const partial=(await retried.store.read(CHAT)).batches.at(-1),legacy=structuredClone(partial);delete legacy.resolvedItemIds;for(const error of legacy.itemErrors)delete error.itemIds;
  assert.equal(timeItemFailures([...retrySeed.batches,legacy],retrySeed.source).size,1,'旧currentReview可由真实选中集合推导失败事项');
  await retried.runtime.organize(await retried.runtime.prepareHistoryPlan());assert.equal(retried.runtime.getState().trackedItems.some(item=>item.failureReason),false,'后续有效模型评估应清除失败标记');

  const unknown=await harness({generate:request=>({changes:[reviewModel(request).changes[0],{itemId:'unknown',progression:'无效',assessmentReason:''}]})});await seedTimeItems(unknown,2);await unknown.runtime.organize(await unknown.runtime.prepareHistoryPlan());
  state=unknown.runtime.getState();const beforeCoverage=structuredClone(state.coverage),knownFailure=state.trackedItems.find(item=>item.failureReason);assert.equal(state.last.status,'partial');
  await unknown.runtime.editItem(knownFailure.id,{status:'cancelled'},knownFailure.observationKey);state=unknown.runtime.getState();assert.equal(state.last.status,'partial','无法定位的错误必须保留批次partial');assert.deepEqual(state.coverage,beforeCoverage,'人工移除不能把正文覆盖缺口写平');
});

test('历史N批加一次收尾，19active逐项评估，冻结稳定当前不被未稳定新尾楼阻止',async()=>{
  const requests=[];const h=await harness({count:25,unstable:true,generate:request=>{requests.push(request);return request.currentReview?reviewModel(request):bodyModel(request,{label:`第${request.observations[0].assistantSeq}项`,progression:''});}});
  const plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.apiCalls,plan.bodyBatchCount+1);assert.equal(plan.currentWitness.assistantSeq,24);
  await h.runtime.organize(plan);assert.equal(h.calls(),plan.apiCalls);assert.equal(requests.filter(request=>request.currentReview).length,1);assert.equal(requests.at(-1).observations.length,0);assert.equal(requests.at(-1).context.length,0);assert.equal(requests.at(-1).cutoffFloorId,'floor-24');
  assert.equal(h.runtime.getState().coverage.pendingFloors,1);assert.equal((await h.store.read(CHAT)).head.currentReviewAttempt.status,'completed');
  const old=await harness({generate:reviewModel});await seedTimeItems(old,19);const one=await old.runtime.prepareHistoryPlan();assert.equal(one.apiCalls,1);assert.equal(one.bodyBatchCount,0);await old.runtime.organize(one);
  const stored=await old.store.read(CHAT);assert.equal(stored.batches.at(-1).currentReview.updated,19);assert.equal(stored.batches.at(-1).changes.length,19);assert.equal(old.runtime.getState().trackedItems.filter(item=>item.projection).length,19);
  await old.runtime.organize(one);old.reload();await old.runtime.runBatch();assert.equal(old.calls(),1);assert.equal((await old.runtime.prepareHistoryPlan()).apiCalls,0);
});

test('收尾排除停止项，最多现40项/预算优先且遗漏可见，未知时间说明不足，保人工字段',async()=>{
  assert.deepEqual(normalizeTimeKeywords(['New   York', 'abcdefghijklmnopqrstuvwxyz0123456789']), ['New York']);
  assert.equal(normalizeTimeKeywords(`${'a'.repeat(510)},abcdefghijklmnopq`), null, '整串超界时不能截断并保存残片');
  const h=await harness();const {source,batches}=await seedTimeItems(h,45,{paused:2});
  let prepared=await prepareTimeRequest(source,batches,{currentReview:true,allowInitialProjection:true});assert.equal(prepared.trackedRecords.length,40);assert.equal(prepared.omitted,3);assert.ok(prepared.trackedRecords.every(item=>item.status==='active'));assert.ok(estimateTimeRequestTokens(prepared.request,prepared.systemPrompt)<=TIME_INPUT_TOKENS);
  const batch=await compileTimeResponse(reviewModel(prepared.request,{progression:'',assessmentReason:'没有后续观察，无法判断。'}),prepared,batches);assert.equal(batch.currentReview.insufficient,40);assert.equal(batch.currentReview.omitted,3);assert.equal(batch.changes[0].observationKey,prepared.trackedRecords[0].observationKey);
  prepared=await prepareTimeRequest(source,batches,{currentReview:true,allowInitialProjection:true,inputTokens:3600});const budgetEstimate=estimateTimeRequestTokens(prepared.request,prepared.systemPrompt);assert.ok(prepared.trackedRecords.length>0,'预算限制仍应纳入至少一项');assert.ok(prepared.omitted>3,'预算限制应在40项基础帽之外造成实际遗漏');assert.ok(budgetEstimate<=3600,'完整请求必须遵守给定预算');
  const first=batches[0].changes[2],manual=await compileTimeEdit(first,{label:'人工名称',periodDays:7,status:'active'},source,'manual'),manualBatches=[batches[0],manual];prepared=await prepareTimeRequest(source,manualBatches,{currentReview:true,allowInitialProjection:true});
  const reviewed=await compileTimeResponse(reviewModel(prepared.request,{label:'错误改名',observation:'模型新事实',occurrenceTime:'今天',periodDays:28,status:'completed'}),prepared,manualBatches);const changed=reviewed.changes.find(item=>item.id===first.id);assert.equal(changed.label,'人工名称');assert.equal(changed.observation,manual.changes[0].observation);assert.equal(changed.periodDays,7);assert.equal(changed.status,'active');
  const unknown=structuredClone(source);unknown.bodyTimes=new Map(unknown.floors.map(floor=>[floor.id,projectTime('')]));unknown.bodyFloors=unknown.bodyFloors.map(body=>({...body,observationTime:projectTime('')}));prepared=await prepareTimeRequest(unknown,batches,{currentReview:true,allowInitialProjection:true});const noTime=await compileTimeResponse(reviewModel(prepared.request),prepared,batches);assert.ok(noTime.changes.every(item=>item.reviewAssessment&&!item.projection));
});

test('时间事项同轮按正文相关性稳定排序，漏选活跃项按历史等待轮次优先',async()=>{
  const h=await harness({count:2}),source=await h.body(),cutoff=source.bodyFloors.at(-1);
  const items=[
    rankedItem('unrelated',{label:'整理旧书',observation:'整理旧书架',dueTime:'2026-05-20'}),
    rankedItem('body',{type:'body',label:'肩膀状态',observation:'肩膀仍需观察',dueTime:'2026-05-02'}),
    rankedItem('near',{label:'临近归还',observation:'归还借物',dueTime:'2026-05-03'}),
    rankedItem('relevant',{label:'手腕复查',observation:'手腕擦伤复查安排',dueTime:'2026-05-20'}),
    rankedItem('unknown',{label:'日期不明',observation:'没有确定日期'}),
  ];
  const batches=[rankedSeed(source,items,{cutoff})];
  const query={...cutoff,description:'阿岚今天手腕擦伤复查怎么样'};
  let prepared=await prepareTimeRequest(source,batches,{fragments:[query]});
  assert.equal(prepared.trackedRecords[0].id,'relevant');
  prepared=await prepareTimeRequest(source,batches,{fragments:[{...query,description:'完全不同的话题'}]});
  assert.equal(prepared.trackedRecords[0].id,'unrelated','相关性打平时保持输入顺序，不用期限或类别权重改序');
  assert.ok(prepared.trackedRecords.findIndex(item=>item.id==='body')<prepared.trackedRecords.findIndex(item=>item.id==='unknown'));
  const reviewItems=[rankedItem('garden',{label:'修整花园',observation:'花园杂草'}),rankedItem('wrist',{label:'手腕擦伤',observation:'手腕仍疼痛'})];
  prepared=await prepareTimeRequest(source,[rankedSeed(source,reviewItems,{id:'review-query',cutoff})],{cutoffBody:cutoff,currentReview:true,allowInitialProjection:true});
  assert.equal(prepared.trackedRecords[0].id,'wrist','收尾无fragments时使用当前cutoff正文');
});

test('单槽成功轮次会轮换长期未送审项，空changes仍记实际送审，编译失败不推进',async()=>{
  const h=await harness({count:1}),source=await h.body(),fragment={...source.bodyFloors[0],description:'重点检查手腕复查'};
  const padding='较长事项说明'.repeat(110),items=[
    rankedItem('first',{label:'手腕复查',observation:`手腕擦伤复查 ${padding}`}),
    rankedItem('second',{label:'整理票据',observation:`整理票据 ${padding}`}),
    rankedItem('last',{label:'归还钥匙',observation:`归还钥匙 ${padding}`}),
  ];
  const batches=[rankedSeed(source,items)];
  const unrestricted=await prepareTimeRequest(source,batches,{fragments:[fragment]});
  const oneRequest=structuredClone(unrestricted.request);oneRequest.trackedItems=oneRequest.trackedItems.slice(0,1);
  const oneSlot=estimateTimeRequestTokens(oneRequest,unrestricted.systemPrompt)+300;
  const seen=[];
  for(let round=0;round<8;round++){
    const prepared=await prepareTimeRequest(source,batches,{fragments:[fragment],inputTokens:oneSlot});
    assert.equal(prepared.trackedRecords.length,1);seen.push(prepared.trackedRecords[0].id);
    const delivered=await compileTimeResponse({changes:[]},prepared,batches);delivered.id=`delivered-${round}`;
    assert.deepEqual(delivered.selectedItemIds,[prepared.trackedRecords[0].id]);assert.equal(delivered.changes.length,0);batches.push(delivered);
  }
  assert.ok(seen.includes('last'),`末项应在有限成功轮次内送审：${seen.join(',')}`);
  const small=rankedItem('small',{label:'普通小项',observation:'可放入预算的小事项'}),smallOnly=await prepareTimeRequest(source,[rankedSeed(source,[small],{id:'small-seed'})],{fragments:[fragment]});
  const smallRequest=structuredClone(smallOnly.request);smallRequest.trackedItems=smallRequest.trackedItems.slice(0,1);
  const skipBudget=estimateTimeRequestTokens(smallRequest,smallOnly.systemPrompt)+300;
  const giant=rankedItem('giant',{label:'重点检查手腕',observation:'重点检查手腕'.repeat(5000)});
  const skipped=await prepareTimeRequest(source,[rankedSeed(source,[giant,small],{id:'giant-seed'})],{fragments:[fragment],inputTokens:skipBudget});
  assert.deepEqual(skipped.trackedRecords.map(item=>item.id),['small'],'单项超预算后继续尝试后项');
  const failedPrepared=await prepareTimeRequest(source,batches,{cutoffBody:source.bodyFloors[0],currentReview:true,allowInitialProjection:true,inputTokens:oneSlot});
  const failedId=failedPrepared.trackedRecords[0].id;
  await assert.rejects(compileTimeResponse({changes:[{itemId:'not-selected',progression:'无效'}]},failedPrepared,batches),/均无效/u);
  const unchanged=await prepareTimeRequest(source,batches,{cutoffBody:source.bodyFloors[0],currentReview:true,allowInitialProjection:true,inputTokens:oneSlot});
  assert.equal(unchanged.trackedRecords[0].id,failedId);
});

test('轮换只统计当前cutoff以前的有效批次，并兼容旧review选中记录',async()=>{
  const h=await harness({count:2}),source=await h.body(),first=source.bodyFloors[0],second=source.bodyFloors[1];
  const items=[rankedItem('sent',{label:'普通事项甲',observation:'相同材料'}),rankedItem('waiting',{label:'普通事项乙',observation:'相同材料'})];
  const batches=[rankedSeed(source,items,{cutoff:first})];
  for(let round=0;round<4;round++) batches.push({schemaVersion:1,chatId:CHAT,id:`old-review-${round}`,signature:`old-${round}`,currentTime:first.observationTime,
    cutoffFloorId:first.floorId,cutoffAssistantSeq:first.assistantSeq,sourceKeys:[],dependencies:[],bodyReads:[],changes:[],currentReview:{selectedItemIds:['sent']}});
  batches.push({schemaVersion:1,chatId:CHAT,id:'invalid-branch',signature:'invalid',currentTime:first.observationTime,cutoffFloorId:first.floorId,cutoffAssistantSeq:first.assistantSeq,
    sourceKeys:[],dependencies:[{floorId:first.floorId,canonicalFingerprint:'not-this-branch'}],bodyReads:[],changes:[],selectedItemIds:['waiting']});
  batches.push({schemaVersion:1,chatId:CHAT,id:'future',signature:'future',currentTime:second.observationTime,cutoffFloorId:second.floorId,cutoffAssistantSeq:second.assistantSeq,
    sourceKeys:[],dependencies:[],bodyReads:[],changes:[],selectedItemIds:['waiting']});
  const prepared=await prepareTimeRequest(source,batches,{cutoffBody:first,currentReview:true,allowInitialProjection:true});
  assert.equal(prepared.trackedRecords[0].id,'sent','仅 floor 仍可达时，旧canonical指纹不撤销已落盘送审记录');
});

test('停止项只保留正文相关性与稳定顺序，不能靠调度加分长期挤占活跃项',async()=>{
  const h=await harness({count:1}),source=await h.body(),topics=Array.from({length:8},(_,index)=>`topic${index}`),fragment={...source.bodyFloors[0],description:topics.join(' ')};
  const stopped=topics.map((topic,index)=>rankedItem(`stopped-${index}`,{label:topic,observation:`${topic} 旧事项`,status:'paused'}));
  const active=rankedItem('active',{label:'idle',observation:'idle'}),batches=[rankedSeed(source,[...stopped,active],{id:'stopped-seed'})];
  let edited=stopped[0];for(let index=0;index<4;index++){const manual=await compileTimeEdit(edited,{},source,`manual-no-round-${index}`);batches.push(manual);edited=manual.changes[0];}
  const wide=await prepareTimeRequest(source,batches,{fragments:[fragment]});
  assert.equal(wide.trackedRecords.length,stopped.length+1);assert.ok(wide.trackedRecords.some(item=>item.status==='paused'),'宽预算仍保留停止项作为防重复上下文');assert.ok(wide.trackedRecords[0].id.startsWith('stopped-'),'人工编辑批不能推进模型送审轮次');
  // 停追项省去耗时和预测，单槽预算要能放下任意一个活跃项。
  const oneSlot=Math.max(...wide.request.trackedItems.map(item => estimateTimeRequestTokens({ ...wide.request, trackedItems: [item] }, wide.systemPrompt)))+300,seen=[];
  for(let round=0;round<7&&!seen.includes(active.id);round++){
    const prepared=await prepareTimeRequest(source,batches,{fragments:[fragment],inputTokens:oneSlot});assert.equal(prepared.trackedRecords.length,1);seen.push(prepared.trackedRecords[0].id);
    const delivered=await compileTimeResponse({changes:[]},prepared,batches);delivered.id=`stopped-round-${round}`;batches.push(delivered);
  }
  assert.ok(seen[0].startsWith('stopped-'),'正文相关停止项仍可作上下文');assert.ok(seen.includes(active.id),`活跃项应靠等待分取得单槽送审机会：${seen.join(',')}`);
});

test('当前新观察零经过小时仍可评估，未答事项partial不假称全部更新，不凭空新增',async()=>{
  const h=await harness({count:1}),{source,batches}=await seedTimeItems(h,3);const prepared=await prepareTimeRequest(source,batches,{currentReview:true,allowInitialProjection:true});assert.equal(prepared.request.trackedItems[0].observationElapsedHours,0);
  const batch=await compileTimeResponse({changes:[reviewModel(prepared.request).changes[0],{...reviewModel(prepared.request).changes[1],progression:'',assessmentReason:'原观察不足。'}]},prepared,batches);
  assert.equal(batch.status,'partial');assert.equal(batch.currentReview.updated,1);assert.equal(batch.currentReview.insufficient,1);assert.ok(batch.changes[0].projection);assert.equal(batch.itemErrors[0].index,3);assert.equal(replayTimeBatches([...batches,batch],source).length,3);
  const nextPrepared=await prepareTimeRequest(source,[...batches,batch],{currentReview:true,allowInitialProjection:true});const uncertain=await compileTimeResponse(reviewModel(nextPrepared.request,{progression:'',assessmentReason:'没有充分依据。'}),nextPrepared,[...batches,batch]);const priorEstimate=uncertain.changes.find(item=>item.id===batch.changes[0].id);assert.equal(priorEstimate.projection.text,batch.changes[0].projection.text);assert.equal(validTimeProjection(priorEstimate,nextPrepared.request.currentTime),false);
  await assert.rejects(compileTimeResponse({changes:[]},prepared,batches));await assert.rejects(compileTimeResponse({changes:[{itemId:'new',progression:'凭空新增'}]},prepared,batches));
});

test('收尾失败/取消提前消费，通知重载不重试，同确认不重复，新确认明确再授权',async()=>{
  for(const kind of ['fail','cancel']){
    let started,release;const begun=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>release=resolve);
    const h=await harness({generate:async request=>{started();await gate;if(kind==='fail')throw new Error('synthetic model error');return reviewModel(request);}});await seedTimeItems(h,3);
    const plan=await h.runtime.prepareHistoryPlan(),run=h.runtime.organize(plan);await begun;const attempted=await h.store.read(CHAT);assert.equal(attempted.head.currentReviewAttempt.status,'running');
    const stopping=kind==='cancel'?h.runtime.stop():Promise.resolve();release();await Promise.all([run,stopping]);
    h.reload();await h.runtime.runBatch();await h.runtime.organize(plan);assert.equal(h.calls(),1);const retry=await h.runtime.prepareHistoryPlan();assert.equal(retry.retryCurrentReview,true);assert.equal(retry.apiCalls,1);
    await h.runtime.organize(retry);assert.equal(h.calls(),2);
  }
});

test('全重构历史授权等待原稳定范围绑定，一次收尾后新楼常规处理不再加一',async()=>{
  const requests=[];const h=await harness({count:3,unstable:true,generate:request=>{requests.push(request);return request.currentReview?reviewModel(request):bodyModel(request,{progression:''});}});
  const floors=h.source.floors;h.source.floors=[];await h.runtime.authorizeHistory();assert.equal(h.calls(),0);
  h.source.floors=[floors[0]];await h.runtime.runBatch();assert.equal(h.calls(),1);assert.equal(requests[0].currentReview,undefined);
  h.source.floors=floors;await h.runtime.runBatch();assert.equal(h.calls(),3);assert.equal(requests[2].currentReview,true);assert.equal(requests[2].cutoffFloorId,'floor-2');
  await h.runtime.runBatch();assert.equal(h.calls(),3);h.chat.push({is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();assert.equal(h.calls(),4);assert.equal(requests[3].currentReview,undefined);
  const empty=await harness({count:0});await empty.runtime.authorizeHistory();empty.chat.push({is_user:false,mes:raw(0)},{is_user:true,mes:'继续'});await empty.seal();await empty.runtime.runBatch();assert.equal(empty.calls(),1);
});


async function seedMergeItems(h) {
  const source=await h.body(),rows=planTimeBody(source,[],{history:true}).groups.flat(),prepared=await prepareTimeRequest(source,[],{fragments:rows});
  const observations=['共同经历中的手腕轻微影响','共同经历中的膝盖轻微影响','之后碎杯造成的独立划伤'];
  const batch=await compileTimeResponse({changes:observations.map((observation,i)=>bodyModel(prepared.request,{label:`事项${i}`,observation,progression:'',keywords:[['手腕','轻微影响'],['膝盖','轻微影响'],['独立划伤']][i],sourceKeys:[prepared.request.observations[i].sourceKey]}).changes[0])},prepared);
  batch.id='merge-seed';await h.store.putBatch(CHAT,batch);await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:[batch.id]},0);return {source,rows,batches:[batch],items:batch.changes};
}
const mergeProposal=(main,member,description='同一场景共同原因的轻微影响，手腕与膝盖分别保留原日期。')=>({itemId:main.id,mergedItemIds:[member.id],description});
async function saveTimeBatch(h,batch){const stored=await h.store.read(CHAT);await h.store.putBatch(CHAT,batch);await h.store.putHead(CHAT,{...stored.head,batchIds:[...stored.head.batchIds,batch.id]},stored.revision);}

test('真实时间runtime DTO把归并主项状态传到编辑指引', async () => {
  const h = await harness({ count: 3 }), { source, batches, items } = await seedMergeItems(h);
  const prepared = await prepareTimeRequest(source, batches, { currentReview: true, allowInitialProjection: true });
  const response = reviewModel(prepared.request); response.merges = [mergeProposal(items[0], items[1])];
  const merged = await compileTimeResponse(response, prepared, batches);
  await saveTimeBatch(h, merged); await h.runtime.refreshStatus({ force: true });
  const state = h.runtime.getState(), primary = state.trackedItems.find(item => item.id === items[0].id);
  assert.equal(primary.hasMergedMembers, true, 'cacheItems 从真实回放事项派生归并成员布尔值');
  assert.equal(Object.hasOwn(primary, 'mergedItemIds'), false, 'UI DTO 不复制成员 ID 数组');

  const foundationState = { status: 'ready', pluginEnabled: true, chatId: CHAT, foundationStatus: 'ready', memorySnapshotStatus: 'ready', memorySyncStatus: 'idle', memoryWorkBusy: false, memoryEntities: [], floors: [] };
  const foundationRuntime = { getState: () => foundationState, refreshStatus: async () => foundationState, confirmLatest: async () => foundationState };
  const container = new UiNode('main'), documentRef = uiDocument();
  let editor;
  const view = createV3FoundationView({ runtime: foundationRuntime, timeRuntime: h.runtime, documentRef, customImpl: async options => { editor = options.content; return null; } });
  view.setPage('memories'); view.mount(container);
  await uiFlatten(container).find(node => node.textContent === `近期事项（${state.trackedItems.length}）`).click();
  const menu = uiFlatten(editor).find(node => node.className === 'qqj-profile-menu'); menu.open = true;
  await uiFlatten(editor).find(node => node.textContent === '编辑事项').click();
  assert.ok(uiFlatten(editor).some(node => node.textContent === '此项仍有归并成员；请先在“停止项”中恢复追踪所有成员，再修改人物归属。'), '表单消费实际 runtime DTO 并显示解除归并指引');
  view.deactivate();
});

async function seedDeletionHistory(h) {
  const source=await h.body(),cutoff=source.bodyFloors.at(-1),first=source.bodyFloors[0];
  const removed={...rankedItem('delete-me',{status:'active'}),observationKey:'delete-v1'},survivor={...rankedItem('keep-me',{status:'active'}),observationKey:'keep-v1'};
  const coverage={floorId:first.floorId,canonicalFingerprint:first.canonicalFingerprint,timeSourceFingerprint:first.timeSourceFingerprint,from:0,to:first.content.length,totalCharacters:first.content.length};
  const initial={...rankedSeed(source,[removed,survivor],{id:'delete-seed',cutoff}),bodyReads:[coverage],selectedItemIds:[removed.id,survivor.id],resolvedItemIds:[removed.id,survivor.id]};
  const stopped={...removed,status:'completed',previousObservationKey:removed.observationKey,observationKey:'delete-v2'};
  const final={...rankedSeed(source,[stopped],{id:'delete-final',cutoff}),bodyReads:[coverage],selectedItemIds:[removed.id],resolvedItemIds:[removed.id],currentReview:{selectedItemIds:[removed.id],updated:0,insufficient:0,retired:0,merged:0,omitted:0},status:'partial',itemErrors:[{index:1,reason:'旧失败',itemIds:[removed.id]},{index:2,reason:'未知旧失败'}]};
  await h.store.putBatch(CHAT,initial);await h.store.putBatch(CHAT,final);
  await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:[initial.id,final.id],lastRun:{status:'partial',items:2,itemErrors:structuredClone(final.itemErrors)}},0);
  await h.runtime.refreshStatus({force:true});
  return {source,removed:stopped,survivor,initial,final};
}

test('时间批删净化只清结构引用，删主项不激活从项，删从项保留主项正文',()=>{
  const main={id:'main',status:'completed',observationKey:'main-key',mergedItemIds:['member','other'],mergeDescription:'共同描述',mergeEvidenceKey:'evidence',projection:{text:'推测'},reviewAssessment:{reason:'依据'}};
  const member={id:'member',status:'paused',observationKey:'member-key',mergedInto:'main',projection:{text:'从项推测'},reviewAssessment:{reason:'从项依据'}};
  const other={id:'other',status:'paused',observationKey:'other-key',mergedInto:'main'};
  const batch={id:'batch',changes:[main,member,other],mergeGroups:[{itemIds:['main','member','other']}],selectedItemIds:['main','member','other'],resolvedItemIds:['member'],currentReview:{selectedItemIds:['main','member']},itemErrors:[{reason:'located',itemIds:['member']},{reason:'unknown'}],bodyReads:[{floorId:'floor'}]};
  const withoutMember=sanitizeTimeBatchForDeletion(batch,['member']);
  assert.equal(withoutMember.changes.some(item=>item.id==='member'),false);const keptMain=withoutMember.changes.find(item=>item.id==='main');
  assert.deepEqual(keptMain.mergedItemIds,['other']);assert.equal(keptMain.mergeDescription,null);assert.equal(keptMain.projection,null);assert.deepEqual(withoutMember.bodyReads,batch.bodyReads);assert.deepEqual(withoutMember.itemErrors,[{reason:'unknown'}]);
  const withoutMain=sanitizeTimeBatchForDeletion(batch,['main']);const keptMember=withoutMain.changes.find(item=>item.id==='member');
  assert.equal(keptMember.status,'paused');assert.equal(keptMember.mergedInto,null);assert.equal(keptMember.projection,null);assert.deepEqual(withoutMain.selectedItemIds,['member','other']);
});

test('删除头记录清选中事项但保留独立失败状态',()=>{
  const head={lastRun:{status:'partial',currentReview:{selectedItemIds:['gone','kept']},itemErrors:[{reason:'located',itemIds:['gone']}],failedBatchCount:1,failedBodyAttempts:[{cutoffFloorId:'old'}]}};
  const cleaned=sanitizeTimeHeadForDeletion(head,['gone']);
  assert.deepEqual(cleaned.lastRun.currentReview.selectedItemIds,['kept']);assert.equal(cleaned.lastRun.itemErrors,undefined);
  assert.equal(cleaned.lastRun.failedBatchCount,1);assert.equal(cleaned.lastRun.failedBodyAttempts.length,1);assert.equal(cleaned.lastRun.status,'partial');
  const itemOnly=sanitizeTimeHeadForDeletion({lastRun:{status:'partial',itemErrors:[{reason:'located',itemIds:['gone']}]}},['gone']);
  assert.equal(itemOnly.lastRun.status,'completed');
});

test('停止项永久批删换新历史后单次CAS切head，保留共享覆盖且分支不复活',async()=>{
  const h=await harness({count:2}),seed=await seedDeletionHistory(h);assert.equal(h.runtime.getState().stoppedItems.length,1);
  await h.runtime.deleteItems([{itemId:seed.removed.id,observationKey:seed.removed.observationKey}]);
  const stored=await h.store.read(CHAT),replayed=replayTimeBatches(stored.batches,await h.body());
  assert.deepEqual(replayed.map(item=>item.id),[seed.survivor.id]);assert.equal(stored.head.pendingDeletionRecords,undefined);assert.equal(stored.batches.length,2);assert.equal(stored.batches[1].changes.length,0);assert.equal(timeBodyReads(stored.batches,await h.body()).size,1);
  assert.equal(h.back.records.has(`chat-${CHAT}/${seed.initial.id}`),false);assert.equal(h.back.records.has(`chat-${CHAT}/${seed.final.id}`),false);assert.equal(h.calls(),0);
  await h.store.copyPrefix(CHAT,'delete-child',h.source.floors);const child=await h.store.read('delete-child');assert.deepEqual(replayTimeBatches(child.batches,await h.body()).map(item=>item.id),[seed.survivor.id]);
  await assert.rejects(h.runtime.deleteItems([{itemId:seed.survivor.id,observationKey:seed.survivor.observationKey}]),/停止事项/);
});

test('清旧中途失败不假成功，冷重载同入口将已删404与剩余记录收敛',async()=>{
  const h=await harness({count:2}),seed=await seedDeletionHistory(h);let removes=0;
  h.back.setRemoveHook(()=>{removes++;if(removes===2)throw new Error('模拟清理失败');});
  await assert.rejects(h.runtime.deleteItems([{itemId:seed.removed.id,observationKey:seed.removed.observationKey}]),/模拟清理失败/);
  let stored=await h.store.read(CHAT);assert.equal(stored.head.pendingDeletionRecords.length,2);assert.deepEqual(replayTimeBatches(stored.batches,await h.body()).map(item=>item.id),[seed.survivor.id]);assert.equal(h.runtime.getState().pendingDeletionCount,2);
  h.chat.push({is_user:false,mes:raw(2)},{is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();
  stored=await h.store.read(CHAT);assert.equal(stored.head.pendingDeletionRecords.length,2);assert.equal(h.runtime.getState().pendingDeletionCount,2,'新正文处理覆盖lastRun后仍显示待续清');
  await assert.rejects(h.runtime.deleteItems([{itemId:seed.survivor.id,observationKey:seed.survivor.observationKey}]),/先在同一入口完成清理/u);
  assert.equal(h.runtime.getState().pendingDeletionCount,2);assert.ok(replayTimeBatches((await h.store.read(CHAT)).batches,await h.body()).some(item=>item.id===seed.survivor.id));
  h.back.setRemoveHook(null);h.reload();await h.runtime.refreshStatus({force:true});assert.equal(h.runtime.getState().pendingDeletionCount,2);
  await h.runtime.deleteItems([]);stored=await h.store.read(CHAT);assert.equal(stored.head.pendingDeletionRecords,undefined);assert.equal(h.back.records.has(`chat-${CHAT}/${seed.final.id}`),false);assert.equal(h.calls(),0);
});

test('切聊后旧删除失败不覆盖当前状态，成功删除直接结算且不读取年度',async()=>{
  const h=await harness({count:2}),seed=await seedDeletionHistory(h);let attempted=false;
  h.back.setRemoveHook(()=>{if(!attempted){attempted=true;h.setChat('other-chat');h.runtime.invalidate();throw new Error('旧聊天清理失败');}});
  await assert.rejects(h.runtime.deleteItems([{itemId:seed.removed.id,observationKey:seed.removed.observationKey}]),/旧聊天清理失败/u);
  assert.equal(h.runtime.getState().last,null);assert.equal(h.runtime.getState().pendingDeletionCount,0);

  let providerCalls=0;
  const tail=await harness({count:2,annualSettingsProvider:()=>{providerCalls++;return {ready:false};}}),tailSeed=await seedDeletionHistory(tail);
  const beforeCalls=providerCalls;
  await tail.runtime.deleteItems([{itemId:tailSeed.removed.id,observationKey:tailSeed.removed.observationKey}]);
  assert.equal(providerCalls,beforeCalls,'已保存的删除直接结算，不等待无关年度读取');
  tail.setChat('other-chat');tail.runtime.invalidate();
  assert.equal(tail.runtime.getState().last,null);assert.equal(tail.runtime.getState().pendingDeletionCount,0);
});

test('旧后端能力不足与head CAS失败都不改原清单',async()=>{
  const unsupported=await harness({count:2}),first=await seedDeletionHistory(unsupported),before=JSON.stringify([...unsupported.back.records]);unsupported.back.setPermanentDelete(false);
  await assert.rejects(unsupported.runtime.deleteItems([{itemId:first.removed.id,observationKey:first.removed.observationKey}]),error=>error.code==='QQJ_TIME_PERMANENT_DELETE_UNAVAILABLE');assert.equal(JSON.stringify([...unsupported.back.records]),before);
  const conflicted=await harness({count:2}),second=await seedDeletionHistory(conflicted),originalPut=conflicted.back.client.put.bind(conflicted.back.client);let failed=false;
  conflicted.back.client.put=async(c,id,data,revision,options)=>{if(id==='v3-time-head'&&revision>0&&!failed){failed=true;throw Object.assign(new Error('head conflict'),{status:409});}return originalPut(c,id,data,revision,options);};
  await assert.rejects(conflicted.runtime.deleteItems([{itemId:second.removed.id,observationKey:second.removed.observationKey}]),/head conflict/);
  const stored=await conflicted.store.read(CHAT);assert.deepEqual(stored.head.batchIds,[second.initial.id,second.final.id]);assert.ok(replayTimeBatches(stored.batches,await conflicted.body()).some(item=>item.id===second.removed.id));assert.equal(stored.head.pendingDeletionRecords,undefined);
});

test('净化副本准备写入失败时原head清单保持可回放',async()=>{
  const h=await harness({count:2}),seed=await seedDeletionHistory(h),originalPut=h.back.client.put.bind(h.back.client),recordsBefore=[...h.back.records.keys()];
  h.back.client.put=async(collection,id,data,revision,options)=>{
    if(id.startsWith('v3-time-batch-')) throw new Error('净化副本准备失败');
    return originalPut(collection,id,data,revision,options);
  };
  await assert.rejects(h.runtime.deleteItems([{itemId:seed.removed.id,observationKey:seed.removed.observationKey}]),/净化副本准备失败/u);
  const stored=await h.store.read(CHAT);
  assert.deepEqual(stored.head.batchIds,[seed.initial.id,seed.final.id]);assert.equal(stored.head.pendingDeletionRecords,undefined);
  assert.ok(replayTimeBatches(stored.batches,await h.body()).some(item=>item.id===seed.removed.id));
  assert.deepEqual([...h.back.records.keys()],recordsBefore);
});

test('同响应归并共同经历保来源/日期与人工原观察，独立原因保留，后续仅主项跟进/召回',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h);let prepared=await prepareTimeRequest(source,batches,{fragments:rows});
  const batch=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1])]},prepared,batches);
  const replay=replayTimeBatches([...batches,batch],source),main=replay.find(item=>item.id===items[0].id),member=replay.find(item=>item.id===items[1].id);
  assert.equal(main.observation,items[0].observation);assert.deepEqual(main.observationTime,items[0].observationTime);assert.deepEqual(main.occurrenceTime,items[0].occurrenceTime);assert.equal(main.sourceRefs.length,2);assert.equal(member.mergedInto,main.id);assert.equal(member.status,'paused');assert.deepEqual(member.observationTime,items[1].observationTime);assert.equal(replay.find(item=>item.id===items[2].id).status,'active');
  assert.deepEqual(main.keywords,['手腕','轻微影响']);assert.deepEqual(member.keywords,['膝盖','轻微影响'],'归并保留每项既有关键词');
  prepared=await prepareTimeRequest(source,[...batches,batch],{currentReview:true,allowInitialProjection:true});assert.equal(prepared.request.trackedItems.length,2);assert.equal(prepared.request.trackedItems.some(item=>item.id===member.id),false);assert.equal(prepared.request.trackedItems.find(item=>item.id===main.id).mergedObservations[0].observation,member.observation);
  const review=await compileTimeResponse(reviewModel(prepared.request),prepared,[...batches,batch]);assert.deepEqual(review.changes.find(item=>item.id===main.id).keywords,['手腕','轻微影响']);const projected=timeRecallProjection(replayTimeBatches([...batches,batch,review],source),{entities:[],currentState:[],identityProjection:{}},prepared.request.currentTime);assert.equal(projected.reminders.length,2);assert.equal(projected.reminders.some(item=>item.itemId===member.id),false);assert.match(projected.reminders.find(item=>item.itemId===main.id).text,/事项0（归并：.*手腕与膝盖.*）：观察于.*当前推测/);
});

test('N+1同次归并成员算已处理，不漏答，不需要单独API',async()=>{
  let proposal;const h=await harness({count:3,generate:request=>({changes:reviewModel(request).changes.filter(change=>change.itemId!==proposal.mergedItemIds[0]),merges:[proposal]})});const {items}=await seedMergeItems(h);proposal=mergeProposal(items[0],items[1]);
  const plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.apiCalls,1);await h.runtime.organize(plan);const stored=await h.store.read(CHAT),batch=stored.batches.at(-1);
  assert.equal(h.calls(),1);assert.equal(batch.status,undefined);assert.equal(batch.currentReview.updated,2);assert.equal(batch.currentReview.merged,1);assert.equal(h.runtime.getState().trackedItems.length,2);assert.match(h.runtime.getState().last.message,/归并退出 1 项/);
});

test('错误组隔离不暂停从项，合法独立变化保存；归并回放坏前置键全组不应用',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h),prepared=await prepareTimeRequest(source,batches,{fragments:rows});
  const independent=bodyModel(prepared.request,{itemId:items[2].id,sourceKeys:[],status:'cancelled'}).changes[0];
  for (const merges of [null, {}, Array(41).fill(null)]) {
    const value=await compileTimeResponse({changes:[independent],merges},prepared,batches);
    assert.deepEqual(value.changes.map(row=>row.id),[items[2].id]);
  }
  const badMain=bodyModel(prepared.request,{itemId:items[0].id,sourceKeys:['unknown']}).changes[0];
  const pausedMember=bodyModel(prepared.request,{itemId:items[1].id,sourceKeys:[],status:'paused'}).changes[0];
  const partial=await compileTimeResponse({changes:[badMain,pausedMember,independent],merges:[mergeProposal(items[0],items[1])]},prepared,batches);
  assert.equal(partial.status,'partial');assert.deepEqual(partial.bodyReads,[]);assert.equal(partial.changes.length,1);assert.equal(partial.changes[0].id,items[2].id);assert.equal(replayTimeBatches([...batches,partial],source).find(item=>item.id===items[1].id).status,'active');
  const reviewPrepared=await prepareTimeRequest(source,batches,{currentReview:true,allowInitialProjection:true}),reviewChanges=reviewModel(reviewPrepared.request).changes;
  const reviewPartial=await compileTimeResponse({changes:reviewChanges.map(change=>change.itemId===items[0].id?{...change,sourceKeys:['unknown']}:change),merges:[mergeProposal(items[0],items[1])]},reviewPrepared,batches);
  assert.deepEqual(reviewPartial.changes.map(item=>item.id),[items[2].id]);assert.equal(reviewPartial.currentReview.updated,1);assert.equal(reviewPartial.currentReview.insufficient,0);assert.equal(reviewPartial.currentReview.merged,0);assert.equal(reviewPartial.status,'partial');
  const valid=await compileTimeResponse({changes:[independent],merges:[mergeProposal(items[0],items[1])]},prepared,batches);const broken=structuredClone(valid);broken.changes.find(item=>item.id===items[1].id).previousObservationKey='broken';const replay=replayTimeBatches([...batches,broken],source);assert.equal(replay.find(item=>item.id===items[0].id).mergedItemIds,undefined);assert.equal(replay.find(item=>item.id===items[1].id).status,'active');assert.equal(replay.find(item=>item.id===items[2].id).status,'cancelled');
  for(const merges of [[mergeProposal(items[0],items[0])],[mergeProposal(items[0],items[1]),mergeProposal(items[2],items[1])],[{...mergeProposal(items[0],items[1]),mergedItemIds:['unknown']}]] ) {
    if(merges.some(group=>group.itemId===items[2].id)) await assert.rejects(compileTimeResponse({changes:[independent],merges},prepared,batches),error=>error.code==='QQJ_TIME_INVALID');
    else {const value=await compileTimeResponse({changes:[independent],merges},prepared,batches);assert.equal(value.status,'partial');assert.equal(value.mergeGroups,undefined);}
  }
});

test('连续归并写时展平，旧从项ID/同来源重试沿最终主项，原身份key稳定',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h);let prepared=await prepareTimeRequest(source,batches,{fragments:rows});const first=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1])]},prepared,batches);
  prepared=await prepareTimeRequest(source,[...batches,first],{fragments:rows});const again=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1],'同义描述不应刷新观察')]},prepared,[...batches,first]);assert.equal(again.changes.find(item=>item.id===items[0].id).observationKey,first.changes.find(item=>item.id===items[0].id).observationKey);
  const second=await compileTimeResponse({changes:[],merges:[mergeProposal(items[2],items[0])]},prepared,[...batches,first]);let replay=replayTimeBatches([...batches,first,second],source);assert.equal(replay.filter(item=>item.status==='active').length,1);assert.equal(replay.find(item=>item.id===items[1].id).mergedInto,items[2].id);assert.deepEqual(new Set(replay.find(item=>item.id===items[2].id).mergedItemIds),new Set([items[0].id,items[1].id]));
  prepared=await prepareTimeRequest(source,[...batches,first,second],{currentReview:true,allowInitialProjection:true});const oldId=await compileTimeResponse({changes:[{itemId:items[1].id,progression:'共同经历当前仍待观察。'}]},prepared,[...batches,first,second]);assert.equal(oldId.changes[0].id,items[2].id);
  prepared=await prepareTimeRequest(source,[...batches,first,second],{fragments:[rows[1]]});const retry=await compileTimeResponse(bodyModel(prepared.request,{label:items[1].label,observation:items[1].observation}),prepared,[...batches,first,second]);assert.equal(retry.changes[0].id,items[2].id);assert.equal(retry.changes[0].sourceIdentity,items[2].sourceIdentity);assert.equal(replayTimeBatches([...batches,first,second,retry],source).filter(item=>item.status==='active').length,1);
});

test('同批恢复多个归并成员正确合并主项变化',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h);let prepared=await prepareTimeRequest(source,batches,{fragments:rows});
  const first=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1])]},prepared,batches);
  prepared=await prepareTimeRequest(source,[...batches,first],{fragments:rows});const second=await compileTimeResponse({changes:[],merges:[mergeProposal(items[2],items[0])]},prepared,[...batches,first]);
  const prior=replayTimeBatches([...batches,first,second],source),members=prior.filter(item=>item.mergedInto===items[2].id);assert.equal(members.length,2);
  const edit=await compileTimeEdits(members.map(item=>({itemId:item.id,observationKey:item.observationKey,fields:{status:'active'}})),source,'restore-many',prior);
  const replay=replayTimeBatches([...batches,first,second,edit],source),main=replay.find(item=>item.id===items[2].id);
  assert.equal(replay.filter(item=>item.status==='active').length,3);assert.deepEqual(main.mergedItemIds,[]);assert.equal(main.mergeDescription,null);assert.equal(edit.mergeGroups.length,1);assert.deepEqual(new Set(edit.mergeGroups[0].itemIds),new Set([main.id,...members.map(item=>item.id)]));
});

test('归并成员不能单独退休主项，混合严重度须按完整归并项判断',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h);let prepared=await prepareTimeRequest(source,batches,{fragments:rows});const merge=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1])]},prepared,batches);
  const member=merge.changes.find(item=>item.mergedInto===items[0].id);member.observation='严重慢性损伤仍在持续，不能按轻微短期影响退出';
  prepared=await prepareTimeRequest(source,[...batches,merge],{currentReview:true,allowInitialProjection:true});
  assert.match(TIME_CURRENT_REVIEW_PROMPT,/全部mergedObservations整体判断/);assert.match(TIME_CURRENT_REVIEW_PROMPT,/任一成员属严重、慢性、后遗或仍持续影响时，整项不退出/);
  const retired=await compileTimeResponse({changes:prepared.request.trackedItems.map(item=>item.id===items[0].id
    ? {itemId:member.id,progression:'',assessmentReason:'',retirementReason:'轻微共同影响经过足够故事时间，未见持续信号'}
    : {itemId:item.id,progression:'仍待后续观察确认。',assessmentReason:'',retirementReason:''})},prepared,[...batches,merge]);
  assert.equal(retired.status,'partial');assert.equal(retired.changes.length,1);assert.equal(retired.changes[0].id,items[2].id);assert.equal(retired.currentReview.retired,0);assert.match(retired.itemErrors[0].reason,/退出跟进只允许已有活跃身体事项/);
  assert.equal(replayTimeBatches([...batches,merge,retired],source).find(item=>item.id===items[0].id).status,'active');
});

test('人工解除归并原ID独立，主项描述推测失效，旧观察不能立即重归并，新事实可继续',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h);let prepared=await prepareTimeRequest(source,batches,{fragments:rows});const merge=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1])]},prepared,batches);await saveTimeBatch(h,merge);await h.runtime.refreshStatus();const merged=h.runtime.getState().stoppedItems[0];assert.equal(merged.mergedInto,items[0].id);
  await h.runtime.editItem(merged.id,{status:'active',label:'人工独立更正'},merged.observationKey);const stored=await h.store.read(CHAT);let replay=replayTimeBatches(stored.batches,await h.body());const restored=replay.find(item=>item.id===merged.id),main=replay.find(item=>item.id===items[0].id);assert.equal(restored.mergedInto,null);assert.equal(restored.id,items[1].id);assert.equal(main.mergedItemIds.length,0);assert.equal(main.mergeDescription,null);assert.equal(main.projection,null);assert.equal(h.calls(),0);
  prepared=await prepareTimeRequest(await h.body(),stored.batches,{currentReview:true,allowInitialProjection:true});assert.equal(prepared.request.trackedItems.find(item=>item.id===restored.id).label,'人工独立更正');const rejected=await compileTimeResponse({...reviewModel(prepared.request),merges:[mergeProposal(main,restored)]},prepared,stored.batches);assert.equal(rejected.status,'partial');assert.equal(rejected.mergeGroups,undefined);
  h.chat.push({is_user:false,mes:raw(3,'阿岚独立事项出现新观察。')},{is_user:true,mes:'继续'});await h.seal();const fresh=await h.body();const fragment=planTimeBody(fresh,stored.batches,{history:true}).groups.flat().find(row=>row.floorId==='floor-4');prepared=await prepareTimeRequest(fresh,stored.batches,{fragments:[fragment]});const update=bodyModel(prepared.request,{itemId:restored.id,label:restored.label,observation:'新观察仍有轻微影响'}).changes[0];const allowed=await compileTimeResponse({changes:[update],merges:[mergeProposal(main,restored)]},prepared,stored.batches);assert.ok(allowed.mergeGroups);assert.equal(allowed.changes.find(item=>item.id===restored.id).mergedInto,main.id);
});

test('人工编辑仍归并暂停的从项观察与时间，同步使主项旧共同描述及推测失效',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h);let prepared=await prepareTimeRequest(source,batches,{fragments:rows});
  const merge=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1])]},prepared,batches);await saveTimeBatch(h,merge);
  prepared=await prepareTimeRequest(source,[...batches,merge],{currentReview:true,allowInitialProjection:true});const review=await compileTimeResponse(reviewModel(prepared.request),prepared,[...batches,merge]);await saveTimeBatch(h,review);await h.runtime.refreshStatus();
  const priorItems=replayTimeBatches([...batches,merge,review],source),priorMain=priorItems.find(item=>item.id===items[0].id);
  const mainEdit=await compileTimeEdit({...priorMain,stateRefs:[{stateId:'linked',sourceFloorId:'floor-1'}]},{observation:'人工更正主项原观察',observationTime:'2026-05-09 09:00'},source,'manual-main',priorItems),editedMain=mainEdit.changes[0];
  assert.equal(editedMain.mergeDescription,null);assert.equal(editedMain.mergeEvidenceKey,null);assert.equal(editedMain.projection,null);assert.deepEqual(editedMain.mergedItemIds,[items[1].id]);
  const correction=timeRecallProjection([editedMain],{entities:[],currentState:[{subjectEntityId:editedMain.subjectEntityId,core:[{stateId:'linked',sourceFloorId:'floor-1',text:'原状态'}],adaptive:[],situational:[]}],identityProjection:{}},prepared.request.currentTime).corrections;
  assert.match(Object.values(correction)[0].text,/事项0：观察于2026-05-09 09:00；发生于2026-04-30；距发生3天；当前状态待新观察确认/);assert.equal(Object.values(correction)[0].text.includes('人工更正主项原观察'),false);assert.equal(Object.values(correction)[0].text.includes(priorMain.mergeDescription),false);
  const editedPrepared=await prepareTimeRequest(source,[...batches,merge,review,mainEdit],{currentReview:true,allowInitialProjection:true});assert.equal(editedPrepared.request.trackedItems.find(item=>item.id===priorMain.id).mergeDescription,null);assert.equal(editedPrepared.request.trackedItems.find(item=>item.id===priorMain.id).mergedObservations[0].itemId,items[1].id);
  const member=h.runtime.getState().stoppedItems.find(item=>item.id===items[1].id);await h.runtime.editItem(member.id,{observation:'人工确认膝盖影响已更正',observationTime:'2026-05-09 12:00'},member.observationKey);
  const stored=await h.store.read(CHAT),edited=stored.batches.at(-1),replayed=replayTimeBatches(stored.batches,source),main=replayed.find(item=>item.id===items[0].id),currentMember=replayed.find(item=>item.id===member.id);
  assert.equal(edited.changes.length,2);assert.deepEqual(new Set(edited.mergeGroups[0].itemIds),new Set([main.id,member.id]));assert.equal(currentMember.status,'paused');assert.equal(currentMember.mergedInto,main.id);assert.equal(currentMember.observation,'人工确认膝盖影响已更正');assert.equal(currentMember.observationTime.date,'2026-05-09');assert.deepEqual(main.mergedItemIds,[member.id]);assert.equal(main.mergeDescription,null);assert.equal(main.projection,null);assert.equal(main.observation,items[0].observation);assert.equal(h.calls(),0);
  prepared=await prepareTimeRequest(source,stored.batches,{currentReview:true,allowInitialProjection:true});assert.equal(prepared.request.trackedItems.find(item=>item.id===main.id).mergedObservations[0].observation,currentMember.observation);assert.equal(timeRecallProjection(replayed,{entities:[],currentState:[],identityProjection:{}},prepared.request.currentTime).reminders.some(item=>item.itemId===main.id),false);
  const broken=structuredClone(edited);broken.changes.find(item=>item.id===member.id).previousObservationKey='changed';const unchanged=replayTimeBatches([...batches,merge,review,broken],source);assert.equal(unchanged.find(item=>item.id===member.id).observation,member.observation);assert.ok(unchanged.find(item=>item.id===main.id).projection);
});

test('完整归并前缀才继承，旧记录正常回放，人工当前版本输入保留且合并不撤纠正',async()=>{
  const h=await harness({count:3}),{source,rows,batches,items}=await seedMergeItems(h);const manual=await compileTimeEdit(items[0],{label:'人工名称',observation:'人工修订的当前观察'},source,'manual');const prepared=await prepareTimeRequest(source,[...batches,manual],{fragments:rows});assert.equal(prepared.request.trackedItems.find(item=>item.id===items[0].id).observation,'人工修订的当前观察');
  const merge=await compileTimeResponse({changes:[],merges:[mergeProposal(items[0],items[1])]},prepared,[...batches,manual]);assert.equal(merge.changes.find(item=>item.id===items[0].id).observation,'人工修订的当前观察');await saveTimeBatch(h,manual);await saveTimeBatch(h,merge);
  await h.store.copyPrefix(CHAT,'merge-child',source.floors);const child=await h.store.read('merge-child');assert.equal(replayTimeBatches(child.batches,source).filter(item=>item.status==='active').length,2);assert.ok(child.batches.at(-1).mergeGroups);
  const changed=source.floors.map(floor=>floor.id==='floor-2'?{...floor,canonicalFingerprint:'changed'}:floor);await h.store.copyPrefix(CHAT,'merge-edited-child',changed);assert.equal((await h.store.read('merge-edited-child')).batches.some(batch=>batch.mergeGroups),true);
});


test('旧观察解析恢复计算但completed收尾签名未变仍不重开，面板使用有效视图',async()=>{
  const h=await harness({generate:bodyModel,tags:'Ti'});
  h.chat[0].mes='<Ti>七月十七10:30</Ti>阿岚手腕擦伤仍疼痛。';
  h.chat[2].mes='<Ti>7月19日20:30</Ti>阿岚仍有不适。';
  await h.seal();await h.runtime.organize(await h.runtime.prepareHistoryPlan());assert.equal(h.calls(),2);
  for(const envelope of h.back.records.values()) for(const item of envelope.data.changes??[]) {
    item.observationTime={raw:'七月十七10:30',date:null,day:null,year:null,month:null,monthDay:null,minute:null,clock:null};
    item.projection=null;item.reviewAssessment={reason:'缺少明确时间，无法可靠判断当前进展。',applicableTime:projectTime('7月19日20:30'),observationKey:item.observationKey};
  }
  h.reload();await h.runtime.refreshStatus();
  assert.equal(h.runtime.getState().trackedItems[0].observationElapsedHours,undefined,'派生视图不复制仅模型输入使用的经过时间');
  assert.equal(h.runtime.getState().trackedItems[0].elapsedDays,undefined);
  assert.equal(h.runtime.getState().trackedItems[0].observationTime.monthDay,17);
  const plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.floorCount,0);assert.equal(plan.currentReview,false);assert.equal(plan.apiCalls,0);
  assert.equal(h.calls(),2,'读取计算视图不调用模型或改变重试策略');
});

test('冷读投影视图携带同一推测的生成时刻，并复用同日六小时内旧推测', async () => {
  const h = await harness({ count: 1 }), { source, batches } = await seedTimeItems(h, 1);
  const prepared = await prepareTimeRequest(source, batches, { currentReview: true, allowInitialProjection: true });
  assert.equal(prepared.initialProjectionPending, undefined, '无消费者的初次推演标记不再返回');
  const batch = await compileTimeResponse(reviewModel(prepared.request), prepared, batches);
  const currentTime = prepared.request.currentTime;
  assert.ok(Number.isInteger(currentTime.minute) && currentTime.minute >= 60, 'fixture有可比故事时钟');
  const minute = currentTime.minute - 60;
  const projectionTime = { ...currentTime, minute, clock: `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}` };
  batch.changes[0].projection.applicableTime = projectionTime;
  await saveTimeBatch(h, batch);
  h.reload(); await h.runtime.refreshStatus();
  const item = h.runtime.getState().trackedItems[0];
  assert.equal(item.projection, batch.changes[0].projection.text);
  assert.deepEqual(item.projectionTime, projectionTime, '显示时间与仍有效的原推测对象同源');
  assert.equal(item.elapsedDays, undefined); assert.equal(item.observationElapsedHours, undefined); assert.equal(item.oldProjection, undefined);
});

test('时间batch冷读最多16路、保持head顺序且传播单项读取失败', async () => {
  async function readFixture(failAt = -1) {
    const ids = Array.from({ length: 41 }, (_, index) => `batch-${index}`);
    let active = 0, peak = 0;
    const failure = new TypeError('batch read failed');
    const client = { async get(_collection, id) {
      if (id === 'v3-time-head') return { revision: 3, data: { schemaVersion: 1, chatId: CHAT, batchIds: ids } };
      active += 1; peak = Math.max(peak, active);
      try {
        await new Promise(resolve => setTimeout(resolve, Number(id.slice(6)) % 3));
        if (Number(id.slice(6)) === failAt) throw failure;
        return { revision: Number(id.slice(6)) + 1, data: { schemaVersion: 1, chatId: CHAT, id, order: Number(id.slice(6)) } };
      } finally { active -= 1; }
    } };
    return { result: await createTimeStore({ client }).read(CHAT), peak, failure };
  }
  const loaded = await readFixture();
  assert.ok(loaded.peak <= 16, `实际峰值并发为 ${loaded.peak}`);
  assert.deepEqual(loaded.result.batches.map(batch => batch.order), Array.from({ length: 41 }, (_, index) => index));
  assert.deepEqual(loaded.result.batchRecords.map(record => record.id), Array.from({ length: 41 }, (_, index) => `batch-${index}`));

  const ids = Array.from({ length: 41 }, (_, index) => `batch-${index}`);
  const failure = new TypeError('batch read failed');
  const client = { async get(_collection, id) {
    if (id === 'v3-time-head') return { revision: 3, data: { schemaVersion: 1, chatId: CHAT, batchIds: ids } };
    await new Promise(resolve => setImmediate(resolve));
    if (id === 'batch-7') throw failure;
    return { revision: 1, data: { schemaVersion: 1, chatId: CHAT, id } };
  } };
  await assert.rejects(createTimeStore({ client }).read(CHAT), error => error === failure);
});

test('迁移时间来源只解析B活动楼，冻结楼同号locator不重绑且历史时间依赖仍可回放', async () => {
  const h = await harness({ count: 1 });
  const frozen = h.source.floors[0];
  const aliasId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const carried = { is_user: false, mes: h.chat[0].mes, extra: { [MIGRATION_ALIAS_KEY]: aliasId } };
  const liveMessage = { is_user: false, mes: raw(9, '阿岚在新楼继续处理同一件事。') };
  const targetChat = [carried, { is_user: true, mes: '继续' }, liveMessage, { is_user: true, mes: '回复' }];
  const scanned = await scanAssistantCandidates(targetChat, { chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', captureRawContent: true });
  const liveCandidate = scanned.find(candidate => candidate.hostLocator.messageIndex === 2);
  const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const liveFloor = createFloorRecord({ candidate: liveCandidate, id: 'live-floor', chatId: targetId, narrativeGeneration: 'target-generation' });
  const reachable = { ...h.source, root: { ...h.source.root, chatId: targetId }, floors: [frozen, liveFloor], migrationDescriptor: {
    frozenFloorIds: [frozen.id], carriedAliases: [{ aliasId, floorId: frozen.id, targetMessageIndex: 0,
      rawFingerprint: frozen.content.rawFingerprint, canonicalFingerprint: frozen.content.canonicalFingerprint }],
    floorOrigins: [{ floorId: frozen.id, sourceChatId: CHAT, sourceHostChatId: 'host', sourceMessageIndex: 0, swipeId: null, selectedSwipeIndex: 0 }],
    recordRefs: { timeBatchIds: ['source-batch-1'] },
  } };
  const body = await readTimeBody(reachable, { chat: targetChat, chatId: 'B-file', context: { chatMetadata: { qianqianjie: { chatId: targetId } } } });
  assert.deepEqual(body.floors.map(floor => floor.id), [frozen.id, liveFloor.id]);
  assert.deepEqual(body.bodyFloors.map(floor => floor.floorId), [liveFloor.id]);
  assert.equal(body.bodyFloors[0].assistantSeq, frozen.assistantSeq + 1);
  assert.equal(body.bodyFloors[0].hostLocator.messageIndex, 2);
  assert.equal(body.bodyFloors[0].rawContent, liveMessage.mes);
  assert.equal(body.floors[0].hostLocator.messageIndex, frozen.hostLocator.messageIndex, 'B同号旧楼不得替换冻结来源locator');
});

test('迁移后的正式时间runtime保留旧批次人工停止项并从B首个真实楼继续', async () => {
  const h = await harness({ count: 1, generate: bodyModel });
  await h.runtime.runBatch();
  const oldItem = h.runtime.getState().trackedItems[0];
  assert.ok(oldItem, 'A 已有正式时间事项');
  await h.runtime.editItem(oldItem.id, { status: 'cancelled' }, oldItem.observationKey);
  const frozen = h.source.floors[0], targetId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const aliasId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const carried = { is_user: false, mes: h.chat[0].mes, extra: { [MIGRATION_ALIAS_KEY]: aliasId } };
  const liveMessage = { is_user: false, mes: raw(9, '阿岚在新楼继续处理同一件事。') };
  h.chat.splice(0, h.chat.length, carried, { is_user: true, mes: '继续' }, liveMessage, { is_user: true, mes: '回复' });
  const scanned = await scanAssistantCandidates(h.chat, { chatId: targetId, captureRawContent: true });
  const candidate = scanned.find(value => value.hostLocator.messageIndex === 2);
  const liveFloor = createFloorRecord({ candidate, id: 'live-floor', chatId: targetId, narrativeGeneration: 'target-generation' });
  h.source.root = { ...h.source.root, chatId: targetId, narrativeGeneration: 'target-generation' };
  h.source.floors = [frozen, liveFloor];
  h.source.migrationDescriptor = { frozenFloorIds: [frozen.id], carriedAliases: [{ aliasId, floorId: frozen.id, targetMessageIndex: 0,
    rawFingerprint: frozen.content.rawFingerprint, canonicalFingerprint: frozen.content.canonicalFingerprint }],
    floorOrigins: [{ floorId: frozen.id, sourceChatId: CHAT, sourceHostChatId: 'host', sourceMessageIndex: 0, swipeId: null, selectedSwipeIndex: 0 }],
    recordRefs: { timeBatchIds: [(await h.store.read(CHAT)).head.batchIds[0]] } };
  const sourceHeadBeforeCopy = (await h.store.read(CHAT)).head;
  const copiedTime = await h.store.copyPrefix(CHAT, targetId, h.source.floors, undefined, { migration: true });
  assert.deepEqual(copiedTime.batchIds, sourceHeadBeforeCopy.batchIds);
  assert.deepEqual(copiedTime.sourceHeadSnapshot, sourceHeadBeforeCopy, '迁移返回复用同次正式copy读到的A head快照');
  const copied = await h.store.read(targetId);
  assert.deepEqual(copied.head.bodyStart, { awaitingFirst: true });
  assert.equal(replayTimeBatches(copied.batches, await h.body()).find(item => item.id === oldItem.id)?.status, 'cancelled', '旧人工停止状态保持在原历史批次中');
  h.setChat(targetId); h.runtime.invalidate(); await h.runtime.refreshStatus({ force: true });
  const callsBefore = h.calls();
  await h.runtime.runBatch();
  assert.equal(h.calls(), callsBefore + 1, 'B 首个真实正文楼触发一次正式时间任务');
  const target = await h.store.read(targetId);
  const replayed = replayTimeBatches(target.batches, await h.body());
  assert.equal(target.batches.length, copied.batches.length + 1);
  assert.equal(target.batches.at(-1).cutoffFloorId, liveFloor.id);
  assert.equal(replayed.find(item => item.id === oldItem.id)?.status, 'cancelled');
  assert.ok(replayed.some(item => item.sourceRefs?.some(ref => ref.floorId === liveFloor.id)), '新时间事项引用B真实楼');
});

test('190人工新建在空时间头保存独立身份，冷读和下一正文沿原ID更新',async()=>{
 const h=await harness({count:1,generate:request=>({changes:[{itemId:request.trackedItems[0]?.id??null,sourceKeys:[request.observations.at(-1).sourceKey],subjectEntityId:PERSON,subjectName:'阿岚',type:'body',label:'人工伤情',observation:'新正文确认仍有不适',occurrenceTime:'',dueTime:'',periodDays:null,status:'completed',stateRefs:[],progression:''}]})});
 h.source.entities.push({id:PERSON,displayName:'阿岚',aliases:[],entityType:'person',recordStatus:'active',status:'active'});
 await h.runtime.createItem({subjectEntityId:PERSON,type:'body',label:'人工伤情',observation:'人工记录的轻微伤情',observationTime:'',occurrenceTime:'',dueTime:'',periodDays:''});
 assert.equal(h.calls(),0);let stored=await h.store.read(CHAT),item=h.runtime.getState().trackedItems[0];assert.ok(item.id);assert.equal(item.status,'active');assert.equal(item.projection,null);assert.equal(stored.batches[0].changes[0].previousObservationKey,null);assert.deepEqual(stored.batches[0].changes[0].sourceRefs,[]);assert.deepEqual(stored.batches[0].sourceKeys,[]);assert.equal(stored.batches[0].manualEdit,true);
 const originalId=item.id;await h.reload().refreshStatus();assert.equal(h.runtime.getState().trackedItems[0].id,originalId);
 h.chat.push({is_user:false,mes:raw(1,'阿岚的人工伤情仍有不适。')},{is_user:true,mes:'继续'});await h.seal();await h.runtime.runBatch();assert.equal(h.calls(),1);stored=await h.store.read(CHAT);assert.equal(replayTimeBatches(stored.batches,await h.body())[0].id,originalId);assert.equal(replayTimeBatches(stored.batches,await h.body())[0].observation,'新正文确认仍有不适');assert.equal(replayTimeBatches(stored.batches,await h.body())[0].status,'completed','创建默认active不锁后续状态');
 const target='dddddddd-dddd-4ddd-8ddd-dddddddddddd';await h.store.copyPrefix(CHAT,target,[h.source.floors[0]]);const prefix=await h.store.read(target);assert.equal(prefix.batches.length,1);assert.equal(prefix.batches[0].changes[0].id,originalId);
});

test('190同内容人工新建仍有不同身份和观察键',async()=>{
 const h=await harness({count:1});h.source.entities.push({id:PERSON,displayName:'阿岚',aliases:[],entityType:'person',recordStatus:'active',status:'active'});const fields={subjectEntityId:PERSON,type:'body',label:'人工观察',observation:'人工登记的当前状态'};
 await h.runtime.createItem(fields);await h.runtime.createItem(fields);const items=h.runtime.getState().trackedItems;assert.equal(items.length,2);assert.notEqual(items[0].id,items[1].id);assert.notEqual(items[0].observationKey,items[1].observationKey);assert.equal(h.calls(),0);
});

test('time正式请求读取配对USER与AI，USER-only新人物事实能编译而后置USER不借入', async () => {
  const h = await harness({ count: 1 });
  const userText = '程宁说今晚20:00要交还钥匙。';
  h.chat.unshift({ is_user: true, mes: userText }); await h.seal();
  const source = await h.body(), plan = planTimeBody(source, [], { history: true });
  const prepared = await prepareTimeRequest(source, [], { fragments: plan.groups[0] });
  assert.ok(prepared.request.observations.some(item => item.description.includes(userText)));
  assert.ok(prepared.request.observations.every(item => !item.description.includes('继续')));
  assert.ok(plan.groups.flat().some(item => item.sourceParts?.some(part => part.sourceType === 'precedingUserInput' && part.sourceSnapshotIndex === 0)));
  const response = { changes: [{ itemId: null, subjectEntityId: null, subjectName: '程宁', type: 'deadline', label: '交还钥匙',
    observation: '程宁约定今晚20:00交还钥匙', occurrenceTime: '', dueTime: '今晚20:00', periodDays: null,
    status: 'active', stateRefs: [], progression: '', sourceKeys: [prepared.request.observations[0].sourceKey] }] };
  const batch = await compileTimeResponse(response, prepared);
  assert.equal(batch.changes.length, 1);
  assert.equal(batch.changes[0].subjectName, '程宁');
  assert.equal(batch.itemErrors?.length ?? 0, 0);
  assert.ok(batch.bodyReads[0].userInputFingerprint);
  const legacyMemory = { id: 'legacy', floorId: source.floors[0].id, recordStatus: 'active', summary: { aiText: '旧摘要' } };
  h.source.floorMemories = [legacyMemory];
  const legacy = await h.body();
  assert.equal(legacy.bodyFloors[0].userInputFingerprint, undefined, '已有旧memory缺快照不借当前host输入');
});

test('time长USER沿原区间规划只读一次且带来源角色，完整旧版及partial不自动重读', async () => {
  const h = await harness({ count: 1 });
  const baseline = await h.body();
  const oldPlan = planTimeBody(baseline, [], { history: true });
  const oldPrepared = await prepareTimeRequest(baseline, [], { fragments: oldPlan.groups[0] });
  const oldBatch = await compileTimeResponse(bodyModel(oldPrepared.request), oldPrepared);
  const floorId = h.source.floors[0].id;
  const longText = Array.from({ length: 1000 }, (_, index) => `第${index}项行程已交代。`).join('\n');
  h.source.floorMemories = [{ id: 'memory-with-user', floorId, recordStatus: 'active', sourceUserInputSnapshot: { messages: [
    { content: longText, messageIndex: 0, swipeId: null, selectedSwipeIndex: null },
  ] } }];
  const source = await h.body();
  const newPlan = planTimeBody(source, [], { history: true, inputTokens: 6000 });
  assert.ok(newPlan.groups.length > 1);
  const ranges = newPlan.groups.flat().flatMap(row => row.sourceParts ?? []).filter(part => part.sourceType === 'precedingUserInput');
  assert.equal(ranges.reduce((sum, part) => sum + part.to - part.from, 0), longText.length);
  assert.equal(ranges[0].from, 0); assert.equal(ranges.at(-1).to, longText.length);
  for (let index = 1; index < ranges.length; index += 1) assert.equal(ranges[index].from, ranges[index - 1].to);
  assert.equal(replayTimeBatches([oldBatch], source).length, 1, '旧完整batch的合法观察保留');
  assert.equal(planTimeBody(source, [oldBatch], { history: false }).groups.length, 0, '升级不自动重读旧完整楼');
  const partial = { ...oldBatch, id: 'old-partial', bodyReads: oldBatch.bodyReads.map(row => ({ ...row, to: Math.ceil(row.to / 2) })) };
  assert.equal(planTimeBody(source, [partial], { history: false }).groups.length, 0);
  assert.equal(planTimeBody(source, [oldBatch], { history: true }).groups[0][0].from, 0);
});

test('time在途配对USER变化拒旧提交，正常一次请求不借后楼输入', async () => {
  const h = await harness({ count: 1, generate: () => {
    h.chat[0].mes = '程宁改约明晚归还钥匙。';
    return { changes: [] };
  } });
  h.chat.unshift({ is_user: true, mes: '程宁约今晚归还钥匙。' }); await h.seal();
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());
  assert.equal(h.calls(), 1);
  const stored = await h.store.read(CHAT);
  assert.equal(stored.batches.length, 0);
  assert.equal(h.runtime.getState().last.failure.phase, 'sourceValidation');
});

test('time聚合成员USER严格按源楼取快照，更新USER版本有新sourceKey且不借聚合锚时间', async () => {
  const h = await harness({ count: 2 });
  const [first, second] = h.source.floors;
  h.source.floorMemories = [{ id: 'aggregate', floorId: second.id, sourceFloorIds: [first.id, second.id], recordStatus: 'active',
    sourceFloorSnapshots: [
      { floorId: first.id, sourceUserInputSnapshot: { messages: [{ content: '程宁已交还钥匙。', messageIndex: 0, swipeId: null, selectedSwipeIndex: null }] } },
      { floorId: second.id, sourceUserInputSnapshot: { messages: [{ content: '另有归还清单尚待核对。', messageIndex: 2, swipeId: null, selectedSwipeIndex: null }] } },
    ], sourceUserInputSnapshot: { messages: [{ content: '锚快照不借其它成员' }] } }];
  const source = await h.body();
  const firstPlan = planTimeBody(source, [], { history: true }).groups.flat().filter(row => row.floorId === first.id);
  const prepared = await prepareTimeRequest(source, [], { fragments: firstPlan });
  assert.match(prepared.request.observations[0].description, /程宁已交还钥匙/u);
  assert.equal(JSON.stringify(prepared.request).includes('另有归还清单'), false);
  assert.equal(JSON.stringify(prepared.request).includes('锚快照'), false);
  h.source.floorMemories[0].sourceFloorSnapshots[0].sourceUserInputSnapshot.messages[0].content = '程宁未交还钥匙。';
  const changed = await h.body();
  const next = await prepareTimeRequest(changed, [], { fragments: planTimeBody(changed, [], { history: true }).groups.flat().filter(row => row.floorId === first.id) });
  assert.equal(changed.bodyFloors[0].canonicalFingerprint, source.bodyFloors[0].canonicalFingerprint);
  assert.notEqual(next.sourceKeys[0], prepared.sourceKeys[0]);
  assert.notEqual(next.signature, prepared.signature);
});


test('年度资料通知忽略外观、排序和非年度文句，仍响应有效日期和新正文', async () => {
  let cleanReads = 0, storeReads = 0;
  const sanitizer = Object.defineProperty({}, 'keepTags', { enumerable: true, get() { cleanReads++; return ''; } });
  const profile = { name: '阿岚', birthday: '5月2日', appearance: '长发', notes: '常去图书馆。' };
  const other = { entityId: '77777777-7777-4777-8777-777777777777', profile: { name: '另一位人物', appearance: '短发' } };
  let people = [{ entityId: PERSON, profile }, other];
  const h = await harness({ count: 2, sanitizer, annualSettingsProvider: () => ({ ready: true, people }),
    generate: request => request.task === 'annual-settings' ? { sources: request.sources.map(source => ({
      sourceId: source.sourceId, items: [{ category: 'birthday', label: '生日', originalDate: profile.birthday, note: '' }],
    })) } : bodyModel(request) });
  const get = h.back.client.get;
  h.back.client.get = (...args) => { storeReads++; return get(...args); };
  await h.runtime.runBatch();
  assert.equal(h.runtime.getState().annualItems.length, 1);
  const calls = h.calls();
  cleanReads = 0; storeReads = 0;
  profile.appearance = '短发'; profile.notes = '常去河边。'; people = [...people].reverse();
  for (let i=0;i<4;i++) await h.runtime.runBatch({ chatId: CHAT, annualOnly: true });
  assert.equal(cleanReads,0);
  assert.equal(storeReads,0);
  assert.equal(h.calls(),calls);
  profile.birthday = '5月3日';
  await h.runtime.runBatch({ chatId: CHAT, annualOnly: true });
  assert.equal(h.calls(),calls+1);
  assert.match(h.runtime.getState().annualItems[0].originalDate,/5月3日/u);
  h.chat.push({ is_user:false, mes:raw(2) },{ is_user:true, mes:'继续' }); await h.seal();
  await h.runtime.runBatch({ chatId: CHAT, annualOnly: true });
  assert.equal(h.calls(),calls+2,'即使千人通知是调用入口，新正文也不会被年度过滤截掉');
});

async function linkedDeadlineFixture() {
  let sanitizerReads=0;
  const sourceTokens=new WeakMap();
  const sanitizer=Object.defineProperty({},'keepTags',{enumerable:true,get(){sanitizerReads++;return '';}});
  const h=await harness({count:1,sanitizer,getNonQianshiSourceKey:source=>sourceTokens.get(source)});
  const floor=h.source.floors[0]; floor.id='11111111-1111-4111-8111-111111111111';
  const delta=await compileQianshiDelta({floor,packet:{qianshi:{events:[
    {key:'event-1',title:'交还钥匙',description:'在柜台交还钥匙。',status:'planned',matter:true,following:true,scheduledTime:'2026-05-01'},
  ],order:[]}}});
  const memory={id:'44444444-4444-4444-8444-444444444444',floorId:floor.id,recordStatus:'active',qianshiDelta:delta};
  h.source.floorMemories=[memory];
  const token={}; sourceTokens.set(h.source,token);
  const source=await h.body(), now=await prepareTimeRequest(source,[],{fragments:planTimeBody(source,[],{history:true}).groups[0]});
  const batch=await compileTimeResponse({changes:[{itemId:null,sourceKeys:['S1'],subjectName:'阿岚',subjectEntityId:null,type:'deadline',
    label:'交还钥匙',observation:'约定今晚交还钥匙',occurrenceTime:'',dueTime:'今晚8:00',periodDays:null,status:'active',stateRefs:[],progression:'',
    qianshiCandidateKey:now.request.qianshiCandidates[0].key}]},now);
  await h.store.putHead(CHAT,{schemaVersion:1,chatId:CHAT,batchIds:[]},0);await saveTimeBatch(h,batch);
  await h.runtime.refreshStatus({force:true});
  assert.equal(h.runtime.getState().trackedItems.length,1);
  return { h, delta, memory, token, sourceTokens, reset: () => { sanitizerReads=0; }, reads: () => sanitizerReads };
}

test('只选千事时手动改刻度同步新发送与冻结回执，超出七天仍保留日期和地点', async () => {
  const { h, delta } = await linkedDeadlineFixture();
  const matterIds = [delta.events[0].matterId];
  const item = h.runtime.getState().trackedItems[0];
  await h.runtime.editItem(item.id, { dueTime: '2026-05-16' }, item.observationKey);
  const source = { status:'ready', chatId:CHAT, rootRevision:1, headCheckpointId:'head', floorMemories:[], currentState:[], entities:[], identityProjection:{} };
  const projection = await h.runtime.recallProjection(source);
  assert.equal(projection.reminders.length, 0);
  const text = projectQianshiRecall({ ...h.source, recallSchedules: projection.qianshiSchedules }, { selectedMatterIds: matterIds }).text;
  assert.match(text, /柜台/u); assert.match(text, /2026-05-16/u); assert.doesNotMatch(text, /2026-05-01/u);
  const timeEdits = h.runtime.getQianshiTimeEdits(matterIds);
  const witness = qianshiFrozenRecallWitness(h.source, { narrativeGeneration: 'gen', throughAssistantSeq: 1, matterIds, timeEdits });
  assert.equal(witness.manual.schedules[matterIds[0]], projection.qianshiSchedules[matterIds[0]].time);
  assert.equal(h.calls(), 0);
});

test('正式纯千事换版本只复用正文日期，关联期限立刻从近期事项及召回撤下', async () => {
  const { h, delta, memory, token, sourceTokens, reset, reads } = await linkedDeadlineFixture();
  const before=h.source, after={...before,rootRevision:2,root:{...before.root,headCheckpointId:'head-after'},
    floorMemories:[{...memory,id:'55555555-5555-4555-8555-555555555555',
      qianshiDelta:{...delta,events:delta.events.map(event=>({...event,following:false}))}}]};
  sourceTokens.set(after,token); h.setSource(after); reset();
  await h.runtime.runBatch();
  assert.equal(reads(),1,'只比较清洗配置，没有重新清洗正文');
  const state=h.runtime.getState();
  assert.equal(state.trackedItems.length,0);
  assert.equal(state.stoppedItems[0].following,false);
  const recallSource={status:'ready',chatId:CHAT,rootRevision:2,headCheckpointId:'head-after',floorMemories:[],currentState:[],entities:[],identityProjection:{}};
  const recalled=await h.runtime.recallProjection(recallSource);
  assert.equal(recalled.reminders.length,0);
  assert.deepEqual(recalled.pausedQianshiReminderIds,[state.stoppedItems[0].id]);
  assert.equal((await h.store.read(CHAT)).batches[0].changes[0].status,'active','跟进变化不改动时间事实');
  assert.equal(h.calls(),0);
});

test('关联待办自动停跟只改变近期有效跟进与列表，不改time事实状态或提供无效恢复动作', async () => {
  const h = await harness({ count: 1 });
  h.source.floors[0].id = '11111111-1111-4111-8111-111111111111';
  const qianshiDelta = await compileQianshiDelta({ floor: h.source.floors[0], packet: { qianshi: { events: [
    { key: 'event-1', title: '交还钥匙', description: '约定今晚交还钥匙。', status: 'planned', matter: true, following: true },
  ], order: [] } } });
  h.source.floorMemories = [{ id: '44444444-4444-4444-8444-444444444444', floorId: h.source.floors[0].id, recordStatus: 'active', qianshiDelta }];
  const source = await h.body();
  const prepared = await prepareTimeRequest(source, [], { fragments: planTimeBody(source, [], { history: true }).groups[0] });
  const batch = await compileTimeResponse({ changes: [{ itemId: null, sourceKeys: ['S1'], subjectName: '阿岚', subjectEntityId: null, type: 'deadline',
    label: '交还钥匙', observation: '约定今晚交还钥匙', occurrenceTime: '', dueTime: '今晚20:00', periodDays: null, status: 'active', stateRefs: [], progression: '',
    qianshiCandidateKey: prepared.request.qianshiCandidates[0].key }] }, prepared);
  await h.store.putHead(CHAT, { schemaVersion: 1, chatId: CHAT, batchIds: [] }, 0);
  await saveTimeBatch(h, batch); await h.runtime.refreshStatus({ force: true });
  assert.equal(h.runtime.getState().trackedItems.length, 1);
  h.source.floorMemories[0] = { ...h.source.floorMemories[0], id: '55555555-5555-4555-8555-555555555555',
    qianshiDelta: { ...qianshiDelta, events: qianshiDelta.events.map(event => ({ ...event, following: false })) } };
  await h.runtime.refreshStatus({ force: true });
  const state = h.runtime.getState();
  assert.equal(state.trackedItems.length, 0);
  assert.equal(state.stoppedItems[0].status, 'active');
  assert.equal(state.stoppedItems[0].following, false);
  assert.equal((await h.store.read(CHAT)).batches[0].changes[0].status, 'active');
  const review = await prepareTimeRequest(await h.body(), [batch], { currentReview: true, allowInitialProjection: true });
  assert.deepEqual(review.request.trackedItems, []);
  assert.equal(review.shouldRequest, false);
  const foundationState = { status: 'ready', pluginEnabled: true, chatId: CHAT, foundationStatus: 'ready', memorySnapshotStatus: 'ready', memorySyncStatus: 'idle', memoryWorkBusy: false, memoryEntities: [], floors: [] };
  const foundationRuntime = { getState: () => foundationState, refreshStatus: async () => foundationState, confirmLatest: async () => foundationState };
  const container = new UiNode('main'); let editor;
  const view = createV3FoundationView({ runtime: foundationRuntime, timeRuntime: h.runtime, documentRef: uiDocument(), customImpl: async options => { editor = options.content; return null; } });
  view.setPage('memories'); view.mount(container);
  await uiFlatten(container).find(node => node.textContent === '近期事项（0）').click();
  await uiFlatten(editor).find(node => node.textContent === '已停止').click();
  assert.ok(uiFlatten(editor).some(node => node.textContent.includes('随关联待办停止跟进')));
  assert.equal(uiFlatten(editor).some(node => node.textContent === '恢复追踪'), false);
  view.deactivate(); await h.runtime.runBatch(); assert.equal(h.calls(), 0, '停跟后当前复核不再发送此项');
  for (const [status, label] of [['completed', '已完成'], ['paused', '已暂停']]) {
    const old = h.runtime.getState().stoppedItems[0];
    await h.runtime.editItem(old.id, { status }, old.observationKey);
    const stopped = h.runtime.getState().stoppedItems[0];
    assert.equal(stopped.status, status);
    assert.equal(stopped.following, undefined, '本体已完成或人工暂停保自己的标签与恢复操作');
    const nextView = createV3FoundationView({ runtime: foundationRuntime, timeRuntime: h.runtime, documentRef: uiDocument(), customImpl: async options => { editor = options.content; return null; } });
    nextView.setPage('memories'); nextView.mount(container);
    await uiFlatten(container).find(node => node.textContent === '近期事项（0）').click();
    await uiFlatten(editor).find(node => node.textContent === '已停止').click();
    assert.ok(uiFlatten(editor).some(node => node.className.includes('qqj-recent-item-title') && node.textContent.includes(label)));
    assert.ok(uiFlatten(editor).some(node => node.textContent === '恢复追踪'));
    nextView.deactivate();
  }

  let stopped = h.runtime.getState().stoppedItems[0];
  await h.runtime.editItem(stopped.id, { status: 'active' }, stopped.observationKey);
  stopped = h.runtime.getState().stoppedItems[0];
  const selection = [{ itemId: stopped.id, observationKey: stopped.observationKey }];
  const stoppedMemory = structuredClone(h.source.floorMemories[0]);
  h.source.floorMemories = [{ ...stoppedMemory, id: '66666666-6666-4666-8666-666666666666',
    qianshiDelta: { ...stoppedMemory.qianshiDelta, events: stoppedMemory.qianshiDelta.events.map(event => ({ ...event, following: true })) } }];
  let before = JSON.stringify([...h.back.records]);
  await assert.rejects(h.runtime.deleteItems(selection), /停止事项/u, '关联已恢复时拒绝旧停追选择');
  assert.equal(JSON.stringify([...h.back.records]), before);
  h.source.floorMemories = [];
  await assert.rejects(h.runtime.deleteItems(selection), /停止事项/u, '普通active没有有效停追关联仍拒删除');
  assert.equal(JSON.stringify([...h.back.records]), before);
  h.source.floorMemories = [stoppedMemory];
  const qianshiBefore = JSON.stringify(h.source.floorMemories);
  await h.runtime.deleteItems(selection);
  assert.deepEqual(replayTimeBatches((await h.store.read(CHAT)).batches, await h.body()), []);
  assert.equal(JSON.stringify(h.source.floorMemories), qianshiBefore, '只删time记录，千事未改');
  assert.equal(h.calls(), 0);

});

test('关联图不可用不阻断普通停止项删除，也不授权删除active时间项', async () => {
  const h = await harness({ count: 2 }), seed = await seedDeletionHistory(h);
  const event = id => ({ id, matterId: 'matter-bad', updatesMatter: true, title: id, description: id, status: 'inProgress', storyTime: '2026-05-01', scheduledTime: null, people: [], object: null, sourceFloorId: 'floor-1', continuesFromEventIds: [] });
  h.source.floorMemories = [{ id: 'memory-bad', floorId: 'floor-1', recordStatus: 'active', chronology: [], qianshiDelta: { status: 'ready', events: [event('event-a'), event('event-b')], relations: [
    { id: 'duplicate', type: 'before', fromEventId: 'event-a', toEventId: 'event-b', certainty: 'explicit' },
    { id: 'duplicate', type: 'before', fromEventId: 'event-b', toEventId: 'event-a', certainty: 'explicit' },
  ] } }];
  const before = JSON.stringify([...h.back.records]), qianshiBefore = JSON.stringify(h.source.floorMemories);
  await assert.rejects(h.runtime.deleteItems([{ itemId: seed.survivor.id, observationKey: seed.survivor.observationKey }]), /停止事项/u);
  assert.equal(JSON.stringify([...h.back.records]), before);
  await h.runtime.deleteItems([{ itemId: seed.removed.id, observationKey: seed.removed.observationKey }]);
  assert.deepEqual(replayTimeBatches((await h.store.read(CHAT)).batches, await h.body()).map(item => item.id), [seed.survivor.id]);
  assert.equal(JSON.stringify(h.source.floorMemories), qianshiBefore);
  assert.equal(h.calls(), 0);
});


const calendarForAxisTest = days => ({prefix:'星夜纪', months:7, axis:['无月','虹月','微月','焰月','祭月','朔月','芒月'].map((name,i)=>({name,days:i===5?days:50}))});
const calendarStamp = date => '<!-- SDC-start | date=' + date + ' | weekday=未知 | time=08:00 -->阿岚约好见面。<!-- SDC-end | date=' + date + ' | weekday=未知 | time=09:00 -->';

test('旧楼二月二十九的来源键与钟点可读回，内置历法不换成另一日期', async () => {
  const h = await harness({count:1});
  h.chat[0].mes = raw(0).replaceAll('2026-05-01','2024-02-29');
  await h.seal();
  const {bodyFloors:[floor]} = await h.body();
  assert.equal(floor.timeSourceFingerprint,await timeFingerprint(['2024-02-29','09:00',null]));
  assert.equal(floor.observationTime.raw,'2024-02-29 09:00');
  assert.equal(floor.observationTime.clock,'09:00');
  assert.equal(floor.observationTime.date,null);
});

test('时间请求保留停追事实、人工清空和候选进度差异，活跃项仍有经过时间与旧预测', () => {
  const origin = { title: '归还', scheduledTime: '初四', description: '交还钥匙', sourceAssistantSeq: 1 };
  const qianshiCandidates = [{ key: 'candidate-1', origin, latestProgress: { ...origin, scheduledTime: null, sourceAssistantSeq: 3 } },
    { key: 'candidate-2', origin, latestProgress: { ...origin } }, { key: 'candidate-3', origin, followUpIntent: true }];
  const item = { subjectName: '甲', observation: '交还钥匙', observationTime: { date: '初四' }, periodDays: null, dueTime: null,
    manualFields: ['dueTime'], elapsedHours: 0, observationElapsedDays: 2, previousEstimate: { text: '估计', applicableTime: { date: '初五' } } };
  const request = { observations: [], trackedItems: ['active', 'paused', 'completed'].map((status, id) => ({ ...item, id, status })), qianshiCandidates };
  request.trackedItems[0].observationTime = { date: null, clock: null, year: null, raw: '那天夜里' };
  const sent = JSON.parse(serializeTimeRequest(request));
  assert.deepEqual(sent.qianshiCandidates.map(row => row.latestProgress), [{ scheduledTime: null, sourceAssistantSeq: 3 }, {}, undefined]);
  const { periodDays, elapsedHours, observationElapsedDays, previousEstimate, ...facts } = item;
  assert.deepEqual(sent.trackedItems[0], { ...facts, id: 0, status: 'active', observationTime: { raw: '那天夜里' }, elapsedHours, observationElapsedDays, previousEstimate });
  assert.deepEqual(sent.trackedItems.slice(1), [{ ...facts, id: 1, status: 'paused' }, { ...facts, id: 2, status: 'completed' }]);
  assert.equal(request.trackedItems[2].observationElapsedDays, 2);
  assert.equal(request.qianshiCandidates[0].latestProgress.title, '归还');
});

test('推演、历史补查与当前复核共享单份紧凑月表，20楼不因15年历史拆包',async()=>{
  const days = [31,28,31,30,31,30,31,31,30,31,30,31];
  const axis = days.map((days,i)=>({name:`天${'一二三四五六七八九甲乙丙'[i]}月`,days}));
  for (const years of [5,15]) {
    const table = years===15 ? {prefix:'星历',axis} : {days};
    const calendar = {months:12,prefix:'',activeYear:2026,...(years===15 ? table : {}),yearTables:Array.from({length:years},(_,i)=>({
      year:2001+i,...table,...(i===0 ? {manual:true,original:{year:2001,...table}} : {}),
    }))};
    const sent = [];
    const h = await harness({count:20,storyCalendarProvider:()=>calendar,generate:(request,_,task)=>{
      sent.push({request,content:task.taskMessages[0].content});
      return request.currentReview ? reviewModel(request) : bodyModel(request);
    }});
    for (let i=0;i<20;i++) h.chat[i*2].mes = raw(i,'阿岚手腕仍疼。'.repeat(29).slice(0,200));
    await h.seal();
    const source = await readTimeBody(h.source,h.hostAdapter.snapshot(),{calendar});
    const plan = await h.runtime.prepareHistoryPlan();
    assert.deepEqual(plan.groups.map(group=>group.length),[20]);
    const prepared = await prepareTimeRequest(source,[],{fragments:plan.groups[0]});
    const projected = serializeTimeRequest(prepared.request);
    assert.equal((projected.match(/"yearTables"/gu) ?? []).length,1);
    assert.equal((JSON.stringify(prepared.request).match(/"yearTables"/gu) ?? []).length,22,'本地各来源仍保有完整时间对象');
    assert.ok(projected.length < JSON.stringify(prepared.request).length / 2);
    if (years===15) assert.ok(estimateRecallTokens(JSON.stringify(prepared.request)+prepared.systemPrompt)>TIME_INPUT_TOKENS);
    await h.runtime.organize(plan);
    assert.equal(sent.length,2);
    assert.equal(sent[0].content,projected,'正式派发使用准备阶段估算的序列化结果');
    assert.equal(sent[1].request.currentReview,true);
    const occurrenceDate = years===15 ? '星历2026年天四月30日' : '2026年4月30日';
    assert.equal(sent[1].request.trackedItems[0].occurrenceTime.date,occurrenceDate);
    const stored = await h.store.read(CHAT);
    assert.equal(stored.batches[0].changes[0].observationTime.calendar.yearTables.length,years);
    assert.equal(stored.batches[0].changes[0].occurrenceTime.date,occurrenceDate);
    h.chat.push({is_user:false,mes:raw(20)},{is_user:true,mes:'继续'});
    await h.seal();
    await h.runtime.runBatch();
    assert.equal(sent.length,3);
    assert.equal(sent[2].request.observations.length,1);
    assert.ok(sent[2].request.trackedItems.length);
    for (const {request,content} of sent) {
      assert.equal((content.match(/"yearTables"/gu) ?? []).length,1);
      assert.equal(request.calendarRule.yearTables.length,years);
      assert.doesNotMatch(content,/"(?:original|calendar|calendarOrdinal|canonicalFingerprint|observationKey)":/u);
    }
  }
});

test('轴历法推演发出后改月长，旧结果不能写入，新请求按新规则计算',async()=>{
  let calendar=calendarForAxisTest(50),times=0;
  const h=await harness({count:1,storyCalendarProvider:()=>calendar, generate:request=>{
    if (request.currentReview) return reviewModel(request);
    times++;
    assert.equal(request.calendarRule.monthDays[5],times===1?50:51);
    calendar=calendarForAxisTest(51);
    return bodyModel(request,{type:'deadline',label:'见面',observation:'约好次日见面',occurrenceTime:'',dueTime:'明天',progression:''});
  }});
  h.chat[0].mes=calendarStamp('星夜纪7年朔月50日');await h.seal();
  await h.runtime.authorizeHistory();
  assert.equal(times,1);
  assert.equal((await h.store.read(CHAT)).batches.length,0,'旧规则返回不发布');
  await h.runtime.authorizeHistory();
  assert.equal(times,2);
  const batches=(await h.store.read(CHAT)).batches;
  assert.equal(batches[0].changes[0].dueTime.date,'星夜纪7年朔月51日');
});

test('轴历法计划确认期间月长若变化，停止旧计划且不请求模型', async()=>{
  let calendar=calendarForAxisTest(50);
  const h=await harness({count:1,storyCalendarProvider:()=>calendar});
  h.chat[0].mes=calendarStamp('星夜纪7年朔月50日');await h.seal();
  const plan=await h.runtime.prepareHistoryPlan();
  calendar=calendarForAxisTest(51);
  await h.runtime.organize(plan);
  assert.equal(h.calls(),0);
  assert.equal((await h.store.read(CHAT)).batches.length,0);
});

test('轴历法重新读取相对期限、固定期限、推测及召回提醒，不改旧增量',async()=>{
  const original=calendarForAxisTest(50), calendar=calendarForAxisTest(51);
  const h=await harness({count:1,storyCalendarProvider:()=>original});
  h.chat[0].mes=calendarStamp('星夜纪7年朔月50日');await h.seal();
  const source=await readTimeBody(h.source,h.hostAdapter.snapshot(),{calendar:original});
  const fragments=planTimeBody(source,[],{history:true}).groups.flat();
  const prepared=await prepareTimeRequest(source,[],{fragments});
  assert.equal(prepared.request.currentTime.monthDay,50);
  const deadline=(label,dueTime)=>bodyModel(prepared.request,{type:'deadline',label,observation:'约好见面',occurrenceTime:'',dueTime,progression:''}).changes[0];
  const batch=await compileTimeResponse({changes:[deadline('次日','明天'),deadline('固定','7年芒月1日'),deadline('两天','两天后')]},prepared);
  assert.equal(batch.changes.length,3);
  const old=structuredClone(batch);
  const fresh=await readTimeBody(h.source,h.hostAdapter.snapshot(),{calendar});
  const rerun=await prepareTimeRequest(fresh,[],{fragments:planTimeBody(fresh,[],{history:true}).groups.flat()});
  assert.deepEqual(rerun.sourceKeys,prepared.sourceKeys);
  assert.notEqual(rerun.signature,prepared.signature);
  const items=replayTimeBatches([batch],fresh);
  assert.equal(items[0].dueTime.date,'星夜纪7年朔月51日');
  assert.equal(items[1].dueTime.date,'星夜纪7年芒月1日');
  assert.equal(items[2].dueTime.date,'星夜纪7年芒月1日');
  const projection=timeRecallProjection(items,{entities:[],currentState:[]},rerun.request.currentTime);
  assert.deepEqual(Object.fromEntries(projection.reminders.map(v=>[v.label,v.distance])),{'次日':1,'固定':2,'两天':2});
  const prediction={...items[0],projection:{observationKey:items[0].observationKey,applicableTime:prepared.request.currentTime,text:'旧推测'}};
  assert.equal(validTimeProjection(prediction,rerun.request.currentTime),false);
  assert.deepEqual(batch,old);
});

test('轴历法手工周期与期限无观察日期也使用当前月表，月长变化不改存档', async () => {
  const axis = ['无月','虹月','微月','焰月','祭月','朔月','芒月'].map(name=>({name,days:50}));
  let calendar = {prefix:'星夜纪', months:7, axis};
  const h = await harness({count:1,storyCalendarProvider:()=>calendar});
  h.source.entities.push({ id: PERSON, displayName: '阿岚', entityType: 'person', recordStatus: 'active', status: 'active' });
  await h.runtime.createItem({subjectEntityId:PERSON, type:'cycle',label:'换班',observation:'手动登记',occurrenceTime:'7年6月50日',periodDays:1});
  const original = h.runtime.getState().trackedItems[0];
  assert.equal(original.dueTime.date,'星夜纪7年芒月1日');
  const before = structuredClone((await h.store.read(CHAT)).batches);
  calendar = {...calendar, axis:axis.map((m,i)=>i===5 ? {...m,days:51}:m)};
  await h.reload().refreshStatus({force:true});
  assert.equal(h.runtime.getState().trackedItems[0].dueTime.date,'星夜纪7年朔月51日');
  assert.deepEqual((await h.store.read(CHAT)).batches, before);
  await h.runtime.editItem(original.id,{occurrenceTime:'7年朔月51日'},original.observationKey);
  assert.equal(h.runtime.getState().trackedItems[0].dueTime.date,'星夜纪7年芒月1日');
  await h.runtime.createItem({subjectEntityId:PERSON,type:'deadline',label:'集合',observation:'手动登记',dueTime:'7年6月51日'});
  assert.equal(h.runtime.getState().trackedItems.find(i=>i.label==='集合').dueTime.date,'星夜纪7年朔月51日');
  assert.equal(h.calls(),0);
});

test('分年历法撤销指定后，手工周期、相对期限恢复原月长，存档原文不变',async()=>{
  for (const months of [4,12]) {
    const base={months,prefix:''}, monthDays=months===4?[30,30,30,30]:[31,28,31,30,31,30,31,31,30,31,30,31];
    const last=monthDays[1], current='2024年2月'+last+'日';
    const custom={...base,yearTables:[{year:2024,manual:true,days:monthDays.map((d,i)=>i===1?d+1:d)}]};
    let calendar=custom;
    const h=await harness({count:1,storyCalendarProvider:()=>calendar});
    h.source.entities.push({id:PERSON,displayName:'阿岚',entityType:'person',recordStatus:'active',status:'active'});
    await h.runtime.createItem({subjectEntityId:PERSON,type:'cycle',label:'跨月换班',observation:'登记',occurrenceTime:current,periodDays:1});
    assert.equal(h.runtime.getState().trackedItems[0].dueTime.date,'2024年2月'+(last+1)+'日');
    const full=structuredClone((await h.store.read(CHAT)).batches);
    calendar=base;
    await h.reload().refreshStatus({force:true});
    assert.equal(h.runtime.getState().trackedItems[0].dueTime.date,'2024年3月1日');
    assert.deepEqual((await h.store.read(CHAT)).batches,full);
    assert.equal(h.calls(),0);
    const sourceHarness=await harness({count:1,storyCalendarProvider:()=>custom});
    sourceHarness.chat[0].mes=calendarStamp(current);await sourceHarness.seal();
    const source=await readTimeBody(sourceHarness.source,sourceHarness.hostAdapter.snapshot(),{calendar:custom});
    const prepared=await prepareTimeRequest(source,[],{fragments:planTimeBody(source,[],{history:true}).groups.flat()});
    const deadline=bodyModel(prepared.request,{type:'deadline',label:'次日',observation:'约好见面',occurrenceTime:'',dueTime:'明天',progression:''}).changes[0];
    const batch=await compileTimeResponse({changes:[deadline]},prepared);
    const fresh=await readTimeBody(sourceHarness.source,sourceHarness.hostAdapter.snapshot(),{calendar:base});
    assert.equal(replayTimeBatches([batch],fresh)[0].dueTime.date,'2024年3月1日');
    assert.deepEqual(source.bodyFloors.map(f=>f.timeSourceFingerprint),fresh.bodyFloors.map(f=>f.timeSourceFingerprint));
  }
});

test('第二批人工时间按字段合并，旧名称窗承接新期限，同字段竞争与删除准确', async () => {
  const h = await harness({ count: 1 });
  h.source.entities.push({ id: PERSON, displayName: '阿岚', entityType: 'person', recordStatus: 'active', status: 'active' });
  await h.runtime.createItem({ subjectEntityId: PERSON, type: 'deadline', label: '原事项', observation: '人工登记', dueTime: '2026-05-03' });
  const original = h.runtime.getState().trackedItems[0];
  await h.runtime.editItem(original.id, { dueTime: '2026-05-04' }, original.observationKey);
  await h.runtime.editItem(original.id, { label: '人工新名称' }, original.observationKey);
  let item = h.runtime.getState().trackedItems[0];
  assert.equal(item.label, '人工新名称'); assert.equal(item.dueTime.date, '2026-05-04');
  await assert.rejects(h.runtime.editItem(original.id, { label: '旧窗迟到名称' }, original.observationKey), /人工字段.*变化/u);
  await h.runtime.editItem(item.id, { dueTime: '' }, item.observationKey);
  item = h.runtime.getState().trackedItems[0]; assert.equal(item.dueTime.date, null);
  await h.reload().refreshStatus(); assert.equal(h.runtime.getState().trackedItems[0].label, '人工新名称');
  assert.equal(h.calls(), 0);
});


test('第二批时间保存期CAS重基只合并实际字段，核心故障仍准确失败', async t => {
  for (const phase of ['afterBatch', 'headCas']) await t.test(phase, async () => {
  const h = await harness({ count: 1 });
  h.source.entities.push({ id: PERSON, displayName: '阿岚', entityType: 'person', recordStatus: 'active', status: 'active' });
  await h.runtime.createItem({ subjectEntityId: PERSON, type: 'deadline', label: '原事项', observation: '人工登记', dueTime: '2026-05-03' });
  const first = h.runtime, second = h.reload();
  await second.refreshStatus();
  const original = first.getState().trackedItems[0];
  const put = h.back.client.put;
  let race = true;
  h.back.client.put = async (collection, id, data, revision, options) => {
    if (phase === 'headCas' && id === 'v3-time-head' && race) {
      race = false;
      await second.editItem(original.id, { dueTime: '2026-05-04' }, original.observationKey);
    }
    if ((h.back.records.get(`${collection}/${id}`)?.revision ?? 0) !== revision) throw Object.assign(new Error('CAS conflict'), { status: 409 });
    const result = await put(collection, id, data, revision, options);
    if (phase === 'afterBatch' && id.includes('batch') && race) {
      race = false; await second.editItem(original.id, { dueTime: '2026-05-04' }, original.observationKey);
    }
    return result;
  };
  await first.editItem(original.id, { label: '并发保存名称' }, original.observationKey);
  const item = first.getState().trackedItems[0];
  assert.equal(item.label, '并发保存名称'); assert.equal(item.dueTime.date, '2026-05-04'); assert.equal(h.calls(), 0);
  });
});

test('第六批时间：可选状态引用空元素保合法观察及独立后项', async () => {
  const h = await harness();
  const source = await h.body(), fragments = planTimeBody(source, [], { history: true }).groups.flat();
  const prepared = await prepareTimeRequest(source, [], { fragments });
  const first = bodyModel(prepared.request).changes[0];
  const batch = await compileTimeResponse({ changes: [{ ...first, stateRefs: [null, { stateId: 'unknown', sourceFloorId: 'floor-1' }] },
    { ...first, label: '独立健康事项' }] }, prepared);
  assert.equal(batch.changes.length, 2);
  assert.deepEqual(batch.changes[0].stateRefs, []);
});

test('第六批时间：新观察保人工实际字段与同为空的清空，旧人工批次冷读兼容', async () => {
  const h = await harness({ count: 2 });
  const source = await h.body(), rows = planTimeBody(source, [], { history: true }).groups.flat();
  const first = await prepareTimeRequest(source, [], { fragments: [rows[0]] });
  const seed = await compileTimeResponse(bodyModel(first.request, { type: 'cycle', periodDays: null }), first);
  const manual = await compileTimeEdit(seed.changes[0], { label: '人工名称', periodDays: null, dueTime: '', status: 'cancelled' }, source, 'manual');
  const prepared = await prepareTimeRequest(source, [seed, manual], { fragments: [rows.at(-1)] });
  assert.ok(prepared.request.trackedItems.some(item => item.id === manual.changes[0].id));
  const response = bodyModel(prepared.request, { itemId: manual.changes[0].id, type: 'cycle', label: '自动名称', periodDays: 28, dueTime: '2026-06-01', status: 'active' });
  const next = await compileTimeResponse(response, prepared, [seed, manual]);
  assert.equal(next.changes[0].label, '人工名称');
  assert.equal(next.changes[0].periodDays, null);
  assert.equal(next.changes[0].dueTime.date, null);
  assert.equal(next.changes[0].status, 'cancelled');
  const oldManual = structuredClone(manual); delete oldManual.changes[0].manualFields;
  const oldNext = await compileTimeResponse(response, prepared, [seed, oldManual]);
  assert.equal(oldNext.changes[0].label, '人工名称');
  assert.equal(oldNext.changes[0].status, 'cancelled');
});

test('第六批时间：人工推测改写及清空同观察同刻保持，后续时点正常评估', async t => {
  for (const projectionText of ['人工确认的推测', '']) await t.test(projectionText || '清空', async () => {
    const h = await harness({ count: 1 });
    const source = await h.body(), rows = planTimeBody(source, [], { history: true }).groups.flat();
    const first = await prepareTimeRequest(source, [], { fragments: rows });
    const seed = await compileTimeResponse(bodyModel(first.request), first);
    const manual = await compileTimeEdit(seed.changes[0], { projectionText }, source, 'manual');
    const prepared = await prepareTimeRequest(source, [seed, manual], { currentReview: true, allowInitialProjection: true });
    const result = await compileTimeResponse(reviewModel(prepared.request, { progression: '自动新估计' }), prepared, [seed, manual]);
    assert.equal(result.changes[0].projection?.text ?? '', projectionText);
    const rewritten = await prepareTimeRequest(source, [seed, manual], { fragments: rows.map(row => ({ ...row, canonicalFingerprint: 'same-floor-rewritten' })) });
    const rewrittenResult = await compileTimeResponse(bodyModel(rewritten.request, { itemId: seed.changes[0].id, progression: '同楼改写后的自动估计' }), rewritten, [seed, manual]);
    assert.equal(rewrittenResult.changes[0].projection?.text ?? '', projectionText);
    const later = structuredClone(prepared);
    later.request.currentTime = projectTime('2026-05-03 09:00');
    const advanced = await compileTimeResponse(reviewModel(later.request, { progression: '后续时点估计' }), later, [seed, manual]);
    assert.equal(advanced.changes[0].projection.text, '后续时点估计');
  });
});

test('第六批时间：人工稳定目标保存跳过正文清洗，年度失败保实际回执与普通提醒', async () => {
  let fail = false;
  const sanitizer = Object.defineProperty({}, 'keepTags', { enumerable: true, get() { if (fail) throw new Error('TEST_BODY'); return ''; } });
  const h = await harness({ count: 1, sanitizer, generate: request => bodyModel(request), annualSettingsProvider: () => {
    if (fail) throw new Error('TEST_ANNUAL'); return { ready: false };
  } });
  await h.runtime.runBatch();
  const stored = await h.store.read(CHAT), source = await h.body(), item = replayTimeBatches(stored.batches, source)[0];
  fail = true;
  await h.runtime.editItem(item.id, { label: '人工稳定名称' }, item.observationKey);
  assert.equal(h.runtime.getState().trackedItems[0].label, '人工稳定名称');
  fail = false;
  const saved = await h.store.read(CHAT);
  assert.equal(replayTimeBatches(saved.batches, source)[0].label, '人工稳定名称');
  const recallSource = { status: 'ready', chatId: CHAT, floorMemories: [], currentState: [], entities: [], identityProjection: {} };
  const healthy = await h.runtime.recallProjection(recallSource);
  assert.equal(healthy.reminders.length, 0);
  // 年度故障单独验证，正文清洗仍保持可用。
  const plain = await harness({ count: 1, generate: request => bodyModel(request), annualSettingsProvider: () => {
    if (fail) throw new Error('TEST_ANNUAL'); return { ready: false };
  } });
  fail = false; await plain.runtime.runBatch(); fail = true;
  assert.equal((await plain.runtime.recallProjection(recallSource)).reminders.length, 1);
  assert.equal(plain.calls(), 1);
});

test('第六批时间：人工保存不读挂起年度且保原年度展示', async () => {
  let annualReads = 0, hanging = false;
  const h = await harness({ count: 1, annualSettingsProvider: () => {
    annualReads++;
    if (hanging) return new Promise(() => {});
    return { ready: true, people: [{ entityId: PERSON, profile: { name: '甲', birthday: '5月2日' } }] };
  }, generate: request => request.task === 'annual-settings'
    ? { sources: request.sources.map(source => ({ sourceId: source.sourceId, items: [{ category: 'birthday', label: '生日', originalDate: '5月2日', note: '' }] })) }
    : bodyModel(request) });
  await h.runtime.runBatch();
  const beforeAnnual = structuredClone(h.runtime.getState().annualItems);
  assert.ok(beforeAnnual.length > 0);
  const item = h.runtime.getState().trackedItems[0], beforeReads = annualReads;
  hanging = true;
  await h.runtime.editItem(item.id, { label: '明确人工名称' }, item.observationKey);
  assert.equal(annualReads, beforeReads);
  assert.deepEqual(h.runtime.getState().annualItems, beforeAnnual);
  const current = h.runtime.getState().trackedItems[0];
  await h.runtime.editItem(current.id, { status: 'paused' }, current.observationKey);
  const stopped = h.runtime.getState().stoppedItems[0];
  await h.runtime.deleteItems([{ itemId: stopped.id, observationKey: stopped.observationKey }]);
  assert.equal(annualReads, beforeReads);
  assert.deepEqual(h.runtime.getState().annualItems, beforeAnnual);
});

test('第六批时间：投影来源失效仍报告存储目标存在，真实删项才移除presence', async () => {
  const h = await harness({ count: 2, generate: request => bodyModel(request) });
  await h.runtime.runBatch();
  const stored = await h.store.read(CHAT), itemId = stored.batches.flatMap(batch => batch.changes)[0].id;
  h.source.floors = h.source.floors.filter(floor => floor.id !== 'floor-2');
  h.chat.splice(2);
  const projection = await h.runtime.recallProjection({ status: 'ready', chatId: CHAT, floorMemories: [], currentState: [], entities: [], identityProjection: {} });
  assert.ok(projection.presentItemIds.includes(itemId));
  assert.equal(projection.reminders.length, 0);
});

test('第六批时间：人工观察在原时点和同楼改写中保留，实际后楼承接新观察', async () => {
  const h = await harness({ count: 1 });
  let source = await h.body(), rows = planTimeBody(source, [], { history: true }).groups.flat();
  const first = await prepareTimeRequest(source, [], { fragments: rows });
  const seed = await compileTimeResponse(bodyModel(first.request), first);
  const manual = await compileTimeEdit(seed.changes[0], { observation: '人工当时的观察', observationTime: '2026-05-01 08:00' }, source, 'manual');
  const rewritten = rows.map(row => ({ ...row, canonicalFingerprint: 'changed', description: '阿岚同一楼正文改写后的描述' }));
  const same = await prepareTimeRequest(source, [seed, manual], { fragments: rewritten });
  const response = request => bodyModel(request, { itemId: seed.changes[0].id, observation: '模型新的观察' });
  const sameResult = await compileTimeResponse(response(same.request), same, [seed, manual]);
  assert.equal(sameResult.changes[0].observation, '人工当时的观察');
  assert.equal(sameResult.changes[0].observationTime.date, '2026-05-01');
  h.chat.push({ is_user: false, mes: raw(1, '阿岚后一天的新观察') }, { is_user: true, mes: '继续' }); await h.seal();
  source = await h.body(); rows = planTimeBody(source, [], { history: true }).groups.flat();
  const later = await prepareTimeRequest(source, [seed, manual], { fragments: [rows.at(-1)] });
  const laterResult = await compileTimeResponse(response(later.request), later, [seed, manual]);
  assert.equal(laterResult.changes[0].observation, '模型新的观察');
  assert.equal(laterResult.changes[0].observationTime.date, '2026-05-02');
  assert.equal(manual.changes[0].observation, '人工当时的观察');
});

test('第六批时间：最新摘要已有时点而time尚未到达，人工推测仍沿已存元数据保存', async () => {
  const h = await harness({ count: 1, generate: request => bodyModel(request) });
  await h.runtime.runBatch();
  const item = h.runtime.getState().trackedItems[0];
  assert.ok(item.projection);
  h.chat.push({ is_user: false, mes: raw(0, '阿岚在同一时刻继续观察') }, { is_user: true, mes: '继续' }); await h.seal();
  h.source.floorMemories.push({ id: 'latest-memory', floorId: 'floor-2', recordStatus: 'active',
    extractorVersion: 'qqj-v3-extractor-prompt-66', chronology: [{ time: { kind: 'explicit', normalized: item.projectionTime.raw, precision: 'exact' } }] });
  await h.runtime.editItem(item.id, { projectionText: '人工确认当前推测' }, item.observationKey);
  assert.equal(h.runtime.getState().trackedItems[0].projection, '人工确认当前推测');
  const saved = await h.store.read(CHAT);
  assert.equal(saved.batches.at(-1).changes[0].projection.text, '人工确认当前推测');
  assert.equal(h.calls(), 1);
});

test('第六批时间：显式恢复active即使同值仍保护，区别新建默认状态', async () => {
  const h = await harness({ count: 2 });
  const source = await h.body(), rows = planTimeBody(source, [], { history: true }).groups.flat();
  const first = await prepareTimeRequest(source, [], { fragments: [rows[0]] });
  const seed = await compileTimeResponse(bodyModel(first.request), first);
  const manual = await compileTimeEdit(seed.changes[0], { status: 'active' }, source, 'manual');
  const prepared = await prepareTimeRequest(source, [seed, manual], { fragments: [rows.at(-1)] });
  const next = await compileTimeResponse(bodyModel(prepared.request, { itemId: seed.changes[0].id, status: 'completed' }), prepared, [seed, manual]);
  assert.equal(next.changes[0].status, 'active');
  assert.deepEqual(manual.changes[0].manualFields, ['status']);
});

test('第六批时间：同楼多批次按最新已存时点承接人工推测', async () => {
  const h = await harness({ count: 1, generate: request => bodyModel(request) });
  await h.runtime.runBatch();
  const stored = await h.store.read(CHAT), source = await h.body();
  const prepared = await prepareTimeRequest(source, stored.batches, { currentReview: true, allowInitialProjection: true });
  prepared.request.currentTime = projectTime('2026-05-01 12:00');
  const reviewed = await compileTimeResponse(reviewModel(prepared.request, { progression: '正午已存估计' }), prepared, stored.batches);
  await saveTimeBatch(h, reviewed);
  const item = reviewed.changes[0];
  await h.runtime.editItem(item.id, { projectionText: '人工正午确认' }, item.observationKey);
  assert.equal(h.runtime.getState().trackedItems[0].projection, '人工正午确认');
  assert.equal((await h.store.read(CHAT)).batches.at(-1).currentTime.clock, '12:00');
});

test('字段冲突或未知保留健康当前时间，冲突日期不继承上楼', async () => {
  const h = await harness({ count: 1 });
  const stamp = (ns, date, weekday, time) => `<!-- ${ns}-start | date=${date} | weekday=${weekday} | time=${time} -->正文<!-- ${ns}-end | date=${date} | weekday=${weekday} | time=${time} -->`;
  for (const [raw, date, clock] of [
    [stamp('QQJ', '2026年5月10日', '周一', '09:00') + stamp('SDC', '2026年5月10日', '周二', '09:00'), '2026-05-10', '09:00'],
    [stamp('QQJ', '2026年5月10日', '未知', '99:99'), '2026-05-10', null],
    [stamp('QQJ', '2026年5月10日', '未知', '09:00') + stamp('SDC', '2026年5月11日', '未知', '09:00'), null, '09:00'],
  ]) {
    h.chat[0].mes = raw; await h.seal();
    const time = (await h.body()).bodyFloors[0].observationTime;
    assert.equal(time.date, date, raw); assert.equal(time.clock, clock, raw);
    const recent = await readRecentBodyStoryTimes({ chat: h.chat }, { reachable: h.source });
    assert.equal(recent.at(-1).observationTime.date, date); assert.equal(recent.at(-1).observationTime.clock, clock);
    assert.equal(h.calls(), 0);
  }
});

test('后楼明确冲突的日期不从健康前楼继承', async () => {
  const h = await harness({ count: 2 });
  const stamp = (ns, date, time) => `<!-- ${ns}-start | date=${date} | weekday=未知 | time=${time} -->正文<!-- ${ns}-end | date=${date} | weekday=未知 | time=${time} -->`;
  h.chat[0].mes = stamp('QQJ', '2026年5月10日', '08:00');
  h.chat[2].mes = stamp('QQJ', '2026年5月11日', '09:00') + stamp('SDC', '2026年5月12日', '09:00');
  await h.seal();
  const body = await h.body();
  assert.equal(body.bodyFloors[0].observationTime.date, '2026-05-10');
  assert.equal(body.bodyFloors[1].observationTime.date, null);
  assert.equal(body.bodyFloors[1].observationTime.clock, '09:00');
  const recent = await readRecentBodyStoryTimes({ chat: h.chat }, { reachable: h.source });
  assert.equal(recent.at(-1).observationTime.date, null);
  assert.equal(recent.at(-1).observationTime.clock, '09:00');
});

test('328时间最终head丢回执保完成，人工暂停已存后实际召回撤旧提醒',async t=>{
 for(const manual of [false,true])await t.test(manual?'人工暂停':'最终评估',async()=>{
  const h=await harness({count:1,generate:bodyModel});const put=h.back.client.put;let lose=true;
  if(!manual)h.back.client.put=async(...args)=>{const value=await put(...args);if(lose&&args[1]==='v3-time-head'&&args[2].currentReviewAttempt?.status==='completed'){lose=false;throw Object.assign(Error('lost'),{code:'BACKEND_NETWORK'});}return value;};
  await h.runtime.organize(await h.runtime.prepareHistoryPlan());
  if(manual){
   const source={status:'ready',chatId:CHAT,floorMemories:[],currentState:[],entities:[],identityProjection:{}};
   assert.equal((await h.runtime.recallProjection(source)).reminders.length,1);const item=h.runtime.getState().trackedItems[0];
   h.back.client.put=async(...args)=>{const value=await put(...args);if(lose&&args[1]==='v3-time-head'){lose=false;throw Object.assign(Error('lost'),{code:'BACKEND_NETWORK'});}return value;};
   await h.runtime.editItem(item.id,{status:'paused'},item.observationKey);await h.runtime.refreshStatus({force:true});assert.equal((await h.runtime.recallProjection(source)).reminders.length,0);assert.equal(h.runtime.getState().stoppedItems[0].status,'paused');
  }else {assert.equal(lose,false);await h.runtime.refreshStatus({force:true});assert.equal(h.runtime.getState().status,'completed');h.reload();await h.runtime.refreshStatus({force:true});assert.equal(h.runtime.getState().status,'completed');assert.equal((await h.runtime.prepareHistoryPlan()).apiCalls,0);}
  assert.equal(h.calls(),2);assert.equal(h.runtime.getState().busy,false);
 });
});

test('328时间认证立即停同通道后组尾审，独立Abort保健康后组与原补查',async t=>{
 for(const mode of ['auth','abort'])await t.test(mode,async()=>{
  let phase='fail',n=0;const h=await harness({count:45,unstable:true,generate:(request,calls,task)=>{n++;if(phase==='fail'&&n===2){assert.equal(task.signal.aborted,false);throw mode==='auth'?Object.assign(Error('auth'),{code:'QQJ_AUTH',status:401}):new DOMException('独立中止','AbortError');}return request.currentReview?reviewModel(request):bodyModel(request,{progression:''});}});
  const plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.bodyBatchCount,3);await h.runtime.organize(plan);assert.equal(n,mode==='auth'?2:4);
  const saved=await h.store.read(CHAT);assert.equal(saved.batches.filter(x=>!x.currentReview).length,mode==='auth'?1:2);assert.ok(['failed','partial'].includes(h.runtime.getState().status));assert.equal(h.runtime.getState().busy,false);
  phase='resume';h.reload();const next=await h.runtime.prepareHistoryPlan();assert.equal(next.floorCount,mode==='auth'?24:20);await h.runtime.organize(next);const tail=await h.runtime.prepareHistoryPlan();if(tail.apiCalls)await h.runtime.organize(tail);assert.equal((await h.runtime.prepareHistoryPlan()).apiCalls,0);
 });
});

test('328年度已请求失败被同触发抑制时准确提示待补，普通正文和人工补查保持',async()=>{
 let fail=true;const h=await harness({count:1,annualSettingsProvider:()=>({ready:true,people:[{entityId:PERSON,profile:{name:'阿岚',birthday:'5月2日'}}]}),generate:request=>{if(request.task==='annual-settings'){if(fail)throw Error('年度请求失败');return{sources:request.sources.map(source=>({sourceId:source.sourceId,items:[{category:'birthday',label:'生日',originalDate:'5月2日',note:''}]}))};}return bodyModel(request,{progression:''});}});
 await h.runtime.runBatch();assert.equal(h.runtime.getState().trackedItems.length,1);const before=h.calls();await h.runtime.runBatch();assert.equal(h.calls(),before);assert.match(h.runtime.getState().last.message,/年度.*(?:失败|待补|未完成)/);assert.doesNotMatch(h.runtime.getState().last.message,/超过.*预算/);
 fail=false;const plan=await h.runtime.prepareHistoryPlan();assert.equal(plan.floorCount,0);assert.equal(plan.annualSetting.shouldRequest,true);await h.runtime.organize(plan);assert.equal(h.runtime.getState().annualItems.length,1);
});

test('328时间head丢回执确认接受原生JSON键重排，真实字段差异仍拒绝',async t=>{
 const reorder=value=>Array.isArray(value)?value.map(reorder):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,reorder(value[key])])):value;
 for(const changed of [false,true])await t.test(changed?'字段真实变化':'等值键重排',async()=>{
  let saved;const head={schemaVersion:1,chatId:CHAT,batchIds:[],lastRun:{status:'completed',items:0}};
  const store=createTimeStore({client:{put:async(c,id,data)=>{saved=reorder(data);if(changed)saved.lastRun.status='partial';throw Object.assign(Error('lost'),{code:'BACKEND_NETWORK'});},get:async()=>({revision:1,data:saved})}});
  if(changed)await assert.rejects(store.putHead(CHAT,head,0),{code:'BACKEND_NETWORK'});else assert.equal((await store.putHead(CHAT,head,0)).revision,1);
 });
});

test('328最终时间head已存首次确认读暂错，原catch冷读承接而不改写failed',async()=>{
 const h=await harness({count:1,generate:bodyModel});const put=h.back.client.put,get=h.back.client.get;let lose=true,failRead=false;
 h.back.client.put=async(...args)=>{const result=await put(...args);if(lose&&args[1]==='v3-time-head'&&args[2].currentReviewAttempt?.status==='completed'){lose=false;failRead=true;throw Object.assign(Error('lost'),{code:'BACKEND_NETWORK'});}return result;};
 h.back.client.get=async(...args)=>{if(failRead&&args[1]==='v3-time-head'){failRead=false;throw Object.assign(Error('read failed'),{code:'BACKEND_NETWORK'});}return get(...args);};
 await h.runtime.organize(await h.runtime.prepareHistoryPlan());assert.equal(lose,false);assert.equal(h.runtime.getState().status,'completed');assert.equal((await h.store.read(CHAT)).head.lastRun.status,'completed');assert.equal((await h.runtime.prepareHistoryPlan()).apiCalls,0);assert.equal(h.calls(),2);
});

test('328时间提交状态暂不明保原数据，原强制刷新可从耐久head收口',async()=>{
 const h=await harness({count:1,generate:bodyModel});const put=h.back.client.put,get=h.back.client.get;let lose=true,blocked=false;
 h.back.client.put=async(...args)=>{const result=await put(...args);if(lose&&args[1]==='v3-time-head'&&args[2].currentReviewAttempt?.status==='completed'){lose=false;blocked=true;throw Object.assign(Error('lost'),{code:'BACKEND_NETWORK'});}return result;};
 h.back.client.get=async(...args)=>{if(blocked&&args[1]==='v3-time-head')throw Object.assign(Error('read unavailable'),{code:'BACKEND_NETWORK'});return get(...args);};
 await h.runtime.organize(await h.runtime.prepareHistoryPlan());assert.equal(h.runtime.getState().status,'failed');assert.equal(h.runtime.getState().last.persisted,false);blocked=false;
 await h.runtime.refreshStatus({force:true});assert.equal(h.runtime.getState().status,'completed');assert.equal((await h.runtime.prepareHistoryPlan()).apiCalls,0);assert.equal(h.calls(),2);
});

test('千事人工改期、清空、冲突和恢复只影响关联期限', () => {
  const item = { ...rankedItem('linked',{ label:'交钥匙', dueTime:'2026-05-02' }), qianshiRef:{matterId:'matter', originEventId:'origin'} };
  const source = { entities:[{entityId:PERSON, displayName:'阿岚'}], currentState:[], identityProjection:{} };
  const matter = { matterId:'matter', origin:{eventId:'origin', title:'交钥匙'}, title:'交钥匙', status:'planned', scheduledTime:'2026-05-05', scheduleManuallyEdited:true };
  const project = (patch, value=item) => timeRecallProjection([value], source, projectTime('2026-05-01'), [], {matters:[{...matter,...patch}]});
  assert.equal(project({following:false}).reminders.length,0);
  assert.equal(project({scheduledTime:null}).reminders.length,0);
  assert.equal(project({}, {...item, manualFields:['dueTime']}).reminders.length,0);
  const auto=project({scheduleManuallyEdited:false}).reminders[0];
  assert.match(auto.text,/刻度记录期限 2026-05-02；千事计划时间 2026-05-05/u);
  assert.doesNotMatch(auto.text,/还有1天/u);
  assert.equal(auto.linkedSchedule,'2026-05-05');
  const resumed=project({following:true}).reminders[0];
  assert.equal(resumed.distance,4);assert.match(resumed.text,/2026-05-05/);assert.doesNotMatch(resumed.text,/2026-05-02/);
});

test('千语近期事项按需预览原生时间编译，确认新增、改期限及人物、暂停与永久删除后冷读',async()=>{
  const {createMemoryAdapter,readTools}=await import('../src/v3/qianyu/memory-adapter.js');
  const {createProposalBook,executeConfirmed}=await import('../src/v3/qianyu/plans.js');
  const {previewTimeMutation}=await import('../src/v3/qianyu/manual-plans.js');
  const h=await harness({count:1});const other='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  h.source.entities.push({id:PERSON,displayName:'阿岚',entityType:'person',recordStatus:'active',status:'active'},{id:other,displayName:'阿青',entityType:'person',recordStatus:'active',status:'active'});
  const directory=h.source.entities.map(e=>({entityId:e.id,name:e.displayName,aliases:[]}));
  const adapter=runtime=>createMemoryAdapter({store:{readReachable:async()=>h.source},memoryRuntime:{getState:()=>({rootRevision:h.source.rootRevision,cseSubjects:[]}),getQianshiSnapshot:()=>({events:[],matters:[]}),getQianshiEditPeople:()=>directory},timeRuntime:runtime,identity:()=>({chatId:CHAT})});
  let active=adapter(h.runtime),snapshot=await active.read();assert.equal(snapshot.time,undefined);
  await active.loadOptional(snapshot,'time');assert.equal(snapshot.time.available,true);assert.equal(readTools(snapshot,'time_items',{}).entries.length,0);
  const confirm=async(input)=>{const book=createProposalBook();const native=await previewTimeMutation(snapshot,input);const proposal=book.addDomain(snapshot,{...input,reason:'作者核对'},native);const plan=book.makePreview(snapshot);const saved=await executeConfirmed(active,book,plan.token,plan.selected);assert.equal(saved.status,'saved',JSON.stringify(saved));assert.equal(saved.readback[0].exact,true);snapshot=await active.read({modules:['time']});return proposal;};
  await confirm({kind:'time_create',fields:{type:'deadline',subjectRef:`R:${PERSON}`,label:'交书',observation:'人工登记',observationTime:'2026-05-01',dueTime:'2026-05-03'}});
  const item=snapshot.time.items[0];assert.equal(item.label,'交书');assert.equal(item.dueTime.date,'2026-05-03');
  await confirm({kind:'time_update',ref:item.ref,fields:{dueTime:'2026-05-04',subjectRef:`R:${other}`}});assert.equal(snapshot.time.items[0].dueTime.date,'2026-05-04');assert.equal(snapshot.time.items[0].subjectEntityId,other);
  await assert.rejects(previewTimeMutation(snapshot,{kind:'time_delete',ref:item.ref}),/已停止/);
  await confirm({kind:'time_update',ref:item.ref,fields:{status:'paused'}});assert.ok(snapshot.time.stoppedIds.includes(item.id));
  active=adapter(h.reload());snapshot=await active.read({modules:['time']});assert.equal(snapshot.time.items[0].status,'paused');
  await confirm({kind:'time_delete',ref:item.ref});assert.equal(snapshot.time.items.length,0);assert.equal(snapshot.time.pendingDeletionCount,0);assert.equal(h.calls(),0);
  active=adapter(h.reload());snapshot=await active.read({modules:['time']});assert.equal(snapshot.time.items.length,0);
});

test('千语经真实时间编译预览修订已有有效推测，后续事实修改清除旧推测',async()=>{
  const {createMemoryAdapter}=await import('../src/v3/qianyu/memory-adapter.js');const {createProposalBook,executeConfirmed}=await import('../src/v3/qianyu/plans.js');const {previewTimeMutation}=await import('../src/v3/qianyu/manual-plans.js');
  const h=await harness({count:1,generate:request=>bodyModel(request)});await h.runtime.runBatch();
  const adapter=createMemoryAdapter({store:{readReachable:async()=>h.source},memoryRuntime:{getState:()=>({rootRevision:h.source.rootRevision,cseSubjects:[]}),getQianshiSnapshot:()=>({events:[],matters:[]}),getQianshiEditPeople:()=>[]},timeRuntime:h.runtime,identity:()=>({chatId:CHAT})});
  let snapshot=await adapter.read({modules:['time']});const item=snapshot.time.items[0];assert.ok(item.projectionCurrent&&item.projection?.text);
  const apply=async(fields)=>{const input={kind:'time_update',ref:item.ref,fields,reason:'作者核对'},native=await previewTimeMutation(snapshot,input),book=createProposalBook();book.addDomain(snapshot,input,native);const plan=book.makePreview(snapshot);const result=await executeConfirmed(adapter,book,plan.token,plan.selected);assert.equal(result.status,'saved',JSON.stringify(result));snapshot=await adapter.read({modules:['time']});return plan;};
  await apply({projectionText:'人工确认当前推测'});assert.equal(snapshot.time.items[0].projection.text,'人工确认当前推测');
  const plan=await apply({observation:'人工观察更新'});assert.ok(plan.items[0].effects.some(effect=>effect.includes('旧推测清除')));assert.equal(snapshot.time.items[0].projection,null);assert.equal(h.calls(),1,'只有夹具构建模拟分析，人工修订零模型');
});

test('千语多项独立近期事项修订合并为一个原生时间批次，冷读分别核对',async()=>{
  const {createMemoryAdapter}=await import('../src/v3/qianyu/memory-adapter.js');
  const {createProposalBook,executeConfirmed}=await import('../src/v3/qianyu/plans.js');
  const {previewTimeMutation}=await import('../src/v3/qianyu/manual-plans.js');
  const h=await harness();await seedTimeItems(h,3);await h.runtime.refreshStatus();
  const adapter=createMemoryAdapter({store:{readReachable:async()=>h.source},memoryRuntime:{getState:()=>({rootRevision:h.source.rootRevision,cseSubjects:[]}),getQianshiSnapshot:()=>({events:[],matters:[]}),getQianshiEditPeople:()=>[]},timeRuntime:h.runtime,identity:()=>({chatId:CHAT})});
  const snapshot=await adapter.read({modules:['time']}),book=createProposalBook();
  const selected=snapshot.time.items.slice(0,2);
  for(const item of selected){
    const args={kind:'time_update',ref:item.ref,fields:{status:'paused'},reason:'作者确认'};
    book.addDomain(snapshot,args,await previewTimeMutation(snapshot,args));
  }
  const preview=book.makePreview(snapshot),before=await h.store.read(CHAT);
  const result=await executeConfirmed(adapter,book,preview.token,preview.selected);
  assert.equal(result.status,'saved',JSON.stringify(result));assert.equal(result.readback.filter(item=>item.exact).length,2);
  const after=await h.store.read(CHAT);assert.equal(after.revision,before.revision+1);
  assert.equal(after.batches.length,before.batches.length+1);assert.equal(after.batches.at(-1).changes.length,2);
  const cold=h.reload();await cold.refreshStatus();assert.equal(cold.getState().stoppedItems.filter(item=>item.status==='paused').length,2);
  assert.equal(h.calls(),0);
});

async function qianyuTimeBatchFixture(t,mode){
  const {createMemoryAdapter}=await import('../src/v3/qianyu/memory-adapter.js');
  const {createProposalBook,executeConfirmed}=await import('../src/v3/qianyu/plans.js');
  const {previewTimeMutation}=await import('../src/v3/qianyu/manual-plans.js');
  const h=await harness({count:1});await seedTimeItems(h,15);await h.runtime.refreshStatus();
  h.source.entities.push({id:PERSON,displayName:'阿岚',entityType:'person',recordStatus:'active',status:'active'});
  const timeRuntime=mode==='failure'?{...h.runtime,applyManualChanges:(changes,expected)=>h.runtime.applyManualChanges(changes.map(change=>change.id==='P7'?{...change,edit:{...change.edit,itemId:'invalid'}}:change),expected)}:h.runtime;
  const adapter=createMemoryAdapter({store:{readReachable:async()=>h.source},memoryRuntime:{getState:()=>({rootRevision:h.source.rootRevision,cseSubjects:[]}),getQianshiSnapshot:()=>({events:[],matters:[]}),getQianshiEditPeople:()=>[{entityId:PERSON,name:'阿岚',aliases:[]}]},timeRuntime,identity:()=>({chatId:CHAT})});
  const snapshot=await adapter.read({modules:['time']}),book=createProposalBook();
  assert.equal(snapshot.time.items.length,15);
  for(const item of snapshot.time.items){
    const args={kind:'time_update',ref:item.ref,fields:{status:'paused'},reason:'核对旧事项'};
    book.addDomain(snapshot,args,await previewTimeMutation(snapshot,args));
  }
  for(let i=0;i<15;i++){
    const args={kind:'time_create',fields:{type:'deadline',subjectRef:`R:${PERSON}`,label:'新期限'+i,observation:'人工登记',observationTime:'2026-05-01',dueTime:'2026-05-03'},reason:'新增事项'};
    book.addDomain(snapshot,args,await previewTimeMutation(snapshot,args));
  }
  const preview=book.makePreview(snapshot),before=await h.store.read(CHAT);
  const wrapped={...adapter};if(mode==='baseline')delete wrapped.writeTimeBatch;
  let reads=0;const read=wrapped.read;wrapped.read=options=>{reads++;return read(options);};
  const start=performance.now(),result=await executeConfirmed(wrapped,book,preview.token,preview.selected),after=await h.store.read(CHAT);
  const counts={mode,ms:Math.round(performance.now()-start),adapterReads:reads,headPuts:after.revision-before.revision,
    batchPuts:after.batches.length-before.batches.length,completed:result.completed.length};
  t.diagnostic(JSON.stringify(counts));
  // Legacy groups existing edits together, but every new item used a separate head.
  assert.equal(counts.headPuts,mode==='baseline'?17:1);
  assert.equal(counts.batchPuts,mode==='baseline'?16:1);
  assert.equal(result.completed.length,mode==='failure'?29:30,JSON.stringify(result));
  assert.ok(result.readback.every(item=>item.exact),JSON.stringify(result.readback));
  const cold=h.reload();await cold.refreshStatus();
  assert.equal(cold.getState().stoppedItems.filter(item=>item.status==='paused').length,mode==='failure'?14:15);
  assert.equal(cold.getState().trackedItems.filter(item=>item.label.startsWith('新期限')).length,15);assert.equal(h.calls(),0);
}
test('千语30项近期事项新增和修订一次原生时间批次',t=>qianyuTimeBatchFixture(t,'batch'));
test('千语30项近期事项单项失效后其余29项一次原生时间批次',t=>qianyuTimeBatchFixture(t,'failure'));
test('千语30项近期事项存量分组保存对照',t=>qianyuTimeBatchFixture(t,'baseline'));

test('文字期限以原观察日和本历法为准，不给时段加钟点或给未知月长加倒计时', () => {
  const source = { entities: [], currentState: [], floors: [{ id: '1' }] };
  const currentTime = projectTime('星历24年4月25日 13:00');
  const raw = ['天黑前', '星历24年4月25日日落前', '三天内', '星历24年5月2日傍晚',
    '星历24年5月3日08:00', '到港后三天之内', '其他历24年5月2日', '时间未知', '星历24年7月1日'];
  const changes = raw.map(id => ({ id, status: 'active', type: 'deadline', subjectName: '甲',
    label: '交货', observation: '交货', observationTime: currentTime, dueTime: projectTime(id), observationKey: id }));
  const batches = [{ cutoffFloorId: '1', changes }];
  const before = structuredClone(batches);
  const items = replayTimeBatches(batches, source);
  const { reminders } = timeRecallProjection(items, source, currentTime);
  assert.deepEqual(reminders.map(row => row.itemId), raw.slice(0, 5));
  assert.deepEqual(reminders.map(row => row.distance), [0, 0, null, null, null]);
  assert.equal(reminders[0].dueTime.minute, null);
  assert.equal(reminders[1].dueTime.minute, null);
  assert.match(reminders[2].text, /三天内（星历24年4月25日记录）/u);
  assert.doesNotMatch(reminders[2].text, /13:00起/u);
  assert.equal(reminders[3].dueTime.date, '星历24年5月2日');
  assert.equal(reminders[4].dueTime.minute, 480);
  for (const row of reminders) {
    assert.ok(row.text.replaceAll(' ', '').includes(row.itemId));
    assert.doesNotMatch(row.text, /还有\d+天|已过\d+天|NaN/u);
  }
  assert.deepEqual(batches, before);
  for (const prompt of [TIME_SYSTEM_PROMPT, TIME_CURRENT_REVIEW_PROMPT]) {
    assert.match(prompt, /保留明确否定.*不评论作者/u);
    assert.match(prompt, /触发条件完整保留/u);
  }
});

test('最近正文仅在选中人工校准楼时回查历史时间锚点', async () => {
  const h = await harness({ count: 3 });
  h.chat[4].mes = '<StatusBar>2026-01-02 10:20</StatusBar>继续前进。';
  await h.seal();
  const firstId = h.source.floors[0].id, lastId = h.source.floors.at(-1).id;
  let reads = 0;
  const reachable = { ...h.source, floorMemories: [
    { floorId: firstId, recordStatus: 'active', get chronology() {
      reads++;
      return [{ time: { kind: 'absolute', sourceText: '2026-01-03 08:00' } }];
    } },
    { floorId: lastId, recordStatus: 'active', chronology: [
      { time: { kind: 'relative', relativeToFloorId: firstId, sourceText: '次日 10:12' } },
    ] },
  ] };
  const read = () => readRecentBodyStoryTimes(h.hostAdapter.snapshot(), { reachable, limit: 1 });
  assert.equal((await read()).at(-1).observationTime.clock, '10:20');
  assert.equal(reads, 0);
  reachable.run = { diagnostics: { floorProvenance: { [lastId]: { timeEdited: true } } } };
  const manual = (await read()).at(-1);
  assert.equal(reads, 1);
  assert.equal(manual.manual, true);
  assert.equal(manual.observationTime.date, '2026-01-04');
  assert.equal(manual.observationTime.clock, '10:12');
});

test('无锚点的空时间保留完整字段且每次返回独立对象', () => {
  assert.deepEqual(projectTime(''), { raw: '时间未知', date: null, day: null, year: null, month: null,
    monthDay: null, minute: null, clock: null });
  assert.notEqual(projectTime(''), projectTime(''));
});

test('Studio 时间请求需当批和全目录依据均早于目标，回包后恢复核对，临时反馈不作为依据', { timeout: 8000 }, async () => {
  const entered = Promise.withResolvers(), reply = Promise.withResolvers();
  const checking = Promise.withResolvers(), finishCheck = Promise.withResolvers();
  const compactClient = createCompactApiClient({ fetchImpl: () => { entered.resolve(); return reply.promise; } });
  const h = await harness({ count: 2, generate: async (request, calls, task) => {
    if (calls !== 1) return bodyModel(request);
    const result = await compactClient.generateTask({ ...task, config: { url: 'https://fixture.invalid', key: 'test', model: 'test', timeoutSec: 5, stream: false } });
    checking.resolve();
    await finishCheck.promise;
    return result.jsonData;
  } });
  const plan = await h.runtime.prepareHistoryPlan();
  const running = h.runtime.organize(plan);
  try {
    await entered.promise;
    const draft = { is_user:false, is_system:false, mes:'Studio 草稿' };
    h.chat.push(draft, { is_user:true, is_system:false, mes:'临时意见', extra:{auto_rewrite_temporary:{id:'rewrite-time',sourceIndex:4,kind:'studio-feedback'}} },
      {is_user:false,is_system:false,mes:'改写预览'});
    const probe = messageId => readStudioRewriteBlocker({ chat:h.chat,messageId,message:h.chat[messageId] }, {
      currentHost:h.hostAdapter.snapshot(), memoryRuntime:{getStudioRewriteWaits:()=>[]},compactClient,
      otherActivity(waits) {
        const time = h.runtime.getStudioRewriteWaits();
        if (!time) return 'time';
        waits.push(...time);
      },
    });
    assert.equal(probe(4), '');
    assert.notEqual(probe(2), '');
    const source = await h.body();
    assert.equal(source.bodyFloors.at(-1).stable, false);
    assert.equal(source.bodyFloors.length, 3);
    assert.ok(!source.bodyFloors.some(body => body.content.includes('临时意见')));
    reply.resolve(Response.json({ choices: [{ message: { content: '{"changes":[]}' } }] }));
    await checking.promise;
    assert.notEqual(probe(4), '');
    finishCheck.resolve();
    await running;
    assert.equal(probe(4), '');
  } finally {
    finishCheck.resolve();
    reply.resolve(Response.error());
    await running.catch(() => {});
  }
});

test('Studio 自动时间推演接受手动稳定旧楼，暂时没有稳定凭据的下一条草稿可改写', async () => {
  const boundaries = [];
  const h = await harness({ count: 2, generate: (request, _index, task) => {
    h.chat.push({ is_user:false, mes:'改写草稿' });
    const [wait] = h.runtime.getStudioRewriteWaits() ?? [];
    assert.equal(wait?.budget, task.transportBudget);
    boundaries.push(wait.through);
    return bodyModel(request);
  } });
  h.chat.splice(1, 1);
  await h.seal();
  const candidate = (await scanAssistantCandidates(h.chat, { chatId: CHAT }))[0];
  h.source.floors.unshift(createFloorRecord({ candidate, id:'manual-old', chatId:CHAT, narrativeGeneration:'gen', stabilizedBy:'manual' }));
  await h.runtime.runBatch();
  assert.ok(boundaries.length, JSON.stringify([h.runtime.getState().last,h.runtime.getState().coverage,h.calls()]));
  assert.ok(boundaries.every(value => value === 2));
});

test('Studio 跨档推演只计算本档实际输入，移动副本以当前唯一标记位置为准', async () => {
  const h = await harness({ count: 1 });
  const far = { ...h.source.floors[0], id: 'old-source', hostLocator: { messageIndex: 5000 } };
  const old = { ...h.source, floors: [far, ...h.source.floors],
    migrationDescriptor: { frozenFloorIds:[far.id], carriedAliases:[] } };
  assert.equal(studioInputBoundary(old, h.chat), 1);
  const alias = { aliasId:'copied-source', floorId:far.id, targetMessageIndex:0 };
  const carried = { ...old, migrationDescriptor: { ...old.migrationDescriptor, carriedAliases: [alias] } };
  assert.equal(studioInputBoundary(carried, h.chat), null);
  const row = { is_user:false, mes:'旧档副本', extra:{ [MIGRATION_ALIAS_KEY]:alias.aliasId } };
  h.chat.push(row);
  assert.equal(studioInputBoundary(carried, h.chat), 2);
  h.chat.push({ ...row });
  assert.equal(studioInputBoundary(carried, h.chat), null);
  const bounds = [];
  const t = await harness({ count: 1, generate: (request) => {
    t.chat.push({is_user:false,mes:'本档草稿'});
    bounds.push(t.runtime.getStudioRewriteWaits()?.[0]?.through);
    return bodyModel(request);
  } });
  t.source.floors.unshift(far);
  t.source.migrationDescriptor = old.migrationDescriptor;
  await t.runtime.runBatch();
  assert.deepEqual(bounds, [1], JSON.stringify([t.runtime.getState().last,t.runtime.getState().coverage,t.calls()]));
});
