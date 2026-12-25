// Read-only cross-check and reduction of the synthetic traces. All statistics
// use per-registration sums and ratios before taking the median.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const hash=x=>createHash('sha256').update(x).digest('hex');
const sum=list=>list.reduce((s,x)=>s+x,0);
export function median(a){
  const b=[...a].sort((x,y)=>x-y),h=b.length>>1;
  assert.ok(b.length&&b.every(Number.isFinite));
  return b.length%2?b[h]:(b[h-1]+b[h])/2;
}
const exactlyOne=a=>{assert.equal(new Set(a).size,1);return a[0];};
const medians=a=>Object.fromEntries(Object.keys(a[0]).map(k=>[k,median(a.map(x=>x[k]))]));
const extents=a=>[Math.min(...a),Math.max(...a)];
export const platforms=['Android','Windows'],levels=[500,1000,2000,4000];
const adders=[5,128],sizes=[16,32];
const sumBy=(values,key)=>sum(values.map(p=>p[key]));
function metrics(r){
  const {trace:t,n,add,ms,io}=r,p=t.parts,a=Object.values(p),s=t.phases;
  const graph=[p.preparedGraph,p.preGraph,p.storeGraph],inside=a.filter(v=>v.stage===5);
  const scan=a.filter(v=>[1,4,6].includes(v.stage));
  const {assemble_floor:f,assemble_memory:m}=t.copies;
  assert.equal(sumBy(a,'reads'),io.reads);
  assert.equal(sumBy(a,'bodyCount'),sumBy(graph,'bodyCount')+p.floorWrite.bodyCount);
  for(const g of graph)assert.equal(g.bodyCount,n+add);
  exactlyOne(graph.map(g=>g.bodyBytes));
  assert.equal(t.distinctBodies,n+add);
  assert.equal(p.floorWrite.bodyCount,add);
  assert.equal(f.hits+f.misses,n+add);assert.equal(m.hits+m.misses,n);
  assert.equal(Object.keys(t.copies).length,2);
  for(const pass of [[p.initialScan,p.beforeScan,p.afterScan],[p.initialFingerprint,p.beforeFingerprint,p.afterFingerprint]]){
    assert.ok(exactlyOne(pass.map(v=>v.hashes))>0);
    assert.ok(exactlyOne(pass.map(v=>v.hashBytes))>0);
  }
  for(const i of [0,1,2,3,4,5,6])assert.ok(Math.abs(s[i]-sumBy(a.filter(v=>v.stage===i),'ms'))<0.001);
  assert.ok(Math.abs(ms-sum(s))<3);
  const scans=s[1]+s[4]+s[6],graphs=sumBy(graph,'ms'),other=s[0]-p.preGraph.ms;
  const content=t.windows.preparedGraphContent+t.windows.preGraphContent+t.windows.storeGraphContent;
  const assembled=p.assemble.ms+p.activeViews.ms;
  const stats={
    ms,initial:s[1],prepare:s[2],persist:s[3],before:s[4],commit:s[5],after:s[6],other,
    scans,scanPct:100*scans/ms,graphs,graphPct:100*graphs/ms,commitPct:100*s[5]/ms,
    floorWrite:p.floorWrite.ms,floorWritePct:100*p.floorWrite.ms/ms,
    projection:p.projection.ms,indexBuild:p.indexBuild.ms,preparedGraph:p.preparedGraph.ms,
    preGraph:p.preGraph.ms,storeGraph:p.storeGraph.ms,commitOpen:p.commitOpen.ms,
    storeGraphPct:100*p.storeGraph.ms/s[5],assembled,overlap:p.assemble.ms,
    floors:t.windows.floors,memories:t.windows.memories,indexes:t.windows.indexes,
    cas:p.cas.ms,reachable:p.reachable.ms,confirm:p.confirm.ms,
    content,storeContent:t.windows.storeGraphContent,
    bodyCount:sumBy(a,'bodyCount'),bodyBytes:sumBy(a,'bodyBytes'),distinctBodies:t.distinctBodies,
    graphBodyCount:sumBy(graph,'bodyCount'),graphBodyBytes:sumBy(graph,'bodyBytes'),
    scanSHA:sumBy(scan,'hashes'),scanBytes:sumBy(scan,'hashBytes'),sha:sumBy(a,'hashes'),shaBytes:sumBy(a,'hashBytes'),
    floorHits:f.hits,memoryHits:m.hits,copyMisses:f.misses+m.misses,copyB:f.bytes+m.bytes,copyMs:f.ms+m.ms,
    floorCopyB:f.bytes,floorCopyMs:f.ms,memoryCopyB:m.bytes,memoryCopyMs:m.ms,
    commitReads:sumBy(inside,'reads'),commitFound:sumBy(inside,'found'),commitReadMs:sumBy(inside,'readMs'),
    assemblyReads:p.assemble.reads,assemblyReadMs:p.assemble.readMs,
    reads:io.reads,found:sumBy(a,'found'),paths:t.distinctReads,readMs:sumBy(a,'readMs'),
    packets:r.packets.length,writes:io.writes,writeBytes:io.bytes
  };
  assert.ok(Object.values(stats).every(v=>Number.isFinite(v)&&v>=0));
  return stats;
}
function cell(group,pairs){
  assert.equal(group.length,pairs+2);
  const original=group.filter(r=>!r.traced),warm=group.filter(r=>r.warm),sample=group.filter(r=>r.cycle>=0);
  assert.equal(original.length,1);assert.equal(warm.length,1);
  assert.deepEqual(sample.map(r=>r.cycle),[0,1,2,3]);
  const {n,add,size,platform,graph,rev}=original[0],rows=sample.map(metrics);
  const parts=Object.fromEntries(Object.keys(sample[0].trace.parts).map(k=>[k,medians(sample.map(r=>{
    const {key,stage,types,...data}=r.trace.parts[k];return data;
  }))]));
  const spread=Object.fromEntries(['ms','scans','graphs','commit','reads','writeBytes'].map(k=>[k,extents(rows.map(v=>v[k]))]));
  return {n,add,size,platform,graph,rev,plainMs:original[0].ms,warmMs:warm[0].ms,
    ...medians(rows),parts,spread,samples:rows};
}
function compare(a,b){
  assert.equal(a.size,16);assert.equal(b.size,32);
  const pct=a.samples.map((v,i)=>100*(b.samples[i].ms/v.ms-1));
  return {platform:a.platform,n:a.n,add:a.add,ms16:a.ms,ms32:b.ms,
    ratioPct:100*(b.ms/a.ms-1),pairedPct:median(pct),wins:pct.filter(x=>x<0).length,
    pairedRange:extents(pct),writeDiff:b.writes-a.writes,byteDiff:b.writeBytes-a.writeBytes,
    savings:a.floorWrite-b.floorWrite,paired:pct};
}
function scaling(cells,key){
  const x=cells.map(c=>c.n),y=cells.map(c=>c[key]),meanX=sum(x)/x.length,meanY=sum(y)/y.length;
  const slope=sum(x.map((v,i)=>(v-meanX)*(y[i]-meanY)))/sum(x.map(v=>(v-meanX)**2));
  const residual=sum(x.map((v,i)=>(y[i]-meanY-slope*(v-meanX))**2));
  return {factor:y.at(-1)/y[0],per1000:slope*1000,r2:1-residual/sum(y.map(v=>(v-meanY)**2))};
}
export function inspect(dir,files,available=false){
  const logs=files.map(f=>({f,raw:readFileSync(join(dir,f),'utf8')}));
  const records=logs.flatMap(({raw})=>raw.trim().split(/\r?\n/).map(JSON.parse));
  const env=records.filter(e=>e.type==='env'),runs=records.filter(e=>e.type==='run');
  assert.equal(records.length,env.length+runs.length);
  for(const k of ['plain','probe','engine'])exactlyOne(env.map(e=>e[k]));
  for(const item of env)assert.deepEqual(item.sources,env[0].sources);
  assert.notEqual(env[0].plain,env[0].probe);
  const cells=[],comparisons=[],trends=[],checks=[];
  for(const n of [12,180,...levels]){
    const inputs=env.filter(e=>e.n===n),trials=runs.filter(r=>r.n===n);
    if(available&&trials.length!==(n<500?16:48))continue;
    assert.equal(inputs.length,2);
    assert.equal(trials.length,n<500?16:48);
    assert.equal(exactlyOne(inputs.map(e=>e.fixtureHash)),hash(readFileSync(join(dir,'base-'+n+'.json'))));
    exactlyOne(inputs.map(e=>e.init.base));
    const rev=exactlyOne(inputs.map(e=>e.init.rev));
    if(n>=500)for(const platform of platforms)for(const add of adders){
      const orders=[0,1,2,3].map(j=>trials.filter(r=>r.platform===platform&&r.add===add&&r.cycle===j).map(r=>r.size).join(','));
      assert.equal(orders.filter(o=>o==='16,32').length,2);
      assert.equal(orders.filter(o=>o==='32,16').length,2);
    }
    for(const platform of platforms){
      const e=inputs.find(e=>e.platform===platform);
      assert.ok(e.init.crossOriginIsolated&&e.init.platform===platform);
      for(const add of adders){
        const graph=exactlyOne(trials.filter(r=>r.add===add).map(r=>r.graph));
        assert.match(graph,/^[0-9a-f]{64}$/);
        const both=[];
        for(const size of sizes){
          const group=trials.filter(r=>r.add===add&&r.size===size&&r.platform===platform);
          for(const r of group){
            assert.equal(r.rev,rev+1);assert.equal(r.io.deletes,0);
            assert.equal(r.packets.length,Math.ceil(add/size));assert.equal(sum(r.packets),add);
            assert.ok(r.packets.every(v=>v===Math.min(add,size)));
            assert.equal(r.traced,!!r.trace);
            if(r.warm)metrics(r);
          }
          for(const k of ['writes','reads'])exactlyOne(trials.filter(r=>r.add===add&&r.size===size).map(r=>r.io[k]));
          if(n<500){
            assert.equal(group.length,2);assert.equal(group.filter(r=>r.traced).length,1);
            metrics(group.find(r=>r.traced));
          }else{
            const row=cell(group,e.pairs);
            cells.push(row);both.push(row);
          }
        }
        if(both.length)comparisons.push(compare(...both));
        checks.push({platform,n,add,rev:rev+1,graph,registrations:trials.length/4});
      }
    }
  }
  if(!available){
    assert.equal(env.length,12);assert.equal(runs.length,224);
    assert.equal(cells.length,32);assert.equal(comparisons.length,16);
    for(const platform of platforms)for(const add of adders)for(const size of sizes){
      const series=cells.filter(c=>c.add===add&&c.size===size&&c.platform===platform);
      assert.deepEqual(series.map(c=>c.n),levels);
      const growth=Object.fromEntries(['ms','scans','graphs','commit','assembled','storeGraph','copyMs'].map(k=>[k,scaling(series,k)]));
      trends.push({platform,add,size,growth});
    }
  }
  const counts={qa:runs.filter(r=>r.n<500).length,plain:runs.filter(r=>r.n>=500&&!r.traced).length,
    warm:runs.filter(r=>r.warm).length,timed:cells.length*4,all:runs.length};
  return {logs:Object.fromEntries(logs.map(({f,raw})=>[f,hash(raw)])),counts,env,checks,cells,comparisons,trends};
}
