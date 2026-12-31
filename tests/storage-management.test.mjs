import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { createActivitySignal, createPluginActivity } from '../src/plugin-activity.js';
import { classifyStorageRecords, createStorageManagement, createTauriTrashGcProgressStore, STORAGE_AUTO_BYTE_THRESHOLD, STORAGE_AUTO_RECORD_THRESHOLD } from '../src/storage-management.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { buildFoundationIndexes } from '../src/v3/foundation-runtime.js';
import { createSettingsStore } from '../src/settings.js';
import { createTuiqiaoActivity, readStudioRewriteBlocker } from '../src/v3/studio-rewrite-blocker.js';
import { createPublicMemoryBridge } from '../src/v3/public-memory-bridge.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { scanAssistantCandidates } from '../src/v3/foundation-domain.js';

const CHAT = '123e4567-e89b-42d3-a456-426614174000';
const HOST = 'host-chat';
const GENERATION = '223e4567-e89b-42d3-a456-426614174000';
const HEAD = '323e4567-e89b-42d3-a456-426614174000';
const RUN = '423e4567-e89b-42d3-a456-426614174000';
const FLOOR = '523e4567-e89b-42d3-a456-426614174000';
const MEMORY = '623e4567-e89b-42d3-a456-426614174000';
const ENTITY = '723e4567-e89b-42d3-a456-426614174000';
const BASELINE = '823e4567-e89b-42d3-a456-426614174000';
const DELTA = '923e4567-e89b-42d3-a456-426614174000';
const CURRENT = 'a23e4567-e89b-42d3-a456-426614174000';
const INDEX = 'b23e4567-e89b-42d3-a456-426614174000';
const USER = 'c23e4567-e89b-42d3-a456-426614174000';
const CHARACTER = 'd23e4567-e89b-42d3-a456-426614174000';
const NOW = '2026-09-21T00:00:00.000Z';
const HASH = `sha256:${'0'.repeat(64)}`;
const oldId = index => `f23e4567-e89b-42d3-a456-${String(index).padStart(12, '0')}`;

const prefixes = {
  floor: 'v3-floor-', floorMemory: 'v3-floor-memory-', entity: 'v3-entity-', baseline: 'v3-baseline-',
  stateDelta: 'v3-state-delta-', currentState: 'v3-current-state-', run: 'v3-run-', checkpoint: 'v3-checkpoint-',
};
const common = (type, id) => ({ schemaVersion: 3, recordType: type, id, chatId: CHAT, narrativeGeneration: GENERATION, createdAt: NOW, updatedAt: NOW, recordStatus: 'active', supersedes: null });
function validData(type, id) {
  if (type === 'run') return { ...common(type, id), parentCheckpointId: null, inputSnapshotFingerprint: null, mode: 'incremental', sessionEpoch: 1, inputFloorIds: [], phase: 'completed', completedFloorIds: [], failedItems: [], preparedRecordRefs: [], diagnostics: null, startedAt: NOW };
  if (type === 'checkpoint') return { ...common(type, id), parentCheckpointId: null, runId: RUN, sourceSnapshotFingerprint: null, indexLayout: null, capabilities: { foundationReady: true, memoryReady: false, cseReady: false, recallReady: false }, floorRange: { fromAssistantSeq: 0, toAssistantSeq: 0, floorIds: [] }, inputFingerprints: [], producedRefs: { floors: [], floorMemories: [], entities: [], events: [], claims: [], knowledge: [], stateDeltas: [], currentStates: [], stateProjections: [], episodes: [], threads: [], indexes: [] }, validation: { schemaValid: true, referencesValid: true, orderedReplayValid: true, stateFingerprint: HASH }, sealedAt: NOW };
  if (type === 'floor') {
    const canonicalContent = '测试楼层正文';
    const canonicalFingerprint = `sha256:${createHash('sha256').update(canonicalContent).digest('hex')}`;
    return { ...common(type, id), assistantSeq: 1, predecessorFloorId: null, hostLocator: { messageIndex: 1, swipeId: null, selectedSwipeIndex: null }, content: { canonicalContent, rawFingerprint: HASH, canonicalFingerprint, sanitizerFingerprint: HASH, formatVersion: 1 }, stability: { status: 'stable', stabilizedAt: NOW, stabilizedBy: 'manual' }, processing: { sourceSaved: true, memoryReady: false, cseRequired: false, cseReady: false, recallReady: false, runId: RUN, checkpointId: null } };
  }
  if (type === 'index') return { ...common(type, id), kind: 'floorOrder', shard: '0', sourceCheckpointId: HEAD, entries: [{ key: '1', refs: [{ recordType: 'floor', recordId: FLOOR, itemId: null }] }], entryCount: 1, contentFingerprint: HASH };
  if (type === 'floorMemory') return { ...common(type, id), floorId: FLOOR, extractorVersion: 'test', summary: { aiText: '摘要', userText: null, effectiveSource: 'ai', revisionNote: null }, summaryEvidenceRefs: [], chronology: [], locations: [], participants: [], actions: [], observations: [], informationTransfers: [], privateCognition: [], commitments: [], eventFragments: [], exactAnchors: [], openLoops: [], ambiguities: [], cseSignals: [] };
  if (type === 'entity') return { ...common(type, id), entityType: 'person', displayName: '测试人物', aliases: [], specialRole: 'none', firstSeenFloorId: null, lastSeenFloorId: null, status: 'established', mergedIntoEntityId: null, mergeEvidenceRefs: [], baselineClaimIds: [] };
  if (type === 'baseline') return { ...common(type, id), userPersona: { entityId: USER, name: '用户', description: '', aliases: [] }, characterCard: { entityId: CHARACTER, name: '角色', description: '', personality: '', scenario: '' }, worldInfoSources: [], fingerprint: HASH };
  if (type === 'stateDelta') return { ...common(type, id), floorId: FLOOR, floorMemoryId: MEMORY, baselineId: BASELINE, previousCurrentStateId: null, subjectSnapshots: [], noMaterialChange: true, fingerprint: HASH, source: { promptVersion: 'test', compilerVersion: 'test' } };
  if (type === 'currentState') return { ...common(type, id), baselineId: BASELINE, subjects: [], appliedDeltaIds: [], headFloorId: null, fingerprint: HASH };
  throw new TypeError(`unknown test type: ${type}`);
}
function validEnvelope(type, id, revision = 1) {
  const data = validData(type, id);
  const recordId = type === 'index' ? `v3-index-${data.kind}-${data.shard}-${data.id}` : `${prefixes[type]}${id}`;
  return { recordId, revision, data };
}
function rootData(chatId = CHAT, headCheckpointId = HEAD) {
  return { schemaVersion: 3, recordType: 'root', id: 'root', chatId, narrativeGeneration: GENERATION, status: 'ready', capabilities: { foundationReady: true, memoryReady: true, cseReady: true, recallReady: false }, headCheckpointId, sourceSnapshotFingerprint: null, stableBoundary: { assistantSeq: 0, floorId: null, canonicalFingerprint: null }, baselineId: BASELINE, activeRunId: null, indexManifest: { floor: [], entity: [], event: [], claim: [], knowledge: [], episode: [], thread: [], state: [], anchor: [], reverseRef: [] }, activeStateRefs: [], activeThreadRefs: [], createdAt: NOW, updatedAt: NOW, recordStatus: 'active', supersedes: null };
}
function reachable(chatId = CHAT) {
  return {
    status: 'ready', rootRevision: 9,
    root: rootData(chatId),
    run: { inputSnapshotFingerprint: null },
    indexesComplete: true,
    checkpoint: { id: HEAD, runId: RUN, narrativeGeneration: GENERATION, sourceSnapshotFingerprint: null,
      producedRefs: { floors: [FLOOR], floorMemories: [MEMORY], entities: [ENTITY], stateDeltas: [DELTA], currentStates: [CURRENT], indexes: [validEnvelope('index', INDEX).recordId] } },
  };
}
function recordsWithOld(oldCount = 3) {
  const source = reachable();
  const current = [
    { recordId: 'v3-root', revision: 9, data: rootData() }, validEnvelope('checkpoint', HEAD, 2), validEnvelope('run', RUN, 3),
    validEnvelope('floor', source.checkpoint.producedRefs.floors[0], 4), validEnvelope('floorMemory', source.checkpoint.producedRefs.floorMemories[0], 5),
    validEnvelope('entity', source.checkpoint.producedRefs.entities[0], 6), validEnvelope('baseline', source.root.baselineId, 7),
    validEnvelope('stateDelta', source.checkpoint.producedRefs.stateDeltas[0], 8), validEnvelope('currentState', source.checkpoint.producedRefs.currentStates[0], 9),
    validEnvelope('index', INDEX, 10),
  ];
  const old = Array.from({ length: oldCount }, (_, index) => validEnvelope('run', oldId(index), 20 + index));
  return [...current, ...old,
    { recordId: 'v3-time-head', revision: 31, data: { chatId: CHAT } },
    { recordId: 'v3-time-batch-old', revision: 32, data: { chatId: CHAT } },
    { recordId: 'v3-people-workspace', revision: 33, data: { chatId: CHAT } },
    { recordId: 'binding-private', revision: 34, data: { chatId: CHAT } },
    { recordId: 'v3-run-malformed', revision: 35, data: { schemaVersion: 3, recordType: 'run', id: 'different', chatId: CHAT } },
    { recordId: 'unknown-record', revision: 36, data: { private: true } },
  ];
}

