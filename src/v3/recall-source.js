import { manualRawCopy } from './exact-anchor.js';
import { selectRecallMemories } from './memory-snapshot.js';
import { cseQuantificationFields, isCseQuantificationOnlyChange } from './cse-quantification.js';
import { placeWorkspaceDependency } from './place-foundation.js';
import { deriveCseTimeline, filterReachableDeltas, projectCseDeltasForSources, replayCurrentState } from './cse-engine.js';
import { assessMemoryCoverageFromHost, memoryCoverageHostBindings } from './memory-coverage.js';
import {
  buildEntityIdentityDirectory, deriveUserIdentityProjection, projectCseStateIdentityReferences,
  projectFloorMemoryIdentityReferences, resolveIdentityEntityId,
} from './entity-identity.js';
export { selectRecallMemories } from './memory-snapshot.js';
import { createEffectiveMemoryView, effectiveSummaryText, hasManualSummary, projectEffectiveText } from './effective-memory.js';
import { memorySourceFloorIds } from './memory-schema.js';
import { manualFactLookup } from './fact-provenance.js';
import { deliveryRecipients, deliveryWitness } from './delivery-evidence.js';
import { collectRawVectorSources, projectVectorSources } from './vector-source.js';
import { migrationPartition } from './migration-prefix.js';
import { isMemoryExcludedFloor } from './memory-exclusion.js';
import { sanitizeMemoryContent } from '../memory-content-sanitizer.js';

const safeText = (value, maximum = 4000) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maximum);
const aliasText = alias => safeText(typeof alias === 'string' ? alias : alias?.name, 500);
const sourceStatus = value => value?.status === 'stale' ? 'stale' : 'unavailable';
const selectionUserSources = new WeakMap();
const selectionTransferSources = new WeakMap();

export function readRecallSelectionTransfers(memory) {
  const source = selectionTransferSources.get(memory);
  if (!source) return null;
  const { original, floorById, manualFacts, automaticSummary } = source;
  return memory.informationTransfers.filter((item, index) => {
    const archived = original.informationTransfers[index];
    if (manualRawCopy(original.exactAnchors, archived?.claimText, archived?.fromEntityId, archived)) return false;
    if (typeof archived?.claimText !== 'string' || /[\p{Cc}\p{Cf}<>]/u.test(archived.claimText)
      || safeText(archived.claimText, Number.MAX_SAFE_INTEGER) !== item.claimText || (archived.fromEntityId && !item.fromEntityId)) return false;
    const fields=manualFacts(original,archived);
    if(!automaticSummary&&!fields.length)return false;
    const manualDelivery=fields.some(field=>['fromEntityId','toEntityIds','channel'].includes(field));
    if (archived.evidenceRefs?.length && (manualDelivery
      ? deliveryWitness(original,archived,floorById)===false
      : deliveryWitness(original, archived, floorById, { assistantOnly: true }) !== true)) return false;
    return Boolean(item.toEntityIds.length || !archived.toEntityIds?.length);
  });
}

// Ephemeral provenance for automatic state replacement only. No extra keys in
// persisted receipts or the public projection. A detached copy has no proof.
const stateSources = new WeakMap();
// 保留选材时有正文依据的楼集合，区分旧档引用与应当存在却缺少核验信息的楼。
const recallBodyFloors = new WeakMap();
export const recallBodyFloorIds = source => recallBodyFloors.get(source?.bodyMatchRefs);
export const stateSourceProof = source => stateSources.get(source?.bodyMatchRefs);

export function readRecallSelectionUserEvidence(memory, characterBudget = 300) {
  const source = selectionUserSources.get(memory);
  if (!source) return [];
  let remaining = Math.min(300, characterBudget);
  return source.snapshots.flatMap(snapshot => (snapshot.sourceUserInputSnapshot?.messages ?? []).flatMap(message => {
    if (remaining <= 0 || !Number.isSafeInteger(message.messageIndex)) return [];
    let content;
    try { content = sanitizeMemoryContent(message.content, source.sanitizerOptions); } catch { return []; }
    const fullContent = String(content ?? '');
    content = fullContent.slice(0, remaining);
    if (/[\uD800-\uDBFF]$/u.test(content)) content = content.slice(0, -1);
    if (!content.trim()) return [];
    remaining -= content.length;
    return [{ sourceFloorId: snapshot.floorId, assistantSeq: source.floorSeqById.get(snapshot.floorId) ?? null,
      messageIndex: message.messageIndex, swipeId: message.swipeId ?? null, selectedSwipeIndex: message.selectedSwipeIndex ?? null,
      content, truncated: content.length < fullContent.length }];
  }));
}

const chronologyText = item => safeText(item?.time?.sourceText || item?.time?.normalized || item?.description, 2000);
const CHRONOLOGY_KIND = Object.freeze({ explicit: '明确时间', relative: '相对时间', sequenceOnly: '先后顺序', unknown: '时间未知' });
const CHRONOLOGY_PRECISION = Object.freeze({ approximate: '约略', unresolved: '未解析' });
const hostLocatorDto = floor => floor?.hostLocator && Number.isSafeInteger(floor.hostLocator.messageIndex)
  ? Object.freeze({ messageIndex: floor.hostLocator.messageIndex, swipeId: floor.hostLocator.swipeId ?? null,
    selectedSwipeIndex: floor.hostLocator.selectedSwipeIndex ?? null }) : null;

