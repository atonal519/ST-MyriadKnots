import { isUuid, sha256 } from '../identity.js';
import { validateMemoryGraph } from './memory-schema.js';
import { validateGraphRows } from './foundation-schema.js';

export const CSE_VISIBILITIES = Object.freeze(['private', 'expressed', 'observable', 'shared', 'authorial']);
export const CSE_ORIGINS = Object.freeze(['baseline', 'floor', 'reasonableProgression', 'manual']);
export const CSE_ISOLATION_CODES = Object.freeze([
  'V3_CSE_OPTIONAL_ITEM_INVALID',
  'V3_CSE_TOWARD_UNBOUND',
  'V3_CSE_EVIDENCE_UNLOCATED',
  'V3_CSE_EVIDENCE_SUBJECT_MISMATCH',
  'V3_CSE_CALIBRATION_EVIDENCE_INSUFFICIENT',
  'V3_CSE_REVIEW_INVALID',
  'V3_CSE_REVIEW_TARGET_AMBIGUOUS',
  'V3_CSE_CATEGORY_PROTOCOL_MIXED',
  'V3_CSE_SUBJECT_UNBOUND',
  'V3_CSE_SUBJECT_DUPLICATE',
  'V3_CSE_USER_HISTORY_CURRENT_CONFIRMATION_MISSING',
]);
export const LATEST_CSE_CALIBRATION_VERSION = 1;
export const isSupportedCseCalibrationVersion = value => Number.isSafeInteger(value)
  && value >= 1
  && value <= LATEST_CSE_CALIBRATION_VERSION;
const HASH = /^sha256:[0-9a-f]{64}$/;
const STATUSES = new Set(['active', 'superseded', 'invalidated']);

function fail(code, path = '') {
  const error = new TypeError(path ? `${code}:${path}` : code);
  error.code = code;
  error.validationPath = path;
  throw error;
}
function clone(value) { try { return structuredClone(value); } catch { fail('V3_CSE_JSON_INVALID'); } }
function object(value, code, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code, path); return value; }
function array(value, code, path, maximum = 160) { if (!Array.isArray(value) || value.length > maximum) fail(code, path); return value; }
function text(value, code, path, { nullable = false, maximum = 12000 } = {}) {
  if (nullable && value === null) return value;
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) fail(code, path);
  return value;
}
function uuid(value, code, path, { nullable = false } = {}) {
  if (nullable && value === null) return value;
  if (!isUuid(value)) fail(code, path);
  return value;
}
function timestamp(value, code, path) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail(code, path); }
function fingerprint(value, code, path) { if (typeof value !== 'string' || !HASH.test(value)) fail(code, path); }
function common(value, type, expectedChatId) {
  if (value.schemaVersion !== 3 || value.recordType !== type) fail(`V3_${type.toUpperCase()}_INVALID`);
  uuid(value.id, `V3_${type.toUpperCase()}_INVALID`, 'id');
  uuid(value.chatId, `V3_${type.toUpperCase()}_INVALID`, 'chatId');
  if (expectedChatId && value.chatId !== expectedChatId) fail(`V3_${type.toUpperCase()}_INVALID`, 'chatId');
  uuid(value.narrativeGeneration, `V3_${type.toUpperCase()}_INVALID`, 'narrativeGeneration');
  timestamp(value.createdAt, `V3_${type.toUpperCase()}_INVALID`, 'createdAt');
  timestamp(value.updatedAt, `V3_${type.toUpperCase()}_INVALID`, 'updatedAt');
  if (Date.parse(value.updatedAt) < Date.parse(value.createdAt)) fail(`V3_${type.toUpperCase()}_INVALID`, 'updatedAt');
  if (!STATUSES.has(value.recordStatus)) fail(`V3_${type.toUpperCase()}_INVALID`, 'recordStatus');
  uuid(value.supersedes, `V3_${type.toUpperCase()}_INVALID`, 'supersedes', { nullable: true });
}

