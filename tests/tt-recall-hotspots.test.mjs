import test from 'node:test';
import assert from 'node:assert/strict';
import { hotspotCase } from './tt-recall-hotspots-fixture.js';
import { appendRecallBackground, backgroundSteps, buildRecallBackgroundCandidates, backgroundCandidateSteps } from '../src/v3/recall-background.js';
import { historySelectionContext, scheduledHistorySelection, recallPlaceFacts, estimateRecallTokens } from '../src/v3/recall-selector.js';
import { scheduleRecallWork } from '../src/v3/recall-work.js';
import { cleanRecallLiteral, recallLower } from '../src/v3/recall-text.js';
import { tokenizeRecallText } from '../src/v3/recall-ranking.js';

test('perf42 分词与 Unicode 规则逐词同序，包括孤字、数字、兼容字与扩展区', () => {
  const check = text => {
    const normalized = text.normalize('NFKC').toLocaleLowerCase('zh-CN');
    const expected = [];
    for (const run of normalized.match(/[\p{Script=Han}]+/gu) ?? []) {
      const chars = [...run];
      if (chars.length === 1) expected.push(run);
      for (let i = 1; i < chars.length; i++) expected.push(chars[i - 1] + chars[i]);
    }
    expected.push(...normalized.match(/[\p{Script=Latin}\p{N}_]+/gu) ?? []);
    assert.deepEqual(tokenizeRecallText(text), expected);
  };
  for (const text of ['A借书证＿3，aBC_007。钥匙', '𠀀甲𠀁ＢΣ', 'a\ud801阿\udc02', '〇一々〡', '⒈Ä０½Ⅴ', 'Å\u0302\u0301']) check(text);
  for (const [from,to] of [[0,127],[0x2000,0x206f],[0x3000,0x301f],[0x3400,0x4dbf],[0x4e00,0x9fff]]) {
    for (let i=from;i<=to;i+=128) {
      check(Array.from({length:Math.min(128,to-i+1)},(_,j)=>String.fromCharCode(i+j)).join(''));
    }
  }
});

test('perf41 中英混排、特殊大小写及标签清理逐字沿用旧结果', () => {
  const legacy = (value, max) => String(value ?? '').replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  for (const value of ['归还钥匙 TTQA_F354【正文】ＡＢ！', 'ΟΣ ΣΣ İẞ', 'A𠀀\ud800ΣB', '中\u0000\t<b>\n\u007f文',
    ' <x\n>ＡＢＣ</x> \u00a0尾部<', '①  <a <b>  \ufeff甲乙', '  \n\r', 'A'.repeat(4001) + '结尾']) {
    for (const text of [value, value.normalize('NFKC')]) {
      assert.equal(recallLower(text), text.toLocaleLowerCase('zh-CN'));
      for (const max of [0, 2, 7, 4000, 12000]) assert.equal(cleanRecallLiteral(text, max), legacy(text, max));
    }
  }
  for (let start = 0; start < 65536; start += 256) {
    const text = String.fromCharCode(...Array.from({ length: 256 }, (_, i) => start + i));
    assert.ok(recallLower(text) === text.toLocaleLowerCase('zh-CN'));
    assert.ok(cleanRecallLiteral(text) === legacy(text, 4000));
  }
});

function mock(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}
const fixture = (n = 144) => hotspotCase(['测试档登记。借阅者核实了当时的签名。'], n, true);

test('perf44 相邻行动主体与对象互换时，名称顺序变化，去重键保持一致', () => {
  const {source, queryContext} = fixture(76);
  const action = source.floorMemories[1].actions[0];
  [action.actorEntityId, action.targetEntityIds[0]] = [action.targetEntityIds[0], action.actorEntityId];
  const [a,b,c] = historySelectionContext(source, queryContext).facts.filter(f => f.kind === 'action');
  assert.equal(a._entityText, '月湾档案员 阿月 访客 客人');
  assert.equal(b._entityText, '访客 客人 月湾档案员 阿月');
  assert.equal(c._entityText, a._entityText);
  assert.equal(b._subjectKey, a._subjectKey);
});

test('perf44 选材让行时更正别名，下批同名单重新读取', async t => {
  mock(t, '__TAURITAVERN__', { api: { extension: { store: {} } } });
  let now = 0, seen = false;
  mock(t, 'performance', { now: () => now += 8 });
  mock(t, 'scheduler', { async yield() {} });
  const {source, queryContext} = fixture(76);
  const person = source.entities[0];
  const {displayName} = person;
  Object.defineProperty(person, 'displayName', { get() { seen = true; return displayName; } });
  const result = await scheduledHistorySelection(source, queryContext, undefined, undefined, () => {
    if (seen) person.aliases = ['新别名'];
  });
  const actions = result.facts.filter(f => f.kind === 'action');
  assert.match(actions[31]._entityText, /阿月/);
  assert.match(actions[32]._entityText, /新别名/);
});

