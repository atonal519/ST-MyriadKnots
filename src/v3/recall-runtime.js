import { cseQuantificationFields } from './cse-quantification.js';
import { createProjectionCheck, observeRecallWork } from './recall-time-check.js';
import { beginTimeCommit, timeCommitCurrent, blockFrozenTime, projectionWitness } from './recall-time-audit.js';
import { createModelAudit } from './recall-model-audit.js';
import { captureFrozenTime, checkFrozenTime, verifyTimeRemoval, verifyBatchInputs, multiBatch } from './recall-frozen-time.js';
import { createSelectionEvidence, matchesReplay, sameReminderInputs, matchesExcludedReplay, verifyPair } from './recall-selection-evidence.js';
import { pairedReceiptMatches } from './recall-pair-proof.js';
import { ttDaily } from '../tt-daily.js';
import { identityProjectionMembers, resolveIdentityEntityId, isIdentityDeleted } from './entity-identity.js';
import { readManualArtifactBlocks, RECALL_KNOWLEDGE_GUIDANCE, RECALL_COMPACT_KNOWLEDGE_GUIDANCE } from './recall-text.js';
import { rawWitnessValid, summaryWitnessShape, summaryWitnessValid } from './vector-source.js';
import { sanitizeTaskMetadata } from './safe-metadata.js';
import { projectRecallSource, readRecallSource, recallBodyFloorIds, stateSourceProof, isolateRecallAuxiliarySources, withFrozenPlaceCorrections,
  shouldRefreshRecallPlaceCorrections } from './recall-source.js';
import { placeWorkspaceDependency } from './place-foundation.js';
import { buildRecallQueryContext, buildRecallQueryFrame, estimateRecallTokens, recallBudget, CSE_RECALL_KNOWLEDGE_BOUNDARY, LEGACY_CSE_RECALL_KNOWLEDGE_BOUNDARY } from './recall-selector.js';
import { selectRecallWithLlm } from './recall-llm-selector.js';
import { isAssistantMessage, isConfirmedGenerationPlaceholder, selectAssistantMessage } from './foundation-domain.js';
import { memoryCoverageHostBindings } from './memory-coverage.js';
import { inspectMessageFloorAnchor } from './message-floor-anchor.js';
import { sanitizeMemoryContent } from '../memory-content-sanitizer.js';
import { PREQUEL_METADATA_KEY, PREQUEL_PROMPT_SLOT, selectPrequel } from './recall-prequel.js';
import { publicErrorMessage } from '../public-error.js';
import { normalizeAutoHideKeepAiCount, normalizeRecallTokenLimit } from '../settings.js';
import { createSendTimeline } from './send-timeline.js';
import { createRecallRequestDiagnostic } from './recall-request-diagnostic.js';
import { MIGRATION_ALIAS_KEY, migrationPartition } from './migration-prefix.js';
import { readLocationReference } from './location-reference.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';
import { capturePrecedingUserInputFromSnapshot } from './user-input-source.js';
import { clockContentWitness, currentBodyClock } from './time-body.js';
import { hasLegacyStudioRewriteRuntime, hasStudioFeedbackTail, isStudioFeedbackMessage, isStudioRewriteEvent, studioUsesPreparedRecall, withoutStudioTemporaryMessages } from './studio-message.js';
import { qianshiRecallPendingHeader, QIANSHI_RECALL_PENDING_HEADER, QIANSHI_RECALL_PROJECTION_VERSION } from './qianshi-domain.js';
import { nonNegativeInteger, isPlayableUser, selectorDiagnosticSnapshot, receiptTimingSnapshot, clean, clone, hashText, recallReceiptSelectionLimits, RECALL_RECEIPT_KEY, receiptMaterial, persistedReceiptValid, qianshiDeletionWitness, timeDependenciesValid, SUPPORTED_TYPES, stateFromReceipt, RECALL_RECEIPT_SCHEMA_VERSION, RECALL_STRATEGY_VERSION, historicalSignedReceiptValid, legacyStateFromReceipt } from './recall-receipt.js';
import { unchangedQianshiRows, removeQianshiProgress, filterFrozenQianshiText, qianshiProgressScopeLine, reservedQianshiTokenBudget, qianshiBlock, appendQianshiProgress, stagesWithQianshiBudget, stagesWithoutQianshi, qianshiProgressCurrent } from './recall-qianshi-material.js';
import { withoutStaleTime, refreshAuxiliaryReceipt, refreshFrozenManualCse, refreshFrozenManualSummaries, selectedManualTimeScope, refreshFrozenManualTime, timeDependenciesCurrent, receiptFloorRef } from './recall-material-refresh.js';
export { RECALL_RECEIPT_KEY, RECALL_RECEIPT_SCHEMA_VERSION, RECALL_STRATEGY_VERSION, projectHistoricalRecallReceipt, recallReceiptSelectionLimits } from './recall-receipt.js';
export { renderedQianshiProgressText } from './recall-qianshi-material.js';

export const RECALL_PROMPT_SLOT = 'qqj_v3_recalled_context';
const RECALL_PROMPT_DEPTH = 2;
const MAX_STOPPED_GENERATION_CHAINS = 16;
// 单次来源准备共用一个期限覆盖身份、root、读取与投影；期限内结束仍须完成后续来源版本核验。
const DEFAULT_PREPARATION_TIMEOUT_MS = 120000;
const DEFAULT_COMMIT_TIME_TIMEOUT_MS = 15000;
const AUXILIARY_PREPARATION_TIMEOUT_MS = 8000;
const nowIso = now => { const value = now()?.toISOString?.() ?? String(now()); if (!Number.isFinite(Date.parse(value))) throw new TypeError('V3_RECALL_TIME_INVALID'); return value; };
const currentChatId = snapshot => String(snapshot?.context?.chatMetadata?.qianqianjie?.chatId ?? '').trim();
const currentHostChatId = snapshot => String(snapshot?.chatId ?? snapshot?.context?.chatId ?? snapshot?.context?.getCurrentChatId?.() ?? '').trim();
const currentPrequelText = snapshot => typeof snapshot?.context?.chatMetadata?.[PREQUEL_METADATA_KEY] === 'string' ? snapshot.context.chatMetadata[PREQUEL_METADATA_KEY] : '';
const FINAL_REASONS = new Set(['chatChanged', 'userChanged', 'narrativeChanged', 'selectedRefsChanged', 'sourceStale', 'sourceUnavailable', 'stopped', 'superseded', 'disabled']);

function latestUser(snapshot) {
  const chat = snapshot?.chat ?? [];
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (isPlayableUser(chat[index]) && !isStudioFeedbackMessage(chat, index)) return { index, message: chat[index] };
  }
  return null;
}

function previousVisibleUserText(snapshot, userIndex, sanitizerOptions) {
  for (let index = userIndex - 1; index >= 0; index -= 1) {
    const message = snapshot.chat?.[index];
    if (!isPlayableUser(message) || message.is_hidden === true || message.hidden === true
      || isStudioFeedbackMessage(snapshot.chat, index)) continue;
    return sanitizeMemoryContent(message.mes, sanitizerOptions).normalize('NFKC').replace(/<[^>]*>/g, ' ')
      .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
  }
  return '';
}

function recallFrameAssistantContents(coreChat, sanitizerOptions, canonicalByRaw = null) {
  const canonicalByIndex = new Map();
  // 先按原 frame 定位所需 AI，再清洗完整原文，避免排除块占掉正文截断额度。
  for (const message of buildRecallQueryFrame({ coreChat, assistantTurns: 1, canonicalAssistantByCoreIndex: new Map() }).messages) {
    if (message.role !== 'assistant') continue;
    const raw = String(coreChat[message.index].mes ?? '').replace(/\r\n?/g, '\n');
    const canonical = sanitizeMemoryContent(raw, sanitizerOptions);
    canonicalByIndex.set(message.index, canonical);
    canonicalByRaw?.set(raw, canonical);
  }
  return canonicalByIndex;
}
const liveRecallFrameKey = (snapshot, sanitizerOptions) => {
  const coreChat = withoutStudioTemporaryMessages(snapshot?.chat);
  const canonicalAssistantByCoreIndex = recallFrameAssistantContents(coreChat, sanitizerOptions);
  const frame = buildRecallQueryFrame({ coreChat, assistantTurns: 1, canonicalAssistantByCoreIndex });
  const messages = frame.messages.map(message => [message.role, message.text]);
  if (!frame.messages.some(message => message.role === 'user' && message.index !== frame.latestUserCoreIndex && message.text)) {
    const user = latestUser(snapshot);
    if (user) messages.unshift(['previousUser', previousVisibleUserText(snapshot, user.index, sanitizerOptions)]);
  }
  return JSON.stringify(messages);
};
function captureLatestLocationReference(snapshot, sanitizerOptions, maximumFloors, beforeIndex = Infinity) {
  const chat = Array.isArray(snapshot?.chat) ? snapshot.chat : [];
  let visible = 0;
  for (let index = Math.min(chat.length - 1, beforeIndex - 1); index >= 0 && visible < normalizeAutoHideKeepAiCount(maximumFloors); index -= 1) {
    const message = chat[index];
    if (!message || message.is_system === true || message.is_hidden === true || message.hidden === true) continue;
    if (message.is_user === false && (hasStudioFeedbackTail(chat, index - 1) || isConfirmedGenerationPlaceholder(chat, index))) continue;
    if (message.is_user === false && isMemoryExcludedMessage(message)) continue;
    const selected = selectAssistantMessage(message);
    if (!selected?.rawContent?.trim() || !sanitizeMemoryContent(selected.rawContent, sanitizerOptions)) continue;
    visible += 1;
    const values = readLocationReference(selected.rawContent) ?? [];
    if (!values.length) return null;
    return Object.freeze({ values, hostLocator: Object.freeze({ messageIndex: index,
      swipeId: selected.swipeId ?? null, selectedSwipeIndex: selected.selectedSwipeIndex ?? null }) });
  }
  return null;
}

function locationReferenceDependencyMatches(saved, current) {
  if (saved === JSON.stringify(current)) return true;
  if (current !== null) return false;
  // 已验签的旧空占位只代表无地点，不因当时消息定位不同而重选。
  try { const value = JSON.parse(saved); return Array.isArray(value?.values) && value.values.length === 0; }
  catch { return false; }
}

function receiptLocationMatches(receipt, current) {
  return receipt.schemaVersion >= 18 ? locationReferenceDependencyMatches(receipt.locationReferenceDependency, current)
    : !current?.values?.length;
}

function studioLocationScope(receipt, userIndex, messageId) {
  if (receipt.generationType !== 'continue' || receipt.schemaVersion < 18) return userIndex;
  // A continuation may already have used a location on the assistant reply it extended.
  try {
    const index = JSON.parse(receipt.locationReferenceDependency)?.hostLocator?.messageIndex;
    if (Number.isSafeInteger(index) && index > userIndex && index <= messageId) return index + 1;
  } catch { /* The dependency comparison rejects an unreadable saved value. */ }
  return userIndex;
}

// 仅对当前新算的一轮，在已核实的新根上认领同楼、同义且唯一的自动状态。
// 不跨楼、不替换已变化的内容，不处理手工状态、历史变化或冻结回执。
function equivalentStateRebinder(original, current, verification, time, snapshot, guards) {
  if (verification?.rootVerified !== true || !Number.isSafeInteger(original.rootRevision)
    || !Number.isSafeInteger(current.rootRevision) || current.rootRevision <= original.rootRevision
    || current.chatId !== original.chatId || current.narrativeGeneration !== original.narrativeGeneration) return null;
  const before = stateSourceProof(original), after = stateSourceProof(current);
  if (!before || before.baselineId !== after?.baselineId || original.migrationDescriptor || current.migrationDescriptor) return null;
  let oldNames, newNames, refsBefore, refsAfter;
  const sameIdentity = id => {
    const left = original.identityProjection, right = current.identityProjection;
    if (isIdentityDeleted(id, left) || isIdentityDeleted(id, right)
      || resolveIdentityEntityId(id, left) !== id || resolveIdentityEntityId(id, right) !== id) return false;
    const oldIds = new Set(identityProjectionMembers(id, left));
    const newIds = identityProjectionMembers(id, right);
    return oldIds.size === newIds.length && newIds.every(item => oldIds.has(item)
      && left?.identityRedirectsByEntityId?.[item] === right?.identityRedirectsByEntityId?.[item]);
  };
  return async (value, previousItems, items, sameQuantification) => {
    if (!value.stateId || !value.sourceFloorId || !value.sourceDeltaId || !Number.isSafeInteger(value.sourceAssistantSeq)
      || !['floor', 'reasonableProgression'].includes(value.origin) || !Array.isArray(items)) return null;
    if (time?.corrections?.some(item => item.key.startsWith(value.stateId + '|'))) return null;
    oldNames ??= new Map(original.entities.map(entity => [entity.entityId, entity.displayName]));
    newNames ??= new Map(current.entities.map(entity => [entity.entityId, entity.displayName]));
    const named = (id, name) => name && oldNames.get(id) === name && newNames.get(id) === name && sameIdentity(id);
    if (!named(value.subjectEntityId, value.subject) || (value.towardEntityId && !named(value.towardEntityId, value.toward))) return null;
    const same = item => item.sourceFloorId === value.sourceFloorId && item.origin === value.origin
      && item.sourceAssistantSeq === value.sourceAssistantSeq && item.towardEntityId === (value.towardEntityId ?? null)
      && item.text === value.text && item.visibility === value.visibility && item.reason === value.reason
      && sameQuantification(item);
    const previous = previousItems?.filter(same);
    const next = items.filter(same);
    if (previous?.length !== 1 || next.length !== 1 || previous[0].stateId !== value.stateId
      || previous[0].sourceDeltaId !== value.sourceDeltaId || !next[0].stateId || !next[0].sourceDeltaId
      || items.some(item => item !== next[0] && (item.stateId === value.stateId || item.stateId === next[0].stateId))) return null;
    const id = value.sourceFloorId;
    if (before.blockedFloors.has(id) || after.blockedFloors.has(id)) return null;
    refsBefore ??= new Map(original.bodyMatchRefs.map(ref => [ref.floorId, ref]));
    refsAfter ??= new Map(current.bodyMatchRefs.map(ref => [ref.floorId, ref]));
    const old = refsBefore.get(id), ref = refsAfter.get(id);
    if (!sameBodyRef(old, ref) || old.frozen || ref.frozen || ref.assistantSeq !== value.sourceAssistantSeq
      || !ref.floorMemoryId || ref.floorMemoryId !== old.floorMemoryId) return null;
    if (!guards.has(id)) {
      const locator = ref.hostLocator;
      const message = snapshot.chat?.[locator.messageIndex], selected = selectAssistantMessage(message);
      const anchor = inspectMessageFloorAnchor(message, current.chatId);
      if (!selected || isMemoryExcludedMessage(message) || selected.swipeId !== locator.swipeId
        || selected.selectedSwipeIndex !== locator.selectedSwipeIndex
        || !(anchor.status === 'none' || (anchor.status === 'valid' && anchor.anchor.floorId === id))
        || await hashText(selected.rawContent) !== ref.rawFingerprint) return null;
      guards.set(id, { message, locator, body: selected.rawContent, marker: anchor.status });
    }
    return { ...value, stateId: next[0].stateId, sourceDeltaId: next[0].sourceDeltaId };
  };
}

function reboundFloorsCurrent(guards, chatId, snapshot) {
  for (const [id, row] of guards) {
    const message = snapshot.chat?.[row.locator.messageIndex], selected = selectAssistantMessage(message);
    const anchor = inspectMessageFloorAnchor(message, chatId);
    if (message !== row.message || !selected || isMemoryExcludedMessage(message)
      || selected.rawContent !== row.body || selected.swipeId !== row.locator.swipeId
      || selected.selectedSwipeIndex !== row.locator.selectedSwipeIndex || anchor.status !== row.marker
      || (anchor.status === 'valid' && anchor.anchor.floorId !== id)) return false;
  }
  return true;
}

// Explain only the first rejection, after the exact match and any permitted
// rebind have failed. No reads or state from this comparison authorize a match.
function explainStateMismatch(value, subject, migrated) {
  if (!value || !['core', 'adaptive', 'situational'].includes(value.layer)) return null;
  if (!subject) return 'subject';
  const items = subject[value.layer];
  if (!Array.isArray(items) || !items.length) return 'missing';
  const difference = item => {
    if ((value.origin !== undefined && item.origin !== value.origin) || item.visibility !== value.visibility
      || item.towardEntityId !== (value.towardEntityId ?? null)) return 'scope';
    if (item.text !== value.text || item.reason !== value.reason) return 'content';
    if (JSON.stringify(item.quantification ?? null) !== JSON.stringify(value.quantification ?? null)) return 'quantity';
    if (item.sourceAssistantSeq !== (value.sourceAssistantSeq ?? null)
      || (item.sourceFloorId ?? null) !== (value.sourceFloorId ?? null)) return 'source';
    return null;
  };
  let exactDifference, equivalents = 0;
  for (const item of items) {
    const diff = difference(item);
    if (value.stateId && item.stateId === value.stateId) {
      if (exactDifference !== undefined) return 'ambiguous';
      exactDifference = diff;
    }
    if (!diff && ++equivalents > 1) return 'ambiguous';
  }
  if (exactDifference) return exactDifference;
  if (!equivalents) return 'missing';
  return migrated ? 'migration' : 'reference';
}

async function sourceRefsValid(receipt, source, original, onInvalid = () => {}, selectedFloorsForValidation = null, rebindState = null) {
  // 失败回调只附带首个可定位引用，不参与下面的布尔判定或读取链。
  const fail = (reference, value, subject) => { try { onInvalid(reference, value, subject); } catch { /* 诊断不能改变来源校验结果。 */ } return false; };
  if (!Array.isArray(source?.floorMemories) || !Array.isArray(source?.currentState) || !Array.isArray(receipt?.selectedFloors) || !Array.isArray(receipt?.selectedStates) || !Array.isArray(receipt?.selectedCseChanges)) return fail({ step: 'shape' });
  const sourceChanges = Array.isArray(source.cseChanges) ? source.cseChanges : [];
  const memories = new Map(source.floorMemories.map(memory => [`${memory.floorId}|${memory.floorMemoryId}|${memory.assistantSeq}`, memory]));
  for (let index = 0; index < receipt.selectedFloors.length; index += 1) {
    const value = receipt.selectedFloors[index];
    if (!value || typeof value !== 'object') return fail({ step: 'selectedReference', kind: 'floor', index });
    if (value.rawWitnesses?.length) {
      // 原文成员楼以实际楼号展示，所有权仍核对归档记忆；见证随回执签名并重新核验。
      for (let witnessIndex = 0; witnessIndex < value.rawWitnesses.length; witnessIndex += 1) {
        const witness = value.rawWitnesses[witnessIndex];
        if (witness.floorId !== value.floorId || witness.assistantSeq !== value.assistantSeq || witness.floorMemoryId !== value.floorMemoryId
          || !await rawWitnessValid(witness, source)) {
          return fail({ step: 'selectedReference', kind: 'rawWitness', index, witnessIndex, floorId: value.floorId, floorMemoryId: value.floorMemoryId,
            assistantSeq: value.assistantSeq, memoryFloorId: witness?.memoryFloorId });
        }
      }
      // 首次提交中的混合楼还依赖摘要/事实；原文见证不能替它们沿用已替换的归档版本。
      const selectedItems = selectedFloorsForValidation?.find(floor => floor?.floorId === value.floorId)?.items ?? [];
      if (selectedItems.some(item => !item.rawWitness) && !memories.has(`${value.floorId}|${value.floorMemoryId}|${value.assistantSeq}`)) {
        return fail({ step: 'selectedReference', kind: 'floor', index, floorId: value.floorId, floorMemoryId: value.floorMemoryId, assistantSeq: value.assistantSeq });
      }
    } else if (!memories.has(`${value.floorId}|${value.floorMemoryId}|${value.assistantSeq}`)) return fail({ step: 'selectedReference', kind: 'floor', index, floorId: value.floorId, floorMemoryId: value.floorMemoryId, assistantSeq: value.assistantSeq });
    // schema17旧回执可能含摘要向量见证；只按当前摘要校验其历史可恢复性。
    for (let witnessIndex = 0; witnessIndex < (value.summaryWitnesses ?? []).length; witnessIndex += 1) {
      const witness = value.summaryWitnesses[witnessIndex];
      if (!summaryWitnessShape(witness) || witness.floorId !== value.floorId || witness.assistantSeq !== value.assistantSeq
        || witness.floorMemoryId !== value.floorMemoryId || !memories.has(`${witness.memoryFloorId}|${witness.floorMemoryId}|${witness.memoryAssistantSeq}`)
        || !await summaryWitnessValid(witness, source)) return fail({ step: 'selectedReference', kind: 'summaryWitness', index, witnessIndex,
          floorId: value.floorId, floorMemoryId: value.floorMemoryId, assistantSeq: value.assistantSeq, memoryFloorId: witness?.memoryFloorId });
    }
  }
  const subjects = new Map(source.currentState.map(subject => [subject.subjectEntityId, subject]));
  const originalSubjects = new Map(original.currentState.map(subject => [subject.subjectEntityId, subject]));
  for (let index = 0; index < receipt.selectedStates.length; index += 1) {
    const value = receipt.selectedStates[index];
    let valid = Boolean(value && typeof value === 'object' && ['core', 'adaptive', 'situational'].includes(value.layer));
    const subject = value && typeof value === 'object' ? subjects.get(value.subjectEntityId) : null;
    // 预算可撤掉回执里的数字，核验仍以选材时同一条状态为准。
    const previousItems = valid ? originalSubjects.get(value.subjectEntityId)?.[value.layer] : null;
    const originalState = value?.stateId && !value.quantification
      ? previousItems?.find(item => item.stateId === value.stateId
        && (item.sourceFloorId ?? null) === (value.sourceFloorId ?? null) && (item.sourceDeltaId ?? null) === (value.sourceDeltaId ?? null))
      : null;
    const quantity = value?.quantification ?? originalState?.quantification;
    const sameQuantification = item => !(quantity || item.quantification)
      || JSON.stringify(quantity ?? null) === JSON.stringify(item.quantification ?? null);
    valid = valid && Array.isArray(subject?.[value.layer]) && subject[value.layer].some(item => (
      item.text === value.text && item.visibility === value.visibility && item.reason === value.reason
      && (value.origin === undefined || item.origin === value.origin)
      && item.towardEntityId === (value.towardEntityId ?? null) && item.sourceAssistantSeq === (value.sourceAssistantSeq ?? null)
      && sameQuantification(item)
      && (!value.stateId || (item.stateId === value.stateId && (item.sourceFloorId ?? null) === (value.sourceFloorId ?? null) && (item.sourceDeltaId ?? null) === (value.sourceDeltaId ?? null)))
    ));
    if (!valid && value && rebindState) {
      const replacement = await rebindState(value, previousItems, subject?.[value.layer], sameQuantification);
      if (replacement) { receipt.selectedStates[index] = replacement; valid = true; }
    }
    if (!valid) return fail({ step: 'selectedReference', kind: 'state', index, subjectEntityId: value?.subjectEntityId, layer: value?.layer,
      stateId: value?.stateId, sourceFloorId: value?.sourceFloorId, sourceDeltaId: value?.sourceDeltaId, sourceAssistantSeq: value?.sourceAssistantSeq }, value, subject);
  }
  const stateEqual = (left, right) => left === null ? right === null : Boolean(right
    && left.text === right.text && left.visibility === right.visibility && left.reason === right.reason
    && left.origin === right.origin && (left.towardEntityId ?? null) === (right.towardEntityId ?? null)
    && (left.sourceAssistantSeq ?? null) === (right.sourceAssistantSeq ?? null)
    && (!left.stateId || (left.stateId === right.stateId && (left.sourceFloorId ?? null) === (right.sourceFloorId ?? null) && (left.sourceDeltaId ?? null) === (right.sourceDeltaId ?? null))));
  const entityNames = new Map((source.entities ?? []).map(entity => [entity.entityId, entity.displayName]));
  for (let index = 0; index < receipt.selectedCseChanges.length; index += 1) {
    const value = receipt.selectedCseChanges[index];
    if (!(value.subject === entityNames.get(value.subjectEntityId) && sourceChanges.some(change => change.deltaId === value.deltaId
    && change.floorId === value.floorId && change.assistantSeq === value.assistantSeq
    && change.subjectEntityId === value.subjectEntityId && change.layer === value.layer && change.action === value.action
    && stateEqual(value.before, change.before) && stateEqual(value.after, change.after)))) return fail({ step: 'selectedReference', kind: 'cseChange', index,
      deltaId: value?.deltaId, floorId: value?.floorId, assistantSeq: value?.assistantSeq, subjectEntityId: value?.subjectEntityId, layer: value?.layer, action: value?.action });
  }
  return true;
}

function selectedSourceFloors({ selectedFloors = [], selectedStates = [], selectedCseChanges = [] }, source) {
  const floorIds = new Map();
  let reference;
  const addId = id => {
    if (typeof id === 'string' && id && !floorIds.has(id)) floorIds.set(id, reference);
  };
  const deltaFloorIds = new Map((source?.cseChanges ?? []).map(change => [change.deltaId, change.floorId]));
  const memoriesByAnchor = new Map((source?.floorMemories ?? []).map(memory => [memory.floorId, memory]));
  const memoriesByRef = new Map((source?.floorMemories ?? []).map(memory => [`${memory.floorId}|${memory.floorMemoryId}`, memory]));
  const addMemory = memory => {
    for (const floorId of memory?.sourceFloorIds?.length ? memory.sourceFloorIds : [memory?.floorId]) {
      addId(floorId);
    }
  };
  const addFloor = value => {
    if (typeof value !== 'string' || !value) return;
    addId(value);
    addMemory(memoriesByAnchor.get(value));
  };
  const addDelta = value => addFloor(deltaFloorIds.get(value));
  for (const [index, value] of selectedFloors.entries()) {
    reference = { kind: 'floor', index };
    if (value?.rawWitnesses?.length) { for (const witness of value.rawWitnesses) addId(witness.floorId); }
    const memory = memoriesByRef.get(`${value?.floorId}|${value?.floorMemoryId}`);
    if (memory) addMemory(memory); else addFloor(value?.floorId);
  }
  for (const [index, value] of selectedStates.entries()) {
    reference = { kind: 'state', index };
    addFloor(value?.sourceFloorId); addDelta(value?.sourceDeltaId);
  }
  for (const [index, value] of selectedCseChanges.entries()) {
    reference = { kind: 'cseChange', index };
    addFloor(value?.floorId);
    addFloor(value?.before?.sourceFloorId); addDelta(value?.before?.sourceDeltaId);
    addFloor(value?.after?.sourceFloorId); addDelta(value?.after?.sourceDeltaId);
  }
  return floorIds;
}

function markerPositions(chat, chatId, floorIds) {
  const positions = new Map();
  if (!floorIds.size) return positions;
  for (const [index, message] of chat.entries()) {
    if (!selectAssistantMessage(message)) continue;
    const marker = inspectMessageFloorAnchor(message, chatId);
    if (marker.status !== 'valid' || !floorIds.has(marker.anchor.floorId)) continue;
    const matches = positions.get(marker.anchor.floorId) ?? [];
    matches.push(index);
    positions.set(marker.anchor.floorId, matches);
  }
  return positions;
}

function swipeChanged(selected, locator) {
  return selected.swipeId !== locator.swipeId || selected.selectedSwipeIndex !== locator.selectedSwipeIndex;
}

function replyIssue(message, chatId, floorId, locator, vectorBody) {
  if (isMemoryExcludedMessage(message)) return 'sourceExcluded';
  const selected = selectAssistantMessage(message);
  if (!selected) return 'replyUnavailable';
  if (swipeChanged(selected, locator)) return 'swipeChanged';
  if (vectorBody !== undefined && selected.rawContent !== vectorBody) return 'vectorBodyChanged';
  const marker = inspectMessageFloorAnchor(message, chatId);
  if (marker.status === 'foreign') return 'foreignMarker';
  if (marker.status === 'invalid') return 'invalidMarker';
  if (marker.status === 'valid' && marker.anchor.floorId !== floorId) return 'markerRebound';
  return null;
}

