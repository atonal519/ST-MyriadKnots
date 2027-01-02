import { MAX_RECALL_ITEM_TEXT, recallLower } from './recall-text.js';
import { estimateRecallTokens, formatRecallInjection, recallBudget, relationTokens } from "./recall-selector.js";
import { tokenizeRecallText } from "./recall-ranking.js";
const compact = (value) => recallLower(String(value ?? "").normalize("NFKC")).replace(/[^\p{L}\p{N}]+/gu, "");
const statuses = {
  planned: "待办",
  inProgress: "进行中",
  completed: "已完成",
  cancelled: "已取消",
  occurred: "已发生",
  unknown: "未确定"
};
const sourceIds = (memory) => memory.sourceFloorIds?.length ? memory.sourceFloorIds : [memory.floorId];
function* summaryLines(memories, entities) {
  const names = new Set();
  for (const [index, entity] of entities.entries()) {
    if (index % 64 === 0) yield;
    for (const name of [entity.displayName, ...entity.labels ?? [], ...entity.aliases ?? []]) {
      for (const token of tokenizeRecallText(name)) names.add(token);
    }
  }
  const records = [], frequency = new Map();
  for (const [index, memory] of memories.entries()) {
    if (index % 16 === 0) yield;
    const tokens = relationTokens(memory.summary, names);
    for (const token of tokens) {
      if (token.length < 2) tokens.delete(token);
      else frequency.set(token, (frequency.get(token) ?? 0) + 1);
    }
    records.push({
      memory,
      text: memory.summary,
      floorId: memory.floorId,
      assistantSeq: memory.assistantSeq,
      people: new Set((memory.participants ?? []).map((person) => person.entityId).filter(Boolean)),
      tokens
    });
  }
  const rareLimit = Math.max(3, Math.ceil(records.length * .2));
  const groups = [], postings = new Map(), groupByRecord = new WeakMap();
  // Count intersections in first-encounter order. Singleton terms still
  // count towards each row's denominator, but cannot link any two records.
  const counts = new Uint32Array(records.length), touched = [];
  for (const [i, row] of records.sort((a, b) => a.assistantSeq - b.assistantSeq).entries()) {
    yield;
    touched.length = 0;
    for (const token of row.tokens) {
      const freq = frequency.get(token);
      if (freq === 1 || freq > rareLimit) continue;
      let list = postings.get(token);
      if (!list) postings.set(token, list = []);
      for (const j of list) if (counts[j]++ === 0) touched.push(j);
      list.push(i);
    }
    // 每行的词已去重，倒排表计数就是稀有词交集。同分沿用最先遇到的记录。
    let prior = null, best = 1;
    for (const j of touched) {
      const other = records[j], count = counts[j];
      counts[j] = 0;
      if (count <= best || count / Math.min(row.tokens.size, other.tokens.size) < .14) continue;
      if (count === 2 && ![...row.people].some(id => other.people.has(id))) continue;
      prior = other;
      best = count;
    }
    const group = prior ? groupByRecord.get(prior) : [];
    if (!prior) groups.push(group);
    groupByRecord.set(row, group);
    group.push(row);
  }
  // 共用人物不构成剧情线；旧格式只保留有独立主题连续性的来源组。
  const lines = [];
  for (const rows of groups) {
    if (rows.length <= 1) continue;
    yield;
    // Only long, generated endpoints use shared terms. Group membership,
    // including all interior rows, has already been decided above.
    let terms;
    const records = rows.slice();
    for (const position of [0, rows.length - 1]) {
      const row = rows[position];
      if (row.memory.summarySource === "user") continue;
      const sentences = row.text.match(/[^。！？!?]+[。！？!?]*/gu) ?? [row.text];
      if (sentences.length < 5) continue;
      if (!terms) {
        const seen = new Set();
        terms = new Set();
        for (const [index, member] of rows.entries()) {
          if (index && index % 64 === 0) yield;
          for (const token of member.tokens) {
            if (!postings.has(token)) continue;
            if (seen.has(token)) terms.add(token);
            else seen.add(token);
          }
        }
      }
      const matching = sentences.flatMap((sentence, index) => [...relationTokens(sentence, names)].filter((token) => terms.has(token)).length >= 2 ? [index] : []);
      if (!matching.length) continue;
      // 只取完整句并保留紧邻上下文，承接主体、否定和知情范围；不裁半句话。
      const selected = new Set(matching.flatMap((index) => [
        index - 1,
        index,
        index + 1
      ]));
      records[position] = {
        ...row,
        text: sentences.filter((_, index) => selected.has(index)).join("")
      };
    }
    lines.push({
      lineId: `summary:${rows[0].floorId}`,
      title: "相关旧事记录",
      kind: "summary",
      records
    });
  }
  return lines;
}
const recordContent = record => record.text ?? record.description;
const endpointsOf = line => line.records.length === 1
  ? [[line.records[0], 'latest']] : [[line.records[0], 'origin'], [line.records.at(-1), 'latest']];
