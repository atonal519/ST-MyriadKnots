import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIndexedDbVectorCache } from '../src/v3/indexeddb-vector-cache.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
for (const platform of ['Windows','Android']) test(platform + ' TT 按序读页，慢页有界，晚页必须重取', async t => {
  mockWindowsTt(t).navigator.userAgentData = { platform };
  for (const mode of ['slow','switch','detached','single','invalid','persistent','unfinished','hidden','noProof','lateDetach','background','stop']) {
    await t.test(mode, async sub => {
      let now = 0, active = 0, peak = 0, front = true, same = true, stats, readAhead = 0;
      sub.mock.method(Date, 'now', () => now);
      const doc = globalThis.document;
      globalThis.document = { hidden: mode === 'hidden' };
      sub.after(() => { if (doc === undefined) delete globalThis.document; else globalThis.document = doc; });
      const values = new Map(), seen = new Map(), busy = new Set(), consumed = [], gate = Promise.withResolvers();
      const db = {
        ready: async () => {}, driver: () => 1, setItem: async (k,v) => values.set(k,v),
        async getItem(k) {
          if (!k.startsWith('tt-page-')) return values.get(k);
          const n = Number(k.slice(8)), count = (seen.get(n) ?? 0) + 1;
          seen.set(n,count);
          if (n < 3) now += 55;
          // Once page 13 was delivered, later reads are normal progress past a gap.
          if (busy.has(12) && n > 12 && !consumed.includes(65)) readAhead++;
          assert.ok(!busy.has(n));
          busy.add(n);
          peak = Math.max(peak, ++active);
          try {
            if (n === 12 && count === 1) {
              if (mode === 'unfinished') await gate.promise;
              else await sleep(['slow','switch','detached','stop'].includes(mode) ? 40 : 160);
            }
            if (n === 13 && mode === 'switch') same = false;
            if (n === 13 && mode === 'detached') front = false;
            if (n === 12 && count === 2 && mode === 'lateDetach') front = false;
            if (n === 12 && count === 2 && mode === 'background') globalThis.document.hidden = true;
            if (n === 12 && count === 2 && mode === 'persistent') await sleep(160);
            if (n === 12 && count === 2 && mode === 'invalid') return { ...values.get(k), digest:'bad' };
            return values.get(k);
          } finally { active--; busy.delete(n); }
        }
      };
      const cache = createIndexedDbVectorCache({localForage:{INDEXEDDB:1,createInstance:()=>db},
        originProvider:()=> 'https://tt.invalid', accountHandleProvider:()=> 'qa', ioTimeoutMs:110});
      const rows = Array.from({length:200},(_,i)=>['key'+i,{i}]);
      const ctx = {chatId:'QA', account:'qa',configSignature:'m'};
      const manifest = {revision:1,generationId:'G',data:{modelKey:'X',dimensions:1024,shardIds:rows.map(r=>r[0]),chunkCount:3200,narrativeGeneration:'g'}};
      await cache.write(ctx,manifest,rows);
      const result = await cache.read(ctx,manifest,{current:()=>same,foreground:()=>front,recoverTail:true,
        report:r=>{stats=r},async consume(offset, ids, batch) {
          if (offset === 55 && mode === 'stop') same = false;
          assert.equal(same || mode === 'stop',true);
          ids.forEach((id,i)=>{assert.equal(batch.get(id)?.i,offset+i);consumed.push(offset+i)});
          if(offset===180) await sleep(80);
          return !(mode==='noProof' && offset===65);
        }});
      gate.resolve();
      await sleep(65);
      assert.equal(active,0);
      assert.ok(peak <= 4);
      assert.ok(readAhead <= 11);
      assert.ok(stats.highWater <= 11);
      assert.equal(new Set(consumed).size,consumed.length);
      assert.equal(seen.get(12) ?? 1, ['single','invalid','persistent','lateDetach','background'].includes(mode)?2:1);
      if (mode === 'switch' || mode === 'stop') { assert.equal(result,null); assert.ok(consumed.length<=60); return; }
      if (mode === 'slow') assert.ok(readAhead>3);
      if (mode === 'detached' || mode === 'hidden') assert.ok(readAhead<=3);
      const restored = mode === 'single';
      assert.equal(stats.restored,restored?1:0);
      const complete = restored || mode==='slow' || mode==='detached';
      assert.equal(consumed.length,complete?200:195);
      assert.deepEqual(consumed.slice(0,restored?-5:undefined),rows.map((_,i)=>i).filter(i=>complete&&!restored||i<60||i>=65));
      if (restored) assert.deepEqual(consumed.slice(-5),[60,61,62,63,64]);
    });
  }
});
