import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha} from './build11.mjs';
import {med,sum} from './analyze13.mjs';
const ref=JSON.parse(readFileSync('measurements-round14.json'));
const base=JSON.parse(readFileSync('measurements-round11.json'));
const cases={qa:[12,180],full:[500,1000,2000,4000],trace:[500,1000,2000,4000]};
const reps=(mode,n)=>mode==='trace'&&n!==4000?1:3;
const key=r=>[r.n,r.add,r.platform,r.cycle].join('/');
const group=Object.groupBy;
const range=arr=>[Math.min(...arr),Math.max(...arr)];
const duration=r=>r.marks.rebound-r.marks.rebind;
const peak=r=>r.long[0]?.[1]??null;
const overlap=([a,ms],x,z)=>Math.max(0,Math.min(a+ms,z)-Math.max(a,x));
const hit=(r,a,z)=>r.long.findIndex(t=>overlap(t,a,z)>0);
const groups={
  window:['scanTail','preparePause'],
  before:['scanTail','loop'],front:['scanTail','seal'],scanEnd:['scanTail','entryMatch'],
  orphan:['orphanCheck','review'],stable:['stableCount','inputSnapshot'],
  snapshot:['inputSnapshot','dispatch'],setup:['seal','loop'],
  conditions:['unmatched','aligned'],exclusions:['checkExcluded','deletion'],
  removal:['deletion','generation'],bindings:['aligned','checkExcluded'],
  recovery:['generation','loop'],loopAll:['loop','afterLoop'],after:['afterLoop','preparePause'],
  project:['prefixMaps','indexSetup'],memories:['aggregateBoundary','deltaFilter'],
  deltas:['deltaFilter','entityReferences'],entities:['entityReferences','baseline'],
  capability:['baseline','replay'],indexAndKeys:['indexSetup','floorIds'],
  run:['floorIds','stateFingerprint'],phases:['capturing','stateFingerprint'],
  checkpointPrep:['stateFingerprint','guard'],otherCheckpoint:['refs','prepare'],
  explicitLastScanWait:['scanPause','scanTail'],explicitFirstGraphWait:['preparePause','resumed']
};
const matchNames=['entryMatch','orphanMatch','stableMatch','sealMatch'];
function verify(r,mode){
  const q=r.probe,archive=ref.archives[mode==='qa'?'qa':'full'];
  const c=archive.checks.find(x=>x.n===r.n&&x.add===r.add);
  assert.ok(c);
  assert.equal(r.size,16);assert.equal(r.limit,mode==='qa'?8:128);assert.equal(r.budget,128);
  assert.deepEqual([r.root,r.checkpoint,r.graph,r.rev],[c.root,c.checkpoint,c.graph,c.rev]);
  assert.deepEqual([r.io.reads,r.io.writes,r.io.deletes],[c.io.reads,c.io.writes,c.io.deletes]);
  assert.deepEqual(r.packets,c.packets);
  assert.deepEqual(r.series.map(g=>g.phase),['prepare','pre','store']);
  assert.deepEqual(r.series.map(g=>g.sha),c.sha);
  assert.ok(r.scans.length===3&&r.scans.every((s,i)=>!s.fallback&&s.hits===(i?r.n+r.add:0)));
  for(const g of r.series){
    assert.deepEqual(g.inputs,c.inputs);
    assert.equal(g.turns,sum(Object.values(g.inputs).map(x=>Math.ceil(x.count/r.limit))));
    assert.ok(g.batches.length===g.turns&&g.batches.every((v,i)=>v.via===((i+1)%8?'port':'timer')));
  }
  const bs=r.assembly.batches;
  const peer=archive.samples.find(s=>s.key===[r.n,r.add,r.platform,128].join('/')&&s.cycle===0);
  assert.deepEqual(bs.map(b=>[b.floors,b.memories,b.floorsBytes,b.memoriesBytes,b.joins,b.via]),
    peer.batches.map(b=>[...b.slice(0,5),b[9]]));
  assert.equal(!!q,r.profile);assert.equal(!!r.cpu,mode==='trace');
  if(!q)return;
  assert.deepEqual(q.counts,{validated:r.n,created:r.add,frozen:0,reviewKeep:0});
  assert.deepEqual(q.changed,{locator:0,predecessor:0,assistantSeq:0,any:0});
  assert.deepEqual(q.project,{memories:r.n,deltas:0,entities:0,baseline:false,state:false});
  assert.equal(q.bytes.validated+q.bytes.created,c.inputs.floors.bytes-c.inputs.floors.count-1);
  assert.equal(q.indexes.total,c.inputs.indexes.count);
  assert.equal(q.indexes.reused+q.indexes.created,q.indexes.total);
  assert.equal(q.scanWait.length,Math.floor((r.n+r.add)/50));
  assert.ok(q.scanWait.every(v=>v>=0));
  assert.equal(q.edges.length,new Set(q.edges.map(x=>x.name)).size);
  const names=q.edges.map(e=>e.name);
  for(const k of [...matchNames,'validated','created','fingerprints','preparePause','resumed'])assert.ok(names.includes(k));
  if(r.n>=500)for(const [a,z] of Object.values(groups))assert.ok(names.includes(a)&&names.indexOf(a)<names.indexOf(z),a+' .. '+z);
  assert.equal(names.at(-1),'resumed');
  for(const [i,e] of q.edges.entries()){
    const next=q.edges[i+1];
    assert.ok(e.ms>=0&&(!next||Math.abs(e.a+e.ms-next.a)<0.01));
    assert.ok(sum(e.intersections.map(x=>x[1]))<=e.ms+0.01);
    for(const [k,v] of e.intersections)assert.ok(Math.abs(overlap(r.long[k],e.a,e.a+e.ms)-v)<0.01);
    if(r.cpu){
      const t=r.cpu.spans[i];assert.ok(Number.isFinite(t.cpu)&&t.cpu>=0&&t.first<=t.last);
      if(next)assert.equal(t.last,r.cpu.spans[i+1].first);
    }
  }
}
function extract(r,baseline){
  const q=r.probe,names=q.edges.map(v=>v.name);
  const edge=k=>q.edges[names.indexOf(k)];
  const task=hit(r,edge('validated').a,edge('created').a);
  const events=r.long[task],details={};
  const single=(label,i,z)=>{
    const a=q.edges[i].a,b=q.edges[z].a;
    const spans=r.cpu?.spans;
    const cpu=spans?sum(spans.slice(i,z).map(t=>t.cpu)):null;
    const first=spans?.[i]?.first,last=spans?.[z]?.first;
    details[label]={ms:b-a,cpu,inTask:events?overlap(events,a,b):null,
      activeWait:['explicitLastScanWait','explicitFirstGraphWait','scanPause','preparePause'].includes(label)?b-a:0,
      switched:spans?Number(first!==last):null};
  };
  for(let i=0;i<names.length-1;i++)single(names[i],i,i+1);
  for(const [label,[a,b]] of Object.entries(groups)){
    if(names.includes(a))single(label,names.indexOf(a),names.indexOf(b));
  }
  const matches=matchNames.map(k=>details[k]);
  const combined={};
  for(const col of ['ms','cpu','inTask','activeWait','switched']){
    combined[col]=matches.every(m=>m[col]!=null)?sum(matches.map(m=>m[col])):null;
  }
  details.allMatches=combined;
  const ordinary=r.cpu?.tasks.find(t=>t.id===r.cpu.spans[names.indexOf('validated')].first);
  const window=details.window;
  const outside=window&&events?events[1]-window.inTask:null;
  if(r.cpu&&window){
    assert.ok(ordinary);
    assert.equal(details.explicitLastScanWait.switched,1);
    assert.equal(details.explicitFirstGraphWait.switched,1);
    if(!window.switched)assert.ok(ordinary.ms+0.05>=window.ms);
  }
  return {key:key(r),n:r.n,add:r.add,platform:r.platform,cycle:r.cycle,
    ms:r.ms,baselineMs:baseline?.ms,oldLoop:baseline?duration(baseline):null,loop:duration(r),
    peak:peak(r),oldPeak:baseline?peak(baseline):null,task:events?.[1]??null,rank:task,
    outside,ordinary:ordinary?.ms,thread:ordinary?.cpu,
    scanPause:sum(q.scanWait),scanTurns:q.scanWait.length,
    details,indexes:q.indexes,bytes:q.bytes,counts:q.counts,changed:q.changed};
}