export function formatChronologyAnchor(chronology) {
  const values = [];
  for (const item of Array.isArray(chronology) ? chronology : []) {
    const content = chronologyText(item);
    if (!content) continue;
    const kind = CHRONOLOGY_KIND[item?.time?.kind] ?? CHRONOLOGY_KIND.unknown;
    const qualifiers = [];
    if (CHRONOLOGY_PRECISION[item?.time?.precision]) qualifiers.push(CHRONOLOGY_PRECISION[item.time.precision]);
    if (Number.isSafeInteger(item?.time?.relativeToAssistantSeq) && item.time.relativeToAssistantSeq > 0) qualifiers.push(`相对 AI #${item.time.relativeToAssistantSeq}`);
    const value = `${kind}${qualifiers.length ? `（${qualifiers.join('；')}）` : ''}：${content}`;
    if (!values.includes(value)) values.push(value);
  }
  return values.join('；');
}

export function chronologyDto(memory, floorSeqById) {
  return Object.freeze((memory.chronology ?? []).map(item => Object.freeze({
    time: Object.freeze({
      kind: item.time.kind,
      sourceText: item.time.sourceText === null ? null : safeText(item.time.sourceText, 500),
      normalized: item.time.normalized === null ? null : safeText(item.time.normalized, 500),
      precision: item.time.precision,
      relativeToAssistantSeq: item.time.relativeToFloorId ? (floorSeqById.get(item.time.relativeToFloorId) ?? null) : null,
    }),
    description: safeText(item.description, 2000),
  })));
}

