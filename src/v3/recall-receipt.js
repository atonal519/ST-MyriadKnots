import { MAX_RECALL_ITEM_TEXT, MAX_RECEIPT_FLOORS, MAX_RAW_WITNESSES_PER_FLOOR } from './recall-text.js';
import { cseQuantificationFields } from './cse-quantification.js';
import { sha256 } from '../identity.js';
import { rawWitnessShape, summaryWitnessShape } from './vector-source.js';
import { sanitizeSensitiveText, sanitizeTaskMetadata } from './safe-metadata.js';
import { reservedQianshiTokenBudget, stagesWithQianshiBudget } from './recall-qianshi-material.js';

// 回执的原始签名、兼容读取和展示投影与本轮发送分开。
export const RECALL_RECEIPT_KEY = 'qqj_v3_recall_receipt';
export const RECALL_RECEIPT_SCHEMA_VERSION = 18;
export const RECALL_STRATEGY_VERSION = 'continuity-v34';
const IDENTIFIED_RECALL_STRATEGIES = [RECALL_STRATEGY_VERSION, 'continuity-v33', 'continuity-v32', 'continuity-v31', 'continuity-v30', 'continuity-v29', 'continuity-v28', 'continuity-v27', 'continuity-v26', 'continuity-v25', 'continuity-v24', 'continuity-v23', 'continuity-v22', 'continuity-v21', 'continuity-v20', 'continuity-v19', 'continuity-v18', 'continuity-v17', 'continuity-v16', 'continuity-v15', 'continuity-v14', 'continuity-v13', 'continuity-v12', 'continuity-v11'];

export const SUPPORTED_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);
const MAX_RECEIPT_STATES = 256;
const MAX_RECEIPT_CSE_CHANGES = 256;
const MAX_RECEIPT_STORYLINES = 256;
const LEGACY_MAX_RECEIPT_FLOORS = 48;
const LEGACY_MAX_RECEIPT_STATES = 24;
const LEGACY_MAX_RECEIPT_CSE_CHANGES = 24;
const LEGACY_MAX_RECEIPT_STORYLINES = 4;
const MAX_RECEIPT_STATE_PROGRESSIONS = 8;
const MAX_RECEIPT_SKIP_REASONS = 32;
const EXPANDED_RECALL_SELECTION_STRATEGIES = new Set([
  RECALL_STRATEGY_VERSION, 'continuity-v33', 'continuity-v32', 'continuity-v31', 'continuity-v30', 'continuity-v29', 'continuity-v28', 'continuity-v27', 'continuity-v26', 'continuity-v25', 'continuity-v24', 'continuity-v23', 'continuity-v22', 'continuity-v21', 'continuity-v20', 'continuity-v19', 'continuity-v18',
  'continuity-v17', 'continuity-v16', 'continuity-v15',
]);
const EXPANDED_RECALL_RECEIPT_LIMITS = Object.freeze({ expanded: true, floors: MAX_RECEIPT_FLOORS,
  states: MAX_RECEIPT_STATES, cseChanges: MAX_RECEIPT_CSE_CHANGES, combinedStatesAndChanges: MAX_RECEIPT_CSE_CHANGES,
  storylines: MAX_RECEIPT_STORYLINES });
const LEGACY_RECALL_RECEIPT_LIMITS = Object.freeze({ expanded: false, floors: LEGACY_MAX_RECEIPT_FLOORS,
  states: LEGACY_MAX_RECEIPT_STATES, cseChanges: LEGACY_MAX_RECEIPT_CSE_CHANGES,
  combinedStatesAndChanges: LEGACY_MAX_RECEIPT_CSE_CHANGES, storylines: LEGACY_MAX_RECEIPT_STORYLINES });
const CONFIGURABLE_RECALL_RECEIPT_LIMITS = Object.freeze({ ...EXPANDED_RECALL_RECEIPT_LIMITS, maxCharacters: 128000, maxTokens: 32000 });
export function recallReceiptSelectionLimits(strategyVersion) {
  if (strategyVersion === 'continuity-v34') return CONFIGURABLE_RECALL_RECEIPT_LIMITS;
  return EXPANDED_RECALL_SELECTION_STRATEGIES.has(strategyVersion) ? EXPANDED_RECALL_RECEIPT_LIMITS : LEGACY_RECALL_RECEIPT_LIMITS;
}
const RECALL_PRIORITY_STATUSES = new Set(['missing', 'empty', 'invalid', 'applied', 'timeGuard']);
const safePriorityKeys = values => Array.isArray(values) && values.length <= 8
  && values.every(key => typeof key === 'string' && /^[RC]\d{1,4}$/u.test(key))
  && new Set(values).size === values.length;
const priorityDiagnosticValid = value => value === undefined || (value && typeof value === 'object' && !Array.isArray(value)
  && RECALL_PRIORITY_STATUSES.has(value.status) && safePriorityKeys(value.keys) && safePriorityKeys(value.selectedKeys)
  && value.selectedKeys.every(key => value.keys.includes(key))
  && Number.isSafeInteger(value.ignoredCount) && value.ignoredCount >= 0 && value.ignoredCount <= 10000
  && (['missing', 'empty', 'invalid'].includes(value.status) ? value.keys.length === 0 : value.keys.length > 0));
export const clean = (value, maximum = 500) => sanitizeSensitiveText(String(value ?? '')).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maximum);
export const clone = value => structuredClone(value);
export const hashText = async value => `sha256:${await sha256(String(value ?? ''))}`;
export const isPlayableUser = message => message && message.is_user === true && message.is_system !== true && typeof message.mes === 'string' && message.mes.trim();

