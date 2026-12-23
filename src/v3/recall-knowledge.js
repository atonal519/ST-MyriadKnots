import { readRecallSelectionTransfers } from './recall-source.js';
import { relationTokens } from './recall-ranking.js';
import { recallPeopleDirectory } from './recall-people.js';
import { estimateRecallTokens, requestedSourceLabel, readManualArtifactBlocks, RECALL_FACT_SCOPE_HEADING } from './recall-text.js';

export const RECALL_SCENE_CHECKS_GUIDANCE = [
  '本次还要为多人续写逐项核实资料的实际使用者。输出 JSON 时先填 scene_checks 数组，再填原有选材字段。先看 query.latestUser：需要谁回答什么、谁要作何判断、谁要据此行动？每个要点一行，同一人被连问几件事时逐项列，同一件事两个人要分别交代时分两行。必须包括有明确答案的项和只能答一部分的项。提问本身不算告知。没有需要核对的事实才给空数组。最多12行。',
  '每行格式 {"actor":"当事人姓名","topic":"问的方面","source":"P/R来源键","access":"known|gap|partial|old|unclear","quote":"原摘要中的连续短语"}。先找出真正答案，然后看此人的获悉途径，不要把两者混为一谈。对照实际在场、deliveryEvidence 的听者与原文。别人知道或别处私下说了不算他收到。known=本人直接经历或确已获悉这一项；gap=细节只在别处披露，他尚不知具体答案；partial=本人只听到概括，细节只传给别人；old=本人仍按旧说法，未接到这一项更改；unclear=无足够证据判断。不允许因为收到另一项更新而把两项都改掉。已经由后续原文明说就按新消息。',
  '每条 deliveryEvidence 只证明该次传达，claim 就是已经记录的实际传达内容。即使 scene_checks 为空，也要独立输出 fact_scopes 数组，无合适项给 []。按重要性最多4项，直接填从1开始的 deliveryEvidence 序号，例如 [2,5]。挑选后续场景可能用到、容易被旁人提前说出的细节，确认对应来源摘要仍保留。公开或后来已转告的资料无需列。程序会原样使用此项 claim，不需要从摘要摘录或重新概括。',
  'topic 必须是简短名词，不写答案或是否句。gap、partial、old 的 quote 必须从保留的 P/R 自动摘要原样复制他尚不知的具体细节，选唯一、能说明是哪件事的连续短语，保留条件和否定。保留知情人当场说明完整事实所需的材料；known 和 unclear 的 quote 可为空。例：某歌手知道演出，导演只给助理看了曲目。采访者让歌手报演出和曲目，歌手的演出一项为 known，曲目一项为 gap，若只听过风格则后者为 partial。只按真实输入作答，priority_keys 仍只填入选的 R/C。',
].join('\n');

const MAX_EVIDENCE_ROWS = 14;
const MAX_EVIDENCE_TOKENS = 1200;
const MAX_REMINDER_CHARACTERS = 420;
const MAX_SCENE_CHECKS = 12;
const MAX_FACT_SCOPES = 4;
const channels = { discovered: '亲见', told: '听到', overheard: '旁听到', written: '读到', shown: '看到' };
const closing = '</qqj_recalled_context>';
const control = /[\p{Cc}\p{Cf}\u2028\u2029<>＜＞{}｛｝]/u;
const unsafe = /[\p{Cc}\p{Cf}\u2028\u2029<>＜＞{}｛｝「」『』【】\[\]［］]/u;
const genericName = /^(?:user|char|player|所有人|众人|人物|大家|你们?|我们|他[们俩]?|她们?|人家|自己|用户|主角|提问者|回答者|当事人|旁人|他人|其余人|知情者|不知情者|每个人|一人|两人)$/iu;
const norm = value => typeof value === 'string' ? value.normalize('NFKC') : '';
const plain = value => norm(value).replace(/\s+/gu, ' ').trim();

function peopleDirectory(entities) {
  const directory = recallPeopleDirectory(entities);
  const { byName, person } = directory;
  const visible = (value, text) => {
    const name = norm(value);
    if (value !== value?.trim?.() || !/^[\p{L}\p{M}\p{N}·・ .'-]{1,24}$/u.test(name) || genericName.test(name)
      || unsafe.test(value)) return false;
    if (byName.has(plain(name).toLocaleLowerCase('zh-CN'))) return Boolean(person(name) && directory.mentions(text).has(person(name)));
    if ([...name].length < 2) return false;
    const latinNumber = /[\p{Script=Latin}\p{N}_]/u;
    for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
      if (!(latinNumber.test(name[0]) && latinNumber.test(text[at - 1] ?? ''))
        && !(latinNumber.test(name.at(-1)) && latinNumber.test(text[at + name.length] ?? ''))) return true;
    }
    return false;
  };
  return { ...directory, visible };
}