function memoryDto(memory, floor, { chronologyAllowed = true, floorSeqById = new Map(), floorById = new Map(), sanitizerOptions = {}, userEvidenceAllowed = true, transferEvidenceAllowed = userEvidenceAllowed, original = memory, view = null, resolve = id => id, manualFacts=()=>[] } = {}) {
  const sourceFloorIds = memorySourceFloorIds(memory);
  const currentSource=item=>item.source?{source:Object.freeze({kind:item.source.kind,locator:item.source.locator,knownFromFloorId:item.source.knownFromFloorId,knownFromAssistantSeq:floorSeqById.get(item.source.knownFromFloorId??memory.floorId)??null}),replacesItemIds:Object.freeze([...new Set([...(item.replacesItemIds??[]),...(item.source.replacesItemIds??[])])])}:{};
  const sourceRefs = refs => Object.freeze((refs ?? []).map(ref => Object.freeze({
    floorId: ref.floorId,
    assistantSeq: floorSeqById.get(ref.floorId) ?? null,
    quotedText: safeText(view && ref.quotedText && (view.material.manualByFloor.has(ref.floorId)
      || projectEffectiveText(view.material, ref, ref.quotedText).changed) ? '' : ref.quotedText, 500),
  })));
  const anchorFloors = sourceFloorIds.length > 1 && memory.exactAnchors?.some(anchor => anchor.manual && anchor.sourceFloorId);
  const anchorEvidence = item => anchorFloors && item.evidenceRefs?.length
    ? { evidenceRefs: item.evidenceRefs.map(({ floorId }) => ({ floorId })) } : {};
  // 关系信号只用于定位有效旧事，人工改过原摘要或不能唯一定位来源时不用旧信号。
  const relationSignals = transferEvidenceAllowed && sourceFloorIds.length === 1
    && effectiveSummaryText(original) === original.summary?.aiText
    ? (memory.cseSignals ?? []).filter(item => item.subjectEntityId && item.objectEntityId).map(item => Object.freeze({
      subjectEntityId: item.subjectEntityId, objectEntityId: item.objectEntityId, description: safeText(item.description),
    })) : [];
  const dto = Object.freeze({
    floorId: floor.id,
    floorMemoryId: memory.id,
    assistantSeq: floor.assistantSeq,
    sourceFloorIds: Object.freeze(sourceFloorIds),
    sourceAssistantSeqs: Object.freeze(sourceFloorIds.map(floorId => floorSeqById.get(floorId)).filter(Number.isSafeInteger)),
    summary: safeText(view?.projectSummary(original) ?? effectiveSummaryText(memory)),
    summarySource: hasManualSummary(memory) ? 'user' : 'ai',
    ...(relationSignals.length ? { cseSignals: Object.freeze(relationSignals) } : {}),
    locationReferences: Object.freeze((Array.isArray(memory.sourceFloorSnapshots)
      ? memory.sourceFloorSnapshots.flatMap(snapshot => Array.isArray(snapshot.locationReference) ? snapshot.locationReference.map(text => Object.freeze({ text: safeText(text, 500), sourceFloorId: snapshot.floorId, assistantSeq: floorSeqById.get(snapshot.floorId) ?? null, hostLocator: hostLocatorDto(floorById.get(snapshot.floorId)) })) : [])
      : Array.isArray(memory.sourceLocationReference) ? memory.sourceLocationReference.map(text => Object.freeze({ text: safeText(text, 500), sourceFloorId: floor.id, assistantSeq: floor.assistantSeq, hostLocator: hostLocatorDto(floor) })) : [])),
    locationReferenceSources: Object.freeze(Array.isArray(memory.sourceFloorSnapshots)
      ? memory.sourceFloorSnapshots.map(snapshot => Object.freeze({ sourceFloorId: snapshot.floorId, cleared: snapshot.locationReference === null && Object.hasOwn(snapshot, 'locationReference') }))
      : Object.hasOwn(memory, 'sourceLocationReference') ? [Object.freeze({ sourceFloorId: floor.id, cleared: memory.sourceLocationReference === null })] : []),
    chronology: chronologyAllowed ? chronologyDto(memory, floorSeqById) : Object.freeze([]),
    participants: Object.freeze((memory.participants ?? []).map(item => ({ entityId: item.entityId, presence: item.presence }))),
    locations: Object.freeze((memory.locations ?? []).map(item => ({ name: safeText(view?.projectPlaceLabel(item.entityId, item.name) ?? item.name, 500), change: item.change, entityId: item.entityId ?? null, participantEntityIds: Object.freeze([...(item.participantEntityIds ?? [])]), sourceRefs: sourceRefs(item.evidenceRefs) }))),
    spatialFacts: memory.spatialFacts ? Object.freeze({
      containments: Object.freeze((memory.spatialFacts.containments ?? []).map(item => Object.freeze({ itemId:item.itemId,placeEntityId: item.placeEntityId, parentEntityId: item.parentEntityId,...(item.identityChange?{identityChange:item.identityChange,replacesItemIds:Object.freeze([...(item.replacesItemIds??[])])}:{}), sourceRefs: sourceRefs(item.evidenceRefs) }))),
      positions: Object.freeze((memory.spatialFacts.positions ?? []).map(item => Object.freeze({ subjectEntityId: item.subjectEntityId, placeEntityId: item.placeEntityId, status: item.status, sourceRefs: sourceRefs(item.evidenceRefs) }))),
      ...(memory.spatialFacts.relations ? { relations: Object.freeze(memory.spatialFacts.relations.map(item => Object.freeze({ itemId: item.itemId, kind: item.kind, placeEntityId: item.placeEntityId, referencePlaceEntityIds: Object.freeze([...item.referencePlaceEntityIds]), text: item.source?item.text:safeText(item.text, 1000), ...currentSource(item), sourceRefs: sourceRefs(item.evidenceRefs) }))) } : {}),
      ...(memory.spatialFacts.features ? { features: Object.freeze(memory.spatialFacts.features.map(item => Object.freeze({ itemId: item.itemId, placeEntityId: item.placeEntityId, ...(Object.hasOwn(item, 'kind') ? { kind: item.kind } : {}), text: item.source?item.text:safeText(item.text, 1000), replacesItemIds: Object.freeze([...item.replacesItemIds]), ...currentSource(item), sourceRefs: sourceRefs(item.evidenceRefs) }))) } : {}),
    }) : null,
    commitments: Object.freeze((memory.commitments ?? []).map(item => ({ ...anchorEvidence(item), speakerEntityId: item.speakerEntityId, ...(item.coSpeakerEntityIds ? { coSpeakerEntityIds: item.coSpeakerEntityIds } : {}), targetEntityIds: Object.freeze([...(item.targetEntityIds ?? [])]), kind: item.kind, content: safeText(item.content), status: item.status, exactAnchorId: item.exactAnchorId ?? null }))),
    openLoops: Object.freeze((memory.openLoops ?? []).map(item => ({ description: safeText(item.description), ownerEntityIds: Object.freeze([...(item.ownerEntityIds ?? [])]) }))),
    exactAnchors: Object.freeze((memory.exactAnchors ?? []).map(item => ({ anchorId: item.anchorId, kind: item.kind,
      exactText: item.manual === true ? item.exactText : safeText(item.exactText, 2000), speakerEntityId: item.speakerEntityId ?? null,
      whyPreserve: safeText(item.whyPreserve, 1000), ...(item.manual === true ? { manual: true, carrier: item.carrier, knownEntityIds: Object.freeze([...(item.knownEntityIds ?? [])]) } : {}),
      ...(item.sourceFloorId ? { sourceFloorId: item.sourceFloorId } : {}) }))),
    events: Object.freeze((memory.eventFragments ?? []).filter(item => item.candidateStatus !== 'rejected').map(item => ({ title: safeText(item.title, 500), description: safeText(item.description), candidateStatus: item.candidateStatus }))),
    actions: Object.freeze((memory.actions ?? []).map(item => ({ actorEntityId: item.actorEntityId, targetEntityIds: Object.freeze([...(item.targetEntityIds ?? [])]), action: safeText(item.action), completion: item.completion, result: item.result === null ? null : safeText(item.result) }))),
    observations: Object.freeze((memory.observations ?? []).map(item => ({ subjectEntityId: item.subjectEntityId ?? null, kind: item.kind, description: safeText(item.description) }))),
    privateCognition: Object.freeze((memory.privateCognition ?? []).map(item => ({ ...anchorEvidence(item), ownerEntityId: item.ownerEntityId, kind: item.kind, content: safeText(item.content) }))),
    informationTransfers: Object.freeze((memory.informationTransfers ?? []).map((item, index) => ({
      ...anchorEvidence(item), fromEntityId: item.fromEntityId ?? null,
      toEntityIds: Object.freeze([...deliveryRecipients(memory, item, {
        resolve, manualFacts, evidenceItem: original.informationTransfers[index],
        witness: deliveryWitness(original, original.informationTransfers[index], floorById),
      })]),
      claimText: safeText(item.claimText), channel: item.channel,
    }))),
  });
  if (userEvidenceAllowed) selectionUserSources.set(dto, { snapshots: memory.sourceFloorSnapshots ?? [{ floorId: memory.floorId, sourceUserInputSnapshot: memory.sourceUserInputSnapshot }], sanitizerOptions, floorSeqById });
  const automaticSummary=original.summary?.effectiveSource==='ai'&&!original.summary.userText?.trim()&&dto.summary===safeText(original.summary.aiText,Number.MAX_SAFE_INTEGER);
  if(transferEvidenceAllowed&&original.recordStatus==='active'&&original.informationTransfers?.length
    &&(automaticSummary||original.informationTransfers.some(item=>manualFacts(original,item).length))){
    selectionTransferSources.set(dto,{original,floorById,manualFacts,automaticSummary});
  }
  return dto;
}

