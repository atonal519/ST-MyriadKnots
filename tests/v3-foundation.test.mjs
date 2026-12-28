import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { selectChat } from '../src/solo-target.js';
import { createMigrationDescriptor } from '../src/v3/migration-prefix.js';
import { validateFoundationFloorContent, verifyFrozenFloorContent } from '../src/v3/foundation-schema.js';
import test from 'node:test';
import { reviewedCsePacket } from './helpers/reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createBackendClient } from '../src/backend-client.js';
import { createTauriBackendFetch } from '../src/tauri-backend.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createFoundationStore, reverseRefCandidateKeys } from '../src/v3/foundation-store.js';
import { buildFoundationIndexes, createFoundationRuntime, validatePreparedFoundation } from '../src/v3/foundation-runtime.js';
import { createCheckpointInputFingerprints, deterministicUuid, foundationInputSnapshot, reverseRefShardPrefix, scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { sha256 } from '../src/identity.js';
import { entityIndexKey } from '../src/v3/memory-schema.js';
import { createChatSession } from '../src/chat-session.js';
import { createPluginLifecycle } from '../src/plugin-lifecycle.js';
import { recordStudioKnotsTiming, timeStudioKnotsStep } from '../src/v3/studio-message.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_CHAT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('buildFoundationIndexes 复用同聊天同代且 entries 不变的 floorOrder immutable record', async () => {
  const floors = [
    { id: '11111111-1111-4111-8111-111111111111', hostLocator: { messageIndex: 1, swipeId: 0, selectedSwipeIndex: 0 } },
    { id: '22222222-2222-4222-8222-222222222222', hostLocator: { messageIndex: 3, swipeId: 1, selectedSwipeIndex: 1 } },
  ];
  const generation = '99999999-9999-4999-8999-999999999999';
  const first = await buildFoundationIndexes({ chatId: CHAT, narrativeGeneration: generation, checkpointId: '33333333-3333-4333-8333-333333333333', floors, candidates: [], now: '2026-09-02T00:00:00.000Z' });
  const reused = await buildFoundationIndexes({ chatId: CHAT, narrativeGeneration: generation, checkpointId: '44444444-4444-4444-8444-444444444444', floors, candidates: [], existingIndexes: first, now: '2026-09-02T00:00:01.000Z' });
  assert.deepEqual(reused, first, 'unchanged floorOrder records keep their immutable identity and key');
  const changed = await buildFoundationIndexes({ chatId: CHAT, narrativeGeneration: generation, checkpointId: '55555555-5555-4555-8555-555555555555', floors, candidates: [{ hostLocator: floors[0].hostLocator }, { hostLocator: { ...floors[1].hostLocator, messageIndex: 4 } }], existingIndexes: first, now: '2026-09-02T00:00:02.000Z' });
  assert.notEqual(changed[0].id, first[0].id, 'locator change must create a new index');
  const wrongChat = await buildFoundationIndexes({ chatId: OTHER_CHAT, narrativeGeneration: generation, checkpointId: '66666666-6666-4666-8666-666666666666', floors, existingIndexes: first, now: '2026-09-02T00:00:03.000Z' });
  assert.notEqual(wrongChat[0].id, first[0].id, 'index reuse must not cross chat ownership');
});

test('buildFoundationIndexes 复用128分片且generation变化时不复用', async () => {
  const floors = Array.from({ length: 129 }, (_, index) => ({
    id: `${String(index + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
    hostLocator: { messageIndex: index * 2 + 1, swipeId: 0, selectedSwipeIndex: 0 },
  }));
  const generation = 'aaaaaaaa-1111-4111-8111-111111111111';
  const first = await buildFoundationIndexes({ chatId: CHAT, narrativeGeneration: generation, checkpointId: '77777777-7777-4777-8777-777777777777', floors, now: '2026-09-02T00:00:00.000Z' });
  assert.equal(first.length, 2);
  const reused = await buildFoundationIndexes({ chatId: CHAT, narrativeGeneration: generation, checkpointId: '88888888-8888-4888-8888-888888888888', floors, existingIndexes: first, now: '2026-09-02T00:00:01.000Z' });
  assert.deepEqual(reused.map(index => index.id), first.map(index => index.id));
  const changedTail = floors.map((floor, index) => index === floors.length - 1 ? { ...floor, hostLocator: { ...floor.hostLocator, messageIndex: 999 } } : floor);
  const changed = await buildFoundationIndexes({ chatId: CHAT, narrativeGeneration: generation, checkpointId: '99999999-9999-4999-8999-999999999999', floors: changedTail, existingIndexes: first, now: '2026-09-02T00:00:02.000Z' });
  assert.equal(changed[0].id, first[0].id);
  assert.notEqual(changed[1].id, first[1].id);
  const changedGeneration = await buildFoundationIndexes({ chatId: CHAT, narrativeGeneration: 'bbbbbbbb-2222-4222-8222-222222222222', checkpointId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', floors, existingIndexes: first, now: '2026-09-02T00:00:03.000Z' });
  assert.ok(changedGeneration.every((index, position) => index.id !== first[position].id));
});

test('batch foundation without capability retains four single writes and oversized content stays whole', async () => {
  const source = harness([assistant('甲'.repeat(400000)), assistant('B'), assistant('C'), assistant('D'), assistant('E'), assistant('F')]);
  await source.runtime.start(); const records = [...source.backend.records.values()].map(item => item.data).filter(item => item.recordType === 'floor').sort((left, right) => left.assistantSeq - right.assistantSeq);
  assert.equal(records[0].content.canonicalContent.length, 400000);
  assert.ok(Buffer.byteLength(JSON.stringify(records[0])) > 1048576);
  const target = backendHarness(); let active = 0, maxActive = 0, batchCalls = 0;
  const put = target.client.put;
  target.client.put = async (...args) => { active++; maxActive = Math.max(maxActive, active); try { await new Promise(resolve => setTimeout(resolve, 2)); return await put(...args); } finally { active--; } };
  target.client.putMany = async (_collection, writes) => { batchCalls++; assert.ok(Buffer.byteLength(JSON.stringify({ records: writes })) <= 1048576); return null; };
  const store = createFoundationStore({ client: target.client, contextProvider: () => ({ chatId: CHAT }) });
  const saved = await store.putRecords(records); assert.equal(saved.length, records.length); assert.ok(saved.every(item => item.status === 'saved'));
  assert.ok(maxActive <= 4); assert.ok(maxActive > 1); assert.equal(batchCalls, 1, '超大首条跳过批接口，其余原单写');
  assert.equal(target.records.get(`chat-${CHAT}/${store.recordKey(records[0])}`).data.content.canonicalContent, records[0].content.canonicalContent);
});
test('batch foundation keeps acknowledged successes before a same-package failure and stages their cache', async () => {
  const source = harness(); await source.runtime.start();
  const sourceRecords = [...source.backend.records.values()].map(item => item.data);
  const root = sourceRecords.find(item => item.recordType === 'root');
  const checkpoint = sourceRecords.find(item => item.recordType === 'checkpoint' && item.id === root.headCheckpointId);
  const records = sourceRecords.filter(item => !['root', 'checkpoint'].includes(item.recordType));
  const failed = records.find(item => item.recordType === 'floor'), target = backendHarness();
  let published = [];
  const store = createFoundationStore({ client: target.client, contextProvider: () => ({ chatId: CHAT }), coreRecordCache: {
    scopeFor: async () => ({}), captureIdentityVersion: () => 0, publish: async (_scope, _witness, staged) => { published = staged; },
  } });
  target.client.putMany = async (collection, writes) => Promise.all(writes.map(async item => item.data.id === failed.id
    ? { recordId: item.recordId, status: 500, error: 'storage_error', message: 'Unable to save record' }
    : { recordId: item.recordId, status: 200, envelope: await target.client.put(collection, item.recordId, item.data, 0) }));
  await assert.rejects(store.putRecords(records), error => error.status === 500);
  await store.putRecord(checkpoint);
  target.calls.length = 0;
  assert.equal(target.records.has(`chat-${CHAT}/v3-root`), false);
  await store.putRecord(failed); const committed = await store.commitRoot(root, 0);
  for (const floor of records.filter(item => item.recordType === 'floor' && item.id !== failed.id)) assert.equal(target.calls.some(call => call[0] === 'get' && call[2] === store.recordKey(floor)), false, '其它已确认floor不回读');
  assert.equal(committed.status, 'saved'); assert.equal(published.filter(item => item.envelope.data.recordType === 'floor').length, checkpoint.producedRefs.floors.length);
});

test('batch foundation confirms each byte-sized package before a later HTTP failure', async () => {
  const source = harness([assistant('甲'.repeat(200000)), assistant('乙'.repeat(200000)), assistant('尾楼')]); await source.runtime.start();
  const all = [...source.backend.records.values()].map(item => item.data), root = all.find(item => item.recordType === 'root');
  const floors = all.filter(item => item.recordType === 'floor'), target = backendHarness(); let batches = 0;
  const store = createFoundationStore({ client: target.client, contextProvider: () => ({ chatId: CHAT }) });
  target.client.putMany = async (collection, writes) => {
    assert.ok(Buffer.byteLength(JSON.stringify({ records: writes })) <= 1048576); batches++;
    if (batches === 2) throw Object.assign(new Error('HTTP503'), { status: 503 });
    return Promise.all(writes.map(async item => ({ recordId: item.recordId, status: 200, envelope: await target.client.put(collection, item.recordId, item.data, 0) })));
  };
  await assert.rejects(store.putRecords(floors), error => error.status === 503); assert.equal(batches, 2);
  for (const item of all.filter(item => !['floor', 'root'].includes(item.recordType))) await store.putRecord(item);
  target.calls.length = 0; await assert.rejects(store.commitRoot(root, 0));
  assert.equal(target.calls.some(call => call[0] === 'get' && call[2] === store.recordKey(floors[0])), false);
  assert.equal(target.records.has(`chat-${CHAT}/v3-root`), false);
});
const assistant = (mes, extra = {}) => ({ is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0, extra, ...extra });
const hiddenAssistant = mes => ({ ...assistant(mes), is_system: true, extra: {} });
const user = mes => ({ is_user: true, is_system: false, mes, send_date: `test-user:${mes}` });

test('登记重扫只复用本轮相同正文计算，旧楼、回复选择、排除和下一用户见证仍按新值绑定', async () => {
  const chat = [assistant('<content>甲</content><note>旁注</note>'), user('见证'), assistant('乙'), user('结束')];
  const contentMemo = [];
  const compare = async (sanitizerOptions = {}) => {
    const options = { chatId: CHAT, sanitizerOptions, captureRawContent: true };
    assert.deepEqual(await scanAssistantCandidates(chat, { ...options, contentMemo }), await scanAssistantCandidates(chat, options));
  };
  await compare();
  chat[0].swipes.push(chat[0].mes);
  chat[0].swipe_id = 1;
  chat[0].extra.qianqianjie_memory_excluded = true;
  chat[1].send_date = '另一条见证';
  chat[2].swipes[0] = '改写乙';
  await compare();
  await compare({ keepTags: 'content,note' });
  chat.unshift(user('插入'));
  await compare();
  const scans = [];
  const h = harness(chat, { scanCandidatesOverride: async (source, options) => {
    scans.push([options.contentMemo, options.contentMemo?.length]);
    return scanAssistantCandidates(source, options);
  } });
  await h.runtime.start();
  assert.deepEqual(scans.map(([, size]) => size), [0, chat.length, chat.length]);
  assert.equal(scans[0][0], scans[2][0]);
  await h.runtime.refreshStatus();
  assert.notEqual(scans[3][0], scans[0][0]);
});

test('Studio feedback and transaction previews do not become nextUser proof or assistant floors', async () => {
  for (const kind of [undefined, 'studio-feedback']) {
    const draft = assistant('original draft');
    const feedback = { ...user('temporary rewrite instruction'),
      extra: { auto_rewrite_temporary: { id: 'rewrite-job', sourceIndex: 0, ...(kind !== undefined ? { kind } : {}) } } };
    const chat = [draft, feedback, assistant('temporary preview'), assistant('temporary continuation')];
    const candidates = await scanAssistantCandidates(chat);
    assert.deepEqual(candidates.map(item => [item.hostLocator.messageIndex, item.stabilityProof]), [[0, null]]);

    const resumed = await scanAssistantCandidates([...chat, user('new normal turn'), assistant('normal reply'), user('confirm')]);
    assert.deepEqual(resumed.map(item => [item.hostLocator.messageIndex, item.stabilityProof?.messageIndex ?? null]), [[0, null], [5, 6]]);
  }

  const notStudioFeedback = { ...user('ordinary message with unrelated extension data'),
    extra: { auto_rewrite_temporary: { id: 'rewrite-job', sourceIndex: 99 } } };
  const candidates = await scanAssistantCandidates([assistant('real reply'), notStudioFeedback]);
  assert.equal(candidates[0].stabilityProof?.messageIndex, 1);
});
test('Studio 可选计时故障保留任务结果及原异常', async t => {
  const runtimeKey = Symbol.for('st.auto-rewrite-studio.runtime');
  const previous = globalThis[runtimeKey];
  t.after(() => {
    if (previous === undefined) delete globalThis[runtimeKey];
    else globalThis[runtimeKey] = previous;
  });
  const chat = [];
  const timingError = new Error('计时记录失败');
  const taskError = new Error('业务失败');
  const taskResult = {};
  for (const mode of ['getter', 'rejecting getter', 'sync', 'async']) await t.test(mode, async () => {
    const phases = [];
    globalThis[runtimeKey] = mode.endsWith('getter') ? {
      get recordKnotsTiming() {
        if (mode === 'getter') throw timingError;
        return Promise.reject(timingError);
      },
    } : {
      recordKnotsTiming(current, { phase, outcome }) {
        assert.equal(this, globalThis[runtimeKey]);
        assert.equal(current, chat);
        phases.push([phase, outcome]);
        if (mode === 'sync') throw timingError;
        return Promise.reject(timingError);
      },
    };
    recordStudioKnotsTiming(chat, { phase: 'waiting' });
    let tasks = 0;
    assert.equal(await timeStudioKnotsStep(chat, 'test', () => { tasks++; return taskResult; }), taskResult);
    await assert.rejects(async () => timeStudioKnotsStep(chat, 'test', async () => { tasks++; throw taskError; }),
      error => error === taskError);
    assert.equal(tasks, 2);
    if (!mode.endsWith('getter')) assert.deepEqual(phases, [['waiting', undefined], ['started', undefined],
      ['finished', 'resolved'], ['started', undefined], ['finished', 'rejected']]);
    await new Promise(resolve => setImmediate(resolve));
  });
});
const system = (mes, type = 'generic') => ({ is_user: false, is_system: true, mes, extra: { type } });
const legacyScanner = async (chat, options) => {
  const candidates = await scanAssistantCandidates(chat, options);
  return Object.freeze(candidates.map((candidate, index) => index < candidates.length - 1 || candidate.stabilityProof
    ? Object.freeze({ ...candidate, stabilityProof: Object.freeze({ kind: 'nextUser', messageIndex: candidate.hostLocator.messageIndex + 1, fingerprint: `sha256:${createHash('sha256').update(`legacy-test-${index}`).digest('hex')}` }) })
    : candidate));
};
const uuidFactory = (start = 0) => {
  let value = start;
  return () => `${(++value).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
};

function waitForRuntimeStatus(runtime, expected, message) {
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`${message}: ${runtime.getState().status}`));
    }, 5000);
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    unsubscribe = runtime.subscribe(state => { if (state.status === expected) finish(); });
    if (runtime.getState().status === expected) finish();
  });
}

function hostContext(chat = [assistant('A'), assistant('B'), assistant('C')], chatUuid = CHAT) {
  return {
    characterId: 0,
    groupId: null,
    chatId: `host-${chatUuid}`,
    characters: [{ name: 'Test Character', avatar: 'character.png' }],
    userAvatar: 'persona.png',
    chatMetadata: { integrity: 'complete', qianqianjie: { schemaVersion: 1, chatId: chatUuid } },
    chat,
    eventTypes: {},
    eventSource: { on() {} },
  };
}

function targetChatApi(h, { beforeSave = null, beforeGet = null, saveStatus = 200, responseIntegrity = null, persistedIntegrity = null, persistOnSave = true } = {}) {
  const saved = new Map();
  const calls = [];
  const keyFor = body => `${body.avatar_url}/${body.file_name}`;
  const seed = body => {
    if (body.file_name !== h.context.chatId || body.avatar_url !== h.context.characters?.[h.context.characterId]?.avatar) return null;
    return [{ chat_metadata: structuredClone(h.context.chatMetadata), user_name: 'unused', character_name: 'unused' }, ...structuredClone(h.context.chat)];
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    const body = JSON.parse(init.body);
    if (url === '/api/chats/get') {
      beforeGet?.({ body, saved, calls });
      const key = keyFor(body);
      if (!saved.has(key)) saved.set(key, seed(body));
      const value = saved.get(key);
      return { ok: Array.isArray(value), status: Array.isArray(value) ? 200 : 404, json: async () => structuredClone(value ?? {}) };
    }
    if (url === '/api/chats/save') {
      beforeSave?.(body);
      if (persistOnSave && saveStatus >= 200 && saveStatus < 300) {
        const chat = structuredClone(body.chat);
        if (persistedIntegrity && chat[0]?.chat_metadata) chat[0].chat_metadata.integrity = persistedIntegrity;
        saved.set(keyFor(body), chat);
      }
      return { ok: saveStatus >= 200 && saveStatus < 300, status: saveStatus,
        json: async () => ({ ok: saveStatus < 300, ...(responseIntegrity ? { integrity: responseIntegrity } : {}) }) };
    }
    throw new Error(`Unexpected target chat API: ${url}`);
  };
  const persistLive = () => saved.set(keyFor({ avatar_url: h.context.characters?.[h.context.characterId]?.avatar, file_name: h.context.chatId }), [
    { chat_metadata: structuredClone(h.context.chatMetadata), user_name: 'unused', character_name: 'unused' },
    ...structuredClone(h.context.chat),
  ]);
  return { fetchImpl, saved, calls, persistLive };
}

function backendHarness() {
  const records = new Map();
  const calls = [];
  let conflictRoot = false;
  let failPutPrefix = null;
  let beforePut = null;
  let beforeGet = null;
  const runPhases = [];
  const envelope = (data, revision, createdAt) => ({
    schemaVersion: 1,
    revision,
    generationId: '11111111-1111-4111-8111-111111111111',
    createdAt,
    updatedAt: createdAt,
    data: structuredClone(data),
  });
  const error = status => Object.assign(new Error(`HTTP ${status}`), { status });
  return {
    records,
    calls,
    runPhases,
    setConflictRoot(value) { conflictRoot = value; },
    setFailPutPrefix(value) { failPutPrefix = value; },
    setBeforePut(value) { beforePut = value; },
    setBeforeGet(value) { beforeGet = value; },
    client: {
      async get(collection, key) {
        calls.push(['get', collection, key]);
        if (beforeGet) await beforeGet({ collection, key });
        const record = records.get(`${collection}/${key}`);
        if (!record) throw error(404);
        return envelope(record.data, record.revision, record.createdAt);
      },
      async put(collection, key, data, expectedRevision) {
        calls.push(['put', collection, key, expectedRevision]);
        if (beforePut) await beforePut({ collection, key, data, expectedRevision });
        const mapKey = `${collection}/${key}`;
        const previous = records.get(mapKey);
        if (failPutPrefix && key.startsWith(failPutPrefix)) throw error(503);
        if (key === 'v3-root' && conflictRoot) throw error(409);
        if ((previous?.revision ?? 0) !== expectedRevision) throw error(409);
        const revision = (previous?.revision ?? 0) + 1;
        const createdAt = previous?.createdAt ?? '2026-09-02T00:00:00.000Z';
        records.set(mapKey, { revision, createdAt, data: structuredClone(data) });
        if (key.startsWith('v3-run-')) runPhases.push(data.phase);
        return envelope(data, revision, createdAt);
      },
    },
  };
}

async function buildLegacyIndexFixture({ chatId, narrativeGeneration, checkpointId, floors, candidates = [], entities = [], now = '2026-09-02T00:00:00.000Z' }) {
  const records = [];
  const add = async (kind, shard, entries) => {
    if (!entries.length) return;
    const id = await deterministicUuid(['index', checkpointId, kind, shard, entries]);
    records.push({
      schemaVersion: 3, recordType: 'index', id, chatId, narrativeGeneration, kind, shard,
      sourceCheckpointId: checkpointId, entries, entryCount: entries.length,
      contentFingerprint: `sha256:${await sha256(JSON.stringify([kind, shard, entries]))}`,
      createdAt: now, updatedAt: now, recordStatus: 'staged', supersedes: null,
    });
  };
  const chunks = (values, size = 512) => Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
  for (let offset = 0; offset < floors.length; offset += 128) {
    await add('floorOrder', String(Math.floor(offset / 128)), floors.slice(offset, offset + 128).map((floor, index) => ({
      key: String(offset + index + 1),
      refs: [{ recordType: 'floor', recordId: floor.id, itemId: JSON.stringify(candidates[offset + index]?.hostLocator ?? floor.hostLocator) }],
    })));
  }
  const fingerprints = new Map();
  for (const floor of floors) {
    for (const [value, itemId] of [[floor.content.rawFingerprint, 'raw'], [floor.content.canonicalFingerprint, 'canonical']]) {
      const prefix = value.slice('sha256:'.length, 'sha256:'.length + 2);
      const entries = fingerprints.get(prefix) ?? [];
      entries.push({ key: value, refs: [{ recordType: 'floor', recordId: floor.id, itemId }] });
      fingerprints.set(prefix, entries);
    }
  }
  for (const [prefix, entries] of fingerprints) {
    for (const [index, shard] of chunks(entries).entries()) await add('fingerprint', `${prefix}-${index}`, shard);
  }
  const entityEntries = new Map();
  for (const entity of entities) {
    const keys = new Set([await entityIndexKey(entity.id), await entityIndexKey(entity.displayName), ...await Promise.all(entity.aliases.map(alias => entityIndexKey(alias.normalized || alias.name)))]);
    for (const key of keys) {
      const prefix = key.slice('sha256:'.length, 'sha256:'.length + 2);
      const entries = entityEntries.get(prefix) ?? [];
      entries.push({ key, refs: [{ recordType: 'entity', recordId: entity.id, itemId: null }] });
      entityEntries.set(prefix, entries);
    }
  }
  for (const [prefix, entries] of entityEntries) {
    for (const [index, shard] of chunks(entries).entries()) await add('entity', `${prefix}-${index}`, shard);
  }
  const reverseRefs = new Map();
  for (const floor of floors) {
    const prefix = await reverseRefShardPrefix(floor.id);
    const entries = reverseRefs.get(prefix) ?? [];
    entries.push({ key: floor.id, refs: [{ recordType: 'checkpoint', recordId: checkpointId, itemId: null }] });
    reverseRefs.set(prefix, entries);
  }
  for (const [prefix, entries] of reverseRefs) {
    for (const [index, shard] of chunks(entries).entries()) await add('reverseRef', `${prefix}-${index}`, shard);
  }
  return records;
}

async function installLegacyIndexFixture(h) {
  const collection = `chat-${CHAT}/`;
  const rootEnvelope = h.backend.records.get(`${collection}v3-root`);
  const checkpointEnvelope = h.backend.records.get(`${collection}v3-checkpoint-${rootEnvelope.data.headCheckpointId}`);
  const floors = checkpointEnvelope.data.producedRefs.floors.map(id => h.backend.records.get(`${collection}v3-floor-${id}`).data);
  const indexes = await buildLegacyIndexFixture({
    chatId: rootEnvelope.data.chatId,
    narrativeGeneration: rootEnvelope.data.narrativeGeneration,
    checkpointId: checkpointEnvelope.data.id,
    floors,
  });
  const keys = indexes.map(index => `v3-index-${index.kind}-${index.shard}-${index.id}`);
  for (let index = 0; index < indexes.length; index += 1) {
    h.backend.records.set(`${collection}${keys[index]}`, { revision: 1, createdAt: indexes[index].createdAt, data: indexes[index] });
  }
  delete checkpointEnvelope.data.indexLayout;
  checkpointEnvelope.data.producedRefs.indexes = keys;
  rootEnvelope.data.indexManifest = {
    floor: keys.filter(key => key.includes('-floorOrder-') || key.includes('-fingerprint-')),
    entity: [], event: [], claim: [], knowledge: [], episode: [], thread: [], state: [], anchor: [],
    reverseRef: keys.filter(key => key.includes('-reverseRef-')),
  };
  return { rootEnvelope, checkpointEnvelope, indexes, keys };
}

function harness(chat = [assistant('A'), assistant('B'), assistant('C')], { enhanced = false, prepareSession = null, modernAnchors = false, fetchImpl = undefined, sanitizerOptions = () => ({}), scanCandidatesOverride = null, hasTimeFloorReference = null } = {}) {
  let context = hostContext(chat);
  let enabled = true;
  const handlers = new Map();
  context.eventTypes = Object.fromEntries(['CHAT_CHANGED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MORE_MESSAGES_LOADED', 'MESSAGE_UPDATED'].map(name => [name, name]));
  context.eventSource = { on: (name, handler) => handlers.set(name, handler) };
  const standard = { getContext: () => context };
  const globalRef = enhanced ? { SillyTavern: standard, Luker: { getContext: () => context } } : { SillyTavern: standard };
  const hostAdapter = createHostAdapter({ globalRef });
  const backend = backendHarness();
  const identityProvider = () => ({ hostChatId: context.chatId, chatId: context.chatMetadata.qianqianjie.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' });
  const store = createFoundationStore({ client: backend.client, contextProvider: identityProvider, isEnabled: () => enabled });
  const runtime = createFoundationRuntime({
    hostAdapter,
    store,
    fetchImpl,
    hasTimeFloorReference,
    sanitizerOptions,
    contextProvider: () => context,
    prepareSession,
    scanCandidates: scanCandidatesOverride ?? (modernAnchors ? scanAssistantCandidates : legacyScanner),
    isEnabled: () => enabled,
    newUuid: uuidFactory(),
    now: () => new Date('2026-09-02T00:00:00.000Z'),
    logger: { warn() {} },
  });
  runtime.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });
  return {
    runtime, backend, handlers, store, hostAdapter,
    get context() { return context; },
    setChat(next, uuid = CHAT) { context.chat = next; context.chatMetadata.qianqianjie.chatId = uuid; context.chatId = `host-${uuid}`; },
    setEnabled(value) { enabled = value; },
  };
}

async function anchorLatest(h, label = 'legacy test anchor') {
  h.context.chat.push(user(label));
  return h.runtime.refreshStatus();
}

test('HostAdapter 优先 official-only SillyTavern，且增强能力只由真实 metadata 字段触发', () => {
  const official = { chat: [] };
  let lukerReads = 0;
  const officialAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => official }, Luker: { getContext: () => { lukerReads += 1; return null; } } } });
  assert.equal(officialAdapter.getContext(), official);
  assert.equal(officialAdapter.snapshot().source, 'SillyTavern');
  assert.equal(lukerReads, 0, '标准入口存在时不得把 Luker 全局本身当成 metadata 能力');
  assert.equal(officialAdapter.snapshot().mode, 'standard');
  assert.deepEqual(officialAdapter.mutationMetadata([{ messageIndex: 2 }]), { messageIndex: 2 });
  assert.equal(officialAdapter.snapshot().mode, 'enhanced');
  const fallback = { chat: [] };
  const lukerAdapter = createHostAdapter({ globalRef: { Luker: { getContext: () => fallback } } });
  assert.equal(lukerAdapter.snapshot().source, 'Luker');
  assert.equal(lukerAdapter.snapshot().mode, 'standard');
});

test('正文清洗为空通过旁路反馈源楼，不改变候选编号且排除空占位与旁白', async () => {
  const chat = [assistant('<story>不得输出的原文</story>'), user('确认'), assistant('<content>健康正文</content>'), user('确认健康'),
    assistant('   '), { ...assistant('<story>旁白</story>'), extra: { type: 'narrator' } },
    assistant('<story>排除</story>', { qianqianjie_memory_excluded: true }), system('<story>工具</story>', 'tool'),
    hiddenAssistant('<story>自动隐藏的真人正文</story>')];
  const issues = [];
  const expected = await scanAssistantCandidates(chat, { chatId: CHAT });
  const candidates = await scanAssistantCandidates(chat, { chatId: CHAT, onContentIssue: issue => issues.push(issue) });
  assert.deepEqual(candidates, expected, '默认扫描返回及编号不受诊断回调影响');
  assert.deepEqual(candidates.map(item => [item.assistantSeq, item.hostLocator.messageIndex]), [[1, 2]]);
  assert.deepEqual(issues.map(issue => [issue.messageIndex, issue.reason]), [[0, 'emptyAfterSanitizing'], [8, 'emptyAfterSanitizing']]);
  assert.ok(issues.every(issue => /^sha256:[a-f0-9]{64}$/.test(issue.rawFingerprint) && /^sha256:[a-f0-9]{64}$/.test(issue.sanitizerFingerprint)));
  assert.doesNotMatch(JSON.stringify(issues), /不得输出|自动隐藏的真人正文/);
  const h = harness(chat, { modernAnchors: true });
  const state = await h.runtime.start();
  assert.deepEqual(state.contentIssues.map(issue => issue.messageIndex), [0, 8]);
  assert.equal(state.contentIssuesChatId, CHAT);
  assert.deepEqual(h.runtime.getReachable().floors.map(item => [item.assistantSeq, item.hostLocator.messageIndex]), [[1, 2]]);
});

test('正文未识别只读无root及身份未就绪fallback不串旧投影或创建身份', async () => {
  const h = harness([assistant('<story>开局坏正文</story>')], { modernAnchors: true });
  let state = await h.runtime.inspect('readOnly');
  assert.equal(state.chatId, null);
  assert.equal(state.contentIssuesChatId, CHAT);
  assert.deepEqual(state.contentIssues.map(issue => issue.messageIndex), [0]);
  const before = h.backend.records.size;
  delete h.context.chatMetadata.qianqianjie;
  state = await h.runtime.inspect('identityMissing');
  assert.equal(state.contentIssuesChatId, null);
  assert.deepEqual(state.contentIssues.map(issue => issue.messageIndex), [0]);
  h.context.chatId = 'another-host-without-identity'; h.context.chat = [assistant('健康正文')];
  state = await h.runtime.inspect('anotherUnpreparedChat');
  assert.deepEqual(state.contentIssues, []);
  assert.equal(h.context.chatMetadata.qianqianjie, undefined);
  assert.equal(h.backend.records.size, before, '识别反馈只读，不创建身份或记录');
});

test('纯扫描只枚举有效 AI 楼；无 user 锚时确认入口也不能越过 pending', async () => {
  const chat = [user('不要保存'), assistant('<content>A</content>'), system('系统'), assistant('B'), user('继续'), assistant('C')];
  const candidates = await scanAssistantCandidates(chat);
  assert.deepEqual(candidates.map(item => [item.assistantSeq, item.hostLocator.messageIndex, item.canonicalContent]), [[1, 1, 'A'], [2, 3, 'B'], [3, 5, 'C']]);
  assert.ok(candidates.every(item => /^sha256:[0-9a-f]{64}$/.test(item.rawFingerprint)));
  const renamedMessages = structuredClone(chat);
  for (const message of renamedMessages) if (message?.is_user === false) message.name = '角色改名后的显示名';
  const renamedCandidates = await scanAssistantCandidates(renamedMessages);
  assert.deepEqual(renamedCandidates.map(item => [item.rawFingerprint, item.canonicalFingerprint]), candidates.map(item => [item.rawFingerprint, item.canonicalFingerprint]), '角色改名同步旧消息 name 不得改变正文指纹');
  const h = harness(chat);
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 2);
  assert.equal(state.pending.assistantSeq, 3);
  state = await h.runtime.confirmLatest();
  assert.equal(state.stableCount, 2);
  assert.equal(state.pending.assistantSeq, 3);
  assert.equal(state.foundationStatus, 'ready');
  assert.deepEqual(state.stableBoundary.assistantSeq, 2);
});

