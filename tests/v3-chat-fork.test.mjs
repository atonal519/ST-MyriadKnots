import test from 'node:test';
import { reviewedCsePacket } from './helpers/reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { captureTargetChatDescriptor, createHostAdapter } from '../src/v3/host-adapter.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { createChatMemoryMigration } from '../src/chat-memory-migration.js';
import { createChatBranchInitializer } from '../src/v3/chat-branch-inheritance.js';
import { initializeMigrationGraph } from '../src/v3/memory-migration.js';
import { MIGRATION_ALIAS_KEY, migrationPartition } from '../src/v3/migration-prefix.js';
import { createV3RecallRuntime, projectHistoricalRecallReceipt, RECALL_PROMPT_SLOT, RECALL_RECEIPT_KEY } from '../src/v3/recall-runtime.js';
import { createPeopleWorkspaceStore } from '../src/v3/people-workspace.js';
import { replayCurrentState } from '../src/v3/cse-engine.js';
import { EXTRACTOR_SYSTEM_PROMPT } from '../src/v3/extractor.js';
import { createChatIdentityCoordinator, CHAT_IDENTITY_COLLECTION } from '../src/chat-identity.js';
import { createChatSession } from '../src/chat-session.js';
import { createPluginLifecycle } from '../src/plugin-lifecycle.js';
import { deterministicUuid, scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { createTimeStore } from '../src/v3/time-runtime.js';
import { createVectorIndex, VECTOR_INDEX_ID } from '../src/v3/vector-index.js';
import { projectVectorSources } from '../src/v3/vector-source.js';
import { selectRecallMemories } from '../src/v3/recall-source.js';
import { createBackendClient } from '../src/backend-client.js';
import { createExtractorEnvelope, normalizeExtractorResponse } from '../src/v3/extractor.js';
import { createPluginActivity } from '../src/plugin-activity.js';
import { createIndexedDbCoreRecordCache } from '../src/v3/indexeddb-core-cache.js';
import { localForageHarness } from './helpers/indexeddb-harness.mjs';
import { persistMessageFloorAnchors, readTargetChatFile } from '../src/v3/message-floor-anchor.js';

const SOURCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = '2026-09-05T00:00:00.000Z';
test('慢速：批写普通分支经实际能力协商逐包保存完整floor与memory并更新活动数量', async () => {
  const count = 3963, backend = backendHarness(), chat = [];
  for (let index = 0; index < count; index++) chat.push(assistant(`第${index + 1}份中性资料。`), user(`继续${index + 1}`));
  const sourceContext = context('batch-source', SOURCE, chat), sourceIdentity = identity('batch-source', SOURCE);
  const sourceAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
  const sourceRuntime = createFoundationRuntime({ store: sourceStore, hostAdapter: sourceAdapter, contextProvider: () => sourceContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  assert.equal((await sourceRuntime.start()).status, 'ready');
  const source = await sourceStore.readReachable(), memoryIds = [], memories = [];
  anchorSourceFloors(sourceContext, source);
  for (const floor of source.floors) {
    const envelope = await createExtractorEnvelope({ batchId: floor.id, chatId: SOURCE, narrativeGeneration: source.root.narrativeGeneration, checkpointId: source.checkpoint.id, floor });
    const compiled = await normalizeExtractorResponse({ envelope, floor, response: { summary: `摘要${floor.assistantSeq}` }, existingEntities: [], now: NOW, expectedScope: envelope.scope });
    memoryIds.push(compiled.memory.id); memories.push(compiled.memory); await backend.client.put(`chat-${SOURCE}`, `v3-floor-memory-${compiled.memory.id}`, compiled.memory, 0);
  }
  backend.records.get(`chat-${SOURCE}/v3-checkpoint-${source.checkpoint.id}`).data.producedRefs.floorMemories = memoryIds;
  backend.records.get(`chat-${SOURCE}/v3-checkpoint-${source.checkpoint.id}`).data.capabilities.memoryReady = true;
  backend.records.get(`chat-${SOURCE}/v3-root`).data.capabilities.memoryReady = true;
  const targetContext = context('batch-target', SOURCE, structuredClone(chat));
  const targetId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, targetContext.chatId, 'character.png']);
  targetContext.chatMetadata.qianqianjie.chatId = targetId;
  const targetOwner = { hostChatId: targetContext.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' };
  backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${targetId}`, { revision: 1, data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: targetId, owner: targetOwner, state: 'preparing', sourceChatId: SOURCE, createdAt: NOW, updatedAt: NOW } });
  let inFlight = 0, maxInFlight = 0, packets = 0, health = 0; const events = [];
  const client = createBackendClient({ fetchImpl: async (url, options = {}) => {
    const path = url.split('/v1/')[1].split('/').map(decodeURIComponent), body = options.body ? JSON.parse(options.body) : {};
    try {
      if (path[0] === 'health') { health++; return Response.json({ ok: true, api: { current: 1, supported: [1] }, capabilities: { records: true, optimisticRevision: true, recordBatchRead: true, recordBatchWrite: true } }); }
      const collection = path[2], key = path[3];
      if (path[0] === 'record-batch') {
        if (options.method === 'POST') return Response.json(await Promise.all(body.recordIds.map(async recordId => {
          try { return { recordId, status: 200, envelope: await backend.client.get(collection, recordId) }; }
          catch (error) { return { recordId, status: error.status, error: 'not_found', message: 'Record not found' }; }
        })));
        packets++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          assert.ok(Buffer.byteLength(options.body) <= 1048576); assert.ok(body.records.length <= 64);
          const saved = []; for (const item of body.records) saved.push({ recordId: item.recordId, status: 200, envelope: await backend.client.put(collection, item.recordId, item.data, item.expectedRevision) });
          events.push('batch'); return Response.json(saved);
        } finally { inFlight--; }
      }
      if (options.method === 'PUT') { if (collection === `chat-${targetId}` && key === 'v3-root') events.push('root'); if (collection === CHAT_IDENTITY_COLLECTION && body.data?.state === 'ready') events.push('ready'); return Response.json(await backend.client.put(collection, key, body.data, body.expectedRevision)); }
      return Response.json(await backend.client.get(collection, key));
    } catch (error) { return Response.json({}, { status: error.status ?? 500 }); }
  } });
  const adapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => targetContext } } }), targetApi = targetChatApi(targetContext);
  const initializer = createChatBranchInitializer({ client, hostAdapter: adapter, now: () => new Date(NOW), fetchImpl: targetApi.fetch });
  const coordinator = createChatIdentityCoordinator({ client, initializeBranch: initializer, now: () => new Date(NOW) });
  const session = createChatSession({ contextProvider: () => targetContext, identityCoordinator: coordinator });
  const activity = createPluginActivity([session]), copies = []; activity.subscribe(value => copies.push(value.copy));
  const result = await session.prepare(); assert.equal(result.status, 'ready'); assert.equal(maxInFlight, 1); assert.ok(packets > 1); assert.equal(health, 1);
  const target = await createFoundationStore({ client, contextProvider: () => identity(targetContext.chatId, targetId) }).readReachable();
  assert.equal(target.floors.length, count); assert.equal(target.floorMemories.length, count);
  assert.deepEqual(target.floorMemories.map(({ chatId, narrativeGeneration, ...rest }) => rest), memories.map(({ chatId, narrativeGeneration, ...rest }) => rest));
  assert.deepEqual(target.floors.map(item => item.content), source.floors.map(item => item.content));
  assert.ok(copies.some(copy => /正在复制分支记忆.*\d+\/\d+/u.test(copy))); assert.ok(copies.length < count, '每批更新文本，不逐项刷新');
  assert.ok(events.lastIndexOf('batch') < events.indexOf('root')); assert.ok(events.indexOf('root') < events.indexOf('ready')); assert.equal(activity.getState().busy, false); activity.dispose();
  console.log(JSON.stringify({ branchBatchFixture: { floors: count, memories: count, packets, maxInflightBatch: maxInFlight, healthRequests: health, activityChanges: copies.length } }));
});
const assistant = mes => ({ is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0 });
const user = mes => ({ is_user: true, is_system: false, mes, send_date: `test-user:${mes}` });
const uuidFactory = () => { let value = 1000; return () => `${(++value).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`; };

function backendHarness() {
  const records = new Map();
  const calls = [];
  const failure = status => Object.assign(new Error(`HTTP ${status}`), { status });
  const envelope = (data, revision) => ({ revision, data: structuredClone(data), createdAt: NOW, updatedAt: NOW });
  const client = {
    async get(collection, key) {
      calls.push(['get', collection, key]);
      const value = records.get(`${collection}/${key}`);
      if (!value) throw failure(404);
      return envelope(value.data, value.revision);
    },
    async put(collection, key, data, expectedRevision) {
      calls.push(['put', collection, key]);
      const mapKey = `${collection}/${key}`;
      const previous = records.get(mapKey);
      if ((previous?.revision ?? 0) !== expectedRevision) throw failure(409);
      const revision = (previous?.revision ?? 0) + 1;
      records.set(mapKey, { revision, data: structuredClone(data) });
      return envelope(data, revision);
    },
  };
  return { records, calls, client };
}

function context(hostChatId, qqjChatId, chat, characterAvatar = 'character.png') {
  const value = {
    name1: '林岚', name2: '裴晚生', characterId: 0, groupId: null, chatId: hostChatId,
    characters: [{ avatar: characterAvatar, name: '裴晚生', data: { description: '角色描述', personality: '克制', scenario: '雨夜' } }],
    userAvatar: 'persona.png', powerUserSettings: { persona_description: '调查员' },
    chatMetadata: { qianqianjie: { schemaVersion: 2, chatId: qqjChatId } }, chat,
    async saveMetadata() {}, async saveChat() { return true; }, getRequestHeaders() { return {}; },
    getWorldInfoNames() { return []; }, async loadWorldInfoBatch() { return new Map(); },
  };
  return value;
}

// These focused source fixtures do not configure index.js's persistAnchors hook.
// Supply the same QQJ fields carried by the native host copy in production.
function anchorSourceFloors(raw, reachable) {
  const frozen = migrationPartition(reachable).frozenFloorIds;
  for (const floor of reachable.floors) {
    const message = raw.chat[floor.hostLocator.messageIndex];
    if (!message || frozen.has(floor.id)) continue;
    message.extra = { ...(message.extra ?? {}), qianqianjie_floor: { schemaVersion: 1, chatId: reachable.root.chatId, floorId: floor.id } };
  }
}

function identity(hostChatId, chatId, characterLocator = 'character.png') {
  return { hostChatId, chatId, characterLocator, personaLocator: 'persona.png' };
}

function targetChatApi(context, { afterSave = null, beforeGet = null, hasIntegrity = true, saveOnlyHeader = false } = {}) {
  let header = { chat_metadata: structuredClone(context.chatMetadata) };
  if (!hasIntegrity) delete header.chat_metadata.integrity;
  let messages = structuredClone(context.chat);
  let saves = 0;
  return {
    get saves() { return saves; },
    get persistedHeader() { return structuredClone(header); },
    reloadFromContext() {
      header = { chat_metadata: structuredClone(context.chatMetadata) };
      messages = structuredClone(context.chat);
    },
    async fetch(url, options = {}) {
      if (url === '/api/chats/get') {
        await beforeGet?.({ header, messages });
        return { ok: true, async json() { return [{ ...structuredClone(header) }, ...structuredClone(messages)]; } };
      }
      assert.equal(url, '/api/chats/save');
      const body = JSON.parse(options.body);
      assert.equal(body.force, false);
      assert.equal(body.ch_name, context.name2);
      const currentIntegrity = header.chat_metadata?.integrity;
      if (currentIntegrity !== undefined) assert.equal(body.chat[0]?.chat_metadata?.integrity, currentIntegrity, '宿主保存必须携带当前 integrity');
      header = structuredClone(body.chat[0]);
      if (!saveOnlyHeader) messages = structuredClone(body.chat.slice(1));
      saves += 1;
      if (hasIntegrity) header.chat_metadata.integrity = `test-integrity-${saves}`;
      else delete header.chat_metadata.integrity;
      afterSave?.({ header, messages, saves });
      return { ok: true, async json() { return hasIntegrity ? { integrity: header.chat_metadata.integrity } : {}; } };
    },
  };
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

function chatRecords(records, chatId) {
  return JSON.stringify([...records.entries()].filter(([key]) => key.startsWith(`chat-${chatId}/`)).sort(([left], [right]) => left.localeCompare(right)));
}

async function sourceWithUnmarkedGaps({ gaps = [0], hidden = false, count = 4, hostKind = 'SillyTavern' } = {}) {
  const backend = backendHarness(), chat = [];
  for (let index = 0; index < count; index++) chat.push(assistant(`来源回复${index + 1}。`), user(`继续${index + 1}。`));
  chat[0].is_system = hidden;
  const raw = context('gap-source', SOURCE, chat);
  const adapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => raw } } });
  const store = createFoundationStore({ client: backend.client, contextProvider: () => identity(raw.chatId, SOURCE) });
  const foundation = createFoundationRuntime({ store, hostAdapter: adapter, contextProvider: () => raw,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  assert.equal((await foundation.start()).status, 'ready');
  let source = await store.readReachable();
  const memories = [];
  for (const [index, floor] of source.floors.entries()) {
    if (gaps.includes(index)) continue;
    const envelope = await createExtractorEnvelope({ batchId: floor.id, chatId: SOURCE,
      narrativeGeneration: source.root.narrativeGeneration, checkpointId: source.checkpoint.id, floor });
    const compiled = await normalizeExtractorResponse({ envelope, floor, response: { summary: `已存摘要${index + 1}` },
      existingEntities: [], now: NOW, expectedScope: envelope.scope });
    memories.push(compiled.memory.id);
    await backend.client.put(`chat-${SOURCE}`, `v3-floor-memory-${compiled.memory.id}`, compiled.memory, 0);
  }
  backend.records.get(`chat-${SOURCE}/v3-checkpoint-${source.checkpoint.id}`).data.producedRefs.floorMemories = memories;
  backend.records.get(`chat-${SOURCE}/v3-checkpoint-${source.checkpoint.id}`).data.capabilities.memoryReady = true;
  backend.records.get(`chat-${SOURCE}/v3-root`).data.capabilities.memoryReady = true;
  source = await store.readReachable();
  foundation.adoptReachable(source);
  let modelCalls = 0;
  const noModel = async () => { modelCalls++; throw new Error('分支准备不得调用模型'); };
  const anchorBindings = [];
  const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store, hostAdapter: adapter,
    generateUtilityTask: noModel, generateAnalysisTask: noModel,
    automationSettings: () => ({ enabled: false, batchSize: 1 }), now: () => new Date(NOW), logger: { warn() {} },
    persistAnchors: async options => {
      anchorBindings.push(...options.bindings);
      return persistMessageFloorAnchors({ ...options, fetchImpl: async () => ({ ok: true,
        async json() { return [{ chat_metadata: structuredClone(raw.chatMetadata) }, ...structuredClone(raw.chat)]; } }) });
    },
  });
  await memory.start();
  assert.equal(anchorBindings.length, count - gaps.length, '生产加载只为已有摘要来源楼挂标');
  return { backend, raw, source, noModel, get modelCalls() { return modelCalls; } };
}

function gapBranch(h, raw, sourceChatId, targetId, hostKind = 'SillyTavern', apiOptions = {}) {
  const adapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => raw } } }), api = targetChatApi(raw, apiOptions);
  const initialize = createChatBranchInitializer({ client: h.backend.client, hostAdapter: adapter, fetchImpl: api.fetch, now: () => new Date(NOW) });
  return { adapter, api, run: () => initialize({ raw,
    host: { hostChatId: raw.chatId, characterAvatar: 'character.png', personaAvatar: 'persona.png' }, sourceChatId, targetChatId: targetId }),
    read: () => createFoundationStore({ client: h.backend.client, contextProvider: () => identity(raw.chatId, targetId) }).readReachable() };
}

test('198正式生命周期按marker继承，首个或内部未记忆消息改文换swipe仍正常独立登记且重开只读', async () => {
  for (const hostKind of ['SillyTavern', 'Luker']) for (const variant of [
    { label: 'hidden-leading-30', gaps: [0], hidden: true, count: 30 },
    { label: 'visible-leading', gaps: [0], hidden: false, count: 4 },
    { label: 'interior', gaps: [1, 2], hidden: false, count: 4 },
  ]) {
    const h = await sourceWithUnmarkedGaps({ ...variant, hostKind });
    const sourceBefore = chatRecords(h.backend.records, SOURCE);
    const raw = context(`marker-${hostKind}-${variant.label}`, SOURCE, structuredClone(h.raw.chat));
    if (variant.count === 30) raw.chat.pop(); // 原生截到索引58：30个AI、29个记忆标记。
    raw.chatMetadata.qianqianjie.file = { hostChatId: h.raw.chatId, characterLocator: 'character.png' };
    for (const index of variant.gaps) {
      raw.chat[index * 2].mes = `目标自己的未记忆回复${index}。`;
      raw.chat[index * 2].swipes.push(raw.chat[index * 2].mes);
      raw.chat[index * 2].swipe_id = 1;
      raw.chat[index * 2].swipe_info = [{ extra: {} }, { extra: {} }];
    }
    const id = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, raw.chatId, 'character.png']);
    const branch = gapBranch(h, raw, SOURCE, id, hostKind);
    let copied, initializations = 0;
    const coordinator = createChatIdentityCoordinator({ client: h.backend.client,
      listHostChats: async () => [h.raw.chatId, raw.chatId], now: () => new Date(NOW),
      initializeBranch: async () => { initializations++; const result = await branch.run(); copied = await branch.read(); return result; } });
    const session = createChatSession({ contextProvider: () => raw, identityCoordinator: coordinator });
    const store = createFoundationStore({ client: h.backend.client, contextProvider: () => identity(raw.chatId, id) });
    const foundation = createFoundationRuntime({ store, hostAdapter: branch.adapter, contextProvider: () => raw,
      prepareSession: () => session.prepare(), now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store, hostAdapter: branch.adapter,
      automationSettings: () => ({ enabled: true, batchSize: 1 }), generateUtilityTask: h.noModel, generateAnalysisTask: h.noModel,
      now: () => new Date(NOW), logger: { warn() {} } });
    let completion;
    const lifecycle = createPluginLifecycle({ session, onPrepared: ({ result }) => completion = memory.start({ reconcileFoundation: result.branchPrepared === true }) });
    const prepared = await lifecycle.prepare({ refresh: false });
    await completion;
    assert.equal(prepared.branchPrepared, true, '只把这次分支完成事实传给后台准备');
    assert.equal(session.getState().branchPrepared, undefined, '长期session状态不保留一次性事实');
    assert.equal(copied.floors.length, variant.count - variant.gaps.length, '继承只取实际marker对应楼');
    assert.equal(copied.floorMemories.length, variant.count - variant.gaps.length);
    const target = await store.readReachable();
    assert.equal(foundation.getState().status, 'ready');
    assert.equal(memory.getState().memorySnapshotStatus, 'ready');
    assert.equal(target.floors.length, variant.count, '正常Foundation登记本聊天未记忆消息');
    assert.deepEqual(target.floorMemories.map(({ chatId, narrativeGeneration, ...record }) => record),
      h.source.floorMemories.map(({ chatId, narrativeGeneration, ...record }) => record));
    for (const index of variant.gaps) {
      assert.notEqual(target.floors[index].id, h.source.floors[index].id, '无标记楼不借来源身份');
      assert.equal(raw.chat[index * 2].extra?.qianqianjie_floor, undefined);
      assert.equal(raw.chat[index * 2].swipe_info[1].extra?.qianqianjie_floor, undefined);
      assert.equal(target.floorMemories.some(value => value.floorId === target.floors[index].id), false);
    }
    const targetBefore = chatRecords(h.backend.records, id), saves = branch.api.saves;
    assert.equal((await lifecycle.prepare({ refresh: false })).branchPrepared, undefined, '缓存ready结果不重复发分支事实');
    await completion;
    assert.equal(chatRecords(h.backend.records, id), targetBefore, '普通重新准备不开写');
    assert.equal(branch.api.saves, saves);
    session.invalidate();
    assert.equal((await lifecycle.prepare({ refresh: false })).branchPrepared, undefined, '已有独立文件重新打开不复用分支事实');
    await completion;
    assert.equal(initializations, 1);
    assert.equal(chatRecords(h.backend.records, id), targetBefore, '已有分支重新打开只读');
    assert.equal(branch.api.saves, saves);
    assert.equal((await branch.run()).inheritedFloors, variant.count - variant.gaps.length, '已有目标只核已继承marker记忆，未记忆新floor不阻断');
    const childRaw = context(`child-${raw.chatId}`, id, structuredClone(raw.chat));
    const childId = await deterministicUuid(['marker-198-child', id]);
    const child = gapBranch(h, childRaw, id, childId, hostKind);
    assert.equal((await child.run()).inheritedFloors, variant.count - variant.gaps.length);
    assert.equal((await child.run()).inheritedFloors, variant.count - variant.gaps.length);
    assert.equal(chatRecords(h.backend.records, SOURCE), sourceBefore);
    assert.equal(h.modelCalls, 0);
  }
});

test('198有效marker重复异源或乱序仍拒收，未标记消息缺失不挡合法对应', async () => {
  const h = await sourceWithUnmarkedGaps();
  const sourceBefore = chatRecords(h.backend.records, SOURCE);
  for (const kind of ['order', 'duplicate', 'foreign', 'missingUnrememberedHead']) {
    const raw = context(`marker-structure-${kind}`, SOURCE, structuredClone(h.raw.chat));
    if (kind === 'missingUnrememberedHead') raw.chat.splice(0, 2);
    if (kind === 'order') [raw.chat[2], raw.chat[4]] = [raw.chat[4], raw.chat[2]];
    if (kind === 'duplicate') raw.chat[4].extra.qianqianjie_floor = structuredClone(raw.chat[2].extra.qianqianjie_floor);
    if (kind === 'foreign') raw.chat[0].extra = { qianqianjie_floor: { schemaVersion: 1, chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', floorId: h.source.floors[0].id } };
    const id = await deterministicUuid(['marker-structure-198', kind]);
    const branch = gapBranch(h, raw, SOURCE, id);
    if (kind === 'missingUnrememberedHead') assert.equal((await branch.run()).inheritedFloors, 3);
    else {
      await assert.rejects(branch.run(), error => ['V3_BRANCH_NOT_PREFIX', 'V3_BRANCH_FLOOR_MATCH_INVALID'].includes(error.code));
      assert.equal(branch.api.saves, 0, kind);
      assert.equal(h.backend.records.has(`chat-${id}/v3-root`), false, kind);
    }
    assert.equal(chatRecords(h.backend.records, SOURCE), sourceBefore, kind);
  }
});

test('198最后marker后同文新尾不借源记忆，无标记消息在保存前后改文换swipe均沿宿主结果', async () => {
  const h = await sourceWithUnmarkedGaps({ gaps: [0, 3] });
  const sourceBefore = chatRecords(h.backend.records, SOURCE);
  for (const kind of ['sameTail', 'beforeSave', 'afterSave']) {
    const raw = context(`marker-native-${kind}`, SOURCE, structuredClone(h.raw.chat));
    const id = await deterministicUuid(['marker-native-198', kind]);
    let reads = 0;
    const branch = gapBranch(h, raw, SOURCE, id, 'SillyTavern', { beforeGet({ messages }) {
      if (++reads !== (kind === 'afterSave' ? 3 : 2) || kind === 'sameTail') return;
      messages[0].mes = '宿主改过的未记忆消息。'; messages[0].swipes.push(messages[0].mes); messages[0].swipe_id = 1;
    } });
    assert.equal((await branch.run()).inheritedFloors, 2);
    assert.equal((await branch.run()).inheritedFloors, 2);
    const target = await branch.read();
    assert.deepEqual(target.floors.map(value => value.id), h.source.floors.slice(1, 3).map(value => value.id));
    assert.equal(target.floorMemories.length, 2);
    assert.equal(raw.chat[6].extra?.qianqianjie_floor, undefined);
    assert.equal(chatRecords(h.backend.records, SOURCE), sourceBefore);
  }
  assert.equal(h.modelCalls, 0);
});

test('原生分支按同源楼标记继承三楼旧摘要，正文及选中回复变化不截断且无标记新AI不借用源楼', async () => {
  for (const hostKind of ['SillyTavern', 'Luker']) {
    const backend = backendHarness();
    const sourceContext = context(`marker-source-${hostKind}`, SOURCE,
      [assistant('首楼。'), user('一'), assistant('主说话。主回应。主离开。'), user('二'), assistant('末楼。'), user('三')]);
    const sourceAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => sourceContext } } });
    const store = createFoundationStore({ client: backend.client, contextProvider: () => identity(sourceContext.chatId, SOURCE) });
    const foundation = createFoundationRuntime({ store, hostAdapter: sourceAdapter, contextProvider: () => sourceContext,
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    let modelCalls = 0;
    const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store, hostAdapter: sourceAdapter,
      automationSettings: () => ({ enabled: false, batchSize: 1 }),
      generateUtilityTask: async () => { modelCalls++; return { jsonData: { summary: `旧摘要${modelCalls}` } }; },
      generateAnalysisTask: async options => { modelCalls++; return { jsonData: reviewedCsePacket(options) }; },
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await foundation.start()).status, 'ready');
    await memory.start();
    for (const floor of memory.getState().floors) await memory.extractFloor(floor.floorId, { analyzeState: false });
    const source = await store.readReachable(), before = chatRecords(backend.records, SOURCE), callsBefore = modelCalls;
    assert.equal(source.floorMemories.length, 3);
    for (const floor of source.floors) sourceContext.chat[floor.hostLocator.messageIndex].extra = {
      qianqianjie_floor: { schemaVersion: 1, chatId: SOURCE, floorId: floor.id },
    };
    for (const kind of ['Branch', 'Checkpoint', 'newAi', 'unregisteredAi']) {
      const copied = structuredClone(sourceContext.chat.slice(0, ['Branch', 'unregisteredAi'].includes(kind) ? 6 : 4));
      if (kind === 'Branch') copied[0].extra.qianqianjie_memory_excluded = true;
      copied[2].mes = copied[2].swipes[0] = '主君说话。主君回应。主君离开。';
      if (kind === 'newAi') copied.push(assistant('末楼。'), user('新AI即便正文与源第三楼相同也无源标记'));
      if (kind === 'unregisteredAi') copied.splice(4, 0, assistant('<note>未登记的宿主辅助回复。</note>'));
      const raw = context(`marker-${kind}-${hostKind}`, SOURCE, copied), api = targetChatApi(raw);
      // The live page can hold rendered text different from the actual saved target.
      raw.chat[2].mes = raw.chat[2].swipes[0] = '页面渲染后的另一回复。';
      const adapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => raw } } });
      const targetId = await deterministicUuid(['marker-branch', hostKind, kind]);
      const initialize = createChatBranchInitializer({ client: backend.client, hostAdapter: adapter, fetchImpl: api.fetch, now: () => new Date(NOW) });
      const run = () => initialize({ raw, host: { hostChatId: raw.chatId, characterAvatar: 'character.png', personaAvatar: 'persona.png' },
        sourceChatId: SOURCE, targetChatId: targetId });
      const expected = ['Branch', 'unregisteredAi'].includes(kind) ? 3 : 2;
      assert.equal((await run()).inheritedFloors, expected);
      const target = await createFoundationStore({ client: backend.client, contextProvider: () => identity(raw.chatId, targetId) }).readReachable();
      assert.deepEqual(target.floors.map(floor => floor.id), source.floors.slice(0, expected).map(floor => floor.id));
      assert.equal(target.checkpoint.inputFingerprints[0].memoryExcluded === true, kind === 'Branch', '目标QQJ不计入标记沿现有合同保留');
      assert.deepEqual(target.floorMemories.map(({ chatId, narrativeGeneration, ...record }) => record),
        source.floorMemories.slice(0, expected).map(({ chatId, narrativeGeneration, ...record }) => record));
      assert.equal(raw.chat[2].extra.qianqianjie_floor.chatId, targetId, '页面正文不同仍接回自有标记');
      const persisted = (await (await api.fetch('/api/chats/get')).json()).slice(1);
      assert.equal(persisted[2].mes, '主君说话。主君回应。主君离开。', '以实际文件为基底，不覆盖页面旧正文');
      if (kind === 'newAi') assert.equal(persisted[4].extra?.qianqianjie_floor, undefined);
      assert.equal((await run()).inheritedFloors, expected, '已有目标重开保留已有记忆');
    }
    assert.equal(modelCalls, callsBefore, '复制与重开没有模型请求');
    assert.equal(chatRecords(backend.records, SOURCE), before);
  }
});

test('普通分支合法楼ID沿宿主选中回复，原文或清洗变化均保留对应楼', async () => {
  for (const hostKind of ['SillyTavern', 'Luker']) {
    const backend = backendHarness();
    const sourceContext = context(`body-source-${hostKind}`, SOURCE, [assistant('共同正文。<note>补充说明。</note>'), user('继续'), assistant('源线回复。'), user('之后')]);
    const sourceIdentity = identity(sourceContext.chatId, SOURCE);
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
    const sourceAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => sourceContext } } });
    const sourceRuntime = createFoundationRuntime({ store: sourceStore, hostAdapter: sourceAdapter, contextProvider: () => sourceContext,
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await sourceRuntime.start();
    const source = await sourceStore.readReachable();
    const sourceBefore = chatRecords(backend.records, SOURCE);
    const targetContext = context(`body-target-${hostKind}`, SOURCE, structuredClone(sourceContext.chat));
    const targetId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, targetContext.chatId, 'character.png']);
    for (let index = 0; index < 2; index++) targetContext.chat[index * 2].extra = { qianqianjie_floor: { schemaVersion: 1, chatId: SOURCE, floorId: source.floors[index].id } };
    targetContext.chat[2].swipes.push('分支另一条回复。');
    targetContext.chat[2].swipe_id = 1;
    targetContext.chat[2].mes = '分支另一条回复。';
    const adapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => targetContext } } });
    const api = targetChatApi(targetContext);
    const initializer = createChatBranchInitializer({ client: backend.client, hostAdapter: adapter,
      now: () => new Date(NOW), fetchImpl: api.fetch });
    const initialize = () => initializer({ raw: targetContext, host: { hostChatId: targetContext.chatId,
      characterAvatar: 'character.png', personaAvatar: 'persona.png' }, sourceChatId: SOURCE, targetChatId: targetId,
      taskInputs: { chat: structuredClone(targetContext.chat), chatMetadata: structuredClone(targetContext.chatMetadata),
        target: captureTargetChatDescriptor(adapter.snapshot(), identity(targetContext.chatId, targetId)), sanitizerOptions: { keepTags: ['note'] } } });
    const changedCleaning = await scanAssistantCandidates(targetContext.chat, { chatId: SOURCE, sanitizerOptions: { keepTags: ['note'] } });
    assert.equal(changedCleaning[0].rawFingerprint, source.floors[0].content.rawFingerprint);
    assert.notEqual(changedCleaning[0].canonicalFingerprint, source.floors[0].content.canonicalFingerprint);
    const result = await initialize();
    assert.equal(result.inheritedFloors, 2, '合法源楼标记直接对应已有记忆');
    const target = await createFoundationStore({ client: backend.client, contextProvider: () => identity(targetContext.chatId, targetId) }).readReachable();
    assert.deepEqual(target.floors.map(floor => floor.id), source.floors.map(floor => floor.id));
    assert.equal(targetContext.chat[2].extra.qianqianjie_floor.chatId, targetId);
    assert.equal(target.floorMemories.length, 0, '源没有摘要，复制也不造摘要');
    assert.equal((await initialize()).inheritedFloors, 2);
    const beforeMismatch = chatRecords(backend.records, targetId);
    targetContext.chat[0].mes = targetContext.chat[0].swipes[0] = '已提交目标后来人工修改。';
    api.reloadFromContext();
    assert.equal((await initialize()).inheritedFloors, 2);
    assert.equal(chatRecords(backend.records, targetId), beforeMismatch, '重开不会因正文修改重写自有记忆');
    assert.equal(chatRecords(backend.records, SOURCE), sourceBefore);
  }
});

test('分支不能对应的楼保留生产匹配原因与具体消息楼', async () => {
  const backend = backendHarness();
  const sourceContext = context('diagnostic-source', SOURCE, [assistant('共同楼一。'), user('继续一'), assistant('共同楼二。'), user('继续二')]);
  const sourceIdentity = identity(sourceContext.chatId, SOURCE);
  const store = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
  const sourceAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
  await createFoundationRuntime({ store, hostAdapter: sourceAdapter, contextProvider: () => sourceContext,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } }).start();
  const source = await store.readReachable();
  anchorSourceFloors(sourceContext, source);
  const sourceBefore = chatRecords(backend.records, SOURCE);
  for (const kind of ['foreign', 'floorOrder']) {
    const raw = context(`diagnostic-${kind}`, SOURCE, structuredClone(sourceContext.chat));
    const targetId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, raw.chatId, 'character.png']);
    const marker = { schemaVersion: 1, chatId: kind === 'foreign' ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : SOURCE,
      floorId: source.floors[kind === 'floorOrder' ? 0 : 1].id };
    raw.chat[2].extra = { qianqianjie_floor: marker };
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${targetId}`, { revision: 1, data: {
      schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: targetId,
      owner: { hostChatId: raw.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' },
      state: 'preparing', sourceChatId: SOURCE, createdAt: NOW, updatedAt: NOW } });
    raw.chatMetadata.qianqianjie.chatId = targetId;
    const adapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => raw } } }), api = targetChatApi(raw);
    const initializeBranch = createChatBranchInitializer({ client: backend.client, hostAdapter: adapter, now: () => new Date(NOW), fetchImpl: api.fetch });
    const session = createChatSession({ contextProvider: () => raw,
      identityCoordinator: createChatIdentityCoordinator({ client: backend.client, initializeBranch, now: () => new Date(NOW) }) });
    await assert.rejects(session.prepare({ entryPoint: 'startup' }));
    assert.deepEqual(session.getState().preparationFailure.branchMatch, { reason: kind === 'foreign' ? 'markerRejected' : 'floorOrder',
      candidateIndex: 1, floorIndex: 1, assistantSeq: 2, messageIndex: 2, inheritedFloors: 1,
      sourceFloorCount: 2, candidateCount: 2, markerStatus: kind === 'foreign' ? 'foreign' : 'valid' });
    assert.equal(api.saves, 0); assert.equal(backend.records.has(`chat-${targetId}/v3-root`), false);
    assert.equal(chatRecords(backend.records, SOURCE), sourceBefore);
  }
});

