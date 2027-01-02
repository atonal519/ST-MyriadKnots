import { renderRecallKnowledge } from './recall-knowledge.js';
import { createEffectiveMemoryView, effectiveSummaryText, hasManualSummary, projectEffectiveSummary, projectEffectiveText } from './effective-memory.js';
import { resolveIdentityEntityId, isIdentityDeleted } from './entity-identity.js';
import { filterPlaceMemory } from './place-workspace.js';
import { readManualArtifactBlocks } from './recall-text.js';
import { summaryCandidateText } from './vector-source.js';
import { chronologyDto, stateDto, cseChangesDto, shouldRefreshRecallPlaceCorrections } from './recall-source.js';
import { formatRecallInjection, CSE_RECALL_STATE_TIMING, estimateRecallTokens, groupRecallPlaces, historySelectionContext, recallPlaceFacts, projectSelectedRecallPlaces,
  placeRecallBlocks, recallPlaceCorrections, mergeRecallPlaceRows } from './recall-selector.js';
import { clone, timeDependenciesValid, RECALL_STRATEGY_VERSION, recallReceiptSelectionLimits } from './recall-receipt.js';
import { appendQianshiProgress, stagesWithQianshiBudget } from './recall-qianshi-material.js';

// 已选材料按最新来源局部重投影，沿用普通召回的格式与预算。
export const receiptFloorRef = ({ floorId, floorMemoryId, assistantSeq, reasons, items = [] }) => {
  const rawWitnesses = items.map(item => item.rawWitness).filter(Boolean);
  const backgroundRefs = items.filter(item=>item.qianshiRef && item.backgroundLineId).map(item=>({lineId:item.backgroundLineId,...item.qianshiRef}));
  return { floorId, floorMemoryId, assistantSeq, reasons: [...reasons], ...(rawWitnesses.length ? { rawWitnesses: clone(rawWitnesses) } : {}),
    ...(backgroundRefs.length ? {backgroundRefs:clone(backgroundRefs)} : {}) };
};

export function timeDependenciesCurrent(value, projection) {
  if (!timeDependenciesValid(value)) return false;
  if (value.mode === 'projection') return value.fingerprint === (projection?.fingerprint ?? null);
  const sameItem = (saved, current) => current && saved.itemId === current.itemId && saved.text === current.text
    && saved.sourceSignature === (current.sourceSignature ?? null);
  return value.corrections.every(item => sameItem(item, projection?.corrections?.[item.key]))
    && value.reminders.every(item => (projection?.reminders ?? []).some(current => sameItem(item, current)));
}

