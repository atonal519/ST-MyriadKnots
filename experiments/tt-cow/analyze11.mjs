import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

export const sha=f=>createHash('sha256').update(readFileSync(f)).digest('hex');
export function median(xs){
  const a=[...xs].sort((a,b)=>a-b);
  assert.ok(a.length&&a.every(Number.isFinite));
  return (a[Math.floor((a.length-1)/2)]+a[Math.floor(a.length/2)])/2;
}
const sum=xs=>xs.reduce((a,b)=>a+b,0);
const flat=(rows,k)=>rows.map(r=>r[k]);
const med=(rows,k)=>median(flat(rows,k));
const only=xs=>{assert.equal(new Set(xs).size,1);return xs[0];};
const maximum=xs=>xs.length?Math.max(...xs):null;
const signature=r=>[r.rev,r.root,r.checkpoint,r.graph].join('-');
function metrics(r){
  const [first,before,after]=r.scans;
  return {
    ms:r.ms,first:first.ms,before:before.ms,after:after.ms,scan:sum(flat(r.scans,'ms')),
    hashes:sum(flat(r.scans,'sha')),hits:sum(flat(r.scans,'hits')),peak:maximum(flat(r.scans,'chunk')),
    rescanPeak:Math.max(before.chunk,after.chunk),longest:maximum(r.tasks),tasks:r.tasks.length,
    reads:r.io.reads,writes:r.io.writes,bytes:r.io.bytes,cycle:r.cycle
  };
}
function group(rows){
  return {
    ...Object.fromEntries(['ms','first','before','after','scan','hits','hashes','reads','writes','bytes']
      .map(k=>[k,med(rows,k)])),
    peak:maximum(flat(rows,'peak')),rescanPeak:maximum(flat(rows,'rescanPeak')),
    longest:maximum(flat(rows,'longest').filter(Number.isFinite)),
    msRange:[Math.min(...flat(rows,'ms')),Math.max(...flat(rows,'ms'))],samples:rows
  };
}
const speed=(a,b,k)=>100*(1-b[k]/a[k]);
export function inspect11(dir,partial=false){
  const ref=JSON.parse(readFileSync('measurements-round10.json'));
  const files=['qa2.jsonl','full.jsonl'];
  const all=files.flatMap(f=>readFileSync(join(dir,f),'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse));
  const runs=all.filter(r=>r.type==='run'),env=all.filter(r=>r.type==='env');
  assert.equal(runs.length+env.length,all.length);
  only(flat(env,'bundle'));only(flat(env,'engine'));
  const cells=[],checks=[];
  for(const n of [12,180,500,1000,2000,4000]){
    const rows=runs.filter(r=>r.n===n),meta=env.filter(r=>r.n===n);
    const count=n<500?1:4;
    if(partial&&rows.length!==(n<500?16:68))continue;
    assert.equal(rows.length,n<500?16:68);
    assert.equal(meta.length,2);assert.equal(only(flat(meta,'fixtureHash')),ref.env.find(r=>r.n===n).fixtureHash);
    for(const e of meta){
      assert.ok(e.init.supported&&e.init.crossOriginIsolated);
      assert.equal(e.init.base,ref.env.find(x=>x.n===n).init.base);
    }
    for(const add of [5,128]){
      const batch=rows.filter(r=>r.add===add);
      only(batch.map(signature));
      assert.equal(batch[0].graph,ref.checks.find(r=>r.n===n&&r.add===add).graph);
      const {root,checkpoint,graph,rev}=batch[0];
      checks.push({n,add,root,checkpoint,graph,rev,runs:batch.length});
      for(const r of batch){
        assert.equal(r.scans.length,3);assert.equal(r.io.deletes,0);
        assert.equal(r.rev,meta[0].init.rev+1);
        assert.equal(r.packets.length,Math.ceil(add/r.size));assert.equal(sum(r.packets),add);
        for(const [i,s] of r.scans.entries()){
          const hit=i>0&&r.enabled;
          assert.equal(s.total,n+add);assert.equal(s.hits,hit?n+add:0);
          assert.equal(s.reason,hit?'same':r.enabled?'initial':'control');
          assert.equal(s.start,hit?null:1);assert.equal(s.fallback,'');
          if(hit)assert.equal(s.sha,1);
          assert.ok(s.chunk<=s.ms+.01&&s.chunk>=0);
        }
      }
      for(const platform of ['Android','Windows'])for(const size of [16,32]){
        const pairRows=batch.filter(r=>r.platform===platform&&r.size===size&&r.cycle>=0);
        assert.equal(pairRows.length,count*2);
        const original=[],prefix=[],paired=[];
        for(let i=0;i<count;i++){
          const pair=pairRows.filter(r=>r.cycle===i);
          assert.equal(pair.length,2);assert.notEqual(pair[0].enabled,pair[1].enabled);
          const a=pair.find(r=>!r.enabled),b=pair.find(r=>r.enabled);
          assert.deepEqual(a.packets,b.packets);
          assert.deepEqual([a.io.writes,a.io.reads],[b.io.writes,b.io.reads]);
          const calls=only(flat(a.scans,'sha'));
          assert.equal(calls,b.scans[0].sha);
          if(n>=500)assert.equal(calls,2*(n+add)+1);
          const x=metrics(a),y=metrics(b);original.push(x);prefix.push(y);
          paired.push({prefixFirst:pair[0].enabled,ms:x.ms-y.ms,pct:speed(x,y,'ms'),scanPct:speed(x,y,'scan')});
        }
        if(count>1)assert.equal(paired.filter(x=>x.prefixFirst).length,2);
        const a=group(original),b=group(prefix);
        cells.push({platform,n,add,size,original:a,prefix:b,
          change:med(paired,'pct'),difference:med(paired,'ms'),scanChange:med(paired,'scanPct'),
          faster:paired.filter(x=>x.ms>0).length,paired});
      }
    }
  }
  const counts={qa:runs.filter(x=>x.n<500).length,warm:runs.filter(x=>x.cycle<0).length,
    timed:runs.filter(x=>x.n>=500&&x.cycle>=0).length,all:runs.length};
  if(!partial){
    assert.deepEqual(counts,{qa:32,warm:16,timed:256,all:304});
    assert.equal(cells.length,48);assert.equal(checks.length,12);
  }
  return {counts,env,checks,cells,logs:Object.fromEntries(files.map(f=>[f,sha(join(dir,f))]))};
}