const legacyReceiptMaterial = receipt => [
  receipt.schemaVersion, receipt.pluginVersion, receipt.chatId, receipt.narrativeGeneration, receipt.headCheckpointId, receipt.rootRevision,
  receipt.userMessageIndex, receipt.userContentFingerprint, receipt.queryFingerprint, receipt.generationType,
  receipt.selectedFloors, receipt.selectedStates, receipt.coverage, receipt.injectionText, receipt.stages, receipt.skipReasons, receipt.completionStatus, receipt.createdAt,
];
const legacyBaseReceiptMaterial = receipt => receipt.schemaVersion >= 15 && receipt.qianshiProgress
  ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint, receipt.strategyVersion, receipt.selectedCseChanges, receipt.selectorDiagnostic, receipt.timings, receipt.storylines, receipt.timeDependencies, receipt.qianshiProgress]
  : receipt.schemaVersion >= 15
  ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint, receipt.strategyVersion, receipt.selectedCseChanges, receipt.selectorDiagnostic, receipt.timings, receipt.storylines, receipt.timeDependencies]
  : receipt.schemaVersion >= 14
  ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint, receipt.strategyVersion, receipt.selectedCseChanges, receipt.selectorDiagnostic, receipt.timings, receipt.storylines, receipt.stateProgressions, receipt.timeDependencies]
  : receipt.schemaVersion >= 13
  ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint, receipt.strategyVersion, receipt.selectedCseChanges, receipt.selectorDiagnostic, receipt.timings, receipt.storylines, receipt.stateProgressions]
  : receipt.schemaVersion >= 12
  ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint, receipt.strategyVersion, receipt.selectedCseChanges, receipt.selectorDiagnostic, receipt.timings, receipt.storylines]
  : receipt.schemaVersion >= 10
  ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint, receipt.strategyVersion, receipt.selectedCseChanges, receipt.selectorDiagnostic, receipt.timings]
  : receipt.schemaVersion >= 9 ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint, receipt.strategyVersion]
  : receipt.schemaVersion >= 8 ? [...legacyReceiptMaterial(receipt), receipt.bodyMatchFingerprint] : legacyReceiptMaterial(receipt);
const baseReceiptMaterial = receipt => receipt.schemaVersion >= 18
  ? [...legacyBaseReceiptMaterial(receipt), receipt.selectedLocationReferences, receipt.locationReferenceDependency]
  : legacyBaseReceiptMaterial(receipt);
// 删除见证是可选的签名扩展，旧回执维持原签名；只记录选中事项的删除指纹，不复制全档删除清单。
export const receiptMaterial = receipt => {
  const material = receipt.qianshiDeletionWitness === undefined ? baseReceiptMaterial(receipt) : [...baseReceiptMaterial(receipt), receipt.qianshiDeletionWitness];
  return receipt.placeWorkspaceDependency === undefined ? material : [...material, receipt.placeWorkspaceDependency, receipt.selectedPlaces ?? []];
};
export async function qianshiDeletionWitness(receipt, deletedEvents, fingerprint) {
  const matterIds = [...new Set([...(receipt.qianshiProgress?.matterIds ?? []),
    ...(receipt.timeDependencies?.reminders ?? []).map(item => item.qianshiRef?.matterId).filter(Boolean),
    ...(receipt.selectedFloors ?? []).flatMap(floor=>floor.backgroundRefs ?? []).map(ref=>ref.matterId).filter(Boolean)])];
  const byMatter = new Map();
  for (const event of deletedEvents) byMatter.set(event.matterId, [...(byMatter.get(event.matterId) ?? []), event.eventId]);
  return Promise.all(matterIds.map(async matterId => ({ matterId,
    fingerprint: await fingerprint(JSON.stringify([...(byMatter.get(matterId) ?? [])].sort())) })));
}

const boundedString = (value, maximum, { empty = false } = {}) => typeof value === 'string' && value.length <= maximum && (empty || value.length > 0);
const optionalBoundedString = (value, maximum) => value === null || boundedString(value, maximum);
const optionalSwipeId = value => value === null || nonNegativeInteger(value) || boundedString(value, 500, { empty: true });
export const nonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const optionalPositiveInteger = value => value === null || (Number.isSafeInteger(value) && value > 0);
const finiteDuration = value => Number.isFinite(value) && value >= 0;
export function timeDependenciesValid(value, { correctionLimit = MAX_RECEIPT_STATES } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.mode === 'projection') return optionalBoundedString(value.fingerprint, 200);
  const itemValid = item => item && typeof item === 'object' && !Array.isArray(item)
    && boundedString(item.itemId, 500) && boundedString(item.text, 20000)
    && optionalBoundedString(item.sourceSignature, 20000)
    && (item.qianshiRef === undefined || item.qianshiRef && typeof item.qianshiRef === 'object' && !Array.isArray(item.qianshiRef)
      && boundedString(item.qianshiRef.matterId, 500) && boundedString(item.qianshiRef.originEventId, 500));
  return value.mode === 'selected' && Array.isArray(value.corrections) && value.corrections.length <= correctionLimit
    && value.corrections.every(item => itemValid(item) && boundedString(item.key, 1600))
    && Array.isArray(value.reminders)
    && value.reminders.every(itemValid);
}
const PREPARATION_STAGES = ['identity', 'root', 'prepare', 'read', 'projection'];
const PREPARATION_DURATIONS = ['totalMs', 'budgetMs', ...PREPARATION_STAGES.map(stage => `${stage}Ms`)];
const preparationTimingsValid = value => value === undefined || (Array.isArray(value) && value.length <= 2 && value.every(item => item
  && ['source', 'commit'].includes(item.phase) && ['cached', 'fresh'].includes(item.mode)
  && PREPARATION_STAGES.includes(item.stage) && ['ready', 'inProgress', 'timeout', 'stale', 'unavailable', 'disabled'].includes(item.status)
  && PREPARATION_DURATIONS.filter(key => !(item.status === 'inProgress' && key === 'totalMs')).every(key => finiteDuration(item[key]))));
const stateChangeSideValid = (value, { identifiersRequired = false } = {}) => value === null || (value && typeof value === 'object' && !Array.isArray(value)
  && (!identifiersRequired || boundedString(value.stateId, 500))
  && (value.stateId === undefined || optionalBoundedString(value.stateId, 500))
  && (value.sourceFloorId === undefined || optionalBoundedString(value.sourceFloorId, 500))
  && (value.sourceDeltaId === undefined || optionalBoundedString(value.sourceDeltaId, 500))
  && (value.toward === undefined || optionalBoundedString(value.toward, 500))
  && boundedString(value.text, 4000) && ['private', 'observable', 'expressed', 'shared', 'authorial'].includes(value.visibility)
  && boundedString(value.reason, 4000, { empty: true }) && ['baseline', 'floor', 'reasonableProgression', 'manual'].includes(value.origin)
  && optionalBoundedString(value.towardEntityId, 500) && optionalPositiveInteger(value.sourceAssistantSeq));
