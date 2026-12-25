// No browser profile or TT process. Only the synthetic device holds these locks.
import {A,B,C,context,device,runtime,graph,fileKey} from './fixture.mjs';
import {addMessage} from './series5.mjs';
import {check} from './operations.mjs';
import {selectChat,inheritChat} from '../../src/solo-target.js';
import {sha256} from '../../src/identity.js';
import {sizeOf} from '../../src/tt-pages.js';
const name=id=>'chat-'+id, root='v3-root';
const now=()=>performance.now(), ms=n=>+n.toFixed(3);
const clone=x=>structuredClone(x);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const digest=x=>sha256(JSON.stringify(x));
const asChat=(b,id=B)=>Object.assign(context(id,b.chatId,clone(b.chat)),{chatMetadata:clone(b.chatMetadata)});

// The other foreground chat has fully validated checkpoint graphs. Replay only
// its last publishing step during contention, in the original revision order.
export async function prepareOther(count){
  const d=device('split',new Map(),'runsHot');
  const raw=context(C,'前台合成聊天',[{is_user:true,mes:'开场',send_date:'start'}]);
  addMessage(raw,1);
  const {foundation}=runtime(d,raw,8500000);
  check((await foundation.start()).status==='ready','alternate start');
  const initial=await d.client.get(name(C),root);
  const entry=[...d.files].find(([,v])=>v.serialized&&JSON.parse(v.serialized).recordId===root);
  check(entry,'standalone alternate root');
  const roots=[];
  for(let i=0;i<count;i++){
    addMessage(raw,i+2);
    check((await foundation.reconcile('messageSent')).status==='ready','alternate prepare');
    const next=await d.client.get(name(C),root);
    check(next.revision===initial.revision+i+1,'alternate revisions');
    roots.push(next);
  }
  d.files.set(...entry);
  check((await graph(d.cold(),raw)).floors.length===1,'initial alternate graph');
  return {initial,roots,files:[...d.files],raw:{chat:raw.chat,chatMetadata:raw.chatMetadata,chatId:raw.chatId}};
}

export function select(){
  selectChat(null);
  check(selectChat(A)&&inheritChat(A,B),'select branch');
}

function track(d,other,rotation){
  const original=d.client, samples=[], todo=[], arrivals=[], waiting=[];
  let publishing=0,stepIndex=0,packet=0,extraBytes=0;
  const pulse=[];
  // MessageChannel measures delay to the next runnable foreground task,
  // independently of the time to get a successful storage response.
  const post=()=>{
    const channel=new MessageChannel(),start=now();
    const promise=new Promise(resolve=>{
      channel.port1.onmessage=()=>{
        pulse.push(ms(now()-start));channel.port1.close();channel.port2.close();resolve();
      };
    });
    channel.port2.postMessage(0);
    todo.push(promise);
  };
  const tagged=async(kind,run,meta={})=>{
    const item={kind,...meta,start:now()};
    arrivals.push(item);
    const response=await run();
    const end=now();
    check(item.queued!=null&&item.entered>=item.queued&&item.exit>=item.entered&&end>=item.exit,'unmatched lock '+kind);
    const {start,queued,entered,exit}=item;
    samples.push({kind,...meta,step:stepIndex,queue:ms(entered-queued),execute:ms(exit-entered),
      overhead:ms(queued-start+end-exit),total:ms(end-start)});
    return response;
  };
  const enqueue=kind=>{
    const prev=publishing?other.roots[publishing-1]:other.initial;
    if(kind==='success'){
      const next=other.roots[publishing++];
      todo.push(tagged(kind,()=>original.put(name(C),root,next.data,prev.revision)).then(saved=>{
        check(saved.revision===next.revision&&same(saved.data,next.data),'foreground publication');
      }));
    }else if(kind==='conflict'){
      todo.push(tagged(kind,()=>original.put(name(C),root,prev.data,0).then(
        ()=>{throw Error('409 accepted');},err=>check(err.status===409,'409 missing'))));
    }else if(kind==='read'){
      todo.push(tagged(kind,()=>original.get(name(C),root)).then(g=>{
        check(g.revision===prev.revision&&same(g.data,prev.data),'foreground read');
      }));
    }
  };
  // Observes the existing queue's Map.set and navigator.locks boundary. No
  // timed sleeps, replacement of the queue algorithm or adding host hooks.
  d.globalRef[Symbol.for('qqj.bainiao.tt.locks.v1')]=new class extends Map{
    set(k,v){
      const item=arrivals.shift();
      if(item)item.queued=now();
      waiting.push(item);
      return super.set(k,v);
    }
  }();
  d.globalRef.navigator={locks:{async request(key,action){
    const item=waiting.shift();
    if(!item)return action();
    item.entered=now();
    if(item.kind==='floor'&&item.probe){post();enqueue(item.probe);}
    try{return await action();}finally{item.exit=now();}
  }}};
  const write=d.native.setJson;
  d.native.setJson=async o=>{
    if(o.value.serialized&&o.value.serialized.includes('"collection":"'+name(C)+'"'))extraBytes+=sizeOf(o.value);
    return write(o);
  };
  d.client={...original,
    async putMany(c,values,...args){
      check(c===name(B)&&values.every(x=>x.data.recordType==='floor')&&values.length<=d.batchSize,'unexpected packet');
      const index=packet++;
      // Equal probe counts. Probe the same floor offsets for both batch sizes.
      const offset=index*d.batchSize;
      const probe=values.length<16||offset>=128||offset%32!==0?null:
        ['read','success','conflict',null][(offset/32+rotation+stepIndex)%4];
      return tagged('floor',()=>original.putMany(c,values,...args),{count:values.length,probe,offset});
    },
    async put(c,id,data,rev,...args){
      if(id!==root)return original.put(c,id,data,rev,...args);
      check(c===name(B),'wrong main chat');
      const next=await tagged('main',()=>original.put(c,id,data,rev,...args));
      check(next.revision===rev+1&&same(next.data,data),'main publication');
      return next;
    }
  };
  return {samples,pulse,extra:()=>extraBytes,
    reset(i){stepIndex=i;packet=0;},
    async drain(){
      await Promise.all(todo.splice(0));
      check(!arrivals.length&&!waiting.length,'lock imbalance');
      const confirmed=await original.get(name(C),root);
      const expected=publishing?other.roots[publishing-1]:other.initial;
      check(confirmed.revision===expected.revision&&same(confirmed.data,expected.data),'read back foreground commit');
    }};
}

