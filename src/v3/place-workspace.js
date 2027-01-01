import { cnNumber } from './calendar-rules.js';
import { stableJson } from '../memory-transfer-json.js';
import { validateEntityRecord } from './memory-schema.js';
import { isUuid } from '../identity.js';
import { validatePlaceFoundation, effectiveFoundationFacts, filterPlaceFoundationSources, coveredPlaceItemIds, projectPlaceParentLinks } from './place-foundation.js';
import { validQianchuangMapStyle } from '../qianchuang-display-hints.js';

export const PLACE_WORKSPACE_RECORD_ID = 'v3-place-workspace';
const fields = ['name', 'description', 'relations', 'parentEntityId', 'mapLevel', 'mapRole'];
const copy = value => structuredClone(value);
const fail = text => Object.assign(new Error(text), { code: 'QQJ_PLACE_WORKSPACE_INVALID' });
const own = (value, key) => Object.hasOwn(value ?? {}, key);
export const emptyPlaceWorkspace = chatId => ({ schemaVersion: 1, kind: 'qqj-v3-place-workspace', chatId, placesByEntityId: {}, deletionsByEntityId: {} });

export function rehomePlaceWorkspace(value,chatId,narrativeGeneration=null){
  const data={...copy(value),chatId};
  for(const entity of [...Object.values(data.placesByEntityId).flatMap(row=>row.createdEntity?[row.createdEntity]:[]),...(data.foundation?.entities??[])]){
    entity.chatId=chatId;if(narrativeGeneration)entity.narrativeGeneration=narrativeGeneration;
  }
  return data;
}

function latestPlaceLibrary(workspace, sourceEntities, targetFloors) {
  const data = copy(workspace), rows = data.placesByEntityId ?? {};
  const seeds = new Map((data.foundation?.entities ?? []).map(entity => [entity.id, entity]));
  const available = new Map([...sourceEntities, ...seeds.values(), ...Object.values(rows).flatMap(row => row.createdEntity ? [row.createdEntity] : [])]
    .filter(entity => entity.entityType === 'place').map(entity => [entity.id, entity]));
  const referenced = new Set([...Object.keys(data.identityRedirectsByEntityId ?? {}), ...Object.values(data.identityRedirectsByEntityId ?? {}), ...Object.keys(rows), ...Object.values(rows).map(row => row.parentEntityId),
    ...(data.foundation?.facts ?? []).flatMap(fact => [fact.placeEntityId, fact.parentEntityId, ...(fact.referencePlaceEntityIds ?? [])])].filter(Boolean));
  for (const id of referenced) {
    const entity = available.get(id);
    if (!entity) continue;
    if (!rows[id]?.createdEntity && !seeds.has(id)) seeds.set(id, copy(entity));
    if (entity.mergedIntoEntityId) referenced.add(entity.mergedIntoEntityId);
  }
  if (seeds.size) data.foundation = { ...(data.foundation ?? { schemaVersion: 1, facts: [] }), entities: [...seeds.values()] };
  // Library identities do not claim an appearance in the target's story floors.
  for (const entity of [...seeds.values(), ...Object.values(rows).flatMap(row => row.createdEntity ? [row.createdEntity] : [])]) {
    entity.firstSeenFloorId = null; entity.lastSeenFloorId = null;
  }
  const retained = new Set(targetFloors.map(floor => floor.id)), boundary = targetFloors.at(-1)?.id;
  // Inherited corrections take effect at the target boundary; their original source and quote stay intact.
  for (const fact of data.foundation?.facts ?? []) if (boundary && fact.knownFromFloorId && !retained.has(fact.knownFromFloorId)) {
    fact.knownFromFloorId = boundary;
  }
  return data;
}

export function validatePlaceWorkspace(value, chatId) {
  if (!value || value.schemaVersion !== 1 || value.kind !== 'qqj-v3-place-workspace' || !isUuid(chatId) || value.chatId !== chatId
    || !value.placesByEntityId || typeof value.placesByEntityId !== 'object' || Array.isArray(value.placesByEntityId)
    || !value.deletionsByEntityId || typeof value.deletionsByEntityId !== 'object' || Object.entries(value.deletionsByEntityId).some(([id, scope]) => !isUuid(id) || !Array.isArray(scope?.coveredFloorIds) || scope.coveredFloorIds.some(id => !isUuid(id)))) throw fail('地点资料归属或格式无效。');
  let normalizedRedirects = null;
  if (own(value, 'identityRedirectsByEntityId')) {
    const redirects = value.identityRedirectsByEntityId;
    if (!redirects || typeof redirects !== 'object' || Array.isArray(redirects)
      || Object.entries(redirects).some(([source, target]) => !isUuid(source) || !isUuid(target) || source === target)) throw fail('地点合并身份无效。');
    normalizedRedirects = {};
    for (const source of Object.keys(redirects)) {
      const seen = new Set([source]); let current = redirects[source];
      while (redirects[current]) { if (seen.has(current)) throw fail('地点合并身份形成循环。'); seen.add(current); current = redirects[current]; }
      normalizedRedirects[source] = current;
    }
  }
  if(value.foundation)validatePlaceFoundation(value.foundation,chatId);
  if(own(value,'mapStyle')&&!validQianchuangMapStyle(value.mapStyle))throw fail('地点底图提示无效。');
  for (const [id, row] of Object.entries(value.placesByEntityId)) {
    if (row?.createdEntity) validateEntityRecord(row.createdEntity, { expectedChatId: chatId });
    if (row?.createdEntity && (row.createdEntity.id !== id || row.createdEntity.chatId !== chatId || row.createdEntity.entityType !== 'place')) throw fail('新增地点身份无效。');
    if (!isUuid(id) || !row || !row.scopes || typeof row.scopes !== 'object'
      || fields.filter(key => own(row, key)).some(key => {
        const scope = row.scopes[key];
        return (key === 'parentEntityId' ? row[key] !== null && !isUuid(row[key]) : key==='mapLevel'?row[key]!==null&&!['city','country','scope'].includes(row[key]):key==='mapRole'?row[key]!==null&&!['area','site','interior'].includes(row[key]):typeof row[key] !== 'string')
          || !scope || (scope.knownThroughFloorId !== null && !isUuid(scope.knownThroughFloorId)) || !Array.isArray(scope.coveredFloorIds) || scope.coveredFloorIds.some(id => !isUuid(id))
          || !Array.isArray(scope.coveredItemIds) || scope.coveredItemIds.some(id => typeof id !== 'string' || !id);
      })) throw fail('地点人工修订格式无效。');
  }
  return Object.freeze({ ...copy(value), ...(normalizedRedirects ? { identityRedirectsByEntityId: normalizedRedirects } : {}) });
}

