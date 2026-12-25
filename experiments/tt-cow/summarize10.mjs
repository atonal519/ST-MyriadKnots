// Run from experiments/tt-cow with a new output directory. No in-place updates.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {inspect} from './analyze10.mjs';
import {report} from './report10.mjs';
import {chart} from './view10.mjs';

const [dir,out,...logs]=process.argv.slice(2);
const read=f=>readFileSync(f,'utf8');
const sha=f=>createHash('sha256').update(readFileSync(f)).digest('hex');
const data=inspect(dir,logs);
const prior=JSON.parse(read('measurements-round9.json'));
for(const [f,h] of Object.entries(prior.sources))assert.equal(sha(f),h,f);
for(const [f,h] of Object.entries(data.env[0].sources))assert.equal(sha('../../src/'+f),h,f);
const qa=process.env.TT_FIXTURE_ROOT;
const items=read(join(qa,'SHA256SUMS.txt')).trim().split(/\r?\n/);
assert.equal(items.length,11);
for(const item of items){
  const [digest,f]=item.split('  ');
  assert.equal(sha(join(qa,f)),digest,f);
}
const safety=read(join(dir,'safety.log'));
assert.match(safety,/ℹ pass 48\b/);assert.match(safety,/ℹ fail 0\b/);
assert.match(safety,/ℹ skipped 0\b/);
data.safety={pass:48,failed:0,skipped:0,sha:sha(join(dir,'safety.log'))};
data.qa={files:items.length,sha:sha(join(qa,'SHA256SUMS.txt'))};
data.sources={...prior.sources};
const extra=['measurements-round9.json','../../src/v3/foundation-domain.js','../../src/v3/cse-schema.js',
  '../../src/v3/memory-schema.js','../../src/v3/foundation-schema.js','../../src/identity.js',...readdirSync('.').filter(f=>f.endsWith('10.mjs'))];
for(const f of extra)data.sources[f]=sha(f);
data.conditions={node:process.version,engine:data.env[0].engine,tt:'2.5.1',host:'Synthetic extension.store, in-memory, single foreground registration',physicalDevices:false,
  scope:'reconcile(messageSent) to ready after start, excluding cold read and copy-byte accounting',clock:'ms wall',
  statistic:'4 paired samples. Percentages and sums first computed per sample, then median.',
  cloneSize:'JSON UTF-8 bytes, not allocator size',readMs:'tryGetJson synchronous mock, not disk or native IPC',
  windows:'floors, memories and indexes overlap; content includes floor validation and digest promises'};
const round=(_,v)=>typeof v==='number'&&!Number.isInteger(v)?Number(v.toFixed(5)):v;
const results=[
  ['measurements-round10.json',JSON.stringify(data,round,2)+'\n'],
  ['ROUND10.md',report(data)],
  ['ROUND10.html',chart(data)]
];
for(const [f,body] of results){
  assert.ok(!/NaN|undefined|Infinity/.test(body),f);
  writeFileSync(join(out,f),body,{flag:'wx'});
  console.log(f,body.length,sha(join(out,f)));
}
console.log(data.counts,data.safety);
