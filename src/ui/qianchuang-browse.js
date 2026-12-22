// Browse state is local UI state; the parent graph remains authoritative and unchanged.
export function projectQianchuangBrowse(snapshot, requestedScope) {
  const places = snapshot.places ?? [], byId = new Map(places.map(place => [place.entityId, place]));
  const roots = (snapshot.mapRootIds ?? []).filter(id => byId.has(id));
  const mappable = node => node && !node.directoryOnly && node.mapRole !== 'interior';
  const hinted = places.some(place => !place.directoryOnly && ['area','site'].includes(place.mapRole));
  const area = node => node && !node.directoryOnly && node.mapRole === 'area';
  const areaContainer = node => node && (area(node) || !node.mapRole && (node.childEntityIds ?? []).some(id => area(byId.get(id))));
  let scopeId = requestedScope;
  if (scopeId && !mappable(byId.get(scopeId))) scopeId = undefined;
  if (scopeId === undefined) {
    const root=roots.length===1?byId.get(roots[0]):null;
    scopeId = hinted && areaContainer(root) ? root.entityId : null;
    while (scopeId) {
      const children = byId.get(scopeId).childEntityIds ?? [];
      if (children.length !== 1 || !area(byId.get(children[0])) || !byId.get(children[0]).childEntityIds?.length) break;
      scopeId = children[0];
    }
  }
  const scope = byId.get(scopeId), ids = scope ? scope.childEntityIds ?? [] : roots;
  const groups = [], entries = new Set(snapshot.mapEntryIds ?? []);
  const nestedEntries = id => entries.size ? (byId.get(id)?.childEntityIds ?? []).flatMap(child => entries.has(child) ? [child] : nestedEntries(child)) : [];
  const sitesBelow = id => {
    const node = byId.get(id); if (!mappable(node)) return nestedEntries(id);
    if (!areaContainer(node)) return [id, ...nestedEntries(id)];
    return (node.childEntityIds ?? []).flatMap(sitesBelow);
  };
  if (!hinted) {
    groups.push({ entityId: null, siteIds: ids.filter(id => mappable(byId.get(id))) });
  } else if (scope?.mapRole === 'site') {
    groups.push({ entityId: null, siteIds: [scopeId, ...nestedEntries(scopeId)] });
  } else {
    const direct = [];
    for (const id of ids) {
      const node = byId.get(id); if (!mappable(node)) { direct.push(...nestedEntries(id)); continue; }
      if (areaContainer(node)) groups.push({ entityId: id, siteIds: sitesBelow(id) });
      else direct.push(...sitesBelow(id)); // Untyped legacy places keep their map presence in mixed trees.

    }
    // An area with child regions is the map scope, not an extra child region.
    if (direct.length) groups.push({ entityId: scope?.mapRole === 'area' && !groups.length ? scopeId : null, siteIds: direct });
  }
  const pinIds = [...new Set(groups.flatMap(group => group.siteIds))];
  const trail = []; let ancestor = scope;
  while (ancestor) { trail.unshift(ancestor.entityId); ancestor = byId.get(ancestor.parentEntityId); }
  return { scopeId, groups, pinIds, treeRootIds: (scope?.mapRole === 'site' ? [scopeId] : ids).filter(id => byId.has(id)), trail };
}
