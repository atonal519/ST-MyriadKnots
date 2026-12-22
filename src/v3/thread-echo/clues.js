import { exactSpans, paragraphExcerpt, paragraphFor } from '../story-source.js';
import { relationTokens } from '../recall-ranking.js';
import { segmentEchoText } from './text.js';

// A clue is a literal shared phrase with corroborating plot context. No object
// or entity record is inferred from the phrase, and the quote remains raw story.
const empty = new Set();
const topicTextCache = new WeakMap();
function plotText(row) {
  if (!topicTextCache.has(row)) topicTextCache.set(row,[row.evidence?.summary, ...(row.evidence?.matters ?? []).map(matter => matter.text),
    ...(row.evidence?.signals ?? []).filter(signal => signal.type !== 'identity').map(signal => signal.text)].filter(Boolean).join(' '));
  return topicTextCache.get(row);
}

function phrases(text, maxLength = 12, maxParts = 6) {
  const significant = new Map();
  const parts = segmentEchoText(text);
  for (const part of parts) {
    if (!significant.has(part.segment)) significant.set(part.segment, part.isWordLike
      && /^[\p{Script=Han}\p{Script=Latin}\p{N}]+$/u.test(part.segment) && relationTokens(part.segment, empty).size > 0);
  }
  const result = new Set();
  for (let start = 0; start < parts.length; start++) {
    let term = '';
    for (let end = start; end < parts.length && end < start + maxParts; end++) {
      const part = parts[end];
      if (!significant.get(part.segment) || end > start && part.index !== parts[start].index + term.length) break;
      term += part.segment;
      if (term.length > maxLength) break;
      if (term.length >= 2 && !/^\p{N}+$/u.test(term)) result.add(term);
    }
  }
  return result;
}

function plot(row) {
  const text = plotText(row);
  const headings = (row.evidence?.matters ?? []).map(matter => matter.title).filter(Boolean).join(' ');
  const focused = phrases(headings);
  const titles = new Set([...text.matchAll(/《[^《》\r\n]{2,40}》/gu)].map(match => match[0]));
  const objects = (row.evidence?.matters ?? []).map(matter => matter.object)
    .filter(value => typeof value === 'string' && value.length >= 2);
  return { text, terms: new Set([...focused,...phrases(text,8)]), focused, titles, objects };
}

function continuation(current, previous, term) {
  return (current.evidence?.matters ?? []).some(event => event.text?.includes(term) &&
    (previous.evidence?.matters ?? []).some(old => old.text?.includes(term) && event.previous?.includes(old.id)));
}

function independent(words, text) {
  const selected = [], spans = [];
  for (const word of words.sort((left, right) => right.length - left.length)) {
    const start = text.indexOf(word), end = start + word.length;
    if (spans.some(span => span.start < end && span.end > start)) continue;
    spans.push({start,end});
    selected.push(word);
  }
  return selected;
}

function nearRepeat(left, right) {
  const a = relationTokens(left,empty), b = relationTokens(right,empty);
  return [...a].filter(token=>b.has(token)).length >= Math.max(a.size,b.size) * .8;
}

