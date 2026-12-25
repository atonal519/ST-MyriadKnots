import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createTauriBackendFetch } from '../src/tauri-backend.js';
import { createBackendClient } from '../src/backend-client.js';
import { API_BASE } from '../src/constants.js';
import { inheritChat, selectChat, selectedChat, selectedCollection } from '../src/solo-target.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { DATA, EXPIRY } from '../src/tt-pages.js';

const chat = '12345678-1234-4123-8123-123456789012';
const other = '21345678-1234-4123-8123-123456789012';
const orphan = '31345678-1234-4123-8123-123456789012';
const time = '2026-12-22T00:00:00.000Z';
const root = chatId => ({ schemaVersion: 3, recordType: 'root', id: 'root', chatId, narrativeGeneration: chatId,
  status: 'ready', capabilities: { foundationReady: true, memoryReady: true, cseReady: true, recallReady: false },
  headCheckpointId: chatId, sourceSnapshotFingerprint: null, stableBoundary: { assistantSeq: 0, floorId: null, canonicalFingerprint: null },
  baselineId: null, activeRunId: null, indexManifest: { floor: [], entity: [], event: [], claim: [], knowledge: [], episode: [], thread: [], state: [], anchor: [], reverseRef: [] },
  activeStateRefs: [], activeThreadRefs: [], createdAt: time, updatedAt: time, recordStatus: 'active', supersedes: null });
const current = { chatId: chat, characterLocator: '甲.png', hostChatId: '现在' };
const c = id => 'chat-' + id;
const item = i => 'v3-time-batch-' + i.toString(16).padStart(32, '0');
const payload = (id, i) => ({ schemaVersion: 1, chatId: id, id: item(i), text: '故事' + i });
const addr = o => [o.namespace, o.table, o.key].join('/');
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sorted(value[k])])) : value;

// The manual migration suite seeds the exact loose layout of studio.9.
async function fixture(count = 40, writePages = false) {
  const files = new Map(), names = new Map([['现在', chat], ['已经改名', other]]);
  const groups = [];
  const stats = { reads: 0, writes: 0, deletes: 0 };
  const store = {
    async listTables({ namespace }) { return [...new Set([...files.keys()].filter(k => k.startsWith(namespace + '/')).map(k => k.split('/')[1]))]; },
    async listKeys(o) { return [...files.keys()].filter(k => k.startsWith(addr({ ...o, key: '' }))).map(k => k.split('/')[2]); },
    async tryGetJson(o) { stats.reads++; return files.has(addr(o)) ? { found: true, value: structuredClone(files.get(addr(o))) } : { found: false }; },
    async setJson(o) { stats.writes++; files.set(addr(o), sorted(o.value)); },
    async deleteJson(o) { stats.deletes++; assert.ok(files.delete(addr(o))); },
  };
  const characters = [{ avatar: '甲.png' }];
  const globalRef = { crypto, SillyTavern: { getContext: () => ({ characters }) },
    fetch: async (path, init) => {
      assert.equal(init.method, 'POST');
      if (path === '/api/characters/all') return Response.json(characters);
      if (path === '/api/groups/all') return Response.json(groups);
      assert.equal(path, '/api/characters/chats');
      assert.deepEqual(JSON.parse(init.body), { avatar_url: '甲.png', simple: true });
      return Response.json([...names.keys()].map(file_id => ({ file_id, file_name: file_id + '.jsonl' })));
    },
    __TAURITAVERN__: { api: { extension: { store }, chat: { open({ characterId, fileName, kind, chatId }) {
      if (kind === 'character') assert.equal(characterId, '甲');
      return { metadata: { get: async () => ({ qianqianjie: { schemaVersion: 2, chatId: names.get(fileName) ?? chatId } }) } };
    } } } } };
  const fetchImpl = createTauriBackendFetch({ globalRef, writePages });
  const client = createBackendClient({ fetchImpl });
  await client.health();
  for (const id of [chat, other, orphan]) await client.put(c(id), 'v3-root', root(id), 0);
  for (let start = 0; start < count; start += 64) {
    const inputs = Array.from({ length: Math.min(64, count - start) }, (_, j) => ({
      recordId: item(start + j), expectedRevision: 0, data: payload(orphan, start + j) }));
    await client.putMany(c(orphan), inputs);
  }
  const run = (action = 'scan', selected = [], extra = {}) => fetchImpl.maintenance(action, { current, selected, check() {}, ...extra });
  return { client, store, files, names, groups, globalRef, run, stats, fetchImpl };
}

async function resetFixture(count = 8, packed = true) {
  const f = await fixture(count, packed);
  const deleted = [];
  f.store.listBlobKeys = async () => [];
  f.store.deleteTable = async target => {
    deleted.push(target);
    for (const key of await f.store.listKeys(target)) f.files.delete(addr({ ...target, key }));
  };
  const reset = (confirmReset = () => true, options = {}) => f.run('reset', [], { current: null, confirmReset, ...options });
  return { ...f, reset, deleted };
}

test('TT 重置仅清理千千结的聊天、绑定、到期表和专属进度，读回为空且允许重新拉取', async () => {
  const f = await resetFixture(64);
  await f.client.remove(c(orphan), item(1), 1);
  await f.client.put('chat-identity-bindings', 'binding-' + orphan, { chatId: orphan }, 0);
  await f.client.put(c(chat), 'qqj-vector-index', { recordType: 'vectorCache', chatId: chat }, 0);
  f.files.set('qqj-trash-gc-maintenance-v1/maintenance/trash-gc', { version: 1 });
  const count = f.files.size;
  const keep = new Map(['tt-sync/pairing/phone', 'tt-sync/pairing/laptop', 'settings/extension/qianqianjie',
    'qqj-trash-gc-maintenance-v1/maintenance/other', 'another-plugin/table/item',
    DATA + '-other/table/key', EXPIRY + '/other/key'].map(k => [k, { keep: k }]));
  for (const [k, v] of keep) f.files.set(k, v);
  const before = structuredClone(f.files), steps = [];
  await f.client.list(c(orphan));
  const result = await f.reset(info => {
    steps.push(info.step);
    assert.equal(info.files, count);
    assert.equal(info.chats, 3);
    assert.deepEqual(f.files, before);
    return true;
  });
  assert.deepEqual(steps, [1, 2]);
  assert.deepEqual(result, { cleared: count });
  assert.equal(f.deleted.length, 5);
  assert.deepEqual(f.files, keep);
  assert.deepEqual(await f.client.list(c(orphan)), []);
  assert.deepEqual(await f.reset(() => assert.fail()), { cleared: 0 });
  for (const [k, v] of before) f.files.set(k, v);
  assert.equal((await f.client.get(c(orphan), item(2))).data.text, '故事2');
});

