import {readFileSync,readdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {sha} from './build11.mjs';
import {bundle16} from './build16.mjs';
import {meterSource14} from './trace14.mjs';
import {analyze16} from './analyze16.mjs';
import {report16} from './report16.mjs';
const [dir,out]=process.argv.slice(2);
const ref=JSON.parse(readFileSync('measurements-round15.json'));
const hash=f=>sha(readFileSync(f)),logs={};
for(const n of [10,11,12,13,14,15]){
  const earlier=JSON.parse(readFileSync('measurements-round'+n+'.json'));
  for(const [f,digest] of Object.entries(earlier.sources))assert.equal(hash(f),digest,f);
}
const fixtures=process.env.TT_FIXTURE_ROOT,manifest=join(fixtures,'SHA256SUMS.txt');
assert.equal(hash(manifest),ref.qa.sha);
const records=readFileSync(manifest,'utf8').trim().split(/\r?\n/);
assert.equal(records.length,11);
for(const row of records){const [digest,file]=row.split('  ');assert.equal(hash(join(fixtures,file)),digest);}
const code=await bundle16();
const meter=sha(meterSource14('full')+'\n'+readFileSync('meter16.mjs','utf8'));
const archives={},heights=[500,1000,2000,4000];
const stamps=new Map();
for(const [mode,ns] of [['qa',[12]],['full',heights],['trace',heights]]){
  const files=ns.map(n=>analyze16(dir,mode,n,logs));
  for(const a of files){
    for(const e of a.env){
      assert.equal(e.engine,ref.scope.engine);
      assert.equal(e.bundle,code.hash);assert.equal(e.meter,meter);
      assert.deepEqual(e.changed,code.seen);
    }
    for(const s of a.samples){
      const k=s.n+'/'+s.add,signature=s.matches.map(({ms,cpu,task,...match})=>match);
      if(stamps.has(k))assert.deepEqual(signature,stamps.get(k));
      else stamps.set(k,signature);
    }
  }
  const samples=files.flatMap(a=>a.samples);
  archives[mode]={files:files.map(a=>a.name),env:files.flatMap(a=>a.env),
    rows:files.flatMap(a=>a.rows),cells:files.flatMap(a=>a.cells),samples};
}
const counts={};
for(const [mode,a] of Object.entries(archives)){
  counts[mode]=a.samples.filter(s=>s.cycle>=0).length;
  if(mode==='full')counts.warm=a.samples.length-counts.full;
}
assert.deepEqual(counts,{qa:64,full:256,warm:32,trace:80});
counts.total=Object.values(counts).reduce((a,v)=>a+v,0);
const full=archives.full.samples.filter(s=>s.cycle>=0);
assert.equal(full.filter(v=>v.cap===0).length,64);
assert.equal(stamps.size,12);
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
  const {counts,project,durations,paths,turns,skips,...main}=p;
  assert.deepEqual(main,baseline.find(v=>v.platform===p.platform&&v.name===p.name));
  assert.ok(counts&&project&&paths.length);
  if(p.name==='frozen')assert.deepEqual(skips,['witness']);
  else assert.equal(turns.length,p.name==='state'?1:2);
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

const userBase=load('userBase'),userPost=load('userPost');
assert.equal(userBase.length,2);assert.deepEqual(userBase,userPost);
for(const row of userPost)assert.ok(row.witnessUnchanged&&row.status==='ready'&&row.userIndex!==row.assistantIndex);
const interrupt=load('interrupt');
assert.equal(interrupt.length,44);
for(const platform of ['Windows','Android']){
  const list=interrupt.filter(s=>s.platform===platform);
  assert.equal(list.length,22);
  for(const limit of [64,128,256]){
    const ix=list.filter(r=>r.limit===limit&&r.n===500);
    assert.deepEqual(ix.map(r=>r.target),['beforeFirst','pending','verified','tail']);
  }
  assert.equal(new Set(list.filter(r=>r.n===180).map(r=>r.name)).size,10);
}
for(const r of interrupt){
  assert.ok(r.priorRoot&&!r.ownWrites&&r.beforeProjection&&r.recovered&&r.closed===1);
  assert.deepEqual(r.retry,['prepare','pre','assembly','store']);
  assert.deepEqual(r.scans.slice(0,2),[0,0]);
}
const sources=Object.fromEntries([...new Set([...readdirSync('.').filter(f=>f.endsWith('16.mjs')).sort(),
  'measurements-round15.json',...Object.keys(ref.sources),'../../src/v3/floor-binding.js','../../src/tt-daily.js',
  '../../src/v3/message-floor-anchor.js','../../src/v3/studio-message.js','../../src/v3/memory-exclusion.js'])].map(f=>[f,hash(f)]));
const scope={source:'https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8051973077',updated:'2026-12-25T01:19:42Z',
  tt:'2.5.1',st:'1.20.1',node:process.version,engine:ref.scope.engine,
  fixture:'TT-QA v1 on synthetic isolated in-memory TT. No host IPC, real disk, sync, models or live users.',
  controls:'One build, H+16, 128 per graph slice (8 on QA), assembly triggers at 128. Old floors cap=0 means no added yields, no new root or witness checks.',
  pairing:'Same machine, simulated platform, n, append and cycle. Four cyclic rotations of [0,64,256,128]. Negative cycles excluded.',
  times:'Milliseconds relative to registration. Null means not measured or undetected. Wall and CPU medians independent. CPU is renderer thread time from CDP tts deltas on separate runs.',
  sample:'first covers final scanner resumption through first request. tail covers final resumption through first graph request. Without a pause, both cover the same window. No scanner pause for QA 12+5.',
  boundaries:'batches.work excludes guard, wait and new records. wait starts at pause request. gate starts at resumption. final is an extra check after new records, before projection, without a queue pause.',
  checks:'op, epoch, host include recheck after root access. root includes fresh store.readRoot and comparison. input verifies the complete retained input witness. other includes marker and bookkeeping time.',
  reference:'identifiers = root, checkpoint and cold graph SHA-256 plus revision. bytes per old floor are sums of individual JSON UTF-8 lengths after timing, not device I/O.',
  matches:'Entry, orphan, stable count, seal. fg/cg are call-local array generations within one registration, item hashes cover ordered object IDs. Result hash covers indexes, ordered match attributes, unmatched and ambiguous sets without host content. Same identities do not prove immutable input on other paths.',
  safety:'Failed operation is abandoned. Retry via original scan path, never automatic resume after cancellation. Approved private lab only.'};
const data={scope,counts,archives,qa:ref.qa,sources,logs,cases,previous:previous.length,
  safety,adjacent,short,mid,category,ownership,stress,positive,states,interrupt,userBase,userPost};
const round=(k,v)=>typeof v==='number'&&!Number.isInteger(v)?Number(v.toFixed(6)):v;
const files=[['ROUND16.md',report16(data)],['measurements-round16.json',JSON.stringify(data,round)+'\n']];
for(const [name,content] of files){
  assert.ok(!/undefined|NaN|Infinity/.test(content));assert.ok(!existsSync(join(out,name)),name);
}
for(const [name,content] of files){
  writeFileSync(join(out,name),content,{flag:'wx'});
  console.log(name,content.length,hash(join(out,name)));
}
console.log(counts,safety,adjacent);