const usableMemories = (source, historyContext) => (historyContext?.floorMemories ?? source.floorMemories ?? [])
  .filter(memory => memory.assistantSeq <= source.coverage.stableThroughAssistantSeq && memory.floorMemoryId);
const recentBodyIds = source => new Set(source.bodyMatch?.recentBodyFloorIds ?? source.bodyMatch?.coveredFloorIds ?? []);
const preview = (text, limit) => String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit);

import { finishRecallWork } from './recall-work.js';

export function buildRecallBackgroundCandidates(options) {
  return finishRecallWork(backgroundCandidateSteps(options));
}

export function* backgroundCandidateSteps({ source, historyContext, historyCandidates = [], qianshiCandidates = [], recentContinuation = [], work }) {
  work?.background();
  if (source?.status !== 'ready') return [];
  const memories = usableMemories(source, historyContext);
  const memoryIds = new Set(memories.flatMap(sourceIds));
  const bodyCovered = recentBodyIds(source);
  const knownTexts = [...historyCandidates.map(row => row.text), ...qianshiCandidates.flatMap(({ fact }) => [fact?.description, fact?.originDescription,
    ...(fact?.events ?? []).map(event => event.description)]),
    ...recentContinuation.map(row => row.summary), source.qianshiProgress?.text].map(compact).filter(value => value.length >= 12);
  const matchesKnown = (known, value) => {
    if (!known.length) return false;
    const text = compact(value);
    return text.length >= 12 && known.some(other => other.includes(text) || text.includes(other));
  };
  const knownMatters = new Set([...qianshiCandidates.flatMap(row => [...row.matterIds ?? [], ...(row.eventRows ?? []).map(event => event.matterId)]), ...(source.qianshiProgress?.matterIds ?? [])]);
  const knownEvents = new Set([...qianshiCandidates.flatMap(row => row.eventIds ?? []), ...(source.qianshiProgress?.eventIds ?? [])]);
  const excludedTexts = (source.qianshiBackgroundLines ?? []).filter(line => line.trackingOverride === false)
    .flatMap(line => line.records.map(record => compact(record.description))).filter(value => value.length >= 12);
  const qianshiLines = (source.qianshiBackgroundLines ?? []).filter(line => line.trackingOverride !== false
    && !knownMatters.has(line.matterId) && !line.records.some(row => knownEvents.has(row.eventId))
    && (new Set(line.records.map(row => row.floorId)).size > 1 || line.trackingOverride === true))
    .map(line => ({ ...line, kind: 'qianshi' }));
  const summaryMemories = memories.filter(memory => memory.summary?.trim() && !sourceIds(memory).every(id => bodyCovered.has(id))
    && !matchesKnown(excludedTexts, memory.summary));
  const lines = [...qianshiLines, ...yield* summaryLines(summaryMemories, source.entities ?? [])];
  const candidates = [];
  let characters = 0;
  for (const line of lines.sort((a, b) => b.records.at(-1).assistantSeq - a.records.at(-1).assistantSeq)) {
    const endpoints = endpointsOf(line).filter(([row]) => memoryIds.has(row.floorId) && !bodyCovered.has(row.floorId));
    if (!endpoints.some(([row, role]) => role === 'latest' && recordContent(row)?.trim())) continue;
    if (endpoints.every(([row]) => !recordContent(row)?.trim() || matchesKnown(knownTexts, recordContent(row)))) continue;
    const evidence = endpoints.map(([row, role]) => ({ role, assistantSeq: row.assistantSeq, fact: preview(recordContent(row), 140) }));
    const candidate = { key: `B${candidates.length + 1}`, title: preview(line.title, 70),
      ...(line.kind === 'qianshi' ? { status: statuses[line.status] ?? line.status } : {}), evidence };
    const size = JSON.stringify(candidate).length;
    if (characters + size > 1800) continue;
    candidates.push({ ...candidate, line });
    characters += size;
    if (candidates.length >= 6) break;
  }
  return candidates;
}

