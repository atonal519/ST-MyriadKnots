import { sha256 } from '../identity.js';
import { cseContinuity } from './recall-continuity.js';
import { commitmentSpeakers } from './memory-schema.js';
export { estimateRecallTokens } from './recall-text.js';
export { relationTokens } from './recall-ranking.js';
import { manualRawCopy } from './exact-anchor.js';
import { cleanRecallLiteral as cleanLiteral, estimateRecallTokens, recallLower, MAX_RECEIPT_FLOORS, MAX_RAW_WITNESSES_PER_FLOOR } from './recall-text.js';
import { matchesRelationTerms, relationTokens } from './recall-ranking.js';
import { personLabels, recallPeopleDirectory } from './recall-people.js';
import { projectEffectiveText } from './effective-memory.js';
import { isConfirmedGenerationPlaceholder } from './foundation-domain.js';
import { cseQuantificationFields, formatCseQuantification, CSE_QUANTIFICATION_GUIDANCE } from './cse-quantification.js';
import { RECALL_KNOWLEDGE_GUIDANCE, manualCseChangePrefix } from './recall-text.js';
import { effectiveFoundationFacts } from './place-foundation.js';
import { manualPlaceFacts } from './place-workspace.js';
import { projectPlaceFeatures, currentPlaceEntityIds, expandPlaceParents, isGenericPlaceAlias, placeSourceLocationReference } from './spatial-domain.js';
const MAX_QUERY_CHARACTERS = 8000;
import { normalizeRecallTokenLimit } from '../settings.js';
export const RECENT_CONTINUITY_FLOORS = 4;
export const MAX_LLM_HISTORY_CANDIDATES = 48;
export const MAX_LLM_HISTORY_CHARACTERS = 24000;
export const MAX_LLM_CSE_CANDIDATES = 24;
export const MAX_LLM_CSE_CHARACTERS = 12000;
import { createRecallRanker, rankRecallDocuments, tokenizeRecallText } from './recall-ranking.js';
import { formatChronologyAnchor } from './recall-source.js';
import { rawSourceChunks, summaryCandidateText } from './vector-source.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';
import { finishRecallWork, scheduleRecallWork, sliceRecall, orderRecallRows } from './recall-work.js';

const clean = (value, maximum) => cleanLiteral(String(value ?? '').normalize('NFKC'), maximum);
const compact = value => recallLower(clean(value, 12000)).replace(/[^\p{L}\p{N}]+/gu, '');
const playable = message => {
  if (!message || message.is_system === true || message.is_hidden === true || message.hidden === true || (message.is_user !== true && message.is_user !== false)) return false;
  if (message.is_user === false && isMemoryExcludedMessage(message)) return false;
  const text = message.mes;
  return typeof text === 'string' && Boolean(text.trim());
};
const entityLabels = entity => (entity.entityType === 'person' ? personLabels(entity) : entity.labels ?? [entity.displayName, ...(entity.aliases ?? [])]).map(value => clean(value, 500)).filter(Boolean);
const genericAlias = value => /^(?:\{\{user\}\}|\{\{char\}\}|user|char|player|你|用户|主角)$/iu.test(value);

function boundedRecallBudget(contextSize, { reservedTokens = 0, reservedCharacters = 0 } = {}, { maxTokens, maxCharacters }) {
  const size = Number(contextSize) || 8192;
  const totalCharacters = Math.max(800, Math.min(maxCharacters, Math.floor(size * 0.55)));
  const totalTokens = Math.max(800, Math.min(maxTokens, Math.floor(size * 0.48)));
  return Object.freeze({
    totalCharacters,
    totalTokens,
    characterLimit: Math.max(0, totalCharacters - Math.max(0, Math.floor(Number(reservedCharacters) || 0))),
    tokenLimit: Math.max(0, totalTokens - Math.max(0, Math.floor(Number(reservedTokens) || 0))),
  });
}

export function recallBudget(contextSize = 8192, reserved = {}, recallTokenLimit = 8000) {
  const maxTokens = normalizeRecallTokenLimit(recallTokenLimit);
  return boundedRecallBudget(contextSize, reserved, { maxTokens, maxCharacters: maxTokens * 4 });
}

export function buildRecallQueryFrame({ coreChat = [], assistantTurns = 1, canonicalAssistantByCoreIndex = null } = {}) {
  const chat = Array.isArray(coreChat) ? coreChat : [];
  let latestUser = null;
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    if (playable(chat[index]) && chat[index].is_user === true) { latestUser = { message: chat[index], index }; break; }
  }
  if (!latestUser) return Object.freeze({ messages: Object.freeze([]), latestUserText: '', latestUserCoreIndex: null, assistantTurns: 0 });
  const turnLimit = Number.isSafeInteger(assistantTurns) && assistantTurns > 0 ? assistantTurns : 0;
  let selected = [latestUser];
  if (turnLimit > 0) {
    let assistantCount = 0;
    let precedingAssistantIndex = -1;
    for (let index = latestUser.index - 1; index >= 0; index -= 1) {
      const message = chat[index];
      if (!playable(message) || message.is_user !== false || isConfirmedGenerationPlaceholder(chat, index)) continue;
      assistantCount += 1;
      if (assistantCount > turnLimit) { precedingAssistantIndex = index; break; }
    }
    if (assistantCount > 0) {
      selected = [];
      for (let index = precedingAssistantIndex + 1; index <= latestUser.index; index += 1) {
        const message = chat[index];
        if (playable(message) && !isConfirmedGenerationPlaceholder(chat, index)) selected.push({ message, index });
      }
    }
  }
  const messages = Object.freeze(selected.map(({ message, index }) => Object.freeze({ role: message.is_user ? 'user' : 'assistant', text: clean(!message.is_user && canonicalAssistantByCoreIndex instanceof Map ? canonicalAssistantByCoreIndex.get(index) ?? '' : message.mes, 4000), index })));
  return Object.freeze({
    messages,
    latestUserText: clean(latestUser.message.mes, 4000),
    latestUserCoreIndex: latestUser.index,
    assistantTurns: messages.filter(message => message.role === 'assistant').length,
  });
}

