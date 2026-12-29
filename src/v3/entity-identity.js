import { replaceCseSourceMacros } from '../cse-source-selection.js';
import { resolvePlaceParentBatch } from './place-parent.js';
import { identityBriefSourceForRecord } from './identity-brief.js';
import { filterPlaceMemory, withCreatedPlaces, placeDeletionIdentityIds } from './place-workspace.js';

const labelKey = value => String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase();

// 已独立确立的人物可以早于首次登场。自动提取的普通人物仍须有出处。
export function isEstablishedPerson(entity) {
  return entity.entityType === 'person' && entity.specialRole === 'none' && entity.status === 'established' && entity.nameKind === 'named';
}

function inFloorPrefix(entity, floorIds) {
  return entity?.firstSeenFloorId === null || floorIds === null || floorIds.has(entity?.firstSeenFloorId);
}

function aliasNames(entity) {
  return [entity?.displayName, ...(entity?.aliases ?? []).map(alias => alias?.name)]
    .filter(value => typeof value === 'string' && value.trim());
}

export function identityLabelKey(value) {
  return labelKey(value);
}

export function entitiesThroughFloorIds(entities = [], floorIds = null, identityProjection = null) {
  const allowed = floorIds instanceof Set ? floorIds : (Array.isArray(floorIds) ? new Set(floorIds) : null);
  const userEntityId = identityProjection?.userEntityId;
  const scoped = [];
  for (const entity of entities) {
    if (inFloorPrefix(entity, allowed)) {
      if (allowed && entity.identityBriefSource?.sourceFloorId && !allowed.has(entity.identityBriefSource.sourceFloorId)) {
        const { identityBrief, identityBriefSource, ...identity } = entity;
        scoped.push(identity);
      } else scoped.push(entity);
    }
    else if (userEntityId ? entity.id === userEntityId : entity.specialRole === 'user') {
      // Only carry the role identity into an earlier floor, not its later story brief.
      const { identityBrief, identityBriefSource, ...identity } = entity;
      scoped.push(identity);
    }
  }
  return scoped;
}

function manualAliasProjection(value) {
  // 人工别名是既有档案的全集决定；空清单也必须覆盖自动累计。
  const source = Object.hasOwn(value ?? {}, 'profilesByEntityId')
    ? { ...value.userAliasesByEntityId,
        ...Object.fromEntries(Object.entries(value.profilesByEntityId ?? {}).filter(([, profile]) => profile?.manualFields?.includes('aliases')).map(([id, profile]) => [id, profile.aliases])) }
    : value?.manualAliasesByEntityId ?? {};
  return normalizeAliasLists(source);
}

function normalizeAliasLists(source) {
  return Object.fromEntries(Object.entries(source).filter(([id]) => id).map(([id, aliases]) => {
    const seen = new Set();
    const names = (Array.isArray(aliases) ? aliases : typeof aliases === 'string' ? aliases.split(/[、，,\r\n]+/) : []).flatMap(value => {
      const name = typeof value === 'string' ? value.trim() : '', key = labelKey(name);
      if (!key || seen.has(key)) return [];
      seen.add(key); return [name];
    });
    return [id, Object.freeze(names)];
  }));
}

function reviewedAliasProjection(value) {
  const source = Object.hasOwn(value ?? {}, 'profilesByEntityId')
    ? Object.fromEntries(Object.entries(value.profilesByEntityId ?? {}).filter(([, profile]) => profile?.aliasesComplete === true).map(([id, profile]) => [id, profile.aliases]))
    : value?.reviewedAliasesByEntityId ?? {};
  return normalizeAliasLists(source);
}

// 旧档只有完整取材进度可定位审理时间，普通编辑和十楼粗扫都会改动 profile.updatedAt。
export function reviewedAliasThrough(workspace, entityId) {
  const profile = workspace?.profilesByEntityId?.[entityId];
  if (!profile?.aliasesComplete) return null;
  const through = Object.hasOwn(profile, 'aliasesReviewedThrough') ? profile.aliasesReviewedThrough
    : Date.parse(workspace.profileMaterialProgressByEntityId?.[entityId]?.updatedAt);
  return Number.isFinite(through) ? through : null;
}

