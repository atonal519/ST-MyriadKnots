import test from 'node:test';
import { createTtTiming } from '../src/tt-timing.js';
import assert from 'node:assert/strict';
import { createVectorApiClient, normalizeVectorConfig, resolveVectorConfig, vectorRequestBatchSize, VECTOR_DEFAULT_URL, VECTOR_DEFAULT_MODEL } from '../src/vector-api.js';
import { createVectorIndex, rawSourceChunks, VECTOR_INDEX_ID, VECTOR_SHARD_PREFIX } from '../src/v3/vector-index.js';
import { createVectorAutoUpdater } from '../src/v3/vector-auto-update.js';
import { createRawSourceLookup, projectVectorSources, rawWitnessValid, summaryCandidateText, summaryWitnessValid } from '../src/v3/vector-source.js';
import { readVectorSource, vectorScheduleSourceKey } from '../src/v3/vector-source-reader.js';
import { assessMemoryCoverageFromHost } from '../src/v3/memory-coverage.js';
import { MESSAGE_MEMORY_EXCLUSION_KEY } from '../src/v3/memory-exclusion.js';
import { projectRecallSource, selectRecallMemories } from '../src/v3/recall-source.js';
import { selectRecallWithLlm } from '../src/v3/recall-llm-selector.js';
import { addSemanticHistory, buildRecallHistoryCandidatePool, buildRecallQueryContext, historySelectionContext, mergeSemanticHistoryPool } from '../src/v3/recall-selector.js';
import { createSettingsStore } from '../src/settings.js';
import { classifyStorageRecords } from '../src/storage-management.js';
import { sha256 } from '../src/identity.js';
import { createBackendClient } from '../src/backend-client.js';
import { projectPrivateRecallDiagnostic } from '../src/private-recall-diagnostics.js';
import { createIndexedDbVectorCache } from '../src/v3/indexeddb-vector-cache.js';
import { localForageHarness } from './helpers/indexeddb-harness.mjs';

const hash = async text => `sha256:${await sha256(text)}`;
const flush = () => new Promise(resolve => setImmediate(resolve));
const config = { url: 'https://vector.invalid/v1', model: 'mock-embedding', key: 'test-key', dimensions: null };
test('慢速：向量分支逐包保存768维分片、保留四片源读取且最后发布manifest', async () => {
  const count = 12000, graph = await branchVectorFixture('batch-vector-source', 'batch-vector-generation', count);
  const projection = await projectVectorSources(selectRecallMemories(graph).activeMemories, graph.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: graph.root.chatId, narrativeGeneration: graph.root.narrativeGeneration, rawSources: projection.rawSources };
  const backend = vectorBackend(); let embeddings = 0;
  const api = { embed: async (_config, texts) => { embeddings++; return texts.map(() => Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0)); } };
  // Build one real cache row group, then prepare an existing-cache fixture without another full embedding task.
  const seedSource = { ...source, rawSources: source.rawSources.slice(0, 16) };
  const initial = createVectorIndex({ client: backend.client, api, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => seedSource });
  assert.equal((await initial.build()).status, 'ready'); const beforeEmbeddings = embeddings;
  const seedManifest = backend.records.get(`chat-${source.chatId}/${VECTOR_INDEX_ID}`).data;
  const vector = backend.records.get(`chat-${source.chatId}/${seedManifest.shardIds[0]}`).data.rows[0].vector;
  const shardIds = []; let currentRows = [];
  for (const chunk of rawSourceChunks(source)) {
    currentRows.push({ witness: { ...chunk.witness, textFingerprint: await hash(chunk.text) }, vector });
    if (currentRows.length === 16) {
      const id = VECTOR_SHARD_PREFIX + (await sha256(`persisted-fixture-${shardIds.length}`)).slice(0, 40);
      backend.records.set(`chat-${source.chatId}/${id}`, { revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache', chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey: seedManifest.modelKey, rows: currentRows } });
      shardIds.push(id); currentRows = [];
    }
  }
  assert.equal(currentRows.length, 0);
  const sourceManifest = { ...seedManifest, shardIds, chunkCount: count };
  backend.records.set(`chat-${source.chatId}/${VECTOR_INDEX_ID}`, { revision: 1, data: sourceManifest });
  console.log(JSON.stringify({ vectorFixtureSourceReady: { shards: shardIds.length, rows: count, dimensions: 768 } }));
  let active = 0, maxActive = 0, packets = 0, sourceReadMax = 0; const events = [], progress = [];
  const targetId = 'batch-vector-target';
  const client = createBackendClient({ fetchImpl: async (url, options = {}) => {
    const path = url.split('/v1/')[1].split('/').map(decodeURIComponent), body = options.body ? JSON.parse(options.body) : {};
    try {
      if (path[0] === 'health') return Response.json({ ok: true, api: { current: 1, supported: [1] }, capabilities: { records: true, optimisticRevision: true, recordBatchRead: true, recordBatchWrite: true } });
      const collection = path[2], key = path[3];
      if (path[0] === 'record-batch' && options.method === 'POST') {
        if (collection === `chat-${source.chatId}`) sourceReadMax = Math.max(sourceReadMax, body.recordIds.length);
        return Response.json(await Promise.all(body.recordIds.map(async recordId => {
          try { return { recordId, status: 200, envelope: await backend.client.get(collection, recordId) }; }
          catch (error) { return { recordId, status: error.status, error: 'not_found', message: 'Record not found' }; }
        })));
      }
      if (path[0] === 'record-batch') {
        packets++; active++; maxActive = Math.max(maxActive, active);
        try { assert.ok(body.records.length <= 64); assert.ok(Buffer.byteLength(options.body) <= 1048576);
          const saved = []; for (const item of body.records) saved.push({ recordId: item.recordId, status: 200, envelope: await backend.client.put(collection, item.recordId, item.data, 0) });
          events.push('batch'); return Response.json(saved);
        } finally { active--; }
      }
      if (options.method === 'PUT') { if (key === VECTOR_INDEX_ID) events.push('manifest'); return Response.json(await backend.client.put(collection, key, body.data, body.expectedRevision)); }
      return Response.json(await backend.client.get(collection, key));
    } catch (error) { return Response.json({}, { status: error.status ?? 500 }); }
  } });
  await client.health();
  const index = createVectorIndex({ client, api, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  const copied = await index.copyPrefix({ chatId: source.chatId }, { chatId: targetId }, 'target-generation', graph, { onProgress: value => progress.push(value) });
  assert.equal(copied.length, sourceManifest.shardIds.length); assert.equal(maxActive, 1); assert.ok(packets > 0); assert.ok(sourceReadMax <= 4); assert.equal(embeddings, beforeEmbeddings);
  const manifest = backend.records.get(`chat-${targetId}/${VECTOR_INDEX_ID}`).data;
  assert.equal(manifest.chunkCount, count); assert.equal(manifest.dimensions, 768); assert.equal(events.at(-1), 'manifest');
  assert.ok(progress.some(value => value.completed === copied.length && value.total === copied.length));
  for (let i = 0; i < copied.length; i++) assert.deepEqual(backend.records.get(`chat-${targetId}/${copied[i]}`).data.rows, backend.records.get(`chat-${source.chatId}/${sourceManifest.shardIds[i]}`).data.rows);
  console.log(JSON.stringify({ vectorBatchFixture: { shards: copied.length, rows: count, dimensions: 768, packets, maxInflightBatch: maxActive, sourceReadMax, extraEmbeddingCalls: embeddings - beforeEmbeddings } }));
});
const vectors = texts => texts.map(text => text.includes('苹果') ? [1, 0] : [0, 1]);
async function sourceFixture() {
  const floorMemories = Array.from({ length: 8 }, (_, i) => ({
    floorId: `floor-${i + 1}`, floorMemoryId: `memory-${i + 1}`, assistantSeq: i + 1, sourceFloorIds: [`floor-${i + 1}`],
    sourceAssistantSeqs: [i + 1], summary: `约定报告${i}，过往剧情。`, chronology: [], participants: [], locations: [], commitments: [], openLoops: [], exactAnchors: [], events: [], actions: [], observations: [], privateCognition: [], informationTransfers: [],
  }));
  const canonicalContent = '苹果派的配方是六百克苹果和一百克黄油。这是当时的计划，尚未烤制。';
  return { status: 'ready', chatId: 'chat', narrativeGeneration: 'generation', headCheckpointId: 'head', rootRevision: 1,
    floorMemories, currentState: [], cseChanges: [], entities: [], coverage: { stableAiFloors: 8, stableThroughAssistantSeq: 8, rememberedAiFloors: 8, missingAssistantSeq: [], cseThroughAssistantSeq: 0, memoryComplete: true, cseCurrent: false },
    rawSources: [{ floorId: 'floor-1', assistantSeq: 1, floorMemoryId: 'memory-1', memoryFloorId: 'floor-1', memoryAssistantSeq: 1, canonicalContent, fingerprint: await hash(canonicalContent) }],
  };
}
function harness(source, { api = { embed: async (_config, texts) => vectors(texts) }, isEnabled = () => true } = {}) {
  const records = new Map(), calls = []; let current = source, route = config, identity = { chatId: source.chatId };
  const client = { get: async (_collection, id) => {
    if (!records.has(id)) throw Object.assign(new Error('not_found'), { status: 404 });
    const { recordId: _recordId, ...envelope } = records.get(id);
    return structuredClone(envelope);
  },
    put: async (collection, id, data, revision) => {
      assert.equal(revision, records.get(id)?.revision ?? 0);
      const record = { recordId: id, revision: revision + 1, data: structuredClone(data) }; records.set(id, record); calls.push({ collection, id }); return record;
    } };
  const index = createVectorIndex({ client, api, configProvider: () => route, identityProvider: () => identity, sourceProvider: async () => current, isEnabled });
  return { index, records, calls, client, setSource: value => { current = value; }, setConfig: value => { route = value; }, setIdentity: value => { identity = value; } };
}

test('perf34 向量首查与同文命中按轮计时，不记录内容',async()=>{
  const { createSendTimeline }=await import('../src/v3/send-timeline.js');
  const source=await sourceFixture(), h=harness(source,{api:createVectorApiClient({fetchImpl:async()=>Response.json({data:[{index:0,embedding:[1,0]}]})})});
  assert.equal((await h.index.build()).status,'ready');
  const timeline=createSendTimeline();
  for (const calls of [1,0]) {
    const signal=new AbortController().signal;
    const run=timeline.intercept(timeline.start('normal'),'normal')(1,{},signal);
    await h.index.query({source,queryContext:{text:'test-only-qa-private'},signal});
    run.finish(false,'ready');
    const row=timeline.snapshot(),requests=row.attempts[0].calls;
    assert.equal(requests.length,calls);
    const vector=row.attempts[0].vector;
    assert.ok(vector.memoryHitMs<=vector.eligibleMs && vector.scoreMs<=vector.verifyMs && vector.verifyMs<=vector.endMs);
    assert.equal(vector.cacheHitMs!=null,!calls);
    if(calls){
      const c=requests[0];
      assert.equal(c.kind,'vector');
      assert.ok(c.fetchMs<=c.responseMs && c.responseMs<=c.endMs);
    }
    assert.doesNotMatch(JSON.stringify(row),/test-only|test-key|vector.invalid/);
  }
});

test('向量查询文本在6000字符内逐字保留，长上下文保留完整本轮输入', async t => {
  const latest = `本轮苹果问题:${'新'.repeat(3900)}本轮问题结束。`;
  const longContext = length => buildRecallQueryContext({ coreChat: [
    { is_user: true, mes: '旧'.repeat(length) },
    { is_user: false, mes: '邻'.repeat(length) },
    { is_user: true, mes: latest },
  ] });
  const cases = [
    { name: '短查询', context: { text: '用户：苹果  原文\nAI：背景', latestUserText: '不能替换短查询' }, expected: '用户：苹果  原文\nAI：背景' },
    { name: '恰好6000字符', context: { text: '界'.repeat(6000), latestUserText: '不能替换边界查询' }, expected: '界'.repeat(6000) },
    { name: '本轮输入全部被旧截断丢弃', context: longContext(4000) },
    { name: '本轮输入尾部被旧截断丢弃', context: longContext(2000) },
    { name: '背景裁剪不拆开emoji', context: { text: '旧'.repeat(7000), latestUserText: latest, backgroundText: `${'😀'.repeat(3999)}邻` } },
    { name: '没有独立本轮字段的旧调用', context: { text: '旧'.repeat(7000) }, expected: '旧'.repeat(6000) },
  ];
  for (const { name, context, expected } of cases) await t.test(name, async () => {
    const requests = [];
    const api = createVectorApiClient({ fetchImpl: async (_url, options) => {
      const { input } = JSON.parse(options.body);
      requests.push(input);
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) });
    } });
    const source = await sourceFixture(), h = harness(source, { api });
    assert.equal((await h.index.build()).status, 'ready');
    requests.length = 0;
    const recordsBefore = structuredClone([...h.records]);
    const result = await h.index.query({ source, queryContext: context });
    assert.equal(result.diagnostic.status, 'ready');
    assert.equal(requests.length, 1, '一次查询只发原有的一次embedding请求');
    assert.equal(requests[0].length, 1, '不拆成多个查询');
    const [text] = requests[0];
    assert.ok(text.length <= 6000);
    assert.ok(text.isWellFormed(), '实际embedding输入不含裁剪产生的孤立代理项');
    if (expected !== undefined) assert.equal(text, expected);
    else {
      assert.equal(context.latestUserText, latest);
      assert.ok(text.includes(latest), '实际embedding输入保留完整本轮问题');
      assert.ok(text.includes('邻'), '剩余预算仍携带邻近背景');
    }
    assert.deepEqual([...h.records], recordsBefore, '查询不写入或重建索引');
  });
});

test('perf22 索引驻留取样按会话隔离，不触发构建、查询或存储写入', async () => {
  const source=await sourceFixture(), h=harness(source);
  const sample=()=>h.index.recallIndexSample(source.chatId);
  assert.deepEqual(sample(),{index:'absent'});
  assert.equal(h.calls.length,0);
  await h.index.build();
  const ready=sample();
  assert.equal(ready.index,'resident');
  assert.ok(Number.isSafeInteger(ready.load));
  assert.deepEqual(h.index.recallIndexSample('other'),{index:'absent'});
  const writes=h.calls.length, state=h.index.getState();
  for (let i=0;i<100;i++) assert.deepEqual(sample(),ready);
  assert.equal(h.calls.length,writes);
  assert.deepEqual(h.index.getState(),state);
  h.index.abortAll();
  assert.deepEqual(sample(),{index:'absent'});
});

test('已读manifest只服务索引读取，查询回执仍独立保留', async () => {
  const source = await sourceFixture(), h = harness(source);
  await h.index.query({ source, queryContext: { text: '苹果' } });
  const receipt = h.index.getState().query;
  assert.equal(h.index.getState().indexAvailability, undefined, '索引提示不再从查询暖缓存投影');
  await h.index.readIndexStatus({ chatId: source.chatId, narrativeGeneration: source.narrativeGeneration });
  assert.equal(h.index.getState().query, receipt, '单manifest读取不改写已完成的查询回执');
});

test('无目录能力时只读当前manifest，缺少正式索引保持未核实状态', async () => {
  const chatId = 'direct-count-chat', narrativeGeneration = 'generation-current';
  const route = { ...config }, records = new Map(), gets = [], sourceCalls = [], embeds = [], puts = [];
  let enabled = true, identityReads = 0, readFailure = null;
  const index = createVectorIndex({
    client: { async get(collection, id) { gets.push({ collection, id }); if (readFailure) throw readFailure; if (!records.has(id)) throw Object.assign(new Error('not_found'), { status: 404 }); return structuredClone(records.get(id)); },
      async put(...args) { puts.push(args); } },
    api: { async embed(...args) { embeds.push(args); return []; } }, configProvider: () => route,
    sourceProvider: async () => { sourceCalls.push(true); throw new Error('readIndexStatus must not project source'); },
    identityProvider: () => { identityReads += 1; throw new Error('readIndexStatus must not read session identity'); }, isEnabled: () => enabled,
  });
  assert.deepEqual(await index.readIndexStatus({ chatId, narrativeGeneration }), { status: 'unverified' });
  assert.deepEqual(gets, [{ collection: `chat-${chatId}`, id: VECTOR_INDEX_ID }]);
  assert.equal(identityReads, 0); assert.equal(sourceCalls.length, 0); assert.equal(embeds.length, 0); assert.equal(puts.length, 0);

  const modelKey = await hash(JSON.stringify([route.url, route.model, route.dimensions]));
  const manifest = count => ({ recordId: VECTOR_INDEX_ID, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache', chatId,
    narrativeGeneration, modelKey, dimensions: 2, shardIds: [], chunkCount: count } });
  records.set(VECTOR_INDEX_ID, manifest(0));
  assert.deepEqual(await index.readIndexStatus({ chatId, narrativeGeneration }), { status: 'unverified' }, '空manifest不能证明没有已保存分片');
  records.set(VECTOR_INDEX_ID, manifest(7));
  assert.deepEqual(await index.readIndexStatus({ chatId, narrativeGeneration }), { status: 'ready', chunkCount: 7 });
  records.set(VECTOR_INDEX_ID, { ...manifest(7), data: { ...manifest(7).data, chatId: 'other-chat' } });
  await assert.rejects(index.readIndexStatus({ chatId, narrativeGeneration }), { code: 'VECTOR_CACHE_OWNER_MISMATCH' }, 'manifest归属冲突不能误报为零');
  records.set(VECTOR_INDEX_ID, manifest(7));
  assert.deepEqual(await index.readIndexStatus({ chatId, narrativeGeneration: 'old-generation' }), { status: 'unverified' }, '旧代际索引不能证明当前聊天没有断点');
  route.model = 'changed-model';
  assert.deepEqual(await index.readIndexStatus({ chatId, narrativeGeneration }), { status: 'unverified' }, '旧配置索引不能证明新模型没有断点');
  records.set(VECTOR_INDEX_ID, { recordId: VECTOR_INDEX_ID, revision: 2, data: { schemaVersion: 1, recordType: 'unexpected' } });
  await assert.rejects(index.readIndexStatus({ chatId, narrativeGeneration }), { code: 'VECTOR_CACHE_INVALID' }, '损坏manifest不得伪报为0');
  readFailure = Object.assign(new Error('backend failure'), { code: 'BACKEND_UNAVAILABLE' });
  await assert.rejects(index.readIndexStatus({ chatId, narrativeGeneration }), { code: 'BACKEND_UNAVAILABLE' }, '真实读取失败继续明确失败');
  enabled = false; const before = gets.length;
  assert.deepEqual(await index.readIndexStatus({ chatId, narrativeGeneration }), { status: 'disabled' });
  assert.equal(gets.length, before, '向量关闭时不读取manifest');
});

async function rawFloor(source, seq, content = `第${seq}楼的原文苹果内容。`) {
  return { floorId: `floor-${seq}`, assistantSeq: seq, floorMemoryId: `memory-${seq}`, memoryFloorId: `floor-${seq}`,
    memoryAssistantSeq: seq, canonicalContent: content, fingerprint: await hash(content) };
}

