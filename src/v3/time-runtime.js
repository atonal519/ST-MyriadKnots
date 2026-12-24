import { calendarKey } from './calendar-rules.js';
import { createTimeReadTrace } from './recall-time-check.js';
import { monotonic } from '../tt-timing.js';
import { ttDaily } from '../tt-daily.js';
import { stableJson } from '../memory-transfer-json.js';
import { createActivitySignal } from '../plugin-activity.js';
import { withBaseProcessingPrompt } from '../internal-processing-prompt.js';
import { estimateRecallTokens } from './recall-selector.js';
import { TIME_HEAD_ID, TIME_INPUT_TOKENS, prepareTimeBatch, serializeTimeRequest, estimateTimeRequestTokens, compileTimeResponse, compileTimeEdits, compileTimeCreate, evaluateTimeBatches, replayTimeBatches, sanitizeTimeBatchForDeletion, sanitizeTimeHeadForDeletion, projectTime, effectiveTime, sameTimeValue, timeRecallProjection, timeFingerprint, validTimeProjection, normalizeTimeKeywords, timeBodyReads, timeItemFailures, linkedTimeFollowing, manualTimeEdits, storyTimes } from './time-engine.js';
import { projectRecallSource } from './recall-source.js';
import { sanitizeTaskMetadata } from './safe-metadata.js';
import { publicErrorMessage } from '../public-error.js';
import { newIdentityUuid } from '../identity.js';
import { readRecentBodyStoryTimes, readTimeBody, timeBodyStart, resolveTimeStart, resolveReplacedTimeStart, planTimeBody } from './time-body.js';
import { ANNUAL_SETTING_SYSTEM_PROMPT, buildAnnualSettingSources, compileAnnualSettingResponse, projectAnnualSettings } from './time-annual-setting.js';
import { prepareQianshiCandidates, projectQianshiGraph } from './qianshi-domain.js';
import { migrationPartition } from './migration-prefix.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';

const channelUnavailable = error => ['QQJ_DISABLED', 'QQJ_CONFIG', 'QQJ_PRESET_INVALID', 'QQJ_AUTH', 'QQJ_NOT_FOUND', 'QQJ_RATE_LIMIT'].includes(error?.code)
  || [401, 403, 404, 429].includes(Number(error?.httpStatus ?? error?.status));

export function createTimeStore({ client }) {
  const BATCH_READ_CONCURRENCY = 16;
  let cachedSnapshot = null, readEpoch = 0, readSequence = 0, invalidatedAt = null;
  const pendingReads = new Map(), publishing = new Map();
  const readVersion = chatId => ttDaily() ? (publishing.has(chatId) ? null : readEpoch) : 0;
  const collection = chatId => `chat-${chatId}`;
  const readRecord = async (chatId, id, timeRead) => {
    try { return await client.get(collection(chatId), id, timeRead ? { timeRead } : undefined); }
    catch (error) { if (error?.status === 404) return { data: null, revision: 0 }; throw error; }
  };
  async function readSnapshot(chatId, trace) {
    const token = readEpoch;
    const superseded = () => token !== readEpoch && trace.obsoleteRecall() && ttDaily();
    const head = await readRecord(chatId, TIME_HEAD_ID, trace);
    // Never enqueue a fresh batch for a superseded, unshared projection.
    // Already issued work and any other consumers keep their original lock.
    if (superseded()) return null;
    if (!head.data) {
      if (cachedSnapshot?.chatId === chatId && token === readEpoch) cachedSnapshot = null;
      return { head: null, revision: 0, batches: [] };
    }
    if (head.data.schemaVersion !== 1 || head.data.chatId !== chatId || !Array.isArray(head.data.batchIds)) throw new Error('时间记录头无效。');
    // Every read confirms the mutable head. Supported edits append new batches,
    // and permanent deletion publishes replacement IDs before deleting old ones;
    // an unchanged head revision therefore owns the same confirmed batch snapshot.
    const confirmed = cachedSnapshot?.chatId === chatId && cachedSnapshot.value.revision === head.revision
      && cachedSnapshot.generationId === head.generationId && token === readEpoch
      && JSON.stringify(cachedSnapshot.value.head.batchIds) === JSON.stringify(head.data.batchIds)
      ? cachedSnapshot.value : null;
    const reused = confirmed?.batchRecords.length ?? 0;
    if (confirmed && reused === head.data.batchIds.length) {
      trace.hit();
      return { ...confirmed, head: head.data };
    }
    if (reused) trace.reuse(reused);
    const batches = [], batchRecords = [];
    const envelopes = new Array(head.data.batchIds.length);
    for (let i = 0; i < reused; i++) envelopes[i] = confirmed.batchRecords[i];
    if (typeof client.getMany === 'function') {
      for (let offset = reused; offset < envelopes.length; offset += 64) {
        if (superseded()) return null;
        const ids = head.data.batchIds.slice(offset, offset + 64);
        trace.batch();
        const loaded = await client.getMany(collection(chatId), ids, { ttBatch: trace, timeRead: trace });
        if (!Array.isArray(loaded) || loaded.length !== ids.length) throw new Error('时间增量记录无效。');
        for (let index = 0; index < ids.length; index++) {
          const item = loaded[index];
          if (!item || item.recordId !== ids[index] || ![200, 404, 500].includes(item.status)) throw new Error('时间增量记录无效。');
          if (item.status === 500) throw Object.assign(new Error('时间增量记录读取失败（HTTP 500）。'), { status: 500 });
          envelopes[offset + index] = item.status === 404 ? { data: null, revision: 0 } : item.envelope;
        }
      }
    } else {
      let cursor = reused, firstError = null;
      async function worker() {
        while (!firstError) {
          const index = cursor++;
          if (index >= head.data.batchIds.length) return;
          try { envelopes[index] = await readRecord(chatId, head.data.batchIds[index]); }
          catch (error) { firstError ??= error; }
        }
      }
      await Promise.all(Array.from({ length: Math.min(BATCH_READ_CONCURRENCY, envelopes.length) }, () => worker()));
      if (firstError) throw firstError;
    }
    for (const [index, envelope] of envelopes.entries()) {
      if (!envelope?.data || envelope.data.chatId !== chatId || envelope.data.schemaVersion !== 1) throw new Error('时间增量记录无效。');
      batches.push(envelope.data); batchRecords.push({ id: head.data.batchIds[index], revision: envelope.revision, data: envelope.data });
    }
    const value = { head: head.data, revision: head.revision, batches, batchRecords };
    if (token === readEpoch) cachedSnapshot = { chatId, generationId: head.generationId, value: structuredClone(value) };
    return value;
  }
  async function read(chatId, { timeCheck, onVersion } = {}) {
    // A check behind our own write would otherwise start on a known-invalid
    // cache, then enqueue every old batch. Its original deadline keeps running.
    const fence = timeCheck && publishing.get(chatId);
    if (fence) {
      timeCheck.step?.('publication');
      await fence.done;
      if (fence.cancelled || timeCheck.cancelled() || publishing.has(chatId)) return null;
      timeCheck.step?.('read');
    }
    const version = readVersion(chatId);
    onVersion?.(version);
    let pending = pendingReads.get(chatId);
    const shared = Boolean(pending);
    if (!pending) {
      const trace = createTimeReadTrace(++readSequence, timeCheck?.phase ?? 'time', readEpoch, invalidatedAt);
      pending = { trace, promise: readSnapshot(chatId, trace) };
      pendingReads.set(chatId, pending);
    }
    pending.trace.observe(timeCheck, shared);
    try {
      const value = await pending.promise;
      // The shared snapshot may still be needed by another consumer. Avoid
      // copying a large graph for a foreground consumer which already left.
      if (timeCheck && (timeCheck.cancelled() || version !== readVersion(chatId))) return null;
      return structuredClone(value);
    }
    finally { if (pendingReads.get(chatId) === pending) pendingReads.delete(chatId); }
  }
  const refsFloor = (refs, floorId, fields = ['floorId']) => Array.isArray(refs)
    && refs.some(ref => ref && fields.some(field => ref[field] === floorId));
  const batchReferencesFloor = (batch, floorId) => batch?.cutoffFloorId === floorId
    || refsFloor(batch?.dependencies, floorId)
    || refsFloor(batch?.bodyReads, floorId)
    || refsFloor(batch?.clockWitnesses, floorId)
    || refsFloor(batch?.fragments, floorId)
    || (batch?.changes ?? []).some(change => change?.reviewAssessment?.applicableFloorId === floorId
      || change?.projection?.applicableFloorId === floorId
      || refsFloor(change?.sourceRefs, floorId)
      || refsFloor(change?.stateRefs, floorId, ['sourceFloorId']));
  async function hasFloorReference(chatId, floorId) {
    const snapshot = await read(chatId);
    const head = snapshot.head;
    if (!head) return false;
    if (head.bodyStart?.floorId === floorId
      || head.currentReviewAttempt?.cutoffFloorId === floorId
      || head.lastRun?.cutoffFloorId === floorId
      || head.lastRun?.sourceScope?.floorId === floorId
      || refsFloor(head.lastRun?.fragments, floorId)
      || refsFloor(head.lastRun?.bodyReads, floorId)
      || refsFloor(head.lastRun?.clockWitnesses, floorId)
      || (head.lastRun?.failedBodyAttempts ?? []).some(attempt => attempt?.cutoffFloorId === floorId
        || refsFloor(attempt?.fragments, floorId))) return true;
    return snapshot.batches.some(batch => batchReferencesFloor(batch, floorId));
  }
  function invalidateReads(chatId) {
    readEpoch += 1;
    invalidatedAt = monotonic();
    if (chatId) pendingReads.get(chatId)?.trace.invalidate();
    else for (const pending of pendingReads.values()) pending.trace.invalidate();
    if (!chatId || cachedSnapshot?.chatId === chatId) cachedSnapshot = null;
    if (chatId) pendingReads.delete(chatId); else pendingReads.clear();
  }
  // Keep only the confirmed immutable prefix after our own successful TT
  // publication. This is not a cache hit until the next native head GET agrees.
  function publishedPrefix(previous, change, saved) {
    if (!previous?.generationId || !saved?.data) return null;
    const { value, chatId, generationId } = previous;
    if (change.batchId) {
      return saved.revision === 1 && saved.data.id === change.batchId && saved.data.chatId === chatId
        && !value.head.batchIds.includes(change.batchId) ? previous : null;
    }
    const head = saved.data;
    if (change.revision !== value.revision || saved.revision !== value.revision + 1
      || saved.generationId !== generationId || head.schemaVersion !== 1 || head.chatId !== chatId
      || !Array.isArray(head.batchIds) || head.batchIds.length < value.head.batchIds.length
      || !value.head.batchIds.every((id, i) => head.batchIds[i] === id)) return null;
    return { chatId, generationId, value: { ...value, revision: saved.revision, head: { batchIds: head.batchIds.slice() } } };
  }

  async function write(chatId, operation, change = null) {
    const local = ttDaily(), prior = local && change && cachedSnapshot?.chatId === chatId ? cachedSnapshot : null;
    invalidateReads(chatId);
    const ticket = readEpoch;
    let fence;
    if (local) {
      fence = publishing.get(chatId);
      if (!fence) {
        fence = { writers: 0 };
        fence.done = new Promise(resolve => { fence.finish = resolve; });
        publishing.set(chatId, fence);
      }
      fence.writers++;
    }
    let next = null;
    try {
      const saved = await operation();
      if (prior && ticket === readEpoch) next = publishedPrefix(prior, change, saved);
      return saved;
    } finally {
      invalidateReads(chatId);
      if (next && !cachedSnapshot) cachedSnapshot = next;
      if (fence && --fence.writers === 0) {
        if (publishing.get(chatId) === fence) publishing.delete(chatId);
        fence.finish();
      }
    }
  }
  function invalidate(chatId) {
    invalidateReads(chatId);
    for (const [id, fence] of publishing) if (!chatId || id === chatId) {
      publishing.delete(id);
      fence.cancelled = true;
      fence.finish();
    }
  }
  const putHead = (chatId, data, revision, signal) => write(chatId, async () => {
    try { return await client.put(collection(chatId), TIME_HEAD_ID, data, revision, { signal }); }
    catch (error) {
      // The head is the publication point; a lost response must not rewrite an
      // already committed result as failed or leave manual recall projections stale.
      try {
        const saved = await readRecord(chatId, TIME_HEAD_ID);
        if (saved.revision === revision + 1 && stableJson(saved.data) === stableJson(data)) return saved;
      } catch { /* The original write remains unconfirmed. */ }
      throw error;
    }
  }, { revision });
  const putBatch = (chatId, data, signal) => write(chatId, () => client.put(collection(chatId), data.id, data, 0, { signal }), { batchId: data.id });
  async function requirePermanentDelete() {
    let health;
    try { health = await client.health?.(); }
    catch (cause) {
      if (cause?.name === 'AbortError') throw cause;
      const error = new Error('批量永久删除需要更新白鳥后端；本次没有改动时间记录。');
      error.code = 'QQJ_TIME_PERMANENT_DELETE_UNAVAILABLE'; error.cause = cause; throw error;
    }
    if (health?.capabilities?.permanentDelete !== true || typeof client.removePermanent !== 'function') {
      const error = new Error('批量永久删除需要更新白鳥后端；本次没有改动时间记录。');
      error.code = 'QQJ_TIME_PERMANENT_DELETE_UNAVAILABLE'; throw error;
    }
  }
  const removePermanent = (chatId, id, revision, signal) => write(chatId, () => client.removePermanent(collection(chatId), id, revision, { signal }));
  async function copyPrefix(sourceChatId, targetChatId, retainedFloors, signal, { migration = false } = {}) {
    const target = await read(targetChatId);
    if (target.head) {
      const source = migration ? await read(sourceChatId) : null;
      return migration ? Object.freeze({ batchIds: Object.freeze(target.head.batchIds.slice()), sourceHeadSnapshot: source?.head ? structuredClone(source.head) : null })
        : Object.freeze(target.head.batchIds.slice());
    }
    const source = await read(sourceChatId);
    if (!source.head) return migration ? Object.freeze({ batchIds: Object.freeze([]), sourceHeadSnapshot: null }) : Object.freeze([]);
    const normalized = retainedFloors.map(floor => ({ ...floor, canonicalFingerprint: floor.content?.canonicalFingerprint ?? floor.canonicalFingerprint,
      content: typeof floor.content === 'string' ? floor.content : floor.content?.canonicalContent }));
    const floors = new Set(normalized.map(floor => floor.id));
    const candidates = source.batches.filter(batch => floors.has(batch.cutoffFloorId) && (batch.dependencies ?? []).every(ref => floors.has(ref.floorId)));
    const observations = new Map(), batches = [];
    for (const batch of candidates) {
      if ((batch.changes ?? []).some(item => item.previousObservationKey && observations.get(item.id) !== item.previousObservationKey)) continue;
      batches.push(batch); for (const item of batch.changes ?? []) observations.set(item.id, item.observationKey);
    }
    const ids = [];
    for (const batch of batches) {
      const copied = { ...structuredClone(batch), chatId: targetChatId };
      await putBatch(targetChatId, copied, signal); ids.push(copied.id);
    }
    // A batch is not effective for the current read until the committed head references it.
    const partial = batches.at(-1)?.status === 'partial' ? batches.at(-1) : source.head.lastRun?.status === 'partial' ? batches.findLast(batch => batch.status === 'partial') : null;
    await putHead(targetChatId, { schemaVersion: 1, chatId: targetChatId, batchIds: ids,
      ...(migration ? { bodyStart: { awaitingFirst: true } } : source.head.bodyStart?.floorId && floors.has(source.head.bodyStart.floorId) ? { bodyStart: source.head.bodyStart } : {}),
      settingAnnualSources: structuredClone(source.head.settingAnnualSources ?? {}),
      lastAttemptSignature: batches.at(-1)?.signature ?? null, lastAttemptTime: batches.at(-1)?.currentTime ?? null,
      ...(source.head.currentReviewAttempt && floors.has(source.head.currentReviewAttempt.cutoffFloorId) && batches.some(batch => batch.currentReview) ? { currentReviewAttempt: source.head.currentReviewAttempt } : {}),
      ...(partial ? { lastRun: { status: 'partial', cutoffFloorId: partial.cutoffFloorId, cutoffAssistantSeq: partial.cutoffAssistantSeq, itemErrors: partial.itemErrors, message: '已保留部分成功事项；失败项可在后续新正文或手动补查时再试。' } } : {}) }, 0, signal);
    return migration ? Object.freeze({ batchIds: Object.freeze(ids), sourceHeadSnapshot: structuredClone(source.head) })
      : Object.freeze(ids);
  }
  return Object.freeze({ read, readVersion, hasFloorReference, putHead, putBatch, requirePermanentDelete, removePermanent, copyPrefix, invalidate });
}

