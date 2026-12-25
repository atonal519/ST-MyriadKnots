import test from 'node:test';
import { messageFloorAnchorCandidateSnapshot } from '../src/v3/message-floor-anchor.js';
import assert from 'node:assert/strict';
import { assertCapturedBranchTargetMatches, clearExactMessageFloorAnchor, inspectMessageFloorAnchor, persistBranchedMessageMetadata, persistMessageFloorAnchors, persistTargetChatIdentity, sameBranchMessageCore, sameMessageCoreAndQqjData, snapshotChatCoreAndQqjData, sameChatCoreAndQqjDataSnapshot } from '../src/v3/message-floor-anchor.js';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FLOOR = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TARGET = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DANGLING = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const assistant = extra => ({ is_user: false, mes: '正文', extra });

function harness({ persisted = true, save = async () => {}, extra } = {}) {
  const message = assistant(extra);
  const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, characters: [{ name: '角色', avatar: 'a.png' }], characterId: 0, saveChat: save, getRequestHeaders: () => ({}) };
  const snapshot = { chatId: 'host-chat', characterAvatar: 'a.png', context, chat: [message] };
  const hostAdapter = { snapshot: () => snapshot };
  const fetchImpl = async () => ({ ok: true, json: async () => [{ chat_metadata: context.chatMetadata }, persisted ? structuredClone(message) : assistant(extra)] });
  return { message, hostAdapter, fetchImpl };
}

function targetApi(context, message, { saveStatus = 200, beforeSave = null, afterSave = null, persistOnSave = true } = {}) {
  let saved = [{ chat_metadata: structuredClone(context.chatMetadata) }, structuredClone(message)];
  const targetChat = { chatId: CHAT, hostChatId: 'host-chat', characterName: '角色', avatarUrl: 'a.png', requestHeaders: {},
    header: saved[0], onPersisted() {} };
  const fetchImpl = async (url, init) => {
    if (url === '/api/chats/save') {
      const body = JSON.parse(init.body);
      beforeSave?.(body);
      if (saveStatus >= 200 && saveStatus < 300 && persistOnSave) saved = structuredClone(body.chat);
      afterSave?.(saved);
      return { ok: saveStatus >= 200 && saveStatus < 300, status: saveStatus, json: async () => ({ ok: saveStatus < 300 }) };
    }
    return { ok: true, json: async () => structuredClone(saved) };
  };
  return { targetChat, fetchImpl };
}

test('定向补标核对点击候选，保存及读回期间变化会拒绝并回滚自有标', async () => {
  for (const phase of ['before', 'save', 'readback']) {
    let h;
    h = harness({ save: async () => { if (phase === 'save') h.message.mes = '保存期间改文。'; } });
    const binding = { messageIndex: 0, floorId: FLOOR, expectedMessage: h.message, expectedCandidateSnapshot: messageFloorAnchorCandidateSnapshot(h.message) };
    if (phase === 'before') h.message.mes = '开框后改文。';
    const fetchImpl = async () => {
      const response = await h.fetchImpl();
      const payload = await response.json();
      if (phase === 'readback') h.message.mes = '读回期间改文。';
      return { ok: true, json: async () => payload };
    };
    await assert.rejects(persistMessageFloorAnchors({ hostAdapter: h.hostAdapter, chatId: CHAT, bindings: [binding], fetchImpl }), { code: 'V3_MESSAGE_ANCHOR_TARGET_CHANGED' });
    assert.equal(h.message.extra?.qianqianjie_floor, undefined);
  }
});

test('消息锚保存后必须从宿主聊天真实读回，silent no-op 保持可重试', async () => {
  const h = harness({ persisted: false });
  await assert.rejects(persistMessageFloorAnchors({ hostAdapter: h.hostAdapter, chatId: CHAT, bindings: [{ messageIndex: 0, floorId: FLOOR }], fetchImpl: h.fetchImpl }), { code: 'V3_MESSAGE_ANCHOR_VERIFY_FAILED' });
  assert.equal(inspectMessageFloorAnchor(h.message, CHAT).status, 'none');
});

