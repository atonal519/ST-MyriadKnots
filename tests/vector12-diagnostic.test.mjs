import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTtTiming} from '../src/tt-timing.js';
import {describeTiming} from '../src/tt-first-send.js';
test('保留首发、正常发送、翻页和重新生成，按类型覆盖，切档释放',t=>{
  const timing=createTtTiming(); t.after(()=>timing.cancel());timing.begin().target='secret';
  function send(type,i){
    const end=timing.intercept(type,timing.generationStart());
    if(type==='normal')timing.query()({status:'ready',indexMemoryHit:i>1,timings:{scoringMs:30,scoringYieldMs:7,private:55},candidateCount:12,request:{text:'secret'}});
    end.attempt({selectorMs:i,recallWork:{stages:{characters:2,candidates:3}}},1);
    end('ready');
  }
  send('normal',1);send('swipe',2);send('normal',3);send('regenerate',4);
  const open=timing.snapshot(true).open, summary=describeTiming(open);
  assert.equal(open.firstSend.attempts[0].selectorMs,1);
  assert.equal(open.send.attempts[0].selectorMs,4);
  assert.match(summary.最近正常发送召回,/选材总计 3ms/);
  assert.match(summary.最近正常发送向量查询,/评分 30ms.*让行等待 7ms.*复用内存索引.*12 条/);
  assert.match(summary.最近翻页召回,/选材总计 2ms/);assert.equal(summary.最近一次类型,'重新生成');
  assert.doesNotMatch(JSON.stringify(open),/secret|private/);
  for(let i=5;i<55;i++)send(['normal','swipe','continue','regenerate'][i%4],i);
  const next=timing.snapshot().open;assert.equal(Object.keys(next.previousByType).length,3);
  assert.equal(next.previousByType.normal.attempts[0].selectorMs,52);
  timing.change('next');timing.begin().target='next';assert.equal(timing.snapshot().open.previousByType,undefined);
});

test('等页达到上限后核验的连续页只计入对应加载，向量成功与否另看实际候选', () => {
  const firstSend = {vectorAtIntercept:{}, queries:[{loadId:1,candidateCount:12}]};
  const send = {queries:[{loadId:2,candidateCount:0}]};
  const timeline = {events:[
    {loadId:1,action:'pageRead',pagesRead:204,pages:204,stop:'budget',budgetReady:6},
    {loadId:1,action:'localChecked',hits:1020,missing:0},
    {loadId:2,action:'pageRead',pagesRead:105,pages:204,stop:'budget',budgetReady:0},
    {loadId:2,action:'localChecked',hits:525,missing:495},
  ]};
  const report = describeTiming({vectorState:{},sendCount:2,firstSend,send,timeline});
  assert.match(report.向量分片,/1020\/1020.*已读 204\/204 页.*等待达到上限.*已就绪的 6 页/);
  assert.match(report.最近一次向量分片,/525\/1020.*495.*等待达到上限/);
  assert.doesNotMatch(report.最近一次向量分片,/已就绪/);
});
