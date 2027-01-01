import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSendTimeline, startRecallCall, describeSend } from '../src/v3/send-timeline.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { createTtTiming } from '../src/tt-timing.js';

const route = '/api/backends/chat-completions/generate';
function fixture(t) {
  let tick = 0;
  const original = globalThis.fetch;
  const processor = { abortController: new AbortController() };
  const trace = createSendTimeline(() => ({ streamingProcessor: processor }), () => tick);
  const gen = trace.start('normal');
  tick = 10;
  const begin = trace.intercept(gen, 'normal');
  const budget = { remaining: 3, used: 0 }, signal = new AbortController().signal;
  const run = begin(1,budget,signal);
  const release = () => { run.finish(false,'ready'); trace.host(gen,'data'); trace.host(gen,'settings'); };
  t.after(() => { trace.clear(); globalThis.fetch = original; });
  return { trace, gen, begin, budget, signal, run, release, processor, set: ms => { tick = ms; },
    init: { method:'POST', signal: processor.abortController.signal } };
}

test('TT streamed host only matches its own signal and returns original promise, including empty first event',async t => {
  const {trace,gen,release,set,init} = fixture(t);
  const deferred = Promise.withResolvers();
  const base = globalThis.fetch = () => deferred.promise;
  set(100); release();
  globalThis.fetch(route, { ...init,signal:new AbortController().signal });
  globalThis.fetch('/other',init);
  assert.equal(trace.snapshot().callMs, undefined);
  set(150); const pending = globalThis.fetch(route, { ...init, get body(){throw Error('no body access')} });
  assert.equal(pending, deferred.promise);
  assert.equal(globalThis.fetch,base);
  set(211); deferred.resolve({ok:true}); await pending;
  set(501); trace.host(gen,'event'); set(800); trace.host(gen,'text');
  set(805); trace.host(gen,'text'); set(1000);trace.end(gen,false);
  const row=trace.snapshot();
  assert.deepEqual([row.attemptId,row.interceptMs,row.interceptEndMs,row.callMs,row.responseMs,row.firstEventMs,row.textMs,row.endMs],
    ['1.1',10,100,150,211,501,800,1000]);
  assert.match(JSON.stringify(describeSend(row)),/响应对象到首个流事件 290ms/);
  assert.doesNotMatch(JSON.stringify(row),/chat-completions|secret|AbortController/);
});

test('transport timestamps represent each retry, response and first SSE chunk; no credentials',async t=>{
  const {trace,budget,run,set}=fixture(t);
  let n=0;
  const client=createCompactApiClient({processingPrompt:()=>'',retryWait:async()=>set(110),
    fetchImpl:async()=>{
      if(!n++){set(50);return new Response('',{status:503})}
      set(180);
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"{}"}}]}\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
    }});
  await client.generateTask({config:{model:'private',url:'https://secret.invalid',key:'secret',stream:true},taskMessages:[],transportBudget:budget});
  run.finish(false,'ready');
  const row=trace.snapshot(), calls=row.attempts[0].calls;
  assert.deepEqual(calls.map(c=>[c.fetchMs,c.responseMs,c.endMs,c.result]),[[10,50,50,'error'],[110,180,180,'ok']]);
  assert.equal(calls[1].chunkMs,180);
  assert.doesNotMatch(JSON.stringify(row),/secret|private|choices/);
  assert.equal(startRecallCall(budget,'model'),undefined);
});

test('a recompute retains separate attempt IDs and rejects late callbacks',t=>{
  const {trace,begin,run,budget,signal,set}=fixture(t);
  const first=startRecallCall(signal,'vector');
  first('fetchMs'); set(20);first('endMs','timeout');run.finish(true);
  const next=begin(2,budget,signal);set(30);first('responseMs');
  const second=startRecallCall(signal,'vector');second('endMs','ok');
  next.finish(false,'ready',{pauses:{history:{methods:{timer:{count:2,waitMs:24,peakMs:20}}}}});
  const row=trace.snapshot();
  assert.deepEqual(row.attempts.map(a=>a.attemptId),['1.1','1.2']);
  assert.equal(row.attempts[0].calls[0].responseMs,undefined);
  assert.equal(row.attempts[1].waits.timer.totalMs,24);
  assert.equal(row.attemptId,'1.2');
});

