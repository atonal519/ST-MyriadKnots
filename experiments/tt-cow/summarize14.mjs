import assert from 'node:assert/strict';
import {readFileSync,readdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {sha} from './build11.mjs';
import {bundle14,targets} from './build14.mjs';
import {meterSource14} from './trace14.mjs';
import {inspect14} from './analyze14.mjs';
import {report14} from './report14.mjs';
const [dir,out]=process.argv.slice(2),logs={};
const digest=path=>sha(readFileSync(path));
function read(name){
  const b=readFileSync(join(dir,name));logs[name]=sha(b);
  return b.toString('utf8');
}
const load=name=>JSON.parse(read(name+'.json'));
function tests(name,expected){
  const text=read(name+'.log');
  const fields=Object.fromEntries(['tests','pass','fail','cancelled','skipped','todo'].map(k=>
    [k,Number(text.match(new RegExp('ℹ '+k+' (\\d+)\\b'))?.[1])]));
  assert.deepEqual(fields,{tests:expected,pass:expected,fail:0,cancelled:0,skipped:0,todo:0});
  return fields;
}
const ref=JSON.parse(readFileSync('measurements-round13.json'));
for(const n of [10,11,12,13]){
  const prev=JSON.parse(readFileSync('measurements-round'+n+'.json'));
  for(const [file,h] of Object.entries(prev.sources))assert.equal(digest(file),h,file);
}
const fixtures=process.env.TT_FIXTURE_ROOT,manifest=join(fixtures,'SHA256SUMS.txt');
assert.equal(digest(manifest),ref.qa.sha);
const records=readFileSync(manifest,'utf8').trim().split(/\r?\n/);
assert.equal(records.length,11);
for(const line of records){
  const [h,path]=line.split('  ');assert.equal(digest(join(fixtures,path)),h);
}
const build=await bundle14(),archives={};
for(const mode of ['full','qa','trace']){
  const a=inspect14(dir,mode);
  assert.equal(a.bundle,build.hash);assert.deepEqual(a.changed,build.seen);
  assert.equal(a.meter,sha(meterSource14(mode)));
  assert.equal(a.engine,archives.full?.engine??a.engine);
  logs[mode+'.jsonl']=a.hash;archives[mode]=a;
}
for(const c of archives.trace.checks)assert.deepEqual(c,archives.full.checks.find(x=>x.n===c.n&&x.add===c.add));
const counts={};
for(const key of ['main','warm','count'])counts[key]=Object.values(archives).reduce((s,v)=>s+v[key],0);
assert.deepEqual(counts,{main:344,warm:8,count:352});
const byteAudit=load('bytes');
assert.equal(byteAudit.samples.length,32);
assert.equal(byteAudit.checks.length,8);
for(const c of byteAudit.checks){
  const rows=byteAudit.samples.filter(r=>r.n+'/'+r.add===c.key);
  assert.deepEqual(rows.map(v=>[v.platform,v.budget]),[['Android',0],['Android',128],['Windows',0],['Windows',128]]);
  for(const r of rows){
    assert.equal(r.headers.length,1);
    const h=r.headers[0];
    assert.equal(h.normalized,rows[0].headers[0].normalized);
    assert.equal(h.base64+r.writes.reduce((s,[v,b])=>s+v-b,0),r.bytes);
    assert.equal(r.bytes-h.base64,c.nonHeaderBytes);
    assert.equal(h.base64,4*Math.ceil(h.compressed/3));
  }
}
assert.ok(byteAudit.checks.some(c=>c.spread>0));
const safety=tests('safety',48),adjacent=tests('adjacent',459);
const short=load('short'),mid=load('mid'),category=load('category'),ownership=load('ownership'),stress=load('stress');
const previous=load('previous'),prefix=load('prefix');
assert.equal(short.interrupted.length,96);assert.equal(mid.interrupted.length,24);
for(const t of [short,mid]){
  for(const v of t.interrupted){
    assert.ok(v.recovered&&v.oldGraph&&v.rootWrites===0);
    assert.deepEqual(v.retry.slice(-4),['prepare','pre','assembly','store']);
  }
  assert.equal(t.success.length,8);
  for(const v of t.success){
    assert.equal(v.roots,v.name==='rebase'?2:1);
    assert.equal(v.rejected,Number(['rebase','winner'].includes(v.name)));
    if(v.rejected)assert.ok(v.reread>0);
  }
}
assert.equal(short.validation.length,16);assert.equal(category.length,8);
for(const e of category){
  assert.deepEqual(e.base,e.candidate);assert.equal(e.base.status,'error');
  assert.ok(e.base.code&&e.base.roots===0);
}
assert.equal(ownership.length,4);
for(const x of ownership){
  assert.deepEqual(x.control,x.test);assert.ok(x.test.diagnostic&&x.test.restored&&x.test.rejectedWrites===0);
}
assert.equal(stress.length,51);assert.equal(previous.length,20);
assert.ok(prefix.scanner.some(x=>x.name==='ST-no-TT'));
const cases=Object.fromEntries(['scanner','operations','stress'].map(k=>[k,prefix[k].length]));
assert.deepEqual(cases,ref.cases);
const sources=Object.fromEntries([...new Set([...readdirSync('.').filter(f=>f.endsWith('14.mjs')).sort(),
  'measurements-round13.json','build11.mjs','build12.mjs','build13.mjs','analyze13.mjs','meter13.mjs',
  'cases11.mjs','cases12.mjs','fixture.mjs','series5.mjs',...targets])].map(f=>[f,digest(f)]));
const scope={
  source:'https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8049353380',updated:'2026-12-24T23:20:59Z',
  node:process.version,tt:'2.5.1',st:'1.20.1',engine:archives.full.engine,
  host:'Offline synthetic TT in an in-memory store on Windows Edge. Desktop and Android profiles. No real host, disk, sync or chat.',
  units:'Times in ms. Paired change within history, append, platform and cycle. Null longtask means no browser report. Warm-up excluded.',
  keys:'history/append/platform/assembly trigger. H+16. Validation limit 128, except QA 8. Assembly trigger 0 = original, with identical counters.',
  batchColumns:['floors','memories','floorDataBytes','memoryDataBytes','extraJoins','startMs','triggerMsFromStart','lastJoinMsFromStart','gapMs','queue'],
  bytes:'Sum of UTF-8 JSON bytes of confirmed .data copies. No array punctuation, heap, bridge or storage traffic. Counted after reconcile.',
  timing:'Gap from final joined worker to resume may contain work from other groups. Trace uses CDP renderer thread tts over the full assembly, including overlapping index work.',
  guards:'Per-invocation gate on bounded TT operations. Per-group order, distinct copies, three validations, input checks and expected root CAS.',
  previous:ref.scope.previous
};
const data={scope,counts,archives,byteAudit,qa:{files:records.length,sha:ref.qa.sha},logs,sources,
  safety,adjacent,cases,previous:previous.length,short,mid,category,ownership,stress};
const round=(k,v)=>typeof v==='number'&&!Number.isInteger(v)?Number(v.toFixed(5)):v;
const files=[['ROUND14.md',report14(data)],['measurements-round14.json',JSON.stringify(data,round)+'\n']];
for(const [name,content] of files){
  assert.ok(!/undefined|NaN|Infinity/.test(content));assert.ok(!existsSync(join(out,name)),name);
}
for(const [name,content] of files){
  writeFileSync(join(out,name),content,{flag:'wx'});
  console.log(name,content.length,digest(join(out,name)));
}
console.log(counts,safety,adjacent);
