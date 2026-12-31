import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecallHistory, recallHistoryRow } from '../src/v3/recall-history.js';
import { historyText } from '../src/ui/recall-history-panel.js';
import { observeRecallWork, projectionDiagnostic } from '../src/v3/recall-time-check.js';
import { scheduleRecallWork } from '../src/v3/recall-work.js';

const now = 1798516368395;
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
  const display=historyText({rows:[first,reused,rescued],limit:32});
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

test('迟到结果归属原账号和聊天，刷新后清空，诊断不含正文、请求或账号标识', () => {
  let handle = 'private-user';
  const account = () => handle;
  const history = createRecallHistory({ account });
  const finish = history.start(op.chatId);
  handle = 'new-user';
  finish(op, record('VECTOR_TIMEOUT'));
  finish(op, record('ready'));
  assert.equal(history.read(op.chatId).rows.length, 0);
  handle = 'private-user';
  assert.equal(history.read('other-chat').rows.length, 0);
  const saved = history.read(op.chatId);
  assert.equal(saved.rows.length, 1);
  assert.equal(saved.rows[0].degraded, true);
  assert.doesNotMatch(JSON.stringify(saved), /secret-content|TT-QA|private-user|requestAttempts|model/);
  assert.equal(createRecallHistory({ account }).read(op.chatId).rows.length, 0);
  handle = '';
  assert.equal(history.start(op.chatId), null);
  assert.equal(history.read(op.chatId), null);
});

test('本页各聊天共享最近 32 条，按完成顺序淘汰，仅读取当前聊天', () => {
  const history = createRecallHistory({ account: () => 'qa' });
  history.start('other')({ ...op, chatId: 'other' }, record('ready'));
  for (let i = 0; i < 32; i++) {
    history.start(op.chatId)({ ...op, started: now + i }, record('ready'));
  }
  assert.equal(history.read('other').rows.length, 0);
  const { rows, limit } = history.read(op.chatId);
  assert.equal(limit, 32);
  assert.equal(rows.length, 32);
  assert.equal(rows[0].at, now + 31);
  assert.equal(rows.at(-1).at, now);
  assert.match(historyText({ rows, limit }), /本页所有聊天合计保留最近 32 条，刷新后清空/);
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
