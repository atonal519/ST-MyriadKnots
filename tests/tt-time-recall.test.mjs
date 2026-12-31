import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackendClient } from '../src/backend-client.js';
import { createTimeStore } from '../src/v3/time-runtime.js';
import { TIME_HEAD_ID } from '../src/v3/time-engine.js';
import { createProjectionCheck, projectionDiagnostic } from '../src/v3/recall-time-check.js';
import { queuedTimeFixture } from './tt-time-recall-fixture.js';

function replace(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
}
function setup(t, platform = 'Windows', size = 47) {
  const clock = { now: 0 };
  replace(t, 'performance', { now: () => clock.now });
  replace(t, 'navigator', { userAgentData: { platform } });
  replace(t, '__TAURITAVERN__', platform === 'ST' ? undefined : { api: { extension: { store: {} } } });
  return { clock, ...queuedTimeFixture({ createTimeStore, clock, size, headId: TIME_HEAD_ID }) };
}
function projection() {
  const check = createProjectionCheck('commit', null, 15000);
  check.step('read');
  return check;
}
for (const platform of ['Windows','Android','ST']) {
  test('perf23 '+platform+' 追加后并行读者、后端数据与私有缓存分别隔离',async t=>{
    const {store,chatId,records,append,calls,reset}=setup(t,platform,360);
    const first=await store.read(chatId);
    const next=await append();
    reset();
    const [left,right]=await Promise.all([store.read(chatId),store.read(chatId)]);
    assert.equal(calls.heads,1);
    assert.equal(calls.reads.length,platform==='ST'?361:1);
    assert.equal(calls.reads.at(-1),next);
    assert.equal(left.batches.at(-1),left.batchRecords.at(-1).data);
    assert.notEqual(left.batches[0],right.batches[0]);
    left.batches[0].label='caller';
    left.batchRecords.at(-1).data.label='caller';
    left.head.batchIds.length=0;
    records.get(next).data.label='transport';
    assert.equal(right.batches[0].label,first.batches[0].label);
    assert.equal(right.batches.at(-1).label,'checked-'+next);
    const result=await store.read(chatId);
    assert.deepEqual(result,right);
    assert.equal(calls.heads,2);
    assert.equal(calls.reads.length,platform==='ST'?361:1);
    records.get(next).data.label='checked-'+next;
    const last=await append();
    reset();
    const value=await store.read(chatId);
    assert.equal(value.batches.length,362);
    assert.equal(value.batches[360].label,'checked-'+next);
    assert.equal(value.batches[361].id,last);
    assert.equal(calls.reads.length,platform==='ST'?362:1);
  });
}
for (const platform of ['Windows', 'Android']) {
  test(platform + ' TT 前一批写完后重验记录头并只取新增记录，仍按原来15秒截止', async t => {
    const { clock, store, chatId, append, calls, reset } = setup(t, platform);
    const old = await store.read(chatId);
    old.batches[0].label = 'caller mutation';
    const id = await append();
    reset();
    const timeCheck = projection();
    clock.busy = true;
    const result = await store.read(chatId, { timeCheck });
    const timing = timeCheck.finish('ready');
    assert.equal(calls.heads, 1);
    assert.deepEqual(calls.reads, [id]);
    assert.equal(result.batches.length, 48);
    assert.equal(result.batches[0].label, 'checked-v3-time-batch-0');
    assert.equal(result.batchRecords.at(-1).revision, 1);
    assert.equal(result.batches.at(-1).id, id);
    assert.equal(timing.totalMs, 2519);
    assert.equal(timing.budgetMs, 15000);
    assert.equal(projectionDiagnostic({ timeProjections: [timing] }).timeProjections[0].read.reusedBatches, 47);
    assert.doesNotMatch(JSON.stringify(timing), /synthetic|v3-time-batch|checked/);
  });
}

test('TT 实际存储适配器核对新记录头、版本、批读顺序与已发布的增量', async t => {
  const native = new Map();
  const key = item => [item.namespace, item.table, item.key].join('/');
  const store = {
    async tryGetJson(item) {
      return native.has(key(item)) ? { found: true, value: structuredClone(native.get(key(item))) } : { found: false };
    },
    async setJson(item) { native.set(key(item), structuredClone(item.value)); },
    async deleteJson(item) { native.delete(key(item)); },
    async listKeys() { return []; }, async listTables() { return []; },
  };
  replace(t, '__TAURITAVERN__', { ready: Promise.resolve(), api: { extension: { store } } });
  const client = createBackendClient(), keys = [];
  const backend = { ...client, async getMany(...args) { keys.push(...args[1]); return client.getMany(...args); } };
  const time = createTimeStore({ client: backend });
  const chatId = '55555555-5555-4555-8555-555555555555';
  const batch = i => ({ id: 'v3-time-batch-' + i, schemaVersion: 1, chatId, changes: [] });
  const first = { schemaVersion: 1, chatId, batchIds: [batch(1).id] };
  await time.putBatch(chatId, batch(1)); await time.putHead(chatId, first, 0);
  await time.read(chatId);
  await time.putBatch(chatId, batch(2)); await time.putHead(chatId, { ...first, batchIds: [...first.batchIds, batch(2).id] }, 1);
  const current = await time.read(chatId);
  assert.deepEqual(current.batches, [batch(1), batch(2)]);
  assert.deepEqual(keys, [batch(1).id, batch(2).id]);
  assert.equal(current.revision, 2);
});

