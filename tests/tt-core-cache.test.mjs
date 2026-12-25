import test from 'node:test';
import { createTtTiming } from '../src/tt-timing.js';
import { sha256 } from '../src/identity.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { persistMessageFloorAnchors } from '../src/v3/message-floor-anchor.js';
import { reviewedCsePacket } from './helpers/reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { createTauriBackendFetch } from '../src/tauri-backend.js';
import { createBackendClient } from '../src/backend-client.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createIndexedDbCoreRecordCache } from '../src/v3/indexeddb-core-cache.js';
import { createChatSession } from '../src/chat-session.js';
import { createMemoryTransfer } from '../src/memory-transfer.js';
import { EXTRACTOR_SYSTEM_PROMPT } from '../src/v3/extractor.js';
import { localForageHarness } from './helpers/indexeddb-harness.mjs';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = '2026-10-28T00:00:00.000Z';
const coreTypes = ['floor', 'floorMemory', 'entity', 'stateDelta', 'index'];
const nativeJson = value => Array.isArray(value) ? value.map(nativeJson) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, nativeJson(value[key])])) : value;
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(writePages = true) {
  const slots = new Map(), nativeReads = [];
  const slotKey = ({ namespace, table = 'main', key }) => `${namespace}/${table}/${key}`;
  const native = {
    async tryGetJson(options) {
      const value = slots.get(slotKey(options));
      nativeReads.push(value?.rows ? 'page' : value?.serialized ? JSON.parse(value.serialized).current?.data?.recordType ?? 'aux' : 'missing');
      return value ? { found: true, value: structuredClone(value) } : { found: false };
    },
    async setJson(options) { slots.set(slotKey(options), nativeJson(options.value)); },
    async deleteJson(options) { slots.delete(slotKey(options)); },
    async listKeys({ namespace, table }) { const prefix = `${namespace}/${table}/`; return [...slots.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)); },
    async listTables({ namespace }) { return [...new Set([...slots.keys()].filter(key => key.startsWith(`${namespace}/`)).map(key => key.split('/')[1]))]; },
  };
  const globalRef = { crypto: globalThis.crypto, __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store: native } } } };
  const makeClient = () => createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef, writePages }) });
  const client = makeClient(), idb = localForageHarness();
  // TT v2.2.0 src/scripts/user.js supplies this default itself, even before /api/users/me.
  const getCurrentUserHandle = () => 'default-user';
  const location = { origin: 'tauri://localhost' };
  const makeCache = (source = idb) => createIndexedDbCoreRecordCache({ localForage: source.localForage,
    indexedDBProvider: () => source.indexedDB, keyRangeProvider: () => source.keyRange,
    accountHandleProvider: getCurrentUserHandle, originProvider: () => location.origin });
  const chat = [{ is_user: true, mes: '开始', send_date: NOW }];
  for (let index = 0; index < 24; index++) chat.push(
    { is_user: false, is_system: false, mes: `第${index + 1}楼，守门人把钥匙放进木盒。`, swipes: [`第${index + 1}楼，守门人把钥匙放进木盒。`], swipe_id: 0 },
    { is_user: true, mes: `继续${index}`, send_date: new Date(Date.parse(NOW) + (index + 1) * 1000).toISOString() });
  const context = { name1: '访客', name2: '守门人', characterId: 0, groupId: null, chatId: 'cache-chat',
    characters: [{ avatar: 'character.png', name: '守门人', data: { description: '负责保管钥匙。' } }],
    userAvatar: 'persona.png', powerUserSettings: { persona_description: '前来取钥匙的访客。' },
    chatMetadata: { qianqianjie: { schemaVersion: 2, chatId: CHAT } }, chat,
    async saveMetadata() {}, async saveChat() { return true; }, getRequestHeaders() { return {}; } };
  const identity = () => ({ hostChatId: context.chatId, chatId: context.chatMetadata.qianqianjie.chatId,
    characterLocator: 'character.png', personaLocator: 'persona.png' });
  const host = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => context } } });
  const makeRuntime = (cache, transport = makeClient()) => {
    const store = createFoundationStore({ client: transport, contextProvider: identity, coreRecordCache: cache });
    const foundation = createFoundationRuntime({ hostAdapter: host, store, contextProvider: () => context,
      newUuid: () => crypto.randomUUID(), now: () => new Date(NOW), logger: { warn() {} } });
    return { store, foundation };
  };
  const seeded = makeRuntime(null, client);
  const initial = await seeded.foundation.start();
  assert.equal(initial.status, 'ready', JSON.stringify(initial.lastError));
  const memory = createV3MemoryRuntime({ foundationRuntime: seeded.foundation, store: seeded.store, hostAdapter: host,
    automationSettings: () => ({ enabled: false, batchSize: 1 }), newUuid: () => crypto.randomUUID(),
    now: () => new Date(NOW), logger: { warn() {} },
    generateUtilityTask: async options => ({ jsonData: options.systemPrompt === EXTRACTOR_SYSTEM_PROMPT
      ? { summary: '钥匙在木盒里。' } : reviewedCsePacket(options) }),
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }) });
  await memory.start();
  await memory.extractFloor(memory.getState().floors[0].floorId, { analyzeState: false });
  await memory.analyzeNextState();
  const cache = makeCache();
  const settleCache = async (graph, currentCache = cache) => {
    const envelope = await client.get(`chat-${graph.root.chatId}`, 'v3-root');
    const witness = { formatVersion: 1, generationId: envelope.generationId, revision: envelope.revision,
      headCheckpointId: graph.root.headCheckpointId, narrativeGeneration: graph.root.narrativeGeneration,
      sourceSnapshotFingerprint: graph.root.sourceSnapshotFingerprint };
    const scope = await currentCache.scopeFor({ chatId: graph.root.chatId });
    assert.ok(scope, '宿主现成账户和origin必须形成非空scope');
    for (let count = 0; count < 200; count++) { if (await currentCache.readManifest(scope, witness)) return; await tick(); }
    assert.fail('正式图读取后未发布缓存manifest');
  };
  const reopen = () => makeRuntime(null, createBackendClient({ fetchImpl: createTauriBackendFetch({
    globalRef: { ...globalRef, __TAURITAVERN__: { api: { extension: { store: { ...native } } } } },
  }) }));
  return { native, client, idb, nativeReads, context, identity, host, memory, makeCache, makeRuntime, cache, settleCache, reopen, slots };
}