export function compilePlaceMerges(value, bindings = []) {
  const isolated = [], redirects = {}, order = [], byKey = new Map(bindings.map(binding => [binding.entityKey, binding.entityId]));
  const issue = (index, code) => isolated.push({ field: 'placeMerges', index, code, path: `placeMerges[${index}]` });
  if (value === undefined) return { redirects, order, isolated };
  if (!Array.isArray(value)) { issue(-1, 'QQJ_PLACE_MERGE_INVALID'); return { redirects, order, isolated }; }
  const outgoing = new Map();
  for (const [index, item] of value.entries()) {
    const source = byKey.get(item?.sourceKey), target = byKey.get(item?.targetKey);
    if (!source || !target || source === target) { issue(index, 'QQJ_PLACE_MERGE_INVALID'); continue; }
    const edges = outgoing.get(source) ?? [];
    edges.push({ target, index }); outgoing.set(source, edges);
  }
  for (const [source, edges] of outgoing) {
    const visited = new Set([source]); let target = source, distance = 0, invalid = null;
    while (outgoing.has(target)) {
      const next = new Set(outgoing.get(target).map(edge => edge.target));
      if (next.size !== 1) { invalid = 'QQJ_PLACE_MERGE_CONFLICT'; break; }
      target = next.values().next().value; distance += 1;
      if (visited.has(target)) { invalid = 'QQJ_PLACE_MERGE_CYCLE'; break; }
      visited.add(target);
    }
    if (invalid) { for (const edge of edges) issue(edge.index, invalid); continue; }
    redirects[source] = target; order.push({ source, target, distance, index: edges[0].index });
  }
  order.sort((a, b) => a.distance - b.distance || a.index - b.index);
  return { redirects: Object.fromEntries(order.map(item => [item.source, item.target])), order, isolated };
}

export function applyPlaceMerges(workspace, plan, { entities = [], parents = new Map(), resolve } = {}) {
  if (!plan.order.length) return workspace;
  const data = copy(workspace), rows = data.placesByEntityId;
  const combined = { ...(data.identityRedirectsByEntityId ?? {}), ...plan.redirects };
  const distance = source => {
    let count = 0, current = source;
    const seen = new Set();
    while (combined[current] && !seen.has(current)) {
      seen.add(current); current = combined[current]; count += 1;
    }
    return count;
  };
  data.identityRedirectsByEntityId = Object.fromEntries(Object.keys(combined).sort((a, b) => distance(a) - distance(b)).map(source => [source, resolve(combined[source])]));
  const parentOwner = new Map(Object.entries(rows).filter(([id, row]) => !data.identityRedirectsByEntityId[id] && own(row, 'parentEntityId')).map(([id]) => [id, id]));
  const originalParent = id => own(workspace.placesByEntityId[id], 'parentEntityId') ? workspace.placesByEntityId[id].parentEntityId : parents.get(id);
  const externalParent = (owner, target) => {
    const chain = [], seen = new Set([owner]); let current = originalParent(owner);
    while (current) {
      if (seen.has(current)) return null;
      seen.add(current); chain.push(current); current = originalParent(current);
    }
    let start = 0;
    for (const [index, id] of chain.entries()) if (resolve(id) === target) start = index + 1;
    return chain[start] ? resolve(chain[start]) : null;
  };
  const seeds = new Map((data.foundation?.entities ?? []).map(entity => [entity.id, entity]));
  const byId = new Map(entities.map(entity => [entity.id, entity]));
  for (const { source, target } of plan.order) {
    for (const id of [source, target]) if (!seeds.has(id) && byId.has(id)) seeds.set(id, copy(byId.get(id)));
    const sourceRow = rows[source];
    if (!sourceRow) continue;
    const targetRow = rows[target] ?? { scopes: {} };
    for (const field of fields) {
      if (!own(sourceRow, field)) continue;
      if (!own(targetRow, field)) {
        targetRow[field] = copy(sourceRow[field]);
        targetRow.scopes[field] = copy(sourceRow.scopes[field]);
        if (field === 'parentEntityId') parentOwner.set(target, source);
      }
      const scope = targetRow.scopes[field], inherited = sourceRow.scopes[field];
      scope.coveredFloorIds = [...new Set([...scope.coveredFloorIds, ...inherited.coveredFloorIds])];
      scope.coveredItemIds = [...new Set([...scope.coveredItemIds, ...inherited.coveredItemIds])];
    }
    rows[target] = targetRow;
  }
  for (const [id, row] of Object.entries(rows)) if (!data.identityRedirectsByEntityId[id] && row.parentEntityId) {
    row.parentEntityId = externalParent(parentOwner.get(id) ?? id, id);
  }
  data.foundation = { ...(data.foundation ?? { schemaVersion: 1, facts: [] }), entities: [...seeds.values()] };
  return data;
}

