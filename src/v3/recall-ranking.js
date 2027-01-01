import { ttDaily } from '../tt-daily.js';
import { cleanRecallLiteral, recallLower } from './recall-text.js';

const HAN_RUN = /[\p{Script=Han}]+/gu;
const LATIN_NUMBER_WORD = /[\p{Script=Latin}\p{N}_]+/gu;
// After NFKC, plain CJK ideographs and ASCII have the same boundaries
// under these two simpler expressions. Other scripts use the Unicode rules.
const SIMPLE_TEXT = /^[\x00-\x7f\u2000-\u206f\u3000-\u3004\u3008-\u301f\u3400-\u4dbf\u4e00-\u9fff]*$/u;
const SIMPLE_HAN = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
const SIMPLE_WORD = /[a-zA-Z0-9_]+/g;

export const BM25_DEFAULTS = Object.freeze({ k1: 1.2, b: 0.75 });

/**
 * Small deterministic tokenizer for recall ranking. Han text becomes overlapping
 * character bigrams; Latin words and numbers remain whole tokens.
 *
 * The standard BM25 formula and Han-bigram approach are informed by TriviumDB's
 * text index (Apache-2.0), src/index/text.rs at 406a948b44d535efae1ef755367b2ee074b9cc12.
 */
export function tokenizeRecallText(value) {
  const normalized = recallLower(String(value ?? '').normalize('NFKC'));
  const tokens = [];
  // Whole runs avoid match metadata. Iterate by code point so supplementary
  // Han characters stay intact, including a run of just one character.
  const simple = SIMPLE_TEXT.test(normalized);
  for (const run of normalized.match(simple ? SIMPLE_HAN : HAN_RUN) ?? []) {
    if (simple) {
      if (run.length === 1) tokens.push(run);
      for (let i = 1; i < run.length; i++) tokens.push(run.slice(i - 1, i + 1));
      continue;
    }
    let previous = '';
    for (const character of run) {
      if (previous) tokens.push(previous + character);
      previous = character;
    }
    if (previous === run) tokens.push(run);
  }
  for (const word of normalized.match(simple ? SIMPLE_WORD : LATIN_NUMBER_WORD) ?? []) tokens.push(word);
  return tokens;
}

const finiteWeight = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;

/**
 * 查询分支分别计分，再按有效分支权重合并；弱重合不放大为满分。
 */
export function rankRecallDocuments(options = {}) {
  return rankDocuments(options, tokenizeRecallText);
}

const queryTerms = text => [...new Set(tokenizeRecallText(text))];
const emptyTokens = Object.freeze([]);

// Owned by one selection. The optional change ranker also reuses exact
// text tokens between two corpora. Never cache scores or corpus statistics.
export function createRecallRanker(reuseTerms = ttDaily(), reuseChangeText = false) {
  if (!reuseTerms) return rankRecallDocuments;
  const queries = new Map(), entities = new Map();
  function terms(text) {
    if (queries.has(text)) return queries.get(text);
    const result = queryTerms(text);
    if (queries.size < 3 && typeof text === 'string' && text.length <= 8192) queries.set(text, result);
    return result;
  }
  const budget = 1024 * 1024;
  let used = 0;
  function entityTokens(text, limit = 1024, bytes = budget) {
    if (text == null || text === '') return emptyTokens;
    if (typeof text !== 'string' || text.length > 8192) return tokenizeRecallText(text);
    const hit = entities.get(text);
    if (hit) return hit;
    const tokens = tokenizeRecallText(text);
    if (entities.size >= limit || used >= bytes) return tokens;
    // UTF-16 payload plus an allowance per token. This is not a JS heap measurement.
    let size = text.length * 2 + 64;
    for (const token of tokens) size += token.length * 2 + 24;
    if (used + size > bytes) return tokens;
    entities.set(text, tokens);
    used += size;
    return tokens;
  }
  // Large change collections often contain thousands of unique sentences
  // but the same names on every floor. Leave room within the original cap.
  const longText = text => entityTokens(text, 128, budget / 4);
  const tokensFor = (field, count) => field === 'entity' ? entityTokens
    : reuseChangeText && field === 'text' ? (count >= 4096 ? longText : entityTokens) : tokenizeRecallText;
  const rank = (options, field) => rankDocuments(options, tokensFor(field), terms);
  rank.steps = (options, field) => rankSteps(options, tokensFor(field), terms, true);
  // The selector only consumes the normalized branch arrays. Keep the
  // public ranker and diagnostic scores intact for other callers.
  rank.branches = (options, field) => rankSteps(options, tokensFor(field, options?.documents?.length), terms, true, true,
    field === 'text' && options?.documents?.length >= (reuseChangeText ? 4096 : 512));
  return rank;
}

