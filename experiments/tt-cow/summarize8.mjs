// Verify H against R7, then condense the isolated R8 logs. Run from this directory.
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {join} from 'node:path';
const [dir,out]=process.argv.slice(2);
const read=f=>readFileSync(join(dir,f),'utf8');
const load=f=>JSON.parse(read(f));
const sha=f=>createHash('sha256').update(readFileSync(f)).digest('hex');
const hashFile=f=>sha(join(dir,f));
function middle(values) {
  const sorted=values.slice().sort((a,b)=>a-b);
  const i=sorted.length>>1;
  return +(sorted.length%2?sorted[i]:(sorted[i-1]+sorted[i])/2).toFixed(3);
}
const h7=JSON.parse(readFileSync('measurements-round7.json','utf8'));
const sizes=['H','8','16','32','64'];
const result={base:h7.base,environment:{node:process.version,platform:process.platform,arch:process.arch},
  limit:h7.limit,background:h7.filler,tests:{},traces:{},queues:{},browser:[],sources:{},artifacts:{}};
for(const name of ['large','chain','dense']){
  const r=load(name+'.json'), h=r.rows.H, old=h7[name];
  assert.ok(r.complete);
  assert.equal(r.traceHash,old.traceDigest);
  assert.equal(r.graph,old.graph);
  assert.equal(h.details.segmentDigest,old.segmentDigest);
  assert.deepEqual(h.history,old.history);
  assert.equal(h.after,old.rows.H.totals.physical);
  assert.equal(h.files,old.rows.H.totals.files);
  assert.deepEqual(h.report,old.rows.H.report);
  if(name==='large')assert.deepEqual(r.batches,[5,128,128,128,128]);
  else assert.deepEqual(r.identicalPlans,[0,8,16,32,64]);
  const summary=result.traces[name]={hash:r.traceHash,graph:r.graph,history:h.history,files:h.files,disk:h.disk,
    registration:name==='large'?r.batches:{single:r.batches.length,identicalPlans:r.identicalPlans},
    report:h.report,coldOrder:r.order,rows:{}};
  for(const key of name==='large'?sizes:['H']){
    const row=r.rows[key];
    assert.equal(row.disk,h.disk);
    assert.equal(row.details.segmentDigest,h.details.segmentDigest);
    assert.deepEqual(row.history,h.history);
    assert.deepEqual(row.report,h.report);
    assert.equal(row.cold.length,5);
    assert.deepEqual(row.reads,Array(5).fill(old.rows.H.reads));
    const {fork,...after}=row.details.state;
    const writes=Object.values(after).reduce((sum,x)=>sum+x.writes,0);
    assert.equal(writes-old.rows.H.totals.writes,row.floor.pages-h.floor.pages);
    summary.rows[key]={...row.floor,after:row.after,afterWrites:writes,append:after.append.bytes,appendWrites:after.append.writes,
      revise:after.revise?.bytes,extract:after.extract?.bytes,savedPct:+((1-row.after/h.after)*100).toFixed(2),
      unchangedFloorSavedPct:+((1-row.floor.unchangedFloors/h.floor.unchangedFloors)*100).toFixed(2),
      coldMs:row.cold,medianMs:row.median,reads:row.reads[0]};
  }
  result.artifacts[name+'.json']=hashFile(name+'.json');
}
const registration=load('registration.json');
assert.ok(registration.complete&&registration.traceHash===result.traces.large.hash);
for(const label of sizes){
  const row=registration.rows[label],ref=result.traces.large.rows[label];
  assert.equal(row.hash,registration.rows.H.hash);
  assert.equal(row.records,517);
  assert.equal(row.writes,ref.appendWrites);
  assert.equal(row.singles+row.steps.flatMap(s=>s.packets).length,ref.requests);
  assert.deepEqual(row.steps.map(x=>x.to),[3968,4096,4224,4352,4480]);
  assert.equal(row.reads,registration.rows.H.reads);
  row.deltaFromReplay=row.bytes-ref.append;
  row.totalMs=+row.steps.reduce((n,s)=>n+s.elapsed,0).toFixed(2);
}
result.registration=registration.rows;
result.artifacts['registration.json']=hashFile('registration.json');
for(const probe of ['read','cas']){
  const file='queue-'+probe+'.json',r=load(file);
  assert.ok(r.complete&&r.probe===probe);
  assert.equal(r.traceHash,result.traces.large.hash);
  assert.equal(r.order.length,10);
  for(const label of sizes){
    const ref=result.traces.large.rows[label],s=r.summary[label];
    assert.equal(s.hold.n,10*ref.requests);
    assert.equal(s.wait.n,10*ref.requests);
    assert.equal(r.trials[label].length,10);
    for(const t of r.trials[label]){
      assert.equal(t.bytes,ref.bytes);assert.equal(t.pages,ref.pages);
      assert.equal(t.wait.length,t.hold.length);
      assert.ok([...t.wait,...t.hold].every(x=>Number.isFinite(x)&&x>=0));
    }
    s.elapsedSamples=r.trials[label].map(t=>t.elapsed);
    s.elapsed=middle(s.elapsedSamples);
    s.totalHold=middle(r.trials[label].map(t=>t.hold.reduce((a,b)=>a+b,0)));
    for(const key of ['hold','wait']){
      const sorted=r.trials[label].flatMap(t=>t[key]).sort((a,b)=>a-b);
      s[key].p50=middle(sorted);
      assert.equal(s[key].p95,sorted[Math.ceil(sorted.length*.95)-1]);
      assert.equal(s[key].max,sorted.at(-1));
    }
  }
  result.queues[probe]={order:r.order,ms:r.summary};
  result.artifacts[file]=hashFile(file);
}
for(let i=1;i<=3;i++){
  const file='browser-'+i+'.log',rows=read(file).trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.map(x=>x.platform),['Android','Windows']);
  for(const row of rows){
    assert.equal(row.results.length,10);
    const group={...row,trial:i};
    for(const messages of [24,360]){
      const a=row.results.filter(x=>x.messages===messages);
      assert.deepEqual(a.map(x=>String(x.size||'H')),sizes);
      assert.equal(new Set(a.map(x=>x.fingerprint)).size,1);
      assert.ok(a.every(x=>x.switches===10&&x.cold.length===5));
    }
    result.browser.push(group);
  }
  result.artifacts[file]=hashFile(file);
}
for(const file of ['safety.log','reg.log','foundation.log']){
  const log=read(file);
  const count=key=>Number(log.match(new RegExp('ℹ '+key+' (\\d+)'))?.[1]);
  const tests=count('tests');
  assert.ok(tests>0&&tests===count('pass')&&count('fail')===0&&count('cancelled')===0&&count('skipped')===0);
  assert.equal(log.split(/\r?\n/).filter(l=>/^\s*✔ /.test(l)).length,tests);
  result.tests[file]=tests;
  result.artifacts[file]=hashFile(file);
}
const log=read('safety.log').split(/\r?\n/);
for(const [key,n] of Object.entries({fault:8,retry:4,import:1,packets:1})){
  result[key]=log.filter(s=>s.startsWith(key+' ')).map(s=>JSON.parse(s.slice(key.length+1)));
  assert.equal(result[key].length,n);
}
result.artifacts.bundle=hashFile('build/qqj-app.js');
const files=[...Object.keys(h7.sources),'trace8.mjs','queue8.mjs','replay8.mjs','registration8.mjs','qa8.mjs','round8.test.mjs','summarize8.mjs',
  '../../src/v3/prepared-floor-batches.js','../../src/v3/foundation-runtime.js','../../src/v3/foundation-store.js',
  '../../src/backend-client.js','../../src/tauri-backend.js','../../src/tt-pages.js','series5.mjs','capture6.mjs','sync.mjs'];
for(const f of files)result.sources[f]=sha(f);
for(const [name,hash] of Object.entries(h7.sources)){
  if(!['fixture.mjs','browser5.mjs','runs7.mjs'].includes(name))assert.equal(result.sources[name],hash);
}
writeFileSync(out,JSON.stringify(result,null,2)+'\n');
console.log(result.tests);
console.table(Object.fromEntries(sizes.map(k=>{
  const r=result.traces.large.rows[k],read=result.queues.read.ms[k],cas=result.queues.cas.ms[k];
  return [k,{pages:r.pages,bytes:r.bytes,unchanged:r.unchangedFloors,after:r.after,pct:r.savedPct,reads:r.reads,cold:r.medianMs,
    hold:read.hold.p50,hold95:read.hold.p95,wait:read.wait.p50,p95:read.wait.p95,cas95:cas.wait.p95,ms:read.elapsed}];
})));
