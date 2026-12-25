// In-memory, single reconcile scope. No strings from the chat or snapshots are exported.
const now=()=>performance.now();
const encoder=new TextEncoder();
const bytes=v=>encoder.encode(JSON.stringify(v)).byteLength;
const overlap=(a,b,x,y)=>Math.max(0,Math.min(b,y)-Math.max(a,x));
function union(ranges){
  let end=-Infinity,ms=0;
  for(const [a,b] of ranges.sort((p,q)=>p[0]-q[0])){
    ms+=Math.max(0,b-Math.max(end,a));end=Math.max(end,b);
  }
  return ms;
}
export function timeline12(){
  const parts=[],spans=[],open=new Map(),refs={},hash={},yields=[],stats={};
  let part,first,last,started;
  function step(phase,key){
    const t=now();
    if(part)part.b=t;
    part={phase,key,a:t};parts.push(part);
  }
  function begin(key){
    if(open.has(key))throw Error('overlap '+key);
    open.set(key,{key,in:part.key,a:now()});
  }
  function end(key){
    const t=now(),s=open.get(key);
    if(!s)throw Error('no open '+key);
    open.delete(key);s.b=t;spans.push(s);
  }
  function total(key,elapsed){
    const k=part.key+'.'+key;
    const s=stats[k]??={calls:0,ms:0,max:0};
    s.calls++;s.ms+=elapsed;s.max=Math.max(s.max,elapsed);
  }
  const api={
    step,begin,end,total,
    stage(key){step(part.phase,key);},
    fingerprint(){step(part.phase,part.phase===4?'beforeFingerprint':'afterFingerprint');},
    part(){return part.key;},
    yieldAt(index,after){yields.push([now(),part.key,index,after?1:0]);},
    input(key,value){refs[key]??=value;},
    // Only the direct call sites for canonicalContent arm the counter. A
    // digest is counted when the real byte array reaches sha256Bytes.
    canonical(){started=now();},
    take(n){
      if(started===undefined)return;
      const t=started;started=undefined;
      const g=hash[part.key]??={count:0,bytes:0,dispatch:0,hex:0,ranges:[]};
      g.count++;g.bytes+=n;
      return {g,t};
    },
    submit(x){if(x)x.g.dispatch+=now()-x.t;},
    finish(x,t){
      if(!x)return;
      const b=now();x.g.hex+=b-t;x.g.ranges.push([x.t,b]);
    }
  };
  return {
    start(){
      first=performance.mark('r12.begin').startTime;
      globalThis.__m12=api;step(0,'entry');
    },
    stop(){
      last=performance.mark('r12.end').startTime;
      part.b=last;globalThis.__m12=undefined;
    },
    summarize(tasks){
      if(open.size||started!==undefined||!last)throw Error('unclosed spans '+[...open.keys()]);
      const inputs=Object.fromEntries(Object.entries(refs).map(([k,v])=>[k,bytes(v)]));
      const ranges=[];
      for(const [k,g] of Object.entries(hash)){
        const parent=parts.find(p=>p.key===k);
        if(!parent||g.ranges.length!==g.count||g.ranges.some(([a,b])=>a<parent.a||b>parent.b))throw Error('orphan SHA '+k);
        g.wall=union(g.ranges);
        g.graphMs=parent.b-parent.a;
        g.windowPct=g.wall/g.graphMs*100;
        g.syncPct=(g.dispatch+g.hex)/g.graphMs*100;
        ranges.push({key:'digestWindow',in:k,a:g.ranges[0][0],b:Math.max(...g.ranges.map(r=>r[1]))});
        delete g.ranges;
      }
      let yieldedMs=0;
      for(let i=0;i<yields.length;i+=2){
        const [a,key,index,pre]=yields[i],[b,key2,index2,post]=yields[i+1];
        if(key!==key2||index!==index2||pre||!post)throw Error('yield mismatch');
        yieldedMs+=b-a;
      }
      const within=tasks.filter(e=>e.startTime<last&&e.startTime+e.duration>first);
      const convert=s=>({...s,a:s.a-first,b:s.b-first});
      const intervals=[...spans,...ranges].sort((a,b)=>a.a-b.a).map(convert);
      return {origin:first,duration:last-first,inputs,parts:parts.map(convert),spans:intervals,hash,stats,
        yieldedMs,yields:yields.map(([t,...args])=>[t-first,...args]),
        tasks:within.map(e=>[e.startTime-first,e.duration])};
    }
  };
}
// Keep overlaps, including children, separate. Never sum overlapping wall windows.
export function attribute(timeline,a,ms){
  const b=a+ms;
  const rows=list=>list.map(s=>[s.key,s.in,overlap(a,b,s.a,s.b)]).filter(r=>r[2]>0).sort((x,y)=>y[2]-x[2]);
  const yields=timeline.yields.filter(([t])=>t>=a&&t<b);
  return {a,ms,inside:overlap(a,b,0,timeline.duration),
    parts:rows(timeline.parts).map(([key,,duration])=>[key,duration]),spans:rows(timeline.spans),
    yieldCount:yields.length,prevYield:timeline.yields.findLast(([t])=>t<a)??null,
    nextYield:timeline.yields.find(([t])=>t>=b)??null};
}