function missingSourceIssue(floorId, previous, snapshot, chatId, matches = []) {
  if (!previous) return { reason: 'missingBodyRef' };
  if (!Array.isArray(snapshot?.chat)) return { reason: 'chatUnavailable' };
  if (matches.length > 1) return { reason: 'duplicateMarker', messageIndex: matches[0], otherMessageIndex: matches[1] };
  const previousMessageIndex = previous.hostLocator.messageIndex;
  const position = matches[0] ?? previousMessageIndex;
  const issue = replyIssue(snapshot.chat[position], chatId, floorId, previous.hostLocator);
  return { reason: issue ?? 'bindingLost', ...(matches.length ? { messageIndex: position } : { previousMessageIndex }) };
}

function failedReferenceIssue(reference, receipt, original, current, snapshot) {
  if (!reference || !Number.isSafeInteger(reference.index)) return {};
  const key = { state: 'selectedStates', cseChange: 'selectedCseChanges', floor: 'selectedFloors',
    rawWitness: 'selectedFloors', summaryWitness: 'selectedFloors' }[reference.kind];
  const item = receipt[key]?.[reference.index];
  if (!item) return {};
  // 合并稿或状态可能实际失去了某个成员楼，锚点仍正常。
  const dependencies = selectedSourceFloors({ [key]: [item] }, original);
  const currentRefs = new Map((current.bodyMatchRefs ?? []).map(ref => [ref.floorId, ref]));
  const lost = original.bodyMatchRefs?.find(ref => dependencies.has(ref.floorId) && !currentRefs.has(ref.floorId));
  if (lost) {
    const matches = markerPositions(snapshot?.chat ?? [], original.chatId, new Set([lost.floorId])).get(lost.floorId);
    return missingSourceIssue(lost.floorId, lost, snapshot, original.chatId, matches);
  }
  const ref = currentRefs.get(reference.floorId ?? reference.sourceFloorId);
  return ref ? { messageIndex: ref.hostLocator.messageIndex } : {};
}

function captureSelectedSourceGuards(receipt, source, snapshot, original) {
  if (source?.readiness?.hostConfirmed !== true) return { guards: [] };
  const expected = selectedSourceFloors(receipt, source);
  const initial = selectedSourceFloors(receipt, original);
  const initialBodies = recallBodyFloorIds(original);
  const currentBodies = recallBodyFloorIds(source);
  // 人工稿可独立于原楼存在。选材时有正文依据的项在提交时仍须核验。
  for (const [id, reference] of initial) {
    if (initialBodies?.has(id) && !expected.has(id)) expected.set(id, reference);
  }
  const vectorFloors = new Set(receipt.selectedFloors.flatMap(item => (item.rawWitnesses ?? []).map(witness => witness.floorId)));
  const candidates = memoryCoverageHostBindings(source.readiness)?.candidateByFloorId;
  const refs = new Map((source.bodyMatchRefs ?? []).map(ref => [ref.floorId, ref]));
  const priorRefs = new Map((original.bodyMatchRefs ?? []).map(ref => [ref.floorId, ref]));
  const partition = migrationPartition(source);
  const guards = [];
  if (expected.size && !Array.isArray(snapshot?.chat)) return { reason: 'chatUnavailable' };
  for (const [floorId, reference] of expected) {
    if (partition.isFrozenFloor(floorId)) continue;
    if (currentBodies && !currentBodies.has(floorId) && initialBodies && !initialBodies.has(floorId)
      && initial.has(floorId) && !vectorFloors.has(floorId)) continue;
    const ref = refs.get(floorId);
    if (!ref) {
      const matches = markerPositions(snapshot.chat, original.chatId, new Set([floorId])).get(floorId);
      const { reason, ...position } = missingSourceIssue(floorId, priorRefs.get(floorId), snapshot, original.chatId, matches);
      return { reason, reference: { ...reference, ...position } };
    }
    const { messageIndex } = ref.hostLocator;
    const message = snapshot.chat[messageIndex];
    const vectorBody = vectorFloors.has(floorId) ? candidates?.get(floorId)?.rawContent : undefined;
    const previous = priorRefs.get(floorId);
    const reason = replyIssue(message, source.chatId, floorId, ref.hostLocator, vectorBody)
      ?? (previous && swipeChanged(previous.hostLocator, ref.hostLocator) ? 'swipeChanged' : null);
    if (reason) return { reason, reference: { ...reference, messageIndex } };
    const marked = inspectMessageFloorAnchor(message, source.chatId).status === 'valid';
    guards.push({ marked, floorId, message, vectorBody, hostLocator: ref.hostLocator, reference });
  }
  return { guards };
}

function selectedSourceIssue(guards, chatId, snapshot) {
  if (!Array.isArray(snapshot?.chat)) return { reason: 'chatUnavailable' };
  const marked = new Set(guards.filter(guard => guard.marked).map(guard => guard.floorId));
  const positions = markerPositions(snapshot.chat, chatId, marked);
  for (const guard of guards) {
    const { floorId, hostLocator, vectorBody, reference } = guard;
    const matches = positions.get(floorId) ?? [];
    if (matches.length > 1) return { reason: 'duplicateMarker', reference: { ...reference, messageIndex: matches[0], otherMessageIndex: matches[1] } };
    const messageIndex = matches[0] ?? hostLocator.messageIndex;
    const message = snapshot.chat[messageIndex];
    let reason = replyIssue(message, chatId, floorId, hostLocator, vectorBody);
    if (!reason && message !== guard.message) reason = 'replyReplaced';
    if (!reason && guard.marked !== (inspectMessageFloorAnchor(message, chatId).status === 'valid')) reason = 'markerChanged';
    if (reason) return { reason, reference: { ...reference, messageIndex } };
  }
  return null;
}

