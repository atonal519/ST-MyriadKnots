import test from 'node:test';
import assert from 'node:assert/strict';
import {A,B,C,D,context,device,seed,graph,branch,transfer} from './fixture.mjs';
import {prepareImage} from './compact.mjs';
import {edit,append,track} from './operations.mjs';
import {migrate,restart,tablePrefix} from './cutover.mjs';
import {snapshot,storage,replicate} from './sync.mjs';
import {preview,recover} from './reconcile.mjs';
import {BLOCKS} from './adapter.mjs';

async function fixture(n=64,options={}) {
  const old=device(false),a=await seed(old,n,options);
  const image=await prepareImage(old.files,a,'split');
  const dev=device('split',image.files);
  assert.deepEqual(await graph(dev.cold(),a),await graph(old.cold(),a));
  return {old,a,dev};
}
test('迁移中断时新旧两套互斥读取，半页、切换前和切换后分别重启',async()=>{
  const {old,a}=await fixture();
  const before=await graph(old.cold(),a);
  const images=await migrate(old.files,a);
  for(const name of ['beforeMarker','staged','published','clean']) {
    const cold=await restart(structuredClone(images[name]),a);
    assert.deepEqual(cold.result,before);
    assert.equal(cold.version,['beforeMarker','staged'].includes(name)?'old':'new');
  }
  const broken=structuredClone(images.published);
  broken.delete([...broken.keys()].find(k=>k.startsWith(images.other)));
  await assert.rejects(restart(broken,a),/restore required/);
  assert.deepEqual(old.files,images.old);
});

test('旧端改写和旧散件回流，删除后又回传须识别冲突',async()=>{
  const {old,a,dev}=await fixture(80);
  const images=await migrate(old.files,a);
  const offline=device(false,structuredClone(old.files));
  await edit(offline,a,9,'离线的旧设备');
  const replay=storage(replicate(snapshot(old.files,[a]),snapshot(images.clean,[a])).result);
  await assert.rejects(restart(replay,a),/old peer conflict/);
  const oldSnap=snapshot(offline.files,[a],1800000000000);
  const revived=storage(replicate(oldSnap,snapshot(images.clean,[a])).result);
  await assert.rejects(restart(revived,a),/old peer conflict/);
  const stale=storage(replicate(oldSnap,snapshot(dev.files,[a])).result);
  const mixed=device('split',stale);
  await assert.rejects(graph(mixed,a));
  assert.equal(mixed.io.writes+mixed.io.deletes,0);
  const base={files:dev.files,chats:[a]};
  await assert.rejects(preview(base,{files:new Map(),chats:[]},{files:offline.files,chats:[a]}),/Deletion/);
  const back=replicate(oldSnap,new Map());
  assert.ok(back.transferred.some(k=>k.includes('/extension-store/')));
});

test('同页不同摘要分别离线修改，预检保留两端；直接同步反例',async()=>{
  const {a,dev}=await fixture(48);
  const b=await branch(dev,a,B);
  const base={files:dev.files,chats:[a,b]};
  const sides=[];
  for(const [n,value] of [[2,'甲'],[4,'乙']]) {
    const d=device('split',structuredClone(base.files));
    await edit(d,b,n,value);
    sides.push({files:d.files,chats:base.chats});
  }
  const [pc,phone]=sides;
  // The original physical page contains both records; also check whether a
  // revision gets its own address instead of rewriting the original page.
  const original=await graph(dev.cold(),b);
  const {sha256}=await import('../../src/identity.js');
  const keys=await Promise.all([2,4].map(async i=>'r-'+await sha256('v3-floor-memory-'+original.floorMemories[i].id)));
  const table=await tablePrefix(B);
  assert.ok([...dev.files].some(([k,v])=>k.startsWith(table)&&v.parts&&keys.every(key=>v.parts.some(p=>p.keys.includes(key)))));
  assert.deepEqual((await preview(base,pc,phone)).conflicts,[B]);
  const blind=storage(replicate(snapshot(pc.files,pc.chats,1800000000000),snapshot(phone.files,phone.chats)).result);
  const cold=await graph(device('split',blind),b);
  assert.equal(cold.status,'ready');
  assert.equal(cold.floorMemories[2].summary.userText,'甲');
  assert.notEqual(cold.floorMemories[4].summary.userText,'乙');
  assert.equal((await graph(device('split',phone.files),b)).floorMemories[4].summary.userText,'乙');
});

