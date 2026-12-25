import { unpackPage } from './codec.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { A, B, C, D, NOW, context, device, seed, graph, branch, editor, transfer } from './fixture.mjs';
import { BLOCKS, REF } from './adapter.mjs';
import { replicate, snapshot, storage, request } from './sync.mjs';
import { replayCurrentState } from '../../src/v3/cse-engine.js';
import { sha256 } from '../../src/identity.js';
import { DATA } from '../../src/tt-pages.js';
import { NAMESPACE } from '../../src/constants.js';
import { parseMemoryPackage } from '../../src/memory-transfer.js';

const immutable = files => new Map([...files].filter(([k]) => k.startsWith(BLOCKS + '/')));
const tablePath = async id => DATA + '/r-' + await sha256(JSON.stringify([NAMESPACE, 'chat-' + id])) + '/';
const ready = async (dev, raw) => {
  const g = await graph(dev.cold(), raw);
  assert.equal(g.status, 'ready');
  assert.equal(g.root.chatId, raw.chatMetadata.qianqianjie.chatId);
  for (const item of [...g.floors, ...g.floorMemories]) assert.equal(item.chatId, g.root.chatId);
  return g;
};
const full = async (n = 12, options) => {
  const dev = device();
  const a = await seed(dev, n, options);
  await dev.lab.prepare(A);
  return { dev, a };
};

test('旧版读取、单次转换和重复准备保留完整 JSON 顺序，原始副本无写入', async () => {
  const old = device(false), a = await seed(old, 95);
  const before = await ready(old, a);
  const dev = device(true, structuredClone(old.files));
  await dev.client.health();
  assert.equal(JSON.stringify(await graph(dev, a)), JSON.stringify(before));
  assert.ok(await dev.lab.prepare(A) > 0);
  const all = structuredClone(dev.files);
  assert.equal(await dev.lab.prepare(A), 0);
  assert.deepEqual(dev.files, all);
  assert.equal(JSON.stringify(await ready(dev, a)), JSON.stringify(before));
  assert.equal(immutable(old.files).size, 0);
  assert.equal(dev.transport.maintenance, undefined);
});

test('合并摘要跨分叉点、中间缺楼均不继承不完整摘要和对应状态，完整分支重放一致', async () => {
  const {dev, a} = await full(6, { aggregate: true });
  const base = await ready(dev, a);
  assert.equal(base.floorMemories[0].sourceFloorIds.length, 6);
  assert.ok(base.stateDeltas.length);
  for (const [id, options, length] of [[B, { cut: 3 }, 3], [C, { omit: [3] }, 5]]) {
    const raw = await branch(dev, a, id, options);
    const g = await ready(dev, raw);
    assert.equal(g.floors.length, length);
    assert.equal(g.floorMemories.length, 0);
    assert.equal(g.stateDeltas.length, 0);
    assert.equal(g.root.capabilities.memoryReady, false);
    assert.ok(!JSON.stringify(g).includes('后续情节'));
  }
  const g = await ready(dev, await branch(dev, a, D));
  assert.equal(g.floorMemories[0].sourceFloorIds.length, 6);
  const state = await replayCurrentState({ chatId: D, narrativeGeneration: g.root.narrativeGeneration, baselineId: g.baseline.id,
    floors: g.floors, floorMemories: g.floorMemories, stateDeltas: g.stateDeltas, now: NOW });
  assert.deepEqual(g.currentStates[0].subjects, state.subjects);
  assert.deepEqual(g.currentStates[0].appliedDeltaIds, state.appliedDeltaIds);
  assert.equal(dev.lab.stats.rowsReused, 3 + 5 + 7);
});

test('非连续楼层沿用 V3 标记，不能越过缺口借用同位置摘要', async () => {
  const {dev, a} = await full(10);
  const source = await ready(dev, a);
  const b = await branch(dev, a, B, { cut: 8, omit: [2, 5] });
  const g = await ready(dev, b);
  assert.deepEqual(g.floors.map(f => f.id), [0,2,3,5,6,7].map(i => source.floors[i].id));
  assert.deepEqual(g.floorMemories.map(m => m.summary.aiText), [1,3,4,6,7,8].map(i => '摘要' + i));
  assert.deepEqual(g.floors.map(f => f.assistantSeq), [1,2,3,4,5,6]);
  assert.equal(dev.lab.stats.rowsReused, 12);
});

