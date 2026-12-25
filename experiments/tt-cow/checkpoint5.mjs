// TT synthetic transport only. Never intercept a real host, change the V3
// record schema, or replace V3's graph validation and root revision checks.
import { sha256 } from '../../src/identity.js';
import { DATA, sizeOf } from '../../src/tt-pages.js';
import { NAMESPACE } from '../../src/constants.js';

export const SEG='qqj-lab-cp5', WIDTH=128;
const SLOT='qqj-tt-json-v2', CP='lab-checkpoint-v5';
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
const ensure=ok=>{if(!ok)throw Error('Invalid checkpoint or missing segment');};
const limit=32*1024*1024;
function base64(bytes) {
  if(bytes.toBase64)return bytes.toBase64();
  let s='';
  for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(s);
}
async function zip(text) {
  const bytes=encoder.encode(text);
  ensure(bytes.length<=limit);
  const stream=new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return base64(new Uint8Array(await new Response(stream).arrayBuffer()));
}
async function unzip(body,max) {
  ensure(typeof body==='string'&&body.length<=limit*2);
  const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(body):Uint8Array.from(atob(body),x=>x.charCodeAt(0));
  const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts=[];let size=0;
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.length;
      ensure(size<=max);
      parts.push(value);
    }
    return decoder.decode(await new Blob(parts).arrayBuffer());
  } finally {await reader.cancel();}
}
const bound=(table,key,text)=>sha256(JSON.stringify([table,key,text]));
const fields=cp=>[cp.inputFingerprints,cp.floorRange.floorIds,cp.producedRefs.floors,cp.producedRefs.floorMemories];
export function sizes(cp) {
  const names=['input','range','floors','memories'];
  const bytes=v=>sizeOf(JSON.stringify(v))-2;
  return Object.fromEntries([...fields(cp).map((v,i)=>[names[i],bytes(v)]),
    ...['entities','stateDeltas','indexes','currentStates'].map(k=>[k,bytes(cp.producedRefs[k])])]);
}
function replace(cp,[input,range,floors,memories]) {
  cp.inputFingerprints=input;cp.floorRange.floorIds=range;
  cp.producedRefs.floors=floors;cp.producedRefs.floorMemories=memories;
}
export function checkpointStore(base,native,mode,events,admission=null) {
  ensure(['raw','gzip','segments'].includes(mode));
  // Derived only from records observed in this isolated session. A missing
  // locator puts that ID in the header, never at a guessed array position.
  const anchors=new Map();
  function observe(o,v) {
    if(mode!=='segments'||v?.format!==SLOT||!v.serialized.includes('"recordType":"floorMemory"'))return;
    const m=JSON.parse(v.serialized).current?.data;
    if(m?.recordType!=='floorMemory'||!m.floorId)return;
    if(anchors.size>=32768)anchors.delete(anchors.keys().next().value);
    anchors.set(o.table+'/'+m.id,m.floorId);
  }
  async function part(table,index,rows,stat) {
    const text=JSON.stringify(rows);
    if(admission)stat.inflated+=encoder.encode(text).length;
    const hash=await bound(table,index,text);
    const loc={namespace:SEG,table,key:'s-'+hash};
    const old=await native.tryGetJson(loc);
    if(old.found) {
      ensure(old.value?.hash===hash && await sha256(old.value.body)===old.value.check);
      // Verify against the expected content; no mutable "trusted" bit.
      ensure(await unzip(old.value.body,limit)===text);
      stat.reused++;
    } else {
      const body=await zip(text);
      const value={hash,body,check:await sha256(body)};
      await native.setJson({...loc,value});
      const back=await native.tryGetJson(loc);
      ensure(back.found && back.value.hash===hash && back.value.check===value.check && back.value.body===body);
      stat.changed.push(index);
      stat.bytes+=sizeOf(value);
    }
    return hash;
  }
  async function partition(table,slot,stat) {
    const cp=slot.current.data;
    const [input,ids,floors,memories]=fields(cp);
    ensure(input.length===ids.length && floors.length===ids.length);
    const ranks=new Map(ids.map((id,i)=>[id,Math.floor(i/WIDTH)]));
    const n=Math.floor(ids.length/WIDTH);
    const groups=Array.from({length:n+1},(_,i)=>[input,ids,floors].map(a=>a.slice(i*WIDTH,(i+1)*WIDTH)).concat([[]]));
    const order=[];
    for(const memory of memories) {
      const i=ranks.get(anchors.get(table+'/'+memory))??n;
      groups[i][3].push(memory);
      if(order.at(-1)?.[0]===i)order.at(-1)[1]++;
      else order.push([i,1]);
    }
    // Only complete ranges are sealed. A growing tail stays inside the
    // header, avoiding a new immutable file for each single-floor append.
    const hashes=[];
    for(let i=0;i<n;i++)hashes.push(await part(table,i,groups[i],stat));
    if(native.flushSegments)await native.flushSegments(table);
    replace(cp,groups[n]);
    return {slot,hashes,order};
  }
  async function expand(table,{slot,hashes,order},budget=limit) {
    const cp=slot.current.data;
    ensure(Array.isArray(hashes)&&hashes.length<=2048 && Array.isArray(order));
    const tail=fields(cp), joined=[[],[],[],[]], byGroup=[];
    let used=0;
    for(const [i,hash] of hashes.entries()) {
      ensure(/^[0-9a-f]{64}$/.test(hash));
      const result=await native.tryGetJson({namespace:SEG,table,key:'s-'+hash});
      ensure(result.found&&result.value.hash===hash&&await sha256(result.value.body)===result.value.check);
      const text=await unzip(result.value.body,budget);
      const n=encoder.encode(text).length;
      budget-=n;used+=n;
      ensure(await bound(table,i,text)===hash);
      const group=JSON.parse(text);
      ensure(group.length===4&&Array.isArray(group[3]));
      for(let k=0;k<3;k++){ensure(group[k].length===WIDTH);joined[k].push(...group[k]);}
      byGroup.push(group[3]);
    }
    for(let k=0;k<3;k++)joined[k].push(...tail[k]);
    byGroup.push(tail[3]);
    const cursor=byGroup.map(()=>0);
    for(const [i,count] of order) {
      ensure(Number.isInteger(i)&&i>=0&&i<byGroup.length&&Number.isSafeInteger(count)&&count>0&&cursor[i]+count<=byGroup[i].length);
      for(let k=0;k<count;k++)joined[3].push(byGroup[i][cursor[i]++]);
    }
    ensure(byGroup.every((a,i)=>cursor[i]===a.length));
    replace(cp,joined);
    return {serialized:JSON.stringify(slot),used};
  }
  async function encode(o,info) {
    const v=o.value;
    observe(o,v);
    if(o.namespace!==DATA||v?.format!==SLOT||!v.serialized.includes('"recordType":"checkpoint"'))return o;
    const slot=JSON.parse(v.serialized),cp=slot.current?.data;
    if(cp?.recordType!=='checkpoint'||slot.trash?.length)return o;
    ensure(slot.namespace===NAMESPACE && slot.collection==='chat-'+cp.chatId && slot.recordId==='v3-checkpoint-'+cp.id);
    const stat={mode,count:cp.floorRange.floorIds.length,bytes:0,changed:[],reused:0,original:sizeOf(v),fields:sizes(cp)};
    if(mode==='raw'||typeof CompressionStream!=='function'||typeof DecompressionStream!=='function'||encoder.encode(v.serialized).length>limit) {
      stat.bytes=stat.original;events.push(stat);return o;
    }
    if(admission)stat.inflated=0;
    const text=mode==='gzip'?v.serialized:JSON.stringify(await partition(o.table,slot,stat));
    if(admission){
      stat.inflated+=encoder.encode(text).length;
      if(info)Object.assign(info,{inflated:stat.inflated,slot});
    }
    const value={format:CP,mode,hash:await bound(o.table,o.key,v.serialized),body:await zip(text)};
    stat.bytes+=sizeOf(value);events.push(stat);
    return {...o,value};
  }
  async function decode(o,v,page=null) {
    if(v?.format!==CP){observe(o,v);return v;}
    ensure(o.namespace===DATA && ['gzip','segments'].includes(v.mode));
    const declared=v.inflated;
    if(declared!==undefined)ensure(Number.isSafeInteger(declared)&&declared>0);
    const bounded=page||admission?.inPage(v);
    const cap=Math.min(limit,declared??limit,page?.left??limit,bounded?admission.rowLimit:limit);
    const text=await unzip(v.body,cap);
    const head=bounded||declared!==undefined?encoder.encode(text).length:0;
    const {serialized,used}=v.mode==='gzip'?{serialized:text,used:0}:
      await expand(o.table,JSON.parse(text),cap-head);
    if(declared!==undefined)ensure(head+used===declared);
    if(page)page.left-=head+used;
    ensure(await bound(o.table,o.key,serialized)===v.hash);
    return {format:SLOT,serialized};
  }
  return {...base,
    async insert(entries,guard) {
      const out=[];
      for(const e of entries)out.push(await encode(e));
      guard();return admission?admission.insertFresh(base,out,guard):base.insert(out,guard);
    },
    async setJson(o){
      if(!admission)return base.setJson(await encode(o));
      const info={};
      return admission.afterEncoding(base,o,await encode(o,info),info);
    },
    async tryGetJson(o,window) {
      const r=await base.tryGetJson(o,window);
      return r.found?{found:true,value:await decode(o,r.value)}:r;
    },
    async physicalEntries(o) {
      const rows=await base.physicalEntries(o);
      if(admission?.encodedPage(o.key)) {
        const budget={left:admission.pageLimit},result=[];
        for(const [key,v] of rows)result.push([key,await decode({...o,key},v,budget)]);
        return result;
      }
      return Promise.all(rows.map(async ([key,v])=>[key,await decode({...o,key},v)]));
    },
    invalidate(options){anchors.clear();native.invalidate?.();base.invalidate(options);},
  };
}
