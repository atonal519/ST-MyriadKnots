// Record logical TT mutations, before checkpoint compression, for deterministic replay.
// This is a local synthetic capture. No real TT profile is opened.
import {createHash} from 'node:crypto';
import {writeFileSync,appendFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {device,seed,branch,A,B,graph,runtime,uuid,NOW} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {prepareImage} from './compact.mjs';
import {addMessage} from './series5.mjs';
import {createV3MemoryRuntime} from '../../src/v3/memory-runtime.js';
import {selectChat,inheritChat} from '../../src/solo-target.js';

export const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const diskSig=files=>digest([...files].map(([k,v])=>[k,digest(v)]).sort());
const [out,scenario,count,steps]=process.argv.slice(2);
const n=Number(count), k=Number(steps);
const line=data=>appendFileSync(out,JSON.stringify(data)+'\n');
const saveRaw=r=>({chat:r.chat,chatId:r.chatId,chatMetadata:r.chatMetadata});
function record(store) {
  function wrap(s,direct=false) {
    const logged={...s};
    for(const name of ['insert','setJson','deleteJson'])if(s[name])logged[name]=(...args)=>{
      line({op:direct?'direct':name,entry:args[0]});
      return s[name](...args);
    };
    return logged;
  }
  return {...wrap(store),direct:wrap(store.direct,true)};
}
function densePacket(options,i) {
  const {payload}=JSON.parse(options.taskMessages[0].content);
  return {subjects:payload.trackedSubjects.filter(x=>!x.reviewOnly).map(s=>({
    subject:s.name,situational:Array.from({length:5},(_,j)=>({
      text:'已核对第'+i+'楼的第'+(j+1)+'项档案，待下次交接。',reason:'本楼明确说明已完成登记',visibility:'private'
    }))
  }))};
}
async function main() {
  simulateSelection('Windows');
  const old=device(false),a=await seed(old,n);
  const source=(await prepareImage(old.files,a,'split')).files;
  writeFileSync(out,JSON.stringify({start:true,scenario,n,k,a:saveRaw(a),source:[...source],old:[...old.files].map(([path,v])=>[path,Buffer.byteLength(JSON.stringify(v))])})+'\n');
  const d=device('split',structuredClone(source),'segments',record);
  const t=performance.now();
  const mark=(stage,i)=>line({stage,i});
  let b;
  function done(i,extra={}) {
    const events=d.events.splice(0);
    const data={end:i,count:events.at(-1)?.count,parts:events.flatMap(e=>e.changed),cp:events.length,
      marker:Buffer.byteLength(JSON.stringify(b.chatMetadata)),...extra};
    line(data);
    if(!i||i%16===0||data.parts.length||scenario!=='chain')console.log(JSON.stringify({...data,child:undefined,sec:Math.round((performance.now()-t)/1000)}));
  }
  mark('fork',0);
  b=await branch(d,a,B);assert.ok(inheritChat(A,B));
  done(0,{child:saveRaw(b),sig:diskSig(d.files)});
  const dev=device('split',d.files,'segments',record);
  const {foundation,store,hostAdapter}=runtime(dev,b,4000000);
  assert.equal((await foundation.start()).status,'ready');
  let pos=700000,round=0;
  const memory=scenario==='chain'?null:createV3MemoryRuntime({foundationRuntime:foundation,store,hostAdapter,
    automationSettings:()=>({enabled:false,batchSize:1}),newUuid:()=>uuid(++pos),now:()=>new Date(NOW),
    logger:{warn:console.warn},generateAnalysisTask:async o=>({jsonData:densePacket(o,round)}),
    generateUtilityTask:async()=>({jsonData:{summary:'甲乙丙丁逐项复核，登记资料并交接。',people:[...'甲乙丙丁'].map(name=>({name,presence:'present'})),actions:[{actor:'甲',targets:['乙','丙','丁'],action:'交接档案',completion:'completed'}]}})});
  if(memory)await memory.start();
  let total=n;
  const finish=(i,extra={})=>{d.events.push(...dev.events.splice(0));done(i,extra);};
  for(let i=1;i<=k;i++){
    const next=scenario==='large'?(Math.floor(total/128)+1)*128:total+1;
    mark('append',i);
    for(let j=total+1;j<=next;j++) {
      addMessage(b,j);
      if(scenario==='dense') {
        const ai=b.chat.at(-2);
        ai.mes+='甲向乙、丙、丁交接档案，四人逐项核对了五件材料。';ai.swipes=[ai.mes];
      }
    }
    await foundation.reconcile('messageSent');
    const g=foundation.getReachable();
    assert.equal(g.floors.length,next);
    finish(i,{from:total,to:next});total=next;
    if(scenario==='dense') {
      round=i;mark('extract',i);
      await memory.extractFloor(g.floors.at(-1).id);
      const after=foundation.getReachable();
      assert.equal(after.floorMemories.length,total);
      assert.equal(after.stateDeltas.length,i);
      const last=after.stateDeltas.at(-1);
      assert.ok(last.subjectSnapshots.length===4 && last.subjectSnapshots.every(s=>s.situational.length>=5));
      finish(i,{deltas:after.stateDeltas.length,subjects:last.subjectSnapshots.length,
        situations:last.subjectSnapshots.reduce((a,s)=>a+s.situational.length,0)});
    }
  }
  if(scenario==='large'||scenario==='mini'){
    const at=Math.min(1982,Math.ceil(n/2));
    for(let i=1;i<=(scenario==='mini'?2:12);i++){
      mark('revise',i);
      const g=foundation.getReachable(), text='同一楼第'+i+'次人工修订。';
      await memory.editSummary(g.floors[at-1].id,text,'补充说明');
      const after=foundation.getReachable();
      assert.equal(after.floorMemories.find(x=>x.floorId===g.floors[at-1].id)?.summary.userText,text);
      finish(i,{at});
    }
  }
  const final=await graph(dev.cold(),b);
  assert.ok(final.status==='ready' && final.floors.length===total);
  const end={complete:true,final:saveRaw(b),expected:digest(final),sig:diskSig(dev.files),writes:d.io.writes+dev.io.writes};
  line(end);console.log('recorded',scenario,total,end.writes,end.expected);
}
if(process.argv[1]?.endsWith('capture6.mjs'))await main();