test('独立与私有块两组均可脱离祖先加载，人工修订无父档、无缓存导入原版',async()=>{
  const {old,a}=await fixture(24);
  for(const mode of ['split','owned']) {
    const d=device(mode,(await prepareImage(old.files,a,mode)).files);
    const b=await branch(d,a,B);
    await edit(d,b,2,'子档修订');
    const c=await branch(d.cold(),b,C,{cut:16});
    const expected=await graph(d.cold(),c);
    const prefix=await tablePrefix(C);
    const only=new Map([...d.files].filter(([k])=>k.startsWith(prefix)||k.startsWith(BLOCKS+'/'+prefix.split('/')[1]+'/')));
    if(mode==='split')assert.ok([...only.keys()].every(k=>k.startsWith(prefix)));
    const isolated=device(mode,only);
    assert.deepEqual(await graph(isolated,c),expected);
    const archive=await (await transfer(isolated,c)).exportCurrent();
    assert.ok(!archive.text.includes(BLOCKS));
    const empty=device(false),copy=context(A,'干净恢复',structuredClone(c.chat));
    const imp=await transfer(empty,copy,D);
    await imp.importPreview(await imp.preview(archive.text));
    const fresh=await graph(empty.cold(),copy);
    assert.equal(fresh.status,'ready');
    assert.equal(fresh.floorMemories[2].summary.userText,'子档修订');
    assert.deepEqual(fresh.floorMemories.map(m=>m.summary),expected.floorMemories.map(m=>m.summary));
    assert.equal(d.lab.stats.rowsReused,0);
  }
});

test('六楼合并摘要跨边界、缺楼及完整导入后人物状态',async()=>{
  const {a,dev}=await fixture(6,{aggregate:true});
  const part=await branch(dev,a,B,{cut:3});
  const hole=await branch(dev,a,C,{omit:[3]});
  const full=await branch(dev,a,D);
  for(const [raw,count] of [[part,0],[hole,0],[full,1]]) {
    const prefix=await tablePrefix(raw.chatMetadata.qianqianjie.chatId);
    const only=device('split',new Map([...dev.files].filter(([k])=>k.startsWith(prefix))));
    const expected=await graph(only,raw);
    assert.equal(expected.floorMemories.length,count);
    assert.equal(expected.stateDeltas.length>0,!!count);
    const archive=await (await transfer(only,raw)).exportCurrent();
    const empty=device(false),copy=context(B,'新档',structuredClone(raw.chat));
    const imp=await transfer(empty,copy,A);
    await imp.importPreview(await imp.preview(archive.text));
    const g=await graph(empty.cold(),copy);
    assert.equal(g.status,'ready');
    assert.deepEqual(g.floorMemories.map(m=>m.sourceFloorIds),expected.floorMemories.map(m=>m.sourceFloorIds));
    assert.deepEqual(g.currentStates.map(s=>s.subjects),expected.currentStates.map(s=>s.subjects));
    assert.deepEqual(g.currentStates.map(s=>s.appliedDeltaIds),expected.currentStates.map(s=>s.appliedDeltaIds));
  }
});

test('缺失共享块且无可信副本时保留缺失清单，不生成空档',async()=>{
  const {old,a}=await fixture();
  const d=device(true,(await prepareImage(old.files,a)).files);
  const b=await branch(d,a,B);
  const path=[...d.files.keys()].find(k=>k.startsWith(BLOCKS+'/'));
  const backup=structuredClone(d.files);
  d.files.delete(path);
  const damaged=structuredClone(d.files);
  const world={files:d.files,chats:[a,b]};
  await assert.rejects(recover(world,[]),e=>e.missing?.length===1);
  assert.deepEqual(d.files,damaged);
  assert.equal((await recover(world,[backup])).recovered.length,1);
});

