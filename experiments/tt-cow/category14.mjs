// Distinguish corruption already present on the read path from a changed
// operation while a validation batch has yielded.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {A,B,context,device,graph,runtime,uuid} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {addMessage} from './series5.mjs';
const [dir,out]=process.argv.slice(2);
const input=JSON.parse(readFileSync(join(dir,'base-12.json')));
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const results=[];
async function fault(platform,kind,budget){
  simulateSelection(platform);assert.ok(inheritChat(A,B));
  const d=device('split',new Map(input.files),'runsHot'),client=d.client;
  const raw=context(B,input.chatId,structuredClone(input.chat));raw.chatMetadata=structuredClone(input.meta);
  d.batchSize=16;
  let entered=0,active=false,changed=0,roots=0,code=null,inside=false;
  d.client={...client,
    async put(c,key,value,...args){
      if(active&&key==='v3-root')roots++;
      if(active&&value.recordType==='run'&&value.phase==='committing')inside=true;
      if(active&&value.recordType==='run'&&value.phase==='retryableError')code=value.failedItems.at(-1)?.code;
      return client.put(c,key,value,...args);
    },
    async get(c,key,...args){
      const original=await client.get(c,key,...args);
      if(!active||!inside||original?.data?.recordType!=='checkpoint')return original;
      const altered=structuredClone(original);changed++;
      if(kind==='mismatched id')altered.data.id=uuid(789012);
      if(kind==='mismatched witness')altered.data.sourceSnapshotFingerprint='sha256:'+'1'.repeat(64);
      if(kind==='wrong owner')altered.data.chatId=A;
      if(kind==='mismatched run')altered.data.runId=uuid(333444);
      return altered;
    }};
  const {foundation}=runtime(d,raw,4000000);
  globalThis.__bench11={enabled:true,sha:0};globalThis.__lab13={limit:4,budget,opened:k=>{if(k==='assembly')entered++;}};
  try{
    assert.equal((await foundation.start()).status,'ready');
    for(let i=1;i<=5;i++)addMessage(raw,input.n+i);
    active=true;
    const state=await foundation.reconcile('messageSent');
    assert.ok(changed>0);assert.equal(roots,0);
    assert.equal(digest(await graph(d.cold(),raw)),input.base);
    if(kind!=='wrong owner')assert.equal(entered,Number(budget>0),kind);
    return {status:state.status,code,roots};
  }finally{delete globalThis.__lab13;delete globalThis.__bench11;}
}
for(const platform of ['Android','Windows'])for(const kind of ['mismatched id','mismatched witness','wrong owner','mismatched run']){
  const base=await fault(platform,kind,0),candidate=await fault(platform,kind,4);
  results.push({platform,kind,base,candidate});console.log(platform,kind,base.status,base.code,'vs',candidate.status,candidate.code);
}
writeFileSync(out,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
for(const {kind,base,candidate} of results){
  assert.equal(base.status,'error',kind);assert.ok(base.code);
  assert.deepEqual(candidate,base,kind);
}