function fixture({ oldCount = 3, busy = false, rootChanged = false, rootChatId = CHAT, removeHook = null, warmCache = false,
  cacheRootChanged = false, scanFailure = null, stableCount = 10, autoEnabled = false, vectorRuntime = null,
  trashGcSupport = undefined, pluginEnabled = true, trashGcCompletedAt = '', trashGcPages = null, streamRecords = false, onStreamRecord,
  extraRecords = [], reachableOverride = null, rootHeadCheckpointId = null, settingsStore = null, memoryRuntimeOverride = null,
  trashGcProgressStore = null, foregroundBusy = false, studioRewriteBusy = false, tuiqiao = null,
  documentRef, maintenance, isMaintenanceBusy } = {}) {
  let items = [...recordsWithOld(oldCount), ...extraRecords], memoryState = { chatId: CHAT, stableCount, memorySnapshotStatus: 'ready', memorySyncStatus: 'idle' }, isBusy = busy;
  const removes = [], ordinaryRemoves = [], listeners = new Set(), sessionCalls = [];
  const trashGcRequests = [], foregroundListeners = new Set();
  let foreground = foregroundBusy;
  const foregroundActivity = {
    subscribeActivity(listener) { foregroundListeners.add(listener); return () => foregroundListeners.delete(listener); },
  };
  let listCalls = 0, rootReads = 0, fullReads = 0, listFailure = null, rootReadFailure = null, maintenanceRootFailure = null;
  let streamedRecords = 0;
  let cacheRootMismatch = cacheRootChanged;
  let rootVersion = 9;
  let pendingScanFailure = scanFailure;
  const identity = { hostChatId: HOST, chatId: CHAT, characterLocator: 'char', personaLocator: 'persona' };
  let sessionState = { status: 'ready', identity };
  const session = {
    identity() {
      if (sessionState.status === 'suspended') throw Object.assign(new Error('suspended'), { code: 'CHAT_SESSION_SUSPENDED' });
      return identity;
    },
    suspend(chatId) { assert.equal(chatId, CHAT); sessionCalls.push('suspend'); sessionState = { status: 'suspended', identity }; return sessionState; },
    resume(chatId) { assert.equal(chatId, CHAT); sessionCalls.push('resume'); sessionState = { status: 'idle' }; return true; },
    async prepare() { sessionCalls.push('prepare'); sessionState = { status: 'ready', identity }; return sessionState; },
    getState: () => sessionState,
  };
  const settingsValue = settingsStore?.get() ?? { storageAutoCleanupEnabled: autoEnabled, storageAutoCleanupProgress: autoEnabled ? { [CHAT]: stableCount - 10 } : {}, storageTrashGcLastCompletedAt: trashGcCompletedAt };
  const settings = settingsStore ?? { get: () => settingsValue, update(patch) { Object.assign(settingsValue, structuredClone(patch)); } };
  let trashHealthCalls = 0, trashCollectCalls = 0, trashPageIndex = 0, trashGcOnCall = null;
  const client = {
    async list() { listCalls += 1; if (listFailure) { const failure = listFailure; listFailure = null; throw failure; } return structuredClone(items); },
    ...(streamRecords ? { async *iterRecords() { for (const item of items) { streamedRecords += 1; onStreamRecord?.(streamedRecords); yield structuredClone(item); } } } : {}),
    async get(_collection, recordId) {
      assert.equal(recordId, 'v3-root');
      if (maintenanceRootFailure) { const failure = maintenanceRootFailure; maintenanceRootFailure = null; throw failure; }
      return { revision: rootChanged ? 10 : 9, data: rootData(CHAT, rootChanged ? RUN : (rootHeadCheckpointId ?? HEAD)) };
    },
    async remove(_collection, recordId, revision) {
      ordinaryRemoves.push([recordId, revision]);
      throw new Error('存储管理不得调用普通 remove');
    },
    async removePermanent(_collection, recordId, revision) {
      removes.push([recordId, revision]);
      await removeHook?.(recordId, revision, items);
      const index = items.findIndex(item => item.recordId === recordId);
      if (index < 0) throw Object.assign(new Error('missing'), { status: 404 });
      if (items[index].revision !== revision) throw Object.assign(new Error('conflict'), { status: 409 });
      items.splice(index, 1);
      return { trashId: recordId };
    },
    ...(trashGcSupport === undefined ? {} : {
      async health() {
        trashHealthCalls += 1;
        if (trashGcSupport === '404') throw Object.assign(new Error('health route missing'), { status: 404 });
        if (trashGcSupport === '500') throw Object.assign(new Error('temporary health failure'), { status: 500 });
        return { capabilities: { trashGc: trashGcSupport } };
      },
      async collectExpiredTrash(_namespace, request) {
        trashCollectCalls += 1;
        trashGcRequests.push(structuredClone(request));
        await trashGcOnCall?.(trashCollectCalls);
        if (trashGcPages) return structuredClone(trashGcPages[Math.min(trashPageIndex++, trashGcPages.length - 1)]);
        return { scanned: 0, deleted: 0, failed: 0, complete: true };
      },
    }),
  };
  const store = {
    async readRoot() { rootReads += 1; if (rootReadFailure) { const failure = rootReadFailure; rootReadFailure = null; throw failure; }
      const root = cacheRootMismatch ? reachable('other-chat').root : rootData(CHAT, rootVersion === 9 ? (rootHeadCheckpointId ?? HEAD) : RUN);
      return { status: 'ready', revision: cacheRootMismatch ? 10 : rootVersion, data: root }; },
    async readReachable() {
      fullReads += 1;
      if (pendingScanFailure) { const failure = pendingScanFailure; pendingScanFailure = null; throw failure; }
      const value = reachableOverride ? structuredClone(reachableOverride) : reachable(rootChatId);
      if (!cacheRootMismatch && rootVersion !== 9) {
        value.rootRevision = rootVersion;
        value.root.headCheckpointId = RUN;
        value.checkpoint.id = RUN;
      }
      return structuredClone(value);
    },
  };
  const memoryRuntime = {
    getState: () => memoryState,
    getActivityState: () => memoryState,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  let enabled = pluginEnabled;
  const hostAdapter = { snapshot: () => ({ chatId: HOST, context: { chatMetadata: { qianqianjie: { chatId: CHAT } } } }) };
  const manager = createStorageManagement({
    client: maintenance ? { ...client, maintenance } : client, documentRef, isMaintenanceBusy,
    store, settings, memoryRuntime: memoryRuntimeOverride ?? memoryRuntime, foundationRuntime: { getReachable: () => warmCache ? reachable() : null },
    vectorRuntime,
    session,
    hostAdapter,
    isBusy: () => isBusy,
    isEnabled: () => enabled,
    activitySources: [foregroundActivity, ...(tuiqiao ? [tuiqiao] : [])],
    isTrashGcForegroundBusy: () => foreground,
    isStudioRewriteBusy: () => studioRewriteBusy || tuiqiao?.probe(),
    trashGcProgressStore,
    logger: { warn() {} },
  });
  return {
    manager, removes, ordinaryRemoves, settingsValue, session, sessionCalls, store, client, hostAdapter,
    counts: () => ({ listCalls, rootReads, fullReads, streamedRecords }),
    trashGcCalls: () => ({ health: trashHealthCalls, collect: trashCollectCalls }),
    trashGcRequests,
    setForegroundBusy(value) { foreground = value; for (const listener of foregroundListeners) listener(); },
    setStudioRewriteBusy(value) { studioRewriteBusy = value; for (const listener of foregroundListeners) listener(); },
    failNextScan(error) { pendingScanFailure = error; },
    failNextList(error) { listFailure = error; },
    failNextRootRead(error) { rootReadFailure = error; },
    failNextMaintenanceRootRead(error) { maintenanceRootFailure = error; },
    changeCacheRoot() { cacheRootMismatch = true; },
    setRootVersion(value) { rootVersion = value; },
    setBusy(value) { isBusy = value; for (const listener of listeners) listener(memoryState); },
    setPluginEnabled(value) { enabled = value; },
    setTrashGcOnCall(callback) { trashGcOnCall = callback; },
    setStableCount(value) { memoryState = { ...memoryState, stableCount: value }; for (const listener of listeners) listener(memoryState); },
    setMemoryActivity(patch) { memoryState = { ...memoryState, ...patch }; for (const listener of listeners) listener(memoryState); },
    records: () => items,
};
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitForState(predicate) {
  const deadline = performance.now() + 5000;
  while (!predicate() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
}

test('Studio 排队时推迟自动清理；重写结束后仍先等千千结前台记忆', async t => {
  const f = fixture({ autoEnabled: true, oldCount: 100, studioRewriteBusy: true });
  t.after(() => f.manager.dispose());
  await tick();
  assert.equal(f.manager.getState().autoPending, true);
  assert.equal(f.counts().fullReads, 0);
  f.setForegroundBusy(true);
  f.setStudioRewriteBusy(false);
  await tick();
  assert.equal(f.counts().fullReads, 0);
  assert.equal(f.removes.length, 0);
  const settled = waitForOperationSettled(f.manager);
  f.setForegroundBusy(false);
  assert.equal(await settled, true);
  assert.equal(f.manager.getState().lastResult?.deletedCount, 100);
});

test('TT 首页忙碌时可只读统计，拒绝重复请求、聊天切换、停用和任何写操作', async () => {
  const wait = Promise.withResolvers();
  const f = fixture({ busy: true, foregroundBusy: true, studioRewriteBusy: true, isMaintenanceBusy: () => true,
    maintenance: async (action, { selected, check, current }) => {
      check();
      assert.equal(action, 'scan');
      assert.equal(current, null);
      assert.deepEqual(selected, []);
      await wait.promise;
      check();
      return { usageOnly: true };
    } });
  const host = f.hostAdapter.snapshot;
  f.hostAdapter.snapshot = () => ({ chatId: '', context: {} });
  const scan = f.manager.maintenance('scan', { summaryOnly: true, selected: [CHAT] });
  assert.equal(f.manager.getActivityState().busy, false);
  for (const action of ['scan', 'compact']) await assert.rejects(f.manager.maintenance(action), { code: 'QQJ_STORAGE_BUSY' });
  await assert.rejects(f.manager.maintenance('delete'), { code: 'QQJ_STORAGE_CHAT_REQUIRED' });
  wait.resolve();
  assert.ok((await scan).usageOnly);
  assert.ok((await f.manager.maintenance('scan')).usageOnly);
  await assert.rejects(f.manager.maintenance('compact'), { code: 'QQJ_STORAGE_BUSY' });
  await assert.rejects(f.manager.maintenance('scan', { signal: AbortSignal.abort() }), { code: 'QQJ_STORAGE_STOPPED' });
  f.setPluginEnabled(false);
  await assert.rejects(f.manager.maintenance('scan'), { code: 'QQJ_STORAGE_STOPPED' });
  f.setPluginEnabled(true);
  const changed = f.manager.maintenance('scan');
  f.hostAdapter.snapshot = host;
  await assert.rejects(changed, { code: 'QQJ_STORAGE_CHAT_CHANGED' });
  for (const action of ['scan', 'compact', 'delete']) await assert.rejects(f.manager.maintenance(action), { code: 'QQJ_STORAGE_BUSY' });
  assert.deepEqual(f.sessionCalls, []);
  f.manager.dispose();
});

test('TT 当前聊天楼数仅取已发布检查点的记忆引用，未加载时不触发扫描', () => {
  for (const warmCache of [true, false]) {
    const f = fixture({ warmCache, stableCount: 700, maintenance: async () => assert.fail() });
    const before = f.counts();
    assert.equal(f.manager.getState().rememberedFloors, warmCache ? 1 : undefined);
    assert.deepEqual(f.counts(), before);
    f.manager.dispose();
  }
});

test('TT 重置只在空闲首页执行，拒绝重复、聊天内和改写中发起', async () => {
  const wait = Promise.withResolvers();
  const f = fixture({ maintenance: async (action, { current, check }) => {
    assert.equal(action, 'reset');
    assert.equal(current, null);
    check();
    await wait.promise;
    check();
    return { cleared: 5 };
  } });
  let open = true;
  f.hostAdapter.snapshot = () => ({ chatId: open ? 'chat' : '', context: {} });
  await assert.rejects(f.manager.maintenance('reset'), { code: 'QQJ_STORAGE_HOME_REQUIRED' });
  open = false;
  f.setStudioRewriteBusy(true);
  await assert.rejects(f.manager.maintenance('reset'), { code: 'QQJ_STORAGE_BUSY' });
  f.setStudioRewriteBusy(false);
  const job = f.manager.maintenance('reset');
  await assert.rejects(f.manager.maintenance('reset'), { code: 'QQJ_STORAGE_BUSY' });
  open = true;
  wait.resolve();
  await assert.rejects(job, { code: 'QQJ_STORAGE_CHAT_CHANGED' });
  open = false;
  assert.equal((await f.manager.maintenance('reset')).cleared, 5);
  assert.deepEqual(f.sessionCalls, []);
  f.manager.dispose();
});

test('TT 首页整理和查看占用不创建聊天，离开首页、停用和删除请求均停止', async () => {
  const calls = [];
  let open = false;
  const f = fixture({ maintenance: async (action, { current, check }) => {
    check();
    assert.equal(current, null);
    calls.push(action);
    if (calls.length === 3) open = true;
    check();
    return { reduced: 3 };
  } });
  f.hostAdapter.snapshot = () => ({ chatId: open ? 'new' : '', context: { groupId: null } });
  f.session.identity = () => { throw new Error('no chat'); };
  assert.equal(f.manager.getState().ttHome, true);
  assert.equal((await f.manager.maintenance('compact')).reduced, 3);
  await f.manager.maintenance('scan');
  await assert.rejects(f.manager.maintenance('delete', { selected: [CHAT] }), { code: 'QQJ_STORAGE_CHAT_REQUIRED' });
  f.setStudioRewriteBusy(true);
  await assert.rejects(f.manager.maintenance('compact'), { code: 'QQJ_STORAGE_BUSY' });
  f.setStudioRewriteBusy(false);
  f.setPluginEnabled(false);
  await assert.rejects(f.manager.maintenance('compact'), { code: 'QQJ_STORAGE_STOPPED' });
  f.setPluginEnabled(true);
  await assert.rejects(f.manager.maintenance('compact'), { code: 'QQJ_STORAGE_CHAT_CHANGED' });
  assert.deepEqual(calls, ['compact', 'scan', 'compact']);
  assert.equal(f.manager.getState().busy, false);
  assert.deepEqual(f.sessionCalls, []);
  f.manager.dispose();
});

for (const platform of ['Win32', 'Android']) {
  test(platform + ' TT 259 楼已记忆但待复核，不启动自动扫描，恢复空闲才重核', async t => {
    mockWindowsTt(t).navigator.platform = platform;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1234567 });
    const f = fixture({ autoEnabled: true, stableCount: 259, maintenance: async () => assert.fail(), streamRecords: true });
    t.after(() => f.manager.dispose());
    f.setMemoryActivity({ memorySyncStatus: 'needsReview', busy: false });
    t.mock.timers.tick(1500); await tick();
    assert.equal(f.counts().fullReads, 0);
    assert.equal(f.counts().streamedRecords, 0);
    assert.equal(f.manager.getState().autoPending, true);
    assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 249);
    assert.equal(f.manager.getAutomaticScanDiagnostic().reason, 'needsReview');
    f.setMemoryActivity({ memorySyncStatus: 'idle', busy: true });
    t.mock.timers.tick(1500); await tick();
    assert.equal(f.counts().fullReads, 0);
    f.setMemoryActivity({ busy: false });
    t.mock.timers.tick(1499); await tick();
    assert.equal(f.counts().fullReads, 0);
    t.mock.timers.tick(1);
    t.mock.timers.reset();
    assert.equal(await waitForOperationSettled(f.manager), true);
    assert.equal(f.counts().fullReads, 1);
    assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 259);
    assert.equal(f.manager.getAutomaticScanDiagnostic().rows, f.records().length);
    assert.equal(f.removes.length, 0);
  });

  test(platform + ' TT 推敲晚到且没有通知，自动扫描在下一批内停下并释放等待', async t => {
    mockWindowsTt(t).navigator.platform = platform;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1234567 });
    const job = Promise.withResolvers();
    const chat = [{ is_user: false, swipe_id: 1 }];
    let ticket;
    const api = { apiVersion: 1, probe: () => ticket };
    const tuiqiao = createTuiqiaoActivity(() => ({ chatId: HOST, chat }), {
      __TAURITAVERN__: {}, [Symbol.for('st.tuiqiao.job-state.v1')]: api });
    const f = fixture({ autoEnabled: true, stableCount: 259, oldCount: 110, streamRecords: true, tuiqiao,
      maintenance: async () => assert.fail(), onStreamRecord(n) { if (n === 2) ticket = { done: job.promise }; } });
    t.after(() => { f.manager.dispose(); job.resolve(); });
    t.mock.timers.tick(1500);
    t.mock.timers.reset();
    await waitForState(() => f.manager.getAutomaticScanDiagnostic()?.state === 'paused');
    assert.ok(f.counts().streamedRecords >= 2 && f.counts().streamedRecords <= 32);
    assert.equal(f.manager.hasStudioBlockingActivity(), false);
    assert.equal(f.manager.getAutomaticScanDiagnostic().reason, 'rewrite');
    assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 249);
    assert.equal(f.removes.length, 0);
    assert.deepEqual(f.sessionCalls, []);
  });

  test(platform + ' TT 读取途中前台接手，终止只读自动统计并保留原进度', async t => {
    mockWindowsTt(t).navigator.platform = platform;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1234567 });
    const gate = Promise.withResolvers();
    const f = fixture({ autoEnabled: true, oldCount: 102, stableCount: 259, maintenance: async () => assert.fail() });
    t.after(() => { gate.resolve(); f.manager.dispose(); });
    const read = f.store.readReachable;
    let signal;
    f.store.readReachable = async options => { signal = options.signal; await gate.promise; return read(); };
    t.mock.timers.tick(1500); await tick();
    assert.ok(signal);
    assert.equal(f.manager.hasStudioBlockingActivity(), true);
    f.setForegroundBusy(true);
    assert.equal(signal.aborted, true);
    assert.equal(f.manager.hasStudioBlockingActivity(), false);
    gate.resolve(); await tick();
    assert.equal(f.counts().listCalls, 0);
    assert.equal(f.removes.length, 0);
    assert.deepEqual(f.sessionCalls, []);
    assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 249);
    assert.equal(f.manager.getAutomaticScanDiagnostic().reason, 'foreground');
  });
}

