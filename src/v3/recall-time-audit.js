import { indexBatches, batchStats, safeBatchStats } from './recall-batch-audit.js';

// No guards, cache keys, text, record IDs or host objects cross the receipt
// boundary. A proof lives only as long as its in-memory projection.
const proofs = new WeakMap();
export function bindTimeProof(projection, inspect, headRevision, discard, excludedScope = null, replay) {
  // A new replay may produce the same digest as a retired projection.
  // Keep identity only, without retaining the old cache or its body text.
  const token = Object.freeze({});
  proofs.set(projection, { inspect, headRevision, discard, excludedScope, token, recordTurn:replay?.recordTurn, pair:replay?.pair, parts:replay?.parts,
    batchCount:replay?.covered ? replay.stored.batches.length : null });
  indexBatches(token,replay,projection);
}
export const projectionWitness = projection => proofs.get(projection);

const checkpoints = ['lookup', 'computed', 'precommit', 'verified', 'inject', 'sealed'];
const reasons = ['hit', 'ready', 'disabled', 'cancelled', 'unreadable', 'versionChanged', 'emptyRead',
  'olderHead', 'conflictingHead', 'readFailed', 'readTimeout', 'sourceChanged', 'annualChanged',
  'invalidated', 'identityChanged', 'rootChanged', 'missingSource', 'projectionFailed', 'timeout', 'unverified',
  'missingDirectory', 'incompleteRead', 'confirmedAbsent', 'dependencyUnknown', 'remainingChanged', 'budgetExceeded',
  'selectionInputChanged','excludedInputVerified','selectionContextChanged','calendarChanged','batchInputsChanged'];
const triggers = ['reset', 'refresh', 'edit', 'delete', 'cleanup', 'publish', 'unstable'];
const numbers = ['atMs', 'rootRevision', 'liveRootRevision', 'readEpoch', 'headRevision', 'sourceTag', 'contextTag',
  'rows', 'corrections', 'reminders', 'entryEpoch', 'entryRows', 'priorEpoch', 'nextEpoch', 'clearAgeMs'];
const flags = ['entry', 'readable', 'sameVersion', 'sameBody', 'sameContext', 'sameRoot', 'sameHost',
  'replayed', 'matched', 'cleared', 'sameDirectory'];
const numeric = (input, fields) => Object.fromEntries(fields.filter(k => Number.isFinite(input?.[k])
  && input[k] >= 0).map(k => [k, input[k]]));
const counts = ['selected', 'retained', 'removed', 'blocked', 'added', 'corrections', 'reminders', 'omittedItems','unselectedCount'];
const scopes = ['reminder','correction','directory','source','ranking','budget','prequel','linked','manual','unknown','commit'];
const limit = 24;
const count = deps => (deps?.corrections?.length ?? 0) + (deps?.reminders?.length ?? 0);

// Projection fingerprints are already calculated by the time engine. Only
// their short hex prefix is observable. Source tags are local equality IDs.
export function auditPoint(point) {
  return {
    ...numeric(point, numbers),
    ...Object.fromEntries(flags.filter(k => typeof point?.[k] === 'boolean').map(k => [k, point[k]])),
    ...(reasons.includes(point?.reason) && { reason: point.reason }),
    ...(triggers.includes(point?.clearedBy) && { clearedBy: point.clearedBy }),
    ...(typeof point?.timeTag === 'string' && /^[a-f0-9]{12}$/u.test(point.timeTag) && { timeTag: point.timeTag }),
  };
}
export function safeTimeAudit(audit) {
  return Object.fromEntries(checkpoints.filter(k => audit?.[k]).map(k => [k, auditPoint(audit[k])]));
}
export function safeTimeOutcome(value) {
  return { ...numeric(value, counts), ...(reasons.includes(value?.reason) && { reason: value.reason }),
    ...(value?.batchStats && {batchStats:safeBatchStats(value.batchStats)}),
    ...(['identical','different','limit','unavailable'].includes(value?.selectionGate) && {selectionGate:value.selectionGate}),
    ...(value?.selectionProof==='bounded-replay' && {selectionProof:'bounded-replay'}),
    ...([0,1].includes(value?.pairRuns) && {pairRuns:value.pairRuns}),
    ...(Number.isSafeInteger(value?.pairMs) && value.pairMs>=0 && value.pairMs<=60000 && {pairMs:value.pairMs}),
    ...(['allowed','blocked'].includes(value?.receiptSourceReuse) && {receiptSourceReuse:value.receiptSourceReuse}),
    ...(['allowed','blocked'].includes(value?.selectionReuse) && {selectionReuse:value.selectionReuse}),
    ...(['hit','miss'].includes(value?.timeProjectionReuse) && {timeProjectionReuse:value.timeProjectionReuse}),
    ...(['counterfactual','unproven'].includes(value?.proof) && { proof:value.proof }),
    ...(typeof value?.evidenceTag === 'string' && /^[a-f0-9]{12}$/u.test(value.evidenceTag) && { evidenceTag:value.evidenceTag }),
    ...(Array.isArray(value?.timeDependencyDisposition) && { timeDependencyDisposition:
      value.timeDependencyDisposition.slice(0,limit).filter(row => row && ['kept','removed','removed-independent','removed-after-counterfactual','blocked'].includes(row.action)
        && ['correction','reminder'].includes(row.kind) && scopes.includes(row.scope) && reasons.includes(row.reason)
        && Number.isSafeInteger(row.index) && row.index >= 0 && row.index < limit)
        .map(({index,kind,action,reason,scope})=>({index,kind,action,reason,scope})) }),
    ...(typeof value?.accepted === 'boolean' && { accepted: value.accepted }) };
}

