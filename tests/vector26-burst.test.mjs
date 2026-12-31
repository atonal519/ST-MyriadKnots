import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { createIndexedDbVectorCache } from '../src/v3/indexeddb-vector-cache.js';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
for(const platform of ['Windows','Android']) for(const mode of ['clean','three','four','detach','damaged','switch','persistent','unresolved']){
  test('perf26 '+platform+' TT 1028 shards '+mode, async t=>{
    mockWindowsTt(t).navigator.userAgentData={platform};
    const prior=globalThis.document;
    globalThis.document={hidden:false};
    t.after(()=>{if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
    const storage=new Map(), attempts=new Map(), pending=new Set(), restored=new Map();
    let report, peak=0, foreground=true, owner='test', duplicate=false;
    const gate=Promise.withResolvers();
    t.after(gate.resolve);
    const db={driver:()=>1,ready:async()=>{},setItem:async(k,v)=>storage.set(k,v),
      async getItem(k){
        if(!k.startsWith('tt-page-'))return storage.get(k);
        const n=Number(k.slice(8)), attempt=(attempts.get(n)??0)+1;
        attempts.set(n,attempt);
        if(pending.has(n))duplicate=true;
        pending.add(n);peak=Math.max(peak,pending.size);
        try {
          if(mode!=='clean' && n>=38 && n<(mode==='three'?41:42)){
            if(attempt===1){
              if(mode==='unresolved')await gate.promise;else await sleep(172);
              if(mode==='detach')foreground=false;
              if(mode==='switch')owner='other';
              // Late results may be corrupt. Only a fresh read is usable.
              return {...storage.get(k),digest:'stale'};
            }
            if(mode==='damaged')return {...storage.get(k),digest:'stale'};
            if(mode==='persistent')await sleep(185);
          }
          return storage.get(k);
        } finally {pending.delete(n);}
      }};
    const cache=createIndexedDbVectorCache({localForage:{INDEXEDDB:1,createInstance:()=>db},
      accountHandleProvider:()=>owner,originProvider:()=> 'https://tt.invalid',ioTimeoutMs:160});
    const entries=Array.from({length:1028},(_,i)=>['id'+i,{i}]);
    const context={account:owner,configSignature:'test',chatId:'qa'};
    const manifest={revision:271,generationId:'G',data:{modelKey:'M',dimensions:1024,shardIds:entries.map(r=>r[0]),chunkCount:16442,narrativeGeneration:'g'}};
    await cache.write(context,manifest,entries);
    const result=await cache.read(context,manifest,{recoverTail:true,foreground:()=>foreground,
      report:s=>{if(!s.legacy) report=s;},
      async consume(offset,ids,rows){
        for(const [i,id] of ids.entries()){
          if(!rows.has(id))continue;
          if(restored.has(id))duplicate=true;
          restored.set(id,rows.get(id).i);
          if(rows.get(id).i!==offset+i)duplicate=true;
        }
        return ids.length===rows.size;
      }});
    gate.resolve();await sleep(40);
    assert.ok(peak<=4);assert.equal(duplicate,false);assert.equal(pending.size,0);
    assert.ok(Math.max(...attempts.values())<=2);
    if(mode==='switch'){assert.equal(result,null);return;}
    if(['clean','three','four'].includes(mode)){
      assert.equal(restored.size,entries.length,JSON.stringify(report));
      for (const [id,{i}] of entries) assert.equal(restored.get(id),i);
      assert.equal(report.restored,mode==='clean'?0:mode==='three'?3:4);
      assert.equal(report.pagesRead,206);
    }else{
      assert.equal(restored.has('id190'),false);
      assert.ok(report.probes<=1);
      if(['detach','unresolved'].includes(mode))assert.equal(report.probes,0);
    }
  });
}