test('普通追加只在本聊天写入，压缩不可用时可回退文本',async()=>{
  const {dev,a}=await fixture(100);
  const before=structuredClone(dev.files);
  const save=globalThis.CompressionStream;
  try {
    globalThis.CompressionStream=undefined;
    const b=await branch(dev,a,B);
    const finish=track(dev);
    await append(dev,b);
    assert.ok(finish().written);
    for(const [k,v] of before)assert.deepEqual(dev.files.get(k),v);
  } finally {globalThis.CompressionStream=save;}
});

test('同一物理页的两个地址被离线更新，直接按文件传输能静默丢一条，预检可识别',async()=>{
  const {dev,a}=await fixture(48);
  const base={files:dev.files,chats:[a]};
  const g=await graph(dev.cold(),a);
  const ids=[1,3].map(i=>'v3-floor-memory-'+g.floorMemories[i].id);
  const changed=[];
  for(const [index,id] of ids.entries()) {
    const clone=device('split',structuredClone(dev.files));
    const {revision,data}=await clone.client.get('chat-'+A,id);
    data.summary.userText=index?'乙':'甲';
    await clone.client.put('chat-'+A,id,data,revision);
    const diff=[...clone.files].filter(([k,v])=>JSON.stringify(v)!==JSON.stringify(dev.files.get(k)));
    assert.equal(diff.length,1);
    assert.equal(diff[0][1].codec,'bundle-3');
    changed.push({files:clone.files,chats:[a],page:diff[0][0]});
  }
  assert.equal(changed[0].page,changed[1].page);
  assert.deepEqual((await preview(base,...changed)).conflicts,[A]);
  const result=replicate(snapshot(changed[0].files,[a],1800000000000),snapshot(changed[1].files,[a]));
  const lost=device('split',storage(result.result));
  const read=async(d,id)=>(await d.client.get('chat-'+A,id)).data.summary.userText;
  assert.equal(await read(lost,ids[0]),'甲');
  assert.notEqual(await read(lost,ids[1]),'乙');
  assert.equal(await read(device('split',changed[1].files),ids[1]),'乙');
});

test('并行回读最后一组索引只允许一次写入，写后损坏时所有调用都失败',async()=>{
  const {batchPages}=await import('./batches.mjs');
  const {DATA}=await import('../../src/tt-pages.js');
  for(const corrupt of [false,true]) {
    const d=device(false);
    const write=d.native.setJson;
    d.native.setJson=async o=>{
      await write(o);
      if(corrupt)d.files.get([o.namespace,o.table,o.key].join('/')).parts[0].body+='!';
    };
    const batch=batchPages(d.native,{}),scope={};
    await batch.publish([{namespace:DATA,table:'test',key:'r-'+'0'.repeat(64),value:{data:'test'}}],()=>{},scope);
    const results=await Promise.allSettled(Array.from({length:16},()=>batch.seal(scope)));
    assert.equal(d.io.writes,1);
    assert.ok(results.every(item=>item.status===(corrupt?'rejected':'fulfilled')));
  }
});

test('独立页损坏时禁止发布根，未改变父记录且可从原副本重试',async()=>{
  const {dev,a}=await fixture(192);
  const before=structuredClone(dev.files);
  const save=dev.native.setJson;
  dev.native.setJson=async o=>{
    await save(o);
    if(o.value.codec==='bundle-3')dev.files.get([o.namespace,o.table,o.key].join('/')).parts[0].body+='!';
  };
  await assert.rejects(branch(dev,a,B));
  await assert.rejects(dev.cold().client.get('chat-'+B,'v3-root'),e=>e.status===404);
  for(const [key,value] of before)assert.deepEqual(dev.files.get(key),value);
  const retry=device('split',before);
  const child=await branch(retry,a,B);
  assert.equal((await graph(retry.cold(),child)).floors.length,192);
});
