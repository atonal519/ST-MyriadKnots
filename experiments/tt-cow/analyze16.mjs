import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha} from './build11.mjs';
import {med,sum} from './analyze13.mjs';
const ref=JSON.parse(readFileSync('measurements-round15.json'));
const seeds=JSON.parse(readFileSync('measurements-round11.json')).env;
const caps=[0,64,128,256],types=['op','epoch','host','root','input','other'];
const matchKeys=['entryMatch','orphanMatch','stableMatch','sealMatch'];
const group=(list,fn)=>Object.values(Object.groupBy(list,fn));
const span=list=>[Math.min(...list),Math.max(...list)];
const peak=r=>r.long[0]?.[1]??null;
const same=r=>[r.platform,r.n,r.add,r.cycle].join('/');
const total=(list,fn)=>sum(list.map(fn));
const maybe=(list,fn)=>list.some(s=>fn(s)==null)?null:total(list,fn);
const overlap=([a,len],x,z)=>Math.max(0,Math.min(a+len,z)-Math.max(x,a));
function validate(r,mode){
  const q=r.probe,prior=ref.archives[mode==='qa'?'qa':'full'];
  const check=prior.checks.find(c=>c.n===r.n&&c.add===r.add);
  assert.ok(check);
  assert.deepEqual([r.size,r.limit,r.budget],[16,mode==='qa'?8:128,128]);
  assert.deepEqual([r.root,r.checkpoint,r.graph,r.rev],[check.root,check.checkpoint,check.graph,check.rev]);
  assert.deepEqual([r.io.reads-r.extraReads,r.io.writes,r.io.deletes],[check.io.reads,check.io.writes,check.io.deletes]);
  assert.deepEqual(r.packets,check.packets);
  assert.equal(r.scans.length,3);
  assert.ok(r.scans.every((s,i)=>!s.fallback&&s.hits===(i?r.n+r.add:0)));
  assert.deepEqual(r.series.map(s=>s.phase),['prepare','pre','store']);
  assert.deepEqual(r.series.map(s=>s.sha),check.sha);
  for(const g of r.series){
    assert.deepEqual(g.inputs,check.inputs);
    assert.equal(g.turns,total(Object.values(g.inputs),it=>Math.ceil(it.count/r.limit)));
    assert.equal(g.turns,g.batches.length);
    assert.ok(g.batches.every((b,i)=>b.via===((i+1)%8?'port':'timer')));
  }
  const v=prior.samples.find(c=>c.n===r.n&&c.add===r.add&&c.profile&&c.platform===r.platform&&c.cycle===0);
  for(const k of ['counts','changed','indexes','bytes','project'])assert.deepEqual(q[k],v.probes[k]);
  assert.equal(v.assembly,r.assembly.batches.filter(x=>x.via!=='tail').length);
  assert.deepEqual(r.assembly.batches.map(x=>[x.floors,x.memories,x.floorsBytes,x.memoriesBytes,x.joins,x.via]),
    sequence[mode==='qa'?'qa':'full'].get([r.n,r.add,r.platform].join('/')));
  assert.deepEqual(q.counts,{validated:r.n,created:r.add,frozen:0,reviewKeep:0});
  assert.equal(q.bytes.changed+q.changed.any,0);
  const count=r.cap?Math.ceil(r.n/r.cap):1;
  assert.equal(q.slices.length,count);
  assert.equal(r.extraReads,count>1?count:0);
  assert.equal(q.edges.filter(e=>e.name.endsWith('.input')).length,r.extraReads);
  assert.equal(total(q.slices,s=>s.bytes),q.bytes.validated);
  for(const [i,s] of q.slices.entries()){
    const tail=i===count-1;
    assert.equal(s.via,tail?'tail':(i+1)%8?'port':'timer');
    assert.equal(s.completed,tail?r.n:(i+1)*r.cap);
    assert.equal(s.index,s.completed+(tail?r.add:0));
    assert.equal(s.count,r.cap?Math.min(r.cap,r.n-i*r.cap):r.n);
    assert.equal(s.validated,s.count);
    assert.equal(s.changed+s.changedBytes+s.frozen+s.reviewKeep,0);
    assert.equal(s.created,tail?r.add:0);
  }
  assert.equal(q.matches.length,4);
  const uniq=k=>new Set(q.matches.map(v=>v[k])).size;
  for(const k of ['fg','floorItems','candidateItems','result'])assert.equal(uniq(k),1,k);
  assert.equal(uniq('resultGeneration'),4);
  assert.equal(uniq('cg'),2);
  for(const [i,m] of q.matches.entries()){
    assert.deepEqual([m.nf,m.nc,m.matched,m.missing,m.extra,m.issues],[r.n,r.n+r.add,r.n,0,r.add,0]);
    assert.equal(m.cg===q.matches[0].cg,i<3);
  }
  assert.equal(!!r.cpu,mode==='trace'||mode==='smoke');
  assert.equal(q.edges.length,new Set(q.edges.map(e=>e.name)).size);
  for(const [i,e] of q.edges.entries()){
    const next=q.edges[i+1];
    assert.ok(e.ms>=0&&(!next||Math.abs(e.a+e.ms-next.a)<0.01));
    if(r.cpu){
      const u=r.cpu.spans[i];
      assert.ok(Number.isFinite(u.cpu)&&u.cpu>=0&&u.first<=u.last);
      if(next)assert.equal(u.last,r.cpu.spans[i+1].first);
    }
  }
}
const prior14=JSON.parse(readFileSync('measurements-round14.json')).archives;
const sequence=Object.fromEntries(['full','qa'].map(m=>[m,new Map(prior14[m].samples
  .filter(s=>s.key.endsWith('/128')&&s.cycle===0)
  .map(s=>[s.key.split('/').slice(0,3).join('/'),s.batches.map(b=>[...b.slice(0,5),b[9]])]))]));
