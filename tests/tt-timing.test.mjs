import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackendClient } from '../src/backend-client.js';
import { createTtTiming } from '../src/tt-timing.js';
import { describeTiming } from '../src/tt-first-send.js';
import { createLoadTimeline, intervalUnion } from '../src/tt-load-timeline.js';
import { measureShardReads } from '../src/v3/tt-shard-reads.js';
import { NAMESPACE } from '../src/constants.js';
import { createProjectionCheck, createTimeReadTrace, observeRecallWork, projectionDiagnostic } from '../src/v3/recall-time-check.js';
import { createTimeStore } from '../src/v3/time-runtime.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { persistRunCheckpoint } from '../src/v3/foundation-runtime.js';
import { sha256 } from '../src/identity.js';
import { createPeopleWorkspaceStore } from '../src/v3/people-workspace.js';

test('开档身份准备只计当前聊天，迟到回调不覆盖下一次开档', t=>{
  let now=0;
  install(t,'performance',{now:()=>now});
  const timing=createTtTiming();
  t.after(()=>timing.cancel());
  timing.change('private-old');
  const old=timing.beforeMemory();
  timing.change('private-new');
  now=11;
  const current=timing.beforeMemory();
  now=38;
  current.identityReady();
  now=50;
  current.prepared();
  now=60;
  old.identityReady();
  old.prepared();
  timing.begin();
  const open=timing.snapshot().open;
  assert.deepEqual(open.preload,{beforeMs:11,identityMs:27,callbackMs:12});
  assert.match(describeTiming(open).开档准备,/60ms.*11ms.*27ms.*12ms/);
  assert.doesNotMatch(JSON.stringify(open),/private-/);
});

for (const platform of ['Windows', 'Android']) {
  test(platform+' TT 等锁人物读取与根读取同档串联计时，不保存内容与标识', async t => {
    const chatId='12121212-1111-4111-8111-121212121212';
    let now=0;
    install(t,'performance',{now:()=>now});
    const timing=createTtTiming(), open=timing.begin();
    open.target=chatId;
    const gate=Promise.withResolvers(), requested=Promise.withResolvers();
    const nativeGate=Promise.withResolvers();
    t.after(()=>{gate.resolve();nativeGate.resolve();timing.cancel();});
    let locks=0,reads=0;
    fakeTT(t,platform,async ()=>{
      reads++;
      await nativeGate.promise;
      return {found:false};
    },{async request(name,run){locks++;requested.resolve();await gate.promise;return run();}});
    const client=createBackendClient(), people=createPeopleWorkspaceStore({client,ttTiming:timing});
    const first=people.read({chatId},'bridge');
    await requested.promise;
    const second=people.read({chatId},'projection');
    const root=client.get('chat-'+chatId,'v3-root',{ttOpeningRoot:true,ttRecallRoot:open.rootRead()}).catch(e=>e);
    await new Promise(r=>setImmediate(r));
    assert.equal(reads,0);
    now=1110;gate.resolve();
    for(let i=0;i<80&&reads<2;i++)await new Promise(r=>setImmediate(r));
    const started=reads;
    now=2000;nativeGate.resolve();
    const [a,b,result]=await Promise.all([first,second,root]);
    assert.equal(started,2);
    assert.equal(result.status,404);
    assert.equal(a.data,null);assert.equal(b.data,null);
    assert.equal(locks,1);
    const trace=timing.snapshot().open;
    assert.equal(trace.rootReads[0].pairedPeople,true);
    assert.equal(trace.rootReads[0].peopleJoin,'waiting');
    assert.equal(trace.rootReads[0].lockMs,1110);
    assert.equal(trace.peopleReads[0].lockMs,1110);
    assert.equal(trace.peopleReads[0].nativeMs,890);
    assert.equal(trace.peopleReads[1].shared,true);
    assert.equal(trace.peopleReads.filter(row=>row.submitted).length,1);
    const summary=describeTiming(trace);
    assert.match(summary.开档人物读取[0],/公共接口.*同档.*独立读取/);
    assert.match(summary.开档人物读取[1],/身份投影.*合并等锁请求/);
    assert.doesNotMatch(JSON.stringify(trace),/12121212|v3-people-workspace|v3-root/);
    open.finish('idle');
    await people.read({chatId},'refresh');
    assert.equal(timing.snapshot().open.peopleReads[2].source,'refresh');
    assert.equal(reads,3,'结束后需重新读取，不复用过期结果');
  });
}

test('TT 人物独立读取核对版本号，变更后不沿用前一次结果',async()=>{
  const timing=createTtTiming(), open=timing.begin();
  const chatId='45454545-1111-4111-8111-121212121212';
  open.target=chatId;
  const data={schemaVersion:3,kind:'qqj-v3-people-workspace',chatId,profilesByEntityId:{},selectedEntityIds:[],
    avatarsByEntityId:{},identityRedirectsByEntityId:{},deletedEntityIds:[],profileMaterialProgressByEntityId:{},
    personOrderEntityIds:[],createdAt:'2026-12-01T00:00:00Z',updatedAt:'2026-12-01T00:00:00Z'};
  let revision=807721, calls=0;
  const client={put:assert.fail,async get(collection,key,{ttShardMark}){
    calls++;ttShardMark('nativeStart');ttShardMark('nativeEnd');return {data,revision};
  }};
  try {
    const store=createPeopleWorkspaceStore({client,ttTiming:timing});
    await store.read({chatId},'bridge');
    await store.read({chatId},'projection');
    revision++;
    open.finish('idle');
    assert.equal((await store.read({chatId},'refresh')).revision,revision);
    assert.equal(calls,3);
    const trace=timing.snapshot().open;
    assert.deepEqual(trace.peopleReads.map(r=>r.sameRevision),[undefined,true,false]);
    assert.doesNotMatch(JSON.stringify(trace),/807721|807722|45454545/);
    assert.match(describeTiming(trace).开档人物读取[1],/版本号相同/);
  }finally{timing.cancel();}
});

test('TT 人物开档诊断只保留八项，切档、身份不符和未知字段不泄露',()=>{
  const timing=createTtTiming(), open=timing.begin();
  open.target='private-id';
  assert.equal(timing.peopleRead('foreign','bridge'),undefined);
  for(let i=0;i<10;i++)timing.peopleRead('private-id','secret-label')?.finish('secret-outcome');
  const trace=timing.snapshot().open;
  assert.equal(trace.peopleReads.length,8);
  assert.equal(trace.omittedPeopleReads,2);
  assert.doesNotMatch(JSON.stringify(trace),/secret|private|foreign/);
  timing.change('next');
  const next=timing.begin();
  next.target='other';
  assert.equal(timing.snapshot().open.peopleReads,undefined);
  timing.cancel();
});

test('本机慢批只累计预读后仍需等待的区间，记录净等待最长的批次', () => {
  const timing = createTtTiming();
  const open = timing.begin(), at = open.start + 10;
  try {
    // A long prefetch finished before it was needed, then the reader caught
    // up before, during and after the value callbacks in three other batches.
    for (const [begin, end, overlap] of [[0, 300, 300], [300, 450, 40], [450, 520, 40], [520, 580, 50]]) {
      open.stage('idbBatchMs', at + begin, at + end);
      open.addStage('cacheOverlapMs', overlap);
    }
    open.idbRead('floor', 64, at, at + 250, at + 260, at + 300, at + 300);
    open.idbRead('floorMemory', 31, at + 300, at + 390, at + 400, at + 450, at + 340);
    open.idbRead('index', 8, at + 450, at + 460, at + 505, at + 520, at + 490);
    open.idbRead('entity', 64, at + 520, at + 530, at + 560, at + 580, at + 570);
    open.idbRead('private-record-name', 1, at, at, at, at + 700, at);
    open.idbRead('floor', 64, at, at + 4, at + 3, at + 7, at);
    open.idbRead('floor', 65, at, at + 1, at + 3, at + 7, at);
    open.finish('idle');
    open.idbRead('index', 1, at, at, at, at + 1000, at);
    const result = timing.snapshot().open;
    assert.equal(result.stages.idbBatchMs - result.stages.cacheOverlapMs, result.idbWait.waitMs);
    assert.equal(result.peaks.idbBatchMs.ms, 300);
    assert.deepEqual(result.idbWait, { batches: 4, waitMs: 150, beforeMs: 50, receiveMs: 25, finishMs: 75,
      slowest: { type: 'floorMemory', rows: 31, atMs: 310, totalMs: 150, overlapMs: 40,
        waitMs: 110, beforeMs: 50, receiveMs: 10, finishMs: 50 } });
    const summary = describeTiming(result);
    assert.match(summary.本机读取等待, /重叠后等待 150ms.*回调 50ms.*收齐结果 25ms.*恢复 75ms/);
    assert.match(summary.本机等待最久批次, /楼层记忆 31 条.*整批 150ms.*重叠 40ms.*等待 110ms/);
    timing.change('different');
    timing.begin().finish('idle');
    assert.equal(timing.snapshot().open.idbWait, undefined);
    assert.equal(describeTiming(timing.snapshot().open).本机读取等待, undefined);
  } finally { timing.cancel(); }
});

test('首发计时只显示选中查询的已核验分片数量和空间限制',()=>{
  const summary=describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{},queries:[{loadId:4}]},
    timeline:{events:[{loadId:1,action:'localChecked',hits:6,missing:0},
      {loadId:4,action:'localChecked',hits:177,missing:836},
      {loadId:4,action:'pageRead',legacy:true},{loadId:4,action:'pageWrite',lowSpace:true}]}});
  assert.match(summary.向量分片,/177\/1013.*836.*空间不足/);
});

function install(t, key, value) {
  const before = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
}