for (const platform of ['Win32', 'Android']) test(platform + ' TT 1000 次活动通知在面板关闭时不重建状态，隐藏期间不扫描，返回空闲后只扫一次', async t => {
  mockWindowsTt(t).navigator.platform = platform;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1234567 });
  const doc = new EventTarget();
  let reads = 0;
  const value = {storageAutoCleanupEnabled:true, storageAutoCleanupProgress:{[CHAT]:0}};
  const settingsStore = { get() { reads++; return value; }, update(patch) { Object.assign(value,patch); } };
  const f=fixture({ documentRef:doc, settingsStore, maintenance:async()=>({}), stableCount:10 });
  t.after(()=>f.manager.dispose());
  const before=reads;
  let changes=0;
  f.manager.subscribeActivity(()=>{changes++;});
  for (let i=0;i<1000;i++) f.setForegroundBusy(i%2===0);
  await tick();
  assert.equal(reads,before);
  assert.equal(changes,0);
  doc.hidden=true;doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(1600); await tick();
  assert.equal(f.counts().listCalls,0);
  doc.hidden=false;doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(1200);
  for (let i=0;i<1000;i++) f.setForegroundBusy(i%2===0);
  t.mock.timers.tick(1499); await tick();
  assert.equal(f.counts().listCalls,0);
  const settled = waitForOperationSettled(f.manager);
  t.mock.timers.tick(1);
  assert.equal(await settled,true);
  assert.equal(f.counts().listCalls,1);
  assert.ok(changes>0);
  assert.equal(f.removes.length,0);
});

for (const platform of ['Win32', 'Android']) test(platform + ' TT 隐藏时停止自动统计，返回重试，不中断独立读取', async t => {
  mockWindowsTt(t).navigator.platform = platform;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1234567 });
  const doc = new EventTarget();
  const change = hidden => { doc.hidden = hidden; doc.dispatchEvent(new Event('visibilitychange')); };
  const f = fixture({ documentRef:doc, maintenance:async()=>({}), stableCount:10,
    settingsStore:{ get:()=>({ storageAutoCleanupEnabled:true, storageAutoCleanupProgress:{[CHAT]:0} }), update(){} } });
  t.after(()=>f.manager.dispose());
  const read = f.store.readReachable;
  const gate = Promise.withResolvers();
  let signal;
  f.store.readReachable = async options => { signal = options.signal; await gate.promise; return read(options); };
  t.mock.timers.tick(1500); await tick();
  assert.equal(signal.aborted,false);
  change(true);
  assert.equal(signal.aborted,true);
  gate.resolve(); await tick();
  assert.equal(f.counts().listCalls,0);
  change(false);
  const settled = waitForOperationSettled(f.manager);
  t.mock.timers.tick(1500);
  assert.equal(await settled,true);
  assert.equal(f.counts().listCalls,1);
  const independent = f.manager.scan();
  change(true);
  assert.equal((await independent).status,'ready');
  assert.equal(f.removes.length,0);
});

for (const platform of ['Win32', 'Android']) test(platform + ' TT 自动清理已开始时切后台，不中断提交且仅清理已核对的旧记录', async t => {
  mockWindowsTt(t).navigator.platform = platform;
  const doc = new EventTarget();
  const f = fixture({ documentRef:doc, maintenance:async()=>({}), autoEnabled:true, oldCount:100,
    removeHook() {
      if (doc.hidden) return;
      doc.hidden = true;
      doc.dispatchEvent(new Event('visibilitychange'));
      f.manager.stopPanelScan();
    } });
  t.after(()=>f.manager.dispose());
  const active = structuredClone(recordsWithOld(0));
  assert.equal(await waitForOperationSettled(f.manager),true);
  assert.equal(doc.hidden,true);
  assert.equal(f.manager.getState().lastResult?.deletedCount,100);
  assert.equal(f.removes.length,100);
  assert.deepEqual(f.records(),active);
});

test('TT 收起面板停止手动明细读取，不会中止其他调用或执行删除', async () => {
  const f=fixture({ maintenance:async()=>({}), streamRecords:true, oldCount:520 });
  const progress=[];
  const unsub=f.manager.subscribe(state=>{ if (state.scanned) progress.push(state.scanned); });
  const scan=f.manager.scan({panel:true});
  f.manager.stopPanelScan();
  assert.equal((await scan).status,'cancelled');
  assert.equal(f.counts().streamedRecords,0);
  const other=f.manager.scan();
  f.manager.stopPanelScan();
  assert.equal((await other).status,'ready');
  assert.ok(progress.includes(256) && progress.includes(512));
  assert.equal(f.removes.length,0);
  unsub(); f.manager.dispose();
});

test('TT 重复副本检查无需聊天，合并唤醒，让行推敲，退后台及卸载即停', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1234567 });
  const doc = new EventTarget();
  let calls = 0, stop;
  const f = fixture({ documentRef: doc, studioRewriteBusy: true, maintenance: async (action, { check }) => {
    check(); calls++; stop = check; assert.equal(action, 'dedupe');
    return { removed: 12, conflicts: 1, skipped: 0 };
  } });
  f.session.identity = () => { throw Error('no chat'); };
  const wake = () => doc.dispatchEvent(new Event('visibilitychange'));
  for (let i = 0; i < 20; i++) f.manager.requestDuplicateCheck();
  t.mock.timers.tick(6000);
  assert.equal(calls, 0);
  f.setStudioRewriteBusy(false);
  t.mock.timers.tick(6000); await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(f.manager.getState().duplicateReport.conflicts, 1);
  doc.hidden = true; wake(); assert.throws(stop);
  doc.hidden = false; wake(); wake();
  t.mock.timers.tick(59999); assert.equal(calls, 1);
  t.mock.timers.tick(1); await Promise.resolve(); assert.equal(calls, 2);
  f.manager.dispose(); wake(); t.mock.timers.tick(120000); assert.equal(calls, 2);
  assert.throws(stop);
  const st = fixture({ documentRef: doc });
  assert.equal(st.manager.requestDuplicateCheck, undefined); st.manager.dispose();
});

for (const linked of [false, true]) test('记忆完成后自动扫描转清理，推敲让行接入=' + linked, async t => {
  const scan = Promise.withResolvers(), lock = Promise.withResolvers(), job = Promise.withResolvers();
  const chat = [{ is_user: false, swipe_id: 2 }], host = { chatId: HOST, chat };
  const target = { chat, messageId: 0, message: chat[0] };
  let ticket, signal, locked = false;
  const root = { __TAURITAVERN__: {}, [Symbol.for('st.tuiqiao.job-state.v1')]: {
    apiVersion: 1, probe: q => q.chatId === HOST && q.messageIndex === 0 && q.swipeId === 2 ? ticket : null,
  } };
  const tuiqiao = linked ? createTuiqiaoActivity(() => host, root) : null;
  const f = fixture({ autoEnabled: true, oldCount: 100, stableCount: 199, tuiqiao });
  t.after(() => { job.resolve(); scan.resolve(); lock.resolve(); f.manager.dispose(); });
  const read = f.store.readReachable, get = f.client.get;
  f.store.readReachable = async options => { signal = options.signal; await scan.promise; return read(options); };
  f.client.get = async (...args) => { locked = true; await lock.promise; return get(...args); };
  const bridge = createPublicMemoryBridge({ session: f.session, store: f.store, hostAdapter: f.hostAdapter,
    studioRewriteBlocker: input => readStudioRewriteBlocker(input, {
      currentHost: host, memoryRuntime: { getStudioRewriteWaits: () => [] },
      compactClient: { hasStudioBlockingActivity: () => false },
      otherActivity: () => { tuiqiao?.probe(input); return f.manager.hasStudioBlockingActivity(); },
    }) });
  await waitForState(() => signal);
  assert.ok(signal);
  assert.equal(bridge.getStatus().status, 'ready');
  assert.match(bridge.getStudioRewriteBlocker(target), /写入记忆/);
  ticket = { roundId: 1, done: job.promise };
  if (linked) {
    assert.equal(tuiqiao.probe({ ...target, message: {} }), false);
    assert.equal(tuiqiao.probe(), true);
    assert.equal(signal.aborted, false);
    assert.equal(bridge.getStudioRewriteBlocker(target), '');
    assert.equal(signal.aborted, true);
    scan.resolve();
    await tick();
    assert.equal(locked, false);
    assert.equal(bridge.getStatus().status, 'ready');
    assert.deepEqual(f.sessionCalls, []);
    ticket = null;
    job.resolve('saved');
  } else scan.resolve();
  await waitForState(() => locked);
  assert.ok(locked);
  assert.equal(bridge.getStatus().status, 'not-ready');
  assert.equal(f.removes.length, 0);
  lock.resolve();
  await waitForState(() => f.manager.getState().lastResult);
  assert.equal(bridge.getStatus().status, 'ready');
  assert.equal(f.removes.length, 100);
});

