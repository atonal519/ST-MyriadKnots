import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {A,B} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {persistFloorBatches} from '../../src/v3/prepared-floor-batches.js';
import {recordWriteBatches} from '../../src/backend-client.js';

export const sizes = [0,8,16,32,64];
export const rowOf = item => JSON.parse(item.value.serialized);
export const dataOf = item => rowOf(item).current.data;
export const isFloor = op => op.op==='insert' && op.entry.length===1 && dataOf(op.entry[0]).recordType==='floor';
export function loadTrace(path) {
  const bytes=readFileSync(path);
  const lines=bytes.toString('utf8').trim().split('\n').map(JSON.parse);
  const initial=lines.shift(),last=lines.pop(),runs=[];
  assert.ok(last.complete);
  for(const l of lines) {
    if(l.stage)runs.push({...l,ops:[]});
    else if(l.op)runs.at(-1).ops.push(l);
    else runs.at(-1).end=l;
  }
  const batches=[];
  for(const run of runs.filter(r=>r.stage==='append')) {
    const floors=run.ops.filter(isFloor).map(op=>op.entry[0]);
    const start=run.ops.findIndex(isFloor);
    const open=dataOf(run.ops[0].entry[0]);
    assert.equal(open.phase,'capturing');
    assert.deepEqual(open.inputFloorIds,floors.map(x=>dataOf(x).id));
    assert.deepEqual(open.preparedRecordRefs.slice(0,floors.length),floors.map(x=>rowOf(x).recordId));
    assert.ok(run.ops.slice(start,start+floors.length).every(isFloor));
    batches.push(floors.length);
    run.registration={start,floors};
  }
  return {initial,last,runs,batches,traceHash:createHash('sha256').update(bytes).digest('hex')};
}
export function selectBranch(){
  simulateSelection('Windows');
  assert.ok(inheritChat(A,B));
}
export async function apply(store,op) {
  if(op.op==='insert')assert.equal((await store.insert(op.entry,()=>{})).size,0);
  else if(op.op==='direct')await store.direct.setJson(op.entry);
  else {assert.equal(op.op,'setJson');await store.setJson(op.entry);}
}
// Replay at the adapter boundary with the original immutable envelopes. Real
// store/transport calls are exercised separately in the queue and fault tests.
export async function grouped(run,size) {
  if (!size || !run.registration || run.registration.floors.length<=1) return run.ops;
  const {start,floors}=run.registration;
  const records=floors.map(dataOf), lookup=new Map(records.map((r,i)=>[r,floors[i]]));
  const result=run.ops.slice(0,start);
  const mock={
    recordKey:r=>rowOf(lookup.get(r)).recordId,
    async putRecords(group){
      const packet=group.map(data=>({recordId:mock.recordKey(data),expectedRevision:0,data}));
      for(const {records} of recordWriteBatches(packet))
        result.push({op:'insert',entry:records.map(x=>lookup.get(x.data))});
      return packet.map(({recordId})=>({recordId,status:'saved'}));
    }
  };
  await persistFloorBatches(mock,records,size,undefined,()=>{});
  result.push(...run.ops.slice(start+floors.length));
  assert.deepEqual(result.flatMap(x=>x.entry),run.ops.flatMap(x=>x.entry));
  return result;
}
export const median=a=>a.slice().sort((x,y)=>x-y)[a.length>>1];
