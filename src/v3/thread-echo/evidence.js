import { segmentEchoText } from './text.js';
import { rankRecallDocuments, relationTokens, tokenizeRecallText } from '../recall-ranking.js';
import { hasManualSummary } from '../memory-snapshot.js';
import { manualFactLookup } from '../fact-provenance.js';
import { qianshiDeletedEvents } from '../qianshi-domain.js';
import { deriveCseTimeline, projectCseDeltasForSources } from '../cse-engine.js';
import { isIdentityDeleted, projectFloorMemoryIdentityReferences, resolveIdentityEntityId } from '../entity-identity.js';
import { projectHistoricalRecallReceipt } from '../recall-receipt.js';
import { precedingStoryMessageIndex } from '../foundation-domain.js';
import { createEffectiveMemoryView } from '../effective-memory.js';
import { paragraphFor, exactSpans } from '../story-source.js';

// Read-only witnesses derived from the current root's existing records. Only raw dialogue/story is returned to the reader.
export function evidenceProjection(first, activeMemories, entities, eligible, identityProjection) {
  const resolve = id => resolveIdentityEntityId(id, identityProjection);
  const manual = manualFactLookup(first);
  const eligibleIds = new Set(eligible.keys());
  const orderById = new Map(first.floors.map(floor => [floor.id, floor.assistantSeq]));
  const memoryByFloor = new Map(activeMemories.map(memory => [memory.floorId, memory]));
  const effective = createEffectiveMemoryView(activeMemories, identityProjection.placeWorkspace, { entities, resolve });
  const deleted = new Set(qianshiDeletedEvents({ ...first, floorMemories: activeMemories }).map(event => event.eventId));
  const changes = new Map(deriveCseTimeline(projectCseDeltasForSources({ floors: first.floors, stateDeltas: first.stateDeltas, confirmedFloorIds: eligibleIds })).map(delta => [delta.floorId, delta.changes]));
  const validIds = ids => [...new Set(ids.map(resolve).filter(id => id && !isIdentityDeleted(id, identityProjection)))];
  const identitySources = new Map();
  for (const entity of entities) {
    const identity = entity.identityBriefSource;
    if (!identity || !eligibleIds.has(identity.sourceFloorId) || isIdentityDeleted(entity.id, identityProjection)) continue;
    for (const fact of identity.facts ?? []) for (const ref of fact.evidence ?? []) {
      if (ref.kind !== 'story' || (ref.sourceType ?? 'assistant') !== 'assistant' || !['explicit', 'witnessed'].includes(ref.evidenceMode ?? 'explicit') || !eligibleIds.has(ref.floorId)) continue;
      if (orderById.get(ref.floorId) > orderById.get(identity.sourceFloorId)) continue;
      const source = { type: 'identity', ids: validIds([entity.id]), text: fact.text, quote: ref.quotedText, occurrence: ref.occurrence ?? 1, availableAt: orderById.get(identity.sourceFloorId) };
      const list = identitySources.get(ref.floorId) ?? [];
      list.push(source); identitySources.set(ref.floorId, list);
    }
  }
  function forFloor(id, memory) {
    const original = memoryByFloor.get(id);
    if (!memory || !original) return { signals: [], matters: [] };
    const revisedSummary = hasManualSummary(original);
    const projected = projectFloorMemoryIdentityReferences(memory, identityProjection, { includeSpatial: false });
    const placeChanged = effective.byMemory?.has(memory.id);
    const signals = [];
    for (const anchor of projected.exactAnchors ?? []) if ((!anchor.sourceFloorId || anchor.sourceFloorId === id) && (anchor.sourceType ?? 'assistant') === 'assistant') {
      signals.push({ type: 'anchor', ids: validIds([anchor.speakerEntityId]), text: anchor.whyPreserve, quote: anchor.exactText, occurrence: anchor.occurrence ?? 1 });
    }
    for (const item of projected.commitments ?? []) {
      const oldItem = original.commitments.find(record => record.itemId === item.itemId);
      if (!oldItem || manual(original, oldItem).length) continue;
      const anchor = projected.exactAnchors?.find(anchor => anchor.anchorId === item.exactAnchorId && (anchor.sourceType ?? 'assistant') === 'assistant');
      if (revisedSummary && !anchor) continue;
      signals.push({ type: 'commitment', ids: validIds([item.speakerEntityId, ...(item.targetEntityIds ?? [])]), text: item.content,
        ...(anchor ? { quote: anchor.exactText, occurrence: anchor.occurrence ?? 1 } : {}) });
    }
    for (const subject of revisedSummary ? [] : changes.get(id) ?? []) for (const item of subject.items ?? []) {
      const state = item.after;
      if (!state || state.origin !== 'floor' || state.sourceFloorId !== id || !['expressed','observable','shared'].includes(state.visibility) || item.category === 'core') continue;
      signals.push({ type: 'change', ids: validIds([subject.subjectEntityId, state.towardEntityId]), text: state.text });
    }
    const matters = (original.qianshiDelta?.events ?? []).filter(event => event.sourceFloorId === id && !deleted.has(event.id) && !event.deleted)
      .map(event => ({ id: event.id, matterId: event.matterId, previous: event.continuesFromEventIds ?? [], title: event.title, text: [event.title, event.description].filter(Boolean).join(' '), object: event.object }));
    return { signals: [...signals, ...(identitySources.get(id) ?? [])], matters, placeChanged, summary: effective.projectSummary(memory) };
  }
  return forFloor;
}

