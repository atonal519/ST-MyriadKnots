import {readFileSync,readdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {inspect13} from './analyze13.mjs';
import {report13} from './report13.mjs';
import {bundle13,targets} from './build13.mjs';
import {meterSource13} from './trace13.mjs';
import {sha} from './build11.mjs';
const [dir,out,safetyFile='safety1.log',adjacentFile='adjacent1.log']=process.argv.slice(2);
const read=f=>readFileSync(join(dir,f),'utf8');
const digest=f=>sha(readFileSync(f));
const logs={};
function tests(f){
  const text=read(f);
  const counts=Object.fromEntries(['tests','pass','fail','skipped','cancelled'].map(k=>[k,
    Number(text.match(new RegExp('ℹ '+k+' (\\d+)\\b'))?.[1])]));
  assert.ok(counts.tests>0&&counts.tests===counts.pass&&counts.fail===0&&counts.skipped===0&&counts.cancelled===0,f);
  return counts;
}
const ref=JSON.parse(readFileSync('measurements-round12.json'));
for(const version of [10,11,12]){
  const prev=JSON.parse(readFileSync('measurements-round'+version+'.json'));
  for(const [f,h] of Object.entries(prev.sources))assert.equal(digest(f),h,f);
}
const code=await bundle13(),archives={};
for(const mode of ['full','confirm','qa','trace','proof']){
  const file=['trace','proof'].includes(mode)?mode+'-aligned':mode;
  const v=inspect13(dir,file);
  assert.equal(v.mode,mode);assert.equal(v.bundle,code.hash);assert.deepEqual(v.changed,code.seen);assert.equal(v.meter,sha(meterSource13(mode)));
  logs[file+'.jsonl']=v.hash;
  archives[mode]=v;
}
const pick=archives.confirm.pick;
assert.equal(pick,archives.proof.pick);assert.equal(pick,archives.qa.pick);
const fixtures=process.env.TT_FIXTURE_ROOT,manifest=join(fixtures,'SHA256SUMS.txt');
assert.equal(digest(manifest),ref.qa.sha);
const records=readFileSync(manifest,'utf8').trim().split(/\r?\n/);
assert.equal(records.length,11);
for(const line of records){
  const [hash,f]=line.split('  ');assert.equal(digest(join(fixtures,f)),hash);
}
const safety=tests(safetyFile),adjacent=tests(adjacentFile);
assert.equal(safety.pass,48);assert.equal(adjacent.pass,459);
const changes=JSON.parse(read('prefix.json')),previous=JSON.parse(read('previous.json')),direct=JSON.parse(read('direct.json'));
const errors=JSON.parse(read('category.json'));
assert.equal(errors.length,8);
for(const x of errors){
  assert.deepEqual(x.candidate,x.base);assert.equal(x.candidate.status,'error');assert.equal(x.candidate.roots,0);
  assert.ok(x.base.code);
}
const cases={};
for(const k of ['scanner','operations','stress']){
  cases[k]=changes[k].length;assert.equal(cases[k],ref.cases[k]);
}
assert.ok(changes.scanner.some(s=>s.name==='ST-no-TT'));
assert.equal(previous.length,20);
assert.equal(direct.interrupted.length,72);
assert.equal(direct.success.length,8);
assert.equal(direct.validation.length,16);
for(const r of direct.interrupted)assert.ok(r.recovered&&r.retryGraphs>=3&&r.oldGraph&&r.rootWrites===0);
for(const f of ['prefix.json','previous.json','direct.json','category.json',safetyFile,adjacentFile])logs[f]=digest(join(dir,f));
const sources=Object.fromEntries([...new Set([...readdirSync('.').filter(f=>f.endsWith('13.mjs')),
  'measurements-round12.json','build11.mjs','build12.mjs','timeline12.mjs','cases11.mjs','cases12.mjs',...targets])].map(f=>[f,digest(f)]));
const counts={};
for(const key of ['main','warm','count'])counts[key]=Object.values(archives).reduce((s,v)=>s+v[key],0);
const scope={source:'https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8046670024',
  updated:'2026-12-24T21:20:07Z',node:process.version,tt:'2.5.1',st:'1.20.1',engine:archives.full.engine,
  host:'Offline TT synthetic in-memory backend. Edge Windows; touch/narrow and desktop profiles. No real host, disk or sync.',
  units:'ms. Delta = median of 100*(sliced/control-1) within n/add/write size/platform/cycle. Null task length means no longtask observed.',
  events:'Longest browser longtask starting during reconcile. A task overlapping a graph may also include prior or later work.',
  cells:'history / append / write size / simulated platform / validation slice. 0 = unmodified validation schedule with identical probes.',
  cpu:'Separate rendering thread timing in trace and proof, CDP tts. Active graph CPU = end-start thread time minus CPU in posted-task waits. Includes guards and trace overhead.',
  batchColumns:['kind','firstIndex','records','jsonUTF8Bytes','startMs','wallMs','waitMs','queue','threadCpuMs','waitCpuMs'],
  sampling:'Trace and proof retain every batch in samples. Non-trace full, confirm and qa keep phase totals and summary tables. Full-resolution source logs remain local.',
  guards:'Limit enabled on bounded complete TT registration witnesses only. No additional validation-result or body reuse. Invalidate after epoch, operation, local root or input change. Independent storage graph and expected-revision CAS.',
  previous:ref.scope.checks};
const data={scope,pick,counts,archives,qa:ref.qa,logs,sources,safety,adjacent,cases,previous,direct,errors};
const round=(_,v)=>typeof v==='number'&&!Number.isInteger(v)?+v.toFixed(4):v;
const files=[['ROUND13.md',report13(data)],['measurements-round13.json',JSON.stringify(data,round)+'\n']];
for(const [name,content] of files){
  assert.ok(!/undefined|NaN|Infinity/.test(content));
  assert.ok(!existsSync(join(out,name)),name);
}
for(const [f,content] of files){
  writeFileSync(join(out,f),content,{flag:'wx'});
  console.log(f,content.length,digest(join(out,f)));
}
console.log(counts,safety,adjacent);
