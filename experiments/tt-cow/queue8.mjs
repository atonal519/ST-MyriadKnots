// Measure inside the plugin namespace lock, using the real client, store,
// TT transport and page code. The bridge and the file system are in memory.
import assert from 'node:assert/strict';
import {writeFileSync,readFileSync} from 'node:fs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {device,A,B,runtime,context} from './fixture.mjs';
import {loadTrace,apply,selectBranch,sizes,dataOf,median} from './trace8.mjs';
import {persistFloorBatches} from '../../src/v3/prepared-floor-batches.js';
const [input,expected,out,repeat='5',probe='read']=process.argv.slice(2);
assert.ok(['read','cas'].includes(probe));
const reference=JSON.parse(readFileSync(expected,'utf8'));
const {runs,initial,traceHash}=loadTrace(input);
assert.equal(traceHash,reference.traceHash);
selectBranch();
const fork=device('split',new Map(initial.source),'runsHot');
const prepare=fork.adapter();
await fork.lab.fork(A,B,async()=>{for(const op of runs[0].ops)await apply(prepare,op);});
const contextOf=new AsyncLocalStorage(), now=()=>performance.now();
const round=x=>+x.toFixed(3);
const summary=samples=>{
  const sorted=samples.slice().sort((a,b)=>a-b);
  return {n:sorted.length,p50:round(median(sorted)),p95:round(sorted[Math.ceil(sorted.length*.95)-1]),max:round(sorted.at(-1))};
};
async function measure(size){
  const dev=device('split',new Map(fork.files),'runsHot'),adapter=dev.adapter();
  const coll='chat-'+B, {store}=runtime(dev,context(B,runs[0].end.child.chatId,[]));
  await dev.client.health();
  const reads=[],hold=[],wait=[],byStep=[];
  let head,bytes=0,pages=0,elapsed=0;
  dev.globalRef.navigator={locks:{async request(name,action) {
    const task=contextOf.getStore();
    if(task?.kind==='root') {
      wait.push(now()-task.sent);
      return action();
    }
    if(task?.kind!=='floor')return action();
    const start=now(),seen=head;
    // The write probe intentionally carries a stale revision. It enters
    // the same namespace queue but cannot change an existing root.
    const root=contextOf.run({kind:'root',sent:now()},()=>probe==='cas'
      ? assert.rejects(dev.client.put(coll,'v3-root',seen,0),e=>e.status===409)
      : dev.client.get(coll,'v3-root').then(x=>assert.deepEqual(x.data,seen)));
    reads.push(root);
    try{return await action();}finally{hold.push(now()-start);}
  }}};
  for(const run of runs.filter(r=>r.registration)){
    const {start,floors}=run.registration;
    for(const op of run.ops.slice(0,start))await apply(adapter,op);
    head=(await dev.client.get(coll,'v3-root')).data;
    const data=floors.map(dataOf), prior={...dev.io},t=now();
    await contextOf.run({kind:'floor'},async()=>{
      if(size)await persistFloorBatches(store,data,size,undefined,()=>{});
      else {
        let cursor=0;
        await Promise.all(Array.from({length:4},async()=>{
          while(cursor<data.length){
            const saved=await store.putRecord(data[cursor++]);
            assert.equal(saved.status,'saved');
          }
        }));
      }
    });
    await Promise.all(reads.splice(0));
    const ms=now()-t;
    elapsed+=ms;
    pages+=dev.io.writes-prior.writes;
    bytes+=dev.io.bytes-prior.bytes;
    byStep.push({floors:floors.length,elapsed:round(ms),writes:dev.io.writes-prior.writes});
    assert.deepEqual((await dev.client.get(coll,'v3-root')).data,head);
    for(const op of run.ops.slice(start+floors.length))await apply(adapter,op);
  }
  const expected=reference.rows[size||'H'].floor;
  assert.equal(hold.length,expected.requests);assert.equal(wait.length,hold.length);
  assert.equal(pages,expected.pages);assert.equal(bytes,expected.bytes);
  return {hold:hold.map(round),wait:wait.map(round),elapsed:round(elapsed),byStep,pages,bytes};
}
const report={traceHash,probe,order:[],trials:{},summary:{}};
for(const size of sizes)report.trials[size||'H']=[];
for(let round=0;round<Number(repeat);round++){
  const at=round%sizes.length, order=sizes.slice(at).concat(sizes.slice(0,at));
  report.order.push(order);
  for(const size of order){
    const label=size||'H', samples=report.trials[label];
    const trial=await measure(size);
    samples.push(trial);
    report.summary[label]={hold:summary(samples.flatMap(s=>s.hold)),wait:summary(samples.flatMap(s=>s.wait)),
      elapsed:median(samples.map(s=>s.elapsed)),totalHold:median(samples.map(s=>+s.hold.reduce((a,b)=>a+b,0).toFixed(3)))};
    console.log(round,label,JSON.stringify(report.summary[label]));
    writeFileSync(out,JSON.stringify(report)+'\n');
  }
}
report.complete=true;
writeFileSync(out,JSON.stringify(report)+'\n');
