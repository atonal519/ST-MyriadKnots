import test from 'node:test';
import assert from 'node:assert/strict';
import { createIndexedDbCoreRecordCache } from '../src/v3/indexeddb-core-cache.js';
import { sha256 } from '../src/identity.js';
import { localForageHarness } from './helpers/indexeddb-harness.mjs';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';

const cacheOptions = h => ({ indexedDBProvider: () => h.indexedDB, keyRangeProvider: () => h.keyRange });

const witness = Object.freeze({ formatVersion: 1, generationId: 'generation-A', revision: 3, headCheckpointId: 'checkpoint-A', narrativeGeneration: 2, sourceSnapshotFingerprint: 'sha256:source-A' });
const floorEnvelope = (summary = '中性楼摘要') => ({ schemaVersion: 1, revision: 1, generationId: 'floor-generation', createdAt: '2026-10-09T00:00:00.000Z', updatedAt: '2026-10-09T00:00:00.000Z', data: { recordType: 'floor', id: 'floor-a', chatId: '123e4567-e89b-42d3-a456-426614174000', summary } });

async function publishedBatch(count = 64, ioTimeoutMs = 50) {
  const h = localForageHarness();
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  const records = Array.from({ length: count }, (_, index) => {
    const envelope = floorEnvelope(`summary-${index}`);
    envelope.data.id = `floor-${index}`;
    return { recordId: `v3-floor-floor-${index}`, envelope };
  });
  assert.equal(await cache.publish(scope, witness, records, { floor: records.map(row => row.recordId) }), true);
  const manifest = await cache.readManifest(scope, witness);
  const publishTransactions = [...h.transactions];
  h.transactions.length = 0;
  return { h, cache, scope, records, manifest, publishTransactions };
}

const recordWrites = transactions => transactions.filter(row => row.mode === 'readwrite' && row.gets.includes('b:core-cache') && row.gets.some(key => key.startsWith('r:')));
const sidecarBytes = h => [...h.data].filter(([key]) => key.startsWith('s:')).reduce((total, [, value]) => total + value.bytes, 0);

for(const platform of ['Windows','Android']) for(const mode of ['ok','hidden','abort','cancel','different']){
  test('TT '+platform+' 开档只提前读取一批，事务完成前不交付 '+mode,async t=>{
    mockWindowsTt(t).navigator.userAgentData={platform};
    const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
    Object.defineProperty(globalThis,'document',{configurable:true,value:{hidden:mode==='hidden'}});
    t.after(()=>{if(prior)Object.defineProperty(globalThis,'document',prior);else delete globalThis.document;});
    const {h,cache,scope,records,manifest}=await publishedBatch(24,900);
    const request=h.indexedDB.open();
    const db=await new Promise(resolve=>{request.onsuccess=()=>resolve(request.result);});
    const original=db.transaction, gate=Promise.withResolvers();
    let started=0, delivered=false, early=0;
    db.transaction=function(...args){
      const tx=original.apply(this,args);
      if(++started===1){
        let complete;
        Object.defineProperty(tx,'oncomplete',{
          set(fn){complete=fn;},
          get(){return event=>gate.resolve(()=>mode==='abort'?tx.onabort(event):complete(event));}
        });
      }
      return tx;
    };
    const rows=new Map(records.map(row=>[row.recordId,row.envelope]));
    const ids=[...rows.keys()].sort(), controller=new AbortController();
    const plan={next:ids.slice(8,16),pending:null,signal:controller.signal};
    const timing={count(k){if(k==='idbEarlyReads')early++;}};
    const read=keys=>cache.readRecords(scope,witness,'floor',keys,manifest,timing,true,plan);
    const first=read(ids.slice(0,8)).then(value=>{delivered=true;return value;});
    const release=await gate.promise;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(started,mode==='hidden'?1:2);
    assert.equal(delivered,false);
    assert.equal(plan.pending,null);
    if(mode==='cancel')controller.abort();
    release();
    const received=await first;
    if(mode==='abort'||mode==='cancel'){
      assert.equal(plan.pending,null);
      if(mode==='abort')assert.ok(received.every(value=>value===null));
      return;
    }
    assert.deepEqual(received,ids.slice(0,8).map(id=>rows.get(id)));
    assert.equal(early,Number(mode!=='hidden'));
    const keys=mode==='different'?ids.slice(16):plan.next;
    plan.next=null;
    assert.deepEqual(await read(keys),keys.map(id=>rows.get(id)));
    assert.equal(started,mode==='different'?3:2);
  });
}

test('1024条缓存发布仅用16个串行记录事务，回读及持久预算保持准确', async () => {
  const { h, cache, scope, records, manifest, publishTransactions } = await publishedBatch(1024);
  const transactions = recordWrites(publishTransactions);
  assert.equal(cache.getStats().writes, 1024);
  assert.equal(cache.getStats().estimatedBytes, sidecarBytes(h));
  assert.equal(h.data.get('b:core-cache').estimatedBytes, sidecarBytes(h));
  for (let offset = 0; offset < records.length; offset += 64) {
    const batch = records.slice(offset, offset + 64);
    assert.deepEqual(await cache.readRecords(scope, witness, 'floor', batch.map(row => row.recordId), manifest), batch.map(row => row.envelope));
  }
  console.log(`CACHE_PUBLISH_1024 ${JSON.stringify({ recordTransactions: transactions.length, writes: cache.getStats().writes, estimatedBytes: cache.getStats().estimatedBytes, hits: cache.getStats().hits })}`);
  assert.equal(transactions.length, 16, '1024条不再逐记录开启1024个写事务');
  assert.deepEqual(transactions.map(row => row.gets.filter(key => key.startsWith('r:')).length), Array(16).fill(64));
  assert.ok(transactions.every(row => row.gets.filter(key => key === 'b:core-cache').length === 1), '同批预算仅读一次');
});