test('用户可一次确认多段连续 AI，各楼按原顺序独立登记，普通尾楼仍等待', async () => {
  const h = harness([assistant('第一段一'), assistant('第一段二'), user('确认第一段'), assistant('第二段一'), assistant('第二段二'), user('确认第二段'), assistant('普通尾楼')], { modernAnchors: true });
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 0);
  assert.deepEqual(state.unregisteredCandidates.map(item => item.reason), ['consecutiveAssistant', 'waitingEarlierFloor', 'consecutiveAssistant', 'waitingEarlierFloor', 'waitingNextUser']);
  const scope = structuredClone(state.consecutiveAssistantConfirmation);
  assert.deepEqual(scope.candidates.map(item => [item.assistantSeq, item.messageIndex, item.confirmationRequired]), [[1, 0, true], [2, 1, false], [3, 3, true], [4, 4, false]]);
  state = await h.runtime.confirmConsecutiveAssistants(scope);
  assert.equal(state.stableCount, 4);
  assert.equal(state.pending.assistantSeq, 5);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.content.canonicalContent), ['第一段一', '第一段二', '第二段一', '第二段二']);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.stability.stabilizedBy), ['manual', 'nextUser', 'manual', 'nextUser']);
  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 4, '刷新后manual稳定楼仍按精确正文继续认可');
  assert.equal(state.pending.assistantSeq, 5, '确认不得顺带放行普通孤立尾楼');
});

test('连续 AI 确认冻结正文指纹，确认扫描后正文变化不登记旧范围', async () => {
  let armed = false, scans = 0;
  const scanner = async (chat, options) => {
    if (armed && ++scans === 2) { chat[0].mes = '确认期间改写'; chat[0].swipes[0] = '确认期间改写'; }
    return scanAssistantCandidates(chat, options);
  };
  const h = harness([assistant('待确认一'), assistant('已有用户锚二'), user('确认第二楼')], { modernAnchors: true, scanCandidatesOverride: scanner });
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 0);
  const scope = structuredClone(state.consecutiveAssistantConfirmation);
  armed = true;
  state = await h.runtime.confirmConsecutiveAssistants(scope);
  assert.equal(state.stableCount, 0);
  assert.equal(h.runtime.getReachable()?.floors?.length ?? 0, 0);
  assert.equal(state.unregisteredCandidates[0].reason, 'consecutiveAssistant');
});

test('连续 AI 弹窗打开后新增候选不会被旧确认范围顺带登记', async () => {
  const h = harness([assistant('已见一'), assistant('已见二'), user('确认已见段'), assistant('当时的普通尾楼')], { modernAnchors: true });
  let state = await h.runtime.start();
  const scope = structuredClone(state.consecutiveAssistantConfirmation);
  h.context.chat.push(assistant('弹窗后新增'), user('新增楼的锚'));
  state = await h.runtime.confirmConsecutiveAssistants(scope);
  assert.equal(state.status, 'stale');
  assert.equal(state.stableCount, 0);
  assert.equal(h.runtime.getReachable()?.floors?.length ?? 0, 0);
});

test('新楼首正文边界只晋升启动前 pending，空占位不落 Floor 且后续刷新保持稳定', async () => {
  const h = harness([assistant('上一楼正文')]);
  let state = await h.runtime.start();
  const boundary = structuredClone(state.pending);
  assert.equal(state.stableCount, 0);

  h.context.chat.push(user('继续'), assistant(''));
  state = await h.runtime.stabilizeThrough(boundary);
  assert.equal(state.stableCount, 1);
  assert.equal(state.pending, null);
  assert.equal(h.runtime.getReachable().floors[0].content.canonicalContent, '上一楼正文');
  assert.equal(h.runtime.getReachable().floors.some(floor => floor.hostLocator.messageIndex === 2), false, '空占位不得成为 FloorRecord');

  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 1, '同一生成期间普通 refresh 不得把提前稳定楼退回 pending');
  h.context.chat[2] = assistant('当前楼首段');
  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 1);
  assert.equal(state.pending.assistantSeq, 2);
  assert.equal(state.pending.messageIndex, 2);
});

test('提前边界是精确上限，首 token 后即使出现多个后继 assistant 也只封启动前旧楼', async () => {
  const h = harness([assistant('启动前旧楼')]);
  const boundary = structuredClone((await h.runtime.start()).pending);
  h.context.chat.push(user('继续'), assistant('工具中间楼'), assistant('递归当前楼'));
  const state = await h.runtime.stabilizeThrough(boundary);
  assert.equal(state.stableCount, 1);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.content.canonicalContent), ['启动前旧楼']);
  assert.equal(state.pending.assistantSeq, 2);
  assert.equal(state.pending.messageIndex, 2);
});

test('提前边界正文指纹或位置失配时 stale 且零 root 提交', async () => {
  for (const mutation of ['canonical', 'locator']) {
    const h = harness([assistant('启动前旧楼')]);
    const boundary = structuredClone((await h.runtime.start()).pending);
    if (mutation === 'canonical') h.context.chat[0] = assistant('已变化的旧楼');
    else h.context.chat.unshift(user('插入导致位置变化'));
    h.context.chat.push(user('继续'), assistant(''));
    h.backend.calls.splice(0);
    const state = await h.runtime.stabilizeThrough(boundary);
    assert.equal(state.status, 'stale', mutation);
    assert.equal(h.backend.calls.some(call => call[0] === 'put' && call[2] === 'v3-root'), false, `${mutation} 失配不得提交 root`);
    assert.equal(h.runtime.getReachable()?.floors?.length ?? 0, 0);
  }
});

test('已有 reconcile 占用时排队的提前边界不会丢失，释放后精确封存旧 pending', async () => {
  let hold = false, release, markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const h = harness([assistant('已稳定楼'), assistant('启动前 pending')], {
    prepareSession: async () => {
      if (!hold) return;
      hold = false;
      markStarted();
      await new Promise(resolve => { release = resolve; });
    },
  });
  const initial = await h.runtime.start();
  const boundary = structuredClone(initial.pending);
  hold = true;
  const refresh = h.runtime.refreshStatus();
  await started;
  h.context.chat.push(user('继续'), assistant(''));
  const queued = h.runtime.stabilizeThrough(boundary);
  release();
  await refresh;
  await queued;
  for (let attempt = 0; attempt < 100 && h.runtime.getState().stableCount !== 2; attempt += 1) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(h.runtime.getState().stableCount, 2);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.content.canonicalContent), ['已稳定楼', '启动前 pending']);
  assert.equal(h.runtime.getReachable().floors.some(floor => floor.hostLocator.messageIndex === 3), false);
});

test('V3 真实 AI 判定排除各种 narrator，保留隐藏 AI、comment 与未知扩展 type', async () => {
  const chat = [
    assistant('普通 AI'),
    hiddenAssistant('/hide AI'),
    { ...assistant('is_hidden AI'), is_hidden: true },
    { ...assistant('extra.is_hidden AI'), extra: { is_hidden: true } },
    user('user'),
    { mes: 'unknown role' },
    system('generic system', 'generic'),
    system('narrator system', 'narrator'),
    system('comment system', 'comment'),
    { ...assistant('narrator empty system', { type: 'narrator' }), is_system: '' },
    assistant('narrator false system', { type: 'narrator' }),
    { is_user: false, mes: 'narrator missing system', extra: { type: 'narrator' } },
    assistant('comment AI', { type: 'comment' }),
    assistant('unknown extension AI', { type: 'extension-output' }),
  ];
  const candidates = await scanAssistantCandidates(chat);
  assert.deepEqual(candidates.map(item => [item.assistantSeq, item.hostLocator.messageIndex, item.canonicalContent]), [
    [1, 0, '普通 AI'],
    [2, 1, '/hide AI'],
    [3, 2, 'is_hidden AI'],
    [4, 3, 'extra.is_hidden AI'],
    [5, 12, 'comment AI'],
    [6, 13, 'unknown extension AI'],
  ]);
  const anchors = await scanAssistantCandidates([
    assistant('未被旁白确认的 AI'),
    { is_user: true, is_system: '', mes: '伪装 user 的旁白', extra: { type: 'narrator' } },
    assistant('正常 AI'),
    user('正常 user 锚'),
  ]);
  assert.deepEqual(anchors.map(item => item.stabilityProof?.messageIndex ?? null), [null, 3], 'narrator 也不能伪装 user 稳定锚');
});

test('生产 scanner 与 foundation runtime 跳过空/假 system narrator，并随真实 user 增删稳定 AI', async () => {
  for (const narrator of [
    { is_user: false, is_system: '', mes: '空 system 旁白', extra: { type: 'narrator' } },
    { is_user: false, is_system: false, mes: 'false system 旁白', extra: { type: 'narrator' } },
    { is_user: false, mes: '缺 system 旁白', extra: { type: 'narrator' } },
  ]) {
    const candidates = await scanAssistantCandidates([narrator, assistant('真实 AI'), user('稳定锚')]);
    assert.deepEqual(candidates.map(item => [item.assistantSeq, item.hostLocator.messageIndex, item.stabilityProof?.messageIndex]), [[1, 1, 2]]);
  }

  const narrator = { is_user: false, is_system: '', mes: '宿主旁白', extra: { type: 'narrator' } };
  const stable = harness([narrator, assistant('真实 AI'), user('稳定锚')], { modernAnchors: true });
  let state = await stable.runtime.start();
  assert.equal(state.stableCount, 1);
  assert.deepEqual(stable.runtime.getReachable().floors.map(item => item.hostLocator.messageIndex), [1]);
  stable.context.chat.pop();
  state = await stable.runtime.refreshStatus();
  assert.equal(state.stableCount, 0, '删除真实 user 后 AI 必须重新等待');
  assert.equal(state.pending?.messageIndex, 1);

  const waiting = harness([narrator, assistant('仍未确认的 AI')], { modernAnchors: true });
  state = await waiting.runtime.start();
  assert.equal(state.stableCount, 0);
  assert.equal(state.pending?.messageIndex, 1, 'narrator 后的 AI 无 user 时仍保持 pending');
});

test('排除标记保留原 assistantSeq，并进入稳定输入指纹', async () => {
  const chat = [assistant('连续 AI 1', { qianqianjie_memory_excluded: true }), assistant('连续 AI 2'), user('稳定锚')];
  const candidates = await scanAssistantCandidates(chat, { chatId: CHAT });
  assert.deepEqual(candidates.map(item => [item.assistantSeq, item.hostLocator.messageIndex, item.memoryExcluded]), [
    [1, 0, true], [2, 1, false],
  ]);
  const excludedSnapshot = await foundationInputSnapshot(candidates, 2);
  chat[0].extra.qianqianjie_memory_excluded = false;
  const restoredCandidates = await scanAssistantCandidates(chat, { chatId: CHAT });
  const restoredSnapshot = await foundationInputSnapshot(restoredCandidates, 2);
  assert.notEqual(restoredSnapshot.fingerprint, excludedSnapshot.fingerprint, '恢复标记必须让已加载的基础投影失效');
});

test('排除见证随普通后续checkpoint保存保留，恢复候选显式清除旧见证', () => {
  const floors = [
    { id: '11111111-1111-4111-8111-111111111111', content: { canonicalFingerprint: 'sha256:a' }, stability: {} },
    { id: '22222222-2222-4222-8222-222222222222', content: { canonicalFingerprint: 'sha256:b' }, stability: {} },
  ];
  const previous = createCheckpointInputFingerprints(floors, { candidates: [{ memoryExcluded: true }, {}] });
  const next = createCheckpointInputFingerprints(floors, { previous });
  assert.equal(next[0].memoryExcluded, true, '后续摘要/CSE checkpoint 未重新提供候选时沿同楼 ID 保存排除见证');
  const restored = createCheckpointInputFingerprints(floors, { candidates: [{ memoryExcluded: false }, {}], previous: next });
  assert.equal(Object.hasOwn(restored[0], 'memoryExcluded'), false, '恢复候选明确覆盖旧 true');
});

test('连续 AI 可越过明确排除楼；恢复时保留序号并回到正常待补投影', async () => {
  const excluded = assistant('标记楼', { qianqianjie_memory_excluded: true });
  const next = assistant('应继续处理的楼');
  const h = harness([excluded, next, user('稳定锚')], { modernAnchors: true });
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 2);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => [floor.assistantSeq, floor.hostLocator.messageIndex]), [[1, 0], [2, 1]]);
  assert.deepEqual(h.runtime.getReachable().floorMemories, [], '排除楼不能形成空摘要或其他伪记忆');
  delete excluded.extra.qianqianjie_memory_excluded;
  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 2);
  assert.equal(state.lastRun.result, 'committed');
});

test('正式foundation入口允许无已保存记忆的楼排除与恢复，保留完整结构楼序', async () => {
  const h = harness([user('提问'), assistant('先前未登记的 AI'), assistant('后续 AI'), user('继续')], { modernAnchors: true });
  let saves = 0;
  h.context.saveChat = async () => { saves += 1; return true; };
  await h.runtime.start();
  assert.equal(h.runtime.getReachable().root, null, '首个AI待下一条用户消息，仍未登记');
  const result = await h.runtime.setMemoryExcluded(1, true);
  assert.equal(result.status, 'persisted');
  assert.equal(saves, 2, '先标排除才登记时，第二次宿主保存补上新生成的楼ID');
  let reachable = h.runtime.getReachable();
  assert.deepEqual(reachable.floors.map(floor => [floor.assistantSeq, floor.hostLocator.messageIndex]), [[1, 1], [2, 2]]);
  assert.deepEqual(reachable.floorMemories, [], '排除楼保留结构序号但不伪造摘要记录');
  const laterMarked = await h.runtime.setMemoryExcluded(2, true);
  assert.equal(laterMarked.status, 'persisted', '已建floor但尚无摘要仍属于未记录楼');
  assert.equal(saves, 3);
  const restored = await h.runtime.setMemoryExcluded(1, false);
  assert.equal(restored.status, 'persisted');
  assert.equal(saves, 4);
  reachable = h.runtime.getReachable();
  assert.deepEqual(reachable.floors.map(floor => [floor.assistantSeq, floor.hostLocator.messageIndex]), [[1, 1], [2, 2]]);
  assert.equal((await h.runtime.setMemoryExcluded(2, false)).status, 'persisted');
  assert.equal(saves, 5);
});

test('已有foundation楼但尚无记忆时允许排除与恢复', async () => {
  const h = harness([assistant('已经登记的 AI'), user('后续用户')], { modernAnchors: true });
  let saves = 0;
  h.context.saveChat = async () => { saves += 1; return true; };
  await h.runtime.start();
  assert.equal(h.runtime.getReachable().floors.length, 1);
  assert.deepEqual(h.runtime.getReachable().floorMemories, []);
  const result = await h.runtime.setMemoryExcluded(0, true);
  assert.equal(result.status, 'persisted');
  assert.equal(saves, 1);
  const floorId = h.runtime.getReachable().floors[0].id;
  assert.equal(h.context.chat[0].extra.qianqianjie_floor?.floorId, floorId, '排除时同笔保存结构锚');
  h.context.chat[0].mes = '编辑后的番外';
  h.context.chat[0].swipes = ['编辑后的番外'];
  assert.equal((await h.runtime.refreshStatus()).status, 'ready', '排除楼编辑后仍对应同楼');
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.assistantSeq), [1]);
  assert.deepEqual(h.runtime.getReachable().floorMemories, []);
  const restored = await h.runtime.setMemoryExcluded(0, false);
  assert.equal(restored.status, 'persisted');
  assert.equal(saves, 2);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.assistantSeq), [1]);
});

test('旧无锚番外主动刷新按唯一前后边界恢复原楼，冷读仍有效', async () => {
  let h;
  h = harness([assistant('左界'), user('u1'), assistant('旧番外', { qianqianjie_memory_excluded: true }), user('u2'), assistant('右界'), user('u3')], {
    modernAnchors: true, fetchImpl: async () => ({ ok: true, json: async () => [{ chat_metadata: structuredClone(h.context.chatMetadata) }, ...structuredClone(h.context.chat)] }),
  });
  h.context.saveChat = async () => true;
  await h.runtime.start();
  const ids = h.runtime.getReachable().floors.map(floor => floor.id);
  delete h.context.chat[2].extra.qianqianjie_floor;
  h.context.chat[2].mes = '改过的番外';
  h.context.chat[2].swipes = ['改过的番外'];
  assert.equal((await h.runtime.inspect()).status, 'needsReview');
  assert.equal(h.context.chat[2].extra.qianqianjie_floor, undefined, '普通检查不写消息');
  const state = await h.runtime.recoverExcludedFloors();
  assert.equal(state.status, 'ready');
  assert.equal(h.context.chat[2].extra.qianqianjie_floor.floorId, ids[1]);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.id), ids);
  h.store.invalidate();
  assert.equal((await h.runtime.inspect()).status, 'ready');
});

test('相邻旧番外编辑需逐楼确认，过期与切聊选择不写入', async () => {
  for (const selectedIndex of [2, 4]) {
  let h, saves = 0;
  h = harness([assistant('左'), user('u1'), assistant('旧甲', { qianqianjie_memory_excluded: true }), user('u2'),
    assistant('旧乙', { qianqianjie_memory_excluded: true }), user('u3'), assistant('右'), user('u4')], {
    modernAnchors: true, fetchImpl: async () => ({ ok: true, json: async () => [{ chat_metadata: structuredClone(h.context.chatMetadata) }, ...structuredClone(h.context.chat)] }),
  });
  h.context.saveChat = async () => { saves++; return true; };
  await h.runtime.start();
  const ids = h.runtime.getReachable().floors.map(floor => floor.id);
  for (const index of [2, 4]) { h.context.chat[index].mes = `改后${index}`; h.context.chat[index].swipes = [`改后${index}`]; }
  const state = await h.runtime.recoverExcludedFloors();
  assert.equal(saves, 0);
  assert.equal(state.excludedFloorRecovery.floors.length, 2);
  const token = state.excludedFloorRecovery.token;
  assert.deepEqual(state.excludedFloorRecovery.floors[0].choices.map(choice => choice.messageIndex), [2, 4]);
  await h.runtime.recoverExcludedFloors({ chatId: OTHER_CHAT, token, floorId: ids[1], messageIndex: 4 });
  assert.equal(saves, 0, '其他聊天的确认不得写入');
  await h.runtime.recoverExcludedFloors({ chatId: CHAT, token: 'stale', floorId: ids[1], messageIndex: 4 });
  assert.equal(saves, 0, '过期见证不得写入');
  let refreshed = await h.runtime.recoverExcludedFloors();
  await h.runtime.recoverExcludedFloors({ chatId: CHAT, token: refreshed.excludedFloorRecovery.token, floorId: ids[1], messageIndex: selectedIndex });
  assert.equal(h.context.chat[selectedIndex].extra.qianqianjie_floor.floorId, ids[1], '明确选择原位或另一条同区间番外均只写一楼');
  assert.equal(h.context.chat[selectedIndex === 2 ? 4 : 2].extra.qianqianjie_floor, undefined, '确认单楼不擅自配另一楼');
  assert.equal(h.runtime.getState().excludedFloorRecovery.floors.length, 1, '确认后重新展示剩余单楼');
  assert.equal(saves, 1);
  }
});

test('排除标记保存失败与编辑竞态可重试且不串楼', async () => {
  const h = harness([assistant('目标'), user('u'), assistant('另楼'), user('v')], { modernAnchors: true });
  await h.runtime.start();
  h.context.saveChat = async () => false;
  await assert.rejects(h.runtime.setMemoryExcluded(0, true));
  assert.equal(h.context.chat[0].extra.qianqianjie_floor, undefined);
  assert.equal(h.context.chat[0].extra.qianqianjie_memory_excluded, undefined);
  h.context.saveChat = async () => { h.context.chat[0].mes = '同期编辑'; h.context.chat[0].swipes = ['同期编辑']; return true; };
  await assert.rejects(h.runtime.setMemoryExcluded(0, true), { code: 'V3_MESSAGE_EXCLUSION_TARGET_CHANGED' });
  assert.equal(h.context.chat[0].mes, '同期编辑');
  assert.equal(h.context.chat[2].extra.qianqianjie_floor, undefined);
  h.context.chat[0].mes = '目标'; h.context.chat[0].swipes = ['目标']; h.context.saveChat = async () => true;
  assert.equal((await h.runtime.setMemoryExcluded(0, true)).status, 'persisted');
});

test('旧番外改成清洗空正文时恢复锚而不删除结构楼', async () => {
  let h;
  h = harness([assistant('左'), user('u'), assistant('旧番外', { qianqianjie_memory_excluded: true }), user('v'), assistant('右'), user('w')], {
    modernAnchors: true, fetchImpl: async () => ({ ok: true, json: async () => [{ chat_metadata: structuredClone(h.context.chatMetadata) }, ...structuredClone(h.context.chat)] }),
  });
  h.context.saveChat = async () => true;
  await h.runtime.start(); const ids = h.runtime.getReachable().floors.map(floor => floor.id);
  h.context.chat[2].mes = ''; h.context.chat[2].swipes = [''];
  assert.equal((await h.runtime.refreshStatus('MESSAGE_EDITED')).status, 'needsReview', '旧楼清空的自动事件保结构，等待主动核对');
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.id), ids);
  assert.equal((await h.runtime.recoverExcludedFloors()).status, 'ready');
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.id), ids);
  assert.equal(h.context.chat[2].extra.qianqianjie_floor.floorId, ids[1]);
});

test('先排除后登记的补锚失败可原按钮重试，不重建楼ID', async () => {
  const h = harness([user('u'), assistant('先排除的楼'), assistant('后楼'), user('v')], { modernAnchors: true });
  await h.runtime.start(); let saves = 0;
  h.context.saveChat = async () => ++saves !== 2;
  await assert.rejects(h.runtime.setMemoryExcluded(1, true), { code: 'V3_MESSAGE_EXCLUSION_SAVE_FAILED' });
  const id = h.runtime.getReachable().floors[0].id;
  assert.equal(h.context.chat[1].extra.qianqianjie_memory_excluded, true);
  assert.equal(h.context.chat[1].extra.qianqianjie_floor, undefined);
  assert.equal((await h.runtime.setMemoryExcluded(1, true)).status, 'persisted');
  assert.equal(h.context.chat[1].extra.qianqianjie_floor.floorId, id);
  assert.equal(saves, 3);
});

test('排除扫描等待中消息移位时不把旧楼ID写入新消息', async () => {
  let release, wait = false, saves = 0;
  const h = harness([assistant('目标'), user('稳定')], { modernAnchors: true,
    scanCandidatesOverride: async (chat, options) => { if (wait) await new Promise(done => { release = done; }); return scanAssistantCandidates(chat, options); } });
  await h.runtime.start(); h.context.saveChat = async () => { saves++; return true; };
  wait = true; const pending = h.runtime.setMemoryExcluded(0, true);
  await new Promise(resolve => setTimeout(resolve, 0));
  h.context.chat.unshift(assistant('新消息'));
  wait = false; release();
  await assert.rejects(pending, { code: 'V3_MESSAGE_EXCLUSION_TARGET_CHANGED' });
  assert.equal(saves, 0);
  assert.equal(h.context.chat[0].extra.qianqianjie_floor, undefined);
  assert.equal(h.context.chat[1].extra.qianqianjie_floor, undefined);
});

test('旧番外恢复拒绝未保存正文和时间依赖，保存失败后手动重试', async () => {
  let h, disk, saves = 0, rejectSave = false, timeDependency = false;
  const checked = [];
  h = harness([assistant('左'), user('u'), assistant('旧番外', { qianqianjie_memory_excluded: true }), user('v'), assistant('右'), user('w')], {
    modernAnchors: true,
    hasTimeFloorReference: async (_chatId, floorId) => { checked.push(floorId); return timeDependency; },
    fetchImpl: async () => ({ ok: true, json: async () => [{ chat_metadata: structuredClone(h.context.chatMetadata) }, ...structuredClone(disk ?? h.context.chat)] }),
  });
  h.context.saveChat = async () => { saves++; if (rejectSave) return false; disk = structuredClone(h.context.chat); return true; };
  await h.runtime.start(); const id = h.runtime.getReachable().floors[1].id;
  disk = structuredClone(h.context.chat);
  h.context.chat[2].mes = '新番外'; h.context.chat[2].swipes = ['新番外'];
  assert.match((await h.runtime.recoverExcludedFloors()).lastError, /尚未保存/);
  assert.equal(saves, 0);
  disk = structuredClone(h.context.chat); timeDependency = true;
  await h.runtime.recoverExcludedFloors();
  assert.deepEqual(checked, [id]); assert.equal(saves, 0, '时间依赖楼不能作为无依赖番外恢复');
  timeDependency = false; rejectSave = true;
  await h.runtime.recoverExcludedFloors();
  assert.equal(h.context.chat[2].extra.qianqianjie_floor, undefined, '失败仅回滚本次挂标');
  rejectSave = false;
  assert.equal((await h.runtime.recoverExcludedFloors()).status, 'ready');
  assert.equal(h.context.chat[2].extra.qianqianjie_floor.floorId, id);
});

test('初始化时 /hide AI 与普通 AI 共用相同 stable／pending 规则', async () => {
  const hiddenStable = harness([hiddenAssistant('隐藏 stable'), assistant('普通 pending')]);
  let state = await hiddenStable.runtime.start();
  assert.equal(state.stableCount, 1);
  assert.equal(state.pending.assistantSeq, 2);
  assert.equal(state.pending.messageIndex, 1);

  const hiddenPending = harness([assistant('普通 stable'), hiddenAssistant('隐藏 pending')]);
  state = await hiddenPending.runtime.start();
  assert.equal(state.stableCount, 1);
  assert.equal(state.pending.assistantSeq, 2);
  assert.equal(state.pending.messageIndex, 1);
  state = await anchorLatest(hiddenPending);
  assert.equal(state.stableCount, 2);
  assert.equal(state.pending, null);
});

test('缺失或未知 is_user 角色绝不被当作 AI 楼持久化', async () => {
  const candidates = await scanAssistantCandidates([
    { mes: 'unknown' },
    { is_system: false, mes: 'also-unknown' },
    { is_user: null, is_system: false, mes: 'null-role' },
    assistant('valid'),
  ]);
  assert.deepEqual(candidates.map(item => item.canonicalContent), ['valid']);
});

test('user 楼漂移只更新 locator 索引，不改变 floorId 或 assistantSeq', async () => {
  const h = harness([assistant('A'), user('x'), assistant('B'), assistant('C')]);
  await h.runtime.start();
  await anchorLatest(h);
  const firstRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const firstCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${firstRoot.headCheckpointId}`).data;
  const ids = firstCheckpoint.floorRange.floorIds;
  h.context.chat.unshift(user('前置噪音'));
  const state = await h.runtime.refreshStatus();
  const nextRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const nextCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${nextRoot.headCheckpointId}`).data;
  assert.deepEqual(nextCheckpoint.floorRange.floorIds, ids);
  assert.equal(state.status, 'ready', JSON.stringify(state));
  assert.equal(state.lastRun.mode, 'incremental');
  assert.equal(state.stableCount, 3);
});

test('pending swipe 只换候选；未摘要 stable swipe 在原世代替换本楼', async () => {
  const h = harness([assistant('A'), assistant('B'), assistant('C')], { enhanced: true });
  let state = await h.runtime.start();
  const rootKey = `chat-${CHAT}/v3-root`;
  const rootBeforePending = structuredClone(h.backend.records.get(rootKey));
  const generation = rootBeforePending.data.narrativeGeneration;
  const pendingFingerprint = state.pending.canonicalFingerprint;
  h.backend.calls.splice(0);
  h.context.chat[2] = assistant('C2');
  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 2);
  assert.notEqual(state.pending.canonicalFingerprint, pendingFingerprint);
  assert.deepEqual(h.backend.records.get(rootKey), rootBeforePending, 'pending-only 变化不得推进 root revision/head');
  assert.equal(h.backend.calls.some(call => call[0] === 'put'), false, 'pending-only 变化不得写正式图');
  h.context.chat[1] = assistant('B2');
  state = await h.runtime.refreshStatus();
  const nextRoot = h.backend.records.get(rootKey).data;
  assert.equal(nextRoot.narrativeGeneration, generation);
  assert.equal(state.lastRun.result, 'committed');
  assert.equal(state.stableCount, 2);
});

test('稳定前缀指纹不受尾楼 pending 暂时消失影响，稳定正文变化仍会换指纹', async () => {
  const withPending = await scanAssistantCandidates([assistant('A'), assistant('B'), assistant('尾楼')]);
  const pendingSnapshot = await foundationInputSnapshot(withPending, 2);
  const emptyTailSnapshot = await foundationInputSnapshot(withPending.slice(0, 2), 2);
  assert.equal(pendingSnapshot.payload.latestStatus, 'pending');
  assert.equal(emptyTailSnapshot.payload.latestStatus, 'confirmed');
  assert.equal(emptyTailSnapshot.fingerprint, pendingSnapshot.fingerprint, '瞬时 pending 投影不得进入稳定前缀持久指纹');

  const changedPrefix = await scanAssistantCandidates([assistant('A'), assistant('B 已修改')]);
  const changedSnapshot = await foundationInputSnapshot(changedPrefix, 2);
  assert.notEqual(changedSnapshot.fingerprint, pendingSnapshot.fingerprint, '稳定前缀正文变化必须继续换指纹');
});

test('旧全候选 snapshot 首次刷新只对齐一次，后续 pending-only 变化保持 root 不动', async () => {
  const h = harness([assistant('A'), assistant('B'), assistant('C')]);
  await h.runtime.start();
  const candidates = await scanAssistantCandidates(h.context.chat);
  const legacyPayload = {
    version: 1,
    stableCount: 2,
    latestStatus: 'pending',
    floors: candidates.map(candidate => ({
      assistantSeq: candidate.assistantSeq,
      rawFingerprint: candidate.rawFingerprint,
      canonicalFingerprint: candidate.canonicalFingerprint,
      sanitizerFingerprint: candidate.sanitizerFingerprint,
      messageIndex: candidate.hostLocator.messageIndex,
      swipeId: candidate.hostLocator.swipeId,
      selectedSwipeIndex: candidate.hostLocator.selectedSwipeIndex,
    })),
  };
  const legacyFingerprint = `sha256:${createHash('sha256').update(JSON.stringify(legacyPayload)).digest('hex')}`;
  const rootKey = `chat-${CHAT}/v3-root`;
  const rootRecord = h.backend.records.get(rootKey);
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${rootRecord.data.headCheckpointId}`);
  const run = h.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.data.runId}`);
  assert.notEqual(rootRecord.data.sourceSnapshotFingerprint, legacyFingerprint);
  rootRecord.data.sourceSnapshotFingerprint = legacyFingerprint;
  checkpoint.data.sourceSnapshotFingerprint = legacyFingerprint;
  run.data.inputSnapshotFingerprint = legacyFingerprint;
  const cached = structuredClone(h.runtime.getReachable());
  cached.root.sourceSnapshotFingerprint = legacyFingerprint;
  cached.checkpoint.sourceSnapshotFingerprint = legacyFingerprint;
  cached.run.inputSnapshotFingerprint = legacyFingerprint;
  assert.equal(h.runtime.adoptReachable(cached), true);

  const revisionBeforeAlignment = rootRecord.revision;
  await h.runtime.refreshStatus();
  const aligned = structuredClone(h.backend.records.get(rootKey));
  assert.equal(aligned.revision, revisionBeforeAlignment + 1);
  assert.notEqual(aligned.data.sourceSnapshotFingerprint, legacyFingerprint);

  h.backend.calls.splice(0);
  h.context.chat[2] = assistant('C2');
  const state = await h.runtime.refreshStatus();
  assert.equal(state.pending.assistantSeq, 3);
  assert.deepEqual(h.backend.records.get(rootKey), aligned);
  assert.equal(h.backend.calls.some(call => call[0] === 'put'), false);
});

test('成功 fresh read 与 adopt 清除旧读取错误，失败 adopt 不洗绿', async () => {
  const h = harness();
  await h.runtime.start();
  const verified = structuredClone(h.runtime.getReachable());
  h.backend.setBeforeGet(({ key }) => {
    if (key === 'v3-root') throw Object.assign(new TypeError('projection failed'), { code: 'V3_GRAPH_RUN_MISMATCH' });
  });
  let state = await h.runtime.inspect('failedProjection', { allowCached: false });
  assert.deepEqual(state.lastErrorDiagnostic, { step: 'readRoot', name: 'TypeError', code: 'V3_GRAPH_RUN_MISMATCH' });
  assert.equal(state.status, 'error');
  assert.equal(state.lastError, '读取聊天记忆失败。请稍后重试；仍失败时，请到“记忆管理”页点击“复制状态诊断”反馈。');

  h.backend.setBeforeGet(null);
  state = await h.runtime.inspect('cacheOnly', { allowCached: true });
  assert.equal(state.lastErrorDiagnostic, null);
  assert.equal(state.status, 'ready', '存在旧读取错误时必须跳过缓存快路并执行新鲜读取');
  assert.equal(state.lastError, null);
  h.backend.setBeforeGet(({ key }) => { if (key === 'v3-root') throw new Error('projection failed again'); });
  state = await h.runtime.inspect('failedAgain', { allowCached: false });
  assert.equal(state.status, 'error');
  assert.equal(h.runtime.adoptReachable({ ...verified, root: { ...verified.root, chatId: OTHER_CHAT } }), false);
  assert.equal(h.runtime.getState().lastError, '读取聊天记忆失败。请稍后重试；仍失败时，请到“记忆管理”页点击“复制状态诊断”反馈。', '失败 adopt 不能清除读取错误');

  assert.equal(h.runtime.adoptReachable(verified), true);
  assert.equal(h.runtime.getState().status, 'ready');
  assert.equal(h.runtime.getState().lastError, null, '成功接纳已验证的新图后旧读取错误应清除');
  state = await h.runtime.inspect('cacheAfterAdopt', { allowCached: true });
  assert.equal(state.status, 'ready');
  assert.equal(state.lastError, null);
});