function knowledgeLimitsValid(value) {
  if (value === undefined) return true;
  const sourceValid = ({ item, recent } = {}) => typeof recent === 'boolean' && item
    && boundedString(item.floorId, 500) && boundedString(item.floorMemoryId, 500)
    && Number.isSafeInteger(item.assistantSeq) && item.assistantSeq > 0
    && boundedString(recent ? item.summary : item.text, MAX_RECALL_ITEM_TEXT);
  const noteText = (text, limit) => boundedString(text, limit) && !/[\p{Cc}\p{Cf}<>＜＞{}｛｝「」『』【】\[\]［］]/u.test(text);
  const baseValid = item => item && item.reference && sourceValid(item.reference) && noteText(item.quote, 120);
  return value && Array.isArray(value.gaps) && value.gaps.length <= 12 && value.gaps.every(item => baseValid(item)
    && noteText(item.actor, 48) && noteText(item.topic, 60) && ['gap', 'old', 'partial'].includes(item.access))
    && Array.isArray(value.scopes) && value.scopes.length <= 4 && value.scopes.every(item => (item?.claim === undefined ? baseValid(item)
      : item.reference && sourceValid(item.reference) && boundedString(item.claim, 420) && !/[\p{Cc}\p{Cf}\u2028\u2029<>＜＞{}｛｝]/u.test(item.claim))
      && (item.topicOnly === undefined || item.topicOnly === true)
      && ['told', 'shown', 'written', 'overheard', 'discovered'].includes(item.channel)
      && (item.channel === 'discovered' ? item.from === null : noteText(item.from, 24))
      && Array.isArray(item.to) && item.to.length > 0 && item.to.length <= 8 && item.to.every(name => noteText(name, 24)));
}