test('同一份已核验清单跨批和单读只遍历一次楼目录，普通引用仍以本次内容为准', async () => {
  const { h, cache, scope, records } = await publishedBatch(130);
  const persisted = [...h.data].find(([key]) => key.startsWith('v:'))[1];
  let visits = 0;
  persisted.recordRefs.floor = new Proxy(persisted.recordRefs.floor, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/u.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  const manifest = await cache.readManifest(scope, witness);
  for (let offset = 0; offset < records.length; offset += 64) {
    const batch = records.slice(offset, offset + 64);
    assert.deepEqual(await cache.readRecords(scope, witness, 'floor', batch.map(row => row.recordId), manifest), batch.map(row => row.envelope));
  }
  const last = records.at(-1);
  assert.deepEqual(await cache.readRecord(scope, witness, 'floor', last.recordId, manifest), last.envelope);
  assert.equal(visits, records.length);
  const refs = { floor: [last.recordId] };
  assert.deepEqual(await cache.readRecord(scope, witness, 'floor', last.recordId, refs), last.envelope);
  refs.floor.length = 0;
  assert.equal(await cache.readRecord(scope, witness, 'floor', last.recordId, refs), null);
});

test('跨批重发不增加记录数或预算，缺损元数据在批内补齐', async () => {
  const { h, cache, scope, records, publishTransactions } = await publishedBatch(65);
  const bytes = sidecarBytes(h);
  assert.equal(await cache.publish(scope, witness, records, { floor: records.map(row => row.recordId) }), true);
  assert.equal(cache.getStats().writes, 65);
  assert.equal(sidecarBytes(h), bytes);
  const metadataKey = [...h.data.keys()].find(key => key.startsWith('s:r:') && key.endsWith(':v3-floor-floor-64'));
  h.data.get(metadataKey).bytes -= 11;
  h.data.get('b:core-cache').estimatedBytes -= 11;
  assert.equal(await cache.publish(scope, witness, records, { floor: records.map(row => row.recordId) }), true);
  assert.equal(cache.getStats().writes, 65, '修复元数据不重写已有记录');
  assert.equal(h.data.get('b:core-cache').estimatedBytes, bytes);
  assert.equal(cache.getStats().estimatedBytes, sidecarBytes(h));
  assert.deepEqual(recordWrites(publishTransactions).map(row => row.gets.filter(key => key.startsWith('r:')).length), [64, 1]);
});

test('同批同key保最后有效值且不重复计预算，跨批同key也保最终内容', async () => {
  const { h, cache, scope, records } = await publishedBatch(65);
  const updated = summary => ({ recordId: records[0].recordId, envelope: { ...records[0].envelope, data: { ...records[0].envelope.data, summary } } });
  const next = { ...witness, revision: witness.revision + 1 };
  const last = updated('本批最后有效内容，比初稿更长');
  assert.equal(await cache.publish(scope, next, [updated('初稿'), last, { ...last, envelope: null }], { floor: [last.recordId] }), true);
  const manifest = await cache.readManifest(scope, next);
  assert.deepEqual(await cache.readRecord(scope, next, 'floor', last.recordId, manifest), last.envelope);
  assert.equal(cache.getStats().writes, 66, '同批重复key只有最后有效记录实际写入');
  assert.equal(cache.getStats().estimatedBytes, sidecarBytes(h));
  assert.equal(h.data.get('b:core-cache').estimatedBytes, sidecarBytes(h));
  const final = updated('跨批最后内容');
  const latest = { ...witness, revision: witness.revision + 2 };
  assert.equal(await cache.publish(scope, latest, [updated('第一批'), ...records.slice(1, 64), final], { floor: records.map(row => row.recordId) }), true);
  assert.deepEqual(await cache.readRecord(scope, latest, 'floor', final.recordId, await cache.readManifest(scope, latest)), final.envelope);
  assert.equal(cache.getStats().writes, 68);
  assert.equal(cache.getStats().estimatedBytes, sidecarBytes(h));
  assert.equal(h.data.get('b:core-cache').estimatedBytes, sidecarBytes(h));
});

test('批内末条写失败回滚整批和预算，不发布目录；下一自然publish可完成跨批写入', async () => {
  const { h, cache, scope, records } = await publishedBatch(1);
  const before = structuredClone(h.data);
  const additions = Array.from({ length: 65 }, (_, index) => ({ recordId: `v3-floor-added-${index}`,
    envelope: { ...floorEnvelope(), data: { ...floorEnvelope().data, id: `added-${index}` } } }));
  const next = { ...witness, revision: witness.revision + 1 }, refs = { floor: [...records, ...additions].map(row => row.recordId) };
  h.failNextPut(new Error('batch end failed'), `r:${scope}:generation-A:floor:v3-floor-added-63`);
  assert.equal(await cache.publish(scope, next, additions, refs), false);
  assert.deepEqual(h.data, before, '批内失败不能留下较早记录或预算变更');
  assert.equal(cache.getStats().writes, 1);
  assert.equal(await cache.readManifest(scope, next), null);
  assert.equal(await cache.publish(scope, next, additions, refs), true);
  assert.equal(cache.getStats().writes, 66);
  const manifest = await cache.readManifest(scope, next);
  for (const record of [additions[0], additions.at(-1)]) assert.deepEqual(await cache.readRecord(scope, next, 'floor', record.recordId, manifest), record.envelope);
  assert.equal(cache.getStats().estimatedBytes, sidecarBytes(h));
});

test('大记录按约1MiB拆开事务，超限单条独立写入且不截断内容', async () => {
  const { h, cache, scope } = await publishedBatch(1);
  const records = [400000, 400000, 400000, 1200000, 20].map((length, index) => {
    const envelope = floorEnvelope('x'.repeat(length)); envelope.data.id = `large-${index}`;
    return { recordId: `v3-floor-large-${index}`, envelope };
  });
  const next = { ...witness, revision: witness.revision + 1 };
  assert.equal(await cache.publish(scope, next, records, { floor: records.map(row => row.recordId) }), true);
  const manifest = await cache.readManifest(scope, next);
  assert.deepEqual(await cache.readRecords(scope, next, 'floor', records.map(row => row.recordId), manifest), records.map(row => row.envelope));
  assert.equal(cache.getStats().writes, 6);
  assert.equal(cache.getStats().estimatedBytes, sidecarBytes(h));
  assert.deepEqual(recordWrites(h.transactions).map(row => row.gets.filter(key => key.startsWith('r:')).length), [2, 1, 1, 1], '大记录不组成超大事务，单条超限仍沿原单写能力提交');
});

test('本机读批计时在事务完成后才交付，区分结果回调前、收齐及恢复', async t => {
  const { h, cache, scope, records, manifest } = await publishedBatch(2, 900);
  const request = h.indexedDB.open();
  const database = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  let clock = 10, reads = 0, completed = false;
  t.mock.method(performance, 'now', () => clock);
  const transaction = database.transaction;
  database.transaction = function (...args) {
    const tx = transaction.apply(this, args);
    const store = tx.objectStore();
    tx.objectStore = () => ({ ...store, get(key) {
      const row = store.get(key);
      let handler;
      Object.defineProperty(row, 'onsuccess', {
        set(fn) { handler = fn; },
        get() { return event => { clock += reads++ === 0 ? 31 : 7; handler(event); }; },
      });
      return row;
    } });
    let done;
    Object.defineProperty(tx, 'oncomplete', {
      set(fn) { done = fn; },
      get() { return event => { completed = true; clock += 91; done(event); }; },
    });
    return tx;
  };
  const observed = [];
  const timer = { idbRead(...values) { observed.push([completed, ...values]); } };
  const ids = records.map(row => row.recordId);
  const actual = await cache.readRecords(scope, witness, 'floor', ids, manifest, timer);
  assert.deepEqual(actual, records.map(row => row.envelope));
  assert.deepEqual(observed, [[true, 'floor', 2, 10, 41, 48, 139, 10]]);
  assert.equal(h.transactions.length, 1);
});

test('TT 开档仅在区间键逐个匹配后请求只读事务结束，等待完成且保留回退', async t => {
  const host = mockWindowsTt(t);
  const { h, cache, scope, records, manifest } = await publishedBatch(8, 900);
  const request = h.indexedDB.open();
  const database = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  const original = database.transaction;
  const ids = records.map(row => row.recordId);
  const expected = records.map(row => row.envelope);
  const calls = [];
  let mode;
  database.transaction = function (...args) {
    const tx = original.apply(this, args);
    const store = tx.objectStore();
    if (mode !== 'unsupported') tx.commit = () => {
      calls.push('commit');
      if (mode === 'throws') throw new Error('unsupported');
      if (mode === 'aborted') tx.abort();
    };
    tx.objectStore = () => ({ ...store, transaction: tx, getAllRecords({ query, count }) {
      const out = {}, keys = store.getAllKeys(query, count);
      keys.onsuccess = () => {
        out.result = keys.result.map((key, i) => ({
          primaryKey: mode === 'mismatch' && i === 7 ? key + 'x' : key,
          get value() { if (i === 0) calls.push('unpack'); return structuredClone(h.data.get(key)); },
        }));
        out.onsuccess();
      };
      return out;
    } });
    let done;
    Object.defineProperty(tx, 'oncomplete', {
      set(fn) { done = fn; },
      get() { return event => { calls.push('complete'); done(event); }; },
    });
    return tx;
  };
  for (mode of ['ok', 'unsupported', 'throws', 'mismatch', 'android', 'legacyAndroid', 'unknown', 'nativeST', 'manual', 'aborted']) {
    Object.defineProperty(globalThis, '__TAURITAVERN__', { configurable: true,
      value: mode === 'nativeST' ? undefined : host.__TAURITAVERN__ });
    host.navigator.platform = mode === 'unknown' ? '' : 'Win32';
    host.navigator.userAgentData = mode === 'android' ? { platform: 'Android' } : undefined;
    host.navigator.userAgent = mode === 'legacyAndroid' ? 'Android WebView' : '';
    calls.length = 0;
    const timer = mode === 'manual' ? null : { idbRead() { calls.push('delivered'); } };
    const result = await cache.readRecords(scope, witness, 'floor', ids, manifest, timer, true);
    assert.deepEqual(result, mode === 'aborted' ? Array(8).fill(null) : expected, mode);
    const events = [];
    if (['ok', 'throws', 'aborted'].includes(mode)) events.push('commit');
    if (mode !== 'mismatch') events.push('unpack');
    if (mode !== 'aborted') events.push('complete');
    if (timer && mode !== 'aborted') events.push('delivered');
    assert.deepEqual(calls, events, mode);
    assert.equal(h.transactions.at(-1).gets.length, mode === 'mismatch' ? 8 : 0, mode);
  }
});

test('区间与逐项回退均只记录一次，诊断故障不影响命中，事务中止不冒充读完', async () => {
  const { h, cache, scope, records, manifest } = await publishedBatch(8, 900);
  const ids = records.map(row => row.recordId);
  const expected = records.map(row => row.envelope);
  const calls = [];
  const timer = { idbRead(...args) { calls.push(args); throw new Error('optional timer unavailable'); } };
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', ids, manifest, timer, true), expected);
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', [...ids].reverse(), manifest, timer, true), [...expected].reverse());
  assert.equal(calls.length, 2);
  assert.ok(calls.every(([type, count, start, first, collected, end, needed]) =>
    type === 'floor' && count === 8 && start === needed && start <= first && first <= collected && collected <= end));
  assert.equal(cache.getStats().hits, 16);
  h.failNextGet(new Error('mock abort'));
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', ids, manifest, timer), Array(8).fill(null));
  assert.equal(calls.length, 2);
});

test('批读64条只开启一个只读事务，按输入顺序返回；空批不读、超限拒绝', async () => {
  const { h, cache, scope, records, manifest } = await publishedBatch();
  const ids = records.map(row => row.recordId).reverse();
  ids[5] = ids[0];
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', ids, manifest), ids.map(id => records.find(row => row.recordId === id).envelope));
  assert.equal(h.transactions.length, 1);
  assert.equal(h.transactions[0].mode, 'readonly');
  assert.equal(h.transactions[0].gets.length, 64);
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', [], manifest), []);
  await assert.rejects(cache.readRecords(scope, witness, 'floor', Array(65).fill(ids[0]), manifest), /64/);
  assert.equal(h.transactions.length, 1);
});

test('批读保留缺失位置及manifest成员资格，账户scope和root代际不能交叉命中', async () => {
  const { h, cache, scope, records, manifest } = await publishedBatch(4);
  const key = id => [...h.data.keys()].find(item => item.startsWith('r:') && item.endsWith(encodeURIComponent(id)));
  h.data.delete(key(records[1].recordId));
  const refs = { ...manifest, recordRefs: { ...manifest.recordRefs, floor: manifest.recordRefs.floor.filter(id => id !== records[2].recordId) } };
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', records.map(row => row.recordId), refs), [records[0].envelope, null, null, records[3].envelope]);
  assert.equal(h.transactions[0].gets.length, 3, '不在manifest中的记录连缓存正文也不读取');
  assert.deepEqual(await cache.readRecords(`${scope}-other-account`, witness, 'floor', [records[0].recordId], manifest), [null]);
  assert.deepEqual(await cache.readRecords(scope, { ...witness, generationId: 'generation-B' }, 'floor', [records[0].recordId], manifest), [null]);
});

test('批读对每条保留校验和及记录绑定检查，只淘汰损坏记录', async () => {
  const { h, cache, scope, records, manifest } = await publishedBatch(9);
  const mutations = [row => { row.envelope.data.summary = 'bad checksum'; }, row => { row.scope = 'bad'; }, row => { row.rootGenerationId = 'bad'; }, row => { row.recordGenerationId = 'bad'; }, row => { row.revision += 1; }, row => { row.recordType = 'entity'; }, row => { row.recordId = 'bad'; }, row => { row.envelope.data.id = 'bad'; }];
  const keys = records.map(({ recordId }) => [...h.data.keys()].find(key => key.startsWith('r:') && key.endsWith(encodeURIComponent(recordId))));
  mutations.forEach((mutate, index) => mutate(h.data.get(keys[index])));
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', records.map(row => row.recordId), manifest), [...Array(8).fill(null), records[8].envelope]);
  assert.equal(cache.getStats().corruptions, 8);
  keys.slice(0, 8).forEach(key => assert.equal(h.data.has(key), false));
  assert.equal(h.data.has(keys[8]), true);
});

for (const failure of ['reject', 'timeout']) test(`批读事务${failure}按原策略禁用本页缓存，后续批次直接miss`, async () => {
  const { h, cache, scope, records, manifest } = await publishedBatch(2, 15);
  if (failure === 'reject') h.failNextGet(new Error('bulk-read-failed'));
  else h.hangNextGet();
  const ids = records.map(row => row.recordId);
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', ids, manifest), [null, null]);
  assert.equal(cache.getStats().lastFailure.phase, 'record-read');
  const transactions = h.transactions.length;
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', ids, manifest), [null, null]);
  assert.equal(h.transactions.length, transactions);
});

test('独立实例只选 INDEXEDDB；scope 隔离账户和 chat，精确 root manifest 才允许缓存命中', async () => {
  const h = localForageHarness();
  let handle = 'account-a';
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => handle, originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  const identity = { chatId: '123e4567-e89b-42d3-a456-426614174000' };
  const scope = await cache.scopeFor(identity);
  const before = await cache.readManifest(scope, witness);
  assert.equal(before, null);
  await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] });
  const manifest = await cache.readManifest(scope, witness);
  assert.deepEqual(manifest.recordRefs.floor, ['v3-floor-floor-a']);
  assert.deepEqual(await cache.readRecord(scope, witness, 'floor', 'v3-floor-floor-a', manifest), floorEnvelope());
  assert.equal(await cache.readManifest(scope, { ...witness, revision: 4 }), null);
  handle = 'account-b';
  assert.notEqual(await cache.scopeFor(identity), scope);
  assert.notEqual(await cache.scopeFor({ chatId: '223e4567-e89b-42d3-a456-426614174000' }), scope);
  assert.deepEqual(h.configs[0], { name: 'qqj-v3-core-cache', storeName: 'core_records', driver: 'INDEXEDDB' });
});