test('消息锚成功、同值幂等，并拒绝foreign/conflict/duplicate', async () => {
  const h = harness();
  assert.equal((await persistMessageFloorAnchors({ hostAdapter: h.hostAdapter, chatId: CHAT, bindings: [{ messageIndex: 0, floorId: FLOOR }], fetchImpl: h.fetchImpl })).status, 'persisted');
  assert.equal((await persistMessageFloorAnchors({ hostAdapter: h.hostAdapter, chatId: CHAT, bindings: [{ messageIndex: 0, floorId: FLOOR }], fetchImpl: h.fetchImpl })).status, 'unchanged');
  await assert.rejects(persistMessageFloorAnchors({ hostAdapter: h.hostAdapter, chatId: CHAT, bindings: [{ messageIndex: 0, floorId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }], fetchImpl: h.fetchImpl }), { code: 'V3_MESSAGE_ANCHOR_CONFLICT' });
  await assert.rejects(persistMessageFloorAnchors({ hostAdapter: h.hostAdapter, chatId: CHAT, bindings: [{ messageIndex: 0, floorId: FLOOR }, { messageIndex: 0, floorId: FLOOR }], fetchImpl: h.fetchImpl }), { code: 'V3_MESSAGE_ANCHOR_BINDING_INVALID' });
});

test('失败回滚只撤销本插件marker，保留保存途中写入的其他extra', async () => {
  let message;
  const h = harness({ persisted: false, extra: { kept: 1 }, save: async () => { message.extra.concurrent = 2; } });
  message = h.message;
  await assert.rejects(persistMessageFloorAnchors({ hostAdapter: h.hostAdapter, chatId: CHAT, bindings: [{ messageIndex: 0, floorId: FLOOR }], fetchImpl: h.fetchImpl }));
  assert.deepEqual(h.message.extra, { kept: 1, concurrent: 2 });
});

test('精确清理只移除外层及各 swipe 的同一孤儿锚，保留正文、其他锚和 extra', async () => {
  const target = { schemaVersion: 1, chatId: CHAT, floorId: DANGLING };
  const other = { schemaVersion: 1, chatId: CHAT, floorId: FLOOR };
  const message = assistant({ kept: 1, qianqianjie_floor: target });
  message.swipes = ['正文', '另一候选', '末候选']; message.swipe_id = 0;
  message.swipe_info = [
    { extra: { first: true, qianqianjie_floor: { ...target } } },
    { extra: { middle: true, qianqianjie_floor: other } },
    { extra: { last: true, qianqianjie_floor: { ...target } } },
  ];
  const beforeBody = structuredClone({ mes: message.mes, swipes: message.swipes, swipe_id: message.swipe_id });
  const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, characters: [{ name: '角色', avatar: 'a.png' }], characterId: 0, saveChat: async () => true, getRequestHeaders: () => ({}) };
  const snapshot = { chatId: 'host-chat', characterAvatar: 'a.png', context, chat: [message] };
  const api = targetApi(context, message);
  const result = await clearExactMessageFloorAnchor({
    hostAdapter: { snapshot: () => snapshot }, targetChat: api.targetChat, chatId: CHAT, floorId: DANGLING, messageIndex: 0,
    fetchImpl: api.fetchImpl,
  });
  assert.equal(result.status, 'persisted');
  assert.deepEqual({ mes: message.mes, swipes: message.swipes, swipe_id: message.swipe_id }, beforeBody);
  assert.deepEqual(message.extra, { kept: 1 });
  assert.deepEqual(message.swipe_info.map(item => item.extra), [
    { first: true },
    { middle: true, qianqianjie_floor: other },
    { last: true },
  ]);
});