test('Studio 入队中止在途自动扫描，重写结束后从有效快照重新检查', async t => {
  let releaseRead;
  const heldRead = new Promise(resolve => { releaseRead = resolve; });
  const f = fixture({ autoEnabled: true, oldCount: 100 });
  t.after(() => { releaseRead(); f.manager.dispose(); });
  const read = f.store.readReachable;
  let scanSignal;
  f.store.readReachable = async options => {
    if (!scanSignal) { scanSignal = options?.signal; await heldRead; }
    return read(options);
  };
  let summaryBusy = true;
  const summary = createActivitySignal(() => ({ busy: summaryBusy, phase: 'extracting' }));
  const activity = createPluginActivity([f.manager, summary]);
  t.after(() => activity.dispose());
  await tick();
  assert.ok(scanSignal);
  assert.equal(f.manager.getState().status, 'scanning', '存储页保留扫描进度');
  assert.equal(activity.getState().phase, 'extracting', '扫描不会盖住摘要');
  summaryBusy = false;
  summary.notifyActivity();
  assert.deepEqual(activity.getState(), { busy: false, phase: null, copy: '', backgroundPhase: 'scanning' });
  f.setStudioRewriteBusy(true);
  assert.equal(scanSignal.aborted, true);
  assert.equal(f.manager.hasStudioBlockingActivity(), false);
  assert.equal(f.removes.length, 0);
  f.setStudioRewriteBusy(false);
  releaseRead();
  await waitForState(() => f.manager.getState().lastResult);
  assert.equal(f.manager.getState().lastResult?.deletedCount, 100);
  await waitForState(() => !activity.getState().backgroundPhase);
  assert.equal(activity.getState().busy, false);
});

test('Studio 在锁内核验期间入队，释放保护且尚未删除任何记录', async t => {
  let releaseRoot;
  const heldRoot = new Promise(resolve => { releaseRoot = resolve; });
  const f = fixture({ autoEnabled: true, oldCount: 100 });
  t.after(() => { releaseRoot(); f.manager.dispose(); });
  const get = f.client.get;
  let validating = false;
  f.client.get = async (...args) => {
    if (!validating) { validating = true; await heldRoot; }
    return get(...args);
  };
  await waitForState(() => validating);
  assert.equal(validating, true);
  assert.equal(f.session.getState().status, 'suspended');
  f.setStudioRewriteBusy(true);
  releaseRoot();
  await waitForState(() => f.manager.getState().autoPending);
  assert.equal(f.session.getState().status, 'ready');
  assert.equal(f.manager.hasStudioBlockingActivity(), false);
  assert.equal(f.removes.length, 0);
});

test('Studio 在删除期间等待保护释放，删除后的统计复扫并行', async t => {
  let releaseDelete, releaseRefresh;
  const heldDelete = new Promise(resolve => { releaseDelete = resolve; });
  const heldRefresh = new Promise(resolve => { releaseRefresh = resolve; });
  const f = fixture({ autoEnabled: true, oldCount: 100, async removeHook(recordId, _revision, records) {
    await heldDelete;
    if (recordId === `v3-run-${oldId(0)}`) records.splice(records.findIndex(record => record.recordId === recordId), 1);
  } });
  t.after(() => { releaseDelete(); releaseRefresh(); f.manager.dispose(); });
  const list = f.client.list;
  let refreshing = false;
  f.client.list = async (...args) => {
    if (f.removes.length === 100) { refreshing = true; await heldRefresh; }
    return list(...args);
  };
  await waitForState(() => f.removes.length);
  assert.ok(f.removes.length);
  f.setStudioRewriteBusy(true);
  assert.equal(f.manager.hasStudioBlockingActivity(), true);
  assert.equal(f.session.getState().status, 'suspended');
  releaseDelete();
  await waitForState(() => refreshing);
  assert.equal(refreshing, true);
  assert.equal(f.session.getState().status, 'ready');
  assert.equal(f.manager.getActivityState().phase, 'scanning');
  assert.equal(f.manager.hasStudioBlockingActivity(), false);
  releaseRefresh();
  await waitForState(() => f.manager.getState().lastResult);
  assert.equal(f.manager.getState().lastResult?.deletedCount, 99);
  assert.equal(f.manager.getState().lastResult?.convergedCount, 1);
});

test('自动清理在原根全部确删后更新统计，不再读取整档；手动刷新仍读取真实数据', async t => {
  const f = fixture({ autoEnabled: true, oldCount: 100 });
  t.after(() => f.manager.dispose());
  await waitForState(() => f.manager.getState().lastResult);
  const state = f.manager.getState();
  assert.equal(state.lastResult?.deletedCount, 100);
  assert.equal(state.lastResult?.remainingCount, 0);
  assert.equal(state.stats?.total.count, f.records().length);
  assert.deepEqual(state.stats?.cleanup, { count: 0, bytes: 0 });
  assert.equal(f.counts().listCalls, 1);
  const refreshed = await f.manager.scan();
  assert.deepEqual(refreshed.stats, state.stats);
  assert.equal(f.counts().listCalls, 2);
});

test('切聊天时即使没有请求新统计，activity也取消旧手动扫描', async () => {
  const f = fixture(), otherId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  let selected = { ...f.session.identity() }, announce, release;
  const entered = new Promise(resolve => { announce = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let produced = 0, aborted = 0;
  f.session.identity = () => selected;
  f.hostAdapter.snapshot = () => ({ chatId: selected.hostChatId, context: { chatMetadata: { qianqianjie: { chatId: selected.chatId } } } });
  f.client.iterRecords = async function* (_collection, { signal } = {}) {
    produced++; yield structuredClone(f.records()[0]);
    announce();
    await new Promise((resolve, reject) => {
      const abort = () => { aborted++; reject(signal.reason); };
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      gate.then(() => { signal?.removeEventListener('abort', abort); resolve(); });
    });
    for (const item of f.records().slice(1)) { produced++; yield structuredClone(item); }
  };
  const pending = f.manager.scan(), result = pending.then(value => ({ value }), error => ({ error }));
  try {
    await entered;
    selected = { ...selected, chatId: otherId, hostChatId: 'other-host' };
    f.setBusy(false);
    await tick();
    assert.equal(aborted, 1, '不依赖新聊天再次调用scan');
    assert.equal((await result).error?.code, 'QQJ_STORAGE_CHAT_CHANGED');
    assert.equal(produced, 1, '取消后不再读取旧聊天的后续记录');
    assert.equal(f.manager.getActivityState().busy, false);
    assert.equal(f.manager.getState().chatId, otherId);
    assert.equal(f.manager.getState().status, 'idle');
    f.setBusy(false);
    await tick();
    assert.equal(aborted, 1, '后续通知不会重复取消已结束的扫描');
  } finally {
    release(); await Promise.allSettled([pending]); f.manager.dispose();
  }
});

test('切聊天后新的手动统计取消旧只读扫描，旧finally不清掉新扫描', async t => {
  for (const streaming of [true, false]) await t.test(streaming ? 'iterRecords' : 'legacy list', async () => {
    const f = fixture(), otherId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    let selected = { ...f.session.identity() }, announceA, releaseA, releaseB;
    const enteredA = new Promise(resolve => { announceA = resolve; });
    const gateA = new Promise(resolve => { releaseA = resolve; });
    const gateB = new Promise(resolve => { releaseB = resolve; });
    const calls = { startedA: 0, startedB: 0, abortedA: 0, producedA: 0 };
    const wait = (gate, signal, onAbort = () => {}) => new Promise((resolve, reject) => {
      const abort = () => { onAbort(); reject(signal.reason); };
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      gate.then(() => { signal?.removeEventListener('abort', abort); resolve(); });
    });
    const recordsFor = chatId => f.records().map(item => {
      const value = structuredClone(item);
      if (value.data.chatId === CHAT) value.data.chatId = chatId;
      return value;
    });
    f.session.identity = () => selected;
    f.hostAdapter.snapshot = () => ({ chatId: selected.hostChatId, context: { chatMetadata: { qianqianjie: { chatId: selected.chatId } } } });
    f.store.readReachable = async () => reachable(selected.chatId);
    if (streaming) f.client.iterRecords = async function* (collection, { signal } = {}) {
      if (collection === `chat-${CHAT}`) {
        calls.startedA++;
        const records = recordsFor(CHAT); calls.producedA++; yield records[0];
        announceA(); await wait(gateA, signal, () => { calls.abortedA++; });
        for (const item of records.slice(1)) { calls.producedA++; yield item; }
      } else {
        calls.startedB++; await gateB;
        yield* recordsFor(otherId);
      }
    };
    else f.client.list = async (collection, { signal } = {}) => {
      if (collection === `chat-${CHAT}`) {
        calls.startedA++; announceA(); await wait(gateA, signal, () => { calls.abortedA++; });
        calls.producedA += f.records().length;
        return recordsFor(CHAT);
      }
      calls.startedB++; await gateB; return recordsFor(otherId);
    };
    const first = f.manager.scan(), firstResult = first.then(value => ({ value }), error => ({ error }));
    let second;
    try {
      await enteredA;
      const producedBeforeSwitch = calls.producedA;
      selected = { ...selected, chatId: otherId, hostChatId: 'other-host' };
      second = f.manager.scan();
      await tick();
      assert.equal(calls.startedB, 1, 'B不能继续等待A的operation.promise');
      const stale = await firstResult;
      assert.equal(stale.error?.code, 'QQJ_STORAGE_CHAT_CHANGED');
      assert.equal(calls.abortedA, 1);
      assert.equal(calls.producedA, producedBeforeSwitch, '取消后不读取A的后续记录');
      assert.equal(f.manager.getActivityState().busy, true, 'A的finally不清除正在等待的B扫描');
      assert.equal(f.manager.getState().status, 'scanning');
      assert.equal(f.manager.getState().chatId, otherId);
      releaseB();
      const result = await second;
      assert.equal(result.identity.chatId, otherId);
      assert.equal(f.manager.getState().status, 'ready');
      assert.equal(f.manager.getState().stats.total.count, f.records().length);
      assert.equal(f.manager.getActivityState().busy, false);
    } finally {
      releaseA(); releaseB();
      await Promise.allSettled([first, second]);
      f.manager.dispose();
    }
  });
});

test('旧后端确认不支持回收站清理后，多次 activity 不会重复调度且事件循环可继续', async () => {
  const f = fixture({ trashGcSupport: false });
  let checkingTransitions = 0;
  const unsubscribe = f.manager.subscribe(state => {
    if (state.trashGc.status === 'checking') checkingTransitions += 1;
  });
  await tick();
  f.setStableCount(11);
  f.setStableCount(12);
  f.setStableCount(13);
  await tick();
  assert.deepEqual(f.trashGcCalls(), { health: 1, collect: 0 });
  assert.equal(checkingTransitions, 1);
  assert.equal(f.manager.getState().trashGc.status, 'unsupported');
  assert.equal((await f.manager.collectExpiredTrash()).status, 'unsupported');
  assert.deepEqual(f.trashGcCalls(), { health: 2, collect: 0 }, '手动操作可显式重新核查后端能力');
  unsubscribe();
  f.manager.dispose();

  const missingRoute = fixture({ trashGcSupport: '404' });
  await tick();
  assert.equal(missingRoute.manager.getState().trashGc.status, 'unsupported');
  missingRoute.setStableCount(11);
  await tick();
  assert.deepEqual(missingRoute.trashGcCalls(), { health: 1, collect: 0 });
  missingRoute.manager.dispose();
});

test('到期维护服从插件启用状态和24小时完整检查间隔', async () => {
  const disabled = fixture({ pluginEnabled: false, trashGcSupport: true });
  await tick();
  assert.deepEqual(disabled.trashGcCalls(), { health: 0, collect: 0 });
  disabled.setPluginEnabled(true);
  disabled.setStableCount(11);
  for (let attempt = 0; attempt < 30 && disabled.manager.getState().trashGc.status !== 'completed'; attempt += 1) await tick();
  assert.equal(disabled.manager.getState().trashGc.status, 'completed');
  assert.deepEqual(disabled.trashGcCalls(), { health: 1, collect: 1 });
  disabled.setStableCount(12);
  disabled.setStableCount(13);
  await tick();
  assert.deepEqual(disabled.trashGcCalls(), { health: 1, collect: 1 });
  disabled.manager.dispose();

  const recent = fixture({ trashGcSupport: true, trashGcCompletedAt: disabled.settingsValue.storageTrashGcLastCompletedAt });
  await tick();
  assert.deepEqual(recent.trashGcCalls(), { health: 0, collect: 0 });
  recent.manager.dispose();
});

test('健康检查临时失败后仅在24小时重试间隔到期再检查', async () => {
  const originalNow = Date.now;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  try {
    const f = fixture({ trashGcSupport: '500' });
    await tick();
    assert.deepEqual(f.trashGcCalls(), { health: 1, collect: 0 });
    now += 24 * 60 * 60 * 1000 - 1;
    f.setStableCount(11);
    await tick();
    assert.deepEqual(f.trashGcCalls(), { health: 1, collect: 0 });
    now += 2;
    f.setStableCount(12);
    await tick();
    assert.deepEqual(f.trashGcCalls(), { health: 2, collect: 0 });
    f.manager.dispose();
  } finally { Date.now = originalNow; }
});

test('存储忙碌时到期维护让出，既有activity恢复后继续', async () => {
  const f = fixture({ trashGcSupport: true, trashGcPages: [
    { scanned: 32, deleted: 1, failed: 0, complete: false, nextCursor: { trashId: 'after-32' } },
    { scanned: 8, deleted: 2, failed: 0, complete: true, nextCursor: null },
  ] });
  f.setTrashGcOnCall(call => {
    if (call === 1) { f.setBusy(true); f.setPluginEnabled(false); }
  });
  await tick();
  assert.deepEqual(f.trashGcCalls(), { health: 1, collect: 1 });
  assert.equal(f.manager.getState().trashGc.status, 'pending');
  f.setPluginEnabled(true);
  f.setBusy(false);
  for (let attempt = 0; attempt < 30 && f.manager.getState().trashGc.status !== 'completed'; attempt += 1) await tick();
  assert.equal(f.manager.getState().trashGc.status, 'completed');
  assert.deepEqual(f.trashGcCalls(), { health: 1, collect: 2 });
  assert.equal(f.manager.getState().trashGc.scanned, 40);
  assert.equal(f.manager.getState().trashGc.deleted, 3);
  f.manager.dispose();
});

function createNativeProgressFixture(value = null) {
  const writes = [], reads = [], locks = [];
  let lockTail = Promise.resolve(), beforeSave = null;
  const globalRef = {
    __TAURITAVERN__: { api: { extension: { store: {
      async tryGetJson(options) {
        reads.push(options);
        return value ? { found: true, value: structuredClone(value) } : { found: false };
      },
      async setJson(options) {
        await beforeSave?.(options.value);
        value = structuredClone(options.value);
        writes.push(structuredClone(options));
      },
    } } } },
    navigator: { locks: { request(name, task) {
      locks.push(name);
      const pending = lockTail.then(task);
      lockTail = pending.catch(() => {});
      return pending;
    } } },
  };
  return { adapter: () => createTauriTrashGcProgressStore({ globalRef }), writes, reads, locks,
    readValue: () => structuredClone(value), setBeforeSave(task) { beforeSave = task; } };
}

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

const TT_TRASH_AFTER_FIRST = { table: 'table-a', key: 'key-032' };
const TT_TRASH_FIRST = { scanned: 32, deleted: 1, failed: 0, complete: false, nextCursor: TT_TRASH_AFTER_FIRST };
const TT_TRASH_LAST = { scanned: 8, deleted: 2, failed: 0, complete: true, nextCursor: null };

test('TT 首页统计可在后台回收站任务期间执行且不覆盖其状态', async () => {
  const tt = createNativeProgressFixture(), page = gate();
  const f = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_LAST], trashGcProgressStore: tt.adapter(),
    foregroundBusy: true, maintenance: async (action, { check }) => { check(); return action; } });
  f.hostAdapter.snapshot = () => ({ chatId: '', context: {} });
  f.setTrashGcOnCall(() => page.promise);
  try {
    await tick();
    f.setForegroundBusy(false);
    await waitForState(() => f.trashGcCalls().collect === 1);
    const state = f.manager.getActivityState();
    assert.equal(state.phase, 'trashGc');
    assert.equal(await f.manager.maintenance('scan', { summaryOnly: true }), 'scan');
    assert.deepEqual(f.manager.getActivityState(), state);
    await assert.rejects(f.manager.maintenance('compact'), { code: 'QQJ_STORAGE_BUSY' });
  } finally {
    page.release();
    await tick();
    f.manager.dispose();
  }
});