function validateStateItem(value, path) {
  object(value, 'V3_CSE_STATE_ITEM_INVALID', path);
  uuid(value.id, 'V3_CSE_STATE_ITEM_INVALID', `${path}.id`);
  text(value.text, 'V3_CSE_STATE_ITEM_INVALID', `${path}.text`, { maximum: 4000 });
  if (!CSE_VISIBILITIES.includes(value.visibility)) fail('V3_CSE_STATE_ITEM_INVALID', `${path}.visibility`);
  text(value.reason, 'V3_CSE_STATE_ITEM_INVALID', `${path}.reason`, { maximum: 4000 });
  if (!CSE_ORIGINS.includes(value.origin)) fail('V3_CSE_STATE_ITEM_INVALID', `${path}.origin`);
  uuid(value.towardEntityId, 'V3_CSE_STATE_ITEM_INVALID', `${path}.towardEntityId`, { nullable: true });
  uuid(value.sourceFloorId, 'V3_CSE_STATE_ITEM_INVALID', `${path}.sourceFloorId`, { nullable: true });
  uuid(value.sourceDeltaId, 'V3_CSE_STATE_ITEM_INVALID', `${path}.sourceDeltaId`, { nullable: true });
  return value;
}

function validateFixedChange(value, path) {
  object(value, 'V3_STATEDELTA_INVALID', path);
  if (!['core', 'adaptive', 'situational'].includes(value.category)
    || !['add', 'remove', 'refine', 'update'].includes(value.action)) fail('V3_STATEDELTA_INVALID', path);
  if (value.before !== null) validateStateItem(value.before, `${path}.before`);
  if (value.after !== null) validateStateItem(value.after, `${path}.after`);
  if ((value.action === 'add' && (value.before !== null || value.after === null))
    || (value.action === 'remove' && (value.before === null || value.after !== null))
    || (['refine', 'update'].includes(value.action) && (value.before === null || value.after === null))) fail('V3_STATEDELTA_INVALID', path);
}

function validateSubject(value, path, { current = false } = {}) {
  object(value, 'V3_CSE_SUBJECT_INVALID', path);
  uuid(value.subjectEntityId, 'V3_CSE_SUBJECT_INVALID', `${path}.subjectEntityId`);
  for (const field of ['core', 'adaptive', 'situational']) {
    array(value[field], 'V3_CSE_SUBJECT_INVALID', `${path}.${field}`, 120)
      .forEach((item, index) => validateStateItem(item, `${path}.${field}[${index}]`));
  }
  if (!current) {
    array(value.changeSummary, 'V3_CSE_SUBJECT_INVALID', `${path}.changeSummary`, 40)
      .forEach((item, index) => text(item, 'V3_CSE_SUBJECT_INVALID', `${path}.changeSummary[${index}]`, { maximum: 2000 }));
    array(value.coreChallenges, 'V3_CSE_SUBJECT_INVALID', `${path}.coreChallenges`, 40)
      .forEach((item, index) => text(item, 'V3_CSE_SUBJECT_INVALID', `${path}.coreChallenges[${index}]`, { maximum: 2000 }));
  }
  return value;
}