test('TT 旧散文件升级后编辑一条摘要，重新打开保留原楼层、其他记忆和人物状态', async () => {
  const f = await fixture(false);
  const before = structuredClone(f.slots);
  const next = f.reopen();
  await next.foundation.inspect('upgrade');
  const previous = next.foundation.getReachable();
  assert.equal(previous.floors.length, 24);
  assert.deepEqual(f.slots, before);
  const memory = createV3MemoryRuntime({ foundationRuntime: next.foundation, store: next.store, hostAdapter: f.host,
    generateAnalysisTask: async () => assert.fail('手动编辑不能调用模型'),
    generateUtilityTask: async () => assert.fail('手动编辑不能调用模型'),
    automationSettings: () => ({ enabled: false }), newUuid: () => crypto.randomUUID(), logger: { warn() {} } });
  await memory.start();
  const floorId = memory.getState().floors[0].floorId;
  await memory.editSummary(floorId, '升级后补记：钥匙在木盒里。');
  const cold = f.reopen();
  await cold.foundation.inspect('edited');
  const edited = cold.foundation.getReachable();
  assert.equal(edited.status, 'ready');
  assert.deepEqual(edited.floors, previous.floors);
  const stateContent = ({ id, createdAt, updatedAt, supersedes, ...content }) => content;
  assert.deepEqual(edited.currentStates.map(stateContent), previous.currentStates.map(stateContent));
  // 仅编辑摘要时沿用已核验的当前状态，不重新生成等价记录。
  assert.deepEqual(edited.currentStates, previous.currentStates);
  assert.deepEqual(edited.floorMemories.filter(m => m.floorId !== floorId), previous.floorMemories.filter(m => m.floorId !== floorId));
  assert.equal(edited.floorMemories.find(m => m.floorId === floorId).summary.userText, '升级后补记：钥匙在木盒里。');
  assert.ok([...f.slots.keys()].some(key => key.includes('/w-')));
  const changed = [...before].filter(([key, value]) => JSON.stringify(f.slots.get(key)) !== JSON.stringify(value));
  assert.deepEqual(changed.map(([, v]) => JSON.parse(v.serialized).recordId), ['v3-root']);
});

