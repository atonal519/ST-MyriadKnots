import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {A,C,D,device,seed,runtime,context,graph,fileKey,transfer,uuid} from './fixture.mjs';
import {addMessage} from './series5.mjs';
import {runPage} from './runs7.mjs';
import {persistFloorBatches} from '../../src/v3/prepared-floor-batches.js';
import {sizeOf} from '../../src/tt-pages.js';

const sizes=[8,16,32,64],coll='chat-'+A;
const empty=(size,files=new Map(),mode='runsHot')=>Object.assign(device('split',files,mode),{batchSize:size});
const base=empty(0),parent=await seed(base,6);
const copy=()=>({...parent,chatMetadata:structuredClone(parent.chatMetadata),chat:structuredClone(parent.chat)});
const add=(raw,n)=>{for(let i=1;i<=n;i++)addMessage(raw,i);};
const keyOf=x=>'v3-'+x.recordType+'-'+x.id;
const root=async d=>(await d.cold().client.get(coll,'v3-root')).data;
function entries(path,value) {
  const key=path.split('/').at(-1);
  return (value?.rows??[[key,value]]).filter(x=>Array.isArray(x)&&x[1]?.serialized).map(([id,v])=>
    ({id,path,key,...JSON.parse(v.serialized)}));
}
function locate(d,id) {
  const matches=[...d.files].flatMap(([p,v])=>entries(p,v)).filter(e=>e.recordId===id);
  assert.equal(matches.length,1,id);
  return matches[0];
}
function changed(d,o) {
  const path=fileKey(o),old=new Map(entries(path,d.files.get(path)).map(v=>[v.id,v.current?.revision]));
  return entries(path,o.value).filter(v=>v.current?.revision!==old.get(v.id));
}
function observe(d,hooks={}){
  const batches=[],singles=[],phases=[],confirmed=[],reads=[], client=d.client;
  const nativeSave=d.native.setJson;
  d.native.setJson=async o=>{
    const delta=changed(d,o);
    await hooks.before?.(o,delta);
    await nativeSave(o);
    for(const row of delta)if(row.current?.data.recordType==='run')phases.push({...row.current,key:row.key});
    await hooks.after?.(o,delta);
  };
  d.client={...client,
    async putMany(c,group,opts){
      assert.ok(group.every(r=>r.data.recordType==='floor'&&r.expectedRevision===0));
      assert.ok(group.length<=d.batchSize&&sizeOf({records:group})<=1048576);
      batches.push(group.map(x=>x.recordId));
      await hooks.beforeBatch?.(group,client);
      const response=await client.putMany(c,group,opts);
      confirmed.push(...response);
      await hooks.reply?.(response);
      return response;
    },
    put(c,id,data,...args){
      if(data.recordType==='floor')singles.push(id);
      return client.put(c,id,data,...args);
    },
    get(c,id,...args){reads.push(id);return client.get(c,id,...args);}
  };
  return {batches,singles,phases,confirmed,reads};
}
async function begin(size,hooks={},mode='runsHot'){
  const raw=copy(),d=empty(size,structuredClone(base.files),mode);
  const events=observe(d,hooks);
  const {foundation}=runtime(d,raw,4000000);
  assert.equal((await foundation.start()).status,'ready');
  return {raw,d,events,foundation};
}
const register=async (f,n)=>{
  add(f.raw,n);
  return (await f.foundation.reconcile('messageSent')).status;
};
const clean=new Map();
async function control(n){
  if(!clean.has(n)){
    const f=await begin(0);
    assert.equal(await register(f,n),'ready');
    clean.set(n,await graph(f.d.cold(),f.raw));
  }
  return clean.get(n);
}
const semantic=g=>{const {runRevision,...content}=g;return content;};
const phaseNames=events=>events.phases.map(x=>x.data.phase);
async function recover(f,size,n,expected){
  const d=empty(size,f.d.files), events=observe(d);
  const {foundation}=runtime(d,f.raw,4000000);
  assert.equal((await foundation.start()).status,'ready');
  assert.equal(events.batches.length,0);
  assert.deepEqual(events.singles.slice().sort(),expected.slice().sort());
  assert.deepEqual(phaseNames(events),['committing','completed']);
  const before=f.events.phases.at(-1);
  for(const planned of before.data.preparedRecordRefs)assert.ok(events.reads.includes(planned),planned);
  assert.ok(events.phases.every(x=>x.key===before.key&&x.data.id===before.data.id));
  assert.equal(events.phases[0].revision,before.revision+1);
  assert.equal(events.phases[1].revision,before.revision+2);
  const g=await graph(d.cold(),f.raw);
  assert.deepEqual(semantic(g),semantic(await control(n)));
  return {d,events,g};
}