export function createPlaceWorkspaceStore({ client } = {}) {
  const cache = new Map();
  async function read(identity, { fresh = false } = {}) {
    const chatId = identity?.chatId;
    if (!isUuid(chatId)) throw fail('当前聊天身份不可用。');
    if (!fresh && cache.has(chatId)) return cache.get(chatId);
    const pending = (async () => {
      try {
        const envelope = await client.get(`chat-${chatId}`, PLACE_WORKSPACE_RECORD_ID);
        if (!Number.isSafeInteger(envelope.revision) || envelope.revision < 1) throw fail('地点资料版本无效。');
        return { data: validatePlaceWorkspace(envelope.data, chatId), revision: envelope.revision };
      } catch (error) { if (error?.status === 404) return { data: null, revision: 0 }; throw error; }
    })();
    cache.set(chatId, pending);
    try { return await pending; } catch (error) { if (cache.get(chatId) === pending) cache.delete(chatId); throw error; }
  }
  async function put(identity, data, expectedRevision) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw fail('地点资料版本无效。');
    const safe = validatePlaceWorkspace(data, identity?.chatId);
    try {
      const result = await client.put(`chat-${identity.chatId}`, PLACE_WORKSPACE_RECORD_ID, safe, expectedRevision);
      if (result.revision !== expectedRevision + 1) throw fail('地点资料保存版本无效。');
      const saved = { data: validatePlaceWorkspace(result.data, identity.chatId), revision: result.revision };
      cache.set(identity.chatId, Promise.resolve(saved)); return saved;
    } catch (error) {
      // A lost reply may follow a durable CAS. Confirm this exact write before
      // reporting failure or allocating another manual place identity.
      cache.delete(identity.chatId);
      try {
        const saved = await read(identity, { fresh: true });
        if (saved.revision === expectedRevision + 1 && stableJson(saved.data) === stableJson(safe)) return saved;
      } catch { cache.delete(identity.chatId); }
      throw error;
    }
  }
  async function copyFrom(sourceIdentity,targetIdentity,{floorIds=null,narrativeGeneration=null,sourceEntities=[],targetFloors=null}={}){
    const target=await read(targetIdentity,{fresh:true});if(target.data)return target;
    const source=await read(sourceIdentity,{fresh:true});if(!source.data)return null;
    const library=targetFloors?latestPlaceLibrary(source.data,sourceEntities,targetFloors):placeWorkspaceForPrefix(source.data,floorIds);
    const data=rehomePlaceWorkspace(library,targetIdentity.chatId,narrativeGeneration);
    return put(targetIdentity,data,target.revision);
  }
  // Share the ordinary read. Never reinsert an early result after a write or invalidation.
  const startOpeningRead = identity => cache.has(identity.chatId) ? null : read(identity);
  return Object.freeze({ read, put, startOpeningRead, copy:copyFrom, invalidate(chatId) { if (chatId) cache.delete(chatId); else cache.clear(); } });
}

// The boundary records which knowledge the user edited; null belongs to the library before story floors.
export function placeWorkspaceForPrefix(workspace, floorIds = null, { requireKnownFloor = false } = {}) {
  if (!workspace || !floorIds) return workspace;
  const deletionsByEntityId = Object.fromEntries(Object.entries(workspace.deletionsByEntityId ?? {})
    .filter(([, scope]) => scope.knownThroughFloorId === null || (scope.knownThroughFloorId ? floorIds.has(scope.knownThroughFloorId) : scope.coveredFloorIds.some(id => floorIds.has(id))))
    .map(([id, scope]) => [id, { ...scope, coveredFloorIds: scope.coveredFloorIds.filter(id => floorIds.has(id)) }]));
  const scoped = { ...workspace, deletionsByEntityId,
    placesByEntityId: Object.fromEntries(Object.entries(workspace.placesByEntityId ?? {}).map(([id, row]) => {
      const scoped = { scopes: {}, ...(row.createdEntity ? { createdEntity: row.createdEntity } : {}) };
      for (const key of fields) if (own(row, key) && (row.scopes[key].knownThroughFloorId === null || floorIds.has(row.scopes[key].knownThroughFloorId))) {
        scoped[key] = row[key]; scoped.scopes[key] = row.scopes[key];
      }
      if (row.createdEntity && !Object.keys(scoped.scopes).length && !deletionsByEntityId[id]) delete scoped.createdEntity;
      return [id, scoped];
    })),
  };
  return filterPlaceFoundationSources(scoped,{floorIds,requireKnownFloor});
}