test('TT 前台占用初次及页间让行，已确认页存档，回收站活动不阻塞 Studio', async () => {
  const tt = createNativeProgressFixture(), page = gate(), save = gate();
  const f = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_FIRST, TT_TRASH_LAST],
    trashGcProgressStore: tt.adapter(), foregroundBusy: true });
  tt.setBeforeSave(progress => progress.progress ? save.promise : undefined);
  f.setTrashGcOnCall(call => call === 1 ? page.promise : undefined);
  try {
    await tick();
    assert.deepEqual(f.trashGcCalls(), { health: 0, collect: 0 });
    assert.equal(f.manager.getState().trashGc.status, 'pending');
    assert.equal(f.manager.getActivityState().busy, false);

    f.setForegroundBusy(false);
    await tick();
    assert.deepEqual(f.manager.getActivityState(), { busy: true, phase: 'trashGc', scanned: 0, deleted: 0 });
    assert.equal(f.manager.hasStudioBlockingActivity(), false);
    assert.equal(f.trashGcRequests[0].cursor, null);
    assert.match(f.trashGcRequests[0].scanId, /^[\da-f-]{36}$/i);

    f.setForegroundBusy(true);
    page.release();
    await tick();
    assert.equal(tt.writes.length, 0);
    assert.equal(f.trashGcCalls().collect, 1);
    assert.equal(f.manager.getActivityState().busy, true);
    save.release();
    await tick();
    const stored = tt.readValue();
    assert.deepEqual(stored.progress.cursor, TT_TRASH_AFTER_FIRST);
    assert.equal(stored.progress.scanned, 32);
    assert.equal(f.manager.getState().trashGc.status, 'pending');
    assert.deepEqual(f.manager.getActivityState(), { busy: false, phase: null });

    f.setForegroundBusy(false);
    await tick();
    assert.deepEqual(f.trashGcRequests[1], { limit: 32, cursor: TT_TRASH_AFTER_FIRST, scanId: stored.progress.scanId });
    assert.equal(f.manager.getState().trashGc.status, 'completed');
    assert.equal(f.manager.getState().trashGc.scanned, 40);
    assert.equal(f.manager.getState().trashGc.deleted, 3);
    assert.equal(tt.readValue().progress, null);
    assert.equal(tt.writes.length, 2);
  } finally { page.release(); save.release(); f.manager.dispose(); }
});

test('TT Studio 重写占用初次及页间让行，重写结束自动续扫，手动清理仍可越过并续扫', async () => {
  const tt = createNativeProgressFixture(), page1 = gate(), page2 = gate(), save1 = gate(), save2 = gate();
  const secondCursor = { table: 'table-a', key: 'key-064' };
  const secondPage = { scanned: 32, deleted: 0, failed: 0, complete: false, nextCursor: secondCursor };
  const f = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_FIRST, secondPage, TT_TRASH_LAST],
    trashGcProgressStore: tt.adapter(), studioRewriteBusy: true });
  tt.setBeforeSave(progress => progress.progress?.scanned === 32 ? save1.promise
    : progress.progress?.scanned === 64 ? save2.promise : undefined);
  f.setTrashGcOnCall(call => call === 1 ? page1.promise : call === 2 ? page2.promise : undefined);
  try {
    await tick();
    assert.deepEqual(f.trashGcCalls(), { health: 0, collect: 0 });
    assert.equal(f.manager.getState().trashGc.status, 'pending');
    assert.equal(f.manager.getActivityState().busy, false);

    f.setStudioRewriteBusy(false);
    await tick();
    assert.deepEqual(f.manager.getActivityState(), { busy: true, phase: 'trashGc', scanned: 0, deleted: 0 });
    assert.equal(f.manager.hasStudioBlockingActivity(), false);
    assert.equal(f.trashGcRequests[0].cursor, null);

    f.setStudioRewriteBusy(true);
    page1.release();
    await tick();
    assert.equal(tt.writes.length, 0);
    assert.equal(f.trashGcCalls().collect, 1);
    assert.equal(f.manager.getActivityState().busy, true);
    save1.release();
    await tick();
    const stored1 = tt.readValue();
    assert.deepEqual(stored1.progress.cursor, TT_TRASH_AFTER_FIRST);
    assert.equal(stored1.progress.scanned, 32);
    assert.equal(f.manager.getState().trashGc.status, 'pending');
    assert.deepEqual(f.manager.getActivityState(), { busy: false, phase: null });
    assert.equal(f.trashGcCalls().collect, 1);

    // Automatic resume when Studio rewrite finishes:
    f.setStudioRewriteBusy(false);
    await tick();
    assert.equal(f.trashGcCalls().collect, 2);
    assert.deepEqual(f.trashGcRequests[1], { limit: 32, cursor: TT_TRASH_AFTER_FIRST, scanId: stored1.progress.scanId });

    // Pause again after page 2, then verify manual override while Studio rewrite is still busy:
    f.setStudioRewriteBusy(true);
    page2.release();
    save2.release();
    await tick();
    assert.deepEqual(tt.readValue().progress.cursor, secondCursor);
    assert.equal(f.manager.getState().trashGc.status, 'pending');
    assert.equal(f.trashGcCalls().collect, 2);

    await f.manager.collectExpiredTrash();
    const manual = f.trashGcRequests.at(-1);
    assert.deepEqual(manual.cursor, secondCursor);
    assert.equal(manual.scanId, stored1.progress.scanId);
    assert.equal(f.trashGcCalls().collect, 3);
    assert.equal(tt.readValue().progress, null);

    const callsBefore = f.trashGcCalls().collect;
    f.setStudioRewriteBusy(false);
    await tick();
    assert.equal(f.trashGcCalls().collect, callsBefore);
    assert.equal(f.manager.getState().trashGc.status, 'completed');
    assert.equal(f.manager.getState().trashGc.scanned, 72);
    assert.equal(f.manager.getState().trashGc.deleted, 3);
  } finally { page1.release(); page2.release(); save1.release(); save2.release(); f.manager.dispose(); }

  // Safe fallback when isStudioRewriteBusy throws:
  const base = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_LAST] });
  base.manager.dispose();
  const throwingManager = createStorageManagement({
    client: base.client, store: base.store, session: base.session, hostAdapter: base.hostAdapter,
    settings: { get: () => base.settingsValue, update: patch => Object.assign(base.settingsValue, patch) },
    memoryRuntime: { getState: () => ({ chatId: CHAT, stableCount: 10, memorySnapshotStatus: 'ready', memorySyncStatus: 'idle' }),
      getActivityState: () => ({ chatId: CHAT, stableCount: 10, memorySnapshotStatus: 'ready', memorySyncStatus: 'idle' }), subscribe: () => () => {} },
    isStudioRewriteBusy: () => { throw new Error('studio runtime unavailable'); },
    logger: { warn() {} },
  });
  try {
    await tick();
    assert.equal(throwingManager.getState().trashGc.status, 'pending');
  } finally { throwingManager.dispose(); }
});

test('TT 锁内完成在途页，重建管理器从存档续扫，完成记录阻止下次重复扫描', async () => {
  const tt = createNativeProgressFixture(), page = gate();
  const first = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_FIRST], trashGcProgressStore: tt.adapter() });
  first.setTrashGcOnCall(() => page.promise);
  let second, third;
  try {
    await tick();
    assert.equal(first.trashGcCalls().collect, 1);
    first.manager.dispose();
    second = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_LAST], trashGcProgressStore: tt.adapter() });
    await tick();
    assert.equal(tt.locks.length, 2);
    assert.equal(tt.locks[0], tt.locks[1]);
    assert.equal(second.manager.getActivityState().busy, false);
    assert.equal(second.trashGcCalls().collect, 0);

    page.release();
    await tick();
    assert.equal(first.trashGcCalls().collect, 1);
    assert.equal(first.manager.getState().trashGc.status, 'pending');
    assert.deepEqual(second.trashGcRequests, [{ limit: 32, cursor: TT_TRASH_AFTER_FIRST, scanId: first.trashGcRequests[0].scanId }]);
    assert.equal(second.manager.getState().trashGc.scanned, 40);
    assert.equal(second.manager.getState().trashGc.status, 'completed');
    assert.equal(tt.writes.length, 2);
    assert.equal(tt.writes[0].namespace, 'qqj-trash-gc-maintenance-v1');
    assert.equal(tt.writes[0].key, tt.writes[1].key);
    assert.equal(tt.writes[0].table, tt.writes[1].table);
    assert.ok(Buffer.byteLength(JSON.stringify(tt.writes[0].value)) < 512);
    assert.deepEqual(tt.readValue(), { version: 1, completedAt: Date.parse(second.settingsValue.storageTrashGcLastCompletedAt), progress: null });

    third = fixture({ trashGcSupport: true, trashGcProgressStore: tt.adapter() });
    await tick();
    third.setStableCount(11);
    await tick();
    assert.deepEqual(third.trashGcCalls(), { health: 0, collect: 0 });
    assert.equal(tt.writes.length, 2);
    assert.equal(tt.reads.length, 3);
  } finally { page.release(); first.manager.dispose(); second?.manager.dispose(); third?.manager.dispose(); }
});