test('坏记录只失效自身并转为 miss，不被缓存层返回', async () => {
  const h = localForageHarness();
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] });
  const recordKey = [...h.data.keys()].find(key => key.startsWith('r:'));
  h.data.get(recordKey).envelope.data.summary = '被改坏的缓存值';
  const manifest = await cache.readManifest(scope, witness);
  assert.equal(await cache.readRecord(scope, witness, 'floor', 'v3-floor-floor-a', manifest), null);
  assert.equal(h.data.has(recordKey), false);
  assert.equal(cache.getStats().corruptions, 1);
});

test('容量预算包含记录和目录元数据；小预算可淘汰派生记录并保持准确miss', async () => {
  const h = localForageHarness();
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', maxBytes: 1, ioTimeoutMs: 50 });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] });
  assert.equal(await cache.readManifest(scope, witness), null);
  assert.equal(await cache.readRecord(scope, witness, 'floor', 'v3-floor-floor-a', { floor: ['v3-floor-floor-a'] }), null);
  assert.equal(cache.getStats().evictedRecords, 1);
});

test('后台目录维护完成迁移后立即执行已超限预算回收', async () => {
  const h = localForageHarness();
  const identity = { chatId: '123e4567-e89b-42d3-a456-426614174000' };
  const writer = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid' });
  const scope = await writer.scopeFor(identity);
  assert.equal(await writer.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] }), true);
  const boundedCache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', maxBytes: 1 });
  assert.equal(await boundedCache.maintain(), true);
  assert.equal(await boundedCache.readManifest(scope, witness), null);
  assert.equal(boundedCache.getStats().estimatedBytes, 0);
  assert.equal(boundedCache.getStats().evictedRecords, 1);
});

