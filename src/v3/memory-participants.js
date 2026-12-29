import { buildEntityIdentityDirectory } from './entity-identity.js';

// 摘要参与者包括个人和群体；知情人物等个人专用目录由调用方另行筛选。
export function buildMemoryParticipantDirectory({ entities = [], identityProjection = null } = {}) {
  return Object.freeze(buildEntityIdentityDirectory({ entities, identityProjection, includeMemberEntityIds: true })
    .filter(entry => ['person', 'group'].includes(entry.entityType) && entry.entity.recordStatus === 'active'));
}

// Save and receipt must resolve ambiguous names against the same ordered directory.
export function selectMemoryParticipants(names, local, directory, create) {
  const normalize = name => String(name ?? '').trim().normalize('NFKC').toLocaleLowerCase('zh-Hans-CN');
  const selected = [];
  for (const name of names ?? []) {
    const key = normalize(name);
    const exact = entry => normalize(entry.displayName) === key;
    const matches = entry => exact(entry) || entry.aliases?.some(alias => normalize(alias) === key);
    const available = entry => !selected.some(item => item.entityId === entry.entityId);
    let entry = local.find(item => available(item) && exact(item))
      ?? directory.find(item => available(item) && exact(item));
    // 本楼可有同名个人和群体。用完主名后，重复主名不能再退回另一人的别名。
    if (!entry && selected.some(exact)) continue;
    entry ??= local.find(item => available(item) && matches(item))
      ?? directory.find(item => available(item) && matches(item));
    if (!entry) {
      if (selected.some(matches)) continue;
      entry = create(name);
      directory.push(entry);
    }
    selected.push(entry);
  }
  return selected;
}

export function memoryParticipantDisplayIndex(state) {
  const entries = [...(state?.memoryEntities ?? []), ...(state?.memoryGroupEntities ?? [])];
  return new Map(entries.flatMap(entry => [entry.entityId, ...(entry.memberEntityIds ?? [])].map(id => [id, entry])));
}
export function memoryParticipantsForDisplay(state, memory, floor = null, byId = memoryParticipantDisplayIndex(state)) {
  const seen = new Set();
  return (memory?.participants ?? []).flatMap(item => {
    const entry = byId.get(item.entityId) ?? (floor?.frozen && floor.memoryEntityNames?.[item.entityId]
      ? { entityId: item.entityId, displayName: floor.memoryEntityNames[item.entityId] } : null);
    if (!entry?.displayName || seen.has(entry.entityId)) return [];
    seen.add(entry.entityId); return [entry];
  });
}

export function parseMemoryParticipantNames(value, originalNames = []) {
  const separator = /^[、,，\n]/u;
  const names = [...new Set(originalNames)].filter(name => typeof name === 'string' && name.trim()).sort((a, b) => b.length - a.length);
  const result = [];
  let rest = String(value ?? '').trim();
  while (rest) {
    if (separator.test(rest)) { rest = rest.slice(1).trimStart(); continue; }
    // 已显示的姓名可能自带顿号或逗号，编辑其他参与者时保留其完整身份名称。
    const known = names.find(name => rest.startsWith(name) && /^\s*(?:[、,，\n]|$)/u.test(rest.slice(name.length)));
    const field = known ?? rest.split(/[、,，\n]/u, 1)[0];
    const next = field.trim();
    if (next) result.push(next);
    rest = rest.slice(field.length).trimStart();
  }
  return result;
}