function rankDocuments(options, tokenize, terms = queryTerms) {
  return rankSteps(options, tokenize, terms, false).next().value;
}

// Slices share one corpus and one set of complete branch statistics.
// A boundary is a scheduling point only, never an independent BM25 query.
function* rankSteps({ documents = [], queries = [], k1 = BM25_DEFAULTS.k1, b = BM25_DEFAULTS.b } = {}, tokenize, terms, sliced, branchesOnly = false, direct = false) {
  const input = Array.isArray(documents) ? documents : [];
  if (!input.length) return branchesOnly ? new Map() : [];
  const safeK1 = Number.isFinite(Number(k1)) && Number(k1) >= 0 ? Number(k1) : BM25_DEFAULTS.k1;
  const safeB = Number.isFinite(Number(b)) ? Math.max(0, Math.min(1, Number(b))) : BM25_DEFAULTS.b;
  const activeQueries = (Array.isArray(queries) ? queries : []).map((query, index) => ({
    key: String(query?.key ?? index),
    weight: finiteWeight(query?.weight),
    terms: terms(query?.text),
  })).filter(query => query.weight > 0 && query.terms.length);
  const weightTotal = activeQueries.reduce((sum, query) => sum + query.weight, 0);
  // Query terms alone can contribute to a score. Keep their postings in
  // document order, but count every token (and empty document) in the mean.
  const postings = new Map();
  for (const query of activeQueries) for (const token of query.terms) postings.set(token, []);
  const scan = direct ? queryScanner(postings) : null;
  const corpus = [];
  let totalLength = 0;
  for (let index = 0; index < input.length; index++) {
    if (sliced && index % 64 === 0) yield;
    const document = input[index];
    const directLength = scan?.(document?.text, index);
    const tokens = directLength === undefined ? tokenize(document?.text) : null;
    const length = directLength ?? tokens.length;
    totalLength += length;
    corpus.push({ id: document?.id ?? index, index, length });
    if (!tokens) continue;
    for (const token of tokens) {
      const list = postings.get(token);
      if (!list) continue;
      // Interleave the document index and frequency without allocating an
      // object per token hit. The posting order is the original document order.
      addPosting(list, index);
    }
  }
  const averageLength = totalLength / corpus.length || 1;
  if (branchesOnly && (!activeQueries.length || weightTotal <= 0)) return new Map();
  if (!activeQueries.length || weightTotal <= 0) return corpus.map(document => ({ id: document.id, score: 0, branchScores: Object.freeze({}), branchRawScores: Object.freeze({}), branchMatchCounts: Object.freeze({}), documentLength: document.length }));

  const rawByBranch = new Map(), normalizedByBranch = new Map();
  const matchesByBranch = new Map();
  for (const query of activeQueries) {
    const matches = branchesOnly ? null : new Array(corpus.length).fill(0);
    const raw = new Array(corpus.length).fill(0);
    // Each document accumulates terms in exactly the original query order.
    let seen = 0, maximum = 0;
    for (const token of query.terms) {
      const list = postings.get(token);
      const df = list.length / 2;
      const idf = Math.log(1 + ((corpus.length - df + 0.5) / (df + 0.5)));
      for (let i = 0; i < list.length; i += 2) {
        const index = list[i], frequency = list[i + 1];
        if (sliced && ++seen % 1024 === 0) yield;
        if (matches) matches[index]++;
        const denominator = frequency + safeK1 * (1 - safeB + safeB * (corpus[index].length / averageLength));
        raw[index] += idf * ((frequency * (safeK1 + 1)) / denominator);
        maximum = Math.max(maximum, raw[index]);
      }
    }
    if (!branchesOnly) rawByBranch.set(query.key, raw);
    // Do not promote a corpus-wide, low-IDF overlap to a perfect branch hit.
    // Strong branches are normalized to their best document; weak branches keep
    // their absolute BM25 magnitude so generic words cannot be amplified to 1.
    const divisor = Math.max(1, maximum);
    normalizedByBranch.set(query.key, raw.map(score => score / divisor));
    if (matches) matchesByBranch.set(query.key, matches);
  }
  if (branchesOnly) return normalizedByBranch;

  const result = [];
  for (const document of corpus) {
    const index = document.index;
    if (sliced && index % 256 === 0) yield;
    const branchScores = {}, branchRawScores = {}, branchMatchCounts = {};
    let score = 0;
    for (const query of activeQueries) {
      const normalized = normalizedByBranch.get(query.key)[index];
      branchScores[query.key] = normalized;
      branchRawScores[query.key] = rawByBranch.get(query.key)[index];
      branchMatchCounts[query.key] = matchesByBranch.get(query.key)[index];
      score += normalized * (query.weight / weightTotal);
    }
    result.push({ id: document.id, score, branchScores: Object.freeze(branchScores), branchRawScores: Object.freeze(branchRawScores), branchMatchCounts: Object.freeze(branchMatchCounts), documentLength: document.length });
  }
  return result;
}

