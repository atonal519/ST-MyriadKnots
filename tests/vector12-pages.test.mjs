import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIndexedDbVectorCache} from '../src/v3/indexeddb-vector-cache.js';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
test('TT 大档读页并行只在当前查询内生效，页和分片按原序交付',async t=>{
  const orig=globalThis.__TAURITAVERN__;
  t.after(()=>{if(orig===undefined)delete globalThis.__TAURITAVERN__;else globalThis.__TAURITAVERN__=orig;});
  globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
  for(const mode of ['complete','stale','account','timeout','reject','bad','empty','double','otherIndex','serial','interleaved','busy'])await t.test(mode,async sub=>{
    let clock=0;sub.mock.method(Date,'now',()=>clock);
    const mixed=['interleaved','busy'].includes(mode);
    const storage=new Map(),ordered=[],consumed=[];
    let active=0,peak=0,current=true,account='QA',reads=0;
    const db={ready:async()=>{},driver:()=>1,setItem:async(k,v)=>{storage.set(k,v);return v;},
      getItem:async k=>{
        if(!k.startsWith('tt-page-'))return storage.get(k);
        const n=Number(k.slice(8));reads++;
        peak=Math.max(peak,++active);
        try{
          if(mixed&&n<6)clock+=[8,33,33][n%3];else if(n<3&&mode!=='serial')clock+=50;
          if(n===5&&mode==='timeout')await pause(600);
          if(n===5&&mode==='reject')await pause(1);
          if(n===5&&mode==='reject'||mode==='double'&&(n===5||n===6))throw Error('mock');
          await pause(n%4===0?6:1);
          if(n===5&&mode==='bad')return {...storage.get(k),digest:'bad'};
          if(n===5&&mode==='empty')return null;
          ordered.push(n);
          return storage.get(k);
        }finally{active--;}
      }};
    const cache=createIndexedDbVectorCache({localForage:{INDEXEDDB:1,createInstance:()=>db},originProvider:()=> 'https://tt.invalid',accountHandleProvider:()=>account,ioTimeoutMs:400});
    const rows=Array.from({length:1000},(_,i)=>['id'+i,{i}]);
    const ctx={chatId:'A',account:'QA',configSignature:'model'};
    const manifest={revision:1,generationId:'G',data:{modelKey:'X',dimensions:1024,shardIds:rows.map(r=>r[0]),chunkCount:16000,narrativeGeneration:'g'}};
    await cache.write(ctx,manifest,rows);
    assert.equal(storage.get('tt-directory').pages,200);
    let report;
    const consume=async(offset,ids,data)=>{
      consumed.push(...data.values());if(mode==='busy')clock+=12;
      if(offset>=20&&mode==='stale')current=false;
      if(offset>=20&&mode==='account')account='other';
    };
    if(mode==='otherIndex')manifest.data.modelKey='other';
    const value=await cache.read(ctx,manifest,{current:()=>current,report:r=>{report=r},consume:mode==='serial'?undefined:consume});
    while(active)await pause(10);
    assert.equal(active,0);assert.ok(peak<=4);
    if(mode==='otherIndex'){assert.equal(reads,0);assert.equal(value,null);return;}
    if(mode==='serial'){assert.equal(peak,1);assert.deepEqual(value,new Map(rows));return;}
    if(mode==='double'){assert.equal(report.stop,'faults');assert.ok(reads<=10);assert.equal(consumed.length,25);return;}
    assert.equal(peak,mode==='busy'?2:4);if(!mixed)assert.notEqual(ordered[4],4);
    if(['account','stale'].includes(mode)){assert.equal(value,null);assert.equal(consumed.length,25);assert.equal(reads,8);return;}
    assert.equal(report.stop,'complete');assert.equal(reads,200);
    assert.equal(report.timeouts,Number(mode==='timeout'));assert.equal(report.errors,Number(mode==='reject'));
    assert.deepEqual(consumed,rows.filter((_,i)=>mixed||mode==='complete'||i<25||i>=30).map(r=>r[1]));
  });
});