test('人工修订只落在子分支，删除两代源数据后孙分支冷读和独立导入旧版', async () => {
  const { dev, a } = await full(20);
  const source = await ready(dev, a), blocks = immutable(dev.files);
  const b = await branch(dev, a, B);
  assert.equal(dev.lab.stats.rowsReused, 40);
  const m = await editor(dev, b);
  await m.editSummary(source.floors[2].id, '手工修订后的独立内容。', '人工核查');
  assert.deepEqual(immutable(dev.files), blocks);
  assert.deepEqual(await ready(dev, a), source);
  const c = await branch(dev.cold(), b, C, { cut: 14 });
  const expected = await ready(dev, c);
  assert.equal(expected.floorMemories[2].summary.userText, '手工修订后的独立内容。');
  const keep = await tablePath(C);
  const only = new Map([...dev.files].filter(([k]) => k.startsWith(keep) || k.startsWith(BLOCKS + '/')));
  assert.ok(only.size < dev.files.size);
  const independent = device(true, only);
  assert.deepEqual(await ready(independent, c), expected);
  const archive = await (await transfer(independent, c)).exportCurrent();
  assert.ok(!archive.text.includes(REF) && !archive.text.includes(BLOCKS));
  await parseMemoryPackage(archive.text);
  const clean = device(false), raw = context(B, '独立恢复', structuredClone(c.chat));
  const importer = await transfer(clean, raw, D);
  await importer.importPreview(await importer.preview(archive.text));
  const restored = await ready(clean, raw);
  assert.equal(restored.floorMemories.length, 14);
  assert.deepEqual(restored.floorMemories.map(m => m.summary), expected.floorMemories.map(m => m.summary));
  assert.equal(immutable(clean.files).size, 0);
});

test('损坏、缺块和引用被换位一律中止读取，不自动回收，补齐后恢复', async () => {
  const {dev, a} = await full();
  const b = await branch(dev, a, B);
  const expected = await ready(dev,b);
  const key = [...immutable(dev.files).keys()][0];
  for (const fault of ['missing','corrupt','swapped']) {
    const files = structuredClone(dev.files);
    if (fault === 'missing') files.delete(key);
    if (fault === 'corrupt') files.set(key, files.get(key) + ' ');
    if (fault === 'swapped') {
      const prefix = await tablePath(B);
      const [path, value] = [...files].find(([k]) => k.startsWith(prefix + 'g-'));
      const [namespace, table, key] = path.split('/');
      const rows = await unpackPage({ namespace, table, key }, value);
      rows[0][1].index++;
      files.set(path, { ...value, codec: 'text-2', body: JSON.stringify(rows) });
    }
    const broken = device(true, files);
    const outcome = await graph(broken, b).catch(() => null);
    assert.notEqual(outcome?.status, 'ready');
    assert.notEqual(outcome?.status, 'uninitialized');
    assert.equal(broken.io.writes + broken.io.deletes, 0);
    assert.deepEqual(await ready(dev,b), expected);
  }
});

test('TT 两端离线创建不同分支，增量互传后重开，镜像会丢失目标独有分支', async () => {
  const {dev, a} = await full();
  const pc = dev.cold(), phone = device(true, structuredClone(dev.files));
  const b = await branch(pc,a,B), c = await branch(phone,a,C,{cut:8});
  await (await editor(phone,c)).editSummary((await ready(phone,c)).floors[0].id, '仅手机分支。', '离线修订');
  const left = snapshot(pc.files,[a,b]), right = snapshot(phone.files,[a,c]);
  const phoneAfter = replicate(left,right);
  assert.equal(phoneAfter.removed.length,0);
  const pcAfter = replicate(phoneAfter.result,left);
  for (const world of [phoneAfter.result,pcAfter.result]) {
    const synced = device(true,storage(world));
    for (const raw of [a,b,c]) {
      const data = world.get('default-user/chats/test/' + raw.chatId + '.jsonl').value.split('\n').filter(Boolean).map(JSON.parse);
      const copy = { ...raw, chatMetadata: data[0].chat_metadata, chat: data.slice(1) };
      const g = await ready(synced,copy);
      assert.equal(g.floors.length, raw === c ? 8 : 12);
      assert.equal(g.floorMemories[0].summary.userText === '仅手机分支。',raw===c);
    }
  }
  const mirror = replicate(left,right,'Mirror');
  assert.ok(mirror.removed.some(k => k.endsWith(c.chatId+'.jsonl')));
  const prefix = await tablePath(C);
  assert.ok(![...storage(mirror.result).keys()].some(k => k.startsWith(prefix)));
  const req = request(phoneAfter.result);
  assert.equal(req.target_manifest.entries.length,phoneAfter.result.size);
  assert.ok(req.selection.dataset_ids.includes('extensions.store'));
});

