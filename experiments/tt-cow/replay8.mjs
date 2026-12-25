import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {device,B,graph,context,fileKey} from './fixture.mjs';
import {audit,verifyHistory} from './audit7.mjs';
import {meter,COST,FILL,LIMIT} from './monitor6.mjs';
import {digest,diskSig} from './capture6.mjs';
import {measure} from './sync.mjs';
import {sizeOf} from '../../src/tt-pages.js';
import {loadTrace,grouped,selectBranch,apply,sizes,median,dataOf} from './trace8.mjs';
import {A} from './fixture.mjs';

const [input,out]=process.argv.slice(2);
const {initial,last,runs,batches,traceHash}=loadTrace(input);
const child=runs[0].end.child;
const result={scenario:initial.scenario,n:initial.n,batches,traceHash,graph:last.expected,limit:LIMIT,filler:FILL,cost:COST,rows:{}};
const images=new Map();
function chatLength(count) {
  const chat=last.final.chat.slice(0,2*count+1);
  return Buffer.byteLength([{chat_metadata:last.final.chatMetadata},...chat].map(v=>JSON.stringify(v)).join('\n')+'\n');
}
const kind=v=>v.format==='lab-checkpoint-v5'?'checkpoint':JSON.parse(v.serialized).current.data.recordType;
async function play(size) {
  selectBranch();
  const dev=device('split',new Map(initial.source),'runsHot');
  const plan=meter(initial,child), check=audit(dev,'H');
  const floor={requests:0,pages:0,bytes:0,unchangedFloors:0,unchangedRows:0,changed:0,maxPage:0};
  const paths=new Set(),save=dev.native.setJson;
  let stage;
  dev.native.setJson=async o=>{
    const key=fileKey(o),prev=dev.files.get(key);
    await save(o);
    const bytes=sizeOf(o.value);
    plan.write(key,bytes);
    if(stage!=='append'||!o.key.startsWith('w-'))return;
    const old=new Map(prev?.rows??[]), kept=[], types=[];
    for(const pair of o.value.rows) {
      if(JSON.stringify(old.get(pair[0]))===JSON.stringify(pair[1]))kept.push(pair);
      else types.push(kind(pair[1]));
    }
    if(!types.includes('floor'))return;
    assert.ok(types.every(k=>k==='floor'));
    floor.pages++;floor.bytes+=bytes;floor.changed+=types.length;
    floor.maxPage=Math.max(floor.maxPage,bytes);
    paths.add(key);
    for(const pair of kept){
      const amount=sizeOf(pair)+1;
      floor.unchangedRows+=amount;
      if(kind(pair[1])==='floor')floor.unchangedFloors+=amount;
    }
  };
  const store=dev.adapter();
  for(const run of runs){
    stage=run.stage;
    check.start(stage);
    plan.begin(stage+'-'+run.i,stage==='append'?chatLength(run.end.count):null);
    const ops=await grouped(run,size);
    const replay=async()=>{
      for(const op of ops){
        if(stage==='append'&&op.op==='insert'&&dataOf(op.entry[0]).recordType==='floor')floor.requests++;
        await apply(store,op);
      }
    };
    if(stage==='fork')await dev.lab.fork(A,B,replay);else await replay();
    check.end();
    assert.deepEqual(dev.events.splice(0).flatMap(e=>e.changed),run.end.parts);
    assert.equal(plan.step().files,dev.files.size);
  }
  assert.equal(floor.changed,batches.reduce((a,b)=>a+b,0));
  assert.equal(plan.step().plan,measure(dev.files,[initial.a,last.final]).pullBody+FILL*COST);
  const report=plan.finish(), details=check.finish(), history=await verifyHistory(dev,runs);
  const {state}=details;
  // R7 carry was specific to a single changed row. The floor counters above
  // include all untouched rows even when more than one new row was inserted.
  for(const s of Object.values(state))delete s.carry;
  assert.equal(dev.io.bytes,Object.values(state).reduce((n,s)=>n+s.bytes,0));
  const after=dev.io.bytes-state.fork.bytes;
  images.set(size,dev.files);
  const row={floor:{...floor,distinct:paths.size},after,files:dev.files.size,report,details,history,
    disk:diskSig(dev.files),cold:[],reads:[]};
  if(size){
    const h=result.rows.H;
    for(const k of ['report','history','files','disk'])assert.deepEqual(row[k],h[k],k);
    assert.equal(row.after-h.after,floor.bytes-h.floor.bytes);
  }
  console.log(size||'H',JSON.stringify(row.floor),after,report.coexist.delta,history.records);
  return row;
}
const controls=batches.every(x=>x===1);
if(controls) {
  for(const run of runs)for(const size of sizes.slice(1))assert.equal(await grouped(run,size),run.ops);
  result.identicalPlans=sizes;
}
const order=controls?[0]:sizes;
for(const size of order){
  result.rows[size||'H']=await play(size);
  writeFileSync(out,JSON.stringify(result)+'\n');
}
result.order=[];
for(let i=0;i<5;i++){
  const current=order.slice(i).concat(order.slice(0,i));
  result.order.push(current);
  for(const size of current){
    const row=result.rows[size||'H'];
    const raw=context(B,last.final.chatId,structuredClone(last.final.chat));
    raw.chatMetadata=structuredClone(last.final.chatMetadata);
    const reader=device('split',images.get(size),'runsHot'),start=performance.now(),g=await graph(reader,raw);
    row.cold.push(+(performance.now()-start).toFixed(2));
    row.reads.push(reader.io.reads);
    assert.equal(reader.io.writes+reader.io.deletes,0);
    assert.equal(g.status,'ready');assert.equal(digest(g),last.expected);
    row.median=median(row.cold);
  }
}
for(const size of order)console.log(size||'H',result.rows[size||'H'].cold);
result.complete=true;
writeFileSync(out,JSON.stringify(result)+'\n');
