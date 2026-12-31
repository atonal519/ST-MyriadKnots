import { ttDaily, coveragePass } from '../tt-daily.js';
import { sha256 } from '../identity.js';
import { sanitizeMemoryContent } from '../memory-content-sanitizer.js';
import { inspectMessageFloorAnchor } from './message-floor-anchor.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';
import { isStudioFeedbackMessage, isStudioPendingOutput } from './studio-message.js';

export const FOUNDATION_CAPABILITIES = Object.freeze({
  foundationReady: true,
  memoryReady: false,
  cseReady: false,
  recallReady: false,
});

export const FOUNDATION_FORMAT_VERSION = 1;
const SANITIZER_VERSION = 'shared-body-wrappers-v1';
const INPUT_SNAPSHOT_VERSION = 2;

const prefixedHash = async value => `sha256:${await sha256(value)}`;
const normalizeRaw = value => String(value ?? '').replace(/\r\n?/g, '\n');

export async function deterministicUuid(parts) {
  const digest = await sha256(JSON.stringify(parts));
  const hex = `${digest.slice(0, 12)}5${digest.slice(13, 16)}8${digest.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function foundationInputSnapshot(candidates, stableCount) {
  const source = Array.isArray(candidates) ? candidates : [];
  if (!Number.isSafeInteger(stableCount) || stableCount < 0 || stableCount > source.length) {
    throw new TypeError('V3_INPUT_SNAPSHOT_BOUNDARY_INVALID');
  }
  const payload = {
    version: INPUT_SNAPSHOT_VERSION,
    stableCount,
    latestStatus: stableCount === source.length ? 'confirmed' : 'pending',
    floors: source.slice(0, stableCount).map(candidate => ({
      assistantSeq: candidate.assistantSeq,
      rawFingerprint: candidate.rawFingerprint,
      canonicalFingerprint: candidate.canonicalFingerprint,
      sanitizerFingerprint: candidate.sanitizerFingerprint,
      messageIndex: candidate.hostLocator?.messageIndex ?? null,
      swipeId: candidate.hostLocator?.swipeId ?? null,
      selectedSwipeIndex: candidate.hostLocator?.selectedSwipeIndex ?? null,
      stabilityFingerprint: candidate.stabilityProof?.fingerprint ?? null,
      ...(candidate.memoryExcluded === true ? { memoryExcluded: true } : {}),
    })),
  };
  const stablePrefix = {
    version: payload.version,
    stableCount: payload.stableCount,
    floors: payload.floors,
  };
  return Object.freeze({ payload: Object.freeze(payload), fingerprint: await prefixedHash(JSON.stringify(stablePrefix)) });
}

export function createCheckpointInputFingerprints(floors, { candidates = [], previous = [] } = {}) {
  const priorByFloorId = new Map((Array.isArray(previous) ? previous : []).map(item => [item?.floorId, item]));
  return (Array.isArray(floors) ? floors : []).map((floor, index) => {
    const candidate = candidates[index];
    const prior = priorByFloorId.get(floor.id);
    const stabilityFingerprint = prior?.stabilityFingerprint
      ?? candidate?.stabilityProof?.fingerprint
      ?? floor.stability?.proof?.fingerprint
      ?? null;
    const memoryExcluded = candidate
      ? candidate.memoryExcluded === true
      : prior?.memoryExcluded === true;
    return {
      floorId: floor.id,
      canonicalFingerprint: floor.content.canonicalFingerprint,
      ...(stabilityFingerprint ? { stabilityFingerprint } : {}),
      ...(memoryExcluded ? { memoryExcluded: true } : {}),
    };
  });
}

export async function reverseRefShardPrefix(recordId) {
  return (await sha256(String(recordId))).slice(0, 2);
}

export const isHostNarratorMessage = message => Boolean(message && typeof message === 'object' && message.extra?.type === 'narrator');

function selectedAssistantMessage(message) {
  if (!message || typeof message !== 'object' || message.is_user !== false) return null;
  if (isHostNarratorMessage(message) || (message.is_system === true && message.extra?.type)) return null;
  if (Array.isArray(message.swipes)) {
    const selectedSwipeIndex = Number.isSafeInteger(message.swipe_id) ? message.swipe_id : 0;
    const selected = message.swipes[selectedSwipeIndex];
    const rawContent = typeof selected === 'string' && selected.trim() ? selected
      : typeof message.mes === 'string' && message.mes.trim() ? message.mes : selected;
    if (typeof rawContent !== 'string') return null;
    return { rawContent, swipeId: message.swipe_id ?? selectedSwipeIndex, selectedSwipeIndex };
  }
  if (typeof message.mes !== 'string') return null;
  return { rawContent: message.mes, swipeId: message.swipe_id ?? null, selectedSwipeIndex: null };
}

// Identity/visibility scans do not need to normalize the entire message body.
export function isAssistantMessage(message) { return Boolean(selectedAssistantMessage(message)); }
export function selectAssistantMessage(message) {
  const selected=selectedAssistantMessage(message);
  return selected ? {...selected,rawContent:normalizeRaw(selected.rawContent)} : null;
}

function generationTimestamp(value) {
  return value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
}

export function isConfirmedGenerationPlaceholder(chat, index) {
  const message = chat?.[index];
  if (message?.is_user !== false || message.extra?.token_count !== 0 || message.is_system === true || message.is_hidden === true || message.hidden === true
    || !Array.isArray(message.swipes) || message.swipes.length !== 1 || message.swipes[0] !== '...' || (message.swipe_id ?? 0) !== 0 || message.mes !== '...'
    || message.extra.finish_reason || message.extra.type || isMemoryExcludedMessage(message)
    || message.extra.qianqianjie_migration_alias || Object.hasOwn(message.extra, 'qianqianjieAutoHide')
    || inspectMessageFloorAnchor(message).status !== 'none'
    || Array.isArray(message.swipe_info) && message.swipe_info.some(swipe => inspectMessageFloorAnchor(swipe).status !== 'none')
    || isStudioPendingOutput(chat, index)) return false;
  const next = chat[index + 1], selected = selectAssistantMessage(next), text = selected?.rawContent.trim();
  if (!text || /^(?:\.{3}|…+)$/u.test(text) || !message.name || next.name !== message.name
    || !message.extra.model || next.extra?.model !== message.extra.model || next.extra?.api !== message.extra.api
    || !(next.extra?.token_count > 0) || !next.extra?.finish_reason) return false;
  const started = generationTimestamp(message.gen_started), sent = generationTimestamp(message.send_date);
  return Number.isFinite(started) && started === generationTimestamp(next.gen_started)
    && Number.isFinite(sent) && sent === generationTimestamp(next.send_date)
    && started < generationTimestamp(message.gen_finished)
    && generationTimestamp(message.gen_finished) < generationTimestamp(next.gen_finished);
}

export function precedingStoryMessageIndex(chat, index) {
  // Only the adjacent placeholder witnessed by this same replacement can be crossed.
  return isConfirmedGenerationPlaceholder(chat, index - 1) ? index - 2 : index - 1;
}

export function selectUserStabilityAnchor(chat, messageIndex) {
  const message = chat?.[messageIndex];
  if (!message || typeof message !== 'object' || message.is_user !== true) return null;
  if (isHostNarratorMessage(message) || (message.is_system === true && message.extra?.type)) return null;
  if (isStudioFeedbackMessage(chat, messageIndex)) return null;
  return Object.freeze({
    sentAt: typeof message.send_date === 'string' || typeof message.send_date === 'number' ? String(message.send_date) : null,
    name: typeof message.name === 'string' ? message.name.trim().slice(0, 200) : '',
    isSystem: message.is_system === true,
  });
}

function canUseNextUserAnchor(chat, index, rawContent, allowExcludedEmpty = false) {
  const text = rawContent?.trim();
  return Boolean((text ? text !== '...' : allowExcludedEmpty) && !isStudioPendingOutput(chat, index));
}

export function sentUserAnchorsAssistant(chat, messageIndex) {
  const index = messageIndex - 1;
  return canUseNextUserAnchor(chat, index, selectAssistantMessage(chat?.[index])?.rawContent);
}

export async function sanitizerFingerprint(options = {}) {
  return prefixedHash(JSON.stringify([
    SANITIZER_VERSION,
    FOUNDATION_FORMAT_VERSION,
    String(options.keepTags ?? 'content'),
    String(options.extraTags ?? ''),
  ]));
}

function openingBody(raw, options) {
  // 纯文本中缺少标签和围栏起始符。自定义成对标记可能完全由普通文字组成，交给共享解析器。
  if (!/[<`~]/u.test(raw)) {
    const keep = options.keepTags ?? 'content', extra = options.extraTags ?? '';
    if (typeof keep === 'string' && typeof extra === 'string' && !keep.includes('...') && !extra.includes('...')) {
      return raw.replace(/\n{3,}/gu, '\n\n').trim();
    }
  }
  return sanitizeMemoryContent(raw, options);
}

