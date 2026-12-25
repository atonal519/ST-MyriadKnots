// Storage-only fixtures for bad growth, interrupted writes and old formats.
// Artificial payloads below never become a reachable V3 root.
import assert from 'node:assert/strict';
import test from 'node:test';
import {A,B,uuid,NOW,device,fileKey,seed,branch,graph,runtime} from './fixture.mjs';
import {API_BASE,NAMESPACE} from '../../src/constants.js';
import {sha256} from '../../src/identity.js';
import {DATA,sizeOf} from '../../src/tt-pages.js';
import {PAGE_BYTES,PAGE_PLAIN,ROW_PLAIN,encodedPage} from './encoded7.mjs';
import {RUN_BYTES,RUN_ROWS,runPage} from './runs7.mjs';
import {addMessage} from './series5.mjs';

const coll='chat-'+A, lab=mode=>device('split',new Map(),mode);
const slot=(id,recordType,extra)=>({schemaVersion:3,id,chatId:A,recordType,...extra});
const cp=(id,padding)=>slot(id,'checkpoint',{sealedAt:NOW,recordStatus:'active',inputFingerprints:[],
  floorRange:{floorIds:[]},producedRefs:{floors:[],floorMemories:[]},padding});
const cpKey=id=>'v3-checkpoint-'+id;
const run=(id,notes='')=>slot(id,'run',{phase:'capturing',notes});
const runKey=id=>'v3-run-'+id;
const put=(d,data,revision=0)=>d.client.put(coll,'v3-'+data.recordType+'-'+data.id,data,revision);
const pages=(d,filter=encodedPage)=>[...d.files].filter(([p])=>p.startsWith(DATA+'/')&&filter(p.split('/')[2])).map(([,v])=>v);
const restore=async(d,id)=>{
  const result=await d.transport(API_BASE+'/v1/trash/'+NAMESPACE+'/'+id+'/restore',{method:'POST'});
  assert.ok(result.ok);
};
function noise(n) {
  let x=7829;
  return Buffer.from(Uint8Array.from({length:n},()=>{
    x^=x<<13;x^=x>>>17;x^=x<<5;return x&255;
  })).toString('base64');
}
test('E 同聊天 run 分页、冷读、批量并行更新、回收和恢复互不串档',async()=>{
  const d=lab('runs'), ids=Array.from({length:RUN_ROWS+2},(_,i)=>uuid(i+20));
  await d.client.health();
  const batch=ids.map(id=>({recordId:runKey(id),data:run(id),expectedRevision:0}));
  assert.ok((await d.client.putMany(coll,batch)).every(x=>x.status===200));
  assert.deepEqual(pages(d,runPage).map(p=>p.rows.length),[RUN_ROWS,2]);
  const update=batch.slice(0,4).map((x,i)=>({...x,expectedRevision:1,data:run(ids[i],'修改'+i)}));
  assert.ok((await d.client.putMany(coll,update)).every(x=>x.status===200));
  const cold=d.cold(), list=await cold.client.list(coll);
  assert.equal(list.length,ids.length);
  for(const {recordId,data} of update)assert.deepEqual((await cold.client.get(coll,recordId)).data,data);
  const key=runKey(ids[1]);
  const removed=await cold.client.remove(coll,key,2);
  await assert.rejects(cold.client.get(coll,key),e=>e.status===404);
  await restore(cold.cold(),removed.trashId);
  assert.deepEqual((await d.cold().client.get(coll,key)).data,update[1].data);
  assert.ok(pages(d,runPage).every(p=>sizeOf(p)<=RUN_BYTES));
});
test('E 大 run 单存，已入页 run 变大时保护本行和同行，过期版本拒写',async()=>{
  const d=lab('runs'), id=uuid(50), other=uuid(51);
  await put(d,run(id));await put(d,run(other));
  const before=structuredClone(d.files);
  await assert.rejects(put(d,run(id,'大'.repeat(12000)),1),/budget/);
  assert.deepEqual(d.files,before);
  await assert.rejects(put(d,run(id),0),e=>e.status===409);
  await put(d,run(uuid(52),'大'.repeat(12000)));
  assert.equal(d.files.size,2);
  assert.equal((await d.cold().client.list(coll)).length,3);
  const page=pages(d,runPage)[0];page.rows[0][1].serialized=page.rows[1][1].serialized;
  await assert.rejects(d.cold().client.get(coll,runKey(id)));
});
test('E 与 F 均能读写旧版 D，根、工作区、回退、时间头和向量索引独立',async()=>{
  const old=lab('packed'), id=uuid(54);
  await put(old,run(id));
  await put(old,cp(uuid(55),'原档'));
  for(const mode of ['runs','runs64','runsHot','encoded']){
    const d=device('split',structuredClone(old.files),mode);
    await put(d,run(id,'留下原位置'),1);
    assert.equal(pages(d,runPage).length,0);
    assert.equal((await d.client.get(coll,cpKey(uuid(55)))).data.padding,'原档');
    for(const key of ['v3-root','v3-people-workspace','v3-place-workspace','self-use-memory-transfer-rollback-v1','v3-time-head','qqj-vector-index']){
      await d.client.put(coll,key,{schemaVersion:1,chatId:A},0);
      const hash=await sha256(key);
      assert.ok([...d.files.keys()].some(p=>p.endsWith('/r-'+hash)));
    }
  }
});
test('F 复现原路径更新超页，阻止新值挤爆页面，原值可读',async()=>{
  const id=uuid(70), initial=cp(id,'a'.repeat(80000)), grown=cp(id,noise(170000));
  const results={};
  for(const mode of ['packed','encoded']){
    const d=lab(mode);
    await put(d,initial);
    const page=pages(d)[0], before=structuredClone(d.files);
    assert.ok(page&&sizeOf(page)<2048);
    if(mode==='packed'){
      await put(d,grown,1);
      assert.ok(sizeOf(pages(d)[0])>PAGE_BYTES);
    }else{
      await assert.rejects(put(d,grown,1),/overflow/);
      assert.deepEqual(d.files,before);
      assert.deepEqual((await d.cold().client.get(coll,cpKey(id))).data,initial);
    }
    results[mode]={before:sizeOf(page),after:sizeOf(pages(d)[0])};
  }
  console.log('growth',JSON.stringify(results));
});
test('F 高压缩比新键只占一个位置，小回收可还原，大回收拒绝替换且无可见假回收',async()=>{
  for(const n of [115000,230000]){
    const d=lab('encoded'),id=uuid(80),record=cp(id,'x'.repeat(n));
    await put(d,record);
    assert.equal(d.files.size,1);
    const first=pages(d)[0];
    assert.ok(first.rows[0][1].inflated>n);
    if(n<PAGE_BYTES) {
      const result=await d.client.remove(coll,cpKey(id),1);
      const inTrash=sizeOf(pages(d)[0]);
      assert.ok(inTrash<=PAGE_BYTES);
      await restore(d.cold(),result.trashId);
      assert.equal(pages(d)[0].rows.length,1);
      console.log('trash-fit',JSON.stringify({n,before:sizeOf(first),inTrash,restored:sizeOf(pages(d)[0])}));
    } else {
      await assert.rejects(d.client.remove(coll,cpKey(id),1),/overflow/);
      assert.deepEqual(pages(d)[0],first);
      const trash=await d.cold().transport(API_BASE+'/v1/trash/'+NAMESPACE,{method:'GET'});
      assert.deepEqual(await trash.json(),[]);
      console.log('trash-rejected',JSON.stringify({n,before:sizeOf(first),after:sizeOf(pages(d)[0]),locator:d.files.size-1}));
    }
    assert.deepEqual((await d.cold().client.get(coll,cpKey(id))).data,record);
  }
});
test('F 实际键值字节、单条解压及整页解压分别限额，伪造长度不能放宽上限',async()=>{
  const d=lab('encoded'), ids=[];
  for(let i=110;ids.length<5;i++)if(parseInt((await sha256(cpKey(uuid(i))))[0],16)<4)ids.push(uuid(i));
  for(const id of ids)await put(d,cp(id,'x'.repeat(1800000)));
  const [page]=pages(d);
  assert.equal(page.rows.length,4);
  assert.equal(d.files.size,2);
  const total=page.rows.reduce((s,[,v])=>s+v.inflated,0);
  assert.ok(total<PAGE_PLAIN&&total+1800000>PAGE_PLAIN);
  await put(d,cp(uuid(201),'y'.repeat(ROW_PLAIN+1)));
  await put(d,cp(uuid(202),noise(82000)));
  assert.equal(d.files.size,4);
  assert.equal((await d.cold().client.list(coll)).length,7);
  // The loose >2 MiB header has no page marker. Move it into its own
  // syntactically correct lane on a disposable copy, as an older peer might.
  const looseKey='r-'+await sha256(cpKey(uuid(201)));
  const large=[...d.files].find(([path])=>path.endsWith('/'+looseKey))[1];
  assert.equal(large.inflated,undefined);
  const lane='w-'+(parseInt(looseKey[2],16)>>2);
  const other=lab('encoded');
  other.files.set([DATA,page.table,lane].join('/'),{...page,key:lane,rows:[[looseKey,large]]});
  await assert.rejects(other.client.get(coll,cpKey(uuid(201))),/Invalid checkpoint/);
  await assert.rejects(other.client.list(coll),/Invalid checkpoint/);
  const v=page.rows[0][1];
  for(const bad of [100,ROW_PLAIN+1,0]) {
    v.inflated=bad;
    await assert.rejects(d.cold().client.get(coll,cpKey(ids[0])));
  }
});
test('F 旧键不重分配，未封存记录与压缩能力缺失时保持独立',async()=>{
  const d=lab('encoded'),a=uuid(220),b=uuid(221),record=cp(a,'x'.repeat(115000));
  await put(d,{...record,sealedAt:null});
  await put(d,record,1);
  const compression=globalThis.CompressionStream;
  try{
    globalThis.CompressionStream=undefined;
    await put(d,cp(b,'b'.repeat(115000)));
  }finally{globalThis.CompressionStream=compression;}
  assert.equal(d.files.size,2);assert.equal(pages(d).length,0);
  assert.equal((await d.cold().client.get(coll,cpKey(b))).data.padding.length,115000);
});
test('F 入页写回不确定时不新建第二份记录，重启可从物理页找回',async()=>{
  const d=lab('encoded'), save=d.native.setJson, id=uuid(250);
  d.native.setJson=async item=>{await save(item);throw Error('after native write');};
  await assert.rejects(put(d,cp(id,'z'.repeat(200000))),/after native/);
  assert.equal(d.files.size,1);
  assert.equal((await d.cold().client.get(coll,cpKey(id))).revision,1);
});
test('H 只接收 capturing，新建即完成的 run 与连续提交分离；中断后保留已完成阶段',async()=>{
  const d=lab('runsHot'),id=uuid(900),completed=uuid(901);
  await put(d,{...run(completed),phase:'completed'});
  assert.equal(pages(d,runPage).length,0);
  await put(d,run(id));
  assert.equal(pages(d,runPage)[0].rows.length,1);
  const live=d.native.setJson;
  d.native.setJson=async item=>{
    if(runPage(item.key))throw Error('before run write');
    return live(item);
  };
  await assert.rejects(put(d,{...run(id),phase:'validating'},1),/before run/);
  const cold=d.cold();
  assert.equal((await cold.client.get(coll,runKey(id))).data.phase,'capturing');
  assert.equal((await cold.client.get(coll,runKey(completed))).data.phase,'completed');
  assert.equal((await cold.client.list(coll)).length,2);
});
test('STORE-01 真实插件模拟入口从 262 跨到 263，五阶段及分支身份均保留',async()=>{
  const old=device(false), parent=await seed(old,262);
  for(const mode of ['packed','runs','runs64','runsHot','encoded']){
    const d=device('split',structuredClone(old.files),mode);
    const b=await branch(d,parent,B);
    const {foundation}=runtime(d,b,4000000);
    assert.equal((await foundation.start()).status,'ready');
    const phases=[], save=d.native.setJson;
    d.native.setJson=async item=>{
      const previous=d.files.get(fileKey(item));
      const prior=new Map(previous?.rows?.filter(Array.isArray)??[]);
      await save(item);
      const val=d.files.get(fileKey(item));
      const pairs=val?.rows??[[item.key,val]];
      for(const [k,v] of pairs.filter(Array.isArray)){
        if(v?.serialized===prior.get(k)?.serialized)continue;
        if(v?.format!=='qqj-tt-json-v2')continue;
        const data=JSON.parse(v.serialized).current.data;
        if(data.recordType==='run'&&data.mode==='incremental')phases.push(data.phase);
      }
    };
    addMessage(b,1);
    await foundation.reconcile('messageSent');
    const g=await graph(d.cold(),b);
    assert.equal(g.floors.length,263);assert.equal(g.root.chatId,B);
    assert.deepEqual(phases,['capturing','validating','sealing','committing','completed']);
    const key='r-'+await sha256(cpKey(g.checkpoint.id));
    const packed=pages(d).some(p=>p.rows.some(([k])=>k===key));
    assert.equal(packed,mode==='encoded');
    assert.equal((await graph(d.cold(),parent)).floors.length,262);
  }
});
