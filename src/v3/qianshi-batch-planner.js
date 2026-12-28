import { createEffectiveMemoryView } from './effective-memory.js';
import { resolveIdentityEntityId } from './entity-identity.js';
import { resolveProcessingPrompt } from '../internal-processing-prompt.js';
import { deterministicUuid } from './foundation-domain.js';
import { memorySourceFloorIds, validateFloorMemory } from './memory-schema.js';
import { currentMemoryMap, effectiveSummary, floorMessageIndex } from './memory-snapshot.js';
import { compileQianshiDelta, effectiveQianshiDelta, prepareQianshiCandidates, QIANSHI_CANDIDATE_CHARACTER_BUDGET } from './qianshi-domain.js';
import { validateQianshiDelta } from './qianshi-schema.js';
import { estimateRecallTokens } from './recall-text.js';

// 从调用方固定的快照准备候选和分批材料，运行时负责派发及提交。
function errorWith(code, message) { return Object.assign(new Error(message), { code }); }

export const qianshiEventSemanticSignature = event => JSON.stringify({ id: event.id, matterId: event.matterId, updatesMatter: event.updatesMatter,
  title: event.title, description: event.description, status: event.status, actionStatus: event.actionStatus ?? null, ...(typeof event.following === 'boolean' ? { following: event.following } : {}), storyTime: event.storyTime,
  scheduledTime: event.scheduledTime, people: event.people, object: event.object, sourceFloorId: event.sourceFloorId,
  continuesFromEventIds: event.continuesFromEventIds, narrativeEventId: event.narrativeEventId ?? null,
  ...(event.scheduleChange ? { scheduleChange: event.scheduleChange } : {}) });

const qianshiHistoryBudgetRequest = inputs => ({ task: 'extractQianshiHistoryV1',
  qianshiCandidates: inputs.map((_, index) => ({ key: `candidate-budget-${index + 1}`, candidateType: 'matter',
    title: '候'.repeat(QIANSHI_CANDIDATE_CHARACTER_BUDGET) })),
  floors: inputs.map(input => ({ ...input, qianshiCandidateKeys: [] })) });

export function prepareQianshiHistoryBatches(source, liveFloors, includeEmptyFloors, safeInput, estimateInputTokens) {
  const memoryByFloor = currentMemoryMap(source), items = [], unavailable = [];
  const aggregateSkippedFloors = [];
  const projection = source.identityProjection ?? {};
  const context = createEffectiveMemoryView(liveFloors.map(floor => memoryByFloor.get(floor.id)).filter(Boolean), projection.placeWorkspace,
    { eligibleFloorIds: new Set(liveFloors.map(floor => floor.id)), entities: source.entities, resolve: id => resolveIdentityEntityId(id, projection) });
  for (const floor of liveFloors) {
    const memory = memoryByFloor.get(floor.id);
    if (!memory) { unavailable.push({ floorId: floor.id, assistantSeq: floor.assistantSeq }); continue; }
    const delta = memory.qianshiDelta;
    const effectiveDelta = effectiveQianshiDelta(memory);
    if (effectiveDelta.events.length) continue;
    const aggregate = memorySourceFloorIds(memory).length !== 1 || memorySourceFloorIds(memory)[0] !== floor.id;
    // 只允许显式重查真正的空结果；历史候选、人工删除和聚合来源继续受原保护。
    const recheckEmpty = includeEmptyFloors === true && delta?.status === 'empty'
      && Array.isArray(delta.events) && delta.events.length === 0 && !(delta.deletedEventIds?.length)
      && !effectiveDelta.reviewEvents.length && !effectiveDelta.reviewRelations.length;
    if (delta?.status === 'ready' || delta?.status === 'empty' && !recheckEmpty) continue;
    if (aggregate) aggregateSkippedFloors.push({ floorId: floor.id, assistantSeq: floor.assistantSeq });
    if (aggregate) continue;
    const sourceCanonicalContent = memory.sourceCanonicalContent || floor.content.canonicalContent;
    const input = { floorKey: `floor-${floor.assistantSeq}`, assistantSeq: floor.assistantSeq, sourceCanonicalContent,
      sourceUserInputSnapshot: memory.sourceUserInputSnapshot ?? null,
      effectiveSummary: context.projectSummary(memory), existingStatus: delta?.status ?? 'unprocessed' };
    items.push({ floorId: floor.id, assistantSeq: floor.assistantSeq, displayMessageIndex: floorMessageIndex(floor), rawFingerprint: floor.content.rawFingerprint,
      memoryId: memory.id, recheckEmpty, input });
  }
  const batches = [], budgetSkippedFloors = [];
  const estimateBatch = batchItems => estimateInputTokens(qianshiHistoryBudgetRequest(batchItems.map(item => item.input)));
  for (const item of items) {
    const singleFloorEstimate = estimateBatch([item]);
    if (singleFloorEstimate > safeInput) { item.budgetExceeded = true; budgetSkippedFloors.push({ floorId: item.floorId, assistantSeq: item.assistantSeq, estimatedInputTokens: singleFloorEstimate }); continue; }
    const last = batches.at(-1);
    const proposedEstimate = last ? estimateBatch([...last.items, item]) : singleFloorEstimate;
    if (!last || proposedEstimate > safeInput) batches.push({ items: [item], tokenEstimate: singleFloorEstimate });
    else { last.items.push(item); last.tokenEstimate = proposedEstimate; }
  }
  return { items, unavailable, aggregateSkippedFloors, batches, budgetSkippedFloors };
}