for(const size of sizes){
  test('同批 '+size+' 条 + 单楼原路径，完整图与 H 相同',async()=>{
    const f=await begin(size);
    assert.equal(await register(f,65),'ready');
    assert.deepEqual(f.events.batches.map(x=>x.length),[...Array(64/size).fill(size),1]);
    assert.deepEqual(f.events.batches.flat(),f.events.phases[0].data.inputFloorIds.map(x=>'v3-floor-'+x));
    assert.deepEqual(await graph(f.d.cold(),f.raw),await control(65));
    const count=f.events.batches.length;
    addMessage(f.raw,66);
    assert.equal((await f.foundation.reconcile('messageSent')).status,'ready');
    assert.equal(f.events.batches.length,count);
    assert.equal(f.events.singles.length,1);
  });
  for(const fail of ['page2','lost']){
    test(size+' '+fail+' 停发、放锁、旧根、同 run 逐键续写',async()=>{
      let pages=0,finished=false,drained=false,readRoot,release;
      const gate=new Promise(resolve=>{release=resolve;});
      let f;
      const hooks={
        async before(o,rows){
          if(!rows.some(x=>x.current.data.recordType==='floor'))return;
          pages++;
          if(fail!=='page2')return;
          if(pages===1){
            await gate;
            await nextTurn();
            drained=true;
          }else if(pages===2){
            readRoot=f.d.client.get(coll,'v3-root').then(x=>({drained,head:x.data.headCheckpointId}));
            release();
            throw Error('page 2 rejected before write');
          }
        },
        async reply(){
          finished=fail==='lost'||drained;
          if(fail==='lost')throw Error('reply lost after all native writes');
        }
      };
      f=await begin(size,hooks);
      const old=await root(f.d),n=size+5;
      assert.equal(await register(f,n),'error');
      assert.ok(finished&&pages>=2);
      assert.deepEqual(await root(f.d),old);
      if(fail==='page2')assert.deepEqual(await readRoot,{drained:true,head:old.headCheckpointId});
      const ev=f.events;
      assert.equal(ev.batches.length,1);
      assert.equal(ev.singles.length,0);
      assert.deepEqual(phaseNames(ev),['capturing','validating','sealing','retryableError']);
      const saved=ev.confirmed.filter(r=>r.status===200).map(r=>r.recordId);
      const pending=ev.confirmed.filter(r=>r.status===500);
      assert.equal(saved.length+pending.length,size);
      assert.ok(saved.length>0&&(fail==='page2'?pending.length>0:pending.length===0));
      const plan=ev.phases[0].data.inputFloorIds.map(x=>'v3-floor-'+x);
      const retained=saved.map(id=>locate(f.d,id));
      const missing=plan.filter(id=>!saved.includes(id));
      const done=await recover(f,size,n,missing);
      for(const prior of retained)assert.deepEqual(locate(done.d,prior.recordId),prior);
      console.log('fault',JSON.stringify({size,fail,pages,saved:saved.length,repaired:missing.length}));
    });
  }
}

