import { memorySourceFloorIds } from '../memory-schema.js';
import { applyManualEventFields } from '../qianshi-event-edit.js';
import { historyPersonAliasMatcher } from '../history-replace.js';
import { reviseMemoryPlaceEvidence } from '../spatial-domain.js';

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const limits = { summary: 4000, title: 500, description: 4000, object: 1000, claimText: 2000, content: 2000 };
function validText(text, field) {
  return typeof text === 'string' && text.length <= limits[field] && (field === 'object' || !!text.trim())
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text);
}

/** 和已有历史文字替换规划器使用相同返回约定。仅显式选择集合调用此入口。 */
export function planSelectedHistoryReplacement(options, entries) {
  const { source, scope, isEditableFloor, visibleEvents, lookupEvent, effectiveSummary, peopleDirectory } = options;
  if (!Array.isArray(entries) || !entries.length || !['memories', 'qianshi'].includes(scope)) throw Error('没有可确认的修改');
  const byMemoryId=new Map(source.floorMemories.map(memory=>[memory.id,memory]));
  const groups = new Map(), events = new Set(), boundAliases = [], spatialChanges = new Set(), flags = new Map();
  for (const entry of entries) {
    const original = byMemoryId.get(entry.memoryId);
    if (!original || original.recordStatus !== 'active' || original.narrativeGeneration !== source.root.narrativeGeneration
      || !memorySourceFloorIds(original).every(isEditableFloor)) throw Error('来源记录已变化或不可编辑');
    let next = groups.get(original.id);
    if (!next) { next = structuredClone(original);groups.set(original.id, next); }
    if (entry.kind === 'summary') {
      if (scope !== 'memories' || effectiveSummary(next) !== entry.before || !validText(entry.after, 'summary')) throw Error('摘要基线或新值无效');
      if (!['preserve', 'rederive'].includes(entry.locationEffect)) throw Error('摘要修改需要说明地点事实是否受影响');
      next.summary = { ...next.summary, userText: entry.after, effectiveSource: 'user', revisionNote: String(entry.reason ?? '千语核对').slice(0, 300) };
      if (entry.locationEffect === 'rederive') spatialChanges.add(original.id);
      continue;
    }
    if (entry.kind === 'evidence_text') {
      if (scope !== 'memories' || !['claimText','content'].includes(entry.field) || !memorySourceFloorIds(original).includes(entry.floorId)) throw Error('传话或内心修改范围无效');
      const items = entry.field === 'claimText' ? next.informationTransfers : next.privateCognition;
      const item = items.find(value => value.itemId === entry.itemId);
      if (!item || item[entry.field] !== entry.before || !validText(entry.after, entry.field)) throw Error('传话或内心文字基线或新值无效');
      item[entry.field] = entry.after;
      const prior=flags.get(original.floorId)?.manualEvidenceTextIds ?? [];
      flags.set(original.floorId,{manualEvidenceTextIds:[...new Set([...prior,entry.itemId])]});
      continue;
    }
    if (scope !== 'qianshi') throw Error('事项修改范围无效');
    const visible = visibleEvents.get(entry.eventId), matched = lookupEvent(entry.eventId);
    if (!visible || matched?.memory.id !== original.id || !memorySourceFloorIds(original).includes(matched.event.sourceFloorId)) throw Error('事项来源已变化');
    const event = next.qianshiDelta?.events.find(item => item.id === entry.eventId);
    if (!event) throw Error('事项原记录不存在');
    const review = Boolean(visible.followingReviewOfEventId);
    if (entry.kind === 'event_text') {
      if (!Object.hasOwn(limits, entry.field) || !['title','description','object'].includes(entry.field) || event[entry.field] !== entry.before || !validText(entry.after, entry.field)) throw Error('事项文字基线或新值无效');
      applyManualEventFields(next.qianshiDelta, event, { [entry.field]: entry.after }, { review });
    } else if (entry.kind === 'bound_name' || entry.kind === 'unbound_name') {
      const aliases = entry.bindings ?? [], matches = historyPersonAliasMatcher(peopleDirectory);
      if (!equal(event.people, entry.before) || aliases.some(person => !matches(person.entityId, person.name))) throw Error('绑定人物称呼或归属已变化');
      applyManualEventFields(next.qianshiDelta, event, { people: entry.after }, { review });
      boundAliases.push(...aliases);
    } else throw Error('不支持的修改类型');
    events.add(entry.eventId);
  }
  for (const id of spatialChanges) {
    const before = byMemoryId.get(id), after = groups.get(id);
    reviseMemoryPlaceEvidence(before, after, { summaryChanged: true, locationsChanged: false });
  }
  return { status: 'ready', changes: [...groups.values()], flags, timeEdits: [], boundAliases,
    memories: scope === 'memories' ? groups.size : 0, events: events.size, occurrences: entries.length };
}
