import { recallTurn, scanTurn } from '../src/tt-daily.js';
import { runDisplaySlices } from '../src/v3/tt-display-pass.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { finishRecallWork, orderRecallRows, scheduleRecallWork } from '../src/v3/recall-work.js';
import { createProjectionCheck, projectionDiagnostic } from '../src/v3/recall-time-check.js';
import { readTimeBody } from '../src/v3/time-body.js';
import { createTtTiming } from '../src/tt-timing.js';
import { describeTiming } from '../src/tt-first-send.js';
import { createIndexedDbVectorCache } from '../src/v3/indexeddb-vector-cache.js';
import { createRecallRanker, matchesRelationTerms, relationTokens } from '../src/v3/recall-ranking.js';
import { cseSelectionSteps } from '../src/v3/recall-selector.js';
import { makeSource, queryContext } from './tt-recall-work-fixture.js';

function replace(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {value, writable: true, configurable: true});
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}
function host(t, platform) {
  replace(t, '__TAURITAVERN__', platform === 'ST' ? undefined : {api:{extension:{store:{}}}});
  replace(t, 'navigator', { userAgentData: { platform } });
  replace(t, 'document', {hidden:false,visibilityState:'visible'});
}
for (const platform of ['Windows','Android']) test(platform+' TT perf43 长档短批合并仍保留每 128 楼失效检查', async t => {
  host(t,platform);
  let now=0, waits=0;
  replace(t,'performance',{now:()=>now});
  replace(t,'setTimeout',fn=>{waits++;fn();});
  replace(t,'scheduler',{yield:async()=>{waits++;},postTask:async fn=>{waits++;fn();}});
  const rows=Array.from({length:1024},(_,i)=>i);
  for (const mode of ['fast','slow','hidden','cancel','legacy']) {
    document.hidden=mode==='hidden';
    if(mode==='legacy')delete scheduler.postTask;
    waits=0;
    let checked=0;
    const seen=[];
    const ok=await runDisplaySlices(rows,row=>{
      seen.push(row);
      if(mode==='slow' && row%128===0)now+=4;
    },()=>++checked!==2 || mode!=='cancel');
    assert.equal(ok,mode!=='cancel');
    assert.equal(checked,ok?8:2);
    assert.deepEqual(seen,ok?rows:rows.slice(0,128));
    assert.equal(waits,!ok?1:['slow','hidden'].includes(mode)?8:4);
  }
});

for (const platform of ['Windows','Android']) test(platform+' TT perf42 前台逐次让行，退后台和拒绝任务恢复定时器', async t => {
  host(t,platform);
  const events = [];
  let reject = false;
  replace(t,'setTimeout',fn=>{events.push('timer');queueMicrotask(fn);});
  replace(t,'scheduler',{yield:async()=>{ events.push('yield'); },postTask:async(fn,options)=>{
    events.push('post');assert.equal(options.priority,'user-visible');
    if(reject)throw Error('unavailable');
    fn();
  }});
  const turn=scanTurn({ordinaryTasks:true});
  await turn();await turn();
  document.hidden=true;
  await turn();await turn();
  document.hidden=false;
  reject=true;
  await turn();await turn();
  reject=false;
  await turn();await turn();
  assert.deepEqual(events,['yield','post','timer','timer','yield','post','timer','yield','timer']);
  events.length=0;
  const standard=scanTurn();
  await standard();await standard();
  assert.deepEqual(events,['yield','timer']);
});