export function normalizeIdentityProjection(value = {}, macros = null) {
  const identityRedirects = value?.identityRedirectsByEntityId, placeRedirects = value?.placeWorkspace?.identityRedirectsByEntityId;
  const redirectInput = {
    ...(identityRedirects && typeof identityRedirects === 'object' && !Array.isArray(identityRedirects) ? identityRedirects : {}),
    ...(placeRedirects && typeof placeRedirects === 'object' && !Array.isArray(placeRedirects) ? placeRedirects : {}),
  };
  const redirects = Object.fromEntries(Object.entries(redirectInput).filter(([source, target]) => typeof source === 'string' && typeof target === 'string' && source && target && source !== target));
  const deleted = [...new Set([...(Array.isArray(value?.deletedEntityIds) ? value.deletedEntityIds.filter(id => typeof id === 'string' && id && !(value?.placeDeletedEntityIds ?? []).includes(id)) : []), ...(value?.placeDeletedEntityIds ?? [])])];
  const manualAliases = manualAliasProjection(value);
  const reviewedAliases = reviewedAliasProjection(value);
  const reviewedThrough = Object.fromEntries(Object.keys(reviewedAliases).flatMap(id => {
    const through = value?.profilesByEntityId ? reviewedAliasThrough(value, id) : value?.aliasesReviewedThroughByEntityId?.[id];
    return !Object.hasOwn(manualAliases, id) && Number.isFinite(through) ? [[id, through]] : [];
  }));
  const profileNames = Object.hasOwn(value ?? {}, 'profilesByEntityId')
    ? Object.fromEntries(Object.entries(value.profilesByEntityId ?? {}).map(([id, profile]) => [id, profile?.name])) : value?.currentNamesByEntityId ?? {};
  const automaticNames = Object.hasOwn(value ?? {}, 'profilesByEntityId')
    ? Object.keys(value.profilesByEntityId ?? {}).filter(id => !value.profilesByEntityId[id]?.manualFields?.includes('name') && typeof value.profilesByEntityId[id]?.name === 'string' && value.profilesByEntityId[id].name.trim()) : value?.automaticNameEntityIds ?? [];
  const currentNames = Object.fromEntries(Object.entries(profileNames).filter(([id, name]) => id && typeof name === 'string' && name.trim())
    .map(([id, name]) => [id, replaceCseSourceMacros(name.trim(), macros)]));
  return Object.freeze({ identityRedirectsByEntityId: Object.freeze(redirects), deletedEntityIds: Object.freeze(deleted),
    ...(value?.unavailableSources?.length ? { unavailableSources: [...value.unavailableSources] } : {}),
    ...(Object.hasOwn(value ?? {}, 'userEntityId') ? { userEntityId: typeof value.userEntityId === 'string' && value.userEntityId ? value.userEntityId : null } : {}),
    ...(Object.keys(manualAliases).length ? { manualAliasesByEntityId: Object.freeze(manualAliases) } : {}),
    ...(Object.keys(reviewedAliases).length ? { reviewedAliasesByEntityId: Object.freeze(reviewedAliases) } : {}),
    ...(Object.keys(reviewedThrough).length ? { aliasesReviewedThroughByEntityId: Object.freeze(reviewedThrough) } : {}),
    ...(automaticNames.length ? { automaticNameEntityIds: Object.freeze([...automaticNames]) } : {}),
    ...(Object.keys(currentNames).length ? { currentNamesByEntityId: Object.freeze(currentNames) } : {}),
    ...(value?.placeWorkspace ? { placeWorkspace: value.placeWorkspace } : {}), ...(value?.placeWorkspaceRevision ? { placeWorkspaceRevision: value.placeWorkspaceRevision } : {}), ...(value?.placeDeletedEntityIds?.length ? { placeDeletedEntityIds: value.placeDeletedEntityIds } : {}) });
}

const storyIdentityKeys = new WeakMap();

// 时间与千事只比较有效名称、别名、重定向和删除归属。
export function storyIdentityKey(value) {
  if (!value || typeof value !== 'object') return '';
  const memoizable = Object.isFrozen(value);
  if (memoizable && storyIdentityKeys.has(value)) return storyIdentityKeys.get(value);
  const projection = normalizeIdentityProjection(value), workspace = projection.placeWorkspace;
  const identityOf = entity => entity ? [entity.id, entity.chatId, entity.narrativeGeneration, entity.entityType,
    entity.specialRole, entity.nameKind ?? null, entity.recordStatus ?? null, entity.status, entity.mergedIntoEntityId ?? null,
    entity.displayName, aliasNames(entity)] : null;
  const placeNames = Object.entries(workspace?.placesByEntityId ?? {}).flatMap(([id, row]) =>
    row && (Object.hasOwn(row, 'name') || row.createdEntity) ? [[id, Object.hasOwn(row, 'name'), row.name ?? null, identityOf(row.createdEntity)]] : []);
  const key = JSON.stringify([
    projection.userEntityId, Object.hasOwn(projection, 'userEntityId'), projection.unavailableSources ?? [],
    projection.identityRedirectsByEntityId, projection.deletedEntityIds,
    projection.currentNamesByEntityId ?? {}, projection.automaticNameEntityIds ?? [],
    projection.manualAliasesByEntityId ?? {}, projection.reviewedAliasesByEntityId ?? {}, projection.aliasesReviewedThroughByEntityId ?? {}, placeNames,
    (workspace?.foundation?.entities ?? []).map(identityOf),
    Object.keys(workspace?.deletionsByEntityId ?? {}),
  ]);
  if (memoizable) storyIdentityKeys.set(value, key);
  return key;
}

