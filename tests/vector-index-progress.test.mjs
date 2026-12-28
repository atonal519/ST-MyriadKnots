import test from 'node:test';
import assert from 'node:assert/strict';
import { createVectorIndex, VECTOR_INDEX_ID } from '../src/v3/vector-index.js';
import { sha256 } from '../src/identity.js';

const config = { url: 'https://vector.invalid/v1', model: 'mock', dimensions: 2, key: 'test' };
async function fixture(count) {
  const canonicalContent = '当前原文片段。', fingerprint = `sha256:${await sha256(canonicalContent)}`;
  const source = { status: 'ready', chatId: 'progress', narrativeGeneration: 'generation', rawSources: Array.from({ length: count }, (_, i) => ({
    floorId: `floor-${i}`, assistantSeq: i + 1, floorMemoryId: `memory-${i}`, memoryFloorId: `floor-${i}`, memoryAssistantSeq: i + 1,
    canonicalContent, fingerprint,
  })) };
  const records = new Map(), gets = [], lists = [], puts = []; let requests = 0, failAt = Infinity, route = config;
  const client = {
    async get(collection, id) { gets.push(id); if (!records.has(id)) throw Object.assign(new Error('missing'), { status: 404 }); return structuredClone(records.get(id)); },
    async put(collection, id, data, expected) { puts.push(id); const result = { revision: expected + 1, data: structuredClone(data) }; records.set(id, result); return result; },
    async listRecordIds(collection) { lists.push(collection); return [...records.keys()]; },
  };
  const make = () => createVectorIndex({ client, api: { async embed(_config, texts) { requests++; if (requests === failAt) throw Object.assign(new Error('余额不足'), { code: 'VECTOR_HTTP_ERROR' }); return texts.map(() => [1, 0]); } },
    configProvider: () => route, identityProvider: () => ({ chatId: source.chatId }), sourceProvider: async () => source });
  const target = { chatId: source.chatId, narrativeGeneration: source.narrativeGeneration };
  return { source, records, gets, lists, puts, client, make, target, fail: value => { failAt = value; }, requests: () => requests, setConfig: value => { route = value; } };
}

test('1.3.7只存112段无manifest或进度记录，冷启动只读目录即识别112/1049可继续', async () => {
  const h = await fixture(1049); h.fail(8);
  await assert.rejects(h.make().build(), { code: 'VECTOR_HTTP_ERROR' });
  assert.equal(h.records.size, 7); assert.equal(h.records.has(VECTOR_INDEX_ID), false);
  const beforeRequests = h.requests(), beforePuts = h.puts.length; h.gets.length = 0;
  const cold = h.make();
  assert.deepEqual(await cold.readIndexStatus(h.target), { status: 'partial', chunkCount: 112, totalChunks: 1049 });
  assert.deepEqual(h.gets, [VECTOR_INDEX_ID], '不读取任何向量分片'); assert.equal(h.lists.length, 1);
  assert.equal(h.requests(), beforeRequests); assert.equal(h.puts.length, beforePuts);
  cold.subscribe(state => { if (state.completed === 48 && state.status === 'building') cold.abortAll({ userInitiated: true }); });
  await assert.rejects(cold.build(), { code: 'VECTOR_ABORTED' });
  assert.equal(h.requests(), beforeRequests, '从0核对到48全为复用，不发送embedding');
  assert.equal(cold.getState().buildDiagnostic.reusedChunks, 48);
  assert.equal(cold.getState().buildDiagnostic.newChunks, 0);
  assert.equal(cold.getState().buildDiagnostic.completedChunks, 48);
  assert.deepEqual(await h.make().readIndexStatus(h.target), { status: 'partial', chunkCount: 112, totalChunks: 1049 }, '本轮核对48不覆盖既有112');
  h.setConfig({ ...config, model: 'other' });
  assert.equal((await h.make().readIndexStatus(h.target)).chunkCount, 0, '别的模型分片不计');
  h.setConfig(config); h.source.narrativeGeneration = 'other-generation';
  assert.equal((await h.make().readIndexStatus({ ...h.target, narrativeGeneration: 'other-generation' })).chunkCount, 0);
});

