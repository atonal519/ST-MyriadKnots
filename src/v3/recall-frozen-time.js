import { projectionWitness, blockFrozenTime } from './recall-time-audit.js';
import { validReplay, validExcludedReplay, reminderDigest, sameReminderInputs } from './recall-selection-evidence.js';
import { estimateRecallTokens } from './recall-selector.js';

const ordinary = item => !item.itemId.startsWith('annual:');
const hasTime = deps => deps?.reminders?.some(ordinary) || deps?.corrections?.some(ordinary);

// Only the local renderer's standalone reminder block can be removed.
// The model may have ranked other candidates on the basis of a deadline.
// If a budget choice or another reference could depend on it, fail closed.
function dependencyRisk(receipt, prequel, projection) {
  const deps = receipt.timeDependencies;
  if (prequel?.trim()) return 'prequel';
  if (receipt.selectorDiagnostic?.mode && receipt.selectorDiagnostic.mode !== 'local') return 'ranking';
  if (receipt.stages?.budgetDroppedCount !== 0 || receipt.stages?.timeBudgetDropped) return 'budget';
  if (deps.corrections.length) return 'correction';
  if (receipt.qianshiProgress || deps.reminders.some(row => row.qianshiRef || row.linkedSchedule || row.linkedDeadline)
    || receipt.selectedFloors.some(row => row.backgroundRefs?.length)) return 'linked';
  if (deps.renderPlan?.manualTimeItems?.some(item => item.schedule || item.correctionKeys?.length
    || (item.revision && item.revision !== projection?.manualTimeItems?.[item.itemId]?.revision))) return 'manual';
  if (deps.renderPlan?.knowledgeLimits || receipt.selectedPlaces?.length || receipt.selectedLocationReferences?.length) return 'source';
  return null;
}

// Optional signed metadata for new receipts. Do not synthesize it on old
// selections. The in-memory projection and diagnostics never enter a receipt.
export function captureFrozenTime(receipt, projection, prequel) {
  const deps = receipt.timeDependencies;
  const witness = projectionWitness(projection);
  if (!hasTime(deps) || !witness?.headRevision) return;
  deps.renderPlan.timeBasis = { revision:witness.headRevision, scope:dependencyRisk(receipt, prequel) ?? 'reminder',
    ...(witness.batchCount > 1 && { multiBatch:true }) };
}

// A retained ID can now point to a different observation. In particular a
// broken previousObservationKey can leave an older record under that same ID.
// This guard only narrows native frozen reuse. No diagnostic tag is evidence.
export function multiBatch(deps, projection) {
  const proof = projectionWitness(projection);
  return !!proof && (proof.batchCount > 1 || deps.renderPlan?.timeBasis?.multiBatch === true
    || deps.selectionCertificate?.inputCount > 1);
}

export async function verifyBatchInputs(saved, refreshed, projection, operation) {
  const deps = saved.timeDependencies;
  const cert = deps.selectionCertificate;
  const stop = () => blockFrozenTime(operation, 'batchInputsChanged', 'source');
  // Compare every retained occurrence. Sharing a body never merges bindings.
  const current = new Map();
  for (const row of projection.reminders ?? []) {
    if (current.has(row.itemId)) return stop();
    current.set(row.itemId,row);
  }
  const same = (a,b) => b && a.itemId === b.itemId && a.text === b.text
    && a.sourceSignature === (b.sourceSignature ?? null);
  const live = refreshed.timeDependencies;
  if (live.reminders.some(row=>ordinary(row) && !same(row,current.get(row.itemId)))
    || live.corrections.some(row=>ordinary(row) && !same(row,projection.corrections?.[row.key]))) return stop();
  const basis = deps.renderPlan?.timeBasis;
  const approved = basis?.manualInputs ? { ...cert, inputs: basis.manualInputs } : cert;
  if (!operation.reviewManual && (!cert?.projection || await sameReminderInputs(approved, projection))) return refreshed;

  // 只承接已选事项本身的人工修订。原始选材证明始终保留，修订依据随回执一起签名。
  if (!cert?.projection || !live.reminders.length || current.size !== live.reminders.length
    || deps.reminders.length !== live.reminders.length || cert.inputCount !== current.size) return stop();
  const updates = new Map(live.renderPlan?.manualTimeItems?.map(row => [row.itemId, row.revision]));
  const old = new Map(deps.renderPlan?.manualTimeItems?.map(row => [row.itemId, row.revision]));
  let manual = false;
  for (const row of deps.reminders) {
    const input = current.get(row.itemId);
    const revision = updates.get(row.itemId);
    const adopted = revision && projection.manualTimeItems?.[row.itemId]?.revision === revision;
    // cache531 可能已经保存过新标题和人工版本，但仍携带首次选材的旧输入摘要。
    if (same(row, input)) {
      if (!basis?.manualInputs && adopted && old.get(row.itemId) === revision) manual = true;
      continue;
    }
    if (!adopted || old.get(row.itemId) === revision) return stop();
    // 人工修订会换观察版本，事项的人物、证据楼和千事归属仍须一致。
    if (row.sourceSignature && input.sourceSignature) {
      try {
        const [person, , refs, link] = JSON.parse(row.sourceSignature);
        const [currentPerson, , currentRefs, currentLink] = JSON.parse(input.sourceSignature);
        if (person !== currentPerson || JSON.stringify([refs, link]) !== JSON.stringify([currentRefs, currentLink])) return stop();
      } catch { return stop(); }
    }
    manual = true;
  }
  const manualInputs = manual && await reminderDigest(projection.reminders);
  if (!manualInputs || !basis) return stop();
  const witness = projectionWitness(projection);
  const revision = witness.headRevision;
  const turn = basis.turn && await witness.recordTurn?.(refreshed, operation.snapshot,
    basis.turn.context ?? operation.contextSize, basis.turn.limit ?? operation.recallTokenLimit);
  if (basis.turn && !turn) return stop();
  const timeBasis = { ...basis, revision, manualInputs, ...(turn && { turn }) };
  return { ...refreshed, timeDependencies: { ...live, renderPlan: { ...live.renderPlan, timeBasis } } };
}