test('TT 冷查拒绝原生解码会忽略的空白，也拒绝非法字母、截断和内部填充', async t => {
  const saved = globalThis.__TAURITAVERN__, decode = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
  t.after(() => {
    if (saved === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = saved;
    if (decode) Object.defineProperty(Uint8Array, 'fromBase64', decode);
  });
  globalThis.__TAURITAVERN__ = { api:{ extension:{ store:{} } } };
  const source = await sourceFixture(), h = harness(source);
  assert.equal((await h.index.build()).status, 'ready');
  const row = h.records.get(h.records.get(VECTOR_INDEX_ID).data.shardIds[0]).data.rows[0];
  const good = row.vector;
  const query = () => createVectorIndex({ client:h.client, api:{embed:async (_,texts)=>vectors(texts)},
    configProvider:()=>config, identityProvider:()=>({chatId:source.chatId}), sourceProvider:async()=>source })
    .query({ source, queryContext:{ text:'苹果' } });
  for (const modern of decode ? [true, false] : [false]) {
    if (!modern && decode) Object.defineProperty(Uint8Array, 'fromBase64', { ...decode, value:undefined });
    row.vector = good;
    const ok = await query();
    assert.equal(ok.diagnostic.status, 'ready');
    assert.ok(ok.candidates.length);
    for (const invalid of [...[' ', '\n', '\t', '\f', '\r', '\v', '\u00a0', '%', '=', '-', '_'].map(c=>good.slice(0,3)+c+good.slice(3)),
      good.slice(0, -5), good+'=', '', 'A'.repeat(44001)]) {
      row.vector = invalid;
      const result = await query();
      assert.notEqual(result.diagnostic.status, 'ready');
      assert.deepEqual(result.candidates, []);
    }
  }
});

for (const platform of ['Windows','Android']) for (const length of [1041,4097]) test(platform+(length===1041
  ?' TT perf42 向量评分每 256 行仍让行，手停或重置索引后不得交回结果'
  :' TT perf43 大索引快速评分仍让行，手停或重置索引后不得交回结果'), async t => {
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({length},(_,i)=>rawFloor(source,i+1)));
  const h = harness(source);
  assert.equal((await h.index.build()).status,'ready');
  for (const [key,value] of Object.entries({
    __TAURITAVERN__: {api:{extension:{store:{}}}}, navigator:{userAgentData:{platform}},
    document:{hidden:false,visibilityState:'visible'}, scheduler:{},
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  if(length===4097)t.mock.method(Date,'now',()=>1700000000000);
  for (const mode of ['normal','reject','abort','reset']) {
    let calls=0, posts=0, turns=0;
    const controller=new AbortController();
    const index=createVectorIndex({ client:h.client, api:{embed:async(_,texts)=>{calls++;return vectors(texts);}},
      configProvider:()=>config,identityProvider:()=>({chatId:source.chatId}),sourceProvider:async()=>source });
    scheduler.yield=async()=>{if(calls)turns++;};
    scheduler.postTask=async fn=>{
      if(calls) {
        posts++;
        if(mode==='reject')throw Error('unsupported');
        if(mode==='abort')controller.abort();
        if(mode==='reset')index.abortAll();
      }
      fn();
    };
    const result=await index.query({source,queryContext:{text:'苹果'},signal:controller.signal});
    assert.equal(calls,1);
    if (mode==='normal'||mode==='reject') {
      assert.equal(turns,2);
      assert.equal(posts,mode==='reject'||length===4097?1:2);
      assert.deepEqual(result.candidates.map(row=>row.witness.assistantSeq),Array.from({length:12},(_,i)=>i+1));
    } else {
      assert.equal(posts,1);
      assert.deepEqual(result.candidates,[]);
      assert.notEqual(result.diagnostic.status,'ready');
    }
  }
});

test('TT 千条以上仍逐维评分，奇数维和同分边界与全排序的 12 条及相似度一致', async t => {
  const saved = globalThis.__TAURITAVERN__;
  t.after(() => { if (saved === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = saved; });
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({length: 1041}, (_, i) => rawFloor(source, i+1)));
  const api = { embed: async (_cfg, texts) => texts.map((text,i) => Array.from({length:67},
    (_,j) => Math.cos((text.length%11+i%7+0.2)*(j+1)) * (j%2 ? 1e-4 : 1))) };
  const h = harness(source, { api });
  assert.equal((await h.index.build()).status, 'ready');
  const query = async tt => {
    if (tt) globalThis.__TAURITAVERN__ = { api:{ extension:{ store:{} } } };
    else delete globalThis.__TAURITAVERN__;
    const index = createVectorIndex({ client:h.client, api, configProvider:()=>config,
      identityProvider:()=>({chatId:source.chatId}), sourceProvider:async()=>source });
    return index.query({ source, queryContext:{ text:'奇数维混合同分候选' } });
  };
  const reference = await query(false), result = await query(true);
  assert.equal(result.diagnostic.status, 'ready');
  assert.equal(result.candidates.length, 12);
  assert.deepEqual(result.candidates, reference.candidates);
  // Use the same warm snapshot. Every eligibility decision must be rebuilt
  // from this request, even when only one part of the source key changes.
  const index = createVectorIndex({ client:h.client, api, configProvider:()=>config,
    identityProvider:()=>({chatId:source.chatId}), sourceProvider:async()=>source });
  const check = async (first, duplicate = null, covered = false) => {
    const current = { ...source, rawSources:[first, ...source.rawSources.slice(1), ...(duplicate ? [duplicate] : [])],
      bodyMatch:{recentBodyFloorIds:covered ? [first.floorId] : []} };
    return (await index.query({ source:current, queryContext:{text:'检查本轮范围'}, eligibleFloorMemoryIds:['revised'] })).candidates;
  };
  const first = {...source.rawSources[0],floorMemoryId:'revised'};
  const live = await check(first);
  assert.equal(live.length,1);
  assert.equal(live[0].witness.floorMemoryId,'revised');
  assert.deepEqual(await check(first,null,true),[]);
  for (const patch of [{floorId:'other'},{assistantSeq:2048},{memoryFloorId:'other'},{memoryAssistantSeq:2048},
    {fingerprint:await hash('另一段原文')},{floorMemoryId:'earlier'}]) {
    assert.deepEqual(await check({...first,...patch}),[],JSON.stringify(patch));
  }
  assert.deepEqual(await check({...first,assistantSeq:2048},first),live);
  assert.deepEqual(await check(first,{...first,floorMemoryId:'earlier'}),[]);
  assert.deepEqual(await check(first),live);
});

test('TT 超过 32 个分片时不同向量独立归一化，复用临时参数不污染下一行', async t => {
  const saved = globalThis.__TAURITAVERN__;
  t.after(() => { if (saved === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = saved; });
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({length: 513}, (_, i) => rawFloor(source, i+1)));
  const api = { embed: async (_cfg, texts) => texts.map((text,i) => Array.from({length:257},
    (_,j) => Math.sin((text.length+i+0.5)*(1+j)) * (i%3===0 ? 1e-12 : i%3===1 ? 1e12 : 1))) };
  const h = harness(source, { api });
  assert.equal((await h.index.build()).status, 'ready');
  const ids = h.records.get(VECTOR_INDEX_ID).data.shardIds;
  assert.ok(ids.length > 32);
  const query = async tt => {
    if (tt) globalThis.__TAURITAVERN__ = { api:{ extension:{ store:{} } } };
    else delete globalThis.__TAURITAVERN__;
    const index = createVectorIndex({ client:h.client, api, configProvider:()=>config,
      identityProvider:()=>({chatId:source.chatId}), sourceProvider:async()=>source });
    return index.query({ source, queryContext:{ text:'重复装载向量校验' } });
  };
  const native = await query(false), tt = await query(true);
  assert.equal(tt.diagnostic.status,'ready');
  assert.equal(tt.candidates.length,12);
  assert.deepEqual(tt.candidates,native.candidates);
  const last = h.records.get(ids.at(-1)).data.rows.at(-1);
  const invalid = new Float32Array(257); invalid[128] = NaN;
  last.vector = Buffer.from(invalid.buffer).toString('base64');
  assert.equal((await query(true)).diagnostic.status,'unavailable');
});

test('TT 冷读和原生 ST 的分数、顺序逐项一致，坏向量须拒绝', async t => {
  const saved = globalThis.__TAURITAVERN__;
  t.after(() => { if (saved === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = saved; });
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({length: 17}, (_, i) => rawFloor(source, i+1)));
  for (const dimensions of [2, 768, 1024, 8192]) {
    const api = { embed: async (_config, texts) => texts.map((_, i) =>
      Array.from({ length: dimensions }, (unused, j) => Math.cos(0.17 * (j + i + 1)) * (j % 2 ? -1 : 1))) };
    const h = harness(source, { api });
    assert.equal((await h.index.build()).status, 'ready');
    const first = h.records.get(VECTOR_INDEX_ID).data.shardIds[0];
    const record = h.records.get(first).data.rows[0];
    const query = async native => {
      if (native) delete globalThis.__TAURITAVERN__;
      else globalThis.__TAURITAVERN__ = { api: { extension: { store: {} } } };
      const fresh = createVectorIndex({ client: h.client, api, configProvider: () => config,
        identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
      return fresh.query({ source, queryContext: { text: '冷读归一化' } });
    };
    const expected = await query(true), actual = await query(false);
    assert.equal(actual.diagnostic.status, 'ready');
    assert.equal(actual.candidates.length, 12);
    assert.deepEqual(actual.candidates, expected.candidates);
    if (dimensions === 1024) {
      for (const bad of [new Float32Array(1), ...[NaN, Infinity, -Infinity, 0].map(n => new Float32Array(dimensions).fill(n))]) {
        record.vector = Buffer.from(bad.buffer).toString('base64');
        for (const native of [false, true]) {
          const result = await query(native);
          assert.equal(result.diagnostic.status, 'unavailable');
          assert.deepEqual(result.candidates, []);
        }
      }
    }
  }
});

test('TT 新目录核对原文片段并保留冷索引预热，旧目录、缺片、切档和 CAS 竞争保留保护', async t => {
  const saved = globalThis.__TAURITAVERN__;
  globalThis.__TAURITAVERN__ = { api: { extension: { store: {} } } };
  t.after(() => { if (saved === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = saved; });
  for (const mode of ['same', 'id', 'boundary', 'legacy', 'badProof', 'missing', 'repeated', 'edit', 'switch', 'cas', 'owner', 'generation']) {
    await t.test(mode, async () => {
      const source = await sourceFixture();
      source.rawSources = await Promise.all(Array.from({ length: 17 }, (_, i) => rawFloor(source, i+1, '相同的合成正文。')));
      if (mode === 'repeated') source.rawSources.push({ ...source.rawSources[0] });
      const h = harness(source);
      await h.index.build();
      const old = h.records.get(VECTOR_INDEX_ID), reads = [], sent = [], oldIds = [...old.data.shardIds];
      assert.match(old.data.ttSourceProof, /^v1:[0-9a-f]{64}$/);
      const client = { get: async (c, id) => { reads.push(id); return h.client.get(c, id); },
        put: async (...args) => {
          if (mode === 'cas' && args[1] === VECTOR_INDEX_ID) throw Object.assign(new Error('race'), { status: 409 });
          return h.client.put(...args);
        } };
      const api = { embed: async (_, texts) => { sent.push(...texts); return vectors(texts); } };
      const cold = createVectorIndex({ client, api, configProvider: () => config,
        identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => {
          if (mode === 'switch') queueMicrotask(() => cold.abortAll());
          return source;
        } });
      if (mode !== 'same' && mode !== 'boundary') source.rawSources[15].floorMemoryId = 'new-id';
      if (mode === 'boundary') [source.rawSources[15], source.rawSources[16]] = [source.rawSources[16], source.rawSources[15]];
      if (mode === 'legacy') delete old.data.ttSourceProof;
      if (mode === 'badProof') old.data.ttSourceProof = 'v1:' + '0'.repeat(64);
      if (mode === 'missing') h.records.delete(oldIds[1]);
      if (mode === 'repeated') source.rawSources[17] = { ...source.rawSources[1] };
      if (mode === 'edit' || mode === 'cas') source.rawSources[16] = await rawFloor(source, 17, '修改过的正文。');
      if (mode === 'owner') old.data.chatId = 'other';
      if (mode === 'generation') source.narrativeGeneration = 'other';
      const result = await cold.updateIncrementally();
      if (mode === 'edit' || mode === 'repeated') {
        assert.equal(result.status, 'ready');
        assert.equal(sent.length, mode === 'edit' ? 1 : 0);
        assert.notEqual(h.records.get(VECTOR_INDEX_ID).data.ttSourceProof, old.data.ttSourceProof);
        return;
      }
      assert.equal(h.records.get(VECTOR_INDEX_ID), old);
      if (['cas', 'owner', 'switch', 'generation'].includes(mode)) {
        assert.equal(result.status, ({ cas:'error', owner:'error', switch:'cancelled', generation:'notIndexed' })[mode]);
        return;
      }
      assert.equal(result.status, mode === 'missing' ? 'notIndexed' : 'unchanged');
      assert.equal(sent.length, 0);
      assert.deepEqual(old.data.shardIds, oldIds);
      if (mode !== 'same') assert.ok(oldIds.every(id => reads.includes(id)));
      else assert.deepEqual(reads, [VECTOR_INDEX_ID]);
      if (mode === 'id' || mode === 'boundary') {
        reads.length = 0;
        const q = await cold.query({ source, queryContext: { text: '合成查询' } });
        assert.equal(q.diagnostic.status, 'ready');
        assert.ok(q.candidates.length > 0);
        assert.deepEqual(reads, []);
      }
      if (mode === 'missing') {
        const q = await cold.query({ source, queryContext: { text: '合成查询' } });
        assert.equal(q.diagnostic.status, 'unavailable');
        assert.deepEqual(q.candidates, []);
        assert.ok(reads.includes(oldIds[1]));
      }
    });
  }
});

test('TT 增量目录核对计时保留全部原文见证，原地编辑仍只补一条', async t => {
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({ length: 17 }, (_, i) => rawFloor(source, i + 1)));
  const ttTiming = createTtTiming();
  t.after(() => ttTiming.cancel());
  const sent = [];
  const api = { embed: async (_, texts) => { sent.push(...texts); return texts.map(() => [1, 0]); } };
  const h = harness(source, { api });
  await h.index.build();
  sent.length = 0;
  const fresh = () => createVectorIndex({ client: h.client, api, ttTiming, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  const open = ttTiming.begin();
  open.target = source.chatId;
  assert.equal((await fresh().updateIncrementally()).status, 'unchanged');
  const v = ttTiming.snapshot().open.vector;
  assert.equal(v.unchangedBy, 'shardIds');
  assert.equal(v.witnessBatches, 2);
  assert.equal(v.chunks, 17);
  assert.equal(v.shardReads, 0);
  assert.equal(v.manifestReads, 1);
  assert.ok(v.characters > 0 && v.stages.splitMs >= 0 && v.stages.signatureMs >= 0 && v.stages.witnessMs >= 0);
  assert.deepEqual(sent, []);
  const edited = source.rawSources[16], text = edited.canonicalContent + '内容变化';
  const { sha256 } = await import('../src/identity.js');
  source.rawSources[16] = { ...edited, canonicalContent: text, fingerprint: await sha256(text) };
  assert.equal((await fresh().updateIncrementally()).status, 'ready');
  const changed = ttTiming.snapshot().open.vector;
  assert.equal(changed.newChunks, 1);
  assert.equal(changed.reusedChunks, 16);
  assert.deepEqual(sent, [text]);
  assert.ok(!JSON.stringify(changed).includes(text));
});

test('全部重建不复用热缓存或磁盘分片，重复执行仍逐段请求，之后普通续建和增量继续复用', async () => {
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({ length: 17 }, (_, i) => rawFloor(source, i + 1)));
  const sent = [];
  let generation = 0;
  const api = { embed: async (_, texts) => { sent.push(...texts); return texts.map(() => generation ? [0, 1] : [1, 0]); } };
  const h = harness(source, { api });
  const freshIndex = () => createVectorIndex({ client: h.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  const manifest = () => h.records.get(VECTOR_INDEX_ID).data;
  await h.index.build();
  let prior = manifest();
  for (const index of [h.index, freshIndex()]) {
    sent.length = 0; generation++;
    assert.deepEqual(await index.rebuild(), { status: 'ready', chunkCount: 17 });
    assert.deepEqual(sent, source.rawSources.map(row => row.canonicalContent));
    assert.equal(index.getState().buildDiagnostic.reusedChunks, 0);
    assert.equal(index.getState().buildDiagnostic.newChunks, 17);
    assert.ok(manifest().shardIds.every(id => !prior.shardIds.includes(id)));
    assert.notEqual(manifest().rebuildId, prior.rebuildId);
    prior = manifest();
    sent.length = 0;
    assert.equal((await freshIndex().updateIncrementally()).status, 'unchanged');
    await freshIndex().build();
    assert.deepEqual(sent, []);
    assert.deepEqual(manifest().shardIds, prior.shardIds);
  }
  source.rawSources.push(await rawFloor(source, 18));
  await freshIndex().updateIncrementally();
  assert.deepEqual(sent, [source.rawSources.at(-1).canonicalContent]);
  assert.equal(manifest().rebuildId, prior.rebuildId);
  assert.equal(manifest().shardIds[0], prior.shardIds[0]);
});

test('重建途中取消、断网、换聊、来源增减、提交冲突或无正文均不改动上版分片', async t => {
  for (const mode of ['cancel', 'disconnect', 'switch', 'edit', 'add', 'delete', 'conflict', 'empty']) await t.test(mode, async () => {
    const source = await sourceFixture();
    source.rawSources = await Promise.all(Array.from({ length: 17 }, (_, i) => rawFloor(source, i + 1)));
    let rebuilding = false, batch = 0;
    const h = harness(source, { api: { embed: async (_, texts) => {
      if (rebuilding && ++batch === 2) {
        if (mode === 'cancel') h.index.abortAll({ userInitiated: true });
        if (mode === 'disconnect') throw new Error('offline');
        if (mode === 'switch') h.setIdentity({ chatId: 'other' });
        if (mode === 'edit') h.setSource({ ...source, rawSources: [await rawFloor(source, 1, '迟到的修改'), ...source.rawSources.slice(1)] });
        if (mode === 'add') h.setSource({ ...source, rawSources: [...source.rawSources, await rawFloor(source, 18)] });
        if (mode === 'delete') h.setSource({ ...source, rawSources: source.rawSources.slice(1) });
      }
      return texts.map(() => rebuilding ? [0, 1] : [1, 0]);
    } } });
    await h.index.build();
    const previous = structuredClone(h.records);
    if (mode === 'empty') h.setSource({ ...source, rawSources: [] });
    if (mode === 'conflict') {
      const put = h.client.put;
      h.client.put = async (...args) => { if (args[1] === VECTOR_INDEX_ID) throw Object.assign(new Error('conflict'), { status: 409 }); return put(...args); };
    }
    rebuilding = true;
    const expected = { cancel: 'VECTOR_ABORTED', disconnect: 'VECTOR_EMBEDDING_FAILED', switch: 'VECTOR_ABORTED',
      conflict: 'VECTOR_SAVE_FAILED', empty: 'VECTOR_SOURCE_EMPTY' }[mode] ?? 'VECTOR_SOURCE_CHANGED';
    await assert.rejects(h.index.rebuild(), { code: expected });
    assert.equal(batch, mode === 'empty' ? 0 : 2);
    for (const [id, row] of previous) assert.deepEqual(h.records.get(id), row);
    assert.equal(h.index.getState().active, false);
  });
});

async function vectorReachableFixture() {
  const content1 = '林在第一楼说苹果烘焙计划。';
  const content2 = '第二楼继续记录配方和实际准备。';
  const root = { chatId: 'chat', narrativeGeneration: 'generation', headCheckpointId: 'head-1', sourceSnapshotFingerprint: 'sha256:source-v1' };
  const floors = [
    { id: 'floor-1', assistantSeq: 1, content: { canonicalContent: content1 } },
    { id: 'floor-2', assistantSeq: 2, content: { canonicalContent: content2 } },
  ];
  const floorMemories = [{ id: 'memory-2', floorId: 'floor-2', recordStatus: 'active', sourceFloorIds: ['floor-1', 'floor-2'],
    sourceFloorSnapshots: [{ floorId: 'floor-1', canonicalContent: content1 }, { floorId: 'floor-2', canonicalContent: content2 }],
    summary: { effectiveSource: 'user', userText: '人工整理摘要供旧回执核验。' } }];
  return { status: 'ready', root, rootRevision: 1, checkpoint: { id: 'head-1' }, floors, floorMemories,
    entities: [], stateDeltas: [], currentStates: [], baseline: null };
}

async function branchVectorFixture(chatId = 'vector-source', generation = 'vector-source-generation', count = 2) {
  const floors = [], floorMemories = [];
  for (let index = 1; index <= count; index += 1) {
    const floorId = `branch-floor-${index}`, memoryId = `branch-memory-${index}`;
    const canonicalContent = index === 1 ? '苹果前缀楼的有效原文。' : `分支截止后的未来楼 ${index}。`;
    floors.push({ id: floorId, assistantSeq: index, content: { canonicalContent } });
    floorMemories.push({ id: memoryId, floorId, recordStatus: 'active', sourceFloorIds: [floorId],
      sourceFloorSnapshots: [{ floorId, canonicalContent }] });
  }
  return { status: 'ready', root: { chatId, narrativeGeneration: generation, headCheckpointId: 'branch-head' },
    floors, floorMemories, entities: [], stateDeltas: [], currentStates: [], baseline: null };
}

function vectorBackend() {
  const records = new Map(), calls = [], gets = [];
  const client = {
    async get(collection, id) {
      const key = `${collection}/${id}`, value = records.get(key);
      gets.push({ collection, id });
      if (!value) throw Object.assign(new Error('not_found'), { status: 404 });
      return { ...structuredClone(value), recordId: id };
    },
    async put(collection, id, data, revision) {
      const key = `${collection}/${id}`, current = records.get(key);
      if ((current?.revision ?? 0) !== revision) throw Object.assign(new Error('conflict'), { status: 409 });
      const value = { revision: revision + 1, data: structuredClone(data) };
      records.set(key, value); calls.push({ collection, id, revision });
      return structuredClone(value);
    },
  };
  return { records, calls, gets, client };
}

function committedMemoryState(source, floors = source.rawSources) {
  return { status: 'ready', chatId: source.chatId, narrativeGeneration: source.narrativeGeneration,
    headCheckpointId: source.headCheckpointId ?? 'head', memorySnapshotStatus: 'ready', memorySyncStatus: 'idle', memoryWorkBusy: false,
    activeExtraction: false, qianshiHistoryActive: false,
    floors: floors.map(raw => ({ floorId: raw.floorId, assistantSeq: raw.assistantSeq, canonicalFingerprint: raw.fingerprint,
      rawFingerprint: raw.fingerprint, memoryId: raw.floorMemoryId, status: 'ready' })) };
}
function autoMemoryFixture(getState, listeners) {
  return { getState, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    getVectorScheduleKey: () => {
      const state = getState();
      return JSON.stringify([state.narrativeGeneration, state.floors.filter(floor => floor.status === 'ready')
        .map(floor => [floor.floorId, floor.assistantSeq, floor.canonicalFingerprint])]);
    } };
}
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), '异步索引状态按时收敛');
}

test('旧摘要索引增量跳过时结束复制诊断状态', async () => {
  const source = await sourceFixture(); source.rawSources = [];
  const h = harness(source);
  const modelKey = await hash(JSON.stringify([config.url, config.model, config.dimensions]));
  const shardId = `${VECTOR_SHARD_PREFIX}${'a'.repeat(40)}`;
  const summary = '中性旧摘要';
  const witness = { sourceKind: 'userSummary', floorId: 'floor-1', assistantSeq: 1, floorMemoryId: 'memory-1',
    memoryFloorId: 'floor-1', memoryAssistantSeq: 1, offset: 0, length: 2,
    fingerprint: await hash(summary), textFingerprint: await hash(summary.slice(0, 2)) };
  h.records.set(shardId, { recordId: shardId, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
    chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey, rows: [{ witness, vector: 'AACAPwAAAAA=' }] } });
  h.records.set(VECTOR_INDEX_ID, { recordId: VECTOR_INDEX_ID, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
    chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey, dimensions: 2, shardIds: [shardId], chunkCount: 1 } });

  assert.deepEqual(await h.index.updateIncrementally(), { status: 'legacySummaryOnly' });
  const state = h.index.getState();
  assert.equal(state.active, false);
  assert.equal(state.updating, false);
  assert.equal(state.buildDiagnostic.status, 'skipped');
  assert.equal(state.buildDiagnostic.phase, 'cache');
});

test('不可用的自动更新器仍提供安全的空生命周期接口', () => {
  const updater = createVectorAutoUpdater();
  assert.equal(typeof updater.refresh, 'function');
  assert.doesNotThrow(() => updater.refresh());
  assert.doesNotThrow(() => updater.dispose());
});

test('向量原文reader逐次轻读root并仅借用完全匹配的已验证来源图', async () => {
  const reachable = await vectorReachableFixture(); reachable.cseUnavailable = true;
  let rootReads = 0, reachableReads = 0;
  const store = {
    readRoot: async () => { rootReads++; return { status: 'ready', data: reachable.root, revision: reachable.rootRevision }; },
    readReachable: async () => { rootReads++; reachableReads++; return reachable; },
  };
  const selected = selectRecallMemories(reachable);
  const expected = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
  const fullRecall = await projectRecallSource(reachable, () => new Date('2026-10-08T00:00:00.000Z'));
  const warm = await readVectorSource({ store, targetIdentity: { chatId: 'chat' }, cachedReachable: reachable });
  assert.equal(warm.status, 'ready');
  assert.deepEqual(warm.rawSources, expected.rawSources);
  assert.deepEqual(warm.rawSources, fullRecall.rawSources, '薄读复用正式召回投影选出的同一原文、包括CSE不可用时的既有降级');
  assert.equal('summarySources' in warm, false, '索引reader不构造旧摘要见证材料');
  assert.deepEqual(warm.sourceReadAttempts, { lightweightRootReads: 1, reachableReads: 0, exitPoint: 'validatedSnapshot' });
  assert.equal(rootReads, 1); assert.equal(reachableReads, 0);

  const next = structuredClone(reachable);
  next.rootRevision = 2; next.root = { ...next.root, headCheckpointId: 'head-2', sourceSnapshotFingerprint: 'sha256:source-v2' };
  next.checkpoint = { id: 'head-2' };
  const missStore = { ...store,
    readRoot: async () => { rootReads++; return { status: 'ready', data: next.root, revision: next.rootRevision }; },
    readReachable: async () => { rootReads++; reachableReads++; return next; }, };
  const cold = await readVectorSource({ store: missStore, targetIdentity: { chatId: 'chat' }, cachedReachable: reachable });
  assert.equal(cold.status, 'ready');
  assert.deepEqual(cold.sourceReadAttempts, { lightweightRootReads: 1, reachableReads: 1, exitPoint: 'ready' });
  assert.equal(rootReads, 3, '冷fallback计入显式root读和原readReachable内部root读');
  assert.equal(reachableReads, 1, 'root版本不匹配只触发既有完整校验回退');
});

test('向量root等待读取结束后取最新已验证图，启动期间完成加载不重复读全图', async () => {
  const reachable = await vectorReachableFixture();
  let current = null, release, reachableReads = 0, snapshotReads = 0;
  const root = new Promise(resolve => { release = resolve; });
  const store = { readRoot: () => root, readReachable: async () => { reachableReads++; return reachable; } };
  const pending = readVectorSource({ store, targetIdentity: { chatId: 'chat' }, getReachable: () => { snapshotReads++; return current; } });
  assert.equal(snapshotReads, 0);
  current = reachable;
  release({ status: 'ready', data: reachable.root, revision: reachable.rootRevision });
  const result = await pending;
  assert.equal(result.status, 'ready');
  assert.equal(snapshotReads, 1);
  assert.equal(reachableReads, 0);
  assert.equal(result.sourceReadAttempts.exitPoint, 'validatedSnapshot');
  const selected = selectRecallMemories(reachable);
  assert.deepEqual(result.rawSources, (await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false })).rawSources);
});

test('向量延后取图仍逐项核验root版本与目标，失配照常读取正式图', async () => {
  const reachable = await vectorReachableFixture();
  for (const mutate of [value => { value.root.chatId = 'other-chat'; }, value => { value.rootRevision++; }, value => { value.root.headCheckpointId = 'changed'; }, value => { value.root.narrativeGeneration++; }, value => { value.root.sourceSnapshotFingerprint = 'changed'; }]) {
    const changed = structuredClone(reachable); mutate(changed);
    let reads = 0;
    const result = await readVectorSource({ targetIdentity: { chatId: 'chat' }, getReachable: () => changed,
      store: { readRoot: async () => ({ status: 'ready', data: reachable.root, revision: reachable.rootRevision }), readReachable: async () => { reads++; return reachable; } } });
    assert.equal(result.status, 'ready');
    assert.equal(reads, 1);
    assert.equal(result.sourceReadAttempts.exitPoint, 'ready');
  }
});

test('正式vector build两阶段都复用命中快照，不读完整图或完整召回DTO', async () => {
  const reachable = await vectorReachableFixture(), records = new Map();
  let rootReads = 0, reachableReads = 0, embeds = 0;
  const store = {
    readRoot: async () => { rootReads++; return { status: 'ready', data: reachable.root, revision: reachable.rootRevision }; },
    readReachable: async () => { reachableReads++; return reachable; },
  };
  const stages = [];
  const sourceProvider = async task => {
    stages.push(task.stage);
    return readVectorSource({ store, targetIdentity: task.targetIdentity, cachedReachable: reachable });
  };
  const client = { get: async (_collection, id) => {
    if (!records.has(id)) throw Object.assign(new Error('missing'), { status: 404 });
    const { recordId: _id, ...value } = records.get(id); return structuredClone(value);
  }, put: async (_collection, id, data, revision) => {
    const record = { recordId: id, revision: revision + 1, data: structuredClone(data) }; records.set(id, record); return record;
  } };
  const index = createVectorIndex({ client, configProvider: () => config, identityProvider: () => ({ chatId: 'chat' }),
    sourceProvider, api: { embed: async (_config, texts) => { embeds++; return vectors(texts); } } });
  assert.equal((await index.build()).status, 'ready');
  assert.deepEqual(stages, ['source', 'verification']);
  assert.equal(rootReads, 2, '每个阶段仍核对当前目标的轻量root');
  assert.equal(reachableReads, 0, '两阶段都借用与root revision/checkpoint/generation/fingerprint匹配的已验证图');
  assert.equal(embeds, 1, '原文仍按一个既有embedding批次处理');
  assert.equal(records.get(VECTOR_INDEX_ID).data.chunkCount > 0, true);
});

test('向量调度使用正式原文资格、序号和聚合锚点，忽略千事与摘要版本', async t => {
  const graph = await vectorReachableFixture();
  let latest = graph, listener;
  const calls = [];
  const state = () => committedMemoryState({ ...latest.root, rawSources: [] });
  const memoryRuntime = { getState: state, getVectorScheduleKey: () => vectorScheduleSourceKey(latest),
    subscribe: fn => { listener = fn; } };
  const auto = createVectorAutoUpdater({ memoryRuntime, configProvider: () => config, vectorRuntime: {
    updateIncrementally: async task => { calls.push(task); return { status: 'unchanged' }; },
  } });
  t.after(() => auto.dispose());
  await waitFor(() => calls.length === 1);
  latest = structuredClone(graph);
  latest.floorMemories[0].id = 'edited-memory';
  latest.floorMemories[0].summary.userText = '更新摘要';
  latest.floorMemories[0].qianshi = { manual: true };
  listener(state()); await flush();
  assert.equal(calls.length, 1);
  let checked = 1;
  for (const modify of [
    value => { value.floors[0].content.canonicalContent = value.floors[0].content.canonicalContent.replace('苹果', '梨子');
      value.floorMemories[0].sourceFloorSnapshots[0].canonicalContent = value.floors[0].content.canonicalContent; },
    value => { value.floors[0].id = 'another-reply'; value.floorMemories[0].sourceFloorIds[0] = 'another-reply';
      value.floorMemories[0].sourceFloorSnapshots[0].floorId = 'another-reply'; },
    value => { value.floorMemories[0].sourceFloorIds.reverse(); },
    value => { value.floorMemories[0].floorId = 'another-reply'; },
    value => { value.floorMemories[0].recordStatus = 'invalidated'; },
    value => { value.root.narrativeGeneration = 'new-generation'; },
  ]) {
    latest = structuredClone(latest);
    modify(latest);
    listener(state()); await flush();
    assert.equal(calls.length, ++checked);
  }
});

test('向量调度与重建共享当前正文的排除、换回复和唯一定位', async () => {
  const graph = await vectorReachableFixture();
  const root = { status: 'ready', revision: graph.rootRevision, data: graph.root };
  const targetIdentity = { chatId: graph.root.chatId };
  const store = { readRoot: async () => root, readReachable: async () => graph };
  const chat = [];
  for (const [index, floor] of graph.floors.entries()) {
    const text = floor.content.canonicalContent;
    floor.hostLocator = { messageIndex: index * 2, swipeId: null, selectedSwipeIndex: null };
    floor.content.rawFingerprint = floor.content.canonicalFingerprint = await hash(text);
    chat.push({ is_user: false, mes: text }, { is_user: true, mes: '确认' });
  }
  const snapshot = { context: { chatMetadata: { qianqianjie: { chatId: graph.root.chatId } } }, chat };
  const pair = async () => {
    const coverage = await assessMemoryCoverageFromHost({ reachable: graph, snapshot });
    const key = vectorScheduleSourceKey(graph, coverage);
    const source = await readVectorSource({ store, targetIdentity, cachedReachable: graph, currentBody: true,
      getHostSnapshot: () => snapshot, getCoverage: () => coverage });
    return { key, source };
  };
  const original = await pair();
  assert.equal(original.source.status, 'ready');
  assert.deepEqual(original.source.rawSources.map(value => value.floorId), ['floor-1', 'floor-2']);
  // 宿主回复已经换过，但对应的新正文还未提交，不能借用旧对位。
  const first = chat[0];
  const alternate = first.mes.replace('苹果', '梨子');
  chat[0] = { ...first, mes: alternate, swipe_id: 1, swipes: [first.mes, alternate] };
  const changed = await pair();
  assert.notEqual(changed.key, original.key);
  assert.equal(changed.source.status, 'unmatched');
  chat[0] = first;
  chat[0].extra = { [MESSAGE_MEMORY_EXCLUSION_KEY]: true };
  const excluded = await pair();
  assert.notEqual(excluded.key, original.key);
  assert.deepEqual(excluded.source.rawSources.map(value => value.floorId), ['floor-2']);
});

test('updater按目标保留一个最新轻量待处理项，不复制memory state', async t => {
  const source = await sourceFixture();
  let state = committedMemoryState(source), listeners = new Set(), releaseFirst, firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const memoryRuntime = autoMemoryFixture(() => state, listeners);
  const received = [];
  const vectorRuntime = { getState: () => ({}), updateIncrementally: async task => {
    received.push(task);
    if (received.length === 1) { firstStarted(); await new Promise(resolve => { releaseFirst = resolve; }); }
    return { status: 'unchanged' };
  } };
  const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime, configProvider: () => config });
  t.after(() => auto.dispose());
  await started;
  const other = { ...source, chatId: 'other-chat', rawSources: [...source.rawSources, await rawFloor(source, 2)] };
  state = committedMemoryState(other); for (const fn of listeners) fn(state);
  const newest = { ...other, rawSources: [...other.rawSources, await rawFloor(source, 3)] };
  state = committedMemoryState(newest); for (const fn of listeners) fn(state);
  releaseFirst();
  await waitFor(() => received.length === 2);
  assert.equal(received[0].targetIdentity.chatId, 'chat');
  assert.equal(received[1].targetIdentity.chatId, 'other-chat');
  assert.equal(received[1].sourceKey.includes('floor-3'), true, '同一待处理目标合并到最新原文签名');
  assert.equal('floors' in received[1], false, '队列项不保存完整楼状态');
});

test('插件停用时即便配置仍存在也不读取索引或发送向量请求', async () => {
  const source = await sourceFixture(); let enabled = false, reads = 0, embeds = 0;
  const index = createVectorIndex({ client: { get: async () => { reads++; throw Object.assign(new Error('missing'), { status: 404 }); },
    put: async () => { throw new Error('disabled path must not save'); } }, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), isEnabled: () => enabled,
    sourceProvider: async () => source, api: { embed: async () => { embeds++; return [[1, 0]]; } } });
  const result = await index.query({ source, queryContext: { text: '苹果' } });
  assert.equal(result.diagnostic.status, 'disabled');
  assert.equal(reads, 0); assert.equal(embeds, 0);
});

test('查询保留已加载索引快照，不受另一目标增量替换warm slot影响', async () => {
  const sourceA = await sourceFixture();
  const sourceB = { ...await sourceFixture(), chatId: 'other-chat', narrativeGeneration: 'other-generation',
    rawSources: [{ ...(await rawFloor({ chatId: 'other-chat' }, 1, 'B来源原文。')), floorId: 'other-floor', floorMemoryId: 'other-memory', memoryFloorId: 'other-floor' }] };
  const records = new Map(), key = (collection, id) => `${collection}/${id}`;
  const client = { get: async (collection, id) => {
    const record = records.get(key(collection, id));
    if (!record) throw Object.assign(new Error('missing'), { status: 404 });
    const { recordId: _id, ...value } = record; return structuredClone(value);
  }, put: async (collection, id, data, revision) => {
    const record = { recordId: id, revision: revision + 1, data: structuredClone(data) };
    records.set(key(collection, id), record); return record;
  } };
  let resolveQuery, queryStarted; const started = new Promise(resolve => { queryStarted = resolve; });
  const api = { embed: async (_config, texts) => {
    if (texts[0] === 'QUERY') { queryStarted(); return new Promise(resolve => { resolveQuery = resolve; }); }
    return texts.map(text => text.startsWith('B来源') ? [1, 0, 0] : [1, 0]);
  } };
  const indexB = createVectorIndex({ client, api, configProvider: () => config, identityProvider: () => ({ chatId: sourceB.chatId }),
    sourceProvider: async () => sourceB });
  assert.equal((await indexB.build()).status, 'ready');
  const indexA = createVectorIndex({ client, api, configProvider: () => config, identityProvider: () => ({ chatId: sourceA.chatId }),
    sourceProvider: async ({ targetIdentity }) => targetIdentity.chatId === sourceB.chatId ? sourceB : sourceA });
  assert.equal((await indexA.build()).status, 'ready');
  const query = indexA.query({ source: sourceA, queryContext: { text: 'QUERY' } }); await started;
  assert.equal((await indexA.updateIncrementally({ targetIdentity: { chatId: sourceB.chatId } })).status, 'unchanged');
  resolveQuery([[1, 0]]);
  const result = await query;
  assert.equal(result.diagnostic.status, 'ready');
  assert.equal(result.candidates.length, 1, '查询按开始时加载的原目标2维索引完成');
  assert.equal(result.candidates[0].witness.floorId, 'floor-1');
});

