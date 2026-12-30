import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRewriteSaveWindow, resumedWork } from '../src/v3/rewrite-save-window.js';
import { readStudioRewriteBlocker } from '../src/v3/studio-rewrite-blocker.js';

function fixture() {
  const message={is_user:false,swipe_id:0},chat=[{is_user:false},{is_user:true},message];
  const host={chat,chatId:'file',context:{chatMetadata:{qianqianjie:{chatId:'memory'}}}};
  const make=()=>({chat,hostChatId:'file',chatId:'memory',through:1,budget:{used:1}});
  const tasks=[make(),make()], pending=new Set(tasks.map(t=>t.budget));
  const client={isWaitingForReply:b=>pending.has(b),hasStudioBlockingActivity:()=>false};
  const state=createRewriteSaveWindow(()=>host,()=>tasks,client);
  const stop=new AbortController();
  const target={chat,messageId:2,message,saveSignal:stop.signal};
  const block=(t=target)=>readStudioRewriteBlocker(t,{currentHost:host,compactClient:client,
      memoryRuntime:{getStudioRewriteWaits:()=>tasks},otherActivity:()=>false,
      parkedReply:(budget,h)=>state.parked(budget,t,h)});
  let calls=0;
  const reply=state.wrap(async({transportBudget})=>{calls++;pending.delete(transportBudget);return transportBudget;});
  return {host,state,target,tasks,pending,stop,block,make,begin:()=>state.begin(target,stop.signal),
      get calls(){return calls;},run:(i,signal)=>reply({transportBudget:tasks[i].budget,signal})};
}

test('仅同一保存可以复查已暂停的摘要及人物响应，释放后不重发',async()=>{
  const f=fixture();
  assert.equal(f.block(),'');
  assert.equal(f.begin(),true);
  try {
    assert.equal(f.begin(),undefined);
    const complete=[];
    const jobs=f.tasks.map((_,i)=>f.run(i).then(r=>complete.push(r)));
    await new Promise(r=>setTimeout(r,5));
    assert.equal(complete.length,0);
    assert.equal(f.block(),'');
    assert.match(f.block({...f.target,saveSignal:undefined}),/模型回包/);
    f.target.message.swipe_id++;
    assert.ok(f.block());
    f.target.message.swipe_id--;
    f.tasks[0].through=2;
    assert.match(f.block(),/目标楼/);
    f.stop.abort();f.stop.abort();
    await Promise.all(jobs);
    assert.equal(complete.length,2);
    assert.equal(f.calls,2);
    assert.ok(f.block());
  } finally {f.stop.abort();}
});

for(const [kind,change] of [
  ['当前楼',f=>f.tasks[1].through=2],['未知范围',f=>f.tasks[0].through=null],
  ['换档',f=>f.host.chatId='elsewhere'],['换记忆',f=>f.host.context.chatMetadata.qianqianjie.chatId='other'],
  ['非等待任务',f=>f.pending.clear()],['超过两项',f=>f.tasks.push(f.make())],
  ['消息被替换',f=>f.host.chat[2]={is_user:false}],['已终止',f=>f.stop.abort()],
])test(kind+' 不申请暂停',()=>{
  const f=fixture();change(f);
  try{assert.equal(f.begin(),undefined);}finally{f.stop.abort();}
});

test('取消一条响应不唤醒其他任务，正常预算和未关联请求不受影响',async()=>{
  const f=fixture(),ctrl=new AbortController();
  assert.equal(f.begin(),true);
  try{
    let ended=false;
    const one=f.run(0,ctrl.signal),two=f.run(1).then(()=>{ended=true;});
    await Promise.resolve();
    ctrl.abort();
    await assert.rejects(one,e=>e.name==='AbortError');
    assert.equal(ended,false);
    const fresh={used:7};
    const result=await f.state.wrap(async()=>fresh)({transportBudget:fresh});
    assert.equal(result,fresh);
    f.stop.abort();await two;
    assert.deepEqual(f.tasks.map(x=>x.budget.used),[1,1]);
    assert.equal(ended,true);
  }finally{f.stop.abort();}
});

test('已释放的窗口和切换后的聊天均不留住迟到的模型返回',async()=>{
  for(const mode of ['release','chat','swipe']){
    const f=fixture();assert.equal(f.begin(),true);
    if(mode==='release')f.stop.abort();
    if(mode==='chat')f.host.chatId='other';
    if(mode==='swipe')f.target.message.swipe_id=1;
    try{assert.equal(await f.run(0),f.tasks[0].budget);}finally{f.stop.abort();}
    assert.equal(resumedWork(f.tasks[0].budget),null);
  }
});

for(const field of ['host','memory','chat'])test('暂停期间切换 '+field+' 不继续使用旧回包',async()=>{
  const f=fixture();
  assert.equal(f.begin(),true);
  const result=f.run(0);
  await Promise.resolve();
  if(field==='host')f.host.chatId='elsewhere';
  if(field==='memory')f.host.context.chatMetadata.qianqianjie.chatId='changed';
  if(field==='chat')f.host.chat=[...f.host.chat];
  f.stop.abort();
  await assert.rejects(result,e=>e.name==='AbortError');
  assert.equal(f.calls,1);
  assert.equal(resumedWork(f.tasks[0].budget),null);
});

test('解除后仅暂停过的同一任务分段一次，继续沿用原预算和停止信号',async()=>{
  const f=fixture(), ctrl=new AbortController();
  assert.equal(f.begin(),true);
  const result=f.run(0,ctrl.signal);
  await Promise.resolve();
  f.stop.abort();
  const budget=await result;
  const checkpoint=resumedWork(budget,ctrl.signal);
  assert.equal(typeof checkpoint,'function');
  assert.equal(resumedWork(budget),null);
  assert.equal(resumedWork(f.tasks[1].budget),null);
  await new Promise(resolve=>setTimeout(resolve,12));
  let other=false;
  setTimeout(()=>{other=true;},0);
  await checkpoint();
  assert.equal(other,true);
  ctrl.abort();
  await assert.rejects(checkpoint(),e=>e.name==='AbortError');
  assert.equal(budget.used,1);
  assert.equal(f.calls,1);
});

for (const mode of ['paint','suspend','cancel']) test('回读收尾帧和恢复计算分开 '+mode,async t=>{
  const f=fixture(), ctrl=new AbortController();
  let frame,cancelled=0,done=false;
  const surface={
    document:{visibilityState:'visible'},
    requestAnimationFrame(cb){frame=cb;return 42;},
    cancelAnimationFrame(id){assert.equal(id,42);cancelled++;},
  };
  for(const [name,value] of Object.entries(surface)){
    const before=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>{if(before)Object.defineProperty(globalThis,name,before);else delete globalThis[name];});
  }
  assert.equal(f.begin(),true);
  const result=f.run(0,ctrl.signal).then(v=>{done=true;return v;});
  await Promise.resolve();
  f.stop.abort();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(typeof frame,'function');
  assert.equal(done,false);
  assert.equal(f.state.parked(f.tasks[0].budget,f.target,f.host),false);
  if(mode==='cancel')ctrl.abort();
  if(mode!=='suspend')frame();
  if(mode==='cancel'){
    await assert.rejects(result,e=>e.name==='AbortError');
    assert.equal(resumedWork(f.tasks[0].budget),null);
  }else assert.equal(await result,f.tasks[0].budget);
  assert.equal(cancelled,mode==='suspend'?1:0);
  assert.equal(f.calls,1);
});