test('TT 首发诊断对齐加载、心跳、长任务和召回切片，重叠按并集，等待与执行分开', t => {
  let clock = 0, active = 0, observers = 0;
  install(t, 'PerformanceObserver', class {
    static supportedEntryTypes = ['longtask'];
    observe() { observers++; }
    takeRecords() { return [{ startTime: 104, duration: 12 }]; }
    disconnect() { observers--; }
  });
  const trace = createLoadTimeline(100, () => clock + 100, (_, sample) => {
    active++; sample(300, 100, 400); return () => active--;
  });
  assert.deepEqual(intervalUnion([[11, 15], [1, 2], [2, 4], [7, 13], [8, 9]]), [[1, 4], [7, 15]]);
  const end = trace.watch(), work = trace.work();
  work.enter('characters', 2, 5);
  clock = 3; work.wait('yield');
  clock = 11; trace.span(1, 'local', 4);
  clock = 15; trace.span(2, 'remote', 10);
  clock = 18; trace.span(1, 'batchRead', 1); work.resume();
  clock = 20; work.output(1, 4); work.enter('backgroundPool'); work.background();
  clock = 22; work.wait('async'); clock = 29; work.resume();
  clock = 30; work.finish(); work.finish(); end(); end();
  const value = trace.snapshot();
  assert.equal(value.loadOverlapMs, 11); assert.equal(value.yieldOverlapMs, 11);
  assert.equal(value.longTaskOverlapMs, 11); assert.equal(value.heartbeatOverlapMs, 11);
  assert.deepEqual(value.pools.map(p => [p.activeMs, p.yieldMs, p.asyncMs, p.backgroundCandidateSteps]), [[5, 15, 0, 0], [3, 0, 7, 1]]);
  assert.equal(active, 0); assert.equal(observers, 0);
  for (let i = 0; i < 5000; i++) trace.span(1, 'local', 1);
  assert.equal(trace.snapshot().spans.length, 4096); assert.ok(trace.snapshot().dropped > 0);
});

test('TT PERF-01 十次切档/停止后卸载采样，不写入下一档或默认诊断', t => {
  const listeners = new Map();
  install(t, 'document', {
    addEventListener(name, fn) { assert.ok(!listeners.has(name)); listeners.set(name, fn); },
    removeEventListener(name, fn) { assert.equal(listeners.get(name), fn); listeners.delete(name); },
  });
  const timing = createTtTiming();
  for (let i = 0; i < 10; i++) {
    timing.change('synthetic-' + i);
    assert.equal(timing.indexTimeline('old'), undefined);
    const open = timing.begin(); open.target = 'current';
    assert.equal(timing.indexTimeline('old'), undefined);
    const trace = timing.indexTimeline('current'), work = trace.work();
    const stop = trace.watch();
    trace.event(i, 'create');
    assert.equal(timing.snapshot().open.timeline, undefined);
    assert.equal(timing.snapshot(true).open.timeline.events.length, 1);
    timing.cancel(); work.finish(); stop();
    assert.equal(listeners.size, 0);
  }
});

function fakeTT(t, platform, tryGetJson, locks) {
  const store = { tryGetJson, async setJson() { assert.fail('unexpected write'); },
    async deleteJson() { assert.fail('unexpected deletion'); }, async listKeys() { return []; }, async listTables() { return []; } };
  install(t, '__TAURITAVERN__', { ready: Promise.resolve(), api: { extension: { store } } });
  install(t, 'navigator', { userAgentData: { platform }, locks });
}

