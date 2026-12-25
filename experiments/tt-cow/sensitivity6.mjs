// Diagnostic only. Replay w- page sizes for the 144-append series, calibrate
// against A/B/C byte-for-byte first, then vary just the hash buckets.
// This simulator never supplies a key or a value to the actual TT adapter.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {sizeOf,DATA} from '../../src/tt-pages.js';
const dir=process.argv[2];
const {rows}=JSON.parse(readFileSync(join(dir,'chain.json'),'utf8'));
const log=readFileSync(join(dir,'chain.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
const actions=[];
let step=0;
for(const {op,entry,i} of log){
  if(i!==undefined)step=i;
  if(!op)continue;
  for(const {table,key,value} of [entry].flat()) {
    const type=JSON.parse(value.serialized).current.data.recordType;
    if(!step&&!['checkpoint','run'].includes(type))continue;
    actions.push({op,step,table,key,type,size:sizeOf(value)});
  }
}
const lane=(key,seed)=>parseInt((seed?createHash('sha256').update(seed+'|'+key).digest('hex'):key.slice(2)).slice(0,6),16).toString(4).padStart(12,'0');
const rowCost=sizeOf(['r-'+'0'.repeat(64),null])-4;
function model(label,seed){
  const {stats,steps}=rows[label];
  const pages=new Map(),address=new Map();
  let total=0,carry=0,carriedCP=0,loose=0;
  for(const {op,step,table,key,type,size} of actions){
    const side=type==='checkpoint'&&label==='C'&&steps[step].segments.length?stats[step?'grow':'fork'].segments.bytes:0;
    const length=type==='checkpoint'?steps[step].cp-side:size;
    if(step)total+=side;
    let page=address.get(key);
    if(op==='insert'){
      assert.equal(page,undefined);
      const digits=lane(key,seed);
      for(let n=1;n<=12;n++){
        const id='w-'+digits.slice(0,n);
        page=pages.get(id)??{bytes:sizeOf({format:'qqj-tt-page-v1',namespace:DATA,table,key:id,rows:[]}),rows:new Map(),cp:0};
        if(page.rows.size<48&&page.bytes+rowCost+length+1<=192*1024){
          pages.set(id,page);address.set(key,page);break;
        }
        page=null;
      }
      assert.ok(page);
    }
    if(!page){
      if(step){total+=length;if(type==='checkpoint')loose++;}
      continue;
    }
    const old=page.rows.get(key);
    if(step){
      const others=[...page.rows.values()].reduce((a,b)=>a+b+1,0)-(old===undefined?0:old+1);
      carry+=others;
      carriedCP+=page.cp-(type==='checkpoint'&&old!==undefined?old+1:0);
    }
    const pair=rowCost+length;
    page.bytes+=pair-(old??0)+(old===undefined&&page.rows.size?1:0);
    if(type==='checkpoint')page.cp+=pair+1-(old===undefined?0:old+1);
    page.rows.set(key,pair);
    if(step)total+=page.bytes;
  }
  return {total,carry,carriedCP,ordinary:pages.size,loose};
}
const cases=[];
for(let seed=0;seed<=256;seed++){
  const info={seed};
  for(const label of ['A','B','C']){
    const row=rows[label],sample=model(label,seed);
    if(!seed){
      const stats=Object.values(row.stats.grow);
      for(const [name,key] of [['total','bytes'],['carry','carry'],['carriedCP','carryCP']])
        assert.equal(sample[name],stats.reduce((v,r)=>v+r[key],0),label+' '+name);
      assert.equal(sample.ordinary+sample.loose+row.side+10,row.steps.at(-1).files);
    }
    info[label]=sample;
  }
  cases.push(info);
}
const increases=cases.slice(1).filter(v=>v.B.total>v.A.total);
console.log(cases[0],increases.length,increases[0]);
writeFileSync(join(dir,'sensitivity.json'),JSON.stringify({cases,increases:increases.length})+'\n');
