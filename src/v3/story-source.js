import { selectAssistantMessage, isAssistantMessage } from './foundation-domain.js';
import { inspectMessageFloorAnchor } from './message-floor-anchor.js';
import { isMemoryExcludedFloor, isMemoryExcludedMessage } from './memory-exclusion.js';
import { memoryCoverageHostBindings } from './memory-coverage.js';
import { migrationPartition } from './migration-prefix.js';
import { selectRecallMemories } from './memory-snapshot.js';
import { collectFloorMemoryEntityIds, memorySourceFloorIds } from './memory-schema.js';
import { buildEntityIdentityDirectory, resolveIdentityEntityId } from './entity-identity.js';
import { sanitizeMemoryContent } from '../memory-content-sanitizer.js';

// Shared, read-only source lookup. It knows spans and provenance, never echo policy.
export const sourceOrder = (left, right) => left.order - right.order;

export function sourceUnits(text) {
  const units = [];
  const pattern = /[^。！？!?；;\r\n]+(?:[。！？!?；;]+[”’」』】）"']*)?|[。！？!?；;]+/gu;
  let paragraph = -1, previousEnd = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index + (match[0].match(/^\s*/u)?.[0].length ?? 0);
    const quote = match[0].trim();
    if (!quote) continue;
    if (paragraph === -1 || text.slice(previousEnd, start).includes('\n')) paragraph++;
    units.push({ start, end: start + quote.length, quote, paragraph });
    previousEnd = match.index + match[0].length;
  }
  return units;
}

export function exactSpans(text, term) {
  if (!term) return [];
  const spans = [];
  for (let start = text.indexOf(term); start !== -1; start = text.indexOf(term, start + term.length)) {
    const end = start + term.length;
    // A Latin name must not be embedded in another Latin word.
    if (/^[\p{Script=Latin}\d]/u.test(term) && /[\p{Script=Latin}\d]/u.test(text[start - 1] ?? '')) continue;
    if (/[\p{Script=Latin}\d]$/u.test(term) && /[\p{Script=Latin}\d]/u.test(text[end] ?? '')) continue;
    spans.push({ start, end });
  }
  return spans;
}

export function createSourceIndex(rows) {
  const byId = new Map(), byOrder = new Set(), byBody = new Map();
  const documents = [], entityRows = new Map();
  for (const row of [...rows].sort(sourceOrder)) {
    if (row.excluded || row.unavailable || !row.id || !Number.isSafeInteger(row.order) || !row.text?.trim()) continue;
    if (byId.has(row.id) || byOrder.has(row.order)) throw Error('来源身份或顺序重复');
    const duplicateOf = byBody.get(row.text) ?? null;
    let units;
    const document = Object.create(row, { units: { get: () => units ??= sourceUnits(row.text) }, duplicateOf: { value: duplicateOf } });
    byId.set(row.id, document); byOrder.add(row.order);
    if (!duplicateOf) byBody.set(row.text, document.id);
    documents.push(document);
    if (!duplicateOf) for (const id of row.supportedIds ?? []) {
      if (!entityRows.has(id)) entityRows.set(id, []);
      entityRows.get(id).push(document);
    }
  }
  const postings = new Map();
  function history(term, beforeOrder) {
    if (!postings.has(term)) {
      if (postings.size >= 64) postings.delete(postings.keys().next().value);
      postings.set(term, { hits: [], next: 0 });
    }
    const posting = postings.get(term);
    while (posting.next < documents.length && documents[posting.next].order < beforeOrder) {
      const document = documents[posting.next++];
      if (document.duplicateOf) continue;
      for (const span of exactSpans(document.text, term)) {
        const unitIndex = document.units.findIndex(unit => span.start >= unit.start && span.end <= unit.end);
        if (unitIndex >= 0) posting.hits.push({ document, ...span, unitIndex });
      }
    }
    return posting.hits.filter(hit => hit.document.order < beforeOrder && hit.document.isCurrent?.() !== false);
  }
  // Literal queries scan the requested prefix without keeping a full-text token
  // index. The caller can reuse results within a selection; only hits are verified.
  function* documentSearch(term, beforeOrder, isCurrent = document => document.isCurrent?.() !== false, limit = Infinity) {
    const matches = [];
    if (!term) return matches;
    for (let i = 0; i < documents.length; i++) {
      const document = documents[i];
      if (document.order >= beforeOrder) break;
      if (i % 256 === 0) yield;
      if (!document.duplicateOf && document.text.includes(term) && isCurrent(document)) {
        matches.push(document);
        if (matches.length >= limit) break;
      }
    }
    return matches;
  }
  function* documentsForEntity(id, beforeOrder) {
    const rows = entityRows.get(id) ?? [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.order < beforeOrder && row.isCurrent?.() !== false) yield row;
    }
  }
  return { documents, byId, history, documentSearch, documentsForEntity };
}

