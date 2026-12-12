import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginActivity, createActivitySignal } from '../src/plugin-activity.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { createChatSession } from '../src/chat-session.js';

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
test('分支批进度沿session活动源更新同阶段数量并保持准备期呼吸', async () => {
  const pending = deferred(); let progress;
  const context = { characterId: 0, chatId: 'host', name2: '角色', characters: [{ avatar: 'card.png' }], userAvatar: 'me.png', chatMetadata: {}, chat: [] };
  const session = createChatSession({ contextProvider: () => context, identityCoordinator: { async prepare(_raw, _host, options) { progress = options.onProgress; await pending.promise; return 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; } } });
  const activity = createPluginActivity([session]), changes = []; activity.subscribe(value => changes.push(value));
  const result = session.prepare(); await tick(); assert.equal(typeof progress, 'function');
  progress({ phase: 'copyingBranch', completed: 64, total: 130 }); assert.equal(activity.getState().copy, '正在复制分支记忆：64/130 份资料');
  progress({ phase: 'copyingBranch', completed: 128, total: 130 }); assert.equal(activity.getState().copy, '正在复制分支记忆：128/130 份资料');
  progress({ phase: 'copyingVectors', completed: 1, total: 2 }); assert.equal(activity.getState().copy, '正在复制向量索引：1/2 份');
  assert.equal(activity.getState().busy, true); pending.resolve(); await result; await tick(); assert.equal(activity.getState().busy, false);
  assert.equal(changes.filter(value => value.phase === 'copyingBranch').length, 2); activity.dispose();
});

test('真实 API 结束后保存仍忙，重叠源全部settled后才熄灯', async () => {
  const response = deferred();
  const client = createCompactApiClient({ fetchImpl: () => response.promise });
  let saving = true;
  const save = createActivitySignal(() => ({ busy: saving, phase: saving ? 'committing' : null }));
  const activity = createPluginActivity([save, client]);
  const changes = []; activity.subscribe(value => changes.push(value));
  const request = client.generateTask({ config: { url: 'https://example.test', key: 'mock', model: 'mock' }, systemPrompt: 'JSON', taskMessages: [] });
  assert.equal(activity.getState().busy, true);
  response.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }) });
  await request;
  assert.equal(client.getActivityState().busy, false);
  assert.equal(activity.getState().busy, true);
  assert.equal(activity.getState().copy, '正在保存记忆');
  saving = false; save.notifyActivity();
  assert.equal(activity.getState().busy, false);
  activity.dispose();
});

test('身份准备真实Promise开始亮灯，失败后自然熄灯，新聊天空等待不假亮', async () => {
  const pending = deferred();
  const context = { characterId: 0, chatId: 'host', name2: '角色', characters: [{ avatar: 'card.png' }], userAvatar: 'me.png', chatMetadata: {}, chat: [] };
  const session = createChatSession({ contextProvider: () => context, identityCoordinator: { prepare: () => pending.promise } });
  const activity = createPluginActivity([session]);
  assert.equal(activity.getState().busy, false);
  const operation = session.prepare(); await tick();
  assert.equal(activity.getState().busy, true);
  pending.reject(new Error('mock identity failure'));
  await assert.rejects(operation, /mock identity failure/u); await tick();
  assert.equal(activity.getState().busy, false);
  activity.dispose();
});

test('回收站检查公布扫描进度，暂停时清除忙碌提示', () => {
  let gc = { busy: true, phase: 'trashGc', scanned: 32, deleted: 1 };
  const source = createActivitySignal(() => gc);
  const activity = createPluginActivity([source]), changes = [];
  activity.subscribe(value => changes.push(value));
  assert.equal(activity.getState().copy, '正在检查回收站 · 已查 32 项，清理 1 项');
  gc = { ...gc, scanned: 64, deleted: 2 }; source.notifyActivity();
  assert.deepEqual(activity.getState().trashGc, { scanned: 64, deleted: 2 });
  assert.match(activity.getState().copy, /已查 64 项，清理 2 项/u);
  source.notifyActivity();
  assert.equal(changes.length, 1);
  gc = { ...gc, busy: false }; source.notifyActivity();
  assert.deepEqual(activity.getState(), { busy: false, phase: null, copy: '' });
  gc = { ...gc, busy: true }; source.notifyActivity();
  assert.equal(activity.getState().phase, 'trashGc');
  assert.match(activity.getState().copy, /已查 64 项，清理 2 项/u);
  activity.dispose();
});

test('真实索引核对阶段显示单目标楼号，多目标只显示核对索引', () => {
  let value = { busy: true, phase: 'checkingIndexes', messageIndex: 18 };
  const source = createActivitySignal(() => value), activity = createPluginActivity([source]);
  assert.equal(activity.getState().copy, '正在核对第 18 楼的楼层索引');
  value = { busy: true, phase: 'checkingIndexes' }; source.notifyActivity();
  assert.equal(activity.getState().copy, '正在核对楼层索引'); activity.dispose();
});
