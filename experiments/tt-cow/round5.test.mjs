import test from 'node:test';
import assert from 'node:assert/strict';
import {device,seed,branch,graph,A,B,C,D,context,transfer,runtime} from './fixture.mjs';
import {SEG as SINGLE} from './checkpoint5.mjs';
import {PACK} from './packs6.mjs';
import {review,restoreCopy} from './conflicts5.mjs';
import {snapshot,storage,replicate} from './sync.mjs';
import {prepareImage} from './compact.mjs';
import {edit} from './operations.mjs';

const packed=process.env.QQJ_TEST_PACKED==='1';
const segMode=packed?(process.env.QQJ_LAB_MODE??'packed'):'segments',SEG=packed?PACK:SINGLE;
function damage(value){(packed?value.rows[0]:value).body+='!';}
const modes=['raw','gzip',segMode];
async function fixture(n,options={}) {
  const old=device(false),a=await seed(old,n,options);
  const files=(await prepareImage(old.files,a,'split')).files;
  return {a,files};
}
test('STORE-01 原有记录可读、分支可独立导出、字节顺序与修订保留',async()=>{
  const {a,files}=await fixture(130);
  let baseline;
  for(const mode of modes) {
    const d=device('split',structuredClone(files),mode);
    const child=await branch(d,a,B);
    const g=await graph(d.cold(),child);
    baseline??=JSON.stringify(g);
    assert.equal(JSON.stringify(g),baseline);
    const coll='chat-'+B, key='v3-checkpoint-'+g.checkpoint.id;
    const found=await d.cold().client.get(coll,key);
    assert.equal(found.revision,1);
    assert.equal(JSON.stringify(found.data),JSON.stringify(g.checkpoint));
    await assert.rejects(d.client.put(coll,key,found.data,0),e=>e.status===409);
    assert.equal((await d.cold().client.get(coll,key)).revision,1);
    const archive=await (await transfer(d.cold(),child)).exportCurrent();
    assert.ok(!archive.text.includes(SEG)&&!archive.text.includes('lab-checkpoint-v5'));
    const empty=device(false),copy=context(C,'独立导入',structuredClone(child.chat));
    const importer=await transfer(empty,copy,D);
    await importer.importPreview(await importer.preview(archive.text));
    const fresh=await graph(empty.cold(),copy);
    assert.equal(fresh.status,'ready');
    assert.deepEqual(fresh.floorMemories.map(m=>m.summary),g.floorMemories.map(m=>m.summary));
  }
});
test('合并摘要分叉点、缺楼和人物重放，全量字段三组一致',async()=>{
  const {a,files}=await fixture(6,{aggregate:true});
  for(const [id,options,count] of [[B,{cut:3},0],[C,{omit:[2]},0],[D,{},1]]) {
    let baseline;
    for(const mode of modes) {
      const d=device('split',structuredClone(files),mode),b=await branch(d,a,id,options);
      const g=await graph(d.cold(),b);
      assert.equal(g.floorMemories.length,count);
      assert.equal(g.stateDeltas.length>0,Boolean(count));
      baseline??=JSON.stringify(g);assert.equal(JSON.stringify(g),baseline);
      console.log('aggregate',mode,count,JSON.stringify(d.events.at(-1)?.fields));
    }
  }
});
test('STORE-02 缺段、损坏和跨聊天错放不允许读成空档；保留原根',async()=>{
  const {a,files}=await fixture(130);
  const d=device('split',files,segMode),b=await branch(d,a,B);
  const path=[...files.keys()].find(k=>k.startsWith(SEG+'/'));
  const root=await d.client.get('chat-'+B,'v3-root');
  for(const op of ['remove','damage','wrongOwner']) {
    const bad=structuredClone(files);
    if(op==='remove')bad.delete(path);
    if(op==='damage')damage(bad.get(path));
    if(op==='wrongOwner') {bad.set(path.replace(/\/r-[^/]+\//,'/r-other/'),bad.get(path));bad.delete(path);}
    const target=device('split',bad,segMode);
    await assert.rejects(graph(target,b));
    assert.equal(target.io.writes+target.io.deletes,0);
    assert.deepEqual(await target.client.get('chat-'+B,'v3-root'),root);
    bad.set(path,files.get(path));
    assert.equal((await graph(target.cold(),b)).status,'ready');
  }
});
test('写段后读回损坏不发布根，原聊天与旧根可读',async()=>{
  const {a,files}=await fixture(129);
  const before=structuredClone(files),d=device('split',files,segMode);
  const set=d.native.setJson;
  d.native.setJson=async o=>{
    await set(o);
    if(o.namespace===SEG)damage(files.get([SEG,o.table,o.key].join('/')));
  };
  await assert.rejects(branch(d,a,B));
  await assert.rejects(d.client.get('chat-'+B,'v3-root'),e=>e.status===404);
  for(const [k,v] of before)assert.deepEqual(files.get(k),v);
  assert.equal((await graph(d.cold(),a)).status,'ready');
});
test('补摘要顺序非单调、可选字段缺失、旧修订和键序逐字还原',async()=>{
  const {a,files}=await fixture(259);
  const d=device('split',files,segMode),b=await branch(d,a,B);
  const g=await graph(d.cold(),b);
  const key='v3-checkpoint-'+g.checkpoint.id,coll='chat-'+B;
  const {data,revision}=await d.client.get(coll,key);
  delete data.inputFingerprints[3].stabilityFingerprint;
  data.inputFingerprints[4].memoryExcluded=true;
  data.inputFingerprints[6]=Object.fromEntries(Object.entries(data.inputFingerprints[6]).reverse());
  data.producedRefs.floorMemories.reverse();
  // Codec only, in a disposable table copy. Never commit the artificial checkpoint as a root.
  const clone=device('split',structuredClone(files),segMode);
  await graph(clone,b);
  await clone.client.put(coll,key,data,revision);
  const restored=await clone.cold().client.get(coll,key);
  assert.equal(JSON.stringify(restored.data),JSON.stringify(data));
  assert.equal(restored.revision,revision+1);
});
test('STORE-02 两个离线副本，同页异记录、异页同根及删除回流',async()=>{
  const {a,files}=await fixture(520);
  const d=device('split',files,segMode),b=await branch(d,a,B);
  const base={files,raw:b},coll='chat-'+B,original=await graph(d.cold(),b);
  const change=async(i,text,stamp)=>{
    const pc=device('split',structuredClone(files),segMode);
    const key='v3-floor-memory-'+original.floorMemories[i].id;
    const {data,revision}=await pc.client.get(coll,key);
    data.summary.userText=text;
    await pc.client.put(coll,key,data,revision);
    const pages=[...pc.files].filter(([k,v])=>JSON.stringify(v)!==JSON.stringify(files.get(k)));
    assert.equal(pages.length,1);
    assert.equal(pages[0][1].codec,'bundle-3');
    const {store}=runtime(pc,b);
    const {data:root,revision:rev}=await pc.client.get(coll,'v3-root');
    const commit=await store.commitRoot({...root,updatedAt:stamp},rev);
    assert.equal(commit.status,'saved');
    assert.equal((await store.commitRoot({...root,updatedAt:stamp},rev)).status,'conflict');
    return {files:pc.files,raw:b,path:pages[0][0]};
  };
  const pc=await change(1,'甲','2026-12-24T01:00:00.000Z');
  for(const i of [2,518]) {
    const phone=await change(i,'乙','2026-12-24T02:00:00.000Z');
    assert.equal(pc.path===phone.path,i===2);
    const decision=await review(base,pc,phone,segMode);
    assert.equal(decision.reason,'diverged');
    const blind=storage(replicate(snapshot(pc.files,[b],1800000000000),snapshot(phone.files,[b])).result);
    const lost=await graph(device('split',blind,segMode),b);
    assert.equal(lost.status,'ready');
    if(i===2)assert.notEqual(lost.floorMemories[i].summary.userText,'乙');
    assert.equal(lost.root.updatedAt,'2026-12-24T01:00:00.000Z');
    const left=await restoreCopy(decision.versions[1],segMode);
    const right=await restoreCopy(decision.versions[2],segMode);
    assert.equal(left.g.floorMemories[1].summary.userText,'甲');
    assert.equal(right.g.floorMemories[i].summary.userText,'乙');
    assert.equal(right.g.root.updatedAt,'2026-12-24T02:00:00.000Z');
  }
  const deletion=await review(base,null,pc,segMode);
  assert.equal(deletion.reason,'deletion');
  assert.equal(deletion.versions[1],null);
  const replay=storage(replicate(snapshot(pc.files,[b]),new Map()).result);
  assert.equal((await graph(device('split',replay,segMode),b)).status,'ready');
  assert.deepEqual((await restoreCopy(deletion.versions[0],segMode)).g,original);
  assert.equal((await restoreCopy(deletion.versions[2],segMode)).g.floorMemories[1].summary.userText,'甲');
});
test('正常双端摘要编辑分歧，独立保留两个完整版本',async()=>{
  const {a,files}=await fixture(132);
  const b=await branch(device('split',files,segMode),a,B);
  const side=async (i,text)=>{
    const d=device('split',structuredClone(files),segMode);
    await edit(d,b,i,text);return {raw:b,files:d.files};
  };
  const left=await side(2,'甲'),right=await side(4,'乙');
  const reviewResult=await review({raw:b,files},left,right,segMode);
  assert.equal(reviewResult.reason,'diverged');
  left.files.clear();right.files.clear();
  for(const [number,index,value] of [[1,2,'甲'],[2,4,'乙']]) {
    const {g}=await restoreCopy(reviewResult.versions[number],segMode);
    assert.equal(g.floorMemories[index].summary.userText,value);
  }
});