export function paragraphFor(document, unitIndex) {
  const unit = document.units[unitIndex];
  if (!unit) return null;
  const paragraph = document.units.filter(item => item.paragraph === unit.paragraph);
  const start = paragraph[0].start, end = paragraph.at(-1).end;
  return { start, end, quote: document.text.slice(start, end) };
}

export function paragraphExcerpt(hit) {
  const { document, unitIndex } = hit;
  const unit = document.units[unitIndex];
  let first = unitIndex, last = unitIndex;
  if (Number.isSafeInteger(hit.evidenceStart) && Number.isSafeInteger(hit.evidenceEnd)) {
    const supporting = document.units.map((item,index) => ({ item,index })).filter(({ item }) => item.paragraph === unit.paragraph && item.start < hit.evidenceEnd && item.end > hit.evidenceStart);
    if (supporting.length) {
      first = Math.min(first, supporting[0].index);
      last = Math.max(last, supporting.at(-1).index);
    }
  }
  // Complete a short sentence with its immediate context, or finish a quoted turn in the same paragraph.
  if (document.units[last].end - document.units[first].start < 40 && document.units[last + 1]?.paragraph === unit.paragraph) last++;
  const inside = () => document.text.slice(document.units[first].start, document.units[last].end);
  while (document.units[last + 1]?.paragraph === unit.paragraph && (inside().match(/“/gu)?.length ?? 0) > (inside().match(/”/gu)?.length ?? 0)) last++;
  const start = document.units[first].start, end = document.units[last].end;
  return { sourceId: document.id, sourceOrder: document.order, floor: document.floor, ...(document.archived ? { archived:true } : {}), start, end, quote: document.text.slice(start,end),
    before: document.units[first - 1]?.quote ?? '', after: document.units[last + 1]?.quote ?? '' };
}

// The host locator index is shared by floor notes and recall cards. A repeated marker is ambiguous.
export function indexStoryMarkers(chat, chatId, accepts = isAssistantMessage) {
  const markerIndices = new Map(), duplicateMarkerFloorIds = new Set();
  for (let index = 0; index < chat.length; index++) {
    if (!accepts(chat[index], index)) continue;
    const marker = inspectMessageFloorAnchor(chat[index], chatId);
    if (marker.status !== 'valid') continue;
    const id = marker.anchor.floorId;
    if (markerIndices.has(id)) { markerIndices.delete(id); duplicateMarkerFloorIds.add(id); }
    else if (!duplicateMarkerFloorIds.has(id)) markerIndices.set(id,index);
  }
  return { markerIndices, duplicateMarkerFloorIds };
}

const coverageKeys = new WeakMap();
export function storyCoverageKey(coverage) {
  if (!coverage || typeof coverage !== 'object') return null;
  if (coverageKeys.has(coverage)) return coverageKeys.get(coverage);
  const bindings = memoryCoverageHostBindings(coverage);
  if (!bindings) return null;
  const key = JSON.stringify([...bindings.candidateByFloorId].map(([id, host]) => [id,
    host.hostLocator.messageIndex, host.hostLocator.swipeId, host.hostLocator.selectedSwipeIndex,
    host.rawFingerprint, host.canonicalFingerprint, host.memoryExcluded]).sort((a,b)=>a[0].localeCompare(b[0])));
  coverageKeys.set(coverage,key);
  return key;
}