export function filterPlaceMemory(memory, workspace, resolve = id => id) {
  if (!workspace) return memory;
  const rows = workspace.placesByEntityId ?? {};
  const projectItem = (item, field) => {
    const placeIds = [...new Set([item.placeEntityId, resolve(item.placeEntityId)].filter(Boolean))];
    if (['description','relations','parentEntityId'].includes(field) && placeIds.some(id => coveredPlaceItemIds(workspace,id,field==='description'?'feature':field==='parentEntityId'?'containment':'relation').has(item.itemId))) return [];
    const scopes = placeIds.map(id => rows[id]).filter(row => own(row, field)).map(row => row.scopes[field]).filter(Boolean);
    if (scopes.some(scope => field === 'parentEntityId' || scope.coveredItemIds.includes(item.itemId) || (item.replacesItemIds ?? []).some(id => scope.coveredItemIds.includes(id)))) return [];
    const refKey = Array.isArray(item.evidenceRefs) ? 'evidenceRefs' : Array.isArray(item.sourceRefs) ? 'sourceRefs' : null;
    const refs = refKey ? item[refKey] : [{ floorId: memory.floorId }];
    const endpoints = [item.entityId, item.placeEntityId, item.parentEntityId, ...(item.referencePlaceEntityIds ?? [])];
    const kept = refs.filter(ref => !endpoints.flatMap(id => [id, resolve(id)]).some(id => workspace.deletionsByEntityId?.[id]?.coveredFloorIds.includes(ref.floorId)) && !scopes.some(scope => scope.coveredFloorIds.includes(ref.floorId)));
    if (!kept.length) return [];
    return [{ ...item, ...(refKey ? { [refKey]: kept } : {}) }];
  };
  const spatialFacts = memory.spatialFacts ? Object.fromEntries(['containments', 'positions', 'features', 'relations'].map(field => [field,
    (memory.spatialFacts[field] ?? []).flatMap(item => projectItem(item, field === 'features' ? 'description' : field === 'relations' ? 'relations' : field === 'containments' ? 'parentEntityId' : 'positions'))])) : null;
  return { ...memory, locations: (memory.locations ?? []).flatMap(item => projectItem(item, 'locations')).map(item => ({ ...item,
    ...(own(rows[item.entityId], 'name') ? { name: rows[item.entityId].name || '未命名地点' } : {}) })), ...(spatialFacts ? { spatialFacts } : {}) };
}

export function manualPlaceFacts(workspace) {
  return Object.entries(workspace?.placesByEntityId ?? {}).filter(([id]) => !workspace?.identityRedirectsByEntityId?.[id]).map(([entityId, row]) => ({ entityId, ...row }));
}

export function projectPlaceCorrectionLinks(memories, workspace, { eligibleFloorIds, resolve = id => id, deletedIds = new Set() } = {}) {
  const fields = [['features', 'description'], ['relations', 'relations']];
  const rows = workspace?.placesByEntityId ?? {};
  const relevant = new Map(fields.map(([kind, field]) => [kind, new Set(manualPlaceFacts(workspace)
    .filter(row => own(row, field) && row.scopes?.[field] && !deletedIds.has(row.entityId)).map(row => row.entityId))]));
  if (![...relevant.values()].some(ids => ids.size)) return new Map();
  const beforeRows = { ...rows };
  for (const [kind, field] of fields) for (const id of relevant.get(kind)) {
    beforeRows[id] = { ...beforeRows[id] };
    delete beforeRows[id][field];
  }
  // Remove only the manual field. Other overwrites and deleted evidence must
  // remain invisible in both projections.
  const before = { ...workspace, placesByEntityId: beforeRows };
  const answer = new Map();
  const sourceIds = item => [...new Set((item.evidenceRefs ?? item.sourceRefs ?? []).map(ref => ref.floorId)
    .filter(id => id && (!eligibleFloorIds || eligibleFloorIds.has(id))))];
  for (const memory of memories) {
    const spatialFacts = Object.fromEntries(fields.map(([kind]) => [kind, (memory.spatialFacts?.[kind] ?? [])
      .filter(item => item.kind !== 'temporary' && relevant.get(kind).has(resolve(item.placeEntityId))
        && !(item.referencePlaceEntityIds ?? []).some(id => deletedIds.has(resolve(id))))]));
    if (!fields.some(([kind]) => spatialFacts[kind].length)) continue;
    const input = { floorId: memory.floorId, spatialFacts };
    const prior = filterPlaceMemory(input, before, resolve).spatialFacts;
    const current = filterPlaceMemory(input, workspace, resolve).spatialFacts;
    const links = fields.flatMap(([kind, field]) => prior[kind].flatMap(item => {
      const stillPresent = new Set(current[kind].filter(value => value.itemId === item.itemId).flatMap(sourceIds));
      return sourceIds(item).filter(sourceFloorId => !stillPresent.has(sourceFloorId))
        .map(sourceFloorId => ({ sourceFloorId, itemId: item.itemId, placeEntityId: resolve(item.placeEntityId), field }));
    }));
    if (links.length) answer.set(memory.floorMemoryId ?? memory.id, links);
  }
  return answer;
}

function floorTerms(text) {
  return [...String(text ?? '').matchAll(/(?:第)?[零〇一二两三四五六七八九十百千\d]+(?:楼|层)(?![梯道板])/gu)]
    .map(term => {
      const number = term[0].replace(/^第/u, '').slice(0, -1);
      return { value: (cnNumber(number) ?? number) + '层', start: term.index, end: term.index + term[0].length };
    });
}