test('健康缓存打开与连续 fresh 刷新只核 root，版本变化才重新读取整图', async () => {
  const h = harness();
  await h.runtime.start();
  const rootKey = `chat-${CHAT}/v3-root`;
  const getCalls = () => h.backend.calls.filter(call => call[0] === 'get');
  const rootGets = () => getCalls().filter(call => call[1] === `chat-${CHAT}` && call[2] === 'v3-root');
  const graphGets = () => getCalls().filter(call => call[2] !== 'v3-root');

  h.backend.calls.splice(0);
  assert.equal((await h.runtime.inspect('openCached', { allowCached: true })).status, 'ready');
  assert.equal(getCalls().length, 0, '日常打开复用已核验缓存，不读取后端');

  assert.equal((await h.runtime.inspect('freshOne', { allowCached: false })).status, 'ready');
  assert.equal(rootGets().length, 1);
  assert.equal(graphGets().length, 0, 'fresh 只核同版本 root，不重复下载整图');
  h.backend.calls.splice(0);
  assert.equal((await h.runtime.inspect('freshTwo', { allowCached: false })).status, 'ready');
  assert.equal(rootGets().length, 1);
  assert.equal(graphGets().length, 0, '连续 fresh 仍只读一次 root');

  h.backend.calls.splice(0);
  assert.equal((await h.runtime.refreshStatus('manualRefresh', { verifyRoot: true })).status, 'ready');
  assert.equal(rootGets().length, 1, '人工 reconcile 先核一次 root');
  assert.equal(graphGets().length, 0, 'root 未变时人工 reconcile 继续复用原图');

  h.backend.records.get(rootKey).revision += 1;
  h.backend.calls.splice(0);
  assert.equal((await h.runtime.inspect('changedRoot', { allowCached: false })).status, 'ready');
  assert.equal(h.runtime.getReachable().rootRevision, 2);
  assert.equal(rootGets().length, 2, '先由轻 root 发现变化，再由唯一一次完整图读取重读 root');
  assert.ok(graphGets().length > 0, 'root 版本变化时必须重新读取受影响的完整图');
});

test('正文待核且root未变时，连续inspect只核root并保留原待核原因', async t => {
  const scenarios = [
    { name: '新增尾楼', change: h => h.context.chat.push(assistant('D')), reason: { code: 'stableCountMismatch', assistantSeq: 3, messageIndex: 2, expectedCount: 2, actualCount: 3 }, stableCount: 3 },
    { name: '编辑正文', change: h => { h.context.chat[0] = assistant('A 已编辑'); }, reason: { code: 'fingerprintMismatch', assistantSeq: 1, messageIndex: 0, expectedCount: 2, actualCount: 3, markerStatus: 'none', rawFingerprintMatches: false, canonicalFingerprintMatches: false, sanitizerFingerprintMatches: true }, stableCount: 2 },
    { name: '删除尾楼', change: h => h.context.chat.pop(), reason: { code: 'stableCountMismatch', assistantSeq: 2, messageIndex: 1, expectedCount: 2, actualCount: 1 }, stableCount: 1 },
  ];
  for (const scenario of scenarios) for (const allowCached of [false, true]) await t.test(`${scenario.name}, allowCached=${allowCached}`, async () => {
    const h = harness();
    await h.runtime.start();
    const persisted = structuredClone(h.backend.records);
    scenario.change(h);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      h.backend.calls.length = 0;
      const state = await h.runtime.inspect('bodyChanged', { allowCached });
      assert.equal(state.status, 'needsReview');
      assert.deepEqual(state.reviewReason, scenario.reason);
      assert.equal(state.inspectedStableCount, scenario.stableCount);
      assert.equal(state.lastError, null);
      assert.deepEqual(h.backend.calls, [['get', `chat-${CHAT}`, 'v3-root']], '同根待核只读取root，不重读图或保存');
    }
    assert.deepEqual(h.backend.records, persisted);
    h.context.chat = [assistant('A'), assistant('B'), assistant('C')];
    assert.equal((await h.runtime.inspect('bodyRestored', { allowCached: false })).status, 'ready');
    assert.equal(h.runtime.getState().reviewReason, null);
  });
});

test('canonical 相同的未摘要稳定编辑保留楼；无锚正文变化只待核并保留原存档', async () => {
  const h = harness([assistant(' A '), assistant('B'), assistant('C')]);
  await h.runtime.start();
  const firstRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const firstCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${firstRoot.headCheckpointId}`).data;
  const generation = firstRoot.narrativeGeneration;
  h.context.chat[0] = assistant('\nA\n');
  let state = await h.runtime.refreshStatus();
  const formatOnlyRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const formatOnlyCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${formatOnlyRoot.headCheckpointId}`).data;
  assert.equal(formatOnlyRoot.narrativeGeneration, generation);
  assert.deepEqual(formatOnlyCheckpoint.floorRange.floorIds, firstCheckpoint.floorRange.floorIds);
  assert.equal(state.status, 'ready');
  h.context.chat[0] = assistant('A！');
  state = await h.runtime.refreshStatus();
  assert.equal(state.status, 'needsReview');
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.id), firstCheckpoint.floorRange.floorIds);
  assert.equal(h.runtime.getReachable().floors[0].content.canonicalContent, 'A', '无锚新对象不猜原楼身份或改写旧正文');
  assert.equal(h.backend.records.get(`chat-${CHAT}/v3-root`).data.narrativeGeneration, generation);
});

test('删除未摘要早期 AI 后两种宿主均按现存楼提交', async () => {
  const outcomes = [];
  for (const enhanced of [false, true]) {
    const h = harness([assistant('A'), assistant('B'), assistant('C'), assistant('D')], { enhanced });
    await h.runtime.start();
    h.context.chat.splice(1, 1);
    h.handlers.get('MESSAGE_DELETED')(...(enhanced ? [1, { messageIndex: 1, range: [1, 1] }] : [1]));
    await Promise.resolve();
    const state = await h.runtime.refreshStatus();
    outcomes.push([state.stableCount, state.lastRun.result]);
  }
  assert.deepEqual(outcomes, [[2, 'committed'], [2, 'committed']]);
});

test('CAS 冲突时 root 不前移，staged 不成为 active', async () => {
  const h = harness();
  await h.runtime.start();
  const rootBefore = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
  h.context.chat.push(assistant('D'));
  h.backend.setConflictRoot(true);
  const state = await h.runtime.refreshStatus();
  const rootAfter = h.backend.records.get(`chat-${CHAT}/v3-root`);
  assert.equal(state.status, 'conflict');
  assert.deepEqual(rootAfter, rootBefore);
  assert.ok(state.unreachableCount > 0);
});

test('CAS 冲突前旧 root 可达 checkpoint、floors、indexes 逐字不变，locator-only 也走 COW', async () => {
  const h = harness([assistant('A'), user('x'), assistant('B'), assistant('C')]);
  await h.runtime.start();
  await anchorLatest(h);
  const rootKey = `chat-${CHAT}/v3-root`;
  const oldRoot = structuredClone(h.backend.records.get(rootKey));
  const oldCheckpointKey = `chat-${CHAT}/v3-checkpoint-${oldRoot.data.headCheckpointId}`;
  const oldCheckpoint = structuredClone(h.backend.records.get(oldCheckpointKey));
  const oldKeys = [
    rootKey,
    oldCheckpointKey,
    ...oldCheckpoint.data.producedRefs.floors.map(id => `chat-${CHAT}/v3-floor-${id}`),
    ...oldCheckpoint.data.producedRefs.indexes.map(key => `chat-${CHAT}/${key}`),
  ];
  const byteSnapshots = new Map(oldKeys.map(key => [key, JSON.stringify(h.backend.records.get(key))]));
  h.context.chat.unshift(user('前置 user 只让 locator 漂移'));
  h.backend.setConflictRoot(true);
  const state = await h.runtime.refreshStatus();
  assert.equal(state.status, 'conflict');
  for (const [key, bytes] of byteSnapshots) assert.equal(JSON.stringify(h.backend.records.get(key)), bytes, key);
  const activeStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const reachable = await activeStore.readReachable();
  assert.equal(reachable.checkpoint.id, oldRoot.data.headCheckpointId);
  assert.deepEqual(reachable.checkpoint.floorRange.floorIds, oldCheckpoint.data.floorRange.floorIds);
  assert.ok([...h.backend.records.keys()].some(key => key.includes('v3-checkpoint-') && key !== oldCheckpointKey), '应存在不可达的 staged checkpoint');
});

test('run 按真实阶段持久化；写失败为 retryableError，CAS 冲突为 stale', async () => {
  const success = harness();
  const successState = await success.runtime.start();
  assert.equal(successState.activeRun, null, '成功返回值必须已经清除公开运行标记');
  assert.equal(success.runtime.getState().activeRun, null, '成功后的公开状态不能残留运行标记');
  assert.deepEqual(success.backend.runPhases.slice(0, 5), ['capturing', 'validating', 'sealing', 'committing', 'completed']);
  const root = success.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = success.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  const persistedRun = success.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.runId}`).data;
  assert.equal(persistedRun.phase, 'completed');
  assert.equal(success.runtime.getState().lastRun.phase, persistedRun.phase);

  const failed = harness();
  failed.backend.setFailPutPrefix('v3-floor-');
  const failedState = await failed.runtime.start();
  assert.equal(failedState.activeRun, null, '失败返回值必须已经清除公开运行标记');
  assert.equal(failed.runtime.getState().activeRun, null, '失败后的公开状态不能残留运行标记');
  assert.equal(failed.backend.runPhases.at(-1), 'retryableError');
  assert.equal([...failed.backend.records.values()].find(item => item.data.recordType === 'run').data.phase, 'retryableError');

  const conflicted = harness();
  await conflicted.runtime.start();
  conflicted.context.chat.push(assistant('D'));
  conflicted.backend.setConflictRoot(true);
  await conflicted.runtime.refreshStatus();
  assert.equal(conflicted.backend.runPhases.at(-1), 'stale');
  assert.equal(conflicted.runtime.getState().lastRun.phase, 'stale');
});

test('FloorRecord 写失败时 root 不前移，真实网络错误进入 retryableError', async () => {
  const h = harness();
  await h.runtime.start();
  const rootBefore = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
  h.context.chat.push(assistant('D'));
  h.backend.setFailPutPrefix('v3-floor-');
  const state = await h.runtime.refreshStatus();
  assert.equal(state.status, 'error');
  assert.equal(state.lastRun.phase, 'retryableError');
  assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), rootBefore);
});

test('floor／index／checkpoint 任一 staged 写失败都持久化 retryableError', async () => {
  for (const prefix of ['v3-floor-', 'v3-index-', 'v3-checkpoint-']) {
    const h = harness();
    h.backend.setFailPutPrefix(prefix);
    const state = await h.runtime.start();
    assert.equal(state.status, 'error', prefix);
    const runs = [...h.backend.records.values()].filter(item => item.data.recordType === 'run');
    assert.equal(runs.at(-1).data.phase, 'retryableError', prefix);
    assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), false, prefix);
  }
});

test('地基 prepared 写入最多四路并发，全部完成后才写 checkpoint', async () => {
  const h = harness(Array.from({ length: 6 }, (_, index) => assistant(`并发-${index}`)));
  let active = 0;
  let maximum = 0;
  let started = 0;
  let release;
  let fourStarted;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { fourStarted = resolve; });
  h.backend.setBeforePut(async ({ key }) => {
    if (key === 'v3-root' || key.startsWith('v3-run-') || key.startsWith('v3-checkpoint-')) return;
    started += 1;
    active += 1;
    maximum = Math.max(maximum, active);
    if (started === 4) fourStarted();
    await gate;
    active -= 1;
  });
  const pending = h.runtime.start();
  await ready;
  assert.equal(maximum, 4);
  assert.equal(h.backend.calls.some(call => call[0] === 'put' && call[2].startsWith('v3-checkpoint-')), false);
  release();
  const state = await pending;
  assert.equal(state.status, 'ready');
  assert.equal(active, 0);
});

test('prepared 写失败会等待在途任务收拢，不续排新任务或提交 checkpoint/root', async () => {
  const h = harness(Array.from({ length: 6 }, (_, index) => assistant(`失败收拢-${index}`)));
  let started = 0;
  let completed = 0;
  let failFirst;
  let releaseOthers;
  let fourStarted;
  const failGate = new Promise(resolve => { failFirst = resolve; });
  const otherGate = new Promise(resolve => { releaseOthers = resolve; });
  const ready = new Promise(resolve => { fourStarted = resolve; });
  h.backend.setBeforePut(async ({ key }) => {
    if (key === 'v3-root' || key.startsWith('v3-run-') || key.startsWith('v3-checkpoint-')) return;
    started += 1;
    const position = started;
    if (started === 4) fourStarted();
    if (position === 1) {
      await failGate;
      throw Object.assign(new Error('prepared failed'), { status: 503 });
    }
    await otherGate;
    completed += 1;
  });
  let settled = false;
  const pending = h.runtime.start().finally(() => { settled = true; });
  await ready;
  failFirst();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, '首个失败后仍须等待其他在途写入结束');
  assert.equal(started, 4, '失败后不得继续领取新 prepared 记录');
  releaseOthers();
  const state = await pending;
  assert.equal(state.status, 'error');
  assert.equal(completed, 3);
  assert.equal(started, 4);
  assert.equal(h.backend.calls.some(call => call[0] === 'put' && call[2].startsWith('v3-checkpoint-')), false);
  assert.equal(h.backend.calls.some(call => call[0] === 'put' && call[2] === 'v3-root'), false);
});

test('首次封口复用本会话已确认内容，只真实读取 checkpoint、run 与 index', async () => {
  const h = harness();
  await h.runtime.start();
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  const reads = h.backend.calls.filter(call => call[0] === 'get').length;
  const committedIndexCount = Object.values(root.indexManifest).flat().length;
  assert.equal(reads, 4 + committedIndexCount,
    '已由成功 PUT 确认的 FloorRecord 不应在同次 commitRoot 中重复 GET');
});

test('确认内容返回值不可污染缓存，invalidate 后缺失记录仍由真实读取发现', async () => {
  const h = harness();
  await h.runtime.start();
  const identityProvider = () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' });
  const store = createFoundationStore({ client: h.backend.client, contextProvider: identityProvider });
  let root = await store.readRoot();
  const checkpoint = await store.readRecord('checkpoint', root.data.headCheckpointId);
  const floorId = checkpoint.data.producedRefs.floors[0];
  const floor = await store.readRecord('floor', floorId);
  const originalContent = floor.data.content.canonicalContent;
  floor.data.content.canonicalContent = '调用者局部篡改';
  const committed = await store.commitRoot(root.data, root.revision);
  assert.equal(committed.status, 'saved', '调用者修改读取副本不得污染已确认缓存');
  const coldStore = createFoundationStore({ client: h.backend.client, contextProvider: identityProvider });
  assert.equal((await coldStore.readRecord('floor', floorId)).data.content.canonicalContent, originalContent);

  store.invalidate();
  h.backend.records.delete(`chat-${CHAT}/v3-floor-${floorId}`);
  root = await store.readRoot();
  await assert.rejects(store.commitRoot(root.data, root.revision), error => error?.code === 'V3_STORE_FLOOR_MISSING');
});

test('后端恢复得到相同 stableBoundary，warm reconcile 不按楼读取详情', async () => {
  const h = harness();
  const first = await h.runtime.start();
  const readsBefore = h.backend.calls.filter(call => call[0] === 'get').length;
  const warm = await h.runtime.refreshStatus('manualRefresh', { verifyRoot: true });
  assert.deepEqual(warm.stableBoundary, first.stableBoundary);
  const readsAfterWarm = h.backend.calls.filter(call => call[0] === 'get').length;
  assert.equal(readsAfterWarm, readsBefore + 1, 'warm 人工刷新只核一次 root，不按楼读取详情');
  const secondStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const secondRuntime = createFoundationRuntime({ hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }), store: secondStore, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(), now: () => new Date('2026-09-02T00:00:00.000Z'), logger: { warn() {} } });
  const recovered = await secondRuntime.start();
  assert.deepEqual(recovered.stableBoundary, first.stableBoundary);
  const coldReads = h.backend.calls.filter(call => call[0] === 'get').length - readsAfterWarm;
  const activeRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const activeCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${activeRoot.headCheckpointId}`).data;
  const runtimeIndexCount = activeCheckpoint.producedRefs.indexes.filter(key => key.startsWith('v3-index-floorOrder-') || key.startsWith('v3-index-fingerprint-')).length;
  assert.equal(coldReads, 3 + activeCheckpoint.producedRefs.floors.length + runtimeIndexCount,
    'get-only 后端冷恢复只读取 root + checkpoint + run + N floors + 运行时所需索引');
  assert.equal(activeCheckpoint.indexLayout, 'floorOrder-v1');
  assert.equal(runtimeIndexCount, activeCheckpoint.producedRefs.indexes.length, '新布局只有运行时真正使用的楼序索引');
});

test('明确 legacy 快照缺失可重建索引时从 root 可达 FloorRecord 重封口，不读取旧世代', async () => {
  const h = harness();
  await h.runtime.start();
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  const run = h.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.runId}`).data;
  delete root.sourceSnapshotFingerprint;
  delete checkpoint.sourceSnapshotFingerprint;
  delete run.inputSnapshotFingerprint;
  h.backend.records.delete(`chat-${CHAT}/${checkpoint.producedRefs.indexes[0]}`);
  const store = createFoundationStore({ client: h.backend.client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const runtime = createFoundationRuntime({ hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }), store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(10000), now: () => new Date('2026-09-02T00:00:00.000Z'), logger: { warn() {} } });
  const state = await runtime.start();
  assert.equal(state.status, 'ready');
  assert.equal(state.stableCount, 2);
  assert.notEqual(state.headCheckpointId, root.headCheckpointId);
});

test('新布局各读模式只读楼序索引，并将其视为完整索引集', async () => {
  const h = harness();
  await h.runtime.start();
  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  h.backend.calls.splice(0);
  const projected = await store.readReachable({ mode: 'projection' });
  assert.equal(projected.status, 'ready');
  assert.equal(projected.indexesComplete, true);
  const projectionIndexGets = h.backend.calls.filter(call => call[0] === 'get' && call[2].startsWith('v3-index-')).map(call => call[2]);
  assert.ok(projectionIndexGets.length > 0);
  assert.ok(projectionIndexGets.every(key => key.startsWith('v3-index-floorOrder-')));

  h.backend.calls.splice(0);
  const runtime = await store.readReachable({ mode: 'runtime' });
  const runtimeIndexGets = h.backend.calls.filter(call => call[0] === 'get' && call[2].startsWith('v3-index-')).map(call => call[2]);
  assert.ok(runtimeIndexGets.length > 0);
  assert.ok(runtimeIndexGets.every(key => key.startsWith('v3-index-floorOrder-') || key.startsWith('v3-index-fingerprint-')));
  assert.equal(runtime.indexesComplete, true);

  h.backend.calls.splice(0);
  const full = await store.readReachable();
  assert.equal(full.indexesComplete, true);
  assert.equal(h.backend.calls.filter(call => call[0] === 'get' && call[2].startsWith('v3-index-')).length, full.checkpoint.producedRefs.indexes.length);
});

test('67 楼/15 实体同形输入在内存 backend 实测新旧索引 PUT，并对照分批冷读', async () => {
  const h = harness(Array.from({ length: 67 }, (_, index) => assistant(`统计楼-${index + 1}`)));
  await h.runtime.start();
  await anchorLatest(h, '确认第 53 楼');
  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });

  h.backend.calls.splice(0);
  const current = await store.readReachable();
  const newReadGets = h.backend.calls.filter(call => call[0] === 'get').length;
  assert.equal(current.status, 'ready');
  assert.equal(current.floors.length, 67);
  assert.equal(newReadGets, 71, '逐条回落完整冷读为 root + checkpoint + run + 67 floors + 1 floorOrder');

  const requests = [];
  const batchClient = createBackendClient({ fetchImpl: async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith('/v1/health')) return { ok: true, status: 200, json: async () => ({ ok: true,
      api: { current: 1, supported: [1] }, capabilities: { records: true, optimisticRevision: true, recordBatchRead: true } }) };
    if (url.includes('/v1/record-batch/')) {
      const { recordIds } = JSON.parse(options.body);
      const collection = decodeURIComponent(url.split('/').at(-1));
      return { ok: true, status: 200, json: async () => recordIds.map(recordId => {
        const record = h.backend.records.get(`${collection}/${recordId}`);
        return record
          ? { recordId, status: 200, envelope: { schemaVersion: 1, revision: record.revision,
            generationId: '11111111-1111-4111-8111-111111111111', createdAt: record.createdAt, updatedAt: record.createdAt,
            data: structuredClone(record.data) } }
          : { recordId, status: 404, error: 'not_found', message: 'Record not found' };
      }) };
    }
    const parts = url.split('/');
    const collection = decodeURIComponent(parts.at(-2)), recordId = decodeURIComponent(parts.at(-1));
    const record = h.backend.records.get(`${collection}/${recordId}`);
    return record
      ? { ok: true, status: 200, json: async () => ({ schemaVersion: 1, revision: record.revision,
        generationId: '11111111-1111-4111-8111-111111111111', createdAt: record.createdAt, updatedAt: record.createdAt,
        data: structuredClone(record.data) }) }
      : { ok: false, status: 404, json: async () => ({}) };
  } });
  const batchStore = createFoundationStore({ client: batchClient, contextProvider: () => ({ hostChatId: h.context.chatId,
    chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const batchRead = await batchStore.readReachable();
  const batchCalls = requests.filter(call => call.url.includes('/v1/record-batch/'));
  const floorBatches = batchCalls.map(call => JSON.parse(call.options.body).recordIds).filter(ids => ids.every(id => id.startsWith('v3-floor-')));
  assert.equal(batchRead.status, 'ready');
  assert.equal(batchRead.floors.length, 67);
  assert.ok(batchCalls.length >= 2, '正式冷读应批量读取楼记录和索引');
  assert.ok(batchCalls.every(call => JSON.parse(call.options.body).recordIds.length <= 64), 'getMany 单批最多 64 条');
  const floorBatchSizes = floorBatches.map(ids => ids.length);
  assert.deepEqual(floorBatchSizes, [64, 3], '67 条 FloorRecord 按 64+3 分组且结果顺序保持');
  assert.deepEqual(batchRead.floors.map(floor => floor.id), current.floors.map(floor => floor.id));
  assert.equal(requests.filter(call => call.url.endsWith('/v1/health')).length, 1, '未预热 capability 时由真实 BackendClient 惰性协商一次');
  assert.equal(requests.filter(call => !call.options.method && !call.url.endsWith('/v1/health')).length, 3, 'root、checkpoint、run 仍逐条读取');

  const entities = Array.from({ length: 15 }, (_, index) => ({
    id: `${String(index + 1).padStart(8, '0')}-dddd-4ddd-8ddd-${String(index + 1).padStart(12, '0')}`,
    displayName: `统计人物-${index + 1}`,
    aliases: [{ name: `别名-${index + 1}`, normalized: `别名-${index + 1}` }],
  }));
  const newIndexes = await buildFoundationIndexes({
    chatId: CHAT, narrativeGeneration: current.root.narrativeGeneration, checkpointId: OTHER_CHAT,
    floors: current.floors, candidates: [], entities, now: '2026-09-02T00:00:00.000Z',
  });
  const legacyIndexes = await buildLegacyIndexFixture({
    chatId: CHAT, narrativeGeneration: current.root.narrativeGeneration,
    checkpointId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', floors: current.floors, entities,
  });
  h.backend.calls.splice(0);
  await Promise.all(newIndexes.map(index => store.putRecord(index)));
  const newIndexPuts = h.backend.calls.filter(call => call[0] === 'put').length;
  h.backend.calls.splice(0);
  await Promise.all(legacyIndexes.map(index => store.putRecord(index)));
  const legacyIndexPuts = h.backend.calls.filter(call => call[0] === 'put').length;
  assert.equal(newIndexPuts, 1);
  assert.equal(legacyIndexPuts, legacyIndexes.length);

  const legacy = await installLegacyIndexFixture(h);
  h.backend.calls.splice(0);
  const legacyCold = await store.readReachable();
  const legacyReadGets = h.backend.calls.filter(call => call[0] === 'get').length;
  assert.equal(legacyCold.status, 'ready');
  assert.equal(legacyCold.floors.length, current.floors.length);
  assert.equal(legacyReadGets, 3 + current.floors.length + legacy.indexes.length);
});

test('CSE settled 批读传输失败仍保留已保存摘要与核心记忆', async () => {
  const h = harness([assistant('上一楼稳定摘要'), user('确认上一楼'), assistant('摘要正文应保留'), user('确认本楼')]);
  await h.runtime.start();
  const started = await h.runtime.refreshStatus();
  assert.equal(started.status, 'ready');
  const floor = h.runtime.getReachable().floors.at(-1);
  assert.ok(floor, '夹具先建立可用稳定楼');
  const task = async options => JSON.parse(options.taskMessages[0].content).task === 'extractFloorSemantics'
    ? { jsonData: { summary: '本地夹具保存的核心摘要' } }
    : { jsonData: reviewedCsePacket(options) };
  const memoryRuntime = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: task, generateUtilityTask: task, now: () => new Date('2026-09-02T00:00:00.000Z'),
    newUuid: uuidFactory(40000), logger: { warn() {} } });
  await memoryRuntime.start();
  await memoryRuntime.extractFloor(floor.id);
  const before = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(before.floorMemories.length, 1);
  assert.equal(before.stateDeltas.length, 1, '夹具已保存对应 CSE delta');
  const beforeMemory = before.floorMemories[0];
  const batchCalls = [];
  const client = {
    get: (...args) => h.backend.client.get(...args),
    put: (...args) => h.backend.client.put(...args),
    async getMany(collection, recordIds) {
      batchCalls.push(recordIds);
      if (recordIds.some(id => id.startsWith('v3-state-delta-'))) throw new Error('simulated CSE batch transport failure');
      return recordIds.map(recordId => {
        const saved = h.backend.records.get(`${collection}/${recordId}`);
        return saved ? { recordId, status: 200, envelope: { schemaVersion: 1, revision: saved.revision,
          generationId: '11111111-1111-4111-8111-111111111111', createdAt: saved.createdAt, updatedAt: saved.createdAt,
          data: structuredClone(saved.data) } } : { recordId, status: 404 };
      });
    },
  };
  const store = createFoundationStore({ client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT,
    characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const fallback = await store.readReachable({ mode: 'runtime', allowRecallCseFallback: true });
  assert.ok(batchCalls.some(ids => ids.some(id => id.startsWith('v3-state-delta-'))), '正式 settled delta 批读触发传输错误');
  assert.equal(fallback.status, 'ready');
  assert.equal(fallback.cseUnavailable, true, '读取能力降级只标记 CSE 不可用');
  assert.deepEqual(fallback.floorMemories.map(({ id, floorId, summary }) => ({ id, floorId, summary })),
    [{ id: beforeMemory.id, floorId: beforeMemory.floorId, summary: beforeMemory.summary }]);
  assert.equal(fallback.floorMemories[0].summary.aiText, '本地夹具保存的核心摘要');
});

test('无布局标识的旧 checkpoint 冷读按四类索引校验，首次新提交自然切换到 floorOrder-v1', async () => {
  const h = harness();
  await h.runtime.start();
  const legacy = await installLegacyIndexFixture(h);
  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const cold = await store.readReachable();
  assert.equal(cold.checkpoint.indexLayout, null);
  assert.ok(cold.indexes.some(index => index.kind === 'fingerprint'));
  assert.ok(cold.indexes.some(index => index.kind === 'reverseRef'));

  h.context.chat.push(user('锚定 C'));
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(9000),
    now: () => new Date('2026-09-02T00:10:00.000Z'), logger: { warn() {} },
  });
  assert.equal((await runtime.start()).status, 'ready');
  const upgraded = await store.readReachable();
  assert.equal(upgraded.checkpoint.indexLayout, 'floorOrder-v1');
  assert.ok(upgraded.indexes.every(index => index.kind === 'floorOrder'));
  assert.ok(legacy.keys.every(key => h.backend.records.has(`chat-${CHAT}/${key}`)), '旧辅助索引保留为不可达历史记录');
});

test('旧索引图的首次实际 CSE 提交重建 floorOrder，后续提交复用新索引', async () => {
  const h = harness([assistant('旧图楼'), user('确认旧图楼'), assistant('待分析楼'), user('确认待分析楼')]);
  await h.runtime.start();
  const task = async options => JSON.parse(options.taskMessages[0].content).task === 'extractFloorSemantics'
    ? { jsonData: { summary: '旧图 CSE 回归摘要' } }
    : { jsonData: reviewedCsePacket(options) };
  const memoryRuntime = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: task, generateUtilityTask: task, now: () => new Date('2026-09-02T00:00:00.000Z'),
    newUuid: uuidFactory(12000), logger: { warn() {} } });
  await memoryRuntime.start();
  const floor = h.runtime.getReachable().floors.at(-1);
  await memoryRuntime.extractFloor(floor.id, { analyzeState: false });
  const legacy = await installLegacyIndexFixture(h);
  assert.equal((await h.store.readReachable({ mode: 'runtime', bypassCache: true })).stateDeltas.length, 0);
  const indexPuts = [];
  h.backend.setBeforePut(({ key, data }) => { if (data?.recordType === 'index') indexPuts.push(key); });
  const first = await memoryRuntime.retryStateAnalysis(floor.id);
  assert.equal(first.lastCseError, null);
  assert.ok(indexPuts.length > 0, '旧布局首次实际 CSE 提交必须写入 floorOrder 索引');
  const upgraded = await h.store.readReachable({ mode: 'runtime', bypassCache: true });
  assert.equal(upgraded.checkpoint.indexLayout, 'floorOrder-v1');
  assert.ok(upgraded.indexes.every(index => index.kind === 'floorOrder'));
  assert.ok(legacy.keys.every(key => h.backend.records.has(`chat-${CHAT}/${key}`)), '旧索引仍保留');
  indexPuts.length = 0;
  const second = await memoryRuntime.retryStateAnalysis(floor.id);
  assert.equal(second.lastCseError, null);
  assert.deepEqual(indexPuts, [], '切换 floorOrder-v1 后重复提交应复用索引');
});

test('现代 active manifest 指向缺失索引时拒绝 ready，不冒充 legacy 重封口', async () => {
  const h = harness();
  await h.runtime.start();
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  h.backend.records.delete(`chat-${CHAT}/${checkpoint.producedRefs.indexes[0]}`);
  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  await assert.rejects(store.readReachable(), error => error?.code === 'V3_STORE_INDEX_MISSING');
});

test('150 AI 楼为 149 stable，追加 user 锚后 150；不持久化 user 正文并记录线性性能证据', async () => {
  const chat = [];
  for (let index = 1; index <= 150; index += 1) chat.push(user(`USER-SECRET-${index}`), assistant(`AI-${index}`));
  const h = harness(chat);
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 149);
  assert.equal(state.metrics.algorithm, 'ordered-O(n)');
  assert.ok(state.metrics.maximumChunkMs >= 0);
  state = await anchorLatest(h);
  assert.equal(state.stableCount, 150);
  const persisted = JSON.stringify([...h.backend.records.values()].map(item => item.data));
  assert.equal(persisted.includes('USER-SECRET'), false);
  assert.equal((persisted.match(/AI-/g) || []).length >= 150, true);
});

test('插件关闭时事件、start 与刷新均不读写后端', async () => {
  const h = harness();
  h.setEnabled(false);
  await h.runtime.setEnabled(false);
  await h.runtime.start();
  await h.runtime.refreshStatus();
  h.handlers.get('MESSAGE_RECEIVED')?.(2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.backend.calls.length, 0);
});

test('事件合同绑定正文与结构事件，但忽略纯渲染事件与 MESSAGE_UPDATED', async () => {
  const h = harness();
  for (const name of ['CHAT_CHANGED', 'MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MORE_MESSAGES_LOADED']) assert.equal(typeof h.handlers.get(name), 'function', name);
  assert.equal(h.handlers.has('CHARACTER_MESSAGE_RENDERED'), false);
  assert.equal(h.handlers.has('MESSAGE_UPDATED'), false);
  const before = h.backend.calls.length;
  h.handlers.get('MORE_MESSAGES_LOADED')();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.backend.calls.length, before);
});

test('official/Luker 新 AI 楼只由 MESSAGE_RECEIVED 触发一次地基收敛，并保持 N-1 边界', async () => {
  for (const enhanced of [false, true]) {
    const h = harness([assistant('A'), assistant('B'), assistant('C')], { enhanced });
    await h.runtime.start();
    const rootWritesBefore = h.backend.calls.filter(call => call[0] === 'put' && call[2] === 'v3-root').length;
    h.context.chat.push(assistant('D'));
    h.handlers.get('MESSAGE_RECEIVED')(3);
    h.handlers.get('CHARACTER_MESSAGE_RENDERED')?.(3);
    for (let attempt = 0; attempt < 100 && (h.runtime.getState().status !== 'ready' || h.runtime.getState().stableCount !== 3); attempt += 1) await new Promise(resolve => setTimeout(resolve, 2));
    const state = h.runtime.getState();
    assert.equal(state.chatId, CHAT);
    assert.equal(state.status, 'ready');
    assert.equal(state.stableCount, 3);
    assert.equal(state.pending.assistantSeq, 4);
    const rootWritesAfter = h.backend.calls.filter(call => call[0] === 'put' && call[2] === 'v3-root').length;
    assert.equal(rootWritesAfter - rootWritesBefore, 1, enhanced ? 'Luker' : 'official');
  }
});

test('300/600 楼扫描保持有序线性，并按 50 楼异步让步', async () => {
  for (const count of [300, 600]) {
    let yields = 0;
    const metrics = {};
    const result = await scanAssistantCandidates(Array.from({ length: count }, (_, index) => assistant(`floor-${index}`)), { metrics, yieldControl: async () => { yields += 1; } });
    assert.equal(result.length, count);
    assert.equal(result.at(-1).assistantSeq, count);
    assert.equal(yields, Math.floor(count / 50));
    assert.ok(metrics.maximumChunkMs >= 0);
  }
});

test('CHAT_CHANGED 使迟到扫描失效且不能串到新 chat', async () => {
  const h = harness(Array.from({ length: 60 }, (_, index) => assistant(`old-${index}`)));
  const pendingRun = h.runtime.start();
  h.setChat([assistant('new-A'), assistant('new-B')], OTHER_CHAT);
  h.handlers.get('CHAT_CHANGED')();
  await pendingRun;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal([...h.backend.records.keys()].some(key => key.startsWith(`chat-${CHAT}/v3-root`)), false);
  const state = h.runtime.getState();
  assert.ok([OTHER_CHAT, null].includes(state.chatId));
});

test('旧 epoch 身份准备迟到不得用 stale/null 覆盖已完成的新 chat', async () => {
  let prepareCalls = 0, releaseOld, oldStartedResolve;
  const oldStarted = new Promise(resolve => { oldStartedResolve = resolve; });
  const h = harness([assistant('old-A'), assistant('old-B')], {
    prepareSession: async () => {
      prepareCalls += 1;
      if (prepareCalls !== 1) return { status: 'ready' };
      oldStartedResolve();
      await new Promise(resolve => { releaseOld = resolve; });
      return { status: 'ready' };
    },
  });
  const oldRun = h.runtime.start();
  await oldStarted;
  h.setChat([assistant('new-A'), assistant('new-B')], OTHER_CHAT);
  h.handlers.get('CHAT_CHANGED')();
  for (let attempt = 0; attempt < 100 && (h.runtime.getState().status !== 'ready' || h.runtime.getState().chatId !== OTHER_CHAT); attempt += 1) await new Promise(resolve => setTimeout(resolve, 2));
  const newState = h.runtime.getState();
  assert.equal(newState.status, 'ready');
  assert.equal(newState.chatId, OTHER_CHAT);
  assert.equal(newState.stableCount, 1);
  releaseOld();
  await oldRun;
  const finalState = h.runtime.getState();
  assert.equal(finalState.status, 'ready');
  assert.equal(finalState.chatId, OTHER_CHAT);
  assert.equal(finalState.stableCount, 1);
});

test('聊天切换发生在 staged 写入途中时，旧 chat run 最终持久化 stale', async () => {
  const h = harness([assistant('A'), assistant('B'), assistant('C')]);
  await h.runtime.start();
  h.context.chat.push(assistant('D'));
  let releaseIndex;
  let signalBlocked;
  const blocked = new Promise(resolve => { signalBlocked = resolve; });
  const release = new Promise(resolve => { releaseIndex = resolve; });
  let held = false;
  h.backend.setBeforePut(async ({ key }) => {
    if (held || !key.startsWith('v3-index-')) return;
    held = true;
    signalBlocked();
    await release;
  });
  const lateRun = h.runtime.refreshStatus();
  await blocked;
  h.setChat([assistant('new-A'), assistant('new-B')], OTHER_CHAT);
  h.handlers.get('CHAT_CHANGED')();
  releaseIndex();
  await lateRun;
  h.backend.setBeforePut(null);
  await new Promise(resolve => setTimeout(resolve, 20));
  const oldRuns = [...h.backend.records.entries()]
    .filter(([key, item]) => key.startsWith(`chat-${CHAT}/v3-run-`) && item.data.mode === 'incremental')
    .map(([, item]) => item.data);
  assert.equal(oldRuns.at(-1).phase, 'stale');
  assert.notEqual(h.runtime.getState().chatId, CHAT);
});

test('CHAT_CHANGED 先于 UUID 落盘时复用 session.prepare，最终 ready 且无未处理拒绝', async () => {
  const context = hostContext([assistant('A'), assistant('B')]);
  delete context.chatMetadata.qianqianjie;
  const handlers = new Map();
  context.eventTypes = Object.fromEntries(EVENT_NAMES.map(name => [name, name]));
  context.eventSource = { on: (name, handler) => handlers.set(name, handler) };
  const backend = backendHarness();
  let prepareCalls = 0;
  const prepareSession = async () => {
    prepareCalls += 1;
    await new Promise(resolve => setImmediate(resolve));
    context.chatMetadata.qianqianjie = { schemaVersion: 1, chatId: CHAT };
    return { status: 'ready' };
  };
  const identityProvider = () => ({ hostChatId: context.chatId, chatId: context.chatMetadata.qianqianjie?.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' });
  const store = createFoundationStore({ client: backend.client, contextProvider: identityProvider });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => context } } }),
    store, contextProvider: () => context, prepareSession, scanCandidates: legacyScanner, newUuid: uuidFactory(8000),
    now: () => new Date('2026-09-02T00:00:00.000Z'), logger: { warn() {} },
  });
  runtime.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const ready = waitForRuntimeStatus(runtime, 'ready', 'CHAT_CHANGED 后地基未收敛');
    handlers.get('CHAT_CHANGED')();
    await ready;
  } finally { process.off('unhandledRejection', onUnhandled); }
  assert.equal(prepareCalls, 1);
  assert.equal(runtime.getState().status, 'ready');
  assert.equal(runtime.getState().chatId, CHAT);
  assert.deepEqual(unhandled, []);
});

test('AI0尚未稳定时保持待记录，首个USER稳定后继续正常地基准备，真实身份错误仍可见', async () => {
  let session;
  const waiting = harness([assistant('AI0 正文仍在生成')], { prepareSession: () => session.prepare() });
  waiting.context.chatId = '';
  session = createChatSession({ contextProvider: () => waiting.context });
  const waitingState = await waiting.runtime.start();
  assert.equal(waitingState.status, 'uninitialized');
  assert.equal(waitingState.lastError, null);
  assert.equal(waiting.backend.calls.length, 0, '宿主尚未建立聊天时不应读取记忆后端');

  let currentSession;
  const progressing = harness([assistant('AI0 正文')], { prepareSession: () => currentSession.prepare() });
  currentSession = createChatSession({ contextProvider: () => progressing.context });
  const initial = await progressing.runtime.start();
  assert.equal(initial.status, 'uninitialized', '没有稳定边界时AI0正文只显示待记录状态');
  assert.equal(initial.inspectedStableCount, 0);
  progressing.context.chat.push(user('首个USER'));
  const continued = await progressing.runtime.refreshStatus();
  assert.equal(continued.status, 'ready');
  assert.equal(continued.stableCount, 1);
  assert.deepEqual(progressing.runtime.getReachable().floors.map(floor => floor.content.canonicalContent), ['AI0 正文']);

  let failedSession;
  const failed = harness([assistant('AI0 正文')], { prepareSession: () => failedSession.prepare() });
  failedSession = createChatSession({ contextProvider: () => failed.context, identityCoordinator: {
    async prepare() { throw Object.assign(new Error('聊天身份保存失败，请检查宿主聊天存档。'), { code: 'QQJ_TARGET_CHAT_SAVE_FAILED' }); },
  } });
  const failedState = await failed.runtime.start();
  assert.equal(failedState.status, 'error');
  assert.match(failedState.lastError, /聊天身份保存失败/u);
});

test('同 chat 两个并发 run 只有一个 root CAS 合法提交', async () => {
  const h = harness([assistant('A'), assistant('B'), assistant('C')]);
  const secondStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const second = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store: secondStore, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(9000),
    now: () => new Date('2026-09-02T00:00:00.000Z'), logger: { warn() {} },
  });
  let releaseFirst;
  let signalFirst;
  const firstAtRoot = new Promise(resolve => { signalFirst = resolve; });
  const firstRelease = new Promise(resolve => { releaseFirst = resolve; });
  let held = false;
  h.backend.setBeforePut(async ({ key }) => {
    if (key !== 'v3-root' || held) return;
    held = true;
    signalFirst();
    await firstRelease;
  });
  const first = h.runtime.start();
  await firstAtRoot;
  const secondResult = await second.start();
  releaseFirst();
  const outcomes = [await first, secondResult];
  h.backend.setBeforePut(null);
  assert.ok(outcomes.some(item => item.status === 'ready'));
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.equal(checkpoint.floorRange.toAssistantSeq, 2);
});

test('swipe 删除未选项不回退，无锚当前正文替换保留原楼待核', async () => {
  const swiped = (values, selected) => ({ is_user: false, is_system: false, mes: values[selected], swipes: values, swipe_id: selected });
  const h = harness([swiped(['A0', 'A1'], 0), assistant('B'), assistant('C')]);
  await h.runtime.start();
  await anchorLatest(h);
  const rootBefore = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`).data);
  const floorIdsBefore = h.runtime.getReachable().floors.map(floor => floor.id);
  h.context.chat[0] = swiped(['A0'], 0);
  let state = await h.runtime.refreshStatus();
  assert.equal(state.headCheckpointId, rootBefore.headCheckpointId);
  h.context.chat[0] = swiped(['A2'], 0);
  state = await h.runtime.refreshStatus();
  assert.equal(state.status, 'needsReview');
  assert.equal(h.runtime.getReachable().floors[0].id, floorIdsBefore[0]);
  assert.equal(h.runtime.getReachable().floors[0].content.canonicalContent, 'A0');
  assert.equal(state.stableBoundary.floorId, rootBefore.stableBoundary.floorId);
});