function personaCoreStateIds(deltas) {
  const ids = new Set();
  for (const delta of deltas) {
    const audits = delta.source?.calibrationAudit ?? [];
    for (const subject of delta.subjectSnapshots) for (const item of subject.core ?? []) {
      if (item.origin !== 'baseline' || item.sourceDeltaId !== delta.id) continue;
      if (audits.some(audit => audit.subjectEntityId === subject.subjectEntityId && audit.category === 'core'
        && audit.text === item.text
        && audit.evidence.every(evidence => evidence.source === 'userPersona'))) ids.add(item.id);
    }
  }
  return ids;
}

export function stateDto(replayed, entities, floorSeq, personaCoreIds) {
  const activeEntityIds = new Set(entities.map(entity => entity.entityId));
  const item = (value, category) => Object.freeze({
    stateId: value.id,
    text: safeText(value.text),
    visibility: ['private', 'observable', 'expressed', 'shared', 'authorial'].includes(value.visibility) ? value.visibility : 'private',
    reason: safeText(value.reason),
    origin: value.origin,
    towardEntityId: activeEntityIds.has(value.towardEntityId) ? value.towardEntityId : null,
    sourceFloorId: value.sourceFloorId ?? null,
    sourceDeltaId: value.sourceDeltaId ?? null,
    sourceAssistantSeq: floorSeq.get(value.sourceFloorId) ?? null,
    ...(!value.towardEntityId || activeEntityIds.has(value.towardEntityId) ? cseQuantificationFields(value, category) : {}),
  });
  return Object.freeze((replayed?.subjects ?? []).filter(subject => activeEntityIds.has(subject.subjectEntityId)).map(subject => Object.freeze({
    subjectEntityId: subject.subjectEntityId,
    core: Object.freeze((subject.core ?? []).filter(value => value.origin !== 'baseline' || !personaCoreIds.has(value.id)).map(value => item(value, 'core'))),
    adaptive: Object.freeze((subject.adaptive ?? []).map(value => item(value, 'adaptive'))),
    situational: Object.freeze((subject.situational ?? []).map(value => item(value, 'situational'))),
  })));
}