test('孤儿锚清理HTTP冲突时恢复同一锚且保留并发写入的其他 extra', async () => {
  const target = { schemaVersion: 1, chatId: CHAT, floorId: DANGLING };
  const message = assistant({ kept: 1, qianqianjie_floor: target });
  message.swipe_info = [{ extra: { swipeKept: 1, qianqianjie_floor: { ...target } } }];
  const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, characters: [{ name: '角色', avatar: 'a.png' }], characterId: 0,
    saveChat: async () => { message.extra.concurrent = 2; return false; }, getRequestHeaders: () => ({}) };
  const snapshot = { chatId: 'host-chat', characterAvatar: 'a.png', context, chat: [message] };
  const api = targetApi(context, message, { saveStatus: 409, beforeSave: () => { message.extra.concurrent = 2; } });
  await assert.rejects(clearExactMessageFloorAnchor({ hostAdapter: { snapshot: () => snapshot }, targetChat: api.targetChat, chatId: CHAT, floorId: DANGLING, messageIndex: 0, fetchImpl: api.fetchImpl }),
    { code: 'V3_MESSAGE_ANCHOR_SAVE_CONFLICT' });
  assert.deepEqual(message.extra, { kept: 1, concurrent: 2, qianqianjie_floor: target });
  assert.deepEqual(message.swipe_info[0].extra, { swipeKept: 1, qianqianjie_floor: target });
});

test('孤儿锚清理读回只核QQJ字段，宿主正文、其他插件与integrity变化仍成功', async () => {
  const target = { schemaVersion: 1, chatId: CHAT, floorId: DANGLING };
  const other = { schemaVersion: 1, chatId: CHAT, floorId: FLOOR };
  const message = assistant({ otherPlugin: '旧投影', qianqianjie_floor: target,
    qianqianjie_memory_excluded: true, qqj_v3_recall_receipt: { token: 'kept' },
    qianqianjieAutoHide: { schemaVersion: 1, chatId: CHAT }, qianqianjie_migration_alias: { floorId: FLOOR } });
  message.swipes = ['正文', '另一回复']; message.swipe_id = 0;
  message.swipe_info = [{ extra: { qianqianjie_floor: { ...target } } }, { extra: { qianqianjie_floor: other } }];
  const context = { chatMetadata: { integrity: 'before', otherPlugin: '旧值',
    qianqianjie: { schemaVersion: 2, chatId: CHAT, file: { hostChatId: 'host-chat' } }, qianqianjiePrequel: { enabled: true } } };
  const snapshot = { context, chat: [message] };
  const api = targetApi(context, message, { afterSave: saved => {
    saved[0].user_name = '宿主新名称';
    saved[0].chat_metadata.integrity = 'native-new-integrity';
    saved[0].chat_metadata.otherPlugin = '新值';
    saved[1].mes = '宿主选中的新回复'; saved[1].swipe_id = 1;
    saved[1].is_system = true; saved[1].extra.type = '宿主显示类型'; saved[1].extra.otherPlugin = '新投影';
    saved.push({ is_user: true, mes: '宿主后续消息', extra: { otherPlugin: true } });
  } });
  let persisted;
  api.targetChat.onPersisted = value => { persisted = value; };
  const result = await clearExactMessageFloorAnchor({ hostAdapter: { snapshot: () => snapshot }, targetChat: api.targetChat,
    chatId: CHAT, floorId: DANGLING, messageIndex: 0, fetchImpl: api.fetchImpl });
  assert.equal(result.status, 'persisted');
  assert.equal(persisted.header.chat_metadata.integrity, 'native-new-integrity');
  assert.equal(persisted.chat[0].mes, '宿主选中的新回复');
  assert.equal(persisted.chat.length, 2);
  assert.equal(persisted.chat[0].extra.qianqianjie_floor, undefined);
  assert.equal(persisted.chat[0].swipe_info[0].extra.qianqianjie_floor, undefined);
  assert.deepEqual(persisted.chat[0].swipe_info[1].extra.qianqianjie_floor, other);
  assert.equal(persisted.chat[0].extra.qianqianjie_memory_excluded, true);
  assert.deepEqual(persisted.chat[0].extra.qqj_v3_recall_receipt, { token: 'kept' });
  assert.deepEqual(persisted.chat[0].extra.qianqianjie_migration_alias, { floorId: FLOOR });
});