test('user 楼编辑不改正式链；未摘要稳定 AI 大面积重写只提交对应楼', async () => {
  const h = harness([assistant('A'), user('x'), assistant('B'), user('y'), assistant('C'), assistant('D')]);
  await h.runtime.start();
  await anchorLatest(h);
  const before = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  h.context.chat[1].mes = 'edited user only';
  let state = await h.runtime.refreshStatus();
  assert.equal(state.headCheckpointId, before.headCheckpointId);
  h.context.chat.splice(2, 2, assistant('B-rewritten'), user('replacement-anchor'));
  state = await h.runtime.refreshStatus();
  assert.equal(state.lastRun.result, 'committed');
});

test('malformed Schema、断裂 predecessor、错误 index ref 都阻止 foundation 提交验证', async () => {
  const h = harness();
  await h.runtime.start();
  const root = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`).data);
  const checkpoint = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data);
  const run = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.runId}`).data);
  const floors = checkpoint.producedRefs.floors.map(id => structuredClone(h.backend.records.get(`chat-${CHAT}/v3-floor-${id}`).data));
  const indexes = checkpoint.producedRefs.indexes.map(key => structuredClone(h.backend.records.get(`chat-${CHAT}/${key}`).data));
  const valid = { root, checkpoint, run, floors, indexes, indexKeys: checkpoint.producedRefs.indexes };
  assert.equal((await validatePreparedFoundation(valid)).referencesValid, true);
  const malformed = structuredClone(valid);
  malformed.floors[0].schemaVersion = 2;
  await assert.rejects(validatePreparedFoundation(malformed), /V3_FLOOR_INVALID/);
  const broken = structuredClone(valid);
  broken.floors[1].predecessorFloorId = null;
  await assert.rejects(validatePreparedFoundation(broken), /V3_GRAPH_FLOOR_ORDER_INVALID/);
  const wrongRef = structuredClone(valid);
  wrongRef.indexes.find(index => index.kind === 'floorOrder').entries[0].refs[0].recordId = OTHER_CHAT;
  await assert.rejects(validatePreparedFoundation(wrongRef), /V3_GRAPH_INDEX_/);
});

test('FloorRecord 正文与 canonicalFingerprint 必须本地互证，冷读取与 staged 复用同样拒绝损坏', async () => {
  const h = harness();
  await h.runtime.start();
  const root = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`).data);
  const checkpoint = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data);
  const run = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.runId}`).data);
  const floors = checkpoint.producedRefs.floors.map(id => structuredClone(h.backend.records.get(`chat-${CHAT}/v3-floor-${id}`).data));
  const indexes = checkpoint.producedRefs.indexes.map(key => structuredClone(h.backend.records.get(`chat-${CHAT}/${key}`).data));
  const base = { root, checkpoint, run, floors, indexes, indexKeys: [...checkpoint.producedRefs.indexes] };

  const canonicalOnly = structuredClone(base);
  canonicalOnly.floors[0].content.canonicalContent = '正文已损坏';
  await assert.rejects(validatePreparedFoundation(canonicalOnly), /V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID/);

  const fingerprintOnly = structuredClone(base);
  fingerprintOnly.floors[0].content.canonicalFingerprint = `sha256:${await sha256('伪造指纹')}`;
  await assert.rejects(validatePreparedFoundation(fingerprintOnly), /V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID/);

  const contentAndFingerprint = structuredClone(base);
  contentAndFingerprint.floors[0].content.canonicalContent = '正文与指纹一起被改';
  contentAndFingerprint.floors[0].content.canonicalFingerprint = `sha256:${await sha256(contentAndFingerprint.floors[0].content.canonicalContent)}`;
  await assert.rejects(validatePreparedFoundation(contentAndFingerprint), /V3_GRAPH_FINGERPRINT_LIST_INVALID/);

  const activeFloorKey = `chat-${CHAT}/v3-floor-${checkpoint.producedRefs.floors[0]}`;
  h.backend.records.get(activeFloorKey).data.content.canonicalContent = '冷读取损坏正文';
  const coldStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  await assert.rejects(coldStore.readReachable(), /V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID/);

  const staged = harness([assistant('A'), assistant('B'), assistant('C'), assistant('D')]);
  staged.backend.setFailPutPrefix('v3-index-');
  assert.equal((await staged.runtime.start()).status, 'error');
  const stagedFloor = [...staged.backend.records.entries()].find(([, envelope]) => envelope.data.recordType === 'floor');
  stagedFloor[1].data.content.canonicalContent = '损坏的 staged 正文';
  staged.backend.setFailPutPrefix(null);
  const stagedStore = createFoundationStore({
    client: staged.backend.client,
    contextProvider: () => ({ hostChatId: staged.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const stagedRuntime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => staged.context } } }),
    store: stagedStore, contextProvider: () => staged.context, scanCandidates: legacyScanner, newUuid: uuidFactory(13500),
    now: () => new Date('2026-09-02T00:30:00.000Z'), logger: { warn() {} },
  });
  const stagedState = await stagedRuntime.start();
  assert.equal(stagedState.status, 'error');
  assert.equal(stagedState.lastError, '处理聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
});

test('active checkpoint 的 committing run 冷启动幂等收敛 completed，非 active run 保持不变', async () => {
  const h = harness();
  await h.runtime.start();
  const firstRoot = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`).data);
  const firstCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${firstRoot.headCheckpointId}`).data;
  const firstRunKey = `chat-${CHAT}/v3-run-${firstCheckpoint.runId}`;
  h.backend.records.get(firstRunKey).data.phase = 'committing';

  const coldStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const coldRuntime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store: coldStore, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(13700),
    now: () => new Date('2026-09-02T00:45:00.000Z'), logger: { warn() {} },
  });
  const recovered = await coldRuntime.start();
  assert.equal(recovered.status, 'ready');
  assert.equal(h.backend.records.get(`chat-${CHAT}/v3-root`).data.headCheckpointId, firstRoot.headCheckpointId);
  assert.equal(h.backend.records.get(firstRunKey).data.phase, 'completed');
  assert.equal(recovered.lastRun.phase, 'completed');

  h.context.chat.push(assistant('D'));
  await coldRuntime.refreshStatus();
  const secondRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  assert.notEqual(secondRoot.headCheckpointId, firstRoot.headCheckpointId);
  h.backend.records.get(firstRunKey).data.phase = 'committing';
  const latestStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const latestRuntime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store: latestStore, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(13800),
    now: () => new Date('2026-09-02T00:50:00.000Z'), logger: { warn() {} },
  });
  assert.equal((await latestRuntime.start()).status, 'ready');
  assert.equal(h.backend.records.get(firstRunKey).data.phase, 'committing');
});

test('新布局 root indexManifest 必须精确覆盖 floorOrder，且拒绝辅助索引', async () => {
  const h = harness();
  await h.runtime.start();
  const root = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`).data);
  const checkpoint = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data);
  const run = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.runId}`).data);
  const floors = checkpoint.producedRefs.floors.map(id => structuredClone(h.backend.records.get(`chat-${CHAT}/v3-floor-${id}`).data));
  const indexes = checkpoint.producedRefs.indexes.map(key => structuredClone(h.backend.records.get(`chat-${CHAT}/${key}`).data));
  const base = { root, checkpoint, run, floors, indexes, indexKeys: [...checkpoint.producedRefs.indexes] };
  assert.equal(checkpoint.indexLayout, 'floorOrder-v1');
  assert.ok(indexes.length > 0);
  assert.ok(indexes.every(index => index.kind === 'floorOrder'));

  const missing = structuredClone(base);
  missing.root.indexManifest.floor = [];
  await assert.rejects(validatePreparedFoundation(missing), /V3_GRAPH_ROOT_INDEX_MANIFEST_INVALID/);

  const extra = structuredClone(base);
  extra.root.indexManifest.floor.push('v3-index-floorOrder-0-extra');
  await assert.rejects(validatePreparedFoundation(extra), /V3_GRAPH_ROOT_INDEX_MANIFEST_INVALID/);

  const duplicate = structuredClone(base);
  duplicate.root.indexManifest.floor.push(duplicate.root.indexManifest.floor[0]);
  await assert.rejects(validatePreparedFoundation(duplicate), /V3_GRAPH_ROOT_INDEX_MANIFEST_INVALID/);

  const wrongBucket = structuredClone(base);
  const floorKey = wrongBucket.indexKeys[0];
  wrongBucket.root.indexManifest.floor = [];
  wrongBucket.root.indexManifest.reverseRef.push(floorKey);
  await assert.rejects(validatePreparedFoundation(wrongBucket), /V3_GRAPH_ROOT_INDEX_MANIFEST_INVALID/);

  const auxiliary = structuredClone(base);
  const legacyIndexes = await buildLegacyIndexFixture({ chatId: checkpoint.chatId, narrativeGeneration: checkpoint.narrativeGeneration, checkpointId: checkpoint.id, floors });
  const fingerprint = legacyIndexes.find(index => index.kind === 'fingerprint');
  const fingerprintKey = `v3-index-${fingerprint.kind}-${fingerprint.shard}-${fingerprint.id}`;
  auxiliary.indexes.push(fingerprint);
  auxiliary.indexKeys.push(fingerprintKey);
  auxiliary.checkpoint.producedRefs.indexes.push(fingerprintKey);
  auxiliary.root.indexManifest.floor.push(fingerprintKey);
  await assert.rejects(validatePreparedFoundation(auxiliary), /V3_GRAPH_INDEX_LAYOUT_INVALID/);
});

test('513 楼新布局只写 floorOrder 分页，冷恢复可读', async () => {
  const h = harness(Array.from({ length: 513 }, () => assistant('same-content')));
  await h.runtime.start();
  const state = await anchorLatest(h);
  assert.equal(state.stableCount, 513);
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  const indexes = checkpoint.producedRefs.indexes.map(key => h.backend.records.get(`chat-${CHAT}/${key}`).data);
  assert.equal(checkpoint.indexLayout, 'floorOrder-v1');
  assert.deepEqual(indexes.map(index => [index.kind, index.shard, index.entryCount]), [
    ['floorOrder', '0', 128], ['floorOrder', '1', 128], ['floorOrder', '2', 128], ['floorOrder', '3', 128], ['floorOrder', '4', 1],
  ]);
  assert.deepEqual(root.indexManifest.entity, []);
  assert.deepEqual(root.indexManifest.reverseRef, []);
  const store = createFoundationStore({ client: h.backend.client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const recovered = await store.readReachable();
  assert.equal(recovered.floors.length, 513);
});

test('A-old与无锚A-new交错CAS保赢方存档，身份待核不猜楼自动重基', async () => {
  const h = harness([assistant('A-old'), assistant('B'), assistant('C')]);
  const secondStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const second = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store: secondStore, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(12000),
    now: () => new Date('2026-09-02T00:00:01.000Z'), logger: { warn() {} },
  });
  let rootArrival = 0;
  let signalOld;
  let signalNew;
  let releaseOld;
  let releaseNew;
  let signalFirstRebase;
  let signalBothRebases;
  let releaseRebases;
  let signalOldRebaseCas;
  let releaseOldRebaseCas;
  let releaseSecondSealing;
  let rebaseArrival = 0;
  const oldAtCas = new Promise(resolve => { signalOld = resolve; });
  const newAtCas = new Promise(resolve => { signalNew = resolve; });
  const holdOld = new Promise(resolve => { releaseOld = resolve; });
  const holdNew = new Promise(resolve => { releaseNew = resolve; });
  const firstRebase = new Promise(resolve => { signalFirstRebase = resolve; });
  const bothRebases = new Promise(resolve => { signalBothRebases = resolve; });
  const holdRebases = new Promise(resolve => { releaseRebases = resolve; });
  const holdSecondSealing = new Promise(resolve => { releaseSecondSealing = resolve; });
  const oldRebaseCas = new Promise(resolve => { signalOldRebaseCas = resolve; });
  const holdOldRebaseCas = new Promise(resolve => { releaseOldRebaseCas = resolve; });
  h.backend.setBeforePut(async ({ key, data }) => {
    if (key === 'v3-root') {
      rootArrival += 1;
      if (rootArrival === 1) { signalOld(); await holdOld; }
      else if (rootArrival === 2) { signalNew(); await holdNew; }
      else if (rootArrival === 3) { signalOldRebaseCas(); await holdOldRebaseCas; }
    }
    // 两边都已读过不存在的重基 run，才让先到的一边开始写。
    if (data.parentCheckpointId && data.recordType === 'run' && data.phase === 'capturing') {
      rebaseArrival += 1;
      if (rebaseArrival === 1) signalFirstRebase();
      if (rebaseArrival === 2) signalBothRebases();
      await holdRebases;
    }
    // 后到的一边先读到赢方已写的快照及最新 run 版本，再记录自身的冲突。
    if (data.parentCheckpointId && data.recordType === 'run' && data.phase === 'sealing' && data.updatedAt === '2026-09-02T00:00:01.000Z') {
      await holdSecondSealing;
    }
  });
  const oldPromise = h.runtime.start();
  await oldAtCas;
  h.context.chat[0] = assistant('A-new');
  const newPromise = second.start();
  await newAtCas;
  releaseOld();
  await firstRebase;
  releaseNew();
  await bothRebases;
  releaseRebases();
  await oldRebaseCas;
  releaseSecondSealing();
  await newPromise;
  releaseOldRebaseCas();
  await oldPromise;
  h.backend.setBeforePut(null);
  const reachable = await secondStore.readReachable();
  assert.equal(reachable.status, 'ready');
  assert.equal(reachable.floors[0].content.canonicalContent, 'A-old');
  assert.equal(second.getState().status, 'error');
  assert.equal(second.getState().activeRun, null);
  assert.equal(second.getState().lastRun.phase, 'retryableError');
  // With unchanged floorOrder shards reused, this race now surfaces the
  // equivalent checkpoint conflict instead of an index-record conflict.
  assert.match(second.getState().lastError, /待提交的记忆快照发生冲突/u);
  assert.equal(reachable.root.sourceSnapshotFingerprint, reachable.checkpoint.sourceSnapshotFingerprint);
  const oldFloors = [...h.backend.records.values()].filter(item => item.data.recordType === 'floor' && item.data.content.canonicalContent === 'A-old');
  assert.ok(oldFloors.length > 0);
  const oldRunIds = new Set(oldFloors.map(item => item.data.processing.runId));
  const oldRuns = [...h.backend.records.values()].filter(item => item.data.recordType === 'run' && oldRunIds.has(item.data.id));
  assert.ok(oldRuns.length > 0, '原输入运行记录保留供诊断');
  assert.equal(h.backend.records.get(`chat-${CHAT}/v3-run-${reachable.checkpoint.runId}`)?.data.phase, 'completed', '赢方checkpoint所引用的正式run已完成');
});

test('CAS在途出现无锚新正文时保正式存档待核，且无未处理拒绝', async () => {
  const h = harness([assistant('A-old'), assistant('B'), assistant('C')]);
  let mutated = false;
  h.backend.setBeforePut(async ({ key }) => {
    if (key !== 'v3-root' || mutated) return;
    mutated = true;
    h.context.chat[0] = assistant('A-new');
  });
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const state = await h.runtime.start();
    assert.equal(state.status, 'needsReview');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    h.backend.setBeforePut(null);
  }
  const store = createFoundationStore({ client: h.backend.client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const reachable = await store.readReachable();
  assert.equal(reachable.floors[0].content.canonicalContent, 'A-old');
  assert.equal(reachable.root.sourceSnapshotFingerprint, reachable.checkpoint.sourceSnapshotFingerprint);
  assert.deepEqual(unhandled, []);
});

test('floorOrder 索引会重算 contentFingerprint，并拒绝错误 key、ref 与 id', async () => {
  const h = harness();
  await h.runtime.start();
  const root = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`).data);
  const checkpoint = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data);
  const run = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.runId}`).data);
  const floors = checkpoint.producedRefs.floors.map(id => structuredClone(h.backend.records.get(`chat-${CHAT}/v3-floor-${id}`).data));
  const indexes = checkpoint.producedRefs.indexes.map(key => structuredClone(h.backend.records.get(`chat-${CHAT}/${key}`).data));
  const base = { checkpoint, run, floors, indexes, indexKeys: [...checkpoint.producedRefs.indexes] };
  const resign = async (graph, indexPosition) => {
    const record = graph.indexes[indexPosition];
    record.contentFingerprint = `sha256:${await sha256(JSON.stringify([record.kind, record.shard, record.entries]))}`;
    record.id = await deterministicUuid(['index', record.sourceCheckpointId, record.kind, record.shard, record.entries]);
    const key = `v3-index-${record.kind}-${record.shard}-${record.id}`;
    graph.indexKeys[indexPosition] = key;
    graph.checkpoint.producedRefs.indexes[indexPosition] = key;
  };

  const fakeFingerprint = structuredClone(base);
  fakeFingerprint.indexes[0].contentFingerprint = `sha256:${'0'.repeat(64)}`;
  await assert.rejects(validatePreparedFoundation(fakeFingerprint), /V3_GRAPH_INDEX_FINGERPRINT_INVALID/);

  const wrongOrderKey = structuredClone(base);
  const orderAt = wrongOrderKey.indexes.findIndex(index => index.kind === 'floorOrder');
  wrongOrderKey.indexes[orderAt].entries[0].key = '99';
  await resign(wrongOrderKey, orderAt);
  await assert.rejects(validatePreparedFoundation(wrongOrderKey), /V3_GRAPH_FLOOR_ORDER_INDEX_INVALID/);

  const wrongId = structuredClone(base);
  wrongId.indexes[0].id = OTHER_CHAT;
  wrongId.indexKeys[0] = `v3-index-${wrongId.indexes[0].kind}-${wrongId.indexes[0].shard}-${OTHER_CHAT}`;
  wrongId.checkpoint.producedRefs.indexes[0] = wrongId.indexKeys[0];
  await assert.rejects(validatePreparedFoundation(wrongId), /V3_GRAPH_INDEX_ROUTE_INVALID/);

  const emptyRefs = structuredClone(base);
  const emptyRefsAt = emptyRefs.indexes.findIndex(index => index.kind === 'floorOrder');
  emptyRefs.indexes[emptyRefsAt].entries[0].refs = [];
  await resign(emptyRefs, emptyRefsAt);
  await assert.rejects(validatePreparedFoundation(emptyRefs), /V3_INDEX_INVALID/);
});

test('旧布局 reverseRef 同一哈希前缀超过 512 entries 时仍可按原规则读取定位', async () => {
  const ids = [];
  for (let value = 1; ids.length < 513; value += 1) {
    const raw = value.toString(16).padStart(32, '0').split('');
    raw[12] = '4'; raw[16] = '8';
    const id = `${raw.slice(0, 8).join('')}-${raw.slice(8, 12).join('')}-${raw.slice(12, 16).join('')}-${raw.slice(16, 20).join('')}-${raw.slice(20).join('')}`;
    if (createHash('sha256').update(id).digest('hex').startsWith('00')) ids.push(id);
  }
  const fingerprint = `sha256:${'a'.repeat(64)}`;
  const floors = ids.map((id, index) => ({
    id, assistantSeq: index + 1, hostLocator: { messageIndex: index, swipeId: 0, selectedSwipeIndex: 0 },
    content: { rawFingerprint: fingerprint, canonicalFingerprint: fingerprint },
  }));
  const indexes = await buildLegacyIndexFixture({
    chatId: CHAT, narrativeGeneration: OTHER_CHAT, checkpointId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    floors, candidates: [], now: '2026-09-02T00:00:00.000Z',
  });
  const reverse = indexes.filter(index => index.kind === 'reverseRef');
  assert.deepEqual(reverse.map(index => [index.shard, index.entryCount]), [['00-0', 512], ['00-1', 1]]);
  for (const id of ids) {
    const prefix = await reverseRefShardPrefix(id);
    assert.ok(reverse.some(index => index.shard.startsWith(`${prefix}-`) && index.entries.some(entry => entry.key === id)));
  }
});

test('部分 FloorRecord 写完后冷启动复用 staged，不重复写相同 FloorRecord', async () => {
  const h = harness([assistant('A'), assistant('B'), assistant('C'), assistant('D')]);
  h.backend.setFailPutPrefix('v3-index-');
  const failed = await h.runtime.start();
  assert.equal(failed.status, 'error');
  const floorPutsBefore = h.backend.calls.filter(call => call[0] === 'put' && call[2].startsWith('v3-floor-')).length;
  assert.equal(floorPutsBefore, 3);
  h.backend.setFailPutPrefix(null);
  const store = createFoundationStore({ client: h.backend.client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(14000),
    now: () => new Date('2026-09-02T01:00:00.000Z'), logger: { warn() {} },
  });
  const recovered = await runtime.start();
  assert.equal(recovered.status, 'ready');
  const floorPutsAfter = h.backend.calls.filter(call => call[0] === 'put' && call[2].startsWith('v3-floor-')).length;
  assert.equal(floorPutsAfter, floorPutsBefore, '已验证 staged FloorRecord 不应再次 put');
  const reachable = await store.readReachable();
  assert.deepEqual(reachable.floors.map(floor => floor.content.canonicalContent), ['A', 'B', 'C']);
});