export function* plotClueSteps(index, row, entityMentions) {
  const topic = plot(row);
  if (!topic.text || row.order < 3) return null;
  const history = new Map(), current = new Map();
  const isCurrent = document => {
    if (!current.has(document)) current.set(document,document.isCurrent?.() !== false);
    return current.get(document);
  };
  const commonContext = new Set();
  function* prior(term, limit = Infinity) {
    if (!history.has(term)) {
      const hits = yield* index.documentSearch(term, row.order, isCurrent, limit);
      if (hits.length >= limit) {
        commonContext.add(term);
        return hits;
      }
      history.set(term, hits);
    }
    return history.get(term);
  }
  const names = new Set([...entityMentions.map(mention => mention.term), ...(row.catalog ?? []).filter(entity=>entity.knownOrder<=row.order).flatMap(entity=>[entity.name,...(entity.labels ?? [])])].filter(name=>name.length>=2));
  const nameMatches = new Map();
  const commonName = term => {
    if (!nameMatches.has(term)) nameMatches.set(term,[...names].some(name => name.includes(term) || term.includes(name)));
    return nameMatches.get(term);
  };
  const contexts = new Map();
  const contextFor = paragraph => {
    if (!contexts.has(paragraph.start)) contexts.set(paragraph.start,[...phrases(paragraph.quote,8,3)]);
    return contexts.get(paragraph.start);
  };
  const count = index.documents.filter(document => document.order < row.order).length;
  const rarity = term => Math.log(1 + count / (1 + history.get(term).length));
  const segments = segmentEchoText(row.text);
  const starts = new Set(segments.map(part=>part.index));
  const ends = new Set(segments.map(part=>part.index+part.segment.length));
  const candidates = [];
  for (const term of new Set([...topic.titles, ...topic.objects, ...topic.terms])) {
    yield;
    if (!row.text.includes(term)) continue;
    const title = topic.titles.has(term), object = topic.objects.includes(term);
    const focused = topic.focused.has(term) || [...topic.focused].some(word => word.length >= 2 && term.includes(word));
    if (commonName(term) || !focused && !title && !object && term.length < 4) continue;
    const sources = yield* prior(term);
    if (!sources.some(document => row.order - document.order >= 3)) continue;
    if (!title && !object && sources.length > Math.max(2, count / 4)) continue;
    const spans = exactSpans(row.text,term).filter(span => starts.has(span.start) && ends.has(span.end));
    if (!spans.length) continue;
    const score = rarity(term) + Math.log2(term.length) / 2 + (title || object ? 4 : focused ? 2 : 0);
    candidates.push({ term, title, object, focused, sources, spans, score });
  }
  candidates.sort((left, right) => right.score - left.score);
  const options = [];
  const used = [];
  for (const candidate of candidates) {
    yield;
    const { term, title, object, focused, sources, spans } = candidate;
    // The strongest literal compound subsumes shorter fragments at the same location.
    if (used.some(other => other.term.includes(term) && other.sources.length === sources.length && other.sources.every((document,index) => sources[index] === document))) continue;
    used.push(candidate);
    if (used.length > 22 && !topic.focused.has(term) && !title && !object) continue;
    for (const span of spans.slice(0,3)) {
      const unitIndex = row.units.findIndex(unit => span.start >= unit.start && span.end <= unit.end);
      const paragraph = paragraphFor(row,unitIndex);
      if (!paragraph) continue;
      const objectContext = (row.evidence?.matters ?? []).some(matter => matter.object && paragraph.quote.includes(matter.object)
        && matter.text?.includes(term));
      const currentHeadings = (row.evidence?.matters ?? []).map(matter=>matter.title).filter(heading=>heading?.includes(term));
      const relativeStart = span.start - paragraph.start, relativeEnd = span.end - paragraph.start;
      const context = contextFor(paragraph).filter(word => !word.includes(term) && !term.includes(word) && !commonName(word)
        && (paragraph.quote.indexOf(word) + word.length < relativeStart || paragraph.quote.lastIndexOf(word) > relativeEnd));
      const commonLimit = Math.floor(Math.max(2,count / 3)) + 1;
      function* sharedContext(text) {
        const matching = [];
        for (const word of context) {
          if (!text.includes(word) || commonContext.has(word)) continue;
          if ((yield* prior(word, commonLimit)).length < commonLimit) matching.push(word);
        }
        return independent(matching,paragraph.quote);
      }
      const witnesses = [];
      for (const document of sources) {
        yield;
        const sameMatter = continuation(row,document,term);
        const oldTopic = plotText(document);
        const seen = new Set();
        for (const hit of exactSpans(document.text,term)) {
          const oldUnit = document.units.findIndex(unit => hit.start >= unit.start && hit.end <= unit.end);
          const old = paragraphFor(document,oldUnit);
          if (!old || seen.has(old.start)) continue;
          seen.add(old.start);
          const support = yield* sharedContext(old.quote);
          const topical = support.filter(word => topic.text.includes(word) || oldTopic.includes(word));
          const sharedTopic = support.filter(word => topic.text.includes(word) && oldTopic.includes(word));
          // Paragraphs may describe several unrelated acts. A short subject needs
          // at least one independently grounded detail in the actual mention sentences.
          const localSupport = support.filter(word => row.units[unitIndex].quote.includes(word)
            && document.units[oldUnit].quote.includes(word));
          const oldHeadings = (document.evidence?.matters ?? []).map(matter=>matter.title).filter(Boolean);
          const focusedContext = currentHeadings.length && oldHeadings.some(heading => heading.includes(term)
            || sharedTopic.some(word=>heading.includes(word) && currentHeadings.some(currentHeading=>currentHeading.includes(word))));
          const oldGrounded = oldTopic.includes(term);
          if (!title && !object && !objectContext && !sameMatter && !focusedContext
            && !(localSupport.length >= (term.length < 4 ? 2 : 1) && localSupport.some(word=>topical.includes(word)))) continue;
          const distinct = support.some(word => word.length >= 4);
          const strong = title && oldGrounded && topical.length >= 2 || sameMatter && topical.length >= 1
            || topic.focused.has(term) && !oldGrounded && support.length >= 3 && topical.length >= 1
            || focused && oldGrounded && sharedTopic.length >= 2
            || focused && term.length >= 4 && oldGrounded && sharedTopic.some(word => history.get(word).length <= sources.length)
            || oldGrounded && sharedTopic.length >= 3 && distinct;
          if (!strong) continue;
          const strength = topical.slice(0,4).reduce((sum,word) => sum + Math.log2(word.length) + rarity(word),0);
          const strongestContext = Math.max(0,...sharedTopic.map(rarity));
          const rank = strength + topical.length + sharedTopic.length + strongestContext * 2 + (sameMatter ? 1 : 0) + (oldGrounded ? 1 : 0);
          const units = document.units.filter(unit => unit.paragraph === document.units[oldUnit].paragraph);
          const supporting = units.map(unit => ({ unit, score: support.filter(word => unit.quote.includes(word)).reduce((sum,word) => sum + rarity(word),0) }))
            .sort((left,right) => right.score - left.score)[0]?.unit;
          witnesses.push({ hit: { document, ...hit, unitIndex:oldUnit, evidenceStart:supporting?.start,evidenceEnd:supporting?.end }, support, rank });
        }
      }
      const earlier = witnesses.filter(item => row.order - item.hit.document.order >= 3)
        .sort((left,right) => right.rank - left.rank || left.hit.document.order - right.hit.document.order);
      if (!earlier.length) continue;
      const first = earlier[0];
      // A recent repetition only suppresses the same contextual clue, not a distinct earlier witness.
      if (witnesses.some(item => row.order - item.hit.document.order < 3 &&
        (item.support.filter(word => first.support.includes(word)).length >= Math.max(2,first.support.length / 2) ||
          nearRepeat(paragraph.quote, paragraphFor(item.hit.document,item.hit.unitIndex).quote)))) continue;
      const reason = '旧剧情线索';
      options.push({ id:JSON.stringify([row.id,span.start,span.end]), ...span, term, kind:'clue', name:term, reason,
        priority: candidate.score * 2 + first.rank,
        anchoredSubject: Boolean(objectContext || title),
        sources:[first,...earlier.filter(item => item.hit.document.order < first.hit.document.order).slice(0,1)].map(({hit}) => ({
          ...paragraphExcerpt(hit), term, reason, id:JSON.stringify([row.id,row.fingerprint,span.start,hit.document.id,hit.document.fingerprint,hit.start]),
        })) });
    }
  }
  const complete = options.filter(option => !options.some(other => other.sources[0].sourceId === option.sources[0].sourceId
    && other.start <= option.start && other.end >= option.end && other.term.length > option.term.length));
  const chosen = complete.sort((left,right) => Number(right.anchoredSubject)-Number(left.anchoredSubject) || right.priority-left.priority || left.start-right.start)[0];
  if (!chosen) return null;
  const { anchoredSubject, ...link } = chosen;
  return link;
}
