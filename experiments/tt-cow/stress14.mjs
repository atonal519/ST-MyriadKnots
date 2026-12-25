// Direct exercise of the same two-group gate. No TT, app or storage calls.
import {assembly14} from './assembly14.mjs';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
const out=process.argv[2],results=[];
const delay=ms=>new Promise(done=>setTimeout(done,ms));
const range=n=>Array.from({length:n},(_,i)=>i);
const failure=code=>Object.assign(new Error(code),{code});
const state=op=>op.disabled?'disabled':'current';
function make(budget,hook,timerOnly=false){
  const current={chatId:'test'},operation={identity:current},ab=new AbortController();
  const root={chatId:current.chatId,headCheckpointId:'head',sourceSnapshotFingerprint:'input'};
  const cp={chatId:current.chatId,id:'head',sourceSnapshotFingerprint:'input'};
  const log={count:0,requests:0,joins:0,resumes:0,opened:0,closed:0,batches:[]};
  let pending=false;
  const scope={signal:ab.signal,check:()=>{},chatId:'test',rev:42,
    lab:{budget,timerOnly,opened(){log.opened++;},closed(){log.closed++;},
      assembly:{
        placed(){log.count++;},
        request(){assert.ok(!pending);pending=true;log.requests++;},
        join(){assert.ok(pending);log.joins++;},
        resumed(){assert.ok(pending);pending=false;log.resumes++;}
      },
      afterYield({count,step,via}){
        assert.equal(step,log.batches.length+1);assert.ok(count>=budget&&count<=budget+31);
        assert.equal(via,timerOnly||step%8===0?'timer':'port');
        log.batches.push(count);hook?.({scope,operation,root,cp,ab,step});
      }}};
  const gate=assembly14(scope,operation,state,current,root,cp,ab.signal,42);
  if(!gate)return;
  return {gate,log,close(){
    gate.close();gate.close();
    assert.ok(!pending);assert.equal(log.requests,log.resumes);
    assert.equal(log.requests,log.batches.length);
    assert.equal(log.requests*budget+log.joins,log.batches.reduce((n,v)=>n+v,0));
    assert.equal(log.opened,1);assert.equal(log.closed,1);
  }};
}
assert.equal(make(0),undefined);
async function mixed(budget,n,m,skew,timerOnly=false){
  const ctl=make(budget,null,timerOnly),{gate,log}=ctl;
  const concurrent=[0,0],peak=[0,0];
  async function group(k,length){
    const type=k?'memories':'floors',values=range(length);
    const loaded=await gate.read(type,values,async i=>{
      peak[k]=Math.max(peak[k],++concurrent[k]);
      if(skew&&(i*7+k)%11===0)await delay(k?1:3);
      concurrent[k]--;
      return {index:i,type};
    },16);
    assert.deepEqual(loaded,values.map(index=>({index,type})));
  }
  try{
    await Promise.all([group(0,n),group(1,m)]);
    gate.verify();
    assert.equal(log.count,n+m);
    const tail=n+m-log.batches.reduce((a,b)=>a+b,0);
    assert.ok(tail>=0&&tail<budget);
    assert.ok(peak.every(p=>p<=16)&&concurrent.every(p=>p===0));
    if(!skew&&n>=budget+31&&m>=budget+31)assert.equal(log.batches[0],budget+31);
    ctl.close();
    return {name:'ordered',budget,n,m,skew,timerOnly,peak,tail,...log};
  }finally{ctl.close();}
}
for(const budget of [1,8,64,128,256]){
  for(const [n,m,late] of [[350,333,false],[350,333,true],[3,420,true],[410,0,false],[0,247,true],[0,0,false]]){
    results.push(await mixed(budget,n,m,late,budget===8));
  }
}
// One low index finishes last. An earlier record can reject even after
// another worker has raised a higher-index error and stopped dispatch.
for(const kind of ['floors','memories','both'])for(const low of [0,2,16,39]){
  const ctl=make(5),{gate}=ctl;
  const order=[];
  async function load(k,i){
    if(kind===k||kind==='both'){
      if(i===low){await delay(k==='floors'?8:5);order.push(k+i);throw failure(k+'-'+i);}
      if(i===low+4){order.push(k+i);throw failure(k+'-'+i);}
    }
    return {i};
  }
  try{
    const names=['floors','memories'];
    const pair=await Promise.allSettled(names.map(k=>gate.read(k,range(99),i=>load(k,i),16)));
    for(const [index,k] of names.entries()){
      if(kind===k||kind==='both'){
        assert.ok(order.indexOf(k+(low+4))<order.indexOf(k+low));
        assert.equal(pair[index].reason.code,k+'-'+low);
      }else assert.equal(pair[index].value.length,99);
    }
    const winner=pair.find(x=>x.status==='rejected').reason.code;
    assert.equal(winner,(kind==='memories'?'memories':'floors')+'-'+low);
    results.push({name:'read order',kind,low,winner,order});
  }finally{ctl.close();}
}
for(const [name,hook] of Object.entries({
  abort:({ab})=>ab.abort(),signal:({scope})=>scope.signal=new AbortController().signal,
  revision:({scope})=>scope.rev++,identity:({operation})=>operation.identity={chatId:'test'},
  disabled:({operation})=>operation.disabled=true,root:({root})=>root.headCheckpointId='other',
  checkpoint:({cp})=>cp.id='other',witness:({cp})=>cp.sourceSnapshotFingerprint='new'
})){
  const ctl=make(64,e=>{if(e.step===2)hook(e);});
  const pair=await Promise.allSettled(['floors','memories'].map(k=>ctl.gate.read(k,range(350),async i=>({i}),16)));
  assert.ok(pair.every(x=>x.status==='rejected'&&x.reason.code==='V3_STALE'));
  assert.equal(ctl.log.requests,2);
  ctl.close();
  results.push({name:'stale',change:name,...ctl.log});
}
const bad=make(64,({ab})=>ab.abort());
try{
  const outcomes=await Promise.allSettled([
    bad.gate.read('floors',range(500),async i=>{if(i===0)await delay(8);return {i};},16),
    bad.gate.read('memories',range(500),async i=>({i}),16),
    mixed(128,420,410,true)]);
  assert.ok(outcomes.slice(0,2).every(x=>x.reason.code==='V3_STALE'));
  assert.equal(outcomes[2].value.count,830);assert.equal(bad.log.requests,1);
  results.push({name:'independent calls',other:outcomes[2].value.count,cancelled:bad.log.count});
}finally{bad.close();}
writeFileSync(out,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
console.log('ordered 30, delayed errors 12, stale 8, isolation 1, total',results.length);