// Re-render only the saved selection. A lost time estimate restores the saved CSE.
export function withoutStaleTime(receipt, source, projection, changeReason = 'optionalTimeChanged', { trimPlacesFirst = false, placeCorrections = new Map() } = {}) {
  const saved = receipt.timeDependencies;
  if (saved.mode !== 'selected' || !saved.renderPlan) return null;
  const same = (item, live) => live && item.itemId === live.itemId && item.text === live.text && item.sourceSignature === (live.sourceSignature ?? null);
  const corrections = Object.fromEntries(saved.corrections.filter(item => same(item, projection?.corrections?.[item.key])).map(item => [item.key, item]));
  const reminders = saved.reminders.filter(item => (projection?.reminders ?? []).some(live => same(item, live)));
  const floors = clone(saved.renderPlan.floors), states = clone(receipt.selectedStates), changes = clone(receipt.selectedCseChanges);
  const places = clone(receipt.selectedPlaces ?? []), groupedPlaces = ['continuity-v29', 'continuity-v30', 'continuity-v31', 'continuity-v32', 'continuity-v33', RECALL_STRATEGY_VERSION].includes(receipt.strategyVersion);
  const placeCount = () => groupedPlaces ? groupRecallPlaces(places).length : places.length;
  const originalPlaceCount = placeCount();
  const keepActivePlaces = () => {
    if (!places.some(place => place.correctionFloorIds)) return;
    const summaryFloors = new Set(floors.filter(floor => floor.items.some(item => item.kind === 'summary' || item.placeCorrectionEligible)).map(floor => floor.floorId));
    for (let index = places.length - 1; index >= 0; index--) {
      const ids = places[index].correctionFloorIds;
      if (ids && !ids.some(id => summaryFloors.has(id))) places.splice(index, 1);
    }
  };
  const dropLastPlace = () => {
    const removed = groupedPlaces ? new Set(groupRecallPlaces(places).at(-1)) : new Set([places.at(-1)]);
    const removedIds = new Set([...removed].map(place => place.itemId));
    const linkedFloors = new Set([...removed].flatMap(place => place.correctionFloorIds ?? []));
    for (let index = places.length - 1; index >= 0; index--) if (removed.has(places[index])) places.splice(index, 1);
    // A selected old summary and its established correction share the budget.
    // Do not discard an unrelated recent summary to make a large edit fit.
    for (let index = floors.length - 1; index >= 0; index--) {
      const floor = floors[index];
      if (!linkedFloors.has(floor.floorId) && !placeCorrections.get(floor.floorMemoryId)?.some(place => removedIds.has(place.itemId))) continue;
      floor.items = floor.items.filter(item => item.kind !== 'summary' && !item.placeCorrectionEligible);
      if (!floor.items.length) floors.splice(index, 1);
    }
  };
  const locationReferences = clone(receipt.selectedLocationReferences ?? []);
  const limits = saved.renderPlan.limits;
  const selectionLimits = recallReceiptSelectionLimits(receipt.strategyVersion);
  states.splice(selectionLimits.states);
  changes.splice(Math.min(selectionLimits.cseChanges, Math.max(0, selectionLimits.combinedStatesAndChanges - states.length)));
  const entityById = new Map((source.entities ?? []).map(entity => [entity.entityId, entity]));
  const frozenNames = new Map(saved.renderPlan.entityNames ?? []);
  for (const item of floors.flatMap(floor => floor.items).filter(item => item.kind === 'manualArtifact')) {
    for (const entityId of item.knownEntityIds ?? []) if (frozenNames.has(entityId)) {
      entityById.set(entityId, { entityId, displayName: frozenNames.get(entityId), entityType: 'person' });
    }
  }
  let ordinaryText, dependencies, storylines;
  const render = () => {
    keepActivePlaces();
    const active = new Set([...floors.flatMap(floor => floor.items), ...states, ...changes].map(value => value.storylineId));
    storylines = receipt.storylines.filter(line => active.has(line.storylineId));
    dependencies = { mode: 'selected', corrections: [], reminders: [] };
    ordinaryText = formatRecallInjection({ coverage: receipt.coverage, floors, manualPlaces: places, groupPlaces: groupedPlaces, deduplicatePlaces: [RECALL_STRATEGY_VERSION, 'continuity-v33', 'continuity-v32'].includes(receipt.strategyVersion), states, cseChanges: changes, storylines, locationReferences, entityById,
      timeProjection: { corrections }, timeReminders: reminders, timeDependencies: dependencies });
  };
  render();
  let budgetDropped = 0;
  const trimmedHistoryFloors = new Set();
  while (ordinaryText.length > limits.maxCharacters || estimateRecallTokens(ordinaryText) > limits.estimatedTokenBudget) {
    if (trimPlacesFirst && places.length) dropLastPlace();
    else if (reminders.length) reminders.pop();
    else if (floors.length) { const floor = floors.at(-1); trimmedHistoryFloors.add(floor.floorId); floor.items.pop(); if (!floor.items.length) floors.pop(); }
    else if (changes.length) changes.pop();
    else if (states.length) states.pop();
    else if (locationReferences.length) locationReferences.pop();
    else if (places.length) dropLastPlace();
    else break;
    budgetDropped += 1;
    render();
  }
  render();
  const { knowledgeLimits, ...plan } = saved.renderPlan;
  const rendered = source.unavailableSources?.includes('people') || !knowledgeLimits ? { injectionText: ordinaryText }
    : renderRecallKnowledge({ floors, limits, injectionText: ordinaryText }, knowledgeLimits.gaps, knowledgeLimits.scopes);
  const text = appendQianshiProgress(rendered.injectionText, receipt.qianshiProgress, dependencies);
  dependencies.renderPlan = { ...plan, floors, limits, ...(rendered.knowledgeLimits ? { knowledgeLimits: rendered.knowledgeLimits } : {}) };
  if (saved.selectionCertificate) dependencies.selectionCertificate = saved.selectionCertificate;
  const history = floors.flatMap(floor => floor.items);
  const originalHistory = saved.renderPlan.floors.flatMap(floor => floor.items);
  const recentDropped = originalHistory.filter(item => item.recallSection === 'recent').length - history.filter(item => item.recallSection === 'recent').length;
  const distantDropped = originalHistory.length - history.length - recentDropped + originalPlaceCount - placeCount();
  const stages = receipt.stages ? { ...stagesWithQianshiBudget(receipt.stages, receipt.qianshiProgress), selected: floors.length, recentSummaryCount: history.filter(item => item.recallSection === 'recent').length,
    distantHistoryItemCount: history.filter(item => item.recallSection !== 'recent').length + placeCount(),
    linkedHistoryItemCount: history.filter(item => item.recallSection !== 'recent' && ['source', 'topic'].includes(item.relationEvidence)).length,
    linkedCseChangeCount: changes.filter(item => item.relationEvidence === 'source').length, stateCount: states.length, currentStateCount: states.length, cseChangeCount: changes.length,
    storylineCount: storylines.length,
    ...(receipt.stages.backgroundLineCount!==undefined ? {backgroundLineCount:new Set(history.map(item=>item.backgroundLineId).filter(Boolean)).size,backgroundItemCount:history.filter(item=>item.backgroundLineId).length} : {}),
    timeReminderCount: dependencies.reminders.length, timeCorrectionCount: dependencies.corrections.length,
    locationReferenceCount: locationReferences.length,
    finalInjectionItemCount: history.length + placeCount() + states.length + changes.length + locationReferences.length + dependencies.reminders.length,
    estimatedTokenCount: estimateRecallTokens(text), optionalTimeDropped: (receipt.stages.optionalTimeDropped ?? 0) + saved.corrections.length + saved.reminders.length - dependencies.corrections.length - dependencies.reminders.length,
    recentSummaryDroppedByBudget: (receipt.stages.recentSummaryDroppedByBudget ?? 0) + recentDropped,
    distantHistoryDroppedByBudget: (receipt.stages.distantHistoryDroppedByBudget ?? 0) + distantDropped,
    budgetDroppedCount: (receipt.stages.budgetDroppedCount ?? 0) + budgetDropped } : null;
  return { ...receipt, selectedPlaces: places, selectedFloors: floors.map(receiptFloorRef), selectedStates: states, selectedLocationReferences: locationReferences,
    selectedCseChanges: changes, storylines, timeDependencies: dependencies, injectionText: text, completionStatus: text ? 'ready' : 'empty', stages,
    selectorDiagnostic: receipt.selectorDiagnostic ? { ...receipt.selectorDiagnostic, historyRetainedCount: history.length + placeCount(), stateRetainedCount: states.length + changes.length } : null,
    skipReasons: [...new Set([...receipt.skipReasons, ...(changeReason ? [changeReason] : [])])] };
}