// Other BaiNiao clients may legitimately share the outer TT namespace.
async function addSharedRecord(f, namespace, collection, recordId) {
  const hash = value => 'r-' + createHash('sha256').update(value).digest('hex');
  const table = hash(JSON.stringify([namespace, collection]));
  const path = addr({ namespace: DATA, table, key: hash(recordId) });
  const slot = { format: 'qqj-tt-record-v1', namespace, collection, recordId, current: null, trash: [] };
  f.files.set(path, { format: 'qqj-tt-json-v2', serialized: JSON.stringify(slot) });
  return { path, table, slot };
}

test('TT 重置跳过共享目录的设置和诊断表，计数准确且再次重置不删除保留项', async () => {
  const f = await resetFixture(48);
  const files = f.files.size;
  const keep = new Map();
  for (const args of [['example-client', 'settings', 'api'], ['example-client', 'diagnostics-development', 'recent'],
    ['example-client', c(chat), 'v3-root'], ['qianqianjie', 'private-diagnostics', 'recall-live-0']]) {
    const { path } = await addSharedRecord(f, ...args);
    keep.set(path, structuredClone(f.files.get(path)));
  }
  const before = structuredClone(f.files);
  const calls = [];
  const result = await f.reset(info => {
    assert.deepEqual(f.files, before);
    assert.equal(info.files, files);
    assert.equal(info.chats, 3);
    assert.equal(info.preserved, keep.size);
    calls.push(info.step);
    return true;
  });
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(result, { cleared: files, preserved: keep.size });
  assert.deepEqual(f.files, keep);
  assert.deepEqual(await f.reset(() => assert.fail()), { cleared: 0, preserved: keep.size });
  assert.deepEqual(f.files, keep);
});

test('TT 重置拒绝伪造的跨命名空间记录、地址冲突以及无效聊天身份', async () => {
  for (const mode of ['namespace', 'recordId', 'chat', 'moved']) {
    const f = await resetFixture();
    const { path, slot } = mode === 'chat'
      ? await addSharedRecord(f, 'qianqianjie', 'chat-bad', 'v3-root')
      : await addSharedRecord(f, 'example-client', 'settings', 'api');
    if (mode === 'moved') f.files.set(f.files.keys().next().value, f.files.get(path));
    if (mode === 'namespace' || mode === 'recordId') {
      slot[mode] = 'changed';
      f.files.get(path).serialized = JSON.stringify(slot);
    }
    await assert.rejects(f.reset(() => assert.fail()), { code: 'QQJ_TT_RESET_UNVERIFIED' });
    assert.equal(f.deleted.length, 0);
  }
});

test('TT 重置禁止聊天内调用、无确认、取消任一步、缺接口和未知文件，先核完整范围再删除', async () => {
  const f = await resetFixture();
  const original = structuredClone(f.files);
  await assert.rejects(f.run('reset', [], { confirmReset: () => true }));
  await assert.rejects(f.run('reset', [], { current: null }));
  for (const cancel of [1, 2]) {
    const calls = [];
    assert.deepEqual(await f.reset(({ step }) => { calls.push(step); return step === cancel ? 'true' : true; }), { cancelled: true });
    assert.equal(calls.length, cancel);
  }
  const fn = f.store.deleteTable;
  f.store.deleteTable = undefined;
  await assert.rejects(f.reset(), { code: 'QQJ_TT_RESET_UNSUPPORTED' });
  f.store.deleteTable = fn;
  f.store.listBlobKeys = async o => o.namespace === EXPIRY ? ['other'] : [];
  await assert.rejects(f.reset(), { code: 'QQJ_TT_RESET_UNVERIFIED' });
  f.store.listBlobKeys = async () => [];
  const path = f.files.keys().next().value;
  for (const bad of [path.slice(0, path.lastIndexOf('/')) + '/foreign', path.replace(/r-[a-f0-9]{64}/, 'r-' + '0'.repeat(64))]) {
    f.files.set(bad, f.files.get(path));
    await assert.rejects(f.reset());
    f.files.delete(bad);
  }
  assert.equal(f.deleted.length, 0);
  assert.deepEqual(f.files, original);
});

test('TT 重置确认期间新增文件、根修订变化、切换宿主或离开首页均停止', async () => {
  for (const change of ['keys', 'root', 'store', 'leave']) {
    const f = await resetFixture(2, false);
    let home = true;
    await assert.rejects(f.reset(async ({ step }) => {
      if (step === 2) {
        if (change === 'keys') await f.client.put(c(other), item(10), payload(other, 10), 0);
        if (change === 'root') await f.client.put(c(chat), 'v3-root', root(chat), 1);
        if (change === 'store') f.globalRef.__TAURITAVERN__.api.extension.store = { ...f.store };
        if (change === 'leave') home = false;
      }
      return true;
    }, { check() { assert.ok(home); } }));
    assert.equal(f.deleted.length, 0);
  }
});

test('TT 重置部分失败和静默未删除必须提示未完成，可从余下表重试', async () => {
  for (const silent of [false, true]) {
    const f = await resetFixture();
    const drop = f.store.deleteTable;
    f.store.deleteTable = async target => {
      if (f.deleted.length !== 1) return drop(target);
      if (!silent) throw Error('IO');
    };
    await assert.rejects(f.reset(), { code: 'QQJ_TT_RESET_INCOMPLETE' });
    assert.equal(f.deleted.length, 1);
    f.store.deleteTable = drop;
    assert.ok((await f.reset()).cleared > 0);
    assert.equal(f.files.size, 0);
  }
});

test('TT 重置首页能统计但根文件无法读取时，改用同表散文件或合并页核实归属', async () => {
  for (const packed of [false, true]) {
    const f = await resetFixture(16, packed);
    const path = [...f.files.keys()][2];
    const get = f.store.tryGetJson;
    f.store.tryGetJson = async o => {
      if (addr(o) === path) throw new Error('TT JSON read failed');
      return get(o);
    };
    assert.equal((await f.run('scan', [], { current: null, summaryOnly: true })).files, f.files.size);
    const before = structuredClone(f.files), calls = [];
    const result = await f.reset(({ step, recovered }) => {
      calls.push(step);
      assert.equal(recovered, 1);
      assert.deepEqual(f.files, before);
      return true;
    });
    assert.deepEqual(calls, [1, 2]);
    assert.equal(result.cleared, before.size);
    assert.equal(f.files.size, 0);
  }
});

