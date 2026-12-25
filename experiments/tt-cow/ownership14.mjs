// Inject a fault in the temporary, already copied storage results only.
// All fixture and previous-root checks run against separate synthetic readers.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {A,B,context,device,graph,runtime} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {addMessage} from './series5.mjs';
const [path,out]=process.argv.slice(2);
const input=JSON.parse(readFileSync(join(path,'base-180.json'))),results=[];
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const content=g=>hash([g.root,g.checkpoint,g.floors,g.floorMemories]);
async function inject(platform,kind,budget){
  simulateSelection(platform);assert.ok(inheritChat(A,B));
  const d=device('split',new Map(input.files),'runsHot'),client=d.client;
  d.batchSize=16;
  const raw=context(B,input.chatId,structuredClone(input.chat));
  raw.chatMetadata=structuredClone(input.meta);
  let roots=0,code,changed=0,storeChecks=0;
  d.client={...client,async put(c,key,value,...rest){
    if(key==='v3-root')roots++;
    if(value.recordType==='run'&&value.phase==='retryableError')code=value.failedItems.at(-1)?.code;
    return client.put(c,key,value,...rest);
  }};
  const {foundation:f}=runtime(d,raw,4000000);
  globalThis.__bench11={enabled:true,sha:0};
  try{
    assert.equal((await f.start()).status,'ready');
    const before=content(f.getReachable());
    for(let i=1;i<=5;i++)addMessage(raw,input.n+i);
    let saved,original,again=false;
    function corrupt(){
      assert.ok(saved);original=structuredClone(saved);
      if(kind==='floors')saved.content.canonicalContent+='!';
      else saved.chatId=A;
      changed++;
    }
    const watch={limit:128,budget,opened:k=>{if(k==='store')storeChecks++;},
      afterYield({phase,step}){if(phase==='assembly'&&step===1&&!changed)corrupt();},
      assembly:{request(){},join(){},resumed(){},
        placed(k,v){
          if(k!==kind)return;
          if(!saved){
            assert.ok(!Object.hasOwn(v,'rawEnvelope'));
            saved=v.data;
            if(!budget)corrupt();
          }else if(v.data.id===saved.id){
            assert.notEqual(v.data,saved);assert.deepEqual(v.data,original);again=true;
          }
        }}};
    globalThis.__lab13=watch;
    const result=await f.reconcile('messageSent');
    assert.equal(changed,1);assert.equal(roots,0);assert.equal(result.status,'error');
    assert.equal(storeChecks,1);assert.ok(code);
    const diagnostic=code;
    assert.equal(content(f.getReachable()),before);
    const reader=d.cold();assert.equal(hash(await graph(reader,raw)),input.base);
    assert.equal(reader.io.writes+reader.io.deletes,0);
    const retry=await f.reconcile('messageSent');
    assert.equal(retry.status,'ready');assert.ok(again);
    assert.equal(storeChecks,2);assert.equal(roots,1);
    const cold=await graph(d.cold(),raw);
    assert.equal(cold.status,'ready');assert.equal(cold.floors.length,input.n+5);
    assert.equal(content(cold),content(f.getReachable()));
    return {diagnostic,rejectedWrites:0,restored:true,cold:hash(cold)};
  }finally{delete globalThis.__bench11;delete globalThis.__lab13;}
}
for(const platform of ['Windows','Android'])for(const kind of ['floors','memories']){
  const control=await inject(platform,kind,0),test=await inject(platform,kind,128);
  assert.deepEqual(test,control);results.push({platform,kind,control,test});
  console.log(platform,kind,test.diagnostic,test.restored);
}
writeFileSync(out,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
