import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const [dir,recovery,output]=process.argv.slice(2);
const read=name=>readFileSync(join(dir,name),'utf8');
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const round=n=>+n.toFixed(3);
function stats(a){
  assert.ok(a.length>0&&a.every(x=>Number.isFinite(x)),'missing timing');
  const b=a.slice().sort((x,y)=>x-y),m=b.length>>1;
  return {n:a.length,min:b[0],p50:round(b.length%2?b[m]:(b[m-1]+b[m])/2),p95:b[Math.ceil(b.length*.95)-1],max:b.at(-1)};
}
const all=[],proof={inputs:{},env:[],rows:{},counts:{main:0,success:0,read:0,conflict:0,probes:0,trials:0}};
const highHash=JSON.parse(readFileSync('measurements-round8.json','utf8')).registration.H.hash;
for(const tag of ['paired','disk','high','high-repeat']){
  const file=tag+'.ndjson',rows=read(file).trim().split(/\r?\n/).map(JSON.parse);
  proof.inputs[file]=sha(join(dir,file));
  assert.equal(rows.pop().type,'done');
  for(const env of rows.filter(x=>x.type==='env')){
    proof.env.push({...env,tag});
    const {n,platform,pairs}=env;
    assert.equal(pairs,n===24?2:tag==='paired'?24:tag==='disk'?12:2);
    const data=rows.filter(x=>x.type==='trial'&&x.n===n&&x.platform===platform);
    assert.equal(data.length,pairs*2);
    for(let i=0;i<pairs;i++){
      const pair=data.filter(x=>x.pair===i);
      assert.deepEqual(pair.map(x=>x.size),i%2?[32,16]:[16,32]);
      assert.equal(pair[0].rotation,pair[1].rotation);
      assert.equal(pair[0].graph,pair[1].graph);
      assert.equal(pair[0].front,pair[1].front);
      for(const r of pair){
        const by=k=>r.samples.filter(x=>x.kind===k);
        const count=n===3963?4:1;
        for(const k of ['main','success','read','conflict']){
          assert.equal(by(k).length,k==='main'?r.steps.length:count);
          proof.counts[k]+=by(k).length;
        }
        proof.counts.probes+=r.pulse.length;proof.counts.trials++;
        assert.equal(r.pulse.length,3*count);
        assert.equal(by('floor').reduce((s,x)=>s+x.count,0),n===3963?517:128);
        assert.equal(by('floor').length,count*(128/r.size)+(n===3963?1:0));
        for(const x of r.samples){
          assert.ok(x.queue>=0&&x.execute>=0&&x.overhead>=0);
          assert.ok(Math.abs(x.total-x.queue-x.execute-x.overhead)<0.004,'inconsistent timing');
        }
        if(tag==='disk')assert.equal(r.flushed,r.writes+1);
        if(n===3963)assert.equal(r.graph,highHash);
        all.push({...r,tag});
      }
    }
  }
  for(const n of new Set(rows.map(x=>x.n))){
    const env=rows.filter(x=>x.type==='env'&&x.n===n);
    assert.deepEqual(env.map(x=>x.platform),['Android','Windows']);
    assert.equal(env[0].fixtureHash,env[1].fixtureHash);
  }
}
const metrics=k=>['queue','execute','overhead','total'].map(field=>[field,stats(k.map(x=>x[field]))]);
const print=[];
for(const group of ['short','paired','disk','high'])for(const platform of ['Android','Windows']){
  const rows=all.filter(x=>x.platform===platform&&(x.n===24?'short':x.n===3963?'high':x.tag)===group);
  assert.equal(new Set(rows.map(x=>x.graph)).size,1);
  const groupResult=(proof.rows[group]??={})[platform]={};
  const both=[];
  for(const size of [16,32]){
    const a=rows.filter(x=>x.size===size);
    const s=a.flatMap(x=>x.samples),t=groupResult[size]={
      graph:a[0].graph,front:a[0].front,total:stats(a.map(x=>x.ms)),slowest:stats(a.map(x=>x.slowest)),
      writes:stats(a.map(x=>x.writes)),bytes:stats(a.map(x=>x.bytes)),task:stats(a.flatMap(x=>x.pulse))};
    for(const kind of ['floor','read','success','conflict','main'])
      t[kind]=Object.fromEntries(metrics(s.filter(x=>x.kind===kind)));
    t.trials=a.map(x=>({session:x.tag,pair:x.pair,ms:x.ms,slowest:x.slowest,steps:x.steps}));
    both.push(a);
    print.push([group,platform,size,t.total.n,t.total.p50,t.total.p95,t.writes.p50,t.bytes.p50,t.slowest.p50,t.slowest.max,t.success.queue.p50,t.success.execute.p50,t.success.total.p50,t.success.total.p95,t.read.total.p50,t.read.total.p95,t.conflict.queue.p50,t.task.p95,t.main.total.p50].join(' '));
  }
  const delta=both[0].map((x,i)=>{
    const y=both[1][i];assert.equal(y.pair,x.pair);assert.equal(y.tag,x.tag);
    return round(y.ms-x.ms);
  });
  groupResult.paired={deltaMs:stats(delta),faster32:delta.filter(x=>x<0).length,deltas:delta,
    changePct:round(100*(groupResult[32].total.p50/groupResult[16].total.p50-1))};
}
console.log('scenario platform size pairs ms50 ms95 writes bytes slow50 slowMax successQueue50 successExec50 success50 success95 read50 read95 conflictQueue50 task95 ownRoot50');
console.log(print.join('\n'));
console.log('pairs',Object.fromEntries(Object.entries(proof.rows).map(([group,row])=>[group,Object.values(row).map(x=>[x.paired.faster32,x.paired.changePct,x.paired.deltaMs.p50])])));
console.log(proof.counts);
proof.recovery=JSON.parse(read(recovery+'/results.json'));
assert.ok(proof.recovery.complete&&proof.recovery.cases.length===8&&proof.recovery.divergence.length===2);
proof.verification=JSON.parse(read('verified.json'));
assert.equal(proof.verification.verified,26);
const safety=read('safety.log');
assert.match(safety,/ℹ pass 48\b/);assert.match(safety,/ℹ fail 0\b/);
proof.safety=48;
for(const path of [recovery+'/results.json','verified.json','safety.log'])proof.inputs[path]=sha(join(dir,path));
const prior=JSON.parse(readFileSync('measurements-round8.json'));
for(const [f,h] of Object.entries(prior.sources))assert.equal(sha(f),h,f);
proof.sources={...prior.sources};
for(const f of ['duel9.mjs','browser9.mjs','recovery9.mjs','vault9.mjs','verify9.mjs','summarize9.mjs','measurements-round8.json'])proof.sources[f]=sha(f);
writeFileSync(output,JSON.stringify(proof,null,2)+'\n');
