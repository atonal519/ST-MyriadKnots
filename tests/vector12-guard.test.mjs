import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIndexedDbVectorCache} from '../src/v3/indexeddb-vector-cache.js';
const sleep=n=>new Promise(r=>setTimeout(r,n));
test('双页恢复要求同一代、已有后续页、原任务结束和剩余预算',async t=>{
  const saved=globalThis.__TAURITAVERN__;
  t.after(()=>{if(saved===undefined)delete globalThis.__TAURITAVERN__;else globalThis.__TAURITAVERN__=saved;});
  globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
  for(const mode of ['dual','gap','unresolved','persistent','blocked','emptyNext','invalid','switch','abort','reject','omit','early','budget','noConsumer','noTail','hidden']){
    await t.test(mode,async sub=>{
      let now=0;sub.mock.method(Date,'now',()=>now);
      const storage=new Map(),seen=new Map(), active=new Set(), actual=new Map();
      const faults=mode==='early'?[3,4]:mode==='noTail'?[38,39]:mode==='gap'?[10,25]:mode==='blocked'?[10,11,12,13]:[10,11];
      let account='qa',current=true,stats,peak=0,release;
      const gate=new Promise(r=>release=r);
      const doc=globalThis.document;
      globalThis.document={hidden:mode==='hidden'};
      sub.after(()=>{if(doc===undefined)delete globalThis.document;else globalThis.document=doc});
      const db={ready:async()=>{},driver:()=>1,setItem:async(k,v)=>{storage.set(k,v);return v;},
        getItem:async k=>{
          if(!k.startsWith('tt-page-'))return storage.get(k);
          const n=Number(k.slice(8)),count=(seen.get(n)??0)+1;
          if(n<3)now+=48;
          assert.ok(!active.has(n),'no repeat while in flight');active.add(n);peak=Math.max(peak,active.size);seen.set(n,count);
          try{
            if(faults.includes(n)){
              if(count===1){
                if(mode==='unresolved'){await gate;return storage.get(k);}
                if(mode==='reject'&&n===11)throw Error('failed read');
                await sleep(100);
                return storage.get(k);
              }
              if(mode==='persistent')await sleep(100);
              if(mode==='invalid')return {...storage.get(k),digest:'not-valid'};
              if(mode==='omit')return null;
              if(mode==='switch')account='other';
              if(mode==='abort')current=false;
              if(mode==='budget')now+=5000;
            }
            if(n===12&&mode==='emptyNext')return null;
            return storage.get(k);
          }finally{active.delete(n)}
        }};
      const cache=createIndexedDbVectorCache({localForage:{INDEXEDDB:1,createInstance:()=>db},originProvider:()=> 'https://tt.invalid',accountHandleProvider:()=>account,ioTimeoutMs:70});
      const entries=Array.from({length:200},(_,i)=>['key'+i,{i}]);
      const ctx={chatId:'QA',account:'qa',configSignature:'model'};
      const manifest={revision:1,generationId:'G',data:{modelKey:'X',dimensions:1024,shardIds:entries.map(a=>a[0]),chunkCount:3200,narrativeGeneration:'g'}};
      await cache.write(ctx,manifest,entries);
      const result=await cache.read(ctx,manifest,{current:()=>current,recoverTail:mode!=='noConsumer',report:r=>{if(!r.legacy)stats=r},
        async consume(offset,ids,map){
          assert.equal(account,'qa');assert.ok(current);
          ids.forEach((id,i)=>{if(!map.has(id))return;assert.equal(map.get(id).i,offset+i);assert.ok(!actual.has(id));actual.set(id,map.get(id));});
          if(offset===190)await sleep(60);
        }});
      if(mode==='unresolved'){assert.equal(active.size,2);assert.equal(stats.probes,0)}release();await sleep(45);
      assert.equal(active.size,0);assert.ok(peak<=4);assert.ok(Math.max(...seen.values())<=2);
      if(['dual','gap'].includes(mode)){
        assert.equal(stats.timeouts,2);assert.equal(stats.restored,2);assert.equal(stats.probes,2);
        assert.deepEqual(actual,new Map(entries));assert.equal(stats.pagesRead,40);
      }else{
        assert.equal(stats.restored,0);assert.ok(stats.probes<=1);
        if(['abort','switch'].includes(mode))assert.equal(result,null);
        if(['unresolved','hidden','noConsumer','noTail','early','reject','blocked','emptyNext'].includes(mode))assert.equal(stats.probes,0);
        if(['blocked','early','noTail','reject','emptyNext','noConsumer'].includes(mode))assert.equal(stats.stop,'faults');
        if(mode==='blocked')assert.ok(seen.size<=14);
        for(const n of faults)assert.equal(actual.has('key'+(n*5)),false);
      }
    });
  }
});
