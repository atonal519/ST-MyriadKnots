import {test} from 'node:test';
import assert from 'node:assert/strict';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { createIndexedDbVectorCache } from '../src/v3/indexeddb-vector-cache.js';

for(const platform of ['Windows','Android'])test(platform+' TT 快读后突发连续慢页，已排的正常页必须完整核验',async t=>{
  mockWindowsTt(t).navigator.userAgentData={platform};
  for(const mode of ['good','rejected','detached','changed','blocked']) await t.test(mode,async sub=>{
    const old=globalThis.document;
    globalThis.document={hidden:false};
    sub.after(()=>{if(old===undefined)delete globalThis.document;else globalThis.document=old});
    let clock=0;
    sub.mock.method(Date,'now',()=>clock);
    const data=new Map(),issued=new Map(),active=new Set(),accepted=new Set();
    let front=true,owner='qa',stats,peak=0;
    const sleep=ms=>new Promise(r=>setTimeout(r,ms));
    const db={ready:async()=>{}, driver:()=>1,setItem:async(k,v)=>data.set(k,v),
      async getItem(k){
        if(!k.startsWith('tt-page-'))return data.get(k);
        const page=Number(k.slice(8)),attempt=(issued.get(page)??0)+1;
        issued.set(page,attempt);
        assert.ok(!active.has(page));active.add(page);peak=Math.max(peak,active.size);
        try{
          if(attempt===1 && (page===19 || page===20 || (page===21&&mode==='blocked')))await sleep(140);
          return data.get(k);
        }finally{active.delete(page);}
      }};
    const cache=createIndexedDbVectorCache({localForage:{INDEXEDDB:1,createInstance:()=>db},
      accountHandleProvider:()=>owner,originProvider:()=> 'https://tt.invalid',ioTimeoutMs:90});
    const rows=Array.from({length:200},(_,i)=>['f'+i,{i}]);
    const context={account:owner,configSignature:'test',chatId:'a'};
    const manifest={revision:1,generationId:'G',data:{modelKey:'X',dimensions:1024,shardIds:rows.map(r=>r[0]),chunkCount:3200,narrativeGeneration:'g'}};
    await cache.write(context,manifest,rows);
    const value=await cache.read(context,manifest,{recoverTail:true,foreground:()=>front,report:s=>{if(!s.legacy)stats=s;},
      async consume(offset,ids,batch){
        if(offset<30)clock+=12;
        if(offset===105 && mode==='rejected')return false;
        if(offset===155){
          await sleep(120);
          if(mode==='detached')front=false;
          if(mode==='changed')owner='new';
        }
        for(const [i,id] of ids.entries()){
          assert.ok(!accepted.has(id));assert.equal(batch.get(id).i,offset+i);accepted.add(id);
        }
        return true;
      }});
    await sleep(70);
    assert.ok(peak<=4);assert.equal(active.size,0);
    assert.equal(stats.restored,mode==='good'?2:0);
    if(mode==='good'){
      assert.equal(stats.pagesRead,40);assert.equal(accepted.size,200);
      assert.deepEqual([...issued].filter(([,n])=>n>1),[[19,2],[20,2]]);
    }else{
      assert.equal(stats.probes,0);
      if(mode==='changed')assert.equal(value,null);
      if(mode==='blocked'||mode==='rejected')assert.equal(stats.stop,'faults');
    }
  });
});