test('孤儿锚清理实际自有字段未保存时仍拒绝并仅恢复原锚', async t => {
  for (const mode of ['anchorNoOp', 'targetSwipeNoOp', 'otherAnchorChanged', 'ownFieldMissing', 'identityFileChanged', 'prequelChanged']) {
    await t.test(mode, async () => {
      const target = { schemaVersion: 1, chatId: CHAT, floorId: DANGLING };
      const other = { schemaVersion: 1, chatId: CHAT, floorId: FLOOR };
      const message = assistant({ kept: true, qianqianjie_floor: target, qianqianjie_memory_excluded: true });
      message.swipe_info = [{ extra: { qianqianjie_floor: { ...target } } }, { extra: { qianqianjie_floor: other } }];
      const context = { chatMetadata: { qianqianjie: { chatId: CHAT, file: { hostChatId: 'host-chat' } }, qianqianjiePrequel: { enabled: true } } };
      const snapshot = { context, chat: [message] };
      const api = targetApi(context, message, { persistOnSave: mode !== 'anchorNoOp', afterSave: saved => {
        if (mode === 'targetSwipeNoOp') saved[1].swipe_info[0].extra.qianqianjie_floor = target;
        if (mode === 'otherAnchorChanged') saved[1].swipe_info[1].extra.qianqianjie_floor = { ...other, floorId: TARGET };
        if (mode === 'ownFieldMissing') delete saved[1].extra.qianqianjie_memory_excluded;
        if (mode === 'identityFileChanged') saved[0].chat_metadata.qianqianjie.file.hostChatId = 'another-file';
        if (mode === 'prequelChanged') saved[0].chat_metadata.qianqianjiePrequel.enabled = false;
      } });
      let persistedCalls = 0;
      api.targetChat.onPersisted = () => { persistedCalls += 1; };
      await assert.rejects(clearExactMessageFloorAnchor({ hostAdapter: { snapshot: () => snapshot }, targetChat: api.targetChat,
        chatId: CHAT, floorId: DANGLING, messageIndex: 0, fetchImpl: api.fetchImpl }), { code: 'V3_MESSAGE_ANCHOR_VERIFY_FAILED' });
      assert.equal(persistedCalls, 0);
      assert.deepEqual(message.extra, { kept: true, qianqianjie_memory_excluded: true, qianqianjie_floor: target });
      assert.deepEqual(message.swipe_info.map(item => item.extra.qianqianjie_floor), [target, other]);
    });
  }
});

test('孤儿锚清理等待期间 swipe 前插和重排时按对象恢复，不把旧锚挂到新槽', async () => {
  const target = { schemaVersion: 1, chatId: CHAT, floorId: DANGLING };
  const message = assistant({ qianqianjie_floor: target });
  message.swipes = ['目标', '普通']; message.swipe_id = 0;
  message.swipe_info = [
    { id: 'target', extra: { targetKept: true, qianqianjie_floor: { ...target } } },
    { id: 'plain', extra: { plainKept: true } },
  ];
  const inserted = { id: 'inserted', extra: { insertedKept: true } };
  const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, characters: [{ name: '角色', avatar: 'a.png' }], characterId: 0,
    saveChat: async () => { message.swipe_info = [inserted, message.swipe_info[1], message.swipe_info[0]]; return false; }, getRequestHeaders: () => ({}) };
  const snapshot = { chatId: 'host-chat', characterAvatar: 'a.png', context, chat: [message] };
  const api = targetApi(context, message, { saveStatus: 409, beforeSave: () => { message.swipe_info = [inserted, message.swipe_info[1], message.swipe_info[0]]; } });
  await assert.rejects(clearExactMessageFloorAnchor({ hostAdapter: { snapshot: () => snapshot }, targetChat: api.targetChat, chatId: CHAT, floorId: DANGLING, messageIndex: 0, fetchImpl: api.fetchImpl }),
    { code: 'V3_MESSAGE_ANCHOR_SAVE_CONFLICT' });
  assert.deepEqual(message.swipe_info.map(item => item.id), ['inserted', 'plain', 'target']);
  assert.deepEqual(message.swipe_info[0].extra, { insertedKept: true });
  assert.deepEqual(message.swipe_info[1].extra, { plainKept: true });
  assert.deepEqual(message.swipe_info[2].extra, { targetKept: true, qianqianjie_floor: target });
});