test('staged floorOrder index entries 被篡改但保留旧摘要时，冷启动拒绝发布损坏 root', async () => {
  const h = harness([assistant('A'), assistant('B'), assistant('C'), assistant('D')]);
  h.backend.setConflictRoot(true);
  assert.equal((await h.runtime.start()).status, 'conflict');
  const stagedIndex = [...h.backend.records.values()]
    .find(item => item.data.recordType === 'index' && item.data.kind === 'floorOrder');
  assert.ok(stagedIndex);
  const oldFingerprint = stagedIndex.data.contentFingerprint;
  stagedIndex.data.entries[0].key = '99';
  assert.equal(stagedIndex.data.contentFingerprint, oldFingerprint);
  h.backend.setConflictRoot(false);

  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(14100),
    now: () => new Date('2026-09-02T01:10:00.000Z'), logger: { warn() {} },
  });
  const recovered = await runtime.start();
  assert.equal(recovered.status, 'error');
  assert.equal(recovered.lastError, '聊天记忆记录与待保存内容不一致，无法继续保存。请到“记忆管理”页点击“复制状态诊断”反馈。');
  assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), false);
  assert.equal((await store.readReachable()).status, 'uninitialized');
});

test('staged checkpoint inputFingerprints 被篡改但保留旧状态摘要时，冷启动拒绝假 ready', async () => {
  const h = harness([assistant('A'), assistant('B'), assistant('C'), assistant('D')]);
  h.backend.setConflictRoot(true);
  assert.equal((await h.runtime.start()).status, 'conflict');
  const stagedCheckpoint = [...h.backend.records.values()].find(item => item.data.recordType === 'checkpoint');
  assert.ok(stagedCheckpoint);
  const oldStateFingerprint = stagedCheckpoint.data.validation.stateFingerprint;
  const oldProducedRefs = structuredClone(stagedCheckpoint.data.producedRefs);
  stagedCheckpoint.data.inputFingerprints[0].canonicalFingerprint = `sha256:${'e'.repeat(64)}`;
  assert.equal(stagedCheckpoint.data.validation.stateFingerprint, oldStateFingerprint);
  assert.deepEqual(stagedCheckpoint.data.producedRefs, oldProducedRefs);
  h.backend.setConflictRoot(false);

  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(14200),
    now: () => new Date('2026-09-02T01:20:00.000Z'), logger: { warn() {} },
  });
  const recovered = await runtime.start();
  assert.equal(recovered.status, 'error');
  assert.equal(recovered.lastError, '聊天记忆记录与待保存内容不一致，无法继续保存。请到“记忆管理”页点击“复制状态诊断”反馈。');
  assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), false);
  assert.equal((await store.readReachable()).status, 'uninitialized');

  const proof = harness([assistant('A'), assistant('B')]);
  proof.backend.setConflictRoot(true);
  assert.equal((await proof.runtime.start()).status, 'conflict');
  const proofCheckpoint = [...proof.backend.records.values()].find(item => item.data.recordType === 'checkpoint');
  proofCheckpoint.data.inputFingerprints[0].stabilityFingerprint = `sha256:${'a'.repeat(64)}`;
  proof.backend.setConflictRoot(false);
  const proofStore = createFoundationStore({ client: proof.backend.client, contextProvider: () => ({ hostChatId: proof.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const proofRuntime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => proof.context } } }),
    store: proofStore, contextProvider: () => proof.context, scanCandidates: legacyScanner, newUuid: uuidFactory(14250),
    now: () => new Date('2026-09-02T01:25:00.000Z'), logger: { warn() {} },
  });
  const proofRecovered = await proofRuntime.start();
  assert.equal(proofRecovered.status, 'error');
  assert.equal(proofRecovered.lastError, '聊天记忆记录与待保存内容不一致，无法继续保存。请到“记忆管理”页点击“复制状态诊断”反馈。');
});

test('putRecord 409 只复用完整内容等价记录，相同摘要下的不等价 floorOrder index 返回 conflict', async () => {
  const h = harness();
  await h.runtime.start();
  const existing = structuredClone([...h.backend.records.values()]
    .find(item => item.data.recordType === 'index' && item.data.kind === 'floorOrder').data);
  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  assert.equal((await store.putRecord(structuredClone(existing))).status, 'reused');
  const tampered = structuredClone(existing);
  tampered.entries[0].key = '99';
  assert.equal(tampered.contentFingerprint, existing.contentFingerprint);
  assert.equal((await store.putRecord(tampered)).status, 'conflict');
});

test('root CAS 前重读并校验真实落盘图，写完后被篡改的 index 不得可达', async () => {
  const h = harness();
  let corrupted = false;
  h.backend.setBeforePut(async ({ data }) => {
    if (corrupted || data?.recordType !== 'run' || data.phase !== 'committing') return;
    const persistedIndex = [...h.backend.records.values()]
      .find(item => item.data.recordType === 'index' && item.data.kind === 'floorOrder');
    assert.ok(persistedIndex);
    persistedIndex.data.contentFingerprint = `sha256:${'c'.repeat(64)}`;
    corrupted = true;
  });
  const state = await h.runtime.start();
  assert.equal(corrupted, true);
  assert.equal(state.status, 'error');
  assert.equal(state.lastError, '处理聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
  assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), false);
});

test('root 校验发现缺失记录后仍等待其他在途读取收拢，且不发 CAS', async () => {
  const h = harness();
  await h.runtime.start();
  const rootKey = `chat-${CHAT}/v3-root`;
  const rootEnvelope = structuredClone(h.backend.records.get(rootKey));
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${rootEnvelope.data.headCheckpointId}`).data;
  const missingKey = `v3-floor-${checkpoint.producedRefs.floors[0]}`;
  h.backend.records.delete(`chat-${CHAT}/${missingKey}`);
  let checkpointRead = false;
  let activeReads = 0;
  let startedReads = 0;
  let completedReads = 0;
  let releaseReads;
  let inflightResolve;
  const readGate = new Promise(resolve => { releaseReads = resolve; });
  const inflight = new Promise(resolve => { inflightResolve = resolve; });
  h.backend.setBeforeGet(async ({ key }) => {
    if (!checkpointRead) {
      assert.match(key, /^v3-checkpoint-/);
      checkpointRead = true;
      return;
    }
    if (key === missingKey) return;
    startedReads += 1;
    activeReads += 1;
    inflightResolve();
    await readGate;
    activeReads -= 1;
    completedReads += 1;
  });
  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  let settled = false;
  const pending = store.commitRoot(rootEnvelope.data, rootEnvelope.revision).finally(() => { settled = true; });
  await inflight;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, '缺失结果不得让提交在其他读取仍在途时提前结束');
  assert.ok(activeReads > 0);
  assert.equal(h.backend.calls.filter(call => call[0] === 'put' && call[2] === 'v3-root').length, 1, '只存在初始化 root PUT');
  releaseReads();
  await assert.rejects(pending, error => error?.code === 'V3_STORE_FLOOR_MISSING');
  assert.equal(activeReads, 0);
  assert.equal(completedReads, startedReads);
  assert.deepEqual(h.backend.records.get(rootKey), rootEnvelope, '失败校验不得改变 root revision 或内容');
});

test('runtime 前置校验后、真实 store commitRoot 前篡改 backing index，最终封口仍拒绝发布', async () => {
  const h = harness();
  const baseStore = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  let corrupted = false;
  const store = Object.freeze({
    ...baseStore,
    async commitRoot(...args) {
      const persistedIndex = [...h.backend.records.values()]
        .find(item => item.data.recordType === 'index' && item.data.kind === 'floorOrder');
      assert.ok(persistedIndex);
      persistedIndex.data.contentFingerprint = `sha256:${'b'.repeat(64)}`;
      corrupted = true;
      return baseStore.commitRoot(...args);
    },
  });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store,
    contextProvider: () => h.context,
    scanCandidates: legacyScanner,
    newUuid: uuidFactory(14300),
    now: () => new Date('2026-09-02T01:30:00.000Z'),
    logger: { warn() {} },
  });
  const state = await runtime.start();
  assert.equal(corrupted, true);
  assert.equal(state.status, 'error');
  assert.equal(state.lastError, '处理聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
  assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), false);
  assert.equal((await baseStore.readReachable()).status, 'uninitialized');
});

test('staged 与当前输入 snapshot 不同则绝不复用', async () => {
  const h = harness([assistant('A-old'), assistant('B'), assistant('C')]);
  h.backend.setFailPutPrefix('v3-index-');
  await h.runtime.start();
  const oldFloorIds = new Set([...h.backend.records.values()]
    .filter(item => item.data.recordType === 'floor')
    .map(item => item.data.id));
  h.context.chat[0] = assistant('A-new');
  h.backend.setFailPutPrefix(null);
  const store = createFoundationStore({ client: h.backend.client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(14500),
    now: () => new Date('2026-09-02T02:00:00.000Z'), logger: { warn() {} },
  });
  assert.equal((await runtime.start()).status, 'ready');
  const reachable = await store.readReachable();
  assert.equal(reachable.floors[0].content.canonicalContent, 'A-new');
  assert.ok(reachable.floors.every(floor => !oldFloorIds.has(floor.id)));
});

test('读取第一轮未发布 V3 记录后原地重封口，不删除旧记录', async () => {
  const h = harness();
  await h.runtime.start();
  await installLegacyIndexFixture(h);
  const collection = `chat-${CHAT}/`;
  const rootEnvelope = h.backend.records.get(`${collection}v3-root`);
  const checkpointEnvelope = h.backend.records.get(`${collection}v3-checkpoint-${rootEnvelope.data.headCheckpointId}`);
  const runEnvelope = h.backend.records.get(`${collection}v3-run-${checkpointEnvelope.data.runId}`);
  delete rootEnvelope.data.sourceSnapshotFingerprint;
  delete checkpointEnvelope.data.sourceSnapshotFingerprint;
  delete runEnvelope.data.parentCheckpointId;
  delete runEnvelope.data.inputSnapshotFingerprint;
  const reverseKeys = checkpointEnvelope.data.producedRefs.indexes.filter(key => key.includes('-reverseRef-'));
  const reverseRecords = reverseKeys.map(key => h.backend.records.get(`${collection}${key}`).data);
  const entries = reverseRecords.flatMap(record => record.entries);
  const shard = '0';
  const legacyReverse = structuredClone(reverseRecords[0]);
  legacyReverse.shard = shard;
  legacyReverse.entries = entries;
  legacyReverse.entryCount = entries.length;
  legacyReverse.contentFingerprint = `sha256:${await sha256(JSON.stringify(['reverseRef', shard, entries]))}`;
  legacyReverse.id = await deterministicUuid(['index', legacyReverse.sourceCheckpointId, 'reverseRef', shard, entries]);
  const legacyKey = `v3-index-reverseRef-${shard}-${legacyReverse.id}`;
  for (const key of reverseKeys) h.backend.records.delete(`${collection}${key}`);
  h.backend.records.set(`${collection}${legacyKey}`, { revision: 1, createdAt: legacyReverse.createdAt, data: legacyReverse });
  checkpointEnvelope.data.producedRefs.indexes = checkpointEnvelope.data.producedRefs.indexes.filter(key => !reverseKeys.includes(key));
  checkpointEnvelope.data.producedRefs.indexes.push(legacyKey);
  rootEnvelope.data.indexManifest.reverseRef = [legacyKey];

  const store = createFoundationStore({ client: h.backend.client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  assert.equal((await store.readReachable()).status, 'ready');
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(14800),
    now: () => new Date('2026-09-02T03:00:00.000Z'), logger: { warn() {} },
  });
  assert.equal((await runtime.start()).status, 'ready');
  const upgraded = await store.readReachable();
  assert.match(upgraded.root.sourceSnapshotFingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(upgraded.checkpoint.indexLayout, 'floorOrder-v1');
  assert.ok(upgraded.indexes.every(index => index.kind === 'floorOrder'));
  assert.ok(h.backend.records.has(`${collection}${legacyKey}`), '旧索引只变为不可达，不应被删除');
});

test('legacy root manifest 缺项只进入 needsReseal，重封口后恢复精确覆盖', async () => {
  const h = harness();
  await h.runtime.start();
  const collection = `chat-${CHAT}/`;
  const rootEnvelope = h.backend.records.get(`${collection}v3-root`);
  const checkpointEnvelope = h.backend.records.get(`${collection}v3-checkpoint-${rootEnvelope.data.headCheckpointId}`);
  const runEnvelope = h.backend.records.get(`${collection}v3-run-${checkpointEnvelope.data.runId}`);
  delete rootEnvelope.data.sourceSnapshotFingerprint;
  delete checkpointEnvelope.data.sourceSnapshotFingerprint;
  delete runEnvelope.data.inputSnapshotFingerprint;
  rootEnvelope.data.indexManifest.floor.pop();

  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  assert.equal((await store.readReachable()).status, 'needsReseal');
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(14900),
    now: () => new Date('2026-09-02T03:30:00.000Z'), logger: { warn() {} },
  });
  const review = await runtime.inspect('coldLegacyIndex');
  assert.equal(review.status, 'needsReview');
  assert.deepEqual(review.reviewReason, { code: 'indexNeedsReseal', assistantSeq: null, messageIndex: null, expectedCount: null, actualCount: null });
  const putsBeforeCachedInspect = h.backend.calls.filter(call => call[0] === 'put').length;
  const cachedReview = await runtime.inspect('cachedLegacyIndex', { allowCached: true });
  assert.equal(cachedReview.status, 'needsReview');
  assert.deepEqual(cachedReview.reviewReason, review.reviewReason);
  assert.equal(h.backend.calls.filter(call => call[0] === 'put').length, putsBeforeCachedInspect, '缓存检查不得自动重封口');
  assert.equal((await runtime.start()).status, 'ready');
  const upgraded = await store.readReachable();
  assert.equal(upgraded.status, 'ready');
  const expectedFloorKeys = upgraded.checkpoint.producedRefs.indexes.filter(key => key.includes('-floorOrder-') || key.includes('-fingerprint-'));
  assert.deepEqual(new Set(upgraded.root.indexManifest.floor), new Set(expectedFloorKeys));
});

test('只读检查给出首个安全图匹配原因，恢复匹配后清除原因', async () => {
  const h = harness();
  await h.runtime.start();
  h.context.chat[0] = assistant('A 已编辑');
  const store = createFoundationStore({
    client: h.backend.client,
    contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
  });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
    store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(15000),
    now: () => new Date('2026-09-02T03:35:00.000Z'), logger: { warn() {} },
  });
  const review = await runtime.inspect('coldMismatch');
  assert.equal(review.status, 'needsReview');
  assert.deepEqual(review.reviewReason, { code: 'fingerprintMismatch', assistantSeq: 1, messageIndex: 0, expectedCount: 2, actualCount: 3,
    markerStatus: 'none', rawFingerprintMatches: false, canonicalFingerprintMatches: false, sanitizerFingerprintMatches: true });
  assert.equal(review.lastError, null, '图匹配原因不是 API 读取错误');
  h.context.chat[0] = assistant('A');
  const recovered = await runtime.inspect('matchedAgain');
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.reviewReason, null);
});

test('无 marker 的包装变化与唯一位置移动在检查和封口中沿用原 floor', async () => {
  const h = harness([assistant('正文 A'), user('继续'), assistant('尾楼')]);
  await h.runtime.start();
  const before = h.runtime.getReachable().floors[0];
  h.context.chat[0] = assistant('正文 A<!--宿主新包装-->');
  const wrappedReview = await h.runtime.inspect('wrappedCanonical');
  assert.equal(wrappedReview.status, 'ready');
  assert.equal(wrappedReview.reviewReason, null);
  await h.runtime.reconcile('wrappedCanonical');
  assert.equal(h.runtime.getReachable().floors[0].id, before.id);

  const movedHarness = harness([assistant('正文 B'), user('继续'), assistant('尾楼')]);
  await movedHarness.runtime.start();
  const beforeMove = movedHarness.runtime.getReachable().floors[0];
  movedHarness.context.chat.splice(0, 0, user('前置消息'));
  const movedReview = await movedHarness.runtime.inspect('movedUnique');
  assert.equal(movedReview.status, 'ready');
  await movedHarness.runtime.reconcile('movedUnique');
  const moved = movedHarness.runtime.getReachable().floors[0];
  assert.equal(moved.id, beforeMove.id);
  assert.equal(moved.hostLocator.messageIndex, 1);
});

test('lifecycle 接管 CHAT_CHANGED 准备后才启动 V3 runtime，身份在途不抢读且只准备一次', async () => {
  const context = hostContext([assistant('A'), assistant('B')]);
  delete context.chatMetadata.qianqianjie;
  const handlers = new Map();
  context.eventTypes = Object.fromEntries(EVENT_NAMES.map(name => [name, name]));
  context.eventTypes.PERSONA_CHANGED = 'PERSONA_CHANGED';
  context.eventSource = { on(name, handler) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); } };
  const backend = backendHarness();
  let ensureCalls = 0, releaseEnsure, markEnsureStarted;
  const ensureStarted = new Promise(resolve => { markEnsureStarted = resolve; });
  const session = createChatSession({
    contextProvider: () => context,
    ensureChatId: async raw => {
      ensureCalls += 1;
      markEnsureStarted();
      await new Promise(resolve => { releaseEnsure = resolve; });
      raw.chatMetadata.qianqianjie = { schemaVersion: 1, chatId: CHAT };
      return CHAT;
    },
  });
  const store = createFoundationStore({ client: backend.client, contextProvider: () => session.identity() });
  const runtime = createFoundationRuntime({
    hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => context } } }),
    store, contextProvider: () => context, prepareSession: () => session.prepare(), deferChatChangeRefreshUntilPrepared: true,
    scanCandidates: legacyScanner, newUuid: uuidFactory(15000), now: () => new Date('2026-09-02T00:00:00.000Z'), logger: { warn() {} },
  });
  const lifecycle = createPluginLifecycle({ session, getUi: () => null, onPrepared: () => runtime.start(), logger: { warn() {} } });
  lifecycle.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });
  runtime.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const ready = waitForRuntimeStatus(runtime, 'ready', '身份落盘后地基未收敛');
    for (const handler of handlers.get('CHAT_CHANGED')) handler();
    await ensureStarted;
    assert.equal(runtime.getState().status, 'idle');
    assert.deepEqual(backend.calls, [], '身份准备完成前不得读取或写入聊天记忆');
    releaseEnsure();
    await ready;
  } finally { process.off('unhandledRejection', onUnhandled); }
  assert.equal(ensureCalls, 1);
  assert.equal(session.identity().chatId, CHAT);
  assert.equal(runtime.getState().status, 'ready');
  assert.deepEqual(unhandled, []);
});

test('lifecycle 接管刷新时身份准备失败仍发布真实 foundation error', async () => {
  const context = hostContext([assistant('A'), assistant('B')]);
  delete context.chatMetadata.qianqianjie;
  const handlers = new Map();
  context.eventTypes = Object.fromEntries(EVENT_NAMES.map(name => [name, name]));
  context.eventTypes.PERSONA_CHANGED = 'PERSONA_CHANGED';
  context.eventSource = { on(name, handler) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); } };
  const backend = backendHarness();
  let releaseEnsure, markEnsureStarted;
  const ensureStarted = new Promise(resolve => { markEnsureStarted = resolve; });
  const session = createChatSession({
    contextProvider: () => context,
    ensureChatId: async () => {
      markEnsureStarted();
      await new Promise(resolve => { releaseEnsure = resolve; });
      throw Object.assign(new Error('身份后端暂时不可用'), { code: 'QQJ_CHAT_BINDING_UNAVAILABLE' });
    },
  });
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => context } } });
  const store = createFoundationStore({ client: backend.client, contextProvider: () => session.identity() });
  const runtime = createFoundationRuntime({
    hostAdapter,
    store, contextProvider: () => context, prepareSession: () => session.prepare(), deferChatChangeRefreshUntilPrepared: true,
    scanCandidates: legacyScanner, newUuid: uuidFactory(15100), now: () => new Date('2026-09-02T00:00:00.000Z'), logger: { warn() {} },
  });
  let modelCalls = 0, preparedCalls = 0;
  const rejectModel = async () => { modelCalls += 1; throw new Error('身份失败不得调用模型'); };
  const memory = createV3MemoryRuntime({ foundationRuntime: runtime, store, hostAdapter, generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
  const lifecycle = createPluginLifecycle({ session, getUi: () => null, onPrepared: () => { preparedCalls += 1; return memory.start(); }, logger: { warn() {} } });
  lifecycle.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });
  memory.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });

  for (const handler of handlers.get('CHAT_CHANGED')) handler();
  await ensureStarted;
  assert.equal(runtime.getState().status, 'idle');
  releaseEnsure();
  await waitForRuntimeStatus(runtime, 'error', '身份失败后 foundation 未退出等待态');
  assert.match(runtime.getState().lastError, /身份后端暂时不可用/);
  assert.equal(memory.getState().memorySnapshotStatus, 'error');
  assert.equal(memory.getState().memorySyncStatus, 'error');
  assert.match(memory.getState().memorySyncError.message, /身份后端暂时不可用/);
  assert.equal(preparedCalls, 0, '身份失败不得触发 onPrepared 读取');
  assert.equal(modelCalls, 0);
  assert.deepEqual(backend.calls, [], '身份失败不得尝试读取聊天记忆');
});

test('高楼 readReachable 最多并发 16 条，并在页面身份变化期间完成起始目标读取', async () => {
  const h = harness([...Array.from({ length: 40 }, (_, index) => assistant(`高楼正文 ${index + 1}`)), user('稳定全部高楼')]);
  await h.runtime.start();
  assert.equal(h.runtime.getReachable().floors.length, 40);
  let active = 0, maximum = 0;
  const boundedClient = {
    ...h.backend.client,
    async get(collection, key) {
      active += 1; maximum = Math.max(maximum, active);
      try { await new Promise(resolve => setTimeout(resolve, 2)); return await h.backend.client.get(collection, key); }
      finally { active -= 1; }
    },
  };
  const identityA = { hostChatId: `host-${CHAT}`, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' };
  const cold = createFoundationStore({ client: boundedClient, contextProvider: () => identityA });
  const ready = await cold.readReachable({ mode: 'projection' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.floors.length, 40);
  assert.ok(maximum > 1 && maximum <= 16, `最大并发应在2..16，实际 ${maximum}`);

  let currentIdentity = identityA;
  let floorActive = 0, releaseFloors;
  const floorGate = new Promise(resolve => { releaseFloors = resolve; });
  let firstWaveResolve;
  const firstWave = new Promise(resolve => { firstWaveResolve = resolve; });
  const collections = [], floorReads = [];
  const switchingClient = {
    ...h.backend.client,
    async get(collection, key) {
      collections.push(collection);
      if (key.startsWith('v3-floor-')) {
        floorReads.push(key);
        floorActive += 1;
        if (floorActive === 16) firstWaveResolve();
        await floorGate;
      }
      return h.backend.client.get(collection, key);
    },
  };
  const switching = createFoundationStore({ client: switchingClient, contextProvider: () => currentIdentity });
  const pending = switching.readReachable({ mode: 'projection' });
  await firstWave;
  currentIdentity = { hostChatId: `host-${OTHER_CHAT}`, chatId: OTHER_CHAT, characterLocator: 'other.png', personaLocator: 'other.png' };
  releaseFloors();
  const completed = await pending;
  assert.equal(completed.status, 'ready');
  assert.equal(completed.floors.length, 40);
  assert.deepEqual([...new Set(collections)], [`chat-${CHAT}`], '整次任务始终按起始身份读取原 collection');
  assert.equal(floorReads.length, 40, '原目标所有楼层均完成派发');

  let storeEnabled = true;
  let disabledFloorActive = 0, releaseDisabledFloors;
  const disabledGate = new Promise(resolve => { releaseDisabledFloors = resolve; });
  let disabledWaveResolve;
  const disabledWave = new Promise(resolve => { disabledWaveResolve = resolve; });
  const disabledCalls = [];
  const disablingClient = {
    ...h.backend.client,
    async get(collection, key) {
      disabledCalls.push([collection, key]);
      if (key.startsWith('v3-floor-')) {
        disabledFloorActive += 1;
        if (disabledFloorActive === 16) disabledWaveResolve();
        await disabledGate;
      }
      return h.backend.client.get(collection, key);
    },
  };
  const disabling = createFoundationStore({ client: disablingClient, contextProvider: () => identityA, isEnabled: () => storeEnabled });
  const disabledPending = disabling.readReachable({ mode: 'projection' });
  await disabledWave;
  storeEnabled = false;
  releaseDisabledFloors();
  const disabled = await disabledPending;
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabledCalls.slice(3).length, 16, '关闭后不得继续派发剩余楼层读取');
});

test('生产 scanner 只用紧邻普通 user 稳定 AI，真 system 不算而 auto-hide user 算', async () => {
  const autoHideUser = { is_user: true, is_system: true, mes: '已自动隐藏的用户消息', send_date: 'anchor-auto-hide', extra: { qianqianjieAutoHide: true } };
  const trueSystem = { is_user: true, is_system: true, mes: '真实系统消息', send_date: 'system-1', extra: { type: 'narrator' } };
  const candidates = await scanAssistantCandidates([
    assistant('AI0'), user('U1'), assistant('AI2'), trueSystem, assistant('AI4'), autoHideUser, assistant('AI6'),
  ]);
  assert.deepEqual(candidates.map(item => item.stabilityProof?.kind ?? null), ['nextUser', null, 'nextUser', null]);
  assert.deepEqual(candidates.map(item => item.stabilityProof?.messageIndex ?? null), [1, null, 5, null]);
});

test('生产 scanner 的连续 AI 尾部全部进入只读待摘要投影，正式楼与晋升语义保持不变', async () => {
  const chat = Array.from({ length: 84 }, (_, messageIndex) => messageIndex % 2 === 0
    ? assistant(`已登记 AI ${messageIndex}`)
    : user(`稳定用户楼 ${messageIndex}`));
  chat.push(assistant('A84'), assistant('A85'), user('U86'), assistant('A87'));
  const h = harness(chat, { modernAnchors: true });
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 42);
  assert.equal(h.runtime.getReachable().floors.length, 42);
  assert.deepEqual(state.unregisteredCandidates, [
    { assistantSeq: 43, messageIndex: 84, reason: 'consecutiveAssistant' },
    { assistantSeq: 44, messageIndex: 85, reason: 'waitingEarlierFloor' },
    { assistantSeq: 45, messageIndex: 87, reason: 'waitingNextUser' },
  ]);
  assert.equal(state.pending?.messageIndex, 84, '原有首个 pending 语义保持不变');

  const promotion = harness([assistant('正常单尾 AI')], { modernAnchors: true });
  state = await promotion.runtime.start();
  assert.deepEqual(state.unregisteredCandidates, [{ assistantSeq: 1, messageIndex: 0, reason: 'waitingNextUser' }]);
  promotion.context.chat.push(user('确认上一楼'));
  state = await promotion.runtime.refreshStatus();
  assert.equal(state.stableCount, 1);
  assert.deepEqual(state.unregisteredCandidates, [], '候选成为正式 floor 后不得重复显示');
  assert.equal(promotion.runtime.getReachable().floors[0].hostLocator.messageIndex, 0);

  const caughtUp = harness([assistant('已稳定 AI'), user('确认')], { modernAnchors: true });
  state = await caughtUp.runtime.start();
  assert.equal(state.stableCount, 1);
  assert.deepEqual(state.unregisteredCandidates, []);
});

test('memory 实际打开路径只清完整247楼前缀后的首个孤儿锚并正常登记249候选', async () => {
  const orphanFloorId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const initialChat = Array.from({ length: 247 }, (_, index) => [assistant(`已存正文 ${index + 1}`), user(`确认 ${index + 1}`)]).flat();
  let h, saveCalls = 0, api, sanitizerChanged = false;
  const fetchImpl = (...args) => api.fetchImpl(...args);
  h = harness(initialChat, { modernAnchors: true, fetchImpl,
    sanitizerOptions: () => ({ keepTags: 'content', extraTags: sanitizerChanged ? 'changed-tag' : '' }) });
  api = targetChatApi(h, { beforeSave: () => { saveCalls += 1; }, responseIntegrity: 'recovered-integrity', persistedIntegrity: 'recovered-integrity' });
  h.context.name1 = '林岚'; h.context.name2 = '裴晚生';
  h.context.characters[0] = { name: '裴晚生', avatar: 'character.png', description: '角色资料' };
  await h.runtime.start();
  const originalFloorIds = h.runtime.getReachable().floors.map(floor => floor.id);
  const task = async options => JSON.parse(options.taskMessages[0].content).task === 'extractFloorSemantics'
    ? { jsonData: { summary: '必须保留的既有摘要' } }
    : { jsonData: reviewedCsePacket(options) };
  const seededMemory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: task, generateUtilityTask: task, now: () => new Date('2026-09-02T00:00:00.000Z'), newUuid: uuidFactory(30000), logger: { warn() {} } });
  await seededMemory.start();
  await seededMemory.extractFloor(originalFloorIds[0]);
  const graphBefore = await h.store.readReachable({ mode: 'runtime' });
  assert.deepEqual([graphBefore.floorMemories.length, graphBefore.stateDeltas.length], [1, 1]);
  const preservedBefore = structuredClone({
    floorMemories: graphBefore.floorMemories, stateDeltas: graphBefore.stateDeltas,
    entities: graphBefore.entities, baseline: graphBefore.baseline,
  });
  const preservedFloorsBefore = structuredClone(graphBefore.floors.map(floor => ({ id: floor.id, content: floor.content, hostLocator: floor.hostLocator })));
  for (let index = 0; index < 247; index += 1) {
    h.context.chat[index * 2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: originalFloorIds[index] };
  }
  h.context.chat[20].mes = h.context.chat[20].swipes[0] = '已存正文 11<!--人工包装-->';
  h.context.chat[492].mes = h.context.chat[492].swipes[0] = '已存正文 247（人工修订）';
  sanitizerChanged = true;
  h.context.chat.push(user('前缀继续'));
  const orphan = assistant('新尾楼 248', { pluginKept: { value: 1 }, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } });
  orphan.swipes = ['新尾楼 248', '备用候选', '新尾楼 248']; orphan.swipe_id = 0;
  orphan.swipe_info = [
    { extra: { firstKept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } } },
    { extra: { middleKept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: originalFloorIds[0] } } },
    { extra: { lastKept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } } },
  ];
  h.context.chat.push(orphan, user('确认新尾楼 248'), assistant('新尾楼 249'));
  api.persistLive();
  const editedCandidates = await scanAssistantCandidates(h.context.chat, { sanitizerOptions: { keepTags: 'content', extraTags: 'changed-tag' }, chatId: CHAT });
  assert.equal(editedCandidates[247].hostLocator.messageIndex, 495, '恢复覆盖实际第248楼候选与目标楼号');
  assert.notEqual(editedCandidates[10].rawFingerprint, graphBefore.floors[10].content.rawFingerprint, '包装编辑应改变 raw 指纹');
  assert.equal(editedCandidates[10].canonicalFingerprint, graphBefore.floors[10].content.canonicalFingerprint, '包装编辑清洗后正文应保持一致');
  assert.notEqual(editedCandidates[246].rawFingerprint, graphBefore.floors[246].content.rawFingerprint, '普通正文修订应改变 raw 指纹');
  assert.notEqual(editedCandidates[246].canonicalFingerprint, graphBefore.floors[246].content.canonicalFingerprint, '普通正文修订应改变 canonical 指纹');
  assert.notEqual(editedCandidates[0].sanitizerFingerprint, graphBefore.floors[0].content.sanitizerFingerprint, '正式marker允许沿可靠身份绑定跨清洗指纹变化');
  const untouchedBody = structuredClone({ mes: orphan.mes, swipes: orphan.swipes, swipe_id: orphan.swipe_id });
  const targetReadsBeforeRecovery = api.calls.filter(call => call.url === '/api/chats/get').length;
  h.runtime.invalidate();
  const reopenedMemory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: task, generateUtilityTask: task, now: () => new Date('2026-09-02T00:00:00.000Z'), newUuid: uuidFactory(31000), logger: { warn() {} } });
  const reopened = await reopenedMemory.start();
  assert.equal(reopened.foundationStatus, 'ready');
  assert.equal(saveCalls, 1, '实际打开路径应只保存一次精确清理');
  assert.equal(api.calls.filter(call => call.url === '/api/chats/get').length - targetReadsBeforeRecovery, 4,
    '尾孤儿恢复读取原目标、保存读回和提交前后源核验；普通刷新不再全档读取');
  assert.deepEqual(h.runtime.getReachable().floors.slice(0, 247).map(floor => floor.id), originalFloorIds);
  assert.equal(h.runtime.getReachable().floors.length, 248, '清理后第248楼走既有登记');
  assert.deepEqual({ mes: orphan.mes, swipes: orphan.swipes, swipe_id: orphan.swipe_id }, untouchedBody);
  assert.deepEqual(orphan.extra, { pluginKept: { value: 1 } });
  assert.deepEqual(orphan.swipe_info.map(item => item.extra), [
    { firstKept: true },
    { middleKept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: originalFloorIds[0] } },
    { lastKept: true },
  ]);
  let graphAfter = await h.store.readReachable({ mode: 'runtime' });
  assert.deepEqual({ floorMemories: graphAfter.floorMemories, stateDeltas: graphAfter.stateDeltas, entities: graphAfter.entities, baseline: graphAfter.baseline }, preservedBefore,
    '已有摘要、CSE、实体和基线必须逐字节语义不变');
  assert.deepEqual(graphAfter.floors.slice(0, 247).map(floor => ({ id: floor.id, content: floor.content, hostLocator: floor.hostLocator })), preservedFloorsBefore,
    '普通编辑只作为精确 marker 的恢复证据，不得改写既有 floor 正文或身份');
  const targetReadsBeforeOrdinaryRefresh = api.calls.filter(call => call.url === '/api/chats/get').length;
  h.context.chat.push(user('确认新尾楼 249'));
  await h.runtime.refreshStatus();
  assert.equal(api.calls.filter(call => call.url === '/api/chats/get').length, targetReadsBeforeOrdinaryRefresh,
    '普通大聊天刷新不增加完整宿主档GET');
  assert.equal(h.runtime.getReachable().floors.length, 249, '后续新尾楼继续走普通登记');
  orphan.swipe_id = 2; orphan.mes = orphan.swipes[2];
  await h.runtime.refreshStatus();
  assert.equal(h.runtime.getState().status, 'ready');
  assert.equal(orphan.swipe_info[2].extra.qianqianjie_floor, undefined, '切回同孤儿 swipe 不得复活旧标识');
  graphAfter = await h.store.readReachable({ mode: 'runtime' });
  assert.deepEqual(graphAfter.floors.slice(0, 247).map(floor => floor.id), originalFloorIds);
});

test('尾部孤儿修复拒绝无锚编辑、定位或清洗变化、错序、中段、foreign、invalid、duplicate 与重复孤儿', async () => {
  const orphanFloorId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  for (const mode of ['middle', 'unmarkedPrefixMismatch', 'locatorMismatch', 'sanitizerMismatch', 'wrongOrder', 'foreign', 'invalid', 'duplicate', 'sameOrphan']) {
    let h, saveCalls = 0, sanitizerChanged = false;
    h = harness(Array.from({ length: 3 }, (_, index) => [assistant(`拒绝正文 ${index + 1}`), user(`确认 ${index + 1}`)]).flat(), {
      modernAnchors: true,
      sanitizerOptions: () => ({ keepTags: 'content', extraTags: sanitizerChanged ? 'changed-tag' : '' }),
      fetchImpl: async () => ({ ok: true, json: async () => [{ chat_metadata: structuredClone(h.context.chatMetadata) }, ...structuredClone(h.context.chat)] }),
    });
    h.context.saveChat = async () => { saveCalls += 1; return true; };
    await h.runtime.start();
    const floorIds = h.runtime.getReachable().floors.map(floor => floor.id);
    for (let index = 0; index < 3; index += 1) h.context.chat[index * 2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floorIds[index] };
    const next = assistant('候选 4');
    h.context.chat.push(next, user('确认候选 4'), assistant('候选 5'));
    if (mode === 'middle') h.context.chat[2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
    else if (mode === 'unmarkedPrefixMismatch') {
      h.context.chat[0].mes = h.context.chat[0].swipes[0] = '前缀正文已变化';
      delete h.context.chat[0].extra.qianqianjie_floor;
      next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
    } else if (mode === 'locatorMismatch') {
      h.context.chat.unshift(user('改变全部楼定位'));
      next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
    } else if (mode === 'sanitizerMismatch') {
      sanitizerChanged = true;
      delete h.context.chat[0].extra.qianqianjie_floor;
      next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
    } else if (mode === 'wrongOrder') {
      [h.context.chat[0].extra.qianqianjie_floor, h.context.chat[2].extra.qianqianjie_floor]
        = [h.context.chat[2].extra.qianqianjie_floor, h.context.chat[0].extra.qianqianjie_floor];
      next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
    } else if (mode === 'foreign') next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: OTHER_CHAT, floorId: orphanFloorId };
    else if (mode === 'invalid') next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: 'invalid-floor' };
    else if (mode === 'sameOrphan') {
      next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
      h.context.chat.at(-1).extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
    } else next.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floorIds[0] };
    if (mode === 'sanitizerMismatch') {
      const changedCandidates = await scanAssistantCandidates(h.context.chat, {
        sanitizerOptions: { keepTags: 'content', extraTags: 'changed-tag' }, chatId: CHAT,
      });
      assert.notEqual(changedCandidates[0].sanitizerFingerprint, h.runtime.getReachable().floors[0].content.sanitizerFingerprint,
        '反例必须真实改变清洗配置指纹');
    }
    const rootBefore = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
    const originalRecords = floorIds.map(id => structuredClone(h.backend.records.get(`chat-${CHAT}/v3-floor-${id}`)));
    const markerBefore = structuredClone(mode === 'middle' ? h.context.chat[2].extra.qianqianjie_floor : next.extra.qianqianjie_floor);
    h.runtime.invalidate();
    const rejectModel = async () => { throw new Error('拒绝场景不得调用模型'); };
    const memory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
      generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
    await memory.start();
    assert.equal(h.runtime.getState().status, 'needsReview', mode);
    assert.equal(saveCalls, 0, mode);
    assert.deepEqual(mode === 'middle' ? h.context.chat[2].extra.qianqianjie_floor : next.extra.qianqianjie_floor, markerBefore, mode);
    if (mode === 'sameOrphan') assert.deepEqual(h.context.chat.at(-1).extra.qianqianjie_floor, markerBefore, mode);
    const reachable = h.runtime.getReachable();
    assert.ok(reachable.floors.every(floor => floor.id !== orphanFloorId), '坏锚不登记为当前业务楼：' + mode);
    for (const [index, id] of floorIds.entries()) {
      assert.ok(reachable.floors.some(floor => floor.id === id), '原存档楼保持：' + mode);
      assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-floor-${id}`), originalRecords[index], '原楼字节不改：' + mode);
    }
  }
});