export function cseChangesDto(timeline, entities, floorSeq, identityProjection, personaCoreIds, manualSubjectsByDelta = new Map()) {
  const activeEntityIds = new Set(entities.map(entity => entity.entityId));
  const state = (value, category) => value ? Object.freeze({
    stateId: value.id,
    text: safeText(value.text),
    visibility: ['private', 'observable', 'expressed', 'shared', 'authorial'].includes(value.visibility) ? value.visibility : 'private',
    reason: safeText(value.reason),
    origin: ['baseline', 'floor', 'reasonableProgression', 'manual'].includes(value.origin) ? value.origin : 'floor',
    towardEntityId: activeEntityIds.has(resolveIdentityEntityId(value.towardEntityId, identityProjection)) ? resolveIdentityEntityId(value.towardEntityId, identityProjection) : null,
    sourceFloorId: value.sourceFloorId ?? null,
    sourceDeltaId: value.sourceDeltaId ?? null,
    sourceAssistantSeq: floorSeq.get(value.sourceFloorId) ?? null,
    ...(!value.towardEntityId || activeEntityIds.has(resolveIdentityEntityId(value.towardEntityId, identityProjection)) ? cseQuantificationFields(value, category) : {}),
  }) : null;
  return Object.freeze(timeline.flatMap(entry => {
    const assistantSeq = floorSeq.get(entry.floorId) ?? null;
    if (!assistantSeq) return [];
    return entry.changes.flatMap(subject => {
      const subjectEntityId = resolveIdentityEntityId(subject.subjectEntityId, identityProjection);
      if (!activeEntityIds.has(subjectEntityId)) return [];
      return subject.items.filter(change => !isCseQuantificationOnlyChange(change) && !(change.category === 'core' && change.action === 'add'
        && change.after?.origin === 'baseline' && personaCoreIds.has(change.after.id))).map(change => Object.freeze({
        deltaId: entry.deltaId,
        floorId: entry.floorId,
        assistantSeq,
        subjectEntityId,
        layer: change.category,
        action: change.action,
        ...(manualSubjectsByDelta.get(entry.deltaId)?.has(subject.subjectEntityId) && (change.action === 'remove' || change.after?.origin === 'manual') ? { origin: 'manual' } : {}),
        before: state(change.before, change.category),
        after: state(change.after, change.category),
      }));
    });
  }));
}

export function isolateRecallAuxiliarySources(source, projection) {
  if (source?.status !== 'ready' || !projection?.unavailableSources?.length) return source;
  const people = projection.unavailableSources.includes('people'), places = projection.unavailableSources.includes('places');
  const manualKnownIds = new Set(source.floorMemories.flatMap(memory => (memory.exactAnchors ?? [])
    .filter(anchor => anchor.manual === true).flatMap(anchor => anchor.knownEntityIds ?? [])));
  const manualEntityNames = { ...(source.manualEntityNames ?? {}), ...Object.fromEntries(source.entities
    .filter(entity => entity.entityType === 'person' && manualKnownIds.has(entity.entityId))
    .map(entity => [entity.entityId, entity.displayName])) };
  const floorMemories = source.floorMemories.map(memory => {
    const projected = { ...memory,
      ...(places ? { locations: [], spatialFacts: null } : {}),
      ...(people ? { participants: [], actions: [], observations: [], informationTransfers: [], privateCognition: [], commitments: [], cseSignals: [] } : {}),
    };
    if (selectionUserSources.has(memory)) selectionUserSources.set(projected, selectionUserSources.get(memory));
    if (!people && selectionTransferSources.has(memory)) selectionTransferSources.set(projected, selectionTransferSources.get(memory));
    return projected;
  });
  return Object.freeze({ ...source, floorMemories,
    entities: source.entities.filter(entity => !(people && entity.entityType === 'person') && !(places && entity.entityType === 'place')),
    ...(people ? { currentState: [], cseChanges: [], manualEntityNames } : {}), ...(places ? { placeWorkspace: null, placeCorrectionLinks: new Map() } : {}),
    identityProjection: { ...source.identityProjection, ...projection },
    unavailableSources: projection.unavailableSources,
  });
}

const hasScopedPlaceCorrections = workspace => Object.values(workspace?.placesByEntityId ?? {}).some(row =>
  ['description', 'relations'].some(field => Object.hasOwn(row, field) && row.scopes?.[field]));

export function shouldRefreshRecallPlaceCorrections(source, receipt) {
  const plan = receipt.timeDependencies?.renderPlan;
  const current = source.placeWorkspaceDependency;
  return Boolean(plan && current !== undefined && current !== plan.effectivePlaceDependency
    && ((receipt.selectedPlaces ?? []).some(place => place.correctionField) || hasScopedPlaceCorrections(source.placeWorkspace)));
}

