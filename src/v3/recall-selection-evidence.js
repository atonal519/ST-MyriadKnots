import { sha256 } from '../identity.js';
import { projectionWitness } from './recall-time-audit.js';
import { pairCapture, sealPair, replayPair } from './recall-pair-proof.js';

export const verifyPair = (receipt,projection,source,operation) =>
  replayPair(receipt,projection,source,operation,snapshot);

// Private, single-operation snapshots. The receipt contains only counts and
// digests. Neither the work arrays nor the model payload enter diagnostics.
const MAX_ROWS = 96, MAX_CHARS = 131072;
const digest = value => /^[a-f0-9]{64}$/u.test(value);
const keys = ['pool','ranking','boundary','references','injection'];
const encode = value => {
  const text = JSON.stringify(value);
  return text && text.length <= MAX_CHARS ? text : null;
};
const identity = v => [v.floorId, v.floorMemoryId, v.itemId, v.subjectEntityId, v.sourceFloorId,
  v.sourceDeltaId, v.stateId, v.deltaId, v._storylineId, v.sourceAssistantSeq, v.stableKey, v.text];
const rank = v => [identity(v), v.score, v.priority, v.branchScores, v.entityBranchScores,
  v._sourceOrder, v._relationEvidence, v._relationAnchorStableKey, v._relationAnchorCseKey];
const refs = r => [r.floors, r.states, r.cseChanges, r.storylines, r.locationReferences, r.manualPlaces, r.timeDependencies.corrections];
const bindings = r => encode([r.selectedFloors,r.selectedStates,r.selectedCseChanges,r.selectedPlaces ?? [],
  r.selectedLocationReferences,r.storylines,r.timeDependencies.renderPlan?.limits]);
function snapshot({ source, requested, recentHistory, historyContext, cseContext, competition, orderedCompetition,
  timeRanked, result, reservedTokens, reservedCharacters }) {
  const groups = [requested, recentHistory, historyContext.facts, historyContext.summaries,
    cseContext?.states ?? [], cseContext?.changes ?? []];
  if (groups.reduce((n,g)=>n+g.length, competition.length) > MAX_ROWS || source.entities.length > MAX_ROWS
    || timeRanked.length > MAX_ROWS || result.injectionText.length > MAX_CHARS) return null;
  const other = entries => entries.filter(e=>e.kind !== 'time').map(e=>[e.kind,rank(e.value)]);
  const {maxFloors,maxItems,maxCharacters,estimatedTokenBudget} = result.limits;
  const s = result.stages;
  return {
    pool:encode([groups.map(group=>group.map(identity)), source.entities.map(e=>[e.entityId,e.displayName])]),
    ranking:encode([groups.map(group=>group.map(rank)),other(competition),other(orderedCompetition)]),
    boundary:encode([maxFloors,maxItems,maxCharacters,estimatedTokenBudget,reservedTokens,reservedCharacters,
      s.selected,s.recentSummaryCount,s.distantHistoryItemCount,s.stateCount,s.cseChangeCount,s.budgetDroppedCount,
      s.timeBudgetDropped,s.recentSummaryDroppedByBudget,s.distantHistoryDroppedByBudget,s.semanticDuplicateCount,
      s.relevanceFilteredCount,s.dropPersistent,s.dropRecent,s.dropVisibility,result.skipReasons]),
    references:encode(refs(result)), injection:result.injectionText,
    time:encode([timeRanked.map(rank),orderedCompetition.map(e=>e.kind),result.timeDependencies.reminders]),
    poolCount:requested.length+recentHistory.length+competition.length,
  };
}

const localContext = op => op?.queryContext && !op.prequelSourceText?.trim() && Number.isFinite(op.contextSize)
  && Number.isFinite(op.recallTokenLimit) ? encode([op.queryContext,op.contextSize,op.recallTokenLimit]) : null;

