import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {inspect11,sha} from './analyze11.mjs';
import {report11} from './report11.mjs';
import {bundle11} from './build11.mjs';
const [dir,out,caseFile,safetyFile,adjacentFile,confirmedQA]=process.argv.slice(2);
const read=f=>readFileSync(join(dir,f),'utf8');
function tests(f){
  const text=read(f);
  const counts=Object.fromEntries(['tests','pass','fail','skipped','cancelled'].map(k=>[k,
    Number(text.match(new RegExp('ℹ '+k+' (\\d+)\\b'))?.[1])]));
  assert.ok(counts.tests>0&&counts.tests===counts.pass&&!counts.fail&&!counts.skipped&&!counts.cancelled,f);
  return counts;
}
const data=inspect11(dir),ref=JSON.parse(readFileSync('measurements-round10.json'));
const check=await bundle11();
if(check.hash!==data.env[0].bundle){
  const original=await bundle11('trial10.mjs',{checkOriginalLabels:true});
  assert.equal(original.hash,data.env[0].bundle);
  const confirmation=read(confirmedQA).trim().split(/\r?\n/).map(JSON.parse);
  const qa=confirmation.filter(x=>x.type==='run');
  assert.equal(qa.length,32);
  assert.ok(confirmation.filter(x=>x.type==='env').every(e=>e.bundle===check.hash));
  for(const r of qa){
    const c=data.checks.find(t=>t.n===r.n&&t.add===r.add);
    assert.deepEqual([r.root,r.checkpoint,r.graph],[c.root,c.checkpoint,c.graph]);
    assert.ok(r.scans.every((s,i)=>s.hits===(r.enabled&&i?r.n+r.add:0)&&!s.fallback));
  }
  data.diagnostic={timed:original.hash,corrected:check.hash,confirmation:qa.length};
  data.logs[confirmedQA]=sha(join(dir,confirmedQA));
}
for(const e of data.env)assert.deepEqual(e.changed,check.seen);
for(const [f,h] of Object.entries(ref.sources))assert.equal(sha(f),h,f);
const fixtures=process.env.TT_FIXTURE_ROOT,manifest=join(fixtures,'SHA256SUMS.txt');
assert.equal(sha(manifest),ref.qa.sha);
for(const line of readFileSync(manifest,'utf8').trim().split(/\r?\n/)){
  const [hash,f]=line.split('  ');assert.equal(sha(join(fixtures,f)),hash);
}
data.qa=ref.qa;
data.safety=tests(safetyFile);data.adjacent=tests(adjacentFile);
assert.equal(data.safety.pass,48);assert.ok(data.adjacent.pass>=100);
data.cases=JSON.parse(read(caseFile));
assert.equal(data.cases.operations.length,32);assert.equal(data.cases.stress.length,200);
assert.ok(data.cases.scanner.length>=40);
for(const f of [caseFile,safetyFile,adjacentFile])data.logs[f]=sha(join(dir,f));
data.sources=Object.fromEntries([...readdirSync('.').filter(f=>f.endsWith('11.mjs')),'measurements-round10.json',
  '../../src/v3/foundation-domain.js','../../src/v3/foundation-runtime.js','../../src/v3/floor-binding.js',
  '../../src/v3/studio-message.js','../../src/v3/migration-prefix.js','../../src/v3/foundation-store.js',
  '../../src/v3/foundation-schema.js','../../src/tt-daily.js'].map(f=>[f,sha(f)]));
data.scope={source:'https://github.com/atonal519/ST-MyriadKnots/issues/21#issuecomment-8043736305',
  updated:'2026-12-24T19:15:57Z',node:process.version,tt:'2.5.1',st:'1.20.1',host:'simulated in-memory',
  timing:'ms wall, 4 counterbalanced pairs per main cell, positive change = faster, 1 pair per QA cell',
  chunk:'scanner maximumChunkMs (includes waits between explicit yields, excludes binding)',
  longest:'largest browser longtask starting during registration, null if none reported',
  compare:'V3 operation only. Independent cold root, checkpoint and reachable SHA-256 checked across paths and profiles.'};
const round=(_,v)=>typeof v==='number'&&!Number.isInteger(v)?+v.toFixed(5):v;
const files=[['ROUND11.md',report11(data)],['measurements-round11.json',JSON.stringify(data,round,2)+'\n']];
for(const [f,content] of files){
  assert.ok(!/undefined|NaN|Infinity/.test(content));
  writeFileSync(join(out,f),content,{flag:'wx'});
  console.log(f,content.length,sha(join(out,f)));
}
console.log(data.counts,data.safety,data.adjacent);