// 楼号沿用酒馆的消息下标，范围和整轮输入共用回执楼数上限。
function requestedFloorIndexes(input) {
  if (!/[#＃第]/u.test(input)) return [];
  const indexes = new Set();
  const text = String(input ?? '').normalize('NFKC').replace(/<[^>]*>|https?:\/\/[^\s,。!、]+/giu, ' ')
    .replace(/第\s*(\d+)(?:\s*[-~–—至到]\s*(\d+))?\s*楼/gu, (_, first, last) => ` #${first}${last ? `-${last}` : ''}楼 `);
  const pattern = /(?<![\w#/.?&=%-])#(\d+)楼?(?:\s*[-~–—至到]\s*#?(\d+)楼?)?(?![\w]|\.\d|\s*[-~–—至到]\s*#?\d)/gu;
  for (const token of text.matchAll(pattern)) {
    const [match, first, last = first] = token;
    const start = Number(first), end = Number(last);
    if (!Number.isSafeInteger(end) || end < start || end - start >= MAX_RECEIPT_FLOORS) continue;
    if (/^#(?:\d{6}|\d{8})$/u.test(match)) continue;
    if (!match.includes('楼') && /(?:颜色|色号|配色|color|background)\s*[:=]?\s*$/iu.test(text.slice(Math.max(0, token.index - 30), token.index))) continue;
    for (let index = start; index <= end && indexes.size < MAX_RECEIPT_FLOORS; index++) indexes.add(index);
    if (indexes.size === MAX_RECEIPT_FLOORS) break;
  }
  return [...indexes];
}

export function buildRecallQueryContext({ coreChat = [], currentUserInput = null, assistantTurns = 1, canonicalAssistantByCoreIndex = null, previousUserText = '' } = {}) {
  const frame = buildRecallQueryFrame({ coreChat, assistantTurns, canonicalAssistantByCoreIndex });
  const beforeLatest = frame.messages.filter(message => message.index !== frame.latestUserCoreIndex);
  const fallback = clean(previousUserText, 4000);
  if (frame.latestUserText && fallback && !beforeLatest.some(message => message.role === 'user' && message.text)) beforeLatest.unshift({ role: 'user', text: fallback });
  const parts = [...beforeLatest, ...frame.messages.filter(message => message.index === frame.latestUserCoreIndex)].map(message => `${message.role === 'user' ? '用户' : 'AI'}：${message.text}`).filter(value => value.length > 3);
  const previousUser = [...beforeLatest].reverse().find(message => message.role === 'user' && message.text);
  const recentAssistant = [...beforeLatest].reverse().find(message => message.role === 'assistant');
  const latestBody = recentAssistant?.text.length === 4000 && canonicalAssistantByCoreIndex?.get(recentAssistant.index);
  const fullText = clean(parts.join('\n'), Number.MAX_SAFE_INTEGER);
  const latestPart = frame.latestUserText ? clean(`用户：${frame.latestUserText}`, MAX_QUERY_CHARACTERS) : '';
  const text = fullText.length <= MAX_QUERY_CHARACTERS || !latestPart ? fullText.slice(0, MAX_QUERY_CHARACTERS)
    : [clean(beforeLatest.map(message => `${message.role === 'user' ? '用户' : 'AI'}：${message.text}`).join('\n'), Math.max(0, MAX_QUERY_CHARACTERS - latestPart.length - 1)), latestPart].filter(Boolean).join(' ');
  return Object.freeze({
    text,
    latestUserText: frame.latestUserText,
    requestedFloorIndexes: Object.freeze(requestedFloorIndexes(currentUserInput ?? coreChat?.[frame.latestUserCoreIndex]?.mes)),
    recentAssistantText: clean(recentAssistant?.text, 4000),
    // 长楼的履行结果常在结尾，仅供同次选材核对，不扩展检索词或另读聊天。
    ...(latestBody?.length > 4000 ? { deadlineBody: clean(latestBody.length > MAX_QUERY_CHARACTERS
      ? latestBody.slice(0, 4000) + '…' + latestBody.slice(-3999) : latestBody, MAX_QUERY_CHARACTERS) } : {}),
    previousUserText: clean(previousUser?.text, 4000),
    backgroundText: clean(beforeLatest.map(message => `${message.role === 'user' ? '用户' : 'AI'}：${message.text}`).join('\n'), MAX_QUERY_CHARACTERS),
    latestUserCoreIndex: frame.latestUserCoreIndex,
    messageCount: beforeLatest.length + (frame.latestUserCoreIndex === null ? 0 : 1),
    assistantTurns: frame.assistantTurns,
  });
}

function item(category, text, priority, { preserveForm = false, ...extra } = {}) {
  const value = preserveForm ? cleanLiteral(text, 2000) : clean(text, 2000);
  return value ? { category, text: value, priority, ...extra } : null;
}

function actionDisplay(value) {
  const prefix = ({
    intended: '行动·意图：',
    attempted: '行动·尝试：',
    completed: '行动·完成：',
    interrupted: '行动·中断：',
    uncertain: '行动·完成状态未知：',
  })[value.completion] ?? '行动·发生状态未知：';
  return `${prefix}${value.action}${value.result ? `；记录结果：${value.result}` : ''}`;
}

function commitmentDisplay(value) {
  if (value.coSpeakerEntityIds) {
    const status = ({ made: '已提出', accepted: '已接受', refused: '已拒绝', uncertain: '成立未定' })[value.status];
    return `共同约定·当时${status}：${value.content}`;
  }
  if (value.status === 'refused') return `历史承诺·当时已拒绝：${value.content}`;
  if (value.status === 'uncertain') return `历史承诺·当时成立未定：${value.content}`;
  if (value.kind === 'plan' && value.status === 'accepted') return `当时共同接受的计划：${value.content}`;
  if (value.kind === 'plan') return `当时计划：${value.content}`;
  if (value.status === 'accepted') return `历史承诺·当时已接受：${value.content}`;
  return `历史承诺·当时已作出：${value.content}`;
}

const sameExactText = (left, right) => {
  const a = cleanLiteral(left, 2000), b = cleanLiteral(right, 2000);
  return Boolean(a && b && a === b);
};

function exactAnchorDisplay(anchor, { standalonePrivate = false } = {}) {
  const reason = cleanLiteral(anchor.whyPreserve, 1000);
  return `${standalonePrivate ? '仅该人物可用的' : ''}原句「${cleanLiteral(anchor.exactText, 2000)}」${reason ? `（${reason}）` : ''}`;
}

const entityNameText = (ids, entityById, includePlaceAliases = true) => [...new Set((ids ?? []).filter(Boolean))]
  .flatMap(id => {
    const entity = entityById.get(id) ?? {};
    return !includePlaceAliases && entity.entityType === 'place' ? [entity.displayName] : entityLabels(entity).filter(label => !genericAlias(label));
  }).join(' ');

// Repeated participants are common within a slice. Keep only the last
// nonempty tuple, in name order. Never carry labels across a yield.
function historySubjects(entityById) {
  let previous;
  const empty = { _entityText: '', _subjectKey: '' };
  return input => {
    const ids = input?.filter(Boolean);
    if (!ids?.length) return empty;
    if (previous && ids.length === previous.ids.length && ids.every((id,i) => id === previous.ids[i])) return previous.fields;
    const fields = { _entityText: entityNameText(ids, entityById), _subjectKey: [...new Set(ids)].sort().join(',') };
    if (ids.length <= 8) previous = { ids, fields };
    return fields;
  };
}

function historyFacts(memory, entityById, subjects) {
  const result = [], anchorAssignments = new Map(), standaloneAnchors = [];
  const isManualRawCopy = (text, owner, fact) => manualRawCopy(memory.exactAnchors, text, owner, fact);
  const copyRef = (fact, text, owner) => {
    const matches = memory.exactAnchors.filter(anchor => !anchor.manual && anchor.exactText === text &&
      (fact.exactAnchorId ? anchor.anchorId === fact.exactAnchorId : owner && (anchor.speakerEntityId === owner || fact.coSpeakerEntityIds?.includes(anchor.speakerEntityId))));
    return matches.length === 1 ? { anchorId: matches[0].anchorId } : {};
  };
  const add = (value, rankText, involvedEntityIds, statusKey = '') => {
    if (!value) return;
    const visibilityKey = value.category === 'private' ? 'private' : ['shared', 'transfer'].includes(value.category) ? 'shared' : 'observable';
    const { _entityText, _subjectKey } = subjects(involvedEntityIds);
    result.push({ ...value, _rankText: rankText, _entityText, _coreText: rankText, _summary: memory.summary, _subjectKey, _visibilityKey: visibilityKey, _statusKey: statusKey, _sourceOrder: result.length });
  };
  const assignAnchor = (fact, anchor) => anchorAssignments.set(fact, [...(anchorAssignments.get(fact) ?? []), anchor]);
  for (const anchor of memory.exactAnchors) {
    if (anchor.manual === true) continue;
    const privateFact = memory.privateCognition.find(fact => sameExactText(fact.content, anchor.exactText) && (!anchor.speakerEntityId || fact.ownerEntityId === anchor.speakerEntityId));
    const transferFact = memory.informationTransfers.find(fact => sameExactText(fact.claimText, anchor.exactText) && (!anchor.speakerEntityId || !fact.fromEntityId || fact.fromEntityId === anchor.speakerEntityId));
    const commitmentFact = memory.commitments.find(fact => (fact.exactAnchorId === anchor.anchorId && (!anchor.speakerEntityId || commitmentSpeakers(fact).includes(anchor.speakerEntityId)))
      || (!fact.exactAnchorId && sameExactText(fact.content, anchor.exactText) && (!anchor.speakerEntityId || commitmentSpeakers(fact).includes(anchor.speakerEntityId))));
    const boundaryFact = privateFact ?? transferFact ?? commitmentFact;
    if (boundaryFact) assignAnchor(boundaryFact, anchor);
    else if (anchor.speakerEntityId) standaloneAnchors.push(anchor);
  }
  const decorate = (text, fact) => {
    const anchors = anchorAssignments.get(fact) ?? [];
    if (!anchors.length || fact.coSpeakerEntityIds && anchors.length === 1 && sameExactText(fact.content, anchors[0].exactText)) return text;
    if (anchors.length === 1 && sameExactText(text, anchors[0].exactText)) return exactAnchorDisplay(anchors[0]);
    return `${text}；${anchors.map(anchor => exactAnchorDisplay(anchor)).join('；')}`;
  };
  for (const anchor of standaloneAnchors) add(item('private', exactAnchorDisplay(anchor, { standalonePrivate: true }), 160, { kind: 'exactAnchor', anchorId: anchor.anchorId, anchorKind: anchor.kind, ownerEntityId: anchor.speakerEntityId, preserveForm: true }), anchor.exactText, [anchor.speakerEntityId]);
  for (const value of memory.commitments) {
    if (isManualRawCopy(value.content, value.speakerEntityId, value)) continue;
    const confirmed = value.status === 'accepted' || value.status === 'refused';
    const isShared = value.coSpeakerEntityIds?.length || value.targetEntityIds.length > 0 && (confirmed
      || value.kind !== 'command' && value.kind !== 'plan' && value.status !== 'uncertain');
    add(item(isShared ? 'shared' : 'private', decorate(commitmentDisplay(value), value), 120, { kind: 'commitment', ...copyRef(value, value.content, value.speakerEntityId), commitmentKind: value.kind, ...(value.coSpeakerEntityIds ? { coSpeakerEntityIds: value.coSpeakerEntityIds } : {}), speakerEntityId: value.speakerEntityId, ownerEntityId: value.speakerEntityId, targetEntityIds: value.targetEntityIds, status: value.status, preserveForm: true }), `${value.content} ${(anchorAssignments.get(value) ?? []).map(anchor => anchor.exactText).join(' ')}`, [...commitmentSpeakers(value), ...value.targetEntityIds], value.status);
  }
  for (const value of memory.openLoops) add(item('objective', `当时未结事项：${value.description}`, 110, { kind: 'openLoop' }), value.description, value.ownerEntityIds);
  const spatialPairs = new Set();
  for (const value of memory.spatialFacts?.positions ?? []) for (const ref of value.sourceRefs ?? []) {
    if (value.placeEntityId && value.status === 'confirmed') spatialPairs.add(`${ref.floorId}|${value.subjectEntityId}|${value.placeEntityId}|present`);
  }
  for (const value of memory.locations) {
    const participants = [...new Set((value.participantEntityIds ?? []).filter(Boolean))];
    const duplicate = value.change === 'present' && value.entityId && participants.length > 0
      && (value.sourceRefs ?? []).some(ref => participants.every(subjectId => spatialPairs.has(`${ref.floorId}|${subjectId}|${value.entityId}|present`)));
    if (!duplicate) add(item('objective', `地点：${value.name}（${value.change}）`, 100, { kind: 'location' }), value.name, [value.entityId, ...value.participantEntityIds], value.change);
  }
  const placeName = id => entityById.get(id)?.displayName ?? '地点未知';
  const sourceTag = ref => `来源楼当时${Number.isSafeInteger(ref.assistantSeq) ? `（AI #${ref.assistantSeq}）` : ''}`;
  for (const value of (memory.spatialFacts?.containments ?? []).filter(value=>value.parentEntityId)) for (const ref of value.sourceRefs ?? []) {
    const child = placeName(value.placeEntityId), parent = placeName(value.parentEntityId);
    const quote = ref.quotedText ? `；原句「${ref.quotedText}」` : '';
    add(item('objective', `${sourceTag(ref)}地点包含：${child} 属于 ${parent}${quote}`, 100, { kind: 'spatialContainment', placeEntityId: value.placeEntityId, parentEntityId: value.parentEntityId, sourceFloorId: ref.floorId, sourceAssistantSeq: ref.assistantSeq }), `${child} ${parent} ${ref.quotedText ?? ''}`, [value.placeEntityId, value.parentEntityId], `${ref.floorId}|containment`);
  }
  for (const value of memory.spatialFacts?.positions ?? []) for (const ref of value.sourceRefs ?? []) {
    const subject = entityName(value.subjectEntityId, entityById), place = value.placeEntityId ? placeName(value.placeEntityId) : null;
    let text;
    if (value.status === 'confirmed') text = `${sourceTag(ref)}位置：${subject}位于${place}`;
    else if (value.status === 'lastSeen') text = `${sourceTag(ref)}最后见到：${subject}在${place}`;
    else text = `${sourceTag(ref)}离开记录：${subject}已离开${place ? `原地点${place}` : '原处'}；去向：未知`;
    if (ref.quotedText) text += `；原句「${ref.quotedText}」`;
    add(item('objective', text, 105, { kind: 'spatialPosition', subjectEntityId: value.subjectEntityId, placeEntityId: value.placeEntityId, sourceFloorId: ref.floorId, sourceAssistantSeq: ref.assistantSeq, status: value.status }), `${subject} ${place ?? ''} ${ref.quotedText ?? ''}`, [value.subjectEntityId, value.placeEntityId], `${ref.floorId}|${value.status}`);
  }
  for (const value of memory.events) add(item('objective', `${value.title}：${value.description}`, 90, { kind: 'event' }), `${value.title} ${value.description}`, [], value.candidateStatus);
  for (const value of memory.actions) add(item('objective', actionDisplay(value), 75, { kind: 'action', actorEntityId: value.actorEntityId, targetEntityIds: value.targetEntityIds, completion: value.completion, preserveForm: true }), `${value.action} ${value.result ?? ''}`, [value.actorEntityId, ...value.targetEntityIds], value.completion);
  for (const value of memory.observations) add(item('objective', value.description, 70, { kind: 'observation', subjectEntityId: value.subjectEntityId }), value.description, [value.subjectEntityId]);
  for (const value of memory.privateCognition) {
    if (isManualRawCopy(value.content, value.ownerEntityId, value)) continue;
    add(item('private', decorate(value.content, value), 85, { kind: value.kind, ...copyRef(value, value.content, value.ownerEntityId), ownerEntityId: value.ownerEntityId, preserveForm: anchorAssignments.has(value) }), `${value.content} ${(anchorAssignments.get(value) ?? []).map(anchor => anchor.exactText).join(' ')}`, [value.ownerEntityId]);
  }
  for (const value of memory.informationTransfers) {
    if (isManualRawCopy(value.claimText, value.fromEntityId, value)) continue;
    const effectiveFromEntityId = value.fromEntityId ?? anchorAssignments.get(value)?.[0]?.speakerEntityId ?? null;
    const rankText = `${value.claimText} ${(anchorAssignments.get(value) ?? []).map(anchor => anchor.exactText).join(' ')}`;
    if (value.toEntityIds.length) add(item('transfer', decorate(value.claimText, value), 85, { kind: value.channel, ...copyRef(value, value.claimText, effectiveFromEntityId), fromEntityId: effectiveFromEntityId, toEntityIds: value.toEntityIds, preserveForm: anchorAssignments.has(value) }), rankText, [effectiveFromEntityId, ...value.toEntityIds]);
    else if (effectiveFromEntityId) add(item('private', decorate(`表达记录未详：${value.claimText}`, value), 75, { kind: value.channel, ...copyRef(value, value.claimText, effectiveFromEntityId), ownerEntityId: effectiveFromEntityId, preserveForm: anchorAssignments.has(value) }), rankText, [effectiveFromEntityId]);
  }
  return result.map(value => ({ ...value, floorId: memory.floorId, floorMemoryId: memory.floorMemoryId, assistantSeq: memory.assistantSeq, sourceAssistantSeqs: memory.sourceAssistantSeqs, _chronology: memory.chronology, _poolGroup: ['commitment', 'openLoop'].includes(value.kind) ? 'continuity' : 'fact' }));
}

function historySummary(memory, rankText = null) {
  const fullText = clean(memory.summary, 12000);
  const text = fullText === memory.summary && fullText.length <= 2000 ? fullText : summaryCandidateText(fullText);
  const truncated = fullText.length > 2000;
  if (!text) return null;
  const involvedEntityIds = (memory.participants ?? []).map(item => item.entityId).filter(Boolean);
  return {
    category: 'narrative', kind: 'summary', text, priority: 130,
    floorId: memory.floorId, floorMemoryId: memory.floorMemoryId, assistantSeq: memory.assistantSeq, sourceAssistantSeqs: memory.sourceAssistantSeqs,
    _rankText: rankText ?? text, _entityText: '', _coreText: text, _summary: text,
    _subjectKey: involvedEntityIds.sort().join(','), _visibilityKey: 'narrative', _statusKey: '', _sourceOrder: -1,
    _chronology: memory.chronology, _poolGroup: 'summary', _summarySource: memory.summarySource, truncated,
  };
}

function* stateCandidates(source, involvedIds, entityById) {
  const allowDynamic = source.coverage.cseCurrent === true;
  const result = [];
  for (const subject of source.currentState) {
    if (!involvedIds.has(subject.subjectEntityId)) continue;
    const entity = entityById.get(subject.subjectEntityId);
    if (!entity) continue;
    const layers = allowDynamic ? ['core', 'adaptive', 'situational'] : ['core'];
    for (const layer of layers) for (const value of subject[layer] ?? []) {
      if (result.length % 64 === 0) yield;
      const visibility = ['private', 'observable', 'expressed', 'shared', 'authorial'].includes(value.visibility) ? value.visibility : 'private';
      result.push({
        stateId: value.stateId ?? null,
        category: visibility === 'private' ? 'privateState' : visibility === 'authorial' ? 'authorialState' : visibility === 'expressed' || visibility === 'shared' ? 'sharedState' : 'objectiveState',
        subjectEntityId: subject.subjectEntityId,
        subject: entity.displayName,
        layer,
        towardEntityId: value.towardEntityId,
        toward: entityById.get(value.towardEntityId)?.displayName ?? null,
        text: value.text,
        ...cseQuantificationFields(value, layer),
        reason: value.reason,
        visibility,
        ...(value.origin !== undefined ? { origin: value.origin } : {}),
        sourceFloorId: value.sourceFloorId ?? null,
        sourceDeltaId: value.sourceDeltaId ?? null,
        sourceAssistantSeq: value.sourceAssistantSeq,
        priority: layer === 'core' ? 150 : layer === 'adaptive' ? 115 : 95,
        _rankText: `${value.text} ${value.reason}`,
        _entityText: entityNameText([subject.subjectEntityId, value.towardEntityId], entityById),
        _coreText: value.text,
        _subjectKey: subject.subjectEntityId,
        _visibilityKey: visibility,
        _statusKey: '',
      });
    }
  }
  return result;
}

function* cseChangeCandidates(source, involvedIds, entityById) {
  const actionText = { add: '新增', remove: '移除', update: '更新', refine: '调整' };
  const result = [];
  // Keep one exact directed name tuple per subject for this pass only.
  const names = source.cseChanges?.length >= 512 && sliceRecall(source) ? new Map() : null;
  let remaining = 128 * 1024;
  for (const [index, value] of (source.cseChanges ?? []).entries()) {
    if (index % 64 === 0) yield;
    const towardIds = [value.before?.towardEntityId, value.after?.towardEntityId].filter(Boolean);
    if (!involvedIds.has(value.subjectEntityId) && !towardIds.some(id => involvedIds.has(id))) continue;
    const subject = entityById.get(value.subjectEntityId);
    if (!subject || !['core', 'adaptive', 'situational'].includes(value.layer) || !['add', 'remove', 'update', 'refine'].includes(value.action)) continue;
    const beforeText = value.before?.text ?? '';
    const afterText = value.after?.text ?? '';
    const prior = names?.get(value.subjectEntityId);
    const beforeId = value.before?.towardEntityId, afterId = value.after?.towardEntityId;
    let entityText;
    if (prior && prior.beforeId === beforeId && prior.afterId === afterId) entityText = prior.entityText;
    else {
      entityText = entityNameText([value.subjectEntityId, ...towardIds], entityById);
      if (names && names.size < 1024 && entityText.length <= remaining) {
        remaining -= entityText.length;
        names.set(value.subjectEntityId, { beforeId, afterId, entityText });
      }
    }
    result.push({
      ...value,
      category: 'cseChange',
      subject: subject.displayName,
      before: value.before ? { ...value.before, toward: entityById.get(value.before.towardEntityId)?.displayName ?? null } : null,
      after: value.after ? { ...value.after, toward: entityById.get(value.after.towardEntityId)?.displayName ?? null } : null,
      priority: value.layer === 'core' ? 145 : value.layer === 'adaptive' ? 110 : 90,
      _rankText: `${actionText[value.action]} ${beforeText} ${afterText} ${value.before?.reason ?? ''} ${value.after?.reason ?? ''}`,
      _entityText: entityText,
      _coreText: `${value.action}|${beforeText}|${afterText}`,
      _subjectKey: value.subjectEntityId,
      _visibilityKey: `${value.before?.visibility ?? ''}>${value.after?.visibility ?? ''}`,
      _statusKey: `${value.deltaId}|${value.layer}|${value.action}`,
      _recallCseKind: 'change',
    });
  }
  return result;
}

const entityName = (id, entityById) => entityById.get(id)?.displayName ?? '未知人物';

export const LEGACY_CSE_RECALL_KNOWLEDGE_BOUNDARY = '以下都是作者侧资料，不等于人物共享记忆：private 只属于标明主体；authorial 仅作作者塑造参考。observable、expressed、shared 不证明所有人物知情，分别以正文证实的实际观察、接收和共同知情范围为限。需要区分表达者、接收者或共同知情范围时，只保留有依据的归属；不得补出无依据受众，不确定时不扩大范围。toward 只标态度对象，不标信息接收者或知情者。';
export const CSE_RECALL_KNOWLEDGE_BOUNDARY = `${RECALL_KNOWLEDGE_GUIDANCE}人物状态记录：主体、态度对象、可见性。`;
export const CSE_RECALL_STATE_TIMING = '情境依来源时点，已变部分从后文，余项保留，人工修订优先。';
const recallVisibility = value => ({ private: '私密', observable: '可观察', expressed: '已表达', shared: '已共享', authorial: '作者设定' })[value] ?? value;
const cseLayerLabels = { core: '核心', adaptive: '长期倾向', situational: '已保存场景快照' };
const cseOriginLabel = value => ({ baseline: '初始设定', manual: '人工修订' })[value.origin];
const cseSource = (value, fallback = null) => Number.isSafeInteger(value.sourceAssistantSeq) ? `，来源 AI #${value.sourceAssistantSeq}`
  : Number.isSafeInteger(fallback) ? `，来源 AI #${fallback}` : '';

function formatSavedCseState(value, timeDependencies, legacyStateLabels, storyline = false) {
  if (value._timeDependency) timeDependencies?.corrections.push(value._timeDependency);
  const target = value.toward ? `，态度对象：${value.toward}` : '';
  const source = cseSource(value);
  const layer = cseLayerLabels[value.layer] ?? value.layer;
  const origin = cseOriginLabel(value);
  let label = origin ? `[${origin}·${layer}] ` : `[${layer}] `;
  // 无重绘计划的旧回执需按曾发送的逐行文本替换人工修订。
  if (legacyStateLabels) label = value.layer === 'situational' ? '[已保存场景快照] ' : storyline ? '[当前] ' : '';
  return `- ${value._timeCorrection ? '[时间校正] ' : ''}${label}主体：${value.subject} / ${value.layer}${target} / 可见性：${recallVisibility(value.visibility)}：${value.text}${formatCseQuantification(value, value.layer)}（依据：${value.reason}${source}）`;
}

function formatCseStateSide(value, { currentEquivalent = false, priorAssistantSeq = null, layer, storyline = false, timelineAssistantSeq = null, legacyStateLabels = false }) {
  if (!value) return '无';
  const target = value.toward ? `，态度对象：${value.toward}` : '';
  const source = cseSource(value, legacyStateLabels && storyline ? timelineAssistantSeq : null);
  const origin = !legacyStateLabels && cseOriginLabel(value);
  const basis = `依据：${value.reason || '未提供'}${source}${origin ? `，${origin}` : ''}`;
  const prefix = `可见性：${recallVisibility(value.visibility)}${target}：`;
  if (currentEquivalent) {
    const reference = legacyStateLabels ? (storyline ? '本线当前快照' : '该人物当前快照') : '已保存状态';
    return `${prefix}正文与${reference}相同（${basis}）`;
  }
  if (Number.isSafeInteger(priorAssistantSeq)) return `${prefix}正文相同，完整正文见 AI #${priorAssistantSeq} 上述“之后”状态（本条${basis}）`;
  return `${prefix}${value.text}${formatCseQuantification(value, layer)}（${basis}）`;
}
const materialScopeLine = coverage => Number.isSafeInteger(coverage?.stableThroughAssistantSeq) && coverage.stableThroughAssistantSeq > 0
  ? `本轮资料范围：已稳定到 AI #${coverage.stableThroughAssistantSeq}。` : '';

const historicalPlaceSourceSeq = value => ['placeScene', 'placeDescription', 'spatialRelation'].includes(value.kind) && Number.isSafeInteger(value.sourceAssistantSeq) ? value.sourceAssistantSeq : null;

function historyExpressionBoundary(value, entityById, includeContent = false) {
  const name = id => id ? entityName(id, entityById) : '来源不明';
  const names = ids => [...new Set((ids ?? []).filter(Boolean))].map(name).join('、') || '未列明';
  if (value.category === 'transfer') {
    const reception = value.kind === 'overheard' ? '旁听者' : '接收者';
    const boundary = value.kind === 'discovered' ? `亲见或发现者：${names(value.toEntityIds)}`
      : `表达者：${name(value.fromEntityId)}；${reception}：${names(value.toEntityIds)}；渠道：${value.kind}`;
    return includeContent ? `${boundary}；内容：${value.text}` : boundary;
  }
  if (value.coSpeakerEntityIds) {
    const speakers = commitmentSpeakers(value);
    const otherTargets = value.targetEntityIds.filter(id => !speakers.includes(id));
    const confirmed = value.status === 'accepted' || value.status === 'refused';
    const target = otherTargets.length ? `；${confirmed ? '接收者' : '约定对象（未确认收到）'}：${names(otherTargets)}` : '';
    const boundary = `共同提出者：${names(speakers)}${target}`;
    return includeContent ? `${boundary}。内容：${value.text}` : boundary;
  }
  const target = names(value.targetEntityIds);
  const unconfirmed = value.kind === 'commitment' && (value.status === 'made' || value.status === 'pending');
  const reception = unconfirmed ? `承诺对象：${target}（未确认是否收到）` : `接收者：${target}`;
  const boundary = `表达者：${name(value.speakerEntityId)}。${reception}`;
  return includeContent ? `${boundary}。内容：${value.text}` : boundary;
}

// 向量原文常按重叠窗口分片。同一来源的交叠部分只在正文注入呈现一次，
// 每条选中材料仍保留完整原文及来源指纹，刷新时也从原选材重算。
function formatOverlappingRawFragments(items, previous) {
  const prefix = '[历史原文；时间未标注] ';
  return items.map(item => {
    const witness = item.rawWitness;
    if (!witness || item.placeCorrectionEligible || typeof item.text !== 'string' || !item.text.startsWith(prefix)) return item;
    const text = item.text.slice(prefix.length);
    let start = 0, end = text.length;
    for (const other of previous) {
      const source = other.witness;
      if (source.floorId !== witness.floorId || source.floorMemoryId !== witness.floorMemoryId || source.fingerprint !== witness.fingerprint) continue;
      const left = Math.max(witness.offset, source.offset), right = Math.min(witness.offset + witness.length, source.offset + source.length);
      const overlap = right - left;
      if (overlap <= 0) continue;
      // 清洗可能收缩空格等字符，按实际前后缀核实原窗口交叠；不比较近义文字。
      const loss = Math.max(0, witness.length - text.length) + Math.max(0, source.length - other.text.length);
      const minimum = overlap - loss;
      if (minimum <= 0) continue;
      const atStart = left === witness.offset && right === source.offset + source.length;
      const atEnd = right === witness.offset + witness.length && left === source.offset;
      for (let length = Math.min(overlap, text.length, other.text.length); length >= minimum; length -= 1) {
        if (atStart && text.slice(0, length) === other.text.slice(-length)) { start = Math.max(start, length); break; }
        if (atEnd && text.slice(-length) === other.text.slice(0, length)) { end = Math.min(end, text.length - length); break; }
      }
    }
    previous.push({ witness, text });
    if (start >= end || start === 0 && end === text.length) return item;
    return { ...item, text: `${prefix}${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}` };
  });
}

function formatStorylineInjection({ coverage, floors, states, cseChanges, entityById, storylines, timeDependencies, legacyStateLabels }) {
  const scopeLine = materialScopeLine(coverage);
  const stateTiming = !legacyStateLabels && (states.length || cseChanges.length);
  const lines = [
    '<qqj_recalled_context>',
    '本轮选中的历史资料与人物状态：',
    stateTiming ? RECALL_KNOWLEDGE_GUIDANCE : CSE_RECALL_KNOWLEDGE_BOUNDARY,
    ...(scopeLine ? [scopeLine] : []),
    stateTiming ? CSE_RECALL_STATE_TIMING : '各组按来源、邻近、主题或当前输入匹配。',
  ];
  const floorsByLine = new Map();
  for (const floor of floors) for (const value of floor.items) {
    if (!value.storylineId) continue;
    const lineFloors = floorsByLine.get(value.storylineId) ?? new Map();
    const historicalSeq = historicalPlaceSourceSeq(value), sourceSeq = historicalSeq ?? floor.assistantSeq;
    const group = lineFloors.get(sourceSeq) ?? { items: [], chronology: [] };
    if (historicalSeq === null && !group.chronology.length) group.chronology = floor.chronology ?? [];
    group.items.push(value);
    lineFloors.set(sourceSeq, group);
    floorsByLine.set(value.storylineId, lineFloors);
  }
  const historyText = value => {
    const relation = value.relationEvidence === 'nearby' ? '邻近背景：'
      : value.relationEvidence === 'topic' ? '同人物与主题：'
        : value.relationEvidence === 'source' ? '来源关联：' : '';
    if (value.kind === 'manualArtifact') {
      return formatManualArtifact(value, entityById);
    }
    if (value.category === 'narrative') return `[叙事回顾] ${relation}${value.text}`;
    if (value.category === 'private') return `${relation}[私有资料；知情：${entityName(value.ownerEntityId, entityById)}] ${value.text}`;
    if (value.category === 'transfer' || value.category === 'shared') {
      return `${relation}${historyExpressionBoundary(value, entityById, true)}`;
    }
    if (value.kind === 'action') {
      const actor = entityName(value.actorEntityId, entityById);
      const targets = (value.targetEntityIds ?? []).map(id => entityName(id, entityById)).join('、');
      return `（主体：${actor}${targets ? `；对象：${targets}` : ''}）：${relation}${value.text}`;
    }
    return `${relation}${value.text}`;
  };
  const stateSide = (value, currentEquivalent, timelineAssistantSeq, priorAssistantSeq, layer) => formatCseStateSide(value,
    { currentEquivalent, priorAssistantSeq, layer, storyline: true, timelineAssistantSeq, legacyStateLabels });
  const previousRawFragments = [];
  for (const storyline of storylines) {
    lines.push('', `[剧情线 ${storyline.storylineId}｜${storyline.title}]`);
    const lineFloors = floorsByLine.get(storyline.storylineId) ?? new Map();
    const lineStates = states.filter(value => value.storylineId === storyline.storylineId);
    const lineChanges = cseChanges.filter(value => value.storylineId === storyline.storylineId)
      .sort((a, b) => a.assistantSeq - b.assistantSeq || String(a.deltaId ?? '').localeCompare(String(b.deltaId ?? '')));
    const renderedAfters = [];
    const action = { add: '新增', remove: '移除', update: '更新', refine: '调整' };
    const timelineSeqs = [...new Set([...lineFloors.keys(), ...lineChanges.map(value => value.assistantSeq)])].sort((a, b) => a - b);
    for (const assistantSeq of timelineSeqs) {
      const floor = lineFloors.get(assistantSeq);
      if (storyline.storylineId === 'requested') {
        // 合并稿和最后一个成员的原文共用内部序号，各自保留千结的来源楼号。
        let previousLabel;
        for (const item of formatOverlappingRawFragments(floor.items, previousRawFragments)) {
          if (item.requestedFloorLabel !== previousLabel) {
            const time = item.rawWitness ? '' : formatChronologyAnchor(floor.chronology);
            lines.push(`[来源 ${item.requestedFloorLabel}${time ? `｜${time}` : ''}]`);
            previousLabel = item.requestedFloorLabel;
          }
          lines.push(`- [旧事] ${historyText(item)}`);
        }
        continue;
      }
      const time = floor?.items.some(value => value.rawWitness) ? '' : formatChronologyAnchor(floor?.chronology ?? []);
      lines.push(`[来源 AI #${assistantSeq}${time ? `（${time}）` : ''}]`);
      if (floor) formatOverlappingRawFragments(floor.items, previousRawFragments).forEach(value => lines.push(`- [旧事] ${historyText(value)}`));
      for (const value of lineChanges.filter(item => item.assistantSeq === assistantSeq)) {
        const priorAfter = value.before && renderedAfters.find(item => item.subjectEntityId === value.subjectEntityId
          && item.layer === value.layer && sameStateBody(item.state, value.before));
        const priorSameBodyAfter = value.after && renderedAfters.find(item => item.subjectEntityId === value.subjectEntityId
          && item.layer === value.layer && sameStateBody(item.state, value.after));
        const currentEquivalent = value.after && lineStates.some(state => state.subjectEntityId === value.subjectEntityId && state.layer === value.layer && sameStateBody(state, value.after));
        if (value.origin === 'manual') {
          const prefix = manualCseChangePrefix(value) ?? `- [变化] 主体：${value.subject} / ${value.layer}：人工校准。`;
          lines.push(value.action === 'remove' ? prefix
            : `${prefix}${stateSide(value.after, currentEquivalent, assistantSeq, priorSameBodyAfter?.assistantSeq, value.layer)}。`);
          continue;
        }
        lines.push(`- [变化] 主体：${value.subject} / ${value.layer}：当时${action[value.action] ?? '变化'}；之前 ${stateSide(value.before, false, assistantSeq, priorAfter?.assistantSeq, value.layer)}；之后 ${stateSide(value.after, currentEquivalent, assistantSeq, priorSameBodyAfter?.assistantSeq, value.layer)}。`);
        if (value.after && !currentEquivalent && !priorSameBodyAfter) renderedAfters.push({ subjectEntityId: value.subjectEntityId, layer: value.layer, state: value.after, assistantSeq });
      }
    }
    if (lineStates.length) lines.push('[已保存人物状态依据]');
    for (const value of lineStates) lines.push(formatSavedCseState(value, timeDependencies, legacyStateLabels, true));
  }
  if (!coverage.memoryComplete || !coverage.cseCurrent) {
    const missing = coverage.missingAssistantSeq.length ? coverage.missingAssistantSeq.join('、') : '无';
    const stateNote = coverage.cseCurrent ? '已保存的人物状态按现存楼独立汇总。' : '当前没有可用的人物状态。';
    lines.push('', `[覆盖说明] FloorMemory ${coverage.rememberedAiFloors}/${coverage.stableAiFloors}，缺失 AI #${missing}；CSE 已保存到 AI #${coverage.cseThroughAssistantSeq || 0}。${stateNote}`);
  }
  lines.push('</qqj_recalled_context>');
  return lines.join('\n');
}

function formatManualArtifact(value, entityById) {
  const boundary = manualKnowledgeBoundary(value, entityById).text;
  const text = `原文载体「${value.carrier}」（${boundary}）：\n${value.exactText}`;
  // 按完整块标明长度，原文内的换行和协议式标题仍只是原文。
  return `[人工原文｜${text.length}字符]\n${text}`;
}

export function groupRecallPlaces(places = []) {
  const groups = new Map();
  for (const [index, place] of places.entries()) {
    const key = typeof place.placeEntityId === 'string' && place.placeEntityId ? place.placeEntityId : `unidentified:${index}`;
    const group = groups.get(key) ?? [];
    group.push(place); groups.set(key, group);
  }
  return [...groups.values()];
}

export function placeRecallText(places, deduplicate = true) {
  const first = places[0]?.text ?? '', colon = first.indexOf('：');
  const prefix = colon >= 0 ? first.slice(0, colon + 1) : '';
  const sharedPrefix = prefix && places.every(place => place.text.startsWith(prefix)) ? prefix : '';
  const clause = text => text.trim().replace(/[，,；;。.]+$/u, '').trim();
  const entries = places.map(place => ({ place, text: sharedPrefix ? place.text.slice(sharedPrefix.length) : place.text,
    sourceKey: place.kind === 'placeFoundation' && place.manual !== true && !place.manualArtifact && place.source?.manual !== true && place.source?.kind !== 'manual'
      && place.placeEntityId && place.source?.kind && typeof place.source.quote === 'string' && place.source.quote.trim()
      ? JSON.stringify([place.placeEntityId, place.source]) : null }));
  const sections = new Map();
  for (const [index, entry] of entries.entries()) {
    const { place, text, sourceKey } = entry;
    if (deduplicate && sourceKey && entries.some((other, otherIndex) => other !== entry && other.sourceKey === sourceKey
      && (clause(other.text).length > clause(text).length || otherIndex < index && clause(other.text) === clause(text))
      && other.text.split(/[，,；;。\n]/u).some(part => clause(part) === clause(text)))) continue;
    const label = place.kind === 'manualPlace' ? '当前人工资料' : place.source?.kind === 'worldbook'
      ? `世界书设定：${place.source.locator}` : place.source?.kind === 'characterCard' ? '角色卡设定' : '已存正文地点资料';
    const texts = sections.get(label) ?? [];
    texts.push(text);
    sections.set(label, texts);
  }
  return sharedPrefix + [...sections].map(([label, texts]) => `${texts.join('；')}（${label}）`).join('；');
}

export function placeRecallBlocks(places = [], legacy = false, grouped = !legacy, deduplicate = true) {
 if(grouped)return places.length?['[地点资料]\n'+groupRecallPlaces(places).map(group=>`- ${placeRecallText(group, deduplicate)}`).join('\n')]:[];
 const blocks=[],manual=places.filter(value=>value.kind!=='placeFoundation').map(value=>`- ${value.text}`).join('\n');
 if(manual)blocks.push(`${legacy ? '[人工校准的当前地点事实（优先于旧地点记录，未赋予人物知识）]' : '[当前人工地点事实]'}\n${manual}`);
 const base=places.filter(value=>value.kind==='placeFoundation').map(value=>`- ${value.text}（${value.source?.kind==='worldbook'?`世界书设定：${value.source.locator}`:'已存正文地点资料'}）`).join('\n');
 if(base)blocks.push(`${legacy ? '[地点基础资料（场所条件与归属，不代表人物在场或知情）]' : '[地点基础资料]'}\n${base}`);
 return blocks;
}

const withoutQuantification = value => {
  if (!value) return value;
  const { quantification, ...rest } = value;
  return rest;
};

export function formatRecallInjection(input) {
  const corrections = input.timeProjection?.corrections ?? {};
  const states = input.states.map(state => {
    const correction = state.origin === 'manual' ? null : corrections[`${state.stateId}|${state.subjectEntityId}|${state.sourceFloorId}`];
    return correction ? { ...withoutQuantification(state), text: correction.text, _timeCorrection: true, _timeDependency: { key: `${state.stateId}|${state.subjectEntityId}|${state.sourceFloorId}`, itemId: correction.itemId, text: correction.text, sourceSignature: correction.sourceSignature ?? null } } : state;
  });
  const timeDependencies = input.timeDependencies ?? { corrections: [], reminders: [] };
  let base = formatBaseRecallInjection({ ...input, states, timeDependencies });
  const quantified = states.some(value => formatCseQuantification(value, value.layer))
    || (input.cseChanges ?? []).some(value => [value.before, value.after].some(item => formatCseQuantification(item, value.layer)));
  if (quantified && base) {
    const boundary = input.legacyStateLabels ? CSE_RECALL_KNOWLEDGE_BOUNDARY : RECALL_KNOWLEDGE_GUIDANCE;
    base = base.replace(boundary, `${boundary}\n${CSE_QUANTIFICATION_GUIDANCE}`);
  }
  for (const block of placeRecallBlocks(input.manualPlaces ?? [], false, input.groupPlaces !== false, input.deduplicatePlaces !== false)) base = base ? base.replace('</qqj_recalled_context>', `${block}\n</qqj_recalled_context>`) : `<qqj_recalled_context>\n${block}\n</qqj_recalled_context>`;
  const correctedIds = new Set(timeDependencies.corrections.map(value => value.itemId));
  const reminders = (input.timeReminders ?? []).filter(value => !correctedIds.has(value.itemId));
  const references = Array.isArray(input.locationReferences) ? input.locationReferences : [];
  const referenceBlock = references.length ? ['[原消息地点标注]',
    ...references.map(value => `- ${value.sourceFloorId ? `旧楼 AI #${value.assistantSeq ?? '?'}：` : `原消息${Number.isSafeInteger(value.hostLocator?.messageIndex) ? `第 ${value.hostLocator.messageIndex + 1} 楼` : ''}：`}${value.text}`)].join('\n') : '';
  if (!reminders.length && !referenceBlock) return base;
  input.timeDependencies?.reminders.push(...reminders.map(item => ({ itemId: item.itemId, text: item.text, sourceSignature: item.sourceSignature ?? null,
    ...(item.qianshiRef ? { qianshiRef: { ...item.qianshiRef } } : {}), ...(item.linkedDeadline ? { linkedDeadline: true } : {}),
    ...(item.linkedSchedule ? { linkedSchedule: item.linkedSchedule } : {}) })));
  const blocks = [referenceBlock, reminders.length ? ['[时间参考]', ...reminders.map(item => `- ${item.text}`)].join('\n') : ''].filter(Boolean).join('\n');
  if (base) return base.replace('</qqj_recalled_context>', `${blocks}\n</qqj_recalled_context>`);
  return referenceBlock
    ? `<qqj_recalled_context>\n本轮选中的历史资料与人物状态：\n${CSE_RECALL_KNOWLEDGE_BOUNDARY}\n${blocks}\n</qqj_recalled_context>`
    : `<qqj_recalled_context>\n${blocks}\n</qqj_recalled_context>`;
}

function formatBaseRecallInjection({ coverage, floors, states, cseChanges = [], entityById, storylines = [], timeDependencies, legacyStateLabels = false }) {
  if (!floors.length && !states.length && !cseChanges.length) return '';
  if (storylines.length) return formatStorylineInjection({ coverage, floors, states, cseChanges, entityById, storylines, timeDependencies, legacyStateLabels });
  const scopeLine = materialScopeLine(coverage);
  const stateTiming = !legacyStateLabels && (states.length || cseChanges.length);
  const lines = [
    '<qqj_recalled_context>',
    '本轮选中的历史资料与人物状态：',
    stateTiming ? RECALL_KNOWLEDGE_GUIDANCE : CSE_RECALL_KNOWLEDGE_BOUNDARY,
    ...(scopeLine ? [scopeLine] : []),
    ...(stateTiming ? [CSE_RECALL_STATE_TIMING] : []),
  ];
  const previousRawFragments = [];
  const renderFloors = (selectedFloors, heading) => {
    if (!selectedFloors.length) return;
    lines.push('', heading);
    const narrative = [], objective = [], shared = [], privateByOwner = new Map();
    for (const floor of selectedFloors) for (const value of formatOverlappingRawFragments(floor.items, previousRawFragments)) {
      const sourceSeq = historicalPlaceSourceSeq(value);
      const time = value.rawWitness || sourceSeq !== null ? '' : formatChronologyAnchor(floor.chronology);
      const prefix = `AI #${sourceSeq ?? floor.assistantSeq}${time ? `（${time}）` : ''}`;
      const relation = value.relationEvidence === 'nearby' ? '邻近背景：'
        : value.relationEvidence === 'topic' ? '同人物与主题：'
          : value.relationEvidence === 'source' ? '来源关联：' : '';
      if (value.kind === 'manualArtifact') {
        objective.push(`${prefix}：${formatManualArtifact(value, entityById)}`);
      }
      else if (value.category === 'narrative') narrative.push(`${prefix}：${relation}${value.text}`);
      else if (value.category === 'private') {
        const owner = entityName(value.ownerEntityId, entityById);
        privateByOwner.set(owner, [...(privateByOwner.get(owner) ?? []), `${prefix}：${relation}${value.text}`]);
      } else if (value.category === 'transfer' || value.category === 'shared') {
        shared.push(`${prefix}：${relation}${historyExpressionBoundary(value, entityById, true)}`);
      } else if (value.kind === 'action') {
        const actor = entityName(value.actorEntityId, entityById);
        const targets = (value.targetEntityIds ?? []).map(id => entityName(id, entityById)).join('、');
        objective.push(`${prefix}（主体：${actor}${targets ? `；对象：${targets}` : ''}）：${relation}${value.text}`);
      } else objective.push(`${prefix}：${relation}${value.text}`);
    }
    if (narrative.length) {
      lines.push('[叙事回顾]');
      narrative.forEach(value => lines.push(`- ${value}`));
    }
    if (objective.length) { lines.push('[客观相关旧事]'); objective.forEach(value => lines.push(`- ${value}`)); }
    for (const [owner, values] of privateByOwner) { lines.push(`[私有资料；知情：${owner}]`); values.forEach(value => lines.push(`- ${value}`)); }
    if (shared.length) { lines.push('[已表达信息及接收范围]'); shared.forEach(value => lines.push(`- ${value}`)); }
  };
  const recentFloors = floors.filter(floor => floor.items.some(value => value.recallSection === 'recent'));
  const distantFloors = floors.filter(floor => floor.items.some(value => value.recallSection !== 'recent'));
  renderFloors(recentFloors, '[近期剧情接续摘要]');
  renderFloors(distantFloors, '[远期相关旧事]');
  if (states.length) {
    lines.push('', '[已保存人物状态依据]');
    for (const value of states) lines.push(formatSavedCseState(value, timeDependencies, legacyStateLabels));
  }
  if (cseChanges.length) {
    const stateSide = (value, currentEquivalent, priorAssistantSeq, layer) => formatCseStateSide(value,
      { currentEquivalent, priorAssistantSeq, layer, legacyStateLabels });
    const action = { add: '新增', remove: '移除', update: '更新', refine: '调整' };
    const renderedAfters = [];
    lines.push('', '[人物状态历史变化]');
    for (const value of cseChanges) {
      const priorAfter = value.before && renderedAfters.find(item => item.storylineId === value.storylineId
        && item.subjectEntityId === value.subjectEntityId && item.layer === value.layer && sameStateBody(item.state, value.before));
      const priorSameBodyAfter = value.after && renderedAfters.find(item => item.storylineId === value.storylineId
        && item.subjectEntityId === value.subjectEntityId && item.layer === value.layer && sameStateBody(item.state, value.after));
      const currentEquivalent = value.after && states.some(state => state.subjectEntityId === value.subjectEntityId && state.layer === value.layer && sameStateBody(state, value.after));
      if (value.origin === 'manual') {
        lines.push(value.action === 'remove' ? `- 主体：${value.subject} / ${value.layer} / 来源 AI #${value.assistantSeq}：人工移除或清空。`
          : `- 主体：${value.subject} / ${value.layer} / 来源 AI #${value.assistantSeq}：人工${action[value.action] ?? '校准'}。${stateSide(value.after, currentEquivalent, priorSameBodyAfter?.assistantSeq, value.layer)}。`);
        continue;
      }
      lines.push(`- 主体：${value.subject} / ${value.layer} / 来源 AI #${value.assistantSeq}：当时${action[value.action] ?? '变化'}；之前 ${stateSide(value.before, false, priorAfter?.assistantSeq, value.layer)}；之后 ${stateSide(value.after, currentEquivalent, priorSameBodyAfter?.assistantSeq, value.layer)}。`);
      if (value.after && !currentEquivalent && !priorSameBodyAfter) renderedAfters.push({ storylineId: value.storylineId, subjectEntityId: value.subjectEntityId, layer: value.layer, state: value.after, assistantSeq: value.assistantSeq });
    }
  }
  if (!coverage.memoryComplete || !coverage.cseCurrent) {
    const missing = coverage.missingAssistantSeq.length ? coverage.missingAssistantSeq.join('、') : '无';
    const stateNote = coverage.cseCurrent ? '已保存的人物状态按现存楼独立汇总。' : '当前没有可用的人物状态。';
    lines.push('', `[覆盖说明] FloorMemory ${coverage.rememberedAiFloors}/${coverage.stableAiFloors}，缺失 AI #${missing}；CSE 已保存到 AI #${coverage.cseThroughAssistantSeq || 0}。${stateNote}`);
  }
  lines.push('</qqj_recalled_context>');
  return lines.join('\n');
}

// The .7/.2/.1 branch blend follows the STBME shared-ranking.js starting point
// (AGPL-3.0, commit 593b061b29b2ecc8153b7346df985a6d229a4973).
function recallQueries(queryContext, fallbackText, people = null) {
  const definitions = [
    { key: 'latestUser', text: clean(queryContext?.latestUserText, 4000) || fallbackText, weight: 0.7 },
    { key: 'recentAssistant', text: clean(queryContext?.recentAssistantText, 4000), weight: 0.2 },
    { key: 'previousUser', text: clean(queryContext?.previousUserText, 4000), weight: 0.1 },
  ].filter(value => value.text);
  const weightTotal = definitions.reduce((sum, value) => sum + value.weight, 0) || 1;
  return definitions.map(value => ({ ...value, normalizedWeight: value.weight / weightTotal, ...(people ? { personIds: people.mentions(value.text) } : {}) }));
}

function scoreCandidates(...args) {
  return finishRecallWork(scoreSteps(...args));
}

function* scoreSteps(candidates, queries, { summaryAssist = false, keepUnmatched = false, rank = createRecallRanker() } = {}) {
  if (!candidates.length) return [];
  const results = [];
  for (const field of summaryAssist ? ['text', 'entity', 'summary'] : ['text', 'entity']) {
    const key = field === 'entity' ? '_entityText' : field === 'summary' ? '_summary' : '_rankText';
    const documents = candidates.map((value, id) => ({ id, text: value[key] }));
    if (rank.branches) results.push(yield* rank.branches({ documents, queries }, field));
    else results.push(rank.steps ? yield* rank.steps({ documents, queries }, field) : rank({ documents, queries }, field));
  }
  const [ranked, entityRanked, summaries = []] = results;
  const columns = rank.branches && queries.map(({ key }) => [
    ranked.get(String(key)), entityRanked.get(String(key)), summaryAssist ? summaries.get(String(key)) : null,
  ]);
  const scored = [];
  for (const [index, value] of candidates.entries()) {
    if (index % 128 === 0) yield;

    const branchScores = {}, entityBranchScores = {}, summaryScores = {};
    let score = 0, summaryScore = 0;
    for (let branch = 0; branch < queries.length; branch++) {
      const query = queries[branch];
      const contentScore = (columns ? columns[branch][0]?.[index] : ranked[index].branchScores[query.key]) ?? 0;
      const entityScore = (columns ? columns[branch][1]?.[index] : entityRanked[index].branchScores[query.key]) ?? 0;
      const branchScore = Math.min(1, contentScore + entityScore * 0.15);
      branchScores[query.key] = branchScore;
      entityBranchScores[query.key] = entityScore;
      score += branchScore * query.normalizedWeight;
      const auxiliary = (columns ? columns[branch][2]?.[index] : summaries[index]?.branchScores?.[query.key]) ?? 0;
      summaryScores[query.key] = auxiliary;
      summaryScore += auxiliary * query.normalizedWeight;
    }
    // 楼层摘要只辅助已匹配事实的排序，不能把同楼其他未匹配事实变为注入材料。
    const finalScore = score > 0 ? score * (summaryAssist ? 1 + summaryScore * 0.12 : 1) : 0;
    if (keepUnmatched || finalScore > 0) scored.push({ ...value, score: finalScore, _summaryScore: summaryScore, branchScores: Object.freeze(branchScores), entityBranchScores: Object.freeze(entityBranchScores), summaryScores: Object.freeze(summaryScores) });
  }
  return scored;
}

const timeUrgencyBoost = value => value?.alwaysRemind === true ? 0.12
  : value?.withinWeek ? 0.015
  : ['cycle', 'deadline', 'annual'].includes(value?.type) && Number.isFinite(value.distance) && Math.abs(value.distance) <= 7
    ? 0.12 * (1 - Math.abs(value.distance) / 8) : 0;

function rankedTimeReminders(source, queryContext, query, entityById, memo) {
  const reminders = source.timeProjection?.reminders;
  if (!reminders?.length) return [];
  const queries = recallQueries(queryContext, query);
  const candidates = reminders.map((value, index) => ({
    _rankText: value.rankText ?? value.text,
    _entityText: entityNameText([value.subjectEntityId], entityById), _sourceOrder: index,
  }));
  // 只在一次选材中复用相同语料的文本分。模型返回后仍读取当前提醒、时限和来源。
  // 语料顺序也参与比较，避免同轮换序、改名或无提醒重放时沿用旧分数。
  const prior = memo?.scores;
  const same = prior?.length === candidates.length && memo.queries.length === queries.length
    && queries.every((q, i) => q.key === memo.queries[i].key && q.text === memo.queries[i].text
      && q.normalizedWeight === memo.queries[i].normalizedWeight)
    && candidates.every((row, i) => row._rankText === prior[i]._rankText && row._entityText === prior[i]._entityText);
  const scores = same ? prior : scoreCandidates(candidates, queries, { keepUnmatched: true });
  if (memo && !same && candidates.length <= 512 && candidates.every(row => typeof row._rankText === 'string')) {
    memo.queries = queries;
    memo.scores = scores;
  }
  return scores.map((row, i) => ({ ...reminders[i], ...row, score: row.score + timeUrgencyBoost(reminders[i]) }))
    .sort((a, b) => b.score - a.score || a._sourceOrder - b._sourceOrder);
}

export function buildRecallAnnualCandidatePool({ source, queryContext, historyContext = null, timeScores } = {}) {
  const context = historyContext ?? historySelectionContext(source, queryContext);
  if (!context) return [];
  const candidates = [];
  let characters = 0;
  // 人名匹配只负责送入候选池；没有可靠临期依据的年度设定由同次选材判断用途。
  for (const value of rankedTimeReminders(source, queryContext, context.query, context.entityById, timeScores)) {
    if (value.type !== 'annual' || timeUrgencyBoost(value) > 0 || value.score <= 0) continue;
    if (candidates.length >= 24) break;
    if (characters + value.text.length > 4000) continue;
    candidates.push({ key: `T${candidates.length + 1}`, itemId: value.itemId, fact: value.text });
    characters += value.text.length;
  }
  return candidates;
}

export function buildRecallDeadlineCandidates({ source, queryContext, historyContext, budget, planned, timeScores } = {}) {
  const ranked = historyContext ? rankedTimeReminders(source, queryContext, historyContext.query, historyContext.entityById, timeScores) : [];
  const overdueCandidates = ranked
    .filter(value => value.reviewOverdue && value.score > 0).slice(0, 8)
    .map((value, index) => {
      const fact = value.dueTime && !value.linkedDeadline
        ? `${clean(value.label, 65)}；期限 ${value.dueTime.raw || value.dueTime.date}，已过${-value.distance}天。${clean(value.observation, 120)}`
        : clean(value.text, value.linkedDeadline ? 1200 : 220);
      return { key: `D${index + 1}`, itemId: value.itemId, fact };
    });
  // 优先核对已能装入的提醒，再用本轮可用容量覆盖选材后可能递补的项。
  const offered = new Set(planned.timeDependencies.reminders.map(row => row.itemId));
  const deadlines = ranked.filter(value => value.type === 'deadline' && !value.reviewOverdue && !value.alwaysRemind && value.score > 0)
    .sort((a, b) => Number(offered.has(b.itemId)) - Number(offered.has(a.itemId)));
  const deadlineCandidates = [];
  let { characterLimit, tokenLimit } = budget;
  for (const value of deadlines) {
    const size = estimateRecallTokens(value.text);
    if (value.text.length > characterLimit || size > tokenLimit) continue;
    characterLimit -= value.text.length;
    tokenLimit -= size;
    let fact = clean(value.text, 500);
    for (const detail of [clean(value.observation, 160), clean(value.label, 80)]) {
      if (detail && !fact.includes(detail)) fact += `；${detail}`;
    }
    deadlineCandidates.push({ key: `L${deadlineCandidates.length + 1}`, itemId: value.itemId, fact });
  }
  return { overdueCandidates, deadlineCandidates };
}

const stateSourceKey = value => {
  if (value?.stateId == null && value?.sourceFloorId == null && value?.sourceDeltaId == null) return '';
  const stateId = cleanLiteral(value?.stateId, 500);
  if (stateId) return `id:${stateId}`;
  const floorId = cleanLiteral(value?.sourceFloorId, 500), deltaId = cleanLiteral(value?.sourceDeltaId, 500);
  if (!floorId && !deltaId) return '';
  return `source:${floorId}|${deltaId}|${compact(value?.text)}|${value?.visibility ?? ''}|${value?.towardEntityId ?? ''}`;
};

const sameStateSource = (state, side) => {
  const left = stateSourceKey(state), right = stateSourceKey(side);
  return Boolean(left && right && left === right);
};

const sameStateBody = (left, right) => Boolean(left && right && left.text === right.text
  && (left.visibility ?? null) === (right.visibility ?? null)
  && (left.towardEntityId ?? null) === (right.towardEntityId ?? null)
  && (left.origin ?? null) === (right.origin ?? null));

const sameStateSnapshot = (state, side) => sameStateSource(state, side)
  && ['stateId', 'sourceFloorId', 'sourceDeltaId', 'sourceAssistantSeq', 'text', 'reason', 'visibility', 'towardEntityId']
    .every(key => (state?.[key] ?? null) === (side?.[key] ?? null));

// 只合连续跨楼的完整重复；中间真实变化和人工校准均保留其时间边界。
function* distinctCseChanges(values) {
  const previous = new Map(), dropped = new Set();
  const side = (value, layer) => value ? [value.text, value.reason, value.visibility, value.towardEntityId ?? null,
    value.origin ?? null, cseQuantificationFields(value, layer)] : null;
  // Most adjacent changes have different text. Serialize the full evidence
  // only for plausible duplicates, keeping the original equality rule.
  const key = entry => {
    const v = entry.value;
    return entry.key ??= JSON.stringify([v.action, v.origin ?? null, side(v.before, v.layer), side(v.after, v.layer)]);
  };
  const differs = (a,b) => typeof a === 'string' && typeof b === 'string' && a !== b;
  for (const [index, value] of [...values].sort((a, b) => a.assistantSeq - b.assistantSeq).entries()) {
    if (index % 64 === 0) yield;
    let lanes = previous.get(value.subjectEntityId);
    if (!lanes) previous.set(value.subjectEntityId, lanes = new Map());
    if (value.origin === 'manual' || value.before?.origin === 'manual' || value.after?.origin === 'manual') {
      lanes.delete(value.layer);
      continue;
    }
    const prior = lanes.get(value.layer), priorValue = prior?.value, next = {value};
    if (priorValue && priorValue.floorId !== value.floorId && priorValue.assistantSeq < value.assistantSeq
      && priorValue.action === value.action && !differs(priorValue.before?.text, value.before?.text)
      && !differs(priorValue.after?.text, value.after?.text) && key(prior) === key(next)) dropped.add(priorValue);
    lanes.set(value.layer, next);
  }
  return values.filter(value => !dropped.has(value));
}

function foregroundCseDirections(queryContext, entityById, directory) {
  const latestText = String(queryContext?.latestUserText ?? ''), recentText = String(queryContext?.recentAssistantText ?? '');
  const closingText = recentText.slice(-400);
  const recent = directory.mentions(recentText), closing = directory.mentions(closingText), latest = directory.contextualMentions(latestText, recent);
  const users = [...entityById.values()].filter(entity => entity.entityType === 'person' && entity.specialRole === 'user');
  const addressed = /[你您]|\b(?:you|your|user)\b/iu.test(latestText)
    || latest.size === 1 && /[我你您]|\b(?:I|me|my|you|your)\b/iu.test(`${latestText} ${recentText}`)
    || !latest.size && closing.size === 1 && /[你您]|\b(?:you|your)\b/iu.test(closingText);
  const userId = users.length === 1 && addressed ? users[0].entityId : null;
  // 末段姓名可能是谈论对象；信号只给已存单向关系排序，不把它们改写成对话双方。
  const direction = (subjectId, targetId) => {
    if (!targetId || subjectId === targetId || entityById.get(targetId)?.entityType !== 'person') return 0;
    if (latest.has(subjectId) && latest.has(targetId)) return 4;
    const other = subjectId === userId ? targetId : targetId === userId ? subjectId : null;
    if (other && latest.has(other)) return 4;
    if (other && closing.has(other)) return 3;
    if ((latest.has(subjectId) && closing.has(targetId)) || (latest.has(targetId) && closing.has(subjectId))) return 3;
    if (closing.has(subjectId) && closing.has(targetId)) return 2;
    if ((closing.has(subjectId) && recent.has(targetId)) || (closing.has(targetId) && recent.has(subjectId))) return 1;
    return 0;
  };
  return { direction, latest, closing };
}

function orderLookup(values) {
  const positions = new Map(values.map((value, index) => [value, index]));
  return value => positions.get(value) ?? -1;
}

export function cseSelectionContext(source, queryContext) {
  return finishRecallWork(cseSelectionSteps(source, queryContext));
}

// Keep the original order for ties and the full source checks for each hit.
function bySubject(values) {
  const lookup = new Map();
  for (const value of values) {
    let group = lookup.get(value.subjectEntityId);
    if (!group) lookup.set(value.subjectEntityId, group = []);
    group.push(value);
  }
  return lookup;
}

export function* cseSelectionSteps(source, queryContext, changeRank) {
  const query = clean(queryContext?.text, MAX_QUERY_CHARACTERS);
  if (source?.status !== 'ready' || !query) return null;
  const entityById = new Map((source.entities ?? []).map(entity => [entity.entityId, entity]));
  const people = recallPeopleDirectory(entityById.values());
  yield;
  const queries = recallQueries(queryContext, query, people);
  yield;
  const mentioned = new Set(queries.flatMap(query => [...query.personIds]));
  const involvedIds = new Set(entityById.keys());
  const entityOrder = [...involvedIds]
    .sort((a, b) => Number(mentioned.has(b)) - Number(mentioned.has(a))
      || (entityById.get(a)?.displayName ?? '').localeCompare(entityById.get(b)?.displayName ?? '', 'zh-CN')
      || a.localeCompare(b));
  const orderOf = orderLookup(entityOrder);
  yield;
  const scoring = { keepUnmatched: true, rank: createRecallRanker() };
  const states = (source.coverage?.cseCurrent ? yield* scoreSteps(yield* stateCandidates(source, involvedIds, entityById), queries, scoring) : [])
    .sort((a, b) => ((b.layer === 'core' && (b.branchScores.latestUser ?? 0) > 0) ? 1 : 0) - ((a.layer === 'core' && (a.branchScores.latestUser ?? 0) > 0) ? 1 : 0)
      || (b.branchScores.latestUser ?? 0) - (a.branchScores.latestUser ?? 0) || b.score - a.score || b.priority - a.priority
      || orderOf(a.subjectEntityId) - orderOf(b.subjectEntityId) || a.layer.localeCompare(b.layer));
  const currentSources = new Map(states.map(state => [cseLaneSource(state, state), state]));
  const candidates = yield* cseChangeCandidates(source, involvedIds, entityById);
  const scoredChanges = yield* scoreSteps(yield* distinctCseChanges(candidates), queries, changeRank ? { ...scoring, rank: changeRank } : scoring);
  // scoreSteps owns this dense array. Compact it without touching the source.
  let kept = 0;
  for (const [i, change] of scoredChanges.entries()) {
    if (i % 128 === 0) yield;
    if (change.action === 'add' && change.origin !== 'manual' && change.after?.origin !== 'manual'
      && sameStateSnapshot(currentSources.get(cseLaneSource(change, change.after)), change.after)) continue;
    scoredChanges[kept++] = change;
  }
  scoredChanges.length = kept;
  const changes = yield* orderRecallRows(scoredChanges, (a, b) => (b.branchScores.latestUser ?? 0) - (a.branchScores.latestUser ?? 0) || b.score - a.score || b.priority - a.priority
      || b.assistantSeq - a.assistantSeq || orderOf(a.subjectEntityId) - orderOf(b.subjectEntityId));
  return { query, queries, involvedIds, entityById, entityOrder, states, changes };
}

// One cooperative selection only. Do not attach normalized strings to facts,
// serialized contexts or saved memories. Overflow uses ordinary normalization.
export function historyTextCache() {
  const seen = new Map();
  let space = 8 * 1024 * 1024;
  return text => {
    if (typeof text !== 'string' || text.length > 12000) return compact(text);
    if (seen.has(text)) return seen.get(text);
    const normalized = compact(text);
    const cost = 64 + 2 * (text.length + normalized.length);
    if (seen.size < 16384 && cost <= space) { seen.set(text, normalized); space -= cost; }
    return normalized;
  };
}
const duplicateKey = value => duplicateKeyUsing(value, compact);
const duplicateKeyUsing = (value, normalize) => [normalize(value._coreText), value._subjectKey, value._visibilityKey, value._statusKey ?? ''].join('|');
// 历史材料继续使用原有键；CSE另保留单向对象边界，避免同文状态互相吞并。
const cseDuplicateKey = value => [value.layer, duplicateKey(value), value.towardEntityId ?? '', value.before?.towardEntityId ?? '', value.after?.towardEntityId ?? ''].join('|');
const isCseValue = value => Boolean(value && ['core', 'adaptive', 'situational'].includes(value.layer) && typeof value.subjectEntityId === 'string');
const targetedCse = value => Boolean(isCseValue(value) && [value.towardEntityId, value.before?.towardEntityId, value.after?.towardEntityId].some(Boolean));
const sameSelectionDuplicate = (left, right) => {
  if (isCseValue(left) && isCseValue(right)) return cseDuplicateKey(left) === cseDuplicateKey(right);
  if (targetedCse(left) || targetedCse(right)) return false;
  return duplicateKey(left) === duplicateKey(right);
};
export const historyStableKey = value => [value.floorId, value.floorMemoryId, value.assistantSeq, value._sourceOrder, duplicateKey(value)].join('|');
const cseStableKey = value => value._recallCseKind === 'change'
  ? ['change', value.deltaId, value.floorId, value.assistantSeq, value.subjectEntityId, value.layer, value.action, stateSourceKey(value.before), stateSourceKey(value.after)].join('|')
  : ['current', value.subjectEntityId, value.layer, stateSourceKey(value), duplicateKey(value)].join('|');
const publicItem = value => {
  const { _placeMembers, _manualPlaceField, _contextScore, _rankText, _entityText, _coreText, _summary, _summarySource, _summaryScore, _subjectKey, _visibilityKey, _statusKey, _sourceOrder, _chronology, _poolGroup, _adjacentSummary, _recallCseKind, _relationEvidence, _relationAnchorFloorId, _relationAnchorStableKey, _relationAnchorCseKey, _relationTerms, _storylineId, floorId, floorMemoryId, assistantSeq, branchScores, entityBranchScores, summaryScores, score, ...rest } = value;
  return { ...rest, ...(_relationEvidence ? { relationEvidence: _relationEvidence } : {}), ...(_storylineId ? { storylineId: _storylineId } : {}), rankScore: Number(score.toFixed(6)), rankBranches: branchScores, rankEntityBranches: entityBranchScores };
};

function placeHistoryFacts(memory, entityById, coveredFloorIds, throughAssistantSeq) {
  const result = [];
  const add = (value, ref, text, kind, index) => {
    const sourceSeq = ref.assistantSeq ?? (ref.floorId === memory.floorId ? memory.assistantSeq : null);
    if (coveredFloorIds.has(ref.floorId) || !Number.isSafeInteger(sourceSeq) || sourceSeq > throughAssistantSeq) return;
    const place = entityName(value.placeEntityId, entityById);
    result.push({ category: 'objective', kind, text: `${place}：${text}（来源楼当时 AI #${sourceSeq}）`,
      itemId: value.itemId, placeEntityId: value.placeEntityId, ...(value.referencePlaceEntityIds ? { referencePlaceEntityIds: value.referencePlaceEntityIds } : {}),
      sourceFloorId: ref.floorId, sourceAssistantSeq: sourceSeq, floorId: memory.floorId, floorMemoryId: memory.floorMemoryId, assistantSeq: memory.assistantSeq,
      sourceAssistantSeqs: [sourceSeq], priority: 100,
      _rankText: `${place} ${value.text}`, _coreText: value.text, _entityText: entityNameText([value.placeEntityId, ...(value.referencePlaceEntityIds ?? [])], entityById), _summary: '',
      _subjectKey: value.placeEntityId, _visibilityKey: kind, _statusKey: value.itemId, _sourceOrder: 300000 + index, _chronology: [], _poolGroup: 'fact' });
  };
  for (const [index, value] of (memory.spatialFacts?.features ?? []).entries()) {
    if (value.kind === 'stable' || value.kind !== undefined && value.kind !== 'temporary') continue;
    for (const ref of value.sourceRefs ?? []) add(value, ref, value.kind === 'temporary'
      ? `当时现场：${value.text}` : `历史地点描述（持续性未标）：${value.text}`, value.kind === 'temporary' ? 'placeScene' : 'placeDescription', index);
  }
  const labels = { locatedIn: '场所归属', onFloor: '所在楼层', relative: '相对位置' };
  for (const [index, value] of (memory.spatialFacts?.relations ?? []).entries()) for (const ref of value.sourceRefs ?? []) {
    const references = (value.referencePlaceEntityIds ?? []).map(id => entityName(id, entityById)).join('、');
    add(value, ref, `${labels[value.kind]}：${value.text}${references ? `（参照：${references}）` : ''}`, 'spatialRelation', 1000 + index);
  }
  return result;
}

const factKey = (placeId, text) => JSON.stringify([placeId, String(text).normalize('NFKC').replace(/\s+/gu, ' ').trim()]);
const uniqueReferences = values => [...new Map(values.map(value => [JSON.stringify(value), value])).values()];
const currentSources = values => uniqueReferences(values.flatMap(value => [
  ...(value.source?.references ?? (value.source ? [value.source] : [])),
  ...(value.sourceRefs ?? []).map(ref => ({ kind: 'body', floorId: ref.floorId, quote: ref.quotedText })),
]));

function* placeFeatureSteps(source, queryContext, entityById, queries, memories, selectedPlaceIds = null, scoring = { keepUnmatched: true }) {
  const placeFloors = (source.bodyMatchRefs ?? []).map(floor => ({ id: floor.floorId, assistantSeq: floor.assistantSeq }));
  const scenePlaces = currentPlaceEntityIds(memories, source.coverage.stableThroughAssistantSeq, placeFloors, source.placeWorkspace);
  let places = new Set(selectedPlaceIds ?? scenePlaces);
  const explicit = compact(queryContext?.latestUserText ?? queryContext?.text), placesByLabel = new Map();
  for (const entity of source.entities ?? []) if (entity.entityType === 'place') for (const label of entityLabels(entity)) {
    const key = compact(label);
    if (isGenericPlaceAlias(label) || key.length < 2) continue;
    const ids = placesByLabel.get(key) ?? new Set(); ids.add(entity.entityId); placesByLabel.set(key, ids);
  }
  for (const [label, ids] of placesByLabel) if (!selectedPlaceIds && explicit.includes(label) && ids.size === 1) places.add(ids.values().next().value);
  if (!selectedPlaceIds) places = expandPlaceParents(places, memories, source.coverage.stableThroughAssistantSeq, placeFloors, source.placeWorkspace);
  const current = projectPlaceFeatures({ floorMemories: memories, throughAssistantSeq: source.coverage.stableThroughAssistantSeq });
  const currentReferences = (source.bodyMatch?.locationReferences ?? []).map(ref => ref.text);
  const selected = current.filter(feature => places.has(feature.placeEntityId));
  const carriers = new Map();
  if (selected.length > 1) for (const [index, memory] of memories.entries()) {
    if (index % 128 === 0) yield;
    const key = memory.floorMemoryId ?? memory.id;
    if (!carriers.has(key)) carriers.set(key, memory);
  }
  const candidates = selected.map((feature, index) => {
    const carrier = selected.length > 1 ? carriers.get(feature.floorMemoryId)
      : memories.find(memory => (memory.floorMemoryId ?? memory.id) === feature.floorMemoryId);
    const priorReferences = carrier ? placeSourceLocationReference(carrier, feature.floorId) : [];
    const currentPlaceConfirmed = (!scenePlaces.size || scenePlaces.has(feature.placeEntityId))
      && (!currentReferences.length || !priorReferences.length || currentReferences.some(reference => priorReferences.includes(reference)));
    const place = entityName(feature.placeEntityId, entityById);
    return { category: 'objective', kind: currentPlaceConfirmed ? 'placeFeature' : 'placeDescription', text: `${currentPlaceConfirmed ? '当前地点设施' : '历史地点设施（场地未核对）'}：${place}：${feature.text}（来源 AI #${feature.assistantSeq}）`,
      itemId: feature.itemId, itemIds: [feature.itemId], sourceRefs: feature.sourceRefs,
      source: feature.source ?? { kind: 'body', floorId: feature.floorId }, placeEntityId: feature.placeEntityId, sourceFloorId: feature.floorId, sourceAssistantSeq: feature.assistantSeq,
      floorId: feature.carrierFloorId, floorMemoryId: feature.floorMemoryId, assistantSeq: feature.carrierAssistantSeq, sourceAssistantSeqs: [feature.assistantSeq],
      priority: 125, _rankText: `${place} ${feature.text}`, _coreText: feature.text, _entityText: place, _summary: '',
      _subjectKey: feature.placeEntityId, _visibilityKey: currentPlaceConfirmed ? 'placeFeature' : 'placeDescription', _statusKey: feature.itemId, _sourceOrder: 200000 + index, _chronology: [], _poolGroup: 'fact', _contextScore: .5 };
  });
  const stableGroups = new Map();
  for (const candidate of candidates) if (candidate.kind === 'placeFeature') {
    const key = factKey(candidate.placeEntityId, candidate._coreText), group = stableGroups.get(key) ?? [];
    group.push(candidate); stableGroups.set(key, group);
  }
  const retained = candidates.filter(candidate => candidate.kind !== 'placeFeature');
  const foundationGroups=new Map();
  for(const fact of effectiveFoundationFacts(source.placeWorkspace,memories).filter(fact=>fact.kind!=='place'&&places.has(fact.placeEntityId)&&(fact.kind!=='containment'||fact.parentEntityId))){
    const key=JSON.stringify([fact.placeEntityId,fact.kind,fact.kind==='containment'?fact.parentEntityId:fact.text,fact.relationKind??null,fact.referencePlaceEntityIds??[]]);
    const group=foundationGroups.get(key)??[];group.push(fact);foundationGroups.set(key,group);
  }
  for (const [index, group] of [...foundationGroups.values()].entries()) {
    const fact = group[0], key = factKey(fact.placeEntityId, fact.text);
    const stable = fact.kind === 'feature' ? stableGroups.get(key) ?? [] : [];
    if (stable.length) stableGroups.delete(key);
    const references = uniqueReferences([...group.flatMap(value => value.source?.references ?? (value.source ? [value.source] : [])), ...currentSources(stable)]);
    const provenance = group.length > 1 || stable.length ? { itemIds: [...new Set([...group.map(value => value.itemId), ...stable.flatMap(value => value.itemIds)])],
      source: references.length ? { ...fact.source, references } : fact.source } : { source: fact.source };
    const place = entityName(fact.placeEntityId, entityById), referencesText = (fact.referencePlaceEntityIds ?? []).map(id => entityName(id, entityById)).join('、');
    const text = fact.kind === 'containment' ? `所属地点：${entityName(fact.parentEntityId, entityById)}` : `${fact.text}${referencesText ? `（参照：${referencesText}）` : ''}`;
    retained.push({ category: 'objective', kind: 'placeFoundation', placeEntityId: fact.placeEntityId, itemId: fact.itemId,
      ...(fact.referencePlaceEntityIds ? { referencePlaceEntityIds: fact.referencePlaceEntityIds } : {}),
      text: `${place}：${text}`, ...provenance, floorId: null, floorMemoryId: null, assistantSeq: 0, priority: Math.max(120, ...stable.map(value => value.priority)),
      _rankText: `${place} ${text}`, _coreText: text, _entityText: place, _summary: '', _subjectKey: fact.placeEntityId,
      _visibilityKey: 'placeFoundation', _statusKey: fact.itemId, _sourceOrder: 250000 + index, _chronology: [], _poolGroup: 'fact', _contextScore: .5 });
  }
  for (const group of stableGroups.values()) {
    const latest = [...group].sort((a, b) => b.sourceAssistantSeq - a.sourceAssistantSeq || b.assistantSeq - a.assistantSeq)[0];
    if (group.length === 1) retained.push(latest);
    else retained.push({ ...latest, itemIds: [...new Set(group.flatMap(value => value.itemIds))],
      sourceRefs: uniqueReferences(group.flatMap(value => value.sourceRefs ?? [])), source: { ...latest.source, references: currentSources(group) } });
  }
  return (yield* scoreSteps(retained, queries, scoring)).map(value => ({ ...value, score: Math.max(value.score, value._contextScore) }));
}

function bundlePlaceCandidates(facts) {
  const absorbed = new Set();
  const current = facts.filter(value => ['placeFoundation', 'manualPlace'].includes(value.kind)).map(value => {
    if (value.kind !== 'manualPlace' || !value._coreText.startsWith('地点描述：')) return value;
    const key = factKey(value.placeEntityId, value._coreText.slice('地点描述：'.length));
    const stable = facts.filter(candidate => candidate.kind === 'placeFeature' && factKey(candidate.placeEntityId, candidate._coreText) === key);
    if (!stable.length) return value;
    stable.forEach(candidate => absorbed.add(candidate));
    return { ...value, itemIds: [...new Set([...(value.itemIds ?? [value.itemId]), ...stable.flatMap(candidate => candidate.itemIds)])],
      source: { ...value.source, references: uniqueReferences([...(value.source?.references ?? (value.source ? [value.source] : [])), ...currentSources(stable)]) } };
  });
  const bundles = groupRecallPlaces(current).map(members => {
    const first = members[0], itemIds = [...new Set(members.flatMap(value => value.itemIds ?? [value.itemId]).filter(Boolean))];
    const references = [...new Map(members.flatMap(value => value.source?.references ?? (value.source ? [value.source] : []))
      .map(source => [JSON.stringify(source), source])).values()];
    const best = [...members].sort((a, b) => b.score - a.score || b.priority - a.priority)[0];
    const text = placeRecallText(members);
    return { ...best, kind: members.every(value => value.kind === 'manualPlace') ? 'manualPlace' : 'placeFoundation',
      itemId: first.itemId, itemIds, text, ...(references.length ? { source: { ...references[0], references } } : {}),
      _placeMembers: members, _rankText: text, _coreText: text, _subjectKey: first.placeEntityId, _statusKey: first.placeEntityId };
  });
  return [...facts.filter(value => !['placeFoundation', 'manualPlace'].includes(value.kind) && !absorbed.has(value)), ...bundles];
}

function manualPlaceCandidates(source, entityById) {
  return manualPlaceFacts(source.placeWorkspace).flatMap(row => {
    if (!entityById.has(row.entityId)) return [];
    const texts = [
      ...(Object.hasOwn(row, 'description') && row.description.trim() ? [['description', `地点描述：${row.description}`]] : []),
      ...String(row.relations ?? '').split(/\r?\n/u).filter(text => text.trim()).map(text => ['relations', `方位说明：${text}`]),
      ...(row.parentEntityId ? [['parentEntityId', `所属地点：${entityName(row.parentEntityId, entityById)}`]] : []),
    ];
    return texts.map(([field, text], index) => ({ category: 'objective', kind: 'manualPlace', manual: true, placeEntityId: row.entityId,
      itemId: `manual-place-${row.entityId}-${index}`, text: `${entityName(row.entityId, entityById)}：${text}`,
      floorId: `manual-place-${row.entityId}`, floorMemoryId: null, assistantSeq: 0, priority: 110,
      _rankText: `${entityName(row.entityId, entityById)} ${text}`, _coreText: text, _entityText: entityName(row.entityId, entityById), _summary: '',
      _subjectKey: row.entityId, _visibilityKey: 'manualPlace', _statusKey: String(index), _sourceOrder: 400000 + index, _chronology: [], _poolGroup: 'fact', _manualPlaceField: field }));
  });
}

export function recallPlaceCorrections(source, entityById = new Map(source.entities.map(entity => [entity.entityId, entity]))) {
  const indexed = new Map();
  if (!source.placeCorrectionLinks?.size || source.unavailableSources?.includes('places')) return indexed;
  const fields = new Map();
  const key = (id, field) => `${id}|${field}`;
  for (const entry of manualPlaceCandidates(source, entityById)) {
    const label = key(entry.placeEntityId, entry._manualPlaceField), members = fields.get(label) ?? [];
    members.push(publicItem({ ...entry, score: 0, correctionField: entry._manualPlaceField }));
    fields.set(label, members);
  }
  for (const [memoryId, links] of source.placeCorrectionLinks) {
    const members = new Map();
    for (const { placeEntityId, field } of links) {
      if (!entityById.has(placeEntityId)) continue;
      const row = source.placeWorkspace?.placesByEntityId?.[placeEntityId];
      if (!row || !Object.hasOwn(row, field)) continue;
      const label = key(placeEntityId, field), corrections = fields.get(label);
      for (const item of corrections ?? [{ category: 'objective', kind: 'manualPlace', manual: true, correctionField: field, placeEntityId,
        itemId: `manual-place-${placeEntityId}-${field}-cleared`,
        text: `${entityName(placeEntityId, entityById)}：旧${field === 'description' ? '地点描述' : '方位说明'}不作当前依据（人工清空）` }]) members.set(item.itemId, item);
    }
    if (members.size) indexed.set(memoryId, [...members.values()]);
  }
  return indexed;
}

// Keep explicitly chosen place rows when the same field is already included.
export function mergeRecallPlaceRows(selected, corrections) {
  const items = new Map();
  for (const item of [...selected, ...corrections]) {
    const id = item.itemId ? `${item.placeEntityId}|${item.itemId}` : Symbol();
    const previous = items.get(id);
    if (!previous) items.set(id, item);
    else if (previous.correctionFloorIds && item.correctionFloorIds) items.set(id, {
      ...previous, correctionFloorIds: [...new Set([...previous.correctionFloorIds, ...item.correctionFloorIds])],
    });
  }
  return [...items.values()];
}

export function projectSelectedRecallPlaces(source, selectedPlaceIds) {
  const ids = new Set(selectedPlaceIds);
  if (!ids.size || source?.status !== 'ready') return [];
  const entityById = new Map(source.entities.map(entity => [entity.entityId, entity]));
  // 冻结回执按已选地点更新资料，不借缺失的新查询扩大地点范围。
  try {
    return bundlePlaceCandidates([
      ...finishRecallWork(placeFeatureSteps(source, null, entityById, [], source.floorMemories, ids)),
      ...manualPlaceCandidates(source, entityById).filter(item => ids.has(item.placeEntityId)),
    ]).flatMap(item => item._placeMembers ?? [item])
      .filter(item => ids.has(item.placeEntityId) && ['manualPlace', 'placeFoundation'].includes(item.kind));
  } catch { return null; }
}

function relationshipHistorySummaries(source, queryContext, memories, summaries, entityById) {
  const latest = String(queryContext?.latestUserText ?? '');
  let query = latest.replace(/(?:回想|想起|回忆|记得|从前|此前|以前|第一次|最初|当初|先前|曾经|之前|后来|怎么|怎样|如何|为什么|为何)/gu, ' ');
  if (query === latest) return [];
  const people = recallPeopleDirectory(entityById.values());
  const { direction: foreground } = foregroundCseDirections(queryContext, entityById, people);
  const named = people.mentions(latest);
  const focusIds = new Set([...named, ...people.mentions(queryContext?.recentAssistantText),
    ...[...entityById.values()].filter(entity => entity.specialRole === 'user').map(entity => entity.entityId)]);
  const directions = new Map([...focusIds].map(id => [id, new Set([...focusIds].filter(target => foreground(id, target) >= 3))]));
  if (![...directions.values()].some(targets => targets.size)) return [];
  const personTerms = new Set([...entityById.values()].filter(value => value.entityType === 'person').flatMap(personLabels).flatMap(tokenizeRecallText));
  for (const label of [...named].flatMap(id => people.byId.get(id) ?? []).sort((a, b) => b.length - a.length)) {
    if (label.length > 1) query = query.replaceAll(label, ' ');
  }
  const searchText = [...relationTokens(query, personTerms)].join(' ');
  if (!searchText) return [];
  const byFloor = new Map(summaries.filter(value => (value.sourceAssistantSeqs?.length ?? 0) <= 1).map(value => [value.floorId, value]));
  const related = (subject, target, description) => {
    const targets = directions.get(subject);
    return targets?.size && (targets.has(target) || [...people.mentions(description)].some(id => targets.has(id)));
  };
  const signals = memories.flatMap(memory => (memory.cseSignals ?? [])
    .filter(item => related(item.subjectEntityId, item.objectEntityId, item.description))
    .map(item => ({ floorId: memory.floorId, text: item.description })));
  const states = [];
  const addState = (subject, item) => {
    if (!item || item.origin === 'baseline' || !byFloor.has(item.sourceFloorId)) return;
    const description = `${item.text} ${item.reason ?? ''}`;
    if (related(subject, item.towardEntityId, description)) states.push({ floorId: item.sourceFloorId, text: description });
  };
  for (const subject of source.currentState ?? []) for (const item of [...subject.adaptive ?? [], ...subject.situational ?? []]) addState(subject.subjectEntityId, item);
  for (const change of source.cseChanges ?? []) {
    addState(change.subjectEntityId, change.after);
    if (change.action === 'remove') addState(change.subjectEntityId, change.before);
  }
  const rankFloors = rows => {
    const unique = [...new Map(rows.filter(row => byFloor.has(row.floorId)).map(row => [`${row.floorId}|${row.text}`, row])).values()];
    const ranked = rankRecallDocuments({ documents: unique.map((row, id) => ({ id, text: [...relationTokens(row.text, personTerms)].join(' ') })),
      queries: [{ key: 'relation', text: searchText, weight: 1 }] });
    const rankedFloors = new Map();
    for (const entry of ranked.filter(row => row.score > 0).sort((a, b) => b.score - a.score)) {
      const floorId = unique[entry.id].floorId;
      if (!rankedFloors.has(floorId)) rankedFloors.set(floorId, entry.score);
    }
    return [...rankedFloors];
  };
  const selected = new Map();
  for (const rows of [signals, states]) for (const [floorId, score] of rankFloors(rows).slice(0, 3)) {
    selected.set(floorId, Math.max(selected.get(floorId) ?? 0, score));
  }
  return [...selected].map(([floorId, score]) => {
    const summary = byFloor.get(floorId);
    return { ...summary, score: Math.max(summary.score, score * 0.5) };
  });
}

const requestsOriginalText = query => /原文|原话|原句|逐字|怎么说|说了什么|exact words|quote|verbatim/iu.test(query?.latestUserText ?? '');

function requestedHistory(source, queryContext, covered) {
  const indexes = queryContext?.requestedFloorIndexes ?? requestedFloorIndexes(queryContext?.latestUserText);
  const summaries = new Map(), fragments = [];
  if (!indexes.length) return { summaries: [], fragments };
  const refs = new Map(), indexByFloor = new Map();
  for (const ref of source.bodyMatchRefs ?? []) {
    if (ref.frozen || !ref.floorMemoryId) continue;
    const index = ref.hostLocator?.messageIndex;
    indexByFloor.set(ref.floorId, index);
    refs.set(index, refs.has(index) ? null : ref);
  }
  const memoryById = new Map(source.floorMemories.map(memory => [memory.floorMemoryId, memory]));
  const rawByFloor = new Map((source.rawSources ?? []).map(raw => [raw.floorId, raw]));
  for (const index of indexes) {
    const ref = refs.get(index);
    if (!ref || covered.has(ref.floorId)) continue;
    const memory = memoryById.get(ref.floorMemoryId);
    if (!memory || memory.assistantSeq > source.coverage.stableThroughAssistantSeq) continue;
    const members = memory.sourceFloorIds?.length ? memory.sourceFloorIds : [memory.floorId];
    if (!members.includes(ref.floorId) || !members.every(id => indexByFloor.has(id))) continue;
    const raw = rawByFloor.get(ref.floorId);
    if (memory.summarySource !== 'user' && raw && raw.fingerprint !== ref.canonicalFingerprint) continue;
    const summary = summaries.get(memory.floorMemoryId) ?? historySummary(memory);
    const fullRange = members.every(id => indexes.includes(indexByFloor.get(id)));
    if (summary && !summary.requestedFloorLabel) {
      const range = members.map(id => indexByFloor.get(id));
      const requested = range.filter(number => indexes.includes(number));
      summary.requestedFloorLabel = range.length === 1 ? `第 ${index} 楼`
        : `第 ${range[0]}–${range.at(-1)} 楼（合并摘要${fullRange ? '' : `，点名第 ${requested.join('、')} 楼`}）`;
      summaries.set(memory.floorMemoryId, summary);
    }
    // 只点合并记忆中的部分楼时，用该成员自己的原文定位。人工修订过的楼只用有效稿。
    if (memory.summarySource !== 'user' && raw?.floorMemoryId === memory.floorMemoryId
      && (!summary || !fullRange || requestsOriginalText(queryContext))) fragments.push({ index, raw });
  }
  return { summaries: [...summaries.values()], fragments };
}

export async function prepareRequestedFragments(context, source, queryContext) {
  const fragments = [];
  for (const { index, raw } of context.requested.fragments) {
    const chunks = rawSourceChunks({ rawSources: [raw] });
    const [best] = rankRecallDocuments({ documents: chunks, queries: [{ text: queryContext.latestUserText, weight: 1 }] })
      .sort((a, b) => b.score - a.score);
    if (!best) continue;
    const { text, witness } = chunks[best.id];
    const effective = projectEffectiveText(source.effectiveMemory, witness, raw.canonicalContent, witness.offset);
    if (effective.summary || !effective.text.trim()) continue;
    witness.textFingerprint = `sha256:${await sha256(text)}`;
    const value = rawHistoryItem(witness, effective, text, fragments.length);
    if (value) fragments.push({ ...value, requestedFloorLabel: `第 ${index} 楼` });
  }
  return fragments;
}

export function historySelectionContext(source, queryContext) {
  return finishRecallWork(historySelectionSteps(source, queryContext));
}

export function scheduledHistorySelection(source, queryContext, signal, normalize, onYield) {
  return scheduleRecallWork(historySelectionSteps(source, queryContext, false, normalize), signal, undefined, onYield);
}

// Re-evaluate places from the fresh source with exactly the original query,
// visible floors, grouping and corpus. Do not reuse a stale selected fact.
export async function recallPlaceFacts(source, queryContext, signal) {
  const steps = historySelectionSteps(source, queryContext, true);
  const context = sliceRecall(source) ? await scheduleRecallWork(steps, signal) : finishRecallWork(steps);
  return context?.facts ?? [];
}

function* historySelectionSteps(source, queryContext, placesOnly = false, normalize = compact) {
  const query = clean(queryContext?.text, MAX_QUERY_CHARACTERS);
  if (source?.status !== 'ready' || !query) return null;
  const queries = recallQueries(queryContext, query);
  // This bounded fingerprint-matched set suppresses duplicate recall candidates; it does not describe the host's full prompt history.
  // Older visible saved floors remain eligible recall candidates.
  const bodyCoveredFloorIds = new Set(source.bodyMatch?.recentBodyFloorIds ?? source.bodyMatch?.coveredFloorIds ?? []);
  const floorMemories = source.floorMemories;
  const visible = [], eligible = [];
  let partialAggregateBodyOverlap = false;
  for (const [index, memory] of floorMemories.entries()) {
    if (index % 64 === 0) yield;
    const sourceFloorIds = memory.sourceFloorIds?.length ? memory.sourceFloorIds : [memory.floorId];
    const coveredCount = sourceFloorIds.filter(floorId => bodyCoveredFloorIds.has(floorId)).length;
    if (coveredCount === sourceFloorIds.length) continue;
    // 聚合摘要不能按成员拆开，部分重合时仍保留整份。
    if (coveredCount) partialAggregateBodyOverlap = true;
    visible.push(memory);
    // A leading ordinary letter, digit or Han character survives cleanup.
    // Defer cleaning the rest to historySummary, which needs the actual text.
    if (!placesOnly && memory.assistantSeq <= source.coverage.stableThroughAssistantSeq
      && (typeof memory.summary === 'string' && /^[a-zA-Z0-9\u4e00-\u9fff]/.test(memory.summary) || clean(memory.summary, 12000))) eligible.push(memory);
  }
  const fullyCoveredMemoryCount = floorMemories.length - visible.length;
  const entityById = new Map(source.entities.map(entity => [entity.entityId, entity]));
  const recentWindow = eligible
    .sort((a, b) => b.assistantSeq - a.assistantSeq || String(b.floorId ?? '').localeCompare(String(a.floorId ?? '')))
    .slice(0, RECENT_CONTINUITY_FLOORS)
    .sort((a, b) => a.assistantSeq - b.assistantSeq || String(a.floorId ?? '').localeCompare(String(b.floorId ?? '')));
  const recentWindowFloorIds = new Set(recentWindow.map(memory => memory.floorId));
  const recentSummaries = recentWindow
    .map(memory => historySummary(memory)).filter(Boolean)
    .map(value => ({ ...value, score: 1, branchScores: Object.freeze({}), entityBranchScores: Object.freeze({}), summaryScores: Object.freeze({}), recallSection: 'recent' }));
  const scoring = { keepUnmatched: true, rank: createRecallRanker() };
  let placeCandidates = [], placesUnavailable = source.unavailableSources?.includes('places') === true;
  if (!placesUnavailable) {
    try {
      const placeFacts = [];
      for (const [index, memory] of visible.entries()) {
        if (index % 64 === 0) yield;
        placeFacts.push(...placeHistoryFacts(memory, entityById, bodyCoveredFloorIds, source.coverage.stableThroughAssistantSeq));
      }
      placeCandidates = bundlePlaceCandidates([
        ...yield* scoreSteps(placeFacts, queries, scoring),
        ...yield* placeFeatureSteps(source, queryContext, entityById, queries, floorMemories, null, scoring),
        ...yield* scoreSteps(manualPlaceCandidates(source, entityById), queries, scoring)]);
    } catch { placesUnavailable = true; }
  }
  if (placesOnly) return { facts: placeCandidates };
  const oldMemories = visible.filter(memory => !recentWindowFloorIds.has(memory.floorId));
  const historyMemories = placesUnavailable ? oldMemories.map(memory => ({ ...memory, locations: [], spatialFacts: null })) : oldMemories;
  const rawFacts = [];
  let subjects;
  for (const [index, memory] of historyMemories.entries()) {
    if (index % 32 === 0) {
      yield;
      subjects = historySubjects(entityById);
    }
    for (const fact of historyFacts(memory, entityById, subjects)) rawFacts.push(fact);
  }
  const rankedFacts = yield* scoreSteps(rawFacts, queries, scoring);
  const facts = [...rankedFacts, ...placeCandidates];
  const artifactMemories = floorMemories.filter(memory => memory.assistantSeq <= source.coverage.stableThroughAssistantSeq);
  const manualNames = source.manualEntityNames ?? {};
  const manualEntityById = new Map([...entityById, ...Object.entries(manualNames).map(([entityId, displayName]) =>
    [entityId, { entityId, displayName, entityType: 'person', aliases: [] }])]);
  const manualArtifacts = yield* scoreSteps(artifactMemories.flatMap(memory => (memory.exactAnchors ?? [])
    .filter(anchor => anchor.manual === true && typeof anchor.carrier === 'string' && anchor.carrier.trim())
    .map((anchor, index) => {
      const knownEntityIds = [...(anchor.knownEntityIds ?? [])].filter(id => manualEntityById.get(id)?.entityType === 'person');
      const knownEntityNames = knownEntityIds.filter(id => Object.hasOwn(manualNames, id)).map(id => [id, manualNames[id]]);
      return ({ category: 'objective', kind: 'manualArtifact', anchorId: anchor.anchorId, carrier: anchor.carrier, knownEntityIds,
      ...(knownEntityNames.length ? { knownEntityNames } : {}),
      exactText: anchor.exactText, ...(anchor.speakerEntityId ? { speakerEntityId: anchor.speakerEntityId } : {}), sourceFloorId: memory.floorId,
      floorId: memory.floorId, floorMemoryId: memory.floorMemoryId, assistantSeq: memory.assistantSeq, sourceAssistantSeqs: [memory.assistantSeq],
      priority: 175, score: 1, branchScores: Object.freeze({}), entityBranchScores: Object.freeze({}), summaryScores: Object.freeze({}),
      _rankText: `${anchor.carrier} ${anchor.exactText}`, _entityText: entityNameText([anchor.speakerEntityId, ...knownEntityIds], manualEntityById),
      _coreText: `${anchor.carrier} ${anchor.exactText}`, _summary: memory.summary,
      _subjectKey: anchor.speakerEntityId ?? '', _visibilityKey: 'artifact', _statusKey: anchor.anchorId, _sourceOrder: 100000 + index,
      _chronology: memory.chronology ?? [], _poolGroup: 'fact' }); })), queries, scoring);
  const compactFactTextsByFloor = new Map();
  for (const [index, fact] of facts.entries()) {
    if (index % 64 === 0) yield;
    // Only a locally eligible fact replaces its same-floor summary; unmatched facts may still need the adjacent-summary path.
    if (fact.score <= 0) continue;
    const texts = compactFactTextsByFloor.get(fact.floorId) ?? new Set();
    texts.add(normalize(fact._coreText));
    compactFactTextsByFloor.set(fact.floorId, texts);
  }
  const oldSummaries = [];
  for (const [index, memory] of oldMemories.entries()) {
    if (index % 64 === 0) yield;
    const summary = historySummary(memory, source.effectiveMemory?.summaryForSearch?.get(memory.floorMemoryId));
    if (summary && !compactFactTextsByFloor.get(summary.floorId)?.has(normalize(summary._coreText))) oldSummaries.push(summary);
  }
  const summaries = yield* scoreSteps(oldSummaries, queries, scoring);
  yield;
  const relationSummaries = relationshipHistorySummaries(source, queryContext, oldMemories, summaries, entityById);
  const direct = yield* orderRecallRows([...facts, ...summaries].filter(value => value.score > 0),
    (a, b) => b.score - a.score || b.priority - a.priority || b.assistantSeq - a.assistantSeq || String(a.floorId ?? '').localeCompare(String(b.floorId ?? '')) || a._sourceOrder - b._sourceOrder);
  const summaryByFloor = new Map(summaries.map(value => [value.floorId, value]));
  const adjacent = [];
  for (const anchor of summaries.filter(value => value.score > 0).sort((a, b) => b.score - a.score).slice(0, 2)) {
    const memoryIndex = oldMemories.findIndex(memory => memory.floorId === anchor.floorId);
    for (const neighborIndex of [memoryIndex - 1, memoryIndex + 1]) {
      const neighbor = summaryByFloor.get(oldMemories[neighborIndex]?.floorId);
      if (!neighbor || neighbor.score > 0 || adjacent.includes(neighbor)) continue;
      adjacent.push({ ...neighbor, score: anchor.score * 0.2, _adjacentSummary: true, _relationEvidence: 'nearby', _relationAnchorStableKey: historyStableKey(anchor) });
    }
  }
  return { requested: requestedHistory(source, queryContext, bodyCoveredFloorIds), query, queries, floorMemories, oldMemories, entityById, facts, summaries, relationSummaries, direct, adjacent, manualArtifacts, bodyCoveredFloorIds,
    placeCorrections: placesUnavailable ? new Map() : recallPlaceCorrections(source, entityById),
    fullyCoveredMemoryCount, partialAggregateBodyOverlap, recentWindow, recentWindowFloorIds, recentSummaries, placesUnavailable };
}

const setIntersection = (left, right) => [...left].filter(value => right.has(value));
const RELATION_GENERIC_ACTION_TOKENS = new Set(['看向', '看着', '望向']);

const relationAnchorOrder = (left, right) => Math.max(Number(right.branchScores?.latestUser) || 0, right._contextScore ?? 0) - Math.max(Number(left.branchScores?.latestUser) || 0, left._contextScore ?? 0)
  || (Number(right.score) || 0) - (Number(left.score) || 0)
  || (Number(right.priority) || 0) - (Number(left.priority) || 0)
  || (Number(right.assistantSeq ?? right.sourceAssistantSeq) || 0) - (Number(left.assistantSeq ?? left.sourceAssistantSeq) || 0)
  || (Number(left._sourceOrder) || 0) - (Number(right._sourceOrder) || 0);


const materialText = value => value?._coreText ?? value?.text;
const prepareMaterial = (value, compactText = compact) => {
  const text = clean(materialText(value), 4000);
  return { text, compactText: text ? compactText(text) : '', tokens: null };
};
const materialTokens = value => value.tokens ??= new Set(tokenizeRecallText(value.text));

function materiallySame(left, right, prepare = prepareMaterial) {
  const a = prepare(left), b = prepare(right);
  if (!a.text || !b.text) return false;
  if (a.compactText && b.compactText && (a.compactText.includes(b.compactText) || b.compactText.includes(a.compactText))) return true;
  const aTokens = materialTokens(a), bTokens = materialTokens(b);
  const smaller = Math.min(aTokens.size, bTokens.size);
  return smaller > 0 && setIntersection(aTokens, bTokens).length / smaller >= 0.72;
}

function historyKeyLookup() {
  const keys = new Map();
  return value => {
    if (!keys.has(value)) keys.set(value, historyStableKey(value));
    return keys.get(value);
  };
}

function expandLinkedHistory({ context, selectedHistory, selectedCse, excludedHistory = [] }) {
  if (!context || (!selectedHistory.length && !selectedCse.length)) return [];
  const allHistory = [...context.facts, ...context.summaries];
  const duplicateKeysByValue = new Map();
  const stableKeyFor = historyKeyLookup();
  const duplicateKeyFor = value => {
    if (!duplicateKeysByValue.has(value)) duplicateKeysByValue.set(value, duplicateKey(value));
    return duplicateKeysByValue.get(value);
  };
  const preparedMaterialsByText = new Map();
  const prepareMaterialOnce = value => {
    const text = String(materialText(value) ?? '');
    if (!preparedMaterialsByText.has(text)) preparedMaterialsByText.set(text, prepareMaterial(value));
    return preparedMaterialsByText.get(text);
  };
  const excludedStableKeys = new Set(excludedHistory.map(value => value?.stableKey ?? stableKeyFor(value?.value ?? value)));
  const excludedValues = excludedHistory.map(value => value?.value ?? value).filter(Boolean);
  const excludedByValue = new Map();
  const textIsExcluded = value => {
    if (!excludedByValue.has(value)) excludedByValue.set(value, excludedValues.some(excluded => materiallySame(value, excluded, prepareMaterialOnce)));
    return excludedByValue.get(value);
  };
  const selectedStableKeys = new Set(selectedHistory.map(stableKeyFor));
  const sourceAnchorsByFloor = new Map();
  const rememberAnchor = (floorId, anchor) => {
    if (!floorId) return;
    const current = sourceAnchorsByFloor.get(floorId);
    if (!current || relationAnchorOrder(anchor, current) < 0) sourceAnchorsByFloor.set(floorId, anchor);
  };
  for (const value of selectedCse) {
    for (const floorId of [value.floorId, value.sourceFloorId, value.before?.sourceFloorId, value.after?.sourceFloorId]) {
      rememberAnchor(floorId, value);
    }
  }
  const selectedAnchors = [...selectedHistory].sort(relationAnchorOrder);
  selectedAnchors.forEach(value => rememberAnchor(value.floorId, value));
  const allowed = value => !selectedStableKeys.has(stableKeyFor(value))
    && !excludedStableKeys.has(stableKeyFor(value))
    && !textIsExcluded(value);
  const result = [];
  const add = (value, anchor) => {
    if (!value || !allowed(value) || result.some(existing => duplicateKeyFor(existing) === duplicateKeyFor(value))) return false;
    const anchorFloorId = anchor?.floorId ?? anchor?.sourceFloorId ?? anchor?.before?.sourceFloorId ?? anchor?.after?.sourceFloorId ?? null;
    const anchorScore = Math.max(0, Number(anchor?.score) || 0);
    const anchorIsCse = Boolean(anchor && !anchor.floorMemoryId && (anchor.stateId || anchor.deltaId || anchor._recallCseKind));
    result.push({
      ...value,
      score: Math.max(Number(value.score) || 0, anchorScore),
      _relationEvidence: 'source',
      _relationAnchorFloorId: anchorFloorId,
      _relationAnchorStableKey: anchorIsCse ? null : stableKeyFor(anchor),
      _relationAnchorCseKey: anchorIsCse ? cseStableKey(anchor) : null,
      _relationTerms: [],
    });
    selectedStableKeys.add(stableKeyFor(value));
    return true;
  };

  const summaryByFloor = new Map(context.summaries.map(value => [value.floorId, value]));
  for (const [floorId, anchor] of sourceAnchorsByFloor) add(summaryByFloor.get(floorId), anchor);

  const containmentByChild = new Map();
  for (const edge of allHistory.filter(value => value.kind === 'spatialContainment' && value.placeEntityId && value.parentEntityId)) {
    const edges = containmentByChild.get(edge.placeEntityId) ?? []; edges.push(edge); containmentByChild.set(edge.placeEntityId, edges);
  }
  const ancestorQueue = [];
  for (const anchor of selectedHistory) {
    const seq = Number(anchor.sourceAssistantSeq ?? anchor.assistantSeq);
    if (!Number.isSafeInteger(seq)) continue;
    if (anchor.kind === 'spatialPosition' && anchor.placeEntityId) ancestorQueue.push({ placeId: anchor.placeEntityId, anchor, anchorSeq: seq, path: new Set([anchor.placeEntityId]) });
    if (anchor.kind === 'spatialContainment' && anchor.parentEntityId) ancestorQueue.push({ placeId: anchor.parentEntityId, anchor, anchorSeq: seq, path: new Set([anchor.placeEntityId, anchor.parentEntityId]) });
  }
  const visitedAncestors = new Set();
  while (ancestorQueue.length) {
    const { placeId, anchor, anchorSeq, path } = ancestorQueue.shift();
    const visitKey = `${placeId}|${anchor.floorId}|${anchor.sourceFloorId ?? ''}|${anchorSeq}`;
    if (visitedAncestors.has(visitKey)) continue;
    visitedAncestors.add(visitKey);
    const eligible = (containmentByChild.get(placeId) ?? []).filter(edge => Number.isSafeInteger(edge.sourceAssistantSeq) && edge.sourceAssistantSeq <= anchorSeq)
      .sort((a, b) => b.sourceAssistantSeq - a.sourceAssistantSeq || b.assistantSeq - a.assistantSeq || b._sourceOrder - a._sourceOrder);
    const latest = eligible[0];
    if (!latest || path.has(latest.parentEntityId)) continue;
    const alreadySelected = selectedStableKeys.has(stableKeyFor(latest)) || result.some(value => stableKeyFor(value) === stableKeyFor(latest));
    if (!alreadySelected && !add(latest, anchor)) continue;
    ancestorQueue.push({ placeId: latest.parentEntityId, anchor, anchorSeq, path: new Set([...path, latest.parentEntityId]) });
  }
  return result.sort((a, b) => a.assistantSeq - b.assistantSeq || String(a.floorId ?? '').localeCompare(String(b.floorId ?? '')) || a._sourceOrder - b._sourceOrder);
}

function* expandLinkedCse({ source, historyContext, selectedHistory, linkedHistory, selectedCse, excludedCse = [], changeRank }) {
  if (!selectedCse.length) return [];
  const history = [...selectedHistory, ...linkedHistory];
  if (!history.length) return [];
  const memoryByFloor = new Map(historyContext.oldMemories.map(memory => [memory.floorId, memory]));
  const involvedIds = new Set();
  for (const value of history) {
    for (const id of String(value._subjectKey ?? '').split(',').filter(Boolean)) involvedIds.add(id);
    for (const participant of memoryByFloor.get(value.rawWitness?.memoryFloorId ?? value.floorId)?.participants ?? []) if (participant.entityId) involvedIds.add(participant.entityId);
  }
  if (!involvedIds.size) return [];
  const changes = yield* cseChangeCandidates(source, involvedIds, new Map(source.entities.map(entity => [entity.entityId, entity])));
  const selectedBySubject = bySubject(selectedCse);
  const selectedKeys = new Set(selectedCse.map(cseStableKey));
  const excludedValues = excludedCse.map(value => value?.value ?? value).filter(Boolean);
  const excludedKeys = new Set(excludedCse.map(value => value?.stableKey ?? cseStableKey(value?.value ?? value)));
  const chainAnchor = value => selectedBySubject.get(value.subjectEntityId)?.find(selected => {
    if (selected.subjectEntityId !== value.subjectEntityId || selected.layer !== value.layer) return false;
    if (selected.action === 'remove' && value.action === 'add' && closedCseSnapshot(value, selected)) return false;
    if (selected._recallCseKind !== 'change' && !selected.deltaId) return sameStateSource(value.after, selected);
    return sameStateSource(value.after, selected.before) || sameStateSource(value.before, selected.after);
  });
  // A link requires an existing anchor. If any exist, rank the original
  // complete corpus, including every non-matching row, before taking links.
  const links = [];
  for (const [index, value] of changes.entries()) {
    if (index % 32 === 0) yield;
    const adjacent = chainAnchor(value);
    if (adjacent) links.push({ index, adjacent });
  }
  if (!links.length) return [];
  const candidates = yield* scoreSteps(changes, historyContext.queries, { keepUnmatched: true, rank: changeRank });
  const linked = [];
  for (const [position, { index, adjacent }] of links.entries()) {
    if (position % 32 === 0) yield;
    const value = candidates[index];
    const key = cseStableKey(value);
    if (selectedKeys.has(key) || excludedKeys.has(key) || excludedValues.some(excluded => materiallySame(value, excluded))) continue;
    linked.push({ ...value, score: Math.max(Number(value.score) || 0, Number(adjacent.score) || 0), _relationEvidence:'source', _relationAnchorCseKey:cseStableKey(adjacent) });
  }
  return linked.sort(relationAnchorOrder);
}

function* buildStorylinePlan({ context, history, states, changes }) {
  if (!context || (!history.length && !states.length && !changes.length)) {
    return { storylines: [], history: [], states: [], changes: [] };
  }
  // These memo tables belong to this plan only; later plans can have a different history corpus and rarity boundary.
  const compactByText = new Map();
  const compactForPlan = value => {
    const text = String(value ?? '');
    if (compactByText.has(text)) return compactByText.get(text);
    const result = compact(text);
    compactByText.set(text, result);
    return result;
  };
  const preparedByValue = new WeakMap();
  const prepareForPlan = value => {
    if (!value || typeof value !== 'object') return prepareMaterial(value, compactForPlan);
    if (preparedByValue.has(value)) return preparedByValue.get(value);
    const prepared = prepareMaterial(value, compactForPlan);
    preparedByValue.set(value, prepared);
    return prepared;
  };
  const sameMaterial = (left, right) => materiallySame(left, right, prepareForPlan);
  const entityTokens = new Set();
  const searchableEntityLabels = [];
  let labelCount = 0;
  for (const [entityId, entity] of context.entityById) for (const label of entityLabels(entity)) {
    if (labelCount++ % 64 === 0) yield;
    tokenizeRecallText(label).forEach(token => entityTokens.add(token));
    const compactLabel = compactForPlan(label);
    if (entity.entityType !== 'person' && !genericAlias(label) && compactLabel.length >= 2) searchableEntityLabels.push({ entityId, compactLabel });
  }
  const people = recallPeopleDirectory(context.entityById.values());
  const memoryByFloor = new Map(context.oldMemories.map(memory => [memory.floorId, memory]));
  const recordsByValue = new WeakMap();
  const recordFor = value => {
    if (value && typeof value === 'object' && recordsByValue.has(value)) return recordsByValue.get(value);
    const memory = memoryByFloor.get(value.rawWitness?.memoryFloorId ?? value.floorId ?? value.sourceFloorId ?? value.before?.sourceFloorId ?? value.after?.sourceFloorId);
    const participants = new Set((memory?.participants ?? []).map(itemValue => itemValue.entityId).filter(Boolean));
    for (const entityId of String(value._subjectKey ?? '').split(',').filter(Boolean)) participants.add(entityId);
    for (const entityId of [value.subjectEntityId, value.towardEntityId, value.before?.towardEntityId, value.after?.towardEntityId].filter(Boolean)) participants.add(entityId);
    const relationText = value._rankText ?? value.text ?? `${value.before?.text ?? ''} ${value.after?.text ?? ''}`;
    for (const id of people.mentions(relationText)) participants.add(id);
    const compactText = compactForPlan(relationText);
    for (const { entityId, compactLabel } of searchableEntityLabels) {
      if (compactText.includes(compactLabel)) participants.add(entityId);
    }
    const record = { value, participants, tokens: relationTokens(relationText, entityTokens) };
    if (value && typeof value === 'object') recordsByValue.set(value, record);
    return record;
  };
  const keyFor = historyKeyLookup();
  const historyRecords = new Map();
  for (const value of history) {
    yield;
    historyRecords.set(keyFor(value), recordFor(value));
  }
  const queryRelationTokens = relationTokens(context.query, entityTokens);
  const documentFrequency = new Map();
  for (const record of historyRecords.values()) for (const token of record.tokens) documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
  const rareLimit = Math.max(2, Math.ceil(Math.max(1, history.length) * 0.25));
  const topicTerms = (left, right) => {
    const leftRecord = historyRecords.get(keyFor(left)) ?? recordFor(left);
    const rightRecord = historyRecords.get(keyFor(right)) ?? recordFor(right);
    const sharedPeople = setIntersection(leftRecord.participants, rightRecord.participants);
    const shared = setIntersection(leftRecord.tokens, rightRecord.tokens)
      .filter(token => token.length >= 2 && (documentFrequency.get(token) ?? Number.MAX_SAFE_INTEGER) <= rareLimit);
    const shorterSize = Math.max(1, Math.min(leftRecord.tokens.size, rightRecord.tokens.size));
    const sharedRatio = shared.length / shorterSize;
    const queryShared = shared.filter(token => queryRelationTokens.has(token) && !RELATION_GENERIC_ACTION_TOKENS.has(token));
    const strongSingle = shared.length === 1 && queryShared.length === 1 && sharedRatio >= 0.25;
    const sameFloorQueryEvidence = left.floorId && left.floorId === right.floorId && queryShared.length >= 2;
    const strongTopicOnly = !sharedPeople.length
      && queryShared.length >= 2 && shared.length >= 2 && (sharedRatio >= 0.25 || sameFloorQueryEvidence);
    const sharedPeopleTopic = sharedPeople.length && queryShared.length > 0
      && ((shared.length >= 2 && sharedRatio >= 0.25) || strongSingle);
    const result = sharedPeopleTopic || strongTopicOnly ? shared : [];
    return result;
  };
  const lines = [];
  const assignedHistory = new Set();
  const addHistory = (line, value, terms = []) => {
    const key = keyFor(value);
    if (assignedHistory.has(key)) return false;
    line.history.push(value); line.historyTerms.set(key, terms); terms.forEach(term => line.terms.set(term, (line.terms.get(term) ?? 0) + 1)); assignedHistory.add(key); return true;
  };
  const newLine = (anchor, kind = 'direct') => {
    const line = { storylineId: `line-${lines.length + 1}`, kind, anchorKey: keyFor(anchor), history: [], states: [], changes: [], terms: new Map(), historyTerms: new Map() };
    lines.push(line); addHistory(line, anchor, anchor._relationTerms ?? []); return line;
  };
  const direct = history.filter(value => !value._relationEvidence).sort(relationAnchorOrder);
  const storylineAnchors = [...direct];
  const candidateLines = [];
  for (const [order, anchor] of storylineAnchors.entries()) {
    yield;
    const members = [], evidenceByKey = new Map();
    for (const value of history) {
      const key = keyFor(value);
      const exactLink = value._relationAnchorStableKey === keyFor(anchor);
      const same = sameMaterial(anchor, value);
      const evidence = value === anchor ? [] : (exactLink && value._relationTerms?.length ? value._relationTerms : topicTerms(anchor, value));
      if (value === anchor || exactLink || same || evidence.length) {
        members.push(value); evidenceByKey.set(key, evidence);
      }
    }
    const floorCount = new Set(members.map(value => value.floorId)).size;
    const relevance = members.slice().sort(relationAnchorOrder).slice(0, 4).reduce((sum, value) => sum + value.score, 0);
    const latestUserRelevance = Math.max(0, ...members.map(value => value.branchScores?.latestUser ?? 0));
    const anchorLatestUserRelevance = anchor.branchScores?.latestUser ?? 0;
    candidateLines.push({
      anchor,
      order,
      members,
      evidenceByKey,
      floorCount,
      latestUserRelevance,
      score: relevance + latestUserRelevance * 4 + anchorLatestUserRelevance * 2
        + Math.min(4, floorCount) * 0.8 + Math.min(8, members.length) * 0.08,
    });
  }
  candidateLines.sort((a, b) => relationAnchorOrder(a.anchor, b.anchor)
    || Number(b.floorCount >= 2) - Number(a.floorCount >= 2) || b.score - a.score || b.floorCount - a.floorCount || a.order - b.order);
  for (const candidate of candidateLines) {
    yield;
    if (lines.some(line => {
      const existingAnchor = line.history.find(value => keyFor(value) === line.anchorKey);
      return existingAnchor && (sameMaterial(candidate.anchor, existingAnchor) || topicTerms(candidate.anchor, existingAnchor).length);
    })) continue;
    const available = candidate.members.filter(value => !assignedHistory.has(keyFor(value)));
    if (new Set(available.map(value => value.floorId)).size < 2) continue;
    const anchor = available.includes(candidate.anchor) ? candidate.anchor : available.slice().sort(relationAnchorOrder)[0];
    const kind = available.some(value => ['commitment', 'openLoop'].includes(value.kind)) ? 'continuity' : 'direct';
    const line = newLine(anchor, kind);
    if (!line) break;
    for (const value of available) if (value !== anchor) addHistory(line, value, candidate.evidenceByKey.get(keyFor(value)) ?? []);
  }
  // Attach remaining material only when an existing line has explicit source or topic evidence.
  for (const value of history) {
    yield;
    if (assignedHistory.has(keyFor(value))) continue;
    let match = value._relationAnchorStableKey ? lines.find(line => line.history.some(itemValue => keyFor(itemValue) === value._relationAnchorStableKey)) : null;
    let terms = value._relationTerms ?? [];
    if (!match) for (const line of lines) {
      const anchor = line.history.find(existing => keyFor(existing) === line.anchorKey);
      if (!anchor) continue;
      if (sameMaterial(value, anchor)) { match = line; break; }
      const evidence = topicTerms(value, anchor);
      if (evidence.length) { match = line; terms = evidence; break; }
    }
    if (match) addHistory(match, value, terms);
  }
  // Keep one directly relevant unresolved item when the multi-node lines did not already retain one.
  for (const value of direct.filter(value => ['commitment', 'openLoop'].includes(value.kind))) {
    if (lines.some(line => line.history.some(itemValue => ['commitment', 'openLoop'].includes(itemValue.kind)))) break;
    if (assignedHistory.has(keyFor(value))) continue;
    const line = newLine(value, 'continuity');
    if (!line) break;
    for (const related of direct) {
      if (assignedHistory.has(keyFor(related))) continue;
      const evidence = topicTerms(value, related);
      if (sameMaterial(value, related) || evidence.length) addHistory(line, related, evidence);
    }
  }
  for (const value of history) {
    yield;
    if (assignedHistory.has(keyFor(value))) continue;
    const line = newLine(value, value._relationEvidence === 'source' ? 'source' : value._relationEvidence === 'topic' ? 'topic' : ['commitment', 'openLoop'].includes(value.kind) ? 'continuity' : 'direct');
    if (!line) break;
    for (const related of history) {
      if (assignedHistory.has(keyFor(related))) continue;
      const exactLink = related._relationAnchorStableKey === keyFor(value);
      const evidence = exactLink && related._relationTerms?.length ? related._relationTerms : topicTerms(value, related);
      if (sameMaterial(value, related) || evidence.length) addHistory(line, related, evidence);
    }
  }
  const lineForCse = value => {
    if (value._relationAnchorCseKey) {
      const anchorLine = lines.find(line => line.changes.some(item => cseStableKey(item) === value._relationAnchorCseKey));
      if (anchorLine) return anchorLine;
    }
    const sourceFloors = new Set([value.floorId, value.sourceFloorId, value.before?.sourceFloorId, value.after?.sourceFloorId].filter(Boolean));
    const cseRecord = recordFor(value);
    for (const line of lines) {
      if (!line.history.length) {
        const sourceKeys = candidate => new Set([
          candidate.stateId, candidate.sourceFloorId, candidate.sourceDeltaId, candidate.deltaId,
          candidate.before?.stateId, candidate.before?.sourceFloorId, candidate.before?.sourceDeltaId,
          candidate.after?.stateId, candidate.after?.sourceFloorId, candidate.after?.sourceDeltaId,
        ].filter(Boolean));
        const candidateKeys = sourceKeys(value);
        const relatedCse = [...line.states, ...line.changes].some(existing => {
          if (existing.subjectEntityId !== value.subjectEntityId) return false;
          if (setIntersection(candidateKeys, sourceKeys(existing)).length) return true;
          const existingRecord = recordFor(existing);
          const shared = setIntersection(cseRecord.tokens, existingRecord.tokens).filter(token => token.length >= 2);
          const shorterSize = Math.max(1, Math.min(cseRecord.tokens.size, existingRecord.tokens.size));
          return shared.length >= 2 && shared.length / shorterSize >= 0.25;
        });
        if (relatedCse) return line;
      }
      for (const itemValue of line.history) {
        const itemRecord = historyRecords.get(keyFor(itemValue));
        if (!itemRecord) continue;
        if (sourceFloors.has(itemValue.floorId) && itemValue._relationEvidence === 'source' && itemValue._relationAnchorFloorId === itemValue.floorId) return line;
        const sharedPeople = setIntersection(cseRecord.participants, itemRecord.participants);
        if (!sharedPeople.length) continue;
        if (sourceFloors.has(itemValue.floorId) && sameMaterial(value, itemValue)) return line;
        const shared = setIntersection(cseRecord.tokens, itemRecord.tokens)
          .filter(token => token.length >= 2 && (documentFrequency.get(token) ?? Number.MAX_SAFE_INTEGER) <= rareLimit);
        const shorterSize = Math.max(1, Math.min(cseRecord.tokens.size, itemRecord.tokens.size));
        const sharedRatio = shared.length / shorterSize;
        const strongSingle = shared.length === 1 && queryRelationTokens.has(shared[0]) && !RELATION_GENERIC_ACTION_TOKENS.has(shared[0]);
        if ((shared.length >= 2 && sharedRatio >= 0.25) || (strongSingle && sharedRatio >= 0.25)) return line;
      }
    }
    return null;
  };
  const neutralCseLine = () => lines.find(line => line.kind === 'source' && !line.history.length)
    ?? (() => {
      const line = { storylineId: `line-${lines.length + 1}`, kind: 'source', anchorKey: null, history: [], states: [], changes: [], terms: new Map(), historyTerms: new Map() };
      lines.push(line);
      return line;
    })();
  for (const value of changes) {
    yield;
    let line = lineForCse(value);
    if (!line) line = neutralCseLine();
    if (line) line.changes.push(value);
  }
  for (const value of states) {
    yield;
    let line = lineForCse(value);
    if (!line) line = neutralCseLine();
    if (line) line.states.push(value);
  }
  const publicLines = lines.map(line => {
    const terms = [...line.terms].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0], 'zh-CN')).map(([term]) => clean(term, 48)).filter(Boolean);
    const displayTerms = terms.filter(term => queryRelationTokens.has(term) && !RELATION_GENERIC_ACTION_TOKENS.has(term)
      && (/[A-Za-z0-9]/u.test(term) || [...term].length >= 3)).slice(0, 2);
    const cseOnly = !line.history.length && (line.states.length || line.changes.length);
    const sourceLinked = line.history.some(value => value._relationEvidence === 'source');
    const topicLinked = line.history.some(value => value._relationEvidence === 'topic') || terms.length;
    const kinds = new Set(line.history.map(value => value.kind));
    const title = cseOnly ? '相关人物状态补充'
      : displayTerms.length ? `“${displayTerms.join('、')}”相关旧事`
        : (line.states.length || line.changes.length) ? '人物状态与相关旧事'
        : kinds.has('openLoop') && kinds.size > 1 ? '相关未决事项与背景'
          : line.kind === 'continuity' ? (kinds.has('openLoop') ? '相关未决事项' : '相关承诺')
            : sourceLinked ? '来源关联旧事'
              : [...kinds].some(kind => ['thought', 'intention', 'privateCognition', 'observation'].includes(kind)) ? '认知与态度相关旧事'
                : '相关事件进展';
    const basis = cseOnly
      ? '当前输入直接匹配以下已有人物状态材料；各条按真实来源时间排列，不表示彼此存在因果。'
      : topicLinked
      ? `${displayTerms.length ? `同一人物与当前输入中的具体主题词“${displayTerms.join('、')}”共同出现` : '材料包含同一人物与重复的具体主题词'}；按时间排列，不表示因果。`
      : sourceLinked ? '人物状态或变化记录引用这些来源；按时间排列，不表示因果。'
        : line.kind === 'continuity' ? `当前输入直接匹配这条已存${kinds.has('openLoop') ? '未决事项' : '承诺'}；作为单节点补充保留，不表示完整因果线。`
          : '当前输入直接匹配这些已存材料；若只有单节点，它只是补充背景。';
    return { storylineId: line.storylineId, title, basis };
  });
  const decorate = (value, line) => ({ ...value, _storylineId: line.storylineId });
  const historySelectionOrder = line => {
    const chronological = [...line.history].sort((a, b) => a.assistantSeq - b.assistantSeq || a._sourceOrder - b._sourceOrder);
    const anchor = line.history.find(value => keyFor(value) === line.anchorKey);
    return [...new Set([anchor, chronological.at(-1), chronological[0], ...[...line.history].sort(relationAnchorOrder)].filter(Boolean))];
  };
  return {
    storylines: publicLines,
    history: lines.flatMap(line => historySelectionOrder(line).map(value => decorate(value, line))),
    states: lines.flatMap(line => line.states.map(value => decorate(value, line))),
    changes: lines.flatMap(line => line.changes.map(value => decorate(value, line))),
  };
}

function manualKnowledgeBoundary(value, entityById) {
  const manualNames = new Map(value.kind === 'manualArtifact' ? value.knownEntityNames ?? [] : []);
  const known = [...(value.knownEntityIds ?? [])].filter(id => entityById.get(id)?.entityType === 'person' || manualNames.has(id))
    .map(id => manualNames.get(id) ?? entityName(id, entityById));
  return known.length ? { text: `知情：${known.join('、')}；不知情：其余人物`, candidate: `；知情：${known.join('、')}；不知情：其余人物` }
    : { text: '知情：无；不知情：全部人物', candidate: '；知情：无；不知情：全部人物' };
}

function historyCandidateText(value, entityById, originByFloor = new Map()) {
  if (value._placeMembers) return `地点资料：${placeRecallText(value._placeMembers)}`;
  if (value.kind === 'placeFoundation') return `地点基础资料（${value.source?.kind === 'worldbook' ? '世界书设定' : '已存正文'}）：${value.text}`;
  if (value.kind === 'manualPlace') return `当前地点事实（人工资料）：${value.text}`;
  if (value.kind === 'manualArtifact') {
    const speaker = value.speakerEntityId ? `；已知说话人：${entityName(value.speakerEntityId, entityById)}` : '';
    const knowledge = manualKnowledgeBoundary(value, entityById).candidate;
    const summary = value._summary ? `；该楼已有摘要：${value._summary}` : '';
    const time = formatChronologyAnchor(value._chronology ?? []);
    return `来源楼 AI #${value.assistantSeq}${time ? `（${time}）` : ''}${speaker}${knowledge}${summary}\n载体：${value.carrier}\n原文全文：\n${value.exactText}`;
  }
  const chronology = formatChronologyAnchor(value._chronology ?? []);
  const seqs = value.sourceAssistantSeqs ?? [];
  const floorLabel = seqs.length > 1 ? `AI #${seqs[0]}–#${seqs.at(-1)}` : `AI #${historicalPlaceSourceSeq(value) ?? value.assistantSeq}`;
  const sourceFloors = historicalPlaceSourceSeq(value) !== null && value.sourceFloorId ? [value.sourceFloorId] : value.sourceFloorIds ?? (value.floorId ? [value.floorId] : []);
  const origin = sourceFloors.map(id => originByFloor.get(id)).find(Boolean);
  const originCopy = origin ? `来源聊天第 ${origin.sourceMessageIndex} 楼 · ` : '';
  const source = `${originCopy}${floorLabel}${chronology ? `（${chronology}）` : ''}`;
  const names = ids => [...new Set((ids ?? []).filter(Boolean))].map(id => entityName(id, entityById)).join('、');
  let boundary = '客观剧情事实';
  if (value.category === 'narrative') boundary = '叙事回顾';
  else if (value.category === 'private') boundary = `私有资料；知情：${entityName(value.ownerEntityId, entityById)}`;
  else if (value.category === 'transfer' || value.category === 'shared') {
    const prefix = value.category === 'transfer' ? '信息传递；' : '已表达信息。';
    boundary = `${prefix}${historyExpressionBoundary(value, entityById)}`;
  }
  else if (value.kind === 'placeFeature') boundary = '当前地点设施';
  else if (value.kind === 'placeScene') boundary = '当时现场';
  else if (value.kind === 'placeDescription') boundary = '历史地点描述；持续性未分类';
  else if (value.kind === 'spatialRelation') boundary = '当时空间关系';
  else if (value.kind === 'action') boundary = `行动；主体 ${entityName(value.actorEntityId, entityById)}${names(value.targetEntityIds) ? `；对象 ${names(value.targetEntityIds)}` : ''}`;
  else if (value._subjectKey && value._entityText) boundary += `；相关人物 ${entityNameText(value._subjectKey.split(','), entityById, false)}`;
  return `${source}｜${boundary}｜类型 ${value.kind}｜${value.text}`;
}

function correctionTextFor(value, context) {
  const corrected = value.kind === 'summary' || value.placeCorrectionEligible ? context.placeCorrections?.get(value.floorMemoryId) : null;
  return corrected?.length ? `\n当前地点资料：${groupRecallPlaces(corrected).map(items => placeRecallText(items)).join('；')}` : '';
}

export function buildRecallHistoryCandidatePool(options) {
  return finishRecallWork(historyPoolSteps(options));
}

// 同题短摘要挤满候选时，从各段旧事中找与当前提问相关、又能补充不同内容的摘要。
function* diverseHistorySummaries(ranked, candidates, firstByFloor, limit) {
  const summaries = ranked.filter(value => value.kind === 'summary' && value.branchScores?.latestUser > 0);
  if (!limit || summaries.length <= candidates.length) return [];
  const covered = new Set(candidates.flatMap(row => tokenizeRecallText(row.value._rankText)));
  const first = summaries.reduce((min, value) => Math.min(min, value.assistantSeq), Infinity);
  const last = summaries.reduce((max, value) => Math.max(max, value.assistantSeq), first);
  const winners = new Map();
  for (const [index, value] of summaries.entries()) {
    if (index % 32 === 0) yield;
    if (firstByFloor.has(value.floorId)) continue;
    const terms = new Set(tokenizeRecallText(value._rankText));
    let novel = 0;
    for (const term of terms) if (!covered.has(term)) novel++;
    if (!novel) continue;
    const score = value.branchScores.latestUser * novel / terms.size;
    const period = Math.floor((value.assistantSeq - first) * limit / (last - first + 1));
    if (score > (winners.get(period)?.score ?? 0)) winners.set(period, { value, score });
  }
  return [...winners.values()].sort((a, b) => b.score - a.score).map(row => row.value);
}

export function* historyPoolSteps({ source, queryContext, historyContext = null, normalizeHistory = compact, maxCandidates = MAX_LLM_HISTORY_CANDIDATES, maxCharacters = MAX_LLM_HISTORY_CHARACTERS } = {}) {
  const context = historyContext ?? historySelectionContext(source, queryContext);
  const itemLimit = Math.max(0, Math.min(MAX_LLM_HISTORY_CANDIDATES, Math.floor(Number(maxCandidates) || 0)));
  const charLimit = Math.max(0, Math.min(MAX_LLM_HISTORY_CHARACTERS, Math.floor(Number(maxCharacters) || 0)));
  if (!context || itemLimit === 0 || charLimit === 0) return Object.freeze({ candidates: Object.freeze([]), text: '', limits: Object.freeze({ maxCandidates: itemLimit, maxCharacters: charLimit, actualCandidates: 0, actualCharacters: 0 }) });
  const seen = new Set();
  const originByFloor = new Map((source?.bodyMatchRefs ?? []).filter(ref => ref.frozen && ref.sourceOrigin).map(ref => [ref.floorId, ref.sourceOrigin]));
  const values = [];
  let scanned = 0;
  for (const value of [...context.direct, ...context.adjacent]) {
    if (scanned++ % 64 === 0) yield;
    const key = duplicateKeyUsing(value, normalizeHistory);
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(value);
  }
  for (const value of context.manualArtifacts ?? []) {
    const key = `artifact|${value.anchorId}`;
    if (seen.has(key)) continue;
    seen.add(key); values.push(value);
  }
  const groupOrder = ['summary', 'continuity', 'fact'];
  const candidates = [], lines = [], groupCharacters = { summary: 0, continuity: 0, fact: 0 };
  const addedValues = new Set();
  const totalCharacters = () => lines.reduce((sum, line) => sum + line.length, 0) + Math.max(0, lines.length - 1);
  const tryAdd = value => {
    if (candidates.length >= itemLimit || addedValues.has(value)) return false;
    const group = value._poolGroup ?? 'fact';
    const key = `R${candidates.length + 1}`;
    const text = historyCandidateText(value, context.entityById, originByFloor) + correctionTextFor(value, context);
    const line = `${key}｜${text}`;
    const separator = lines.length ? 1 : 0;
    if (totalCharacters() + separator + line.length > charLimit) return false;
    lines.push(line); groupCharacters[group] += (groupCharacters[group] ? 1 : 0) + line.length;
    candidates.push(Object.freeze({ key, stableKey: historyStableKey(value), source: group, sourceKind: value.kind === 'manualArtifact' ? 'manualArtifact' : value._adjacentSummary ? 'adjacent' : 'matched', text, value }));
    addedValues.add(value);
    return true;
  };
  const pendingSourceIds = new Set((source?.qianshiCandidates ?? []).filter(candidate => candidate.kind === 'pending')
    .flatMap(candidate => candidate.sourceFloorIds ?? []));
  const preferredSummaryByFloor = new Map();
  if (pendingSourceIds.size) {
    const memoryById = new Map(context.oldMemories.map(memory => [memory.floorMemoryId, memory]));
    for (const value of values) {
      if (value.kind !== 'summary') continue;
      const memory = memoryById.get(value.floorMemoryId);
      if ((memory?.sourceFloorIds ?? [value.floorId]).some(id => pendingSourceIds.has(id))) preferredSummaryByFloor.set(value.floorId, value);
    }
  }
  const rankedValues = yield* orderRecallRows(values, relationAnchorOrder);
  // Give each eligible source floor its best-ranked fitting item before filling remaining slots with same-floor details.
  const firstByFloor = new Set();
  for (const value of rankedValues) {
    if (scanned++ % 32 === 0) yield;
    if (candidates.length >= itemLimit) break;
    const floorId = value.floorId ?? value.sourceFloorId ?? historyStableKey(value);
    if (firstByFloor.has(floorId)) continue;
    // 仅在该楼原先的位置优先展示事项来源摘要；资格、全局顺序及预算不变。
    const summary = preferredSummaryByFloor.get(floorId);
    if (summary && tryAdd(summary) || tryAdd(value)) firstByFloor.add(floorId);
  }
  for (const value of rankedValues) {
    if (scanned++ % 32 === 0) yield;
    if (candidates.length >= itemLimit) break;
    tryAdd(value);
  }
  // 为真实回查增加少量来源摘要，沿用原 R 数量与字符预算；人工原件保持原位置。
  const relationLimit = Math.min(6, Math.floor(itemLimit / 6));
  const relationSummaries = (context.relationSummaries ?? []).slice(0, relationLimit);
  const protectedKeys = new Set(relationSummaries.map(historyStableKey));
  const diverseSummaries = candidates.length === itemLimit
    ? yield* diverseHistorySummaries(rankedValues, candidates, firstByFloor, relationLimit) : [];
  const queryTerms = new Set(tokenizeRecallText(queryContext?.latestUserText || context.query));
  for (const value of [...relationSummaries, ...diverseSummaries]) {
    const stableKey = historyStableKey(value);
    if (candidates.some(candidate => candidate.stableKey === stableKey || duplicateKey(candidate.value) === duplicateKey(value))) continue;
    if (tryAdd(value)) continue;
    const text = historyCandidateText(value, context.entityById, originByFloor) + correctionTextFor(value, context);
    for (let index = candidates.length - 1; index >= Math.max(0, candidates.length - relationLimit); index--) {
      const previous = candidates[index];
      if (previous.sourceKind === 'manualArtifact' || previous.value._summarySource === 'user' || protectedKeys.has(previous.stableKey)) continue;
      if (!protectedKeys.has(stableKey)) {
        // 仅替换前面已有相似内容的摘要，保留原条目命中的提问词。
        if (previous.value.kind !== 'summary' || preferredSummaryByFloor.has(previous.value.floorId)) continue;
        if (!candidates.slice(0, index).some(row => row.value.kind === 'summary' && materiallySame(row.value, previous.value))) continue;
        const terms = new Set(tokenizeRecallText(value._rankText));
        if (tokenizeRecallText(previous.value._rankText).some(term => queryTerms.has(term) && !terms.has(term))) continue;
      }
      const line = `${previous.key}｜${text}`;
      if (totalCharacters() - lines[index].length + line.length > charLimit) continue;
      candidates[index] = Object.freeze({ key: previous.key, stableKey, source: 'summary', sourceKind: 'matched', text, value });
      lines[index] = line;
      protectedKeys.add(stableKey);
      break;
    }
  }
  for (const group of groupOrder) {
    const groupLines = lines.filter((_, index) => candidates[index].source === group);
    groupCharacters[group] = groupLines.join('\n').length;
  }
  const formatted = lines.join('\n');
  return Object.freeze({
    candidates: Object.freeze(candidates),
    text: formatted,
    limits: Object.freeze({ maxCandidates: Math.max(itemLimit, candidates.length), maxCharacters: charLimit, actualCandidates: candidates.length, actualCharacters: formatted.length, groupCandidates: Object.freeze(Object.fromEntries(groupOrder.map(group => [group, candidates.filter(value => value.source === group).length]))), groupCharacters: Object.freeze({ ...groupCharacters }) }),
  });
}

const cseSidePayload = value => value ? {
  text: value.text,
  reason: value.reason,
  visibility: value.visibility,
  toward: value.toward ?? null,
  sourceAssistantSeq: value.sourceAssistantSeq ?? null,
  ...(value.origin === 'manual' ? { origin: value.origin } : {}),
} : null;

function cseCandidatePayload(candidate) {
  const value = candidate.value;
  if (candidate.source === 'current') return {
    key: candidate.key,
    kind: 'current',
    ...(value.origin === 'manual' ? { origin: value.origin } : {}),
    layer: value.layer,
    visibility: value.visibility,
    toward: value.toward ?? null,
    text: value.text,
    reason: value.reason,
    sourceAssistantSeq: value.sourceAssistantSeq ?? null,
  };
  return {
    key: candidate.key,
    kind: 'change',
    layer: value.layer,
    action: value.action,
    ...(value.origin === 'manual' ? { origin: value.origin } : {}),
    assistantSeq: value.assistantSeq,
    before: cseSidePayload(value.before),
    after: cseSidePayload(value.after),
  };
}

const cseLaneSource = (value, side) => JSON.stringify([value.subjectEntityId, value.layer, stateSourceKey(side)]);

// 移除的 before 保留了原始楼、状态和依据。只让同一份未改快照占一个选材键，
// 保留原变化供历史定位、回执验证和人工修改使用。
function closedCseSnapshot(start, end) {
  return end?.assistantSeq > start.assistantSeq && start.assistantSeq === start.after?.sourceAssistantSeq
    && ![start, end, start.after, end.before].some(item => item?.origin === 'manual')
    && sameStateSnapshot(start.after, end.before) && sameStateBody(start.after, end.before)
    && JSON.stringify(cseQuantificationFields(start.after, start.layer)) === JSON.stringify(cseQuantificationFields(end.before, end.layer));
}

function closedCseStarts(changes) {
  const ends = new Map(), starts = new Map();
  for (const change of changes) {
    if (change.action === 'remove' && change.before?.stateId) {
      ends.set(cseLaneSource(change, change.before), change);
    }
  }
  for (const change of changes) {
    if (change.action !== 'add' || !change.after?.stateId) continue;
    const end = ends.get(cseLaneSource(change, change.after));
    if (closedCseSnapshot(change, end)) starts.set(end, change);
  }
  return starts;
}

// 只从实际入池的旧事中定位人物。向量原文取可见片段，合并楼与同楼未命中分句不扩散。
function cseHistoryAnchors(historyCandidates, context, people) {
  const anchors = new Map(), evidence = new Map();
  const names = new Set();
  for (const labels of people.byId.values()) {
    for (const label of labels) for (const term of tokenizeRecallText(label)) names.add(term);
  }
  const latestTerms = relationTokens(context.queries.find(query => query.key === 'latestUser')?.text, names);
  for (const { value, key, sourceKind } of historyCandidates) {
    const semantic = sourceKind === 'semantic';
    const floorId = value.rawWitness?.memoryFloorId ?? value.sourceFloorId ?? value.floorId;
    if (!floorId || (value.sourceAssistantSeqs?.length ?? 0) > 1) continue;
    let subjects = value._subjectKey?.split(',').filter(Boolean) ?? [];
    let evidenceText = value._coreText ?? value.text;
    if (semantic) {
      const named = people.mentions(evidenceText);
      subjects = subjects.length ? subjects.filter(id => named.has(id)) : [...named];
    } else {
      if (sourceKind !== 'matched' || !subjects.length || !Object.entries(value.branchScores ?? {})
        .some(([branch, score]) => score > (value.entityBranchScores?.[branch] ?? 0) * 0.15)) continue;
      if (value.kind === 'summary') {
        const sentences = (value.text.match(/[^。！？!?\n]+/gu) ?? []).map((text, id) => ({ id, text }));
        const matching = rankRecallDocuments({ documents: sentences, queries: context.queries }).filter(row => row.score > 0);
        const segments = matching.map(row => sentences[row.id].text);
        evidenceText = segments.join(' ');
        const named = new Set(segments.flatMap(segment => [...people.mentions(segment)]));
        subjects = subjects.filter(id => named.has(id));
      }
    }
    if (!subjects.length) continue;
    evidence.set(key, { semantic, terms: relationTokens(evidenceText, names) });
    for (const id of subjects) {
      const anchor = JSON.stringify([floorId, id]);
      if (!anchors.has(anchor)) anchors.set(anchor, []);
      anchors.get(anchor).push(key);
    }
  }
  // 本轮独立内容与同源补证共用一次分词。仅有姓名重合时仍按人物方向竞争。
  return (value, floor, earlierFloor, supported) => {
    const lookup = id => anchors.get(JSON.stringify([id, value.subjectEntityId]));
    const keys = lookup(floor) ?? (earlierFloor && lookup(earlierFloor));
    const latest = value.branchScores.latestUser ?? 0;
    const contentMatch = supported && latest > (value.entityBranchScores.latestUser ?? 0) * 0.15;
    if (!contentMatch && !keys) return {};
    if (!keys) return { direct: matchesRelationTerms(value._rankText, latestTerms) ? latest : 0 };
    const terms = [...relationTokens(value._rankText, names)];
    const direct = contentMatch && terms.some(term => latestTerms.has(term)) ? latest : 0;
    const matched = keys.filter(key => terms.some(term => evidence.get(key).terms.has(term)));
    if (!matched.length) return !value.score && value.before && value.after ? { keys } : { direct };
    return { direct, keys: matched, semantic: matched.find(key => evidence.get(key).semantic) };
  };
}

export function buildRecallCseCandidatePool(options) {
  return finishRecallWork(csePoolSteps(options));
}

export function* csePoolSteps({ source, queryContext, cseContext = null, historyCandidates = [], maxCandidates, maxCharacters = MAX_LLM_CSE_CHARACTERS } = {}) {
  const context = cseContext ?? cseSelectionContext(source, queryContext);
  const itemLimit = Math.max(0, Math.min(MAX_LLM_CSE_CANDIDATES, Math.floor(Number(maxCandidates === undefined ? MAX_LLM_CSE_CANDIDATES : maxCandidates) || 0)));
  const charLimit = Math.max(0, Math.min(MAX_LLM_CSE_CHARACTERS, Math.floor(Number(maxCharacters) || 0)));
  const empty = () => Object.freeze({ candidates: Object.freeze([]), groups: Object.freeze([]), text: '', limits: Object.freeze({ maxCandidates: itemLimit, maxCharacters: charLimit, actualCandidates: 0, actualCharacters: 0, currentCandidates: 0, changeCandidates: 0 }) });
  if (!context || itemLimit === 0 || charLimit === 0) return empty();
  function* unique(values) {
    const seen = new Set(), result = [];
    for (let i = 0; i < values.length; i++) {
      if (i && i % 128 === 0) yield;
      const value = values[i], key = cseStableKey(value);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(value);
    }
    return result;
  }
  const people = recallPeopleDirectory(context.entityById.values());
  const { direction, latest, closing } = foregroundCseDirections(queryContext, context.entityById, people);
  const through = source.coverage?.cseThroughAssistantSeq;
  const orderOf = orderLookup(context.entityOrder);
  const findAnchor = cseHistoryAnchors(historyCandidates, context, people);
  const changes = yield* unique(context.changes);
  yield;
  const starts = closedCseStarts(changes);
  const closed = new Set(starts.values());
  const priorityOrder = [];
  // 同向现态以最新实际记录为时间参照。较早的明确命中继续按相关性竞争，
  // 已结束过程以起止两侧中较强的一次命中排序。
  const leads = new Map();
  function consider(value, kind) {
    const current = kind === 'current';
    const turn = Boolean(value.before && value.after && !sameStateBody(value.before, value.after));
    const target = value.towardEntityId ?? value.after?.towardEntityId ?? value.before?.towardEntityId;
    const seq = current ? value.sourceAssistantSeq : value.assistantSeq;
    const fresh = Number.isSafeInteger(seq) && seq <= through && seq > through - RECENT_CONTINUITY_FLOORS;
    const strength = direction(value.subjectEntityId, target);
    const named = latest.has(value.subjectEntityId);
    const floorId = current ? value.sourceFloorId : value.floorId;
    const start = starts.get(value);
    const supported = current || turn;
    const { keys, direct, semantic } = findAnchor(value, floorId, start?.floorId, supported);
    const recent = fresh && (strength || closing.has(value.subjectEntityId));
    const identified = named || strength >= 2 || recent;
    const eligible = value.score || start?.score || supported && (identified || keys)
      || named && !target || strength && !start;
    if (!eligible) return;
    const anchor = start && relationAnchorOrder(start, value) < 0 ? start : value;
    const entry = { source: kind, value, ...(keys ? { historyKeys: keys } : {}), direction: strength,
      seq, fresh, supported, named, target, anchor, direct, semantic };
    priorityOrder.push(entry);
    if (supported && (strength >= 2 || recent || named && !target)) {
      const lane = JSON.stringify([kind, value.subjectEntityId, target]);
      const previous = leads.get(lane);
      if (!previous || seq > (previous.seq ?? 0)) leads.set(lane, entry);
    }
  }
  for (const [index, state] of (yield* unique(context.states)).entries()) {
    if (index && index % 128 === 0) yield;
    consider(state, 'current');
  }
  for (const [index, change] of changes.entries()) {
    if (index % 128 === 0) yield;
    if (!closed.has(change)) consider(change, 'change');
  }
  const leading = new Set(leads.values());
  const leadRank = entry => leading.has(entry) ? entry.direction + Number(entry.fresh || entry.named && !entry.target) : 0;
  const evidenceOrder = (a, b) => relationAnchorOrder(a.anchor, b.anchor)
    || orderOf(a.value.subjectEntityId) - orderOf(b.value.subjectEntityId);
  yield;
  priorityOrder.sort(evidenceOrder);
  yield;
  // 同一方向的近似描述共享关注度，其他方向、转折和人物自身仍有机会。
  const seen = new Map(), uses = new Map();
  for (const [i, entry] of priorityOrder.entries()) {
    if (i && i % 128 === 0) yield;
    const { source, value, target, supported, named, direction, historyKeys, anchor, semantic } = entry;
    const lane = JSON.stringify([source, value.subjectEntityId, target, supported]);
    const index = seen.get(lane) ?? 0;
    seen.set(lane, index + 1);
    const relevance = Math.max(anchor.branchScores.latestUser ?? 0, anchor.score);
    const use = semantic ? (uses.get(semantic) ?? 0) + 1 : 0;
    if (semantic) uses.set(semantic, use);
    const person = named || direction >= 2;
    // 人物身份、现态或转折、同源记录均以原实体分支的权重参与。
    const evidence = (Number(person) + Number(supported) + Number(Boolean(historyKeys))) * 0.15;
    // 当前内容独立竞争。每个向量片段只贡献一次完整命中，
    // 后续记录把递减的片段支持与本身相关性取平均，保留较强的独立依据。
    const support = use ? 1 / Math.sqrt(use) : 0;
    const semanticRank = use > 1 ? (support + relevance) / 2 : support;
    const diversity = Math.sqrt(1 + index);
    const direct = entry.direct ? entry.direct + evidence : 0;
    entry.rank = Math.max(direct, (relevance + evidence) / diversity, semanticRank + evidence / diversity);
  }
  yield;
  priorityOrder.sort((a, b) => leadRank(b) - leadRank(a) || b.rank - a.rank || evidenceOrder(a, b));
  yield;
  const followup = cseContinuity(context);
  const occupied = new Set();
  const currentPosition = orderLookup(priorityOrder.map(entry => entry.value));
  const candidates = [];
  const groupsFor = list => {
    const bySubject = new Map();
    for (const candidate of list) bySubject.set(candidate.value.subjectEntityId, [...(bySubject.get(candidate.value.subjectEntityId) ?? []), candidate]);
    const selectedSubjects = [...bySubject.keys()].sort((a, b) => {
      const left = orderOf(a), right = orderOf(b);
      return (left < 0 ? Number.MAX_SAFE_INTEGER : left) - (right < 0 ? Number.MAX_SAFE_INTEGER : right)
        || (context.entityById.get(a)?.displayName ?? '').localeCompare(context.entityById.get(b)?.displayName ?? '', 'zh-CN');
    });
    return selectedSubjects.map(subjectEntityId => {
      const entity = context.entityById.get(subjectEntityId);
      const items = bySubject.get(subjectEntityId).sort((a, b) => Number(a.source === 'change') - Number(b.source === 'change')
        || (a.source === 'change' ? a.value.assistantSeq - b.value.assistantSeq : currentPosition(a.value) - currentPosition(b.value)));
      return { subject: entity?.displayName ?? items[0].value.subject, specialRole: entity?.specialRole ?? 'none', items: items.map(candidate => {
        const item = cseCandidatePayload(candidate);
        if (candidate.source !== 'change') return item;
        const later = followup(candidate.value);
        const sibling = later && items.find(row => row.value === later);
        return sibling ? { ...item, laterKey: sibling.key } : item;
      }) };
    });
  };
  const append = entry => {
    const candidate = Object.freeze({ key: `C${candidates.length + 1}`, stableKey: cseStableKey(entry.value), source: entry.source, value: entry.value,
      ...(entry.historyKeys ? { historyKeys: Object.freeze(entry.historyKeys) } : {}) });
    if (JSON.stringify(groupsFor([...candidates, candidate])).length > charLimit) return false;
    candidates.push(candidate);
    return true;
  };
  for (const entry of priorityOrder) {
    yield;
    if (candidates.length >= itemLimit) break;
    if (occupied.has(entry.value)) continue;
    const later = entry.source === 'change' && entry.historyKeys ? followup(entry.value) : null;
    if (later && !occupied.has(later) && candidates.length + 2 <= itemLimit) {
      if (append({ value: later, source: 'current' })) {
        if (append(entry)) {
          occupied.add(later); occupied.add(entry.value);
          continue;
        }
        candidates.pop();
      }
    }
    if (candidates.length < itemLimit && append(entry)) occupied.add(entry.value);
  }
  if (!candidates.length) return empty();
  const groups = groupsFor(candidates);
  const text = JSON.stringify(groups);
  return Object.freeze({
    candidates: Object.freeze(candidates),
    groups: Object.freeze(groups.map(group => Object.freeze({ ...group, items: Object.freeze(group.items.map(item => Object.freeze(item))) }))),
    text,
    limits: Object.freeze({ maxCandidates: itemLimit, maxCharacters: charLimit, actualCandidates: candidates.length, actualCharacters: text.length, currentCandidates: candidates.filter(value => value.source === 'current').length, changeCandidates: candidates.filter(value => value.source === 'change').length }),
  });
}

export function selectRecall(options) {
  return finishRecallWork(selectionSteps(options));
}

// The bounded checker can stop at the existing generator boundaries even
// while preparing history or character scores. No provider is invoked.
export function* replayLocalSelection(options) {
  const {source,queryContext}=options;
  const historyContext=yield* historySelectionSteps(source,queryContext);
  const cseContext=yield* cseSelectionSteps(source,queryContext);
  return yield* selectionSteps({...options,historyContext,cseContext});
}

export function* selectionSteps(options = {}) {
  const { source, queryContext, historyContext: providedHistoryContext = null, cseContext: providedCseContext = null, changeRank, contextSize = 8192, recallTokenLimit = 8000, maxFloors = null, maxItems = null, selectedHistoryCandidates, selectedCseCandidates, selectedAnnualReminderIds, selectedOverdueReminderIds, excludedDeadlineIds = [], excludedHistoryCandidates = [], excludedCseCandidates = [], priorityCandidates = [], preferSummaryOverUnprioritizedRaw = false, reservedTokens = 0, reservedCharacters = 0 } = options;
  const emptyStages = input => Object.freeze({ input, candidates: 0, dropRecent: 0, dropPersistent: 0, dropVisibility: 0, selected: 0, recentSummaryCount: 0, distantHistoryItemCount: 0, linkedHistoryItemCount: 0, stateCount: 0, currentStateCount: 0, cseChangeCount: 0, linkedCseChangeCount: 0, budgetDroppedCount: 0, finalInjectionItemCount: 0 });
  if (source?.status !== 'ready') return Object.freeze({ status: 'empty', injectionText: '', floors: Object.freeze([]), states: Object.freeze([]), cseChanges: Object.freeze([]), timeDependencies: Object.freeze({ mode: 'selected', corrections: Object.freeze([]), reminders: Object.freeze([]) }), stages: emptyStages(0), skipReasons: Object.freeze(['sourceUnavailable']) });
  const query = clean(queryContext?.text, MAX_QUERY_CHARACTERS);
  if (!query) return Object.freeze({ status: 'empty', injectionText: '', floors: Object.freeze([]), states: Object.freeze([]), cseChanges: Object.freeze([]), timeDependencies: Object.freeze({ mode: 'selected', corrections: Object.freeze([]), reminders: Object.freeze([]) }), coverage: source.coverage, stages: Object.freeze({ ...emptyStages(0), candidates: source.floorMemories.length }), skipReasons: Object.freeze(['emptyQuery']) });
  const historyContext = providedHistoryContext ?? historySelectionContext(source, queryContext);
  const cseContext = providedCseContext ?? cseSelectionContext(source, queryContext);
  const oldMemories = historyContext.oldMemories;
  const entityById = historyContext.entityById;
  const explicitHistorySelection = Array.isArray(selectedHistoryCandidates);
  // The first component is only an inexpensive negative filter. Still compare
  // the full stable key, including the last match for duplicate source keys.
  const historicalByStableKey = new Map();
  if (explicitHistorySelection && selectedHistoryCandidates.length) {
    const prefix = key => String(key ?? '').split('|', 1)[0];
    const wanted = new Set(selectedHistoryCandidates.map(row => prefix(row?.stableKey ?? historyStableKey(row?.value ?? row))));
    for (const group of [historyContext.direct, historyContext.adjacent, historyContext.manualArtifacts ?? [], historyContext.relationSummaries ?? []]) {
      for (const [index, value] of group.entries()) {
        if (index % 128 === 0) yield;
        if (wanted.has(prefix(value.floorId))) historicalByStableKey.set(historyStableKey(value), value);
      }
    }
  }
  const historical = (explicitHistorySelection
    ? selectedHistoryCandidates.map(candidate => {
      const value = historicalByStableKey.get(candidate?.stableKey ?? historyStableKey(candidate?.value ?? candidate));
      return value?.kind === 'summary' && value._summarySource === 'ai' && candidate.summaryText
        ? { ...value, text: candidate.summaryText } : value;
    }).filter(Boolean)
    : historyContext.direct).map(value => ({ ...value, recallSection: 'distant' }));
  const explicitCseSelection = Array.isArray(selectedCseCandidates);
  const cseByStableKey = new Map();
  if (explicitCseSelection && selectedCseCandidates.length) {
    // Only selected keys can be read back. Use the first ID as a negative
    // filter, then compare the complete key. Keep the last match, even for
    // ambiguous IDs containing a separator.
    const wanted = new Set(selectedCseCandidates.map(row =>
      String(row?.stableKey ?? cseStableKey(row?.value ?? row)).split('|', 2)[1]));
    for (const group of [cseContext?.states ?? [], cseContext?.changes ?? []]) {
      for (const [index, value] of group.entries()) {
        if (index % 64 === 0) yield;
        const id = String((value._recallCseKind === 'change' ? value.deltaId : value.subjectEntityId) ?? '');
        if (!wanted.has(id.includes('|') ? id.split('|', 1)[0] : id)) continue;
        cseByStableKey.set(cseStableKey(value), value);
      }
    }
  }
  const selectedCse = explicitCseSelection
    ? selectedCseCandidates.map(value => cseByStableKey.get(value?.stableKey ?? cseStableKey(value?.value ?? value))).filter(Boolean)
    : null;
  const linkedHistory = expandLinkedHistory({ context: historyContext, selectedHistory: historical, selectedCse: selectedCse ?? [], excludedHistory: excludedHistoryCandidates })
    .map(value => ({ ...value, recallSection: 'distant' }));
  yield;
  const linkedCse = yield* expandLinkedCse({ source, historyContext, changeRank, selectedHistory: historical, linkedHistory, selectedCse: selectedCse ?? [], excludedCse: excludedCseCandidates });
  const stateRanked = explicitCseSelection ? selectedCse.filter(value => value._recallCseKind !== 'change') : (cseContext?.states ?? []);
  const laterKeys = new Map();
  if (explicitCseSelection && selectedCse.some(item => item.before && item.after)) {
    const followup = cseContinuity(cseContext);
    const excluded = new Set(excludedCseCandidates.map(row => row.stableKey ?? cseStableKey(row.value ?? row)));
    const included = new Set(stateRanked.map(cseStableKey));
    for (const anchor of selectedCse) {
      const later = followup(anchor);
      if (!later) continue;
      const key = cseStableKey(later);
      if (excluded.has(key)) continue;
      laterKeys.set(cseStableKey(anchor), key);
      if (!included.has(key)) {
        stateRanked.push({ ...later, _relationEvidence: 'source', _relationAnchorCseKey: cseStableKey(anchor) });
        included.add(key);
      }
    }
  }
  const changeRanked = explicitCseSelection ? [...selectedCse.filter(value => value._recallCseKind === 'change'), ...linkedCse] : [...(cseContext?.changes ?? []).filter(value => value.score > 0), ...linkedCse];
  const requestedItemLimit = Number.isSafeInteger(maxItems) && maxItems >= 0 ? maxItems : null;
  const allowedItems = requestedItemLimit ?? Number.MAX_SAFE_INTEGER;
  let dropPersistent = 0;
  const requested = [...historyContext.requested.summaries, ...(historyContext.requestedFragments ?? [])]
    .map(value => ({ ...value, score: 1, branchScores: {}, entityBranchScores: {}, summaryScores: {}, recallSection: 'distant', _storylineId: 'requested' }));
  const historyKeys = new Set(requested.map(duplicateKey));
  const recentHistoryBase = [...historyContext.recentSummaries].reverse().filter(value => {
    const key = duplicateKey(value);
    if (historyKeys.has(key)) { dropPersistent += 1; return false; }
    historyKeys.add(key);
    return true;
  });
  const candidateHistory = historical.filter(value => {
    const key = duplicateKey(value);
    if (historyKeys.has(key)) { dropPersistent += 1; return false; }
    historyKeys.add(key);
    return true;
  });
  const cseKeys = new Set();
  const eligibleStates = stateRanked.filter(value => {
    if (explicitCseSelection) return true;
    return value.score > 0;
  });
  const uniqueStates = eligibleStates.filter(value => {
    const key = cseDuplicateKey(value);
    if (cseKeys.has(key)) { dropPersistent += 1; return false; }
    cseKeys.add(key);
    return true;
  });
  const uniqueChanges = changeRanked.filter(value => {
    const key = cseDuplicateKey(value);
    if (cseKeys.has(key)) { dropPersistent += 1; return false; }
    cseKeys.add(key);
    return true;
  });
  const uniqueLinkedHistory = linkedHistory.filter(value => {
    const key = duplicateKey(value);
    if (historyKeys.has(key)) { dropPersistent += 1; return false; }
    historyKeys.add(key); return true;
  });
  const baseHistory = [...candidateHistory, ...uniqueLinkedHistory].sort(relationAnchorOrder);
  const storylinePlan = yield* buildStorylinePlan({ context: historyContext, history: baseHistory, states: uniqueStates, changes: uniqueChanges });
  const recentStoryline = recentHistoryBase.length ? Object.freeze({
    storylineId: 'recent', title: '近期剧情接续', basis: '最近的连续摘要按真实来源时间排列；与当前可见正文重复的楼已排除。',
  }) : null;
  const recentHistory = recentHistoryBase.map(value => ({ ...value, _storylineId: 'recent' }));
  const uniqueHistory = storylinePlan.history;
  const plannedStates = storylinePlan.states;
  const plannedChanges = storylinePlan.changes;
  const fixedStorylines = [
    ...(requested.length ? [{ storylineId: 'requested', title: '本轮点名的旧事', basis: '按用户本轮指定的酒馆楼号取材。' }] : []),
    ...(recentStoryline ? [recentStoryline] : []),
  ];
  let storylineDefinitions = [...fixedStorylines, ...storylinePlan.storylines];
  const requestedFloorLimit = Number.isSafeInteger(maxFloors) && maxFloors >= 0 ? maxFloors : null;
  const floorLimit = Math.min(requestedFloorLimit ?? Infinity, MAX_RECEIPT_FLOORS);
  const { characterLimit: charLimit, tokenLimit } = recallBudget(contextSize, { reservedTokens, reservedCharacters }, recallTokenLimit);
  const chosenTimeReminders = [];
  const chosenStates = [], chosenChanges = [], chosenRequested = [], chosenRecent = [], chosenDistant = [], chosenHistory = [], chosenFloorIds = new Set();
  const subjectOrder = new Map((source.entities ?? []).map((entity, index) => [entity.entityId, index]));
  let manualArtifactBudgetOmitted = false;
  // Reuse immutable projections only during trial budget renders of this selection.
  // Final storylines and returned items always go through the full conversion.
  let trialItems = new WeakMap();
  const project = value => {
    if (!trialItems) return publicItem(value);
    let item = trialItems.get(value);
    if (!item) { item = publicItem(value); trialItems.set(value, item); }
    return item;
  };
  const render = (states = chosenStates, changes = chosenChanges, history = chosenHistory) => {
    const floorMap = new Map();
    const selectedPlaces = history.filter(value => ['manualPlace','placeFoundation'].includes(value.kind)).flatMap(value => value._placeMembers ?? [value]).map(project);
    const relatedPlaces = history.filter(value => value.kind === 'summary' || value.placeCorrectionEligible)
      .flatMap(value => (historyContext.placeCorrections?.get(value.floorMemoryId) ?? [])
        .map(place => ({ ...place, correctionFloorIds: [value.floorId] })));
    const manualPlaces = mergeRecallPlaceRows(selectedPlaces, relatedPlaces);
    const explicitlySelectedPlaceIds = new Set(selectedPlaces.map(item => item.placeEntityId));
    const linkedPlaceCount = new Set(relatedPlaces.map(item => item.placeEntityId).filter(id => !explicitlySelectedPlaceIds.has(id))).size;
    for (const value of history.filter(value => !['manualPlace','placeFoundation'].includes(value.kind))) {
      const floor = floorMap.get(value.floorId) ?? { floorId: value.floorId, floorMemoryId: value.floorMemoryId, assistantSeq: value.assistantSeq, chronology: value._chronology ?? [], score: 0, reasons: new Set(), items: [] };
      if (!value.rawWitness && value._chronology?.length) floor.chronology = value._chronology;
      floor.score = Math.max(floor.score, value.score);
      floor.reasons.add(value.recallSection === 'recent' ? 'recentSummary' : value.kind);
      if (value._relationEvidence === 'source') floor.reasons.add('linkedSource');
      if (value._relationEvidence === 'topic') floor.reasons.add('linkedTopic');
      if (value._relationEvidence === 'nearby') floor.reasons.add('nearbyContext');
      if (value.truncated) floor.reasons.add('truncated');
      for (const [branch, branchScore] of Object.entries(value.branchScores)) if (branchScore > 0) floor.reasons.add(`bm25:${branch}`);
      if (Object.values(value.entityBranchScores).some(score => score > 0)) floor.reasons.add('entity');
      if (Object.values(value.summaryScores).some(score => score > 0)) floor.reasons.add('summary');
      floor.items.push(project(value));
      floorMap.set(value.floorId, floor);
    }
    const floors = [...floorMap.values()].map(floor => ({ ...floor, reasons: [...floor.reasons] })).sort((a, b) => a.assistantSeq - b.assistantSeq || String(a.floorId ?? '').localeCompare(String(b.floorId ?? '')));
    let publicStates = [...states]
      .sort((a, b) => (subjectOrder.get(a.subjectEntityId) ?? Number.MAX_SAFE_INTEGER) - (subjectOrder.get(b.subjectEntityId) ?? Number.MAX_SAFE_INTEGER)
        || a.layer.localeCompare(b.layer) || (a.sourceAssistantSeq ?? 0) - (b.sourceAssistantSeq ?? 0))
      .map(project);
    let publicChanges = [...changes]
      .sort((a, b) => (subjectOrder.get(a.subjectEntityId) ?? Number.MAX_SAFE_INTEGER) - (subjectOrder.get(b.subjectEntityId) ?? Number.MAX_SAFE_INTEGER)
        || a.assistantSeq - b.assistantSeq || a.layer.localeCompare(b.layer))
      .map(value => ({ ...project(value), floorId: value.floorId, assistantSeq: value.assistantSeq }));
    const activeIds = new Set([
      ...floors.flatMap(floor => floor.items.map(value => value.storylineId)),
      ...publicStates.map(value => value.storylineId),
      ...publicChanges.map(value => value.storylineId),
    ].filter(Boolean));
    const storylines = storylineDefinitions.filter(value => activeIds.has(value.storylineId));
    const locationReferences = [];
    let timeDependencies = { mode: 'selected', corrections: [], reminders: [] };
    const format = () => formatRecallInjection({ coverage: source.coverage, floors, manualPlaces, states: publicStates, cseChanges: publicChanges, entityById, storylines, locationReferences, timeProjection: source.timeProjection, timeReminders: chosenTimeReminders, timeDependencies });
    let text = format();
    // The outer check always tests the final text. A second count is only
    // needed when dropping quantification can actually change that text.
    if ((publicStates.some(value => value.quantification) || publicChanges.some(value => value.before?.quantification || value.after?.quantification))
      && !fitsBudget(text)) {
      publicStates = publicStates.map(withoutQuantification);
      publicChanges = publicChanges.map(value => ({ ...value, before: withoutQuantification(value.before), after: withoutQuantification(value.after) }));
      timeDependencies = { mode: 'selected', corrections: [], reminders: [] };
      text = format();
    }
    return { floors, manualPlaces, linkedPlaceCount, states: publicStates, cseChanges: publicChanges, storylines, locationReferences, timeDependencies, text };
  };
  let dropSemanticDuplicate = 0, dropSameSourceHistory = 0, budgetDropped = 0, evidenceFiltered = 0;
  const priorityStableKeys = new Set(priorityCandidates.map(candidate => candidate.stableKey));
  const asksForRawText = requestsOriginalText(queryContext);
  yield;
  const recallPeople = recallPeopleDirectory(entityById.values());
  const personTerms = new Set();
  let seenNames = 0;
  for (const entity of entityById.values()) {
    if (seenNames++ % 64 === 0) yield;
    for (const label of entityLabels(entity)) for (const token of tokenizeRecallText(label)) personTerms.add(token);
  }
  const focusTerms = relationTokens(queryContext?.latestUserText ?? query, personTerms);
  const sameSource = (left, right) => left.floorMemoryId === right.floorMemoryId
    && (left.rawWitness?.memoryFloorId ?? left.floorId) === (right.rawWitness?.memoryFloorId ?? right.floorId);
  const summaryCoversHistory = (summary, value) => {
    if (summary.kind !== 'summary' || summary.truncated || !sameSource(summary, value)) return false;
    if (!['event', 'observation', 'sourceFragment'].includes(value.kind)) return false;
    const content = value.kind === 'sourceFragment' ? value.text.replace(/^\[历史原文；时间未标注\] /u, '') : value._coreText;
    const material = compact(content), summaryText = compact(summary.text);
    if (!material || !summaryText) return false;
    if (value.kind === 'sourceFragment') {
      if (value.requestedFloorLabel || !preferSummaryOverUnprioritizedRaw || asksForRawText || priorityStableKeys.has(historyStableKey(value))) return false;
      if (summaryText.includes(material)) return true;
      // 旧排除式回包没有确认原文是否带来新信息。只有同源摘要实际覆盖
      // 了原文命中的本轮意图时，才优先使用摘要；独有的本轮线索继续保留。
      const rawTerms = relationTokens(content, personTerms), summaryTerms = relationTokens(summary.text, personTerms);
      const matches = [...focusTerms].filter(term => rawTerms.has(term));
      return matches.length > 0 && matches.every(term => summaryTerms.has(term));
    }
    // 普通事实不复述同楼摘要的完整事实；保留人物、来源及事态状态另有含义的条目。
    if (value.kind === 'observation' && value.subjectEntityId) {
      const entity = entityById.get(value.subjectEntityId);
      if (entity?.entityType === 'person' ? !recallPeople.mentions(summary.text).has(value.subjectEntityId)
        : !entityLabels(entity ?? {}).some(name => name && summary.text.includes(name))) return false;
    }
    return summaryText.includes(material);
  };
  const sourceSummaryCandidates = [...recentHistory, ...uniqueHistory].filter(value => value.kind === 'summary');
  const fitsBudget = text => text.length <= charLimit && estimateRecallTokens(text) <= tokenLimit;
  const sideCoveredByHistory = (sideText, transition, historyItem) => {
    const side = compact(sideText);
    const history = materialText(historyItem);
    if (!side || !history) return false;
    // 单侧状态只认整句。明确前后变化允许分句带时间引导语，仍要核对两侧。
    return history.split(/[。！？!?；;\n]/u).some(sentence => {
      if (compact(sentence) === side) return true;
      if (!transition) return false;
      return sentence.split(/[，,：:]/u).some(clause => compact(clause.replace(/^(?:此前|之前|原先|后来转为|后来|之后)/u, '')) === side);
    });
  };
  const historyCoversCse = value => {
    // 旧事中的字词重合不足以核实同向态度、当事人内心或谁知情。模型同次比较后仍保留的关系事实按人物记录交付。
    if (targetedCse(value) || value.action === 'remove' || value._relationAnchorCseKey) return false;
    const sourceFloors = new Set([value.floorId, value.sourceFloorId, value.before?.sourceFloorId, value.after?.sourceFloorId].filter(Boolean));
    const parts = value._recallCseKind === 'change' ? [value.before?.text, value.after?.text].filter(Boolean) : [value.text].filter(Boolean);
    if (!sourceFloors.size || !parts.length) return false;
    const sameFloorHistory = chosenHistory.filter(itemValue => sourceFloors.has(itemValue.floorId));
    if (value._recallCseKind === 'change' && value.before?.text && value.after?.text && compact(value.before.text) !== compact(value.after.text)) {
      return parts.every(part => sameFloorHistory.some(itemValue => sideCoveredByHistory(part, true, itemValue)));
    }
    return parts.every(part => sameFloorHistory.some(itemValue => sideCoveredByHistory(part, false, itemValue)));
  };
  const tryAddCse = (value, kind) => {
    if (chosenHistory.some(selected => sameSelectionDuplicate(selected, value))) { dropPersistent += 1; return false; }
    if (historyCoversCse(value)) { dropSemanticDuplicate += 1; return false; }
    const states = kind === 'state' ? [...chosenStates, value] : chosenStates;
    const changes = kind === 'change' ? [...chosenChanges, value] : chosenChanges;
    const text = render(states, changes, chosenHistory).text;
    if (!fitsBudget(text)) { budgetDropped += 1; return false; }
    (kind === 'change' ? chosenChanges : chosenStates).push(value);
    return true;
  };
  const tryAddHistory = value => {
    if (chosenHistory.includes(value) || chosenHistory.length >= allowedItems) return false;
    const covered = chosenHistory.some(selected => summaryCoversHistory(selected, value));
    const witness = value.rawWitness;
    const rawContained = witness && chosenHistory.some(selected => {
      const other = selected.rawWitness;
      return other && sameSource(selected, value) && other.floorId === witness.floorId && other.fingerprint === witness.fingerprint
        && other.offset <= witness.offset && other.offset + other.length >= witness.offset + witness.length;
    });
    // 点名和向量命中共用每楼原文见证上限。
    if (witness && chosenHistory.filter(item => item.rawWitness && item.floorId === value.floorId).length >= MAX_RAW_WITNESSES_PER_FLOOR) return false;
    if (covered || rawContained) { dropSemanticDuplicate += 1; dropSameSourceHistory += 1; return false; }
    if ([...chosenStates, ...chosenChanges].some(selected => sameSelectionDuplicate(selected, value))) return false;
    const newFloor = !chosenFloorIds.has(value.floorId);
    if (newFloor && chosenFloorIds.size >= floorLimit) return false;
    const attempted = render(chosenStates, chosenChanges, [...chosenHistory, value]);
    if (!fitsBudget(attempted.text) || chosenHistory.length + 1 + attempted.linkedPlaceCount > allowedItems) {
      budgetDropped += 1; if (value.kind === 'manualArtifact') manualArtifactBudgetOmitted = true; return false;
    }
    chosenHistory.push(value);
    (value.requestedFloorLabel ? chosenRequested : value.recallSection === 'recent' ? chosenRecent : chosenDistant).push(value);
    chosenFloorIds.add(value.floorId);
    return true;
  };
  const tryAddTime = value => {
    chosenTimeReminders.push(value);
    if (fitsBudget(render().text)) return true;
    chosenTimeReminders.pop(); budgetDropped += 1; return false;
  };
  for (const value of requested) tryAddHistory(value);
  for (const value of recentHistory) tryAddHistory(value);
  const annualSelection = Array.isArray(selectedAnnualReminderIds) ? new Set(selectedAnnualReminderIds) : null;
  const overdueSelection = Array.isArray(selectedOverdueReminderIds) ? new Set(selectedOverdueReminderIds) : null;
  const timeRanked = rankedTimeReminders(source, queryContext, query, entityById, options.timeScores)
    .filter(value => !excludedDeadlineIds.includes(value.itemId))
    .filter(value => value.type !== 'annual' || timeUrgencyBoost(value) > 0 || annualSelection === null || annualSelection.has(value.itemId))
    .filter(value => !value.reviewOverdue || (overdueSelection ? overdueSelection.has(value.itemId) : value.distance >= -7));
  evidenceFiltered += timeRanked.filter(value => value.score <= 0).length;
  evidenceFiltered += [...(cseContext?.states ?? []), ...(cseContext?.changes ?? [])].filter(value => value.score <= 0).length;
  evidenceFiltered += [...historyContext.facts, ...historyContext.summaries].filter(value => value.score <= 0).length;
  const relationRank = value => value._relationEvidence === 'source' ? 1 : value._relationEvidence === 'topic' ? 2 : value._relationEvidence === 'nearby' ? 3 : 0;
  const competitionPrimary = entry => (Number(entry.value.branchScores?.latestUser) || 0) + (entry.kind === 'time' ? timeUrgencyBoost(entry.value) : 0);
  // 模型优先级只重排直接历史和人物材料，时间和关联材料沿用原有竞争位置。
  const priorityRanks = new Map((Array.isArray(priorityCandidates) ? priorityCandidates : [])
    .filter(candidate => typeof candidate?.stableKey === 'string').map((candidate, index) => [candidate.stableKey, index]));
  const priorityRankCache = new WeakMap();
  const priorityRank = entry => {
    if (!priorityRanks.size || !['history', 'state', 'change'].includes(entry.kind)) return undefined;
    if (priorityRankCache.has(entry.value)) return priorityRankCache.get(entry.value);
    const stableKey = entry.kind === 'history' ? historyStableKey(entry.value) : cseStableKey(entry.value);
    const rank = priorityRanks.get(stableKey);
    priorityRankCache.set(entry.value, rank);
    return rank;
  };
  const coveredByOfferedSummary = new Set(uniqueHistory.filter(value => sourceSummaryCandidates.some(summary => summaryCoversHistory(summary, value))));
  const competitionOrder = (a, b) => Number(Boolean(a.value._relationEvidence)) - Number(Boolean(b.value._relationEvidence))
    || Number(coveredByOfferedSummary.has(a.value)) - Number(coveredByOfferedSummary.has(b.value))
    || competitionPrimary(b) - competitionPrimary(a)
    || (Number(b.value.score) || 0) - (Number(a.value.score) || 0)
    || relationRank(a.value) - relationRank(b.value)
    || (Number(b.value.priority) || 0) - (Number(a.value.priority) || 0)
    || (Number(b.value.assistantSeq ?? b.value.sourceAssistantSeq) || 0) - (Number(a.value.assistantSeq ?? a.value.sourceAssistantSeq) || 0)
    || (Number(a.value._sourceOrder) || 0) - (Number(b.value._sourceOrder) || 0);
  const orderMaterials = entries => {
    entries.sort(competitionOrder);
    if (!priorityRanks.size) return entries;
    const isDirect = entry => entry.kind !== 'time' && !entry.value._relationEvidence;
    const direct = entries.filter(isDirect).sort((a, b) => (priorityRank(a) ?? Number.MAX_SAFE_INTEGER) - (priorityRank(b) ?? Number.MAX_SAFE_INTEGER));
    let next = 0;
    return entries.map(entry => isDirect(entry) ? direct[next++] : entry);
  };
  const competition = orderMaterials([
    ...uniqueHistory.map(value => ({ kind: 'history', value })),
    ...plannedStates.map(value => ({ kind: 'state', value })),
    ...plannedChanges.map(value => ({ kind: 'change', value })),
    ...timeRanked.filter(value => value.score > 0).map(value => ({ kind: 'time', value })),
  ]);
  const competitionHistoryByKey = new Map(competition.filter(entry => entry.kind === 'history').map(entry => [historyStableKey(entry.value), entry]));
  const competitionCseByKey = new Map(competition.filter(entry => ['state', 'change'].includes(entry.kind)).map(entry => [cseStableKey(entry.value), entry]));
  const orderedCompetition = [], orderedEntries = new Set(), orderingEntries = new Set();
  const addInDependencyOrder = entry => {
    if (!entry || orderedEntries.has(entry) || orderingEntries.has(entry)) return;
    orderingEntries.add(entry);
    addInDependencyOrder(competitionHistoryByKey.get(entry.value._relationAnchorStableKey));
    if (entry.kind === 'change') {
      addInDependencyOrder(competitionCseByKey.get(laterKeys.get(cseStableKey(entry.value))));
      addInDependencyOrder(competitionCseByKey.get(entry.value._relationAnchorCseKey));
    }
    orderingEntries.delete(entry); orderedEntries.add(entry); orderedCompetition.push(entry);
  };
  competition.forEach(addInDependencyOrder);
  const chosenHistoryKeys = new Set(), chosenCseKeys = new Set();
  for (const value of chosenHistory) chosenHistoryKeys.add(historyStableKey(value));
  for (const entry of orderedCompetition) {
    yield;
    const { value } = entry;
    if (value._relationAnchorStableKey && !chosenHistoryKeys.has(value._relationAnchorStableKey)) { evidenceFiltered += 1; continue; }
    if (entry.kind === 'change' && value._relationAnchorCseKey && !chosenCseKeys.has(value._relationAnchorCseKey)) { evidenceFiltered += 1; continue; }
    if (entry.kind === 'history') {
      if (tryAddHistory(value)) chosenHistoryKeys.add(historyStableKey(value));
    } else if (entry.kind === 'time') tryAddTime(value);
    else if (tryAddCse(value, entry.kind)) chosenCseKeys.add(cseStableKey(value));
  }
  trialItems = null;
  function* refreshFinalStorylines() {
    const finalPlan = yield* buildStorylinePlan({ context: historyContext, history: chosenDistant, states: chosenStates, changes: chosenChanges });
    chosenDistant.splice(0, chosenDistant.length, ...finalPlan.history);
    chosenStates.splice(0, chosenStates.length, ...finalPlan.states);
    chosenChanges.splice(0, chosenChanges.length, ...finalPlan.changes);
    chosenHistory.splice(0, chosenHistory.length, ...chosenRequested, ...chosenRecent, ...chosenDistant);
    storylineDefinitions = [...fixedStorylines, ...finalPlan.storylines];
  }
  const dropLowestSelected = () => {
    const selected = orderMaterials([
      ...chosenDistant.map(value => ({ kind: 'history', value })),
      ...chosenStates.map(value => ({ kind: 'state', value })),
      ...chosenChanges.map(value => ({ kind: 'change', value })),
      ...chosenTimeReminders.map(value => ({ kind: 'time', value })),
    ]);
    let dropped = selected.at(-1);
    if (dropped?.kind === 'state') {
      const laterKey = cseStableKey(dropped.value);
      dropped = selected.findLast(row => row.kind === 'change' && laterKeys.get(cseStableKey(row.value)) === laterKey) ?? dropped;
    }
    if (!dropped) return false;
    const remove = (values, predicate) => { const index = values.findIndex(predicate); if (index >= 0) values.splice(index, 1); };
    if (dropped.kind === 'history') remove(chosenDistant, value => historyStableKey(value) === historyStableKey(dropped.value));
    else if (dropped.kind === 'time') remove(chosenTimeReminders, value => value.itemId === dropped.value.itemId);
    else if (dropped.kind === 'change') remove(chosenChanges, value => cseStableKey(value) === cseStableKey(dropped.value));
    else remove(chosenStates, value => cseStableKey(value) === cseStableKey(dropped.value));
    budgetDropped += 1;
    let pruned;
    do {
      pruned = 0;
      const historyKeys = new Set([...chosenRequested, ...chosenRecent, ...chosenDistant].map(historyStableKey));
      const cseKeys = new Set([...chosenStates, ...chosenChanges].map(cseStableKey));
      const dependentValid = value => (!value._relationAnchorStableKey || historyKeys.has(value._relationAnchorStableKey))
        && (!value._relationAnchorCseKey || cseKeys.has(value._relationAnchorCseKey));
      for (const values of [chosenDistant, chosenStates, chosenChanges]) for (let index = values.length - 1; index >= 0; index -= 1) {
        if (dependentValid(values[index])) continue;
        values.splice(index, 1); pruned += 1;
      }
      budgetDropped += pruned;
    } while (pruned);
    return true;
  };
  let rendered;
  while (true) {
    yield* refreshFinalStorylines();
    rendered = render();
    if (fitsBudget(rendered.text) || !dropLowestSelected()) break;
  }
  const retainedChanges = chosenChanges.filter(change => !(change.action === 'add' && chosenStates.some(state => state.subjectEntityId === change.subjectEntityId
    && state.layer === change.layer && sameStateSnapshot(state, change.after))));
  if (retainedChanges.length !== chosenChanges.length) {
    dropPersistent += chosenChanges.length - retainedChanges.length;
    chosenChanges.splice(0, chosenChanges.length, ...retainedChanges);
    rendered = render();
  }
  const correctedTimeIds = new Set(rendered.timeDependencies.corrections.map(value => value.itemId));
  const timeReminderCount = rendered.timeDependencies.reminders.length;
  const timeBudgetDropped = timeRanked.filter(value => value.score > 0 && !rendered.timeDependencies.reminders.some(item => item.itemId === value.itemId) && !correctedTimeIds.has(value.itemId)).length;
  const floors = rendered.floors, states = rendered.states, cseChanges = rendered.cseChanges, storylines = rendered.storylines, injectionText = rendered.text;
  const selectedPriorityStableKeys = new Set([
    ...chosenHistory.map(historyStableKey),
    ...chosenStates.map(cseStableKey),
    ...chosenChanges.map(cseStableKey),
  ]);
  const prioritySelection = Array.isArray(priorityCandidates) && priorityCandidates.length
    ? Object.freeze({ selectedKeys: Object.freeze(priorityCandidates.filter(candidate => selectedPriorityStableKeys.has(candidate.stableKey)).map(candidate => candidate.key)) })
    : null;
  const skipReasons = [...(source.degradedReasons ?? [])];
  if (historyContext.placesUnavailable) skipReasons.push('placeSourceUnavailable');
  if (historyContext.fullyCoveredMemoryCount) skipReasons.push('coreBodyDuplicate');
  if (historyContext.partialAggregateBodyOverlap) skipReasons.push('partialAggregateBodyOverlap');
  if (!historical.length && !chosenRequested.length) skipReasons.push('noReliableMemoryMatch');
  if (dropPersistent) skipReasons.push('persistentStateDuplicate');
  if (!source.coverage.cseCurrent) skipReasons.push('dynamicStateCoverageIncomplete');
  if (manualArtifactBudgetOmitted) skipReasons.push('manualArtifactBudget');
  const result = Object.freeze({
    status: injectionText ? 'ready' : 'empty',
    injectionText,
    timeDependencies: Object.freeze({ mode: 'selected', corrections: Object.freeze(rendered.timeDependencies.corrections.map(value => Object.freeze(value))), reminders: Object.freeze(rendered.timeDependencies.reminders.map(value => Object.freeze(value))) }),
    coverage: source.coverage,
    query: Object.freeze({ text: query, latestUserText: clean(queryContext?.latestUserText, 4000) }),
    manualPlaces: Object.freeze(rendered.manualPlaces),
    floors: Object.freeze(floors.map(floor => Object.freeze({ ...floor, reasons: Object.freeze(floor.reasons), items: Object.freeze(floor.items.map(value => Object.freeze(value))) }))),
    states: Object.freeze(states.map(value => Object.freeze(value))),
    cseChanges: Object.freeze(cseChanges.map(value => Object.freeze(value))),
    locationReferences: Object.freeze(rendered.locationReferences.map(value => Object.freeze({ ...value }))),
    ...(prioritySelection ? { prioritySelection } : {}),
    storylines: Object.freeze(storylines.map(value => Object.freeze({ ...value }))),
    stages: Object.freeze({ input: queryContext?.messageCount ?? 0, candidates: source.floorMemories.length, dropRecent: source.floorMemories.length - oldMemories.length, dropPersistent, dropVisibility: source.coverage.cseCurrent ? 0 : source.currentState.reduce((sum, subject) => sum + subject.core.length + subject.adaptive.length + subject.situational.length, 0), selected: floors.length, recentSummaryCount: chosenRecent.length, distantHistoryItemCount: chosenRequested.length + chosenDistant.length + rendered.linkedPlaceCount, linkedHistoryItemCount: chosenDistant.filter(value => value._relationEvidence === 'source' || value._relationEvidence === 'topic').length, stateCount: states.length, currentStateCount: states.length, cseChangeCount: cseChanges.length, linkedCseChangeCount: chosenChanges.filter(value => value._relationEvidence === 'source').length, locationReferenceCount: rendered.locationReferences.length, timeReminderCount, timeCorrectionCount: rendered.timeDependencies.corrections.length, timeBudgetDropped, storylineCount: storylines.length, semanticDuplicateCount: dropSemanticDuplicate, relevanceFilteredCount: evidenceFiltered, recentSummaryDroppedByBudget: recentHistory.length - chosenRecent.length, distantHistoryDroppedByBudget: Math.max(0, uniqueHistory.length - chosenDistant.length - dropSameSourceHistory), budgetDroppedCount: budgetDropped, finalInjectionItemCount: chosenHistory.length + rendered.linkedPlaceCount + states.length + cseChanges.length + rendered.locationReferences.length + timeReminderCount, estimatedTokenCount: estimateRecallTokens(injectionText), estimatedTokenBudget: tokenLimit }),
    skipReasons: Object.freeze(skipReasons),
    limits: Object.freeze({ maxFloors: requestedFloorLimit, maxItems: requestedItemLimit, maxCharacters: charLimit, actualCharacters: injectionText.length, estimatedTokenBudget: tokenLimit, estimatedTokenCount: estimateRecallTokens(injectionText), tokenEstimateMethod: 'cjk1-latin4-punctuation2' }),
  });
  if (options.selectionEvidence) {
    const pair = options.selectionEvidence.capture({ source, requested, recentHistory, historyContext, cseContext,
      ...(source.timeProjection?.reminders?.length===2 && {replayOptions:options}),
      overdueOverride: overdueSelection !== null || excludedDeadlineIds.length > 0,
      competition, orderedCompetition, timeRanked, result, reservedTokens, reservedCharacters });
    // Only the final local competition is replayed. Reuse the same query and
    // prepared inputs. Yield to the original scheduler and never invoke a provider.
    if (pair) yield* selectionSteps({ ...options, historyContext, cseContext, selectionEvidence: pair,
      source: { ...source, timeProjection: { ...source.timeProjection, reminders: [] } } });
  }
  return result;
}

function rawHistoryItem(witness, effective, text, order) {
  const visible = clean(effective?.text ?? text, 400);
  if (!visible) return null;
  return { category: 'narrative', kind: 'sourceFragment', text: `[历史原文；时间未标注] ${visible}`,
    priority: 130, floorId: witness.floorId, floorMemoryId: witness.floorMemoryId, assistantSeq: witness.assistantSeq,
    rawWitness: witness, ...(effective?.changed ? { placeCorrectionEligible: true } : {}), sourceAssistantSeqs: [witness.assistantSeq], _chronology: [], _poolGroup: 'fact',
    _rankText: visible, _coreText: visible, _entityText: '', _subjectKey: '', _visibilityKey: 'narrative',
    _statusKey: `${witness.floorId}:${witness.offset}`, _sourceOrder: 1000000 + order };
}

// 原文只是叙事材料，不推导共享知识、当前 CSE 或归档摘要的故事时间。
export function addSemanticHistory(context, semanticCandidates, source) {
  if (!context) return context;
  const memoryById = new Map(context.oldMemories.map(memory => [memory.floorMemoryId, memory]));
  const rawSources = new Map((source?.rawSources ?? []).map(value => [JSON.stringify([value.floorId, value.fingerprint]), value]));
  const manualHits = new Map(), values = [];
  for (const { text, witness } of semanticCandidates.filter(value => value?.witness).slice(0, 12)) {
    const memory = memoryById.get(witness.floorMemoryId);
    const raw = rawSources.get(JSON.stringify([witness.floorId, witness.fingerprint]));
    const effective = raw ? projectEffectiveText(source?.effectiveMemory, { ...witness, sourceType: 'assistant' }, raw.canonicalContent, witness.offset) : null;
    if (effective?.summary || memory?.summarySource === 'user') {
      if (memory && !manualHits.has(memory.floorMemoryId)) {
        const summary = historySummary(memory);
        if (summary) manualHits.set(memory.floorMemoryId, summary);
      }
      continue;
    }
    const value = rawHistoryItem(witness, effective, text, values.length);
    if (value) values.push(value);
  }
  const ranked = scoreCandidates(values, context.queries, { keepUnmatched: true });
  const semanticSummaries = scoreCandidates([...manualHits.values()], context.queries, { keepUnmatched: true })
    .map(summary => ({ ...summary, score: Math.max(1, summary.score) }));
  const summaries = new Set(semanticSummaries.map(summary => summary.floorMemoryId));
  return { ...context, semantic: [...ranked, ...semanticSummaries], facts: [...context.facts, ...ranked],
    direct: [...context.direct.filter(value => value.kind !== 'summary' || !summaries.has(value.floorMemoryId)), ...semanticSummaries, ...ranked] };
}

export function mergeSemanticHistoryPool(nativePool, context, maxCharacters = MAX_LLM_HISTORY_CHARACTERS) {
  const candidates = [...nativePool.candidates];
  let characters = nativePool.text.length;
  const semanticKeys = new Set();
  for (const value of context.semantic ?? []) {
    const stableKey = historyStableKey(value), existing = candidates.findIndex(candidate => candidate.stableKey === stableKey);
    if (existing >= 0) {
      const candidate = candidates[existing];
      candidates[existing] = Object.freeze({ ...candidate, value });
      semanticKeys.add(stableKey);
      continue;
    }
    if (semanticKeys.size >= 12) continue;
    const key = `R${candidates.length + 1}`, text = historyCandidateText(value, context.entityById) + correctionTextFor(value, context);
    const added = `${key}｜${text}`.length + (candidates.length ? 1 : 0);
    if (characters + added > maxCharacters || candidates.length >= 48) continue;
    characters += added;
    candidates.push(Object.freeze({ key, stableKey, source: 'fact', sourceKind: 'semantic', text, value }));
    semanticKeys.add(stableKey);
  }
  return Object.freeze({ candidates: Object.freeze(candidates), text: candidates.map(value => `${value.key}｜${value.text}`).join('\n'),
    limits: Object.freeze({ ...nativePool.limits, maxCandidates: 48, actualCandidates: candidates.length, actualCharacters: characters }) });
}

export const semanticHistoryCharacters = context => (context?.semantic ?? []).reduce((sum, value) => sum + `R48｜${historyCandidateText(value, context.entityById)}${correctionTextFor(value, context)}`.length + 1, 0);