export function createSelectionEvidence(source, prequel, operation) {
  const projection = source.timeProjection, inputs = projection?.reminders;
  if (!Array.isArray(inputs) || !inputs.some(r=>typeof r.itemId === 'string' && !r.itemId.startsWith('annual:'))) return;
  const projectionHash = projectionWitness(projection) && /^sha256:[a-f0-9]{64}$/u.test(projection.fingerprint)
    ? projection.fingerprint.slice(7) : null;
  const witness = projectionWitness(projection);
  let first, second, model, pair, excluded = false, seen = 0, replayCount = 0;
  return {
    model(system, input, output, metadata, groups) {
      model = {};
      // Version information is optional. Never log a model name, configuration
      // or arbitrary provider metadata, even in the private receipt.
      try {
        if (system.length + input.length < MAX_CHARS) model.modelInput = encode([system,input,0,8192]);
        model.modelOutput = encode(output);
        if (groups.reduce((n,g)=>n+g.length,0) <= 4*MAX_ROWS) {
          model.modelPool = encode(groups.map(group=>group.map(v=>[v.key,v.itemId,v.stableKey,
            v.value?.floorId,v.value?.floorMemoryId,v.value?.sourceFloorId,v.value?.stateId,v.value?.deltaId,v.text ?? v.fact])));
        }
        const versions = ['model','modelId','modelVersion','preset','presetVersion']
          .map(k=>typeof metadata?.[k]==='string' ? metadata[k].slice(0,256) : null);
        if (versions.some(Boolean)) model.modelContext = encode(versions);
      } catch { /* An opaque provider can never prove equivalence. */ }
    },
    capture(frame) {
      if (++seen !== 1 || frame.source !== source) return;
      try {
        if (operation?.timings && witness) {
          const {stages} = frame.result;
          operation.batchSelection = {scored:inputs.length, ranked:frame.timeRanked.length, cut:stages.timeBudgetDropped,
            stateInputs:(frame.cseContext?.states?.length ?? 0) + (frame.cseContext?.changes?.length ?? 0),
            state:stages.stateCount + stages.timeCorrectionCount,
            place:stages.locationReferenceCount + (frame.result.manualPlaces?.length ?? 0),
            contextSize:operation.contextSize,tokenLimit:operation.recallTokenLimit};
        }
        first = snapshot(frame);
        if (witness?.pair && !model && !prequel?.trim()) pair=pairCapture(frame,operation,first);
        const { result } = frame;
        const rows = result.timeDependencies.reminders;
        excluded = !rows.length && !frame.timeRanked.length && !!projectionHash && digest(witness?.excludedScope)
          && inputs[0].reviewOverdue && inputs[0].distance < -7 && !frame.overdueOverride;
        if (!first || model || prequel?.trim() || inputs.length !== 1
          || (!excluded && (rows.length !== 1 || rows[0].itemId !== inputs[0].itemId || frame.timeRanked.length !== 1))
          || result.timeDependencies.corrections.length || result.stages.budgetDroppedCount !== 0
          || result.stages.timeBudgetDropped || rows[0]?.qianshiRef || source.qianshiProgress
          || result.manualPlaces?.length || result.locationReferences?.length
          || source.floorMemories.length > 32 || source.currentState.length > 32 || source.cseChanges?.length > MAX_ROWS
          || keys.some(key=>!first[key]) || !first.time) return;
        replayCount = 1;
        return { capture(other) {
          try { second = snapshot(other); } catch { second = null; }
        } };
      } catch { first = null; }
    },
    async seal(receipt, selection) {
      const rows = receipt.timeDependencies.reminders;
      const kept = new Set(rows.map(r=>r.itemId));
      const unselectedCount = inputs.reduce((n,r)=>n+Number(!kept.has(r.itemId)),0);
      const isModel = model || (receipt.selectorDiagnostic?.mode && receipt.selectorDiagnostic.mode !== 'local');
      const data = { version:1, inputCount:inputs.length, selectedCount:rows.length, unselectedCount,
        replayCount, poolCount:first?.poolCount ?? 0, proof:'unproven', reason:isModel ? 'model' : 'unobserved' };
      if (projectionHash) data.projection = projectionHash;
      const context = encode([receipt.chatId,receipt.headCheckpointId,receipt.rootRevision,receipt.narrativeGeneration,
        receipt.userContentFingerprint,receipt.queryFingerprint,receipt.bodyMatchFingerprint,receipt.strategyVersion,selection.limits]);
      const material = { context, ...model };
      if (first) {
        for (const key of keys) material[key] = first[key];
        material.time = first.time;
        data.reason = isModel ? 'model' : 'scope';
      }
      if (inputs.length <= MAX_ROWS) material.inputs = encode(inputs);
      if (!isModel && seen === 1 && second && rows.length === (excluded ? 0 : 1)) {
        material.bindings = bindings(receipt);
        const end = '\n</qqj_recalled_context>';
        const suffix = excluded ? end : '\n[时间参考]\n- '+rows[0].text+end;
        if (excluded) material.localContext = localContext(operation);
        data.reason = 'different';
        if (first.injection.endsWith(suffix) && first.injection === receipt.injectionText
          && first.references === encode(refs(selection))
          && second.injection === first.injection.slice(0,-suffix.length)+end
          && keys.every(k=>k==='injection' || (first[k] && first[k] === second[k]))
          && first.poolCount === second.poolCount+(excluded ? 0 : 1) && !receipt.qianshiProgress && !selection.knowledgeLimits
          && (!excluded || (material.localContext && witness.headRevision > 0))
          && !receipt.stages?.budgetDroppedCount && !receipt.stages?.timeBudgetDropped
          && context && material.inputs && material.bindings) {
          data.proof = 'counterfactual';
          data.reason = 'equal';
          if (excluded) {
            data.excludedScope = witness.excludedScope;
            data.excludedRevision = witness.headRevision;
          }
          material.without = second.injection;
        }
      }
      const entries = Object.entries(material).filter(([,value])=>value);
      const hashes = await Promise.all(entries.map(([,value])=>sha256(value)));
      entries.forEach(([k],i)=>{ data[k] = hashes[i]; });
      data.evidence = await sha256(JSON.stringify(data));
      if (pair && !isModel && seen===1 && first?.injection===receipt.injectionText
        && first.references===encode(refs(selection)) && !selection.knowledgeLimits)
        operation.pairSeed=await sealPair(pair,receipt,data);
      return Object.freeze(data);
    },
  };
}