test('后台增量复用完整旧shard：16变17只为新片请求embedding并写新shard与manifest', async () => {
  const source = await sourceFixture();
  source.rawSources = [];
  for (let seq = 1; seq <= 16; seq += 1) source.rawSources.push(await rawFloor(source, seq));
  let modelCalls = 0;
  const h = harness(source, { api: { embed: async (_config, texts) => { modelCalls += 1; return vectors(texts); } } });
  await h.index.build();
  assert.equal(modelCalls, 1);
  assert.equal(h.calls.length, 2, '首次建立一份shard和manifest');
  const initialShard = h.records.get(VECTOR_INDEX_ID).data.shardIds[0];

  const shardReads = [];
  const originalGet = h.client.get;
  h.client.get = async (collection, id) => { if (id.startsWith(VECTOR_SHARD_PREFIX)) shardReads.push(id); return originalGet(collection, id); };
  h.setSource({ ...source, rawSources: [...source.rawSources, await rawFloor(source, 17)] });
  const writesBefore = h.calls.length;
  const originalBtoa = globalThis.btoa; let encodedRows = 0;
  globalThis.btoa = (...args) => { encodedRows += 1; return originalBtoa(...args); };
  let result;
  try { result = await h.index.updateIncrementally(); } finally { globalThis.btoa = originalBtoa; }
  assert.equal(result.status, 'ready');
  assert.equal(encodedRows, 1, '只有新分片的1行进入实际 Float32 编码；既有16行复用旧shard');
  assert.equal(modelCalls, 2, '只为新片追加一次embedding请求');
  assert.equal(shardReads.includes(initialShard), false, '热缓存不读取未变旧shard；新shard的存在性检查可读');
  assert.equal(h.calls.length - writesBefore, 2, '只保存新增shard和一次manifest');
  assert.equal(h.records.get(VECTOR_INDEX_ID).data.shardIds[0], initialShard, '未变shard id仍由新manifest引用');

  const coldBase = harness(source); await coldBase.index.build();
  const coldOldShard = coldBase.records.get(VECTOR_INDEX_ID).data.shardIds[0];
  const coldReads = [], coldWrites = [];
  const originalColdGet = coldBase.client.get;
  const coldClient = { ...coldBase.client,
    get: async (collection, id) => { if (id.startsWith(VECTOR_SHARD_PREFIX)) coldReads.push(id); return originalColdGet(collection, id); },
    put: async (...args) => { coldWrites.push(args[1]); return coldBase.client.put(...args); } };
  let coldModelCalls = 0;
  const latest = { ...source, rawSources: [...source.rawSources, await rawFloor(source, 17)] };
  const cold = createVectorIndex({ client: coldClient, api: { embed: async (_config, texts) => { coldModelCalls += 1; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => latest });
  assert.equal((await cold.updateIncrementally()).status, 'ready');
  assert.equal(coldModelCalls, 1, '冷状态只对缺少的新原文片段请求embedding');
  assert.equal(coldReads.filter(id => id === coldOldShard).length, 1, '冷状态恢复一次已提交旧shard');
  assert.equal(coldReads.length, 2, '另一次读取仅是新增shard的存在性检查');
  assert.equal(coldWrites.length, 2, '冷增量只PUT新增shard和manifest，不重写未变shard');
});

test('冷态自动检查完整内容目录一致时不读分片，首次查询仍实际加载校验', async () => {
  const source = await sourceFixture(); source.rawSources = [];
  for (let seq = 1; seq <= 17; seq++) source.rawSources.push(await rawFloor(source, seq));
  const h = harness(source); await h.index.build();
  const expected = await h.index.query({ source, queryContext: { text: '苹果' } });
  const gets = [], writes = [], embeds = [], decode = globalThis.atob;
  let decoded = 0;
  const cold = createVectorIndex({ client: { ...h.client,
    get: async (collection, id) => { gets.push(id); return h.client.get(collection, id); },
    put: async (...args) => { writes.push(args[1]); return h.client.put(...args); } },
    api: { embed: async (_config, texts) => { embeds.push([...texts]); return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  globalThis.atob = (...args) => { decoded++; return decode(...args); };
  try {
    assert.deepEqual(await cold.updateIncrementally(), { status: 'unchanged', chunkCount: 17 });
    assert.deepEqual(gets, [VECTOR_INDEX_ID], '只读一次已发布目录，不预加载向量');
    assert.equal(decoded, 0); assert.equal(embeds.length, 0); assert.equal(writes.length, 0);
    assert.equal(cold.getActivityState().busy, false);
    assert.equal(cold.getState().buildDiagnostic.status, 'ready');
    const actual = await cold.query({ source, queryContext: { text: '苹果' } });
    assert.equal(actual.diagnostic.status, 'ready');
    assert.deepEqual(actual.candidates, expected.candidates);
    assert.deepEqual(gets.slice(1), [VECTOR_INDEX_ID, ...h.records.get(VECTOR_INDEX_ID).data.shardIds]);
    assert.equal(decoded, 17, '真实查询仍完整解码，不伪造暖缓存');
    assert.equal(embeds.length, 1);
  } finally { globalThis.atob = decode; }
});

test('IndexedDB 向量缓存跨刷新复用旧楼分片，目录增量仅读缺片，损坏回源', async () => {
  const source = await sourceFixture(); source.rawSources = [];
  for (let seq = 1; seq <= 16; seq++) source.rawSources.push(await rawFloor(source, seq));
  const remote = harness(source); await remote.index.build();
  const browser = localForageHarness(), gets = [], batches = [], embeddings = [];
  let account = 'person-a', current = source, route = config;
  const create = () => {
    const vectorCache = createIndexedDbVectorCache({ localForage: browser.localForage, accountHandleProvider: () => account,
      originProvider: () => 'https://tavern.invalid' });
    const client = { ...remote.client,
      get: (collection, id) => { gets.push(id); return remote.client.get(collection, id); },
      async getMany(collection, ids) {
        batches.push([...ids]);
        return Promise.all(ids.map(async recordId => ({ recordId, status: 200, envelope: await remote.client.get(collection, recordId) })));
      } };
    return createVectorIndex({ client, api: { embed: async (_config, texts) => { embeddings.push(...texts); return vectors(texts); } },
      accountHandleProvider: () => account, configProvider: () => route, sourceProvider: async () => current,
      identityProvider: () => ({ chatId: current.chatId }), vectorCache });
  };
  const query = index => index.query({ source: current, queryContext: { text: '苹果' } });
  const published = async count => {
    for (let iteration = 0; iteration < 100 && browser.writes.filter(key => key.startsWith('slot-')).length < count; iteration++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(browser.writes.filter(key => key.startsWith('slot-')).length, count);
  };
  const original = await query(create());
  assert.equal(original.diagnostic.status, 'ready');
  assert.deepEqual(batches, [remote.records.get(VECTOR_INDEX_ID).data.shardIds]);
  await published(1);

  current = { ...source, rawSources: source.rawSources.map(raw => ({ ...raw, floorMemoryId: `edited-${raw.floorMemoryId}` })) };
  const refreshed = create();
  gets.length = batches.length = embeddings.length = 0;
  assert.deepEqual(await refreshed.updateIncrementally(), { status: 'unchanged', chunkCount: 16 });
  assert.ok(gets.length && gets.every(id => id === VECTOR_INDEX_ID));
  assert.deepEqual(batches, []);
  assert.deepEqual(embeddings, []);
  assert.deepEqual((await query(refreshed)).candidates.map(row => row.text), original.candidates.map(row => row.text));

  await waitFor(() => browser.writes.some(key => key.startsWith('source-')));
  const repeat = create();
  gets.length = browser.reads.length = 0;
  const originalAtob = globalThis.atob;
  let decoded = 0;
  try {
    globalThis.atob = value => { decoded += 1; return originalAtob(value); };
    assert.deepEqual(await repeat.updateIncrementally(), { status: 'unchanged', chunkCount: 16 });
    assert.deepEqual(gets, [VECTOR_INDEX_ID]);
    assert.equal(browser.reads.length, 1);
    assert.match(browser.reads[0], /^source-slot-/u);
    assert.equal(decoded, 0, '刷新不解码旧分片');
    gets.length = browser.reads.length = 0;
    assert.deepEqual((await query(repeat)).candidates, (await query(refreshed)).candidates);
    assert.deepEqual(gets, [VECTOR_INDEX_ID]);
    assert.ok(browser.reads.some(key => key.startsWith('slot-')) && decoded > 0, '首轮召回仍核对目录和分片');
  } finally { globalThis.atob = originalAtob; }

  current = { ...source, rawSources: [...source.rawSources, await rawFloor(source, 17)] };
  remote.setSource(current);
  await remote.index.updateIncrementally();
  batches.length = 0;
  assert.equal((await query(create())).diagnostic.status, 'ready');
  assert.deepEqual(batches, [remote.records.get(VECTOR_INDEX_ID).data.shardIds.slice(1)]);
  await published(2);

  const persisted = [...browser.data.values()][0];
  persisted.body = persisted.body.slice(0, -1);
  batches.length = 0;
  assert.equal((await query(create())).diagnostic.status, 'ready');
  assert.deepEqual(batches, [remote.records.get(VECTOR_INDEX_ID).data.shardIds]);
  await published(3);
  const damaged = [...browser.data.values()][0];
  const damagedRows = JSON.parse(damaged.body);
  damagedRows[1][1].rows[0].vector = 'AAAA';
  damaged.body = JSON.stringify(damagedRows);
  damaged.digest = await sha256(damaged.body);
  batches.length = 0;
  assert.equal((await query(create())).diagnostic.status, 'ready');
  assert.deepEqual(batches, [remote.records.get(VECTOR_INDEX_ID).data.shardIds.slice(1)]);
  await published(4);
  const prior = create();
  await query(prior);
  batches.length = 0;
  account = 'person-b';
  await query(prior);
  assert.deepEqual(batches, [remote.records.get(VECTOR_INDEX_ID).data.shardIds], '换账号不借用内存或落盘索引');
  await published(5);
  batches.length = 0;
  route = { ...config, key: 'different-credentials' };
  await query(prior);
  assert.deepEqual(batches, [remote.records.get(VECTOR_INDEX_ID).data.shardIds], '换配置不借用同模型的旧本地索引');
  await published(6);
});

test('普通建库、全部重建与增量提交后，首轮召回复用本地正式分片', async () => {
  const source = await sourceFixture(); source.rawSources = [];
  for (let seq = 1; seq <= 16; seq++) source.rawSources.push(await rawFloor(source, seq));
  const remote = harness(source), browser = localForageHarness(), gets = [], embedCalls = [];
  const create = () => createVectorIndex({ client: { ...remote.client, get: (collection, id) => { gets.push(id); return remote.client.get(collection, id); } },
    api: { embed: async (_config, texts) => { embedCalls.push([...texts]); return vectors(texts); } },
    configProvider: () => config, accountHandleProvider: () => 'person', identityProvider: () => ({ chatId: source.chatId }),
    sourceProvider: async () => source, vectorCache: createIndexedDbVectorCache({ localForage: browser.localForage,
      accountHandleProvider: () => 'person', originProvider: () => 'https://tavern.invalid' }) });
  const seed = create();
  for (const [i, method] of ['build', 'rebuild'].entries()) {
    const before = embedCalls.length;
    assert.equal((await seed[method]()).status, 'ready');
    assert.equal(embedCalls.length, before + 1);
    for (let j = 0; j < 100 && browser.writes.filter(key => key.startsWith('slot-')).length < i + 1; j++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(browser.writes.filter(key => key.startsWith('slot-')).length, i + 1);
    gets.length = 0;
    const result = await create().query({ source, queryContext: { text: '苹果' } });
    assert.equal(result.diagnostic.status, 'ready');
    assert.deepEqual(gets, [VECTOR_INDEX_ID]);
  }
  source.rawSources.push(await rawFloor(source, 17));
  const [stableShard] = remote.records.get(VECTOR_INDEX_ID).data.shardIds;
  assert.deepEqual(await seed.updateIncrementally(), { status: 'ready', chunkCount: 17 });
  assert.equal(remote.records.get(VECTOR_INDEX_ID).data.shardIds[0], stableShard);
  for (let j = 0; j < 100 && browser.writes.filter(key => key.startsWith('slot-')).length < 3; j++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(browser.writes.filter(key => key.startsWith('slot-')).length, 3);
  gets.length = 0;
  assert.equal((await create().query({ source, queryContext: { text: '苹果' } })).diagnostic.status, 'ready');
  assert.deepEqual(gets, [VECTOR_INDEX_ID], '增量后的本地目录同时可用原分片和新上传分片');
});

test('TT 大索引分页核验、重新打开、增量仅改尾页，身份隔离及逐页损坏回源', async () => {
  const browser = localForageHarness();
  let account = 'fake';
  const make = () => createIndexedDbVectorCache({ localForage: browser.localForage, accountHandleProvider:()=>account,
    originProvider:()=> 'https://test.invalid', paged:true });
  const ctx = { chatId:'fake-chat', account, configSignature:'private-settings' };
  const ids = Array.from({length:201}, (_,i) => 'shard-' + i);
  const manifest = { revision:1,generationId:'g',data:{ narrativeGeneration:'n',modelKey:'offline',dimensions:1024,shardIds:ids,chunkCount:3216 } };
  const entries = ids.map(id=>[id,{data:id + 'v'.repeat(95000)}]);
  const cache = make();
  await cache.write(ctx,manifest,entries);
  assert.equal((await make().read(ctx,manifest)).size,entries.length);
  const pages = browser.writes.filter(key=>key.startsWith('tt-page-'));
  assert.ok(pages.length>20 && pages.length<=256);
  const next = { ...manifest, revision:2, data:{...manifest.data,shardIds:[...ids,'extra'],chunkCount:3217} };
  browser.writes.length=0;
  await make().write(ctx,next,[['extra',{data:'new'}]]);
  assert.equal(browser.writes.filter(key=>key.startsWith('tt-page-')).length,1);
  assert.deepEqual(await make().read(ctx,next),new Map([...entries,['extra',{data:'new'}]]));
  const first = browser.data.get(pages[0]); first.body = first.body.replace('shard-0','shard-x');
  const partial = await cache.read(ctx,next);
  assert.equal(partial.has('shard-0'),false); assert.ok(partial.has('shard-100')); assert.ok(partial.size>=194);
  assert.equal(await make().read(ctx,{...manifest,generationId:'other'}),null);
  assert.equal(await make().read({...ctx,configSignature:'new-model'},next),null);
  account='other'; assert.equal(await cache.read(ctx,next),null);
  await cache.invalidateIdentity(ctx);
  account='fake'; assert.ok((await cache.read(ctx,next)).has('extra'));
  await cache.invalidateIdentity(ctx); assert.equal(await cache.read(ctx,next),null);
  assert.equal([...browser.data.keys()].some(key=>key.startsWith('tt-page-')),false);
});

test('TT 分页失效及配额错误不发布半套目录，跨代或同槽跨档不得采用旧页', async () => {
  const b=localForageHarness(), original=b.localForage.createInstance;
  let cancel=false,fail=false;
  b.localForage.createInstance=options=>{
    const db=original(options), put=db.setItem;
    db.setItem=async (key,value)=>{
      if(key==='tt-page-1'&&fail) throw new DOMException('mock','QuotaExceededError');
      return put(key,value);
    };
    return db;
  };
  const create=()=>createIndexedDbVectorCache({paged:true,localForage:b.localForage,originProvider:()=> 'https://test.invalid',accountHandleProvider:()=> 'qa'});
  const cache=create(),ctx={chatId:'a',account:'qa',configSignature:'A'};
  const rows=Array.from({length:200},(_,i)=>['id'+i,{data:i}]);
  const m={revision:1,generationId:'same',data:{modelKey:'X',dimensions:1024,shardIds:rows.map(([id])=>id),chunkCount:3200,narrativeGeneration:'g'}};
  let failure;
  fail=true;await cache.write(ctx,m,rows,{report:x=>failure=x});
  assert.equal(failure.failed,true);assert.equal(await create().read(ctx,m),null);
  fail=false;await cache.write(ctx,m,rows);
  const data=await create().read(ctx,m);
  assert.deepEqual(data,new Map(rows));
  let consumed=0;
  const stopped=await create().read(ctx,m,{current:()=>!cancel,consume(){consumed++;cancel=true;}});
  assert.equal(stopped,null);assert.equal(consumed,1);
  for(const patch of [{narrativeGeneration:'h'},{rebuildId:'new'},{dimensions:2048},{modelKey:'Y'}]){
    assert.equal(await create().read(ctx,{...m,data:{...m.data,...patch}}),null);
  }
  const other={...ctx,chatId:'b'};
  await create().write(other,m,rows);
  assert.equal(await create().read(ctx,m),null);
  await cache.invalidateIdentity(ctx);
  assert.deepEqual(await create().read(other,m),data);
});

test('向量 IndexedDB 独立限额，拒绝其它目录、浏览器驱动和账号跨用', async () => {
  const browser = localForageHarness();
  let account = 'account-a';
  const options = { localForage: browser.localForage, accountHandleProvider: () => account, originProvider: () => 'https://tavern.invalid', maxSlotBytes: 128 };
  const cache = createIndexedDbVectorCache(options);
  const ctx = { chatId: 'a', account, configSignature: 'private-config' };
  const manifest = { generationId: 'manifest-generation', data: { narrativeGeneration: 'story', shardIds: ['shard'], modelKey: 'model', dimensions: 2 } };
  await cache.write(ctx, manifest, [['shard', { data: 'x'.repeat(200) }]]);
  assert.equal(browser.data.size, 0);
  await cache.write(ctx, manifest, [['shard', { data: 'safe' }]]);
  assert.deepEqual(await createIndexedDbVectorCache(options).read(ctx, manifest), new Map([['shard', { data: 'safe' }]]));
  assert.deepEqual(browser.configs[0], { name: 'qqj-v3-vector-cache', storeName: 'vector_shards', driver: 'INDEXEDDB' });
  assert.doesNotMatch(JSON.stringify([...browser.data]), /private-config|account-a/u);
  assert.equal(await cache.read(ctx, { ...manifest, generationId: 'a-new-record-generation' }), null);
  assert.equal(await cache.read(ctx, { ...manifest, data: { ...manifest.data, rebuildId: 'manual-rebuild' } }), null);
  const bigger = { ...manifest, data: { ...manifest.data, shardIds: ['shard','extra'] } };
  await cache.write(ctx, bigger, [['shard', { data: 'safe' }],['extra', { data: 'x'.repeat(200) }]]);
  assert.deepEqual(await cache.read(ctx, bigger), new Map([['shard', { data: 'safe' }]]));
  const official = { ...manifest, revision: 3, data: { ...manifest.data, chunkCount: 1 } };
  await cache.rememberSource(ctx, official, 'source-a');
  assert.equal(await cache.matchesSource(ctx, official, 'source-a'), true);
  assert.equal(await cache.matchesSource(ctx, official, 'source-b'), false);
  assert.equal(await cache.matchesSource(ctx, { ...official, revision: 4 }, 'source-a'), false);
  assert.equal(await cache.matchesSource(ctx, { ...official, data: { ...official.data, shardIds: ['other-shard'] } }, 'source-a'), false);
  assert.equal(await cache.matchesSource({ ...ctx, configSignature: 'other-key' }, official, 'source-a'), false);
  account = 'account-b';
  await cache.invalidateIdentity(ctx);
  assert.equal(await cache.read(ctx, manifest), null);
  assert.equal(await cache.matchesSource(ctx, official, 'source-a'), null);
  account = 'account-a';
  assert.ok(await cache.read(ctx, manifest));
  assert.equal(await cache.matchesSource(ctx, official, 'source-a'), true);
  await cache.invalidateIdentity(ctx);
  assert.equal(await cache.read(ctx, manifest), null);
  assert.equal(await cache.matchesSource(ctx, official, 'source-a'), false);
  const unusable = createIndexedDbVectorCache({ ...options, localForage: { INDEXEDDB: 'INDEXEDDB',
    createInstance: () => ({ ready: async () => {}, driver: () => 'localStorage', getItem: () => assert.fail('不读非 IndexedDB') }) } });
  assert.equal(await unusable.read(ctx, manifest), null);
});

test('冷态目录内容、顺序或旧摘要身份不一致仍走原增量复用', async () => {
  for (const change of ['content', 'order', 'summary']) {
    const source = await sourceFixture(); source.rawSources = [];
    for (let seq = 1; seq <= 17; seq++) source.rawSources.push(await rawFloor(source, seq));
    const h = harness(source); await h.index.build();
    const latest = structuredClone(source), gets = [], puts = [], embeds = [];
    if (change === 'content') latest.rawSources[0] = await rawFloor(source, 1, '相同数量，但已保存正文换成梨。');
    if (change === 'summary') latest.rawSources = latest.rawSources.map(raw => ({ ...raw, floorMemoryId: `revised-${raw.floorMemoryId}` }));
    if (change === 'order') h.records.get(VECTOR_INDEX_ID).data.shardIds.reverse();
    const cold = createVectorIndex({ client: { ...h.client,
      get: async (collection, id) => { gets.push(id); return h.client.get(collection, id); },
      put: async (...args) => { puts.push(args[1]); return h.client.put(...args); } },
      api: { embed: async (_config, texts) => { embeds.push(...texts); return vectors(texts); } },
      configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => latest });
    const result = await cold.updateIncrementally();
    assert.equal(result.status, change === 'content' ? 'ready' : 'unchanged');
    assert.equal(gets.filter(id => id === VECTOR_INDEX_ID).length, 2, `${change}不得凭数量或部分ID跳过`);
    assert.ok(h.records.get(VECTOR_INDEX_ID).data.shardIds.every(id => gets.includes(id) || puts.includes(id)));
    assert.equal(embeds.length, change === 'content' ? 1 : 0, '只补真正变化的原文，旧摘要ID不增加embedding');
    if (change !== 'content') assert.equal(puts.length, 0);
  }
});

test('冷态内容目录快路不代替手动建立或真实查询的分片校验', async () => {
  for (const mode of ['build', 'missing', 'invalid']) {
    const source = await sourceFixture(), h = harness(source); await h.index.build();
    const shard = h.records.get(VECTOR_INDEX_ID).data.shardIds[0], gets = [];
    if (mode === 'missing') h.records.delete(shard);
    if (mode === 'invalid') h.records.get(shard).data.rows[0].vector = 'AAAA';
    const cold = createVectorIndex({ client: { ...h.client, get: async (collection, id) => { gets.push(id); return h.client.get(collection, id); } },
      api: { embed: async () => { assert.fail('此路径不得请求新embedding'); } },
      configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
    if (mode === 'build') assert.equal((await cold.build()).status, 'ready');
    else {
      assert.equal((await cold.updateIncrementally()).status, 'unchanged');
      assert.deepEqual(gets, [VECTOR_INDEX_ID]);
      const queried = await cold.query({ source, queryContext: { text: '苹果' } });
      assert.equal(queried.diagnostic.status, 'unavailable'); assert.deepEqual(queried.candidates, []);
    }
    assert.ok(gets.includes(shard), '手动建立与真实查询都必须读取实际分片');
  }
});

test('摘要记录ID变化但原文锚点不变时手动重建保留旧shard见证', async () => {
  const source = await sourceFixture(); let apiCalls = 0;
  const h = harness(source, { api: { embed: async (_config, texts) => { apiCalls++; return vectors(texts); } } });
  assert.equal((await h.index.build()).status, 'ready');
  const oldShardId = h.records.get(VECTOR_INDEX_ID).data.shardIds[0];
  assert.equal(h.calls.filter(value => value.id.startsWith(VECTOR_SHARD_PREFIX)).length, 1);

  const revisedSummary = structuredClone(source);
  revisedSummary.rawSources[0].floorMemoryId = 'memory-1-after-summary-edit';
  h.setSource(revisedSummary);
  assert.equal((await h.index.build()).status, 'ready');
  assert.equal(apiCalls, 1, 'FloorMemory 身份变化不改变同一楼原文的向量资格');
  assert.equal(h.calls.filter(value => value.id.startsWith(VECTOR_SHARD_PREFIX)).length, 1, '原shard不重写');
  assert.deepEqual(h.records.get(VECTOR_INDEX_ID).data.shardIds, [oldShardId]);
  assert.ok(h.records.has(oldShardId), 'manifest仍引用真实存在的原shard');
  assert.equal(h.records.get(oldShardId).data.rows[0].witness.floorMemoryId, source.rawSources[0].floorMemoryId,
    '见证仅规范化键顺序，保留旧FloorMemory身份值');
});

test('自动增量只跟随正式记忆快照；无需首次触发，无落盘前缀、重复通知或摘要ID重试', async t => {
  const source = await sourceFixture();
  const h = harness(source); let state = committedMemoryState(source), listeners = new Set();
  const memoryRuntime = autoMemoryFixture(() => state, listeners);
  const emit = () => { for (const fn of listeners) fn(state); };
  let calls = 0;
  let sourceReads = 0, indexReads = 0;
  const client = { ...h.client, get: (...args) => { indexReads += 1; return h.client.get(...args); } };
  const index = createVectorIndex({ client, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }),
    sourceProvider: async () => { sourceReads += 1; return h.latest ?? source; }, api: { embed: async (_config, texts) => { calls += 1; return vectors(texts); } } });
  h.latest = source;
  const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime: index, configProvider: () => config });
  t.after(() => auto.dispose());
  // updating is intentionally not exposed as busy before the manifest-eligibility GET;
  // await that first real attempt so the manual build below cannot race startup.
  await waitFor(() => sourceReads > 0);
  await waitFor(() => !index.getState().updating);
  assert.equal(calls, 0, '没有manifest时后台不得自动首次建索引');
  assert.notEqual(index.getState().status, 'building', '无首次建索引资格时不伪装为后台工作');
  assert.equal(index.getState().active, false, '设置页的建立按钮保持可用');
  await index.build();
  const initialCalls = calls;
  const readsBeforeCseOnly = sourceReads;
  state = { ...state, headCheckpointId: 'cse-only-checkpoint' }; emit(); await flush();
  assert.equal(sourceReads, readsBeforeCseOnly, '仅CSE checkpoint变化不排入原文索引更新');

  const second = await rawFloor(source, 2);
  h.latest = { ...source, rawSources: [...source.rawSources, second] };
  state = committedMemoryState(h.latest); emit();
  await waitFor(() => calls === initialCalls + 1);
  assert.equal(calls, initialCalls + 1, '新记忆落盘后补充一次');
  await waitFor(() => h.records.get(VECTOR_INDEX_ID).data.chunkCount === 2);
  emit(); await flush(); assert.equal(calls, initialCalls + 1, '重复通知合并');
  const putsBeforeSummaryRevision = h.calls.length;
  h.latest = { ...h.latest, rawSources: h.latest.rawSources.map(raw => ({ ...raw, floorMemoryId: `revised-${raw.floorMemoryId}` })) };
  state = { ...state, cseRevision: 9, floors: state.floors.map(floor => ({ ...floor, memoryId: `revised-${floor.memoryId}` })) };
  const readsBeforeSummaryRevision = sourceReads, getsBeforeSummaryRevision = indexReads;
  emit(); await flush();
  assert.equal(sourceReads, readsBeforeSummaryRevision, '原文和资格未变，摘要或千事修订无需读取向量来源');
  assert.equal(indexReads, getsBeforeSummaryRevision, '摘要版本变化不检查正式目录');
  assert.equal(calls, initialCalls + 1);
  assert.equal(h.calls.length, putsBeforeSummaryRevision, '纯摘要修订不重写shard或manifest');

  const third = await rawFloor(source, 3);
  h.latest = { ...h.latest, rawSources: [...h.latest.rawSources, third] };
  state = { ...state, floors: [...state.floors, { floorId: third.floorId, assistantSeq: third.assistantSeq, canonicalFingerprint: third.fingerprint, status: 'pending' }] };
  emit(); await flush(); assert.equal(calls, initialCalls + 1, '摘要尚未落盘的新楼不进入正式索引来源');
  state = committedMemoryState(h.latest); emit();
  await waitFor(() => calls === initialCalls + 2);
  assert.equal(calls, initialCalls + 2, '同一楼后续正式落盘仍会补索引');

  h.latest = { ...h.latest, rawSources: [] }; state = committedMemoryState(h.latest, []); emit();
  await waitFor(() => h.records.get(VECTOR_INDEX_ID).data.chunkCount === 0);
  assert.equal(h.records.get(VECTOR_INDEX_ID).data.chunkCount, 0, '刪除到无原文时提交空索引');
  const fourth = await rawFloor(source, 4); h.latest = { ...h.latest, rawSources: [fourth] };
  state = committedMemoryState(h.latest); emit();
  await waitFor(() => h.records.get(VECTOR_INDEX_ID).data.chunkCount === 1);
  assert.equal(h.records.get(VECTOR_INDEX_ID).data.chunkCount, 1, '空manifest仍可自动补回后续稳定楼');
  assert.equal(calls, initialCalls + 3);
});

test('主楼生成门控后由结束/停止单次唤醒；同快照折叠且生成期间不启动', async () => {
  const source = await sourceFixture(), h = harness(source);
  let state = committedMemoryState(source), listeners = new Set(), generationActive = true, apiCalls = 0;
  const memoryRuntime = autoMemoryFixture(() => state, listeners);
  const emit = () => { for (const fn of listeners) fn(state); };
  const index = createVectorIndex({ client: h.client, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }),
    sourceProvider: async () => h.latest ?? source, api: { embed: async (_config, texts) => { apiCalls += 1; return vectors(texts); } } });
  h.latest = source; await index.build();
  const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime: index,
    configProvider: () => config, isMainGenerationActive: () => generationActive });
  const second = await rawFloor(source, 2); h.latest = { ...source, rawSources: [...source.rawSources, second] };
  state = committedMemoryState(h.latest); emit(); await flush();
  auto.refresh(); await flush();
  assert.equal(apiCalls, 1, '生成中收到的新稳定快照及过早结束通知均不发请求');
  generationActive = false;
  auto.refresh();
  await waitFor(() => h.records.get(VECTOR_INDEX_ID).data.chunkCount === 2);
  auto.refresh(); auto.refresh(); await flush();
  assert.equal(apiCalls, 2, '结束/停止唤醒只补一次，新楼期间没有漏掉');
  assert.equal(h.records.get(VECTOR_INDEX_ID).data.chunkCount, 2);
  auto.dispose();
});

test('源读取暂未ready不锁住同源快照；真实API失败仍不会循环重试', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  let state = committedMemoryState(source), listeners = new Set(), sourceReady = false, sourceReads = 0;
  const memoryRuntime = autoMemoryFixture(() => state, listeners);
  const emit = () => { for (const fn of listeners) fn(state); };
  const outcomes = [];
  const index = createVectorIndex({ client: h.client, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }),
    sourceProvider: async () => { sourceReads += 1; return sourceReady ? source : { status: 'loading' }; },
    api: { embed: async (_config, texts) => vectors(texts) } });
  const vectorRuntime = { getState: () => index.getState(), subscribe: fn => index.subscribe(fn), updateIncrementally: async task => {
    const result = await index.updateIncrementally(task); outcomes.push(result); return result;
  } };
  const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime, configProvider: () => config });
  await waitFor(() => outcomes.length === 1);
  assert.equal(outcomes[0].status, 'notReady');
  assert.equal(sourceReads, 1, '未ready不会在同一轮自动重试');
  sourceReady = true; emit();
  await waitFor(() => outcomes.length === 2);
  assert.equal(outcomes[1].status, 'unchanged', '相同正式快照在后续真实ready通知后恢复核对');
  emit(); await flush();
  assert.equal(outcomes.length, 2, 'ready后的unchanged快照仍只检查一次');
  auto.dispose();
});

test('自动更新遇到挂起的新楼会串行合并，释放后继续处理最新稳定快照', async () => {
  const source = await sourceFixture(), h = harness(source); let state = committedMemoryState(source), listeners = new Set();
  const memoryRuntime = autoMemoryFixture(() => state, listeners);
  const emit = () => { for (const fn of listeners) fn(state); };
  let calls = 0, active = 0, maximumActive = 0, release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const index = createVectorIndex({ client: h.client, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }),
    sourceProvider: async () => h.latest, api: { embed: async (_config, texts) => {
      calls += 1; active += 1; maximumActive = Math.max(maximumActive, active);
      try { if (texts.some(text => text.includes('第2楼'))) { entered(); await new Promise(resolve => { release = resolve; }); } return vectors(texts); }
      finally { active -= 1; }
    } } });
  h.latest = source; await index.build();
  const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime: index, configProvider: () => config });
  const second = await rawFloor(source, 2); h.latest = { ...source, rawSources: [...source.rawSources, second] };
  state = committedMemoryState(h.latest); emit(); await started;
  const third = await rawFloor(source, 3); h.latest = { ...h.latest, rawSources: [...h.latest.rawSources, third] };
  state = committedMemoryState(h.latest); emit(); await flush();
  assert.equal(calls, 2, '新楼到达时不会并行发第二个embedding请求');
  assert.equal(maximumActive, 1);
  release();
  await waitFor(() => h.records.get(VECTOR_INDEX_ID).data.chunkCount === 3);
  assert.equal(calls, 3, '释放首项后处理最新快照中仍缺少的楼');
  assert.equal(maximumActive, 1, '同一索引始终单writer');
  auto.dispose();
});

test('显式手动取消锁住同快照；内部重置与后续真实新来源都可继续', async t => {
  const source = await sourceFixture(), h = harness(source); let state = committedMemoryState(source), listeners = new Set();
  const memoryRuntime = autoMemoryFixture(() => state, listeners);
  const emit = () => { for (const fn of listeners) fn(state); };
  let entered; const started = new Promise(resolve => { entered = resolve; }); let apiCalls = 0;
  let sourceReads = 0;
  const index = createVectorIndex({ client: h.client, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }),
    sourceProvider: async () => { sourceReads += 1; return h.latest; }, api: { embed: async (_config, _texts, { signal } = {}) => {
      apiCalls += 1; entered(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true }));
    } } });
  h.latest = source;
  const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime: index, configProvider: () => config });
  t.after(() => auto.dispose());
  await waitFor(() => sourceReads > 0);
  await waitFor(() => !index.getState().updating);
  const manualBuild = index.build(); await started;
  const second = await rawFloor(source, 2); h.latest = { ...source, rawSources: [...source.rawSources, second] };
  state = committedMemoryState(h.latest); emit(); await flush();
  index.abortAll({ userInitiated: true }); await assert.rejects(manualBuild, { code: 'VECTOR_ABORTED' });
  emit(); await flush(); await flush();
  assert.equal(apiCalls, 1, '同批待处理通知不会在手动取消后重新发起后台API');
  assert.equal(h.records.has(VECTOR_INDEX_ID), false);
});

test('取消标记只通知一次；用户取消不吞新楼，普通配置/生命周期重置不冒充人工取消', async () => {
  for (const userInitiated of [true, false]) {
    const source = await sourceFixture(), h = harness(source); let state = committedMemoryState(source), listeners = new Set();
    const memoryRuntime = autoMemoryFixture(() => state, listeners);
    const emit = () => { for (const fn of listeners) fn(state); };
    let calls = 0, firstPending = true, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const index = createVectorIndex({ client: h.client, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }),
      sourceProvider: async () => h.latest, api: { embed: async (_config, texts, { signal } = {}) => {
        calls += 1;
        if (firstPending && texts.some(text => text.includes('第2楼'))) {
          firstPending = false; entered();
          return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true }));
        }
        return vectors(texts);
      } } });
    h.latest = source; await index.build();
    const autoOutcomes = [];
    const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime: { getState: () => index.getState(), subscribe: fn => index.subscribe(fn), updateIncrementally: async task => {
      const outcome = await index.updateIncrementally(task); autoOutcomes.push(outcome); return outcome;
    } }, configProvider: () => config });
    const second = await rawFloor(source, 2); h.latest = { ...source, rawSources: [...source.rawSources, second] };
    state = committedMemoryState(h.latest); emit(); await started;
    index.abortAll({ userInitiated });
    await waitFor(() => !index.getState().updating);
    assert.equal(index.getState().cancelled, false, '取消标记不会粘在后续索引状态');
    assert.equal(index.getState().userCancelled, false, '人工意图只存在于取消通知');
    emit();
    if (userInitiated) {
      await flush();
      assert.equal(autoOutcomes.length, 2, '人工取消锁住同一快照');
      assert.equal(calls, 2);
    } else {
      await waitFor(() => autoOutcomes.length === 3);
      assert.notEqual(autoOutcomes[2].status, 'suppressed', '普通生命周期取消不在索引runtime留下同源取消锁');
      await waitFor(() => h.records.get(VECTOR_INDEX_ID).data.chunkCount === 2);
      assert.equal(calls, 3, '普通重置后的同源恢复仅补算尚未提交的新原文');
    }
    assert.equal(calls, userInitiated ? 2 : 3, userInitiated ? '同一来源不会被人工取消后立刻重试' : '普通重置会在后续通知重新核验同源');
    const third = await rawFloor(source, 3); h.latest = { ...h.latest, rawSources: [...h.latest.rawSources, third] };
    state = committedMemoryState(h.latest); emit();
    const deadline = Date.now() + 2000;
    while (h.records.get(VECTOR_INDEX_ID).data.chunkCount !== 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(h.records.get(VECTOR_INDEX_ID).data.chunkCount, 3,
      `新稳定来源应越过旧取消记录继续增量：${JSON.stringify({ userInitiated, calls, outcomes: autoOutcomes, status: index.getState().status, updating: index.getState().updating })}`);
    assert.equal(calls, userInitiated ? 3 : 4, '新稳定来源可越过旧取消/重置记录继续增量');
    auto.dispose();
  }
});