export async function prepareTimeRequest(reachable, batches = [], options = {}) {
  let qianshiProjection = null;
  try { qianshiProjection = projectQianshiGraph(reachable, { identityProjection: reachable.identityProjection }); } catch { /* Optional associations keep their existing unbound behavior. */ }
  const prepared = await prepareTimeBatch(reachable, batches, { ...options, qianshiProjection });
  const recall = await projectRecallSource(reachable, () => new Date());
  const subjects = new Set([...prepared.request.people.map(item => item.entityId), ...prepared.request.trackedItems.map(item => item.subjectEntityId)]);
  const linkFloors = new Set(prepared.request.observations.map(item => item.floorId));
  const linkedStates = new Set(prepared.trackedRecords.flatMap(item => (item.stateRefs ?? []).map(ref => ref.stateId)));
  prepared.request.currentStates = recall.currentState.filter(subject => subjects.has(subject.subjectEntityId)).flatMap(subject => ['core', 'adaptive', 'situational'].flatMap(layer => subject[layer].map(state => ({ ...state, subjectEntityId: subject.subjectEntityId, layer })))).filter(state => state.origin !== 'manual' && (linkFloors.has(state.sourceFloorId) || linkedStates.has(state.stateId)));
  try {
    const qianshi = prepareQianshiCandidates(reachable, { canonicalContent: [
      ...prepared.request.observations.map(item => item.description),
      ...prepared.request.trackedItems.map(item => `${item.label} ${item.observation}`),
    ].join('\n'), identityProjection: reachable.identityProjection, ...(qianshiProjection ? { projection: qianshiProjection } : {}) });
    prepared.request.qianshiCandidates = [...qianshi.request];
    prepared.qianshiCandidateBindings = [...qianshi.bindings];
  } catch {
    // 千事关联是可选输入；派生图异常不能阻断正文时间整理。
    prepared.request.qianshiCandidates = [];
    prepared.qianshiCandidateBindings = [];
  }
  prepared.request.chatId = reachable.root.chatId;
  const exposeExistingQianshiLinks = () => {
    const keyByRef = new Map(prepared.qianshiCandidateBindings.map(item => [`${item.matterId}|${item.originEventId}`, item.key]));
    prepared.request.trackedItems.forEach((item, index) => {
      const ref = prepared.trackedRecords[index]?.qianshiRef;
      const key = ref ? keyByRef.get(`${ref.matterId}|${ref.originEventId}`) : null;
      if (key) item.qianshiCandidateKey = key; else delete item.qianshiCandidateKey;
    });
  };
  exposeExistingQianshiLinks();
  while (estimateTimeRequestTokens(prepared.request, prepared.systemPrompt) > (options.inputTokens ?? TIME_INPUT_TOKENS) && prepared.request.qianshiCandidates.length) {
    prepared.request.qianshiCandidates.pop(); prepared.qianshiCandidateBindings.pop(); exposeExistingQianshiLinks();
  }
  while (estimateTimeRequestTokens(prepared.request, prepared.systemPrompt) > (options.inputTokens ?? TIME_INPUT_TOKENS) && prepared.request.currentStates.length) prepared.request.currentStates.pop();
  return prepared;
}

