import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {sha} from './build11.mjs';
export const graphs=['preparedGraph','preGraph','storeGraph'];
const ref=JSON.parse(readFileSync('measurements-round11.json'));
const by=(rows,f)=>Object.groupBy(rows,f);
const total=arr=>arr.reduce((a,b)=>a+b,0);
const med=arr=>{
  if(!arr.length)return null;
  assert.ok(arr.every(Number.isFinite));
  const s=[...arr].sort((a,b)=>a-b);
  return (s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2;
};
const frequencies=keys=>Object.fromEntries(Object.entries(by(keys,x=>x)).map(([k,list])=>[k,list.length]));
const time=s=>s.b-s.a;
const maxTask=r=>r.tasks.length?Math.max(...r.tasks):null;
function metrics(r){
  const t=r.timeline;
  const spans=(key,parent)=>t.spans.filter(s=>s.key===key&&(!parent||s.in===parent));
  const span=(key,parent)=>total(spans(key,parent).map(time));
  const part=k=>t.parts.find(x=>x.key===k);
  const stats=k=>t.stats[k]?.ms??0;
  const long=t.overlaps.filter(x=>x.a>=0);
  assert.deepEqual(long.map(e=>e.ms),[...r.tasks].sort((a,b)=>b-a));
  assert.ok(Math.abs(total(t.parts.map(time))-r.ms)<1);
  assert.equal(t.yields.length,6*Math.floor((r.n+r.add)/50));
  for(const [a,b,idx,post] of t.yields){
    assert.ok(a>=part(b).a&&a<=part(b).b&&idx%50===0&&[0,1].includes(post));
  }
  for(const s of t.spans)assert.ok(s.a>=part(s.in).a-0.03&&s.b<=part(s.in).b+0.03&&s.b>=s.a,s.in+' '+s.key);
  const m={};
  for(let i=0;i<7;i++)m['phase'+i]=total(t.parts.filter(p=>p.phase===i).map(time));
  Object.assign(m,{yieldPairs:t.yields.length/2,yieldMs:t.yieldedMs,
    rebind:span('existingRebind'),align:span('alignInputs'),projection:span('projectPrefix'),
    buildCheckpoint:span('buildCheckpoint'),validateCheckpoint:span('validateCheckpoint'),
    checkpointEnvelope:span('checkpointEnvelope'),indexBuild:time(part('indexBuild')),
    shardMax:Math.max(...spans('indexShard').map(time)),activeViews:span('activeFloorViews'),
    buildReachable:span('buildReachable'),refresh:span('refreshViews'),assemble:time(part('assemble')),
    copyFloor:stats('assemble.copyFloor'),copyMemory:stats('assemble.copyMemory'),
    copyBoth:stats('assemble.copyFloor')+stats('assemble.copyMemory'),
    publish:span('publish'),publishMax:Math.max(...spans('publish').map(time)),notify:span('notifyActivity'),
    jsonMax:Math.max(...Object.entries(t.stats).filter(([k])=>k.endsWith('.json')).map(([,s])=>s.max)),
    review:span('review'),cas:time(part('cas')),prune:span('pruneAndStage')});
  assert.equal(t.stats['assemble.copyMemory'].calls,r.n);
  assert.equal(t.stats['assemble.copyFloor'].calls,r.n+r.add);
  for(const k of graphs){
    const p=part(k),g=t.hash[k],get=name=>span(name,k),attr=e=>e.parts.find(([key])=>key===k)?.[1]??0;
    for(const field of ['memories','floors','checkpoint','indexes'])
      assert.equal(t.inputs[k+'.'+field],t.inputs['preparedGraph.'+field]);
    assert.equal(g.bytes,t.hash.preGraph.bytes);
    assert.equal(g.count,r.n+r.add);assert.ok(g.wall<=g.graphMs+0.01);
    assert.equal(t.stats[k+'.memoryClone'].calls,r.n);
    assert.equal(t.stats[k+'.validateFloor'].calls,r.n+r.add);
    const event=long.filter(e=>attr(e)>0).sort((a,b)=>attr(b)-attr(a))[0];
    const fields={ms:time(p),mapMemories:get('mapMemories'),memoryClone:stats(k+'.memoryClone'),
      activeYieldStarts:event?t.yields.filter(([a,,,after])=>!after&&a>=event.a&&a<event.a+event.ms).length:null,
      memoryRefs:get('memoryReferences'),checkpointSchema:get('checkpointSchema'),headers:get('headers'),
      floorDispatch:get('floorDispatch'),validateFloor:stats(k+'.validateFloor'),indexSchema:get('indexSchema'),
      orderRefs:get('orderReferences'),shaCalls:g.count,shaBytes:g.bytes,shaWindow:g.wall,shaWindowPct:g.windowPct,
      dispatch:g.dispatch,hex:g.hex,shaSync:g.dispatch+g.hex,shaSyncPct:g.syncPct,shaSyncRegistrationPct:100*(g.dispatch+g.hex)/r.ms,
      taskMs:event?.ms??null,coveredPct:event?100*attr(event)/time(p):null};
    for(const [j,v] of Object.entries(fields))m[k+'.'+j]=v;
  }
  const runtime=graphs.slice(0,2).map(k=>t.hash[k]);
  m.runtimeSync=total(runtime.map(g=>g.dispatch+g.hex));
  m.runtimeSyncPct=100*m.runtimeSync/r.ms;
  m.runtimeWindowsPct=100*total(runtime.map(g=>g.wall))/r.ms;
  m.syncPairVsGraphs=100*m.runtimeSync/total(runtime.map(g=>g.graphMs));
  m.runtimeWindowsVsGraphs=100*total(runtime.map(g=>g.wall))/total(runtime.map(g=>g.graphMs));
  return m;
}
function summarize(pairs){
  const median=f=>med(pairs.map(f).filter(x=>x!=null));
  const f=pair=>pair.new.timeline.overlaps.find(e=>e.a>=0);
  const medians=Object.fromEntries(Object.keys(pairs[0].fields).map(k=>[k,median(p=>p.fields[k])]));
  const counts=frequencies(pairs.map(p=>f(p)?.parts[0]?.[0]??'none'));
  const events=pairs.flatMap(p=>p.new.timeline.overlaps.filter(e=>e.a>=0));
  const complete=Object.fromEntries(graphs.map(k=>[k,pairs.filter(p=>
    p.new.timeline.overlaps.some(e=>e.a>=0&&e.a<=p.new.timeline.parts.find(s=>s.key===k).a&&
      e.a+e.ms>=p.new.timeline.parts.find(s=>s.key===k).b)).length]));
  const tasksWithYield=Object.fromEntries(graphs.map(k=>[k,pairs.filter(p=>p.fields[k+'.activeYieldStarts']>0).length]));
  return {pairs:pairs.length,tasksWithYield,baselineMs:median(p=>p.old.ms),probeMs:median(p=>p.new.ms),
    pairedDeltaPct:median(p=>100*(p.new.ms/p.old.ms-1)),baselineTask:median(p=>maxTask(p.old)),
    probeTask:median(p=>maxTask(p.new)),pairedTaskDelta:median(p=>maxTask(p.new)-maxTask(p.old)),
    longestBy:counts,complete,observed:events.length,observedBy:frequencies(events.map(e=>e.parts[0]?.[0]??'none')),
    maxPublish:Math.max(...pairs.map(p=>p.fields.publishMax)),maxJson:Math.max(...pairs.map(p=>p.fields.jsonMax)),medians};
}
function verify(r){
  const c=ref.checks.find(t=>t.n===r.n&&t.add===r.add);
  assert.deepEqual([r.root,r.checkpoint,r.graph,r.rev],[c.root,c.checkpoint,c.graph,c.rev]);
  assert.equal(r.scans.length,3);
  assert.ok(r.scans.every((s,i)=>s.hits===(i?r.n+r.add:0)&&!s.fallback));
  assert.equal(r.packets.length,Math.ceil(r.add/r.size));
  assert.equal(total(r.packets),r.add);
  assert.equal(r.io.deletes,0);
}
export function inspect12(dir,progress=false){
  const logs={};
  const rows=name=>{
    const file=name+'.jsonl',bytes=readFileSync(join(dir,file));logs[file]=sha(bytes);
    return bytes.toString().trim().split(/\r?\n/).map(s=>JSON.parse(s));
  };
  const full=rows('full'),qa=rows('qa'),trace=rows('trace2'),env=[...full,...qa,...trace].filter(x=>x.type==='env');
  for(const e of env){
    assert.equal(e.bundle,ref.diagnostic.corrected);
    assert.equal(e.overlay,env[0].overlay);assert.deepEqual(e.changed,env[0].changed);
    assert.equal(e.fixtureHash,ref.env.find(k=>k.n===e.n).fixtureHash);
    assert.ok(e.init.supported&&e.init.crossOriginIsolated);
  }
  const onlyRuns=x=>x.filter(r=>r.type==='run');
  const cases=[...onlyRuns(full),...onlyRuns(qa)],cross=onlyRuns(trace);
  for(const r of [...cases,...cross])verify(r);
  const key=r=>[r.n,r.add,r.platform,r.size].join('/');
  const pairs=[];
  for(const group of Object.values(by(cases,r=>key(r)+'/'+r.cycle))){
    if(progress&&group.length<2)continue;
    assert.equal(group.length,2);
    const a=group.find(x=>!x.instrumented),b=group.find(x=>x.instrumented);
    assert.ok(a&&b);
    assert.deepEqual(a.packets,b.packets);
    assert.deepEqual([a.io.reads,a.io.writes,a.io.deletes],[b.io.reads,b.io.writes,b.io.deletes]);
    const pair={old:a,new:b,first:group[0]===b,fields:metrics(b)};
    if(a.n>=500&&a.cycle>=0)pairs.push(pair);
  }
  const large=pairs.filter(p=>p.new.n===4000);
  const cells=Object.entries(by(pairs,p=>key(p.new))).map(([label,list])=>{
    if(!progress){
      assert.equal(list.length,list[0].new.n===4000?4:1);
      if(list.length===4)assert.equal(list.filter(p=>p.first).length,2);
    }
    return {label,...summarize(list)};
  });
  if(!progress){
    assert.equal(cells.length,32);assert.equal(pairs.length,56);assert.equal(large.length,32);
    assert.equal(cases.length,160);assert.equal(cross.length,4);assert.equal(onlyRuns(qa).length,32);
    assert.equal(cases.filter(r=>r.cycle===-1).length,16);
  }
  const matched=cross.map(r=>{
    metrics(r);
    const {timeline:t,cdp}=r;
    const hits=t.overlaps.filter(e=>e.a>=0).map(e=>{
      const related=cdp.runs.filter(v=>Math.abs(v.a-e.a)<1&&Math.abs(v.ms-e.ms)<1.5);
      const best=related.find(v=>v.name==='ThreadControllerImpl::RunTask')??
        related.find(v=>v.name==='BlinkScheduler_PerformMicrotaskCheckpoint')??related[0];
      return {key:e.parts[0][0],ms:e.ms,name:best?.name??null,traceMs:best?.ms??null,deltaStart:best?best.a-e.a:null};
    });
    return {label:key(r),drift:cdp.drift,hits};
  });
  const sizes=Object.entries(by(pairs,p=>p.new.n)).map(([n,list])=>({n:+n,...summarize(list)}));
  const series=Object.entries(by(large,p=>p.new.size)).map(([size,list])=>({size:+size,...summarize(list)}));
  const inputs=Object.values(by(cases.filter(r=>r.instrumented),r=>r.n+'/'+r.add)).map(list=>{
    const {n,add,timeline:t}=list[0];
    for(const r of list)assert.deepEqual(r.timeline.inputs,t.inputs);
    const inputs=Object.fromEntries(Object.entries(t.inputs).filter(([k])=>k==='chat'||k.startsWith('preparedGraph.')));
    return {n,add,...inputs,calls:t.hash.preparedGraph.count,canonicalBytes:t.hash.preparedGraph.bytes};
  });
  const high=large.length?summarize(large):null;
  // Retain each long task's timing and ancestor phases. The unrounded, nested
  // intervals and all yield samples live only in the isolated synthetic logs.
  const samples=pairs.map(({old:a,new:b,first})=>({label:key(b),cycle:b.cycle,probeFirst:first,
    baseline:a.ms,baselineLongest:maxTask(a),probe:b.ms,longest:maxTask(b),tasks:b.timeline.overlaps.map(e=>({
      start:e.a,ms:e.ms,inside:e.inside,parts:e.parts,children:e.spans.slice(0,6),
      phases:[...new Set(e.parts.map(([k])=>b.timeline.parts.find(p=>p.key===k).phase))],
      yieldMarks:e.yieldCount,before:e.prevYield,after:e.nextYield}))}));
  return {logs,engine:env[0].engine,controlHash:env[0].bundle,probeHash:env[0].overlay,changed:env[0].changed,
    counts:{mainPairs:pairs.length,qa:onlyRuns(qa).length,warmup:cases.filter(r=>r.cycle<0).length,cdp:cross.length,
      compared:cases.length+cross.length},inputs,high,series,sizes,cells,samples,matched};
}