test('增量失败或manifest CAS冲突保留旧提交；同源不重试，来源真变后可继续', async () => {
  for (const failure of ['embedding', 'manifest']) {
    const source = await sourceFixture(), h = harness(source); await h.index.build();
    const oldManifest = structuredClone(h.records.get(VECTOR_INDEX_ID));
    const next = { ...source, rawSources: [...source.rawSources, await rawFloor(source, 2)] };
    let requests = 0, failOnce = true;
    const client = { ...h.client, put: async (collection, id, data, revision, options) => {
      if (failure === 'manifest' && id === VECTOR_INDEX_ID && failOnce) { failOnce = false; throw Object.assign(new Error('conflict'), { status: 409 }); }
      return h.client.put(collection, id, data, revision, options);
    } };
    const index = createVectorIndex({ client, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => h.latest,
      api: { embed: async (_config, texts) => { requests += 1; if (failure === 'embedding' && failOnce) { failOnce = false; throw Object.assign(new Error('offline'), { status: 503 }); } return vectors(texts); } } });
    h.latest = next;
    const failed = await index.updateIncrementally();
    assert.equal(failed.status, 'error'); assert.deepEqual(h.records.get(VECTOR_INDEX_ID), oldManifest, '失败不替换旧manifest');
    assert.equal((await index.updateIncrementally()).status, 'suppressed', '相同原文集合失败后不循环请求');
    assert.equal(requests, 1);
    h.latest = { ...next, rawSources: [...next.rawSources, await rawFloor(source, 3)] };
    assert.equal((await index.updateIncrementally()).status, 'ready', '真实来源变化后可重新处理');
    assert.equal(h.records.get(VECTOR_INDEX_ID).data.chunkCount, 3);
  }
});

test('同一原文改向量认证配置后会按新配置键核验，不被取消状态吞掉', async () => {
  const source = await sourceFixture(), h = harness(source); let state = committedMemoryState(source), listeners = new Set(), route = config;
  const memoryRuntime = autoMemoryFixture(() => state, listeners);
  const emit = () => { for (const fn of listeners) fn(state); };
  const outcomes = [];
  let resolveFirstOutcome, resolveSecondOutcome;
  const firstOutcome = new Promise(resolve => { resolveFirstOutcome = resolve; });
  const secondOutcome = new Promise(resolve => { resolveSecondOutcome = resolve; });
  const index = createVectorIndex({ client: h.client, configProvider: () => route, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source,
    api: { embed: async (_config, texts) => vectors(texts) } });
  await index.build();
  const vectorRuntime = { getState: () => index.getState(), subscribe: fn => index.subscribe(fn), updateIncrementally: async task => {
    const result = await index.updateIncrementally(task); outcomes.push(result);
    if (outcomes.length === 1) resolveFirstOutcome(result);
    else if (outcomes.length === 2) resolveSecondOutcome(result);
    return result;
  } };
  const auto = createVectorAutoUpdater({ memoryRuntime, vectorRuntime, configProvider: () => route });
  await firstOutcome;
  assert.equal(outcomes[0].status, 'unchanged');
  route = { ...config, key: 'rotated-test-key' };
  index.abortAll();
  await secondOutcome;
  assert.equal(outcomes[1].status, 'unchanged', '认证配置变化可读取并复用同一模型的原文索引');
  emit(); await flush();
  assert.equal(outcomes.length, 2, '配置核验完成后不重复请求');
  auto.dispose();
});

test('后台embedding挂起期间旧manifest仍可召回，增量未提交且查询不等待', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  let entered, release; const started = new Promise(resolve => { entered = resolve; });
  const pendingVector = new Promise(resolve => { release = resolve; }); let calls = 0;
  const index = createVectorIndex({ client: h.client, api: { embed: async (_config, texts) => { calls += 1; if (texts.some(text => text.includes('第2楼'))) { entered(); return pendingVector; } return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => h.latest });
  h.latest = { ...source, rawSources: [...source.rawSources, await rawFloor(source, 2)] };
  const oldManifest = structuredClone(h.records.get(VECTOR_INDEX_ID));
  const update = index.updateIncrementally(); await started;
  assert.deepEqual(h.records.get(VECTOR_INDEX_ID), oldManifest, 'embedding期间不提前切manifest');
  const query = await index.query({ source: h.latest, queryContext: { text: '苹果' } });
  assert.ok(query.candidates.length, '查询继续使用已提交旧索引');
  assert.equal(query.candidates[0].witness.floorId, 'floor-1');
  assert.equal(calls, 2, '旧索引查询一次，新楼更新一次；没有额外等待更新');
  release([[0, 1]]); assert.equal((await update).status, 'ready');
});

test('白鳥 HTTP 合同：首次不存在返回404可建立，读取不带recordId的信封可恢复缓存', async () => {
  const records = new Map();
  const client = createBackendClient({ baseUrl: 'https://offline.invalid', fetchImpl: async (url, options) => {
    if (new URL(url).pathname === '/v1/health') return Response.json({ ok: true, api: { current: 1, supported: [1] }, capabilities: { records: true, optimisticRevision: true } });
    const [, namespace, collection, recordId] = new URL(url).pathname.match(/^\/v1\/records\/([^/]+)\/([^/]+)\/([^/]+)$/u);
    const key = `${namespace}/${collection}/${recordId}`;
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body), previous = records.get(key);
      assert.equal(body.expectedRevision, previous?.revision ?? 0);
      records.set(key, { schemaVersion: 1, revision: body.expectedRevision + 1, generationId: 'mock', data: body.data });
    }
    const value = records.get(key);
    return value ? { ok: true, json: async () => structuredClone(value) } : { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
  } });
  let modelCalls = 0;
  const source = await sourceFixture();
  const makeIndex = () => createVectorIndex({ client, api: { embed: async (_config, texts) => { modelCalls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await makeIndex().build();
  const stored = await client.get('chat-chat', VECTOR_INDEX_ID);
  assert.equal(stored.recordId, undefined, '白鳥 GET 返回记录信封，路径提供编号');
  const restored = makeIndex();
  assert.equal((await restored.query({ source, queryContext: { text: '苹果' } })).candidates.length, 1);
  assert.equal(restored.getState().status, 'ready');
  assert.equal((await restored.query({ source, queryContext: { text: '苹果' } })).candidates.length, 1);
  assert.equal(modelCalls, 2, '构建和查询各一次；恢复缓存不重建');
});

test('共享后端重排JSON键后仍按确定shard续建并发布有效manifest', async () => {
  const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value;
  const records = new Map(), batches = [];
  const client = createBackendClient({ baseUrl: 'https://offline.invalid', fetchImpl: async (url, options) => {
    const path = new URL(url).pathname;
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body), previous = records.get(path);
      assert.equal(body.expectedRevision, previous?.revision ?? 0);
      const stored = { schemaVersion: 1, revision: body.expectedRevision + 1, generationId: 'neutral-backend', data: sortKeys(body.data) };
      records.set(path, stored);
      return { ok: true, json: async () => structuredClone(stored) };
    }
    const value = records.get(path);
    return value ? { ok: true, json: async () => structuredClone(value) }
      : { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
  } });
  const source = await sourceFixture();
  source.rawSources[0].canonicalContent = 'N'.repeat(20800);
  source.rawSources[0].fingerprint = await hash(source.rawSources[0].canonicalContent);
  let failAt = 2;
  const api = createVectorApiClient({ fetchImpl: async (_url, options) => {
    const input = JSON.parse(options.body).input; batches.push(input);
    if (batches.length === failAt) return new Response(JSON.stringify({ error: { code: 'neutral_backend_resume_failure' } }), { status: 400 });
    return new Response(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }), { status: 200 });
  } });
  const makeIndex = () => createVectorIndex({ client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await assert.rejects(makeIndex().build(), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === 400);
  assert.deepEqual(batches.map(input => input.length), [16, 16]);
  const collectionPath = '/v1/records/qianqianjie/chat-chat/';
  const storedRecords = () => [...records.entries()].filter(([path]) => path.startsWith(collectionPath)).map(([path, value]) => ({
    recordId: decodeURIComponent(path.slice(collectionPath.length)), revision: value.revision, data: structuredClone(value.data),
  }));
  const orphan = storedRecords().find(record => record.recordId.startsWith(VECTOR_SHARD_PREFIX));
  assert.ok(orphan);
  assert.deepEqual(Object.keys(orphan.data.rows[0].witness), Object.keys(orphan.data.rows[0].witness).sort(), '模拟共享存储按键序重排嵌套JSON');
  const reachable = { status: 'ready', root: { chatId: source.chatId, narrativeGeneration: source.narrativeGeneration },
    floors: [{ id: 'floor-1', assistantSeq: 1, content: { canonicalContent: source.rawSources[0].canonicalContent } }],
    floorMemories: [{ id: 'memory-1', floorId: 'floor-1', recordStatus: 'active', sourceFloorIds: ['floor-1'],
      summary: { effectiveSource: 'ai', aiText: '中性摘要' } }] };
  assert.deepEqual(await makeIndex().getResumableShardIds(reachable, storedRecords()), [orphan.recordId],
    '孤立批次经共享后端键重排后仍能按字段值识别');

  const beforeResume = batches.length; failAt = -1;
  const resumed = makeIndex();
  assert.equal((await resumed.build()).status, 'ready');
  assert.deepEqual(batches.slice(beforeResume).map(input => input.length), [16, 16, 16, 1], '新runtime续建跳过已存首批，只请求剩余49段');
  const manifest = storedRecords().find(record => record.recordId === VECTOR_INDEX_ID);
  assert.ok(manifest);
  assert.equal(manifest.data.shardIds.every(id => storedRecords().some(record => record.recordId === id)), true,
    '最终manifest每个引用均有实际持久shard');
});

test('索引错误区分来源、缓存、向量和保存阶段；权限与冲突不视为未建立，提示不泄露正文', async () => {
  for (const phase of ['source', 'cache', 'embedding', 'verification', 'save']) {
    const source = await sourceFixture(), h = harness(source);
    let sourceReads = 0, modelCalls = 0;
    const status = phase === 'cache' ? 403 : phase === 'save' ? 409 : 500;
    const fail = () => { throw Object.assign(new Error('private body test-key'), { status }); };
    const index = createVectorIndex({
      client: { get: phase === 'cache' ? fail : h.client.get, put: phase === 'save' ? fail : h.client.put },
      api: { embed: async (_config, texts) => { modelCalls++; if (phase === 'embedding') fail(); return vectors(texts); } },
      configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }),
      sourceProvider: async () => {
        sourceReads++;
        if (phase === 'source' || phase === 'verification' && sourceReads === 2) fail();
        return source;
      },
    });
    const labels = { source: '读取原文', cache: '读取索引', embedding: '生成向量', verification: '核验原文', save: '索引保存' };
    await assert.rejects(index.build(), error => error.code === `VECTOR_${phase.toUpperCase()}_FAILED`
      && error.message === `${labels[phase]}失败（HTTP ${status}），请重试。`);
    assert.equal(index.getState().status, 'error');
    assert.equal(index.getState().error.includes('test-key'), false);
    assert.equal(h.records.has(VECTOR_INDEX_ID), false);
    if (phase === 'source' || phase === 'cache') assert.equal(modelCalls, 0);
  }
});

test('保存阶段取消遵循后端 AbortSignal；不提交 manifest，也不显示保存失败', async () => {
  const source = await sourceFixture(), h = harness(source);
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const index = createVectorIndex({
    client: { get: h.client.get, put: async (_collection, _id, _data, _revision, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      entered();
    }) },
    api: { embed: async (_config, texts) => vectors(texts) }, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source,
  });
  const build = index.build(); await started;
  index.abortAll({ userInitiated: true });
  await assert.rejects(build, { code: 'VECTOR_ABORTED' });
  assert.equal(index.getState().status, 'idle');
  assert.equal(index.getState().error, '索引建立已取消。');
  assert.equal(h.records.has(VECTOR_INDEX_ID), false);
});

test('向量默认独立且初始关闭；留空 URL/模型使用硅基，显式失效预设不跟随分析', () => {
  const settings = createSettingsStore({ extensionSettings: {}, save: () => {} });
  assert.equal(resolveVectorConfig(settings), null);
  settings.update({ vectorEnabled: true, vectorKey: 'test-key' });
  assert.deepEqual(resolveVectorConfig(settings), { url: VECTOR_DEFAULT_URL, model: VECTOR_DEFAULT_MODEL, key: 'test-key', dimensions: 1024 });
  settings.update({ vectorPresetId: 'absent' });
  assert.throws(() => resolveVectorConfig(settings), { code: 'VECTOR_PRESET_MISSING' });
  assert.throws(() => normalizeVectorConfig({ url: 'https://user:secret@example.com', key: 'key' }), { code: 'VECTOR_CONFIG_INVALID' });
  assert.throws(() => normalizeVectorConfig({ key: '' }), { code: 'VECTOR_KEY_MISSING' });
});

test('标准 embeddings 请求批量、乱序回应、维度与归一化；不发送聊天参数', async () => {
  const requests = [];
  const api = createVectorApiClient({ fetchImpl: async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => ({ data: [{ index: 1, embedding: [0, 4] }, { index: 0, embedding: [3, 0] }] }) }; } });
  assert.deepEqual((await api.embed(config, ['苹果', '其他'])).map(vector => [...vector]), [[1, 0], [0, 1]]);
  assert.equal(requests[0].url, 'https://vector.invalid/v1/embeddings');
  assert.deepEqual(JSON.parse(requests[0].options.body), { model: config.model, input: ['苹果', '其他'], encoding_format: 'float' });
  assert.equal(requests[0].options.headers.Authorization, 'Bearer test-key');
});

test('只给核验过已保存分片的手动续建 60 秒，取消、超时和切换实例不丢断点', async t => {
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({ length: 17 }, (_, i) => rawFloor(source, i + 1)));
  const h = harness(source), requests = [], budgets = [];
  let mode = 'interrupt', current;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = createVectorApiClient({ fetchImpl: async (_, options) => {
    const input = JSON.parse(options.body).input;
    requests.push(input);
    if (requests.length === 2) return new Response('{}', { status: 400 });
    if (mode === 'cancel') current.abortAll({ userInitiated: true });
    if (mode === 'deadline' || mode === 'slow') t.mock.timers.tick(mode === 'deadline' ? 60001 : 57636);
    if (options.signal.aborted) throw new DOMException('cancelled', 'AbortError');
    return new Response(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [index+1,1] })) }), { status: 200 });
  } });
  const create = () => createVectorIndex({ client: h.client, configProvider: () => config, api: {
    embed(cfg, inputs, opts) {
      budgets.push(opts.timeoutMs ?? 30000);
      return api.embed(cfg, inputs, opts);
    }
  }, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  current = create();
  await assert.rejects(current.build(), { code: 'VECTOR_HTTP_ERROR' });
  for (const action of ['cancel','deadline']) {
    mode = action; current = create();
    await assert.rejects(current.build(), { code: action === 'cancel' ? 'VECTOR_ABORTED' : 'VECTOR_TIMEOUT' });
    assert.equal(h.records.has(VECTOR_INDEX_ID), false);
    assert.equal([...h.records.keys()].filter(id => id.startsWith(VECTOR_SHARD_PREFIX)).length, 1);
  }
  mode = 'slow'; current = create();
  assert.equal((await current.build()).status, 'ready');
  assert.deepEqual(requests.map(value => value.length), [16,1,1,1,1]);
  assert.deepEqual(budgets, [30000,30000,60000,60000,60000]);
  mode = 'ordinary';
  source.rawSources.push(await rawFloor(source, 18));
  assert.equal((await create().updateIncrementally()).status, 'ready');
  assert.equal(budgets.at(-1), 30000);
  assert.equal((await current.rebuild()).status, 'ready');
  assert.deepEqual(budgets.slice(-2), [30000,30000]);
});

test('失败后按精确持久shard续建；同runtime和新runtime均不重嵌已保存批次', async () => {
  async function interruptedBuild() {
    const source = await sourceFixture();
    source.rawSources[0].canonicalContent = Array.from({ length: 20800 }, (_, index) => String.fromCharCode(65 + index % 26)).join('');
    source.rawSources[0].fingerprint = await hash(source.rawSources[0].canonicalContent);
    const h = harness(source), batches = [];
    let failAt = 2;
    const api = createVectorApiClient({ fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body); batches.push(payload.input);
      if (batches.length === failAt) return new Response(JSON.stringify({ error: { code: 'neutral_batch_failure' } }), { status: 400 });
      return new Response(JSON.stringify({ data: payload.input.map((_, index) => ({ index, embedding: [index + 1, 1] })) }), { status: 200 });
    } });
    const create = () => createVectorIndex({ client: h.client, api, configProvider: () => config,
      identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
    const first = create();
    await assert.rejects(first.build(), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === 400);
    const buildDiagnostic = first.getState().buildDiagnostic;
    assert.deepEqual({ status: buildDiagnostic.status, phase: buildDiagnostic.phase, batchNumber: buildDiagnostic.batchNumber,
      completedChunks: buildDiagnostic.completedChunks, totalChunks: buildDiagnostic.totalChunks, inputCount: buildDiagnostic.inputCount,
      inputCharacters: buildDiagnostic.inputCharacters, longestInputCharacters: buildDiagnostic.longestInputCharacters,
      errorCode: buildDiagnostic.errorCode, httpStatus: buildDiagnostic.httpStatus },
    { status: 'failed', phase: 'embedding', batchNumber: 2, completedChunks: 16, totalChunks: 65, inputCount: 16,
      inputCharacters: 6400, longestInputCharacters: 400, errorCode: 'VECTOR_HTTP_ERROR', httpStatus: 400 });
    assert.doesNotMatch(JSON.stringify(buildDiagnostic), /test-key|vector\.invalid|SECRET|苹果配方/u);
    assert.equal(h.records.has(VECTOR_INDEX_ID), false, '部分保存不能提前发布manifest');
    assert.equal([...h.records.keys()].filter(id => id.startsWith(VECTOR_SHARD_PREFIX)).length, 1);
    failAt = -1;
    const resumed = await first.build();
    assert.equal(resumed.status, 'ready');
    assert.deepEqual(batches.map(value => value.length), [16, 16, 16, 16, 16, 1]);
    assert.notDeepEqual(batches[2], batches[0], '同runtime续建跳过首个已保存batch');
    assert.ok(h.records.has(VECTOR_INDEX_ID));
    return { source, h, batches, create };
  }
  await interruptedBuild();

  const source = await sourceFixture();
  source.rawSources[0].canonicalContent = Array.from({ length: 20800 }, (_, index) => String.fromCharCode(65 + index % 26)).join('');
  source.rawSources[0].fingerprint = await hash(source.rawSources[0].canonicalContent);
  const h = harness(source), batches = [];
  let failAt = 2;
  const api = createVectorApiClient({ fetchImpl: async (_url, options) => {
    const payload = JSON.parse(options.body); batches.push(payload.input);
    if (batches.length === failAt) return new Response(JSON.stringify({ error: { code: 'neutral_batch_failure' } }), { status: 400 });
    return new Response(JSON.stringify({ data: payload.input.map((_, index) => ({ index, embedding: [1, index + 1] })) }), { status: 200 });
  } });
  const create = () => createVectorIndex({ client: h.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await assert.rejects(create().build(), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === 400);
  failAt = -1;
  assert.equal((await create().build()).status, 'ready', '全新runtime从持久batch续建');
  assert.deepEqual(batches.map(value => value.length), [16, 16, 16, 16, 16, 1]);
  assert.notDeepEqual(batches[2], batches[0]);
});

test('可复用旧向量重新组合成批时仍先持久化新shard；manifest失败后能读回重试', async () => {
  const source = await sourceFixture();
  const contents = ['A', 'B', 'C'].map(letter => letter.repeat(2560));
  source.rawSources = await Promise.all(contents.map((content, index) => rawFloor(source, index + 1, content)));
  const h = harness(source); let embedCalls = 0, failManifest = false, current = source;
  const client = { ...h.client, put: async (collection, id, data, revision, options) => {
    if (id === VECTOR_INDEX_ID && failManifest) { failManifest = false; throw Object.assign(new Error('temporary save failure'), { code: 'BACKEND_UNAVAILABLE' }); }
    return h.client.put(collection, id, data, revision, options);
  } };
  const index = createVectorIndex({ client, api: { embed: async (_config, texts) => { embedCalls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => current });
  await index.build();
  const originalEmbedCalls = embedCalls;
  const originalManifest = h.records.get(VECTOR_INDEX_ID).data;
  const reordered = structuredClone(source);
  reordered.rawSources.reverse(); current = reordered; h.setSource(reordered);
  failManifest = true;
  await assert.rejects(index.build(), /索引保存失败/u);
  assert.equal(embedCalls, originalEmbedCalls, '旧raw witness和向量都可复用，不重发embedding');
  assert.equal(h.records.has(VECTOR_INDEX_ID), true);
  assert.deepEqual(h.records.get(VECTOR_INDEX_ID).data, originalManifest, 'manifest写失败保留原已发布索引');
  const pendingIds = [...h.records.keys()].filter(id => id.startsWith(VECTOR_SHARD_PREFIX) && !originalManifest.shardIds.includes(id));
  assert.ok(pendingIds.length > 0, '新组合shard在manifest写失败前已落盘');
  assert.ok(pendingIds.every(id => h.records.has(id)));
  assert.equal((await index.build()).status, 'ready', '同runtime重试能读取已写的新组合shard，不以revision 0覆盖');
  assert.equal(embedCalls, originalEmbedCalls);
  assert.ok(h.records.get(VECTOR_INDEX_ID).data.shardIds.every(id => h.records.has(id)), 'manifest不引用尚未写入的记录');
});

test('shard写失败不形成断点；原文或模型变化、损坏向量都重新embedding', async () => {
  const makeSource = async () => {
    const value = await sourceFixture();
    value.rawSources[0].canonicalContent = Array.from({ length: 5400 }, (_, index) => String.fromCharCode(65 + index % 26)).join('');
    value.rawSources[0].fingerprint = await hash(value.rawSources[0].canonicalContent);
    return value;
  };

  const writeSource = await makeSource(), writeHarness = harness(writeSource), writeBatches = [];
  let firstShardFailure = true;
  const failingClient = { ...writeHarness.client, put: async (collection, id, data, revision, options) => {
    if (firstShardFailure && id.startsWith(VECTOR_SHARD_PREFIX)) { firstShardFailure = false; throw Object.assign(new Error('write failed'), { code: 'BACKEND_UNAVAILABLE' }); }
    return writeHarness.client.put(collection, id, data, revision, options);
  } };
  const writeApi = { embed: async (_config, texts) => { writeBatches.push(texts); return vectors(texts); } };
  const writeIndex = createVectorIndex({ client: failingClient, api: writeApi, configProvider: () => config,
    identityProvider: () => ({ chatId: writeSource.chatId }), sourceProvider: async () => writeSource });
  await assert.rejects(writeIndex.build(), { code: 'VECTOR_SAVE_FAILED' });
  assert.equal(writeHarness.records.has(VECTOR_INDEX_ID), false);
  assert.equal([...writeHarness.records.keys()].filter(id => id.startsWith(VECTOR_SHARD_PREFIX)).length, 0);
  assert.equal((await writeIndex.build()).status, 'ready');
  assert.deepEqual(writeBatches.map(value => value.length), [16, 16, 1], '确认失败的16段只会在重试时重新请求，未确认写入不会被当作断点');

  async function partial() {
    const source = await makeSource(), h = harness(source), batches = [];
    const api = createVectorApiClient({ fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body); batches.push(payload.input);
      if (batches.length === 2) return new Response(JSON.stringify({ error: { code: 'neutral_failure' } }), { status: 400 });
      return new Response(JSON.stringify({ data: payload.input.map((_, index) => ({ index, embedding: [1, 0] })) }), { status: 200 });
    } });
    let route = config;
    const index = createVectorIndex({ client: h.client, api, configProvider: () => route,
      identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
    await assert.rejects(index.build(), { code: 'VECTOR_HTTP_ERROR' });
    return { source, h, batches, index, setRoute(value) { route = value; } };
  }
  const changedBody = await partial();
  changedBody.source.rawSources[0].canonicalContent += '真实新增正文。';
  changedBody.source.rawSources[0].fingerprint = await hash(changedBody.source.rawSources[0].canonicalContent);
  assert.equal((await changedBody.index.build()).status, 'ready');
  assert.deepEqual(changedBody.batches.map(value => value.length), [16, 1, 16, 1], '原文指纹改变时不复用旧断点');

  const changedModel = await partial();
  changedModel.setRoute({ ...config, model: 'changed-neutral-model' });
  assert.equal((await changedModel.index.build()).status, 'ready');
  assert.deepEqual(changedModel.batches.map(value => value.length), [16, 1, 16, 1], '模型owner改变时不复用旧断点');

  const corrupt = await partial();
  const shardId = [...corrupt.h.records.keys()].find(id => id.startsWith(VECTOR_SHARD_PREFIX));
  corrupt.h.records.get(shardId).data.rows[0].vector = 'not-base64';
  assert.equal((await corrupt.index.build()).status, 'ready');
  assert.deepEqual(corrupt.batches.map(value => value.length), [16, 1, 16, 1], '损坏向量批次重新embedding并修复记录');
});

test('存储清理仅保留当前模型/代际且原文见证匹配的未发布向量shard', async () => {
  const source = await sourceFixture();
  source.rawSources[0].canonicalContent = Array.from({ length: 18000 }, (_, index) => String.fromCharCode(65 + index % 26)).join('');
  source.rawSources[0].fingerprint = await hash(source.rawSources[0].canonicalContent);
  const h = harness(source); let apiCalls = 0;
  const api = createVectorApiClient({ fetchImpl: async (_url, options) => {
    const payload = JSON.parse(options.body); apiCalls += 1;
    if (apiCalls === 2) return new Response(JSON.stringify({ error: { code: 'neutral_failure' } }), { status: 400 });
    return new Response(JSON.stringify({ data: payload.input.map((_, index) => ({ index, embedding: [1, 0] })) }), { status: 200 });
  } });
  const create = route => createVectorIndex({ client: h.client, api, configProvider: () => route,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await assert.rejects(create(config).build(), { code: 'VECTOR_HTTP_ERROR' });
  const reachable = { status: 'ready', root: { chatId: source.chatId, narrativeGeneration: source.narrativeGeneration },
    floors: [{ id: 'floor-1', assistantSeq: 1, content: { canonicalContent: source.rawSources[0].canonicalContent } }],
    floorMemories: [{ id: 'memory-1', floorId: 'floor-1', recordStatus: 'active', sourceFloorIds: ['floor-1'],
      summary: { effectiveSource: 'ai', aiText: '中性摘要' } }] };
  const index = create(config), records = [...h.records.values()];
  const resumable = await index.getResumableShardIds(reachable, records);
  assert.equal(resumable.length, 1);
  const classified = await classifyStorageRecords(records, reachable, source.chatId, { resumableVectorShardIds: resumable });
  assert.equal(classified.stats.active.count, 1);
  assert.equal(classified.candidates.length, 0, '自动清理扫描不会删掉可精确续建的当前shard');

  const corrupted = structuredClone(records[0]); corrupted.data.rows[0].witness.textFingerprint = `sha256:${'0'.repeat(64)}`;
  assert.deepEqual(await index.getResumableShardIds(reachable, [corrupted]), [], '内容见证损坏则不续用');
  const otherModel = { ...config, model: 'other-neutral-model' };
  assert.deepEqual(await create(otherModel).getResumableShardIds(reachable, records), [], '其他模型的孤立shard不续用');
  const editedReachable = structuredClone(reachable);
  editedReachable.floors[0].content.canonicalContent += '正文真实变化';
  assert.deepEqual(await index.getResumableShardIds(editedReachable, records), [], '当前原文变化后旧孤立shard不续用');
});

test('HTTP 400仅投影短结构化字段和硅基trace id；巨大或挂起错误正文不覆盖状态/期限', async () => {
  let diagnostic = null;
  const traceId = 'sc_trace_20261010_12345678';
  const structured = createVectorApiClient({ fetchImpl: async () => new Response(JSON.stringify({
    error: { code: 'invalid_dimensions', type: 'invalid_request_error', param: 'dimensions', message: 'SECRET provider prose test-key' },
    data: { private: 'SECRET payload' },
  }), { status: 400, headers: { 'x-siliconcloud-trace-id': traceId } }) });
  await assert.rejects(structured.embed(config, ['中性输入'], { onDiagnostic: value => { diagnostic = value; } }), error => {
    assert.equal(error.code, 'VECTOR_HTTP_ERROR'); assert.equal(error.status, 400);
    assert.deepEqual(error.providerError, { code: 'invalid_dimensions', type: 'invalid_request_error', param: 'dimensions' });
    assert.doesNotMatch(error.message, /SECRET|test-key|provider prose/u); return true;
  });
  assert.equal(diagnostic.httpStatus, 400);
  assert.equal(diagnostic.providerRequestId, traceId);
  assert.deepEqual(diagnostic.providerError, { code: 'invalid_dimensions', type: 'invalid_request_error', param: 'dimensions' });
  assert.doesNotMatch(JSON.stringify(diagnostic), /SECRET|test-key|provider prose|https:/u);

  const oversized = createVectorApiClient({ fetchImpl: async () => new Response(JSON.stringify({
    error: { code: 'too_large_wrapper', param: 'input' }, data: 'x'.repeat(12000),
  }), { status: 400, headers: { 'content-length': '12080' } }) });
  await assert.rejects(oversized.embed(config, ['中性输入']), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === 400 && error.providerError === null);

  let unboundedTextReads = 0;
  const unknownLengthTextOnly = createVectorApiClient({ fetchImpl: async () => ({ ok: false, status: 400,
    headers: { get: () => null }, text: async () => { unboundedTextReads++; return JSON.stringify({ error: { code: 'should_not_read' } }); } }) });
  await assert.rejects(unknownLengthTextOnly.embed(config, ['中性输入']), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === 400 && error.providerError === null);
  assert.equal(unboundedTextReads, 0, 'text-only response without bounded content length is skipped');

  let bodyCancelled = false;
  const stalled = createVectorApiClient({ fetchImpl: async () => ({ ok: false, status: 400, headers: { get: () => null },
    body: new ReadableStream({ cancel() { bodyCancelled = true; } }) }) });
  const started = Date.now();
  await assert.rejects(stalled.embed(config, ['中性输入'], { timeoutMs: 15 }), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === 400);
  assert.ok(Date.now() - started < 1500, '已收到HTTP状态后错误正文诊断保持有界，不等原API deadline');
  assert.equal(bodyCancelled, true, '期限到时停止失败正文读取');

  let slowCancelled = false, sent = 0;
  const slow = createVectorApiClient({ fetchImpl: async () => ({ ok: false, status: 400, headers: { get: () => null },
    body: new ReadableStream({
      async pull(controller) { await new Promise(resolve => setTimeout(resolve, 100)); controller.enqueue(new TextEncoder().encode(`x${sent++}`)); },
      cancel() { slowCancelled = true; },
    }) }) });
  const slowStarted = Date.now();
  await assert.rejects(slow.embed(config, ['中性输入'], { timeoutMs: 10 }), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === 400);
  assert.ok(Date.now() - slowStarted < 1500, '分块慢流共享单个错误正文总期限');
  assert.ok(slowCancelled);
});

test('向量原文分段不切开Unicode代理对且见证对应原文；Qwen请求保留400字符/16段合同', async () => {
  const sources = [];
  for (const [name, content] of [
    ['end-boundary', `${'A'.repeat(399)}🙂${'B'.repeat(4799)}`],
    ['start-boundary', `${'A'.repeat(319)}𠮷${'B'.repeat(4799)}`],
  ]) sources.push({ name, floorId: `floor-${name}`, assistantSeq: 1, floorMemoryId: `memory-${name}`,
    memoryFloorId: `floor-${name}`, memoryAssistantSeq: 1, canonicalContent: content, fingerprint: await hash(content) });
  for (const raw of sources) {
    const chunks = rawSourceChunks({ rawSources: [raw] });
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.text.length <= 400);
      assert.equal(raw.canonicalContent.slice(chunk.witness.offset, chunk.witness.offset + chunk.witness.length), chunk.text);
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(chunk.text), false, '每段都保留完整代理对');
      assert.equal(await rawWitnessValid({ ...chunk.witness, textFingerprint: await hash(chunk.text) }, { rawSources: [raw] }), true);
    }
  }
  const ascii = rawSourceChunks({ rawSources: [{ ...sources[0], canonicalContent: 'A'.repeat(1000) }] });
  assert.deepEqual(ascii.map(chunk => [chunk.witness.offset, chunk.witness.length]), [[0, 400], [320, 400], [640, 360]]);

  const productionChunks = rawSourceChunks({ rawSources: [sources[0]] });
  assert.equal(productionChunks.length, 16);
  let request;
  const api = createVectorApiClient({ fetchImpl: async (url, options) => {
    request = { url, method: options.method, payload: JSON.parse(options.body) };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data: request.payload.input.map((_, index) => ({ index, embedding: Array(1024).fill(1) })) }) };
  } });
  const qwen = normalizeVectorConfig({ url: 'https://vector.invalid/v1', key: 'test-key', model: 'Qwen/Qwen3-Embedding-8B' });
  const result = await api.embed(qwen, productionChunks.map(chunk => chunk.text));
  assert.equal(request.payload.input.length, 16);
  assert.ok(request.payload.input.every(text => text.length <= 400));
  assert.ok(request.payload.input.every(text => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)));
  assert.equal(request.payload.encoding_format, 'float');
  assert.equal(request.payload.dimensions, 1024);
  assert.equal(result.length, 16);
  assert.equal(result[0].length, 1024);
});

