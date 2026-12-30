import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecallHistory, recallHistoryRow } from '../src/v3/recall-history.js';
import { historyText } from '../src/ui/recall-history-panel.js';
import { observeRecallWork, projectionDiagnostic } from '../src/v3/recall-time-check.js';
import { scheduleRecallWork } from '../src/v3/recall-work.js';

const now = 1798516368395;
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const op = {started:now, type:'normal',user:{index:32},chatId:'TT-QA-1',diagnostics:[{}]};
const record = (vector,extra={}) => ({status:'ready',createdAt:new Date(now-4000).toISOString(),
  selectorDiagnostic:{mode:'llm',semantic:{status:vector,candidateCount:vector==='ready'?12:0,durationMs:16000,
    request:{model:'secret-content'},debug:'secret-content'}}, selectedFloors:[{rawWitnesses:[{}]}],...extra});

test('区分索引超时、向量请求补试、回执复用、正常空集与停止',()=>{
  for (const [code,expected] of [['ready',false],['cached',false],['VECTOR_TIMEOUT',true],
    ['VECTOR_INDEX_LOAD_TIMEOUT',true],['unavailable',true],['unindexed',null],['disabled',null],
    ['VECTOR_QUERY_BUDGET_EXHAUSTED',true],['dimensionMismatch',true],['changed',true],['VECTOR_HTTP_ERROR',true]]) {
    const row = recallHistoryRow(op, record(code));
    assert.equal(row.degraded,expected,code);
    assert.equal(row.rawFloors,1);
  }
  const timeout = record('VECTOR_INDEX_LOAD_TIMEOUT');
  const first = recallHistoryRow(op,timeout);
  const reused = recallHistoryRow({...op,type:'swipe'}, {...timeout,reusedReceipt:true});
  assert.equal(first.requests,0);assert.equal(reused.requests,0);
  assert.equal(reused.vectorMs,null);assert.equal(reused.degraded,true);
  assert.equal(reused.sourceAt,now-4000);
  const ok = record('ready');
  Object.assign(ok.selectorDiagnostic.semantic,{candidateCount:0,requestCount:2,retryOutcome:'retry_succeeded',
    requestAttempts:[{result:'timeout'},{durationMs:203,result:'succeeded'}]});
  const rescued=recallHistoryRow({...op,diagnostics:[{},{}]},ok);
  assert.equal(rescued.firstTimeout,true);assert.equal(rescued.retryMs,203);assert.equal(rescued.degraded,false);
  assert.equal(rescued.attempts,2);
  const display=historyText({rows:[first,reused,rescued],limit:1024,storage:'local'});
  assert.match(display,/新的召回降级 1 次，复用降级结果 1 次/);
  assert.match(display,/补试成功 1 \/ 1/);
  assert.doesNotMatch(display,/secret-content/);
  assert.equal(recallHistoryRow(op,{...timeout,status:'skipped'}).degraded,null);
  assert.equal(recallHistoryRow(op,null).status,'cancelled');
  for(const reason of ['memoryNotReady','cseReplayUnavailable','dynamicStateCoverageIncomplete','placeSourceUnavailable','optionalQianshiChanged']){
    assert.equal(recallHistoryRow(op,record('ready',{skipReasons:[reason]})).degraded,true);
  }
  assert.equal(recallHistoryRow(op,record('ready',{skipReasons:['coreBodyDuplicate','noReliableMemoryMatch']})).degraded,false);
  assert.equal(recallHistoryRow({...op,type:'quiet'},ok),null);
  assert.equal(recallHistoryRow(op,{status:'ready',selectorDiagnostic:{mode:'fallback'}}).degraded,true);
});

test('记录绑定原账号与聊天，迟到读取不展示，持久记录只包含允许的字段',async()=>{
  let handle='private-user',chat='TT-QA-1';
  const map=new Map();
  const account=()=>handle,store=async(key,item)=>{
    if(item){map.set(key,[item]);return;}
    return map.get(key)??[];
  };
  const current=()=>chat;
  const history=createRecallHistory({account,store});
  const finish=history.start(chat);
  handle='new-user';chat='TT-QA-2';
  finish(op,record('VECTOR_TIMEOUT'));finish(op,record('ready'));
  await tick();
  assert.equal((await history.read(current)).rows.length,0);
  chat='TT-QA-1';assert.equal((await history.read(current)).rows.length,0);
  handle='private-user';
  assert.doesNotMatch(JSON.stringify([...map]),/secret-content|TT-QA|private-user/);
  const saved = (await history.read(current)).rows;
  assert.equal(saved.length,1);assert.equal(saved[0].degraded,true);
  const restored=createRecallHistory({account,store});
  const entry=[...map.values()][0][0];
  entry.row.extra='secret-content';entry.row.vector='secret-content';
  assert.doesNotMatch(JSON.stringify(await restored.read(current)),/secret-content/);
  assert.equal((await restored.read(current)).rows[0].degraded,null);
  const late=restored.read(current);chat='next';
  assert.equal(await late,null);
});

test('本地存储不可用时仍可查看本次会话，限制容量并保留原召回状态',async()=>{
  const history=createRecallHistory({account:()=>'',store:()=>assert.fail('no anonymous persistence')});
  for(let i=0;i<160;i++)history.start(op.chatId)({...op,started:now+i},record('ready'));
  const {rows,storage}=await history.read(()=>op.chatId);
  assert.equal(storage,'session');assert.equal(rows.length,128);assert.equal(rows[0].at,now+159);
  assert.equal(rows[127].at,now+32);
  const bad=createRecallHistory({account:()=>'qa',store:async()=>{throw Error('offline')}});
  bad.start(op.chatId)(op,record('VECTOR_TIMEOUT'));
  assert.equal((await bad.read(()=>op.chatId)).rows[0].degraded,true);
});

test('区分生成器步数、阶段让行和恢复时间，导出不接收动态标签',async()=>{
  const data={};const watch=observeRecallWork(data,new AbortController().signal);
  try{
    watch.mark('selection');
    function* sequence(){yield;yield;return 'done';}
    assert.equal(await scheduleRecallWork(sequence(),undefined,undefined,watch.yielded),'done');
    watch.yielded(12,'scheduler',performance.now(),2);
    watch.yielded(25,'stageTimer',performance.now(),1);
    data.recallWork.pauses.selection.methods.secret={text:'secret'};
    const view=projectionDiagnostic(data).recallWork;
    assert.equal(view.steps.selection.count,3);
    assert.equal(view.pauses.selection.methods.scheduler.before,2);
    assert.equal(view.pauses.selection.methods.stageTimer.peakMs,25);
    assert.ok(!JSON.stringify(view).includes('secret'));
  } finally {watch.end();}
});