export function checkFrozenTime(receipt, projection, operation, exit) {
  const deps = receipt.timeDependencies;
  const cert = deps?.selectionCertificate;
  if (!hasTime(deps) && !cert?.unselectedCount) return true;
  const witness = projectionWitness(projection);
  const basis = deps.renderPlan?.timeBasis;
  const stop = (reason, scope) => {
    if (!operation.readOnly && scope === 'directory') witness?.discard();
    return blockFrozenTime(operation, reason, scope);
  };
  if (!projection) return stop(exit ?? 'readFailed','directory');
  if (witness?.headRevision === null) return stop('missingDirectory','directory');
  if (witness?.headRevision === 0 || (basis && !witness)) return stop('incompleteRead','directory');
  if (basis && witness.headRevision < basis.revision) return stop('olderHead','directory');
  // Even an excluded reminder could have affected the winning order. A
  // complete projection fingerprint covers edits and substitutions as well.
  if (cert?.unselectedCount && cert.projection) {
    const changed = projection.fingerprint !== 'sha256:'+cert.projection;
    if (cert.excludedScope && (cert.excludedScope !== witness?.excludedScope
        || witness.headRevision < cert.excludedRevision)) return stop('selectionInputChanged','ranking');
    if (changed && !operation.pairVerified) {
      if (!operation.liveReceipt || !validExcludedReplay(cert) || witness?.headRevision <= cert.excludedRevision
        || cert.excludedScope !== witness?.excludedScope) return stop('selectionInputChanged','ranking');
      operation.verifyExcluded = true;
    }
  }

  // Custom providers may declare the complete set directly. A missing list
  // cannot establish deletion. Positive rows alone can confirm a kept item.
  const known = Array.isArray(projection.presentItemIds) ? projection.presentItemIds : null;
  const chosen = [...deps.reminders, ...deps.corrections].filter(ordinary);
  const missing = new Set(chosen.map(row => row.itemId));
  if (known) {
    // Intersect with only the selected IDs, once. Reuse this membership
    // check in the manual refresh instead of searching the full list twice.
    for (const id of known) if (missing.delete(id) && !missing.size) break;
    operation.timePresence = new Map(chosen.map(row => [row.itemId, !missing.has(row.itemId)]));
  } else {
    for (const row of chosen) {
      const live = row.key ? projection.corrections?.[row.key] : projection.reminders?.find(x=>x.itemId===row.itemId);
      if (live?.itemId !== row.itemId) return stop('incompleteRead','directory');
    }
    return true;
  }
  if (!missing.size) return true;
  if (basis && witness.headRevision === basis.revision) return stop('conflictingHead','directory');
  if (witness && !basis) return stop('dependencyUnknown','unknown');
  const risk = basis && basis.scope !== 'reminder' ? basis.scope : dependencyRisk(receipt, operation.prequelSourceText, projection);
  if (risk) return stop('dependencyUnknown',risk);
  if (!validReplay(cert) || missing.size !== 1 || deps.reminders.length !== 1
    || !missing.has(deps.reminders[0].itemId)) return stop('dependencyUnknown','ranking');
  if (!deps.renderPlan?.floors || !deps.renderPlan.limits) return stop('dependencyUnknown','source');
  operation.confirmedTimeRemoval = missing;
  return true;
}

// Require both the same non-time material and an exact match to the old
// prompt with only the known trailing reminder lines removed. No text search
// through user content, and no second selection or model invocation.
export function verifyTimeRemoval(original, current, operation) {
  const missing = operation.confirmedTimeRemoval;
  if (!missing) return true;
  const saved = original.timeDependencies, deps = current.timeDependencies;
  const rows = saved.reminders.filter(row => !missing.has(row.itemId));
  const block = items => items.length ? '\n[时间参考]\n' + items.map(item => '- '+item.text).join('\n') : '';
  const end = '\n</qqj_recalled_context>';
  const suffix = block(saved.reminders)+end;
  const before = original.injectionText;
  const expected = before.slice(0,-suffix.length)+block(rows)+end;
  if (!before.endsWith(suffix) || current.injectionText !== expected || deps.corrections.length
    || JSON.stringify(deps.reminders)!==JSON.stringify(rows)
    || ['selectedFloors','selectedStates','selectedCseChanges','selectedPlaces','selectedLocationReferences','storylines']
      .some(k=>JSON.stringify(original[k] ?? [])!==JSON.stringify(current[k] ?? []))) {
    return blockFrozenTime(operation,'remainingChanged','source');
  }
  const {maxCharacters, estimatedTokenBudget} = saved.renderPlan.limits;
  if (!Number.isSafeInteger(maxCharacters) || !Number.isSafeInteger(estimatedTokenBudget)
    || expected.length > maxCharacters
    || estimateRecallTokens(expected) > estimatedTokenBudget) {
    return blockFrozenTime(operation,'budgetExceeded','budget');
  }
  return true;
}