test('未登记AI楼的不计入标记沿宿主saveChat保存并可恢复，只改QQJ extra', async () => {
  const { persistMessageMemoryExclusion } = await import('../src/v3/message-floor-anchor.js');
  const message = assistant({ otherPlugin: { preserved: true } });
  const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, chatId: 'host-chat', chat: [message],
    saveChat: async () => { saved = structuredClone(context.chat); return true; } };
  let saved = structuredClone(context.chat);
  const hostAdapter = { snapshot: () => ({ context, chat: context.chat, chatId: context.chatId, characterAvatar: 'a.png' }) };
  const marked = await persistMessageMemoryExclusion({ hostAdapter, chatId: CHAT, messageIndex: 0, excluded: true });
  assert.equal(marked.status, 'persisted');
  assert.deepEqual(message.extra, { otherPlugin: { preserved: true }, qianqianjie_memory_excluded: true });
  assert.deepEqual(saved[0].extra, message.extra);
  const restored = await persistMessageMemoryExclusion({ hostAdapter, chatId: CHAT, messageIndex: 0, excluded: false });
  assert.equal(restored.status, 'persisted');
  assert.deepEqual(message.extra, { otherPlugin: { preserved: true } });
  assert.deepEqual(saved[0].extra, message.extra);
});

test('宿主明确拒绝保存时撤销本次标记且保留已有extra', async () => {
  const { persistMessageMemoryExclusion } = await import('../src/v3/message-floor-anchor.js');
  const message = assistant({ otherPlugin: { preserved: true } });
  const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, chatId: 'host-chat', chat: [message], saveChat: async () => false };
  const hostAdapter = { snapshot: () => ({ context, chat: context.chat, chatId: context.chatId }) };
  await assert.rejects(persistMessageMemoryExclusion({ hostAdapter, chatId: CHAT, messageIndex: 0, excluded: true }),
    { code: 'V3_MESSAGE_EXCLUSION_SAVE_FAILED' });
  assert.deepEqual(message.extra, { otherPlugin: { preserved: true } });
});

test('原候选清理HTTP失败且正文与outer extra被编辑时不向新候选注入旧锚', async () => {
  const target = { schemaVersion: 1, chatId: CHAT, floorId: DANGLING };
  const message = assistant({ originalKept: true, qianqianjie_floor: target });
  message.swipes = ['原候选', '新候选']; message.swipe_id = 0; message.mes = '原候选';
  const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, characters: [{ name: '角色', avatar: 'a.png' }], characterId: 0,
    saveChat: async () => {
      message.swipe_id = 1; message.mes = '新候选'; message.extra = { replacementKept: true };
      return false;
    }, getRequestHeaders: () => ({}) };
  const snapshot = { chatId: 'host-chat', characterAvatar: 'a.png', context, chat: [message] };
  const api = targetApi(context, message, { saveStatus: 409, beforeSave: () => {
    message.swipe_id = 1; message.mes = '新候选'; message.extra = { replacementKept: true };
  } });
  await assert.rejects(clearExactMessageFloorAnchor({ hostAdapter: { snapshot: () => snapshot }, targetChat: api.targetChat,
    chatId: CHAT, floorId: DANGLING, messageIndex: 0, fetchImpl: api.fetchImpl }), { code: 'V3_MESSAGE_ANCHOR_SAVE_CONFLICT' });
  assert.deepEqual(message.extra, { replacementKept: true });
  assert.equal(message.swipe_id, 1);
  assert.equal(message.mes, '新候选');
});