test('一键搬家为B独立复制完整冻结图，保留A字节并让B正常foundation读取归档前缀', async () => {
  const backend = backendHarness();
  const aChat = [user('旧档的开场问题。'), assistant('裴晚生把蓝铜钥匙放进东馆的旧木盒。'), user('继续。'), assistant('A最新的普通回复。'), user('蓝铜钥匙现在放在哪里？')];
  const sourceIdentity = identity('A-file', SOURCE);
  const sourceContext = context(sourceIdentity.hostChatId, SOURCE, aChat);
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
  const sourceFoundation = createFoundationRuntime({ hostAdapter, store: sourceStore, contextProvider: () => sourceContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await sourceFoundation.start();
  const sourceMemory = createV3MemoryRuntime({ foundationRuntime: sourceFoundation, store: sourceStore, hostAdapter,
    automationSettings: () => ({ enabled: false, batchSize: 1 }),
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }),
    generateUtilityTask: async options => options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT
      ? { jsonData: { summary: '裴晚生把蓝铜钥匙放进东馆的旧木盒。' } }
      : { jsonData: reviewedCsePacket(options) },
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await sourceMemory.start();
  const sourceFloorIdForSummary = sourceMemory.getState().floors[0].floorId;
  await sourceMemory.extractFloor(sourceFloorIdForSummary, { analyzeState: false });
  await sourceMemory.analyzeNextState();
  const source = await sourceStore.readReachable({ mode: 'full' });
  assert.equal(source.status, 'ready');
  const sourceMemoryRecord = source.floorMemories.find(memory => memory.floorId === sourceFloorIdForSummary && memory.recordStatus === 'active');
  const sourceDeltaRecord = source.stateDeltas.find(delta => delta.floorId === sourceFloorIdForSummary && delta.recordStatus === 'active');
  assert.ok(sourceMemoryRecord?.summary.aiText, '搬家前通过正式Extractor保存至少一份旧摘要');
  assert.ok(sourceDeltaRecord, '搬家前通过正式CSE保存至少一条旧delta');
  const sourceBefore = chatRecords(backend.records, SOURCE);
  const bId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const targetIdentity = identity('B-file', bId);
  const aliasId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const bChat = [assistant('A最新的普通回复。'), user('蓝铜钥匙现在放在哪里？')];
  bChat[0].extra = { [MIGRATION_ALIAS_KEY]: aliasId };
  const sourceFloor = source.floors.at(-1);
  assert.equal(sourceFloor.assistantSeq, 2, JSON.stringify(source.floors.map(floor => [floor.id, floor.assistantSeq, floor.hostLocator])));
  const alias = { aliasId, floorId: sourceFloor.id, targetMessageIndex: 0,
    rawFingerprint: sourceFloor.content.rawFingerprint, canonicalFingerprint: sourceFloor.content.canonicalFingerprint };
  const targetStore = createFoundationStore({ client: backend.client, contextProvider: () => targetIdentity });
  const migrated = await initializeMigrationGraph({ store: targetStore, sourceIdentity, targetIdentity, sourceReachable: source,
    carriedAliases: [alias], targetChat: bChat, now: () => new Date(NOW), newUuid: uuidFactory() });
  assert.equal(migrated.status, 'ready');
  assert.equal(migrated.reachable.root.chatId, bId);
  assert.equal(migrated.reachable.migrationDescriptor.frozenFloorIds.length, source.floors.length);
  assert.deepEqual(migrated.reachable.floors.map(floor => floor.id), source.floors.map(floor => floor.id));
  assert.notEqual(migrated.reachable.root.narrativeGeneration, source.root.narrativeGeneration);
  assert.equal(chatRecords(backend.records, SOURCE), sourceBefore, 'A 的正式图未被搬家改写');

  // A frozen floor with no summary must still resist orphan-marker recovery:
  // this uses an actual migration descriptor and B foundation read path.
  const frozenTargetId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const frozenTargetIdentity = identity('B-frozen-file', frozenTargetId);
  const frozenChat = structuredClone(aChat);
  const frozenAliases = await Promise.all(source.floors.map(async floor => {
    const aliasId = await deterministicUuid(['frozen-orphan-alias', frozenTargetId, floor.id]);
    const message = frozenChat[floor.hostLocator.messageIndex];
    message.extra = { ...(message.extra ?? {}), [MIGRATION_ALIAS_KEY]: aliasId };
    delete message.extra.qianqianjie_floor;
    return { aliasId, floorId: floor.id, targetMessageIndex: floor.hostLocator.messageIndex,
      rawFingerprint: floor.content.rawFingerprint, canonicalFingerprint: floor.content.canonicalFingerprint };
  }));
  const frozenTargetStore = createFoundationStore({ client: backend.client, contextProvider: () => frozenTargetIdentity });
  const frozenMigration = await initializeMigrationGraph({ store: frozenTargetStore, sourceIdentity, targetIdentity: frozenTargetIdentity,
    sourceReachable: source, carriedAliases: frozenAliases, targetChat: frozenChat, now: () => new Date(NOW), newUuid: uuidFactory() });
  const frozenContext = context(frozenTargetIdentity.hostChatId, frozenTargetId, frozenChat);
  const frozenHost = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => frozenContext } } });
  const frozenRuntime = createFoundationRuntime({ hostAdapter: frozenHost, store: frozenTargetStore, contextProvider: () => frozenContext,
    hasTimeFloorReference: async () => false, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  assert.equal(frozenMigration.status, 'ready');
  assert.ok(frozenMigration.reachable.migrationDescriptor.frozenFloorIds.includes(source.floors.at(-1).id));
  assert.ok(!source.floorMemories.some(memory => memory.floorId === source.floors.at(-1).id && memory.recordStatus === 'active'),
    '被测归档末楼没有摘要，保持为冻结历史');
  assert.equal((await frozenRuntime.start()).status, 'ready');
  const frozenTargetMessage = frozenContext.chat[source.floors.at(-1).hostLocator.messageIndex];
  const frozenOrphanId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  frozenTargetMessage.extra.qianqianjie_floor = { schemaVersion: 1, chatId: frozenTargetId, floorId: frozenOrphanId };
  const frozenPutsBefore = backend.calls.filter(([method, collection]) => method === 'put' && collection === `chat-${frozenTargetId}`).length;
  const frozenReview = await frozenRuntime.refreshStatus();
  assert.equal(frozenReview.status, 'ready', '匹配归档alias仍作为冻结历史，不把其host marker当作B live楼重登');
  assert.ok(frozenRuntime.getReachable().migrationDescriptor.frozenFloorIds.includes(source.floors.at(-1).id));
  assert.equal(frozenTargetMessage.extra.qianqianjie_floor.floorId, frozenOrphanId);
  assert.equal(backend.calls.filter(([method, collection]) => method === 'put' && collection === `chat-${frozenTargetId}`).length, frozenPutsBefore,
    '归档alias被识别后marker与root均未改动');

  // A separate actual B graph without a carried alias exercises archive recall
  // without treating the copied latest reply as a current source-body witness.
  const recallTargetId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const recallTargetIdentity = identity('B-recall-file', recallTargetId);
  const recallTargetChat = [assistant('A最新的普通回复。'), user('蓝铜钥匙现在放在哪里？')];
  const recallTargetStore = createFoundationStore({ client: backend.client, contextProvider: () => recallTargetIdentity });
  const recallMigration = await initializeMigrationGraph({ store: recallTargetStore, sourceIdentity, targetIdentity: recallTargetIdentity,
    sourceReachable: source, targetChat: recallTargetChat, now: () => new Date(NOW), newUuid: uuidFactory() });
  assert.equal(recallMigration.status, 'ready');
  assert.ok(recallMigration.reachable.floorMemories.some(memory => memory.floorId === sourceMemoryRecord.floorId && memory.recordStatus === 'active'),
    '第二个真实初始化的B图保留源摘要记录');
  let recallContext = context(recallTargetIdentity.hostChatId, recallTargetId, recallTargetChat);
  const recallHost = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => recallContext } } });
  const recallFoundation = createFoundationRuntime({ hostAdapter: recallHost, store: recallTargetStore, contextProvider: () => recallContext,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  assert.equal((await recallFoundation.start()).status, 'ready');
  assert.equal(recallFoundation.getReachable().migrationDescriptor.id, recallMigration.descriptor.id);
  const promptCalls = [];
  recallContext.setExtensionPrompt = (slot, text) => promptCalls.push([slot, text]);
  const recall = createV3RecallRuntime({ store: recallTargetStore, hostAdapter: recallHost, now: () => new Date(NOW), pluginVersion: '0.7.2', logger: { warn() {} } });
  const recallResult = await recall.intercept(recallContext.chat, 12000, null, 'normal');
  assert.equal(recallResult.lastRecall.status, 'ready', JSON.stringify(recallResult.lastRecall));
  assert.ok(recallResult.lastRecall.selectedFloors.some(floor => floor.floorId === sourceMemoryRecord.floorId), '正式selector选中B图内的冻结旧summary');
  assert.match(recallResult.lastRecall.injectionText, /蓝铜钥匙.*东馆.*旧木盒/u);
  assert.equal(promptCalls.filter(([slot]) => slot === RECALL_PROMPT_SLOT).at(-1)?.[1], recallResult.lastRecall.injectionText,
    '正式recall interceptor把冻结来源材料写入宿主prompt slot');
  const recallUser = recallContext.chat.at(-1);
  const verifiedReceipt = await projectHistoricalRecallReceipt(recallUser, { chatId: recallTargetId, userMessageIndex: 1 });
  assert.equal(recallUser.extra[RECALL_RECEIPT_KEY].completionStatus, 'ready');
  assert.equal(verifiedReceipt?.selectedFloors.some(floor => floor.floorId === sourceMemoryRecord.floorId), true,
    '正式回执通过签名/归属核验并可只读恢复');

  let activeContext = context(targetIdentity.hostChatId, bId, bChat);
  const targetHost = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => activeContext } } });
  const targetFoundation = createFoundationRuntime({ hostAdapter: targetHost, store: targetStore, contextProvider: () => activeContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  const loaded = await targetFoundation.start();
  assert.equal(loaded.status, 'ready');
  assert.equal(targetFoundation.getReachable().migrationDescriptor.id, migrated.descriptor.id);
  assert.equal(targetFoundation.getReachable().floors.length, source.floors.length, 'alias携带AI仍只对应冻结source floor');
  let rebuilding = false, rebuildCalls = 0, rebuildCseCalls = 0;
  const targetMemory = createV3MemoryRuntime({ foundationRuntime: targetFoundation, store: targetStore, hostAdapter: targetHost,
    automationSettings: () => ({ enabled: false, batchSize: 1 }),
    generateAnalysisTask: async options => { if (rebuilding) rebuildCseCalls += 1; return { jsonData: reviewedCsePacket(options) }; },
    generateUtilityTask: async options => {
      if (rebuilding) rebuildCalls += 1;
      return options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT
        ? { jsonData: { summary: rebuilding ? 'B活动摘要-重构后' : 'B活动摘要-第一次' } }
        : { jsonData: reviewedCsePacket(options) };
    }, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await targetMemory.start();
  const aliasUiState = targetMemory.getState();
  assert.ok(aliasUiState.migrationAliases.some(alias => alias.aliasId === aliasId && alias.floorId === sourceFloor.id && alias.targetMessageIndex === 0),
    '楼内投影复用正式migration descriptor中的alias来源，不重新读档或计算正文hash');
  assert.equal(aliasUiState.floors.find(floor => floor.floorId === sourceFloor.id)?.frozen, true);
  const aliasPromptCalls = [];
  activeContext.setExtensionPrompt = (slot, text) => aliasPromptCalls.push([slot, text]);
  const aliasRecall = createV3RecallRuntime({ store: targetStore, hostAdapter: targetHost, now: () => new Date(NOW), pluginVersion: '0.7.2', logger: { warn() {} } });
  const aliasRecallResult = await aliasRecall.intercept(activeContext.chat, 12000, null, 'normal');
  assert.equal(aliasRecallResult.lastRecall.status, 'ready', JSON.stringify(aliasRecallResult.lastRecall));
  assert.ok(aliasRecallResult.lastRecall.selectedFloors.some(floor => floor.floorId === sourceMemoryRecord.floorId), '带alias的真实B图召回冻结旧summary');
  assert.equal(aliasPromptCalls.filter(([slot]) => slot === RECALL_PROMPT_SLOT).at(-1)?.[1], aliasRecallResult.lastRecall.injectionText);
  const aliasReceipt = await projectHistoricalRecallReceipt(activeContext.chat.at(-1), { chatId: bId, userMessageIndex: 1 });
  assert.equal(aliasReceipt?.selectedFloors.some(floor => floor.floorId === sourceMemoryRecord.floorId), true,
    '带alias的正式召回receipt已保存并通过归属核验');
  activeContext.chat[0].mes = 'B把携带的回复编辑成了新内容。';
  activeContext.chat[0].swipes = [activeContext.chat[0].mes];
  const afterAliasEdit = await targetFoundation.refreshStatus();
  assert.equal(afterAliasEdit.status, 'ready');
  assert.ok(!targetFoundation.getReachable().migrationDescriptor.frozenFloorIds.includes(targetFoundation.getReachable().floors.at(-1).id),
    '编辑携带正文后按B真实新楼处理');
  const recallAfterAliasEdit = await aliasRecall.intercept(activeContext.chat, 12000, null, 'normal');
  assert.equal(recallAfterAliasEdit.lastRecall.status, 'ready', JSON.stringify(recallAfterAliasEdit.lastRecall));
  assert.ok(recallAfterAliasEdit.lastRecall.selectedFloors.some(floor => floor.floorId === sourceMemoryRecord.floorId),
    'B携带正文编辑后仍可召回不可变旧摘要');
  activeContext.chat.push(assistant('B继续后的新楼'), user('B下一位用户'));
  const continued = await targetFoundation.refreshStatus();
  assert.equal(continued.status, 'ready');
  const afterNewFloor = targetFoundation.getReachable();
  assert.equal(afterNewFloor.floors.length, source.floors.length + 2);
  assert.equal(afterNewFloor.floors.at(-1).assistantSeq, source.floors.length + 2);
  assert.equal(afterNewFloor.floors.at(-1).hostLocator.messageIndex, 2, '活动楼使用B真实宿主楼号');
  assert.deepEqual(afterNewFloor.floors[0], migrated.reachable.floors[0], '新增B楼没有重绑或改写冻结旧楼');

  await targetMemory.startHistoricalRebuild();
  await waitFor(() => ['caughtUp', 'waitingRealtime'].includes(targetMemory.getState().rebuildStatus) && !targetMemory.getState().activeAutoMemory, 'B活动楼首次分析未追平');
  const firstComplete = await targetStore.readReachable({ mode: 'runtime' });
  const firstLive = firstComplete.floors.at(-1), firstLiveMemory = firstComplete.floorMemories.find(memory => memory.floorId === firstLive.id && memory.recordStatus === 'active');
  const firstLiveDelta = firstComplete.stateDeltas.find(delta => delta.floorId === firstLive.id && delta.recordStatus === 'active');
  assert.equal(firstLiveMemory?.summary.aiText, 'B活动摘要-第一次');
  assert.ok(firstLiveDelta, 'B活动楼先具有已完成的CSE记录');
  const frozenIds = new Set(firstComplete.migrationDescriptor.frozenFloorIds);
  const liveFloorCountBeforeRebuild = firstComplete.floors.filter(floor => !frozenIds.has(floor.id)).length;
  const frozenMemoriesBefore = firstComplete.floorMemories.filter(memory => frozenIds.has(memory.floorId));
  const frozenDeltasBefore = firstComplete.stateDeltas.filter(delta => frozenIds.has(delta.floorId));
  assert.ok(frozenMemoriesBefore.length > 0, '重构前的冻结旧summary数组非空');
  assert.ok(frozenDeltasBefore.length > 0, '重构前的冻结旧CSE数组非空');
  const firstMemoryId = firstLiveMemory.id, firstDeltaId = firstLiveDelta.id;
  // The public runtime method is the same reset used by the production rebuild task.
  rebuilding = true;
  await targetMemory.resetLiveMigrationMemoriesForRebuild();
  await targetMemory.startHistoricalRebuild();
  await waitFor(() => ['caughtUp', 'waitingRealtime'].includes(targetMemory.getState().rebuildStatus) && !targetMemory.getState().activeAutoMemory, '迁移B活动楼完整重构未追平');
  const rebuilt = await targetStore.readReachable({ mode: 'runtime' });
  const rebuiltLiveMemory = rebuilt.floorMemories.find(memory => memory.floorId === firstLive.id && memory.recordStatus === 'active');
  const rebuiltLiveDelta = rebuilt.stateDeltas.find(delta => delta.floorId === firstLive.id && delta.recordStatus === 'active');
  assert.equal(rebuildCalls, liveFloorCountBeforeRebuild, '每个B真实活动楼恰好重提取一次；冻结楼不进入Extractor');
  assert.equal(rebuildCseCalls, liveFloorCountBeforeRebuild, '每个B真实活动楼恰好重新分析一次CSE；冻结楼不进入CSE');
  assert.equal(rebuiltLiveMemory?.summary.aiText, 'B活动摘要-重构后');
  assert.notEqual(rebuiltLiveMemory.id, firstMemoryId);
  assert.ok(rebuiltLiveDelta);
  assert.notEqual(rebuiltLiveDelta.id, firstDeltaId);
  assert.equal(rebuilt.migrationDescriptor.id, migrated.descriptor.id);
  assert.deepEqual(rebuilt.floorMemories.filter(memory => frozenIds.has(memory.floorId)), frozenMemoriesBefore, '冻结历史FloorMemory记录及引用不变');
  assert.deepEqual(rebuilt.stateDeltas.filter(delta => frozenIds.has(delta.floorId)), frozenDeltasBefore, '冻结历史CSE记录及引用不变');
});

test('慢速：1000楼正式foundation图搬家保留完整冻结前缀并按B身份独立读取', async () => {
  const backend = backendHarness();
  const chat = [];
  for (let index = 0; index < 1000; index += 1) {
    chat.push(assistant(`来源第${index + 1}楼正文，记录一条独特的旧经历 ${index + 1}。`), user(`继续第${index + 1}楼`));
  }
  const sourceIdentity = identity('A-1000-file', SOURCE), sourceContext = context(sourceIdentity.hostChatId, SOURCE, chat);
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
  const sourceFoundation = createFoundationRuntime({ hostAdapter, store: sourceStore, contextProvider: () => sourceContext,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  const started = await sourceFoundation.start();
  assert.equal(started.status, 'ready');
  const source = await sourceStore.readReachable({ mode: 'full' });
  assert.equal(source.floors.length, 1000);
  const bId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', targetIdentity = identity('B-1000-file', bId);
  const targetStore = createFoundationStore({ client: backend.client, contextProvider: () => targetIdentity });
  const carried = [assistant('最近一次已完成回复'), user('之后继续')];
  const migrated = await initializeMigrationGraph({ store: targetStore, sourceIdentity, targetIdentity, sourceReachable: source,
    targetChat: carried, now: () => new Date(NOW), newUuid: uuidFactory() });
  assert.equal(migrated.reachable.floors.length, 1000);
  assert.equal(migrated.descriptor.frozenFloorIds.length, 1000);
  assert.equal(migrated.reachable.floors[999].assistantSeq, 1000);
  assert.equal(migrated.reachable.floors[999].chatId, bId);
  assert.equal(migrated.reachable.floors[999].hostLocator.messageIndex, 1998, '存档旧locator不伪装成B的两条消息楼号');
  assert.equal(migrated.reachable.root.chatId, bId);
  assert.equal((await targetStore.readReachable({ mode: 'runtime' })).floors.length, 1000);
});

test('输入快照后固定文件正文变化仍跟随对应楼并保留实际文件正文', async () => {
  const backend = backendHarness();
  const sourceChat = [assistant('源楼 A'), user('继续 A'), assistant('源楼 B'), user('继续 B')];
  const sourceContext = context('source-conflict', SOURCE, sourceChat);
  const sourceIdentity = identity(sourceContext.chatId, SOURCE);
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
  const sourceRuntime = createFoundationRuntime({ hostAdapter, store: sourceStore, contextProvider: () => sourceContext,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await sourceRuntime.start();
  const source = await sourceStore.readReachable();
  anchorSourceFloors(sourceContext, source);
  const targetHostChatId = 'target-conflict';
  const targetChatId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, targetHostChatId, 'character.png']);
  const targetContext = context(targetHostChatId, targetChatId, structuredClone(sourceChat));
  const owner = { hostChatId: targetHostChatId, characterLocator: 'character.png', personaLocator: 'persona.png' };
  backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${targetChatId}`, {
    revision: 1,
    data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: targetChatId, owner,
      state: 'preparing', sourceChatId: SOURCE, createdAt: NOW, updatedAt: NOW },
  });
  let edited = false;
  const targetApi = targetChatApi(targetContext, { beforeGet({ messages }) {
    if (edited) return;
    edited = true;
    messages[0].mes = messages[0].swipes[0] = '输入捕获后的人工作文';
  } });
  const targetAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => targetContext } } });
  const initializer = createChatBranchInitializer({ client: backend.client, hostAdapter: targetAdapter, now: () => new Date(NOW), fetchImpl: targetApi.fetch });
  const coordinator = createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: initializer });
  const session = createChatSession({ contextProvider: () => targetContext, identityCoordinator: coordinator,
    captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
      target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId }, {
        hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
      }), sanitizerOptions: {} }) });
  assert.equal((await session.prepare()).status, 'ready');
  assert.equal(targetApi.saves, 1);
  assert.equal(backend.records.has(`chat-${targetChatId}/v3-root`), true);
  assert.equal((await (await targetApi.fetch('/api/chats/get')).json())[1].mes, '输入捕获后的人工作文');
  assert.equal((await createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity }).readReachable()).floors.length, source.floors.length);
});

test('native/Luker分支跟随宿主回复与消息状态，保留其它字段且拒绝QQJ归属变化', async () => {
  async function makeBranch(hostKind, { mutation = null, saveOnlyHeader = false, anchorReplay = null } = {}) {
    const backend = backendHarness();
    const sourceChat = [user('开场'), { ...assistant('稳定来源楼'), swipes: ['稳定来源楼', '另一回复'] }, user('继续')];
    const sourceContext = context(`metadata-source-${hostKind}`, SOURCE, sourceChat);
    const sourceAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => sourceContext } } });
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(sourceContext.chatId, SOURCE) });
    const sourceRuntime = createFoundationRuntime({ hostAdapter: sourceAdapter, store: sourceStore,
      contextProvider: () => sourceContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await sourceRuntime.start()).status, 'ready');
    const sourceFloor = (await sourceStore.readReachable()).floors[0];
    sourceContext.chat[1].extra = { qianqianjie_floor: { schemaVersion: 1, chatId: SOURCE, floorId: sourceFloor.id } };
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${SOURCE}`, { revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: SOURCE,
        owner: { hostChatId: sourceContext.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' },
        state: 'ready', sourceChatId: null, createdAt: NOW, updatedAt: NOW } });

    const targetHostChatId = `metadata-target-${hostKind}-${mutation ?? 'preserve'}`;
    const targetChatId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, targetHostChatId, 'character.png']);
    const targetContext = context(targetHostChatId, SOURCE, structuredClone(sourceContext.chat));
    targetContext.chatMetadata.displayPlugin = { panel: { open: true, revision: 'captured' } };
    targetContext.chat[1].extra = { ...(targetContext.chat[1].extra ?? {}),
      gouhua_snapshot: { ts: 'captured', anchor: { month: 1, day: 2 } }, companionPlugin: { badge: 'captured' },
      qqj_v3_recall_receipt: { chatId: SOURCE, floorId: '22222222-2222-4222-8222-222222222222' },
      qianqianjieAutoHide: { schemaVersion: 1, chatId: SOURCE } };
    if (anchorReplay) delete targetContext.chat[1].extra.qianqianjie_floor;
    targetContext.chat[1].swipe_info = [
      { extra: { gouhua_snapshot: { ts: 'captured-active' }, companionPlugin: { label: 'active' },
        qqj_v3_recall_receipt: { chatId: SOURCE, floorId: '22222222-2222-4222-8222-222222222222' },
        qianqianjieAutoHide: { schemaVersion: 1, chatId: SOURCE } } },
      { extra: { gouhua_snapshot: { ts: 'captured-inactive' }, companionPlugin: { label: 'inactive' },
        qianqianjieAutoHide: { schemaVersion: 1, chatId: SOURCE } } },
    ];
    let preflightMutationApplied = false;
    let latestMetadataApplied = false;
    const targetApi = targetChatApi(targetContext, { saveOnlyHeader, beforeGet({ header, messages }) {
      if (preflightMutationApplied) return;
      preflightMutationApplied = true;
      if (mutation === 'selectedReply') {
        messages[1].swipe_id = 1;
        messages[1].mes = messages[1].swipes[1];
      } else if (mutation === 'role') {
        messages[1].is_user = true;
      } else if (mutation === 'narrator') {
        messages[1].extra.type = 'narrator';
      } else if (mutation === 'ownership') {
        messages[1].extra.qianqianjie_floor = { schemaVersion: 1, chatId: SOURCE,
          floorId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' };
      } else if (mutation === 'identity') {
        header.chat_metadata.qianqianjie.chatId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      } else if (anchorReplay) {
        messages[1].extra.qianqianjie_floor = { schemaVersion: 1, chatId: targetChatId,
          floorId: anchorReplay === 'expected' ? sourceFloor.id : 'ffffffff-ffff-4fff-8fff-ffffffffffff' };
      } else {
        header.chat_metadata.displayPlugin.panel.revision = 'first-read';
        messages[1].extra.gouhua_snapshot = { ts: 'first-read', anchor: { month: 2, day: 3 } };
        messages[1].swipe_info[0].extra.gouhua_snapshot = { ts: 'first-read-active' };
        messages[1].swipe_info[1].extra.gouhua_snapshot = { ts: 'first-read-inactive' };
      }
    } });
    const client = {
      async get(collection, key) {
        const result = await backend.client.get(collection, key);
        if (!latestMetadataApplied && !anchorReplay && collection === `chat-${SOURCE}` && key === 'v3-root') {
          latestMetadataApplied = true;
          targetContext.chatMetadata.displayPlugin.panel.revision = 'latest';
          targetContext.chat[1].extra.gouhua_snapshot = { ts: 'latest', anchor: { month: 12, day: 31 } };
          targetContext.chat[1].extra.companionPlugin = { badge: 'latest' };
          targetContext.chat[1].swipe_info[0].extra.gouhua_snapshot = { ts: 'latest-active' };
          targetContext.chat[1].swipe_info[0].extra.companionPlugin = { label: 'latest-active' };
          targetContext.chat[1].swipe_info[1].extra.gouhua_snapshot = { ts: 'latest-inactive' };
          targetContext.chat[1].swipe_info[1].extra.companionPlugin = { label: 'latest-inactive' };
          targetApi.reloadFromContext();
        }
        return result;
      },
      put: (...args) => backend.client.put(...args),
    };
    const hostAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => targetContext } } });
    const initializer = createChatBranchInitializer({ client, hostAdapter, now: () => new Date(NOW), fetchImpl: targetApi.fetch });
    const coordinator = createChatIdentityCoordinator({ client, listHostChats: async () => [sourceContext.chatId, targetHostChatId],
      now: () => new Date(NOW), initializeBranch: initializer });
    const session = createChatSession({ contextProvider: () => targetContext, identityCoordinator: coordinator,
      captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }), sanitizerOptions: {} }) });
    return { backend, targetContext, targetApi, targetChatId, sourceFloorId: sourceFloor.id, session };
  }

  for (const hostKind of ['SillyTavern', 'Luker']) {
    const result = await makeBranch(hostKind);
    const prepared = await result.session.prepare();
    assert.equal(prepared.status, 'ready');
    assert.equal(result.targetApi.saves, 1);
    assert.equal(result.targetApi.persistedHeader.chat_metadata.displayPlugin.panel.revision, 'latest');
    assert.equal(result.targetApi.persistedHeader.chat_metadata.qianqianjie.chatId, result.targetChatId);
    const payload = await (await result.targetApi.fetch('/api/chats/get')).json();
    assert.deepEqual(payload[2].extra.gouhua_snapshot, { ts: 'latest', anchor: { month: 12, day: 31 } });
    assert.deepEqual(payload[2].extra.companionPlugin, { badge: 'latest' });
    assert.deepEqual(payload[2].swipe_info[0].extra.gouhua_snapshot, { ts: 'latest-active' });
    assert.deepEqual(payload[2].swipe_info[1].extra.gouhua_snapshot, { ts: 'latest-inactive' });
    assert.deepEqual(payload[2].swipe_info[1].extra.companionPlugin, { label: 'latest-inactive' });
    assert.equal(payload[2].extra.qianqianjie_floor.chatId, result.targetChatId);
    assert.deepEqual(result.targetContext.chat[1].extra.gouhua_snapshot, { ts: 'latest', anchor: { month: 12, day: 31 } });
    assert.deepEqual(result.targetContext.chat[1].extra.companionPlugin, { badge: 'latest' });
    assert.deepEqual(result.targetContext.chat[1].swipe_info[1].extra.gouhua_snapshot, { ts: 'latest-inactive' });
    assert.equal(result.targetContext.chatMetadata.displayPlugin.panel.revision, 'latest');
    assert.equal(payload[2].extra.qqj_v3_recall_receipt, undefined);
    assert.deepEqual(payload[2].extra.qianqianjieAutoHide, { schemaVersion: 1, chatId: result.targetChatId });
    assert.equal(payload[2].swipe_info[0].extra.qqj_v3_recall_receipt, undefined);
    assert.deepEqual(payload[2].swipe_info[0].extra.qianqianjieAutoHide, { schemaVersion: 1, chatId: result.targetChatId });
    assert.deepEqual(payload[2].swipe_info[1].extra.qianqianjieAutoHide, { schemaVersion: 1, chatId: result.targetChatId });

    for (const mutation of ['selectedReply', 'role', 'narrator']) {
      const changed = await makeBranch(hostKind, { mutation });
      assert.equal((await changed.session.prepare()).status, 'ready');
      assert.equal(changed.targetApi.saves, 1);
    }
    for (const mutation of ['ownership', 'identity']) {
      const changed = await makeBranch(hostKind, { mutation });
      await assert.rejects(changed.session.prepare(), error => ['V3_BRANCH_TARGET_CHANGED', 'V3_MESSAGE_ANCHOR_READ_SCOPE_MISMATCH'].includes(error?.code));
      assert.equal(changed.targetApi.saves, 0, `${hostKind} ${mutation} conflict must be detected before save`);
      assert.equal(changed.backend.records.has(`chat-${changed.targetChatId}/v3-root`), false,
        `${hostKind} ${mutation} conflict must not commit inherited target root`);
    }
  }
  const incompleteSave = await makeBranch('SillyTavern', { saveOnlyHeader: true });
  await assert.rejects(incompleteSave.session.prepare(), error => error?.code === 'V3_BRANCH_MESSAGE_VERIFY_FAILED');
  assert.equal(incompleteSave.targetApi.saves, 1, '保存只写入header时必须读回拒绝成功');
  const legalAnchorReplay = await makeBranch('SillyTavern', { anchorReplay: 'expected' });
  assert.equal((await legalAnchorReplay.session.prepare()).status, 'ready', '已捕获目标缺少锚时允许已验证图中相同floor的目标锚重入');
  const wrongAnchorReplay = await makeBranch('Luker', { anchorReplay: 'wrong' });
  await assert.rejects(wrongAnchorReplay.session.prepare(), error => error?.code === 'V3_BRANCH_TARGET_CHANGED');
  assert.equal(wrongAnchorReplay.backend.records.has(`chat-${wrongAnchorReplay.targetChatId}/v3-root`), false,
    '目标新增的不同floor锚必须在继承写入前冲突');
});