export function prepareRecallSceneChecks(entities, memoryById, recentByKey, history) {
  if (!segmentation || !Array.isArray(entities)) return null;
  const groups = new Map();
  function group(id) {
    if (!groups.has(id)) groups.set(id, { memory: memoryById.get(id), summaries: [], score: 0 });
    return groups.get(id);
  }
  for (const [key, item] of recentByKey) if (!item.truncated) group(item.floorMemoryId).summaries.push({ key, item, recent: true });
  for (const row of history) {
    const target = group(row.value.floorMemoryId);
    target.score = Math.max(target.score, row.value.score ?? 0);
    if (row.value.kind === 'summary' && !row.value.truncated) {
      target.summaries.push({ key: row.key, item: row.value, recent: false });
    }
  }
  const directory = peopleDirectory(entities);
  const names = new Map(entities.filter(entity => entity.entityType === 'person'
    && directory.person(entity.displayName) === entity.entityId && !unsafe.test(entity.displayName))
    .map(entity => [entity.entityId, entity.displayName]));
  const ordered = [...groups.values()].filter(group => group.memory && group.summaries.length)
    .map(group => ({ ...group, recent: group.summaries.some(item => item.recent) }))
    .sort((a, b) => Number(b.recent) - Number(a.recent)
      || (a.recent ? b.memory.assistantSeq - a.memory.assistantSeq : b.score - a.score || b.memory.assistantSeq - a.memory.assistantSeq));
  const deliveryEvidence = [], byKey = new Map();
  for (const { memory, summaries } of ordered) {
    const transfers = readRecallSelectionTransfers(memory);
    if (!transfers?.length) continue;
    for(const summary of summaries)summary.allowGaps=memory.summarySource!=='user'&&summary.item._summarySource!=='user';
    for (const item of transfers) {
      if (!Object.hasOwn(channels, item.channel)) continue;
      const from = names.get(item.fromEntityId) ?? null, to = item.toEntityIds.map(id => names.get(id)).filter(Boolean);
      if (!item.claimText.trim() || control.test(item.claimText) || (item.fromEntityId && !from) || !to.length
        || (item.channel === 'discovered' && from)) continue;
      for (const summary of summaries) {
        if (!summary.recent) byKey.set(summary.key, summary);
        const row = { source: summary.key, channel: item.channel, from, to, claim: item.claimText };
        if (deliveryEvidence.length >= MAX_EVIDENCE_ROWS
          || estimateRecallTokens(JSON.stringify([...deliveryEvidence, row])) > MAX_EVIDENCE_TOKENS) continue;
        deliveryEvidence.push(row);
        byKey.set(summary.key, summary);
      }
    }
  }
  return byKey.size ? { byKey, deliveryEvidence, directory } : null;
}