const verifiedBodies = new WeakMap();
// One read-time source view over the already-loaded graph and host coverage. No storage or model reads.
export function createStorySources({ reachable, coverage, identityProjection, chat, sanitizerOptions = {} }) {
  const bindings = memoryCoverageHostBindings(coverage);
  const chatId = reachable?.root?.chatId;
  if (!chatId || !bindings || !Array.isArray(chat)) return null;
  const partition = migrationPartition(reachable);
  const sanitizerKey = JSON.stringify(sanitizerOptions);
  const { markerIndices, duplicateMarkerFloorIds } = indexStoryMarkers(chat,chatId);
  const eligible = new Map();
  const byMessageIndex = new Map();
  const order = new Map(reachable.floors.map(floor => [floor.id,floor.assistantSeq]));
  for (const floor of reachable.floors) {
    const host = bindings.candidateByFloorId.get(floor.id);
    const archived = partition.isFrozenFloor(floor.id);
    if (!host || duplicateMarkerFloorIds.has(floor.id)) continue;
    const locator = host.hostLocator;
    const sourceFloor = { ...floor, hostLocator: locator };
    if (isMemoryExcludedFloor(sourceFloor,chat,reachable.checkpoint,{frozen:archived})) continue;
    if (!archived && floor.content.canonicalFingerprint !== host.canonicalFingerprint && floor.content.rawFingerprint !== host.rawFingerprint) continue;
    if (!archived && markerIndices.has(floor.id) && markerIndices.get(floor.id) !== locator.messageIndex) continue;
    eligible.set(floor.id,{host,archived});
    if (!archived) byMessageIndex.set(locator.messageIndex,floor.id);
  }
  const memories = selectRecallMemories(reachable).activeMemories.filter(memory => memorySourceFloorIds(memory).every(id => eligible.has(id)));
  const byMemoryFloor = new Map();
  for (const memory of memories) {
    const member = memorySourceFloorIds(memory).reduce((latest,id)=>order.get(id)>order.get(latest)?id:latest,memory.floorId);
    byMemoryFloor.set(member,memory);
  }
  const entityRecordsById = new Map(reachable.entities.map(entity=>[entity.id,entity]));
  const directory = buildEntityIdentityDirectory({entities:reachable.entities,identityProjection,includeMemberEntityIds:true});
  const catalog = directory.filter(entity => ['person','place'].includes(entity.entityType)).map(entry => ({ id:entry.entityId, kind:entry.entityType, name:entry.displayName,labels:entry.labels,nameKind:entry.nameKind,
    knownOrder: Math.min(...(entry.memberEntityIds??[entry.entityId]).map(id => order.get(entityRecordsById.get(id)?.firstSeenFloorId) ?? 0)) }));
  const catalogById = new Map(catalog.map(entity => [entity.id,entity]));
  const rows = [];
  for (const floor of reachable.floors) {
    const binding = eligible.get(floor.id);
    if (!binding) continue;
    const { host, archived } = binding, locator = host.hostLocator;
    const memory = byMemoryFloor.get(floor.id) ?? null;
    const supportedIds = new Set(memory ? [...collectFloorMemoryEntityIds(memory,{includeReviewCandidates:false})].map(id=>resolveIdentityEntityId(id,identityProjection)) : []);
    // The model-facing canonical body is still the quote authority. Check the current selected swipe lazily, once per raw body.
    const isCurrent = () => {
      if (archived) return true;
      const message = chat[locator.messageIndex];
      if (isMemoryExcludedMessage(message)) return false;
      const marker = inspectMessageFloorAnchor(message,chatId), selected = selectAssistantMessage(message);
      if (!selected || !['none','valid'].includes(marker.status) || marker.status==='valid' && marker.anchor.floorId!==floor.id
        || selected.swipeId!==locator.swipeId || selected.selectedSwipeIndex!==locator.selectedSwipeIndex) return false;
      let verified = verifiedBodies.get(message);
      if (!verified || verified.raw !== selected.rawContent || verified.sanitizerKey !== sanitizerKey) {
        verified = { raw:selected.rawContent, sanitizerKey, canonical:sanitizeMemoryContent(selected.rawContent,sanitizerOptions) };
        verifiedBodies.set(message,verified);
      }
      return verified.canonical === host.canonicalContent;
    };
    rows.push({id:floor.id,order:floor.assistantSeq,floor:locator.messageIndex,archived,text:floor.content.canonicalContent,fingerprint:floor.content.canonicalFingerprint,
      memory, supportedIds, catalog, entities:[...supportedIds].map(id=>catalogById.get(id)).filter(entry=>entry&&entry.knownOrder<=floor.assistantSeq).map(entry=>({...entry,supported:true})),isCurrent});
  }
  return {rows, byMessageIndex, reachable, identityProjection, eligible, memories, entityRecords:reachable.entities};
}