export async function scanAssistantCandidates(chat, {
  sanitizerOptions = {},
  chatId = '',
  captureRawContent = false,
  coverageRoot = null,
  includeExcludedEmpty = false,
  excludedEmptyMessageIndexes = null,
  contentMemo = null,
  yieldEvery = 50,
  yieldControl = () => new Promise(resolve => setTimeout(resolve, 0)),
  metrics,
  ttOpen,
  onContentIssue,
} = {}) {
  const source = Array.isArray(chat) ? chat : [];
  const candidates = [];
  // 一次登记内只保留各位置的正文计算。每遍仍从宿主重选回复、读楼标和排除、重建见证和顺序。
  if (contentMemo) {
    sanitizerOptions = { keepTags: String(sanitizerOptions.keepTags ?? 'content'), extraTags: String(sanitizerOptions.extraTags ?? '') };
    contentMemo.length = source.length;
  }
  const tt = ttDaily();
  const cleanBody = tt && ttOpen ? openingBody : sanitizeMemoryContent;
  const pass = tt && coverageRoot ? coveragePass(coverageRoot, chatId, sanitizerOptions) : null;
  const sanitizerHash = await sanitizerFingerprint(sanitizerOptions);
  let assistantSeq = 0;
  let lastYieldAt = globalThis.performance?.now?.() ?? Date.now();
  let maximumChunkMs = 0;
  let afterStudioFeedback = false;
  for (let messageIndex = 0; messageIndex < source.length; messageIndex += 1) {
    const message = source[messageIndex];
    if (message?.is_user === true) afterStudioFeedback = isStudioFeedbackMessage(source, messageIndex);
    if (afterStudioFeedback || isConfirmedGenerationPlaceholder(source, messageIndex)) continue;
    const selected = selectAssistantMessage(message);
    if (!selected) continue;
    const cached = pass?.get(messageIndex, selected.rawContent);
    const prior = contentMemo?.[messageIndex];
    const sameBody = prior?.rawContent === selected.rawContent && prior.sanitizerHash === sanitizerHash;
    const canonicalContent = sameBody ? prior.canonicalContent : cached?.canonical ?? cleanBody(selected.rawContent, sanitizerOptions);
    const messageAnchor = inspectMessageFloorAnchor(message, chatId);
    const memoryExcluded = isMemoryExcludedMessage(message);
    let issueRawFingerprint = null;
    if (!canonicalContent && selected.rawContent.trim() && !memoryExcluded
      && typeof onContentIssue === 'function') {
      issueRawFingerprint = sameBody ? prior.rawFingerprint : await prefixedHash(selected.rawContent);
      onContentIssue(Object.freeze({ messageIndex, reason: 'emptyAfterSanitizing', rawFingerprint: issueRawFingerprint, sanitizerFingerprint: sanitizerHash }));
    }
    if (!canonicalContent && (!chatId || messageAnchor.status === 'none')
      && !((includeExcludedEmpty || excludedEmptyMessageIndexes?.has(messageIndex)) && memoryExcluded)) continue;
    assistantSeq += 1;
    if (cached && metrics?.measureReuse) metrics.reused = (metrics.reused ?? 0) + 1;
    let rawFingerprint = sameBody ? prior.rawFingerprint : cached?.rawFingerprint, canonicalFingerprint = sameBody ? prior.canonicalFingerprint : cached?.canonicalFingerprint;
    if (!cached && !sameBody) {
      const rawDigest = issueRawFingerprint ?? prefixedHash(selected.rawContent);
      [rawFingerprint, canonicalFingerprint] = await Promise.all([
        rawDigest,
        tt && selected.rawContent === canonicalContent ? rawDigest : prefixedHash(canonicalContent),
      ]);
    }
    const anchor = selectUserStabilityAnchor(source, messageIndex + 1);
    let proofInput = null, stabilityProof = null;
    if (anchor && canUseNextUserAnchor(source, messageIndex, selected.rawContent, memoryExcluded)) {
      proofInput = JSON.stringify(anchor.sentAt
        ? ['sendDate', anchor.sentAt]
        : ['position', messageIndex + 1, anchor.name, anchor.isSystem]);
      stabilityProof = cached?.proofInput === proofInput ? cached.proof : Object.freeze({
        kind: 'nextUser', messageIndex: messageIndex + 1, fingerprint: prior?.proofInput === proofInput ? prior.proofFingerprint : await prefixedHash(proofInput),
      });
    }
    pass?.save(messageIndex, selected.rawContent, canonicalContent, rawFingerprint, canonicalFingerprint, proofInput, stabilityProof);
    if (contentMemo) contentMemo[messageIndex] = { rawContent: selected.rawContent, sanitizerHash, canonicalContent,
      rawFingerprint, canonicalFingerprint, proofInput, proofFingerprint: stabilityProof?.fingerprint };
    candidates.push(Object.freeze({
      assistantSeq,
      messageAnchor,
      hostLocator: Object.freeze({
        messageIndex,
        swipeId: selected.swipeId,
        selectedSwipeIndex: selected.selectedSwipeIndex,
      }),
      ...(captureRawContent ? { rawContent: selected.rawContent } : {}),
      rawFingerprint,
      canonicalFingerprint,
      sanitizerFingerprint: sanitizerHash,
      canonicalContent,
      memoryExcluded,
      stabilityProof,
    }));
    if (assistantSeq % Math.max(1, yieldEvery) === 0) {
      const now = globalThis.performance?.now?.() ?? Date.now();
      maximumChunkMs = Math.max(maximumChunkMs, now - lastYieldAt);
      await yieldControl();
      lastYieldAt = globalThis.performance?.now?.() ?? Date.now();
      ttOpen?.count?.('scanYields');
      ttOpen?.stage?.('scanYieldMs', now);
    }
  }
  const finalNow = globalThis.performance?.now?.() ?? Date.now();
  maximumChunkMs = Math.max(maximumChunkMs, finalNow - lastYieldAt);
  if (metrics && typeof metrics === 'object') metrics.maximumChunkMs = maximumChunkMs;
  pass?.finish();
  return Object.freeze(candidates);
}