function receiptShapeValid(receipt, { historical = false } = {}) {
  if (receipt?.placeWorkspaceDependency !== undefined && (!boundedString(receipt.placeWorkspaceDependency, 200) || !Array.isArray(receipt.selectedPlaces) || !receipt.selectedPlaces.every(value => ['manualPlace','placeFoundation'].includes(value?.kind) && boundedString(value.text, 20000) && boundedString(value.placeEntityId, 500)))) return false;
  const selectionLimits = recallReceiptSelectionLimits(receipt?.strategyVersion);
  const expandedSelection = selectionLimits.expanded;
  const maxCharacters = selectionLimits.maxCharacters ?? (expandedSelection ? 32000 : 20000);
  const maxTokens = selectionLimits.maxTokens ?? (expandedSelection ? 8000 : receipt.schemaVersion >= 15 ? 4000 : 5000);
  const receiptFloorLimit = selectionLimits.floors;
  const receiptStateLimit = selectionLimits.states;
  const receiptChangeLimit = selectionLimits.cseChanges;
  const receiptStorylineLimit = selectionLimits.storylines;
  if (receipt?.qianshiDeletionWitness !== undefined && (!Array.isArray(receipt.qianshiDeletionWitness)
    || receipt.qianshiDeletionWitness.length > 160 + receiptStateLimit
    || !receipt.qianshiDeletionWitness.every(value => value && boundedString(value.matterId, 500) && boundedString(value.fingerprint, 200)))) return false;
  if (receipt?.schemaVersion >= 14 && !timeDependenciesValid(receipt.timeDependencies, { correctionLimit: receiptStateLimit })) return false;
  const plan = receipt?.timeDependencies?.renderPlan;
  if (plan && (!knowledgeLimitsValid(plan.knowledgeLimits) || !Array.isArray(plan.floors) || plan.floors.length > receiptFloorLimit
    || (plan.entityNames !== undefined && (!Array.isArray(plan.entityNames) || plan.entityNames.length > 10000
      || !plan.entityNames.every(value => Array.isArray(value) && value.length === 2 && value.every(text => boundedString(text, 500)))))
    || !plan.floors.every(floor => Array.isArray(floor.items) && floor.items.every(item => item && (item.kind === 'manualArtifact'
      ? boundedString(item.exactText, 32000) && boundedString(item.carrier, 500) && Array.isArray(item.knownEntityIds) && item.knownEntityIds.every(id => boundedString(id, 500))
        && (item.knownEntityNames === undefined || Array.isArray(item.knownEntityNames) && item.knownEntityNames.length <= item.knownEntityIds.length
          && item.knownEntityNames.every(pair => Array.isArray(pair) && pair.length === 2 && item.knownEntityIds.includes(pair[0]) && boundedString(pair[1], 500)))
      : boundedString(item.text, MAX_RECALL_ITEM_TEXT))))
    || !nonNegativeInteger(plan.limits?.maxCharacters) || plan.limits.maxCharacters > maxCharacters
    || !nonNegativeInteger(plan.limits?.estimatedTokenBudget) || plan.limits.estimatedTokenBudget > maxTokens
    || (receipt.schemaVersion === 14 && (!nonNegativeInteger(plan.limits?.ordinaryMaxCharacters) || plan.limits.ordinaryMaxCharacters > 16000
      || !nonNegativeInteger(plan.limits?.ordinaryEstimatedTokenBudget) || plan.limits.ordinaryEstimatedTokenBudget > 4000))
    || JSON.stringify(plan).length > (selectionLimits.maxCharacters ? 600000 : 200000))) return false;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
    || !['ready', 'empty'].includes(receipt.completionStatus)
    || !boundedString(receipt.pluginVersion, 120)
    || !boundedString(receipt.chatId, 500)
    || !boundedString(receipt.narrativeGeneration, 500)
    || !boundedString(receipt.headCheckpointId, 500)
    || !Number.isSafeInteger(receipt.rootRevision) || receipt.rootRevision < 1
    || !nonNegativeInteger(receipt.userMessageIndex)
    || !boundedString(receipt.userContentFingerprint, 200)
    || !boundedString(receipt.queryFingerprint, 200)
    || (receipt.schemaVersion >= 18 && !boundedString(receipt.locationReferenceDependency, 4000, { empty: true }))
    || (receipt.schemaVersion >= 8 && !boundedString(receipt.bodyMatchFingerprint, 200))
    || (receipt.schemaVersion >= 9 && (historical
      ? ![RECALL_STRATEGY_VERSION, 'continuity-v33', 'continuity-v32', 'continuity-v31', 'continuity-v30', 'continuity-v29', 'continuity-v28', 'continuity-v27', 'continuity-v26', 'continuity-v25', 'continuity-v24', 'continuity-v23', 'continuity-v22', 'continuity-v21', 'continuity-v20', 'continuity-v19', 'continuity-v18', 'continuity-v17', 'continuity-v16', 'continuity-v15', 'continuity-v14', 'continuity-v13', 'continuity-v12', 'continuity-v11', 'continuity-v10', 'continuity-v9', 'continuity-v8', 'continuity-v7', 'continuity-v6', 'continuity-v5', 'continuity-v4', 'continuity-v3', 'continuity-v2', 'continuity-v1'].includes(receipt.strategyVersion)
      : ![RECALL_STRATEGY_VERSION, 'continuity-v33', 'continuity-v32'].includes(receipt.strategyVersion)))
    || !SUPPORTED_TYPES.has(receipt.generationType)
    || !Array.isArray(receipt.selectedFloors) || receipt.selectedFloors.length > receiptFloorLimit
    || !Array.isArray(receipt.selectedStates) || receipt.selectedStates.length > receiptStateLimit
    || !Array.isArray(receipt.skipReasons) || receipt.skipReasons.length > MAX_RECEIPT_SKIP_REASONS
    || !boundedString(receipt.injectionText, expandedSelection ? maxCharacters : ['continuity-v13', 'continuity-v12', 'continuity-v11', 'continuity-v10'].includes(receipt.strategyVersion) ? 20000 : 16000, { empty: true })
    || !boundedString(receipt.receiptFingerprint, 200)
    || !boundedString(receipt.createdAt, 100) || !Number.isFinite(Date.parse(receipt.createdAt))
    || (receipt.completionStatus === 'ready') !== Boolean(receipt.injectionText)) return false;
  if (receipt.schemaVersion >= 18 && (!Array.isArray(receipt.selectedLocationReferences) || receipt.selectedLocationReferences.length > 8
    || !receipt.selectedLocationReferences.every(value => value && typeof value === 'object' && !Array.isArray(value)
      && boundedString(value.text, 500)
      && (value.sourceFloorId === null || boundedString(value.sourceFloorId, 500))
      && (value.assistantSeq === null || optionalPositiveInteger(value.assistantSeq))
      && (value.hostLocator === null || value.hostLocator && Number.isSafeInteger(value.hostLocator.messageIndex) && value.hostLocator.messageIndex >= 0
        && optionalSwipeId(value.hostLocator.swipeId) && (value.hostLocator.selectedSwipeIndex === null || nonNegativeInteger(value.hostLocator.selectedSwipeIndex)))))) return false;
  if (receipt.schemaVersion >= 15 && receipt.qianshiProgress !== undefined && receipt.qianshiProgress !== null) {
    const value = receipt.qianshiProgress;
    if (!value || typeof value !== 'object' || Array.isArray(value) || !boundedString(value.fingerprint, 200)
      || (value.projectionVersion !== undefined && !nonNegativeInteger(value.projectionVersion))
      || !boundedString(value.text, 4000) || !Array.isArray(value.eventIds) || value.eventIds.length > 160
      || !Array.isArray(value.matterIds) || value.matterIds.length > 160
      || !value.eventIds.every(id => boundedString(id, 500)) || !value.matterIds.every(id => boundedString(id, 500))) return false;
  }
  if (!receipt.selectedFloors.every(value => value && typeof value === 'object' && !Array.isArray(value)
    && boundedString(value.floorId, 500) && boundedString(value.floorMemoryId, 500)
    && Number.isSafeInteger(value.assistantSeq) && value.assistantSeq > 0
    && (value.rawWitnesses === undefined || receipt.schemaVersion >= 17 && Array.isArray(value.rawWitnesses) && value.rawWitnesses.length > 0 && value.rawWitnesses.length <= MAX_RAW_WITNESSES_PER_FLOOR
      && value.rawWitnesses.every(witness => rawWitnessShape(witness) && witness.floorId === value.floorId && witness.floorMemoryId === value.floorMemoryId && witness.assistantSeq === value.assistantSeq))
    // schema17旧回执继续按原形状读取；新 receiptFloorRef 不再写入该历史字段。
    && (value.summaryWitnesses === undefined || receipt.schemaVersion >= 17 && Array.isArray(value.summaryWitnesses) && value.summaryWitnesses.length <= 12
      && value.summaryWitnesses.every(witness => summaryWitnessShape(witness) && witness.floorId === value.floorId && witness.floorMemoryId === value.floorMemoryId && witness.assistantSeq === value.assistantSeq))
    && Array.isArray(value.reasons) && value.reasons.length <= 32
    && value.reasons.every(reason => boundedString(reason, 500)))) return false;
  if (!receipt.selectedStates.every(value => value && typeof value === 'object' && !Array.isArray(value)
    && (!IDENTIFIED_RECALL_STRATEGIES.includes(receipt.strategyVersion) || (boundedString(value.stateId, 500) && boundedString(value.storylineId, 80)))
    && (value.stateId === undefined || optionalBoundedString(value.stateId, 500))
    && (value.sourceFloorId === undefined || optionalBoundedString(value.sourceFloorId, 500))
    && (value.sourceDeltaId === undefined || optionalBoundedString(value.sourceDeltaId, 500))
    && boundedString(value.subjectEntityId, 500) && boundedString(value.subject, 500)
    && ['core', 'adaptive', 'situational'].includes(value.layer)
    && optionalBoundedString(value.towardEntityId, 500) && optionalBoundedString(value.toward, 500)
    && boundedString(value.text, 4000) && boundedString(value.reason, 4000, { empty: true })
    && ['private', 'observable', 'expressed', 'shared', 'authorial'].includes(value.visibility)
    && (value.origin === undefined || ['baseline', 'floor', 'reasonableProgression', 'manual'].includes(value.origin))
    && optionalPositiveInteger(value.sourceAssistantSeq))) return false;
  if (receipt.schemaVersion >= 10) {
    if (!Array.isArray(receipt.selectedCseChanges) || receipt.selectedCseChanges.length > receiptChangeLimit
      || receipt.selectedStates.length + receipt.selectedCseChanges.length > selectionLimits.combinedStatesAndChanges
      || !receipt.selectedCseChanges.every(value => value && typeof value === 'object' && !Array.isArray(value)
        && boundedString(value.deltaId, 500) && boundedString(value.floorId, 500) && Number.isSafeInteger(value.assistantSeq) && value.assistantSeq > 0
        && boundedString(value.subjectEntityId, 500) && boundedString(value.subject, 500)
        && ['core', 'adaptive', 'situational'].includes(value.layer) && ['add', 'remove', 'update', 'refine'].includes(value.action)
        && (value.origin === undefined || value.origin === 'manual')
        && stateChangeSideValid(value.before, { identifiersRequired: IDENTIFIED_RECALL_STRATEGIES.includes(receipt.strategyVersion) })
        && stateChangeSideValid(value.after, { identifiersRequired: IDENTIFIED_RECALL_STRATEGIES.includes(receipt.strategyVersion) })
        && (!IDENTIFIED_RECALL_STRATEGIES.includes(receipt.strategyVersion) || boundedString(value.storylineId, 80)))) return false;
    const diagnostic = receipt.selectorDiagnostic;
    if (!diagnostic || typeof diagnostic !== 'object' || Array.isArray(diagnostic)
      || !['llm', 'fallback', 'local'].includes(diagnostic.mode)
      || !optionalBoundedString(diagnostic.code, 120) || !(diagnostic.httpStatus === null || nonNegativeInteger(diagnostic.httpStatus))
      || !optionalBoundedString(diagnostic.formatStage, 80) || !boundedString(diagnostic.finishReason, 32, { empty: true })
      || !boundedString(diagnostic.source, 80) || !boundedString(diagnostic.sourceLabel, 160) || !boundedString(diagnostic.model, 160)
      || !(diagnostic.transportAttempts === null || nonNegativeInteger(diagnostic.transportAttempts)) || !finiteDuration(diagnostic.durationMs)
      || !(diagnostic.utilityRoundTripMs === null || diagnostic.utilityRoundTripMs === undefined || finiteDuration(diagnostic.utilityRoundTripMs))
      || !(diagnostic.localSelectionMs === null || diagnostic.localSelectionMs === undefined || finiteDuration(diagnostic.localSelectionMs))
      || (IDENTIFIED_RECALL_STRATEGIES.includes(receipt.strategyVersion) && !['historyCandidateCount', 'stateCandidateCount', 'historyExcludedCount', 'stateExcludedCount', 'historyRetainedCount', 'stateRetainedCount'].every(key => diagnostic[key] === null || nonNegativeInteger(diagnostic[key])))
      || !(diagnostic.requestCharacters === null || diagnostic.requestCharacters === undefined || nonNegativeInteger(diagnostic.requestCharacters))
      || !(diagnostic.requestEstimatedTokens === null || diagnostic.requestEstimatedTokens === undefined || nonNegativeInteger(diagnostic.requestEstimatedTokens))
      || !priorityDiagnosticValid(diagnostic.priority)
      || !(diagnostic.sourceStage === undefined || boundedString(diagnostic.sourceStage, 80, { empty: true }))) return false;
    const timings = receipt.timings;
    if (!timings || typeof timings !== 'object' || Array.isArray(timings)
      || !['inputMs', 'sourceMs', 'selectorMs'].every(key => finiteDuration(timings[key]))
      || !preparationTimingsValid(timings.preparationAttempts)
      || (timings.sourceReadAttempts !== null && timings.sourceReadAttempts !== undefined
        && (typeof timings.sourceReadAttempts !== 'object' || Array.isArray(timings.sourceReadAttempts)
          || !nonNegativeInteger(timings.sourceReadAttempts.reachableReads) || !boundedString(timings.sourceReadAttempts.exitPoint, 120)))) return false;
  }
  if (receipt.schemaVersion >= 12 && (!Array.isArray(receipt.storylines) || receipt.storylines.length > receiptStorylineLimit
    || !receipt.storylines.every(value => value && typeof value === 'object' && !Array.isArray(value)
      && boundedString(value.storylineId, 80) && boundedString(value.title, 160) && boundedString(value.basis, 500))
    || new Set(receipt.storylines.map(value => value.storylineId)).size !== receipt.storylines.length
    || !receipt.selectedStates.every(value => receipt.storylines.some(line => line.storylineId === value.storylineId))
    || !receipt.selectedCseChanges.every(value => receipt.storylines.some(line => line.storylineId === value.storylineId)))) return false;
  if (receipt.schemaVersion >= 13 && receipt.schemaVersion <= 14) {
    const selectedStateKeys = new Set(receipt.selectedStates.map(value => `${value.stateId}|${value.subjectEntityId}|${value.sourceFloorId ?? ''}`));
    const selectedEvidence = new Set([
      ...receipt.selectedFloors.map(value => `history|${value.floorId}|${value.assistantSeq}`),
      ...receipt.selectedStates.map(value => `state|${value.sourceFloorId ?? ''}|${value.sourceAssistantSeq ?? ''}`),
      ...receipt.selectedCseChanges.map(value => `change|${value.floorId}|${value.assistantSeq}`),
    ]);
    if (!Array.isArray(receipt.stateProgressions) || receipt.stateProgressions.length > MAX_RECEIPT_STATE_PROGRESSIONS
      || !receipt.stateProgressions.every(value => value && typeof value === 'object' && !Array.isArray(value)
        && boundedString(value.subjectEntityId, 500) && boundedString(value.subject, 500)
        && optionalBoundedString(value.towardEntityId, 500) && optionalBoundedString(value.toward, 500)
        && boundedString(value.savedText, 4000) && ['private', 'observable', 'expressed', 'shared', 'authorial'].includes(value.visibility)
        && boundedString(value.sourceStateId, 500) && optionalBoundedString(value.sourceFloorId, 500) && optionalPositiveInteger(value.sourceAssistantSeq)
        && boundedString(value.timeBasis, 300) && boundedString(value.suggestion, 600)
        && selectedStateKeys.has(`${value.sourceStateId}|${value.subjectEntityId}|${value.sourceFloorId ?? ''}`)
        && Array.isArray(value.evidence) && value.evidence.length <= 6
        && value.evidence.every(item => item && typeof item === 'object' && !Array.isArray(item)
          && ['history', 'state', 'change'].includes(item.kind) && optionalBoundedString(item.floorId, 500)
          && optionalPositiveInteger(item.assistantSeq)
          && selectedEvidence.has(`${item.kind}|${item.floorId ?? ''}|${item.assistantSeq ?? ''}`)))) return false;
  }
  if (receipt.coverage !== null && (typeof receipt.coverage !== 'object' || Array.isArray(receipt.coverage)
    || !['stableAiFloors', 'stableThroughAssistantSeq', 'rememberedAiFloors', 'cseThroughAssistantSeq'].every(key => nonNegativeInteger(receipt.coverage[key]))
    || typeof receipt.coverage.memoryComplete !== 'boolean' || typeof receipt.coverage.cseCurrent !== 'boolean'
    || !Array.isArray(receipt.coverage.missingAssistantSeq) || receipt.coverage.missingAssistantSeq.length > 10000
    || !receipt.coverage.missingAssistantSeq.every(value => Number.isSafeInteger(value) && value > 0))) return false;
  if (receipt.stages !== null && (typeof receipt.stages !== 'object' || Array.isArray(receipt.stages)
    || !['input', 'candidates', 'dropRecent', 'dropPersistent', 'dropVisibility', 'selected'].every(key => nonNegativeInteger(receipt.stages[key]))
    || (receipt.schemaVersion >= 9 && !['recentSummaryCount', 'distantHistoryItemCount', 'stateCount'].every(key => nonNegativeInteger(receipt.stages[key])))
    || (receipt.schemaVersion >= 10 && !['currentStateCount', 'cseChangeCount'].every(key => nonNegativeInteger(receipt.stages[key])))
    || (receipt.schemaVersion >= 11 && !['linkedHistoryItemCount', 'linkedCseChangeCount', 'budgetDroppedCount', 'finalInjectionItemCount'].every(key => nonNegativeInteger(receipt.stages[key])))
    || (receipt.schemaVersion >= 12 && !['storylineCount', 'estimatedTokenCount', 'estimatedTokenBudget'].every(key => nonNegativeInteger(receipt.stages[key])))
    || (receipt.stages.qianshiTokenBudget !== undefined && (!receipt.qianshiProgress || !nonNegativeInteger(receipt.stages.qianshiTokenBudget)
      || receipt.stages.qianshiTokenBudget !== reservedQianshiTokenBudget(receipt.qianshiProgress)))
    || (receipt.schemaVersion >= 13 && receipt.schemaVersion <= 14 && !nonNegativeInteger(receipt.stages.stateProgressionCount)))) return false;
  return receipt.skipReasons.every(reason => boundedString(reason, 120));
}

