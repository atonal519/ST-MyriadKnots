import test from 'node:test';
import assert from 'node:assert/strict';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { clockPass } from '../src/tt-daily.js';
import { createRecallRanker, rankRecallDocuments } from '../src/v3/recall-ranking.js';

test('TT 05 分词超限回退且不共用词频、分值和匹配次数', t => {
  assert.equal(createRecallRanker(), rankRecallDocuments);
  mockWindowsTt(t);
  const rank = createRecallRanker();
  const queries = [{ text: '雨夜 ABC', weight: 1 }, { text: '雨夜', weight: 2 }];
  const first = ['雨夜雨夜', 'ＡＢＣ', '', '雨夜雨夜', null, '𠀀雨夜'];
  for (const texts of [first, ['雨夜雨夜'], Array.from({length: 1100}, (_, i) => '雨夜' + i),
    Array.from({length: 16}, (_, i) => '雨夜'.repeat(2000) + i), ['雨夜'.repeat(4200)], first]) {
    const options = { documents: texts.map(text => ({ text })), queries };
    assert.deepEqual(rank(options), rankRecallDocuments(options));
    assert.deepEqual(rank(options, 'entity'), rankRecallDocuments(options));
  }
});

test('TT 04 仅上一轮相同绑定和正文复用，显式刷新、切作用域及超限均重算',()=>{
  let calls=0,prior;
  function run(key,inputs,force=false){
    const pass=clockPass(prior,key,force);
    const result=pass.parse('floor',inputs,()=>String(++calls));
    prior=pass.current;
    return result;
  }
  const inputs=[1,0,0,'选中正文'];
  assert.equal(run('a',inputs),'1');
  assert.equal(run('a',[...inputs]),'1');
  assert.equal(run('a',inputs,true),'2');
  assert.equal(run('b',inputs),'3');
  for(let i=0;i<inputs.length;i++){
    const changed=inputs.slice();changed[i]='新值';
    const before=calls;run('b',changed);run('b',inputs);assert.equal(calls,before+2);
  }
  run('b',['x'.repeat(4200000)]);
  assert.equal(prior.rows.size,0);
  const many=clockPass(null,'rows',false);
  for(let i=0;i<8200;i++) many.parse(i,[i,0,0,'短文'],()=>'');
  assert.equal(many.current.rows.size,8192);
  assert.equal(many.current.rows.has(8192),false);
  const next=clockPass(many.current,'rows',false);
  assert.equal(next.parse(0,[0,0,0,'短文'],()=>assert.fail('空时间也应复用')),'');
  assert.equal(next.current.rows.size,1);
});