test('TT 更新旧设置完成时间并移除过期断点，非法 TT 游标从头开始', async t => {
  const before = Date.now() - 1000, prior = '0a30a621-e28c-47a1-8b43-69a4086286b7';
  const progress = { startedAt: before - 1, scanId: prior, cursor: TT_TRASH_AFTER_FIRST, scanned: 32, deleted: 1, failed: 0 };
  await t.test('旧设置较新，跳过本次并原子清除落后的断点', async () => {
    const tt = createNativeProgressFixture({ version: 1, completedAt: 0, progress });
    const f = fixture({ trashGcSupport: true, trashGcProgressStore: tt.adapter(), trashGcCompletedAt: new Date(before).toISOString() });
    try {
      await tick();
      assert.deepEqual(f.trashGcCalls(), { health: 0, collect: 0 });
      assert.deepEqual(tt.readValue(), { version: 1, completedAt: before, progress: null });
      assert.equal(tt.writes.length, 1);
      f.setStableCount(11);
      await tick();
      assert.equal(tt.writes.length, 1);
      assert.equal(tt.reads.length, 1);
    } finally { f.manager.dispose(); }
  });
  await t.test('完成时间与断点相同仍以成功完成为准', async () => {
    const tt = createNativeProgressFixture({ version: 1, completedAt: progress.startedAt, progress });
    const f = fixture({ trashGcSupport: true, trashGcProgressStore: tt.adapter() });
    try {
      await tick();
      assert.deepEqual(f.trashGcCalls(), { health: 0, collect: 0 });
      assert.equal(tt.readValue().progress, null);
    } finally { f.manager.dispose(); }
  });
  await t.test('路径片段损坏时用新扫描而非反复请求无效页', async () => {
    const tt = createNativeProgressFixture({ version: 1, completedAt: 0,
      progress: { ...progress, cursor: { table: 'table-a', key: '..' } } });
    const f = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_LAST], trashGcProgressStore: tt.adapter() });
    try {
      await tick();
      assert.equal(f.trashGcRequests[0].cursor, null);
      assert.notEqual(f.trashGcRequests[0].scanId, prior);
      assert.equal(f.manager.getState().trashGc.scanned, 8);
      assert.equal(tt.readValue().progress, null);
    } finally { f.manager.dispose(); }
  });
});

test('TT 回收站页存档失败时仅保留最后存档游标，手动重试从该页续扫', async () => {
  const tt = createNativeProgressFixture(), error = new Error('store unavailable');
  const secondPage = { ...TT_TRASH_FIRST, nextCursor: { table: 'table-a', key: 'key-064' } };
  const f = fixture({ trashGcSupport: true, trashGcPages: [TT_TRASH_FIRST, secondPage, secondPage, TT_TRASH_LAST],
    trashGcProgressStore: tt.adapter() });
  tt.setBeforeSave(value => { if (value.progress?.scanned === 64) throw error; });
  try {
    await tick();
    assert.equal(f.manager.getState().trashGc.status, 'error');
    assert.equal(f.manager.getState().trashGc.error, error);
    assert.equal(f.manager.getActivityState().busy, false);
    assert.deepEqual(tt.readValue().progress.cursor, TT_TRASH_AFTER_FIRST);
    assert.equal(tt.writes.length, 1);

    tt.setBeforeSave(null);
    const result = await f.manager.collectExpiredTrash();
    assert.equal(result.status, 'completed');
    assert.equal(result.scanned, 72);
    assert.deepEqual(f.trashGcRequests[1], f.trashGcRequests[2]);
    assert.equal(tt.writes.length, 3);
    assert.equal(tt.readValue().progress, null);
  } finally { f.manager.dispose(); }
});