test('memory 管理刷新路径在 tail recovery 前自愈首个尾部孤儿', async () => {
  const orphanFloorId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  let h, saveCalls = 0, api;
  h = harness([assistant('刷新既有 1'), user('确认 1'), assistant('刷新既有 2'), user('确认 2')], {
    modernAnchors: true,
    fetchImpl: (...args) => api.fetchImpl(...args),
  });
  api = targetChatApi(h, { beforeSave: () => { saveCalls += 1; } });
  await h.runtime.start();
  const floorIds = h.runtime.getReachable().floors.map(floor => floor.id);
  h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floorIds[0] };
  h.context.chat[2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floorIds[1] };
  const rejectModel = async () => { throw new Error('管理刷新自愈不得调用模型'); };
  const memory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
  await memory.start();
  const orphan = assistant('刷新新尾楼', { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } });
  h.context.chat.push(orphan, user('确认刷新新尾楼'));
  api.persistLive();
  const refreshed = await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true });
  assert.equal(refreshed.foundationStatus, 'ready');
  assert.equal(saveCalls, 1);
  assert.equal(orphan.extra.qianqianjie_floor, undefined);
  assert.equal(h.runtime.getReachable().floors.length, 3);
  assert.deepEqual(h.runtime.getReachable().floors.slice(0, 2).map(floor => floor.id), floorIds);
});

test('尾孤儿精确保存成功但保存读回失败后，同页手动重试能收敛 live marker 与存档', async () => {
  const orphanFloorId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  for (const stable of [true, false]) {
    let h, api, saveCalls = 0, failedReadback = false;
    h = harness([assistant('重试既有 1'), user('确认 1'), assistant('重试既有 2'), user('确认 2')], {
      modernAnchors: true,
      fetchImpl: (...args) => api.fetchImpl(...args),
    });
    api = targetChatApi(h, {
      beforeSave: () => { saveCalls += 1; },
      beforeGet: () => {
        if (saveCalls > 0 && !failedReadback) { failedReadback = true; throw Object.assign(new Error('模拟保存后读回失败'), { code: 'READBACK_FAILED' }); }
      },
    });
    await h.runtime.start();
    const floorIds = h.runtime.getReachable().floors.map(floor => floor.id);
    h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floorIds[0] };
    h.context.chat[2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floorIds[1] };
    const rejectModel = async () => { throw new Error('marker retry must not call a model'); };
    const memory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
      generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
    await memory.start();
    const orphan = assistant('读回失败的待恢复尾楼', { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } });
    h.context.chat.push(orphan, ...(stable ? [user('确认待恢复尾楼')] : []));
    api.persistLive();
    await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
    const saved = api.saved.get('character.png/host-' + CHAT);
    assert.equal(failedReadback, true);
    assert.equal(saveCalls, 1);
    assert.equal(saved[5].extra.qianqianjie_floor, undefined, '成功保存后服务器档已清标记');
    assert.deepEqual(orphan.extra.qianqianjie_floor, { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId }, '读回失败要回滚live标记');
    const retried = await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
    assert.equal(retried.foundationStatus, 'ready');
    assert.equal(saveCalls, 1, 'markerless persisted retry only projects the confirmed clear; it does not save again');
    assert.equal(orphan.extra.qianqianjie_floor, undefined, '重试需同步清理live marker');
    const graph = await h.store.readReachable({ mode: 'runtime' });
    assert.equal(graph.floors.length, stable ? 3 : 2, 'pending tail remains unregistered until its next user');
    const ordinary = await h.runtime.refreshStatus();
    assert.equal(ordinary.status, 'ready', '后续普通刷新仍须保持ready');
    if (!stable) assert.deepEqual({ assistantSeq: ordinary.pending.assistantSeq, messageIndex: ordinary.pending.messageIndex }, { assistantSeq: 3, messageIndex: 4 });
  }
});

test('同聊天普通手动刷新在提交前真实删除尾消息时不提交旧成员快照', async () => {
  const h = harness([assistant('已有楼一'), user('确认楼一'), assistant('已有楼二'), user('确认楼二')], { modernAnchors: true });
  await h.runtime.start();
  const rootBefore = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
  const floorIds = h.runtime.getReachable().floors.map(floor => floor.id);
  h.context.chat.push(assistant('提交期间删除的临时尾楼'), user('确认临时尾楼'));
  let deleted = false;
  h.backend.setBeforePut(({ key, data }) => {
    if (!deleted && key.startsWith('v3-run-') && data.phase === 'committing') {
      deleted = true;
      h.context.chat.splice(4, 1);
    }
  });
  const rejectModel = async () => { throw new Error('普通刷新不得调用模型'); };
  const memory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
  await memory.start();
  await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
  h.backend.setBeforePut(null);
  assert.equal(deleted, true, 'fixture must delete the original live tail at the staging boundary');
  assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), rootBefore, 'deleted live tail must not be committed from a copied member array');
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.id), floorIds);
  assert.notEqual(memory.getState().memorySyncStatus, 'syncing', 'refresh must settle after the source changed');
});

test('尾孤儿保存后提交前重新读取原档；正文、标记或消息并发变化不封存旧快照', async () => {
  const orphanFloorId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  for (const change of ['body', 'marker', 'deleted']) {
    let h, api, saving = false, postSaveReads = 0, changed = false;
    h = harness([assistant('原有楼'), user('确认原有楼')], {
      modernAnchors: true,
      fetchImpl: (...args) => api.fetchImpl(...args),
    });
    api = targetChatApi(h, {
      beforeSave: () => { saving = true; },
      beforeGet: ({ body, saved }) => {
        if (!saving || changed || ++postSaveReads !== 2) return;
        const chat = saved.get(`${body.avatar_url}/${body.file_name}`);
        const candidate = chat?.[3];
        if (!candidate) return;
        if (change === 'body') candidate.mes = candidate.swipes[0] = '原档在保存后被人工编辑';
        else if (change === 'marker') candidate.extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId };
        else chat.splice(3, 2);
        changed = true;
      },
    });
    await h.runtime.start();
    const floorId = h.runtime.getReachable().floors[0].id;
    h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId };
    h.context.chat.push(assistant('待恢复新尾楼', { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } }), user('确认待恢复新尾楼'));
    api.persistLive();
    const rootBefore = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
    const memory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
      generateAnalysisTask: async options => { throw new Error('目标源变化不得调用模型'); },
      generateUtilityTask: async () => { throw new Error('目标源变化不得调用模型'); }, logger: { warn() {} } });
    await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
    assert.equal(changed, true, `${change}: mutation must occur at actual-target precommit read`);
    const reachable = h.runtime.getReachable();
    assert.ok(reachable.floors.some(floor => floor.id === floorId && floor.content.canonicalContent === '原有楼'), `${change}: 原楼正文与身份保留`);
    assert.ok(reachable.floors.every(floor => floor.id !== orphanFloorId), `${change}: 旧孤儿身份不得成为正式楼`);
    if (change !== 'marker') assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), rootBefore, `${change}: 已变化正文或删除不封存旧候选`);
    if (memory.getState().memorySyncStatus === 'syncing') await new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      const timer = setTimeout(() => { unsubscribe(); reject(new Error(`${change}: 已触发的同步未结算`)); }, 5000);
      const finish = () => { clearTimeout(timer); unsubscribe(); resolve(); };
      unsubscribe = memory.subscribe(state => { if (state.memorySyncStatus !== 'syncing') finish(); });
      if (memory.getState().memorySyncStatus !== 'syncing') finish();
    });
    assert.notEqual(memory.getState().memorySyncStatus, 'syncing', `${change}: source changes must settle to a reviewable state`);
  }
});

test('管理刷新首轮inspect失败立即显示错误，不在同次点击重读或写入', async () => {
  const h = harness([assistant('已有稳定正文'), user('确认已有稳定正文')], { modernAnchors: true });
  await h.runtime.start();
  const rejectModel = async () => { throw new Error('失败检查路径不得调用模型'); };
  const memory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
  await memory.start();
  h.runtime.invalidate();
  let failRootOnce = true;
  h.backend.setBeforeGet(({ key }) => {
    if (key === 'v3-root' && failRootOnce) { failRootOnce = false; throw new Error('模拟检查读取失败'); }
  });
  const before = h.backend.calls.length;
  const writesBefore = h.backend.calls.filter(call => call[0] === 'put').length;
  const state = await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
  h.backend.setBeforeGet(null);
  const reads = h.backend.calls.slice(before).filter(call => call[0] === 'get');
  assert.deepEqual(reads.map(call => call[2]), ['v3-root'], '首轮inspect只发起一次root读取，没有进入第二次reconcile大图');
  assert.equal(h.backend.calls.filter(call => call[0] === 'put').length, writesBefore, '失败分支不写基础记忆');
  assert.equal(state.memorySyncStatus, 'error');
  assert.equal(state.memorySyncError.message, '模拟检查读取失败');
});

test('memory 人工刷新登记未经过事件的新稳定尾楼，普通 fresh 只读且并发人工意图不被吞', async () => {
  const h = harness([assistant('已登记正文'), user('确认已登记正文')], { modernAnchors: true });
  await h.runtime.start();
  let holdInspect = false, releaseInspect, inspectStartedResolve, foundationRefreshes = 0, modelCalls = 0;
  const inspectStarted = new Promise(resolve => { inspectStartedResolve = resolve; });
  const foundation = { ...h.runtime,
    inspect: async (...args) => {
      if (holdInspect) { holdInspect = false; inspectStartedResolve(); await new Promise(resolve => { releaseInspect = resolve; }); }
      return h.runtime.inspect(...args);
    },
    refreshStatus: async (...args) => { foundationRefreshes += 1; return h.runtime.refreshStatus(...args); },
  };
  const rejectModel = async () => { modelCalls += 1; throw new Error('人工刷新不得调用模型'); };
  const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
  const waitForMemorySync = async expected => {
    await new Promise((resolve, reject) => {
      let unsubscribe = () => {};
      const timer = setTimeout(() => { unsubscribe(); reject(new Error(`memorySyncStatus 未到达 ${expected}，当前：${memory.getState().memorySyncStatus}`)); }, 5000);
      const finish = () => { clearTimeout(timer); unsubscribe(); resolve(); };
      unsubscribe = memory.subscribe(state => { if (state.memorySyncStatus === expected) finish(); });
      if (memory.getState().memorySyncStatus === expected) finish();
    });
  };
  await memory.start();
  h.context.chat.push(assistant('未经过事件的新稳定正文'), user('确认新正文'));
  const putsBefore = h.backend.calls.filter(call => call[0] === 'put').length;
  const inspected = await memory.refreshStatus({ preferCached: false });
  assert.equal(inspected.memorySyncStatus, 'syncing'); await waitForMemorySync('needsReview');
  assert.equal(h.runtime.getState().reviewReason.code, 'stableCountMismatch');
  assert.deepEqual({ assistantSeq: h.runtime.getState().reviewReason.assistantSeq, messageIndex: h.runtime.getState().reviewReason.messageIndex,
    expectedCount: h.runtime.getState().reviewReason.expectedCount, actualCount: h.runtime.getState().reviewReason.actualCount },
  { assistantSeq: 2, messageIndex: 2, expectedCount: 1, actualCount: 2 }, '诊断应指向首个差异楼而非末尾越界');
  assert.equal(h.backend.calls.filter(call => call[0] === 'put').length, putsBefore, '普通 fresh inspect 不写后端');
  let refreshed = await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
  assert.equal(refreshed.foundationStatus, 'ready'); assert.equal(refreshed.floors.length, 2); await waitForMemorySync('idle');
  h.context.chat.push(assistant('并发升级的新稳定正文'), user('确认并发正文'));
  holdInspect = true;
  const ordinary = memory.refreshStatus({ preferCached: false });
  await inspectStarted;
  const manual = memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
  releaseInspect();
  await ordinary; refreshed = await manual;
  assert.equal(refreshed.foundationStatus, 'ready'); assert.equal(refreshed.floors.length, 3);
  assert.equal(h.runtime.getReachable().floors.length, 3); assert.equal(foundationRefreshes, 0, '固定目标runtime完成管理刷新，无需重新进入全局refresh入口');
  assert.equal(modelCalls, 0);
});

test('尾部孤儿目标保存失败保留旧图；页面切换不取消已绑定原目标的清理与封口', async () => {
  const orphanFloorId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  for (const mode of ['saveFailed', 'integrityMismatch', 'switchDuringSave']) {
    let h, saveCalls = 0, api;
    h = harness([assistant('既有正文'), user('确认既有正文')], {
      modernAnchors: true,
      fetchImpl: (...args) => api.fetchImpl(...args),
    });
    api = targetChatApi(h, {
      saveStatus: mode === 'saveFailed' ? 409 : 200,
      responseIntegrity: mode === 'integrityMismatch' ? 'announced-integrity' : null,
      persistOnSave: mode !== 'integrityMismatch',
      beforeSave: () => {
        saveCalls += 1;
        if (mode === 'switchDuringSave') h.setChat([assistant('后来打开的聊天')], OTHER_CHAT);
      },
    });
    await h.runtime.start();
    const floorId = h.runtime.getReachable().floors[0].id;
    h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId };
    const orphan = assistant('待恢复孤儿', { kept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } });
    orphan.swipe_info = [{ extra: { swipeKept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } } }];
    h.context.chat.push(orphan, user('确认待恢复孤儿'));
    api.persistLive();
    const rootBefore = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
    h.runtime.invalidate();
    const rejectModel = async () => { throw new Error('失败恢复不得调用模型'); };
    const memory = createV3MemoryRuntime({ foundationRuntime: h.runtime, store: h.store, hostAdapter: h.hostAdapter,
      generateAnalysisTask: rejectModel, generateUtilityTask: rejectModel, logger: { warn() {} } });
    const completed = await memory.start();
    assert.equal(saveCalls, 1, mode);
    if (mode === 'saveFailed' || mode === 'integrityMismatch') {
      assert.deepEqual(orphan.extra, { kept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } }, mode);
      assert.deepEqual(orphan.swipe_info[0].extra, { swipeKept: true, qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanFloorId } }, mode);
      assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), rootBefore, mode);
      assert.equal(api.saved.get('character.png/host-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').at(3).extra.qianqianjie_floor.floorId, orphanFloorId, mode);
    } else {
      const saved = api.saved.get('character.png/host-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
      assert.ok(saved, '定向保存原聊天');
      assert.equal(saved.at(3).extra.qianqianjie_floor, undefined, '原聊天marker已持久化清除');
      assert.equal(saved.at(3).swipe_info[0].extra.qianqianjie_floor, undefined, '原聊天swipe marker同步清除');
      assert.deepEqual(h.context.chat, [assistant('后来打开的聊天')], '后来打开的聊天不被修改');
      assert.equal(h.backend.records.get(`chat-${CHAT}/v3-root`).data.stableBoundary.assistantSeq, 2, '原目标的新稳定尾楼仍走原封口路径');
      assert.notDeepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), rootBefore);
      assert.ok(completed, '任务完成并返回其结果；当前页面状态不决定原目标业务结果');
    }
  }
});

test('MESSAGE_SENT 在 user 入列时稳定前一 AI；重复事件、同锚正文编辑与尾楼 reroll 均不破坏前缀', async () => {
  const h = harness([assistant('AI0')], { modernAnchors: true });
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 0);
  state = await h.runtime.confirmLatest();
  assert.equal(state.stableCount, 0, '无 user 锚时旧确认入口不得写入最新 AI');

  h.context.chat.push(user('U1'));
  assert.equal(h.handlers.get('MESSAGE_SENT')(1), undefined, '宿主事件 listener 不等待异步持久化');
  for (let attempt = 0; attempt < 100 && h.runtime.getState().stableCount !== 1; attempt += 1) await new Promise(resolve => setTimeout(resolve, 2));
  state = h.runtime.getState();
  assert.equal(state.stableCount, 1);
  const firstRoot = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
  const firstGeneration = h.runtime.getReachable().root.narrativeGeneration;

  h.handlers.get('MESSAGE_SENT')(1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), firstRoot, '重复 MESSAGE_SENT 不得重复提交');
  h.context.chat[1].mes = 'U1 编辑后正文';
  state = await h.runtime.refreshStatus();
  assert.equal(h.runtime.getReachable().root.narrativeGeneration, firstGeneration);
  assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), firstRoot, '同一 user 身份的正文编辑不撤锚');

  h.context.chat.push(assistant('AI2-old'));
  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 1);
  h.context.chat[2] = assistant('AI2-reroll');
  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 1);
  assert.equal(h.runtime.getReachable().root.narrativeGeneration, firstGeneration);
  assert.equal(h.runtime.getReachable().floors[0].content.canonicalContent, 'AI0');
});

test('替换 user 正文不改变未摘要楼身份，删除唯一稳定证明仍撤回未保存楼', async () => {
  const h = harness([assistant('AI0'), user('U1'), assistant('AI2'), user('U3'), assistant('AI4')], { modernAnchors: true });
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 2);
  const oldGeneration = h.runtime.getReachable().root.narrativeGeneration;
  const oldFloorIds = h.runtime.getReachable().floors.map(floor => floor.id);

  h.context.chat[1] = { ...user('U1 replacement'), send_date: 'replacement-anchor-1' };
  state = await h.runtime.refreshStatus();
  assert.equal(state.stableCount, 2);
  assert.equal(h.runtime.getReachable().root.narrativeGeneration, oldGeneration);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.id), oldFloorIds);

  h.context.chat.splice(1, 1);
  h.handlers.get('MESSAGE_DELETED')(1);
  for (let attempt = 0; attempt < 100 && h.runtime.getState().stableCount !== 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 2));
  state = h.runtime.getState();
  assert.equal(state.stableCount, 0, '中间 user 删除后只能保留其前方连续稳定前缀');
  assert.equal(h.runtime.getReachable().floors.length, 0);
});

test('已挂有效 marker 且属于当前图的末楼即使尚无摘要，失去 user 锚后仍永久稳定', async () => {
  const h = harness([assistant('已挂标末楼'), user('稳定锚')], { modernAnchors: true });
  let state = await h.runtime.start();
  assert.equal(state.stableCount, 1);
  const floor = h.runtime.getReachable().floors[0];
  assert.equal(h.runtime.getReachable().floorMemories.length, 0, '夹具必须覆盖尚无 active FloorMemory 的楼');
  h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floor.id };
  h.context.chat.splice(1, 1);

  state = await h.runtime.refreshStatus();
  assert.equal(state.status, 'ready');
  assert.equal(state.stableCount, 1);
  assert.equal(h.runtime.getReachable().floors[0].id, floor.id);
});

const EVENT_NAMES = ['CHAT_CHANGED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MORE_MESSAGES_LOADED'];


test('无 integrity 的真实删尾事件保留完整旧前缀，连续删除采用最新长度', async () => {
  const chat = Array.from({ length: 56 }, (_, index) => [assistant(`楼-${index}`), user(`后续-${index}`)]).flat();
  const h = harness(chat, { modernAnchors: true });
  await h.runtime.start();
  const old = h.runtime.getReachable().floors.map(floor => floor.id);
  delete h.context.chatMetadata.integrity;
  h.context.chat.splice(104); h.handlers.get('MESSAGE_DELETED')(104);
  h.context.chat.splice(96); h.handlers.get('MESSAGE_DELETED')(96);
  await h.runtime.inspect('awaitEvent');
  assert.equal(h.runtime.getState().status, 'ready');
  assert.equal(h.runtime.getReachable().floors.length, 48);
  assert.deepEqual(h.runtime.getReachable().floors.map(floor => floor.id), old.slice(0, 48));
});

test('没有事件证据、错误长度、中间缺口、正文替换或切聊的删尾均不放行', async () => {
  for (const mode of ['noEvent', 'wrongLength', 'middle', 'replaced', 'duplicateMarker', 'foreignMarker', 'explicitIncomplete', 'switched']) {
    const h = harness([assistant('A'), user('a'), assistant('B'), user('b'), assistant('C'), user('c')], { modernAnchors: true });
    await h.runtime.start();
    const root = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
    delete h.context.chatMetadata.integrity;
    if (mode === 'middle') h.context.chat.splice(2, 2);
    else h.context.chat.splice(4);
    if (mode === 'replaced') h.context.chat[0].mes = h.context.chat[0].swipes[0] = '替换';
    if (mode === 'duplicateMarker') {
      const anchor = { schemaVersion: 1, chatId: CHAT, floorId: h.runtime.getReachable().floors[0].id };
      h.context.chat[0].extra.qianqianjie_floor = anchor; h.context.chat[2].extra.qianqianjie_floor = { ...anchor };
    }
    if (mode === 'explicitIncomplete') h.context.chatMetadata.integrity = false;
    if (mode === 'foreignMarker') h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: OTHER_CHAT, floorId: h.runtime.getReachable().floors[0].id };
    if (mode !== 'noEvent') h.handlers.get('MESSAGE_DELETED')(mode === 'wrongLength' ? 5 : 4);
    if (mode === 'switched') { h.handlers.get('CHAT_CHANGED')(); h.setEnabled(false); }
    else await h.runtime.refreshStatus();
    if (['replaced', 'duplicateMarker', 'foreignMarker'].includes(mode)) {
      const reachable = h.runtime.getReachable();
      const original = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.data.headCheckpointId}`).data.floorRange.floorIds;
      assert.ok(reachable.floors.every(floor => original.includes(floor.id)), mode + ': 不凭变文或坏marker猜新身份');
      assert.equal(h.backend.records.get(`chat-${CHAT}/v3-floor-${original[0]}`).data.content.canonicalContent, 'A', '旧正文不被原位覆盖');
    } else assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), root, mode);
  }
});

test('固定业务身份的 store 在宿主切换与全局缓存失效后仍读写原聊天 CAS 目标', async () => {
  const h = harness([assistant('原目标正文'), user('原目标锚')], { modernAnchors: true });
  await h.runtime.start();
  const pinned = h.store.forIdentity({ hostChatId: 'host-chat', chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' });
  const original = await pinned.readReachable({ mode: 'runtime' });
  assert.equal(original.status, 'ready');
  const originalRevision = original.rootRevision;

  h.context.chatMetadata.qianqianjie.chatId = OTHER_CHAT;
  h.handlers.get('CHAT_CHANGED')();
  const current = await h.store.readReachable({ mode: 'runtime' });
  assert.notEqual(current.root?.chatId, CHAT, '普通 store 仍跟随当前宿主身份');
  const pinnedAfterSwitch = await pinned.readReachable({ mode: 'runtime' });
  assert.equal(pinnedAfterSwitch.status, 'ready');
  assert.equal(pinnedAfterSwitch.root.chatId, CHAT);
  assert.equal(pinnedAfterSwitch.rootRevision, originalRevision, '固定身份复用原目标已确认内容/版本');
  pinned.release();
});

test('固定身份视图在最后借用释放后回收旧目标缓存，当前页面与并发借用保留热缓存', async () => {
  const h = harness();
  await h.runtime.start();
  const identity = { hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' };
  const floorId = h.runtime.getReachable().floors[0].id;
  const floorGets = () => h.backend.calls.filter(call => call[0] === 'get' && call[2] === `v3-floor-${floorId}`).length;

  const currentView = h.store.forIdentity(identity);
  const currentGraph = await currentView.readReachable({ mode: 'runtime' });
  const warmGets = floorGets();
  await currentView.commitRoot(currentGraph.root, currentGraph.rootRevision);
  assert.equal(floorGets(), warmGets, '目标仍是当前页面时释放视图保留提交校验热缓存');
  currentView.release();

  h.context.chatId = 'another-host-chat';
  h.context.chatMetadata.qianqianjie.chatId = OTHER_CHAT;
  const first = h.store.forIdentity(identity), second = h.store.forIdentity(identity);
  const sharedGraph = await first.readReachable({ mode: 'runtime' });
  const sharedGets = floorGets();
  first.release();
  await second.commitRoot(sharedGraph.root, sharedGraph.rootRevision);
  assert.equal(floorGets(), sharedGets, '还有计划/任务借用时不清共享确认内容');
  second.release();

  const finalView = h.store.forIdentity(identity);
  await finalView.commitRoot(sharedGraph.root, sharedGraph.rootRevision + 1);
  assert.equal(floorGets(), sharedGets + 1, '最后借用结束且目标已离开页面后，后续读取重新核验后端');
  finalView.release();
});

test('既成尾删档只有手动刷新完整读回同正文同标识后恢复；打开只读', async () => {
  for (const mode of ['success', 'failed', 'wrongBody', 'wrongLength', 'wrongIdentity', 'changedDuringRead']) {
    let h, reads = 0;
    h = harness([assistant('A'), user('a'), assistant('B'), user('b'), assistant('C'), user('c')], { modernAnchors: true,
      fetchImpl: async (url, init) => {
        reads += 1; assert.equal(url, '/api/chats/get'); assert.equal(JSON.parse(init.body).file_name, h.context.chatId);
        const payload = [{ chat_metadata: structuredClone(h.context.chatMetadata) }, ...structuredClone(h.context.chat)];
        if (mode === 'wrongBody') payload[1].mes = '别的正文';
        if (mode === 'wrongLength') payload.pop();
        if (mode === 'wrongIdentity') payload[0].chat_metadata.qianqianjie.chatId = OTHER_CHAT;
        if (mode === 'changedDuringRead') h.context.chat[0].mes = h.context.chat[0].swipes[0] = '已变化';
        return { ok: mode !== 'failed', json: async () => payload };
      } });
    await h.runtime.start();
    const root = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
    delete h.context.chatMetadata.integrity; h.context.chat.splice(4);
    const calls = h.backend.calls.length;
    const inspected = await h.runtime.inspect('open');
    assert.equal(inspected.reviewReason.code, 'stableCountMismatch'); assert.equal(reads, 0);
    assert.ok(h.backend.calls.slice(calls).every(call => call[0] === 'get'));
    await h.runtime.recoverTailDeletion(); assert.equal(reads, 1);
    if (mode === 'success') { assert.equal(h.runtime.getState().status, 'ready'); assert.equal(h.runtime.getReachable().floors.length, 2); }
    else assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), root, mode);
  }
});


test('清洗配置变化但前缀正文结果相同允许尾删，清洗正文结果变化仍拒绝', async () => {
  for (const changedBody of [false, true]) {
    let options = { keepTags: 'content' };
    const h = harness([assistant('<content>A</content>'), user('a'), assistant('<content>B</content>'), user('b'), assistant('<content>C</content>'), user('c')],
      { modernAnchors: true, sanitizerOptions: () => options });
    await h.runtime.start(); const root = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
    options = { keepTags: changedBody ? '' : 'content,unused' };
    delete h.context.chatMetadata.integrity; h.context.chat.splice(4); h.handlers.get('MESSAGE_DELETED')(4);
    await h.runtime.inspect('awaitEvent');
    if (changedBody) assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`), root);
    else { assert.equal(h.runtime.getState().status, 'ready'); assert.equal(h.runtime.getReachable().floors.length, 2); }
  }
});