test('TT 重置不依赖清理进度 JSON 可读性，仅删除专属键', async () => {
  const f = await resetFixture();
  const gc = 'qqj-trash-gc-maintenance-v1/maintenance/';
  f.files.set(gc + 'trash-gc', null);
  f.files.set(gc + 'preserve', { intact: true });
  const get = f.store.tryGetJson;
  f.store.tryGetJson = async o => {
    if (o.key === 'trash-gc') throw Error('bad checkpoint');
    return get(o);
  };
  await f.reset();
  assert.deepEqual([...f.files], [[gc + 'preserve', { intact: true }]]);
});

test('TT 重置损坏记录不能掩盖归属冲突，确认时根恢复也要停止', async () => {
  for (const reason of ['mismatch', 'changed', 'unknown']) {
    const f = await resetFixture(12, false);
    const [first, , root] = [...f.files.keys()];
    const old = f.files.get(root);
    if (reason === 'unknown') f.names.delete('现在');
    const path = reason === 'unknown' ? first : root;
    f.files.set(path, reason === 'mismatch' ? f.files.get(first) : { format: 'qqj-tt-json-v2', serialized: '{' });
    let prompts = 0;
    await assert.rejects(f.reset(({ step }) => {
      prompts++;
      if (step === 2) f.files.set(root, old);
      return true;
    }), { code: 'QQJ_TT_RESET_' + ({ mismatch: 'UNVERIFIED', changed: 'CHANGED', unknown: 'OWNER' })[reason] });
    assert.equal(prompts, reason === 'changed' ? 2 : 0);
    assert.equal(f.deleted.length, 0);
  }
});

test('TT 重置仅剩损坏根时须匹配 TT 元数据，二次确认后重新取证，健康表不枚举聊天', async () => {
  for (const mode of ['healthy', 'confirmed', 'changed']) {
    const f = await resetFixture();
    const root = f.files.keys().next().value;
    if (mode !== 'healthy') f.files.set(root, { format: 'qqj-tt-json-v2', serialized: '{' });
    let scans = 0;
    const fetch = f.globalRef.fetch;
    f.globalRef.fetch = (...args) => {
      if (args[0] === '/api/characters/all') scans++;
      return fetch(...args);
    };
    const result = f.reset(({ step, recovered }) => {
      assert.equal(recovered, mode === 'healthy' ? 0 : 1);
      if (step === 2 && mode === 'changed') f.names.delete('现在');
      return true;
    });
    if (mode === 'changed') {
      await assert.rejects(result, { code: 'QQJ_TT_RESET_OWNER' });
      assert.equal(f.deleted.length, 0);
    } else assert.ok((await result).cleared > 0);
    assert.equal(scans, mode === 'healthy' ? 0 : 2);
  }
});

test('TT 重置每一步读取失败均返回具体位置，错误不携带路径或聊天内容', async () => {
  for (const [method, code] of [['listKeys', 'KEYS'], ['listTables', 'TABLES'], ['listBlobKeys', 'BLOBS'], ['tryGetJson', 'OWNER']]) {
    const f = await resetFixture();
    f.store[method] = async () => { throw Error('private path'); };
    await assert.rejects(f.reset(), error => error.code === 'QQJ_TT_RESET_' + code && !error.message.includes('private'));
    assert.equal(f.deleted.length, 0);
  }
  const f = await resetFixture();
  await assert.rejects(f.reset(() => { throw Error('dialog'); }), { code: 'QQJ_TT_RESET_DIALOG' });
  assert.equal(f.deleted.length, 0);
});

test('TT 重置大目录按表读取归属，避免逐文件打开或删除', async t => {
  const f = await resetFixture(0, false);
  const first = f.files.keys().next().value;
  const prefix = first.slice(0, first.lastIndexOf('/') + 1);
  for (let i = 0; i < 135000; i++) f.files.set(prefix + 'r-' + i.toString(16).padStart(64, '0'), null);
  const before = f.stats.reads, start = performance.now();
  assert.equal((await f.reset()).cleared, 135003);
  t.diagnostic(JSON.stringify({ files: 135003, ms: Math.round(performance.now() - start), reads: f.stats.reads - before, dropped: f.deleted.length }));
  assert.equal(f.stats.reads - before, 6);
  assert.equal(f.deleted.length, 3);
  assert.equal(f.stats.deletes, 0);
});

test('Android TT 手机选择独立于 Windows，切换聊天不串用，浏览器和不可写环境不启用', t => {
  const host = mockWindowsTt(t);
  assert.ok(selectChat(chat));
  host.navigator.platform = 'Linux armv8l';
  host.navigator.userAgent = 'Mozilla/5.0 (Linux; Android 14; wv) Mobile';
  assert.equal(selectedChat(), null);
  assert.ok(selectChat(orphan));
  assert.equal(selectedCollection(c(orphan)), true);
  assert.equal(selectedCollection(c(chat)), false);
  host.navigator.userAgent = '';
  host.navigator.userAgentData = { platform: 'Android' };
  assert.equal(selectedChat(), orphan);
  assert.ok(selectChat(other));
  assert.equal(selectedCollection(c(orphan)), false);
  assert.equal(selectedCollection(c(other)), true);
  assert.ok(selectChat(null));
  assert.equal(selectedChat(), null);
  host.navigator.userAgentData.platform = 'Windows';
  assert.equal(selectedChat(), chat);
  host.navigator.userAgentData.platform = 'Android';
  host.localStorage.setItem = () => { throw Error('storage denied'); };
  assert.equal(selectChat(chat), false);
  assert.equal(selectedChat(), null);
  host.navigator.userAgentData.platform = 'Windows';
  delete host.__TAURITAVERN__.api.extension.store;
  assert.equal(selectedChat(), null);
  assert.equal(selectChat(chat), false);
});