export async function persistedReceiptValid(receipt, { chatId, userIndex, userFingerprint }, fingerprint = hashText) {
  try {
    const snapshot = clone(receipt);
    // 发布号保留在原签名中；复用由实际回执格式与召回策略契约决定。
    if (!receiptShapeValid(snapshot)
      || snapshot.schemaVersion !== RECALL_RECEIPT_SCHEMA_VERSION
      || snapshot.chatId !== chatId
      || snapshot.userMessageIndex !== userIndex
      || snapshot.userContentFingerprint !== userFingerprint
      || snapshot.receiptFingerprint !== await fingerprint(JSON.stringify(receiptMaterial(snapshot)))) return null;
    return snapshot;
  } catch {
    return null;
  }
}

export async function historicalSignedReceiptValid(receipt, { chatId, userIndex, userFingerprint }, fingerprint = hashText) {
  try {
    const snapshot = clone(receipt);
    if (!receiptShapeValid(snapshot, { historical: true })
      || ![6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, RECALL_RECEIPT_SCHEMA_VERSION].includes(snapshot.schemaVersion)
      || snapshot.chatId !== chatId
      || snapshot.userMessageIndex !== userIndex
      || snapshot.userContentFingerprint !== userFingerprint
      || snapshot.receiptFingerprint !== await fingerprint(JSON.stringify(receiptMaterial(snapshot)))) return null;
    return snapshot;
  } catch {
    return null;
  }
}

