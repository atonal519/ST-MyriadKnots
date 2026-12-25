// Inject changes at all four requested boundaries. Only synthetic in-memory TT.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {A,B,C,context,device,graph,runtime,uuid} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {addMessage} from './series5.mjs';
const [path,out,mode='all']=process.argv.slice(2);
const reference=JSON.parse(readFileSync('measurements-round11.json'));
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const runs=[];
async function scenario(platform,n,limit,target,name){
  const input=JSON.parse(readFileSync(join(path,'base-'+n+'.json')));
  const ref=reference.checks.find(x=>x.n===n&&x.add===5);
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
    body:(raw,f)=>{
      const index=f.getReachable().floors[2].hostLocator.messageIndex;
      const m=raw.chat[index];
      assert.equal(m.is_user,false);
      m.mes+='edited';
      if(m.swipes)m.swipes[m.swipe_id??0]=m.mes;
    },
    swipe:raw=>{raw.chat[18].swipe_id=(raw.chat[18].swipe_id+1)%3;},
    anchor:raw=>{raw.chat[5].send_date='new witness';},
    exclude:raw=>{raw.chat[4].extra.qianqianjie_memory_excluded=true;},
    append:raw=>{addMessage(raw,n+6);},
    marker:raw=>{raw.chat[6].extra.qianqianjie_floor=structuredClone(raw.chat[4].extra.qianqianjie_floor);}
  };
  
  const raw=rawInput(),d=seed(platform),client=d.client;
  const other=name==='external',preserve=name==='append'&&target==='tail';
  let fired=false,roots=0,read=0,active=true,peer,closed=0,stopReads=false;
  d.client={...client,
    async put(c,key,...args){
      if(key==='v3-root')roots++;
      return client.put(c,key,...args);
    },
    async get(c,key,...args){
      if(active&&key==='v3-root'){
        read++;
        if(name==='duringRead'&&!fired){fired=true;raw.chat=structuredClone(raw.chat);}
      }
      return client.get(c,key,...args);
    }};
  const {foundation:f}=runtime(d,raw,4000000);
  const l=[],scans=[],steps=[],retry=[],checks=[];
  const mark=k=>l.push(k);
  try{
    active=false;
    assert.equal((await f.start()).status,'ready');
    assert.equal(d.io.writes+d.io.deletes,0);
    const orig=f.getReachable(),head=orig.root.headCheckpointId;
    for(let i=1;i<=5;i++)addMessage(raw,n+i);
    active=true;
    globalThis.__bench11={enabled:true,sha:0,report:x=>scans.push(x.hits)};
    globalThis.__lab13={limit:128,budget:128,opened:k=>l.push('open.'+k)};
    globalThis.__lab15={edge:mark,stable(){},indexStats(){},keep(){},scanTurn(){},path:mark,projection(){mark('projected');}};
    globalThis.__lab16={limit,timerOnly:name==='timerCancel'||other,
      node(k,step){
        steps.push(k);
        if(fired||name==='duringRead')return;
        assert.equal(f.getReachable().root.headCheckpointId,head);
        assert.equal(f.getReachable().floors.length,n);
        assert.equal(roots,0);
        if(k!==target)return;
        if(name==='timerCancel'){
          // The pending yield has been requested but its callback cannot yet have run.
          queueMicrotask(()=>{fired=true;f.invalidate();});
          return;
        }
        fired=true;
        if(other){
          peer=client.put('chat-'+B,'v3-root',structuredClone(orig.root),orig.rootRevision);
          peer.catch(()=>{});
        }else edits[name](raw,f);
      },
      closed(){closed++;}};
    const result=await f.reconcile('messageSent');
    active=false;
    if(peer)await peer;
    assert.ok(fired,target+'/'+name+' did not fire');
    assert.equal(closed,1);
    assert.equal(roots,0);
    assert.equal(d.io.writes,other?1:0);
    assert.equal(d.io.deletes,0);
    assert.equal(f.getActivityState().busy,false);
    assert.ok(['stale','idle','disabled'].includes(result.status),target+' returned '+result.status);
    assert.deepEqual(scans,[0]);
    for(const key of ['projectCall','prefixMaps','projected','indexes','capturing','validating','prepare','open.prepare','open.pre','open.assembly','open.store'])
      assert.ok(!l.includes(key),target+' reached '+key);
    if(target==='beforeFirst')assert.ok(!l.includes('validated')&&!steps.includes('pending'));
    if(target==='pending')assert.ok(!steps.includes('verified'));
    if(target==='verified')assert.ok(l.includes('b0.ok')&&steps.includes('verified'));
    if(target==='tail')assert.ok(l.includes('created')&&l.includes('afterLoop')&&!l.includes('tail.ok'));
    if(name==='duringRead')assert.ok(l.includes('b0.posthost'));
    if(other)assert.ok(read>0);
    const reader=d.cold(),prior=await graph(reader,rawInput());
    assert.equal(prior.status,'ready');assert.equal(prior.root.headCheckpointId,head);
    assert.equal(prior.rootRevision,orig.rootRevision+Number(other));
    assert.equal(reader.io.writes+reader.io.deletes,0);
    if(!other)assert.equal(digest(prior),input.base);
    else assert.equal(digest(prior.root),digest(orig.root));
    delete globalThis.__lab15;
    globalThis.__lab16={limit,turn:(index,count,via)=>checks.push([index,count,via])};
    globalThis.__lab13={limit:128,budget:128,opened:k=>retry.push(k)};
    // Re-enter through reconcile. Never automatically resume a cancelled operation.
    // The tail-append case deliberately keeps its new input and uses the same runtime.
    const reset=preserve?raw:rawInput(),restart=preserve?d:d.cold();
    restart.batchSize=16;
    if(!preserve)for(let i=1;i<=5;i++)addMessage(reset,n+i);
    const fresh=preserve?f:runtime(restart,reset,4000000).foundation;
    const next=await fresh.reconcile('messageSent',{verifyRoot:true});
    assert.equal(next.status,'ready',name+' retry '+next.status);
    assert.equal(scans[1],0,'first scan on retry must be fresh');
    assert.equal(checks.length,Math.ceil(n/limit)-1);
    assert.deepEqual(retry,phases);
    const cold=restart.cold(),g=await graph(cold,reset);
    assert.equal(g.status,'ready');assert.equal(g.floors.length,n+(preserve?6:5));
    assert.equal(g.rootRevision,prior.rootRevision+1);assert.equal(cold.io.writes+cold.io.deletes,0);
    if(!preserve){
      assert.equal(digest(g.root),ref.root);assert.equal(digest(g.checkpoint),ref.checkpoint);
    }
    const item={platform,n,limit,target,name,state:result.status,closed,priorRoot:true,ownWrites:0,
      beforeProjection:true,read,peer:Number(other),last:l.at(-1),scans,verifiedTurns:checks.length,
      retry,keptAppend:preserve,recovered:true};
    runs.push(item);
    console.log(platform,n,limit,target,name,result.status,read,checks.length);
  }finally{
    delete globalThis.__bench11;delete globalThis.__lab13;delete globalThis.__lab15;delete globalThis.__lab16;
  }
}
assert.ok(['probe','all'].includes(mode));
for(const platform of mode==='probe'?['Android']:['Android','Windows']){
  const nodes=[['beforeFirst','cancel'],['pending','timerCancel'],['verified','body'],['tail','append']];
  for(const limit of mode==='probe'?[64]:[64,128,256])
    for(const [target,name] of nodes)await scenario(platform,mode==='probe'?180:500,limit,target,name);
  for(const name of ['switch','host','replace','revision','anchor','swipe','marker','exclude','external','duringRead'])
    await scenario(platform,180,64,'pending',name);
}
writeFileSync(out,JSON.stringify(runs,null,2)+'\n',{flag:'wx'});
