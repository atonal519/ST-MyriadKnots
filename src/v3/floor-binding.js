const sameLocator = (left, right) => left?.messageIndex === right?.messageIndex
  && left?.swipeId === right?.swipeId
  && left?.selectedSwipeIndex === right?.selectedSwipeIndex;

const contentOf = floor => floor?.content ?? {};

function addPair(index, first, second, value) {
  let secondIndex = index.get(first);
  if (!secondIndex) index.set(first, secondIndex = new Map());
  let values = secondIndex.get(second);
  if (!values) secondIndex.set(second, values = []);
  values.push(value);
}

function pairValues(index, first, second) {
  return index.get(first)?.get(second) ?? [];
}

function addLocator(index, locator, value) {
  let bySwipe = index.get(locator?.messageIndex);
  if (!bySwipe) index.set(locator?.messageIndex, bySwipe = new Map());
  let bySelectedSwipe = bySwipe.get(locator?.swipeId);
  if (!bySelectedSwipe) bySwipe.set(locator?.swipeId, bySelectedSwipe = new Map());
  let values = bySelectedSwipe.get(locator?.selectedSwipeIndex);
  if (!values) bySelectedSwipe.set(locator?.selectedSwipeIndex, values = []);
  values.push(value);
}

function locatorValues(index, locator) {
  return index.get(locator?.messageIndex)?.get(locator?.swipeId)?.get(locator?.selectedSwipeIndex) ?? [];
}

/**
 * Prove a one-to-one mapping between persisted floors and current host candidates.
 * Valid anchors are reserved first, then unanchored candidates may use the same
 * locator with the same canonical body or exact raw body, or a unique
 * raw+canonical pair among the remaining unbound floors and candidates.
 */
