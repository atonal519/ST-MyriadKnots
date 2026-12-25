import test from 'node:test';
import assert from 'node:assert/strict';
import { A,B,C,D,device,seed,branch,graph,editor } from './fixture.mjs';
import { preview, reconcile, recover } from './reconcile.mjs';
import { BLOCKS } from './adapter.mjs';
import { packPage, unpackPage } from './codec.mjs';
import { DATA } from '../../src/tt-pages.js';
import { parseMemoryPackage } from '../../src/memory-transfer.js';
import { simulateDelivery } from './delivery.mjs';
import { snapshot } from './sync.mjs';

const peers = async () => {
  const original = device(false), a = await seed(original,16);
  const d = device(true, structuredClone(original.files));
  await d.client.health();
  await d.lab.prepare(A);
  const b = await branch(d,a,B);
  const base = { files: d.files, chats: [a,b] };
  const copy = () => ({ ...base, files: structuredClone(d.files), chats: [a,b] });
  return { a,b,base,pc:copy(),phone:copy() };
};
async function edit(world, raw, text, i = 0) {
  const dev = device(true, world.files);
  const id = (await graph(dev,raw)).floors[i].id;
  await (await editor(dev,raw)).editSummary(id,text,'离线修订');
}
async function summary(world,id,i=0) {
  const raw = world.chats.find(c => c.chatMetadata.qianqianjie.chatId === id);
  const g = await graph(device(true,world.files),raw);
  assert.equal(g.status,'ready');
  return g.floorMemories[i].summary.userText;
}

test('同聊天同摘要离线修订必须核对，两种主版本选择都能冷读两份内容', async () => {
  const { b,base,pc,phone } = await peers();
  await edit(pc,b,'电脑版本');
  await edit(phone,b,'手机版本');
  const review = await preview(base,pc,phone);
  assert.deepEqual(review.conflicts,[B]);
  await assert.rejects(reconcile(base,pc,phone,review),/Review required/);
  for (const primary of ['pc','phone']) {
    const result = await reconcile(base,pc,phone,review,{ [B]: {primary, newId:C, name:'冲突存档'} });
    assert.equal(result.backups.length,1);
    await parseMemoryPackage(result.backups[0].archive);
    const pair = primary === 'pc' ? ['电脑版本','手机版本'] : ['手机版本','电脑版本'];
    const targets = [pc,phone].map(w=>snapshot(w.files,w.chats));
    const copies = await simulateDelivery(result,targets);
    assert.equal(copies.length,2);
    const repeatedDelivery = await simulateDelivery(result,copies.map(c=>c.result));
    assert.ok(repeatedDelivery.every(c=>!c.transferred.length));
    for (const restored of copies) {
      assert.equal(await summary(restored,B),pair[0]);
      assert.equal(await summary(restored,C),pair[1]);
    }
    const again = await preview(result,result,result);
    assert.deepEqual(again.conflicts,[]);
    const repeated = await reconcile(result,result,result,again);
    assert.deepEqual(repeated.files,result.files);
    assert.equal(repeated.chats.length,3);
  }
  assert.equal(await summary(pc,B),'电脑版本');
  assert.equal(await summary(phone,B),'手机版本');
});

test('两端新分支独立汇合，单端修订不覆盖另一聊天', async () => {
  const { a,b,base,pc,phone } = await peers();
  const c = await branch(device(true,pc.files),b,C);
  const d = await branch(device(true,phone.files),a,D);
  pc.chats.push(c); phone.chats.push(d);
  await edit(pc,c,'电脑独有'); await edit(phone,d,'手机独有');
  await edit(phone,b,'只改原分支');
  const review = await preview(base,pc,phone);
  assert.deepEqual(review.conflicts,[]);
  const out = await reconcile(base,pc,phone,review);
  assert.deepEqual(await Promise.all([B,C,D].map(id=>summary(out,id))),['只改原分支','电脑独有','手机独有']);
  assert.equal(out.backups.length,0);
});

test('旧核对、同路径异身份、删除和重复保存目标均拒绝', async () => {
  const { a,b,base,pc,phone } = await peers();
  const stale = await preview(base,pc,phone);
  await edit(pc,b,'PC'); await edit(phone,b,'TT',1);
  await assert.rejects(reconcile(base,pc,phone,stale),/Stale review/);
  const review = await preview(base,pc,phone);
  for (const choice of [{newId:A,name:'copy'},{newId:D,name:a.chatId}])
    await assert.rejects(reconcile(base,pc,phone,review,{[B]:{primary:'phone',...choice}}),/occupied/);
  const alt = await branch(device(true,pc.files),a,C,{name:b.chatId});
  await assert.rejects(preview(base,{...pc,chats:[a,b,alt]},phone),/filename collision/);
  await assert.rejects(preview(base,pc,{...phone,chats:[a]}),/Deletion/);
});