test('普通分支 prepare经native/Luker正式入口保存后继承前缀向量并可查询', async () => {
  const { readVectorSource } = await import('../src/v3/vector-source-reader.js');
  for (const hostKind of ['SillyTavern', 'Luker']) for (const rebuilt of [false, true]) {
    const backend = backendHarness();
    const sourceChat = [user('开场'), assistant('前缀楼记录苹果饼的配方。'), user('继续前缀'), assistant('未来楼记录烘焙后的结果。'), user('未来楼之后')];
    const sourceContext = context(`vector-source-${hostKind}`, SOURCE, sourceChat);
    const sourceIdentity = identity(sourceContext.chatId, SOURCE);
    const sourceAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => sourceContext } } });
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
    const sourceFoundation = createFoundationRuntime({ hostAdapter: sourceAdapter, store: sourceStore, contextProvider: () => sourceContext,
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await sourceFoundation.start()).status, 'ready');
    const sourceMemory = createV3MemoryRuntime({ foundationRuntime: sourceFoundation, store: sourceStore, hostAdapter: sourceAdapter,
      automationSettings: () => ({ enabled: false, batchSize: 1 }),
      generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }),
      generateUtilityTask: async options => options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT
        ? { jsonData: { summary: '前缀楼记载苹果饼配方。' } } : { jsonData: reviewedCsePacket(options) },
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await sourceMemory.start();
    const sourceMemoryFloors = sourceMemory.getState().floors;
    for (const floor of sourceMemoryFloors) assert.ok(['running', 'complete'].includes(
      (await sourceMemory.extractFloor(floor.floorId, { analyzeState: false })).status));
    const sourceReachable = await sourceStore.readReachable({ mode: 'full' });
    anchorSourceFloors(sourceContext, sourceReachable);
    assert.equal(sourceReachable.floors.length, 2);
    const selected = selectRecallMemories(sourceReachable);
    const projection = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
    const sourceVectorSource = { status: 'ready', chatId: SOURCE, narrativeGeneration: sourceReachable.root.narrativeGeneration,
      rawSources: projection.rawSources };
    assert.equal(sourceVectorSource.rawSources.length, 2, '前后楼均有正式摘要/原文资格，分支只应选前缀');
    let embedCalls = 0;
    const api = { embed: async (_config, texts) => { embedCalls++; return texts.map(() => [1, 0]); } };
    const vectorConfig = { url: 'https://vector.invalid/v1', model: 'neutral-test-embedding', key: 'test-only', dimensions: null };
    const vectorIndex = createVectorIndex({ client: backend.client, api, configProvider: () => vectorConfig,
      identityProvider: () => sourceIdentity, sourceProvider: async ({ currentBody }) => currentBody
        ? readVectorSource({ store: sourceStore, targetIdentity: sourceIdentity, currentBody, getHostSnapshot: () => sourceAdapter.snapshot() }) : sourceVectorSource });
    if (rebuilt) sourceChat[1].mes = sourceChat[1].swipes[0] = '前缀楼改为苹果饼的新配方。';
    assert.equal((await (rebuilt ? vectorIndex.rebuild() : vectorIndex.build())).status, 'ready');
    assert.equal(embedCalls, 1);
    const sourceBefore = chatRecords(backend.records, SOURCE);

    const targetHostChatId = `vector-target-${hostKind}`;
    const targetChatId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, targetHostChatId, 'character.png']);
    const targetChat = structuredClone(sourceChat);
    delete targetChat[3].extra.qianqianjie_floor;
    targetChat[3].swipes.push('分支独有烘焙结果。');
    targetChat[3].swipe_id = 1; targetChat[3].mes = targetChat[3].swipes[1];
    const targetContext = context(targetHostChatId, targetChatId, targetChat);
    const targetOwner = { hostChatId: targetHostChatId, characterLocator: 'character.png', personaLocator: 'persona.png' };
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${targetChatId}`, { revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: targetChatId, owner: targetOwner,
        state: 'preparing', sourceChatId: SOURCE, createdAt: NOW, updatedAt: NOW } });
    let activeContext = targetContext;
    const hostAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => activeContext } } });
    const targetApi = targetChatApi(targetContext);
    const initializer = createChatBranchInitializer({ client: backend.client, hostAdapter, vectorRuntimeProvider: () => vectorIndex,
      now: () => new Date(NOW), fetchImpl: targetApi.fetch });
    const coordinator = createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: initializer });
    const session = createChatSession({ contextProvider: () => activeContext, identityCoordinator: coordinator,
      captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }), sanitizerOptions: {} }) });
    const prepared = await session.prepare();
    assert.equal(prepared.status, 'ready');
    const targetStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(targetHostChatId, targetChatId) });
    const targetReachable = await targetStore.readReachable({ mode: 'full' });
    assert.equal(targetReachable.status, 'ready');
    assert.equal(targetReachable.floors.length, 1);
    assert.equal(targetApi.saves, 1, 'branch metadata通过实际目标保存合同持久化');
    assert.equal(embedCalls, 1, '分支复制没有重新embedding');
    const manifest = backend.records.get(`chat-${targetChatId}/${VECTOR_INDEX_ID}`)?.data;
    assert.equal(Boolean(manifest?.rebuildId), rebuilt);
    assert.equal(manifest?.chatId, targetChatId);
    assert.equal(manifest?.narrativeGeneration, targetReachable.root.narrativeGeneration);
    const targetSelected = selectRecallMemories(targetReachable);
    const targetProjection = await projectVectorSources(targetSelected.activeMemories, targetSelected.floors, { includeSummaries: false });
    const targetVectorSource = rebuilt ? await readVectorSource({ store: targetStore, targetIdentity: identity(targetHostChatId, targetChatId),
      currentBody: true, getHostSnapshot: () => hostAdapter.snapshot() }) : { status: 'ready', chatId: targetChatId, narrativeGeneration: targetReachable.root.narrativeGeneration,
      rawSources: targetProjection.rawSources };
    if (rebuilt) assert.match(targetVectorSource.rawSources[0].canonicalContent, /新配方/u);
    const targetIndex = createVectorIndex({ client: backend.client, api, configProvider: () => vectorConfig,
      identityProvider: () => identity(targetHostChatId, targetChatId), sourceProvider: async () => targetVectorSource });
    const result = await targetIndex.query({ source: targetVectorSource, queryContext: { text: '苹果饼配方' } });
    assert.deepEqual(result.candidates.map(candidate => candidate.witness.floorId), [targetReachable.floors[0].id]);
    assert.equal(embedCalls, 2, 'B查询单独发送一次查询向量');
    assert.equal(chatRecords(backend.records, SOURCE), sourceBefore, '复制和查询不改写源聊天索引/记忆');

    const failedTargetHostId = `vector-copy-failure-${hostKind}`;
    const failedTargetChatId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, failedTargetHostId, 'character.png']);
    const failedTargetContext = context(failedTargetHostId, failedTargetChatId, structuredClone(sourceChat.slice(0, 3)));
    const failedOwner = { hostChatId: failedTargetHostId, characterLocator: 'character.png', personaLocator: 'persona.png' };
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${failedTargetChatId}`, { revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: failedTargetChatId, owner: failedOwner,
        state: 'preparing', sourceChatId: SOURCE, createdAt: NOW, updatedAt: NOW } });
    const failedAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => failedTargetContext } } });
    const failedApi = targetChatApi(failedTargetContext);
    const failedInitializer = createChatBranchInitializer({ client: backend.client, hostAdapter: failedAdapter,
      vectorRuntimeProvider: () => ({ copyPrefix: async () => { throw new Error('simulated derived-cache failure'); } }),
      now: () => new Date(NOW), fetchImpl: failedApi.fetch });
    const failedSession = createChatSession({ contextProvider: () => failedTargetContext,
      identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: failedInitializer }),
      captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }), sanitizerOptions: {} }) });
    assert.equal((await failedSession.prepare()).status, 'ready', '派生缓存异常不阻断身份/分支完成');
    assert.equal(backend.records.get(`${CHAT_IDENTITY_COLLECTION}/binding-${failedTargetChatId}`).data.state, 'ready');
    assert.equal(backend.records.has(`chat-${failedTargetChatId}/${VECTOR_INDEX_ID}`), false);
    session.dispose?.();
  }
});