for(const mode of ['initialize','incremental']){
  test(mode+' 首写 capturing 失败，H 与仅收登记失败的 H+ 对照',async()=>{
    let canonical;
    for(const policy of ['runsHot','runsHotRetry']){
      const existing=mode==='incremental';
      const d=empty(16,existing?structuredClone(base.files):new Map(),policy);
      const raw=existing?copy():context(A,'首轮建档',[{is_user:true,mes:'开场',send_date:'start'}]);
      let blocked,runBytes=0;
      const events=observe(d,{
        before(o,delta){
          const run=delta.find(x=>x.current.data.phase==='capturing');
          if(run&&!blocked){blocked=run.recordId;throw Error('before first capturing');}
        },
        after(o,delta){if(delta.some(x=>x.recordId===blocked))runBytes+=sizeOf(o.value);}
      });
      const {foundation}=runtime(d,raw);
      if(existing)assert.equal((await foundation.start()).status,'ready');
      add(raw,24);
      assert.equal((await (existing?foundation.reconcile('messageSent'):foundation.start())).status,'error');
      if(existing)assert.deepEqual(await root(d),await root(base));
      else await assert.rejects(d.cold().client.get(coll,'v3-root'),e=>e.status===404);
      assert.deepEqual(phaseNames(events),['retryableError']);
      const first=locate(d,blocked);
      assert.equal(first.current.revision,1);
      assert.equal(first.current.data.mode,mode);
      assert.equal(runPage(first.key),policy==='runsHotRetry');
      const restart=empty(16,d.files,policy);
      const resumed=observe(restart,{after(o,delta){if(delta.some(x=>x.recordId===blocked))runBytes+=sizeOf(o.value);}});
      assert.equal((await runtime(restart,raw).foundation.start()).status,'ready');
      assert.deepEqual(phaseNames(resumed),['committing','completed']);
      assert.equal(resumed.batches.length,0);
      assert.equal(resumed.singles.length,24);
      assert.equal(locate(restart,blocked).path,first.path);
      assert.equal(locate(restart,blocked).current.revision,3);
      const g=await graph(restart.cold(),raw);
      assert.equal(g.run.phase,'completed');
      assert.equal(keyOf(g.run),blocked);
      canonical??=g;assert.deepEqual(g,canonical);
      if(existing)assert.deepEqual(semantic(g),semantic(await control(24)));
      console.log('retry',JSON.stringify({mode,policy,key:first.key,runBytes,files:d.files.size,total:d.io.bytes+restart.io.bytes}));
    }
  });
}

test('摘要失败审计独立 ID 不进 H+ 专页，旧键不随单写或批写改位置',async()=>{
  const d=empty(16,new Map(),'runsHotRetry');
  await d.client.health();
  const data=(n,mode,phase)=>({id:uuid(n),recordType:'run',chatId:A,schemaVersion:3,mode,phase});
  const audit=data(1,'localReextract','retryableError');
  const stage=data(2,'incremental','committing');
  const special=data(3,'initialize','capturing');
  const list=[audit,stage,special];
  const write=async(records,rev)=>{
    const result=await d.client.putMany(coll,records.map(x=>({recordId:keyOf(x),data:x,expectedRevision:rev})));
    assert.ok(result.every(x=>x.status===200));
  };
  await write(list,0);
  const locations=list.map(x=>locate(d,keyOf(x)).key);
  assert.deepEqual(locations.map(runPage),[false,false,true]);
  await write([{...stage,phase:'capturing'},{...special,phase:'completed'}],1);
  await d.cold().client.put(coll,keyOf(stage),{...stage,phase:'retryableError'},2);
  assert.deepEqual(list.map(x=>locate(d,keyOf(x)).key),locations);
});

