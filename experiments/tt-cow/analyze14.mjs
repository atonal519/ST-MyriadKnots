// All group comparisons are paired by history, append, profile and cycle.
// Browser long tasks are left censored below the reporting threshold.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha} from './build11.mjs';
import {med,sum} from './analyze13.mjs';
const prior=JSON.parse(readFileSync('measurements-round13.json'));
const inputs=JSON.parse(readFileSync('measurements-round11.json')).env;
const group=Object.groupBy;
const range=arr=>arr.length?[Math.min(...arr),Math.max(...arr)]:null;
const max=arr=>arr.length?Math.max(...arr):null;
const key=r=>[r.n,r.add,r.platform,r.cycle].join('/');
const single=r=>[r.n,r.add,r.platform,r.budget].join('/');
const peak=r=>r.long[0]?.[1]??null;
const overlap=([t,ms],a,z)=>Math.max(0,Math.min(z,t+ms)-Math.max(a,t));
const timeIn=(r,a,z)=>r.long.filter(x=>overlap(x,a,z)>0);
const waits=rows=>sum(rows.map(b=>b.wait));
const total=(r,k)=>sum(r.assembly.batches.map(b=>b[k]));
const phases=['prepare','pre','store'];
const kinds=['floors','memories'];
const grid={full:[500,1000,2000,4000],trace:[4000],qa:[12,180]};
const iterations={full:4,trace:1,qa:3};
function validate(r,mode){
  const {n,size,add,limit,budget,marks,series,assembly:a}=r,bs=a.batches;
  assert.equal(size,16);assert.equal(limit,mode==='qa'?8:128);
  assert.equal(!!r.cpu,mode==='trace');
  assert.equal(r.io.deletes,0);
  assert.deepEqual(r.packets,add===5?[5]:Array(8).fill(16));
  const check=prior.scope.previous.find(x=>x.n===n&&x.add===add);
  assert.deepEqual([r.root,r.checkpoint,r.graph,r.rev],[check.root,check.checkpoint,check.graph,check.rev]);
  assert.ok(r.scans.length===3&&r.scans.every((s,i)=>!s.fallback&&s.hits===(i?n+add:0)));
  assert.deepEqual(series.map(s=>s.phase),phases);
  assert.ok(marks.rebind<marks.rebound&&marks.rebound<series[0].a&&series[0].z<=series[1].a&&
    series[1].z<=marks.assemble&&marks.assemble<=a.a&&a.a<a.z&&a.z<=series[2].a&&
    series[2].z<=marks.cas&&marks.cas<=marks.afterScan&&marks.afterScan<r.ms);
  const p=prior.archives[mode==='qa'?'qa':'full'].samples.find(x=>x.key===[n,add,16,r.platform,limit].join('/'));
  assert.ok(p,'R13 data '+n+' '+add);
  for(const [i,g] of series.entries()){
    assert.deepEqual(g.inputs,p.series[i].inputs);
    assert.equal(g.sha,p.series[i].sha);
    assert.equal(g.turns,p.series[i].turns);
    assert.equal(g.turns,g.batches.length);
    assert.ok(g.batches.every((b,j)=>b.count>0&&b.count<=limit&&b.wait>=0&&b.ms>=0&&b.via===((j+1)%8?'port':'timer')));
    assert.ok(Math.abs(g.wall-(g.z-g.a))<0.01);
    if(r.cpu){
      const t=r.cpu.graphs[i];
      assert.equal(t.batches.length,g.turns);
      assert.ok(Number.isFinite(t.cpu)&&Math.abs(t.wall-g.wall)<1);
      assert.ok(t.batches.every((b,j)=>Math.abs(g.batches[j].ms-b.wall)<1&&Number.isFinite(b.cpu)));
    }
  }
  if(r.cpu)assert.ok(Number.isFinite(r.cpu.assembly.cpu)&&r.cpu.assembly.cpu>0&&Math.abs(r.cpu.assembly.wall-a.wall)<1);
  for(const k of kinds){
    const expected=series[2].inputs[k];
    assert.equal(total(r,k),expected.count);
    // Validation bytes include the JSON array delimiters, clone bytes do not.
    assert.equal(total(r,k+'Bytes'),expected.bytes-expected.count-1,k+' copied bytes');
  }
  assert.ok(bs.length>0&&a.wall>0);
  if(!budget)assert.equal(bs.length,1);
  let at=a.a;
  for(const [i,b] of bs.entries()){
    assert.ok(Math.abs(b.a-at)<0.01&&b.ms>=0&&b.wait>=0);
    assert.ok(kinds.every(k=>b[k]>=0&&((b[k]===0&&b[k+'Bytes']===0)||(b[k]>0&&b[k+'Bytes']>0))));
    const count=b.floors+b.memories;
    if(b.via==='tail'){
      assert.ok(i===bs.length-1&&count>0&&(!budget||count<budget)&&b.joins===0&&b.wait===0&&b.requested==null);
    }else{
      assert.ok(budget>0&&count===budget+b.joins&&b.joins>=0&&b.joins<=31);
      assert.equal(b.via,(i+1)%8?'port':'timer');
      assert.ok(b.requested>=0&&b.requested<=b.ms);
    }
    at=b.a+b.ms+b.wait;
  }
  assert.ok(at<=a.z+0.01);
  assert.ok(r.long.every(([x,ms],i)=>x>=0&&x<r.ms&&ms>=50&&(!i||ms<=r.long[i-1][1])));
}
function summarize(list,controls){
  const first=list[0],mid=f=>med(list.map(f)),base=r=>controls[key(r)];
  const reported=list.filter(r=>peak(r)!=null),pairs=reported.filter(r=>peak(base(r))!=null);
  const aTasks=r=>timeIn(r,r.assembly.a,r.assembly.z);
  const oldTasks=r=>timeIn(r,r.marks.rebind,r.marks.rebound);
  const active=r=>r.assembly.batches.filter(b=>b.via!=='tail');
  const all=list.flatMap(active),same=all.filter(b=>b.joins===31),tails=list.flatMap(r=>r.assembly.batches.filter(b=>b.via==='tail'));
  const counts=bs=>bs.length?{
    batches:bs.length,records:range(bs.map(b=>b.floors+b.memories)),
    floors:range(bs.map(b=>b.floors)),memories:range(bs.map(b=>b.memories)),
    floorsBytes:range(bs.map(b=>b.floorsBytes)),memoriesBytes:range(bs.map(b=>b.memoriesBytes)),
    combined:range(bs.map(b=>b.floorsBytes+b.memoriesBytes)),
    ms:med(bs.map(b=>b.ms)),maxMs:max(bs.map(b=>b.ms))}:null;
  return {n:first.n,budget:first.budget,runs:list.length,ms:mid(r=>r.ms),deltaPct:mid(r=>100*(r.ms/base(r).ms-1)),
    deltaMs:mid(r=>r.ms-base(r).ms),tasks:reported.length,longest:mid(peak),maxLongest:max(reported.map(peak)),
    pairs:pairs.length,shorter:pairs.filter(r=>peak(r)<peak(base(r))).length,
    taskDeltaPct:med(pairs.map(r=>100*(peak(r)/peak(base(r))-1))),
    touchesAssembly:reported.filter(r=>overlap(r.long[0],r.assembly.a,r.assembly.z)>0).length,
    touchesRebind:reported.filter(r=>overlap(r.long[0],r.marks.rebind,r.marks.rebound)>0).length,
    withAssembly:list.filter(r=>aTasks(r).length).length,assemblyTask:mid(r=>aTasks(r)[0]?.[1]),
    rebind:mid(r=>r.marks.rebound-r.marks.rebind),rebindTask:mid(r=>oldTasks(r)[0]?.[1]),
    assembly:mid(r=>r.assembly.wall),assemblyDeltaMs:mid(r=>r.assembly.wall-base(r).assembly.wall),
    writeBytes:range(list.map(r=>r.io.bytes)),pairedBytes:range(list.map(r=>r.io.bytes-base(r).io.bytes)),
    assemblyCpu:mid(r=>r.cpu?.assembly.cpu),wait:mid(r=>waits(r.assembly.batches)),
    firstWait:mid(r=>r.assembly.batches[0].wait),turns:range(list.map(r=>active(r).length)),
    maxSegment:mid(r=>max(r.assembly.batches.map(b=>b.ms))),peakSegment:max(list.flatMap(r=>r.assembly.batches.map(b=>b.ms))),
    closed:counts(all),allWorkers:counts(same),tail:counts(tails),
    copies:{floors:range(list.map(r=>total(r,'floorsBytes'))),memories:range(list.map(r=>total(r,'memoriesBytes')))},
    graphs:phases.map((phase,i)=>({phase,wall:mid(r=>r.series[i].wall),wait:mid(r=>waits(r.series[i].batches)),
      turns:range(list.map(r=>r.series[i].turns))}))};
}