test('已有当前模型正式索引保持轻量就绪路径，尾楼新增沿既有自动补齐', async () => {
  const h = await fixture(17); const index = h.make(); await index.build();
  assert.deepEqual(await index.readIndexStatus(h.target), { status: 'ready', chunkCount: 17 });
  assert.equal(h.lists.length, 0, '正式索引不再列目录和计算全档散列');
  h.source.rawSources.push({ ...h.source.rawSources[0], floorId: 'added' });
  assert.deepEqual(await index.readIndexStatus(h.target), { status: 'ready', chunkCount: 17 }, '旧正式清单仍可召回，增量沿既有入口补齐');
  assert.equal(h.lists.length, 0);
});

test('混合分片进度按行区分本轮复用17与新算15，保存失败不冒称已保存', async () => {
  const h = await fixture(32); const all = h.source.rawSources; h.source.rawSources = all.slice(0, 17);
  const index = h.make(); await index.build(); h.source.rawSources = all;
  await index.build();
  const diagnostic = index.getState().buildDiagnostic;
  assert.equal(diagnostic.reusedChunks, 17); assert.equal(diagnostic.newChunks, 15);
  assert.equal(diagnostic.completedChunks, 32);
});

test('旧模型正式manifest与新模型断点并存，按当前配置和来源计数', async () => {
  const h = await fixture(33); await h.make().build();
  const original = structuredClone(h.records.get(VECTOR_INDEX_ID));
  h.setConfig({ ...config, model: 'new-model' }); h.fail(h.requests() + 2);
  await assert.rejects(h.make().build(), { code: 'VECTOR_HTTP_ERROR' });
  assert.deepEqual(h.records.get(VECTOR_INDEX_ID), original);
  assert.deepEqual(await h.make().readIndexStatus(h.target), { status: 'partial', chunkCount: 16, totalChunks: 33 });
  h.setConfig(config);
  assert.deepEqual(await h.make().readIndexStatus(h.target), { status: 'ready', chunkCount: 33 });
  h.setConfig({ ...config, model: 'new-model' });
  h.source.rawSources = h.source.rawSources.map(raw => ({ ...raw, fingerprint: `sha256:${'1'.repeat(64)}`, canonicalContent: '已改原文' }));
  assert.deepEqual(await h.make().readIndexStatus(h.target), { status: 'ready', chunkCount: 0, totalChunks: 33 }, '新模型的过期分片不计为可继续');
});

test('向量成功但分片保存失败，已保存不增加，新算仍反映已返回的16段', async () => {
  const h = await fixture(17);
  const client = {
    async get() { throw Object.assign(new Error('missing'), { status: 404 }); },
    async put() { throw Object.assign(new Error('offline'), { status: 500, code: 'BACKEND_HTTP' }); },
  };
  const index = createVectorIndex({ client, api: { embed: async (_config, texts) => texts.map(() => [1, 0]) }, configProvider: () => config,
    identityProvider: () => ({ chatId: h.source.chatId }), sourceProvider: async () => h.source });
  await assert.rejects(index.build(), { code: 'VECTOR_SAVE_FAILED' });
  assert.equal(index.getState().buildDiagnostic.causeCode, 'BACKEND_HTTP');
  assert.equal(index.getState().buildDiagnostic.httpStatus, 500);
  assert.equal(index.getState().completed, 0);
  assert.equal(index.getState().buildDiagnostic.newChunks, 16);
  assert.equal(index.getState().buildDiagnostic.reusedChunks, 0);
});

test('目录读取期间关闭或切换模型，旧结果不冒充当前状态', async () => {
  for (const nextConfig of [null, { ...config, model: 'changed' }]) {
    const h = await fixture(17); let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    h.client.listRecordIds = () => { entered(); return new Promise(resolve => { release = resolve; }); };
    const reading = h.make().readIndexStatus(h.target); await started;
    h.setConfig(nextConfig); release([]);
    assert.deepEqual(await reading, { status: 'unavailable' });
  }
});

test('换配置时在途保存返回，不把旧构建进度回灌新模型界面', async () => {
  const h = await fixture(17), put = h.client.put; let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  h.client.put = async (...args) => { entered(); await new Promise(resolve => { release = resolve; }); return put(...args); };
  const index = h.make(), building = index.build(); await started;
  h.setConfig({ ...config, model: 'changed' }); index.abortAll(); release();
  await assert.rejects(building, { code: 'VECTOR_ABORTED' });
  assert.equal(index.getState().buildDiagnostic, null); assert.equal(index.getState().error, null);
});