test('缺块和坏块可从对端或备份按内容恢复，缺一块也不提交半份结果', async () => {
  const { b,base,pc,phone } = await peers();
  await edit(pc,b,'修订必须保留');
  const expected = await graph(device(true,pc.files),b);
  const keys = [...pc.files.keys()].filter(k=>k.startsWith(BLOCKS+'/'));
  const key = keys[0];
  pc.files.delete(key);
  const wrong = new Map([[key, '[]']]);
  await assert.rejects(recover(pc,[wrong]),e=>e.missing.includes(key));
  const out = await recover(pc,[wrong,phone.files]);
  assert.deepEqual(out.recovered,[key]);
  assert.deepEqual(await graph(device(true,out.files),b),expected);
  assert.equal(pc.files.has(key),false);
  phone.files.set(key,'bad');
  const repaired = await reconcile(base,pc,phone,await preview(base,pc,phone));
  assert.equal(repaired.files.get(key),base.files.get(key));
  assert.equal(await summary(repaired,B),'修订必须保留');
  assert.equal(phone.files.get(key),'bad');
  pc.files.set(key,'damaged');
  assert.deepEqual((await recover(pc,[base.files])).recovered,[key]);
  const page = [...pc.files.keys()].find(k=>k.includes('/g-'));
  pc.files.get(page).hash='bad';
  await assert.rejects(recover(pc,[base.files]), /Invalid TT branch page/);
  assert.equal(pc.files.get(key),'damaged');
});

test('多个块分散在两端，缺块列表准确且不部分写入', async () => {
  const d=device(false), a=await seed(d,96);
  const lab=device(true,d.files);
  await lab.client.health(); await lab.lab.prepare(A);
  const b=await branch(lab,a,B);
  const keys=[...lab.files.keys()].filter(k=>k.startsWith(BLOCKS+'/'));
  assert.ok(keys.length>1);
  const left=new Map([[keys[0],lab.files.get(keys[0])]]), right=new Map([[keys[1],lab.files.get(keys[1])]]);
  for (const key of keys.slice(0,2)) lab.files.delete(key);
  const input={ files:lab.files,chats:[a,b] };
  await assert.rejects(recover(input,[left]), e=>e.missing.length===1 && e.missing[0]===keys[1]);
  assert.equal(lab.files.has(keys[0]),false);
  assert.equal((await recover(input,[left,right])).recovered.length,2);
});

test('压缩、纯文本和第一轮页均可读，篡改目录或串表直接报错', async () => {
  const loc={namespace:DATA,table:'table',key:'g-test'};
  const rows=[['r-test',{format:'qqj-cow-ref-v2',stub:'内容'.repeat(1800)}]];
  const page=await packPage(loc,rows);
  assert.equal(page.codec,'gzip-2');
  assert.deepEqual(await unpackPage(loc,page),rows);
  const small=await packPage(loc,[['r-other',{format:'x'}]]);
  assert.equal(small.codec,'text-2');
  assert.deepEqual(await unpackPage(loc,small),[['r-other',{format:'x'}]]);
  const legacy=[['r-other',{format:'qqj-cow-ref-v1'}]];
  assert.deepEqual(await unpackPage(loc,{...loc,rows:legacy}),legacy);
  await assert.rejects(unpackPage({...loc,table:'other'},page));
  await assert.rejects(unpackPage(loc,{...page,keys:['other']}));
  await assert.rejects(unpackPage(loc,{...loc,rows}));
});

test('同大小同时间内容冲突能送达，遇到设备独有文件拒绝自动删除', async () => {
  const { base,pc,phone } = await peers();
  const raw=pc.chats[0];
  pc.chats[0]={...raw,chat:structuredClone(raw.chat)};
  pc.chats[0].chat[0].mes='修改';
  const candidate=await reconcile(base,pc,phone,await preview(base,pc,phone));
  const targets=[phone,pc].map(w=>snapshot(w.files,w.chats));
  const path=[...targets[0].keys()].find(k=>k.endsWith('.jsonl'));
  const file=targets[0].get(path);
  assert.equal(file.size_bytes,targets[1].get(path).size_bytes);
  assert.notEqual(file.value,targets[1].get(path).value);
  const copies=await simulateDelivery(candidate,targets);
  assert.deepEqual(copies[0].transferred,[path]);
  assert.deepEqual(copies[1].transferred,[]);
  file.value=file.value.replace('开场','又改');
  await assert.rejects(simulateDelivery(candidate,targets),/Stale target/);
  file.value=file.value.replace('又改','开场');
  targets[1].set('local-only',{value:'keep',modified_ms:1,size_bytes:4});
  await assert.rejects(simulateDelivery(candidate,targets),/no automatic deletion/);
  assert.equal(targets[1].get('local-only').value,'keep');
});
