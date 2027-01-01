import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateRecallDiagnostics, projectPrivateRecallDiagnostic, PRIVATE_DIAGNOSTIC_COLLECTION } from '../src/private-recall-diagnostics.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
const fixture = () => ({ recallStatus: 'stale', lastRecallBinding: { chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  lastRecall: { status: 'stale', userMessageIndex: 103, createdAt: '2026-10-03T14:23:49.000Z', generationType: 'normal', diagnosticPhase: 'commit',
    skipReasons: ['sourceUnavailable', 'SECRET'], injectionText: '', receiptPersistence: 'none', selectedFloors: [{ rawWitnesses: [{ fingerprint: 'SECRET' }, { fingerprint: 'SECRET' }] }],
    selectorDiagnostic: { mode: 'llm', model: 'SECRET', semantic: { status: 'VECTOR_TIMEOUT', candidateCount: 0, durationMs: 8001,
      request: { phase: 'request', startedAt: '2026-10-03T14:23:31.000Z', timeoutMs: 8000, fetchCallMs: 1, inputCharacters: 1200, key: 'SECRET', url: 'https://SECRET' } } },
    attemptDiagnostics: [{ attempt: 1, phase: 'commit', error: { code: 'V3_RECALL_MEMORY_PREPARATION_TIMEOUT', message: 'SECRET' } }],
    timings: { selectorMs: 17000, commitMs: 3000, totalMs: 21000 }, stages: { estimatedTokenCount: 7936, estimatedTokenBudget: 8000 } },
  requestDiagnostic: { status: 'recording', id: 1, requests: [{ label: '更新聊天', startedAt: 100, responseStartedAt: 200, url: 'SECRET', body: 'SECRET' }] } });
function harness({ client, policy = { enabled: true }, initiallyEnabled = true, ...options } = {}) {
  let state = fixture(), enabled = initiallyEnabled, fetchCalls = 0;
  const listeners = new Set(), records = new Map(), writes = [];
  client ??= { async get(_collection, id) { if (!records.has(id)) throw { status: 404 }; return structuredClone(records.get(id)); },
    async put(collection, id, data, revision) { assert.equal(collection, PRIVATE_DIAGNOSTIC_COLLECTION); assert.equal(revision, records.get(id)?.revision ?? 0);
      const envelope = { revision: revision + 1, data: structuredClone(data) }; records.set(id, envelope); writes.push(envelope); return envelope; } };
  const channel = createPrivateRecallDiagnostics({ client, recallRuntime: { getState: () => state, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
    fetchImpl: async (_url, options) => { fetchCalls++; assert.equal(options.cache, 'no-store'); return { ok: true, json: async () => policy }; },
    isEnabled: () => enabled, random: () => 0, pollMs: 1000000, flushMs: 1000000,
    bundleUrl: 'https://private.invalid/qqj-app.js?v=20261003.9-test', ...options });
  return { channel, writes, records, listeners, setEnabled: value => { enabled = value; }, fetchCalls: () => fetchCalls,
    change(value) { state = value; for (const fn of listeners) fn(); } };
}

test('自动留存未写聊天的失效结果、向量阶段与HTTP时间，严格排除正文和凭证', async t => {
  const h = harness(); t.after(h.channel.dispose);
  assert.equal(await h.channel.start(), true);
  assert.equal(await h.channel.flush(), true);
  const event = h.writes[0].data.events[0].data;
  assert.deepEqual(event.last.skipReasons, ['sourceUnavailable']);
  assert.equal(event.last.selector.semantic.request.phase, 'request');
  assert.equal(event.last.selector.semantic.request.timeoutMs, 8000);
  assert.equal(event.last.timings.totalMs, 21000);
  assert.equal(event.last.selected.raw, 2, '原文见证沿生产封签的 selectedFloors.rawWitnesses 计数');
  assert.equal(event.requests.entries[0].responseStartedAt, 200);
  assert.equal(h.writes[0].data.bundleVersion, '20261003.9-test');
  assert.doesNotMatch(JSON.stringify(h.writes), /SECRET|private\.invalid|injectionText|responseText|message"|model"|url"|key"/u);
  const malformed = fixture(); malformed.lastRecall.timings.totalMs = Infinity; malformed.lastRecall.userMessageIndex = 'SECRET'; malformed.lastRecall.selectorDiagnostic.semantic.request.startedAt = 'SECRET';
  const safe = projectPrivateRecallDiagnostic(malformed, { error: 'SECRET' });
  assert.equal(safe.last.timings.totalMs, null); assert.equal(safe.last.userMessageIndex, null);
  assert.doesNotMatch(JSON.stringify(safe), /SECRET/u);
});

test('私有诊断仅投影合法priority身份与计数，忽略未知状态、键和秘密字段', () => {
  const state = fixture();
  state.lastRecall.selectorDiagnostic.priority = { status: 'timeGuard', keys: ['R26', 'C4'], selectedKeys: ['R26'], ignoredCount: 3,
    rawAnswer: 'SECRET', apiKey: 'SECRET', unknown: 'SECRET' };
  const safe = projectPrivateRecallDiagnostic(state, null);
  assert.deepEqual(safe.last.selector.priority, { status: 'timeGuard', keys: ['R26', 'C4'], selectedKeys: ['R26'], ignoredCount: 3 });
  assert.doesNotMatch(JSON.stringify(safe), /SECRET|rawAnswer|apiKey|unknown/u);

  for (const priority of [
    { status: 'future', keys: ['R26'], selectedKeys: ['R26'], ignoredCount: 0 },
    { status: 'applied', keys: ['R26'], selectedKeys: ['C4'], ignoredCount: 0 },
    { status: 'applied', keys: ['R99999'], selectedKeys: [], ignoredCount: 0 },
  ]) {
    state.lastRecall.selectorDiagnostic.priority = priority;
    assert.equal(projectPrivateRecallDiagnostic(state, null).last.selector.priority, undefined);
  }
  state.lastRecall.selectorDiagnostic.priority = { status: 'applied', keys: ['R26'], selectedKeys: [], ignoredCount: 10001 };
  assert.equal(projectPrivateRecallDiagnostic(state, null).last.selector.priority.ignoredCount, 10000, '生产端和运行时共用同一上限');
});

test('私有投影保留运行步、index reset终止、网络码与保存状态的有限字段', () => {
  const state = fixture();
  const vectorRequest = (requestId, result, errorCode, timeoutOrigin = null) => ({ requestId, phase: result === 'succeeded' ? 'complete' : 'aborted', pendingStage: result === 'succeeded' ? 'complete' : 'aborted',
    startedAt: '2026-10-03T14:23:31.000Z', inputCharacters: 12, inputSha256: `sha256:${'a'.repeat(64)}`, deadlineMs: 15000, timeoutMs: 15000,
    elapsedMs: 15000, durationMs: 15000, timeoutOrigin, result, errorCode, key: 'SECRET', text: 'SECRET' });
  state.lastRecall.selectorDiagnostic.semantic.requestCount = 2;
  state.lastRecall.selectorDiagnostic.semantic.retryOutcome = 'retry_succeeded';
  state.lastRecall.selectorDiagnostic.semantic.requestAttempts = [vectorRequest('request-first', 'timeout', 'VECTOR_TIMEOUT', 'vector_api_deadline'), vectorRequest('request-second', 'succeeded', null)];
  state.activeRecall = { token: 4, phase: 'selecting', step: 'utilityTask', lastCompletedStep: 'candidateBuild',
    currentPreparation: { phase: 'commit', stage: 'projection', status: 'ready', totalMs: 19 },
    selectorProgress: { pendingStep: 'utilityTask', lastCompletedStep: 'candidateBuild', stageTimings: { candidateBuild: 4 } } };
  state.lastTerminated = { status: 'terminated', chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', reason: 'stopped', sourceEvent: 'GENERATION_STOPPED',
    pendingStep: 'utilityTask', lastCompletedStep: 'candidateBuild', terminatedAt: '2026-10-03T14:23:49.000Z' };
  state.receiptSaveDiagnostic = { status: 'failed', step: 'receiptSaveFailed', elapsedMs: 22, errorCode: 'ECONNREFUSED', message: 'SECRET' };
  const data = projectPrivateRecallDiagnostic(state, { query: { status: 'cancelled', pendingStep: 'indexLoad', lastCompletedStep: 'configIdentity',
    requestCount: 2, retryOutcome: 'retry_succeeded', requestAttempts: state.lastRecall.selectorDiagnostic.semantic.requestAttempts,
    abortOrigin: 'client_abort_all', abortReason: 'indexReset', load: { pending: 'manifest', shardsRead: 0, shardCount: null, exitReason: 'readFailed', backendCode: 'BACKEND_UNAVAILABLE', httpStatus: 503 } } });
  assert.equal(data.active.step, 'utilityTask'); assert.equal(data.active.selectorProgress.pendingStep, 'utilityTask');
  assert.equal(data.lastTerminated.sourceEvent, 'GENERATION_STOPPED'); assert.equal(data.lastTerminated.pendingStep, 'utilityTask');
  assert.equal(data.vector.query.abortOrigin, 'client_abort_all'); assert.equal(data.vector.query.load.backendCode, 'BACKEND_UNAVAILABLE');
  assert.equal(data.vector.query.requestAttempts.length, 2); assert.equal(data.vector.query.requestAttempts[0].errorCode, 'VECTOR_TIMEOUT');
  assert.equal(data.last.selector.semantic.requestAttempts.length, 2); assert.equal(data.last.selector.semantic.retryOutcome, 'retry_succeeded');
  assert.equal(data.receiptSaveDiagnostic.networkCode, 'ECONNREFUSED');
  assert.doesNotMatch(JSON.stringify(data), /SECRET|message|stack/u);

  const cancelledBeforeFetch = { requestId: 'request-cancelled-before-fetch', phase: 'request', pendingStage: 'aborted',
    lastSuccessfulStage: 'request_prepared', result: 'cancelled', errorCode: 'VECTOR_ABORTED' };
  const beforeFetch = projectPrivateRecallDiagnostic({ ...fixture(), lastRecall: { ...fixture().lastRecall,
    selectorDiagnostic: { mode: 'local', semantic: { status: 'VECTOR_ABORTED', requestCount: 0, retryOutcome: 'cancelled', requestAttempts: [cancelledBeforeFetch] } } } }, {
    query: { status: 'cancelled', requestCount: 0, retryOutcome: 'cancelled', requestAttempts: [cancelledBeforeFetch] },
  });
  assert.equal(beforeFetch.vector.query.requestCount, 0, 'fetch未调用时私有query投影保留真实0请求计数');
  assert.equal(beforeFetch.last.selector.semantic.requestCount, 0, 'fetch未调用时回执selector投影保留真实0请求计数');
  assert.equal(beforeFetch.vector.query.requestAttempts[0].lastSuccessfulStage, 'request_prepared');
});

test('私有诊断投影保留最新向量建索引失败批次但不携带URL、Key或正文', () => {
  const buildDiagnostic = { status: 'failed', phase: 'embedding', batchNumber: 2, completedChunks: 16, totalChunks: 57,
    inputCount: 16, inputCharacters: 6400, longestInputCharacters: 400, errorCode: 'VECTOR_HTTP_ERROR', httpStatus: 400,
    request: { requestId: 'b5c5f920-53b0-4c6c-9be0-2b7b', phase: 'response', pendingStage: 'response_headers', elapsedMs: 91, deadlineMs: 30000,
      httpStatus: 400, providerRequestId: 'sc_trace_20261010_12345678', providerError: { code: 'invalid_dimensions', type: 'invalid_request_error', param: 'dimensions', message: 'SECRET provider message' },
      url: 'https://private.invalid', key: 'SECRET api key', input: 'SECRET body' } };
  const projected = projectPrivateRecallDiagnostic(fixture(), { buildDiagnostic });
  assert.deepEqual(projected.vector.build, { status: 'failed', phase: 'embedding', batchNumber: 2, completedChunks: 16, totalChunks: 57,
    inputCount: 16, inputCharacters: 6400, longestInputCharacters: 400, errorCode: 'VECTOR_HTTP_ERROR', httpStatus: 400,
    request: { requestId: 'b5c5f920-53b0-4c6c-9be0-2b7b', phase: 'response', pendingStage: 'response_headers', startedAt: null,
      inputCharacters: null, inputSha256: null, deadlineMs: 30000, timeoutMs: 30000, elapsedMs: 91, durationMs: 91, deadlineOverrunMs: null,
      lastSuccessfulStage: null, timeoutOrigin: null, abortOrigin: null, abortReason: null, result: null, errorCode: null, networkCode: null,
      httpStatus: 400, providerRequestId: 'sc_trace_20261010_12345678', providerError: { code: 'invalid_dimensions', type: 'invalid_request_error', param: 'dimensions' },
      fetchCallMs: null, responseHeadersMs: null, responseBodyMs: null } });
  assert.doesNotMatch(JSON.stringify(projected.vector.build), /SECRET|private\.invalid|api key|provider message/u);
});

test('失败来源核验只投影版本、固定失败引用，排除文本、URL与异常原文', () => {
  const state = fixture();
  state.lastTerminated = { status: 'terminated', chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', reason: 'sourceUnavailable', sourceEvent: 'finalSafetyGuard',
    roundStartedAt: '2026-10-03T14:23:31.000Z', terminatedAt: '2026-10-03T14:23:49.000Z',
    sourceVerification: { phase: 'commit', mode: 'fresh', step: 'root', sourceStatus: 'ready', rootStatus: 'ready', rootVerified: true,
      selectedSource: { chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', narrativeGeneration: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 12, headCheckpointId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      checkedRoot: { chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', narrativeGeneration: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 13, headCheckpointId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }, url: 'https://SECRET' },
    finalVerification: { step: 'selectedReference', failure: { step: 'selectedReference', reason: 'changed',
      reference: { kind: 'state', index: 2, subjectEntityId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', layer: 'adaptive',
        stateId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', sourceFloorId: '11111111-1111-4111-8111-111111111111',
        sourceDeltaId: '22222222-2222-4222-8222-222222222222', text: 'PRIVATE BODY', reasonText: 'PRIVATE REASON' } }, error: 'SECRET' } };
  const safe = projectPrivateRecallDiagnostic(state, null);
  assert.equal(safe.lastTerminated.reason, 'sourceUnavailable');
  assert.equal(safe.lastTerminated.sourceVerification.checkedRoot.revision, 13);
  assert.deepEqual(safe.lastTerminated.finalVerification.failure.reference, {
    kind: 'state', index: 2, witnessIndex: null, floorId: null, floorMemoryId: null, assistantSeq: null, memoryFloorId: null,
    subjectEntityId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', layer: 'adaptive', stateId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    sourceFloorId: '11111111-1111-4111-8111-111111111111', sourceDeltaId: '22222222-2222-4222-8222-222222222222',
    sourceAssistantSeq: null, deltaId: null, action: null,
  });
  state.lastTerminated.finalVerification.failure = { step: 'sourceBodyGuard', reason: 'duplicateMarker',
    reference: { kind: 'floor', messageIndex: 0, otherMessageIndex: 213, previousMessageIndex: 'PRIVATE BODY' } };
  const failure = projectPrivateRecallDiagnostic(state, null).lastTerminated.finalVerification.failure;
  assert.equal(failure.reason, 'duplicateMarker');
  assert.equal(failure.reference.messageIndex, 0);
  assert.equal(failure.reference.otherMessageIndex, 213);
  assert.equal(failure.reference.previousMessageIndex, undefined);
  assert.doesNotMatch(JSON.stringify(safe), /PRIVATE BODY|PRIVATE REASON|SECRET|https:\/\//u);
  state.lastTerminated.finalVerification.failure.reference = { kind: 'cseChange', index: 1, deltaId: '11111111-2222-4222-8222-111111111111',
    floorId: '22222222-3333-4333-8333-222222222222', assistantSeq: 7, subjectEntityId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', layer: 'situational', action: 'update' };
  assert.equal(projectPrivateRecallDiagnostic(state, null).lastTerminated.finalVerification.failure.reference.action, 'update', '历史 CSE update action 不被投影白名单误删');
});

test('recent failure snapshots survive later success and event overflow, dedupe by chat/round/reason and cap at four', async t => {
  const h = harness(); t.after(h.channel.dispose);
  await h.channel.start(); await h.channel.flush();
  assert.equal(h.writes.at(-1).data.failures.length, 1);
  const first = h.writes.at(-1).data.failures[0];
  assert.equal(first.reason, 'sourceUnavailable');
  assert.equal(first.kind, 'last');
  assert.doesNotMatch(JSON.stringify(h.writes.at(-1).data.failures), /SECRET|private\.invalid|injectionText|responseText/u);

  const succeeded = fixture();
  succeeded.lastRecall = { ...succeeded.lastRecall, status: 'ready', createdAt: '2026-10-03T14:25:00.000Z', skipReasons: [], injectionText: 'PRIVATE BODY' };
  succeeded.lastTerminated = { status: 'terminated', chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', reason: 'sourceUnavailable', sourceEvent: 'finalSafetyGuard',
    roundStartedAt: '2026-10-03T14:23:49.000Z', terminatedAt: '2026-10-03T14:23:49.000Z' };
  h.change(succeeded); await h.channel.flush();
  assert.equal(h.writes.at(-1).data.failures.length, 1, '同回合后续lastTerminated不得重复登记或覆盖失败帧');
  for (let index = 0; index < 40; index += 1) {
    const next = structuredClone(succeeded); next.lastRecall.userMessageIndex = index; h.change(next);
  }
  await h.channel.flush();
  assert.equal(h.writes.at(-1).data.events.length, 32);
  assert.equal(h.writes.at(-1).data.failures[0].last.userMessageIndex, first.last.userMessageIndex, '超过32条进度事件后旧失败帧仍独立保留');
  assert.equal(h.writes.at(-1).data.failures[0].roundStartedAt, first.roundStartedAt);

  for (let index = 0; index < 5; index += 1) {
    const next = fixture();
    next.lastRecall = { ...next.lastRecall, createdAt: `2026-10-03T14:3${index}:00.000Z`, roundStartedAt: `2026-10-03T14:3${index}:00.000Z` };
    next.lastRecallBinding = { chatId: index % 2 ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    h.change(next); await h.channel.flush();
  }
  const failures = h.writes.at(-1).data.failures;
  assert.equal(failures.length, 4);
  assert.equal(new Set(failures.map(value => `${value.chatId}|${value.roundStartedAt}|${value.reason}`)).size, 4);
  assert.doesNotMatch(JSON.stringify(failures), /SECRET|private\.invalid|PRIVATE BODY/u);
});

test('旧终止帧不冒充相同楼索引的新失败，失败环按回合时间保留最近四条', async t => {
  const h = harness(); t.after(h.channel.dispose);
  const initial = fixture();
  initial.lastRecall.roundStartedAt = '2026-10-03T14:25:00.000Z';
  initial.lastTerminated = { status: 'terminated', chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', reason: 'sourceUnavailable', sourceEvent: 'finalSafetyGuard',
    userMessageIndex: 103, roundStartedAt: '2026-10-03T14:20:00.000Z', terminatedAt: '2026-10-03T14:20:30.000Z' };
  h.change(initial); await h.channel.start(); await h.channel.flush();
  let failures = h.writes.at(-1).data.failures;
  assert.equal(failures.length, 2, '同一聊天、同一消息索引但不同回合时间保留为两次');
  assert.equal(failures[0].roundStartedAt, '2026-10-03T14:25:00.000Z');
  assert.equal(failures[1].roundStartedAt, '2026-10-03T14:20:00.000Z');
  assert.equal(failures[1].lastTerminated.userMessageIndex, 103);

  for (let index = 0; index < 5; index += 1) {
    const next = fixture();
    next.lastRecall.roundStartedAt = `2026-10-03T14:3${index}:00.000Z`;
    next.lastRecall.createdAt = next.lastRecall.roundStartedAt;
    next.lastRecall.userMessageIndex = 103;
    next.lastRecallBinding = { chatId: index % 2 ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    h.change(next); await h.channel.flush();
  }
  failures = h.writes.at(-1).data.failures;
  assert.equal(failures.length, 4);
  assert.equal(failures[0].roundStartedAt, '2026-10-03T14:34:00.000Z');
  assert.equal(failures.some(item => item.roundStartedAt === '2026-10-03T14:20:00.000Z'), false, '超过四条时淘汰最旧回合');
});

test('停用及无私有开关时不采集；启用后定长留存、相同状态零重复写入，关闭后不再写', async t => {
  const off = harness({ policy: { enabled: false } }); t.after(off.channel.dispose);
  assert.equal(await off.channel.start(), false); await off.channel.flush(); assert.equal(off.writes.length, 0); assert.equal(off.listeners.size, 0);
  const h = harness({ initiallyEnabled: false }); t.after(h.channel.dispose);
  assert.equal(await h.channel.start(), false); assert.equal(h.fetchCalls(), 0);
  h.setEnabled(true); await h.channel.start(); await h.channel.flush();
  for (let i = 0; i < 5; i++) h.channel.capture(); await h.channel.flush(); assert.equal(h.writes.length, 1);
  for (let i = 0; i < 40; i++) { const next = fixture(); next.lastRecall.userMessageIndex = i; h.change(next); }
  await h.channel.flush(); assert.equal(h.writes.at(-1).data.events.length, 32); assert.equal(h.writes.at(-1).data.events[0].data.last.userMessageIndex, 8);
  h.setEnabled(false); h.change(fixture()); await h.channel.flush(); assert.equal(h.writes.length, 2);
  h.channel.dispose(); assert.equal(h.listeners.size, 0);
});

test('诊断写入未结束不会阻止新召回；期间新失效状态在下一次刷新保存，冲突及网络失败不抛回业务', async t => {
  let resolvePut, calls = 0, revision = 0, saved;
  const h = harness({ client: { async get() { return { revision }; }, async put(_collection, _id, data, expected) {
    assert.equal(expected, revision); calls++;
    if (calls === 1) await new Promise(resolve => { resolvePut = resolve; });
    if (calls === 3) throw { status: 409 };
    if (calls === 4) throw new Error('SECRET');
    saved = data; return { revision: ++revision }; } } }); t.after(h.channel.dispose);
  await h.channel.start(); const first = h.channel.flush(); await settle();
  const next = fixture(); next.lastRecall.userMessageIndex = 105; h.change(next);
  assert.equal(calls, 1); assert.equal(h.channel.flush(), first);
  resolvePut(); await first; await h.channel.flush(); assert.equal(saved.events.at(-1).data.last.userMessageIndex, 105);
  next.lastRecall.userMessageIndex = 107; h.change(next); assert.equal(await h.channel.flush(), false);
  next.lastRecall.userMessageIndex = 109; h.change(next); assert.equal(await h.channel.flush(), false);
  next.lastRecall.userMessageIndex = 111; h.change(next); assert.equal(await h.channel.flush(), true);
});

test('刷新销毁后迟到的诊断读取不能发起写入，也不再采集', async () => {
  let resolveRead, writes = 0;
  const h = harness({ client: { get: () => new Promise(resolve => { resolveRead = resolve; }), put: async () => { writes++; } } });
  await h.channel.start(); const pending = h.channel.flush(); await settle();
  h.channel.dispose(); resolveRead({ revision: 2 }); assert.equal(await pending, false);
  h.change(fixture()); assert.equal(writes, 0); assert.equal(h.listeners.size, 0);
});

test('自动记录页面前后台切换与连接阶段，销毁后移除监听；旧记录兼容为空', async t => {
  const callbacks = new Set();
  const documentRef = { visibilityState: 'visible', addEventListener(name, fn) { assert.equal(name, 'visibilitychange'); callbacks.add(fn); },
    removeEventListener(_name, fn) { callbacks.delete(fn); } };
  const h = harness({ documentRef }); t.after(h.channel.dispose);
  await h.channel.start(); await h.channel.flush();
  documentRef.visibilityState = 'hidden'; for (const fn of callbacks) fn(); await h.channel.flush();
  assert.equal(h.writes.at(-1).data.events.at(-1).data.pageVisibility, 'hidden');
  const next = fixture(); next.requestDiagnostic.requests[0] = { label: '生成请求', protocol: 'http/1.1', connectStartedAt: 100, connectFinishedAt: 220000, transferSize: 0 };
  h.change(next); await h.channel.flush();
  const request = h.writes.at(-1).data.events.at(-1).data.requests.entries[0];
  assert.equal(request.connectFinishedAt - request.connectStartedAt, 219900); assert.equal(request.protocol, 'http/1.1'); assert.equal(request.transferSize, 0);
  assert.equal(request.workerStartedAt, null);
  const bad = projectPrivateRecallDiagnostic({ requestDiagnostic: { requests: [{ label: '生成请求', protocol: 'SECRET', connectStartedAt: 'SECRET' }] } }, null, { visibilityState: 'SECRET' });
  assert.doesNotMatch(JSON.stringify(bad), /SECRET/u);
  h.channel.dispose(); assert.equal(callbacks.size, 0);
});

test('时间投影只记录分段数字和读取归属，不记录正文、缓存键或原始错误', () => {
  const state = fixture();
  const item = { phase: 'commit', stage: 'read', status: 'timeout', totalMs: 15005, bodyKey: 'SECRET', bodyMs: 'SECRET',
    read: { id: 4, shared: true, owner: 'time', joins: 1, nativeMs: 440, raw: 'SECRET' } };
  // .39 retains up to four projections when a manual retry checks the old receipt.
  state.lastRecall.timings.timeProjections = [item, { ...item, phase: 'SECRET', read: { owner: 'SECRET' } },
    item, { ...item, phase: 'receipt' }, { ...item, totalMs: 99999 }];
  const rows = projectPrivateRecallDiagnostic(state, null).last.timings.timeProjections;
  assert.equal(rows.length, 4);
  assert.equal(rows[3].phase, 'receipt');
  assert.equal(rows.some(row => row.totalMs === 99999), false);
  assert.equal(rows[0].read.nativeMs, 440);
  assert.equal(rows[0].read.owner, 'time');
  assert.equal(rows[1].phase, null);
  assert.doesNotMatch(JSON.stringify(rows), /SECRET/);
});

test('准备诊断只保有限子阶段枚举和数字，每attempt最多两条且不泄漏私密字段', () => {
  const state = fixture();
  const record = { phase: 'commit', mode: 'fresh', stage: 'prepare', status: 'timeout', totalMs: 5123, budgetMs: 5000,
    identityMs: 1, rootMs: 2, prepareMs: 5120, readMs: 0, projectionMs: 0, source: 'SECRET', url: 'SECRET', error: 'SECRET' };
  state.lastRecall.timings.preparationAttempts = [record];
  state.lastRecall.attemptDiagnostics[0].timings = { preparationAttempts: [record, { ...record, phase: 'source', stage: 'SECRET', rootMs: 'SECRET' }, record] };
  const result = projectPrivateRecallDiagnostic(state, null);
  assert.equal(result.last.timings.preparationAttempts[0].prepareMs, 5120);
  assert.equal(result.last.attempts[0].timings.preparationAttempts.length, 2);
  assert.equal(result.last.attempts[0].timings.preparationAttempts[1].stage, null);
  assert.equal(result.last.attempts[0].timings.preparationAttempts[1].rootMs, null);
  const pending = { phase: 'source', mode: 'cached', stage: 'prepare', status: 'inProgress', budgetMs: 8000, identityMs: 3, rootMs: 5, prepareMs: 12, readMs: 0, projectionMs: 0 };
  state.lastRecall.timings.preparationAttempts = [pending];
  state.activeRecall = {};
  state.activeRecall.currentPreparation = pending;
  const waiting = projectPrivateRecallDiagnostic(state, null);
  assert.equal(waiting.last.timings.preparationAttempts[0].status, 'inProgress');
  assert.equal(waiting.last.timings.preparationAttempts[0].totalMs, null, '未测得准备起点时不合成总时长');
  assert.equal(waiting.active.currentPreparation.status, 'inProgress');
  assert.doesNotMatch(JSON.stringify(result), /SECRET|"url":|"source":|"error":"/u);
});


test('私有身份失败沿现有订阅与四项槽保留，后续idle不会覆盖且关闭policy不采集', async t => {
  const { createChatSession } = await import('../src/chat-session.js');
  const { readTargetChat } = await import('../src/v3/message-floor-anchor.js');
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const raw = { chatId: '合成聊天', characterId: 0, characters: [{ avatar: 'person.png', name: '人物' }], userAvatar: 'user.png', chatMetadata: { qianqianjie: { chatId: id } }, chat: [] };
  const session = createChatSession({ contextProvider: () => raw,
    identityCoordinator: { prepare: () => readTargetChat({ chatId: id, hostChatId: raw.chatId, characterName: '人物', avatarUrl: 'person.png' }, {
      fetchImpl: async () => ({ ok: true, json: async () => [{ chat_metadata: { otherPlugin: 'SECRET' } }, { mes: 'SECRET' }] }) }) } });
  const h = harness({ session }); t.after(h.channel.dispose);
  await h.channel.start(); await h.channel.flush();
  const before = h.writes.length;
  await assert.rejects(session.prepare({ entryPoint: 'startup' }));
  await h.channel.flush();
  assert.ok(h.writes.length > before, '真实session settled活动订阅触发采集');
  assert.equal(h.writes.at(-1).data.events.at(-1).data.identity.status, 'error');
  assert.equal(h.writes.at(-1).data.failures.find(item => item.kind === 'identity').identity.preparationFailure.identityRead.reason, 'identityMissing');
  session.invalidate(); h.channel.capture(); await h.channel.flush();
  assert.equal(h.writes.at(-1).data.events.at(-1).data.identity.status, 'idle');
  assert.equal(h.writes.at(-1).data.failures.filter(item => item.kind === 'identity').length, 1);
  assert.doesNotMatch(JSON.stringify(h.writes), /SECRET|otherPlugin|requestHeaders|chat_metadata/u);
  const off = harness({ session, policy: { enabled: false } }); t.after(off.channel.dispose);
  assert.equal(await off.channel.start(), false); off.channel.capture(); assert.equal(await off.channel.flush(), false); assert.equal(off.writes.length, 0);
});

test('分支失败具体楼沿session订阅进入私有诊断原有identity槽', async t => {
  const { createChatSession } = await import('../src/chat-session.js');
  const branchMatch = { reason: 'markerRejected', candidateIndex: 3, floorIndex: 3, assistantSeq: 4,
    messageIndex: 8, markerStatus: 'foreign', inheritedFloors: 3, sourceFloorCount: 6, candidateCount: 8 };
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const raw = { chatId: '合成分支', characterId: 0, characters: [{ avatar: 'person.png', name: '人物' }], userAvatar: 'user.png', chatMetadata: { qianqianjie: { chatId: id } }, chat: [] };
  const session = createChatSession({ contextProvider: () => raw, identityCoordinator: { prepare() {
    throw Object.assign(new Error('SECRET'), { code: 'V3_BRANCH_FLOOR_MATCH_INVALID', branchMatch: { ...branchMatch, body: 'SECRET' } });
  } } });
  const h = harness({ session }); t.after(h.channel.dispose);
  await h.channel.start();
  await assert.rejects(session.prepare({ entryPoint: 'startup' })); await h.channel.flush();
  assert.deepEqual(h.writes.at(-1).data.events.at(-1).data.identity.preparationFailure.branchMatch, branchMatch);
  assert.deepEqual(h.writes.at(-1).data.failures.find(item => item.kind === 'identity').identity.preparationFailure.branchMatch, branchMatch);
  assert.doesNotMatch(JSON.stringify(h.writes), /SECRET/u);
});

test('实际目标归属比较失败沿原私有身份槽保留有限差异，宿主回复变化不冒充归属错误', async t => {
  const { createChatSession } = await import('../src/chat-session.js');
  const { assertCapturedBranchTargetMatches } = await import('../src/v3/message-floor-anchor.js');
  const chatId = '123e4567-e89b-42d3-a456-426614174000', targetId = '223e4567-e89b-42d3-a456-426614174000';
  const raw = { chatId: '合成目标差异', characterId: 0, characters: [{ name: '人物', avatar: 'person.png' }], userAvatar: 'user.png',
    chatMetadata: { qianqianjie: { schemaVersion: 2, chatId } }, chat: [{ is_user: false, mes: 'SECRET_BODY', swipes: ['SECRET_BODY', 'SECRET_ALT'], swipe_id: 0 }] };
  const persisted = structuredClone(raw.chat); persisted[0].swipe_id = 1;
  assert.doesNotThrow(() => assertCapturedBranchTargetMatches({ chat: raw.chat, chatMetadata: raw.chatMetadata },
    { chat: persisted, header: { chat_metadata: raw.chatMetadata } }, chatId, targetId), '原生选中回复由宿主决定，诊断只记录真实QQJ归属冲突');
  persisted[0].extra = { qianqianjie_memory_excluded: true };
  const session = createChatSession({ contextProvider: () => raw, identityCoordinator: { prepare() {
    assertCapturedBranchTargetMatches({ chat: raw.chat, chatMetadata: raw.chatMetadata },
      { chat: persisted, header: { chat_metadata: raw.chatMetadata } }, chatId, targetId);
  } } });
  const h = harness({ session }); t.after(h.channel.dispose); await h.channel.start();
  await assert.rejects(session.prepare({ entryPoint: 'sourcePrepare' })); await h.channel.flush();
  const difference = { reason: 'message', messageIndex: 0, capturedCount: 1, persistedCount: 1, fields: ['ownership'] };
  assert.deepEqual(h.writes.at(-1).data.events.at(-1).data.identity.preparationFailure.branchTargetDifference, difference);
  assert.deepEqual(h.writes.at(-1).data.failures.find(item => item.kind === 'identity').identity.preparationFailure.branchTargetDifference, difference);
  assert.doesNotMatch(JSON.stringify(h.writes), /SECRET|swipes/u);
});

test('无新召回时memory失败自动进入原槽，白名单/去重/清错后保失败并解除订阅', async t => {
 const memoryListeners=new Set();let reads=0;
 let memory={chatId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',lastExtractorError:null,extractorRequest:null};
 const memoryRuntime={getState(){assert.fail('后台poll不能装配memory全历史');},getDiagnosticState(){reads++;return memory;},subscribeActivity(fn){memoryListeners.add(fn);return()=>memoryListeners.delete(fn);}};
 const h=harness({memoryRuntime,backendDiagnosticProvider:()=>({latestRead:{sequence:9,method:'GET',recordType:'checkpoint',outcome:'success',elapsedMs:29,completedAt:'2026-10-29T12:35:36.018Z',url:'SECRET',backendMessage:'SECRET'},lastFailure:{method:'PUT',recordType:'memoryTransferRollback',code:'BACKEND_TIMEOUT',httpStatus:504,elapsedMs:15000,headers:'SECRET'}})});t.after(h.channel.dispose);
 h.change({recallStatus:'idle'});await h.channel.start();await h.channel.flush();
 memory={...memory,lastExtractorError:{runId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',floorId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',phase:'stale',code:'V3_MEMORY_PREFIX_CHANGED',attempts:1,message:'SECRET BODY https://private.invalid',prefixDifference:{categories:['identityProjection','SECRET'],assistantSeqs:[2],relatedFloorCount:0,truncated:false,raw:'SECRET'}},extractorRequest:{runId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',phase:'saving',outcome:'failed',startedAt:1000,endedAt:2000,elapsedMs:1000,attempts:1,fromAssistantSeq:2,toAssistantSeq:2,prompt:'SECRET'}};
 for(const fn of memoryListeners)fn();await h.channel.flush();
 const saved=h.writes.at(-1).data,event=saved.events.at(-1).data;
 assert.equal(event.memory?.lastExtractorError?.code,'V3_MEMORY_PREFIX_CHANGED');assert.deepEqual(event.memory.lastExtractorError.prefixDifference.categories,['identityProjection']);assert.equal(event.memory.extractorRequest.phase,'saving');assert.equal(event.backend.latestRead.recordType,'checkpoint');assert.equal(event.backend.lastFailure.recordType,'memoryTransferRollback');
 assert.equal(saved.failures.filter(item=>item.kind==='memory').length,1);assert.doesNotMatch(JSON.stringify(saved),/SECRET|private\.invalid|prompt|headers/u);
 const events=saved.events.length;h.channel.capture();h.channel.capture();await h.channel.flush();assert.equal(h.writes.at(-1).data.events.length,events,'poll不重复登记同一失败');
 memory={...memory,lastExtractorError:{...memory.lastExtractorError,phase:'retryableError'}};for(const fn of memoryListeners)fn();await h.channel.flush();assert.equal(h.writes.at(-1).data.events.at(-1).data.memory.lastExtractorError.phase,'retryableError','真实persistFailure阶段保留');
 memory={...memory,extractorRequest:{runId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',phase:'responseBody',outcome:'running',startedAt:3000}};for(const fn of memoryListeners)fn();await h.channel.flush();
 assert.equal(h.writes.at(-1).data.events.at(-1).data.memory.extractorRequest.phase,'responseBody');assert.equal(h.writes.at(-1).data.failures.filter(item=>item.kind==='memory').length,1,'新请求不能把留存旧错误登记成新失败');assert.equal(h.writes.at(-1).data.failures.find(item=>item.kind==='memory').memory.extractorRequest.startedAt,1000,'新请求不覆盖旧失败请求时长');
 memory={...memory,lastExtractorError:null};for(const fn of memoryListeners)fn();h.change({recallStatus:'ready',lastRecall:{status:'ready'}});await h.channel.flush();assert.equal(h.writes.at(-1).data.failures.filter(item=>item.kind==='memory').length,1,'正常刷新或召回不抹旧失败');
 memory={...memory,lastAutomationError:{code:'BACKEND_TIMEOUT',phase:'foundation',lastFailedAt:'2026-10-29T13:00:00.000Z'}};for(const fn of memoryListeners)fn();await h.channel.flush();assert.equal(h.writes.at(-1).data.failures.filter(item=>item.kind==='memory').length,2,'外层新失败与旧摘要失败各自保留');assert.equal(h.writes.at(-1).data.failures.find(item=>item.failureSource==='lastAutomationError').memory.lastAutomationError.phase,'foundation');
 assert.ok(reads>0);h.channel.dispose();assert.equal(memoryListeners.size,0);
});

test('运行时长自然增长不重复写入，阶段变更和结束仍保留真实计时', async t => {
  const request = { phase: 'requesting', outcome: 'running', elapsedMs: 100 };
  const h = harness({ memoryRuntime: { getDiagnosticState: () => ({ cseRequest: request }) } });
  t.after(h.channel.dispose);
  await h.channel.start();
  await h.channel.flush();
  Object.assign(request, { elapsedMs: 5100, phaseElapsedMs: 5000, attemptElapsedMs: 4800 });
  h.channel.capture();
  assert.equal(await h.channel.flush(), false);
  for (const change of [{ phase: 'saving' }, { outcome: 'completed', elapsedMs: 6500 }]) {
    Object.assign(request, change);
    h.channel.capture();
    assert.equal(await h.channel.flush(), true);
    assert.equal(h.writes.at(-1).data.events.at(-1).data.memory.cseRequest.elapsedMs, request.elapsedMs);
  }
});

test('CSE失败独立进入原私有槽并保当次后端行与请求归因',async t=>{
 const listeners=new Set(),run='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',floor='cccccccc-cccc-4ccc-8ccc-cccccccccccc';let memory={chatId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',lastCseError:null};
 let backend={latestRead:{recordType:'root',method:'GET',outcome:'failure',code:'BACKEND_NETWORK',sequence:1},lastFailure:{recordType:'root',method:'GET',outcome:'failure',code:'BACKEND_NETWORK',sequence:1}};
 const h=harness({memoryRuntime:{getDiagnosticState:()=>memory,subscribeActivity(fn){listeners.add(fn);return()=>listeners.delete(fn);}},backendDiagnosticProvider:()=>backend});t.after(h.channel.dispose);await h.channel.start();
 memory={...memory,lastCseError:{code:'BACKEND_NETWORK',phase:'retryableError',runId:run,floorId:floor,count:1,lastFailedAt:'2026-10-29T15:32:18.142Z',message:'SECRET'},cseRequest:{runId:run,phase:'saving',startedAt:1000,endedAt:2000,attempts:1,outcome:'failed'}};for(const fn of listeners)fn();await h.channel.flush();
 let failures=h.writes.at(-1).data.failures.filter(v=>v.failureSource==='lastCseError');assert.equal(failures.length,1);assert.equal(failures[0].memory.lastCseError.count,1);assert.equal(failures[0].memory.cseRequest.startedAt,1000);assert.equal(failures[0].backend.latestRead.recordType,'root');assert.doesNotMatch(JSON.stringify(h.writes),/SECRET/);
 backend={latestRead:{recordType:'checkpoint',method:'GET',outcome:'success',sequence:2},lastFailure:backend.lastFailure};memory={...memory,cseRequest:{runId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',phase:'fetch',startedAt:3000,outcome:'running'}};for(const fn of listeners)fn();await h.channel.flush();failures=h.writes.at(-1).data.failures.filter(v=>v.failureSource==='lastCseError');assert.equal(failures.length,1);assert.equal(failures[0].memory.cseRequest.startedAt,1000);assert.equal(failures[0].backend.latestRead.recordType,'root');
});

test('277私有启动计时仅捕获同域固定资源、白名单marks和有限数字', async t => {
  const origin = 'https://neutral.invalid';
  let resources = Array.from({ length: 10 }, (_, i) => ({ name: `${origin}/script.js?key=SECRET-${i}`, startTime: i,
    fetchStart: i, requestStart: i + 1, responseStart: i + 2, responseEnd: i + 3, duration: 3, transferSize: 100, encodedBodySize: 90, decodedBodySize: 120, secret: 'SECRET' }));
  resources.push({ ...resources[0], name: 'https://foreign.invalid/script.js?SECRET' },
    { ...resources[0], name: `${origin}/api/private-story?SECRET` },
    { ...resources[0], name: `${origin}/scripts/extensions/third-party/ST-QianQianJie/dist/qqj-app.js?v=SECRET`, duration: Infinity, transferSize: -1, decodedBodySize: 'SECRET' });
  const performanceRef = { timeOrigin: 1790000000000, getEntriesByType(type) {
    return type === 'navigation' ? [{ responseEnd: 100, domInteractive: 200, domContentLoadedEventStart: 300, loadEventStart: NaN, name: 'SECRET' }]
      : type === 'resource' ? resources : [{ name: '[init] start', startTime: 30 }, { name: '[init] batch2 done', startTime: 300 }, { name: '[init] getSettings done', startTime: 350 }, { name: '[init] loader hidden', startTime: 380 }, { name: 'SECRET mark', startTime: 400 }];
  } };
  const h = harness({ performanceRef, documentRef: { location: { origin } } }); t.after(h.channel.dispose);
  await h.channel.start(); await h.channel.flush();
  let startup = h.writes.at(-1).data.events.at(-1).data.startup;
  assert.equal(startup.timeOrigin, 1790000000000); assert.equal(startup.navigation.responseEnd, 100); assert.equal(startup.navigation.loadEventStart, null);
  assert.deepEqual(startup.resources.filter(row => row.kind === 'hostScript').map(row => row.startTime), [9]);
  assert.ok(startup.resources.length <= 8); assert.ok(startup.marks.length <= 8);
  const bundle = startup.resources.find(row => row.kind === 'qqjBundle');
  assert.equal(bundle.duration, null); assert.equal(bundle.transferSize, null); assert.equal(bundle.decodedBodySize, null);
  assert.deepEqual(startup.marks, [{ name: '[init] start', startTime: 30 }, { name: '[init] batch2 done', startTime: 300 }, { name: '[init] getSettings done', startTime: 350 }, { name: '[init] loader hidden', startTime: 380 }]);
  assert.doesNotMatch(JSON.stringify(h.writes), /SECRET|neutral\.invalid|foreign\.invalid|https:|requestUrl|entryType/u);
  const count = h.writes.length; h.channel.capture(); assert.equal(await h.channel.flush(), false); assert.equal(h.writes.length, count);
  resources = [...resources, { ...resources[0], name: `${origin}/scripts/extensions.js`, startTime: 500 }];
  h.channel.capture(); await h.channel.flush(); startup = h.writes.at(-1).data.events.at(-1).data.startup;
  assert.equal(startup.resources.find(row => row.kind === 'hostExtensions').startTime, 500);
});

test('277私有开关禁用不读performance，缺失或异常计时返回null', async t => {
  let reads = 0;
  const performanceRef = { getEntriesByType() { reads++; throw Error('SECRET'); } };
  for (const options of [{ initiallyEnabled: false }, { policy: { enabled: false } }]) {
    const h = harness({ ...options, performanceRef, backendDiagnosticProvider: () => assert.fail('禁用私有策略不能读缓存stats') }); t.after(h.channel.dispose);
    assert.equal(await h.channel.start(), false); h.channel.capture(); assert.equal(await h.channel.flush(), false);
  }
  assert.equal(reads, 0);
  for (const performanceRef of [null, { getEntriesByType() { throw Error('SECRET'); } }]) {
    const h = harness({ performanceRef }); t.after(h.channel.dispose); await h.channel.start(); await h.channel.flush();
    assert.equal(h.writes[0].data.events[0].data.startup, null); assert.doesNotMatch(JSON.stringify(h.writes), /SECRET/);
  }
});

test('277后端私有投影只取已有缓存布尔值与有限计数', () => {
  const backendState = { coreCache: { available: true, enabled: false, hits: 4, misses: 5, writes: 6, writeFailures: 0,
    corruptions: 1, evictedRecords: 2, estimatedBytes: 91000000, credentials: 'SECRET' } };
  const data = projectPrivateRecallDiagnostic(fixture(), null, { backendState });
  assert.deepEqual(data.backend.coreCache, { available: true, enabled: false, hits: 4, misses: 5, writes: 6, writeFailures: 0, corruptions: 1, evictedRecords: 2, estimatedBytes: 91000000 });
  backendState.coreCache.hits = Infinity; backendState.coreCache.available = 'SECRET';
  const invalid = projectPrivateRecallDiagnostic(fixture(), null, { backendState });
  assert.equal(invalid.backend.coreCache.hits, null); assert.equal(invalid.backend.coreCache.available, null);
  assert.doesNotMatch(JSON.stringify(invalid), /SECRET|credentials/);
});

test('记忆持久化诊断仅保留后端记录类型枚举', () => {
  const diagnostic = error => projectPrivateRecallDiagnostic({}, null, { memoryState: { lastExtractorError: error } }).memory.lastExtractorError;
  const value = diagnostic({ code: 'V3_MEMORY_PERSIST_FAILED', failureSource: 'backend', recordType: 'entity', entityType: 'place', displayName: 'SECRET', record: { content: 'SECRET' } });
  assert.equal(value.recordType, 'entity'); assert.equal(value.entityType, 'place'); assert.equal(value.failureSource, 'backend'); assert.doesNotMatch(JSON.stringify(value), /SECRET/u);
  assert.equal(diagnostic({ recordType: 'SECRET', entityType: 'SECRET', failureSource: 'backend' }).recordType, undefined);
  assert.equal(diagnostic({ recordType: 'entity', entityType: 'SECRET', failureSource: 'backend' }).entityType, undefined);
  assert.equal(diagnostic({ recordType: 'entity', entityType: 'place', failureSource: 'model' }).failureSource, undefined);
});
