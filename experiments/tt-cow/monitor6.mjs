import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sizeOf} from '../../src/tt-pages.js';
import {snapshot,request} from './sync.mjs';
import {pageKeys} from './codec.mjs';
import {SEG} from './checkpoint5.mjs';
import {PACK} from './packs6.mjs';
import {fileKey} from './fixture.mjs';

export const LIMIT=32*1024*1024,FILL=143734;
const bytes=Buffer.byteLength;
const prefix='_tauritavern/extension-store/';
const pathOf=key=>{const [ns,t,k]=key.split('/');return prefix+ns+'/kv/'+t+'/'+k+'.json';};
const row=(path,size_bytes)=>({path,size_bytes,modified_ms:1797984000000});
const filler=i=>row(prefix+'other/kv/r-'+'a'.repeat(64)+'/r-'+i.toString(16).padStart(64,'0')+'.json',256);
export const COST=sizeOf(filler(0))+1;
const sum=(a,f)=>a.reduce((v,x)=>v+f(x),0);
const cost=e=>sizeOf(e)+1;
const manifest=(files,chats)=>request(snapshot(files,chats)).target_manifest.entries;
// The old source table and a generation selector coexist with the staged source
// and branch. Mapping uses equal-length paths and R4's two 64-byte digests.
export function meter(first,child) {
  const {source,a,old}=first;
  const start=manifest(new Map(source),[a,child]);
  const table='r-'+'c'.repeat(64);
  const previous=old.map(([key,n])=>row(pathOf(key),n));
  const spare=old.map(([key,n])=>row(pathOf([key.split('/')[0],table,key.split('/')[2]].join('/')),n));
  const selector=row(prefix+'qqj-bainiao-v1/kv/switch/r-'+'d'.repeat(64)+'.json',
    sizeOf({id:a.chatMetadata.qianqianjie.chatId,baseline:'a'.repeat(64),digest:'b'.repeat(64)}));
  const oldPlan=sizeOf(request(snapshot(new Map(),[a])))+sum(previous,cost)+FILL*COST;
  spare.push(selector);
  const extra=sum(spare,cost);
  const base=sizeOf(request(snapshot(new Map(),[a,child])))+FILL*COST;
  const entries=new Map(start.map(x=>[x.path,x]));
  const chatPath=start.find(x=>x.path.endsWith('/'+child.chatId+'.jsonl')).path;
  let current=base+sum(start.slice(4),cost),peak=current,peakRows=[...entries.values()],when='start',stage='start',localMax=current;
  assert.equal(current,sizeOf(request(snapshot(new Map(source),[a,child])))+FILL*COST);
  function update(path,n) {
    const old=entries.get(path),value=row(path,n);
    current+=cost(value)-(old?cost(old):0);entries.set(path,value);
    if(current>peak){peak=current;peakRows=[...entries.values()];when=stage;}
    localMax=Math.max(current,localMax);
  }
  function verify(keepOld) {
    const head=keepOld?peakRows.concat(spare):peakRows;
    assert.equal(new Set(head.map(x=>x.path)).size,head.length);
    const rows=head.concat(Array.from({length:FILL},(_,i)=>filler(i)));
    const pull=request(new Map(),'pull'),push=request(new Map(),'push');
    pull.target_manifest.entries=rows;push.source_manifest.entries=rows;
    const a=bytes(JSON.stringify(pull)),b=bytes(JSON.stringify(push));
    assert.equal(a,b);assert.equal(a,peak+(keepOld?extra:0));
    const maxFiller=FILL+Math.floor((LIMIT-a)/COST);
    const result={pull:a,push:b,delta:a-LIMIT,maxFiller};
    if(first.scenario==='large'&&keepOld){
      // Exercise the last fitting request and the very next record, on both
      // sides. Keep all real synthetic TT entries, vary only the background.
      const boundary=[];
      for(const count of [maxFiller,maxFiller+1]){
        const entries=rows.slice(0,head.length+count);
        pull.target_manifest.entries=entries;push.source_manifest.entries=entries;
        const len=bytes(JSON.stringify(pull));
        assert.equal(len,bytes(JSON.stringify(push)));
        assert.equal(len<=LIMIT,count===maxFiller);
        boundary.push(len);
      }
      result.boundary=boundary;
    }
    return result;
  }
  return {
    begin(name,chatBytes){stage=name;localMax=current;if(chatBytes)update(chatPath,chatBytes);},
    write(key,n){const start=current;update(pathOf(key),n);return current-start;},
    step(){return {plan:current,withOld:current+extra,max:localMax,files:entries.size-4};},
    finish(){return {oldPlan,when,active:verify(false),coexist:verify(true),oldPlusSelector:extra};}
  };
}
const kind=v=>v?.format==='lab-checkpoint-v5'?'checkpoint':JSON.parse(v.serialized).current.data.recordType;
function empty(){return {writes:0,newFiles:0,overwrites:0,bytes:0,rewriteBytes:0,single:0,singleBytes:0,carry:0,carryCP:0,carryRun:0,carryIndex:0};}
const group=(map,k)=>map[k]??=empty();
export function tracker(dev,meter) {
  const paths=new Map(),stats={},writeHash=createHash('sha256'),kinds=new Map(),routing={};
  let stage='fork',stepBytes=0,segBytes=0,segGrowth=0,segFiles=0;
  const native=dev.native,save=native.setJson;
  native.deleteJson=async()=>{throw Error('No GC or removal in this run');};
  native.setJson=async o=>{
    const path=fileKey(o),prior=dev.files.get(path);
    await save(o);
    const value=dev.files.get(path),size=sizeOf(value);
    const change=meter.write(path,size);stepBytes+=size;
    const isSeg=o.namespace===SEG||o.namespace===PACK;
    if(!isSeg)writeHash.update(JSON.stringify([path,value]));
    let tag,one=false,carry=0,carryCP=0,carryRun=0,carryIndex=0;
    if(isSeg){tag='segments';segBytes+=size;segGrowth+=change;if(!prior)segFiles++;}
    else if(o.key.startsWith('g-')){
      const ids=await pageKeys(o,value);
      tag=[...new Set(ids.map(k=>kinds.get(k)))].sort().join('+');
    } else if(o.key.startsWith('w-')||o.key.startsWith('u-')) {
      const prev=new Map(prior?.rows??[]),changed=[],unchanged=[];
      for(const [k,v] of value.rows) {
        if(prev.has(k)&&JSON.stringify(prev.get(k))===JSON.stringify(v))unchanged.push([k,v]);
        else changed.push(kind(v));
      }
      tag=[...new Set(changed)].sort().join('+')||'same';
      one=changed.length===1;
      if(one)for(const pair of unchanged) {
        const amount=sizeOf(pair)+1,k=kind(pair[1]);
        carry+=amount;
        if(k==='checkpoint')carryCP+=amount;
        if(k==='run')carryRun+=amount;
        if(k==='index')carryIndex+=amount;
      }
    } else tag=kind(value);
    assert.ok(tag);
    const key=stage==='fork'?'fork':stage==='revise'?'revise':'grow';
    const item=group(stats[key]??={},tag);
    item.writes++;item.bytes+=size;
    if(prior){item.overwrites++;item.rewriteBytes+=size;}else item.newFiles++;
    if(one){item.single++;item.singleBytes+=size;item.carry+=carry;item.carryCP+=carryCP;item.carryRun+=carryRun;item.carryIndex+=carryIndex;}
    if(stage!=='fork'){
      let p=paths.get(path);
      if(!p)paths.set(path,p={file:o.key,writes:0,bytes:0,overwrites:0,overwriteBytes:0,byType:{}});
      p.writes++;p.bytes+=size;if(prior){p.overwrites++;p.overwriteBytes+=size;}
      const t=p.byType[tag]??={writes:0,bytes:0};t.writes++;t.bytes+=size;
    }
  };
  return {
    start(s){stage=s;stepBytes=segBytes=segGrowth=segFiles=0;},
    before({entry,op}) {
      for(const e of [entry].flat()){
        const k=kind(e.value);kinds.set(e.key,k);
        if(k==='checkpoint'&&stage!=='fork'){
          const r=routing[op]??={count:0,min:Infinity,max:0,firstFloor:null};
          const n=sizeOf([e.key,e.value]);
          r.count++;r.min=Math.min(r.min,n);r.max=Math.max(r.max,n);
          r.firstFloor??=JSON.parse(e.value.serialized).current.data.floorRange.toAssistantSeq;
        }
      }
    },
    take(){const events=dev.events.splice(0);return {written:stepBytes,segBytes,segGrowth,segFiles,cp:sum(events,e=>e.bytes),segments:events.flatMap(e=>e.changed)};},
    finish(){return {stats,routing,nonSegmentSequence:writeHash.digest('hex'),paths:[...paths.values()].sort((a,b)=>b.bytes-a.bytes)};}
  };
}