test('目标真实删除先使缓存manifest失效，删除后才结束的旧发布不能重新建立可读manifest', async () => {
  const h = localForageHarness();
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  const identity = { chatId: '123e4567-e89b-42d3-a456-426614174000' };
  const scope = await cache.scopeFor(identity);
  const version = cache.captureIdentityVersion(identity);
  assert.equal(await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] }, version), true);
  assert.equal(await cache.invalidateIdentity(identity), true);
  assert.equal(await cache.readManifest(scope, witness), null);
  assert.equal(await cache.readRecord(scope, witness, 'floor', 'v3-floor-floor-a', await cache.readManifest(scope, witness)), null, '没有exact-root manifest时不能读旧记录');
  assert.equal(await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] }, cache.captureIdentityVersion(identity), () => null), false, '真实删除后root核验不支持旧图重新发布');
});

test('同代际只保留最新两个成功manifest；generation变化需固定目标root核验', async () => {
  const h = localForageHarness();
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  const publishAt = revision => cache.publish(scope, { ...witness, revision }, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope(`revision-${revision}`) }], { floor: ['v3-floor-floor-a'] });
  assert.equal(await publishAt(3), true);
  assert.equal(await publishAt(4), true);
  assert.equal(await publishAt(5), true);
  assert.equal(await cache.readManifest(scope, { ...witness, revision: 3 }), null);
  assert.ok(await cache.readManifest(scope, { ...witness, revision: 4 }));
  assert.ok(await cache.readManifest(scope, { ...witness, revision: 5 }));
  assert.equal([...h.data.keys()].filter(key => key.startsWith(`v:${scope}:`)).length, 2);

  let proofCalls = 0;
  const nextGeneration = { ...witness, generationId: 'generation-B', revision: 1 };
  assert.equal(await cache.publish(scope, nextGeneration, [{ recordId: 'v3-floor-floor-b', envelope: floorEnvelope('new-generation') }], { floor: ['v3-floor-floor-b'] }, undefined, async () => { proofCalls += 1; return { generationId: 'generation-B', revision: 1 }; }), true);
  assert.equal(proofCalls, 1);
  assert.equal(await cache.readManifest(scope, { ...witness, revision: 5 }), null);
  const rejectedGeneration = { ...witness, generationId: 'generation-C', revision: 1 };
  assert.equal(await cache.publish(scope, rejectedGeneration, [{ recordId: 'v3-floor-floor-c', envelope: floorEnvelope('stale-generation') }], { floor: ['v3-floor-floor-c'] }, undefined, async () => ({ generationId: 'generation-B', revision: 1 })), false);
});

test('目录写事务失败会回滚manifest和目录，保留上一个可读版本', async () => {
  const h = localForageHarness();
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  const identity = { chatId: '123e4567-e89b-42d3-a456-426614174000' }, scope = await cache.scopeFor(identity);
  const record = { recordId: 'v3-floor-floor-a', envelope: floorEnvelope() };
  assert.equal(await cache.publish(scope, witness, [record], { floor: [record.recordId] }), true);
  const next = { ...witness, revision: witness.revision + 1 };
  h.failNextPut(new Error('transaction abort after directory put'), `d:${scope}`);
  assert.equal(await cache.publish(scope, next, [record], { floor: [record.recordId] }), false);
  const reader = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  assert.ok(await reader.readManifest(scope, witness));
  assert.equal(await reader.readManifest(scope, next), null);
  assert.deepEqual(h.data.get(`d:${scope}`).items.map(item => item.revision), [witness.revision]);
  assert.equal(await cache.publish(scope, next, [record], { floor: [record.recordId] }), true, '一次目录事务失败不封死之后自然发布');
  assert.ok(await cache.readManifest(scope, next));
});