test('TT 自动合并页的冷热读取与关闭缓存时的完整记忆图一致', async t => {
  const f = await fixture();
  f.nativeReads.length = 0;
  const cold = f.makeRuntime(f.cache); await cold.foundation.inspect('cold');
  const graph = cold.foundation.getReachable(), coldReads = f.nativeReads.length;
  assert.equal(graph.status, 'ready'); assert.equal(graph.floors.length, 24);
  assert.ok(f.nativeReads.includes('page'));
  await f.settleCache(graph);
  f.nativeReads.length = 0;
  const cache = f.makeCache(), hot = f.makeRuntime(cache);
  await hot.foundation.inspect('restart');
  assert.deepEqual(hot.foundation.getReachable(), graph);
  assert.ok(cache.getStats().hits >= 24);
  t.diagnostic(`合并页 24 楼图，冷读 ${coldReads} 次，热读 ${f.nativeReads.length} 次`);
  assert.ok(f.nativeReads.length < coldReads);
  f.nativeReads.length = 0;
  const uncached = f.makeRuntime(null); await uncached.foundation.inspect('formal');
  assert.deepEqual(uncached.foundation.getReachable(), graph);
  assert.ok(f.nativeReads.includes('page'));
});

test('TT正式client/store/runtime冷读后，新实例热读五类core省去原生IO；关闭和不可用仍正式回源', async t => {
  const f = await fixture(false); // Old loose layout exposes one record type per native read.
  f.nativeReads.length = 0;
  const cold = f.makeRuntime(f.cache); await cold.foundation.inspect('cold');
  const graph = cold.foundation.getReachable(), coldReads = [...f.nativeReads];
  assert.equal(graph.status, 'ready'); assert.equal(graph.floors.length, 24);
  for (const type of coreTypes) assert.ok(coldReads.includes(type), `冷读实际包含${type}`);
  await f.settleCache(graph);

  f.nativeReads.length = 0;
  const restartedCache = f.makeCache(), restarted = f.makeRuntime(restartedCache);
  await restarted.foundation.inspect('restart');
  assert.deepEqual(restarted.foundation.getReachable(), graph);
  const hotReads = [...f.nativeReads];
  t.diagnostic(`24楼图（1条摘要和1条状态变化）：冷读${coldReads.length}次原生读取，重启热读${hotReads.length}次。`);
  assert.deepEqual([...new Set(hotReads)].sort(), ['root', 'checkpoint', 'run', 'baseline', 'currentState'].sort());
  assert.equal(hotReads.some(type => coreTypes.includes(type)), false, '每类core通过当前root见证后全部走现有IDB');
  assert.ok(hotReads.length * 4 < coldReads.length, `${coldReads.length}次原生读取降至${hotReads.length}次`);
  assert.ok(restartedCache.getStats().hits >= 24);

  for (const cache of [null, f.makeCache({ localForage: null })]) {
    f.nativeReads.length = 0;
    const uncached = f.makeRuntime(cache); await uncached.foundation.inspect('formal');
    assert.deepEqual(uncached.foundation.getReachable(), graph);
    for (const type of coreTypes) assert.ok(f.nativeReads.includes(type), `缓存关闭或不可用必须回源${type}`);
  }
});

test('TT手工摘要和人物状态提交后按新root读取，旧缓存不遮盖新值', async () => {
  const f = await fixture(), before = f.makeRuntime(f.cache);
  await before.foundation.inspect('before'); const previous = before.foundation.getReachable();
  await f.settleCache(previous);
  const floorId = f.memory.getState().floors[0].floorId;
  await f.memory.editSummary(floorId, '用户手改：钥匙已放入衣袋。');
  const state = f.memory.getState(), subject = state.cseSubjects[0];
  assert.ok(subject && state.currentStateId);
  await f.memory.correctSubjectState(subject.subjectEntityId, { expectedCurrentStateId: state.currentStateId,
    expectedCurrentStateFingerprint: state.currentStateFingerprint, core: subject.core, adaptive: subject.adaptive,
    situational: [...subject.situational, { text: '用户手填状态', reason: '用户输入', visibility: 'private', towardEntityId: null }] });
  const fresh = f.makeRuntime(f.cache); await fresh.foundation.inspect('after-edits');
  const edited = fresh.foundation.getReachable();
  assert.notEqual(edited.root.headCheckpointId, previous.root.headCheckpointId);
  assert.equal(edited.floorMemories.find(memory => memory.floorId === floorId).summary.userText, '用户手改：钥匙已放入衣袋。');
  assert.ok(JSON.stringify(edited.currentStates).includes('用户手填状态'));
  await f.settleCache(edited);
  const hot = f.makeRuntime(f.makeCache()); await hot.foundation.inspect('edited-restart');
  assert.deepEqual(hot.foundation.getReachable(), edited);
});