export function matchFloorCandidates(floors = [], candidates = []) {
  const floorList = Array.isArray(floors) ? floors : [];
  const candidateList = Array.isArray(candidates) ? candidates : [];
  const floorById = new Map(floorList.map((floor, floorIndex) => [floor?.id, { floor, floorIndex }]));
  const floorsByLocator = new Map();
  // Only unmarked replies can use locator or body fallback.
  if (candidateList.some(candidate => candidate?.messageAnchor?.status === 'none')) {
    floorList.forEach((floor, floorIndex) => {
      addLocator(floorsByLocator, floor?.hostLocator, { floor, floorIndex });
    });
  }
  const floorMatches = new Map();
  const candidateMatches = new Map();
  let issue = null;
  const issues = [], conflictedFloors = new Set();

  const fail = (code, candidateIndex, floorIndex = null) => {
    const candidate = candidateList[candidateIndex] ?? null;
    const floor = floorIndex === null ? null : floorList[floorIndex] ?? null;
    const detail = Object.freeze({
      code,
      candidateIndex,
      floorIndex,
      markerStatus: candidate?.messageAnchor?.status ?? 'invalid',
      assistantSeq: floor?.assistantSeq ?? candidate?.assistantSeq ?? null,
      messageIndex: candidate?.hostLocator?.messageIndex ?? floor?.hostLocator?.messageIndex ?? null,
    });
    issue ??= detail;
    issues.push(detail);
  };
  const rejectDuplicate = (code, candidateIndex, floorIndex) => {
    const previous = floorMatches.get(floorIndex);
    if (previous?.kind === 'archive' && candidateList[candidateIndex]?.archiveCandidate !== true) { fail(code, candidateIndex, floorIndex); return; }
    if (previous) candidateMatches.delete(previous.candidateIndex);
    floorMatches.delete(floorIndex);
    conflictedFloors.add(floorIndex);
    fail(code, candidateIndex, floorIndex);
  };
  const bind = (candidateIndex, floorIndex, kind) => {
    if (candidateMatches.has(candidateIndex) || floorMatches.has(floorIndex)) {
      fail('duplicateBinding', candidateIndex, floorIndex);
      return false;
    }
    const candidate = candidateList[candidateIndex];
    const floor = floorList[floorIndex];
    const match = Object.freeze({
      candidate,
      candidateIndex,
      floor,
      floorIndex,
      kind,
      markerStatus: candidate?.messageAnchor?.status ?? 'invalid',
      locatorMatches: sameLocator(floor?.hostLocator, candidate?.hostLocator),
      rawFingerprintMatches: contentOf(floor).rawFingerprint === candidate?.rawFingerprint,
      canonicalFingerprintMatches: contentOf(floor).canonicalFingerprint === candidate?.canonicalFingerprint,
      sanitizerFingerprintMatches: contentOf(floor).sanitizerFingerprint === candidate?.sanitizerFingerprint,
    });
    candidateMatches.set(candidateIndex, match);
    floorMatches.set(floorIndex, match);
    return true;
  };

  // Reserve every explicit marker before considering content fallback, so an
  // earlier unanchored candidate cannot consume a floor claimed later by marker.
  for (const [candidateIndex, candidate] of candidateList.entries()) {
    if (candidate?.archiveCandidate === true) {
      const target = floorById.get(candidate.archiveFloorId);
      if (!target) { fail('archiveFloorMissing', candidateIndex); continue; }
      if (floorMatches.has(target.floorIndex) || conflictedFloors.has(target.floorIndex)) { rejectDuplicate('duplicateBinding', candidateIndex, target.floorIndex); continue; }
      bind(candidateIndex, target.floorIndex, 'archive');
      continue;
    }
    const marker = candidate?.messageAnchor;
    if (marker?.status === 'none') continue;
    if (marker?.status !== 'valid') { fail('markerRejected', candidateIndex); continue; }
    const target = floorById.get(marker.anchor?.floorId);
    if (!target) { fail('markerConflict', candidateIndex); continue; }
    if (floorMatches.has(target.floorIndex) || conflictedFloors.has(target.floorIndex)) { rejectDuplicate('duplicateMarker', candidateIndex, target.floorIndex); continue; }
    bind(candidateIndex, target.floorIndex, 'marker');
  }

  for (const [candidateIndex, candidate] of candidateList.entries()) {
    if (candidate?.archiveCandidate === true) continue;
    if (candidateMatches.has(candidateIndex) || candidate?.messageAnchor?.status !== 'none') continue;
    const matches = locatorValues(floorsByLocator, candidate?.hostLocator)
      .filter(({ floor, floorIndex }) => !floorMatches.has(floorIndex) && !conflictedFloors.has(floorIndex)
        && sameLocator(floor?.hostLocator, candidate?.hostLocator)
        && (contentOf(floor).canonicalFingerprint === candidate?.canonicalFingerprint
          || contentOf(floor).rawFingerprint === candidate?.rawFingerprint));
    if (matches.length === 1) {
      const floor = matches[0].floor;
      bind(candidateIndex, matches[0].floorIndex,
        contentOf(floor).canonicalFingerprint === candidate?.canonicalFingerprint ? 'locatorCanonical' : 'locatorRaw');
    }
    else if (matches.length > 1) fail('ambiguousLocatorCanonical', candidateIndex);
  }

  // Build both full fingerprint indexes only on the first locator miss.
  // Keep all duplicates and conflicts for the original ambiguity checks.
  let floorsByFingerprint, candidatesByFingerprint;
  for (const [candidateIndex, candidate] of candidateList.entries()) {
    if (candidate?.archiveCandidate === true) continue;
    if (candidateMatches.has(candidateIndex) || candidate?.messageAnchor?.status !== 'none') continue;
    if (!floorsByFingerprint) {
      floorsByFingerprint = new Map();
      candidatesByFingerprint = new Map();
      floorList.forEach((floor, floorIndex) => {
        addPair(floorsByFingerprint, contentOf(floor).rawFingerprint, contentOf(floor).canonicalFingerprint, { floor, floorIndex });
      });
      candidateList.forEach((value, index) => {
        addPair(candidatesByFingerprint, value?.rawFingerprint, value?.canonicalFingerprint, { candidate: value, candidateIndex: index });
      });
    }
    const matches = pairValues(floorsByFingerprint, candidate?.rawFingerprint, candidate?.canonicalFingerprint)
      .filter(({ floor, floorIndex }) => !floorMatches.has(floorIndex) && !conflictedFloors.has(floorIndex)
        && contentOf(floor).rawFingerprint === candidate?.rawFingerprint
        && contentOf(floor).canonicalFingerprint === candidate?.canonicalFingerprint);
    const competingCandidates = matches.length ? pairValues(candidatesByFingerprint, candidate?.rawFingerprint, candidate?.canonicalFingerprint)
      .filter(({ candidate: value, candidateIndex: index }) => !candidateMatches.has(index)
        && value?.messageAnchor?.status === 'none'
        && value.rawFingerprint === candidate.rawFingerprint
        && value.canonicalFingerprint === candidate.canonicalFingerprint) : [];
    if (matches.length === 1 && competingCandidates.length === 1) bind(candidateIndex, matches[0].floorIndex, 'uniqueFingerprint');
    else if (matches.length > 0) fail('ambiguousFingerprint', candidateIndex);
  }

  return Object.freeze({
    matches: Object.freeze([...candidateMatches.values()].sort((left, right) => left.candidateIndex - right.candidateIndex)),
    candidateMatches,
    floorMatches,
    unmatchedCandidateIndexes: Object.freeze(candidateList.map((_, index) => index).filter(index => !candidateMatches.has(index))),
    unmatchedFloorIndexes: Object.freeze(floorList.map((_, index) => index).filter(index => !floorMatches.has(index))),
    issue, issues: Object.freeze(issues),
  });
}


