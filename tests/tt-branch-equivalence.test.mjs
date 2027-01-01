import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecallRanker, rankRecallDocuments } from '../src/v3/recall-ranking.js';
import { projectQianshiGraph } from '../src/v3/qianshi-domain.js';

const finish = steps => {
  let row;
  do { row = steps.next(); } while (!row.done);
  return row.value;
};

test('分支评分保留完整语料统计、词频、空文档和无效查询的处理', () => {
  const rank = createRecallRanker(true, true);
  const texts = ['', 'cat cat 狗', '苹果', 'ＡＢＣ 苹果 dog', '猫 猫 cat', '苹果 apple Apple 苹果', '★',
    '猫猫猫猫 ABC_１２', '𠀀苹果𠀀', '\ufa6c猫', '苹果２.5', null, 'ÀÉç œß'];
  const queries = [
    {key:'context', text:'苹果 苹果 dog', weight:.875},
    {key:'last', text:'cat cat Apple 猫', weight:1},
    {key:2, text:'ＡＢＣ', weight:.25},
    {key:'inactive', text:'猫', weight:0},
    {key:'empty', text:'', weight:1},
    {key:'mixed', text:'猫猫 𠀀苹 果𠀀 ABC_12 \ufa6c猫 àéç 2',weight:.125},
  ];
  for (const n of [0, 1, 11, 65, 511, 512, 2049, 4096, 4097]) {
    const documents = Array.from({length:n}, (_, i) => ({id:'d'+i, text:texts[i%texts.length]}));
    for (const list of [queries, queries.slice(-2), []]) {
      const options = { documents, queries:list };
      const expected = rankRecallDocuments(options);
      assert.deepEqual(finish(rank.steps(options,'text')), expected);
      for(const [ranker,field] of [[rank,'entity'],[rank,'text'],[createRecallRanker(true),'text']]){
        const columns = finish(ranker.branches(options, field));
        assert.ok(columns instanceof Map);
        for (const q of list) {
          const values = columns.get(String(q.key));
          for (const [i, row] of expected.entries()) assert.equal(values?.[i], row.branchScores[q.key]);
        }
      }
    }
  }
});

test('无千事记录仍计入覆盖，三条活动记录不能选一条，失效和孤立记录不污染结果', () => {
  const floors = [1,2,3,4].map(n=>({id:'f'+n, assistantSeq:n, recordStatus:'active'}));
  const active = (n, status) => ({id:'m'+n, floorId:'f'+n, recordStatus:'active', chronology:[],
    ...(status && {qianshiDelta:{status, events:[], relations:[]}})});
  const floorMemories = [active(1), active(2,'empty'), active(3,'empty'), active(3,'ready'), active(3),
    active(4,'ready'), {...active(4),recordStatus:'invalidated'}, active(5)];
  const input = {floors, floorMemories};
  const before = structuredClone(input);
  const {coverage,events,deletedEvents} = projectQianshiGraph(input);
  assert.deepEqual(input,before);
  assert.equal(coverage.eligibleFloors,3);
  assert.equal(coverage.readyFloors,1);
  assert.equal(coverage.emptyFloors,1);
  assert.equal(coverage.unavailableFloors,1);
  assert.equal(coverage.completeFloors,2);
  assert.equal(coverage.pendingFloors,1);
  assert.deepEqual(events,[]);
  assert.deepEqual(deletedEvents,[]);
});
