import test from 'node:test';
import { coveragePass } from '../src/tt-daily.js';
import assert from 'node:assert/strict';
import { inferCanonicalCurrentTime } from '../src/v3/extractor.js';
import { scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { matchFloorCandidates } from '../src/v3/floor-binding.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';

test('开档时间判定保留相对时间、开头日期、场景和状态栏优先级', () => {
  const infer = inferCanonicalCurrentTime;
  assert.equal(infer('普通正文，清晨 09:10 进城'), null);
  assert.equal(infer('【杭州】翌日，她回来了').text, '翌日');
  assert.equal(infer('片刻后，门开了', { allowOpeningFallback: false }), null);
  for (const date of ['五月初三', '2026-01-01 09:10', '2026.1.2', '2026/1/2']) {
    assert.deepEqual(infer(date), { text: date, kind: 'explicit' });
  }
  assert.equal(infer('<content>2026-12-23 10:20</content>'), null);
  assert.equal(infer('<content>场景 2026-12-23 10:20</content>').text, '2026-12-23 10:20');
  assert.equal(infer('2026-01-01 09:10\n<content>当前时间：2026-02-02 17:00</content>').text, '2026-02-02 17:00');
  assert.equal(infer('2026-01-01\n<status><time>12:30</time><time>13:30</time></status>').kind, 'ambiguous');
});

test('TT 已标记楼仍核验改写、重复标记及未标记正文', async t => {
  mockWindowsTt(t);
  const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const marker = floorId => ({ qianqianjie_floor: { schemaVersion: 1, chatId, floorId } });
  const chat = ['一', '二'].map((mes, i) => ({
    mes, is_user: false, extra: marker('bbbbbbbb-bbbb-4bbb-8bbb-00000000000' + i),
  }));
  const scan = () => scanAssistantCandidates(chat, { chatId });
  const floors = (await scan()).map(candidate => ({
    id: candidate.messageAnchor.anchor.floorId,
    hostLocator: candidate.hostLocator, content: candidate,
  }));
  const bind = async () => matchFloorCandidates(floors, await scan());
  assert.equal((await bind()).matches.length, 2);
  chat[0].mes = '改';
  const changed = (await bind()).floorMatches.get(0);
  assert.equal(changed.kind, 'marker');
  assert.equal(changed.rawFingerprintMatches, false);
  assert.equal(changed.canonicalFingerprintMatches, false);
  chat[0].extra = chat[1].extra;
  assert.equal((await bind()).issue.code, 'duplicateMarker');
  chat[0].extra = {};
  assert.deepEqual((await bind()).unmatchedFloorIndexes, [0]);
  chat[0].mes = '一';
  assert.equal((await bind()).floorMatches.get(0).kind, 'locatorCanonical');
});

test('TT 正文核验期间用户时间变化或撤回时，只接受当前锚点', async t => {
  mockWindowsTt(t);
  const chat = [{ is_user: false, mes: '会变更的正文' }, { is_user: true, send_date: '原时间' }];
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let change;
  t.mock.method(crypto.subtle, 'digest', (name, data) => {
    if (new TextDecoder().decode(data) === chat[0].mes && change) queueMicrotask(change);
    return digest(name, data);
  });
  change = () => { chat[1].send_date = '已更正'; };
  const [changed] = await scanAssistantCandidates(chat);
  change = null;
  assert.ok(changed.stabilityProof);
  assert.deepEqual(changed, (await scanAssistantCandidates(chat))[0]);
  change = () => { chat.length = 1; };
  assert.equal((await scanAssistantCandidates(chat))[0].stabilityProof, null);
});

test('TT 同一记忆根只复用逐字相同的计算，切换、改写和改清洗规则逐项复核', async t => {
  mockWindowsTt(t);
  const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const coverageRoot = { chatId };
  const ai = { is_user: false, mes: '正文', swipe_id: 0, swipes: ['<content>原文</content>', '<content>原文</content>'] };
  const user = { is_user: true, is_system: false, send_date: '原时间' };
  const chat = [ai, user];
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  const calls = [];
  t.mock.method(crypto.subtle, 'digest', (name, data) => {
    calls.push(new TextDecoder().decode(data));
    return digest(name, data);
  });
  const check = async (options = {}, expectHit = false) => {
    const reference = await scanAssistantCandidates(chat, { chatId, captureRawContent: true, ...options });
    calls.length = 0;
    const actual = await scanAssistantCandidates(chat, { chatId, coverageRoot, captureRawContent: true, ...options });
    assert.deepEqual(actual, reference);
    assert.equal(calls.includes(ai.swipes[ai.swipe_id]), !expectHit);
    return actual[0];
  };
  await check();
  ai.swipe_id = 1;
  user.send_date = '新时间';
  assert.equal((await check({}, true)).hostLocator.selectedSwipeIndex, 1);
  assert.ok(calls.includes('["sendDate","新时间"]'));
  ai.extra = { qianqianjie_floor: { schemaVersion: 1, chatId, floorId: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001' } };
  assert.equal((await check({}, true)).messageAnchor.status, 'valid');
  ai.swipes[1] = '<content>改写</content>';
  await check();
  chat.pop();
  assert.equal((await check({}, true)).stabilityProof, null);
  await check({ sanitizerOptions: { keepTags: 'text' } });
  await check({ sanitizerOptions: { keepTags: 'text' } }, true);
  const other = await scanAssistantCandidates(chat, { chatId, coverageRoot: { chatId }, sanitizerOptions: { keepTags: 'text' } });
  assert.ok(other.length && calls.includes(ai.swipes[1]));
});

test('TT 覆盖计算限制每次保留行数和正文总量，迟到结果不能覆盖更新的一轮', () => {
  const chatId = 'chat-a', root = { chatId };
  const a = coveragePass(root, chatId, {}), b = coveragePass(root, chatId, {});
  const big = '大'.repeat(4 * 1024 * 1024 + 1);
  a.save(0, big, big, 'x', 'x');
  for (let i = 1; i <= 8193; i++) a.save(i, '字', '字', 'a', 'a');
  a.finish();
  b.save(1, '字', '字', 'b', 'b');
  b.finish();
  const next = coveragePass(root, chatId, {});
  assert.equal(next.get(0, big), null);
  assert.equal(next.get(1, '字').rawFingerprint, 'a');
  assert.equal(next.get(8192, '字').rawFingerprint, 'a');
  assert.equal(next.get(8193, '字'), null);
  assert.equal(coveragePass(root, 'chat-b', {}), null);
  assert.equal(coveragePass(root, chatId, { extraTags: 'header' }).get(1, '字'), null);
});