function occurrenceRange(text, quote, occurrence = 1) {
  if (!quote) return null;
  let start = -1;
  for (let index = 0; index < occurrence; index++) {
    start = text.indexOf(quote, start < 0 ? 0 : start + quote.length);
    if (start < 0) return null;
  }
  return { start, end: start + quote.length };
}

// A qualified destination may introduce the next action. Remove the location
// claim while leaving the action after the connector in the same source.
function floorPhrase(text, term) {
  const before = text.slice(0, term.start), after = text.slice(term.end);
  const boundary = before.search(/[^，。；！？,;!?\n]*$/u);
  const leading = before.slice(boundary);
  const next = /^(?:之后|以后|后)/u.exec(after);
  const arrival = /(?:(?:又|再)?(?:乘坐|搭乘|乘|坐|搭)?(?:电梯|扶梯|楼梯))?(?:来到|到达|抵达|到了|驶入|走到|走上|到)$/u.exec(leading);
  if (next && arrival && (arrival.index === 0 || /电梯|扶梯|楼梯/u.test(arrival[0]))) {
    return { start: boundary + arrival.index, end: term.end + next[0].length };
  }
  if (after.startsWith('的')) return { start: term.start, end: term.end + 1 };
  const assertion = /(?:位于|所在楼层[为是：:]?|(?:坐落)?在|开在|到|至)$/u.exec(leading);
  return { start: assertion ? boundary + assertion.index : term.start, end: term.end };
}

function exactFact(text, fact) {
  const value = String(fact ?? '').trim().replace(/[。.!！?？]+$/u, '');
  if (!value) return null;
  const at = occurrenceRange(text, value);
  return at && text.indexOf(value, at.end) < 0 ? at : null;
}

const precedingClause = (text, term) => text.slice(0, term.start).match(/[^，。；！？,;!?\n]*$/u)?.[0] ?? '';
const locationSubject = (text, term) => precedingClause(text, term)
  .replace(/(?:位于|所在楼层[为是：:]?|坐落在|开在|打开在|开到|抵达|到达|到|在|至)$/u, '').trim();

function linkedFloorClaim(text, term, link) {
  const subject = locationSubject(text, term);
  if (subject.length < 2) return false;
  return [link.oldText, link.reference?.quotedText].some(known => floorTerms(known).some(prior => {
    const anchor = locationSubject(known, prior);
    return prior.value === term.value && anchor.length >= 2
      && (subject === anchor || anchor.startsWith(subject));
  }));
}

function summaryRanges(text, links) {
  const terms = floorTerms(text);
  return links.flatMap(link => {
    if (!link.floorValue) {
      const exact = link.kind === 'onFloor' ? null : exactFact(text, link.oldText);
      if (!exact) return [];
      const after = text.slice(exact.end);
      const tail = after.match(/^[^，。；！？,;!?\n]*[，；,;]?/u)?.[0] ?? '';
      return [{ start: exact.start - precedingClause(text, exact).length, end: exact.end + tail.length }];
    }
    const withinName = term => link.namedPhrases?.some(name => text.slice(0, term.start).endsWith(name));
    const matches = terms.filter(term => term.value === link.floorValue
      && (withinName(term) || link.allowSummaryFloor && linkedFloorClaim(text, term, link)));
    if (matches.length !== 1) return [];
    const term = matches[0], after = text.slice(term.end);
    const phrase = floorPhrase(text, term);
    if (withinName(term)) return [{ start: term.start, end: term.end + Number(after.startsWith('的')) }];
    if (phrase.end > term.end) return [phrase];
    // Keep neighbouring clauses. An unresolved continuation within the same
    // clause must not be joined to the subject of the superseded assertion.
    const tail = after.match(/^[^，。；！？,;!?\n]*[，；,;]?/u)?.[0] ?? '';
    return [{ start: term.start - precedingClause(text, term).length, end: term.end + tail.length }];
  });
}

function sameNarrativeAroundFloor(before, after, previous, replacement) {
  const oldSubject = locationSubject(before, previous), newSubject = locationSubject(after, replacement);
  if (oldSubject && oldSubject === newSubject) return true;
  // Preserve a genuine continuation on both sides when the edit uses a
  // different introductory wording for the same arrival.
  const following = (text, term) => text.slice(term.end).replace(/^(?:之后|以后|后)?[，；,;\s]*/u, '').split(/[，。；！？,;!?\n]/u)[0];
  const oldContinuation = following(before, previous), newContinuation = following(after, replacement);
  return oldContinuation.length >= 4 && oldContinuation === newContinuation
    && oldSubject.length >= 2 && newSubject.endsWith(oldSubject);
}

function keptRanges(start, end, removed) {
  const kept = [];
  for (const range of [...removed].sort((left, right) => left.start - right.start || left.end - right.end)) {
    if (range.end <= start) continue;
    if (range.start >= end) break;
    if (range.start > start) kept.push({ start, end: range.start });
    start = Math.max(start, range.end);
  }
  if (start < end) kept.push({ start, end });
  return kept;
}

function cleanedText(text) {
  return text.replace(/^[\s，。；：、,.!?；]+|[，；：、,;]+(?=[。！？.!?]|$)/gu, '').trim();
}