test('只读冷核验以实际Promise发出开始结束活动，且不伪造写入run', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness([assistant('A'), user('稳定')], { scanCandidatesOverride: async (chat, options) => { await gate; return legacyScanner(chat, options); } });
  const activity = [];
  const unsubscribe = h.runtime.subscribeActivity(value => activity.push(value));
  const pending = h.runtime.inspect('activity-test');
  assert.equal(h.runtime.getActivityState().busy, true);
  assert.equal(h.runtime.getActivityState().phase, 'inspecting');
  assert.equal(h.runtime.getState().activeRun, null);
  release(); await pending;
  assert.equal(h.runtime.getActivityState().busy, false);
  assert.equal(activity[0].busy, true);
  assert.equal(activity.at(-1).busy, false);
  unsubscribe();
});

test('fresh inspect读取中清旧错误且此前错误仍强制fresh，不走缓存快捷成功', async () => {
  const h = harness([assistant('已保存的一楼'), user('确认正文')], { modernAnchors: true }); await h.runtime.start();
  h.backend.setBeforeGet(({ key }) => { if (key === 'v3-root') throw new Error('上次读取失败'); });
  assert.equal((await h.runtime.inspect('firstFailure', { allowCached: false })).status, 'error');
  let release, startedResolve; const started = new Promise(resolve => { startedResolve = resolve; });
  h.backend.setBeforeGet(async ({ key }) => { if (key === 'v3-root') { startedResolve(); await new Promise(resolve => { release = resolve; }); } });
  const before = h.backend.calls.length;
  const reading = h.runtime.inspect('retryWithCacheAllowed', { allowCached: true }); await started;
  assert.equal(h.runtime.getState().lastError, null); assert.equal(h.runtime.getState().status, 'running');
  assert.deepEqual(h.runtime.getActivityState(), { busy: true, phase: 'inspecting' });
  h.backend.setBeforeGet(null); release(); await reading;
  assert.equal(h.runtime.getState().status, 'ready'); assert.equal(h.runtime.getState().lastError, null);
  assert.ok(h.backend.calls.slice(before).some(call => call[0] === 'get' && call[2] !== 'v3-root'), '此前有错跳过缓存和只核root快捷路，重新确认整图');
});

test('固定目标管理刷新外层在真实root读取中清旧错误并发布进行中', async () => {
  const h = harness([assistant('已保存的一楼'), user('确认正文')], { modernAnchors: true }); await h.runtime.start();
  h.backend.setBeforeGet(({ key }) => { if (key === 'v3-root') throw new Error('上轮外层读取失败'); });
  await h.runtime.inspect('outerFailure', { allowCached: false });
  let release, startedResolve; const started = new Promise(resolve => { startedResolve = resolve; });
  h.backend.setBeforeGet(async ({ key }) => { if (key === 'v3-root') { startedResolve(); await new Promise(resolve => { release = resolve; }); } });
  const reading = h.runtime.recoverOrphanTailAnchor(); await started;
  assert.equal(h.runtime.getState().lastError, null); assert.equal(h.runtime.getState().status, 'running');
  h.backend.setBeforeGet(null); release(); await reading;
  assert.equal(h.runtime.getState().status, 'ready'); assert.equal(h.runtime.getState().lastError, null);
});

for (const writePages of [false, true]) test(`只读检查切换聊天后停止旧图的慢 TT 读取，新聊天仍能完成检查（${writePages ? '合并页' : '散文件'}）`, { timeout: 15000 }, async () => {
  const chatA = Array.from({ length: 70 }, (_, index) => [assistant(`原聊天第${index}楼`), user(`确认${index}`)]).flat();
  const sourceA = harness(chatA, { modernAnchors: true }); await sourceA.runtime.start();
  const sourceB = harness([assistant('新聊天正文'), user('确认新聊天')], { modernAnchors: true });
  sourceB.setChat(sourceB.context.chat, OTHER_CHAT); await sourceB.runtime.start();
  const tables = new Map();
  const table = name => { if (!tables.has(name)) tables.set(name, new Map()); return tables.get(name); };
  let releaseRead, firstFloorResolve, delayed = false;
  const firstFloor = new Promise(resolve => { firstFloorResolve = resolve; });
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const readFloors = [];
  const nativeStore = {
    async tryGetJson({ table: name, key }) {
      const value = table(name).get(key);
      const rows = value?.format === 'qqj-tt-page-v1' ? value.rows : [[key, value]];
      const slot = rows.map(([, entry]) => entry?.format === 'qqj-tt-json-v2' ? JSON.parse(entry.serialized) : entry)
        .find(row => row?.collection === `chat-${CHAT}` && row.recordId.startsWith('v3-floor-'));
      if (slot) {
        readFloors.push(slot.recordId);
        if (delayed && readFloors.length === 1) { firstFloorResolve(); await readGate; }
      }
      return value === undefined ? { found: false } : { found: true, value: structuredClone(value) };
    },
    async setJson({ table: name, key, value }) { table(name).set(key, structuredClone(value)); },
    async deleteJson({ table: name, key }) { table(name).delete(key); },
    async listKeys({ table: name }) { return [...table(name).keys()]; },
    async listTables() { return [...tables.keys()]; },
  };
  const client = createBackendClient({ fetchImpl: createTauriBackendFetch({ writePages, globalRef: {
    crypto: globalThis.crypto, __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store: nativeStore } } },
  } }) });
  for (const source of [sourceA, sourceB]) for (const [key, record] of source.backend.records) {
    const split = key.indexOf('/'); await client.put(key.slice(0, split), key.slice(split + 1), record.data, 0);
  }
  readFloors.length = 0; delayed = true;
  let context = sourceA.context;
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => context } } });
  const store = createFoundationStore({ client, contextProvider: () => ({
    hostChatId: context.chatId, chatId: context.chatMetadata.qianqianjie.chatId, characterLocator: 'character.png', personaLocator: 'persona.png',
  }) });
  const runtime = createFoundationRuntime({ hostAdapter, store, contextProvider: () => context, logger: { warn() {} } });
  const oldRead = runtime.inspect('openOldChat'); await firstFloor;
  context = sourceB.context; runtime.invalidate();
  const newRead = runtime.inspect('openNewChat'); releaseRead();
  await Promise.all([oldRead, newRead]);
  assert.equal(readFloors.length, 1, '切聊后不再读取旧图尚未派发的楼层，也不继续下一批');
  assert.equal(runtime.getState().status, 'ready');
  assert.equal(runtime.getState().chatId, OTHER_CHAT);
  assert.equal(runtime.getReachable().floors[0].content.canonicalContent, '新聊天正文');
  assert.equal(client.getDiagnosticSnapshot().sinceClientCreatedRequestCounts.delete, 0);
});

test('切聊前排队的强只读刷新不在新聊天重新启动一次全图读取', async () => {
  const h = harness([assistant('旧档正文'), user('旧档确认')], { modernAnchors: true }); await h.runtime.start();
  const sourceB = harness([assistant('新档正文'), user('新档确认')], { modernAnchors: true });
  sourceB.setChat(sourceB.context.chat, OTHER_CHAT); await sourceB.runtime.start();
  for (const [key, record] of sourceB.backend.records) h.backend.records.set(key, structuredClone(record));
  h.runtime.invalidate(); h.backend.calls.length = 0;
  let releaseRead, startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const gate = new Promise(resolve => { releaseRead = resolve; });
  h.backend.setBeforeGet(async ({ collection, key }) => {
    if (collection === `chat-${CHAT}` && key === 'v3-root') { startedResolve(); await gate; }
  });
  const oldRead = h.runtime.inspect('oldCached', { allowCached: true }); await started;
  const queuedRead = h.runtime.inspect('oldForce', { allowCached: false });
  h.setChat(sourceB.context.chat, OTHER_CHAT); h.runtime.invalidate();
  const newRead = h.runtime.inspect('newChat'); releaseRead();
  await Promise.all([oldRead, queuedRead, newRead]);
  assert.equal(h.backend.calls.filter(call => call[0] === 'get' && call[1] === `chat-${OTHER_CHAT}` && call[2] === 'v3-root').length, 1,
    '新聊天仅执行自己的读取，旧队列不追读新档');
  assert.equal(h.runtime.getState().status, 'ready');
  assert.equal(h.runtime.getState().chatId, OTHER_CHAT);
});

test('排在旧聊天写入后的只读检查在切聊后不追读新聊天', async () => {
  const sourceB = harness([assistant('新档已保存'), user('确认新档')], { modernAnchors: true });
  sourceB.setChat(sourceB.context.chat, OTHER_CHAT); await sourceB.runtime.start();
  const h = harness([assistant('旧档正在保存'), user('确认旧档')], { modernAnchors: true });
  for (const [key, record] of sourceB.backend.records) h.backend.records.set(key, structuredClone(record));
  let releaseWrite, startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const gate = new Promise(resolve => { releaseWrite = resolve; });
  h.backend.setBeforePut(async ({ collection, key }) => {
    if (collection === `chat-${CHAT}` && key === 'v3-root') { startedResolve(); await gate; }
  });
  const writer = h.runtime.start(); await started;
  const queuedRead = h.runtime.inspect('waitingForOldWriter');
  h.setChat(sourceB.context.chat, OTHER_CHAT); h.runtime.invalidate();
  await h.runtime.inspect('newChat'); releaseWrite();
  await Promise.all([writer, queuedRead]);
  assert.equal(h.backend.calls.filter(call => call[0] === 'get' && call[1] === `chat-${OTHER_CHAT}` && call[2] === 'v3-root').length, 1);
  assert.equal(h.runtime.getState().status, 'ready');
  assert.equal(h.runtime.getState().chatId, OTHER_CHAT);
});

test('readReachable显式取消阻止后续单读或批次，且不返回半图', async () => {
  const h = harness(Array.from({ length: 70 }, (_, index) => [assistant(`取消读取楼${index}`), user(`锚${index}`)]).flat(), { modernAnchors: true });
  await h.runtime.start();
  for (const batched of [false, true]) {
    const controller = new AbortController(), reads = [], batches = [], releases = [];
    let startedResolve;
    const started = new Promise(resolve => { startedResolve = resolve; });
    const client = { ...h.backend.client, async get(collection, key, options) {
      reads.push({ key, signal: options?.signal });
      const value = await h.backend.client.get(collection, key);
      if (!controller.signal.aborted && key.startsWith('v3-floor-') && !key.startsWith('v3-floor-memory-')) {
        startedResolve();
        await new Promise(resolve => { releases.push(resolve); });
        options?.signal?.throwIfAborted();
      }
      return value;
    } };
    if (batched) client.getMany = async (collection, keys, options) => {
      batches.push({ keys, signal: options?.signal });
      startedResolve();
      if (!controller.signal.aborted) await new Promise(resolve => { releases.push(resolve); });
      options?.signal?.throwIfAborted();
      return Promise.all(keys.map(async recordId => ({ recordId, status: 200, envelope: await h.backend.client.get(collection, recordId) })));
    };
    const store = createFoundationStore({ client, contextProvider: () => ({ chatId: CHAT }) });
    const loading = store.readReachable({ mode: 'projection', signal: controller.signal });
    await started;
    controller.abort('pageChanged');
    for (const release of releases) release();
    const result = await loading;
    assert.equal(result.status, 'stale', batched ? '批读取消' : '单读取消');
    assert.deepEqual(Object.keys(result), ['status'], '取消不返回半图');
    assert.ok(reads.every(read => read.signal === controller.signal), 'root、checkpoint、run和单条读取均使用该次取消信号');
    assert.equal(reads.some(read => read.key.startsWith('v3-index-') || read.key.startsWith('v3-floor-memory-')), false, '取消后不再读索引或记忆');
    if (batched) { assert.equal(batches.length, 1); assert.equal(batches[0].keys.length, 64); assert.equal(batches[0].signal, controller.signal); }
    else assert.ok(reads.filter(read => read.key.startsWith('v3-floor-')).length <= 16, '取消后不推进后续floor');
  }
});

test('readReachable预先取消不发读取；未取消的真实后端错误仍向上传递', async () => {
  const controller = new AbortController(); controller.abort('pageChanged');
  let gets = 0;
  const failure = Object.assign(new Error('storage failed'), { status: 503 });
  const store = createFoundationStore({ client: { async get() { gets++; throw failure; }, async put() { assert.fail('只读取消不能写入'); } }, contextProvider: () => ({ chatId: CHAT }) });
  assert.deepEqual(await store.readReachable({ signal: controller.signal }), { status: 'stale' });
  assert.equal(gets, 0);
  await assert.rejects(store.readReachable({ signal: new AbortController().signal }), error => error === failure);
});

test('只读检查微任务尚未启动就切聊时不把旧请求重新绑定到新聊天', async () => {
  const sourceB = harness([assistant('新聊天原有记忆'), user('确认新档')], { modernAnchors: true });
  sourceB.setChat(sourceB.context.chat, OTHER_CHAT); await sourceB.runtime.start();
  const h = harness([assistant('刚离开的聊天'), user('旧档确认')], { modernAnchors: true });
  for (const [key, record] of sourceB.backend.records) h.backend.records.set(key, structuredClone(record));
  const oldRead = h.runtime.inspect('oldChatBeforeMicrotask');
  h.setChat(sourceB.context.chat, OTHER_CHAT); h.runtime.invalidate();
  const newRead = h.runtime.inspect('newChatBeforeMicrotask');
  await Promise.all([oldRead, newRead]);
  assert.equal(h.backend.calls.filter(call => call[0] === 'get' && call[1] === `chat-${OTHER_CHAT}` && call[2] === 'v3-root').length, 1,
    '未启动的旧检查不应成为第二次新档检查');
  assert.equal(h.runtime.getState().status, 'ready');
  assert.equal(h.runtime.getState().chatId, OTHER_CHAT);
});

test('部分缓存的TT图读取仅对miss批量回源，保留命中、深校验与取消', async t => {
  const source = harness(Array.from({ length: 67 }, (_, index) => [assistant(`缓存楼${index}`), user(`确认${index}`)]).flat(), { modernAnchors: true });
  await source.runtime.start();
  const memory = createV3MemoryRuntime({ foundationRuntime: source.runtime, store: source.store, hostAdapter: source.hostAdapter,
    generateUtilityTask: async () => ({ jsonData: { summary: '保留的摘要' } }),
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }), logger: { warn() {} } });
  await memory.start();
  await memory.extractFloor(memory.getState().floors[0].floorId, { analyzeState: false });
  await memory.analyzeNextState();
  const slots = new Map(), slotKey = options => `${options.namespace}/${options.table}/${options.key}`;
  const nativeCalls = []; let active = 0, maximum = 0, beforeRead = null;
  const native = {
    async tryGetJson(options) {
      const stored = slots.get(slotKey(options)), slot = stored?.serialized ? JSON.parse(stored.serialized) : null;
      nativeCalls.push(slot?.recordId ?? 'missing'); active++; maximum = Math.max(maximum, active);
      try { await beforeRead?.(slot); await new Promise(resolve => setImmediate(resolve)); return stored ? { found: true, value: structuredClone(stored) } : { found: false }; }
      finally { active--; }
    },
    async setJson(options) { slots.set(slotKey(options), structuredClone(options.value)); },
    async deleteJson() { assert.fail('只读测试不能删除正式记录'); },
    async listKeys() { assert.fail('已知引用不能扫描整集合'); }, async listTables() { return []; },
  };
  const globalRef = { crypto: globalThis.crypto, __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store: native } } } };
  // Seed the loose TT format so the native read spy can identify individual cache misses.
  const transport = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef, writePages: false }) });
  for (const [key, record] of source.backend.records) {
    const split = key.indexOf('/'); await transport.put(key.slice(0, split), key.slice(split + 1), record.data, 0);
  }
  const baseline = await createFoundationStore({ client: transport, contextProvider: () => ({ chatId: CHAT }) }).readReachable();
  const envelopes = new Map([...slots.values()].map(value => { const slot = JSON.parse(value.serialized); return [slot.recordId, slot.current]; }));
  const floorKeys = baseline.checkpoint.producedRefs.floors.map(id => `v3-floor-${id}`);
  const refs = baseline.checkpoint.producedRefs;
  const recordRefs = { floor: floorKeys, floorMemory: refs.floorMemories.map(id => `v3-floor-memory-${id}`),
    entity: refs.entities.map(id => `v3-entity-${id}`), stateDelta: refs.stateDeltas.map(id => `v3-state-delta-${id}`), index: refs.indexes };
  function target(mode, { bulk = true, batched = true } = {}) {
    const cacheReads = [], cacheBatches = [], removed = [], batches = [];
    const selected = key => {
      const index = floorKeys.indexOf(key);
      if (mode === 'io-failure') throw new Error('IDB unavailable');
      if (mode === 'cse-miss' && key.startsWith('v3-state-delta-')) return null;
      if (index >= 0 && (mode === 'missing' || (mode === 'partial' && index % 3 === 0))) return null;
      const value = structuredClone(envelopes.get(key) ?? null);
      if (value && mode === 'deep-corrupt' && index >= 0 && index < 2) value.data.content.canonicalContent = '被改坏的缓存正文';
      return value;
    };
    const cache = { scopeFor: async () => 'scope', readManifest: async () => ({ recordRefs }),
      async readRecord(_scope, _witness, _type, key) { cacheReads.push(key); return selected(key); },
      async removeRecord(_scope, _witness, _type, key) { removed.push(key); },
      ...(bulk ? { async readRecords(_scope, _witness, _type, keys) { cacheBatches.push(keys); return keys.map(selected); } } : {}),
    };
    const client = { get: (...args) => transport.get(...args), put: (...args) => transport.put(...args),
      ...(batched ? { async getMany(collection, keys, options) { batches.push(keys); return transport.getMany(collection, keys, options); } } : {}) };
    const store = createFoundationStore({ client, contextProvider: () => ({ chatId: CHAT }), coreRecordCache: cache });
    return { store, client, cacheReads, cacheBatches, removed, batches };
  }
  for (const [mode, bulk] of [['hit', true], ['partial', true], ['missing', true], ['deep-corrupt', true], ['io-failure', true], ['partial', false]]) {
    await t.test(`${mode}/${bulk ? 'readRecords' : 'legacy readRecord'}`, { timeout: 15000 }, async t => {
      const f = target(mode, { bulk }); nativeCalls.length = 0; maximum = 0;
      const misses = floorKeys.filter((_, index) => mode === 'missing' || mode === 'io-failure'
        || (mode === 'partial' && index % 3 === 0) || (mode === 'deep-corrupt' && index < 2));
      // Key hashing may finish on different ticks; hold the first miss until another native read enters.
      const entered = new Set(); let release;
      const gate = new Promise(resolve => { release = resolve; });
      t.signal.addEventListener('abort', release, { once: true });
      beforeRead = async slot => {
        if (misses.length < 2 || !misses.includes(slot?.recordId)) return;
        entered.add(slot.recordId); if (entered.size >= 2) release();
        await gate;
      };
      let loaded;
      try { loaded = await f.store.readReachable(); }
      finally { release(); beforeRead = null; t.signal.removeEventListener('abort', release); }
      assert.deepEqual(loaded, baseline);
      const floorBatches = f.batches.filter(keys => keys.every(key => floorKeys.includes(key)));
      assert.deepEqual(floorBatches.flat(), misses, '只有缺失或深校验失败的floor进入正式批读');
      assert.deepEqual(nativeCalls.filter(key => floorKeys.includes(key)).sort(), [...misses].sort(), '命中floor不能重复读native');
      assert.ok(f.batches.every(keys => keys.length <= 64));
      if (misses.length > 1) { assert.ok(maximum > 1, '缺失正文真实并行读取'); assert.ok(maximum <= 8); }
      if (bulk) { assert.equal(f.cacheReads.length, 0, '批取后不得再逐条读IDB'); assert.ok(f.cacheBatches.every(keys => keys.length <= 64)); }
      else assert.equal(new Set(f.cacheReads).size, f.cacheReads.length, '旧mock也不二读同条缓存');
      if (mode === 'deep-corrupt') assert.deepEqual(f.removed.sort(), floorKeys.slice(0, 2).sort());
    });
  }
  await t.test('无getMany仍保持cache-first单读', async () => {
    const f = target('partial', { batched: false }); nativeCalls.length = 0;
    assert.deepEqual(await f.store.readReachable(), baseline);
    assert.equal(nativeCalls.filter(key => floorKeys.includes(key)).length, floorKeys.filter((_, index) => index % 3 === 0).length);
  });
  await t.test('正式回源传输失败不重试，也不退回逐条读取', async () => {
    const f = target('partial'), failure = Object.assign(new Error('formal store failed'), { status: 503 }); let attempts = 0;
    f.client.getMany = async () => { attempts++; throw failure; };
    nativeCalls.length = 0;
    await assert.rejects(f.store.readReachable(), error => error === failure);
    assert.equal(attempts, 1);
    assert.equal(nativeCalls.some(key => floorKeys.includes(key)), false);
  });
  for (const status of [404, 500]) await t.test(`正式回源逐项${status}保留原错误语义`, async () => {
    const f = target('partial'), getMany = f.client.getMany;
    f.client.getMany = async (...args) => {
      const rows = await getMany(...args);
      return rows.map((row, index) => index ? row : { recordId: row.recordId, status, error: 'formal_error', message: 'formal read failed' });
    };
    await assert.rejects(f.store.readReachable(), error => status === 404 ? error.code === 'V3_STORE_FLOOR_MISSING' : error.status === 500);
  });
  await t.test('settled人物状态失败沿用既有cache bypass复核与记忆图fallback', async () => {
    assert.ok(recordRefs.stateDelta.length > 0);
    const f = target('cse-miss'), getMany = f.client.getMany, failure = Object.assign(new Error('CSE transport failed'), { status: 503 });
    let failedBatches = 0;
    f.client.getMany = async (collection, keys, options) => {
      if (keys.some(key => key.startsWith('v3-state-delta-'))) { failedBatches++; throw failure; }
      return getMany(collection, keys, options);
    };
    nativeCalls.length = 0;
    const loaded = await f.store.readReachable({ allowRecallCseFallback: true });
    assert.equal(loaded.status, 'ready'); assert.equal(loaded.cseUnavailable, true);
    assert.deepEqual(loaded.floors, baseline.floors); assert.deepEqual(loaded.floorMemories, baseline.floorMemories);
    assert.equal(failedBatches, 2, '图校验失败后保留原有的一次bypassCache正式复核');
    assert.equal(nativeCalls.filter(key => floorKeys.includes(key)).length, floorKeys.length);
  });
  await t.test('取消停止后续批次且不返回半图', async () => {
    const f = target('missing'), controller = new AbortController(); let announce, release;
    const entered = new Promise(resolve => { announce = resolve; }), gate = new Promise(resolve => { release = resolve; });
    nativeCalls.length = 0;
    beforeRead = async slot => { if (slot?.current?.data.recordType === 'floor') { announce(); await gate; } };
    const reading = f.store.readReachable({ signal: controller.signal });
    try {
      await entered; controller.abort('chat changed'); const countAtCancel = nativeCalls.length; release();
      assert.deepEqual(await reading, { status: 'stale' });
      assert.equal(nativeCalls.length, countAtCancel);
      assert.equal(f.batches.filter(keys => keys.some(key => floorKeys.includes(key))).length, 1);
    } finally { release(); await Promise.allSettled([reading]); beforeRead = null; }
  });
});

test('HTML正文升级保可靠marker空壳身份，普通旧楼指纹不变', async () => {
 const { sanitizeStoryBody } = await import('../src/shared-body-wrappers.js');
 let legacy = true;
 const chat = [assistant('```html\n<!doctype html>\n```'), user('确认空壳'), assistant('普通旧故事'), user('确认故事')];
 const h = harness(chat, { modernAnchors: true, scanCandidatesOverride: async (source, options) => {
  if (!legacy) return scanAssistantCandidates(source, options);
  const seeded = source.map(message => message.is_user === false ? { ...message, mes: '旧扫描占位', swipes: ['旧扫描占位'] } : message);
  const candidates = await scanAssistantCandidates(seeded, options);
  return candidates.map(candidate => { const raw = source[candidate.hostLocator.messageIndex].swipes[0], canonical = sanitizeStoryBody(raw);
   return { ...candidate, canonicalContent: canonical, rawFingerprint: `sha256:${createHash('sha256').update(raw).digest('hex')}`, canonicalFingerprint: `sha256:${createHash('sha256').update(canonical).digest('hex')}` }; });
 } });
 await h.runtime.start();const before = structuredClone(h.runtime.getReachable().floors);assert.equal(before.length, 2);
 chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: before[0].id };
 chat[2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: before[1].id };
 legacy = false;
 const scanned = await scanAssistantCandidates(chat, { chatId: CHAT });assert.equal(scanned.length, 2);assert.equal(scanned[0].canonicalContent, '');
 const refreshed = await h.runtime.refreshStatus();assert.equal(refreshed.status, 'ready');
 const after = h.runtime.getReachable().floors;assert.deepEqual(after.map(f=>f.id), before.map(f=>f.id));assert.deepEqual(after.map(f=>f.content), before.map(f=>f.content));
 assert.equal((await scanAssistantCandidates([{ ...chat[0], extra: {} }], { chatId: CHAT })).length, 0);
 const foreign = await scanAssistantCandidates([{ ...chat[0], extra: { qianqianjie_floor: { schemaVersion: 1, chatId: OTHER_CHAT, floorId: before[0].id } } }], { chatId: CHAT });
 assert.equal(foreign.length, 1);assert.equal(foreign[0].messageAnchor.status, 'foreign', 'foreign空壳保候选诊断，不当作本chat有效锚');
});

test('HTML正文空源手动零请求保旧摘要CSE，正常extractNext跳过未摘要空壳', async () => {
 for (const saved of [false, true]) {
  const chat = [assistant('旧正文可用'), user('确认首楼'), assistant('后楼递回钥匙。'), user('确认后楼')];
  const h = harness(chat, { modernAnchors: true });await h.runtime.start();
  const ids = h.runtime.getReachable().floors.map(floor=>floor.id);
  for (const [index,id] of ids.entries()) chat[index*2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: id };
  const requests=[];
  const task=async options=>{const request=JSON.parse(options.taskMessages[0].content);requests.push(request);return {jsonData: request.task==='extractFloorSemantics'?{summary:'原有有效摘要'}:reviewedCsePacket(options)};};
  const memory=createV3MemoryRuntime({foundationRuntime:h.runtime,store:h.store,hostAdapter:h.hostAdapter,generateUtilityTask:task,generateAnalysisTask:task,now:()=>new Date('2026-09-02T00:00:00.000Z'),newUuid:uuidFactory(50000),logger:{warn(){}}});
  await memory.start();if(saved)await memory.extractFloor(ids[0]);
  const before=await h.store.readReachable({mode:'runtime'}),old=JSON.stringify({memories:before.floorMemories,deltas:before.stateDeltas});
  chat[0].mes=chat[0].swipes[0]='```html\n<!doctype html>\n```';
  await memory.refreshStatus();const count=requests.length;
  await assert.rejects(memory.extractFloor(ids[0]),/没有可提取的正文/u);assert.equal(requests.length,count);
  const afterDenied=await h.store.readReachable({mode:'runtime'});assert.equal(JSON.stringify({memories:afterDenied.floorMemories,deltas:afterDenied.stateDeltas}),old);
  await memory.extractNext();const extracts=requests.slice(count).filter(request=>request.task==='extractFloorSemantics');
  assert.equal(extracts.length,1);assert.equal(extracts[0].payload.canonicalContent,'后楼递回钥匙。');
  const final=await h.store.readReachable({mode:'runtime'});assert.deepEqual(final.floors.map(f=>f.id),ids);
  if(saved)assert.deepEqual(final.floorMemories.find(m=>m.floorId===ids[0]),before.floorMemories.find(m=>m.floorId===ids[0]));
  const done=requests.length;await memory.extractNext();assert.equal(requests.length,done);
 }
});

test('正文选择兼容宿主可见mes与未就绪swipes，有效明确回复和真实空白保持', async () => {
  const values = [
    { message: { ...assistant('可见正文'), swipes: [''] }, expected: '可见正文' },
    { message: { ...assistant('可见正文'), swipes: [] }, expected: '可见正文' },
    { message: { ...assistant('可见正文'), swipes: ['旧回复'], swipe_id: 9 }, expected: '可见正文' },
    { message: { ...assistant('可见正文'), swipes: ['   '] }, expected: '可见正文' },
    { message: { ...assistant('显示滞后的正文'), swipes: ['旧回复', '明确选中的回复'], swipe_id: 1 }, expected: '明确选中的回复' },
    { message: { ...assistant('  '), swipes: ['  '], extra: { display_text: '只读派生显示' } }, expected: null },
  ];
  for (const { message, expected } of values) {
    const candidates = await scanAssistantCandidates([message, user('稳定')], { captureRawContent: true });
    assert.equal(candidates.length, expected ? 1 : 0);
    if (expected) assert.equal(candidates[0].rawContent, expected);
  }
});

test('局部坏楼保留原图并登记健康新尾楼，未确认的旧末楼只限制新尾资格', async () => {
  for (const badKind of ['foreignMiddle', 'foreignLast', 'unmarkedChangedMiddle', 'unmarkedChangedConsecutive']) {
    const badLast = badKind === 'foreignLast';
    const h = harness([assistant('甲'), user('确认甲'), assistant('乙'), user('确认乙'), assistant('丙'), user('确认丙')], { modernAnchors: true });
    await h.runtime.start(); const original = await h.store.readReachable({ mode: 'runtime' });
    for (const floor of original.floors) h.context.chat[floor.hostLocator.messageIndex].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floor.id };
    if (badKind.startsWith('unmarkedChanged')) {
      delete h.context.chat[2].extra.qianqianjie_floor;
      h.context.chat[2].mes = h.context.chat[2].swipes[0] = '无法绑定的已改旧正文';
      if (badKind === 'unmarkedChangedConsecutive') h.context.chat.splice(3, 1);
    } else {
      h.context.chat[badLast ? 4 : 2].extra.qianqianjie_floor = { schemaVersion: 1, chatId: OTHER_CHAT, floorId: original.floors[badLast ? 2 : 1].id };
    }
    h.context.chat.push(assistant('健康的新尾正文'), user('确认新尾'));
    const result = await h.runtime.refreshStatus();
    assert.equal(result.status, 'needsReview'); assert.equal(result.activeRun, null);
    const saved = await h.store.readReachable({ mode: 'runtime' });
    assert.deepEqual(saved.floors.slice(0, 3).map(floor => [floor.id, floor.content]), original.floors.map(floor => [floor.id, floor.content]));
    assert.equal(saved.floors.length, badLast ? 3 : 4);
    if (!badLast) assert.equal(saved.floors.at(-1).content.canonicalContent, '健康的新尾正文');
    assert.equal((await h.runtime.confirmLatest()).status, 'needsReview');
  }
});

test('局部坏标正文清空仍保旧存档，不能被当成消息已删', async () => {
  const h = harness([assistant('旧正文'), user('确认')], { modernAnchors: true });
  await h.runtime.start(); const original = await h.store.readReachable({ mode: 'runtime' });
  h.context.chatMetadata.integrity = 'complete';
  h.context.chat[0].mes = ''; h.context.chat[0].swipes[0] = '';
  h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: OTHER_CHAT, floorId: original.floors[0].id };
  const state = await h.runtime.refreshStatus();
  assert.equal(state.status, 'needsReview');
  const after = await h.store.readReachable({ mode: 'runtime' });
  assert.deepEqual(after.floors.map(floor => [floor.id, floor.content]), original.floors.map(floor => [floor.id, floor.content]));
});

test('局部坏标追加遇CAS冲突仍保原完整root与旧楼，不发布staged结果', async () => {
  const h = harness([assistant('甲'), user('确认甲'), assistant('乙'), user('确认乙')], { modernAnchors: true });
  await h.runtime.start(); const original = await h.store.readReachable({ mode: 'runtime' });
  for (const floor of original.floors) h.context.chat[floor.hostLocator.messageIndex].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: floor.id };
  h.context.chat[0].extra.qianqianjie_floor.chatId = OTHER_CHAT;
  h.context.chat.push(assistant('待追加的新尾'), user('确认新尾'));
  h.backend.setConflictRoot(true);
  const state = await h.runtime.refreshStatus(); assert.equal(state.status, 'conflict'); assert.equal(state.activeRun, null);
  const saved = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(saved.rootRevision, original.rootRevision); assert.deepEqual(saved.floors, original.floors);
});