function summarize(list){
  const mid=f=>med(list.map(f));
  const stages={};
  for(const name of Object.keys(list[0].details)){
    const spans=list.map(x=>x.details[name]).filter(Boolean);
    stages[name]={ms:med(spans.map(v=>v.ms)),cpu:med(spans.map(v=>v.cpu)),
      inTask:med(spans.map(v=>v.inTask)),crossed:spans[0].switched==null?null:spans.filter(v=>v.switched).length};
  }
  return {n:list[0].n,runs:list.length,detected:list.filter(x=>x.peak!=null).length,
    matched:list.filter(x=>x.task!=null).length,top:list.filter(x=>x.rank===0).length,
    ms:mid(x=>x.ms),control:mid(x=>x.baselineMs),
    deltaPct:mid(x=>x.baselineMs==null?null:100*(x.ms/x.baselineMs-1)),
    loop:mid(x=>x.loop),oldLoop:mid(x=>x.oldLoop),
    deltaLoopMs:mid(x=>x.oldLoop==null?null:x.loop-x.oldLoop),
    oldPeak:mid(x=>x.oldPeak),peak:mid(x=>x.peak),task:mid(x=>x.task),
    deltaPeak:mid(x=>x.peak==null||x.oldPeak==null?null:x.peak-x.oldPeak),
    outside:mid(x=>x.outside),ordinary:mid(x=>x.ordinary),thread:mid(x=>x.thread),
    activeScanWait:mid(x=>x.scanPause),scanTurns:range(list.map(x=>x.scanTurns)),
    oldRange:range(list.map(x=>x.details.validated.ms)),
    oldShare:mid(x=>x.task==null?null:100*x.details.validated.inTask/x.task),
    other:mid(x=>x.task==null?null:x.task-x.details.validated.inTask),
    beforeRange:list[0].details.before?range(list.map(x=>x.details.before.ms)):null,
    afterRange:range(list.map(x=>x.details.after.ms)),
    stages};
}
function compact(r){
  const {n,add,platform,cycle,profile,ms,marks,long,packets,io,limit,budget,cpu}=r;
  const q=r.probe;
  const probe=q?{...q,edges:q.edges.map((e,i)=>[e.name,e.a,e.ms,e.intersections,
    cpu?.spans[i].first??null,cpu?.spans[i].last??null,cpu?.spans[i].cpu??null])}:null;
  return {n,add,platform,cycle,profile,ms,marks,long,packets,io,limit,budget,
    probes:probe,taskTrace:cpu?.tasks,drift:cpu?.maxDrift,
    graphs:r.series.map(g=>[g.phase,g.a,g.z,g.sha,g.turns]),assembly:r.assembly.batches.filter(b=>b.via!=='tail').length};
}
export function analyze15(dir,mode){
  const data=readFileSync(join(dir,mode+'.jsonl')),all=data.toString().trim().split(/\r?\n/).map(JSON.parse);
  const env=all.filter(x=>x.type==='env'),runs=all.filter(x=>x.type==='run'),main=runs.filter(x=>x.cycle>=0);
  assert.equal(env.length,cases[mode].length*2);assert.equal(env.length+runs.length,all.length);
  for(const e of env){
    for(const k of ['engine','control','bundle','meter','changed'])assert.deepEqual(e[k],env[0][k]);
    assert.equal(e.control,ref.archives.full.bundle);
    assert.equal(e.mode,mode);assert.equal(e.pairs,reps(mode,e.n));
    assert.equal(e.fixtureHash,base.env.find(v=>v.n===e.n).fixtureHash);
    assert.ok(e.init.supported&&e.init.crossOriginIsolated&&e.init.width===e.viewport.width&&e.init.height===e.viewport.height);
    if(e.platform==='Android')assert.ok(e.init.touch>0);
  }
  for(const r of runs)verify(r,mode);
  let expected=0;
  for(const n of cases[mode])for(const platform of ['Windows','Android']){
    const samples=runs.filter(r=>r.n===n&&r.platform===platform);
    assert.equal(env.filter(e=>e.n===n&&e.platform===platform).length,1);
    for(const add of [5,128])for(let cycle=mode==='full'&&add===128?-1:0;cycle<reps(mode,n);cycle++){
      const rows=samples.filter(r=>r.add===add&&r.cycle===cycle);
      const flip=Math.abs(cycle+Number(platform==='Android')+Number(add===128))%2;
      assert.deepEqual(rows.map(r=>r.profile),mode==='trace'?[true]:[!!flip,!flip]);
      expected+=rows.length;
    }
  }
  assert.equal(runs.length,expected);
  const controls=Object.fromEntries(main.filter(x=>!x.profile).map(v=>[key(v),v]));
  const measured=main.filter(x=>x.profile).map(r=>extract(r,controls[key(r)]));
  const rows=Object.values(group(measured,x=>x.n)).map(summarize).sort((a,b)=>a.n-b.n);
  const cells=Object.entries(group(measured,x=>[x.n,x.add,x.platform].join('/'))).map(([label,list])=>{
    const all=summarize(list),first=list[0];
    for(const s of list)for(const k of ['bytes','counts','changed','indexes'])assert.deepEqual(s[k],first[k]);
    return {label,...all,bytes:first.bytes,counts:first.counts,changed:first.changed,indexes:first.indexes,
      stages:Object.fromEntries(['window','before','validated','created','after','project','indexes','fingerprints','allMatches'].map(k=>[k,all.stages[k]]))};
  });
  return {mode,hash:sha(data),count:runs.length,main:main.length,warm:runs.length-main.length,profiles:measured.length,
    engine:env[0].engine,control:env[0].control,bundle:env[0].bundle,changed:env[0].changed,meter:env[0].meter,
    checks:ref.archives[mode==='qa'?'qa':'full'].checks,rows,cells,samples:runs.map(compact)};
}