test('TT实际记忆导入切换新chatId与撤销返回旧chatId，各自缓存按根见证隔离', async () => {
  const f = await fixture(), original = f.makeRuntime(f.cache);
  await original.foundation.inspect('original'); const graph = original.foundation.getReachable();
  await f.settleCache(graph);
  let saved = [{ chat_metadata: structuredClone(f.context.chatMetadata) }, ...structuredClone(f.context.chat)];
  const session = createChatSession({ contextProvider: () => f.context }); await session.prepare();
  const transfer = createMemoryTransfer({ client: f.client, session, hostAdapter: f.host,
    fetchImpl: async (url, init) => {
      if (url === '/api/chats/get') return { ok: true, json: async () => structuredClone(saved) };
      assert.equal(url, '/api/chats/save'); saved = structuredClone(JSON.parse(init.body).chat);
      return { ok: true, json: async () => ({}) };
    },
    onSettled: async () => { session.invalidate(); await session.prepare(); } });
  const exported = await transfer.exportCurrent(), preview = await transfer.preview(exported.text);
  const imported = await transfer.importPreview(preview);
  assert.notEqual(imported.chatId, CHAT);
  const importedRuntime = f.makeRuntime(f.cache); await importedRuntime.foundation.inspect('imported');
  const importedGraph = importedRuntime.foundation.getReachable();
  assert.equal(importedGraph.root.chatId, imported.chatId);
  assert.deepEqual(importedGraph.floorMemories[0].summary, graph.floorMemories[0].summary);
  await f.settleCache(importedGraph);
  await transfer.undo();
  assert.equal(f.identity().chatId, CHAT);
  f.nativeReads.length = 0;
  const restored = f.makeRuntime(f.makeCache()); await restored.foundation.inspect('undo');
  assert.deepEqual(restored.foundation.getReachable(), graph);
  assert.equal(f.nativeReads.some(type => coreTypes.includes(type)), false, '撤销后核旧root，复用旧身份的已验证副本');
});

function startProbe(f, cache, options = {}) {
  const { foundation, store } = f.makeRuntime(cache);
  return createV3MemoryRuntime({
    foundationRuntime: foundation, store, hostAdapter: f.host,
    automationSettings: () => ({ enabled: false }), newUuid: () => crypto.randomUUID(),
    now: () => new Date(NOW), logger: { warn() {} },
    generateAnalysisTask: async () => assert.fail('无需状态模型'),
    generateUtilityTask: async () => assert.fail('无需摘要模型'),
    ...options,
  });
}

test('TT 开档先发布记忆快照，再维护派生缓存，首发准备不等缓存写入', async t => {
  const f = await fixture();
  mockWindowsTt(t);
  const events = [];
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const memory = startProbe(f, { ...f.cache,
    maintain() { events.push('maintain'); return pending; },
    publish() { events.push('publish'); return pending; },
  });
  memory.subscribe(s => {
    if (s.memorySnapshotStatus === 'ready' && !events.includes('ready')) events.push('ready');
  });
  const started = memory.start();
  const prepared = await memory.prepareCurrent();
  assert.equal(prepared.status, 'ready');
  assert.deepEqual(events, ['ready', 'maintain', 'publish']);
  finish(true);
  await started;
  assert.equal(memory.getState().memorySyncStatus, 'idle');
});

test('TT 载入过程中切档，旧快照不能启动缓存维护或发布', async t => {
  const f = await fixture();
  mockWindowsTt(t);
  const events = [];
  let changed = false;
  const memory = startProbe(f, { ...f.cache,
    maintain() { events.push('maintain'); }, publish() { events.push('publish'); },
  }, { placeWorkspaceStore: {}, identityProjectionProvider: async () => {
    changed = true;
    memory.invalidate();
    return {};
  } });
  await memory.start();
  assert.equal(changed, true);
  assert.deepEqual(events, []);
  assert.equal(memory.getState().memorySnapshotStatus, 'unavailable');
});

