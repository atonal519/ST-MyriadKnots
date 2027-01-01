import test from 'node:test';
import { createMigrationDescriptor } from '../src/v3/migration-prefix.js';
import { createTtTiming } from '../src/tt-timing.js';
import { scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { sha256 } from '../src/identity.js';
import { validateEvidenceRef, validateMemoryGraph, validateOpeningFloorMemory } from '../src/v3/memory-schema.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { persistMessageFloorAnchors } from '../src/v3/message-floor-anchor.js';
import { reviewedCsePacket } from './helpers/reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { createTauriBackendFetch } from '../src/tauri-backend.js';
import { createBackendClient } from '../src/backend-client.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { projectFloorPosition, validateFoundationFloorContent, validateOpeningFloor, verifyFrozenFloorContent } from '../src/v3/foundation-schema.js';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { createPlaceWorkspaceStore, emptyPlaceWorkspace } from '../src/v3/place-workspace.js';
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

async function fixture(writePages = true, size = 24) {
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
  for (let index = 0; index < size; index++) chat.push(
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

for (const platform of ['Windows','Android']) for(const mode of ['exact','short','cold','hidden'])
test('perf38 '+platform+' TT 开档地点与本机恢复并行 '+mode,async t=>{
  const host=mockWindowsTt(t);
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{configurable:true,value:{hidden:mode==='hidden'}});
  t.after(()=>{ if(previous)Object.defineProperty(globalThis,'document',previous);else delete globalThis.document; });
  host.navigator.userAgentData={platform};
  const size=mode==='short'?360:512;
  const f=await fixture(true,size), seed=f.makeRuntime(f.cache);
  await seed.foundation.inspect('seed');
  const graph=seed.foundation.getReachable();
  await f.settleCache(graph);
  const trace=createTtTiming();
  const calls=[];
  const places=createPlaceWorkspaceStore({client:{async get(){
    calls.push('places');
    throw Object.assign(new Error('no workspace'),{status:404});
  }}});
  const {foundation,store}=f.makeRuntime(mode==='cold'?f.makeCache(localForageHarness()):f.cache);
  const measured={...foundation,inspect:async(...args)=>{
    const state=await foundation.inspect(...args);
    calls.push('graph');
    return state;
  }};
  const memory=createV3MemoryRuntime({foundationRuntime:measured,store,hostAdapter:f.host,ttTiming:trace,
    placeWorkspaceStore:places,identityProjectionProvider:async identity=>{
      calls.push('identity');
      const x=await places.read(identity);
      return {placeWorkspace:x.data,placeWorkspaceRevision:x.revision};
    },automationSettings:()=>({enabled:false}),generateUtilityTask:assert.fail,generateAnalysisTask:assert.fail});
  t.after(()=>memory.invalidate());
  await memory.start();
  const open=trace.snapshot().open;
  // An entirely new local store has no prior manifest to verify.
  if(mode!=='hidden')assert.equal(open.reuse.status,mode==='cold'?'noProof':'exact');
  if(mode==='exact') assert.deepEqual(calls.slice(0,3),['places','graph','identity']);
  else assert.ok(calls.includes('identity')&&calls.indexOf('places')>calls.indexOf('identity'),calls.join(','));
  assert.equal(calls.filter(name=>name==='places').length,1);
  assert.equal(open.display.commits,1);
  assert.equal(open.display.retries,0);
  if(mode==='exact'||mode==='short')assert.equal(open.cache.floor.hit,size);
  if(mode==='exact')assert.ok(open.stages.placeAheadMs>=0);
  else assert.equal(open.stages.placeAheadMs,undefined);
  assert.equal(places.startOpeningRead({chatId:CHAT}),null);
  assert.deepEqual(foundation.getReachable().floors,graph.floors);
});

test('perf38 切档、写入和失败不得让迟到地点覆盖新资料',async()=>{
  const key={chatId:CHAT}, data=emptyPlaceWorkspace(CHAT);
  for(const mode of ['invalidate','write','failure']) {
    let release,reads=0;
    const places=createPlaceWorkspaceStore({client:{
      get:async()=>++reads===1 ? new Promise((resolve,reject)=>{release=()=>mode==='failure'?reject(new Error('offline')):resolve({revision:1,data});}) : {revision:2,data},
      put:async()=>({revision:2,data})
    }});
    const first=places.startOpeningRead(key);
    assert.equal(places.startOpeningRead(key),null);
    if(mode==='invalidate')places.invalidate(CHAT);
    if(mode==='write')await places.put(key,data,1);
    if(mode!=='failure')assert.equal((await places.read(key)).revision,2);
    release();
    if(mode==='failure')await assert.rejects(first,/offline/);
    else await first;
    assert.equal((await places.read(key)).revision,2);
    assert.equal(reads,mode==='write'?1:2);
  }
});

for (const platform of ['Windows','Android']) test(platform+' TT .31 migrated opening metadata is ordered, checked and cancellable',async t=>{
  const host=mockWindowsTt(t);
  host.navigator.userAgentData={platform};
  const f=await fixture(true,128), seed=f.makeRuntime(f.cache);
  await seed.foundation.inspect('seed');
  const graph=seed.foundation.getReachable();
  const descriptor=createMigrationDescriptor({ id:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', chatId:CHAT,
    source:{chatId:CHAT,hostChatId:'test',characterLocator:'character.png',personaLocator:'user.png'},
    reachable:graph, createdAt:NOW });
  const keys=['v3-migration-'+descriptor.id,'v3-checkpoint-'+graph.root.headCheckpointId];
  for(const fault of ['ok','reverse','missing','abort','corrupt','fallback']){
    let batches=0, singles=0;
    const controller=new AbortController();
    const client={...f.client,async get(coll,key,options){
      if(keys.includes(key))singles++;
      if(key===keys[0])return {revision:1,data:descriptor};
      const row=await f.client.get(coll,key,options);
      return key==='v3-root'?{...row,data:{...row.data,migrationDescriptorId:descriptor.id}}:row;
    },async getMany(coll,ids,options){
      if(options.ttBatchType!=='openingMetadata')return f.client.getMany(coll,ids,options);
      assert.deepEqual(ids,keys);batches++;
      const results=[{recordId:keys[0],status:200,envelope:{revision:1,data:structuredClone(descriptor)}},
        {recordId:keys[1],status:200,envelope:await f.client.get(coll,keys[1])}];
      if(fault==='reverse')results.reverse();
      if(fault==='missing')results[0].status=404;
      if(fault==='abort')controller.abort();
      if(fault==='corrupt')results[0].envelope.data.chatId='00000000-0000-4000-8000-000000000000';
      return results;
    }};
    if(fault==='fallback')delete client.getMany;
    const store=createFoundationStore({client,contextProvider:f.identity});
    const open=createTtTiming().begin();
    const result=store.readReachable({ttOpen:open,mode:'projection',openingScan:Promise.resolve(performance.now()),signal:controller.signal});
    if(['ok','fallback'].includes(fault)){
      const read=await result;
      assert.equal(read.status,'ready');
      assert.deepEqual(read.migrationDescriptor,descriptor);
      assert.deepEqual(read.checkpoint,graph.checkpoint);
      assert.deepEqual(read.floors,graph.floors);
    }else if(fault==='abort')assert.equal((await result).status,'stale');
    else await assert.rejects(result,/MIGRATION_DESCRIPTOR|BATCH_RESPONSE/);
    assert.equal(batches,fault==='fallback'?0:1);
    assert.equal(singles,fault==='fallback'?2:0);
  }
});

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
async function syncPair(t, platform, size = 24) {
  const f = await fixture(false, size);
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


test('TT 开档在独立楼层内逐条核对引文，摘要和独立接口保持副本，错楼和坏引文仍被拒绝', async t => {
  const f = await syncPair(t, 'Android');
  const { graph } = await f.read(0, null);
  const raw = graph.floorMemories[0];
  const content = raw.sourceCanonicalContent ?? graph.floors.find(row => row.id === raw.floorId).content.canonicalContent;
  const quote = content.trim().slice(0, 8);
  const ref = { floorId: raw.floorId, anchorId: null, quotedText: quote, occurrence: 1,
    evidenceMode: 'explicit', supports: '合成证据', sourceEntityId: null };
  const input = { ...raw, summaryEvidenceRefs: [ref], locations: [
    { itemId: crypto.randomUUID(), entityId: null, name: '合成地点', participantEntityIds: [], change: 'present', evidenceRefs: [ref] },
  ], ambiguities: [
    { itemId: crypto.randomUUID(), question: '测试位置', possibleReadings: ['甲', '乙'], evidenceRefs: [ref] },
  ] };
  const validate = value => validateOpeningFloorMemory(value, { expectedChatId: CHAT });
  const check = memory => validateMemoryGraph({ ...graph, floorMemories: [memory], indexKeys: graph.checkpoint.producedRefs.indexes });
  const native = globalThis.structuredClone;
  let copies = 0;
  const spy = t.mock.method(globalThis, 'structuredClone', (value, ...rest) => {
    if (value?.supports === ref.supports) copies++;
    return native(value, ...rest);
  });
  const { data, openingCopy } = validate(input);
  assert.equal(copies, 1); // Only the independently replaced summary reference.
  const external = validateEvidenceRef(ref, { floorId: raw.floorId });
  assert.equal(copies, 2);
  spy.mock.restore();
  assert.deepEqual(openingCopy.copy(), input);
  assert.equal(data.locations[0].evidenceRefs[0], data.ambiguities[0].evidenceRefs[0]);
  data.locations[0].evidenceRefs[0].quotedText = '编辑后';
  assert.equal(data.summaryEvidenceRefs[0].quotedText, quote);
  assert.equal(ref.quotedText, quote);
  ref.quotedText = '源对象变化';
  assert.equal(external.quotedText, quote);
  assert.equal(openingCopy.copy().locations[0].evidenceRefs[0].quotedText, quote);
  await check(openingCopy);
  const altered = patch => ({ ...input, summaryEvidenceRefs: [], ambiguities: [],
    locations: [{ ...input.locations[0], evidenceRefs: [{ ...ref, quotedText: quote, ...patch }] }] });
  for (const [patch, suffix] of [[{ floorId: crypto.randomUUID() }, '.floorId'], [{ occurrence: 0 }, '.occurrence'],
    [{ evidenceMode: 'bad' }, '.evidenceMode'], [{ sourceType: 'precedingUser' }, '.sourceSnapshotIndex'], [{ extra: true }, '']]) {
    assert.throws(() => validate(altered(patch)), {
      code: 'V3_EVIDENCE_INVALID', validationPath: 'locations[0].evidenceRefs[0]' + suffix,
    });
  }
  await assert.rejects(check(validate(altered({ quotedText: '未在原文出现的引文' })).openingCopy),
    { code: 'V3_MEMORY_GRAPH_EVIDENCE_INVALID' });
});

test('TT 开档独立副本保留共享引用和字段顺序，复杂变量与带附加属性的数组退回原生复制', async t => {
  const f = await syncPair(t, 'Android');
  const { graph } = await f.read(0, null);
  const raw = graph.floorMemories[0];
  const native = globalThis.structuredClone;
  let calls = 0;
  const spy = t.mock.method(globalThis, 'structuredClone', (value, ...rest) => {
    if (value?.recordType === 'floorMemory') calls++;
    return native(value, ...rest);
  });
  const check = (variables, expectedCopies, extra = false) => {
    const source = native(raw);
    source.sourceVariableReference = variables;
    source.openLoops = source.ambiguities = [];
    if (extra) source.openLoops.info = { label: '保留附加信息' };
    calls = 0;
    const { data, openingCopy } = validateOpeningFloorMemory(source, { expectedChatId: CHAT });
    assert.equal(calls, expectedCopies);
    const expected = native(data), read = openingCopy.copy();
    assert.deepEqual(read, expected);
    assert.equal(JSON.stringify(read), JSON.stringify(expected));
    assert.equal(read.ambiguities, read.openLoops);
    assert.notEqual(read.openLoops, data.openLoops);
    assert.notEqual(data.openLoops, source.openLoops);
    source.summary.aiText = '改输入';
    data.sourceVariableReference.items[0].name = '改显示';
    read.sourceVariableReference.items[0].name = '改副本';
    if (extra) data.openLoops.info.label = '改附加属性';
    assert.deepEqual(openingCopy.copy(), expected);
  };
  const values = () => ({ items: [{ name: '合成条目', flags: [true, 0, null, false, ''] }], constructor: { name: '同名字段' } });
  check(values(), 1);
  check({ ...values(), nested: Array.from({ length: 12 }).reduce(child => ({ child }), {}) }, 2);
  check({ ...values(), wide: Array.from({ length: 129 }, (_, i) => i) }, 2);
  check({ ...values(), many: Array.from({ length: 120 }, (_, i) => ({ i })) }, 2);
  check(values(), 2, true);
  spy.mock.restore();
});

test('TT 开档只消费一次不可变的记忆副本，编辑、异档和伪造对象照常校验', async t => {
  const f = await syncPair(t, 'Win32');
  const { graph } = await f.read(0, null);
  const raw = graph.floorMemories[0];
  assert.equal(graph.floorMemories.length, 1);
  const { data, openingCopy } = validateOpeningFloorMemory(raw, { expectedChatId: CHAT });
  const check = (memory, root = graph.root) => validateMemoryGraph({ ...graph,
    root, floorMemories: [memory], indexKeys: graph.checkpoint.producedRefs.indexes });
  assert.deepEqual(data, raw);
  assert.deepEqual(openingCopy.copy(), data);
  assert.equal(openingCopy.floorId, raw.floorId);
  assert.equal(openingCopy.recordStatus, raw.recordStatus);
  assert.throws(() => { openingCopy.floorId = crypto.randomUUID(); }, TypeError);
  const changed = openingCopy.copy();
  changed.summary.aiText = '污染';
  changed.summaryEvidenceRefs.push({});
  data.summary.aiText = '';
  assert.deepEqual(openingCopy.copy(), raw);

  let clones = 0;
  const original = globalThis.structuredClone;
  const spy = t.mock.method(globalThis, 'structuredClone', (value, ...rest) => {
    if (value?.recordType === 'floorMemory') clones++;
    return original(value, ...rest);
  });
  await check(openingCopy);
  assert.equal(clones, 0);
  await check(openingCopy);
  assert.equal(clones, 1);
  spy.mock.restore();
  await assert.rejects(check({ floorId: openingCopy.floorId, recordStatus: openingCopy.recordStatus }),
    { code: 'V3_FLOORMEMORY_INVALID' });
  await assert.rejects(check(data), { code: 'V3_FLOORMEMORY_INVALID' });
  await assert.rejects(check(Object.freeze({ ...raw, summary: data.summary })), { code: 'V3_FLOORMEMORY_INVALID' });
  const other = validateOpeningFloorMemory(raw, { expectedChatId: CHAT }).openingCopy;
  await assert.rejects(check(other, { ...graph.root, chatId: crypto.randomUUID() }),
    { code: 'V3_FLOORMEMORY_INVALID', validationPath: 'chatId' });
  const mismatch = validateOpeningFloorMemory({ ...raw, summaryEvidenceRefs: [{
    floorId: raw.floorId, anchorId: null, quotedText: '原文里没有的证据', occurrence: 1,
    evidenceMode: 'explicit', supports: '摘要', sourceEntityId: null,
  }] }, { expectedChatId: CHAT });
  await assert.rejects(check(mismatch.openingCopy), { code: 'V3_MEMORY_GRAPH_EVIDENCE_INVALID' });
});

test('TT 有序读取的记忆仍按正文、楼层引用和字段检查，错误时回源', async t => {
  const f = await syncPair(t, 'Android');
  const baseline = (await f.read(0, null)).graph;
  const cache = f.makeCache(f.devices[0]);
  // Use one real row to exercise the large-manifest branch in isolation.
  const ordered = { ...cache, recordReadOrder(refs, type, ids, prefix) {
    return type === 'floorMemory' ? ids.map((id, index) => ({ index, key: prefix + id })) : null;
  } };
  const hot = await f.read(0, ordered);
  assert.equal(hot.data.cache.floorMemory.hit, 1);
  assert.deepEqual(hot.graph, baseline);
  hot.graph.floorMemories[0].summary.aiText = '改显示副本';
  assert.deepEqual((await f.read(0, ordered)).graph, baseline);
  const row = [...f.devices[0].data.values()].find(row => row?.recordType === 'floorMemory' && row.envelope);
  assert.ok(row);
  row.envelope.data.summary.aiText = '';
  row.digest = await sha256(JSON.stringify(row.envelope));
  const recovered = await f.read(0, ordered);
  assert.equal(recovered.data.cache.floorMemory.miss, 1);
  assert.ok(recovered.reads.includes('floorMemory'));
  assert.deepEqual(recovered.graph, baseline);

  const device = f.open(1, { ...f.makeCache(f.devices[1]), recordReadOrder: ordered.recordReadOrder });
  const ttOpen = createTtTiming().begin();
  const graph = await device.store.readReachable({ ttOpen, mode: 'projection' });
  ttOpen.finish(graph.status);
  assert.equal(ttOpen.data.cache.floorMemory.hit, 1);
  graph.floorMemories[0].summary.aiText = '';
  f.nativeReads.length = 0;
  const committed = await device.store.commitRoot(graph.root, graph.rootRevision, { awaitCoreCachePublish: true });
  assert.equal(committed.status, 'saved');
  assert.deepEqual(committed.reachable.floorMemories, baseline.floorMemories);
  assert.ok(!f.nativeReads.includes('floorMemory'));
  committed.reachable.floorMemories[0].summary.aiText = '';
  const again = await device.store.commitRoot(committed.data, committed.revision, { awaitCoreCachePublish: true });
  assert.equal(again.status, 'saved');
  assert.deepEqual(again.reachable.floorMemories, baseline.floorMemories);
});

test('perf42 同次开档的规范正文逐字相同才复用计算，改字、错位、异档与错误指纹仍会校验', async t => {
  mockWindowsTt(t);
  const f = await fixture();
  const raw = (await f.reopen().store.readReachable()).floors[0];
  const scan = { chatId: CHAT };
  await scanAssistantCandidates(f.context.chat, { chatId: CHAT, coverageRoot: scan });
  const original = crypto.subtle.digest.bind(crypto.subtle);
  const spy = t.mock.method(crypto.subtle, 'digest', original);
  const check = value => verifyFrozenFloorContent(validateOpeningFloor(value), scan);
  await check(raw);
  assert.equal(spy.mock.callCount(), 0);
  const wrong = structuredClone(raw);
  wrong.content.canonicalFingerprint = 'sha256:' + '0'.repeat(64);
  await assert.rejects(check(wrong), { code: 'V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID' });
  const changed = structuredClone(raw);
  changed.content.canonicalContent += '修订';
  await assert.rejects(check(changed), { code: 'V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID' });
  await check({ ...raw, chatId: crypto.randomUUID() });
  await check({ ...raw, hostLocator: { ...raw.hostLocator, messageIndex: raw.hostLocator.messageIndex + 2 } });
  assert.equal(spy.mock.callCount(), 3);
});

test('perf41 开档只复用独立校验过的楼层，楼序、归属、翻页位置和正文仍核对', async () => {
  const f = await fixture();
  const raw = (await f.reopen().store.readReachable()).floors[0];
  const floor = validateOpeningFloor(raw, { expectedChatId: CHAT });
  await verifyFrozenFloorContent(floor);
  const text = floor.content.canonicalContent;
  raw.content.canonicalContent = '外部更改';
  assert.equal(floor.content.canonicalContent, text);
  for (const part of [floor, floor.content, floor.processing, floor.stability, floor.hostLocator, floor.stability.proof].filter(Boolean))
    assert.ok(Object.isFrozen(part));
  const check = (row, expectedChatId = CHAT) => validateFoundationFloorContent(row, { expectedChatId });
  const locator = { ...floor.hostLocator, selectedSwipeIndex: 2 };
  const view = projectFloorPosition(floor, 2, CHAT, locator);
  assert.deepEqual(await check(view), { ...floor, assistantSeq: 2, predecessorFloorId: CHAT, hostLocator: locator });
  await assert.rejects(check(view, crypto.randomUUID()), { code: 'V3_FLOOR_INVALID' });
  locator.selectedSwipeIndex = -1;
  await assert.rejects(check(view), { code: 'V3_FLOOR_INVALID' });
  for (const [seq, prev] of [[0, null], [1, 'broken']])
    await assert.rejects(check(projectFloorPosition(floor, seq, prev, floor.hostLocator)), { code: 'V3_FLOOR_INVALID' });
  const forged = Object.freeze({ ...floor, processing: { ...floor.processing, sourceSaved: false } });
  await assert.rejects(check(projectFloorPosition(forged, 1, null, floor.hostLocator)), { code: 'V3_FLOOR_INVALID' });
  await assert.rejects(check(validateOpeningFloor(raw)), { code: 'V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID' });
});

test('TT 长档按实际键读满批次，跨设备还原检查点原序，漏项、错位和坏值回源', async t => {
  const f = await syncPair(t, 'Android', 1024);
  const baseline = (await f.read(0, null)).graph;
  assert.equal(baseline.floors.length, 1024);
  const content = baseline.floors[0].content.canonicalContent;
  const original = crypto.subtle.digest.bind(crypto.subtle);
  let hashes = 0;
  const decoder = new TextDecoder();
  const spy = t.mock.method(crypto.subtle, 'digest', (algorithm, bytes) => {
    if (decoder.decode(bytes) === content) hashes++;
    return original(algorithm, bytes);
  });
  const exact = await f.read(0);
  spy.mock.restore();
  assert.equal(hashes, 1);
  assert.equal(exact.data.reuse.status, 'exact');
  assert.equal(exact.data.idbRangeBatches, 16);
  assert.ok(exact.data.stages.cacheOverlapMs >= 0);
  assert.equal(exact.data.rootReads.length, 1);
  assert.ok(exact.data.stages.graphBuildMs >= 0);
  assert.ok(exact.data.stages.recordLoadMs >= 0);
  assert.deepEqual(exact.graph, baseline);
  const edited = exact.graph.floors[0];
  edited.content.canonicalContent += '临时编辑';
  edited.hostLocator.messageIndex++;
  edited.stability.stabilizedBy = 'manual';
  edited.processing.sourceSaved = false;
  assert.deepEqual((await f.read(0)).graph, baseline);
  const data = f.devices[0].data;
  const keys = [...data.keys()].filter(k => k.startsWith('r:') && k.includes(':floor:')).sort();
  assert.equal(keys.length, 1024);
  // Add an unreferenced key inside a batch; no value may shift to the next ID.
  const extra = keys[2] + 'x';
  data.set(extra, structuredClone(data.get(keys[2])));
  const gap = await f.read(0);
  assert.ok(gap.data.idbRangeFallbacks > 0);
  assert.deepEqual(gap.graph, baseline);
  data.delete(extra);
  data.delete(keys[1]);
  data.get(keys[90]).digest = 'corrupt';
  data.set(keys[140], structuredClone(data.get(keys[141])));
  // A valid envelope digest must not hide altered canonical text.
  const modified = data.get(keys[217]);
  modified.envelope.data.content.canonicalContent += '错';
  modified.digest = await sha256(JSON.stringify(modified.envelope));
  const repaired = await f.read(0);
  assert.equal(repaired.data.cache.floor.miss, 4);
  assert.deepEqual(repaired.graph, baseline);
  const other = await f.read(1);
  assert.equal(other.data.idbRangeBatches, 16);
  assert.deepEqual(other.graph, baseline);

  const cache = f.makeCache(f.devices[1]);
  const controller = new AbortController();
  let reads = 0;
  const switched = await f.read(1, { ...cache, async readRecords(...args) {
    const batch = await cache.readRecords(...args);
    if (args[6]) { reads++; controller.abort(); }
    return batch;
  } }, controller.signal);
  assert.equal(reads, 1);
  assert.equal(switched.graph.status, 'stale');
  assert.deepEqual((await f.read(1)).graph, baseline);
});