export function validateBaselineRecord(input, { expectedChatId } = {}) {
  const value = clone(input);
  common(value, 'baseline', expectedChatId);
  object(value.userPersona, 'V3_BASELINE_INVALID', 'userPersona');
  uuid(value.userPersona.entityId, 'V3_BASELINE_INVALID', 'userPersona.entityId');
  text(value.userPersona.name, 'V3_BASELINE_INVALID', 'userPersona.name', { maximum: 500 });
  if (typeof value.userPersona.description !== 'string' || value.userPersona.description.length > 40000) fail('V3_BASELINE_INVALID', 'userPersona.description');
  array(value.userPersona.aliases, 'V3_BASELINE_INVALID', 'userPersona.aliases', 40)
    .forEach((item, index) => text(item, 'V3_BASELINE_INVALID', `userPersona.aliases[${index}]`, { maximum: 500 }));
  object(value.characterCard, 'V3_BASELINE_INVALID', 'characterCard');
  uuid(value.characterCard.entityId, 'V3_BASELINE_INVALID', 'characterCard.entityId');
  text(value.characterCard.name, 'V3_BASELINE_INVALID', 'characterCard.name', { maximum: 500 });
  for (const field of ['description', 'personality', 'scenario']) if (typeof value.characterCard[field] !== 'string' || value.characterCard[field].length > 40000) fail('V3_BASELINE_INVALID', `characterCard.${field}`);
  array(value.worldInfoSources, 'V3_BASELINE_INVALID', 'worldInfoSources', 5000).forEach((item, index) => {
    const path = `worldInfoSources[${index}]`; object(item, 'V3_BASELINE_INVALID', path);
    for (const field of ['sourceKind', 'sourceName', 'scope', 'locator', 'content']) text(item[field], 'V3_BASELINE_INVALID', `${path}.${field}`, { maximum: field === 'content' ? 40000 : 512 });
    if (item.enabled !== true || typeof item.activated !== 'boolean') fail('V3_BASELINE_INVALID', `${path}.enabled`);
    fingerprint(item.fingerprint, 'V3_BASELINE_INVALID', `${path}.fingerprint`);
    if (item.visibility !== 'authorial') fail('V3_BASELINE_INVALID', `${path}.visibility`);
  });
  fingerprint(value.fingerprint, 'V3_BASELINE_INVALID', 'fingerprint');
  return Object.freeze(value);
}