function receiptStateItem(value, category) {
  const { quantification, ...item } = value;
  return { ...item, ...cseQuantificationFields(value, category) };
}

export function stateFromReceipt(receipt, { generationType = receipt.generationType, restoredReceipt = false, reusedReceipt = !restoredReceipt, timings = null } = {}) {
  return Object.freeze({
    schemaVersion: receipt.schemaVersion,
    strategyVersion: receipt.strategyVersion,
    status: receipt.completionStatus,
    userMessageIndex: receipt.userMessageIndex,
    generationType,
    coverage: receipt.coverage,
    selectedFloors: Object.freeze(clone(receipt.selectedFloors ?? [])),
    selectedLocationReferences: Object.freeze(clone(receipt.selectedLocationReferences ?? [])),
    selectedPlaces: Object.freeze(clone(receipt.selectedPlaces ?? [])),
    selectedStates: Object.freeze(clone(receipt.selectedStates ?? []).map(value => receiptStateItem(value, value.layer))),
    selectedCseChanges: Object.freeze(clone(receipt.selectedCseChanges ?? []).map(value => ({ ...value,
      before: value.before ? receiptStateItem(value.before, value.layer) : null,
      after: value.after ? receiptStateItem(value.after, value.layer) : null }))),
    qianshiProgress: receipt.qianshiProgress ? Object.freeze(clone(receipt.qianshiProgress)) : null,
    // 实时楼内展示需沿用同一时间去重依据，否则千事尾块对不上会连带隐藏已召回旧事。
    timeDependencies: receipt.timeDependencies ? Object.freeze(clone(receipt.timeDependencies)) : null,
    storylines: Object.freeze(clone(receipt.storylines ?? [])),
    selectorDiagnostic: receipt.selectorDiagnostic ? Object.freeze(clone(receipt.selectorDiagnostic)) : null,
    injectionText: receipt.injectionText,
    reusedReceipt,
    restoredReceipt,
    receiptPersistence: restoredReceipt ? 'chatRecord' : receipt.receiptPersistence ?? 'chatRecord',
    stages: stagesWithQianshiBudget(receipt.stages, receipt.qianshiProgress) ?? null,
    timings: timings ? Object.freeze({ ...timings }) : receipt.timings ? Object.freeze(clone(receipt.timings)) : null,
    skipReasons: Object.freeze([...(receipt.skipReasons ?? [])]),
    error: null,
    createdAt: receipt.createdAt,
  });
}