test('写入期间进入的时间核验只等已有发布，19ms后共享新读，过期和切档不追读', async t => {
  for (const mode of ['ready', 'timeout', 'invalidate', 'stop']) {
    const f = setup(t, 'Android', 2);
    await f.store.read(f.chatId); f.reset();
    const put = f.client.put, gate = Promise.withResolvers();
    f.client.put = async (...args) => { await gate.promise; return put(...args); };
    const write = f.store.putHead(f.chatId, { ...f.head, note: 'metadata' }, 1);
    const timeCheck = projection();
    const reading = f.store.read(f.chatId, { timeCheck });
    assert.equal(f.calls.heads, 0);
    assert.equal(timeCheck.snapshot('inProgress').stage, 'publication');
    f.clock.now += mode === 'timeout' ? 15001 : 19;
    if (mode === 'invalidate') f.store.invalidate();
    if (mode === 'stop') timeCheck.finish('stopped');
    gate.resolve();
    await write;
    const value = await reading;
    const report = timeCheck.finish(mode);
    assert.equal(f.calls.heads, mode === 'ready' ? 1 : 0);
    assert.deepEqual(f.calls.reads, []);
    if (mode === 'ready') {
      assert.equal(value.head.note, 'metadata');
      assert.equal(report.publicationMs, 19);
      assert.equal(report.read.snapshotHit, true);
    } else assert.equal(value, null);
  }
});

test('冷读过程中发生发布，失效的单独核验不继续排批，仍有共享方则不取消原读', async t => {
  for (const shared of [false, true]) {
    const f = setup(t, 'Windows', 3);
    const gate = Promise.withResolvers(), get = f.client.get;
    f.client.get = async (...args) => { const old = await get(...args); await gate.promise; return old; };
    const timeCheck = projection(), checking = f.store.read(f.chatId, { timeCheck });
    const background = shared && f.store.read(f.chatId);
    f.clock.now = 19;
    await f.store.putHead(f.chatId, { ...f.head, batchIds: [] }, 1);
    gate.resolve();
    assert.equal(await checking, null);
    assert.equal(timeCheck.finish('unavailable').read.invalidatedMs, 19);
    if (shared) assert.equal((await background).batches.length, 3);
    assert.equal(f.calls.reads.length, shared ? 3 : 0);
    assert.equal((await f.store.read(f.chatId)).batches.length, 0);
  }
});

test('重排、替换、版本冲突、异代、外部改头、失败和主动失效必须冷读，原生 ST 维持旧策略', async t => {
  for (const mode of ['reorder', 'replace', 'generation', 'external', 'conflict', 'invalidate', 'ST']) {
    const f = setup(t, mode === 'ST' ? 'ST' : 'Windows', 3);
    await f.store.read(f.chatId);
    const next = await f.append(), head = f.records.get(TIME_HEAD_ID);
    if (mode === 'generation') head.generationId = 'new';
    if (mode === 'external') head.revision++;
    if (mode === 'invalidate') f.store.invalidate(f.chatId);
    if (mode === 'conflict') await assert.rejects(f.store.putHead(f.chatId, f.head, 5), /conflict/);
    if (mode === 'reorder' || mode === 'replace') {
      const batchIds = mode === 'reorder' ? [...head.data.batchIds].reverse() : [next, f.ids[1]];
      await f.store.putHead(f.chatId, { ...f.head, batchIds }, 2);
    }
    f.records.get(f.ids[1]).data.label = 'fresh';
    f.reset();
    const current = await f.store.read(f.chatId);
    assert.deepEqual(f.calls.reads, current.head.batchIds, mode);
    assert.equal(current.batches.find(item => item.id === f.ids[1]).label, 'fresh', mode);
  }
});

test('新增记录跨64项只读后缀，缺项失败不能发布部分结果', async t => {
  const f = setup(t, 'Windows', 65);
  await f.store.read(f.chatId);
  const ids = Array.from({ length: 65 }, (_, i) => 'added-' + i);
  for (const id of ids) await f.store.putBatch(f.chatId, f.batch(id));
  await f.store.putHead(f.chatId, { ...f.head, batchIds: [...f.ids, ...ids] }, 1);
  const last = f.records.get(ids.at(-1)); f.records.delete(ids.at(-1)); f.reset();
  await assert.rejects(f.store.read(f.chatId), /时间增量记录无效/);
  assert.deepEqual(f.calls.reads, ids);
  f.records.set(ids.at(-1), last); f.reset();
  const check = projection(), recovered = await f.store.read(f.chatId, { timeCheck: check });
  assert.deepEqual(f.calls.reads, ids);
  assert.equal(check.finish('ready').read.batches, 2);
  assert.deepEqual(recovered.batches.map(item => item.id), [...f.ids, ...ids]);
});