export function validateStateDeltaRecord(input, { expectedChatId } = {}) {
  const value = clone(input);
  common(value, 'stateDelta', expectedChatId);
  for (const field of ['floorId', 'floorMemoryId', 'baselineId']) uuid(value[field], 'V3_STATEDELTA_INVALID', field);
  uuid(value.previousCurrentStateId, 'V3_STATEDELTA_INVALID', 'previousCurrentStateId', { nullable: true });
  array(value.subjectSnapshots, 'V3_STATEDELTA_INVALID', 'subjectSnapshots', 80).forEach((subject, index) => validateSubject(subject, `subjectSnapshots[${index}]`));
  if (Object.hasOwn(value, 'fixedChanges')) {
    const seen = new Set();
    array(value.fixedChanges, 'V3_STATEDELTA_INVALID', 'fixedChanges', 80).forEach((subject, subjectIndex) => {
      const path = `fixedChanges[${subjectIndex}]`;
      object(subject, 'V3_STATEDELTA_INVALID', path);
      uuid(subject.subjectEntityId, 'V3_STATEDELTA_INVALID', `${path}.subjectEntityId`);
      if (seen.has(subject.subjectEntityId)) fail('V3_STATEDELTA_INVALID', `${path}.subjectEntityId`);
      seen.add(subject.subjectEntityId);
      array(subject.items, 'V3_STATEDELTA_INVALID', `${path}.items`, 720)
        .forEach((item, itemIndex) => validateFixedChange(item, `${path}.items[${itemIndex}]`));
      if (!subject.items.length) fail('V3_STATEDELTA_INVALID', `${path}.items`);
    });
  }
  if (typeof value.noMaterialChange !== 'boolean') fail('V3_STATEDELTA_INVALID', 'noMaterialChange');
  fingerprint(value.fingerprint, 'V3_STATEDELTA_INVALID', 'fingerprint');
  object(value.source, 'V3_STATEDELTA_INVALID', 'source');
  text(value.source.promptVersion, 'V3_STATEDELTA_INVALID', 'source.promptVersion', { maximum: 160 });
  text(value.source.compilerVersion, 'V3_STATEDELTA_INVALID', 'source.compilerVersion', { maximum: 160 });
  for (const key of ['userCoreExtraction', 'userCoreCheck']) {
    if (!Object.hasOwn(value.source, key)) continue;
    const extraction = object(value.source[key], 'V3_STATEDELTA_INVALID', `source.${key}`);
    if (Object.keys(extraction).some(field => !['status', 'userEntityId', 'personaLocator', 'descriptionFingerprint'].includes(field))) fail('V3_STATEDELTA_INVALID', `source.${key}`);
    if (!['traits', 'insufficient', 'sourceEmpty', 'failed'].includes(extraction.status)) fail('V3_STATEDELTA_INVALID', `source.${key}.status`);
    uuid(extraction.userEntityId, 'V3_STATEDELTA_INVALID', `source.${key}.userEntityId`);
    text(extraction.personaLocator, 'V3_STATEDELTA_INVALID', `source.${key}.personaLocator`, { maximum: 500 });
    fingerprint(extraction.descriptionFingerprint, 'V3_STATEDELTA_INVALID', `source.${key}.descriptionFingerprint`);
  }

  if (Object.hasOwn(value.source, 'isolationSummary')) {
    const summary = object(value.source.isolationSummary, 'V3_STATEDELTA_INVALID', 'source.isolationSummary');
    if (Object.keys(summary).some(key => !['count', 'codes'].includes(key))
      || !Number.isSafeInteger(summary.count) || summary.count < 1 || summary.count > 1_000_000) fail('V3_STATEDELTA_INVALID', 'source.isolationSummary.count');
    const seen = new Set();
    array(summary.codes, 'V3_STATEDELTA_INVALID', 'source.isolationSummary.codes', CSE_ISOLATION_CODES.length).forEach((code, index) => {
      if (!CSE_ISOLATION_CODES.includes(code) || seen.has(code)) fail('V3_STATEDELTA_INVALID', `source.isolationSummary.codes[${index}]`);
      seen.add(code);
    });
    if (!summary.codes.length || summary.codes.length > summary.count) fail('V3_STATEDELTA_INVALID', 'source.isolationSummary.codes');
  }
  if (Object.hasOwn(value.source, 'calibrationVersion') && !isSupportedCseCalibrationVersion(value.source.calibrationVersion)) fail('V3_STATEDELTA_INVALID', 'source.calibrationVersion');
  if (Object.hasOwn(value.source, 'calibrationAudit')) {
    if (!isSupportedCseCalibrationVersion(value.source.calibrationVersion)) fail('V3_STATEDELTA_INVALID', 'source.calibrationAudit');
    array(value.source.calibrationAudit, 'V3_STATEDELTA_INVALID', 'source.calibrationAudit', 480).forEach((entry, index) => {
      const path = `source.calibrationAudit[${index}]`;
      object(entry, 'V3_STATEDELTA_INVALID', path);
      uuid(entry.subjectEntityId, 'V3_STATEDELTA_INVALID', `${path}.subjectEntityId`);
      if (!['core', 'adaptive'].includes(entry.category) || !['refine', 'remove', 'add'].includes(entry.action)) fail('V3_STATEDELTA_INVALID', path);
      text(entry.previousText, 'V3_STATEDELTA_INVALID', `${path}.previousText`, { nullable: true, maximum: 4000 });
      uuid(entry.previousTowardEntityId, 'V3_STATEDELTA_INVALID', `${path}.previousTowardEntityId`, { nullable: true });
      text(entry.text, 'V3_STATEDELTA_INVALID', `${path}.text`, { nullable: true, maximum: 4000 });
      uuid(entry.towardEntityId, 'V3_STATEDELTA_INVALID', `${path}.towardEntityId`, { nullable: true });
      text(entry.reason, 'V3_STATEDELTA_INVALID', `${path}.reason`, { maximum: 4000 });
      if ((entry.action === 'add' && (entry.previousText !== null || entry.text === null))
        || (entry.action === 'remove' && (entry.previousText === null || entry.text !== null))
        || (entry.action === 'refine' && (entry.previousText === null || entry.text === null))) fail('V3_STATEDELTA_INVALID', path);
      array(entry.evidence, 'V3_STATEDELTA_INVALID', `${path}.evidence`, 20).forEach((evidence, evidenceIndex) => {
        object(evidence, 'V3_STATEDELTA_INVALID', `${path}.evidence[${evidenceIndex}]`);
        text(evidence.source, 'V3_STATEDELTA_INVALID', `${path}.evidence[${evidenceIndex}].source`, { maximum: 160 });
        text(evidence.quote, 'V3_STATEDELTA_INVALID', `${path}.evidence[${evidenceIndex}].quote`, { maximum: 2000 });
      });
      if (!entry.evidence.length) fail('V3_STATEDELTA_INVALID', `${path}.evidence`);
    });
  }
  if (Object.hasOwn(value.source, 'manualSubjectEntityIds')) {
    const subjectIds = new Set(value.subjectSnapshots.map(subject => subject.subjectEntityId));
    const seen = new Set();
    array(value.source.manualSubjectEntityIds, 'V3_STATEDELTA_INVALID', 'source.manualSubjectEntityIds', 80).forEach((id, index) => {
      uuid(id, 'V3_STATEDELTA_INVALID', `source.manualSubjectEntityIds[${index}]`);
      if (seen.has(id) || !subjectIds.has(id)) fail('V3_STATEDELTA_INVALID', `source.manualSubjectEntityIds[${index}]`);
      seen.add(id);
    });
  }
  if (Object.hasOwn(value.source, 'manualCoreSubjectEntityIds')) {
    const subjectIds = new Set(value.subjectSnapshots.map(subject => subject.subjectEntityId));
    const seen = new Set();
    array(value.source.manualCoreSubjectEntityIds, 'V3_STATEDELTA_INVALID', 'source.manualCoreSubjectEntityIds', 80).forEach((id, index) => {
      uuid(id, 'V3_STATEDELTA_INVALID', `source.manualCoreSubjectEntityIds[${index}]`);
      if (seen.has(id) || !subjectIds.has(id)) fail('V3_STATEDELTA_INVALID', `source.manualCoreSubjectEntityIds[${index}]`);
      seen.add(id);
    });
  }
  return Object.freeze(value);
}