test('根已发布时导出 committing 记忆包，异聊天导入后冷开原位补 completed',async()=>{
  let snapshot;
  const f=await begin(16,{after(o,delta){
    if(delta.some(x=>x.recordId==='v3-root'))snapshot=structuredClone(f.d.files);
  }});
  assert.equal(await register(f,17),'ready');
  const from=empty(16,snapshot),g=await graph(from.cold(),f.raw);
  assert.equal(g.run.phase,'committing');
  const archive=await (await transfer(from,f.raw)).exportCurrent();
  assert.ok(archive.text.includes('"committing"'));
  const copy=context(C,'恢复到新聊天',structuredClone(f.raw.chat)),d=empty(16);
  const importer=await transfer(d,copy,D);
  await importer.importPreview(await importer.preview(archive.text));
  const imported=await graph(d.cold(),copy);
  assert.equal(imported.run.phase,'committing');
  const key=keyOf(imported.run),first=locate(d,key);
  assert.equal(runPage(first.key),false);
  const restart=empty(16,d.files),events=observe(restart);
  assert.equal((await runtime(restart,copy).foundation.start()).status,'ready');
  assert.deepEqual(phaseNames(events),['completed']);
  assert.equal(events.batches.length+events.singles.length,0);
  assert.equal(restart.io.writes,1);
  const after=await graph(restart.cold(),copy);
  assert.deepEqual(after.root,imported.root);
  assert.deepEqual(after.floors,imported.floors);
  assert.equal(after.run.id,imported.run.id);
  assert.equal(after.run.phase,'completed');
  assert.equal(locate(restart,key).path,first.path);
  assert.equal(after.runRevision,imported.runRevision+1);
  const again=restart.cold();
  assert.equal((await runtime(again,copy).foundation.start()).status,'ready');
  assert.equal(again.io.writes,0);
  console.log('import',JSON.stringify({phase:g.run.phase,after:after.run.phase,revision:after.runRevision,key:first.key,writes:restart.io.writes}));
});

for(const same of [true,false])test('409 回读'+(same?'同内容复用':'异内容停止并保留同批成功项'),async()=>{
  let winner;
  const f=await begin(8,{async beforeBatch(group,client){
    if(winner)return;
    const {recordId,data}=group[2];
    winner=recordId;
    const value=structuredClone(data);
    if(!same)value.hostLocator.messageIndex+=50;
    await client.put(coll,winner,value,0);
  }});
  const old=await root(f.d);
  assert.equal(await register(f,19),same?'ready':'error');
  const ev=f.events;
  assert.equal(ev.confirmed[2].status,409);assert.ok(ev.reads.includes(winner));
  assert.equal(locate(f.d,winner).current.revision,1);
  assert.equal(ev.batches.length,same?3:1);
  for(const id of ev.batches[0])assert.equal(locate(f.d,id).current.revision,1);
  if(same)assert.deepEqual(await graph(f.d.cold(),f.raw),await control(19));
  else{
    assert.equal(ev.phases.at(-1).data.failedItems[0].code,'V3_STAGED_CONFLICT');
    assert.deepEqual(await root(f.d),old);
    const again=empty(8,f.d.files), probe=observe(again);
    assert.equal((await runtime(again,f.raw).foundation.start()).status,'error');
    assert.equal(probe.batches.length,0);
    assert.deepEqual(await root(again),old);
    assert.equal(locate(again,winner).current.revision,1);
  }
});

test('短数组先认冲突，缺项、稀疏、顺序错、异常状态和空回包均中止',async()=>{
  const rows=Array.from({length:9},(_,index)=>({id:String(index)}));
  const good=rows.slice(0,8).map(row=>({recordId:row.id,status:'saved'}));
  const sparse=[...good];delete sparse[2];
  for(const result of [[{status:'conflict'}],good.slice(0,5),sparse,good.slice().reverse(),
    [...good.slice(0,7),{recordId:'7',status:'pending'}],null]){
    let calls=0;
    const mock={recordKey:x=>x.id,async putRecords(){calls++;return result;}};
    await assert.rejects(persistFloorBatches(mock,rows,8,undefined,()=>{}),{
      code:result?.[0]?.status==='conflict'?'V3_STAGED_CONFLICT':'V3_STORE_BATCH_RESPONSE_INVALID'});
    assert.equal(calls,1);
  }
  for(const limit of [1,65,8.5])await assert.rejects(persistFloorBatches({},rows,limit),RangeError);
});