test('旧版本manifest只读逐条目录清理；预算持久计数与sidecar估值相等', async () => {
  const h = localForageHarness();
  const scope = 'a'.repeat(64);
  const makeWitness = revision => ({ ...witness, revision });
  for (const revision of [2, 5, 4]) {
    const oldWitness = makeWitness(revision);
    const key = `v:${scope}:${await sha256(JSON.stringify([oldWitness.formatVersion, oldWitness.generationId, oldWitness.revision, oldWitness.headCheckpointId, oldWitness.narrativeGeneration, oldWitness.sourceSnapshotFingerprint]))}`;
    const value = { format: 'qqj-v3-core-cache-1', scope, witness: oldWitness, recordRefs: { floor: [], floorMemory: [], entity: [], stateDelta: [], index: [] }, updatedAt: revision };
    h.data.set(key, value);
    h.data.set(`s:${key}`, { recordKey: key, bytes: JSON.stringify(value).length, createdAt: revision });
  }
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  assert.equal(await cache.publish(scope, makeWitness(5), [], { floor: [] }), true);
  const directory = h.data.get(`d:${scope}`);
  assert.deepEqual(directory.items.map(item => item.revision), [5, 4]);
  assert.equal(h.data.has(`s:v:${scope}:${await sha256(JSON.stringify([1, 'generation-A', 2, 'checkpoint-A', 2, 'sha256:source-A']))}`), false, '淘汰目录时同步清理sidecar');
  const counted = [...h.data.entries()].filter(([key]) => key.startsWith('s:')).reduce((sum, [, value]) => sum + (Number.isSafeInteger(value?.bytes) ? value.bytes : 0), 0);
  assert.equal(h.data.get('b:core-cache').estimatedBytes, counted);
  assert.equal(cache.getStats().estimatedBytes, counted);
});

test('legacy无sidecar的孤儿raw在有限迁移中删除后正式miss，重新publish补齐元数据并恢复命中', async () => {
  const h = localForageHarness();
  const identity = { chatId: '123e4567-e89b-42d3-a456-426614174000' };
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 50 });
  const scope = await cache.scopeFor(identity), recordId = 'v3-floor-floor-a';
  const manifestKey = `v:${scope}:${await sha256(JSON.stringify([witness.formatVersion, witness.generationId, witness.revision, witness.headCheckpointId, witness.narrativeGeneration, witness.sourceSnapshotFingerprint]))}`;
  const rawKey = `r:${scope}:${encodeURIComponent(witness.generationId)}:floor:${encodeURIComponent(recordId)}`;
  const envelope = floorEnvelope();
  h.data.set(manifestKey, { format: 'qqj-v3-core-cache-1', scope, witness, recordRefs: { floor: [recordId], floorMemory: [], entity: [], stateDelta: [], index: [] }, updatedAt: 1 });
  h.data.set(rawKey, { format: 'qqj-v3-core-cache-1', scope, rootGenerationId: witness.generationId, recordGenerationId: envelope.generationId,
    recordType: 'floor', recordId, revision: envelope.revision, digest: await sha256(JSON.stringify(envelope)), envelope });
  assert.equal(await cache.publish(scope, witness, [], { floor: [recordId] }), true, '迁移完成而不读取raw正文');
  const manifest = await cache.readManifest(scope, witness);
  assert.equal(await cache.readRecord(scope, witness, 'floor', recordId, manifest), null, '缺sidecar旧raw不再永久绕过预算');
  assert.equal(h.data.has(rawKey), false);
  assert.equal(await cache.publish(scope, witness, [{ recordId, envelope }], { floor: [recordId] }), true);
  const rebuiltManifest = await cache.readManifest(scope, witness);
  assert.deepEqual(await cache.readRecord(scope, witness, 'floor', recordId, rebuiltManifest), envelope);
  assert.ok(h.data.get(`s:${rawKey}`).bytes > JSON.stringify(envelope).length, '重建raw同时发布了计入包装和key的sidecar');
});

test('IndexedDB ready 挂起有限超时，不把缓存等待传给业务读取', async () => {
  const h = localForageHarness({ hangReady: true });
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 5 });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  const started = Date.now();
  assert.equal(await cache.readManifest(scope, witness), false);
  assert.ok(Date.now() - started < 100);
  assert.equal(cache.getStats().available, false);
});

test('ready 后record getItem超时会关闭本页缓存IO，后续大批读写不逐批等待且正式回源不受影响', async () => {
  const h = localForageHarness();
  let instance, getCalls = 0;
  const originalCreate = h.localForage.createInstance;
  h.localForage.createInstance = config => (instance = originalCreate(config));
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'neutral', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 10 });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  const id = 'v3-floor-floor-a';
  await cache.publish(scope, witness, [{ recordId: id, envelope: floorEnvelope() }], { floor: [id] });
  const manifest = await cache.readManifest(scope, witness);
  const normalGet = instance.getItem;
  instance.getItem = async key => {
    getCalls += 1;
    return key.startsWith('r:') ? new Promise(() => {}) : normalGet(key);
  };
  const started = Date.now();
  assert.equal(await cache.readRecord(scope, witness, 'floor', id, manifest), null);
  const afterTimeoutCalls = getCalls;
  assert.ok(afterTimeoutCalls > 0, '故障前应实际发送过缓存记录读取');
  const misses = await Promise.all(Array.from({ length: 271 }, (_, index) => cache.readRecord(scope, witness, 'floor', `v3-floor-${index}`, manifest)));
  assert.ok(misses.every(value => value === null));
  assert.equal(getCalls, afterTimeoutCalls, '首个core I/O故障后不再对后续楼发送IDB请求');
  const records = Array.from({ length: 271 }, (_, index) => ({ recordId: `v3-floor-${index}`, envelope: floorEnvelope(String(index)) }));
  assert.equal(await cache.publish(scope, { ...witness, revision: 4 }, records, { floor: records.map(record => record.recordId) }), false);
  assert.equal(cache.getStats().writes, 1);
  assert.ok(Date.now() - started < 100, '缓存故障后的多楼读写必须在单次有限等待内收敛');
  assert.equal(cache.getStats().available, false);
});

