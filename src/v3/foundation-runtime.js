import { isEstablishedPerson } from './entity-identity.js';
import { errorFields } from './error-diagnostic.js';
import { monotonic } from '../tt-timing.js';
import { ttDaily, scanTurn, recallTurn, seedOpeningCoverage } from '../tt-daily.js';
import { createActivitySignal } from '../plugin-activity.js';
import { preparedFloorBatchSizes, persistFloorBatches } from './prepared-floor-batches.js';
import { isUuid, newIdentityUuid, sha256 } from '../identity.js';
import { readHostState } from '../host-context.js';
import {
  FOUNDATION_CAPABILITIES,
  candidateSummary,
  createCheckpointInputFingerprints,
  createFloorRecord,
  deterministicUuid,
  foundationInputSnapshot,
  scanAssistantCandidates,
  selectAssistantMessage,
  selectUserStabilityAnchor, sentUserAnchorsAssistant,
} from './foundation-domain.js';
import {
  validateFoundationCheckpoint,
  validateFoundationFloor,
  validateFoundationGraph,
  validateFoundationIndex,
  validateFoundationRoot,
  validateFoundationRun,
  sameFoundationRecordContent,
  sameReachableRoot, matchesFoundationVersion,
  V3_INDEX_LAYOUT_FLOOR_ORDER,
} from './foundation-schema.js';
import { publicErrorMessage } from '../public-error.js';
import { collectFloorMemoryEntityIds, collectStateDeltaEntityIds, memorySourceFloorIds, projectEntityFloorBounds, validateMemoryGraph } from './memory-schema.js';
import { filterReachableDeltas, replayCurrentState, reusableCurrentState } from './cse-engine.js';
import { validateCseGraph } from './cse-schema.js';
import { diagnosticsWithRealtimeOrigin, realtimeOriginFromReachable, pendingMemoryTailFloorId } from './memory-coverage.js';
import { matchFloorCandidates, preserveAggregateGaps, unregisteredTailCandidates } from './floor-binding.js';
import { planExcludedFloorRecovery } from './excluded-floor-recovery.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';
import { clearExactMessageFloorAnchor, inspectMessageFloorAnchor, messageFloorAnchorCandidateSnapshot, MESSAGE_FLOOR_ANCHOR_KEY, persistMessageMemoryExclusion, persistMessageFloorAnchors, readTargetChat, snapshotChatCoreAndQqjData, sameChatCoreAndQqjDataSnapshot } from './message-floor-anchor.js';
import { captureTargetChatDescriptor } from './host-adapter.js';
import { migrationPartition, partitionScannedCandidates } from './migration-prefix.js';
import { LONG_LIST_SIZE, RECORD_BATCH_SIZE, yieldToHost } from './record-batches.js';
import { isStudioRewriteEvent, isStudioSavedRewrite, isStudioStoppedRewrite } from './studio-message.js';

const EVENTS = Object.freeze([
  'CHAT_CHANGED', 'CHAT_RENAMED', 'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_EDITED',
  'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MORE_MESSAGES_LOADED',
]);
const PREPARED_WRITE_CONCURRENCY = 4;
const emptyIndexManifest = () => ({ floor: [], entity: [], event: [], claim: [], knowledge: [], episode: [], thread: [], state: [], anchor: [], reverseRef: [] });
const hash = async value => `sha256:${await sha256(JSON.stringify(value))}`;
const timestamp = value => {
  const result = typeof value === 'string' ? value : value?.toISOString?.();
  if (!result || !Number.isFinite(Date.parse(result))) throw new TypeError('V3_RUNTIME_TIME_INVALID');
  return result;
};
const clone = value => structuredClone(value);
const sameLocator = (left, right) => left?.messageIndex === right?.messageIndex
  && left?.swipeId === right?.swipeId
  && left?.selectedSwipeIndex === right?.selectedSwipeIndex;

function orphanTailAnchorRepair(value, candidates, bindings) {
  const floors = value?.floors ?? [];
  const issue = bindings?.issue;
  if (!value?.root || floors.length === 0 || issue?.code !== 'markerConflict' || issue.markerStatus !== 'valid'
    || issue.candidateIndex !== floors.length) return null;
  const candidate = candidates[issue.candidateIndex];
  const anchor = candidate?.messageAnchor?.anchor;
  if (!anchor || value.root.chatId !== anchor.chatId || floors.some(floor => floor.id === anchor.floorId)) return null;
  const sameOrphan = candidates.filter(item => item?.messageAnchor?.status === 'valid'
    && item.messageAnchor.anchor.chatId === anchor.chatId && item.messageAnchor.anchor.floorId === anchor.floorId);
  if (sameOrphan.length !== 1) return null;
  const withoutOrphan = candidates.map((item, index) => index === issue.candidateIndex
    ? Object.freeze({ ...item, messageAnchor: Object.freeze({ status: 'none', anchor: null }) }) : item);
  const repaired = matchFloorCandidates(floors, withoutOrphan);
  if (repaired.issue || repaired.unmatchedFloorIndexes.length || repaired.matches.length !== floors.length) return null;
  for (let index = 0; index < floors.length; index += 1) {
    const match = repaired.candidateMatches.get(index);
    const exactMarker = match?.kind === 'marker' && match.markerStatus === 'valid'
      && match.candidate?.messageAnchor?.anchor?.chatId === value.root.chatId
      && match.candidate.messageAnchor.anchor.floorId === match.floor?.id;
    const fingerprintsMatch = match?.rawFingerprintMatches && match?.canonicalFingerprintMatches;
    if (!match || match.floorIndex !== index || match.candidateIndex !== index || !match.locatorMatches
      || (!exactMarker && (!match.sanitizerFingerprintMatches || !fingerprintsMatch))) return null;
  }
  if ([...repaired.candidateMatches.keys()].some(index => index >= floors.length)) return null;
  return Object.freeze({ mode: 'appendTail', chatId: anchor.chatId, floorId: anchor.floorId,
    assistantSeq: candidate.assistantSeq, messageIndex: candidate.hostLocator.messageIndex });
}

function exactOrphanMarkerRepair(value, candidates, bindings, stableCount) {
  const floors = value?.floors ?? [];
  const issue = bindings?.issue;
  const index = floors.length - 1;
  if (!value?.root || index < 0 || issue?.code !== 'markerConflict' || issue.markerStatus !== 'valid'
    || issue.candidateIndex !== index || stableCount <= index) return null;
  const candidate = candidates[index];
  const anchor = candidate?.messageAnchor?.anchor;
  const prior = floors[index];
  if (!anchor || value.root.chatId !== anchor.chatId || floors.some(floor => floor.id === anchor.floorId)
    || candidate?.assistantSeq !== prior.assistantSeq
    || candidate?.hostLocator?.messageIndex !== prior.hostLocator?.messageIndex) return null;
  const sameOrphan = candidates.filter(item => item?.messageAnchor?.status === 'valid'
    && item.messageAnchor.anchor.chatId === anchor.chatId && item.messageAnchor.anchor.floorId === anchor.floorId);
  if (sameOrphan.length !== 1) return null;
  const withoutOrphan = candidates.map((item, candidateIndex) => candidateIndex === index
    ? Object.freeze({ ...item, messageAnchor: Object.freeze({ status: 'none', anchor: null }) }) : item);
  const aligned = matchFloorCandidates(floors, withoutOrphan);
  if (aligned.issue || aligned.matches.length !== floors.length - 1
    || aligned.unmatchedFloorIndexes.length !== 1 || aligned.unmatchedFloorIndexes[0] !== index
    || !aligned.unmatchedCandidateIndexes.includes(index)) return null;
  for (let floorIndex = 0; floorIndex < index; floorIndex += 1) {
    const match = aligned.candidateMatches.get(floorIndex);
    const exactMarker = match?.kind === 'marker' && match.markerStatus === 'valid'
      && match.candidate?.messageAnchor?.anchor?.chatId === value.root.chatId
      && match.candidate.messageAnchor.anchor.floorId === match.floor?.id;
    if (!match || match.floorIndex !== floorIndex || match.candidateIndex !== floorIndex || !match.locatorMatches
      || (!exactMarker && (!match.rawFingerprintMatches || !match.canonicalFingerprintMatches))) return null;
  }
  if (aligned.unmatchedCandidateIndexes.some(candidateIndex => candidateIndex < floors.length && candidateIndex !== index)) return null;
  const targetFloorId = prior.id;
  if (migrationPartition(value).isFrozenFloor(targetFloorId)) return null;
  if ((value.floorMemories ?? []).some(memory => memorySourceFloorIds(memory).includes(targetFloorId))) return null;
  const stateUsesTarget = state => {
    if (!state || typeof state !== 'object') return false;
    if (state.headFloorId === targetFloorId || state.floorId === targetFloorId || state.sourceFloorId === targetFloorId
      || state.baselineSourceFloorId === targetFloorId) return true;
    return Object.values(state).some(item => Array.isArray(item)
      ? item.some(stateUsesTarget)
      : item && typeof item === 'object' && stateUsesTarget(item));
  };
  if ((value.stateDeltas ?? []).some(delta => delta.floorId === targetFloorId || stateUsesTarget(delta))) return null;
  if (value.run?.diagnostics?.floorProvenance?.[targetFloorId]) return null;
  if ((value.currentStates ?? []).some(stateUsesTarget)) return null;
  const evidenceUsesTarget = item => (item?.evidenceRefs ?? []).some(ref => ref?.floorId === targetFloorId);
  if ((value.entities ?? []).some(entity => entity.firstSeenFloorId === targetFloorId || entity.lastSeenFloorId === targetFloorId
    || evidenceUsesTarget(entity) || (entity.mergeEvidenceRefs ?? []).some(ref => ref?.floorId === targetFloorId)
    || (entity.aliases ?? []).some(alias => evidenceUsesTarget(alias)))) return null;
  return Object.freeze({ mode: 'replaceLastFloor', chatId: anchor.chatId, floorId: anchor.floorId,
    priorFloorId: prior.id, assistantSeq: candidate.assistantSeq, messageIndex: candidate.hostLocator.messageIndex });
}

function normalizedIdentity(contextProvider) {
  const raw = contextProvider();
  const state = readHostState(raw);
  if (state?.ok !== true || !isUuid(state.chatId)) throw new Error('当前聊天身份尚未准备好，请稍候。');
  return Object.freeze({
    hostChatId: state.hostChatId,
    chatId: state.chatId,
    characterLocator: state.characterAvatar,
    personaLocator: state.personaAvatar,
  });
}

function commonRecord({ recordType, id, chatId, narrativeGeneration, now, recordStatus = 'staged', supersedes = null }) {
  return { schemaVersion: 3, recordType, id, chatId, narrativeGeneration, createdAt: now, updatedAt: now, recordStatus, supersedes };
}