export function deriveUserIdentityProjection({ entities = [], baseline = null, floors = null, floorMemories = [], identityProjection = null } = {}) {
  const oldPlaceDeleted = new Set(identityProjection?.placeDeletedEntityIds ?? []);
  const placeDeletedEntityIds = floors ? placeDeletionIdentityIds(identityProjection?.placeWorkspace, { floors, floorMemories }) : identityProjection?.placeDeletedEntityIds ?? [];
  const projection = normalizeIdentityProjection({ ...(identityProjection ?? {}), deletedEntityIds: (identityProjection?.deletedEntityIds ?? []).filter(id => !oldPlaceDeleted.has(id)), placeDeletedEntityIds }, { user: baseline?.userPersona?.name, char: baseline?.characterCard?.name });
  const active = entities.filter(entity => (entity.recordStatus === undefined || entity.recordStatus === 'active') && entity.status !== 'invalidated');
  const users = active.filter(entity => entity.entityType === 'person' && entity.specialRole === 'user');
  const redirects = { ...Object.fromEntries(active.filter(entity => entity.status === 'merged' && entity.mergedIntoEntityId)
    .map(entity => [entity.id, entity.mergedIntoEntityId])), ...projection.identityRedirectsByEntityId };
  const userEntityId = resolveIdentityEntityId(baseline?.userPersona?.entityId ?? projection.userEntityId ?? users[0]?.id, { identityRedirectsByEntityId: redirects });
  if (!userEntityId) return normalizeIdentityProjection({ ...projection, userEntityId: null });
  // The host's user role is global identity, not an appearance in a particular story floor.
  // Explicit manual redirects remain authoritative, including a redirected baseline user.
  for (const user of users) if (user.id !== userEntityId && !Object.hasOwn(projection.identityRedirectsByEntityId, user.id)) redirects[user.id] = userEntityId;
  const aliases = {};
  for (const key of ['manualAliasesByEntityId', 'reviewedAliasesByEntityId']) {
    const lists = { ...(projection[key] ?? {}) };
    if (!Object.hasOwn(lists, userEntityId)) {
      const member = users.find(user => resolveIdentityEntityId(user.id, { identityRedirectsByEntityId: redirects }) === userEntityId && Object.hasOwn(lists, user.id));
      if (member) {
        lists[userEntityId] = lists[member.id];
        if (key === 'reviewedAliasesByEntityId' && projection.aliasesReviewedThroughByEntityId?.[member.id] != null) {
          aliases.aliasesReviewedThroughByEntityId = { ...projection.aliasesReviewedThroughByEntityId, [userEntityId]: projection.aliasesReviewedThroughByEntityId[member.id] };
        }
      }
    }
    aliases[key] = lists;
  }
  const currentNames = { ...(projection.currentNamesByEntityId ?? {}) };
  if (!Object.hasOwn(currentNames, userEntityId)) {
    const member = users.find(user => resolveIdentityEntityId(user.id, { identityRedirectsByEntityId: redirects }) === userEntityId && Object.hasOwn(currentNames, user.id));
    if (member) currentNames[userEntityId] = currentNames[member.id];
  }
  return normalizeIdentityProjection({ ...projection, identityRedirectsByEntityId: redirects, userEntityId, ...aliases, currentNamesByEntityId: currentNames });
}