function waitForRecallOperation(value, operation) {
  const pending = Promise.resolve(value), signal = operation?.controller.signal;
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(new DOMException('Recall cancelled', 'AbortError')); };
    pending.then(result => { signal.removeEventListener('abort', abort); resolve(result); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
}
// A short host list alone is not proof that the chat has no older stored history.
function earlyBodyScope(snapshot, coreChat, type, userIndex, keepCount, sanitizerOptions) {
  const limit = normalizeAutoHideKeepAiCount(keepCount), replacing = ['swipe', 'regenerate'].includes(type);
  let targetIndex = -1;
  if (replacing) for (let index = snapshot.chat.length - 1; index > userIndex; index -= 1) {
    if (snapshot.chat[index]?.is_system !== true && selectAssistantMessage(snapshot.chat[index])) { targetIndex = index; break; }
  }
  const targetIndexes = new Set(targetIndex >= 0 ? [targetIndex] : []), messages = [];
  for (let index = snapshot.chat.length - 1; index >= 0; index -= 1) {
    const message = snapshot.chat[index];
    if (targetIndexes.has(index) || !message || message.is_system === true || isMemoryExcludedMessage(message)) continue;
    if (message.is_user === false && (hasStudioFeedbackTail(snapshot.chat, index - 1) || isConfirmedGenerationPlaceholder(snapshot.chat, index))) continue;
    const selected = selectAssistantMessage(message);
    if (!selected?.rawContent?.trim()) continue;
    // Early skipping proves the actual host body, not the stored selected-swipe version.
    const canonicalContent = sanitizeMemoryContent(String(message.mes ?? '').replace(/\r\n?/g, '\n'), sanitizerOptions);
    if (!canonicalContent) continue;
    if (message.is_hidden === true || message.hidden === true || messages.length >= limit) return null;
    messages.push({ canonicalContent });
  }
  let core = coreChat;
  if (targetIndex >= 0) {
    const latestCoreUser = core.findLastIndex(message => isPlayableUser(message));
    const targetBody = sanitizeMemoryContent(String(snapshot.chat[targetIndex].mes ?? '').replace(/\r\n?/g, '\n'), sanitizerOptions);
    for (let index = core.length - 1; index > latestCoreUser; index -= 1) {
      if (core[index]?.is_user !== false) continue;
      const body = sanitizeMemoryContent(String(core[index].mes ?? '').replace(/\r\n?/g, '\n'), sanitizerOptions);
      if (core[index] === snapshot.chat[targetIndex] || targetBody && body === targetBody) core = core.filter((_message, position) => position !== index);
      break;
    }
  }
  return { messages, core, limit, targetIndexes, maximumSourceSeq: messages.length + targetIndexes.size };
}

function sourceFitsEarlyBody(source, matchedSource, scope, witness) {
  if (source.migrationDescriptor || source.coverage.stableThroughAssistantSeq > scope.maximumSourceSeq
    || source.readiness?.status === 'unknown' && source.readiness.hostConfirmed !== true) return false;
  const remaining = [...witness];
  for (const message of scope.messages) {
    const index = remaining.findIndex(value => value.canonicalContent === message.canonicalContent);
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  const covered = new Set(matchedSource.bodyMatch?.recentBodyFloorIds ?? []);
  const replacedFloors = new Set((source.bodyMatchRefs ?? []).filter(ref => scope.targetIndexes.has(ref.hostLocator?.messageIndex)).map(ref => ref.floorId));
  const sourceIds = [
    ...(source.bodyMatchRefs ?? []).map(ref => ref.floorId),
    ...(source.floorMemories ?? []).flatMap(memory => memory.sourceFloorIds?.length ? memory.sourceFloorIds : [memory.floorId]),
    ...(source.currentState ?? []).flatMap(subject => ['core', 'adaptive', 'situational'].flatMap(layer => (subject[layer] ?? []).map(item => item.sourceFloorId))),
    ...(source.cseChanges ?? []).flatMap(change => [change.floorId, change.before?.sourceFloorId, change.after?.sourceFloorId]),
  ].filter(Boolean);
  return sourceIds.every(id => covered.has(id) || replacedFloors.has(id));
}

export async function captureCoreBodyWitness(coreChat, sanitizerOptions, fingerprint, maximumFloors = 3, canonicalByRaw = null) {
  const chat = Array.isArray(coreChat) ? coreChat : [];
  const selected = [];
  // The same N that guides optional auto-hide defines recall's raw-body base,
  // even when auto-hide is off; it never changes which messages the host sends.
  for (let index = chat.length - 1; index >= 0 && selected.length < normalizeAutoHideKeepAiCount(maximumFloors); index -= 1) {
    const message = chat[index];
    if (!message || message.is_system === true || message.is_hidden === true || message.hidden === true) continue;
    if (message.is_user === false && isMemoryExcludedMessage(message)) continue;
    if (message.is_user !== false || isConfirmedGenerationPlaceholder(chat, index) || typeof message.mes !== 'string') continue;
    const rawContent = message.mes.replace(/\r\n?/g, '\n');
    if (!rawContent.trim()) continue;
    const canonical = canonicalByRaw?.has(rawContent) ? canonicalByRaw.get(rawContent) : sanitizeMemoryContent(rawContent, sanitizerOptions);
    canonicalByRaw?.set(rawContent,canonical);
    if (!canonical) continue;
    selected.push(Object.freeze({
      coreIndex: index, message, rawContent, canonicalContent: canonical,
      rawFingerprint: await fingerprint(rawContent),
      canonicalFingerprint: await fingerprint(canonical),
    }));
  }
  return Object.freeze(selected.reverse());
}

async function attachCoreBodyMatch(source, witness, snapshot, sanitizerOptions, fingerprint, maximumFloors = 3, capturedLocationReference = null) {
  // Recent-body overlap is trusted only when message position, selected swipe, and raw/canonical fingerprints agree.
  const visibleFloorIds = [...new Set(source.readiness?.visibleSummaryFloorIds ?? [])].sort();
  const recentVisibleMessageIndexes = new Set();
  let recentVisibleCount = 0;
  for (let index = (snapshot?.chat?.length ?? 0) - 1; index >= 0 && recentVisibleCount < normalizeAutoHideKeepAiCount(maximumFloors); index -= 1) {
    const message = snapshot.chat[index];
    if (!message || message.is_system === true || message.is_hidden === true || message.hidden === true) continue;
    if (message.is_user === false && (hasStudioFeedbackTail(snapshot.chat, index - 1) || isConfirmedGenerationPlaceholder(snapshot.chat, index))) continue;
    if (message.is_user === false && isMemoryExcludedMessage(message)) continue;
    const selected = selectAssistantMessage(message);
    if (!selected?.rawContent?.trim() || !sanitizeMemoryContent(selected.rawContent, sanitizerOptions)) continue;
    recentVisibleMessageIndexes.add(index);
    recentVisibleCount += 1;
  }
  const partition = migrationPartition(source);
  const aliasByFloor = new Map((partition.descriptor?.carriedAliases ?? []).map(alias => [alias.floorId, alias]));
  const aliasCounts = new Map(), aliasIndexes = new Map();
  if (aliasByFloor.size) for (const [index, message] of (snapshot?.chat ?? []).entries()) {
    const aliasId = message?.extra?.[MIGRATION_ALIAS_KEY];
    if (aliasId) { aliasCounts.set(aliasId, (aliasCounts.get(aliasId) ?? 0) + 1); aliasIndexes.set(aliasId, index); }
  }
  const eligibleRefs = [];
  for (const ref of source.bodyMatchRefs ?? []) {
    const alias = ref.frozen ? aliasByFloor.get(ref.floorId) : null;
    const liveIndex = alias ? aliasIndexes.get(alias.aliasId) : ref.hostLocator?.messageIndex;
    const liveMessage = snapshot?.chat?.[liveIndex];
    if (ref.frozen && (!alias || liveMessage?.extra?.[MIGRATION_ALIAS_KEY] !== alias.aliasId || aliasCounts.get(alias.aliasId) !== 1)) continue;
    const selected = selectAssistantMessage(liveMessage);
    if (!selected || !alias && (selected.swipeId !== ref.hostLocator.swipeId || selected.selectedSwipeIndex !== ref.hostLocator.selectedSwipeIndex)) continue;
    eligibleRefs.push({ ref, alias, liveIndex, liveMessage, selected });
  }
  const witnessCounts = new Map();
  for (const item of witness) {
    const key = `${item.rawFingerprint}|${item.canonicalFingerprint}`;
    witnessCounts.set(key, (witnessCounts.get(key) ?? 0) + 1);
  }
  const witnessRawContents = new Set(witness.filter(item => witnessCounts.get(`${item.rawFingerprint}|${item.canonicalFingerprint}`) === 1)
    .map(item => item.rawContent));
  const cloneSearchNeeded = witnessRawContents.size > 0 && eligibleRefs.some(({ liveMessage, selected }) => !witness.some(item => item.message === liveMessage && item.rawContent === selected.rawContent)
    && witnessRawContents.has(selected.rawContent));
  const liveCandidates = [];
  const liveCandidateByIndex = new Map();
  if (cloneSearchNeeded) for (let liveIndex = 0; liveIndex < (snapshot?.chat?.length ?? 0); liveIndex += 1) {
    const liveMessage = snapshot.chat[liveIndex];
    if (!liveMessage || liveMessage.is_system === true || liveMessage.is_hidden === true || liveMessage.hidden === true) continue;
    if (liveMessage.is_user === false && isMemoryExcludedMessage(liveMessage)) continue;
    const selected = selectAssistantMessage(liveMessage);
    if (!selected?.rawContent?.trim() || !witnessRawContents.has(selected.rawContent)) continue;
    const canonicalContent = sanitizeMemoryContent(selected.rawContent, sanitizerOptions);
    if (!canonicalContent) continue;
    const candidate = { liveIndex, liveMessage, rawContent: selected.rawContent, canonicalContent };
    liveCandidates.push(candidate);
    liveCandidateByIndex.set(liveIndex, candidate);
  }
  const cloneLiveByWitness = new Map(), cloneLiveIndexes = new Set();
  for (const item of witness) {
    const key = `${item.rawFingerprint}|${item.canonicalFingerprint}`;
    if (witnessCounts.get(key) !== 1) continue;
    const matches = liveCandidates.filter(candidate => candidate.rawContent === item.rawContent && candidate.canonicalContent === item.canonicalContent);
    if (matches.length === 1) {
      cloneLiveByWitness.set(item, matches[0]);
      cloneLiveIndexes.add(matches[0].liveIndex);
    }
  }
  const verified = [];
  const fingerprintsByRawContent = new Map();
  for (const { ref, alias, liveIndex, liveMessage, selected } of eligibleRefs) {
    const identityWitness = witness.some(item => item.message === liveMessage && item.rawContent === selected.rawContent);
    const capturedLocationSource = liveIndex === capturedLocationReference?.hostLocator?.messageIndex;
    if (!recentVisibleMessageIndexes.has(liveIndex) && !identityWitness && !cloneLiveIndexes.has(liveIndex) && !capturedLocationSource) continue;
    const canonical = liveCandidateByIndex.get(liveIndex)?.canonicalContent
      ?? sanitizeMemoryContent(selected.rawContent, sanitizerOptions);
    if (!canonical) continue;
    let hashes = fingerprintsByRawContent.get(selected.rawContent);
    if (!hashes) {
      hashes = await Promise.all([fingerprint(selected.rawContent), fingerprint(canonical)]);
      fingerprintsByRawContent.set(selected.rawContent, hashes);
    }
    const [rawFingerprint, canonicalFingerprint] = hashes;
    if (rawFingerprint !== ref.rawFingerprint || canonicalFingerprint !== ref.canonicalFingerprint) continue;
    verified.push({ ...ref, liveMessage, liveIndex, aliasId: alias?.aliasId ?? null,
      rawContent: selected.rawContent, canonicalContent: canonical, key: `${rawFingerprint}|${canonicalFingerprint}` });
  }
  const recentVisibleFloorIds = [...new Set(verified.filter(ref => recentVisibleMessageIndexes.has(ref.liveIndex)).map(ref => ref.floorId))].sort();
  let locationReferences = [];
  if (capturedLocationReference?.hostLocator) {
    const capturedMessage = snapshot?.chat?.[capturedLocationReference.hostLocator.messageIndex];
    const capturedSelected = selectAssistantMessage(capturedMessage);
    const sourceMatches = verified.filter(ref => ref.liveIndex === capturedLocationReference.hostLocator.messageIndex
      && ref.liveMessage === capturedMessage && ref.rawContent === capturedSelected?.rawContent
      && capturedSelected?.swipeId === capturedLocationReference.hostLocator.swipeId
      && capturedSelected?.selectedSwipeIndex === capturedLocationReference.hostLocator.selectedSwipeIndex);
    const sourceRef = sourceMatches.length === 1 ? sourceMatches[0] : null;
    const sourceMemory = sourceRef ? (source.floorMemories ?? []).find(memory => memory.floorMemoryId === sourceRef.floorMemoryId) : null;
    const frozenReference = sourceMemory?.locationReferenceSources?.find(value => value.sourceFloorId === sourceRef.floorId);
    // An explicit manual clear on this exact source takes precedence over its raw tag.
    const manuallyCleared = frozenReference?.cleared === true;
    if (!sourceRef || !manuallyCleared) {
      locationReferences = capturedLocationReference.values.map(text => Object.freeze({ text, sourceFloorId: sourceRef?.floorId ?? null, assistantSeq: sourceRef?.assistantSeq ?? null,
        hostLocator: capturedLocationReference.hostLocator }));
    }
  }
  const materialFor = (covered, recentBodyFloorIds) => ({
    version: 3,
    covered: covered.map(item => [item.floorId, item.floorMemoryId, item.assistantSeq, item.rawFingerprint, item.canonicalFingerprint, item.liveIndex]),
    visibleFloorIds,
    recentBodyFloorIds,
      locationReferences: Object.freeze(locationReferences),
  });
  const resultFor = async covered => {
    const recentBodyFloorIds = Object.freeze([...new Set([...covered.map(item => item.floorId), ...recentVisibleFloorIds])].sort());
    return Object.freeze({
    fingerprint: await fingerprint(JSON.stringify(materialFor(covered, recentBodyFloorIds))),
    witnessCount: witness.length,
    matchedCount: covered.length,
    coveredFloorIds: Object.freeze(covered.map(item => item.floorId)),
    coveredRefs: Object.freeze(covered.map(item => Object.freeze({ floorId: item.floorId, floorMemoryId: item.floorMemoryId,
      assistantSeq: item.assistantSeq, liveIndex: item.liveIndex, aliasId: item.aliasId ?? null }))),
    visibleFloorIds: Object.freeze(visibleFloorIds),
    recentBodyFloorIds,
    locationReferences: Object.freeze(locationReferences),
  });
  };
  if (!verified.length || !witness.length) return resultFor([]);
  const tentative = [];
  for (const item of witness) {
    const key = `${item.rawFingerprint}|${item.canonicalFingerprint}`;
    const identity = verified.find(ref => ref.liveMessage === item.message && ref.key === key);
    const cloneLive = cloneLiveByWitness.get(item) ?? null;
    const match = identity ?? (cloneLive ? verified.find(ref => ref.liveIndex === cloneLive.liveIndex && ref.key === key) : null);
    if (match) tentative.push({ coreIndex: item.coreIndex, match, identity: Boolean(identity) });

  }
  tentative.sort((left, right) => left.coreIndex - right.coreIndex);
  const covered = [];
  let previousSeq = 0;
  for (const entry of tentative) {
    if (entry.match.assistantSeq <= previousSeq) continue;
    covered.push(entry.match);
    previousSeq = entry.match.assistantSeq;
  }
  return resultFor(covered);
}

const sameBodyRef = (left, right) => Boolean(left && right
  && left.assistantSeq === right.assistantSeq
  && left.rawFingerprint === right.rawFingerprint
  && left.canonicalFingerprint === right.canonicalFingerprint
  && left.hostLocator?.messageIndex === right.hostLocator?.messageIndex
  && left.hostLocator?.swipeId === right.hostLocator?.swipeId
  && left.hostLocator?.selectedSwipeIndex === right.hostLocator?.selectedSwipeIndex);

async function captureCoveredBodyGuards(source, currentSource, snapshot, sanitizerOptions, fingerprint) {
  const sourceRefs = new Map((source.bodyMatchRefs ?? []).map(ref => [`${ref.floorId}|${ref.assistantSeq}`, ref]));
  const currentRefs = currentSource.bodyMatchRefs ?? [];
  const guards = [];
  for (const covered of source.bodyMatch?.coveredRefs ?? []) {
    const key = `${covered.floorId}|${covered.assistantSeq}`;
    const original = sourceRefs.get(key);
    const current = currentRefs.find(ref => sameBodyRef(original, ref));
    if (!sameBodyRef(original, current)) return null;
    if (currentSource.migrationDescriptor?.frozenFloorIds?.includes(current.floorId)) {
      const alias = currentSource.migrationDescriptor.carriedAliases?.find(value => value.floorId === current.floorId);
      if (!alias) continue;
      const currentCovered = currentSource.bodyMatch?.coveredRefs?.find(value => value.floorId === current.floorId && value.assistantSeq === current.assistantSeq);
      if (!currentCovered || currentCovered.aliasId !== alias.aliasId || !Number.isSafeInteger(currentCovered.liveIndex)) return null;
      const message = snapshot?.chat?.[currentCovered.liveIndex];
      if (message?.extra?.[MIGRATION_ALIAS_KEY] !== alias.aliasId) return null;
      const selected = selectAssistantMessage(message);
      if (!selected) return null;
      const canonicalContent = sanitizeMemoryContent(selected.rawContent, sanitizerOptions);
      const canonicalFingerprint = await fingerprint(canonicalContent);
      if (canonicalFingerprint !== current.canonicalFingerprint) return null;
      guards.push(Object.freeze({ hostLocator: Object.freeze({ messageIndex: currentCovered.liveIndex,
        swipeId: selected.swipeId, selectedSwipeIndex: selected.selectedSwipeIndex }), canonicalContent }));
      continue;
    }
    const message = snapshot?.chat?.[current.hostLocator.messageIndex];
    const selected = selectAssistantMessage(message);
    if (!selected || selected.swipeId !== current.hostLocator.swipeId || selected.selectedSwipeIndex !== current.hostLocator.selectedSwipeIndex) return null;
    const canonicalContent = sanitizeMemoryContent(selected.rawContent, sanitizerOptions);
    const canonicalFingerprint = await fingerprint(canonicalContent);
    if (canonicalFingerprint !== current.canonicalFingerprint) return null;
    guards.push(Object.freeze({
      hostLocator: current.hostLocator,
      canonicalContent,
    }));
  }
  return Object.freeze(guards);
}

function coveredBodyGuardsCurrent(guards, snapshot, sanitizerOptions) {
  return guards.every(guard => {
    const selected = selectAssistantMessage(snapshot?.chat?.[guard.hostLocator.messageIndex]);
    return Boolean(selected
      && selected.swipeId === guard.hostLocator.swipeId
      && selected.selectedSwipeIndex === guard.hostLocator.selectedSwipeIndex
      && sanitizeMemoryContent(selected.rawContent, sanitizerOptions) === guard.canonicalContent);
  });
}

export function createV3RecallRuntime({ store, hostAdapter, ttTiming = null, recallHistory = null, generateUtilityTask = null, processingPrompt = () => '', isEnabled = true, memoryStatus = () => null, manualMemorySnapshot = null, prepareMemory = null, preparationTimeoutMs = DEFAULT_PREPARATION_TIMEOUT_MS, commitTimeTimeoutMs = DEFAULT_COMMIT_TIME_TIMEOUT_MS, realtimeOrigin = () => false, recentBodyFloorLimit = () => 3, recallTokenLimit = () => 8000, notifyUser = null, sourceReader = readRecallSource, selector = null, recallSample = null, semanticProvider = null, queryBuilder = buildRecallQueryContext, fingerprint = hashText, sanitizerOptions = () => ({}), identityProjectionProvider = null, timeProjectionProvider = null, qianshiProgressProvider = null, qianshiDeletionProvider = null, now = () => new Date(), pluginVersion, logger = console } = {}) {
  if (!store || typeof store.readReachable !== 'function') throw new TypeError('V3 recall store 无效');
  if (!hostAdapter || typeof hostAdapter.snapshot !== 'function') throw new TypeError('V3 recall host adapter 无效');
  if (typeof fingerprint !== 'function') throw new TypeError('V3 recall fingerprint 无效');
  let epoch = 0, generationSerial = 0, stoppedEndDebt = 0, active = null, slotOwner = null, prequelSlotActive = false, promptSnapshot = null, lastRecall = null, lastPrequel = null, lastError = null, lastRecallBinding = null, enabledOverride = null;
  const subscribers = new Set(), generationQueue = [];
  let sentStudioFeedback = null, legacyStudioGeneration = null;
  const requestDiagnostic = createRecallRequestDiagnostic();
  const timeline = createSendTimeline(() => hostAdapter.getContext?.());
  const receiptSaveCandidates = new WeakMap();
  let sessionReceipt = null, lastRecallReceiptOwner = null, lastTerminated = null;
  const enabled = () => { try { return enabledOverride ?? ((typeof isEnabled === 'function' ? isEnabled() : isEnabled) === true); } catch { return false; } };
  const currentSanitizerOptions = () => { try { return typeof sanitizerOptions === 'function' ? sanitizerOptions() : sanitizerOptions; } catch { return {}; } };
  const hasRealtimeOrigin = () => { try { return (typeof realtimeOrigin === 'function' ? realtimeOrigin() : realtimeOrigin) === true; } catch { return false; } };
  const selectionRunner = typeof selector === 'function'
    ? selector
    : input => selectRecallWithLlm({ ...input, generateUtilityTask, processingPrompt, semanticProvider, signal: input.signal,
      work: ttTiming?.indexTimeline?.(input.source?.chatId)?.work() });
  const readinessReasons = source => {
    if (!source?.readiness || source.readiness.status === 'caughtUp') return [];
    if (source.readiness.unmatchedFloorIds?.length && !source.readiness.summaryMissingFloorIds?.length) return [];
    if (source.readiness.status === 'unknown' && source.readiness.hostConfirmed !== true) return ['memoryNotReady', 'coverageUnconfirmed'];
    const pendingSummaryFloorIds = source.readiness.summaryMissingFloorIds
      ?? (source.readiness.summaryPendingFloorIds ?? []).filter(floorId => !source.floorMemories?.some(memory => memory.floorId === floorId));
    const visibleFloorIds = new Set(source.readiness.visibleSummaryFloorIds ?? source.bodyMatch?.visibleFloorIds ?? []);
    if (source.readiness.summaryStatus === 'caughtUp') return [];
    if (source.readiness.hostConfirmed === true && pendingSummaryFloorIds.length
      && pendingSummaryFloorIds.every(floorId => visibleFloorIds.has(floorId))) return [];
    const memory = (() => { try { return typeof memoryStatus === 'function' ? memoryStatus() : memoryStatus; } catch { return null; } })();
    if (memory?.lastAutoMemory?.status === 'failed') return ['memoryNotReady', 'memoryRebuildFailed'];
    return ['memoryNotReady', 'historicalRebuildRequired'];
  };
  const technicalSourceError = source => {
    const status = String(source?.status ?? '');
    if (!['timeout', 'unavailable', 'error', 'loading'].includes(status)) return null;
    const detail = typeof source?.error === 'string' ? source.error : source?.error?.message;
    const code = source?.error?.code ?? (status === 'timeout' ? 'V3_RECALL_MEMORY_PREPARATION_TIMEOUT' : 'V3_RECALL_SOURCE_UNAVAILABLE');
    return Object.assign(new Error(detail || (status === 'timeout' ? '当前聊天记忆准备超时。' : '当前聊天记忆暂时无法读取。')), { code });
  };
  async function readAuxiliaryProjection(onPartial = null) {
    if (typeof identityProjectionProvider !== 'function') return null;
    try {
      const projection = await identityProjectionProvider(undefined, { allowUnavailable: true, onPartial });
      return projection?.data ?? projection;
    } catch { return { unavailableSources: ['people', 'places'] }; }
  }
  function applyAuxiliaryProjection(source, projection) {
    if (!source || !projection) return source;
    const hasWorkspace = Object.hasOwn(projection, 'placeWorkspace');
    const placeDependency = hasWorkspace
      ? placeWorkspaceDependency(source.chatId, projection.placeWorkspaceRevision, projection.placeWorkspace) : source.placeWorkspaceDependency;
    const projected = { ...source, identityProjection: projection,
      ...(hasWorkspace ? { placeWorkspace: projection.placeWorkspace, placeWorkspaceDependency: placeDependency,
        ...(source.placeWorkspaceDependency !== placeDependency ? { placeCorrectionLinks: undefined } : {}) } : {}) };
    return isolateRecallAuxiliarySources(projected, projection);
  }
  const matchesSourceRoot = (value, root) => root?.status === 'ready'
    && root.revision === value.rootRevision && root.data?.chatId === value.chatId
    && root.data?.narrativeGeneration === value.narrativeGeneration && root.data?.headCheckpointId === value.headCheckpointId;
  const sourceVersion = value => value && typeof value === 'object' ? { chatId: value.chatId ?? value.data?.chatId ?? null,
    narrativeGeneration: value.narrativeGeneration ?? value.data?.narrativeGeneration ?? null,
    revision: value.rootRevision ?? value.revision ?? null, headCheckpointId: value.headCheckpointId ?? value.data?.headCheckpointId ?? null } : null;
  // Bind the attempt before any async work. A slow read from a prior attempt
  // must never be attributed to the next send or to an unrelated root read.
  function rootObserver(operation, phase) {
    const send = operation?.sendTiming;
    if (!send?.root) return;
    const attempt = operation.diagnostics.length;
    return () => send.root(phase, attempt);
  }
  function recallRoot(operation, phase) {
    const observe = rootObserver(operation, phase);
    return observe ? store.readRoot(null, null, null, observe) : store.readRoot();
  }
  async function basePreparedSource(snapshot, sanitizerSnapshot, { fresh = false, operation = null, rootResult = null, sourceToVerify = null, auxiliarySource = null } = {}) {
    const started = Date.now(), budgetMs = Math.max(1, Number(preparationTimeoutMs) || DEFAULT_PREPARATION_TIMEOUT_MS);
    const timing = { phase: sourceToVerify ? 'commit' : 'source', mode: fresh ? 'fresh' : 'cached', stage: 'identity', status: 'unavailable', totalMs: 0, budgetMs,
      identityMs: 0, rootMs: 0, prepareMs: 0, readMs: 0, projectionMs: 0 };
    const preparedAt = operation?.trace?.prepare(Boolean(sourceToVerify));
    const timeout = Symbol('memoryPreparationTimeout'), stale = Symbol('memoryPreparationStale');
    let timer = null, closed = false, stepStarted = null, abortListener, auxiliaryFallback = null;
    let auxiliaryProjection = { unavailableSources: ['people', 'places'] };
    const preparationController = new AbortController();
    const readAuxiliary = async () => {
      if (typeof identityProjectionProvider !== 'function') return null;
      let partial = { unavailableSources: ['people', 'places'] };
      let accepting = true, auxiliaryTimer, auxiliaryAbort;
      try {
        return await Promise.race([
          readAuxiliaryProjection(value => { if (accepting && !closed) auxiliaryProjection = partial = value; }).then(value => {
            if (accepting && !closed && value) auxiliaryProjection = value;
            return value;
          }),
          new Promise(resolve => { auxiliaryTimer = setTimeout(() => resolve(partial),
            Math.min(AUXILIARY_PREPARATION_TIMEOUT_MS, Math.max(0, budgetMs - (Date.now() - started)))); }),
          new Promise(resolve => {
            auxiliaryAbort = () => resolve(partial);
            preparationController.signal.addEventListener('abort', auxiliaryAbort, { once: true });
          }),
        ]);
      } finally {
        accepting = false;
        clearTimeout(auxiliaryTimer);
        preparationController.signal.removeEventListener('abort', auxiliaryAbort);
      }
    };
    // 最终fresh核验只留来源版本与阶段，不复制材料；这份诊断不参与来源比较。
    const sourceVerification = sourceToVerify ? { phase: 'commit', mode: fresh ? 'fresh' : 'cached', step: 'root', sourceStatus: sourceToVerify.status,
      preparationStatus: null, rootStatus: null, rootVerified: null, selectedSource: sourceVersion(sourceToVerify), checkedRoot: null } : null;
    const updateSourceVerification = patch => {
      if (!sourceVerification || !operation) return;
      Object.assign(sourceVerification, patch);
      operation.sourceVerification = { ...sourceVerification };
    };
    const check = () => {
      if (operation && (operation.token !== epoch || operation.controller.signal.aborted)) throw stale;
      if (closed || Date.now() - started >= budgetMs) { preparationController.abort(timeout); throw timeout; }
    };
    const step = async (stage, read) => {
      check(); timing.stage = stage; stepStarted = Date.now();
      updateSourceVerification({ step: stage });
      if (operation) { operation.currentPreparation = timing; advanceOperation(operation, stage); }
      try {
        const value = await read(); check();
        if (stage === 'root') updateSourceVerification({ rootStatus: value?.status ?? 'unavailable', checkedRoot: sourceVersion(value) });
        if (stage === 'prepare') updateSourceVerification({ preparationStatus: value?.status ?? 'unavailable' });
        return value;
      }
      finally {
        if (!closed && stepStarted !== null) timing[`${stage}Ms`] += Date.now() - stepStarted;
        stepStarted = null;
      }
    };
    const run = async () => {
      if (auxiliarySource) {
        auxiliaryFallback = () => applyAuxiliaryProjection(auxiliarySource, auxiliaryProjection);
        return applyAuxiliaryProjection(auxiliarySource, await step('identity', readAuxiliary));
      }
      let latestRoot = rootResult;
      const canReadRoot = typeof store.readRoot === 'function';
      if (canReadRoot && (sourceToVerify || (fresh || operation?.readOnly) && latestRoot === null && typeof prepareMemory === 'function')) {
        latestRoot = await step('root', () => recallRoot(operation, timing.phase));
        const rootError = technicalSourceError(latestRoot);
        if (rootError) throw rootError;
      }
      if (sourceToVerify && matchesSourceRoot(sourceToVerify, latestRoot)) {
        auxiliaryFallback = () => {
          updateSourceVerification({ rootVerified: true });
          return applyAuxiliaryProjection(sourceToVerify, auxiliaryProjection);
        };
        const projection = typeof identityProjectionProvider === 'function' ? await step('identity', readAuxiliary) : null;
        updateSourceVerification({ sourceStatus: sourceToVerify.status, rootVerified: true, step: 'root' });
        if (projection && typeof prepareMemory === 'function') {
          const prepared = await step('prepare', () => prepareMemory({ preferCached: true, rootResult: latestRoot, allowRefresh: false }));
          if (prepared?.status === 'ready' && prepared.reachable?.root) {
            const projected = await step('projection', () => projectRecallSource(prepared.reachable, now,
              sourceToVerify.sourceReadAttempts, snapshot, sanitizerSnapshot, hasRealtimeOrigin(), projection));
            return applyAuxiliaryProjection(Object.freeze({ ...projected, rootVerified: matchesSourceRoot(projected, latestRoot) }), projection);
          }
        }
        return applyAuxiliaryProjection(sourceToVerify, projection);
      }
      let result, prepared;
      if (typeof prepareMemory === 'function') {
        // fresh 校验不启动后台维护；可借同目标的已在途准备，否则独立核验已完成 checkpoint。
        prepared = await step('prepare', () => prepareMemory({ preferCached: !fresh, rootResult: latestRoot, allowRefresh: !fresh && !operation?.readOnly, reuseInFlight: fresh && !sourceToVerify }));
        // 已确认尚未建立记忆时，没有可投影的记录；不再触发依赖身份的存储读取。
        if (prepared?.status === 'uninitialized') return prepared;
      }
      const preparedReachable = prepared?.status === 'ready' ? prepared.reachable : null;
      if (preparedReachable?.root && (!sourceToVerify || preparedReachable.checkpoint?.id === latestRoot?.data?.headCheckpointId
        && preparedReachable.rootRevision === latestRoot?.revision
        && preparedReachable.root.chatId === latestRoot?.data?.chatId
        && preparedReachable.root.narrativeGeneration === latestRoot?.data?.narrativeGeneration
        && preparedReachable.root.headCheckpointId === latestRoot?.data?.headCheckpointId
        && preparedReachable.root.sourceSnapshotFingerprint === latestRoot?.data?.sourceSnapshotFingerprint)) {
        auxiliaryFallback = () => {
          if (sourceToVerify) updateSourceVerification({ rootVerified: true });
          return projectRecallSource(preparedReachable, now, Object.freeze({ reachableReads: 0, exitPoint: 'validatedSnapshot' }),
            snapshot, sanitizerSnapshot, hasRealtimeOrigin(), auxiliaryProjection);
        };
      }
      const identityProjection = await step('identity', readAuxiliary);
      if (prepared) {
        if (prepared?.status === 'ready' && prepared.reachable?.root) {
          result = await step('projection', () => projectRecallSource(prepared.reachable, now, Object.freeze({ reachableReads: 0, exitPoint: 'validatedSnapshot' }), snapshot, sanitizerSnapshot, hasRealtimeOrigin(), identityProjection?.data ?? identityProjection));
        } else if (['disabled', 'stale'].includes(prepared?.status)) return prepared;
      }
      if (!result) {
        result = await step('read', () => sourceReader({ store, now, hostSnapshot: snapshot, sanitizerOptions: sanitizerSnapshot, realtimeOrigin: hasRealtimeOrigin(), identityProjection: identityProjection?.data ?? identityProjection, signal: preparationController.signal,
          traceRoot: rootObserver(operation, 'projection') }));
        if (typeof prepareMemory === 'function' && !['ready', 'stale'].includes(result?.status) && !result?.error) {
          result = Object.freeze({ status: prepared?.status === 'error' ? 'unavailable' : prepared?.status ?? 'unavailable', sourceReadAttempts: Object.freeze({ reachableReads: 0, exitPoint: 'memoryPreparation' }) });
        }
      }
      if (sourceToVerify && canReadRoot && result?.status === 'ready' && !matchesSourceRoot(result, latestRoot)) {
        // 后台可能在只读准备期间发布新根；仅补一次轻量读，仍拒绝旧快照或再次变化。
        const afterPreparation = await step('root', () => recallRoot(operation, 'recheck'));
        const rootError = technicalSourceError(afterPreparation);
        if (rootError) throw rootError;
        if (!matchesSourceRoot(result, afterPreparation)) {
          updateSourceVerification({ sourceStatus: result.status, rootStatus: afterPreparation?.status ?? 'unavailable', checkedRoot: sourceVersion(afterPreparation), rootVerified: false, step: 'root' });
          return Object.freeze({ ...result, rootVerified: false });
        }
        updateSourceVerification({ sourceStatus: result.status, rootStatus: afterPreparation?.status ?? 'unavailable', checkedRoot: sourceVersion(afterPreparation), rootVerified: true, step: 'root' });
      }
      if (sourceToVerify) updateSourceVerification({ sourceStatus: result?.status ?? 'unavailable', rootVerified: canReadRoot ? (matchesSourceRoot(result, latestRoot) ? true : false) : null });
      return applyAuxiliaryProjection(result, identityProjection);
    };
    const finishAuxiliaryFallback = async () => {
      if (operation && (operation.token !== epoch || operation.controller.signal.aborted)) return Object.freeze({ status: 'stale' });
      const value = await auxiliaryFallback();
      return operation && (operation.token !== epoch || operation.controller.signal.aborted) ? Object.freeze({ status: 'stale' }) : value;
    };
    let result;
    try {
      // 全部准备等待共用期限；同步执行仍可能延后计时器。超时/取消后每个 await 边界阻止迟到分支启动后续读取。
      result = await Promise.race([Promise.resolve().then(run), new Promise(resolve => { timer = setTimeout(() => { resolve(timeout); preparationController.abort(timeout); }, budgetMs); }),
        ...(operation ? [new Promise(resolve => { abortListener = () => { resolve(stale); preparationController.abort(stale); }; operation.controller.signal.addEventListener('abort', abortListener, { once: true }); })] : [])]);
      if (result === timeout && timing.stage === 'identity' && auxiliaryFallback) result = await finishAuxiliaryFallback();
      if (result === timeout || result === stale) result = Object.freeze({ status: result === timeout ? 'timeout' : 'stale', sourceReadAttempts: Object.freeze({ reachableReads: 0, exitPoint: result === timeout ? 'memoryPreparationTimeout' : 'stale' }) });
    } catch (error) {
      if (error === timeout && timing.stage === 'identity' && auxiliaryFallback) result = await finishAuxiliaryFallback();
      else result = error === timeout || error === stale
        ? Object.freeze({ status: error === timeout ? 'timeout' : 'stale', sourceReadAttempts: Object.freeze({ reachableReads: 0, exitPoint: error === timeout ? 'memoryPreparationTimeout' : 'stale' }) })
        : Object.freeze({ status: 'unavailable', error: Object.freeze({ code: clean(error?.code ?? error?.name ?? 'V3_RECALL_SOURCE_UNAVAILABLE', 120), message: clean(error?.message ?? '记忆准备失败。') }), sourceReadAttempts: Object.freeze({ reachableReads: 0, exitPoint: 'memoryPreparationFailed' }) });
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (abortListener) operation.controller.signal.removeEventListener('abort', abortListener);
      if (stepStarted !== null) timing[`${timing.stage}Ms`] += Date.now() - stepStarted;
      closed = true;
      preparedAt?.();
      timing.totalMs = Date.now() - started;
      if (sourceToVerify) updateSourceVerification({ sourceStatus: result?.status ?? 'unavailable', rootVerified: result?.rootVerified === false ? false : sourceVerification.rootVerified });
      timing.status = result?.rootVerified === false ? 'stale' : ['ready', 'uninitialized', 'timeout', 'stale', 'disabled'].includes(result?.status) ? result.status : 'unavailable';
      if (operation?.timings) (operation.timings.preparationAttempts ??= []).push(Object.freeze(timing));
      if (operation) { operation.currentPreparation = null; if (!operation.readOnly) notify(); }
    }
    return result;
  }
  async function sealQianshiProgress(value) {
    if (typeof value?.text !== 'string' || !value.text.trim()) return null;
    const material = { projectionVersion: Number.isSafeInteger(value.projectionVersion) ? value.projectionVersion : 0,
      text: value.text.trim().slice(0, 4000), eventIds: [...new Set(value.eventIds ?? [])].slice(0, 160), matterIds: [...new Set(value.matterIds ?? [])].slice(0, 160) };
    return Object.freeze({ ...material, fingerprint: await fingerprint(JSON.stringify(material)) });
  }
  async function attachQianshiProgress(source, queryContext, hostSnapshot = null, selection = null) {
    if (source?.status !== 'ready') return source;
    let qianshiProgress = null;
    if (typeof qianshiProgressProvider === 'function') try {
      const value = await qianshiProgressProvider(source, { queryContext, hostSnapshot,
        ...(selection ? { selectedEventIds: selection.eventIds ?? [], selectedMatterIds: selection.matterIds ?? [],
          pendingHeader: selection.pendingHeader ?? QIANSHI_RECALL_PENDING_HEADER, scopeLine: selection.scopeLine ?? null } : {}) });
      const anchorMatches = value?.anchor?.headCheckpointId === source.headCheckpointId && value?.anchor?.narrativeGeneration === source.narrativeGeneration;
      if (anchorMatches) qianshiProgress = await sealQianshiProgress(value);
      const qianshiCandidates = anchorMatches && !selection && Array.isArray(value?.candidates) ? Object.freeze(clone(value.candidates)) : Object.freeze([]);
      const qianshiCurrentStoryTime = anchorMatches && typeof value?.currentStoryTime === 'string' ? value.currentStoryTime : null;
      return Object.freeze({ ...source, qianshiProgress, qianshiCandidates, qianshiCurrentStoryTime, qianshiBackgroundLines: anchorMatches && !selection ? Object.freeze(clone(value.backgroundLines ?? [])) : Object.freeze([]),
        qianshiVerificationRows: anchorMatches ? value.verificationRows : null, qianshiDeletedEvents: anchorMatches ? value.deletedEvents ?? [] : [] });
    } catch (error) { logger?.warn?.('[qianqianjie] optional qianshi projection failed', { code: error?.code ?? error?.name ?? 'QQJ_QIANSHI_READ_FAILED' }); }
    return Object.freeze({ ...source, qianshiProgress, qianshiCandidates: Object.freeze([]) });
  }
  async function refreshFrozenKnowledgeScope(receipt, snapshot, hostSnapshot, queryContext, operation) {
    const ordinary = removeQianshiProgress(receipt.injectionText, receipt.qianshiProgress, receipt.timeDependencies);
    const protectedText = readManualArtifactBlocks(ordinary, { preserveHeaders: true });
    if (!protectedText.valid) return receipt;
    const oldRule = ordinary.startsWith('<qqj_recalled_context>') && !protectedText.text.split('\n').some(line => line === RECALL_KNOWLEDGE_GUIDANCE || line === CSE_RECALL_KNOWLEDGE_BOUNDARY || line === RECALL_COMPACT_KNOWLEDGE_GUIDANCE);
    let progress = receipt.qianshiProgress;
    const oldProjection = progress && (progress.projectionVersion ?? 0) < QIANSHI_RECALL_PROJECTION_VERSION;
    if (!oldRule && !oldProjection) return receipt;
    if (oldProjection && typeof qianshiProgressProvider === 'function') {
      const root = snapshot?.root?.chatId === receipt.chatId && snapshot.root.narrativeGeneration === receipt.narrativeGeneration ? snapshot.root : null;
      const source = { status: 'ready', chatId: receipt.chatId, narrativeGeneration: receipt.narrativeGeneration,
        headCheckpointId: root?.headCheckpointId ?? receipt.headCheckpointId };
      advanceOperation(operation, 'qianshiProgress');
      const refreshed = await attachQianshiProgress(source, queryContext, hostSnapshot, { eventIds: progress.eventIds,
        matterIds: progress.matterIds, pendingHeader: qianshiRecallPendingHeader(progress.text), scopeLine: qianshiProgressScopeLine(progress) });
      if (!refreshed.qianshiProgress || refreshed.qianshiProgress.projectionVersion >= QIANSHI_RECALL_PROJECTION_VERSION) progress = refreshed.qianshiProgress;
    }
    if (!oldRule && progress === receipt.qianshiProgress) return receipt;
    const plan = receipt.timeDependencies?.renderPlan;
    const totalBudget = receipt.stages?.estimatedTokenBudget ?? 8000;
    const maxCharacters = recallReceiptSelectionLimits(receipt.strategyVersion).maxCharacters ?? 32000;
    const progressTokens = reservedQianshiTokenBudget(progress);
    const updated = { ...receipt, qianshiProgress: progress, stages: receipt.stages ? { ...receipt.stages,
      ...(progress ? { qianshiTokenBudget: progressTokens } : {}), estimatedTokenBudget: totalBudget } : null };
    if (updated.stages && !progress) delete updated.stages.qianshiTokenBudget;
    if (plan) {
      updated.timeDependencies = { ...receipt.timeDependencies, renderPlan: { ...plan, limits: { ...plan.limits,
        maxCharacters: Math.min(plan.limits.maxCharacters, Math.max(0, maxCharacters - qianshiBlock(progress).length - 2)),
        estimatedTokenBudget: Math.min(plan.limits.estimatedTokenBudget, Math.max(0, totalBudget - progressTokens)) } } };
      const entities = (plan.entityNames ?? []).map(([entityId, displayName]) => ({ entityId, displayName }));
      const corrections = Object.fromEntries((receipt.timeDependencies.corrections ?? []).map(item => [item.key, item]));
      return withoutStaleTime(updated, { entities }, { corrections, reminders: receipt.timeDependencies.reminders ?? [] }, null) ?? receipt;
    }
    let text = protectedText.text;
    // Only the program's explicit recipient templates are rewritten in legacy receipts.
    text = text.replace(/^- (?:AI #[^\n]+：|\[旧事\] )[^\n]*\[历史原文；时间未标注\][^\n]*$/gmu, value => {
      const token = `\u0000qqj-raw-${protectedText.blocks.size}\u0000`; protectedText.blocks.set(token, value); return token;
    });
    if (oldRule) {
      const boundaries = new Set(['人物状态记录：主体、态度对象、可见性。', LEGACY_CSE_RECALL_KNOWLEDGE_BOUNDARY, '任何 private 内容仅属于标明的主体，不代表其他人物知情。']);
      text = text.split('\n').map((line, index) => index === 2 && boundaries.has(line) ? CSE_RECALL_KNOWLEDGE_BOUNDARY : line).join('\n')
      .replace(/^\[已表达\/已共享信息\]$/gmu, '[已表达信息及接收范围]')
      .replace(/^(- AI #\d+(?:（[^\n（）]*）)?)（([^\n（）]+) → ([^\n（）]+)）：/gmu, '$1：表达者：$2。接收者：$3。内容：');
    }
    for (const [token, literal] of protectedText.blocks) text = text.replace(token, () => literal);
    let injectionText = appendQianshiProgress(text, progress, receipt.timeDependencies);
    if (progress && (injectionText.length > maxCharacters || estimateRecallTokens(injectionText) > totalBudget)) {
      progress = null; injectionText = text;
      updated.qianshiProgress = null;
      if (updated.stages) delete updated.stages.qianshiTokenBudget;
      updated.skipReasons = [...new Set([...receipt.skipReasons, 'qianshiBudget'])];
    }
    if (oldRule && (injectionText.length > maxCharacters || estimateRecallTokens(injectionText) > totalBudget)) {
      const boundaries = new Set(['人物状态记录：主体、态度对象、可见性。', LEGACY_CSE_RECALL_KNOWLEDGE_BOUNDARY, '任何 private 内容仅属于标明的主体，不代表其他人物知情。']);
      text = protectedText.text.split('\n').map((line, index) => index === 2 && boundaries.has(line) ? RECALL_COMPACT_KNOWLEDGE_GUIDANCE : line).join('\n');
      for (const [token, literal] of protectedText.blocks) text = text.replace(token, () => literal);
      injectionText = appendQianshiProgress(text, progress, receipt.timeDependencies);
    }
    return { ...updated, injectionText, completionStatus: injectionText ? 'ready' : 'empty', stages: updated.stages
      ? { ...updated.stages, estimatedTokenCount: estimateRecallTokens(injectionText) } : null };
  }
  async function projectTimeForRecall(source, operation, phase, {selectedHead,turn} = {}) {
    if (typeof timeProjectionProvider !== 'function') return null;
    if (phase === 'commit' && operation.commitTimeExpired) return null;
    const signal = operation.controller.signal;
    if (signal.aborted) throw new DOMException('Recall cancelled', 'AbortError');
    const budgetMs = phase === 'commit' ? (Number.isSafeInteger(commitTimeTimeoutMs) && commitTimeTimeoutMs > 0
      ? commitTimeTimeoutMs : DEFAULT_COMMIT_TIME_TIMEOUT_MS) : null;
    if (phase==='source') operation.modelAudit=createModelAudit(source,recallSample,operation.timings);
    const check = createProjectionCheck(phase, signal, budgetMs);
    if (phase==='receipt' && operation.swipeGate) check.swipeGate(operation.swipeGate);
    if (phase === 'commit' && operation.type === 'normal' && selectedHead > 0) check.selectedHead = selectedHead;
    operation.projectionStart = check.started;
    const endProjection = operation.monitor?.section('projection');
    operation.currentTimeCheck = check;
    let timer, status = 'unavailable';
    const timeout = Symbol('commitTimeTimeout');
    try {
      const deadline = budgetMs === null ? null : new Promise(resolve => { timer = setTimeout(() => resolve(timeout), budgetMs); });
      advanceOperation(operation, 'timeProjection');
      if (signal.aborted) throw new DOMException('Recall cancelled', 'AbortError');
      let result;
      try {
        const pending = timeProjectionProvider(source, phase === 'receipt'
          ? { readOnly: false, timeCheck: check, ...(turn && {turn}) } : { timeCheck: check });
        result = await waitForRecallOperation(deadline ? Promise.race([pending, deadline]) : pending, operation);
      } catch (error) {
        if (signal.aborted) throw error;
        if (!check.expired()) {
          logger?.warn?.('[qianqianjie] optional time projection unavailable', { code: error?.code ?? error?.name ?? 'QQJ_TIME_READ_FAILED' });
          return null;
        }
      }
      if (signal.aborted) throw new DOMException('Recall cancelled', 'AbortError');
      // A synchronous provider or a suspended WebView can return before the
      // overdue timer fires. Never accept that result or restart its budget.
      if (result === timeout || check.expired()) {
        status = 'timeout';
        operation.commitTimeExpired = true;
        return null;
      }
      status = result ? 'ready' : 'unavailable';
      return result ?? null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      const timing = check.finish(signal.aborted ? 'stopped' : status);
      endProjection?.();
      operation.currentTimeCheck = null;
      (operation.timings.timeProjections ??= []).push(timing);
    }
  }
  async function preparedSource(snapshot, sanitizerSnapshot, options = {}) {
    let source = options.preparedSource ?? await basePreparedSource(snapshot, sanitizerSnapshot, options);
    if (source?.status !== 'ready') return source;
    const timeProjection = await projectTimeForRecall(source, options.operation, 'source');
    return Object.freeze({ ...source, timeProjection });
  }
  const notify = () => { const state = getState(); for (const listener of subscribers) { try { listener(state); } catch { /* listener isolation */ } } return state; };
  const promptSlot = (slot, value, owner = null, checkedContext = null, binding = null) => {
    const context = checkedContext ?? hostAdapter.snapshot().context;
    const setter = context?.setExtensionPrompt;
    if (typeof setter !== 'function') throw Object.assign(new Error('宿主不支持 setExtensionPrompt。'), { code: 'V3_RECALL_PROMPT_UNAVAILABLE' });
    const position = context.constants?.promptTypes?.IN_CHAT ?? 1;
    const role = context.constants?.promptRoles?.SYSTEM ?? 0;
    if (slot === PREQUEL_PROMPT_SLOT) prequelSlotActive = Boolean(value);
    const text = String(value ?? '');
    setter(slot, text, position, RECALL_PROMPT_DEPTH, false, role);
    if (text) {
      const current = promptSnapshot?.owner === owner ? promptSnapshot : null;
      promptSnapshot = Object.freeze({
        owner,
        chatId: binding?.chatId ?? current?.chatId ?? null,
        hostChatId: binding?.hostChatId ?? current?.hostChatId ?? null,
        recallText: slot === RECALL_PROMPT_SLOT ? text : current?.recallText ?? '',
        prequelText: slot === PREQUEL_PROMPT_SLOT ? text : current?.prequelText ?? '',
      });
      slotOwner = owner;
    } else if (promptSnapshot) {
      const next = Object.freeze({
        ...promptSnapshot,
        recallText: slot === RECALL_PROMPT_SLOT ? '' : promptSnapshot.recallText,
        prequelText: slot === PREQUEL_PROMPT_SLOT ? '' : promptSnapshot.prequelText,
      });
      promptSnapshot = next.recallText || next.prequelText ? next : null;
    }
  };
  const prompt = (value, owner = null, checkedContext = null, binding = null) => promptSlot(RECALL_PROMPT_SLOT, value, owner, checkedContext, binding);
  const promptPrequel = (value, owner = null, checkedContext = null, binding = null) => promptSlot(PREQUEL_PROMPT_SLOT, value, owner, checkedContext, binding);
  const clearSlot = (owner, { preserveSnapshot = false } = {}) => {
    if (owner !== undefined && slotOwner !== null && slotOwner !== owner) return false;
    const preparedSnapshot = preserveSnapshot ? promptSnapshot : null;
    if (!preserveSnapshot) promptSnapshot = null;
    try {
      const context = hostAdapter.snapshot().context;
      prompt('', null, context); if (prequelSlotActive) promptPrequel('', null, context);
      slotOwner = null; return true;
    }
    catch (error) { logger?.warn?.('[qianqianjie] V3 recall prompt cleanup failed', { code: error?.code ?? error?.name ?? 'V3_RECALL_CLEAR_FAILED' }); return false; }
    finally { if (preserveSnapshot) promptSnapshot = preparedSnapshot; }
  };
  const bindLastRecall = (snapshot, user) => {
    lastRecallBinding = snapshot && user ? Object.freeze({ chatId: currentChatId(snapshot), userMessageIndex: user.index, message: user.message, text: user.message.mes }) : null;
  };
  const bindOperationRecall = operation => {
    lastRecallBinding = operation?.user ? Object.freeze({ chatId: operation.chatId, userMessageIndex: operation.user.index, message: operation.user.message, text: operation.userText }) : null;
  };
  const abortReason = operation => {
    const reason = operation?.controller?.signal?.reason;
    return FINAL_REASONS.has(reason) ? reason : operation?.token !== epoch ? 'superseded' : 'narrativeChanged';
  };

  const diagnosticSteps = ['input', 'source', 'identity', 'root', 'prepare', 'read', 'projection', 'timeProjection', 'bodyWitness', 'qianshiProgress', 'queryContext', 'prequelSelection', 'receiptValidation', 'receiptSourceVerification',
    'semanticQuery', 'candidateBuild', 'utilityTask', 'responseParse', 'localSelection', 'qianshiSeal', 'commitVerification', 'deletionWitness', 'receiptSeal', 'receiptSaveCall', 'receiptSaveWait', 'receiptSaveReturned', 'receiptSaveFailed', 'complete'];
  function advanceOperation(operation, step) {
    if (active !== operation || !diagnosticSteps.includes(step)) return;
    operation.sendTiming?.step(step);
    if (operation.step && operation.step !== step) operation.lastCompletedStep = operation.step;
    operation.step = step;
    operation.stepStarted = Date.now();
    const diagnostic = operation.diagnostics?.at(-1);
    if (diagnostic) { diagnostic.pendingStep = step; diagnostic.lastCompletedStep = operation.lastCompletedStep; }
    notify();
  }
  const safeTerminationReason = value => ['stopped', 'superseded', 'chatChanged', 'userChanged', 'narrativeChanged', 'disabled', 'invalidated', 'selectedRefsChanged', 'sourceStale', 'sourceUnavailable'].includes(value) ? value : 'invalidated';
  const safeTerminationEvent = value => ['GENERATION_STOPPED', 'GENERATION_ENDED', 'interceptorSuperseded', 'CHAT_CHANGED', 'CHAT_RENAMED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'runtimeDisabled', 'runtimeInvalidate', 'finalSafetyGuard'].includes(value) ? value : 'runtimeInvalidate';
  function terminatedTimings(operation) {
    operation.monitor?.end();
    const timings = clone(operation.timings ?? {});
    if (operation.stepStarted != null) timings.pendingStepMs = Math.max(0, Date.now() - operation.stepStarted);
    if (operation.currentTimeCheck) (timings.timeProjections ??= []).push(operation.currentTimeCheck.snapshot('stopped'));
    if (operation.currentPreparation) {
      const preparation = clone(operation.currentPreparation), pendingMs = operation.stepStarted ? Math.max(0, Date.now() - operation.stepStarted) : 0;
      const stageKey = `${preparation.stage}Ms`;
      preparation.status = 'inProgress';
      preparation[stageKey] = (Number(preparation[stageKey]) || 0) + pendingMs;
      delete preparation.totalMs;
      (timings.preparationAttempts ??= []).push(Object.freeze(preparation));
    }
    return timings;
  }
  function retainTerminated(operation, reason, sourceEvent, timings = terminatedTimings(operation)) {
    if (!operation) return;
    const attempts = (operation.diagnostics ?? []).map(value => ({ attempt: Number.isSafeInteger(value.attempt) ? value.attempt : null,
      phase: ['input', 'source', 'selecting', 'commit', 'receipt'].includes(value.phase) ? value.phase : null,
      selectionStatus: ['notStarted', 'incomplete', 'receiptCandidate', 'reused', 'completed'].includes(value.selectionStatus) ? value.selectionStatus : null,
      coverage: value.coverage && typeof value.coverage === 'object' ? clone(value.coverage) : null,
      stages: value.stages && typeof value.stages === 'object' ? clone(value.stages) : null,
      selectorDiagnostic: value.selectorDiagnostic ? selectorDiagnosticSnapshot(value.selectorDiagnostic) : null,
      pendingStep: diagnosticSteps.includes(value.pendingStep) ? value.pendingStep : null,
      lastCompletedStep: diagnosticSteps.includes(value.lastCompletedStep) ? value.lastCompletedStep : null,
      error: value.error ? { code: clean(value.error.code, 120), httpStatus: Number.isSafeInteger(value.error.httpStatus) ? value.error.httpStatus : null } : null,
      timings: clone(value.timings ?? timings) }));
    lastTerminated = Object.freeze({ status: 'terminated', chatId: operation.chatId ?? null, generationType: operation.type,
      userMessageIndex: operation.user?.index ?? null, reason: safeTerminationReason(reason), sourceEvent: safeTerminationEvent(sourceEvent),
      terminatedAt: nowIso(now), phase: ['input', 'source', 'selecting', 'commit', 'receipt'].includes(operation.phase) ? operation.phase : null,
      pendingStep: diagnosticSteps.includes(operation.step) ? operation.step : null,
      lastCompletedStep: diagnosticSteps.includes(operation.lastCompletedStep) ? operation.lastCompletedStep : null,
      requestDiagnosticId: operation.requestDiagnosticId ?? null, roundStartedAt: new Date(operation.started).toISOString(),
      sourceVerification: operation.sourceVerification ? clone(operation.sourceVerification) : null,
      finalVerification: operation.finalVerification ? clone(operation.finalVerification) : null,
      hostStop: operation.hostStop ?? null, reboundStates: operation.reboundStates ?? 0,
      timings, attempts: Object.freeze(attempts) });
  }
  // 只有更换了引用才补读一次轻量根。取消、超时、再变更都不能交付这份候选。
  async function confirmReboundRoot(source, operation) {
    const signal = operation.controller.signal;
    if (signal.aborted || operation.token !== epoch) return false;
    let timer, cancel;
    try {
      const expired = new Promise(resolve => {
        cancel = () => resolve(null);
        signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(cancel, Math.min(DEFAULT_COMMIT_TIME_TIMEOUT_MS, preparationTimeoutMs || DEFAULT_PREPARATION_TIMEOUT_MS));
      });
      const root = await Promise.race([recallRoot(operation, 'rebound'), expired]);
      return matchesSourceRoot(source, root) && !root.data.migrationDescriptorId
        && root.data.baselineId === stateSourceProof(source)?.baselineId;
    } catch { return false; }
    finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); }
  }


  function getState() {
    return Object.freeze({
      recallStatus: active ? 'running' : lastRecall?.status ?? (lastError ? 'error' : 'idle'),
      activeRecall: active ? Object.freeze({ token: active.token, generationType: active.type, phase: active.phase, pendingStep: active.step ?? null,
        lastCompletedStep: active.lastCompletedStep ?? null, pendingStepMs: active.stepStarted ? Math.max(0, Date.now() - active.stepStarted) : null,
        timings: active.currentTimeCheck ? { ...clone(active.timings), timeProjections: [
          ...clone(active.timings.timeProjections ?? []), active.currentTimeCheck.snapshot('inProgress')] } : clone(active.timings ?? {}),
        currentPreparation: active.currentPreparation ? clone(active.currentPreparation) : null,
        selectorProgress: active.selectorProgress ? clone(active.selectorProgress) : null,
        chatId: active.chatId ?? null, userMessageIndex: active.user?.index ?? null }) : null,
      lastRecall,
      // 只给独立私有诊断消费；记录自带 chatId，展示端可按当前聊天过滤，后台不能丢失切聊前的终止证据。
      lastTerminated,
      receiptSaveDiagnostic: sessionReceipt?.receiptSaveDiagnostic ?? null,
      lastPrequel,
      lastRecallBinding: lastRecallBinding ? Object.freeze({ chatId: lastRecallBinding.chatId, userMessageIndex: lastRecallBinding.userMessageIndex }) : null,
      lastRecallError: lastError,
      requestDiagnostic: requestDiagnostic.snapshot(active?.requestDiagnosticId ?? lastRecall?.requestDiagnosticId),
    });
  }

  function getPromptSnapshot() {
    if (!promptSnapshot) return null;
    return Object.freeze({
      chatId: promptSnapshot.chatId,
      hostChatId: promptSnapshot.hostChatId,
      recall: Object.freeze({ text: promptSnapshot.recallText }),
      prequel: Object.freeze({ text: promptSnapshot.prequelText }),
    });
  }

  function getPrequel() {
    const snapshot = hostAdapter.snapshot();
    return Object.freeze({ hostChatId: currentHostChatId(snapshot) || null, text: currentPrequelText(snapshot) });
  }

  let chatWrites = 0;
  async function savePrequel(value, { expectedHostChatId = null, expectedText = null } = {}) {
    const text = String(value ?? '');
    const snapshot = hostAdapter.snapshot();
    const hostChatId = currentHostChatId(snapshot);
    const context = snapshot.context;
    if (expectedHostChatId !== null && hostChatId !== expectedHostChatId || expectedText !== null && currentPrequelText(snapshot) !== expectedText) throw new Error('当前聊天前情已变化，请重新预览后确认。');
    if (!hostChatId) throw Object.assign(new Error('请先打开一个可保存的聊天。'), { code: 'V3_PREQUEL_CHAT_UNAVAILABLE' });
    if (typeof context?.saveChatMetadata !== 'function' && typeof context?.saveMetadata !== 'function') throw Object.assign(new Error('宿主不支持聊天元数据保存。'), { code: 'V3_PREQUEL_SAVE_UNAVAILABLE' });
    const metadata = context.chatMetadata;
    const hadPrevious = Object.hasOwn(metadata, PREQUEL_METADATA_KEY);
    const previous = metadata[PREQUEL_METADATA_KEY];
    if (text.trim()) metadata[PREQUEL_METADATA_KEY] = text;
    else delete metadata[PREQUEL_METADATA_KEY];
    chatWrites += 1;
    try {
      if (typeof context.saveChatMetadata === 'function') {
        const saved = await context.saveChatMetadata();
        if (saved !== true) throw Object.assign(new Error('聊天元数据未能持久化。'), { code: 'V3_PREQUEL_SAVE_FAILED' });
      } else await context.saveMetadata();
    } catch (error) {
      if (context.chatMetadata === metadata) {
        if (hadPrevious) metadata[PREQUEL_METADATA_KEY] = previous;
        else delete metadata[PREQUEL_METADATA_KEY];
      }
      throw error;
    } finally { chatWrites -= 1; }
    invalidate('prequelSaved');
    return Object.freeze({ hostChatId, text: text.trim() ? text : '' });
  }

  const prequelState = (operation, { error = null } = {}) => {
    const selection = operation?.prequelSelection;
    if (!selection?.injectionText && !error) return null;
    return Object.freeze({
      status: error ? 'error' : 'ready',
      hostChatId: operation.hostChatId || null,
      userMessageIndex: operation.user?.index ?? null,
      generationType: operation.type,
      injectionText: error ? '' : selection.injectionText,
      fragmentIndexes: Object.freeze(error ? [] : [...selection.fragmentIndexes]),
      estimatedCharacters: error ? 0 : selection.estimatedCharacters,
      estimatedTokens: error ? 0 : selection.estimatedTokens,
      characterBudget: selection?.characterBudget ?? 0,
      tokenBudget: selection?.tokenBudget ?? 0,
      error,
      createdAt: nowIso(now),
    });
  };

  function commitPrequelIfCurrent(operation) {
    if (!operation?.prequelSelection?.injectionText) return { ok: true, committed: false, snapshot: null };
    if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
    const snapshot = hostAdapter.snapshot();
    const user = latestUser(snapshot);
    if (currentHostChatId(snapshot) !== operation.hostChatId) return { ok: false, reason: 'chatChanged' };
    if (user?.index !== operation.user.index || user.message !== operation.user.message || user.message.mes !== operation.userText) return { ok: false, reason: 'userChanged' };
    if (liveRecallFrameKey(snapshot, operation.sanitizerOptions) !== operation.liveFrameKey) return { ok: false, reason: 'narrativeChanged' };
    promptPrequel(operation.prequelSelection.injectionText, operation.token, snapshot.context, { chatId: operation.chatId, hostChatId: operation.hostChatId });
    return { ok: true, committed: true, snapshot, user };
  }

  async function persistReceipt(snapshot, user, receipt, onSaveProgress = null) {
    const context = snapshot.context;
    if (typeof context?.saveChat !== 'function') return 'sessionOnly';
    const currentExtra = user.message.extra && typeof user.message.extra === 'object' && !Array.isArray(user.message.extra) ? user.message.extra : {};
    const hadPrevious = Object.hasOwn(currentExtra, RECALL_RECEIPT_KEY);
    const previousReceipt = currentExtra[RECALL_RECEIPT_KEY];
    const candidate = clone(receipt);
    const saveCandidate = { status: 'saving', hadPrevious, previousReceipt };
    receiptSaveCandidates.set(candidate, saveCandidate);
    user.message.extra = { ...currentExtra, [RECALL_RECEIPT_KEY]: candidate };
    chatWrites += 1;
    try {
      try { onSaveProgress?.('receiptSaveCall'); } catch {}
      const pending = context.saveChat();
      try { onSaveProgress?.('receiptSaveWait'); } catch {}
      await pending;
      try { onSaveProgress?.('receiptSaveReturned'); } catch {}
      // 后继回滚遇正常返回候选即停止；释放其更早历史，避免反复编辑把旧大回执串留在页面内。
      saveCandidate.status = 'returned'; saveCandidate.hadPrevious = false; saveCandidate.previousReceipt = null;
      return 'saveUnconfirmed';
    }
    catch (error) {
      saveCandidate.status = 'failed';
      const rawCode = String(error?.code ?? error?.name ?? 'V3_RECALL_RECEIPT_SAVE_FAILED');
      const code = /^(?:V3_|VECTOR_|BACKEND_|QQJ_|UND_ERR_|ERR_)[A-Z0-9_]{1,90}$/u.test(rawCode) || /^E[A-Z0-9_]{2,60}$/u.test(rawCode) ? rawCode : 'V3_RECALL_RECEIPT_SAVE_FAILED';
      try { onSaveProgress?.('receiptSaveFailed', code); } catch {}
      const latestExtra = user.message.extra;
      if (latestExtra && typeof latestExtra === 'object' && !Array.isArray(latestExtra) && latestExtra[RECALL_RECEIPT_KEY] === candidate) {
        const rolledBack = { ...latestExtra };
        // 编辑后的保存可覆盖仍在途的前轮候选；回滚跳过已失败前驱，避免双失败交错复活未保存回执。
        // 前驱仍在途或正常返回时保留原候选，继续失败则由其自身 CAS 回到更早历史；记录只留页面内。
        let rollback = saveCandidate;
        while (rollback.hadPrevious) {
          const predecessor = receiptSaveCandidates.get(rollback.previousReceipt);
          if (predecessor?.status !== 'failed') break;
          rollback = predecessor;
        }
        if (rollback.hadPrevious) rolledBack[RECALL_RECEIPT_KEY] = rollback.previousReceipt;
        else delete rolledBack[RECALL_RECEIPT_KEY];
        user.message.extra = rolledBack;
      }
      logger?.warn?.('[qianqianjie] V3 recall receipt persistence failed', { code: error?.code ?? error?.name ?? 'V3_RECALL_RECEIPT_SAVE_FAILED' });
      return 'sessionOnly';
    } finally { chatWrites -= 1; }
  }

  function receiptCandidates(user) {
    const stored = user.message.extra?.[RECALL_RECEIPT_KEY];
    const session = sessionReceipt?.userMessage === user.message ? sessionReceipt.receipt : null;
    return [session, stored].filter((value, index, values) => value && typeof value === 'object' && values.indexOf(value) === index);
  }

  function sameTurnIdentities(plan, identity) {
    if (typeof identityProjectionProvider !== 'function') return true;
    if (!identity || identity.unavailableSources?.length || !plan?.entityNames) return false;
    const deleted = new Set(identity.deletedEntityIds);
    return plan.entityNames.every(([id, name]) => !deleted.has(id)
      && resolveIdentityEntityId(id, identity) === id && (identity.currentNamesByEntityId?.[id] ?? name) === name);
  }
  async function projectFrozenReceipt(candidate, before, operation, queryContext, timings = null) {
    const original = candidate;
    operation.frozenCheck = true;
    operation.sourcesOnly = false;
    operation.verifyExcluded = false;
    operation.projectionExit = null;
    beginTimeCommit(operation, original.timeDependencies, null);
    operation.confirmedTimeRemoval = null;
    operation.timePresence = null;
    let batchGuard = false;
    let pairIdentity;
    let qianshiWitness = null;
    operation.monitor?.mark('receiptSummary');
    const manualSnapshot = typeof manualMemorySnapshot === 'function' ? manualMemorySnapshot() : null;
    if (manualSnapshot && operation.checkingReply && (manualSnapshot.root?.chatId!==candidate.chatId
      || manualSnapshot.root?.narrativeGeneration!==candidate.narrativeGeneration
      || manualSnapshot.rootRevision<candidate.rootRevision)) operation.checkingReply=false;
    if (manualSnapshot) candidate = refreshFrozenManualSummaries(candidate, manualSnapshot);
    operation.monitor?.mark('receiptIdentity');
    if (typeof identityProjectionProvider === 'function') {
      const entityNames = new Map(candidate.timeDependencies?.renderPlan?.entityNames ?? []);
      for (const place of candidate.selectedPlaces ?? []) if (!entityNames.has(place.placeEntityId)) {
        entityNames.set(place.placeEntityId, place.text.split('：')[0]);
      }
      const placeIds = new Set([...(candidate.selectedPlaces ?? []).map(place => place.placeEntityId),
        ...(candidate.timeDependencies?.renderPlan?.floors ?? []).flatMap(floor => floor.items.map(item => item.placeEntityId).filter(Boolean))]);
      const auxiliarySource = { status: 'ready', chatId: candidate.chatId, narrativeGeneration: candidate.narrativeGeneration,
        coverage: candidate.coverage, floorMemories: [], currentState: [], cseChanges: [],
        entities: [...entityNames].map(([entityId, displayName]) => ({ entityId, displayName,
          entityType: placeIds.has(entityId) ? 'place' : 'person', aliases: [] })),
        placeWorkspace: null };
      const fresh = await basePreparedSource(before, operation.sanitizerOptions, { operation, auxiliarySource });
      if (fresh?.status === 'ready') {
        pairIdentity = fresh.identityProjection;
        const source = withFrozenPlaceCorrections(fresh, manualSnapshot, candidate, before);
        candidate = await refreshAuxiliaryReceipt(candidate, source, queryContext, operation.controller?.signal);
      }
    }
    operation.monitor?.mark('receiptState');
    if (manualSnapshot) candidate = refreshFrozenManualCse(candidate, manualSnapshot);
    const deps = candidate.timeDependencies;
    const activeTime = deps?.mode === 'selected' && (deps.selectionCertificate?.unselectedCount > 0
      || [...deps.reminders,...deps.corrections].some(item=>!item.itemId.startsWith('annual:')));
    if (activeTime && typeof timeProjectionProvider !== 'function') {
      return blockFrozenTime(operation, 'incompleteRead', 'source');
    }
    if (typeof timeProjectionProvider === 'function'
      && (activeTime || (deps?.renderPlan && selectedManualTimeScope(deps, null).length > 0))) {
      operation.monitor?.mark('receiptTime');
      const cert=deps.selectionCertificate, basis=deps.renderPlan?.timeBasis;
      const userIndex=operation.user?.index;
      if(operation.checkingReply && !operation.readOnly && basis?.turn && cert?.reason==='model'
        && (!manualSnapshot || manualSnapshot.status==='ready') && candidate.userMessageIndex===userIndex
        && sameTurnTarget(operation, before, candidate, pairIdentity, manualSnapshot)){
        const source=manualSnapshot ? {status:'ready',chatId:candidate.chatId,narrativeGeneration:candidate.narrativeGeneration,
          headCheckpointId:manualSnapshot.root.headCheckpointId,rootRevision:manualSnapshot.rootRevision}
          : await basePreparedSource(before,operation.sanitizerOptions,{operation});
        if(source?.status!=='ready'||source.chatId!==candidate.chatId||source.narrativeGeneration!==candidate.narrativeGeneration
          ||source.rootRevision<candidate.rootRevision)return blockFrozenTime(operation,'incompleteRead','directory');
        operation.swipeGate=operation.batchBudgetChanged?'budget':source.rootRevision===candidate.rootRevision?'same':'advanced';
        const verified=await projectTimeForRecall(source,operation,'receipt',{turn:{
          index:userIndex,revision:basis.revision,saved:basis.turn,signal:operation.controller.signal,
          context:operation.contextSize,limit:operation.recallTokenLimit}});
        if(projectionWitness(verified)){
          beginTimeCommit(operation,deps,verified);
          batchGuard=verified.turnMatched && !operation.batchBudgetChanged;
          if(!batchGuard && operation.type === 'swipe')return blockFrozenTime(operation,'selectionContextChanged','source');
          if(!batchGuard && !operation.timeProof(operation.projectionStart).matched)
            return blockFrozenTime(operation,'sourceChanged','source');
        } else if(operation.type === 'swipe')return blockFrozenTime(operation,'incompleteRead','directory');
      }
      // A missing or changed turn proof alone cannot veto a manual retry.
      // The full check below can still refresh it or allow one fresh selection.
      if(!batchGuard) {
        let source;
        // Regenerations must see the same names, redirects, eligible memories
        // and state as the selector. Raw entities can disagree even on an unchanged
        // checkpoint. Use the current snapshot and the identity already read above.
        if (operation.regeneration && operation.checkingReply && !operation.readOnly
          && manualSnapshot?.status === 'ready' && pairIdentity && !pairIdentity.unavailableSources?.length
          && cert?.reason === 'model' && !operation.pairSeed) {
          const full = await projectRecallSource(manualSnapshot, now, null, before, operation.sanitizerOptions,
            hasRealtimeOrigin(), pairIdentity);
          if (full?.status !== 'ready' || full.readiness?.status === 'unknown'
            || !regenerationCurrent(operation.regeneration, hostAdapter.snapshot()))
            return blockFrozenTime(operation, 'incompleteRead', 'source');
          source = applyAuxiliaryProjection(full, pairIdentity);
        } else if (manualSnapshot?.root?.chatId === candidate.chatId) {
          const subjects = new Map();
          for (const state of candidate.selectedStates) {
            const subject = subjects.get(state.subjectEntityId) ?? { subjectEntityId: state.subjectEntityId, core: [], adaptive: [], situational: [] };
            (subject[state.layer] ?? subject.situational).push(state);
            subjects.set(state.subjectEntityId, subject);
          }
          source = { status: 'ready', chatId: candidate.chatId, headCheckpointId: manualSnapshot.root.headCheckpointId,
            rootRevision: manualSnapshot.rootRevision, narrativeGeneration: manualSnapshot.root.narrativeGeneration,
            floorMemories: (manualSnapshot.floorMemories ?? []).map(memory => ({ ...memory, floorMemoryId: memory.id })),
            currentState: [...subjects.values()], entities: (manualSnapshot.entities ?? []).map(entity => ({ ...entity, entityId: entity.id })),
            identityProjection: (operation.pairSeed && pairIdentity) || manualSnapshot.identityProjection || null };
        } else if (deps.selectionCertificate?.unselectedCount && !deps.selectionCertificate.projection
            && !deps.reminders.length && !deps.corrections.length && !deps.renderPlan?.manualTimeItems?.length) {
          // A reminder-only external provider has no selected source to refresh.
          // Supply the frozen scope and require identical full input bytes below.
          source = { status:'frozen', chatId:candidate.chatId, headCheckpointId:candidate.headCheckpointId,
            rootRevision:candidate.rootRevision, narrativeGeneration:candidate.narrativeGeneration,
            floorMemories:[], currentState:[], entities:[], identityProjection:null };
        } else source = await basePreparedSource(before, operation.sanitizerOptions, { operation });
        let projection = null, exit;
        if(operation.type==='swipe' && !operation.readOnly)operation.swipeGate=manualSnapshot?.root?.narrativeGeneration!==candidate.narrativeGeneration?'identity':manualSnapshot?.rootRevision<candidate.rootRevision?'root':'target';
        // Only a foreground TT receipt uses cooperative time checks. Do not give
        // it a commit deadline or change read-only Studio and native ST calls.
        if (operation.monitor && !operation.readOnly) {
          projection = await projectTimeForRecall(source, operation, 'receipt');
        } else {
          try {
            advanceOperation(operation, 'timeProjection');
            projection = await waitForRecallOperation(timeProjectionProvider(source, { readOnly: operation.readOnly === true,
              onTimeExit: reason => { exit = reason; } }), operation);
          } catch (error) {
            if (operation.controller.signal.aborted) throw error;
            logger?.warn?.('[qianqianjie] frozen time projection unavailable', { code: error?.code ?? error?.name ?? 'QQJ_TIME_READ_FAILED' });
          }
        }
        beginTimeCommit(operation, candidate.timeDependencies, projection);
        operation.projectionExit = exit ?? timings?.timeProjections?.at(-1)?.exit;
        if (operation.pairSeed && operation.pairBody && candidate===original && projection) {
          const body = operation.pairBody;
          if (manualSnapshot) operation.pairBody=async()=>{
            // Rebuild the ordinary source only after the token gate, from this
            // already available snapshot. Never read from storage or the model.
            if (manualSnapshot.status!=='ready' || manualSnapshot.root?.chatId!==candidate.chatId
              || manualSnapshot.rootRevision!==candidate.rootRevision
              || manualSnapshot.root.headCheckpointId!==candidate.headCheckpointId
              || manualSnapshot.root.narrativeGeneration!==candidate.narrativeGeneration
              || manualSnapshot.floors?.length>16 || manualSnapshot.floorMemories?.length>8
              || manualSnapshot.entities?.length>24 || manualSnapshot.stateDeltas?.length>24
              || (typeof identityProjectionProvider==='function' && !pairIdentity)
              || pairIdentity?.unavailableSources?.length || manualSnapshot.migrationDescriptor) return null;
            const full=await projectRecallSource(manualSnapshot,now,null,before,operation.sanitizerOptions,
              hasRealtimeOrigin(),pairIdentity);
            return body(applyAuxiliaryProjection(full,pairIdentity));
          };
          operation.pairVerified=await verifyPair(candidate,projection,source,operation);
          operation.pairBody=null;
        }
        if (!checkFrozenTime(candidate, projection, operation, exit ?? timings?.timeProjections?.at(-1)?.exit)) return null;
        if (cert?.unselectedCount && !cert.projection && !await sameReminderInputs(cert, projection)) {
          return blockFrozenTime(operation, 'selectionInputChanged', 'ranking');
        }
        // Legacy receipts have no rendering plan. Reuse only when every
        // retained reference still has the exact same positive witness.
        if (!deps.renderPlan && !timeDependenciesCurrent(deps, projection)) return blockFrozenTime(operation, 'dependencyUnknown', 'source');
        const paused = new Set(projection?.pausedQianshiReminderIds ?? []);
        const selectedPaused = paused.size && typeof qianshiDeletionProvider === 'function'
          ? (candidate.timeDependencies.reminders ?? []).filter(item => item.qianshiRef && paused.has(item.itemId)) : [];
        const deferReminders = new Set();
        if (selectedPaused.length) {
          qianshiWitness = await readFrozenQianshiWitness(candidate, operation);
          const { manual } = qianshiWitness;
          const explicitStops = new Set([...(manual?.closedMatterIds ?? []), ...(manual?.stoppedMatterIds ?? [])]);
          for (const item of selectedPaused) if (explicitStops.has(item.qianshiRef.matterId)
            && !qianshiWitness.affectedMatters.has(item.qianshiRef.matterId)) deferReminders.add(item.itemId);
        }
        if (projection) {
          const prior = candidate;
          candidate = refreshFrozenManualTime(candidate, source, projection, deferReminders, operation.timePresence);
          batchGuard = multiBatch(deps,projection);
          if (batchGuard && !cert?.unselectedCount && (!cert?.projection || projection.fingerprint !== 'sha256:'+cert.projection)
            && !await verifyBatchInputs(prior,candidate,projection,operation)) return null;
        }
      }
    }
    operation.monitor?.mark('receiptSources');
    const endSources = operation.monitor?.section('sourceCheck');
    const verified = await verifyFrozenReceiptSources(candidate, before, operation, timings);
    endSources?.();
    if (!verified) return operation.confirmedTimeRemoval || operation.verifyExcluded || batchGuard || operation.receiptSourcesReady
      ? blockFrozenTime(operation, 'sourceChanged', 'source') : null;
    if (verified.effectiveMemory?.manualByFloor.size) {
      const summaries = new Map([...verified.effectiveMemory.manualByFloor].map(([floorId, memory]) => [floorId, memory]));
      const grouped = new Map();
      for (const [floorId, memory] of summaries) {
        const record = grouped.get(memory.id) ?? { ...memory, recordStatus: 'active', sourceFloorIds: [] };
        record.sourceFloorIds.push(floorId);
        grouped.set(memory.id, record);
      }
      candidate = refreshFrozenManualSummaries(candidate, { root: candidate, floorMemories: [...grouped.values()] });
    }
    candidate = await refreshFrozenKnowledgeScope(candidate, manualSnapshot, before, queryContext, operation);
    if (!verifyTimeRemoval(original, candidate, operation)) return null;
    if (operation.confirmedTimeRemoval && !await matchesReplay(original.timeDependencies.selectionCertificate, candidate)) {
      return blockFrozenTime(operation, 'remainingChanged', 'source');
    }
    const manualReceiptChanged = candidate !== original;
    if (manualReceiptChanged && !operation.readOnly) {
      candidate = { ...candidate, receiptFingerprint: await fingerprint(JSON.stringify(receiptMaterial(candidate))) };
    }
    operation.monitor?.mark('receiptFilter');
    const commitStarted = Date.now();
    if (typeof qianshiDeletionProvider === 'function' && (candidate.qianshiProgress || (candidate.timeDependencies?.reminders ?? []).some(item => item.qianshiRef) || candidate.selectedFloors.some(floor=>floor.backgroundRefs?.length))) advanceOperation(operation, 'deletionWitness');
    qianshiWitness ??= await readFrozenQianshiWitness(candidate, operation);
    const filtered = await filterFrozenQianshi(candidate, qianshiWitness);
    if (operation.pairVerified && (filtered.temporary || filtered.unavailable
      || !await pairedReceiptMatches(operation,filtered.receipt)))
      return blockFrozenTime(operation,'remainingChanged','source');
    if (batchGuard) {
      // Check the final text, including any manual and knowledge refresh.
      const limits = deps.renderPlan?.limits;
      const budget = recallBudget(operation.contextSize,{},operation.recallTokenLimit);
      const text = filtered.receipt.injectionText;
      if (text.length > budget.totalCharacters || ((!limits || budget.totalTokens < limits.estimatedTokenBudget
        || text !== original.injectionText) && estimateRecallTokens(text) > budget.totalTokens)) {
        return blockFrozenTime(operation,'budgetExceeded','budget');
      }
    }
    if (operation.verifyExcluded && (filtered.unavailable || filtered.temporary
      || !await matchesExcludedReplay(original.timeDependencies.selectionCertificate, filtered.receipt, operation))) {
      return operation.sourcesOnly ? blockFrozenTime(operation,'selectionContextChanged','budget')
        : blockFrozenTime(operation,'remainingChanged','source');
    }
    let manualReceipt = null;
    if (manualReceiptChanged && !filtered.unavailable) {
      // 已确认的删除仍随正常人工修订保存。可撤回的跟进状态只影响本次注入。
      manualReceipt = !filtered.temporary ? filtered.receipt : filtered.deleted
        ? (await filterFrozenQianshi(candidate, qianshiWitness, { applyManual: false })).receipt : candidate;
    }
    return { ...filtered, manualReceipt, commitStarted };
  }

  async function readStudioRewriteRecall({ chat, messageId, message } = {}) {
    if (!enabled() || active || !Array.isArray(chat) || messageId !== chat.length - 1
      || !message || chat[messageId] !== message || message.is_user !== false || message.is_system === true) return null;
    const before = hostAdapter.snapshot();
    if (before.chat !== chat) return null;
    const user = latestUser(before), chatId = currentChatId(before), hostChatId = currentHostChatId(before);
    if (!user || user.index >= messageId || !chatId || !hostChatId) return null;
    const readEpoch = epoch, userText = user.message.mes, sourceText = message.mes;
    const prepared = lastRecallBinding?.message === user.message && lastRecallBinding.text === userText
      && promptSnapshot?.chatId === chatId && promptSnapshot.hostChatId === hostChatId ? promptSnapshot : null;
    const candidates = receiptCandidates(user);
    if (!candidates.length) return null;
    const userFingerprint = await fingerprint(userText);
    const operation = { token: readEpoch, controller: new AbortController(), sanitizerOptions: currentSanitizerOptions(), readOnly: true };
    const locationLimit = recentBodyFloorLimit();
    const locationMatches = (receipt, snapshot) => receiptLocationMatches(receipt,
      captureLatestLocationReference(snapshot, operation.sanitizerOptions, locationLimit, studioLocationScope(receipt, user.index, messageId)));
    let receipt = null;
    for (const candidate of candidates) {
      const valid = await persistedReceiptValid(candidate, { chatId, userIndex: user.index, userFingerprint }, fingerprint);
      if (valid && locationMatches(valid, before)) { receipt = valid; break; }
    }
    if (!receipt) return null;
    const prequelText = prepared?.recallText === receipt.injectionText ? prepared.prequelText : '';
    operation.prequelSourceText = prequelText || currentPrequelText(before);
    const coreChat = withoutStudioTemporaryMessages(chat.slice(0, messageId));
    const queryContext = buildRecallQueryContext({ coreChat, assistantTurns: 1,
      canonicalAssistantByCoreIndex: recallFrameAssistantContents(coreChat, operation.sanitizerOptions),
      previousUserText: previousVisibleUserText(before, user.index, operation.sanitizerOptions) });
    const projected = await projectFrozenReceipt(receipt, before, operation, queryContext);
    if (!projected) return null;
    const after = hostAdapter.snapshot(), currentUser = latestUser(after);
    if (!enabled() || active || epoch !== readEpoch || after.chat !== chat || chat.length - 1 !== messageId
      || currentChatId(after) !== chatId || currentHostChatId(after) !== hostChatId || chat[messageId] !== message
      || message.mes !== sourceText || currentUser?.index !== user.index || currentUser.message !== user.message
      || user.message.mes !== userText || !locationMatches(receipt, after)
      || !timeCommitCurrent(operation, projected.receipt, 'inject')) return null;
    return Object.freeze({ recallText: projected.receipt.injectionText, prequelText, depth: RECALL_PROMPT_DEPTH });
  }

  function finishReceiptPersistence(owner, receiptPersistence, receiptMs, receiptSaveDiagnostic = null) {
    // 保存属于首次封签的 user，而非生成 epoch；同 user 冻结复用仍能接收结果，切聊／编辑／新选材则失效。
    if (sessionReceipt?.owner !== owner) return;
    const snapshot = hostAdapter.snapshot(), user = latestUser(snapshot);
    if (currentChatId(snapshot) !== owner.chatId || currentHostChatId(snapshot) !== owner.hostChatId
      || user?.message !== owner.userMessage || user.message.mes !== owner.userText) return;
    sessionReceipt = Object.freeze({ ...sessionReceipt, receiptMs,
      receipt: Object.freeze({ ...sessionReceipt.receipt, receiptPersistence }),
      ...(receiptSaveDiagnostic ? { receiptSaveDiagnostic: Object.freeze({ ...receiptSaveDiagnostic }) } : {}) });
    if (lastRecallReceiptOwner !== owner || !lastRecall || active
      || lastRecallBinding?.message !== user.message || lastRecallBinding.text !== owner.userText) return;
    // 只补保存诊断，不重建冻结材料；人工删除后的过滤、放行计时及结束／停止后的展示均保持。
    lastRecall = Object.freeze({ ...lastRecall, receiptPersistence,
      ...(receiptSaveDiagnostic ? { receiptSaveDiagnostic: Object.freeze({ ...receiptSaveDiagnostic }) } : {}),
      timings: Object.freeze({ ...lastRecall.timings, receiptMs }) });
    notify();
  }

  function updateReceiptSave(owner, startedMs, step, errorCode = null) {
    if (sessionReceipt?.owner !== owner) return null;
    const snapshot = hostAdapter.snapshot(), user = latestUser(snapshot);
    if (currentChatId(snapshot) !== owner.chatId || currentHostChatId(snapshot) !== owner.hostChatId
      || user?.message !== owner.userMessage || user.message.mes !== owner.userText) return null;
    const status = step === 'receiptSaveReturned' ? 'returned' : step === 'receiptSaveFailed' ? 'failed' : 'running';
    const diagnostic = Object.freeze({ chatId: owner.chatId, status, step, startedAt: new Date(startedMs).toISOString(), elapsedMs: Math.max(0, Date.now() - startedMs),
      errorCode: errorCode && (/^(?:V3_|VECTOR_|BACKEND_|QQJ_|UND_ERR_|ERR_)[A-Z0-9_]{1,90}$/u.test(errorCode) || /^E[A-Z0-9_]{2,60}$/u.test(errorCode)) ? errorCode : null });
    sessionReceipt = Object.freeze({ ...sessionReceipt, receiptSaveDiagnostic: diagnostic });
    if (lastRecallReceiptOwner === owner && lastRecall && !active) lastRecall = Object.freeze({ ...lastRecall, receiptSaveDiagnostic: diagnostic });
    notify();
    return diagnostic;
  }

  function withoutDeletedBackground(receipt, deletedIds, affectedMatters, unavailable) {
    const plan=receipt.timeDependencies?.renderPlan;
    if (!plan) return receipt;
    const removedLines=new Set(plan.floors.flatMap(floor=>floor.items).filter(item=>item.backgroundLineId && item.qianshiRef
      && (unavailable || deletedIds.has(item.qianshiRef.eventId) || affectedMatters.has(item.qianshiRef.matterId))).map(item=>item.backgroundLineId));
    if (!removedLines.size) return receipt;
    const floors=plan.floors.flatMap(floor=>{
      const items=floor.items.filter(item=>!removedLines.has(item.backgroundLineId));
      return items.length?[{...floor,items}]:[];
    });
    const updated={...receipt,timeDependencies:{...receipt.timeDependencies,renderPlan:{...plan,floors}}};
    const source={entities:(plan.entityNames ?? []).map(([entityId,displayName])=>({entityId,displayName}))};
    return withoutStaleTime(updated,source,{corrections:Object.fromEntries(receipt.timeDependencies.corrections.map(item=>[item.key,item])),
      reminders:receipt.timeDependencies.reminders},unavailable?'optionalBackgroundDeletionUnavailable':'backgroundManuallyDeleted') ?? receipt;
  }

  async function readFrozenQianshiWitness(receipt, operation) {
    if (typeof qianshiDeletionProvider !== 'function' || !receipt.qianshiProgress
      && !(receipt.timeDependencies?.reminders ?? []).some(item => item.qianshiRef)
      && !(receipt.selectedFloors ?? []).some(floor=>floor.backgroundRefs?.length)) return null;
    let deletion, unavailable = false;
    try {
      const eventIds = receipt.qianshiProgress?.eventIds ?? [];
      const matterIds = [...new Set([...(receipt.qianshiProgress?.matterIds ?? []),
        ...(receipt.timeDependencies?.reminders ?? []).map(item => item.qianshiRef?.matterId).filter(Boolean)])];
      deletion = await waitForRecallOperation(qianshiDeletionProvider({ eventIds, matterIds,
        narrativeGeneration: receipt.narrativeGeneration, throughAssistantSeq: receipt.coverage?.stableThroughAssistantSeq }), operation);
      if (!deletion || !Array.isArray(deletion.events)) throw new TypeError('千事删除状态不可用');
    } catch (error) {
      if (operation.controller.signal.aborted) throw error;
      unavailable = true;
    }
    if (!unavailable && deletion.chatId !== receipt.chatId) throw Object.assign(new Error('当前聊天已变化。'), { code: 'V3_RECALL_CHAT_CHANGED' });
    const deletedIds = new Set(unavailable ? receipt.qianshiProgress?.eventIds ?? [] : deletion.events.map(event => event.eventId));
    const witness = unavailable ? [] : await qianshiDeletionWitness(receipt, deletion.events, fingerprint);
    const prior = new Map((receipt.qianshiDeletionWitness ?? []).map(value => [value.matterId, value.fingerprint]));
    const affectedMatters = new Set(unavailable ? [...(receipt.qianshiProgress?.matterIds ?? []),
      ...(receipt.timeDependencies?.reminders ?? []).map(item => item.qianshiRef?.matterId).filter(Boolean)] : []);
    for (const value of witness) {
      if (prior.has(value.matterId) ? prior.get(value.matterId) !== value.fingerprint
        : deletion.events.some(event => event.matterId === value.matterId)) affectedMatters.add(value.matterId);
    }
    return { deletedIds, affectedMatters, unavailable, manual: unavailable ? null : deletion.manual };
  }

  async function filterFrozenQianshi(receipt, witness, { applyManual = true } = {}) {
    if (!witness) return { receipt, unavailable: false };
    const { deletedIds, affectedMatters, unavailable } = witness;
    const prunedBackground = withoutDeletedBackground(receipt, deletedIds, affectedMatters, unavailable);
    const deletedBackground = prunedBackground !== receipt;
    if (deletedBackground) receipt = { ...prunedBackground, receiptFingerprint: await fingerprint(JSON.stringify(receiptMaterial(prunedBackground))) };
    const oldQianshi = receipt.qianshiProgress;
    const eventIds = (oldQianshi?.eventIds ?? []).filter(id => !deletedIds.has(id));
    const manual = applyManual ? witness.manual : null;
    const closedMatterIds = new Set([...(manual?.closedMatterIds ?? []), ...(manual?.stoppedMatterIds ?? [])]);
    const keepMatter = id => !affectedMatters.has(id) && !closedMatterIds.has(id);
    const matterIds = (oldQianshi?.matterIds ?? []).filter(keepMatter);
    const savedTime = receipt.timeDependencies;
    const reminders = (savedTime?.reminders ?? []).filter(item => keepMatter(item.qianshiRef?.matterId));
    const deletedMaterial = eventIds.length !== (oldQianshi?.eventIds?.length ?? 0)
      || (oldQianshi?.matterIds ?? []).some(id => affectedMatters.has(id))
      || (savedTime?.reminders ?? []).some(item => affectedMatters.has(item.qianshiRef?.matterId));
    const removedManual = (oldQianshi?.matterIds ?? []).some(id => closedMatterIds.has(id) && !affectedMatters.has(id))
      || (savedTime?.reminders ?? []).some(item => closedMatterIds.has(item.qianshiRef?.matterId) && !affectedMatters.has(item.qianshiRef?.matterId));
    const closedTimeline = manual?.closedTimeline ?? [];
    const schedules = { ...manual?.schedules };
    for (const item of savedTime?.renderPlan?.manualTimeItems ?? []) {
      const matterId = item.schedule?.matterId;
      if (matterId && !Object.hasOwn(schedules, matterId)) schedules[matterId] = item.schedule.time;
    }
    if (!unavailable && !deletedMaterial && !removedManual && !closedTimeline.length && !Object.keys(schedules).length) return { receipt, unavailable: false };
    // 冻结正文只过滤已选行。较新的自动进展不得重新写入旧轮提醒或时间线。
    let qianshi = null, changedSuffix = false;
    if (oldQianshi && !unavailable) {
      const text = filterFrozenQianshiText(oldQianshi, { eventIds, matterIds, closedTimeline, schedules });
      changedSuffix = closedTimeline.length > 0 && text !== oldQianshi.text;
      if (!deletedMaterial && !removedManual && text === oldQianshi.text) return { receipt, unavailable: false };
      qianshi = await sealQianshiProgress({ ...oldQianshi, text, eventIds, matterIds });
    }
    let ordinaryText = removeQianshiProgress(receipt.injectionText, oldQianshi, savedTime);
    const timeDependencies = savedTime?.mode === 'selected' ? { ...savedTime, reminders } : savedTime;
    if (reminders.length !== (savedTime?.reminders?.length ?? 0)) {
      const timeBlock = (rows, header) => rows.length ? [header, ...rows.map(item => `- ${item.text}`)].join('\n') + '\n' : '';
      for (const header of ['[时间参考]', '[时间参考（当前推测及预计/期限节点尚未获正文确认，不代表已经发生或完成）]']) {
        const suffix = `${timeBlock(savedTime.reminders, header)}</qqj_recalled_context>`;
        if (ordinaryText.endsWith(suffix)) {
          ordinaryText = ordinaryText.slice(0, -suffix.length) + `${timeBlock(reminders, header)}</qqj_recalled_context>`; break;
        }
      }
      if (ordinaryText === '<qqj_recalled_context>\n</qqj_recalled_context>') ordinaryText = '';
    }
    const injectionText = appendQianshiProgress(ordinaryText, qianshi, timeDependencies);
    const removedReminders = (savedTime?.reminders?.length ?? 0) - reminders.length;
    const stages = receipt.stages ? { ...stagesWithQianshiBudget(stagesWithoutQianshi(receipt.stages, oldQianshi, injectionText), qianshi), estimatedTokenCount: estimateRecallTokens(injectionText),
      timeReminderCount: reminders.length, finalInjectionItemCount: Math.max(0, (receipt.stages.finalInjectionItemCount ?? 0) - removedReminders) } : null;
    const next = { ...receipt, qianshiProgress: qianshi, timeDependencies, injectionText, stages,
      completionStatus: injectionText ? 'ready' : 'empty', skipReasons: [...new Set([...receipt.skipReasons,
        ...(unavailable ? ['optionalQianshiDeletionUnavailable'] : deletedMaterial ? ['qianshiManuallyDeleted'] : []),
        ...(removedManual || changedSuffix ? ['qianshiManuallyStopped'] : [])])] };
    return { receipt: { ...next, receiptFingerprint: await fingerprint(JSON.stringify(receiptMaterial(next))) }, unavailable,
      deleted: deletedBackground || deletedMaterial, temporary: removedManual || changedSuffix };
  }

  function fitReusedPrequel(operation, receipt, contextSize) {
    const selected = operation.prequelSelection;
    if (!selected?.injectionText || !receipt?.injectionText) return;
    const budget = recallBudget(contextSize, {}, operation.recallTokenLimit);
    const remainingCharacters = Math.max(0, budget.totalCharacters - receipt.injectionText.length);
    const remainingTokens = Math.max(0, budget.totalTokens - estimateRecallTokens(receipt.injectionText));
    if (selected.estimatedCharacters <= remainingCharacters && selected.estimatedTokens <= remainingTokens) return;
    operation.prequelSelection = selectPrequel({
      text: operation.prequelSourceText,
      queryContext: operation.queryContext,
      contextSize,
      maxCharacters: Math.min(selected.characterBudget, remainingCharacters),
      maxTokens: Math.min(selected.tokenBudget, remainingTokens),
    });
  }

  function commitFrozenReceiptIfCurrent({ operation, receipt, userIndex, hostGuard }) {
    if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
    // 原选材料的人工操作在此前承接；此处同步核对宿主边界并注入冻结结果。
    // user 消息对象是生命周期边界；最后守卫与注入同步完成，迟到请求不能跨过提交点。
    const snapshot = hostAdapter.snapshot();
    const user = latestUser(snapshot);
    const current = operation.token === epoch
      && !operation.controller.signal.aborted
      && currentHostChatId(snapshot) === operation.hostChatId
      && currentChatId(snapshot) === receipt.chatId
      && user?.index === userIndex
      && user.message === hostGuard.userMessage
      && user.message.mes === hostGuard.userText
      && (!operation.regeneration || regenerationCurrent(operation.regeneration, snapshot))
      && liveRecallFrameKey(snapshot, operation.sanitizerOptions) === operation.liveFrameKey;
    if (!current) {
      if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
      if (currentHostChatId(snapshot) !== operation.hostChatId || currentChatId(snapshot) !== receipt.chatId) return { ok: false, reason: 'chatChanged' };
      if (user?.index !== userIndex || user?.message !== hostGuard.userMessage || user?.message?.mes !== hostGuard.userText) return { ok: false, reason: 'userChanged' };
      return { ok: false, reason: 'narrativeChanged' };
    }
    if (!timeCommitCurrent(operation, receipt, 'inject')) return { ok: false, reason: 'selectedRefsChanged' };
    const binding = { chatId: receipt.chatId, hostChatId: operation.hostChatId };
    if (receipt.injectionText) prompt(receipt.injectionText, operation.token, snapshot.context, binding);
    if (operation.prequelSelection?.injectionText) {
      promptPrequel(operation.prequelSelection.injectionText, operation.token, snapshot.context, binding);
      operation.prequelCommitted = true;
    }
    return { ok: true, snapshot, user };
  }

  function commitPart(operation, name) {
    if (!operation.monitor || !operation.commitMark) return;
    const now = Date.now(), parts = operation.timings.commitParts ??= {};
    parts[name] = (parts[name] ?? 0) + Math.max(0, now - operation.commitMark);
    operation.commitMark = now;
  }

  async function commitPromptIfCurrent({ operation, source, receipt, selectedFloors, selectedFloorsForValidation, selectedStates, selectedCseChanges = [], timeDependencies, userIndex, userFingerprint, hostGuard, injectionText }) {
    let finalReceipt = receipt, liveTime;
    const markVerificationFailure = (step, reason, reference = null, stateMismatch = null) => {
      operation.finalVerification = { ...(operation.sourceVerification ?? {}), step, failure: { step, reason,
        ...(reference ? { reference } : {}), ...(stateMismatch && { stateMismatch }) } };
    };
    if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
    const before = hostAdapter.snapshot();
    const beforeUser = latestUser(before);
    if (currentChatId(before) !== source.chatId) return { ok: false, reason: 'chatChanged' };
    if (beforeUser?.index !== userIndex || beforeUser?.message !== hostGuard.userMessage) return { ok: false, reason: 'userChanged' };
    if (beforeUser.message.mes !== hostGuard.userText) return { ok: false, reason: 'userChanged' };
    if (liveRecallFrameKey(before, operation.sanitizerOptions) !== operation.liveFrameKey) return { ok: false, reason: 'narrativeChanged' };
    const currentUserFingerprint = await fingerprint(beforeUser.message.mes);
    if (currentUserFingerprint !== userFingerprint) return { ok: false, reason: 'userChanged' };
    if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
    const verifyHostCoverage = source.readiness !== null && source.readiness !== undefined;
    commitPart(operation, 'start');
    const endSources = operation.monitor?.section('sourceCheck');
    let currentSource = await basePreparedSource(verifyHostCoverage ? before : null, operation.sanitizerOptions, { fresh: true, operation, sourceToVerify: source });
    endSources?.();
    commitPart(operation, 'source');
    if (currentSource !== source) {
      if (currentSource?.status !== 'ready') {
        const reason = currentSource?.status === 'stale' ? 'sourceStale' : 'sourceUnavailable';
        markVerificationFailure('sourcePreparation', reason);
        const sourceError = technicalSourceError(currentSource);
        if (sourceError) throw sourceError;
        return { ok: false, reason };
      }
      if (currentSource.rootVerified === false) { markVerificationFailure('rootVerification', 'sourceUnavailable'); return { ok: false, reason: 'sourceUnavailable' }; }
      if (currentSource.chatId !== source.chatId) return { ok: false, reason: 'chatChanged' };
      if (currentSource.narrativeGeneration !== source.narrativeGeneration) return { ok: false, reason: 'narrativeChanged' };
      advanceOperation(operation, 'bodyWitness');
      const matchStarted = Date.now();
      currentSource = Object.freeze({ ...currentSource, bodyMatch: await attachCoreBodyMatch(currentSource, operation.coreBodyWitness, before, operation.sanitizerOptions, fingerprint, recentBodyFloorLimit(), operation.locationReferenceSnapshot) });
      operation.timings.commitBodyMatchMs = Date.now() - matchStarted;
    }
    commitPart(operation, 'body');
    const auxiliaryStarted = Date.now();
    const placeSource = currentSource.placeCorrectionLinks === undefined && typeof manualMemorySnapshot === 'function'
      && shouldRefreshRecallPlaceCorrections(currentSource, finalReceipt)
      ? withFrozenPlaceCorrections(currentSource, manualMemorySnapshot(), finalReceipt, before) : currentSource;
    const auxiliaryReceipt = await refreshAuxiliaryReceipt(finalReceipt, placeSource, operation.queryContext, operation.controller.signal);
    operation.timings.commitAuxiliaryMs = Date.now() - auxiliaryStarted;
    if (auxiliaryReceipt !== finalReceipt) {
      finalReceipt = auxiliaryReceipt;
      injectionText = finalReceipt.injectionText;
      timeDependencies = finalReceipt.timeDependencies;
    }
    if (!timeDependenciesValid(timeDependencies)) { markVerificationFailure('timeDependencies', 'invalid'); return { ok: false, reason: 'selectedRefsChanged' }; }
    commitPart(operation, 'auxiliary');
    const usesSchedule = finalReceipt.qianshiProgress?.matterIds?.some(id => source.timeProjection?.qianshiSchedules?.[id]);
    beginTimeCommit(operation, timeDependencies, timeDependencies.selectionCertificate?.unselectedCount ? source.timeProjection : null);
    if (usesSchedule || timeDependencies.mode === 'projection' || timeDependencies.corrections.length || timeDependencies.reminders.length) {
      // Only a fresh model selection behind the full multi-batch fingerprint
      // guard can re-read a head. Never restart selection or its time budget.
      const selectedHead = timeDependencies.mode === 'selected' && timeDependencies.selectionCertificate?.reason === 'model'
        && multiBatch(timeDependencies,source.timeProjection) && source.timeProjection?.fingerprint
        ? projectionWitness(source.timeProjection)?.headRevision : null;
      liveTime = typeof timeProjectionProvider === 'function'
        ? await projectTimeForRecall(currentSource, operation, 'commit', {selectedHead}) : currentSource.timeProjection;
      beginTimeCommit(operation, timeDependencies, liveTime);
      if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
      const cert = timeDependencies.selectionCertificate;
      operation.modelAudit?.commit(source.timeProjection,liveTime,timeDependencies,finalReceipt,source,currentSource);
      // A failed second read has no witness. Use the original projection
      // as well, so losing the whole directory cannot bypass the batch guard.
      const guarded = timeDependencies.mode === 'selected'
        && (multiBatch(timeDependencies,source.timeProjection) || multiBatch(timeDependencies,liveTime));
      const expected = cert?.projection ? 'sha256:'+cert.projection : source.timeProjection?.fingerprint;
      if ((guarded || (cert?.unselectedCount && cert.projection)) && (!expected || liveTime?.fingerprint !== expected)) {
        if (guarded) blockFrozenTime(operation,liveTime?'batchInputsChanged':'incompleteRead',liveTime?'source':'directory');
        else blockFrozenTime(operation, 'selectionInputChanged', 'ranking');
        return { ok:false, reason:'selectedRefsChanged' };
      }
      if (!timeDependenciesCurrent(timeDependencies, liveTime)) {
        if (operation.commitTimeExpired) {
          const plan = timeDependencies.renderPlan;
          if (timeDependencies.mode !== 'selected' || !Array.isArray(plan?.floors)
            || !nonNegativeInteger(plan.limits?.estimatedTokenBudget) || !nonNegativeInteger(plan.limits?.maxCharacters)) {
            markVerificationFailure('timeDependencies', 'timeout');
            return { ok: false, reason: 'selectedRefsChanged' };
          }
        }
        finalReceipt = withoutStaleTime(finalReceipt, currentSource, liveTime, operation.commitTimeExpired ? 'timeProjectionTimeout' : undefined);
        if (!finalReceipt) { markVerificationFailure('timeDependencies', 'changed'); return { ok: false, reason: 'selectedRefsChanged' }; }
        injectionText = finalReceipt.injectionText;
        // 时间重排可能裁掉材料，后续只对实际保留的状态更新引用。
        selectedStates = finalReceipt.selectedStates;
      }
    }
    if (finalReceipt !== receipt) {
      selectedFloors = finalReceipt.selectedFloors;
      selectedStates = finalReceipt.selectedStates;
      selectedCseChanges = finalReceipt.selectedCseChanges;
      selectedFloorsForValidation = finalReceipt.timeDependencies?.renderPlan?.floors ?? selectedFloorsForValidation;
    }
    commitPart(operation, 'time');
    advanceOperation(operation, 'qianshiProgress');
    currentSource = await attachQianshiProgress(Object.freeze({ ...currentSource, timeProjection: liveTime === undefined ? currentSource.timeProjection ?? source.timeProjection : liveTime }), operation.queryContext, before,
      { eventIds: finalReceipt.qianshiProgress?.eventIds ?? [], matterIds: finalReceipt.qianshiProgress?.matterIds ?? [],
        pendingHeader: qianshiRecallPendingHeader(finalReceipt.qianshiProgress?.text),
        scopeLine: qianshiProgressScopeLine(finalReceipt.qianshiProgress) });
    if (!qianshiProgressCurrent(finalReceipt.qianshiProgress, currentSource.qianshiProgress)) {
      const original = finalReceipt.qianshiProgress;
      const qianshiProgress = await sealQianshiProgress(unchangedQianshiRows(original, currentSource.qianshiProgress, currentSource.qianshiVerificationRows));
      const ordinary = removeQianshiProgress(injectionText, original, finalReceipt.timeDependencies);
      injectionText = appendQianshiProgress(ordinary, qianshiProgress, finalReceipt.timeDependencies);
      finalReceipt = { ...finalReceipt, qianshiProgress, injectionText,
        stages: stagesWithQianshiBudget(stagesWithoutQianshi(finalReceipt.stages, original, injectionText), qianshiProgress),
        completionStatus: injectionText ? 'ready' : 'empty',
        skipReasons: [...new Set([...(finalReceipt.skipReasons ?? []), 'optionalQianshiChanged'])] };
    }
    commitPart(operation, 'progress');
    const endReferences = operation.monitor?.section('references');
    advanceOperation(operation, 'commitVerification');
    const reboundGuards = new Map();
    const rebind = equivalentStateRebinder(source, currentSource, operation.sourceVerification, finalReceipt.timeDependencies, before, reboundGuards);
    const checkedStates = rebind ? selectedStates.slice() : selectedStates;
    let failedReference = null, stateMismatch = null;
    const recordFailure = (reference, value, subject) => {
      failedReference = reference;
      if (reference.kind === 'state') stateMismatch = explainStateMismatch(value, subject,
        source.migrationDescriptor || currentSource.migrationDescriptor);
    };
    if (!await sourceRefsValid({ selectedFloors, selectedStates: checkedStates, selectedCseChanges }, currentSource, source, recordFailure, selectedFloorsForValidation, rebind)) {
      const { reason, ...position } = failedReferenceIssue(failedReference, { selectedFloors, selectedStates, selectedCseChanges }, source, currentSource, before);
      markVerificationFailure(failedReference?.step ?? 'selectedReference', reason ?? 'changed', failedReference && { ...failedReference, ...position }, reason && reason !== 'changed' ? null : stateMismatch);
      return { ok: false, reason: 'selectedRefsChanged' };
    }
    const rebound = rebind ? checkedStates.filter((item, index) => item !== selectedStates[index]).length : 0;
    if (rebound) {
      selectedStates = checkedStates;
      finalReceipt = { ...finalReceipt, selectedStates, rootRevision: currentSource.rootRevision, headCheckpointId: currentSource.headCheckpointId };
    }
    const bodyGuardSanitizer = operation.sanitizerOptions;
    const selected = captureSelectedSourceGuards({ selectedFloors, selectedStates, selectedCseChanges }, currentSource, before, source);
    if (selected.reason) {
      markVerificationFailure('sourceBodyGuard', selected.reason, selected.reference);
      return { ok: false, reason: 'selectedRefsChanged' };
    }
    const coveredBodyGuards = await captureCoveredBodyGuards(source, currentSource, before, bodyGuardSanitizer, fingerprint);
    if (coveredBodyGuards === null) { markVerificationFailure('coveredBodyGuard', 'changed'); return { ok: false, reason: 'narrativeChanged' }; }
    if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
    if (rebound) {
      const verified = await confirmReboundRoot(currentSource, operation);
      if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
      if (!verified) { markVerificationFailure('rootVerification', 'recheckFailed'); return { ok: false, reason: 'sourceUnavailable' }; }
    }
    commitPart(operation, 'refs');
    endReferences?.();
    const endHost = operation.monitor?.section('hostCheck');
    // This is the final synchronous commit point. No promise/microtask boundary may be
    // inserted between the host-visible snapshot checks and setExtensionPrompt.
    const after = hostAdapter.snapshot();
    const afterUser = latestUser(after);
    const issue = selectedSourceIssue(selected.guards, source.chatId, after);
    const selectedSourcesCurrent = !issue
      && reboundFloorsCurrent(reboundGuards, source.chatId, after);
    const current = operation.token === epoch
      && !operation.controller.signal.aborted
      && currentHostChatId(after) === operation.hostChatId
      && currentChatId(after) === source.chatId
      && afterUser?.index === userIndex
      && afterUser.message === hostGuard.userMessage
      && afterUser.message === beforeUser.message
      && afterUser.message.mes === hostGuard.userText
      && (!operation.reselecting || regenerationCurrent(operation.regeneration, after))
      && liveRecallFrameKey(after, operation.sanitizerOptions) === operation.liveFrameKey
      && selectedSourcesCurrent
      && coveredBodyGuardsCurrent(coveredBodyGuards, after, bodyGuardSanitizer);
    if (!current) {
      if (operation.token !== epoch || operation.controller.signal.aborted) return { ok: false, reason: abortReason(operation) };
      if (currentChatId(after) !== source.chatId) return { ok: false, reason: 'chatChanged' };
      if (afterUser?.index !== userIndex || afterUser?.message !== hostGuard.userMessage || afterUser?.message?.mes !== hostGuard.userText) return { ok: false, reason: 'userChanged' };
      if (!selectedSourcesCurrent) { markVerificationFailure('finalSync', issue?.reason ?? 'selectedSourceChanged', issue?.reference); return { ok: false, reason: 'selectedRefsChanged' }; }
      markVerificationFailure('finalSync', 'narrativeChanged');
      return { ok: false, reason: 'narrativeChanged' };
    }
    if (liveTime?.currentBodyWitness) {
      const witness = liveTime.currentBodyWitness;
      const message = after.chat?.[witness.hostLocator.messageIndex];
      const selected = selectAssistantMessage(message);
      const clockChanged = witness.clockWitness && selected?.rawContent !== witness.rawContent
        && (JSON.stringify(clockContentWitness(selected?.rawContent, witness.referenceTags)) !== JSON.stringify(witness.clockWitness)
          || (currentBodyClock(selected?.rawContent, witness.canonicalContent, witness.referenceTags, witness.calendar)?.signature ?? null) !== witness.clockSignature);
      const userInputChanged = Object.hasOwn(witness, 'livePrecedingUserInput')
        && JSON.stringify(capturePrecedingUserInputFromSnapshot(after, { chatId: source.chatId, hostLocator: witness.hostLocator }, bodyGuardSanitizer))
          !== JSON.stringify(witness.livePrecedingUserInput);
      if (!message || message.is_system === true || message.is_hidden === true || message.hidden === true || isMemoryExcludedMessage(message)
        || clockChanged || userInputChanged || !coveredBodyGuardsCurrent([witness], after, bodyGuardSanitizer)) {
        finalReceipt = withoutStaleTime(finalReceipt, currentSource, null);
        if (!finalReceipt) { markVerificationFailure('timeBodyWitness', 'changed'); return { ok: false, reason: 'selectedRefsChanged' }; }
        injectionText = finalReceipt.injectionText;
      }
    }
    endHost?.();
    if (!timeCommitCurrent(operation, finalReceipt, 'inject')) {
      markVerificationFailure('timeDependencies', 'changed');
      return { ok: false, reason: 'selectedRefsChanged' };
    }
    const binding = { chatId: source.chatId, hostChatId: operation.hostChatId };
    if (injectionText) prompt(injectionText, operation.token, after.context, binding);
    if (operation.prequelSelection?.injectionText) {
      promptPrequel(operation.prequelSelection.injectionText, operation.token, after.context, binding);
      operation.prequelCommitted = true;
    }
    operation.reboundStates = rebound;
    return { ok: true, snapshot: after, user: afterUser, receipt: finalReceipt, deletedEvents: currentSource.qianshiDeletedEvents };
  }

  function runtimeDiagnostic(operation, timings, retainCompleted = false) {
    const attempts = operation.diagnostics ?? [];
    const latest = [...attempts].reverse();
    const chosen = retainCompleted ? latest.find(value => ['completed', 'receiptCandidate', 'reused'].includes(value.selectionStatus)) ?? latest.find(value => value.coverage) ?? attempts.at(-1) : attempts.at(-1);
    return { coverage: chosen?.coverage ?? null, stages: chosen?.stages ?? null, selectorDiagnostic: chosen?.selectorDiagnostic ?? null,
      selectionStatus: chosen?.selectionStatus ?? 'notStarted', diagnosticAttempt: chosen?.attempt ?? null, diagnosticPhase: chosen?.phase ?? operation.phase,
      pendingStep: diagnosticSteps.includes(operation.step) ? operation.step : null,
      lastCompletedStep: diagnosticSteps.includes(operation.lastCompletedStep) ? operation.lastCompletedStep : null,
      selectorProgress: operation.selectorProgress ? clone(operation.selectorProgress) : null,
      requestDiagnosticId: operation.requestDiagnosticId, roundStartedAt: new Date(operation.started).toISOString(),
      sourceVerification: operation.sourceVerification ? clone(operation.sourceVerification) : null,
      finalVerification: operation.finalVerification ? clone(operation.finalVerification) : null,
      hostStop: operation.hostStop ?? null, reboundStates: operation.reboundStates ?? 0,
      attemptDiagnostics: Object.freeze(attempts.map(value => Object.freeze({ attempt: value.attempt, phase: value.phase, selectionStatus: value.selectionStatus,
        pendingStep: diagnosticSteps.includes(value.pendingStep) ? value.pendingStep : null,
        lastCompletedStep: diagnosticSteps.includes(value.lastCompletedStep) ? value.lastCompletedStep : null,
        coverage: value.coverage, stages: value.stages, selectorDiagnostic: value.selectorDiagnostic, error: value.error ?? null,
        timings: clone(value.timings ?? timings) }))),
      timings: Object.freeze({ ...(chosen?.timings ?? timings), totalMs: Date.now() - operation.started }) };
  }

  async function verifyFrozenReceiptSources(candidate, before, operation, timings = null) {
    if (!candidate.selectedFloors.some(value => value.rawWitnesses?.length || value.summaryWitnesses?.length)) return true;
    // Frozen recall validates its sources without querying vectors or selecting new material.
    advanceOperation(operation, 'receiptSourceVerification');
    const sourceStarted = Date.now();
    const sanitizerSnapshot = operation.sanitizerOptions;
    const realtime = hasRealtimeOrigin();
    let fresh = null;
    if (typeof store.readRoot === 'function' && typeof prepareMemory === 'function') {
      try {
        const rootResult = await recallRoot(operation, 'receipt');
        if (rootResult?.status === 'ready') {
          const prepared = await prepareMemory({ rootResult, allowRefresh: false });
          const reachable = prepared?.status === 'ready' ? prepared.reachable : null;
          const root = reachable?.root;
          const rootMatches = Boolean(root && reachable.status === 'ready'
            && rootResult.data?.chatId === candidate.chatId
            && rootResult.revision === reachable.rootRevision
            && rootResult.data?.chatId === root.chatId
            && rootResult.data?.narrativeGeneration === root.narrativeGeneration
            && rootResult.data?.headCheckpointId === root.headCheckpointId
            && rootResult.data?.sourceSnapshotFingerprint === root.sourceSnapshotFingerprint);
          if (rootMatches) {
            const projected = await projectRecallSource(reachable, now,
              Object.freeze({ reachableReads: 0, exitPoint: 'validatedSnapshot' }), before, sanitizerSnapshot, realtime);
            if (projected?.status === 'ready'
              && projected.chatId === rootResult.data.chatId
              && projected.narrativeGeneration === rootResult.data.narrativeGeneration
              && projected.rootRevision === rootResult.revision
              && projected.headCheckpointId === rootResult.data.headCheckpointId) fresh = projected;
          }
        }
      } catch { /* A cache miss or failure still uses the established source reader. */ }
    }
    if (!fresh) fresh = await sourceReader({ store, now, hostSnapshot: before, sanitizerOptions: sanitizerSnapshot, realtimeOrigin: realtime,
      traceRoot: rootObserver(operation, 'receipt') });
    if (timings) {
      timings.sourceMs = Date.now() - sourceStarted;
      if (fresh?.sourceReadAttempts) timings.sourceReadAttempts = clone(fresh.sourceReadAttempts);
    }
    if (operation.checkingReply) operation.receiptSourcesReady=fresh?.status==='ready'
      && fresh.chatId===candidate.chatId && fresh.narrativeGeneration===candidate.narrativeGeneration;
    for (const value of candidate.selectedFloors) {
      for (const witness of value.rawWitnesses ?? []) if (!await rawWitnessValid(witness, fresh)) return false;
      for (const witness of value.summaryWitnesses ?? []) if (!await summaryWitnessValid(witness, fresh)) return false;
    }
    return fresh ?? true;
  }

  // TT 与 ST 都读取本次拦截器的 abort 标志，返回 stale 或抛错均不能代替它。
  function stopHostOnce(operation) {
    if (!operation || operation.hostStop || !SUPPORTED_TYPES.has(operation.type)) return;
    operation.hostStop = operation.hostAbort ? 'requested' : 'unavailable';
    try {
      const result = operation.hostAbort?.(true);
      if (result === false) operation.hostStop = 'failed';
      if (typeof result?.then === 'function') {
        operation.stopConfirmation = Promise.resolve(result);
        void operation.stopConfirmation.catch(() => { operation.hostStop = 'failed'; });
      }
    }
    catch { operation.hostStop = 'failed'; }
  }

  function warnStale(operation, reason) {
    if (!operation.hostStop) return;
    const cause = operation.timings?.timeOutcome?.blocked ? '未能确认本轮时间提醒或校正是否仍然有效'
      : operation.finalVerification?.failure?.reason === 'timeout' ? '时间核验超时且无法单独移除时间材料'
      : operation.finalVerification?.failure?.reference?.kind === 'state' ? '已选人物状态未通过复核'
      : ({ sourceUnavailable: '无法核实记忆版本', sourceStale: '读取的记忆已失效', narrativeChanged: '正文已变化',
        selectedRefsChanged: '已选材料发生变化', userChanged: '用户输入已变化', chatChanged: '聊天已切换' })[reason] ?? '召回条件已变化';
    const report = requested => {
      const action = requested ? '已请求停止本轮正文，请重试。' : '无法通知宿主停止，请手动停止正文后重试。';
      try { notifyUser?.({ kind: 'warning', text: `${cause}，本轮未注入记忆。${action}` }); } catch { /* 通知失败不能改变拦截结果。 */ }
    };
    if (operation.stopConfirmation) operation.stopConfirmation.then(value => report(value !== false), () => report(false));
    else report(operation.hostStop === 'requested');
  }

  // TT announces regeneration before it removes the reply. The interceptor
  // alone cannot distinguish an empty turn from a just-deleted answer.
  const answeredUsers = new WeakSet();
  function noBody(chat, index) {
    if (chat?.length === index + 1) return true;
    const tail = chat?.[index + 1];
    return chat?.length === index + 2 && tail?.is_user === false && !tail.is_system
      && typeof tail.mes === 'string' && !tail.mes.trim()
      && (tail.swipes == null || (Array.isArray(tail.swipes) && tail.swipes.every(text => typeof text === 'string' && !text.trim())));
  }
  function rememberReply(generation) {
    if (!generation || generation.token !== epoch || !ttDaily() || !lastRecallBinding
      || !['normal','regenerate'].includes(generation.type)) return;
    const { message, userMessageIndex } = lastRecallBinding;
    if (generation.hasText) { answeredUsers.add(message); return; }
    try {
      const { chat } = hostAdapter.snapshot();
      if (chat?.[userMessageIndex] === message && !noBody(chat, userMessageIndex)) answeredUsers.add(message);
    } catch { /* No new evidence. */ }
  }
  function replyAtEnd(chat, index, pendingSwipe = false) {
    // TT can remove the stopped reply or advance the page before it has
    // text. The signed user turn still owns the original selection.
    if (pendingSwipe && chat.length === index + 1) return true;
    const target = chat?.[index + 1];
    return chat?.length === index + 2 && target && !target.is_system && !target.is_hidden && !target.hidden
      && !isMemoryExcludedMessage(target) && (isAssistantMessage(target)
        || (pendingSwipe && target.is_user === false && !target.extra?.type
          && typeof target.mes === 'string' && !target.mes.trim() && Array.isArray(target.swipes)
          && ((target.swipe_id ?? 0) === target.swipes.length || target.swipes[target.swipe_id ?? 0] === null)));
  }
  // Reuse belongs to the signed user turn. Only permission to make a new
  // selection depends on whether the host already produced an answer.
  function sameTurnTarget(operation, snapshot, candidate, identity, manualSnapshot) {
    // External reminder-only providers have no local turn snapshot.
    if (operation.type === 'swipe') return replyAtEnd(snapshot.chat, operation.user.index, manualSnapshot && ttDaily());
    const turn = operation.regeneration;
    const deps = candidate.timeDependencies;
    // Older certificates only identify selected slots. Keep the full ranking
    // and correction checks when those slots alone cannot cover all inputs.
    return turn && turn.index === operation.user.index && regenerationCurrent(turn, snapshot)
      && ['normal','swipe','regenerate'].includes(candidate.generationType)
      && !deps.selectionCertificate.unselectedCount && !deps.corrections.length
      && sameTurnIdentities(deps.renderPlan, identity);
  }
  function captureRegeneration(snapshot) {
    // Capture the user before TT removes the reply. Validate the receipt in intercept.
    const chat = snapshot.chat;
    const index = chat.length - (isPlayableUser(chat.at(-1)) ? 1 : 2);
    const message = chat[index];
    if (!isPlayableUser(message) || isStudioFeedbackMessage(chat, index)) return null;
    if (!noBody(chat, index)) {
      answeredUsers.add(message);
      if (!replyAtEnd(chat, index)) return null;
    }
    const stored = message.extra?.[RECALL_RECEIPT_KEY];
    const owner = sessionReceipt?.userMessage === message ? sessionReceipt.owner : null;
    if (!owner && !stored) return null;
    return { chatId:currentChatId(snapshot), hostChatId:currentHostChatId(snapshot),
      index, message, text:message.mes, unanswered:!answeredUsers.has(message), owner, stored, fingerprint:stored?.receiptFingerprint };
  }
  function regenerationCurrent(turn, snapshot) {
    if (!turn || currentChatId(snapshot) !== turn.chatId
      || currentHostChatId(snapshot) !== turn.hostChatId || snapshot.chat?.[turn.index] !== turn.message
      || turn.message.mes !== turn.text) return false;
    if (turn.unanswered && answeredUsers.has(turn.message)) return false;
    if (!noBody(snapshot.chat, turn.index) && (turn.unanswered || !replyAtEnd(snapshot.chat, turn.index))) return false;
    if (turn.owner) return sessionReceipt?.owner === turn.owner && turn.owner.chatId === turn.chatId
      && turn.owner.hostChatId === turn.hostChatId && turn.owner.userText === turn.text;
    return turn.message.extra?.[RECALL_RECEIPT_KEY] === turn.stored && turn.stored.receiptFingerprint === turn.fingerprint;
  }
  function canReselect(operation, owner, candidate, reason) {
    const turn = operation.regeneration;
    if (!turn?.unanswered || turn.owner !== owner || candidate.userMessageIndex !== turn.index || candidate.chatId !== turn.chatId
      || (!owner && candidate.receiptFingerprint !== turn.fingerprint) || !operation.checkingReply
      || !['normal','regenerate'].includes(candidate.generationType)
      || !operation.queryContext.latestUserText || !enabled() || active !== operation || operation.token !== epoch
      || operation.controller.signal.aborted || operation.hostStop) return false;
    const timeChanged = ['batchInputsChanged','selectionInputChanged','budgetExceeded','selectionContextChanged'].includes(reason)
      || (reason === 'dependencyUnknown' && operation.timePresence && [...operation.timePresence.values()].includes(false));
    if (!(timeChanged || (reason === 'sourceChanged' && operation.receiptSourcesReady))) return false;
    if ((timeChanged || operation.timeProof) && !operation.timeProof?.(operation.projectionStart)?.matched) return false;
    const now = hostAdapter.snapshot();
    return regenerationCurrent(turn, now)
      && liveRecallFrameKey(now, operation.sanitizerOptions) === operation.liveFrameKey;
  }

  async function intercept(coreChat, contextSize, abort, rawType) {
    const type = SUPPORTED_TYPES.has(rawType) ? rawType : rawType === undefined ? 'normal' : String(rawType ?? 'normal');
    const lifecycle = generationQueue.find(value => value.token === null && value.type === type);
    let firstSnapshot, firstSnapshotError;
    if (enabled() && SUPPORTED_TYPES.has(type)) {
      try { firstSnapshot = hostAdapter.snapshot(); } catch (error) { firstSnapshotError = error; }
      if (studioRecallBypassed(firstSnapshot?.chat, type)) return getState();
    }
    const sendTiming = ttTiming?.intercept?.(type, lifecycle?.startTiming);
    const beginAttempt = enabled() && SUPPORTED_TYPES.has(type) ? timeline.intercept(lifecycle?.trace, type) : null;
    const token = ++epoch;
    if (active) {
      const previous = active;
      active = null;
      if ((ttDaily() || previous.phase === 'selecting') && SUPPORTED_TYPES.has(previous.type)
        && !previous.controller.signal.aborted && !previous.hostStop) {
        const previousLifecycle = generationQueue.find(value => value.token === previous.token);
        // 旧正文退出会发 ENDED；接管选材的 continue 必须保留自己的结束归属。
        if (lifecycle && previousLifecycle?.chainId === lifecycle.chainId) lifecycle.chainId = ++generationSerial;
        stopHostOnce(previous);
        try { notifyUser?.({ kind: 'warning', text: '本轮召回被另一笔生成打断，请重试' }); } catch { /* notification must not affect recall */ }
      }
      retainTerminated(previous, 'superseded', 'interceptorSuperseded');
      previous.controller.abort('superseded');
    }
    clearSlot();
    if (lifecycle) lifecycle.token = token;
    const operation = { token, type, hostAbort: typeof abort === 'function' ? abort : null, phase: 'input', step: 'input', lastCompletedStep: null, stepStarted: Date.now(), controller: new AbortController(), started: Date.now(), diagnostics: [],
      requestDiagnosticId: enabled() && SUPPORTED_TYPES.has(type) ? lifecycle?.requestDiagnosticId ?? requestDiagnostic.start() : null,
      transportBudget: { remaining: 3, used: 0 },
      recallTokenLimit: normalizeRecallTokenLimit(typeof recallTokenLimit === 'function' ? recallTokenLimit() : recallTokenLimit) };
    lastRecall = null; lastPrequel = null; lastRecallBinding = null; lastRecallReceiptOwner = null;
    if (lifecycle?.regeneration && !lifecycle.stopped && !lifecycle.hasText && firstSnapshot
      && regenerationCurrent(lifecycle.regeneration, firstSnapshot)) operation.regeneration = lifecycle.regeneration;
    if (lifecycle) lifecycle.regeneration = null;
    if (recallHistory && firstSnapshot) {
      try { operation.finishHistory = recallHistory.start(currentChatId(firstSnapshot)); } catch { /* optional session diagnostics */ }
    }
    active = operation; lastError = null; notify();
    const timings = {};
    operation.timings = timings;
    operation.sendTiming = sendTiming;
    const missingQueryError = () => Object.assign(new Error('本轮未收到可用于召回的用户输入，且没有可复用的有效回执。请发送新的用户消息，或检查预设的用户输入正则。'), { code: 'V3_RECALL_QUERY_EMPTY' });
    const stopForFinalSafety = (reason, receipt) => {
      if (!['chatChanged', 'userChanged', 'stopped', 'superseded', 'disabled'].includes(reason)) {
        if (operation.queryContext && !operation.queryContext.latestUserText) throw missingQueryError();
        const reasonCopy = ({ sourceUnavailable: '生成前未能核实当前记忆版本', sourceStale: '本次读取的记忆来源已失效', narrativeChanged: '生成前正文已变化', selectedRefsChanged: '生成前已选材料已变化' })[reason] ?? '生成前召回条件已变化';
        if (receipt?.injectionText?.trim() && active === operation && operation.token === epoch
          && enabled() && !operation.controller.signal.aborted && !lifecycle?.stopped) {
          const current = hostAdapter.snapshot(), user = latestUser(current);
          if (currentHostChatId(current) !== operation.hostChatId || currentChatId(current) !== operation.chatId) return finishStale(operation, timings, 'chatChanged');
          if (user?.message !== operation.user.message || user.index !== operation.user.index || user.message.mes !== operation.userText) return finishStale(operation, timings, 'userChanged');
          stopHostOnce(operation);
          return finishStale(operation, timings, reason);
        }
        try { notifyUser?.({ kind: 'warning', text: `${reasonCopy}，本轮已放弃普通记忆注入，正文继续生成。` }); } catch { /* notification must not affect recall */ }
      }
      return finishStale(operation, timings, reason);
    };
    const rawCoreInput = Array.isArray(coreChat) ? coreChat : [];
    coreChat = null;
    for (let attempt = 0; attempt < (operation.transportBudget.totalAttempts ?? 2); attempt += 1) {
      for (const key of Object.keys(timings)) delete timings[key];
      const diagnostic = { attempt: attempt + 1, phase: 'input', pendingStep: 'input', lastCompletedStep: operation.lastCompletedStep, selectionStatus: 'notStarted', coverage: null, stages: null, selectorDiagnostic: null, started: Date.now() };
      operation.phase = 'input';
      operation.vectorResult = null;
      operation.modelAudit = null;
      operation.timeChoice = operation.timeProof = null;
      operation.contextSize = contextSize;
      operation.frozenCheck = operation.liveReceipt = operation.verifyExcluded = false;
      operation.batchSelection = null;
      operation.batchBudgetChanged = false;
      operation.pairSeed = operation.pairBody = operation.selectionGate = null;
      operation.pairVerified = operation.pairAttempted = false;
      operation.pairRuns = operation.pairMs = 0;
      operation.confirmedTimeRemoval = null;
      operation.diagnostics.push(diagnostic);
      let retrying = false;
      const monitor = operation.monitor = ttDaily() ? observeRecallWork(timings, operation.controller.signal) : null;
      const trace = operation.trace = beginAttempt?.(attempt + 1, operation.transportBudget, operation.controller.signal);
      try {
      if (lifecycle?.stopped) return finishStale(operation, timings, 'stopped');
      if (!enabled()) return finishSkipped(operation, 'disabled', timings);
      if (!SUPPORTED_TYPES.has(type)) return finishSkipped(operation, ['quiet', 'impersonate'].includes(type) ? type : 'unsupportedGenerationType', timings);
      if (attempt === 0 && firstSnapshotError) throw firstSnapshotError;
      const before = attempt === 0 && firstSnapshot ? firstSnapshot : hostAdapter.snapshot();
      firstSnapshot = null;
      const coreInput = withoutStudioTemporaryMessages(rawCoreInput, before.chat);
      const user = latestUser(before);
      if (!user) return finishSkipped(operation, 'emptyUserInput', timings);
      operation.user = user;
      operation.chatId = currentChatId(before);
      monitor?.observeTasks(ttTiming?.indexTimeline?.(operation.chatId));
      operation.hostChatId = currentHostChatId(before);
      operation.userText = user.message.mes;
      operation.sanitizerOptions = currentSanitizerOptions();
      operation.liveFrameKey = liveRecallFrameKey(before, operation.sanitizerOptions);
      operation.locationReferenceSnapshot = captureLatestLocationReference(before, operation.sanitizerOptions, recentBodyFloorLimit(),
        ['swipe', 'regenerate'].includes(type) ? user.index : undefined);
      notify();
      advanceOperation(operation, 'queryContext');
      const canonicalByRaw = new Map();
      const canonicalAssistantByCoreIndex = recallFrameAssistantContents(coreInput, operation.sanitizerOptions, canonicalByRaw);
      const queryContext = queryBuilder({ coreChat: coreInput, assistantTurns: 1, canonicalAssistantByCoreIndex,
        currentUserInput: operation.userText,
        previousUserText: previousVisibleUserText(before, user.index, operation.sanitizerOptions) });
      operation.queryContext = queryContext;
      operation.prequelSourceText = currentPrequelText(before);
      advanceOperation(operation, 'prequelSelection');
      operation.prequelSelection = selectPrequel({ text: operation.prequelSourceText, queryContext, contextSize, recallTokenLimit: operation.recallTokenLimit });
      const hostGuard = { userMessage: user.message, userText: user.message.mes };
      const inputStarted = Date.now();
      const userFingerprint = await fingerprint(user.message.mes);
      timings.inputMs = Date.now() - inputStarted;
      let candidate = null, candidateOwner = null;
      advanceOperation(operation, 'receiptValidation');
      // A saved receipt can outlive the edit event, the chat view and even
      // the plugin version that selected it. Decide from live evidence.
      operation.checkingReply = type === 'swipe' || (ttDaily() && type === 'regenerate');
      operation.receiptSourcesReady=false;
      for (const value of receiptCandidates(user)) {
        const owner = value === sessionReceipt?.receipt ? sessionReceipt.owner : null;
        monitor?.mark('receiptCheck');
        const snapshot = await persistedReceiptValid(value, { chatId: operation.chatId, userIndex: user.index, userFingerprint }, fingerprint);
        if (snapshot && receiptLocationMatches(snapshot, operation.locationReferenceSnapshot)) {
          candidate = snapshot; candidateOwner = owner; break;
        }
      }
      if (!queryContext.latestUserText && !candidate) throw missingQueryError();
      // 无有效新查询时仅核验冻结票，不走近期正文跳过或重新选材。
      // Apply the no-old-history rule before a saved early receipt can restore its CSE block.
      const earlyScope = !queryContext.latestUserText || operation.prequelSourceText.trim() ? null
        : earlyBodyScope(before, coreInput, type, user.index, recentBodyFloorLimit(), operation.sanitizerOptions);
      let earlyPreparedSource = null, earlyBodyWitness = null, earlySourceMs = 0;
      if (earlyScope && (!candidate || candidate.coverage.stableThroughAssistantSeq <= earlyScope.maximumSourceSeq)) {
        operation.phase = diagnostic.phase = 'source';
        monitor?.mark('source');
        advanceOperation(operation, 'source');
        const earlySourceStarted = Date.now();
        earlyPreparedSource = await basePreparedSource(before, operation.sanitizerOptions, { fresh: attempt > 0, operation });
        earlySourceMs = Date.now() - earlySourceStarted; timings.sourceMs = earlySourceMs;
        if (earlyPreparedSource?.sourceReadAttempts) timings.sourceReadAttempts = clone(earlyPreparedSource.sourceReadAttempts);
        const earlyError = technicalSourceError(earlyPreparedSource);
        if (earlyError) throw earlyError;
        if (earlyPreparedSource?.status === 'ready' && !earlyPreparedSource.migrationDescriptor
          && earlyPreparedSource.coverage.stableThroughAssistantSeq <= earlyScope.maximumSourceSeq) {
          advanceOperation(operation, 'bodyWitness');
          earlyBodyWitness = await captureCoreBodyWitness(earlyScope.core, operation.sanitizerOptions, fingerprint, earlyScope.limit, canonicalByRaw);
          // The replaced reply is neither prior history nor one of its N visible body slots.
          const earlySnapshot = earlyScope.targetIndexes.size ? { ...before, chat: before.chat.map((message, index) => earlyScope.targetIndexes.has(index) ? null : message) } : before;
          const matchedSource = { ...earlyPreparedSource, bodyMatch: await attachCoreBodyMatch(earlyPreparedSource, earlyBodyWitness, earlySnapshot,
            operation.sanitizerOptions, fingerprint, earlyScope.limit, operation.locationReferenceSnapshot) };
          if (sourceFitsEarlyBody(earlyPreparedSource, matchedSource, earlyScope, earlyBodyWitness)) {
            const current = hostAdapter.snapshot(), currentUser = latestUser(current);
            if (currentChatId(current) !== operation.chatId || currentHostChatId(current) !== operation.hostChatId) return finishStale(operation, timings, 'chatChanged');
            if (currentUser?.message !== user.message || currentUser?.message?.mes !== operation.userText) return finishStale(operation, timings, 'userChanged');
            if (liveRecallFrameKey(current, operation.sanitizerOptions) !== operation.liveFrameKey) return finishStale(operation, timings, 'narrativeChanged');
            return finishSkipped(operation, 'recentBodyOnly', timings);
          }
        }
      }
      let projected=null;
      if (candidate) {
        operation.liveReceipt = Boolean(candidateOwner);
        operation.originalProjection = candidateOwner && sessionReceipt?.owner === candidateOwner
          ? sessionReceipt.projectionToken : null;
        operation.batchSelection = operation.originalProjection ? sessionReceipt.batchSelection : null;
        operation.pairSeed = operation.originalProjection ? sessionReceipt.pairSeed : null;
        if (operation.pairSeed && coreInput.length <= 64 && before.chat?.length <= 64) {
          operation.pairBody=async source=>{
            const limit=recentBodyFloorLimit();
            const witness=await captureCoreBodyWitness(coreInput,operation.sanitizerOptions,fingerprint,limit,canonicalByRaw);
            const bodyMatch=await attachCoreBodyMatch(source,witness,before,operation.sanitizerOptions,
              fingerprint,limit,operation.locationReferenceSnapshot);
            return {...source,bodyMatch};
          };
        }
        operation.batchBudgetChanged = !!operation.batchSelection && (operation.contextSize !== operation.batchSelection.contextSize
          || operation.recallTokenLimit !== operation.batchSelection.tokenLimit);
        projected = await projectFrozenReceipt(candidate, before, operation, queryContext, timings);
        if (!projected) {
          const reason = timings.timeOutcome?.reason;
          if (attempt || !canReselect(operation, candidateOwner, candidate, reason))
            return stopForFinalSafety('selectedRefsChanged', candidate);
          // Re-enter the ordinary selector once, with fresh sources and the same host guard.
          operation.reselecting = true;
          timings.reselectionReason = reason;
          // Only fresh preparation and commit belong to the new signed receipt (max two).
          delete timings.preparationAttempts;
          delete timings.sourceReadAttempts;
          delete timings.timeOutcome;
          Object.assign(operation.transportBudget, { singleSelection: true, remaining: 1, totalAttempts: 1 });
          Object.assign(operation, { frozenCheck:false, liveReceipt:false, verifyExcluded:false, sourcesOnly:false,
            originalProjection:null, projectionExit:null, timePresence:null, confirmedTimeRemoval:null,
            batchSelection:null, batchBudgetChanged:false, pairSeed:null, pairBody:null, pairVerified:false,
            pairAttempted:false, pairRuns:0, pairMs:0, selectionGate:null, receiptSourcesReady:false });
          beginTimeCommit(operation, null, null);
          earlyPreparedSource = null;
        }
      }
      if (projected) {
        const { manualReceipt, commitStarted } = projected;
        candidate = projected.receipt;
        if (projected.unavailable) {
          // This injection is temporary; retain the original signed selection for the next normal entry.
          candidate = { ...candidate, receiptPersistence: 'sessionOnly' }; candidateOwner = null;
        }
        fitReusedPrequel(operation, candidate, contextSize);
        diagnostic.selectionStatus = 'receiptCandidate'; diagnostic.coverage = clone(candidate.coverage); diagnostic.stages = clone(candidate.stages); diagnostic.selectorDiagnostic = clone(candidate.selectorDiagnostic);
        monitor?.mark('verify');
        trace?.stamp('commitMs');
        operation.phase = diagnostic.phase = 'commit'; advanceOperation(operation, 'commitVerification');
        const endHost = monitor?.section('hostCheck');
        const committed = commitFrozenReceiptIfCurrent({ operation, receipt: candidate, userIndex: user.index, hostGuard });
        endHost?.();
        if (!committed.ok) return stopForFinalSafety(committed.reason, candidate);
        // A host setter can synchronously start another write. Frozen receipts
        // have no subsequent async signing step, so check before saving here.
        if (!timeCommitCurrent(operation, candidate, 'sealed')) return stopForFinalSafety('selectedRefsChanged', candidate);
        trace?.stamp('commitPassMs');
        if (manualReceipt && !projected.unavailable) {
          const owner = Object.freeze({ chatId: operation.chatId, hostChatId: operation.hostChatId, userMessage: committed.user.message, userText: operation.userText });
          const receiptPersistence = typeof committed.snapshot.context?.saveChat === 'function' ? 'saving' : 'sessionOnly';
          candidate = Object.freeze({ ...candidate, receiptPersistence });
          // 保留人工摘要和刻度的原有修订，当前千事抑制只用于本次注入。
          const saved = Object.freeze({ ...manualReceipt, receiptPersistence });
          sessionReceipt = Object.freeze({ userMessage: committed.user.message, owner, receipt: saved,
            projectionToken:operation.projectionToken });
          candidateOwner = owner;
          if (receiptPersistence === 'saving') {
            const receiptStarted = Date.now();
            void persistReceipt(committed.snapshot, committed.user, saved, (step, errorCode) => updateReceiptSave(owner, receiptStarted, step, errorCode))
              .then(persistence => finishReceiptPersistence(owner, persistence, Date.now() - receiptStarted, sessionReceipt?.owner === owner ? sessionReceipt.receiptSaveDiagnostic : null))
              .catch(error => logger?.warn?.('[qianqianjie] manual recall receipt save failed', { code: error?.code ?? error?.name }));
          }
        }
        timings.commitMs = Date.now() - commitStarted;
        monitor?.end();
        timings.totalMs = Date.now() - operation.started;
        // 保存可能在复用核验的 await 中完成；读取同一 owner 的最新保存状态，避免重新显示 saving。
        if (candidateOwner && sessionReceipt?.owner === candidateOwner) {
          candidate = { ...candidate, receiptPersistence: sessionReceipt.receipt.receiptPersistence };
          if (sessionReceipt.receiptMs !== undefined) timings.receiptMs = sessionReceipt.receiptMs;
        }
        diagnostic.selectionStatus = 'reused'; diagnostic.timings = clone(timings);
        advanceOperation(operation, 'complete'); operation.lastCompletedStep = 'complete'; operation.step = null; operation.stepStarted = null;
        lastRecall = Object.freeze({ ...stateFromReceipt(candidate, { generationType: type, timings }), ...runtimeDiagnostic(operation, timings) });
        lastRecallReceiptOwner = candidateOwner;
        if (operation.prequelCommitted) lastPrequel = prequelState(operation);
        bindLastRecall(committed.snapshot, committed.user); lastError = null; active = null; notify(); return getState();
      }
      const sanitizerSnapshot = operation.sanitizerOptions;
      advanceOperation(operation, 'bodyWitness');
      const [coreBodyWitness, baseQueryFingerprint] = await Promise.all([
        earlyBodyWitness && earlyScope.core === coreInput ? earlyBodyWitness : captureCoreBodyWitness(coreInput, sanitizerSnapshot, fingerprint, recentBodyFloorLimit(), canonicalByRaw),
        fingerprint(queryContext.text),
      ]);
      operation.coreBodyWitness = coreBodyWitness;
      operation.sanitizerOptions = sanitizerSnapshot;
      monitor?.mark('source');
      operation.phase = diagnostic.phase = 'source'; notify();
      advanceOperation(operation, 'source');
      const sourceStarted = Date.now();
      const readSource = await preparedSource(before, sanitizerSnapshot, { fresh: attempt > 0 || !!timings.reselectionReason, operation, preparedSource: earlyPreparedSource });
      if (timings.reselectionReason && (readSource?.status !== 'ready'
        || readSource.chatId !== candidate.chatId || readSource.narrativeGeneration !== candidate.narrativeGeneration
        || readSource.rootRevision < candidate.rootRevision || readSource.readiness?.status === 'unknown'
        || !projectionWitness(readSource.timeProjection)?.inspect?.(operation.projectionStart)?.matched))
        return stopForFinalSafety('selectedRefsChanged', candidate);
      let source = readSource;
      if (readSource?.status === 'ready') {
        advanceOperation(operation, 'bodyWitness');
        source = Object.freeze({ ...readSource, bodyMatch: await attachCoreBodyMatch(readSource, coreBodyWitness, before, sanitizerSnapshot, fingerprint, recentBodyFloorLimit(), operation.locationReferenceSnapshot) });
      }
      if (source?.status === 'ready') { advanceOperation(operation, 'qianshiProgress'); source = await attachQianshiProgress(source, queryContext, before); }
      timings.sourceMs = earlySourceMs + Date.now() - sourceStarted;
      if (source?.sourceReadAttempts) timings.sourceReadAttempts = clone(source.sourceReadAttempts);
      if (source?.status === 'ready') diagnostic.coverage = clone(source.coverage);
      if (source.status !== 'ready') {
        // Technical source failures take the bounded retry path; a valid but uninitialized source can be skipped normally.
        const reason = source.status === 'uninitialized' ? 'uninitialized'
          : source.status === 'timeout' ? 'memoryPreparationTimeout'
          : source.sourceReadAttempts?.exitPoint === 'memoryPreparationFailed' ? 'memoryPreparationFailed'
            : source.status === 'stale' ? 'sourceStale' : 'sourceUnavailable';
        const sourceError = technicalSourceError(source);
        if (sourceError) throw sourceError;
        if (reason === 'sourceStale') return finishStale(operation, timings, reason);
        const prequelCommit = commitPrequelIfCurrent(operation);
        if (!prequelCommit.ok) return finishStale(operation, timings, prequelCommit.reason);
        operation.prequelCommitted = prequelCommit.committed;
        if (source.status !== 'uninitialized') {
          const detail = publicErrorMessage(source.error, { fallback: source.error ? '记忆来源读取失败。' : '' });
          try { notifyUser?.({ kind: 'warning', text: `${source.status === 'timeout' ? '当前聊天记忆在准备期限内未准备完成' : '当前聊天记忆暂时无法读取'}，本轮不注入普通记忆，正文继续生成。${detail ? ` ${detail}` : ''}` }); } catch { /* notification must not affect recall */ }
        }
        return finishSkipped(operation, reason, timings);
      }
      const partialReasons = readinessReasons(source);
      if (source.readiness?.status === 'unknown' && source.readiness.hostConfirmed !== true) {
        try { notifyUser?.({ kind: 'warning', text: '当前聊天记忆与正文的对应关系尚未确认，本轮不注入无法核实归属的记忆，正文继续生成。' }); } catch { /* notification must not affect recall */ }
        const prequelCommit = commitPrequelIfCurrent(operation);
        if (!prequelCommit.ok) return finishStale(operation, timings, prequelCommit.reason);
        operation.prequelCommitted = prequelCommit.committed;
        return finishSkipped(operation, partialReasons.length ? partialReasons : ['memoryNotReady', 'coverageUnconfirmed'], timings);
      }
      if (partialReasons.length) {
        source = Object.freeze({ ...source, degradedReasons: Object.freeze([...new Set([...(source.degradedReasons ?? []), ...partialReasons])]) });
      }
      const projection = source.identityProjection ?? {};
      const hasIdentityProjection = Object.keys(projection.identityRedirectsByEntityId ?? {}).length > 0
        || (projection.deletedEntityIds ?? []).length > 0;
      const prequelQueryFingerprint = operation.prequelSelection.injectionText
        ? await fingerprint(JSON.stringify([baseQueryFingerprint, operation.prequelSelection.injectionText, operation.prequelSelection.estimatedTokens, operation.prequelSelection.estimatedCharacters]))
        : baseQueryFingerprint;
      const identityQueryFingerprint = hasIdentityProjection
        ? await fingerprint(JSON.stringify([prequelQueryFingerprint, projection]))
        : prequelQueryFingerprint;
      const locationQueryFingerprint = await fingerprint(JSON.stringify([identityQueryFingerprint, operation.locationReferenceSnapshot]));
      const queryFingerprint = source.timeProjection?.fingerprint
        ? await fingerprint(JSON.stringify([locationQueryFingerprint, source.timeProjection.fingerprint])) : locationQueryFingerprint;
      const afterSource = hostAdapter.snapshot();
      const afterUser = latestUser(afterSource);
      if (token !== epoch || operation.controller.signal.aborted) return finishStale(operation, timings);
      if (currentChatId(afterSource) !== source.chatId) return finishStale(operation, timings, 'chatChanged');
      if (afterUser?.index !== user.index || afterUser?.message !== hostGuard.userMessage || await fingerprint(afterUser?.message?.mes) !== userFingerprint) return finishStale(operation, timings, 'userChanged');
      if (operation.reselecting && !regenerationCurrent(operation.regeneration, hostAdapter.snapshot()))
        return stopForFinalSafety('narrativeChanged', candidate);
      operation.phase = diagnostic.phase = 'selecting'; diagnostic.selectionStatus = 'incomplete'; advanceOperation(operation, 'semanticQuery'); notify();
      const selectorStarted = Date.now();
      let selection;
      const initialQianshiCharacters = source.qianshiProgress?.text ? `\n\n${qianshiBlock(source.qianshiProgress)}`.length : 0;
      const initialQianshiTokens = reservedQianshiTokenBudget(source.qianshiProgress);
      monitor?.mark('history');
      const selectionEvidence = createSelectionEvidence(source, operation.prequelSourceText, operation);
      const audit = selectionEvidence && operation.modelAudit;
      try { selection = await selectionRunner({ source, queryContext, selectionEvidence, contextSize, recallTokenLimit: operation.recallTokenLimit, signal: operation.controller.signal, transportBudget: operation.transportBudget,
        onWorkPhase: name => { monitor?.mark(name); audit?.phase(name); trace?.mark(name); }, onWorkYield: monitor?.yielded,
        onParsed: () => trace?.stamp('parsedMs'),
        onVectorResult: operation.finishHistory || audit ? value => {
          if (operation.finishHistory) operation.vectorResult = value;
          audit?.vector(value);
        } : null,
        recentBodyFloorCount: normalizeAutoHideKeepAiCount(recentBodyFloorLimit()),
        reservedTokens: operation.prequelSelection.estimatedTokens + initialQianshiTokens,
        reservedCharacters: operation.prequelSelection.estimatedCharacters + initialQianshiCharacters,
        onProgress: value => {
          if (active !== operation || token !== epoch) return;
          operation.selectorProgress = value;
          if (value.pendingStep) advanceOperation(operation, value.pendingStep);
          else { operation.lastCompletedStep = value.lastCompletedStep; operation.step = null; operation.stepStarted = null; notify(); }
        } }); }
      finally { timings.selectorMs = Date.now() - selectorStarted; }
      monitor?.mark('verify');
      if (token !== epoch || operation.controller.signal.aborted) return finishStale(operation, timings);
      if (Object.hasOwn(selection, 'qianshiProgress')) {
        advanceOperation(operation, 'qianshiSeal');
        source = Object.freeze({ ...source, qianshiProgress: await sealQianshiProgress(selection.qianshiProgress) });
      }
      const qianshiTokens = reservedQianshiTokenBudget(source.qianshiProgress);
      let receiptBase = {
        schemaVersion: RECALL_RECEIPT_SCHEMA_VERSION,
        pluginVersion,
        chatId: source.chatId,
        narrativeGeneration: source.narrativeGeneration,
        headCheckpointId: source.headCheckpointId,
        rootRevision: source.rootRevision,
        userMessageIndex: user.index,
        userContentFingerprint: userFingerprint,
        queryFingerprint,
        ...(source.identityProjection?.placeWorkspaceRevision || selection.manualPlaces?.length ? { placeWorkspaceDependency: source.placeWorkspaceDependency ?? `${source.chatId}:0`, selectedPlaces: clone(selection.manualPlaces ?? []) } : {}),
        locationReferenceDependency: JSON.stringify(operation.locationReferenceSnapshot),
        bodyMatchFingerprint: source.bodyMatch.fingerprint,
        strategyVersion: RECALL_STRATEGY_VERSION,
        generationType: type,
        qianshiProgress: source.qianshiProgress ? clone(source.qianshiProgress) : null,
        timeDependencies: clone(selection.timeDependencies ?? { mode: 'projection', fingerprint: source.timeProjection?.fingerprint ?? null }),
        selectedFloors: selection.floors.map(receiptFloorRef),
        selectedStates: selection.states.map(value => ({
          stateId: value.stateId, sourceFloorId: value.sourceFloorId, sourceDeltaId: value.sourceDeltaId,
          subjectEntityId: value.subjectEntityId, subject: value.subject, layer: value.layer,
          towardEntityId: value.towardEntityId, toward: value.toward, text: value.text, reason: value.reason,
          ...cseQuantificationFields(value, value.layer),
          visibility: value.visibility, ...(value.origin !== undefined ? { origin: value.origin } : {}),
          sourceAssistantSeq: value.sourceAssistantSeq, storylineId: value.storylineId,
        })),
        selectedLocationReferences: (selection.locationReferences ?? []).map(value => ({
          text: value.text, sourceFloorId: value.sourceFloorId ?? null, assistantSeq: value.assistantSeq ?? null,
          hostLocator: value.hostLocator ? { messageIndex: value.hostLocator.messageIndex, swipeId: value.hostLocator.swipeId ?? null, selectedSwipeIndex: value.hostLocator.selectedSwipeIndex ?? null } : null,
        })),
        selectedCseChanges: (selection.cseChanges ?? []).map(value => ({
          deltaId: value.deltaId, floorId: value.floorId, assistantSeq: value.assistantSeq,
          subjectEntityId: value.subjectEntityId, subject: value.subject, layer: value.layer, action: value.action,
          storylineId: value.storylineId,
          ...(value.origin === 'manual' ? { origin: 'manual' } : {}),
          relationEvidence: value.relationEvidence,
          before: value.before ? { ...cseQuantificationFields(value.before, value.layer), stateId: value.before.stateId, sourceFloorId: value.before.sourceFloorId, sourceDeltaId: value.before.sourceDeltaId, text: value.before.text, visibility: value.before.visibility, reason: value.before.reason, origin: value.before.origin, towardEntityId: value.before.towardEntityId, toward: value.before.toward, sourceAssistantSeq: value.before.sourceAssistantSeq } : null,
          after: value.after ? { ...cseQuantificationFields(value.after, value.layer), stateId: value.after.stateId, sourceFloorId: value.after.sourceFloorId, sourceDeltaId: value.after.sourceDeltaId, text: value.after.text, visibility: value.after.visibility, reason: value.after.reason, origin: value.after.origin, towardEntityId: value.after.towardEntityId, toward: value.after.toward, sourceAssistantSeq: value.after.sourceAssistantSeq } : null,
        })),
        storylines: (selection.storylines ?? []).map(value => ({ storylineId: value.storylineId, title: value.title, basis: value.basis })),
        selectorDiagnostic: selectorDiagnosticSnapshot(selection.selectorDiagnostic),
        coverage: clone(selection.coverage ?? source.coverage),
        injectionText: appendQianshiProgress(selection.injectionText, source.qianshiProgress, selection.timeDependencies),
        stages: selection.stages ? {
          ...clone(selection.stages),
          stateCount: Number.isSafeInteger(selection.stages.stateCount) ? selection.stages.stateCount : selection.states.length,
          timeReminderCount: selection.stages.timeReminderCount ?? 0,
          timeCorrectionCount: selection.stages.timeCorrectionCount ?? 0,
          timeBudgetDropped: selection.stages.timeBudgetDropped ?? 0,
          currentStateCount: Number.isSafeInteger(selection.stages.currentStateCount) ? selection.stages.currentStateCount : selection.states.length,
          cseChangeCount: Number.isSafeInteger(selection.stages.cseChangeCount) ? selection.stages.cseChangeCount : (selection.cseChanges ?? []).length,
          linkedHistoryItemCount: Number.isSafeInteger(selection.stages.linkedHistoryItemCount) ? selection.stages.linkedHistoryItemCount : 0,
          linkedCseChangeCount: Number.isSafeInteger(selection.stages.linkedCseChangeCount) ? selection.stages.linkedCseChangeCount : 0,
          budgetDroppedCount: Number.isSafeInteger(selection.stages.budgetDroppedCount) ? selection.stages.budgetDroppedCount : 0,
          finalInjectionItemCount: Number.isSafeInteger(selection.stages.finalInjectionItemCount)
            ? selection.stages.finalInjectionItemCount
            : selection.floors.reduce((sum, floor) => sum + (floor.items?.length ?? 1), 0) + selection.states.length + (selection.cseChanges ?? []).length,
          storylineCount: Number.isSafeInteger(selection.stages.storylineCount) ? selection.stages.storylineCount : (selection.storylines ?? []).length,
          estimatedTokenCount: estimateRecallTokens(appendQianshiProgress(selection.injectionText, source.qianshiProgress, selection.timeDependencies)),
          estimatedTokenBudget: (Number.isSafeInteger(selection.stages.estimatedTokenBudget) ? selection.stages.estimatedTokenBudget : 0) + qianshiTokens,
          ...(source.qianshiProgress ? { qianshiTokenBudget: qianshiTokens } : {}),
        } : null,
        timings: receiptTimingSnapshot(timings),
        skipReasons: [...new Set([...(selection.skipReasons ?? []), ...partialReasons])],
        createdAt: nowIso(now),
      };
      if (receiptBase.timeDependencies.mode === 'selected' && selection.limits && (typeof manualMemorySnapshot === 'function'
        || selection.knowledgeLimits || selection.manualPlaces?.length || selection.floors.some(floor => floor.items.some(item => item.requestedFloorLabel || item.placeEntityId || item.kind === 'manualArtifact' || item.backgroundLineId))
        || receiptBase.timeDependencies.corrections.length || receiptBase.timeDependencies.reminders.length)) {
        receiptBase.timeDependencies.renderPlan = { entityNames: source.entities.map(entity => [entity.entityId, entity.displayName]), floors: selection.floors.map(({ floorId, floorMemoryId, assistantSeq, reasons, chronology, items }) => ({ floorId, floorMemoryId, assistantSeq, reasons: [...reasons], chronology: clone(chronology),
          items: items.map(({ rankScore, rankBranches, rankEntityBranches, ...item }) => clone(item)) })), limits: { maxCharacters: selection.limits.maxCharacters, estimatedTokenBudget: selection.limits.estimatedTokenBudget } };
        if (selection.knowledgeLimits) receiptBase.timeDependencies.renderPlan.knowledgeLimits = clone(selection.knowledgeLimits);
        if (typeof source.placeWorkspaceDependency === 'string' && source.effectiveMemory) {
          receiptBase.timeDependencies.renderPlan.effectivePlaceDependency = source.placeWorkspaceDependency;
        }
        const timeScope = selectedManualTimeScope(receiptBase.timeDependencies, source.timeProjection);
        if (timeScope.length) receiptBase.timeDependencies.renderPlan.manualTimeItems = timeScope;
        captureFrozenTime(receiptBase, source.timeProjection, operation.prequelSourceText);
      }
      if (selectionEvidence && receiptBase.timeDependencies.mode === 'selected') {
        receiptBase.timeDependencies.selectionCertificate = await selectionEvidence.seal(receiptBase, selection);
        const basis=receiptBase.timeDependencies.renderPlan?.timeBasis;
        if(basis && receiptBase.timeDependencies.selectionCertificate?.reason==='model'){
          const turn=await projectionWitness(source.timeProjection)?.recordTurn?.(receiptBase,before,operation.contextSize,operation.recallTokenLimit);
          if(turn)basis.turn=turn;
        }
        if (token !== epoch || operation.controller.signal.aborted) return finishStale(operation, timings);
      }
      receiptBase.completionStatus = receiptBase.injectionText ? 'ready' : 'empty';
      diagnostic.selectionStatus = 'completed'; diagnostic.coverage = clone(receiptBase.coverage); diagnostic.stages = clone(receiptBase.stages); diagnostic.selectorDiagnostic = clone(receiptBase.selectorDiagnostic);
      const commitStarted = Date.now();
      trace?.stamp('commitMs');
      let committed, sealedReceipt;
      for (let commitAttempt = 0; commitAttempt < 2; commitAttempt += 1) {
        try {
          operation.phase = diagnostic.phase = 'commit';
          advanceOperation(operation, 'commitVerification');
          operation.commitMark = Date.now();
          committed = await commitPromptIfCurrent({ operation, source, receipt: receiptBase, selectedFloors: receiptBase.selectedFloors, selectedFloorsForValidation: selection.floors, selectedStates: receiptBase.selectedStates, selectedCseChanges: receiptBase.selectedCseChanges, timeDependencies: receiptBase.timeDependencies, userIndex: user.index, userFingerprint, hostGuard, injectionText: receiptBase.injectionText });
          if (!committed.ok) return stopForFinalSafety(committed.reason, receiptBase);
          commitPart(operation, 'final');
          receiptBase = { ...committed.receipt, timings: receiptTimingSnapshot(timings) };
          if (typeof qianshiDeletionProvider === 'function') { advanceOperation(operation, 'deletionWitness'); receiptBase.qianshiDeletionWitness = await qianshiDeletionWitness(receiptBase, committed.deletedEvents ?? source.qianshiDeletedEvents ?? [], fingerprint); }
          diagnostic.stages = clone(receiptBase.stages);
          diagnostic.selectorDiagnostic = clone(receiptBase.selectorDiagnostic);
          if (token !== epoch || operation.controller.signal.aborted) return finishStale(operation, timings);
          advanceOperation(operation, 'receiptSeal');
          const endSeal = monitor?.section('seal');
          sealedReceipt = Object.freeze({ ...receiptBase, receiptFingerprint: await fingerprint(JSON.stringify(receiptMaterial(receiptBase))) });
          endSeal?.();
          break;
        } catch (error) {
          if (token !== epoch || operation.controller.signal.aborted) return finishStale(operation, timings);
          if (error?.name === 'AbortError') throw error;
          clearSlot(token);
          operation.prequelCommitted = false;
          lastPrequel = null;
          if (commitAttempt === 1) throw error;
        } finally { commitPart(operation, 'receipt'); operation.commitMark = null; timings.commitMs = Date.now() - commitStarted; }
      }
      if (operation.commitTimeExpired && token === epoch && !operation.controller.signal.aborted) {
        try { notifyUser?.({ kind: 'warning', text: '时间核验超时，本轮已移除未核实的时间提醒和校正，正文继续生成。' }); } catch { /* notification must not affect recall */ }
      }
      if (partialReasons.length && !receiptBase.injectionText && !operation.prequelCommitted) {
        try { notifyUser?.({ kind: 'warning', text: '当前聊天仍有摘要或人物状态缺口；本轮没有找到可注入的已保存记忆，正文继续生成。' }); } catch { /* notification must not affect recall */ }
      }
      if (token !== epoch || operation.controller.signal.aborted) return finishStale(operation, timings);
      // 核验包括来源复核、删除见证和封签。准备完成立即放行，宿主原 saveChat 在后台完成。
      if ((operation.reselecting && !regenerationCurrent(operation.regeneration, hostAdapter.snapshot()))
        || !timeCommitCurrent(operation, sealedReceipt, 'sealed')) return stopForFinalSafety('selectedRefsChanged', sealedReceipt);
      trace?.stamp('commitPassMs');
      timings.commitMs = Date.now() - commitStarted;
      monitor?.end();
      operation.phase = diagnostic.phase = 'receipt';
      const receiptPersistence = typeof committed.snapshot.context?.saveChat === 'function' ? 'saving' : 'sessionOnly';
      const owner = Object.freeze({ chatId: operation.chatId, hostChatId: operation.hostChatId,
        userMessage: committed.user.message, userText: operation.userText });
      const receipt = Object.freeze({ ...sealedReceipt, receiptPersistence });
      sessionReceipt = Object.freeze({ userMessage: committed.user.message, owner, receipt,
        projectionToken:operation.projectionToken, batchSelection:operation.batchSelection, pairSeed:operation.pairSeed });
      timings.totalMs = Date.now() - operation.started;
      advanceOperation(operation, 'complete');
      operation.lastCompletedStep = 'complete'; operation.step = null; operation.stepStarted = null;
      diagnostic.timings = clone(timings);
      lastRecall = Object.freeze({ ...stateFromReceipt(receipt, { generationType: type, reusedReceipt: false, timings }), ...runtimeDiagnostic(operation, timings) });
      if (operation.prequelCommitted) lastPrequel = prequelState(operation);
      bindLastRecall(committed.snapshot, committed.user);
      lastRecallReceiptOwner = owner;
      lastError = null; active = null;
      if (receiptPersistence === 'saving') {
        const receiptStarted = Date.now();
        // 保留原候选 extra 与失败 CAS 回滚；不等待宿主 Promise、不重试，也不反向撤已提交 prompt。
        void persistReceipt(committed.snapshot, committed.user, sealedReceipt, (step, errorCode) => updateReceiptSave(owner, receiptStarted, step, errorCode)).then(persistence => {
          const saveDiagnostic = sessionReceipt?.owner === owner ? sessionReceipt.receiptSaveDiagnostic : null;
          finishReceiptPersistence(owner, persistence, Date.now() - receiptStarted, saveDiagnostic);
        }).catch(error => logger?.warn?.('[qianqianjie] V3 recall receipt status update failed', { code: error?.code ?? error?.name ?? 'V3_RECALL_RECEIPT_STATUS_FAILED' }));
      }
      notify(); return getState();
      } catch (error) {
      monitor?.end();
      if (token !== epoch || operation.controller.signal.aborted) return finishStale(operation, timings);
      if (error?.code === 'V3_RECALL_QUERY_EMPTY') {
        const current = hostAdapter.snapshot(), currentUser = latestUser(current);
        if (currentChatId(current) !== operation.chatId || currentHostChatId(current) !== operation.hostChatId) return finishStale(operation, timings, 'chatChanged');
        if (currentUser?.index !== operation.user.index || currentUser.message !== operation.user.message || currentUser.message.mes !== operation.userText) return finishStale(operation, timings, 'userChanged');
      }
      // 下游请求中断不代表宿主正文已停；有效轮次仍须走错误出口通知宿主停止。
      clearSlot(token);
      operation.prequelCommitted = false;
      lastPrequel = null;
      const taskMetadata = sanitizeTaskMetadata(error?.taskMetadata);
      const requestAborted = error?.name === 'AbortError';
      const safe = Object.freeze({ code: clean(requestAborted ? 'AbortError' : error?.code ?? error?.name ?? 'V3_RECALL_FAILED', 120), message: clean(error?.message ?? '召回失败，已安全停止。', 500),
        source: taskMetadata.source, sourceLabel: taskMetadata.sourceLabel, model: taskMetadata.model,
        sourceStage: error?.selectorDiagnostic?.sourceStage || taskMetadata.sourceStage || diagnostic.phase,
        httpStatus: Number.isSafeInteger(error?.httpStatus ?? error?.status) ? error.httpStatus ?? error.status : taskMetadata.httpStatus,
        formatStage: clean(error?.formatStage ?? taskMetadata.formatStage, 80), finishReason: taskMetadata.finishReason,
        transportAttempts: Number.isSafeInteger(error?.transportAttempts ?? taskMetadata.transportAttempts) ? error.transportAttempts ?? taskMetadata.transportAttempts : null });
      if (error?.selectorDiagnostic) diagnostic.selectorDiagnostic = selectorDiagnosticSnapshot(error.selectorDiagnostic);
      diagnostic.error = safe; diagnostic.timings = clone({ ...timings, totalMs: Date.now() - diagnostic.started });
      const status = error?.httpStatus ?? error?.status;
      const nonRetryable = requestAborted || error?.code === 'V3_RECALL_QUERY_EMPTY'
        || ['QQJ_CONFIG', 'QQJ_PRESET_INVALID', 'QQJ_DISABLED', 'QQJ_AUTH', 'QQJ_NOT_FOUND', 'QQJ_REQUEST_FORMAT'].includes(error?.code)
        || Number.isInteger(status) && status >= 400 && status < 500 && status !== 429;
      if (!nonRetryable && diagnostic.selectionStatus !== 'completed' && attempt + 1 < (operation.transportBudget.totalAttempts ?? 2) && operation.transportBudget.remaining > 0) {
        // 失败阶段留在本 attempt 的快照中；下一次重试从新步骤开始，不把失败误记为成功完成。
        operation.step = null; operation.stepStarted = null;
        retrying = true;
        continue;
      }
      lastError = safe;
      active = null;
      stopHostOnce(operation);
      lastRecall = Object.freeze({ status: 'error', userMessageIndex: operation.user?.index ?? null, generationType: type, coverage: null, selectedFloors: Object.freeze([]), selectedStates: Object.freeze([]), selectedCseChanges: Object.freeze([]), selectorDiagnostic: null, injectionText: '', reusedReceipt: false, restoredReceipt: false, receiptPersistence: 'none', stages: null, ...runtimeDiagnostic(operation, timings, true), skipReasons: Object.freeze(['error']), error: safe, createdAt: nowIso(now) });
      bindOperationRecall(operation);
      try { notifyUser?.({ kind: 'warning', text: `记忆召回失败，${operation.hostStop === 'requested' ? '已请求停止正文生成' : '请手动停止正文生成'}：${publicErrorMessage({ code: safe.code, message: safe.message }, { fallback: '记忆召回失败，请稍后重试。' })}` }); } catch { /* notification must not affect recall */ }
      logger?.warn?.('[qianqianjie] V3 recall failed after retry', { code: safe.code }); notify(); return getState();
      } finally {
        monitor?.end();
        if (!retrying && operation.finishHistory) {
          try { operation.finishHistory(operation, operation.token === epoch ? lastRecall : null); }
          catch { /* Diagnostics must never change intercept, stop or commit. */ }
        }
        trace?.finish(retrying, operation.token === epoch ? lastRecall?.status : 'cancelled', timings.recallWork);
        if (sendTiming) {
          sendTiming.attempt(timings, attempt + 1);
          if (!retrying) sendTiming(operation.token === epoch ? lastRecall?.status : 'cancelled');
        }
      }
    }
  }

  function finishSkipped(operation, reason, timings) {
    operation.monitor?.end();
    if (operation.token !== epoch) return finishStale(operation, timings);
    timings.totalMs = Date.now() - operation.started;
    const failedPreparation = timings.preparationAttempts?.at(-1)?.status !== 'ready'
      && ['identity', 'root', 'prepare', 'read', 'projection'].includes(operation.step);
    if (!failedPreparation) { advanceOperation(operation, 'complete'); operation.lastCompletedStep = 'complete'; operation.step = null; operation.stepStarted = null; }
    const reasons = Array.isArray(reason) ? reason : [reason];
    lastRecall = Object.freeze({ status: 'skipped', userMessageIndex: operation.user?.index ?? null, generationType: operation.type, coverage: null, selectedFloors: Object.freeze([]), selectedStates: Object.freeze([]), selectedCseChanges: Object.freeze([]), selectorDiagnostic: null, injectionText: '', reusedReceipt: false, restoredReceipt: false, receiptPersistence: 'none', stages: null, ...runtimeDiagnostic(operation, timings), skipReasons: Object.freeze([...reasons]), error: null, createdAt: nowIso(now) });
    if (operation.prequelCommitted) lastPrequel = prequelState(operation);
    bindOperationRecall(operation);
    active = null; notify(); return getState();
  }

  function finishStale(operation, timings, reason = abortReason(operation)) {
    operation.monitor?.end();
    if (active === operation) {
      active = null;
      clearSlot(operation.token);
      if (ttDaily() && (['chatChanged', 'userChanged'].includes(reason) || (reason === 'sourceStale' && !operation.finalVerification))) stopHostOnce(operation);
      retainTerminated(operation, reason, 'finalSafetyGuard');
    }
    if (operation.token === epoch) {
      lastRecall = Object.freeze({ status: 'stale', userMessageIndex: operation.user?.index ?? null, generationType: operation.type, coverage: null, selectedFloors: Object.freeze([]), selectedStates: Object.freeze([]), selectedCseChanges: Object.freeze([]), selectorDiagnostic: null, injectionText: '', reusedReceipt: false, restoredReceipt: false, receiptPersistence: 'none', stages: null, ...runtimeDiagnostic(operation, timings), skipReasons: Object.freeze([FINAL_REASONS.has(reason) ? reason : 'narrativeChanged']), error: null, createdAt: nowIso(now) }); lastPrequel = null;
      bindOperationRecall(operation);
      warnStale(operation, reason);
      notify();
    }
    return getState();
  }

  function invalidate(reason = 'invalidated', sourceEvent = 'runtimeInvalidate') {
    const interrupted = active;
    active = null;
    requestDiagnostic.clear();
    timeline.clear();
    epoch += 1;
    if (interrupted) {
      if (ttDaily() && !['stopped', 'disabled'].includes(reason)) stopHostOnce(interrupted);
      retainTerminated(interrupted, reason, sourceEvent);
      interrupted.controller.abort(FINAL_REASONS.has(reason) ? reason : 'superseded');
    }
    // 人工删除撤在途注入，但保留首次选材回执；下一次重生只剔除明确删除材料。
    if (!['qianshiManuallyDeleted', 'timeManuallyEdited'].includes(reason)) sessionReceipt = null;
    generationQueue.length = 0; stoppedEndDebt = 0; sentStudioFeedback = null; legacyStudioGeneration = null; clearSlot();
    lastRecall = null; lastPrequel = null; lastRecallBinding = null; lastRecallReceiptOwner = null; lastError = null; notify();
  }

  function studioRecallBypassed(chat, type) {
    return studioUsesPreparedRecall(chat, type) || Boolean(legacyStudioGeneration && legacyStudioGeneration.chat === chat
      && (type === undefined || type === 'normal' && !legacyStudioGeneration.stopped
        && chat[legacyStudioGeneration.index] === legacyStudioGeneration.message));
  }

  function studioLifecycleBypassed() {
    try { return studioRecallBypassed(hostAdapter.snapshot().chat); }
    catch { return false; }
  }

  function onMessageSent(index) {
    sentStudioFeedback = null;
    if (!hasLegacyStudioRewriteRuntime()) return;
    try {
      const { chat } = hostAdapter.snapshot();
      if (index === chat?.length - 1 && isStudioFeedbackMessage(chat, index)) {
        sentStudioFeedback = { chat, index, message: chat[index] };
      }
    } catch { /* Host snapshots are validated inside the interceptor. */ }
  }

  function onGenerationStarted(type, params, dryRun) {
    if (dryRun === true) return;
    const feedback = sentStudioFeedback;
    sentStudioFeedback = null;
    legacyStudioGeneration = null;
    let regeneration = null;
    try {
      const snapshot = hostAdapter.snapshot(), { chat } = snapshot;
      // Studio 5.2.3 emits MESSAGE_SENT for its temporary user before triggering this generation.
      if (type === 'normal' && params?.automatic_trigger === true && feedback && feedback.chat === chat
        && feedback.index === chat.length - 1 && feedback.message === chat[feedback.index]
        && isStudioFeedbackMessage(chat, feedback.index) && hasLegacyStudioRewriteRuntime()) {
        legacyStudioGeneration = feedback;
      }
      if (studioRecallBypassed(chat, type)) return;
      if (type === 'regenerate' && params?.automatic_trigger !== true && enabled() && ttDaily() && !active)
        regeneration = captureRegeneration(snapshot);
    } catch { /* Host snapshots are validated inside the interceptor. */ }
    const generationType = String(type ?? 'normal');
    const previous = generationQueue.at(-1);
    const chainId = generationType === 'continue' && previous && !previous.stopped ? previous.chainId : ++generationSerial;
    generationQueue.push({ token: null, type: generationType, chainId, stopped: false, regeneration,
      trace: enabled() && SUPPORTED_TYPES.has(generationType) ? timeline.start(generationType) : undefined,
      startTiming: SUPPORTED_TYPES.has(generationType) ? ttTiming?.generationStart?.() : undefined,
      requestDiagnosticId: enabled() && SUPPORTED_TYPES.has(generationType) ? requestDiagnostic.start() : null });
  }
  function cancelGenerationOperation(generation, reason = 'stopped') {
    if (!generation || active?.token !== generation.token) return false;
    const operation = active;
    const terminationEvent = safeTerminationEvent(generation.sourceEvent ?? 'GENERATION_STOPPED');
    const terminationTimings = terminatedTimings(operation);
    retainTerminated(operation, reason, terminationEvent, terminationTimings);
    const diagnostic = clone(runtimeDiagnostic(operation, terminationTimings));
    epoch += 1;
    active.controller.abort(reason);
    active = null;
    if (slotOwner === generation.token) clearSlot(generation.token);
    lastRecall = Object.freeze({ status: 'stale', userMessageIndex: operation.user?.index ?? null, generationType: operation.type, coverage: null, selectedFloors: Object.freeze([]), selectedStates: Object.freeze([]), selectedCseChanges: Object.freeze([]), injectionText: '', reusedReceipt: false, restoredReceipt: false, receiptPersistence: 'none',
      ...diagnostic, timings: Object.freeze({ ...clone(diagnostic.timings), ...terminationTimings, totalMs: Date.now() - operation.started }),
      terminationEvent, requestDiagnosticId: operation.requestDiagnosticId,
      roundStartedAt: new Date(operation.started).toISOString(), skipReasons: Object.freeze([reason]), error: null, createdAt: nowIso(now) }); lastPrequel = null;
    bindOperationRecall(operation);
    notify();
    return true;
  }
  function onGenerationStopped() {
    sentStudioFeedback = null;
    if (legacyStudioGeneration) legacyStudioGeneration.stopped = true;
    if (studioLifecycleBypassed()) return;
    const generation = [...generationQueue].reverse().find(value => value.token === active?.token)
      ?? [...generationQueue].reverse().find(value => value.token === slotOwner)
      ?? generationQueue.at(-1);
    if (!generation || generation.startTiming) ttTiming?.endGeneration?.(true, generation?.startTiming);
    if (!generation) { if (slotOwner !== null) clearSlot(slotOwner); return; }
    requestDiagnostic.finish(generation.requestDiagnosticId);
    rememberReply(generation);
    timeline.end(generation.trace, true);
    if (!cancelGenerationOperation(generation ? { ...generation, sourceEvent: 'GENERATION_STOPPED' } : generation) && slotOwner === generation.token) clearSlot(generation.token);
    for (const value of generationQueue) if (value.chainId === generation.chainId) value.stopped = true;
    const stoppedChainIds = [...new Set(generationQueue.filter(value => value.stopped).map(value => value.chainId))];
    while (stoppedChainIds.length > MAX_STOPPED_GENERATION_CHAINS) {
      const obsolete = stoppedChainIds.shift();
      for (let index = generationQueue.length - 1; index >= 0; index -= 1) if (generationQueue[index].chainId === obsolete) generationQueue.splice(index, 1);
      stoppedEndDebt = Math.min(Number.MAX_SAFE_INTEGER, stoppedEndDebt + 1);
    }
  }
  function onGenerationEnded() {
    sentStudioFeedback = null;
    const studio = studioLifecycleBypassed();
    legacyStudioGeneration = null;
    if (studio) return;
    if (stoppedEndDebt > 0) { stoppedEndDebt -= 1; return; }
    const first = generationQueue[0];
    const chain = first ? generationQueue.filter(value => value.chainId === first.chainId) : [];
    const generation = chain.at(-1) ?? null;
    requestDiagnostic.finish(generation?.requestDiagnosticId);
    timeline.end(generation?.trace, false, () => requestDiagnostic.snapshot(generation?.requestDiagnosticId));
    if (!generation || generation.startTiming) ttTiming?.endGeneration?.(false, generation?.startTiming,
      () => requestDiagnostic.snapshot(generation?.requestDiagnosticId));
    if (first) for (let index = generationQueue.length - 1; index >= 0; index -= 1) if (generationQueue[index].chainId === first.chainId) generationQueue.splice(index, 1);
    if (generation?.stopped) return;
    rememberReply(generation);
    if (cancelGenerationOperation(generation ? { ...generation, sourceEvent: 'GENERATION_ENDED' } : generation)) return;
    if (generation && slotOwner === generation.token) clearSlot(generation.token, { preserveSnapshot: true });
    else if (!generation && slotOwner !== null && !active) clearSlot(slotOwner, { preserveSnapshot: true });
  }

  function bind({ eventSource, eventTypes = {} } = {}) {
    if (!eventSource?.on) return;
    const on = (name, handler) => { const event = eventTypes[name]; if (event) eventSource.on(event, handler); };
    on('MESSAGE_SENT', onMessageSent);
    on('GENERATION_STARTED', onGenerationStarted);
    on('GENERATION_STOPPED', onGenerationStopped);
    on('GENERATION_ENDED', onGenerationEnded);
    const hostMark = event => {
      const generation = generationQueue.at(-1);
      if (generation && event === 'text' && !generation.hasText) {
        generation.hasText = true;
        const turn = generation.regeneration ?? (generation.token === active?.token ? active?.regeneration : null);
        if (turn) answeredUsers.add(turn.message);
      }
      if (generation?.trace && !generation.stopped) timeline.host(generation.trace, event);
    };
    on('GENERATE_AFTER_DATA', (_, dryRun) => { if (dryRun !== true) hostMark('data'); });
    on('CHAT_COMPLETION_SETTINGS_READY', () => hostMark('settings'));
    on('STREAM_TOKEN_RECEIVED', text => hostMark(typeof text === 'string' && text.length ? 'text' : 'event'));
    on('CHAT_CHANGED', () => invalidate('chatChanged', 'CHAT_CHANGED'));
    on('CHAT_RENAMED', () => invalidate('chatChanged', 'CHAT_RENAMED'));
    for (const name of ['MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED']) on(name, value => {
      const current = hostAdapter.snapshot();
      const messageIndex = name === 'MESSAGE_SWIPE_DELETED' ? value?.messageId : value;
      if (name === 'MESSAGE_SWIPE_DELETED' && isStudioRewriteEvent(current.chat, name, value)) return;
      if (name === 'MESSAGE_DELETED' && messageIndex === current.chat?.length
        && (hasStudioFeedbackTail(current.chat) || isStudioRewriteEvent(current.chat, name, value))) return;
      if (Number.isSafeInteger(messageIndex) && (isStudioFeedbackMessage(current.chat, messageIndex)
        || (current.chat?.[messageIndex]?.is_user === false && hasStudioFeedbackTail(current.chat, messageIndex - 1)))) return;
      const user = latestUser(current);
      const parentChanged = Boolean(lastRecallBinding) && (
        currentChatId(current) !== lastRecallBinding.chatId
        || user?.message !== lastRecallBinding.message
        || user?.message?.mes !== lastRecallBinding.text
      );
      let activeReason = null;
      if (active) {
        if (currentChatId(current) !== active.chatId) activeReason = 'chatChanged';
        else if (user?.message !== active.user?.message || user?.message?.mes !== active.userText) activeReason = 'userChanged';
        else if (name==='MESSAGE_EDITED' && active.checkingReply && user && messageIndex===user.index+1) activeReason='narrativeChanged';
        else if (liveRecallFrameKey(current, active.sanitizerOptions) !== active.liveFrameKey) activeReason = 'narrativeChanged';
      }
      if (!parentChanged && !activeReason) return;
      epoch += 1;
      if (activeReason) {
        const interrupted = active;
        active = null;
        if (ttDaily()) stopHostOnce(interrupted);
        retainTerminated(interrupted, activeReason, name);
        interrupted.controller.abort(activeReason);
        sessionReceipt = null;
      }
      clearSlot();
      if (parentChanged) { sessionReceipt = null; lastRecall = null; lastRecallBinding = null; lastRecallReceiptOwner = null; lastError = null; }
      notify();
    });
  }

  async function restorePersistedReceipt() {
    try {
      const restoreEpoch = epoch;
      if (!enabled() || active || lastRecall) return getState();
      const before = hostAdapter.snapshot();
      const user = latestUser(before);
      const chatId = currentChatId(before);
      const receipt = user?.message?.extra?.[RECALL_RECEIPT_KEY];
      if (!user || !chatId || !receipt || typeof receipt !== 'object') return getState();
      const messageText = user.message.mes;
      const persistedUserFingerprint = await fingerprint(messageText);
      let receiptSnapshot = receipt.schemaVersion === RECALL_RECEIPT_SCHEMA_VERSION
        ? await persistedReceiptValid(receipt, { chatId, userIndex: user.index, userFingerprint: persistedUserFingerprint }, fingerprint)
        : null;
      if (!receiptSnapshot && [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, RECALL_RECEIPT_SCHEMA_VERSION].includes(receipt.schemaVersion)) {
        const historical = await historicalSignedReceiptValid(receipt, { chatId, userIndex: user.index, userFingerprint: persistedUserFingerprint }, fingerprint);
        if (historical) receiptSnapshot = Object.freeze({ ...stateFromReceipt(historical, { restoredReceipt: true }), legacyReadOnly: true });
      }
      if (!receiptSnapshot) receiptSnapshot = legacyStateFromReceipt(receipt, { chatId, userIndex: user.index });
      if (!receiptSnapshot) return getState();
      const after = hostAdapter.snapshot();
      const afterUser = latestUser(after);
      if (restoreEpoch !== epoch || active || lastRecall
        || currentChatId(after) !== chatId
        || afterUser?.index !== user.index
        || afterUser.message !== user.message
        || afterUser.message.extra?.[RECALL_RECEIPT_KEY] !== receipt
        || afterUser.message.mes !== messageText) return getState();
      lastRecall = receiptSnapshot.legacyReadOnly ? receiptSnapshot : stateFromReceipt(receiptSnapshot, { restoredReceipt: true });
      bindLastRecall(after, afterUser);
      lastError = null;
      notify();
      return getState();
    } catch (error) {
      logger?.warn?.('[qianqianjie] V3 persisted recall receipt ignored', { code: clean(error?.code ?? error?.name ?? 'V3_RECALL_RECEIPT_RESTORE_FAILED', 120) });
      return getState();
    }
  }

  async function setEnabled(value) { enabledOverride = value === true; if (!enabledOverride) invalidate('disabled', 'runtimeDisabled'); return getState(); }
  function clearCurrent() { clearSlot(); lastRecall = null; lastPrequel = null; lastRecallBinding = null; lastRecallReceiptOwner = null; lastError = null; notify(); return getState(); }
  // The automatic clock producer yields *before* taking a storage slot.
  // Never wait on the model from a storage callback or on the producer from recall.
  function waitForNormalRecall(chatId, signal) {
    const busy = () => active?.type === 'normal' && (!active.chatId || active.chatId === chatId);
    if (!chatId || !busy() || signal.aborted) return null;
    return new Promise(resolve => {
      const release = () => {
        subscribers.delete(check);
        signal.removeEventListener('abort', release);
        resolve();
      };
      const check = () => { if (!busy()) release(); };
      subscribers.add(check);
      signal.addEventListener('abort', release, { once: true });
    });
  }

  return Object.freeze({ getSendTimeline: timeline.snapshot, intercept, bind, setEnabled, clearCurrent, restorePersistedReceipt, waitForNormalRecall,
    ...(recallHistory && { getRecallHistory: () => recallHistory.read(currentChatId(hostAdapter.snapshot())) }),
    getActivityState: () => ({ busy: active !== null, phase: active?.phase ?? null }),
    hasStudioBlockingActivity: () => active !== null || chatWrites > 0, getPrequel, savePrequel, getState, getPromptSnapshot, readStudioRewriteRecall, invalidate, subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); } });
}