test('已确认副本会换绑外层和可达 swipe marker/自动隐藏标记，清除旧 receipt 与悬空 swipe 标识', async () => {
  const message = assistant({ kept: 1, qianqianjieAutoHide: { schemaVersion: 1, chatId: CHAT }, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: FLOOR }, qqj_v3_recall_receipt: { old: true } });
  message.swipe_info = [
    { extra: { swipeKept: 1, qianqianjieAutoHide: { schemaVersion: 1, chatId: CHAT }, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: FLOOR }, qqj_v3_recall_receipt: { old: true } } },
    { extra: { swipeKept: 2, qianqianjieAutoHide: { schemaVersion: 1, chatId: CHAT }, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: DANGLING }, qqj_v3_recall_receipt: { old: true } } },
  ];
  let persistedHeader = { chat_metadata: { qianqianjie: { schemaVersion: 2, chatId: CHAT }, integrity: 'integrity-1' } };
  let persistedChat = [structuredClone(message)];
  const target = { chatId: TARGET, hostChatId: '复制聊天', characterName: '角色', avatarUrl: 'a.png', requestHeaders: {} };
  const result = await persistBranchedMessageMetadata({
    target, chat: [structuredClone(message)], sourceChatId: CHAT, targetChatId: TARGET,
    bindings: [{ messageIndex: 0, floorId: FLOOR }], retainedFloorIds: [FLOOR],
    fetchImpl: async (url, request = {}) => {
      if (url === '/api/chats/get') return { ok: true, async json() { return [structuredClone(persistedHeader), ...structuredClone(persistedChat)]; } };
      const body = JSON.parse(request.body);
      assert.equal(body.force, false);
      persistedHeader = body.chat[0];
      persistedChat = body.chat.slice(1);
      persistedHeader.chat_metadata.integrity = 'integrity-2';
      persistedChat[0].mes = '宿主保存后的选中正文';
      persistedChat[0].swipes = ['旧回复', '宿主保存后的选中正文'];
      persistedChat[0].swipe_id = 1;
      persistedChat[0].is_system = true;
      persistedChat.push({ is_user: true, mes: '宿主后续消息', extra: { otherPlugin: true } });
      return { ok: true, async json() { return { ok: true, integrity: 'integrity-2' }; } };
    },
  });
  assert.equal(result.status, 'persisted');
  assert.deepEqual(result.chat[0].extra, { kept: 1, qianqianjieAutoHide: { schemaVersion: 1, chatId: TARGET }, qianqianjie_floor: { schemaVersion: 1, chatId: TARGET, floorId: FLOOR } });
  assert.deepEqual(result.chat[0].swipe_info[0].extra, { swipeKept: 1, qianqianjieAutoHide: { schemaVersion: 1, chatId: TARGET }, qianqianjie_floor: { schemaVersion: 1, chatId: TARGET, floorId: FLOOR } });
  assert.deepEqual(result.chat[0].swipe_info[1].extra, { swipeKept: 2, qianqianjieAutoHide: { schemaVersion: 1, chatId: TARGET } });
  assert.equal(result.header.chat_metadata.qianqianjie.chatId, TARGET);
  assert.equal(result.chat[0].mes, '宿主保存后的选中正文');
  assert.equal(result.chat.length, 2, '读回只核QQJ字段，不因宿主追加无QQJ数据的消息否决保存');
});