export const validReplay = cert => cert?.version === 1 && cert.proof === 'counterfactual' && cert.reason === 'equal'
  && cert.inputCount === 1 && cert.selectedCount === 1 && cert.replayCount === 1 && cert.unselectedCount === 0
  && [...keys,'context','time','inputs','bindings','without','evidence'].every(k=>digest(cert[k]));

export const validExcludedReplay = cert => cert?.version === 1 && cert.proof === 'counterfactual' && cert.reason === 'equal'
  && cert.inputCount === 1 && cert.selectedCount === 0 && cert.replayCount === 1 && cert.unselectedCount === 1
  && cert.injection === cert.without && Number.isSafeInteger(cert.excludedRevision) && cert.excludedRevision > 0
  && [...keys,'context','time','inputs','bindings','without','evidence','projection','excludedScope','localContext']
    .every(k=>digest(cert[k]));

export async function matchesExcludedReplay(cert, receipt, operation) {
  const refs = bindings(receipt), context = localContext(operation);
  if (!validExcludedReplay(cert) || !refs || !context || receipt.injectionText.length > MAX_CHARS
    || receipt.timeDependencies.reminders.length || receipt.timeDependencies.corrections.length
    || receipt.qianshiProgress || receipt.selectorDiagnostic?.mode && receipt.selectorDiagnostic.mode !== 'local') return false;
  const [text, sources, frame] = await Promise.all([sha256(receipt.injectionText),sha256(refs),sha256(context)]);
  if (cert.without !== text || cert.bindings !== sources) return false;
  if (cert.localContext !== frame) {
    // Material can agree while the current context or token limit rules out
    // using the previous selection. No prompt is published in that case.
    operation.sourcesOnly = operation.timeProof?.(operation.projectionStart)?.matched === true;
    return false;
  }
  return true;
}

// The saved selection may have been re-rendered since the A/B run. Confirm
// its non-time bindings and the exact B result before preparing a new receipt.
export async function matchesReplay(cert, receipt) {
  const refs = bindings(receipt);
  if (!validReplay(cert) || !refs || receipt.injectionText.length > MAX_CHARS) return false;
  const [text, sources] = await Promise.all([sha256(receipt.injectionText),sha256(refs)]);
  return cert.without === text && cert.bindings === sources;
}

// External providers need not use the native time engine's digest format.
// Compare the complete bounded reminder inputs instead of trusting their label.
export async function reminderDigest(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) return null;
  const current = encode(rows);
  return current ? sha256(current) : null;
}

export async function sameReminderInputs(cert, projection) {
  const rows = projection?.reminders;
  if (!digest(cert?.inputs) || !Array.isArray(rows) || rows.length !== cert.inputCount || rows.length > MAX_ROWS) return false;
  return cert.inputs === await reminderDigest(rows);
}
