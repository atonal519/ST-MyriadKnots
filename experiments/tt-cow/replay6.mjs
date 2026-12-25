// Replay captured TT adapter calls without rerunning the model or allocating
// fresh generation IDs. C must reproduce the actual native disk image.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {device,A,B,graph,context} from './fixture.mjs';
import {SEG} from './checkpoint5.mjs';
import {PACK} from './packs6.mjs';
import {audit,verifyHistory} from './audit7.mjs';
import {meter,tracker,COST,FILL,LIMIT} from './monitor6.mjs';
import {digest,diskSig} from './capture6.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {measure} from './sync.mjs';

const [input,out,which='BCD']=process.argv.slice(2);
const lines=readFileSync(input,'utf8').trim().split('\n').map(JSON.parse);
const initial=lines.shift(),last=lines.pop();
assert.ok(last.complete);
const runs=[];
for(const l of lines) {
  if(l.stage)runs.push({...l,ops:[]});
  else if(l.op)runs.at(-1).ops.push(l);
  else runs.at(-1).end=l;
}
const child=runs[0].end.child;
const modes={A:'raw',B:'gzip',C:'segments',D:'packed',E:'runs',F:'encoded',W:'runs64',H:'runsHot'};
const round7=/[EFWH]/.test(which);
const balanced=round7&&process.argv.includes('--balance');
const images=new Map();
const result={scenario:initial.scenario,n:initial.n,k:initial.k,limit:LIMIT,filler:FILL,cost:COST,graph:last.expected,rows:{}};
function totalChats(count) {
  const chat=last.final.chat.slice(0,2*count+1);
  return Buffer.byteLength([{chat_metadata:last.final.chatMetadata},...chat].map(v=>JSON.stringify(v)).join('\n')+'\n');
}
async function play(label) {
  simulateSelection('Windows');assert.ok(inheritChat(A,B));
  const mode=modes[label],dev=device('split',new Map(initial.source),mode);
  const plans=meter(initial,child),io=tracker(dev,plans);
  const check=round7?audit(dev,label):null;
  const store=dev.adapter();
  const steps=[];
  let before=plans.step();
  async function apply(run) {
    for(const op of run.ops) {
      io.before(op);
      if(op.op==='insert')assert.equal((await store.insert(op.entry,()=>{})).size,0);
      else if(op.op==='direct')await store.direct.setJson(op.entry);
      else {assert.equal(op.op,'setJson');await store.setJson(op.entry);}
    }
  }
  for(const run of runs) {
    const {stage,i,end}=run;
    io.start(stage);
    check?.start(stage);
    plans.begin(stage+'-'+i,stage==='append'?totalChats(end.count):null);
    if(stage==='fork')await dev.lab.fork(A,B,()=>apply(run));else await apply(run);
    const step={stage,i,count:end.count,...io.take(),...plans.step()};
    check?.end();
    if('CDEFWH'.includes(label))assert.deepEqual(step.segments,end.parts);
    if(stage==='fork'&&label==='C')assert.equal(diskSig(dev.files),end.sig,'initial C image');
    if(end.deltas)Object.assign(step,{deltas:end.deltas,subjects:end.subjects,situations:end.situations});
    step.newFiles=step.files-before.files;step.growth=step.plan-before.plan;
    assert.equal(step.files,dev.files.size);
    steps.push(step);before=step;
  }
  if(label==='C') {
    assert.equal(diskSig(dev.files),last.sig,'native C final');
    assert.equal(dev.io.writes,last.writes);
  }
  const metrics=io.finish(),report=plans.finish();
  assert.equal(steps.reduce((n,s)=>n+s.written,0),dev.io.bytes);
  assert.equal(steps.at(-1).plan,measure(dev.files,[initial.a,last.final]).pullBody+FILL*COST);
  const timing={samples:[],reads:[]};
  if(balanced)images.set(label,dev.files);
  else for(let i=0;i<3;i++)await sample(mode,dev.files,timing);
  const final=steps.at(-1),{samples,reads,cold}=timing;
  const side=[...dev.files.keys()].filter(k=>k.startsWith(SEG+'/')||k.startsWith(PACK+'/')).length;
  const history=round7?await verifyHistory(dev,runs):undefined;
  console.log(label,{files:final.files,side,writes:dev.io.writes,peak:report.coexist.delta,cold,hash:metrics.nonSegmentSequence.slice(0,12)});
  return {report,steps,cold,samples,side,...metrics,...(check?{audit:check.finish(),reads,history}:{})};
}
async function sample(mode,files,stats){
  const b=context(B,last.final.chatId,structuredClone(last.final.chat));
  b.chatMetadata=structuredClone(last.final.chatMetadata);
  const reader=device('split',files,mode),t=performance.now(),g=await graph(reader,b);
  stats.samples.push(+(performance.now()-t).toFixed(1));
  stats.reads.push(reader.io.reads);
  assert.equal(reader.io.writes+reader.io.deletes,0);
  assert.equal(g.status,'ready');assert.equal(digest(g),last.expected);
  stats.cold=stats.samples.slice().sort((a,b)=>a-b)[stats.samples.length>>1];
}
for(const label of which){
  result.rows[label]=await play(label);
  if(!balanced)writeFileSync(out,JSON.stringify(result)+'\n');
}
if(balanced){
  assert.equal(new Set(which).size,which.length);
  assert.ok(which.length>=3&&which.length%2===1);
  result.coldOrder=[];
  for(let i=0;i<which.length;i++){
    const order=which.slice(i)+which.slice(0,i);
    result.coldOrder.push(order);
    for(const label of order)await sample(modes[label],images.get(label),result.rows[label]);
  }
  for(const label of which)console.log(label,result.rows[label].samples);
  writeFileSync(out,JSON.stringify(result)+'\n');
}
const {C,D}=result.rows;
if(C&&D)assert.equal(C.nonSegmentSequence,D.nonSegmentSequence,'all non-segment physical writes');
console.log('verified',input,which);
