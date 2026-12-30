import { VECTOR_INDEX_ID, vectorRecordOwned } from './v3/vector-index.js';
import { NAMESPACE } from './constants.js';
import { TRASH_GC_CHECKPOINT } from './tt-reset.js';
import { isTauriStorageSegment, isTauriTavern } from './tauri-backend.js';
import {
  validateFoundationCheckpoint,
  validateFoundationFloorContent,
  validateFoundationIndex,
  validateFoundationRoot,
  validateFoundationRun,
} from './v3/foundation-schema.js';
import { validateEntityRecord, validateFloorMemory } from './v3/memory-schema.js';
import { validateBaselineRecord, validateCurrentStateRecord, validateStateDeltaRecord } from './v3/cse-schema.js';

const FOUNDATION_TYPES = Object.freeze([
  ['v3-floor-memory-', 'floorMemory'],
  ['v3-current-state-', 'currentState'],
  ['v3-state-delta-', 'stateDelta'],
  ['v3-checkpoint-', 'checkpoint'],
  ['v3-baseline-', 'baseline'],
  ['v3-entity-', 'entity'],
  ['v3-index-', 'index'],
  ['v3-floor-', 'floor'],
  ['v3-run-', 'run'],
]);
const CATEGORY_BY_TYPE = Object.freeze({
  floor: 'story', floorMemory: 'story',
  entity: 'people', baseline: 'people', stateDelta: 'people', currentState: 'people',
  run: 'runtime', checkpoint: 'runtime', index: 'runtime',
});
const VALIDATOR_BY_TYPE = Object.freeze({
  run: validateFoundationRun,
  checkpoint: validateFoundationCheckpoint,
  currentState: validateCurrentStateRecord,
  index: validateFoundationIndex,
  floor: validateFoundationFloorContent,
  floorMemory: validateFloorMemory,
  entity: validateEntityRecord,
  baseline: validateBaselineRecord,
  stateDelta: validateStateDeltaRecord,
});
const AUTO_FLOOR_INTERVAL = 10;
const CLASSIFICATION_BATCH_SIZE = 50;
const TRASH_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const STORAGE_AUTO_RECORD_THRESHOLD = 100;
export const STORAGE_AUTO_BYTE_THRESHOLD = 8 * 1024 * 1024;

const textBytes = value => {
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }
  catch { return 0; }
};
const errorWith = (code, message) => Object.assign(new Error(message), { code });
const clone = value => structuredClone(value);

function recordType(recordId) {
  return FOUNDATION_TYPES.find(([prefix]) => String(recordId).startsWith(prefix))?.[1] ?? null;
}

function expectedRecordId(type, data) {
  if (type === 'index') return `v3-index-${data?.kind}-${data?.shard}-${data?.id}`;
  const prefix = FOUNDATION_TYPES.find(([, candidate]) => candidate === type)?.[0];
  return prefix && typeof data?.id === 'string' ? `${prefix}${data.id}` : '';
}

async function safeFoundationEnvelope(envelope, chatId) {
  const type = recordType(envelope?.recordId);
  if (!type || !Number.isSafeInteger(envelope?.revision) || envelope.revision < 1) return null;
  const data = envelope?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || data.schemaVersion !== 3 || data.recordType !== type || data.chatId !== chatId) return null;
  let safe;
  try { safe = await VALIDATOR_BY_TYPE[type](data, { expectedChatId: chatId }); }
  catch { return null; }
  if (expectedRecordId(type, safe) !== envelope.recordId) return null;
  return { type, category: CATEGORY_BY_TYPE[type] };
}

function reachableRecordIds(reachable) {
  const checkpoint = reachable?.checkpoint;
  const root = reachable?.root;
  const result = new Set(['v3-root']);
  if (root?.headCheckpointId) result.add(`v3-checkpoint-${root.headCheckpointId}`);
  if (checkpoint?.runId) result.add(`v3-run-${checkpoint.runId}`);
  if (root?.baselineId) result.add(`v3-baseline-${root.baselineId}`);
  for (const [field, prefix] of [
    ['floors', 'v3-floor-'], ['floorMemories', 'v3-floor-memory-'], ['entities', 'v3-entity-'],
    ['stateDeltas', 'v3-state-delta-'], ['currentStates', 'v3-current-state-'],
  ]) for (const id of checkpoint?.producedRefs?.[field] ?? []) result.add(`${prefix}${id}`);
  for (const key of checkpoint?.producedRefs?.indexes ?? []) result.add(String(key));
  return result;
}

function emptyBreakdown() {
  return { story: { count: 0, bytes: 0 }, people: { count: 0, bytes: 0 }, runtime: { count: 0, bytes: 0 } };
}

function createStorageClassifier(reachable, chatId, externalTurns = false) {
  const activeIds = reachableRecordIds(reachable);
  const breakdown = { active: emptyBreakdown(), cleanup: emptyBreakdown() };
  const candidates = [];
  const totals = { count: 0, bytes: 0 };
  const active = { count: 0, bytes: 0 };
  const cleanup = { count: 0, bytes: 0 };
  const retained = { count: 0, bytes: 0 };
  let processed = 0;
  return {
    protectVectorRecords(records, resumableVectorShardIds = []) {
      const resumableIds = new Set(resumableVectorShardIds);
      for (const record of records) if (resumableIds.has(record?.recordId) && vectorRecordOwned(record)
        && record.data.chatId === chatId && record.data.narrativeGeneration === reachable?.root?.narrativeGeneration
        && record.recordId.startsWith('qqj-vector-shard-')) activeIds.add(record.recordId);
      const manifest = records.find(record => record.recordId === VECTOR_INDEX_ID && vectorRecordOwned(record)
        && record.data.chatId === chatId && record.data.narrativeGeneration === reachable?.root?.narrativeGeneration);
      if (manifest) { activeIds.add(VECTOR_INDEX_ID); for (const id of manifest.data.shardIds) activeIds.add(id); }
    },
    async add(envelope, sourceIndex = processed) {
      processed += 1;
      const bytes = textBytes(envelope);
      totals.count += 1; totals.bytes += bytes;
      const vectorOwned = vectorRecordOwned(envelope) && envelope.data.chatId === chatId;
      const classified = vectorOwned ? { type: 'vectorCache', category: 'runtime' } : await safeFoundationEnvelope(envelope, chatId);
      if (activeIds.has(envelope?.recordId)) {
        active.count += 1; active.bytes += bytes;
        if (classified) {
          breakdown.active[classified.category].count += 1;
          breakdown.active[classified.category].bytes += bytes;
        }
      } else if (classified) {
        cleanup.count += 1; cleanup.bytes += bytes;
        breakdown.cleanup[classified.category].count += 1;
        breakdown.cleanup[classified.category].bytes += bytes;
        candidates.push({ sourceIndex, value: Object.freeze({ recordId: envelope.recordId, revision: envelope.revision }) });
      } else {
        // Unreachable is not proof of QQJ ownership; malformed or foreign records stay out of cleanup candidates.
        retained.count += 1; retained.bytes += bytes;
      }
      if (!externalTurns && processed % CLASSIFICATION_BATCH_SIZE === 0) await new Promise(resolve => setTimeout(resolve, 0));
    },
    finish() {
      candidates.sort((left, right) => left.sourceIndex - right.sourceIndex);
      return Object.freeze({
        stats: Object.freeze({ total: Object.freeze(totals), active: Object.freeze(active), cleanup: Object.freeze(cleanup), retained: Object.freeze(retained), breakdown: clone(breakdown) }),
        candidates: Object.freeze(candidates.map(item => item.value)),
      });
    },
  };
}

