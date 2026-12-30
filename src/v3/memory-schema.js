import {validatePlaceSource} from './place-evidence.js';
import { validateIdentityBriefSource, identityFactsText } from './identity-brief.js';
import { isUuid, sha256 } from '../identity.js';
import { validateFoundationGraph, validateGraphRows } from './foundation-schema.js';
import { copyFloorVariableReference } from './floor-variable-reference.js';
import { validateQianshiDelta } from './qianshi-schema.js';
import { normalizeLocationReference } from './location-reference.js';

export const FLOOR_MEMORY_ITEM_LIMIT = 80;
export const EXACT_ANCHOR_LIMIT = 60;

// Old commitments keep their one speaker. Additional issuers share the same agreement, status and evidence.
export const commitmentSpeakers = item => [item.speakerEntityId, ...(item.coSpeakerEntityIds ?? [])].filter(Boolean);

const RECORD_STATUSES = new Set(['active', 'superseded', 'invalidated']);
const ENTITY_TYPES = new Set(['person', 'group', 'organization', 'place', 'object', 'creature', 'concept', 'unknown']);
const ARRAY_FIELDS = Object.freeze([
  'chronology', 'locations', 'participants', 'actions', 'observations', 'informationTransfers',
  'privateCognition', 'commitments', 'eventFragments', 'exactAnchors', 'openLoops', 'ambiguities', 'cseSignals',
]);
const HASH = /^sha256:[0-9a-f]{64}$/;

function fail(code, path = '') {
  const error = new TypeError(path ? `${code}:${path}` : code);
  error.code = code;
  error.validationPath = path;
  throw error;
}
function object(value, code, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code, path); return value; }
function array(value, code, path) { if (!Array.isArray(value)) fail(code, path); return value; }
function exact(value, keys, code, path) {
  object(value, code, path);
  const actual = Object.keys(value);
  if (actual.length !== keys.length) fail(code, path);
  // Most serialized records already use schema order. The fallback also
  // accepts arbitrary key order, but never extras, inherited or missing keys.
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== keys[i] && !keys.includes(actual[i])) fail(code, path);
  }
}
function text(value, code, path, { nullable = false, max = 12000 } = {}) {
  if (nullable && value === null) return value;
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(code, path);
  return value;
}
function uuid(value, code, path, { nullable = false } = {}) {
  if (nullable && value === null) return value;
  if (!isUuid(value)) fail(code, path);
  return value;
}
function timestamp(value, code, path) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail(code, path); }
function enumValue(value, values, code, path) { if (!values.includes(value)) fail(code, path); return value; }
function boundedArray(value, code, path, maximum = 80) { const result = array(value, code, path); if (result.length > maximum) fail(code, path); return result; }
function clone(value) {
  try { return structuredClone(value); }
  catch { fail('V3_MEMORY_JSON_INVALID'); }
}
function common(value, type, expectedChatId) {
  if (value.schemaVersion !== 3 || value.recordType !== type) fail(`V3_${type.toUpperCase()}_INVALID`);
  uuid(value.id, `V3_${type.toUpperCase()}_INVALID`, 'id');
  uuid(value.chatId, `V3_${type.toUpperCase()}_INVALID`, 'chatId');
  if (expectedChatId && value.chatId !== expectedChatId) fail(`V3_${type.toUpperCase()}_INVALID`, 'chatId');
  uuid(value.narrativeGeneration, `V3_${type.toUpperCase()}_INVALID`, 'narrativeGeneration');
  timestamp(value.createdAt, `V3_${type.toUpperCase()}_INVALID`, 'createdAt');
  timestamp(value.updatedAt, `V3_${type.toUpperCase()}_INVALID`, 'updatedAt');
  enumValue(value.recordStatus, [...RECORD_STATUSES], `V3_${type.toUpperCase()}_INVALID`, 'recordStatus');
  uuid(value.supersedes, `V3_${type.toUpperCase()}_INVALID`, 'supersedes', { nullable: true });
}

export function validateEvidenceRef(input, { floorId = null, floorIds = null, path = 'evidence' } = {}) {
  return validateEvidenceFields(clone(input), { floorId, floorIds, path });
}

function validateEvidenceFields(value, { floorId, floorIds, path }) {
  const hasSourceType = Object.hasOwn(value, 'sourceType');
  const hasSourceSnapshotIndex = Object.hasOwn(value, 'sourceSnapshotIndex');
  exact(value, ['floorId', 'anchorId', 'quotedText', 'occurrence', 'evidenceMode', 'supports', 'sourceEntityId', ...(hasSourceType ? ['sourceType'] : []), ...(hasSourceSnapshotIndex ? ['sourceSnapshotIndex'] : [])], 'V3_EVIDENCE_INVALID', path);
  uuid(value.floorId, 'V3_EVIDENCE_INVALID', `${path}.floorId`);
  if (floorIds ? !floorIds.includes(value.floorId) : floorId && value.floorId !== floorId) fail('V3_EVIDENCE_INVALID', `${path}.floorId`);
  uuid(value.anchorId, 'V3_EVIDENCE_INVALID', `${path}.anchorId`, { nullable: true });
  text(value.quotedText, 'V3_EVIDENCE_INVALID', `${path}.quotedText`, { max: 2000 });
  if (!Number.isSafeInteger(value.occurrence) || value.occurrence < 1) fail('V3_EVIDENCE_INVALID', `${path}.occurrence`);
  enumValue(value.evidenceMode, ['explicit', 'witnessed', 'reported', 'privateCognition', 'interpretation'], 'V3_EVIDENCE_INVALID', `${path}.evidenceMode`);
  text(value.supports, 'V3_EVIDENCE_INVALID', `${path}.supports`, { max: 2000 });
  uuid(value.sourceEntityId, 'V3_EVIDENCE_INVALID', `${path}.sourceEntityId`, { nullable: true });
  if (hasSourceType) enumValue(value.sourceType, ['assistant', 'precedingUser'], 'V3_EVIDENCE_INVALID', `${path}.sourceType`);
  if (hasSourceSnapshotIndex && (!Number.isSafeInteger(value.sourceSnapshotIndex) || value.sourceSnapshotIndex < 0)) fail('V3_EVIDENCE_INVALID', `${path}.sourceSnapshotIndex`);
  if ((value.sourceType === 'precedingUser') !== hasSourceSnapshotIndex) fail('V3_EVIDENCE_INVALID', `${path}.sourceSnapshotIndex`);
  return value;
}

function validateUserInputSnapshot(value) {
  if (value === null) return null;
  exact(value, ['messages'], 'V3_FLOORMEMORY_INVALID', 'sourceUserInputSnapshot');
  boundedArray(value.messages, 'V3_FLOORMEMORY_INVALID', 'sourceUserInputSnapshot.messages', 40).forEach((message, index) => {
    const path = `sourceUserInputSnapshot.messages[${index}]`;
    exact(message, ['content', 'messageIndex', 'swipeId', 'selectedSwipeIndex'], 'V3_FLOORMEMORY_INVALID', path);
    text(message.content, 'V3_FLOORMEMORY_INVALID', `${path}.content`, { max: 200000 });
    if (!Number.isSafeInteger(message.messageIndex) || message.messageIndex < 0) fail('V3_FLOORMEMORY_INVALID', `${path}.messageIndex`);
    if (message.swipeId !== null && !['string', 'number'].includes(typeof message.swipeId)) fail('V3_FLOORMEMORY_INVALID', `${path}.swipeId`);
    if (message.selectedSwipeIndex !== null && (!Number.isSafeInteger(message.selectedSwipeIndex) || message.selectedSwipeIndex < 0)) fail('V3_FLOORMEMORY_INVALID', `${path}.selectedSwipeIndex`);
  });
  return value;
}