test('操作失效后不发下一包，不写检查点或新根',async()=>{
  const f=await begin(8,{reply(){f.foundation.invalidate();}});
  const old=await root(f.d);
  // invalidate() clears the active operation and publishes idle. A response
  // from the old epoch must not publish over this state.
  assert.equal(await register(f,18),'idle');
  assert.equal(f.foundation.getState().status,'idle');
  assert.equal(f.events.batches.length,1);
  assert.deepEqual(await root(f.d),old);
  const cp=f.events.phases[0].data.preparedRecordRefs.at(-1);
  await assert.rejects(f.d.cold().client.get(coll,cp),e=>e.status===404);
});

test('按 UTF-8 1 MiB 在 8 条以内再拆包，检查实际回读',async()=>{
  const sizes=[];
  const f=await begin(8,{beforeBatch(group){sizes.push(sizeOf({records:group}));}});
  add(f.raw,6);
  for(const m of f.raw.chat.slice(-12).filter(x=>!x.is_user)){
    m.mes+='大'.repeat(75000);
    m.swipes[0]=m.mes;
  }
  assert.equal((await f.foundation.reconcile('messageSent')).status,'ready');
  assert.deepEqual(f.events.batches.map(x=>x.length),[4,2]);
  assert.ok(sizes.every(n=>n<1048576)&&sizes.reduce((n,k)=>n+k,0)>1048576);
  assert.equal((await graph(f.d.cold(),f.raw)).floors.length,12);
  console.log('packets',JSON.stringify(sizes));
});

test('原生 ST 风格单写后端无批能力，保留单条 CAS 兼容回退',async()=>{
  const d=empty(16,structuredClone(base.files)),raw=copy(),client=d.client;
  let fallbacks=0,writes=0;
  d.client={...client,async putMany(){fallbacks++;return null;},
    put(c,id,data,...args){if(data.recordType==='floor')writes++;return client.put(c,id,data,...args);}};
  const {foundation}=runtime(d,raw);
  assert.equal((await foundation.start()).status,'ready');
  add(raw,19);
  assert.equal((await foundation.reconcile('messageSent')).status,'ready');
  assert.equal(fallbacks,2);assert.equal(writes,19);
  assert.deepEqual(await graph(d.cold(),raw),await control(19));
});

for(const failure of ['conflict','cancel'])test('1 MiB 分包首包 '+failure+' 后不发余包',async()=>{
  let f;
  f=await begin(8,{
    async beforeBatch(group,client) {
      if(failure!=='conflict')return;
      const {recordId,data}=group[1],different=structuredClone(data);
      different.hostLocator.messageIndex+=50;
      await client.put(coll,recordId,different,0);
    },
    reply(){if(failure==='cancel')f.foundation.invalidate();}
  });
  const old=await root(f.d);
  add(f.raw,6);
  for(const m of f.raw.chat.slice(-12).filter(x=>!x.is_user)){
    m.mes+='大'.repeat(75000);
    m.swipes[0]=m.mes;
  }
  const result=await f.foundation.reconcile('messageSent');
  assert.equal(result.status,failure==='conflict'?'error':'idle');
  assert.deepEqual(f.events.batches.map(x=>x.length),[4]);
  assert.deepEqual(await root(f.d),old);
  if(failure==='conflict'){
    assert.deepEqual(f.events.confirmed.map(x=>x.status),[200,409,200,200]);
    assert.equal(f.events.phases.at(-1).data.failedItems[0].code,'V3_STAGED_CONFLICT');
  }
});

test('第一批已确认，第二批回包丢失，续跑仅补第三批计划键',async()=>{
  let count=0;
  const f=await begin(16,{reply(){if(++count===2)throw Error('lost second response');}});
  const old=await root(f.d);
  assert.equal(await register(f,37),'error');
  assert.deepEqual(await root(f.d),old);
  assert.equal(f.events.batches.length,2);
  assert.equal(f.events.confirmed.length,32);
  const ids=f.events.phases[0].data.inputFloorIds;
  await recover(f,16,37,ids.slice(32).map(id=>'v3-floor-'+id));
});