test('native/Luker普通分支从冻结历史接续，只继承实际C前缀并保留迁移descriptor', async () => {
  for (const hostKind of ['SillyTavern', 'Luker']) {
    const backend = backendHarness();
    const archiveChat = [user('旧档开场'), assistant('归档楼一：旧航海日志。'), user('继续归档'), assistant('归档楼二：旧港口记录。'), user('归档之后')];
    const archiveId = '11111111-1111-4111-8111-111111111111';
    const archiveIdentity = identity(`archive-${hostKind}`, archiveId);
    const archiveContext = context(archiveIdentity.hostChatId, archiveId, archiveChat);
    const archiveAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => archiveContext } } });
    const archiveStore = createFoundationStore({ client: backend.client, contextProvider: () => archiveIdentity });
    const archiveFoundation = createFoundationRuntime({ hostAdapter: archiveAdapter, store: archiveStore, contextProvider: () => archiveContext,
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await archiveFoundation.start()).status, 'ready');
    const archiveMemory = createV3MemoryRuntime({ foundationRuntime: archiveFoundation, store: archiveStore, hostAdapter: archiveAdapter,
      automationSettings: () => ({ enabled: false, batchSize: 1 }),
      generateAnalysisTask: async options => ({ jsonData: { subjects: JSON.parse(options.taskMessages[0].content).payload.trackedSubjects.map(({ name }) => ({ subject: name, situational: [{ text: '归档时仍有顾虑', visibility: 'private', reason: '归档合成证据', quantification: { emotions: { 担忧: 20 } } }] })) } }),
      generateUtilityTask: async options => options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT
        ? { jsonData: { summary: '归档日志记录。', people: [{ name: '裴晚生', presence: 'present' }] } } : { jsonData: reviewedCsePacket(options) },
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await archiveMemory.start();
    for (const floor of archiveMemory.getState().floors) await archiveMemory.extractFloor(floor.floorId, { analyzeState: false });
    await archiveMemory.analyzeNextState();
    await archiveMemory.analyzeNextState();
    const archive = await archiveStore.readReachable({ mode: 'full' });
    assert.equal(archive.floors.length, 2);
    assert.equal(archive.stateDeltas.filter(delta => delta.recordStatus === 'active').length, 2);
    const archivePeople = createPeopleWorkspaceStore({ client: backend.client });
    const archiveCharacterId = archive.baseline.characterCard.entityId;
    const archiveWorkspace = { schemaVersion: 3, kind: 'qqj-v3-people-workspace', chatId: archiveId,
      selectedEntityIds: [archiveCharacterId], personOrderEntityIds: [archiveCharacterId],
      profilesByEntityId: { [archiveCharacterId]: { entityId: archiveCharacterId, name: '归档人物手工名', manualFields: ['name'], source: 'manual', createdAt: NOW, updatedAt: NOW } },
      avatarsByEntityId: { [archiveCharacterId]: 'data:image/webp;base64,QUFB' },
      avatarSourcesByEntityId: { [archiveCharacterId]: { path: '/user/images/qqj-avatars/qqj-avatar-frozen.png', mimeType: 'image/png', crop: { aspectRatio: 1, zoom: 2, offsetX: 4, offsetY: 0 } } },
      identityRedirectsByEntityId: {}, deletedEntityIds: [], profileMaterialProgressByEntityId: {}, createdAt: NOW, updatedAt: NOW };
    await archivePeople.put(archiveIdentity, archiveWorkspace, 0);
    const archiveSnapshotId = `snapshot-${archiveId}`;
    await archivePeople.putSnapshot(archiveIdentity, { id: archiveSnapshotId, sourceChatId: archiveId, sourceRevision: 1, workspace: archiveWorkspace });

    const sourceId = '22222222-2222-4222-8222-222222222222';
    const sourceIdentity = identity(`merged-${hostKind}`, sourceId);
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
    const aliasId = await deterministicUuid(['branch-frozen-alias', hostKind]);
    const aliasMessage = structuredClone(archiveChat[1]);
    aliasMessage.extra = { ...(aliasMessage.extra ?? {}), [MIGRATION_ALIAS_KEY]: aliasId };
    const migrated = await initializeMigrationGraph({ store: sourceStore, sourceIdentity: archiveIdentity, targetIdentity: sourceIdentity,
      sourceReachable: archive, carriedAliases: [{ aliasId, floorId: archive.floors[0].id, targetMessageIndex: 0,
        rawFingerprint: archive.floors[0].content.rawFingerprint, canonicalFingerprint: archive.floors[0].content.canonicalFingerprint }],
      peopleWorkspaceId: 'v3-people-workspace', peopleSnapshotIds: [archiveSnapshotId],
      targetChat: [aliasMessage], now: () => new Date(NOW), newUuid: uuidFactory() });
    const migratedWorkspace = { ...archiveWorkspace, chatId: sourceId };
    await archivePeople.put(sourceIdentity, migratedWorkspace, 0);
    await archivePeople.putSnapshot(sourceIdentity, { id: archiveSnapshotId, sourceChatId: archiveId, sourceRevision: 1, workspace: archiveWorkspace });
    assert.equal(migrated.reachable.migrationDescriptor.frozenFloorIds.length, 2);
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${sourceId}`, { revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: sourceId,
        owner: { hostChatId: sourceIdentity.hostChatId, characterLocator: 'character.png', personaLocator: 'persona.png' },
        state: 'ready', sourceChatId: null, createdAt: NOW, updatedAt: NOW } });

    const sourceChat = [aliasMessage, user('合并聊天开场'), assistant('C稳定楼一。'), user('继续'), assistant('C稳定楼二。'), user('分叉前用户楼')];
    const sourceContext = context(sourceIdentity.hostChatId, sourceId, sourceChat);
    const sourceAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => sourceContext } } });
    const sourceFoundation = createFoundationRuntime({ hostAdapter: sourceAdapter, store: sourceStore, contextProvider: () => sourceContext,
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await sourceFoundation.start()).status, 'ready');
    const sourceMemory = createV3MemoryRuntime({ foundationRuntime: sourceFoundation, store: sourceStore, hostAdapter: sourceAdapter,
      automationSettings: () => ({ enabled: false, batchSize: 1 }),
      generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }),
      generateUtilityTask: async options => options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT
        ? { jsonData: { summary: 'C楼摘要。' } } : { jsonData: reviewedCsePacket(options) },
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await sourceMemory.start();
    for (const floor of sourceMemory.getState().floors.filter(value => !value.frozen)) await sourceMemory.extractFloor(floor.floorId, { analyzeState: false });
    await sourceMemory.analyzeNextState();
    await sourceMemory.analyzeNextState();
    const sourceReachable = await sourceStore.readReachable({ mode: 'full' });
    anchorSourceFloors(sourceContext, sourceReachable);
    assert.equal(sourceReachable.floors.length, 4, '图含2个冻结归档楼和2个真实C楼');
    const branchTime = createTimeStore({ client: backend.client });
    const sourceTimeIds = [];
    for (const floor of sourceReachable.floors) {
      const id = `time-branch-${floor.id}`; sourceTimeIds.push(id);
      await branchTime.putBatch(sourceId, { schemaVersion: 1, id, chatId: sourceId, cutoffFloorId: floor.id,
        dependencies: [{ floorId: floor.id }], changes: [], currentTime: NOW });
    }
    await branchTime.putHead(sourceId, { schemaVersion: 1, chatId: sourceId, batchIds: sourceTimeIds,
      bodyStart: { floorId: sourceReachable.floors.at(-1).id } }, 0);
    const sourceBefore = chatRecords(backend.records, sourceId);
    const sourceChatBefore = structuredClone(sourceContext.chat);

    for (const tailKind of ['stale', 'validDifferentReply']) {
      const forkHostId = `branch-common-prefix-${tailKind}-${hostKind}`;
      const forkId = await deterministicUuid(['qqj-chat-independent-v2', sourceId, forkHostId, 'character.png']);
      const forkChat = structuredClone(sourceChat);
      const divergence = forkChat[4];
      const original = divergence.mes;
      divergence.swipes = [original, '分支选中的另一条回复。'];
      divergence.swipe_id = 1;
      divergence.mes = divergence.swipes[1];
      for (let tailIndex = 0; tailIndex < 9; tailIndex += 1) {
        const message = tailIndex ? assistant(`分支后续正文${tailIndex}。`) : divergence;
        const floorId = tailKind === 'validDifferentReply' && tailIndex === 0
          ? sourceReachable.floors[3].id : tailKind === 'validDifferentReply' && tailIndex === 8
            ? sourceReachable.floors[2].id : await deterministicUuid(['old-branch-tail', hostKind, tailKind, tailIndex]);
        message.extra = { ...(message.extra ?? {}), otherPlugin: { retained: tailIndex },
          qianqianjie_floor: { schemaVersion: 1, chatId: sourceId, floorId }, qqj_v3_recall_receipt: { old: true } };
        message.swipe_info = message.swipes.map(() => ({ extra: { otherSwipe: tailIndex,
          qianqianjie_floor: { schemaVersion: 1, chatId: sourceId, floorId } } }));
        if (tailIndex) forkChat.push(message, user(`分支继续${tailIndex}`));
      }
      const originalFork = structuredClone(forkChat);
      const forkContext = context(forkHostId, forkId, forkChat);
      backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${forkId}`, { revision: 1, data: {
        schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: forkId,
        owner: { hostChatId: forkHostId, characterLocator: 'character.png', personaLocator: 'persona.png' },
        state: 'preparing', sourceChatId: sourceId, createdAt: NOW, updatedAt: NOW } });
      const forkAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => forkContext } } });
      const forkApi = targetChatApi(forkContext);
      let vectorFloors;
      const forkInitializer = createChatBranchInitializer({ client: backend.client, hostAdapter: forkAdapter,
        now: () => new Date(NOW), fetchImpl: forkApi.fetch,
        vectorRuntimeProvider: () => ({ copyPrefix: async (_from, _to, _generation, _source, options) => {
          vectorFloors = options.retainedFloorIds;
          assert.deepEqual(options.targetReachable.floors.map(floor => floor.id), vectorFloors);
        } }) });
      const forkSession = createChatSession({ contextProvider: () => forkContext,
        identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: forkInitializer }) });
      assert.equal((await forkSession.prepare()).status, 'ready', `${hostKind} ${tailKind}: 已核共同前文应继承`);
      const forkStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(forkHostId, forkId) });
      const inherited = await forkStore.readReachable({ mode: 'full' });
      const retainedCount = tailKind === 'validDifferentReply' ? 4 : 3;
      const retained = sourceReachable.floors.slice(0, retainedCount).map(floor => floor.id);
      assert.deepEqual(inherited.floors.map(floor => floor.id), retained, '冻结楼及仍携带源标记的live楼随宿主复制');
      assert.deepEqual(inherited.floorMemories.map(memory => memory.floorId), retained);
      assert.deepEqual(inherited.stateDeltas.map(delta => delta.floorId), retained);
      assert.equal(inherited.currentStates[0].headFloorId, retained.at(-1));
      assert.deepEqual(vectorFloors, retained, '向量复制仅接收共同前文');
      const copiedTime = await branchTime.read(forkId);
      assert.deepEqual(copiedTime.head.batchIds, sourceTimeIds.slice(0, retainedCount), '时间按实际继承楼复制');
      assert.deepEqual(copiedTime.head.bodyStart, retainedCount === 4 ? { floorId: retained.at(-1) } : undefined);
      assert.deepEqual(inherited.migrationDescriptor.frozenFloorIds, archive.floors.map(floor => floor.id));
      assert.equal(inherited.migrationDescriptor.carriedAliases.length, 1);
      assert.equal((await archivePeople.read(identity(forkHostId, forkId))).data.profilesByEntityId[archiveCharacterId].name, '归档人物手工名');
      const persisted = (await (await forkApi.fetch('/api/chats/get')).json()).slice(1);
      const withoutOwned = messages => messages.map(message => {
        const value = structuredClone(message);
        for (const extra of [value.extra, ...(value.swipe_info ?? []).map(swipe => swipe.extra)]) {
          if (extra) { delete extra.qianqianjie_floor; delete extra.qqj_v3_recall_receipt; }
        }
        if (value.extra && !Object.keys(value.extra).length) delete value.extra;
        return value;
      });
      assert.deepEqual(withoutOwned(persisted), withoutOwned(originalFork), '正文、选中回复、swipes和其它插件字段逐字保留');
      assert.equal(persisted[2].extra.qianqianjie_floor.chatId, forkId);
      for (const [index, message] of persisted.entries()) {
        if (index < (retainedCount === 4 ? 6 : 4) || message.is_user) continue;
        assert.equal(message.extra.qianqianjie_floor, undefined, '未继承尾段外层旧锚清除');
        for (const swipe of message.swipe_info) assert.equal(swipe.extra.qianqianjie_floor, undefined, '未继承尾段swipe旧锚清除');
      }
      assert.equal(forkApi.saves, 1);
      assert.equal(chatRecords(backend.records, sourceId), sourceBefore);
      assert.deepEqual(sourceContext.chat, sourceChatBefore);
      const continued = createFoundationRuntime({ hostAdapter: forkAdapter, store: forkStore, contextProvider: () => forkContext,
        now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
      assert.equal((await continued.start()).status, 'ready');
      assert.equal(continued.getReachable().floors.length, 12, '旧尾锚清理后九楼沿现有foundation补齐');
      assert.equal(continued.getReachable().floorMemories.length, retainedCount, '后续新楼不借用源摘要');
      assert.equal(continued.getReachable().floors[3].content.canonicalContent, retainedCount === 4 ? sourceReachable.floors[3].content.canonicalContent : divergence.mes);
      assert.equal(chatRecords(backend.records, sourceId), sourceBefore);
    }

    const targetHostChatId = `branch-from-frozen-${hostKind}`;
    const targetId = await deterministicUuid(['qqj-chat-independent-v2', sourceId, targetHostChatId, 'character.png']);
    const targetContext = context(targetHostChatId, targetId, structuredClone(sourceChat.slice(0, 4)));
    targetContext.chat.push(assistant('分叉后的新回复。'), user('新线继续'));
    const targetOwner = { hostChatId: targetHostChatId, characterLocator: 'character.png', personaLocator: 'persona.png' };
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${targetId}`, { revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: targetId, owner: targetOwner,
        state: 'preparing', sourceChatId: sourceId, createdAt: NOW, updatedAt: NOW } });
    const targetAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => targetContext } } });
    const targetApi = targetChatApi(targetContext);
    const initializer = createChatBranchInitializer({ client: backend.client, hostAdapter: targetAdapter,
      now: () => new Date(NOW), fetchImpl: targetApi.fetch });
    const coordinator = createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: initializer });
    const session = createChatSession({ contextProvider: () => targetContext, identityCoordinator: coordinator,
      captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }), sanitizerOptions: {} }) });
    assert.equal((await session.prepare()).status, 'ready');
    const targetStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(targetHostChatId, targetId) });
    const target = await targetStore.readReachable({ mode: 'full' });
    assert.equal(target.status, 'ready', JSON.stringify({ target: target.status, keys: [...backend.records.keys()].filter(key => key.includes(targetId)), binding: backend.records.get(`${CHAT_IDENTITY_COLLECTION}/binding-${targetId}`)?.data }));
    assert.equal(target.floors.length, 3, '保留全部冻结前缀并只继承C稳定楼一');
    assert.deepEqual(target.migrationDescriptor.frozenFloorIds, archive.floors.map(floor => floor.id));
    const targetPeople = createPeopleWorkspaceStore({ client: backend.client });
    const targetPeopleWorkspace = await targetPeople.read(identity(targetHostChatId, targetId));
    assert.equal(targetPeopleWorkspace.data.profilesByEntityId[archiveCharacterId].name, '归档人物手工名');
    assert.ok(target.migrationDescriptor.recordRefs.peopleSnapshotIds.includes(archiveSnapshotId));
    const copiedSnapshot = await targetPeople.readSnapshot(identity(targetHostChatId, targetId), archiveSnapshotId);
    assert.ok(copiedSnapshot, '归档快照复制到目标集合');
    assert.deepEqual(copiedSnapshot.data.workspace.avatarSourcesByEntityId[archiveCharacterId], archiveWorkspace.avatarSourcesByEntityId[archiveCharacterId]);
    assert.deepEqual(targetPeopleWorkspace.data.avatarSourcesByEntityId[archiveCharacterId], archiveWorkspace.avatarSourcesByEntityId[archiveCharacterId]);
    assert.equal(targetPeopleWorkspace.data.avatarsByEntityId[archiveCharacterId], 'data:image/webp;base64,QUFB');
    assert.equal(target.migrationDescriptor.carriedAliases.length, 1, '保留并验证仍在分支中的冻结楼alias');
    assert.equal(targetContext.chat[0].extra[MIGRATION_ALIAS_KEY], aliasId);
    assert.equal(targetContext.chat[0].extra.qianqianjie_floor, undefined, '冻结alias不伪装成物理floor marker');
    assert.equal(target.floors.filter(floor => target.migrationDescriptor.frozenFloorIds.includes(floor.id)).length, 2);
    assert.equal(target.floors.filter(floor => !target.migrationDescriptor.frozenFloorIds.includes(floor.id)).length, 1);
    assert.equal(target.floorMemories.some(memory => memory.floorId === sourceReachable.floors.at(-1).id), false, '分叉点之后C楼摘要不继承');
    assert.equal(target.stateDeltas.some(delta => delta.floorId === sourceReachable.floors.at(-1).id), false, '分叉点之后C状态不继承');
    const targetCurrentState = target.currentStates[0];
    assert.ok(targetCurrentState);
    assert.ok(targetCurrentState.subjects.some(subject => subject.situational.some(item => item.quantification?.emotions?.担忧 === 20)), '冻结前缀量化原值随既有重放继承，不补模型');
    assert.equal(targetCurrentState.headFloorId, sourceReachable.floors[2].id, '重放状态停在分叉前最后保留楼');
    assert.ok(!targetCurrentState.appliedDeltaIds.includes(sourceReachable.stateDeltas.find(delta => delta.floorId === sourceReachable.floors.at(-1).id)?.id),
      '当前状态不引用分叉后C楼delta');
    assert.equal(target.floors[0].hostLocator.messageIndex, archive.floors[0].hostLocator.messageIndex,
      '冻结楼保留来源locator，不伪装成分支物理消息');
    assert.equal(targetContext.chat[2].extra.qianqianjie_floor.chatId, targetId, '真实C前缀楼绑定到目标');
    assert.equal(targetContext.chat[2].extra.qianqianjie_floor.floorId, sourceReachable.floors[2].id);
    assert.equal(targetApi.saves, 1);
    assert.equal(chatRecords(backend.records, sourceId), sourceBefore, '分支初始化没有改写合并来源图');
    assert.deepEqual(sourceContext.chat, sourceChatBefore, '分支初始化没有改写来源聊天');

    // Root may already be committed while the fixed host file still carries the source identity.
    targetContext.chatMetadata.qianqianjie.chatId = sourceId;
    targetContext.chatMetadata.qianqianjie.file = { characterLocator: 'character.png', hostChatId: sourceIdentity.hostChatId };
    targetContext.chat[2].extra.qianqianjie_floor.chatId = sourceId;
    targetApi.reloadFromContext();
    const targetBinding = backend.records.get(`${CHAT_IDENTITY_COLLECTION}/binding-${targetId}`);
    targetBinding.revision += 1;
    targetBinding.data = { ...targetBinding.data, state: 'preparing', updatedAt: NOW };
    const resumeSession = createChatSession({ contextProvider: () => targetContext,
      identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: initializer,
        listHostChats: async () => [sourceIdentity.hostChatId, targetHostChatId] }),
      captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }), sanitizerOptions: {} }) });
    assert.equal((await resumeSession.prepare()).status, 'ready', '目标root已存在且宿主仍是source身份时可以重入');
    assert.equal(targetApi.persistedHeader.chat_metadata.qianqianjie.chatId, targetId,
      '实际host chat listing确认源和分支文件并存后，coordinator恢复同一目标');
    assert.equal((await (await targetApi.fetch('/api/chats/get')).json())[3].extra.qianqianjie_floor.chatId, targetId);

    const frozenHostChatId = `branch-frozen-only-${hostKind}`;
    const frozenTargetId = await deterministicUuid(['qqj-chat-independent-v2', sourceId, frozenHostChatId, 'character.png']);
    const frozenContext = context(frozenHostChatId, frozenTargetId, [structuredClone(aliasMessage)]);
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${frozenTargetId}`, { revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: frozenTargetId,
        owner: { hostChatId: frozenHostChatId, characterLocator: 'character.png', personaLocator: 'persona.png' },
        state: 'preparing', sourceChatId: sourceId, createdAt: NOW, updatedAt: NOW } });
    frozenContext.chat[0].mes = frozenContext.chat[0].swipes[0] = '原生复制后归档携带正文变化。';
    const frozenAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => frozenContext } } });
    const frozenApi = targetChatApi(frozenContext);
    const frozenInitializer = createChatBranchInitializer({ client: backend.client, hostAdapter: frozenAdapter,
      now: () => new Date(NOW), fetchImpl: frozenApi.fetch });
    const frozenSession = createChatSession({ contextProvider: () => frozenContext,
      identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: frozenInitializer }),
      captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }), sanitizerOptions: {} }) });
    assert.equal((await frozenSession.prepare()).status, 'ready');
    const frozenOnly = await createFoundationStore({ client: backend.client, contextProvider: () => identity(frozenHostChatId, frozenTargetId) }).readReachable({ mode: 'full' });
    assert.equal(frozenOnly.floors.length, 2, '纯冻结分支保留整个历史图');
    assert.equal(migrationPartition(frozenOnly).liveFloors.length, 0);
    assert.equal(frozenOnly.migrationDescriptor.carriedAliases.length, 1);
    assert.equal(frozenContext.chat[0].extra.qianqianjie_floor, undefined);

    const coldFoundation = createFoundationRuntime({ hostAdapter: targetAdapter, store: targetStore, contextProvider: () => targetContext,
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await coldFoundation.start()).status, 'ready', '冷读通过新root关联的migration descriptor');
    targetContext.chat.push(assistant('新线第二楼。'), user('新线继续二'));
    const continued = await coldFoundation.refreshStatus();
    assert.equal(continued.status, 'ready');
    assert.equal(coldFoundation.getReachable().floors.length, 5, '冷读后新线回复与其后续楼可沿分支前缀继续注册live楼');
    assert.deepEqual(migrationPartition(coldFoundation.getReachable()).frozenFloorIds, new Set(archive.floors.map(floor => floor.id)));

    anchorSourceFloors(targetContext, coldFoundation.getReachable());
    const secondHostChatId = `branch-again-${hostKind}`;
    const secondTargetId = await deterministicUuid(['qqj-chat-independent-v2', targetId, secondHostChatId, 'character.png']);
    const secondContext = context(secondHostChatId, secondTargetId, structuredClone(targetContext.chat));
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${secondTargetId}`, { revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: secondTargetId,
        owner: { hostChatId: secondHostChatId, characterLocator: 'character.png', personaLocator: 'persona.png' },
        state: 'preparing', sourceChatId: targetId, createdAt: NOW, updatedAt: NOW } });
    const secondAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => secondContext } } });
    const secondApi = targetChatApi(secondContext);
    const secondInitializer = createChatBranchInitializer({ client: backend.client, hostAdapter: secondAdapter,
      now: () => new Date(NOW), fetchImpl: secondApi.fetch });
    const secondSession = createChatSession({ contextProvider: () => secondContext,
      identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW), initializeBranch: secondInitializer }),
      captureTaskInputs: ({ raw, host }) => ({ chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }), sanitizerOptions: {} }) });
    assert.equal((await secondSession.prepare()).status, 'ready', '第二次普通分支可从含冻结图的普通分支继续继承');
    const secondStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(secondHostChatId, secondTargetId) });
    const secondReachable = await secondStore.readReachable({ mode: 'full' });
    assert.equal(secondReachable.status, 'ready');
    assert.equal(secondReachable.floors.length, 5);
    assert.deepEqual(secondReachable.migrationDescriptor.frozenFloorIds, [...archive.floors.map(floor => floor.id)]);
    assert.deepEqual(migrationPartition(secondReachable).frozenFloorIds, new Set(archive.floors.map(floor => floor.id)));
  }
});

test('慢速：260楼旧 preparing 在第248楼时间倒退场景下经 native/Luker 正式初始化、保存并继续宿主写入', async () => {
  const NEW_TIME = '2026-10-10T12:00:00.000Z';
  const OLD_TIME = '2026-10-09T19:00:00.000Z';
  for (const hostKind of ['SillyTavern', 'Luker']) {
    const backend = backendHarness();
    const sourceChat = [user('开场')];
    for (let index = 1; index <= 247; index += 1) {
      sourceChat.push(assistant(`第${index}楼的唯一正文 ${index}`), user(`第${index}楼之后`));
    }
    const sourceContext = context(`source-${hostKind}`, SOURCE, sourceChat);
    const sourceIdentity = identity(sourceContext.chatId, SOURCE);
    const sourceAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => sourceContext } } });
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
    let sourceClock = OLD_TIME;
    const sourceRuntime = createFoundationRuntime({ hostAdapter: sourceAdapter, store: sourceStore, contextProvider: () => sourceContext,
      now: () => new Date(sourceClock), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await sourceRuntime.start()).status, 'ready');
    const first247 = await sourceStore.readReachable({ mode: 'full' });
    assert.equal(first247.floors.length, 247);
    assert.ok(first247.floors.every(floor => Date.parse(floor.createdAt) <= Date.parse(OLD_TIME)
      && Date.parse(floor.updatedAt) <= Date.parse(OLD_TIME)), '前247楼在旧 preparing 时间内已实际建图');
    sourceClock = NEW_TIME;
    for (let index = 248; index <= 260; index += 1) {
      sourceContext.chat.push(assistant(`第${index}楼的唯一正文 ${index}`), user(`第${index}楼之后`));
    }
    assert.equal((await sourceRuntime.refreshStatus()).status, 'ready');
    const source = await sourceStore.readReachable({ mode: 'full' });
    anchorSourceFloors(sourceContext, source);
    assert.equal(source.floors.length, 260);
    assert.equal(source.floors[247].hostLocator.messageIndex, 495);
    assert.ok(Date.parse(source.floors[246].createdAt) <= Date.parse(OLD_TIME));
    assert.ok(Date.parse(source.floors[247].createdAt) > Date.parse(OLD_TIME), '第248楼必须晚于 preparing binding 17小时');
    const sourceBefore = chatRecords(backend.records, SOURCE);

    const targetHostChatId = `target-${hostKind}`;
    const targetChatId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, targetHostChatId, 'character.png']);
    const targetChat = structuredClone(sourceChat);
    const targetContext = context(targetHostChatId, targetChatId, targetChat);
    targetContext.chatMetadata.qianqianjie.extraOwnerField = `preserve-${hostKind}`;
    if (hostKind === 'Luker') targetContext.chatMetadata.integrity = `initial-${hostKind}`;
    const owner = { hostChatId: targetHostChatId, characterLocator: 'character.png', personaLocator: 'persona.png' };
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${targetChatId}`, {
      revision: 1,
      data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: targetChatId, owner,
        state: 'preparing', sourceChatId: SOURCE, createdAt: OLD_TIME, updatedAt: OLD_TIME },
    });
    let activeContext = targetContext;
    const hostAdapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => activeContext } } });
    const targetApi = targetChatApi(targetContext, { hasIntegrity: hostKind === 'Luker' });
    let enterTargetSave, releaseTargetSave;
    const targetSaveEntered = new Promise(resolve => { enterTargetSave = resolve; });
    const targetSaveReleased = new Promise(resolve => { releaseTargetSave = resolve; });
    let targetSaveDelayed = false;
    const fetchImpl = async (url, options = {}) => {
      if (hostKind === 'SillyTavern' && url === '/api/chats/save' && !targetSaveDelayed) {
        targetSaveDelayed = true;
        enterTargetSave();
        await targetSaveReleased;
      }
      return targetApi.fetch(url, options);
    };
    const initializeBranch = createChatBranchInitializer({ client: backend.client, hostAdapter, now: () => new Date(NEW_TIME), fetchImpl });
    const coordinator = createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NEW_TIME), initializeBranch });
    const session = createChatSession({
      contextProvider: () => activeContext,
      identityCoordinator: coordinator,
      captureTaskInputs: ({ raw, host }) => ({
        chat: structuredClone(raw.chat),
        chatMetadata: structuredClone(raw.chatMetadata),
        target: captureTargetChatDescriptor({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: hostKind }, {
          hostChatId: host.hostChatId, chatId: host.chatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
        }),
        sanitizerOptions: {},
      }),
    });

    const firstPreparation = session.prepare();
    let laterTargetId = null;
    let laterMetadata = null;
    if (hostKind === 'SillyTavern') {
      await targetSaveEntered;
      laterTargetId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      const laterContext = context(`later-${hostKind}`, laterTargetId, [user('后来打开的聊天')]);
      laterContext.chatMetadata.qianqianjie.file = { characterLocator: 'character.png', hostChatId: laterContext.chatId };
      laterMetadata = structuredClone(laterContext.chatMetadata);
      const laterOwner = { hostChatId: laterContext.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' };
      backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${laterTargetId}`, {
        revision: 1,
        data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: laterTargetId, owner: laterOwner,
          state: 'ready', sourceChatId: null, createdAt: NEW_TIME, updatedAt: NEW_TIME },
      });
      activeContext = laterContext;
      const aborts = [];
      const lifecycle = createPluginLifecycle({ session, aborters: [{ abortAll: () => aborts.push('abort') }], getUi: () => null });
      lifecycle.onChatChanged();
      releaseTargetSave();
    }
    const prepared = await firstPreparation;
    if (laterTargetId) {
      assert.equal(prepared.identity.chatId, targetChatId, '迟到完成返回任务开始时固定的目标身份');
      await waitFor(() => session.getState().status === 'ready' && session.getState().identity?.chatId === laterTargetId,
        '后来打开聊天的页面身份准备未完成');
      assert.deepEqual(activeContext.chatMetadata, laterMetadata, '旧任务不能改写后来打开聊天的完整 metadata');
      assert.equal(backend.records.has(`chat-${laterTargetId}/v3-root`), false, '旧任务结果不得改投后来聊天');
    }
    assert.equal(prepared.status, 'ready');
    assert.equal(prepared.identity.chatId, targetChatId);
    const inherited = await createFoundationStore({ client: backend.client, contextProvider: () => identity(targetHostChatId, targetChatId) }).readReachable({ mode: 'full' });
    assert.equal(inherited.status, 'ready');
    assert.equal(inherited.floors.length, 260);
    assert.ok(inherited.root.indexManifest.floor.length >= 3, '260楼目标应产生多片 floorOrder 索引');
    const clonedMiddle = inherited.floors[247], sourceMiddle = source.floors[247];
    assert.equal(clonedMiddle.createdAt, sourceMiddle.createdAt, '源创建时间保留');
    assert.equal(clonedMiddle.updatedAt, sourceMiddle.updatedAt, '17小时前的 preparing 时间不得让第248楼 updatedAt 倒退');
    assert.ok(Date.parse(clonedMiddle.updatedAt) >= Date.parse(clonedMiddle.createdAt));
    assert.equal(inherited.floors[247].content.canonicalFingerprint, source.floors[247].content.canonicalFingerprint);
    assert.equal(chatRecords(backend.records, SOURCE), sourceBefore, '初始化没有改动源图');
    assert.equal(targetApi.saves, 1);
    assert.equal(targetContext.chatMetadata.qianqianjie.chatId, targetChatId);
    assert.equal(targetContext.chatMetadata.qianqianjie.extraOwnerField, `preserve-${hostKind}`);
    assert.equal(targetApi.persistedHeader.chat_metadata.qianqianjie.extraOwnerField, `preserve-${hostKind}`, '宿主存档保留QQJ metadata同级字段');
    if (hostKind === 'SillyTavern') assert.equal(Object.hasOwn(targetContext.chatMetadata, 'integrity'), false, 'native无 integrity 字段的保存合同保持有效');
    if (hostKind === 'Luker') {
      assert.equal(targetContext.chatMetadata.integrity, 'test-integrity-1', '成功固定目标保存后同步宿主 integrity');
      const nextSave = await targetApi.fetch('/api/chats/save', { method: 'POST', body: JSON.stringify({
        ch_name: targetContext.name2, file_name: targetContext.chatId, avatar_url: 'character.png',
        chat: [{ chat_metadata: structuredClone(targetContext.chatMetadata) }, ...structuredClone(targetContext.chat)], force: false,
      }) });
      assert.equal(nextSave.ok, true);
      assert.equal(targetApi.saves, 2, '页面后续宿主保存携带新 integrity 后通过');
    }
    assert.equal((await createFoundationStore({ client: backend.client, contextProvider: () => identity(targetHostChatId, targetChatId) }).readReachable()).status, 'ready');
  }
});

test('已保存摘要但CSE未齐的携带AI成为B真实活动楼并复用摘要，不回写冻结来源', async () => {
  const backend = backendHarness();
  const aChat = [user('原提问'), assistant('已完成摘要的旧回复'), user('等待续写')];
  const sourceIdentity = identity('A-partial', SOURCE), sourceContext = context(sourceIdentity.hostChatId, SOURCE, aChat);
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => sourceIdentity });
  const sourceFoundation = createFoundationRuntime({ hostAdapter, store: sourceStore, contextProvider: () => sourceContext,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await sourceFoundation.start();
  const sourceMemory = createV3MemoryRuntime({ foundationRuntime: sourceFoundation, store: sourceStore, hostAdapter,
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }),
    generateUtilityTask: async options => options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT
      ? { jsonData: { summary: '已经保存的旧楼摘要。' } }
      : { jsonData: reviewedCsePacket(options) },
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await sourceMemory.start();
  const sourceFloorId = sourceMemory.getState().floors[0].floorId;
  await sourceMemory.extractFloor(sourceFloorId, { analyzeState: false });
  const source = await sourceStore.readReachable({ mode: 'full' });
  const sourceSavedMemory = source.floorMemories.find(item => item.floorId === sourceFloorId && item.recordStatus === 'active');
  assert.equal(source.status, 'ready'); assert.ok(sourceSavedMemory?.summary.aiText);
  assert.equal(source.stateDeltas.some(item => item.floorId === sourceFloorId), false);
  const enrichedSourceMemory = structuredClone(sourceSavedMemory);
  enrichedSourceMemory.locations = [{ itemId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', entityId: null, name: '东馆', change: 'present',
    participantEntityIds: [], evidenceRefs: [{ floorId: sourceFloorId, anchorId: null, quotedText: '已完成摘要的旧回复',
      occurrence: 1, evidenceMode: 'witnessed', supports: '地点证据', sourceEntityId: null }] }];
  const sourceForMigration = { ...source,
    run: { ...(source.run ?? {}), diagnostics: { ...(source.run?.diagnostics ?? {}),
      floorProvenance: { ...(source.run?.diagnostics?.floorProvenance ?? {}), [sourceFloorId]: {
        timeEdited: true, storyClockSignature: 'frozen-source-clock', api: 'transient-diagnostic',
      } } } },
    floorMemories: source.floorMemories.map(item => item.id === enrichedSourceMemory.id ? enrichedSourceMemory : item) };
  const bId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', targetIdentity = identity('B-partial', bId);
  const targetChat = [user('旧问题搬家后仍按原顺序保留'), assistant('已完成摘要的旧回复')];
  const targetStore = createFoundationStore({ client: backend.client, contextProvider: () => targetIdentity });
  const migrated = await initializeMigrationGraph({ store: targetStore, sourceIdentity, targetIdentity, sourceReachable: sourceForMigration,
    targetChat, carriedSummary: { sourceFloorId, sourceMemoryId: sourceSavedMemory.id, targetMessageIndex: 1 },
    now: () => new Date(NOW), newUuid: uuidFactory() });
  const liveFloor = migrated.reachable.floors.at(-1), liveMemory = migrated.reachable.floorMemories.find(item => item.floorId === liveFloor.id);
  assert.equal(liveFloor.hostLocator.messageIndex, 1, '活动副本只绑定B真实消息位置');
  assert.equal(migrated.reachable.migrationDescriptor.frozenFloorIds.includes(liveFloor.id), false);
  assert.equal(liveMemory.summary.aiText, sourceSavedMemory.summary.aiText);
  assert.equal(liveMemory.locations[0].name, '东馆', '已保存空间结构随单楼摘要保留');
  assert.equal(liveMemory.locations[0].evidenceRefs[0].floorId, liveFloor.id, '活动摘要证据指向B真实楼');
  assert.equal(migrated.reachable.stateDeltas.some(item => item.floorId === liveFloor.id), false, '缺少的CSE保持待分析');
  assert.deepEqual(migrated.descriptor.summarySources, [{ targetFloorId: liveFloor.id, sourceFloorId, sourceChatId: SOURCE,
    rawFingerprint: liveFloor.content.rawFingerprint }]);
  assert.deepEqual(migrated.descriptor.sourceFloorProvenance, [{ floorId: sourceFloorId, timeEdited: true, storyClockSignature: 'frozen-source-clock' }]);
  assert.deepEqual(migrated.reachable.floorMemories.find(item => item.floorId === sourceFloorId).summary, sourceSavedMemory.summary,
    '冻结来源摘要保持原值');

  const targetContext = context(targetIdentity.hostChatId, bId, targetChat);
  const targetHost = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => targetContext } } });
  const targetFoundation = createFoundationRuntime({ hostAdapter: targetHost, store: targetStore, contextProvider: () => targetContext,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  let cseCalls = 0, extractorCalls = 0;
  const targetMemory = createV3MemoryRuntime({ foundationRuntime: targetFoundation, store: targetStore, hostAdapter: targetHost,
    generateAnalysisTask: async options => { cseCalls += 1; return { jsonData: reviewedCsePacket(options) }; },
    generateUtilityTask: async options => { if (options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT) extractorCalls += 1; return { jsonData: reviewedCsePacket(options) }; },
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await targetMemory.start();
  assert.equal(targetMemory.getState().floors.find(floor => floor.floorId === liveFloor.id)?.inherited, true,
    '正式memory runtime将B携带摘要识别为继承内容，供楼内UI只读展示');
  assert.equal(targetMemory.getState().unprocessedCount, 0, '复用的摘要不再进入Extractor队列');
  assert.ok(targetMemory.getState().csePendingCount >= 1, '缺项进入既有CSE待分析状态');
  assert.equal(cseCalls + extractorCalls, 0, '准备/打开B不会提前调用模型');
  targetChat.push(user('搬家后继续对话'));
  await targetMemory.refreshStatus();
  await targetMemory.analyzeNextState();
  assert.equal(extractorCalls, 0, 'USER→AI尾部已复用的摘要不重提');
  assert.equal(cseCalls, 1, '后续B楼到达后只完成一次缺失CSE');
});

test('携父身份的同名新分支不复用历史ready目标，继承37楼并保留旧38楼档案', async () => {
  const backend = backendHarness();
  const sourceChat = [user('开始')];
  for (let index = 1; index <= 38; index += 1) sourceChat.push(assistant(`公共第${index}楼`), user(`继续第${index}楼`));
  const sourceContext = context('原聊天', SOURCE, sourceChat);
  const sourceAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
  await createChatSession({ contextProvider: () => sourceContext,
    identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW) }),
  }).prepare();
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => identity('原聊天', SOURCE) });
  const sourceFoundation = createFoundationRuntime({ hostAdapter: sourceAdapter, store: sourceStore,
    contextProvider: () => sourceContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  let utilityCalls = 0;
  let stateCalls = 0;
  const generateUtilityTask = async options => {
    utilityCalls += 1;
    if (options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT) {
      const { canonicalContent } = JSON.parse(options.taskMessages[0].content).payload;
      return { jsonData: { summary: `摘要-${canonicalContent}`, people: [{ name: sourceContext.name2, presence: 'present' }] } };
    }
    stateCalls += 1;
    const { trackedSubjects } = JSON.parse(options.taskMessages[0].content).payload;
    return { jsonData: { subjects: trackedSubjects.map(({ name }) => ({ subject: name,
      situational: [{ text: `状态-${stateCalls}`, visibility: 'observable', reason: `第${stateCalls}楼正文` }],
    })) } };
  };
  const sourceMemory = createV3MemoryRuntime({ foundationRuntime: sourceFoundation, store: sourceStore,
    hostAdapter: sourceAdapter, generateAnalysisTask: generateUtilityTask, generateUtilityTask,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await sourceMemory.start();
  await sourceMemory.startHistoricalRebuild();
  await waitFor(() => ['caughtUp', 'waitingRealtime'].includes(sourceMemory.getState().rebuildStatus)
    && !sourceMemory.getState().activeAutoMemory, '38楼源记忆未追平');
  const source = await sourceStore.readReachable();
  anchorSourceFloors(sourceContext, source);
  assert.equal(source.floors.length, 38);
  assert.equal(source.floorMemories.length, 38);
  assert.equal(source.stateDeltas.length, 38);

  const targetHostChatId = '同名分支';
  const freshTarget = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const makeBranch = chat => {
    const raw = context(targetHostChatId, SOURCE, chat);
    raw.chatMetadata = structuredClone(sourceContext.chatMetadata);
    const api = targetChatApi(raw);
    const adapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => raw } } });
    const initializeBranch = createChatBranchInitializer({ client: backend.client, hostAdapter: adapter,
      now: () => new Date(NOW), fetchImpl: api.fetch });
    const session = createChatSession({ contextProvider: () => raw,
      identityCoordinator: createChatIdentityCoordinator({ client: backend.client,
        listHostChats: async () => ['原聊天', targetHostChatId], initializeBranch,
        freshUuid: () => freshTarget, now: () => new Date(NOW) }),
    });
    return { raw, api, session, initializeBranch };
  };
  const oldBranch = makeBranch(structuredClone(sourceContext.chat));
  const oldTarget = (await oldBranch.session.prepare()).identity.chatId;
  assert.notEqual(oldTarget, SOURCE);
  assert.notEqual(oldTarget, freshTarget);
  const oldStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(targetHostChatId, oldTarget) });
  assert.equal((await oldStore.readReachable()).floors.length, 38);
  assert.equal(backend.records.get(`${CHAT_IDENTITY_COLLECTION}/binding-${oldTarget}`).data.state, 'ready');
  const originalRecords = new Map([...backend.records].map(([key, value]) => [key, structuredClone(value)]));
  const originalUtilityCalls = utilityCalls;
  const newBranch = makeBranch(structuredClone(sourceContext.chat.slice(0, 75)));
  assert.equal(newBranch.raw.chat.at(-1).is_user, true, '新分支截止在第37个AI之后的用户楼');
  assert.equal(newBranch.raw.chatMetadata.qianqianjie.chatId, SOURCE);
  const callsBefore = backend.calls.length;

  const prepared = await newBranch.session.prepare();
  assert.equal(prepared.status, 'ready');
  assert.equal(prepared.identity.chatId, freshTarget);
  assert.equal(backend.calls.slice(callsBefore).some(([action, collection]) => action === 'get' && collection === `chat-${oldTarget}`), false,
    '新身份分配不读取已占用旧ready目标的记忆图');
  for (const [key, value] of originalRecords) assert.deepEqual(backend.records.get(key), value, `保留已有记录：${key}`);
  assert.equal(utilityCalls, originalUtilityCalls, '分支继承不重新提取摘要/CSE');
  const inherited = await createFoundationStore({ client: backend.client,
    contextProvider: () => identity(targetHostChatId, freshTarget) }).readReachable();
  assert.equal(inherited.status, 'ready');
  assert.equal(inherited.floors.length, 37);
  assert.equal(inherited.floorMemories.length, 37);
  assert.equal(inherited.stateDeltas.length, 37);
  assert.deepEqual(inherited.floors.map(floor => floor.id), source.floors.slice(0, 37).map(floor => floor.id));
  assert.deepEqual(inherited.floorMemories.map(memory => memory.summary), source.floorMemories.slice(0, 37).map(memory => memory.summary));
  const characterId = inherited.baseline.characterCard.entityId;
  assert.equal(inherited.currentStates[0].subjects.find(subject => subject.subjectEntityId === characterId).situational[0].text, '状态-37');
  assert.equal(newBranch.api.persistedHeader.chat_metadata.qianqianjie.chatId, freshTarget);
  assert.equal(newBranch.raw.chatMetadata.qianqianjie.chatId, freshTarget);
  assert.deepEqual(newBranch.raw.chat.filter(message => message.is_user === false).map(message => message.extra.qianqianjie_floor),
    inherited.floors.map(floor => ({ schemaVersion: 1, chatId: freshTarget, floorId: floor.id })));

  for (const [raw, expected] of [[oldBranch.raw, oldTarget], [newBranch.raw, freshTarget]]) {
    const callsBeforeOpen = backend.calls.length;
    const reopened = createChatSession({ contextProvider: () => raw,
      identityCoordinator: createChatIdentityCoordinator({ client: backend.client,
        listHostChats: async () => { throw new Error('自有ready分支无需重新判断来源'); },
        initializeBranch: async () => { throw new Error('自有ready分支无需重新继承'); },
        freshUuid: () => { throw new Error('自有ready分支不得重新分配身份'); },
      }),
    });
    assert.equal((await reopened.prepare()).identity.chatId, expected);
    assert.equal(backend.calls.slice(callsBeforeOpen).some(([action]) => action === 'put'), false);
  }
});

test('CHAT_CHANGED 初始化同角色副本时只继承实际前缀，保留摘要/CSE/最新版人物且后续新楼可续写', async () => {
  const backend = backendHarness();
  let activeContext = context('原聊天', SOURCE, [
    user('开始'),
    assistant('公共 A'), user('继续 A'),
    assistant('公共 B'), user('继续 B'),
    assistant('旧线 C'), user('继续 C'),
    assistant('旧线 pending'),
  ]);
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => activeContext } } });
  const sourceSession = createChatSession({
    contextProvider: () => activeContext,
    identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW) }),
  });
  assert.equal((await sourceSession.prepare()).identity.chatId, SOURCE);
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => identity('原聊天', SOURCE) });
  const sourceFoundation = createFoundationRuntime({ hostAdapter, store: sourceStore, contextProvider: () => activeContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  let apiCalls = 0;
  let cseCalls = 0;
  const generateUtilityTask = async options => {
    apiCalls += 1;
    if (options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT) {
      const content = JSON.parse(options.taskMessages[0].content).payload.canonicalContent;
      return { jsonData: { summary: `摘要-${content}`, people: [{ name: '裴晚生', presence: 'present' }] }, taskMetadata: { source: 'test', sourceLabel: '测试', model: 'mock' } };
    }
    cseCalls += 1;
    const { trackedSubjects } = JSON.parse(options.taskMessages[0].content).payload;
    return { jsonData: { subjects: trackedSubjects.map(({ name }) => ({ subject: name, situational: [{ text: `源状态-${cseCalls}`, visibility: 'observable', reason: `第${cseCalls}楼正文`, quantification: { emotions: { 担忧: cseCalls * 10 } } }] })) }, taskMetadata: { source: 'test', sourceLabel: '测试', model: 'mock' } };
  };
  const sourceMemory = createV3MemoryRuntime({
    foundationRuntime: sourceFoundation, store: sourceStore, hostAdapter, generateAnalysisTask: generateUtilityTask, generateUtilityTask,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} },
  });
  await sourceMemory.start();
  await sourceMemory.startHistoricalRebuild();
  await waitFor(() => ['caughtUp', 'waitingRealtime'].includes(sourceMemory.getState().rebuildStatus) && !sourceMemory.getState().activeAutoMemory, '源聊天记忆未追平');

  const sourceReachable = await sourceStore.readReachable();
  assert.equal(sourceReachable.currentStates[0].subjects.find(subject => subject.subjectEntityId === sourceReachable.baseline.characterCard.entityId).situational[0].text, '源状态-3');
  const sourceFloorIndexes = sourceReachable.indexes.filter(index => index.kind === 'floorOrder');
  assert.ok(sourceFloorIndexes.length > 0 && sourceFloorIndexes.every(index => index.sourceCheckpointId !== sourceReachable.checkpoint.id),
    '源聊天的连续CSE提交复用了既有楼序索引');
  const firstMemory = sourceReachable.floorMemories[0];
  const firstMemoryKey = `chat-${SOURCE}/v3-floor-memory-${firstMemory.id}`;
  backend.records.get(firstMemoryKey).data.summary = { ...backend.records.get(firstMemoryKey).data.summary, userText: '人工确认的公共 A', effectiveSource: 'user', revisionNote: '分支前修订' };
  const charEntity = sourceReachable.entities.find(entity => entity.id === sourceReachable.baseline.characterCard.entityId);
  const suffixOnlyEntityId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const peopleStore = createPeopleWorkspaceStore({ client: backend.client });
  await peopleStore.put(identity('原聊天', SOURCE), {
    schemaVersion: 3, kind: 'qqj-v3-people-workspace', chatId: SOURCE,
    selectedEntityIds: [charEntity.id, suffixOnlyEntityId], personOrderEntityIds: [charEntity.id, suffixOnlyEntityId],
    profilesByEntityId: {
      [charEntity.id]: { entityId: charEntity.id, name: '裴晚生最新版', manualFields: ['name'], source: 'manual', createdAt: NOW, updatedAt: NOW },
      [suffixOnlyEntityId]: { entityId: suffixOnlyEntityId, name: '后缀独有人物', manualFields: ['name'], source: 'manual', createdAt: NOW, updatedAt: NOW },
    },
    avatarsByEntityId: {}, identityRedirectsByEntityId: {}, deletedEntityIds: [],
    profileMaterialProgressByEntityId: { [charEntity.id]: { processedHistoryCount: 3, materialSignature: 'people-material-v1:3:0123456789abcdef', contextSignature: 'people-material-v1:3:fedcba9876543210', updatedAt: NOW } },
    createdAt: NOW, updatedAt: NOW,
  }, 0);

  const sourceBefore = chatRecords(backend.records, SOURCE);
  const callsBeforeClone = apiCalls;
  const sourceMetadata = structuredClone(activeContext.chatMetadata);

  activeContext = context('复制聊天', SOURCE, [
    user('开始'),
    assistant('公共 A'), user('继续 A'),
    assistant('公共 B'),
  ]);
  activeContext.chatMetadata = structuredClone(sourceMetadata);
  anchorSourceFloors(activeContext, sourceReachable);
  activeContext.chat[1].is_system = true;
  activeContext.chat[1].extra = { ...activeContext.chat[1].extra, kept: true, qianqianjieAutoHide: { schemaVersion: 1, chatId: SOURCE } };
  activeContext.chat[1].swipe_info = [{ extra: { swipeKept: true, qianqianjieAutoHide: { schemaVersion: 1, chatId: SOURCE } } }];
  let normalWriteAttempts = 0;
  let normalWritesInFlight = 0;
  let maxNormalWritesInFlight = 0;
  let failFirstNormalWrite = true;
  let releaseFirstBatch;
  const firstBatchReleased = new Promise(resolve => { releaseFirstBatch = resolve; });
  let fourNormalWritesStarted;
  const firstFourStarted = new Promise(resolve => { fourNormalWritesStarted = resolve; });
  let firstFailureReached;
  const firstFailure = new Promise(resolve => { firstFailureReached = resolve; });
  let releaseCheckpoint;
  const checkpointReleased = new Promise(resolve => { releaseCheckpoint = resolve; });
  let checkpointWritesStarted = 0;
  let rootWritesStarted = 0;
  let peopleWritesStarted = 0;
  let saveChatCalls = 0;
  let readbackCalls = 0;
  const targetApi = targetChatApi(activeContext);
  const branchClient = {
    async get(collection, key) { return backend.client.get(collection, key); },
    async put(collection, key, data, expectedRevision) {
      const targetCollection = collection.startsWith('chat-') && collection !== `chat-${SOURCE}`;
      const normalRecord = targetCollection && key.startsWith('v3-')
        && key !== 'v3-root' && key !== 'v3-people-workspace' && !key.startsWith('v3-checkpoint-');
      if (normalRecord) {
        const attempt = ++normalWriteAttempts;
        normalWritesInFlight += 1;
        maxNormalWritesInFlight = Math.max(maxNormalWritesInFlight, normalWritesInFlight);
        if (attempt === 4) fourNormalWritesStarted();
        try {
          if (failFirstNormalWrite && attempt === 1) {
            await firstFourStarted;
            firstFailureReached();
            throw Object.assign(new Error('测试：分支普通记录写入失败'), { status: 503, code: 'TEST_BRANCH_RECORD_FAILURE' });
          }
          if (failFirstNormalWrite && attempt <= 4) await firstBatchReleased;
          await new Promise(resolve => setTimeout(resolve, 5));
          return await backend.client.put(collection, key, data, expectedRevision);
        } finally {
          normalWritesInFlight -= 1;
        }
      }
      if (targetCollection && key.startsWith('v3-checkpoint-')) {
        checkpointWritesStarted += 1;
        await checkpointReleased;
      } else if (targetCollection && key === 'v3-root') {
        rootWritesStarted += 1;
      } else if (targetCollection && key === 'v3-people-workspace') {
        peopleWritesStarted += 1;
      }
      return backend.client.put(collection, key, data, expectedRevision);
    },
  };
  let branchReadbackAvailable = false;
  const initializeBranch = createChatBranchInitializer({
    client: branchClient,
    hostAdapter,
    now: () => new Date(NOW),
    fetchImpl: async (url, options = {}) => {
      if (url === '/api/chats/save') {
        saveChatCalls += 1;
        return targetApi.fetch(url, options);
      }
      if (url === '/api/chats/get' && targetApi.saves) readbackCalls += 1;
      if (url === '/api/chats/get' && targetApi.saves && !branchReadbackAvailable) return {
        ok: true,
        async json() {
          const payload = await (await targetApi.fetch(url, options)).json();
          return [payload[0], ...payload.slice(1).map(message => ({ ...message, extra: {} }))];
        },
      };
      return targetApi.fetch(url, options);
    },
  });
  const cloneSession = createChatSession({
    contextProvider: () => activeContext,
    identityCoordinator: createChatIdentityCoordinator({
      client: branchClient,
      listHostChats: async () => ['原聊天', '复制聊天'],
      initializeBranch,
      now: () => new Date(NOW),
    }),
  });
  const lifecycleErrors = [];
  const lifecycle = createPluginLifecycle({ session: cloneSession, getUi: () => null, logger: { warn: (...args) => lifecycleErrors.push(args) } });
  lifecycle.onChatChanged();
  await firstFailure;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(normalWriteAttempts, 4, '首个错误出现后不得继续分配普通记录');
  assert.equal(normalWritesInFlight, 3, '首个错误出现时其余三个在途写入仍受控等待');
  assert.notEqual(cloneSession.getState().status, 'error', '普通记录池必须等待已在途写入结束后才返回错误');
  assert.equal(checkpointWritesStarted, 0, '普通记录失败时不得写 checkpoint');
  assert.equal(rootWritesStarted, 0, '普通记录失败时不得提交 root');
  assert.equal(peopleWritesStarted, 0, '普通记录失败时不得复制人物工作区');
  assert.equal(saveChatCalls, 0, '普通记录失败时不得保存聊天消息');
  assert.equal(readbackCalls, 0, '普通记录失败时不得读回聊天消息');
  failFirstNormalWrite = false;
  releaseFirstBatch();
  await waitFor(() => cloneSession.getState().status === 'error', 'CHAT_CHANGED 的首次分支初始化失败未被 session 接住');
  assert.equal(cloneSession.getState().error?.code, 'TEST_BRANCH_RECORD_FAILURE');
  assert.equal(normalWritesInFlight, 0, '分支普通记录失败返回前必须等全部在途写入结束');
  const preparingBindings = [...backend.records.values()].filter(row => row.data?.state === 'preparing' && row.data?.sourceChatId === SOURCE);
  assert.equal(preparingBindings.length, 1);
  const preparedTargetId = preparingBindings[0].data.chatId;
  assert.equal(backend.records.has(`chat-${preparedTargetId}/v3-root`), false, '普通记录失败不得暴露未完成的目标图');
  assert.equal(activeContext.chatMetadata.qianqianjie.chatId, SOURCE);
  lifecycle.onChatChanged();
  await waitFor(() => checkpointWritesStarted === 1, '重入没有在普通记录完成后进入 checkpoint 写入');
  assert.equal(normalWritesInFlight, 0, 'checkpoint 开始前普通记录必须全部完成');
  assert.equal(rootWritesStarted, 0, 'checkpoint 完成前不得提交 root');
  assert.equal(peopleWritesStarted, 0, 'checkpoint 完成前不得复制人物工作区');
  assert.equal(saveChatCalls, 0, 'checkpoint 完成前不得保存聊天消息');
  assert.equal(readbackCalls, 0, 'checkpoint 完成前不得读回聊天消息');
  assert.notEqual(cloneSession.getState().status, 'ready', 'checkpoint 完成前 binding 不得进入 ready');
  releaseCheckpoint();
  await waitFor(() => cloneSession.getState().status === 'error', '消息读回失败未被 session 接住');
  assert.equal(cloneSession.getState().error?.code, 'V3_BRANCH_MESSAGE_VERIFY_FAILED');
  assert.equal(activeContext.chat[1].extra.qianqianjieAutoHide.chatId, SOURCE, '消息读回失败必须回滚外层自动隐藏标记');
  assert.equal(activeContext.chat[1].swipe_info[0].extra.qianqianjieAutoHide.chatId, SOURCE, '消息读回失败必须回滚 swipe 自动隐藏标记');
  assert.equal(rootWritesStarted, 1);
  assert.equal(peopleWritesStarted, 1);
  assert.equal(saveChatCalls, 1);
  assert.equal(readbackCalls, 1);
  assert.equal((await createFoundationStore({ client: backend.client, contextProvider: () => identity('复制聊天', preparedTargetId) }).readReachable()).status, 'ready', '消息保存失败前目标图已经按相同确定性 ID 就绪');
  branchReadbackAvailable = true;
  if (!targetApi.saves) targetApi.reloadFromContext();
  lifecycleErrors.length = 0;
  lifecycle.onChatChanged();
  await waitFor(() => cloneSession.getState().status === 'ready' || lifecycleErrors.length > 0,
    `CHAT_CHANGED 重入未完成分支初始化（${cloneSession.getState().error?.code ?? cloneSession.getState().status}）`);
  assert.equal(lifecycleErrors.length, 0, lifecycleErrors[0]?.[1]?.message ?? 'lifecycle retry failed');
  const prepared = cloneSession.getState();
  const targetChatId = prepared.identity.chatId;
  assert.equal(prepared.status, 'ready');
  assert.notEqual(targetChatId, SOURCE);
  assert.equal(targetChatId, preparedTargetId, '初始化失败重入不得产生第二个目标 ID');
  assert.ok(maxNormalWritesInFlight > 1, '普通 backing records 必须实际重叠写入');
  assert.ok(maxNormalWritesInFlight <= 4, '普通 backing records 同时最多写入 4 条');
  assert.equal(apiCalls, callsBeforeClone, '分支复制阶段不得调用 Extractor/CSE');
  assert.equal(chatRecords(backend.records, SOURCE), sourceBefore, '源聊天全部记录必须不变');
  const targetBinding = backend.records.get(`${CHAT_IDENTITY_COLLECTION}/binding-${targetChatId}`).data;
  assert.equal(targetBinding.state, 'ready');
  assert.equal(targetBinding.sourceChatId, SOURCE);

  const targetStore = createFoundationStore({ client: backend.client, contextProvider: () => identity('复制聊天', targetChatId) });
  const inherited = await targetStore.readReachable();
  assert.equal(inherited.status, 'ready');
  const targetFloorIndexes = inherited.indexes.filter(index => index.kind === 'floorOrder');
  assert.ok(targetFloorIndexes.length > 0 && targetFloorIndexes.every(index => index.chatId === targetChatId
    && index.narrativeGeneration === inherited.root.narrativeGeneration
    && index.sourceCheckpointId === inherited.checkpoint.id),
  '分支目标必须为新chat/gen建立自己的楼序索引');
  assert.notDeepEqual(targetFloorIndexes.map(index => index.id), sourceFloorIndexes.map(index => index.id),
    '分支目标不能沿用来源楼序索引key');
  assert.deepEqual(inherited.floorMemories.map(item => item.summary.effectiveSource === 'user' ? item.summary.userText : item.summary.aiText), ['人工确认的公共 A', '摘要-公共 B']);
  assert.equal(inherited.floors.length, 2);
  assert.equal(inherited.floorMemories.some(item => item.summary.aiText === '摘要-旧线 C'), false, '源后缀摘要不得进入目标');
  const replayed = await replayCurrentState({ chatId: targetChatId, narrativeGeneration: inherited.root.narrativeGeneration, baselineId: inherited.baseline.id, floors: inherited.floors, floorMemories: inherited.floorMemories, stateDeltas: inherited.stateDeltas, now: NOW });
  assert.deepEqual(inherited.currentStates[0].subjects, replayed.subjects);
  assert.deepEqual(inherited.currentStates[0].appliedDeltaIds, replayed.appliedDeltaIds);
  assert.equal(inherited.currentStates[0].subjects.find(subject => subject.subjectEntityId === inherited.baseline.characterCard.entityId).situational[0].text, '源状态-2', '目标状态必须停在分叉截点，不能携带源后缀状态');
  assert.equal(inherited.currentStates[0].subjects.find(subject => subject.subjectEntityId === inherited.baseline.characterCard.entityId).situational[0].quantification.emotions.担忧, 20, '分支保截点的量化，不借后缀30');
  const inheritedPeople = await peopleStore.read(identity('复制聊天', targetChatId));
  assert.equal(inheritedPeople.data.profilesByEntityId[charEntity.id].name, '裴晚生最新版');
  assert.deepEqual(inheritedPeople.data.profilesByEntityId[charEntity.id].manualFields, ['name']);
  assert.equal(inheritedPeople.data.profilesByEntityId[suffixOnlyEntityId], undefined);
  assert.deepEqual(inheritedPeople.data.profileMaterialProgressByEntityId, {});
  assert.equal(activeContext.chat.filter(message => message.is_user === false).every(message => !message.extra?.qqj_v3_recall_receipt), true);
  assert.equal(activeContext.chat[1].extra.qianqianjie_floor.chatId, targetChatId);
  assert.equal(activeContext.chat[1].extra.qianqianjieAutoHide.chatId, targetChatId);
  assert.equal(activeContext.chat[1].swipe_info[0].extra.qianqianjieAutoHide.chatId, targetChatId);
  assert.equal(activeContext.chat[3].extra.qianqianjie_floor.chatId, targetChatId);
  activeContext.chat.push(user('继续 B'), assistant('新线 X'), user('继续 X'), assistant('新线 pending'));
  const targetFoundation = createFoundationRuntime({ hostAdapter, store: targetStore, contextProvider: () => activeContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  const targetMemory = createV3MemoryRuntime({
    foundationRuntime: targetFoundation, store: targetStore, hostAdapter, generateAnalysisTask: generateUtilityTask, generateUtilityTask,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} },
  });
  await targetMemory.start();
  assert.equal(targetMemory.getState().rebuildStatus, 'pendingRebuild');
  assert.equal(apiCalls, callsBeforeClone, '仅检测到目标新楼未处理不得在复制阶段调模型');
  await targetMemory.startHistoricalRebuild();
  await waitFor(() => ['caughtUp', 'waitingRealtime'].includes(targetMemory.getState().rebuildStatus) && !targetMemory.getState().activeAutoMemory, '复制分支手动重建未追平');
  const target = await targetStore.readReachable();
  assert.deepEqual(target.floorMemories.map(item => item.summary.effectiveSource === 'user' ? item.summary.userText : item.summary.aiText), ['人工确认的公共 A', '摘要-公共 B', '摘要-新线 X']);
  assert.equal(chatRecords(backend.records, SOURCE), sourceBefore, '分支自行重建也不得改源数据');
  backend.records.delete(firstMemoryKey);
  backend.records.get(`chat-${SOURCE}/v3-people-workspace`).data.profilesByEntityId[charEntity.id].name = '源档后来修改';
  const detachedTarget = await targetStore.readReachable();
  const detachedPeople = await peopleStore.read(identity('复制聊天', targetChatId));
  assert.equal(detachedTarget.floorMemories[0].summary.userText, '人工确认的公共 A', '源档后续删除不能影响目标摘要');
  assert.equal(detachedPeople.data.profilesByEntityId[charEntity.id].name, '裴晚生最新版', '源档后续修改不能影响目标人物资料');
});

test('分支已有暂存记录保持相同楼对应，宿主正文变化后仍提交原目标', async () => {
  const backend = backendHarness();
  let activeContext = context('原聊天', SOURCE, [assistant('公共 A'), user('继续 A'), assistant('公共 B'), user('继续 B')]);
  backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${SOURCE}`, {
    revision: 1,
    data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: SOURCE,
      owner: { hostChatId: '原聊天', characterLocator: 'character.png', personaLocator: 'persona.png' },
      state: 'ready', sourceChatId: null, createdAt: NOW, updatedAt: NOW },
  });
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => activeContext } } });
  const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => identity('原聊天', SOURCE) });
  const sourceRuntime = createFoundationRuntime({ hostAdapter, store: sourceStore, contextProvider: () => activeContext,
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await sourceRuntime.start();
  const source = await sourceStore.readReachable();
  assert.equal(source.floors.length, 2);
  const sourceBefore = chatRecords(backend.records, SOURCE);

  activeContext = context('复制聊天', SOURCE, [assistant('公共 A'), user('继续 A'), assistant('公共 B'), user('继续 B')]);
  for (let index = 0; index < 2; index += 1) {
    activeContext.chat[index * 2].extra = { qianqianjie_floor: { schemaVersion: 1, chatId: SOURCE, floorId: source.floors[index].id } };
  }
  let targetFloorPuts = 0;
  let failPartial = true;
  const branchClient = {
    async get(collection, key) { return backend.client.get(collection, key); },
    async put(collection, key, data, expectedRevision) {
      if (failPartial && collection !== `chat-${SOURCE}` && key.startsWith('v3-floor-')) {
        targetFloorPuts += 1;
        if (targetFloorPuts === 2) throw Object.assign(new Error('测试：留下无 root 的分支半成品'), { status: 503 });
      }
      return backend.client.put(collection, key, data, expectedRevision);
    },
  };
  const targetApi = targetChatApi(activeContext);
  const initializeBranch = createChatBranchInitializer({
    client: branchClient, hostAdapter, now: () => new Date(NOW),
    fetchImpl: targetApi.fetch,
  });
  const freshTarget = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const coordinator = createChatIdentityCoordinator({
    client: branchClient,
    listHostChats: async () => ['原聊天', '复制聊天'],
    initializeBranch,
    freshUuid: () => freshTarget,
    now: () => new Date(NOW),
  });
  const session = createChatSession({ contextProvider: () => activeContext, identityCoordinator: coordinator });
  await assert.rejects(session.prepare(), error => error?.status === 503);
  const oldBinding = [...backend.records.values()].find(row => row.data?.state === 'preparing'
    && row.data?.sourceChatId === SOURCE && row.data?.owner?.hostChatId === '复制聊天');
  assert.ok(oldBinding);
  const oldTarget = oldBinding.data.chatId;
  assert.equal(backend.records.has(`chat-${oldTarget}/v3-root`), false);
  const oldFloors = new Map([...backend.records.entries()].filter(([key]) => key.startsWith(`chat-${oldTarget}/v3-floor-`))
    .map(([key, value]) => [key, structuredClone(value)]));
  assert.ok(oldFloors.size >= 1, '首次失败必须真实留下至少一个 floor 半成品');

  activeContext.chat[2].mes = activeContext.chat[2].swipes[0] = '公共 B（分支内人工编辑）';
  targetApi.reloadFromContext();
  failPartial = false;
  session.invalidate();
  const recovered = await session.prepare();
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.identity.chatId, oldTarget);
  assert.equal(activeContext.chatMetadata.qianqianjie.chatId, oldTarget);
  assert.equal(backend.records.has(`chat-${oldTarget}/v3-root`), true);
  assert.equal(backend.records.has(`${CHAT_IDENTITY_COLLECTION}/binding-${freshTarget}`), false, '不因宿主正文变化另造身份');
  for (const [key, value] of oldFloors) assert.deepEqual(backend.records.get(key), value, '旧目标已写 floor 不得覆盖');
  const inherited = await createFoundationStore({ client: backend.client, contextProvider: () => identity('复制聊天', oldTarget) }).readReachable();
  assert.equal(inherited.status, 'ready');
  assert.deepEqual(inherited.floors.map(floor => floor.id), source.floors.map(floor => floor.id), '合法源marker不因宿主正文变化截断');
  assert.equal(activeContext.chat[2].extra.qianqianjie_floor.chatId, oldTarget);
  assert.equal(backend.records.get(`${CHAT_IDENTITY_COLLECTION}/binding-${oldTarget}`).data.sourceChatId, SOURCE);
  assert.equal(backend.records.get(`${CHAT_IDENTITY_COLLECTION}/binding-${oldTarget}`).data.state, 'ready');
  assert.equal(chatRecords(backend.records, SOURCE), sourceBefore, '恢复不得修改源聊天记录');
});