test('固定分支仅核消息楼归属，宿主正文回复选择与实际数量不作复制门槛', () => {
  const message = { is_user: false, is_system: false, name: 'SECRET_NAME', mes: 'SECRET_BODY', swipes: ['SECRET_BODY', 'SECRET_ALT'], swipe_id: 0,
    extra: { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: FLOOR } } };
  const captured = { chat: [structuredClone(message)], chatMetadata: { qianqianjie: { schemaVersion: 2, chatId: CHAT } } };
  const header = { chat_metadata: structuredClone(captured.chatMetadata) };
  for (const [key, mutate, expectedFields, copy] of [
    ['ownership', value => { value.extra.qianqianjie_floor.floorId = DANGLING; }, ['ownership'], '记忆归属'],
  ]) {
    const persisted = structuredClone(message); mutate(persisted);
    assert.throws(() => assertCapturedBranchTargetMatches(captured, { header, chat: [persisted] }, CHAT, TARGET), error => {
      assert.equal(error.code, 'V3_BRANCH_TARGET_CHANGED', key); assert.match(error.message, new RegExp(copy));
      assert.doesNotMatch(error.message, /捕获后|已改变|core|ownership|SECRET/u);
      assert.deepEqual(error.branchTargetDifference.fields, expectedFields);
      assert.equal(error.branchTargetDifference.messageIndex, 0);
      assert.doesNotMatch(JSON.stringify(error.branchTargetDifference), /SECRET|floorId|swipes/u); return true;
    });
  }
  for (const mutate of [m => { m.mes = 'SECRET_NEW'; }, m => { m.swipe_id = 1; },
    m => { m.swipes[0] = 'SECRET_CHANGED_SELECTED'; }, m => { delete m.swipes; }, m => { m.name = 'OTHER_NAME'; },
    m => { m.is_system = true; }, m => { m.extra.type = 'narrator'; }, m => { m.is_user = true; }, m => { delete m.is_system; }]) {
    const persisted = structuredClone(message); mutate(persisted);
    assert.doesNotThrow(() => assertCapturedBranchTargetMatches(captured, { header, chat: [persisted] }, CHAT, TARGET));
  }
  assert.doesNotThrow(() => assertCapturedBranchTargetMatches(captured, { header, chat: [message, { is_user: true, mes: '新增用户消息' }] }, CHAT, TARGET));
  const ignored = structuredClone(message); ignored.swipes[1] = 'UNSELECTED_CHANGE'; ignored.extra.otherPlugin = 'DISPLAY';
  assert.doesNotThrow(() => assertCapturedBranchTargetMatches(captured, { header, chat: [ignored] }, CHAT, TARGET), '不变更未选回复和其它插件的原接纳规则');
});

