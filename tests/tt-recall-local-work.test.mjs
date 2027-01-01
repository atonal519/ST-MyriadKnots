import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSource, queryContext } from './tt-recall-work-fixture.js';
import { deriveCseTimeline } from '../src/v3/cse-engine.js';
import { selectRecall, buildRecallAnnualCandidatePool, buildRecallDeadlineCandidates, historySelectionContext } from '../src/v3/recall-selector.js';
import { selectRecallWithLlm } from '../src/v3/recall-llm-selector.js';

function input() {
  const source = makeSource(24);
  const subjectEntityId = source.entities[0].entityId;
  source.timeProjection = { corrections: {}, reminders: [
    { itemId: 'a', type: 'annual', subjectEntityId, text: '月湾档案员的生日', distance: 20 },
    { itemId: 'b', type: 'deadline', subjectEntityId, text: '归还馆藏钥匙', distance: 3 },
    { itemId: 'c', type: 'deadline', subjectEntityId, text: '访客登记', distance: -2, reviewOverdue: true },
  ] };
  return { source, queryContext: { ...queryContext }, contextSize: 32000,
    selectedHistoryCandidates: [], selectedCseCandidates: [], timeScores: {} };
}

test('同一次选择共享文本分，分别核算年度、期限、逾期和实际预算', () => {
  const args = input();
  const historyContext = historySelectionContext(args.source, args.queryContext);
  const annual = buildRecallAnnualCandidatePool({ ...args, historyContext });
  assert.equal(annual.length, 1);
  const first = args.timeScores.scores;
  assert.equal(first.length, 3);
  const planned = selectRecall({ ...args, selectedAnnualReminderIds: [] });
  assert.ok(planned.floors.some(f => f.items.some(i => i.recallSection === 'recent')));
  const budget = { characterLimit: 500, tokenLimit: 500 };
  const deadlines = buildRecallDeadlineCandidates({ ...args, historyContext, budget, planned });
  assert.equal(deadlines.deadlineCandidates[0].itemId, 'b');
  assert.equal(deadlines.overdueCandidates[0].itemId, 'c');
  for (const limit of [250, 8000]) {
    const opts = { ...args, recallTokenLimit: limit, selectedAnnualReminderIds: ['a'], excludedDeadlineIds: ['b'], selectedOverdueReminderIds: [] };
    const result = selectRecall(opts);
    assert.deepEqual(result, selectRecall({ ...opts, timeScores: undefined }));
    assert.ok(result.timeDependencies.reminders.every(r => r.itemId === 'a'));
    assert.equal(args.timeScores.scores, first);
  }
});

test('同轮重读期限、来源签名和正文，按旧分数排序不得复用旧材料', () => {
  const args = input(), rows = args.source.timeProjection.reminders;
  rows[1].rankText = rows[1].text;
  selectRecall(args);
  const scores = args.timeScores.scores;
  Object.assign(rows[1], { distance: 0, text: '今天归还馆藏钥匙', sourceSignature: 'new', alwaysRemind: true });
  const current = selectRecall(args);
  assert.equal(args.timeScores.scores, scores);
  assert.deepEqual(current, selectRecall({ ...args, timeScores: undefined }));
  assert.equal(current.timeDependencies.reminders.find(r => r.itemId === 'b').sourceSignature, 'new');
  assert.match(current.injectionText, /今天归还馆藏钥匙/);
  const replay = { ...args, source: { ...args.source, timeProjection: { corrections: {}, reminders: [] } } };
  assert.deepEqual(selectRecall(replay).timeDependencies.reminders, []);
});

test('同数换序、改名、改文本和改查询均重算，空提醒不能继承先前的材料', () => {
  const args = input(), rows = args.source.timeProjection.reminders;
  selectRecall(args);
  for (const edit of [
    () => rows.reverse(),
    () => { args.source.entities[0].displayName = '新馆长'; },
    () => { rows[1].text = '明天领取借书证'; },
    () => { args.queryContext.latestUserText = '借书证'; },
    () => { args.queryContext.previousUserText = ''; },
    () => { rows.pop(); },
  ]) {
    const scores = args.timeScores.scores;
    edit();
    assert.deepEqual(selectRecall(args), selectRecall({ ...args, timeScores: undefined }));
    assert.notEqual(args.timeScores.scores, scores);
  }
  rows.length = 0;
  assert.deepEqual(selectRecall(args).timeDependencies.reminders, []);
});

test('模型往返期间同一提醒的文字变化不会被之前的文本分遮蔽', async () => {
  const { source, queryContext } = input();
  let calls = 0;
  const result = await selectRecallWithLlm({ source, queryContext, contextSize: 32000, async generateUtilityTask() {
    calls++;
    source.timeProjection.reminders[1].text = '月湾档案员重新登记馆藏钥匙';
    return { jsonData: { history_exclude_keys: [], state_exclude_keys: [], annual_retain_keys: [],
      overdue_retain_keys: [], deadline_exclude_keys: [] } };
  } });
  assert.equal(calls, 1);
  assert.equal(result.timeDependencies.reminders.find(r => r.itemId === 'b').text, '月湾档案员重新登记馆藏钥匙');
});

test('仅提取人物变更仍保留顺序、人工来源和冻结语义，完整时间线照常提供末态', () => {
  const person = { subjectEntityId: 'person', core: [{ text: '初始' }], adaptive: [], situational: [] };
  const deltas = [{ id: 'old', floorId: 'f1', subjectSnapshots: [person] },
    { id: 'current', floorId: 'f2', subjectSnapshots: [person],
      fixedChanges: [{ subjectEntityId: 'person', items: [{ action: 'add', after: { origin: 'manual' } }] }] }];
  const lean = deriveCseTimeline(deltas, { changesOnly: true });
  const full = deriveCseTimeline(deltas);
  assert.deepEqual(lean, full.map(({ deltaId, floorId, changes }) => ({ deltaId, floorId, changes })));
  assert.ok(Object.isFrozen(lean) && Object.isFrozen(lean[1].changes[0].items[0]));
  assert.ok(Object.isFrozen(full[0].endStateSubjects[0].core));
  assert.notEqual(full[0].endStateSubjects[0].core, person.core);
});