test('TT 标识缺失仍保存并读回核对，已标记时无需重复写入', async t => {
  const f = await fixture();
  mockWindowsTt(t);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let saves = 0, checks = 0;
  f.context.saveChat = async () => { saves++; return true; };
  globalThis.fetch = async path => {
    assert.equal(path, '/api/chats/get');
    checks++;
    return Response.json([{}, ...f.context.chat]);
  };
  const before = f.memory.getState().floors;
  for (const [index, floor] of before.entries()) {
    f.context.chat[2 * index + 1].extra = { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: floor.floorId } };
  }
  const reopen = () => startProbe(f, null, { persistAnchors: persistMessageFloorAnchors }).start();
  assert.equal((await reopen()).memorySyncStatus, 'idle');
  assert.equal(saves, 0);
  delete f.context.chat[1].extra.qianqianjie_floor;
  assert.equal((await reopen()).memorySyncStatus, 'idle');
  assert.equal(f.context.chat[1].extra.qianqianjie_floor.floorId, before[0].floorId);
  assert.deepEqual([saves, checks], [1, 1]);
  await reopen();
  assert.deepEqual([saves, checks], [1, 1]);
});

// Two independent IndexedDB stores, with only the native authoritative store
// shared at round boundaries. Each open uses a fresh TT adapter and context.
async function syncPair(t, platform) {
  const f = await fixture(false);
  const globals = mockWindowsTt(t);
  const devices = [f.idb, localForageHarness()];
  function open(n, cache = f.makeCache(devices[n])) {
    globals.navigator.platform = n === 0 ? platform : platform === 'Win32' ? 'Android' : 'Win32';
    globals.__TAURITAVERN__.api.extension.store = { ...f.native };
    globals.localStorage.setItem(globals.navigator.platform === 'Win32' ? 'qqj.local.single-chat.v1' : 'qqj.local.single-chat.android.v1', CHAT);
    return { ...f.makeRuntime(cache, createBackendClient()), cache };
  }
  async function read(n, cache, signal) {
    const device = open(n, cache);
    f.nativeReads.length = 0;
    const ttOpen = createTtTiming().begin();
    const graph = await device.store.readReachable({ ttOpen, signal, mode: 'projection' });
    ttOpen.finish(graph.status);
    if (graph.status === 'ready' && device.cache && ttOpen.data.reuse?.status !== 'fallback') await f.settleCache(graph, device.cache);
    return { graph, data: ttOpen.data, reads: [...f.nativeReads] };
  }
  async function edit(n, userText) {
    const device = open(n);
    const memory = createV3MemoryRuntime({ foundationRuntime: device.foundation, store: device.store, hostAdapter: f.host,
      generateAnalysisTask: async () => assert.fail('手动修订禁止调用模型'), generateUtilityTask: async () => assert.fail('不得补发请求'),
      automationSettings: () => ({ enabled: false }), newUuid: () => crypto.randomUUID(),
      now: () => new Date(NOW), logger: { warn() {} } });
    await memory.start();
    const floorId = memory.getState().floors[0].floorId;
    await memory.editSummary(floorId, userText);
    const graph = device.foundation.getReachable();
    assert.equal(graph.floorMemories.find(m => m.floorId === floorId).summary.userText, userText);
    await f.settleCache(graph, device.cache);
  }
  const rootEntry = () => [...f.slots].find(([, v]) => v.serialized && JSON.parse(v.serialized)?.recordId === 'v3-root');
  await read(0); await read(1);
  return { ...f, open, read, edit, devices, rootEntry };
}

for (const platform of ['Win32', 'Android']) test(platform + ' TT 两端交替修订只复用核对过的记录，正式存储不写缓存', async t => {
  const pair = await syncPair(t, platform);
  for (const writer of [1, 0, 1]) {
    const reader = 1 - writer;
    const oldRoot = JSON.parse(pair.rootEntry()[1].serialized).current;
    const text = '用户修订，第' + oldRoot.revision + '次';
    await pair.edit(writer, text);
    const before = structuredClone(pair.slots), root = JSON.parse(pair.rootEntry()[1].serialized).current;
    assert.match(root.coreProof, /^v1:[0-9a-f]{64}$/);
    assert.equal(root.data.coreProof, undefined);
    assert.ok(root.revision > oldRoot.revision);
    const received = await pair.read(reader);
    assert.equal(received.graph.status, 'ready');
    assert.equal(received.data.reuse.status, 'verified', JSON.stringify(received.data));
    assert.equal(received.data.cache.floor.hit, 24);
    assert.ok(received.data.cache.floorMemory.miss > 0);
    assert.ok(!received.reads.includes('floor'));
    assert.ok(received.data.cache.index.miss > 0);
    assert.deepEqual(received.graph, (await pair.read(reader, null)).graph);
    assert.equal(received.graph.floorMemories[0].summary.userText, text);
    const hot = await pair.read(reader);
    assert.equal(hot.data.reuse.status, 'exact');
    assert.deepEqual(hot.graph, received.graph);
    assert.deepEqual(pair.slots, before);
    const keys = [...pair.devices[reader].data.keys()];
    assert.ok(keys.filter(key => key.startsWith('v:')).length <= 2);
    assert.ok(pair.devices[reader].data.get('b:core-cache').estimatedBytes <= 128 * 1024 * 1024);
  }
});