export function createPlaceMaterialProjection(memories, workspace, options = {}) {
  const byMemory = new Map(), byFloor = new Map(), invalidItemsByMemory = new Map();
  const overwrittenFloors = new Map();
  const linksByMemory = projectPlaceCorrectionLinks(memories, workspace, options);
  const resolve = options.resolve ?? (id => id);
  const add = (map, key, item) => {
    const items = map.get(key) ?? [];
    items.push(item);
    map.set(key, items);
  };
  const oldAssertions = new Map();
  const repeatKey = item => JSON.stringify([resolve(item.placeEntityId), (item.referencePlaceEntityIds ?? []).map(resolve),
    item.text?.normalize('NFKC').trim().replace(/[。.!！?？]+$/u, '')]);
  function recordLink(id, raw, item, fieldText, floorValue, allowSummaryFloor) {
    const refs = (item.evidenceRefs ?? []).filter(ref => ref.floorId === raw.sourceFloorId);
    for (const reference of refs.length ? refs : [null]) {
      const namedPhrases = (options.labelsForPlace?.(raw.placeEntityId) ?? []).flatMap(label => floorTerms(label)
        .filter(term => term.value === floorValue && term.start > 0 && reference?.quotedText?.includes(label.slice(0, term.end)))
        .map(term => label.slice(0, term.start)));
      const link = { ...raw, oldText: item.text, kind: item.kind, currentText: fieldText, floorValue, allowSummaryFloor, namedPhrases, reference };
      add(byMemory, id, link);
      if (reference?.quotedText) add(byFloor, raw.sourceFloorId, link);
    }
    if (floorValue) add(overwrittenFloors, raw.placeEntityId, floorValue);
  }
  for (const memory of memories) {
    const id = memory.id ?? memory.floorMemoryId;
    const relations = memory.spatialFacts?.relations ?? [];
    const oldFloorValues = new Map(relations.filter(item => item.kind === 'onFloor').map(item => [item, floorTerms(item.text)]));
    for (const raw of linksByMemory.get(id) ?? []) {
      const item = (memory.spatialFacts?.[raw.field === 'description' ? 'features' : 'relations'] ?? []).find(item => item.itemId === raw.itemId);
      if (!item) continue;
      const fieldText = workspace?.placesByEntityId?.[raw.placeEntityId]?.[raw.field] ?? '';
      const floorValue = oldFloorValues.get(item)?.[0]?.value;
      if (floorValue ? floorTerms(fieldText).some(term => term.value === floorValue) : exactFact(fieldText, item.text)) continue;
      const allowSummaryFloor = floorValue && ![...oldFloorValues].some(([other, terms]) => other !== item
        && resolve(other.placeEntityId) !== raw.placeEntityId && terms.some(term => term.value === floorValue));
      recordLink(id, raw, item, fieldText, floorValue, allowSummaryFloor);
      if (floorValue && item.kind === 'onFloor') {
        const key = repeatKey(item);
        if (!oldAssertions.has(key)) oldAssertions.set(key, { placeEntityId: raw.placeEntityId, floorValue, currentText: fieldText });
      }
    }
    if (memory.summary?.effectiveSource === 'user' && oldFloorValues.size) {
      const newTerms = new Set(floorTerms(memory.summary.userText).map(term => term.value));
      const oldTerms = [...oldFloorValues.values()].flat();
      const oldPlaces = new Set([...oldFloorValues.keys()].map(item => resolve(item.placeEntityId)));
      const before = memory.summary.aiText ?? '', after = memory.summary.userText ?? '';
      const comparable = floorTerms(before).some(old => old.value === oldTerms[0]?.value && floorTerms(after).some(next =>
        old.value !== next.value && sameNarrativeAroundFloor(before, after, old, next)));
      if (oldPlaces.size === 1 && new Set(oldTerms.map(term => term.value)).size === 1 && newTerms.size === 1
        && !newTerms.has(oldTerms[0]?.value) && comparable) {
        invalidItemsByMemory.set(id, new Set([...oldFloorValues.keys()].map(item => item.itemId)));
      }
    }
  }
  // A later source can still record a different setting or a movement. The
  // same proven fixed-floor assertion may not restore a superseded value.
  if (oldAssertions.size) for (const memory of memories) {
    const id = memory.id ?? memory.floorMemoryId;
    for (const item of memory.spatialFacts?.relations ?? []) {
      if (item.kind !== 'onFloor') continue;
      const key = repeatKey(item), known = oldAssertions.get(key);
      if (!known || byMemory.get(id)?.some(link => link.itemId === item.itemId)
        || options.deletedIds?.has(known.placeEntityId) || (item.referencePlaceEntityIds ?? []).some(placeId => options.deletedIds?.has(resolve(placeId)))) continue;
      const refs = (item.evidenceRefs ?? []).filter(ref => ref.quotedText && (!options.eligibleFloorIds || options.eligibleFloorIds.has(ref.floorId)));
      if (!refs.length) continue;
      for (const ref of refs) recordLink(id, { itemId: item.itemId, field: 'relations', sourceFloorId: ref.floorId, placeEntityId: known.placeEntityId },
        item, known.currentText, known.floorValue, true);
      const invalid = invalidItemsByMemory.get(id) ?? new Set();
      invalid.add(item.itemId);
      invalidItemsByMemory.set(id, invalid);
    }
  }
  return { byMemory, byFloor, projectPlaceLabel(entityId, text, respectManualName = true) {
    if (!text || respectManualName && Object.hasOwn(workspace?.placesByEntityId?.[entityId] ?? {}, 'name')) return text;
    const values = overwrittenFloors.get(entityId);
    if (!values?.length) return text;
    const ranges = floorTerms(text).filter(term => values.includes(term.value)).map(term => floorPhrase(text, term));
    return keptRanges(0, text.length, ranges).map(range => text.slice(range.start, range.end)).join('').trim() || '该地点';
  }, projectRecord(memory) {
    const invalid = invalidItemsByMemory.get(memory.id ?? memory.floorMemoryId);
    return invalid ? { ...memory, spatialFacts: { ...memory.spatialFacts, relations: memory.spatialFacts.relations.filter(item => !invalid.has(item.itemId)) } } : memory;
  } };
}