export function validateCurrentStateRecord(input, { expectedChatId } = {}) {
  const value = clone(input);
  common(value, 'currentState', expectedChatId);
  uuid(value.baselineId, 'V3_CURRENTSTATE_INVALID', 'baselineId');
  if (!Array.isArray(value.subjects)) fail('V3_CURRENTSTATE_INVALID', 'subjects');
  value.subjects.forEach((subject, index) => validateSubject(subject, `subjects[${index}]`, { current: true }));
  array(value.appliedDeltaIds, 'V3_CURRENTSTATE_INVALID', 'appliedDeltaIds', 10000).forEach((id, index) => uuid(id, 'V3_CURRENTSTATE_INVALID', `appliedDeltaIds[${index}]`));
  uuid(value.headFloorId, 'V3_CURRENTSTATE_INVALID', 'headFloorId', { nullable: true });
  fingerprint(value.fingerprint, 'V3_CURRENTSTATE_INVALID', 'fingerprint');
  return Object.freeze(value);
}

export async function stateFingerprint(subjects, appliedDeltaIds, headFloorId) {
  return `sha256:${await sha256(JSON.stringify([subjects, appliedDeltaIds, headFloorId]))}`;
}

export async function validateCseGraph({ root = null, checkpoint, run = null, floors = [], floorMemories = [], entities = [], indexes = [], indexKeys = [], baseline = null, stateDeltas = [], currentStates = [], allowMissingIndexes = false, allowLegacySnapshot = false, pauseValidation = null } = {}) {
  await validateMemoryGraph({ root, checkpoint, run, floors, floorMemories, entities, indexes, indexKeys, allowMissingIndexes, allowLegacySnapshot, pauseValidation });
  const chatId = root?.chatId ?? checkpoint?.chatId;
  const safeBaseline = baseline ? validateBaselineRecord(baseline, { expectedChatId: chatId }) : null;
  const deltas = await validateGraphRows(stateDeltas, value => validateStateDeltaRecord(value, { expectedChatId: chatId }), pauseValidation);
  const states = currentStates.map(value => validateCurrentStateRecord(value, { expectedChatId: chatId }));
  if ((root?.baselineId ?? null) !== (safeBaseline?.id ?? null)) fail('V3_CSE_GRAPH_BASELINE_REF_INVALID');
  if (checkpoint.producedRefs.stateDeltas.length !== deltas.length || checkpoint.producedRefs.stateDeltas.some((id, index) => id !== deltas[index]?.id)) fail('V3_CSE_GRAPH_DELTA_LIST_INVALID');
  if (checkpoint.producedRefs.currentStates.length !== states.length || checkpoint.producedRefs.currentStates.some((id, index) => id !== states[index]?.id)) fail('V3_CSE_GRAPH_CURRENT_LIST_INVALID');
  const floorsById = new Map(floors.map(value => [value.id, value]));
  const floorOrder = new Map(floors.map((value, index) => [value.id, index]));
  const entityIds = new Set(entities.map(value => value.id));
  if (deltas.some((delta, index) => !floorsById.has(delta.floorId)
    || (index > 0 && floorOrder.get(deltas[index - 1].floorId) >= floorOrder.get(delta.floorId)))) fail('V3_CSE_GRAPH_DELTA_ORDER_INVALID');
  const seenFloors = new Set();
  for (const delta of deltas) {
    if (pauseValidation && seenFloors.size % 64 === 0) await pauseValidation();
    if (!safeBaseline || delta.baselineId !== safeBaseline.id || !floorsById.has(delta.floorId) || seenFloors.has(delta.floorId)) fail('V3_CSE_GRAPH_DELTA_REF_INVALID');
    seenFloors.add(delta.floorId);
    for (const subject of delta.subjectSnapshots) {
      if (!entityIds.has(subject.subjectEntityId)) fail('V3_CSE_GRAPH_ENTITY_REF_INVALID');
      for (const item of [...subject.core, ...subject.adaptive, ...subject.situational]) {
        if (item.towardEntityId && !entityIds.has(item.towardEntityId)) fail('V3_CSE_GRAPH_ENTITY_REF_INVALID');
      }
    }
    for (const subject of delta.fixedChanges ?? []) {
      if (!entityIds.has(subject.subjectEntityId)) fail('V3_CSE_GRAPH_ENTITY_REF_INVALID');
      for (const change of subject.items) for (const item of [change.before, change.after]) {
        if (item?.towardEntityId && !entityIds.has(item.towardEntityId)) fail('V3_CSE_GRAPH_ENTITY_REF_INVALID');
      }
    }
    for (const audit of delta.source?.calibrationAudit ?? []) {
      if (!entityIds.has(audit.subjectEntityId) || (audit.previousTowardEntityId && !entityIds.has(audit.previousTowardEntityId)) || (audit.towardEntityId && !entityIds.has(audit.towardEntityId))) fail('V3_CSE_GRAPH_ENTITY_REF_INVALID');
    }
  }
  const current = states.at(-1) ?? null;
  const deltaIds = new Set(deltas.map(delta => delta.id));
  if (states.length > 1 || (current && (!safeBaseline || current.baselineId !== safeBaseline.id || current.appliedDeltaIds.some(id => !deltaIds.has(id))))) fail('V3_CSE_GRAPH_CURRENT_REF_INVALID');
  if (current && current.fingerprint !== await stateFingerprint(current.subjects, current.appliedDeltaIds, current.headFloorId)) fail('V3_CSE_GRAPH_CURRENT_FINGERPRINT_INVALID');
  const activeMemories = floorMemories.filter(value => value.recordStatus === 'active');
  const ready = activeMemories.length > 0 && activeMemories.every(memory => seenFloors.has(memory.floorId));
  if (checkpoint.capabilities.cseReady !== ready || (root && root.capabilities.cseReady !== ready)) fail('V3_CSE_GRAPH_CAPABILITY_INVALID');
  return Object.freeze({ schemaValid: true, referencesValid: true, orderedReplayValid: true });
}
