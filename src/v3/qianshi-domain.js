import { MODEL_FIELD_CONFLICT, normalizeModelFields } from './model-output.js';
import { RECALL_KNOWLEDGE_GUIDANCE } from './recall-text.js';
import { MultiDirectedGraph, DirectedGraph } from 'graphology';
import { topologicalSort } from 'graphology-dag';
import { deterministicUuid } from './foundation-domain.js';
import { isStoryClockOnly } from '../story-time-clock.js';
import { storyTimeBounds, formatStoryTime, isRelativeStoryTime, projectTime, storyTimes, storyTimeSteps, timeDistance } from './time-engine.js';
import { recallTurn } from '../tt-daily.js';
import { calendarForYear, calendarKey, calendarMonthName } from './calendar-rules.js';
import { buildEntityIdentityDirectory, normalizeIdentityProjection, storyIdentityKey } from './entity-identity.js';
import { rankRecallDocuments, tokenizeRecallText } from './recall-ranking.js';
import { QIANSHI_SCHEMA_VERSION, validateQianshiDelta } from './qianshi-schema.js';
import { migrationPartition } from './migration-prefix.js';
import { isMemoryExcludedFloor } from './memory-exclusion.js';

export const QIANSHI_CANDIDATE_CHARACTER_BUDGET = 24000;
export const QIANSHI_PROGRESS_CHARACTER_BUDGET = 3200;
export const QIANSHI_HISTORY_INPUT_TOKENS = 70000;
export const QIANSHI_HISTORY_OUTPUT_TOKENS = 30000;
export const QIANSHI_RECALL_PROJECTION_VERSION = 9;
export const QIANSHI_RECALL_PENDING_HEADER = '[相关跟进事项]';
export const QIANSHI_RECALL_LEGACY_PENDING_HEADER = '[当前待接续]';
const QIANSHI_RECALL_PENDING_HEADERS = new Set([QIANSHI_RECALL_PENDING_HEADER, '[相关未完事项]', QIANSHI_RECALL_LEGACY_PENDING_HEADER]);
// 冻结资料沿用原合法标题；新生成资料才使用当前默认标题。
export function qianshiRecallPendingHeader(text, fallback = QIANSHI_RECALL_PENDING_HEADER) {
  return String(text ?? '').split(/\n\n/u).map(section => section.split('\n', 1)[0])
    .find(header => QIANSHI_RECALL_PENDING_HEADERS.has(header)) ?? fallback;
}


const STATUSES = new Set(['planned', 'inProgress', 'completed', 'cancelled', 'occurred', 'unknown']);
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'occurred']);
const modelStatusSpelling = value => value.normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/gu, '');
const MODEL_STATUS_ALIASES = {
  planned: ['intended', 'scheduled', 'todo', 'notstarted', '待办', '计划中', '未开始'],
  inProgress: ['ongoing', 'inprocess', 'underway', '进行中'],
  completed: ['complete', 'done', 'finished', '已完成'],
  cancelled: ['canceled', '已取消'],
  occurred: ['happened', '已发生'],
  unknown: ['uncertain', 'unspecified', '未知', '不明', '不确定'],
};
const MODEL_STATUS_NAMES = new Map([...STATUSES].flatMap(status =>
  [status, ...MODEL_STATUS_ALIASES[status]].map(value => [modelStatusSpelling(value), status])));
// 所有模型入口共用有限的等价状态词和拼写归一化；落盘只保存规范状态。
// 不认识的词交给对应字段处理，不按描述猜剧情，也不把坏值默认成“已发生”。
export const normalizeQianshiModelStatus = value => typeof value === 'string'
  ? MODEL_STATUS_NAMES.get(modelStatusSpelling(value)) ?? null : null;
const clean = (value, maximum = 2000) => (typeof value === 'string' || Number.isFinite(value) ? String(value) : '')
  .normalize('NFKC')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, maximum);
const list = value => Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
const keyText = value => clean(value, 160);
const frozen = value => Object.freeze(value);

function qianshiError(code, path = '') {
  const error = new TypeError(path ? `${code}:${path}` : code);
  error.code = code;
  error.validationPath = path;
  return error;
}

const activeMemories = reachable => {
  const floors = new Set((reachable?.floors ?? []).map(floor => floor.id));
  const unique = new Map();
  for (const memory of reachable?.floorMemories ?? []) {
    if (!floors.has(memory.floorId) || memory.recordStatus !== 'active') continue;
    // Duplicates, including three or more active records, remain ambiguous.
    unique.set(memory.floorId, unique.has(memory.floorId) ? null : memory);
  }
  const rows = [];
  for (const floor of reachable?.floors ?? []) {
    const memory = unique.get(floor.id);
    if (memory) rows.push({ floor, memory });
  }
  return rows;
};

const eventSignature = event => {
  const value = structuredClone(event);
  delete value.important;
  return JSON.stringify(value);
};
const relationSignature = relation => JSON.stringify([relation.type, relation.fromEventId, relation.toEventId, relation.certainty]);

export function preserveManualQianshiEvents(prior, next) {
  if(!prior?.manualEventIds?.length)return next;
  const manualIds=new Set(prior.manualEventIds),events=prior.events.filter(event=>manualIds.has(event.id));
  return {...next,events:[...events.map(event=>structuredClone(event)),...next.events.filter(event=>!manualIds.has(event.id))],manualEventIds:[...manualIds],
    status:['ready','partial'].includes(next.status)?next.status:next.status==='empty'?'ready':'partial'};
}

export function preserveQianshiFollowingReviews(prior, next, followingReviewIds, availableEvents) {
  if (!prior || !followingReviewIds?.length) return next;
  const ids = new Set(followingReviewIds);
  const eventsById = new Map(availableEvents);
  const relationsById = new Map(next.relations.map(relation => [relation.id, relation]));
  const restored = [];
  for (const review of prior.events) {
    if (!ids.has(review.id) || eventsById.has(review.id)) continue;
    const parent = eventsById.get(review.continuesFromEventIds[0]);
    if (!parent?.updatesMatter || parent.matterId !== review.matterId) continue;
    const links = prior.relations.filter(relation => relation.type === 'progress'
      && relation.fromEventId === parent.id && relation.toEventId === review.id);
    if (!links.length || links.some(relation => relationsById.has(relation.id)
      && relationSignature(relationsById.get(relation.id)) !== relationSignature(relation))) continue;
    // 同一事项的复核是已有记录。摘要重提按原事件 ID 保留它和原进展边。
    restored.push(review);
    eventsById.set(review.id, review);
    for (const relation of links) relationsById.set(relation.id, relation);
  }
  return restored.length ? { ...next, events: [...next.events, ...restored], relations: [...relationsById.values()],
    status: next.status === 'empty' ? 'ready' : next.status } : next;
}

export function hasQianshiAssociationReview(memory) {
  const delta = memory?.qianshiDelta;
  return delta?.associationReviewRequired === true || delta?.status === 'partial' && /引用了不存在或互相冲突的旧事项/u.test(delta.reason ?? '');
}

export function hasUnfinishedQianshiHistory(memory) {
  const delta = memory?.qianshiDelta;
  if (!delta) return true;
  // 只把明确未解决的关联送回现有整理入口；其他保旧质量差异结束本轮。
  if (hasQianshiAssociationReview(memory)) return true;
  if (['ready', 'empty'].includes(delta?.status)) return false;
  const effective = effectiveQianshiDelta(memory);
  if (delta?.status === 'pending') return effective.formalEvents.length > 0 || effective.reviewEvents.length === 0;
  return delta?.status !== 'partial' || effective.events.length === 0;
}

export function effectiveQianshiDelta(memory) {
  const delta = memory?.qianshiDelta;
  const formalEvents = ['ready', 'partial', 'pending'].includes(delta?.status) ? (delta.events ?? []) : [];
  const formalRelations = ['ready', 'partial', 'pending'].includes(delta?.status) ? (delta.relations ?? []) : [];
  // Legacy review candidates may fill missing IDs, but a conflicting ID never replaces the formal event or relation.
  const events = [...formalEvents], relations = [...formalRelations], reviewEvents = [], reviewRelations = [], reviewRelationEntries = [], conflicts = [];
  const eventById = new Map(formalEvents.map(event => [event.id, event]));
  const relationById = new Map(formalRelations.map(relation => [relation.id, relation]));
  for (const candidate of delta?.historyReview?.candidates ?? []) {
    if (!['pending', 'new'].includes(candidate.decision)) continue;
    const event = candidate.event, priorEvent = eventById.get(event.id);
    let eventCompatible = true;
    if (priorEvent) {
      if (eventSignature(priorEvent) !== eventSignature(event)) {
        conflicts.push(frozen({ kind: 'event', id: event.id }));
        eventCompatible = false;
      }
    } else {
      eventById.set(event.id, event); events.push(event); reviewEvents.push(event);
    }
    if (!eventCompatible) continue;
    for (const relation of candidate.relations ?? []) {
      const priorRelation = relationById.get(relation.id);
      if (priorRelation) {
        if (relationSignature(priorRelation) !== relationSignature(relation)) conflicts.push(frozen({ kind: 'relation', id: relation.id }));
      } else {
        relationById.set(relation.id, relation); relations.push(relation); reviewRelations.push(relation);
        reviewRelationEntries.push(frozen({ relation, ownerEventId: event.id, ownerEventSignature: eventSignature(event) }));
      }
    }
  }
  return frozen({ events: frozen(events), relations: frozen(relations), formalEvents: frozen([...formalEvents]),
    formalRelations: frozen([...formalRelations]), reviewEvents: frozen(reviewEvents), reviewRelations: frozen(reviewRelations), reviewRelationEntries: frozen(reviewRelationEntries),
    conflicts: frozen(conflicts) });
}

const nodeId = (kind, id) => `${kind}:${id}`;
const eventNode = id => nodeId('event', id);
const matterNode = id => nodeId('matter', id);
const personNode = id => nodeId('person', id);

function willCreateCycle(graph, source, target) {
  source = String(source);
  target = String(target);
  if (source === target) return true;
  if (!graph.hasNode(source) || !graph.hasNode(target)) return false;
  if (graph.hasDirectedEdge(source, target)) return false;
  if (graph.hasDirectedEdge(target, source)) return true;

  // 时间图允许多条路径汇合，首次发现节点即去重，避免按路径反复展开。
  const visited = new Set([target]);
  const stack = [target];
  while (stack.length) {
    const node = stack.pop();
    if (node === source) return true;
    graph.forEachOutNeighbor(node, neighbor => {
      if (visited.has(neighbor)) return;
      visited.add(neighbor);
      stack.push(neighbor);
    });
  }
  return false;
}

function reachesAny(graph, starts, targets) {
  const visited = new Set(starts), stack = [...starts];
  while (stack.length) {
    const node = stack.pop();
    if (targets.has(node)) return true;
    graph.forEachOutNeighbor(node, neighbor => {
      if (visited.has(neighbor)) return;
      visited.add(neighbor);
      stack.push(neighbor);
    });
  }
  return false;
}

const projectQianshiTime = (value, anchor = null, calendar = anchor?.calendar ?? null) => projectTime(value, anchor, { allowShortGregorianYear: true, calendar });
const GREGORIAN_MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function stableTopologicalOrder(graph, indices) {
  const remainingIncoming = new Map(graph.nodes().map(id => [id, graph.inDegree(id)]));
  const rank = id => indices.get(graph.getNodeAttribute(id, 'value')?.id) ?? Number.MAX_SAFE_INTEGER;
  const ready = [];
  const push = id => {
    let index = ready.length;
    ready.push(id);
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (rank(ready[parent]) <= rank(id)) break;
      ready[index] = ready[parent]; index = parent;
    }
    ready[index] = id;
  };
  const pop = () => {
    const first = ready[0], last = ready.pop();
    if (ready.length) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1, right = left + 1;
        if (left >= ready.length) break;
        const child = right < ready.length && rank(ready[right]) < rank(ready[left]) ? right : left;
        if (rank(last) <= rank(ready[child])) break;
        ready[index] = ready[child]; index = child;
      }
      ready[index] = last;
    }
    return first;
  };
  const release = first => {
    const boundaries = [first];
    while (boundaries.length) {
      const id = boundaries.pop();
      if (graph.getNodeAttribute(id, 'kind') !== 'time-boundary') { push(id); continue; }
      for (const next of graph.outNeighbors(id)) {
        const degree = remainingIncoming.get(next) - 1;
        remainingIncoming.set(next, degree);
        if (degree === 0) boundaries.push(next);
      }
    }
  };
  const initiallyReady = [...remainingIncoming].filter(([, degree]) => degree === 0).map(([id]) => id);
  for (const id of initiallyReady) release(id);
  const ordered = [];
  while (ready.length) {
    const id = pop();
    ordered.push(graph.getNodeAttribute(id, 'value'));
    for (const next of graph.outNeighbors(id)) {
      const degree = remainingIncoming.get(next) - 1;
      remainingIncoming.set(next, degree);
      if (degree === 0) release(next);
    }
  }
  return ordered;
}

function explicitStorySecond(event) {
  const parsed = event.parsedStoryTime?.second;
  if (Number.isInteger(parsed)) return parsed;
  const raw = String(event.storyTime ?? event.parsedStoryTime?.raw ?? '').normalize('NFKC');
  const range = STORY_TIME_RANGE.exec(raw);
  const start = range ? raw.slice(0, range.index).trim() : raw;
  const match = start.match(STORY_SECONDS);
  return match ? Number(match[1]) : null;
}

// 每日端点DAG只表达已知先后；重叠节点按现有来源优先堆出队。
function addDayClockConstraints(graph, events, indices) {
  const clocks = events.map(event => ({ event, bounds: storyTimeBounds(event.parsedStoryTime) })).filter(row => row.bounds);
  const endpoints = [...new Set(clocks.flatMap(row => [row.bounds.min, row.bounds.max]))].sort((a, b) => a - b);
  const before = time => `clock-before:${time}`, after = time => `clock-after:${time}`;
  for (const [index, time] of endpoints.entries()) {
    graph.addNode(before(time), { kind: 'time-boundary' }); graph.addNode(after(time), { kind: 'time-boundary' });
    if (index) graph.addDirectedEdge(after(endpoints[index - 1]), before(time));
  }
  const points = new Map();
  for (const { event, bounds } of clocks) {
    if (bounds.kind === 'range') { graph.addDirectedEdge(before(bounds.min), eventNode(event.id)); graph.addDirectedEdge(eventNode(event.id), before(bounds.max)); }
    else { const group = points.get(bounds.min) ?? []; group.push(event); points.set(bounds.min, group); }
  }
  for (const time of endpoints) {
    const values = points.get(time) ?? [], minuteGraph = new DirectedGraph({ allowSelfLoops: false });
    for (const event of values) minuteGraph.addNode(eventNode(event.id), { value: event });
    const seconds = values.map(event => ({ event, second: explicitStorySecond(event) })).filter(row => Number.isInteger(row.second))
      .sort((a, b) => a.second - b.second || indices.get(a.event.id) - indices.get(b.event.id));
    for (let index = 1; index < seconds.length; index++) minuteGraph.addDirectedEdge(eventNode(seconds[index - 1].event.id), eventNode(seconds[index].event.id));
    const ordered = stableTopologicalOrder(minuteGraph, indices);
    if (!ordered.length) graph.addDirectedEdge(before(time), after(time));
    else {
      graph.addDirectedEdge(before(time), eventNode(ordered[0].id));
      for (let index = 1; index < ordered.length; index++) graph.addDirectedEdge(eventNode(ordered[index - 1].id), eventNode(ordered[index].id));
      graph.addDirectedEdge(eventNode(ordered.at(-1).id), after(time));
    }
  }
}