for(const reason of ['stop','switch','new','replace','timeout'])test('restore scoped observer on '+reason,t=>{
  const {trace,gen,release}=fixture(t);
  const initial=globalThis.fetch;
  let expire;
  if(reason==='timeout') {
    const timer=globalThis.setTimeout;
    globalThis.setTimeout=(fn,ms)=>{assert.equal(ms,15000);expire=fn;return 0;};
    try {release()}finally{globalThis.setTimeout=timer}
  } else release();
  assert.notEqual(globalThis.fetch,initial);
  const replacement=()=>{};
  if(reason==='replace')globalThis.fetch=replacement;
  if(reason==='stop')trace.end(gen,true);
  else if(reason==='new')trace.start('swipe');
  else if(reason==='timeout')expire();
  else trace.clear();
  assert.equal(globalThis.fetch,reason==='replace'?replacement:initial);
  if(reason==='stop')assert.equal(trace.snapshot().terminal,'stopped');
  if(reason==='switch')assert.equal(trace.snapshot(),undefined);
});

test('failed, stopped and superseded streams cannot feed the next attempt',async t=>{
  const {trace,gen,release,init}=fixture(t);
  const deferred=Promise.withResolvers();
  globalThis.fetch=()=>deferred.promise;
  release();globalThis.fetch(route,init);
  trace.end(gen,true);
  trace.start('regenerate');
  deferred.resolve({ok:true});await deferred.promise;trace.host(gen,'text');
  assert.equal(trace.snapshot().responseMs,undefined);
  assert.equal(trace.snapshot().textMs,undefined);
});

test('ordinary ST unsupported environment has events without replacing fetch or inventing candidate',()=>{
  const t=createSendTimeline(()=>null,()=>100);
  const g=t.start('normal'),original=globalThis.fetch;
  t.intercept(g,'normal')(1,{},{}).finish(false,'ready');
  t.host(g,'data');t.host(g,'settings');t.host(g,'text');
  t.end(g,false,()=>({status:'complete',requests:[]}));
  assert.equal(globalThis.fetch,original);
  assert.equal(t.snapshot().callMs,undefined);
  assert.match(JSON.stringify(describeSend(t.snapshot())),/未确认正文调用/);
});

for (const mode of ['reject','throw','http','abort']) test('stream adapter preserves host failures '+mode, async t=>{
  const {trace,gen,release,init,processor} = fixture(t);
  const problem=new TypeError('secret');
  const base=globalThis.fetch=()=>{
    if(mode==='throw')throw problem;
    if(mode==='http')return Promise.resolve({ok:false});
    if(mode==='abort')processor.abortController.abort();
    return Promise.reject(problem);
  };
  release();
  if(mode==='throw')assert.throws(()=>globalThis.fetch(route,init),err=>err===problem);
  else if(mode==='http')assert.equal((await globalThis.fetch(route,init)).ok,false);
  else await assert.rejects(globalThis.fetch(route,init),err=>err===problem);
  trace.end(gen,false);
  assert.equal(globalThis.fetch,base);
  assert.equal(trace.snapshot().terminal,mode==='abort'?'stopped':'error');
  assert.doesNotMatch(JSON.stringify(trace.snapshot()),/secret/);
});

test('old generation cannot attach or release a new host probe',t=>{
  const {trace,gen,release}=fixture(t);
  const base=globalThis.fetch;
  release();
  const newer=trace.start('normal');
  assert.equal(globalThis.fetch,base);
  trace.intercept(newer,'normal')(1,{},{}).finish(false,'ready');
  trace.host(newer,'data'); trace.host(newer,'settings');
  const watch=globalThis.fetch;
  trace.host(gen,'text'); trace.end(gen,false);
  assert.equal(globalThis.fetch,watch);
  assert.equal(trace.snapshot().textMs,undefined);
  assert.equal(trace.snapshot().endMs,undefined);
  trace.end(newer,true);
  assert.equal(globalThis.fetch,base);
});

test('per-generation browser observer survives the second send and rejects multiple candidates',t=>{
  const timing=createTtTiming(); t.after(()=>timing.cancel());
  timing.change('mock');timing.begin().finish('idle');
  for (const count of [0,1,2]) {
    const g=timing.generationStart();
    timing.intercept('normal',g)('ready');
    const stamp=performance.timeOrigin+performance.now();
    timing.endGeneration(false,g,()=>({status:'complete',requests:Array(count).fill({label:'生成请求',startedAt:stamp})}));
    assert.equal(timing.snapshot().open.send.http.status,['unobserved','resourceCandidate','ambiguous'][count]);
  }
});