for (const platform of ['Windows', 'Android']) test(platform + ' TT 继承加速后按各自聊天核对，结果与未加速一致，错表仍拒收', async t => {
  mockWindowsTt(t).navigator.userAgentData = { platform };
  const f = await fixture(128, true);
  const home = { current: null };
  const before = structuredClone(f.files);
  const baseline = await f.run();
  const homeBaseline = await f.run('scan', [], home);
  assert.ok(baseline.verified && baseline.pages > 0);
  assert.deepEqual(baseline.rows.filter(row => row.selectable).map(row => row.id), [orphan]);
  assert.ok(selectChat(chat));
  assert.ok(inheritChat(chat, other));
  assert.deepEqual(await f.run(), baseline);
  assert.ok(inheritChat(other, orphan));
  const start = f.stats.reads;
  assert.deepEqual(await f.run(), baseline);
  assert.equal(f.stats.reads - start, f.files.size, '多个加速聊天仍只遍历一次物理文件');
  assert.deepEqual(await f.run('scan', [], home), homeBaseline);
  assert.deepEqual(f.files, before);

  // Two valid roots have the same logical key. Substituting the parent's
  // root in the child table must still fail the per-collection check.
  const roots = new Map([...f.files].flatMap(([path, value]) => {
    const slot = value.serialized && JSON.parse(value.serialized);
    return slot?.recordId === 'v3-root' ? [[slot.collection, path]] : [];
  }));
  assert.equal(roots.size, 3);
  f.files.set(roots.get(c(other)), f.files.get(roots.get(c(chat))));
  const writes = f.stats.writes;
  await assert.rejects(f.run(), /Invalid stored record/);
  assert.equal(f.stats.writes, writes);
  assert.equal(f.stats.deletes, 0);
});

for (const platform of ['Windows', 'Android']) test(`${platform} TT 单聊天加速只复用同批页面，首页整理结果和版本与关闭时一致`, async t => {
  const host = mockWindowsTt(t);
  host.navigator.userAgentData = { platform };
  assert.equal(selectedChat(), null);
  const f = await fixture(320);
  const original = structuredClone(f.files);
  const ids = Array.from({ length: 64 }, (_, i) => item((i * 73) % 311));
  const home = { current: null };
  const run = async () => {
    const result = await f.run('compact', [], home);
    const report = await f.run('scan', [], home);
    const rows = await f.client.getMany(c(orphan), ids);
    return { result, report, rows, files: structuredClone(f.files) };
  };
  const before = await run();
  assert.ok(before.result.reduced > 0 && before.report.usageOnly);
  f.files.clear();
  for (const [k, v] of original) f.files.set(k, v);
  assert.ok(selectChat(chat));
  assert.ok(selectChat(orphan));
  assert.equal(selectedCollection(c(chat)), false);
  assert.equal(selectedCollection(c(orphan)), true);
  assert.deepEqual(await run(), before);
  const data = { ...payload(orphan, 0), text: '本批结束后的新版本' };
  await f.client.put(c(orphan), item(0), data, 1);
  assert.deepEqual((await f.client.getMany(c(orphan), ids))[0].envelope.data, data);
  delete host.navigator.userAgentData;
  host.navigator.platform = 'Linux armv8l';
  assert.equal(selectedChat(), null);
  host.navigator.userAgentData = { platform };
  assert.ok(selectChat(null));
  assert.equal(selectedChat(), null);
});

test('Android TT 500 层合成聊天：按页复用批读，开关不修改记忆和检查点', async t => {
  const host = mockWindowsTt(t);
  host.navigator.platform = 'Linux armv8l';
  host.navigator.userAgent = 'Mozilla/5.0 (Linux; Android 13; wv)';
  const f = await fixture(0, true);
  const records = [];
  for (let i = 0; i < 500; i++) {
    for (const [prefix, recordType] of [['floor', 'floor'], ['floor-memory', 'floorMemory'], ['state-delta', 'stateDelta']]) {
      const id = prefix + '-' + i;
      records.push({ recordId: 'v3-' + prefix + '-' + id, expectedRevision: 0,
        data: { recordType, chatId: orphan, schemaVersion: 3, id, text: '合成数据'.repeat(recordType === 'floor' ? 256 : 48) } });
    }
  }
  for (let start = 0; start < records.length; start += 64) await f.client.putMany(c(orphan), records.slice(start, start + 64));
  await f.client.put(c(orphan), 'v3-checkpoint-head',
    { recordType: 'checkpoint', schemaVersion: 3, chatId: orphan, id: 'head', refs: records.map(r => r.recordId) }, 0);
  const before = structuredClone(f.files);
  const read = async enabled => {
    assert.ok(selectChat(enabled ? orphan : null));
    const cold = openAgain(f);
    const start = f.stats.reads;
    for (let i = 0; i < records.length; i += 64) {
      const batch = records.slice(i, i + 64);
      const result = await cold.client.getMany(c(orphan), batch.map(r => r.recordId));
      assert.deepEqual(result.map(row => row.envelope.data), batch.map(r => r.data));
    }
    return f.stats.reads - start;
  };
  const normal = await read(false), fast = await read(true);
  t.diagnostic(JSON.stringify({ androidFloors: 500, logical: records.length + 2, files: f.files.size - 2, normal, fast }));
  assert.ok(fast < normal);
  assert.deepEqual(f.files, before);
});

test('TT manual compaction shrinks physical entries, preserves revisions/order, restarts, CAS, trash and concurrent same-page PUTs', async t => {
  const f = await fixture(1024), before = f.files.size;
  const initialManifest = (await f.run()).manifest;
  const data = await f.client.list(c(orphan));
  assert.equal(data.length, 1025);
  const result = await f.run('compact');
  const report = await f.run();
  t.diagnostic('files ' + before + ' -> ' + f.files.size + ', manifest bytes ' + initialManifest + ' -> ' + report.manifest);
  assert.ok(report.manifest < initialManifest / 4);
  assert.equal(result.reduced, before - f.files.size);
  assert.ok(f.files.size < before / 3);
  const fetchImpl = createTauriBackendFetch({ globalRef: { ...f.globalRef, __TAURITAVERN__: { api: { extension: { store: { ...f.store } } } } } });
  const restarted = createBackendClient({ fetchImpl });
  f.stats.reads = 0;
  assert.deepEqual(await restarted.list(c(orphan)), data);
  assert.equal(f.stats.reads, f.files.size - 2, 'one read per physical file in the selected table');
  assert.equal((await f.run('compact')).reduced, 0);
  await assert.rejects(restarted.put(c(orphan), item(0), {}, 0), e => e.status === 409);
  const batch = Array.from({ length: 64 }, (_, i) => ({ recordId: item(i), data: { ...payload(orphan, i), edited: true }, expectedRevision: 1 }));
  await restarted.putMany(c(orphan), batch, { negotiate: true });
  const read = await restarted.getMany(c(orphan), batch.map(row => row.recordId));
  assert.ok(read.every(r => r.envelope.data.edited && r.envelope.revision === 2));
  const trash = await restarted.remove(c(orphan), item(2), 2);
  await assert.rejects(restarted.get(c(orphan), item(2)), e => e.status === 404);
  const restored = await fetchImpl(API_BASE + '/v1/trash/qianqianjie/' + trash.trashId + '/restore', { method: 'POST' });
  assert.ok(restored.ok);
  await restarted.removePermanent(c(orphan), item(2), 2);
  await assert.rejects(restarted.get(c(orphan), item(2)), e => e.status === 404);
  assert.equal((await restarted.get(c(orphan), item(3))).revision, 2);
});