test('正常宿主回复补齐与选中回复变化均可接入固定保存，不同楼归属仍拒绝', async () => {
  const base = { is_user: false, is_system: false, mes: '共同正文。', name: '人物', extra: { otherPlugin: { retained: true },
    qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: FLOOR } } };
  const hydrated = structuredClone(base); hydrated.swipes = [base.mes]; hydrated.swipe_id = 0;
  hydrated.swipe_info = [{ extra: structuredClone(base.extra) }];
  const metadata = { qianqianjie: { schemaVersion: 2, chatId: CHAT }, otherPlugin: { header: true } };
  const header = { chat_metadata: metadata };
  assert.doesNotThrow(() => assertCapturedBranchTargetMatches({ chat: [hydrated], chatMetadata: metadata }, { header, chat: [base] }, CHAT, TARGET));
  assert.equal(sameBranchMessageCore(base, hydrated), true);
  assert.equal(sameMessageCoreAndQqjData(base, hydrated), true);
  assert.equal(sameChatCoreAndQqjDataSnapshot(snapshotChatCoreAndQqjData([base]), [hydrated]), true);
  const emptyInfo = { ...structuredClone(hydrated), swipe_info: [{ extra: {} }] };
  assert.doesNotThrow(() => assertCapturedBranchTargetMatches({ chat: [hydrated], chatMetadata: metadata }, { header, chat: [emptyInfo] }, CHAT, TARGET));
  for (const mutate of [m => { m.mes = '真实修改正文。'; }, m => { m.swipes = ['其它选中回复。']; },
    m => { m.swipes.push('其它回复。'); m.swipe_id = 1; }]) {
    const changed = structuredClone(hydrated); mutate(changed);
    assert.doesNotThrow(() => assertCapturedBranchTargetMatches({ chat: [hydrated], chatMetadata: metadata }, { header, chat: [changed] }, CHAT, TARGET));
  }
  const multi = { ...structuredClone(hydrated), swipes: [base.mes, base.mes], swipe_info: [{ extra: structuredClone(base.extra) }, { extra: {} }] };
  const selectedChanged = { ...structuredClone(multi), swipe_id: 1 };
  assert.doesNotThrow(() => assertCapturedBranchTargetMatches({ chat: [multi], chatMetadata: metadata }, { header, chat: [selectedChanged] }, CHAT, TARGET));
  for (const marker of [{ schemaVersion: 1, chatId: CHAT, floorId: DANGLING },
    { schemaVersion: 1, chatId: DANGLING, floorId: FLOOR }, { schemaVersion: 9, chatId: CHAT, floorId: FLOOR }, null]) {
    const inactive = structuredClone(multi); inactive.swipe_info[1].extra.qianqianjie_floor = marker;
    assert.throws(() => assertCapturedBranchTargetMatches({ chat: [multi], chatMetadata: metadata }, { header, chat: [inactive] }, CHAT, TARGET), error => {
      assert.deepEqual(error.branchTargetDifference.fields, ['ownership']); return true;
    });
    assert.equal(sameMessageCoreAndQqjData(multi, inactive), false);
  }
  for (const key of ['qianqianjie_memory_excluded', 'qqj_v3_recall_receipt', 'qianqianjieAutoHide']) {
    const changed = structuredClone(hydrated); changed.extra[key] = { schemaVersion: 1, changed: true };
    assert.equal(sameMessageCoreAndQqjData(hydrated, changed), false, `${key} 的真实变化保留`);
    assert.equal(sameChatCoreAndQqjDataSnapshot(snapshotChatCoreAndQqjData([hydrated]), [changed]), false);
  }
  const boolChanged = structuredClone(base); delete boolChanged.is_system;
  assert.equal(sameBranchMessageCore(base, boolChanged), true);
  assert.equal(sameBranchMessageCore(base, { ...base, is_system: true }), false);
  assert.equal(sameBranchMessageCore(base, { ...base, is_system: null }), false);
  for (const mode of ['branch', 'identity']) {
    let saved = { header: structuredClone(header), chat: [structuredClone(base)] }, writes = 0;
    const fetchImpl = async (url, init = {}) => {
      if (url === '/api/chats/save') { const body = JSON.parse(init.body); writes++; saved = { header: body.chat[0], chat: body.chat.slice(1) }; }
      return { ok: true, json: async () => [structuredClone(saved.header), ...structuredClone(saved.chat)] };
    };
    const target = { chatId: TARGET, hostChatId: '合成分支', characterName: '人物', avatarUrl: 'person.png', requestHeaders: {} };
    const result = mode === 'branch'
      ? await persistBranchedMessageMetadata({ target, chat: [hydrated], chatMetadata: metadata, sourceChatId: CHAT, targetChatId: TARGET,
        bindings: [{ messageIndex: 0, floorId: FLOOR }], retainedFloorIds: [FLOOR], fetchImpl })
      : await persistTargetChatIdentity({ coordinates: target, raw: {}, snapshot: { chat: [hydrated], chatMetadata: metadata }, chatId: TARGET, fetchImpl });
    assert.equal(writes, 1); assert.equal(saved.header.chat_metadata.qianqianjie.chatId, TARGET);
    assert.deepEqual(saved.chat[0].otherPlugin, base.otherPlugin);
    assert.deepEqual(saved.chat[0].extra.otherPlugin, base.extra.otherPlugin);
    assert.equal(saved.chat[0].swipes, undefined, '固定文件仍作原保存基底，不写宿主生成的回复容器');
    assert.equal(result.status, mode === 'branch' ? 'persisted' : 'persisted');
  }
});