export function legacyStateFromReceipt(receipt, { chatId, userIndex }) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
    || receipt.schemaVersion !== 4
    || receipt.chatId !== chatId
    || (receipt.userMessageIndex !== undefined && receipt.userMessageIndex !== null && receipt.userMessageIndex !== userIndex)
    || typeof receipt.injectionText !== 'string') return null;
  const selectedFloors = Array.isArray(receipt.selectedFloors) ? receipt.selectedFloors.filter(value => value && typeof value === 'object' && !Array.isArray(value)) : [];
  const selectedStates = Array.isArray(receipt.selectedStates) ? receipt.selectedStates.filter(value => value && typeof value === 'object' && !Array.isArray(value)) : [];
  return Object.freeze({
    schemaVersion: receipt.schemaVersion,
    status: receipt.injectionText ? 'ready' : 'empty',
    userMessageIndex: Number.isSafeInteger(receipt.userMessageIndex) ? receipt.userMessageIndex : null,
    generationType: SUPPORTED_TYPES.has(receipt.generationType) ? receipt.generationType : null,
    coverage: receipt.coverage && typeof receipt.coverage === 'object' && !Array.isArray(receipt.coverage) ? clone(receipt.coverage) : null,
    selectedFloors: Object.freeze(clone(selectedFloors)),
    selectedStates: Object.freeze(clone(selectedStates)),
    selectedCseChanges: Object.freeze([]),
    storylines: Object.freeze([]),
    selectorDiagnostic: null,
    injectionText: receipt.injectionText,
    reusedReceipt: false,
    restoredReceipt: true,
    legacyReadOnly: true,
    receiptPersistence: 'legacyReadOnly',
    stages: receipt.stages && typeof receipt.stages === 'object' && !Array.isArray(receipt.stages) ? clone(receipt.stages) : null,
    timings: null,
    skipReasons: Object.freeze(Array.isArray(receipt.skipReasons) ? receipt.skipReasons.filter(value => typeof value === 'string') : []),
    error: null,
    createdAt: typeof receipt.createdAt === 'string' && Number.isFinite(Date.parse(receipt.createdAt)) ? receipt.createdAt : null,
  });
}

export async function projectHistoricalRecallReceipt(message, { chatId, userMessageIndex, fingerprint = hashText } = {}) {
  if (!message || typeof message !== 'object' || typeof message.mes !== 'string'
    || typeof chatId !== 'string' || !chatId.trim()
    || !Number.isSafeInteger(userMessageIndex) || userMessageIndex < 0
    || typeof fingerprint !== 'function') return null;
  const receipt = message.extra?.[RECALL_RECEIPT_KEY];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  if ([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, RECALL_RECEIPT_SCHEMA_VERSION].includes(receipt.schemaVersion)) {
    const snapshot = await historicalSignedReceiptValid(receipt, {
      chatId: chatId.trim(),
      userIndex: userMessageIndex,
      userFingerprint: await fingerprint(message.mes),
    }, fingerprint);
    return snapshot ? stateFromReceipt(snapshot, { restoredReceipt: true }) : null;
  }
  return legacyStateFromReceipt(receipt, { chatId: chatId.trim(), userIndex: userMessageIndex });
}