export async function classifyStorageRecords(records, reachable, chatId, { resumableVectorShardIds = [] } = {}) {
  const classifier = createStorageClassifier(reachable, chatId);
  classifier.protectVectorRecords(records, resumableVectorShardIds);
  for (let index = 0; index < records.length; index += 1) await classifier.add(records[index], index);
  return classifier.finish();
}

function sameIdentity(left, right) {
  return Boolean(left && right && left.chatId === right.chatId && left.hostChatId === right.hostChatId
    && left.characterLocator === right.characterLocator && left.personaLocator === right.personaLocator);
}

const TRASH_GC_LOCK = TRASH_GC_CHECKPOINT.namespace;

export function createTauriTrashGcProgressStore({ globalRef = globalThis } = {}) {
  if (!isTauriTavern(globalRef)) return null;
  const ready = async () => {
    await (globalRef.__TAURITAVERN__?.ready ?? globalRef.__TAURITAVERN_MAIN_READY__);
    const store = globalRef.__TAURITAVERN__?.api?.extension?.store;
    if (typeof store?.tryGetJson !== 'function' || typeof store?.setJson !== 'function')
      throw errorWith('QQJ_TRASH_GC_PROGRESS_UNAVAILABLE', '无法访问回收站清理进度。');
    return store;
  };
  return {
    async load() {
      const store = await ready();
      const result = await store.tryGetJson(TRASH_GC_CHECKPOINT);
      if (result?.found === true) return result.value;
      if (result?.found === false) return null;
      throw errorWith('QQJ_TRASH_GC_PROGRESS_INVALID', '无法读取回收站清理进度。');
    },
    async save(value) {
      const store = await ready();
      await store.setJson({ ...TRASH_GC_CHECKPOINT, value });
    },
    withLock(task) {
      const locks = globalRef.navigator?.locks;
      return typeof locks?.request === 'function' ? locks.request(TRASH_GC_LOCK, task) : task();
    },
  };
}

const validCount = value => Number.isSafeInteger(value) && value >= 0;
const trashGcCounts = ({ scanned = 0, deleted = 0, failed = 0 } = {}) => ({ scanned, deleted, failed });

function readTrashGcProgress(progress, completedAt) {
  if (!Number.isSafeInteger(progress?.startedAt) || progress.startedAt <= completedAt
    || !isTauriStorageSegment(progress.scanId) || !isTauriStorageSegment(progress.cursor?.table)
    || !isTauriStorageSegment(progress.cursor?.key) || Array.isArray(progress.cursor)
    || !validCount(progress.scanned) || !validCount(progress.deleted) || !validCount(progress.failed)) return null;
  return progress;
}