test('失败诊断只保留安全字段；timeout 后底层 late success/error 只更新所属 first/last 结果', async () => {
  for (const lateResult of ['fulfilled', 'rejected']) {
    const h = localForageHarness();
    const originalCreate = h.localForage.createInstance;
    let instance;
    h.localForage.createInstance = config => (instance = originalCreate(config));
    const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'private-account', originProvider: () => 'https://private.invalid', ioTimeoutMs: 8 });
    const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
    await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope('private body must not enter diagnostics') }], { floor: ['v3-floor-floor-a'] });
    const manifest = await cache.readManifest(scope, witness);
    const originalGet = instance.getItem;
    let finishOperation;
    instance.getItem = key => key.startsWith('r:') ? new Promise((resolve, reject) => { finishOperation = lateResult === 'fulfilled' ? () => resolve({ value: 'private body' }) : () => reject(Object.assign(new Error('private message'), { name: 'QuotaExceededError' })); }) : originalGet(key);
    assert.equal(await cache.readRecord(scope, witness, 'floor', 'v3-floor-floor-a', manifest), null);
    let failure = cache.getStats().lastFailure;
    assert.equal(failure.phase, 'record-read');
    assert.equal(failure.code, 'IDB_CACHE_TIMEOUT');
    assert.equal(failure.lateResult, 'pending');
    assert.equal(typeof failure.elapsedMs, 'number');
    assert.equal(typeof failure.deadlineLatenessMs, 'number');
    const failureElapsedMs = failure.elapsedMs, failureAt = failure.at;
    const safeText = JSON.stringify(cache.getStats());
    for (const secret of ['private-account', 'private.invalid', 'private body', 'private message', 'v3-floor-floor-a']) assert.equal(safeText.includes(secret), false);
    finishOperation();
    await new Promise(resolve => setTimeout(resolve, 0));
    failure = cache.getStats().lastFailure;
    assert.equal(failure.code, 'IDB_CACHE_TIMEOUT', '迟到拒绝不覆盖原超时原因');
    assert.equal(failure.lateResult, lateResult);
    assert.equal(failure.elapsedMs, failureElapsedMs, '晚完成不改写期限触发时的失败耗时');
    assert.equal(failure.at, failureAt, '晚完成不改写失败时间');
    assert.ok(failure.lateElapsedMs >= failure.elapsedMs, '晚完成耗时单独记录');
    assert.equal(typeof failure.lateAt, 'number');
  }
});

test('主线程延迟记录deadline实际迟到量；持久化拒绝保留标准错误名且不重复记录', async () => {
  const h = localForageHarness();
  const originalCreate = h.localForage.createInstance;
  let instance;
  h.localForage.createInstance = config => (instance = originalCreate(config));
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'neutral', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 10 });
  const identity = { chatId: '123e4567-e89b-42d3-a456-426614174000' };
  const scope = await cache.scopeFor(identity);
  await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] });
  const manifest = await cache.readManifest(scope, witness);
  const originalGet = instance.getItem;
  let signalRead, releaseRead;
  const started = new Promise(resolve => { signalRead = resolve; });
  instance.getItem = key => {
    if (!key.startsWith('r:')) return originalGet(key);
    signalRead();
    return new Promise(resolve => { releaseRead = resolve; });
  };
  const pendingRead = cache.readRecord(scope, witness, 'floor', 'v3-floor-floor-a', manifest);
  await started;
  const stallStart = performance.now();
  while (performance.now() - stallStart < 40) { /* simulate a long main-thread task */ }
  assert.equal(await pendingRead, null);
  const timeoutFailure = cache.getStats().lastFailure;
  assert.equal(timeoutFailure.code, 'IDB_CACHE_TIMEOUT');
  assert.ok(timeoutFailure.deadlineLatenessMs >= 20, `timer迟到应反映主线程阻塞，记录=${timeoutFailure.deadlineLatenessMs}ms`);
  releaseRead(null);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(cache.getStats().lastFailure.lateResult, 'fulfilled');
  assert.equal(cache.getStats().lastFailure.elapsedMs, timeoutFailure.elapsedMs, '迟到observer保留timer触发时长');
  assert.ok(cache.getStats().lastFailure.lateElapsedMs >= timeoutFailure.elapsedMs, '底层Promise完成时长单列');

  const h2 = localForageHarness();
  const originalCreate2 = h2.localForage.createInstance;
  let instance2;
  h2.localForage.createInstance = config => (instance2 = originalCreate2(config));
  const cache2 = createIndexedDbCoreRecordCache({ localForage: h2.localForage, ...cacheOptions(h2), accountHandleProvider: () => 'neutral', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 20 });
  const scope2 = await cache2.scopeFor(identity);
  assert.equal(await cache2.readManifest(scope2, witness), null);
  const quota = Object.assign(new Error('quota detail must not be copied'), { name: 'QuotaExceededError', code: 'QUOTA_EXCEEDED' });
  h2.failNextPut(quota, 'r:');
  assert.equal(await cache2.publish(scope2, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] }), false);
  const stats = cache2.getStats();
  assert.equal(stats.writeFailures, 1);
  assert.equal(stats.firstFailure.phase, 'publish-record-transaction');
  assert.equal(stats.firstFailure.code, null, '非白名单自定义code不进入诊断');
  assert.equal(stats.firstFailure.name, 'QuotaExceededError');
  assert.deepEqual(stats.lastFailure, stats.firstFailure, 'worker catch不会重复记录同一个错误');
  assert.equal(JSON.stringify(stats).includes('quota detail'), false);

  const h3 = localForageHarness();
  const originalCreate3 = h3.localForage.createInstance;
  let instance3;
  h3.localForage.createInstance = config => (instance3 = originalCreate3(config));
  const cache3 = createIndexedDbCoreRecordCache({ localForage: h3.localForage, ...cacheOptions(h3), accountHandleProvider: () => 'neutral', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 20 });
  const scope3 = await cache3.scopeFor(identity);
  assert.equal(await cache3.readManifest(scope3, witness), null);
  const privateError = Object.assign(new Error('private details'), { name: 'PrivateStoreError', code: 'PRIVATE_STORE_CODE' });
  h3.failNextPut(privateError, 'r:');
  assert.equal(await cache3.publish(scope3, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] }), false);
  assert.equal(cache3.getStats().firstFailure.code, null);
  assert.equal(cache3.getStats().firstFailure.name, 'Error');
  assert.equal(JSON.stringify(cache3.getStats()).includes('PrivateStoreError'), false);
});

