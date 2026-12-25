// Repeat all five registrations from the actual runtime entry. Keep the
// captured fork constant. No pre-built floor envelope is passed to the writer.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {A,B,context,device,graph,runtime} from './fixture.mjs';
import {addMessage} from './series5.mjs';
import {apply,dataOf,loadTrace,selectBranch,sizes} from './trace8.mjs';
import {digest} from './capture6.mjs';
const [trace,reference,output]=process.argv.slice(2);
const {runs,initial,traceHash}=loadTrace(trace);
const ref=JSON.parse(readFileSync(reference));
assert.equal(ref.traceHash,traceHash);
selectBranch();
const source=device('split',new Map(initial.source),'runsHot'),store=source.adapter();
await source.lab.fork(A,B,async()=>{for(const op of runs[0].ops)await apply(store,op);});
const child=runs[0].end.child;
const report={traceHash,rows:{}};
let expected;
for(const size of sizes){
  const label=size||'H',row=ref.rows[label],dev=device('split',new Map(source.files),'runsHot');
  dev.batchSize=size;
  const raw=context(B,child.chatId,structuredClone(child.chat));
  raw.chatMetadata=structuredClone(child.chatMetadata);
  const packets=[],client=dev.client,recorded=new Map();
  let singles=0;
  dev.client={...client,
    putMany(c,group,options) {
      assert.ok(size&&group.length<=size);
      packets.push(group.map(x=>x.recordId));
      for(const item of group){
        assert.equal(item.data.recordType,'floor');
        assert.equal(item.expectedRevision,0);
        recorded.set(item.recordId,item.data);
      }
      return client.putMany(c,group,options);
    },
    put(c,id,data,...args){
      if(data.recordType==='floor'){singles++;recorded.set(id,data);}
      return client.put(c,id,data,...args);
    }
  };
  const {foundation}=runtime(dev,raw,4000000);
  assert.equal((await foundation.start()).status,'ready');
  assert.equal(dev.io.writes,0);
  const steps=[];
  for(const run of runs.filter(r=>r.registration)){
    const {end,registration:{floors}}=run;
    const before={...dev.io},calls=packets.length;
    for(let i=end.from+1;i<=end.to;i++)addMessage(raw,i);
    const start=performance.now();
    assert.equal((await foundation.reconcile('messageSent')).status,'ready');
    const elapsed=+(performance.now()-start).toFixed(2);
    const g=foundation.getReachable();
    assert.equal(g.floors.length,end.to);
    assert.equal(g.run.phase,'completed');
    assert.equal(g.root.headCheckpointId,g.checkpoint.id);
    const original=floors.map(dataOf);
    for(const floor of original)assert.deepEqual(recorded.get('v3-floor-'+floor.id),floor);
    if(size)assert.deepEqual(packets.slice(calls).flat(),original.map(f=>'v3-floor-'+f.id));
    const head=dataOf(run.ops.find(x=>x.op==='direct').entry);
    assert.deepEqual(g.root,head);
    steps.push({to:end.to,packets:packets.slice(calls).map(p=>p.length),
      writes:dev.io.writes-before.writes,bytes:dev.io.bytes-before.bytes,elapsed});
    console.log(label,end.to,dev.io.writes,dev.io.bytes,elapsed);
  }
  assert.equal(recorded.size,517);
  assert.equal(singles,size?0:517);
  assert.equal(singles+packets.length,row.floor.requests);
  assert.equal(dev.io.writes,row.details.state.append.writes);
  const cold=dev.cold(),g=await graph(cold,raw);
  assert.equal(g.status,'ready');assert.equal(g.floors.length,4480);
  assert.equal(cold.io.writes+cold.io.deletes,0);
  const hash=digest(g);
  expected??=hash;assert.equal(hash,expected);
  report.rows[label]={steps,hash,singles,records:recorded.size,writes:dev.io.writes,bytes:dev.io.bytes,reads:cold.io.reads};
  writeFileSync(output,JSON.stringify(report)+'\n');
}
report.complete=true;
writeFileSync(output,JSON.stringify(report)+'\n');