export function selectedManualTimeScope(dependencies, projection) {
  if (dependencies.renderPlan?.manualTimeItems) return clone(dependencies.renderPlan.manualTimeItems).filter(item => !item.itemId.startsWith('annual:'));
  const selected = new Map();
  for (const item of [...dependencies.corrections, ...dependencies.reminders]) {
    if (item.itemId.startsWith('annual:')) continue;
    const entry = selected.get(item.itemId) ?? { itemId: item.itemId, revision: null, correctionKeys: [], reminder: false };
    const manual = projection?.manualTimeItems?.[item.itemId];
    let observationKey = null;
    try { observationKey = JSON.parse(item.sourceSignature)?.[1]; } catch { /* Older external projections may use opaque signatures. */ }
    entry.revision = manual?.revisionsByObservation?.[observationKey] ?? null;
    const schedule = projection?.qianshiSchedules?.[item.qianshiRef?.matterId];
    if (schedule?.itemId === item.itemId) entry.schedule = schedule;
    if (item.key) entry.correctionKeys.push(item.key); else entry.reminder = true;
    selected.set(item.itemId, entry);
  }
  return [...selected.values()];
}

export function refreshFrozenManualTime(receipt, source, projection, deferReminders = new Set(), presence = null) {
  const saved = receipt.timeDependencies;
  if (saved?.mode !== 'selected' || !saved.renderPlan) return receipt;
  const scope = selectedManualTimeScope(saved, projection);
  if (!scope.length) return receipt;
  if (!projection) return withoutStaleTime(receipt, source, null) ?? receipt;
  let changed = !saved.renderPlan.manualTimeItems;
  const corrections = new Map(saved.corrections.map(item => [item.key, item]));
  const reminders = new Map(saved.reminders.map(item => [item.itemId, item]));
  for (const item of scope) {
    const manual = projection.manualTimeItems?.[item.itemId];
    const removed = presence?.has(item.itemId) ? !presence.get(item.itemId)
      : Array.isArray(projection.presentItemIds) && !projection.presentItemIds.includes(item.itemId);
    const schedule = Object.values(projection.qianshiSchedules ?? {}).find(row => row.itemId === item.itemId);
    const changedDate = schedule && JSON.stringify(schedule) !== JSON.stringify(item.schedule);
    if (!removed && !changedDate && (!manual || manual.revision === item.revision)) continue;
    const pausedReminder = !removed && item.reminder && deferReminders.has(item.itemId);
    if (pausedReminder && !item.correctionKeys.length) continue;
    changed = true;
    // 暂停跟进时保留刻度修订的刷新机会，恢复后再取这条已选提醒的现行人工值。
    if (!pausedReminder) {
      item.revision = manual?.revision ?? item.revision;
      if (schedule) item.schedule = schedule;
    }
    for (const key of item.correctionKeys) {
      const live = removed ? null : projection.corrections?.[key];
      if (live?.itemId === item.itemId) corrections.set(key, { ...live, key }); else corrections.delete(key);
    }
    if (item.reminder && !pausedReminder) {
      const live = removed ? null : projection.reminders?.find(value => value.itemId === item.itemId);
      if (live) reminders.set(item.itemId, live); else reminders.delete(item.itemId);
    }
  }
  if (!changed) return receipt;
  const dependencies = { ...saved, corrections: [...corrections.values()], reminders: [...reminders.values()],
    renderPlan: { ...saved.renderPlan, manualTimeItems: presence ? scope.filter(item => presence.get(item.itemId) !== false) : scope } };
  return withoutStaleTime({ ...receipt, timeDependencies: dependencies }, source,
    { corrections: Object.fromEntries(corrections), reminders: [...reminders.values()] }, null) ?? receipt;
}