test('旧I/O的late observer不覆盖之后发生的last failure', async () => {
  const h = localForageHarness();
  const originalCreate = h.localForage.createInstance;
  let instance;
  h.localForage.createInstance = config => (instance = originalCreate(config));
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), accountHandleProvider: () => 'neutral', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 8 });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] });
  const manifest = await cache.readManifest(scope, witness);
  const originalGet = instance.getItem;
  let releaseRecord, signalRecord, signalManifest;
  const recordStarted = new Promise(resolve => { signalRecord = resolve; });
  const manifestStarted = new Promise(resolve => { signalManifest = resolve; });
  instance.getItem = key => {
    if (key.startsWith('r:')) { signalRecord(); return new Promise(resolve => { releaseRecord = resolve; }); }
    if (key.startsWith('x:')) { signalManifest(); return new Promise(() => {}); }
    return originalGet(key);
  };
  const olderRead = cache.readRecord(scope, witness, 'floor', 'v3-floor-floor-a', manifest);
  await recordStarted;
  const newerRead = cache.readManifest(scope, witness);
  await manifestStarted;
  assert.deepEqual(await Promise.all([olderRead, newerRead]), [null, false]);
  const laterFailure = cache.getStats().lastFailure;
  assert.equal(laterFailure.phase, 'manifest-invalidation-read');
  releaseRecord(null);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(cache.getStats().lastFailure, laterFailure, '旧record完成只更新其own token，不替换较新的last failure');
});

test('发布写故障只结束当次，同页旧精确manifest仍可读且下次自然发布可成功', async () => {
  const { h, cache, scope, records } = await publishedBatch(2);
  h.failNextPut(Object.assign(new Error('quota'), { name: 'QuotaExceededError' }), 'r:');
  const next = { ...witness, revision: witness.revision + 1 };
  const added = { recordId: 'v3-floor-floor-new', envelope: { ...floorEnvelope(), data: { ...floorEnvelope().data, id: 'floor-new' } } };
  assert.equal(await cache.publish(scope, next, [added], { floor: [added.recordId] }), false);
  assert.equal(cache.getStats().available, true);
  const manifest = await cache.readManifest(scope, witness);
  assert.ok(manifest);
  assert.deepEqual(await cache.readRecords(scope, witness, 'floor', records.map(record => record.recordId), manifest), records.map(record => record.envelope));
  assert.equal(await cache.readManifest(scope, next), null);
  assert.equal(await cache.publish(scope, next, [added], { floor: [added.recordId] }), true);
  const nextManifest = await cache.readManifest(scope, next);
  assert.deepEqual(await cache.readRecord(scope, next, 'floor', added.recordId, nextManifest), added.envelope);
  assert.equal(await cache.invalidateScope(scope), true);
  assert.equal(await cache.readManifest(scope, witness), null, '真实删除的失效屏障仍工作');
});

test('发布小批原生读写事务串行完成，同一store不并行排队', async () => {
  const h = localForageHarness();
  let active = 0, maximum = 0, recordDelayMs = 1;
  const indexedDBProvider = () => ({ open(name) {
    const source = h.indexedDB.open(name), request = {};
    source.onsuccess = () => {
      const database = source.result;
      request.result = { ...database, transaction(...args) {
        const transaction = database.transaction(...args), trace = h.transactions.at(-1);
        active += 1; maximum = Math.max(maximum, active);
        let completed;
        Object.defineProperty(transaction, 'oncomplete', { get: () => () => setTimeout(() => { active -= 1; completed?.(); }, trace.gets[0]?.startsWith('r:') ? recordDelayMs : 1), set: value => { completed = value; } });
        return transaction;
      } };
      request.onsuccess?.();
    };
    return request;
  } });
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h), indexedDBProvider,
    accountHandleProvider: () => 'user', originProvider: () => 'https://tavern.invalid', ioTimeoutMs: 20 });
  const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
  const records = Array.from({ length: 129 }, (_, index) => {
    const envelope = floorEnvelope(`summary-${index}`); envelope.data.id = `floor-${index}`;
    return { recordId: `v3-floor-floor-${index}`, envelope };
  });
  assert.equal(await cache.publish(scope, witness, records, { floor: records.map(row => row.recordId) }), true);
  assert.equal(maximum, 1);
  recordDelayMs = 1400;
  const next = { ...witness, revision: witness.revision + 1 };
  const envelope = floorEnvelope('new'); envelope.data.id = 'floor-new';
  const publishing = cache.publish(scope, next, [{ recordId: 'v3-floor-floor-new', envelope }], { floor: ['v3-floor-floor-new'] });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await cache.readManifest(scope, next), null, '记录事务完成前不得提前发布目录');
  assert.equal(await publishing, true, '约1.4秒的正常慢写应完成，而前台读取仍沿短期限');
  assert.equal(cache.getStats().available, true);
  const manifest = await cache.readManifest(scope, witness);
  assert.ok(manifest);
  assert.deepEqual(await cache.readRecord(scope, witness, 'floor', records[0].recordId, manifest), records[0].envelope);
  assert.equal(await cache.invalidateScope(scope), true);
  assert.equal(cache.getStats().writeFailures, 0);
  assert.equal(maximum, 1);
  assert.equal(await cache.readManifest(scope, witness), null);
  assert.equal(await cache.readManifest(scope, next), null);
});

test('后台写事务真正挂起时有界abort，不发布目录且下一次自然publish仍可完成', async () => {
  const { h, cache, scope, records } = await publishedBatch(1);
  let hungTransaction;
  const open = h.indexedDB.open;
  // The cache already owns its connection; capture the next transaction from that database.
  const request = open();
  const database = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  const transaction = database.transaction;
  let hangRecord = true;
  database.transaction = function (...args) {
    const current = transaction.apply(this, args), objectStore = current.objectStore;
    current.objectStore = (...storeArgs) => {
      const store = objectStore(...storeArgs), get = store.get;
      return { ...store, get(key) {
        if (hangRecord && key.startsWith('r:')) { hangRecord = false; hungTransaction = current; h.hangNextGet(); }
        return get(key);
      } };
    };
    return current;
  };
  const next = { ...witness, revision: witness.revision + 1 };
  const started = Date.now();
  const publishing = cache.publish(scope, next, records, { floor: records.map(record => record.recordId) });
  await new Promise(resolve => setTimeout(resolve, 100));
  const hanging = hungTransaction;
  assert.equal(hanging.aborted, false, '后台事务不沿前台短读期限结束');
  assert.equal(await publishing, false);
  assert.ok(Date.now() - started < 6500, '真正挂起的后台事务须在有限期限退出');
  assert.equal(hanging.aborted, true, '超时必须abort释放事务锁');
  assert.equal(cache.getStats().lastFailure.phase, 'publish-record-transaction');
  assert.equal(await cache.readManifest(scope, next), null);
  assert.equal(await cache.publish(scope, next, records, { floor: records.map(record => record.recordId) }), true);
  assert.ok(await cache.readManifest(scope, next));
});

test('坏缓存清理挂起仍沿前台短期限返回miss并abort，不继承后台慢写预算', async () => {
  const { h, cache, scope, records, manifest } = await publishedBatch(1, 20);
  const recordKey = [...h.data.keys()].find(key => key.startsWith('r:'));
  h.data.get(recordKey).digest = 'corrupt';
  const request = h.indexedDB.open();
  const database = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  const original = database.transaction;
  let removing;
  database.transaction = function (...args) { removing = original.apply(this, args); return removing; };
  h.hangNextGet();
  const started = Date.now();
  assert.equal(await cache.readRecord(scope, witness, 'floor', records[0].recordId, manifest), null);
  assert.ok(Date.now() - started < 250, '坏项清理不能增加正式回源等待');
  assert.equal(removing.aborted, true);
  assert.equal(cache.getStats().lastFailure.phase, 'record-remove-transaction');
});