export function projectPlaceSummaryText(text, links) {
  if (!text || !links?.length) return text;
  return cleanedText(keptRanges(0, text.length, summaryRanges(text, links)).map(range => text.slice(range.start, range.end)).join(''));
}

export function projectPlaceMaterialText(linksByFloor, source, modelText, start = 0) {
  const links = linksByFloor?.get(source.floorId) ?? [];
  const type = source.sourceType ?? 'assistant';
  const removed = links.flatMap(({ reference, floorValue }) => {
    if ((reference.sourceType ?? 'assistant') !== type || (reference.sourceSnapshotIndex ?? null) !== (source.sourceSnapshotIndex ?? null)) return [];
    const range = occurrenceRange(modelText, reference.quotedText, reference.occurrence);
    if (!range) return [];
    if (floorValue) {
      const term = floorTerms(modelText.slice(range.start, range.end)).find(term => term.value === floorValue);
      if (term) return [floorPhrase(modelText, { start: range.start + term.start, end: range.start + term.end })];
    }
    return [range];
  });
  const length = source.length ?? (modelText.length - start);
  const ranges = keptRanges(start, start + length, removed);
  return { text: ranges.map(range => modelText.slice(range.start, range.end)).join('…'), ranges, changed: ranges.length !== 1 || ranges[0].start !== start || ranges[0].end !== start + length };
}

export function applyPlaceSnapshot(snapshot, workspace, {floorOrder=new Map(),memories=[],resolve=id=>id}={}) {
  workspace=workspace?.chatId===snapshot.chatId?workspace:null;
  const rows = workspace?.placesByEntityId ?? {};
  const base=effectiveFoundationFacts(workspace,memories);
  const parentLinks = projectPlaceParentLinks(memories, workspace, floorOrder, Infinity, Infinity,
    {resolve,baseIntents: (snapshot.containments ?? []).map(edge => ({ ...edge, seq: edge.sourceAssistantSeq ?? 0 })) });
  const places = snapshot.places.map(place => {
    const row = rows[place.entityId], result = { ...place, features: [...place.features], relations: [...place.relations], childEntityIds: [] };
    for(const fact of base.filter(fact=>fact.placeEntityId===place.entityId)){
      if(fact.kind==='place'&&['area','site','interior'].includes(fact.mapRole))result.mapRole=fact.mapRole;
      if(fact.kind==='place'&&[null,'city','country','scope'].includes(fact.mapLevel))result.mapLevel=fact.mapLevel;
      if(fact.kind==='place'&&own(fact,'facilities'))result.facilities=copy(fact.facilities);
      if(fact.kind==='place')for(const key of ['mapStyle','mapLayout','mapAssetId'])if(own(fact,key))result[key]=fact[key];
      if(fact.kind==='feature'&&fact.text)result.features.push({itemId:fact.itemId,text:fact.text,kind:'stable',source:fact.source});
      if(fact.kind==='relation'&&fact.text)result.relations.push({itemId:fact.itemId,text:fact.text,kind:'relative',referencePlaceEntityIds:[],source:fact.source});

    }
    if (own(row, 'name')) result.displayName = row.name || '未命名地点';
    const parent = parentLinks.get(place.entityId)?.parents;
    if (parent) result.parentEntityId = parent.size === 1 ? parent.keys().next().value : null;
    if (own(row, 'parentEntityId')) result.parentEntityId = row.parentEntityId?resolve(row.parentEntityId):null;
    if (own(row,'mapLevel'))result.mapLevel=row.mapLevel;
    result.manualMapRole=own(row,'mapRole')&&row.mapRole!==null;
    if(result.manualMapRole)result.mapRole=row.mapRole;
    if (own(row, 'description')) {
      result.manualDescription = true;
      if (row.description.trim()) result.features.unshift({ itemId: `manual-description-${place.entityId}`, text: row.description, kind: 'stable', manual: true });
    }
    if (own(row, 'relations')) result.relations.unshift(...row.relations.split(/\r?\n/u).map(text => text.trim()).filter(Boolean).map((text, index) => ({ itemId: `manual-relation-${place.entityId}-${index}`, text, kind: 'relative', referencePlaceEntityIds: [], manual: true })));
    return result;
  });
  const byId = new Map(places.map(place => [place.entityId, place]));
  for(const place of places)if(!byId.has(place.parentEntityId)||place.parentEntityId===place.entityId)place.parentEntityId=null;
  const cyclic=new Set();
  for(const place of places){
    const path=[],seen=new Set();let current=place;
    while(current?.parentEntityId){
      if(seen.has(current.entityId)){for(const id of path)cyclic.add(id);break;}
      seen.add(current.entityId);path.push(current.entityId);current=byId.get(current.parentEntityId);
    }
  }
  for(const id of cyclic)byId.get(id).parentEntityId=null;
  for (const place of places) if (place.parentEntityId) byId.get(place.parentEntityId).childEntityIds.push(place.entityId);
  for (const place of places) {
    let root = place;
    while (root.parentEntityId) root = byId.get(root.parentEntityId);
    const independent = ['city', 'country', 'scope'].includes(root.mapLevel);
    const manualRoot = own(rows[root.entityId], 'parentEntityId') && rows[root.entityId].parentEntityId === null;
    place.mapRootEntityId = root.childEntityIds.length || independent || manualRoot ? root.entityId : null;
  }
  const user = byId.get(snapshot.userPosition?.placeEntityId);
  return Object.freeze({ ...snapshot, ...(validQianchuangMapStyle(workspace?.mapStyle)?{mapStyle:workspace.mapStyle}:{}), places, mapRootIds: places.filter(place => !place.parentEntityId && place.mapRootEntityId === place.entityId).map(place => place.entityId),
    unassignedPlaceIds: places.filter(place => !place.mapRootEntityId).map(place => place.entityId),
    containments: places.filter(place => place.parentEntityId).map(place => ({ placeEntityId: place.entityId, parentEntityId: place.parentEntityId,...parentLinks.get(place.entityId)?.parents.get(place.parentEntityId),...(own(rows[place.entityId],'parentEntityId')?{manual:true}:{}) })),
    userPosition: snapshot.userPosition ? { ...snapshot.userPosition, placeEntityId: user?.entityId ?? null, mapRootEntityId: snapshot.userPosition.status==='leftUnknown'?null:user?.mapRootEntityId??null, isCurrent: Boolean(user?.mapRootEntityId && snapshot.userPosition.status === 'confirmed' && snapshot.userPosition.atSummarizedEnd === true) } : snapshot.userPosition });
}