export function createStorageManagement({
  client,
  store,
  session,
  hostAdapter,
  settings,
  memoryRuntime,
  foundationRuntime,
  vectorRuntime = null,
  activitySources = [],
  isBusy = () => false,
  isTrashGcForegroundBusy = () => false,
  isStudioRewriteBusy = () => false,
  isMaintenanceBusy = () => false,
  documentRef = globalThis.document,
  trashGcProgressStore = null,
  isEnabled = () => true,
  logger = console,
} = {}) {
  if (!client?.list || !client?.get || !client?.remove || !store?.readReachable
    || !session?.identity || !session?.suspend || !session?.resume || !session?.prepare || !session?.getState
    || !hostAdapter?.snapshot || !settings?.get || !settings?.update || !memoryRuntime?.getActivityState) {
    throw new TypeError('当前聊天存储管理依赖无效');
  }
  let operation = null;
  let resultState = { status: 'idle', chatId: null, stats: null, lastResult: null, error: null, autoPending: false };
  let automaticCheck = null;
  let trashGcCapability = null;
  let trashGcCapabilityCheck = null;
  let trashGcCheck = null;
  let trashGcProgress = null;
  let trashGcCompletedAt = 0;
  let trashGcCheckpointLoaded = !trashGcProgressStore;
  let trashGcRetryAfter = 0;
  let trashGcState = { status: 'idle', scanned: 0, deleted: 0, failed: 0, error: null, automatic: false };
  const automaticAttempts = new Map();
  let reusableAutomaticSnapshot = null;
  let duplicateReport = null;
  let disposed = false;
  const subscribers = new Set();
  const isTT = typeof client.maintenance === 'function';
  const activitySubscribers = new Set();
  let idleTimer, lastWake, scanTrace;

  const autoEnabled = () => settings.get().storageAutoCleanupEnabled === true;
  const currentIdentity = () => session.identity();
  const hostMatches = identity => {
    try {
      const host = hostAdapter.snapshot();
      return host.chatId === identity.hostChatId
        && host.context?.chatMetadata?.qianqianjie?.chatId === identity.chatId;
    } catch { return false; }
  };
  const inCurrentHost = identity => {
    if (!hostMatches(identity)) return false;
    try { return sameIdentity(identity, currentIdentity()); }
    catch {
      const state = session.getState();
      return state?.status === 'suspended' && sameIdentity(identity, state.identity);
    }
  };
  const assertCurrent = identity => {
    if (!inCurrentHost(identity)) throw errorWith('QQJ_STORAGE_CHAT_CHANGED', '当前聊天已经变化，未操作其他聊天的数据。');
  };
  const workBusy = () => {
    try { return Boolean(isBusy()); }
    catch { return true; }
  };
  const foregroundStorageBusy = () => {
    try { return Boolean(isTrashGcForegroundBusy()); }
    catch { return true; }
  };
  const studioRewriteBusy = () => {
    try { return Boolean(isStudioRewriteBusy()); }
    catch { return true; }
  };
  const automaticCleanupBusy = () => workBusy() || foregroundStorageBusy() || studioRewriteBusy();
  // A full automatic inventory is optional. A display snapshot can be ready
  // while sync still requires review, or while a foreground request starts.
  const scanPauseReason = memory => {
    if (!isTT) return null;
    try {
      if (disposed || documentRef?.hidden || !isEnabled() || !autoEnabled()) return 'inactive';
      memory ??= memoryRuntime.getActivityState();
      if (memory.memorySyncStatus === 'needsReview') return 'needsReview';
      if (memory.memorySnapshotStatus !== 'ready' || memory.memorySyncStatus !== 'idle'
        || memory.busy || foregroundStorageBusy() || isMaintenanceBusy()) return 'foreground';
      if (studioRewriteBusy()) return 'rewrite';
      return null;
    } catch { return 'unavailable'; }
  };
  function pauseAutomaticRead(current, reason) {
    if (!reason || !current?.automatic || current.kind !== 'scanning' || current.controller.signal.aborted) return;
    if (current.trace) current.trace.reason = reason;
    current.controller.abort(errorWith('QQJ_STORAGE_BUSY', '已暂停后台存储检查。'));
  }
  const operationPhase = () => operation?.refreshing ? 'scanning' : operation?.kind ?? null;
  // Only TT's table-wide tools work on the home screen. Never create a
  // placeholder identity or authorize selective deletion without a live chat.
  function ttHome() {
    if (typeof client.maintenance !== 'function') return false;
    try {
      const host = hostAdapter.snapshot();
      return !!host.context && !host.context.groupId && host.chatId === '';
    } catch { return false; }
  }
  const scopedState = () => {
    let identity = null;
    const home = ttHome();
    if (!home) try { identity = currentIdentity(); } catch { /* current chat may still be preparing */ }
    const sameChat = identity?.chatId && resultState.chatId === identity.chatId;
    // Use only the published checkpoint already in memory. Never scan a chat for a UI hint.
    const cached = identity && client.maintenance ? foundationRuntime?.getReachable?.() : null;
    const refs = cached?.status === 'ready' && cached.root?.chatId === identity?.chatId
      && cached.checkpoint?.id === cached.root.headCheckpointId ? cached.checkpoint?.producedRefs?.floorMemories : null;
    return Object.freeze({
      ...(home ? { ttHome: true } : {}),
      ...(Array.isArray(refs) ? { rememberedFloors: refs.length } : {}),
      ...(operation?.scanned && operation.identity?.chatId === identity?.chatId ? { scanned:operation.scanned } : {}),
      status: operation && (operation.home ? home : inCurrentHost(operation.identity)) ? operationPhase() : sameChat ? resultState.status : 'idle',
      chatId: sameChat ? resultState.chatId : identity?.chatId ?? null,
      stats: sameChat && resultState.stats ? clone(resultState.stats) : null,
      lastResult: sameChat && resultState.lastResult ? clone(resultState.lastResult) : null,
      error: sameChat ? resultState.error : null,
      busy: workBusy() || operation?.kind === 'maintenance',
      ...(duplicateReport ? { duplicateReport } : {}),
      autoEnabled: autoEnabled(),
      autoPending: sameChat && resultState.autoPending === true,
      trashGc: Object.freeze({ ...trashGcState }),
    });
  };
  const notify = (own = true) => {
    if (own) for (const listener of activitySubscribers) {
      try { listener(); } catch { /* isolate activity observers */ }
    }
    if (isTT && !subscribers.size) return;
    const state = scopedState();
    for (const listener of subscribers) { try { listener(state); } catch { /* UI listener isolation */ } }
    return state;
  };
  const setResult = (identity, patch) => {
    if (!inCurrentHost(identity)) return scopedState();
    resultState = { ...resultState, chatId: identity.chatId, ...patch };
    return notify();
  };
  const capture = () => {
    const identity = currentIdentity();
    assertCurrent(identity);
    return identity;
  };

  const currentStableCount = identity => {
    const state = memoryRuntime.getActivityState();
    return state?.chatId === identity.chatId && Number.isSafeInteger(state.stableCount) ? state.stableCount : null;
  };
  const warmReachable = identity => {
    const reachable = foundationRuntime?.getReachable?.();
    if (reachable?.status !== 'ready' || reachable.root?.chatId !== identity.chatId
      || reachable.root?.headCheckpointId !== reachable.checkpoint?.id || !reachable.indexesComplete
      || reachable.indexesMissing || reachable.cseUnavailable === true
      || !Number.isSafeInteger(reachable.rootRevision)
      || typeof reachable.root?.narrativeGeneration !== 'string'
      || reachable.checkpoint?.narrativeGeneration !== reachable.root.narrativeGeneration
      || reachable.checkpoint?.sourceSnapshotFingerprint !== reachable.root.sourceSnapshotFingerprint
      || reachable.run?.inputSnapshotFingerprint !== reachable.root.sourceSnapshotFingerprint) return null;
    return reachable;
  };
  const rootMatchesAnchor = (root, anchor) => anchor?.status === 'ready'
    ? root?.status === 'ready' && root.revision === anchor.revision && root.data?.chatId === anchor.chatId
      && root.data?.narrativeGeneration === anchor.narrativeGeneration && root.data?.headCheckpointId === anchor.headCheckpointId
      && root.data?.sourceSnapshotFingerprint === anchor.sourceSnapshotFingerprint
    : anchor?.status === root?.status;
  const withIdentityStore = async (identity, read) => {
    const targetStore = store.forIdentity?.(identity) ?? store;
    try { return await read(targetStore); }
    finally { if (targetStore !== store) targetStore.release?.(); }
  };
  async function currentRootAnchor(identity) {
    const root = await withIdentityStore(identity, targetStore => targetStore.readRoot());
    return root?.status === 'ready'
      ? Object.freeze({ status: 'ready', chatId: root.data.chatId, revision: root.revision,
        narrativeGeneration: root.data.narrativeGeneration, headCheckpointId: root.data.headCheckpointId,
        sourceSnapshotFingerprint: root.data.sourceSnapshotFingerprint })
      : Object.freeze({ status: root?.status ?? 'unavailable' });
  }
  const rememberAutomaticSnapshot = (identity, snapshot, stableCount) => {
    if (snapshot?.status === 'ready' && stableCount !== null && currentStableCount(identity) === stableCount && inCurrentHost(identity)) {
      reusableAutomaticSnapshot = { identity, stableCount, snapshot };
    }
  };
  async function takeReusableAutomaticSnapshot(identity, stableCount) {
    const cached = reusableAutomaticSnapshot;
    if (!cached || cached.stableCount !== stableCount || !sameIdentity(cached.identity, identity)) return { snapshot: null, stale: false };
    const root = await withIdentityStore(identity, targetStore => targetStore.readRoot());
    const matches = rootMatchesAnchor(root, cached.snapshot.anchor);
    reusableAutomaticSnapshot = null;
    return matches ? { snapshot: cached.snapshot, stale: false } : { snapshot: null, stale: true };
  }

  async function scanSnapshot(identity, { signal, automaticRead } = {}) {
    const checkCancelled = () => { if (signal?.aborted) throw signal.reason; };
    const trace = automaticRead?.trace;
    let workMs = 0, steps = 0, sinceProbe = 0;
    // Count classification work only. Native waits and the normal 50-row
    // pause must not trigger a second delay. Probe even without a host event.
    const checkpoint = (started, count = true) => {
      if (count) trace.rows += 1;
      workMs += performance.now() - started;
      const due = ++steps >= CLASSIFICATION_BATCH_SIZE || workMs >= 8;
      if (++sinceProbe >= 32 || due) {
        sinceProbe = 0;
        pauseAutomaticRead(automaticRead, scanPauseReason());
        checkCancelled();
      }
      if (!due) return;
      trace.yields += 1;
      workMs = steps = 0;
      return new Promise(resolve => setTimeout(resolve, 0)).then(checkCancelled);
    };
    return withIdentityStore(identity, async targetStore => {
      checkCancelled();
      let reachable = warmReachable(identity);
      if (reachable && typeof targetStore.readRoot === 'function') {
        const root = await targetStore.readRoot();
        checkCancelled();
        if (root?.status !== 'ready' || root.revision !== reachable.rootRevision
          || root.data?.chatId !== reachable.root.chatId
          || root.data?.narrativeGeneration !== reachable.root.narrativeGeneration
          || root.data?.headCheckpointId !== reachable.root.headCheckpointId
          || root.data?.sourceSnapshotFingerprint !== reachable.root.sourceSnapshotFingerprint) reachable = null;
      } else reachable = null;
      if (!reachable) reachable = await targetStore.readReachable({ mode: 'full', signal });
      if (trace) pauseAutomaticRead(automaticRead, scanPauseReason());
      checkCancelled();
      if (reachable?.status === 'ready' && reachable.root?.chatId !== identity.chatId) {
        throw errorWith('QQJ_STORAGE_ROOT_IDENTITY_MISMATCH', '当前基础数据身份无法安全核对，本次没有生成清理候选。');
      }
      if (reachable?.status !== 'ready' || !reachable.root || !reachable.root.headCheckpointId) {
        const totals = { count: 0, bytes: 0 };
        if (typeof client.iterRecords === 'function') {
          for await (const item of client.iterRecords(`chat-${identity.chatId}`, { signal, batchNativeReads: true })) {
            checkCancelled();
            const started = trace && performance.now();
            totals.count += 1; totals.bytes += textBytes(item);
            if (trace) { const turn = checkpoint(started); if (turn) await turn; }
          }
        } else {
          const records = await client.list(`chat-${identity.chatId}`, { signal });
          checkCancelled();
          if (!Array.isArray(records)) throw errorWith('QQJ_STORAGE_LIST_INVALID', '后端没有返回可核对的记录清单。');
          for (const item of records) { totals.count += 1; totals.bytes += textBytes(item); }
        }
        checkCancelled();
        return Object.freeze({ status: reachable?.status === 'uninitialized' ? 'uninitialized' : 'notReady', identity, stats: Object.freeze({ total: totals, active: { count: 0, bytes: 0 }, cleanup: { count: 0, bytes: 0 }, retained: totals, breakdown: { active: emptyBreakdown(), cleanup: emptyBreakdown() } }), candidates: Object.freeze([]), anchor: null });
      }
      let classified;
      if (typeof client.iterRecords === 'function') {
        const classifier = createStorageClassifier(reachable, identity.chatId, Boolean(trace));
        const vectorRecords = [];
        let sourceIndex = 0;
        for await (const record of client.iterRecords(`chat-${identity.chatId}`, { signal, batchNativeReads: true })) {
          checkCancelled();
          const started = trace && performance.now();
          if (record?.recordId === VECTOR_INDEX_ID || String(record?.recordId ?? '').startsWith('qqj-vector-shard-')) vectorRecords.push({ record, sourceIndex });
          else await classifier.add(record, sourceIndex);
          sourceIndex += 1;
          if (trace) { const turn = checkpoint(started); if (turn) await turn; }
          if (isTT && operation?.kind === 'scanning' && sourceIndex % 256 === 0 && !signal?.aborted) {
            operation.scanned = sourceIndex;
            if (subscribers.size) notify(false);
          }
        }
        if (trace) { pauseAutomaticRead(automaticRead, scanPauseReason()); checkCancelled(); }
        const vectorEnvelopes = vectorRecords.map(item => item.record);
        const resumableVectorShardIds = await vectorRuntime?.getResumableShardIds?.(reachable, vectorEnvelopes) ?? [];
        checkCancelled();
        classifier.protectVectorRecords(vectorEnvelopes, resumableVectorShardIds);
        for (const item of vectorRecords) {
          checkCancelled();
          const started = trace && performance.now();
          await classifier.add(item.record, item.sourceIndex);
          if (trace) { const turn = checkpoint(started, false); if (turn) await turn; }
        }
        classified = classifier.finish();
      } else {
        const records = await client.list(`chat-${identity.chatId}`, { signal });
        checkCancelled();
        if (!Array.isArray(records)) throw errorWith('QQJ_STORAGE_LIST_INVALID', '后端没有返回可核对的记录清单。');
        const resumableVectorShardIds = await vectorRuntime?.getResumableShardIds?.(reachable, records) ?? [];
        checkCancelled();
        classified = await classifyStorageRecords(records, reachable, identity.chatId, { resumableVectorShardIds });
      }
      checkCancelled();
      return Object.freeze({
        status: 'ready', identity, stats: classified.stats, candidates: classified.candidates,
        anchor: Object.freeze({ status: 'ready', chatId: reachable.root.chatId, revision: reachable.rootRevision, headCheckpointId: reachable.root.headCheckpointId,
          narrativeGeneration: reachable.root.narrativeGeneration, sourceSnapshotFingerprint: reachable.root.sourceSnapshotFingerprint }),
      });
    });
  }

  function stopPanelScan() {
    if (operation?.panel && operation.kind === 'scanning') {
      operation.controller.abort(errorWith('QQJ_PANEL_CLOSED', '已停止读取统计。'));
    }
  }
  async function scan({ panel = false } = {}) {
    let identity;
    if (operation) {
      if (operation.kind !== 'scanning' || !operation.controller) return operation.promise;
      try { identity = capture(); } catch { return operation.promise; }
      if (sameIdentity(identity, operation.identity)) return operation.promise;
      operation.controller.abort(errorWith('QQJ_STORAGE_CHAT_CHANGED', '当前聊天已经变化，已停止旧聊天的存储统计。'));
    }
    identity ??= capture();
    const stableCount = currentStableCount(identity);
    reusableAutomaticSnapshot = null;
    const current = { kind: 'scanning', identity, promise: null, panel: isTT && panel, controller: new AbortController() };
    operation = current; notify();
    current.promise = scanSnapshot(identity, { signal: current.controller.signal }).then(snapshot => {
      setResult(identity, { status: snapshot.status, stats: snapshot.stats, error: null, lastResult: null });
      rememberAutomaticSnapshot(identity, snapshot, stableCount);
      return snapshot;
    }).catch(error => {
      if (current.controller.signal.reason?.code === 'QQJ_PANEL_CLOSED') return {status:'cancelled'};
      if (inCurrentHost(identity)) setResult(identity, { status: 'error', stats: null, error, lastResult: null });
      throw error;
    }).finally(() => { if (operation === current) operation = null; notify(); scheduleAutomatic(); });
    return current.promise;
  }

  async function readRootUnderMaintenance(identity) {
    const envelope = await client.get(`chat-${identity.chatId}`, 'v3-root');
    if (!Number.isSafeInteger(envelope?.revision) || envelope.revision < 1) {
      throw errorWith('QQJ_STORAGE_ROOT_INVALID', '当前版本记录缺少可核对的 revision，本次没有删除。');
    }
    let data;
    try { data = validateFoundationRoot(envelope.data, { expectedChatId: identity.chatId }); }
    catch { throw errorWith('QQJ_STORAGE_ROOT_INVALID', '当前版本记录未通过完整校验，本次没有删除。'); }
    return Object.freeze({ revision: envelope.revision, data });
  }
  const rootMatches = (current, anchor) => current?.revision === anchor?.revision
    && current.data?.chatId === anchor?.chatId && current.data?.headCheckpointId === anchor?.headCheckpointId;

  async function releaseMaintenance(identity) {
    session.resume(identity.chatId);
    if (!hostMatches(identity)) return;
    const prepared = await session.prepare();
    if (prepared?.status !== 'ready' || !sameIdentity(identity, prepared.identity)) {
      throw errorWith('QQJ_STORAGE_SESSION_RESTORE_FAILED', '清理保护已释放，但当前聊天身份需要重新准备后才能刷新统计。');
    }
  }

  async function removeCandidates(identity, candidates) {
    let cursor = 0, firstError = null, deletedCount = 0, convergedCount = 0;
    const collection = `chat-${identity.chatId}`;
    async function worker() {
      while (!firstError) {
        try {
          const index = cursor;
          if (index >= candidates.length) return;
          cursor += 1;
          const candidate = candidates[index];
          await client.removePermanent(collection, candidate.recordId, candidate.revision);
          deletedCount += 1;
        } catch (error) {
          if (error?.status === 404) { convergedCount += 1; continue; }
          firstError ??= error;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, () => worker()));
    if (deletedCount === 0 && convergedCount === candidates.length) {
      convergedCount = 0;
      firstError = errorWith('QQJ_STORAGE_PERMANENT_DELETE_UNAVAILABLE', '本次未确认永久删除；记录可能已被其他操作移除，或当前后端不支持永久清理。请刷新统计核对。');
    }
    return { deletedCount, convergedCount, error: firstError };
  }

  async function cleanFromSnapshot(current, snapshot, { automatic = false } = {}) {
    const { identity } = current;
    if (snapshot.status !== 'ready') return { status: snapshot.status, deletedCount: 0, convergedCount: 0, remainingCount: 0, automatic };
    if (!snapshot.candidates.length) return { status: 'completed', deletedCount: 0, convergedCount: 0, remainingCount: 0, automatic };
    if (inCurrentHost(identity) && (automatic ? automaticCleanupBusy() : workBusy())) {
      throw errorWith('QQJ_STORAGE_BUSY', '当前正在生成或处理千千结任务，请等待完成后再清理。');
    }
    let suspended = false, removed = null, lockedRootChanged = false, maintenanceError = null, releaseError = null;
    try {
      if (inCurrentHost(identity)) { session.suspend(identity.chatId); suspended = true; }
      const before = await readRootUnderMaintenance(identity);
      if (!rootMatches(before, snapshot.anchor)) throw errorWith('QQJ_STORAGE_ROOT_CHANGED', '当前版本已在扫描后变化，本次没有删除；请刷新统计后重试。');
      if (automatic && inCurrentHost(identity) && studioRewriteBusy()) {
        throw errorWith('QQJ_STORAGE_BUSY', '等待 Studio 重写完成后再清理。');
      }
      removed = await removeCandidates(identity, snapshot.candidates);
      try {
        const after = await readRootUnderMaintenance(identity);
        lockedRootChanged = !rootMatches(after, snapshot.anchor);
      } catch (error) { maintenanceError = error; }
    } catch (error) { maintenanceError = error; }
    finally {
      if (suspended) {
        try { await releaseMaintenance(identity); }
        catch (error) { releaseError = error; }
      }
    }
    if (!removed) throw releaseError ?? maintenanceError ?? errorWith('QQJ_STORAGE_CLEANUP_FAILED', '清理没有开始。');
    const allDeleted = automatic && suspended && !lockedRootChanged && !removed.error && !maintenanceError && !releaseError
      && removed.deletedCount === snapshot.candidates.length;
    let refreshed = null, refreshError = null;
    if (releaseError) refreshError = releaseError;
    else if (!allDeleted) {
      // The protection has been released. The remaining work only reads statistics.
      current.refreshing = true;
      notify();
      try { refreshed = await scanSnapshot(identity); }
      catch (error) { refreshError = error; }
    }
    const rootChanged = lockedRootChanged || Boolean(refreshed?.anchor && (refreshed.anchor.revision !== snapshot.anchor.revision
      || refreshed.anchor.headCheckpointId !== snapshot.anchor.headCheckpointId || refreshed.anchor.chatId !== snapshot.anchor.chatId));
    const remainingCount = refreshed?.stats?.cleanup?.count ?? Math.max(0, snapshot.candidates.length - removed.deletedCount - removed.convergedCount);
    const error = removed.error ?? maintenanceError ?? releaseError ?? refreshError ?? null;
    const status = error ? 'partial' : rootChanged ? 'stale' : 'completed';
    const result = Object.freeze({ status, deletedCount: removed.deletedCount, convergedCount: removed.convergedCount, remainingCount, automatic,
      error, rootChanged });
    const stats = allDeleted ? {
      ...snapshot.stats,
      total: { count: snapshot.stats.total.count - snapshot.stats.cleanup.count, bytes: snapshot.stats.total.bytes - snapshot.stats.cleanup.bytes },
      cleanup: { count: 0, bytes: 0 },
      breakdown: { ...snapshot.stats.breakdown, cleanup: emptyBreakdown() },
    } : refreshed?.stats ?? snapshot.stats;
    setResult(identity, { status: allDeleted ? 'ready' : refreshed?.status ?? 'error', stats, error: result.error, lastResult: result });
    // A result calculated from deletions is for display only; future cleanup uses a fresh scan.
    rememberAutomaticSnapshot(identity, refreshed, currentStableCount(identity));
    return result;
  }

  async function cleanup({ automatic = false } = {}) {
    if (operation) throw errorWith('QQJ_STORAGE_ACTIVE', '存储统计或清理正在进行。');
    const identity = capture();
    if (workBusy()) throw errorWith('QQJ_STORAGE_BUSY', '当前正在生成或处理千千结任务，请等待完成后再清理。');
    const stableCount = currentStableCount(identity);
    reusableAutomaticSnapshot = null;
    const current = { kind: 'cleaning', identity, promise: null };
    operation = current; notify();
    current.promise = (async () => {
      const snapshot = await scanSnapshot(identity);
      if (snapshot.status === 'ready' && snapshot.candidates.length === 0) rememberAutomaticSnapshot(identity, snapshot, stableCount);
      return cleanFromSnapshot(current, snapshot, { automatic });
    })().catch(error => {
      if (inCurrentHost(identity)) setResult(identity, { status: resultState.stats ? 'ready' : 'error', error, lastResult: null });
      throw error;
    }).finally(() => { if (operation === current) operation = null; notify(); scheduleAutomatic(); });
    return current.promise;
  }

  const progress = () => {
    const value = settings.get().storageAutoCleanupProgress;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  };
  const updateProgress = (chatId, stableCount) => {
    const next = { ...progress(), [chatId]: Math.max(0, Math.floor(Number(stableCount) || 0)) };
    settings.update({ storageAutoCleanupProgress: next });
  };
  async function readTrashGcCapability({ retry = false } = {}) {
    if (retry && (trashGcCapability === 'error' || trashGcCapability === false)) trashGcCapability = null;
    if (trashGcCapability !== null) return trashGcCapability;
    if (!client?.collectExpiredTrash || typeof client?.health !== 'function') {
      trashGcCapability = false;
      return false;
    }
    if (!trashGcCapabilityCheck) trashGcCapabilityCheck = (async () => {
      try {
        const health = await client.health();
        trashGcCapability = health?.capabilities?.trashGc === true;
        return trashGcCapability;
      } catch (error) {
        if (error?.status === 404) {
          trashGcCapability = false;
          const unsupported = errorWith('QQJ_TRASH_GC_UNSUPPORTED', '当前存储后端尚不支持回收站清理，请更新后端后重试。');
          trashGcState = { ...trashGcState, status: 'unsupported', error: unsupported, automatic: true };
          notify();
          return false;
        }
        trashGcCapability = 'error';
        trashGcState = { ...trashGcState, status: 'error', error, automatic: true };
        notify();
        return 'error';
      } finally { trashGcCapabilityCheck = null; }
    })();
    return trashGcCapabilityCheck;
  }
  const legacyTrashGcCompletedAt = () => Date.parse(settings.get().storageTrashGcLastCompletedAt) || 0;
  const saveTrashGcCheckpoint = (progress, completedAt = trashGcCompletedAt) =>
    trashGcProgressStore?.save({ version: 1, completedAt, progress });
  const trashGcPaused = (automatic, starting = false) => {
    if (disposed || workBusy() || ((!starting || automatic) && !isEnabled?.())) return true;
    return automatic && ((isTT && documentRef?.hidden) || foregroundStorageBusy() || studioRewriteBusy());
  };

  function pendTrashGc(automatic) {
    trashGcState = { ...trashGcState, status: 'pending', error: null, automatic };
    return { status: 'pending', ...trashGcCounts(trashGcState) };
  }

  function trashGcScheduledStatus() {
    if (disposed || !isEnabled?.()) return 'idle';
    if (trashGcCapability === false || !client?.collectExpiredTrash || typeof client?.health !== 'function') return 'unsupported';
    if (Date.now() < trashGcRetryAfter) return 'pending';
    const completedAt = Math.max(legacyTrashGcCompletedAt(), trashGcCompletedAt);
    if (trashGcCheckpointLoaded && (!trashGcProgressStore || !trashGcProgress)
      && completedAt && Date.now() - completedAt < TRASH_GC_INTERVAL_MS) return 'idle';
    return null;
  }

  async function loadTrashGcCheckpoint() {
    const saved = await trashGcProgressStore.load();
    const versioned = saved?.version === 1 ? saved : null;
    const savedCompletedAt = validCount(versioned?.completedAt) ? versioned.completedAt : 0;
    trashGcCompletedAt = Math.max(savedCompletedAt, legacyTrashGcCompletedAt());
    trashGcProgress = readTrashGcProgress(versioned?.progress, trashGcCompletedAt);
    if (trashGcCompletedAt > savedCompletedAt || (versioned?.progress && !trashGcProgress))
      await saveTrashGcCheckpoint(trashGcProgress);
    trashGcCheckpointLoaded = true;
  }

  async function runTrashGc(current, automatic) {
    if (trashGcPaused(automatic, true) || operation) return pendTrashGc(automatic);
    if (trashGcProgressStore) {
      await loadTrashGcCheckpoint();
      if (trashGcProgress) trashGcState = { ...trashGcState, ...trashGcCounts(trashGcProgress) };
      const status = automatic ? trashGcScheduledStatus() : null;
      if (status) {
        if (status === 'idle' && trashGcState.status === 'pending' && !trashGcProgress) {
          trashGcState = { status: 'idle', ...trashGcCounts(), error: null, automatic };
          notify();
        }
        return { status, deleted: 0 };
      }
      if (trashGcPaused(automatic, true) || operation) return pendTrashGc(automatic);
    }
    operation = current;
    trashGcState = { ...trashGcState, status: 'checking', error: null, automatic };
    notify();
    const capability = await readTrashGcCapability({ retry: !automatic || (trashGcCapability === 'error' && Date.now() >= trashGcRetryAfter) });
    if (capability === false) {
      const error = errorWith('QQJ_TRASH_GC_UNSUPPORTED', '当前存储后端尚不支持回收站清理，请更新后端后重试。');
      trashGcProgress = null;
      trashGcRetryAfter = Date.now() + TRASH_GC_INTERVAL_MS;
      trashGcState = { ...trashGcState, status: 'unsupported', error, automatic };
      return { status: 'unsupported', deleted: 0, error };
    }
    if (capability === 'error') {
      const error = trashGcState.error ?? errorWith('QQJ_TRASH_GC_HEALTH_FAILED', '无法确认后端回收站清理能力。');
      trashGcRetryAfter = Date.now() + TRASH_GC_INTERVAL_MS;
      return { status: 'error', deleted: 0, error };
    }
    let cursor = trashGcProgress ?? {
      cursor: null, ...trashGcCounts(),
      ...(trashGcProgressStore ? {
        scanId: globalThis.SillyTavern?.getContext?.()?.uuidv4?.() ?? globalThis.crypto.randomUUID(),
        startedAt: Math.max(Date.now(), trashGcCompletedAt + 1),
      } : {}),
    };
    trashGcState = { status: 'running', ...trashGcCounts(cursor), error: null, automatic };
    notify();
    if (trashGcProgressStore && trashGcPaused(automatic, true)) return pendTrashGc(automatic);
    while (true) {
      const page = await client.collectExpiredTrash(NAMESPACE, { limit: 32, cursor: cursor.cursor,
        ...(cursor.scanId ? { scanId: cursor.scanId } : {}),
        ...(!automatic && cursor.scanId && !cursor.cursor ? { rebuildExpiryIndex: true } : {}) });
      if (!page || !validCount(page.scanned) || !validCount(page.deleted) || !validCount(page.failed)
        || typeof page.complete !== 'boolean'
        || (!page.complete && (!page.nextCursor || JSON.stringify(page.nextCursor) === JSON.stringify(cursor.cursor)
          || (trashGcProgressStore && (!isTauriStorageSegment(page.nextCursor.table) || !isTauriStorageSegment(page.nextCursor.key)))))) {
        throw errorWith('QQJ_TRASH_GC_RESPONSE_INVALID', '后端回收站清理没有返回有效进度。');
      }
      const result = { scanned: cursor.scanned + page.scanned, deleted: cursor.deleted + page.deleted, failed: cursor.failed + page.failed };
      if (page.complete) {
        const completedAt = result.failed ? trashGcCompletedAt : Math.max(trashGcCompletedAt, Date.now());
        if (trashGcProgressStore) await saveTrashGcCheckpoint(null, completedAt);
        trashGcProgress = null;
        if (result.failed) {
          trashGcRetryAfter = Date.now() + TRASH_GC_INTERVAL_MS;
          trashGcState = { status: 'partial', ...result, error: errorWith('QQJ_TRASH_GC_PARTIAL', '部分回收站记录未能核验或清理；可在存储管理中手动重试。'), automatic };
          return { status: 'partial', ...result, error: trashGcState.error };
        }
        trashGcCompletedAt = completedAt;
        settings.update({ storageTrashGcLastCompletedAt: new Date(completedAt).toISOString() });
        trashGcRetryAfter = 0;
        trashGcState = { status: 'completed', ...result, error: null, automatic };
        return { status: 'completed', ...result };
      }
      cursor = { ...cursor, ...result, cursor: page.nextCursor };
      if (trashGcProgressStore) await saveTrashGcCheckpoint(cursor);
      trashGcProgress = cursor;
      trashGcState = { status: 'running', ...result, error: null, automatic };
      notify();
      if (trashGcPaused(automatic)) return pendTrashGc(automatic);
    }
  }

  function collectExpiredTrash({ automatic = false } = {}) {
    if (trashGcCheck) return trashGcCheck;
    const status = automatic ? trashGcScheduledStatus() : null;
    if (status) return Promise.resolve({ status, deleted: 0 });
    if (trashGcPaused(automatic, true) || operation) {
      const pending = pendTrashGc(automatic);
      notify();
      return Promise.resolve(pending);
    }
    const current = { kind: 'trashGc', identity: (() => { try { return currentIdentity(); } catch { return null; } })(), promise: null };
    const run = () => runTrashGc(current, automatic);
    trashGcCheck = current.promise = Promise.resolve().then(() =>
      trashGcProgressStore?.withLock ? trashGcProgressStore.withLock(run) : run()
    ).catch(error => {
      trashGcRetryAfter = Date.now() + TRASH_GC_INTERVAL_MS;
      const result = trashGcCounts(trashGcProgress ?? undefined);
      trashGcState = { status: 'error', ...result, error, automatic };
      return { status: 'error', ...result, error };
    }).finally(() => {
      trashGcCheck = null;
      const started = operation === current;
      if (started) operation = null;
      notify();
      if (started) scheduleAutomatic();
    });
    return trashGcCheck;
  }

  async function checkAutomatic() {
    if (disposed || (isTT && documentRef?.hidden)) return;
    if (isEnabled?.()) await collectExpiredTrash({ automatic: true });
    if (disposed || (isTT && documentRef?.hidden) || !autoEnabled() || automaticCheck) return;
    const memory = memoryRuntime.getActivityState();
    // Coverage can still be zero after the current chat identity is available.
    if (memory?.memorySnapshotStatus !== 'ready' || memory.memorySyncStatus === 'syncing') return;
    if (!memory?.chatId || !Number.isSafeInteger(memory.stableCount) || memory.stableCount < 0) return;
    const identity = (() => { try { return capture(); } catch { return null; } })();
    if (!identity || identity.chatId !== memory.chatId) return;
    const previous = progress()[identity.chatId];
    if (!Number.isSafeInteger(previous) || previous < 0 || memory.stableCount < previous) {
      updateProgress(identity.chatId, memory.stableCount);
      automaticAttempts.delete(identity.chatId);
      setResult(identity, { autoPending: false });
      return;
    }
    if (memory.stableCount - previous < AUTO_FLOOR_INTERVAL) return;
    const reason = scanPauseReason(memory);
    if (reason || automaticCleanupBusy() || operation) {
      if (reason && !operation) scanTrace = { state: 'pending', reason, rows: 0, yields: 0 };
      setResult(identity, { autoPending: true });
      return;
    }
    const targetStableCount = memory.stableCount;
    setResult(identity, { autoPending: false });
    const controller = new AbortController();
    const { signal } = controller;
    let yielded = false;
    automaticCheck = (async () => {
      const trace = isTT ? { state: 'scanning', rows: 0, yields: 0, startedAt: Date.now() } : null;
      if (trace) scanTrace = trace;
      const current = { kind: 'scanning', identity, promise: null, automatic: true, controller, trace };
      operation = current; notify();
      current.promise = (async () => {
        const reusable = await takeReusableAutomaticSnapshot(identity, targetStableCount);
        if (reusable.stale) automaticAttempts.delete(identity.chatId);
        const previousAttempt = automaticAttempts.get(identity.chatId);
        if (!reusable.snapshot && !reusable.stale && previousAttempt
          && targetStableCount - previousAttempt.stableCount < AUTO_FLOOR_INTERVAL) {
          const currentAnchor = await currentRootAnchor(identity);
          if (rootMatchesAnchor({ status: currentAnchor.status, revision: currentAnchor.revision, data: currentAnchor }, previousAttempt.rootAnchor)) return false;
          automaticAttempts.delete(identity.chatId);
        }
        let snapshot = reusable.snapshot;
        if (!snapshot) {
          pauseAutomaticRead(current, scanPauseReason());
          signal.throwIfAborted();
          try { snapshot = await scanSnapshot(identity, { signal, automaticRead: current }); }
          catch (error) {
            if (!signal.aborted && inCurrentHost(identity) && !['QQJ_STORAGE_ROOT_CHANGED', 'QQJ_STORAGE_ROOT_IDENTITY_MISMATCH', 'QQJ_STORAGE_CHAT_CHANGED'].includes(error?.code)) {
              try {
                const rootAnchor = await currentRootAnchor(identity);
                automaticAttempts.set(identity.chatId, { stableCount: targetStableCount, rootAnchor });
              } catch { /* A failed root read cannot establish a retry version. */ }
            }
            throw error;
          }
        }
        pauseAutomaticRead(current, scanPauseReason());
        signal.throwIfAborted();
        if (trace) {
          trace.state = 'checked';
          trace.elapsedMs = Math.max(0, Date.now() - trace.startedAt);
        }
        if (snapshot.status !== 'ready') return false;
        if (snapshot.stats.cleanup.count >= STORAGE_AUTO_RECORD_THRESHOLD || snapshot.stats.cleanup.bytes >= STORAGE_AUTO_BYTE_THRESHOLD) {
          current.kind = 'cleaning'; notify();
          await cleanFromSnapshot(current, snapshot, { automatic: true });
        } else setResult(identity, { status: 'ready', stats: snapshot.stats, error: null, lastResult: null });
        return true;
      })();
      try {
        const completed = await current.promise;
        if (trace && trace.state === 'scanning') trace.state = 'skipped';
        if (completed && inCurrentHost(identity)) {
          updateProgress(identity.chatId, targetStableCount);
          automaticAttempts.delete(identity.chatId);
        }
      } finally {
        if (trace) {
          trace.elapsedMs ??= Math.max(0, Date.now() - trace.startedAt);
          if (trace.state === 'scanning') trace.state = signal.aborted ? 'paused' : 'failed';
        }
        if (operation === current) operation = null;
        notify();
      }
    })().catch(error => {
      if (signal.aborted || error?.code === 'QQJ_STORAGE_BUSY') {
        yielded = true;
        if (!disposed && inCurrentHost(identity)) setResult(identity, { autoPending: !isTT || autoEnabled() });
        return;
      }
      if (inCurrentHost(identity)) setResult(identity, { autoPending: error?.code === 'QQJ_STORAGE_ROOT_CHANGED', error });
      try { logger?.warn?.('[qianqianjie] 自动存储清理检查未完成', { code: error?.code ?? error?.name ?? 'QQJ_STORAGE_AUTO_FAILED' }); } catch { /* diagnostics only */ }
    }).finally(() => { automaticCheck = null; notify(); if (yielded) scheduleAutomatic(); });
  }
  // TT: wait for a quiet interval after streaming/activity bursts.
  // Do not poll. A hidden document is woken only by visibilitychange.
  const scheduleAutomatic = () => {
    if (!isTT) { void Promise.resolve().then(checkAutomatic); return; }
    if (disposed || documentRef?.hidden) return;
    lastWake = Date.now();
    if (idleTimer !== undefined) return;
    function onIdle() {
      idleTimer = undefined;
      if (disposed || documentRef?.hidden) return;
      const left = 1500 - Math.max(0, Date.now() - lastWake);
      if (left > 0) idleTimer = setTimeout(onIdle, left);
      else void checkAutomatic();
    }
    idleTimer = setTimeout(onIdle, 1500);
  };
  const activity = () => {
    if (operation?.kind === 'scanning' && operation.controller) {
      if (!hostMatches(operation.identity)) {
        operation.controller.abort(errorWith('QQJ_STORAGE_CHAT_CHANGED', '当前聊天已经变化，已停止旧聊天的存储统计。'));
      } else if (operation.automatic) {
        pauseAutomaticRead(operation, isTT ? scanPauseReason() : studioRewriteBusy() ? 'rewrite' : null);
      }
    }
    // Forwarded activity does not change our own operation. With the panel
    // closed there is no reason to rebuild its entire state on each event.
    notify(false); scheduleAutomatic();
  };
  const unsubscribers = [...new Set([memoryRuntime, ...activitySources])]
    .map(source => (source?.subscribeActivity ?? source?.subscribe)?.call(source, activity)).filter(Boolean);

  function setAutoEnabled(enabled) {
    const identity = capture();
    if (enabled === true && (!resultState.stats || resultState.chatId !== identity.chatId)) {
      throw errorWith('QQJ_STORAGE_AUTO_SCAN_REQUIRED', '请先刷新并查看当前聊天的存储统计，再开启自动清理。');
    }
    settings.update({ storageAutoCleanupEnabled: enabled === true });
    if (isTT && enabled !== true) pauseAutomaticRead(operation, 'disabled');
    if (enabled === true) updateProgress(identity.chatId, memoryRuntime.getActivityState()?.stableCount ?? 0);
    setResult(identity, { autoPending: false });
    return scopedState();
  }

  // TT 2.5.1 has no public sync-complete hook. Use lifecycle signals only;
  // no polling or chat identity is needed to verify two physical copies.
  const canCheckCopies = isTT && !!documentRef?.addEventListener;
  let duplicateTimer, running = false, queued = false, paused = false, retry = 0, lastRun = null;
  const stopCheck = () => {
    clearTimeout(duplicateTimer);
    duplicateTimer = undefined;
    if (running) paused = true;
  };
  const requestDuplicateCheck = () => {
    if (!canCheckCopies || disposed || documentRef.hidden || duplicateTimer !== undefined) return;
    if (running) { queued = true; return; }
    const cooldown = lastRun === null ? 0 : Math.min(60000, lastRun + 60000 - Date.now());
    duplicateTimer = setTimeout(checkCopies, Math.max(6000, cooldown, retry));
  };
  const visibility = () => {
    if (documentRef.hidden) {
      stopCheck();
      clearTimeout(idleTimer); idleTimer = undefined;
      stopPanelScan();
      pauseAutomaticRead(operation, 'hidden');
    } else {
      scheduleAutomatic();
      requestDuplicateCheck();
    }
  };
  if (canCheckCopies) documentRef.addEventListener('visibilitychange', visibility);
  async function checkCopies() {
    duplicateTimer = undefined;
    if (disposed || documentRef.hidden || running) return;
    const interrupted = new Error('TT 重复文件检查已暂停');
    const check = () => {
      if (disposed || paused || documentRef.hidden || !isEnabled() || operation || automaticCheck
        || automaticCleanupBusy() || isMaintenanceBusy()) throw interrupted;
    };
    running = true;
    paused = queued = false;
    try {
      if (!isEnabled()) return;
      check();
      const result = await client.maintenance('dedupe', { check });
      if (disposed) return;
      lastRun = Date.now();
      retry = 0;
      duplicateReport = Object.freeze(result);
      if (result.conflicts || result.skipped) logger?.warn?.('[qianqianjie] TT 重复文件存在差异或未能核验，已保留', result);
      notify();
    } catch (cause) {
      if (cause === interrupted) {
        if (!disposed && !documentRef.hidden && isEnabled() && retry < 48000) {
          retry = retry ? retry * 2 : 6000;
          queued = true;
        }
      } else if (!disposed) {
        duplicateReport = Object.freeze({ failed: true });
        logger?.warn?.('[qianqianjie] TT 重复文件检查未完成');
        notify();
      }
    } finally {
      running = false;
      if (queued && !disposed) requestDuplicateCheck();
    }
  }

  // Home usage is an observation, not a foreground task. Background jobs keep
  // their own operation slot and the backend yields the storage lock between reads.
  let readingUsage = false;
  async function maintenance(action, options = {}) {
    const home = ttHome();
    if (action === 'reset' && !home) throw errorWith('QQJ_STORAGE_HOME_REQUIRED', '请返回 TT 首页后再重置。');
    if (!['compact', 'scan', 'delete', 'reset'].includes(action) || (home && action === 'delete')) {
      throw errorWith('QQJ_STORAGE_CHAT_REQUIRED', '请先打开已有记忆的单人聊天并重新核对。');
    }
    const checkEnabled = () => {
      if (disposed || options.signal?.aborted || !isEnabled()) throw errorWith('QQJ_STORAGE_STOPPED', '操作已停止。');
    };
    if (readingUsage || operation?.kind === 'maintenance') throw errorWith('QQJ_STORAGE_BUSY', '请等当前任务结束后重试。');
    if (home && action === 'scan') {
      const check = () => {
        checkEnabled();
        if (!ttHome()) throw errorWith('QQJ_STORAGE_CHAT_CHANGED', '已离开首页，操作停止。');
      };
      check();
      readingUsage = true;
      try {
        const result = await client.maintenance('scan', { ...options, selected: [], current: null, check });
        check();
        return result;
      } finally { readingUsage = false; }
    }
    const checkAvailable = () => {
      checkEnabled();
      if (automaticCleanupBusy() || isMaintenanceBusy() || (action === 'reset' && trashGcCheck))
        throw errorWith('QQJ_STORAGE_BUSY', '请等当前任务结束后重试。');
    };
    if (operation) throw errorWith('QQJ_STORAGE_BUSY', '请等当前任务结束后重试。');
    checkAvailable();
    const identity = home ? null : capture();
    const current = { kind: 'maintenance', identity, home, promise: null };
    const check = () => {
      checkAvailable();
      if (!home) assertCurrent(identity);
      else if (!ttHome()) throw errorWith('QQJ_STORAGE_CHAT_CHANGED', '已离开首页，操作停止。');
    };
    current.promise = Promise.resolve().then(() => client.maintenance(action, { ...options, current: identity, check }))
      .then(result => {
        if (action === 'reset' && result.cleared > 0) {
          duplicateReport = trashGcProgress = reusableAutomaticSnapshot = null;
          trashGcCheckpointLoaded = true;
          trashGcCompletedAt = Date.now();
          trashGcState = { status: 'idle', scanned: 0, deleted: 0, failed: 0, error: null, automatic: false };
          automaticAttempts.clear();
          resultState = { status: 'idle', chatId: null, stats: null, lastResult: null, error: null, autoPending: false };
        }
        return result;
      })
      .finally(() => { if (operation === current) operation = null; notify(); scheduleAutomatic(); });
    operation = current; notify();
    return current.promise;
  }

  scheduleAutomatic();
  return Object.freeze({
    ...(isTT ? { maintenance, stopPanelScan,
      getAutomaticScanDiagnostic: () => scanTrace && ({ ...scanTrace,
        ...(scanTrace.state === 'scanning' ? { elapsedMs: Math.max(0, Date.now() - scanTrace.startedAt) } : {}) }),
    } : {}),
    ...(canCheckCopies ? { requestDuplicateCheck } : {}),
    ...(isTT ? { subscribeActivity(listener) {
      activitySubscribers.add(listener);
      return () => activitySubscribers.delete(listener);
    } } : {}),
    scan,
    cleanup,
    collectExpiredTrash() { return collectExpiredTrash({ automatic: false }); },
    setAutoEnabled,
    getActivityState: () => operation?.kind === 'trashGc'
      ? { busy: true, phase: 'trashGc', scanned: trashGcState.scanned, deleted: trashGcState.deleted }
      : { busy: Boolean(operation), phase: operationPhase(),
        ...(operation?.automatic && operationPhase() === 'scanning' ? { background: true } : {}) },
    hasStudioBlockingActivity: () => Boolean(operation && !operation.refreshing
      && (operation.kind === 'maintenance' || operation.kind === 'cleaning' || (operation.kind === 'scanning'
        && !(operation.automatic && operation.controller.signal.aborted)))),
    getState: scopedState,
    subscribe(listener) { if (typeof listener !== 'function') throw new TypeError('存储管理 listener 无效'); subscribers.add(listener); return () => subscribers.delete(listener); },
    dispose() {
      disposed = true;
      if (isTT) pauseAutomaticRead(operation, 'inactive');
      stopPanelScan();
      clearTimeout(idleTimer);
      activitySubscribers.clear();
      stopCheck();
      if (canCheckCopies) documentRef.removeEventListener?.('visibilitychange', visibility);
      for (const unsubscribe of unsubscribers) unsubscribe();
      subscribers.clear();
    },
  });
}
