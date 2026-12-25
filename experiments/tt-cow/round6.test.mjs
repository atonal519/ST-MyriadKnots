import test from 'node:test';
import assert from 'node:assert/strict';
import {sha256} from '../../src/identity.js';
import {sizeOf} from '../../src/tt-pages.js';
import {packedSegments,PACK,MAX,LIMIT} from './packs6.mjs';
import {SEG} from './checkpoint5.mjs';
import {device,seed,branch,graph,B,editor} from './fixture.mjs';
import {prepareImage} from './compact.mjs';
import {review,restoreCopy} from './conflicts5.mjs';
import {snapshot,storage,replicate} from './sync.mjs';

const table='r-'+'f'.repeat(64);
const mode=process.env.QQJ_LAB_MODE??'packed';
async function part(i,width=100) {
  const body=String(i).padStart(width,'0');
  const hash=await sha256('test-'+i);
  return {namespace:SEG,table,key:'s-'+hash,value:{hash,body,check:await sha256(body)}};
}
test('D 按数量和字节双限封页，重复追加不碰已封页，原段仍可逐字找回',async()=>{
  const d=device(false),adapter=packedSegments(d.native);
  const entries=await Promise.all(Array.from({length:MAX+3},(_,i)=>part(i,i>=MAX?105000:96)));
  for(const e of entries.slice(0,MAX))await adapter.setJson(e);
  await adapter.flushSegments(table);
  const [path,page]=[...d.files][0];
  const previous=structuredClone(page);
  for(const e of entries.slice(MAX)) {
    await adapter.setJson(e);
    await adapter.flushSegments(table);
    assert.deepEqual(d.files.get(path),previous);
  }
  assert.equal(d.files.size,4);
  for(const item of d.files.values())assert.ok(item.rows.length<=MAX&&sizeOf(item)<=LIMIT);
  const reader=packedSegments(d.native);
  for(const e of entries)assert.deepEqual((await reader.tryGetJson(e)).value,e.value);
  assert.equal(d.io.deletes,0);
  assert.equal(d.io.writes,4);
});
test('D 两个写者从相同尾页出发，过期写者必须停下，不能覆盖先提交者',async()=>{
  const d=device(false),left=packedSegments(d.native),right=packedSegments(d.native);
  await left.setJson(await part(0));await left.flushSegments(table);
  const change=await part(1),stale=await part(2);
  await left.setJson(change);await right.setJson(stale);
  await left.flushSegments(table);
  await assert.rejects(right.flushSegments(table));
  const reader=packedSegments(d.native);
  assert.deepEqual((await reader.tryGetJson(change)).value,change.value);
  assert.equal((await reader.tryGetJson(stale)).found,false);
  assert.equal(d.io.writes,2);
});
test('D 缺中页、错序、跨表和超大段均停止，禁止静默读空',async()=>{
  const d=device(false),w=packedSegments(d.native);
  for(let i=0;i<MAX+1;i++)await w.setJson(await part(i));
  await w.flushSegments(table);
  const keys=[...d.files.keys()];
  for(const mutate of [
    m=>m.delete(keys[0]),
    m=>m.get(keys[0]).rows.reverse(),
    m=>m.set(keys[1],m.get(keys[0])),
    m=>m.get(keys[0]).rows[0].body+='x'
  ]) {
    const copy=device(false,structuredClone(d.files));mutate(copy.files);
    const e=await part(0);
    await assert.rejects(packedSegments(copy.native).tryGetJson(e));
    assert.equal(copy.io.writes,0);
  }
  const wrong=device(false,new Map([...d.files].map(([k,v])=>[k.replace(table,'other'),v])));
  await assert.rejects(packedSegments(wrong.native).tryGetJson({...await part(0),table:'other'}));
  const prior=structuredClone(d.files);
  await w.setJson(await part(10,LIMIT));
  await assert.rejects(w.flushSegments(table));
  assert.deepEqual(d.files,prior);
});
async function base() {
  const old=device(false),a=await seed(old,260);
  const files=(await prepareImage(old.files,a,'split')).files;
  const d=device('split',files,mode),raw=await branch(d,a,B);
  return {raw,files};
}
test('STORE-01 '+mode+' 追加尾页后中断，旧根全部引用可冷读，孤段保留',async()=>{
  const {raw,files}=await base();
  const d=device('split',files,mode),before=await graph(d,raw);
  const memory=await editor(d,raw);
  const write=d.native.setJson;
  let hit=false;
  d.native.setJson=async o=>{
    if(hit)throw Error('synthetic stop after part');
    await write(o);
    if(o.namespace===PACK)hit=true;
  };
  await assert.rejects(memory.editSummary(before.floors[1].id,'未提交的修订','中断测试'));
  assert.ok(hit);
  assert.deepEqual(await graph(d.cold(),raw),before);
  assert.equal(d.io.deletes,0);
});
test('STORE-02 '+mode+' 同一尾页两端并行修订，覆盖后两份独立快照均可恢复',async()=>{
  const {raw,files}=await base();
  const baseline=await graph(device('split',files,mode),raw);
  const change=async(i,text)=>{
    const d=device('split',structuredClone(files),mode);
    await (await editor(d,raw)).editSummary(baseline.floors[i].id,text,'分叉');
    return {raw,files:d.files};
  };
  const left=await change(1,'左侧'),right=await change(130,'右侧');
  const key=[...files.keys()].find(k=>k.startsWith(PACK+'/'));
  assert.notEqual(left.files.get(key).digest,right.files.get(key).digest);
  const report=await review({raw,files},left,right,mode);
  assert.equal(report.reason,'diverged');
  const blind=storage(replicate(snapshot(left.files,[raw],1800000000000),snapshot(right.files,[raw])).result);
  const overwritten=await graph(device('split',blind,mode),raw);
  assert.equal(overwritten.status,'ready');
  assert.notEqual(overwritten.floorMemories[130].summary.userText,'右侧');
  left.files.clear();right.files.clear();
  for(const [i,index,txt] of [[1,1,'左侧'],[2,130,'右侧']]){
    const {g}=await restoreCopy(report.versions[i],mode);
    assert.equal(g.floorMemories[index].summary.userText,txt);
  }
});
test('D 超出 8 页缓存后可回读最早旧段，重新加载发现损坏',async()=>{
  const d=device(false),w=packedSegments(d.native);
  for(let i=0;i<MAX*10;i++)await w.setJson(await part(i));
  await w.flushSegments(table);
  assert.equal(d.files.size,10);
  const first=await part(0);
  for(const i of [79,0,63,8,64,16,78]) {
    const e=await part(i);
    assert.deepEqual((await w.tryGetJson(e)).value,e.value);
  }
  w.invalidate();
  d.files.values().next().value.rows[0].body+='!';
  await assert.rejects(w.tryGetJson(first));
});
