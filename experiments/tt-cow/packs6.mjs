// TT lab only. Pack C's unchanged segment values in the same chat, no shared
// directory on disk. A full page is immutable. Only the last page may grow.
// All readers see a complete value per setJson in this single-writer mock.
import {sha256} from '../../src/identity.js';
import {sizeOf} from '../../src/tt-pages.js';
import {SEG} from './checkpoint5.mjs';
export const PACK='qqj-lab-cp6', LIMIT=192*1024, MAX=8;
const ok=b=>{if(!b)throw Error('Invalid or conflicting TT segment page');};
const address=(table,i)=>({namespace:PACK,table,key:'p-'+String(i).padStart(8,'0')});
const checksum=(loc,rows)=>sha256(JSON.stringify([loc.table,loc.key,rows.map(x=>[x.hash,x.check])]));
const shape=(rows,digest)=>({rows,digest});
async function validate(loc,value) {
  const rows=value?.rows;
  ok(Array.isArray(rows)&&rows.length>0&&rows.length<=MAX&&sizeOf(value)<=LIMIT);
  ok(value.digest===await checksum(loc,rows));
  for(const row of rows)ok(/^[0-9a-f]{64}$/.test(row.hash)&&await sha256(row.body)===row.check);
}
export function packedSegments(native) {
  // Only one table per open adapter window. Switching scopes invalidates the
  // derived directory. The fixture takes the same namespace lock as C.
  let state;
  // Keep only hash -> page number in the directory. Retaining all historic
  // payloads here would defeat the point of a bounded page on a phone.
  async function read(s,i) {
    if(s.hot.has(i))return s.hot.get(i);
    const loc=address(s.table,i);
    const {found,value}=await native.tryGetJson(loc);ok(found);
    await validate(loc,value);
    if(s.hot.size>=8)s.hot.delete(s.hot.keys().next().value);
    s.hot.set(i,value);
    return value;
  }
  async function open(table) {
    if(state?.table===table)return state;
    ok(!state?.pending.size);
    const keys=(await native.listKeys({namespace:PACK,table})).sort();
    const s={table,index:new Map(),hot:new Map(),count:keys.length,pending:new Map()};
    for(const [i,key] of keys.entries()) {
      const loc=address(table,i);ok(key===loc.key);
      const value=await read(s,i);
      for(const row of value.rows) {
        ok(!s.index.has(row.hash));
        s.index.set(row.hash,i);
      }
      s.last=value;
    }
    return state=s;
  }
  async function append(s,number,rows,prior) {
    const loc=address(s.table,number);
    const old=await native.tryGetJson(loc);
    ok(prior?old.found&&old.value.digest===prior.digest:!old.found);
    if(prior)await validate(loc,old.value);
    const value=shape(rows,await checksum(loc,rows));
    await validate(loc,value);
    await native.setJson({...loc,value});
    const back=await native.tryGetJson(loc);
    ok(back.found&&back.value.digest===value.digest);
    await validate(loc,back.value);
    s.last=back.value;s.count=number+1;
  }
  return {
    async tryGetJson(o) {
      ok(o.namespace===SEG&&/^s-[0-9a-f]{64}$/.test(o.key));
      const s=await open(o.table);
      const hash=o.key.slice(2),i=s.index.get(hash);
      const value=i===undefined?s.pending.get(hash):(await read(s,i)).rows.find(r=>r.hash===hash);
      ok(i===undefined||value);
      return value?{found:true,value}:{found:false};
    },
    async setJson(o) {
      const s=await open(o.table),r=o.value;
      ok(o.namespace===SEG&&o.key==='s-'+r.hash&&!s.index.has(r.hash)&&!s.pending.has(r.hash));
      s.pending.set(r.hash,r);
    },
    async flushSegments(table) {
      if(!state?.pending.size)return;
      const s=state;ok(s.table===table);
      try {
        let prior=s.last,rows=prior?.rows.slice()??[],dirty=false;
        const save=()=>append(s,prior?s.count-1:s.count,rows,prior);
        for(const r of s.pending.values()) {
          if(rows.length===MAX||sizeOf(shape([...rows,r],'0'.repeat(64)))>LIMIT) {
            if(dirty)await save();
            rows=[];prior=undefined;
          }
          rows.push(r);dirty=true;
        }
        if(dirty)await save();
      } finally {
        // Never serve a queued write after interruption. No cleanup or GC.
        state=undefined;
      }
    },
    invalidate(){state=undefined;},
  };
}