export function withFrozenPlaceCorrections(source, snapshot, receipt, hostSnapshot) {
  const plan = receipt.timeDependencies?.renderPlan;
  if (!shouldRefreshRecallPlaceCorrections(source, receipt) || snapshot?.status !== 'ready' || snapshot.root?.chatId !== receipt.chatId
    || snapshot.root.narrativeGeneration !== receipt.narrativeGeneration || source.unavailableSources?.includes('places')) return source;
  if (!hasScopedPlaceCorrections(source.placeWorkspace)) return { ...source, placeCorrectionLinks: new Map() };
  const selection = new Map(plan.floors.flatMap(floor => [
    ...(floor.items.some(item => item.kind === 'summary') ? [[floor.floorMemoryId, floor.floorId]] : []),
    ...floor.items.flatMap(item => item.rawWitness ? [[item.rawWitness.floorMemoryId, item.rawWitness.memoryFloorId]] : []),
  ]));
  if (!selection.size) return { ...source, placeCorrectionLinks: new Map() };
  const memories = snapshot.floorMemories.filter(memory => memory.recordStatus === 'active' && selection.get(memory.id) === memory.floorId);
  if (!memories.length) return { ...source, placeCorrectionLinks: new Map() };
  const partition = migrationPartition(snapshot), projection = deriveUserIdentityProjection({ ...snapshot, identityProjection: source.identityProjection });
  const selectedFloorIds = new Set(memories.flatMap(memorySourceFloorIds));
  const floors = snapshot.floors.filter(floor => selectedFloorIds.has(floor.id) && floor.assistantSeq <= receipt.coverage.stableThroughAssistantSeq
    && !isMemoryExcludedFloor(floor, hostSnapshot?.chat, snapshot.checkpoint, { frozen: partition.isFrozenFloor(floor.id) }));
  const floorById = new Map(floors.map(floor => [floor.id, floor]));
  const view = createEffectiveMemoryView(memories.filter(memory => floorById.has(memory.floorId)), source.placeWorkspace, {
    eligibleFloorIds: new Set(floorById.keys()), entities: snapshot.entities, resolve: id => resolveIdentityEntityId(id, projection), deletedIds: new Set(projection.deletedEntityIds ?? []),
  });
  const placeCorrectionLinks = view.byMemory;
  if (!placeCorrectionLinks.size) return { ...source, placeCorrectionLinks };
  const placeIds = new Set([...placeCorrectionLinks.values()].flatMap(links => links.map(link => link.placeEntityId)));
  const names = buildEntityIdentityDirectory({ entities: snapshot.entities, identityProjection: projection })
    .filter(entry => entry.entityType === 'place' && placeIds.has(entry.entityId));
  const entities = [...source.entities.filter(entity => !placeIds.has(entity.entityId)), ...names.map(entry => ({
    entityId: entry.entityId, entityType: 'place', displayName: view.projectPlaceLabel(entry.entityId, entry.displayName), aliases: entry.aliases,
  }))];
  return { ...source, entities, placeCorrectionLinks, effectiveMemory: view.material,
    rawSources: collectRawVectorSources(memories, floorById) };
}