for (const platform of ['Windows','Android']) test(platform+' TT perf43 同次长档选材跨阶段让行，下一次独立，后台与取消仍生效',async t=>{
  host(t,platform);
  let now=0, cancel;
  replace(t,'performance',{now:()=>now});
  replace(t,'setTimeout',fn=>{now+=4;fn();});
  replace(t,'scheduler',{yield:async()=>{},postTask:async fn=>{cancel?.abort();fn();}});
  const methods=[],turn=recallTurn(undefined,'adaptive');
  function* steps(){now+=6;yield;now+=6;yield;}
  const run=shared=>scheduleRecallWork(steps(),cancel?.signal,null,(_,kind)=>methods.push(kind),shared);
  await run(turn);await run(turn);await run(turn);
  assert.deepEqual(methods,['scheduler','timer','scheduler','timer','scheduler','postTask']);
  await run();
  assert.equal(methods.at(-1),'timer');
  document.hidden=true;
  await run(turn);
  assert.ok(!methods.slice(-2).includes('postTask'));
  document.hidden=false;
  cancel=new AbortController();
  await assert.rejects(run(turn),{name:'AbortError'});
});

for (const platform of ['Windows','Android']) test(platform+' TT perf42 短定时器累计等待限于本段，保留轮换和中止检查', async t => {
  host(t,platform);
  let now = 0, cancel;
  const turns = [];
  replace(t,'performance',{now:()=>now});
  replace(t,'setTimeout',fn=>{now+=2;fn();});
  replace(t,'scheduler',{yield:async()=>{},postTask:async fn=>{cancel?.abort();fn();}});
  function* work(){for(let i=0;i<12;i++){now+=6;yield;}}
  const run=()=>scheduleRecallWork(work(),cancel?.signal,null,(_,kind)=>turns.push(kind));
  const expected=Array(4).fill(['scheduler','timer']).flat();
  await run();
  assert.deepEqual(turns,[...expected,'scheduler','postTask','scheduler','postTask']);
  turns.length=0;
  cancel=new AbortController();
  await assert.rejects(run(),{name:'AbortError'});
  assert.deepEqual(turns,[...expected,'scheduler','postTask']);
});

for(const platform of ['Windows','Android'])test(platform+' TT .36 slow selection timers switch to ordinary tasks without opening boosts',async t=>{
  host(t,platform);
  const events=[];
  let now=0,broken=false,posted=0,stop;
  replace(t,'performance',{now:()=>now});
  replace(t,'setTimeout',fn=>{now+=34;fn()});
  replace(t,'scheduler',{yield:async()=>{},postTask:async(fn,options)=>{
    assert.equal(options.priority,'user-visible');posted++;if(broken)throw Error('unavailable');stop?.abort();fn();
  }});
  function* work(){for(let i=0;i<7;i++){now+=6;yield;}return 42;}
  const run=async signal=>{
    const turn=recallTurn(undefined,true);
    for(const _ of work()){
      events.push(await turn());
      signal?.throwIfAborted();
    }
    return 42;
  };
  await scheduleRecallWork(work(),null,null,(_,kind)=>events.push(kind));
  assert.deepEqual(events,['scheduler','timer','scheduler','scheduler','postTask','scheduler','postTask']);
  assert.equal(posted,2);
  events.length=0;posted=0;broken=true;
  await scheduleRecallWork(work(),null,null,(_,kind)=>events.push(kind));
  assert.deepEqual(events,['scheduler','timer','scheduler','scheduler','timer','scheduler','scheduler']);
  assert.equal(posted,1);
  broken=false;posted=0;
  events.length=0;
  assert.equal(await run(),42);
  assert.deepEqual(events,['scheduler','scheduler','postTask','scheduler','scheduler','postTask','scheduler']);
  stop=new AbortController();
  await assert.rejects(run(stop.signal),{name:'AbortError'});
  stop=null;broken=true;posted=0;events.length=0;
  assert.equal(await run(),42);assert.equal(posted,1);assert.ok(events.includes('timer'));
  document.hidden=true;broken=false;posted=0;await run();assert.equal(posted,0);
});

