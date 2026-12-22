import { editedAnchorRelations } from './exact-anchor.js';
import { identityLabelKey } from './entity-identity.js';
import { applyManualEventFields } from './qianshi-event-edit.js';
import { memorySourceFloorIds } from './memory-schema.js';
import { reviseMemoryPlaceEvidence } from './spatial-domain.js';

const eventFields = [
  ['title', '标题', 500], ['description', '说明', 4000], ['object', '涉及物品', 1000],
  ['storyTime', '故事时间', 500], ['scheduledTime', '计划时间', 500],
];

export function manualChronologyTime(value) {
  return { kind: /(?:随后|之后|此前|次日|翌日|当晚|片刻|小时|分钟|天后|周后)/u.test(value) ? 'relative' : value ? 'explicit' : 'unknown',
    sourceText: value || '时间未明确', normalized: null, precision: 'unresolved', relativeToFloorId: null };
}

export function historyPersonAliasMatcher(peopleDirectory) {
  const ownersByName = new Map(), canonicalByMember = new Map();
  for (const entry of peopleDirectory) {
    for (const id of entry.memberEntityIds ?? [entry.entityId]) canonicalByMember.set(id, entry.entityId);
    for (const name of [entry.displayName, ...entry.aliases]) {
      const key = identityLabelKey(name);
      const owners = ownersByName.get(key) ?? new Set();
      owners.add(entry.entityId); ownersByName.set(key, owners);
    }
  }
  return (entityId, name) => {
    const owners = name && ownersByName.get(identityLabelKey(name));
    return owners?.size === 1 && owners.has(canonicalByMember.get(entityId));
  };
}