test('TT scan is read-only, keeps current, renamed, grouped and rollback-linked chats; deletion is scoped and single use', async () => {
  const f = await fixture(128);
  await f.run('compact');
  const before = new Map(f.files);
  const report = await f.run();
  assert.deepEqual(f.files, before);
  assert.deepEqual(report.rows.filter(r => r.selectable).map(r => r.id), [orphan]);
  assert.equal(report.rows.find(r => r.id === orphan).count, 129);
  for (const id of [chat, other]) { await f.run(); await assert.rejects(f.run('delete', [id])); }
  f.groups.push({ chats: [orphan] });
  assert.ok(!(await f.run()).rows.some(r => r.selectable));
  f.groups.pop();
  await f.client.put(c(chat), 'self-use-memory-transfer-rollback-v1', { schemaVersion: 2, chatId: chat, previousChatId: orphan }, 0);
  assert.ok(!(await f.run()).rows.some(r => r.selectable));
  await f.client.removePermanent(c(chat), 'self-use-memory-transfer-rollback-v1', 1);
  await f.run();
  assert.equal((await f.run('delete', [orphan])).deleted, 1);
  await assert.rejects(f.run('delete', [orphan]));
  assert.equal(f.files.size, 2);
  for (const [key, value] of f.files) assert.deepEqual(value, before.get(key));
  assert.equal((await f.client.get(c(other), 'v3-root')).data.chatId, other);
  assert.deepEqual(await f.client.list(c(orphan)), []);
});

test('TT 首页快速统计近五万文件只列键，不读正文、不写入、不授权删除', async t => {
  const f = await fixture(40);
  await f.run();
  const before = { ...f.stats };
  const home = { current: null, summaryOnly: true };
  const snapshot = new Map(f.files);
  const summary = await f.run('scan', [orphan], home);
  assert.equal(summary.files, f.files.size);
  assert.ok(summary.summaryOnly && summary.usageOnly && !summary.verified);
  assert.deepEqual(summary.rows, []);
  assert.deepEqual(f.stats, before);
  await assert.rejects(f.run('delete', [orphan]));
  assert.deepEqual(f.files, snapshot);
  const native = f.store;
  const keys = Array.from({ length: 48727 }, (_, i) => i < 37128
    ? 'p-' + i.toString(16).padStart(4, '0') : item(i).replace('v3-time-batch-', 'r-') + '0'.repeat(32));
  native.listTables = async () => ['r-' + '1'.repeat(64)];
  native.listKeys = async o => o.namespace === DATA ? keys : ['complete'];
  const start = performance.now();
  const result = await f.run('scan', [], home);
  t.diagnostic(JSON.stringify({ files: result.files, ms: Math.round(performance.now() - start), nativeRecordReads: f.stats.reads - before.reads }));
  assert.deepEqual([result.files, result.pages, result.expiryFiles], [48728, 37128, 1]);
  assert.ok(result.manifest > 9 * 1048576 && result.manifest < 10 * 1048576);
  assert.deepEqual(f.stats, before);
  let stopped = false;
  await assert.rejects(f.run('scan', [], { ...home, onProgress() { stopped = true; },
    check() { if (stopped) throw new Error('stop'); } }), /stop/);
});

test('TT 首页真实整理与冷读全部记忆，仅统计占用且不能沿用旧聊天的删除预览', async () => {
  const f = await fixture(320);
  const before = await f.client.list(c(orphan));
  const live = await f.client.get(c(chat), 'v3-root');
  const home = { current: null };
  assert.equal((await f.run()).rows.find(row => row.id === orphan).selectable, true);
  const request = f.globalRef.fetch;
  f.globalRef.fetch = () => assert.fail('home scan should not open the chat directory');
  const preview = await f.run('scan', [], home);
  assert.equal(preview.usageOnly, true);
  assert.equal(preview.verified, false);
  assert.ok(preview.rows.every(row => !row.selectable));
  assert.equal(f.stats.deletes, 0);
  await assert.rejects(f.run('delete', [orphan], home));
  await assert.rejects(f.run('delete', [orphan]));
  const packed = await f.run('compact', [], home);
  assert.ok(packed.reduced > 0);
  const after = await f.run('scan', [], home);
  assert.equal(preview.files - after.files, packed.reduced);
  const cold = openAgain(f).client;
  assert.deepEqual(await cold.list(c(orphan)), before);
  assert.deepEqual(await cold.get(c(chat), 'v3-root'), live);
  f.globalRef.fetch = request;
  assert.equal((await f.run()).rows.find(row => row.id === chat).selectable, false);
});

test('TT identity failure, restored chat, stale data, cancelled delete and invalid metadata fail closed', async () => {
  const f = await fixture();
  const before = new Map(f.files);
  await f.run();
  f.names.set('恢复', orphan);
  await assert.rejects(f.run('delete', [orphan]));
  f.names.set('恢复', 'unknown');
  const report = await f.run();
  assert.equal(report.verified, false);
  assert.ok(report.rows.every(r => !r.selectable));
  f.names.delete('恢复');
  await f.run();
  await assert.rejects(f.run('delete', [orphan], { check() { throw new Error('cancel'); } }));
  assert.deepEqual(f.files, before);
  await f.run();
  await f.client.put(c(orphan), item(0), payload(orphan, 0), 1);
  await assert.rejects(f.run('delete', [orphan]));
  assert.equal(f.stats.deletes, 0);
  f.globalRef.fetch = async () => new Response(null, { status: 503 });
  assert.equal((await f.run()).verified, false);
});

test('TT interruption after verified page write preserves data and retry can reconcile exact duplicates', async () => {
  const f = await fixture(120);
  const before = await f.client.list(c(orphan));
  const remove = f.store.deleteJson;
  f.store.deleteJson = async () => { throw new Error('suspended'); };
  await assert.rejects(f.run('compact'));
  assert.deepEqual(before, await f.client.list(c(orphan)));
  assert.equal((await f.run()).verified, false);
  f.store.deleteJson = remove;
  await f.run('compact');
  assert.deepEqual(before, await f.client.list(c(orphan)));
  assert.equal((await f.run()).verified, true);
  const page = [...f.files.keys()].find(k => k.includes('/p-'));
  f.files.get(page).rows[0][0] = 'bad';
  await assert.rejects(f.run());
});

