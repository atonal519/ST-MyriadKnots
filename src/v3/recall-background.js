import { estimateRecallTokens, formatRecallInjection, recallBudget, relationTokens } from "./recall-selector.js";
import { tokenizeRecallText } from "./recall-ranking.js";
import { finishRecallWork } from './recall-work.js';
const compact = (value) => String(value ?? "").normalize("NFKC").toLocaleLowerCase("zh-CN").replace(/[^\p{L}\p{N}]+/gu, "");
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
  const names = new Set(entities.flatMap((entity) => [
    entity.displayName,
    ...entity.labels ?? [],
    ...entity.aliases ?? []
  ]).flatMap(tokenizeRecallText));
  const records = [], frequency = new Map();
  for (const [index, memory] of memories.entries()) {
    if (index % 32 === 0) yield;
    const tokens = new Set([...relationTokens(memory.summary, names)].filter(token => token.length >= 2));
    for (const token of tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1);
    records.push({
      memory, text: memory.summary, floorId: memory.floorId, assistantSeq: memory.assistantSeq,
      people: new Set((memory.participants ?? []).map(person => person.entityId).filter(Boolean)),
      tokens,
    });
  }
  const rareLimit = Math.max(3, Math.ceil(records.length * .2));
  const groups = [], postings = new Map(), groupByRecord = new WeakMap();
  for (const row of records.sort((a, b) => a.assistantSeq - b.assistantSeq)) {
    yield;
    const candidates = new Map();
    for (const token of row.tokens) if (frequency.get(token) <= rareLimit) {
      for (const other of postings.get(token) ?? []) candidates.set(other, (candidates.get(other) ?? 0) + 1);
    }
    // Both sides use token sets. Postings already counted the exact rare
    // intersection. A strict increase preserves the stable tie order.
    let prior = null, best = 1;
    for (const [other, count] of candidates) {
      if (count <= best || count / Math.max(1, Math.min(row.tokens.size, other.tokens.size)) < .14) continue;
      if (count < 3 && ![...row.people].some(id => other.people.has(id))) continue;
      prior = other;
      best = count;
    }
    const group = prior ? groupByRecord.get(prior) : [];
    if (!prior) groups.push(group);
    groupByRecord.set(row, group);
    group.push(row);
    for (const token of row.tokens) if (frequency.get(token) <= rareLimit) {
      const values = postings.get(token) ?? [];
      values.push(row);
      postings.set(token, values);
    }
  }
  // 共用人物不构成剧情线；旧格式只保留有独立主题连续性的来源组。
  const lines = [];
  for (const rows of groups) {
    if (rows.length < 2) continue;
    yield;
    const shared = new Map();
    for (const row of rows) for (const token of row.tokens) if (frequency.get(token) <= rareLimit) shared.set(token, (shared.get(token) ?? 0) + 1);
    const terms = new Set([...shared].filter(([, count]) => count > 1).map(([token]) => token));
    const shorten = row => {
      if (row.memory.summarySource === "user") return row;
      const sentences = row.text.match(/[^。！？!?]+[。！？!?]*/gu) ?? [row.text];
      if (sentences.length < 5) return row;
      const matching = sentences.flatMap((sentence, index) => [...relationTokens(sentence, names)].filter((token) => terms.has(token)).length >= 2 ? [index] : []);
      if (!matching.length) return row;
      // 只取完整句并保留紧邻上下文，承接主体、否定和知情范围；不裁半句话。
      const selected = new Set(matching.flatMap((index) => [
        index - 1,
        index,
        index + 1
      ]));
      return {
        ...row,
        text: sentences.filter((_, index) => selected.has(index)).join("")
      };
    };
    const records = [];
    for (const [index, row] of rows.entries()) {
      if (index % 16 === 0) yield;
      records.push(shorten(row));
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
/** Existing selection is complete before background uses its remaining shared budget. */
export function appendRecallBackground(options) {
  return finishRecallWork(backgroundSteps(options));
}

export function* backgroundSteps({ source, selection, queryContext, historyContext = null, qianshiProgress = source?.qianshiProgress, excludedHistoryCandidates = [], excludedQianshiCandidates = [], contextSize = 8192, recallTokenLimit = 8000, reservedTokens = 0, reservedCharacters = 0 } = {}) {
  if (source?.status !== "ready" || !selection || !queryContext?.latestUserText) return selection;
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
  const memories = (historyContext?.floorMemories ?? source.floorMemories ?? []).filter((memory) => memory.assistantSeq <= source.coverage.stableThroughAssistantSeq && memory.floorMemoryId);
  const memoryBySource = new Map(memories.flatMap((memory) => sourceIds(memory).map((id) => [id, memory])));
  const bodyCovered = new Set(source.bodyMatch?.recentBodyFloorIds ?? source.bodyMatch?.coveredFloorIds ?? []);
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
  const forbiddenTexts = [...excludedTexts, ...blockedTexts];
  const summaryMemories = [];
  for (const [index, memory] of memories.entries()) {
    if (index % 32 === 0) yield;
    if (memory.summary?.trim() && !sourceIds(memory).every((id) => bodyCovered.has(id)) && !sourceIds(memory).some((id) => excludedSummaryFloors.has(id)) && !forbiddenTexts.some((text) => sameContent(text, memory.summary)) && !foregroundTexts.some((text) => sameContent(text, memory.summary))) summaryMemories.push(memory);
  }
  const providedMatterIds = new Set(qianshiProgress?.matterIds ?? []);
  const providedEventIds = new Set(qianshiProgress?.eventIds ?? []);
  for (const candidate of source.qianshiCandidates ?? []) for (const row of candidate.eventRows ?? []) {
    if (providedEventIds.has(row.eventId) && row.matterId) providedMatterIds.add(row.matterId);
  }
  const lines = [...qLines.filter((line) => !providedMatterIds.has(line.matterId) && !line.records.some((row) => providedEventIds.has(row.eventId)) && line.trackingOverride !== false && !excludedMatters.has(line.matterId) && !line.records.some((row) => excludedEvents.has(row.eventId)) && (new Set(line.records.map((row) => row.floorId)).size > 1 || line.trackingOverride === true)).map((line) => ({
    ...line,
    kind: "qianshi"
  })), ...yield* summaryLines(summaryMemories, source.entities ?? [])];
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
    const content = record.text ?? record.description;
    if (!memory || !content?.trim() || bodyCovered.has(record.floorId) || line.kind === "summary" && sourceIds(memory).some((id) => excludedSummaryFloors.has(id)) || excludedTexts.some((value) => sameContent(value, content)) || textSeen.some((value) => sameContent(value, content) && (line.kind !== "qianshi" || role !== "latest" || value.includes(statuses[line.status] ?? line.status)))) return null;
    const state = line.kind === "qianshi" && role === "latest" && (line.following || !["planned", "inProgress"].includes(line.status)) ? `；截至该来源的记录状态：${statuses[line.status] ?? line.status}` : "";
    const originalSource = line.kind === "qianshi" && Number.isSafeInteger(record.assistantSeq) && record.assistantSeq !== memory.assistantSeq ? `（原来源 AI #${record.assistantSeq}）` : "";
    const prefix = role === "origin" ? line.kind === "summary" ? "较早记录（来源当时）" : "起始记录（来源当时）" : role === "latest" ? "最后记录（来源当时）" : "过程记录（来源当时）";
    return {
      memory,
      content,
      item: {
        category: "narrative",
        kind: line.kind === "summary" ? "summary" : "backgroundEvent",
        text: `${prefix}${originalSource}${state}：${content}`,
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
  // 一轮只给每条线端点；所有线获得机会后，才补已存的中间证据。
  const span = (line) => line.records.at(-1).assistantSeq - line.records[0].assistantSeq;
  lines.sort((a, b) => Number(b.records.length > 1) - Number(a.records.length > 1) || span(b) - span(a) || b.records.length - a.records.length || b.records.at(-1).assistantSeq - a.records.at(-1).assistantSeq || a.lineId.localeCompare(b.lineId));
  for (const line of lines) {
    yield;
    if (!line.records.length || storylines.length >= 256) continue;
    const storylineId = `background-${acceptedLines.length + 1}`;
    const endpoints = line.records.length === 1 ? [[line.records[0], "latest"]] : [[line.records[0], "origin"], [line.records.at(-1), "latest"]];
    const rows = endpoints.map(([record, role]) => makeRow(line, record, role, storylineId)).filter(Boolean);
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
  for (const line of acceptedLines) for (const record of line.records.slice(1, -1)) {
    yield;
    const row = makeRow(line, record, "detail", line.storylineId);
    if (row) tryAdd([row]);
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
