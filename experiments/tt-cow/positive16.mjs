// Positive controls for paths absent from the append-only timing set.
// Use cases15 under loader15 and compare with loader16; compare independent cold reads.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {A,B,C,NOW,context,device,graph,runtime,uuid} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {addMessage} from './series5.mjs';
import {createMigrationDescriptor} from '../../src/v3/migration-prefix.js';
const [base,out,control,...only]=process.argv.slice(2);
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const previous=control==='baseline'?null:JSON.parse(readFileSync(control));
const results=[];
function compare(previous,next){
  let locator=0,seq=0,predecessor=0,any=0,newFloors=0;
  const byId=new Map(previous.map(f=>[f.id,f]));
  for(const f of next){
    const old=byId.get(f.id);
    if(!old){newFloors++;continue;}
    const moved=['messageIndex','swipeId','selectedSwipeIndex'].some(k=>old.hostLocator[k]!==f.hostLocator[k]);
    const renumbered=f.assistantSeq!==old.assistantSeq;
    const linked=f.predecessorFloorId!==old.predecessorFloorId;
    locator+=+moved;seq+=+renumbered;predecessor+=+linked;any+=+(moved||renumbered||linked);
  }
  return {locator,seq,predecessor,any,newFloors};
}
async function scenario(platform,name){
  simulateSelection(platform);
  let d,raw;
  if(name==='state'){
    const dir=dirname(out);
    const proof=JSON.parse(readFileSync(join(dir,'states.json'))).find(x=>x.platform===platform);
    const input=JSON.parse(readFileSync(join(dir,'state-'+platform+'.json')));
    assert.equal(digest(input),proof.hash);
    d=device('split',new Map(input.files),'runsHot');d.batchSize=16;
    raw=context(A,input.id,input.chat);raw.chatMetadata=input.meta;
    assert.equal(digest(await graph(d.cold(),raw)),proof.cold);
  }else{
    assert.ok(inheritChat(A,B));
    const input=JSON.parse(readFileSync(join(base,'base-12.json')));
    d=device('split',new Map(input.files),'runsHot');d.batchSize=16;
    raw=context(B,input.chatId,structuredClone(input.chat));raw.chatMetadata=structuredClone(input.meta);
    if(name==='frozen'){
      const {store}=runtime(d,raw,8000000);
      const root=await store.readReachable({mode:'full'});
      const descriptor=createMigrationDescriptor({id:uuid(51001),chatId:B,source:{chatId:C,
        hostChatId:'fixture-prior',characterLocator:'test.png',personaLocator:'test-user.png'},reachable:root,createdAt:NOW});
      assert.equal((await store.putRecord(descriptor)).status,'saved');
      const commit=await store.commitRoot({...root.root,migrationDescriptorId:descriptor.id},root.rootRevision);
      assert.equal(commit.status,'saved');
      raw.chat=[{is_user:true,mes:'新档合成开场',send_date:'fresh'}];
    }
  }
  const {foundation:f}=runtime(d,raw,4000000);
  assert.equal((await f.start()).status,'ready',name+' start');
  const before=f.getReachable();
  if(name==='move')raw.chat.unshift({is_user:true,mes:'仅改变定位',send_date:'move'});
  if(name==='insert'){
    const pos=before.floors[2].hostLocator.messageIndex;
    raw.chat.splice(pos,0,{is_user:false,is_system:false,mes:'新增中间楼',swipes:['新增中间楼'],swipe_id:0},
      {is_user:true,mes:'新增后续',send_date:'insert'});
  }
  if(name==='frozen'||name==='state')for(let i=0;i<5;i++)addMessage(raw,100+i);
  let refs,project,start,since,inside=false;
  const paths=[],durations={};
  globalThis.__bench11={begin:performance.now(),enabled:true,sha:0};
  globalThis.__lab13={limit:4,budget:8};
  const turns=[],skips=[];
  globalThis.__lab16={limit:4,turn:(i,c,via)=>turns.push([i,c,via]),skip:k=>skips.push(k)};
  globalThis.__lab15={
    edge(k){
      if(k==='initialScan')inside=true;
      if(!inside)return;
      if(k==='afterLoop'&&paths.length)paths.at(-1).ms=performance.now()-start;
      if(k==='replay')since=performance.now();
      if(k==='prefixReturn')durations.replayWindow=performance.now()-since;
      if(k==='prepare')inside=false;
    },
    scanTurn(){},stable(){},indexStats(){},
    path(kind,index){
      if(!inside)return;
      const t=performance.now();
      if(paths.length)paths.at(-1).ms=t-start;
      paths.push({kind,index});start=t;
    },
    keep(aligned,floors,same){if(inside)refs={aligned,floors,same};},
    projection(memories,deltas,entities,baseline,state){if(inside)project={memories,deltas,entities,baseline,state};}
  };
  try{
    const state=await f.reconcile('messageSent');
    assert.equal(state.status,'ready',name+' reconcile');
    const reader=d.cold(),g=await graph(reader,raw);
    assert.equal(reader.io.writes+reader.io.deletes,0);assert.equal(g.status,'ready');
    assert.equal(g.rootRevision,before.rootRevision+1);
    const changed=compare(before.floors,g.floors);
    const output={platform,name,changed,root:digest(g.root),checkpoint:digest(g.checkpoint),cold:digest(g),revision:g.rootRevision};
    if(name==='move')assert.deepEqual(changed,{locator:12,predecessor:0,seq:0,any:12,newFloors:0});
    if(name==='insert')assert.deepEqual(changed,{locator:10,predecessor:1,seq:10,any:10,newFloors:1});
    if(name==='frozen')assert.equal(g.migrationDescriptor.frozenFloorIds.length,12);
    if(name==='state')assert.ok(g.currentStates.length>0&&g.stateDeltas.length>0);
    if(previous){
      assert.deepEqual(output,previous.find(x=>x.platform===platform&&x.name===name));
      assert.ok(refs&&paths.length&&project);
      assert.deepEqual(compare(refs.aligned.filter(Boolean),refs.floors),changed);
      const counts={};
      for(const [i,p] of paths.entries()){
        const length=(paths[i+1]?.index??refs.floors.length)-p.index;
        assert.ok(length>0&&p.ms>=0);
        counts[p.kind]=(counts[p.kind]??0)+length;
        for(let j=p.index;j<p.index+length;j++){
          if(p.kind==='frozen')assert.equal(refs.floors[j],refs.aligned[j]);
          if(p.kind==='validated')assert.notEqual(refs.floors[j],refs.aligned[j]);
        }
      }
      if(name==='frozen')assert.deepEqual(counts,{frozen:12,created:5});
      if(name==='state')assert.ok(project.state&&project.entities>0&&project.deltas>0);
      if(name==='frozen'){
        assert.deepEqual(skips,['witness']);
        assert.deepEqual(turns,[]);
      }else{
        assert.deepEqual(skips,[]);
        const expected=name==='state'?[4]:[4,8];
        assert.deepEqual(turns,expected.map(c=>[c+Number(name==='insert'),c,'port']));
      }
      Object.assign(output,{counts,project,durations,paths,turns,skips});
    }
    results.push(output);
    console.log(platform,name,JSON.stringify(changed),JSON.stringify(project??null));
  }finally{delete globalThis.__lab16;delete globalThis.__lab15;delete globalThis.__lab13;delete globalThis.__bench11;}
}
for(const platform of ['Android','Windows'])for(const name of (only.length?only:['move','insert','frozen','state']))await scenario(platform,name);
writeFileSync(out,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
