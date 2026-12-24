import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackendClient } from '../src/backend-client.js';
import { createTtTiming } from '../src/tt-timing.js';
import { createProjectionCheck, createTimeReadTrace } from '../src/v3/recall-time-check.js';
import { createTimeStore } from '../src/v3/time-runtime.js';

function install(t, key, value) {
  const before = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
}

function fakeTT(t, platform, tryGetJson, locks) {
  const store = { tryGetJson, async setJson() { assert.fail('unexpected write'); },
    async deleteJson() { assert.fail('unexpected deletion'); }, async listKeys() { return []; }, async listTables() { return []; } };
  install(t, '__TAURITAVERN__', { ready: Promise.resolve(), api: { extension: { store } } });
  install(t, 'navigator', { userAgentData: { platform }, locks });
}

for (const platform of ['Android', 'Windows']) {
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
    time = 150; timing.change('private-file');
    time = 200; const first = timing.begin();
    time = 240; document.hidden = true; handlers.get('visibilitychange')({ type: 'visibilitychange' });
    time = 1100; handlers.get('freeze')({ type: 'freeze' });
    time = 5700; document.hidden = false; handlers.get('resume')({ type: 'resume' });
    time = 6000; first.snapshot();
    time = 6400; first.finish('idle');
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