test('分支 live metadata fallback 遵循宿主 JSON 保存边界', async () => {
  const liveContext = context('branch-host', SOURCE, []);
  liveContext.chatMetadata.otherPlugin = { retained: true, transient: () => 'not stored' };
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => liveContext } } });
  const initializer = createChatBranchInitializer({
    client: backendHarness().client,
    hostAdapter,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  await assert.rejects(initializer({
    raw: liveContext,
    host: { hostChatId: 'branch-host', characterAvatar: 'character.png', personaAvatar: 'persona.png' },
    sourceChatId: SOURCE,
    targetChatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  }), error => error?.code === 'V3_MESSAGE_ANCHOR_READ_FAILED');
  assert.equal(typeof liveContext.chatMetadata.otherPlugin.transient, 'function', 'live metadata只读捕获不得清洗宿主对象');
});

test('preparing分支的实际保存冲突直接报错，不创建新身份或重试', async () => {
  const freshTarget = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const owner = { hostChatId: '复制聊天', characterLocator: 'character.png', personaLocator: 'persona.png' };
  const oldTarget = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, owner.hostChatId, owner.characterLocator]);
  const preparing = {
    schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: oldTarget, owner,
    state: 'preparing', sourceChatId: SOURCE, createdAt: NOW, updatedAt: NOW,
  };
  const run = async ({ root = false, rootReadFailure = null, errorCode = 'V3_BRANCH_RECORD_CONFLICT', abort = false } = {}) => {
    const backend = backendHarness();
    backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${oldTarget}`, { revision: 1, data: structuredClone(preparing) });
    if (root) backend.records.set(`chat-${oldTarget}/v3-root`, { revision: 1, data: { occupied: true } });
    const calls = [];
    const client = rootReadFailure ? {
      async get(collection, key) {
        if (collection === `chat-${oldTarget}` && key === 'v3-root') throw Object.assign(new Error('root read failed'), { status: rootReadFailure });
        return backend.client.get(collection, key);
      },
      async put(...args) { return backend.client.put(...args); },
    } : backend.client;
    const activeContext = context(owner.hostChatId, oldTarget, []);
    const initializeBranch = async ({ sourceChatId, targetChatId }) => {
      calls.push({ sourceChatId, targetChatId });
      if (targetChatId === oldTarget) {
        if (abort) throw new DOMException('Aborted', 'AbortError');
        throw Object.assign(new Error('controlled branch failure'), { code: errorCode });
      }
    };
    const session = createChatSession({
      contextProvider: () => activeContext,
      identityCoordinator: createChatIdentityCoordinator({ client, initializeBranch, freshUuid: () => freshTarget, now: () => new Date(NOW) }),
    });
    return { backend, calls, activeContext, session };
  };

  for (const options of [{}, { root: true }, { rootReadFailure: 503 }, { errorCode: 'V3_BRANCH_FLOOR_MATCH_INVALID' }, { errorCode: 'V3_BRANCH_TARGET_MISMATCH' }, { abort: true }]) {
    const rejected = await run(options);
    await assert.rejects(rejected.session.prepare(), error => options.abort ? error?.name === 'AbortError'
      : error?.code === options.errorCode || error?.code === 'V3_BRANCH_RECORD_CONFLICT');
    assert.deepEqual(rejected.calls, [{ sourceChatId: SOURCE, targetChatId: oldTarget }]);
    assert.equal(rejected.backend.records.has(`${CHAT_IDENTITY_COLLECTION}/binding-${freshTarget}`), false, JSON.stringify(options));
    assert.equal(rejected.activeContext.chatMetadata.qianqianjie.chatId, oldTarget, JSON.stringify(options));
  }
});

test('源 root 不存在时仍清理副本携带的旧 marker/receipt，并以同一独立身份幂等打开', async () => {
  const backend = backendHarness();
  backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${SOURCE}`, {
    revision: 1,
    data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: SOURCE,
      owner: { hostChatId: '空源原聊天', characterLocator: 'character.png', personaLocator: 'persona.png' },
      state: 'ready', sourceChatId: null, createdAt: NOW, updatedAt: NOW },
  });
  const oldFloorId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const copied = assistant('尚无后端记忆的旧消息');
  copied.extra = { kept: true, qianqianjie_floor: { schemaVersion: 1, chatId: SOURCE, floorId: oldFloorId }, qqj_v3_recall_receipt: { old: true } };
  copied.swipe_info = [{ extra: { keptSwipe: true, qianqianjie_floor: { schemaVersion: 1, chatId: SOURCE, floorId: oldFloorId }, qqj_v3_recall_receipt: { old: true } } }];
  const activeContext = context('空源副本', SOURCE, [copied]);
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => activeContext } } });
  const initializer = createChatBranchInitializer({
    client: backend.client, hostAdapter, now: () => new Date(NOW),
    fetchImpl: targetChatApi(activeContext).fetch,
  });
  const coordinator = createChatIdentityCoordinator({ client: backend.client, listHostChats: async () => ['空源原聊天', '空源副本'], initializeBranch: initializer, now: () => new Date(NOW) });
  const session = createChatSession({ contextProvider: () => activeContext, identityCoordinator: coordinator });
  const first = await session.prepare();
  assert.equal(first.status, 'ready');
  assert.notEqual(first.identity.chatId, SOURCE);
  assert.deepEqual(copied.extra, { kept: true });
  assert.deepEqual(copied.swipe_info[0].extra, { keptSwipe: true });
  assert.equal(backend.records.has(`chat-${first.identity.chatId}/v3-root`), false);
  session.invalidate();
  assert.equal((await session.prepare()).identity.chatId, first.identity.chatId);
});

