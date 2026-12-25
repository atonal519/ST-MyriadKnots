import {readFileSync,readdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {inspect12,graphs} from './analyze12.mjs';
import {report12} from './report12.mjs';
import {bundle11,sha} from './build11.mjs';
import {bundle12,targets} from './build12.mjs';
const [dir,out,safetyFile='safety1.log',adjacentFile='adjacent1.log']=process.argv.slice(2);
const read=f=>readFileSync(join(dir,f),'utf8');
const digest=f=>sha(readFileSync(f));
function checkTests(f){
  const text=read(f);
  const counts=Object.fromEntries(['tests','pass','fail','skipped','cancelled'].map(k=>[k,
    Number(text.match(new RegExp('ℹ '+k+' (\\d+)\\b'))?.[1])]));
  assert.ok(counts.tests>0&&counts.tests===counts.pass&&counts.fail===0&&counts.skipped===0&&counts.cancelled===0,f);
  return counts;
}
const data=inspect12(dir);
const ref=JSON.parse(readFileSync('measurements-round11.json'));
for(const version of [10,11]){
  const prev=JSON.parse(readFileSync('measurements-round'+version+'.json'));
  for(const [f,h] of Object.entries(prev.sources))assert.equal(digest(f),h,f);
}
const control=await bundle11(),probe=await bundle12();
assert.equal(control.hash,data.controlHash);assert.equal(probe.hash,data.probeHash);
assert.deepEqual(probe.seen,data.changed);
const fixtures=process.env.TT_FIXTURE_ROOT,manifest=join(fixtures,'SHA256SUMS.txt');
assert.equal(digest(manifest),ref.qa.sha);
const records=readFileSync(manifest,'utf8').trim().split(/\r?\n/);
assert.equal(records.length,11);
for(const line of records){
  const [hash,f]=line.split('  ');assert.equal(digest(join(fixtures,f)),hash);
}
data.qa=ref.qa;
data.safety=checkTests(safetyFile);data.adjacent=checkTests(adjacentFile);
assert.equal(data.safety.pass,48);assert.equal(data.adjacent.pass,459);
const changes=JSON.parse(read('cases.json'));
data.cases={};
for(const key of ['scanner','operations','stress']){
  data.cases[key]=changes[key].length;assert.equal(data.cases[key],ref.cases[key].length);
}
assert.ok(changes.scanner.some(s=>s.name==='ST-no-TT'));
data.directed=JSON.parse(read('directed.json'));assert.equal(data.directed.length,20);
for(const f of ['cases.json','directed.json',safetyFile,adjacentFile])data.logs[f]=digest(join(dir,f));
for(const match of data.matched){
  assert.ok(Math.abs(match.drift)<0.05);
  for(const k of graphs){
    const event=match.hits.find(x=>x.key===k);
    assert.equal(event?.name,k==='storeGraph'?'BlinkScheduler_PerformMicrotaskCheckpoint':'ThreadControllerImpl::RunTask');
  }
}
assert.equal(data.high.pairs,32);
for(const s of data.sizes)assert.equal(graphs.reduce((sum,k)=>sum+(s.longestBy[k]??0),0),s.pairs);
for(const r of data.samples){
  for(const task of r.tasks){
    const coverage=task.parts.reduce((sum,p)=>sum+p[1],0);
    assert.ok(Math.abs(coverage-task.inside)<0.1);
  }
}
data.sources=Object.fromEntries([...new Set([...readdirSync('.').filter(f=>f.endsWith('12.mjs')),
  'measurements-round11.json','build11.mjs','prefix11.mjs','cases11.mjs',...targets])].map(f=>[f,digest(f)]));
data.scope={source:'https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8045140931',
  updated:'2026-12-24T20:15:54Z',node:process.version,tt:'2.5.1',st:'1.20.1',
  host:'Synthetic TT, Edge on Windows. Android touch and Windows layouts. No TT host, real disk or sync.',
  timing:'Wall ms. Both arms use the corrected R11 prefix. Paired delta is median of 100*(probe/control-1).',
  label:'starting floors / appended floors / simulated platform / batch size',
  longest:'PerformanceObserver longtask whose start falls within registration. Largest overlap assigns its label.',
  task:'Raw task start relative to registration. Parts are exclusive. Children are the six largest nested overlaps in descending order, not additive. All timestamps and explicit yield edges are in the local logs.',
  phase:'0 other including preGraph, 1 scan and snapshot, 2 prepare, 3 persist, 4 before scan, 5 commitRoot, 6 after scan.',
  bytes:'JSON UTF-8 for input records. Actual canonicalContent bytes at digest submission, per graph.',
  digest:'Union of [before encode, after hex] ranges. Sync = submit incl encode + hex. No CPU attribution or new reuse.',
  baseline:ref.diagnostic.corrected,checks:ref.checks.map(({runs,...rest})=>rest)};
const round=(_,v)=>typeof v==='number'&&!Number.isInteger(v)?+v.toFixed(4):v;
const files=[['ROUND12.md',report12(data)],['measurements-round12.json',JSON.stringify(data,round,2)+'\n']];
for(const [name,content] of files){
  assert.ok(!/undefined|NaN|Infinity/.test(content));
  assert.ok(!existsSync(join(out,name)),name);
}
for(const [f,content] of files){
  writeFileSync(join(out,f),content,{flag:'wx'});
  console.log(f,content.length,digest(join(out,f)));
}
console.log(data.counts,data.safety,data.adjacent);