export async function receiptSources(chat, index, chatId) {
  const preceding = precedingStoryMessageIndex(chat, index);
  if (preceding < 0 || !chat[preceding]?.is_user) return [];
  const receipt = await projectHistoricalRecallReceipt(chat[preceding], { chatId, userMessageIndex: preceding });
  if (!receipt || receipt.legacyReadOnly || receipt.status !== 'ready') return [];
  return (receipt.selectedFloors ?? []).map(floor => floor.floorId).filter(Boolean);
}

// Tokenize each distinct source string once per comparison; existing relation filtering removes narrative glue.
const wordsByIndex = new WeakMap();
function significantWords(index, text, names, excluded) {
  if (!wordsByIndex.has(index)) wordsByIndex.set(index, new Map());
  const rawWords = wordsByIndex.get(index);
  if (!rawWords.has(text)) rawWords.set(text, [...segmentEchoText(text)].filter(item => item.isWordLike && item.segment.length >= 2 && relationTokens(item.segment, new Set()).size)
    .map(item => ({ word: item.segment, tokens: tokenizeRecallText(item.segment) })));
  return new Set(rawWords.get(text).filter(item => !names.has(item.word) && item.tokens.some(token => !excluded.has(token))).map(item => item.word));
}
const shared = (left, right) => [...left].filter(word => right.has(word));
const anchored = (signal, text) => signal.quote && exactSpans(text, signal.quote)[(signal.occurrence ?? 1) - 1];

