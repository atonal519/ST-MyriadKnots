import test from 'node:test';
import assert from 'node:assert/strict';
import { planExcludedFloorRecovery } from '../src/v3/excluded-floor-recovery.js';

const locator = index => ({ messageIndex: index, swipeId: 0, selectedSwipeIndex: 0 });
const floor = (id, index) => ({ id, assistantSeq: index + 1, hostLocator: locator(index), content: { canonicalContent: `old-${id}`, canonicalFingerprint: id, rawFingerprint: id } });
const candidate = (id, index, excluded = false) => ({ hostLocator: locator(index), canonicalContent: id, canonicalFingerprint: id, rawFingerprint: id,
  memoryExcluded: excluded, messageAnchor: { status: 'none' }, stabilityProof: { fingerprint: `user-${index}` } });
const source = { floors: [floor('L', 0), floor('A', 1), floor('B', 2), floor('R', 3)],
  checkpoint: { inputFingerprints: [{ floorId: 'A', memoryExcluded: true }, { floorId: 'B', memoryExcluded: true }] } };

test('两个相邻旧番外均编辑时只提供单楼人工选择，不按原号自动配对', () => {
  const plans = planExcludedFloorRecovery(source, [candidate('L', 0), candidate('new-A', 1, true), candidate('new-B', 2, true), candidate('R', 3)], new Set(['A', 'B']));
  assert.deepEqual(plans.map(plan => [plan.floorId, plan.automatic, plan.choices.map(choice => choice.messageIndex)]), [['A', false, [1, 2]], ['B', false, [1, 2]]]);
  assert.equal(plans[0].previousContent, 'old-A');
});

test('其他四个番外仍可靠对应时不参与已编辑番外的候选', () => {
  const plans = planExcludedFloorRecovery(source, [candidate('L', 0), candidate('new-A', 1, true), candidate('B', 2, true), candidate('R', 3)], new Set(['A', 'B']));
  assert.deepEqual(plans.map(plan => [plan.floorId, plan.automatic, plan.choices.length]), [['A', true, 1]]);
});

test('边界内普通新增消息或选中回复不同的新增消息均阻止自动修复', () => {
  const one = { ...source, floors: [source.floors[0], source.floors[1], source.floors[3]] };
  for (const extra of [candidate('ordinary', 2), { ...candidate('other-swipe', 2, true), hostLocator: { ...locator(2), swipeId: 1 } }]) {
    const plans = planExcludedFloorRecovery(one, [candidate('L', 0), candidate('new-A', 1, true), extra, candidate('R', 3)], new Set(['A']));
    assert.equal(plans[0].automatic, false);
    assert.deepEqual(plans[0].choices.map(item => item.messageIndex), [1]);
  }
});

test('nextUser见证冲突或缺少一侧边界时需要人工确认', () => {
  const one = { ...source, floors: [source.floors[0], source.floors[1], source.floors[3]], checkpoint: { inputFingerprints: [{ floorId: 'A', memoryExcluded: true, stabilityFingerprint: 'different-user' }] } };
  assert.equal(planExcludedFloorRecovery(one, [candidate('L', 0), candidate('new-A', 1, true), candidate('R', 3)], new Set(['A']))[0].automatic, false);
  const edge = { ...source, floors: source.floors.slice(1) };
  assert.equal(planExcludedFloorRecovery(edge, [candidate('new-A', 0, true), candidate('B', 1), candidate('R', 2)], new Set(['A']))[0].automatic, false);
});

test('普通楼、缺少旧排除见证、已占用消息及标记冲突不进入修复', () => {
  const current = [candidate('L', 0), candidate('new-A', 1, true), candidate('B', 2, true), candidate('R', 3)];
  assert.deepEqual(planExcludedFloorRecovery({ ...source, checkpoint: null }, current, new Set(['A'])), []);
  assert.deepEqual(planExcludedFloorRecovery(source, current, new Set()), []);
  assert.deepEqual(planExcludedFloorRecovery(source, current.map((item, index) => index === 1 ? { ...item, memoryExcluded: false } : item), new Set(['A'])), []);
  assert.deepEqual(planExcludedFloorRecovery(source, current.map((item, index) => index === 1 ? { ...item, messageAnchor: { status: 'valid', anchor: { floorId: 'B' } } } : item), new Set(['A'])), []);
});
