import { recallLower } from './recall-text.js';

// Match references against the effective identity directory; learned aliases overridden
// by an editor are absent from aliases. Names remain separate from lexical ranking.
const normalize = value => recallLower(String(value ?? '').normalize('NFKC')).replace(/\s+/gu, ' ').trim();
const generic = /^(?:\{\{user\}\}|\{\{char\}\}|user|char|player|我|你|您|他|她|用户|主角|他们|她们|我们|大家|众人|人物|所有人)$/iu;
const latin = /[\p{Script=Latin}\p{N}_]/u;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh-CN', { granularity: 'word' }) : null;
export const personLabels = entity => [...new Set([entity?.displayName, entity?.originalDisplayName, ...(entity?.aliases ?? entity?.labels ?? [])]
  .filter(name => typeof name === 'string').map(name => name.trim()).filter(name => name && !generic.test(normalize(name))))];

export function recallPeopleDirectory(entities = []) {
  const byName = new Map(), byId = new Map();
  for (const entity of entities) {
    if (entity.entityType !== 'person') continue;
    const names = personLabels(entity);
    byId.set(entity.entityId, names);
    for (const name of names) {
      const key = normalize(name);
      const owners = byName.get(key) ?? new Set();
      owners.add(entity.entityId); byName.set(key, owners);
    }
  }
  const person = value => {
    const owners = byName.get(normalize(value));
    return owners?.size === 1 ? owners.values().next().value : null;
  };
  const results = new Map();
  const mentions = value => {
    const text = normalize(value), matches = [];
    if (results.has(text)) return results.get(text);
    let boundaries = null;
    for (const [name, owners] of byName) {
      for (let start = text.indexOf(name); start >= 0; start = text.indexOf(name, start + 1)) {
        const end = start + name.length;
        if (latin.test(name[0]) && latin.test(text[start - 1] ?? '') || latin.test(name.at(-1)) && latin.test(text[end] ?? '')) continue;
        if (/^\p{Script=Han}$/u.test(name)) {
          boundaries ??= new Set(segmenter ? [...segmenter.segment(text)].map(part => `${part.index}:${part.index + part.segment.length}`) : []);
          if (segmenter ? !boundaries.has(`${start}:${end}`) : /[\p{L}\p{N}]/u.test(text[start - 1] ?? '') || /[\p{L}\p{N}]/u.test(text[end] ?? '')) continue;
        }
        matches.push({ start, end, owners });
      }
    }
    // A longer known name owns the overlapping occurrence even when ambiguous.
    // Separate occurrences of a short name may still resolve independently.
    const ids = new Set();
    for (const match of matches) {
      if (match.owners.size !== 1 || matches.some(other => other !== match && other.start < match.end && other.end > match.start
        && (other.start <= match.start && other.end >= match.end && other.end - other.start > match.end - match.start
          || other.start > match.start && other.end > match.end || other.start < match.start && other.end < match.end))) continue;
      ids.add(match.owners.values().next().value);
    }
    results.set(text, ids);
    return ids;
  };
  // A shortened name that has no registered alias may still be a weak
  // foreground signal when the immediately preceding scene names one unique
  // matching person. This is used for sorting, never for binding evidence.
  const contextualMentions = (value, recentIds) => {
    const explicit = mentions(value);
    if (explicit.size || !recentIds.size) return explicit;
    const text = normalize(value), owners = new Set();
    const shortNames = [...text.matchAll(/(?:^|[^\p{L}\p{N}])([\p{Script=Han}]{2,4})(?=$|[，、。！？：；,.!?;:\s])/gu)].map(match => match[1]);
    for (const shortName of shortNames) {
      if (byName.has(shortName)) continue;
      const matches = new Set([...byName].filter(([name]) => name.length > shortName.length && name.includes(shortName)).flatMap(([, ids]) => [...ids]));
      if (matches.size === 1 && recentIds.has(matches.values().next().value)) owners.add(matches.values().next().value);
    }
    return owners.size === 1 ? owners : explicit;
  };
  return { byName, byId, person, mentions, contextualMentions, aliases: value => byId.get(person(value)) ?? [value] };
}