export function appendRecallBackground(options) {
  return finishRecallWork(backgroundSteps(options));
}

export function* backgroundSteps({ source, selection, queryContext, historyContext = null, selectedBackgroundCandidates = [], qianshiProgress = source?.qianshiProgress, excludedHistoryCandidates = [], excludedQianshiCandidates = [], contextSize = 8192, recallTokenLimit = 8000, reservedTokens = 0, reservedCharacters = 0 } = {}) {
  if (source?.status !== 'ready' || !selection || !queryContext?.latestUserText || !selectedBackgroundCandidates.length) return selection;
  const { characterLimit, tokenLimit } = recallBudget(contextSize, {
    reservedTokens,
    reservedCharacters
  }, recallTokenLimit);
  const minimumShell = "[剧情线 background-1｜如果接回才参考 · ]\n[来源 AI #1]\n- [旧事] [叙事回顾] 较早记录（来源当时）：";
  const minimumTokens = estimateRecallTokens(minimumShell) + 1;
  if (tokenLimit - estimateRecallTokens(selection.injectionText) < minimumTokens || characterLimit - selection.injectionText.length < minimumShell.length + 1) return selection;
  const compactCache = new Map();
  const normalized = (value) => {
    if (!compactCache.has(value)) compactCache.set(value, compact(value));
    return compactCache.get(value);
  };
  const sameContent = (a, b) => {
    const x = normalized(a), y = normalized(b);
    return x.length >= 12 && y.length >= 12 && (x.includes(y) || y.includes(x));
  };
  const memories = usableMemories(source, historyContext);
  const memoryBySource = new Map(memories.flatMap((memory) => sourceIds(memory).map((id) => [id, memory])));
  const bodyCovered = recentBodyIds(source);
  const excluded = excludedHistoryCandidates.map((row) => row.value ?? row);
  const excludedSummaryFloors = new Set(excluded.filter((row) => row.kind === "summary").flatMap((row) => [row.floorId, ...row.sourceFloorIds ?? []]));
  const excludedTexts = excluded.map((row) => row._coreText ?? row.text).filter(Boolean);
  const excludedMatters = new Set(excludedQianshiCandidates.flatMap((row) => [...row.matterIds ?? [], ...(row.eventRows ?? []).map(event=>event.matterId)]).filter(Boolean));
  const excludedEvents = new Set(excludedQianshiCandidates.flatMap((row) => row.eventIds ?? []));
  const qLines = source.qianshiBackgroundLines ?? [];
  const blockedLines = qLines.filter((line) => line.trackingOverride === false || excludedMatters.has(line.matterId) || line.records.some((row) => excludedEvents.has(row.eventId)));
  const blockedTexts = blockedLines.flatMap((line) => line.records.map((row) => row.description)).filter(Boolean);
  const foregroundTexts = [
    ...(selection.floors ?? []).flatMap((floor) => floor.items.map((item) => item.text)),
    ...(selection.states ?? []).map((row) => row.text),
    ...(selection.cseChanges ?? []).flatMap((row) => [row.before?.text, row.after?.text]),
    qianshiProgress?.text
  ].filter(Boolean);
  const providedMatterIds = new Set(qianshiProgress?.matterIds ?? []);
  const providedEventIds = new Set(qianshiProgress?.eventIds ?? []);
  for (const candidate of source.qianshiCandidates ?? []) for (const row of candidate.eventRows ?? []) {
    if (providedEventIds.has(row.eventId) && row.matterId) providedMatterIds.add(row.matterId);
  }
  const lines = selectedBackgroundCandidates.map(candidate => candidate.line).filter(line => line.kind !== 'qianshi'
    || !blockedLines.some(blocked => blocked.lineId === line.lineId) && !providedMatterIds.has(line.matterId)
      && !line.records.some(row => providedEventIds.has(row.eventId)));
  const textSeen = [...foregroundTexts];
  const acceptedLines = [], floors = (selection.floors ?? []).map((floor) => ({
    ...floor,
    reasons: [...floor.reasons ?? []],
    items: [...floor.items]
  }));
  const storylines = [...selection.storylines ?? []];
  const entityById = new Map((source.entities ?? []).map((entity) => [entity.entityId, entity]));
  const timeDependencies = selection.timeDependencies ?? {
    mode: "selected",
    corrections: [],
    reminders: []
  };
  const render = () => formatRecallInjection({
    coverage: selection.coverage ?? source.coverage,
    floors,
    manualPlaces: selection.manualPlaces ?? [],
    states: selection.states ?? [],
    cseChanges: selection.cseChanges ?? [],
    storylines,
    locationReferences: selection.locationReferences ?? [],
    entityById,
    timeProjection: { corrections: Object.fromEntries((timeDependencies.corrections ?? []).map((row) => [row.key, row])) },
    timeReminders: timeDependencies.reminders ?? [],
    timeDependencies: {
      mode: "selected",
      corrections: [],
      reminders: []
    }
  });
  let text = selection.injectionText, addedItems = 0;
  const makeRow = (line, record, role, storylineId) => {
    const memory = record.memory ?? memoryBySource.get(record.floorId);
    const content = recordContent(record);
    if (!memory || !content?.trim() || bodyCovered.has(record.floorId) || line.kind === "summary" && sourceIds(memory).some((id) => excludedSummaryFloors.has(id)) || excludedTexts.some((value) => sameContent(value, content)) || line.kind === "summary" && blockedTexts.some(value => sameContent(value, content)) || textSeen.some((value) => sameContent(value, content) && (line.kind !== "qianshi" || role !== "latest" || value.includes(statuses[line.status] ?? line.status)))) return null;
    const state = line.kind === "qianshi" && role === "latest" && (line.following || !["planned", "inProgress"].includes(line.status)) ? `；截至该来源的记录状态：${statuses[line.status] ?? line.status}` : "";
    const originalSource = line.kind === "qianshi" && Number.isSafeInteger(record.assistantSeq) && record.assistantSeq !== memory.assistantSeq ? `（原来源 AI #${record.assistantSeq}）` : "";
    const prefix = role === "origin" ? line.kind === "summary" ? "较早记录（来源当时）" : "起始记录（来源当时）" : "最后记录（来源当时）";
    const itemText = `${prefix}${originalSource}${state}：${content}`;
    if (itemText.length > MAX_RECALL_ITEM_TEXT) return null;
    return {
      memory,
      content,
      item: {
        category: "narrative",
        kind: line.kind === "summary" ? "summary" : "backgroundEvent",
        text: itemText,
        storylineId,
        recallSection: "distant",
        backgroundLineId: line.lineId,
        backgroundRole: role,
        ...line.kind === "qianshi" ? { qianshiRef: {
          matterId: line.matterId ?? null,
          eventId: record.eventId
        } } : {},
        rankScore: 0,
        rankBranches: {},
        rankEntityBranches: {}
      }
    };
  };
  let usedTokens = estimateRecallTokens(text);
  const floorLimit = Number.isSafeInteger(selection.limits?.maxFloors) ? Math.min(256, selection.limits.maxFloors) : 256;
  const itemLimit = Number.isSafeInteger(selection.limits?.maxItems) ? selection.limits.maxItems : Number.MAX_SAFE_INTEGER;
  const foregroundItems = selection.stages?.finalInjectionItemCount ?? floors.reduce((sum, floor) => sum + floor.items.length, 0);
  const tryAdd = (rows) => {
    const newFloors = new Set(rows.filter((row) => !floors.some((floor) => floor.floorId === row.memory.floorId)).map((row) => row.memory.floorId));
    if (floors.length + newFloors.size > floorLimit || foregroundItems + addedItems + rows.length > itemLimit) return false;
    if (!rows.length || rows.reduce((sum, row) => sum + row.item.text.length, 0) > characterLimit - text.length || rows.reduce((sum, row) => sum + estimateRecallTokens(row.item.text), 0) > tokenLimit - usedTokens) return false;
    const oldFloors = floors.map((floor) => ({
      ...floor,
      items: [...floor.items],
      reasons: [...floor.reasons]
    }));
    for (const row of rows) {
      let floor = floors.find((value) => value.floorId === row.memory.floorId);
      if (!floor) {
        floor = {
          floorId: row.memory.floorId,
          floorMemoryId: row.memory.floorMemoryId,
          assistantSeq: row.memory.assistantSeq,
          chronology: row.memory.chronology ?? [],
          reasons: ["crossLineBackground"],
          items: []
        };
        floors.push(floor);
      }
      floor.items.push(row.item);
      if (!floor.reasons.includes("crossLineBackground")) floor.reasons.push("crossLineBackground");
    }
    const attempted = render();
    if (attempted.length > characterLimit || estimateRecallTokens(attempted) > tokenLimit) {
      floors.splice(0, floors.length, ...oldFloors);
      return false;
    }
    text = attempted;
    usedTokens = estimateRecallTokens(text);
    rows.forEach((row) => textSeen.push(row.content));
    addedItems += rows.length;
    return true;
  };
  for (const line of lines) {
    yield;
    if (!line.records.length || storylines.length >= 256) continue;
    const storylineId = `background-${acceptedLines.length + 1}`;
    const rows = endpointsOf(line).map(([record, role]) => makeRow(line, record, role, storylineId)).filter(Boolean);
    const latest = line.records.at(-1);
    const latestProvided = bodyCovered.has(latest.floorId) || foregroundTexts.some((value) => sameContent(value, latest.text ?? latest.description) && (line.kind !== "qianshi" || value.includes(statuses[line.status] ?? line.status)));
    if (!rows.length || !rows.some((row) => row.item.backgroundRole === "latest") && !latestProvided) continue;
    const title = String(line.title ?? "旧事").replace(/[\r\n\[\]｜|]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 145);
    storylines.push({
      storylineId,
      title: `如果接回才参考 · ${title}`,
      basis: "已存来源的起因和最后记录；不把历史提议或旧状态当作当前事实。"
    });
    if (tryAdd(rows)) acceptedLines.push({
      ...line,
      storylineId
    });
    else storylines.pop();
    if (tokenLimit - usedTokens < minimumTokens || characterLimit - text.length < minimumShell.length + 1) break;
  }
  if (!addedItems) return selection;
  return Object.freeze({
    ...selection,
    status: "ready",
    injectionText: text,
    floors: Object.freeze(floors),
    storylines: Object.freeze(storylines),
    stages: Object.freeze({
      ...selection.stages,
      selected: floors.length,
      distantHistoryItemCount: (selection.stages?.distantHistoryItemCount ?? 0) + addedItems,
      finalInjectionItemCount: (selection.stages?.finalInjectionItemCount ?? 0) + addedItems,
      storylineCount: storylines.length,
      backgroundLineCount: acceptedLines.length,
      backgroundItemCount: addedItems,
      estimatedTokenCount: estimateRecallTokens(text)
    }),
    limits: Object.freeze({
      ...selection.limits,
      actualCharacters: text.length,
      estimatedTokenBudget: tokenLimit,
      estimatedTokenCount: estimateRecallTokens(text)
    })
  });
}