function compact(r){
  const a=r.assembly;
  return {key:single(r),cycle:r.cycle,ms:r.ms,long:r.long,marks:r.marks,io:r.io,packets:r.packets,
    series:r.series.map(g=>({phase:g.phase,a:g.a,z:g.z,turns:g.turns,sha:g.sha,wait:waits(g.batches)})),
    a:a.a,z:a.z,cpu:r.cpu?.assembly.cpu,drift:r.cpu?Math.abs(r.cpu.assembly.wall-a.wall):undefined,
    batches:a.batches.map(b=>[b.floors,b.memories,b.floorsBytes,b.memoriesBytes,b.joins,b.a,b.requested,b.ms,b.wait,b.via])};
}
export function inspect14(dir,mode,doneOnly=false){
  const bytes=readFileSync(join(dir,mode+'.jsonl'));
  const raw=bytes.toString().trim().split(/\r?\n/).map(s=>JSON.parse(s));
  const env=raw.filter(x=>x.type==='env'),runs=raw.filter(x=>x.type==='run');
  assert.equal(env.length+runs.length,raw.length);
  const main=runs.filter(x=>x.cycle>=0),configs=mode==='qa'?[0,8,128]:[0,64,128,256];
  const expected=iterations[mode]*4*configs.length,checks=[];
  const nn=grid[mode].filter(n=>!doneOnly||main.filter(r=>r.n===n).length===expected);
  const good=main.filter(r=>nn.includes(r.n));
  if(!doneOnly){
    assert.equal(main.length,expected*nn.length);assert.equal(env.length,nn.length*2);
    assert.equal(runs.length-main.length,mode==='full'?8:0);
  }
  for(const e of env){
    assert.equal(e.engine,env[0].engine);assert.equal(e.bundle,env[0].bundle);assert.equal(e.mode,mode);
    assert.deepEqual(e.changed,env[0].changed);assert.equal(e.meter,env[0].meter);
    assert.equal(e.fixtureHash,inputs.find(x=>x.n===e.n).fixtureHash);assert.equal(e.pairs,iterations[mode]);
    assert.ok(e.init.supported&&e.init.crossOriginIsolated&&e.init.width===e.viewport.width&&e.init.height===e.viewport.height);
    if(e.platform==='Android')assert.ok(e.init.touch>0);
  }
  const signatures=new Map();
  for(const r of runs.filter(x=>nn.includes(x.n))){
    validate(r,mode);
    // Keep compressed transport volume per sample. The generated envelope ID and
    // timestamps can change the encoded checkpoint length. See bytes14.mjs.
    const {reads,writes,deletes,bytes}=r.io;
    const io={reads,writes,deletes};
    const k=r.n+'/'+r.add,signature=[io,bytes%4,r.packets,r.series.map(g=>[g.inputs,g.sha,g.turns])];
    if(!signatures.has(k)){
      signatures.set(k,signature);checks.push({n:r.n,add:r.add,root:r.root,graph:r.graph,checkpoint:r.checkpoint,
        rev:r.rev,io,packets:r.packets,inputs:r.series[2].inputs,sha:r.series.map(g=>g.sha)});
    }
    assert.deepEqual(signature,signatures.get(k),k);
  }
  for(const n of nn)for(const platform of ['Android','Windows']){
    assert.equal(env.filter(e=>e.n===n&&e.platform===platform).length,1);
    const profile=runs.filter(v=>v.n===n&&v.platform===platform);
    if(mode==='full')assert.equal(profile.filter(r=>r.cycle===-1&&r.add===128&&r.budget===128).length,1);
    for(const add of [5,128])for(let cycle=0;cycle<iterations[mode];cycle++){
      const order=profile.filter(r=>r.add===add&&r.cycle===cycle).map(r=>r.budget);
      const off=(Number(platform==='Android')+2*Number(add===128)+cycle)%configs.length;
      assert.deepEqual(order,[...configs.slice(off),...configs.slice(0,off)]);
    }
  }
  const controls=Object.fromEntries(good.filter(x=>x.budget===0).map(x=>[key(x),x]));
  const rows=Object.values(group(good,r=>r.n+'/'+r.budget)).map(v=>summarize(v,controls)).sort((a,b)=>a.n-b.n||a.budget-b.budget);
  const cells=Object.entries(group(good,single)).map(([label,v])=>({label,...summarize(v,controls)}));
  return {mode,hash:sha(bytes),engine:env[0].engine,bundle:env[0].bundle,changed:env[0].changed,meter:env[0].meter,
    count:runs.length,main:good.length,warm:runs.length-main.length,checks,rows,cells,
    samples:runs.filter(x=>nn.includes(x.n)).map(compact)};
}