export function refreshFrozenManualCse(receipt, snapshot, capacity) {
  if (snapshot?.root?.chatId !== receipt.chatId || snapshot.root.narrativeGeneration !== receipt.narrativeGeneration) return receipt;
  const selected = [...receipt.selectedStates, ...receipt.selectedCseChanges];
  const bindings = new Map(selected.map(value => [value.subjectEntityId, value]));
  if (!bindings.size) return receipt;
  const deltas = (snapshot.stateDeltas ?? []).filter(delta => delta.recordStatus === 'active' && delta.source?.manualSubjectEntityIds?.length);
  // Only a manual delta can update a frozen state. Avoid projecting every
  // character and floor for the common all-automatic history.
  if (!deltas.length) return receipt;
  const floorSeq = new Map((snapshot.floors ?? []).map(floor => [floor.id, floor.assistantSeq]));
  const entities = (snapshot.entities ?? []).filter(entity => entity.recordStatus === 'active')
    .map(entity => ({ entityId: entity.id, displayName: entity.displayName }));
  const names = new Map(entities.map(entity => [entity.entityId, entity.displayName]));
  const manualSubjects = new Map(deltas.map(delta => [delta.id, new Set(delta.source.manualSubjectEntityIds)]));
  const timeline = deltas.map(delta => ({ deltaId: delta.id, floorId: delta.floorId,
    changes: (delta.fixedChanges ?? []).filter(subject => manualSubjects.get(delta.id).has(subject.subjectEntityId)) }));
  const operations = cseChangesDto(timeline, entities, floorSeq, null, new Set(), manualSubjects)
    .filter(change => change.origin === 'manual' && bindings.has(change.subjectEntityId))
    .sort((left, right) => left.assistantSeq - right.assistantSeq);
  if (!operations.length) return receipt;
  const current = stateDto(snapshot.currentStates?.at(-1), entities, floorSeq, new Set());
  let states = clone(receipt.selectedStates), changes = clone(receipt.selectedCseChanges);
  const groups = new Map();
  for (const operation of operations) {
    const key = `${operation.deltaId}:${operation.subjectEntityId}:${operation.layer}`;
    const group = groups.get(key) ?? [];
    group.push(operation); groups.set(key, group);
  }
  for (const candidates of groups.values()) {
    const operation = candidates[0];
    const sameLayer = value => value.subjectEntityId === operation.subjectEntityId && value.layer === operation.layer;
    const selectedChanges = changes.filter(sameLayer);
    const selectedItems = [...states.filter(sameLayer), ...selectedChanges.flatMap(value => [value.before, value.after]).filter(Boolean)];
    const ids = new Set(selectedItems.map(item => item.stateId));
    const direct = change => change.before && ids.has(change.before.stateId);
    // Re-editing the same manual snapshot can replace its IDs, or refill
    // an explicitly cleared layer. A later independent addition has no anchor.
    const anchored = selectedItems.some(value => value.origin === 'manual' && value.sourceFloorId === operation.floorId
      && value.sourceDeltaId !== operation.deltaId)
      || selectedChanges.some(value => value.origin === 'manual' && value.floorId === operation.floorId && value.deltaId !== operation.deltaId);
    // For Core/Adaptive the editor emits replacements as remove + add.
    const replaced = operation.layer !== 'situational' && candidates.some(value => direct(value) && value.action === 'remove');
    const group = candidates.filter(value => direct(value) || anchored || replaced && !value.before);
    if (!group.length) continue;
    // An already selected manual operation stays frozen when later automatic plot advances.
    const adopted = group.every(value => changes.some(saved => saved.origin === 'manual' && saved.deltaId === value.deltaId
      && saved.subjectEntityId === value.subjectEntityId && saved.layer === value.layer && saved.action === value.action
      && (saved.before?.stateId ?? null) === (value.before?.stateId ?? null)
      && (saved.after?.stateId ?? null) === (value.after?.stateId ?? null))
      || value.after && states.some(saved => saved.stateId === value.after.stateId));
    if (adopted) continue;
    const binding = bindings.get(operation.subjectEntityId);
    states = states.filter(value => !(sameLayer(value) && (group.some(change => value.stateId === change.before?.stateId)
      || anchored && value.origin === 'manual' && value.sourceFloorId === operation.floorId)));
    changes = changes.filter(value => !(sameLayer(value) && value.floorId === operation.floorId
      && (anchored && value.origin === 'manual' || group.some(change => change.before && change.before.stateId === value.after?.stateId))));
    for (const change of group) {
      const after = change.after;
      const stillCurrent = after && current.find(value => value.subjectEntityId === change.subjectEntityId)?.[change.layer]
        .some(value => value.stateId === after.stateId);
      if (stillCurrent && !states.some(value => value.stateId === after.stateId)) states.push({ ...after,
        subjectEntityId: change.subjectEntityId, subject: binding.subject, toward: names.get(after.towardEntityId) ?? null,
        layer: change.layer, storylineId: binding.storylineId });
      changes.push({ ...change, subject: binding.subject, storylineId: binding.storylineId,
        before: change.before ? { ...change.before, toward: names.get(change.before.towardEntityId) ?? null } : null,
        after: after ? { ...after, toward: names.get(after.towardEntityId) ?? null } : null });
    }
  }
  if (JSON.stringify([states, changes]) === JSON.stringify([receipt.selectedStates, receipt.selectedCseChanges])) return receipt;
  const limits = recallReceiptSelectionLimits(receipt.strategyVersion);
  states.splice(limits.states);
  changes.splice(Math.min(limits.cseChanges, Math.max(0, limits.combinedStatesAndChanges - states.length)));
  const updated = { ...receipt, selectedStates: states, selectedCseChanges: changes };
  const corrections = Object.fromEntries((receipt.timeDependencies?.corrections ?? []).map(item => [item.key, item]));
  if (receipt.timeDependencies?.renderPlan) return withoutStaleTime(updated, { entities },
    { corrections, reminders: receipt.timeDependencies.reminders ?? [] }, null) ?? receipt;
  return replaceLegacyCseSelection(receipt, updated, capacity);
}

function replaceLegacyCseSelection(receipt, updated, capacity = {}) {
  const states = updated.selectedStates, changes = updated.selectedCseChanges;
  const limits = recallReceiptSelectionLimits(receipt.strategyVersion);
  const corrections = Object.fromEntries((receipt.timeDependencies?.corrections ?? []).map(item => [item.key, item]));
  const protectedText = readManualArtifactBlocks(receipt.injectionText, { preserveHeaders: true });
  if (!protectedText.valid) return receipt;
  const legacyStateLabels = !protectedText.text.split('\n').includes(CSE_RECALL_STATE_TIMING);
  const format = value => formatRecallInjection({ coverage: receipt.coverage, floors: [], states: value.selectedStates,
    cseChanges: value.selectedCseChanges, storylines: receipt.storylines, entityById: new Map(), timeProjection: { corrections }, legacyStateLabels });
  const oldLines = new Set(format(receipt).split('\n').filter(line => line.startsWith('- ')));
  const originalText = protectedText.text.split('\n').filter(line => !oldLines.has(line)).join('\n');
  const render = () => {
    const newLines = format(updated).split('\n').filter(line => line.startsWith('- ')).join('\n');
    let text = originalText.replace('</qqj_recalled_context>', () => `${newLines}\n</qqj_recalled_context>`);
    for (const [token, literal] of protectedText.blocks) text = text.replace(token, () => literal);
    return text;
  };
  let text = render();
  const maxCharacters = Math.min(limits.maxCharacters ?? (limits.expanded ? 32000 : 16000), capacity.totalCharacters ?? Infinity);
  const tokenBudget = Math.min(receipt.stages?.estimatedTokenBudget ?? maxCharacters, capacity.totalTokens ?? Infinity);
  while (text.length > maxCharacters || estimateRecallTokens(text) > tokenBudget) {
    if (changes.length) changes.pop();
    else if (states.length) states.pop();
    else break;
    text = render();
  }
  return { ...updated, injectionText: text, stages: receipt.stages ? { ...receipt.stages, stateCount: states.length,
    currentStateCount: states.length, cseChangeCount: changes.length,
    linkedCseChangeCount: changes.filter(value => value.relationEvidence === 'source').length,
    finalInjectionItemCount: Math.max(0, receipt.stages.finalInjectionItemCount - receipt.selectedStates.length - receipt.selectedCseChanges.length + states.length + changes.length),
    estimatedTokenCount: estimateRecallTokens(text) } : null,
    selectorDiagnostic: receipt.selectorDiagnostic ? { ...receipt.selectorDiagnostic, stateRetainedCount: states.length + changes.length } : null };
}

