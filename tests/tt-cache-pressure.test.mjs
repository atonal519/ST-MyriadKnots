import test from 'node:test';
import assert from 'node:assert/strict';
import { createIndexedDbCoreRecordCache } from '../src/v3/indexeddb-core-cache.js';
import { localForageHarness } from './helpers/indexeddb-harness.mjs';
import { createSettingsStore, SETTINGS_ID } from '../src/settings.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';

const witness = { generationId: 'generation', revision: 1, headCheckpointId: 'checkpoint' };
const scope = 'b'.repeat(64);
const rows = [{ recordId: 'v3-floor-a', envelope: { generationId: 'g', revision: 1, data: { id: 'a', recordType: 'floor' } } }];
const refs = { floor: ['v3-floor-a'] };
function setup(t, platform, count, maxBytes = 20000) {
  mockWindowsTt(t).navigator.userAgentData = { platform };
  const h = localForageHarness();
  h.data.set('g:core-directory-v1', { format: 'qqj-v3-core-cache-1-directory-1' });
  for (let i = 0; i < count; i++) {
    const cacheKey = 'r:old:' + i;
    h.data.set(cacheKey, { id: i });
    h.data.set('s:' + cacheKey, { cacheKey, bytes: 100, kind: 'record', createdAt: i });
  }
  h.data.set('b:core-cache', { format: 'qqj-v3-core-cache-1', estimatedBytes: count * 100 });
  const cache = createIndexedDbCoreRecordCache({ localForage: h.localForage, indexedDBProvider: () => h.indexedDB,
    keyRangeProvider: () => h.keyRange, maxBytes, ioTimeoutMs: 50 });
  return { h, cache };
}
const checkBudget = h => assert.equal(h.data.get('b:core-cache').estimatedBytes,
  [...h.data].reduce((n, [k,v]) => k.startsWith('s:') ? n + v.bytes : n, 0));

for (const platform of ['Android','Windows']) {
  test(platform + ' TT 预算超额分批清理与发布共用维护任务，预算与记录一致', async t => {
    const { h, cache } = setup(t, platform, 1030);
    const published = await Promise.all([cache.maintain(), cache.maintain(), cache.publish(scope, witness, rows, refs)]);
    assert.deepEqual(published, [true, true, true]);
    assert.ok(await cache.readManifest(scope, witness));
    assert.ok(cache.getStats().estimatedBytes <= 20000);
    assert.ok(h.transactions.filter(tx => tx.pageSize).length >= 5);
    const deletes = h.transactions.filter(tx => tx.mode === 'readwrite' && tx.gets.includes('s:r:old:0'));
    assert.equal(deletes.length, 1);
    assert.ok(deletes[0].gets.length <= 65);
    assert.equal(h.data.has('r:old:1029'), true);
    assert.equal(h.data.has('r:old:0'), false);
    checkBudget(h);
  });

  test(platform + ' TT 缓存目录超时，本轮让行，冷却后的下次清单读取恢复', async t => {
    const { h, cache } = setup(t, platform, 0);
    const create = h.localForage.createInstance;
    let times = 0;
    h.localForage.createInstance = cfg => {
      const db = create(cfg), get = db.getItem;
      db.getItem = k => k.startsWith('d:') && times++ === 0 ? new Promise(() => {}) : get(k);
      return db;
    };
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    assert.equal(await cache.publish(scope, witness, rows, refs), false);
    assert.equal(cache.getStats().firstFailure.phase, 'publish-directory-read');
    assert.equal(cache.getStats().available, false);
    assert.equal(await cache.readManifest(scope, witness), false);
    clock.mock.mockImplementation(() => now + 6000);
    assert.equal(await cache.readManifest(scope, witness), null);
    assert.equal(cache.getStats().available, true);
    assert.equal(await cache.publish(scope, witness, rows, refs), true);
    assert.ok(await cache.readManifest(scope, witness));
    checkBudget(h);
  });
}

test('TT 预算清理写入失败回滚余额，后续维护继续且不误清正式记录', async t => {
  const { h, cache } = setup(t, 'Windows', 400);
  h.failNextPut(new Error('rollback'), 'b:core-cache');
  await cache.maintain();
  assert.equal(h.data.has('r:old:0'), true);
  assert.equal(cache.getStats().evictedRecords, 0);
  assert.equal(cache.getStats().lastFailure.phase, 'eviction-batch');
  checkBudget(h);
  await cache.maintain();
  assert.equal(cache.getStats().estimatedBytes, 20000);
  assert.equal(cache.getStats().evictedRecords, 200);
  assert.equal(h.data.has('r:old:0'), false);
  checkBudget(h);
});

test('TT 高频开关检查不遍历日历，关闭、替换设置和未初始化仍读取当前值', t => {
  mockWindowsTt(t);
  const extensionSettings = {};
  const settings = createSettingsStore({ extensionSettings });
  const current = settings.get();
  current.pluginEnabled = true;
  let reads = 0;
  Object.defineProperty(current, 'storyCalendars', { configurable: true, get() { reads++; return {}; }, set() {} });
  assert.equal(settings.isEnabled(), true);
  current.pluginEnabled = false;
  assert.equal(settings.isEnabled(), false);
  assert.equal(reads, 0);
  extensionSettings[SETTINGS_ID] = { pluginEnabled: true };
  assert.equal(settings.isEnabled(), true);
  delete extensionSettings[SETTINGS_ID];
  assert.equal(settings.isEnabled(), settings.get().pluginEnabled !== false);
});