export function reuseIdentityProjection(previous, value) {
  const normalized = normalizeIdentityProjection(value);
  if (!previous) return normalized;
  if ((previous.placeWorkspaceRevision ?? 0) !== (normalized.placeWorkspaceRevision ?? 0) || JSON.stringify(previous.placeWorkspace ?? null) !== JSON.stringify(normalized.placeWorkspace ?? null)) return normalized;
  if (previous.userEntityId !== normalized.userEntityId) return normalized;
  if (JSON.stringify(previous.unavailableSources ?? []) !== JSON.stringify(normalized.unavailableSources ?? [])) return normalized;
  const previousRedirects = previous.identityRedirectsByEntityId ?? {};
  const nextRedirects = normalized.identityRedirectsByEntityId;
  const previousSources = Object.keys(previousRedirects), nextSources = Object.keys(nextRedirects);
  if (previousSources.length !== nextSources.length || nextSources.some(source => !Object.hasOwn(previousRedirects, source) || previousRedirects[source] !== nextRedirects[source])) return normalized;
  const previousDeleted = previous.deletedEntityIds ?? [], nextDeleted = normalized.deletedEntityIds;
  if (previousDeleted.length !== nextDeleted.length) return normalized;
  const previousDeletedSet = new Set(previousDeleted);
  if (!nextDeleted.every(id => previousDeletedSet.has(id))) return normalized;
  if (JSON.stringify(previous.automaticNameEntityIds ?? []) !== JSON.stringify(normalized.automaticNameEntityIds ?? [])) return normalized;
  if (JSON.stringify(previous.aliasesReviewedThroughByEntityId) !== JSON.stringify(normalized.aliasesReviewedThroughByEntityId)) return normalized;
  const beforeNames = previous.currentNamesByEntityId ?? {}, afterNames = normalized.currentNamesByEntityId ?? {};
  if (Object.keys(beforeNames).length !== Object.keys(afterNames).length || Object.entries(afterNames).some(([id, name]) => beforeNames[id] !== name)) return normalized;
  for (const key of ['manualAliasesByEntityId', 'reviewedAliasesByEntityId']) {
    const before = previous[key] ?? {}, after = normalized[key] ?? {};
    if (Object.keys(before).length !== Object.keys(after).length) return normalized;
    for (const [id, names] of Object.entries(after)) {
      if (!Object.hasOwn(before, id) || before[id].length !== names.length) return normalized;
      const oldNames = new Set(before[id]);
      if (!names.every(name => oldNames.has(name))) return normalized;
    }
  }
  return previous;
}

export function resolveIdentityEntityId(entityId, projection = {}) {
  if (typeof entityId !== 'string' || !entityId) return entityId ?? null;
  const redirects = projection?.identityRedirectsByEntityId ?? {};
  const seen = new Set();
  let current = entityId;
  while (typeof redirects[current] === 'string' && redirects[current] && redirects[current] !== current && !seen.has(current)) {
    seen.add(current);
    current = redirects[current];
  }
  return current;
}

export function identityProjectionMembers(entityId, projection = {}) {
  const canonical = resolveIdentityEntityId(entityId, projection);
  const ids = new Set([canonical]);
  for (const source of Object.keys(projection?.identityRedirectsByEntityId ?? {})) {
    if (resolveIdentityEntityId(source, projection) === canonical) ids.add(source);
  }
  return Object.freeze([...ids]);
}

export function isIdentityDeleted(entityId, projection = {}) {
  const canonical = resolveIdentityEntityId(entityId, projection);
  return new Set(projection?.deletedEntityIds ?? []).has(canonical);
}

const resolvedIds = (values, projection) => Object.freeze([...new Set((values ?? []).map(id => resolveIdentityEntityId(id, projection)).filter(Boolean))]);
const resolvedParticipants = (values, projection) => {
  const seen = new Set();
  return Object.freeze((values ?? []).flatMap(item => {
    const entityId = resolveIdentityEntityId(item.entityId, projection);
    if (!entityId || seen.has(entityId)) return [];
    seen.add(entityId);
    return [Object.freeze({ ...item, entityId })];
  }));
};