test('perf44 摘要仍剔除纯标签和空白，保留汉字、数字、英文与扩展字开头项', () => {
  const {source, queryContext} = fixture(76);
  ['甲<b>乙</b>', '2  三', 'A', '𠀀', '<b> </b>', '　\n'].forEach((s,i) => {
    source.floorMemories[70+i].summary = s;
  });
  const recent = historySelectionContext(source, queryContext).recentSummaries;
  assert.deepEqual(recent.map(row => row._summary), ['甲 乙', '2 三', 'A', '𠀀']);
});

test('perf43 近期四条按原顺序取非空项，跳过已覆盖楼、连续空白和未稳定项', () => {
  const {source,queryContext}=fixture();
  source.coverage.stableThroughAssistantSeq=142;
  source.bodyMatch={recentBodyFloorIds:['floor-142']};
  for (const row of source.floorMemories) {
    if (row.assistantSeq>74 && row.assistantSeq<142) row.summary='　\n ';
    if (row.assistantSeq===73) row.assistantSeq=74;
  }
  source.floorMemories.reverse();
  const result=historySelectionContext(source,queryContext);
  assert.deepEqual(result.recentSummaries.map(row=>row.floorId),['floor-71','floor-72','floor-73','floor-74']);
  assert.ok(result.summaries.some(row=>row.floorId==='floor-70'));
});
const selected = facts => facts.flatMap(row => row._placeMembers ?? [row]).filter(row => row.placeEntityId === 'room'
  && (row.kind === 'manualPlace' || row.kind === 'placeFoundation'));

test('提交前地点与完整选材一致，跟随当轮修订和删除，不再访问无关摘要和事件', async t => {
  mock(t, '__TAURITAVERN__', { api: { extension: { store: {} } } });
  const { source, queryContext } = fixture();
  const check = async () => {
    const all = historySelectionContext(source, queryContext);
    const places = selected(await recallPlaceFacts(source, queryContext));
    assert.deepEqual(places, selected(all.facts));
    return places;
  };
  assert.equal((await check()).length, 2);
  source.placeWorkspace.placesByEntityId.room.description = '人工修订的木门';
  assert.match(JSON.stringify(await check()), /人工修订的木门/);
  const memory = source.floorMemories[50];
  for (const key of ['summary', 'events']) Object.defineProperty(memory, key, { get() { throw Error('unrelated history'); } });
  assert.match(JSON.stringify(await recallPlaceFacts(source, queryContext)), /人工修订的木门/);
  delete source.placeWorkspace.placesByEntityId.room;
  assert.deepEqual(selected(await recallPlaceFacts(source, queryContext)), []);
});

test('跨线背景保持前景与原序，分片和同步处理相同，并保留人工整段和预算限制', async () => {
  const input = fixture(240);
  input.source.floorMemories.reverse();
  input.selectedBackgroundCandidates = buildRecallBackgroundCandidates(input);
  const before = structuredClone(input);
  const direct = appendRecallBackground(input);
  assert.ok(direct.stages.backgroundItemCount > 0);
  assert.deepEqual(await scheduleRecallWork(backgroundSteps(input)), direct);
  assert.deepEqual(input, before);
  assert.equal(estimateRecallTokens(direct.injectionText), direct.limits.estimatedTokenCount);
  assert.ok(direct.limits.estimatedTokenCount <= direct.limits.estimatedTokenBudget);
  const excluded = new Set(input.excludedHistoryCandidates.map(x => x.floorId));
  for (const row of direct.floors) {
    assert.ok(!excluded.has(row.floorId));
    const memory = input.source.floorMemories.find(m => m.floorId === row.floorId);
    if (memory.summarySource === 'user') assert.ok(row.items.some(item => item.text.includes(memory.summary)));
  }
  const capped = appendRecallBackground({ ...input, selection: { ...input.selection, limits: { maxFloors: 3, maxItems: 3 } } });
  assert.ok(capped.floors.length <= 3 && capped.stages.backgroundItemCount <= 3);
});

test('跨线分组和地点复核仍响应手停', async t => {
  const input = fixture(240);
  let now = 0, controller;
  mock(t, '__TAURITAVERN__', { api: { extension: { store: {} } } });
  mock(t, 'performance', { now: () => now += 8 });
  mock(t, 'scheduler', { async yield() { controller.abort(); } });
  controller = new AbortController();
  await assert.rejects(scheduleRecallWork(backgroundCandidateSteps(input), controller.signal), { name: 'AbortError' });
  controller = new AbortController();
  await assert.rejects(recallPlaceFacts(input.source, input.queryContext, controller.signal), { name: 'AbortError' });
});
