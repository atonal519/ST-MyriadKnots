// Independent accounting on the native side of the simulated TT boundary.
import assert from 'node:assert/strict';
import {sizeOf} from '../../src/tt-pages.js';
import {B,fileKey} from './fixture.mjs';
import {RUN_BYTES,WIDE_RUN_BYTES,runPage} from './runs7.mjs';
import {encodedPage,checkPage} from './encoded7.mjs';
import {PACK} from './packs6.mjs';
import {createHash} from 'node:crypto';

// Include generations no longer reachable from the final head. Read via
// the transport's cold physical iterator, which is also used for exports.
export async function verifyHistory(dev,runs) {
  const rows=new Map(), collection='chat-'+B;
  for(const group of runs)for(const op of group.ops)for(const item of [op.entry].flat()){
    if(!item.value.serialized)continue;
    const row=JSON.parse(item.value.serialized);
    if(row.collection===collection)rows.set(row.recordId,row.current);
  }
  const expected=rows.size, reader=dev.cold();
  let checkpoints=0;
  for await(const {recordId,...current} of reader.client.iterRecords(collection)){
    assert.ok(rows.has(recordId)&&JSON.stringify(current)===JSON.stringify(rows.get(recordId)),recordId);
    if(current.data.recordType==='checkpoint')checkpoints++;
    rows.delete(recordId);
  }
  assert.equal(rows.size,0);
  assert.equal(reader.io.writes+reader.io.deletes,0);
  return {records:expected,checkpoints};
}

export function audit(dev,label) {
  const max = {}, state = {}, history = [], sequence = createHash('sha256');
  const runLimit=label==='E'?RUN_BYTES:['W','H'].includes(label)?WIDE_RUN_BYTES:0;
  const sizes = new Map([...dev.files].map(([k,v])=>[k,sizeOf(v)]));
  const total = () => [...sizes.values()].reduce((s,n)=>s+n,0);
  const initial = total(), write = dev.native.setJson;
  let stage, fork, promoted=0, mostInflated=0, fullPage=0, active=[];
  const lane = o => o.namespace===PACK?'segments':runPage(o.key)?'runs':
    encodedPage(o.key)?'mixed':o.key.startsWith('g-')?'forkBundles':'loose';
  dev.native.setJson = async o => {
    const path=fileKey(o), bytes=sizeOf(o.value), kind=lane(o);
    const old=dev.files.get(path);
    await write(o);
    const local=state[stage]??={writes:0,bytes:0,carry:0,max:{},runs:0,runLoose:0,heads:0,headLoose:0};
    local.bytes+=bytes;local.writes++;
    local.max[kind]=Math.max(local.max[kind]??0,bytes);
    max[kind]=Math.max(max[kind]??0,bytes);
    sizes.set(path,bytes);
    if(kind==='segments')sequence.update(JSON.stringify([path,o.value]));
    if(kind==='forkBundles'||kind==='segments')return;
    const page=kind!=='loose';
    if(kind==='runs')assert.ok(bytes<=runLimit);
    if(label==='F'&&page)checkPage(o.value);
    const rows=page?o.value.rows:[[o.key,o.value]], prior=new Map(old?.rows??[]);
    let carry=0,changed=0,expanded=0;
    for(const [key,val] of rows) {
      expanded+=val.inflated??0;
      if(JSON.stringify(prior.get(key))===JSON.stringify(val)){carry+=sizeOf([key,val])+1;continue;}
      changed++;
      if(val.format==='lab-checkpoint-v5'){
        local.heads++;
        if(!page)local.headLoose++;
        if(page&&val.inflated){promoted++;mostInflated=Math.max(mostInflated,val.inflated);}
        continue;
      }
      const {current}=JSON.parse(val.serialized);
      if(current.data.recordType!=='run')continue;
      local.runs++;
      if(!page)local.runLoose++;
      if(label==='H'&&stage!=='append')assert.notEqual(kind,'runs');
      else if(runLimit)assert.ok(kind==='runs'||!page);
      if(stage==='append')active.push([key,current.revision,current.data.phase]);
    }
    if(changed===1)local.carry+=carry;
    fullPage=Math.max(fullPage,expanded);
  };
  return {
    start(s){stage=s;active=[];},
    end() {
      if(stage==='fork')fork=total();
      if(stage!=='append')return;
      assert.equal(new Set(active.map(([k])=>k)).size,1);
      assert.deepEqual(active.map(([,v,p])=>[v,p]),['capturing','validating','sealing','committing','completed'].map((p,i)=>[i+1,p]));
      history.push(active.length);
    },
    finish() {
      const final=total();
      assert.equal(final,[...dev.files.values()].reduce((n,v)=>n+sizeOf(v),0));
      const counts={};
      for(const path of dev.files.keys()){
        const [namespace,,key]=path.split('/'), k=lane({namespace,key});
        counts[k]=(counts[k]??0)+1;
      }
      return {state,max,counts,initial,fork,final,growth:final-fork,phaseChecks:history.length,
        promoted,mostInflated,fullPage,segmentDigest:sequence.digest('hex')};
    }
  };
}