// A long task that starts before reconcile resolves may include work by its caller.
// Keep the original duration and audit the part inside the measured interval.
function auditWindow(r,first,tail){
  const [prepare,pre,store]=r.series;
  const bounds={prepare:[prepare.a,prepare.z],pre:[pre.a,pre.z],assembly:[r.marks.assemble,r.marks.assembled],
    store:[store.a,store.z],cas:r.marks.cas,postScan:r.marks.afterScan,end:r.ms};
  const phase=([a,ms])=>{
    if(a>=bounds.postScan)return 'postScan';
    if(a>=bounds.cas)return 'commit';
    if(a>=store.a)return 'store';
    if(a>=r.marks.assemble)return 'assembly';
    if(a>=pre.z)return 'preToAssembly';
    if(a>=pre.a)return 'pre';
    if(a>=prepare.z)return 'prepareToPre';
    if(overlap([a,ms],first.start,first.start+first.ms)>0)return 'first';
    if(overlap([a,ms],tail.start,tail.start+tail.ms)>0)return 'tail';
    if(a>=prepare.a)return 'prepare';
    return 'earlier';
  };
  const tasks=r.long.map(t=>({where:phase(t),ms:t[1],inside:overlap(t,0,r.ms),over:Math.max(0,t[0]+t[1]-r.ms)}));
  const winner=tasks.toSorted((a,b)=>b.inside-a.inside)[0];
  return {bounds,first:tasks[0]??null,clipped:winner??null,contained:tasks.find(t=>!t.over)??null};
}
function extract(r){
  const {probe:q,cap,n,add,platform,cycle,ms,long,extraReads,io}=r;
  const indices=Object.fromEntries(q.edges.map((v,i)=>[v.name,i]));
  function index(k){assert.ok(k in indices,k);return indices[k];}
  const edge=k=>q.edges[index(k)],at=k=>edge(k).a;
  const cpu=(a,z)=>r.cpu?total(r.cpu.spans.slice(index(a),index(z)),v=>v.cpu):null;
  const task=k=>r.cpu?.spans[index(k)].first??null;
  const tasks=r.cpu?.tasks??[];
  const sub=(a,z)=>{
    const start=at(a),end=at(z);
    assert.ok(end>=start);
    const hit=long.findIndex(t=>overlap(t,start,end)>0);
    return {start,ms:end-start,cpu:cpu(a,z),first:task(a),last:task(z),
      hit:hit<0?null:hit,longMs:long[hit]?.[1]??null};
  };
  const guard=(p,a,z)=>{
    const w=sub(a,z),clock={},thread={};
    for(const k of types.slice(0,-1)){
      const names=['op','epoch','host'].includes(k)?[p+k,p+'post'+k]:[p+k];
      clock[k]=total(names,v=>edge(v).ms);
      thread[k]=r.cpu?total(names,v=>r.cpu.spans[index(v)].cpu):null;
    }
    clock.other=w.ms-sum(Object.values(clock));
    thread.other=r.cpu?w.cpu-sum(Object.values(thread)):null;
    assert.ok(clock.other>=-0.001&&(!r.cpu||thread.other>=-0.001));
    return {start:w.start,ms:w.ms,cpu:w.cpu,first:w.first,last:w.last,clock,thread};
  };
  const batches=q.slices.map((s,i)=>{
    const p='b'+i+'.',a=i?'b'+(i-1)+'.work':'validated',tail=s.via==='tail';
    const z=tail?'created':p+'request',work=sub(a,z);
    const wait=tail?null:sub(z,p+'resume');
    if(wait&&r.cpu)assert.notEqual(wait.first,wait.last);
    const gate=tail?null:guard(p,p+'resume',p+'work');
    const ordinary=tasks.find(t=>t.id===work.first);
    if(r.cpu)assert.ok(ordinary&&work.last===work.first);
    return {...s,work,wait,gate,taskMs:ordinary?.ms??null,taskCpu:ordinary?.cpu??null};
  });
  const turns=batches.length-1;
  const final=turns?guard('tail.','afterLoop','tail.done'):null;
  const head=q.edges.some(v=>v.name==='scanTail')?'scanTail':'initialScan';
  const before=sub(head,'validated'),created=sub('created','afterLoop'),after=sub(turns?'tail.done':'afterLoop','preparePause');
  const first=sub(head,turns?'b0.request':'preparePause');
  const tail=sub(turns?'b'+(turns-1)+'.resume':head,'preparePause');
  const stages={};
  for(const [k,a,z] of [['projection','prefixMaps','indexSetup'],['indexes','indexSetup','floorIds'],
    ['preparation','floorIds','prepare'],['firstGraph','prepare','preparePause'],['snapshot','inputSnapshot','dispatch']])
    stages[k]=sub(a,z);
  const matches=matchKeys.map((k,i)=>({...q.matches[i],ms:edge(k).ms,
    cpu:r.cpu?.spans[index(k)].cpu??null,task:task(k)}));
  const checks=batches.slice(0,-1).map(s=>s.gate);
  const byType=field=>Object.fromEntries(types.map(t=>[t,maybe(checks,c=>c[field][t])]));
  const work=total(batches,s=>s.work.ms),wait=total(batches,s=>s.wait?.ms??0),resume=total(checks,s=>s.ms);
  const accounted=work+wait+resume+created.ms+(final?.ms??0);
  assert.ok(Math.abs(accounted-(at(turns?'tail.done':'afterLoop')-at('validated')))<0.01);
  return {platform,n,add,cap,cycle,ms,long,peak:peak(r),audit:auditWindow(r,first,tail),extraReads,io,turns,work,wait,resume,
    workCpu:maybe(batches,s=>s.work.cpu),resumeCpu:r.cpu?total(checks,s=>s.cpu):null,
    resumeParts:byType('clock'),resumeThreads:byType('thread'),
    totalLoop:r.marks.rebound-r.marks.rebind,before,created,after,first,tail,final,
    matchMs:total(matches,v=>v.ms),matches,stages,batches,tasks:r.cpu?.tasks,drift:r.cpu?.maxDrift,
    identifiers:[r.root,r.checkpoint,r.graph,r.rev],byteCounts:q.bytes,
    maxBatch:Math.max(...batches.map(v=>v.work.ms)),firstTask:batches[0].taskMs,lastTask:batches.at(-1).taskMs,
    split:r.cpu?batches.filter((b,i)=>i&&b.work.first===batches[i-1].work.first).length:null,
    gateCross:r.cpu?[...checks,...(final?[final]:[])].filter(c=>c.first!==c.last).length:null};
}
function summary(list,base){
  const old=s=>base.get(same(s)),first=list[0],runs=list.length;
  const m=fn=>med(list.map(fn)),num=fn=>list.filter(fn).length;
  const keys=['ms','peak','work','maxBatch','wait','resume','workCpu','resumeCpu','turns','extraReads',
    'totalLoop','firstTask','lastTask','matchMs'];
  const stats=Object.fromEntries(keys.map(k=>[k,m(s=>s[k])]));
  const times=Object.fromEntries(['before','created','after','first','tail','final'].map(k=>[k,m(s=>s[k]?.ms)]));
  const all=list.flatMap(s=>s.batches),middle=list.flatMap(s=>s.batches.slice(1,-1));
  const guards=all.filter(s=>s.gate).map(s=>s.gate);
  const by=k=>Object.fromEntries(types.map(t=>[t,m(s=>s[k][t])]));
  const pct=s=>100*(s.ms/old(s).ms-1);
  const results={n:first.n,cap:first.cap,runs,...stats,...times,
    firstCpu:m(s=>s.batches[0].taskCpu),tailCpu:m(s=>s.batches.at(-1).taskCpu),
    firstWork:m(s=>s.batches[0].work.ms),tailWork:m(s=>s.batches.at(-1).work.ms),
    firstRequest:m(s=>s.batches[0].wait?.start),firstResume:m(s=>s.batches[0].gate?.start),
    firstWait:m(s=>s.batches[0].wait?.ms),firstCost:m(s=>s.batches[0].gate?.ms),
    firstFromScan:m(s=>s.batches[0].gate?s.batches[0].gate.start-s.before.start:null),
    lastCost:m(s=>s.batches.at(-2)?.gate?.ms),tailCount:first.batches.at(-1).count,
    prior:m(s=>old(s).ms),deltaPct:m(pct),deltaRange:span(list.map(pct)),deltaMs:m(s=>s.ms-old(s).ms),
    peakDelta:m(s=>s.peak!=null&&old(s).peak!=null?s.peak-old(s).peak:null),
    detected:num(s=>s.peak!=null),matched:num(s=>s.peak!=null&&old(s).peak!=null),
    shorter:num(s=>s.peak!=null&&old(s).peak!=null&&s.peak<old(s).peak),
    headLong:num(s=>s.first.hit!=null),tailLong:num(s=>s.tail.hit!=null),
    headTall:num(s=>s.first.ms>=50),headTop:num(s=>s.first.hit===0),tailTop:num(s=>s.tail.hit===0),
    beforeTall:num(s=>s.before.ms>=50),beforeRange:span(list.map(s=>s.before.ms)),
    firstRange:span(list.map(s=>s.first.ms)),maxFirstTask:m(s=>s.first.longMs),
    resumeParts:by('resumeParts'),resumeThreads:by('resumeThreads'),
    perGuard:Object.fromEntries(types.map(t=>[t,med(guards.map(g=>g.clock[t]))])),
    perGuardTotal:med(guards.map(g=>g.ms)),
    perTail:Object.fromEntries(types.map(t=>[t,m(s=>s.final?.clock[t])])),
    allTurns:guards.length,guardsSwitched:total(list,v=>v.gateCross??0),
    headCross:num(s=>s.first.first!==s.first.last),tailCross:num(s=>s.tail.first!==s.tail.last),
    adjacentSameTask:total(list,v=>v.split??0),
    stages:Object.fromEntries(Object.keys(first.stages).map(k=>[k,m(s=>s.stages[k].ms)])),
    matches:matchKeys.map((_,i)=>m(s=>s.matches[i].ms)),
    middle:middle.length?{n:middle.length,records:span(middle.map(b=>b.count)),bytes:span(middle.map(b=>b.bytes)),
      changes:total(middle,b=>b.changed),wall:med(middle.map(b=>b.work.ms)),
      cpu:med(middle.map(b=>b.work.cpu)),task:med(middle.map(b=>b.taskMs)),
      wait:med(middle.map(b=>b.wait.ms)),hits:middle.filter(b=>b.work.hit!=null).length}:null};
  const locations=k=>Object.fromEntries(Object.entries(Object.groupBy(list,s=>s.audit[k]?.where??'none'))
    .map(([key,arr])=>[key,arr.length]));
  results.audit={locations:locations('first'),clippedLocations:locations('clipped'),
    containedLocations:locations('contained'),beyond:num(s=>s.audit.first?.over>0),
    over:m(s=>s.audit.first?.over>0?s.audit.first.over:null),
    clipped:m(s=>s.audit.clipped?.inside),contained:m(s=>s.audit.contained?.ms),
    complete:num(s=>s.audit.contained!=null),atLeast50:num(s=>s.audit.clipped?.inside>=50)};
  return results;
}
export function analyze16(dir,mode,n,logs={}){
  const name=(mode==='smoke'||mode==='qa'?mode:mode+'-'+n)+'.jsonl';
  const file=readFileSync(join(dir,name));logs[name]=sha(file);
  const data=file.toString().trim().split(/\r?\n/).map(JSON.parse);
  const env=data.filter(e=>e.type==='env'),runs=data.filter(r=>r.type==='run');
  const sizes=mode==='qa'?[12,180]:[n],platforms=mode==='smoke'?['Android']:['Android','Windows'];
  const pairs=mode==='full'?4:mode==='qa'||(mode==='trace'&&n===4000)?2:1;
  assert.equal(env.length,sizes.length*platforms.length);
  assert.equal(data.length,env.length+runs.length);
  let expected=0;
  for(const size of sizes)for(const platform of platforms){
    const entry=env.find(e=>e.platform===platform&&e.n===size);
    assert.ok(entry&&entry.mode===mode&&entry.pairs===pairs);
    for(const k of ['meter','bundle','changed','engine'])assert.deepEqual(entry[k],env[0][k]);
    assert.equal(entry.fixtureHash,seeds.find(v=>v.n===size).fixtureHash);
    assert.ok(entry.init.supported&&entry.init.crossOriginIsolated&&entry.init.width===entry.viewport.width&&entry.init.height===entry.viewport.height);
    if(platform==='Android')assert.ok(entry.init.touch);
    for(const add of [5,128])for(let i=mode==='full'&&add===128?-1:0;i<pairs;i++){
      const selected=runs.filter(r=>r.n===size&&r.platform===platform&&r.add===add&&r.cycle===i);
      const off=i+Number(platform==='Android')+Number(add===128)+4;
      assert.deepEqual(selected.map(r=>r.cap),[0,1,3,2].map(v=>caps[(v+off)%4]));
      expected+=4;
    }
  }
  assert.equal(runs.length,expected);
  const stamps=new Map();
  const samples=runs.map(r=>{
    validate(r,mode);
    const k=r.n+'/'+r.add;
    if(stamps.has(k))assert.deepEqual(stamps.get(k),r.probe.matches);
    else stamps.set(k,r.probe.matches);
    return extract(r);
  });
  const main=samples.filter(v=>v.cycle>=0),base=new Map(main.filter(v=>v.cap===0).map(v=>[same(v),v]));
  const rows=group(main,s=>s.n+'/'+s.cap).map(list=>summary(list,base)).sort((a,b)=>a.n-b.n||a.cap-b.cap);
  const cells=group(main,s=>[s.n,s.add,s.platform,s.cap].join('/')).map(list=>{
    const {platform,add}=list[0];
    return {platform,add,...summary(list,base)};
  });
  return {mode,name,main:main.length,warm:samples.length-main.length,env,rows,cells,samples};
}