function waitForOperationSettled(manager, timeoutMs = 5000) {
  return new Promise(resolve => {
    let sawOperation = false, idleNotifications = 0, timer = null;
    const finish = settled => {
      clearTimeout(timer);
      unsubscribe();
      if (settled) { setImmediate(() => resolve(true)); return; }
      resolve(false);
    };
    const unsubscribe = manager.subscribe(state => {
      if (['scanning', 'cleaning'].includes(state.status)) {
        sawOperation = true;
        idleNotifications = 0;
      } else if (sawOperation && ++idleNotifications >= 2) finish(true);
    });
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

test('统计只把通过生产完整 schema 校验且不可达的九类 foundation 记录列为旧版本', async () => {
  const oldTypes = ['run', 'checkpoint', 'currentState', 'index', 'floor', 'floorMemory', 'entity', 'baseline', 'stateDelta'];
  const oldRecords = oldTypes.map((type, index) => validEnvelope(type, oldId(index), 40 + index));
  const wrongChat = validEnvelope('run', oldId(20), 60); wrongChat.data.chatId = '223e4567-e89b-42d3-a456-426614174099';
  const malformed = validEnvelope('run', oldId(21), 61); delete malformed.data.phase;
  const records = [...recordsWithOld(0), ...oldRecords, wrongChat, malformed];
  const classified = await classifyStorageRecords(records, reachable(), CHAT);
  assert.equal(classified.stats.total.count, 27);
  assert.equal(classified.stats.active.count, 10);
  assert.equal(classified.stats.cleanup.count, 9);
  assert.equal(classified.stats.retained.count, 8);
  assert.equal(classified.candidates.length, 9);
  assert.deepEqual(new Set(classified.candidates.map(item => item.recordId)), new Set(oldRecords.map(item => item.recordId)));
});

test('复用的旧floorOrder key由新checkpoint/root闭包保护，旧checkpoint索引仍可清理', async () => {
  const oldIndex = validEnvelope('index', INDEX);
  const oldCheckpointKey = `v3-checkpoint-${HEAD}`;
  const newCheckpointId = 'e23e4567-e89b-42d3-a456-426614174000';
  const reused = structuredClone(oldIndex);
  const orphan = structuredClone(oldIndex);
  orphan.recordId = `v3-index-floorOrder-0-f23e4567-e89b-42d3-a456-999999999999`;
  orphan.data.id = 'f23e4567-e89b-42d3-a456-999999999999';
  const next = reachable();
  next.root = { ...next.root, headCheckpointId: newCheckpointId,
    indexManifest: { ...next.root.indexManifest, floor: [reused.recordId] } };
  next.checkpoint = { ...next.checkpoint, id: newCheckpointId,
    producedRefs: { ...next.checkpoint.producedRefs, indexes: [reused.recordId] } };
  const classified = await classifyStorageRecords([
    { recordId: 'v3-root', revision: 1, data: next.root },
    { recordId: oldCheckpointKey, revision: 1, data: validData('checkpoint', HEAD) },
    { recordId: `v3-checkpoint-${newCheckpointId}`, revision: 1, data: { ...validData('checkpoint', HEAD), id: newCheckpointId } },
    reused, orphan,
  ], next, CHAT);
  assert.equal(classified.candidates.some(item => item.recordId === reused.recordId), false,
    'new checkpoint producedRefs and root manifest keep the reused immutable index active');
  assert.ok(classified.candidates.some(item => item.recordId === orphan.recordId),
    'an old index key outside the current graph remains a cleanup candidate');
});

test('存储管理真实扫描与清理保护复用key并删除合法孤立floorOrder', async () => {
  const nextCheckpointId = 'e23e4567-e89b-42d3-a456-426614174000';
  const currentIndexKey = validEnvelope('index', INDEX).recordId;
  const [orphanIndex] = await buildFoundationIndexes({
    chatId: CHAT, narrativeGeneration: GENERATION, checkpointId: oldId(99),
    floors: [{ id: FLOOR, hostLocator: { messageIndex: 1, swipeId: null, selectedSwipeIndex: null } }],
    candidates: [{ hostLocator: { messageIndex: 1, swipeId: null, selectedSwipeIndex: null } }], now: NOW,
  });
  const orphan = { recordId: `v3-index-${orphanIndex.kind}-${orphanIndex.shard}-${orphanIndex.id}`, revision: 41, data: orphanIndex };
  const next = reachable();
  next.root = { ...next.root, headCheckpointId: nextCheckpointId, indexManifest: { ...next.root.indexManifest, floor: [currentIndexKey] } };
  next.checkpoint = { ...next.checkpoint, id: nextCheckpointId,
    producedRefs: { ...next.checkpoint.producedRefs, indexes: [currentIndexKey] } };
  const nextCheckpoint = validEnvelope('checkpoint', nextCheckpointId);
  const f = fixture({ extraRecords: [orphan, nextCheckpoint], reachableOverride: next, rootHeadCheckpointId: nextCheckpointId });
  const preview = await f.manager.scan();
  assert.equal(preview.status, 'ready');
  assert.equal(preview.candidates.some(item => item.recordId === currentIndexKey), false);
  assert.ok(preview.candidates.some(item => item.recordId === orphan.recordId));
  const result = await f.manager.cleanup();
  assert.equal(result.status, 'completed');
  assert.ok(f.removes.some(([recordId]) => recordId === orphan.recordId), 'cleanup deletes the orphan index through removePermanent');
  assert.equal(f.removes.some(([recordId]) => recordId === currentIndexKey), false, 'cleanup preserves the reused index key');
});

test('存储管理扫描向量续建见证并保留精确有效的未发布shard', async () => {
  const shardId = `qqj-vector-shard-${'a'.repeat(40)}`;
  const shard = { recordId: shardId, revision: 1, data: { schemaVersion: 1, recordType: 'vectorCache', chatId: CHAT,
    narrativeGeneration: GENERATION, modelKey: HASH, rows: [{ witness: { floorId: FLOOR, assistantSeq: 1, floorMemoryId: MEMORY,
      memoryFloorId: FLOOR, memoryAssistantSeq: 1, fingerprint: HASH, offset: 0, length: 10, textFingerprint: HASH }, vector: 'AAAAAA==' }] } };
  let calls = 0, suppliedRecords = 0;
  const f = fixture({ vectorRuntime: { async getResumableShardIds(_reachable, records) {
    calls += 1; suppliedRecords = records.length;
    assert.ok(records.some(value => value.recordId === shardId));
    return [shardId];
  } } });
  f.records().push(shard);
  const snapshot = await f.manager.scan();
  assert.equal(calls, 1);
  assert.equal(suppliedRecords, f.records().length);
  assert.equal(snapshot.stats.active.count, 11);
  assert.equal(snapshot.stats.cleanup.count, 3);
  assert.equal(snapshot.candidates.some(item => item.recordId === shardId), false);
});

test('大清单分类分批让出事件循环且分类结果与小清单规则一致', async () => {
  const old = validEnvelope('run', oldId(0), 40);
  const records = Array.from({ length: 120 }, (_, index) => ({
    ...structuredClone(old), recordId: `v3-run-${oldId(index)}`, revision: 40 + index,
    data: { ...structuredClone(old.data), id: oldId(index) },
  }));
  let yielded = false;
  const turn = new Promise(resolve => setTimeout(() => { yielded = true; resolve(); }, 0));
  const classified = await classifyStorageRecords(records, reachable(), CHAT);
  await turn;
  assert.equal(yielded, true);
  assert.equal(classified.stats.total.count, 120);
  assert.equal(classified.stats.cleanup.count, 120);
  assert.equal(classified.stats.retained.count, 0);
  assert.deepEqual(classified.candidates.map(item => item.recordId), records.map(item => item.recordId));
});

test('3901条生产存储扫描使用逐条流并保持候选原始顺序', async () => {
  const f = fixture({ oldCount: 3885, streamRecords: true });
  assert.equal(f.records().length, 3901);
  const snapshot = await f.manager.scan();
  assert.equal(snapshot.status, 'ready');
  assert.equal(f.counts().streamedRecords, 3901);
  assert.equal(f.counts().listCalls, 0, '流式客户端不创建全量list副本');
  assert.equal(snapshot.stats.total.count, 3901);
  assert.equal(snapshot.stats.cleanup.count, 3885);
  assert.equal(snapshot.candidates.length, 3885);
  assert.equal(snapshot.candidates[0].recordId, `v3-run-${oldId(0)}`);
  assert.equal(snapshot.candidates.at(-1).recordId, `v3-run-${oldId(3884)}`);
  f.manager.dispose();
});

test('固定store扫描不读后来UI的store，结果归原目标且释放视图', async () => {
  const f = fixture();
  const read = f.store.readReachable;
  let leases = 0, releases = 0;
  f.store.forIdentity = captured => {
    assert.equal(captured.chatId, CHAT); leases++;
    return { readReachable: async options => {
      f.session.identity = () => ({ chatId: 'other-chat', hostChatId: 'other-host' });
      f.hostAdapter.snapshot = () => ({ chatId: 'other-host', context: { chatMetadata: { qianqianjie: { chatId: 'other-chat' } } } });
      return read(options);
    }, release: () => { releases++; } };
  };
  f.store.readReachable = async () => { assert.fail('不得读取当前UI动态store'); };
  const snapshot = await f.manager.scan();
  assert.equal(snapshot.identity.chatId, CHAT); assert.equal(snapshot.candidates.length, 3);
  assert.equal(leases, 1); assert.equal(releases, 1);
  assert.equal(f.manager.getState().chatId, 'other-chat'); assert.equal(f.manager.getState().stats, null);
  f.manager.dispose();
});

test('固定候选与root验证完成原目标清理，不因当前UI provider变化否决成功', async () => {
  let f;
  f = fixture({ removeHook: async () => {
    f.session.identity = () => ({ chatId: 'other-chat', hostChatId: 'other-host' });
    f.hostAdapter.snapshot = () => ({ chatId: 'other-host', context: { chatMetadata: { qianqianjie: { chatId: 'other-chat' } } } });
  } });
  const read = f.store.readReachable, root = f.store.readRoot;
  let releases = 0;
  f.store.forIdentity = captured => { assert.equal(captured.chatId, CHAT); return { readReachable: read, readRoot: root, release: () => { releases++; } }; };
  const remove = f.client.removePermanent, get = f.client.get;
  f.client.removePermanent = (collection, ...args) => { assert.equal(collection, `chat-${CHAT}`); return remove(collection, ...args); };
  f.client.get = (collection, ...args) => { assert.equal(collection, `chat-${CHAT}`); return get(collection, ...args); };
  const result = await f.manager.cleanup();
  assert.equal(result.status, 'completed'); assert.equal(result.deletedCount, 3);
  assert.ok(releases >= 2); assert.deepEqual(f.sessionCalls, ['suspend', 'resume']);
  assert.equal(f.manager.getState().chatId, 'other-chat'); assert.equal(f.manager.getState().lastResult, null);
  f.manager.dispose();
});

test('root 在扫描后变化时零删除，busy 时同样拒绝且不访问 remove', async () => {
  const changed = fixture({ rootChanged: true });
  await assert.rejects(changed.manager.cleanup(), error => error.code === 'QQJ_STORAGE_ROOT_CHANGED');
  assert.deepEqual(changed.removes, []);
  assert.deepEqual(changed.sessionCalls, ['suspend', 'resume', 'prepare'], 'root 变化异常路径也必须释放清理保护');
  const busy = fixture({ busy: true });
  await assert.rejects(busy.manager.cleanup(), error => error.code === 'QQJ_STORAGE_BUSY');
  assert.deepEqual(busy.removes, []);
  assert.deepEqual(busy.sessionCalls, [], '已有任务运行时不得通过 suspend 取消任务');
  const mismatched = fixture({ rootChatId: 'other-chat' });
  await assert.rejects(mismatched.manager.cleanup(), error => error.code === 'QQJ_STORAGE_ROOT_IDENTITY_MISMATCH');
  assert.deepEqual(mismatched.removes, []);
});

test('仅复用完整暖地基且root一致；仍list，冷图或root变化回退full', async () => {
  const warm = fixture({ warmCache: true });
  const snapshot = await warm.manager.scan();
  assert.equal(snapshot.status, 'ready');
  assert.deepEqual(warm.counts(), { listCalls: 1, rootReads: 1, fullReads: 0, streamedRecords: 0 });

  const cold = fixture();
  await cold.manager.scan();
  assert.deepEqual(cold.counts(), { listCalls: 1, rootReads: 0, fullReads: 1, streamedRecords: 0 });

  const stale = fixture({ warmCache: true, cacheRootChanged: true });
  await stale.manager.scan();
  assert.deepEqual(stale.counts(), { listCalls: 1, rootReads: 1, fullReads: 1, streamedRecords: 0 });
});

test('root 二次核验后到删除结束之间 session 保持暂停，新 foundation 写入无法取得身份', async () => {
  let f, writerStore, writerBlocked = false, writerCommitted = false;
  f = fixture({ oldCount: 1, removeHook: async () => {
    try { await writerStore.putRecord(validData('run', oldId(50))); }
    catch (error) { writerBlocked = error.code === 'CHAT_SESSION_SUSPENDED'; }
  } });
  writerStore = createFoundationStore({
    client: {
      async get() { throw new Error('writer should not read'); },
      async put() { writerCommitted = true; throw new Error('writer crossed maintenance gate'); },
    },
    contextProvider: () => f.session.identity(),
  });
  const result = await f.manager.cleanup();
  assert.equal(result.status, 'completed');
  assert.equal(writerBlocked, true);
  assert.equal(writerCommitted, false);
  assert.equal(f.removes.length, 1);
  assert.deepEqual(f.sessionCalls, ['suspend', 'resume', 'prepare']);
  assert.equal(f.session.getState().status, 'ready');
});

test('逐条使用 list revision；404 收敛，409 首错停止继续领项并报告部分失败', async () => {
  let first = true;
  const converged = fixture({ oldCount: 2, removeHook: async (recordId, _revision, items) => {
    if (first) { first = false; const index = items.findIndex(item => item.recordId === recordId); items.splice(index, 1); }
  } });
  const ok = await converged.manager.cleanup();
  assert.equal(ok.status, 'completed'); assert.equal(ok.deletedCount, 1); assert.equal(ok.convergedCount, 1); assert.equal(ok.remainingCount, 0);
  assert.deepEqual(converged.removes.map(([, revision]) => revision), [20, 21]);

  let failed = false;
  const conflict = fixture({ oldCount: 8, removeHook: async recordId => {
    if (!failed && recordId === `v3-run-${oldId(0)}`) { failed = true; throw Object.assign(new Error('conflict'), { status: 409 }); }
  } });
  const partial = await conflict.manager.cleanup();
  assert.equal(partial.status, 'partial'); assert.equal(partial.error.status, 409);
  assert.ok(conflict.removes.length <= 4, '首错后不再分配第5条，等待最多4条在途结束');
  assert.equal(conflict.manager.getState().stats.cleanup.count, partial.remainingCount, '失败后重新扫描并显示真实剩余量');

  const network = fixture({ oldCount: 8, removeHook: async recordId => {
    if (recordId === `v3-run-${oldId(0)}`) throw new TypeError('network unavailable');
  } });
  const networkPartial = await network.manager.cleanup();
  assert.equal(networkPartial.status, 'partial');
  assert.equal(networkPartial.error.message, 'network unavailable');
  assert.ok(network.removes.length <= 4, '网络首错后不再领取新记录');
});

test('旧后端对永久路径全量 404 时零删除并明确要求更新白鳥', async () => {
  const legacy = fixture({ oldCount: 3, removeHook: async () => { throw Object.assign(new Error('missing route'), { status: 404 }); } });
  const result = await legacy.manager.cleanup();
  assert.equal(result.status, 'partial');
  assert.equal(result.deletedCount, 0);
  assert.equal(result.convergedCount, 0);
  assert.equal(result.remainingCount, 3);
  assert.equal(result.error.code, 'QQJ_STORAGE_PERMANENT_DELETE_UNAVAILABLE');
  assert.match(result.error.message, /未确认永久删除.*刷新统计/u);
  assert.equal(legacy.removes.length, 3);
  assert.deepEqual(legacy.ordinaryRemoves, []);
});

test('真实memory启动0→513不覆盖已确认基线，也不额外整档扫描', async () => {
  const chat = [];
  for (let seq = 1; seq <= 513; seq += 1) chat.push(
    { is_user: false, is_system: false, mes: `记录第${seq}楼。` },
    { is_user: true, is_system: false, mes: `继续第${seq}楼。` });
  const candidates = await scanAssistantCandidates(chat, { chatId: CHAT });
  const source = { ...reachable(), baseline: null, run: null, entities: [], floorMemories: [], stateDeltas: [], currentStates: [], indexes: [],
    floors: candidates.map((candidate, index) => ({ ...validData('floor', oldId(index + 1)), assistantSeq: index + 1,
      hostLocator: candidate.hostLocator, content: { ...validData('floor', FLOOR).content,
        rawFingerprint: candidate.rawFingerprint, canonicalFingerprint: candidate.canonicalFingerprint,
        canonicalContent: candidate.canonicalContent, sanitizerFingerprint: candidate.sanitizerFingerprint } })) };
  const context = { chatId: HOST, chatMetadata: { qianqianjie: { chatId: CHAT } }, chat };
  const foundationState = { status: 'ready', foundationStatus: 'ready', chatId: CHAT, inspectedStableCount: 513 };
  const foundation = { getState: () => foundationState, getReachable: () => source, bind() {},
    async start() { return foundationState; }, async inspect() { return foundationState; },
    async refreshStatus() { return foundationState; }, async confirmLatest() { return foundationState; }, async setEnabled() { return foundationState; } };
  const runtime = createV3MemoryRuntime({ foundationRuntime: foundation,
    store: { async readReachable() { return source; }, async readRecord() { return { status: 'missing' }; },
      async putRecord() { throw new Error('unexpected memory write'); }, async commitRoot() { throw new Error('unexpected root write'); },
      recordKey: (_type, id) => id, invalidate() {} },
    hostAdapter: { snapshot: () => ({ chatId: HOST, context, chat }) },
    generateAnalysisTask: async () => { throw new Error('unexpected analysis'); },
    generateUtilityTask: async () => { throw new Error('unexpected extraction'); },
    isEnabled: () => true, automationSettings: () => ({ enabled: false, batchSize: 1 }), persistAnchors: null, failureStorage: null,
    logger: { warn() {} },
  });
  assert.deepEqual([runtime.getActivityState().memorySnapshotStatus, runtime.getActivityState().memorySyncStatus, runtime.getActivityState().stableCount], ['unavailable', 'idle', 0]);
  const settingsValue = { storageAutoCleanupEnabled: true, storageAutoCleanupProgress: { [CHAT]: 513 } }, writes = [];
  const settings = { get: () => settingsValue, update(patch) { writes.push(structuredClone(patch)); Object.assign(settingsValue, structuredClone(patch)); } };
  const f = fixture({ stableCount: 513, settingsStore: settings, memoryRuntimeOverride: { ...runtime,
    getState() { throw new Error('automatic checks must use lightweight activity state'); } } });
  try {
    await tick();
    const baselineBeforeLoad = settingsValue.storageAutoCleanupProgress[CHAT];
    await runtime.start();
    for (let index = 0; index < 200 && runtime.getActivityState().memorySyncStatus === 'syncing'; index += 1) await tick();
    await tick();
    assert.deepEqual([runtime.getActivityState().memorySnapshotStatus, runtime.getActivityState().memorySyncStatus, runtime.getActivityState().stableCount], ['ready', 'idle', 513]);
    assert.equal(baselineBeforeLoad, 513, '未读记忆的临时0不能覆盖已确认基线');
    assert.equal(settingsValue.storageAutoCleanupProgress[CHAT], 513);
    assert.deepEqual(writes, [], '0→513期间不重写基线');
    assert.deepEqual(f.counts(), { listCalls: 0, rootReads: 0, fullReads: 0, streamedRecords: 0 });
  } finally { f.manager.dispose(); }
});

test('自动清理只按已同步楼数记基线；正常十楼、确认减楼及待核健康链保持', async () => {
  const f = fixture({ stableCount: 513, autoEnabled: true, oldCount: 0 });
  f.settingsValue.storageAutoCleanupProgress[CHAT] = 513;
  try {
    await tick();
    assert.equal(f.counts().listCalls, 0, '513→513不扫描');
    for (const state of [
      { stableCount: 0, memorySnapshotStatus: 'unavailable', memorySyncStatus: 'idle' },
      { stableCount: 0, memorySnapshotStatus: 'syncing', memorySyncStatus: 'syncing' },
      { stableCount: 0, memorySnapshotStatus: 'ready', memorySyncStatus: 'syncing' },
      { stableCount: 523, memorySnapshotStatus: 'ready', memorySyncStatus: 'syncing' },
    ]) {
      f.setMemoryActivity(state); await tick();
      assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 513);
      assert.equal(f.counts().listCalls, 0);
    }
    f.setMemoryActivity({ stableCount: 513, memorySnapshotStatus: 'ready', memorySyncStatus: 'idle' }); await tick();
    assert.equal(f.counts().listCalls, 0);
    // A readable review state or a single-floor analysis failure does not invalidate the loaded floor count.
    f.setMemoryActivity({ stableCount: 523, status: 'needsReview', memorySyncStatus: 'needsReview', lastCseError: { floorId: FLOOR, code: 'SINGLE_FLOOR_FAILED' } });
    await waitForState(() => f.settingsValue.storageAutoCleanupProgress[CHAT] === 523);
    assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 523);
    assert.equal(f.counts().listCalls, 1, '513→523仅扫描一次');
    f.setMemoryActivity({ stableCount: 523 }); await tick();
    assert.equal(f.counts().listCalls, 1, '同节点通知不重复扫描');
    f.setMemoryActivity({ stableCount: 503, memorySyncStatus: 'idle' }); await tick();
    assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 503, '同步确认后的真实减楼仍重置基线');
    assert.equal(f.counts().listCalls, 1);
  } finally { f.manager.dispose(); }
});