export async function trial(input,size,rotation){
  select();
  const {child,other,steps}=input;
  const d=device('split',new Map([...input.files,...other.files]),'runsHot');
  // Optional Windows disk sensitivity check. The immutable base is warmed
  // identically, each changed key must be persisted before acknowledging it.
  if(input.disk){
    const save=d.native.setJson,read=d.native.tryGetJson,changed=new Set();
    d.native.setJson=async o=>{
      const key=fileKey(o);
      await globalThis.diskWrite(key,JSON.stringify(o.value));
      await save(o);changed.add(key);
    };
    d.native.tryGetJson=async o=>{
      const key=fileKey(o);
      if(!changed.has(key))return read(o);
      d.io.reads++;
      return {found:true,value:JSON.parse(await globalThis.diskRead(key))};
    };
  }
  d.batchSize=size;
  const raw=asChat(child);
  check(d.files.size===input.files.length+other.files.length,'address collision');
  const io=track(d,other,rotation);
  const {foundation}=runtime(d,raw,4000000);
  check((await foundation.start()).status==='ready'&&d.io.writes===0,'main start');
  const times=[];
  let pos=foundation.getReachable().floors.length;
  for(const [i,n] of steps.entries()){
    io.reset(i);
    for(let j=0;j<n;j++)addMessage(raw,++pos);
    const t=now();
    const state=await foundation.reconcile('messageSent');
    times.push(ms(now()-t));
    check(state.status==='ready'&&foundation.getReachable().floors.length===pos,'registration failed');
    await io.drain();
  }
  const {samples,pulse}=io,events=k=>samples.filter(x=>x.kind===k);
  const expected=steps.filter(n=>n>=128).length;
  for(const k of ['success','conflict','read'])check(events(k).length===expected,'foreground count '+k);
  check(events('main').length===steps.length&&pulse.length===expected*3,'telemetry');
  const packets=events('floor');
  check(packets.length===steps.reduce((a,n)=>a+Math.ceil(n/size),0),'packets');
  const reader=d.cold(),g=await graph(reader,raw),front=await graph(reader,asChat(other.raw,C));
  check(g.status==='ready'&&g.floors.length===pos&&g.run.phase==='completed','cold main');
  check(front.status==='ready'&&front.floors.length===expected+1&&same(front.root,other.roots.at(-1).data),'cold foreground');
  check(reader.io.writes+reader.io.deletes===0,'cold writes');
  if(input.qa){
    check(raw.chat[12].extra.reasoning===child.chat[12].extra.reasoning&&same(raw.chat[18].swipes,child.chat[18].swipes),'QA');
  }
  return {size,rotation,ms:ms(times.reduce((a,b)=>a+b,0)),steps:times,slowest:Math.max(...packets.map(x=>x.total)),
    samples,pulse,graph:await digest(g),front:await digest(front),bytes:d.io.bytes-io.extra(),writes:d.io.writes-expected};
}