test('正规讯飞 MaaS v1/v2 走宿主代理并透传手填模型、输入和凭证；硅基及相似域名仍直连', async () => {
  const requests = []; let hostHeaderReads = 0;
  const api = createVectorApiClient({ fetchImpl: async (url, options) => {
    requests.push({ url, options });
    const payload = JSON.parse(options.body), input = payload.input, dimensions = payload.dimensions ?? 3;
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data: input.map((_, index) => ({ index,
      embedding: Array.from({ length: dimensions }, (_value, axis) => axis === index ? 1 : 0) })) }) };
  }, headers: () => { hostHeaderReads++; return { 'X-CSRF-Token': 'host-token', Authorization: 'do-not-forward', Cookie: 'do-not-forward' }; } });
  const xfyun = normalizeVectorConfig({ url: 'https://maas-api.cn-huabei-1.xf-yun.com/v2/embeddings', key: 'one-http-key', model: 'xop3qwen8bembedding' });
  assert.deepEqual((await api.embed(xfyun, ['测试输入', '第二项'])).map(vector => [...vector]), [[1, 0, 0], [0, 1, 0]]);
  assert.equal(requests[0].url, '/proxy/https%3A%2F%2Fmaas-api.cn-huabei-1.xf-yun.com%2Fv2%2Fembeddings');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer one-http-key');
  assert.equal(requests[0].options.headers['X-CSRF-Token'], 'host-token');
  assert.equal(requests[0].options.headers.Cookie, undefined);
  assert.deepEqual(JSON.parse(requests[0].options.body), { model: 'xop3qwen8bembedding', input: ['测试输入', '第二项'], encoding_format: 'float' });
  assert.equal(requests[0].options.signal instanceof AbortSignal, true);
  await api.embed(normalizeVectorConfig({ url: VECTOR_DEFAULT_URL, key: 'silicon-key' }), ['硅基直连']);
  await api.embed(normalizeVectorConfig({ url: 'https://maas-api.cn-huabei-1.xf-yun.com.evil.test/v2', key: 'other-key', model: 'custom' }), ['相似域名']);
  assert.equal(requests[1].url, `${VECTOR_DEFAULT_URL}/embeddings`);
  assert.equal(requests[1].options.headers['X-CSRF-Token'], undefined);
  assert.equal(hostHeaderReads, 1, '硅基直连不读取或发送宿主请求头');
  assert.equal(requests[2].url, 'https://maas-api.cn-huabei-1.xf-yun.com.evil.test/v2/embeddings');
});

test('讯飞代理关闭和 Basic 登录有专门提示；供应商 HTTP 与 JSON 错误不泄露正文', async () => {
  const xfyun = normalizeVectorConfig({ url: 'https://maas-api.cn-huabei-1.xf-yun.com/v1', key: 'test-key', model: 'xop3qwen8bembedding' });
  const response = (status, { body = '', challenge = null } = {}) => ({ ok: false, status,
    headers: { get: name => name.toLowerCase() === 'www-authenticate' ? challenge : name.toLowerCase() === 'content-length' ? String(new TextEncoder().encode(body).byteLength) : null }, text: async () => body });
  const proxyOff = createVectorApiClient({ fetchImpl: async () => response(404, { body: 'CORS proxy is disabled. Enable it in config.yaml or use the --corsProxy flag.' }) });
  await assert.rejects(proxyOff.embed(xfyun, ['测试']), error => error.code === 'VECTOR_PROXY_DISABLED' && error.message === '请开启酒馆 CORS 代理并重启。');
  const basic = createVectorApiClient({ fetchImpl: async () => response(401, { challenge: 'Basic realm="SillyTavern"' }) });
  await assert.rejects(basic.embed(xfyun, ['测试']), { code: 'VECTOR_BASIC_AUTH_CONFLICT' });
  for (const status of [401, 403, 404]) {
    const provider = createVectorApiClient({ fetchImpl: async () => response(status, { body: 'private provider payload test-key' }) });
    await assert.rejects(provider.embed(xfyun, ['测试']), error => error.code === 'VECTOR_HTTP_ERROR'
      && error.message.includes(`HTTP ${status}`) && !error.message.includes('private provider') && !error.message.includes('test-key'));
  }
  const invalidJson = createVectorApiClient({ fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError('invalid JSON test-key'); } }) });
  await assert.rejects(invalidJson.embed(xfyun, ['测试']), { code: 'VECTOR_RESPONSE_JSON_INVALID', message: '向量接口返回的不是合法 JSON。' });
  const failedRead = createVectorApiClient({ fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new TypeError('private network failure'); } }) });
  await assert.rejects(failedRead.embed(xfyun, ['测试']), { code: 'VECTOR_RESPONSE_READ_FAILED', message: '读取向量接口响应失败。' });
  const directProvider = createVectorApiClient({ fetchImpl: async () => response(404, { body: 'CORS proxy is disabled. Enable it in config.yaml or use the --corsProxy flag.' }) });
  await assert.rejects(directProvider.embed(normalizeVectorConfig({ url: VECTOR_DEFAULT_URL, key: 'test-key' }), ['测试']), { code: 'VECTOR_HTTP_ERROR' });
});

test('错误/重复 index/非数值向量拒绝，供应商正文和 Key 不进入提示', async () => {
  for (const body of [ { data: [{ index: 0, embedding: [0, 0] }] }, { data: [{ index: 0, embedding: [NaN, 1] }] }, { data: [{ index: 7, embedding: [1, 0] }] } ]) {
    const api = createVectorApiClient({ fetchImpl: async () => ({ ok: true, json: async () => body }) });
    await assert.rejects(api.embed(config, ['苹果']), { code: 'VECTOR_RESPONSE_INVALID' });
  }
  const api = createVectorApiClient({ fetchImpl: async () => { throw new Error('secret test-key private body'); } });
  await assert.rejects(api.embed(config, ['苹果']), error => error.code === 'VECTOR_CONNECTION_FAILED' && !error.message.includes('test-key'));
});

test('真实源投影始终保留合格原文；旧人工摘要仅留给历史回执见证校验', async () => {
  const floors = [{ id: 'old', assistantSeq: 1 }, { id: 'anchor', assistantSeq: 4 }];
  const memories = [{ id: 'memory', floorId: 'anchor', sourceFloorIds: ['old', 'anchor'], sourceFloorSnapshots: [{ floorId: 'old', canonicalContent: '老楼原文' }, { floorId: 'anchor', canonicalContent: '归档楼原文' }], summary: { effectiveSource: 'ai', aiText: '旧AI摘要' } }];
  const projection = await projectVectorSources(memories, floors);
  assert.deepEqual(projection.rawSources.map(value => value.canonicalContent), ['老楼原文', '归档楼原文'], '聚合AI来源继续只读取各成员的专用快照');
  assert.equal(projection.rawSources[0].assistantSeq, 1); assert.equal(projection.rawSources[0].memoryAssistantSeq, 4); assert.equal(projection.rawSources[0].memoryFloorId, 'anchor');
  assert.deepEqual(projection.summarySources, []);
  memories[0].summary = { effectiveSource: 'user', userText: '用户只留下的钟楼线索', aiText: '旧AI摘要不能回捞' };
  const manual = await projectVectorSources(memories, floors);
  assert.equal(manual.rawSources.length, 2, '摘要来源变化不撤销各成员的合格原文');
  assert.deepEqual(manual.rawSources.map(value => value.canonicalContent), ['老楼原文', '归档楼原文']);
  assert.equal(manual.summarySources.length, 1, '旧回执仍能核对当时使用的人工摘要');
  assert.equal(manual.summarySources[0].floorId, 'anchor'); assert.equal(manual.summarySources[0].assistantSeq, 4);
  assert.equal(manual.summarySources[0].floorMemoryId, 'memory'); assert.equal(manual.summarySources[0].memoryFloorId, 'anchor');
  assert.equal(manual.summarySources[0].canonicalContent, '用户只留下的钟楼线索');
  assert.doesNotMatch(manual.summarySources[0].canonicalContent, /老楼原文|归档楼原文|旧AI摘要/u);
  const oldReceiptWitness = { sourceKind: 'userSummary', floorId: 'anchor', assistantSeq: 4, floorMemoryId: 'memory', memoryFloorId: 'anchor',
    memoryAssistantSeq: 4, fingerprint: manual.summarySources[0].fingerprint, offset: 0, length: 3, textFingerprint: await hash('用户只') };
  assert.equal(await summaryWitnessValid(oldReceiptWitness, manual), true, '旧摘要回执见证仍能按当前摘要校验');
  memories[0].summary.userText = '摘要后来再次校准';
  const editedProjection = await projectVectorSources(memories, floors);
  assert.equal(await summaryWitnessValid(oldReceiptWitness, editedProjection), false, '再次改摘要后旧摘要见证不再有效');
  memories[0].summary = { effectiveSource: 'user', userText: '' };
  const emptyManual = await projectVectorSources(memories, floors);
  assert.equal(emptyManual.rawSources.length, 2, '清空摘要仍保留原文资格');
  assert.deepEqual(emptyManual.summarySources, [], '空摘要不会制造历史摘要见证');
  memories[0].summary = { effectiveSource: 'ai' };
  assert.equal((await projectVectorSources(memories, floors.slice(1))).rawSources.length, 1);
  floors[0].content = { canonicalContent: '被编辑的新正文' };
  assert.equal((await projectVectorSources(memories, floors)).rawSources.length, 1);
});

test('旧单楼缺专用来源快照时回退已保存楼正文，并继续尊重空值和矛盾', async () => {
  const floor = { id: 'legacy-floor', assistantSeq: 1, content: { canonicalContent: '旧档保留的完整正文。' } };
  const memory = { id: 'legacy-memory', floorId: floor.id, summary: { effectiveSource: 'ai' } };
  const fallback = await projectVectorSources([memory], [floor]);
  assert.equal(fallback.rawSources.length, 1);
  assert.equal(fallback.rawSources[0].canonicalContent, floor.content.canonicalContent);
  assert.equal(fallback.rawSources[0].floorMemoryId, memory.id);

  assert.deepEqual((await projectVectorSources([memory], [{ id: floor.id, assistantSeq: 1 }])).rawSources, [], '缺归档楼原文时不猜来源');
  assert.equal((await projectVectorSources([{ ...memory, summary: { effectiveSource: 'user', userText: '人工校准' } }], [floor])).rawSources.length, 1, '人工摘要仍使用既有原文来源资格');
  assert.deepEqual((await projectVectorSources([{ ...memory, sourceCanonicalContent: '' }], [floor])).rawSources, [], '明确空的专用原文不被回退覆盖');
  assert.deepEqual((await projectVectorSources([{ ...memory, sourceCanonicalContent: '矛盾的专用原文。' }], [floor])).rawSources, [], '专用来源与归档原文矛盾时不以归档正文覆盖');

  const snapshot = await projectVectorSources([{ ...memory, sourceFloorSnapshots: [{ floorId: floor.id, canonicalContent: floor.content.canonicalContent }] }], [floor]);
  assert.equal(snapshot.rawSources.length, 1); assert.equal(snapshot.rawSources[0].canonicalContent, floor.content.canonicalContent, '专用快照仍按原优先级使用');
  assert.deepEqual((await projectVectorSources([{ ...memory, sourceFloorSnapshots: [{ floorId: floor.id, canonicalContent: '' }] }], [floor])).rawSources, [], '明确空的楼快照继续排除');
  assert.deepEqual((await projectVectorSources([{ ...memory, sourceFloorSnapshots: [{ floorId: floor.id, canonicalContent: '旧的不同正文。' }] }], [floor])).rawSources, [], '明确不一致的楼快照继续排除');

  const aggregate = await projectVectorSources([{ ...memory, floorId: 'aggregate-anchor', sourceFloorIds: ['legacy-floor', 'aggregate-anchor'] }], [floor,
    { id: 'aggregate-anchor', assistantSeq: 2, content: { canonicalContent: '聚合锚点正文。' } }]);
  assert.deepEqual(aggregate.rawSources, [], '聚合楼缺成员专用快照时不跨楼回退');
});

test('手动建索引：缓存不复制正文/Key；一次批量 API，查询验证见证并只返回旧楼', async () => {
  const source = await sourceFixture(), h = harness(source); let calls = 0;
  const api = { embed: async (_config, texts) => { calls++; return vectors(texts); } };
  const index = createVectorIndex({ client: h.client, api, configProvider: () => config, identityProvider: () => ({ chatId: 'chat' }), sourceProvider: async () => source });
  await index.query({ source, queryContext: { text: '苹果配方' } });
  const missingQueryReceipt = index.getState().query;
  assert.equal((await index.readIndexStatus({ chatId: source.chatId, narrativeGeneration: source.narrativeGeneration })).status, 'unverified');
  await index.build(); assert.equal(calls, 1);
  assert.equal(index.getState().query, missingQueryReceipt, 'build成功隐藏提示不依赖改写旧查询回执');
  assert.ok((await index.readIndexStatus({ chatId: source.chatId, narrativeGeneration: source.narrativeGeneration })).chunkCount > 0, '正式build后manifest反映实际片段数');
  const persisted = JSON.stringify([...h.records.values()]);
  assert.equal(persisted.includes(source.rawSources[0].canonicalContent), false); assert.equal(persisted.includes('test-key'), false);
  const selected = await index.query({ source, queryContext: { text: '苹果配方' }, eligibleFloorMemoryIds: ['memory-1'] });
  assert.equal(selected.candidates.length, 1); assert.equal(calls, 2);
  assert.equal(await rawWitnessValid(selected.candidates[0].witness, source), true);
  const changed = structuredClone(source); changed.rawSources[0].canonicalContent += '被编辑'; changed.rawSources[0].fingerprint = await hash(changed.rawSources[0].canonicalContent);
  assert.equal((await index.query({ source: changed, queryContext: { text: '苹果配方' } })).candidates.length, 0);
  const covered = { ...source, bodyMatch: { recentBodyFloorIds: ['floor-1'] } };
  assert.equal((await index.query({ source: covered, queryContext: { text: '苹果配方' } })).candidates.length, 0);
  assert.equal(calls, 2, '没有合格片段不发送查询向量');
});

test('搬家复用已验证的A向量分片并以B身份查询，正文见证仍指向冻结楼', async () => {
  const reachable = await vectorReachableFixture();
  const selected = selectRecallMemories(reachable);
  const sourceProjection = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: reachable.root.chatId, narrativeGeneration: reachable.root.narrativeGeneration,
    headCheckpointId: reachable.root.headCheckpointId, rawSources: sourceProjection.rawSources };
  const records = new Map(), client = {
    async get(collection, id) {
      const value = records.get(`${collection}/${id}`);
      if (!value) throw Object.assign(new Error('not_found'), { status: 404 });
      return structuredClone(value);
    },
    async put(collection, id, data, revision) {
      const key = `${collection}/${id}`, prior = records.get(key);
      assert.equal(prior?.revision ?? 0, revision);
      const value = { revision: revision + 1, data: structuredClone(data) };
      records.set(key, value); return structuredClone(value);
    },
  };
  const api = { embed: async (_config, texts) => vectors(texts) };
  const sourceIndex = createVectorIndex({ client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await sourceIndex.build();
  const targetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', targetGeneration = 'generation-b';
  const shardIds = await sourceIndex.copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, reachable);
  assert.ok(shardIds.length > 0);
  const targetReachable = { ...reachable, root: { ...reachable.root, chatId: targetId, narrativeGeneration: targetGeneration } };
  const targetSelected = selectRecallMemories(targetReachable);
  const targetRaw = await projectVectorSources(targetSelected.activeMemories, targetSelected.floors, { includeSummaries: false });
  const targetSource = { status: 'ready', chatId: targetId, narrativeGeneration: targetGeneration, rawSources: targetRaw.rawSources };
  const targetIndex = createVectorIndex({ client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: targetId }), sourceProvider: async () => targetSource });
  const result = await targetIndex.query({ source: targetSource, queryContext: { text: '苹果配方' } });
  assert.ok(result.candidates.length > 0, 'B实际查询读取已复制的索引并命中旧原文');
  assert.equal(await rawWitnessValid(result.candidates[0].witness, targetSource), true);
  assert.equal(records.get(`chat-${targetId}/${VECTOR_INDEX_ID}`).data.narrativeGeneration, targetGeneration);
  assert.equal(records.get(`chat-${targetId}/${VECTOR_INDEX_ID}`).data.chatId, targetId);
});

test('普通分支仅复制有效前缀向量且B查询不泄漏截止楼后内容', async () => {
  const sourceGraph = await branchVectorFixture();
  const sourceSelected = selectRecallMemories(sourceGraph);
  const sourceProjection = await projectVectorSources(sourceSelected.activeMemories, sourceSelected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: sourceProjection.rawSources };
  const targetId = 'branch-target', targetGeneration = 'branch-generation';
  const targetGraph = await branchVectorFixture(targetId, targetGeneration, 1);
  const targetSelected = selectRecallMemories(targetGraph);
  const targetProjection = await projectVectorSources(targetSelected.activeMemories, targetSelected.floors, { includeSummaries: false });
  const targetSource = { status: 'ready', chatId: targetId, narrativeGeneration: targetGeneration, rawSources: targetProjection.rawSources };
  const backend = vectorBackend(); let embedCalls = 0;
  const api = { embed: async (_config, texts) => { embedCalls++; return vectors(texts); } };
  const makeIndex = sourceValue => createVectorIndex({ client: backend.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: sourceValue.chatId }), sourceProvider: async () => sourceValue });
  await makeIndex(source).build();
  const sourceIndex = makeIndex(source);
  const copied = await sourceIndex.copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph,
    { retainedFloorIds: ['branch-floor-1'], targetReachable: targetGraph });
  assert.equal(copied.length, 1);
  assert.equal(embedCalls, 1, '建A索引一次；分支复制不调用embedding');
  const savedManifest = backend.records.get(`chat-${targetId}/${VECTOR_INDEX_ID}`);
  assert.equal(savedManifest.data.chatId, targetId);
  assert.equal(savedManifest.data.narrativeGeneration, targetGeneration);
  assert.equal(savedManifest.data.chunkCount, 1);
  const newRows = savedManifest.data.shardIds.flatMap(id => backend.records.get(`chat-${targetId}/${id}`).data.rows);
  assert.equal(newRows.some(row => row.witness.floorId === 'branch-floor-2'), false, '截止楼后的源材料不复制');
  assert.deepEqual(newRows.map(row => row.witness.floorId), ['branch-floor-1']);
  const reader = makeIndex(targetSource);
  const selected = await reader.query({ source: targetSource, queryContext: { text: '苹果配方' } });
  assert.deepEqual(selected.candidates.map(candidate => candidate.witness.floorId), ['branch-floor-1']);
  assert.equal(embedCalls, 2, '实际B查询单独调用一次查询embedding');
});