// A saved aggregate requires contiguous source floors. A wider sanitizer can
// reveal earlier replies in the original host gaps. Keep that batch's membership
// only while its two neighbours still prove the same location and raw reply.
export function preserveAggregateGaps(graph, candidates, floors = graph?.floors ?? []) {
  const aggregates = graph?.floorMemories?.filter(memory => memory.sourceFloorIds?.length > 1);
  if (!aggregates?.length || !candidates.length) return candidates;
  const sanitizer = candidates.find(candidate => !candidate.archiveCandidate)?.sanitizerFingerprint;
  if (!sanitizer || !floors.some((floor, index) => contentOf(floor).sanitizerFingerprint !== sanitizer
    && !sameLocator(floor.hostLocator, candidates[index]?.hostLocator))) return candidates;
  const bindings = matchFloorCandidates(floors, candidates);
  if (bindings.issue || !bindings.unmatchedCandidateIndexes.length) return candidates;
  const byId = new Map(bindings.matches.map(match => [match.floor.id, match]));
  const original = match => match?.locatorMatches && match.rawFingerprintMatches
    && !match.sanitizerFingerprintMatches && !match.candidate.archiveCandidate;
  const skipped = new Set();
  for (const memory of aggregates) {
    const ids = memory.sourceFloorIds;
    for (let i = 1; i < ids.length; i += 1) {
      const left = byId.get(ids[i - 1]), right = byId.get(ids[i]);
      if (!original(left) || !original(right) || right.candidateIndex <= left.candidateIndex + 1) continue;
      const gap = candidates.slice(left.candidateIndex + 1, right.candidateIndex);
      if (gap.every((candidate, offset) => candidate.messageAnchor?.status === 'none' && !candidate.memoryExcluded
        && !bindings.candidateMatches.has(left.candidateIndex + 1 + offset))) {
        for (const candidate of gap) skipped.add(candidate);
      }
    }
  }
  if (!skipped.size) return candidates;
  const firstSeq = candidates[0].assistantSeq;
  return Object.freeze(candidates.filter(candidate => !skipped.has(candidate)).map((candidate, index) =>
    candidate.assistantSeq === firstSeq + index ? candidate : Object.freeze({ ...candidate, assistantSeq: firstSeq + index })));
}

export function unregisteredTailCandidates(floors, candidates, bindings = matchFloorCandidates(floors, candidates)) {
  if (!bindings.unmatchedCandidateIndexes.length) return [];
  const last = floors.length ? bindings.floorMatches.get(floors.length - 1) : null;
  if (floors.length && !last) return [];
  const ordered = [...bindings.floorMatches.values()].sort((left, right) => left.floorIndex - right.floorIndex);
  if (ordered.some((match, index) => index > 0 && match.candidateIndex <= ordered[index - 1].candidateIndex)) return [];
  const rejected = new Set(bindings.issues.map(issue => issue.candidateIndex));
  return bindings.unmatchedCandidateIndexes.filter(index => index > (last?.candidateIndex ?? -1) && !rejected.has(index)
    && candidates[index]?.archiveCandidate !== true && candidates[index]?.messageAnchor?.status === 'none').map(index => candidates[index]);
}