export function createTimeRuntime({ store, foundationStore, hostAdapter, session, generateTimeTask, waitForCurrentSummary = async () => false, processingPrompt = () => '', annualSettingsProvider = () => ({ ready: false }), storyCalendarProvider = () => null, sanitizerOptions = () => ({}), storyClockReferenceTags = () => '', newUuid = newIdentityUuid, getReachable = () => null, getMemoryState = () => null, getMemoryActivityState = getMemoryState, isEnabled = () => false, onInvalidate = () => {}, logger = console }) {
  let epoch = 0, active = null, last = null, pendingDeletionCount = 0, projectionCache = null, pendingReceipt = null, statusKey = null, statusRead = null, trackedItems = null, stoppedItems = null, annualItems = null, qianshiReferences = null, itemsKey = null, coverage = null, clockContentChanged = false, historyAuthorization = null, automatic = null, startingController = null;
  let refreshingStatuses = 0, summaryWaitController = null;
  const activity = createActivitySignal(() => ({ busy: Boolean(active || startingController || statusRead || refreshingStatuses), phase: active?.phase ?? (startingController || statusRead || refreshingStatuses ? 'loading' : null) }));
  const subscribers = new Set();
  const enabled = () => isEnabled() === true;
  const identity = () => { try { return session.identity(); } catch { return { chatId: null }; } };
  const current = operation => enabled() && operation.epoch === epoch && !operation.controller.signal.aborted && identity().chatId === operation.chatId;
  const bodyAttempt = (fragments, prepared = null) => ({
    fromAssistantSeq: fragments[0]?.assistantSeq ?? null,
    toAssistantSeq: fragments.at(-1)?.assistantSeq ?? null,
    cutoffFloorId: prepared?.cutoffFloorId ?? fragments.at(-1)?.floorId ?? null,
    cutoffAssistantSeq: prepared?.cutoffAssistantSeq ?? fragments.at(-1)?.assistantSeq ?? 0,
    ...(prepared ? { sourceKeys: prepared.sourceKeys } : {}),
    fragments: fragments.map(({ floorId, canonicalFingerprint, timeSourceFingerprint, userInputFingerprint, from, to, totalCharacters }) => ({ floorId, canonicalFingerprint, timeSourceFingerprint, ...(userInputFingerprint ? { userInputFingerprint } : {}), from, to, totalCharacters })),
  });
  const failureDiagnostic = (error, phase) => {
    const code = /^(?:QQJ|V3|CHAT_SESSION|QIANSHI)_[A-Z0-9_]{1,80}$/.test(error?.code ?? '') || error?.code === 'BACKEND_TIMEOUT' ? error.code : null;
    const name = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError'].includes(error?.name) ? error.name : null;
    const status = error?.httpStatus ?? error?.status;
    return { phase, code, name, httpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null, at: Date.now() };
  };
  const sameBodyAttempt = (attempt, fragments, prepared = null) => Array.isArray(attempt?.fragments)
    ? JSON.stringify(attempt.fragments) === JSON.stringify(bodyAttempt(fragments).fragments)
    : prepared && prepared.cutoffFloorId === attempt?.cutoffFloorId && JSON.stringify(prepared.sourceKeys) === JSON.stringify(attempt?.sourceKeys);
  const manualBlock = ({ ignoreActive = false, memory = null, source = null, snapshotProvided = false, storedItems = false } = {}) => {
    if (!enabled()) return '时间推演已关闭。';
    if (active && !ignoreActive) return active.phase === 'saving' ? '正在保存时间事项。' : '正在整理时间事项。';
    if (!snapshotProvided) { memory = getMemoryActivityState(); source = getReachable(); }
    if (!storedItems && (['needsReview', 'error'].includes(memory?.memorySyncStatus) || ['needsReview', 'error'].includes(memory?.status))) return '请先同步当前聊天记忆，再整理时间事项。';
    if (!source?.root || !['ready', 'needsReseal'].includes(source.status ?? 'ready') || source.root.chatId !== identity().chatId) return '请等待当前聊天记忆读取就绪。';
    return '';
  };
  const sourceKey = source => {
    let host; try { host = hostAdapter.snapshot(); } catch { return null; }
    return JSON.stringify([epoch, storyCalendarProvider(), source?.root?.chatId, source?.root?.narrativeGeneration, (source?.floors ?? []).map(floor => floor.id), (source?.floorMemories ?? []).map(memory => [memory.id, memory.sourceUserInputSnapshot ?? null,
        memory.sourceFloorSnapshots?.map(snapshot => [snapshot.floorId, snapshot.sourceUserInputSnapshot ?? null]) ?? null]),
      host.chatId, host.chat.map(message => [message.is_user, message.is_system, message.is_hidden, message.hidden, isMemoryExcludedMessage(message), message.mes, message.swipe_id, message.swipes?.[Number.isSafeInteger(message.swipe_id) ? message.swipe_id : 0]])]);
  };
  async function bodySource(base = getReachable(), timeCheck) {
    const owner = identity(), host = hostAdapter.snapshot();
    if (!owner.chatId || owner.hostChatId && owner.hostChatId !== host.chatId || host.context?.chatMetadata?.qianqianjie?.chatId && host.context.chatMetadata.qianqianjie.chatId !== owner.chatId) throw new Error('当前聊天身份已变化。');
    return readTimeBody(base ?? { root: { chatId: owner.chatId }, floors: [], floorMemories: [], entities: [] }, host,
      { sanitizerOptions: sanitizerOptions(), storyClockReferenceTags: storyClockReferenceTags(), calendar: storyCalendarProvider(), timeCheck });
  }
  async function annualSnapshot() {
    const provided = await annualSettingsProvider();
    if (!provided?.ready) return { ready: false, sources: [], fingerprint: null };
    const sources = buildAnnualSettingSources(provided).sort((left, right) => left.sourceKey.localeCompare(right.sourceKey));
    for (const source of sources) source.fingerprint = await timeFingerprint([source.sourceKey, source.subjectEntityId, source.subjectName, source.field, source.content]);
    return { ready: true, sources, fingerprint: await timeFingerprint(sources.map(source => [source.sourceKey, source.fingerprint])) };
  }
  async function optionalAnnualSnapshot() {
    try { return await annualSnapshot(); }
    catch (error) {
      logger?.warn?.('[qianqianjie] annual source unavailable', { code: error?.code ?? error?.name ?? 'QQJ_ANNUAL_UNAVAILABLE' });
      return { ready: false, sources: [], fingerprint: null };
    }
  }
  const currentAnnualRecords = (head, snapshot) => snapshot?.ready ? snapshot.sources.flatMap(source => {
    const record = head?.settingAnnualSources?.[source.sourceKey];
    return record?.fingerprint === source.fingerprint ? [record] : [];
  }) : [];
  async function prepareAnnualSetting(snapshot, head, triggerFingerprint, manual = false) {
    if (!snapshot.ready) return { ready: false, shouldRequest: false, removed: [] };
    const stored = head?.settingAnnualSources ?? {};
    const removed = Object.keys(stored).filter(key => !snapshot.sources.some(source => source.sourceKey === key));
    const changed = snapshot.sources.filter(source => stored[source.sourceKey]?.fingerprint !== source.fingerprint);
    const attempt = head?.settingAttempt;
    if (!manual && attempt?.contentFingerprint === snapshot.fingerprint && attempt.triggerFingerprint === triggerFingerprint && ['running', 'failed', 'partial'].includes(attempt.status)) {
      return { ready: true, shouldRequest: false, removed, suppressed: true, pending: changed.length };
    }
    const sources = [];
    for (const source of changed) {
      const candidate = [...sources, { ...source, id: `S${sources.length + 1}` }];
      if (estimateRecallTokens(ANNUAL_SETTING_SYSTEM_PROMPT + JSON.stringify({ task: 'annual-settings', sources: candidate.map(({ id, subjectName, field, content }) => ({ sourceId: id, person: subjectName, field, content })) })) > TIME_INPUT_TOKENS) break;
      sources.push(candidate.at(-1));
    }
    return { ready: true, removed, sources, pending: changed.length - sources.length, shouldRequest: sources.length > 0,
      request: { task: 'annual-settings', sources: sources.map(({ id, subjectName, field, content }) => ({ sourceId: id, person: subjectName, field, content })) } };
  }
  const memoryNeedsSync = (memory = getMemoryActivityState()) => {
    return ['syncing', 'needsReview', 'error'].includes(memory?.memorySyncStatus)
      || ['needsReview', 'error'].includes(memory?.status);
  };
  const clearAutomaticFailure = () => {
    if (!last?.automaticFailure) return;
    if (last.reason === 'automatic') { last = null; return; }
    const { automaticFailure: _automaticFailure, automaticFailureMessage: _automaticFailureMessage, ...previous } = last;
    last = previous;
  };
  const stableCurrentTime = source => {
    if (!source.bodyFloors?.length) return source.bodyTimes?.get(source.floors.at(-1)?.id) ?? projectTime('');
    const host = hostAdapter.snapshot();
    const currentBody = source.bodyFloors?.filter(body => {
      const message = host.chat?.[body.hostLocator?.messageIndex];
      return message && message.is_user !== true && message.is_system !== true && message.is_hidden !== true && message.hidden !== true;
    }).at(-1);
    return currentBody?.observationTime ?? projectTime('');
  };
  const hasClockContentChanges = (batches, source) => {
    const witnesses = new Map();
    for (const batch of evaluateTimeBatches(batches, source).validBatches) for (const witness of batch.clockWitnesses ?? []) {
      if (source.bodyFloors.some(body => body.floorId === witness.floorId)) witnesses.set(witness.floorId, witness.clockContentFingerprint);
    }
    return source.bodyFloors.some(body => body.floorId && witnesses.has(body.floorId)
      && witnesses.get(body.floorId) !== body.clockContentFingerprint);
  };
  const liveBodyWitnesses = (source, refs = [], base = []) => {
    const witnesses = new Map(base.filter(value => value?.floorId).map(value => [value.floorId, value]));
    for (const ref of refs) {
      const body = source.bodyFloors?.find(value => value.floorId === ref?.floorId);
      if (body) witnesses.set(body.floorId, { floorId: body.floorId, canonicalFingerprint: body.canonicalFingerprint,
        timeSourceFingerprint: body.timeSourceFingerprint, ...(body.userInputFingerprint ? { userInputFingerprint: body.userInputFingerprint } : {}), rawFingerprint: body.rawFingerprint, totalCharacters: body.content.length });
    }
    return [...witnesses.values()];
  };
  function cacheItems(batches, source, annualRecords = []) {
    const currentTime = stableCurrentTime(source);
    clockContentChanged = hasClockContentChanges(batches, source);
    const reviewBatch = batches.findLast(batch => batch.currentReview);
    const reviewCurrent = reviewBatch && sameTimeValue(reviewBatch.currentTime,currentTime);
    const selectedIds = new Set(reviewBatch?.currentReview?.selectedItemIds ?? []);
    const answeredIds = new Set(reviewBatch?.changes?.map(item => item.id) ?? []);
    const failures = timeItemFailures(batches, source);
    const names = new Map((source.entities ?? []).map(entity => [entity.id, entity.displayName]));
    const replayedItems = replayTimeBatches(batches, source);
    // Keep only the narrow association anchors needed to prevent Qianshi rejudge from orphaning reminders.
    qianshiReferences = replayedItems.filter(item => item.qianshiRef?.matterId && item.qianshiRef?.originEventId)
      .map(item => ({ id: item.id, qianshiRef: { ...item.qianshiRef } }));
    let qianshiProjection = null;
    try { qianshiProjection = projectQianshiGraph(source); } catch { /* Optional associations keep the ordinary time list available. */ }
    const items = replayedItems.map(item => {
      const projectionIsCurrent = validTimeProjection(item, currentTime);
      const keywords = normalizeTimeKeywords(item.keywords) ?? normalizeTimeKeywords(item.tags);
      return {
        id: item.id, subjectEntityId: item.subjectEntityId, mergedInto: item.mergedInto ?? null, hasMergedMembers: Boolean(item.mergedItemIds?.length), mergeDescription: item.mergeDescription ?? null, retirementReason: item.retirementReason ?? null, observationKey: item.observationKey, status: item.status, person: names.get(item.subjectEntityId) ?? item.subjectName ?? '人物未提供', label: item.label, type: item.type,
        ...(item.status === 'active' && linkedTimeFollowing(item, qianshiProjection) === false ? { following: false } : {}),
        observation: item.observation, observationTime: effectiveTime(item.observationTime), occurrenceTime: effectiveTime(item.occurrenceTime),
        dueTime: effectiveTime(item.dueTime), periodDays: item.periodDays,
        ...(keywords ? { keywords } : {}),
        projection: projectionIsCurrent ? item.projection.text : null,
        projectionTime: projectionIsCurrent ? effectiveTime(item.projection.applicableTime) : null,
        assessmentReason: item.reviewAssessment?.observationKey === item.observationKey && sameTimeValue(item.reviewAssessment.applicableTime,currentTime) ? item.reviewAssessment.reason : null,
        failureReason: item.status !== 'cancelled' ? failures.get(item.id) ?? null : null,
        reviewStatus: reviewCurrent && item.status === 'active' ? !selectedIds.has(item.id) ? 'omitted' : !answeredIds.has(item.id) ? 'unanswered' : null : null,
      };
    });
    trackedItems = items.filter(item => item.status === 'active' && item.following !== false); stoppedItems = items.filter(item => item.status !== 'active' || item.following === false);
    if (annualRecords !== null) annualItems = projectAnnualSettings(annualRecords, currentTime).items;
    itemsKey = sourceKey(source);
    statusKey = sourceKey(getReachable()) === itemsKey ? itemsKey : null;
    return trackedItems.length;
  }
  const getState = () => {
    const memory = enabled() ? getMemoryActivityState() : null, source = enabled() ? getReachable() : null, activity = getActivityState(memory, source);
    const canDisplay = enabled() && source?.root?.chatId === identity().chatId && itemsKey !== null && itemsKey === sourceKey(source);
    return { ...activity, trackedItems: canDisplay ? structuredClone(trackedItems) : null, stoppedItems: canDisplay ? structuredClone(stoppedItems) : null, annualItems: canDisplay ? structuredClone(annualItems) : null };
  };
  const getActivityState = (memory = enabled() ? getMemoryActivityState() : null, source = enabled() ? getReachable() : null) => {
    const disabledReason = manualBlock({ memory, source, snapshotProvided: true });
    return Object.freeze({ status: active ? 'running' : enabled() ? memoryNeedsSync(memory) ? 'waiting' : last?.status ?? 'idle' : 'disabled',
      phase: activity.getActivityState().phase, busy: activity.getActivityState().busy, active: Boolean(active), last, coverage, clockContentChanged: enabled() && clockContentChanged,
      progress: active?.progress ?? null, canOrganize: !disabledReason, canEdit: !manualBlock({ memory, source, snapshotProvided: true, storedItems: true }), disabledReason, pendingDeletionCount });
  };
  const notify = () => { activity.notifyActivity(); const state = getState(); for (const listener of subscribers) try { listener(state); } catch { /* UI isolation */ } return state; };
  function invalidate() {
    // Stopping or switching chats starts a new runtime epoch: do not join a
    // pending store read from the old chat/session, even when its UUID is reused.
    store?.invalidate?.();
    epoch += 1; active?.controller.abort(); startingController?.abort(); startingController = null; automatic = null; last = null; pendingDeletionCount = 0; projectionCache = null; pendingReceipt = null; statusKey = null; statusRead = null; trackedItems = null; stoppedItems = null; annualItems = null; qianshiReferences = null; itemsKey = null; coverage = null; clockContentChanged = false; historyAuthorization = null; onInvalidate(); notify();
  }
  async function stop() {
    const pending = active?.promise;
    invalidate();
    if (pending) await pending;
  }
  const itemCount = (batches, reachable) => replayTimeBatches(batches, reachable).filter(item => item.status === 'active').length;
  const retryable = (head, batches) => ['failed', 'running', 'partial'].includes(head?.lastRun?.status) || Boolean(head?.lastAttemptSignature && !head.lastRun && head.lastAttemptSignature !== batches.at(-1)?.signature);
  function refreshStatus(options = {}) {
    if (!enabled() || active) return performRefreshStatus(options);
    refreshingStatuses += 1; activity.notifyActivity();
    return performRefreshStatus(options).finally(() => { refreshingStatuses -= 1; activity.notifyActivity(); });
  }
  async function performRefreshStatus({ force = false } = {}) {
    if (!enabled() || active) return notify();
    if (!force && last?.status === 'failed' && last.persisted === false) return notify();
    const source = getReachable();
    if (!source?.root || !['ready', 'needsReseal'].includes(source.status ?? 'ready') || source.root.chatId !== identity().chatId) {
      trackedItems = null; stoppedItems = null; qianshiReferences = null; itemsKey = null; statusKey = null; last = { status: 'waiting', message: '等待当前聊天记忆读取。' }; return notify();
    }
    const bodyKey = sourceKey(source);
    const memory = getMemoryActivityState();
    if (memory?.memorySyncStatus === 'syncing') {
      if (itemsKey !== bodyKey) { trackedItems = null; stoppedItems = null; qianshiReferences = null; itemsKey = null; statusKey = null; }
      return notify();
    }
    const annual = await annualSnapshot();
    const key = JSON.stringify([bodyKey, annual.ready, annual.fingerprint]);
    if (statusRead?.key === key) return statusRead.promise;
    if (!force && statusKey === key) return notify();
    const token = epoch, chatId = source.root.chatId;
    const read = { key, promise: null }; statusRead = read; activity.notifyActivity();
    read.promise = (async () => {
      try {
        const stored = await store.read(chatId);
        if (token !== epoch || !enabled() || active || identity().chatId !== chatId || sourceKey(getReachable()) !== bodyKey) return getState();
        pendingDeletionCount = stored.head?.pendingDeletionRecords?.length ?? 0;
        const projected = await bodySource(source), freshAnnual = await annualSnapshot();
        if (token !== epoch || sourceKey(getReachable()) !== bodyKey || freshAnnual.ready !== annual.ready || freshAnnual.fingerprint !== annual.fingerprint) return getState();
        coverage = planTimeBody(projected, stored.batches, { start: stored.head?.bodyStart });
        projectionCache = null;
        const run = stored.head?.lastRun, items = cacheItems(stored.batches, projected, currentAnnualRecords(stored.head, annual));
        if (run) last = { ...run, status: run.status === 'running' ? 'interrupted' : run.status, items, message: run.status === 'running' ? '上次整理未确认完成，可手动重试。' : run.message };
        else if (retryable(stored.head, stored.batches)) last = { status: 'interrupted', items, message: '上次整理未确认完成，可手动重试。' };
        else if (stored.batches.length) last = { status: 'completed', items, cutoffAssistantSeq: stored.batches.at(-1).cutoffAssistantSeq };
        else last = { status: 'idle', items: 0 };
        if (pendingDeletionCount) last = { ...last, status: 'partial', pendingDeletionCount,
          message: `永久删除尚有 ${pendingDeletionCount} 份旧历史记录未清理；可在停止项中继续，不会重新调用模型。` };
        if (stored.head?.settingAttempt?.contentFingerprint === annual.fingerprint && ['running', 'failed', 'partial'].includes(stored.head.settingAttempt.status)) {
          const message = stored.head.settingAttempt.status === 'running' ? '上次年度设定补读未确认完成，可手动补查。' : stored.head.settingAttempt.status === 'failed'
            ? '年度设定补读失败；可在下次新正文或手动补查时重试。' : `仍有 ${stored.head.settingAttempt.pending ?? 0} 个年度设定来源待后续新正文或手动补查。`;
          last = { ...last, status: stored.head.settingAttempt.status === 'running' ? 'interrupted' : last.status === 'failed' ? 'failed' : 'partial', message: [last.message, message].filter(Boolean).join(' ') };
        }
        statusKey = key;
      } catch {
        if (token === epoch && !active && identity().chatId === chatId) { trackedItems = null; stoppedItems = null; annualItems = null; qianshiReferences = null; itemsKey = null; last = { status: 'failed', reason: 'read', message: '时间记录读取失败，请稍后重新整理。' }; }
      } finally { if (statusRead === read) statusRead = null; activity.notifyActivity(); }
      return notify();
    })();
    return read.promise;
  }
  const reviewScopeKey = (source, witness) => timeFingerprint([source.root.narrativeGeneration, witness.floorId]);
  function prepareHistoryPlan(...args) {
    refreshingStatuses += 1; activity.notifyActivity();
    return performPrepareHistoryPlan(...args).finally(() => { refreshingStatuses -= 1; activity.notifyActivity(); });
  }
  async function performPrepareHistoryPlan() {
    if (manualBlock()) throw new Error(manualBlock());
    const token = epoch, source = await bodySource(), stored = await store.read(identity().chatId);
    if (token !== epoch || source.root.chatId !== identity().chatId) throw new Error('当前聊天已变化。');
    const plan = planTimeBody(source, stored.batches, { history: true, start: stored.head?.bodyStart });
    const currentWitness = source.bodyFloors.filter(body => body.floorId).at(-1);
    const prepared = await prepareTimeRequest(source, stored.batches, { cutoffBody: currentWitness, allowInitialProjection: true, currentReview: true });
    const settingSnapshot = await annualSnapshot();
    const triggerFingerprint = await timeFingerprint([source.root.narrativeGeneration, currentWitness?.floorId ?? null]);
    const annualSetting = await prepareAnnualSetting(settingSnapshot, stored.head, triggerFingerprint, true);
    const sameAttempt = currentWitness && stored.head?.currentReviewAttempt?.cutoffFloorId === currentWitness.floorId;
    const retryCurrentReview = Boolean(sameAttempt && ['running', 'failed', 'partial'].includes(stored.head.currentReviewAttempt.status));
    const currentReview = Boolean(currentWitness && (plan.groups.length ? !sameAttempt : prepared.shouldRequest && (!sameAttempt || retryCurrentReview)));
    const supplement = !plan.groups.length && currentReview;
    return { ...plan, groups: plan.groups.length ? plan.groups : supplement ? [[]] : [], bodyBatchCount: plan.batchCount,
      batchCount: plan.batchCount + Number(currentReview) + Number(annualSetting.shouldRequest), apiCalls: plan.apiCalls + Number(currentReview) + Number(annualSetting.shouldRequest),
      currentWitness, currentReview, retryCurrentReview, reviewAuthorization: currentReview ? newUuid() : null, annualSetting: { ...annualSetting, fingerprint: settingSnapshot.fingerprint, triggerFingerprint }, supplement,
      epoch: token, chatId: identity().chatId, calendarKey: calendarKey(source.calendar), narrativeGeneration: source.root.narrativeGeneration };
  }
  async function organize(plan) {
    if (!plan || plan.epoch !== epoch || plan.chatId !== identity().chatId || manualBlock()) return notify();
    return runPlan(plan, true);
  }
  function storedTimeSource(source, batches) {
    const calendar = storyCalendarProvider(source.root.chatId);
    const bodyTimes = storyTimes(source.floorMemories ?? [], source.floors ?? [], (raw, anchor) => projectTime(raw, anchor, { calendar }));
    const storedTimes = new Map(batches.map(batch => [batch.cutoffFloorId, batch.currentTime]));
    for (const [floorId, time] of storedTimes) {
      const edited = source.run?.diagnostics?.floorProvenance?.[floorId]?.timeEdited === true;
      if (!bodyTimes.get(floorId)?.date && !edited) bodyTimes.set(floorId, calendar ? effectiveTime(time, calendar) : time);
    }
    return { ...source, calendar, bodyFloors: [], bodyTimes };
  }
  async function assertCurrentItems(stored, selected) {
    const latest = getReachable();
    const items = replayTimeBatches(stored.batches, latest);
    for (const target of selected) {
      const item = items.find(value => value.id === target.itemId);
      if (!item || item.observationKey !== target.observationKey) throw new Error('事项已变化或来源已失效，请刷新后重试。');
    }
  }
  function mergeTimeEdits(edits, batches, currentItems) {
    const versions = new Map();
    for (const batch of batches) for (const item of batch.changes ?? []) {
      versions.set(`${item.id}:${item.observationKey}`, { item, manual: batch.manualEdit === true });
    }
    const fieldValue = (item, field) => field === 'projectionText' ? item.projection?.text ?? '' : item[field];
    return edits.map(edit => {
      const item = currentItems.find(value => value.id === edit.itemId);
      if (!item) throw new Error('事项已删除或来源已失效，请保留草稿并确认当前事项。');
      let version = item;
      const manualFields = new Set();
      const seen = new Set();
      while (version.observationKey !== edit.observationKey) {
        if (seen.has(version.observationKey)) throw new Error('事项已变化，请保留草稿并确认当前事项。');
        seen.add(version.observationKey);
        const record = versions.get(`${item.id}:${version.observationKey}`);
        const previous = versions.get(`${item.id}:${record?.item.previousObservationKey}`)?.item;
        if (!record || !previous) throw new Error('事项已变化或来源已失效，请保留草稿并确认当前事项。');
        if (record.manual) for (const field of Object.keys(edit.fields ?? {})) {
          if (JSON.stringify(fieldValue(record.item, field)) !== JSON.stringify(fieldValue(previous, field))) manualFields.add(field);
        }
        version = previous;
      }
      if ([...manualFields].some(field => JSON.stringify(fieldValue(item, field)) !== JSON.stringify(fieldValue(version, field)))) {
        throw new Error('本次修改的人工字段已变化，请保留草稿并确认当前值。');
      }
      return { ...edit, observationKey: item.observationKey };
    });
  }
  async function saveItems(edits, createFields = null, expected = null) {
    const blocked = manualBlock({ storedItems: true }); if (blocked) throw new Error(blocked);
    if (!Array.isArray(edits) || !createFields && !edits.length || new Set(edits.map(edit => edit?.itemId)).size !== edits.length) throw new Error('请选择有效且不重复的时间事项。');
    const operation = { epoch, chatId: identity().chatId, controller: new AbortController(), phase: 'saving', promise: null, manual: true };
    active = operation; notify();
    operation.promise = (async () => {
      let reachable = getReachable();
      const key = JSON.stringify([reachable.root.chatId, reachable.root.narrativeGeneration]);
      const valid = () => current(operation) && JSON.stringify([getReachable()?.root?.chatId, getReachable()?.root?.narrativeGeneration]) === key && !manualBlock({ ignoreActive: true, storedItems: true });
      if (!valid() || !reachable?.root || reachable.root.chatId !== operation.chatId || !reachable.floors?.length) throw new Error('当前聊天记忆已变化，请刷新事项后重试。');
      for (let attempt = 0; attempt < 4; attempt++) {
        let stored = await store.read(operation.chatId);
        if (!valid()) throw new Error('当前聊天记忆已变化，请刷新事项后重试。');
        if (expected && (expected.chatId !== operation.chatId || expected.revision !== stored.revision || expected.epoch !== epoch)) {
          throw new Error('近期事项已变化，请重新查找。');
        }
        reachable = storedTimeSource(reachable, stored.batches);
        const currentItems = replayTimeBatches(stored.batches, reachable);
        const mergedEdits = mergeTimeEdits(edits, stored.batches, currentItems);
        const batch = createFields ? await compileTimeCreate(createFields,reachable,`v3-time-batch-${newUuid()}`,`time-${newUuid()}`,currentItems)
          : await compileTimeEdits(mergedEdits, reachable, `v3-time-batch-${newUuid()}`, currentItems);
        const root = await foundationStore.readRoot();
        if (!valid() || root.data?.chatId !== operation.chatId || root.data?.narrativeGeneration !== reachable.root.narrativeGeneration) throw new Error('当前聊天记忆已变化，请刷新事项后重试。');
        if(createFields)stored=await ensureStart(reachable,stored,operation.controller.signal);
        await store.putBatch(operation.chatId, batch, operation.controller.signal);
        if (!valid()) throw new Error('当前聊天记忆已变化，本次编辑未应用。');
        const lastRun = stored.head?.lastRun ? { ...stored.head.lastRun, items: itemCount([...stored.batches, batch], reachable) } : null;
        if (lastRun) delete lastRun.initialProjectionCheckedSignature;
        const priorPartial = lastRun?.currentReview ? stored.batches.findLast(value => value.status === 'partial' && value.currentReview && value.signature === stored.head.lastAttemptSignature) : null;
        const afterItems = replayTimeBatches([...stored.batches, batch], reachable);
        const unresolvedIds = new Set((priorPartial?.itemErrors ?? []).flatMap(error => error.itemIds ?? []));
        if (priorPartial) {
          const answered = new Set(priorPartial.changes?.map(value => value.id) ?? []);
          for (const id of priorPartial.currentReview.selectedItemIds ?? []) if (!answered.has(id)) unresolvedIds.add(id);
        }
        const hasUnlocated = Boolean(priorPartial?.itemErrors?.some(error => !error.itemIds?.length));
        const unresolved = [...unresolvedIds].some(id => afterItems.find(value => value.id === id)?.status !== 'cancelled');
        const resolvedByRemoval = lastRun?.status === 'partial' && priorPartial && !hasUnlocated && !unresolved;
        if (resolvedByRemoval) Object.assign(lastRun, { status: 'completed', message: '本次未完成事项已移除；原内容未记作评估成功。' });
        const { currentReviewAttempt: _currentReviewAttempt, ...headWithoutReviewAttempt } = stored.head;
        const currentReviewAttempt = resolvedByRemoval && stored.head?.currentReviewAttempt?.status === 'partial'
          ? { ...stored.head.currentReviewAttempt, status: 'resolved' } : null;
        const nextHead = { ...headWithoutReviewAttempt, ...(currentReviewAttempt ? { currentReviewAttempt } : {}), batchIds: [...stored.head.batchIds, batch.id], ...(lastRun ? { lastRun } : {}) };
        if (!createFields) await assertCurrentItems(stored, mergedEdits);
        if (!valid()) throw new Error('当前聊天已变化，本次编辑未应用。');
        assertCalendarUnchanged(calendarKey(reachable.calendar), storyCalendarProvider(operation.chatId));
        try { await store.putHead(operation.chatId, nextHead, stored.revision, operation.controller.signal); }
        catch (error) {
          if ([error?.status, error?.httpStatus].includes(409) && attempt < 3) continue;
          throw error;
        }
        projectionCache = null;
        onInvalidate('manualTimeEdited');
        if (!valid()) return getState();
        cacheItems([...stored.batches, batch], reachable, null);
        last = lastRun ? { ...last, ...lastRun } : last;
        return getState();
      }
    })();
    try { await operation.promise; }
    finally { if (active === operation) active = null; notify(); }
    return getState();
  }
  const editItems = edits => saveItems(edits);
  const createItem = fields => saveItems([],fields);
  const editItem = (itemId, fields, observationKey) => editItems([{ itemId, fields, observationKey }]);
  async function deleteItems(items = []) {
    const blocked = manualBlock({ storedItems: true }); if (blocked) throw new Error(blocked);
    if (!Array.isArray(items) || new Set(items.map(item => item?.itemId)).size !== items.length) throw new Error('请选择有效且不重复的停止事项。');
    const operation = { epoch, chatId: identity().chatId, controller: new AbortController(), phase: 'saving', promise: null, manual: true };
    active = operation; notify();
    operation.promise = (async () => {
      let reachable = getReachable();
      const key = JSON.stringify([reachable.root.chatId, reachable.root.narrativeGeneration]);
      const valid = () => current(operation) && JSON.stringify([getReachable()?.root?.chatId, getReachable()?.root?.narrativeGeneration]) === key && !manualBlock({ ignoreActive: true, storedItems: true });
      if (!valid() || !reachable?.root || reachable.root.chatId !== operation.chatId) throw new Error('当前聊天记忆已变化，请刷新事项后重试。');
      let stored = await store.read(operation.chatId);
      if (!valid()) throw new Error('当前聊天记忆已变化，请刷新事项后重试。');
      reachable = storedTimeSource(reachable, stored.batches);
      await store.requirePermanentDelete();
      if (!valid()) throw new Error('当前聊天记忆已变化，请刷新事项后重试。');
      let pending = stored.head?.pendingDeletionRecords ?? [];
      pendingDeletionCount = pending.length;
      if (pending.length && items.length) throw new Error('已有永久删除待续清；请先在同一入口完成清理，再选择其他停止事项。');
      if (!pending.length) {
        if (!items.length) throw new Error('请先选择要永久删除的停止事项。');
        const currentItems = new Map(replayTimeBatches(stored.batches, reachable).map(item => [item.id, item]));
        let qianshiProjection = null;
        if (items.some(selected => currentItems.get(selected?.itemId)?.status === 'active')) {
          try { qianshiProjection = projectQianshiGraph(reachable); }
          catch { /* An unavailable association cannot authorize deleting an active item. */ }
        }
        for (const selected of items) {
          const item = currentItems.get(selected?.itemId);
          if (!item || item.status === 'active' && linkedTimeFollowing(item, qianshiProjection) !== false || item.observationKey !== selected.observationKey) throw new Error('停止事项已变化或来源已失效，请刷新后重试。');
        }
        const deletedIds = new Set(items.map(item => item.itemId)), replacements = new Map(), preparedBatches = [];
        const frozenBatchIds = new Set(migrationPartition(reachable).descriptor?.recordRefs?.timeBatchIds ?? []);
        for (const record of stored.batchRecords ?? []) {
          if (frozenBatchIds.has(record.id)) continue;
          const clean = sanitizeTimeBatchForDeletion(record.data, deletedIds);
          if (JSON.stringify(clean) === JSON.stringify(record.data)) continue;
          clean.id = `v3-time-batch-${newUuid()}`;
          await store.putBatch(operation.chatId, clean, operation.controller.signal);
          replacements.set(record.id, clean.id); preparedBatches.push(clean);
          if (!valid()) throw new Error('当前聊天记忆已变化，本次删除未应用。');
        }
        if (!replacements.size) throw new Error('未找到可删除的历史事项，请刷新后重试。');
        const root = await foundationStore.readRoot();
        if (!valid() || root.data?.chatId !== operation.chatId || root.data?.narrativeGeneration !== reachable.root.narrativeGeneration) throw new Error('当前聊天记忆已变化，本次删除未应用。');
        pending = (stored.batchRecords ?? []).filter(record => replacements.has(record.id)).map(record => ({ id: record.id, revision: record.revision }));
        const nextBatches = stored.batches.map(batch => preparedBatches.find(value => replacements.get(batch.id) === value.id) ?? batch);
        const nextHead = sanitizeTimeHeadForDeletion(stored.head, deletedIds);
        nextHead.batchIds = stored.head.batchIds.map(id => replacements.get(id) ?? id);
        nextHead.pendingDeletionRecords = pending;
        if (nextHead.lastRun) nextHead.lastRun.items = itemCount(nextBatches, reachable);
        await assertCurrentItems(stored, items);
        if (!valid()) throw new Error('当前聊天已变化，本次删除未应用。');
        const saved = await store.putHead(operation.chatId, nextHead, stored.revision, operation.controller.signal);
        stored = { ...stored, head: nextHead, revision: saved.revision, batches: nextBatches };
        pendingDeletionCount = pending.length;
      }
      for (const record of pending) {
        if (!valid()) throw new Error('当前聊天已变化，旧历史记录尚未清理完，可稍后继续。');
        try { await store.removePermanent(operation.chatId, record.id, record.revision, operation.controller.signal); }
        catch (error) { if (error?.status !== 404) throw error; }
      }
      if (!valid()) throw new Error('当前聊天已变化，清理结果尚未确认，可稍后继续。');
      const { pendingDeletionRecords: _pending, ...cleanHead } = stored.head;
      const saved = await store.putHead(operation.chatId, cleanHead, stored.revision, operation.controller.signal);
      projectionCache = null;
      onInvalidate('manualTimeDeleted');
      if (!valid()) return getState();
      cacheItems(stored.batches, reachable, null);
      pendingDeletionCount = 0;
      last = { status: 'completed', items: trackedItems.length, message: items.length
        ? `已永久删除 ${items.length} 个停止事项及其时间历史；其他事项、摘要与千事保留。`
        : '待清理的旧历史记录已永久删除；停止事项清单保持不变。' };
      statusKey = null;
      return { ...stored, head: cleanHead, revision: saved.revision };
    })();
    try { await operation.promise; }
    catch (error) {
      try {
        const latest = await store.read(operation.chatId), count = latest.head?.pendingDeletionRecords?.length ?? 0;
        if (current(operation) && count) { pendingDeletionCount = count; last = { status: 'partial', message: `已保存删除后的清单，但尚有 ${count} 份旧历史记录未清理；可在同一入口继续。`, pendingDeletionCount: count }; statusKey = null; }
      } catch { /* 保留原始错误给界面。 */ }
      throw error;
    } finally { if (active === operation) active = null; notify(); }
    return getState();
  }
  async function ensureStart(source, stored, signal) {
    let start = stored.head?.bodyStart ?? timeBodyStart(source);
    const bound = resolveTimeStart(start, source) ?? await resolveReplacedTimeStart(start, source, hostAdapter.snapshot(), { sanitizerOptions: sanitizerOptions() });
    if (bound && !start.floorId && !start.awaitingFirst) start = { ...start, hostLocator: bound.hostLocator, rawFingerprint: bound.rawFingerprint, canonicalFingerprint: bound.canonicalFingerprint,
      ...(bound.floorId ? { floorId: bound.floorId, awaitingFirst: undefined } : {}) };
    else if (bound?.floorId && !start.floorId) start = { ...start, floorId: bound.floorId, awaitingFirst: undefined };
    if (JSON.stringify(start) !== JSON.stringify(stored.head?.bodyStart)) {
      const head = { schemaVersion: 1, chatId: source.root.chatId, batchIds: [], ...stored.head, bodyStart: start };
      const result = await store.putHead(source.root.chatId, head, stored.revision, signal);
      return { ...stored, head, revision: result.revision };
    }
    return stored;
  }
  function assertCalendarUnchanged(key, calendar) {
    if (key !== calendarKey(calendar)) throw Object.assign(new Error('历法已变化。'), { code: 'QQJ_TIME_CALENDAR_CHANGED' });
  }
  async function validateBody(operation, source, fragments) {
    if (!current(operation)) return false;
    const root = await foundationStore.readRoot();
    if (!current(operation) || root.data?.chatId !== operation.chatId || root.data?.narrativeGeneration !== source.root.narrativeGeneration) return false;
    const latest = await bodySource();
    if (current(operation)) assertCalendarUnchanged(calendarKey(source.calendar), latest.calendar);
    return current(operation) && fragments.every(fragment => latest.bodyFloors.some(body => body.floorId === fragment.floorId
      && body.canonicalFingerprint === fragment.canonicalFingerprint && (!fragment.timeSourceFingerprint || body.timeSourceFingerprint === fragment.timeSourceFingerprint) && (body.userInputFingerprint ?? null) === (fragment.userInputFingerprint ?? null) && (!fragment.rawFingerprint || body.rawFingerprint === fragment.rawFingerprint) && body.content.length === fragment.totalCharacters));
  }
  async function runAnnualSetting(operation, source, stored, plan) {
    const annual = plan.annualSetting;
    if (!annual?.ready || !annual.shouldRequest && !annual.removed?.length) return stored;
    const remove = head => Object.fromEntries(Object.entries(head?.settingAnnualSources ?? {}).filter(([key]) => !annual.removed.includes(key)));
    const stillCurrent = async () => {
      const fresh = await annualSnapshot(), root = await foundationStore.readRoot();
      return current(operation) && fresh.ready && fresh.fingerprint === annual.fingerprint
        && root.data?.chatId === operation.chatId && root.data?.narrativeGeneration === source.root.narrativeGeneration;
    };
    if (!await stillCurrent()) return stored;
    if (!annual.shouldRequest) {
      const { settingAttempt: _oldAttempt, ...rest } = stored.head;
      const head = { ...rest, settingAnnualSources: remove(stored.head) };
      const saved = await store.putHead(operation.chatId, head, stored.revision, operation.controller.signal);
      projectionCache = null; onInvalidate(); operation.progress.completed += 1;
      last = { status: 'completed', items: itemCount(stored.batches, source), message: '已移除清空或失效来源对应的年度设定。' };
      return { ...stored, head, revision: saved.revision };
    }
    operation.phase = 'collecting'; operation.annualSetting = true; notify();
    const attempt = { contentFingerprint: annual.fingerprint, triggerFingerprint: annual.triggerFingerprint, status: 'running', pending: annual.pending };
    let head = { ...stored.head, settingAttempt: attempt };
    const attempted = await store.putHead(operation.chatId, head, stored.revision, operation.controller.signal);
    stored = { ...stored, head, revision: attempted.revision };
    try {
      const transportBudget = { remaining: 1, used: 0 }; operation.requests += 1;
      const result = await generateTimeTask({ systemPrompt: withBaseProcessingPrompt(ANNUAL_SETTING_SYSTEM_PROMPT, operation.processingPrompt), taskMessages: [{ role: 'user', content: JSON.stringify(annual.request) }],
        temperature: 0, includeCharacterCard: false, worldInfoSource: 'none', parseMode: 'semantic', transportBudget, transportRetries: 0, signal: operation.controller.signal });
      if (!await stillCurrent()) return stored;
      const compiled = compileAnnualSettingResponse(result, { sources: annual.sources });
      if (!await stillCurrent()) return stored;
      const records = remove(head);
      for (const record of compiled.succeeded) records[record.sourceKey] = record;
      const status = compiled.errors.length || annual.pending ? 'partial' : 'completed';
      head = { ...head, settingAnnualSources: records, settingAttempt: { ...attempt, status, pending: compiled.errors.length + annual.pending } };
      const saved = await store.putHead(operation.chatId, head, stored.revision, operation.controller.signal);
      stored = { ...stored, head, revision: saved.revision }; operation.progress.completed += 1;
      last = { status, items: itemCount(stored.batches, source), annualSaved: compiled.succeeded.length,
        message: status === 'partial' ? `年度设定已保存 ${compiled.succeeded.length} 个来源，另有 ${compiled.errors.length + annual.pending} 个来源待后续新正文或手动补查。` : `年度设定已更新 ${compiled.succeeded.length} 个来源。`, requests: operation.requests, api: sanitizeTaskMetadata(result?.taskMetadata) };
      if (status === 'partial') operation.annualMessage = last.message;
      projectionCache = null; onInvalidate(); notify(); return stored;
    } catch (error) {
      if (await stillCurrent()) {
        head = { ...head, settingAttempt: { ...attempt, status: 'failed' } };
        try { const saved = await store.putHead(operation.chatId, head, stored.revision, operation.controller.signal); stored = { ...stored, head, revision: saved.revision }; } catch { /* UI still reports the failed attempt. */ }
        last = { status: 'failed', items: itemCount(stored.batches, source), message: '年度设定补读失败；本次不会自动连发，下次新正文或手动补查可重试。', persisted: true };
        operation.annualMessage = last.message;
        notify();
      }
      return stored;
    } finally { operation.annualSetting = false; }
  }
  async function runPlan(plan, manual = false) {
    if (active || !enabled()) return getState();
    const operation = { epoch, chatId: plan.chatId, controller: new AbortController(), phase: 'preparing', promise: null, manual,
      processingPrompt: typeof processingPrompt === 'function' ? processingPrompt() : processingPrompt,
      requests: 0, progress: { completed: 0, total: plan.groups.length + Number(Boolean(plan.currentReview && plan.groups.at(-1)?.length)) + Number(Boolean(plan.annualSetting?.shouldRequest || plan.annualSetting?.removed?.length)) } };
    active = operation; notify();
    operation.promise = (async () => {
      try {
        let source = await bodySource(), stored = await store.read(operation.chatId);
        if (!current(operation) || source.root.narrativeGeneration !== plan.narrativeGeneration) return;
        assertCalendarUnchanged(plan.calendarKey, source.calendar);
        stored = await ensureStart(source, stored, operation.controller.signal);
        stored = await runAnnualSetting(operation, source, stored, plan);
        if (!current(operation)) return;
        if (plan.annualSetting?.ready) { const freshAnnual = await annualSnapshot(); cacheItems(stored.batches, source, currentAnnualRecords(stored.head, freshAnnual)); coverage = planTimeBody(source, stored.batches, { start: stored.head.bodyStart }); }
        const groups = [...plan.groups];
        const roundFailures = [];
        if (plan.currentReview && groups.at(-1)?.length) groups.push([]);
        for (const planned of groups) {
          operation.failurePhase = 'preparing';
          const currentReview = Boolean(plan.currentReview && !planned.length);
          if (currentReview && plan.reviewAuthorization && stored.head?.currentReviewAttempt?.authorization === plan.reviewAuthorization) break;
          const reads = timeBodyReads(stored.batches, source);
          const fragments = planned.filter(fragment => {
            let cursor = fragment.from;
            const sameVersion = (reads.get(fragment.floorId) ?? []).filter(range => range.canonicalFingerprint === fragment.canonicalFingerprint
              && range.timeSourceFingerprint === fragment.timeSourceFingerprint && (range.userInputFingerprint ?? null) === (fragment.userInputFingerprint ?? null) && range.totalCharacters === fragment.totalCharacters).sort((a,b) => a.from-b.from);
            for (const range of sameVersion) if (range.from <= cursor) cursor = Math.max(cursor, range.to);
            return cursor < fragment.to;
          });
          if (planned.length && !fragments.length) { operation.progress.completed += 1; notify(); continue; }
          const witnesses = fragments.length ? fragments : plan.currentWitness ? [{ ...plan.currentWitness, totalCharacters: plan.currentWitness.content.length }] : [];
          if (!witnesses.length) continue;
          if (!current(operation)) return;
          operation.failurePhase = 'sourceValidation';
          if (!await validateBody(operation, source, witnesses)) throw Object.assign(new Error('正文来源已变化，本批未应用。'), { code: 'QQJ_TIME_SOURCE_CHANGED' });
          let prepared;
          try {
            operation.failurePhase = 'preparing';
            prepared = await prepareTimeRequest(source, stored.batches, { fragments, cutoffBody: !fragments.length ? plan.currentWitness : null, allowInitialProjection: manual || currentReview, currentReview });
          } catch (error) {
            if (!current(operation) || error?.name === 'AbortError' || error?.code !== 'QQJ_TIME_INVALID') throw error;
            const message = publicErrorMessage({ code: error.code, name: error.name, status: error.status }, { fallback: '本批时间正文无法准备；其余批次已继续处理，可手动补查本批。' });
            const attempt = currentReview ? {} : bodyAttempt(fragments);
            const failure = failureDiagnostic(error, 'preparing');
            const failedRun = { status: 'partial', cutoffFloorId: attempt.cutoffFloorId ?? plan.currentWitness?.floorId ?? null,
              cutoffAssistantSeq: attempt.cutoffAssistantSeq ?? plan.currentWitness?.assistantSeq ?? 0, items: itemCount(stored.batches, source), message, failure };
            const failedHead = { ...stored.head, lastRun: failedRun };
            operation.failurePhase = 'saving';
            const saved = await store.putHead(operation.chatId, failedHead, stored.revision, operation.controller.signal);
            stored = { ...stored, head: failedHead, revision: saved.revision };
            roundFailures.push({ currentReview, message, failure, ...attempt,
              ...(currentReview ? { cutoffAssistantSeq: plan.currentWitness?.assistantSeq ?? null } : {}) });
            operation.progress.completed += 1; statusKey = null;
            last = { ...failedRun, requests: operation.requests, persisted: true }; notify();
            continue;
          }
          if (!prepared.shouldRequest) { if (currentReview) operation.progress.total -= 1; continue; }
          const preparedWitnesses = liveBodyWitnesses(source, prepared.futureContextRefs ?? [], witnesses);
          operation.failurePhase = 'sourceValidation';
          if (!await validateBody(operation, source, preparedWitnesses)) throw Object.assign(new Error('正文来源已变化，本批未应用。'), { code: 'QQJ_TIME_SOURCE_CHANGED' });
          operation.currentReview = currentReview;
          const latestSourceBody = source.bodyFloors.filter(body => body.floorId).at(-1);
          const run = { ...(currentReview ? { currentReview: { pending: true, omitted: prepared.omitted } } : {}), status: 'running', cutoffFloorId: prepared.cutoffFloorId, cutoffAssistantSeq: prepared.cutoffAssistantSeq,
            sourceScope: latestSourceBody ? { floorId: latestSourceBody.floorId, assistantSeq: latestSourceBody.assistantSeq } : null,
            items: itemCount(stored.batches, source) };
          const reviewAttempt = currentReview ? { authorization: plan.reviewAuthorization, scopeKey: await reviewScopeKey(source, plan.currentWitness), signature: prepared.signature, cutoffFloorId: prepared.cutoffFloorId, cutoffAssistantSeq: prepared.cutoffAssistantSeq, status: 'running' } : null;
          const head = { ...stored.head, ...(reviewAttempt ? { currentReviewAttempt: reviewAttempt } : {}), lastAttemptSignature: prepared.signature, lastAttemptTime: prepared.request.currentTime, lastRun: run };
          operation.failurePhase = 'saving';
          const attempted = await store.putHead(operation.chatId, head, stored.revision, operation.controller.signal);
          stored = { ...stored, head, revision: attempted.revision };
          operation.phase = prepared.request.trackedItems.length ? 'projecting' : 'collecting'; notify();
          const transportBudget = { remaining: 1, used: 0 };
          operation.requests += 1;
          let result, batch;
          operation.failurePhase = 'request';
          try {
            result = await generateTimeTask({ systemPrompt: withBaseProcessingPrompt(prepared.systemPrompt, operation.processingPrompt), taskMessages: [{ role: 'user', content: serializeTimeRequest(prepared.request) }],
              temperature: 0, includeCharacterCard: false, worldInfoSource: 'none', parseMode: 'semantic', transportBudget, transportRetries: 0, signal: operation.controller.signal });
            if (!current(operation)) return;
            operation.phase = 'saving'; notify();
            operation.failurePhase = 'compile';
            batch = await compileTimeResponse(result, prepared, stored.batches);
          } catch (error) {
            if (!current(operation) || channelUnavailable(error)) throw error;
            const message = error?.code === 'QQJ_TIME_INVALID' && error.itemErrors?.length
              ? `${error.itemErrors.map(item => `第${item.index}项：${item.reason}`).join('；')} 本批未保存，可手动补查。`
              : publicErrorMessage({ code: error?.code, name: error?.name, status: error?.status }, { fallback: '本批时间正文处理失败；成功批次已保留，可补查本批。' });
            const failure = failureDiagnostic(error, operation.failurePhase);
            const failedRun = { ...run, status: 'partial', message, failure };
            const failedHead = { ...head, ...(reviewAttempt ? { currentReviewAttempt: { ...reviewAttempt, status: 'failed' } } : {}), lastRun: failedRun };
            operation.failurePhase = 'saving';
            const saved = await store.putHead(operation.chatId, failedHead, stored.revision, operation.controller.signal);
            stored = { ...stored, head: failedHead, revision: saved.revision };
            roundFailures.push({ currentReview, message, failure, ...(currentReview ? { cutoffAssistantSeq: prepared.cutoffAssistantSeq } : bodyAttempt(fragments, prepared)) });
            operation.progress.completed += 1; statusKey = null;
            last = { ...failedRun, requests: operation.requests, persisted: true }; notify();
            continue;
          }
          batch.id = `v3-time-batch-${newUuid()}`;
          const submitWitnesses = liveBodyWitnesses(source, [...(batch.dependencies ?? []), ...(prepared.futureContextRefs ?? [])], witnesses);
          operation.failurePhase = 'sourceValidation';
          if (!await validateBody(operation, source, submitWitnesses)) throw Object.assign(new Error('正文来源已变化，本批未应用。'), { code: 'QQJ_TIME_SOURCE_CHANGED' });
          operation.failurePhase = 'saving';
          await store.putBatch(operation.chatId, batch, operation.controller.signal);
          operation.failurePhase = 'sourceValidation';
          if (!await validateBody(operation, source, submitWitnesses)) throw Object.assign(new Error('正文来源已变化，本批未应用。'), { code: 'QQJ_TIME_SOURCE_CHANGED' });
          const completed = { ...run, status: batch.status === 'partial' ? 'partial' : batch.changes.length ? 'completed' : 'empty',
            ...(batch.itemErrors?.length ? { itemErrors: batch.itemErrors, message: `已保存 ${batch.changes.length} 项；${batch.itemErrors.map(item => `第${item.index}项：${item.reason}`).join('；')} 失败项可在后续新正文或手动补查时再试。` } : {}), items: itemCount([...stored.batches, batch], source),
            ...(!fragments.length && batch.status !== 'partial' ? { initialProjectionCheckedSignature: prepared.signature } : {}) };
          if (batch.currentReview) { completed.currentReview = batch.currentReview; completed.message = `当前评估：估计 ${batch.currentReview.updated} 项，依据不足 ${batch.currentReview.insufficient} 项，短期事项退出 ${batch.currentReview.retired ?? 0} 项，归并退出 ${batch.currentReview.merged ?? 0} 项，未纳入 ${batch.currentReview.omitted} 项。${completed.message ?? ''}`; }
          const nextHead = { ...head, ...(reviewAttempt ? { currentReviewAttempt: { ...reviewAttempt, status: completed.status } } : {}), batchIds: [...head.batchIds, batch.id], lastRun: completed };
          operation.failurePhase = 'saving';
          operation.publishingHead = { data: nextHead, revision: stored.revision + 1 };
          const saved = await store.putHead(operation.chatId, nextHead, stored.revision, operation.controller.signal);
          operation.publishingHead = null;
          if (!current(operation)) return;
          stored = { head: nextHead, revision: saved.revision, batches: [...stored.batches, batch] };
          operation.progress.completed += 1;
          if (batch.status === 'partial') roundFailures.push({ currentReview, failure: failureDiagnostic(null, 'compilePartial'), message: completed.message ?? '本批有未完成事项，可手动补查。', ...(currentReview ? { cutoffAssistantSeq: prepared.cutoffAssistantSeq } : bodyAttempt(fragments, prepared)) });
          const freshAnnual = await annualSnapshot();
          if (!current(operation)) return;
          cacheItems(stored.batches, source, currentAnnualRecords(stored.head, freshAnnual)); coverage = planTimeBody(source, stored.batches, { start: stored.head.bodyStart });
          const visibleCompleted = operation.annualMessage ? { ...completed, status: 'partial', message: [completed.message, operation.annualMessage].filter(Boolean).join(' ') } : completed;
          last = { ...visibleCompleted, requests: operation.requests, api: sanitizeTaskMetadata(result?.taskMetadata) };
          projectionCache = null; onInvalidate(); notify();
        }
        if (roundFailures.length && current(operation)) {
          const failedBodyAttempts = roundFailures.filter(failure => !failure.currentReview).map(({ cutoffFloorId, cutoffAssistantSeq, sourceKeys, fragments, fromAssistantSeq, toAssistantSeq, failure }) => ({ cutoffFloorId, cutoffAssistantSeq, sourceKeys, fragments, fromAssistantSeq, toAssistantSeq, ...(failure ? { failure } : {}) }));
          const details = roundFailures.slice(0, 3).map(failure => failure.message).filter(Boolean).join(' ');
          const message = `本轮 ${roundFailures.length} 批未完成；其余批次已继续处理，失败范围仍可手动补查。${details ? ` ${details}` : ''}`;
          const aggregate = { ...stored.head.lastRun, status: 'partial', message, failedBatchCount: roundFailures.length,
            failureDiagnostics: roundFailures.slice(0, 12).map(({ currentReview, failure, fromAssistantSeq, toAssistantSeq, cutoffAssistantSeq }) => ({
              currentReview, failure: failure ?? null, fromAssistantSeq: fromAssistantSeq ?? null, toAssistantSeq: toAssistantSeq ?? null, cutoffAssistantSeq: cutoffAssistantSeq ?? null })),
            failureDiagnosticsTruncated: roundFailures.length > 12,
            ...(failedBodyAttempts.length ? { failedBodyAttempts } : {}) };
          const nextHead = { ...stored.head, lastRun: aggregate };
          operation.failurePhase = 'saving';
          operation.publishingHead = { data: nextHead, revision: stored.revision + 1 };
          const saved = await store.putHead(operation.chatId, nextHead, stored.revision, operation.controller.signal);
          operation.publishingHead = null;
          stored = { ...stored, head: nextHead, revision: saved.revision };
          last = { ...aggregate, requests: operation.requests, persisted: true }; statusKey = null; notify();
        }
        if (historyAuthorization?.chatId === operation.chatId) {
          const remaining = planTimeBody({ ...source, bodyFloors: source.bodyFloors.filter(body => body.assistantSeq <= historyAuthorization.through) }, stored.batches, { history: true });
          if (!remaining.groups.length && !source.bodyFloors.some(body => body.assistantSeq <= historyAuthorization.through && !body.floorId)) historyAuthorization = null;
        }
      } catch (error) {
        if (current(operation)) {
          const message = error?.code === 'QQJ_TIME_INVALID' && error.itemErrors?.length ? `${error.itemErrors.map(item => `第${item.index}项：${item.reason}`).join('；')} 本批未保存，可手动补查。` : publicErrorMessage({ code: error?.code, name: error?.name, status: error?.status }, { fallback: '本批时间正文处理失败；成功批次已保留，可补查剩余正文。' });
          const failure = failureDiagnostic(error, operation.failurePhase ?? 'unknown');
          last = { status: 'failed', message, failure, persisted: false, ...(operation.currentReview ? { currentReview: { failed: true } } : {}) }; statusKey = null;
          try {
            const latest = await store.read(operation.chatId);
            if (current(operation) && latest.head) {
              const published = operation.publishingHead;
              if (published?.revision === latest.revision && stableJson(published.data) === stableJson(latest.head)) {
                last = { ...latest.head.lastRun, requests: operation.requests, persisted: true };
                projectionCache = null; onInvalidate();
              } else {
                await store.putHead(operation.chatId, { ...latest.head, ...(latest.head.currentReviewAttempt?.status === 'running' ? { currentReviewAttempt: { ...latest.head.currentReviewAttempt, status: 'failed' } } : {}), lastRun: { ...latest.head.lastRun, status: 'failed', message, failure } }, latest.revision, operation.controller.signal);
                last.persisted = true;
              }
            }
          } catch { /* Keep the visible failure if its status could not be saved. */ }
          notify();
        }
      } finally { if (active === operation) active = null; notify(); if (manual && pendingReceipt) { const next = pendingReceipt; pendingReceipt = null; void runBatch(next); } }
    })();
    await operation.promise; return getState();
  }
  function runBatch(receipt = { chatId: identity().chatId }) {
    if (active) { pendingReceipt = receipt; return Promise.resolve(getState()); }
    if (automatic) { pendingReceipt = receipt; return automatic; }
    const pending = runAutomatic(receipt); automatic = pending;
    return pending.finally(() => { if (automatic === pending) { automatic = null; const next = pendingReceipt; pendingReceipt = null; if (next && enabled()) void runBatch(next); } });
  }
  async function runAutomatic(receipt) {
    if (!enabled() || active || receipt?.chatId !== identity().chatId) return getState();
    const token = epoch, controller = new AbortController(); startingController = controller; activity.notifyActivity();
    try {
      const reachable = getReachable(), extractingFloorId = getMemoryActivityState()?.activeExtraction?.floorId;
      if (extractingFloorId && reachable?.floors?.at(-1)?.id === extractingFloorId
        && !reachable.floorMemories.some(memory => (memory.sourceFloorIds ?? [memory.floorId]).includes(extractingFloorId))) {
        // Reuse only a summary already running for this floor, so new identities and its date fallback arrive before the one time request.
        summaryWaitController = controller;
        try { await waitForCurrentSummary(extractingFloorId, { signal: controller.signal }); }
        finally { if (summaryWaitController === controller) summaryWaitController = null; }
      }
      if (token !== epoch || controller.signal.aborted || !enabled()) return getState();
      const source = await bodySource();
      let stored = await store.read(identity().chatId);
      if (token !== epoch || !enabled() || source.root.chatId !== identity().chatId) return getState();
      stored = await ensureStart(source, stored, controller.signal);
      if (manualBlock()) return refreshStatus();
      const latestSourceBody = source.bodyFloors.filter(body => body.floorId).at(-1);
      if (!historyAuthorization && stored.head?.lastRun?.status === 'partial') {
        const currentScope = latestSourceBody ? { floorId: latestSourceBody.floorId, assistantSeq: latestSourceBody.assistantSeq } : null;
        const sameScope = (left, right) => left?.floorId === right?.floorId && left?.assistantSeq === right?.assistantSeq;
        if (!stored.head.lastRun.sourceScope) {
          const attemptedBody = source.bodyFloors.find(body => body.floorId === stored.head.lastRun.cutoffFloorId)
            ?? source.bodyFloors.find(body => body.assistantSeq === stored.head.lastRun.cutoffAssistantSeq);
          const attemptedScope = attemptedBody ? { floorId: attemptedBody.floorId, assistantSeq: attemptedBody.assistantSeq } : currentScope;
          const head = { ...stored.head, lastRun: { ...stored.head.lastRun, sourceScope: attemptedScope } };
          const saved = await store.putHead(source.root.chatId, head, stored.revision, controller.signal);
          stored = { ...stored, head, revision: saved.revision };
          if (sameScope(attemptedScope, currentScope)) return refreshStatus({ force: true });
        }
        if (sameScope(stored.head.lastRun.sourceScope, currentScope)) return refreshStatus();
      }
      const history = historyAuthorization?.chatId === identity().chatId;
      const plan = planTimeBody(source, stored.batches, { start: stored.head.bodyStart, history });
      if (history) plan.groups = plan.groups.map(group => group.filter(row => row.assistantSeq <= historyAuthorization.through)).filter(group => group.length);
      else {
        const validBatches = evaluateTimeBatches(stored.batches, source).validBatches;
        const modelCutoff = validBatches.reduce((highest, batch) => !batch.manualEdit
          && (batch.currentReview || batch.sourceKeys?.length || batch.bodyReads?.length)
          ? Math.max(highest, batch.cutoffAssistantSeq ?? 0) : highest, 0);
        const attemptedBody = source.bodyFloors.find(body => body.floorId === stored.head?.lastRun?.cutoffFloorId)
          ?? source.bodyFloors.find(body => body.assistantSeq === stored.head?.lastRun?.cutoffAssistantSeq);
        const attemptedCutoff = attemptedBody?.assistantSeq ?? stored.head?.lastRun?.cutoffAssistantSeq ?? 0;
        const highWater = Math.max(modelCutoff, attemptedCutoff);
        if (highWater > 0) plan.groups = plan.groups.map(group => group.filter(row => row.assistantSeq > highWater)).filter(group => group.length);
      }
      if (!historyAuthorization && stored.head?.lastRun?.status === 'partial') {
        const partialBatch = stored.batches.findLast(batch => batch.status === 'partial');
        const failedBodyAttempts = [...(stored.head.lastRun.failedBodyAttempts ?? []), ...(partialBatch ? [{ cutoffFloorId: partialBatch.cutoffFloorId, sourceKeys: partialBatch.sourceKeys }] : [])];
        if (failedBodyAttempts.length) {
          const groups = [];
          for (const group of plan.groups) {
            if (failedBodyAttempts.some(attempt => sameBodyAttempt(attempt, group))) continue;
            const prepared = await prepareTimeRequest(source, stored.batches, { fragments: group });
            if (failedBodyAttempts.some(attempt => sameBodyAttempt(attempt, group, prepared))) continue;
            groups.push(group);
          }
          plan.groups = groups;
        }
      }
      if (plan.groups.length) {
        const prepared = await prepareTimeRequest(source, stored.batches, { fragments: plan.groups[0] });
        if (!history && stored.head.lastAttemptSignature === prepared.signature && ['running', 'failed'].includes(stored.head.lastRun?.status)) return refreshStatus();
      }
      const currentWitness = history ? source.bodyFloors.filter(body => body.floorId && body.assistantSeq <= historyAuthorization.through).at(-1) : null;
      const currentReview = Boolean(currentWitness && !source.bodyFloors.some(body => body.assistantSeq <= historyAuthorization.through && !body.floorId)
        && stored.head?.currentReviewAttempt?.cutoffFloorId !== currentWitness.floorId);
      const settingSnapshot = await annualSnapshot();
      const triggerBody = source.bodyFloors.filter(body => body.floorId).at(-1);
      const triggerFingerprint = await timeFingerprint([source.root.narrativeGeneration, triggerBody?.floorId ?? null]);
      const annualSetting = await prepareAnnualSetting(settingSnapshot, stored.head, triggerFingerprint, false);
      if (plan.groups.length || currentReview || annualSetting.shouldRequest || annualSetting.removed?.length) {
        clearAutomaticFailure();
        return runPlan({ ...plan, calendarKey: calendarKey(source.calendar), groups: plan.groups.length ? plan.groups : currentReview ? [[]] : [], currentWitness,
        currentReview, reviewAuthorization: historyAuthorization?.reviewAuthorization, annualSetting: { ...annualSetting, fingerprint: settingSnapshot.fingerprint, triggerFingerprint }, chatId: source.root.chatId, narrativeGeneration: source.root.narrativeGeneration }, false);
      }
      if (history && !plan.groups.length && !source.bodyFloors.some(body => body.assistantSeq <= historyAuthorization.through && !body.floorId)) historyAuthorization = null;
      cacheItems(stored.batches, source, currentAnnualRecords(stored.head, settingSnapshot)); coverage = plan;
      clearAutomaticFailure();
      if (annualSetting.pending) last = { status: 'partial', items: itemCount(stored.batches, source), message: annualSetting.suppressed
        ? `有 ${annualSetting.pending} 个年度设定来源尚未完成补读，可在新正文或手动补查时重试。`
        : `有 ${annualSetting.pending} 个年度设定来源超过单次输入预算，尚未标记为已处理。` };
      return notify();
    } catch (error) {
      if (token === epoch && !controller.signal.aborted && enabled() && identity().chatId === receipt?.chatId && error?.name !== 'AbortError'
        ) {
        const failureMessage = publicErrorMessage(error, { fallback: '自动时间推演本次未能完成。' });
        last = ['failed', 'partial'].includes(last?.status)
          ? { ...last, automaticFailure: true, automaticFailureMessage: '本次自动时间推演也未能完成。' }
          : { status: 'failed', automaticFailure: true, reason: 'automatic', message: failureMessage };
        notify();
      }
      return getState();
    } finally { if (startingController === controller) startingController = null; activity.notifyActivity(); }
  }
  async function authorizeHistory() {
    if (!enabled()) return getState();
    const token = epoch, chatId = identity().chatId;
    const source = await bodySource();
    if (token !== epoch || identity().chatId !== chatId) return getState();
    const through = source.bodyFloors.filter(body => body.stable).at(-1)?.assistantSeq ?? 0;
    historyAuthorization = through ? { chatId: identity().chatId, through, reviewAuthorization: newUuid() } : null;
    return runBatch();
  }
  async function recallProjection(source, { readOnly = false, timeCheck } = {}) {
    if (timeCheck?.cancelled() || !enabled() || source?.status !== 'ready' || identity().chatId !== source.chatId) return null;
    const token = epoch, bodyKey = sourceKey(getReachable());
    if (timeCheck?.cancelled()) return null;
    timeCheck?.step('annual');
    const annual = await optionalAnnualSnapshot();
    if (timeCheck?.cancelled()) return null;
    // Compare the whole body witness separately. Escaping it a second time in
    // the metadata key duplicates the entire chat even on a projection hit.
    const key = JSON.stringify([source.chatId, source.headCheckpointId, source.rootRevision, source.identityProjection, annual.ready, annual.fingerprint]);
    if (timeCheck?.cancelled()) return null;
    const currentVersion = () => store.readVersion ? store.readVersion(source.chatId) : 0;
    let version = currentVersion();
    if (version !== null && projectionCache?.version === version && projectionCache.key === key && projectionCache.bodyKey === bodyKey) {
      timeCheck?.hit(); return projectionCache.value;
    }
    try {
      timeCheck?.step('read');
      const stored = await store.read(source.chatId, { timeCheck, onVersion: value => { version = value; } });
      if (!stored || version === null || version !== currentVersion() || timeCheck?.cancelled() || !enabled() || token !== epoch || identity().chatId !== source.chatId) return null;
      timeCheck?.step('body');
      // Recall already validated this narrow source; no second foundation graph read is needed.
      const memories = source.floorMemories.map(memory => ({ ...memory, id: memory.floorMemoryId, recordStatus: 'active' }));
      const cached = getReachable();
      if (cached?.root?.chatId !== source.chatId) return null;
      const reachable = await bodySource({ root: cached.root, floorMemories: memories,
        floors: cached.floors, run: cached.run, entities: [] }, timeCheck);
      if (timeCheck?.cancelled()) return null;
      timeCheck?.step('replay');
      const items = replayTimeBatches(stored.batches, reachable);
      const host = hostAdapter.snapshot();
      const currentBody = reachable.bodyFloors.filter(body => {
        const message = host.chat?.[body.hostLocator.messageIndex];
        return message && message.is_system !== true && message.is_hidden !== true && message.hidden !== true;
      }).at(-1);
      const currentTime = stableCurrentTime(reachable);
      if (timeCheck?.cancelled()) return null;
      timeCheck?.step('qianshi');
      let qianshiProjection = null;
      try { qianshiProjection = projectQianshiGraph(cached, { identityProjection: source.identityProjection, calendar: storyCalendarProvider() }); }
      catch { /* Optional associations never suppress the ordinary time projection. */ }
      if (timeCheck?.cancelled()) return null;
      timeCheck?.step('compute');
      const projection = timeRecallProjection(items, source, currentTime, currentAnnualRecords(stored.head, annual), qianshiProjection);
      if (currentBody) projection.currentBodyWitness = { hostLocator: currentBody.hostLocator, rawContent: currentBody.rawContent, canonicalContent: currentBody.content };
      const manualItems = Object.fromEntries([...manualTimeEdits(stored.batches)].map(([itemId, edit]) => [itemId,
        { revision: edit.revision, revisionsByObservation: edit.revisionsByObservation }]));
      const value = { ...projection, manualTimeItems: manualItems, presentItemIds: [...new Set(stored.batches.flatMap(batch => (batch.changes ?? []).map(item => item.id)))],
        fingerprint: await timeFingerprint([stored.head?.batchIds ?? [], annual.fingerprint, projection]) };
      if (timeCheck?.cancelled()) return null;
      timeCheck?.step('verify');
      const freshAnnual = await optionalAnnualSnapshot();
      if (timeCheck?.cancelled() || !enabled() || token !== epoch || identity().chatId !== source.chatId || sourceKey(getReachable()) !== bodyKey
        || freshAnnual.ready !== annual.ready || freshAnnual.fingerprint !== annual.fingerprint || timeCheck?.cancelled()) return null;
      if (version !== currentVersion()) return null;
      if (!readOnly) projectionCache = { key, bodyKey, value, version };
      return value;
    } catch (error) {
      if (timeCheck?.cancelled()) return null;
      if (!readOnly && token === epoch) { last = { status: 'failed', message: '时间记录暂时无法读取；本轮继续使用原记忆召回。' }; notify(); }
      logger?.warn?.('[qianqianjie] time projection unavailable', { code: error?.code ?? error?.name ?? 'QQJ_TIME_READ_FAILED' });
      return null;
    }
  }
  async function currentStoryContext(source) {
    if (source?.status !== 'ready' || identity().chatId !== source.chatId) return null;
    const cached = getReachable();
    if (!cached?.root || cached.root.chatId !== source.chatId || cached.root.narrativeGeneration !== source.narrativeGeneration
      || cached.root.headCheckpointId !== source.headCheckpointId) return null;
    const owner = identity(), host = hostAdapter.snapshot();
    if (!owner.chatId || owner.hostChatId && owner.hostChatId !== host.chatId
      || host.context?.chatMetadata?.qianqianjie?.chatId && host.context.chatMetadata.qianqianjie.chatId !== owner.chatId) return null;
    const reliable = await readRecentBodyStoryTimes(host, { reachable: cached, sanitizerOptions: sanitizerOptions(), storyClockReferenceTags: storyClockReferenceTags(), limit: 32, calendar: storyCalendarProvider() });
    const currentBody = reliable.at(-1);
    if (!currentBody) return null;
    return { currentTime: currentBody.observationTime,
      recentStoryTimes: reliable.slice(-32).map(item => item.observationTime) };
  }
  function bind({ eventSource, eventTypes, foundationRuntime } = {}) {
    const event = eventTypes?.CHAT_CHANGED;
    if (event && eventSource?.on) eventSource.on(event, invalidate);
    const refreshAnnual = () => { projectionCache = null; statusKey = null; void runBatch(); };
    for (const name of ['PERSONA_CHANGED', 'PERSONA_UPDATED', 'PERSONA_RENAMED', 'PERSONA_DELETED']) {
      const personaEvent = eventTypes?.[name];
      if (personaEvent && eventSource?.on) eventSource.on(personaEvent, refreshAnnual);
    }
    foundationRuntime?.subscribe?.(state => { if (['ready', 'needsReseal'].includes(state?.status)) void runBatch(); });
    void runBatch();
  }
  async function getQianshiReferencesForChat(chatId, reachable) {
    if (!chatId || reachable?.root?.chatId !== chatId) return null;
    const stored = await store.read(chatId);
    return replayTimeBatches(stored.batches, reachable).filter(item => item.qianshiRef?.matterId && item.qianshiRef?.originEventId)
      .map(item => ({ id: item.id, qianshiRef: { ...item.qianshiRef } }));
  }
  async function readReplacementItems(source) {
    if (!enabled()) return null;
    const chatId = source.root.chatId, token = epoch;
    if (manualBlock({ storedItems: true }) || identity().chatId !== chatId) throw new Error('请等待近期事项读取就绪。');
    const stored = await store.read(chatId);
    if (epoch !== token || identity().chatId !== chatId || active) throw new Error('近期事项已变化，请重新查找。');
    return { chatId, epoch: token, revision: stored.revision, items: replayTimeBatches(stored.batches, source) };
  }
  return Object.freeze({ subscribeActivity: activity.subscribeActivity, runBatch, prepareHistoryPlan, organize, authorizeHistory, createItem, editItem, editItems, deleteItems, refreshStatus, recallProjection, currentStoryContext,
    readReplacementItems, replaceItems: (edits, expected) => saveItems(edits, null, expected),
    // Status reads and waiting for an existing summary do not start time writes.
    hasStudioBlockingActivity: () => Boolean(active || (startingController && startingController !== summaryWaitController)),
    getQianshiReferences: () => qianshiReferences === null ? null : structuredClone(qianshiReferences), getQianshiReferencesForChat, getState, getActivityState, invalidate, stop, bind,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); } });
}