test('TT 根记录缺少校验值、校验值不一致或代次变化时不采纳旧缓存', async t => {
  const f = await syncPair(t, 'Android');
  await f.edit(1, '新记录');
  const [key, entry] = f.rootEntry();
  const change = mutate => {
    const slot = JSON.parse(entry.serialized);
    mutate(slot.current);
    f.slots.set(key, { ...entry, serialized: JSON.stringify(slot) });
  };
  change(root => { root.coreProof = 'v1:' + '0'.repeat(64); });
  const bad = await f.read(0);
  assert.equal(bad.data.reuse.status, 'fallback');
  assert.ok(bad.reads.includes('floor'));
  assert.deepEqual(bad.graph, (await f.read(0, null)).graph);
  change(root => { delete root.coreProof; });
  const legacy = await f.read(0);
  assert.equal(legacy.data.reuse.status, 'noProof');
  assert.equal(legacy.data.cache.floor.hit, 0);
  change(root => { root.generationId = crypto.randomUUID(); });
  assert.equal((await f.read(0)).data.cache.floor.hit, 0);
});

test('TT 旧缓存单条自检通过但与本次正式版本不一致，丢弃全部候选并读回正式图', async t => {
  const f = await syncPair(t, 'Android');
  await f.edit(1, '另一端修订');
  const [key, value] = [...f.devices[0].data].find(([, row]) => row?.recordType === 'floor' && row.envelope);
  // Model an intact but different stored revision with its own valid local checksum.
  value.revision += 1;
  value.envelope.revision = value.revision;
  value.digest = await sha256(JSON.stringify(value.envelope));
  f.devices[0].data.set(key, value);
  const result = await f.read(0);
  assert.equal(result.data.reuse.status, 'fallback');
  assert.ok(result.data.reuse.discarded >= 24);
  assert.ok(result.reads.includes('floor'));
  assert.deepEqual(result.graph, (await f.read(0, null)).graph);
  await f.settleCache(result.graph, f.makeCache(f.devices[0]));
  const next = await f.read(0);
  assert.equal(next.data.reuse.status, 'exact');
  assert.equal(next.data.cache.floor.hit, 24);
  assert.deepEqual(next.graph, result.graph);
});

for (const mode of ['cancel', 'invalidate', 'root']) test('TT 跨版本复用期间取消、失效或根更换不发布旧记录 ' + mode, async t => {
  const f = await syncPair(t, 'Win32');
  await f.edit(1, '同步修订');
  const cache = f.makeCache(f.devices[0]), controller = new AbortController();
  let changed = false, publications = 0;
  const result = await f.read(0, {
    ...cache,
    async readRecords(...args) {
      const rows = await cache.readRecords(...args);
      if (!changed) {
        changed = true;
        if (mode === 'cancel') controller.abort();
        if (mode === 'invalidate') await cache.invalidateIdentity(f.identity());
        if (mode === 'root') {
          const [key, entry] = f.rootEntry();
          const slot = JSON.parse(entry.serialized);
          slot.current.revision++;
          delete slot.current.coreProof;
          f.slots.set(key, { ...entry, serialized: JSON.stringify(slot) });
        }
      }
      return rows;
    },
    publish(...args) { publications++; return cache.publish(...args); },
  }, controller.signal);
  assert.ok(changed);
  assert.equal(publications, 0);
  if (mode === 'cancel') assert.equal(result.graph.status, 'stale');
  else {
    assert.equal(result.data.reuse.status, 'fallback');
    assert.ok(result.reads.includes('floor'));
    assert.deepEqual(result.graph, (await f.read(0, null)).graph);
  }
});