test('记忆未读时手动存储统计仍运行，不将临时楼数写为自动基线', async () => {
  const f = fixture({ stableCount: 513, autoEnabled: true });
  f.settingsValue.storageAutoCleanupProgress[CHAT] = 513;
  f.setMemoryActivity({ stableCount: 0, memorySnapshotStatus: 'unavailable', memorySyncStatus: 'idle' });
  try {
    await f.manager.scan();
    assert.equal(f.manager.getState().status, 'ready');
    assert.equal(f.counts().listCalls, 1);
    assert.equal(f.counts().fullReads, 1);
    assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 513);
  } finally { f.manager.dispose(); }
});

test('已显式关闭的自动清理可开启，每新增10个稳定楼检查，忙碌顺延且达到100条才删', async () => {
  const f = fixture({ oldCount: STORAGE_AUTO_RECORD_THRESHOLD });
  assert.equal(f.manager.getState().autoEnabled, false);
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 10, '开启时以当前稳定楼为起点，不清已有数据');
  f.setBusy(true); f.setStableCount(20); await tick();
  assert.equal(f.removes.length, 0); assert.equal(f.manager.getState().autoPending, true);
  f.setBusy(false);
  for (let index = 0; index < 200 && f.manager.getState().stats?.cleanup?.count !== 0; index += 1) await tick();
  assert.equal(f.removes.length, STORAGE_AUTO_RECORD_THRESHOLD);
  assert.equal(f.manager.getState().stats.cleanup.count, 0);
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('真实设置默认开启后无需手动开关，首见只记基线，新增十楼按原阈值清理；显式关闭不清', async t => {
  for (const [label, extensionSettings] of [
    ['新建', {}], ['旧缺字段', { qianqianjie: {} }], ['已关闭', { qianqianjie: { storageAutoCleanupEnabled: false } }],
  ]) await t.test(label, async () => {
    const enabled = extensionSettings.qianqianjie?.storageAutoCleanupEnabled !== false;
    const settings = createSettingsStore({ extensionSettings, save() {} });
    const f = fixture({ oldCount: STORAGE_AUTO_RECORD_THRESHOLD, stableCount: 50, settingsStore: settings });
    try {
      await tick();
      assert.equal(f.manager.getState().autoEnabled, enabled);
      assert.equal(f.removes.length, 0, '首见不会立即删除');
      assert.equal(f.counts().fullReads, 0, '首见不会扫描旧版本');
      assert.equal(settings.get().storageAutoCleanupProgress[CHAT], enabled ? 50 : undefined);
      f.setStableCount(59); await tick();
      assert.equal(f.removes.length, 0);
      const settled = enabled ? waitForOperationSettled(f.manager) : null;
      f.setStableCount(60);
      if (enabled) assert.equal(await settled, true, '等待真实清理及进度保存结束');
      else await tick();
      assert.equal(f.removes.length, enabled ? STORAGE_AUTO_RECORD_THRESHOLD : 0);
      assert.equal(settings.get().storageAutoCleanupProgress[CHAT], enabled ? 60 : undefined);
      const oldRecords = new Set(Array.from({ length: STORAGE_AUTO_RECORD_THRESHOLD }, (_, index) => `v3-run-${oldId(index)}`));
      assert.ok(f.removes.every(([recordId]) => oldRecords.has(recordId)), '仅删除无引用旧版本');
      if (!enabled) assert.equal(f.counts().fullReads, 0);
    } finally { f.manager.dispose(); }
  });
});

test('手动扫描结果只在同稳定楼节点经root复核后供自动决策复用', async () => {
  const f = fixture({ oldCount: 1 });
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  f.setBusy(true); f.setStableCount(20); await tick();
  await f.manager.scan();
  const afterManualScan = f.counts().fullReads;
  f.setBusy(false);
  for (let index = 0; index < 80 && f.settingsValue.storageAutoCleanupProgress[CHAT] !== 20; index += 1) await tick();
  assert.equal(f.counts().fullReads, afterManualScan, '自动阈值决策复用手动扫描图，不再完整读取');
  assert.equal(f.counts().rootReads, 1, '复用前重新核对root身份');
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('手动清理后的复扫结果供同节点自动检查复用', async () => {
  const f = fixture({ oldCount: 1, stableCount: 20, autoEnabled: true });
  await f.manager.cleanup();
  const afterManualCleanup = f.counts().fullReads;
  for (let index = 0; index < 80 && f.settingsValue.storageAutoCleanupProgress[CHAT] !== 20; index += 1) await tick();
  assert.equal(f.counts().fullReads, afterManualCleanup, '清理后的统计供自动阈值决策复用');
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('自动扫描实际失败后同节点不连番重试，下一十楼节点重试且busy恢复立即扫描', async () => {
  const f = fixture();
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  f.setBusy(true); f.setStableCount(20); await tick();
  f.failNextScan(new TypeError('network unavailable'));
  const failedCheck = waitForOperationSettled(f.manager);
  f.setBusy(false);
  assert.equal(await failedCheck, true, '自动扫描失败及其退避登记应完整收尾');
  assert.equal(f.counts().fullReads, 2, 'busy解除后立即开始一次自动扫描');
  const sameNodeCheck = waitForOperationSettled(f.manager);
  f.setStableCount(20); await tick();
  assert.equal(await sameNodeCheck, true, '同节点决策应完成');
  assert.equal(f.counts().fullReads, 2, '同一楼节点的通知不重复触发失败扫描');
  const nextNodeCheck = waitForOperationSettled(f.manager);
  f.setStableCount(30);
  assert.equal(await nextNodeCheck, true, '下一节点扫描应完成');
  assert.equal(f.counts().fullReads, 3, '下一个十楼节点恢复自动尝试');
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 30);
});

test('先前自动扫描失败后同节点的手动刷新仍提供自动阈值决策', async () => {
  const f = fixture({ oldCount: 1 });
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  f.setBusy(true); f.setStableCount(20); await tick();
  f.failNextScan(new TypeError('network unavailable'));
  f.setBusy(false);
  for (let index = 0; index < 80 && f.counts().fullReads < 2; index += 1) await tick();
  assert.equal(f.counts().fullReads, 2);
  f.setBusy(true);
  await f.manager.scan();
  const afterManualScan = f.counts().fullReads;
  f.setBusy(false);
  for (let index = 0; index < 80 && f.settingsValue.storageAutoCleanupProgress[CHAT] !== 20; index += 1) await tick();
  assert.equal(f.counts().fullReads, afterManualScan, '已失败节点的手动刷新结果仍触发阈值判断');
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('复用手动结果时root核验瞬时失败不消费节点，同节点可重试', async () => {
  const f = fixture({ oldCount: 1 });
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  f.setBusy(true); f.setStableCount(20); await tick();
  await f.manager.scan();
  const fullReads = f.counts().fullReads;
  f.failNextRootRead(new TypeError('root read unavailable'));
  f.setBusy(false);
  for (let index = 0; index < 80 && (f.counts().rootReads < 1 || ['scanning', 'cleaning'].includes(f.manager.getState().status)); index += 1) await tick();
  f.setStableCount(20);
  for (let index = 0; index < 80 && f.settingsValue.storageAutoCleanupProgress[CHAT] !== 20; index += 1) await tick();
  assert.equal(f.counts().fullReads, fullReads, 'root复核重试仍使用原手动图');
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('自动清理阶段异常不登记扫描失败节点，同节点仍可重试', async () => {
  const f = fixture({ oldCount: STORAGE_AUTO_RECORD_THRESHOLD });
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  f.failNextMaintenanceRootRead(new TypeError('cleanup root read unavailable'));
  f.setBusy(true); f.setStableCount(20); await tick();
  const failedCleanup = waitForOperationSettled(f.manager);
  f.setBusy(false);
  assert.equal(await failedCleanup, true, '首次清理失败及异常收尾应完成');
  assert.equal(f.counts().fullReads, 2);
  const retriedCleanup = waitForOperationSettled(f.manager);
  f.setStableCount(20);
  assert.equal(await retriedCleanup, true, '同节点重新扫描及清理应完成');
  assert.equal(f.counts().fullReads, 3, '重试扫描和全部确删后直接更新统计');
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('同稳定楼数下root版本改变会解除自动失败退避', async () => {
  const f = fixture({ oldCount: 1, warmCache: true });
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  f.setBusy(true); f.setStableCount(20); await tick();
  f.failNextList(new TypeError('storage list unavailable'));
  const failedCheck = waitForOperationSettled(f.manager);
  f.setBusy(false);
  assert.equal(await failedCheck, true, '旧root对应扫描失败后退避登记及finally应完成');
  assert.equal(f.counts().listCalls, 2);
  const retry = waitForOperationSettled(f.manager);
  f.changeCacheRoot();
  f.setStableCount(20);
  assert.equal(await retry, true, 'root变化后的同节点重试应完成');
  assert.equal(f.counts().fullReads, 1, 'root版本改变后同楼节点重新完整读取');
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('过期暖图的冷扫描list失败按失败后的root退避；新root同节点恢复重试', async () => {
  const f = fixture({ warmCache: true });
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  f.setBusy(true); f.setStableCount(20); await tick();
  f.setRootVersion(10);
  f.failNextList(new TypeError('storage list unavailable'));
  const beforeAutomaticFailure = f.counts();
  const failedCheck = waitForOperationSettled(f.manager);
  f.setBusy(false);
  assert.equal(await failedCheck, true, '冷扫描失败后的退避登记及自动检查finally应完成');
  assert.equal(f.counts().rootReads, beforeAutomaticFailure.rootReads + 2, '过期暖图核验与失败后当前root读取均发生');
  assert.equal(f.counts().fullReads, 1, '暖图root过期后先冷读当前完整图');
  assert.equal(f.counts().listCalls, 2, '冷读成功后本轮list失败');

  const afterFailure = f.counts();
  const sameNodeCheck = waitForOperationSettled(f.manager);
  f.setStableCount(20);
  assert.equal(await sameNodeCheck, true, '同节点root比较及自动检查finally应完成');
  assert.equal(f.counts().rootReads, afterFailure.rootReads + 1, '同节点只读取root确认退避');
  assert.equal(f.counts().fullReads, 1, '同节点按失败后root退避，不重复冷扫');
  assert.equal(f.counts().listCalls, 2, '同节点不重复list');

  const beforeNewRoot = f.counts();
  const retry = waitForOperationSettled(f.manager);
  f.setRootVersion(11);
  f.setStableCount(20);
  assert.equal(await retry, true, '新root触发的同节点重试应完成');
  assert.equal(f.counts().rootReads, beforeNewRoot.rootReads + 2, '先观察到root变化，再在扫描前核验暖图');
  assert.equal(f.counts().fullReads, 2, '真实root版本变化解除退避并重新冷扫');
  assert.equal(f.counts().listCalls, 3);
  assert.equal(f.settingsValue.storageAutoCleanupProgress[CHAT], 20);
});

test('自动清理的约 8 MiB 阈值与 100 条阈值为“或”关系', async () => {
  const f = fixture({ oldCount: 1 });
  await f.manager.scan();
  f.manager.setAutoEnabled(true);
  const old = f.records().find(item => item.recordId === `v3-run-${oldId(0)}`);
  old.data.diagnostics = { estimatedPayload: 'x'.repeat(STORAGE_AUTO_BYTE_THRESHOLD + 1) };
  const settled = waitForOperationSettled(f.manager);
  f.setStableCount(20);
  assert.equal(await settled, true);
  assert.equal(f.removes.length, 1);
  assert.equal(f.manager.getState().stats.cleanup.count, 0);
});