for (const auto of [false, true]) test(`TT ${auto ? 'automatic' : 'manual'} expiry pointers expire safely and do not remove current generations`, async t => {
  const f = await fixture(80, auto);
  for (let i = 0; i < 80; i++) await f.client.remove(c(orphan), item(i), 1);
  await f.client.put(c(orphan), item(0), payload(orphan, 0), 0);
  if (!auto) await f.run('compact');
  const prefix = auto ? '/w-' : '/p-';
  assert.ok([...f.files.keys()].some(k => k.startsWith(EXPIRY) && k.includes(prefix)));
  assert.ok([...f.files.keys()].some(k => k.startsWith(DATA) && k.includes(prefix)));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 32 * 86400000);
  let cursor = null, deleted = 0;
  do {
    const result = await f.fetchImpl(API_BASE + '/v1/trash/qianqianjie/collect-expired', {
      method: 'POST', body: JSON.stringify({ scanId: 'sweep', limit: 32, cursor, expiryIndex: true }) });
    const page = await result.json(); assert.ok(result.ok); deleted += page.deleted;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(deleted, 80);
  assert.equal((await f.client.get(c(orphan), item(0))).revision, 1);
});

for (const auto of [false, true]) test(`TT ${auto ? 'automatic' : 'manual'} candidate deletion removes only matching expiry locators and protects a reused binding name`, async () => {
  const f = await fixture(65, auto);
  for (let i = 0; i < 65; i++) await f.client.remove(c(orphan), item(i), 1);
  await f.client.put(c(chat), item(99), payload(chat, 99), 0);
  await f.client.remove(c(chat), item(99), 1);
  const binding = { schemaVersion: 1, chatId: orphan, kind: 'qqj-chat-identity-binding', state: 'ready',
    sourceChatId: null, owner: { characterLocator: '甲.png', hostChatId: '已经改名', personaLocator: 'user.png' } };
  await f.client.put('chat-identity-bindings', 'binding-' + orphan, binding, 0);
  assert.ok(!(await f.run()).rows.some(row => row.selectable));
  binding.owner.hostChatId = '旧档';
  await f.client.put('chat-identity-bindings', 'binding-' + orphan, binding, 1);
  if (!auto) await f.run('compact');
  const live = await f.client.get(c(chat), 'v3-root');
  assert.equal((await f.run()).rows.find(row => row.id === orphan).name, '旧档');
  await f.run('delete', [orphan]);
  assert.deepEqual(await openAgain(f).client.get(c(chat), 'v3-root'), live);
  assert.equal([...f.files.keys()].filter(k => k.startsWith(EXPIRY)).length, 1);
  const trash = await (await f.fetchImpl(API_BASE + '/v1/trash/qianqianjie')).json();
  assert.deepEqual(trash.map(row => row.collection), [c(chat)]);
  await assert.rejects(f.client.get('chat-identity-bindings', 'binding-' + orphan), e => e.status === 404);
});

test('TT bad page readback retains all loose originals and a conflicting duplicate blocks access', async () => {
  const f = await fixture(90);
  const originals = new Map(f.files);
  const write = f.store.setJson;
  f.store.setJson = async o => {
    await write(o);
    f.files.get(addr(o)).rows[0][1].serialized += ' ';
  };
  await assert.rejects(f.run('compact'));
  assert.equal(f.stats.deletes, 0);
  for (const [key, value] of originals) assert.deepEqual(f.files.get(key), value);
  await assert.rejects(f.client.list(c(orphan)));
  assert.equal((await f.run()).verified, false);
});

test('TT 4609-row storage and v2 plan entry size regression, no payload changes', async t => {
  const f = await fixture(4608);
  const before = await f.run();
  const row = report => report.rows.find(item => item.id === orphan);
  const saved = await f.client.get(c(orphan), item(3333));
  await f.run('compact');
  const after = await f.run();
  assert.equal(row(before).count, 4609);
  assert.equal(row(after).count, 4609);
  assert.deepEqual(await f.client.get(c(orphan), item(3333)), saved);
  assert.ok(row(after).entryBytes < row(before).entryBytes / 10);
  t.diagnostic(JSON.stringify([before, after].map(report => ({ files: row(report).files, entryBytes: row(report).entryBytes }))));
});

const openAgain = f => {
  const globalRef = { ...f.globalRef, __TAURITAVERN__: { api: { ...f.globalRef.__TAURITAVERN__.api, extension: { store: { ...f.store } } } } };
  const fetchImpl = createTauriBackendFetch({ globalRef });
  return { client: createBackendClient({ fetchImpl }), fetchImpl };
};
const inputs = (start, count) => Array.from({ length: count }, (_, n) => ({
  recordId: item(start + n), data: payload(orphan, start + n), expectedRevision: 0,
}));

function replayCopies(f, namespace = DATA) {
  const copies = [];
  for (const [page, data] of [...f.files]) {
    if (!page.startsWith(namespace + '/') || !data.rows) continue;
    for (const [key, value] of data.rows) {
      const path = page.slice(0, page.lastIndexOf('/') + 1) + key;
      f.files.set(path, structuredClone(value));
      copies.push({ page, path, key });
    }
  }
  return copies;
}

for (const auto of [false, true]) test('TT duplicate replay preserves every live record, trash and page ' + auto, async t => {
  const f = await fixture(256, auto);
  for (let i = 0; i < 64; i++) await f.client.put(c(chat), item(i), payload(chat, i), 0);
  for (let i = 0; i < 32; i++) await f.client.remove(c(chat), item(i), 1);
  if (!auto) await f.run('compact');
  const saved = structuredClone(f.files), before = await f.client.list(c(chat));
  const copies = replayCopies(f), locators = replayCopies(f, EXPIRY);
  assert.ok(copies.length > 250 && locators.length > 0);
  const writes = f.stats.writes, reads = f.stats.reads;
  const report = await f.run('dedupe', [], { current: null });
  assert.deepEqual(report, { removed: copies.length + locators.length, conflicts: 0, skipped: 0 });
  t.diagnostic(JSON.stringify({ removed: report.removed, reads: f.stats.reads - reads, writes: f.stats.writes - writes }));
  assert.equal(f.stats.writes, writes);
  assert.deepEqual(f.files, saved);
  const rescan = f.stats.reads;
  assert.equal((await f.run('dedupe')).removed, 0);
  assert.ok(f.stats.reads - rescan < 15);
  const cold = openAgain(f);
  assert.deepEqual(await cold.client.list(c(chat)), before);
  const trash = await (await cold.fetchImpl(API_BASE + '/v1/trash/qianqianjie')).json();
  assert.equal(trash.length, 32);
});

