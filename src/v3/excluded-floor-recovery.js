import { matchFloorCandidates } from './floor-binding.js';

// Existing bindings reserve their messages before any legacy exclusion repair.
// Order bounds prove a single missing identity; positions alone never do.
export function planExcludedFloorRecovery(source, candidates, eligibleFloorIds) {
  const floors = source.floors ?? [];
  const bindings = matchFloorCandidates(floors, candidates);
  if (bindings.issue) return [];
  const ordered = [...bindings.floorMatches.values()].sort((a, b) => a.floorIndex - b.floorIndex);
  if (ordered.some((item, index) => index && item.candidateIndex <= ordered[index - 1].candidateIndex)) return [];
  const witnesses = new Map((source.checkpoint?.inputFingerprints ?? []).map(item => [item.floorId, item]));
  const boundaries = ordered.filter(item => witnesses.get(item.floor.id)?.memoryExcluded !== true);
  return bindings.unmatchedFloorIndexes.flatMap(floorIndex => {
    const floor = floors[floorIndex];
    if (!eligibleFloorIds.has(floor.id) || witnesses.get(floor.id)?.memoryExcluded !== true) return [];
    const before = boundaries.findLast(item => item.floorIndex < floorIndex);
    const after = boundaries.find(item => item.floorIndex > floorIndex);
    const gapCandidates = bindings.unmatchedCandidateIndexes.filter(index => index > (before?.candidateIndex ?? -1)
      && index < (after?.candidateIndex ?? candidates.length));
    const choices = gapCandidates.filter(index => candidates[index].memoryExcluded === true
      && candidates[index].messageAnchor?.status === 'none' && candidates[index].archiveCandidate !== true
      && !floors.some(item => item.content.rawFingerprint === candidates[index].rawFingerprint
        || item.content.canonicalFingerprint === candidates[index].canonicalFingerprint)
      && candidates[index].hostLocator.swipeId === floor.hostLocator.swipeId
      && candidates[index].hostLocator.selectedSwipeIndex === floor.hostLocator.selectedSwipeIndex);
    if (!choices.length) return [];
    const gapFloors = bindings.unmatchedFloorIndexes.filter(index => index > (before?.floorIndex ?? -1)
      && index < (after?.floorIndex ?? floors.length));
    return [{ floorId: floor.id, assistantSeq: floor.assistantSeq, previousContent: floor.content.canonicalContent,
      automatic: Boolean(before && after && gapFloors.length === 1 && gapCandidates.length === 1 && choices.length === 1
        && (!witnesses.get(floor.id)?.stabilityFingerprint || witnesses.get(floor.id).stabilityFingerprint === candidates[choices[0]].stabilityProof?.fingerprint)),
      choices: choices.map(index => ({ messageIndex: candidates[index].hostLocator.messageIndex,
        currentContent: candidates[index].canonicalContent })) }];
  });
}