function addPosting(list, index) {
  const end = list.length;
  if (end && list[end - 2] === index) list[end - 1]++;
  else list.push(index, 1);
}

// A long TT text corpus is usually unique. Count all terms, but only keep
// occurrences of query terms. BMP Han pairs have an exact two-code-unit key.
// Supplementary input (including compatibility forms) uses the regular tokenizer.
function queryScanner(postings) {
  const pairs = new Map();
  for (const [term, list] of postings) {
    if (term.length === 2 && /^\p{Script=Han}{2}$/u.test(term))
      pairs.set(term.charCodeAt(0) * 65536 + term.charCodeAt(1), list);
  }
  return (text, index) => {
    if (typeof text !== 'string') return;
    const normalized = recallLower(text.normalize('NFKC'));
    if (/[\ud800-\udbff]/.test(normalized)) return;
    let length = 0;
    const simple = SIMPLE_TEXT.test(normalized);
    for (const run of normalized.match(simple ? SIMPLE_HAN : HAN_RUN) ?? []) {
      if (run.length === 1) {
        length++;
        const list = postings.get(run);
        if (list) addPosting(list, index);
      } else {
        length += run.length - 1;
        for (let i = 1; i < run.length; i++) {
          const list = pairs.get(run.charCodeAt(i - 1) * 65536 + run.charCodeAt(i));
          if (list) addPosting(list, index);
        }
      }
    }
    for (const word of normalized.match(simple ? SIMPLE_WORD : LATIN_NUMBER_WORD) ?? []) {
      length++;
      const list = postings.get(word);
      if (list) addPosting(list, index);
    }
    return length;
  };
}

const RELATION_STOP_WORDS = Object.freeze([
  '当时', '后来', '之后', '此后', '随后', '如今', '现在', '已经', '仍然', '继续', '最后', '发生', '事情', '情况', '对方', '处理', '很多', '他们', '她们', '众人',
]);
const RELATION_STOP_TOKENS = new Set([...RELATION_STOP_WORDS, '的', '了', '很', '并', '与', '和', '又', '也', '都', '他', '她']);
const RELATION_STOP_PATTERN = new RegExp(`(?:${RELATION_STOP_WORDS.join('|')})`, 'gu');

function relationWords(value) {
  const withoutNarrativeGlue = cleanRecallLiteral(String(value ?? '').normalize('NFKC'), 12000).replace(RELATION_STOP_PATTERN, ' ');
  return tokenizeRecallText(withoutNarrativeGlue);
}

export function relationTokens(value, entityTokenSet) {
  const result = new Set();
  for (const token of relationWords(value)) {
    if (!entityTokenSet.has(token) && !RELATION_STOP_TOKENS.has(token)) result.add(token);
  }
  return result;
}

// The query went through relationTokens with the same names and stop words.
// A hit therefore survives both filters. No set of candidate terms is needed.
export function matchesRelationTerms(value, filteredQuery) {
  return filteredQuery.size > 0 && relationWords(value).some(token => filteredQuery.has(token));
}