export function projectFloorMemoryIdentityReferences(memory, projection = {}, { includeSpatial = true } = {}) {
  const resolve = id => resolveIdentityEntityId(id, projection);
  const placesUnavailable = projection.unavailableSources?.includes('places');
  memory = placesUnavailable ? { ...memory, locations: [], spatialFacts: null } : filterPlaceMemory(memory, projection.placeWorkspace, resolve);
  let spatialFacts = includeSpatial ? undefined : null;
  let spatialUnavailable = false;
  try { spatialFacts = includeSpatial && memory?.spatialFacts ? (() => {
    const edges = (memory.spatialFacts.containments ?? []).flatMap(item => {
      const placeEntityId = resolve(item.placeEntityId), parentEntityId = resolve(item.parentEntityId);
      return !placeEntityId || !parentEntityId&&!(item.parentEntityId===null&&item.identityChange==='ownershipChanged') || isIdentityDeleted(placeEntityId, projection) || parentEntityId&&isIdentityDeleted(parentEntityId, projection)
        ? [] : [{ item, placeEntityId, parentEntityId }];
    });
    const edgesBySource = new Map(), invalidChildrenBySource = new Map(), selectedParentsBySource = new Map();
    for (const edge of edges) for (const sourceFloorId of new Set((edge.item.evidenceRefs ?? []).map(ref => ref.floorId))) {
      const current = invalidChildrenBySource.get(sourceFloorId) ?? new Set();
      if (edge.placeEntityId === edge.parentEntityId) { current.add(edge.placeEntityId); invalidChildrenBySource.set(sourceFloorId, current); continue; }
      const sourceEdges = edgesBySource.get(sourceFloorId) ?? [];
      sourceEdges.push(edge); edgesBySource.set(sourceFloorId, sourceEdges);
    }
    for (const [sourceFloorId, sourceEdges] of edgesBySource) {
      const { rejected, updates } = resolvePlaceParentBatch(sourceEdges.map(edge => ({ ...edge.item,
        placeEntityId: edge.placeEntityId, parentEntityId: edge.parentEntityId })));
      selectedParentsBySource.set(sourceFloorId, updates);
      const invalidChildren = new Set([...(invalidChildrenBySource.get(sourceFloorId) ?? []), ...rejected]);
      if (invalidChildren.size) invalidChildrenBySource.set(sourceFloorId, invalidChildren);
    }
    const containments = edges.flatMap(({ item, placeEntityId, parentEntityId }) => {
      const evidenceRefs = (item.evidenceRefs ?? []).filter(ref => !invalidChildrenBySource.get(ref.floorId)?.has(placeEntityId)
        && (parentEntityId === null ? selectedParentsBySource.get(ref.floorId)?.get(placeEntityId)?.cleared : selectedParentsBySource.get(ref.floorId)?.get(placeEntityId)?.parents.has(parentEntityId)));
      return evidenceRefs.length ? [Object.freeze({ ...item, placeEntityId, parentEntityId, evidenceRefs: Object.freeze(evidenceRefs) })] : [];
    });
    const positionRows = [];
    for (const item of memory.spatialFacts.positions ?? []) {
      const subjectEntityId = resolve(item.subjectEntityId);
      let placeEntityId = item.placeEntityId ? resolve(item.placeEntityId) : null;
      if (!subjectEntityId || isIdentityDeleted(subjectEntityId, projection)) continue;
      if (placeEntityId && isIdentityDeleted(placeEntityId, projection)) placeEntityId = null;
      if (item.status !== 'leftUnknown' && !placeEntityId) continue;
      positionRows.push({ item, subjectEntityId, placeEntityId });
    }
    const invalidPositionSubjects = new Set(), signatureBySourceSubject = new Map();
    for (const row of positionRows) for (const sourceFloorId of new Set((row.item.evidenceRefs ?? []).map(ref => ref.floorId))) {
      const key = `${sourceFloorId}|${row.subjectEntityId}`, signature = JSON.stringify([row.placeEntityId, row.item.status]);
      const previous = signatureBySourceSubject.get(key);
      if (previous && previous !== signature) invalidPositionSubjects.add(key);
      else signatureBySourceSubject.set(key, signature);
    }
    const positions = positionRows.flatMap(({ item, subjectEntityId, placeEntityId }) => {
      const evidenceRefs = (item.evidenceRefs ?? []).filter(ref => !invalidPositionSubjects.has(`${ref.floorId}|${subjectEntityId}`));
      return evidenceRefs.length ? [Object.freeze({ ...item, subjectEntityId, placeEntityId, evidenceRefs: Object.freeze(evidenceRefs) })] : [];
    });
    const features = memory.spatialFacts.features?.flatMap(item => {
      const placeEntityId = resolve(item.placeEntityId);
      return !placeEntityId || isIdentityDeleted(placeEntityId, projection) ? [] : [Object.freeze({ ...item, placeEntityId })];
    });
    const relations = memory.spatialFacts.relations?.flatMap(item => {
      const placeEntityId = resolve(item.placeEntityId), referencePlaceEntityIds = item.referencePlaceEntityIds.map(resolve);
      if (!placeEntityId || isIdentityDeleted(placeEntityId, projection) || referencePlaceEntityIds.some(id => !id || isIdentityDeleted(id, projection) || id === placeEntityId)
        || new Set(referencePlaceEntityIds).size !== referencePlaceEntityIds.length) return [];
      return [Object.freeze({ ...item, placeEntityId, referencePlaceEntityIds: Object.freeze(referencePlaceEntityIds) })];
    });
    return Object.freeze({ ...memory.spatialFacts, containments: Object.freeze(containments), positions: Object.freeze(positions), ...(features ? { features: Object.freeze(features) } : {}), ...(relations ? { relations: Object.freeze(relations) } : {}) });
  })() : spatialFacts;
  } catch { spatialFacts = null; spatialUnavailable = true; }
  return Object.freeze({ ...memory,
    ...(spatialUnavailable ? { unavailableSources: [...new Set([...(memory.unavailableSources ?? []), 'places'])] } : {}),
    participants: resolvedParticipants(memory?.participants, projection),
    locations: Object.freeze((spatialUnavailable ? [] : memory?.locations ?? []).map(item => Object.freeze({ ...item, entityId: item.entityId ? resolve(item.entityId) : null, participantEntityIds: resolvedIds(item.participantEntityIds, projection) }))),
    actions: Object.freeze((memory?.actions ?? []).map(item => Object.freeze({ ...item, actorEntityId: resolve(item.actorEntityId), targetEntityIds: resolvedIds(item.targetEntityIds, projection) }))),
    observations: Object.freeze((memory?.observations ?? []).map(item => Object.freeze({ ...item, subjectEntityId: item.subjectEntityId ? resolve(item.subjectEntityId) : null }))),
    informationTransfers: Object.freeze((memory?.informationTransfers ?? []).map(item => Object.freeze({ ...item, fromEntityId: item.fromEntityId ? resolve(item.fromEntityId) : null, toEntityIds: resolvedIds(item.toEntityIds, projection) }))),
    privateCognition: Object.freeze((memory?.privateCognition ?? []).map(item => Object.freeze({ ...item, ownerEntityId: resolve(item.ownerEntityId) }))),
    commitments: Object.freeze((memory?.commitments ?? []).map(item => {
      const { coSpeakerEntityIds, ...rest } = item, speakerEntityId = resolve(item.speakerEntityId);
      const others = coSpeakerEntityIds && resolvedIds(coSpeakerEntityIds, projection).filter(id => id !== speakerEntityId);
      return Object.freeze({ ...rest, speakerEntityId, ...(others?.length ? { coSpeakerEntityIds: Object.freeze(others) } : {}), targetEntityIds: resolvedIds(item.targetEntityIds, projection) });
    })),
    openLoops: Object.freeze((memory?.openLoops ?? []).map(item => Object.freeze({ ...item, ownerEntityIds: resolvedIds(item.ownerEntityIds, projection) }))),
    exactAnchors: Object.freeze((memory?.exactAnchors ?? []).map(item => Object.freeze({ ...item,
      speakerEntityId: item.speakerEntityId ? resolve(item.speakerEntityId) : null,
      ...(item.manual === true ? { knownEntityIds: Object.freeze(resolvedIds(item.knownEntityIds, projection).filter(id => !isIdentityDeleted(id, projection))) } : {}),
    }))),
    cseSignals: Object.freeze((memory?.cseSignals ?? []).map(item => Object.freeze({ ...item, subjectEntityId: resolve(item.subjectEntityId), objectEntityId: item.objectEntityId ? resolve(item.objectEntityId) : null }))),
    ...(spatialFacts !== undefined ? { spatialFacts } : {}),
  });
}

