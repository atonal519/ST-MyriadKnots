import test from 'node:test';
import assert from 'node:assert/strict';
import { A,B,C,device,seed,branch,graph,editor,transfer,context,D } from './fixture.mjs';
import { prepareImage } from './compact.mjs';
import { measure, snapshot } from './sync.mjs';
import { preview, reconcile, recover } from './reconcile.mjs';
import { simulateDelivery } from './delivery.mjs';
import { BLOCKS } from './adapter.mjs';
import { bundleLimit, maxStored } from './codec.mjs';
import { sizeOf } from '../../src/tt-pages.js';

async function dense(count=48, repeat=1) {
  const old = device(false), a = await seed(old,count,{ repeat });
  const before = structuredClone(old.files);
  const image = await prepareImage(old.files,a);
  assert.deepEqual(old.files,before);
  const dev = device(true,image.files);
  assert.deepEqual(await graph(dev.cold(),a), await graph(old.cold(),a));
  return { dev,a,old };
}
test('大页仅写副本，建分支后新旧内容相同，文件与完整双向请求都更少', async () => {
  const {dev,a,old}=await dense(320);
  const initial=structuredClone(dev.files);
  const b=await branch(dev,a,B);
  const b0=await branch(old,a,B);
  const denseSize=measure(dev.files,[a,b]), normal=measure(old.files,[a,b0]);
  assert.ok(denseSize.files<normal.files && denseSize.pullBody<normal.pullBody && denseSize.pushBody<normal.pushBody);
  const g=await graph(dev.cold(),b);
  assert.deepEqual(g,await graph(old.cold(),b0));
  for (const v of dev.files.values()) if (v.codec==='bundle-3') {
    assert.ok(v.parts.length<=bundleLimit && sizeOf(v)<=maxStored);
  }
  for (const [k,v] of initial) assert.deepEqual(dev.files.get(k),v);
  const c=await branch(dev.cold(),b,C,{cut:150});
  assert.equal((await graph(dev.cold(),c)).floorMemories.length,150);
  const archive=await (await transfer(dev.cold(),c)).exportCurrent();
  const clean=device(false), raw=context(B,'独立恢复',structuredClone(c.chat));
  const importer=await transfer(clean,raw,D);
  await importer.importPreview(await importer.preview(archive.text));
  assert.equal((await graph(clean.cold(),raw)).floorMemories.length,150);
});

test('写入尾页后读回失败，目标根不发布，原聊天可读',async()=>{
  const {dev,a}=await dense();
  const before=await graph(dev.cold(),a);
  const write=dev.native.setJson;
  dev.native.setJson=async o=>{
    await write(o);
    if(o.value.codec==='bundle-3') dev.files.get([o.namespace,o.table,o.key].join('/')).parts[0].body+='!';
  };
  await assert.rejects(branch(dev,a,B));
  await assert.rejects(dev.cold().client.get('chat-'+B,'v3-root'),e=>e.status===404);
  assert.deepEqual(await graph(dev.cold(),a),before);
});

test('子页被移除、换序、篡改均不能冷读或修复成空记忆',async()=>{
  const {dev,a}=await dense(100);
  const b=await branch(dev,a,B);
  const path=[...dev.files].filter(([,v])=>v.codec==='bundle-3' && v.parts.length>1).at(-1)[0];
  for (const edit of [v=>v.parts.pop(),v=>v.parts.reverse(),v=>v.parts[0].keys.reverse()]) {
    const files=structuredClone(dev.files);
    edit(files.get(path));
    await assert.rejects(recover({files,chats:[a,b]},[dev.files]));
  }
});

test('紧凑格式双端离线冲突回传，补回缺块后恢复两个版本',async()=>{
  const {dev,a}=await dense(80);
  const b=await branch(dev,a,B);
  const base={files:dev.files,chats:[a,b]};
  const side=async text=>{
    const d=device(true,structuredClone(base.files));
    const g=await graph(d,b);
    await (await editor(d,b)).editSummary(g.floors[1].id,text,'独立修订');
    return { files:d.files, chats:[a,b] };
  };
  const pc=await side('电脑'), phone=await side('手机');
  const review=await preview(base,pc,phone);
  const merged=await reconcile(base,pc,phone,review,{[B]:{primary:'pc',newId:C,name:'恢复副本'}});
  const both=await simulateDelivery(merged,[pc,phone].map(w=>snapshot(w.files,w.chats)));
  for(const w of both){
    const k=[...w.files.keys()].find(path=>path.startsWith(BLOCKS+'/'));
    w.files.delete(k);
    const restored=await recover(w,[base.files]);
    assert.deepEqual(restored.recovered,[k]);
    const summaries=[];
    for (const raw of restored.chats.slice(1))
      summaries.push((await graph(device(true,restored.files),raw)).floorMemories[1].summary.userText);
    assert.deepEqual(summaries,['电脑','手机']);
  }
});

test('旧端回传已打包的 w 页，加载拒绝选择相同地址的任一版本',async()=>{
  const {dev,a,old}=await dense(96);
  const stale=[...old.files].find(([k])=>k.includes('/w-') && !dev.files.has(k));
  assert.ok(stale);
  const files=new Map(dev.files);
  files.set(...stale);
  const broken=device(true,files);
  const outcome=await graph(broken,a).catch(()=>null);
  assert.notEqual(outcome?.status,'ready');
  assert.notEqual(outcome?.status,'uninitialized');
  assert.equal(broken.io.writes + broken.io.deletes,0);
  assert.equal((await graph(dev.cold(),a)).floors.length,96);
});
