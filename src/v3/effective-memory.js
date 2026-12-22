import { memorySourceFloorIds } from './memory-schema.js';
import { createPlaceMaterialProjection, projectPlaceSummaryText, projectPlaceMaterialText } from './place-workspace.js';

import { effectiveSummary, hasManualSummary } from './memory-snapshot.js';
export { hasManualSummary } from './memory-snapshot.js';
export const effectiveSummaryText = memory => effectiveSummary(memory) ?? '';

export function placeMaterialLabels(entities, resolve = id => id) {
  const byId = new Map();
  for (const entity of entities ?? []) if (entity.entityType === 'place') {
    const id = resolve(entity.id ?? entity.entityId), labels = [entity.displayName, ...(entity.aliases ?? []).map(alias => alias.name ?? alias)]
      .filter(label => typeof label === 'string' && label);
    byId.set(id, [...(byId.get(id) ?? []), ...labels]);
  }
  return byId;
}

// A read-time view over the saved domain records, shared by the model consumers.
export function createEffectiveMemoryView(memories, workspace, options = {}) {
  let labels;
  const places = createPlaceMaterialProjection(memories, workspace, {
    ...options, labelsForPlace: id => (labels ??= placeMaterialLabels(options.entities, options.resolve)).get(id),
  }), manualByFloor = new Map();
  for (const memory of memories.filter(hasManualSummary)) {
    for (const floorId of memorySourceFloorIds(memory)) manualByFloor.set(floorId, { id: memory.id, floorId: memory.floorId, summary: memory.summary });
  }
  return { ...places, material: { manualByFloor, byFloor: places.byFloor, byMemory: places.byMemory }, projectSummary(memory) {
    const text = effectiveSummaryText(memory);
    return hasManualSummary(memory) ? text : projectEffectiveSummary(places, memory.id, text);
  } };
}

export function projectEffectiveSummary(view, memoryId, text) {
  return projectPlaceSummaryText(text, view?.byMemory?.get(memoryId));
}

export function effectivePlaceNotes(view, memory, nameFor = () => '') {
  const grouped = new Map();
  for (const link of view?.byMemory?.get(memory.id ?? memory.floorMemoryId) ?? []) {
    if (link.currentText) grouped.set(`${link.placeEntityId}|${link.field}`,
      [nameFor(link.placeEntityId), link.currentText].filter(Boolean).join('：'));
  }
  return [...grouped.values()];
}

export function projectEffectiveText(view, source, text = source.canonicalContent, start = 0) {
  const manual = source.sourceType !== 'precedingUser' && source.sourceType !== 'locationReference' && view?.manualByFloor?.get(source.floorId);
  if (manual) return { summary: manual, text: effectiveSummaryText(manual), ranges: [] };
  return projectPlaceMaterialText(view?.byFloor, source, text, start);
}