export function refreshFrozenManualSummaries(receipt, snapshot) {
  const plan = receipt.timeDependencies?.renderPlan;
  if (snapshot?.root?.chatId !== receipt.chatId || snapshot.root.narrativeGeneration !== receipt.narrativeGeneration) return receipt;
  const byFloor = new Map(), selected = new Map();
  const ids = new Set(plan?.floors.map(floor => floor.floorId));
  function register(id, memory, manual, anchors) {
    if (anchors && ids.has(id)) selected.set(id, selected.has(id) ? null : memory);
    if (manual) byFloor.set(id, byFloor.has(id) ? null : memory);
  }
  for (const memory of snapshot.floorMemories ?? []) {
    if (memory.recordStatus !== 'active') continue;
    const manual = hasManualSummary(memory), anchors = Array.isArray(memory.exactAnchors);
    if (!manual && !anchors) continue;
    // Most entries cover one floor. Preserve deduplication within grouped
    // records and ambiguity between different records for the same floor.
    register(memory.floorId, memory, manual, anchors);
    const sources = memory.sourceFloorIds;
    if (!sources?.length || (sources.length === 1 && sources[0] === memory.floorId)) continue;
    for (const id of new Set(sources)) if (id !== memory.floorId) register(id, memory, manual, anchors);
  }
  if (!byFloor.size && !selected.size) return receipt;
  const manualView = createEffectiveMemoryView([...new Set([...byFloor.values()].filter(Boolean))], null);
  const liveRelationIds = new Map([...byFloor].filter(([,memory]) => memory).map(([floorId, memory]) =>
    [floorId, new Set((manualView.projectRecord(memory).spatialFacts?.relations ?? []).map(item => item.itemId))]));
  if (!plan) {
    const targets = new Map(receipt.selectedFloors.flatMap(floor => {
      const memory = byFloor.get(floor.floorId) ?? byFloor.get(floor.rawWitnesses?.[0]?.memoryFloorId);
      return memory && (memory.id !== floor.floorMemoryId || floor.rawWitnesses?.length) ? [[floor.assistantSeq, memory]] : [];
    }));
    if (!targets.size) return receipt;
    const pattern = /^\[来源 AI #(\d+)(?:（[^\n]*）)?\]$|^- (?:AI #[^\n]+：|\[旧事\] )\[人工原文｜(\d+)字符\]$|^\[(?:剧情线[^\n]*|已保存人物状态依据)\]$|^- \[旧事\] \[叙事回顾\] [^\n]*$/gmu;
    let currentSeq = null, literalEnd = 0, end = 0, injectionText = '';
    const changed = new Set(), written = new Set();
    for (const match of receipt.injectionText.matchAll(pattern)) {
      if (match.index < literalEnd) continue;
      if (match[2]) { literalEnd = match.index + match[0].length + 1 + Number(match[2]); continue; }
      if (match[1]) { currentSeq = Number(match[1]); continue; }
      if (!match[0].startsWith('- ')) { currentSeq = null; continue; }
      const memory = targets.get(currentSeq);
      if (!memory) continue;
      const text = summaryCandidateText(effectiveSummaryText(memory));
      injectionText += receipt.injectionText.slice(end, match.index) + (text && !written.has(memory.id) ? `- [旧事] [叙事回顾] ${text}` : '');
      end = match.index + match[0].length;
      written.add(memory.id);
      changed.add(currentSeq);
    }
    if (!changed.size) return receipt;
    injectionText += receipt.injectionText.slice(end);
    return { ...receipt, injectionText, selectedFloors: receipt.selectedFloors.map(floor => changed.has(floor.assistantSeq)
      ? { ...floor, floorMemoryId: targets.get(floor.assistantSeq).id, summaryWitnesses: [], rawWitnesses: undefined } : floor),
      stages: receipt.stages ? { ...receipt.stages, estimatedTokenCount: estimateRecallTokens(injectionText) } : null };
  }
  let changed = false;
  const ordinaryManual = new Set(plan.floors.filter(floor => floor.items.some(item => item.kind === 'summary') && byFloor.get(floor.floorId))
    .map(floor => byFloor.get(floor.floorId).id));
  const replacementFloors = [];
  let memorySeq;
  const sequence = () => memorySeq ??= new Map((snapshot.floors ?? []).map(floor => [floor.id, floor.assistantSeq]));
  const floors = plan.floors.flatMap(floor => {
    const memory = byFloor.get(floor.floorId);
    const current = selected.get(floor.floorId);
    let revisedId = floor.floorMemoryId, chronology = floor.chronology;
    if (current && current.id !== revisedId && (chronology?.length || snapshot.run?.diagnostics?.floorProvenance?.[current.floorId]?.timeEdited)) {
      chronology = chronologyDto(current, sequence());
      revisedId = current.id;
      changed = true;
    }
    const written = new Set();
    const items = floor.items.flatMap(item => {
      if (current && item.anchorId && (item.kind === 'manualArtifact' || current.suppressedExactAnchorIds?.includes(item.anchorId))) {
        const anchor = current.exactAnchors.find(row => row.manual && row.anchorId === item.anchorId);
        if (!anchor || written.has(item.anchorId)) { changed = true; return []; }
        written.add(item.anchorId);
        const knownEntityIds = anchor.knownEntityIds ?? [];
        if (current.id === floor.floorMemoryId && item.kind === 'manualArtifact' && item.exactText === anchor.exactText
          && item.carrier === anchor.carrier && JSON.stringify(item.knownEntityIds) === JSON.stringify(knownEntityIds)) return [item];
        changed = true;
        revisedId = current.id;
        const knownEntityNames = knownEntityIds.flatMap(id => {
          const entity = snapshot.entities?.find(value => value.id === id && value.entityType === 'person');
          return entity ? [[id, entity.displayName]] : [];
        });
        const { text, ...origin } = item;
        return [{ ...origin, category: 'objective', kind: 'manualArtifact', carrier: anchor.carrier, exactText: anchor.exactText,
          knownEntityIds, knownEntityNames }];
      }
      if (item.rawWitness) {
        const manual = byFloor.get(item.rawWitness.memoryFloorId) ?? memory;
        if (!manual) return [item];
        changed = true;
        const text = summaryCandidateText(effectiveSummaryText(manual));
        if (text && !ordinaryManual.has(manual.id)) {
          ordinaryManual.add(manual.id);
          const { rawWitness, ...origin } = item;
          replacementFloors.push({ ...floor, floorId: manual.floorId, floorMemoryId: manual.id,
            assistantSeq: sequence().get(manual.floorId) ?? rawWitness.memoryAssistantSeq,
            items: [{ ...origin, kind: 'summary', text }], chronology: [] });
        }
        return [];
      }
      if (memory && item.kind === 'spatialRelation' && (memory.spatialFacts?.relations ?? []).some(row => row.itemId === item.itemId)
        && !liveRelationIds.get(floor.floorId)?.has(item.itemId)) { changed = true; return []; }
      if (!memory || item.kind !== 'summary') return [item];
      const text = summaryCandidateText(effectiveSummaryText(memory));
      if (item.text === text && revisedId === memory.id) return [item];
      changed = true;
      revisedId = memory.id;
      return text ? [{ ...item, text }] : [];
    });
    return items.length ? [{ ...floor, floorMemoryId: revisedId, chronology, items }] : [];
  });
  if (!changed) return receipt;
  for (const replacement of replacementFloors) {
    const floor = floors.find(row => row.floorId === replacement.floorId);
    if (floor) { floor.floorMemoryId = replacement.floorMemoryId; floor.items.push(...replacement.items); }
    else floors.push(replacement);
  }
  floors.sort((left, right) => left.assistantSeq - right.assistantSeq);
  const updated = { ...receipt, timeDependencies: { ...receipt.timeDependencies, renderPlan: { ...plan, floors } } };
  const source = { entities: (plan.entityNames ?? []).map(([entityId, displayName]) => ({ entityId, displayName })) };
  const corrections = Object.fromEntries(receipt.timeDependencies.corrections.map(item => [item.key, item]));
  return withoutStaleTime(updated, source, { corrections, reminders: receipt.timeDependencies.reminders ?? [] }, null) ?? receipt;
}
function refreshLegacyAuxiliaryText(receipt, places, peopleUnavailable, placesUnavailable) {
  const protectedText = readManualArtifactBlocks(receipt.injectionText, { preserveHeaders: true });
  if (!protectedText.valid) return receipt.injectionText;
  const blocks = protectedText.blocks;
  // The existing raw fragment formatter writes one narrative line. Keep its whole line literal.
  let text = protectedText.text.replace(/^- (?:AI #[^\n]+：|\[旧事\] )[^\n]*\[历史原文；时间未标注\][^\n]*$/gmu, value => {
    const token = `\u0000qqj-raw-${blocks.size}\u0000`; blocks.set(token, value); return token;
  });
  const grouped = ['continuity-v29', 'continuity-v30', 'continuity-v31', 'continuity-v32', 'continuity-v33', RECALL_STRATEGY_VERSION].includes(receipt.strategyVersion);
  const oldBlocks = placeRecallBlocks(receipt.selectedPlaces ?? [], false, grouped, [RECALL_STRATEGY_VERSION, 'continuity-v33', 'continuity-v32'].includes(receipt.strategyVersion));
  const replacementText = placeRecallBlocks(places, false, grouped, [RECALL_STRATEGY_VERSION, 'continuity-v33', 'continuity-v32'].includes(receipt.strategyVersion)).join('\n');
  const replacement = replacementText ? `\u0000qqj-place-${blocks.size}\u0000` : '';
  if (replacement) blocks.set(replacement, replacementText);
  let replaced = false;
  for (const block of oldBlocks) {
    const index = text.lastIndexOf(block);
    if (index < 0) continue;
    text = text.slice(0, index) + (replaced ? '' : replacement) + text.slice(index + block.length);
    replaced = true;
  }
  if (peopleUnavailable) {
    text = text.split('\n').filter(line => {
      const history = /^- \[旧事\] (.*)$/u.exec(line);
      if (!history) return true;
      const body = history[1].replace(/^(?:邻近背景：|同人物与主题：|来源关联：)/u, '');
      return body.startsWith('[叙事回顾] ') || body.startsWith('[人工原文｜') || /^(?:当前地点设施：|历史地点设施（场地未核对）：|历史地点描述（持续性未标）：)/u.test(body)
        || body.includes('\u0000qqj-manual-') || body.includes('\u0000qqj-raw-');
    }).join('\n');
    const formatted = formatRecallInjection({ coverage: receipt.coverage, floors: [], states: receipt.selectedStates,
      cseChanges: receipt.selectedCseChanges, storylines: receipt.storylines, entityById: new Map(), legacyStateLabels: !text.split('\n').includes(CSE_RECALL_STATE_TIMING),
      timeProjection: { corrections: Object.fromEntries((receipt.timeDependencies?.corrections ?? []).map(item => [item.key, item])) } });
    const stateLines = new Set(formatted.split('\n').filter(line => line.startsWith('- ')));
    text = text.split('\n').filter(line => !stateLines.has(line)).join('\n');
    text = text.split('\n').flatMap(line => line === CSE_RECALL_STATE_TIMING
      ? (receipt.storylines.length ? ['各组按来源、邻近、主题或当前输入匹配。'] : []) : [line]).join('\n');
  }
  if (placesUnavailable) text = text.split('\n').filter(line => !/^- \[旧事\] (?:邻近背景：|同人物与主题：|来源关联：)?(?:当前地点设施：|历史地点设施（场地未核对）：|历史地点描述（持续性未标）：)/u.test(line)).join('\n');
  let group = '';
  text = text.split('\n').filter(line => {
    if (line === '[叙事回顾]' || line.startsWith('[叙事回顾（')) group = 'narrative';
    else if (line === '[客观相关旧事]') group = 'objective';
    else if (line === '[已表达/已共享信息]' || line === '[已表达信息及接收范围]' || line.startsWith('[私有资料；知情：')) group = 'people';
    else if (line.startsWith('[') && !line.startsWith('[人工原文｜')) group = '';
    const row = /^- AI #[^\n]+?：(.*)$/u.exec(line);
    if (!row || group === 'narrative' || row[1].startsWith('[人工原文｜')) return true;
    const place = /(?:当前地点设施：|历史地点设施（场地未核对）：|历史地点描述（持续性未标）：)/u.test(row[1]);
    return place ? !placesUnavailable : !peopleUnavailable || !['objective', 'people'].includes(group);
  }).join('\n');
  for (const [token, literal] of blocks) text = text.replace(token, () => literal);
  return text;
}
export function refreshAuxiliaryReceipt(receipt, source, queryContext, signal) {
  const oldPlaces = receipt.selectedPlaces ?? [], plan = receipt.timeDependencies?.renderPlan;
  const peopleUnavailable = source.unavailableSources?.includes('people');
  let placesUnavailable = source.unavailableSources?.includes('places');
  const projection = source.identityProjection ?? {};
  const names = new Map(source.entities.map(entity => [entity.entityId, entity.displayName]));
  const resolveToward = value => {
    if (!value?.towardEntityId) return value;
    const id = resolveIdentityEntityId(value.towardEntityId, projection);
    const towardEntityId = isIdentityDeleted(id, projection) ? null : id;
    return towardEntityId === value.towardEntityId ? value : { ...value, towardEntityId,
      toward: towardEntityId ? projection.currentNamesByEntityId?.[id] ?? names.get(id) ?? value.toward : null };
  };
  const resolveSubject = value => {
    const id = resolveIdentityEntityId(value.subjectEntityId, projection);
    if (isIdentityDeleted(id, projection)) return [];
    const subject = id === value.subjectEntityId ? value.subject : projection.currentNamesByEntityId?.[id] ?? names.get(id) ?? value.subject;
    const mapped = { ...resolveToward(value), subjectEntityId: id, subject };
    if (Object.hasOwn(value, 'before')) Object.assign(mapped, { before: resolveToward(value.before), after: resolveToward(value.after) });
    return [mapped];
  };
  const states = peopleUnavailable ? [] : receipt.selectedStates.flatMap(resolveSubject);
  const changes = peopleUnavailable ? [] : receipt.selectedCseChanges.flatMap(resolveSubject);
  const identitiesChanged = JSON.stringify([states, changes]) !== JSON.stringify([receipt.selectedStates, receipt.selectedCseChanges]);
  const placeItemCurrent = (item, floorId) => {
    if (!item.placeEntityId || !source.placeWorkspace) return true;
    const field = item.kind === 'placeFeature' || item.kind === 'placeDescription' ? 'features'
      : item.kind === 'spatialRelation' ? 'relations' : item.kind === 'placeScene' ? 'positions' : null;
    if (!field) return true;
    const projected = filterPlaceMemory({ floorId, spatialFacts: { [field]: [{ ...item,
      sourceRefs: item.sourceRefs ?? [{ floorId: item.sourceFloorId ?? floorId }] }] } }, source.placeWorkspace);
    return Boolean(projected.spatialFacts?.[field]?.length);
  };
  const scopedPlaceItems = plan?.floors.flatMap(floor => floor.items.filter(item => !placeItemCurrent(item, floor.floorId))) ?? [];
  const scopedPlaceChanged = scopedPlaceItems.length > 0;
  const oldLinkedPlaces = oldPlaces.filter(place => place.correctionField);
  const placeCorrections = new Map();
  const refreshLinks = source.placeCorrectionLinks instanceof Map && shouldRefreshRecallPlaceCorrections(source, receipt);
  let textChanged = false;
  const rawByFloor = new Map(refreshLinks ? (source.rawSources ?? []).map(row => [row.floorId, row]) : []);
  const effectiveFloors = refreshLinks ? plan.floors.map(floor => {
    const items = floor.items.flatMap(item => {
      let text = item.text, eligible = item.placeCorrectionEligible;
      if (item.kind === 'summary' && !source.effectiveMemory?.manualByFloor.has(floor.floorId)) {
        text = projectEffectiveSummary(source.effectiveMemory, floor.floorMemoryId, text);
      } else if (item.rawWitness) {
        const raw = rawByFloor.get(item.rawWitness.floorId), witness = item.rawWitness;
        if (raw && (raw.fingerprint === witness.fingerprint || raw.fingerprint === null) && raw.memoryFloorId === witness.memoryFloorId) {
          const effective = projectEffectiveText(source.effectiveMemory, witness, raw.canonicalContent, witness.offset);
          if (effective.changed) {
            text = effective.text.trim() ? `[历史原文；时间未标注] ${effective.text.replace(/\s+/gu, ' ').trim()}` : '';
            eligible = true;
          }
        }
      }
      if (text === item.text) return [item];
      textChanged = true;
      return text ? [{ ...item, text, ...(eligible ? { placeCorrectionEligible: true } : {}) }] : [];
    });
    return { ...floor, items };
  }) : plan?.floors;
  if (refreshLinks) {
    const corrections = recallPlaceCorrections(source);
    for (const floor of effectiveFloors) {
      if (!floor.items.some(item => item.kind === 'summary' || item.placeCorrectionEligible)) continue;
      const matched = corrections.get(floor.floorMemoryId);
      if (matched?.length) placeCorrections.set(floor.floorMemoryId,
        matched.map(place => ({ ...place, correctionFloorIds: [floor.floorId] })));
    }
  }
  const placeIds = new Set([...oldPlaces.filter(place => !place.correctionField), ...scopedPlaceItems].map(place => place.placeEntityId));
  if (signal && placeIds.size && queryContext?.latestUserText) {
    return recallPlaceFacts(source, queryContext, signal).then(rows => project(rows.flatMap(item => item._placeMembers ?? [item])));
  }
  return project(placeIds.size && queryContext?.latestUserText
    ? historySelectionContext(source, queryContext).facts.flatMap(item => item._placeMembers ?? [item])
    : projectSelectedRecallPlaces(source, placeIds));
  function project(facts) {
    if (facts === null) placesUnavailable = true;
    const explicitPlaces = placesUnavailable ? [] : facts.filter(item => placeIds.has(item.placeEntityId) && ['manualPlace', 'placeFoundation'].includes(item.kind)).map(item => {
      const value = Object.fromEntries(Object.entries(item).filter(([key]) => !key.startsWith('_') && !['floorId', 'floorMemoryId', 'assistantSeq', 'branchScores', 'entityBranchScores', 'summaryScores', 'score'].includes(key)));
      return value;
    });
    const linkedPlaces = refreshLinks ? [...placeCorrections.values()].flat()
      : source.placeWorkspaceDependency !== undefined && source.placeWorkspaceDependency !== receipt.placeWorkspaceDependency ? [] : oldLinkedPlaces;
    const places = placesUnavailable ? [] : mergeRecallPlaceRows(explicitPlaces, linkedPlaces);
    const meaning = rows => rows.map(({ kind, placeEntityId, itemId, itemIds, text, source, referencePlaceEntityIds, correctionFloorIds }) =>
      ({ kind, placeEntityId, itemId, itemIds, text, source, referencePlaceEntityIds, correctionFloorIds }));
    const placesChanged = JSON.stringify(meaning(oldPlaces)) !== JSON.stringify(meaning(places));
    const selectedFloorIds = new Set(receipt.selectedFloors.map(floor => floor.floorId));
    const legacyPlaceScopeUnconfirmed = !plan && (Object.values(source.placeWorkspace?.deletionsByEntityId ?? {}).some(scope =>
      scope.coveredFloorIds?.some(id => selectedFloorIds.has(id)))
      || Object.values(source.placeWorkspace?.placesByEntityId ?? {}).some(row =>
        ['description', 'parentEntityId', 'relations', 'name'].some(field => Object.hasOwn(row, field)
          && (!row.scopes?.[field] || row.scopes[field].coveredFloorIds?.some(id => selectedFloorIds.has(id))))));
    if (!textChanged && !placesChanged && !peopleUnavailable && !placesUnavailable && !scopedPlaceChanged && !legacyPlaceScopeUnconfirmed && !identitiesChanged) return receipt;
    const updated = { ...receipt, selectedPlaces: places,
      ...(places.length || receipt.placeWorkspaceDependency !== undefined ? { placeWorkspaceDependency: source.placeWorkspaceDependency
        ?? receipt.placeWorkspaceDependency ?? `${receipt.chatId}:0` } : {}),
      selectedStates: states, selectedCseChanges: changes };
    if (plan) {
      const floors = effectiveFloors.flatMap(floor => {
        const items = floor.items.filter(item => item.kind === 'manualArtifact' || item.rawWitness
          || (!peopleUnavailable || item.kind === 'summary') && (!placesUnavailable || !item.placeEntityId)
            && placeItemCurrent(item, floor.floorId));
        return items.length ? [{ ...floor, items }] : [];
      });
      updated.timeDependencies = { ...receipt.timeDependencies, renderPlan: { ...plan, floors, ...(refreshLinks ? { effectivePlaceDependency: source.placeWorkspaceDependency } : {}) } };
      const corrections = Object.fromEntries(receipt.timeDependencies.corrections.map(item => [item.key, item]));
      return withoutStaleTime(updated, source, { corrections, reminders: receipt.timeDependencies.reminders }, null, { trimPlacesFirst: true, placeCorrections }) ?? receipt;
    }
    updated.injectionText = refreshLegacyAuxiliaryText(receipt, places, peopleUnavailable, placesUnavailable || legacyPlaceScopeUnconfirmed);
    updated.stages = receipt.stages ? { ...receipt.stages, estimatedTokenCount: estimateRecallTokens(updated.injectionText) } : null;
    return identitiesChanged ? replaceLegacyCseSelection({ ...receipt, injectionText: updated.injectionText }, updated) : updated;
  }
}