export function createFloorRecord({
  id,
  chatId,
  narrativeGeneration,
  candidate,
  predecessorFloorId = null,
  stabilizedBy = 'nextUser',
  runId,
  checkpointId = null,
  now,
  supersedes = null,
} = {}) {
  return {
    schemaVersion: 3,
    recordType: 'floor',
    id,
    chatId,
    narrativeGeneration,
    assistantSeq: candidate.assistantSeq,
    predecessorFloorId,
    hostLocator: { ...candidate.hostLocator },
    content: {
      canonicalContent: candidate.canonicalContent,
      rawFingerprint: candidate.rawFingerprint,
      canonicalFingerprint: candidate.canonicalFingerprint,
      sanitizerFingerprint: candidate.sanitizerFingerprint,
      formatVersion: FOUNDATION_FORMAT_VERSION,
    },
    stability: {
      status: 'stable', stabilizedAt: now, stabilizedBy,
      ...(candidate.stabilityProof ? { proof: { ...candidate.stabilityProof } } : {}),
    },
    processing: {
      sourceSaved: true,
      memoryReady: false,
      cseRequired: false,
      cseReady: false,
      recallReady: false,
      runId,
      checkpointId,
    },
    createdAt: now,
    updatedAt: now,
    recordStatus: 'staged',
    supersedes,
  };
}

export function candidateSummary(candidate) {
  if (!candidate) return null;
  return Object.freeze({
    assistantSeq: candidate.assistantSeq,
    messageIndex: candidate.hostLocator.messageIndex,
    canonicalFingerprint: candidate.canonicalFingerprint,
    stabilityProof: candidate.stabilityProof ? Object.freeze({ ...candidate.stabilityProof }) : null,
    ...(candidate.memoryExcluded === true ? { memoryExcluded: true } : {}),
  });
}