test('TT duplicate pass leaves vector manifest standalone and the exact shard readable after restart', async () => {
  const f = await fixture(0, true);
  const id = 'qqj-vector-shard-' + 'a'.repeat(40);
  const row = { schemaVersion: 1, recordType: 'vectorCache', chatId: chat, narrativeGeneration: chat, modelKey: 'mock' };
  const shard = await f.client.put(c(chat), id, { ...row, rows: [[0.1, 0.2]] }, 0);
  const manifest = await f.client.put(c(chat), 'qqj-vector-index', { ...row, shards: [id] }, 0);
  const before = structuredClone(f.files);
  assert.equal(replayCopies(f).length, 1);
  assert.equal((await f.run('dedupe')).removed, 1);
  assert.deepEqual(f.files, before);
  const cold = openAgain(f).client;
  assert.deepEqual(await cold.get(c(chat), id), shard);
  assert.deepEqual(await cold.get(c(chat), 'qqj-vector-index'), manifest);
});

test('TT duplicate conflicts preserve newer, older, mismatched identity and trash copies', async () => {
  const f = await fixture(12, true);
  const copies = replayCopies(f);
  const changes = [s => s.current.revision++, s => s.current.data.text += '改动',
    s => s.current.generationId = crypto.randomUUID(), s => s.collection = c(chat),
    s => s.trash.push({ changed: true }), s => s.current.revision--];
  for (const [i, change] of changes.entries()) {
    const value = f.files.get(copies[i].path);
    const slot = JSON.parse(value.serialized); change(slot); value.serialized = JSON.stringify(slot);
  }
  const before = structuredClone(f.files);
  const report = await f.run('dedupe');
  assert.equal(report.conflicts, changes.length);
  for (const { path, page } of copies.slice(0, changes.length)) {
    assert.deepEqual(f.files.get(path), before.get(path));
    assert.deepEqual(f.files.get(page), before.get(page));
  }
  await assert.rejects(openAgain(f).client.list(c(orphan)));
});

test('TT duplicate verification refuses ambiguous, forged, damaged or concurrently changed copies', async () => {
  for (const fault of ['ambiguous', 'foreign', 'damaged', 'loose changed', 'page changed', 'missing root', 'changed store']) {
    const f = await fixture(1, true);
    const [{ page, path, key }] = replayCopies(f);
    const value = f.files.get(page);
    if (fault === 'ambiguous') {
      const name = 'p-' + key[2];
      f.files.set(page.slice(0, page.lastIndexOf('/') + 1) + name, { ...value, key: name });
    }
    if (fault === 'foreign') {
      const slot = JSON.parse(value.rows[0][1].serialized); slot.collection = c(chat);
      value.rows[0][1].serialized = f.files.get(path).serialized = JSON.stringify(slot);
    }
    if (fault === 'damaged') value.table = 'broken';
    if (fault === 'missing root') for (const [k, v] of f.files) {
      if (v.serialized && JSON.parse(v.serialized).recordId === 'v3-root') f.files.delete(k);
    }
    const read = f.store.tryGetJson;
    let singles = 0, pages = 0;
    f.store.tryGetJson = async o => {
      if (addr(o) === path && ++singles === 2) {
        if (fault === 'loose changed') f.files.get(path).serialized += ' ';
        if (fault === 'changed store') f.globalRef.__TAURITAVERN__.api.extension.store = { ...f.store };
      }
      if (addr(o) === page && ++pages === 3 && fault === 'page changed') value.rows[0][1].serialized += ' ';
      return read(o);
    };
    if (fault === 'changed store') await assert.rejects(f.run('dedupe'));
    else assert.equal((await f.run('dedupe')).removed, 0, fault);
    assert.equal(f.stats.deletes, 0, fault);
    assert.ok(f.files.has(page) && f.files.has(path));
  }
});

test('TT duplicate pass yields to user work, retry only drops remaining exact copies', async () => {
  const f = await fixture(32, true);
  const original = structuredClone(f.files);
  replayCopies(f);
  await assert.rejects(f.run('dedupe', [], { check() { if (f.stats.deletes > 0) throw Error('pause'); } }), /pause/);
  assert.equal(f.stats.deletes, 1);
  assert.equal((await f.run('dedupe')).removed, 31);
  assert.deepEqual(f.files, original);
});

test('TT write pages leave mixed studio.9 loose files and studio.10 pages byte-identical, including trash', async () => {
  const f = await fixture(180);
  await f.client.remove(c(orphan), item(12), 1);
  await f.run('compact');
  await f.client.put(c(orphan), item(200), payload(orphan, 200), 0);
  const existing = new Map([...f.files].map(([k, v]) => [k, JSON.stringify(v)]));
  const old = await f.client.list(c(orphan));
  const { client } = openAgain(f);
  await client.health();
  await client.put(c(orphan), item(201), payload(orphan, 201), 0);
  for (let start = 202; start < 1226; start += 64) {
    const rows = await client.putMany(c(orphan), inputs(start, 64));
    assert.ok(rows.every(row => row.status === 200));
  }
  assert.ok([...f.files.keys()].some(k => k.includes('/w-')));
  assert.ok([...existing.keys()].some(k => k.includes('/p-')));
  for (const [key, content] of existing) assert.equal(JSON.stringify(f.files.get(key)), content);
  const cold = openAgain(f);
  const records = new Map((await cold.client.list(c(orphan))).map(row => [row.recordId, row]));
  assert.equal(records.size, old.length + 1025);
  for (const row of old) assert.deepEqual(records.get(row.recordId), row);
  assert.equal((await cold.client.get(c(orphan), item(1225))).data.text, '故事1225');
  await assert.rejects(cold.client.put(c(orphan), item(0), {}, 0), e => e.status === 409);
  const trash = await (await cold.fetchImpl(API_BASE + '/v1/trash/qianqianjie')).json();
  assert.deepEqual(trash.map(r => r.recordId), [item(12)]);
});

test('TT automatic append, 4609 records without a manual sweep, batch coalescing and cold resume', async t => {
  const f = await fixture(4608, true);
  const report = await f.run();
  const row = report.rows.find(r => r.id === orphan);
  assert.equal(row.count, 4609);
  assert.ok(row.files < 461 && row.entryBytes < 111538);
  const writes = f.stats.writes - 2;
  t.diagnostic(JSON.stringify({ automatic: row.files, manifest: row.entryBytes, writes }));
  assert.ok(writes < 4609);
  const cold = openAgain(f);
  assert.deepEqual((await cold.client.list(c(orphan))).map(r => r.data).filter(r => r.recordType !== 'root'),
    inputs(0, 4608).map(i => i.data));
  assert.equal((await cold.client.get(c(orphan), item(4607))).revision, 1);
  for (const [key, page] of f.files) if (key.includes('/w-')) {
    assert.ok(page.rows.length <= 48 && Buffer.byteLength(JSON.stringify(page)) <= 192 * 1024);
  }
  assert.equal((await f.run('compact')).reduced, 0);
});