export const selectorDiagnosticSnapshot = value => {
  const api = sanitizeTaskMetadata(value);
  const request = value?.semantic?.request;
  // 向量诊断进入原回执与封签，只复制白名单计数，旧回执无需新增字段。
  const projectVectorRequest = item => item && (['request', 'response', 'validation', 'complete'].includes(item.phase) || ['request_prepared', 'fetch_call_start', 'fetch_called', 'response_headers', 'response_body', 'aborted'].includes(item.pendingStage)) ? {
    phase: ['request', 'response', 'validation', 'complete'].includes(item.phase) ? item.phase : null,
    pendingStage: ['request_prepared', 'fetch_call_start', 'fetch_called', 'response_headers', 'response_body', 'complete', 'aborted'].includes(item.pendingStage) ? item.pendingStage : null,
    requestId: typeof item.requestId === 'string' && /^[a-z0-9-]{1,80}$/iu.test(item.requestId) ? item.requestId : null,
    startedAt: typeof item.startedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(item.startedAt) ? item.startedAt : null,
    inputCharacters: nonNegativeInteger(item.inputCharacters) ? item.inputCharacters : null,
    inputSha256: typeof item.inputSha256 === 'string' && /^(?:sha256:)?[a-f0-9]{64}$/u.test(item.inputSha256) ? item.inputSha256 : null,
    httpStatus: Number.isSafeInteger(item.httpStatus) && item.httpStatus >= 100 && item.httpStatus <= 599 ? item.httpStatus : null,
    deadlineMs: finiteDuration(item.deadlineMs ?? item.timeoutMs) ? item.deadlineMs ?? item.timeoutMs : null,
    timeoutMs: finiteDuration(item.timeoutMs ?? item.deadlineMs) ? item.timeoutMs ?? item.deadlineMs : null,
    elapsedMs: finiteDuration(item.elapsedMs ?? item.durationMs) ? item.elapsedMs ?? item.durationMs : null,
    durationMs: finiteDuration(item.durationMs ?? item.elapsedMs) ? item.durationMs ?? item.elapsedMs : null,
    deadlineOverrunMs: finiteDuration(item.deadlineOverrunMs) ? item.deadlineOverrunMs : null,
    lastSuccessfulStage: ['request_prepared', 'fetch_called', 'response_headers', 'response_body', 'validated'].includes(item.lastSuccessfulStage) ? item.lastSuccessfulStage : null,
    timeoutOrigin: item.timeoutOrigin === 'vector_api_deadline' ? item.timeoutOrigin : null,
    abortOrigin: ['caller_signal', 'client_abort_all', 'vector_api_deadline'].includes(item.abortOrigin) ? item.abortOrigin : null,
    abortReason: ['stopped', 'superseded', 'chatChanged', 'userChanged', 'narrativeChanged', 'disabled', 'invalidated', 'timeout', 'indexReset', 'external'].includes(item.abortReason) ? item.abortReason : null,
    result: ['running', 'succeeded', 'timeout', 'failed', 'cancelled'].includes(item.result) ? item.result : null,
    errorCode: typeof item.errorCode === 'string' && /^VECTOR_[A-Z0-9_]{1,80}$/u.test(item.errorCode) ? item.errorCode : null,
    networkCode: typeof item.networkCode === 'string' && /^(?:UND_ERR_[A-Z0-9_]{1,56}|ERR_[A-Z0-9_]{2,56}|ECONN[A-Z0-9_]{2,56}|E(?:AI_AGAIN|ADDRNOTAVAIL|AFNOSUPPORT|HOSTUNREACH|NETUNREACH|PIPE|TIMEDOUT)|ENOTFOUND|ETIMEDOUT)$/u.test(item.networkCode) ? item.networkCode : null,
    providerRequestId: typeof item.providerRequestId === 'string' && (/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(item.providerRequestId) || /^[a-f0-9]{16,64}$/iu.test(item.providerRequestId)) ? item.providerRequestId : null,
    ...Object.fromEntries(['fetchCallMs', 'responseHeadersMs', 'responseBodyMs'].map(key => [key, finiteDuration(item[key]) ? item[key] : null])),
  } : null;
  const vectorRequest = projectVectorRequest(request);
  const vectorRequestAttempts = Array.isArray(value?.semantic?.requestAttempts)
    ? value.semantic.requestAttempts.slice(0, 2).map(projectVectorRequest).filter(Boolean) : null;
  const vectorRequestCount = nonNegativeInteger(value?.semantic?.requestCount) ? Math.min(2, value.semantic.requestCount) : null;
  return Object.freeze({
    mode: ['llm', 'fallback', 'local'].includes(value?.mode) ? value.mode : 'local',
    ...(value?.stageTimings && typeof value.stageTimings === 'object' ? { stageTimings: Object.freeze(Object.fromEntries(['semanticQuery', 'candidateBuild', 'utilityTask', 'responseParse', 'localSelection'].map(key => [key, finiteDuration(value.stageTimings[key]) ? value.stageTimings[key] : null]))) } : {}),
    ...(typeof value?.pendingStep === 'string' && ['semanticQuery', 'candidateBuild', 'utilityTask', 'responseParse', 'localSelection'].includes(value.pendingStep) ? { pendingStep: value.pendingStep } : {}),
    ...(typeof value?.lastCompletedStep === 'string' && ['semanticQuery', 'candidateBuild', 'utilityTask', 'responseParse', 'localSelection'].includes(value.lastCompletedStep) ? { lastCompletedStep: value.lastCompletedStep } : {}),
    ...(value?.semantic ? { semantic: { status: clean(value.semantic.status, 80), candidateCount: Math.min(12, Math.max(0, Number(value.semantic.candidateCount) || 0)), durationMs: Math.max(0, Number(value.semantic.durationMs) || 0),
      ...(vectorRequest ? { request: vectorRequest } : {}),
      ...(vectorRequestAttempts?.length ? { requestAttempts: vectorRequestAttempts, requestCount: vectorRequestCount,
        retryOutcome: ['not_retried', 'retrying', 'retry_succeeded', 'retry_failed', 'cancelled', 'budget_exhausted'].includes(value.semantic.retryOutcome) ? value.semantic.retryOutcome : null } : {}) } } : {}),
    code: value?.code ? clean(value.code, 120) : null,
    httpStatus: Number.isSafeInteger(value?.httpStatus) && value.httpStatus >= 0 ? value.httpStatus : null,
    formatStage: value?.formatStage ? clean(value.formatStage, 80) : null,
    finishReason: clean(value?.finishReason ?? api.finishReason, 32),
    source: api.source,
    sourceLabel: api.sourceLabel,
    model: api.model,
    transportAttempts: Number.isSafeInteger(value?.transportAttempts) && value.transportAttempts >= 0 ? value.transportAttempts : api.transportAttempts,
    sourceStage: clean(value?.sourceStage ?? api.sourceStage, 80),
    requestCharacters: nonNegativeInteger(value?.requestCharacters) ? value.requestCharacters : null,
    requestEstimatedTokens: nonNegativeInteger(value?.requestEstimatedTokens) ? value.requestEstimatedTokens : null,
    // Keep this absent on older receipts; adding a default would change their sealed digest.
    ...(priorityDiagnosticValid(value?.priority) && value?.priority !== undefined ? { priority: Object.freeze({
      status: value.priority.status, keys: Object.freeze([...value.priority.keys]), selectedKeys: Object.freeze([...value.priority.selectedKeys]),
      ignoredCount: Math.min(10000, value.priority.ignoredCount),
    }) } : {}),
    durationMs: Math.max(0, Math.floor(Number(value?.durationMs) || 0)),
    utilityRoundTripMs: finiteDuration(value?.utilityRoundTripMs) ? Math.floor(value.utilityRoundTripMs) : null,
    localSelectionMs: finiteDuration(value?.localSelectionMs) ? Math.floor(value.localSelectionMs) : null,
    historyCandidateCount: nonNegativeInteger(value?.historyCandidateCount) ? value.historyCandidateCount : null,
    stateCandidateCount: nonNegativeInteger(value?.stateCandidateCount) ? value.stateCandidateCount : null,
    historyModelSelectedCount: nonNegativeInteger(value?.historyModelSelectedCount) ? value.historyModelSelectedCount : null,
    stateModelSelectedCount: nonNegativeInteger(value?.stateModelSelectedCount) ? value.stateModelSelectedCount : null,
    historyExcludedCount: nonNegativeInteger(value?.historyExcludedCount) ? value.historyExcludedCount : null,
    stateExcludedCount: nonNegativeInteger(value?.stateExcludedCount) ? value.stateExcludedCount : null,
    historyRetainedCount: nonNegativeInteger(value?.historyRetainedCount) ? value.historyRetainedCount : null,
    stateRetainedCount: nonNegativeInteger(value?.stateRetainedCount) ? value.stateRetainedCount : null,
  });
};
export const receiptTimingSnapshot = timings => Object.freeze({
  inputMs: Math.max(0, Number(timings.inputMs) || 0),
  sourceMs: Math.max(0, Number(timings.sourceMs) || 0),
  selectorMs: Math.max(0, Number(timings.selectorMs) || 0),
  ...(timings.sourceReadAttempts ? { sourceReadAttempts: clone(timings.sourceReadAttempts) } : {}),
  ...(timings.preparationAttempts ? { preparationAttempts: clone(timings.preparationAttempts) } : {}),
});