export async function projectRecallSource(first, now, sourceReadAttempts = null, hostSnapshot = null, sanitizerOptions = {}, realtimeOrigin = false, identityProjectionValue = null) {
  let identityProjection = deriveUserIdentityProjection({ ...first, identityProjection: identityProjectionValue });
  const partition = migrationPartition(first);
  const readiness = hostSnapshot ? await assessMemoryCoverageFromHost({ reachable: first, snapshot: hostSnapshot, sanitizerOptions, captureGuard: true, realtimeOrigin }) : null;
  const hostBindings = memoryCoverageHostBindings(readiness);

  const selected = selectRecallMemories(first);
  const { floors, floorById, memoryGroups, activeMemoryIds } = selected;

  const unmatchedFloorIds = new Set(hostBindings?.unmatchedFloorIds ?? []);
  const eligibleFloors = floors.filter(floor => !isMemoryExcludedFloor(
    hostBindings?.candidateByFloorId.has(floor.id) ? { ...floor, hostLocator: hostBindings.candidateByFloorId.get(floor.id).hostLocator } : floor,
    unmatchedFloorIds.has(floor.id) ? null : hostSnapshot?.chat, first.checkpoint, {
    frozen: partition.isFrozenFloor(floor.id),
  }));
  const eligibleFloorIds = new Set(eligibleFloors.map(floor => floor.id));
  // 后楼快照和合并摘要可能仍引用已经退出本轮记忆图的旧楼。
  const confirmedFloors = eligibleFloors.filter(floor => !unmatchedFloorIds.has(floor.id));
  const bodyFloorIds = new Set(confirmedFloors.map(floor => floor.id));
  const available = id => bodyFloorIds.has(id);
  const usableState = item => !item?.sourceFloorId || ['manual', 'baseline'].includes(item.origin) || available(item.sourceFloorId);
  const activeMemories = selected.activeMemories.filter(memory => eligibleFloorIds.has(memory.floorId)).flatMap(memory => {
    if (!memorySourceFloorIds(memory).some(floorId => !available(floorId))) return [memory];
    const provenance = first.run?.diagnostics?.floorProvenance?.[memory.floorId] ?? {};
    const manualTime = provenance.timeEdited === true;
    const manualLocations = provenance.locationsEdited === true;
    const manualParticipants = provenance.participantsEdited === true;
    const manualAnchors = (memory.exactAnchors ?? []).filter(anchor => anchor.manual === true);
    if (memory.summary?.effectiveSource !== 'user' && !manualTime && !manualLocations && !manualParticipants && !manualAnchors.length) return [];
    // A saved manual summary remains authoritative while its body is updating.
    // Automatic facts from the unconfirmed body do not accompany that summary.
    return [{ ...memory, summary: memory.summary?.effectiveSource === 'user' ? memory.summary : { effectiveSource: 'user', userText: '' },
      chronology: manualTime ? memory.chronology : [], locations: manualLocations ? memory.locations : [], participants: manualParticipants ? memory.participants : [], actions: [], observations: [], informationTransfers: [],
      privateCognition: [], commitments: [], eventFragments: [], openLoops: [], spatialFacts: null,
      exactAnchors: manualAnchors }];
  });
  const degradedReasons = first.cseUnavailable === true ? ['cseReplayUnavailable'] : [];
  let trustedDeltas = [], replayed = null, cseTimeline = [];
  try {
    if (first.cseUnavailable === true) throw new TypeError('V3_RECALL_CSE_UNAVAILABLE');
    trustedDeltas = projectCseDeltasForSources({ floors, stateDeltas: first.stateDeltas ?? [], confirmedFloorIds: bodyFloorIds });
    cseTimeline = deriveCseTimeline(trustedDeltas, { changesOnly: true });
    if (first.baseline) {
      const timestamp = now();
      replayed = await replayCurrentState({ chatId: first.root.chatId, narrativeGeneration: first.root.narrativeGeneration, baselineId: first.baseline.id, floors, floorMemories: first.floorMemories ?? [], stateDeltas: trustedDeltas, now: timestamp?.toISOString?.() ?? String(timestamp) });
    }
  } catch {
    trustedDeltas = [];
    replayed = null;
    cseTimeline = [];
    if (!degradedReasons.includes('cseReplayUnavailable')) degradedReasons.push('cseReplayUnavailable');
  }
  const view = createEffectiveMemoryView(activeMemories, identityProjection.placeWorkspace, { eligibleFloorIds, entities: first.entities,
    resolve: id => resolveIdentityEntityId(id, identityProjection), deletedIds: new Set(identityProjection.deletedEntityIds ?? []) });
  const identityDirectory = buildEntityIdentityDirectory({ entities: first.entities ?? [], identityProjection });
  const entities = Object.freeze(identityDirectory.map(entry => Object.freeze({
    entityId: entry.entityId,
    entityType: entry.entityType,
    displayName: safeText(entry.entityType === 'place' ? view.projectPlaceLabel(entry.entityId, entry.displayName) : entry.displayName, 500),
    aliases: Object.freeze([...new Set(entry.aliases.map(aliasText).filter(Boolean))]),
    ...(entry.entityType === 'person' && entry.originalDisplayName ? { originalDisplayName: entry.originalDisplayName } : {}),
    labels: Object.freeze([...entry.labels]),
    specialRole: entry.specialRole,
  })));
  const floorSeq = new Map(floors.map(floor => [floor.id, floor.assistantSeq]));
  // 主角人设由酒馆注入；记忆只省去它的基础资料副本，保留剧情变化与原始记录。
  const personaCoreIds = personaCoreStateIds(trustedDeltas);
  const missingAssistantSeq = Object.freeze(eligibleFloors.filter(floor => !(memoryGroups.get(floor.id) ?? []).some(memory => activeMemoryIds.has(memory.id))).map(floor => floor.assistantSeq));
  const throughAssistantSeq = floorSeq.get(trustedDeltas.at(-1)?.floorId) ?? 0;
  const stableThroughAssistantSeq = floors.at(-1)?.assistantSeq ?? 0;
  const memoryComplete = missingAssistantSeq.length === 0;
  const cseCurrent = degradedReasons.length === 0 && (trustedDeltas.length > 0 || eligibleFloors.length === 0);
  const coverage = Object.freeze({
    stableAiFloors: eligibleFloors.length,
    stableThroughAssistantSeq,
    rememberedAiFloors: eligibleFloors.length - missingAssistantSeq.length,
    missingAssistantSeq,
    cseThroughAssistantSeq: throughAssistantSeq,
    memoryComplete,
    cseCurrent,
  });
  // 召回与重建共用同一楼标、选中回复和清洗正文，直接复用本轮已核对的候选。
  const manualFacts=manualFactLookup(first);
  const vectors = await projectVectorSources(activeMemories, floors, { currentCandidates: hostBindings?.candidateByFloorId });
  const projectedMemories = activeMemories.map(memory => projectFloorMemoryIdentityReferences(view.projectRecord(memory), identityProjection));
  if (projectedMemories.some(memory => memory.unavailableSources?.includes('places'))) identityProjection = { ...identityProjection,
    unavailableSources: [...new Set([...(identityProjection.unavailableSources ?? []), 'places'])] };
  const manualByDelta = new Map(trustedDeltas.map(delta => [delta.id, new Set(delta.source?.manualSubjectEntityIds ?? [])]));
  const changes = cseChangesDto(cseTimeline, entities, floorSeq, identityProjection, personaCoreIds, manualByDelta);
  const visibleChanges = changes.flatMap(change => {
    if (change.origin === 'manual') {
      // 人工清空和改写独立生效，失效的旧值不再用于检索或回显。
      return [usableState(change.before) ? change : Object.freeze({ ...change, before: null })];
    }
    return available(change.floorId) && usableState(change.before) && usableState(change.after) ? [change] : [];
  });
  const baselineId = first.baseline?.id;
  const blockedFloors = new Set();
  const projected = isolateRecallAuxiliarySources(Object.freeze({
    status: 'ready',
    chatId: first.root.chatId,
    ...(first.migrationDescriptor ? { migrationDescriptor: Object.freeze({
      id: first.migrationDescriptor.id,
      frozenFloorIds: first.migrationDescriptor.frozenFloorIds,
      carriedAliases: first.migrationDescriptor.carriedAliases,
    }) } : {}),
    narrativeGeneration: first.root.narrativeGeneration,
    headCheckpointId: first.root.headCheckpointId,
    rootRevision: first.rootRevision,
    sourceReadAttempts,
    readiness,
    coverage,
    degradedReasons: Object.freeze(degradedReasons),
    entities,
    bodyMatchRefs: Object.freeze([...confirmedFloors.map(floor => {
      const memory = (memoryGroups.get(floor.id) ?? []).find(value => activeMemoryIds.has(value.id)) ?? null;
      const locator = hostBindings?.candidateByFloorId.get(floor.id)?.hostLocator ?? floor.hostLocator;
      if (baselineId && (floor.recordStatus !== 'active' || !memory || isMemoryExcludedFloor(floor, null, first.checkpoint))) {
        blockedFloors.add(floor.id);
      }
      if (!floor || !Number.isSafeInteger(locator?.messageIndex)
        || typeof floor.content?.rawFingerprint !== 'string' || typeof floor.content?.canonicalFingerprint !== 'string') return null;
      return Object.freeze({
        floorId: floor.id, floorMemoryId: memory?.id ?? null, assistantSeq: floor.assistantSeq,
        ...(partition.isFrozenFloor(floor.id) ? { frozen: true, sourceOrigin: partition.originForFloor(floor.id) } : {}),
        hostLocator: Object.freeze({ messageIndex: locator.messageIndex, swipeId: locator.swipeId ?? null, selectedSwipeIndex: locator.selectedSwipeIndex ?? null }),
        rawFingerprint: floor.content.rawFingerprint, canonicalFingerprint: floor.content.canonicalFingerprint,
      });
    }).filter(Boolean), ...(readiness?.unregisteredSummaryRefs ?? [])]),
    floorMemories: Object.freeze(projectedMemories.map((memory, index) => {
      const floor = floorById.get(memory.floorId);
      const members = memorySourceFloorIds(memory);
      const userEvidenceAllowed = members.every(available);
      return memoryDto(memory, floor, { floorSeqById: floorSeq, floorById, sanitizerOptions, original: activeMemories[index],
        userEvidenceAllowed, transferEvidenceAllowed: userEvidenceAllowed, view, manualFacts,
        resolve: id => resolveIdentityEntityId(id, identityProjection) });
    })),
    ...vectors,
    rawSources: Object.freeze(vectors.rawSources.filter(source => available(source.floorId))),
    currentState: Object.freeze(stateDto(projectCseStateIdentityReferences(replayed, identityProjection), entities, floorSeq, personaCoreIds).map(subject => Object.freeze({ ...subject,
      ...Object.fromEntries(['core', 'adaptive', 'situational'].map(layer => [layer, Object.freeze(subject[layer].filter(usableState))])) }))),
    cseChanges: Object.freeze(visibleChanges),
    identityProjection,
    placeWorkspace: identityProjection.placeWorkspace ?? null,
    effectiveMemory: { ...view.material, summaryForSearch: new Map(view.byMemory.size ? activeMemories
      .filter(memory => view.byMemory.has(memory.id)).map(memory => [memory.id, safeText(effectiveSummaryText(memory))]) : []) },
    placeCorrectionLinks: view.byMemory,
    placeWorkspaceDependency: placeWorkspaceDependency(first.root.chatId,identityProjection.placeWorkspaceRevision,identityProjection.placeWorkspace),
  }), identityProjection);
  recallBodyFloors.set(projected.bodyMatchRefs, bodyFloorIds);
  if (baselineId && first.root.baselineId === baselineId && !first.migrationDescriptor && !first.root.migrationDescriptorId) {
    stateSources.set(projected.bodyMatchRefs, { baselineId, blockedFloors });
  }
  return projected;
}

export async function readRecallSource({ store, traceRoot, signal = null, now = () => new Date(), hostSnapshot = null, sanitizerOptions = {}, realtimeOrigin = false, identityProjection = null, identityProjectionProvider = null } = {}) {
  if (!store || typeof store.readReachable !== 'function') throw new TypeError('V3 recall source store 无效');
  const source = await store.readReachable({ mode: 'projection', allowRecallCseFallback: true, signal, ...(traceRoot && { traceRoot }) });
  const attempts = exitPoint => Object.freeze({ reachableReads: 1, exitPoint });
  if (!['ready', 'needsReseal'].includes(source?.status) || !source.root || !source.checkpoint) {
    const exitPoint = source?.status === 'stale' ? 'stale' : 'unavailable';
    return Object.freeze({ status: sourceStatus(source), sourceReadAttempts: attempts(exitPoint) });
  }
  const projection = identityProjection ?? (typeof identityProjectionProvider === 'function' ? await identityProjectionProvider() : null);
  return projectRecallSource(source, now, attempts('ready'), hostSnapshot, sanitizerOptions, realtimeOrigin, projection?.data ?? projection);
}