test('慢写在scope失效后结束不能复活目录，新版本只按新见证自然发布', async () => {
  const { h, cache, scope, records } = await publishedBatch(1);
  const request = h.indexedDB.open();
  const database = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  const original = database.transaction;
  let release, started;
  const writing = new Promise(resolve => { started = resolve; });
  database.transaction = function (...args) {
    const transaction = original.apply(this, args), trace = h.transactions.at(-1);
    let completed;
    Object.defineProperty(transaction, 'oncomplete', { set: value => { completed = value; }, get: () => () => {
      if (trace.gets[0]?.startsWith('r:') && !release) { release = () => completed?.(); started(); }
      else completed?.();
    } });
    return transaction;
  };
  const next = { ...witness, revision: witness.revision + 1 };
  const publishing = cache.publish(scope, next, records, { floor: records.map(record => record.recordId) });
  await writing;
  const invalidating = cache.invalidateScope(scope);
  release();
  assert.equal(await publishing, false);
  assert.equal(await invalidating, true);
  assert.equal(await cache.readManifest(scope, next), null);
  assert.equal(await cache.readManifest(scope, witness), null);
  assert.equal(await cache.publish(scope, next, records, { floor: records.map(record => record.recordId) }, undefined, () => ({ generationId: witness.generationId, revision: next.revision })), true);
  assert.ok(await cache.readManifest(scope, next));
});

test('第七批缓存：原生打开沿既有预算退出，迟到连接关闭且不重新启用缓存', async t => {
  for (const late of ['success', 'error']) await t.test(late, async () => {
    const h = localForageHarness(); let request, closes = 0;
    const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, accountHandleProvider: () => 'user',
      originProvider: () => 'https://tavern.invalid', indexedDBProvider: () => ({ open() { request = {}; return request; } }),
      keyRangeProvider: () => h.keyRange, ioTimeoutMs: 5 });
    const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
    const pending = cache.readManifest(scope, witness);
    const value = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('still-pending'), 50))]);
    if (late === 'success') {
      request.result = { objectStoreNames: { contains: () => true }, close() { closes++; }, transaction() { throw new Error('Late connection used'); } };
      request.onsuccess();
    } else { request.error = new Error('late open failure'); request.onerror(); }
    await pending; await new Promise(resolve => setImmediate(resolve));
    assert.equal(value, false);
    assert.equal(cache.getStats().available, false);
    assert.equal(cache.getStats().lastFailure.phase, 'native-open');
    assert.equal(cache.getStats().lastFailure.lateResult, late === 'success' ? 'fulfilled' : 'rejected');
    assert.equal(closes, Number(late === 'success'));
    assert.equal(await cache.readManifest(scope, witness), false);
    assert.equal(await cache.publish(scope, witness, [], { floor: [] }), false);
  });
});

test('第七批缓存：原生blocked或error后迟到成功仅关闭原连接', async t => {
  for (const failure of ['blocked', 'error']) await t.test(failure, async () => {
    const h = localForageHarness(); let request, closes = 0;
    const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, accountHandleProvider: () => 'user',
      originProvider: () => 'https://tavern.invalid', indexedDBProvider: () => ({ open() { request = {}; return request; } }),
      keyRangeProvider: () => h.keyRange, ioTimeoutMs: 50 });
    const scope = await cache.scopeFor({ chatId: '123e4567-e89b-42d3-a456-426614174000' });
    const pending = cache.readManifest(scope, witness);
    while (!request) await new Promise(resolve => setImmediate(resolve));
    if (failure === 'blocked') request.onblocked(); else { request.error = new Error('open failed'); request.onerror(); }
    assert.equal(await pending, false);
    request.result = { objectStoreNames: { contains: () => true }, close() { closes++; } }; request.onsuccess();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closes, 1);
    assert.equal(cache.getStats().available, false);
    assert.equal(await cache.readManifest(scope, witness), false);
  });
});

// Adapted from atonal519/ST-MyriadKnots 7848e2c for the TT integration.
test('同一份已核验清单跨批和单读只遍历一次楼目录，普通引用仍以本次内容为准', async () => {
  const { h, cache, scope, records } = await publishedBatch(130);
  const persisted = [...h.data].find(([key]) => key.startsWith('v:'))[1];
  let visits = 0;
  persisted.recordRefs.floor = new Proxy(persisted.recordRefs.floor, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/u.test(key)) visits++;
      return Reflect.get(target, key, receiver);
    },
  });
  const manifest = await cache.readManifest(scope, witness);
  for (let offset = 0; offset < records.length; offset += 64) {
    const batch = records.slice(offset, offset + 64);
    assert.deepEqual(await cache.readRecords(scope, witness, 'floor', batch.map(row => row.recordId), manifest), batch.map(row => row.envelope));
  }
  const last = records.at(-1);
  assert.deepEqual(await cache.readRecord(scope, witness, 'floor', last.recordId, manifest), last.envelope);
  assert.equal(visits, records.length);
  const refs = { floor: [last.recordId] };
  assert.deepEqual(await cache.readRecord(scope, witness, 'floor', last.recordId, refs), last.envelope);
  refs.floor.length = 0;
  assert.equal(await cache.readRecord(scope, witness, 'floor', last.recordId, refs), null);
});


test('缓存诊断仅保留内部固定错误码，拒绝任意异常正文', async () => {
  const identity = { chatId: '123e4567-e89b-42d3-a456-426614174000' };
  for (const [error, expected] of [
    [Object.assign(new Error('private'), { code: 'IDB_CACHE_DATABASE_BLOCKED' }), 'IDB_CACHE_DATABASE_BLOCKED'],
    [new Error('IDB_CACHE_TRANSACTION_ABORTED'), 'IDB_CACHE_TRANSACTION_ABORTED'],
    [new Error('IDB_CACHE_PRIVATE'), null],
  ]) {
    const h = localForageHarness();
    const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, ...cacheOptions(h),
      accountHandleProvider: () => 'neutral', originProvider: () => 'https://tavern.invalid' });
    const scope = await cache.scopeFor(identity);
    await cache.readManifest(scope, witness);
    h.failNextPut(error, 'r:');
    await cache.publish(scope, witness, [{ recordId: 'v3-floor-floor-a', envelope: floorEnvelope() }], { floor: ['v3-floor-floor-a'] });
    assert.equal(cache.getStats().firstFailure.code, expected);
    assert.equal(cache.getStats().lastFailure.code, expected);
    assert.doesNotMatch(JSON.stringify(cache.getStats()), /private/iu);
  }
});