test('对象键序与嵌套摘要保留原始 JSON 字节顺序，异序数据不强制去重', async () => {
  const original = device(false), a = await seed(original, 8);
  const row = (await ready(original,a)).floorMemories[2];
  const key = 'v3-floor-memory-' + row.id;
  const old = await original.client.get('chat-' + A,key);
  const reverse = value => Object.fromEntries(Object.entries(value).reverse());
  const edited = reverse(old.data);
  edited.summary = reverse(edited.summary);
  assert.notEqual(JSON.stringify(edited),JSON.stringify(old.data));
  await original.client.put('chat-' + A, key, edited, old.revision);
  const copy = device(true,structuredClone(original.files));
  await copy.client.health();
  await copy.lab.prepare(A);
  assert.equal(JSON.stringify((await copy.cold().client.get('chat-' + A,key)).data),JSON.stringify(edited));
  const b = await branch(copy,a,B);
  const g = await ready(copy,b);
  assert.equal(JSON.stringify(g.floorMemories[2].summary),JSON.stringify(edited.summary));
});

test('离线转换中断后先读旧页再恢复，不能丢数据或自动删块', async () => {
  const old = device(false), a = await seed(old,80);
  const expected = await ready(old,a);
  const dev = device(true,structuredClone(old.files));
  await dev.client.health();
  const set = dev.native.setJson;
  let pages = 0;
  dev.native.setJson = async o => {
    if (o.namespace === DATA && ++pages === 2) throw Error('stop after first page');
    return set(o);
  };
  await assert.rejects(dev.lab.prepare(A),/stop after first page/);
  const partial = immutable(dev.files);
  assert.ok(partial.size);
  assert.deepEqual(await ready(dev,a),expected);
  const again = dev.cold();
  await again.client.health();
  assert.ok(await again.lab.prepare(A));
  for (const [k,v] of partial) assert.equal(dev.files.get(k),v);
  assert.deepEqual(await ready(again,a),expected);
});

test('分支发布失败不提交根，保留源和共享块，同目标可重试', async () => {
  const {dev, a} = await full(300);
  const expected = await ready(dev,a), blocks = immutable(dev.files);
  let count = 0;
  const write = dev.native.setJson;
  dev.native.setJson = async o => {
    if (o.key.startsWith('g-') && ++count === 2) throw Error('interrupted');
    return write(o);
  };
  await assert.rejects(branch(dev,a,B));
  await assert.rejects(dev.cold().client.get('chat-' + B, 'v3-root'), e => e.status === 404);
  assert.deepEqual(await ready(dev,a),expected);
  assert.deepEqual(immutable(dev.files),blocks);
  const b = await branch(dev.cold(),a,B);
  assert.equal((await ready(dev,b)).floorMemories.length,300);
});

test('同一页两条修订不会互相覆盖，过期修订拒绝', async () => {
  const {dev,a} = await full(10);
  const b = await branch(dev,a,B);
  const graphB = await ready(dev,b);
  const coll = 'chat-' + B;
  const keys = graphB.floorMemories.slice(0,2).map(m => 'v3-floor-memory-' + m.id);
  const items = await Promise.all(keys.map(async (recordId,i) => {
    const {data,revision} = await dev.client.get(coll,recordId);
    data.summary.userText = '修订' + i;
    data.summary.effectiveSource = 'user';
    return {recordId,data,expectedRevision:revision};
  }));
  assert.ok((await dev.client.putMany(coll,items)).every(r => r.status === 200));
  assert.ok((await dev.client.putMany(coll,items)).every(r => r.status === 409));
  assert.deepEqual((await ready(dev,b)).floorMemories.slice(0,2).map(x => x.summary.userText),['修订0','修订1']);
  assert.ok((await ready(dev,a)).floorMemories.every(m => !m.summary.userText));
});

test('同一分支两端离线编辑同一摘要，文件级同步不能合并，保留冲突证据', async () => {
  const {dev,a} = await full(8);
  const b = await branch(dev,a,B);
  const pc = dev.cold(), phone = device(true,structuredClone(dev.files));
  const id = (await ready(dev,b)).floors[0].id;
  await (await editor(pc,b)).editSummary(id,'电脑修订。','修正');
  await (await editor(phone,b)).editSummary(id,'手机修订。','修正');
  const s = snapshot(pc.files,[a,b],1797984000100), t = snapshot(phone.files,[a,b],1797984000200);
  for (const [policy,expected] of [['exact','电脑修订。'],['prefer-newer','手机修订。']]) {
    const {result} = replicate(s,t,'Incremental',policy);
    assert.equal((await ready(device(true,storage(result)),b)).floorMemories[0].summary.userText,expected);
  }
  const left = new Map([['some-file',{size_bytes:4,modified_ms:20,value:'left'}]]);
  const right = new Map([['some-file',{size_bytes:4,modified_ms:20,value:'also'}]]);
  assert.equal(replicate(left,right).transferred.length,0);
});
