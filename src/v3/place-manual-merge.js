import { applyPlaceMerges, compilePlaceMerges } from './place-workspace.js';

const manualFields = ['name', 'description', 'relations', 'parentEntityId', 'mapLevel', 'mapRole'];
const owns = (row, field) => Object.hasOwn(row ?? {}, field);
const error = message => Object.assign(new Error(message), { code: 'QQJ_PLACE_MERGE_INVALID' });

function groupedChildren(places) {
  const byParent = new Map();
  for (const place of places) {
    const children = byParent.get(place.parentEntityId) ?? [];
    children.push(place); byParent.set(place.parentEntityId, children);
  }
  return byParent;
}

export function manualPlaceMergeSelection(places, sourceId, targetId, selectedIds = []) {
  const children = groupedChildren(places);
  const byName = parentId => {
    const names = new Map();
    for (const place of children.get(parentId) ?? []) {
      const name = place.displayName.normalize('NFKC').trim().toLocaleLowerCase('zh-CN');
      const group = names.get(name) ?? [];
      group.push(place.entityId); names.set(name, group);
    }
    return names;
  };
  const suggestions = [], queue = [[sourceId, targetId]], seen = new Set([sourceId, targetId]);
  for (const [source, target] of queue) {
    const targetNames = byName(target);
    for (const [name, matches] of byName(source)) {
      const other = targetNames.get(name);
      if (!name || matches.length !== 1 || other?.length !== 1 || matches[0] === other[0]
        || seen.has(matches[0]) || seen.has(other[0])) continue;
      const [id] = matches, [keep] = other;
      suggestions.push({ sourceId: id, targetId: keep, parentSourceId: source });
      seen.add(id); seen.add(keep); queue.push([id, keep]);
    }
  }
  const selected = new Set(selectedIds), accepted = new Set([sourceId]), pairs = [[sourceId, targetId]];
  for (const item of suggestions) {
    if (!selected.has(item.sourceId) || !accepted.has(item.parentSourceId)) continue;
    accepted.add(item.sourceId);
    pairs.push([item.sourceId, item.targetId]);
  }
  if (accepted.size !== selected.size + 1) throw error('下级地点或所属已变化，请从对应的上级开始选择。');
  const transfers = pairs.map(([source, target]) => ({ sourceId: source, targetId: target,
    childIds: (children.get(source) ?? []).map(place => place.entityId).filter(id => !accepted.has(id)) }));
  return { pairs, suggestions, selectedIds: pairs.slice(1).map(([id]) => id), transfers };
}

export function manualPlaceMergePlan(places, workspace, pairs) {
  const byId = new Map(places.map(place => [place.entityId, place]));
  const bindings = places.map(place => ({ entityKey: place.entityId, entityId: place.entityId }));
  const compiled = compilePlaceMerges(pairs.map(([sourceKey, targetKey]) => ({ sourceKey, targetKey })), bindings);
  const ids = pairs.flat();
  if (!pairs.length || compiled.isolated.length || new Set(ids).size !== ids.length) throw error('请选择不同的有效地点。');
  const resolve = id => compiled.redirects[id] ?? id;
  const parents = new Map(places.map(place => [place.entityId, place.parentEntityId]));
  const survivingParents = new Map([...parents].filter(([id]) => resolve(id) === id)
    .map(([id, parent]) => [id, resolve(parent) ?? null]));
  const verified = new Set();
  for (const start of survivingParents.keys()) {
    const visited = new Set();
    let id = start;
    while (id && !verified.has(id)) {
      if (visited.has(id)) throw error('合并会让地点归属形成循环，请选择其他地点。');
      visited.add(id); id = survivingParents.get(id);
    }
    for (const id of visited) verified.add(id);
  }
  const conflicts = [];
  for (const [source, target] of pairs) {
    const left = workspace.placesByEntityId[source], right = workspace.placesByEntityId[target];
    for (const field of manualFields) {
      if (!owns(left, field)) continue;
      const before = field === 'parentEntityId' ? resolve(parents.get(source)) : left[field];
      const after = field === 'parentEntityId' ? survivingParents.get(target)
        : owns(right, field) ? right[field] : field === 'name' ? byId.get(target).displayName : undefined;
      if (after === undefined || before === after) continue;
      conflicts.push({ source, target, field, before, after, allowed: field === 'parentEntityId' ? ['target'] : ['source', 'target'] });
    }
  }
  return { compiled, parents, survivingParents, conflicts };
}

export function materializeManualPlaceMerge(workspace, plan, { entities, resolve, resolutions, scope, project }) {
  const data = applyPlaceMerges(workspace, plan.compiled, { entities, parents: plan.parents, resolve });
  const rows = data.placesByEntityId;
  for (const { source, target, field, before, after, allowed } of plan.conflicts) {
    const choice = resolutions?.[source]?.[field];
    if (!allowed.includes(choice)) throw error('请选择每项冲突的处理方式。');
    if (field !== 'parentEntityId') rows[target][field] = choice === 'source' ? before : after;
  }
  // 归属选择以保留方及原来的子树为准。来源的人工归属仍留在原记录。
  for (const { target } of plan.compiled.order) if (!owns(workspace.placesByEntityId[target], 'parentEntityId') && owns(rows[target], 'parentEntityId')) {
    delete rows[target].parentEntityId;
    delete rows[target].scopes.parentEntityId;
  }
  const projected = project(data);
  const retainedTargets = new Set(plan.compiled.order.map(({ target }) => target));
  let adjusted = false;
  for (const place of projected.places) {
    const expected = plan.survivingParents.get(place.entityId);
    if (expected === undefined || place.parentEntityId === expected) continue;
    if (!retainedTargets.has(place.entityId) && plan.parents.get(place.entityId) === expected) {
      throw error('合并还会改变其他地点的归属，请重新选择。');
    }
    const row = rows[place.entityId] ?? { scopes: {} };
    row.parentEntityId = expected;
    row.scopes.parentEntityId ??= structuredClone(scope);
    rows[place.entityId] = row;
    adjusted = true;
  }
  const checked = adjusted ? project(data) : projected;
  if (checked.places.length !== plan.survivingParents.size || checked.places.some(place => plan.survivingParents.get(place.entityId) !== place.parentEntityId)) {
    throw error('未能按预览保留地点及其下级，请重新选择。');
  }
  return data;
}