for (const platform of ['Windows','Android']) {
  test(platform+' TT: delayed timers borrow a single continuation; abort, visibility and fallback', async t => {
    host(t,platform);
    let now=0, delay=20, turns=[], stop;
    replace(t,'performance',{now:()=>now});
    replace(t,'setTimeout',fn=>{now+=delay;stop?.abort();fn()});
    replace(t,'scheduler',{yield:async()=>{}});
    const work=function*(n){ for(let i=0;i<n;i++){ now+=6; yield; } return n; };
    const run=(n,signal)=>scheduleRecallWork(work(n),signal,null,(_,m)=>turns.push(m==='timer'?'T':'S'));
    assert.equal(await run(11),11);
    assert.equal(turns.join(''),'STSSTSSTSST');
    turns=[]; delay=0;
    await run(6);assert.equal(turns.join(''),'STSTST');
    turns=[];document.hidden=true;await run(4);assert.equal(turns.join(''),'SSSS');
    turns=[];document.hidden=false;globalThis.scheduler={yield:async()=>{throw Error('unsupported')}};
    await run(3);assert.equal(turns.join(''),'TTT');
    turns=[];globalThis.scheduler={};await run(3);assert.equal(turns.join(''),'TTT');
    turns=[];globalThis.scheduler={yield:async()=>{}};
    stop=new AbortController();await assert.rejects(run(60,stop.signal),{name:'AbortError'});
    assert.equal(turns.join(''),'ST');
    stop=null;turns=[];
    function* slow() {now+=6;yield;now+=6;yield;now+=6;yield;now+=16;yield;}
    delay=25;await scheduleRecallWork(slow(),undefined,null,(_,m)=>turns.push(m[0]));
    assert.equal(turns.join(''),'stst');
  });
  test(platform+' TT: waiting for a cache page counts against wall budget only; no duplicate reads',async t=>{
    host(t,platform);
    let now=0, turns=0, stats, reading=false;
    t.mock.method(Date,'now',()=>now);
    replace(t,'scheduler',{yield:async()=>{turns++}});
    const table=new Map(), reads=new Map();
    const db={ready:async()=>{},driver:()=>1,setItem:async(k,v)=>table.set(k,v),getItem:async k=>{
      if(reading && k.startsWith('tt-page-')){
        reads.set(k,1+(reads.get(k)??0));
        await Promise.resolve();
        if (reads.size <= 5) now+=10;
      }
      return table.get(k);
    }};
    const cache=createIndexedDbVectorCache({localForage:{INDEXEDDB:1,createInstance:()=>db},
      originProvider:()=> 'https://tt.invalid',accountHandleProvider:()=> 'qa'});
    const rows=Array.from({length:200},(_,i)=>['key'+i,{i}]);
    const ctx={chatId:'QA',account:'qa',configSignature:'model'};
    const manifest={revision:1,generationId:'G',data:{modelKey:'X',dimensions:1024,shardIds:rows.map(r=>r[0]),chunkCount:3200,narrativeGeneration:'g'}};
    await cache.write(ctx,manifest,rows);reading=true;const seen=[];
    await cache.read(ctx,manifest,{current:()=>true,foreground:()=>true,recoverTail:true,report:r=>{stats=r},
      async consume(offset,ids,batch){ids.forEach((id,i)=>{assert.equal(batch.get(id).i,offset+i);seen.push(id)});return true;}});
    assert.deepEqual(seen,manifest.data.shardIds);assert.equal(stats.stop,'complete');assert.equal(stats.hits,200);
    assert.equal(stats.waitMs,50);assert.equal(stats.timeouts,0);
    assert.ok([...reads.values()].every(n=>n===1));assert.equal(reads.size,40);
    assert.equal(turns,0);assert.equal(stats.yields,0);
  });
}
for(const platform of ['Windows','Android','ST']) test(platform+' full ordering, odd tail, exact ties and early abort',async t=>{
  host(t,platform);
  for (const n of [4095,4096,4097,14001,21418]) {
    const rows=Array.from({length:n},(_,i)=>({i,score:(i*107%67)/67,rank:(i*53)%5}));
    const byScore=(a,b)=>b.score-a.score||a.rank-b.rank;
    const expected=rows.slice().sort(byScore);
    const steps=orderRecallRows(rows.slice(),byScore);
    const sorted=finishRecallWork(steps);
    assert.equal(sorted.length,n);
    assert.ok(sorted.every((value,i)=>value===expected[i]));
  }
  const abort=new AbortController();
  let clock=0;
  replace(t,'performance',{now:()=>clock});
  replace(t,'scheduler',{yield:async()=>abort.abort()});
  const rows=Array.from({length:5000},(_,i)=>5000-i);
  const stream=orderRecallRows(rows,(a,b)=>{clock++;return a-b});
  if(platform==='ST')assert.equal(stream.next().done,true);
  else{
    await assert.rejects(scheduleRecallWork(stream,abort.signal),{name:'AbortError'});
    assert.equal(rows.at(-1),1);
  }
});
for(const platform of ['Windows','Android','ST']) test(platform+' time projection: same root, new text, swipe, sanitizer and user input',async t=>{
  host(t,platform);
  const root={chatId:'QA',narrativeGeneration:'A'},base={root,floors:[],floorMemories:[],entities:[]};
  const chat=Array.from({length:60},(_,i)=>[{is_user:true,mes:'question '+i},
    {is_user:false,mes:'answer '+i,swipes:['answer '+i,'alternative '+i],swipe_id:0}]).flat();
  const hostState={chat,context:{chatMetadata:{qianqianjie:{chatId:'QA'}}}};
  const run=async (options={},v=base)=>{
    const timeCheck=createProjectionCheck('commit',null,15000);timeCheck.step('body');
    const body=await readTimeBody(v,hostState,{...options,timeCheck});
    const data=timeCheck.finish('ready');
    const fresh=await readTimeBody({...v,root:{...v.root}},hostState,options);
    assert.deepEqual(body,fresh);
    return {body,data};
  };
  const a=await run(), b=await run();
  assert.deepEqual(a.body,b.body);
  assert.equal(b.data.reusedRows,platform==='ST'?undefined:60);
  chat[7].swipe_id=1;chat[7].mes=chat[7].swipes[1];chat[8].mes='changed question';
  const changed=await run();
  assert.notEqual(changed.body.bodySignature,b.body.bodySignature);
  assert.equal(changed.data.reusedRows,platform==='ST'?undefined:59);
  chat[7].is_hidden=true;
  chat[11].mes='edited text';chat[11].swipes[0]=chat[11].mes;
  await run();
  assert.equal((await run({sanitizerOptions:{extraTags:'foo'}})).data.reusedRows,platform==='ST'?undefined:0);
  assert.equal((await run({}, {...base,root:{...root}})).data.reusedRows,platform==='ST'?undefined:0);
});
for (const platform of ['Windows','Android']) test(platform+' perf36 大索引普通任务让行保留读页顺序、切后台降级',async t=>{
  host(t,platform);
  let now=0, posts=0, timers=0, seen=0, stats;
  const timer=globalThis.setTimeout, pages=new Set(), table=new Map();
  t.mock.method(Date,'now',()=>now);
  replace(t,'performance',{now:()=>now});
  replace(t,'setTimeout',(fn,ms,...rest)=>{
    if(ms!==0)return timer(fn,ms,...rest);
    timers++;now+=16;queueMicrotask(fn);
  });
  replace(t,'scheduler',{yield:async()=>{},postTask:async fn=>{assert.equal(document.hidden,false);posts++;now++;fn();}});
  const db={ready:async()=>{},driver:()=>1,setItem:async(k,v)=>table.set(k,v),getItem:async k=>{
    if(k.startsWith('tt-page-')){assert.ok(!pages.has(k));pages.add(k);}
    return table.get(k);
  }};
  const cache=createIndexedDbVectorCache({localForage:{INDEXEDDB:1,createInstance:()=>db},
    originProvider:()=> 'https://tt.invalid',accountHandleProvider:()=> 'qa'});
  const rows=Array.from({length:1037},(_,i)=>['key'+i,{i}]);
  const ctx={chatId:'QA',account:'qa',configSignature:'model'};
  const manifest={revision:1,generationId:'G',data:{modelKey:'X',dimensions:1024,shardIds:rows.map(r=>r[0]),chunkCount:16592,narrativeGeneration:'g'}};
  await cache.write(ctx,manifest,rows);
  timers=0;
  await cache.read(ctx,manifest,{current:()=>true,foreground:()=>true,recoverTail:true,report:r=>{stats=r},
    async consume(offset,ids,batch){
      now+=4;
      for(const id of ids)assert.equal(batch.get(id).i,seen++);
      if(seen===750)document.hidden=true;
      if(seen===850)document.hidden=false;
      return true;
    }});
  assert.deepEqual([seen,pages.size,stats.hits,stats.timeouts,stats.stop],[1037,208,1037,0,'complete']);
  assert.equal(timers,1);
  assert.ok(posts>1);
});

