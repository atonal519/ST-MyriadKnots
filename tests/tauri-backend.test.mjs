import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rename, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createTauriBackendFetch, isTauriTavern } from '../src/tauri-backend.js';
import { createBackendClient } from '../src/backend-client.js';
import { createStorageManagement } from '../src/storage-management.js';
import { API_BASE } from '../src/constants.js';
import { validateFoundationGraph } from '../src/v3/foundation-schema.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';

// Match serde_json's sorted maps, including nested objects, rather than a JS
// round-trip that accidentally preserves ordering across the native boundary.
const nativeJson = value => Array.isArray(value) ? value.map(nativeJson) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, nativeJson(value[key])])) : value;

// File-backed double of TT 2.2.0's public API. No real user files or model calls.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'qqj-tt-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }));
  let failWrite = false, failRead = false, failReadAt = null, failWriteAt = null, writeAttempts = 0, writeCount = 0, readCount = 0;
  const location = ({ namespace, table = 'main', key }) => {
    for (const value of [namespace, table, ...(key === undefined ? [] : [key])]) {
      assert.match(value, /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/);
      assert.ok(value.length < 200);
    }
    return key === undefined ? join(root, namespace, table) : join(root, namespace, table, `${key}.json`);
  };
  const names = async path => { try { return await readdir(path); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
  const store = {
    async tryGetJson(opts) {
      readCount += 1;
      if (failReadAt === readCount) throw new Error('injected read failure');
      if (failRead) throw new Error('read failure');
      try { return { found: true, value: JSON.parse(await readFile(location(opts), 'utf8')) }; }
      catch (e) { if (e.code === 'ENOENT') return { found: false }; throw e; }
    },
    async setJson(opts) {
      writeAttempts += 1;
      if (failWriteAt === writeAttempts) throw new Error('injected write failure');
      if (failWrite) throw new Error('write failure');
      const path = location(opts);
      await mkdir(location({ ...opts, key: undefined }), { recursive: true });
      await writeFile(`${path}.tmp`, JSON.stringify(nativeJson(opts.value)));
      await rename(`${path}.tmp`, path);
      writeCount++;
    },
    async deleteJson(opts) {
      writeAttempts += 1;
      if (failWriteAt === writeAttempts) throw new Error('injected delete failure');
      if (failWrite) throw new Error('write failure');
      await rm(location(opts));
      writeCount++;
    },
    async listKeys(opts) { return (await names(location(opts))).filter(n => n.endsWith('.json')).map(n => n.slice(0, -5)); },
    async listTables({ namespace }) { if (failRead) throw new Error('read failure'); return names(join(root, namespace)); },
  };
  const globalRef = { crypto: globalThis.crypto, __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store } } } };
  const fetchImpl = createTauriBackendFetch({ globalRef });
  const client = createBackendClient({ fetchImpl });
  const request = (path, method = 'GET', body) => fetchImpl(`${API_BASE}/v1/${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { client, request, store, globalRef, root, fetchImpl, writes: () => writeCount, reads: () => readCount,
    resetReads: () => { readCount = 0; }, failReadAt: value => { failReadAt = value; },
    failWriteAt: value => { failWriteAt = value; }, resetWriteAttempts: () => { writeAttempts = 0; },
    failWrite: value => { failWrite = value; }, failRead: value => { failRead = value; } };
}

test('TT health checks native IO; read/put/list survive a new client/runtime', async t => {
  const f = await fixture(t);
  assert.equal((await f.client.health()).storage.scope, 'tauritavern-data-root');
  const created = await f.client.put('聊天🙂', '记录'.repeat(64), { text: '记忆🙂', array: [null, 3] }, 0);
  assert.equal(created.revision, 1);
  const restarted = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: { ...f.globalRef } }) });
  assert.deepEqual(await restarted.get('聊天🙂', '记录'.repeat(64)), created);
  assert.deepEqual(await restarted.list('聊天🙂'), [{ recordId: '记录'.repeat(64), ...created }]);
  const batch = await restarted.getMany('聊天🙂', ['记录'.repeat(64), '缺失记录']);
  assert.deepEqual(batch.map(item => [item.recordId, item.status]), [['记录'.repeat(64), 200], ['缺失记录', 404]], 'TT批量读取保留逐项结果');
  const iterated = [];
  for await (const item of restarted.iterRecords('聊天🙂')) iterated.push(item.recordId);
  assert.deepEqual(iterated, ['记录'.repeat(64)], 'TT记录遍历使用原生逐条迭代');
  assert.deepEqual(await restarted.list('other'), []);
  f.failRead(true);
  await assert.rejects(f.client.health(), /read failure/);
});

test('TT批写四路独立记录保输入序及版本，原生最终提交仍可串行', async t => {
  const f = await fixture(t); await f.client.health();
  const original = f.store.setJson;
  let active = 0, maximum = 0, tail = Promise.resolve();
  f.store.setJson = async options => {
    active++; maximum = Math.max(maximum, active);
    try { await new Promise(resolve => setImmediate(resolve)); const saved = tail.then(() => original(options)); tail = saved.catch(() => {}); return await saved; }
    finally { active--; }
  };
  const records = Array.from({ length: 64 }, (_, index) => ({ recordId: `batch-${index}`, expectedRevision: 0, data: { index, nested: { z: '先', a: [null, 3] } } }));
  const saved = await f.client.putMany('c', records);
  assert.deepEqual(saved.map(item => [item.recordId, item.status, item.envelope.revision]), records.map(item => [item.recordId, 200, 1]));
  assert.equal(maximum, 4); assert.equal(f.writes(), 64);
  for (const item of records) assert.deepEqual((await f.client.get('c', item.recordId)).data, item.data);
  const old = saved[0].envelope;
  const updated = (await f.client.putMany('c', [{ ...records[0], expectedRevision: 1, data: { updated: true } }]))[0].envelope;
  assert.equal(updated.revision, 2); assert.equal(updated.createdAt, old.createdAt); assert.equal(updated.generationId, old.generationId);
  await f.client.remove('c', records[0].recordId, 2);
  const trash = await (await f.request('trash/qianqianjie')).json();
  const recreated = (await f.client.putMany('c', [records[0]]))[0].envelope;
  assert.notEqual(recreated.generationId, old.generationId); assert.equal(recreated.revision, 1);
  assert.deepEqual(await (await f.request('trash/qianqianjie')).json(), trash);
});

test('TT批写逐项冲突/坏slot/读写失败不覆盖旧值，其余条仍成功', async t => {
  const f = await fixture(t); await f.client.health();
  const winner = await f.client.put('c', 'conflict', { winner: true }, 0);
  const readWinner = await f.client.put('c', 'read-error', { winner: 'read' }, 0);
  const table = nativeKey(JSON.stringify(['qianqianjie', 'c']));
  const badOptions = { namespace: 'qqj-bainiao-v1', table, key: nativeKey('bad') };
  const bad = { format: 'qqj-tt-json-v2', serialized: '{invalid' }; await f.store.setJson({ ...badOptions, value: bad });
  const read = f.store.tryGetJson, write = f.store.setJson;
  f.store.tryGetJson = options => options.key === nativeKey('read-error') ? Promise.reject(new Error('read failed')) : read(options);
  f.store.setJson = options => options.key === nativeKey('write-error') ? Promise.reject(new Error('write failed')) : write(options);
  const ids = ['conflict', 'bad', 'read-error', 'write-error', 'healthy'];
  const result = await f.client.putMany('c', ids.map(recordId => ({ recordId, data: { attempted: true }, expectedRevision: recordId === 'read-error' ? 1 : 0 })));
  assert.deepEqual(result.map(item => item.status), [409, 500, 500, 500, 200]);
  f.store.tryGetJson = read; f.store.setJson = write;
  assert.deepEqual(await f.client.get('c', 'conflict'), winner); assert.deepEqual(await f.client.get('c', 'read-error'), readWinner);
  assert.deepEqual((await read(badOptions)).value, bad);
  assert.deepEqual((await f.client.get('c', 'healthy')).data, { attempted: true });
  await assert.rejects(f.client.get('c', 'write-error'), error => error.status === 404);
});

test('TT批写重复ID、超量、超字节和非法项全部前置拒绝，零native读写', async t => {
  const f = await fixture(t);
  const item = { recordId: 'a', data: {}, expectedRevision: 0 };
  for (const records of [[item, item], Array.from({ length: 65 }, (_, index) => ({ ...item, recordId: `r-${index}` })),
    [{ ...item, data: 'x'.repeat(1048576) }], [{ ...item, expectedRevision: -1 }], [item, { ...item, recordId: '../bad' }]]) {
    assert.equal((await f.request('record-batch/qianqianjie/c', 'PUT', { records })).status, 400);
  }
  assert.equal(f.reads(), 0); assert.equal(f.writes(), 0);
});

for (const stage of ['read', 'write']) test(`TT批写取消${stage}阶段后收拢全部已发操作才释放namespace`, { timeout: 5000 }, async t => {
  const f = await fixture(t); await f.client.health();
  const records = Array.from({ length: 16 }, (_, index) => ({ recordId: `cancel-${index}`, data: { index }, expectedRevision: 0 }));
  let announce, releaseFirst, releaseRest, finishFirst, submitted = 0, active = 0, laterRead = false;
  const entered = new Promise(resolve => { announce = resolve; }), first = new Promise(resolve => { releaseFirst = resolve; });
  const rest = new Promise(resolve => { releaseRest = resolve; }), firstDone = new Promise(resolve => { finishFirst = resolve; });
  const original = f.store[stage === 'read' ? 'tryGetJson' : 'setJson'];
  f.store[stage === 'read' ? 'tryGetJson' : 'setJson'] = async options => {
    const index = submitted++; active++; if (submitted === 4) announce();
    try { await (index === 0 ? first : rest); return await original(options); }
    finally { active--; if (index === 0) finishFirst(); }
  };
  const controller = new AbortController();
  const saving = f.client.putMany('c', records, { signal: controller.signal }).then(value => ({ value }), error => ({ error }));
  let reading;
  try {
    assert.equal(await Promise.race([entered.then(() => 'entered'), saving.then(() => 'returned')]), 'entered');
    controller.abort(); assert.equal((await saving).error.name, 'AbortError');
    if (stage === 'read') f.store.tryGetJson = async options => { laterRead = true; assert.equal(active, 0); return original(options); };
    else { const read = f.store.tryGetJson; f.store.tryGetJson = async options => { laterRead = true; assert.equal(active, 0); return read(options); }; }
    reading = f.client.get('c', records[0].recordId).then(value => ({ value }), error => ({ error }));
    releaseFirst(); await firstDone; await new Promise(resolve => setImmediate(resolve));
    assert.equal(laterRead, false); assert.equal(submitted, 4); assert.equal(active, 3);
    releaseRest(); const result = await reading;
    if (stage === 'read') { assert.equal(result.error.status, 404); assert.equal(f.writes(), 0); }
    else { assert.deepEqual(result.value.data, { index: 0 }); assert.equal(f.writes(), 4); }
  } finally { releaseFirst(); releaseRest(); await Promise.allSettled([saving, reading].filter(Boolean)); }
});

test('TT native responses retain nested JSON isolation without copying complete records again', async t => {
  const f = await fixture(t);
  const input = { z: { text: '手改摘要', rows: [1, { value: '原值' }] }, a: '保留字段顺序' };
  const expected = structuredClone(input);
  const pending = f.client.put('c', 'r', input, 0);
  input.z.text = '调用者后续草稿';
  const saved = await pending;
  assert.deepEqual(saved.data, expected, '请求已经序列化，不借用调用者的可变对象');
  saved.data.z.rows[1].value = '修改写入响应';
  assert.deepEqual((await f.client.get('c', 'r')).data, expected);

  const direct = await f.client.get('c', 'r');
  direct.data.z.text = '修改单条响应';
  const batch = await f.client.getMany('c', ['r', 'r']);
  assert.deepEqual(batch[0].envelope.data, expected);
  batch[0].envelope.data.z.rows[1].value = '修改批读响应';
  assert.deepEqual(batch[1].envelope.data, expected, '重复ID的两次原生读取互不共享数据');

  const listed = await f.client.list('c');
  assert.deepEqual(listed[0].data, expected);
  listed[0].data.z.text = '修改集合响应';
  const iterator = f.client.iterRecords('c', { requireStreaming: true });
  const first = await iterator.next();
  assert.deepEqual(first.value.data, expected);
  first.value.data.z.rows.push('修改流式响应');
  await iterator.return();
  assert.deepEqual((await f.client.get('c', 'r')).data, expected);
  assert.deepEqual(Object.keys((await f.client.get('c', 'r')).data), ['z', 'a']);

  const deleted = await f.client.remove('c', 'r', 1);
  const restoredResponse = await f.request(`trash/qianqianjie/${deleted.trashId}/restore`, 'POST');
  const restored = await restoredResponse.json();
  restored.data.z.text = '修改还原响应';
  assert.deepEqual((await f.client.get('c', 'r')).data, expected, '响应修改不影响已还原的记录');
});

test('TT批量读取固定最多8条native并发，保持顺序、重复ID与逐项200/404/500', async t => {
  const f = await fixture(t);
  assert.equal((await f.client.health()).capabilities.recordBatchRead, true);
  const ids = Array.from({ length: 57 }, (_, index) => `record-${index}`);
  for (const [index, id] of ids.entries()) await f.client.put('c', id, { index }, 0);
  await f.client.put('c', 'deleted', '旧记录', 0); await f.client.remove('c', 'deleted', 1);
  const table = nativeKey(JSON.stringify(['qianqianjie', 'c']));
  await f.store.setJson({ namespace: 'qqj-bainiao-v1', table, key: nativeKey('bad'), value: { format: 'qqj-tt-json-v2', serialized: '{bad' } });
  const originalRead = f.store.tryGetJson;
  let active = 0, maximum = 0;
  f.store.tryGetJson = async options => {
    active++; maximum = Math.max(maximum, active);
    try {
      await new Promise(resolve => setImmediate(resolve));
      if (options.key === nativeKey('io-failure')) throw new Error('private native read failure');
      return await originalRead(options);
    } finally { active--; }
  };
  const requested = [ids[23], 'missing', 'bad', 'deleted', 'io-failure', ...ids.slice().reverse(), ids[0], 'bad'];
  const writesBefore = f.writes();
  const response = await f.request('record-batch/qianqianjie/c', 'POST', { recordIds: requested });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.map(item => item.recordId), requested);
  assert.deepEqual(result.map(item => item.status), requested.map(id => ['missing', 'deleted'].includes(id) ? 404 : ['bad', 'io-failure'].includes(id) ? 500 : 200));
  assert.ok(maximum > 1, '原生读取实际并行，不再排成逐条namespace任务');
  assert.ok(maximum <= 8, '单批原生读取保持固定上限');
  for (const item of result) {
    if (item.status === 200) assert.equal(item.envelope.data.index, Number(item.recordId.slice('record-'.length)));
    else assert.equal(item.error, item.status === 404 ? 'not_found' : 'storage_error');
  }
  assert.doesNotMatch(JSON.stringify(result), /private native read failure/);
  assert.equal(f.writes(), writesBefore, '批量读取不写入');
});

test('TT批量读取拒绝坏JSON、空批次、超过64条及非法ID，且不读取或写入', async t => {
  const f = await fixture(t); f.resetReads();
  for (const body of [{}, { recordIds: [] }, { recordIds: Array(65).fill('r') }, { recordIds: 'r' },
    { recordIds: ['valid', 1] }, { recordIds: ['valid', ''] }, { recordIds: ['valid', '../bad'] }]) {
    assert.equal((await f.request('record-batch/qianqianjie/c', 'POST', body)).status, 400);
  }
  const malformed = await f.fetchImpl(`${API_BASE}/v1/record-batch/qianqianjie/c`, { method: 'POST', body: '{bad' });
  assert.equal(malformed.status, 400);
  assert.equal((await f.request('record-batch/qianqianjie/c', 'GET')).status, 405);
  assert.equal(f.reads(), 0, '整批参数先验证，不能读到前面的合法ID');
  assert.equal(f.writes(), 0);
});

test('TT64条批读每8条让出共享队列，另一个client的root短预算不等待整批', { timeout: 5000 }, async t => {
  for (const currentCollection of ['large-chat', 'other-chat']) await t.test(currentCollection, async t => {
    const f = await fixture(t), ids = Array.from({ length: 64 }, (_, index) => `floor-${index}`);
    for (const [index, id] of ids.entries()) await f.client.put('large-chat', id, { index }, 0);
    await f.client.put(currentCollection, 'v3-root', { headCheckpointId: 'current-head' }, 0);
    const originalRead = f.store.tryGetJson;
    let announce, release, batchFinished = false, floorsRead = 0, floorsBeforeRoot = null;
    const entered = new Promise(resolve => { announce = resolve; }), gate = new Promise(resolve => { release = resolve; });
    f.store.tryGetJson = async options => {
      if (options.key === nativeKey('v3-root')) floorsBeforeRoot = floorsRead;
      else { floorsRead++; if (floorsRead === 1) announce(); await gate; }
      await new Promise(resolve => setTimeout(resolve, 35));
      return originalRead(options);
    };
    const batch = f.client.getMany('large-chat', ids).then(value => { batchFinished = true; return value; });
    try {
      await entered;
      const foreground = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }), timeoutMs: 180 });
      const reading = foreground.get(currentCollection, 'v3-root'); release();
      assert.equal((await reading).data.headCheckpointId, 'current-head');
      assert.equal(floorsBeforeRoot, 8, '同namespace另一client在首个8条组之后获得原队列');
      assert.equal(batchFinished, false, 'root不等待64条全部扫描');
      const rows = await batch; assert.deepEqual(rows.map(row => row.envelope.data.index), ids.map((_, index) => index));
    } finally { release(); await Promise.allSettled([batch]); f.store.tryGetJson = originalRead; }
  });
});

test('TT批读组间CAS更新root，复制写入期间不开始下一组且查询看到完整新root', { timeout: 5000 }, async t => {
  const f = await fixture(t), ids = Array.from({ length: 24 }, (_, index) => `floor-${index}`);
  for (const [index, id] of ids.entries()) await f.client.put('chat', id, { index }, 0);
  await f.client.put('chat', 'v3-root', { version: 'old' }, 0);
  const originalRead = f.store.tryGetJson, originalWrite = f.store.setJson;
  let announceFirst, announceSecond, announceWrite, releaseFirst, releaseSecond, releaseWrite;
  const first = new Promise(resolve => { announceFirst = resolve; }), second = new Promise(resolve => { announceSecond = resolve; }), writeEntered = new Promise(resolve => { announceWrite = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; }), secondGate = new Promise(resolve => { releaseSecond = resolve; }), writeGate = new Promise(resolve => { releaseWrite = resolve; });
  let floorsRead = 0, active = 0, writing = false;
  f.store.tryGetJson = async options => {
    assert.equal(writing, false, '不能在TT2.2 fallback复制替换期间读取半文件');
    if (options.key === nativeKey('v3-root')) return originalRead(options);
    const index = floorsRead++; active++;
    if (floorsRead === 8) announceFirst(); if (floorsRead === 9) announceSecond();
    try { if (index < 8) await firstGate; else if (index < 16) await secondGate; return await originalRead(options); }
    finally { active--; }
  };
  f.store.setJson = async options => {
    assert.equal(active, 0, '写入前当前8个native读取必须全部settle');
    writing = true; announceWrite();
    try { await writeGate; return await originalWrite(options); } finally { writing = false; }
  };
  const batch = f.client.getMany('chat', ids);
  let outcomes, reading;
  try {
    await first;
    const other = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }) });
    outcomes = Promise.allSettled([f.client.put('chat', 'v3-root', { version: 'new', rows: [1, 2] }, 1), other.put('chat', 'v3-root', { version: 'loser' }, 1)]);
    reading = other.get('chat', 'v3-root'); releaseFirst();
    assert.equal(await Promise.race([writeEntered.then(() => 'write'), second.then(() => 'nextGroup')]), 'write', '排队写入先于下一8条组');
    await new Promise(resolve => setImmediate(resolve)); assert.equal(floorsRead, 8);
    releaseWrite();
    const root = await reading; assert.equal(root.revision, 2); assert.deepEqual(root.data, { version: 'new', rows: [1, 2] });
    const results = await outcomes; assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].reason.status, 409);
    releaseSecond(); assert.equal((await batch).length, ids.length);
  } finally {
    releaseFirst(); releaseSecond(); releaseWrite(); await Promise.allSettled([batch, outcomes, reading]);
    f.store.tryGetJson = originalRead; f.store.setJson = originalWrite;
  }
});

test('TT批量读取取消后不再派发，全部已发native读结束后才允许复制写入并释放后续读取', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.client.health()).capabilities.recordBatchRead, true);
  const ids = Array.from({ length: 24 }, (_, index) => `record-${index}`);
  for (const [index, id] of ids.entries()) await f.client.put('c', id, { index }, 0);
  const originalRead = f.store.tryGetJson, originalWrite = f.store.setJson;
  let announce, releaseFirst, releaseRest, firstFinished;
  const entered = new Promise(resolve => { announce = resolve; });
  const gateFirst = new Promise(resolve => { releaseFirst = resolve; });
  const gateRest = new Promise(resolve => { releaseRest = resolve; });
  const firstDone = new Promise(resolve => { firstFinished = resolve; });
  let submitted = 0, active = 0, followingReadStarted = false, writeStarted = false;
  f.store.tryGetJson = async options => {
    const index = submitted++;
    if (index >= 8) { followingReadStarted = true; assert.equal(active, 0, '后续读取不与已取消批次残留native读重叠'); return originalRead(options); }
    active++; if (submitted === 8) announce();
    try { await (index === 0 ? gateFirst : gateRest); return await originalRead(options); }
    finally { active--; if (index === 0) firstFinished(); }
  };
  f.store.setJson = async options => { writeStarted = true; assert.equal(active, 0, 'fallback copy开始前整批已发读必须全部结束'); return originalWrite(options); };
  const controller = new AbortController(), reason = new DOMException('chat changed', 'AbortError');
  const reading = f.fetchImpl(`${API_BASE}/v1/record-batch/qianqianjie/c`, { method: 'POST', body: JSON.stringify({ recordIds: ids }), signal: controller.signal });
  const cancelled = reading.then(value => ({ value }), error => ({ error }));
  let writing;
  try {
    const earlyResponse = await Promise.race([entered.then(() => null), reading]);
    assert.equal(earlyResponse, null, '批量请求应先提交8个native读取');
    writing = f.client.put('c', ids[0], { index: 'updated' }, 1);
    const written = writing.then(value => ({ value }), error => ({ error }));
    controller.abort(reason);
    assert.equal((await cancelled).error, reason);
    releaseFirst(); await firstDone; await new Promise(resolve => setImmediate(resolve));
    assert.equal(submitted, 8, '取消后不读取剩余16条，也不提前启动下一任务');
    assert.equal(followingReadStarted, false);
    assert.equal(writeStarted, false, '首个worker结束不能释放仍有7个native读的namespace锁');
    releaseRest();
    const saved = await written;
    assert.equal(saved.error, undefined);
    assert.equal(saved.value.revision, 2);
    assert.equal(writeStarted, true);
    assert.equal((await f.client.get('c', ids[0])).data.index, 'updated');
    assert.equal(submitted, 10, '仅8个已发批读、写入前读和最终读取');
  } finally {
    releaseFirst(); releaseRest();
    await Promise.allSettled([reading, writing]);
    f.store.tryGetJson = originalRead; f.store.setJson = originalWrite;
  }
});

test('TT流式枚举逐条读取，yield后释放namespace锁，提前结束不读取其余正文', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const id of ['a', 'b', 'c']) await f.client.put('c', id, { text: `正文-${id}` }, 0);
  f.resetReads();
  const iterator = f.client.iterRecords('c', { requireStreaming: true });
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(f.reads(), 1, '首条产出前只读取一条记录');
  assert.deepEqual((await f.client.get('c', first.value.recordId)).data, first.value.data, '消费者能在同namespace读取，不等待整个迭代结束');
  assert.equal(f.reads(), 2);
  await iterator.return();
  assert.equal(f.reads(), 2, '提前结束不扫描后续正文');
  assert.equal((await iterator.next()).done, true);
});

test('TT流式枚举跳过已删除记录并在取消后停止后续native读取', async t => {
  const f = await fixture(t);
  for (const id of ['a', 'b', 'c']) await f.client.put('c', id, id, 0);
  await f.client.remove('c', 'b', 1);
  const ids = [];
  for await (const item of f.client.iterRecords('c', { requireStreaming: true })) ids.push(item.recordId);
  assert.deepEqual(ids.sort(), ['a', 'c']);
  const controller = new AbortController(); f.resetReads();
  const iterator = f.client.iterRecords('c', { signal: controller.signal, requireStreaming: true });
  await iterator.next();
  const reads = f.reads(); controller.abort();
  await assert.rejects(iterator.next(), error => error.name === 'AbortError');
  assert.equal(f.reads(), reads);
});

test('TT流式枚举沿用单次请求超时与诊断，并在迟到native读取结束后释放锁', { timeout: 5000 }, async t => {
  const f = await fixture(t); await f.client.put('c', 'r', '内容', 0);
  const originalRead = f.store.tryGetJson;
  // Start the deadline check inside the native read. Real disk latency
  // before entry and after release must not consume the test's fake 20 ms.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release, entered;
  const pendingRead = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.store.tryGetJson = async options => { entered(); await pendingRead; return originalRead(options); };
  const client = createBackendClient({ fetchImpl: f.fetchImpl, timeoutMs: 20 });
  const iterator = client.iterRecords('c', { requireStreaming: true });
  try {
    const timed = assert.rejects(iterator.next(), error => error.code === 'BACKEND_TIMEOUT');
    await started;
    t.mock.timers.tick(19);
    assert.ok(!client.getDiagnosticSnapshot().lastFailure);
    t.mock.timers.tick(1);
    await timed;
    assert.equal(client.getDiagnosticSnapshot().lastFailure.outcome, 'timeout');
  } finally {
    release();
    f.store.tryGetJson = originalRead;
  }
  assert.equal((await client.get('c', 'r')).data, '内容');
});

test('TT流式枚举等待native就绪时也按单次请求截止，不在就绪后补扫正文', { timeout: 1000 }, async t => {
  const f = await fixture(t); await f.client.put('c', 'r', '内容', 0); f.resetReads();
  let release;
  f.globalRef.__TAURITAVERN__.ready = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const client = createBackendClient({ fetchImpl: f.fetchImpl, timeoutMs: 20 });
  await assert.rejects(client.iterRecords('c', { requireStreaming: true }).next(), error => error.code === 'BACKEND_TIMEOUT');
  release();
  assert.equal((await client.get('c', 'r')).data, '内容');
  assert.equal(f.reads(), 1, '只有消费者随后主动读取，不补扫已经超时的迭代');
});

test('TT后台慢集合扫描逐条让出队列，当前聊天root在扫描结束前完成', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.client.put('large-chat', 'v3-root', { headCheckpointId: 'current-head' }, 0);
  const slowId = 'v3-floor-memory-slow';
  await f.client.put('large-chat', slowId, { summary: '较大的已保存摘要' }, 0);
  for (let i = 0; i < 50; i++) await f.client.put('large-chat', `floor-${i}`, { summary: '已保存摘要' }, 0);
  const slowKey = `r-${createHash('sha256').update(slowId).digest('hex')}`;
  const originalRead = f.store.tryGetJson;
  let release, announce, gated = false, scanFinished = false;
  const gate = new Promise(resolve => { release = resolve; });
  const scanEntered = new Promise(resolve => { announce = resolve; });
  f.store.tryGetJson = async options => {
    if (options.key === slowKey && !gated) { gated = true; announce(); await gate; }
    await new Promise(resolve => setTimeout(resolve, 10));
    return originalRead(options);
  };
  const scanning = f.client.list('large-chat').then(value => { scanFinished = true; return value; });
  await scanEntered;
  try {
    const foreground = createBackendClient({ fetchImpl: f.fetchImpl, timeoutMs: 250 });
    const reading = foreground.get('large-chat', 'v3-root');
    release();
    const root = await reading;
    assert.equal(root.data.headCheckpointId, 'current-head');
    assert.equal(scanFinished, false, 'root读取与慢扫描交替执行，不等待整份集合');
  } finally {
    release();
    await scanning;
    f.store.tryGetJson = originalRead;
  }
});

test('TT慢集合扫描不阻塞其他聊天的root、向量和人物资料单条读取', { timeout: 5000 }, async t => {
  const f = await fixture(t), slowId = 'v3-floor-memory-slow';
  await f.client.put('large-chat', slowId, { summary: '后台扫描的较大摘要' }, 0);
  for (let i = 0; i < 50; i++) await f.client.put('large-chat', `floor-${i}`, { summary: '已保存摘要' }, 0);
  const targets = [
    ['v3-root', { headCheckpointId: 'other-head' }],
    ['qqj-vector-index', { shardIds: ['existing-shard'] }],
    ['v3-people-workspace', { profilesByEntityId: { keeper: { name: '手填人物' } } }],
  ];
  for (const [id, data] of targets) await f.client.put('other-chat', id, data, 0);
  const slowKey = `r-${createHash('sha256').update(slowId).digest('hex')}`;
  const originalRead = f.store.tryGetJson;
  let release, announce, gated = false, scanFinished = false;
  const gate = new Promise(resolve => { release = resolve; });
  const scanEntered = new Promise(resolve => { announce = resolve; });
  f.store.tryGetJson = async options => {
    if (options.key === slowKey && !gated) { gated = true; announce(); await gate; }
    await new Promise(resolve => setTimeout(resolve, 10));
    return originalRead(options);
  };
  const scanning = f.client.list('large-chat').then(value => { scanFinished = true; return value; });
  await scanEntered;
  try {
    const foreground = createBackendClient({ fetchImpl: f.fetchImpl, timeoutMs: 250 });
    const reading = Promise.all(targets.map(([id]) => foreground.get('other-chat', id)));
    release();
    const found = await reading;
    assert.deepEqual(found.map(item => item.data), targets.map(([, data]) => data));
    assert.equal(scanFinished, false);
  } finally {
    release(); await scanning; f.store.tryGetJson = originalRead;
  }
});

test('TT写入期间保持读写互斥，发布后读完整新值且并发CAS仍只有一个成功', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const before = { version: 'old', nested: { ready: true }, rows: [1, 2, 3] };
  const after = { version: 'new', nested: { ready: false, added: '完整字段' }, rows: [7, 8] };
  await f.client.put('chat', 'v3-root', before, 0);
  const originalWrite = f.store.setJson;
  let release, announce;
  const gate = new Promise(resolve => { release = resolve; });
  const writeEntered = new Promise(resolve => { announce = resolve; });
  let writing = false;
  const originalRead = f.store.tryGetJson;
  f.store.tryGetJson = async options => { assert.equal(writing, false, '不在native复制替换期间读取半文件'); return originalRead(options); };
  f.store.setJson = async options => { writing = true; announce(); await gate; try { return await originalWrite(options); } finally { writing = false; } };
  const first = f.client.put('chat', 'v3-root', after, 1);
  await writeEntered;
  const otherClient = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }), timeoutMs: 250 });
  const writes = Promise.allSettled([first, otherClient.put('chat', 'v3-root', { version: 'losing writer' }, 1)]);
  let outcomes;
  try {
    const reading = otherClient.get('chat', 'v3-root');
    release();
    const pending = await reading;
    assert.equal(pending.revision, 2);
    assert.deepEqual(pending.data, after, '读取等待native写入完整发布');
  } finally {
    release(); outcomes = await writes; f.store.setJson = originalWrite; f.store.tryGetJson = originalRead;
  }
  assert.equal(outcomes[0].status, 'fulfilled');
  assert.equal(outcomes[1].status, 'rejected');
  assert.equal(outcomes[1].reason.status, 409);
  const committed = await otherClient.get('chat', 'v3-root');
  assert.equal(committed.revision, 2);
  assert.deepEqual(committed.data, after, '提交后读取完整新代，没有部分字段或旧值覆盖');
});

test('TT preserves JSON field order through native save, cold read, list and trash restore', async t => {
  const f = await fixture(t);
  const value = { z: 1, a: [{ recordType: 'floor', recordId: 'test', itemId: null }], nested: { second: 2, first: 1 } };
  const saved = await f.client.put('c', 'r', value, 0);
  const cold = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: { ...f.globalRef } }) });
  assert.equal(JSON.stringify((await cold.get('c', 'r')).data), JSON.stringify(value));
  assert.equal(JSON.stringify((await cold.list('c'))[0].data), JSON.stringify(value));
  const deleted = await cold.remove('c', 'r', saved.revision);
  const response = await f.request(`trash/qianqianjie/${deleted.trashId}/restore`, 'POST');
  assert.equal(JSON.stringify((await response.json()).data), JSON.stringify(value));
  assert.equal(JSON.stringify((await cold.get('c', 'r')).data), JSON.stringify(value));
});

function foundationFor(client, context) {
  const store = createFoundationStore({ client, contextProvider: () => ({ hostChatId: context.chatId,
    chatId: context.chatMetadata.qianqianjie.chatId, characterLocator: 'char.png', personaLocator: 'me.png' }) });
  const runtime = createFoundationRuntime({ store, hostAdapter: createHostAdapter({ globalRef: { SillyTavern: { getContext: () => context } } }),
    contextProvider: () => context, logger: { warn() {} } });
  return { store, runtime };
}
const failedInitFixture = () => readFile(new URL('./fixtures/tt2-native-init-failure.json', import.meta.url), 'utf8').then(JSON.parse);
const nativeKey = text => `r-${createHash('sha256').update(text).digest('hex')}`;
async function seedLegacy(f, slot) {
  await f.store.setJson({ namespace: 'qqj-bainiao-v1', table: nativeKey(JSON.stringify([slot.namespace, slot.collection])),
    key: nativeKey(slot.recordId), value: slot });
}

async function validateLegacyGraph(client, slots) {
  const records = await Promise.all(slots.map(async slot => (await client.get(slot.collection, slot.recordId)).data));
  const checkpoint = records.find(record => record.recordType === 'checkpoint');
  return validateFoundationGraph({ root: null, checkpoint, run: records.find(record => record.recordType === 'run'),
    floors: records.filter(record => record.recordType === 'floor'), indexes: records.filter(record => record.recordType === 'index'),
    indexKeys: checkpoint.producedRefs.indexes });
}

test('TT first foundation initialization and cold graph read survive actual native key ordering', async t => {
  const f = await fixture(t);
  const { context } = await failedInitFixture();
  const { runtime } = foundationFor(f.client, context);
  const state = await runtime.start();
  assert.equal(state.status, 'ready', state.lastError);
  assert.equal(state.stableCount, 1);
  const { store } = foundationFor(createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: { ...f.globalRef } }) }), context);
  const read = await store.readReachable();
  assert.equal(read.status, 'ready');
  assert.equal(read.floors.length, 1);
  assert.equal(read.indexes.length, 1);
});

test('TT old loose foundation plus automatic writes: cold graph and every original file stay identical', async t => {
  const f = await fixture(t);
  const { context } = await failedInitFixture();
  const legacy = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef, writePages: false }) });
  const first = foundationFor(legacy, context);
  assert.equal((await first.runtime.start()).status, 'ready');
  const graph = await first.store.readReachable();
  const chatId = context.chatMetadata.qianqianjie.chatId;
  const collection = 'chat-' + chatId;
  const namespace = 'qqj-bainiao-v1', table = nativeKey(JSON.stringify(['qianqianjie', collection]));
  const before = new Map();
  for (const key of await f.store.listKeys({ namespace, table })) {
    const path = join(f.root, namespace, table, key + '.json');
    before.set(path, await readFile(path));
  }
  assert.ok(before.size >= 4);
  for (let i = 0; i < 40; i++) {
    const id = 'v3-time-batch-' + String(i).padStart(32, '0');
    await f.client.put(collection, id, { schemaVersion: 1, chatId, id, changes: [] }, 0);
  }
  assert.equal((await f.store.listKeys({ namespace, table })).filter(key => key.startsWith('w-')).length, 4);
  for (const [path, bytes] of before) assert.deepEqual(await readFile(path), bytes);
  const cold = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: {
    ...f.globalRef, __TAURITAVERN__: { api: { extension: { store: { ...f.store } } } },
  } }) });
  assert.deepEqual(await foundationFor(cold, context).store.readReachable(), graph);
});

test('TT retries the genuine tt.2 failed initialization without deleting records or changing old fingerprints', async t => {
  const f = await fixture(t);
  const { context, slots } = await failedInitFixture();
  for (const slot of slots) await seedLegacy(f, slot);
  const oldIndex = slots.find(slot => slot.current?.data?.recordType === 'index').current.data;
  const { runtime } = foundationFor(f.client, context);
  const state = await runtime.start();
  assert.equal(state.status, 'ready', state.lastError);
  assert.equal(state.stableCount, 1);
  const read = await foundationFor(f.client, context).store.readReachable();
  assert.equal(read.status, 'ready');
  const indexSlot = slots.find(slot => slot.current?.data?.recordType === 'index');
  const restoredOld = (await f.client.get(indexSlot.collection, indexSlot.recordId)).data;
  assert.equal(restoredOld.id, oldIndex.id);
  assert.equal(restoredOld.contentFingerprint, oldIndex.contentFingerprint);
  assert.deepEqual(restoredOld, oldIndex);
  await validateLegacyGraph(f.client, slots);
  const records = await f.client.list(slots[0].collection);
  for (const slot of slots) assert.ok(records.some(record => record.recordId === slot.recordId));
  assert.deepEqual(await (await f.request('trash/qianqianjie')).json(), []);
});

test('TT legacy index recovery cannot hide modified data or checksum mismatches', async t => {
  for (const tamper of ['reference', 'checksum']) {
    const f = await fixture(t);
    const { slots } = await failedInitFixture();
    const indexSlot = slots.find(slot => slot.current?.data?.recordType === 'index');
    if (tamper === 'reference') indexSlot.current.data.entries[0].refs[0].itemId = 'tampered';
    else indexSlot.current.data.contentFingerprint = `sha256:${'0'.repeat(64)}`;
    for (const slot of slots) await seedLegacy(f, slot);
    assert.deepEqual((await f.client.get(indexSlot.collection, indexSlot.recordId)).data, indexSlot.current.data);
    await assert.rejects(validateLegacyGraph(f.client, slots), error => ['V3_GRAPH_INDEX_ROUTE_INVALID', 'V3_GRAPH_INDEX_FINGERPRINT_INVALID'].includes(error.code));
  }
});

test('TT 到期回收分批最多读取32个原生slot并保留当前记录', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 40; index += 1) {
    const id = `record-${String(index).padStart(2, '0')}`;
    await f.client.put('large-chat', id, { index, state: index === 0 ? 'current' : 'old' }, 0);
    await f.client.remove('large-chat', id, 1);
    if (index === 0) await f.client.put('large-chat', id, { index, state: 'current' }, 0);
  }
  const namespace = 'qqj-bainiao-v1';
  const tables = await f.store.listTables({ namespace });
  for (const table of tables) {
    for (const key of await f.store.listKeys({ namespace, table })) {
      const found = await f.store.tryGetJson({ namespace, table, key });
      if (found.found !== true || found.value?.format !== 'qqj-tt-json-v2') continue;
      const slot = JSON.parse(found.value.serialized);
      if (slot.namespace !== 'qianqianjie' || !slot.trash.length) continue;
      for (const item of slot.trash) item.expiresAt = '2026-01-01T00:00:00.000Z';
      await f.store.setJson({ namespace, table, key, value: { ...found.value, serialized: JSON.stringify(slot) } });
    }
  }
  f.resetReads();
  const first = await f.client.collectExpiredTrash('qianqianjie', { limit: 32 });
  assert.equal(first.scanned, 32);
  assert.equal(first.deleted, 32);
  assert.equal(first.complete, false);
  assert.ok(f.reads() <= 32);
  const second = await f.client.collectExpiredTrash('qianqianjie', { limit: 32, cursor: first.nextCursor });
  assert.equal(second.scanned, 8);
  assert.equal(second.deleted, 8);
  assert.equal(second.complete, true);
  assert.equal((await f.client.get('large-chat', 'record-00')).data.state, 'current');
});

test('TT 回收legacy index前先恢复字段顺序，过期删除后冷读指纹仍有效', async t => {
  const f = await fixture(t);
  const { context, slots } = await failedInitFixture();
  for (const slot of slots) await seedLegacy(f, slot);
  const oldIndexSlot = slots.find(slot => slot.current?.data?.recordType === 'index');
  const { runtime } = foundationFor(f.client, context);
  assert.equal((await runtime.start()).status, 'ready');
  let indexSlot = null;
  for (const table of await f.store.listTables({ namespace: 'qqj-bainiao-v1' })) {
    for (const key of await f.store.listKeys({ namespace: 'qqj-bainiao-v1', table })) {
      const found = await f.store.tryGetJson({ namespace: 'qqj-bainiao-v1', table, key });
      if (found.found !== true) continue;
      const candidate = found.value?.format === 'qqj-tt-json-v2' ? JSON.parse(found.value.serialized) : found.value;
      if (candidate.namespace === 'qianqianjie' && candidate.recordId === oldIndexSlot.recordId) {
        indexSlot = { table, key, value: candidate };
      }
    }
  }
  assert.ok(indexSlot);
  const expectedFingerprint = indexSlot.value.current.data.contentFingerprint;
  indexSlot.value.trash.push({ trashId: `${indexSlot.value.current.generationId}-99`, namespace: 'qianqianjie',
    collection: indexSlot.value.collection, recordId: indexSlot.value.recordId, expiresAt: '2026-01-01T00:00:00.000Z',
    envelope: { ...indexSlot.value.current, revision: 99 } });
  await f.store.setJson({ namespace: 'qqj-bainiao-v1', table: indexSlot.table, key: indexSlot.key, value: indexSlot.value });
  const result = await f.client.collectExpiredTrash('qianqianjie', { limit: 32 });
  assert.equal(result.deleted, 1);
  const stored = await f.store.tryGetJson({ namespace: 'qqj-bainiao-v1', table: indexSlot.table, key: indexSlot.key });
  assert.equal(stored.value.format, 'qqj-tt-json-v2');
  const current = JSON.parse(stored.value.serialized).current;
  assert.equal(current.data.contentFingerprint, expectedFingerprint);
  const coldClient = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: { ...f.globalRef } }) });
  const restoredOld = (await coldClient.get(oldIndexSlot.collection, oldIndexSlot.recordId)).data;
  assert.equal(restoredOld.id, oldIndexSlot.current.data.id);
  assert.equal(restoredOld.contentFingerprint, expectedFingerprint);
  await validateLegacyGraph(coldClient, slots);
  const reachable = await foundationFor(coldClient, context).store.readReachable();
  assert.equal(reachable.status, 'ready');
});

test('TT 单个slot读取失败保留前项清理计数并继续返回部分结果', async t => {
  const f = await fixture(t);
  for (const id of ['a', 'b']) {
    await f.client.put('chat', id, { id }, 0);
    await f.client.remove('chat', id, 1);
  }
  const namespace = 'qqj-bainiao-v1';
  for (const table of await f.store.listTables({ namespace })) {
    for (const key of await f.store.listKeys({ namespace, table })) {
      const found = await f.store.tryGetJson({ namespace, table, key });
      if (found.found !== true || found.value?.format !== 'qqj-tt-json-v2') continue;
      const slot = JSON.parse(found.value.serialized);
      if (slot.namespace !== 'qianqianjie' || !slot.trash.length) continue;
      for (const item of slot.trash) item.expiresAt = '2026-01-01T00:00:00.000Z';
      await f.store.setJson({ namespace, table, key, value: { ...found.value, serialized: JSON.stringify(slot) } });
    }
  }
  f.resetReads();
  f.failReadAt(2);
  const result = await f.client.collectExpiredTrash('qianqianjie', { limit: 32 });
  assert.equal(result.scanned, 2);
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.complete, true);
});

test('TT 保留未到期和畸形期限slot，单个写失败不丢弃部分结果或异namespace记录', async t => {
  const f = await fixture(t);
  for (const id of ['expired-a', 'expired-b', 'future', 'invalid']) {
    await f.client.put('chat', id, { id }, 0);
    await f.client.remove('chat', id, 1);
  }
  const namespace = 'qqj-bainiao-v1';
  const expiryByRecord = new Map([['expired-a', '2026-01-01T00:00:00.000Z'], ['expired-b', '2026-01-01T00:00:00.000Z'],
    ['future', '2099-01-01T00:00:00.000Z'], ['invalid', 'not-a-date']]);
  for (const table of await f.store.listTables({ namespace })) {
    for (const key of await f.store.listKeys({ namespace, table })) {
      const found = await f.store.tryGetJson({ namespace, table, key });
      if (found.found !== true || found.value?.format !== 'qqj-tt-json-v2') continue;
      const slot = JSON.parse(found.value.serialized);
      const expiry = expiryByRecord.get(slot.recordId);
      if (slot.namespace !== 'qianqianjie' || !expiry) continue;
      for (const item of slot.trash) item.expiresAt = expiry;
      await f.store.setJson({ namespace, table, key, value: { ...found.value, serialized: JSON.stringify(slot) } });
    }
  }
  const foreignSlot = { format: 'qqj-tt-record-v1', namespace: 'other', collection: 'c', recordId: 'foreign', current: null, trash: [] };
  await seedLegacy(f, foreignSlot);
  f.resetWriteAttempts();
  f.failWriteAt(1);
  const result = await f.client.collectExpiredTrash('qianqianjie', { limit: 32 });
  assert.equal(result.scanned, 5);
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 2);
  assert.equal(result.complete, true);
  const retained = await (await f.request('trash/qianqianjie')).json();
  assert.equal(retained.length, 3);
  assert.ok(retained.some(item => item.expiresAt === '2099-01-01T00:00:00.000Z'));
  assert.ok(retained.some(item => item.expiresAt === 'not-a-date'));
  assert.ok(retained.some(item => item.expiresAt === '2026-01-01T00:00:00.000Z'));
  const foreignTable = nativeKey(JSON.stringify(['other', 'c']));
  const foreignKey = nativeKey('foreign');
  assert.equal((await f.store.tryGetJson({ namespace, table: foreignTable, key: foreignKey })).found, true);
});

test('storage activity maintenance reaches the real TT client and removes expired trash', async t => {
  const f = await fixture(t);
  await f.client.put('maintenance-chat', 'expired-record', { value: 'old' }, 0);
  await f.client.remove('maintenance-chat', 'expired-record', 1);
  for (const table of await f.store.listTables({ namespace: 'qqj-bainiao-v1' })) {
    for (const key of await f.store.listKeys({ namespace: 'qqj-bainiao-v1', table })) {
      const found = await f.store.tryGetJson({ namespace: 'qqj-bainiao-v1', table, key });
      if (!found.found || found.value?.format !== 'qqj-tt-json-v2') continue;
      const slot = JSON.parse(found.value.serialized);
      if (slot.recordId !== 'expired-record') continue;
      slot.trash[0].expiresAt = '2026-01-01T00:00:00.000Z';
      await f.store.setJson({ namespace: 'qqj-bainiao-v1', table, key, value: { ...found.value, serialized: JSON.stringify(slot) } });
    }
  }
  const identity = { chatId: 'maintenance-chat', hostChatId: 'host-chat', characterLocator: 'char.png', personaLocator: 'me.png' };
  const settingsValue = { storageAutoCleanupEnabled: false, storageAutoCleanupProgress: {}, storageTrashGcLastCompletedAt: '' };
  const settings = { get: () => settingsValue, update: patch => Object.assign(settingsValue, patch) };
  const manager = createStorageManagement({
    client: f.client,
    store: { async readReachable() { throw new Error('unexpected ordinary cleanup scan'); } },
    session: { identity: () => identity, getState: () => ({ status: 'ready', identity }), suspend() {}, resume() {}, async prepare() {} },
    hostAdapter: { snapshot: () => ({ chatId: identity.hostChatId, context: { chatMetadata: { qianqianjie: { chatId: identity.chatId } } } }) },
    settings,
    memoryRuntime: { getState: () => ({ chatId: identity.chatId, stableCount: 0 }), getActivityState: () => ({ chatId: identity.chatId, stableCount: 0 }), subscribe: () => () => {} },
    foundationRuntime: { getReachable: () => null },
    isBusy: () => false,
    logger: { warn() {} },
  });
  for (let attempt = 0; attempt < 30 && manager.getState().trashGc.status !== 'completed'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(manager.getState().trashGc.status, 'completed');
  assert.equal(manager.getState().trashGc.deleted, 1);
  assert.ok(settingsValue.storageTrashGcLastCompletedAt);
  assert.deepEqual(await (await f.request('trash/qianqianjie')).json(), []);
  manager.dispose();
});

test('TT malformed serialized slots fail closed instead of becoming empty data', async t => {
  const f = await fixture(t);
  const namespace = 'qqj-bainiao-v1', table = nativeKey(JSON.stringify(['qianqianjie', 'c'])), key = nativeKey('r');
  await f.store.setJson({ namespace, table, key, value: { format: 'qqj-tt-json-v2', serialized: '{bad' } });
  await assert.rejects(f.client.get('c', 'r'), e => e.status === 500);
  await assert.rejects(f.client.put('c', 'r', 'replacement', 0), e => e.status === 500);
});

test('TT two clients racing on the same revision produce one success and one 409', async t => {
  const f = await fixture(t);
  const second = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }) });
  const results = await Promise.allSettled([f.client.put('c', 'r', { n: 1 }, 0), second.put('c', 'r', { n: 2 }, 0)]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.find(x => x.status === 'rejected').reason.status, 409);
  assert.equal((await f.client.get('c', 'r')).revision, 1);
  assert.equal(f.writes(), 1);
});

test('TT update preserves creation/generation and stale delete cannot erase data', async t => {
  const f = await fixture(t);
  const one = await f.client.put('c', 'r', { a: 1 }, 0);
  const two = await f.client.put('c', 'r', { a: 2 }, 1);
  assert.equal(two.createdAt, one.createdAt);
  assert.equal(two.generationId, one.generationId);
  assert.equal(two.revision, 2);
  await assert.rejects(f.client.remove('c', 'r', 1), e => e.status === 409);
  assert.deepEqual(await f.client.get('c', 'r'), two);
});

test('TT delete is one atomic write and trash restore preserves the original envelope', async t => {
  const f = await fixture(t);
  const one = await f.client.put('c', 'r', { a: 1 }, 0);
  const write = f.store.setJson;
  const namespaces = [];
  f.store.setJson = opts => { namespaces.push(opts.namespace); return write(opts); };
  const deleted = await f.client.remove('c', 'r', 1);
  assert.deepEqual(namespaces, ['qqj-bainiao-trash-expiry-v1', 'qqj-bainiao-v1']);
  await assert.rejects(f.client.get('c', 'r'), e => e.status === 404);
  assert.deepEqual(await f.client.list('c'), []);
  const trash = await (await f.request('trash/qianqianjie')).json();
  assert.equal(trash[0].trashId, deleted.trashId);
  assert.equal(Object.hasOwn(trash[0], 'envelope'), false);
  const restored = await f.request(`trash/qianqianjie/${deleted.trashId}/restore`, 'POST');
  assert.deepEqual(await restored.json(), one);
  assert.deepEqual(await (await f.request('trash/qianqianjie')).json(), []);
});

test('TT 回收站索引可断点建档，日常从到期候选读取真实记录', async t => {
  const f = await fixture(t);
  let now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const namespace = 'qianqianjie';
  const sourceNamespace = 'qqj-bainiao-v1';
  const indexNamespace = 'qqj-bainiao-trash-expiry-v1';
  await f.client.put('c', 'still-live', 'current', 0);
  await f.client.put('c', 'historical-trash', 'legacy', 0);
  await f.client.remove('c', 'historical-trash', 1);
  await f.client.put('c', 'restorable', 'restored', 0);
  const restored = await f.client.remove('c', 'restorable', 1);
  const [indexTable] = await f.store.listTables({ namespace: indexNamespace });
  for (const key of await f.store.listKeys({ namespace: indexNamespace, table: indexTable })) {
    await f.store.deleteJson({ namespace: indexNamespace, table: indexTable, key });
  }

  let backend = f.fetchImpl;
  const sweep = async (scanId, cursor = null, limit = 32, expiryIndex = true) => {
    const response = await backend(`${API_BASE}/v1/trash/${namespace}/collect-expired`, {
      method: 'POST', body: JSON.stringify({ scanId, cursor, limit, expiryIndex }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await sweep('build', null, 1);
  assert.equal(first.nextCursor.buildingExpiryIndex, true);
  assert.equal(first.scanned, 1);
  assert.equal((await f.store.tryGetJson({ namespace: indexNamespace, table: indexTable, key: 'complete' })).found, false);
  backend = createTauriBackendFetch({ globalRef: f.globalRef });
  const second = await sweep('build', first.nextCursor);
  assert.deepEqual([second.scanned, second.deleted, second.failed, second.complete], [2, 0, 0, true]);
  assert.equal((await f.store.tryGetJson({ namespace: indexNamespace, table: indexTable, key: 'complete' })).found, true);

  const reply = await f.request(`trash/${namespace}/${restored.trashId}/restore`, 'POST');
  assert.equal(reply.status, 200);
  await f.client.put('c', 'new-trash', 'newly deleted', 0);
  await f.client.remove('c', 'new-trash', 1);
  let realReads = 0;
  let indexListings = 0;
  const read = f.store.tryGetJson, list = f.store.listKeys;
  f.store.tryGetJson = opts => { if (opts.namespace === sourceNamespace) realReads++; return read(opts); };
  f.store.listKeys = opts => { if (opts.namespace === indexNamespace) indexListings++; return list(opts); };
  assert.deepEqual(await sweep('nothing-due'), { scanned: 0, deleted: 0, failed: 0, nextCursor: null, complete: true });
  assert.equal(realReads, 0);
  indexListings = 0;
  now += 31 * 86400000;
  let cursor = null, scanned = 0, deleted = 0;
  do {
    const page = await sweep('due', cursor, 1);
    scanned += page.scanned;
    deleted += page.deleted;
    assert.equal(page.failed, 0);
    cursor = page.nextCursor;
    if (cursor) assert.ok(cursor.table < 'r-', '旧版本读取到索引游标时仍从第一张记录表扫描');
  } while (cursor);
  assert.deepEqual([scanned, deleted, realReads, indexListings], [3, 2, 3, 1]);
  assert.equal((await f.client.get('c', 'still-live')).data, 'current');
  assert.equal((await f.client.get('c', 'restorable')).data, 'restored');

  await f.client.put('c', 'missing-from-index', 'after a legacy restore', 0);
  await f.client.remove('c', 'missing-from-index', 1);
  const [missing] = (await f.store.listKeys({ namespace: indexNamespace, table: indexTable })).filter(key => key !== 'complete');
  await f.store.deleteJson({ namespace: indexNamespace, table: indexTable, key: missing });
  now += 31 * 86400000;
  assert.equal((await sweep('before-repair')).scanned, 0);
  const rebuilt = await sweep('repair', null, 32, 'rebuild');
  assert.deepEqual([rebuilt.scanned, rebuilt.deleted, rebuilt.failed], [3, 1, 0]);
});

test('TT 建到期索引跨批出错时不会把部分索引标为完成', async t => {
  const f = await fixture(t);
  await f.client.put('c', 'r1', 1, 0);
  await f.client.put('c', 'r2', 2, 0);
  await f.client.remove('c', 'r2', 1);
  f.resetReads();
  f.failReadAt(1);
  const pass = async cursor => {
    const response = await f.request('trash/qianqianjie/collect-expired', 'POST',
      { limit: 1, cursor, scanId: 'partial-build', expiryIndex: true });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await pass(null);
  assert.equal(first.failed, 1);
  assert.equal(first.nextCursor.indexFailed, true);
  const next = await pass(first.nextCursor);
  assert.equal(next.complete, true);
  const namespace = 'qqj-bainiao-trash-expiry-v1';
  const [table] = await f.store.listTables({ namespace });
  assert.equal((await f.store.tryGetJson({ namespace, table, key: 'complete' })).found, false);
});

test('TT 到期索引写入失败会保留原记录，原记录提交失败留下的候选也不会删除原记录', async t => {
  const f = await fixture(t);
  await f.client.put('c', 'keep', 'current', 0);
  const sweep = async scanId => {
    const response = await f.request('trash/qianqianjie/collect-expired', 'POST',
      { limit: 32, scanId, expiryIndex: true });
    assert.equal(response.status, 200);
    return response.json();
  };
  await sweep('start');
  const now = Date.now();
  let expiryClock = now;
  t.mock.method(Date, 'now', () => expiryClock);
  for (const write of [1, 2]) {
    f.resetWriteAttempts();
    f.failWriteAt(write);
    await assert.rejects(f.client.remove('c', 'keep', 1));
    assert.equal((await f.client.get('c', 'keep')).data, 'current');
  }
  f.failWriteAt(null);
  expiryClock += 31 * 86400000;
  assert.deepEqual(await sweep('stale'), { scanned: 1, deleted: 0, failed: 0, nextCursor: null, complete: true });
  assert.equal((await f.client.get('c', 'keep')).data, 'current');
});

test('TT delete/recreate preserves old generations; restore conflicts with new record', async t => {
  const f = await fixture(t);
  const one = await f.client.put('c', 'r', 'old', 0);
  const deleted = await f.client.remove('c', 'r', 1);
  const two = await f.client.put('c', 'r', 'new', 0);
  assert.notEqual(two.generationId, one.generationId);
  assert.equal((await f.request(`trash/qianqianjie/${deleted.trashId}/restore`, 'POST')).status, 409);
  await f.client.remove('c', 'r', 1);
  assert.equal((await (await f.request('trash/qianqianjie')).json()).length, 2);
});

test('TT tt.2 reads and updates the tt.1 on-disk format without moving old memory', async t => {
  const f = await fixture(t);
  const hash = text => `r-${createHash('sha256').update(text).digest('hex')}`;
  const saved = { schemaVersion: 1, revision: 7, generationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    createdAt: '2026-09-16T00:00:00.000Z', updatedAt: '2026-09-16T01:00:00.000Z', data: { text: '旧版记忆', manual: '手动修订' } };
  const table = hash(JSON.stringify(['qianqianjie', 'old-chat']));
  const key = hash('v3-floor-memory-old');
  await f.store.setJson({ namespace: 'qqj-bainiao-v1', table, key, value: {
    format: 'qqj-tt-record-v1', namespace: 'qianqianjie', collection: 'old-chat', recordId: 'v3-floor-memory-old', current: saved, trash: [],
  } });
  assert.deepEqual(await f.client.get('old-chat', 'v3-floor-memory-old'), saved);
  assert.deepEqual(await f.client.list('old-chat'), [{ recordId: 'v3-floor-memory-old', ...saved }]);
  const updated = await f.client.put('old-chat', 'v3-floor-memory-old', { ...saved.data, added: '新版补充' }, 7);
  assert.equal(updated.revision, 8);
  assert.equal(updated.generationId, saved.generationId);
  assert.equal(updated.data.manual, '手动修订');
  assert.deepEqual(await f.store.listKeys({ namespace: 'qqj-bainiao-v1', table }), [key]);
});

test('TT permanent deletion releases the current file without creating trash and permits recreation', async t => {
  const f = await fixture(t);
  assert.equal((await f.client.health()).capabilities.permanentDelete, true);
  const old = await f.client.put('c', 'r', { text: 'obsolete' }, 0);
  assert.deepEqual(await f.client.removePermanent('c', 'r', 1), { permanentlyDeleted: true, deletedRevision: 1 });
  await assert.rejects(f.client.get('c', 'r'), e => e.status === 404);
  assert.deepEqual(await f.client.list('c'), []);
  assert.deepEqual(await (await f.request('trash/qianqianjie')).json(), []);
  const namespace = 'qqj-bainiao-v1';
  const [table] = await f.store.listTables({ namespace });
  assert.deepEqual(await f.store.listKeys({ namespace, table }), []);
  const created = await f.client.put('c', 'r', { text: 'new' }, 0);
  assert.notEqual(created.generationId, old.generationId);
  assert.equal(created.revision, 1);
});

test('TT permanent deletion preserves earlier trash generations across restart', async t => {
  const f = await fixture(t);
  const old = await f.client.put('c', 'r', { text: 'old generation' }, 0);
  const deleted = await f.client.remove('c', 'r', 1);
  await f.client.put('c', 'r', { text: 'permanently removed generation' }, 0);
  await f.client.removePermanent('c', 'r', 1);
  const fetchAfterRestart = createTauriBackendFetch({ globalRef: { ...f.globalRef } });
  const restored = await fetchAfterRestart(`${API_BASE}/v1/trash/qianqianjie/${deleted.trashId}/restore`, { method: 'POST' });
  assert.deepEqual(await restored.json(), old);
  assert.deepEqual(await f.client.get('c', 'r'), old);
});

test('TT permanent deletion refuses stale/missing/invalid requests and leaves data on native IO failure', async t => {
  const f = await fixture(t);
  const saved = await f.client.put('c', 'r', 'keep', 0);
  await assert.rejects(f.client.removePermanent('c', 'r', 0), e => e.status === 409);
  await assert.rejects(f.client.removePermanent('c', 'missing', 0), e => e.status === 404);
  await assert.rejects(f.client.removePermanent('c', 'r', -1), e => e.status === 400);
  assert.equal((await f.request('records/qianqianjie/c/r/permanent')).status, 405);
  assert.equal((await f.request('records/qianqianjie/c/r/other', 'DELETE', { expectedRevision: 1 })).status, 404);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.client.removePermanent('c', 'r', 1, { signal: controller.signal }), e => e.name === 'AbortError');
  f.failWrite(true);
  await assert.rejects(f.client.removePermanent('c', 'r', 1), /write failure/);
  assert.deepEqual(await f.client.get('c', 'r'), saved);
  f.failWrite(false);
  await f.client.remove('c', 'r', 1);
  const next = await f.client.put('c', 'r', 'keep with trash', 0);
  f.failWrite(true);
  await assert.rejects(f.client.removePermanent('c', 'r', 1), /write failure/);
  assert.deepEqual(await f.client.get('c', 'r'), next);
  assert.equal((await (await f.request('trash/qianqianjie')).json()).length, 1);
});

test('TT concurrent permanent cleanup cannot delete a newer revision', async t => {
  const f = await fixture(t);
  await f.client.put('c', 'r', 'old', 0);
  const second = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }) });
  const [updated, removed] = await Promise.allSettled([
    f.client.put('c', 'r', 'new', 1), second.removePermanent('c', 'r', 1),
  ]);
  assert.equal(updated.status, 'fulfilled');
  assert.equal(removed.status, 'rejected');
  assert.equal(removed.reason.status, 409);
  assert.equal((await f.client.get('c', 'r')).data, 'new');
});

test('TT failed write/delete keeps prior data and produces no phantom trash', async t => {
  const f = await fixture(t);
  const old = await f.client.put('c', 'r', { text: 'keep' }, 0);
  f.failWrite(true);
  await assert.rejects(f.client.put('c', 'r', 'lose', 1), /write failure/);
  await assert.rejects(f.client.remove('c', 'r', 1), /write failure/);
  assert.deepEqual(await f.client.get('c', 'r'), old);
  assert.deepEqual(await (await f.request('trash/qianqianjie')).json(), []);
  f.failWrite(false);
  assert.equal((await f.client.put('c', 'r', 'recovered', 1)).revision, 2);
});

test('TT read failures and corrupt stored slots are never treated as missing data', async t => {
  const f = await fixture(t);
  await f.client.put('c', 'r', null, 0);
  f.failRead(true);
  await assert.rejects(f.client.put('c', 'r', {}, 0), /read failure/);
  f.failRead(false);
  const namespace = 'qqj-bainiao-v1';
  const [table] = await f.store.listTables({ namespace });
  const [key] = await f.store.listKeys({ namespace, table });
  await f.store.setJson({ namespace, table, key, value: null });
  await assert.rejects(f.client.put('c', 'r', {}, 0), e => e.status === 500);
});

test('TT rejects invalid revisions, paths and unsupported endpoints without writes', async t => {
  const f = await fixture(t);
  await assert.rejects(f.client.put('c', 'r', {}, -1), e => e.status === 400);
  await assert.rejects(f.client.put('c', '../r', {}, 0), e => e.status === 400);
  await assert.rejects(f.client.put('c', 'r', undefined, 0), e => e.status === 400);
  assert.equal((await f.fetchImpl('/api/other')).status, 400);
  assert.equal((await f.request('records/system-trash/c/r')).status, 400);
  assert.equal(f.writes(), 0);
});

test('TT aborted queued writes do not commit; the next operation remains usable', async t => {
  const f = await fixture(t);
  let release;
  f.globalRef.__TAURITAVERN__.ready = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const pending = f.client.put('c', 'r', {}, 0, { signal: controller.signal });
  controller.abort(); release();
  await assert.rejects(pending, e => e.name === 'AbortError');
  assert.equal(f.writes(), 0);
  assert.equal((await f.client.put('c', 'r', {}, 0)).revision, 1);
});

test('TT ABI readiness is awaited and missing storage APIs fail explicitly', async t => {
  const f = await fixture(t);
  const globalRef = { __TAURITAVERN__: {} };
  globalRef.__TAURITAVERN__.ready = Promise.resolve().then(() => {
    globalRef.__TAURITAVERN__.api = { extension: { store: f.store } };
  });
  const client = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef }) });
  assert.equal((await client.health()).ok, true);
  delete globalRef.__TAURITAVERN__.api;
  await assert.rejects(client.health(), /TT 本地存储接口不可用/);
  assert.equal(isTauriTavern(globalRef), true);
  assert.equal(isTauriTavern({}), false);
});

test('TT readiness timeout settles without a late queued write', async t => {
  const f = await fixture(t);
  let release;
  f.globalRef.__TAURITAVERN__.ready = new Promise(resolve => { release = resolve; });
  const client = createBackendClient({ fetchImpl: f.fetchImpl, timeoutMs: 5 });
  await assert.rejects(client.put('c', 'r', {}, 0), e => e.code === 'BACKEND_TIMEOUT');
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.writes(), 0);
});

test('TT large collection scan stops issuing native reads after cancellation', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 128; i += 1) await f.client.put('large-chat', `floor-${i}`, { i }, 0);
  const originalRead = f.store.tryGetJson;
  let reads = 0;
  f.store.tryGetJson = async options => {
    reads += 1;
    await new Promise(resolve => setTimeout(resolve, 1));
    return originalRead(options);
  };
  const controller = new AbortController();
  const pending = f.client.list('large-chat', { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 8));
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  const readsAtCancellation = reads;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(readsAtCancellation < 128);
  assert.equal(reads, readsAtCancellation, '取消后不得继续逐条读取剩余记录');
  assert.equal(f.writes(), 128);
});

test('TT默认本地读写不依赖HTTP headers，注入与自定义HTTP仍读取provider', async t => {
  const f = await fixture(t), previous = globalThis.__TAURITAVERN__;
  globalThis.__TAURITAVERN__ = f.globalRef.__TAURITAVERN__;
  t.after(() => { if (previous === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = previous; });
  const failure = new Error('HTTP headers unavailable');
  const headers = () => { throw failure; };
  const local = createBackendClient({ headers });
  await local.put('header-free', 'record', { own: true }, 0);
  assert.deepEqual((await local.get('header-free', 'record')).data, { own: true });
  for (const options of [{ fetchImpl: async () => { assert.fail('provider应先被调用'); } }, { baseUrl: '/custom-http' }]) {
    await assert.rejects(createBackendClient({ ...options, headers }).get('c', 'r'), error => error === failure);
  }
});

test('TT default routing selects local storage while explicit fetch injection is preserved', async t => {
  const f = await fixture(t);
  const previous = globalThis.__TAURITAVERN__;
  globalThis.__TAURITAVERN__ = f.globalRef.__TAURITAVERN__;
  t.after(() => { if (previous === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = previous; });
  assert.equal((await createBackendClient().health()).storage.scope, 'tauritavern-data-root');
  let count = 0;
  const client = createBackendClient({ fetchImpl: async () => { count++; return { ok: false, status: 418 }; } });
  await assert.rejects(client.get('c', 'r'), e => e.status === 418);
  assert.equal(count, 1);
});

test('TT 默认客户端的大 PUT 继续走 JSON 原生存储，完全不触发 gzip 准备', async t => {
  const f = await fixture(t);
  const previousTt = globalThis.__TAURITAVERN__;
  const previousReady = globalThis.__TAURITAVERN_MAIN_READY__;
  const previousCompression = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream');
  let compressionAttempts = 0;
  globalThis.__TAURITAVERN__ = f.globalRef.__TAURITAVERN__;
  globalThis.__TAURITAVERN_MAIN_READY__ = undefined;
  Object.defineProperty(globalThis, 'CompressionStream', { configurable: true, writable: true, value: class { constructor() { compressionAttempts += 1; throw new Error('TT should not gzip'); } } });
  t.after(() => {
    if (previousTt === undefined) delete globalThis.__TAURITAVERN__;
    else globalThis.__TAURITAVERN__ = previousTt;
    if (previousReady === undefined) delete globalThis.__TAURITAVERN_MAIN_READY__;
    else globalThis.__TAURITAVERN_MAIN_READY__ = previousReady;
    if (previousCompression) Object.defineProperty(globalThis, 'CompressionStream', previousCompression);
    else delete globalThis.CompressionStream;
  });
  const client = createBackendClient();
  const data = { text: 'TT 原生 JSON 传输合同🙂'.repeat(4000), diagnostics: { kept: true } };
  const saved = await client.put('large-chat', 'v3-root', data, 0);
  assert.deepEqual(saved.data, data);
  assert.equal(compressionAttempts, 0);
  assert.equal(client.getDiagnosticSnapshot().latestWrite.contentEncoding, 'identity');
});

test('TT custom baseUrl and ordinary SillyTavern stay on HTTP', async t => {
  const f = await fixture(t);
  const previousTt = globalThis.__TAURITAVERN__;
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.__TAURITAVERN__ = f.globalRef.__TAURITAVERN__;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, json: async () => ({ ok: true, http: true, api: { current: 1, supported: [1] }, capabilities: { records: true, optimisticRevision: true } }) };
  };
  t.after(() => {
    if (previousTt === undefined) delete globalThis.__TAURITAVERN__;
    else globalThis.__TAURITAVERN__ = previousTt;
    globalThis.fetch = previousFetch;
  });

  assert.equal((await createBackendClient({ baseUrl: '/custom-backend' }).health()).http, true);
  assert.equal(calls[0].url, '/custom-backend/v1/health');
  delete globalThis.__TAURITAVERN__;
  assert.equal((await createBackendClient().health()).http, true);
  assert.equal(calls[1].url, '/api/plugins/st-bainiaodata/v1/health');
});

test('TT reuses native listings across GC pages without changing sweep results', async t => {
  const f = await fixture(t);
  const previous = globalThis.__TAURITAVERN__;
  globalThis.__TAURITAVERN__ = f.globalRef.__TAURITAVERN__;
  t.after(() => { if (previous === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = previous; });
  const client = createBackendClient();
  const collections = ['gc-a', 'gc-b'].sort((a, b) =>
    nativeKey(JSON.stringify(['qianqianjie', a])) < nativeKey(JSON.stringify(['qianqianjie', b])) ? -1 : 1);
  for (const [index, collection] of collections.entries()) {
    const ids = index === 0 ? ['first', 'second'] : ['first', 'second', 'third', 'fourth'];
    for (const id of ids) await client.put(collection, id, { id }, 0);
  }
  const originalTables = f.store.listTables, originalKeys = f.store.listKeys;
  let tableCalls = 0, keyCalls = 0;
  f.store.listTables = options => { tableCalls++; return originalTables(options); };
  f.store.listKeys = options => { if (options.namespace === 'qqj-bainiao-v1') keyCalls++; return originalKeys(options); };
  const sweep = async scanId => {
    let cursor = null;
    const pages = [];
    do {
      const page = await client.collectExpiredTrash('qianqianjie', { limit: 2, cursor, scanId });
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor);
    return pages;
  };
  const baseline = await sweep();
  assert.equal(tableCalls, 3);
  assert.equal(keyCalls, 5);
  tableCalls = 0;
  keyCalls = 0;
  f.resetReads();
  assert.equal(baseline[0].nextCursor.table, nativeKey(JSON.stringify(['qianqianjie', collections[0]])));
  assert.equal(baseline[1].nextCursor.table, nativeKey(JSON.stringify(['qianqianjie', collections[1]])));
  const indexedBuild = await sweep('gc-test');
  assert.deepEqual(indexedBuild.map(page => ({
    ...page, nextCursor: page.nextCursor && { table: page.nextCursor.table, key: page.nextCursor.key },
  })), baseline);
  assert.equal(tableCalls, 1);
  assert.equal(keyCalls, 2);
  assert.equal(f.reads(), 6);
});

test('TT GC abort drains its native read before a concurrent writer and resumes from the confirmed cursor', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const collection = 'gc-concurrent', namespace = 'qianqianjie';
  const ids = ['alpha', 'bravo', 'charlie'].sort((a, b) => nativeKey(a) < nativeKey(b) ? -1 : 1);
  const [, recordId] = ids;
  for (const id of ids) await f.client.put(collection, id, { id }, 0);
  await f.client.remove(collection, recordId, 1);
  await f.client.put(collection, recordId, { revision: 2 }, 0);
  await f.client.remove(collection, recordId, 1);
  await f.client.put(collection, recordId, { revision: 3 }, 0);
  const table = nativeKey(JSON.stringify([namespace, collection])), key = nativeKey(recordId);
  const location = { namespace: 'qqj-bainiao-v1', table, key };
  const slot = JSON.parse((await f.store.tryGetJson(location)).value.serialized);
  slot.trash[0].expiresAt = '2026-01-01T00:00:00.000Z';
  await f.store.setJson({ ...location, value: slot });
  const sweep = async (cursor, signal) => {
    const response = await f.fetchImpl(API_BASE + '/v1/trash/' + namespace + '/collect-expired', {
      method: 'POST', body: JSON.stringify({ limit: 1, cursor, scanId: 'concurrent-gc' }), signal,
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  let listings = 0;
  const listTables = f.store.listTables;
  f.store.listTables = options => { listings++; return listTables(options); };
  const first = await sweep(null);
  assert.equal(first.nextCursor.key, nativeKey(ids[0]));

  let announce, release;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(release);
  const get = f.store.tryGetJson;
  let pause = true;
  f.store.tryGetJson = async options => {
    if (pause && options.key === key) {
      pause = false;
      announce();
      await blocked;
    }
    return get(options);
  };
  const controller = new AbortController();
  const stopped = sweep(first.nextCursor, controller.signal);
  await entered;
  const writer = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }) });
  const previousWrites = f.writes();
  const write = writer.put(collection, recordId, { afterGcAbort: true }, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.writes(), previousWrites, 'native GC read still owns the namespace lock');
  controller.abort();
  await assert.rejects(stopped, { name: 'AbortError' });
  const requeuedPage = sweep(first.nextCursor);
  release();

  const saved = await write;
  const resumed = await requeuedPage;
  assert.equal(resumed.nextCursor.key, key);
  assert.deepEqual([resumed.scanned, resumed.deleted, resumed.failed], [1, 1, 0]);
  assert.equal(listings, 2, 'an aborted cache entry triggers fresh enumeration');
  assert.deepEqual(await f.client.get(collection, recordId), saved);
  const retained = await (await f.request('trash/qianqianjie')).json();
  assert.deepEqual(retained.map(item => item.trashId), [slot.trash[1].trashId]);
});

test('TT GC re-enumerates after foreground key changes and when a client reopens mid-sweep', async t => {
  const f = await fixture(t);
  const collection = 'gc-reopen', namespace = 'qianqianjie';
  const ids = ['one', 'two', 'three', 'four'].sort((a, b) => nativeKey(a) < nativeKey(b) ? -1 : 1);
  for (const index of [0, 2, 3]) await f.client.put(collection, ids[index], index, 0);
  let listings = 0;
  const listTables = f.store.listTables;
  f.store.listTables = options => { listings++; return listTables(options); };
  const sweep = async (fetchImpl, cursor) => {
    const response = await fetchImpl(API_BASE + '/v1/trash/' + namespace + '/collect-expired', {
      method: 'POST', body: JSON.stringify({ limit: 1, cursor, scanId: 'reopen-gc' }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await sweep(f.fetchImpl, null);
  assert.equal(first.nextCursor.key, nativeKey(ids[0]));
  const reopened = createTauriBackendFetch({ globalRef: f.globalRef });
  const writer = createBackendClient({ fetchImpl: reopened });
  await writer.put(collection, ids[1], 1, 0);
  await writer.removePermanent(collection, ids[2], 1);
  const second = await sweep(f.fetchImpl, first.nextCursor);
  assert.equal(second.nextCursor.key, nativeKey(ids[1]));
  assert.equal(listings, 2);
  const third = await sweep(reopened, second.nextCursor);
  assert.deepEqual(third, { scanned: 1, deleted: 0, failed: 0, nextCursor: null, complete: true });
  assert.equal(listings, 3);
});

test('HTTP GC requests retain their original body when given a local scan ID', async () => {
  const expected = { limit: 8, cursor: { table: 'table', key: 'key' } };
  const client = createBackendClient({
    fetchImpl: async (url, options) => {
      assert.equal(url, API_BASE + '/v1/trash/qianqianjie/collect-expired');
      assert.deepEqual(JSON.parse(options.body), expected);
      return { ok: true, status: 200, json: async () => ({ complete: true }) };
    },
  });
  assert.deepEqual(await client.collectExpiredTrash('qianqianjie', { ...expected, scanId: 'local-only' }), { complete: true });
});

test('TT GC releases the namespace lock between full-scan slots so a queued writer runs before slot 2', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const collection = 'gc-slot-relock', namespace = 'qianqianjie';
  const ids = ['alpha', 'bravo', 'charlie', 'delta'].sort((a, b) => nativeKey(a) < nativeKey(b) ? -1 : 1);
  for (const id of ids) await f.client.put(collection, id, { id }, 0);
  for (const id of ids) await f.client.remove(collection, id, 1);
  const table = nativeKey(JSON.stringify([namespace, collection]));
  for (const id of ids) {
    const location = { namespace: 'qqj-bainiao-v1', table, key: nativeKey(id) };
    const slot = JSON.parse((await f.store.tryGetJson(location)).value.serialized);
    slot.trash[0].expiresAt = '2026-01-01T00:00:00.000Z';
    await f.store.setJson({ ...location, value: slot });
  }
  // The foreground write and slot 2 both need the same namespace lock; the
  // store-level order proves which one actually held it first.
  const order = [];
  let paused = false, release, announce;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { announce = resolve; });
  t.after(release);
  const get = f.store.tryGetJson, set = f.store.setJson;
  t.after(() => { f.store.tryGetJson = get; f.store.setJson = set; });
  f.store.setJson = async options => {
    const result = await set(options);
    if (options.table === table && options.key === nativeKey('zeta-writer')) order.push('writer');
    return result;
  };
  f.store.tryGetJson = async options => {
    if (!paused && options.table === table && options.key === nativeKey(ids[0])) {
      paused = true;
      announce();
      await blocked;
    }
    if (options.table === table && options.key === nativeKey(ids[1])) order.push('slot2');
    return get(options);
  };
  const sweep = f.fetchImpl(API_BASE + '/v1/trash/' + namespace + '/collect-expired', {
    method: 'POST', body: JSON.stringify({ limit: 4, scanId: 'slot-relock-gc' }),
  });
  await entered;
  const writer = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }) });
  const write = writer.put(collection, 'zeta-writer', { concurrent: true }, 0);
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  const saved = await write;
  const response = await sweep;
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(order, ['writer', 'slot2'], 'the queued foreground write owns the lock before slot 2 is swept');
  assert.deepEqual([result.scanned, result.deleted, result.failed, result.complete], [4, 4, 0, true]);
  assert.deepEqual(await f.client.get(collection, 'zeta-writer'), saved);
});

test('TT GC releases the namespace lock between expiry-index entries so a queued writer runs before entry 2', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  let now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const collection = 'gc-index-relock', namespace = 'qianqianjie', indexNamespace = 'qqj-bainiao-trash-expiry-v1';
  const ids = ['alpha', 'bravo', 'charlie', 'delta'].sort((a, b) => nativeKey(a) < nativeKey(b) ? -1 : 1);
  for (const id of ids) await f.client.put(collection, id, { id }, 0);
  for (const id of ids) await f.client.remove(collection, id, 1);
  const page = async body => {
    const response = await f.fetchImpl(API_BASE + '/v1/trash/' + namespace + '/collect-expired', {
      method: 'POST', body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  // Fresh trash is not due yet, so this pass only archives the expiry index.
  const built = await page({ limit: 32, scanId: 'index-relock-gc', expiryIndex: true });
  assert.deepEqual([built.scanned, built.deleted, built.failed, built.complete], [4, 0, 0, true]);
  const [indexTable] = await f.store.listTables({ namespace: indexNamespace });
  assert.equal((await f.store.tryGetJson({ namespace: indexNamespace, table: indexTable, key: 'complete' })).found, true);
  now += 31 * 86400000;
  const order = [];
  let indexReads = 0, paused = false, release, announce;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { announce = resolve; });
  t.after(release);
  const get = f.store.tryGetJson, set = f.store.setJson;
  t.after(() => { f.store.tryGetJson = get; f.store.setJson = set; });
  f.store.setJson = async options => {
    const result = await set(options);
    if (options.key === nativeKey('zeta-writer')) order.push('writer');
    return result;
  };
  f.store.tryGetJson = async options => {
    if (/^\d{16}-r-[a-f\d]{64}$/u.test(options.key)) {
      indexReads += 1;
      if (indexReads === 2) order.push('entry2');
      if (!paused) {
        paused = true;
        announce();
        await blocked;
      }
    }
    return get(options);
  };
  const sweep = page({ limit: 4, scanId: 'index-relock-gc', expiryIndex: true });
  await entered;
  const writer = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }) });
  const write = writer.put(collection, 'zeta-writer', { concurrent: true }, 0);
  await new Promise(resolve => setTimeout(resolve, 20));
  release();
  const saved = await write;
  const swept = await sweep;
  assert.deepEqual(order, ['writer', 'entry2'], 'the queued foreground write owns the lock before due entry 2 is swept');
  assert.deepEqual([swept.scanned, swept.deleted, swept.failed, swept.complete], [4, 4, 0, true]);
  assert.equal(indexReads, 4);
  assert.deepEqual(await f.client.get(collection, 'zeta-writer'), saved);
});

test('TT 存储统计小批读取，保持流顺序、让行和取消', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 9; i++) await f.client.put('c', 'record-' + i, i, 0);
  const readIds = async client => {
    const records = [];
    for await (const item of client.iterRecords('c', { batchNativeReads: client !== f.client })) records.push(item);
    return records;
  };
  const expected = await readIds(f.client);
  const client = createBackendClient({ fetchImpl: f.fetchImpl });
  f.resetReads();
  assert.deepEqual(await readIds(client), expected);
  assert.equal(f.reads(), 9);
  assert.equal(client.getDiagnosticSnapshot().sinceClientCreatedRequestCounts.get, 4, '三批数据与一次结束确认');

  f.resetReads();
  const controller = new AbortController();
  const iterator = client.iterRecords('c', { batchNativeReads: true, signal: controller.signal });
  const first = await iterator.next();
  assert.deepEqual(first.value, expected[0]);
  assert.equal(f.reads(), 4, '只预读一小批');
  assert.equal((await f.client.get('c', first.value.recordId)).data, first.value.data, 'yield 后前台能取得同一个存储锁');
  controller.abort();
  await assert.rejects(iterator.next(), error => error.name === 'AbortError');
  assert.equal(f.reads(), 5, '取消后既不产出已缓冲记录，也不开始下一批');
});

// Only the same chat's opening root may join an active people read. Use
// independent gates so ordering assertions do not depend on wall time.
for (const mode of ['paired','writer','foreign','normal','abort','failed','drain']) {
  test('TT 开档人物与根读取 '+mode,async()=>{
    const chat='chat-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const other='chat-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const gates=Array.from({length:2},()=>Promise.withResolvers());
    const started=Array.from({length:2},()=>Promise.withResolvers());
    let count=0, held=0, locks=0;
    const store={
      async listTables(){return [];},async listKeys(){return [];},
      async tryGetJson(){
        assert.equal(held,1);
        const i=count++;
        if(i<2){
          started[i].resolve();
          await gates[i].promise;
          assert.equal(held,1);
        }
        if(i===1 && mode==='failed')throw Error('read failed');
        return {found:false};
      },
      async setJson(){},async deleteJson(){},
    };
    const host={__TAURITAVERN__:{api:{extension:{store}}},navigator:{locks:{request:async(name,fn)=>{
      locks++;assert.equal(++held,1);
      try{return await fn();}finally{held--;}
    }}}};
    const fetch=createTauriBackendFetch({globalRef:host});
    const path=(collection,id)=>API_BASE+'/v1/records/qianqianjie/'+collection+'/'+id;
    const phases=[];
    const controller=new AbortController();
    const request=fetch(path(chat,'v3-people-workspace'));
    const settle=()=>new Promise(resolve=>setImmediate(resolve));
    try{
      await started[0].promise;
      const write=()=>fetch(path(chat,'v3-root'),{method:'DELETE',body:JSON.stringify({expectedRevision:1})});
      const before=mode==='writer'?write():null;
      if(before)await settle();
      const reading=fetch(path(mode==='foreign'?other:chat,'v3-root'),{ttOpeningRoot:mode!=='normal',
        signal:controller.signal,ttRootMark:name=>phases.push(name)}).catch(e=>e);
      await settle();
      const paired=!['writer','foreign','normal'].includes(mode);
      assert.equal(phases.includes('pairedPeople'),paired);
      if(!paired){
        assert.equal(count,1);
        gates[0].resolve();
      }
      await started[1].promise;
      if(mode==='abort')controller.abort();
      const after=mode==='drain'?write():null;
      if(after){
        gates[0].resolve();await settle();
        assert.equal(locks,1);assert.equal(count,2);
      }
      gates[1].resolve();
      const result=await reading;
      if(mode==='failed')assert.match(result.message,/read failed/);
      else if(mode==='abort')assert.equal(result.name,'AbortError');
      else assert.equal(result.status,404);
      gates[0].resolve();
      assert.equal((await request).status,404);
      await Promise.all([before,after]);
      assert.equal(held,0);
      assert.equal(locks,(paired?1:2)+Number(!!before || !!after));
    } finally {for(const gate of gates)gate.resolve();}
  });
}
// The leading people read is waiting on the browser, not inside the lock.
// Deliberately keep native reads pending until the admission order is checked.
for (const mode of ['same','writer','foreign','ordinary','abortRoot','abortPeople','lockFailure','duplicate','duplicateAbort','leaderAbort','duplicateWriter','afterGrant']) {
  test('TT 等锁期间开档 '+mode, { timeout: 4000 }, async () => {
    const chat='chat-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const other='chat-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const gate=Promise.withResolvers(), requested=Promise.withResolvers(), release=Promise.withResolvers();
    const leader=new AbortController(), follower=new AbortController();
    const path=(id,collection=chat)=>API_BASE+'/v1/records/qianqianjie/'+collection+'/'+id;
    let locks=0,held=false,reads=0;
    const store={
      async listTables(){return [];},async listKeys(){return [];},
      async tryGetJson(){
        assert.equal(held,true);
        reads++;
        await release.promise;
        assert.equal(held,true);
        return {found:false};
      },
      async setJson(){},async deleteJson(){},
    };
    const host={__TAURITAVERN__:{api:{extension:{store}}},navigator:{locks:{request:async(name,fn)=>{
      if (++locks===1) {
        requested.resolve();
        await gate.promise;
        if(mode==='lockFailure') throw Error('lock denied');
      }
      assert.equal(held,false);held=true;
      try{return await fn();}finally{held=false;}
    }}}};
    const fetch=createTauriBackendFetch({globalRef:host});
    const tick=()=>new Promise(resolve=>setImmediate(resolve));
    const people=path('v3-people-workspace');
    const first=fetch(people,{signal:leader.signal}).catch(e=>e);
    const duplicate=mode.startsWith('duplicate')||mode==='leaderAbort'||mode==='afterGrant';
    const barrier=mode==='writer'||mode==='duplicateWriter';
    const phases=[];
    await requested.promise;
    const writer=()=>fetch(path('v3-root'),{method:'DELETE',body:JSON.stringify({expectedRevision:1})});
    const before=barrier?writer():null;
    if(before)await tick();
    if(mode==='afterGrant'){gate.resolve();await tick();}
    const second=fetch(duplicate?people:path('v3-root',mode==='foreign'?other:chat),{
      ttOpeningRoot:!duplicate&&mode!=='ordinary',signal:follower.signal,
      [duplicate?'ttShardMark':'ttRootMark']:name=>phases.push(name),
    }).catch(e=>e);
    try {
      await tick();
      if(mode!=='afterGrant')assert.equal(reads,0,'不能提前调用原生读取');
      if(mode==='abortRoot'||mode==='duplicateAbort')follower.abort();
      if(mode==='abortPeople'||mode==='leaderAbort')leader.abort();
      const tail=mode==='same'?writer():null;
      if(tail)await tick();
      gate.resolve();
      for(let n=0;n<40&&reads<(mode==='same'?2:1)&&mode!=='lockFailure';n++)await tick();
      if(mode==='same'){
        assert.equal(reads,2,'同档根读取应在人物读取结束前开始');
        assert.equal(locks,1);
        assert.ok(phases.includes('pairedPeople'));
        assert.ok(phases.includes('webLock'));
      }
      if(mode==='lockFailure'){
        release.resolve();
        assert.match((await first).message,/lock denied/);
        assert.match((await second).message,/lock denied/);
        assert.equal(reads,0);
        return;
      }
      release.resolve();
      const [a,b]=await Promise.all([first,second,before,tail]);
      assert.equal(a.name??a.status,leader.signal.aborted?'AbortError':404);
      assert.equal(b.name??b.status,follower.signal.aborted?'AbortError':404);
      const separate=barrier||['foreign','ordinary','afterGrant'].includes(mode);
      assert.equal(locks,separate?2+Number(barrier):1+Number(Boolean(tail)));
      assert.equal(reads,separate?2+Number(barrier):mode==='same'?3:1);
      assert.equal(held,false);
      if(duplicate&&!separate)assert.ok(phases.includes('sharedPeople'));
    }finally{gate.resolve();release.resolve();await Promise.allSettled([first,second,before]);}
  });
}

test('TT 等锁合并返回独立对象，下一次读取仍向存储核实版本', {timeout:4000}, async () => {
  const collection='chat-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', recordId='v3-people-workspace';
  const gate=Promise.withResolvers(), waiting=Promise.withResolvers();
  let reads=0;
  const store={
    async listTables(){return [];},async listKeys(){return [];},
    async tryGetJson(){
      reads++;
      return {found:true,value:{format:'qqj-tt-record-v1',namespace:'qianqianjie',collection,recordId,trash:[],
        current:{schemaVersion:1,revision:reads,generationId:'qa',createdAt:'',updatedAt:'',data:{names:['原名']}}}};
    },
    async setJson(){assert.fail();},async deleteJson(){assert.fail();},
  };
  const host={__TAURITAVERN__:{api:{extension:{store}}},navigator:{locks:{async request(name,run){waiting.resolve();await gate.promise;return run();}}}};
  const get=async fetch=>{
    const result=await fetch(API_BASE+'/v1/records/qianqianjie/'+collection+'/'+recordId);
    assert.equal(result.status,200);
    return result.json();
  };
  const first=get(createTauriBackendFetch({globalRef:host}));
  await waiting.promise;
  const second=get(createTauriBackendFetch({globalRef:host}));
  await new Promise(resolve=>setImmediate(resolve));
  gate.resolve();
  const [a,b]=await Promise.all([first,second]);
  assert.equal(reads,1);
  a.data.names[0]='修改';
  assert.equal(b.data.names[0],'原名');
  assert.equal((await get(createTauriBackendFetch({globalRef:host}))).revision,2);
});