export function projectCseStateIdentityReferences(state, projection = {}) {
  if (!state) return null;
  const grouped = new Map();
  for (const subject of state.subjects ?? []) {
    const subjectEntityId = resolveIdentityEntityId(subject.subjectEntityId, projection);
    if (isIdentityDeleted(subjectEntityId, projection)) continue;
    const target = grouped.get(subjectEntityId) ?? { subjectEntityId, core: [], adaptive: [], situational: [] };
    for (const category of ['core', 'adaptive', 'situational']) {
      for (const raw of subject[category] ?? []) {
        const item = Object.freeze({ ...raw, towardEntityId: raw.towardEntityId ? resolveIdentityEntityId(raw.towardEntityId, projection) : null });
        if (!target[category].some(existing => existing.id === item.id)) target[category].push(item);
      }
    }
    grouped.set(subjectEntityId, target);
  }
  return Object.freeze({ ...state, subjects: Object.freeze([...grouped.values()].map(subject => Object.freeze({ ...subject,
    core: Object.freeze(subject.core), adaptive: Object.freeze(subject.adaptive), situational: Object.freeze(subject.situational) }))) });
}

export function buildEntityIdentityDirectory({ entities = [], floorIds = null, floorOrder = null, identityProjection = null, identityRedirectsByEntityId = null, deletedEntityIds = null, includeMemberEntityIds = false } = {}) {
  entities = withCreatedPlaces(entities, identityProjection?.placeWorkspace);
  const supplied = identityProjection ?? { identityRedirectsByEntityId, deletedEntityIds };
  const projection = Object.hasOwn(supplied, 'userEntityId') ? normalizeIdentityProjection(supplied)
    : deriveUserIdentityProjection({ entities, identityProjection: supplied });
  const scoped = entitiesThroughFloorIds(entities, floorIds, projection);
  const isActive = entity => entity?.recordStatus === undefined || entity.recordStatus === 'active';
  const foundationRedirects = Object.fromEntries(scoped
    .filter(entity => isActive(entity) && entity.status === 'merged' && typeof entity.mergedIntoEntityId === 'string')
    .map(entity => [entity.id, entity.mergedIntoEntityId]));
  const combinedProjection = normalizeIdentityProjection({
    ...projection,
    identityRedirectsByEntityId: { ...foundationRedirects, ...projection.identityRedirectsByEntityId },
    deletedEntityIds: projection.deletedEntityIds,
    userEntityId: projection.userEntityId,
    manualAliasesByEntityId: projection.manualAliasesByEntityId,
    reviewedAliasesByEntityId: projection.reviewedAliasesByEntityId,
    currentNamesByEntityId: projection.currentNamesByEntityId, automaticNameEntityIds: projection.automaticNameEntityIds,
  });
  const canonical = scoped.filter(entity => isActive(entity) && entity.status !== 'merged' && entity.status !== 'invalidated'
    && resolveIdentityEntityId(entity.id, combinedProjection) === entity.id && !isIdentityDeleted(entity.id, combinedProjection));
  const canonicalById = new Map(canonical.map(entity => [entity.id, entity]));
  const learned = new Map(canonical.map(entity => [entity.id, []]));
  const additions = new Map();
  const nameRecords = new Map(canonical.filter(entity => entity.nameKind).map(entity => [entity.id, entity]));
  const nameRank = { temporary: 0, stable: 1, named: 2 };
  const members = includeMemberEntityIds ? new Map(canonical.map(entity => [entity.id, [entity.id]])) : null;
  const identityBriefRecords = new Map(canonical.filter(entity => typeof entity.identityBrief === 'string').map(entity => [entity.id, entity]));
  for (const aliasEntity of scoped) {
    if (!isActive(aliasEntity) || aliasEntity.status === 'invalidated') continue;
    const target = canonicalById.get(resolveIdentityEntityId(aliasEntity.id, combinedProjection));
    if (!target || target.id === aliasEntity.id || target.entityType !== aliasEntity.entityType
      || target.chatId !== aliasEntity.chatId || target.narrativeGeneration !== aliasEntity.narrativeGeneration) continue;
    members?.get(target.id).push(aliasEntity.id);
    if (aliasEntity.nameKind && nameRank[aliasEntity.nameKind] > (nameRank[nameRecords.get(target.id)?.nameKind] ?? 0)) nameRecords.set(target.id, aliasEntity);
    const through = combinedProjection.aliasesReviewedThroughByEntityId?.[target.id];
    if (through != null && aliasEntity.status === 'merged' && aliasEntity.mergedIntoEntityId === target.id
      && aliasEntity.firstSeenFloorId && Date.parse(aliasEntity.createdAt) > through) {
      if (!additions.has(target.id)) additions.set(target.id, []);
      additions.get(target.id).push(...aliasNames(aliasEntity));
    } else {
      learned.get(target.id).push(...aliasNames(aliasEntity), ...(typeof projection.placeWorkspace?.placesByEntityId?.[aliasEntity.id]?.name === 'string' ? [projection.placeWorkspace.placesByEntityId[aliasEntity.id].name] : []));
    }
    if (typeof aliasEntity.identityBrief === 'string' && aliasEntity.identityBrief.trim()) {
      const prior = identityBriefRecords.get(target.id);
      const priorTime = Date.parse(prior?.updatedAt ?? prior?.createdAt ?? '') || 0;
      const nextTime = Date.parse(aliasEntity.updatedAt ?? aliasEntity.createdAt ?? '') || 0;
      const priorFloor = floorOrder?.get(prior?.identityBriefSource?.sourceFloorId ?? prior?.firstSeenFloorId) ?? -1;
      const nextFloor = floorOrder?.get(aliasEntity.identityBriefSource?.sourceFloorId ?? aliasEntity.firstSeenFloorId) ?? -1;
      const byStory = floorOrder instanceof Map ? nextFloor - priorFloor : 0;
      if (!prior || byStory > 0 || byStory === 0 && (nextTime > priorTime || nextTime === priorTime && aliasEntity.id.localeCompare(prior.id) > 0)) identityBriefRecords.set(target.id, aliasEntity);
    }
  }
  return Object.freeze(canonical.map(entity => {
    const seen = new Set();
    const labels = [];
    const manual = combinedProjection.manualAliasesByEntityId;
    const reviewed = combinedProjection.reviewedAliasesByEntityId;
    const placeEdit = entity.entityType === 'place' ? combinedProjection.placeWorkspace?.placesByEntityId?.[entity.id] : null;
    const nameRecord = nameRecords.get(entity.id);
    const semanticName = ['temporary', 'stable'].includes(entity.nameKind) && nameRecord && nameRank[nameRecord.nameKind] > nameRank[entity.nameKind] ? nameRecord.displayName : entity.displayName;
    const profileName = combinedProjection.currentNamesByEntityId?.[entity.id];
    const effectiveProfileName = combinedProjection.automaticNameEntityIds?.includes(entity.id) && labelKey(profileName) === labelKey(entity.displayName) ? semanticName : profileName;
    const displayName = placeEdit && Object.hasOwn(placeEdit, 'name') ? placeEdit.name || '未命名地点' : entity.entityType === 'person' ? effectiveProfileName || semanticName : entity.displayName;
    let names = entity.entityType === 'person' && Object.hasOwn(manual ?? {}, entity.id)
      ? manual[entity.id]
      : entity.entityType === 'person' && Object.hasOwn(reviewed ?? {}, entity.id)
        ? reviewed[entity.id] : [...aliasNames(entity), ...(learned.get(entity.id) ?? [])].filter(name => labelKey(name) !== labelKey(entity.displayName));
    // 人工清单含清空优先。审理前已出现的旧称，即使被再次提取也不重新加入。
    if (additions.has(entity.id)) {
      const prior = new Set([...aliasNames(entity), ...learned.get(entity.id)].map(labelKey));
      names = [...names, ...additions.get(entity.id).filter(name => !prior.has(labelKey(name)))];
    }
    for (const label of [displayName, ...names]) {
      const key = labelKey(label);
      if (!key || seen.has(key)) continue;
      seen.add(key); labels.push(label.trim());
    }
    const aliases = Object.freeze(labels.filter(label => labelKey(label) !== labelKey(displayName)));
    if (!labels.some(label => labelKey(label) === labelKey(entity.displayName))) labels.push(entity.displayName);
    const specialRole = entity.id === projection.userEntityId ? 'user' : entity.specialRole;
    return Object.freeze({
      entity: displayName !== entity.displayName || specialRole !== entity.specialRole ? Object.freeze({ ...entity, displayName, specialRole }) : entity,
      ...(nameRecord ? { nameKind: nameRecord.nameKind } : {}),
      entityId: entity.id,
      ...(members ? { memberEntityIds: Object.freeze(members.get(entity.id).sort()) } : {}),
      entityType: entity.entityType,
      specialRole,
      displayName,
      ...(displayName !== entity.displayName ? { originalDisplayName: entity.displayName } : {}),
      aliases,
      labels: Object.freeze(labels),
      ...(identityBriefRecords.has(entity.id) ? { identityBrief: identityBriefRecords.get(entity.id).identityBrief,
        identityBriefSource: Object.freeze(identityBriefSourceForRecord(identityBriefRecords.get(entity.id))) } : {}),
    });
  }));
}


