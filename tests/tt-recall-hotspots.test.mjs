import test from 'node:test';
import assert from 'node:assert/strict';
import { hotspotCase } from './tt-recall-hotspots-fixture.js';
import { appendRecallBackground, backgroundSteps, buildRecallBackgroundCandidates, backgroundCandidateSteps } from '../src/v3/recall-background.js';
import { historySelectionContext, recallPlaceFacts, estimateRecallTokens } from '../src/v3/recall-selector.js';
import { scheduleRecallWork } from '../src/v3/recall-work.js';

function mock(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}
const fixture = (n = 144) => hotspotCase(['测试档登记。借阅者核实了当时的签名。'], n, true);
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
