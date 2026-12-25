import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha} from './build11.mjs';
const ref=JSON.parse(readFileSync('measurements-round12.json'));
const old=JSON.parse(readFileSync('measurements-round11.json'));
const group=(items,f)=>Object.groupBy(items,f);
export const sum=arr=>arr.reduce((v,n)=>v+n,0);
export const med=values=>{
  const a=values.filter(x=>x!=null).sort((x,y)=>x-y);
  if(!a.length)return null;
  assert.ok(a.every(Number.isFinite));
  return (a[Math.floor(a.length/2)]+a[Math.floor((a.length-1)/2)])/2;
};
const max=arr=>arr.length?Math.max(...arr):null;
const overlap=(a,b,x,y)=>Math.max(0,Math.min(b,y)-Math.max(a,x));
const within=(long,a,b)=>long.filter(([x,ms])=>overlap(a,b,x,x+ms)>0);
const peak=r=>r.long[0]?.[1]??null;
const key=r=>[r.n,r.add,r.size,r.platform,r.cycle].join('/');
const single=r=>[r.n,r.add,r.size,r.platform,r.limit].join('/');
const phases=['prepare','pre','store'];
const byPhase=(r,k)=>r.series.find(g=>g.phase===k);
const waited=g=>sum(g.batches.map(x=>x.wait));
function verifyRun(r){
  const {n,add,size,limit}=r;
  const refCheck=ref.scope.checks.find(c=>c.n===n&&c.add===add);
  assert.deepEqual([r.root,r.checkpoint,r.graph,r.rev],[refCheck.root,refCheck.checkpoint,refCheck.graph,refCheck.rev]);
  assert.ok(r.scans.length===3&&r.scans.every((s,i)=>s.hits===(i?n+add:0)&&!s.fallback));
  assert.equal(r.packets.length,Math.ceil(add/size));
  assert.equal(sum(r.packets),add);
  assert.equal(r.io.deletes,0);
  assert.deepEqual(r.series.map(g=>g.phase),phases);
  assert.ok(r.marks.rebind<r.marks.rebound&&r.marks.rebound<r.series[0].a&&r.series[0].z<r.series[1].a&&
    r.series[1].z<r.marks.assemble&&r.marks.assemble<r.marks.assembled&&r.marks.assembled<=r.series[2].a&&
    r.series[2].z<=r.marks.cas&&r.marks.cas<=r.marks.afterScan&&r.marks.afterScan<r.ms);
  for(const [i,g] of r.series.entries()){
    const t=r.cpu?.graphs[i];
    assert.deepEqual(g.inputs,r.series[0].inputs);
    assert.equal(g.inputs.memories.count,n);assert.equal(g.inputs.floors.count,n+add);
    assert.equal(g.sha,n+add+1+g.inputs.indexes.count*2);
    assert.equal(g.turns,g.batches.length);
    const sliced=limit>0&&n+add>limit;
    assert.equal(g.turns,sliced?sum(Object.values(g.inputs).map(x=>Math.ceil(x.count/limit))):0);
    assert.ok(g.wall>=waited(g)+sum(g.batches.map(b=>b.ms))-0.1);
    if(t){
      assert.ok(Number.isFinite(t.cpu)&&t.cpu>=0);
      assert.equal(t.batches.length,g.turns);
      assert.ok(Math.abs(g.wall-t.wall)<1,'mark alignment');
      assert.ok(t.batches.every(b=>Number.isFinite(b.cpu)&&Number.isFinite(b.waitCpu)&&b.cpu>=0&&b.waitCpu>=0));
      assert.ok(t.cpu>=sum(t.batches.map(b=>b.cpu+b.waitCpu))-0.01);
    }
    for(const [j,b] of g.batches.entries()){
      assert.ok(b.a>=g.a&&b.a+b.ms+b.wait<=g.z+0.02&&b.count<=limit&&b.count>0&&b.ms>=0&&b.wait>=0);
      assert.equal(b.via,(j+1)%8?'port':'timer');
      if(t)assert.ok(Math.abs(t.batches[j].wall-b.ms)<1);
    }
    if(sliced)for(const [kind,input] of Object.entries(g.inputs)){
      const items=g.batches.filter(b=>b.kind===kind);
      assert.equal(sum(items.map(x=>x.count)),input.count);
      // A JSON array has two brackets and one comma between adjacent records.
      assert.equal(sum(items.map(x=>x.bytes))-items.length+1,input.bytes);
      assert.ok(items.every((x,j)=>x.start===j*limit&&x.count===Math.min(limit,input.count-x.start)));
    }
  }
}
function summarizeGraph(rows,k){
  const list=rows.map(r=>byPhase(r,k));
  const vals=fn=>list.map(fn);
  const times=rows.map(r=>{
    const g=byPhase(r,k),events=within(r.long,g.a,g.z);
    return {peak:events[0]?.[1]??null,inside:max(events.map(([a,b])=>overlap(a,a+b,g.a,g.z)))};
  });
  const cpu=rows.filter(r=>r.cpu).map(r=>r.cpu.graphs[phases.indexOf(k)]);
  const details={};
  for(const kind of ['memories','floors','indexes','entities','deltas','states']){
    const chunks=list.flatMap(g=>g.batches.filter(b=>b.kind===kind));
    if(!chunks.length)continue;
    const full=chunks.filter(b=>b.count===rows[0].limit);
    const count=vals(g=>g.batches.filter(b=>b.kind===kind).length);
    details[kind]={batches:[Math.min(...count),Math.max(...count)],records:[Math.min(...chunks.map(b=>b.count)),max(chunks.map(b=>b.count))],
      byteRange:[Math.min(...chunks.map(b=>b.bytes)),max(chunks.map(b=>b.bytes))],fullBytes:med(full.map(b=>b.bytes)),
      fullWall:med(full.map(b=>b.ms)),maxBatch:max(chunks.map(b=>b.ms))};
  }
  const turns=vals(g=>g.turns);
  const slowestKinds={};
  for(const g of list)if(g.batches.length){
    const k=g.batches.reduce((a,b)=>a.ms>=b.ms?a:b).kind;
    slowestKinds[k]=(slowestKinds[k]??0)+1;
  }
  return {phase:k,turnRange:[Math.min(...turns),max(turns)],wall:med(vals(g=>g.wall)),queue:med(vals(waited)),
    slowestKinds,
    activeWall:med(vals(g=>g.wall-waited(g))),largestBatch:med(vals(g=>max(g.batches.map(b=>b.ms)))),
    maxBatch:max(list.flatMap(g=>g.batches.map(b=>b.ms))),taskReported:times.filter(t=>t.peak!=null).length,
    longestIfReported:med(times.map(t=>t.peak)),longestInsideIfReported:med(times.map(t=>t.inside)),
    cpuActive:med(cpu.map(t=>t.cpu-sum(t.batches.map(b=>b.waitCpu)))),
    batchCpu:med(cpu.map(t=>sum(t.batches.map(b=>b.cpu)))),details};
}
function summarize(rows,controls){
  const medOf=fn=>med(rows.map(fn));
  const events=rows.filter(r=>r.long.length>0);
  const paired=events.filter(r=>peak(controls[key(r)])!=null);
  const inMain=(r,a,b)=>r.long.length?overlap(r.long[0][0],r.long[0][0]+r.long[0][1],a,b):0;
  const inside=(r,start,end)=>inMain(r,r.marks[start],r.marks[end]);
  return {n:rows[0].n,size:rows[0].size,limit:rows[0].limit,runs:rows.length,ms:medOf(r=>r.ms),
    deltaPct:medOf(r=>100*(r.ms/controls[key(r)].ms-1)),deltaMs:medOf(r=>r.ms-controls[key(r)].ms),
    tasks:events.length,longest:medOf(peak),maxLongest:max(events.map(peak)),
    taskDeltaPct:med(paired.map(r=>100*(peak(r)/peak(controls[key(r)])-1))),
    shorter:paired.filter(r=>peak(r)<peak(controls[key(r)])).length,
    overlapsAssembly:events.filter(r=>inside(r,'assemble','assembled')>0).length,
    overlapsRebind:events.filter(r=>inside(r,'rebind','rebound')>0).length,
    assemblyInLongest:med(events.map(r=>inside(r,'assemble','assembled'))),
    rebindTask:med(rows.map(r=>within(r.long,r.marks.rebind,r.marks.rebound)[0]?.[1])),
    assemblyTask:med(rows.map(r=>within(r.long,r.marks.assemble,r.marks.assembled)[0]?.[1])),
    assembly:medOf(r=>r.marks.assembled-r.marks.assemble),rebind:medOf(r=>r.marks.rebound-r.marks.rebind),
    graphWait:medOf(r=>sum(r.series.map(waited))),graphWall:medOf(r=>sum(r.series.map(g=>g.wall))),
    phases:phases.map(k=>summarizeGraph(rows,k))};
}
function sample(r){
  return {key:single(r),cycle:r.cycle,ms:r.ms,long:r.long,marks:r.marks,series:r.series.map((g,i)=>{
    const t=r.cpu?.graphs[i];
    return {phase:g.phase,a:g.a,z:g.z,turns:g.turns,sha:g.sha,wait:waited(g),cpu:t?.cpu,inputs:g.inputs,
      batches:t?g.batches.map((b,k)=>[b.kind,b.start,b.count,b.bytes,b.a,b.ms,b.wait,b.via,t.batches[k].cpu,t.batches[k].waitCpu]):undefined};
  })};
}
export function inspect13(dir,file,partial=false){
  const raw=readFileSync(join(dir,file+'.jsonl')),all=raw.toString().trim().split(/\r?\n/).map(s=>JSON.parse(s));
  const env=all.filter(x=>x.type==='env'),runs=all.filter(x=>x.type==='run'),main=runs.filter(x=>x.cycle>=0);
  for(const e of env){
    assert.equal(e.bundle,env[0].bundle);assert.equal(e.meter,env[0].meter);assert.deepEqual(e.changed,env[0].changed);
    assert.equal(e.fixtureHash,old.env.find(v=>v.n===e.n).fixtureHash);
    assert.ok(e.init.supported&&e.init.crossOriginIsolated);
  }
  const signatures=new Map();
  for(const r of runs){
    verifyRun(r);
    const signature=[r.io.reads,r.io.writes,r.io.deletes,r.packets,...r.series.map(g=>[g.sha,g.inputs])];
    const k=[r.n,r.size,r.add].join('/');
    if(!signatures.has(k))signatures.set(k,signature);
    assert.deepEqual(signatures.get(k),signature);
  }
  const controls=Object.fromEntries(main.filter(x=>!x.limit).map(x=>[key(x),x]));
  const usable=main.filter(r=>!!controls[key(r)]);
  if(!partial){
    assert.equal(main.length,usable.length);
    const expected={full:96,confirm:40,trace:64,proof:8,qa:24};
    assert.equal(main.length,expected[env[0].mode]);
    assert.equal(runs.length-main.length,['full','confirm'].includes(env[0].mode)?8:0);
    const configs={full:[0,64,128,256],trace:[0,64,128,256],qa:[0,8,env[0].pick],confirm:[0,env[0].pick],proof:[0,env[0].pick]};
    for(const list of Object.values(group(main,key)))assert.deepEqual(list.map(r=>r.limit).sort((a,b)=>a-b),configs[env[0].mode]);
    assert.ok(main.every(r=>!!r.cpu===['trace','proof'].includes(env[0].mode)));
  }
  const rows=Object.values(group(usable,r=>r.n+'/'+r.limit)).map(v=>summarize(v,controls)).sort((x,y)=>x.n-y.n||x.limit-y.limit);
  const cells=Object.entries(group(usable,single)).map(([label,v])=>({label,...summarize(v,controls)}));
  return {file,hash:sha(raw),mode:env[0].mode,engine:env[0].engine,changed:env[0].changed,meter:env[0].meter,bundle:env[0].bundle,
    pick:env[0].pick,count:runs.length,main:main.length,warm:runs.length-main.length,rows,cells,samples:usable.map(sample)};
}