test('TT continuous single writes, hot root and large-record isolation, concurrent clients and expiry', async () => {
  const f = await fixture(0, true);
  const rootCopy = await f.client.get(c(orphan), 'v3-root');
  for (let i = 0; i < 280; i++) await f.client.put(c(orphan), item(i), payload(orphan, i), 0);
  assert.ok(f.files.size <= 23);
  assert.deepEqual(await f.client.get(c(orphan), 'v3-root'), rootCopy);
  const client2 = createBackendClient({ fetchImpl: createTauriBackendFetch({ globalRef: f.globalRef }) });
  await Promise.all(inputs(300, 24).map((r, i) => (i % 2 ? f.client : client2).put(c(orphan), r.recordId, r.data, 0)));
  const huge = { ...payload(orphan, 500), text: '长'.repeat(90000) };
  await f.client.put(c(orphan), item(500), huge, 0);
  assert.ok([...f.files.values()].some(v => v.serialized && JSON.parse(v.serialized).recordId === item(500)));
  for (let i = 0; i < 40; i++) await f.client.remove(c(orphan), item(i), 1);
  assert.ok([...f.files.keys()].filter(k => k.startsWith(EXPIRY)).length <= 4);
  const { client, fetchImpl } = openAgain(f);
  const deleted = await (await fetchImpl(API_BASE + '/v1/trash/qianqianjie')).json();
  assert.equal(deleted.length, 40);
  const restored = await fetchImpl(API_BASE + '/v1/trash/qianqianjie/' + deleted[0].trashId + '/restore', { method: 'POST' });
  assert.ok(restored.ok);
  assert.equal((await client.list(c(orphan))).length, 267);
  assert.deepEqual((await client.get(c(orphan), item(500))).data, huge);
  await client.removePermanent(c(orphan), item(100), 1);
  await assert.rejects(client.get(c(orphan), item(100)), e => e.status === 404);
  await client.put(c(orphan), item(100), payload(orphan, 100), 0);
  assert.equal((await client.get(c(orphan), item(100))).revision, 1);
});

test('TT failed page publish is not acknowledged, original rows remain, retry persists only misses', async () => {
  const f = await fixture(64, true);
  const prior = await f.client.list(c(orphan)), set = f.store.setJson;
  let failed = false;
  f.store.setJson = async o => {
    if (!failed && o.key.startsWith('w-')) { failed = true; throw new Error('disk full'); }
    return set(o);
  };
  const batch = inputs(64, 64);
  const first = await f.client.putMany(c(orphan), batch);
  assert.ok(first.some(r => r.status === 500) && first.some(r => r.status === 200));
  const stored = new Map((await f.client.list(c(orphan))).map(row => [row.recordId, row]));
  for (const row of prior) assert.deepEqual(stored.get(row.recordId), row);
  for (const row of first) assert.equal(stored.has(row.recordId), row.status === 200);
  const retry = await f.client.putMany(c(orphan), batch.filter((_, i) => first[i].status === 500));
  assert.ok(retry.every(r => r.status === 200));
  assert.equal((await openAgain(f).client.list(c(orphan))).length, 129);
});

test('TT interruption after native publish keeps previously acknowledged rows, retry sees the winner', async () => {
  const f = await fixture(90, true);
  const write = f.store.setJson;
  f.store.setJson = async o => { await write(o); throw new Error('late acknowledgement lost'); };
  await assert.rejects(f.client.put(c(orphan), item(91), payload(orphan, 91), 0));
  f.store.setJson = write;
  const cold = openAgain(f);
  assert.equal((await cold.client.list(c(orphan))).length, 92);
  await assert.rejects(cold.client.put(c(orphan), item(91), payload(orphan, 91), 0), e => e.status === 409);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(cold.client.put(c(orphan), item(92), payload(orphan, 92), 0, { signal: controller.signal }));
  await assert.rejects(cold.client.get(c(orphan), item(92)), e => e.status === 404);
});

test('ordinary ST and Luker keep their original HTTP write path and have no TT maintenance', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push([url, init.method, JSON.parse(init.body)]);
    return Response.json({ revision: 1, data: payload(chat, 1) });
  });
  for (const host of ['SillyTavern', 'Luker']) {
    const prior = globalThis[host];
    try {
      globalThis[host] = { getContext: () => ({}) };
      const client = createBackendClient();
      assert.equal(client.maintenance, undefined);
      await client.put(c(chat), item(1), payload(chat, 1), 0);
      assert.deepEqual(requests.at(-1), [API_BASE + '/v1/records/qianqianjie/' + c(chat) + '/' + item(1), 'PUT',
        { expectedRevision: 0, data: payload(chat, 1) }]);
    } finally { if (prior === undefined) delete globalThis[host]; else globalThis[host] = prior; }
  }
  assert.equal(requests.length, 2);
});

for (const conflict of [false, true]) test('TT 整理不把写入页已有的散文件再压到第二张页中，冲突=' + conflict, async () => {
  const f = await fixture(64, true);
  const copies = replayCopies(f);
  if (conflict) {
    const value = f.files.get(copies[0].path);
    const slot = JSON.parse(value.serialized);
    slot.current.data.text += '变更';
    value.serialized = JSON.stringify(slot);
  }
  const before = structuredClone(f.files);
  await f.run('compact');
  const cold = openAgain(f).client;
  if (!conflict) for (let i = 0; i < 64; i++) assert.deepEqual((await cold.get(c(orphan), item(i))).data, payload(orphan, i));
  assert.deepEqual(f.files, before);
});

test('TT 维护接受本档回声工作区，保留散文件并拒绝跨档归属', async () => {
  const f = await fixture(64);
  const key = 'v3-thread-echo-workspace';
  const workspace = { schemaVersion:1, kind:'qqj-' + key, chatId:orphan, chains:[], rejectedPairs:[] };
  await f.client.put(c(orphan), key, workspace, 0);
  await f.run('compact');
  assert.equal((await f.run()).rows.find(row => row.id === orphan)?.selectable, true);
  assert.ok([...f.files.values()].some(v => v.serialized && JSON.parse(v.serialized).recordId === key));
  await f.client.put(c(orphan), key, { ...workspace, chatId:chat }, 1);
  assert.ok(!(await f.run()).rows.some(row => row.selectable));
});