export function beginTimeCommit(operation, deps, projection) {
  const proof = proofs.get(projection);
  operation.timeProof = proof?.inspect;
  operation.projectionToken = proof?.token;
  operation.timeChoice = deps;
}

// Numbers are relative to this selection, never persisted record or chat IDs.
function dispositions(original, reason, blockedBy, retained) {
  const rows = [];
  for (const kind of ['correction','reminder']) {
    for (const item of original?.[kind+'s'] ?? []) {
      if (rows.length >= limit) break;
      const action = blockedBy ? 'blocked' : retained(item, kind) ? 'kept'
        : reason === 'confirmedAbsent' && original.selectionCertificate?.proof === 'counterfactual'
          ? 'removed-after-counterfactual' : 'removed';
      rows.push({index:rows.length, kind, action, scope:blockedBy ?? kind, reason:action==='kept' ? 'ready' : reason});
    }
  }
  const cert = original?.selectionCertificate;
  return { ...(rows.length && { timeDependencyDisposition:rows, omittedItems:count(original)-rows.length }),
    ...(cert && { proof:cert.proof, unselectedCount:cert.unselectedCount, evidenceTag:cert.evidence?.slice?.(0,12) }) };
}
function reuseOutcome(operation, accepted, reason, scope) {
  if (!operation.frozenCheck) return {};
  const reuse = {
    receiptSourceReuse:accepted || operation.sourcesOnly ? 'allowed' : 'blocked',
    selectionReuse:accepted ? 'allowed' : 'blocked',
    ...(operation.pairAttempted && {selectionGate:operation.selectionGate,pairRuns:operation.pairRuns??0,
      pairMs:Math.round(operation.pairMs??0)}),
    ...(accepted && operation.pairVerified && {selectionProof:'bounded-replay'}),
    timeProjectionReuse:accepted && operation.projectionToken && operation.originalProjection === operation.projectionToken
      && !operation.verifyExcluded && !operation.pairVerified && operation.projectionExit === 'hit' ? 'hit' : 'miss',
  };
  const stats = batchStats(operation,reuse,accepted,reason,scope);
  return stats ? {...reuse,batchStats:stats} : reuse;
}
export function blockFrozenTime(operation, reason, scope='directory') {
  // The caller may start a fresh selection after a real edit. It never
  // authorizes injecting this receipt or derives a decision from telemetry.
  if (operation.frozenCheck) operation.frozenFailure={reason,scope};
  const original = operation.timeChoice, selected=count(original);
  if (operation.timings) operation.timings.timeOutcome = { selected, retained:0, removed:0, blocked:selected,
    added:0, corrections:0, reminders:0, accepted:false, reason, ...reuseOutcome(operation,false,reason,scope), ...dispositions(original, reason, scope) };
  return null;
}

// Recheck synchronously right beside prompt publication, then after signing.
// Never await a new read or a timer at either boundary.
export function timeCommitCurrent(operation, receipt, boundary) {
  const deps = receipt?.timeDependencies;
  operation.modelAudit?.boundary(boundary);
  // A new projection can already describe a later root. Keep the receipt's
  // original witness alive through both publication and sealing.
  const prior = operation.requireTimeProof && operation.receiptProof(operation.receiptProofStart);
  const point = prior && !prior.matched ? prior : operation.timeProof?.(operation.projectionStart);
  const selected = count(operation.timeChoice);
  const remaining = count(deps);
  const relevant = operation.requireTimeProof || remaining || selected || deps?.selectionCertificate?.unselectedCount || deps?.mode === 'projection' || receipt?.qianshiProgress?.matterIds?.length;
  const accepted = operation.requireTimeProof ? point?.matched === true : !(relevant && point && !point.matched);
  if (operation.timings && (relevant || point)) {
    const trace = operation.timings.timeProjections?.at(-1);
    if (point && trace?.audit) trace.audit[boundary] = auditPoint({ ...point, replayed: !trace.cacheHit });
    if (accepted && boundary === 'inject') return true; // Finalize counts only once, after the host callback.
    // A correction and a reminder can refer to the same item. Count the
    // selected occurrences independently, including one-for-one replacements.
    const original = operation.timeChoice;
    let kept = 0, retained = () => false;
    if (accepted && selected && remaining) {
      if (original === deps) { kept = selected; retained = () => true; }
      else {
        const reminders = new Set(deps.reminders?.map(item => item.itemId));
        const corrections = new Map(deps.corrections?.map(item => [item.key, item.itemId]));
        retained = (item, kind) => kind === 'reminder' ? reminders.has(item.itemId) : corrections.get(item.key) === item.itemId;
        for (const item of original.reminders ?? []) if (reminders.has(item.itemId)) kept++;
        for (const item of original.corrections ?? []) if (corrections.get(item.key) === item.itemId) kept++;
      }
    }
    const reason = accepted && operation.confirmedTimeRemoval ? 'confirmedAbsent'
      : accepted && (operation.verifyExcluded || operation.pairVerified) ? 'excludedInputVerified' : point?.reason ?? trace?.exit ?? 'unverified';
    operation.timings.timeOutcome = {
      selected, retained: kept, removed: accepted ? selected - kept : 0, blocked:accepted ? 0 : selected,
      added: accepted ? Math.max(0, remaining - kept) : 0,
      corrections: accepted ? deps?.corrections?.length ?? 0 : 0,
      reminders: accepted ? deps?.reminders?.length ?? 0 : 0, accepted,
      reason, ...reuseOutcome(operation,accepted,reason,'commit'), ...dispositions(original, reason, accepted ? null : 'commit', retained),
    };
  }
  return accepted;
}