export function qianshiRejudgeRecords(source, memory) {
  const reviews = new Set(source.followingReviewEventIds ?? []);
  return memory.qianshiDelta.events.filter(event => !(memory.qianshiDelta.deletedEventIds ?? []).includes(event.id))
    .map((event, index) => ({ event, key: `record-${index + 1}` })).filter(({ event }) => !reviews.has(event.id));
}

export function createQianshiBatchPlanner({ qianshiGraphProjector, liveFloorsFor }) {
  function prepareQianshiRejudgeBatch(source, items, identitySnapshot, staged = [], candidateCache = null) {
    const stagedByFloor = new Map(staged.map(memory => [memory.floorId, memory]));
    const memories = currentMemoryMap(source), localRecordKeys = new Map();
    for (const item of items) {
      const memory = memories.get(item.floorId);
      qianshiRejudgeRecords(source, memory).forEach(({ event, key }) => localRecordKeys.set(event.id, `${item.input.floorKey}:${key}`));
    }
    const sharedCandidates = [], sharedBySignature = new Map(), prepared = [];
    for (const item of items) {
      const floorIndex = source.floors.findIndex(floor => floor.id === item.floorId);
      let cached = candidateCache?.get(item.floorId);
      if (!cached) {
        const prefixFloors = source.floors.slice(0, floorIndex), prefixIds = new Set(prefixFloors.map(floor => floor.id));
        const prefix = { ...source, floors: prefixFloors,
          floorMemories: source.floorMemories.filter(memory => prefixIds.has(memory.floorId))
            .map(memory => stagedByFloor.get(memory.floorId) ?? memory) };
        const projection = qianshiGraphProjector(prefix, { calendar: source.calendar, identityProjection: identitySnapshot });
        cached = { eventMap: new Map(projection.events.map(event => [event.id, event])),
          candidates: prepareQianshiCandidates(prefix, { canonicalContent: item.input.sourceCanonicalContent,
            precedingUserInput: item.input.sourceUserInputSnapshot, identityProjection: identitySnapshot,
            includeEventContextCandidates: true, projection }) };
        candidateCache?.set(item.floorId, cached);
      }
      const { eventMap, candidates } = cached;
      const candidateKeys = [], candidateBindings = [];
      for (const [index, candidate] of candidates.request.entries()) {
        const binding = candidates.bindings[index];
        if (!binding) continue;
        // 本批前楼的事实已在records中，只传明确来源键，编译时绑定其新判结果。
        const localKey = localRecordKeys.get(binding.latestEventIds?.[0] ?? binding.originEventId);
        if (localKey) { candidateKeys.push(localKey); continue; }
        const { key: _localKey, ...value } = candidate;
        const signature = JSON.stringify({ candidate: value, matterId: binding.matterId, latestEventIds: binding.latestEventIds });
        let shared = sharedBySignature.get(signature);
        if (!shared) {
          const key = `candidate-${sharedCandidates.length + 1}`;
          shared = { key, candidate: { key, ...value } };
          sharedBySignature.set(signature, shared); sharedCandidates.push(shared.candidate);
        }
        const eventIds = [...new Set([binding.originEventId, ...(binding.latestEventIds ?? [])].filter(Boolean))];
        candidateKeys.push(shared.key);
        candidateBindings.push({ ...binding, key: shared.key, semanticSignatures: Object.fromEntries(eventIds.map(id => [id,
          eventMap.has(id) ? qianshiEventSemanticSignature(eventMap.get(id)) : null])) });
      }
      prepared.push({ item, floor: source.floors[floorIndex], oldMemory: memories.get(item.floorId), candidateBindings,
        request: { floorKey: item.input.floorKey, source: item.input.sourceCanonicalContent, summary: item.input.effectiveSummary,
          precedingUserInput: item.input.sourceUserInputSnapshot, records: item.input.records,
          requiredRecordKeys: item.input.records.map(record => record.key), qianshiCandidateKeys: candidateKeys } });
    }
    return { prepared, sharedBindings: new Map(prepared.flatMap(value => value.candidateBindings.map(binding => [binding.key, binding]))), request: { task: 'rejudgeStoredQianshiV1', qianshiCandidates: sharedCandidates,
      floors: prepared.map(value => value.request) } };
  }

  function prepareQianshiRejudgeBatches(source, items, identitySnapshot, { maxInput, maxOutput, budgetSystemPrompt }) {
    // 首批候选已确定；后批增长预留使用单楼实际余量。旧记录只回判断，正文容量另给漏记事件和关系。
    const candidateReserveTokens = estimateRecallTokens('候'.repeat(QIANSHI_CANDIDATE_CHARACTER_BUDGET));
    const estimateOutput = batchItems => 200 + batchItems.reduce((sum, item) => sum + 100 + item.input.records.length * 140
      + Math.max(600, Math.ceil(estimateRecallTokens(item.input.sourceCanonicalContent) / 3)), 0);
    const batches = [], candidateCache = new Map();
    let lastRequest = null;
    for (const item of items) {
      const last = batches.at(-1), batchItems = [...(last?.items ?? []), item];
      const proposed = prepareQianshiRejudgeBatch(source, batchItems, identitySnapshot, [], candidateCache);
      lastRequest = proposed.request;
      const inputTokens = estimateRecallTokens(`${budgetSystemPrompt}\n${JSON.stringify(proposed.request)}`);
      const outputTokens = estimateOutput(batchItems);
      if (last && (inputTokens + last.reservedInputTokens > maxInput || outputTokens > maxOutput)) {
        const single = prepareQianshiRejudgeBatch(source, [item], identitySnapshot, [], candidateCache);
        const singleInputTokens = estimateRecallTokens(`${budgetSystemPrompt}\n${JSON.stringify(single.request)}`);
        batches.push({ items: [item], inputTokens: singleInputTokens,
          reservedInputTokens: Math.min(candidateReserveTokens, Math.max(0, maxInput - singleInputTokens)),
          outputTokens: estimateOutput([item]) });
      } else if (last) Object.assign(last, { items: batchItems, inputTokens, outputTokens });
      else batches.push({ items: [item], inputTokens, outputTokens, reservedInputTokens: 0 });
    }
    if (batches.some(batch => batch.inputTokens > maxInput || batch.outputTokens > maxOutput)) {
      throw errorWith('QIANSHI_REJUDGE_INPUT_BUDGET', '所选范围有单楼完整材料超过整理容量；本次未调用模型。');
    }
    return { batches, singleBatchRequest: batches.length === 1 ? lastRequest : null };
  }

  function prepareQianshiFollowup(source, identitySnapshot, { maxInputTokens, maxOutputTokens, systemPrompt, processingPromptSnapshot, excludedMatterIds = null }) {
    const projection = qianshiGraphProjector(source, { calendar: source.calendar, identityProjection: identitySnapshot });
    const events = new Map(projection.events.map(event => [event.id, event]));
    const todos = projection.matters.filter(matter => !matter.synthetic && matter.following !== false && !excludedMatterIds?.has(matter.matterId)
      && ['planned', 'inProgress'].includes(matter.status) && events.get(matter.currentEventId)?.updatesMatter === true);
    const protectedCount = todos.filter(matter => matter.currentStatusManuallyEdited).length;
    const selected = todos.filter(matter => !matter.currentStatusManuallyEdited);
    const memories = currentMemoryMap(source), users = [], userKeys = new Map(), timeline = [];
    for (const floor of source.floors) {
      const memory = memories.get(floor.id);
      if (!memory || memory.recordStatus !== 'active') continue;
      const userRefs = [];
      for (const message of memory.sourceUserInputSnapshot?.messages ?? []) {
        const signature = JSON.stringify(message);
        if (!userKeys.has(signature)) {
          const key = `user-${users.length + 1}`;
          userKeys.set(signature, key); users.push({ key, ...message });
        }
        userRefs.push(userKeys.get(signature));
      }
      const summary = effectiveSummary(memory) || '';
      timeline.push({ floorKey: `floor-${floor.assistantSeq}`, summary, userRefs });
    }
    const cutoff = liveFloorsFor(source).filter(floor => memories.get(floor.id)?.recordStatus === 'active').at(-1);
    const memory = cutoff && memories.get(cutoff.id);
    const matters = selected.map((matter, index) => ({ key: `matter-${index + 1}`, status: matter.status, following: matter.following,
      ...(matter.manualStatusOverride ? { manualStatus: true } : {}),
      ...(matter.trackingOverride === true ? { tracking: 'following' } : {}),
      records: matter.recordIds.filter(id => !events.get(id)?.followingReviewOfEventId).map(id => {
        const event = events.get(id);
        return { floorKey: `floor-${event.assistantSeq}`, title: event.id === matter.currentNarrativeEventId ? matter.title : event.title,
          description: event.description,
          object: event.object, people: event.people.map(person => person.name), storyTime: event.storyTime,
          scheduledTime: event.scheduledTime, updatesMatter: event.updatesMatter, ...(event.id === matter.origin.eventId ? { isOrigin: true } : {}), isCurrent: event.id === matter.currentEventId };
      }) }));
    const bindings = new Map(selected.map((matter, index) => [matters[index].key, { matter, event: events.get(matter.currentEventId) }]));
    const estimate = request => estimateRecallTokens(`${resolveProcessingPrompt(processingPromptSnapshot)}\n\n${systemPrompt}\n${JSON.stringify(request)}`);
    const usersByKey = new Map(users.map(user => [user.key, user]));
    const requestFor = (group, rows, previousDecisions = [], finalWindow = true) => ({ task: 'reviewQianshiFollowingV1',
      throughFloorKey: cutoff ? `floor-${cutoff.assistantSeq}` : null, matters: group,
      users: [...new Set(rows.flatMap(row => row.userRefs))].map(key => usersByKey.get(key)), timeline: rows,
      requiredMatterKeys: group.map(matter => matter.key), previousDecisions, finalWindow });
    const outputTokens = group => 200 + group.length * 512;
    const reserveFor = group => group.map(matter => ({ key: matter.key, status: 'inProgress', following: true,
      reason: '据'.repeat(240), evidenceFloorKeys: Array(8).fill(`floor-${source.floors.at(-1)?.assistantSeq ?? 1}`) }));
    const fits = (group, rows, previous = []) => outputTokens(group) <= maxOutputTokens && estimate(requestFor(group, rows, previous, false)) <= maxInputTokens;
    const batches = [];
    if (matters.length) {
      if (!cutoff || memorySourceFloorIds(memory).length !== 1 || !['ready', 'partial', 'empty', 'pending'].includes(memory.qianshiDelta?.status)) {
        throw errorWith('QIANSHI_FOLLOWUP_TARGET_UNAVAILABLE', '最新有效楼没有可追加跟进判断的千事档案，跟进复核未开始。');
      }
      if (memory.qianshiDelta.events.length + matters.length > 160 || memory.qianshiDelta.relations.length + matters.length > 320) {
        throw Object.assign(errorWith('QIANSHI_FOLLOWUP_CAPACITY', '最新楼的千事剩余容量不足以保存全部可能变化的跟进判断，跟进复核未调用模型。'), { totalMatters: matters.length, protectedMatters: protectedCount });
      }
      if (fits(matters, timeline)) batches.push({ group: matters, timeline, finalWindow: true, estimatedInputTokens: estimate(requestFor(matters, timeline)) });
      else {
        const groups = [];
        for (const matter of matters) {
          const group = [...(groups.at(-1) ?? []), matter];
          if (fits(group, [], reserveFor(group)) || fits(group, timeline)) {
            if (groups.length) groups[groups.length - 1] = group; else groups.push(group);
          } else if (fits([matter], [], reserveFor([matter])) || fits([matter], timeline)) groups.push([matter]);
          else throw errorWith('QIANSHI_FOLLOWUP_INPUT_BUDGET', '单项完整线与跟进判断超过复核容量，跟进复核未调用模型。');
        }
        for (const group of groups) {
          if (fits(group, timeline)) {
            batches.push({ group, timeline, finalWindow: true, estimatedInputTokens: estimate(requestFor(group, timeline)) });
            continue;
          }
          const reserve = reserveFor(group), windows = [];
          const windowRows = timeline.map(row => ({ ...row, part: 0 }));
          let offset = 0;
          while (offset < windowRows.length) {
            // Search whole-floor boundaries instead of serializing the growing window once per floor.
            let low = 1, high = windowRows.length - offset, count = 0;
            while (low <= high) {
              const middle = Math.floor((low + high) / 2);
              if (fits(group, windowRows.slice(offset, offset + middle), reserve)) { count = middle; low = middle + 1; }
              else high = middle - 1;
            }
            if (count) {
              windows.push(windowRows.slice(offset, offset + count));
              offset += count;
              continue;
            }
            const row = windowRows[offset];
            low = 1; high = row.summary.length;
            let length = 0;
            while (low <= high) {
              const middle = Math.floor((low + high) / 2);
              if (fits(group, [{ ...row, summary: row.summary.slice(0, middle) }], reserve)) { length = middle; low = middle + 1; }
              else high = middle - 1;
            }
            if (!length) throw errorWith('QIANSHI_FOLLOWUP_INPUT_BUDGET', '完整后续材料无法装入跟进复核容量。');
            windows.push([{ ...row, summary: row.summary.slice(0, length) }]);
            const remaining = row.summary.slice(length);
            if (remaining) windowRows[offset] = { ...row, summary: remaining, part: row.part + 1 };
            else offset += 1;
          }
          windows.forEach((rows, index) => {
            if (!fits(group, rows, reserve)) throw errorWith('QIANSHI_FOLLOWUP_INPUT_BUDGET', '跟进复核窗口超过完整输入容量。');
            batches.push({ group, timeline: rows, finalWindow: index === windows.length - 1,
              estimatedInputTokens: estimate(requestFor(group, rows, reserve, index === windows.length - 1)) });
          });
        }
      }
    }
    return { cutoff, memory, matters, bindings, protectedCount, batches, systemPrompt, requestFor, estimate,
      estimatedInputTokens: batches.reduce((sum, batch) => sum + batch.estimatedInputTokens, 0) };
  }

  return { prepareQianshiRejudgeBatch, prepareQianshiRejudgeBatches, prepareQianshiFollowup };
}

