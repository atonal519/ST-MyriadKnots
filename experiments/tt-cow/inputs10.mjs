// Prepare each reset image once. The benchmark never writes back to it.
import assert from 'node:assert/strict';
import {writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {device,seed,branch,A,B,graph} from './fixture.mjs';
import {prepareImage} from './compact.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';

const [dir,...sizes]=process.argv.slice(2),root=process.env.TT_FIXTURE_ROOT;
const sha=x=>createHash('sha256').update(x).digest('hex');
const load=f=>{
  const bytes=readFileSync(join(root,f));
  assert.ok(readFileSync(join(root,'SHA256SUMS.txt'),'utf8').includes(sha(bytes)+'  '+f));
  return bytes.toString('utf8');
};
assert.deepEqual(JSON.parse(load('EXPECTED.json')).chat_counts,[24,360]);
for(const n of (sizes.length?sizes.map(Number):[12,180,500,1000,2000,4000])){
  assert.ok([12,180,500,1000,2000,4000].includes(n));
  let messages=null;
  if(n<500){
    const [header,...chat]=load('chat/TT-QA-'+String(2*n).padStart(3,'0')+'楼.jsonl').trim().split(/\r?\n/).map(JSON.parse);
    assert.ok(header.character_name.startsWith('TT-QA-')&&chat.length===2*n);
    messages=chat;
  }
  simulateSelection('Windows');
  const t=performance.now(),old=device(false),a=await seed(old,n,{messages});
  console.log('seed',n,Math.round(performance.now()-t));
  const source=(await prepareImage(old.files,a,'split')).files;
  const dev=device('split',source,'runsHot'),b=await branch(dev,a,B);
  assert.ok(inheritChat(A,B));
  const reader=dev.cold(),g=await graph(reader,b);
  assert.equal(g.status,'ready');assert.equal(g.floors.length,n);
  assert.equal(g.floorMemories.length,n);assert.equal(reader.io.writes+reader.io.deletes,0);
  const body=JSON.stringify({n,files:[...dev.files],base:sha(JSON.stringify(g)),chat:b.chat,chatId:b.chatId,meta:b.chatMetadata});
  writeFileSync(join(dir,'base-'+n+'.json'),body,{flag:'wx'});
  console.log('ready',n,sha(body),dev.files.size,Math.round(performance.now()-t));
}
