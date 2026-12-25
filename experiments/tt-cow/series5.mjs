import { device,seed,branch,B,graph,editor,runtime,fileKey } from './fixture.mjs';
import { measure } from './sync.mjs';
import { prepareImage } from './compact.mjs';
import { SEG } from './checkpoint5.mjs';
import { check } from './operations.mjs';
import { sizeOf } from '../../src/tt-pages.js';
import { selectChat,inheritChat } from '../../src/solo-target.js';
import { A } from './fixture.mjs';

const time=t=>+(performance.now()-t).toFixed(1);
export function countIO(dev) {
  let keys=new Set(),bytes=0,writes=0;
  const native=dev.native,save=native.setJson;
  native.setJson=async o=>{
    await save(o);keys.add(fileKey(o));bytes+=sizeOf(o.value);writes++;
  };
  return ()=>{
    const e=dev.events.splice(0);
    const result={bytes,writes,touched:keys.size,cp:e.reduce((s,v)=>s+v.bytes,0),events:e.length,
      sealed:e.flatMap(v=>v.changed),reused:e.reduce((s,v)=>s+v.reused,0)};
    if(e.length)result.last=e.at(-1);
    keys.clear();bytes=writes=0;return result;
  };
}
export function plan(d,chats) {
  const s=measure(d.files,chats); check(s.pullBody===s.pushBody);
  return {files:s.files,storeBytes:s.bytes,plan:s.pullBody,segments:[...d.files.keys()].filter(p=>p.startsWith(SEG+'/')).length};
}
const median=a=>a.slice().sort((a,b)=>a-b)[a.length>>1];
export async function cold(d,b,expected,runs=1) {
  const samples=[];let g;
  for(let i=0;i<runs;i++) {
    const reader=d.cold(),t=performance.now();
    g=await graph(reader,b);
    samples.push(time(t));
    check(g.status==='ready' && g.floors.length===expected,'cold read failed');
  }
  return {g,coldMs:median(samples),samples};
}
export function addMessage(b,i) {
  const mes='第'+i+'次离线追加。今天的档案已校对。';
  b.chat.push({is_user:false,is_system:false,mes,swipes:[mes],swipe_id:0},
    {is_user:true,is_system:false,mes:'继续'+i,send_date:'append-'+i});
}
export async function series({n,messages,missing=0,steps=1,rounds=1,groups=['raw','gzip','segments'],emit=()=>{}}) {
  const baseline=device(false);
  const a=await seed(baseline,n,{messages,missing});
  const source=(await prepareImage(baseline.files,a,'split')).files;
  const output=[];
  let canonical;
  for(const mode of groups) {
    selectChat(null);selectChat(A);
    const d=device('split',structuredClone(source),mode),take=countIO(d);
    const started=performance.now(),b=await branch(d,a,B);
    const ms=time(started);
    check(inheritChat(A,B));
    const chats=[a,b];
    const row={mode,n,missing,steps};
    const fork=take();
    const {g,...timing}=await cold(d,b,n,rounds);
    const json=JSON.stringify(g);
    canonical??=json;
    check(json===canonical,'V3 branch graph mismatch');
    check(g.floorMemories.length===n-(missing?1:0),'unexpected inherited coverage');
    row.branch={ms,...fork,...plan(d,chats),...timing};
    emit({mode,stage:'fork',...row.branch});
    if(missing) {
      const memory=await editor(d,b);
      take();
      await memory.extractFloor(g.floors[missing-1].id);
      const io=take();
      const {g:after,...cost}=await cold(d,b,n,rounds);
      check(after.floorMemories.length===n && after.floorMemories.some(x=>x.floorId===g.floors[missing-1].id),'missing fill');
      row.fill={...io,...plan(d,chats),...cost};
      emit({mode,stage:'fill',...row.fill});
    }
    if(steps) {
      const dev=d.cold(),read=countIO(dev),{foundation}=runtime(dev,b,4000000);
      check((await foundation.start()).status==='ready');
      read();
      const per=[];
      for(let i=1;i<=steps;i++) {
        addMessage(b,i);
        const start=performance.now();
        await foundation.reconcile('messageSent');
        const elapsed=time(start);
        const io=read();
        check(foundation.getReachable().floors.length===n+i&&io.events===1,'append failed '+i);
        const item={i,elapsed,...io};
        if(i===1||i===steps||i%16===0||(n+i)%128===0) {
          Object.assign(item,plan(dev,chats));
          emit({mode,stage:'append',...item});
        } else delete item.last;
        per.push(item);
      }
      const {g:final,...cost}=await cold(dev,b,n+steps,rounds);
      check(final.floorMemories.length===n,'unexpected loss after append');
      const sum=k=>per.reduce((s,x)=>s+x[k],0);
      row.append={...cost,...plan(dev,chats),cp:sum('cp'),written:sum('bytes'),writes:sum('writes'),p50Ms:median(per.map(x=>x.elapsed)),per};
    }
    output.push(row);
  }
  return output;
}
