// Adversarial schedules against synthetic TT only. No live extension store.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {A,B,C,context,device,graph,runtime,uuid} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {addMessage} from './series5.mjs';
import {validatePreparedFoundation} from '../../src/v3/foundation-runtime.js';
import {validateCseGraph} from '../../src/v3/cse-schema.js';
import {validate13,take13} from './schedule13.mjs';
const [path,out,mode='short']=process.argv.slice(2);
assert.ok(['short','mid'].includes(mode));
const mid=mode==='mid',n=mid?180:12,limit=mid?128:4,budget=mid?128:8;
const input=JSON.parse(readFileSync(join(path,'base-'+n+'.json')));
const ref=JSON.parse(readFileSync('measurements-round11.json')).checks.find(x=>x.n===n&&x.add===5);
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const results={interrupted:[],success:[],validation:[]};
function rawInput(){
  const raw=context(B,input.chatId,structuredClone(input.chat));raw.chatMetadata=structuredClone(input.meta);
  return raw;
}
function seed(platform){
  simulateSelection(platform);assert.ok(inheritChat(A,B));
  const d=device('split',new Map(input.files),'runsHot');d.batchSize=16;
  return d;
}
const phases=['prepare','pre','assembly','store'];
const edits={
  queuedCancel:null,
  cancel:(raw,f)=>f.invalidate(),
  switch:raw=>{raw.chatMetadata.qianqianjie.chatId=C;},
  host:raw=>{raw.chatId+='-changed';},
  replace:raw=>{raw.chat=structuredClone(raw.chat);},
  revision:(raw,f)=>{const g=f.getReachable();assert.ok(f.adoptReachable({...g,rootRevision:g.rootRevision+1}));},
  body:raw=>{raw.chat[4].mes+='edited';if(raw.chat[4].swipes)raw.chat[4].swipes[0]='edited';},
  swipe:raw=>{raw.chat[18].swipe_id=(raw.chat[18].swipe_id+1)%3;},
  anchor:raw=>{raw.chat[5].send_date='new witness';},
  exclude:raw=>{raw.chat[4].extra.qianqianjie_memory_excluded=true;},
  append:raw=>{addMessage(raw,n+6);},
  marker:raw=>{raw.chat[6].extra.qianqianjie_floor=structuredClone(raw.chat[4].extra.qianqianjie_floor);}
};
async function scenario(platform,name,target){
  const d=seed(platform),raw=rawInput(),client=d.client;
  let roots=0,rejected=0,reread=0,calls=0,completed=0,open=null,fired=false,normalTask=false;
  const phasesSeen=[],post=[],initial=[],completedBatches=[];
  let conflicting=false,conflictRead=false,lastCount=-1,other;
  d.client={...client,
    async get(c,key,...args){
      if(key==='v3-root'&&conflicting){reread++;conflictRead=true;}
      return client.get(c,key,...args);
    },
    async put(c,key,value,...args){
      if(key!=='v3-root')return client.put(c,key,value,...args);
      assert.equal(open,null,'root published during validation');
      assert.equal(phasesSeen.at(-1),'store');
      assert.equal(completed,phasesSeen.length);
      assert.equal(c,'chat-'+B);
      roots++;
      if(other)await other;
      if(name==='winner'&&roots===1){
        // Competing writer seals the same independently checked records just before CAS.
        await client.put(c,key,structuredClone(value),...args);
      }
      try{return await client.put(c,key,value,...args);}
      catch(e){if(e.status===409){rejected++;conflicting=true;}throw e;}
    }};
  const {foundation:f}=runtime(d,raw,4000000);
  globalThis.__bench11={enabled:true,sha:0};
  try{
    assert.equal((await f.start()).status,'ready');
    const previous=f.getReachable();
    for(let i=1;i<=5;i++)addMessage(raw,input.n+i);
    const watch={
      limit,budget,timerOnly:['timer','queuedCancel'].includes(name),
      opened(k){
        assert.equal(open,null);open=k;phasesSeen.push(k);
        if(name==='queuedCancel'&&k===target)setTimeout(()=>{
          if(open===target){fired=true;f.invalidate();}
        },0);
        if(k==='prepare'&&phasesSeen.length===1)setTimeout(()=>{normalTask=true;},0);
      },
      closed(k){assert.equal(k,open);open=null;completed++;},
      afterYield(row){
        const {phase,kind,start,end,via}=row;
        assert.equal(open,phase);
        if(name==='timer')assert.equal(via,'timer');
        if(name==='normal'){
          assert.equal(via,row.step%8?'port':'timer');
          initial.push(via);
        }
        calls++;
        if(phase==='assembly')completedBatches.push(row.count);
        if(fired){post.push([phase,kind,start]);return;}
        assert.equal(roots,0);
        assert.equal(f.getReachable().root.headCheckpointId,previous.root.headCheckpointId);
        if(name==='queuedCancel'||phase!==target)return;
        if(phase==='assembly'){
          assert.equal(kind,'pair');assert.equal(row.count,mid?159:29);
          if(mid&&row.step===1)return;
          assert.equal(row.step,mid?2:1);
        }else{
          if(kind!=='floors'||start!==4)return;
          assert.equal(end,8);
        }
        fired=true;lastCount=calls;
        if(name==='rebase'){
          other=client.put('chat-'+B,'v3-root',structuredClone(previous.root),previous.rootRevision);
          other.catch(()=>{});
        }
        edits[name]?.(raw,f);
      }
    };
    globalThis.__lab13=watch;
    const result=await f.reconcile('messageSent');
    assert.ok(fired,name+' '+target);
    assert.equal(open,null);assert.equal(completed,phasesSeen.length);
    assert.equal(f.getActivityState().busy,false);
    const reader=d.cold(),cold=await graph(reader,rawInput());
    assert.equal(cold.status,'ready');assert.equal(reader.io.writes+reader.io.deletes,0);
    assert.equal(cold.root.chatId,B);
    if(name in edits){
      assert.equal(roots,0);assert.equal(digest(cold),input.base);
      assert.ok(!['ready','running'].includes(result.status),name+' status '+result.status);
      if(['cancel','switch','host','revision','replace'].includes(name))assert.equal(calls,lastCount);
      // A content-only change may reach storage validation before the existing
      // final full input check. No CAS or publication is allowed in either case.
      assert.ok(post.every(([phase])=>phase===target||(target==='assembly'&&phase==='store')));
      if(['cancel','switch','host','revision','replace','queuedCancel'].includes(name))assert.ok(!post.length||name==='queuedCancel');
      if(mid)assert.deepEqual(completedBatches,name==='queuedCancel'?[159]:[159,159]);
      const old={platform,name,target,status:result.status,calls,rootWrites:roots,oldGraph:true,phasesSeen,completedBatches};
      // Retry on an independent reader. No stale task may resume or donate results.
      delete globalThis.__lab13;
      const reset=rawInput();for(let i=1;i<=5;i++)addMessage(reset,input.n+i);
      const restart=d.cold();restart.batchSize=16;
      const {foundation:next}=runtime(restart,reset,4000000);
      const retry=[];globalThis.__lab13={limit,budget,opened:k=>retry.push(k)};
      const ready=await next.start();
      assert.equal(ready.status,'ready','retry '+name+' '+target);
      const recovered=await graph(restart.cold(),reset);
      assert.equal(recovered.status,'ready');assert.equal(recovered.floors.length,n+5);
      assert.equal(digest(recovered.root),ref.root);
      assert.equal(digest(recovered.checkpoint),ref.checkpoint);
      assert.deepEqual(retry.slice(-4),phases);
      old.retry=retry;old.recovered=true;results.interrupted.push(old);
    }else{
      assert.equal(result.status,'ready');
      assert.equal(roots,name==='rebase'?2:1);
      assert.equal(cold.rootRevision,previous.rootRevision+roots);
      assert.equal(digest(cold.root),ref.root);assert.equal(digest(cold.checkpoint),ref.checkpoint);
      assert.equal(cold.floors.length,n+5);
      assert.deepEqual(phasesSeen.slice(0,4),phases);
      if(name==='winner'||name==='rebase'){
        if(name==='rebase')assert.deepEqual(phasesSeen,[...phases,...phases]);
        assert.equal(rejected,1);assert.ok(reread>0&&conflictRead);
        assert.equal(f.getReachable().rootRevision,cold.rootRevision);
        assert.equal(digest(f.getReachable().root),digest(cold.root));
      }else{
        assert.equal(digest(cold),ref.graph);assert.equal(rejected,0);
        if(name==='normal'){
          // Each of the four phases owns its own queue and restarts at turn 1.
          assert.ok(initial.includes('port'));
          assert.equal(initial.includes('timer'),!mid);
        }
      }
      assert.ok(normalTask);
      results.success.push({platform,name,phasesSeen,calls,roots,rejected,reread,revision:cold.rootRevision,completedBatches});
    }
  }finally{delete globalThis.__lab13;delete globalThis.__bench11;}
}
async function directed(platform){
  const d=seed(platform),g=await graph(d,rawInput());assert.equal(digest(g),input.base);
  const base={...g,indexKeys:Object.values(g.root.indexManifest).flat()};
  const run=async(x,{phase='store',abort=false,limit=4}={})=>{
    const controller=new AbortController();
    let turns=0,closed=0;
    const scope={limit,chatId:B,checkpointId:x.checkpoint.id,wanted:x.checkpoint.sourceSnapshotFingerprint,
      signal:controller.signal,check(){controller.signal.throwIfAborted();},
      lab:{closed(){closed++;},afterYield(row){turns++;if(abort&&turns===1)controller.abort();}}};
    const pending=validate13(phase,scope,phase==='prepare'?validatePreparedFoundation:validateCseGraph,x);
    try{return await pending;}
    finally{
      assert.equal(take13(x),undefined);assert.equal(closed,1);
      if(abort)assert.equal(turns,1);
    }
  };
  const logs=results.validation;
  const body='V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID';
  for(const [name,mutate,code] of [
    ['bad earlier digest then malformed locator',x=>{x.floors[0].content.canonicalContent+='!';x.floors[1].hostLocator.messageIndex=-1;},body],
    ['early structure then digest',x=>{x.floors[1].hostLocator.messageIndex=-1;x.floors[3].content.canonicalContent+='!';},'V3_FLOOR_INVALID'],
    ['bad owner across slices',x=>{x.floors[4].chatId=C;x.floors[9].content.canonicalContent+='!';},'V3_FLOOR_INVALID'],
    ['changed predecessor',x=>{x.floors[4].predecessorFloorId=x.floors[0].id;},'V3_GRAPH_FLOOR_ORDER_INVALID'],
    ['bad memory ref',x=>{x.checkpoint.producedRefs.floorMemories[0]=uuid(778832);},'V3_MEMORY_GRAPH_MEMORY_LIST_INVALID'],
    ['copied declared digest',x=>{x.floors[6].content.canonicalFingerprint=x.floors[5].content.canonicalFingerprint;},body],
    ['storage independent reread',x=>{x.floors[11].content.canonicalContent+='!';},body]
  ]){
    for(const limit of [2,4,8]){
      const x=structuredClone(base);
      assert.ok((await run(x,{phase:'prepare',limit})).referencesValid);
      assert.ok((await run(x,{phase:'pre',limit})).referencesValid);
      mutate(x);
      await assert.rejects(run(x,{limit}),{code},name);
    }
    logs.push({platform,name,code,limits:[2,4,8]});
  }
  const x=structuredClone(base),y=structuredClone(base);
  const pair=await Promise.allSettled([run(x,{abort:true}),run(y)]);
  assert.equal(pair[0].reason.name,'AbortError');assert.equal(pair[1].status,'fulfilled');
  assert.ok((await run(x)).schemaValid);
  logs.push({platform,name:'abort interleaved with second call, then retry'});
  assert.equal(d.io.writes+d.io.deletes,0);
}
for(const platform of ['Windows','Android']){
  for(const name of ['normal','timer','winner','rebase'])await scenario(platform,name,'assembly');
  for(const phase of (mid?['assembly']:phases))for(const name of Object.keys(edits)){
    console.log('check',platform,phase,name);await scenario(platform,name,phase);
  }
  if(!mid)await directed(platform);
}
writeFileSync(out,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
console.log('verified',results.interrupted.length,results.success.length,results.validation.length);