export async function projectFoundationPrefix({ source, floors, excludedFloorIds = new Set(), chatId, narrativeGeneration, now, currentStateId, previousCurrentStateId = null }) {
  const floorIdSet = new Set(floors.map(floor => floor.id));
  const sourceFloorOrder = new Map((source.floors ?? []).map((floor, index) => [floor.id, index]));
  const brokenAggregateOrder = (source.floorMemories ?? [])
    .filter(memory => memorySourceFloorIds(memory).length > 1 && (!memorySourceFloorIds(memory).every(floorId => floorIdSet.has(floorId))
      || memorySourceFloorIds(memory).some(floorId => excludedFloorIds.has(floorId))))
    .reduce((earliest, memory) => Math.min(earliest, sourceFloorOrder.get(memory.floorId) ?? Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
  const floorMemories = (source.floorMemories ?? []).filter(memory => memorySourceFloorIds(memory).every(floorId => floorIdSet.has(floorId) && !excludedFloorIds.has(floorId))
    && (memorySourceFloorIds(memory).length === 1 || (sourceFloorOrder.get(memory.floorId) ?? Number.POSITIVE_INFINITY) < brokenAggregateOrder));
  const survivingDeltas = (source.stateDeltas ?? []).filter(delta => floorIdSet.has(delta.floorId) && !excludedFloorIds.has(delta.floorId)
    && (sourceFloorOrder.get(delta.floorId) ?? Number.POSITIVE_INFINITY) < brokenAggregateOrder);
  let stateDeltas = filterReachableDeltas({ floors, floorMemories, stateDeltas: survivingDeltas });
  const referencedEntityIds = new Set();
  floorMemories.forEach(memory => collectFloorMemoryEntityIds(memory).forEach(id => referencedEntityIds.add(id)));
  stateDeltas.forEach(delta => collectStateDeltaEntityIds(delta).forEach(id => referencedEntityIds.add(id)));
  if (source.baseline) { referencedEntityIds.add(source.baseline.userPersona.entityId); referencedEntityIds.add(source.baseline.characterCard.entityId); }
  const entities = projectEntityFloorBounds((source.entities ?? []).filter(entity => isEstablishedPerson(entity) || referencedEntityIds.has(entity.id)
    || (entity.firstSeenFloorId && floorIdSet.has(entity.firstSeenFloorId) && !excludedFloorIds.has(entity.firstSeenFloorId))), floors, floorMemories, stateDeltas);
  const entityIds = new Set(entities.map(entity => entity.id));
  const baseline = source.baseline && entityIds.has(source.baseline.userPersona.entityId) && entityIds.has(source.baseline.characterCard.entityId) ? source.baseline : null;
  if (!baseline) stateDeltas = [];
  const memoryReady = floorMemories.some(memory => memory.recordStatus === 'active');
  const cseReady = memoryReady && floorMemories.filter(memory => memory.recordStatus === 'active').every(memory => stateDeltas.some(delta => delta.floorId === memory.floorId));
  const capabilities = { ...FOUNDATION_CAPABILITIES, memoryReady, cseReady };
  const currentState = baseline ? await replayCurrentState({ chatId, narrativeGeneration, baselineId: baseline.id, floors, floorMemories, stateDeltas, now, id: currentStateId, previousId: previousCurrentStateId }) : null;
  return Object.freeze({ floorMemories, stateDeltas, entities, baseline, currentState, capabilities });
}

// 两条封存记录共享一次批写。根仍在逐项确认、回读校验后单独提交。
export async function persistRunCheckpoint(store, run, checkpoint, signal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const records = [run, checkpoint];
  const results = store.putRecords ? await store.putRecords(records, { signal, serialBudget: true }) : null;
  for (const [index, record] of records.entries()) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const result = store.putRecords ? results?.[index] : await store.putRecord(record, { signal });
    if (!['saved', 'reused'].includes(result?.status)) return { recordType: record.recordType, status: result?.status ?? results?.status ?? 'failed' };
  }
  return null;
}

export async function buildFoundationIndexes({ chatId, narrativeGeneration, checkpointId, floors, candidates = [], existingIndexes = [], now }) {
  const records = [];
  const add = async (kind, shard, entries) => {
    if (!entries.length) return;
    const existing = existingIndexes.find(index => index?.chatId === chatId
      && index?.narrativeGeneration === narrativeGeneration
      && index?.kind === kind && index?.shard === shard
      && JSON.stringify(index.entries) === JSON.stringify(entries));
    if (existing) {
      records.push(existing);
      return;
    }
    records.push(validateFoundationIndex({
      ...commonRecord({ recordType: 'index', id: await deterministicUuid(['index', checkpointId, kind, shard, entries]), chatId, narrativeGeneration, now }),
      kind, shard, sourceCheckpointId: checkpointId, entries, entryCount: entries.length,
      contentFingerprint: await hash([kind, shard, entries]),
    }, { expectedChatId: chatId }));
  };
  for (let offset = 0; offset < floors.length; offset += 128) {
    const floorChunk = floors.slice(offset, offset + 128);
    await add('floorOrder', String(Math.floor(offset / 128)), floorChunk.map((floor, index) => {
      const locator = candidates[offset + index]?.hostLocator ?? floor.hostLocator;
      return { key: String(offset + index + 1), refs: [{ recordType: 'floor', recordId: floor.id, itemId: JSON.stringify(locator) }] };
    }));
  }
  return records;
}

export function validatePreparedFoundation(records) {
  return records?.floorMemories || records?.entities ? validateMemoryGraph(records) : validateFoundationGraph(records);
}

function activeFloorViews(floors, candidates) {
  return floors.map((floor, index) => {
    const candidate = candidates[index];
    if (!candidate) return floor;
    return { ...floor, assistantSeq: candidate.assistantSeq ?? floor.assistantSeq, predecessorFloorId: floors[index - 1]?.id ?? null, hostLocator: { ...candidate.hostLocator } };
  });
}
function restoreActiveFloorViews(floors, indexes) {
  const locators = new Map();
  const sequences = new Map();
  for (const index of indexes ?? []) {
    for (const entry of index.entries ?? []) {
      for (const ref of entry.refs ?? []) {
        if (ref.recordType !== 'floor') continue;
        if (index.kind === 'floorOrder' && typeof ref.itemId === 'string') {
          try { locators.set(ref.recordId, JSON.parse(ref.itemId)); sequences.set(ref.recordId, Number(entry.key)); } catch { /* validated graph will reject malformed routing */ }
        }
      }
    }
  }
  const ordered = [...floors].sort((left, right) => (sequences.get(left.id) ?? left.assistantSeq) - (sequences.get(right.id) ?? right.assistantSeq));
  return ordered.map((floor, index) => ({
    ...floor,
    assistantSeq: sequences.get(floor.id) ?? index + 1,
    predecessorFloorId: ordered[index - 1]?.id ?? null,
    hostLocator: locators.has(floor.id) ? { ...locators.get(floor.id) } : floor.hostLocator,
  }));
}
function runSummary(run, result = null) {
  if (!run) return null;
  return Object.freeze({ id: run.id, mode: run.mode, phase: run.phase, ...(result ? { result } : {}) });
}
function statusError(status, message = '聊天记忆操作失败。请到“记忆管理”页点击“复制状态诊断”反馈。') {
  return Object.assign(new Error(message), { code: `V3_${String(status).toUpperCase()}`, operationStatus: status });
}

// Keep the 50-candidate boundary and share the foreground queue policy.
function openingScanOptions(ttOpen, signal) {
  if (!ttOpen || !ttDaily()) return { ttOpen };
  const turn = globalThis.document?.hidden===false && typeof globalThis.scheduler?.postTask==='function'
    ? recallTurn(undefined,true) : scanTurn();
  const checkCurrent = () => {
    if (signal.aborted) throw signal.reason ?? statusError('stale');
  };
  return { ttOpen, async yieldControl() {
    checkCurrent();
    await turn();
    checkCurrent();
  } };
}

export function createFoundationRuntime({
  hostAdapter,
  store,
  contextProvider = () => hostAdapter.getContext(),
  prepareSession = null,
  deferChatChangeRefreshUntilPrepared = false,
  isEnabled = true,
  sanitizerOptions = () => ({}),
  scanCandidates = scanAssistantCandidates,
  now = () => new Date(),
  newUuid = newIdentityUuid,
  logger = console,
  fetchImpl = globalThis.fetch,
  hasTimeFloorReference = null,
  targetChatIo = null,
  targetRecoveryLeaf = false,
} = {}) {
  if (typeof hostAdapter?.snapshot !== 'function') throw new TypeError('V3 runtime HostAdapter 无效');
  if (!store || ['readReachable', 'readRecord', 'putRecord', 'replaceRecord', 'settleRun', 'commitRoot', 'invalidate', 'recordKey'].some(name => typeof store[name] !== 'function')) throw new TypeError('V3 runtime store 无效');
  if (prepareSession !== null && typeof prepareSession !== 'function') throw new TypeError('V3 runtime prepareSession 无效');
  if (hasTimeFloorReference !== null && typeof hasTimeFloorReference !== 'function') throw new TypeError('V3 runtime time reference reader 无效');
  if (typeof scanCandidates !== 'function') throw new TypeError('V3 runtime candidate scanner 无效');
  let sessionEpoch = 0;
  let cache = null;
  let pending = null;
  let unregisteredCandidates = Object.freeze([]);
  let contentIssues = Object.freeze([]);
  let contentIssuesChatId = null;
  let consecutiveAssistantConfirmation = null;
  let projectedChatId = null;
  let activeOperation = null;
  let scheduled = null;
  let inspectionScheduled = null;
  let inspectionController = null;
  let targetRecoveryActivity = null;
  const activity = createActivitySignal(() => ({ busy: Boolean(activeOperation || inspectionScheduled || targetRecoveryActivity), phase: activeOperation?.phase ?? targetRecoveryActivity?.phase ?? (inspectionScheduled ? 'inspecting' : null),
    ...((activeOperation?.phase ?? targetRecoveryActivity?.phase) === 'checkingIndexes' && Number.isSafeInteger(activeOperation?.targetMessageIndex ?? targetRecoveryActivity?.messageIndex)
      ? { messageIndex: activeOperation?.targetMessageIndex ?? targetRecoveryActivity?.messageIndex } : {}) }));
  let dirtyReason = null;
  let dirtyStableThrough = null;
  let dirtyTailDeletion = null;
  const requestConfirmations = new Map();
  let bound = false;
  let lastRun = null;
  let lastError = null;
  let lastErrorDiagnostic = null;
  function clearError() {
    lastError = null;
    lastErrorDiagnostic = null;
  }
  let reviewReason = null;
  let bindingIssues = Object.freeze([]);
  let excludedFloorRecovery = null;
  let exclusionRecoveryPromise = null;
  let unreachableCount = 0;
  let metrics = Object.freeze({});
  let emptyRealtimeObservation = null;
  let inspectedStableCount = 0;
  const subscribers = new Set();
  const migrationInputWitnesses = new WeakMap();
  const candidateContentIssues = new WeakMap();

  async function scanHostCandidates(chat, chatId, options = {}) {
    const begin = options.ttOpen && monotonic();
    const issues = [];
    const excludedIds = new Set((cache?.checkpoint?.inputFingerprints ?? []).filter(item => item.memoryExcluded === true).map(item => item.floorId));
    const anchoredIds = new Set(excludedIds.size ? (chat ?? []).map(message => inspectMessageFloorAnchor(message, chatId)).filter(item => item.status === 'valid').map(item => item.anchor.floorId) : []);
    const excludedEmptyMessageIndexes = new Set((cache?.floors ?? []).filter(floor => excludedIds.has(floor.id) && !anchoredIds.has(floor.id))
      .map(floor => floor.hostLocator.messageIndex));
    const scanned = await scanCandidates(chat, { sanitizerOptions: sanitizerOptions(), chatId, excludedEmptyMessageIndexes, ...options, onContentIssue: issue => issues.push(issue) });
    options.ttOpen?.stage?.('candidateScanMs', begin);
    candidateContentIssues.set(scanned, Object.freeze(issues));
    return scanned;
  }

  function projectGraphCandidates(chat, chatId, scanned) {
    if (cache?.root?.chatId !== chatId) return scanned;
    const prepared = partitionScannedCandidates(cache, chat, chatId, scanned);
    const candidates = preserveAggregateGaps(cache, prepared.all);
    candidateContentIssues.set(candidates, candidateContentIssues.get(scanned));
    if (prepared.all !== scanned) migrationInputWitnesses.set(candidates, Object.freeze({
      descriptorId: prepared.descriptorId ?? cache?.migrationDescriptor?.id ?? null,
      aliasWitnesses: prepared.aliasWitnesses,
    }));
    return candidates;
  }

  async function scanGraphCandidates(chat, chatId, options = {}) {
    return projectGraphCandidates(chat, chatId, await scanHostCandidates(chat, chatId, options));
  }

  async function inputSnapshotForCandidates(candidates, stableCount) {
    const migration = migrationInputWitnesses.get(candidates);
    if (!migration) return foundationInputSnapshot(candidates, stableCount);
    const realCandidates = candidates.filter(candidate => candidate?.archiveCandidate !== true);
    const realStableCount = candidates.slice(0, stableCount).filter(candidate => candidate?.archiveCandidate !== true).length;
    const base = await foundationInputSnapshot(realCandidates, realStableCount);
    const witness = { descriptorId: migration.descriptorId, aliasWitnesses: migration.aliasWitnesses };
    return Object.freeze({
      payload: Object.freeze({ ...base.payload, migration: Object.freeze(witness) }),
      fingerprint: await hash(JSON.stringify({ fingerprint: base.fingerprint, ...witness })),
    });
  }

  const enabled = () => {
    try { return (typeof isEnabled === 'function' ? isEnabled() : isEnabled) === true; }
    catch { return false; }
  };
  const state = status => Object.freeze({
    status,
    pluginEnabled: enabled(),
    compatibilityMode: (() => { try { return hostAdapter.snapshot().mode; } catch { return 'standard'; } })(),
    hostSource: (() => { try { return hostAdapter.snapshot().source; } catch { return null; } })(),
    chatId: cache?.root?.chatId ?? activeOperation?.chatId ?? null,
    foundationStatus: cache?.root?.status ?? 'uninitialized',
    stableCount: cache?.floors?.length ?? 0,
    stableBoundary: cache?.root?.stableBoundary ?? { assistantSeq: 0, floorId: null, canonicalFingerprint: null },
    pending: candidateSummary(pending),
    unregisteredCandidates,
    contentIssues,
    contentIssuesChatId,
    consecutiveAssistantConfirmation, excludedFloorRecovery,
    headCheckpointId: cache?.root?.headCheckpointId ?? null,
    activeRun: activeOperation ? { id: activeOperation.id, phase: activeOperation.phase, reason: activeOperation.reason } : null,
    lastRun, lastError, lastErrorDiagnostic, reviewReason: status === 'needsReview' ? reviewReason : null, bindingIssues, unreachableCount, sessionEpoch, metrics,
    inspectedStableCount,
    canInitialize: !cache?.root && inspectedStableCount > 0,
  });
  let publicState = state(enabled() ? 'idle' : 'disabled');
  const publish = status => {
    publicState = state(status);
    activity.notifyActivity();
    for (const listener of subscribers) {
      try { listener(publicState); } catch { /* read-only completion listeners are isolated */ }
    }
    return publicState;
  };
  const publishOperation = (operation, status) => operation?.epoch === sessionEpoch ? publish(status) : publicState;

  function capture() {
    const identity = normalizedIdentity(contextProvider);
    const host = hostAdapter.snapshot();
    if (host.chatId && identity.hostChatId && host.chatId !== identity.hostChatId) throw new Error('宿主聊天身份正在切换');
    return { identity, host };
  }
  function captureRecoveryTarget() {
    const captured = capture();
    const target = captureTargetChatDescriptor(captured.host, captured.identity);
    const currentMetadata = captured.host.context?.chatMetadata ?? {};
    const chatMetadata = {};
    if (currentMetadata.integrity !== undefined) chatMetadata.integrity = currentMetadata.integrity;
    if (currentMetadata.qianqianjie !== undefined) chatMetadata.qianqianjie = structuredClone(currentMetadata.qianqianjie);
    const context = Object.freeze({
      chatMetadata,
      groupId: null,
      characterId: 0,
      characters: [{ name: target.characterName, avatar: target.avatarUrl }],
      name2: target.characterName,
      characterAvatar: target.avatarUrl,
      getRequestHeaders: () => target.requestHeaders,
    });
    const host = Object.freeze({
      chatId: captured.host.chatId,
      chat: Array.isArray(captured.host.chat) ? captured.host.chat.slice() : captured.host.chat,
      context,
      source: captured.host.source,
      mode: captured.host.mode,
      capabilities: captured.host.capabilities,
    });
    return Object.freeze({
      identity: captured.identity,
      host,
      target,
      sanitizerOptions: Object.freeze({ ...sanitizerOptions() }),
      source: host.source,
    });
  }
  function current(operation) {
    if (!enabled()) return 'disabled';
    if (operation.epoch !== sessionEpoch || operation.controller.signal.aborted) return 'stale';
    if (!operation.chatId) return 'current';
    try { return capture().identity.chatId === operation.chatId ? 'current' : 'stale'; }
    catch { return 'stale'; }
  }
  function invalidate() {
    sessionEpoch += 1;
    clearError();
    activeOperation?.controller.abort();
    inspectionController?.abort();
    inspectionController = null;
    activeOperation = null;
    scheduled = null;
    inspectionScheduled = null;
    targetRecoveryActivity = null;
    dirtyReason = null;
    dirtyStableThrough = null;
    dirtyTailDeletion = null;
    cache = null;
    pending = null;
    unregisteredCandidates = Object.freeze([]);
    contentIssues = Object.freeze([]);
    contentIssuesChatId = null;
    consecutiveAssistantConfirmation = null;
    projectedChatId = null;
    inspectedStableCount = 0;
    emptyRealtimeObservation = null;
    reviewReason = null;
    bindingIssues = Object.freeze([]);
    excludedFloorRecovery = null;
    exclusionRecoveryPromise = null;
    requestConfirmations.clear();
    store.invalidate();
    publish(enabled() ? 'idle' : 'disabled');
  }
  async function load(operation, { verifyRoot = false } = {}) {
    if (cache && !verifyRoot) return cache;
    if (cache && cache.status !== 'needsReseal' && !lastError && cache.root && typeof store.readRoot === 'function') {
      operation.step = 'readRoot';
      const rootResult = await store.readRoot();
      if (current(operation) !== 'current') return null;
      if (sameReachableRoot(cache, rootResult)) return cache;
    }
    operation.step = 'readReachable';
    let loaded = await store.readReachable({ mode: 'runtime' });
    if (current(operation) !== 'current') return null;
    if (loaded.status === 'uninitialized') {
      cache = { root: null, rootRevision: 0, checkpoint: null, run: null, floors: [], floorMemories: [], entities: [], indexes: [] };
      return cache;
    }
    if (!['ready', 'needsReseal'].includes(loaded.status)) return null;
    if (loaded.run?.phase === 'committing'
      && loaded.root?.headCheckpointId === loaded.checkpoint?.id
      && loaded.checkpoint?.runId === loaded.run.id) {
      operation.step = 'recoverCommit';
      const completed = validateFoundationRun({
        ...loaded.run,
        phase: 'completed',
        updatedAt: timestamp(now()),
      }, { expectedChatId: loaded.root.chatId });
      let settled = await store.replaceRecord(completed, loaded.runRevision, { signal: operation.controller.signal });
      if (settled.status === 'conflict') {
        const winner = await store.readRecord('run', loaded.run.id);
        const sameActiveRun = winner.status === 'ready'
          && winner.data.id === loaded.run.id
          && winner.data.narrativeGeneration === loaded.checkpoint.narrativeGeneration
          && winner.data.inputSnapshotFingerprint === loaded.checkpoint.sourceSnapshotFingerprint;
        if (sameActiveRun && winner.data.phase === 'completed') settled = { ...winner, status: 'reused' };
        else if (sameActiveRun && winner.data.phase === 'committing') {
          settled = await store.replaceRecord(completed, winner.revision, { signal: operation.controller.signal });
        }
      }
      if (!['saved', 'reused'].includes(settled.status)) throw statusError(settled.status, '继续保存聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
      loaded = { ...loaded, run: settled.data ?? completed, runRevision: settled.revision };
    }
    operation.step = 'restoreProjection';
    const orderedFloors = [...loaded.floors].sort((left, right) => left.assistantSeq - right.assistantSeq);
    cache = { ...loaded, floors: restoreActiveFloorViews(orderedFloors, loaded.indexes) };
    lastRun = runSummary(loaded.run, 'recovered');
    return cache;
  }
  const manualConfirmationMatches = (candidate, evidence) => evidence?.assistantSeq === candidate?.assistantSeq
    && evidence?.messageIndex === candidate?.hostLocator?.messageIndex
    && evidence?.swipeId === (candidate?.hostLocator?.swipeId ?? null)
    && evidence?.selectedSwipeIndex === (candidate?.hostLocator?.selectedSwipeIndex ?? null)
    && evidence?.rawFingerprint === candidate?.rawFingerprint
    && evidence?.canonicalFingerprint === candidate?.canonicalFingerprint
    && evidence?.sanitizerFingerprint === candidate?.sanitizerFingerprint;
  const confirmationEvidence = (candidate, confirmationRequired) => Object.freeze({
    assistantSeq: candidate.assistantSeq,
    messageIndex: candidate.hostLocator.messageIndex,
    swipeId: candidate.hostLocator.swipeId ?? null,
    selectedSwipeIndex: candidate.hostLocator.selectedSwipeIndex ?? null,
    rawFingerprint: candidate.rawFingerprint,
    canonicalFingerprint: candidate.canonicalFingerprint,
    sanitizerFingerprint: candidate.sanitizerFingerprint,
    confirmationRequired,
  });
  const confirmationScopeFor = (candidates, floors, stableCount, preparedBindings = null) => {
    if (!projectedChatId || stableCount >= candidates.length) return null;
    const bindings = preparedBindings ?? matchFloorCandidates(floors ?? [], candidates);
    const tail = new Set(unregisteredTailCandidates(floors ?? [], candidates, bindings));
    const last = candidates.at(-1);
    const end = last?.stabilityProof?.kind === 'nextUser' ? candidates.length : candidates.length - 1;
    if (end <= stableCount) return null;
    const selected = candidates.slice(stableCount, end).filter(candidate => candidate?.memoryExcluded !== true && tail.has(candidate));
    if (selected.some(candidate => candidate?.messageAnchor?.status !== 'none')) return null;
    const items = selected.map(candidate => confirmationEvidence(candidate, candidate.stabilityProof?.kind !== 'nextUser'));
    if (!items.some(item => item.confirmationRequired)) return null;
    return Object.freeze({ chatId: projectedChatId, candidates: Object.freeze(items) });
  };
  const sameConfirmationScope = (left, right) => Boolean(left && right
    && left.chatId === right.chatId
    && left.candidates?.length === right.candidates?.length
    && left.candidates.every((item, index) => item.confirmationRequired === right.candidates[index]?.confirmationRequired
      && manualConfirmationMatches({ assistantSeq: right.candidates[index]?.assistantSeq,
        hostLocator: { messageIndex: right.candidates[index]?.messageIndex, swipeId: right.candidates[index]?.swipeId, selectedSwipeIndex: right.candidates[index]?.selectedSwipeIndex },
        rawFingerprint: right.candidates[index]?.rawFingerprint, canonicalFingerprint: right.candidates[index]?.canonicalFingerprint,
        sanitizerFingerprint: right.candidates[index]?.sanitizerFingerprint }, item)));
  function stableCountFor(candidates, floors, stableThrough = null, manualConfirmation = null, preparedBindings = null) {
    if (stableThrough) {
      const boundaryIndex = candidates.findIndex(candidate => candidate.assistantSeq === stableThrough.assistantSeq
        && candidate.hostLocator.messageIndex === stableThrough.messageIndex
        && candidate.canonicalFingerprint === stableThrough.canonicalFingerprint);
      const trustedPrefix = boundaryIndex >= 0 && floors.length <= boundaryIndex + 1
        && candidates[boundaryIndex]?.stabilityProof?.kind === 'nextUser'
        && floors.every((floor, index) => floor.content.canonicalFingerprint === candidates[index]?.canonicalFingerprint);
      if (trustedPrefix) return boundaryIndex + 1;
      throw statusError('stale', '提前稳定边界已变化，本次操作不再提交。');
    }
    const bindings = preparedBindings ?? matchFloorCandidates(floors, candidates);
    let savedFloorIds;
    const rejected = new Set(bindings.issues.map(issue => issue.candidateIndex));
    const lastMatchedIndex = bindings.matches.at(-1)?.candidateIndex ?? -1;
    let count = 0;
    while (candidates[count]) {
      const marker = candidates[count].messageAnchor;
      const match = bindings.candidateMatches.get(count);
      const matchedFloor = match?.floor ?? null;
      // Unknown earlier sources are isolated, so they cannot block a confirmed later floor.
      if (!match && (marker?.status !== 'none' || rejected.has(count) || count < lastMatchedIndex)) { count += 1; continue; }
      const unconfirmedManualTail = count === candidates.length - 1 && !candidates[count]?.stabilityProof;
      const manuallySaved = matchedFloor?.stability?.stabilizedBy === 'manual'
        && !unconfirmedManualTail
        && match.rawFingerprintMatches && match.canonicalFingerprintMatches && match.sanitizerFingerprintMatches;
      // A next-user proof already stabilizes this candidate. Only a live,
      // unmarked reply without that proof can require the aggregate source set.
      const needsSaved = matchedFloor && candidates[count].stabilityProof?.kind !== 'nextUser'
        && candidates[count].archiveCandidate !== true && marker?.status !== 'valid' && !manuallySaved;
      if (needsSaved) savedFloorIds ??= new Set((cache?.floorMemories ?? []).filter(memory => memory.recordStatus === 'active').flatMap(memorySourceFloorIds));
      const permanentlySaved = Boolean(matchedFloor && (candidates[count].archiveCandidate === true || marker?.status === 'valid'
        || manuallySaved || savedFloorIds?.has(matchedFloor.id)));
      const requestConfirmed = marker?.status === 'none' && matchedFloor
        && requestConfirmations.has(matchedFloor.id);
      const manuallyConfirmed = Array.isArray(manualConfirmation)
        && manualConfirmation.some(evidence => evidence.confirmationRequired === true && manualConfirmationMatches(candidates[count], evidence));
      if (candidates[count].memoryExcluded === true) {
        count += 1;
        continue;
      }
      if (candidates[count].stabilityProof?.kind !== 'nextUser' && !permanentlySaved && !requestConfirmed && !manuallyConfirmed) break;
      count += 1;
      if (Array.isArray(manualConfirmation) && manualConfirmation.length
        && manualConfirmationMatches(candidates[count - 1], manualConfirmation.at(-1))
        && candidates[count]?.memoryExcluded !== true) break;
    }
    return count;
  }
  async function findOrphanAnchorRepair(value, candidates, bindings, { stableThrough = null, manualConfirmation = null } = {}) {
    const tailRepair = orphanTailAnchorRepair(value, candidates, bindings);
    if (tailRepair) return tailRepair;
    let stableCount = 0;
    try { stableCount = stableCountFor(candidates, value?.floors ?? [], stableThrough, manualConfirmation); }
    catch { return null; }
    const replacement = exactOrphanMarkerRepair(value, candidates, bindings, stableCount);
    if (!replacement || !hasTimeFloorReference) return null;
    try {
      const referenced = await hasTimeFloorReference(value.root.chatId, replacement.priorFloorId);
      return referenced ? null : replacement;
    } catch {
      return null;
    }
  }

  function graphReviewReason(value, candidates, preparedBindings = null) {
    const reason = (code, assistantSeq = null, messageIndex = null, expectedCount = null, actualCount = null, details = {}) => Object.freeze({ code, assistantSeq, messageIndex, expectedCount, actualCount, ...details });
    if (!value?.root) return reason('missingRoot');
    const bindings = preparedBindings ?? matchFloorCandidates(value.floors ?? [], candidates);
    if (bindings.issue) return reason('markerMismatch', bindings.issue.assistantSeq, bindings.issue.messageIndex, value.floors.length, candidates.length, { markerStatus: bindings.issue.markerStatus, bindingIssue: bindings.issue.code });
    const inputFingerprints = value.checkpoint?.inputFingerprints ?? [];
    for (let index = 0; index < candidates.length; index += 1) {
      if ((inputFingerprints[index]?.memoryExcluded === true) !== (candidates[index]?.memoryExcluded === true)) {
        return reason('memoryExclusionChanged', candidates[index]?.assistantSeq ?? null, candidates[index]?.hostLocator?.messageIndex ?? null, value.floors.length, candidates.length);
      }
    }
    const stableCount = stableCountFor(candidates, value.floors ?? [], null, null, preparedBindings);
    if (stableCount !== (value.floors?.length ?? 0)) {
      const differenceIndex = Math.min(stableCount, value.floors?.length ?? 0);
      return reason('stableCountMismatch', candidates[differenceIndex]?.assistantSeq ?? value.floors?.[differenceIndex]?.assistantSeq ?? null,
        candidates[differenceIndex]?.hostLocator?.messageIndex ?? value.floors?.[differenceIndex]?.hostLocator?.messageIndex ?? null, value.floors?.length ?? 0, stableCount);
    }
    if (bindings.unmatchedFloorIndexes.length) {
      const floorIndex = bindings.unmatchedFloorIndexes[0];
      const floor = value.floors[floorIndex];
      const candidate = candidates[floorIndex];
      if (!candidate) return reason('candidateCountMismatch', floor.assistantSeq ?? null, floor.hostLocator?.messageIndex ?? null, value.floors.length, candidates.length);
      const locatorMatches = sameLocator(floor.hostLocator, candidate.hostLocator);
      return reason(locatorMatches ? 'fingerprintMismatch' : 'locatorMismatch', floor.assistantSeq ?? candidate.assistantSeq ?? null, candidate.hostLocator?.messageIndex ?? floor.hostLocator?.messageIndex ?? null, value.floors.length, candidates.length, {
        markerStatus: candidate.messageAnchor?.status ?? 'invalid',
        rawFingerprintMatches: floor.content.rawFingerprint === candidate.rawFingerprint,
        canonicalFingerprintMatches: floor.content.canonicalFingerprint === candidate.canonicalFingerprint,
        sanitizerFingerprintMatches: floor.content.sanitizerFingerprint === candidate.sanitizerFingerprint,
      });
    }
    return null;
  }

  const bindingReviewReason = (issue, floors, candidates) => Object.freeze({
    code: 'markerMismatch',
    assistantSeq: issue?.assistantSeq ?? null,
    messageIndex: issue?.messageIndex ?? null,
    expectedCount: floors?.length ?? 0,
    actualCount: candidates?.length ?? 0,
    markerStatus: issue?.markerStatus ?? 'invalid',
    bindingIssue: issue?.code ?? 'markerRejected',
  });

  const graphMatchesCandidates = (value, candidates) => graphReviewReason(value, candidates) === null;

  function updateCandidateProjection(candidates, floors, pendingIndex, preparedBindings = null) {
    // Scan diagnostics follow only the accepted projection, never an incidental pinned scan.
    const nextIssues = candidateContentIssues.get(candidates) ?? [];
    if (contentIssuesChatId !== projectedChatId || contentIssues.length !== nextIssues.length
      || contentIssues.some((issue, index) => ['messageIndex', 'reason', 'rawFingerprint', 'sanitizerFingerprint'].some(key => issue[key] !== nextIssues[index]?.[key]))) {
      contentIssues = Object.freeze(nextIssues);
    }
    contentIssuesChatId = projectedChatId;
    pending = candidates[pendingIndex] ?? (pendingMemoryTailFloorId({ ...cache, floors }, candidates) ? candidates.at(-1) : null);
    const bindings = preparedBindings ?? matchFloorCandidates(floors ?? [], candidates);
    bindingIssues = bindings.issues;
    unregisteredCandidates = Object.freeze(bindings.unmatchedCandidateIndexes.map(index => {
      const candidate = candidates[index];
      if (candidate?.memoryExcluded === true) return null;
      const markerStatus = candidate?.messageAnchor?.status ?? 'none';
      const reason = markerStatus !== 'none'
        ? 'registrationNeedsReview'
        : candidate.stabilityProof?.kind === 'nextUser'
          ? index >= pendingIndex ? 'waitingEarlierFloor' : 'pendingRegistration'
          : index === candidates.length - 1 ? 'waitingNextUser' : 'consecutiveAssistant';
      return Object.freeze({
        assistantSeq: candidate.assistantSeq,
        messageIndex: candidate.hostLocator.messageIndex,
        reason,
      });
    }).filter(Boolean));
    consecutiveAssistantConfirmation = confirmationScopeFor(candidates, floors, pendingIndex, bindings);
    return bindings;
  }

  function cacheMatchesCandidates(candidates) {
    if (!cache?.root || cache.root.chatId !== (() => { try { return capture().identity.chatId; } catch { return null; } })()) return false;
    return graphMatchesCandidates(cache, candidates);
  }

  async function performInspect(reason = 'inspect', { allowCached = false, deferProjectionCache, ttOpen, onCachedRestore } = {}) {
    if (!enabled()) return publish('disabled');
    const inspectEpoch = sessionEpoch;
    const controller = new AbortController();
    inspectionController = controller;
    const hadError = Boolean(lastError);
    let captured = null;
    let step = 'capture';
    try {
      captured = capture();
      clearError();
      if (hadError || !allowCached) publish('running');
      projectedChatId = captured.identity.chatId;
      step = 'scan';
      const scanOptions = openingScanOptions(ttOpen, controller.signal);
      if (ttOpen && ttDaily() && !cache?.root && captured.host.chat?.length >= 128) {
        scanOptions.coverageRoot = { chatId: captured.identity.chatId };
      }
      const scanning = scanHostCandidates(captured.host.chat, captured.identity.chatId, scanOptions);
      const readProjection = openingScan => store.readReachable({ mode: 'projection', signal: controller.signal,
        ...(onCachedRestore && { onCachedRestore }),
        ...(openingScan && { openingScan, openingCoverage: scanCandidates === scanAssistantCandidates ? scanOptions.coverageRoot : null }),
        ...(ttOpen && { ttOpen }),
        ...(deferProjectionCache ? { deferProjectionCache } : {}) });
      // Only a foreground cold open with deferred cache publication always
      // needs the root. Enqueue that one read while the host scan yields.
      let opening;
      if (scanOptions.coverageRoot && !allowCached && typeof deferProjectionCache === 'function'
        && globalThis.document?.hidden === false) {
        const scannedAt = scanning.then(() => {
          if (inspectEpoch !== sessionEpoch || controller.signal.aborted) return null;
          const live = capture();
          if (live.identity.chatId !== captured.identity.chatId || live.identity.hostChatId !== captured.identity.hostChatId
            || live.identity.characterLocator !== captured.identity.characterLocator
            || live.identity.personaLocator !== captured.identity.personaLocator) throw statusError('stale');
          return monotonic();
        });
        opening = Promise.all([scannedAt,readProjection(scannedAt)]);
        // The scan can reject before the root or vice versa. Observe both
        // immediately, but report the scan error at the original boundary.
        opening.catch(() => {});
      }
      const scanned = await scanning;
      if (inspectEpoch !== sessionEpoch) return publicState;
      let candidates = projectGraphCandidates(captured.host.chat, captured.identity.chatId, scanned);
      if (allowCached && !hadError && cacheMatchesCandidates(candidates)) {
        inspectedStableCount = cache.floors.length;
        updateCandidateProjection(candidates, cache.floors, inspectedStableCount);
        if (cache.status === 'needsReseal') {
          reviewReason = Object.freeze({ code: 'indexNeedsReseal', assistantSeq: null, messageIndex: null, expectedCount: null, actualCount: null });
          return publish('needsReview');
        }
        return publish('ready');
      }
      if (publicState.status !== 'running') publish('running');
      if (!opening && cache?.root?.chatId === captured.identity.chatId && cache.status !== 'needsReseal' && !hadError
        && typeof store.readRoot === 'function') {
        step = 'readRoot';
        const rootResult = await store.readRoot();
        if (inspectEpoch !== sessionEpoch) return publicState;
        if (sameReachableRoot(cache, rootResult)) {
          inspectedStableCount = stableCountFor(candidates, cache.floors);
          updateCandidateProjection(candidates, cache.floors, inspectedStableCount);
          reviewReason = graphReviewReason(cache, candidates);
          return publish(reviewReason ? 'needsReview' : 'ready');
        }
      }
      step = 'readReachable';
      const loaded = opening ? (await opening)[1] : await readProjection();
      if (inspectEpoch !== sessionEpoch) return publicState;
      step = 'restoreProjection';
      const restoreStart = ttOpen && monotonic();
      if (['ready', 'needsReseal'].includes(loaded.status)) {
        const orderedFloors = [...loaded.floors].sort((left, right) => left.assistantSeq - right.assistantSeq);
        cache = { ...loaded, floors: restoreActiveFloorViews(orderedFloors, loaded.indexes) };
        lastRun = runSummary(loaded.run, 'inspected');
      } else if (loaded.status === 'uninitialized') {
        cache = { root: null, rootRevision: 0, checkpoint: null, run: null, floors: [], floorMemories: [], entities: [], indexes: [] };
        lastRun = null;
      } else {
        cache = null;
      }
      candidates = projectGraphCandidates(captured.host.chat, captured.identity.chatId, scanned);
      // Keep the proof local to this synchronous restoration. No event, host
      // callback, or await may separate these uses of the same two inputs.
      const openingFloors = cache?.floors ?? [];
      const prepared = ttOpen ? matchFloorCandidates(openingFloors, candidates) : null;
      inspectedStableCount = stableCountFor(candidates, openingFloors, null, null, prepared);
      const openingBindings = updateCandidateProjection(candidates, openingFloors, inspectedStableCount, prepared);
      clearError();
      reviewReason = null;
      if (cache?.root && loaded.status === 'needsReseal') { reviewReason = Object.freeze({ code: 'indexNeedsReseal', assistantSeq: null, messageIndex: null, expectedCount: null, actualCount: null }); return publish('needsReview'); }
      if (cache?.root) {
        reviewReason = graphReviewReason(cache, candidates, ttOpen ? openingBindings : null);
        ttOpen?.stage?.('restoreMs', restoreStart);
        if (reviewReason) return publish('needsReview');
        if (scanOptions.coverageRoot) seedOpeningCoverage(scanOptions.coverageRoot, cache.root);
      }
      return publish(cache?.root ? 'ready' : 'uninitialized');
    } catch (error) {
      controller.abort();
      if (inspectEpoch !== sessionEpoch) return publicState;
      if (captured) {
        lastErrorDiagnostic = errorFields(error, step);
        lastError = publicErrorMessage(error, { fallback: '读取聊天记忆失败。请稍后重试；仍失败时，请到“记忆管理”页点击“复制状态诊断”反馈。' });
        return publish('error');
      }
      if (cache?.root) return publicState;
      // A chat without a QQJ identity can still expose local candidates. The
      // read-only path must never call prepareSession or create a memory graph.
      try {
        const host = hostAdapter.snapshot();
        projectedChatId = null;
        const candidates = await scanGraphCandidates(host.chat, '');
        if (inspectEpoch !== sessionEpoch) return publicState;
        if (cache?.root) return publicState;
        inspectedStableCount = stableCountFor(candidates, []);
        updateCandidateProjection(candidates, [], inspectedStableCount);
        cache = null;
        lastRun = null;
        clearError();
        return publish('uninitialized');
      } catch {
        if (inspectEpoch !== sessionEpoch) return publicState;
        lastErrorDiagnostic = errorFields(error, step);
        lastError = publicErrorMessage(error, { fallback: '读取聊天记忆失败。请稍后重试；仍失败时，请到“记忆管理”页点击“复制状态诊断”反馈。' });
        return publish('error');
      }
    } finally { if (inspectionController === controller) inspectionController = null; }
  }

  function inspect(reason = 'inspect', options = {}) {
    if (!enabled()) return Promise.resolve(publish('disabled'));
    const inspectEpoch = sessionEpoch;
    const allowCached = options.allowCached === true;
    const pendingWriter = !allowCached ? (scheduled ?? activeOperation?.promise ?? null) : null;
    if (pendingWriter) return pendingWriter.then(() => inspectEpoch === sessionEpoch ? inspect(reason, options) : publicState);
    if (inspectionScheduled) {
      if (!allowCached && inspectionScheduled.allowCached) {
        const predecessor = inspectionScheduled.promise;
        const fresh = predecessor.then(() => inspectEpoch === sessionEpoch ? performInspect(reason, { ...options, allowCached: false }) : publicState);
        const entry = { allowCached: false, promise: null };
        entry.promise = fresh.finally(() => { if (inspectionScheduled === entry) inspectionScheduled = null; activity.notifyActivity(); });
        inspectionScheduled = entry; activity.notifyActivity();
        return entry.promise;
      }
      return inspectionScheduled.promise;
    }
    const request = Promise.resolve().then(() => inspectEpoch === sessionEpoch ? performInspect(reason, options) : publicState);
    const entry = { allowCached, promise: null };
    entry.promise = request.finally(() => { if (inspectionScheduled === entry) inspectionScheduled = null; activity.notifyActivity(); });
    inspectionScheduled = entry; activity.notifyActivity();
    return entry.promise;
  }

  function scheduleInspect(reason = 'inspect') {
    return inspect(reason, { allowCached: true });
  }

  function observeDeferredPreparation(expectedEpoch) {
    void Promise.resolve().then(() => prepareSession()).catch(error => {
      if (expectedEpoch !== sessionEpoch || !enabled()) return;
      lastErrorDiagnostic = errorFields(error, 'prepareSession');
      lastError = publicErrorMessage(error, { fallback: '聊天身份准备失败。请到“记忆管理”页点击“复制状态诊断”反馈。' });
      publish('error');
    });
  }

  async function persistRunPhase(operation, phase, { completedFloorIds, failedItems } = {}) {
    if (!operation.runBase) return null;
    operation.phase = phase;
    publishOperation(operation, 'running');
    // 已备 run 只更新阶段显示；原输入校验与缺件保存仍在后续路径执行。
    if (operation.resumePreparedRefs && ['capturing', 'validating', 'sealing'].includes(phase)) return operation.runRecord;
    const record = validateFoundationRun({
      ...operation.runBase,
      phase,
      completedFloorIds: completedFloorIds ?? operation.runRecord?.completedFloorIds ?? [],
      failedItems: failedItems ?? (phase === 'completed' ? [] : operation.runRecord?.failedItems ?? []),
      updatedAt: timestamp(now()),
    }, { expectedChatId: operation.chatId });
    let result = operation.runRevision
      ? await store.replaceRecord(record, operation.runRevision, { signal: operation.controller.signal })
      : await store.putRecord(record, { signal: operation.controller.signal });
    if (result.status === 'conflict') {
      const winner = await store.readRecord('run', record.id);
      const sameRun = winner.status === 'ready'
        && winner.data.parentCheckpointId === record.parentCheckpointId
        && winner.data.inputSnapshotFingerprint === record.inputSnapshotFingerprint
        && winner.data.narrativeGeneration === record.narrativeGeneration;
      if (sameRun) {
        const phaseOrder = ['capturing', 'validating', 'sealing', 'committing', 'completed'];
        const winnerOrder = phaseOrder.indexOf(winner.data.phase);
        const wantedOrder = phaseOrder.indexOf(phase);
        if (winnerOrder >= wantedOrder && winnerOrder >= 0) result = { ...winner, status: 'reused' };
        else result = await store.replaceRecord(record, winner.revision, { signal: operation.controller.signal });
      }
    }
    if (!['saved', 'reused'].includes(result.status)) throw statusError(result.status, '保存聊天记忆进度失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
    operation.runRevision = result.revision;
    operation.runRecord = result.data ?? record;
    return operation.runRecord;
  }

  async function recoverPreparedRun(operation, runId, { parentCheckpointId, inputSnapshotFingerprint, narrativeGeneration }) {
    const result = await store.readRecord('run', runId);
    if (result.status === 'missing') return null;
    if (result.status !== 'ready') throw statusError(result.status, '读取未完成的聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
    const record = result.data;
    if (record.parentCheckpointId !== parentCheckpointId
      || record.inputSnapshotFingerprint !== inputSnapshotFingerprint
      || record.narrativeGeneration !== narrativeGeneration) {
      throw Object.assign(new Error('未完成的记忆与当前聊天内容不一致，无法继续保存。请到“记忆管理”页点击“复制状态诊断”反馈。'), { code: 'V3_STAGED_SCOPE_MISMATCH' });
    }
    operation.runRevision = result.revision;
    operation.runRecord = record;
    operation.resumePreparedRefs = new Set(record.preparedRecordRefs);
    return record;
  }

  async function persistPreparedRecord(operation, record) {
    const key = store.recordKey(record);
    if (operation.resumePreparedRefs?.has(key)) {
      const existing = await store.readRecord(record.recordType, key);
      if (existing.status === 'ready' && sameFoundationRecordContent(existing.data, record)) return { status: 'reused', data: existing.data, revision: existing.revision, recordId: key };
      if (existing.status !== 'missing') throw Object.assign(new Error('聊天记忆记录与待保存内容不一致，无法继续保存。请到“记忆管理”页点击“复制状态诊断”反馈。'), { code: 'V3_STAGED_CONFLICT' });
    }
    return store.putRecord(record, { signal: operation.controller.signal });
  }

  async function persistPreparedRecords(operation, records) {
    let cursor = 0;
    let firstError = null;
    async function worker() {
      while (firstError === null) {
        const index = cursor;
        if (index >= records.length) return;
        cursor += 1;
        try {
          const freshness = current(operation);
          if (freshness !== 'current') throw statusError(freshness);
          const result = await persistPreparedRecord(operation, records[index]);
          if (result.status === 'conflict') throw Object.assign(new Error('聊天记忆记录发生冲突，无法完成保存。请到“记忆管理”页点击“复制状态诊断”反馈。'), { code: 'V3_STAGED_CONFLICT' });
          if (!['saved', 'reused'].includes(result.status)) throw statusError(result.status, '保存聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
        } catch (error) {
          firstError ??= error;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PREPARED_WRITE_CONCURRENCY, records.length) }, () => worker()));
    if (firstError) throw firstError;
  }

  async function scanCurrentSnapshot(operation, { stableThrough = operation?.stableThrough ?? null, manualConfirmation = operation?.manualConfirmation ?? null } = {}) {
    if (current(operation) !== 'current') throw statusError('stale');
    if (targetRecoveryLeaf && targetChatIo?.requireSourceValidation === true) await targetChatIo.readLatest();
    const captured = capture();
    const candidates = await scanGraphCandidates(captured.host.chat, captured.identity.chatId, { contentMemo: operation.contentMemo });
    if (current(operation) !== 'current') throw statusError('stale');
    const stableCount = stableCountFor(candidates, cache?.floors ?? [], stableThrough, manualConfirmation);
    const snapshot = await inputSnapshotForCandidates(candidates, stableCount);
    return { candidates, stableCount, snapshot };
  }

  async function settleStaleRun(operation) {
    if (!operation.runRecord || !operation.runRevision || !operation.identity || !enabled()) return null;
    const record = validateFoundationRun({
      ...operation.runRecord,
      phase: 'stale',
      failedItems: [...operation.runRecord.failedItems, { stage: operation.phase, code: 'V3_OPERATION_STALE', retryCount: 0 }],
      updatedAt: timestamp(now()),
    }, { expectedChatId: operation.chatId });
    const result = await store.settleRun(record, operation.runRevision, operation.identity);
    if (result.status === 'saved') {
      operation.runRecord = result.data;
      operation.runRevision = result.revision;
      return result.data;
    }
    return null;
  }

  function tailDeletionMatches(evidence, candidates, floors, stableCount) {
    if (!evidence || evidence.epoch !== sessionEpoch || !Number.isSafeInteger(evidence.newLen) || evidence.newLen < 0) return false;
    let captured;
    try { captured = capture(); } catch { return false; }
    if (JSON.stringify(captured.identity) !== JSON.stringify(evidence.identity) || captured.host.chat.length !== evidence.newLen
      || stableCount !== candidates.length || candidates.length >= floors.length) return false;
    const bindings = matchFloorCandidates(floors, candidates);
    return !bindings.issue && candidates.every((candidate, index) => {
      const match = bindings.candidateMatches.get(index);
      return match?.floor.id === floors[index].id && match.locatorMatches
        && match.rawFingerprintMatches && match.canonicalFingerprintMatches;
    }) && floors.slice(candidates.length).every(floor => Number.isSafeInteger(floor.hostLocator?.messageIndex)
      && floor.hostLocator.messageIndex >= evidence.newLen);
  }

  // Only the user refresh may read the complete saved chat to establish a
  // deletion proof. Opening a page remains a projection-only inspection.
  async function recoverTailDeletion() {
    const inspected = await inspect('manualTailRecovery', { allowCached: false });
    if (inspected.status !== 'needsReview' || inspected.reviewReason?.code !== 'stableCountMismatch'
      || activeOperation || typeof fetchImpl !== 'function') return publicState;
    let captured;
    try { captured = capture(); } catch { return publicState; }
    if (captured.host.context.groupId !== null && captured.host.context.groupId !== undefined) return publicState;
    const evidence = { identity: captured.identity, epoch: sessionEpoch, newLen: captured.host.chat.length };
    const candidates = await scanGraphCandidates(captured.host.chat, captured.identity.chatId);
    if (!tailDeletionMatches(evidence, candidates, cache?.floors ?? [], stableCountFor(candidates, cache?.floors ?? []))) return publicState;
    const messageSnapshot = messages => JSON.stringify(messages.map(message => ({
      is_user: message?.is_user, is_system: message?.is_system, mes: message?.mes,
      swipes: message?.swipes, swipe_id: message?.swipe_id, send_date: message?.send_date,
      type: message?.extra?.type, anchor: message?.extra?.qianqianjie_floor,
    })));
    const before = messageSnapshot(captured.host.chat);
    try {
      const context = captured.host.context;
      const character = context.characters?.[context.characterId];
      const response = await fetchImpl('/api/chats/get', { method: 'POST', cache: 'no-cache',
        headers: context.getRequestHeaders?.() ?? {}, body: JSON.stringify({ ch_name: String(character?.name ?? context.name2 ?? ''),
          file_name: captured.identity.hostChatId, avatar_url: captured.identity.characterLocator }) });
      if (!response?.ok) return publicState;
      const payload = await response.json();
      if (!Array.isArray(payload) || payload[0]?.chat_metadata?.qianqianjie?.chatId !== captured.identity.chatId
        || payload.length - 1 !== evidence.newLen || messageSnapshot(payload.slice(1)) !== before) return publicState;
      const after = capture();
      if (evidence.epoch !== sessionEpoch || JSON.stringify(after.identity) !== JSON.stringify(evidence.identity)
        || messageSnapshot(after.host.chat) !== before) return publicState;
      return reconcile('manualTailRecovery', { tailDeletion: evidence });
    } catch { return publicState; }
  }

  async function runOrphanTargetRecovery(captured) {
    if (!captured?.identity || !captured?.target || typeof store.forIdentity !== 'function') return publicState;
    const targetStoreView = store.forIdentity(captured.identity);
    let release = targetStoreView.release;
    let releaseActivity = null;
    const recoveryActivity = { phase: 'inspecting' };
    const sameTarget = () => { try { return JSON.stringify(capture().identity) === JSON.stringify(captured.identity); } catch { return false; } };
    if (sameTarget()) { targetRecoveryActivity = recoveryActivity; activity.notifyActivity(); }
    try {
      let targetChat = captured.host.chat;
      let targetHeader = null;
      let requireSourceValidation = false;
      let serverSnapshotInstalled = false;
      const makeTargetContext = metadata => {
        const chatMetadata = {};
        if (metadata?.integrity !== undefined) chatMetadata.integrity = metadata.integrity;
        if (metadata?.qianqianjie !== undefined) chatMetadata.qianqianjie = structuredClone(metadata.qianqianjie);
        return ({
        chatId: captured.identity.hostChatId,
        getCurrentChatId: () => captured.identity.hostChatId,
        groupId: null,
        characterId: 0,
        characters: [{ name: captured.target.characterName, avatar: captured.target.avatarUrl }],
        name2: captured.target.characterName,
        characterAvatar: captured.target.avatarUrl,
        userAvatar: captured.identity.personaLocator,
        chatMetadata,
        getRequestHeaders: () => captured.target.requestHeaders,
      });
      };
      let targetContext = makeTargetContext(captured.host.context.chatMetadata);
      let targetSnapshot = Object.freeze({ ...captured.host, context: targetContext });
      const installServerSnapshot = source => {
        targetChat = source.chat;
        targetHeader = source.header;
        targetContext = makeTargetContext(source.header.chat_metadata);
        serverSnapshotInstalled = true;
        targetSnapshot = Object.freeze({
          context: targetContext, chat: targetChat, chatId: captured.identity.hostChatId,
          source: captured.source, mode: 'standard', userIdentity: captured.host.userIdentity,
          capabilities: Object.freeze({ mutationMetadata: false, chatComplete: true }),
        });
      };
      const targetHost = {
        snapshot: () => {
          if (serverSnapshotInstalled) return targetSnapshot;
          try {
            const live = capture();
            if (JSON.stringify(live.identity) === JSON.stringify(captured.identity)) {
              return Object.freeze({ ...captured.host, chat: live.host.chat, context: targetContext });
            }
          } catch { /* the captured original source remains available */ }
          return targetSnapshot;
        },
        getContext: () => targetContext,
        getUserIdentity: () => null,
        getWorldInfoBindings: () => hostAdapter.getWorldInfoBindings?.() ?? {},
        mutationMetadata: () => null,
      };
      const sameCapturedTarget = () => {
        try { return JSON.stringify(capture().identity) === JSON.stringify(captured.identity); }
        catch { return false; }
      };
      const targetIo = Object.freeze({
        ...captured.target,
        chatId: captured.identity.chatId,
        get header() { return targetHeader; },
        get requireSourceValidation() { return requireSourceValidation; },
        readLatest: async () => {
          const latest = await readTargetChat(captured.target, { fetchImpl });
          if (latest.header.chat_metadata?.qianqianjie?.chatId !== captured.identity.chatId) {
            throw Object.assign(new Error('原聊天身份已变化。'), { code: 'V3_MESSAGE_ANCHOR_READ_SCOPE_MISMATCH' });
          }
          installServerSnapshot(latest);
          requireSourceValidation = true;
          return latest;
        },
        onPersisted: (persisted, cleared) => {
          const oldIntegrity = targetContext.chatMetadata?.integrity;
          installServerSnapshot(persisted);
          if (!sameCapturedTarget()) return;
          const live = hostAdapter.snapshot();
          const message = live.chat?.[cleared?.messageIndex];
          const liveCandidate = messageFloorAnchorCandidateSnapshot(message);
          if (message && liveCandidate === cleared?.candidateFingerprint
            && inspectMessageFloorAnchor(message, captured.identity.chatId).anchor?.floorId === cleared?.floorId) {
            const extra = message.extra && typeof message.extra === 'object' && !Array.isArray(message.extra) ? { ...message.extra } : {};
            delete extra[MESSAGE_FLOOR_ANCHOR_KEY];
            message.extra = extra;
            if (Array.isArray(message.swipe_info)) message.swipe_info = message.swipe_info.map(swipe => {
              const inspected = inspectMessageFloorAnchor({ extra: swipe?.extra }, captured.identity.chatId);
              if (inspected.status !== 'valid' || inspected.anchor.floorId !== cleared.floorId) return swipe;
              const swipeExtra = swipe.extra && typeof swipe.extra === 'object' && !Array.isArray(swipe.extra) ? { ...swipe.extra } : {};
              delete swipeExtra[MESSAGE_FLOOR_ANCHOR_KEY];
              return { ...swipe, extra: swipeExtra };
            });
          }
          if (live.context?.chatMetadata && live.context.chatMetadata.integrity === oldIntegrity) {
            live.context.chatMetadata.integrity = persisted.header.chat_metadata?.integrity;
          }
        },
      });
      const fixedStore = Object.freeze({ ...targetStoreView, invalidate() {} });
      const fixedRuntime = createFoundationRuntime({
        hostAdapter: targetHost,
        store: fixedStore,
        contextProvider: () => targetContext,
        isEnabled,
        sanitizerOptions: () => captured.sanitizerOptions,
        scanCandidates,
        now,
        newUuid,
        logger,
        fetchImpl,
        hasTimeFloorReference,
        targetChatIo: targetIo,
        targetRecoveryLeaf: true,
      });
      try {
        if (cache?.root?.chatId === captured.identity.chatId
          && JSON.stringify(capture().identity) === JSON.stringify(captured.identity)) fixedRuntime.adoptReachable(cache);
      } catch { /* a cache from another active target is simply not reusable */ }
      releaseActivity = fixedRuntime.subscribeActivity(value => {
        if (targetRecoveryActivity !== recoveryActivity || !sameCapturedTarget()) return;
        recoveryActivity.phase = value.phase ?? 'reconciling';
        recoveryActivity.messageIndex = value.messageIndex;
        activity.notifyActivity();
      });
      const publishTargetResult = result => {
        if (!sameCapturedTarget()) return result;
        const targetState = fixedRuntime.getState();
        const reachable = fixedRuntime.getReachable?.();
        if (reachable?.root && (cache?.rootRevision ?? 0) <= reachable.rootRevision) cache = reachable;
        inspectedStableCount = targetState.inspectedStableCount ?? inspectedStableCount;
        pending = fixedRuntime.getPendingCandidate?.() ?? null;
        unregisteredCandidates = targetState.unregisteredCandidates;
        contentIssues = targetState.contentIssues;
        contentIssuesChatId = targetState.contentIssuesChatId;
        consecutiveAssistantConfirmation = targetState.consecutiveAssistantConfirmation;
        reviewReason = targetState.reviewReason ?? null;
        lastErrorDiagnostic = targetState.lastErrorDiagnostic ?? null;
        lastError = targetState.lastError ?? null;
        lastRun = targetState.lastRun ?? lastRun;
        publish(targetState.status);
        return result;
      };
      if (sameCapturedTarget()) { clearError(); publish('running'); }
      const inspected = await fixedRuntime.inspect('orphanTailRecovery', { allowCached: false });
      if (inspected.status !== 'needsReview' || inspected.reviewReason?.code !== 'markerMismatch'
        || inspected.reviewReason?.bindingIssue !== 'markerConflict') {
        if (['error', 'disabled', 'stale', 'conflict'].includes(inspected.status)) return publishTargetResult(inspected);
        return publishTargetResult(await fixedRuntime.reconcile('manualRefresh'));
      }
      let retryRepair = null;
      let retryCandidateFingerprint = null;
      const inspectedSnapshot = targetHost.snapshot();
      const inspectedReachable = fixedRuntime.getReachable?.();
      if (inspectedReachable?.root) {
        const candidates = await scanGraphCandidates(inspectedSnapshot.chat, captured.identity.chatId, { sanitizerOptions: captured.sanitizerOptions });
        const bindings = matchFloorCandidates(inspectedReachable.floors, candidates);
        retryRepair = await findOrphanAnchorRepair(inspectedReachable, candidates, bindings);
        if (retryRepair && retryRepair.messageIndex === inspected.reviewReason.messageIndex) {
          retryCandidateFingerprint = messageFloorAnchorCandidateSnapshot(inspectedSnapshot.chat[retryRepair.messageIndex]);
        } else retryRepair = null;
      }
      await targetIo.readLatest();
      const persistedAtCandidate = retryRepair ? targetSnapshot.chat?.[retryRepair.messageIndex] : null;
      const serverAlreadyCleared = Boolean(retryRepair
        && inspectMessageFloorAnchor(persistedAtCandidate, captured.identity.chatId).status === 'none'
        && messageFloorAnchorCandidateSnapshot(persistedAtCandidate) === retryCandidateFingerprint);
      const result = await fixedRuntime.reconcile('orphanTailRecovery');
      if (serverAlreadyCleared && result.status === 'ready') {
        const reachable = fixedRuntime.getReachable?.();
        const latestCandidates = targetSnapshot.chat
          ? await scanGraphCandidates(targetSnapshot.chat, captured.identity.chatId, { sanitizerOptions: captured.sanitizerOptions }) : [];
        const latestCandidate = latestCandidates.find(candidate => candidate.assistantSeq === retryRepair.assistantSeq
          && candidate.hostLocator?.messageIndex === retryRepair.messageIndex);
        const registeredFloor = reachable?.floors?.find(floor => floor.assistantSeq === retryRepair.assistantSeq
          && floor.hostLocator?.messageIndex === retryRepair.messageIndex
          && floor.content?.rawFingerprint === latestCandidate?.rawFingerprint
          && floor.content?.canonicalFingerprint === latestCandidate?.canonicalFingerprint);
        const pendingTail = retryRepair.mode === 'appendTail' && fixedRuntime.getState().unregisteredCandidates?.some(candidate =>
          candidate.assistantSeq === retryRepair.assistantSeq
          && candidate.messageIndex === retryRepair.messageIndex && candidate.reason === 'waitingNextUser');
        const latestMessage = targetSnapshot.chat?.[retryRepair.messageIndex];
        if ((registeredFloor || pendingTail)
          && inspectMessageFloorAnchor(latestMessage, captured.identity.chatId).status === 'none'
          && messageFloorAnchorCandidateSnapshot(latestMessage) === retryCandidateFingerprint) {
          targetIo.onPersisted({ header: targetHeader, chat: targetChat }, {
            ...retryRepair, candidateFingerprint: retryCandidateFingerprint,
          });
        }
      }
      return publishTargetResult(result);
    } catch (error) {
      const message = publicErrorMessage(error, { fallback: '读取原聊天失败，请稍后点击“刷新状态”重试。' });
      const diagnostic = errorFields(error, 'recoverTarget');
      if (sameTarget()) { lastError = message; lastErrorDiagnostic = diagnostic; return publish('error'); }
      return Object.freeze({ status: 'error', chatId: captured.identity.chatId, lastError: message, lastErrorDiagnostic: diagnostic });
    } finally {
      releaseActivity?.();
      release?.();
      if (targetRecoveryActivity === recoveryActivity) { targetRecoveryActivity = null; activity.notifyActivity(); }
    }
  }

  async function recoverOrphanTailAnchor(captured = null) {
    let target = captured;
    try { target ??= captureRecoveryTarget(); } catch { return publicState; }
    return runOrphanTargetRecovery(target);
  }

  async function performExcludedFloorRecovery(selection = null, expectedTarget = null, allowAutomatic = true) {
    if (activeOperation || !enabled()) return publicState;
    const recoveryEpoch = sessionEpoch;
    const captured = captureRecoveryTarget();
    if (expectedTarget && JSON.stringify(expectedTarget.identity) !== JSON.stringify(captured.identity)
      || selection && selection.chatId !== captured.identity.chatId) return publicState;
    const currentTarget = () => { try { return recoveryEpoch === sessionEpoch
      && JSON.stringify(capture().identity) === JSON.stringify(captured.identity); } catch { return false; } };
    excludedFloorRecovery = null;
    try {
      if (cache?.root?.chatId === captured.identity.chatId && !(cache.checkpoint?.inputFingerprints ?? []).some(item => item.memoryExcluded === true)) return publicState;
      const inspected = await inspect('excludedFloorRecovery', { allowCached: false });
      if (inspected.status === 'error' && currentTarget()) {
        excludedFloorRecovery = Object.freeze({ chatId: captured.identity.chatId, error: inspected.lastError, floors: [] });
        return publish('error');
      }
      if (!currentTarget() || !cache?.root) return publicState;
      const checkpointId = cache.root.headCheckpointId;
      const excludedIds = new Set((cache.checkpoint?.inputFingerprints ?? []).filter(item => item.memoryExcluded === true).map(item => item.floorId));
      if (!excludedIds.size) return publicState;
      const visible = await scanGraphCandidates(captured.host.chat, captured.identity.chatId, { includeExcludedEmpty: true });
      const visibleBindings = matchFloorCandidates(cache.floors, visible);
      if (visibleBindings.issue || !visibleBindings.unmatchedFloorIndexes.some(index => excludedIds.has(cache.floors[index].id))
        && !visibleBindings.matches.some(item => excludedIds.has(item.floor.id) && item.candidate.memoryExcluded === true && item.candidate.messageAnchor.status === 'none')) return publicState;
      const before = snapshotChatCoreAndQqjData(captured.host.chat);
      const persisted = await readTargetChat(captured.target, { fetchImpl, readPhase: 'excludedFloorRecovery' });
      if (!currentTarget() || cache.root.headCheckpointId !== checkpointId
        || !sameChatCoreAndQqjDataSnapshot(before, capture().host.chat)
        || !sameChatCoreAndQqjDataSnapshot(before, persisted.chat)) {
        throw statusError('stale', '聊天正文尚未保存或已发生变化，请稍后重新刷新状态。');
      }
      const candidates = await scanGraphCandidates(persisted.chat, captured.identity.chatId, { includeExcludedEmpty: true });
      const frozen = new Set(migrationPartition(cache).frozenFloorIds);
      const dependencies = new Set((cache.floorMemories ?? []).flatMap(memorySourceFloorIds));
      const collectReferences = value => {
        if (!value || typeof value !== 'object') return;
        for (const [key, item] of Object.entries(value)) {
          if (/floorids?$/i.test(key)) for (const id of Array.isArray(item) ? item : [item]) if (typeof id === 'string') dependencies.add(id);
          if (item && typeof item === 'object') collectReferences(item);
        }
      };
      for (const key of ['entities', 'events', 'claims', 'knowledge', 'stateDeltas', 'currentStates', 'stateProjections', 'episodes', 'threads', 'baseline']) collectReferences(cache[key]);
      for (const id of Object.keys(cache.run?.diagnostics?.floorProvenance ?? {})) dependencies.add(id);
      const eligible = new Set();
      const witnesses = new Map((cache.checkpoint?.inputFingerprints ?? []).map(item => [item.floorId, item]));
      const bindings = matchFloorCandidates(cache.floors, candidates);
      const unanchored = bindings.matches.filter(item => item.candidate.memoryExcluded === true && item.candidate.messageAnchor.status === 'none');
      const potential = new Set([...bindings.unmatchedFloorIndexes.map(index => cache.floors[index].id), ...unanchored.map(item => item.floor.id)]);
      for (const floor of cache.floors) {
        if (!potential.has(floor.id) || frozen.has(floor.id) || witnesses.get(floor.id)?.memoryExcluded !== true || dependencies.has(floor.id)) continue;
        if (typeof hasTimeFloorReference === 'function' && await hasTimeFloorReference(captured.identity.chatId, floor.id)) continue;
        eligible.add(floor.id);
      }
      if (!currentTarget() || cache.root.headCheckpointId !== checkpointId
        || !sameChatCoreAndQqjDataSnapshot(before, capture().host.chat)) return publicState;
      const plans = planExcludedFloorRecovery(cache, candidates, eligible);
      const token = await deterministicUuid(['excluded-floor-recovery', checkpointId, before, plans]);
      if (!currentTarget() || activeOperation || cache.root.headCheckpointId !== checkpointId || !sameChatCoreAndQqjDataSnapshot(before, capture().host.chat)) return publicState;
      let chosen = allowAutomatic ? plans.filter(plan => plan.automatic).map(plan => ({ floorId: plan.floorId, ...plan.choices[0] })) : [];
      if (allowAutomatic && !selection && !bindings.issue) chosen.push(...unanchored.filter(item => eligible.has(item.floor.id))
        .map(item => ({ floorId: item.floor.id, messageIndex: item.candidate.hostLocator.messageIndex })));
      if (selection) {
        const plan = plans.find(item => item.floorId === selection.floorId);
        const choice = plan?.choices.find(item => item.messageIndex === selection.messageIndex);
        if (selection.token !== token || !choice) throw statusError('stale', '核对范围已变化，请重新刷新状态并选择。');
        chosen = [{ floorId: plan.floorId, ...choice }];
      }
      if (chosen.length) {
        const root = await store.readRoot();
        if (!currentTarget() || activeOperation || root?.data?.headCheckpointId !== checkpointId
          || !sameChatCoreAndQqjDataSnapshot(before, capture().host.chat)) throw statusError('stale', '聊天记忆已变化，请重新刷新状态。');
        const live = capture().host.chat;
        await persistMessageFloorAnchors({ hostAdapter, chatId: captured.identity.chatId, fetchImpl,
          bindings: chosen.map(choice => ({ floorId: choice.floorId, messageIndex: choice.messageIndex,
            expectedMessage: live[choice.messageIndex], expectedCandidateSnapshot: messageFloorAnchorCandidateSnapshot(live[choice.messageIndex]) })) });
        if (!currentTarget()) return publicState;
        await reconcile('manualExcludedFloorRecovery', { verifyRoot: true });
        // Rebuild the remaining comparison from the new saved bindings.
        return performExcludedFloorRecovery(null, null, selection ? false : allowAutomatic);
      }
      excludedFloorRecovery = plans.length ? Object.freeze({ chatId: captured.identity.chatId, token, floors: plans }) : null;
      return publish(publicState.status);
    } catch (error) {
      if (!currentTarget()) return publicState;
      lastErrorDiagnostic = errorFields(error, 'recoverExcluded');
      lastError = publicErrorMessage(error, { fallback: '番外楼对应关系未保存，请重新刷新状态。' });
      excludedFloorRecovery = Object.freeze({ chatId: captured.identity.chatId, error: lastError, floors: [] });
      return publish('needsReview');
    }
  }

  function recoverExcludedFloors(selection = null, expectedTarget = null) {
    if (exclusionRecoveryPromise) return exclusionRecoveryPromise;
    const recoveryActivity = { phase: 'inspecting' };
    targetRecoveryActivity = recoveryActivity; activity.notifyActivity();
    const promise = performExcludedFloorRecovery(selection, expectedTarget).finally(() => {
      if (exclusionRecoveryPromise === promise) exclusionRecoveryPromise = null;
      if (targetRecoveryActivity === recoveryActivity) { targetRecoveryActivity = null; activity.notifyActivity(); }
    });
    exclusionRecoveryPromise = promise;
    return promise;
  }

  async function seal(operation, { candidates, stableCount, confirmLatest = false, stableThrough = operation?.stableThrough ?? null, manualConfirmation = operation?.manualConfirmation ?? null, sourceSnapshot = null, rebaseAttempt = 0 }) {
    operation.step = 'plan';
    const snapshot = sourceSnapshot ?? await inputSnapshotForCandidates(candidates, stableCount);
    const parent = cache;
    const parentRevision = parent.rootRevision ?? 0;
    const existing = parent.floors;
    const stableCandidates = candidates.slice(0, stableCount);
    const frozenFloorIds = new Set(migrationPartition(cache).frozenFloorIds);
    const memoryFloorIds = new Set((cache.floorMemories ?? []).filter(memory => memory.recordStatus === 'active').flatMap(memorySourceFloorIds));
    const bindings = matchFloorCandidates(existing, stableCandidates);
    const lastMatchedIndex = bindings.floorMatches.get(existing.length - 1)?.candidateIndex ?? -1;
    const unresolvedSource = bindings.unmatchedFloorIndexes.length > 0
      && bindings.unmatchedCandidateIndexes.some(index => index <= lastMatchedIndex
        || bindings.unmatchedFloorIndexes.some(floorIndex => sameLocator(existing[floorIndex].hostLocator, stableCandidates[index].hostLocator)));
    const excludedWitnesses = new Set((cache.checkpoint?.inputFingerprints ?? []).filter(item => item.memoryExcluded === true).map(item => item.floorId));
    const scannedIndexes = new Set(candidates.filter(candidate => !candidate.archiveCandidate).map(candidate => candidate.hostLocator.messageIndex));
    const hiddenExcludedSource = bindings.unmatchedFloorIndexes.some(index => excludedWitnesses.has(existing[index].id))
      && (operation.recoveryTarget?.host.chat ?? []).some((message, index) => !scannedIndexes.has(index) && isMemoryExcludedMessage(message)
        && inspectMessageFloorAnchor(message, operation.chatId).status === 'none');
    const localReview = Boolean(bindings.issue) || unresolvedSource || hiddenExcludedSource;
    const tail = localReview ? unregisteredTailCandidates(existing, stableCandidates, bindings) : [];
    const floorCandidates = localReview
      ? [...existing.map((floor, index) => bindings.floorMatches.get(index)?.candidate ?? null), ...tail]
        .map((candidate, index) => candidate ? { ...candidate, assistantSeq: index + 1 } : null)
      : stableCandidates;
    const aligned = localReview
      ? [...existing, ...tail.map(() => null)]
      : stableCandidates.map((_, index) => bindings.candidateMatches.get(index)?.floor ?? null);
    const usedFloorIds = localReview ? new Set(existing.map(floor => floor.id)) : new Set(bindings.matches.map(match => match.floor.id));
    for (let index = 0; index < floorCandidates.length; index += 1) {
      if (floorCandidates[index]?.memoryExcluded === true && aligned[index] && memoryFloorIds.has(aligned[index].id)) {
        throw statusError('needsReview', '已有摘要的楼不能标为不计入记忆；如需移除，请在酒馆删除这条消息。');
      }
    }
    const removedFloorIds = existing.filter(floor => !usedFloorIds.has(floor.id)).map(floor => floor.id);
    const dropsOnlyUnreferencedManualTail = stableCandidates.length < existing.length
      && removedFloorIds.length === 1
      && removedFloorIds[0] === existing.at(-1)?.id
      && stableCandidates.length === existing.length - 1
      && candidates.length === stableCandidates.length + 1
      && existing.at(-1)?.stability?.stabilizedBy === 'manual'
      && !existing.at(-1)?.stability?.proof
      && !candidates.at(-1)?.stabilityProof
      && sameLocator(existing.at(-1).hostLocator, candidates.at(-1)?.hostLocator)
      && existing.at(-1).content.rawFingerprint === candidates.at(-1)?.rawFingerprint
      && existing.at(-1).content.canonicalFingerprint === candidates.at(-1)?.canonicalFingerprint
      && existing.at(-1).content.sanitizerFingerprint === candidates.at(-1)?.sanitizerFingerprint
      && !(cache.floorMemories ?? []).some(memory => memorySourceFloorIds(memory).includes(existing.at(-1).id))
      && !(cache.stateDeltas ?? []).some(delta => delta.floorId === existing.at(-1).id);
    // An unrecorded manual tail without user confirmation returns to waiting; it has no saved facts to remove.
    const destructiveRemoval = !localReview && !dropsOnlyUnreferencedManualTail
      && (stableCandidates.length < existing.length || removedFloorIds.some(floorId => memoryFloorIds.has(floorId)));
    if (destructiveRemoval && operation.chatComplete !== true && !(operation.chatComplete == null && tailDeletionMatches(operation.tailDeletion, candidates, existing, stableCount))) throw statusError('needsReview', '当前聊天没有完整加载证明，未把暂时不可见的消息当作已删除。');
    const locatorChanged = existing.length === floorCandidates.length && existing.some((floor, index) => floorCandidates[index] && !sameLocator(floor.hostLocator, floorCandidates[index].hostLocator));
    const identityChanged = existing.length !== aligned.length || existing.some((floor, index) => aligned[index]?.id !== floor.id);
    if (!identityChanged && !locatorChanged && !cache.indexesMissing
      && cache.root?.sourceSnapshotFingerprint === snapshot.fingerprint) {
      updateCandidateProjection(candidates, cache.floors, stableCount);
      clearError();
      lastRun = runSummary(cache.run, 'unchanged');
      reviewReason = cache.root ? graphReviewReason(cache, candidates) : null;
      return publishOperation(operation, reviewReason ? 'needsReview' : cache.root ? 'ready' : 'uninitialized');
    }

    const narrativeGeneration = parent.root?.narrativeGeneration
      ?? await deterministicUuid(['generation', operation.chatId, stableCandidates.map(candidate => candidate.canonicalFingerprint)]);
    const mode = !parent.root ? 'initialize' : 'incremental';
    const parentCheckpointId = parent.root?.headCheckpointId ?? null;
    const runId = await deterministicUuid(['foundation-run-v1', operation.chatId, parentCheckpointId, narrativeGeneration, snapshot.fingerprint]);
    const checkpointId = await deterministicUuid(['foundation-checkpoint-v1', operation.chatId, parentCheckpointId, narrativeGeneration, snapshot.fingerprint]);
    operation.id = runId;
    operation.runBase = null;
    operation.runRecord = null;
    operation.runRevision = 0;
    operation.resumePreparedRefs = null;
    operation.step = 'recoverRun';
    const recoveredRun = await recoverPreparedRun(operation, runId, { parentCheckpointId, inputSnapshotFingerprint: snapshot.fingerprint, narrativeGeneration });
    operation.step = 'buildFloors';
    const nowValue = recoveredRun?.createdAt ?? timestamp(now());
    const floors = [], newFloors = [];
    for (let index = 0; index < floorCandidates.length; index += 1) {
      const prior = aligned[index], candidate = floorCandidates[index];
      if (!prior) {
        const created = createFloorRecord({
          id: await deterministicUuid(['floor', operation.chatId, narrativeGeneration, runId, index + 1, candidate.rawFingerprint, candidate.canonicalFingerprint]),
          chatId: operation.chatId, narrativeGeneration, candidate, predecessorFloorId: floors.at(-1)?.id ?? null,
          stabilizedBy: candidate.memoryExcluded === true ? 'manual' : candidate.stabilityProof ? 'nextUser' : 'manual', runId, checkpointId, now: nowValue,
        });
        floors.push(created); newFloors.push(created); continue;
      }
      if ((localReview && !candidate) || frozenFloorIds.has(prior.id)) floors.push(prior);
      else floors.push(validateFoundationFloor({ ...prior, assistantSeq: candidate.assistantSeq ?? index + 1,
        predecessorFloorId: floors.at(-1)?.id ?? null, hostLocator: { ...candidate.hostLocator }, updatedAt: nowValue }, { expectedChatId: operation.chatId }));
      // 旧楼落位后再让行，新楼不占批次。恢复时不能混用另一份记忆图。
      const completed = floors.length - newFloors.length;
      if (usedFloorIds.size >= LONG_LIST_SIZE && completed < usedFloorIds.size && completed % RECORD_BATCH_SIZE === 0) {
        await yieldToHost();
        const freshness = current(operation);
        if (freshness !== 'current') throw statusError(freshness);
        if (activeOperation !== operation) throw statusError('stale');
        if (!matchesFoundationVersion(parent, cache?.root, cache?.rootRevision)) {
          if (!cache?.root || rebaseAttempt >= 2) throw statusError('stale');
          const latest = await scanCurrentSnapshot(operation, { stableThrough, manualConfirmation });
          if (latest.snapshot.fingerprint !== snapshot.fingerprint) {
            dirtyReason = 'sourceChangedBeforeCommit';
            return publishOperation(operation, 'stale');
          }
          return seal(operation, { ...latest, confirmLatest, stableThrough, manualConfirmation, sourceSnapshot: latest.snapshot, rebaseAttempt: rebaseAttempt + 1 });
        }
      }
    }
    operation.targetMessageIndex = newFloors.length === 1 ? newFloors[0].hostLocator.messageIndex : null;
    const excludedFloorIds = new Set(floorCandidates.flatMap((candidate, index) => candidate?.memoryExcluded === true && floors[index] ? [floors[index].id] : []));
    operation.step = 'projectPrefix';
    const { floorMemories, stateDeltas, entities, baseline, currentState: replayed, capabilities } = await projectFoundationPrefix({
      source: parent,
      floors,
      excludedFloorIds,
      chatId: operation.chatId,
      narrativeGeneration,
      now: nowValue,
      currentStateId: await deterministicUuid(['v3-cse-current-state', checkpointId]),
      previousCurrentStateId: parent.currentStates?.at(-1)?.id ?? null,
    });
    const reusedState = reusableCurrentState(parent, replayed);
    const currentState = reusedState ?? replayed;
    // Reuse unchanged floorOrder shards only when the cached graph proves the
    // same layout, a complete index set, and the same chat generation.
    const existingIndexes = !parent.indexesMissing && parent.checkpoint?.indexLayout === V3_INDEX_LAYOUT_FLOOR_ORDER ? parent.indexes ?? [] : [];
    operation.step = 'buildIndexes';
    const indexes = await buildFoundationIndexes({ chatId: operation.chatId, narrativeGeneration, checkpointId, floors, candidates: floorCandidates, entities, existingIndexes, now: nowValue });
    const indexKeys = indexes.map(index => store.recordKey(index));
    const existingIndexKeys = new Set(existingIndexes.map(index => store.recordKey(index)));
    const newIndexes = indexes.filter(index => !existingIndexKeys.has(store.recordKey(index)));
    const newIndexKeys = newIndexes.map(index => store.recordKey(index));
    const floorIds = floors.map(floor => floor.id);
    const priorRealtimeOrigin = realtimeOriginFromReachable(parent);
    const carriesRealtimeOrigin = operation.reason==='initializePlaces'&&floors.length===0 || ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'earlyAssistantStarted', 'memoryExclusionChanged'].includes(operation.reason)
      && ((emptyRealtimeObservation?.chatId === operation.chatId && (!emptyRealtimeObservation.preparationObserved || !parent.root)) || priorRealtimeOrigin !== null);
    const realtimeOrigin = carriesRealtimeOrigin ? {
      chatId: operation.chatId,
      narrativeGeneration,
      sourceSnapshotFingerprint: snapshot.fingerprint,
    } : null;
    const priorDeltaIds = new Set((parent.stateDeltas ?? []).map(delta => delta.id));
    const newStateDeltas = stateDeltas.filter(delta => !priorDeltaIds.has(delta.id));
    operation.runBase = {
      ...commonRecord({ recordType: 'run', id: runId, chatId: operation.chatId, narrativeGeneration, now: nowValue }),
      parentCheckpointId, inputSnapshotFingerprint: snapshot.fingerprint,
      mode, sessionEpoch: operation.epoch, inputFloorIds: newFloors.map(floor => floor.id), completedFloorIds: [], failedItems: [], diagnostics: diagnosticsWithRealtimeOrigin(parent.run?.diagnostics, realtimeOrigin),
      preparedRecordRefs: [...newFloors.map(floor => `v3-floor-${floor.id}`), ...newStateDeltas.map(delta => store.recordKey(delta)), ...(currentState ? [store.recordKey(currentState)] : []), ...newIndexKeys, `v3-checkpoint-${checkpointId}`], startedAt: operation.startedAt,
    };
    operation.step = 'persistRun';
    let run = await persistRunPhase(operation, 'capturing');
    run = await persistRunPhase(operation, 'validating');
    operation.step = 'validate';
    const stateFingerprint = await hash([narrativeGeneration, floorIds, floors.map(floor => floor.content.canonicalFingerprint)]);
    const checkpointCandidate = {
      ...commonRecord({ recordType: 'checkpoint', id: checkpointId, chatId: operation.chatId, narrativeGeneration, now: nowValue, recordStatus: 'active' }),
      parentCheckpointId, runId, sourceSnapshotFingerprint: snapshot.fingerprint, indexLayout: V3_INDEX_LAYOUT_FLOOR_ORDER, capabilities: clone(capabilities),
      floorRange: { fromAssistantSeq: floors.length ? 1 : 0, toAssistantSeq: floors.length, floorIds },
      inputFingerprints: createCheckpointInputFingerprints(floors, { candidates: floorCandidates, previous: parent.checkpoint?.inputFingerprints }),
      producedRefs: { floors: floorIds, floorMemories: floorMemories.map(memory => memory.id), entities: entities.map(entity => entity.id), events: [], claims: [], knowledge: [], stateDeltas: stateDeltas.map(delta => delta.id), currentStates: currentState ? [currentState.id] : [], stateProjections: [], episodes: [], threads: [], indexes: indexKeys },
      validation: { schemaValid: true, referencesValid: true, orderedReplayValid: true, stateFingerprint },
      sealedAt: nowValue,
    };
    const actualValidation = await validatePreparedFoundation({ checkpoint: checkpointCandidate, run, floors, floorMemories, entities, indexes, indexKeys });
    const checkpoint = validateFoundationCheckpoint({
      ...checkpointCandidate,
      validation: { ...actualValidation, stateFingerprint },
    }, { expectedChatId: operation.chatId });
    operation.step = 'seal';
    run = await persistRunPhase(operation, 'sealing');
    const floorBatch = !recoveredRun && newFloors.length > 1 && preparedFloorBatchSizes.get(store);
    if (floorBatch) {
      await persistFloorBatches(store, newFloors, floorBatch, operation.controller.signal, () => {
        const state = current(operation);
        if (state !== 'current') throw statusError(state);
      });
    }
    await persistPreparedRecords(operation, [...(floorBatch ? [] : newFloors), ...newStateDeltas, ...(currentState && !reusedState ? [currentState] : []), ...newIndexes]);
    const checkpointResult = await persistPreparedRecord(operation, checkpoint);
    if (checkpointResult.status === 'conflict') throw Object.assign(new Error('待提交的记忆快照发生冲突。'), { code: 'V3_STAGED_CONFLICT' });
    if (!['saved', 'reused'].includes(checkpointResult.status)) throw statusError(checkpointResult.status, '保存聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
    run = await persistRunPhase(operation, 'committing', { completedFloorIds: newFloors.map(floor => floor.id) });
    const freshness = current(operation);
    if (freshness !== 'current') throw statusError(freshness);
    operation.step = 'verifyInput';
    const beforeCommit = await scanCurrentSnapshot(operation, { stableThrough, manualConfirmation });
    if (beforeCommit.snapshot.fingerprint !== snapshot.fingerprint) {
      const staleRun = await persistRunPhase(operation, 'stale', { completedFloorIds: newFloors.map(floor => floor.id) });
      lastRun = runSummary(staleRun, 'sourceChangedBeforeCommit');
      lastError = '聊天内容在保存前发生变化，本次保存未完成，正在同步最新内容。';
      dirtyReason = 'sourceChangedBeforeCommit';
      return publishOperation(operation, 'stale');
    }
    const boundaryFloor = floors.at(-1) ?? null;
    const root = validateFoundationRoot({
      ...commonRecord({ recordType: 'root', id: 'root', chatId: operation.chatId, narrativeGeneration: checkpoint.narrativeGeneration, now: nowValue, recordStatus: 'active' }),
      status: 'ready', capabilities: clone(capabilities), headCheckpointId: checkpoint.id,
      sourceSnapshotFingerprint: checkpoint.sourceSnapshotFingerprint,
      stableBoundary: { assistantSeq: floors.length, floorId: boundaryFloor?.id ?? null, canonicalFingerprint: boundaryFloor?.content?.canonicalFingerprint ?? null },
      baselineId: baseline?.id ?? null, activeRunId: null,
      ...(parent.root?.migrationDescriptorId ? { migrationDescriptorId: parent.root.migrationDescriptorId } : {}),
      indexManifest: { ...emptyIndexManifest(), floor: indexKeys.filter(key => key.includes('-floorOrder-') || key.includes('-fingerprint-')), entity: indexKeys.filter(key => key.includes('-entity-')), reverseRef: indexKeys.filter(key => key.includes('-reverseRef-')) },
      activeStateRefs: currentState ? [currentState.id] : [], activeThreadRefs: [],
    }, { expectedChatId: operation.chatId });
    operation.step = 'validateGraph';
    await validateCseGraph({ root, checkpoint, run, floors, floorMemories, entities, indexes, indexKeys, baseline, stateDeltas, currentStates: currentState ? [currentState] : [] });
    operation.step = 'commitRoot';
    const committed = await store.commitRoot(root, parentRevision, { signal: operation.controller.signal,
      onProgress: progress => { operation.phase = progress.phase; publishOperation(operation, 'running'); } });
    if (committed.status === 'conflict') {
      unreachableCount += newFloors.length + newIndexes.length + 2;
      operation.step = 'resolveConflict';
      const winner = await store.readReachable();
      const currentInput = await scanCurrentSnapshot(operation, { stableThrough, manualConfirmation });
      const samePreparedWinner = winner.status === 'ready'
        && winner.checkpoint.runId === runId
        && winner.root.sourceSnapshotFingerprint === snapshot.fingerprint;
      const staleRun = samePreparedWinner
        ? winner.run
        : await persistRunPhase(operation, 'stale', { completedFloorIds: newFloors.map(floor => floor.id) });
      if (currentInput.snapshot.fingerprint !== snapshot.fingerprint) {
        lastRun = runSummary(staleRun, 'casConflictSourceChanged');
        lastError = '聊天内容在同步期间发生变化，正在更新记忆。';
        cache = winner.status === 'ready' ? { ...winner, floors: restoreActiveFloorViews([...winner.floors].sort((left, right) => left.assistantSeq - right.assistantSeq), winner.indexes) } : null;
        updateCandidateProjection(currentInput.candidates, cache?.floors ?? [], currentInput.stableCount);
        dirtyReason = 'casConflictSourceChanged';
        return publishOperation(operation, 'stale');
      }
      if (winner.status === 'ready') {
        cache = { ...winner, floors: restoreActiveFloorViews([...winner.floors].sort((left, right) => left.assistantSeq - right.assistantSeq), winner.indexes) };
        if (winner.root.sourceSnapshotFingerprint === snapshot.fingerprint) {
          updateCandidateProjection(candidates, cache.floors, stableCount);
          lastRun = runSummary(staleRun, 'winnerAlreadyCurrent');
          clearError();
          reviewReason = graphReviewReason(cache, candidates);
          return publishOperation(operation, reviewReason ? 'needsReview' : 'ready');
        }
        if (rebaseAttempt < 2) {
          return seal(operation, { candidates, stableCount, confirmLatest, stableThrough, manualConfirmation, sourceSnapshot: snapshot, rebaseAttempt: rebaseAttempt + 1 });
        }
      }
      lastRun = runSummary(staleRun, 'casConflict');
      lastErrorDiagnostic = errorFields({ code: 'V3_CONFLICT' }, 'resolveConflict');
      lastError = '聊天记忆同时被其他操作更新，当前内容未能保存。请到“记忆管理”页点击“复制状态诊断”反馈。';
      cache = null;
      return publishOperation(operation, 'conflict');
    }
    operation.step = 'verifyCommit';
    if (committed.status !== 'saved') throw statusError(committed.status, '保存聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。');
    const committedReachable = committed.reachable;
    if (!committedReachable || committedReachable.status !== 'ready'
      || committedReachable.rootRevision !== committed.revision
      || committedReachable.root?.chatId !== operation.chatId
      || committedReachable.root?.headCheckpointId !== checkpointId
      || committedReachable.root?.narrativeGeneration !== narrativeGeneration
      || committedReachable.root?.sourceSnapshotFingerprint !== snapshot.fingerprint) {
      throw Object.assign(new Error('聊天记忆保存后无法确认完整结果。请到“记忆管理”页点击“复制状态诊断”反馈。'), { code: 'V3_COMMIT_REACHABLE_MISMATCH' });
    }
    cache = { ...committedReachable, floors: activeFloorViews(committedReachable.floors, floorCandidates) };
    const afterCommit = await scanCurrentSnapshot(operation, { stableThrough, manualConfirmation });
    if (afterCommit.snapshot.fingerprint !== snapshot.fingerprint) {
      const staleRun = await persistRunPhase(operation, 'stale', { completedFloorIds: newFloors.map(floor => floor.id) });
      cache.run = staleRun;
      lastRun = runSummary(staleRun, 'sourceChangedAfterCommit');
      lastError = '聊天内容在保存期间发生变化，正在同步最新内容。';
      if (rebaseAttempt < 2) {
        const latest = await scanCurrentSnapshot(operation, { stableThrough, manualConfirmation });
        return seal(operation, { ...latest, confirmLatest: false, stableThrough, manualConfirmation, sourceSnapshot: latest.snapshot, rebaseAttempt: rebaseAttempt + 1 });
      }
      dirtyReason = 'sourceChangedAfterCommit';
      return publishOperation(operation, 'stale');
    }
    operation.step = 'completeRun';
    const completedRun = await persistRunPhase(operation, 'completed', { completedFloorIds: newFloors.map(floor => floor.id) });
    cache = { ...cache, run: completedRun };
    emptyRealtimeObservation = floors.length === 0 ? Object.freeze({ chatId: operation.chatId }) : null;
    updateCandidateProjection(afterCommit.candidates, cache.floors, afterCommit.stableCount);
    lastRun = runSummary(completedRun, 'committed');
    clearError();
    reviewReason = graphReviewReason(cache, afterCommit.candidates);
    return publishOperation(operation, reviewReason ? 'needsReview' : 'ready');
  }

  async function reconcile(reason = 'manualRefresh', { confirmLatest = false, stableThrough = null, tailDeletion = null, manualConfirmation = null, verifyRoot = false, allowEmptyInitialize = false } = {}) {
    if (!enabled()) return publish('disabled');
    if (activeOperation) {
      dirtyReason = reason;
      if (stableThrough) dirtyStableThrough = stableThrough;
      if (tailDeletion) dirtyTailDeletion = tailDeletion;
      return activeOperation.promise;
    }
    let recoveryTarget = null;
    try { recoveryTarget = captureRecoveryTarget(); } catch { /* identity may finish preparing before ordinary work starts */ }
    const operation = {
      id: newUuid(), chatId: null, epoch: sessionEpoch, controller: new AbortController(), reason, phase: 'capturing', step: 'prepareSession',
      startedAt: timestamp(now()), promise: null, runBase: null, runRecord: null, runRevision: 0, stableThrough, tailDeletion,
      recoveryTarget,
      manualConfirmation: Array.isArray(manualConfirmation) ? Object.freeze(manualConfirmation.map(item => Object.freeze({ ...item }))) : null,
    };
    activeOperation = operation;
    clearError();
    publishOperation(operation, 'running');
    let settledPublicState = null;
    const runPromise = (async () => {
      try {
        if (prepareSession) {
          const prepared = await prepareSession();
          if (prepared?.status === 'idle') return publishOperation(operation, 'uninitialized');
          if (prepared?.status && prepared.status !== 'ready') throw statusError(prepared.status, '当前聊天身份尚未准备完成。');
        }
        if (operation.epoch !== sessionEpoch || operation.controller.signal.aborted) return publishOperation(operation, enabled() ? 'stale' : 'disabled');
        operation.step = 'capture';
        const captured = recoveryTarget ? { identity: recoveryTarget.identity, host: recoveryTarget.host } : capture();
        operation.chatId = captured.identity.chatId;
        projectedChatId = operation.chatId;
        operation.identity = captured.identity;
        operation.chatComplete = captured.host.capabilities?.chatComplete;
        const loaded = await load(operation, { verifyRoot });
        if (!loaded || current(operation) !== 'current') return publishOperation(operation, 'stale');
        const scanMetrics = {};
        const started = globalThis.performance?.now?.() ?? Date.now();
        operation.contentMemo = [];
        operation.step = 'scan';
        let candidates = await scanGraphCandidates(captured.host.chat, captured.identity.chatId, { metrics: scanMetrics, contentMemo: operation.contentMemo });
        const elapsed = (globalThis.performance?.now?.() ?? Date.now()) - started;
        if (current(operation) !== 'current') return publishOperation(operation, 'stale');
        metrics = Object.freeze({ assistantFloors: candidates.length, canonicalCharacters: candidates.reduce((sum, item) => sum + item.canonicalContent.length, 0), scanMs: elapsed, maximumChunkMs: scanMetrics.maximumChunkMs ?? elapsed, algorithm: 'ordered-O(n)' });
        operation.step = 'matchFloors';
        let candidateBindings = matchFloorCandidates(loaded.floors, candidates);
        const orphanRepair = await findOrphanAnchorRepair(loaded, candidates, candidateBindings,
          { stableThrough, manualConfirmation: operation.manualConfirmation });
        if (orphanRepair && operation.orphanRepairAttempted !== true && !targetRecoveryLeaf) {
          operation.orphanRepairAttempted = true;
          if (operation.recoveryTarget) return await runOrphanTargetRecovery(operation.recoveryTarget);
        }
        if (orphanRepair && operation.orphanRepairAttempted !== true && targetRecoveryLeaf && targetChatIo) {
          operation.step = 'repairAnchor';
          operation.orphanRepairAttempted = true;
          await clearExactMessageFloorAnchor({ hostAdapter, targetChat: targetChatIo, ...orphanRepair, signal: operation.controller.signal, fetchImpl });
          if (current(operation) !== 'current') return publishOperation(operation, 'stale');
          const repairedHost = capture();
          candidates = await scanGraphCandidates(repairedHost.host.chat, repairedHost.identity.chatId);
          if (current(operation) !== 'current') return publishOperation(operation, 'stale');
          candidateBindings = matchFloorCandidates(loaded.floors, candidates);
        }
        if (candidateBindings.issue) {
          inspectedStableCount = stableCountFor(candidates, loaded.floors, stableThrough, operation.manualConfirmation);
          updateCandidateProjection(candidates, loaded.floors, inspectedStableCount);
          reviewReason = bindingReviewReason(candidateBindings.issue, loaded.floors, candidates);
          clearError();
        }
        if (operation.manualConfirmation) {
          const ordinaryStableCount = stableCountFor(candidates, loaded.floors, stableThrough, null);
          const currentScope = confirmationScopeFor(candidates, loaded.floors, ordinaryStableCount);
          if (!sameConfirmationScope({ chatId: operation.chatId, candidates: operation.manualConfirmation }, currentScope)) {
            throw statusError('stale', '连续 AI 确认范围已经变化，本次操作未写入。');
          }
        }
        operation.step = 'snapshot';
        const stableCount = stableCountFor(candidates, loaded.floors, stableThrough, operation.manualConfirmation);
        const sourceSnapshot = await inputSnapshotForCandidates(candidates, stableCount);
        if (!loaded.root && stableCount === 0 && !allowEmptyInitialize) {
          emptyRealtimeObservation = Object.freeze({ chatId: operation.chatId });
          updateCandidateProjection(candidates, [], 0);
          lastRun = null;
          clearError();
          return publishOperation(operation, 'uninitialized');
        }
        return await seal(operation, { candidates, stableCount, confirmLatest, stableThrough, manualConfirmation: operation.manualConfirmation, sourceSnapshot });
      } catch (error) {
        const operationState = current(operation);
        if (operationState === 'stale' || operationState === 'disabled' || error?.operationStatus === 'stale') {
          try {
            const staleRun = await settleStaleRun(operation);
            if (staleRun) lastRun = runSummary(staleRun);
          } catch { /* stale completion is best-effort and must not cross into the new active root */ }
          return publishOperation(operation, enabled() ? 'stale' : 'disabled');
        }
        // 提交时并行核对多个记录，进度标签不能证明哪个读取失败。
        const failure = errorFields(error, error?.code === 'V3_COMMIT_INDEX_TIMEOUT' ? 'checkingIndexes' : operation.step);
        if (operation.runBase && operation.runRecord?.phase !== 'retryableError') {
          try {
            const failedRun = await persistRunPhase(operation, 'retryableError', { failedItems: [{ stage: operation.phase, code: error?.code ?? 'V3_FOUNDATION_FAILED', retryCount: 0 }] });
            lastRun = runSummary(failedRun);
          } catch { lastRun = Object.freeze({ id: operation.id, mode: operation.runBase.mode, phase: 'retryableError', code: error?.code ?? null }); }
        } else if (!lastRun || lastRun.id !== operation.id) {
          lastRun = Object.freeze({ id: operation.id, mode: reason, phase: 'retryableError', code: error?.code ?? null });
        }
        if (operation.epoch !== sessionEpoch) return publicState;
        lastErrorDiagnostic = failure;
        lastError = error?.code === 'V3_COMMIT_INDEX_TIMEOUT'
          ? `${Number.isSafeInteger(operation.targetMessageIndex) ? `第 ${operation.targetMessageIndex} 楼：` : ''}核对楼层索引超时，本次登记尚未完成。请稍后点击“刷新状态”重试。`
          : publicErrorMessage(error, { fallback: '处理聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。' });
        logger?.warn?.('[qianqianjie] V3 foundation failed', { code: error?.code ?? error?.name ?? 'V3_FOUNDATION_FAILED' });
        return publishOperation(operation, 'error');
      } finally {
        if (activeOperation === operation) {
          activeOperation = null;
          if (operation.epoch === sessionEpoch) settledPublicState = publish(enabled() ? publicState.status : 'disabled');
        }
        if (dirtyReason && enabled()) {
          const nextReason = dirtyReason;
          const nextStableThrough = dirtyStableThrough;
          const nextTailDeletion = dirtyTailDeletion;
          dirtyReason = null;
          dirtyStableThrough = null;
          dirtyTailDeletion = null;
          Promise.resolve().then(() => reconcile(nextReason, { stableThrough: nextStableThrough, tailDeletion: nextTailDeletion }))
            .catch(error => {
              if (operation.epoch !== sessionEpoch) return;
              lastErrorDiagnostic = errorFields(error, 'schedule');
              lastError = publicErrorMessage(error, { fallback: '同步聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。' });
              publish('error');
            });
        }
      }
    })();
    operation.promise = runPromise.then(result => settledPublicState ?? result);
    return operation.promise;
  }

  function schedule(reason, tailDeletion = null) {
    if (!enabled()) return Promise.resolve(publish('disabled'));
    dirtyReason = reason;
    if (tailDeletion) dirtyTailDeletion = tailDeletion;
    if (scheduled) return scheduled;
    const scheduledEpoch = sessionEpoch;
    scheduled = Promise.resolve().then(() => {
      scheduled = null;
      const next = dirtyReason; dirtyReason = null;
      const nextTailDeletion = dirtyTailDeletion; dirtyTailDeletion = null;
      return reconcile(next, { tailDeletion: nextTailDeletion });
    }).catch(error => {
      if (scheduledEpoch !== sessionEpoch) return publicState;
      lastErrorDiagnostic = errorFields(error, 'schedule');
      lastError = publicErrorMessage(error, { fallback: '同步聊天记忆失败。请到“记忆管理”页点击“复制状态诊断”反馈。' });
      logger?.warn?.('[qianqianjie] V3 foundation schedule failed', { code: error?.code ?? error?.name ?? 'V3_SCHEDULE_FAILED' });
      return publish('error');
    });
    return scheduled;
  }
  function cancelEarlyStabilization(reason = 'earlyStabilizationCancelled') {
    let cancelled = false;
    if (activeOperation?.reason === 'earlyAssistantStarted') {
      activeOperation.controller.abort(reason);
      cancelled = true;
    }
    if (dirtyStableThrough) {
      dirtyStableThrough = null;
      if (dirtyReason === 'earlyAssistantStarted') dirtyReason = null;
      cancelled = true;
    }
    return cancelled;
  }
  function validSentUserIndex(value) {
    if (!Number.isSafeInteger(value)) return false;
    try {
      const chat = hostAdapter.snapshot().chat;
      return Boolean(selectUserStabilityAnchor(chat, value) && sentUserAnchorsAssistant(chat, value));
    } catch { return false; }
  }
  function bind({ eventSource, eventTypes, allowAutomaticWrite = null } = hostAdapter.snapshot()) {
    if (bound || !eventSource?.on || !eventTypes) return false;
    for (const name of EVENTS) {
      const eventName = eventTypes[name];
      if (!eventName) continue;
      eventSource.on(eventName, (...args) => {
        if (name === 'CHAT_CHANGED' || name === 'CHAT_RENAMED') {
          invalidate();
          if (name === 'CHAT_CHANGED' && deferChatChangeRefreshUntilPrepared === true) {
            if (enabled()) observeDeferredPreparation(sessionEpoch);
            return;
          }
          const mayWrite = typeof allowAutomaticWrite !== 'function' || allowAutomaticWrite(name, args) === true;
          if (enabled()) void (mayWrite ? schedule(name) : scheduleInspect(name));
          return;
        }
        if (name === 'MORE_MESSAGES_LOADED') return;
        if (name === 'MESSAGE_SENT' && !validSentUserIndex(args[0])) return;
        if (['MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPE_DELETED'].includes(name)) {
          try {
            const chat = hostAdapter.snapshot().chat;
            if (isStudioRewriteEvent(chat, name, args[0])) {
              // Studio sends no rewrite-saved notification after saving a stopped swipe.
              if (isStudioStoppedRewrite(chat, name, args[0])) void scheduleInspect('studioRewriteSaved');
              return;
            }
          } catch { /* Keep ordinary event handling when the context is unavailable. */ }
        }
        let tailDeletion = null;
        if (name === 'MESSAGE_DELETED' && Number.isSafeInteger(args[0]) && args[0] >= 0) {
          try {
            const captured = capture();
            if (captured.host.chat.length === args[0]) tailDeletion = { identity: captured.identity, epoch: sessionEpoch, newLen: args[0] };
          } catch { /* identity not ready: no deletion proof */ }
        }
        hostAdapter.mutationMetadata(args);
        const mayWrite = typeof allowAutomaticWrite !== 'function' || allowAutomaticWrite(name, args) === true;
        void (mayWrite ? schedule(name, tailDeletion) : scheduleInspect(name));
      });
    }
    eventSource.on('auto-rewrite-studio:rewrite-saved', detail => {
      if (!enabled()) return;
      let chat;
      try { chat = hostAdapter.snapshot().chat; } catch { return; }
      if (isStudioSavedRewrite(chat, detail)) void scheduleInspect('studioRewriteSaved');
    });
    bound = true;
    return true;
  }
  async function setEnabled(value) {
    if (value !== true) { invalidate(); return publish('disabled'); }
    return reconcile('enabled');
  }
  function adoptReachable(value) {
    if (!value?.root || !Number.isSafeInteger(value.rootRevision)) return false;
    let identity;
    try { identity = capture().identity; } catch { return false; }
    if (value.root.chatId !== identity.chatId || (cache?.rootRevision ?? 0) > value.rootRevision) return false;
    cache = value;
    const registeredMessageIndexes = new Set(migrationPartition(cache).liveFloors.map(floor => floor.hostLocator?.messageIndex));
    unregisteredCandidates = Object.freeze(unregisteredCandidates.filter(candidate => !registeredMessageIndexes.has(candidate.messageIndex)));
    if (consecutiveAssistantConfirmation) {
      const candidates = consecutiveAssistantConfirmation.candidates.filter(candidate => !registeredMessageIndexes.has(candidate.messageIndex));
      consecutiveAssistantConfirmation = candidates.some(candidate => candidate.confirmationRequired)
        ? Object.freeze({ ...consecutiveAssistantConfirmation, candidates: Object.freeze(candidates) }) : null;
    }
    if (registeredMessageIndexes.has(pending?.hostLocator?.messageIndex)) pending = null;
    lastRun = runSummary(cache.run, 'adopted');
    clearError();
    publish(reviewReason ? 'needsReview' : 'ready');
    return true;
  }
  function holdExtractionConfirmation(floorId, token) {
    if (typeof floorId !== 'string' || typeof token !== 'string' || !token
      || !cache?.floors?.some(floor => floor.id === floorId)) return null;
    const current = requestConfirmations.get(floorId) ?? new Set();
    current.add(token);
    requestConfirmations.set(floorId, current);
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      const values = requestConfirmations.get(floorId);
      if (!values) return false;
      values.delete(token);
      if (!values.size) requestConfirmations.delete(floorId);
      return true;
    };
  }
  function authorizeRealtimeOrigin({ observedChatId = null } = {}) {
    if (cache?.root || (!observedChatId && inspectedStableCount !== 1)) return false;
    try {
      const captured = capture();
      if (observedChatId && observedChatId !== captured.identity.chatId) return false;
      emptyRealtimeObservation = Object.freeze({ chatId: captured.identity.chatId, ...(observedChatId ? { preparationObserved: true } : {}) });
      return true;
    } catch { return false; }
  }
  async function confirmConsecutiveAssistants(scope) {
    if (!enabled()) return publish('disabled');
    if (activeOperation) { await activeOperation.promise; return confirmConsecutiveAssistants(scope); }
    if (!cache) await inspect('manualConfirmConsecutiveInspect', { allowCached: false });
    if (!cache) return publicState;
    const captured = capture();
    const candidates = await scanGraphCandidates(captured.host.chat, captured.identity.chatId);
    if (captured.identity.chatId !== projectedChatId || scope?.chatId !== captured.identity.chatId) return publish('stale');
    const stableCount = stableCountFor(candidates, cache.floors ?? []);
    const currentScope = confirmationScopeFor(candidates, cache.floors ?? [], stableCount);
    if (!sameConfirmationScope(scope, currentScope)) {
      updateCandidateProjection(candidates, cache.floors ?? [], stableCount);
      return publish('stale');
    }
    return reconcile('manualConfirmConsecutive', { manualConfirmation: currentScope.candidates });
  }
  async function setMemoryExcluded(messageIndex, excluded) {
    if (typeof excluded !== 'boolean' || !Number.isSafeInteger(messageIndex) || messageIndex < 0) {
      throw statusError('conflict', '待标记的消息范围无效。');
    }
    if (activeOperation || exclusionRecoveryPromise) return Object.freeze({ status: 'busy', message: '记忆正在处理，请稍后再试。' });
    const captured = capture();
    const targetMessage = captured.host.chat[messageIndex];
    const targetSnapshot = messageFloorAnchorCandidateSnapshot(targetMessage);
    if (!cache || cache.status === 'needsReview' || reviewReason) {
      return Object.freeze({ status: 'unavailable', message: '当前记忆状态尚未核对，暂时不能更改。' });
    }
    const candidates = await scanGraphCandidates(captured.host.chat, captured.identity.chatId);
    const candidateIndex = candidates.findIndex(item => item?.hostLocator?.messageIndex === messageIndex);
    const candidate = candidates[candidateIndex];
    const binding = matchFloorCandidates(cache.floors ?? [], candidates);
    const boundFloor = binding.candidateMatches.get(candidateIndex)?.floor;
    if (!candidate) return Object.freeze({ status: 'unavailable', message: '当前 AI 楼尚未进入可处理范围。' });
    if (excluded && candidate.archiveCandidate === true) {
      return Object.freeze({ status: 'rejected', message: '这楼已有记忆，不能标为不记忆；如需移除，请在酒馆删除这条消息。' });
    }
    if (excluded && cache.root) {
      const bindings = matchFloorCandidates(cache.floors ?? [], candidates);
      if (bindings.issue) return Object.freeze({ status: 'unavailable', message: '当前消息与已有记忆的对应关系需要先核对。' });
      const matched = bindings.candidateMatches.get(candidateIndex)?.floor;
      if (matched) {
        const floorId = matched.id;
        const partition = migrationPartition(cache);
        if (partition.isFrozenFloor(floorId)) return Object.freeze({ status: 'unavailable', message: '归档来源楼不能在当前聊天中更改。' });
        const hasSavedMemory = (cache.floorMemories ?? []).some(memory => memorySourceFloorIds(memory).includes(floorId));
        const hasSavedState = (cache.stateDeltas ?? []).some(delta => delta.floorId === floorId);
        if (hasSavedMemory || hasSavedState) {
          return Object.freeze({ status: 'rejected', message: '这楼已有记忆，不能标为不记忆；如需移除，请在酒馆删除这条消息。' });
        }
        let hasSavedTime = false;
        if (typeof hasTimeFloorReference === 'function') {
          try { hasSavedTime = await hasTimeFloorReference(captured.identity.chatId, floorId); }
          catch { return Object.freeze({ status: 'unavailable', message: '当前楼的时间资料尚未核对，暂时不能更改。' }); }
        }
        if (hasSavedTime) {
          return Object.freeze({ status: 'rejected', message: '这楼已有记忆，不能标为不记忆；如需移除，请在酒馆删除这条消息。' });
        }
      }
    }
    const result = await persistMessageMemoryExclusion({ hostAdapter, chatId: captured.identity.chatId, messageIndex, excluded,
      floorId: boundFloor?.id ?? null, expectedMessage: targetMessage, expectedCandidateSnapshot: targetSnapshot });
    if (result.status !== 'persisted' && !excluded) return result;
    const state = await reconcile('memoryExclusionChanged');
    // Before registration no floor ID exists. Attach the newly committed ID to
    // the same captured message; a failed save remains retryable from this button.
    if (excluded && !boundFloor && capture().identity.chatId === captured.identity.chatId) {
      const latest = await scanGraphCandidates(captured.host.chat, captured.identity.chatId);
      const matched = matchFloorCandidates(cache?.floors ?? [], latest);
      const index = latest.findIndex(item => item.hostLocator.messageIndex === messageIndex);
      const floor = matched.candidateMatches.get(index)?.floor;
      const markedSnapshot = JSON.parse(targetSnapshot);
      markedSnapshot.memoryExcluded = true;
      if (floor) await persistMessageMemoryExclusion({ hostAdapter, chatId: captured.identity.chatId, messageIndex, excluded,
        floorId: floor.id, expectedMessage: targetMessage, expectedCandidateSnapshot: JSON.stringify(markedSnapshot) });
    }
    return Object.freeze({ status: 'persisted', state });
  }
  return Object.freeze({ getActivityState: activity.getActivityState, subscribeActivity: activity.subscribeActivity,
    hasStudioBlockingActivity: () => Boolean(activeOperation || scheduled || inspectionScheduled),
    bind,
    start: () => enabled() ? reconcile('start') : Promise.resolve(publish('disabled')),
    inspect,
    captureOrphanRecoveryTarget: captureRecoveryTarget,
    recoverOrphanTailAnchor,
    recoverExcludedFloors,
    recoverTailDeletion,
    reconcile,
    refreshStatus: (reason = 'manualRefresh', { verifyRoot = false } = {}) => reconcile(reason, { verifyRoot }),
    stabilizeThrough: boundary => reconcile('earlyAssistantStarted', { stableThrough: boundary }),
    cancelEarlyStabilization,
    confirmLatest: () => pending ? reconcile('manualConfirm', { confirmLatest: true }) : Promise.resolve(publicState),
    confirmConsecutiveAssistants,
    setMemoryExcluded,
    invalidate, setEnabled, adoptReachable, holdExtractionConfirmation, authorizeRealtimeOrigin, getState: () => publicState,
    getPendingCandidate: () => pending,
    getReachable: () => cache,
    subscribe(listener) { if (typeof listener !== 'function') throw new TypeError('V3 foundation listener 必须是函数'); subscribers.add(listener); return () => subscribers.delete(listener); },
    identityProvider: () => normalizedIdentity(contextProvider),
  });
}