export function* chooseEvidence(index, row, candidate, matches) {
  const current = paragraphFor(row, row.units.findIndex(unit => candidate.start >= unit.start && candidate.end <= unit.end));
  if (!current || candidate.kind === 'place' && row.evidence?.placeChanged) return [];
  const names = new Set([candidate.term, candidate.name]);
  for (const entity of row.entities ?? []) if (entity.supported) for (const label of entity.labels ?? []) names.add(label);
  const excluded = new Set([...names].flatMap(tokenizeRecallText));
  const wordCache = new Map();
  const words = text => {
    if (!wordCache.has(text)) wordCache.set(text, significantWords(index, text, names, excluded));
    return wordCache.get(text);
  };
  const queryWords = words(current.quote);
  // Current saved memory describes the plot; incidental body actions do not acquire relevance merely by recurring verbatim.
  const topic = [row.evidence?.summary, ...(row.evidence?.matters ?? []).map(matter => matter.title),
    ...(row.evidence?.signals ?? []).filter(signal => signal.type !== 'identity').map(signal => signal.text)].filter(Boolean).join(' ');
  const topicalWords = words(topic);
  const topical = word => !topicalWords.size || topicalWords.has(word);
  const query = [...relationTokens(current.quote, excluded)].join(' ');
  const options = new Map();
  const historicalOrders = [...new Set(matches.map(hit => hit.document.order))];
  const selectedFloors = new Set(row.evidence?.selectedFloors ?? []);
  // For a previously selected floor, permit an uncommon literal multiword phrase to serve as a second kind of corroboration.
  const phrases = [...segmentEchoText(current.quote)].flatMap((part, position, parts) => {
    const next = parts[position + 1];
    if (!part.isWordLike || !next?.isWordLike || part.segment.length < 2 || next.segment.length < 2
      || !queryWords.has(part.segment) || !queryWords.has(next.segment) || !(topical(part.segment) || topical(next.segment))) return [];
    return [part.segment + next.segment];
  });
  // Han segmentation can split a proper compound at punctuation or a Latin name; use literal four-character spans confirmed by both saved summaries.
  const summaryPhrases = [...new Set([...current.quote.matchAll(/[\p{Script=Han}]{4,}/gu)].flatMap(match =>
    Array.from({ length: match[0].length - 3 }, (_, offset) => match[0].slice(offset, offset + 4))))]
    .filter(phrase => row.evidence?.summary?.includes(phrase) && ![...names].some(name => name.includes(phrase)));
  for (const hit of matches) {
    yield;
    const document = hit.document;
    if (document.evidence?.placeChanged && candidate.kind === 'place') continue;
    const paragraph = paragraphFor(document, hit.unitIndex);
    if (!paragraph) continue;
    const key = `${document.id}:${paragraph.start}`;
    if (options.has(key)) continue;
    const oldWords = words(paragraph.quote);
    const overlap = shared(queryWords, oldWords);
    // Evidence signals may refer to a whole floor. Only a raw quote or an actual overlap with this paragraph can tie them to it.
    const relevant = (document.evidence?.signals ?? []).filter(signal => {
      if (signal.availableAt && signal.availableAt > row.order) return false;
      if (candidate.kind === 'person' && signal.ids.length && !signal.ids.includes(candidate.entityId)) return false;
      if (signal.type === 'identity' && !signal.ids.includes(candidate.entityId)) return false;
      if (signal.quote) {
        const occurrence = anchored(signal, document.text);
        return occurrence && occurrence.start >= paragraph.start && occurrence.end <= paragraph.end;
      }
      return shared(oldWords, words(signal.text ?? '')).length >= 2;
    });
    const continuation = (row.evidence?.matters ?? []).map(currentMatter => {
      const currentMatterWords = words(currentMatter.text);
      return (document.evidence?.matters ?? []).find(oldMatter => {
        const direct = currentMatter.previous.includes(oldMatter.id);
        const same = currentMatter.matterId && currentMatter.matterId === oldMatter.matterId;
        if (!direct && !same) return false;
        const oldMatterWords = words(oldMatter.text);
        const common = overlap.filter(word => currentMatterWords.has(word) && oldMatterWords.has(word));
        return direct ? common.length >= 1 || shared(queryWords, currentMatterWords).length >= 2 && shared(oldWords, oldMatterWords).length >= 2 : common.length >= 2;
      });
    }).find(Boolean);
    const identity = relevant.find(signal => signal.type === 'identity' && shared(oldWords, words(signal.text)).length
      && !historicalOrders.some((order, position) => position > 0 && order > document.order && order >= signal.availableAt && order - historicalOrders[position - 1] >= 6));
    const matchedSignal = relevant.find(signal => {
      if (signal.type === 'identity' || candidate.kind !== 'person' && !signal.quote) return false;
      const matched = overlap.filter(word => words(signal.quote ?? signal.text).has(word));
      return matched.length >= 2 && matched.some(topical);
    });

    // A named identity witness is independently useful. Other choices need common plot context as well as a saved story witness.
    const objectEvent = candidate.kind === 'object' && (document.evidence?.matters ?? []).find(event =>
      (event.object?.includes(candidate.term) || event.text.includes(candidate.term)) && shared(oldWords, words(event.text)).length >= 2);
    const uniqueEarlierPhrase = phrase => new Set(index.history(phrase, row.order).map(hit => hit.document.id)).size === 1;
    const anchoredPhrase = selectedFloors.has(document.id) && (phrases.find(phrase => paragraph.quote.includes(phrase) && uniqueEarlierPhrase(phrase))
      || summaryPhrases.find(phrase => paragraph.quote.includes(phrase) && document.evidence?.summary?.includes(phrase) && uniqueEarlierPhrase(phrase)));
    if (candidate.kind !== 'object' && !identity && !anchoredPhrase && !(overlap.length >= 2 && (continuation || matchedSignal))) continue;
    const reason = continuation ? '事项续线' : matchedSignal ? matchedSignal.type === 'anchor' ? '关键原文' : matchedSignal.type === 'commitment' ? '承诺或约定' : '人物变化' : identity ? '身份出处' : anchoredPhrase ? '当轮选中原文与独特短语' : objectEvent ? '物品相关旧事' : '重复特征短语及附近线索';
    const signal = continuation ?? matchedSignal ?? identity ?? objectEvent ?? (anchoredPhrase ? { text: anchoredPhrase, quote: anchoredPhrase } : null);
    const witness = signal?.quote && anchored(signal, document.text);
    const supportWords = words(signal?.text ?? current.quote);
    const units = document.units.filter(unit => unit.paragraph === document.units[hit.unitIndex].paragraph);
    const support = signal ? units.map(unit => ({ unit, score: shared(supportWords, words(unit.quote)).length + shared(queryWords, words(unit.quote)).length }))
      .sort((a,b) => b.score - a.score)[0]?.unit : units.find(unit => unit.start > document.units[hit.unitIndex].start);
    options.set(key, { hit: { ...hit, evidenceStart: witness?.start ?? support?.start, evidenceEnd: witness?.end ?? support?.end }, paragraph, overlap, identity, continuation, objectEvent, reason });
  }
  const rows = [...options.values()];
  if (!rows.length) return [];
  const topicalQuery = candidate.kind === 'object' ? '' : [...queryWords].filter(word => topicalWords.has(word)).join(' ');
  const rankings = rankRecallDocuments({ documents: rows.map((item, id) => ({ id, text: [...relationTokens(item.paragraph.quote, excluded)].join(' ') })), queries: [{ key: 'context', text: query, weight: 1 }, { key: 'topic', text: topicalQuery, weight: 2 }] });
  return rankings.map(({ id, score }) => ({ ...rows[id], score: score + (rows[id].identity ? .5 : 0) + (rows[id].continuation ? 1 : 0) + (rows[id].objectEvent ? 1 : 0) + (row.evidence?.selectedFloors?.includes(rows[id].hit.document.id) ? .25 : 0), distance: row.order - rows[id].hit.document.order }))
    .sort((left, right) => right.score - left.score || right.overlap.length - left.overlap.length || left.distance - right.distance);
}