test('合档向量复制以四片为一组批读，旧客户端逐片回落', async () => {
  const sourceGraph = await branchVectorFixture('copy-batch-source', 'copy-batch-generation', 17);
  const selected = selectRecallMemories(sourceGraph);
  const projection = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: projection.rawSources };
  const backend = vectorBackend(); let batchCalls = 0, maxBatch = 0;
  const batchClient = {
    ...backend.client,
    async getMany(collection, ids) {
      batchCalls += 1; maxBatch = Math.max(maxBatch, ids.length);
      return Promise.all(ids.map(async id => {
        try { const { recordId: _recordId, ...envelope } = await backend.client.get(collection, id); return { recordId: id, status: 200, envelope }; }
        catch (error) { if (error?.status === 404) return { recordId: id, status: 404, error: 'not_found', message: 'Record not found' }; throw error; }
      }));
    },
  };
  const api = { embed: async (_config, texts) => vectors(texts) };
  const sourceIndex = createVectorIndex({ client: batchClient, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await sourceIndex.build();
  const manifest = backend.records.get(`chat-${source.chatId}/${VECTOR_INDEX_ID}`);
  assert.equal(manifest.data.shardIds.length, 2, '17条正文片段跨越两个16行分片');
  const targetGeneration = 'copy-batch-target-generation';
  const copied = await sourceIndex.copyPrefix({ chatId: source.chatId }, { chatId: 'copy-batch-target' }, targetGeneration, sourceGraph);
  assert.equal(copied.length, 2);
  assert.ok(batchCalls >= 2, '源分片和目标分片均按组批读');
  assert.equal(maxBatch, 2, '每组批读不超过当前两个目标分片');

  const fallbackTarget = 'copy-fallback-target';
  const getsBefore = backend.gets.length;
  const fallbackIndex = createVectorIndex({ client: backend.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  const fallbackCopied = await fallbackIndex.copyPrefix({ chatId: source.chatId }, { chatId: fallbackTarget }, `${targetGeneration}-fallback`, sourceGraph);
  assert.equal(fallbackCopied.length, 2, '不提供getMany时仍逐片复制');
  assert.ok(backend.gets.length > getsBefore, '旧客户端按get回落');
});

test('普通分支发现B已有索引后直接保留，不读改写目标目录', async () => {
  const sourceGraph = await branchVectorFixture();
  const sourceSelected = selectRecallMemories(sourceGraph);
  const sourceProjection = await projectVectorSources(sourceSelected.activeMemories, sourceSelected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: sourceProjection.rawSources };
  const targetId = 'already-indexed-target', targetGeneration = 'already-indexed-generation';
  const backend = vectorBackend(); let embedCalls = 0;
  const api = { embed: async (_config, texts) => { embedCalls++; return vectors(texts); } };
  const sourceIndex = createVectorIndex({ client: backend.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await sourceIndex.build();
  const existing = { schemaVersion: 1, recordType: 'vectorCache', chatId: targetId, narrativeGeneration: targetGeneration,
    modelKey: await hash(JSON.stringify([config.url, config.model, config.dimensions])), dimensions: 2, shardIds: [], chunkCount: 0 };
  backend.records.set(`chat-${targetId}/${VECTOR_INDEX_ID}`, { revision: 7, data: structuredClone(existing) });
  const beforeCalls = backend.calls.filter(call => call.collection === `chat-${targetId}`).length;
  const beforeGets = backend.gets.length;
  const targetGraph = await branchVectorFixture(targetId, targetGeneration, 1);
  assert.deepEqual(await sourceIndex.copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph,
    { retainedFloorIds: ['branch-floor-1'], targetReachable: targetGraph }), []);
  assert.deepEqual(backend.records.get(`chat-${targetId}/${VECTOR_INDEX_ID}`), { revision: 7, data: existing });
  assert.equal(backend.calls.filter(call => call.collection === `chat-${targetId}`).length, beforeCalls);
  assert.deepEqual(backend.gets.slice(beforeGets), [{ collection: `chat-${targetId}`, id: VECTOR_INDEX_ID }], '已有B目录后立即结束，无额外shard/源读取');
  assert.equal(embedCalls, 1, '目标已有目录时不再读取源向量或发embedding');
});

test('无源索引、不兼容模型或坏向量缓存时普通分支复制安全跳过', async () => {
  const sourceGraph = await branchVectorFixture(), targetId = 'skipped-cache-target', targetGeneration = 'skipped-cache-generation';
  const targetGraph = await branchVectorFixture(targetId, targetGeneration, 1);
  const selected = selectRecallMemories(sourceGraph);
  const projection = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: projection.rawSources };
  const options = { retainedFloorIds: ['branch-floor-1'], targetReachable: targetGraph };
  const backend = vectorBackend();
  const makeIndex = (configValue = config) => createVectorIndex({ client: backend.client,
    api: { embed: async (_config, texts) => vectors(texts) }, configProvider: () => configValue,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  assert.deepEqual(await makeIndex().copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph, options), [], '无源manifest跳过');
  const oldModel = { ...config, model: 'old-incompatible-model' };
  await makeIndex(oldModel).build();
  const sourceManifestKey = `chat-${source.chatId}/${VECTOR_INDEX_ID}`;
  const savedManifest = structuredClone(backend.records.get(sourceManifestKey));
  backend.records.get(sourceManifestKey).data.modelKey = `sha256:${'f'.repeat(64)}`;
  assert.deepEqual(await makeIndex().copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph, options), [], '模型键不兼容跳过');
  assert.deepEqual(await makeIndex().copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph), [], '搬家四参数合同也跳过模型不兼容索引');
  backend.records.set(sourceManifestKey, savedManifest);
  const sourceManifest = backend.records.get(sourceManifestKey);
  for (const id of sourceManifest.data.shardIds) backend.records.get(`chat-${source.chatId}/${id}`).data.rows[0].vector = 'AAAA';
  assert.deepEqual(await makeIndex(oldModel).copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph, options), [], '损坏维度缓存跳过');
  assert.equal(backend.records.has(`chat-${targetId}/${VECTOR_INDEX_ID}`), false, '失败的派生复制不发布B目录');
});

test('普通分支第二分片写入失败后，fresh runtime 重试复用首片并发布目录', async () => {
  const sourceGraph = await branchVectorFixture('vector-source', 'vector-source-generation', 17);
  const sourceSelected = selectRecallMemories(sourceGraph);
  const sourceProjection = await projectVectorSources(sourceSelected.activeMemories, sourceSelected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: sourceProjection.rawSources };
  const targetId = 'retry-target', targetGeneration = 'retry-generation';
  const targetGraph = await branchVectorFixture(targetId, targetGeneration, 17);
  const backend = vectorBackend(); let embedCalls = 0, targetShardAttempts = 0;
  const client = { ...backend.client, async put(collection, id, data, revision) {
    if (collection === `chat-${targetId}` && id.startsWith(VECTOR_SHARD_PREFIX)) {
      targetShardAttempts++;
      if (targetShardAttempts === 2) throw Object.assign(new Error('second shard write failed'), { status: 503 });
    }
    return backend.client.put(collection, id, data, revision);
  } };
  const makeIndex = () => createVectorIndex({ client, api: { embed: async (_config, texts) => { embedCalls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await makeIndex().build();
  const branchOptions = { retainedFloorIds: targetGraph.floors.map(floor => floor.id), targetReachable: targetGraph };
  assert.deepEqual(await makeIndex().copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph, branchOptions), []);
  const firstShard = [...backend.records.keys()].find(key => key.startsWith(`chat-${targetId}/${VECTOR_SHARD_PREFIX}`));
  assert.ok(firstShard, '第二片失败前第一片已成功保存');
  assert.equal([...backend.records.keys()].filter(key => key.startsWith(`chat-${targetId}/${VECTOR_SHARD_PREFIX}`)).length, 1);
  assert.equal(backend.records.has(`chat-${targetId}/${VECTOR_INDEX_ID}`), false, '分片未全部持久化时不发布目录');
  const writesBeforeRetry = backend.calls.filter(call => call.collection === `chat-${targetId}`).length;
  const resumed = await makeIndex().copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph, branchOptions);
  assert.equal(resumed.length, 2);
  assert.equal(backend.records.has(`chat-${targetId}/${VECTOR_INDEX_ID}`), true);
  assert.equal(backend.calls.filter(call => call.collection === `chat-${targetId}`).length, writesBeforeRetry + 2,
    'fresh runtime 重用第一片，只新增第二片和目录写入');
  assert.equal(embedCalls, 2, 'A建17楼索引分两次批量embedding；复制和重试阶段不调用embedding');
});

test('普通分支目录发布失败后fresh runtime只补目录；409胜出目录按原值保留', async () => {
  const sourceGraph = await branchVectorFixture('vector-source', 'vector-source-generation', 17);
  const sourceSelected = selectRecallMemories(sourceGraph);
  const sourceProjection = await projectVectorSources(sourceSelected.activeMemories, sourceSelected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: sourceProjection.rawSources };
  const targetId = 'manifest-retry-target', targetGeneration = 'manifest-retry-generation';
  const targetGraph = await branchVectorFixture(targetId, targetGeneration, 17);
  const backend = vectorBackend(); let embedCalls = 0, failManifestOnce = true;
  const client = { ...backend.client, async put(collection, id, data, revision) {
    if (collection === `chat-${targetId}` && id === VECTOR_INDEX_ID && failManifestOnce) {
      failManifestOnce = false;
      throw Object.assign(new Error('manifest write unavailable'), { status: 503 });
    }
    return backend.client.put(collection, id, data, revision);
  } };
  const makeIndex = () => createVectorIndex({ client, api: { embed: async (_config, texts) => { embedCalls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await makeIndex().build();
  const options = { retainedFloorIds: targetGraph.floors.map(floor => floor.id), targetReachable: targetGraph };
  assert.deepEqual(await makeIndex().copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph, options), []);
  const targetShards = [...backend.records.keys()].filter(key => key.startsWith(`chat-${targetId}/${VECTOR_SHARD_PREFIX}`));
  assert.equal(targetShards.length, 2, '目录提交失败前两片均已持久化');
  assert.equal(backend.records.has(`chat-${targetId}/${VECTOR_INDEX_ID}`), false, '503后不留下目录');
  const writesBeforeRetry = backend.calls.filter(call => call.collection === `chat-${targetId}`).length;
  const resumed = await makeIndex().copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph, options);
  assert.equal(resumed.length, 2);
  assert.equal(backend.calls.filter(call => call.collection === `chat-${targetId}`).length, writesBeforeRetry + 1,
    'fresh runtime只补写manifest，两个分片均复用');
  assert.equal(embedCalls, 2, 'A建17楼索引的两次embedding之外，复制/重试均为0 embedding');

  const conflictTargetId = 'manifest-conflict-target', conflictGeneration = 'manifest-conflict-generation';
  const conflictGraph = await branchVectorFixture(conflictTargetId, conflictGeneration, 17);
  let conflictOnce = true;
  const conflictClient = { ...backend.client, async put(collection, id, data, revision) {
    if (collection === `chat-${conflictTargetId}` && id === VECTOR_INDEX_ID && conflictOnce) {
      conflictOnce = false;
      const winner = await backend.client.put(collection, id, data, revision);
      throw Object.assign(new Error('manifest CAS lost to valid winner'), { status: 409, winner });
    }
    return backend.client.put(collection, id, data, revision);
  } };
  const conflictIndex = createVectorIndex({ client: conflictClient,
    api: { embed: async (_config, texts) => { embedCalls++; return vectors(texts); } }, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  const conflictOptions = { retainedFloorIds: conflictGraph.floors.map(floor => floor.id), targetReachable: conflictGraph };
  const conflictResult = await conflictIndex.copyPrefix({ chatId: source.chatId }, { chatId: conflictTargetId }, conflictGeneration,
    sourceGraph, conflictOptions);
  assert.equal(conflictResult.length, 2, '409后验证合法胜出目录并返回已发布分片');
  const winner = backend.records.get(`chat-${conflictTargetId}/${VECTOR_INDEX_ID}`);
  assert.equal(winner.revision, 1, '胜出目录未被覆盖');
  assert.equal(winner.data.chatId, conflictTargetId);
  assert.equal(winner.data.narrativeGeneration, conflictGeneration);
  assert.equal(winner.data.chunkCount, 17);
  assert.equal(embedCalls, 2, '处理合法409胜出目录也不重新embedding');
});

test('分支后B新增楼走既有增量入口，只embedding新楼材料', async () => {
  const sourceGraph = await branchVectorFixture();
  const sourceSelected = selectRecallMemories(sourceGraph);
  const sourceProjection = await projectVectorSources(sourceSelected.activeMemories, sourceSelected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: sourceProjection.rawSources };
  const targetId = 'incremental-target', targetGeneration = 'incremental-generation';
  const targetGraph = await branchVectorFixture(targetId, targetGeneration, 1);
  const targetSelected = selectRecallMemories(targetGraph);
  const targetProjection = await projectVectorSources(targetSelected.activeMemories, targetSelected.floors, { includeSummaries: false });
  let targetSource = { status: 'ready', chatId: targetId, narrativeGeneration: targetGeneration, rawSources: targetProjection.rawSources };
  const backend = vectorBackend(), embedded = [];
  const api = { embed: async (_config, texts) => { embedded.push([...texts]); return vectors(texts); } };
  const sourceIndex = createVectorIndex({ client: backend.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await sourceIndex.build();
  await sourceIndex.copyPrefix({ chatId: source.chatId }, { chatId: targetId }, targetGeneration, sourceGraph,
    { retainedFloorIds: ['branch-floor-1'], targetReachable: targetGraph });
  const targetIndex = createVectorIndex({ client: backend.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: targetId }), sourceProvider: async () => targetSource });
  const newContent = 'B新增楼的唯一材料：加入蓝莓后重新烘焙。';
  const newRaw = { ...await rawFloor('new-floor', 2, newContent), floorId: 'branch-floor-b-new', memoryFloorId: 'branch-floor-b-new' };
  targetSource = { ...targetSource, rawSources: [...targetSource.rawSources, newRaw] };
  const result = await targetIndex.updateIncrementally({ targetIdentity: { chatId: targetId }, config });
  assert.equal(result.status, 'ready');
  assert.deepEqual(embedded[0], source.rawSources.map(raw => raw.canonicalContent), '首次建立A向量时使用两楼材料');
  assert.deepEqual(embedded[1], [newContent], 'B增量仅请求新增楼正文');
  const manifest = backend.records.get(`chat-${targetId}/${VECTOR_INDEX_ID}`).data;
  assert.equal(manifest.chunkCount, 2);
  const rows = manifest.shardIds.flatMap(id => backend.records.get(`chat-${targetId}/${id}`).data.rows);
  assert.deepEqual(new Set(rows.map(row => row.witness.floorId)), new Set(['branch-floor-1', 'branch-floor-b-new']));
});

test('跨截止楼聚合来源不外带；失效或不兼容的源索引跳过派生复制', async () => {
  const sourceGraph = await branchVectorFixture();
  sourceGraph.floorMemories = [{ id: 'aggregate-memory', floorId: 'branch-floor-2', recordStatus: 'active',
    sourceFloorIds: ['branch-floor-1', 'branch-floor-2'], sourceFloorSnapshots: sourceGraph.floors.map(floor => ({
      floorId: floor.id, canonicalContent: floor.content.canonicalContent,
    })) }];
  const targetId = 'aggregate-target', targetGraph = await branchVectorFixture(targetId, 'aggregate-generation', 1);
  const selected = selectRecallMemories(sourceGraph);
  const projection = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
  assert.equal(projection.rawSources.length, 2, 'A聚合来源确实包含截止前后两楼');
  const source = { status: 'ready', chatId: sourceGraph.root.chatId, narrativeGeneration: sourceGraph.root.narrativeGeneration,
    rawSources: projection.rawSources };
  const backend = vectorBackend(); let embeds = 0;
  const index = createVectorIndex({ client: backend.client, api: { embed: async (_config, texts) => { embeds++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await index.build();
  assert.equal(embeds, 1, 'A的聚合原文向量已实际建立');
  assert.deepEqual(await index.copyPrefix({ chatId: sourceGraph.root.chatId }, { chatId: targetId }, 'aggregate-generation', sourceGraph,
    { retainedFloorIds: ['branch-floor-1'], targetReachable: targetGraph }), []);
  assert.equal(backend.records.has(`chat-${targetId}/${VECTOR_INDEX_ID}`), false, '聚合锚点位于截止楼后时不复制前楼片段');
  assert.equal(embeds, 1, '资格过滤不重新embedding');
});

test('全人工摘要楼按原文建立索引；摘要正文不进入 embedding 或新摘要候选路径', async () => {
  const source = await sourceFixture();
  const summary = summaryCandidateText('用户手工摘要只保留了钟楼与黄油信息。');
  const original = '小岚与闻溪原文谈到苹果配方，次日闻溪带来黄油，当前仍未烘焙。'.repeat(12);
  const raw = async (floorId, assistantSeq, floorMemoryId, canonicalContent) => ({ floorId, assistantSeq, floorMemoryId, memoryFloorId: floorId,
    memoryAssistantSeq: assistantSeq, canonicalContent, fingerprint: await hash(canonicalContent) });
  const original3 = '第三楼的原文保留了苹果派后续。';
  source.rawSources = [await raw('floor-1', 1, 'memory-1', '第一楼原始苹果线索。'), await raw('floor-2', 2, 'memory-2', original),
    await raw('floor-3', 3, 'memory-3', original3)];
  source.floorMemories[0].summary = '第一楼人工摘要与原文不同。';
  source.floorMemories[1] = { ...source.floorMemories[1], summary,
    chronology: [{ normalized: '2047-10-25T10:30', sourceText: '2047年10月25日10:30' }],
    participants: [{ entityId: 'person-xiaolan', name: '小岚' }, { entityId: 'person-wenxi', name: '闻溪' }],
    locations: [{ entityId: 'tower-id', participantEntityIds: ['person-xiaolan', 'person-wenxi'], name: '钟楼', change: '曾约定会合' }] };
  source.floorMemories[2].summary = '';
  source.summarySources = [{ sourceKind: 'userSummary', floorId: 'floor-2', assistantSeq: 2, floorMemoryId: 'memory-2',
    memoryFloorId: 'floor-2', memoryAssistantSeq: 2, canonicalContent: summary, fingerprint: await hash(summary) }];
  source.summarySources = [{ sourceKind: 'userSummary', floorId: 'floor-2', assistantSeq: 2, floorMemoryId: 'memory-2',
    memoryFloorId: 'floor-2', memoryAssistantSeq: 2, canonicalContent: summary, fingerprint: await hash(summary) }];
  const h = harness(source); let embedCalls = 0; const embedded = [];
  const index = createVectorIndex({ client: h.client, api: { embed: async (_config, texts) => { embedCalls++; embedded.push(...texts); return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  const built = await index.build();
  assert.ok(built.chunkCount > 0, '人工摘要来源楼仍按其原文建立索引');
  assert.equal(embedCalls, 1);
  const result = await index.query({ source, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-2'] });
  assert.ok(result.candidates.length > 0);
  assert.ok(result.candidates.every(value => value.witness && !value.summaryWitness && original.includes(value.text)));
  assert.ok(embedded.every(text => source.rawSources.some(value => value.canonicalContent.includes(text))), '只将多个人工摘要楼的当前合格原文发送给embedding模拟API');
  assert.ok(embedded.some(text => text.includes(original.slice(0, 20))) && embedded.some(text => text.includes(original3)));
  assert.equal(embedded.some(text => text.includes('钟楼与黄油信息')), false);
  const context = historySelectionContext(source, { text: '不存在的词', latestUserText: '不存在的词' });
  const enriched = addSemanticHistory(context, result.candidates);
  assert.ok(enriched.semantic.every(value => value.kind === 'sourceFragment'));
  assert.equal(enriched.semantic.some(value => value._semanticSummary), false);
  const ordinary = [...context.summaries, ...(context.recentSummaries ?? [])].find(value => value.floorMemoryId === 'memory-2');
  assert.ok(ordinary && ordinary.text.includes(summary), '普通摘要召回仍以人工保存摘要为权威');
});

test('人工摘要改写产生新FloorMemory ID时复用原文向量；原文变化或删源楼仍失效', async () => {
  const source = await sourceFixture();
  source.rawSources[0].canonicalContent = `${source.rawSources[0].canonicalContent} 原始证词仍在。`;
  source.rawSources[0].fingerprint = await hash(source.rawSources[0].canonicalContent);
  const h = harness(source); let embedCalls = 0;
  const api = { embed: async (_config, texts) => { embedCalls++; return vectors(texts); } };
  const index = createVectorIndex({ client: h.client, api, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await index.build();
  const first = await index.query({ source, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-1'] });
  assert.ok(first.candidates.length);
  const revised = structuredClone(source), oldId = revised.floorMemories[0].floorMemoryId;
  revised.floorMemories[0].floorMemoryId = 'memory-1-after-summary-edit';
  revised.floorMemories[0].summary = '用户把摘要改得更清楚';
  revised.rawSources[0].floorMemoryId = 'memory-1-after-summary-edit';
  const matched = await index.query({ source: revised, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-1-after-summary-edit'] });
  assert.ok(matched.candidates.length, '摘要revision换ID后旧向量仍能找到同一原文楼');
  assert.ok(matched.candidates.every(value => value.witness.floorMemoryId === 'memory-1-after-summary-edit'));
  assert.equal(await rawWitnessValid(matched.candidates[0].witness, revised), true, '新候选见证绑定当前FloorMemory ID');
  const cold = createVectorIndex({ client: h.client, api, configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }) });
  const coldMatch = await cold.query({ source: revised, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-1-after-summary-edit'] });
  assert.ok(coldMatch.candidates.length && coldMatch.candidates.every(value => value.witness.floorMemoryId === 'memory-1-after-summary-edit'),
    '冷加载旧落盘向量也绑定当前有效记忆ID');
  const beforeRebuild = embedCalls;
  h.setSource(revised);
  const rebuilt = await index.build();
  assert.equal(rebuilt.chunkCount, first.candidates.length || rebuilt.chunkCount);
  assert.equal(embedCalls, beforeRebuild, '手动重建从热缓存复用原文向量，不重新嵌入摘要');

  const restored = structuredClone(revised);
  restored.floorMemories[0].floorMemoryId = 'memory-1-restored-ai';
  restored.floorMemories[0].summary = '恢复AI摘要';
  restored.rawSources[0].floorMemoryId = 'memory-1-restored-ai';
  assert.ok((await index.query({ source: restored, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-1-restored-ai'] })).candidates.length,
    '恢复AI摘要后原文来源继续有效');
  const editedBody = structuredClone(restored);
  editedBody.rawSources[0].canonicalContent += '真实正文新增证据。';
  editedBody.rawSources[0].fingerprint = await hash(editedBody.rawSources[0].canonicalContent);
  assert.deepEqual((await index.query({ source: editedBody, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-1-restored-ai'] })).candidates, [], '真实原文变化撤销旧片');
  const deletedFloor = { ...restored, rawSources: [] };
  assert.deepEqual((await index.query({ source: deletedFloor, queryContext: { text: '苹果' } })).candidates, [], '删除来源楼后不保留旧片');
});

test('旧summaryWitness回执读取有效，但不会进入新的语义候选池', async () => {
  const source = await sourceFixture(), summary = '人工只保留了与小狐狸有关的完整摘要。';
  source.floorMemories[1] = { ...source.floorMemories[1], summary,
    chronology: [{ normalized: '2047-10-25', sourceText: '2047年10月25日' }],
    participants: [{ entityId: 'fox-id', name: '小狐狸' }], locations: [{ entityId: 'tower-id', participantEntityIds: ['fox-id'], name: '钟楼', change: '曾经到访' }] };
  const context = historySelectionContext(source, { text: '星际灯塔', latestUserText: '星际灯塔' });
  const summaryCandidate = context.summaries.find(value => value.floorMemoryId === 'memory-2');
  assert.ok(summaryCandidate); assert.equal(summaryCandidate.score, 0, '这个摘要不靠BM25命中');
  const summaryWitness = { sourceKind: 'userSummary', floorId: 'floor-2', assistantSeq: 2, floorMemoryId: 'memory-2', memoryFloorId: 'floor-2',
    memoryAssistantSeq: 2, fingerprint: await hash(summary), offset: 0, length: summary.length, textFingerprint: await hash(summary) };
  const enriched = addSemanticHistory(context, [{ text: summary, summaryWitness, similarity: 0.92 }]);
  assert.deepEqual(enriched.semantic, [], '历史摘要候选不作为新候选消费');
  const native = buildRecallHistoryCandidatePool({ source, queryContext: { text: '星际灯塔', latestUserText: '星际灯塔' }, historyContext: context });
  const pool = mergeSemanticHistoryPool(native, enriched);
  assert.equal(pool.candidates.some(value => value.value.summaryWitness), false);
  assert.ok(context.summaries.some(value => value.floorMemoryId === 'memory-2' && value.text === summary), '普通摘要仍由现有路径提供');
});

test('旧人工摘要only索引可读取但零候选/零查询API；同文混合缓存只用原文行', async () => {
  const summary = '苹果派的配方是六百克苹果和一百克黄油。这是当时的计划，尚未烤制。';
  const summarySource = { sourceKind: 'userSummary', floorId: 'floor-1', assistantSeq: 1, floorMemoryId: 'memory-1', memoryFloorId: 'floor-1',
    memoryAssistantSeq: 1, canonicalContent: summary, fingerprint: await hash(summary) };
  const oldWitness = { ...summarySource, offset: 0, length: summary.length, textFingerprint: await hash(summary) };
  const vector = Buffer.from(new Float32Array([1, 0]).buffer).toString('base64');
  const shardId = `${VECTOR_SHARD_PREFIX}${'a'.repeat(40)}`;
  const modelKey = await hash(JSON.stringify([config.url, config.model, config.dimensions]));
  const seedOldIndex = async (h, includeSameRawRow = false) => {
    const rawWitness = { floorId: 'floor-1', assistantSeq: 1, floorMemoryId: 'memory-1', memoryFloorId: 'floor-1', memoryAssistantSeq: 1,
      fingerprint: await hash(summary), offset: 0, length: summary.length, textFingerprint: await hash(summary) };
    h.records.set(VECTOR_INDEX_ID, { recordId: VECTOR_INDEX_ID, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
      chatId: 'chat', narrativeGeneration: 'generation', modelKey, dimensions: 2, shardIds: [shardId], chunkCount: 1 } });
    h.records.set(shardId, { recordId: shardId, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
      chatId: 'chat', narrativeGeneration: 'generation', modelKey, rows: [{ witness: oldWitness, vector }, ...(includeSameRawRow ? [{ witness: rawWitness, vector }] : [])] } });
  };

  const manualOnly = await sourceFixture(); manualOnly.rawSources = []; manualOnly.summarySources = [summarySource];
  const oldOnly = harness(manualOnly); await seedOldIndex(oldOnly); let oldOnlyCalls = 0;
  const oldOnlyReader = createVectorIndex({ client: oldOnly.client, api: { embed: async (_config, texts) => { oldOnlyCalls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: 'chat' }) });
  const empty = await oldOnlyReader.query({ source: manualOnly, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-2'] });
  assert.deepEqual(empty.candidates, []); assert.equal(empty.diagnostic.status, 'unindexed'); assert.equal(oldOnlyCalls, 0);

  const mixed = await sourceFixture(); mixed.summarySources = [summarySource];
  const mixedCache = harness(mixed); await seedOldIndex(mixedCache, true); let mixedCalls = 0;
  const mixedReader = createVectorIndex({ client: mixedCache.client, api: { embed: async (_config, texts) => { mixedCalls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: 'chat' }) });
  const result = await mixedReader.query({ source: mixed, queryContext: { text: '苹果' }, eligibleFloorMemoryIds: ['memory-1', 'memory-2'] });
  assert.ok(result.candidates.length); assert.ok(result.candidates.every(value => value.witness && !value.summaryWitness));
  assert.ok(result.candidates.every(value => value.witness.floorId === 'floor-1'), '混合旧缓存只使用原文来源行');
  assert.equal(mixedCalls, 1, '混合旧缓存仍只按一次原文查询请求');

  const rebuildCache = harness(mixed); await seedOldIndex(rebuildCache); let rebuildCalls = 0;
  const rebuilder = createVectorIndex({ client: rebuildCache.client, api: { embed: async (_config, texts) => { rebuildCalls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: 'chat' }), sourceProvider: async () => mixed });
  await rebuilder.build();
  assert.ok(rebuildCalls > 0, '即使旧人工摘要与原文完全同文，也不复用其摘要向量行');
  const rewrittenRows = rebuildCache.records.get(VECTOR_INDEX_ID).data.shardIds.flatMap(id => rebuildCache.records.get(id).data.rows);
  assert.ok(rewrittenRows.length && rewrittenRows.every(row => row.witness.sourceKind === undefined));
});

test('首轮召回等待读完现成索引后查询；不重建，不重复查询', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  let calls = 0, reads = 0;
  const index = createVectorIndex({ client: { ...h.client, get: async (...args) => { reads++; await flush(); return h.client.get(...args); } },
    api: { embed: async (_config, texts) => { calls++; return vectors(texts); } }, configProvider: () => config, identityProvider: () => ({ chatId: 'chat' }) });
  const activities = []; index.subscribe(() => activities.push(index.getActivityState()));
  const first = await index.query({ source, queryContext: { text: '苹果' } });
  assert.equal(first.diagnostic.status, 'ready'); assert.equal(first.candidates.length, 1);
  assert.equal(index.getState().status, 'ready'); assert.equal(reads, 2); assert.equal(calls, 1);
  assert.equal((await index.query({ source, queryContext: { text: '苹果' } })).candidates.length, 1);
  assert.equal(reads, 2); assert.equal(calls, 1); assert.equal(h.calls.length, 2, '只读取已经落盘的 manifest 和 shard');
  assert.equal(activities.some(value => value.busy), true);
  assert.equal(activities.at(-1).busy, false, '冷读与查询都settled后发出闲置通知');
});

test('新增楼和 checkpoint 推进不要求重建；冷读旧索引仍可召回有效旧楼', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  const newer = structuredClone(source); newer.rootRevision++; newer.headCheckpointId = 'new-head';
  newer.rawSources.push({ ...source.rawSources[0], floorId: 'new-floor', floorMemoryId: 'new-memory', memoryFloorId: 'new-floor', assistantSeq: 9, memoryAssistantSeq: 9 });
  let calls = 0;
  const index = createVectorIndex({ client: h.client, api: { embed: async (_config, texts) => { calls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }) });
  const selected = await index.query({ source: newer, queryContext: { text: '苹果' } });
  assert.equal(selected.diagnostic.status, 'ready'); assert.equal(selected.candidates.length, 1);
  assert.equal(selected.candidates[0].witness.floorId, 'floor-1'); assert.equal(calls, 1);
});

test('冷读取消立即结束；并发查询不重复读取，迟到索引不补发该轮模型请求', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  let finish, entered, calls = 0, reads = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const index = createVectorIndex({ client: { ...h.client, get: async (...args) => {
    if (++reads === 1) await new Promise(resolve => { finish = resolve; entered(); });
    return h.client.get(...args);
  } }, api: { embed: async (_config, texts) => { calls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }) });
  const controller = new AbortController();
  const pending = index.query({ source, queryContext: { text: '苹果' }, signal: controller.signal }); await started;
  assert.equal((await index.query({ source, queryContext: { text: '苹果' } })).diagnostic.status, 'busy'); assert.equal(reads, 1);
  controller.abort(); assert.equal((await pending).diagnostic.status, 'VECTOR_ABORTED'); assert.equal(calls, 0);
  finish(); await flush();
  assert.equal(calls, 0); assert.equal(index.getState().status, 'ready');
  assert.equal((await index.query({ source, queryContext: { text: '苹果' } })).diagnostic.status, 'ready'); assert.equal(calls, 1);
});

test('读取超过五秒但在十五秒内完成，首轮仍使用索引', async t => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish, entered, calls = 0, settled = false;
  const started = new Promise(resolve => { entered = resolve; });
  const index = createVectorIndex({ client: { ...h.client, get: async (...args) => {
    if (args[1] === VECTOR_INDEX_ID) await new Promise(resolve => { finish = resolve; entered(); });
    return h.client.get(...args);
  } }, api: { embed: async (_config, texts) => { calls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }) });
  const pending = index.query({ source, queryContext: { text: '苹果' } }).then(result => { settled = true; return result; }); await started;
  t.mock.timers.tick(11000); await flush(); assert.equal(settled, false); assert.equal(calls, 0);
  finish(); assert.equal((await pending).diagnostic.status, 'ready'); assert.equal(calls, 1);
});

test('索引读取有独立期限；超时诊断不冒充接口超时，迟到读取只供后续轮次', async t => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish, entered, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const index = createVectorIndex({ client: { ...h.client, get: async (...args) => {
    if (args[1] === VECTOR_INDEX_ID) await new Promise(resolve => { finish = resolve; entered(); });
    return h.client.get(...args);
  } }, api: { embed: async (_config, texts) => { calls++; return vectors(texts); } },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }) });
  const pending = index.query({ source, queryContext: { text: '苹果' } }); await started;
  t.mock.timers.tick(15000);
  const failed = await pending;
  assert.equal(failed.diagnostic.status, 'VECTOR_INDEX_LOAD_TIMEOUT'); assert.equal(failed.diagnostic.request, undefined); assert.equal(calls, 0);
  finish(); await flush(); assert.equal(calls, 0);
  assert.equal((await index.query({ source, queryContext: { text: '苹果' } })).diagnostic.status, 'ready'); assert.equal(calls, 1);
});

async function detachedFixture(t, { local = false } = {}) {
  const saved = globalThis.__TAURITAVERN__;
  globalThis.__TAURITAVERN__ = { api: { extension: { store: {} } } };
  t.after(() => { if (saved === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = saved; });
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({ length: 81 }, (_, i) => rawFloor(source, i + 1)));
  const h = harness(source);
  await h.index.build();
  const ttTiming = createTtTiming(), open = ttTiming.begin();
  open.target = source.chatId; open.finish('idle');
  const trace = () => ttTiming.snapshot(true).open.timeline;
  const gate = Promise.withResolvers(), issued = Promise.withResolvers(), calls = [], packets = [], writes = [];
  const live = { account: 'synthetic-account', chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, config: { ...config }, enabled: true };
  const manifest = h.records.get(VECTOR_INDEX_ID);
  const first = async () => { issued.resolve(); await gate.promise; };
  const client = { ...h.client, async getMany(collection, ids) {
    packets.push(ids.length);
    if (packets.length === 1) await first();
    return Promise.all(ids.map(async recordId => ({ recordId, status: 200, envelope: await h.client.get(collection, recordId) })));
  } };
  const index = createVectorIndex({ client, ttTiming, identityProvider: () => ({ chatId: live.chatId }), currentRoot: () => live,
    isEnabled: () => live.enabled, accountHandleProvider: () => live.account, configProvider: () => live.config,
    sourceProvider: async () => source,
    vectorCache: { async read() {
      if (!local) return null;
      await first();
      return new Map(manifest.data.shardIds.map(id => [id, h.records.get(id).data]));
    }, async write(_, __, rows) { writes.push(rows.length); } },
    api: { async embed(_, texts) { calls.push(texts.length); return vectors(texts); } } });
  t.after(() => { gate.resolve(); index.abortAll(); ttTiming.cancel(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const query = () => index.query({ source, queryContext: { text: '苹果' } });
  const timeout = async () => {
    const result = query();
    await issued.promise;
    for (let i = 0; i < 100 && !trace().events.some(e => e.action === 'deadline'); ++i) await flush();
    assert.ok(trace().events.some(e => e.action === 'deadline'));
    t.mock.timers.tick(15000);
    const value = await result;
    assert.equal(value.diagnostic.status, 'VECTOR_INDEX_LOAD_TIMEOUT');
    assert.deepEqual(value.candidates, []);
    assert.equal(index.getState().query.timeoutOrigin, 'index_load');
    assert.equal(calls.length, 0);
  };
  return { index, live, manifest, gate, issued, calls, packets, writes, trace, query, timeout, source };
}

test('TT 索引首查离开后保留 loadId，已发批次核验后继续加载，后续查询命中', async t => {
  for (const mode of ['continue', 'local', 'incremental']) await t.test(mode, async t => {
    const h = await detachedFixture(t, { local: mode === 'local' });
    await h.timeout();
    assert.deepEqual(h.packets, mode === 'local' ? [] : [4]);
    const atDeadline = h.trace().events.find(e => e.action === 'consumer_detached' && e.reason === 'timeout');
    assert.equal(atDeadline.waiter, 1);
    if (mode === 'local') assert.equal(atDeadline.backfill, null);
    else {
      assert.deepEqual(atDeadline.backfill, { unit: 'batch', planned: 2, started: 1, returned: 0, verified: 0, remaining: 2 });
      assert.equal(h.trace().events.find(e => e.action === 'backfillStart').loadId, atDeadline.loadId);
    }
    h.gate.resolve(); await flush();
    if (mode === 'incremental') {
      h.source.rawSources[0] = await rawFloor(h.source, 1, '正文已改');
      assert.equal((await h.index.updateIncrementally()).status, 'ready');
      assert.deepEqual(h.calls, [1]);
    }
    await flush();
    assert.equal(h.index.getActivityState().busy, false);
    assert.deepEqual(h.packets, mode === 'local' ? [] : [4, 2]);
    const trace = h.trace();
    const event = name => trace.events.find(e => e.action === name);
    assert.equal(event('timeout').loadId, event('publish').loadId);
    if (mode !== 'local') {
      assert.equal(event('readProfile').batches, 2);
      assert.equal(event('readProfile').verified, 2);
      assert.equal(event('readProfile').unclassified, 2);
      assert.equal(trace.events.find(e=>e.reason==='timeout'&&e.action==='consumer_detached').backfill.remaining, 2);
    } else assert.equal(event('backfillStart'), undefined);
    assert.ok(trace.events.some(e => e.action === 'consumer_detached' && e.reason === 'timeout' && e.count === 0));
    assert.equal(trace.events.filter(e => e.action === 'create').length, 1);
    assert.equal((await h.query()).diagnostic.status, 'ready');
    assert.equal(h.trace().events.at(-1).action, 'hit');
    assert.equal(h.trace().events.at(-1).loadId, trace.events.filter(e => e.action === 'publish').at(-1).loadId);
    assert.doesNotMatch(JSON.stringify(h.trace()), /synthetic-account|苹果|test-key|vector.invalid|mock-embedding|floor-1|"chat"|generation/);
  });
});

test('TT 无消费者加载失效后不发布、不写本机缓存、不抢原生读取', async t => {
  for (const action of ['chat', 'narrative', 'account', 'config', 'disabled', 'epoch', 'revision', 'rebuild', 'order']) await t.test(action, async t => {
    const h = await detachedFixture(t);
    await h.timeout();
    assert.deepEqual(h.packets, [4]);
    if (action === 'chat') h.live.chatId = 'another';
    if (action === 'narrative') h.live.narrativeGeneration = 'another';
    if (action === 'account') h.live.account = 'another';
    if (action === 'config') h.live.config.model = 'another';
    if (action === 'disabled') h.live.enabled = false;
    if (action === 'epoch') h.index.abortAll();
    if (action === 'revision') h.manifest.revision++;
    if (action === 'rebuild') h.manifest.data.rebuildId = 'another';
    if (action === 'order') h.manifest.data.shardIds.reverse();
    h.gate.resolve(); await flush();
    const events = h.trace().events;
    assert.ok(!events.some(e => e.action === 'publish'));
    assert.equal(events.find(e => e.action === 'discard')?.reason, ['revision', 'rebuild', 'order'].includes(action) ? 'directory' : action);
    assert.equal(h.index.getActivityState().busy, false);
    assert.deepEqual(h.calls, []); assert.deepEqual(h.writes, []);
  });
});

test('TT 增量核对相同来源并不保证已预热，超时后发布、暖命中与重置后重读可区分', async t => {
  const h = await detachedFixture(t);
  h.index.abortAll(); // An empty reset did not evict any cache.
  assert.equal((await h.index.updateIncrementally()).status, 'unchanged');
  assert.deepEqual(h.packets, []);
  assert.equal(h.trace().events.find(e => e.action === 'unchanged').warmed, false);
  await h.timeout();
  const first = h.index.getState().query.loadId;
  h.gate.resolve(); await flush();
  assert.equal(h.index.getState().query.timeoutOrigin, 'index_load', '迟到发布不能改写已结束的查询');
  assert.equal((await h.query()).diagnostic.status, 'ready');
  assert.equal(h.index.getState().query.loadId, first);
  h.index.abortAll();
  assert.equal((await h.query()).diagnostic.status, 'ready');
  const next = h.index.getState().query.loadId;
  assert.ok(next > first);
  const events = h.trace().events;
  assert.deepEqual(events.filter(e => e.action === 'create').map(e => e.reason), ['cold', 'epoch']);
  assert.deepEqual(events.filter(e => e.action === 'publish').map(e => e.loadId), [first, next]);
  assert.equal(new Set(events.filter(e => e.action === 'warmKey').map(e => e.tag)).size, 1);
  assert.deepEqual(h.packets, [4, 2, 4, 2]);
});

test('冷读期间模型或生命周期变更，旧读取按配置或显式重置处理', async () => {
  for (const action of ['model', 'epoch']) {
    const source = await sourceFixture(), h = harness(source); await h.index.build();
    let finish, entered, calls = 0, route = config;
    const started = new Promise(resolve => { entered = resolve; });
    const index = createVectorIndex({ client: { ...h.client, get: async (...args) => {
      if (args[1] === VECTOR_INDEX_ID) await new Promise(resolve => { finish = resolve; entered(); });
      return h.client.get(...args);
    } }, api: { embed: async (_config, texts) => { calls++; return vectors(texts); } },
      configProvider: () => route, identityProvider: () => ({ chatId: source.chatId }) });
    const pending = index.query({ source, queryContext: { text: '苹果' } }); await started;
    if (action === 'model') route = { ...config, model: 'other' };
    else {
      index.abortAll();
      const terminal = index.getState().query;
      assert.equal(terminal.status, 'cancelled'); assert.equal(terminal.pendingStep, 'indexLoad');
      assert.equal(terminal.abortOrigin, 'client_abort_all'); assert.equal(terminal.abortReason, 'indexReset');
    }
    finish(); const result = await pending; await flush();
    assert.ok(['changed', 'VECTOR_ABORTED'].includes(result.diagnostic.status));
    assert.equal(calls, 0); assert.equal(index.getState().status, 'idle');
  }
});

test('索引读取失败保留安全阶段与后端码，并继续既有 unavailable 回退', async () => {
  const source = await sourceFixture();
  const index = createVectorIndex({ client: { get: async () => { throw Object.assign(new Error('private body'), { code: 'BACKEND_UNAVAILABLE', status: 503 }); } },
    api: { embed: async () => { throw new Error('must not call'); } }, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }) });
  const activities = []; index.subscribe(() => activities.push(index.getActivityState()));
  const result = await index.query({ source, queryContext: { text: '苹果' } });
  assert.equal(result.diagnostic.status, 'unavailable');
  assert.equal(index.getState().query.pendingStep, 'indexLoad');
  assert.equal(index.getState().query.load.exitReason, 'readFailed');
  assert.equal(index.getState().query.load.backendCode, 'BACKEND_UNAVAILABLE');
  assert.equal(index.getState().query.load.httpStatus, 503);
  assert.equal(JSON.stringify(index.getState()).includes('private body'), false);
  assert.equal(activities.some(value => value.busy), true);
  assert.equal(activities.at(-1).busy, false, '读取失败也以settled通知熄灯');
});

test('不同聊天或纪元的来源不复用其他来源缓存；人工摘要撤来源后无旧命中', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  for (const changed of [ { ...source, chatId: 'other' }, { ...source, narrativeGeneration: 'other' }, { ...source, rawSources: [] } ]) {
    assert.equal((await h.index.query({ source: changed, queryContext: { text: '苹果' } })).candidates.length, 0);
  }
  h.setConfig({ ...config, model: 'other' });
  assert.equal((await h.index.query({ source, queryContext: { text: '苹果' } })).candidates.length, 0);
});

test('建索引进行中，召回立即走回退；取消后迟到结果不写 manifest', async () => {
  const source = await sourceFixture(); let finish, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const h = harness(source, { api: { embed: async () => new Promise(resolve => { finish = resolve; entered(); }) } });
  const build = h.index.build(); await started;
  assert.equal((await h.index.query({ source, queryContext: { text: '苹果' } })).diagnostic.status, 'busy');
  h.index.abortAll(); finish([[1, 0]]);
  await assert.rejects(build, { code: 'VECTOR_ABORTED' }); assert.equal(h.records.has(VECTOR_INDEX_ID), false);
});

test('构建期间来源被人工改掉时不提交旧索引', async () => {
  const source = await sourceFixture(), h = harness(source);
  let finish, entered, current = source; const started = new Promise(resolve => { entered = resolve; });
  const api = { embed: async () => new Promise(resolve => { finish = resolve; entered(); }) };
  const index = createVectorIndex({ client: h.client, api, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => current });
  const build = index.build(); await started;
  current = { ...source, rawSources: [] };
  finish([[1, 0]]); await assert.rejects(build);
  assert.equal(h.records.has(VECTOR_INDEX_ID), false);
});

test('向量缓存由现有存储管理回收旧 shard，保留当前 manifest 引用', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  const firstShard = [...h.records.keys()].find(id => id.startsWith(VECTOR_SHARD_PREFIX));
  const orphan = structuredClone(h.records.get(firstShard)); orphan.recordId = `${VECTOR_SHARD_PREFIX}${'f'.repeat(40)}`;
  const stats = await classifyStorageRecords([...h.records.values(), orphan], { root: { narrativeGeneration: source.narrativeGeneration }, checkpoint: { producedRefs: {} } }, 'chat');
  assert.equal(stats.stats.active.count, 2); assert.deepEqual(stats.candidates.map(value => value.recordId), [orphan.recordId]);
  const changed = await classifyStorageRecords([...h.records.values()], { root: { narrativeGeneration: 'other' }, checkpoint: { producedRefs: {} } }, 'chat');
  assert.equal(changed.candidates.length, 2);
});

test('首轮冷读的语义片段通过同一 LLM 筛选进最终8k，归档锚时间不冒充实际楼时间', async () => {
  const source = await sourceFixture(), h = harness(source); await h.index.build();
  const restored = createVectorIndex({ client: h.client, api: { embed: async (_config, texts) => vectors(texts) },
    configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }) });
  let payload;
  const selected = await selectRecallWithLlm({ source, queryContext: { text: '我要回忆烘焙配方', latestUserText: '我要回忆烘焙配方', recentAssistantText: '', previousUserText: '' }, contextSize: 20000,
    semanticProvider: input => restored.query(input), generateUtilityTask: async request => {
      payload = JSON.parse(request.taskMessages[0].content);
      return { jsonData: { history_exclude_keys: [], state_exclude_keys: [] } };
    } });
  assert.ok(payload.candidates.some(value => value.fact.includes('六百克苹果')));
  assert.ok(selected.injectionText.includes('六百克苹果')); assert.ok(selected.injectionText.includes('时间未标注'));
  assert.equal(selected.floors.find(value => value.floorId === 'floor-1').items.some(value => value.rawWitness), true);
  assert.ok(selected.limits.estimatedTokenBudget <= 8000); assert.ok(selected.stages.estimatedTokenCount <= 8000);
  assert.equal(selected.selectorDiagnostic.semantic.candidateCount, 1);
});

test('向量失败仍给 LLM 原来48条；有效语义时原候选36条与12片段，共享24000字符', async () => {
  const source = await sourceFixture();
  source.floorMemories[0].events = Array.from({ length: 70 }, (_, i) => ({ title: `苹果配方${i}`, description: `苹果配方${i}所用的原料与步骤`, candidateStatus: 'accepted' }));
  const queryContext = { text: '苹果配方', latestUserText: '苹果配方' };
  let count, texts;
  const generateUtilityTask = async request => { const payload = JSON.parse(request.taskMessages[0].content); count = payload.candidates.length; texts = payload.candidates; return { jsonData: { history_exclude_keys: [], state_exclude_keys: [] } }; };
  await selectRecallWithLlm({ source, queryContext, contextSize: 20000, semanticProvider: async () => { throw new Error('failed'); }, generateUtilityTask });
  assert.equal(count, 48);
  const raw = source.rawSources[0];
  const textsByChunk = Array.from({ length: 12 }, (_, i) => (`原文${i}苹果配方` + '资料'.repeat(220)).slice(0, 400));
  raw.canonicalContent = textsByChunk.join(''); raw.fingerprint = await hash(raw.canonicalContent);
  const candidates = await Promise.all(textsByChunk.map(async (text, i) => ({ text, witness: { floorId: raw.floorId, assistantSeq: raw.assistantSeq, floorMemoryId: raw.floorMemoryId, memoryFloorId: raw.memoryFloorId, memoryAssistantSeq: raw.memoryAssistantSeq, fingerprint: raw.fingerprint, offset: i * 400, length: text.length, textFingerprint: await hash(text) } })));
  for (const candidate of candidates) assert.equal(await rawWitnessValid(candidate.witness, source), true);
  await selectRecallWithLlm({ source, queryContext, contextSize: 20000, semanticProvider: async () => ({ candidates, diagnostic: { status: 'ready', candidateCount: 12 } }), generateUtilityTask });
  assert.equal(count, 48); assert.equal(texts.filter(row => row.fact.includes('sourceFragment')).length, 12);
  assert.ok(texts.reduce((sum, row) => sum + `${row.key}｜${row.fact}`.length + 1, 0) <= 24000);
});

test('已取消请求不发 API；不响应 abort 的传输也有硬超时且无重试', async () => {
  let calls = 0;
  const api = createVectorApiClient({ fetchImpl: async () => { calls++; return new Promise(() => {}); } });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(api.embed(config, ['苹果'], { signal: controller.signal }), { code: 'VECTOR_ABORTED' }); assert.equal(calls, 0);
  await assert.rejects(api.embed(config, ['苹果'], { timeoutMs: 10 }), { code: 'VECTOR_TIMEOUT' }); assert.equal(calls, 1);
});

test('向量诊断区分等待响应与读取结果；超时后的迟到响应不改已交付记录', async () => {
  let resolveFetch, calls = 0, snapshots = [];
  const api = createVectorApiClient({ fetchImpl: () => { calls++; return new Promise(resolve => { resolveFetch = resolve; }); } });
  await assert.rejects(api.embed(config, ['正文不可记录'], { timeoutMs: 10, onDiagnostic: value => snapshots.push(value) }), { code: 'VECTOR_TIMEOUT' });
  const waiting = snapshots[0];
  assert.equal(waiting.phase, 'request'); assert.equal(waiting.responseHeadersMs, null); assert.equal(waiting.responseBodyMs, null);
  assert.equal(waiting.inputCharacters, 6); assert.equal(waiting.timeoutMs, 10); assert.equal(calls, 1);
  resolveFetch({ ok: true, status: 200, json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }) });
  await flush(); assert.equal(waiting.phase, 'request'); assert.equal(snapshots.length, 1);
  assert.doesNotMatch(JSON.stringify(waiting), /正文不可记录|test-key|vector\.invalid/u);
  const stalledBody = createVectorApiClient({ fetchImpl: async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }) });
  await assert.rejects(stalledBody.embed(config, ['苹果'], { timeoutMs: 10, onDiagnostic: value => snapshots.push(value) }), { code: 'VECTOR_TIMEOUT' });
  assert.equal(snapshots[1].phase, 'response'); assert.equal(snapshots[1].httpStatus, 200);
  assert.ok(Number.isFinite(snapshots[1].responseHeadersMs)); assert.equal(snapshots[1].responseBodyMs, null);
  const completed = createVectorApiClient({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }) }) });
  await completed.embed(config, ['苹果'], { onDiagnostic: value => { snapshots.push(value); throw new Error('诊断不能中断召回'); } });
  assert.equal(snapshots[2].phase, 'complete'); assert.ok(Number.isFinite(snapshots[2].responseBodyMs));
});

test('向量查询在失败回退与成功时都传递请求阶段，复用查询不伪造新请求', async () => {
  const source = await sourceFixture(); let failQuery = true, queryCalls = 0;
  const request = { phase: 'request', pendingStage: 'fetch_called', lastSuccessfulStage: 'fetch_called', inputCharacters: 2, inputSha256: `sha256:${'d'.repeat(64)}`, timeoutMs: 15000, durationMs: 15000 };
  const h = harness(source, { api: { embed: async (_config, texts, options) => {
    if (options.onDiagnostic && options.timeoutMs === 15000) {
      queryCalls++;
      options.onDiagnostic({ ...request, requestId: `test-request-${queryCalls}` });
      if (failQuery) throw Object.assign(new Error('timeout'), { code: 'VECTOR_TIMEOUT' });
    }
    return vectors(texts);
  } } });
  await h.index.build();
  const failed = await h.index.query({ source, queryContext: { text: '苹果' } });
  assert.equal(failed.diagnostic.status, 'VECTOR_TIMEOUT'); assert.equal(failed.diagnostic.request.phase, request.phase);
  assert.equal(failed.diagnostic.request.timeoutMs, request.timeoutMs); assert.equal(failed.diagnostic.request.durationMs, request.durationMs);
  assert.equal(queryCalls, 2); assert.equal(failed.diagnostic.requestCount, 2); assert.equal(failed.diagnostic.retryOutcome, 'retry_failed');
  assert.notEqual(failed.diagnostic.requestAttempts[0].requestId, failed.diagnostic.requestAttempts[1].requestId);
  failQuery = false;
  const success = await h.index.query({ source, queryContext: { text: '苹果' } });
  assert.equal(success.diagnostic.status, 'ready'); assert.equal(success.diagnostic.request.phase, request.phase);
  assert.equal(success.diagnostic.request.timeoutMs, request.timeoutMs); assert.equal(success.diagnostic.request.durationMs, request.durationMs);
  assert.equal(queryCalls, 3);
  const reused = await h.index.query({ source, queryContext: { text: '苹果' } });
  assert.equal(reused.diagnostic.status, 'ready'); assert.equal(reused.diagnostic.request, undefined);
});

test('真实查询首个15秒超时后补试成功，双请求指纹/ID保留且首个迟到响应被隔离', async t => {
  const source = await sourceFixture(); let calls = 0, hold = false;
  const pendingFetches = []; let firstStarted, secondStarted;
  const startedFirst = new Promise(resolve => { firstStarted = resolve; });
  const startedSecond = new Promise(resolve => { secondStarted = resolve; });
  const response = (body, id, resultVectors = vectors(body.input)) => ({ ok: true, status: 200,
    headers: { get: name => name === 'x-request-id' ? id : null },
    json: async () => ({ data: resultVectors.map((embedding, index) => ({ index, embedding })) }) });
  const api = createVectorApiClient({ fetchImpl: (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (!hold) return Promise.resolve(response(body, 'build-request-id-0001'));
    return new Promise(resolve => {
      pendingFetches.push({ resolve, body });
      (pendingFetches.length === 1 ? firstStarted : secondStarted)();
    });
  } });
  const h = harness(source, { api }); await h.index.build(); assert.equal(calls, 1);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); hold = true;
  const controller = new AbortController();
  const pending = h.index.query({ source, queryContext: { text: '苹果' }, signal: controller.signal }); await startedFirst;
  t.mock.timers.tick(15000); await flush(); await startedSecond;
  assert.equal(calls, 3, '第一次超时后只补发一次');
  pendingFetches[0].resolve(response(pendingFetches[0].body, 'late-first-request-0001', [[0, 1]])); await flush();
  pendingFetches[1].resolve(response(pendingFetches[1].body, 'bbbbbbbbbbbbbbbb'));
  const ready = await pending;
  assert.equal(ready.diagnostic.status, 'ready'); assert.equal(ready.candidates.length, 1);
  assert.equal(ready.diagnostic.requestCount, 2); assert.equal(ready.diagnostic.retryOutcome, 'retry_succeeded');
  assert.equal(ready.diagnostic.requestAttempts.length, 2);
  const [first, second] = ready.diagnostic.requestAttempts;
  assert.notEqual(first.requestId, second.requestId); assert.equal(first.inputSha256, second.inputSha256);
  assert.equal(first.timeoutMs, 15000); assert.equal(first.result, 'timeout'); assert.equal(first.errorCode, 'VECTOR_TIMEOUT');
  assert.equal(second.timeoutMs, 15000); assert.equal(second.result, 'succeeded'); assert.equal(second.providerRequestId, 'bbbbbbbbbbbbbbbb');
  assert.equal(ready.diagnostic.request.requestId, second.requestId, '旧字段始终指向最后一次真实请求');
  const cached = await h.index.query({ source, queryContext: { text: '苹果' }, signal: controller.signal });
  assert.equal(cached.diagnostic.status, 'ready'); assert.equal(cached.diagnostic.requestCount, 2); assert.equal(calls, 3, '同轮成功缓存不伪造第三次请求');
  const cachedNextRound = await h.index.query({ source, queryContext: { text: '苹果' }, signal: new AbortController().signal });
  assert.equal(cachedNextRound.diagnostic.status, 'ready'); assert.equal(cachedNextRound.diagnostic.request, undefined);
  assert.equal(cachedNextRound.diagnostic.requestCount, undefined); assert.equal(calls, 3, '新轮复用成功向量缓存不计作API调用');
  const exhausted = await h.index.query({ source, queryContext: { text: '新的查询' }, signal: controller.signal });
  assert.equal(exhausted.diagnostic.status, 'VECTOR_QUERY_BUDGET_EXHAUSTED'); assert.equal(exhausted.diagnostic.retryOutcome, 'budget_exhausted');
  assert.equal(exhausted.diagnostic.requestCount, 2); assert.equal(calls, 3, '预算耗尽时不伪造供应商超时或发送第三次请求');
});

test('双超时耗尽同一signal预算；outer query不发第三次，新signal可恢复', async t => {
  const source = await sourceFixture(); let calls = 0, hold = false, mode = 'stall';
  const pendingFetches = []; let enteredFirst, enteredSecond;
  const startedFirst = new Promise(resolve => { enteredFirst = resolve; }), startedSecond = new Promise(resolve => { enteredSecond = resolve; });
  const response = (body, id) => ({ ok: true, status: 200, headers: { get: name => name === 'x-request-id' ? id : null },
    json: async () => ({ data: vectors(body.input).map((embedding, index) => ({ index, embedding })) }) });
  const api = createVectorApiClient({ fetchImpl: (_url, options) => {
    calls++; const body = JSON.parse(options.body);
    if (hold && mode === 'stall') return new Promise(resolve => { pendingFetches.push({ resolve, body }); (pendingFetches.length === 1 ? enteredFirst : enteredSecond)(); });
    return Promise.resolve(response(body, `provider-request-${String(calls).padStart(4, '0')}`));
  } });
  const h = harness(source, { api }); await h.index.build();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); hold = true;
  const controller = new AbortController();
  const first = h.index.query({ source, queryContext: { text: '苹果' }, signal: controller.signal }); await startedFirst;
  t.mock.timers.tick(15000); await flush(); await startedSecond;
  t.mock.timers.tick(15000); const failed = await first;
  assert.equal(failed.diagnostic.status, 'VECTOR_TIMEOUT'); assert.equal(failed.diagnostic.requestCount, 2);
  assert.equal(failed.diagnostic.retryOutcome, 'retry_failed'); assert.equal(failed.diagnostic.requestAttempts.length, 2);
  assert.ok(failed.diagnostic.requestAttempts.every(item => item.result === 'timeout' && item.errorCode === 'VECTOR_TIMEOUT'));
  const secondInSameRound = await h.index.query({ source, queryContext: { text: '苹果' }, signal: controller.signal });
  assert.equal(secondInSameRound.diagnostic.status, 'VECTOR_TIMEOUT'); assert.equal(secondInSameRound.diagnostic.retryOutcome, 'retry_failed');
  assert.equal(calls, 3, '外层重算沿用同一预算');
  pendingFetches.forEach(item => item.resolve(response(item.body, 'late-timeout-response'))); await flush();
  mode = 'success'; const nextRound = await h.index.query({ source, queryContext: { text: '苹果' }, signal: new AbortController().signal });
  assert.equal(nextRound.diagnostic.status, 'ready'); assert.equal(nextRound.diagnostic.requestCount, 1); assert.equal(calls, 4);
});

test('查询补试期间取消立即停止；硬HTTP错误不自动补试', async t => {
  const source = await sourceFixture(); let calls = 0, hold = false, pendingResolve; const pendingRequests = [];
  let firstStarted, secondStarted;
  const firstWait = new Promise(resolve => { firstStarted = resolve; }), secondWait = new Promise(resolve => { secondStarted = resolve; });
  const api = createVectorApiClient({ fetchImpl: (_url, options) => {
    calls++; const body = JSON.parse(options.body);
    if (hold) return new Promise(resolve => { pendingRequests.push(resolve); pendingResolve = resolve; (pendingRequests.length === 1 ? firstStarted : secondStarted)(); });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ data: vectors(body.input).map((embedding, index) => ({ index, embedding })) }) });
  } });
  const h = harness(source, { api }); await h.index.build(); t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); hold = true;
  const controller = new AbortController(); const pending = h.index.query({ source, queryContext: { text: '苹果' }, signal: controller.signal });
  await firstWait; t.mock.timers.tick(15000); await flush(); await secondWait;
  controller.abort('stopped'); const cancelled = await pending;
  assert.equal(cancelled.diagnostic.status, 'VECTOR_ABORTED'); assert.equal(cancelled.diagnostic.requestCount, 2);
  assert.equal(cancelled.diagnostic.retryOutcome, 'cancelled'); assert.equal(calls, 3);
  pendingResolve({ ok: true, status: 200, json: async () => ({ data: vectors(['苹果']).map((embedding, index) => ({ index, embedding })) }) }); await flush();

  const resetSource = await sourceFixture(); let resetCalls = 0, holdReset = false, resetEntered;
  const resetStarted = new Promise(resolve => { resetEntered = resolve; });
  const resetApi = createVectorApiClient({ fetchImpl: (_url, options) => {
    resetCalls++; if (holdReset) return new Promise(() => resetEntered());
    const body = JSON.parse(options.body); return Promise.resolve({ ok: true, status: 200,
      json: async () => ({ data: vectors(body.input).map((embedding, index) => ({ index, embedding })) }) });
  } });
  const reset = harness(resetSource, { api: resetApi }); await reset.index.build(); holdReset = true;
  const resetting = reset.index.query({ source: resetSource, queryContext: { text: '苹果' } }); await resetStarted;
  reset.index.abortAll(); const resetResult = await resetting;
  assert.equal(resetResult.diagnostic.status, 'VECTOR_ABORTED'); assert.equal(resetResult.diagnostic.requestCount, 1);
  assert.equal(resetResult.diagnostic.retryOutcome, 'cancelled'); assert.equal(resetCalls, 2, 'abortAll不补发');

  let hardCalls = 0;
  const hardApi = createVectorApiClient({ fetchImpl: async (_url, options) => {
    hardCalls++; const body = JSON.parse(options.body);
    return hardCalls === 1
      ? { ok: true, status: 200, json: async () => ({ data: vectors(body.input).map((embedding, index) => ({ index, embedding })) }) }
      : { ok: false, status: 429, json: async () => ({ secret: 'do not retain' }) };
  } });
  const hard = harness(source, { api: hardApi }); await hard.index.build(); const signal = new AbortController().signal;
  const result = await hard.index.query({ source, queryContext: { text: '苹果' }, signal });
  assert.equal(result.diagnostic.status, 'VECTOR_HTTP_ERROR'); assert.equal(result.diagnostic.requestCount, 1); assert.equal(result.diagnostic.retryOutcome, 'not_retried');
  assert.equal(hardCalls, 2, '一次建索引请求加一次失败查询，无API层或召回层重试');
  await hard.index.query({ source, queryContext: { text: '苹果' }, signal }); assert.equal(hardCalls, 2, '硬错误记入同轮终态');
});

test('fetch调用前取消保留0次真实请求计数并安全投影attempt', async () => {
  const source = await sourceFixture(); let controller, fetchCalls = 0, building = true;
  const api = { async embed(_config, texts, { signal, onProgress } = {}) {
    if (building) return vectors(texts);
    onProgress?.({ requestId: 'cancelled-before-fetch', phase: 'request', pendingStage: 'request_prepared', lastSuccessfulStage: 'request_prepared' });
    controller.abort('stopped');
    if (signal.aborted) throw Object.assign(new Error('safe cancellation'), { code: 'VECTOR_ABORTED' });
    fetchCalls++;
    return vectors(texts);
  } };
  const h = harness(source, { api }); await h.index.build(); building = false;
  controller = new AbortController();
  const result = await h.index.query({ source, queryContext: { text: '苹果' }, signal: controller.signal });
  assert.equal(fetchCalls, 0, '准备阶段取消后不会进入实际fetch');
  assert.equal(result.diagnostic.requestCount, 0);
  assert.equal(result.diagnostic.requestAttempts.length, 1);
  assert.equal(result.diagnostic.requestAttempts[0].result, 'cancelled');
  assert.equal(result.diagnostic.requestAttempts[0].lastSuccessfulStage, 'request_prepared');
  const privateView = projectPrivateRecallDiagnostic({ recallStatus: 'stale', lastRecall: { status: 'stale', selectorDiagnostic: {
    mode: 'local', semantic: { status: result.diagnostic.status, ...result.diagnostic },
  } } }, h.index.getState());
  assert.equal(privateView.vector.query.requestCount, 0);
  assert.equal(privateView.vector.query.requestAttempts[0].result, 'cancelled');
  assert.equal(privateView.last.selector.semantic.requestCount, 0);
  assert.doesNotMatch(JSON.stringify(privateView), /test-key|苹果|https:\/\//u);
});

test('首个deadline边界遇到真实配置变更时不补发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const change of ['config']) {
    const source = await sourceFixture(); let calls = 0, hold = false, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const api = createVectorApiClient({ fetchImpl: (_url, options) => {
      calls++; if (hold) return new Promise(() => entered());
      const input = JSON.parse(options.body).input;
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ data: vectors(input).map((embedding, index) => ({ index, embedding })) }) });
    } });
    const h = harness(source, { api }); await h.index.build(); hold = true;
    const pending = h.index.query({ source, queryContext: { text: '苹果' }, signal: new AbortController().signal }); await started;
    h.setConfig({ ...config, model: 'changed-model' });
    t.mock.timers.tick(15000); const result = await pending;
    assert.equal(result.diagnostic.status, 'changed', change); assert.equal(result.diagnostic.requestCount, 1, change); assert.equal(calls, 2, change);
  }
});