export async function compileQianshiFollowup(source, followup, decisions, identitySnapshot, jobId, timestamp) {
  const additions = [], candidateBindings = [], recordBindings = [];
  for (const decision of decisions) {
    const { matter, event } = followup.bindings.get(decision.key);
    if (decision.status === matter.status && decision.following === matter.following) continue;
    const id = await deterministicUuid(['qianshi-followup-v1', followup.cutoff.id, matter.matterId, event.id, decision.status, decision.following]);
    if (followup.memory.qianshiDelta.events.some(value => value.id === id)) continue;
    candidateBindings.push({ key: decision.key, kind: 'matter', matterId: matter.matterId, latestEventIds: [event.id],
      latestScheduledTime: matter.scheduledTime, scheduleManuallyEdited: matter.scheduleManuallyEdited });
    recordBindings.push({ key: decision.key, event: { id } });
    additions.push({ key: decision.key, title: matter.title, description: `跟进复核（截至第 ${followup.cutoff.assistantSeq} 个 AI 楼）：${decision.reason}`,
      status: decision.status, following: decision.following, storyTime: event.storyTime,
      object: event.object, people: event.people.map(person => person.name), matter: true,
      links: [{ candidateKey: decision.key, kind: 'progress' }] });
  }
  if (!additions.length) return null;
  const nowValue = timestamp();
  const delta = await compileQianshiDelta({ packet: { qianshi: { events: additions, order: [] } }, floor: followup.cutoff,
    candidateBindings, recordBindings, entities: source.entities, identityProjection: identitySnapshot, now: nowValue });
  if (delta.status !== 'ready' || delta.events.length !== additions.length) throw errorWith('QIANSHI_FOLLOWUP_RESULT_INVALID', '跟进判断未能完整转换为有效进展，跟进复核结果未保存。');
  const prior = followup.memory.qianshiDelta;
  const qianshiDelta = validateQianshiDelta({ ...prior, status: prior.status === 'empty' ? 'ready' : prior.status,
    events: [...prior.events, ...delta.events], relations: [...prior.relations, ...delta.relations] }, { floorId: followup.cutoff.id });
  return validateFloorMemory({ ...followup.memory, id: await deterministicUuid(['v3-qianshi-followup-memory', followup.memory.id, jobId, qianshiDelta]),
    qianshiDelta, updatedAt: nowValue, supersedes: followup.memory.id }, { expectedChatId: source.root.chatId });
}