test('无binding且无文件归属的旧ID沿用，不凭正文或打开顺序猜分支', async () => {
  const openInOrder = async order => {
    const backend = backendHarness();
    const body = [user('开始'), assistant('公共 A'), user('继续 A'), assistant('公共 B'), user('继续 B'), assistant('pending')];
    const legacyHost = context('旧 root 建造宿主', SOURCE, body);
    const sourceAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => legacyHost } } });
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => identity('旧 root 建造宿主', SOURCE) });
    await createFoundationRuntime({ hostAdapter: sourceAdapter, store: sourceStore, contextProvider: () => legacyHost, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } }).start();
    const legacyBefore = chatRecords(backend.records, SOURCE);
    const hosts = {
      source: context('原聊天', SOURCE, body),
      clone: context('复制聊天', SOURCE, body),
    };
    const ids = {};
    for (const name of order) {
      const session = createChatSession({
        contextProvider: () => hosts[name],
        identityCoordinator: createChatIdentityCoordinator({ client: backend.client, now: () => new Date(NOW) }),
      });
      ids[name] = (await session.prepare()).identity.chatId;
    }
    assert.equal(ids.source, SOURCE);
    assert.equal(ids.clone, SOURCE);
    assert.equal(backend.records.has(`${CHAT_IDENTITY_COLLECTION}/binding-${SOURCE}`), false, '旧 ID 不得被任何宿主认领');
    assert.equal(backend.records.has(`chat-${SOURCE}/v3-root`), true, '原有root保持原归属');
    assert.equal(chatRecords(backend.records, SOURCE), legacyBefore, '旧 root 与其可达记录必须逐字不变');
    return ids;
  };
  const cloneFirst = await openInOrder(['clone', 'source']);
  const sourceFirst = await openInOrder(['source', 'clone']);
  assert.deepEqual(sourceFirst, cloneFirst, '无归属证据时不按打开顺序重编号');
});