function evidenceList(value, floorIds, path, { required = false, detach = false } = {}) {
  // The floor was cloned before validation. Only the replacement summary list
  // needs independent copies of its entries. Check every item's fields in both paths.
  const check = detach ? validateEvidenceRef : validateEvidenceFields;
  const list = boundedArray(value, 'V3_FLOORMEMORY_INVALID', path, 40).map((item, index) => check(item, { floorIds, path: `${path}[${index}]` }));
  if (required && !list.length) fail('V3_FLOORMEMORY_INVALID', path);
  return list;
}
function uuidList(value, path, maximum = 40) { return boundedArray(value, 'V3_FLOORMEMORY_INVALID', path, maximum).map((item, index) => uuid(item, 'V3_FLOORMEMORY_INVALID', `${path}[${index}]`)); }
function itemCommon(item, keys, path) {
  exact(item, keys, 'V3_FLOORMEMORY_INVALID', path);
  uuid(item.itemId, 'V3_FLOORMEMORY_INVALID', `${path}.itemId`);
}

// Only for a freshly validated memory. Its detached plain data contains
// no accessors. Preserve aliases and use native cloning for unusual shapes.
function copyOpeningMemory(data) {
  const copies = new Map();
  function copy(source, depth) {
    if (copies.has(source)) return copies.get(source);
    if (depth > 8 || copies.size >= 128) return null;
    const array = Array.isArray(source);
    if (array ? source.length > 128 : Object.getPrototypeOf(source) !== Object.prototype) return null;
    const keys = Object.keys(source);
    if (keys.length > 128 || (array && keys.length !== source.length)) return null;
    const result = array ? [] : { ...source };
    copies.set(source, result);
    for (const key of keys) {
      if (array && key !== String(result.length)) return null;
      let value = source[key];
      if (value && typeof value === 'object') {
        value = copy(value, depth + 1);
        if (value === null) return null;
        if (!array) result[key] = value;
      }
      if (array) result.push(value);
    }
    return result;
  }
  return copy(data, 0) ?? clone(data);
}

// Only this module can read the validated snapshot. CSE needs just these
// two scalar fields after graph validation. The editor and subsequent reads
// always receive independent data, never a reference to the graph snapshot.
const openingSnapshots = new WeakMap();
export function validateOpeningFloorMemory(input, options) {
  const data = validateFloorMemory(input, options);
  const snapshot = copyOpeningMemory(data);
  const openingCopy = Object.freeze({
    floorId: data.floorId,
    recordStatus: data.recordStatus,
    copy: () => clone(snapshot),
  });
  openingSnapshots.set(openingCopy, { snapshot, consumed: false });
  return { data, openingCopy };
}

