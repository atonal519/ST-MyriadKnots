import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { createChatIdentityCoordinator } from '../src/chat-identity.js';
import { createCheckpointWorker } from '../src/tt-checkpoint.js';
import { inheritChat, isSoloChat, selectChat, selectedChats, selectedCollection } from '../src/solo-target.js';

for (const platform of ['Win32', 'Android']) test(platform + ' 本机多代继承、隔离、替换和关闭', t => {
  const globals = mockWindowsTt(t);
  globals.navigator.platform = platform;
  const [a, b, c, d] = Array.from({ length: 4 }, () => randomUUID());
  assert.equal(inheritChat(a, b), false);
  assert.ok(selectChat(a));
  assert.ok(inheritChat(a, b));
  assert.ok(inheritChat(b, c));
  assert.ok(selectedCollection('chat-' + c));
  assert.ok(!inheritChat(d, randomUUID()));
  assert.deepEqual(selectedChats(), [a, b, c]);
  globals.navigator.platform = platform === 'Win32' ? 'Android' : 'Win32';
  assert.deepEqual(selectedChats(), []);
  globals.navigator.platform = platform;
  assert.ok(selectChat(d));
  assert.deepEqual(selectedChats(), [d]);
  assert.ok(selectChat(a));
  assert.deepEqual(selectedChats(), [a]);
  assert.ok(selectChat(null));
  assert.ok(!isSoloChat(a));
});

const source = randomUUID();
const owner = { hostChatId: 'old', characterLocator: 'avatar.png', personaLocator: 'user.png', chatId: source };
const host = { hostChatId: 'new', characterAvatar: owner.characterLocator, personaAvatar: owner.personaLocator, chatId: source };
const snapshot = () => ({ chat: [{ extra: {} }], header: { chat_metadata: {
  main_chat: 'old', integrity: randomUUID(), qianqianjie: { schemaVersion: 2, chatId: source, file: { ...owner } },
} } });
const client = () => {
  const records = new Map();
  return {
    async get(_, key) { if (!records.has(key)) throw Object.assign(new Error(), { status: 404 }); return records.get(key); },
    async put(_, key, data, revision) { records.set(key, { data, revision: revision + 1 }); return records.get(key); },
  };
};
test('提前进入同一检查点只复制一次，另一聊天独立打开，已同步分支按归属继承', { timeout: 3000 }, async t => {
  mockWindowsTt(t);
  selectChat(source);
  const initial = snapshot(), saved = structuredClone(initial);
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let copied = 0, projected = 0;
  const coordinator = createChatIdentityCoordinator({
    client: client(), listHostChats: async () => ['old', 'new'], readTargetFile: async () => saved,
    branchHooks: { inherit: inheritChat, needsParent: id => !isSoloChat(id), project: () => projected++ },
    async initializeBranch({ targetChatId, checkCheckpoint }) {
      started.resolve();
      copied++;
      await gate.promise;
      checkCheckpoint(saved);
      const metadata = saved.header.chat_metadata;
      metadata.integrity = randomUUID();
      metadata.qianqianjie.chatId = targetChatId;
      metadata.qianqianjie.file.hostChatId = 'new';
      return { status: 'inherited', persistedIdentity: targetChatId };
    },
  });
  const job = coordinator.prepareCheckpoint({ host, taskInputs: { initialTargetFile: initial },
    checkCheckpoint: file => assert.equal(file.header.chat_metadata.integrity, initial.header.chat_metadata.integrity) });
  await started.promise;
  const entering = coordinator.prepare({ chatMetadata: structuredClone(initial.header.chat_metadata) }, host);
  assert.equal(await coordinator.prepare({ chatMetadata: initial.header.chat_metadata }, { ...host, hostChatId: 'old' }), source);
  gate.resolve();
  const child = await job;
  assert.equal(await entering, child);
  assert.equal(copied, 1);
  assert.equal(projected, 1);
  assert.ok(isSoloChat(child));
  selectChat(null);
  selectChat(source);
  assert.ok(!isSoloChat(child));
  assert.equal(await coordinator.prepare({ chatMetadata: saved.header.chat_metadata }, { ...host, chatId: child }), child);
  assert.ok(isSoloChat(child));
});

test('菜单、取消、同名检查点被替换、身份不符、重复绑定和卸载', async t => {
  const events = new Map(), file = snapshot();
  const raw = { chat: [{}], chatMetadata: structuredClone(file.header.chat_metadata), characterId: 0, characterAvatar: host.characterAvatar,
    userAvatar: host.personaAvatar, chatId: 'old', name2: 'test' };
  let observer, count = 0, reads = 0, notice = Promise.withResolvers();
  const row = { getAttribute: () => 'new' };
  const worker = createCheckpointWorker({
    context: () => raw, session: { identity: () => owner }, blocked: () => false, enabled: () => true,
    documentRef: { addEventListener(type, callback) { assert.ok(!events.has(type)); events.set(type, callback); },
      removeEventListener(type) { events.delete(type); }, querySelector: () => row },
    Observer: class { constructor(fn) { observer = fn; } disconnect() { observer = null; }
      observe(node, options) { assert.equal(node, row); assert.deepEqual(options.attributeFilter, ['bookmark_link']); } },
    readFile: async () => { reads++; return file; }, notify: value => notice.resolve(value),
    coordinator: { async prepareCheckpoint({ checkCheckpoint }) {
      count++;
      checkCheckpoint(file);
      checkCheckpoint(snapshot());
      assert.fail('同名覆盖时不可继续');
    } },
  });
  t.after(() => worker.dispose());
  worker.bind(); worker.bind();
  const click = () => events.get('click')({ target: { closest: () => ({ id: 'option_new_bookmark', classList: { contains: () => false } }) } });
  click();
  assert.equal(reads, 0);
  click();
  raw.chat[0].extra = { bookmark_link: 'new' };
  observer();
  assert.match(await notice.promise, /重新核对/);
  assert.equal(count, 1);
  assert.equal(observer, null);
  notice = Promise.withResolvers();
  file.header.chat_metadata.qianqianjie.chatId = randomUUID();
  click(); observer();
  assert.match(await notice.promise, /重新核对/);
  assert.equal(count, 1);
  assert.equal(reads, 2);
  click();
  worker.dispose();
  assert.equal(observer, null);
  assert.equal(events.size, 0);
});