export function withCreatedPlaces(entities = [], workspace) {
  const ids = new Set(entities.map(entity => entity.id));
  const added=[...manualPlaceFacts(workspace).flatMap(row=>row.createdEntity?[row.createdEntity]:[]),...(workspace?.foundation?.entities??[])];
  const libraryIds = new Set(added.map(entity => entity.id));
  const libraryIdentity = entity => ({ ...entity, firstSeenFloorId: null, lastSeenFloorId: null });
  return [...entities.map(entity=>libraryIds.has(entity.id)?libraryIdentity(entity):entity),
    ...added.filter(entity=>{if(ids.has(entity.id))return false;ids.add(entity.id);return true;}).map(libraryIdentity)];
}

export function applyPlaceDeletions(workspace, entityIds, {scope,entities=[],parents=[]}) {
  const data=copy(workspace),removed=new Set(entityIds),seeds=new Map(withCreatedPlaces(entities,data).map(entity=>[entity.id,entity]));
  for(const entityId of removed){
    data.deletionsByEntityId[entityId]=copy(scope);
    const seed=seeds.get(entityId);
    if(seed){
      const identity=copy(seed);delete identity.identityBrief;delete identity.identityBriefSource;
      identity.aliases=identity.aliases.map(alias=>({...alias,evidenceRefs:[],baselineClaimIds:[]}));
      data.placesByEntityId[entityId]={scopes:{},createdEntity:{...identity,firstSeenFloorId:null,lastSeenFloorId:null,mergeEvidenceRefs:[],baselineClaimIds:[]}};
    }else delete data.placesByEntityId[entityId];
  }
  if(data.foundation){
    data.foundation.facts=data.foundation.facts.filter(fact=>![fact.placeEntityId,fact.parentEntityId,...(fact.referencePlaceEntityIds??[])].some(id=>removed.has(id)));
    data.foundation.entities=data.foundation.entities.filter(entity=>!removed.has(entity.id));
  }
  for(const [childId,parentId]of parents)if(removed.has(parentId)&&!removed.has(childId)){
    const row=data.placesByEntityId[childId]??{scopes:{}};row.parentEntityId=null;row.scopes.parentEntityId=copy(scope);data.placesByEntityId[childId]=row;
  }
  for(const row of Object.values(data.placesByEntityId))if(removed.has(row.parentEntityId))row.parentEntityId=null;
  return data;
}

export function placeDeletionIdentityIds(workspace, source) {
  if (!workspace) return [];
  const visible = new Set((source.floors ?? []).map(floor => floor.id));
  return Object.entries(workspace.deletionsByEntityId ?? {}).filter(([entityId, scope]) => {
    for (const memory of (source.floorMemories ?? []).filter(memory => !memory.recordStatus || memory.recordStatus === 'active')) for (const item of [...(memory.locations ?? []), ...Object.values(memory.spatialFacts ?? {}).flatMap(value => Array.isArray(value) ? value : [])]) {
      if (![item.entityId, item.placeEntityId, item.parentEntityId, ...(item.referencePlaceEntityIds ?? [])].includes(entityId)) continue;
      const refs = item.evidenceRefs ?? [{ floorId: memory.floorId }];
      if (refs.some(ref => visible.has(ref.floorId) && !scope.coveredFloorIds.includes(ref.floorId))) return false;
    }
    return true;
  }).map(([id]) => id);
}
