import { memorySourceFloorIds } from './memory-schema.js';

export const hasManualSummary = memory => memory?.summary?.effectiveSource === 'user';
export const effectiveSummary = memory => hasManualSummary(memory) ? memory.summary.userText : memory?.summary?.aiText;

export function currentMemoryMap(reachable) { return new Map((reachable?.floorMemories ?? []).map(memory => [memory.floorId, memory])); }

export const floorMessageIndex = floor => Number.isSafeInteger(floor?.hostLocator?.messageIndex) ? floor.hostLocator.messageIndex : null;

// 向量索引与完整召回投影共享同一有效记忆选择。
export function selectRecallMemories(first) {
  const floors = first.floors ?? [];
  const floorById = new Map(floors.map(floor => [floor.id, floor]));
  const memoryGroups = new Map();
  for (const memory of first.floorMemories ?? []) if (floorById.has(memory.floorId)) {
    for (const floorId of memorySourceFloorIds(memory)) if (floorById.has(floorId)) {
      memoryGroups.set(floorId, [...(memoryGroups.get(floorId) ?? []), memory]);
    }
  }
  const activeMemories = [];
  const activeMemoryIds = new Set();
  for (const floor of floors) {
    const active = (memoryGroups.get(floor.id) ?? []).filter(memory => memory.recordStatus === 'active');
    if (active.length === 1 && !activeMemoryIds.has(active[0].id)) {
      activeMemories.push(active[0]);
      activeMemoryIds.add(active[0].id);
    }
  }
  return { floors, floorById, memoryGroups, activeMemories, activeMemoryIds };
}

// Preserve the member snapshot and its original user input for grouped memories.
export function memorySourceSnapshot(memory, floorId) {
  return memory?.sourceFloorSnapshots?.find(snapshot => snapshot.floorId === floorId)
    ?? (memory?.floorId === floorId ? { canonicalContent: memory.sourceCanonicalContent, sourceUserInputSnapshot: memory.sourceUserInputSnapshot } : null);
}