// Simulate the TT storage boundary with a private in-memory table. No model calls.
for (const platform of ['Windows', 'Android']) {
  test(platform + ' TT 向量补读等前方时间记录 791ms，只保留入队时的操作类别', async t => {
    let clock=0;
    const started=Promise.withResolvers(), release=Promise.withResolvers(), queued=Promise.withResolvers();
    t.after(()=>release.resolve());
    fakeTT(t,platform,async()=>{
      started.resolve(); await release.promise; return {found:false};
    },{request:(_,run)=>run()});
    const client=createBackendClient();
    await client.health();
    const head=client.get('private-id','v3-time-head',{timeRead:{owner:'time',mark(){}}}).catch(e=>e);
    await started.promise;
    const line=createLoadTimeline(0,()=>clock,()=>()=>{}),probe=line.beginIndexTrace(1);
    const meter=measureShardReads(line.now,1,4,probe).begin(0,0,1);
    const ttBatch={...meter,window(){
      const w=meter.window();
      return {...w,mark(name,ahead){w.mark(name,ahead);if(name==='queued')queued.resolve();}};
    }};
    const batch=client.getMany('private-id',['qqj-vector-shard-private'],{ttBatch,ttBatchSource:'vectorQuery'});
    await queued.promise;
    clock=791;release.resolve();await Promise.all([head,batch]);
    meter.readDone(true);meter.finish(true);
    const stats=line.snapshot().indexAttribution;
    assert.deepEqual(stats.ahead,{timeRead:{count:1,waitMs:791,maxMs:791,atMs:0}});
    probe.phase('queue',900,1000,'timeRead');
    probe.phase('queue',1100,1200,'batchPut');
    probe.phase('queue',1200,1300,'put');
    probe.finish();line.close();
    assert.equal(stats.ahead.timeRead.count,1);
    const after=line.snapshot().indexAttribution;
    assert.equal(after.ahead.timeRead.waitMs,891);
    assert.equal(after.ahead.batchPut.waitMs,100);
    assert.equal(after.ahead.put.waitMs,100);
    assert.doesNotMatch(JSON.stringify(after),/private|v3-time-head/);
  });
  for (const delay of ['queue', 'lock', 'native']) {
    test(platform + ' TT 召回复核同为6296ms时分别归因 ' + delay + '，后续读取不覆盖', async t => {
      let now = 0, count = 0, slow = true;
      const { chatId, checkpoint } = sealFixture();
      const collection = 'chat-' + chatId;
      const gate = Promise.withResolvers(), begun = Promise.withResolvers();
      t.after(() => gate.resolve());
      const batchKey = 'r-' + (await sha256('qqj-vector-shard-qa')).replace(/^sha256:/, '');
      install(t, 'performance', { now: () => now });
      fakeTT(t, platform, async ({ key }) => {
        if (key === batchKey) { begun.resolve(); await gate.promise; return { found: false }; }
        count++;
        now += slow ? (delay === 'native' ? 6296 : 96) : 3;
        const data = {
          schemaVersion: 3, recordType: 'root', id: 'root', chatId, narrativeGeneration: checkpoint.narrativeGeneration,
          status: 'ready', capabilities: checkpoint.capabilities, headCheckpointId: checkpoint.id,
          stableBoundary: { assistantSeq: 0, floorId: null, canonicalFingerprint: null }, baselineId: null, activeRunId: null,
          indexManifest: { floor: [], entity: [], event: [], claim: [], knowledge: [], episode: [], thread: [], state: [], anchor: [], reverseRef: [] },
          activeStateRefs: [], activeThreadRefs: [], createdAt: checkpoint.createdAt, updatedAt: checkpoint.updatedAt,
          recordStatus: 'active', supersedes: null,
        };
        return { found: true, value: { format: 'qqj-tt-record-v1', namespace: NAMESPACE, collection, recordId: 'v3-root', trash: [],
          current: { schemaVersion: 1, revision: 13, generationId: 'qa', createdAt: '', updatedAt: '', data } } };
      }, { async request(_, run) { if (slow && delay === 'lock') now += 6200; return run(); } });
      const client = createBackendClient();
      const store = createFoundationStore({ client, contextProvider: () => ({ chatId }) });
      const timing = createTtTiming();
      timing.begin().target = chatId;
      t.after(() => timing.cancel());
      const send = timing.intercept('normal');
      let batch;
      if (delay === 'queue') {
        batch = client.getMany(collection, ['qqj-vector-shard-qa'], { ttBatchSource: 'vectorQuery' });
        await begun.promise;
      }
      const first = store.readRoot(null, null, null, () => send.root('commit', 1));
      if (batch) {
        for (let i = 0; i < 100 && !client.getDiagnosticSnapshot().latestRootRead?.queueAtStart; i++) {
          await new Promise(resolve => setImmediate(resolve));
        }
        assert.equal(client.getDiagnosticSnapshot().latestRootRead.queueAtStart.counts.batchRead, 1);
        assert.equal(count, 0);
        now += 6200;
        gate.resolve();
        await batch;
      }
      assert.equal((await first).revision, 13);
      slow = false;
      await store.readRoot();
      assert.equal(client.getDiagnosticSnapshot().latestRootRead.settledMs, 3);
      await store.readRoot(null, null, null, () => send.root('recheck', 1));
      send.attempt({ preparationAttempts: [{ phase: 'commit', rootMs: 6299 }] }, 1);
      send('ready');
      const { open } = timing.snapshot();
      const [a, b] = open.send.rootReads;
      assert.equal(count, 3);
      assert.deepEqual(a, { phase: 'commit', attempt: 1, requestId: 1, storageMs: 6296, queueMs: delay === 'queue' ? 6200 : 0,
        lockMs: delay === 'lock' ? 6200 : 0, nativeMs: delay === 'native' ? 6296 : 96, returnMs: 0, validateMs: 0 });
      assert.equal(b.requestId, 3);
      assert.equal(b.storageMs, 3);
      assert.match(describeTiming(open).根读取[0], /提交 #1.*6296ms/);
      assert.ok(!JSON.stringify(open).includes(chatId));
    });
  }
}

test('TT 召回计时不累加嵌套阶段，不串重试和续发，限八条，迟到通知不改已结束的尝试', t => {
  let now = 0;
  install(t, 'performance', { now: () => now });
  const timing = createTtTiming();
  timing.begin().target = 'private';
  t.after(() => timing.cancel());
  const first = timing.intercept('normal');
  const late = first.root('source', 1);
  late('start', 0, 1); late('queued', 4); late('timer', 15000); late('settled', 15001); late('done');
  first.attempt({}, 1);
  late('dequeued', 18000);
  assert.equal(first.root('commit', 1), undefined);
  assert.equal(first.root('private', 2), undefined);
  for (let i = 0; i < 10; i++) first.root('projection', 2)?.('start', 0, 2 + i);
  first.attempt({}, 2); first('cancelled');
  const second = timing.intercept('normal');
  const timings = {}, monitor = observeRecallWork(timings, new AbortController().signal);
  for (const [phase, duration] of [['history', 20], ['semantic', 250], ['fragments', 10], ['characters', 30],
    ['candidates', 40], ['model', 700], ['parse', 5], ['selection', 15], ['background', 10], ['verify', 45]]) {
    monitor.mark(phase); now += duration;
  }
  monitor.end();
  timing.query()({ status: 'ready', timings: { queryRequestMs: 222, private: 7 }, elapsedMs: 250 });
  second.attempt(timings, 1); second('ready');
  const { open } = timing.snapshot(), report = describeTiming(open);
  assert.equal(open.firstSend.rootReads.length, 8);
  assert.equal(open.firstSend.omittedRoots, 3);
  assert.equal(open.firstSend.rootReads[0].queueMs, undefined);
  assert.equal(open.firstSend.rootReads[0].timeoutAt, 'queue');
  assert.equal(open.send.rootReads, undefined);
  assert.equal(open.send.attempts[0].localMs, 130);
  assert.match(report.最近一次选材分项, /向量查询 250ms.*选材模型 700ms/);
  assert.match(report.最近一次向量查询, /查询请求 222ms/);
  assert.doesNotMatch(JSON.stringify(open), /private/);
});

async function timeQueue(t, platform, kind, { holdWrite = false, corrupt = false, timeoutMs, webMs = 0 } = {}) {
  let clock = 0, reads = 0, writes = 0, locks = 0;
  const tick = ms => { clock += ms; t.mock.timers.tick(ms); };
  const rows = new Map();
  const blocking = Promise.withResolvers(), entered = Promise.withResolvers(), queued = Promise.withResolvers();
  const writeStart = Promise.withResolvers(), writeGate = Promise.withResolvers();
  t.after(() => { blocking.resolve(); writeGate.resolve(); });
  install(t, 'performance', { now: () => clock });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fakeTT(t, platform, async ({key}) => {
    if (++reads === 1) { entered.resolve(); await blocking.promise; }
    return rows.has(key) ? {found:true, value:structuredClone(rows.get(key))} : {found:false};
  }, { async request(_, run) { if (++locks === 3) tick(webMs); return run(); } });
  globalThis.__TAURITAVERN__.api.extension.store.setJson = async ({key,value}) => {
    writes++;
    writeStart.resolve();
    if (holdWrite) await writeGate.promise;
    if (corrupt) {
      const slot = JSON.parse(value.serialized);
      slot.current.data.unexpected = true;
      value = { ...value, serialized: JSON.stringify(slot) };
    }
    rows.set(key, structuredClone(value));
  };
  const client = createBackendClient({timeoutMs}), store = createTimeStore({client});
  const a = client.getMany('private', ['v3-floor-private'], {ttBatchSource:'foundation', ttBatchType:'floor'});
  await entered.promise;
  tick(4718);
  const b = client.getMany('private', ['qa-private'], {ttBatchSource:'vectorQuery',
    ttBatch:{ window: () => ({issue(){},returned(){},mark: phase => { if (phase === 'queued') queued.resolve(); }}) }});
  await queued.promise;
  const ctrl = new AbortController(), chatId = 'private', data = {schemaVersion:1, chatId};
  const operation = kind === 'headWrite' ? store.putHead(chatId, {...data, batchIds:[]}, 0, ctrl.signal)
    : kind === 'batchWrite' ? store.putBatch(chatId, {...data, id:'v3-time-batch-private'}, ctrl.signal)
    : kind === 'headRead' ? store.read(chatId)
    : kind === 'recall' ? client.get('chat-private', 'v3-time-head', {timeRead:createTimeReadTrace(9, 'commit', 0)})
    : client.put('chat-private','v3-floor-private', data, 0, {signal:ctrl.signal});
  const result = operation.catch(error => error);
  const turn = () => new Promise(resolve => setImmediate(resolve));
  await turn();
  return { tick, ctrl, result, writeStart:writeStart.promise, finishWrite:writeGate.resolve,
    release:async () => { blocking.resolve(); await Promise.all([a,b]); await turn(); },
    info:() => client.getDiagnosticSnapshot(), writes:() => writes, reads:() => reads, turn };
}

for (const platform of ['Windows', 'Android']) {
  for (const kind of ['headWrite', 'batchWrite', 'headRead']) {
    test(platform + ' TT 时间事项 ' + kind + ' 在批读后按序完成，不重复写入', async t => {
      const q = await timeQueue(t,platform,kind);
      q.tick(15427);
      await q.turn();
      q.tick(21758);
      await q.release();
      const result = await q.result;
      assert.equal(result.code, undefined);
      assert.equal(result.revision, kind === 'headRead' ? 0 : 1);
      assert.equal(q.writes(),kind === 'headRead' ? 0 : 1);
      const trace = q.info().recallIO.queuedTime;
      assert.equal(trace.operation,kind);
      assert.equal(trace.dequeuedMs,37185);
      assert.equal(trace.queueCreditMs,37185);
      assert.deepEqual(trace.queueAtStart.batches.map(item=>item.source),['foundation','vectorQuery']);
      assert.equal(q.info().latestRootRead,undefined);
      assert.doesNotMatch(JSON.stringify(q.info()), /private/);
    });
  }
  for (const kind of ['headWrite','batchWrite']) {
    test(platform + ' TT 时间事项 ' + kind + ' 写入超时后只核对同一份结果', async t => {
      const q = await timeQueue(t,platform,kind,{holdWrite:true});
      await q.release(); await q.writeStart;
      q.tick(15001); await q.turn();
      assert.equal(q.reads(),3,'原生写入尚未完成，核对不能提前读');
      q.finishWrite();
      assert.equal((await q.result).revision,1);
      assert.equal(q.writes(),1);
      assert.equal(q.reads(),4);
      const snap = q.info();
      assert.equal(snap.recallIO.timedOutTime.operation,kind);
      assert.equal(snap.recallIO.timedOutTime.writeStartMs,0);
      if (kind==='batchWrite')assert.equal(snap.recallIO.timedOutTime.verification,'confirmed');
      assert.equal(snap.timedOutRootRead,undefined);
    });
  }
  test(platform + ' TT 时间事项回读内容不一致仍失败，不重写', async t => {
    const q = await timeQueue(t,platform,'batchWrite',{holdWrite:true,corrupt:true});
    await q.release(); await q.writeStart;
    q.tick(15001); await q.turn(); q.finishWrite();
    assert.equal((await q.result).code,'BACKEND_TIMEOUT');
    assert.equal(q.info().recallIO.timedOutTime.verification,'mismatch');
    assert.equal(q.reads(),4);
    assert.equal(q.writes(),1);
  });
  for (const [kind,opts,ms] of [['batchWrite',{},45001],['batchWrite',{timeoutMs:9000},9001],['recall',{},15001],['ordinary',{},15001]]) {
    test(platform + ' TT 时间事项限时 ' + kind + ' ' + ms + ' 不迟到读写', async t => {
      const q = await timeQueue(t,platform,kind,opts);
      q.tick(ms); await q.turn(); await q.release();
      assert.equal((await q.result).code,'BACKEND_TIMEOUT');
      assert.equal(q.writes(),0);
      assert.equal(q.reads(),2);
    });
  }
  test(platform + ' TT 时间事项等待 Web Lock 已过期，不启动写入', async t => {
    const q = await timeQueue(t,platform,'batchWrite',{webMs:15001});
    q.tick(37185); await q.release();
    assert.equal((await q.result).code,'BACKEND_TIMEOUT');
    assert.equal(q.reads(),2); assert.equal(q.writes(),0);
  });
  test(platform + ' TT 时间事项停止后取消排队中的写入', async t => {
    const q = await timeQueue(t,platform,'batchWrite');
    q.tick(20000); q.ctrl.abort(); await q.release();
    assert.equal((await q.result).name,'AbortError');
    assert.equal(q.writes(),0); assert.equal(q.reads(),2);
  });
}

// Large extractor checkpoints fall back to two serial inserts. The TT response
// may be lost with an immutable insert still holding the namespace lock.
function sealFixture() {
  const chatId='aaaa1111-aaaa-4aaa-8aaa-111111111111', now='2026-01-02T03:04:05.000Z';
  const common={schemaVersion:3,chatId,narrativeGeneration:crypto.randomUUID(),createdAt:now,updatedAt:now,recordStatus:'active',supersedes:null};
  const run={...common,recordType:'run',id:crypto.randomUUID(),mode:'localReextract',sessionEpoch:1,phase:'completed',startedAt:now,
    diagnostics:{kind:'extractor',note:'PRIVATE'},inputFloorIds:[],completedFloorIds:[],failedItems:[],preparedRecordRefs:[]};
  const checkpoint={...common,recordType:'checkpoint',id:crypto.randomUUID(),runId:run.id,parentCheckpointId:null,sealedAt:now,
    capabilities:{foundationReady:true,memoryReady:true,cseReady:false,recallReady:false},floorRange:{fromAssistantSeq:0,toAssistantSeq:0,floorIds:[]},
    inputFingerprints:[],producedRefs:{floors:[],floorMemories:[],entities:[],events:[],claims:[],knowledge:[],stateDeltas:[],currentStates:[],stateProjections:[],episodes:[],threads:[],indexes:[]},
    validation:{schemaValid:true,referencesValid:true,orderedReplayValid:true,stateFingerprint:'sha256:'+'c'.repeat(64)}};
  return {chatId,run,checkpoint};
}
for (const platform of ['Windows','Android']) {
  for(const mode of ['floor','late','checkpoint','different','revision','absent','cancel','before']){
    test(platform+' TT 摘要封存单写超时仅确认同一次提交 '+mode,{timeout:6000},async t=>{
      const {chatId,run,checkpoint}=sealFixture(), rows=new Map(), ctrl=new AbortController();
      if(mode==='checkpoint')checkpoint.producedRefs.indexes.push('x'.repeat(1048576));
      const started=Promise.withResolvers(), gate=Promise.withResolvers();
      t.after(()=>gate.resolve());
      let clock=0, writes=0, reads=0;
      install(t,'performance',{now:()=>clock});
      // Simulate just the native deadline. Keep real host yields between
      // packages so hashing can finish without racing a fixed number of turns.
      const schedule=globalThis.setTimeout, clear=globalThis.clearTimeout, deadlines=new Set();
      install(t,'setTimeout',(fn,ms,...args)=>{
        if(ms!==15000)return schedule(fn,ms,...args);
        deadlines.add(fn);return fn;
      });
      install(t,'clearTimeout',id=>{if(!deadlines.delete(id))clear(id);});
      const turn=()=>new Promise(resolve=>setImmediate(resolve));
      fakeTT(t,platform,async ({key})=>{
        reads++;
        if(mode==='before'&&key.startsWith('w-')){started.resolve();await gate.promise;}
        return rows.has(key)?{found:true,value:structuredClone(rows.get(key))}:{found:false};
      });
      globalThis.__TAURITAVERN__.api.extension.store.setJson=async ({key,value})=>{
        writes++;
        if(writes===(mode==='checkpoint'?2:1)){
          started.resolve();await gate.promise;
          if(mode==='absent')throw Error('failed native insert');
          const entry=value.rows?.[0][1]??value, slot=JSON.parse(entry.serialized);
          if(mode==='different')slot.current.data.diagnostics.note='unexpected';
          if(mode==='revision')slot.current.revision++;
          entry.serialized=JSON.stringify(slot);
        }
        rows.set(key,structuredClone(value));
      };
      const client=createBackendClient();
      const store=createFoundationStore({client:mode==='checkpoint'?client:{get:client.get,put:client.put},contextProvider:()=>({chatId})});
      const memory={schemaVersion:3,recordType:'floorMemory',chatId,id:crypto.randomUUID(),summary:'PRIVATE'};
      const result=(mode==='floor'
        ? client.put('chat-'+chatId,'v3-floor-memory-'+memory.id,memory,0,{ttSummaryWrite:true,signal:ctrl.signal})
        : persistRunCheckpoint(store,run,checkpoint,ctrl.signal)).catch(e=>e);
      await started.promise;
      const previousReads=reads;
      assert.equal(deadlines.size,1);
      clock=15367;[...deadlines][0]();await turn();
      assert.equal(reads,previousReads);
      if(mode==='cancel')ctrl.abort();
      gate.resolve();
      const end=await result, info=client.getDiagnosticSnapshot();
      assert.equal(deadlines.size,0);
      const success=mode==='late'||mode==='checkpoint'||mode==='floor';
      if(mode==='floor')assert.deepEqual(end.data,memory);
      else if(success)assert.equal(end,null);
      else assert.ok(['BACKEND_TIMEOUT','ABORT_ERR'].includes(end?.code)||end?.name==='AbortError',mode);
      assert.equal(writes,success&&mode!=='floor'?2:mode==='before'?0:1);
      const trace=info.recallIO.timedOutSummaryWrite;
      assert.equal(trace.operation,mode==='checkpoint'?'checkpointWrite':mode==='floor'?'floorMemoryWrite':'runWrite');
      assert.equal(trace.budgetMs,15000);
      assert.equal(trace.verification,success?'confirmed':mode==='before'?'notSubmitted':mode==='cancel'?'cancelled':mode==='absent'?'missing':'mismatch');
      assert.equal(trace.nativePutStartMs!=null,mode!=='before');
      assert.doesNotMatch(JSON.stringify(info),new RegExp(chatId+'|PRIVATE|'+run.id));
    });
  }
  test(platform+' TT 时间新写入同一锁内只查一次旧页，后续跳过已量过且放不下的页',async t=>{
    const {chatId}=sealFixture(),records=new Map(),reads=[];
    const ids=[];
    for(let i=0;ids.length<2;i++){
      const id='v3-time-batch-qa-'+i;
      if(/^[0-3]/.test(await sha256(id)))ids.push(id);
    }
    fakeTT(t,platform,async ({key})=>{
      reads.push(key);
      return records.has(key)?{found:true,value:structuredClone(records.get(key))}:{found:false};
    });
    const native=globalThis.__TAURITAVERN__.api.extension.store;
    const table='r-'+await sha256(JSON.stringify([NAMESPACE,'chat-'+chatId]));
    const row=['r-'+'0'.repeat(64),'x'.repeat(195000)];
    records.set('w-0',{format:'qqj-tt-page-v1',namespace:'qqj-bainiao-v1',table,key:'w-0',rows:[row]});
    native.listTables=async()=>[table];native.listKeys=async()=>[...records.keys()];
    native.setJson=async({key,value})=>{records.set(key,structuredClone(value));};
    const client=createBackendClient(), store=createTimeStore({client});
    for (const id of ids) {
      const data={schemaVersion:1,id,chatId,payload:'y'.repeat(2400)};
      assert.equal((await store.putBatch(chatId,data)).revision,1);
      assert.deepEqual((await client.get('chat-'+chatId,id)).data,data);
    }
    assert.equal(reads.filter(k=>k==='w-0').length,1);
    assert.deepEqual(records.get('w-0').rows,[row]);
  });
  test(platform+' TT 时间事项在找页时超时，不向原生提交或额外排队回读',async t=>{
    const {chatId}=sealFixture(), gate=Promise.withResolvers(), probe=Promise.withResolvers();
    let clock=0,reads=0,writes=0;
    t.after(()=>gate.resolve());
    install(t,'performance',{now:()=>clock});
    t.mock.timers.enable({apis:['setTimeout']});
    fakeTT(t,platform,async ({key})=>{
      reads++;
      if(key.startsWith('w-')){probe.resolve();await gate.promise;}
      return {found:false};
    });
    globalThis.__TAURITAVERN__.api.extension.store.setJson=async()=>{writes++;};
    const client=createBackendClient(), time=createTimeStore({client});
    const pending=time.putBatch(chatId,{schemaVersion:1,id:'v3-time-batch-qa',chatId}).catch(e=>e);
    await probe.promise;
    clock=15526;t.mock.timers.tick(clock);
    await new Promise(resolve=>setImmediate(resolve));
    gate.resolve();
    assert.equal((await pending).code,'BACKEND_TIMEOUT');
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual([reads,writes],[2,0]);
    const trace=client.getDiagnosticSnapshot().recallIO.timedOutTime;
    assert.equal(trace.pageProbe,1);
    assert.equal(trace.verification,'notSubmitted');
    assert.equal(trace.nativePutStartMs,undefined);
  });
}

// Two independent callers. Their labels are synthetic, not recovered from old traces.
async function summaryQueue(t, platform, { summaryCheck = true, rootMs = 1911, timeoutMs, webMs = 0,
  mixed = false, firstSource = 'foundation', firstType = 'entity' } = {}) {
  let clock = 0, nativeCalls = 0, lockCalls = 0;
  const wait = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => { for (const blocker of wait) blocker.resolve(); });
  const first = Promise.withResolvers(), second = Promise.withResolvers(), queued = Promise.withResolvers();
  install(t, 'performance', { now: () => clock });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = ms => { clock += ms; t.mock.timers.tick(ms); };
  fakeTT(t, platform, async () => {
    const i = nativeCalls++;
    if (i < 2) {
      (i ? second : first).resolve();
      await wait[i].promise;
      return { found: false };
    }
    tick(rootMs);
    return { found: true, value: { format: 'qqj-tt-record-v1', namespace: NAMESPACE, collection: 'private-id',
      recordId: 'v3-root', trash: [], current: { schemaVersion: 1, revision: 7, generationId: 'qa', createdAt: '', updatedAt: '', data: {} } } };
  }, { async request(_, run) { if (++lockCalls === 3) tick(webMs); return run(); } });
  const a = createBackendClient(), b = createBackendClient({ timeoutMs });
  const one = mixed ? a.get('private-id', 'v3-entity-private', { timeRead: { mark() {} } }).catch(error => error)
    : a.getMany('private-id', ['v3-entity-private'], { ttBatchSource: firstSource, ttBatchType: firstType });
  await first.promise;
  tick(4718);
  const two = a.getMany('private-id', ['qqj-vector-shard-private'], { ttBatchSource: 'vectorQuery',
    ttBatch: { window: () => ({ issue() {}, returned() {}, mark: phase => { if (phase === 'queued') queued.resolve(); } }) } });
  await queued.promise;
  const controller = new AbortController();
  const root = b.get('private-id', 'v3-root', { summaryCheck, signal: controller.signal }).catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  async function release(rest = 0) {
    wait[0].resolve(); await second.promise; tick(rest); wait[1].resolve();
    await Promise.all([one, two]);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { tick, release, root, controller, jump: ms => { clock += ms; },
    nextRoot: () => b.get('private-id', 'v3-root'), snapshot: () => b.getDiagnosticSnapshot(),
    trace: () => b.getDiagnosticSnapshot().latestRootRead, calls: () => nativeCalls };
}

for (const platform of ['Android', 'Windows']) {
  test(platform + ' TT 摘要核验在两个批读后等待 37185ms，按序只读取一次新版本', async t => {
    const q = await summaryQueue(t, platform);
    q.tick(15427);
    await q.release(21758);
    const result = await q.root;
    const trace = q.trace();
    assert.equal(trace.dequeuedMs, 37185);
    assert.equal(result.revision, 7, result.code);
    assert.equal(q.calls(), 3);
    assert.equal(trace.nativeStartMs, 37185);
    assert.equal(trace.settledMs, 39096);
    assert.equal(trace.queueCreditMs, 37185);
    assert.equal(trace.effectiveBudgetMs, 52185);
    assert.deepEqual(trace.queueAtStart.batches.map(b => [b.source, b.phase, b.size]),
      [['foundation', 'entered', 1], ['vectorQuery', 'queued', 1]]);
    assert.equal(trace.queueAtStart.batches[0].type, 'entity');
    assert.doesNotMatch(JSON.stringify(trace), /private|qqj-vector-shard|entity-/);
    await q.nextRoot();
    assert.equal(q.snapshot().queuedSummaryRootRead.requestId, trace.requestId);
    assert.notEqual(q.trace().requestId, trace.requestId);
  });

  test(platform + ' TT 摘要遇到单读与批读混排仍按原始期限退出', async t => {
    const q = await summaryQueue(t, platform, { mixed: true });
    q.tick(15001);
    assert.equal((await q.root).code, 'BACKEND_TIMEOUT');
    assert.deepEqual(q.trace().queueAtStart.counts, { read: 1, batchRead: 1 });
    assert.equal(q.trace().queueLimitMs, undefined);
    await q.release();
    assert.equal(q.calls(), 2);
  });

  test(platform + ' TT 摘要计时器晚到也不放行，未知批读标签和类型不进入诊断', async t => {
    const q = await summaryQueue(t, platform, { firstSource: 'private-source', firstType: 'private-type' });
    q.jump(45001);
    await q.release();
    assert.equal((await q.root).code, 'BACKEND_TIMEOUT');
    assert.equal(q.calls(), 2);
    assert.equal(q.trace().queueAtStart.batches[0].source, 'other');
    assert.doesNotMatch(JSON.stringify(q.snapshot()), /private/);
  });

  test(platform + ' TT 摘要等待有上限，超时后不读也不重发', async t => {
    const q = await summaryQueue(t, platform);
    q.tick(45001);
    assert.equal((await q.root).code, 'BACKEND_TIMEOUT');
    await q.release();
    assert.equal(q.trace().queueAtTimeout.batches.length, 2);
    assert.equal(q.calls(), 2);
  });

  test(platform + ' TT 排队取消后不执行摘要根读取', async t => {
    const q = await summaryQueue(t, platform);
    q.tick(20000);
    q.controller.abort();
    const cancelled = await q.root;
    await q.release();
    assert.equal(cancelled.name, 'AbortError');
    assert.equal(q.calls(), 2);
  });

  test(platform + ' TT 队列补偿不延长原生读取或 Web Lock 时间', async t => {
    const q = await summaryQueue(t, platform, { webMs: 3000, rootMs: 12001 });
    q.tick(37185); await q.release();
    assert.equal((await q.root).code, 'BACKEND_TIMEOUT');
    assert.equal(q.trace().nativeStartMs, 40185);
    assert.equal(q.trace().timerMs, 52186);
    assert.equal(q.calls(), 3);
  });

  for (const [name, options, budget] of [['普通根读取', { summaryCheck: false }, 15000], ['自定义超时', { timeoutMs: 9000 }, 9000]]) {
    test(platform + ' TT 两项批读不改变' + name, async t => {
      const q = await summaryQueue(t, platform, options);
      q.tick(budget + 1);
      assert.equal((await q.root).code, 'BACKEND_TIMEOUT');
      await q.release();
      assert.equal(q.calls(), 2);
      assert.equal(q.trace().effectiveBudgetMs, undefined);
    });
  }

  test(platform + ' TT 两笔读取排在根记录前，保留原顺序并给实际读取留出时间', async t => {
    let now = 0, calls = 0, locks = 0;
    const gates = Array.from({ length: 3 }, () => ({ started: Promise.withResolvers(), end: Promise.withResolvers() }));
    install(t, 'performance', { now: () => now });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tick = ms => { now += ms; t.mock.timers.tick(ms); };
    fakeTT(t, platform, async () => {
      const gate = gates[calls++];
      gate.started.resolve();
      return gate.end.promise;
    }, { async request(_, fn) { if (++locks === 3) tick(650); return fn(); } });
    const client = createBackendClient();
    const read = id => client.get('synthetic', id);
    const first = assert.rejects(read('v3-entity-private'), { status: 404 });
    await gates[0].started.promise;
    const second = assert.rejects(read('v3-floor-memory-private'), { status: 404 });
    const root = read('v3-root').catch(error => error);
    await new Promise(resolve => setImmediate(resolve));
    tick(6315);
    gates[0].end.resolve({ found: false });
    await gates[1].started.promise;
    tick(7000);
    gates[1].end.resolve({ found: false });
    await gates[2].started.promise;
    tick(4513);
    gates[2].end.resolve({ found: true, value: { format: 'qqj-tt-record-v1', namespace: NAMESPACE, collection: 'synthetic',
      recordId: 'v3-root', trash: [], current: { schemaVersion: 1, revision: 7, generationId: 'qa', createdAt: '', updatedAt: '', data: {} } } });
    await Promise.all([first, second]);
    const result = await root;
    assert.equal(result.revision, 7, result.code);
    const trace = client.getDiagnosticSnapshot().latestRootRead;
    assert.deepEqual(trace.queueAtStart.readTypes, { entity: 1, floorMemory: 1 });
    assert.equal(trace.nativeStartMs, 13965);
    assert.equal(trace.nativeEndMs, 18478);
    assert.equal(trace.queueCreditMs, 13315);
    assert.equal(trace.effectiveBudgetMs, 28315);
    assert.equal(calls, 3);
    assert.doesNotMatch(JSON.stringify(trace), /private|synthetic/);
  });

  test(platform + ' 时间读取共享锁不提前释放，超时不撤销后台读取，提交归属可区分', async t => {
    const hold = Promise.withResolvers(), entered = Promise.withResolvers();
    let calls = 0;
    fakeTT(t, platform, async () => {
      ++calls; entered.resolve();
      return hold.promise;
    });
    const backend = createBackendClient(), store = createTimeStore({ client: backend });
    const check = createProjectionCheck('commit', null, 15000);
    check.step('read');
    const foreground = store.read('private-id', { timeCheck: check });
    await entered.promise;
    const background = store.read('private-id');
    const timing = check.finish('timeout');
    assert.equal(timing.read.joins, 1);
    assert.equal(timing.read.reads, 1);
    const commit = createTtTiming().commit('cse', 0);
    const root = assert.rejects(backend.get('private-id', 'v3-root', { ttCommit: commit }), { status: 404 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1, '超时不能提早放锁让后继进入');
    hold.resolve({ found: false });
    assert.equal(await foreground, null);
    assert.deepEqual((await background).batches, []);
    await root; commit.end();
    const { recallIO } = backend.getDiagnosticSnapshot();
    assert.equal(recallIO.timeRead.id, timing.read.id);
    assert.equal(recallIO.timeRead.owner, 'commit');
    assert.equal(recallIO.cse.method, 'GET');
    const trace = createTimeReadTrace(8, 'source', 2, null);
    const batchCheck = createProjectionCheck('source');
    trace.observe(batchCheck, false);
    const items = await backend.getMany('private-id', ['v3-time-batch-a', 'v3-time-batch-b'], { ttBatch: trace, timeRead: trace });
    assert.equal(items.length, 2);
    assert.ok(batchCheck.finish('ready').read.windows >= 1);
    assert.equal(backend.getDiagnosticSnapshot().recallIO.timeRead.id, 8);
    assert.doesNotMatch(JSON.stringify(backend.getDiagnosticSnapshot()), /private-id|time-batch-a/);
  });

  test(platform + ' 首次与重进分别计时，后台与迟到回调不串入后一次，停用清理监听', t => {
    const handlers = new Map();
    const document = {
      hidden: false,
      addEventListener(type, fn) { assert.equal(handlers.has(type), false); handlers.set(type, fn); },
      removeEventListener(type, fn) { assert.equal(handlers.get(type), fn); handlers.delete(type); },
    };
    install(t, 'document', document);
    let time = 0;
    install(t, 'performance', { now: () => time });
    fakeTT(t, platform, async () => ({ found: false }));
    const timing = createTtTiming();
    t.after(() => timing.bind(false));
    for (let i = 0; i < 10; i++) {
      timing.bind(true); timing.bind(true);
      assert.equal(handlers.size, 1);
      timing.bind(false);
      assert.equal(handlers.size, 0);
    }
    timing.bind(true);
    handlers.get('click')({ target: { closest: selector => selector.startsWith('#chat') ? { getAttribute: () => 'private-file' } : null } });
    assert.equal(timing.opening(),true);
    time = 150; timing.change('private-file');
    assert.equal(timing.opening(),true);
    time = 200; const first = timing.begin();
    time = 240; document.hidden = true; handlers.get('visibilitychange')({ type: 'visibilitychange' });
    time = 1100; handlers.get('freeze')({ type: 'freeze' });
    time = 5700; document.hidden = false; handlers.get('resume')({ type: 'resume' });
    time = 6000; first.snapshot();
    assert.equal(timing.opening(),true);
    time = 6400; first.finish('idle');
    assert.equal(timing.opening(),false);
    const { open } = timing.snapshot();
    assert.equal(open.origin, 'recentClick');
    assert.equal(open.eventMs, 150);
    assert.equal(open.startMs, 200);
    assert.equal(open.snapshotMs, 6000);
    assert.equal(open.syncMs, 400);
    assert.equal(open.maxHeartbeatGapMs, 4600);
    assert.ok(open.freezeAt && open.resumeAt);
    assert.equal(handlers.size, 1);
    timing.change('private-file');
    const next = timing.begin();
    time = 6800; next.snapshot(); time = 6900; next.finish('idle');
    first.finish('stale');
    const result = timing.snapshot();
    assert.equal(result.previous.totalMs, 6400);
    assert.equal(result.open.totalMs, 500);
    assert.equal(result.open.origin, 'chatChanged');
    assert.doesNotMatch(JSON.stringify(result), /private-file/);
    timing.bind(false);
    assert.equal(handlers.size, 0);
  });

  test(platform + ' 超时根读取能区分前置读、Web Lock、提交队列和原生调用', async t => {
    const hold = Promise.withResolvers(), started = Promise.withResolvers();
    let count = 0, calls = 0;
    const locks = { async request(_, fn) { calls++; return fn(); } };
    fakeTT(t, platform, async () => {
      count++;
      started.resolve();
      return hold.promise;
    }, locks);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const timing = createTtTiming();
    const a = createBackendClient({ timeoutMs: 60000 }), b = createBackendClient();
    const commit = timing.commit('memory', 1);
    commit.start();
    const original = assert.rejects(a.get('private-id', 'v3-root'), { status: 404 });
    await started.promise;
    const timeout = assert.rejects(b.get('private-id', 'v3-root', { ttCommit: commit }), { code: 'BACKEND_TIMEOUT' });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(15001);
    await timeout;
    commit.end();
    const record = b.getDiagnosticSnapshot().timedOutRootRead;
    assert.equal(record.queueAtTimeout.counts.rootRead, 1);
    assert.equal(record.queueAtStart.first.phase, 'entered');
    assert.equal(record.nativeStartMs, undefined);
    assert.equal(record.commit.ahead, 1);
    assert.ok(record.commit.beforeGetMs >= record.commit.queueMs);
    hold.resolve({ found: false });
    await original;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(count, 1);
    assert.equal(calls, 1, '已取消读取不再申请 Web Lock');
    assert.doesNotMatch(JSON.stringify(record), /private-id/);
  });
}

test('根记录补回排队时间后仍有硬上限，迟到的原生结果不抢锁也不补读', async t => {
  let now = 0, count = 0;
  const entered = Promise.withResolvers(), first = Promise.withResolvers(), second = Promise.withResolvers(), late = Promise.withResolvers();
  install(t, 'performance', { now: () => now });
  fakeTT(t, 'Windows', async () => {
    count++;
    if (count === 1) { entered.resolve(); return first.promise; }
    if (count === 2) { second.resolve(); return late.promise; }
    return { found: false };
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = ms => { now += ms; t.mock.timers.tick(ms); };
  const client = createBackendClient();
  const earlier = assert.rejects(client.get('qa', 'v3-entity-test'), { status: 404 });
  await entered.promise;
  const timedOut = assert.rejects(client.get('qa', 'v3-root'), { code: 'BACKEND_TIMEOUT' });
  await new Promise(resolve => setImmediate(resolve));
  tick(14000);
  first.resolve({ found: false });
  await second.promise;
  tick(14999);
  assert.equal(client.getDiagnosticSnapshot().timedOutRootRead, undefined);
  tick(1);
  await timedOut;
  assert.equal(client.getDiagnosticSnapshot().timedOutRootRead.timerMs, 29000);
  const following = assert.rejects(client.get('qa', 'v3-root'), { status: 404 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 2);
  tick(250);
  late.resolve({ found: false });
  await Promise.all([earlier, following]);
  assert.equal(count, 3);
  assert.equal(client.getDiagnosticSnapshot().timedOutRootRead.nativeEndMs, 29250);
});

for (const platform of ['Windows','Android']) test(platform + ' TT 首笔开档保留脱敏的前序批读，后续根请求不覆盖', async t => {
  const hold = Promise.withResolvers(), started = Promise.withResolvers();
  fakeTT(t, platform, async () => {
    started.resolve();
    await hold.promise;
    return { found: false };
  }, { async request(_, fn) { return fn(); } });
  const { chatId } = sealFixture();
  const client = createBackendClient(), timing = createTtTiming();
  t.after(() => { hold.resolve(); timing.cancel(); });
  const store = createFoundationStore({ client, contextProvider: () => ({ chatId }) });
  const ttOpen = timing.begin();
  const batch = client.getMany('chat-' + chatId, ['qqj-vector-shard-qa'], { ttBatchSource: 'vectorQuery' });
  await started.promise;
  const first = store.readReachable({ mode: 'projection', ttOpen });
  for (let i = 0; i < 20 && !client.getDiagnosticSnapshot().latestRootRead?.queueAtStart; ++i)
    await new Promise(resolve => setImmediate(resolve));
  hold.resolve();
  await Promise.all([batch, first]);
  await store.readRoot();
  const { open } = timing.snapshot();
  assert.equal(client.getDiagnosticSnapshot().latestRootRead.requestId, 2);
  const queue = open.rootReads[0].queueAtStart;
  assert.equal(queue.counts.batchRead, 1);
  assert.deepEqual(queue.batchSources, ['vectorQuery']);
  assert.ok(!JSON.stringify(open).includes(chatId));
  assert.doesNotMatch(JSON.stringify(open), /qqj-vector-shard-qa/);
});

for (const platform of ['Windows', 'Android']) test(platform + ' TT 生成后长任务和心跳分别记录，隐藏、换轮和超时停止', t => {
  fakeTT(t, platform, async () => assert.fail());
  let clock = 0, observers = 0, callback;
  install(t, 'performance', { now: () => clock });
  const doc = new EventTarget();
  doc.hidden = false;
  install(t, 'document', doc);
  t.mock.timers.enable({ apis: ['setInterval'] });
  install(t, 'PerformanceObserver', class {
    static supportedEntryTypes = ['longtask'];
    constructor(fn) { callback = fn; }
    observe() { observers++; }
    takeRecords() { return []; }
    disconnect() { observers--; }
  });
  const timing = createTtTiming();
  t.after(() => timing.cancel());
  timing.begin().finish('idle');
  const run = stopped => {
    const gen = timing.generationStart();
    timing.intercept('normal', gen)('ready');
    timing.endGeneration(stopped, gen);
  };
  clock = 100;
  run(false);
  assert.equal(observers, 1);
  callback({ getEntries: () => [
    { startTime: 5, duration: 50 }, { startTime: 70, duration: 75 },
    { startTime: 200, duration: 120, name: 'private' },
  ] });
  clock += 1200;
  t.mock.timers.tick(250);
  const first = timing.snapshot().open.send;
  assert.equal(first.afterGeneration.maxHeartbeatGapMs, 1200);
  assert.equal(first.afterGeneration.maxTaskMs, 120);
  assert.equal(first.afterGeneration.maxTaskAtMs, 100);
  assert.equal(first.afterGeneration.taskCount, 2);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(observers, 0);
  doc.hidden = false;
  run(false); run(false);
  assert.equal(observers, 1);
  clock += 91000;
  t.mock.timers.tick(250);
  assert.equal(observers, 0);
  assert.equal(timing.snapshot().open.send.afterGeneration.observedMs, 90000);
  run(true);
  assert.equal(timing.snapshot().open.send.afterGeneration, undefined);
  run(false); timing.change('next');
  assert.equal(observers, 0);
});

test('TT 翻页单列关联回执的异步保存，避免叠入本轮或首发', () => {
  const firstSend = { type: 'normal', vectorAtIntercept: {}, interceptorDurationMs: 53460 };
  const send = { type: 'swipe', interceptorDurationMs: 3279,
    attempts: [{ attempt: 1, receiptMs: 8512, stages: { receiptCheck: 132, receiptTime: 141 } }] };
  const report = describeTiming({ vectorState: {}, firstSend, send, sendCount: 2 });
  assert.match(report.最近一次, /3279ms/);
  assert.match(report.最近一次关联回执保存, /8512ms.*不与本次拦截相加/);
  assert.match(report.最近一次回执分项, /回执校验 132ms.*时间核验 141ms/);
  assert.doesNotMatch(report.首发 + report.最近一次 + report.最近一次回执分项, /8512/);
});

test('TT 推敲诊断不拼接相邻改写，限定原因且切档清空', () => {
  const timing = createTtTiming();
  timing.rewriteProbe('foundation', 7);
  timing.rewriteProbe('recall', 7);
  timing.rewriteProbe('storage-management', 9, false);
  const check = timing.snapshot().lastRewriteCheck;
  assert.equal(check.ticket, false);
  assert.equal(check.blocker, 'storage-management');
  let wait = timing.snapshot().rewriteWait;
  assert.equal(wait.first, 'foundation');
  assert.equal(wait.last, 'recall');
  assert.equal(wait.probes, 2);
  timing.rewriteProbe('private-value', 8);
  timing.rewriteProbe(null, 8);
  wait = timing.snapshot().rewriteWait;
  assert.equal(wait.first, 'floor-memory');
  assert.equal(wait.probes, 1);
  assert.equal(wait.released, true);
  assert.ok(!JSON.stringify(wait).includes('private-value'));
  timing.change('other');
  assert.equal(timing.snapshot().rewriteWait, undefined);
  assert.equal(timing.snapshot().lastRewriteCheck, undefined);
});

test('召回心跳按阶段记录，取消后及时清理，复制只公开固定分类', t => {
  const handlers = new Map();
  let now = 0;
  install(t, 'document', { hidden: false, addEventListener: (key, fn) => handlers.set(key, fn), removeEventListener: key => handlers.delete(key) });
  install(t, 'performance', { now: () => now });
  for (let i = 0; i < 10; i++) {
    const controller = new AbortController(), timings = {};
    const watch = observeRecallWork(timings, controller.signal);
    now += 12; watch.mark('source');
    now += 36; watch.mark('history');
    handlers.get('visibilitychange')({ type: 'visibilitychange' });
    now += 500; watch.mark('model');
    controller.abort(); watch.end();
    now += 5000; watch.mark('verify');
    assert.equal(handlers.size, 0);
    const trace = projectionDiagnostic(timings).recallWork;
    assert.deepEqual(trace.stages, { input: 12, source: 36, history: 500, model: 0 });
    assert.equal(trace.maxHeartbeatGapMs, 500);
    assert.equal(trace.from, 'history');
    assert.equal(trace.to, 'model');
    timings.recallWork.stages.privateId = 1;
    timings.recallWork.to = 'privateId';
    assert.doesNotMatch(JSON.stringify(projectionDiagnostic(timings)), /privateId/);
  }
});

test('WebView 定时器晚到时拒绝过期读取，不重置事件循环已经耗掉的期限', async t => {
  let now = 0, calls = 0;
  install(t, 'performance', { now: () => now });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fakeTT(t, 'Android', async () => {
    calls++;
    now += 15600; // 模拟主线程恢复时积压的原生回调先于定时器交付。
    return { found: false };
  });
  const client = createBackendClient();
  await assert.rejects(client.get('qa', 'v3-root'), { code: 'BACKEND_TIMEOUT' });
  const failed = client.getDiagnosticSnapshot().timedOutRootRead;
  assert.equal(failed.lateMs, 600);
  assert.equal(failed.queueCreditMs, undefined);
  assert.equal(calls, 1);
  await assert.rejects(client.get('qa', 'v3-entity-qa'), { status: 404 });
  assert.equal(calls, 2);
});

test('按每八条统计实际页、重复、先后批次与耗时，诊断不记录正文和键', t => {
  let time = 0;
  install(t, 'performance', { now: () => time });
  const timing = createTtTiming(), trace = timing.begin();
  const batch = trace.batch('floor', true, 64, 50);
  for (const part of [batch, batch, trace.batch('floor', true, 64, 40), trace.batch('floorMemory', false, 4, 4)]) {
    const meter = part.window();
    meter.mark('queued'); time += 5; meter.mark('entered'); meter.issue('sensitive-page');
    time += 20; meter.returned({ rows: [['secret', { serialized: '甲乙abc' }]] });
    time += 3; meter.mark('leaving');
  }
  trace.snapshot(); trace.finish('idle');
  const { open: { io, cache } } = timing.snapshot();
  assert.deepEqual(cache.floor, { hit: 38, miss: 90, manifest: true });
  assert.equal(io.windows, 4);
  assert.equal(io.pages, 4);
  assert.equal(io.estimatedBytes, 36);
  assert.equal(io.repeatAcrossBatches, 1);
  assert.equal(io.repeatAcrossTypes, 1);
  assert.equal(io.repeatWithinBatch, 1);
  assert.equal(io.nativeMs, 80);
  assert.equal(io.heldMs, 92);
  assert.equal(io.waitMs, 20);
  assert.equal(io.tailMs, 12);
  assert.equal(io.slowest.nativeMs, 20);
  assert.doesNotMatch(JSON.stringify(timing.snapshot()), /sensitive-page|secret|甲乙/);
});

test('TT 等待 Web Lock 时超时，获锁后放弃过期读取，后续请求仍按序执行', async t => {
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  let locks = 0, reads = 0;
  fakeTT(t, 'Windows', async () => { reads++; return { found: false }; }, {
    async request(_, fn) {
      if (++locks === 1) {
        waiting.resolve();
        await release.promise;
      }
      return fn();
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = createBackendClient();
  const read = () => client.get('synthetic', 'v3-root');
  const timeout = assert.rejects(read(), { code: 'BACKEND_TIMEOUT' });
  await waiting.promise;
  t.mock.timers.tick(15001);
  await timeout;
  const trace = client.getDiagnosticSnapshot().timedOutRootRead;
  assert.ok(trace.webLockMs >= trace.dequeuedMs);
  assert.equal(trace.enteredMs, undefined);
  assert.equal(trace.nativeStartMs, undefined);
  const retry = assert.rejects(read(), { status: 404 });
  await new Promise(resolve => setImmediate(resolve));
  const queued = client.getDiagnosticSnapshot().latestRootRead.queueAtStart;
  release.resolve();
  await retry;
  assert.equal(queued.first.phase, 'webLock');
  assert.equal(locks, 2);
  assert.equal(reads, 1);
  assert.equal(client.getDiagnosticSnapshot().timedOutRootRead.nativeStartMs, undefined);
});

test('开档仅接受唯一同源正文资源，分开记录拦截器、浏览器发起和请求开始', t => {
  let time = 10;
  const rows = [];
  install(t, 'location', { origin: 'https://tt.invalid' });
  install(t, 'performance', { now: () => time, getEntriesByType: type => type === 'resource' ? rows : [] });
  const timing = createTtTiming();
  const open = timing.begin();
  t.after(() => timing.cancel());
  open.finish('idle');
  assert.equal(timing.intercept('quiet'), undefined);
  const done = timing.intercept('normal');
  time = 13;
  timing.prepare()('ready');
  time = 15.6;
  done();
  const read = () => timing.snapshot().open.send;
  const sample = { initiatorType: 'fetch', name: 'https://tt.invalid/api/backends/chat-completions/generate?secret=hidden',
    startTime: 15.7, fetchStart: 17, requestStart: 18 };
  rows.push({ ...sample, startTime: 15.55 }, { ...sample, name: sample.name.replace('tt.invalid', 'other.invalid') });
  time = 20;
  timing.endGeneration(false);
  rows.push({ ...sample, startTime: 21 });
  assert.equal(read().http.status, 'unobserved');
  rows.push(sample);
  assert.equal(read().firstPrepareReadyMs, 3);
  assert.deepEqual(read().http, { status: 'resourceCandidate', fetchStartMs: 7, requestStartMs: 8 });
  assert.doesNotMatch(JSON.stringify(read()), /secret|invalid|hidden/);
  rows.push({ ...sample });
  assert.equal(read().http.status, 'ambiguous');
  timing.intercept('normal')();
  timing.endGeneration(true);
  assert.equal(read().http.status, 'unobserved');
});

test('开档切换取消帧采样，迟到的向量和准备结果不会记入新聊天', t => {
  const frames = new Map();
  let serial = 0;
  install(t, 'requestAnimationFrame', cb => { frames.set(++serial, cb); return serial; });
  install(t, 'cancelAnimationFrame', id => frames.delete(id));
  const timing = createTtTiming(), old = timing.begin();
  t.after(() => timing.cancel());
  old.target = 'chat-one';
  const vector = timing.vector(old.target), prepare = timing.prepare();
  assert.equal(frames.size, 1);
  timing.change('second');
  assert.equal(frames.size, 0);
  const next = timing.begin();
  next.target = 'chat-two';
  vector.finish('unchanged');
  prepare('ready');
  assert.equal(timing.vector(old.target), undefined);
  assert.equal(timing.snapshot().open.vector, undefined);
  assert.equal(timing.snapshot().open.firstPrepareReadyMs, undefined);
  next.finish('idle');
  assert.equal(frames.size, 0);
});

test('跨楼向量只记录当前开档的重叠时长，不带出旧聊天或迟到状态', t => {
  let clock = 0;
  install(t, 'performance', { now: () => clock });
  const timing = createTtTiming(), old = timing.begin();
  t.after(() => timing.cancel());
  old.target = 'sensitive-previous';
  const prior = timing.vector(old.target);
  old.finish('idle');
  clock = 100;
  timing.change('new');
  const current = timing.begin();
  current.target = 'sensitive-next';
  clock = 135;
  current.stage('candidateScanMs', 100);
  clock = 240;
  prior.finish('unchanged');
  const data = timing.snapshot().open;
  assert.deepEqual(data.priorVector, { observedMs: 0, scanEndMs: 35, endMs: 140, afterScanMs: 105 });
  assert.equal(data.vector, undefined);
  assert.doesNotMatch(JSON.stringify(data), /sensitive|unchanged/);
  timing.change('another');
  assert.equal(timing.begin().data.priorVector, undefined);
});

test('前一轮在扫描结束前完成时记录零重叠，切第二个档不串值', t => {
  const timing = createTtTiming(), start = timing.begin();
  t.after(() => timing.cancel());
  start.target = 'old';
  const vector = timing.vector('old');
  timing.change('b');
  const retired = timing.begin();
  timing.change('c');
  const last = timing.begin();
  vector.finish('unchanged');
  last.stage('candidateScanMs', performance.now());
  assert.equal(retired.data.priorVector.endMs, undefined);
  assert.equal(last.data.priorVector.afterScanMs, 0);
});

test('切档前任务可在事件与读取之间结束，早发、后发和丢失的宿主事件不会互盖', t => {
  let at = 0;
  install(t, 'performance', { now: () => at });
  const timing = createTtTiming();
  t.after(() => timing.cancel());
  const a = timing.begin(); a.target = 'private-A';
  const old = timing.vector(a.target);
  a.finish('idle');
  at = 4; timing.change('private-B');
  at = 6; const gen = timing.generationStart();
  at = 7; old.finish('secret');
  at = 9; const first = timing.intercept('normal', gen);
  const early = timing.snapshot();
  assert.equal(early.open.send, undefined);
  assert.equal(early.pending.firstSend.vectorAtIntercept.prior, 'finished');
  at = 12; const b = timing.begin();
  assert.equal(timing.snapshot().pending, undefined);
  b.target = 'private-B';
  at = 15; const prepared = timing.prepare();
  at = 22; prepared('ready');
  const query = timing.query();
  query({ status: 'ready', timings: { indexLoadMs: 4, queryRequestMs: 7, private: 9 }, chatId: 'private-query' });
  first.attempt({ sourceMs: 7, private: 'leak', recallWork: { stages: { model: 12, private: 66 } },
    preparationAttempts: [{ phase: 'source', rootMs: 2, url: 'secret' }] }, 1);
  at = 43; first('ready');
  at = 50; timing.endGeneration(false, gen);
  const firstRecord = timing.snapshot().open.firstSend;
  assert.equal(firstRecord.vectorAtHostStart.prior, 'running');
  assert.equal(firstRecord.vectorAtIntercept.prior, 'finished');
  assert.equal(firstRecord.hostToInterceptorMs, 3);
  assert.equal(firstRecord.interceptorDurationMs, 34);
  assert.equal(firstRecord.prepareWaitMs, 7);
  assert.equal(firstRecord.afterInterceptorMs, 7);
  assert.deepEqual(firstRecord.queries[0].stages, { indexLoadMs: 4, queryRequestMs: 7 });
  query({ status: 'late' });
  const same = timing.vector(b.target);
  const gen2 = timing.generationStart();
  const second = timing.intercept('normal', gen2);
  at = 70; timing.endGeneration(true, gen);
  assert.equal(timing.snapshot().open.send.endMs, undefined);
  same.finish('unchanged');
  at = 90; second('skipped');
  timing.endGeneration(true, gen2);
  const snapshot = timing.snapshot().open;
  assert.equal(snapshot.sendCount, 2);
  assert.deepEqual(snapshot.firstSend, firstRecord);
  assert.equal(snapshot.send.vectorAtIntercept.any, 'running');
  assert.equal(snapshot.send.vectorAtIntercept.prior, 'finished');
  assert.equal(snapshot.send.vectorAtRelease.any, 'finished');
  assert.equal(snapshot.send.interrupted, true);
  assert.doesNotMatch(JSON.stringify(snapshot), /private|leak|secret/);
  timing.change('C');
  const c = timing.begin(); c.finish('idle');
  assert.equal(timing.snapshot().open.firstSend, undefined);
});

test('重叠向量结束时间取最后一项，未观测与已经结束分开，迟到数据不串新档', t => {
  let at = 0;
  install(t, 'performance', { now: () => at });
  const timing = createTtTiming();
  t.after(() => timing.cancel());
  const open = timing.begin();
  assert.equal(timing.snapshot().open.vectorState.now, 'notObserved');
  const one = timing.trackJob(), two = timing.trackJob();
  open.finish('idle');
  timing.change('two');
  const b = timing.begin();
  const done = timing.intercept('normal');
  at = 10; one(); one();
  assert.equal(timing.snapshot().open.vectorState.priorNow, 'running');
  at = 16; two();
  assert.equal(timing.snapshot().open.priorVector.endMs, 16);
  assert.equal(timing.snapshot().open.vectorState.priorNow, 'finished');
  b.finish('idle');
  timing.change('three');
  timing.begin();
  done('secret');
  assert.equal(timing.snapshot().open.send, undefined);
});

test('首个非空流式事件只记一次，资源计时已满时保留同轮候选，不复制路径和请求', t => {
  let clock = 30;
  install(t, 'performance', { now: () => clock, timeOrigin: 1000, getEntriesByType: () => [] });
  const timing = createTtTiming();
  t.after(() => timing.cancel());
  timing.begin().finish('idle');
  const generation = timing.generationStart();
  const finish = timing.intercept('normal', generation);
  timing.streamStarted();
  clock = 40; finish('ready');
  clock = 65; timing.streamStarted();
  clock = 79; timing.streamStarted();
  const row = { label: '生成请求', startedAt: 1042, requestStartedAt: 1044, responseStartedAt: 1061, name: 'private' };
  const read = () => ({ status: 'complete', droppedCount: 0, requests: [{ ...row, startedAt: 1038 }, row] });
  clock = 80; timing.endGeneration(false, generation, read);
  const first = timing.snapshot().open.firstSend;
  assert.equal(first.toFirstStreamMs, 25);
  assert.equal(first.afterInterceptorMs, 40);
  assert.deepEqual(first.http, { status: 'resourceCandidate', fetchStartMs: 12, requestStartMs: 14, responseWaitMs: 17 });
  assert.doesNotMatch(JSON.stringify(first), /private|生成请求/);
  timing.change('another');
  timing.begin().finish('idle');
  const generation2 = timing.generationStart();
  timing.intercept('normal', generation2)('ready');
  clock = 130;
  const candidate = { ...row, startedAt: 1092 };
  timing.endGeneration(false, generation2, () => ({ status: 'complete', requests: [candidate, candidate] }));
  assert.equal(timing.snapshot().open.firstSend.http.status, 'ambiguous');
  assert.equal(timing.snapshot().open.firstSend.vectorAtIntercept.any, 'notObserved');
});

for (const platform of ['Windows', 'Android']) {
  test(platform + ' TT 开档根计时保留首笔、锁等待和原生耗时，不串后续或新会话', async t => {
    let now = 0, slow = true;
    install(t, 'performance', { now: () => now });
    fakeTT(t, platform, async () => {
      now += slow ? 115 : 3;
      return { found: false };
    }, { async request(_, run) { if (slow) now += 701; return run(); } });
    const { chatId } = sealFixture();
    const timing = createTtTiming();
    t.after(() => timing.cancel());
    const client = createBackendClient();
    const store = createFoundationStore({ client, contextProvider: () => ({ chatId }) });
    const ttOpen = timing.begin();
    const result = await store.readReachable({ mode: 'projection', ttOpen });
    assert.equal(result.status, 'uninitialized');
    slow = false;
    await store.readRoot();
    assert.equal(client.getDiagnosticSnapshot().latestRootRead.requestId, 2);
    const { open } = timing.snapshot();
    assert.equal(open.rootReads.length, 1);
    assert.equal(open.rootReads[0].requestId, 1);
    assert.equal(open.rootReads[0].lockMs, 701);
    assert.equal(open.rootReads[0].nativeMs, 115);
    assert.match(describeTiming(open).开档根读取[0], /#1.*浏览器锁 701ms.*原生读取 115ms/);
    assert.ok(!JSON.stringify(open).includes(chatId));
    const late = ttOpen.rootRead();
    for (let i = 0; i < 8; ++i) ttOpen.rootRead();
    assert.equal(ttOpen.data.rootReads.length, 8);
    assert.equal(ttOpen.data.omittedRoots, 2);
    timing.change('other');
    late('start', 0, 77);
    assert.equal(ttOpen.data.rootReads[1].requestId, undefined);
    assert.equal(timing.begin().data.rootReads, undefined);
  });
}

test('开档阶段峰值按相对时间记录，批间、图内和显示让行分开统计', t => {
  let now = 100;
  install(t, 'performance', { now: () => now });
  const timing = createTtTiming(), open = timing.begin();
  t.after(() => timing.cancel());
  now = 150;
  open.stage('graphYieldMs', 120);
  open.graphPhase(true);
  open.stage('graphYieldMs', 145);
  open.stage('displayYieldMs', 130);
  open.stage('recordLoadMs', 100);
  open.addStage('cacheOverlapMs', 9);
  open.finish('idle');
  open.stage('displayYieldMs', 1);
  const result = timing.snapshot().open;
  assert.deepEqual(result.peaks.graphYieldMs, { ms: 30, atMs: 20 });
  assert.equal(result.stages.graphYieldMs, 35);
  assert.equal(result.stages.graphPauseMs, 5);
  assert.equal(result.stages.recordYieldMs, 30);
  assert.equal(result.stages.displayYieldMs, 20);
  assert.match(describeTiming(result).记录恢复分项, /重叠 9ms/);
});
test('首发分片异常不重复计入续发内存命中，评分让行单列',()=>{
  const firstSend={vectorAtIntercept:{},queries:[{loadId:1}]};
  const send={queries:[{loadId:1,indexMemoryHit:true,candidateCount:12,stages:{scoringMs:3550,scoringYieldMs:900}}]};
  const timeline={events:[{loadId:1,action:'pageRead',pagesRead:203,pages:204,timeouts:1,firstFault:63},
    {loadId:1,action:'localChecked',hits:1011,missing:5},{loadId:2,action:'localChecked',hits:70,missing:10}]};
  const report=()=>describeTiming({vectorState:{},sendCount:2,firstSend,send,timeline});
  assert.match(report().向量分片,/首发.*1011\/1016.*单页超时 1 次.*第 63 页/);
  assert.equal(report().最近一次向量分片,undefined);
  assert.match(report().最近一次向量查询,/评分 3550ms.*其中让行等待 900ms.*复用内存索引.*向量候选 12 条/);
  send.queries=[{loadId:2}];
  assert.match(report().最近一次向量分片,/70\/80/);
});