test('分支实际入口接纳单回复及多回复仅缺info的宿主补齐，live镜像重绑且保存原文件结构', async () => {
  for (const multi of [false, true]) {
    const backend = backendHarness(), sourceContext = context('hydration-source', SOURCE, [assistant('共同正文。'), user('继续')]);
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(sourceContext.chatId, SOURCE) });
    const sourceAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => sourceContext } } });
    const source = createFoundationRuntime({ store: sourceStore, hostAdapter: sourceAdapter, contextProvider: () => sourceContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await source.start()).status, 'ready'); const floor = (await sourceStore.readReachable()).floors[0];
    const fileMessage = { is_user: false, is_system: false, mes: '共同正文。', extra: { otherPlugin: { retained: true }, qianqianjie_floor: { schemaVersion: 1, chatId: SOURCE, floorId: floor.id } } };
    if (multi) { fileMessage.swipes = [fileMessage.mes, '未选回复。']; fileMessage.swipe_id = 0; }
    const target = context('hydration-target', SOURCE, [structuredClone(fileMessage)]), api = targetChatApi(target);
    const selected = target.chat[0]; selected.swipes ??= [selected.mes]; selected.swipe_id ??= 0;
    selected.swipe_info = selected.swipes.map((_, index) => ({ extra: index === 0 ? { ...structuredClone(selected.extra), otherSwipe: '保留' } : { otherSwipe: '未选保留' } }));
    const adapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => target } } });
    const initialize = createChatBranchInitializer({ client: backend.client, hostAdapter: adapter, fetchImpl: api.fetch, now: () => new Date(NOW) });
    const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const result = await initialize({ raw: target, host: { hostChatId: target.chatId, characterAvatar: 'character.png', personaAvatar: 'persona.png' }, sourceChatId: SOURCE, targetChatId: targetId });
    assert.equal(result.inheritedFloors, 1); assert.equal(api.saves, 1);
    assert.equal(selected.extra.qianqianjie_floor.chatId, targetId); assert.equal(selected.swipe_info[0].extra.qianqianjie_floor.chatId, targetId);
    assert.deepEqual(selected.extra.otherPlugin, { retained: true }); assert.equal(selected.swipe_info[0].extra.otherSwipe, '保留');
    if (multi) assert.deepEqual(selected.swipe_info[1].extra, { otherSwipe: '未选保留' });
    const saved = (await api.fetch('/api/chats/get')).json(); const persisted = (await saved)[1];
    assert.deepEqual(persisted.swipes, fileMessage.swipes); assert.equal(persisted.swipe_info, undefined);
    assert.deepEqual(persisted.extra.otherPlugin, fileMessage.extra.otherPlugin);
  }
});