export function validateFloorMemory(input, { expectedChatId } = {}) {
  let value;
  if (input && typeof input === 'object' && !Array.isArray(input) && Object.hasOwn(input, 'sourceVariableReference')) {
    const normalizedInput = { ...input, sourceVariableReference: null };
    const reference = copyFloorVariableReference(input.sourceVariableReference);
    if (!reference) delete normalizedInput.sourceVariableReference;
    value = clone(normalizedInput);
    // 复用已独立复制的变量快照，同时保留它在已保存记录中的字段顺序。
    if (reference) value.sourceVariableReference = reference;
  } else value = clone(input);
  const hasSourceSnapshot = Object.hasOwn(value, 'sourceCanonicalContent');
  const hasSourceUserInputSnapshot = Object.hasOwn(value, 'sourceUserInputSnapshot');
  const hasSourceVariableReference = Object.hasOwn(value, 'sourceVariableReference');
  const hasSourceRawFingerprint = Object.hasOwn(value, 'sourceRawFingerprint');
  const hasSourceStoryClockSignature = Object.hasOwn(value, 'sourceStoryClockSignature');
  const hasSourceLocationReference = Object.hasOwn(value, 'sourceLocationReference');
  const hasSourceFloorIds = Object.hasOwn(value, 'sourceFloorIds');
  const hasSourceFloorSnapshots = Object.hasOwn(value, 'sourceFloorSnapshots');
  const hasQianshiDelta = Object.hasOwn(value, 'qianshiDelta');
  const hasSpatialFacts = Object.hasOwn(value, 'spatialFacts');
  const hasSuppressedExactAnchorIds = Object.hasOwn(value, 'suppressedExactAnchorIds');
  exact(value, ['schemaVersion', 'recordType', 'id', 'chatId', 'narrativeGeneration', 'floorId', 'extractorVersion', ...(hasSourceSnapshot ? ['sourceCanonicalContent'] : []), ...(hasSourceUserInputSnapshot ? ['sourceUserInputSnapshot'] : []), ...(hasSourceVariableReference ? ['sourceVariableReference'] : []), ...(hasSourceRawFingerprint ? ['sourceRawFingerprint'] : []), ...(hasSourceStoryClockSignature ? ['sourceStoryClockSignature'] : []), ...(hasSourceLocationReference ? ['sourceLocationReference'] : []), ...(hasSourceFloorIds ? ['sourceFloorIds'] : []), ...(hasSourceFloorSnapshots ? ['sourceFloorSnapshots'] : []), ...(hasQianshiDelta ? ['qianshiDelta'] : []), ...(hasSpatialFacts ? ['spatialFacts'] : []), ...(hasSuppressedExactAnchorIds ? ['suppressedExactAnchorIds'] : []), 'summary', 'summaryEvidenceRefs', ...ARRAY_FIELDS, 'createdAt', 'updatedAt', 'recordStatus', 'supersedes'], 'V3_FLOORMEMORY_INVALID');
  common(value, 'floorMemory', expectedChatId);
  uuid(value.floorId, 'V3_FLOORMEMORY_INVALID', 'floorId');
  text(value.extractorVersion, 'V3_FLOORMEMORY_INVALID', 'extractorVersion', { max: 160 });
  if (hasSourceSnapshot) text(value.sourceCanonicalContent, 'V3_FLOORMEMORY_INVALID', 'sourceCanonicalContent', { max: 2000000 });
  if (hasSourceUserInputSnapshot) validateUserInputSnapshot(value.sourceUserInputSnapshot);
  if (hasSourceRawFingerprint && (typeof value.sourceRawFingerprint !== 'string' || !HASH.test(value.sourceRawFingerprint))) fail('V3_FLOORMEMORY_INVALID', 'sourceRawFingerprint');
  // 内部签名包含原始时间标记或参考文本，长度随合法来源增长，比较时须保留原值。
  if (hasSourceStoryClockSignature && typeof value.sourceStoryClockSignature !== 'string') fail('V3_FLOORMEMORY_INVALID', 'sourceStoryClockSignature');
  const validateLocationReference = (reference, path) => {
    if (reference === null) return null;
    const items = boundedArray(reference, 'V3_FLOORMEMORY_INVALID', path, 8);
    for (const [index, item] of items.entries())
      text(item, 'V3_FLOORMEMORY_INVALID', `${path}[${index}]`, { max: 500 });
    const normalized = normalizeLocationReference(items);
    if (!normalized || normalized.length !== items.length || normalized.some((value, index) => value !== items[index])) fail('V3_FLOORMEMORY_INVALID', path);
    return normalized;
  };
  if (hasSourceLocationReference) value.sourceLocationReference = validateLocationReference(value.sourceLocationReference, 'sourceLocationReference');
  const sourceFloorIds = hasSourceFloorIds
    ? boundedArray(value.sourceFloorIds, 'V3_FLOORMEMORY_INVALID', 'sourceFloorIds', 10).map((id, index) => uuid(id, 'V3_FLOORMEMORY_INVALID', `sourceFloorIds[${index}]`))
    : [value.floorId];
  if (!sourceFloorIds.length || new Set(sourceFloorIds).size !== sourceFloorIds.length || sourceFloorIds.at(-1) !== value.floorId) fail('V3_FLOORMEMORY_INVALID', 'sourceFloorIds');
  if (hasSourceFloorSnapshots) {
    if (!hasSourceFloorIds || value.sourceFloorSnapshots.length !== sourceFloorIds.length) fail('V3_FLOORMEMORY_INVALID', 'sourceFloorSnapshots');
    boundedArray(value.sourceFloorSnapshots, 'V3_FLOORMEMORY_INVALID', 'sourceFloorSnapshots', 10).forEach((snapshot, index) => {
      const path = `sourceFloorSnapshots[${index}]`;
      const hasLocationReference = Object.hasOwn(snapshot, 'locationReference');
      exact(snapshot, ['floorId', 'canonicalContent', 'sourceUserInputSnapshot', 'rawFingerprint', 'storyClockSignature', ...(hasLocationReference ? ['locationReference'] : [])], 'V3_FLOORMEMORY_INVALID', path);
      uuid(snapshot.floorId, 'V3_FLOORMEMORY_INVALID', `${path}.floorId`);
      if (snapshot.floorId !== sourceFloorIds[index]) fail('V3_FLOORMEMORY_INVALID', `${path}.floorId`);
      text(snapshot.canonicalContent, 'V3_FLOORMEMORY_INVALID', `${path}.canonicalContent`, { max: 200000 });
      validateUserInputSnapshot(snapshot.sourceUserInputSnapshot);
      if (typeof snapshot.rawFingerprint !== 'string' || !HASH.test(snapshot.rawFingerprint)) fail('V3_FLOORMEMORY_INVALID', `${path}.rawFingerprint`);
      if (typeof snapshot.storyClockSignature !== 'string') fail('V3_FLOORMEMORY_INVALID', `${path}.storyClockSignature`);
      if (hasLocationReference) snapshot.locationReference = validateLocationReference(snapshot.locationReference, `${path}.locationReference`);
    });
  } else if (sourceFloorIds.length > 1) fail('V3_FLOORMEMORY_INVALID', 'sourceFloorSnapshots');
  if (hasQianshiDelta) value.qianshiDelta = validateQianshiDelta(value.qianshiDelta, { floorIds: sourceFloorIds });
  if (hasSpatialFacts) {
    const spatial = value.spatialFacts;
    exact(spatial, ['schemaVersion', 'containments', 'positions', ...(Object.hasOwn(spatial, 'features') ? ['features'] : []), ...(Object.hasOwn(spatial, 'relations') ? ['relations'] : [])], 'V3_FLOORMEMORY_INVALID', 'spatialFacts');
    if (spatial.schemaVersion !== 1) fail('V3_FLOORMEMORY_INVALID', 'spatialFacts.schemaVersion');
    const containments = boundedArray(spatial.containments, 'V3_FLOORMEMORY_INVALID', 'spatialFacts.containments', 40);
    const positions = boundedArray(spatial.positions, 'V3_FLOORMEMORY_INVALID', 'spatialFacts.positions', 40);
    if (Object.hasOwn(spatial, 'features')) {
     const rows=array(spatial.features,'V3_FLOORMEMORY_INVALID','spatialFacts.features');if(rows.filter(item=>!Object.hasOwn(item??{},'source')).length>40)fail('V3_FLOORMEMORY_INVALID','spatialFacts.features');
     rows.forEach((item, index) => {
      const path = `spatialFacts.features[${index}]`;
      itemCommon(item, ['itemId', 'placeEntityId', ...(Object.hasOwn(item, 'kind') ? ['kind'] : []), ...(Object.hasOwn(item,'source')?['source']:[]), 'text', 'replacesItemIds', 'evidenceRefs'], path);
      if (Object.hasOwn(item, 'kind')) enumValue(item.kind, ['stable', 'temporary'], 'V3_FLOORMEMORY_INVALID', `${path}.kind`);
      uuid(item.placeEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.placeEntityId`);
      if(Object.hasOwn(item,'source')){try{validatePlaceSource(item.source);}catch{fail('V3_FLOORMEMORY_INVALID',`${path}.source`);}}
      if(item.source){if(typeof item.text!=='string')fail('V3_FLOORMEMORY_INVALID',`${path}.text`);}else text(item.text, 'V3_FLOORMEMORY_INVALID', `${path}.text`, { max: 1000 });
      const replaces = uuidList(item.replacesItemIds, `${path}.replacesItemIds`);
      if (replaces.includes(item.itemId) || new Set(replaces).size !== replaces.length) fail('V3_FLOORMEMORY_INVALID', `${path}.replacesItemIds`);
      const refs = evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`, { required: true });
      if (refs.some(ref => ref.evidenceMode === 'privateCognition' || ref.evidenceMode === 'interpretation')) fail('V3_FLOORMEMORY_INVALID', `${path}.evidenceRefs`);
    });}
    if (Object.hasOwn(spatial, 'relations')) {
     const rows=array(spatial.relations,'V3_FLOORMEMORY_INVALID','spatialFacts.relations');if(rows.filter(item=>!Object.hasOwn(item??{},'source')).length>40)fail('V3_FLOORMEMORY_INVALID','spatialFacts.relations');
     rows.forEach((item, index) => {
      const path = `spatialFacts.relations[${index}]`;
      itemCommon(item, ['itemId', 'kind', 'placeEntityId', 'referencePlaceEntityIds', ...(Object.hasOwn(item,'source')?['source','replacesItemIds']:[]), 'text', 'evidenceRefs'], path);
      if(Object.hasOwn(item,'source')){try{validatePlaceSource(item.source);}catch{fail('V3_FLOORMEMORY_INVALID',`${path}.source`);}uuidList(item.replacesItemIds,`${path}.replacesItemIds`);}
      enumValue(item.kind, ['locatedIn', 'onFloor', 'relative'], 'V3_FLOORMEMORY_INVALID', `${path}.kind`);
      uuid(item.placeEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.placeEntityId`);
      const refs = uuidList(item.referencePlaceEntityIds, `${path}.referencePlaceEntityIds`);
      if (refs.length > 2 || new Set(refs).size !== refs.length || refs.includes(item.placeEntityId)
        || item.kind === 'locatedIn' && refs.length !== 1 || item.kind === 'onFloor' && refs.length > 1) fail('V3_FLOORMEMORY_INVALID', path);
      if(item.source){if(typeof item.text!=='string')fail('V3_FLOORMEMORY_INVALID',`${path}.text`);}else text(item.text, 'V3_FLOORMEMORY_INVALID', `${path}.text`, { max: 1000 });
      const evidence = evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`, { required: true });
      if (evidence.some(ref => ['privateCognition', 'interpretation'].includes(ref.evidenceMode))) fail('V3_FLOORMEMORY_INVALID', `${path}.evidenceRefs`);
    });}
    const parentBySource = new Map();
    for (const [index, item] of containments.entries()) {
      const path = `spatialFacts.containments[${index}]`;
      exact(item, ['itemId', 'placeEntityId', 'parentEntityId', 'evidenceRefs',...(Object.hasOwn(item,'identityChange')?['identityChange']:[]),...(Object.hasOwn(item,'replacesItemIds')?['replacesItemIds']:[])], 'V3_FLOORMEMORY_INVALID', path);
      if(Object.hasOwn(item,'identityChange')&&item.identityChange!=='ownershipChanged')fail('V3_FLOORMEMORY_INVALID',`${path}.identityChange`);
      if(Object.hasOwn(item,'replacesItemIds')&&(item.identityChange!=='ownershipChanged'||!Array.isArray(item.replacesItemIds)||item.replacesItemIds.some(value=>!isUuid(value)||value===item.itemId)||new Set(item.replacesItemIds).size!==item.replacesItemIds.length))fail('V3_FLOORMEMORY_INVALID',`${path}.replacesItemIds`);
      uuid(item.itemId, 'V3_FLOORMEMORY_INVALID', `${path}.itemId`);
      const placeId = uuid(item.placeEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.placeEntityId`);
      const parentId = item.parentEntityId===null&&item.identityChange==='ownershipChanged'?null:uuid(item.parentEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.parentEntityId`);
      if (placeId === parentId) fail('V3_FLOORMEMORY_INVALID', `${path}.parentEntityId`);
      const refs = evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`, { required: true });
      for (const sourceFloorId of new Set(refs.map(ref => ref.floorId))) {
        const parents = parentBySource.get(sourceFloorId) ?? new Map();
        const priorParent = parents.get(placeId);
        if (parents.has(placeId) && priorParent !== parentId) fail('V3_FLOORMEMORY_INVALID', `${path}.parentEntityId`);
        parents.set(placeId, parentId); parentBySource.set(sourceFloorId, parents);
      }
    }
    for (const parentByPlace of parentBySource.values()) for (const placeId of parentByPlace.keys()) {
      const seen = new Set([placeId]); let current = placeId;
      while (parentByPlace.has(current)) { current = parentByPlace.get(current); if (seen.has(current)) fail('V3_FLOORMEMORY_INVALID', 'spatialFacts.containments'); seen.add(current); }
    }
    const positionsBySource = new Map();
    for (const [index, item] of positions.entries()) {
      const path = `spatialFacts.positions[${index}]`;
      exact(item, ['itemId', 'subjectEntityId', 'placeEntityId', 'status', 'evidenceRefs'], 'V3_FLOORMEMORY_INVALID', path);
      uuid(item.itemId, 'V3_FLOORMEMORY_INVALID', `${path}.itemId`);
      const subjectId = uuid(item.subjectEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.subjectEntityId`);
      uuid(item.placeEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.placeEntityId`, { nullable: true });
      enumValue(item.status, ['confirmed', 'lastSeen', 'leftUnknown'], 'V3_FLOORMEMORY_INVALID', `${path}.status`);
      if (item.status !== 'leftUnknown' && item.placeEntityId === null) fail('V3_FLOORMEMORY_INVALID', `${path}.placeEntityId`);
      const refs = evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`, { required: true });
      const signature = JSON.stringify([item.placeEntityId, item.status]);
      for (const sourceFloorId of new Set(refs.map(ref => ref.floorId))) {
        const positions = positionsBySource.get(sourceFloorId) ?? new Map();
        const prior = positions.get(subjectId);
        if (prior && prior !== signature) fail('V3_FLOORMEMORY_INVALID', `${path}.subjectEntityId`);
        positions.set(subjectId, signature); positionsBySource.set(sourceFloorId, positions);
      }
    }
  }
  exact(value.summary, ['aiText', 'userText', 'effectiveSource', 'revisionNote'], 'V3_FLOORMEMORY_INVALID', 'summary');
  text(value.summary.aiText, 'V3_FLOORMEMORY_INVALID', 'summary.aiText', { max: 4000 });
  if (value.summary.userText !== null) text(value.summary.userText, 'V3_FLOORMEMORY_INVALID', 'summary.userText', { max: 4000 });
  enumValue(value.summary.effectiveSource, ['ai', 'user'], 'V3_FLOORMEMORY_INVALID', 'summary.effectiveSource');
  if (value.summary.effectiveSource === 'user' && !value.summary.userText?.trim()) fail('V3_FLOORMEMORY_INVALID', 'summary.effectiveSource');
  if (value.summary.revisionNote !== null) text(value.summary.revisionNote, 'V3_FLOORMEMORY_INVALID', 'summary.revisionNote', { max: 1000 });
  value.summaryEvidenceRefs = evidenceList(value.summaryEvidenceRefs, sourceFloorIds, 'summaryEvidenceRefs', { detach: true });
  for (const field of ARRAY_FIELDS) boundedArray(value[field], 'V3_FLOORMEMORY_INVALID', field, field === 'exactAnchors' ? EXACT_ANCHOR_LIMIT : FLOOR_MEMORY_ITEM_LIMIT);
  if (hasSuppressedExactAnchorIds) value.suppressedExactAnchorIds = uuidList(value.suppressedExactAnchorIds, 'suppressedExactAnchorIds', 10000);

  value.chronology.forEach((item, index) => {
    const path = `chronology[${index}]`; itemCommon(item, ['itemId', 'time', 'description', 'evidenceRefs'], path);
    exact(item.time, ['kind', 'sourceText', 'normalized', 'precision', 'relativeToFloorId'], 'V3_FLOORMEMORY_INVALID', `${path}.time`);
    enumValue(item.time.kind, ['explicit', 'relative', 'sequenceOnly', 'unknown'], 'V3_FLOORMEMORY_INVALID', `${path}.time.kind`);
    if (item.time.sourceText !== null) text(item.time.sourceText, 'V3_FLOORMEMORY_INVALID', `${path}.time.sourceText`, { max: 500 });
    if (item.time.normalized !== null) text(item.time.normalized, 'V3_FLOORMEMORY_INVALID', `${path}.time.normalized`, { max: 500 });
    enumValue(item.time.precision, ['exact', 'approximate', 'unresolved'], 'V3_FLOORMEMORY_INVALID', `${path}.time.precision`);
    uuid(item.time.relativeToFloorId, 'V3_FLOORMEMORY_INVALID', `${path}.time.relativeToFloorId`, { nullable: true });
    text(item.description, 'V3_FLOORMEMORY_INVALID', `${path}.description`, { max: 2000 }); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.locations.forEach((item, index) => {
    const path = `locations[${index}]`; itemCommon(item, ['itemId', 'entityId', 'name', 'change', 'participantEntityIds', 'evidenceRefs'], path);
    uuid(item.entityId, 'V3_FLOORMEMORY_INVALID', `${path}.entityId`, { nullable: true }); text(item.name, 'V3_FLOORMEMORY_INVALID', `${path}.name`, { max: 500 });
    enumValue(item.change, ['present', 'entered', 'left', 'movedThrough', 'mentioned'], 'V3_FLOORMEMORY_INVALID', `${path}.change`); uuidList(item.participantEntityIds, `${path}.participantEntityIds`); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.participants.forEach((item, index) => {
    const path = `participants[${index}]`; exact(item, ['entityId', 'presence', 'evidenceRefs'], 'V3_FLOORMEMORY_INVALID', path);
    uuid(item.entityId, 'V3_FLOORMEMORY_INVALID', `${path}.entityId`); enumValue(item.presence, ['present', 'remote', 'mentioned', 'privateCognitionOnly'], 'V3_FLOORMEMORY_INVALID', `${path}.presence`); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.actions.forEach((item, index) => {
    const path = `actions[${index}]`; itemCommon(item, ['itemId', 'actorEntityId', 'targetEntityIds', 'action', 'completion', 'result', 'evidenceRefs'], path);
    uuid(item.actorEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.actorEntityId`); uuidList(item.targetEntityIds, `${path}.targetEntityIds`); text(item.action, 'V3_FLOORMEMORY_INVALID', `${path}.action`, { max: 2000 });
    enumValue(item.completion, ['intended', 'attempted', 'completed', 'interrupted', 'uncertain'], 'V3_FLOORMEMORY_INVALID', `${path}.completion`); if (item.result !== null) text(item.result, 'V3_FLOORMEMORY_INVALID', `${path}.result`, { max: 2000 }); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.observations.forEach((item, index) => {
    const path = `observations[${index}]`; itemCommon(item, ['itemId', 'subjectEntityId', 'kind', 'description', 'evidenceRefs'], path);
    uuid(item.subjectEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.subjectEntityId`, { nullable: true }); enumValue(item.kind, ['physical', 'injury', 'object', 'environment', 'situational', 'other'], 'V3_FLOORMEMORY_INVALID', `${path}.kind`); text(item.description, 'V3_FLOORMEMORY_INVALID', `${path}.description`, { max: 2000 }); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.informationTransfers.forEach((item, index) => {
    const path = `informationTransfers[${index}]`; itemCommon(item, ['itemId', 'fromEntityId', 'toEntityIds', 'claimText', 'channel', 'evidenceRefs'], path);
    uuid(item.fromEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.fromEntityId`, { nullable: true }); uuidList(item.toEntityIds, `${path}.toEntityIds`); text(item.claimText, 'V3_FLOORMEMORY_INVALID', `${path}.claimText`, { max: 2000 }); enumValue(item.channel, ['told', 'shown', 'written', 'overheard', 'discovered'], 'V3_FLOORMEMORY_INVALID', `${path}.channel`); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.privateCognition.forEach((item, index) => {
    const path = `privateCognition[${index}]`; itemCommon(item, ['itemId', 'ownerEntityId', 'kind', 'content', 'expressedPublicly', 'evidenceRefs'], path);
    uuid(item.ownerEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.ownerEntityId`); enumValue(item.kind, ['thought', 'emotion', 'intention', 'dream', 'privateDecision', 'suspicion'], 'V3_FLOORMEMORY_INVALID', `${path}.kind`); text(item.content, 'V3_FLOORMEMORY_INVALID', `${path}.content`, { max: 2000 }); if (item.expressedPublicly !== false) fail('V3_FLOORMEMORY_INVALID', `${path}.expressedPublicly`); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.commitments.forEach((item, index) => {
    const path = `commitments[${index}]`, joint = Object.hasOwn(item ?? {}, 'coSpeakerEntityIds');
    itemCommon(item, ['itemId', 'speakerEntityId', ...(joint ? ['coSpeakerEntityIds'] : []), 'targetEntityIds', 'kind', 'content', 'status', 'exactAnchorId', 'evidenceRefs'], path);
    if (joint) {
      const ids = uuidList(item.coSpeakerEntityIds, path + '.coSpeakerEntityIds', 39);
      if (item.kind !== 'agreement' || !ids.length || new Set(commitmentSpeakers(item)).size !== ids.length + 1) fail('V3_FLOORMEMORY_INVALID', path + '.coSpeakerEntityIds');
    }
    uuid(item.speakerEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.speakerEntityId`); uuidList(item.targetEntityIds, `${path}.targetEntityIds`); enumValue(item.kind, ['promise', 'agreement', 'command', 'codePhrase', 'plan', 'boundary'], 'V3_FLOORMEMORY_INVALID', `${path}.kind`); text(item.content, 'V3_FLOORMEMORY_INVALID', `${path}.content`, { max: 2000 }); enumValue(item.status, ['made', 'accepted', 'refused', 'uncertain'], 'V3_FLOORMEMORY_INVALID', `${path}.status`); uuid(item.exactAnchorId, 'V3_FLOORMEMORY_INVALID', `${path}.exactAnchorId`, { nullable: true }); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.eventFragments.forEach((item, index) => {
    const path = `eventFragments[${index}]`; itemCommon(item, ['itemId', 'title', 'description', 'candidateStatus', 'eventId', 'evidenceRefs'], path); text(item.title, 'V3_FLOORMEMORY_INVALID', `${path}.title`, { max: 500 }); text(item.description, 'V3_FLOORMEMORY_INVALID', `${path}.description`, { max: 2000 }); enumValue(item.candidateStatus, ['candidate', 'promoted', 'rejected'], 'V3_FLOORMEMORY_INVALID', `${path}.candidateStatus`); uuid(item.eventId, 'V3_FLOORMEMORY_INVALID', `${path}.eventId`, { nullable: true }); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.exactAnchors.forEach((item, index) => {
    const path = `exactAnchors[${index}]`;
    const isManual = item.manual === true;
    const hasSourceType = Object.hasOwn(item, 'sourceType');
    const hasSourceSnapshotIndex = Object.hasOwn(item, 'sourceSnapshotIndex');
    const hasSourceFloorId = Object.hasOwn(item, 'sourceFloorId');
    const hasKnownEntityIds = Object.hasOwn(item, 'knownEntityIds');
    exact(item, ['anchorId', 'kind', 'exactText', 'occurrence', 'speakerEntityId', 'whyPreserve', ...(isManual ? ['manual', 'carrier', ...(hasKnownEntityIds ? ['knownEntityIds'] : [])] : []), ...(hasSourceFloorId ? ['sourceFloorId'] : []), ...(hasSourceType ? ['sourceType'] : []), ...(hasSourceSnapshotIndex ? ['sourceSnapshotIndex'] : [])], 'V3_FLOORMEMORY_INVALID', path); uuid(item.anchorId, 'V3_FLOORMEMORY_INVALID', `${path}.anchorId`); enumValue(item.kind, ['promise', 'codePhrase', 'wording', 'number', 'date', 'riddle', 'title', 'other'], 'V3_FLOORMEMORY_INVALID', `${path}.kind`); text(item.exactText, 'V3_FLOORMEMORY_INVALID', `${path}.exactText`, { max: 2000 }); if (!Number.isSafeInteger(item.occurrence) || item.occurrence < 1) fail('V3_FLOORMEMORY_INVALID', `${path}.occurrence`); uuid(item.speakerEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.speakerEntityId`, { nullable: true }); text(item.whyPreserve, 'V3_FLOORMEMORY_INVALID', `${path}.whyPreserve`, { max: 1000 });
    if (isManual) { text(item.carrier, 'V3_FLOORMEMORY_INVALID', `${path}.carrier`, { max: 500 }); if (hasKnownEntityIds) uuidList(item.knownEntityIds, `${path}.knownEntityIds`, 80); if (hasSourceType || hasSourceSnapshotIndex) fail('V3_FLOORMEMORY_INVALID', path); }
    else if (hasKnownEntityIds) fail('V3_FLOORMEMORY_INVALID', `${path}.knownEntityIds`);
    if (hasSourceFloorId && !sourceFloorIds.includes(item.sourceFloorId)) fail('V3_FLOORMEMORY_INVALID', `${path}.sourceFloorId`);
    if (hasSourceType) enumValue(item.sourceType, ['assistant', 'precedingUser'], 'V3_FLOORMEMORY_INVALID', `${path}.sourceType`);
    if (hasSourceSnapshotIndex && (!Number.isSafeInteger(item.sourceSnapshotIndex) || item.sourceSnapshotIndex < 0)) fail('V3_FLOORMEMORY_INVALID', `${path}.sourceSnapshotIndex`);
    if ((item.sourceType === 'precedingUser') !== hasSourceSnapshotIndex) fail('V3_FLOORMEMORY_INVALID', `${path}.sourceSnapshotIndex`);
  });
  value.openLoops.forEach((item, index) => {
    const path = `openLoops[${index}]`; itemCommon(item, ['itemId', 'description', 'ownerEntityIds', 'candidateThreadId', 'evidenceRefs'], path); text(item.description, 'V3_FLOORMEMORY_INVALID', `${path}.description`, { max: 2000 }); uuidList(item.ownerEntityIds, `${path}.ownerEntityIds`); uuid(item.candidateThreadId, 'V3_FLOORMEMORY_INVALID', `${path}.candidateThreadId`, { nullable: true }); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  value.ambiguities.forEach((item, index) => {
    const path = `ambiguities[${index}]`; itemCommon(item, ['itemId', 'question', 'possibleReadings', 'evidenceRefs'], path); text(item.question, 'V3_FLOORMEMORY_INVALID', `${path}.question`, { max: 2000 }); boundedArray(item.possibleReadings, 'V3_FLOORMEMORY_INVALID', `${path}.possibleReadings`, 12).forEach((reading, readIndex) => text(reading, 'V3_FLOORMEMORY_INVALID', `${path}.possibleReadings[${readIndex}]`, { max: 1000 })); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`, { required: false });
  });
  value.cseSignals.forEach((item, index) => {
    const path = `cseSignals[${index}]`; itemCommon(item, ['itemId', 'subjectEntityId', 'objectEntityId', 'signalType', 'description', 'evidenceRefs'], path); uuid(item.subjectEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.subjectEntityId`); uuid(item.objectEntityId, 'V3_FLOORMEMORY_INVALID', `${path}.objectEntityId`, { nullable: true }); enumValue(item.signalType, ['emotion', 'boundary', 'conflict', 'reconciliation', 'vulnerability', 'trust', 'betrayal', 'repeatedPattern', 'relationDefinition', 'persistentCondition', 'other'], 'V3_FLOORMEMORY_INVALID', `${path}.signalType`); text(item.description, 'V3_FLOORMEMORY_INVALID', `${path}.description`, { max: 2000 }); evidenceList(item.evidenceRefs, sourceFloorIds, `${path}.evidenceRefs`);
  });
  const validateSourceIndex = (source, path) => {
    const sourceFloorId = source?.floorId ?? source?.sourceFloorId ?? value.floorId;
    const sourceSnapshot = value.sourceFloorSnapshots?.find(snapshot => snapshot.floorId === sourceFloorId);
    const sourceMessageCount = sourceSnapshot?.sourceUserInputSnapshot?.messages?.length ?? value.sourceUserInputSnapshot?.messages?.length ?? 0;
    if (source?.sourceType === 'precedingUser' && source.sourceSnapshotIndex >= sourceMessageCount) fail('V3_FLOORMEMORY_INVALID', `${path}.sourceSnapshotIndex`);
  };
  value.summaryEvidenceRefs.forEach((item, index) => validateSourceIndex(item, `summaryEvidenceRefs[${index}]`));
  for (const field of ['chronology', 'locations', 'participants', 'actions', 'observations', 'informationTransfers', 'privateCognition', 'commitments', 'eventFragments', 'openLoops', 'ambiguities', 'cseSignals']) {
    value[field].forEach((item, itemIndex) => (item.evidenceRefs ?? []).forEach((evidence, evidenceIndex) => validateSourceIndex(evidence, `${field}[${itemIndex}].evidenceRefs[${evidenceIndex}]`)));
  }
  value.exactAnchors.forEach((item, index) => validateSourceIndex(item, `exactAnchors[${index}]`));
  const itemIds = new Set();
  for (const field of ARRAY_FIELDS.filter(name => !['participants', 'exactAnchors'].includes(name))) {
    for (const [index, item] of value[field].entries()) {
      if (itemIds.has(item.itemId)) fail('V3_FLOORMEMORY_DUPLICATE_ITEM_ID', `${field}[${index}].itemId`);
      itemIds.add(item.itemId);
    }
  }
  const anchorIds = new Set();
  const anchorOccurrences = new Set();
  for (const [index, anchor] of value.exactAnchors.entries()) {
    if (anchorIds.has(anchor.anchorId)) fail('V3_FLOORMEMORY_DUPLICATE_ANCHOR_ID', `exactAnchors[${index}].anchorId`);
    const occurrenceKey = anchor.manual === true ? JSON.stringify(['manual', anchor.anchorId])
      : JSON.stringify([anchor.sourceFloorId ?? value.floorId, anchor.sourceType ?? 'assistant', anchor.sourceSnapshotIndex ?? null, anchor.exactText, anchor.occurrence]);
    if (anchorOccurrences.has(occurrenceKey)) fail('V3_FLOORMEMORY_DUPLICATE_ANCHOR_OCCURRENCE', `exactAnchors[${index}].occurrence`);
    anchorIds.add(anchor.anchorId); anchorOccurrences.add(occurrenceKey);
  }
  value.commitments.forEach((item, index) => { if (item.exactAnchorId && !anchorIds.has(item.exactAnchorId)) fail('V3_FLOORMEMORY_ANCHOR_REF_INVALID', `commitments[${index}].exactAnchorId`); });
  return Object.freeze(value);
}

export function memorySourceFloorIds(memory) {
  return Array.isArray(memory?.sourceFloorIds) && memory.sourceFloorIds.length ? [...memory.sourceFloorIds] : memory?.floorId ? [memory.floorId] : [];
}

export function validateEntityRecord(input, { expectedChatId } = {}) {
  const value = clone(input);
  const hasIdentityBrief = Object.hasOwn(value, 'identityBrief');
  const hasIdentityBriefSource = Object.hasOwn(value, 'identityBriefSource');
  exact(value, ['schemaVersion', 'recordType', 'id', 'chatId', 'narrativeGeneration', 'entityType', 'displayName', 'aliases', 'specialRole', 'firstSeenFloorId', 'lastSeenFloorId', 'status', 'mergedIntoEntityId', 'mergeEvidenceRefs', 'baselineClaimIds', ...(hasIdentityBrief ? ['identityBrief'] : []), ...(hasIdentityBriefSource ? ['identityBriefSource'] : []), ...(Object.hasOwn(value, 'nameKind') ? ['nameKind'] : []), 'createdAt', 'updatedAt', 'recordStatus', 'supersedes'], 'V3_ENTITY_INVALID');
  common(value, 'entity', expectedChatId);
  enumValue(value.entityType, [...ENTITY_TYPES], 'V3_ENTITY_INVALID', 'entityType'); text(value.displayName, 'V3_ENTITY_INVALID', 'displayName', { max: 500 }); enumValue(value.specialRole, ['char', 'user', 'none'], 'V3_ENTITY_INVALID', 'specialRole');
  if (Object.hasOwn(value, 'nameKind')) enumValue(value.nameKind, ['temporary', 'stable', 'named'], 'V3_ENTITY_INVALID', 'nameKind');
  if (hasIdentityBrief) text(value.identityBrief, 'V3_ENTITY_INVALID', 'identityBrief', { max: 400 });
  if (hasIdentityBriefSource) {
    validateIdentityBriefSource(value.identityBriefSource);
    if (!hasIdentityBrief || identityFactsText(value.identityBriefSource.facts) !== value.identityBrief) fail('V3_ENTITY_INVALID', 'identityBriefSource');
  }
  uuid(value.firstSeenFloorId, 'V3_ENTITY_INVALID', 'firstSeenFloorId', { nullable: true }); uuid(value.lastSeenFloorId, 'V3_ENTITY_INVALID', 'lastSeenFloorId', { nullable: true }); enumValue(value.status, ['provisional', 'established', 'merged', 'invalidated'], 'V3_ENTITY_INVALID', 'status'); uuid(value.mergedIntoEntityId, 'V3_ENTITY_INVALID', 'mergedIntoEntityId', { nullable: true });
  boundedArray(value.aliases, 'V3_ENTITY_INVALID', 'aliases', 80).forEach((alias, index) => { const path = `aliases[${index}]`; exact(alias, ['name', 'normalized', 'kind', 'evidenceRefs', 'baselineClaimIds'], 'V3_ENTITY_INVALID', path); text(alias.name, 'V3_ENTITY_INVALID', `${path}.name`, { max: 500 }); text(alias.normalized, 'V3_ENTITY_INVALID', `${path}.normalized`, { max: 500 }); enumValue(alias.kind, ['canonical', 'nickname', 'title', 'disguise', 'uncertain'], 'V3_ENTITY_INVALID', `${path}.kind`); boundedArray(alias.evidenceRefs, 'V3_ENTITY_INVALID', `${path}.evidenceRefs`, 40).forEach((evidence, evidenceIndex) => validateEvidenceRef(evidence, { path: `${path}.evidenceRefs[${evidenceIndex}]` })); boundedArray(alias.baselineClaimIds, 'V3_ENTITY_INVALID', `${path}.baselineClaimIds`, 40).forEach((id, idIndex) => uuid(id, 'V3_ENTITY_INVALID', `${path}.baselineClaimIds[${idIndex}]`)); });
  boundedArray(value.mergeEvidenceRefs, 'V3_ENTITY_INVALID', 'mergeEvidenceRefs', 40).forEach((evidence, index) => validateEvidenceRef(evidence, { path: `mergeEvidenceRefs[${index}]` })); boundedArray(value.baselineClaimIds, 'V3_ENTITY_INVALID', 'baselineClaimIds', 40).forEach((id, index) => uuid(id, 'V3_ENTITY_INVALID', `baselineClaimIds[${index}]`));
  return Object.freeze(value);
}

export function collectFloorMemoryEntityIds(memory, { includeReviewCandidates = true } = {}) {
  const result = new Set();
  const add = value => { if (isUuid(value)) result.add(value); };
  const addMany = values => (Array.isArray(values) ? values : []).forEach(add);
  memory.summaryEvidenceRefs.forEach(addEvidence => add(addEvidence.sourceEntityId));
  memory.locations.forEach(item => { add(item.entityId); addMany(item.participantEntityIds); });
  memory.participants.forEach(item => add(item.entityId));
  memory.actions.forEach(item => { add(item.actorEntityId); addMany(item.targetEntityIds); });
  memory.observations.forEach(item => add(item.subjectEntityId));
  memory.informationTransfers.forEach(item => { add(item.fromEntityId); addMany(item.toEntityIds); });
  memory.privateCognition.forEach(item => add(item.ownerEntityId));
  memory.commitments.forEach(item => { addMany(commitmentSpeakers(item)); addMany(item.targetEntityIds); });
  memory.exactAnchors.forEach(item => { add(item.speakerEntityId); if (item.manual === true) addMany(item.knownEntityIds); });
  memory.openLoops.forEach(item => addMany(item.ownerEntityIds));
  memory.cseSignals.forEach(item => { add(item.subjectEntityId); add(item.objectEntityId); });
  for (const field of ['chronology', 'locations', 'participants', 'actions', 'observations', 'informationTransfers', 'privateCognition', 'commitments', 'eventFragments', 'openLoops', 'ambiguities', 'cseSignals']) {
    memory[field].forEach(item => (item.evidenceRefs ?? []).forEach(evidence => add(evidence.sourceEntityId)));
  }
  for (const event of memory.qianshiDelta?.events ?? []) for (const person of event.people ?? []) add(person.entityId);
  for (const item of memory.spatialFacts?.containments ?? []) { add(item.placeEntityId); add(item.parentEntityId); item.evidenceRefs.forEach(evidence => add(evidence.sourceEntityId)); }
  for (const item of memory.spatialFacts?.positions ?? []) { add(item.subjectEntityId); add(item.placeEntityId); item.evidenceRefs.forEach(evidence => add(evidence.sourceEntityId)); }
  for (const item of memory.spatialFacts?.features ?? []) { add(item.placeEntityId); item.evidenceRefs.forEach(evidence => add(evidence.sourceEntityId)); }
  for (const item of memory.spatialFacts?.relations ?? []) { add(item.placeEntityId); addMany(item.referencePlaceEntityIds); item.evidenceRefs.forEach(evidence => add(evidence.sourceEntityId)); }
  if (includeReviewCandidates) for (const candidate of memory.qianshiDelta?.historyReview?.candidates ?? []) {
    for (const person of candidate.event?.people ?? []) add(person.entityId);
  }
  return result;
}

export function collectStateDeltaEntityIds(delta) {
  const result = new Set();
  const add = value => { if (isUuid(value)) result.add(value); };
  const addStateItems = items => (items ?? []).forEach(item => add(item.towardEntityId));
  for (const subject of delta.subjectSnapshots ?? []) {
    add(subject.subjectEntityId);
    for (const category of ['core', 'adaptive', 'situational']) addStateItems(subject[category]);
  }
  for (const subject of delta.fixedChanges ?? []) {
    add(subject.subjectEntityId);
    for (const change of subject.items ?? []) for (const item of [change.before, change.after]) add(item?.towardEntityId);
  }
  for (const audit of delta.source?.calibrationAudit ?? []) {
    add(audit.subjectEntityId);
    add(audit.previousTowardEntityId);
    add(audit.towardEntityId);
  }
  return result;
}

export function projectEntityFloorBounds(entities = [], floors = [], floorMemories = [], stateDeltas = []) {
  const floorsById = new Map(floors.map(floor => [floor.id, floor]));
  const refsByFloor = new Map(floors.map(floor => [floor.id, new Set()]));
  for (const memory of floorMemories) {
    const anchorRefs = refsByFloor.get(memory.floorId);
    if (anchorRefs) for (const id of collectFloorMemoryEntityIds(memory)) anchorRefs.add(id);
    if (memorySourceFloorIds(memory).length < 2) continue;
    const addAtEvidence = (evidenceRefs, entityIds) => {
      for (const evidence of evidenceRefs ?? []) {
        const refs = refsByFloor.get(evidence.floorId ?? memory.floorId);
        if (refs) for (const entityId of entityIds.filter(isUuid)) refs.add(entityId);
      }
    };
    memory.summaryEvidenceRefs.forEach(evidence => addAtEvidence([evidence], [evidence.sourceEntityId]));
    const fields = [
      ['locations', item => [item.entityId, ...(item.participantEntityIds ?? [])]],
      ['participants', item => [item.entityId]],
      ['actions', item => [item.actorEntityId, ...(item.targetEntityIds ?? [])]],
      ['observations', item => [item.subjectEntityId]],
      ['informationTransfers', item => [item.fromEntityId, ...(item.toEntityIds ?? [])]],
      ['privateCognition', item => [item.ownerEntityId]],
      ['commitments', item => [...commitmentSpeakers(item), ...(item.targetEntityIds ?? [])]],
      ['openLoops', item => [...(item.ownerEntityIds ?? [])]],
      ['cseSignals', item => [item.subjectEntityId, item.objectEntityId]],
    ];
    for (const [field, idsFor] of fields) for (const item of memory[field] ?? []) addAtEvidence(item.evidenceRefs, idsFor(item));
    for (const anchor of memory.exactAnchors ?? []) addAtEvidence([{ floorId: anchor.sourceFloorId ?? memory.floorId }], [anchor.speakerEntityId, ...(anchor.knownEntityIds ?? [])]);
  }
  for (const delta of stateDeltas) {
    const refs = refsByFloor.get(delta.floorId);
    if (!refs) continue;
    for (const subject of delta.subjectSnapshots ?? []) {
      refs.add(subject.subjectEntityId);
      for (const item of [...(subject.core ?? []), ...(subject.adaptive ?? []), ...(subject.situational ?? [])]) if (item.towardEntityId) refs.add(item.towardEntityId);
    }
    for (const subject of delta.fixedChanges ?? []) {
      refs.add(subject.subjectEntityId);
      for (const change of subject.items) for (const item of [change.before, change.after]) if (item?.towardEntityId) refs.add(item.towardEntityId);
    }
  }
  const bounds = new Map();
  for (const floor of floors) for (const entityId of refsByFloor.get(floor.id) ?? []) {
    const prior = bounds.get(entityId);
    bounds.set(entityId, { first: prior?.first ?? floor.id, last: floor.id });
  }
  const liveFloorIds = new Set(floors.map(floor => floor.id));
  return entities.map(entity => {
    const bound = bounds.get(entity.id);
    if (bound) return Object.freeze({ ...entity, narrativeGeneration: floorsById.get(bound.first).narrativeGeneration, firstSeenFloorId: bound.first, lastSeenFloorId: bound.last });
    if ((entity.firstSeenFloorId === null || liveFloorIds.has(entity.firstSeenFloorId))
      && (entity.lastSeenFloorId === null || liveFloorIds.has(entity.lastSeenFloorId))) return entity;
    return Object.freeze({ ...entity, firstSeenFloorId: null, lastSeenFloorId: null });
  });
}

export async function validateMemoryGraph({ root = null, checkpoint, run = null, floors = [], floorMemories = [], entities = [], indexes = [], indexKeys = [], allowMissingIndexes = false, allowLegacySnapshot = false, pauseValidation = null } = {}) {
  const chatId = root?.chatId ?? checkpoint?.chatId;
  const safeMemories = await validateGraphRows(floorMemories, memory => {
    const saved = openingSnapshots.get(memory);
    if (saved) {
      const reusable = !saved.consumed && saved.snapshot.chatId === chatId;
      saved.consumed = true;
      if (reusable) return saved.snapshot;
      return validateFloorMemory(saved.snapshot, { expectedChatId: chatId });
    }
    return validateFloorMemory(memory, { expectedChatId: chatId });
  }, pauseValidation);
  const safeEntities = await validateGraphRows(entities, entity => validateEntityRecord(entity, { expectedChatId: chatId }), pauseValidation);
  const entityIds = safeEntities.map(entity => entity.id);
  await validateFoundationGraph({ root, checkpoint, run, floors, indexes, indexKeys, entityIds, allowMissingIndexes, allowLegacySnapshot, pauseValidation });
  if (checkpoint.producedRefs.floorMemories.length !== safeMemories.length || checkpoint.producedRefs.floorMemories.some((id, index) => id !== safeMemories[index]?.id)) fail('V3_MEMORY_GRAPH_MEMORY_LIST_INVALID');
  if (checkpoint.producedRefs.entities.length !== safeEntities.length || checkpoint.producedRefs.entities.some((id, index) => id !== safeEntities[index]?.id)) fail('V3_MEMORY_GRAPH_ENTITY_LIST_INVALID');
  const floorsById = new Map(floors.map(floor => [floor.id, floor]));
  const floorOrder = new Map(floors.map((floor, index) => [floor.id, index]));
  const entitiesById = new Map(safeEntities.map(entity => [entity.id, entity]));
  const seenFloors = new Set();
  for (const memory of safeMemories) {
    if (pauseValidation && seenFloors.size % 64 === 0) await pauseValidation();
    const memoryFloor = floorsById.get(memory.floorId);
    if (!memoryFloor || memory.narrativeGeneration !== memoryFloor.narrativeGeneration || seenFloors.has(memory.floorId)) fail('V3_MEMORY_GRAPH_FLOOR_REF_INVALID');
    const sourceFloorIds = memorySourceFloorIds(memory);
    if (sourceFloorIds.some(floorId => !floorsById.has(floorId))
      || sourceFloorIds.some((floorId, index) => index > 0 && floorOrder.get(floorId) !== floorOrder.get(sourceFloorIds[index - 1]) + 1)) fail('V3_MEMORY_GRAPH_FLOOR_REF_INVALID');
    seenFloors.add(memory.floorId);
    for (const entityId of collectFloorMemoryEntityIds(memory, { includeReviewCandidates: false })) if (!entitiesById.has(entityId)) fail('V3_MEMORY_GRAPH_ENTITY_REF_INVALID');
    for (const anchor of memory.exactAnchors) for (const entityId of anchor.knownEntityIds ?? []) {
      if (entitiesById.get(entityId)?.entityType !== 'person') fail('V3_MEMORY_GRAPH_ENTITY_TYPE_INVALID');
    }
    const sourceContentFor = source => {
      const sourceFloorId = source?.floorId ?? source?.sourceFloorId ?? memory.floorId;
      const sourceFloor = floorsById.get(sourceFloorId);
      const sourceSnapshot = memory.sourceFloorSnapshots?.find(item => item.floorId === sourceFloorId);
      return source?.sourceType === 'precedingUser'
        ? sourceSnapshot?.sourceUserInputSnapshot?.messages?.[source.sourceSnapshotIndex]?.content
          ?? (sourceFloorId === memory.floorId ? memory.sourceUserInputSnapshot?.messages?.[source.sourceSnapshotIndex]?.content : null)
        : sourceSnapshot?.canonicalContent ?? (sourceFloorId === memory.floorId ? memory.sourceCanonicalContent : null) ?? sourceFloor?.content?.canonicalContent ?? null;
    };
    const checkQuote = evidence => {
      const sourceContent = sourceContentFor(evidence);
      if (typeof sourceContent !== 'string') return false;
      let occurrence = 0, offset = -1;
      while ((offset = sourceContent.indexOf(evidence.quotedText, offset + 1)) !== -1) { occurrence += 1; if (occurrence === evidence.occurrence) return true; }
      return false;
    };
    const evidence = [...memory.summaryEvidenceRefs];
    for (const field of ['chronology', 'locations', 'participants', 'actions', 'observations', 'informationTransfers', 'privateCognition', 'commitments', 'eventFragments', 'openLoops', 'ambiguities', 'cseSignals']) memory[field].forEach(item => evidence.push(...(item.evidenceRefs ?? [])));
    for (const item of memory.spatialFacts?.containments ?? []) evidence.push(...item.evidenceRefs);
    for (const item of memory.spatialFacts?.positions ?? []) evidence.push(...item.evidenceRefs);
    for (const item of memory.spatialFacts?.features ?? []) evidence.push(...item.evidenceRefs);
    for (const item of memory.spatialFacts?.relations ?? []) evidence.push(...item.evidenceRefs);
    if (evidence.some(item => !checkQuote(item))) fail('V3_MEMORY_GRAPH_EVIDENCE_INVALID');
    if (memory.spatialFacts) {
      for (const item of memory.spatialFacts.features ?? []) if (entitiesById.get(item.placeEntityId)?.entityType !== 'place') fail('V3_MEMORY_GRAPH_ENTITY_TYPE_INVALID');
      for (const item of memory.spatialFacts.relations ?? []) for (const id of [item.placeEntityId, ...item.referencePlaceEntityIds]) if (entitiesById.get(id)?.entityType !== 'place') fail('V3_MEMORY_GRAPH_ENTITY_TYPE_INVALID');
      for (const item of memory.spatialFacts.containments) {
        if (entitiesById.get(item.placeEntityId)?.entityType !== 'place' || item.parentEntityId!==null&&entitiesById.get(item.parentEntityId)?.entityType !== 'place') fail('V3_MEMORY_GRAPH_ENTITY_TYPE_INVALID');
      }
      for (const item of memory.spatialFacts.positions) {
        if (!['person', 'group'].includes(entitiesById.get(item.subjectEntityId)?.entityType)
          || (item.placeEntityId && entitiesById.get(item.placeEntityId)?.entityType !== 'place')) fail('V3_MEMORY_GRAPH_ENTITY_TYPE_INVALID');
      }
    }
    for (const anchor of memory.exactAnchors) {
      if (anchor.manual === true) continue;
      const sourceContent = sourceContentFor(anchor);
      if (typeof sourceContent !== 'string') fail('V3_MEMORY_GRAPH_ANCHOR_INVALID');
      let occurrence = 0, offset = -1, found = false;
      while ((offset = sourceContent.indexOf(anchor.exactText, offset + 1)) !== -1) { occurrence += 1; if (occurrence === anchor.occurrence) { found = true; break; } }
      if (!found) fail('V3_MEMORY_GRAPH_ANCHOR_INVALID');
    }
    if (memory.qianshiDelta) for (const event of memory.qianshiDelta.events) {
      if (event.people.some(person => person.entityId !== null && !entitiesById.has(person.entityId))) fail('V3_MEMORY_GRAPH_ENTITY_REF_INVALID');
    }
  }
  for (const entity of safeEntities) {
    if (entity.firstSeenFloorId && !floorsById.has(entity.firstSeenFloorId)) fail('V3_MEMORY_GRAPH_ENTITY_FLOOR_INVALID');
    const firstFloor = entity.firstSeenFloorId ? floorsById.get(entity.firstSeenFloorId) : null;
    if (firstFloor && entity.narrativeGeneration !== firstFloor.narrativeGeneration) fail('V3_MEMORY_GRAPH_ENTITY_GENERATION_INVALID');
  }
  const activeCount = safeMemories.filter(memory => memory.recordStatus === 'active').length;
  const memoryReady = activeCount > 0;
  if (checkpoint.capabilities.memoryReady !== memoryReady || (root && root.capabilities.memoryReady !== memoryReady)) fail('V3_MEMORY_GRAPH_CAPABILITY_INVALID');
  return Object.freeze({ schemaValid: true, referencesValid: true, orderedReplayValid: true });
}

export async function entityIndexKey(value) {
  return `sha256:${await sha256(String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase())}`;
}