test('filtered query intersections retain the same terms with names, markup and Unicode',()=>{
  const names=new Set(['月湾','访客','abc']);
  const values=['','月湾 访客 abc','<b>归还</b>\n钥匙','他们现在继续','ＡＢＣ：档案００７','归还<story>自己的钥匙','𠀀𠀁归还', '灯'.repeat(12000)+'归还'];
  for(const input of values)for(const question of values){
    const query=relationTokens(question,names);
    assert.equal(matchesRelationTerms(input,query),[...relationTokens(input,names)].some(term=>query.has(term)));
  }
});

test('large CSE rank with changing directed targets equals a fresh unshared ranking',t=>{
  host(t,'ST');
  const source=makeSource(25);
  const template=source.cseChanges;
  const ids=source.entities.map(e=>e.entityId);
  source.cseChanges=Array.from({length:4189},(_,i)=>{
    const row=template[i%template.length];
    return {...row,deltaId:'test-'+i,floorId:'floor-'+i,assistantSeq:i+1,
      before:{...row.before,text:'入馆 '+i,towardEntityId:ids[i%3]},
      after:{...row.after,text:'访客归还钥匙 '+i,towardEntityId:ids[(i+1)%3]}};
  });
  const ordinary=finishRecallWork(cseSelectionSteps(source,queryContext));
  globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
  const tt=finishRecallWork(cseSelectionSteps(source,queryContext,createRecallRanker(true,true)));
  assert.equal(tt.changes.length,source.cseChanges.length);
  assert.deepEqual(tt.changes,ordinary.changes);
});

test('bounded commit timing separates both writers and omits arbitrary labels',t=>{
  replace(t,'__TAURITAVERN__',{api:{extension:{store:{}}}});
  const timing=createTtTiming();
  for(const kind of ['memory','cse']){
    const sample=timing.commit(kind,0);
    sample.start();sample.mark('validate');sample.mark('private-test');sample.mark('root');sample.end();
  }
  const details=timing.snapshot(true);
  assert.equal(details.lastCommit.kind,'cse');
  assert.deepEqual(Object.keys(details.commits),['memory','cse']);
  assert.equal(timing.snapshot().commits,undefined);
  const projection=projectionDiagnostic({timeProjections:[{phase:'commit',cacheMiss:'body',bodyRows:60,reusedRows:59,bodyMs:298,bodyWaitMs:12},{cacheMiss:'private-test'}]});
  const summary=describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{any:'finished'}}},details.commits,projection);
  assert.ok(summary.最近记忆保存 && summary.最近人物状态保存);
  assert.match(summary.最近时间核验[0],/59\/60/);
  assert.doesNotMatch(JSON.stringify([details,projection,summary]),/private-test/);
  timing.cancel();assert.deepEqual(timing.snapshot(true).commits,{});
});
