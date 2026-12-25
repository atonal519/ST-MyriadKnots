// Differential validation of candidate invalidation and actual in-flight changes.
// No host file is opened by this runner. All messages and devices are synthetic.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {A,B,C,context,device,runtime,graph,uuid} from './fixture.mjs';
import {addMessage} from './series5.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {scanAssistantCandidates,foundationInputSnapshot} from '../../src/v3/foundation-domain.js';
import {scan11,release} from './prefix11.mjs';

assert.equal(process.env.LAB11_COMPARE,'1');
const [dir,output]=process.argv.slice(2);
const base=JSON.parse(readFileSync(join(dir,'base-12.json')));
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const data={scanner:[],operations:[],stress:[]};
const ai=i=>({is_user:false,is_system:false,mes:'reply '+i,swipes:['reply '+i,'second '+i],swipe_id:0,extra:{}});
const user=i=>({is_user:true,is_system:false,mes:'user '+i,send_date:'stamp-'+i,extra:{}});
const make=()=>({
  chat:Array.from({length:8},(_,i)=>[ai(i),user(i)]).flat(),
  op:{controller:new AbortController()},identity:{hostChatId:'B',characterLocator:'role',personaLocator:'reader'},
  cache:{root:{chatId:B,narrativeGeneration:uuid(900)},floors:[]},
  options:{chatId:B,sanitizerOptions:{keepTags:'content',extraTags:''},yieldControl:async()=>{}}
});
async function checkScan(x){
  const {chat,op,cache,identity,options}=x;
  let stat;
  const expectedIssues=[],issues=[];
  const input=onContentIssue=>({...options,metrics:{},excludedEmptyMessageIndexes:new Set(),onContentIssue});
  const expected=await scanAssistantCandidates(chat,input(v=>expectedIssues.push(v)));
  const actual=await scan11(scanAssistantCandidates,chat,input(v=>issues.push(v)),op,cache,identity,true,s=>stat=s);
  assert.deepEqual(actual,expected);
  assert.deepEqual(issues,expectedIssues);
  assert.deepEqual(await foundationInputSnapshot(actual,actual.length),await foundationInputSnapshot(expected,expected.length));
  return {hits:stat.hits,reason:stat.reason,start:stat.start,total:stat.total,ref:digest(expected)};
}
const anchor=id=>({schemaVersion:1,chatId:B,floorId:uuid(id)});
const marker=(m,id)=>m.extra.qianqianjie_floor=anchor(id);
const feedback=m=>{m.extra.auto_rewrite_temporary={id:'rewrite-test',kind:'studio-feedback',sourceIndex:4};};
const changes=[
  ['unchanged',8,()=>{}],
  ['equivalent-array',8,x=>{x.chat=structuredClone(x.chat);}],
  ['old-ai',2,x=>{x.chat[4].swipes[0]='revised';}],
  ['display-body',2,x=>{x.chat[4].mes='revised';}],
  ['swipe',2,x=>{x.chat[4].swipe_id=1;}],
  ['swipe-same-text',2,x=>{x.chat[4].swipes[1]=x.chat[4].swipes[0];x.chat[4].swipe_id=1;}],
  ['exclusion',2,x=>{x.chat[4].extra.qianqianjie_memory_excluded=true;}],
  ['insert-pair',2,x=>x.chat.splice(4,0,ai(99),user(99))],
  ['delete-pair',2,x=>x.chat.splice(4,2)],
  ['insert-before-ai',2,x=>x.chat.splice(4,0,user(99))],
  ['reorder',2,x=>{[x.chat[4],x.chat[6]]=[x.chat[6],x.chat[4]];}],
  ['remove-witness',2,x=>x.chat.splice(5,1)],
  ['changed-witness',2,x=>{x.chat[5].send_date='later';}],
  ['witness-without-date',2,x=>{x.chat[5].name='changed';},x=>{delete x.chat[5].send_date;}],
  ['date-stable-name',8,x=>{x.chat[5].name='changed';}],
  ['user-text-only',8,x=>{x.chat[5].mes='other wording';}],
  ['anchor',2,x=>{delete x.chat[4].extra.qianqianjie_floor;},x=>{marker(x.chat[4],404);}],
  ['foreign-anchor',0,x=>{marker(x.chat[4],501);x.chat[4].extra.qianqianjie_floor.chatId=C;}],
  ['duplicate-anchor',0,x=>{marker(x.chat[4],501);marker(x.chat[6],501);}],
  ['invalid-anchor',0,x=>{x.chat[4].extra.qianqianjie_floor={};}],
  ['sanitizer',0,x=>{x.options.sanitizerOptions.extraTags='aside';}],
  ['generation',0,x=>{x.cache.root.narrativeGeneration=uuid(901);}],
  ['identity',0,x=>{x.identity.hostChatId='other';}],
  ['different-chat',0,x=>{x.options.chatId=C;}],
  ['migration-descriptor',0,x=>{x.cache.migrationDescriptor={id:uuid(90)};}],
  ['migration-alias',0,x=>{x.chat[4].extra.qianqianjie_migration_alias=uuid(90);}],
  ['studio-feedback',0,x=>feedback(x.chat[5])],
  ['studio-removed',0,x=>{delete x.chat[5].extra.auto_rewrite_temporary;},x=>feedback(x.chat[5])],
  ['alias-removed',0,x=>{delete x.chat[4].extra.qianqianjie_migration_alias;},x=>{x.chat[4].extra.qianqianjie_migration_alias=uuid(90);}],
  ['unknown-cleaner',0,x=>{x.options.sanitizerOptions.unknown=true;}],
  ['fresh-operation',0,x=>{x.op={controller:new AbortController()};}],
  ['release',0,x=>{release(x.op);}],
  ['raw-empty',0,x=>{x.chat[4].swipes[0]='';x.chat[4].mes='';}],
  ['append-tail',8,x=>x.chat.push(ai(100),user(100))],
  ['truncate-tail',6,x=>x.chat.splice(12)],
];
for(const [name,hits,change,setup] of changes){
  simulateSelection('Windows');
  const x=make();setup?.(x);
  assert.equal((await checkScan(x)).hits,0);change(x);
  const out=await checkScan(x);
  assert.equal(out.hits,hits,name+' '+JSON.stringify(out));
  data.scanner.push({name,...out});release(x.op);
}
{
  const x=make();
  await checkScan(x);
  const alt=Symbol.for('st.auto-rewrite-studio.runtime');
  globalThis[alt]={isRewriteOutputPending:(_,i)=>i===4};
  try{
    const result=await checkScan(x);
    assert.equal(result.hits,0);assert.equal(result.reason,'stability');
    data.scanner.push({name:'studio-pending',...result});
  }finally{delete globalThis[alt];}
}
{
  const x=make();await checkScan(x);delete globalThis.__TAURITAVERN__;
  const result=await checkScan(x);
  assert.equal(result.reason,'nonTT');assert.equal(result.hits,0);
  data.scanner.push({name:'ST-no-TT',...result});
}
{
  simulateSelection('Android');
  const x=make(),y=make();
  y.options.chatId=C;y.chat[2].swipes[0]='parallel C';
  await Promise.all([checkScan(x),checkScan(y)]);
  x.chat[3].send_date='new';y.chat[9].send_date='new';
  const [a,b]=await Promise.all([checkScan(x),checkScan(y)]);
  assert.equal(a.hits,1);assert.equal(b.hits,4);
  data.scanner.push({name:'parallel-B',...a},{name:'parallel-C',...b});
}
// Seeded, mixed consecutive edits. Every pass is deep-compared to an original scan.
let random=713218;
const next=limit=>Math.floor((random=(1664525*random+1013904223)>>>0)*limit/4294967296);
for(const platform of ['Android','Windows']){
  simulateSelection(platform);
  const x=make();
  for(let j=0;j<100;j++){
    const k=next(x.chat.length/2)*2,m=x.chat[k],u=x.chat[k+1];
    switch(next(8)){
      case 0:m.swipes[m.swipe_id]='edit '+j;break;
      case 1:m.swipe_id=1-m.swipe_id;break;
      case 2:u.send_date='new '+j;break;
      case 3:u.mes='text '+j;break;
      case 4:m.extra.qianqianjie_memory_excluded=!m.extra.qianqianjie_memory_excluded;break;
      case 5:x.chat.splice(k,0,ai(j+100),user(j+100));break;
      case 6:if(x.chat.length>6)x.chat.splice(k,2);break;
      case 7:x.options.sanitizerOptions.keepTags=j%3?'body':'content';break;
    }
    data.stress.push({platform,j,...await checkScan(x)});
  }
}
console.log('scan differential',data.scanner.length,data.stress.length);
const hooks={
  none:()=>{},
  user:raw=>{raw.chat[5].mes+=' edited';},
  ai:raw=>{raw.chat[4].mes='changed';if(raw.chat[4].swipes)raw.chat[4].swipes[0]='changed';},
  swipe:raw=>{const m=raw.chat[18];m.swipe_id=(m.swipe_id+1)%m.swipes.length;m.mes=m.swipes[m.swipe_id];},
  exclude:raw=>{raw.chat[4].extra.qianqianjie_memory_excluded=true;},
  excludeNew:raw=>{raw.chat[24].extra={...raw.chat[24].extra,qianqianjie_memory_excluded:true};},
  remove:raw=>{raw.chat.splice(4,2);},
  insert:raw=>{raw.chat.splice(4,0,ai(101),user(101));},
  witness:raw=>{raw.chat[5].send_date='changed';},
  duplicate:raw=>{raw.chat[6].extra.qianqianjie_floor=structuredClone(raw.chat[4].extra.qianqianjie_floor);},
  studio:raw=>{feedback(raw.chat[5]);},
  switch:raw=>{raw.chatMetadata.qianqianjie.chatId=C;},
};
async function operation(platform,name,phase,enabled){
  simulateSelection(platform);
  assert.ok(inheritChat(A,B));
  const d=device('split',new Map(base.files),'runsHot'),client=d.client;
  d.batchSize=16;
  const raw=context(B,base.chatId,structuredClone(base.chat));
  raw.chatMetadata=structuredClone(base.meta);
  let active=false,fired=false,roots=0;
  d.client={...client,async put(c,id,data,...args){
    const res=await client.put(c,id,data,...args);
    if(active&&id==='v3-root')roots++;
    if(active&&!fired&&((phase==='before'&&data.phase==='committing')||(phase==='after'&&id==='v3-root'))){
      fired=true;
      hooks[name](raw);
    }
    return res;
  }};
  const {foundation}=runtime(d,raw,4000000);
  const scans=[];
  globalThis.__bench11={enabled,sha:0,report:s=>{if(active)scans.push({hits:s.hits,start:s.start,reason:s.reason});}};
  try{
    assert.equal((await foundation.start()).status,'ready');assert.equal(d.io.writes,0);
    for(let i=1;i<=5;i++)addMessage(raw,base.n+i);
    active=true;
    const done=await foundation.reconcile('messageSent');
    assert.ok(fired,'trigger '+name+' '+phase);
    // A stale pre-commit snapshot may queue another local reconcile.
    for(let i=0;i<500&&foundation.getActivityState().busy;i++)await new Promise(r=>setTimeout(r,4));
    assert.equal(foundation.getActivityState().busy,false);
    assert.notEqual(foundation.getState().status,'running');
    const reader=d.cold(),checkRaw=context(B,base.chatId,[]);
    checkRaw.chatMetadata=structuredClone(base.meta);
    const g=await graph(reader,checkRaw);
    assert.equal(g.status,'ready');assert.equal(reader.io.writes+reader.io.deletes,0);
    assert.equal(g.root.chatId,B);assert.equal(g.root.headCheckpointId,g.checkpoint.id);
    if(name==='switch'||name==='exclude'){
      assert.equal(roots,0);assert.equal(digest(g),base.base);assert.equal(done.status,'stale');
    }
    if(name==='exclude')assert.equal(foundation.getState().status,'error');
    if(name==='excludeNew'){
      assert.equal(foundation.getState().status,'ready');
      assert.equal(g.checkpoint.inputFingerprints[12].memoryExcluded,true);
    }
    if(name==='duplicate')assert.equal(foundation.getState().status,'needsReview');
    return {scans,summary:{status:done.status,settled:foundation.getState().status,roots,rev:g.rootRevision,
      floorCount:g.floors.length,memories:g.floorMemories.length,root:digest(g.root),
      checkpoint:digest(g.checkpoint),reachable:digest(g)}};
  }finally{delete globalThis.__bench11;}
}
for(const platform of ['Android','Windows']){
  for(const phase of ['before','after']){
    for(const name of phase==='before'?Object.keys(hooks):['user','ai','witness','swipe']){
      const a=await operation(platform,name,phase,false),b=await operation(platform,name,phase,true);
      assert.deepEqual(b.summary,a.summary,[platform,phase,name].join(' '));
      if(name==='none'||name==='user')assert.ok(b.scans.slice(1).every(s=>s.hits===17));
      console.log(platform,phase,name,b.summary.status,b.summary.settled,b.summary.roots,b.scans.map(s=>s.hits+'/'+s.reason).join(' '));
      data.operations.push({platform,phase,name,...b});
    }
  }
}
for(const [name,count,body,expected] of [['row-limit',8193,'x',8192],['text-limit',2,'字'.repeat(2150000),1]]){
  const x=make();
  x.chat=Array.from({length:count},()=>({mes:body,is_user:false,is_system:false}));
  await checkScan(x);
  const after=await checkScan(x);
  assert.equal(after.hits,expected);
  data.scanner.push({name,...after});
}
writeFileSync(output,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
console.log('OK',data.scanner.length,data.stress.length,data.operations.length);