test('手动建立分批串行；重复建立复用当前有效向量，不增加模型请求', async () => {
  const source = await sourceFixture(); let active = 0, maximum = 0, calls = 0;
  source.rawSources[0].canonicalContent = '苹果派配方'.repeat(1400); source.rawSources[0].fingerprint = await hash(source.rawSources[0].canonicalContent);
  const h = harness(source, { api: { embed: async (_config, texts) => {
    assert.ok(texts.length <= 16); calls++; active++; maximum = Math.max(maximum, active); await flush(); active--; return vectors(texts);
  } } });
  await h.index.build(); assert.equal(maximum, 1); assert.ok(calls >= 2);
  const previousCalls = calls; await h.index.build(); assert.equal(calls, previousCalls);
});

test('正式召回与向量来源投影复用楼层已验证的原文指纹', async t => {
  const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  const rawTexts = new Set();
  let summaryDigests = 0;
  const summaryText = '人物状态已由用户整理。';
  const expectedSummaryFingerprint = await hash(summaryText);
  for (const count of [8, 16]) {
    const floors = [], snapshots = [], sourceFloorIds = [];
    for (let index = 1; index <= count; index += 1) {
      const id = `fingerprint-floor-${count}-${index}`;
      const canonicalContent = `第${index}楼的已验证正文。`;
      floors.push({ id, assistantSeq: index, content: { canonicalContent, canonicalFingerprint: await hash(canonicalContent) } });
      snapshots.push({ floorId: id, canonicalContent }); sourceFloorIds.push(id); rawTexts.add(canonicalContent);
    }
    const reachable = { status: 'ready', root: { chatId: `fingerprint-chat-${count}`, narrativeGeneration: 'generation', headCheckpointId: 'head' },
      rootRevision: 1, checkpoint: { id: 'head' }, floors,
      floorMemories: [{ id: `aggregate-${count}`, floorId: floors.at(-1).id, recordStatus: 'active', sourceFloorIds, sourceFloorSnapshots: snapshots,
        summary: { effectiveSource: 'user', userText: summaryText } }],
      entities: [], stateDeltas: [], currentStates: [], baseline: null, cseUnavailable: true };
    const store = { readRoot: async () => ({ status: 'ready', data: reachable.root, revision: 1 }), readReachable: async () => reachable };
    const counts = new Map();
    t.mock.method(globalThis.crypto.subtle, 'digest', async function (algorithm, bytes) {
      const text = new TextDecoder().decode(bytes);
      if (rawTexts.has(text)) counts.set(text, (counts.get(text) ?? 0) + 1);
      if (text === summaryText) summaryDigests += 1;
      return digest(algorithm, bytes);
    });

    const recall = await projectRecallSource(reachable, () => new Date('2026-10-16T00:00:00.000Z'));
    assert.equal(recall.rawSources.length, count);
    assert.equal(recall.summarySources.length, 1);
    assert.equal(recall.summarySources[0].fingerprint, expectedSummaryFingerprint);
    assert.deepEqual(recall.rawSources.map(item => item.floorId), sourceFloorIds);
    assert.ok(recall.rawSources.every(item => item.fingerprint === floors.find(floor => floor.id === item.floorId).content.canonicalFingerprint));
    assert.equal([...counts.values()].reduce((sum, value) => sum + value, 0), 0,
      'selected raw text matches the validated floor fingerprints and should not be hashed again');

    counts.clear();
    const vectorSource = await readVectorSource({ store, targetIdentity: { chatId: reachable.root.chatId }, cachedReachable: reachable });
    assert.equal(vectorSource.status, 'ready');
    assert.equal(vectorSource.rawSources.length, count);
    assert.deepEqual(vectorSource.rawSources.map(item => item.fingerprint), recall.rawSources.map(item => item.fingerprint));
    assert.equal([...counts.values()].reduce((sum, value) => sum + value, 0), 0,
      'vector source reader should reuse the same validated floor fingerprints');
    assert.equal('summarySources' in vectorSource, false);
    t.mock.restoreAll();
  }
  assert.equal(summaryDigests, 2, '摘要来源仍各自执行一次独立SHA');
  const legacyText = '缺少已验证指纹的旧单楼正文。';
  const legacy = await projectVectorSources([{ id: 'legacy-memory', floorId: 'legacy-floor', sourceFloorIds: ['legacy-floor'] }],
    [{ id: 'legacy-floor', assistantSeq: 1, content: { canonicalContent: legacyText } }], { includeSummaries: false });
  assert.equal(legacy.rawSources[0].fingerprint, await hash(legacyText), '旧输入没有指纹时仍计算真实原文摘要');
});

function reverseBatchRecordClient(records) {
  const gets = [], completed = [], pending = [];
  let active = 0, maximum = 0, scheduled = false;
  const scheduleDrain = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      const batch = pending.splice(0).reverse();
      for (const item of batch) {
        active -= 1;
        if (item.id !== VECTOR_INDEX_ID) completed.push(item.id);
        if (!records.has(item.id)) item.reject(Object.assign(new Error('missing'), { status: 404 }));
        else {
          const { recordId: _recordId, ...record } = records.get(item.id);
          item.resolve(structuredClone(record));
        }
      }
      if (pending.length) scheduleDrain();
    });
  };
  return { gets, completed, maximum: () => maximum, client: { get(_collection, id) {
    gets.push(id); active += 1; maximum = Math.max(maximum, active);
    return new Promise((resolve, reject) => { pending.push({ id, resolve, reject }); scheduleDrain(); });
  } } };
}

test('首次索引冷读最多四个分片并发、按manifest顺序拼接且保留暖缓存与零向量跳过', async () => {
  const makeRecords = async count => {
    const modelKey = await hash(JSON.stringify([config.url, config.model, config.dimensions]));
    const ids = Array.from({ length: count }, (_, index) => `${VECTOR_SHARD_PREFIX}${String(index + 1).padStart(40, '0')}`);
    const source = { chatId: `cold-${count}`, narrativeGeneration: 'generation', rawSources: [] };
    const records = new Map();
    for (let index = 0; index < count; index += 1) {
      const assistantSeq = index + 1, floorId = `cold-floor-${count}-${assistantSeq}`;
      const canonicalContent = `正文${assistantSeq}`;
      const raw = { floorId, assistantSeq, floorMemoryId: `memory-${assistantSeq}`, memoryFloorId: floorId,
        memoryAssistantSeq: assistantSeq, canonicalContent, fingerprint: await hash(canonicalContent) };
      source.rawSources.push(raw);
      const witness = { floorId, assistantSeq, floorMemoryId: raw.floorMemoryId, memoryFloorId: floorId,
        memoryAssistantSeq: assistantSeq, offset: 0, length: 1, fingerprint: raw.fingerprint, textFingerprint: await hash(canonicalContent.slice(0, 1)) };
      records.set(ids[index], { recordId: ids[index], revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
        chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey,
        rows: [{ witness, vector: 'AACAPwAAAAA=' }] } });
    }
    records.set(VECTOR_INDEX_ID, { recordId: VECTOR_INDEX_ID, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
      chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey, dimensions: 2, shardIds: ids, chunkCount: count } });
    return { records, source, ids };
  };
  for (const count of [8, 16]) {
    const { records, source, ids } = await makeRecords(count);
    let embeds = 0;
    const backend = reverseBatchRecordClient(records), { gets, completed } = backend;
    const client = backend.client;
    const index = createVectorIndex({ client, api: { embed: async (_config, texts) => { embeds += 1; return vectors(texts); } },
      configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }) });
    const result = await index.query({ source, queryContext: { text: '当前描述' } });
    assert.equal(result.diagnostic.status, 'ready');
    assert.equal(backend.maximum(), Math.min(4, count), 'cold reads should use the approved bounded parallelism');
    assert.equal(gets[0], VECTOR_INDEX_ID);
    assert.deepEqual([...gets.slice(1)].sort(), [...ids].sort(), '所有shard恰读一次');
    assert.deepEqual(completed.slice(0, 4), ids.slice(0, 4).reverse(), '首批响应按manifest逆序完成');
    assert.deepEqual(result.candidates.map(candidate => candidate.witness.assistantSeq), Array.from({ length: Math.min(12, count) }, (_, index) => index + 1),
      '真实楼序与manifest一致时，反序响应不改变候选结果');
    assert.equal(embeds, 1);
    const getCount = gets.length;
    const warm = await index.query({ source, queryContext: { text: '当前描述' } });
    assert.deepEqual(warm.candidates, result.candidates);
    assert.equal(gets.length, getCount, '同一查询暖命中不再读取manifest或shard');
    assert.equal(embeds, 1, '同一查询复用已有query vector');
  }
  let gets = 0, embeds = 0;
  const disabled = createVectorIndex({ client: { get: async () => { gets += 1; throw new Error('must not read'); } },
    api: { embed: async () => { embeds += 1; return [[1, 0]]; } }, configProvider: () => null,
    identityProvider: () => ({ chatId: 'vector-off' }), isEnabled: () => true });
  const skipped = await disabled.query({ source: { chatId: 'vector-off', narrativeGeneration: 'generation', rawSources: [] }, queryContext: { text: 'x' } });
  assert.equal(skipped.diagnostic.status, 'disabled');
  assert.equal(gets, 0); assert.equal(embeds, 0);
});

