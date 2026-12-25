import {readFileSync,readdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {sha} from './build11.mjs';
import {bundle14} from './build14.mjs';
import {bundle15} from './build15.mjs';
import {meterSource14} from './trace14.mjs';
import {analyze15} from './analyze15.mjs';
import {report15} from './report15.mjs';
const [dir,out]=process.argv.slice(2);
const ref=JSON.parse(readFileSync('measurements-round14.json'));
const hash=f=>sha(readFileSync(f)),logs={};
for(const n of [10,11,12,13,14]){
  const earlier=JSON.parse(readFileSync('measurements-round'+n+'.json'));
  for(const [f,digest] of Object.entries(earlier.sources))assert.equal(hash(f),digest,f);
}
const fixtures=process.env.TT_FIXTURE_ROOT,manifest=join(fixtures,'SHA256SUMS.txt');
assert.equal(hash(manifest),ref.qa.sha);
const records=readFileSync(manifest,'utf8').trim().split(/\r?\n/);
assert.equal(records.length,11);
for(const row of records){const [digest,file]=row.split('  ');assert.equal(hash(join(fixtures,file)),digest);}
const code=await bundle15(),control=await bundle14(),archives={};
const source=meterSource14('full')+'\n'+readFileSync('meter15.mjs','utf8');
for(const mode of ['full','qa','trace']){
  const a=analyze15(dir,mode);
  assert.equal(a.control,control.hash);assert.equal(control.hash,ref.archives.full.bundle);
  assert.equal(a.bundle,code.hash);assert.deepEqual(a.changed,code.seen);assert.equal(a.meter,sha(source));
  assert.equal(a.engine,archives.full?.engine??a.engine);
  archives[mode]=a;logs[mode+'.jsonl']=a.hash;
}
const counts={};
for(const k of ['main','warm','count','profiles'])counts[k]=Object.values(archives).reduce((n,v)=>n+v[k],0);
assert.deepEqual(counts,{main:168,warm:16,count:184,profiles:96});
function read(f){
  logs[f]=hash(join(dir,f));
  return readFileSync(join(dir,f),'utf8');
}
const load=k=>JSON.parse(read(k+'.json'));
function tests(k,n){
  const text=read(k+'.log');
  const stats=Object.fromEntries(['tests','pass','fail','cancelled','skipped','todo'].map(v=>
    [v,Number(text.match(new RegExp('ℹ '+v+' (\\d+)\\b'))?.[1])]));
  assert.deepEqual(stats,{tests:n,pass:n,fail:0,cancelled:0,skipped:0,todo:0});
  return stats;
}
const safety=tests('safety',48),adjacent=tests('adjacent',459);
const short=load('short'),mid=load('mid'),category=load('category'),ownership=load('ownership'),stress=load('stress');
const positive=load('positive'),baseline=load('baseline'),states=load('states');
assert.deepEqual(states.map(s=>s.platform).sort(),['Android','Windows']);
for(const s of states){
  assert.equal(s.file,'state-'+s.platform+'.json');
  const input=JSON.parse(read(s.file));
  assert.equal(sha(JSON.stringify(input)),s.hash);
  assert.equal(input.cold,s.cold);
}
assert.equal(positive.length,8);assert.equal(baseline.length,8);
for(const p of positive){
  const {counts,project,durations,paths,...main}=p;
  assert.deepEqual(main,baseline.find(v=>v.platform===p.platform&&v.name===p.name));
  assert.ok(counts&&project&&paths.length);
}
assert.equal(category.length,8);
for(const x of category){assert.deepEqual(x.candidate,x.base);assert.ok(x.candidate.code&&!x.candidate.roots);}
assert.equal(ownership.length,4);
for(const x of ownership){assert.deepEqual(x.control,x.test);assert.ok(x.test.restored&&!x.test.rejectedWrites);}
assert.equal(stress.length,51);assert.equal(short.interrupted.length,96);assert.equal(mid.interrupted.length,24);
for(const t of [short,mid]){
  assert.equal(t.success.length,8);
  for(const v of t.interrupted){
    assert.ok(!v.rootWrites&&v.oldGraph&&v.recovered);
    assert.deepEqual(v.retry.slice(-4),['prepare','pre','assembly','store']);
  }
  for(const v of t.success)assert.equal(v.roots,v.name==='rebase'?2:1);
}
const prefix=load('prefix'),previous=load('previous');
const cases=Object.fromEntries(['scanner','operations','stress'].map(k=>[k,prefix[k].length]));
assert.deepEqual(cases,ref.cases);assert.ok(prefix.scanner.some(x=>x.name==='ST-no-TT'));
assert.equal(previous.length,20);assert.equal(short.validation.length,16);
const sources=Object.fromEntries([...new Set([...readdirSync('.').filter(f=>f.endsWith('15.mjs')).sort(),
  'measurements-round14.json',...Object.keys(ref.sources),'../../src/v3/floor-binding.js',
  '../../src/v3/migration-prefix.js','../../src/v3/prepared-floor-batches.js'])].map(f=>[f,hash(f)]));
const scope={source:'https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8050581219',
  updated:'2026-12-25T00:17:48Z',node:process.version,tt:'2.5.1',st:'1.20.1',engine:archives.full.engine,
  host:'Offline synthetic in-memory TT, Windows Edge desktop and touch profiles. No actual host, disk or sync.',
  units:'ms. Control = exact R14 bundle, timed = markers only. Paired within size, profile, append and cycle. Exclude warm-ups. Null means not observed.',
  previous:ref.scope.previous,edgeColumns:['name','startMs','wallMs','longtaskIntersections(index,ms)','firstTask','lastTask','rendererCpuMs'],
  task:'The task containing the old-floor path is identified by ThreadControllerImpl::RunTask in a separate CDP pass. Task IDs are local. Trace retains tasks from the last scanner pause through first graph resumption.',
  trace:'Renderer main-thread tts deltas including observer cost, not background work. Only explicit scheduler waits are classified as such. Await alone does not establish a task switch.',
  window:'Last initial scan timer resume through first prepare graph yield request, excluding both explicit waits. Four match calls counted separately.',
  profile:'H+16, 128 records per graph slice (8 in shared QA), 128 completed records trigger assembly yielding. No loop yield added.',
  bytes:'Sum of JSON UTF-8 bytes per floor, after timing. Changed counts refer to locator, predecessor or assistantSeq only. No timing of actual physical storage.',
  calibration:'Non-performance controls exercise shifted messages, insertion, a migrated prefix, and synthetic state replay on two mock platforms.'};
const data={scope,counts,archives,qa:ref.qa,sources,logs,cases,previous:previous.length,
  safety,adjacent,short,mid,category,ownership,stress,positive,states};
const round=(k,v)=>typeof v==='number'&&!Number.isInteger(v)?Number(v.toFixed(6)):v;
const files=[['ROUND15.md',report15(data)],['measurements-round15.json',JSON.stringify(data,round)+'\n']];
for(const [name,content] of files){
  assert.ok(!/undefined|NaN|Infinity/.test(content));assert.ok(!existsSync(join(out,name)),name);
}
for(const [name,content] of files){
  writeFileSync(join(out,name),content,{flag:'wx'});
  console.log(name,content.length,hash(join(out,name)));
}
console.log(counts,safety,adjacent);