test('文件身份：ST和Luker分支及Checkpoint经真实initializer继承，已准备重开零目录零全文', async () => {
  const costs = [];
  for (const hostName of ['SillyTavern', 'Luker']) for (const kind of ['Branch', 'Checkpoint']) for (const captureShape of ['current', 'stale', 'legacy', 'preparing']) {
    const staleCapture = captureShape === 'stale';
    const backend = backendHarness(), sourceContext = context('父文件', SOURCE, [assistant('中性共同正文。'), user('继续')]);
    sourceContext.chatMetadata.qianqianjie.file = { characterLocator: 'character.png', hostChatId: sourceContext.chatId };
    const sourceStore = createFoundationStore({ client: backend.client, contextProvider: () => identity(sourceContext.chatId, SOURCE) });
    const sourceAdapter = createHostAdapter({ globalRef: { [hostName]: { getContext: () => sourceContext } } });
    const sourceFoundation = createFoundationRuntime({ store: sourceStore, hostAdapter: sourceAdapter, contextProvider: () => sourceContext, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    assert.equal((await sourceFoundation.start()).status, 'ready');
    anchorSourceFloors(sourceContext, await sourceStore.readReachable());
    const raw = context(`父文件 - ${kind} #1`, SOURCE, [structuredClone(sourceContext.chat[0])]);
    raw.chatMetadata = { ...structuredClone(sourceContext.chatMetadata), main_chat: sourceContext.chatId };
    if (captureShape === 'legacy') {
      delete raw.chatMetadata.qianqianjie.file;
      backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${SOURCE}`, { revision: 1, data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: SOURCE,
        owner: { hostChatId: sourceContext.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' }, state: 'ready', sourceChatId: null, createdAt: NOW, updatedAt: NOW } });
    }
    if (captureShape === 'preparing') {
      const pendingId = await deterministicUuid(['qqj-chat-independent-v2', SOURCE, raw.chatId, 'character.png']);
      raw.chatMetadata.qianqianjie = { schemaVersion: 2, chatId: pendingId };
      backend.records.set(`${CHAT_IDENTITY_COLLECTION}/binding-${pendingId}`, { revision: 1, data: { schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: pendingId,
        owner: { hostChatId: raw.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' }, state: 'preparing', sourceChatId: SOURCE, createdAt: NOW, updatedAt: NOW } });
    }
    const api = targetChatApi(raw); let reads = 0, captures = 0;
    const fetchImpl = async (...args) => { if (args[0] === '/api/chats/get') reads++; return api.fetch(...args); };
    if (staleCapture) raw.chatMetadata.qianqianjie = { schemaVersion: 1, chatId: '64334d9f-1111-4111-8111-111111111111' };
    const adapter = createHostAdapter({ globalRef: { [hostName]: { getContext: () => raw } } });
    const initializer = createChatBranchInitializer({ client: backend.client, hostAdapter: adapter, now: () => new Date(NOW), fetchImpl });
    const createSession = () => createChatSession({ contextProvider: () => raw, captureTaskInputs: ({ host }) => {
      captures++; return { target: captureTargetChatDescriptor(adapter.snapshot(), { ...identity(raw.chatId, SOURCE) }), chat: structuredClone(raw.chat), chatMetadata: structuredClone(raw.chatMetadata), sanitizerOptions: {} };
    }, identityCoordinator: createChatIdentityCoordinator({ client: backend.client, initializeBranch: initializer, now: () => new Date(NOW),
      listHostChats: async () => [sourceContext.chatId, raw.chatId], readTargetFile: () => readTargetChatFile({ hostChatId: raw.chatId, characterName: raw.name2, avatarUrl: 'character.png' }, { fetchImpl }) }) });
    const session = createSession(), result = await session.prepare();
    assert.equal(result.status, 'ready'); assert.notEqual(result.identity.chatId, SOURCE); assert.equal(session.identity().chatId, result.identity.chatId);
    const inherited = await createFoundationStore({ client: backend.client, contextProvider: () => identity(raw.chatId, result.identity.chatId) }).readReachable();
    assert.equal(inherited.floors.length, 1); assert.equal(reads, 3, '固定首读复用于initializer，没有新增全文GET'); assert.equal(captures, 1); assert.equal(api.saves, 1);
    assert.deepEqual(raw.chatMetadata.qianqianjie.file, { characterLocator: 'character.png', hostChatId: raw.chatId });
    const before = backend.calls.length; await createSession().prepare();
    assert.equal(backend.calls.length, before); assert.equal(reads, 3); assert.equal(captures, 1); assert.equal(api.saves, 1);
    costs.push({ host: hostName, kind, captureShape, chatGets: reads, chatSaves: api.saves, fullCaptures: captures, reopenBindingIo: 0, reopenChatGets: 0, reopenFullCaptures: 0 });
  }
  console.log(JSON.stringify({ fileIdentityBranchCosts: costs }));
});

test('普通分支在异步读档前固定源历法，后续切聊仍只保存原目标历法', async () => {
  const h = await sourceWithUnmarkedGaps({ gaps: [], count: 1 });
  const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const raw = context('calendar-copy', SOURCE, structuredClone(h.raw.chat));
  const sourceBefore = chatRecords(h.backend.records, SOURCE);
  const adapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => raw } } });
  const api = targetChatApi(raw);
  const calendar = { months: 4, prefix: '源历' }, saved = [];
  let moved = false;
  const initialize = createChatBranchInitializer({ client: h.backend.client, hostAdapter: adapter, now: () => new Date(NOW),
    captureCalendar: id => { assert.equal(id, SOURCE); return calendar; },
    persistCalendar: async (id, value) => { saved.push([id, value]); },
    fetchImpl: async (...args) => {
      if (!moved) { moved = true; calendar.months = 12; calendar.prefix = '后来聊天历'; raw.chatId = 'later-chat'; }
      return api.fetch(...args);
    },
  });
  const result = await initialize({ raw, host: { hostChatId: 'calendar-copy', characterAvatar: 'character.png', personaAvatar: 'persona.png' },
    sourceChatId: SOURCE, targetChatId: targetId });
  assert.equal(result.status, 'inherited');
  assert.deepEqual(saved, [[targetId, { months: 4, prefix: '源历' }]]);
  assert.equal(chatRecords(h.backend.records, SOURCE), sourceBefore);
  assert.equal(h.modelCalls, 0);
});

test('普通分支历法保存失败不发布目标文件或live身份，暂存图不回写源', async () => {
  const h = await sourceWithUnmarkedGaps({ gaps: [], count: 1 });
  const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const raw = context('calendar-save-failure', SOURCE, structuredClone(h.raw.chat));
  const sourceBefore = chatRecords(h.backend.records, SOURCE), liveBefore = structuredClone(raw.chatMetadata);
  const adapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => raw } } });
  const api = targetChatApi(raw), fileBefore = api.persistedHeader;
  let calendarWrites = 0;
  const initialize = createChatBranchInitializer({ client: h.backend.client, hostAdapter: adapter, now: () => new Date(NOW),
    captureCalendar: () => ({ months: 4, prefix: '源历' }),
    persistCalendar: (id, value) => {
      calendarWrites++;
      assert.equal(id, targetId); assert.deepEqual(value, { months: 4, prefix: '源历' });
      throw new Error('calendar save rejected');
    }, fetchImpl: api.fetch,
  });
  await assert.rejects(initialize({ raw,
    host: { hostChatId: raw.chatId, characterAvatar: 'character.png', personaAvatar: 'persona.png' },
    sourceChatId: SOURCE, targetChatId: targetId }), /calendar save rejected/);
  assert.equal(calendarWrites, 1);
  assert.equal(api.saves, 0);
  assert.deepEqual(api.persistedHeader, fileBefore);
  assert.deepEqual(raw.chatMetadata, liveBefore);
  assert.equal(chatRecords(h.backend.records, SOURCE), sourceBefore);
  assert.equal(h.modelCalls, 0);
});

// The protocol transport and the IndexedDB harness retain real envelope witnesses;
// cache hits must avoid authoritative floor/summary reads, not just pass a constructor option.
function branchIoTransport(backend, { generations = true } = {}) {
  const requests = [], ids = new Map();
  const envelope = (collection, key, value) => {
    if (!generations) return value;
    const id = `${collection}/${key}`;
    if (!ids.has(id)) ids.set(id, crypto.randomUUID());
    return { ...value, generationId: ids.get(id) };
  };
  const fetchImpl = async (url, options = {}) => {
    const path = url.split('/v1/')[1].split('/').map(decodeURIComponent), body = options.body ? JSON.parse(options.body) : {};
    const collection = path[2], key = path[3];
    requests.push({ method: options.method ?? 'GET', kind: path[0], collection, key,
      recordIds: body.recordIds ?? body.records?.map(item => item.recordId) ?? [], bytes: Buffer.byteLength(options.body ?? '') });
    try {
      if (path[0] === 'health') return Response.json({ ok: true, api: { current: 1, supported: [1] }, capabilities: { records: true, optimisticRevision: true, recordBatchRead: true, recordBatchWrite: true } });
      const get = async id => envelope(collection, id, await backend.client.get(collection, id));
      const put = async item => envelope(collection, item.recordId, await backend.client.put(collection, item.recordId, item.data, item.expectedRevision));
      if (path[0] === 'record-batch') return Response.json(await Promise.all((body.recordIds ?? body.records).map(async item => {
        const recordId = typeof item === 'string' ? item : item.recordId;
        try { return { recordId, status: 200, envelope: typeof item === 'string' ? await get(item) : await put(item) }; }
        catch (error) { return { recordId, status: error.status, error: 'not_found', message: 'Record unavailable' }; }
      })));
      return Response.json(options.method === 'PUT' ? await put({ recordId: key, data: body.data, expectedRevision: body.expectedRevision }) : await get(key));
    } catch (error) { return Response.json({}, { status: error.status ?? 500 }); }
  };
  return { client: createBackendClient({ fetchImpl }), requests, freshClient: () => createBackendClient({ fetchImpl }) };
}

test('普通分支暖源和复制后首次准备命中正式核心缓存，人工摘要与独立归属保持', async t => {
  for (const mode of ['native', 'luker', 'corrupt', 'publishFailure', 'disabled', 'oldEnvelope']) await t.test(mode, async () => {
    const hostKind = mode === 'luker' ? 'Luker' : 'SillyTavern';
    const h = await sourceWithUnmarkedGaps({ gaps: [], count: 64, hostKind });
    const manual = h.backend.records.get(`chat-${SOURCE}/v3-floor-memory-${h.source.floorMemories[0].id}`);
    manual.data.summary = { ...manual.data.summary, userText: '人工确认：钥匙在袖中，勿改。', effectiveSource: 'user', revisionNote: '分支前手改' };
    let transport = branchIoTransport(h.backend, { generations: mode !== 'oldEnvelope' });
    const idb = localForageHarness();
    const cache = createIndexedDbCoreRecordCache({ localForage: idb.localForage,
      indexedDBProvider: () => idb.indexedDB, keyRangeProvider: () => idb.keyRange,
      accountHandleProvider: () => 'branch-test', originProvider: () => 'https://tavern.invalid' });
    const selectedCache = mode === 'disabled' ? null : cache;
    const sourceIdentity = identity(h.raw.chatId, SOURCE);
    const source = await createFoundationStore({ client: transport.client, contextProvider: () => sourceIdentity, coreRecordCache: selectedCache }).readReachable();
    if (!['disabled', 'oldEnvelope'].includes(mode)) {
      const rootEnvelope = await transport.client.get(`chat-${SOURCE}`, 'v3-root');
      const witness = { formatVersion: 1, generationId: rootEnvelope.generationId, revision: rootEnvelope.revision,
        headCheckpointId: source.root.headCheckpointId, narrativeGeneration: source.root.narrativeGeneration, sourceSnapshotFingerprint: source.root.sourceSnapshotFingerprint };
      const scope = await cache.scopeFor(sourceIdentity);
      let manifest;
      for (let attempt = 0; attempt < 200 && !manifest; attempt++) { manifest = await cache.readManifest(scope, witness); if (!manifest) await new Promise(resolve => setImmediate(resolve)); }
      assert.ok(manifest, '先经真实store冷读发布源缓存');
    }
    if (mode === 'corrupt') {
      const key = [...idb.data.keys()].find(key => key.startsWith('r:') && key.endsWith(encodeURIComponent(`v3-floor-memory-${source.floorMemories[0].id}`)));
      assert.ok(key); idb.data.get(key).envelope.data.summary.userText = '坏缓存旧值';
    }
    transport.client = transport.freshClient();
    const suppliedCache = mode === 'publishFailure' ? { ...cache, publish: async () => { throw new Error('injected cache publish failure'); } } : selectedCache;
    const targetId = await deterministicUuid(['branch-io-target', mode]);
    const raw = context(`branch-io-${mode}`, SOURCE, structuredClone(h.raw.chat));
    const adapter = createHostAdapter({ globalRef: { [hostKind]: { getContext: () => raw } } }), api = targetChatApi(raw);
    let providerCalls = 0;
    const initialize = createChatBranchInitializer({ client: transport.client, hostAdapter: adapter, fetchImpl: api.fetch,
      coreRecordCacheProvider: () => { providerCalls++; return suppliedCache; }, now: () => new Date(NOW) });
    assert.equal(providerCalls, 0, '构造时不能读取index后声明的缓存');
    const before = chatRecords(h.backend.records, SOURCE), hitsBefore = cache.getStats().hits;
    transport.requests.length = 0; h.backend.calls.length = 0;
    const result = await initialize({ raw, host: { hostChatId: raw.chatId, characterAvatar: 'character.png', personaAvatar: 'persona.png' }, sourceChatId: SOURCE, targetChatId: targetId });
    assert.equal(result.inheritedFloors, 64);
    const sourceReads = h.backend.calls.filter(([method, collection, key]) => method === 'get' && collection === `chat-${SOURCE}` && /^v3-floor-(?:memory-)?/u.test(key));
    const branchRequests = structuredClone(transport.requests);
    assert.ok(branchRequests.some(item => item.kind === 'record-batch' && item.method === 'PUT'), '新client即便暖源零批读也必须保批写收益');
    if (!['disabled', 'oldEnvelope'].includes(mode)) {
      assert.equal(providerCalls, 1);
      assert.ok(cache.getStats().hits > hitsBefore, '分支实际从IndexedDB命中源图');
      assert.equal(sourceReads.length, mode === 'corrupt' ? 1 : 0, '健康正文与摘要不回源，坏片单独回源');
    } else assert.equal(sourceReads.length, 128, '关闭或旧envelope沿原后端回落');
    assert.equal(chatRecords(h.backend.records, SOURCE), before);
    const targetIdentity = identity(raw.chatId, targetId);
    const targetStore = createFoundationStore({ client: transport.client, contextProvider: () => targetIdentity, coreRecordCache: selectedCache });
    const foundation = createFoundationRuntime({ store: targetStore, hostAdapter: adapter, contextProvider: () => raw,
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    transport.requests.length = 0; h.backend.calls.length = 0;
    assert.equal((await foundation.start()).status, 'ready');
    const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store: targetStore, hostAdapter: adapter,
      generateAnalysisTask: h.noModel, generateUtilityTask: h.noModel, automationSettings: () => ({ enabled: false, batchSize: 1 }), logger: { warn() {} } });
    await memory.start();
    const target = foundation.getReachable();
    const targetReads = h.backend.calls.filter(([method, collection, key]) => method === 'get' && collection === `chat-${targetId}` && /^v3-floor-(?:memory-)?/u.test(key));
    assert.equal(targetReads.length, ['disabled', 'oldEnvelope', 'publishFailure'].includes(mode) ? 128 : 0, '正常首次准备沿根见证命中刚提交缓存；不可用正常回源');
    assert.deepEqual(target.floorMemories.map(({ chatId, narrativeGeneration, ...item }) => item), source.floorMemories.map(({ chatId, narrativeGeneration, ...item }) => item));
    assert.deepEqual(target.floors.map(item => item.content), source.floors.map(item => item.content));
    assert.equal(target.root.chatId, targetId); assert.equal(target.floorMemories[0].summary.userText, '人工确认：钥匙在袖中，勿改。');
    assert.equal(h.modelCalls, 0);
    console.log(JSON.stringify({ branchCacheFixture: { mode, floors: 64, summaries: 64, sourceContentReads: sourceReads.length,
      branchBatchReads: branchRequests.filter(item => item.kind === 'record-batch' && item.method === 'POST').length,
      branchBatchWrites: branchRequests.filter(item => item.kind === 'record-batch' && item.method === 'PUT').length,
      firstPrepareContentReads: targetReads.length, firstPrepareRequests: transport.requests.length, modelRequests: h.modelCalls } }));
  });
});

test('搬家暖源使用新client仍批写，目标首次正常准备不再读取整图', async () => {
  const h = await sourceWithUnmarkedGaps({ gaps: [], count: 64 });
  h.backend.records.get(`chat-${SOURCE}/v3-floor-memory-${h.source.floorMemories[0].id}`).data.summary = {
    ...h.source.floorMemories[0].summary, userText: '人工搬家原文：钥匙留在袖中。', effectiveSource: 'user', revisionNote: '人工修订' };
  const transport = branchIoTransport(h.backend), idb = localForageHarness();
  const cache = createIndexedDbCoreRecordCache({ localForage: idb.localForage, indexedDBProvider: () => idb.indexedDB,
    keyRangeProvider: () => idb.keyRange, accountHandleProvider: () => 'migration-test', originProvider: () => 'https://tavern.invalid' });
  const sourceIdentity = identity(h.raw.chatId, SOURCE);
  const source = await createFoundationStore({ client: transport.client, contextProvider: () => sourceIdentity, coreRecordCache: cache }).readReachable({ mode: 'runtime' });
  const rootEnvelope = await transport.client.get(`chat-${SOURCE}`, 'v3-root');
  const witness = { formatVersion: 1, generationId: rootEnvelope.generationId, revision: rootEnvelope.revision,
    headCheckpointId: source.root.headCheckpointId, narrativeGeneration: source.root.narrativeGeneration, sourceSnapshotFingerprint: source.root.sourceSnapshotFingerprint };
  const scope = await cache.scopeFor(sourceIdentity);
  let manifest;
  for (let attempt = 0; attempt < 200 && !manifest; attempt++) { manifest = await cache.readManifest(scope, witness); if (!manifest) await new Promise(resolve => setImmediate(resolve)); }
  assert.ok(manifest);
  transport.client = transport.freshClient();
  const files = new Map();
  const migration = createChatMemoryMigration({ client: transport.client, session: { identity: () => sourceIdentity }, hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.raw } } }),
    sourceStoreForIdentity: owner => createFoundationStore({ client: transport.client, contextProvider: () => owner, coreRecordCache: cache }),
    listHostChats: async () => [], freshUuid: uuidFactory(), now: () => new Date(NOW), fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body);
      if (url.endsWith('/api/chats/save')) { files.set(body.file_name, structuredClone(body.chat)); return Response.json({}); }
      if (url.endsWith('/api/chats/get')) return files.has(body.file_name) ? Response.json(files.get(body.file_name)) : Response.json({}, { status: 404 });
      assert.fail(`unexpected host operation: ${url}`);
    } });
  const before = chatRecords(h.backend.records, SOURCE);
  transport.requests.length = 0; h.backend.calls.length = 0;
  const result = await migration.migrateCurrent(); assert.equal(result.status, 'completed');
  const sourceReads = h.backend.calls.filter(([method, collection, key]) => method === 'get' && collection === `chat-${SOURCE}` && key.startsWith('v3-floor-'));
  assert.equal(sourceReads.length, 0);
  const batchRequests = transport.requests.filter(item => item.kind === 'record-batch' && item.method === 'PUT');
  assert.ok(batchRequests.length > 0, '新client暖源零批读后仍协商到批写能力');
  assert.equal(transport.requests.filter(item => item.kind === 'health').length, 1);
  assert.equal(transport.requests.some(item => item.kind === 'record-batch' && item.method === 'POST'), false);
  assert.equal(chatRecords(h.backend.records, SOURCE), before);
  const [header, ...messages] = files.get(result.hostChatId);
  const raw = context(result.hostChatId, result.chatId, messages); raw.chatMetadata = header.chat_metadata;
  const adapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => raw } } });
  const store = createFoundationStore({ client: transport.client, contextProvider: () => identity(raw.chatId, result.chatId), coreRecordCache: cache });
  const foundation = createFoundationRuntime({ hostAdapter: adapter, store, contextProvider: () => raw, newUuid: uuidFactory(), now: () => new Date(NOW), logger: { warn() {} } });
  transport.requests.length = 0; h.backend.calls.length = 0;
  assert.equal((await foundation.start()).status, 'ready');
  const target = foundation.getReachable();
  const targetReads = h.backend.calls.filter(([method, collection, key]) => method === 'get' && collection === `chat-${result.chatId}` && key.startsWith('v3-floor-'));
  assert.equal(targetReads.length, 0);
  assert.equal(target.floors.length, 65); assert.equal(target.floorMemories.length, 65);
  assert.equal(migrationPartition(target).frozenFloorIds.size, 64);
  assert.deepEqual(target.floorMemories.slice(0, 64).map(({ chatId, narrativeGeneration, ...item }) => item), source.floorMemories.map(({ chatId, narrativeGeneration, ...item }) => item));
  assert.equal(target.floorMemories[0].summary.userText, '人工搬家原文：钥匙留在袖中。');
  assert.equal(h.modelCalls, 0);
  console.log(JSON.stringify({ migrationWarmCacheFixture: { frozenFloors: 64, liveFloors: 1, summaries: 65, sourceContentReads: sourceReads.length,
    batchWriteRequests: batchRequests.length, firstPrepareContentReads: targetReads.length, firstPrepareRequests: transport.requests.length, modelRequests: h.modelCalls } }));
});