export function orderQianshiLineRecords(values, sourceIndex) {
  const sourceOrder = [...values].sort((left, right) => (left.assistantSeq ?? Number.MAX_SAFE_INTEGER) - (right.assistantSeq ?? Number.MAX_SAFE_INTEGER)
    || (sourceIndex.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (sourceIndex.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    || left.id.localeCompare(right.id));
  const graph = new DirectedGraph({ allowSelfLoops: false });
  for (const event of sourceOrder) graph.addNode(eventNode(event.id), { value: event });
  const indices = new Map(sourceOrder.map((event, index) => [event.id, index]));
  const timeDomain = time => time?.calendar ? `calendar:${calendarKey(time.calendar)}:${time.year === null ? 'yearless' : 'dated'}` : time?.monthIdentity ? `special:${time.monthIdentity}`
    : Number.isInteger(time?.day) ? 'absolute-day' : Number.isInteger(time?.monthDay) ? 'yearless-day' : null;
  const timedGroups = new Map();
  for (const event of sourceOrder) {
    const domain = timeDomain(event.parsedStoryTime);
    if (domain) {
      const group = timedGroups.get(domain);
      if (group) group.push(event);
      else timedGroups.set(domain, [event]);
    }
  }
  for (const group of timedGroups.values()) {
    const domain = timeDomain(group[0].parsedStoryTime), buckets = new Map();
    for (const event of group) {
      const time = event.parsedStoryTime;
      // A day number alone cannot identify a yearless date when its month is known.
      const dateKey = Number.isInteger(time.day) ? time.day
        : Number.isInteger(time.month) ? `month:${time.month}:day:${time.monthDay}`
          : Number.isInteger(time.monthDay) ? `day:${time.monthDay}`
            : Number.isInteger(time.weekOrdinal) && time.weekday ? `week:${time.weekday}:${time.weekOrdinal}` : `unknown:${event.id}`;
      const bucket = buckets.get(dateKey);
      if (bucket) bucket.push(event);
      else buckets.set(dateKey, [event]);
    }
    const orderedBuckets = [...buckets.values()].map(events => {
      const dayGraph = new DirectedGraph({ allowSelfLoops: false });
      for (const event of events) dayGraph.addNode(eventNode(event.id), { value: event });
      addDayClockConstraints(dayGraph, events, indices);
      const ordered = stableTopologicalOrder(dayGraph, indices);
      for (let index = 1; index < ordered.length; index += 1) graph.addDirectedEdge(eventNode(ordered[index - 1].id), eventNode(ordered[index].id));
      return { events: ordered, firstSourceIndex: events.reduce((minimum, event) => Math.min(minimum, indices.get(event.id)), Number.MAX_SAFE_INTEGER) };
    });
    if (Number.isInteger(group[0].parsedStoryTime.day)) orderedBuckets.sort((left, right) => left.events[0].parsedStoryTime.day - right.events[0].parsedStoryTime.day);
    else orderedBuckets.sort((left, right) => left.firstSourceIndex - right.firstSourceIndex);
    let previousComparable = null;
    for (const bucket of orderedBuckets) {
      if (!previousComparable) { previousComparable = bucket; continue; }
      const left = previousComparable.events, right = bucket.events;
      const distance = timeDistance(left[0].parsedStoryTime, right[0].parsedStoryTime);
      // Incomparable dates keep source fallback without masking a later comparable pair.
      if (distance === null) {
        if (domain === 'yearless-day' && Number.isInteger(right[0].parsedStoryTime?.month)) previousComparable = bucket;
        continue;
      }
      const from = distance >= 0 ? left.at(-1) : right.at(-1), to = distance >= 0 ? right[0] : left[0];
      graph.addDirectedEdge(eventNode(from.id), eventNode(to.id));
      previousComparable = bucket;
    }
  }
  return stableTopologicalOrder(graph, indices);
}

function deriveQianshiLine(values, sourceIndex) {
  const records = orderQianshiLineRecords(values, sourceIndex);
  return { records, current: records.filter(event => event.updatesMatter).at(-1) ?? null };
}

const hasManualSchedule = event => Boolean(event.scheduleManuallyEdited || event.manuallyCreated && event.scheduledTime);
function matterSchedule(current, records) {
  if (hasManualSchedule(current)) return current;
  const priorSchedule = records.findLast(event => event.updatesMatter && (event.scheduleChange || event.scheduledTime !== current.scheduledTime));
  const change = current.scheduleChange ? current : priorSchedule?.scheduleChange && priorSchedule.scheduledTime === current.scheduledTime ? priorSchedule : null;
  if (current.scheduledTime && !change) return current;
  return records.findLast(event => event.updatesMatter && hasManualSchedule(event)) ?? change ?? current;
}

// 同一排期被后楼沿用时，保留最初的相对日期锚。刻度只跟随此前确有对应的排期。
function priorMatterSchedules(records, change) {
  const schedules = [];
  for (const event of records) {
    if (event.id === change.id) break;
    if (!event.updatesMatter || !event.scheduledTime || event.followingReviewOfEventId) continue;
    if (event.scheduleChange || event.scheduledTime !== schedules.at(-1)?.scheduledTime) {
      schedules.push(frozen({ scheduledTime: event.scheduledTime, anchor: event.parsedStoryTime }));
    }
  }
  return frozen(schedules);
}

const hasTrackableCurrent = matter => Boolean(matter && !matter.synthetic && matter.matterId && matter.currentEventId
  && matter.latestEventIds?.length === 1 && matter.latestEventIds[0] === matter.currentEventId);
const scheduledTimeText = matter => matter.scheduledTime && matter.scheduleChange === 'replaced' && matter.scheduleAnchor?.date
  ? `${matter.scheduledTime}（改期时：${formatStoryTime(matter.scheduleAnchor)}）` : matter.scheduledTime;

function sourceTimeFor(event, floorTime, { aggregate = false, calendar = floorTime?.calendar ?? null } = {}) {
  // 人工确认的发生时间独立于来源楼；清空或只填时钟都不能偷偷继承楼层日期。
  if (event.timeManuallyEdited) {
    const raw = event.storyTime ?? '', separator = STORY_TIME_RANGE.exec(raw);
    const projected = projectQianshiTime(separator ? raw.slice(0, separator.index).trim() : raw, null, calendar);
    return separator ? { ...projected, rangeText: raw } : projected;
  }
  if (aggregate) return projectQianshiTime(event.storyTime ?? '', null, calendar);
  if (!event.storyTime) return floorTime ?? projectTime('');
  return projectQianshiTime(event.storyTime, floorTime ?? null, calendar);
}

function comparableBefore(left, right) {
  const distance = timeDistance(left, right);
  return distance !== null && distance > 0;
}

// 删除身份只来自有效前缀的原事件与所属楼标记；供冻结注入和旧刻度关联复核，不猜语义。
export function qianshiDeletedEvents(reachable) {
  return deletedQianshiEvents(activeMemories(reachable));
}
function deletedQianshiEvents(rows) {
  return rows.flatMap(({ memory }) => {
    const deleted = new Set(memory.qianshiDelta?.deletedEventIds ?? []);
    for (const event of memory.qianshiDelta?.events ?? []) if (deleted.has(event.narrativeEventId)) deleted.add(event.id);
    return (memory.qianshiDelta?.events ?? []).filter(event => deleted.has(event.id))
      .map(event => ({ eventId: event.id, matterId: event.matterId ?? `legacy-singleton:${event.id}` }));
  });
}

export function qianshiFrozenRecallWitness(reachable, scope) {
  const rows = activeMemories(reachable);
  const witness = { events: deletedQianshiEvents(rows) };
  if (!scope || scope.narrativeGeneration !== reachable?.root?.narrativeGeneration
    || !Number.isSafeInteger(scope.throughAssistantSeq) || scope.throughAssistantSeq < 1) return witness;
  const selectedEventIds = new Set(scope.eventIds ?? []), selectedMatterIds = new Set(scope.matterIds ?? []);
  if (!selectedEventIds.size && !selectedMatterIds.size) return witness;
  const floors = new Set(reachable.floors.filter(floor => floor.assistantSeq <= scope.throughAssistantSeq).map(floor => floor.id));
  const timeline = new Map(), status = new Map(), tracking = new Map(), schedules = new Map();
  const deleted = new Set(witness.events.map(event => event.eventId));
  for (const { floor, memory } of rows) {
    const delta = memory.qianshiDelta;
    if (!floors.has(floor.id) || !['ready', 'partial', 'pending'].includes(delta?.status)) continue;
    const mattersOnFloor = new Set();
    const editedTitles = new Set((delta.manualEventOverrides ?? []).filter(item => Object.hasOwn(item, 'title')).map(item => item.eventId));
    for (const event of delta.events) {
      if (!event.matterId || !floors.has(event.sourceFloorId) || deleted.has(event.id)) continue;
      if (event.updatesMatter) mattersOnFloor.add(event.matterId);
      if (event.updatesMatter && selectedMatterIds.has(event.matterId)) {
        const edit = delta.manualEventOverrides?.find(row => row.eventId === event.id);
        if (edit && Object.hasOwn(edit, 'scheduledTime')) schedules.set(event.matterId, edit.scheduledTime);
        else if (event.scheduledTime) schedules.delete(event.matterId);
      }
      if (!selectedEventIds.has(event.id)) continue;
      // 标题有另一次人工修订或事件来源重复时，冻结行后缀的归属不足以核实。
      timeline.set(event.id, timeline.has(event.id) ? null : { eventId: event.id, matterId: event.matterId,
        title: editedTitles.has(event.id) ? null : event.title });
    }
    for (const item of delta.manualMatterStatusOverrides ?? []) if (mattersOnFloor.has(item.matterId)) status.set(item.matterId, item.status);
    for (const item of delta.trackingOverrides ?? []) if (mattersOnFloor.has(item.matterId)) tracking.set(item.matterId, item.following);
  }
  for (const edit of scope.timeEdits ?? []) {
    if (selectedMatterIds.has(edit.matterId) && !schedules.has(edit.matterId) && rows.some(({ floor, memory }) =>
      floors.has(floor.id) && memory.qianshiDelta?.events?.some(event => event.id === edit.originEventId && event.matterId === edit.matterId))) {
      schedules.set(edit.matterId, edit.time);
    }
  }
  const knownTimeline = [...timeline.values()].filter(Boolean);
  for (const row of knownTimeline) selectedMatterIds.add(row.matterId);
  const closedMatterIds = [...selectedMatterIds].filter(matterId => TERMINAL_STATUSES.has(status.get(matterId)));
  witness.manual = { ...(schedules.size ? { schedules: Object.fromEntries(schedules) } : {}), closedMatterIds, stoppedMatterIds: [...selectedMatterIds].filter(matterId => tracking.get(matterId) === false),
    closedTimeline: knownTimeline.filter(row => row.title && TERMINAL_STATUSES.has(status.get(row.matterId))) };
  return witness;
}

// 273复核没有独立存储标记。只读重算其确定性ID，不能按同名标题或任意说明隐藏剧情。
export async function annotateQianshiFollowingReviews(reachable) {
  if (!reachable?.root) return reachable;
  const rows = activeMemories(reachable), floors = new Map((reachable.floors ?? []).map(floor => [floor.id, floor]));
  const events = new Map(rows.flatMap(({ memory }) => (memory.qianshiDelta?.events ?? []).map(event => [event.id, event])));
  const ids = [], deletedIds = new Set(rows.flatMap(({ memory }) => memory.qianshiDelta?.deletedEventIds ?? []));
  for (const { memory } of rows) for (const event of memory.qianshiDelta?.events ?? []) {
    if (deletedIds.has(event.id) || event.continuesFromEventIds?.some(id => deletedIds.has(id))) continue;
    const manual = memory.qianshiDelta.manualEventOverrides?.find(override => override.eventId === event.id);
    if (memory.qianshiDelta.manualEventIds?.includes(event.id) || manual && ['title', 'description', 'object', 'people', 'storyTime', 'scheduledTime'].some(key => Object.hasOwn(manual, key))) continue;
    const match = String(event.description ?? '').normalize('NFKC').match(/^跟进复核\(截至第 ([0-9]+) 个 AI 楼\):/u);
    if (!match || !event.matterId || !event.updatesMatter || typeof event.following !== 'boolean'
      || event.continuesFromEventIds?.length !== 1 || floors.get(event.sourceFloorId)?.assistantSeq !== Number(match[1])) continue;
    const prior = events.get(event.continuesFromEventIds[0]);
    if (!prior?.updatesMatter || prior.matterId !== event.matterId
      || !memory.qianshiDelta.relations.some(relation => relation.type === 'progress' && relation.fromEventId === prior.id && relation.toEventId === event.id)) continue;
    const statuses = manual && Object.hasOwn(manual, 'status') ? ['planned', 'inProgress', 'completed', 'cancelled', 'occurred', 'unknown'] : [event.status];
    for (const status of statuses) if (event.id === await deterministicUuid(['qianshi-followup-v1', event.sourceFloorId, event.matterId, prior.id, status, event.following])) {
      ids.push(event.id); break;
    }
  }
  if (Array.isArray(reachable.followingReviewEventIds) && reachable.followingReviewEventIds.length === ids.length
    && ids.every((id, index) => reachable.followingReviewEventIds[index] === id)) return reachable;
  return { ...reachable, followingReviewEventIds: ids };
}

// 旧版分项影响复制候选标题，只有该事项自己的说明记录了新进展。
// 保留原事件供编辑、追溯。完整投影与逐楼候选共用同一个当前标题。
function projectedProgressTitle(event, events) {
  if (!event.narrativeEventId || event.manuallyCreated || event.titleManuallyEdited || !event.continuesFromEventIds.length) return event.title;
  const parent = events.get(event.continuesFromEventIds[0]);
  if (!parent || parent.matterId !== event.matterId || parent.title !== event.title || parent.manuallyCreated
    || parent.titleManuallyEdited || !event.description || event.description === parent.description
    || event.description.startsWith('事项状态：')) return event.title;
  return clean(event.description, 500);
}

function matterQianshiEvent(event, events) {
  const seen = new Set();
  while (event?.followingReviewOfEventId && !seen.has(event.id)) { seen.add(event.id); event = events.get(event.followingReviewOfEventId); }
  return event;
}

function narrativeQianshiEvent(event, events) {
  const seen = new Set();
  while ((event?.followingReviewOfEventId || event?.narrativeEventId) && !seen.has(event.id)) {
    seen.add(event.id); event = events.get(event.followingReviewOfEventId ?? event.narrativeEventId);
  }
  return event;
}

export function projectQianshiGraph(reachable, options) {
  return qianshiGraphSteps(reachable, options, false).next().value;
}

// Same ordering, calendar, event identities and conflict rules. Only the
// foreground time projection consumes checkpoints between completed groups.
export async function projectTimedQianshiGraph(reachable, options, check) {
  const turn = recallTurn(check.pause), steps = qianshiGraphSteps(reachable, options, true);
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  let start = now();
  while (!check.cancelled()) {
    const step = steps.next();
    if (step.done) return step.value;
    if (now() - start >= 6 && !globalThis.document?.hidden) {
      await turn();
      start = now();
    }
  }
  return null;
}

function* qianshiGraphSteps(reachable, { identityProjection = null, progressCharacters = QIANSHI_PROGRESS_CHARACTER_BUDGET,
  calendar = reachable?.calendar ?? null, partition = null } = {}, sliced) {
  const graph = new MultiDirectedGraph({ allowSelfLoops: false });
  const orderGraph = new DirectedGraph({ allowSelfLoops: false });
  const progressGraph = new DirectedGraph({ allowSelfLoops: false });
  const floors = reachable?.floors ?? [];
  const floorById = new Map(floors.map(floor => [floor.id, floor]));
  // Only a fully parsed ISO day in the default calendar is independent of
  // its anchor. Still walk every floor, including relative dates and edits.
  let lastDay;
  const floorTimes = yield* storyTimeSteps(reachable?.floorMemories ?? [], floors, (raw, anchor) => {
    if (lastDay && raw === lastDay.date) return { ...lastDay };
    const time = projectQianshiTime(raw, anchor, calendar);
    if (calendar == null && typeof raw === 'string' && time.date === raw && /^[1-9]\d{3}-\d{2}-\d{2}$/u.test(raw)) lastDay = time;
    return time;
  }, sliced);
  const directory = buildEntityIdentityDirectory({ entities: reachable?.entities ?? [], identityProjection: normalizeIdentityProjection(identityProjection ?? {}) });
  const entityById = new Map(directory.map(entry => [entry.entityId, entry]));
  const events = [], relations = [], discardedOrderRelations = [], danglingRelationIds = [], danglingContinuationIds = [], degradedFloorIds = new Set();
  const danglingRelations = [], danglingContinuations = [];
  const legacyReviewConflicts = [];
  const eventById = new Map();
  const followingReviewIds = new Set(reachable?.followingReviewEventIds ?? []);
  const eventMemoryFloorById = new Map();
  const relationById = new Map();
  const matterEvents = new Map();
  const sourceIndex = new Map();
  const allRows = [], memoryRows = [], emptyDelta = effectiveQianshiDelta(null);
  for (const { floor, memory } of activeMemories(reachable)) {
    // A missing delta counts towards coverage but cannot contribute events,
    // manual markers or review entries. Keep all explicit deltas, even empty ones.
    const row = { floor, memory, effective: memory.qianshiDelta ? effectiveQianshiDelta(memory) : emptyDelta };
    allRows.push(row);
    if (memory.qianshiDelta) memoryRows.push(row);
    if (sliced && allRows.length % 64 === 0) yield;
  }
  // Manual markers travel with their owning FloorMemory, so branch-prefix replay naturally restores the earlier state.
  const deletedEventIds = new Set(memoryRows.flatMap(({ memory }) => memory.qianshiDelta?.deletedEventIds ?? []));
  for (const { effective } of memoryRows) for (const event of effective.events) if (deletedEventIds.has(event.narrativeEventId)) deletedEventIds.add(event.id);
  const trackingOverrides = new Map(memoryRows.flatMap(({ memory }) => memory.qianshiDelta?.trackingOverrides ?? [])
    .map(item => [item.matterId, item.following]));
  const manualMatterStatusOverrides = new Map(memoryRows.flatMap(({ memory }) => {
    const events = new Set((memory.qianshiDelta?.events ?? []).map(event => event.matterId).filter(Boolean));
    return (memory.qianshiDelta?.manualMatterStatusOverrides ?? []).filter(item => events.has(item.matterId));
  }).map(item => [item.matterId, item.status]));
  const addNode = (id, attributes) => { if (!graph.hasNode(id)) graph.addNode(id, attributes); };
  for (const { floor, memory, effective } of memoryRows) for (const conflict of effective.conflicts) {
    legacyReviewConflicts.push(frozen({ floorId: floor.id, memoryId: memory.id, ...conflict }));
  }
  const formalEventsById = new Map(memoryRows.flatMap(({ effective }) => effective.formalEvents.map(event => [event.id, event])));
  const eventEntries = [
    ...memoryRows.flatMap(row => row.effective.formalEvents.filter(event => !deletedEventIds.has(event.id) && !deletedEventIds.has(event.narrativeEventId)).map(event => ({ ...row, event, review: false }))),
    ...memoryRows.flatMap(row => row.effective.reviewEvents.filter(event => !deletedEventIds.has(event.id) && !deletedEventIds.has(event.narrativeEventId)).map(event => ({ ...row, event, review: true }))),
  ];
  const acceptedReviewEventById = new Map();
  let processed = 0;
  for (const { floor, memory, event: raw, review } of eventEntries) {
    if (sliced && ++processed % 64 === 0) yield;
    if (review) {
      const formal = formalEventsById.get(raw.id), accepted = acceptedReviewEventById.get(raw.id);
      if (formal) {
        if (eventSignature(formal) !== eventSignature(raw)) legacyReviewConflicts.push(frozen({ floorId: floor.id, memoryId: memory.id, kind: 'event', id: raw.id }));
        continue;
      }
      if (accepted) {
        if (eventSignature(accepted.event) !== eventSignature(raw)) legacyReviewConflicts.push(frozen({ floorId: floor.id, memoryId: memory.id, kind: 'event', id: raw.id }));
        continue;
      }
      acceptedReviewEventById.set(raw.id, { event: raw, memoryId: memory.id });
    }
    const aggregate = (memory.sourceFloorIds ?? [memory.floorId]).length > 1;
    const eventData = structuredClone(raw);
    delete eventData.important;
    if (followingReviewIds.has(raw.id)) eventData.followingReviewOfEventId = raw.continuesFromEventIds[0];
    if(memory.qianshiDelta?.manualEventIds?.includes(raw.id)){eventData.manuallyCreated=true;eventData.timeManuallyEdited=true;}
    const manualEventOverride = memory.qianshiDelta?.manualEventOverrides?.find(item => item.eventId === raw.id);
    if (manualEventOverride) {
      for (const key of ['title', 'description', 'object', 'status', 'actionStatus', 'storyTime', 'scheduledTime', 'people']) if (Object.hasOwn(manualEventOverride, key)) {
        eventData[key] = key === 'people' ? structuredClone(manualEventOverride[key]) : manualEventOverride[key];
      }
      if (Object.hasOwn(manualEventOverride, 'status') || Object.hasOwn(manualEventOverride, 'actionStatus')) eventData.statusManuallyEdited = true;
      if (Object.hasOwn(manualEventOverride, 'title')) eventData.titleManuallyEdited = true;
      if (Object.hasOwn(manualEventOverride, 'storyTime')) eventData.timeManuallyEdited = true;
      if (Object.hasOwn(manualEventOverride, 'scheduledTime')) eventData.scheduleManuallyEdited = true;
    }
    eventData.continuesFromEventIds = eventData.continuesFromEventIds.filter(id => !deletedEventIds.has(id));
    const sourceFloor = floorById.get(raw.sourceFloorId);
    const assistantSeq = aggregate ? sourceFloor?.assistantSeq ?? null : floor.assistantSeq;
    const event = frozen({ ...eventData, floorMemoryId: memory.id, assistantSeq,
      parsedStoryTime: sourceTimeFor(eventData, floorTimes.get(floor.id), { aggregate, calendar }) });
    if (eventById.has(event.id)) continue;
    sourceIndex.set(event.id, events.length);
    eventById.set(event.id, event); events.push(event);
    eventMemoryFloorById.set(event.id, memory.floorId);
    addNode(eventNode(event.id), { kind: 'event', value: event });
    progressGraph.addNode(eventNode(event.id), { value: event });
    const lineId = event.matterId ?? `legacy-singleton:${event.id}`;
    matterEvents.set(lineId, [...(matterEvents.get(lineId) ?? []), event]);
    addNode(matterNode(lineId), { kind: 'matter', matterId: lineId, synthetic: event.matterId === null });
    graph.addDirectedEdgeWithKey(`matter-progress:${lineId}:${event.id}`, matterNode(lineId), eventNode(event.id), { type: 'matterProgress' });
    for (const person of event.people) {
      const stable = person.entityId ?? `label:${person.name}`;
      const edgeKey = `participates:${stable}:${event.id}`;
      addNode(personNode(stable), { kind: 'person', entityId: person.entityId, name: entityById.get(person.entityId)?.displayName ?? person.name });
      if (!graph.hasEdge(edgeKey)) graph.addDirectedEdgeWithKey(edgeKey, personNode(stable), eventNode(event.id), { type: 'participates' });
    }
    orderGraph.addNode(eventNode(event.id), { value: event });
  }
  for (const event of events) for (const sourceId of event.continuesFromEventIds) if (!eventById.has(sourceId)) {
    danglingContinuationIds.push(`${event.id}:${sourceId}`);
    const memoryFloorId = eventMemoryFloorById.get(event.id);
    danglingContinuations.push(frozen({ floorId: event.sourceFloorId, memoryFloorId, eventId: event.id, sourceEventId: sourceId }));
    degradedFloorIds.add(memoryFloorId);
  }
  const formalRelationsById = new Map(memoryRows.flatMap(({ effective }) => effective.formalRelations.map(relation => [relation.id, relation])));
  const acceptedReviewRelationById = new Map();
  const relationEntries = [
    ...memoryRows.flatMap(row => row.effective.formalRelations.filter(relation => !deletedEventIds.has(relation.fromEventId) && !deletedEventIds.has(relation.toEventId)).map(relation => ({ ...row, relation, review: false }))),
    ...memoryRows.flatMap(row => row.effective.reviewRelationEntries.filter(({ relation }) => !deletedEventIds.has(relation.fromEventId) && !deletedEventIds.has(relation.toEventId)).map(entry => ({ ...row, ...entry, review: true }))),
  ];
  for (const { memory, floor, relation, review, ownerEventId, ownerEventSignature } of relationEntries) {
      if (review) {
        const formalOwner = formalEventsById.get(ownerEventId), acceptedOwner = acceptedReviewEventById.get(ownerEventId);
        const ownerAccepted = formalOwner && eventSignature(formalOwner) === ownerEventSignature
          || acceptedOwner && eventSignature(acceptedOwner.event) === ownerEventSignature;
        if (!ownerAccepted) continue;
        const formal = formalRelationsById.get(relation.id), accepted = acceptedReviewRelationById.get(relation.id);
        if (formal) {
          if (relationSignature(formal) !== relationSignature(relation)) legacyReviewConflicts.push(frozen({ floorId: floor.id, memoryId: memory.id, kind: 'relation', id: relation.id }));
          continue;
        }
        if (accepted) {
          if (relationSignature(accepted.relation) !== relationSignature(relation)) legacyReviewConflicts.push(frozen({ floorId: floor.id, memoryId: memory.id, kind: 'relation', id: relation.id }));
          continue;
        }
        acceptedReviewRelationById.set(relation.id, { relation, memoryId: memory.id });
      }
      if (!eventById.has(relation.fromEventId) || !eventById.has(relation.toEventId)) {
        danglingRelationIds.push(relation.id); danglingRelations.push(frozen({ floorId: memory.floorId, relationId: relation.id,
          fromEventId: relation.fromEventId, toEventId: relation.toEventId, reason: 'missing-event' }));
        degradedFloorIds.add(memory.floorId); continue;
      }
      const fromEvent = eventById.get(relation.fromEventId), toEvent = eventById.get(relation.toEventId);
      if (relation.type === 'progress' && (!fromEvent.matterId || fromEvent.matterId !== toEvent.matterId || !toEvent.updatesMatter)) {
        danglingRelationIds.push(relation.id); danglingRelations.push(frozen({ floorId: memory.floorId, relationId: relation.id,
          fromEventId: relation.fromEventId, toEventId: relation.toEventId, reason: 'invalid-progress' }));
        degradedFloorIds.add(memory.floorId); continue;
      }
      const previous = relationById.get(relation.id);
      if (previous && (previous.type !== relation.type || previous.fromEventId !== relation.fromEventId || previous.toEventId !== relation.toEventId)) {
        throw qianshiError('QIANSHI_RELATION_ID_CONFLICT', 'relations');
      }
      relationById.set(relation.id, relation);
  }
  for (const relation of relationById.values()) {
    const value = frozen({ ...structuredClone(relation) });
    relations.push(value);
    graph.addDirectedEdgeWithKey(`relation:${relation.id}`, eventNode(relation.fromEventId), eventNode(relation.toEventId), { type: relation.type, certainty: relation.certainty });
    if (relation.type === 'progress' && !progressGraph.hasDirectedEdge(eventNode(relation.fromEventId), eventNode(relation.toEventId))) {
      progressGraph.addDirectedEdgeWithKey(`progress:${relation.id}`, eventNode(relation.fromEventId), eventNode(relation.toEventId), { relationId: relation.id });
    }
    if (relation.type === 'before') {
      const from = eventNode(relation.fromEventId), to = eventNode(relation.toEventId);
      if (!orderGraph.hasDirectedEdge(from, to) && !willCreateCycle(orderGraph, from, to)) orderGraph.addDirectedEdgeWithKey(`order:${relation.id}`, from, to, { relationId: relation.id });
      else discardedOrderRelations.push(relation.id);
    }
  }
  const timeGroup = value => value?.calendar ? `calendar:${calendarKey(value.calendar)}:${value.year === null ? 'yearless' : 'dated'}` : Number.isInteger(value?.day) ? 'absolute'
    : value?.monthIdentity ? `named:${value.monthIdentity}`
      : value?.year === null && Number.isInteger(value?.month) ? 'month-day' : null;
  const timedGroups = new Map();
  for (const event of events) {
    const key = timeGroup(event.parsedStoryTime);
    if (key) {
      const group = timedGroups.get(key);
      if (group) group.push(event);
      else timedGroups.set(key, [event]);
    }
  }
  const sameTimedDate = (left, right) => {
    if (Number.isInteger(left?.day) && Number.isInteger(right?.day)) return left.day === right.day;
    if (left?.monthIdentity || right?.monthIdentity) return left?.monthIdentity === right?.monthIdentity
      && left?.monthDay === right?.monthDay && left?.weekOrdinal === right?.weekOrdinal && left?.weekday === right?.weekday;
    if (Number.isInteger(left?.month) && Number.isInteger(right?.month)) return left.month === right.month && left.monthDay === right.monthDay;
    if (Number.isInteger(left?.monthDay) && Number.isInteger(right?.monthDay)) return left.monthDay === right.monthDay
      && left.weekOrdinal === right.weekOrdinal && left.weekday === right.weekday;
    return false;
  };
  let timeBoundaryIndex = 0;
  for (const values of timedGroups.values()) {
    const sortableTime = value => Number.isInteger(value?.day) ? value.day : Number.isInteger(value?.calendarOrdinal) ? value.calendarOrdinal
      : Number.isInteger(value?.month) && Number.isInteger(value?.monthDay) && !value?.monthIdentity
        ? GREGORIAN_MONTH_DAYS.slice(0, value.month - 1).reduce((sum, days) => sum + days, 0) + value.monthDay
        : Number.isInteger(value?.monthDay) ? value.monthDay
          : Number.isInteger(value?.weekOrdinal) ? value.weekOrdinal * 7 : 0;
    values.sort((left, right) => {
      const a = left.parsedStoryTime, b = right.parsedStoryTime;
      return sortableTime(a) - sortableTime(b)
        || (a.minute ?? 0) - (b.minute ?? 0) || left.id.localeCompare(right.id);
    });
    const timeBuckets = [];
    for (const event of values) {
      const current = timeBuckets.at(-1), representative = current?.[0];
      if (representative && sameTimedDate(representative.parsedStoryTime, event.parsedStoryTime)) current.push(event);
      else timeBuckets.push([event]);
    }
    for (let index = 1; index < timeBuckets.length; index += 1) {
      const earlier = timeBuckets[index - 1], later = timeBuckets[index];
      if (!comparableBefore(earlier[0].parsedStoryTime, later[0].parsedStoryTime)) continue;
      const earlierNodes = earlier.map(event => eventNode(event.id)), laterNodes = later.map(event => eventNode(event.id));
      const earlierSet = new Set(earlierNodes), pairCount = earlier.length * later.length;
      if (pairCount > earlier.length + later.length && !reachesAny(orderGraph, laterNodes, earlierSet)) {
        const boundary = `time-boundary:${timeBoundaryIndex++}`;
        orderGraph.addNode(boundary, { kind: 'time-boundary' });
        for (const from of earlierNodes) orderGraph.addDirectedEdge(from, boundary, { relationId: null, inferredFromExplicitTime: true });
        for (const to of laterNodes) orderGraph.addDirectedEdge(boundary, to, { relationId: null, inferredFromExplicitTime: true });
        continue;
      }
      for (const event of earlier) for (const next of later) {
        const from = eventNode(event.id), to = eventNode(next.id);
        if (!orderGraph.hasDirectedEdge(from, to) && !willCreateCycle(orderGraph, from, to)) {
          orderGraph.addDirectedEdgeWithKey(`time:${event.id}:${next.id}`, from, to, { relationId: null, inferredFromExplicitTime: true });
        }
      }
    }
  }
  const topologicalIds = stableTopologicalOrder(orderGraph, sourceIndex).map(event => event.id);
  const topologicalRank = new Map(topologicalIds.map((id, index) => [id, index]));
  events.sort((left, right) => (topologicalRank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (topologicalRank.get(right.id) ?? Number.MAX_SAFE_INTEGER)
    || left.assistantSeq - right.assistantSeq || left.id.localeCompare(right.id));
  const matterDtos = [];
  for (const [matterId, values] of matterEvents) {
    const advancing = values.filter(event => event.updatesMatter);
    const { records, current } = deriveQianshiLine(values, sourceIndex);
    // 历史进展边只作证据；事项状态取最后一条有效接续记录（无接续时取最后记录），人工整线状态优先。
    const representative = matterQianshiEvent(current ?? records.at(-1), eventById) ?? records.at(-1);
    const origin = [...(advancing.length ? advancing : records)].sort((left, right) => left.assistantSeq - right.assistantSeq || left.id.localeCompare(right.id))[0];
    const synthetic = values.every(event => event.matterId === null);
    const trackingOverride = synthetic ? null : trackingOverrides.has(matterId) ? trackingOverrides.get(matterId) : null;
    const manualStatusOverride = synthetic ? null : manualMatterStatusOverrides.get(matterId) ?? null;
    const currentStatus = manualStatusOverride ?? current?.status ?? representative.status;
    const following = current ? ((manualStatusOverride && TERMINAL_STATUSES.has(manualStatusOverride)
      || current.statusManuallyEdited && TERMINAL_STATUSES.has(current.status))
      ? false : trackingOverride ?? current.following ?? !TERMINAL_STATUSES.has(currentStatus)) : false;
    const schedule = matterSchedule(representative, records);
    const manualSchedule = hasManualSchedule(schedule);
    const timeOverride = reachable.recallSchedules?.[matterId];
    const scheduledTime = manualSchedule ? schedule.scheduledTime : timeOverride ? timeOverride.time : schedule.scheduledTime;
    matterDtos.push(frozen({ matterId, synthetic, title: projectedProgressTitle(representative, eventById), object: representative.object, status: currentStatus,
      manualStatusOverride, currentStatusManuallyEdited: Boolean(current?.statusManuallyEdited), currentEventId: current?.id ?? null, currentNarrativeEventId: representative?.id ?? null, trackingOverride, following,
      people: frozen(representative.people.map(person => frozen({ ...person }))), latestEventIds: frozen(current ? [current.id] : []),
      recordIds: frozen(records.map(event => event.id)), eventIds: frozen(records.map(event => event.id)),
      sourceFloorId: current?.sourceFloorId ?? representative.sourceFloorId, sourceAssistantSeq: current?.assistantSeq ?? representative.assistantSeq,
      storyTime: representative.storyTime, parsedStoryTime: representative.parsedStoryTime, narrativeSourceFloorId: representative.sourceFloorId, narrativeSourceAssistantSeq: representative.assistantSeq, scheduledTime,
      ...(manualSchedule ? { scheduleManuallyEdited: true, scheduleEventId: schedule.id } : !timeOverride && schedule.scheduleChange ? {
        scheduleChange: schedule.scheduleChange, scheduleAnchor: schedule.parsedStoryTime, scheduleAssistantSeq: schedule.assistantSeq,
        priorSchedules: priorMatterSchedules(records, schedule),
      } : {}), description: representative.description,
      origin: frozen({ eventId: origin.id, title: origin.title, description: origin.description, object: origin.object, status: origin.status, storyTime: origin.storyTime, parsedStoryTime: origin.parsedStoryTime, scheduledTime: origin.scheduledTime,
        sourceFloorId: origin.sourceFloorId, sourceAssistantSeq: origin.assistantSeq, ...(origin.manuallyCreated?{manuallyCreated:true}:{}) }) }));
  }
  matterDtos.sort((left, right) => Number(!left.following) - Number(!right.following)
    || Number(TERMINAL_STATUSES.has(left.status)) - Number(TERMINAL_STATUSES.has(right.status))
    || right.sourceAssistantSeq - left.sourceAssistantSeq || left.matterId.localeCompare(right.matterId));
  const progressLines = [], progressEventIds = [], progressMatterIds = [];
  for (const matter of matterDtos) {
    if (!matter.following) continue;
    const marker = matter.status === 'completed' && matter.trackingOverride === true ? '已完成，仍关注'
      : TERMINAL_STATUSES.has(matter.status) ? '刚完成' : matter.status === 'planned' ? '待办' : '进行中';
    const time = scheduledTimeText(matter) || matter.storyTime;
    const line = `- [${marker}] ${matter.title}${matter.object ? `（${matter.object}）` : ''}${time ? `；时间：${time}` : ''}${matter.title === matter.description ? '' : `：${matter.description}`}`;
    if (progressLines.join('\n').length + line.length > Math.max(0, progressCharacters)) continue;
    progressLines.push(line); progressMatterIds.push(matter.matterId); progressEventIds.push(...matter.latestEventIds);
  }
  const currentProgress = frozen({ text: progressLines.length ? ['[当前剧情进度]', ...progressLines].join('\n') : '', characterCount: progressLines.join('\n').length,
    eventIds: frozen([...new Set(progressEventIds)]), matterIds: frozen(progressMatterIds) });
  const migration = partition ?? migrationPartition(reachable);
  const coverageFloors = floors.filter(floor => !isMemoryExcludedFloor(floor, null, reachable?.checkpoint, { frozen: migration.isFrozenFloor(floor.id) }));
  const coverageFloorIds = new Set(coverageFloors.map(floor => floor.id));
  const coverageRows = allRows.filter(row => coverageFloorIds.has(row.floor.id));
  const statusRows = rows => rows.map(({ floor, memory, effective }) => {
    return { floorId: floor.id, status: memory.qianshiDelta?.status ?? 'unprocessed', hasEvents: effective.events.length > 0,
      unfinished: hasUnfinishedQianshiHistory(memory), associationReview: hasQianshiAssociationReview(memory),
      legacyPendingOnly: memory.qianshiDelta?.status === 'pending' && effective.formalEvents.length === 0 && effective.reviewEvents.length > 0 };
  });
  const coverageFor = (rows, floorCount) => {
    const eligibleStatuses = statusRows(rows), deltaStatuses = eligibleStatuses.map(value => value.status);
    const completeFloorIds = eligibleStatuses.filter(value => !value.unfinished);
    return { eligibleFloors: rows.length,
      readyFloors: deltaStatuses.filter(status => status === 'ready').length,
      emptyFloors: deltaStatuses.filter(status => status === 'empty').length,
      completeFloors: completeFloorIds.length,
      associationReviewFloors: eligibleStatuses.filter(value => value.hasEvents && value.associationReview).length,
      partialFloors: eligibleStatuses.filter(value => value.status === 'partial' && value.unfinished && !degradedFloorIds.has(value.floorId)).length,
      pendingFloors: eligibleStatuses.filter(value => ['pending', 'unprocessed'].includes(value.status) && !value.legacyPendingOnly).length,
      degradedFloors: new Set(eligibleStatuses.filter(value => degradedFloorIds.has(value.floorId)).map(value => value.floorId)).size,
      unavailableFloors: floorCount - rows.length };
  };
  const globalCoverage = coverageFor(coverageRows, coverageFloors.length);
  let processableCoverage;
  if (migration.frozenFloors.length) {
    const liveFloorIds = new Set(migration.liveFloors.filter(floor => coverageFloorIds.has(floor.id)).map(floor => floor.id));
    processableCoverage = { ...coverageFor(coverageRows.filter(row => liveFloorIds.has(row.floor.id)), liveFloorIds.size),
      frozenFloors: migration.frozenFloors.length };
  } else processableCoverage = { ...globalCoverage, frozenFloors: 0 };
  const coverage = frozen({ ...globalCoverage, processable: frozen(processableCoverage) });
  return frozen({ graph, orderGraph, events: frozen(events), matters: frozen(matterDtos), relations: frozen(relations), currentProgress, coverage,
    deletedEvents: frozen(deletedQianshiEvents(memoryRows).map(frozen)),
    sourceOrderByEventId: frozen(Object.fromEntries(sourceIndex)),
    diagnostics: frozen({ discardedOrderRelations: frozen(discardedOrderRelations), danglingRelationIds: frozen(danglingRelationIds),
      danglingContinuationIds: frozen(danglingContinuationIds), danglingContinuations: frozen(danglingContinuations),
      danglingRelations: frozen(danglingRelations), degradedFloorIds: frozen([...degradedFloorIds]), legacyReviewConflicts: frozen(legacyReviewConflicts), graphNodes: graph.order, graphEdges: graph.size,
      progressNodes: progressGraph.order, progressEdges: progressGraph.size, orderNodes: orderGraph.order, orderEdges: orderGraph.size }) });
}

function relevanceText(value) {
  return clean([...new Set([value.title, value.origin?.title, value.object, value.description]), value.storyTime, value.scheduledTime, ...(value.people ?? []).map(person => person.name)].filter(Boolean).join(' '), 12000).toLocaleLowerCase('zh-CN');
}

const recallQueries = queryContext => [
  { key: 'latestUser', text: clean(queryContext?.latestUserText, 4000) || clean(queryContext?.text, 8000), weight: 0.7 },
  { key: 'recentAssistant', text: clean(queryContext?.recentAssistantText, 4000), weight: 0.2 },
  { key: 'previousUser', text: clean(queryContext?.previousUserText, 4000), weight: 0.1 },
].filter(query => query.text);

function connectedProgressEventIds(seedIds, relations) {
  const adjacent = new Map();
  for (const relation of relations) {
    if (relation.type !== 'progress') continue;
    adjacent.set(relation.fromEventId, [...(adjacent.get(relation.fromEventId) ?? []), relation.toEventId]);
    adjacent.set(relation.toEventId, [...(adjacent.get(relation.toEventId) ?? []), relation.fromEventId]);
  }
  const selected = new Set(seedIds), queue = [...selected];
  while (queue.length) for (const id of adjacent.get(queue.shift()) ?? []) if (!selected.has(id)) {
    selected.add(id); queue.push(id);
  }
  return selected;
}

function representativeEventIds(ids, eventById, maximum = 5) {
  const values = [];
  for (const event of ids.map(id => eventById.get(id)).filter(Boolean)) {
    const prior = values.at(-1);
    if (!prior || clean(prior.title, 500).toLocaleLowerCase('zh-CN') !== clean(event.title, 500).toLocaleLowerCase('zh-CN')) {
      values.push(event); continue;
    }
    if (TERMINAL_STATUSES.has(event.status) || !TERMINAL_STATUSES.has(prior.status)) values[values.length - 1] = event;
  }
  if (values.length <= maximum) return values.map(event => event.id);
  const chosen = new Set([values[0].id, values.at(-1).id]);
  for (const event of values) if (chosen.size < maximum && TERMINAL_STATUSES.has(event.status)) chosen.add(event.id);
  for (let index = values.length - 2; index > 0 && chosen.size < maximum; index -= 1) chosen.add(values[index].id);
  return values.filter(event => chosen.has(event.id)).map(event => event.id);
}

const DAY_PERIOD_SUFFIX = /[\s，,]*(?:凌晨|清晨|拂晓|黎明|早晨|早上|上午|中午|正午|下午|傍晚|黄昏|晚上|夜晚|夜间|夜里|午夜|深夜)$/u;
const CLOCK_ONLY = /^(?:(?:凌晨|清晨|拂晓|黎明|早晨|早上|上午|中午|正午|下午|傍晚|黄昏|晚上|夜晚|夜间|夜里|午夜|深夜)\s*)?(?:[01]?\d|2[0-3])[:：][0-5]\d(?:[:：][0-5]\d)?(?:Z)?$/u;
const STORY_TIME_RANGE = /(?:→|->|⟶|至|到|～|~|—|–|\s+-\s+|(?<=日)\s*-\s*(?=\d)|(?<=:\d{2})\s*-\s*(?=\d{1,2}:[0-5]\d))/u;
const STORY_SECONDS = /(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d[:：]([0-5]\d)(?:Z)?(?=$|[\s，])/u;

function recallTimelineTime(event, calendarOverride = null) {
  const raw = String(event.storyTime || event.parsedStoryTime?.rangeText || event.parsedStoryTime?.raw || '').normalize('NFKC').trim();
  const sortableRaw = raw.replace(DAY_PERIOD_SUFFIX, '').trim();
  const rangeSeparator = STORY_TIME_RANGE.exec(sortableRaw);
  const rangeStart = rangeSeparator ? sortableRaw.slice(0, rangeSeparator.index).trim() : sortableRaw;
  // rangeText 可能继承自楼层锚点；是否为事件范围只看本条原文，避免它盖过事件自己的纯钟点。
  const ranged = Boolean(rangeSeparator);
  const relative = isRelativeStoryTime(rangeStart);
  const calendar = event.parsedStoryTime?.calendar ?? calendarOverride;
  // 楼内已确认日期的纯钟点沿用解析结果；继承来的楼层范围不能覆盖事件原文的纯钟点。
  const anchoredClock = !rangeSeparator && (CLOCK_ONLY.test(sortableRaw) || isStoryClockOnly(sortableRaw)) && event.parsedStoryTime?.date ? event.parsedStoryTime : null;
  const time = ranged ? rangeSeparator && rangeStart ? projectQianshiTime(rangeStart, null, calendar) : null
      : relative && !event.parsedStoryTime?.date ? null
      : relative ? event.parsedStoryTime : anchoredClock ?? (sortableRaw ? projectQianshiTime(sortableRaw, null, calendar) : event.parsedStoryTime);
  const kind = time?.calendar ? `calendar:${calendarKey(time.calendar)}:${time.year === null ? 'yearless' : 'dated'}` : time?.monthIdentity ? `special:${time.monthIdentity}`
    : Number.isInteger(time?.day) ? 'dated' : Number.isInteger(time?.month) && Number.isInteger(time?.monthDay) ? 'month-day' : 'unknown';
  const standardMonth = !time?.monthIdentity && Number.isInteger(time?.month) && Number.isInteger(time?.monthDay);
  return { time, kind, standardMonth, second: rangeStart.match(STORY_SECONDS)?.[1] };
}

function recallTimelineTimeComparator(events) {
  const views = new Map(events.map(event => { const view = recallTimelineTime(event); return [event.id, { ...view, bounds: storyTimeBounds(view.time) }]; }));
  return (left, right) => {
    const a = views.get(left.id), b = views.get(right.id);
    if (!a?.time || !b?.time || a.kind !== b.kind) return 0;
    const distance = timeDistance(a.time, b.time);
    if (distance !== null && distance !== 0) return distance > 0 ? -1 : 1;
    const x = a.bounds, y = b.bounds;
    if (distance !== 0 || !x || !y) return 0;
    if (x.max <= y.min && !(x.min === y.min && x.kind === 'point')) return -1;
    if (y.max <= x.min && !(y.min === x.min && y.kind === 'point')) return 1;
    return 0;
  };
}

function orderRecallTimelineEvents(events, relations) {
  if (events.length < 2) return events;
  const graph = new DirectedGraph({ allowSelfLoops: false });
  const byId = new Map(events.map(event => [event.id, event]));
  events.forEach(event => graph.addNode(event.id));
  const compareTime = recallTimelineTimeComparator(events);
  for (let leftIndex = 0; leftIndex < events.length; leftIndex += 1) for (let rightIndex = leftIndex + 1; rightIndex < events.length; rightIndex += 1) {
    const left = events[leftIndex], right = events[rightIndex];
    const order = compareTime(left, right);
    if (!order) continue;
    const from = order < 0 ? left.id : right.id, to = order < 0 ? right.id : left.id;
    if (!graph.hasDirectedEdge(from, to) && !willCreateCycle(graph, from, to)) graph.addDirectedEdge(from, to);
  }
  for (const relation of relations) {
    if (relation.type !== 'progress' || !byId.has(relation.fromEventId) || !byId.has(relation.toEventId)) continue;
    if (compareTime(byId.get(relation.fromEventId), byId.get(relation.toEventId)) > 0) continue;
    if (!graph.hasDirectedEdge(relation.fromEventId, relation.toEventId)
      && !willCreateCycle(graph, relation.fromEventId, relation.toEventId)) graph.addDirectedEdge(relation.fromEventId, relation.toEventId);
  }
  return topologicalSort(graph).map(id => byId.get(id));
}

const timelineDateTuple = view => {
  const time = view.time;
  if (view.standardMonth && Number.isInteger(time?.year) && Number.isInteger(time?.month) && Number.isInteger(time?.monthDay)) {
    return [time.year, time.month, time.monthDay];
  }
  if (Number.isInteger(time?.day)) return [time.day];
  if (view.standardMonth && Number.isInteger(time?.month) && Number.isInteger(time?.monthDay)) return [time.month, time.monthDay];
  if (Number.isInteger(time?.monthDay)) return [time.monthDay];
  if (Number.isInteger(time?.weekOrdinal) && Number.isInteger(time?.weekday)) {
    return [time.weekOrdinal, time.weekday];
  }
  return null;
};

const compareTuple = (left, right) => {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const order = (left[index] ?? -1) - (right[index] ?? -1);
    if (order) return order;
  }
  return 0;
};

function timelineDateCopy(view, raw) {
  const time = view.time;
  const full = formatStoryTime(time, raw || time?.raw || time?.date) || '时间未明';
  const monthDay = time?.monthDay;
  const day = Number.isInteger(monthDay) ? `${monthDay}日` : full;
  let period = '';
  if (time?.monthIdentity) try {
    const [era, year, month] = JSON.parse(time.monthIdentity);
    period = `${era || ''}${Number.isInteger(year) ? `${year}年` : ''}${month || ''}`;
  } catch { /* Persisted invalid identities keep the original label. */ }
  else if (Number.isInteger(time?.month)) {
    const year = Number.isInteger(time.year) ? `${time.year}年` : '';
    period = `${calendarForYear(time.calendar,time.year)?.prefix ?? ''}${year}${calendarMonthName(time.calendar,time.month,time.year)}`;
  }
  return { day, period, full };
}

function timelineSegmentLabel(segment, groups) {
  if (segment.eraPrefix !== undefined) return `${segment.eraPrefix}纪年`;
  if (segment.id === 'dated') return '完整日期';
  if (segment.id === 'month-day') return '仅月日';
  if (segment.id.startsWith('calendar:')) return segment.yearless ? '仅月日' : '完整日期';
  return clean(groups[0]?.period, 120) || '时间未明确';
}

// 完整年表可将同一具名纪年的数字年月日放在同一排序域；召回仍保留原时间身份分组。
function fullPageTimelineTime(event, calendar = null) {
  let view = recallTimelineTime(event, calendar);
  if (!view.time?.date) {
    const raw = String(event.storyTime || event.parsedStoryTime?.raw || '').normalize('NFKC').trim();
    const separator = STORY_TIME_RANGE.exec(raw), start = separator ? raw.slice(0, separator.index).trim() : raw;
    const prefix = start.match(/^([^，,。：:;；!?！？\n]+?年\s*[^，,。：:;；!?！？\n]+?月\s*(?:初)?[0-9零〇一二两兩三四五六七八九十拾廿卄卅卌]+(?:日|号|號)?)(.*)$/u);
    // 只为完整年表保明确日期；未识别的时刻后缀不参与钟点排序。
    if (prefix && !/^(?:大约|大約|大概|约莫|约|約)/u.test(start)
      && !/^[\s，,（(]*(?:(?:之|以)?[前后後]|左右|上下|大约|大約|大概|约莫|约|約)/u.test(prefix[2])) {
      const dated = recallTimelineTime({ ...event, storyTime: prefix[1] }, calendar);
      if (Number.isInteger(dated.time?.year) && Number.isInteger(dated.time?.monthDay)) {
        view = { ...dated, time: { ...dated.time, raw, minute: null, clock: null }, second: undefined };
      }
    }
  }
  const identity = view.time?.monthIdentity;
  if (!identity || view.time?.calendar) return view;
  try {
    const [era, year, monthName] = JSON.parse(identity);
    const month = /^(?:0?[1-9]|1[0-2])月$/u.test(monthName) ? Number.parseInt(monthName, 10) : null;
    if (typeof era === 'string' && era && Number.isSafeInteger(year) && year > 0
      && month !== null && view.time.month === month && Number.isSafeInteger(view.time.monthDay)) {
      return { ...view, time: { ...view.time, monthIdentity: null }, kind: `era-numeric:${era}`, standardMonth: true, fullPageEra: era };
    }
  } catch { /* Invalid persisted identities keep their existing separate group. */ }
  return view;
}

/** Full-page projection: one parsed key per event, with no pairwise event comparison. */
export function projectQianshiTimeline(projection, calendar = null) {
  const events = Array.isArray(projection?.events) ? projection.events.filter(event => !event.followingReviewOfEventId && !event.narrativeEventId) : [];
  const views = new Map(events.map(event => [event.id, fullPageTimelineTime(event, calendar)]));
  const segmentFor = view => {
    const tuple = timelineDateTuple(view);
    if (!tuple) return null;
    // 固定历法的年序不能与未经用户确认的其他纪年/公历混为同一时间轴。
    if (view.time?.calendar) return view.kind;
    if (view.fullPageEra !== undefined) return view.kind;
    if (view.time?.monthIdentity) return `special:${view.time.monthIdentity}`;
    if (Number.isInteger(view.time?.day)) return 'dated';
    if (view.standardMonth && view.time?.year === null) return 'month-day';
    if (view.standardMonth && Number.isInteger(view.time?.year)) return 'dated';
    return null;
  };
  const eventIndex = new Map(events.map((event, index) => [event.id, index]));
  const segments = new Map(), undatedEventIds = [];
  for (const event of events) {
    const view = views.get(event.id), segmentId = segmentFor(view);
    if (!segmentId) { undatedEventIds.push(event.id); continue; }
    const copy = timelineDateCopy(view, event.storyTime || event.parsedStoryTime?.rangeText), tuple = timelineDateTuple(view);
    if (view.fullPageEra !== undefined) copy.period = `${view.fullPageEra}${view.time.year}年${view.time.month}月`;
    const groupKey = JSON.stringify(tuple);
    let segment = segments.get(segmentId);
    if (!segment) {
      segment = { id: segmentId, ...(view.fullPageEra !== undefined ? { eraPrefix: view.fullPageEra } : {}), firstIndex: eventIndex.get(event.id), hasKnownYear: Number.isInteger(view.time?.year),
        yearless: view.time?.year === null && !view.time?.monthIdentity,
        hasFirstMonth: false, hasLastMonth: false, groups: new Map() };
      segments.set(segmentId, segment);
    } else if (Number.isInteger(view.time?.year)) segment.hasKnownYear = true;
    if (segment.yearless) {
      segment.hasFirstMonth ||= view.time.month === 1;
      segment.hasLastMonth ||= view.time.calendar?.months !== 1 && view.time.month === (view.time.calendar?.months ?? 12);
    }
    let group = segment.groups.get(groupKey);
    if (!group) {
      group = { id: `qianshi-day-${segment.firstIndex}-${segment.groups.size}`, segmentId, tuple, firstIndex: eventIndex.get(event.id), ...copy, eventIds: [] };
      segment.groups.set(groupKey, group);
    }
    group.eventIds.push(event.id);
  }
  for (const segment of segments.values()) for (const group of segment.groups.values()) {
    const sourceIndices = new Map(group.eventIds.map(id => [id, eventIndex.get(id)]));
    const values = group.eventIds.map(id => ({ ...events[eventIndex.get(id)], parsedStoryTime: views.get(id).time }));
    group.eventIds = orderQianshiLineRecords(values, sourceIndices).map(event => event.id);
  }
  const segmentList = [...segments.values()].sort((left, right) => Number(right.hasKnownYear) - Number(left.hasKnownYear)
    || left.firstIndex - right.firstIndex);
  const resultSegments = segmentList.map(segment => {
    const preserveSourceOrder = segment.yearless && segment.hasFirstMonth && segment.hasLastMonth;
    const groups = [...segment.groups.values()].sort((left, right) => preserveSourceOrder
      ? left.firstIndex - right.firstIndex : compareTuple(left.tuple, right.tuple) || left.firstIndex - right.firstIndex);
    const latest = preserveSourceOrder ? null : groups.at(-1);
    const label = timelineSegmentLabel(segment, groups);
    return frozen({ id: segment.id, label, preserveSourceOrder, groups: frozen(groups.map(group => frozen({ id: group.id, key: JSON.stringify(group.tuple), day: group.day,
      period: group.period, full: group.full,
      eventIds: frozen([...group.eventIds]) }))), latestGroupId: latest?.id ?? null });
  });
  const onlySegment = segments.size === 1 ? [...segments.values()][0] : null;
  const yearlessBoundaryAmbiguous = onlySegment?.yearless && onlySegment.hasFirstMonth && onlySegment.hasLastMonth;
  const hasGlobalLatest = resultSegments.length === 1 && undatedEventIds.length === 0 && !yearlessBoundaryAmbiguous;
  return frozen({ segments: frozen(resultSegments), undatedEventIds: frozen(undatedEventIds), hasGlobalLatest,
    globalLatestGroupId: hasGlobalLatest ? resultSegments[0].latestGroupId : null });
}

function recallSelection(projection, queryContext) {
  const eventById = new Map(projection.events.map(event => [event.id, event]));
  const documents = [
    ...projection.matters.filter(matter => !matter.synthetic).map(matter => ({ id: `matter:${matter.matterId}`, text: relevanceText(matter) })),
    ...projection.events.filter(event => !event.followingReviewOfEventId && !event.narrativeEventId).map(event => ({ id: `event:${event.id}`, text: relevanceText(event) })),
  ];
  const ranked = rankRecallDocuments({ documents, queries: recallQueries(queryContext) });
  const rankById = new Map(ranked.map(item => [item.id, item]));
  const strongestScore = Math.max(0, ...ranked.map(item => item.score ?? 0));
  const primaryTerms = new Set(tokenizeRecallText(clean(queryContext?.latestUserText, 4000) || clean(queryContext?.text, 8000)));
  const strongestPrimaryMatches = Math.max(0, ...ranked.map(item => item.branchMatchCounts?.latestUser ?? 0));
  const primaryEvidence = primaryTerms.size > 1 && primaryTerms.size <= 3 ? strongestPrimaryMatches > 1 : true;
  const relevanceThreshold = strongestScore * 0.7;
  const matched = item => primaryEvidence && strongestScore > 0 && (item?.score ?? 0) >= relevanceThreshold
    && Object.values(item.branchMatchCounts ?? {}).some(count => count > 0);
  const eventMatches = new Map(projection.events.map(event => [event.id, rankById.get(`event:${event.id}`)]));
  const matterScores = projection.matters.filter(matter => !matter.synthetic).map(matter => {
    const matterRank = rankById.get(`matter:${matter.matterId}`);
    const eventRanks = (matter.eventIds ?? []).map(id => eventMatches.get(id)).filter(Boolean);
    const bestEvent = eventRanks.sort((left, right) => right.score - left.score)[0] ?? null;
    const best = !bestEvent || (matterRank?.score ?? 0) >= bestEvent.score ? matterRank : bestEvent;
    return { matter, direct: matched(matterRank) || eventRanks.some(matched), score: best?.score ?? 0,
      latestUserScore: best?.branchScores?.latestUser ?? 0 };
  });
  const directMatters = matterScores.filter(item => item.direct)
    .sort((left, right) => right.latestUserScore - left.latestUserScore || right.score - left.score
      || right.matter.sourceAssistantSeq - left.matter.sourceAssistantSeq || left.matter.matterId.localeCompare(right.matter.matterId));
  const pending = matterScores.filter(({ matter }) => matter.following && ['planned', 'inProgress', 'completed'].includes(matter.status))
    .sort((left, right) => Number(right.matter.trackingOverride === true) - Number(left.matter.trackingOverride === true)
      || Number(right.direct) - Number(left.direct) || right.latestUserScore - left.latestUserScore || right.score - left.score
      || right.matter.sourceAssistantSeq - left.matter.sourceAssistantSeq || left.matter.matterId.localeCompare(right.matter.matterId));
  const matterEventIds = matter => {
    const directSeeds = (matter.eventIds ?? []).filter(id => matched(eventMatches.get(id)));
    const matterDirect = matched(rankById.get(`matter:${matter.matterId}`));
    const seeds = matterDirect ? matter.eventIds : directSeeds.length ? directSeeds : [...(matter.latestEventIds ?? []), matter.origin?.eventId].filter(Boolean);
    const connected = connectedProgressEventIds(seeds, projection.relations);
    const ordered = [...new Set((matter.eventIds ?? []).filter(id => connected.has(id)).map(id => narrativeQianshiEvent(eventById.get(id), eventById)?.id).filter(Boolean))];
    const facts = seeds.map(id => narrativeQianshiEvent(eventById.get(id), eventById)?.id).filter(Boolean);
    return representativeEventIds(ordered.length ? ordered : facts, eventById);
  };
  const independent = projection.events.filter(event => event.matterId === null && matched(eventMatches.get(event.id)))
    .sort((left, right) => (eventMatches.get(right.id)?.branchScores?.latestUser ?? 0) - (eventMatches.get(left.id)?.branchScores?.latestUser ?? 0)
      || (eventMatches.get(right.id)?.score ?? 0) - (eventMatches.get(left.id)?.score ?? 0)
      || right.assistantSeq - left.assistantSeq || left.id.localeCompare(right.id));
  return { eventById, matterScores, directMatters, pending, independent, matterEventIds };
}

function eventRecallRow(event, matter = null, order = 0) {
  const historical = matter && matter.currentNarrativeEventId !== event.id;
  return frozen({ eventId: event.id, matterId: event.matterId, assistantSeq: event.assistantSeq,
    matterStatus: historical ? null : matter?.status ?? null, order,
    line: `- ${historical ? '当时记录 · ' : ''}${formatStoryTime(event.parsedStoryTime, event.storyTime)}：${event.title}` });
}
const pendingStatusLine = matter => {
  const source = Number.isSafeInteger(matter.narrativeSourceAssistantSeq) ? `（AI #${matter.narrativeSourceAssistantSeq}）` : '';
  const latestTime = formatStoryTime(matter.parsedStoryTime, matter.storyTime);
  const originTime = formatStoryTime(matter.origin?.parsedStoryTime, matter.origin?.storyTime);
  const origin = originTime !== latestTime ? `。起始记录：${originTime}（AI #${matter.origin.sourceAssistantSeq}）` : '';
  const heading = `${matter.title}${matter.object ? `（${matter.object}）` : ''}`;
  return `- ${heading}${/[。！？.!?]$/u.test(heading) ? '' : '。'}最近剧情记录：${latestTime}${source}${origin}${matter.scheduledTime ? `。计划时间：${scheduledTimeText(matter)}` : ''}。记录状态：${({ planned: '待办', inProgress: '进行中', completed: '已完成' })[matter.status] ?? '未知'}。${matter.trackingOverride === true ? '人工关注：持续追踪' : '跟进选择：持续追踪'}。`;
};
const pendingRecallRow = (matter, assistantSeq = matter.sourceAssistantSeq) => {
  const origin = clean(matter.origin?.description, 4000), latest = clean(matter.description, 4000);
  const context = [latest && latest !== matter.title ? `最近进展：${latest}` : '',
    origin && origin !== latest ? `最初情况（仅供追溯）：${origin}` : ''].filter(Boolean).join(' ');
  return frozen({ matterId: matter.matterId, assistantSeq, manualFollowing: matter.trackingOverride === true,
    line: `${pendingStatusLine(matter)}${context ? ` 上下文：${context}` : ''}` });
};

function recallCurrentMatters(projection, events) {
  return new Map(projection.matters.filter(hasTrackableCurrent).flatMap(matter => {
    const current = events.get(matter.currentEventId);
    return current?.matterId === matter.matterId && current.updatesMatter ? [[matter.matterId, matter]] : [];
  }));
}

function renderQianshiRows(eventRows, pendingRows, characterBudget, pendingHeader = QIANSHI_RECALL_PENDING_HEADER, scopeLine = '') {
  const scopePrefix = [scopeLine, RECALL_KNOWLEDGE_GUIDANCE].filter(Boolean).join('\n\n').trim() + '\n\n';
  const maximumCharacters = Math.max(0, characterBudget - scopePrefix.length);
  const timelineHeader = '[相关时间线]';
  const acceptedPending = new Set(), acceptedTimeline = [], timelineStatus = new Map();
  let pendingLength = 0, timelineLength = 0;
  const statusSuffix = row => row?.matterStatus === 'planned' ? '（事项状态：待办）' : row?.matterStatus === 'inProgress' ? '（事项状态：进行中）' : '';
  const takePending = (limit, rows = pendingRows) => {
    for (const row of rows) {
      if (acceptedPending.has(row.matterId)) continue;
      const added = row.line.length + 1 + (pendingLength ? 0 : pendingHeader.length);
      const saved = statusSuffix(timelineStatus.get(row.matterId)).length;
      if (pendingLength + added + timelineLength - saved + (timelineLength ? 2 : 0) > limit) continue;
      acceptedPending.add(row.matterId);
      pendingLength += added;
      timelineLength -= saved;
      timelineStatus.delete(row.matterId);
    }
  };
  // 人工持续关注先占千事预算，输出仍沿用实际选中 ID 的原顺序。
  takePending(maximumCharacters, pendingRows.filter(row => row.manualFollowing));
  const firstPendingLength = pendingRows.length ? pendingHeader.length + 1 + pendingRows[0].line.length : 0;
  takePending(eventRows.length
    ? Math.min(maximumCharacters, Math.max(Math.floor(maximumCharacters / 3), firstPendingLength))
    : maximumCharacters);
  // 待办没留下时，在最后一条实际保留的时间线上标出状态。后续入选时移走旧后缀。
  const timelineLimit = maximumCharacters - pendingLength - (pendingLength ? 2 : 0);
  for (const row of eventRows) {
    const suffix = row.matterId && !acceptedPending.has(row.matterId) ? statusSuffix(row) : '';
    const next = timelineLength + row.line.length + 1 + (timelineLength ? 0 : timelineHeader.length)
      + suffix.length - statusSuffix(timelineStatus.get(row.matterId)).length;
    if (next > timelineLimit) continue;
    timelineLength = next;
    acceptedTimeline.push(row);
    if (suffix) timelineStatus.set(row.matterId, row);
    else timelineStatus.delete(row.matterId);
  }
  takePending(maximumCharacters);
  const timelineText = acceptedTimeline.length ? [timelineHeader, ...acceptedTimeline.map(row =>
    row === timelineStatus.get(row.matterId) ? row.line + statusSuffix(row) : row.line)].join('\n') : '';
  const keptPending = pendingRows.filter(row => acceptedPending.has(row.matterId));
  const pendingText = keptPending.length ? [pendingHeader, ...keptPending.map(row => row.line)].join('\n') : '';
  const body = [timelineText, pendingText].filter(Boolean).join('\n\n');
  const acceptedText = body ? scopePrefix + body : '';
  const eventIds = acceptedTimeline.map(row => row.eventId);
  const matterIds = keptPending.map(row => row.matterId);
  return frozen({ projectionVersion: QIANSHI_RECALL_PROJECTION_VERSION, text: acceptedText, characterCount: acceptedText.length,
    eventIds: frozen([...new Set(eventIds)]), matterIds: frozen([...new Set(matterIds)]) });
}

function projectSelectedQianshi(projection, eventIds, matterIds, characterBudget, pendingHeader = QIANSHI_RECALL_PENDING_HEADER, scopeLine = null, verifyRows = false) {
  const events = new Map(projection.events.map(event => [event.id, event]));
  const matters = new Map(projection.matters.map(matter => [matter.matterId, matter]));
  const currentByMatter = recallCurrentMatters(projection, events);
  const selectedEvents = [...new Map((eventIds ?? []).map(id => narrativeQianshiEvent(events.get(id), events)).filter(Boolean).map(event => [event.id, event])).values()];
  const eventRows = selectedEvents.map((event, order) => eventRecallRow(event, currentByMatter.get(event.matterId) ?? null, order));
  const pendingRows = [...new Set(matterIds ?? [])].map(id => matters.get(id))
    .filter(matter => matter?.following && ['planned', 'inProgress', 'completed'].includes(matter.status))
    .map(matter => pendingRecallRow(matter, events.get(matter.currentEventId)?.assistantSeq ?? matter.sourceAssistantSeq));
  const safePendingHeader = qianshiRecallPendingHeader(pendingHeader);
  const sourceSequences = [
    ...eventRows.map(row => events.get(row.eventId)?.assistantSeq),
    ...pendingRows.map(row => events.get(matters.get(row.matterId)?.currentEventId)?.assistantSeq),
  ].filter(value => Number.isSafeInteger(value) && value > 0);
  const latestSourceSeq = sourceSequences.length ? Math.max(...sourceSequences) : null;
  const currentScopeLine = latestSourceSeq ? `本轮千事资料来源截至：AI #${latestSourceSeq}。` : '';
  const safeScopeLine = scopeLine === null ? currentScopeLine : typeof scopeLine === 'string' ? scopeLine : '';
  const result = renderQianshiRows(eventRows, pendingRows, characterBudget, safePendingHeader,
    eventRows.length || pendingRows.length ? safeScopeLine : '');
  // 比较原行，不让一条改长的记录挤掉其它行，也不把自动状态后缀当成标题。
  if (!verifyRows) return result;
  return frozen({ ...result, verificationRows: frozen({
    eventIds: frozen(Object.fromEntries(eventRows.map(row => [row.eventId, row.line]))),
    matterIds: frozen(Object.fromEntries(pendingRows.map(row => [row.matterId, row.line]))),
  }) });
}

/** Query-specific prompt projection. Public/detail views remain unchanged. */
export function projectQianshiRecall(reachable, { queryContext = null, identityProjection = null, characterBudget = 4000,
  selectedEventIds = null, selectedMatterIds = null, pendingHeader = QIANSHI_RECALL_PENDING_HEADER, scopeLine = null } = {}) {
  const projection = projectQianshiGraph(reachable, { identityProjection });
  if (Array.isArray(selectedEventIds) || Array.isArray(selectedMatterIds)) {
    return projectSelectedQianshi(projection, selectedEventIds ?? [], selectedMatterIds ?? [], characterBudget, pendingHeader, scopeLine, true);
  }
  const selected = recallSelection(projection, queryContext), eventIds = new Set();
  for (const { matter } of selected.directMatters) for (const id of selected.matterEventIds(matter)) eventIds.add(id);
  for (const event of selected.independent) eventIds.add(event.id);
  const orderedEvents = orderRecallTimelineEvents(projection.events.filter(event => eventIds.has(event.id)), projection.relations);
  return projectSelectedQianshi(projection, orderedEvents.map(event => event.id), selected.pending.map(item => item.matter.matterId), characterBudget);
}

function backgroundLinesFromProjection(projection) {
  const degraded = new Set(projection.diagnostics?.degradedFloorIds ?? []);
  const events = new Map(projection.events.filter(event => !event.followingReviewOfEventId && !degraded.has(event.sourceFloorId)).map(event => [event.id,event]));
  return projection.matters.flatMap(matter => {
    const latest = events.get(matter.currentNarrativeEventId) ?? events.get(matter.currentEventId) ?? events.get(matter.eventIds.at(-1));
    const origin = events.get(matter.origin?.eventId) ?? events.get(matter.eventIds[0]);
    if (!latest || !origin) return [];
    const ids = [...new Set([origin.id,...representativeEventIds(matter.eventIds,events).filter(id=>id!==latest.id),latest.id])];
    return [{lineId:matter.matterId,matterId:matter.synthetic?null:matter.matterId,title:matter.title,status:matter.status,
      following:matter.following,trackingOverride:matter.trackingOverride,records:ids.map(id=>events.get(id)).filter(Boolean).map(event=>({eventId:event.id,floorId:event.sourceFloorId,
        assistantSeq:event.assistantSeq,title:event.id === latest.id ? matter.title : event.title,description:event.description,status:event.actionStatus ?? event.status}))}];
  });
}


export function prepareQianshiRecallCandidates(reachable, { queryContext = null, identityProjection = null,
  characterBudget = QIANSHI_CANDIDATE_CHARACTER_BUDGET } = {}) {
  const projection = projectQianshiGraph(reachable, { identityProjection });
  const selected = recallSelection(projection, queryContext);
  const currentByMatter = recallCurrentMatters(projection, selected.eventById);
  const rowsFor = ids => [...new Set(ids)].map(id => selected.eventById.get(id)).filter(Boolean)
    .map(event => eventRecallRow(event, currentByMatter.get(event.matterId) ?? null));
  const candidates = [], lines = [];
  let usedCharacters = 0;
  const add = candidate => {
    const key = `Q${candidates.length + 1}`;
    const value = frozen({ key, ...candidate });
    const line = JSON.stringify({ key, kind: value.kind, fact: value.fact });
    const characters = usedCharacters + (lines.length ? 1 : 0) + line.length;
    if (characters > Math.max(0, characterBudget)) return;
    candidates.push(value); lines.push(line); usedCharacters = characters;
  };
  for (const { matter } of selected.pending) {
    const currentStatusLine = pendingStatusLine(matter);
    const currentAssistantSeq = selected.eventById.get(matter.currentEventId)?.assistantSeq ?? matter.sourceAssistantSeq;
    const pendingRow = pendingRecallRow(matter, currentAssistantSeq);
    add({ kind: 'pending', fact: { title: matter.title, status: matter.status, people: matter.people.map(person => person.name), object: matter.object, originDescription: matter.origin.description, ...(matter.description !== matter.title ? { description: matter.description } : {}), storyTime: formatStoryTime(matter.parsedStoryTime, matter.storyTime), originStoryTime: formatStoryTime(matter.origin.parsedStoryTime, matter.origin.storyTime), narrativeSourceAssistantSeq: matter.narrativeSourceAssistantSeq, scheduledTime: scheduledTimeText(matter), tracking: matter.trackingOverride === true ? 'manual' : 'automatic', currentStatusLine },
      originSourceAssistantSeq: matter.origin.sourceAssistantSeq,
      sourceFloorIds: frozen([...new Set((matter.eventIds ?? []).map(id => selected.eventById.get(id))
        .filter(event => event && !event.followingReviewOfEventId && !event.narrativeEventId).map(event => event.sourceFloorId).filter(Boolean))]),
      eventIds: frozen([]), matterIds: frozen([matter.matterId]), eventRows: frozen([]), pendingRows: frozen([pendingRow]) });
  }
  for (const { matter } of selected.directMatters) {
    const eventIds = selected.matterEventIds(matter);
    const currentStatus = currentByMatter.get(matter.matterId)?.status;
    add({ kind: 'history', fact: { title: matter.title, ...(currentStatus ? { status: currentStatus } : {}), people: matter.people.map(person => person.name), object: matter.object,
      events: eventIds.map(id => selected.eventById.get(id)).filter(Boolean).map(event => ({ title: event.title, description: event.description,
        storyTime: event.storyTime, actionStatus: event.actionStatus ?? event.status })) },
      eventIds: frozen(eventIds), matterIds: frozen([]), eventRows: frozen(rowsFor(eventIds)), pendingRows: frozen([]) });
  }
  for (const event of selected.independent) add({ kind: 'history', fact: { title: event.title, status: event.actionStatus ?? event.status, people: event.people.map(person => person.name),
    description: event.description, storyTime: event.storyTime, scheduledTime: event.scheduledTime }, eventIds: frozen([event.id]), matterIds: frozen([]),
    eventRows: frozen(rowsFor([event.id])), pendingRows: frozen([]) });
  const candidateEventIds = new Set(candidates.flatMap(candidate => candidate.eventRows.map(row => row.eventId)));
  const timelineOrder = new Map(orderRecallTimelineEvents(projection.events.filter(event => candidateEventIds.has(event.id)),
    projection.relations).map((event, index) => [event.id, index]));
  const orderedCandidates = candidates.map(candidate => frozen({ ...candidate, eventRows: frozen(candidate.eventRows
    .map(row => frozen({ ...row, order: timelineOrder.get(row.eventId) ?? Number.MAX_SAFE_INTEGER }))) }));
  return frozen({ candidates: frozen(orderedCandidates), backgroundLines: frozen(backgroundLinesFromProjection(projection)), stats: frozen({ count: orderedCandidates.length, characters: lines.join('\n').length, budget: characterBudget }) });
}

export function projectQianshiCandidateSelection(candidates, { excludedKeys = [], characterBudget = 4000 } = {}) {
  const excluded = new Set(excludedKeys), eventRows = new Map(), pendingRows = new Map();
  for (const candidate of candidates ?? []) {
    if (excluded.has(candidate.key)) continue;
    for (const row of candidate.eventRows ?? []) if (!eventRows.has(row.eventId)) eventRows.set(row.eventId, row);
    for (const row of candidate.pendingRows ?? []) if (!pendingRows.has(row.matterId)) pendingRows.set(row.matterId, row);
  }
  const selectedEvents = [...eventRows.values()].sort((left, right) => left.order - right.order);
  const selectedPending = [...pendingRows.values()];
  const sourceSequences = [...selectedEvents, ...selectedPending].map(row => row.assistantSeq)
    .filter(value => Number.isSafeInteger(value) && value > 0);
  const latestSourceSeq = sourceSequences.length ? Math.max(...sourceSequences) : null;
  const scopeLine = latestSourceSeq ? `本轮千事资料来源截至：AI #${latestSourceSeq}。` : '';
  return renderQianshiRows(selectedEvents, selectedPending, characterBudget, QIANSHI_RECALL_PENDING_HEADER, scopeLine);
}

function appendQianshiContextCandidates(matters, events, matterById, { canonicalContent = '', precedingUserInput = null,
  characterBudget = QIANSHI_CANDIDATE_CHARACTER_BUDGET, includeEventContextCandidates = false, includeFollowUpIntents = false,
  throughAssistantSeq = 0 } = {}) {
  if (matters.stats.characters >= characterBudget) return matters;
  const contextEvents = events.filter(event => !event.updatesMatter);
  const intentEvents = contextEvents.filter(event => event.following === true && ['planned', 'inProgress'].includes(event.status));
  const intentById = new Map(intentEvents.map(event => [event.id, event]));
  const separated = new Set(events.filter(event => event.updatesMatter && event.matterId)
    .flatMap(event => event.continuesFromEventIds.filter(id => intentById.has(id) && intentById.get(id).matterId !== event.matterId)));
  const branched = new Set(events.map(event => event.narrativeEventId).filter(Boolean));
  const availableIntents = intentEvents.filter(event => {
    const line = matterById.get(event.matterId);
    return !event.narrativeEventId && !branched.has(event.id) && !line?.currentEventId
      && !(event.statusManuallyEdited && TERMINAL_STATUSES.has(event.actionStatus ?? event.status)) && !separated.has(event.id) && line?.trackingOverride !== false
      && !TERMINAL_STATUSES.has(line?.manualStatusOverride)
      && !(line?.currentStatusManuallyEdited && TERMINAL_STATUSES.has(line.status));
  });
  const recentIntents = availableIntents.filter(event => event.assistantSeq > throughAssistantSeq - 8)
    .sort((left, right) => right.assistantSeq - left.assistantSeq || left.id.localeCompare(right.id));
  const query = includeEventContextCandidates ? qianshiCandidateQuery(canonicalContent, precedingUserInput) : '';
  const recentIntentIds = new Set(recentIntents.map(event => event.id));
  const context = query ? contextEvents.filter(event => !recentIntentIds.has(event.id)) : [];
  const ranked = context.length ? rankRecallDocuments({ documents: context.map(event => ({ id: event.id, text: relevanceText(event) })),
    queries: [{ key: 'targetFloor', text: query, weight: 1 }] }) : [];
  const byId = new Map(context.map(event => [event.id, event]));
  const request = [...matters.request], bindings = [...matters.bindings];
  let characters = matters.stats.characters;
  const append = (event, followUpIntent = false) => {
    const key = `candidate-${request.length + 1}`;
    const origin = { title: event.title, description: event.description, storyTime: event.storyTime,
      scheduledTime: event.scheduledTime, sourceAssistantSeq: event.assistantSeq };
    const value = { key, candidateType: 'event', title: event.title, status: event.status,
      ...(followUpIntent ? { followUpIntent: true } : {}), people: event.people.map(person => person.name), object: event.object,
      origin, ...(!followUpIntent ? { latestProgress: { ...origin } } : {}) };
    const next = characters + Number(request.length > 0) + JSON.stringify(value).length;
    if (next > Math.max(0, characterBudget)) return false;
    request.push(frozen(value)); characters = next;
    bindings.push(frozen({ key, kind: 'event', matterId: null, originEventId: event.id, latestEventIds: frozen([event.id]),
      ...(followUpIntent ? { followUpIntent: true, title: event.title, people: event.people, object: event.object } : {}),
      sourceFloorId: event.sourceFloorId, sourceAssistantSeq: event.assistantSeq,
      latestStoryTime: event.storyTime, latestScheduledTime: event.scheduledTime }));
    return true;
  };
  if (includeFollowUpIntents || includeEventContextCandidates) {
    let added = 0;
    for (const event of recentIntents) if (append(event, true) && ++added === 4) break;
  }
  const contextRank = new Map(ranked.filter(item => (item.branchMatchCounts?.targetFloor ?? 0) > 0).map(item => [item.id, item.score]));
  for (const id of [...contextRank.keys()].sort((left, right) => contextRank.get(right) - contextRank.get(left)
    || byId.get(right).assistantSeq - byId.get(left).assistantSeq || left.localeCompare(right))) append(byId.get(id));
  return frozen({ request: frozen(request), bindings: frozen(bindings), stats: frozen({ count: request.length, characters, budget: characterBudget }) });
}

export function prepareQianshiCandidates(reachable, { identityProjection = null, projection: preparedProjection = null, ...options } = {}) {
  const projection = preparedProjection ?? projectQianshiGraph(reachable, { identityProjection });
  const matters = prepareQianshiCandidatesFromMatters(projection.matters.filter(matter => !matter.synthetic && matter.currentEventId), options);
  if (!options.includeEventContextCandidates && !options.includeFollowUpIntents) return matters;
  const degraded = new Set(projection.diagnostics?.degradedFloorIds ?? []);
  const events = projection.events.filter(event => !degraded.has(event.sourceFloorId));
  return appendQianshiContextCandidates(matters, events, new Map(projection.matters.map(matter => [matter.matterId, matter])),
    { ...options, throughAssistantSeq: reachable.floors.at(-1)?.assistantSeq });
}

function qianshiCandidateQuery(canonicalContent, precedingUserInput) {
  return clean([canonicalContent, ...(precedingUserInput?.messages ?? []).map(message => message.content)].join(' '), 24000).toLocaleLowerCase('zh-CN');
}

const terminalPhrases = matter => [...new Set([clean(matter.title, 500), clean(matter.origin?.title, 500), clean(matter.object, 1000)]
  .filter((phrase, index) => phrase && (index < 2 || phrase.length >= 2)).map(phrase => phrase.toLocaleLowerCase('zh-CN')))];

function prepareQianshiCandidatesFromMatters(matters, { canonicalContent = '', precedingUserInput = null, characterBudget = QIANSHI_CANDIDATE_CHARACTER_BUDGET, terminalMatterIds = null } = {}) {
  matters = matters.filter(hasTrackableCurrent);
  const query = clean([canonicalContent, ...(precedingUserInput?.messages ?? []).map(message => message.content)].join(' '), 24000);
  const normalizedQuery = query.toLocaleLowerCase('zh-CN');
  // Following is an attention choice; it cannot reopen a line the user explicitly closed.
  const manuallyClosed = matter => Boolean((matter.manualStatusOverride && TERMINAL_STATUSES.has(matter.manualStatusOverride))
    || (matter.currentStatusManuallyEdited && TERMINAL_STATUSES.has(matter.status)));
  const documents = matters.filter(matter => !manuallyClosed(matter) && matter.following === true)
    .map(matter => ({ id: matter.matterId, text: relevanceText(matter) }));
  const ranked = new Map(rankRecallDocuments({ documents, queries: [{ key: 'targetFloor', text: query, weight: 1 }] }).map(item => [item.id, item]));
  const scored = matters.map(matter => {
    const rank = ranked.get(matter.matterId);
    const unfinished = matter.following === true;
    if (matter.trackingOverride === false) return { matter, relevant: false, score: 0 };
    const terminalReopen = !manuallyClosed(matter) && (terminalMatterIds ? terminalMatterIds.has(matter.matterId)
      : Boolean(normalizedQuery && terminalPhrases(matter).some(phrase => normalizedQuery.includes(phrase))));
    return { matter, relevant: unfinished ? (rank?.branchMatchCounts?.targetFloor ?? 0) > 0 : terminalReopen,
      score: Number(unfinished) * 100000 + (rank?.score ?? 0) * 10000 + matter.sourceAssistantSeq };
  }).filter(item => item.matter.trackingOverride !== false && !manuallyClosed(item.matter)
    && (item.matter.following === true || item.relevant))
    .sort((left, right) => right.score - left.score || left.matter.matterId.localeCompare(right.matter.matterId));
  const request = [], bindings = [], lines = [];
  for (const { matter } of scored) {
    const key = `candidate-${request.length + 1}`;
    const value = { key, candidateType: 'matter', title: matter.title, status: matter.status, following: matter.following,
      ...(matter.trackingOverride === true ? { tracking: 'following' } : {}),
      ...(matter.manualStatusOverride || matter.currentStatusManuallyEdited ? { manualStatus: true } : {}), people: matter.people.map(person => person.name), object: matter.object,
      origin: { title: matter.origin.title, description: matter.origin.description, object: matter.origin.object, status: matter.origin.status, storyTime: matter.origin.storyTime,
        scheduledTime: matter.origin.scheduledTime, sourceAssistantSeq: matter.origin.sourceAssistantSeq, ...(matter.origin.manuallyCreated?{source:'manual'}:{}) },
      latestProgress: { title: matter.title, description: matter.description, storyTime: matter.storyTime,
        scheduledTime: scheduledTimeText(matter), sourceAssistantSeq: matter.sourceAssistantSeq } };
    const line = JSON.stringify(value);
    if (lines.join('\n').length + line.length > Math.max(0, characterBudget)) continue;
    request.push(frozen(value)); lines.push(line);
    bindings.push(frozen({ key, kind: 'matter', title: matter.title, people: matter.people, object: matter.object,
      matterId: matter.matterId, originEventId: matter.origin.eventId,
      latestEventIds: frozen([...matter.latestEventIds]), sourceFloorId: matter.sourceFloorId,
      sourceAssistantSeq: matter.sourceAssistantSeq, latestStoryTime: matter.storyTime, latestScheduledTime: matter.scheduledTime,
      ...(matter.scheduleManuallyEdited ? { scheduleManuallyEdited: true } : matter.scheduleChange ? { scheduleChange: matter.scheduleChange } : {}) }));
  }
  return frozen({ request: frozen(request), bindings: frozen(bindings), stats: frozen({ count: request.length, characters: lines.join('\n').length, budget: characterBudget }) });
}

export function createQianshiCandidateIndex({ projector = projectQianshiGraph } = {}) {
  let snapshot = null;
  const calendarIdentity = reachable => calendarKey(reachable?.calendar ?? null);
  const floorMemoryIds = reachable => {
    const groups = new Map();
    for (const memory of reachable?.floorMemories ?? []) if (memory.recordStatus === 'active') groups.set(memory.floorId, [...(groups.get(memory.floorId) ?? []), memory]);
    return (reachable?.floors ?? []).map(floor => {
      const values = groups.get(floor.id) ?? [];
      const memory = values.length === 1 ? values[0] : null;
      const ambiguousIds = values.length > 1 ? values.map(item => item.id).sort().join(',') : null;
      return [floor.id, memory?.id ?? null, ambiguousIds, floor.assistantSeq];
    });
  };
  const matterCopy = matter => ({ ...matter, people: (matter.people ?? []).map(person => ({ ...person })), latestEventIds: [...(matter.latestEventIds ?? [])],
    recordIds: [...(matter.recordIds ?? matter.eventIds ?? [])], eventIds: [...(matter.recordIds ?? matter.eventIds ?? [])], origin: { ...matter.origin } });
  function updateTerminalIndex(state, matterId, prior, next) {
    if (prior && !prior.following) for (const phrase of state.terminalPhrasesByMatter.get(matterId) ?? []) {
      const postings = phrase.length === 1 ? state.terminalSingleChar : state.terminalBigrams;
      const grams = phrase.length === 1 ? [phrase] : [...new Set(Array.from({ length: phrase.length - 1 }, (_, index) => phrase.slice(index, index + 2)))];
      for (const gram of grams) { const ids = postings.get(gram); ids?.delete(matterId); if (!ids?.size) postings.delete(gram); }
      state.terminalPhrasesByMatter.delete(matterId);
    }
    if (hasTrackableCurrent(next) && !next.following && next.trackingOverride !== false
      && !(next.manualStatusOverride && TERMINAL_STATUSES.has(next.manualStatusOverride))
      && !(next.currentStatusManuallyEdited && TERMINAL_STATUSES.has(next.status))) {
      const phrases = terminalPhrases(next);
      state.terminalPhrasesByMatter.set(matterId, phrases);
      for (const phrase of phrases) {
        const postings = phrase.length === 1 ? state.terminalSingleChar : state.terminalBigrams;
        const grams = phrase.length === 1 ? [phrase] : [...new Set(Array.from({ length: phrase.length - 1 }, (_, index) => phrase.slice(index, index + 2)))];
        for (const gram of grams) postings.set(gram, new Set([...(postings.get(gram) ?? []), matterId]));
      }
    }
  }
  const addLineRecord = (matter, event) => {
    const recordIds = [...new Set([...(matter?.recordIds ?? matter?.eventIds ?? []), event.id])];
    const next = { ...matter, recordIds, eventIds: recordIds };
    return next;
  };
  function appendDelta(state, floor, memory, floorSeq, floorTimes, calendar) {
    const delta = memory?.qianshiDelta;
    // 有删除标记时回建统一完整投影，避免另算删除后接续而造成热/冷候选差异。
    if (delta?.deletedEventIds?.length) return false;
    const effective = effectiveQianshiDelta(memory);
    if (effective.reviewEvents.length || effective.reviewRelations.length) return false;
    if (!delta || !['ready', 'partial', 'pending'].includes(delta.status)) return true;
    const aggregate = (memory.sourceFloorIds ?? [memory.floorId]).length > 1;
    const affected = new Set();
    for (const event of effective.events) {
      if (state.events.has(event.id)) continue;
      const assistantSeq = aggregate ? floorSeq.get(event.sourceFloorId) ?? null : floor.assistantSeq;
      const manualEventOverride = delta.manualEventOverrides?.find(item => item.eventId === event.id);
      const projectedEvent = { ...event, ...(delta.manualEventIds?.includes(event.id)?{manuallyCreated:true,timeManuallyEdited:true}:{}), ...(manualEventOverride ? Object.fromEntries(
        ['title', 'description', 'object', 'status', 'actionStatus', 'storyTime', 'scheduledTime'].filter(key => Object.hasOwn(manualEventOverride, key)).map(key => [key, manualEventOverride[key]])) : {}),
        ...(manualEventOverride && Object.hasOwn(manualEventOverride, 'people') ? { people: structuredClone(manualEventOverride.people) } : {}),
        ...(manualEventOverride && (Object.hasOwn(manualEventOverride, 'status') || Object.hasOwn(manualEventOverride, 'actionStatus')) ? { statusManuallyEdited: true } : {}),
        ...(manualEventOverride && Object.hasOwn(manualEventOverride, 'title') ? { titleManuallyEdited: true } : {}),
        ...(manualEventOverride && Object.hasOwn(manualEventOverride, 'storyTime') ? { timeManuallyEdited: true } : {}),
        ...(manualEventOverride && Object.hasOwn(manualEventOverride, 'scheduledTime') ? { scheduleManuallyEdited: true } : {}), assistantSeq };
      projectedEvent.parsedStoryTime = sourceTimeFor(projectedEvent, floorTimes.get(floor.id), { aggregate, calendar });
      state.events.set(event.id, projectedEvent);
      state.sourceOrder.set(event.id, state.nextSourceOrder++);
      if (!event.matterId) continue;
      state.eventsByMatter.set(event.matterId, [...(state.eventsByMatter.get(event.matterId) ?? []), projectedEvent]);
      const prior = state.matters.get(event.matterId);
      const current = prior ?? { matterId: event.matterId, origin: { eventId: event.id, title: projectedEvent.title, description: projectedEvent.description, object: projectedEvent.object, status: projectedEvent.status,
        storyTime: projectedEvent.storyTime, scheduledTime: projectedEvent.scheduledTime, sourceFloorId: event.sourceFloorId, sourceAssistantSeq: assistantSeq, ...(projectedEvent.manuallyCreated?{manuallyCreated:true}:{}) },
        title: projectedEvent.title, object: projectedEvent.object, status: projectedEvent.status, currentEventId: null, people: [], latestEventIds: [], recordIds: [], eventIds: [], _frontier: [] };
      if (!prior) current.manualStatusOverride = delta.manualMatterStatusOverrides?.find(item => item.matterId === event.matterId)?.status ?? null;
      current.trackingOverride = delta.trackingOverrides?.find(item => item.matterId === event.matterId)?.following ?? prior?.trackingOverride ?? null;
      state.matters.set(event.matterId, addLineRecord(current, projectedEvent));
      affected.add(event.matterId);
    }
    for (const relation of effective.relations) {
      const prior = state.relations.get(relation.id);
      if (prior && (prior.type !== relation.type || prior.fromEventId !== relation.fromEventId || prior.toEventId !== relation.toEventId)) return false;
      state.relations.set(relation.id, relation);
      const from = state.events.get(relation.fromEventId), to = state.events.get(relation.toEventId);
      if (relation.type !== 'progress' || !from || !to || !from.matterId || from.matterId !== to.matterId || !to.updatesMatter) continue;
      if (state.matters.has(to.matterId)) affected.add(to.matterId);
    }
    for (const matterId of affected) {
      const prior = state.matters.get(matterId);
      const lineEvents = state.eventsByMatter.get(matterId) ?? [];
      const { records, current } = deriveQianshiLine(lineEvents, state.sourceOrder);
      const representative = current ?? records.at(-1);
      if (!representative) continue;
      const schedule = matterSchedule(representative, records);
      const manualStatusOverride = prior.manualStatusOverride ?? null;
      const status = manualStatusOverride ?? current?.status ?? representative.status;
      const currentStatusManuallyEdited = Boolean(current?.statusManuallyEdited);
      const next = { ...prior, currentEventId: current?.id ?? null, latestEventIds: current ? [current.id] : [],
        _frontier: current ? [{ id: current.id, assistantSeq: current.assistantSeq }] : [],
        title: projectedProgressTitle(representative, state.events), object: representative.object, status, manualStatusOverride, currentStatusManuallyEdited,
        following: current ? ((currentStatusManuallyEdited && TERMINAL_STATUSES.has(status)
          || manualStatusOverride && TERMINAL_STATUSES.has(manualStatusOverride)) ? false : prior.trackingOverride ?? current.following ?? !TERMINAL_STATUSES.has(status)) : false,
        people: (representative.people ?? []).map(person => ({ ...person })), sourceFloorId: representative.sourceFloorId,
        sourceAssistantSeq: representative.assistantSeq, storyTime: representative.storyTime, scheduledTime: schedule.scheduledTime, scheduleManuallyEdited: hasManualSchedule(schedule),
        scheduleChange: hasManualSchedule(schedule) ? undefined : schedule.scheduleChange, scheduleAnchor: schedule.parsedStoryTime,
        description: representative.description, recordIds: records.map(event => event.id), eventIds: records.map(event => event.id) };
      updateTerminalIndex(state, matterId, prior, next);
      if (!hasTrackableCurrent(prior) || prior.following === true) state.activeMatterIds.delete(matterId);
      if (hasTrackableCurrent(next) && next.following === true
        && !(next.currentStatusManuallyEdited && TERMINAL_STATUSES.has(next.status))
        && !(manualStatusOverride && TERMINAL_STATUSES.has(manualStatusOverride))) state.activeMatterIds.add(matterId);
      state.matters.set(matterId, next);
    }
    return true;
  }
  function matchingTerminalMatterIds(state, query) {
    const candidates = new Set();
    for (let index = 0; index < query.length; index += 1) {
      const single = state.terminalSingleChar.get(query[index]);
      if (single) for (const id of single) candidates.add(id);
      if (index + 1 < query.length) {
        const ids = state.terminalBigrams.get(query.slice(index, index + 2));
        if (ids) for (const id of ids) candidates.add(id);
      }
    }
    const matched = new Set();
    for (const id of candidates) if ((state.terminalPhrasesByMatter.get(id) ?? []).some(phrase => query.includes(phrase))) matched.add(id);
    return matched;
  }
  return Object.freeze({
    prepare(reachable, options = {}) {
      const keys = floorMemoryIds(reachable), root = reachable?.root ?? {};
      const identityKey = storyIdentityKey(options.identityProjection), calendarSignature = calendarIdentity(reachable);
      const reviewKey = JSON.stringify(reachable?.followingReviewEventIds ?? []);
      const extendsLegacyReviewPrefix = snapshot && keys.length > snapshot.keys.length && activeMemories(reachable).some(({ memory }) => {
        const effective = effectiveQianshiDelta(memory);
        return effective.reviewEvents.length > 0 || effective.reviewRelations.length > 0;
      });
      const samePrefix = snapshot && snapshot.chatId === root.chatId && snapshot.generation === root.narrativeGeneration
        && snapshot.identityKey === identityKey && snapshot.keys.length <= keys.length
        && snapshot.calendarIdentity === calendarSignature && snapshot.reviewKey === reviewKey
        && !extendsLegacyReviewPrefix && !(reachable.followingReviewEventIds?.length && keys.length > snapshot.keys.length)
        && snapshot.keys.every((key, index) => key.every((part, partIndex) => part === keys[index][partIndex]));
      if (!samePrefix) {
        const projection = projector(reachable, { identityProjection: options.identityProjection, calendar: reachable?.calendar ?? null });
        const events = new Map(projection.events.map(event => [event.id, event]));
        const sourceOrder = new Map(Object.entries(projection.sourceOrderByEventId ?? Object.fromEntries([...events.keys()].map((id, index) => [id, index])))
          .map(([id, index]) => [id, Number(index)]));
        const eventsByMatter = new Map();
        for (const event of events.values()) if (event.matterId) eventsByMatter.set(event.matterId, [...(eventsByMatter.get(event.matterId) ?? []), event]);
        const matters = new Map(projection.matters.map(matter => [matter.matterId, { ...matterCopy(matter),
          _frontier: matter.latestEventIds.map(id => ({ id, assistantSeq: events.get(id)?.assistantSeq ?? matter.sourceAssistantSeq })) }]));
        snapshot = { chatId: root.chatId, generation: root.narrativeGeneration, identityKey, calendarIdentity: calendarSignature, reviewKey, keys,
          events, relations: new Map(projection.relations.map(relation => [relation.id, relation])), matters, activeMatterIds: new Set(),
          eventsByMatter, degraded: new Set(projection.diagnostics?.degradedFloorIds ?? []), sourceOrder, nextSourceOrder: [...sourceOrder.values()].reduce((maximum, value) => Math.max(maximum, value + 1), 0),
          terminalBigrams: new Map(), terminalSingleChar: new Map(), terminalPhrasesByMatter: new Map() };
        for (const matter of matters.values()) {
          if (!matter.following && matter.trackingOverride !== false) updateTerminalIndex(snapshot, matter.matterId, null, matter);
          if (hasTrackableCurrent(matter) && matter.following === true
            && !(matter.manualStatusOverride && TERMINAL_STATUSES.has(matter.manualStatusOverride))
            && !(matter.currentStatusManuallyEdited && TERMINAL_STATUSES.has(matter.status))) snapshot.activeMatterIds.add(matter.matterId);
        }
      } else if (keys.length > snapshot.keys.length) {
        const memoryById = new Map((reachable.floorMemories ?? []).map(memory => [memory.id, memory]));
        const floorSeq = new Map((reachable.floors ?? []).map(item => [item.id, item.assistantSeq]));
        const floorTimes = storyTimes(reachable.floorMemories ?? [], reachable.floors ?? [],
          (raw, anchor) => projectQianshiTime(raw, anchor, reachable?.calendar ?? null));
        for (let index = snapshot.keys.length; index < keys.length; index += 1) {
          const [, memoryId, ambiguousIds] = keys[index];
          const floor = reachable.floors[index];
          if (ambiguousIds) {
            snapshot = null;
            return this.prepare(reachable, options);
          }
          if (memoryId && !appendDelta(snapshot, floor, memoryById.get(memoryId), floorSeq, floorTimes, reachable?.calendar ?? null)) {
            snapshot = null;
            return this.prepare(reachable, options);
          }
        }
        snapshot.keys = keys;
      }
      const query = qianshiCandidateQuery(options.canonicalContent, options.precedingUserInput);
      const reopened = matchingTerminalMatterIds(snapshot, query);
      const matters = [...snapshot.activeMatterIds].map(id => snapshot.matters.get(id)).filter(Boolean);
      for (const matter of snapshot.matters.values()) if (matter.trackingOverride === true && !matters.some(item => item.matterId === matter.matterId)
        && !(matter.manualStatusOverride && TERMINAL_STATUSES.has(matter.manualStatusOverride))) matters.push(matter);
      for (const id of reopened) matters.push(snapshot.matters.get(id));
      const prepared = prepareQianshiCandidatesFromMatters(matters, { ...options, terminalMatterIds: reopened });
      if (!options.includeFollowUpIntents && !options.includeEventContextCandidates) return prepared;
      const events = [...snapshot.events.values()].filter(event => !snapshot.degraded.has(event.sourceFloorId)
        && event.continuesFromEventIds.every(id => snapshot.events.has(id)));
      return appendQianshiContextCandidates(prepared, events, snapshot.matters, { ...options, throughAssistantSeq: reachable.floors.at(-1)?.assistantSeq });
    },
    invalidate() { snapshot = null; },
  });
}

function packetQianshi(packet) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return undefined;
  for (const key of ['qianshi', '千事', 'timeline', '时间线']) if (Object.hasOwn(packet, key)) return packet[key];
  return undefined;
}

function personDirectory(entities, identityProjection) {
  const entries = buildEntityIdentityDirectory({ entities, identityProjection: normalizeIdentityProjection(identityProjection ?? {}) }).filter(entry => entry.entityType === 'person');
  const byLabel = new Map();
  for (const entry of entries) for (const label of [entry.displayName, ...entry.aliases]) {
    const normalized = clean(label, 500).toLocaleLowerCase('zh-CN');
    if (!normalized) continue;
    byLabel.set(normalized, [...(byLabel.get(normalized) ?? []), entry]);
  }
  return name => {
    const matches = byLabel.get(clean(name, 500).toLocaleLowerCase('zh-CN')) ?? [];
    const unique = [...new Map(matches.map(entry => [entry.entityId, entry])).values()];
    return unique.length === 1 ? unique[0].entityId : null;
  };
}

// 所有入口先把模型的常见字段别名转成同一份关联格式，再校验候选身份。
// 明确的旧式接续和逐项状态可以推进。单独提及候选只建立背景关联。
const QIANSHI_LINK_FIELDS = [['candidateKey', 'candidate_key', 'candidate', 'targetKey', 'target', 'to'], ['kind', 'type']];
export function normalizeQianshiEventLinks(event) {
  const links = list(event?.links).map(value => {
    const link = normalizeModelFields(value, QIANSHI_LINK_FIELDS);
    const status = normalizeQianshiModelStatus(link?.lineStatus ?? link?.status)
      ?? (event?.matter === true ? normalizeQianshiModelStatus(event.lineStatus ?? event.status) : null);
    const implicitProgress = status && status !== 'occurred' && status !== 'unknown';
    return {
      candidateKey: keyText(typeof link === 'string' ? link : link?.candidateKey === MODEL_FIELD_CONFLICT ? '' : link?.candidateKey),
      kind: link?.kind === MODEL_FIELD_CONFLICT ? 'conflict' : keyText(link?.kind).toLowerCase()
        || (implicitProgress ? 'progress' : 'context'),
      ...Object.fromEntries(['status', 'lineStatus', 'actionStatus', 'title', 'description', 'following', 'scheduledTime', 'scheduleChange']
        .filter(key => Object.hasOwn(link ?? {}, key)).map(key => [key, link[key]])),
    };
  });
  if (!links.length) for (const candidateKey of list(event?.continues ?? event?.continuesCandidates ?? event?.relatedCandidates).map(keyText).filter(Boolean)) {
    links.push({ candidateKey, kind: event?.continues || event?.continuesCandidates ? 'progress' : 'context' });
  }
  return [...new Map(links.map(link => [JSON.stringify(link), link])).values()];
}

const isIndependentIntent = candidate => candidate?.kind === 'event' && candidate.followUpIntent === true
  && !candidate.matterId && candidate.latestEventIds?.length === 1 && candidate.latestEventIds[0] === candidate.originEventId;
const independentIntentMatterId = candidate => deterministicUuid(['qianshi-follow-up-intent-v1', candidate.originEventId]);

export async function compileQianshiDelta({ packet, floor, sourceFloorBindings = [], candidateBindings = [], candidateStats = null, entities = [], identityProjection = null, compiledBindings = null, recordBindings = null, compilationIssues = null, now = new Date().toISOString() } = {}) {
  const stats = { count: Number(candidateStats?.count) || 0, characters: Number(candidateStats?.characters) || 0 };
  const sourceByKey = new Map(sourceFloorBindings.map(item => [item.floorKey, item.floorId]));
  const sourceFloorIds = sourceByKey.size ? [...sourceByKey.values()] : [floor.id];
  const pending = reason => validateQianshiDelta({ schemaVersion: QIANSHI_SCHEMA_VERSION, status: 'pending', reason: clean(reason, 500) || '千事字段待补。', compiledAt: now,
    candidateStats: stats, events: [], relations: [] }, { floorIds: sourceFloorIds });
  const qianshi = packetQianshi(packet);
  if (qianshi === undefined) return pending('本次返回未包含千事字段。');
  if (!qianshi || typeof qianshi !== 'object' || Array.isArray(qianshi) || !Array.isArray(qianshi.events)) return pending('千事字段整体格式无效。');
  const candidateByKey = new Map(candidateBindings.map(item => [item.key, item]));
  const recordBindingByKey = new Map((recordBindings ?? []).map(item => [item.key, item]));
  const local = new Map();
  const events = [], relations = [], issues = [];
  let relationLimitReported = false, associationReviewRequired = false;
  // 只读编译回执供重判区分“旧条目引用错误”和不可校验的整份返回，不依赖中文错误文案。
  const addIssue = (index, code, message) => {
    issues.push(message);
    if (Array.isArray(compilationIssues)) compilationIssues.push({ index, code });
  };
  const noteRelationLimit = () => {
    if (relationLimitReported) return;
    relationLimitReported = true;
    addIssue(160, 'QIANSHI_RELATION_LIMIT', '已达到单楼关系整理上限，超出部分未保存。');
  };
  const resolvePerson = personDirectory(entities, identityProjection);
  const eventCompileIssue = (index, error) => {
    const number = index + 1;
    if (error?.code === 'QIANSHI_DELTA_INVALID' && String(error.validationPath ?? '').startsWith('qianshiDelta.events[0]')) return `第 ${number} 件事件超过单条记录的字段上限或格式无效，未保存。`;
    if (error?.code === 'QIANSHI_EVENT_KEY_DUPLICATE') return `第 ${number} 件事件的内部标识与前面重复，未保存。`;
    if (error?.code === 'QIANSHI_EVENT_SOURCE_FLOOR_INVALID') return `第 ${number} 件事件无法对应到原文楼层，未保存。`;
    if (error?.code === 'QIANSHI_EVENT_RECORD_KEY_INVALID') return `第 ${number} 件事件引用了无法对应的旧记录编号，未保存。`;
    if (error?.code === 'QIANSHI_EVENT_STATUS_INVALID') return `第 ${number} 条事件对应的整件事或本次动作状态无法识别，未保存。`;
    if (error?.code === 'QIANSHI_EVENT_INVALID') return `第 ${number} 件事件缺少有效标题或说明，未保存。`;
    return `第 ${number} 件事件未能完成本地整理，原条目未保存。`;
  };
  if (qianshi.events.length > 160) addIssue(160, 'QIANSHI_EVENT_LIMIT', '已达到单楼事件整理上限，超出部分未保存。');
  const input = qianshi.events.slice(0, 160).map(raw => ({ raw, links: normalizeQianshiEventLinks(raw) }));
  const intentUsage = new Map();
  for (const { raw, links } of input) for (const link of links) {
    const candidate = candidateByKey.get(link.candidateKey);
    if (isIndependentIntent(candidate) && (link.kind === 'progress' || link.kind === 'context' && raw?.matter === true)) {
      intentUsage.set(candidate.originEventId, (intentUsage.get(candidate.originEventId) ?? 0) + 1);
    }
  }
  for (const [index, { raw, links: rawLinks }] of input.entries()) {
    if (events.length >= 160) { addIssue(index, 'QIANSHI_EVENT_LIMIT', '已达到单楼事件整理上限，超出部分未保存。'); break; }
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw qianshiError('QIANSHI_EVENT_INVALID', `events[${index}]`);
      const title = clean(raw.title ?? raw.name, 500), description = clean(raw.description ?? raw.summary ?? raw.content, 4000);
      if (!title || !description) throw qianshiError('QIANSHI_EVENT_INVALID', `events[${index}]`);
      const localKey = keyText(raw.key) || `event-${index + 1}`;
      if (recordBindings && /^record-/u.test(localKey) && !recordBindingByKey.has(localKey)) throw qianshiError('QIANSHI_EVENT_RECORD_KEY_INVALID', `events[${index}].key`);
      if (local.has(localKey)) throw qianshiError('QIANSHI_EVENT_KEY_DUPLICATE', `events[${index}].key`);
      const sourceFloorId = sourceByKey.size > 1 ? sourceByKey.get(keyText(raw.sourceFloorKey)) : floor.id;
      if (!sourceFloorId) throw qianshiError('QIANSHI_EVENT_SOURCE_FLOOR_INVALID', `events[${index}].sourceFloorKey`);
      const recordBinding = recordBindingByKey.get(localKey) ?? null;
      // 局部动作没有把握时保留旧判断或标未知，防止展示层回退到整线的完成状态。
      const hasLineStatus = Object.hasOwn(raw, 'lineStatus'), hasStatus = Object.hasOwn(raw, 'status'), hasActionStatus = Object.hasOwn(raw, 'actionStatus');
      const parsedLineStatus = normalizeQianshiModelStatus(raw.lineStatus), parsedStatus = normalizeQianshiModelStatus(raw.status), parsedActionStatus = normalizeQianshiModelStatus(raw.actionStatus);
      const lineStatus = hasLineStatus ? parsedLineStatus : hasStatus ? parsedStatus : 'occurred';
      if (!lineStatus) throw qianshiError('QIANSHI_EVENT_STATUS_INVALID', `events[${index}].status`);
      const optionalAction = (value, scope) => {
        if (value) return value;
        addIssue(index, 'QIANSHI_ACTION_STATUS_INVALID', `第 ${index + 1} 件事件${scope}的局部动作状态无法识别，保留原判断或标为未知。`);
        return recordBinding?.event?.actionStatus ?? 'unknown';
      };
      const actionStatus = hasActionStatus ? optionalAction(parsedActionStatus, '')
        : hasLineStatus && hasStatus ? optionalAction(parsedStatus, '') : null;
      const following = typeof raw.following === 'boolean' ? raw.following : recordBinding?.event?.following;
      if (Object.hasOwn(raw, 'following') && typeof raw.following !== 'boolean') {
        addIssue(index, 'QIANSHI_FOLLOWING_INVALID', `第 ${index + 1} 件事件的跟进判断无效，未采用该字段。`);
      }
      const resolvedLinks = rawLinks.map(link => ({ ...link, candidate: candidateByKey.get(link.candidateKey) }));
      const progressLinks = resolvedLinks.filter(link => link.kind === 'progress');
      const multipleProgress = progressLinks.length > 1;
      let eventAssociationIssue = false;
      const validProgress = [];
      const countsByMatter = new Map();
      for (const link of progressLinks) if (link.candidate?.matterId) countsByMatter.set(link.candidate.matterId, (countsByMatter.get(link.candidate.matterId) ?? 0) + 1);
      for (const link of resolvedLinks) {
        const intent = isIndependentIntent(link.candidate);
        const ownStatus = normalizeQianshiModelStatus(link.lineStatus ?? link.status);
        const actionStatus = normalizeQianshiModelStatus(link.actionStatus);
        let problem = !['progress', 'context'].includes(link.kind) ? '关联类型无法识别' : !link.candidate ? '候选编号不存在'
          : intent && intentUsage.get(link.candidate.originEventId) > 1 ? '同一独立意向的多个判断相互冲突'
          : link.kind === 'progress' && !intent && (!link.candidate.matterId || link.candidate.kind === 'event') ? '一次性事件不能接续为事项' : null;
        if (!problem && link.kind === 'progress') {
          if (intent && (!['completed', 'cancelled'].includes(ownStatus) || link.following !== false || !clean(link.description, 4000)
            || Object.hasOwn(link, 'lineStatus') && Object.hasOwn(link, 'status') && normalizeQianshiModelStatus(link.status) !== ownStatus
            || actionStatus && ![ownStatus, 'occurred'].includes(actionStatus))) problem = '独立意向缺少一致的完成或取消判断';
          else if (countsByMatter.get(link.candidate.matterId) > 1) problem = '同一事项的多个判断相互冲突';
          else if (multipleProgress && !ownStatus) problem = '多个事项缺少各自的状态';
          else if ((Object.hasOwn(link, 'status') || Object.hasOwn(link, 'lineStatus')) && !ownStatus) problem = '事项状态无法识别';
          else if (!ownStatus && (!hasLineStatus && !hasStatus || Object.hasOwn(link, 'actionStatus') && !actionStatus)) problem = '缺少可用的事项状态';
          else if (Object.hasOwn(link, 'following') && typeof link.following !== 'boolean') problem = '跟进判断格式无效';
          else validProgress.push({ ...link, ownStatus, independentIntent: intent,
            actionStatus: Object.hasOwn(link, 'actionStatus') ? optionalAction(actionStatus, `关联 ${link.candidateKey}`) : null });
        }
        if (problem) {
          associationReviewRequired = true; eventAssociationIssue = true;
          addIssue(index, 'QIANSHI_EVENT_REFERENCE_INVALID', `第 ${index + 1} 件事件的 ${link.candidateKey || '未明编号'}：${problem}；场景保留，关联请在“整理”按楼复核。`);
        }
      }
      const id = await deterministicUuid(['qianshi-event-v1', sourceFloorId, localKey, title, description, lineStatus]);
      // recordBindings is supplied only by the trusted stored-event rejudge path; ordinary extraction still derives new IDs.
      const storyTime = clean(raw.storyTime ?? raw.occurredAt, 500) || null;
      const single = !multipleProgress ? validProgress[0] : null;
      const detail = clean(single?.description, 4000);
      // A single link can describe a different result from its scene too.
      // Keep legacy direct updates and already stored record keys one-to-one.
      const storedEffect = recordBinding && single && recordBindings.some(({event}) =>
        event.narrativeEventId === recordBinding.event.id && event.matterId === single.candidate.matterId);
      const scheduledTime = clean(raw.scheduledTime ?? raw.expectedAt ?? raw.dueTime, 500) || null;
      const separateSingle = single && !recordBinding && !eventAssociationIssue && !single.independentIntent
        && (detail && detail !== description || (raw.matter === false || scheduledTime) && single.ownStatus && single.ownStatus !== lineStatus)
        && events.length + input.length - index < 160;
      const separateEffects = storedEffect || separateSingle || multipleProgress || eventAssociationIssue || validProgress.some(link => link.independentIntent);
      // Leave manual dates on their original event, so a later edit or
      // explicit clear remains authoritative in both graph projections.
      const progressSchedule = effect => {
        if (effect.independentIntent || effect.candidate.scheduleManuallyEdited) return { scheduledTime: null };
        if (effect.scheduleChange === 'cleared') return { scheduledTime: null, scheduleChange: 'cleared' };
        const explicitTime = clean(effect.scheduledTime, 500) || (!separateEffects && scheduledTime);
        const change = explicitTime && effect.scheduleChange === 'replaced' ? 'replaced' : null;
        return { scheduledTime: explicitTime || effect.candidate.latestScheduledTime || null, ...(change ? { scheduleChange: change } : {}) };
      };
      const contextLinks = resolvedLinks.filter(item => item.candidate && item.kind === 'context');
      const intendedOrigin = raw.matter === true ? contextLinks.find(item => isIndependentIntent(item.candidate)) : null;
      const link = separateEffects ? null : validProgress[0] ?? intendedOrigin ?? contextLinks[0] ?? null;
      const startsFromIntent = intendedOrigin && link === intendedOrigin;
      // A plan can refer to an older matter for context without advancing it.
      const startsIndependentMatter = startsFromIntent || (link?.kind === 'context' && raw.matter === true
        && raw.following === true && ['planned', 'inProgress'].includes(lineStatus));
      const updatesMatter = startsIndependentMatter || (separateEffects ? false : link ? link.kind === 'progress' : raw.matter === false ? false : raw.matter === true || ['planned', 'inProgress'].includes(lineStatus));
      const eventId = recordBinding?.event?.id ?? id;
      const matterId = separateEffects ? null : startsFromIntent ? await independentIntentMatterId(link.candidate)
        : link && !startsIndependentMatter ? (link.candidate.kind === 'event' ? null : link.candidate.matterId)
          : recordBinding && raw.matter !== true ? null : recordBinding?.preserveMatterIdOnNewLine ? recordBinding.event.matterId
          : await deterministicUuid([recordBinding ? 'qianshi-matter-rejudge-v1' : 'qianshi-matter-v1', eventId,
            recordBinding ? localKey : clean(raw.object, 1000), title]);
      const people = [...new Set(list(raw.people ?? raw.participants).map(value => clean(typeof value === 'string' ? value : value?.name, 500)).filter(Boolean))]
        .map(name => ({ entityId: resolvePerson(name), name }));
      const progressTitle = !recordBinding && link?.kind === 'progress' ? clean(link.title, 500) : '';
      const event = { id: eventId, matterId, updatesMatter, ...(typeof following === 'boolean' ? { following } : {}),
        title: progressTitle || title, description, status: link?.ownStatus ?? lineStatus, ...(link?.kind === 'progress' && link.actionStatus ? { actionStatus: link.actionStatus } : actionStatus ? { actionStatus } : {}), storyTime,
        ...(link?.kind === 'progress' ? progressSchedule(link) : { scheduledTime }), people, object: clean(raw.object ?? raw.subject, 1000) || null,
        sourceFloorId, continuesFromEventIds: [...new Set((link?.candidate.latestEventIds ?? []).slice(0, 1))],
        ...(recordBinding?.event?.narrativeEventId ? { narrativeEventId: recordBinding.event.narrativeEventId } : {}),
        ...(!startsIndependentMatter && typeof link?.following === 'boolean' ? { following: link.following } : {}) };
      if (eventAssociationIssue && recordBinding?.event) {
        const prior = recordBinding.event;
        Object.assign(event, { matterId: prior.matterId, updatesMatter: prior.updatesMatter, status: prior.status,
          continuesFromEventIds: [...prior.continuesFromEventIds] });
        for (const field of ['actionStatus', 'following']) {
          if (Object.hasOwn(prior, field)) event[field] = prior[field]; else delete event[field];
        }
      }
      validateQianshiDelta({ schemaVersion: QIANSHI_SCHEMA_VERSION, status: 'ready', reason: null, compiledAt: now,
        candidateStats: stats, events: [event], relations: [] }, { floorIds: sourceFloorIds });
      events.push(event); local.set(localKey, event);
      let continuation = event;
      if (separateEffects && !storedEffect) for (const effect of validProgress) {
        if (events.length >= 160) { associationReviewRequired = true; addIssue(index, 'QIANSHI_EVENT_LIMIT', '事项影响达到单楼上限，场景已保存，剩余关联请在“整理”按楼复核。'); break; }
        const effectMatterId = effect.independentIntent ? await independentIntentMatterId(effect.candidate) : effect.candidate.matterId;
        const effectId = await deterministicUuid(['qianshi-effect-v1', eventId, effectMatterId]);
        const progressName = clean(effect.title, 500);
        const previousName = clean(effect.candidate.title, 500);
        const impactTitle = progressName && progressName !== previousName
          ? progressName : clean(effect.description, 500) || previousName || title;
        const impact = { ...event, id: effectId, narrativeEventId: event.narrativeEventId ?? eventId, matterId: effectMatterId, updatesMatter: true,
          title: impactTitle,
          description: clean(effect.description, 4000) || (separateSingle && description)
            || `事项状态：${({ planned: '待办', inProgress: '进行中', completed: '已完成', cancelled: '已取消', occurred: '已发生', unknown: '未知' })[effect.ownStatus ?? lineStatus]}。`,
          ...progressSchedule(effect),
          people: effect.candidate.people ?? [], object: effect.candidate.object ?? null,
          status: effect.ownStatus ?? lineStatus,
          continuesFromEventIds: [...new Set((effect.candidate.latestEventIds ?? []).slice(0, 1))] };
        if (!separateSingle || raw.matter !== true) { delete impact.following; delete impact.actionStatus; }
        if (effect.actionStatus) impact.actionStatus = effect.actionStatus;
        if (typeof effect.following === 'boolean') impact.following = effect.following;
        validateQianshiDelta({ schemaVersion: QIANSHI_SCHEMA_VERSION, status: 'ready', reason: null, compiledAt: now,
          candidateStats: stats, events: [impact], relations: [] }, { floorIds: sourceFloorIds });
        events.push(impact);
        if (separateSingle) continuation = impact;
        // The old intention is a source from another line, never a progress edge on this matter.
        if (!effect.independentIntent) for (const priorEventId of impact.continuesFromEventIds) relations.push({ id: await deterministicUuid(['qianshi-relation-v1', 'progress', priorEventId, effectId]), type: 'progress', fromEventId: priorEventId, toEventId: effectId, certainty: 'explicit' });
      }
      // Same-batch progress references follow the unique matter, while
      // ordering and timeline display keep using the scene in local.
      if (Array.isArray(compiledBindings)) compiledBindings.push(Object.freeze({ localKey, event: Object.freeze({ ...continuation }) }));
      if (updatesMatter && link?.kind === 'progress') for (const priorEventId of event.continuesFromEventIds) {
        relations.push({ id: await deterministicUuid(['qianshi-relation-v1', 'progress', priorEventId, eventId]), type: 'progress', fromEventId: priorEventId, toEventId: eventId, certainty: 'explicit' });
      }
    } catch (error) {
      addIssue(index, error?.code ?? 'QIANSHI_EVENT_INVALID', eventCompileIssue(index, error));
    }
  }
  const resolveEventRef = value => {
    const key = keyText(value);
    if (local.has(key)) return local.get(key).id;
    const candidate = candidateByKey.get(key);
    return candidate?.latestEventIds?.length === 1 ? candidate.latestEventIds[0] : null;
  };
  const rawOrder = Array.isArray(qianshi.order) && qianshi.order.length > 0 && qianshi.order.every(value => typeof value === 'string')
    ? qianshi.order.slice(1).map((after, index) => ({ before: qianshi.order[index], after }))
    : list(qianshi.order);
  const relationById = new Map(relations.map(item => [item.id, item]));
  for (const raw of rawOrder) {
    const fromEventId = resolveEventRef(raw?.before), toEventId = resolveEventRef(raw?.after);
    if (!fromEventId || !toEventId || fromEventId === toEventId) continue;
    const relation = { id: await deterministicUuid(['qianshi-relation-v1', 'before', fromEventId, toEventId]), type: 'before', fromEventId, toEventId,
      certainty: raw?.certainty === 'strong' ? 'strong' : 'explicit' };
    if (relationById.has(relation.id) || relationById.size < 320) relationById.set(relation.id, relation);
    else noteRelationLimit();
  }
  const dedupedRelations = [...relationById.values()];
  const status = events.length ? issues.length ? 'partial' : 'ready' : qianshi.events.length === 0 ? 'empty' : 'pending';
  const reason = issues.length ? clean(`${issues.length} 项内容未能完整整理：${issues.slice(0, 3).join('；')}`, 500) : null;
  return validateQianshiDelta({ schemaVersion: QIANSHI_SCHEMA_VERSION, status, reason, compiledAt: now, candidateStats: stats, events, relations: dedupedRelations, ...(associationReviewRequired ? { associationReviewRequired: true } : {}) }, { floorIds: sourceFloorIds });
}

export function pendingQianshiDelta(previous, reason, now = new Date().toISOString()) {
  return validateQianshiDelta({ schemaVersion: QIANSHI_SCHEMA_VERSION, status: 'pending', reason: clean(reason, 500) || '千事字段待补。', compiledAt: now,
    candidateStats: { count: Number(previous?.candidateStats?.count) || 0, characters: Number(previous?.candidateStats?.characters) || 0 }, events: [], relations: [] });
}

export function publicQianshiSnapshot(reachable, history = null, identityProjection = null, calendar = null) {
  const partition = migrationPartition(reachable);
  const projection = projectQianshiGraph(reachable, { identityProjection, calendar, partition });
  const floorById = new Map((reachable?.floors ?? []).map(floor => [floor.id, floor]));
  const eventMap = new Map(projection.events.map(event => [event.id, event]));
  const reviewsByFact = new Map();
  for (const review of projection.events.filter(event => event.followingReviewOfEventId)) {
    const fact = narrativeQianshiEvent(review, eventMap);
    if (fact) reviewsByFact.set(fact.id, [...(reviewsByFact.get(fact.id) ?? []), { eventId: review.id,
      sourceAssistantSeq: review.assistantSeq, sourceMessageIndex: floorById.get(review.sourceFloorId)?.hostLocator?.messageIndex ?? null,
      status: review.status, following: review.following, description: review.description }]);
  }
  const publicEvent = event => ({ id: event.id, matterId: event.matterId, title: event.title, description: event.description, status: event.status,
    actionStatus: event.actionStatus ?? null, statusManuallyEdited: event.statusManuallyEdited === true,
    timeManuallyEdited: event.timeManuallyEdited === true,
    ...(event.followingReviewOfEventId ? { followingReviewOfEventId: event.followingReviewOfEventId } : {}),
    ...(event.narrativeEventId ? { narrativeEventId: event.narrativeEventId } : {}),
    ...(reviewsByFact.has(event.id) ? { followingReviews: reviewsByFact.get(event.id) } : {}), ...(event.manuallyCreated?{manuallyCreated:true}:{}),
    updatesMatter: event.updatesMatter, storyTime: event.storyTime, scheduledTime: event.scheduledTime, people: event.people.map(person => ({ ...person })), object: event.object,
    sourceFloorId: event.sourceFloorId, sourceFloorMemoryId: event.floorMemoryId, sourceAssistantSeq: event.assistantSeq,
    ...(partition.isFrozenFloor(event.sourceFloorId) ? { frozen: true, sourceOrigin: partition.originForFloor(event.sourceFloorId) } : {}),
    sourceMessageIndex: floorById.get(event.sourceFloorId)?.hostLocator?.messageIndex ?? null });
  // 异常楼来自同一投影诊断，映射当前宿主楼号；不另存状态，也不把断链事件排除出年表。
  const anomalyFloors = projection.diagnostics.degradedFloorIds.map(floorId => {
    const floor = floorById.get(floorId);
    const continuations = projection.diagnostics.danglingContinuations.filter(item => item.memoryFloorId === floorId);
    const relations = projection.diagnostics.danglingRelations.filter(item => item.floorId === floorId);
    const eventIds = [...new Set([...continuations.map(item => item.eventId), ...relations.flatMap(item => [item.fromEventId, item.toEventId])])]
      .filter(id => projection.events.some(event => event.id === id));
    const reasons = [...new Set([...continuations.map(() => '找不到前序事件'),
      ...relations.map(item => item.reason === 'invalid-progress' ? '进展关联的事项身份不一致' : '关联的一端事件不存在')])];
    return { floorId, messageIndex: floor?.hostLocator?.messageIndex ?? null, assistantSeq: floor?.assistantSeq ?? null, eventIds, reasons };
  });
  return structuredClone({ status: 'ready', identity: { qqjChatId: reachable.root.chatId }, anchor: { narrativeGeneration: reachable.root.narrativeGeneration, headCheckpointId: reachable.root.headCheckpointId, rootRevision: reachable.rootRevision },
    coverage: projection.coverage, events: projection.events.map(publicEvent), matters: projection.matters, relations: projection.relations,
    timeline: projectQianshiTimeline(projection, calendar), currentProgress: projection.currentProgress,
    history: history ?? { status: 'idle', jobId: null, processedFloors: 0, totalFloors: 0, calls: 0, message: '' }, diagnostics: { ...projection.diagnostics, anomalyFloors } });
}