export function planHistoryReplacement({ source, scope, find, replace, isEditableFloor, visibleEvents, lookupEvent, effectiveSummary, peopleDirectory = [], recentItems = [] }) {
  const invalid = message => ({ status: 'invalid', message });
  if (!['memories', 'qianshi'].includes(scope) || typeof find !== 'string' || typeof replace !== 'string') return invalid('请重新输入查找和替换内容。');
  find = find.trim();
  if (!replace.trim()) replace = '';
  if (!find) return invalid('请先在搜索框输入要查找的文字。');
  if (find === replace) return invalid('查找和替换内容相同。');
  if (/[\u0000-\u001f\u007f]/u.test(replace)) return invalid('替换内容中不能包含控制字符。');
  const changes = [], timeEdits = [], boundAliases = [], flags = new Map();
  let memories = 0, events = 0, occurrences = 0, skippedBoundNames = 0, message = '';
  const aliasMatches = historyPersonAliasMatcher(peopleDirectory);
  function change(value, label, maximum, required, boundEntityId = null) {
    if (!value?.includes(find)) return value;
    const parts = value.split(find);
    const count = parts.length - 1;
    // 先验长度，避免用很长的替换词扩增出巨大的临时字符串。按字面拼接，$& 等保持原样。
    if (value.length + count * (replace.length - find.length) > maximum) {
      if (boundEntityId) { skippedBoundNames += 1; return value; }
      message = `替换后有${label}超过 ${maximum} 字，请缩短替换内容。`;
      return value;
    }
    const next = parts.join(replace).trim() || null;
    if (boundEntityId && next !== value) {
      if (!aliasMatches(boundEntityId, next)) {
        skippedBoundNames += 1;
        return value;
      }
      boundAliases.push({ entityId: boundEntityId, name: next });
    }
    if (required && !next) message = `替换后有${label}为空，请修改替换内容。`;
    if (next !== value) occurrences += count;
    return next;
  }
  for (const memory of source.floorMemories) {
    if (memory.recordStatus !== 'active' || memory.narrativeGeneration !== source.root.narrativeGeneration) continue;
    const floorIds = memorySourceFloorIds(memory);
    if (!floorIds.every(isEditableFloor)) continue;
    let next = null;
    const edited = {};
    if (scope === 'memories') {
      const before = effectiveSummary(memory);
      const after = change(before, '摘要', 4000, true);
      if (message) return invalid(message);
      if (after !== before) {
        next = { ...memory, summary: { ...memory.summary, userText: after, effectiveSource: 'user' } };
      }
      // 只处理记忆中的文本字段，证据、正文快照、人物实体、状态及关联键保持原值。
      const reviseRows = (key, transform) => {
        const values = memory[key];
        if (!values?.length) return;
        const start = occurrences;
        const revised = values.map(transform);
        if (occurrences !== start) {
          next ??= { ...memory };
          next[key] = revised;
        }
      };
      reviseRows('chronology', item => {
        const { sourceText, normalized } = item.time;
        const before = sourceText?.includes(find) ? sourceText : normalized;
        const after = change(before, '时间', 500, false);
        const time = after === before ? item.time : manualChronologyTime(after);
        // 时间的原文、规范值与重复说明共同表示同一条时间。
        const description = time !== item.time && [sourceText, normalized].includes(item.description)
          ? time.sourceText : change(item.description, '时间说明', 2000, true);
        if (time === item.time && description === item.description) return item;
        return { ...item, time, description };
      });
      reviseRows('locations', item => {
        const name = change(item.name, '地点', 500, true);
        return name === item.name ? item : { ...item, name, entityId: null };
      });
      const suppressed = new Set(memory.suppressedExactAnchorIds ?? []);
      reviseRows('exactAnchors', item => {
        const exactText = change(item.exactText, '关键原文', 2000, true);
        const carrier = change(item.carrier, '载体名称', 500, true);
        if (exactText === item.exactText && carrier === item.carrier) return item;
        if (!item.manual) suppressed.add(item.anchorId);
        const { sourceType, sourceSnapshotIndex, ...anchor } = item;
        return { ...anchor, manual: true, exactText, carrier: carrier || '人工修订', occurrence: 1,
          sourceFloorId: item.sourceFloorId ?? memory.floorId, knownEntityIds: item.knownEntityIds ?? [] };
      });
      if (message) return invalid(message);
      if (next && next.exactAnchors !== memory.exactAnchors) Object.assign(next, editedAnchorRelations(memory, next.exactAnchors));
      if (suppressed.size > 10000) return invalid('关键原文修订记录过多，请减少本次替换范围。');
      if (suppressed.size > (memory.suppressedExactAnchorIds?.length ?? 0)) next.suppressedExactAnchorIds = [...suppressed];
      if (next) memories += 1;
      if (next && next.chronology !== memory.chronology) edited.timeEdited = true;
      if (next && next.locations !== memory.locations) edited.locationsEdited = true;
      if (edited.timeEdited || edited.locationsEdited) flags.set(memory.floorId, edited);
      if (next) reviseMemoryPlaceEvidence(memory, next, { summaryChanged: after !== before, locationsChanged: edited.locationsEdited });
    }
    if (scope === 'qianshi' && memory.qianshiDelta?.events?.length) {
      let delta = null;
      for (const [index, event] of (memory.qianshiDelta?.events ?? []).entries()) {
        const displayed = visibleEvents.get(event.id);
        if (!displayed || !floorIds.includes(event.sourceFloorId)) continue;
        const review = Boolean(displayed.followingReviewOfEventId);
        const fields = {};
        for (const [key, label, maximum] of eventFields) {
          const before = displayed[key];
          const prefix = review && key === 'description' ? before.match(/^跟进复核[（(]截至第 [0-9]+ 个 AI 楼[）)][：:]/u)?.[0] : '';
          if (review && key === 'description' && !prefix) return invalid('跟进复核的楼号无法核对，请刷新千事后重试。');
          const value = prefix ? prefix + (change(before.slice(prefix.length), label, maximum - prefix.length, false) ?? '')
            : change(before, label, maximum, key === 'title' || key === 'description');
          if (message) return invalid(message);
          if (value !== before) fields[key] = value;
        }
        const people = displayed.people.map(person => ({ ...person, name: change(person.name, '人物名', 500, true, person.entityId) }));
        if (message) return invalid(message);
        if (people.some((person, i) => person.name !== displayed.people[i].name)) fields.people = people;
        if (!Object.keys(fields).length) continue;
        if (lookupEvent(event.id)?.memory.id !== memory.id) return invalid('有重复记录无法确认来源，请刷新千事后重试。');
        delta ??= structuredClone(memory.qianshiDelta);
        applyManualEventFields(delta, delta.events[index], fields, { review });
        events += 1;
      }
      if (delta) next = { ...(next ?? memory), qianshiDelta: delta };
    }
    if (next) changes.push(next);
  }
  for (const item of scope === 'memories' ? recentItems : []) {
    if (item.sourceRefs?.some(ref => ref.floorId && !isEditableFloor(ref.floorId))) continue;
    const fields = {};
    for (const [key, label, maximum] of [['label', '事项名称', 150], ['observation', '事项描述', 1200]]) {
      const value = change(item[key], label, maximum, true);
      if (message) return invalid(message);
      if (value !== item[key]) fields[key] = value;
    }
    if (Object.keys(fields).length) timeEdits.push({ itemId: item.id, observationKey: item.observationKey, fields });
  }
  if (!changes.length && !timeEdits.length) return { status: 'empty', message: skippedBoundNames
    ? `有 ${skippedBoundNames} 处已绑定的人物称呼仅接受该人物的已登记别名，可在单条事件中调整人物。`
    : '没有找到可替换的文字，请检查大小写和替换范围。' };
  return { status: 'ready', memories, events, occurrences, skippedBoundNames, changes, flags, timeEdits, boundAliases };
}