// Compare the identities a result actually uses, allowing independent profile additions.
export function compatibleIdentityDirectories({ beforeDirectory, afterDirectory, beforeProjection, afterProjection, entityIds = [], bindings = [] }) {
  const oldDirectory = beforeDirectory, newDirectory = afterDirectory;
  const oldById = new Map(oldDirectory.map(entry => [entry.entityId, entry]));
  const newById = new Map(newDirectory.map(entry => [entry.entityId, entry]));
  const owners = directory => {
    const map = new Map();
    for (const entry of directory) for (const label of entry.labels) {
      const key = `${entry.entityType}:${identityLabelKey(label)}`;
      const ids = map.get(key) ?? new Set(); ids.add(entry.entityId); map.set(key, ids);
    }
    return map;
  };
  const oldOwners = owners(oldDirectory), newOwners = owners(newDirectory);
  const sameOwners = (a = new Set(), b = new Set()) => a.size === b.size && [...a].every(id => b.has(id));
  const boundIds = new Set([...entityIds, ...bindings.map(binding => binding.entityId)]);
  for (const id of boundIds) {
    const oldId = resolveIdentityEntityId(id, beforeProjection), newId = resolveIdentityEntityId(id, afterProjection);
    if (oldId !== newId || (afterProjection?.deletedEntityIds ?? []).includes(newId)) return false;
    const prior = oldById.get(oldId);
    if (!prior) continue; // A genuinely new entity is checked by its response labels below.
    const current = newById.get(newId);
    if (!current || prior.displayName !== current.displayName || prior.entityType !== current.entityType || prior.specialRole !== current.specialRole) return false;
    const currentLabels = new Set(current.labels.map(identityLabelKey));
    for (const label of prior.labels) {
      const key = `${prior.entityType}:${identityLabelKey(label)}`;
      if (!currentLabels.has(identityLabelKey(label)) || !sameOwners(oldOwners.get(key), newOwners.get(key))) return false;
    }
  }
  for (const binding of bindings) for (const label of binding.labels) {
    const key = `${binding.entityType}:${identityLabelKey(label)}`;
    const prior = oldOwners.get(key), current = newOwners.get(key);
    if (!sameOwners(prior, current) && (current?.size !== 1 || !current.has(resolveIdentityEntityId(binding.entityId, afterProjection)))) return false;
  }
  return true;
}