test('慢速：冷读58个16行1024维分片在受限并发内完整解码928行', async () => {
  const shardCount = 58, rowsPerShard = 16, dimensions = 1024;
  const scaleConfig = { ...config, dimensions };
  const modelKey = await hash(JSON.stringify([scaleConfig.url, scaleConfig.model, scaleConfig.dimensions]));
  const ids = Array.from({ length: shardCount }, (_, index) => `${VECTOR_SHARD_PREFIX}${String(index + 1).padStart(40, '0')}`);
  const source = { chatId: 'bounded-scale', narrativeGeneration: 'generation', rawSources: [] };
  const records = new Map();
  const vector = new Float32Array(dimensions); vector[0] = 1;
  const encodedVector = Buffer.from(vector.buffer).toString('base64');
  for (let shardIndex = 0; shardIndex < shardCount; shardIndex += 1) {
    const rows = [];
    for (let rowIndex = 0; rowIndex < rowsPerShard; rowIndex += 1) {
      const sourceIndex = shardIndex * rowsPerShard + rowIndex;
      const floorId = `scale-floor-${sourceIndex + 1}`, canonicalContent = `有界分片原文${sourceIndex + 1}。`;
      const raw = { floorId, assistantSeq: sourceIndex + 1, floorMemoryId: `scale-memory-${sourceIndex + 1}`, memoryFloorId: floorId,
        memoryAssistantSeq: sourceIndex + 1, canonicalContent, fingerprint: await hash(canonicalContent) };
      source.rawSources.push(raw);
      rows.push({ witness: { floorId, assistantSeq: raw.assistantSeq, floorMemoryId: raw.floorMemoryId, memoryFloorId: floorId,
        memoryAssistantSeq: raw.memoryAssistantSeq, offset: 0, length: 1, fingerprint: raw.fingerprint, textFingerprint: await hash(canonicalContent.slice(0, 1)) },
      vector: encodedVector });
    }
    records.set(ids[shardIndex], { recordId: ids[shardIndex], revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
      chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey, rows } });
  }
  records.set(VECTOR_INDEX_ID, { recordId: VECTOR_INDEX_ID, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
    chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey, dimensions, shardIds: ids, chunkCount: shardCount * rowsPerShard } });
  let embeds = 0;
  const backend = reverseBatchRecordClient(records), { gets, completed } = backend;
  const client = backend.client;
  const index = createVectorIndex({ client, api: { embed: async (_config, texts) => { embeds += 1; return texts.map(() => new Array(dimensions).fill(0).map((_, i) => i === 0 ? 1 : 0)); } },
    configProvider: () => scaleConfig, identityProvider: () => ({ chatId: source.chatId }) });
  const result = await index.query({ source, queryContext: { text: '当前描述' } });
  assert.equal(result.diagnostic.status, 'ready');
  assert.equal(index.getState().query.totalIndexRows, shardCount * rowsPerShard);
  assert.ok(backend.maximum() > 1 && backend.maximum() <= 4);
  assert.equal(gets[0], VECTOR_INDEX_ID);
  assert.deepEqual([...gets.slice(1)].sort(), [...ids].sort());
  assert.notDeepEqual(completed.slice(0, 4), ids.slice(0, 4), 'fixture makes initial shard responses complete out of manifest order');
  assert.deepEqual(result.candidates.map(candidate => candidate.witness.floorId),
    Array.from({ length: 12 }, (_, index) => `scale-floor-${index + 1}`), '928行解码后仍按稳定候选排序返回前12条');
  assert.equal(embeds, 1);
});

test('冷读遇到非法分片不发布部分索引，修复后下一次读取完整索引', async () => {
  const { records, source, ids } = await (async () => {
    const modelKey = await hash(JSON.stringify([config.url, config.model, config.dimensions]));
    const shardIds = Array.from({ length: 8 }, (_, index) => `${VECTOR_SHARD_PREFIX}${String(index + 1).padStart(40, '0')}`);
    const value = { chatId: 'invalid-cold', narrativeGeneration: 'generation', rawSources: [] }, stored = new Map();
    for (let index = 0; index < shardIds.length; index += 1) {
      const floorId = `invalid-floor-${index + 1}`, canonicalContent = `可读原文${index + 1}`;
      const raw = { floorId, assistantSeq: index + 1, floorMemoryId: `invalid-memory-${index + 1}`, memoryFloorId: floorId,
        memoryAssistantSeq: index + 1, canonicalContent, fingerprint: await hash(canonicalContent) };
      value.rawSources.push(raw);
      const witness = { floorId, assistantSeq: raw.assistantSeq, floorMemoryId: raw.floorMemoryId, memoryFloorId: floorId,
        memoryAssistantSeq: raw.memoryAssistantSeq, offset: 0, length: 1, fingerprint: raw.fingerprint, textFingerprint: await hash(canonicalContent.slice(0, 1)) };
      stored.set(shardIds[index], { recordId: shardIds[index], revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
        chatId: value.chatId, narrativeGeneration: value.narrativeGeneration, modelKey, rows: [{ witness, vector: 'AACAPwAAAAA=' }] } });
    }
    stored.set(VECTOR_INDEX_ID, { recordId: VECTOR_INDEX_ID, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache',
      chatId: value.chatId, narrativeGeneration: value.narrativeGeneration, modelKey, dimensions: 2, shardIds, chunkCount: shardIds.length } });
    return { records: stored, source: value, ids: shardIds };
  })();
  const validFirstRows = structuredClone(records.get(ids[0]).data.rows);
  records.get(ids[0]).data.rows = [];
  const client = { async get(_collection, id) {
    if (!records.has(id)) throw Object.assign(new Error('missing'), { status: 404 });
    const { recordId: _recordId, ...record } = records.get(id); return structuredClone(record);
  } };
  const index = createVectorIndex({ client, api: { embed: async (_config, texts) => vectors(texts) }, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }) });
  const unavailable = await index.query({ source, queryContext: { text: '当前描述' } });
  assert.equal(unavailable.diagnostic.status, 'unavailable');
  assert.equal(index.getState().query.load.exitReason, 'invalid');
  assert.deepEqual(unavailable.candidates, []);
  records.get(ids[0]).data.rows = validFirstRows;
  const ready = await index.query({ source, queryContext: { text: '当前描述' } });
  assert.equal(ready.diagnostic.status, 'ready');
  assert.equal(ready.candidates.length, 8);
});

test('原文见证使用本次来源lookup，仍逐片核正文指纹与来源字段', async () => {
  const raw = await rawFloor({}, 1, '本轮已保存的连续原文。');
  const chunk = rawSourceChunks({ rawSources: [raw] })[0];
  const witness = { ...chunk.witness, textFingerprint: await hash(chunk.text) };
  const key = value => JSON.stringify([value.floorId, value.assistantSeq, value.memoryFloorId, value.memoryAssistantSeq, value.fingerprint]);
  let scans = 0;
  const source = { rawSources: { find(predicate) { scans += 1; return [raw].find(predicate); } } };
  const lookup = new Map([[key(raw), raw]]);
  assert.equal(await rawWitnessValid(witness, source, lookup), true);
  assert.equal(scans, 0, '显式lookup不再为每个片段线性查找全体来源');
  assert.equal(await rawWitnessValid({ ...witness, memoryAssistantSeq: 2 }, source, lookup), false);
  assert.equal(await rawWitnessValid({ ...witness, offset: raw.canonicalContent.length }, source, lookup), false);
  assert.equal(await rawWitnessValid({ ...witness, textFingerprint: await hash('另一段正文') }, source, lookup), false);
  assert.equal(await rawWitnessValid({ ...witness, floorMemoryId: 'revision-after-summary-edit' }, source, lookup), true, '摘要修订仍不改变原文五字段身份');
  raw.canonicalContent = '同一来源对象中的正文已经改变。';
  assert.equal(await rawWitnessValid(witness, source, lookup), false, 'lookup不替代逐片正文hash');
});

test('原文来源lookup重复键保首，摘要记录ID不参与原文资格', async () => {
  const first = await rawFloor({}, 1, '首个来源的原文。');
  const duplicate = { ...first, floorMemoryId: 'later-memory', canonicalContent: '后一个同键来源。' };
  const source = { rawSources: [first, duplicate] };
  const lookup = createRawSourceLookup(source);
  assert.equal(lookup.size, 1);
  assert.equal([...lookup.values()][0], first);
  const chunk = rawSourceChunks({ rawSources: [first] })[0];
  const witness = { ...chunk.witness, floorMemoryId: 'revised-memory', textFingerprint: await hash(chunk.text) };
  assert.equal(await rawWitnessValid(witness, source, lookup), await rawWitnessValid(witness, source));
  assert.equal(await rawWitnessValid(witness, source, lookup), true);
});

test('连续普通分支复制各用本次目标原文，保持有效行次序', async () => {
  const sourceGraph = await branchVectorFixture('lookup-source', 'lookup-source-generation');
  const selected = selectRecallMemories(sourceGraph);
  const projection = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
  const source = { status: 'ready', chatId: sourceGraph.root.chatId,
    narrativeGeneration: sourceGraph.root.narrativeGeneration, rawSources: projection.rawSources };
  const backend = vectorBackend(); let embeds = 0;
  const index = createVectorIndex({ client: backend.client,
    api: { embed: async (_config, texts) => { embeds++; return vectors(texts); } }, configProvider: () => config,
    identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  await index.build();
  const allRows = [];
  for (const changed of [false, true]) {
    const targetId = `lookup-target-${changed}`, generation = `lookup-generation-${changed}`;
    const target = await branchVectorFixture(targetId, generation);
    if (changed) {
      target.floors[0].content.canonicalContent = '这次目标第一楼是另一份原文。';
      target.floorMemories[0].sourceFloorSnapshots[0].canonicalContent = target.floors[0].content.canonicalContent;
    }
    const ids = await index.copyPrefix({ chatId: source.chatId }, { chatId: targetId }, generation, sourceGraph,
      { retainedFloorIds: target.floors.map(floor => floor.id), targetReachable: target });
    allRows.push(ids.flatMap(id => backend.records.get(`chat-${targetId}/${id}`).data.rows));
  }
  assert.deepEqual(allRows.map(rows => rows.map(row => row.witness.floorId)),
    [['branch-floor-1', 'branch-floor-2'], ['branch-floor-2']]);
  assert.deepEqual(allRows[1][0], allRows[0][1], '有效片段的见证、向量与原次序保持');
  assert.equal(embeds, 1, '只有准备源索引的模拟embedding，复制不生成向量');
});

test('HTML正文同raw已保存快照可替旧清洗文本，chunks新指纹且旧见证失效', async () => {
 const raw = await hash('<html><body><p>她递回钥匙。</p></body></html>');
 const oldText = '<!doctype html>', text = '她递回钥匙。';
 const floor = { id: 'html-floor', assistantSeq: 1, content: { canonicalContent: oldText, canonicalFingerprint: await hash(oldText), rawFingerprint: raw } };
 const memory = { id: 'html-memory', floorId: floor.id, sourceFloorIds: [floor.id], sourceCanonicalContent: text, sourceRawFingerprint: raw };
 const projection = await projectVectorSources([memory], [floor]);assert.equal(projection.rawSources.length, 1);assert.equal(projection.rawSources[0].canonicalContent, text);assert.equal(projection.rawSources[0].fingerprint, await hash(text));
 const chunk = rawSourceChunks(projection)[0];assert.equal(chunk.text, text);chunk.witness.textFingerprint = await hash(text);
 assert.equal(await rawWitnessValid(chunk.witness, projection), true);
 const old = { ...chunk.witness, fingerprint: floor.content.canonicalFingerprint, length: oldText.length, textFingerprint: await hash(oldText) };
 assert.equal(await rawWitnessValid(old, projection), false);
 for (const value of [undefined, 'sha256:invalid', await hash('different raw')]) assert.equal((await projectVectorSources([{ ...memory, sourceRawFingerprint: value }], [floor])).rawSources.length, 0);
 const legacy = await projectVectorSources([{ id: memory.id, floorId: floor.id }], [floor]);assert.equal(legacy.rawSources[0].canonicalContent, oldText);
});

test('HTML正文聚合只凭每个成员snapshot自己的raw，不借anchor或整段聚合正文', async () => {
 const rawA = await hash('raw A'), rawB = await hash('raw B');
 const floors = [{ id: 'member-a', assistantSeq: 1, content: { canonicalContent: '<!doctype html>', rawFingerprint: rawA } },
  { id: 'member-b', assistantSeq: 2, content: { canonicalContent: '<!doctype html>', rawFingerprint: rawB } }];
 const memory = { id: 'aggregate', floorId: 'member-b', sourceFloorIds: ['member-a', 'member-b'], sourceCanonicalContent: '整段聚合不能借给锚楼', sourceRawFingerprint: rawB,
  sourceFloorSnapshots: [{ floorId: 'member-a', canonicalContent: '第一楼故事', rawFingerprint: rawA }, { floorId: 'member-b', canonicalContent: '第二楼故事', rawFingerprint: rawA }] };
 let result = await projectVectorSources([memory], floors);assert.deepEqual(result.rawSources.map(s=>s.floorId), ['member-a']);
 memory.sourceFloorSnapshots.pop();result = await projectVectorSources([memory], floors);assert.deepEqual(result.rawSources.map(s=>s.floorId), ['member-a']);
 memory.sourceFloorSnapshots.push({ floorId: 'member-b', canonicalContent: '第二楼故事', rawFingerprint: rawB });result = await projectVectorSources([memory], floors);assert.deepEqual(result.rawSources.map(s=>s.canonicalContent), ['第一楼故事','第二楼故事']);
 assert.equal(rawSourceChunks(result).map(chunk=>chunk.text).join('|'), '第一楼故事|第二楼故事');
});

test('百炼v4官方兼容端点按10条请求，保16行分片及顺序和缓存', async t => {
  for (const url of ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    'https://dashscope-us.aliyuncs.com/compatible-mode/v1', 'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
    ...['cn-beijing', 'ap-southeast-1', 'cn-hongkong', 'eu-central-1', 'ap-northeast-1', 'us-east-1'].map(region => `https://workspace-123.${region}.maas.aliyuncs.com/compatible-mode/v1`)]) {
    await t.test(url, async () => {
      const source = await sourceFixture();
      source.rawSources = await Promise.all(Array.from({ length: 17 }, (_, index) => rawFloor(source, index + 1, `batch-row-${index + 1}`)));
      const requests = [];
      const api = createVectorApiClient({ fetchImpl: async (target, options) => {
        const body = JSON.parse(options.body); requests.push({ target, body });
        if (body.input.length > 10) return Response.json({ error: { code: 'InvalidParameter' } }, { status: 400 });
        return Response.json({ data: body.input.map((text, index) => ({ index, embedding: [Number(text.split('-').at(-1)), 1] })).reverse() });
      } });
      const h = harness(source, { api }); h.setConfig(normalizeVectorConfig({ url, key: 'fixture-key', model: 'text-embedding-v4' }));
      assert.equal((await h.index.build()).status, 'ready');
      assert.deepEqual(requests.map(request => request.body.input.length), [10, 6, 1]);
      assert.ok(requests.every(request => request.target === `${url}/embeddings`));
      assert.deepEqual(requests.flatMap(request => request.body.input), source.rawSources.map(raw => raw.canonicalContent));
      const manifest = h.records.get(VECTOR_INDEX_ID).data;
      assert.equal(manifest.chunkCount, 17); assert.equal(manifest.dimensions, 2);
      const shards = manifest.shardIds.map(id => h.records.get(id).data);
      assert.deepEqual(shards.map(shard => shard.rows.length), [16, 1]);
      for (const [index, row] of shards.flatMap(shard => shard.rows).entries()) {
        assert.equal(row.witness.floorId, source.rawSources[index].floorId);
        assert.equal(Buffer.from(row.vector, 'base64').readFloatLE(0), Math.fround((index + 1) / Math.hypot(index + 1, 1)));
      }
      const oldIds = [...manifest.shardIds], before = requests.length;
      assert.equal((await h.index.build()).status, 'ready');
      assert.equal(requests.length, before);
      assert.deepEqual(h.records.get(VECTOR_INDEX_ID).data.shardIds, oldIds);
    });
  }
});

test('百炼v4请求容量只应用官方HTTPS兼容地址和精确模型', async () => {
  const official = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  for (const url of ['https://vector.invalid/v1', 'http://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com:8443/compatible-mode/v1', 'https://dashscope.aliyuncs.com/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1?other=1', 'https://dashscope.aliyuncs.com/compatible-mode/v1#other',
    'https://user:pass@dashscope.aliyuncs.com/compatible-mode/v1', 'https://sub.dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com.invalid/compatible-mode/v1', 'https://extra.workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'not a URL']) {
    assert.equal(vectorRequestBatchSize({ url, model: 'text-embedding-v4' }), 16, url);
  }
  for (const model of ['text-embedding-v3', 'TEXT-EMBEDDING-V4', 'vendor/text-embedding-v4', 'Qwen/Qwen3-Embedding-8B']) {
    assert.equal(vectorRequestBatchSize({ url: official, model }), 16, model);
  }
  for (const [url, model] of [['https://vector.invalid/v1', 'text-embedding-v4'], [official, 'text-embedding-v3']]) {
    const source = await sourceFixture();
    source.rawSources = await Promise.all(Array.from({ length: 16 }, (_, index) => rawFloor(source, index + 1)));
    const counts = [], api = createVectorApiClient({ fetchImpl: async (_target, options) => {
      const body = JSON.parse(options.body); counts.push(body.input.length);
      return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) });
    } });
    const h = harness(source, { api }); h.setConfig(normalizeVectorConfig({ url, key: 'fixture', model }));
    assert.equal((await h.index.build()).status, 'ready');
    assert.deepEqual(counts, [16]);
  }
});

test('百炼v4部分缓存仅嵌缺项，子请求失败或取消保原16行原子分片', async t => {
  const route = normalizeVectorConfig({ url: 'https://workspace.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1', key: 'fixture', model: 'text-embedding-v4' });
  const source = await sourceFixture();
  source.rawSources = await Promise.all(Array.from({ length: 16 }, (_, index) => rawFloor(source, index + 1)));
  const counts = [];
  const api = createVectorApiClient({ fetchImpl: async (_target, options) => {
    const body = JSON.parse(options.body); counts.push(body.input.length);
    return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) });
  } });
  const h = harness(source, { api }); h.setConfig(route);
  await h.index.build();
  const changed = { ...source, rawSources: await Promise.all(source.rawSources.map((raw, index) => index < 11 ? rawFloor(source, index + 1, '修改后的原文'+index) : raw)) };
  h.setSource(changed); await h.index.build();
  assert.deepEqual(counts, [10, 6, 10, 1]);
  assert.equal(h.records.get(h.records.get(VECTOR_INDEX_ID).data.shardIds[0]).data.rows.length, 16);

  for (const interruption of ['http400', 'cancel', 'changedConfig']) await t.test(interruption, async () => {
    let index, currentRoute = route;
    const requests = [];
    const api = createVectorApiClient({ fetchImpl: async (_target, options) => {
      const body = JSON.parse(options.body); requests.push(body.input);
      if (interruption === 'http400' && requests.length === 2) return Response.json({ error: { code: 'InvalidParameter' } }, { status: 400 });
      if (requests.length === 1) {
        if (interruption === 'cancel') index.abortAll();
        if (interruption === 'changedConfig') currentRoute = { ...route, model: 'different-model' };
      }
      return Response.json({ data: body.input.map((_, position) => ({ index: position, embedding: [1, 0] })) });
    } });
    const saved = harness(source);
    index = createVectorIndex({ client: saved.client, api, configProvider: () => currentRoute, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
    await assert.rejects(index.build(), { code: interruption === 'http400' ? 'VECTOR_HTTP_ERROR' : 'VECTOR_ABORTED' });
    assert.deepEqual(requests.map(input => input.length), interruption === 'http400' ? [10, 6] : [10]);
    assert.equal(saved.records.size, 0);
    if (interruption === 'http400') {
      const diagnostic = index.getState().buildDiagnostic;
      assert.equal(diagnostic.inputCount, 6); assert.equal(diagnostic.httpStatus, 400);
    }
  });
});

test('第七批向量：订阅异常隔离构建增量冷读暖查，健康订阅和下一操作继续', async t => {
  for (const phase of ['build', 'incremental', 'cold', 'warm']) await t.test(phase, async () => {
    const source = await sourceFixture(), h = harness(source);
    let index = h.index;
    if (['cold', 'warm', 'incremental'].includes(phase)) await index.build();
    if (phase === 'incremental') {
      const canonicalContent = '苹果新的计划';
      source.rawSources.push({ ...source.rawSources[0], floorId: 'floor-2', assistantSeq: 2, floorMemoryId: 'memory-2',
        memoryFloorId: 'floor-2', memoryAssistantSeq: 2, canonicalContent, fingerprint: await hash(canonicalContent) });
    }
    if (phase === 'cold') index = createVectorIndex({ client: h.client, api: { embed: async (_config, texts) => vectors(texts) },
      configProvider: () => config, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
    let healthy = 0;
    const unsubscribe = index.subscribe(() => { throw new Error('TEST_LISTENER'); });
    index.subscribe(() => { healthy++; });
    if (phase === 'build') assert.equal((await index.build()).status, 'ready');
    else if (phase === 'incremental') assert.equal((await index.updateIncrementally()).status, 'ready');
    else {
      const result = await index.query({ source, queryContext: { text: '苹果' } });
      assert.equal(result.diagnostic.status, 'ready'); assert.ok(result.candidates.length > 0);
    }
    assert.equal(index.getActivityState().busy, false);
    assert.ok(healthy > 0);
    unsubscribe();
    assert.equal((await index.query({ source, queryContext: { text: '苹果' } })).diagnostic.status, 'ready');
    assert.equal(index.getActivityState().busy, false);
  });
});

test('328manifest已存丢回执同页建立复用全部已提交分片，初建与增量零重嵌入',async t=>{
 for(const incremental of [false,true])await t.test(incremental?'增量1行':'初建17行',async()=>{
  const base=await sourceFixture();const all=Array.from({length:17},(_,i)=>({...base.rawSources[0],floorId:`floor-${i+1}`,floorMemoryId:`memory-${i+1}`,memoryFloorId:`floor-${i+1}`,assistantSeq:i+1,memoryAssistantSeq:i+1}));let inputs=0;
  const h=harness({...base,rawSources:incremental?all.slice(0,16):all},{api:{embed:async(c,texts)=>{inputs+=texts.length;return texts.map(()=>[1,0]);}}});
  const put=h.client.put;let lose=!incremental;
  h.client.put=async(...args)=>{const value=await put(...args);if(lose&&args[1]===VECTOR_INDEX_ID){lose=false;throw Object.assign(Error('lost'),{code:'BACKEND_NETWORK'});}return value;};
  if(incremental){await h.index.build();h.setSource({...base,rawSources:all});lose=true;assert.equal((await h.index.updateIncrementally()).status,'error');}else await assert.rejects(h.index.build());
  const before=inputs;assert.equal((await h.index.build()).status,'ready');assert.equal(inputs,before);assert.equal(h.records.get(VECTOR_INDEX_ID).data.chunkCount,17);assert.equal(h.index.getState().status,'ready');
 });
});

test('328冷坏缺分片原建立只修坏片并结算忙态，权限网络不作缺片',async t=>{
 for(const kind of ['missing','invalid','owner','permission','network'])await t.test(kind,async()=>{
  const base=await sourceFixture(),all=Array.from({length:17},(_,i)=>({...base.rawSources[0],floorId:`floor-${i+1}`,floorMemoryId:`memory-${i+1}`,memoryFloorId:`floor-${i+1}`,assistantSeq:i+1,memoryAssistantSeq:i+1}));let inputs=0;
  const h=harness({...base,rawSources:all},{api:{embed:async(c,texts)=>{inputs+=texts.length;return texts.map(()=>[1,0]);}}});await h.index.build();
  const manifest=h.records.get(VECTOR_INDEX_ID),id=manifest.data.shardIds[1];if(kind==='missing')h.records.delete(id);if(kind==='invalid')h.records.get(id).data.rows[0].vector='AAAA';if(kind==='owner')h.records.get(id).data.chatId='other';
  const get=h.client.get;h.client.get=async(c,key)=>{if(key===id&&['permission','network'].includes(kind))throw Object.assign(Error('offline'),kind==='permission'?{status:403}:{code:'BACKEND_NETWORK'});return get(c,key);};
  const cold=createVectorIndex({client:h.client,api:{embed:async(c,texts)=>{inputs+=texts.length;return texts.map(()=>[1,0]);}},configProvider:()=>config,identityProvider:()=>({chatId:base.chatId}),sourceProvider:async()=>({...base,rawSources:all})});const before=inputs;
  if(['permission','network'].includes(kind)){await assert.rejects(cold.build());assert.equal(inputs,before);assert.equal(cold.getState().status,'error');}
  else {assert.equal((await cold.build()).status,'ready');assert.equal(inputs-before,1);assert.equal(cold.getState().status,'ready');}
  assert.notEqual(cold.getState().status,'building');
 });
});

test('TT讯飞代理授权取消仅识别宿主500纯文本，其他HTTP与来源保持原错误', async () => {
  const cancelled = 'Endpoint authorization cancelled by user';
  const maas = version => normalizeVectorConfig({ url: `https://maas-api.cn-huabei-1.xf-yun.com/${version}`, key: 'test-key', model: 'embedding-test' });
  for (const version of ['v1', 'v2']) {
    const diagnostics = [];
    const api = createVectorApiClient({ globalRef: { __TAURITAVERN__: {} }, fetchImpl: async url => {
      assert.match(url, /^\/proxy\//u);
      return new Response(cancelled, { status: 500 });
    } });
    await assert.rejects(api.embed(maas(version), ['测试'], { onDiagnostic: value => diagnostics.push(value) }), {
      code: 'VECTOR_PROXY_AUTH_CANCELLED', message: '已取消讯飞代理授权，可再次点击“测试”完成授权。',
    });
    assert.equal(diagnostics[0].httpStatus, 500);
  }
  for (const { globalRef = { __TAURITAVERN__: {} }, config: target = maas('v2'), status = 500, body = cancelled, contentType = 'text/plain' } of [
    { globalRef: {} }, { config }, { config: normalizeVectorConfig({ url: 'https://maas-api.cn-huabei-1.xf-yun.com.evil.test/v2', key: 'test-key' }) },
    { status: 403 }, { status: 404 }, { body: 'ordinary upstream failure' }, { body: cancelled + ' later' },
    { body: JSON.stringify({ error: cancelled }), contentType: 'application/json' }, { contentType: 'application/json' },
  ]) {
    const api = createVectorApiClient({ globalRef, fetchImpl: async () => new Response(body, { status, headers: { 'Content-Type': contentType } }) });
    await assert.rejects(api.embed(target, ['测试']), error => error.code === 'VECTOR_HTTP_ERROR' && error.status === status);
  }
});

test('TT取消代理授权的索引失败保留提示，召回沿既有硬错误路径且不补试', async () => {
  const source = await sourceFixture(); let requests = 0, cancelled = true;
  const maas = normalizeVectorConfig({ url: 'https://maas-api.cn-huabei-1.xf-yun.com/v2', key: 'test-key', model: 'embedding-test' });
  const api = createVectorApiClient({ globalRef: { __TAURITAVERN_MAIN_READY__: Promise.resolve() }, fetchImpl: async (_url, options) => {
    requests++;
    if (cancelled) return new Response('Endpoint authorization cancelled by user', { status: 500 });
    return Response.json({ data: vectors(JSON.parse(options.body).input).map((embedding, index) => ({ index, embedding })) });
  } });
  const h = harness(source, { api }); h.setConfig(maas);
  await assert.rejects(h.index.build(), { code: 'VECTOR_PROXY_AUTH_CANCELLED' });
  assert.match(h.index.getState().error, /已取消.*再次点击“测试”/u);
  assert.equal(h.index.getState().buildDiagnostic.httpStatus, 500);
  assert.equal(requests, 1); assert.equal(h.records.size, 0);
  cancelled = false; await h.index.build(); const before = requests; cancelled = true;
  const signal = new AbortController().signal;
  const result = await h.index.query({ source, queryContext: { text: '苹果' }, signal });
  assert.equal(result.diagnostic.status, 'VECTOR_PROXY_AUTH_CANCELLED'); assert.deepEqual(result.candidates, []);
  assert.equal(result.diagnostic.retryOutcome, 'not_retried'); assert.equal(result.diagnostic.requestCount, 1);
  assert.equal(result.diagnostic.request.httpStatus, 500); assert.equal(requests, before + 1);
  await h.index.query({ source, queryContext: { text: '苹果' }, signal });
  assert.equal(requests, before + 1, '同轮终态沿既有规则不重复请求');
});

test('管理状态沿正式sourceProvider薄读当前原文，目录与建立时见证确定一致', async () => {
  const reachable = await vectorReachableFixture(), records = new Map(), gets = [], stages = [];
  let rootReads = 0, reachableReads = 0, embeds = 0;
  const store = { readRoot: async () => { rootReads++; return { status: 'ready', data: reachable.root, revision: reachable.rootRevision }; },
    readReachable: async () => { reachableReads++; throw new Error('已验证图应直接复用'); } };
  const sourceProvider = task => {
    stages.push(task.stage);
    assert.equal(task.targetIdentity.chatId, reachable.root.chatId);
    return readVectorSource({ store, targetIdentity: task.targetIdentity, getReachable: () => reachable });
  };
  const client = { get: async (_collection, id) => { gets.push(id); if (!records.has(id)) throw Object.assign(new Error('missing'), { status: 404 }); return structuredClone(records.get(id)); },
    put: async (_collection, id, data, revision) => { const record = { revision: revision + 1, data: structuredClone(data) }; records.set(id, record); return record; },
    listRecordIds: async () => [...records.keys()] };
  const make = () => createVectorIndex({ client, configProvider: () => config, identityProvider: () => ({ chatId: reachable.root.chatId }), sourceProvider,
    api: { embed: async (_config, texts) => { embeds++; return vectors(texts); } } });
  const built = await make().build(); records.delete(VECTOR_INDEX_ID); gets.length = 0;
  const status = await make().readIndexStatus({ chatId: reachable.root.chatId, narrativeGeneration: reachable.root.narrativeGeneration });
  assert.deepEqual(status, { status: 'partial', chunkCount: built.chunkCount, totalChunks: built.chunkCount });
  assert.deepEqual(stages, ['source', 'verification', 'status']);
  assert.equal(rootReads, 3); assert.equal(reachableReads, 0); assert.equal(embeds, 1);
  assert.deepEqual(gets, [VECTOR_INDEX_ID], '只读管理无需读取已保存向量');
});

test('TT 大向量索引单页异常只补该页，多次异常停止，迟到结果不覆盖', async () => {
  const browser = localForageHarness(), create = browser.localForage.createInstance;
  let mode = '', resume;
  browser.localForage.createInstance = options => {
    const db = create(options), get = db.getItem;
    db.getItem = async key => {
      if (key === 'tt-page-62' && mode === 'timeout') await new Promise(resolve => { resume = resolve; });
      if ((mode === 'error' && key === 'tt-page-62') || (mode === 'broken' && key.startsWith('tt-page-'))) throw Error('offline');
      return get(key);
    };
    return db;
  };
  const cache = createIndexedDbVectorCache({localForage: browser.localForage, accountHandleProvider: () => 'qa',
    originProvider: () => 'https://test.invalid', paged: true, ioTimeoutMs: 100});
  const ctx = { chatId:'a', account:'qa', configSignature:'A' };
  const records = Array.from({length:1016}, (_, i) => ['id'+i, {i}]);
  const manifest = {revision:1,generationId:'g',data:{modelKey:'X',dimensions:1024,shardIds:records.map(r=>r[0]),chunkCount:16255,narrativeGeneration:'g'}};
  await cache.write(ctx, manifest, records);
  let stats;
  for (mode of ['error','timeout','broken','normal']) {
    const result = await cache.read(ctx, manifest, {report: x => stats=x});
    if (mode === 'normal') { assert.deepEqual(result, new Map(records)); continue; }
    if (mode === 'broken') { assert.equal(stats.stop,'faults'); assert.equal(stats.errors,2); assert.equal(result.size,0); continue; }
    assert.equal(stats.firstFault,63); assert.equal(stats.pagesRead,203);
    assert.equal(stats[mode==='error'?'errors':'timeouts'],1);
    assert.equal(stats.stop,'complete');
    if (mode === 'timeout') { resume(); await new Promise(resolve=>setTimeout(resolve,5)); }
    assert.deepEqual(result, new Map(records.filter((_,i)=>i<310 || i>=315)));
  }
});