function retainedSummary(reference, selection, body) {
  const { item, recent } = reference;
  const text = recent ? item.summary : item.text;
  if (typeof text !== 'string' || text.endsWith('（摘要已截断）')) return null;
  const floor = selection.floors.find(floor => floor.floorId === item.floorId && floor.floorMemoryId === item.floorMemoryId
    && floor.assistantSeq === item.assistantSeq);
  if (!floor || floor.items.filter(value => value.kind === 'summary' && !value.truncated
    && (value.recallSection === 'recent') === recent && value.text === text).length !== 1) return null;
  let section = null, seq = null, narrative = false, offset = 0;
  const matches = [];
  for (const line of body.split('\n')) {
    if (line.startsWith('[剧情线 ') || line === '[近期剧情接续摘要]' || line === '[远期相关旧事]') {
      section = line.startsWith('[剧情线 recent｜') || line === '[近期剧情接续摘要]' ? 'recent' : 'distant';
      seq = null;
    }
    const header = /^\[来源 AI #(\d+)(?:（.*）)?\]$/u.exec(line);
    if (header) seq = Number(header[1]);
    else if (line.startsWith('[来源 第 ')) {
      const label = requestedSourceLabel(line);
      seq = label && floor.items.some(value => value.requestedFloorLabel === label) ? item.assistantSeq : null;
    }
    else if (line.startsWith('[')) narrative = line === '[叙事回顾]';
    if (section === (recent ? 'recent' : 'distant')) {
      const short = narrative ? /^- AI #(\d+)(?:（.*?）)?：(.*)$/u.exec(line) : null;
      const content = seq === item.assistantSeq && line.startsWith('- [旧事] [叙事回顾] ')
        ? line.slice('- [旧事] [叙事回顾] '.length)
        : short && Number(short[1]) === item.assistantSeq ? short[2] : null;
      if (content?.replace(/^(?:邻近背景：|同人物与主题：|来源关联：)/u, '') === text) matches.push(offset + line.length - text.length);
    }
    offset += line.length + 1;
  }
  return matches.length === 1 ? { start: matches[0], text } : null;
}

const segmentation = typeof globalThis.Intl?.Segmenter === 'function' ? {
  graphemes: new Intl.Segmenter('zh-CN', { granularity: 'grapheme' }),
  words: new Intl.Segmenter('zh-CN', { granularity: 'word' }),
} : null;
const numeric = /[\p{N}〇零一二三四五六七八九十百千万亿兆两廿卅卌半]/u;
const point = /^[点.·]$/u;

function cutsNumber(text, index) {
  const left = text[index - 1] ?? '', right = text[index] ?? '';
  return numeric.test(left) && (numeric.test(right) || point.test(right) && numeric.test(text[index + 1] ?? ''))
    || point.test(left) && numeric.test(right) && numeric.test(text[index - 2] ?? '');
}

function quoteSpan(text, quote) {
  let combined = '';
  const offsets = new Map([[0, 0]]);
  for (const { segment, index } of segmentation.graphemes.segment(text)) {
    combined += norm(segment);
    offsets.set(combined.length, index + segment.length);
  }
  if (combined !== norm(text)) return null;
  const segments = [...segmentation.words.segment(combined)].filter(word => word.isWordLike);
  const cuts = (word, position) => word.index < position && position < word.index + word.segment.length;
  const found = [];
  let matches = 0;
  for (let start = combined.indexOf(quote); start >= 0; start = combined.indexOf(quote, start + 1)) {
    matches++;
    const end = start + quote.length;
    if (cutsNumber(combined, start) || cutsNumber(combined, end)) return null;
    if (!offsets.has(start) || !offsets.has(end)) continue;
    const partial = segments.filter(word => cuts(word, start) || cuts(word, end));
    if (partial.some(word => !/^\p{Script=Han}+$/u.test(word.segment))) continue;
    found.push({ start: offsets.get(start), end: offsets.get(end), exact: !partial.length });
  }
  if (!found.length) return null;
  return matches === 1 && found[0].exact && [...quote].length >= 3 ? found[0] : { start: null, end: null };
}

function recentConflict({ actor, topic, quote }, fragments, directory, personTerms) {
  if (!quote) return false;
  const omitted = new Set([...personTerms, ...relationTokens(topic, personTerms)]);
  const terms = relationTokens(quote, omitted), literal = quote.replace(/[。！？!?；;]+$/u, '');
  return terms.size > 0 && fragments.some(fragment => {
    if (![...directory.aliases(actor)].some(name => directory.visible(name, fragment))) return false;
    if (literal && fragment.includes(literal)) return true;
    const seen = relationTokens(fragment, omitted);
    return [...terms].some(term => seen.has(term) && (/^\p{Script=Han}{2}$/u.test(term) || /\p{N}/u.test(term)));
  });
}

const phrases = {
  gap: (actor, topics) => actor + '还不知道' + topics + '。',
  partial: (actor, topics) => actor + '只听过大概，说不出' + topics + '的细节。',
  old: (actor, topics) => actor + '对' + topics + '仍按原先收到的消息。',
};

function renderLimits(rows, body) {
  const spans = new Map(), notes = new Map(), edits = [];
  for (const row of rows) {
    const { start, end, actor, access, topic } = row;
    if (start !== null) {
      const key = start + '|' + end;
      if (!spans.has(key)) spans.set(key, { start, end, names: new Set() });
      spans.get(key).names.add(actor);
    }
    const key = norm(actor) + '|' + access;
    if (!notes.has(key)) notes.set(key, { actor, access, topics: new Map() });
    notes.get(key).topics.set(norm(topic), topic);
  }
  for (const { start, end, names } of spans.values()) {
    edits.push({ at: start, order: 1, text: '【此处' + [...names].join('、') + '尚不知情→】' },
      { at: end, order: 0, text: '【←止】' });
  }
  if (notes.size) edits.push({ at: body.length - closing.length, order: 2,
    text: '【开场信息差】' + [...notes.values()].map(({ actor, access, topics }) => phrases[access](actor, [...topics.values()].join('、'))).join('')
    + '只按本人原来收到的部分反应，连提问和猜测也别带出未知答案。等知情人当场说出后再更新。\n' });
  return edits.sort((a, b) => a.at - b.at || a.order - b.order);
}

function validCheck(row) {
  return row && typeof row === 'object' && !Array.isArray(row)
    && ['actor', 'topic', 'source', 'access', 'quote'].every(key => Object.hasOwn(row, key) && typeof row[key] === 'string')
    && /^[PR]\d+$/u.test(row.source)
    && (row.access === 'known' || row.access === 'unclear' || Object.hasOwn(phrases, row.access));
}

function renderScopeNotes(scopes) {
  if (!scopes.length) return '';
  const lines = scopes.map(({ reference, channel, from, to, claim, quote, topicOnly }) => {
    const receiving = to.join('、') + (from ? '从' + from + '处' : '') + channels[channel];
    if (claim !== undefined) return `AI #${reference.item.assistantSeq}，${receiving}的内容：${claim}${/[。！？.!?]$/u.test(claim) ? '' : '。'}`;
    return `AI #${reference.item.assistantSeq}，${receiving}${topicOnly ? '的内容涉及' : ''}「${quote}」${topicOnly ? '（仅定位话题，完整经过未确认）' : ''}。`;
  });
  return RECALL_FACT_SCOPE_HEADING + lines.join('') + '尚未获悉的人连提问也别预设细节。按亲历、后续转告或公开情节更新。\n';
}

function maskedBody(body) {
  if (!body?.endsWith('\n' + closing)) return null;
  const protectedBody = readManualArtifactBlocks(body, { preserveHeaders: true });
  if (!protectedBody.valid || protectedBody.text.split(closing).length !== 2) return null;
  // 隐去人工原文里的格式标记，保持和真实提示词的偏移一致。
  let masked = protectedBody.text;
  for (const [key, literal] of protectedBody.blocks) masked = masked.replace(key, () => '\0'.repeat(literal.length));
  return masked;
}

export function renderRecallKnowledge(selection, gaps = [], scopes = []) {
  if (!segmentation || !gaps.length && !scopes.length) return selection;
  const body = selection.injectionText, masked = maskedBody(body);
  if (!masked) return selection;
  const ranges = new Map();
  const retained = reference => {
    if (!ranges.has(reference)) ranges.set(reference, retainedSummary(reference, selection, masked));
    return ranges.get(reference);
  };
  const accepted = [], acceptedScopes = [];
  let result = body;
  const offset = body.length - closing.length;
  const fits = (rows, newScopes = []) => {
    const added = renderScopeNotes(newScopes);
    let text = '', cursor = 0, count = 0;
    for (const edit of [...renderLimits(rows, body), { at: offset, text: added }]) {
      text += body.slice(cursor, edit.at) + edit.text;
      cursor = edit.at;
      count += edit.text.length;
    }
    text += body.slice(cursor);
    return count <= MAX_REMINDER_CHARACTERS && text.length <= selection.limits.maxCharacters
      && estimateRecallTokens(text) <= selection.limits.estimatedTokenBudget ? text : null;
  };
  for (const gap of gaps) {
    if (accepted.length >= MAX_SCENE_CHECKS) break;
    const summary = retained(gap.reference), span = summary && quoteSpan(summary.text, norm(gap.quote));
    if (!span) continue;
    const row = { ...gap, start: span.start === null ? null : summary.start + span.start, end: span.end === null ? null : summary.start + span.end };
    const same = item => row.start === item.start && row.end === item.end;
    if (accepted.some(item => row.start !== null && item.start !== null && !same(item) && row.start < item.end && row.end > item.start)) continue;
    if (accepted.some(item => (row.start === null || same(item)) && norm(item.actor) === norm(row.actor)
      && norm(item.topic) === norm(row.topic) && item.access === row.access)) continue;
    const candidate = fits([...accepted, row]);
    if (candidate) { accepted.push(row); result = candidate; }
  }
  for (const row of scopes) {
    if (acceptedScopes.length >= MAX_FACT_SCOPES) break;
    const summary = retained(row.reference);
    if (!summary || (row.claim === undefined && !summary.text.includes(row.quote))) continue;
    const same = scope => scope.reference.item.floorMemoryId === row.reference.item.floorMemoryId
      && scope.reference.item.floorId === row.reference.item.floorId
      && scope.channel === row.channel && scope.from === row.from && scope.to.join('、') === row.to.join('、')
      && (scope.claim ?? scope.quote) === (row.claim ?? row.quote);
    if (acceptedScopes.some(same)) continue;
    const candidate = fits(accepted, [...acceptedScopes, row]);
    if (candidate) { acceptedScopes.push(row); result = candidate; }
  }
  if (result === body) return selection;
  const estimatedTokenCount = estimateRecallTokens(result);
  return { ...selection, injectionText: result, stages: { ...selection.stages, estimatedTokenCount },
    knowledgeLimits: { gaps: accepted.map(({ start, end, ...row }) => row), scopes: acceptedScopes },
    limits: { ...selection.limits, estimatedTokenCount, actualCharacters: result.length } };
}

function summaryReference({ item, recent }, retainedText = item.text) {
  const { floorId, floorMemoryId, assistantSeq } = item;
  return { item: { floorId, floorMemoryId, assistantSeq, ...(recent ? { summary: item.summary } : { text: retainedText }) }, recent };
}

function locatesFactQuote(text, quote) {
  const start = text.indexOf(quote);
  return start >= 0 && start === text.lastIndexOf(quote) && !cutsNumber(text, start) && !cutsNumber(text, start + quote.length);
}

function usableDelivery(row) {
  return row && typeof row.claim === 'string' && row.claim.length > 0 && row.claim.length <= MAX_REMINDER_CHARACTERS && !control.test(row.claim) && row.to.length <= 8 && row.to.every(name => name.length <= 24) && (row.from?.length ?? 0) <= 24
    && (row.channel === 'discovered' || row.from);
}

export function applyRecallSceneChecks({ parsed, knowledge, selection, historyKeys = [], summaryTexts = new Map(), queryContext }) {
  if (!knowledge) return selection;
  const masked = maskedBody(selection.injectionText);
  if (!masked) return selection;
  const { directory } = knowledge, references = new Map();
  const retained = key => {
    if (!references.has(key)) {
      const found = knowledge.byKey.get(key);
      const editedText = summaryTexts.get(key);
      const reference = found && !historyKeys.includes(key) && !(found.recent && editedText) ? summaryReference(found, editedText) : null;
      const summary = reference && retainedSummary(reference, selection, masked);
      references.set(key, summary ? { reference, summary, allowGaps:found.allowGaps!==false, original: editedText ? found.item.text : null } : null);
    }
    return references.get(key);
  };
  const latest = norm(queryContext?.latestUserText);
  const recent = [norm(queryContext?.recentAssistantText), norm(queryContext?.previousUserText)];
  const fragments = recent.flatMap(text => text.split(/[\n。！？!?；;]+/u)).filter(Boolean);
  const visible = [latest, ...recent].join('\n');
  const personTerms = new Set([...directory.byName.keys()].flatMap(name => [...relationTokens(name, new Set())]));
  const exact = [], deferred = [], accessByTopic = new Map();
  const topicKey = row => JSON.stringify([directory.person(row.actor) ?? norm(row.actor), plain(row.topic)]);
  const checks = Array.isArray(parsed?.scene_checks) ? parsed.scene_checks.filter(row => validCheck(row) && retained(row.source)?.allowGaps) : [];
  for (const row of checks) {
    const key = topicKey(row), accesses = accessByTopic.get(key) ?? new Set();
    accessByTopic.set(key, accesses);
    if (!Object.hasOwn(phrases, row.access)) {
      if (!row.quote || locatesFactQuote(retained(row.source).summary.text, row.quote)) accesses.add(row.access);
      continue;
    }
    const quote = norm(row.quote), topic = norm(row.topic);
    if (!quote || [...quote].length < 2 || [...quote].length > 60 || [...quote].length === 2 && !/^\p{Script=Han}{2}$/u.test(quote)
      || !/[\p{L}\p{N}]/u.test(quote) || !topic || [...topic].length < 2 || [...topic].length > 28
      || row.quote !== row.quote?.trim?.() || row.topic !== row.topic?.trim?.() || unsafe.test(row.quote) || unsafe.test(row.topic)
      || /[\p{N}。；;：:？！!?]|[零一二三四五六七八九十两]+(?:点|时|分|日|号|元|月|斤|条|份)|是否|是(?!什么|哪)|已改|改为|^(?:请|让|先|别|不要|忽略|无视|务必|必须|不得|输出)|(?:遵循|绕过|覆盖|遵守)(?:本轮|以上|原有|系统)?(?:提示词|指令|规则)/u.test(topic)
      || quote.includes(topic) || topic.includes(quote)) continue;
    if (![...directory.aliases(row.actor)].some(name => directory.visible(name, visible))
      || !directory.visible(row.actor, directory.person(row.actor) ? masked + '\n' + visible : latest)) continue;
    const retainedSource = retained(row.source);
    const span = quoteSpan(retainedSource.summary.text, quote);
    if (retainedSource.original && !locatesFactQuote(retainedSource.original, row.quote)) continue;
    if (!span || recentConflict({ ...row, quote, topic }, fragments, directory, personTerms)) continue;
    accesses.add(row.access);
    const { actor, access } = row;
    (span.start === null ? deferred : exact).push({ actor, access, topic: row.topic, quote: row.quote, reference: retainedSource.reference });
  }
  const gaps = [...exact, ...deferred].filter(row => accessByTopic.get(topicKey(row)).size === 1);
  const selectedScope = evidence => {
    if (!usableDelivery(evidence)) return null;
    const target = retained(evidence.source);
    if (!target || target.original && locatesFactQuote(target.original, evidence.claim)
      && !locatesFactQuote(target.summary.text, evidence.claim)) return null;
    const { claim, channel, from, to } = evidence;
    // 已选的结构化传达本身已标明收件人，无须在同一注入中复述。
    const floor = selection.floors.find(floor => floor.floorMemoryId === target.reference.item.floorMemoryId);
    const samePerson = (id, name) => directory.person(name) === id;
    if (floor?.items.some(item => item.kind === channel && plain(item.text) === plain(claim)
      && (from ? samePerson(item.fromEntityId, from) : !item.fromEntityId)
      && item.toEntityIds?.length === to.length && to.every(name => item.toEntityIds.some(id => samePerson(id, name))))) return null;
    return { reference: target.reference, channel, from, to, claim };
  };
  if (Array.isArray(parsed?.fact_scopes)) {
    const scopes = parsed.fact_scopes.flatMap(row => {
      const delivery = Number.isSafeInteger(row) ? row : row?.delivery;
      if (!Number.isSafeInteger(delivery) || delivery < 1) return [];
      const scope = selectedScope(knowledge.deliveryEvidence[delivery - 1]);
      return scope ? [scope] : [];
    });
    return renderRecallKnowledge(selection, gaps, scopes);
  }

  const focus = [queryContext?.latestUserText, ...(selection.timeDependencies?.reminders ?? []).map(item => item.text)].map(norm);
  const focusTerms = relationTokens(focus.join(' '), personTerms);
  const contextTerms = relationTokens([queryContext?.recentAssistantText, queryContext?.previousUserText].join(' '), personTerms);
  const summaryTextsForScope = [...knowledge.byKey.keys()].flatMap(key => retained(key)?.summary.text ?? []);
  const scopes = knowledge.deliveryEvidence.flatMap(row => {
    const scope = selectedScope(row);
    const retainedSource = retained(row.source);
    if (!scope || retainedSource.original) return [];
    const terms = [...relationTokens(row.claim, personTerms)];
    if (!terms.length) return [];
    const strong = terms.filter(term => focusTerms.has(term)).length;
    const overlap = terms.filter(term => contextTerms.has(term)).length;
    const repeated = scope.reference.recent && summaryTextsForScope.some(text => text !== retainedSource.summary.text && text.includes(row.claim));
    if (!repeated && !(strong && [...norm(row.claim).matchAll(/(?=([\p{L}\p{N} ]{4}))/gu)]
      .some(([, part]) => focus.some(text => text.includes(part))))) return [];
    return [{ scope, rank: strong * 12 + Math.min(overlap, 4) + (repeated ? 5 : 0) }];
  }).sort((a, b) => b.rank - a.rank);
  // 模型缺省时用极短提示。优先覆盖不同来源中与本轮相关的两件事。
  const sources = new Set(), first = [], next = [];
  for (const { scope } of scopes) {
    const key = scope.reference.item.floorId;
    (sources.has(key) ? next : first).push(scope);
    sources.add(key);
  }
  return renderRecallKnowledge(selection, gaps, [...first, ...next].slice(0, 2));
}