test('保存期间仅楼标变坏仍保健康提交，终态使用提交后证明待核', async () => {
  const h = harness([assistant('既有正文'), user('确认既有')], { modernAnchors: true });
  await h.runtime.start();
  const original = await h.store.readReachable({ mode: 'runtime' });
  h.context.chat[0].extra.qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId: original.floors[0].id };
  h.context.chat.push(assistant('健康新尾'), user('确认新尾'));
  h.backend.setBeforePut(({ key }) => {
    if (key === 'v3-root') h.context.chat[0].extra.qianqianjie_floor.chatId = OTHER_CHAT;
  });
  const state = await h.runtime.refreshStatus();
  const saved = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(saved.floors.length, 2);
  assert.deepEqual(saved.floors[0].content, original.floors[0].content);
  assert.equal(saved.floors.at(-1).content.canonicalContent, '健康新尾');
  assert.equal(state.status, 'needsReview');
  assert.equal(state.activeRun, null);
  assert.equal(state.reviewReason.code, 'markerMismatch');
  assert.equal(state.bindingIssues[0].code, 'markerRejected');
});

test('旧楼分批落位时同版副本继续，改版重算，停用不再写入', async t => {
  const h = harness(Array.from({ length: 514 }, (_, index) => assistant(`旧楼-${index}`)));
  await h.runtime.start();
  const parent = h.runtime.getReachable();
  assert.equal(parent.floors.length, 513);
  const scheduler = Object.getOwnPropertyDescriptor(globalThis, 'scheduler');
  t.after(() => {
    if (scheduler) Object.defineProperty(globalThis, 'scheduler', scheduler);
    else delete globalThis.scheduler;
  });
  let pauses, onPause;
  Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: {
    async yield() { if (++pauses === 2) onPause(); },
  } });
  const append = async callback => {
    pauses = 0; onPause = callback;
    h.context.chat.push(assistant(`下一楼-${h.context.chat.length}`));
    h.backend.calls.length = 0;
    return h.runtime.refreshStatus();
  };
  const runReads = () => h.backend.calls.filter(([method,,key]) => method === 'get' && key.startsWith('v3-run-')).length;
  const same = await append(() => h.runtime.adoptReachable(structuredClone(parent)));
  assert.equal(same.status, 'ready');
  const sameReads = runReads();
  assert.equal(h.runtime.getReachable().floors.length, 514);
  const changeVersion = () => {
    const root = h.backend.records.get(`chat-${CHAT}/v3-root`);
    h.runtime.adoptReachable({ ...h.runtime.getReachable(), rootRevision: ++root.revision });
  };
  const changed = await append(changeVersion);
  assert.equal(changed.status, 'ready');
  assert.equal(runReads(), sameReads + 1, '只在换版时重算');
  assert.equal(h.runtime.getReachable().floors.length, 515);
  assert.deepEqual(h.backend.calls.filter(([method,,key]) => method === 'put' && key === 'v3-root').map(call => call[3]), [parent.rootRevision + 2]);
  const edited = await append(() => {
    changeVersion();
    h.context.chat.at(-2).mes = h.context.chat.at(-2).swipes[0] = '登记期间重写';
  });
  assert.equal(edited.status, 'stale');
  await waitForRuntimeStatus(h.runtime, 'ready', '按新正文重新登记');
  await new Promise(resolve => setImmediate(resolve)); // 等自动重登退出 activeOperation。
  assert.equal(h.runtime.getReachable().floors.at(-1).content.canonicalContent, '登记期间重写');
  assert.equal(h.backend.calls.filter(([method,,key]) => method === 'put' && key === 'v3-root').length, 1);
  const stopped = await append(() => h.setEnabled(false));
  assert.equal(stopped.status, 'disabled');
  assert.equal(pauses, 2);
  assert.equal(h.backend.calls.some(([method]) => method === 'put'), false);
});

test('129→130 楼增量封口只写新 floorOrder 分片，早期定位变化时重新生成 shard 0', async () => {
  const h = harness(Array.from({ length: 130 }, (_, index) => assistant(`长图楼-${index + 1}`)));
  await h.runtime.start();
  const firstRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const firstCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${firstRoot.headCheckpointId}`).data;
  assert.equal(firstCheckpoint.producedRefs.floors.length, 129);
  const firstIndexKeys = firstCheckpoint.producedRefs.indexes;
  assert.equal(firstIndexKeys.length, 2, '129 楼落在两个 floorOrder 分片');
  const shard0Key = firstIndexKeys.find(key => key.startsWith('v3-index-floorOrder-0-'));
  const firstShard1Key = firstIndexKeys.find(key => key.startsWith('v3-index-floorOrder-1-'));
  assert.ok(shard0Key && firstShard1Key);

  h.context.chat.push(assistant('长图楼-131'));
  const indexPuts = [];
  h.backend.setBeforePut(({ key, data }) => { if (data?.recordType === 'index') indexPuts.push(key); });
  const sealed = await h.runtime.refreshStatus();
  h.backend.setBeforePut(null);
  assert.equal(sealed.status, 'ready');
  const secondRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const secondCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${secondRoot.headCheckpointId}`).data;
  const secondShard0Key = secondCheckpoint.producedRefs.indexes.find(key => key.startsWith('v3-index-floorOrder-0-'));
  const secondShard1Key = secondCheckpoint.producedRefs.indexes.find(key => key.startsWith('v3-index-floorOrder-1-'));
  assert.equal(secondShard0Key, shard0Key, '未变化的分片 0 保持原记录');
  assert.notEqual(secondShard1Key, firstShard1Key, '新楼所在分片 1 重新生成');
  assert.deepEqual(indexPuts, [secondShard1Key], '只写入新分片 1');
  const secondRun = h.backend.records.get(`chat-${CHAT}/v3-run-${secondCheckpoint.runId}`).data;
  assert.equal(secondRun.preparedRecordRefs.includes(shard0Key), false, '复用的分片不列入 preparedRecordRefs');
  assert.equal(secondRun.preparedRecordRefs.includes(secondShard1Key), true);
  const secondReachable = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(secondReachable.status, 'ready');
  assert.ok(secondReachable.checkpoint.producedRefs.indexes.includes(shard0Key));
  assert.ok(secondReachable.checkpoint.producedRefs.indexes.includes(secondShard1Key));
  assert.deepEqual(new Set(secondReachable.root.indexManifest.floor), new Set([shard0Key, secondShard1Key]));

  h.context.chat.unshift(user('插入的非楼层消息'));
  const relocatedPuts = [];
  h.backend.setBeforePut(({ key, data }) => { if (data?.recordType === 'index') relocatedPuts.push(key); });
  const relocated = await h.runtime.refreshStatus();
  h.backend.setBeforePut(null);
  assert.equal(relocated.status, 'ready');
  const thirdRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const thirdCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${thirdRoot.headCheckpointId}`).data;
  const movedShard0Key = thirdCheckpoint.producedRefs.indexes.find(key => key.startsWith('v3-index-floorOrder-0-'));
  assert.notEqual(movedShard0Key, shard0Key, '早期楼 hostLocator 变化必须重新生成 shard 0');
  assert.ok(relocatedPuts.includes(movedShard0Key), '重新生成的 shard 0 必须落盘');
  assert.equal(thirdCheckpoint.producedRefs.indexes.includes(shard0Key), false);
  const relocatedReachable = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(relocatedReachable.status, 'ready');
  assert.equal(relocatedReachable.floors[0].hostLocator.messageIndex, 1, '插入非楼层消息后首楼 messageIndex 后移');
});

test('封口超时后重试复用已写的新楼与新分片，prepared 恢复不触碰未变分片', async () => {
  const h = harness(Array.from({ length: 130 }, (_, index) => assistant(`恢复楼-${index + 1}`)));
  await h.runtime.start();
  const firstRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const firstCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${firstRoot.headCheckpointId}`).data;
  const shard0Key = firstCheckpoint.producedRefs.indexes.find(key => key.startsWith('v3-index-floorOrder-0-'));
  const oldShard1Key = firstCheckpoint.producedRefs.indexes.find(key => key.startsWith('v3-index-floorOrder-1-'));
  assert.ok(shard0Key && oldShard1Key);

  h.context.chat.push(assistant('恢复楼-131'));
  const failedIndexPuts = [];
  let timedOut = false;
  h.backend.setBeforePut(({ key, data }) => {
    if (data?.recordType === 'index') failedIndexPuts.push(key);
    if (!timedOut && key.startsWith('v3-checkpoint-')) {
      timedOut = true;
      throw Object.assign(new Error('BACKEND_TIMEOUT'), { code: 'BACKEND_TIMEOUT' });
    }
  });
  const failed = await h.runtime.refreshStatus();
  h.backend.setBeforePut(null);
  assert.equal(failed.status, 'error');
  assert.equal(timedOut, true, '首次封口的 checkpoint PUT 被中断');
  const newShardKey = failedIndexPuts.find(key => key.startsWith('v3-index-floorOrder-1-') && key !== oldShard1Key);
  assert.ok(newShardKey, '失败前新分片已写入');
  const newFloor = [...h.backend.records.values()].map(item => item.data)
    .find(item => item.recordType === 'floor' && item.content?.canonicalContent === '恢复楼-130');
  assert.ok(newFloor, '失败前新楼已写入');
  const newFloorKey = h.store.recordKey(newFloor);
  const retryableRun = [...h.backend.records.values()].map(item => item.data)
    .find(item => item.recordType === 'run' && item.phase === 'retryableError');
  assert.ok(retryableRun);
  assert.ok(retryableRun.preparedRecordRefs.includes(newFloorKey));
  assert.ok(retryableRun.preparedRecordRefs.includes(newShardKey));
  assert.equal(h.backend.records.get(`chat-${CHAT}/${newShardKey}`).revision, 1);

  h.backend.calls.length = 0;
  const retried = await h.runtime.refreshStatus();
  assert.equal(retried.status, 'ready');
  const finalRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const finalCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${finalRoot.headCheckpointId}`).data;
  const checkpointPutAt = h.backend.calls.findIndex(call => call[0] === 'put' && call[2] === `v3-checkpoint-${finalCheckpoint.id}`);
  assert.ok(checkpointPutAt >= 0);
  const shard0PreparedCalls = h.backend.calls.slice(0, checkpointPutAt).filter(call => call[2] === shard0Key);
  assert.equal(shard0PreparedCalls.length, 0, 'prepared 恢复既不读取也不重写未变化分片');
  const shard0Puts = h.backend.calls.filter(call => call[0] === 'put' && call[2] === shard0Key);
  assert.equal(shard0Puts.length, 0, '未变化分片不重写');
  const shard0CommitChecks = h.backend.calls.slice(checkpointPutAt).filter(call => call[2] === shard0Key);
  assert.ok(shard0CommitChecks.every(call => call[0] === 'get'), 'root CAS 前重读落盘图时仅按完整索引集校验未变化分片');
  const newIndexCalls = h.backend.calls.filter(call => call[2] === newShardKey);
  assert.ok(newIndexCalls.some(call => call[0] === 'get'), '恢复时核验已写入的新分片');
  assert.equal(newIndexCalls.some(call => call[0] === 'put'), false, '已写入的新分片不被重写');
  const newFloorCalls = h.backend.calls.filter(call => call[2] === newFloorKey);
  assert.ok(newFloorCalls.some(call => call[0] === 'get'));
  assert.equal(newFloorCalls.some(call => call[0] === 'put'), false);
  assert.ok(h.backend.calls.some(call => call[0] === 'get' && call[2] === h.store.recordKey(retryableRun)), '重试读取并恢复 prepared run');
  assert.ok(finalCheckpoint.producedRefs.indexes.includes(shard0Key));
  assert.ok(finalCheckpoint.producedRefs.indexes.includes(newShardKey));
  assert.deepEqual(new Set(finalRoot.indexManifest.floor), new Set([shard0Key, newShardKey]));
  const finalReachable = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(finalReachable.status, 'ready');
  assert.equal(finalReachable.floors.at(-1).content.canonicalContent, '恢复楼-130');
});

test('legacy 布局或 legacy 快照缺索引时重封口不复用旧索引，写入 checkpoint 对应的新 floorOrder 分片', async () => {
  {
    const h = harness();
    await h.runtime.start();
    const legacy = await installLegacyIndexFixture(h);
    const legacyFloorOrderKeys = legacy.keys.filter(key => key.includes('-floorOrder-'));
    assert.ok(legacyFloorOrderKeys.length > 0);
    h.context.chat.push(user('确认第三楼'));
    const indexPuts = [];
    h.backend.setBeforePut(({ key, data }) => { if (data?.recordType === 'index') indexPuts.push(key); });
    const store = createFoundationStore({
      client: h.backend.client,
      contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
    });
    const runtime = createFoundationRuntime({
      hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
      store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(16000),
      now: () => new Date('2026-09-02T04:00:00.000Z'), logger: { warn() {} },
    });
    const state = await runtime.start();
    h.backend.setBeforePut(null);
    assert.equal(state.status, 'ready');
    const upgraded = await store.readReachable({ mode: 'runtime' });
    assert.equal(upgraded.checkpoint.indexLayout, 'floorOrder-v1');
    assert.ok(upgraded.indexes.every(index => index.kind === 'floorOrder'));
    const upgradedKeys = upgraded.checkpoint.producedRefs.indexes;
    assert.ok(upgradedKeys.every(key => !legacyFloorOrderKeys.includes(key)), '缺少 floorOrder-v1 布局标识时不得复用旧 floorOrder');
    assert.deepEqual(new Set(indexPuts), new Set(upgradedKeys));
    for (const key of upgradedKeys) {
      assert.equal(h.backend.records.get(`chat-${CHAT}/${key}`).data.sourceCheckpointId, upgraded.checkpoint.id);
    }
    assert.ok(legacyFloorOrderKeys.every(key => h.backend.records.has(`chat-${CHAT}/${key}`)), '旧索引只变为不可达历史');
    assert.deepEqual(new Set(upgraded.root.indexManifest.floor), new Set(upgradedKeys));
  }
  {
    const h = harness(Array.from({ length: 130 }, (_, index) => assistant(`缺索引楼-${index + 1}`)));
    await h.runtime.start();
    const collection = `chat-${CHAT}/`;
    const rootEnvelope = h.backend.records.get(`${collection}v3-root`);
    const checkpointEnvelope = h.backend.records.get(`${collection}v3-checkpoint-${rootEnvelope.data.headCheckpointId}`);
    const runEnvelope = h.backend.records.get(`${collection}v3-run-${checkpointEnvelope.data.runId}`);
    const oldIndexKeys = checkpointEnvelope.data.producedRefs.indexes;
    assert.equal(oldIndexKeys.length, 2);
    h.backend.records.delete(`${collection}${oldIndexKeys[0]}`);
    delete rootEnvelope.data.sourceSnapshotFingerprint;
    delete checkpointEnvelope.data.sourceSnapshotFingerprint;
    delete runEnvelope.data.inputSnapshotFingerprint;
    const indexPuts = [];
    h.backend.setBeforePut(({ key, data }) => { if (data?.recordType === 'index') indexPuts.push(key); });
    const store = createFoundationStore({
      client: h.backend.client,
      contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }),
    });
    const runtime = createFoundationRuntime({
      hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } }),
      store, contextProvider: () => h.context, scanCandidates: legacyScanner, newUuid: uuidFactory(17000),
      now: () => new Date('2026-09-02T04:30:00.000Z'), logger: { warn() {} },
    });
    const state = await runtime.start();
    h.backend.setBeforePut(null);
    assert.equal(state.status, 'ready');
    const upgraded = await store.readReachable({ mode: 'runtime' });
    const upgradedKeys = upgraded.checkpoint.producedRefs.indexes;
    assert.equal(upgraded.checkpoint.indexLayout, 'floorOrder-v1');
    assert.equal(upgradedKeys.length, 2);
    assert.ok(upgradedKeys.every(key => !oldIndexKeys.includes(key)), 'indexesMissing 为真时必须全部重写而不复用残留分片');
    assert.deepEqual(new Set(indexPuts), new Set(upgradedKeys));
    for (const key of upgradedKeys) {
      assert.equal(h.backend.records.get(`chat-${CHAT}/${key}`).data.sourceCheckpointId, upgraded.checkpoint.id);
    }
    assert.ok(h.backend.records.has(`${collection}${oldIndexKeys[1]}`), '未删除的旧分片也保留为不可达历史');
    assert.deepEqual(new Set(upgraded.root.indexManifest.floor), new Set(upgradedKeys));
  }
});

test('管理刷新同目标等价重入复用完整任务且核对期间持续busy', async () => {
  const h = harness([assistant('首楼'), user('确认')], { modernAnchors: true });
  await h.runtime.start();
  let release, entered; const started = new Promise(resolve => { entered = resolve; });
  let recoveries = 0;
  const foundation = { ...h.runtime, async recoverOrphanTailAnchor() {
    recoveries++; entered(); await new Promise(resolve => { release = resolve; }); return h.runtime.getState();
  } };
  const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: async () => { throw Error('model'); }, generateUtilityTask: async () => { throw Error('model'); }, failureStorage: null });
  const options = { preferCached: false, recoverTailDeletion: true, reconcileFoundation: true };
  const first = memory.refreshStatus(options); await started;
  const second = memory.refreshStatus(options);
  assert.equal(second, first, '同目标同强度必须共用Promise');
  assert.equal(memory.getActivityState().busy, true);
  assert.equal(memory.getState().memoryWorkBusy, true);
  assert.equal(memory.getState().memorySyncStatus, 'syncing');
  release(); await first;
  assert.equal(recoveries, 1);
  assert.equal(memory.getActivityState().busy, false);
  assert.notEqual(memory.getState().memorySyncStatus, 'syncing', 'Promise包含后台投影结算');
});

test('提交前索引超时保留目标楼号和核对原因，根不发布', async () => {
  const h = harness([assistant('一楼'), user('确认')], { modernAnchors: true });
  h.backend.setBeforeGet(({ key }) => { if (key.startsWith('v3-index-')) throw Object.assign(new Error('读取记忆超时，请稍后重试。'), { code: 'BACKEND_TIMEOUT', name: 'TimeoutError' }); });
  const result = await h.runtime.start();
  assert.equal(result.status, 'error');
  assert.match(result.lastError, /第 0 楼.*核对楼层索引超时/);
  assert.deepEqual(result.lastErrorDiagnostic, { step: 'checkingIndexes', name: 'Error', code: 'V3_COMMIT_INDEX_TIMEOUT', causeCode: 'BACKEND_TIMEOUT' });
  assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), false);
});

test('已备run继续保存不重复回写capturing validating sealing', async () => {
  const h = harness(); h.backend.setFailPutPrefix('v3-checkpoint-');
  assert.equal((await h.runtime.start()).status, 'error');
  const offset = h.backend.runPhases.length; h.backend.setFailPutPrefix(null);
  assert.equal((await h.runtime.refreshStatus()).status, 'ready');
  assert.deepEqual(h.backend.runPhases.slice(offset), ['committing', 'completed']);
});

test('root CAS已落盘但应答丢失只核对原根，不重复根写且可靠结算', async () => {
  const h = harness(); const put = h.backend.client.put; let lost = false;
  h.backend.client.put = async (...args) => {
    const result = await put(...args);
    if (args[1] === 'v3-root' && !lost) { lost = true; throw Object.assign(new Error('保存记忆超时，请稍后重试。'), { code: 'BACKEND_TIMEOUT', name: 'TimeoutError' }); }
    return result;
  };
  const result = await h.runtime.start();
  assert.equal(result.status, 'ready'); assert.equal(result.lastError, null);
  assert.equal(h.backend.calls.filter(call => call[0] === 'put' && call[2] === 'v3-root').length, 1);
  assert.equal((await h.store.readReachable()).run.phase, 'completed');
});

test('普通稳定未登记楼与真正前楼待确认分开显示', async () => {
  const h = harness([assistant('首楼'), user('确认'), assistant('尾楼')], { modernAnchors: true });
  const result = await h.runtime.inspect('fresh', { allowCached: false });
  assert.deepEqual(result.unregisteredCandidates.map(item => item.reason), ['pendingRegistration', 'waitingNextUser']);
});

test('索引封口使用独立批读且完整校验，进度只在真实索引读取时发布', async () => {
  for (const corrupt of [false, true]) {
    const h = harness(Array.from({ length: 129 }, (_, index) => [assistant(`正文${index}`), user(`确认${index}`)]).flat(), { modernAnchors: true });
    const groups = [], activity = [];
    h.runtime.subscribeActivity(value => activity.push(value));
    h.backend.client.getMany = async (collection, keys) => {
      groups.push(keys);
      assert.ok(keys.every(key => key.startsWith('v3-index-')), '该封口批只核索引');
      assert.ok(activity.some(value => value.phase === 'checkingIndexes' && value.messageIndex === undefined));
      return Promise.all(keys.map(async recordId => {
        const envelope = await h.backend.client.get(collection, recordId);
        if (corrupt) envelope.data.entries[0].key = '99';
        return { recordId, status: 200, envelope };
      }));
    };
    const result = await h.runtime.start();
    assert.equal(groups.length, 1);
    assert.equal(result.status, corrupt ? 'error' : 'ready');
    assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), !corrupt);
  }
});

test('已备run提示缺项/重排不阻止正常缺件补写，成功清除旧失败', async () => {
  for (const mode of ['missingHint', 'reorderedHint', 'missingRecord']) {
    const h = harness(); h.backend.setFailPutPrefix('v3-checkpoint-');
    assert.equal((await h.runtime.start()).status, 'error');
    const run = [...h.backend.records.values()].find(value => value.data.recordType === 'run');
    if (mode === 'missingHint') run.data.preparedRecordRefs = [];
    if (mode === 'reorderedHint') run.data.preparedRecordRefs.reverse();
    if (mode === 'missingRecord') {
      const key = [...h.backend.records.keys()].find(value => value.includes('/v3-floor-'));
      h.backend.records.delete(key);
    }
    h.backend.setFailPutPrefix(null);
    assert.equal((await h.runtime.refreshStatus()).status, 'ready', mode);
    const graph = await h.store.readReachable();
    assert.equal(graph.status, 'ready'); assert.deepEqual(graph.run.failedItems, []);
  }
});

test('固定恢复读原聊天异常准确退出busy并保原错误，手动重试才继续', async () => {
  const h = harness([assistant('旧楼'), user('确认')], { modernAnchors: true }); await h.runtime.start();
  const orphanId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  h.context.chat.push(assistant('新楼', { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: orphanId } }), user('确认新楼'));
  let reads = 0;
  const foundation = createFoundationRuntime({ hostAdapter: h.hostAdapter, store: h.store, contextProvider: () => h.context,
    fetchImpl: async () => { reads++; throw Object.assign(new Error('读取记忆超时，请稍后重试。'), { code: 'BACKEND_TIMEOUT', name: 'TimeoutError' }); }, logger: { warn() {} } });
  const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: async () => { throw Error('model'); }, generateUtilityTask: async () => { throw Error('model'); }, failureStorage: null });
  const result = await memory.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
  assert.equal(result.status, 'error'); assert.equal(result.memorySyncStatus, 'error');
  assert.match(result.memorySyncError.message, /超时/);
  assert.equal(memory.getActivityState().busy, false); assert.equal(foundation.getActivityState().busy, false);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(reads, 1);
});

test('根写失败且核对失败保留原写错误，不发第二次根写', async () => {
  const h = harness(); let roots = 0, attempted = false;
  const writeError = Object.assign(new Error('保存记忆超时，请稍后重试。'), { code: 'BACKEND_TIMEOUT', name: 'TimeoutError' });
  h.backend.setBeforePut(({ key }) => { if (key === 'v3-root') { roots++; attempted = true; throw writeError; } });
  h.backend.setBeforeGet(({ key }) => { if (attempted && key === 'v3-root') throw Object.assign(new Error('核对读取失败'), { code: 'BACKEND_NETWORK' }); });
  assert.equal((await h.runtime.start()).status, 'error');
  assert.match(h.runtime.getState().lastError, /超时/); assert.equal(roots, 1);
  assert.equal(h.backend.records.has(`chat-${CHAT}/v3-root`), false);
});

test('弱刷新不捕获恢复目标，强意图只升级一次且不遍历任意聊天extra', async () => {
  const h = harness([assistant('首楼'), user('确认')], { modernAnchors: true }); await h.runtime.start();
  let release, entered, captures = 0, recoveries = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const foundation = { ...h.runtime, captureOrphanRecoveryTarget() { captures++; return h.runtime.captureOrphanRecoveryTarget(); },
    async inspect() { entered(); await new Promise(resolve => { release = resolve; }); return h.runtime.getState(); },
    async recoverOrphanTailAnchor() { recoveries++; return h.runtime.getState(); } };
  const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store: h.store, hostAdapter: h.hostAdapter,
    generateAnalysisTask: async () => { throw Error('model'); }, generateUtilityTask: async () => { throw Error('model'); }, failureStorage: null });
  const weak = memory.refreshStatus({ preferCached: true }); await started; assert.equal(captures, 0);
  const unrelated = {}; unrelated.self = unrelated; h.context.chat[0].extra.unrelated = unrelated;
  const options = { preferCached: false, recoverTailDeletion: true, reconcileFoundation: true };
  const strong = memory.refreshStatus(options), duplicate = memory.refreshStatus(options);
  assert.notEqual(strong, weak); assert.equal(duplicate, strong); assert.equal(captures, 1); assert.equal(recoveries, 0);
  release(); await strong;
  assert.equal(recoveries, 1); assert.equal(memory.getActivityState().busy, false);
});

for (const platform of ['Android', 'Windows']) test(platform + ' TT 冻结楼冷读按物理地址分组，返回顺序、逐楼校验与当前楼不变', async t => {
  mockWindowsTt(t).navigator.userAgentData = { platform };
  const h = harness(Array.from({ length: 129 }, (_, i) => [assistant('历史正文' + i), user('继续' + i)]).flat(), { modernAnchors: true });
  await h.runtime.start();
  const original = await h.store.readReachable();
  assert.equal(original.floors.length, 129);
  const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const descriptor = createMigrationDescriptor({ id, chatId: CHAT, createdAt: '2026-12-23T00:00:00Z',
    source: { chatId: OTHER_CHAT, hostChatId: 'old', characterLocator: 'test.png', personaLocator: 'user.png' },
    reachable: { ...original, floors: original.floors.slice(0, 127) } });
  const coll = 'chat-' + CHAT;
  await h.backend.client.put(coll, 'v3-migration-' + id, descriptor, 0);
  await h.backend.client.put(coll, 'v3-root', { ...original.root, migrationDescriptorId: id }, original.rootRevision);
  const reads = [];
  const client = { ...h.backend.client, async getMany(collection, ids) {
    assert.ok(ids.length <= 64);
    reads.push(...ids.filter(k => k.startsWith('v3-floor-')));
    return Promise.all(ids.map(async recordId => ({ recordId, status: 200, envelope: await h.backend.client.get(collection, recordId) })));
  } };
  const load = () => createFoundationStore({ client, contextProvider: () => ({ chatId: CHAT }) }).readReachable({ mode: 'projection' });
  const off = await load();
  const reference = reads.splice(0);
  assert.equal(reference.length, 129);
  assert.ok(selectChat(CHAT));
  const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  let frozenHashes = 0, liveHashes = 0;
  const spy = t.mock.method(globalThis.crypto.subtle, 'digest', (algorithm, data) => {
    const raw = new TextDecoder().decode(data);
    if (raw === '历史正文0') frozenHashes++;
    if (raw === '历史正文128') liveHashes++;
    return digest(algorithm, data);
  });
  const on = await load();
  spy.mock.restore();
  assert.deepEqual(on, off);
  assert.equal(frozenHashes, 1);
  assert.equal(liveHashes, 2);
  assert.notDeepEqual(reads, reference);
  const address = key => createHash('sha256').update(key).digest('hex');
  assert.deepEqual(reads.map(address), reference.map(address).sort());
  const saved = h.backend.records.get(coll + '/' + reference[0]);
  saved.data.content.canonicalContent += '篡改';
  await assert.rejects(load(), { code: 'V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID' });
});

test('冻结楼的单次校验证据不跨正文、指纹或聊天身份复用', async () => {
  const h = harness();
  await h.runtime.start();
  const source = (await h.store.readReachable()).floors[0];
  for (const key of ['canonicalContent', 'canonicalFingerprint']) {
    const floor = structuredClone(source);
    await verifyFrozenFloorContent(floor);
    floor.content[key] = key === 'canonicalContent' ? '不同正文' : 'sha256:' + '0'.repeat(64);
    await assert.rejects(validateFoundationFloorContent(floor, { expectedChatId: CHAT }), { code: 'V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID' });
  }
  await verifyFrozenFloorContent(source);
  await assert.rejects(validateFoundationFloorContent(source, { expectedChatId: OTHER_CHAT }));
});

for (const platform of ['Android', 'Windows']) test(platform + ' TT 冻结楼清单缺项按首批决定重排，保留全部命中和原序', async t => {
  mockWindowsTt(t).navigator.userAgentData = { platform };
  const h = harness(Array.from({ length: 193 }, (_, i) => [assistant('旧正文' + i), user('继续' + i)]).flat(), { modernAnchors: true });
  await h.runtime.start();
  const original = await h.store.readReachable();
  const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const descriptor = createMigrationDescriptor({ id, chatId: CHAT, createdAt: '2026-12-23T00:00:00Z',
    source: { chatId: OTHER_CHAT, hostChatId: 'old', characterLocator: 'test.png', personaLocator: 'user.png' },
    reachable: { ...original, floors: original.floors.slice(0, 191) } });
  const coll = 'chat-' + CHAT;
  await h.backend.client.put(coll, 'v3-migration-' + id, descriptor, 0);
  await h.backend.client.put(coll, 'v3-root', { ...original.root, migrationDescriptorId: id }, original.rootRevision);
  assert.ok(selectChat(CHAT));
  const keys = original.checkpoint.producedRefs.floors.map(key => 'v3-floor-' + key);
  const rows = new Map(await Promise.all(keys.map(async key => [key, await h.backend.client.get(coll, key)])));
  const address = key => createHash('sha256').update(key).digest('hex');
  for (const misses of [0, 31, 32, 64]) {
    const expected = keys.filter((_, i) => i % 64 < misses);
    const fetched = [], cached = [];
    const client = { ...h.backend.client, async getMany(collection, ids) {
      assert.ok(ids.length <= 64);
      fetched.push(...ids.filter(key => rows.has(key)));
      return Promise.all(ids.map(async recordId => ({ recordId, status: 200, envelope: await h.backend.client.get(collection, recordId) })));
    } };
    const cache = {
      scopeFor: async () => 'scope',
      readManifest: async () => ({ recordRefs: { floor: keys } }),
      async readRecords(_scope, _witness, type, ids) {
        if (type !== 'floor') return ids.map(() => null);
        cached.push(...ids);
        return ids.map(key => expected.includes(key) ? null : structuredClone(rows.get(key)));
      },
    };
    const state = await createFoundationStore({ client, contextProvider: () => ({ chatId: CHAT }), coreRecordCache: cache })
      .readReachable({ mode: 'projection' });
    assert.deepEqual(state.floors, original.floors);
    assert.deepEqual(cached.slice(0, 64), keys.slice(0, 64));
    assert.deepEqual([...cached].sort(), [...keys].sort());
    assert.deepEqual(fetched, misses < 32 ? expected : [...expected.slice(0, misses),
      ...expected.slice(misses).sort((a, b) => address(a).localeCompare(address(b)))]);
  }
});


test('基础诊断仅保留当前异常的安全字段，成功和切聊清除', async () => {
  const h = harness();
  const failure = Object.assign(new TypeError('PRIVATE_BODY'), { name: 'PrivateName', code: 'BACKEND_HTTP', status: 413,
    response: 'PRIVATE_BODY', stack: 'PRIVATE_BODY', cause: { code: 'PRIVATE_BODY' } });
  h.backend.setBeforeGet(({ key }) => { if (key === 'v3-root') throw failure; });
  let state = await h.runtime.start();
  assert.equal(state.status, 'error');
  assert.deepEqual(state.lastErrorDiagnostic, { step: 'readReachable', code: 'BACKEND_HTTP', httpStatus: 413 });
  delete failure.status;
  failure.code = 'UNKNOWN_PRIVATE';
  state = await h.runtime.refreshStatus();
  assert.deepEqual(state.lastErrorDiagnostic, { step: 'readReachable' });
  h.runtime.invalidate();
  assert.equal(h.runtime.getState().lastErrorDiagnostic, null);
  assert.equal(h.runtime.getState().lastError, null);
  h.backend.setBeforeGet(null);
  assert.equal((await h.runtime.start()).lastErrorDiagnostic, null);
});
