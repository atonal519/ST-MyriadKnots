import {A,B,device,runtime,context,graph,fileKey} from './fixture.mjs';
import {addMessage} from './series5.mjs';
import {check} from './operations.mjs';
import {inheritChat,selectChat} from '../../src/solo-target.js';
import {sha256} from '../../src/identity.js';

const now=()=>performance.now(), bytes=x=>new TextEncoder().encode(x).length;
function timer(){
  const parts={},windows={},pending={},copies={},paths=new Set(),clones=[],bodies=[],phases=Array(7).fill(0);
  let current,stamp,first,lastCopy,copyStart;
  const step=(stage,key)=>{
    const t=now();
    if(current)current.ms=t-stamp;else first=t;
    stamp=t;
    if(!key)return;
    check(!parts[key],'duplicate step '+key);
    current=parts[key]={key,stage,ms:0,hashes:0,hashBytes:0,bodyCount:0,bodyBytes:0,reads:0,found:0,readMs:0,types:{}};
  };
  const start=k=>{pending[k]=now();};
  const end=k=>{windows[k==='content'?current.key+'Content':k]=now()-pending[k];delete pending[k];};
  return {
    step,start,end,
    fingerprint(){step(current.stage,current.stage===4?'beforeFingerprint':'afterFingerprint');},
    group(values,refs,open){
      const key=values===refs.floors?'floors':values===refs.floorMemories?'memories':null;
      if(key)(open?start:end)(key);
    },
    lookup(key,value){
      const type=key.startsWith('v3-floor-memory-')?'memory':key.startsWith('v3-floor-')?'floor':'other';
      const slot=current.key+'_'+type;
      lastCopy=copies[slot]??={hits:0,misses:0,ms:0,bytes:0};
      if(value){lastCopy.hits++;clones.push(lastCopy,value.data);copyStart=now();}else lastCopy.misses++;
    },
    copied(){lastCopy.ms+=now()-copyStart;},
    body(value){current.bodyCount++;bodies.push(current,value);},
    digest(n){current.hashes++;current.hashBytes+=n;},
    read(key,found,ms){
      current.reads++;current.found+=Number(found);current.readMs+=ms;
      const type=key.split('/').at(-1).split('-')[0];
      current.types[type]=(current.types[type]??0)+1;paths.add(key);
    },
    finish(){
      step(0,null);
      // Byte conversion and distinct-value counting are outside the registration window.
      const distinct=new Set();
      for(let i=0;i<clones.length;i+=2)clones[i].bytes+=bytes(JSON.stringify(clones[i+1]));
      for(let i=0;i<bodies.length;i+=2){bodies[i].bodyBytes+=bytes(bodies[i+1]);distinct.add(bodies[i+1]);}
      for(const p of Object.values(parts))phases[p.stage]+=p.ms;
      check(Object.keys(pending).length===0&&phases.every(x=>x>0),'incomplete phases');
      for(const k of ['initialScan','initialFingerprint','preparedGraph','floorWrite','beforeScan','beforeFingerprint',
        'preGraph','assemble','storeGraph','cas','reachable','confirm','afterScan','afterFingerprint','complete']){
        check(parts[k]&&parts[k].ms>=0,'missing '+k);
      }
      for(const k of ['floors','memories','indexes'])check(windows[k]>=0&&windows[k]<=parts.assemble.ms,'overlap '+k);
      check(Math.abs(phases.reduce((a,b)=>a+b,0)-(stamp-first))<0.01,'stage sum');
      return {ms:stamp-first,phases,parts,windows,copies,distinctReads:paths.size,distinctBodies:distinct.size};
    }
  };
}

function reset(input){
  selectChat(null);check(selectChat(A)&&inheritChat(A,B),'branch');
  const d=device('split',new Map(input.files),'runsHot');
  const raw=context(B,input.chatId,structuredClone(input.chat));
  raw.chatMetadata=structuredClone(input.meta);
  return {d,raw};
}
export async function verifyInput(input){
  const {d,raw}=reset(input),g=await graph(d,raw);
  check(g.status==='ready'&&g.floors.length===input.n&&g.floorMemories.length===input.n&&!d.io.writes&&!d.io.deletes,'seed');
  const base=await sha256(JSON.stringify(g));
  check(base===input.base,'seed SHA '+base+' vs '+input.base);
  return {base,rev:g.rootRevision};
}
export async function trial(input,size,add,traced,rev){
  const {n}=input,{d,raw}=reset(input);
  d.batchSize=size;
  const client=d.client,packets=[],roots=[];
  d.client={...client,putMany(c,items,...rest){
    packets.push(items.length);
    return client.putMany(c,items,...rest);
  },put(c,key,data,v,...rest){
    if(key==='v3-root')roots.push(v);
    return client.put(c,key,data,v,...rest);
  }};
  const {foundation}=runtime(d,raw,4000000);
  const start=await foundation.start();
  check(start.status==='ready'&&d.io.writes+d.io.deletes===0&&foundation.getReachable().floors.length===n,'warmup');
  for(let i=1;i<=add;i++)addMessage(raw,n+i);
  const prior=d.io.reads,watch=traced?timer():null;
  if(watch){
    const get=d.native.tryGetJson;
    // This mock has no await. Time only its synchronous Map lookup and value clone.
    d.native.tryGetJson=o=>{
      const t=now(),p=get(o),elapsed=now()-t;
      const k=fileKey(o);watch.read(k,d.files.has(k),elapsed);
      return p;
    };
    globalThis.__r10=watch;
    watch.step(0,'entry');
  }
  const t=now();
  const state=await foundation.reconcile('messageSent');
  const ms=now()-t;
  globalThis.__r10=undefined;
  const trace=watch?.finish();
  check(state.status==='ready'&&foundation.getReachable().floors.length===n+add,'reconcile '+state.status);
  const io={...d.io,reads:d.io.reads-prior};
  if(traced)check(Object.values(trace.parts).reduce((s,p)=>s+p.reads,0)===io.reads,'read counter');
  check(packets.length===Math.ceil(add/size)&&packets.every((p,i)=>p===Math.min(size,add-i*size)),'batches '+packets);
  check(roots.length===1&&roots[0]===rev,'cas revision');
  const reader=d.cold(),g=await graph(reader,raw);
  check(g.status==='ready'&&g.floors.length===n+add&&g.floorMemories.length===n&&g.run.phase==='completed','cold');
  check(g.rootRevision===rev+1&&g.root.headCheckpointId===g.checkpoint.id&&g.root.chatId===B,'root');
  check(reader.io.writes+reader.io.deletes===0,'cold write');
  if(n<500)check(raw.chat[12].extra.reasoning===input.chat[12].extra.reasoning&&
    JSON.stringify(raw.chat[18].swipes)===JSON.stringify(input.chat[18].swipes),'QA');
  return {n,size,add,traced,ms,io,packets,rev:g.rootRevision,graph:await sha256(JSON.stringify(g)),trace};
}
