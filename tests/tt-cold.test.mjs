import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackendClient } from '../src/backend-client.js';
import { DATA, pagedStore } from '../src/tt-pages.js';
import { historySelectionContext, scheduledHistorySelection, selectRecall } from '../src/v3/recall-selector.js';
import { createRecallRanker } from '../src/v3/recall-ranking.js';

function install(t, key, value) {
  const before = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
}

for (const platform of ['Android', 'Windows']) test(platform + ' root 超时只记录本次，不自动重读或提前释放原生锁', async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  let reads = 0, writes = 0;
  const store = {
    async tryGetJson() {
      reads++;
      if (reads === 1) { started.resolve(); return pending.promise; }
      return { found: false };
    },
    async listTables() { return []; }, async listKeys() { return []; },
    async setJson() { writes++; }, async deleteJson() { writes++; },
  };
  install(t, '__TAURITAVERN__', { api: { extension: { store } } });
  install(t, 'navigator', { userAgent: platform, ...(platform === 'Windows' ? { locks: { request: (_, fn) => fn() } } : {}) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = createBackendClient();
  const read = () => client.get('private-chat', 'v3-root');
  const first = assert.rejects(read(), { code: 'BACKEND_TIMEOUT' });
  await started.promise;
  t.mock.timers.tick(15000);
  await first;
  const before = client.getDiagnosticSnapshot();
  const timeout = before.timedOutRootRead;
  assert.equal(timeout.requestId, before.lastFailure.requestId);
  assert.equal(timeout.budgetMs, 15000);
  assert.equal(timeout.deadlineAt - timeout.startedAt, 15000);
  assert.ok(timeout.nativeStartMs >= timeout.enteredMs);
  assert.equal(timeout.nativeEndMs, undefined);
  assert.equal(Object.hasOwn(timeout, 'webLockMs'), platform === 'Windows');
  const retry = assert.rejects(read(), { status: 404 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  pending.resolve({ found: false });
  await retry;
  const after = client.getDiagnosticSnapshot();
  assert.equal(reads, 2);
  assert.equal(writes, 0);
  assert.equal(after.latestRootRead.requestId, timeout.requestId + 1);
  assert.ok(after.timedOutRootRead.nativeEndMs >= timeout.timerMs);
  assert.ok(after.timedOutRootRead.leavingMs >= after.timedOutRootRead.nativeEndMs);
  assert.equal(timeout.nativeEndMs, undefined);
  assert.doesNotMatch(JSON.stringify(after), /private-chat/);
});

test('TT 页提示只在既有八读窗口内复用，下一窗口仍读当前内容并校验冲突', async () => {
  const base = { namespace: DATA, table: 'test' };
  const keys = Array.from({ length: 16 }, (_, i) => 'r-' + (i % 2 ? '4' : '0') + i.toString(16).padStart(63, '0'));
  const pages = ['w-0', 'w-1'];
  let reads = 0, version = 1, corrupt = false;
  const adapter = pagedStore({
    async listTables() { return [base.table]; }, async listKeys() { return pages; },
    async tryGetJson({ key }) {
      reads++;
      const rows = keys.filter((_, i) => i % 2 === pages.indexOf(key)).map(k => [k, version]);
      return { found: true, value: { ...base, key, rows: corrupt ? [...rows, rows[0]] : rows, format: 'qqj-tt-page-v1' } };
    },
  });
  const order = keys.map((_, index) => index);
  const group = () => adapter.groupReadWindow(DATA, base.table, keys, order);
  group();
  assert.equal(reads, 0);
  const read = (index, window) => adapter.tryGetJson({ ...base, key: keys[index] }, window);
  await read(0); await read(1);
  group();
  assert.deepEqual([...order].sort((a, b) => a - b), keys.map((_, i) => i));
  version++;
  for (const start of [0, 8]) {
    const window = new Map();
    const entries = await Promise.all(order.slice(start, start + 8).map(i => read(i, window)));
    assert.ok(entries.every(entry => entry.value === version));
  }
  assert.equal(reads, 4);
  version++;
  assert.equal((await read(0, new Map())).value, 3);
  corrupt = true;
  group();
  await assert.rejects(read(0, new Map()), /校验失败/);
});

test('分片保留全语料统计、相同实体及低重复文本的逐分支打分', () => {
  const documents = Array.from({ length: 1025 }, (_, id) => ({ id, text: id % 3 ? '裴晚生' : '钟楼 钥匙 ' + id }));
  const input = { documents, queries: [{ key: 'a', text: '钟楼钥匙', weight: 2 }, { key: 'b', text: '裴晚生', weight: 1 }] };
  for (const field of ['text', 'entity']) {
    const it = createRecallRanker(true).steps(input, field);
    let step = it.next();
    assert.equal(step.done, false);
    while (!step.done) step = it.next();
    assert.deepEqual(step.value, createRecallRanker(false)(input));
    assert.ok(step.value.some(item => item.score > 0));
  }
});

test('长档分片与同步候选、排序、注入逐项一致，取消时不交付部分结果', async t => {
  install(t, '__TAURITAVERN__', { api: { extension: { store: {} } } });
  const floorMemories = Array.from({ length: 540 }, (_, i) => ({
    floorId: 'f' + i, floorMemoryId: 'm' + i, assistantSeq: i + 1, summary: '钟楼钥匙' + i,
    chronology: [], participants: [], locations: [], commitments: [], openLoops: [], exactAnchors: [],
    events: [{ title: '交付钥匙', description: '裴晚生把钟楼钥匙交给用户。' + i, candidateStatus: 'accepted' }],
    actions: [], observations: [], privateCognition: [], informationTransfers: [],
  }));
  const source = { status: 'ready', floorMemories, entities: [], currentState: [], coverage: {
    stableAiFloors: 540, stableThroughAssistantSeq: 540, rememberedAiFloors: 540, missingAssistantSeq: [], memoryComplete: true, cseCurrent: false,
  } };
  const queryContext = { text: '钟楼钥匙', latestUserText: '钟楼钥匙', messageCount: 1 };
  const sync = historySelectionContext(source, queryContext);
  const asyncResult = await scheduledHistorySelection(source, queryContext);
  assert.ok(sync.facts.length >= 512 && sync.summaries.length >= 512);
  assert.deepEqual(asyncResult, sync);
  const select = historyContext => selectRecall({ source, queryContext, historyContext, selectedHistoryCandidates: historyContext.direct.slice(0, 3) });
  const expected = select(sync);
  assert.ok(expected.injectionText.length);
  assert.deepEqual(select(asyncResult), expected);
  // Fast machines may finish all steps before the first 6 ms checkpoint.
  // Cancel a known pending continuation, never a completed selection.
  let clock = 0, turns = 0;
  const gate = Promise.withResolvers();
  install(t, 'performance', { now: () => (clock += 7) });
  install(t, 'scheduler', { yield() { turns++; return gate.promise; } });
  const controller = new AbortController();
  const promise = scheduledHistorySelection(source, queryContext, controller.signal);
  assert.equal(turns, 1);
  controller.abort();
  gate.resolve();
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(turns, 1);
});
