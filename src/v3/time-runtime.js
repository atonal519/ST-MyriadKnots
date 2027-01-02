import { errorFields } from './error-diagnostic.js';
import { studioRequestScope } from './studio-rewrite-blocker.js';
import { timeRecallProjection } from './time-recall-projection.js';
import { storyIdentityKey } from './entity-identity.js';
import { calendarKey } from './calendar-rules.js';
import { createTimeReadTrace } from './recall-time-check.js';
import { bindTimeProof } from './recall-time-audit.js';
import { modelTimeParts } from './recall-model-audit.js';
import { excludedDeadlineScope, pairedDeadlineScope, scopedSourceKey } from './recall-excluded-scope.js';
import { monotonic } from '../tt-timing.js';
import { ttDaily } from '../tt-daily.js';
import { stableJson } from '../memory-transfer-json.js';
import { createActivitySignal } from '../plugin-activity.js';
import { withBaseProcessingPrompt } from '../internal-processing-prompt.js';
import { estimateRecallTokens } from './recall-selector.js';
import { formatStoryTime, TIME_HEAD_ID, TIME_INPUT_TOKENS, prepareTimeBatch, serializeTimeRequest, estimateTimeRequestTokens, compileTimeResponse, compileTimeEdits, compileTimeCreate, evaluateTimeBatches, replayTimeBatches, sanitizeTimeBatchForDeletion, sanitizeTimeHeadForDeletion, projectTime, effectiveTime, sameTimeValue, timeFingerprint, validTimeProjection, normalizeTimeKeywords, timeBodyReads, timeItemFailures, linkedDeadline, linkedTimeFollowing, manualTimeEdits, storyTimes } from './time-engine.js';
import { projectRecallSource } from './recall-source.js';
import { sanitizeTaskMetadata } from './safe-metadata.js';
import { publicErrorMessage } from '../public-error.js';
import { newIdentityUuid } from '../identity.js';
import { turnRecorder, checkTurn } from './recall-turn.js';
import { readRecentBodyStoryTimes, readTimeBody, timeBodyStart, resolveTimeStart, resolveReplacedTimeStart, planTimeBody } from './time-body.js';
import { ANNUAL_SETTING_SYSTEM_PROMPT, buildAnnualSettingSources, compileAnnualSettingResponse, projectAnnualSettings } from './time-annual-setting.js';
import { prepareQianshiCandidates, projectQianshiGraph, projectTimedQianshiGraph } from './qianshi-domain.js';
import { migrationPartition } from './migration-prefix.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';
import { selectAssistantMessage, sentUserAnchorsAssistant } from './foundation-domain.js';
import { selectedUserInput } from './user-input-source.js';
import { studioInputBoundary } from './studio-rewrite-blocker.js';

const channelUnavailable = error => ['QQJ_DISABLED', 'QQJ_CONFIG', 'QQJ_PRESET_INVALID', 'QQJ_AUTH', 'QQJ_NOT_FOUND', 'QQJ_RATE_LIMIT'].includes(error?.code)
  || [401, 403, 404, 429].includes(Number(error?.httpStatus ?? error?.status));

export function createTimeStore({ client }) {
  const BATCH_READ_CONCURRENCY = 16;
  let cachedSnapshot = null, readEpoch = 0, readSequence = 0, invalidatedAt = null;
  const pendingReads = new Map(), publishing = new Map();
  const registrations = new WeakMap();
  const readVersion = chatId => publishing.has(chatId) ? null : readEpoch;
  const collection = chatId => `chat-${chatId}`;
  const readRecord = async (chatId, id, timeRead) => {
    try { return await client.get(collection(chatId), id, timeRead ? { timeRead } : undefined); }
    catch (error) { if (error?.status === 404) return { data: null, revision: 0 }; throw error; }
  };
  // Failure receipts only use the current directory. Never publish this read
  // as a snapshot or enqueue all immutable historical batches behind it.
  async function readFailureHead(chatId, signal, referenceIds) {
    const token = readEpoch;
    if (signal?.aborted || publishing.has(chatId)) return null;
    const timeRead = createTimeReadTrace(++readSequence, 'time', token, invalidatedAt);
    const local = cachedSnapshot?.chatId === chatId ? cachedSnapshot.value : null;
    const ttTimeIds = referenceIds && ttDaily() && (!local || local.batchRecords.length < local.head.batchIds.length)
      ? referenceIds : undefined;
    const saved = await client.get(collection(chatId), TIME_HEAD_ID, { signal, timeRead, ttTimeIds });
    if (signal?.aborted || token !== readEpoch || publishing.has(chatId)
      || saved?.data?.schemaVersion !== 1 || saved.data.chatId !== chatId
      || !Array.isArray(saved.data.batchIds) || !Number.isSafeInteger(saved.revision) || saved.revision < 1) return null;
    return { head: saved.data, revision: saved.revision, generationId: saved.generationId,
      ...(ttTimeIds && saved.references && { references: saved.references }) };
  }
  // Confirm the current directory, then read just the signed references
  // and any later writes. Never populate the full snapshot with a subset.
  async function readReferences(chatId, head, keys, check) {
    const rows=[], cache=cachedSnapshot;
    const fresh=head.references && new Map(head.references.map(row=>[row.recordId,row]));
    const local=!fresh && cache?.chatId===chatId && cache.generationId===head.generationId
      && cache.value.revision===head.revision ? cache.value.batchRecords : null;
    const size=typeof client.getMany==='function'?64:8;
    for(let offset=0;offset<keys.length;offset+=size){
      if(check.cancelled())return null;
      const ids=keys.slice(offset,offset+size);
      const group=local && ids.map(({slot})=>local[slot]);
      if(group?.every((row,i)=>row?.id===ids[i].id && row.data?.id===row.id)){
        rows.push(...group.map(row=>row.data));continue;
      }
      // Only consume rows from this head read. A replacement or append can
      // change the requested IDs. Read just the missing addresses, in order.
      const needed=fresh ? ids.filter(row=>!fresh.has(row.id)) : ids;
      const fetched=!needed.length ? [] : typeof client.getMany==='function'
        ? await client.getMany(collection(chatId),needed.map(row=>row.id))
        : await Promise.all(needed.map(async ({id})=>({recordId:id,status:200,envelope:await readRecord(chatId,id)})));
      if(!Array.isArray(fetched)||fetched.length!==needed.length)return null;
      let next=0;
      for(const {id} of ids){
        const row=fresh?.get(id)??fetched[next++];
        const batch=row?.envelope?.data;
        if(row?.status!==200||row.recordId!==id||batch?.id!==row.recordId
          ||batch.chatId!==chatId||batch.schemaVersion!==1)return null;
        rows.push(batch);
      }
    }
    return rows;
  }
  async function readSnapshot(chatId, trace) {
    const token = readEpoch;
    const superseded = () => token !== readEpoch && trace.obsoleteRecall() && ttDaily();
    const head = await readRecord(chatId, TIME_HEAD_ID, trace);
    // Never enqueue a fresh batch for a superseded, unshared projection.
    // Already issued work and any other consumers keep their original lock.
    if (superseded()) {
      // Retain no stale data. The first head must itself agree with the
      // confirmed generation and ordered IDs before a second GET is possible.
      const registration=registrations.get(trace);
      if (registration && agrees(head,registration.prior,1)) registration.observed=true;
      return null;
    }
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
        if (!Array.isArray(loaded) || loaded.length !== ids.length) throw Object.assign(new Error('时间增量记录无效。'), { code:'TIME_INCOMPLETE' });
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
      if (!envelope?.data || envelope.data.chatId !== chatId || envelope.data.schemaVersion !== 1) throw Object.assign(new Error('时间增量记录无效。'), { code:'TIME_INCOMPLETE' });
      batches.push(envelope.data); batchRecords.push({ id: head.data.batchIds[index], revision: envelope.revision, data: envelope.data });
    }
    const value = { head: head.data, revision: head.revision, batches, batchRecords };
    if (token === readEpoch) {
      // A confirmed prefix already belongs to this store. Keep it private
      // across an append and detach only the newly fetched envelopes. read()
      // still clones the complete result independently for each consumer.
      if (reused) {
        const records = confirmed.batchRecords.concat(structuredClone(batchRecords.slice(reused)));
        cachedSnapshot = { chatId, generationId: head.generationId, value: {
          head: { batchIds: head.data.batchIds.slice() }, revision: head.revision,
          batches: records.map(record => record.data), batchRecords: records,
        } };
      } else cachedSnapshot = { chatId, generationId: head.generationId, value: structuredClone(value) };
    }
    return value;
  }
  function agrees(head,snapshot,advance=0) {
    const ids=head?.data?.batchIds, old=snapshot.value.head.batchIds;
    return head?.data?.schemaVersion===1 && head.data.chatId===snapshot.chatId
      && head.generationId===snapshot.generationId && Number.isSafeInteger(head.revision)
      && head.revision>=snapshot.value.revision && head.revision<=snapshot.value.revision+advance
      && Array.isArray(ids) && ids.length===old.length && ids.every((id,i)=>id===old[i]);
  }
  async function recheckRegistration(chatId, trace, version, check, onVersion) {
    const r=registrations.get(trace);
    if (!r?.observed || !trace.obsoleteRecall() || r.prior.value.revision!==check.selectedHead
      || r.ticket!==version+1 || check.cancelled()) return null;
    const started=monotonic();
    check.recheck?.('waiting',0);
    await r.fence.done;
    const current=()=>!check.cancelled() && !r.fence.cancelled && readVersion(chatId)===version+2
      && r.confirmed && cachedSnapshot===r.confirmed && !pendingReads.has(chatId);
    if (!current()) { check.recheck?.('blocked',monotonic()-started); return null; }
    // Exactly one fresh directory GET. Never follow a different directory
    // into an additional batch read. Never return the first GET or projection.
    check.recheck?.('reading',monotonic()-started);
    const fresh=await readRecord(chatId,TIME_HEAD_ID,trace);
    if (!current() || !agrees(fresh,r.confirmed) || fresh.data.lastRun?.status!=='running'
      || fresh.data.lastRun.manual || fresh.data.lastRun.currentReview || fresh.data.pendingDeletionRecords?.length) {
      check.recheck?.('blocked',monotonic()-started);
      return null;
    }
    onVersion?.(version+2);
    check.recheck?.('confirmed',monotonic()-started);
    trace.hit();
    return structuredClone({...r.confirmed.value,head:fresh.data});
  }
  async function read(chatId, { timeCheck, onVersion } = {}) {
    // A check behind our own write would otherwise start on a known-invalid
    // cache, then enqueue every old batch. Its original deadline keeps running.
    const fence = ttDaily() && timeCheck && publishing.get(chatId);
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
      if (timeCheck?.cancelled()) return null;
      if (timeCheck && version !== readVersion(chatId)) {
        if (!shared && timeCheck.phase==='commit' && timeCheck.selectedHead && registrations.has(pending.trace))
          return recheckRegistration(chatId,pending.trace,version,timeCheck,onVersion);
        return null;
      }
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
    const interrupted = prior?.generationId && change.registration && !publishing.has(chatId)
      ? pendingReads.get(chatId)?.trace : null;
    invalidateReads(chatId);
    const ticket = readEpoch;
    // Both hosts must see writes at the synchronous injection boundary.
    // Only TT waits on this publication in read(); ST never joins a fence.
    let fence = publishing.get(chatId);
    if (!fence) {
      fence = { writers: 0 };
      fence.done = new Promise(resolve => { fence.finish = resolve; });
      publishing.set(chatId, fence);
    }
    fence.writers++;
    const registration = interrupted?.owner==='commit' && interrupted.obsoleteRecall()
      ? {ticket,fence,prior} : null;
    if (registration) registrations.set(interrupted,registration);
    let next = null;
    try {
      const saved = await operation();
      if (prior && ticket === readEpoch) next = publishedPrefix(prior, change, saved);
      if (registration && next && !change.uncertain && agrees(saved,prior,1)
        && saved.data.lastRun?.status==='running' && !saved.data.lastRun.manual && !saved.data.lastRun.currentReview)
        registration.confirmed=next;
      return saved;
    } catch (error) {
      // A failed insert outside the published list cannot change its prefix.
      // Never cache the proposed batch. A future read still checks the native
      // directory, generation, revision and ordered IDs before using the prefix.
      if (prior?.generationId && ticket === readEpoch && change.batchId
        && !prior.value.head.batchIds.includes(change.batchId)) next = prior;
      throw error;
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
  const putHead = (chatId, data, revision, signal, registration=false) => {
    const change={revision,registration};
    return write(chatId, async () => {
      try { return await client.put(collection(chatId), TIME_HEAD_ID, data, revision, { signal, ttTimeStore: true }); }
      catch (error) {
        change.uncertain=true;
        if (error?.ttWriteSubmitted === false) throw error;
        // The head is the publication point; a lost response must not rewrite an
        // already committed result as failed or leave manual recall projections stale.
        try {
          const saved = await readRecord(chatId, TIME_HEAD_ID);
          if (saved.revision === revision + 1 && stableJson(saved.data) === stableJson(data)) return saved;
        } catch { /* The original write remains unconfirmed. */ }
        throw error;
      }
    }, change);
  };
  const putBatch = (chatId, data, signal) => write(chatId, async () => {
    try { return await client.put(collection(chatId), data.id, data, 0, { signal, ttTimeStore: true }); }
    catch (error) {
      // A timed-out TT insert may still finish. Its lock stays held until then.
      // Confirm the immutable first revision once, without repeating the insertion.
      if (error?.code === 'BACKEND_TIMEOUT' && error.ttWriteSubmitted === true && !signal?.aborted) {
        error.ttVerification?.('pending');
        try {
          const saved = await client.get(collection(chatId), data.id, { signal });
          if (!signal?.aborted && saved.revision === 1 && stableJson(saved.data) === stableJson(data)) {
            error.ttVerification?.('confirmed');
            return saved;
          }
          error.ttVerification?.(signal?.aborted ? 'cancelled' : 'mismatch');
        } catch (verification) {
          error.ttVerification?.(signal?.aborted ? 'cancelled' : verification?.status === 404 ? 'missing' : 'readFailed');
        }
      }
      throw error;
    }
  }, { batchId: data.id });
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
      try { await putBatch(targetChatId, copied, signal); }
      catch (error) {
        if (error?.status !== 409 || stableJson((await readRecord(targetChatId, copied.id)).data) !== stableJson(copied)) throw error;
      }
      ids.push(copied.id);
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
  return Object.freeze({ read, readFailureHead, readReferences, readVersion, hasFloorReference, putHead, putBatch, requirePermanentDelete, removePermanent, copyPrefix, invalidate });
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

export function createTimeRuntime({ store, foundationStore, hostAdapter, session, generateTimeTask, waitForRecall, waitForCurrentSummary = async () => false, processingPrompt = () => '', annualSettingsProvider = () => ({ ready: false }), storyCalendarProvider = () => null, sanitizerOptions = () => ({}), storyClockReferenceTags = () => '', newUuid = newIdentityUuid, getReachable = () => null, getNonQianshiSourceKey = () => null, getMemoryState = () => null, getMemoryActivityState = getMemoryState, isEnabled = () => false, onInvalidate = () => {}, logger = console }) {
  let epoch = 0, active = null, last = null, pendingDeletionCount = 0, projectionCache = null, pendingReceipt = null, statusKey = null, statusRead = null, trackedItems = null, stoppedItems = null, annualItems = null, qianshiReferences = null, itemsKey = null, coverage = null, clockContentChanged = false, historyAuthorization = null, automatic = null, startingController = null;
  let refreshingStatuses = 0, summaryWaitController = null, startingRewriteWindow = null, knownTimeStart = null;
  let annualInput = null, checkedAutomaticInput = null, timeBodyCache = null, continuedBody = null;
  // One local publication witness only. A read from another version, batch
  // or chat cannot inherit a writer label. It never participates in reuse.
  let lastPublication = null;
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
    const { code = null, name = null, httpStatus = null } = errorFields(error);
    return { phase, code, name, httpStatus, at: Date.now(),
      ...(phase === 'compile' && error?.timeOutput && { output: error.timeOutput }) };
  };
  // .7 already stored the exact version and character ranges of each failed body.
  // Never infer them from a floor number, a current-review failure or a partial save.
  const failedPacket = run => {
    if (run?.status !== 'partial' || run.failedBatchCount !== 1 || run.failedBodyAttempts?.length !== 1) return null;
    const attempt = run.failedBodyAttempts[0];
    return attempt?.failure?.phase === 'compile' && attempt.failure.code === 'QQJ_COMPLETION_JSON'
      && Array.isArray(attempt.fragments) && attempt.fragments.length > 0 && attempt.fragments.length <= 20
      && attempt.fragments.every(row => typeof row?.floorId === 'string' && row.floorId)
      && attempt.cutoffFloorId === run.cutoffFloorId ? attempt : null;
  };
  const sameBodyAttempt = (attempt, fragments, prepared = null) => Array.isArray(attempt?.fragments)
    ? stableJson(attempt.fragments) === stableJson(bodyAttempt(fragments).fragments)
    : prepared && prepared.cutoffFloorId === attempt?.cutoffFloorId && JSON.stringify(prepared.sourceKeys) === JSON.stringify(attempt?.sourceKeys);
  const manualBlock = ({ ignoreActive = false, memory = null, source = null, snapshotProvided = false, storedItems = false } = {}) => {
    if (!enabled()) return '时间推演已关闭。';
    if (active && !ignoreActive) return active.phase === 'saving' ? '正在保存时间事项。' : '正在整理时间事项。';
    if (!snapshotProvided) { memory = getMemoryActivityState(); source = getReachable(); }
    if (!storedItems && (['needsReview', 'error'].includes(memory?.memorySyncStatus) || ['needsReview', 'error'].includes(memory?.status))) return '请先同步当前聊天记忆，再整理时间事项。';
    if (!source?.root || !['ready', 'needsReseal'].includes(source.status ?? 'ready') || source.root.chatId !== identity().chatId) return '请等待当前聊天记忆读取就绪。';
    return '';
  };
  const timeMessageKeys = new WeakMap();
  let timeMessageRevision = 0;
  function timeMessageKey(message) {
    if (!message || typeof message !== 'object') return 0;
    const extra = message.extra;
    const fields = [message.is_user, message.is_system, message.is_hidden, message.hidden, isMemoryExcludedMessage(message),
      message.mes, message.swipe_id, Array.isArray(message.swipes) ? message.swipes[Number.isSafeInteger(message.swipe_id) ? message.swipe_id : 0] : null,
      message.send_date, message.name, message.gen_started, message.gen_finished, extra?.model, extra?.api, extra?.token_count, extra?.finish_reason,
      JSON.stringify([extra?.type, extra?.auto_rewrite_temporary?.id, extra?.auto_rewrite_temporary?.kind, extra?.auto_rewrite_temporary?.sourceIndex, extra?.qianqianjie_floor, extra?.qianqianjieAutoHide, extra?.qianqianjie_migration_alias,
        message.mes === '...' ? [message.swipes?.length, message.swipe_info?.[0]?.extra?.qianqianjie_floor] : null])];
    const previous = timeMessageKeys.get(message);
    if (previous && fields.every((value, index) => value === previous.fields[index])) return previous.revision;
    const revision = ++timeMessageRevision;
    timeMessageKeys.set(message, { fields, revision });
    return revision;
  }
  const timeHostKey = host => Array.isArray(host?.chat)
    ? JSON.stringify([host.chatId, host.context?.chatMetadata?.qianqianjie?.chatId, host.chat.map(timeMessageKey)]) : null;
  function clockSettingsKey() {
    try { return JSON.stringify([storyCalendarProvider(),storyClockReferenceTags(),sanitizerOptions()]); }
    catch { return null; }
  }
  const sourceKey = (source, witness) => {
    let hostKey;
    try { hostKey = timeHostKey(hostAdapter.snapshot()); } catch { return null; }
    if (!hostKey) return null;
    if (witness) witness.host = hostKey;
    return JSON.stringify([epoch, storyCalendarProvider(),
      source?.root?.chatId, source?.root?.narrativeGeneration, (source?.floors ?? []).map(floor => floor.id),
      (source?.floorMemories ?? []).map(memory => [memory.id, memory.sourceUserInputSnapshot ?? null,
        memory.sourceFloorSnapshots?.map(snapshot => [snapshot.floorId, snapshot.sourceUserInputSnapshot ?? null]) ?? null]),
      hostKey]);
  };
  async function bodySource(base = getReachable(), timeCheck, beforeMessage = null) {
    const owner = identity(), host = hostAdapter.snapshot();
    if (!owner.chatId || owner.hostChatId && owner.hostChatId !== host.chatId || host.context?.chatMetadata?.qianqianjie?.chatId && host.context.chatMetadata.qianqianjie.chatId !== owner.chatId) throw new Error('当前聊天身份已变化。');
    const options = { sanitizerOptions: sanitizerOptions(), storyClockReferenceTags: storyClockReferenceTags(), calendar: storyCalendarProvider() };
    const sourceToken = base && base === getReachable() ? getNonQianshiSourceKey(base) : null;
    const hostKey = sourceToken ? timeHostKey(host) : null;
    const optionsKey = sourceToken ? JSON.stringify(options) : null;
    const checkpoint = base?.root?.headCheckpointId;
    if (hostKey && checkpoint && timeBodyCache?.sourceToken === sourceToken && timeBodyCache.checkpoint !== checkpoint
      && timeBodyCache.hostKey === hostKey && timeBodyCache.optionsKey === optionsKey) {
      // 只复用已核实的正文与时钟。千事、正式记录ID和旧版检查仍读取本次图。
      timeBodyCache.checkpoint = checkpoint;
      return { ...base, ...(options.calendar ? { calendar: options.calendar } : {}), ...timeBodyCache.body };
    }
    const scopedHost = beforeMessage === null ? host : { ...host, chat: host.chat.slice(0, beforeMessage) };
    const source = await readTimeBody(base ?? { root: { chatId: owner.chatId }, floors: [], floorMemories: [], entities: [] }, scopedHost, { ...options, timeCheck });
    if (hostKey && checkpoint && base === getReachable() && hostKey === timeHostKey(hostAdapter.snapshot())) {
      const { floors, liveFloors, bodyFloors, bodyTimes, bodySignature } = source;
      timeBodyCache = { sourceToken, hostKey, optionsKey, checkpoint, body: { floors, liveFloors, bodyFloors, bodyTimes, bodySignature } };
    }
    return source;
  }
  async function annualSnapshot() {
    const provided = await annualSettingsProvider();
    if (!provided?.ready) return { ready: false, sources: [], fingerprint: null };
    const sources = buildAnnualSettingSources(provided).sort((left, right) => left.sourceKey.localeCompare(right.sourceKey));
    const key = JSON.stringify(sources);
    if (annualInput?.key === key) return annualInput.snapshot;
    const snapshot = (async () => {
      for (const source of sources) source.fingerprint = await timeFingerprint([source.sourceKey, source.subjectEntityId, source.subjectName, source.field, source.content]);
      return { ready: true, sources, fingerprint: await timeFingerprint(sources.map(source => [source.sourceKey, source.fingerprint])) };
    })().catch(error => {
      if (annualInput?.snapshot === snapshot) annualInput = null;
      throw error;
    });
    annualInput = { key, snapshot };
    return snapshot;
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
    const { automaticError: _automaticError, automaticFailure: _automaticFailure, automaticFailureMessage: _automaticFailureMessage, ...previous } = last;
    last = previous;
  };
  const lastKnownClock = (visible, floors) => {
    if (visible.at(-1)?.timeSourceKind !== 'unknown') return {};
    const row = visible.findLast(value => value.timeSourceKind !== 'unknown');
    if (!row || !row.observationTime.date && !Number.isInteger(row.observationTime.minute)) return {};
    return { lastKnownTime: { observationTime: row.observationTime, assistantSeq: floors.find(floor => floor.id === row.floorId)?.assistantSeq,
      messageIndex: row.messageIndex ?? row.hostLocator?.messageIndex } };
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
    qianshiReferences = [];
    let qianshiProjection = null;
    try { qianshiProjection = projectQianshiGraph(source); } catch { /* Optional associations keep the ordinary time list available. */ }
    const floorSequences = new Map(source.floors.map(floor => [floor.id, floor.assistantSeq]));
    const edits = replayedItems.some(item => item.qianshiRef) ? manualTimeEdits(batches) : null;
    const items = replayedItems.map(item => {
      const following = linkedTimeFollowing(item, qianshiProjection);
      const matter = following === null ? null : qianshiProjection.matters.find(row => row.matterId === item.qianshiRef.matterId);
      const deadline = linkedDeadline(item, matter, edits?.get(item.id), floorSequences);
      if (item.qianshiRef?.matterId && item.qianshiRef.originEventId) {
        qianshiReferences.push({ id: item.id, qianshiRef: { ...item.qianshiRef },
          ...(deadline.manual && !matter?.scheduleManuallyEdited && item.status === 'active' && following !== false
            ? { manualTime: deadline.due ? formatStoryTime(deadline.due) : null } : {}) });
      }
      const projectionIsCurrent = validTimeProjection(item, currentTime);
      const keywords = normalizeTimeKeywords(item.keywords) ?? normalizeTimeKeywords(item.tags);
      return {
        id: item.id, subjectEntityId: item.subjectEntityId, mergedInto: item.mergedInto ?? null, hasMergedMembers: Boolean(item.mergedItemIds?.length), mergeDescription: item.mergeDescription ?? null, retirementReason: item.retirementReason ?? null, observationKey: item.observationKey, status: item.status, person: names.get(item.subjectEntityId) ?? item.subjectName ?? '人物未提供', label: item.label, type: item.type,
        ...(item.status === 'active' && following === false ? { following: false } : {}),
        observation: item.observation, observationTime: effectiveTime(item.observationTime), occurrenceTime: effectiveTime(item.occurrenceTime),
        dueTime: deadline.conflict ? effectiveTime(item.dueTime) : deadline.due, periodDays: item.periodDays,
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
    statusKey = null;
    return trackedItems.length;
  }
  // A frozen turn may contain a pending matter without an in-budget reminder.
  function getQianshiTimeEdits(matterIds) {
    if (!enabled() || !matterIds?.length || !qianshiReferences?.length || !itemsKey || itemsKey !== sourceKey(getReachable())) return [];
    const selected = new Set(matterIds);
    return qianshiReferences.filter(row => Object.hasOwn(row, 'manualTime') && selected.has(row.qianshiRef.matterId))
      .map(row => ({ ...row.qianshiRef, time: row.manualTime }));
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
      canRetryTimeBody: !disabledReason && Boolean(failedPacket(last)),
      progress: active?.progress ?? null, canOrganize: !disabledReason, canEdit: !manualBlock({ memory, source, snapshotProvided: true, storedItems: true }), disabledReason, pendingDeletionCount });
  };
  const notify = () => { activity.notifyActivity(); const state = getState(); for (const listener of subscribers) try { listener(state); } catch { /* UI isolation */ } return state; };
  let previousClear = null, lastDirectory = null, tagSequence = 0;
  // A replacement view must never satisfy a normal send. Keep only one
  // exact foreground swipe, with the same epoch and source guards as replay.
  let lastSwipe=null;
  // Only transfer a completed following graph from receipt to full selection
  // in the same interception. Never transfer the selected time projection.
  function clearProjection(clearedBy) {
    const old = projectionCache;
    lastSwipe=null;
    projectionCache = null;
    previousClear = { clearedBy, cleared: Boolean(old), priorEpoch: old?.version,
      nextEpoch: old && store.readVersion?.(old.chatId), at: monotonic() };
  }
  function invalidate() {
    startingRewriteWindow = null;
    knownTimeStart = null;
    // Stopping or switching chats starts a new runtime epoch: do not join a
    // pending store read from the old chat/session, even when its UUID is reused.
    store?.invalidate?.();
    annualInput = null; checkedAutomaticInput = null; timeBodyCache = null; continuedBody = null;
    lastDirectory = null;
    clearProjection('reset');
    lastPublication = null;
    epoch += 1; active?.controller.abort(); startingController?.abort(); startingController = null; automatic = null; last = null; pendingDeletionCount = 0; pendingReceipt = null; statusKey = null; statusRead = null; trackedItems = null; stoppedItems = null; annualItems = null; qianshiReferences = null; itemsKey = null; coverage = null; clockContentChanged = false; historyAuthorization = null; onInvalidate(); notify();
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
    if (!bodyKey) return notify();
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
        rememberTimeStart(projected, stored.head);
        coverage = planTimeBody(projected, stored.batches, { start: stored.head?.bodyStart });
        clearProjection('refresh');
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
  async function performPrepareHistoryPlan({ failedOnly = false } = {}) {
    if (manualBlock()) throw new Error(manualBlock());
    const token = epoch, source = await bodySource(), stored = await store.read(identity().chatId);
    if (token !== epoch || source.root.chatId !== identity().chatId) throw new Error('当前聊天已变化。');
    const scope = { epoch: token, chatId: source.root.chatId, calendarKey: calendarKey(source.calendar), narrativeGeneration: source.root.narrativeGeneration };
    if (failedOnly) {
      const failed = failedPacket(stored.head?.lastRun);
      const onlyFloors = new Set(failed?.fragments.map(item => item.floorId));
      const retry = planTimeBody(source, stored.batches, { history: true, onlyFloors });
      const group = failed && retry.groups.find(rows => sameBodyAttempt(failed, rows));
      if (!group) return { ...scope, failedOnly, groups: [], apiCalls: 0 };
      return { ...scope, failedOnly, retryRevision: stored.revision, groups: [group], floorCount: onlyFloors.size,
        fromAssistantSeq: group[0].assistantSeq, toAssistantSeq: group.at(-1).assistantSeq, batchCount: 1, apiCalls: 1 };
    }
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
      ...scope };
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
  async function compileManualTimeChanges(changes, reachable, batchId, currentItems, batches) {
    const applied = [], failed = [], compiled = [], covered = new Set();
    let items = currentItems;
    for (const change of changes) {
      try {
        const edit = change.edit;
        const plan = edit
          ? await compileTimeEdits(mergeTimeEdits([edit], batches, currentItems), reachable, batchId, items)
          : await compileTimeCreate(change.fields, reachable, batchId, change.itemId, items);
        if (plan.changes.some(item => covered.has(item.id))) throw new Error('本批近期事项存在重叠影响，请重新核对。');
        const next = new Map(items.map(item => [item.id, item]));
        for (const item of plan.changes) { covered.add(item.id); next.set(item.id, item); }
        items = [...next.values()];
        compiled.push(plan);
        applied.push({ id: change.id, ...(edit ? {} : { createdItemId: change.itemId }) });
      } catch (error) { failed.push({ id: change.id, code:error?.code, message: publicErrorMessage(error) }); }
    }
    if (!compiled.length) return { applied, failed, batch: null };
    const first = compiled[0];
    const values = compiled.flatMap(plan => plan.changes);
    const mergeGroups = compiled.flatMap(plan => plan.mergeGroups ?? []);
    const batch = { ...first,
      signature: await timeFingerprint(['manual-many', values.map(item => [item.id, item.observationKey])]),
      dependencies: [...new Map(compiled.flatMap(plan => plan.dependencies).map(ref => [JSON.stringify(ref), ref])).values()],
      changes: values,
      ...(mergeGroups.length ? { mergeGroups } : {}),
    };
    return { applied, failed, batch };
  }

  async function saveItems(edits, createFields = null, expected = null, manualChanges = null) {
    const blocked = manualBlock({ storedItems: true }); if (blocked) throw new Error(blocked);
    if (!Array.isArray(edits) || !createFields && !edits.length && !manualChanges?.length || new Set(edits.map(edit => edit?.itemId)).size !== edits.length) throw new Error('请选择有效且不重复的时间事项。');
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
          throw Object.assign(new Error('近期事项已变化，请重新查找。'),{code:'QQJ_TIME_MANUAL_STALE'});
        }
        reachable = storedTimeSource(reachable, stored.batches);
        const currentItems = replayTimeBatches(stored.batches, reachable);
        const batchId = `v3-time-batch-${newUuid()}`;
        const planned = manualChanges ? await compileManualTimeChanges(manualChanges, reachable, batchId, currentItems, stored.batches) : null;
        if (planned && !planned.batch) { operation.manualResult = planned; return getState(); }
        const actualEdits = planned ? manualChanges.filter(change => change.edit && planned.applied.some(item => item.id === change.id)).map(change => change.edit) : edits;
        const mergedEdits = mergeTimeEdits(actualEdits, stored.batches, currentItems);
        const batch = planned?.batch ?? (createFields ? await compileTimeCreate(createFields,reachable,batchId,`time-${newUuid()}`,currentItems)
          : await compileTimeEdits(mergedEdits, reachable, batchId, currentItems));
        const root = await foundationStore.readRoot();
        if (manualChanges&&expected?.rootRevision!=null&&((root.revision!=null&&root.revision!==expected.rootRevision)||reachable.rootRevision!=null&&reachable.rootRevision!==expected.rootRevision)) {
          throw Object.assign(new Error('近期事项来源记忆已变化，请重新查找。'),{code:'QQJ_TIME_MANUAL_STALE'});
        }
        if (!valid() || root.data?.chatId !== operation.chatId || root.data?.narrativeGeneration !== reachable.root.narrativeGeneration) throw new Error('当前聊天记忆已变化，请刷新事项后重试。');
        if(createFields||planned?.applied.some(item=>item.createdItemId))stored=await ensureStart(reachable,stored,operation.controller.signal,{persist:!planned});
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
        if (!createFields && mergedEdits.length) await assertCurrentItems(stored, mergedEdits);
        if (!valid()) throw new Error('当前聊天已变化，本次编辑未应用。');
        assertCalendarUnchanged(calendarKey(reachable.calendar), storyCalendarProvider(operation.chatId));
        try { await store.putHead(operation.chatId, nextHead, stored.revision, operation.controller.signal); }
        catch (error) {
          if ([error?.status, error?.httpStatus].includes(409)) {
            if(manualChanges)throw Object.assign(new Error('近期事项已变化，请重新查找。'),{code:'QQJ_TIME_MANUAL_STALE'});
            if(attempt<3)continue;
          }
          throw error;
        }
        if(createFields)operation.createdItemId=batch.changes[0]?.id??null;
        if (planned) operation.manualResult = { applied: planned.applied, failed: planned.failed };
        clearProjection('edit');
        onInvalidate('manualTimeEdited');
        if (!valid()) return getState();
        cacheItems([...stored.batches, batch], reachable, null);
        last = lastRun ? { ...last, ...lastRun } : last;
        return getState();
      }
    })();
    try { await operation.promise; }
    finally { if (active === operation) active = null; notify(); }
    return operation.manualResult ? { applied: operation.manualResult.applied, failed: operation.manualResult.failed } : operation.createdItemId ? {...getState(),createdItemId:operation.createdItemId} : getState();
  }
  const editItems = edits => saveItems(edits);
  const createItem = (fields, expected = null) => saveItems([],fields,expected);
  const editItem = (itemId, fields, observationKey) => editItems([{ itemId, fields, observationKey }]);
  async function deleteItems(items = [], expected = null) {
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
      if(expected&&(expected.chatId!==operation.chatId||expected.revision!==stored.revision||expected.epoch!==epoch))throw new Error('近期事项已变化，请重新查找。');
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
      clearProjection('delete');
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
  async function ensureStart(source, stored, signal, {persist=true, producer}={}) {
    let start = stored.head?.bodyStart ?? timeBodyStart(source);
    const bound = resolveTimeStart(start, source) ?? await resolveReplacedTimeStart(start, source, hostAdapter.snapshot(), { sanitizerOptions: sanitizerOptions() });
    if (bound && !start.floorId && !start.awaitingFirst) start = { ...start, hostLocator: bound.hostLocator, rawFingerprint: bound.rawFingerprint, canonicalFingerprint: bound.canonicalFingerprint,
      ...(bound.floorId ? { floorId: bound.floorId, awaitingFirst: undefined } : {}) };
    else if (bound?.floorId && !start.floorId) start = { ...start, floorId: bound.floorId, awaitingFirst: undefined };
    if (JSON.stringify(start) !== JSON.stringify(stored.head?.bodyStart)) {
      const head = { schemaVersion: 1, chatId: source.root.chatId, batchIds: [], ...stored.head, bodyStart: start };
      if(!persist)return {...stored,head};
      const result = producer ? await saveHead(producer, head, stored.revision, async () => {
        const fresh = await bodySource();
        return current(producer) && fresh.root.narrativeGeneration === source.root.narrativeGeneration
          && fresh.bodyFloors.length === source.bodyFloors.length && fresh.bodyFloors.every((body, i) => {
            const old = source.bodyFloors[i];
            return old.floorId === body.floorId && old.rawFingerprint === body.rawFingerprint
              && old.canonicalFingerprint === body.canonicalFingerprint && old.timeSourceFingerprint === body.timeSourceFingerprint
              && old.userInputFingerprint === body.userInputFingerprint;
          });
      }) : await store.putHead(source.root.chatId, head, stored.revision, signal);
      return { ...stored, head, revision: result.revision };
    }
    return stored;
  }
  function assertCalendarUnchanged(key, calendar) {
    if (key !== calendarKey(calendar)) throw Object.assign(new Error('历法已变化。'), { code: 'QQJ_TIME_CALENDAR_CHANGED' });
  }
  // Run the existing producer after a foreground send. The wait is outside
  // the storage queue. A task already in flight must verify its witnesses again
  // on resumption; no matching shortcut is introduced on the consumer side.
  async function timeWrite(operation, write, verify) {
    if (!operation.manual && waitForRecall) {
      const signal = operation.controller.signal;
      for (;;) {
        const pending = waitForRecall(operation.chatId, signal);
        if (!pending) break;
        await pending;
        if (!current(operation)) throw new DOMException('Cancelled', 'AbortError');
        if (verify && !await verify()) throw Object.assign(new Error('时间来源已变化，本批未应用。'), { code: 'QQJ_TIME_SOURCE_CHANGED' });
      }
    }
    return write();
  }
  const saveHead = (operation, head, revision, verify, registration) =>
    timeWrite(operation, () => store.putHead(operation.chatId, head, revision, operation.controller.signal, registration), verify);

  async function validateBody(operation, source, fragments) {
    if (!current(operation)) return false;
    const root = await foundationStore.readRoot();
    if (!current(operation) || root.data?.chatId !== operation.chatId || root.data?.narrativeGeneration !== source.root.narrativeGeneration) return false;
    const latest = await bodySource();
    if (current(operation)) assertCalendarUnchanged(calendarKey(source.calendar), latest.calendar);
    return current(operation) && fragments.every(fragment => latest.bodyFloors.some(body => body.floorId === fragment.floorId
      && body.canonicalFingerprint === fragment.canonicalFingerprint && (!fragment.timeSourceFingerprint || body.timeSourceFingerprint === fragment.timeSourceFingerprint) && (body.userInputFingerprint ?? null) === (fragment.userInputFingerprint ?? null) && (!fragment.rawFingerprint || body.rawFingerprint === fragment.rawFingerprint) && body.content.length === fragment.totalCharacters));
  }
  // 时间任务还会查人物目录、跨批事项、状态和千事关联，不能只使用本批的截止楼。
  function timeScope(operation, source, witnesses, budget) {
    const scope = studioRequestScope(operation.host, operation.owner, source, budget);
    if (!scope || source.root.chatId !== scope.chatId) return null;
    const unresolved = new Set(witnesses.map(row => row.floorId));
    if (source.migrationDescriptor) {
      for (const floor of migrationPartition(source).frozenFloors) unresolved.delete(floor.id);
    }
    for (const body of source.bodyFloors) {
      if (!body.floorId) continue;
      const position = body.hostLocator?.messageIndex;
      // 手动确认的旧楼没有下一条 USER，沿用目录中的稳定语义，再核实现场的实际位置。
      const through = body.proofIndex ?? position;
      if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(through) || through < position) return null;
      scope.through = Math.max(scope.through, through);
      unresolved.delete(body.floorId);
    }
    return unresolved.size ? null : scope;
  }
  async function requestTimeModel(operation, source, witnesses, options) {
    operation.studioWait = timeScope(operation, source, witnesses, options.transportBudget);
    try { return await generateTimeTask(options); }
    finally { operation.studioWait = null; }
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
      const saved = await saveHead(operation, head, stored.revision, stillCurrent);
      clearProjection('cleanup'); onInvalidate(); operation.progress.completed += 1;
      last = { status: 'completed', items: itemCount(stored.batches, source), message: '已移除清空或失效来源对应的年度设定。' };
      return { ...stored, head, revision: saved.revision };
    }
    operation.phase = 'collecting'; operation.annualSetting = true; notify();
    const attempt = { contentFingerprint: annual.fingerprint, triggerFingerprint: annual.triggerFingerprint, status: 'running', pending: annual.pending };
    let head = { ...stored.head, settingAttempt: attempt };
    const attempted = await saveHead(operation, head, stored.revision, stillCurrent);
    if (!current(operation)) return stored;
    stored = { ...stored, head, revision: attempted.revision };
    let annualPhase = 'request';
    try {
      const transportBudget = { remaining: 1, used: 0 }; operation.requests += 1;
      const result = await requestTimeModel(operation, source, [], { systemPrompt: withBaseProcessingPrompt(ANNUAL_SETTING_SYSTEM_PROMPT, operation.processingPrompt), taskMessages: [{ role: 'user', content: JSON.stringify(annual.request) }],
        temperature: 0, includeCharacterCard: false, worldInfoSource: 'none', parseMode: 'semantic', transportBudget, transportRetries: 0, signal: operation.controller.signal });
      if (!await stillCurrent()) return stored;
      annualPhase = 'compile';
      const compiled = compileAnnualSettingResponse(result, { sources: annual.sources });
      if (!await stillCurrent()) return stored;
      const records = remove(head);
      for (const record of compiled.succeeded) records[record.sourceKey] = record;
      const status = compiled.errors.length || annual.pending ? 'partial' : 'completed';
      annualPhase = 'saving';
      head = { ...head, settingAnnualSources: records, settingAttempt: { ...attempt, status, pending: compiled.errors.length + annual.pending } };
      const saved = await saveHead(operation, head, stored.revision, stillCurrent);
      stored = { ...stored, head, revision: saved.revision }; operation.progress.completed += 1;
      last = { status, items: itemCount(stored.batches, source), annualSaved: compiled.succeeded.length,
        message: status === 'partial' ? `年度设定已保存 ${compiled.succeeded.length} 个来源，另有 ${compiled.errors.length + annual.pending} 个来源待后续新正文或手动补查。` : `年度设定已更新 ${compiled.succeeded.length} 个来源。`, requests: operation.requests, api: sanitizeTaskMetadata(result?.taskMetadata) };
      if (status === 'partial') operation.annualMessage = last.message;
      clearProjection('publish'); onInvalidate(); notify(); return stored;
    } catch (error) {
      if (await stillCurrent()) {
        head = { ...head, settingAttempt: { ...attempt, status: 'failed' } };
        try { const saved = await saveHead(operation, head, stored.revision, stillCurrent); stored = { ...stored, head, revision: saved.revision }; } catch { /* UI still reports the failed attempt. */ }
        operation.annualFailure = failureDiagnostic(error, annualPhase);
        last = { status: 'failed', annualFailure: operation.annualFailure, items: itemCount(stored.batches, source), message: '年度设定补读失败；本次不会自动连发，下次新正文或手动补查可重试。', persisted: true };
        operation.annualMessage = last.message;
        notify();
      }
      return stored;
    } finally { operation.annualSetting = false; }
  }
  // This single scheduling witness is only for the read-only queue wait.
  // Never use it to plan, validate or publish a batch instead of reading storage.
  function rememberTimeStart(source, head) {
    const version = ttDaily() && head?.bodyStart ? store.readVersion?.(source.root.chatId) : null;
    knownTimeStart = version == null ? null : { version, chatId: source.root.chatId,
      generation: source.root.narrativeGeneration, start: head.bodyStart };
  }
  const startsOnOldBody = (source, start) => {
    if (!start || start.awaitingFirst) return false;
    const body = resolveTimeStart(start, source);
    return Boolean(body?.floorId && body.stable);
  };
  // A time batch may overlap a new reply only behind a proven next-user
  // boundary. Capture the boundary once, never traverse the chat on a probe.
  const selectedPage = row => row.swipes?.[row.swipe_id ?? 0];
  function automaticRewriteWindow(source) {
    if (!ttDaily() || historyAuthorization || !Array.isArray(source?.liveFloors) || !Array.isArray(source.bodyFloors)) return null;
    const floor = source.liveFloors?.at(-1), proof = floor?.stability?.proof;
    const userIndex = proof?.messageIndex;
    if (!floor?.id || floor.stability?.stabilizedBy !== 'nextUser' || proof?.kind !== 'nextUser' || !proof.fingerprint
      || !Number.isSafeInteger(userIndex) || userIndex < 1 || floor.hostLocator?.messageIndex !== userIndex - 1
      || studioInputBoundary(source.liveFloors) !== userIndex) return null;
    const body = source.bodyFloors.findLast(row => row.floorId);
    if (body?.floorId !== floor.id || !body.stable || body.hostLocator?.messageIndex !== userIndex - 1
      || source.bodyFloors.some(row => row.floorId && !(row.hostLocator?.messageIndex < userIndex))) return null;
    const { chat, chatId: hostChatId } = hostAdapter.snapshot();
    const user = chat?.[userIndex], prior = chat?.[userIndex - 1];
    const index = userIndex + 1;
    if (!hostChatId || !source.root?.chatId || !source.root.narrativeGeneration
      || !Array.isArray(chat) || chat.length < index || chat.length > index + 1
      || user?.is_user !== true || user.is_system || !selectedUserInput(chat, userIndex) || prior?.is_user !== false
      || selectAssistantMessage(prior)?.rawContent !== body.rawContent) return null;
    return { hostChatId, chat, chatId: source.root.chatId, generation: source.root.narrativeGeneration,
      index, floorId: floor.id, proof: proof.fingerprint,
      user, userText: user.mes, userPage: user.swipe_id, userSelection: selectedPage(user),
      prior, priorText: prior.mes, priorPage: prior.swipe_id, priorSelection: selectedPage(prior),
      message: chat[index] };
  }
  function getStudioRewriteWindow({ chat, messageId, message }, host) {
    const scope = active ? active.rewriteWindow : startingController && startingRewriteWindow;
    if (!scope || !ttDaily() || historyAuthorization || !enabled()
      || (active ? !current(active) : startingController.signal.aborted)
      || (scope.queueVersion != null && scope.queueVersion !== store.readVersion?.(scope.chatId))
      || chat !== scope.chat || host.chat !== chat || messageId !== scope.index || chat.length !== messageId + 1
      || chat[messageId] !== message || (scope.message && scope.message !== message)
      || message.is_user !== false || message.is_system || message.is_hidden || message.hidden
      || (message.swipe_id ?? 0) !== 0 || message.tt_swipe_cold
      || (message.swipes != null && (!Array.isArray(message.swipes) || message.swipes.length > 1))
      || (message.swipe_info != null && (!Array.isArray(message.swipe_info) || message.swipe_info.length > 1))) return null;
    for (const row of [message, message.swipe_info?.[0], message.swipes?.[0]]) {
      if (row?.extra?.qianqianjie_floor != null || row?.extra?.qianqianjie_migration_alias != null) return null;
    }
    const owner = identity(), live = getReachable(), floor = live?.floors?.at(-1);
    if (owner?.chatId !== scope.chatId || owner.hostChatId !== scope.hostChatId
      || host.chatId !== scope.hostChatId || host.context?.chatMetadata?.qianqianjie?.chatId !== scope.chatId
      || live?.root?.chatId !== scope.chatId || live.root.narrativeGeneration !== scope.generation
      || floor?.id !== scope.floorId || floor.hostLocator?.messageIndex !== messageId - 2
      || floor.stability?.status !== 'stable' || floor.stability.stabilizedBy !== 'nextUser'
      || floor.stability.proof?.kind !== 'nextUser' || floor.stability.proof.messageIndex !== messageId - 1
      || floor.stability.proof.fingerprint !== scope.proof
      || chat[messageId - 1] !== scope.user || scope.user.is_user !== true || scope.user.is_system || scope.user.mes !== scope.userText
      || scope.user.swipe_id !== scope.userPage || selectedPage(scope.user) !== scope.userSelection
      || chat[messageId - 2] !== scope.prior || scope.prior.is_user !== false || scope.prior.is_system
      || scope.prior.mes !== scope.priorText || scope.prior.swipe_id !== scope.priorPage || selectedPage(scope.prior) !== scope.priorSelection) return null;
    scope.message ??= message;
    return { budget: active?.rewriteBudget };
  }
  async function runPlan(plan, manual = false, rewriteWindow = null) {
    if (active || !enabled()) return getState();
    const operation = { epoch, chatId: plan.chatId, controller: new AbortController(), phase: 'preparing', promise: null, manual, rewriteWindow,
      processingPrompt: typeof processingPrompt === 'function' ? processingPrompt() : processingPrompt,
      requests: 0, progress: { completed: 0, total: plan.groups.length + Number(Boolean(plan.currentReview && plan.groups.at(-1)?.length)) + Number(Boolean(plan.annualSetting?.shouldRequest || plan.annualSetting?.removed?.length)) } };
    active = operation; notify();
    operation.promise = (async () => {
      try {
        operation.host = hostAdapter.snapshot();
        operation.owner = identity();
        let source = await bodySource();
        if (operation.rewriteWindow) {
          const fresh = automaticRewriteWindow(source);
          if (!fresh || fresh.floorId !== operation.rewriteWindow.floorId || fresh.index !== operation.rewriteWindow.index
            || fresh.proof !== operation.rewriteWindow.proof) operation.rewriteWindow = null;
        }
        let stored = await store.read(operation.chatId);
        if (!current(operation) || source.root.narrativeGeneration !== plan.narrativeGeneration) return;
        if (operation.rewriteWindow && (!stored.head?.bodyStart?.floorId || !resolveTimeStart(stored.head.bodyStart, source))) operation.rewriteWindow = null;
        if (plan.failedOnly && (plan.retryRevision !== stored.revision || plan.groups.length !== 1
          || !sameBodyAttempt(failedPacket(stored.head?.lastRun), plan.groups[0]))) return;
        assertCalendarUnchanged(plan.calendarKey, source.calendar);
        if (!plan.failedOnly) {
          stored = await ensureStart(source, stored, operation.controller.signal, {producer:operation});
          stored = await runAnnualSetting(operation, source, stored, plan);
        }
        if (!current(operation)) return;
        if (plan.annualSetting?.ready) { const freshAnnual = await annualSnapshot(); cacheItems(stored.batches, source, currentAnnualRecords(stored.head, freshAnnual)); coverage = planTimeBody(source, stored.batches, { start: stored.head.bodyStart }); }
        const groups = [...plan.groups];
        const roundFailures = [];
        if (plan.currentReview && groups.at(-1)?.length) groups.push([]);
        for (const planned of groups) {
          operation.attemptedHead = null;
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
            const saved = await saveHead(operation, failedHead, stored.revision);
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
          const writer = plan.failedOnly ? 'retry' : currentReview ? 'review' : manual ? 'supplement' : 'background';
          const priorFailure = ['partial','failed'].includes(stored.head.lastRun?.status);
          const sameAttempt = typeof stored.head.lastAttemptSignature==='string'
            ? prepared.signature===stored.head.lastAttemptSignature : undefined;
          const latestSourceBody = source.bodyFloors.filter(body => body.floorId).at(-1);
          const run = { ...(manual && { manual: true }), ...(currentReview ? { currentReview: { pending: true, omitted: prepared.omitted } } : {}), status: 'running', cutoffFloorId: prepared.cutoffFloorId, cutoffAssistantSeq: prepared.cutoffAssistantSeq,
            sourceScope: latestSourceBody ? { floorId: latestSourceBody.floorId, assistantSeq: latestSourceBody.assistantSeq } : null,
            items: itemCount(stored.batches, source) };
          const reviewAttempt = currentReview ? { authorization: plan.reviewAuthorization, scopeKey: await reviewScopeKey(source, plan.currentWitness), signature: prepared.signature, cutoffFloorId: prepared.cutoffFloorId, cutoffAssistantSeq: prepared.cutoffAssistantSeq, status: 'running' } : null;
          const head = { ...stored.head, ...(reviewAttempt ? { currentReviewAttempt: reviewAttempt } : {}), lastAttemptSignature: prepared.signature, lastAttemptTime: prepared.request.currentTime, lastRun: run };
          operation.failurePhase = 'saving';
          const attempted = await saveHead(operation, head, stored.revision,
            () => validateBody(operation, source, preparedWitnesses),
            writer==='background' && !priorFailure && !stored.head.pendingDeletionRecords?.length);
          if (!current(operation)) return;
          stored = { ...stored, head, revision: attempted.revision };
          operation.attemptedHead = { data: head, revision: attempted.revision, generationId: attempted.generationId };
          operation.phase = prepared.request.trackedItems.length ? 'projecting' : 'collecting'; notify();
          const transportBudget = { remaining: 1, used: 0 };
          if (operation.rewriteWindow) operation.rewriteBudget = transportBudget;
          operation.requests += 1;
          let result, batch;
          operation.failurePhase = 'request';
          try {
            result = await requestTimeModel(operation, source, [...preparedWitnesses, ...(prepared.futureContextRefs ?? [])], { systemPrompt: withBaseProcessingPrompt(prepared.systemPrompt, operation.processingPrompt), taskMessages: [{ role: 'user', content: serializeTimeRequest(prepared.request) }],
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
            const saved = await saveHead(operation, failedHead, stored.revision);
            stored = { ...stored, head: failedHead, revision: saved.revision };
            roundFailures.push({ currentReview, message, failure, ...(currentReview ? { cutoffAssistantSeq: prepared.cutoffAssistantSeq } : bodyAttempt(fragments, prepared)) });
            operation.attemptedHead = null;
            operation.progress.completed += 1; statusKey = null;
            last = { ...failedRun, requests: operation.requests, persisted: true }; notify();
            continue;
          }
          batch.id = `v3-time-batch-${newUuid()}`;
          const submitWitnesses = liveBodyWitnesses(source, [...(batch.dependencies ?? []), ...(prepared.futureContextRefs ?? [])], witnesses);
          operation.failurePhase = 'sourceValidation';
          if (!await validateBody(operation, source, submitWitnesses)) throw Object.assign(new Error('正文来源已变化，本批未应用。'), { code: 'QQJ_TIME_SOURCE_CHANGED' });
          operation.failurePhase = 'saving';
          await timeWrite(operation, () => store.putBatch(operation.chatId, batch, operation.controller.signal),
            () => validateBody(operation, source, submitWitnesses));
          operation.failurePhase = 'sourceValidation';
          if (!await validateBody(operation, source, submitWitnesses)) throw Object.assign(new Error('正文来源已变化，本批未应用。'), { code: 'QQJ_TIME_SOURCE_CHANGED' });
          const completed = { ...run, status: batch.status === 'partial' ? 'partial' : batch.changes.length ? 'completed' : 'empty',
            ...(batch.itemErrors?.length ? { itemErrors: batch.itemErrors, message: `已保存 ${batch.changes.length} 项；${batch.itemErrors.map(item => `第${item.index}项：${item.reason}`).join('；')} 失败项可在后续新正文或手动补查时再试。` } : {}), items: itemCount([...stored.batches, batch], source),
            ...(!fragments.length && batch.status !== 'partial' ? { initialProjectionCheckedSignature: prepared.signature } : {}) };
          if (batch.currentReview) { completed.currentReview = batch.currentReview; completed.message = `当前评估：估计 ${batch.currentReview.updated} 项，依据不足 ${batch.currentReview.insufficient} 项，短期事项退出 ${batch.currentReview.retired ?? 0} 项，归并退出 ${batch.currentReview.merged ?? 0} 项，未纳入 ${batch.currentReview.omitted} 项。${completed.message ?? ''}`; }
          const nextHead = { ...head, ...(reviewAttempt ? { currentReviewAttempt: { ...reviewAttempt, status: completed.status } } : {}), batchIds: [...head.batchIds, batch.id], lastRun: completed };
          operation.failurePhase = 'saving';
          operation.publishingHead = { data: nextHead, revision: stored.revision + 1 };
          const saved = await saveHead(operation, nextHead, stored.revision,
            () => validateBody(operation, source, submitWitnesses));
          operation.publishingHead = null;
          operation.attemptedHead = null;
          if (!current(operation)) return;
          stored = { head: nextHead, revision: saved.revision, batches: [...stored.batches, batch] };
          lastPublication = {chatId:operation.chatId,id:batch.id,revision:saved.revision,writer,priorFailure,sameAttempt};
          rememberTimeStart(source, nextHead);
          operation.progress.completed += 1;
          if (batch.status === 'partial') roundFailures.push({ currentReview, failure: failureDiagnostic(null, 'compilePartial'), message: completed.message ?? '本批有未完成事项，可手动补查。', ...(currentReview ? { cutoffAssistantSeq: prepared.cutoffAssistantSeq } : bodyAttempt(fragments, prepared)) });
          const freshAnnual = await annualSnapshot();
          if (!current(operation)) return;
          cacheItems(stored.batches, source, currentAnnualRecords(stored.head, freshAnnual)); coverage = planTimeBody(source, stored.batches, { start: stored.head.bodyStart });
          const visibleCompleted = operation.annualMessage ? { ...completed, ...(operation.annualFailure ? { annualFailure: operation.annualFailure } : {}), status: 'partial', message: [completed.message, operation.annualMessage].filter(Boolean).join(' ') } : completed;
          last = { ...visibleCompleted, requests: operation.requests, api: sanitizeTaskMetadata(result?.taskMetadata) };
          clearProjection('publish'); onInvalidate(); notify();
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
          const saved = await saveHead(operation, nextHead, stored.revision);
          operation.publishingHead = null;
          stored = { ...stored, head: nextHead, revision: saved.revision };
          last = { ...aggregate, ...(operation.annualFailure ? { annualFailure: operation.annualFailure } : {}), requests: operation.requests, persisted: true }; statusKey = null; notify();
        }
        if (historyAuthorization?.chatId === operation.chatId) {
          const remaining = planTimeBody({ ...source, bodyFloors: source.bodyFloors.filter(body => body.assistantSeq <= historyAuthorization.through) }, stored.batches, { history: true });
          if (!remaining.groups.length && !source.bodyFloors.some(body => body.assistantSeq <= historyAuthorization.through && !body.floorId)) historyAuthorization = null;
        }
      } catch (error) {
        // A stale confirmation is not a new attempt. Preserve the saved failure
        // and never write an error over a newer head during retry preparation.
        if (plan.failedOnly && !operation.requests) {
          if (!current(operation) || ['QQJ_TIME_SOURCE_CHANGED', 'QQJ_TIME_CALENDAR_CHANGED'].includes(error?.code)) return;
          throw error;
        }
        if (current(operation)) {
          const message = error?.code === 'QQJ_TIME_INVALID' && error.itemErrors?.length ? `${error.itemErrors.map(item => `第${item.index}项：${item.reason}`).join('；')} 本批未保存，可手动补查。` : publicErrorMessage({ code: error?.code, name: error?.name, status: error?.status }, { fallback: '本批时间正文处理失败；成功批次已保留，可补查剩余正文。' });
          const failure = failureDiagnostic(error, operation.failurePhase ?? 'unknown');
          last = { status: 'failed', message, failure, persisted: false, ...(operation.currentReview ? { currentReview: { failed: true } } : {}) }; statusKey = null;
          try {
            // A rejected start write owns no directory. Report it locally and
            // leave the previous (or concurrent) result untouched.
            const attempt = operation.attemptedHead, published = operation.publishingHead;
            const directoryOnly = typeof store.readFailureHead === 'function';
            const latest = !attempt && !published ? null : directoryOnly
              ? await store.readFailureHead(operation.chatId, operation.controller.signal)
              : await store.read(operation.chatId);
            if (current(operation) && latest?.head && (!attempt || !directoryOnly || attempt.generationId === latest.generationId)) {
              if (published?.revision === latest.revision && stableJson(published.data) === stableJson(latest.head)) {
                last = { ...latest.head.lastRun, requests: operation.requests, persisted: true };
                clearProjection('publish'); onInvalidate();
              } else if (attempt && attempt.revision === latest.revision && stableJson(attempt.data) === stableJson(latest.head)) {
                await saveHead(operation, { ...latest.head, ...(latest.head.currentReviewAttempt?.status === 'running' ? { currentReviewAttempt: { ...latest.head.currentReviewAttempt, status: 'failed' } } : {}), lastRun: { ...latest.head.lastRun, status: 'failed', message, failure } }, latest.revision);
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
    if (active || automatic) {
      // 资料通知不能覆盖已排队的正文检查。
      if (!receipt?.annualOnly || !pendingReceipt || pendingReceipt.chatId !== receipt.chatId) pendingReceipt = receipt;
      return active ? Promise.resolve(getState()) : automatic;
    }
    const pending = runAutomatic(receipt); automatic = pending;
    return pending.finally(() => { if (automatic === pending) { automatic = null; const next = pendingReceipt; pendingReceipt = null; if (next && enabled()) void runBatch(next); } });
  }
  async function runAutomatic(receipt) {
    if (!enabled() || active || receipt?.chatId !== identity().chatId) return getState();
    const token = epoch;
    if (receipt.annualOnly && checkedAutomaticInput?.chatId === receipt.chatId && checkedAutomaticInput.bodyKey === sourceKey(getReachable())) {
      const checked = checkedAutomaticInput;
      const annual = await optionalAnnualSnapshot();
      if (epoch !== token || !enabled() || active || identity().chatId !== receipt.chatId) return getState();
      if (checked.bodyKey === sourceKey(getReachable()) && checked.ready === annual.ready && checked.fingerprint === annual.fingerprint) return getState();
    }
    const controller = new AbortController(); startingController = controller; startingRewriteWindow = null; activity.notifyActivity();
    try {
      // Coalesce notifications using the existing automatic/pendingReceipt slot.
      // Reacquire the current chat only after the interceptor releases it.
      for (;;) {
        const pending = waitForRecall?.(receipt.chatId, controller.signal);
        if (!pending) break;
        await pending;
        if (token !== epoch || controller.signal.aborted || !enabled() || active
          || receipt.chatId !== identity().chatId) return getState();
      }
      const reachable = getReachable(), extractingFloorId = getMemoryActivityState()?.activeExtraction?.floorId;
      if (extractingFloorId && reachable?.floors?.at(-1)?.id === extractingFloorId
        && !reachable.floorMemories.some(memory => (memory.sourceFloorIds ?? [memory.floorId]).includes(extractingFloorId))) {
        // Reuse only a summary already running for this floor, so new identities and its date fallback arrive before the one time request.
        summaryWaitController = controller;
        try { await waitForCurrentSummary(extractingFloorId, { signal: controller.signal }); }
        finally { if (summaryWaitController === controller) summaryWaitController = null; }
      }
      if (token !== epoch || controller.signal.aborted || !enabled()) return getState();
      const bodyKey = sourceKey(getReachable());
      let source = await bodySource();
      if (token !== epoch || controller.signal.aborted || startingController !== controller) return getState();
      let candidateWindow = !receipt.annualOnly && automaticRewriteWindow(source);
      // If the draft arrived before the read, require a previously verified
      // start which now resolves to a stable body in this same chat and epoch.
      if (candidateWindow && source.bodyFloors.at(-1)?.floorId) startingRewriteWindow = candidateWindow;
      else if (candidateWindow && knownTimeStart?.chatId === candidateWindow.chatId
        && knownTimeStart.generation === candidateWindow.generation
        && knownTimeStart.version === store.readVersion?.(candidateWindow.chatId)
        && startsOnOldBody(source, knownTimeStart.start)) {
        startingRewriteWindow = { ...candidateWindow, queueVersion: knownTimeStart.version };
      }
      let stored = await store.read(identity().chatId);
      if (token !== epoch || !enabled() || source.root.chatId !== identity().chatId) return getState();
      if (startingRewriteWindow?.queueVersion != null) {
        startingRewriteWindow = null;
        if (startsOnOldBody(source, stored.head?.bodyStart)) startingRewriteWindow = candidateWindow;
        else {
          // A replaced/missing directory can require a first-use marker on the
          // draft itself. Reacquire that body after revoking the exception.
          candidateWindow = null;
          source = await bodySource();
          if (token !== epoch || controller.signal.aborted || startingController !== controller
            || source.root.chatId !== receipt.chatId) return getState();
        }
      }
      const producer = { epoch:token, chatId:receipt.chatId, controller };
      stored = await ensureStart(source, stored, controller.signal, {producer});
      if (token !== epoch || controller.signal.aborted || startingController !== controller) return getState();
      rememberTimeStart(source, stored.head);
      startingRewriteWindow = candidateWindow && stored.head?.bodyStart?.floorId
        && resolveTimeStart(stored.head.bodyStart, source) ? candidateWindow : null;
      if (manualBlock()) return refreshStatus();
      const history = historyAuthorization?.chatId === identity().chatId;
      const lastRun = stored.head?.lastRun;
      const boundBodies = source.bodyFloors.filter(body => body.floorId);
      const latestSourceBody = boundBodies.at(-1);
      const attemptedBody = lastRun?.cutoffFloorId
        ? boundBodies.find(body => body.floorId === lastRun.cutoffFloorId)
        : boundBodies.find(body => body.assistantSeq === lastRun?.cutoffAssistantSeq);
      const priorScope = lastRun?.sourceScope;
      if (!history && lastRun?.status === 'partial' && latestSourceBody) {
        if (!priorScope && !lastRun.cutoffFloorId && !attemptedBody) {
          // Legacy partial operations without a body cutoff still suppress same-session retries.
          const head = { ...stored.head, lastRun: { ...lastRun, sourceScope: { floorId: latestSourceBody.floorId, assistantSeq: latestSourceBody.assistantSeq } } };
          await saveHead(producer, head, stored.revision, () => bodyKey && sourceKey(getReachable()) === bodyKey);
          return refreshStatus({ force: true });
        }
        if ((priorScope?.floorId ?? attemptedBody?.floorId) === latestSourceBody.floorId) return refreshStatus();
      }
      const detachedAttempt = Boolean(lastRun?.cutoffFloorId && !attemptedBody);
      const storedStart = stored.head.bodyStart;
      const detachedStart = Boolean(storedStart?.floorId && !resolveTimeStart(storedStart, source));
      let continued = null;
      if (!history && (detachedAttempt || detachedStart) && continuedBody?.chatId === source.root.chatId) {
        const { hostChatId, assistantIndex, selected, user } = continuedBody;
        const host = hostAdapter.snapshot();
        if (host.chatId === hostChatId
          && JSON.stringify(selectAssistantMessage(host.chat?.[assistantIndex])) === JSON.stringify(selected)
          && JSON.stringify(selectedUserInput(host.chat, assistantIndex + 1)) === JSON.stringify(user)) {
          continued = boundBodies.find(body => body.hostLocator.messageIndex === assistantIndex && body.stable);
        }
      }
      // A missing floor ID is not a read of its replacement. Only a new live continuation
      // can cross a detached boundary; historical gaps remain available to manual checks.
      const start = detachedStart && (continued || attemptedBody)
        ? timeBodyStart({ bodyFloors: [continued ?? attemptedBody] }) : storedStart;
      const plan = planTimeBody(source, stored.batches, { start, history });
      if (history) plan.groups = plan.groups.map(group => group.filter(row => row.assistantSeq <= historyAuthorization.through)).filter(group => group.length);
      else {
        const validBatches = evaluateTimeBatches(stored.batches, source).validBatches;
        const modelCutoff = validBatches.reduce((highest, batch) => !batch.manualEdit
          && (batch.currentReview || batch.sourceKeys?.length || batch.bodyReads?.length)
          ? Math.max(highest, batch.cutoffAssistantSeq ?? 0) : highest, 0);
        const attemptedCutoff = attemptedBody?.assistantSeq ?? (lastRun?.cutoffFloorId ? 0 : lastRun?.cutoffAssistantSeq ?? 0);
        const highWater = Math.max(modelCutoff, attemptedCutoff);
        const failed = lastRun?.manual ? null : failedPacket(lastRun);
        plan.groups = plan.groups.map(group => {
          const next = group.filter(row => row.assistantSeq > highWater
            && (!detachedAttempt || row.floorId === continued?.floorId));
          // Only carry one whole, unchanged predecessor inside an already budgeted
          // new-floor request. A second failure spans two floors and cannot loop.
          if (failed?.fragments.length === 1 && !detachedAttempt && !detachedStart
            && attemptedBody?.assistantSeq === highWater && failed.cutoffAssistantSeq === highWater
            && priorScope?.floorId === attemptedBody.floorId && next.length === 1 && next[0].assistantSeq === highWater + 1
            && next[0].from === 0 && next[0].to === next[0].totalCharacters) {
            const prev = group[group.indexOf(next[0]) - 1];
            if (prev?.from === 0 && prev.to === prev.totalCharacters && prev.floorId === attemptedBody.floorId
              && sameBodyAttempt(failed, [prev])) return [prev, ...next];
          }
          return next;
        }).filter(group => group.length);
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
      if (token === epoch && bodyKey && bodyKey === sourceKey(getReachable())) checkedAutomaticInput = { chatId: receipt.chatId, bodyKey,
        ready: settingSnapshot.ready, fingerprint: settingSnapshot.fingerprint };
      const triggerBody = source.bodyFloors.filter(body => body.floorId).at(-1);
      const triggerFingerprint = await timeFingerprint([source.root.narrativeGeneration, triggerBody?.floorId ?? null]);
      const annualSetting = await prepareAnnualSetting(settingSnapshot, stored.head, triggerFingerprint, false);
      if (plan.groups.length || currentReview || annualSetting.shouldRequest || annualSetting.removed?.length) {
        clearAutomaticFailure();
        return runPlan({ ...plan, calendarKey: calendarKey(source.calendar), groups: plan.groups.length ? plan.groups : currentReview ? [[]] : [], currentWitness,
          currentReview, reviewAuthorization: historyAuthorization?.reviewAuthorization, annualSetting: { ...annualSetting, fingerprint: settingSnapshot.fingerprint, triggerFingerprint }, chatId: source.root.chatId, narrativeGeneration: source.root.narrativeGeneration }, false,
          !history && !currentReview && plan.groups.length && !annualSetting.shouldRequest && !annualSetting.removed?.length ? startingRewriteWindow : null);
      }
      if (token !== epoch || controller.signal.aborted || identity().chatId !== receipt.chatId) return getState();
      if (bodyKey && sourceKey(getReachable()) !== bodyKey) return refreshStatus();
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
        const automaticError = failureDiagnostic(error, 'preparing');
        last = ['failed', 'partial'].includes(last?.status)
          ? { ...last, automaticError, automaticFailure: true, automaticFailureMessage: '本次自动时间推演也未能完成。' }
          : { status: 'failed', automaticError, automaticFailure: true, reason: 'automatic', message: failureMessage };
        notify();
      }
      return getState();
    } finally {
      if (startingController === controller) { startingController = null; startingRewriteWindow = null; }
      activity.notifyActivity();
    }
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
  // Hold only local revision/identity data for the synchronous check. No
  // backend read, extra chat traversal or serialized proof at injection time.
  function timeProof(chatId, token, version, directory, tags, root, settings) {
    return start => {
      const current = store.readVersion ? store.readVersion(chatId) : 0;
      const live = getReachable();
      const reason = token !== epoch ? 'invalidated' : current === null ? 'unreadable'
        : version !== current ? 'versionChanged' : !enabled() ? 'disabled'
        : identity().chatId !== chatId ? 'identityChanged'
        : !rootMatches(root, live) ? 'rootChanged'
        : settings !== clockSettingsKey() ? 'calendarChanged'
        : directory !== lastDirectory ? 'conflictingHead' : 'ready';
      return { ...tags, liveRootRevision: live?.rootRevision, readEpoch: current, readable: current !== null, matched: reason === 'ready',
        reason, entry: Boolean(projectionCache), atMs: Math.round(monotonic() - start) };
    };
  }
  function rootMatches(root, live) {
    return root.chatId === live?.root?.chatId && root.generation === live?.root?.narrativeGeneration
      && root.head === live?.root?.headCheckpointId && root.revision === live?.rootRevision;
  }
  // Receipt validation has no projection, time-body traversal or following graph.
  async function verifyTurn(source, turn, check) {
    const live=getReachable(), chatId=source.chatId, settings=clockSettingsKey();
    const root={chatId,generation:source.narrativeGeneration,head:source.headCheckpointId,revision:source.rootRevision};
    const version=store.readVersion(chatId), token=epoch, directory=lastDirectory;
    const tags={rootRevision:root.revision};
    let inspect=timeProof(chatId,token,version,directory,tags,root,settings);
    if(!settings || !rootMatches(root,live) || !inspect(check.started).matched)return null;
    const annual=await optionalAnnualSnapshot(), host=hostAdapter.snapshot();
    const input=()=>Array.isArray(turn.saved?.messages) && turn.saved.messages.length<=512
      ? JSON.stringify(turn.saved.messages.map(i=>timeMessageKey(host.chat[i]))) : null;
    const key=input();
    check.step('read');
    let result;
    const sameTurn=lastSwipe?.saved && lastSwipe.saved===JSON.stringify(turn.saved) && lastSwipe.key===key
      && lastSwipe.context===turn.context && lastSwipe.limit===turn.limit && lastSwipe.annual===annual.fingerprint;
    if(sameTurn && lastSwipe.inspect(check.started).matched){
      result=lastSwipe.result;check.hit();check.swipeCheck('cached');
    }else{
      const previous=sameTurn && directory?.chatId===chatId && directory.version===version
        && lastSwipe.result.ids===directory.ids ? lastSwipe.result : null;
      result=await checkTurn(store,chatId,turn,host,settings,annual.fingerprint,check,previous);
      if(!result)return null;
      check.swipeCheck(result.why);
    }
    tags.headRevision=result.revision;
    if(check.cancelled() || key!==input() || !inspect(check.started).matched)return null;
    if(directory?.chatId===chatId && directory.version===version && directory.revision>=result.revision){
      if(directory.revision!==result.revision || directory.ids.length!==result.ids.length ||
        (directory.ids!==result.ids && result.ids.some((id,i)=>directory.ids[i]!==id)))return null;
      result.ids=directory.ids;
    }else{
      lastDirectory={chatId,version,revision:result.revision,ids:result.ids};
      inspect=timeProof(chatId,token,version,lastDirectory,tags,root,settings);
    }
    check.swipe(result.matched);
    check.point('verified',{...inspect(check.started),replayed:false});
    check.exit('ready');
    const value = { turnMatched: result.matched, reviewManual: result.reviewManual };
    const atCommit=start=>{
      const proof=inspect(start);
      return proof.matched && key!==input() ? {...proof,matched:false,reason:'sourceChanged'} : proof;
    };
    bindTimeProof(value,atCommit,result.revision,()=>{lastSwipe=null;});
    if(result.matched)lastSwipe={saved:JSON.stringify(turn.saved),key,inspect,result,context:turn.context,limit:turn.limit,annual:annual.fingerprint};
    return value;
  }
  async function recallProjection(source, { readOnly = false, timeCheck, onTimeExit, turn, beforeMessage = null } = {}) {
    const leave = reason => { timeCheck?.exit?.(reason); onTimeExit?.(reason); return null; };
    if (timeCheck?.cancelled()) return leave('cancelled');
    if (!enabled()) return leave('disabled');
    if (source?.status !== 'ready') return leave('missingSource');
    if (identity().chatId !== source.chatId) return leave('identityChanged');
    if (turn && !readOnly && timeCheck?.phase==='receipt') return verifyTurn(source,turn,timeCheck);
    const live = getReachable();
    const root = { chatId: live?.root?.chatId, generation: live?.root?.narrativeGeneration,
      head: live?.root?.headCheckpointId, revision: live?.rootRevision };
    const token = epoch, witness = {}, bodyKey = sourceKey(live, witness);
    if (!bodyKey || timeCheck?.cancelled()) return leave(bodyKey ? 'cancelled' : 'missingSource');
    timeCheck?.step('annual');
    const annual = await optionalAnnualSnapshot();
    if (timeCheck?.cancelled()) return null;
    // Compare the whole body witness separately. Escaping it a second time in
    // the metadata key duplicates the entire chat even on a projection hit.
    // These settings apply to recall. The shared source key is also queried
    // by manual edits and annual notifications that do not process a body.
    const settings = clockSettingsKey();
    if (!settings) return leave('sourceChanged');
    const key = JSON.stringify([source.chatId, source.headCheckpointId, source.rootRevision, storyIdentityKey(source.identityProjection), annual.ready, annual.fingerprint, settings, beforeMessage]);
    if (timeCheck?.cancelled()) return null;
    const currentVersion = () => store.readVersion ? store.readVersion(source.chatId) : 0;
    let version = currentVersion();
    const prior = projectionCache;
    const sameBody = prior?.bodyKey === bodyKey, sameContext = prior?.key === key
      && (!prior.scopedMaterial || scopedSourceKey(source) === prior.scopedMaterial);
    const sameVersion = version != null && prior?.version === version;
    const tags = { rootRevision: source.rootRevision,
      sourceTag: sameBody ? prior.tags.sourceTag : ++tagSequence,
      contextTag: sameContext ? prior.tags.contextTag : ++tagSequence };
    const state = () => {
      const current = currentVersion();
      return { ...tags, liveRootRevision: getReachable()?.rootRevision,
        entry: Boolean(projectionCache), readEpoch: current, readable: current !== null };
    };
    const sameRoot = prior && source.rootRevision === prior.tags.rootRevision && source.headCheckpointId === prior.head
      && rootMatches(prior.root, live);
    const hit = Boolean(sameVersion && sameContext && sameBody && sameRoot
      && prior.directory === lastDirectory && rootMatches(root, getReachable()));
    timeCheck?.point?.('lookup', { ...state(), matched: hit, entryEpoch: prior?.version,
      entryRows: prior?.tags.rows, headRevision: prior?.tags.headRevision, timeTag: prior?.tags.timeTag,
      ...(prior && { sameBody, sameContext, sameVersion, sameHost: witness.host === prior.host,
        sameRoot }),
      ...(!prior && previousClear && { ...previousClear, clearAgeMs: Math.round(monotonic() - previousClear.at) }) });
    if (hit) {
      timeCheck?.hit();
      timeCheck?.exit?.('hit');
      onTimeExit?.('hit');
      timeCheck?.point?.('verified', { ...state(), ...prior.tags, matched: true, replayed: false, reason: 'hit' });
      return prior.value;
    }
    timeCheck?.miss?.(version === null ? 'unreadable' : !prior ? 'cold'
      : !sameVersion ? 'version' : !sameBody ? 'body' : 'context');
    const reject = reason => {
      timeCheck?.point?.('verified', { ...state(), matched: false, reason });
      return leave(reason);
    };
    const changed = () => {
      const current = currentVersion();
      if (timeCheck?.cancelled()) return 'cancelled';
      if (token !== epoch) return 'invalidated';
      if (current === null || version === null) return 'unreadable';
      if (version !== current) return 'versionChanged';
      if (!enabled()) return 'disabled';
      if (identity().chatId !== source.chatId) return 'identityChanged';
      return null;
    };
    let reading = true;
    try {
      timeCheck?.step('read');
      // Receipt reuse historically reads as a regular time consumer. Keep the
      // same publication, queue and shared read rules while slicing body work.
      const stored = await store.read(source.chatId, { timeCheck: timeCheck?.phase === 'receipt' ? undefined : timeCheck,
        onVersion: value => { version = value; } });
      reading = false;
      const readIssue = changed();
      if (readIssue || !stored) return reject(readIssue ?? 'emptyRead');
      // A missing head is normal on first use. Once confirmed, a regression
      // or a different directory at the same revision is not a valid deletion.
      tags.headRevision = stored.revision;
      const old = lastDirectory?.chatId === source.chatId && lastDirectory.version === version ? lastDirectory : null;
      const ids = stored.head?.batchIds;
      const sameDirectory = Boolean(old && old.revision === stored.revision && Array.isArray(ids)
        && ids.length === old.ids.length && ids.every((id, index) => id === old.ids[index]));
      if (old) tags.sameDirectory = sameDirectory;
      if (old && (!stored.head || stored.revision < old.revision || (stored.revision === old.revision && !sameDirectory))) {
        if (!readOnly) {
          clearProjection('unstable');
          lastDirectory = { ...old }; // retire any outstanding proof without losing the last known revision
        }
        return reject(!stored.head ? 'emptyRead' : stored.revision < old.revision ? 'olderHead' : 'conflictingHead');
      }
      if (!readOnly && Array.isArray(ids) && Number.isSafeInteger(stored.revision) && !sameDirectory) {
        if (old) clearProjection('unstable');
        lastDirectory = { chatId: source.chatId, version, revision: stored.revision, ids: ids.slice() };
      }
      const directory = lastDirectory;
      timeCheck?.step('body');
      // Recall already validated this narrow source; no second foundation graph read is needed.
      const cached = getReachable();
      if (cached?.root?.chatId !== source.chatId) return reject('missingSource');
      const storedMemories = new Map((cached.floorMemories ?? []).map(memory => [memory.id, memory]));
      const memories = source.floorMemories.map(memory => {
        const saved = storedMemories.get(memory.floorMemoryId);
        return { ...memory, id: memory.floorMemoryId, recordStatus: 'active',
          sourceUserInputSnapshot: saved?.sourceUserInputSnapshot, sourceFloorSnapshots: saved?.sourceFloorSnapshots };
      });
      const reachable = await bodySource({ root: cached.root, floorMemories: memories,
        floors: cached.floors, run: cached.run, entities: [] }, timeCheck, beforeMessage);
      if (timeCheck?.cancelled()) return null;
      timeCheck?.step('replay');
      const readSequences=stored.batches.length<=24 ? new Map() : null;
      const acceptedSlots=!readOnly && stored.head && stored.batchRecords && store.readReferences ? new Map() : null;
      const { items, deadlineObservations, validBatches } = evaluateTimeBatches(stored.batches, reachable, readSequences, acceptedSlots);
      tags.replayed = true;
      tags.rows = reachable.bodyFloors.length;
      const host = hostAdapter.snapshot();
      const visibleBodies = reachable.bodyFloors.filter(body => {
        const message = host.chat?.[body.hostLocator.messageIndex];
        return message && message.is_system !== true && message.is_hidden !== true && message.hidden !== true;
      });
      const currentBody = visibleBodies.at(-1);
      const currentTime = stableCurrentTime(reachable);
      if (timeCheck?.cancelled()) return null;
      timeCheck?.step('qianshi');
      let qianshiProjection = null;
      // The timeline only affects references in the replayed time items.
      // Check the entire replay, including manually edited and paused items,
      // never just the reminders chosen for a previous receipt.
      if (items.some(item => item.qianshiRef)) {
        try {
          const options = { identityProjection: source.identityProjection, calendar: storyCalendarProvider() };
          qianshiProjection = timeCheck && ttDaily() && globalThis.document?.hidden === false
            ? await projectTimedQianshiGraph(cached, options, timeCheck)
            : projectQianshiGraph(cached, options);
        } catch { /* Optional associations never suppress the ordinary time projection. */ }
      }
      if (timeCheck?.cancelled()) return null;
      timeCheck?.step('compute');
      const edits = manualTimeEdits(stored.batches);
      const projectAt=(visible,time,replay={items,deadlineObservations})=>{
        const projection=timeRecallProjection(replay.items,{...source,floors:reachable.floors,deadlineObservations:replay.deadlineObservations},
          time,currentAnnualRecords(stored.head,annual),qianshiProjection,edits);
        Object.assign(projection,lastKnownClock(visible,cached.floors));
        const body=visible.at(-1);
        if (body) {
          const {hostLocator,rawContent,canonicalContent,clockWitness,clockSignature,livePrecedingUserInput}=body;
          projection.currentBodyWitness={hostLocator,rawContent,canonicalContent,clockWitness,clockSignature,
            referenceTags:storyClockReferenceTags(),calendar:reachable.calendar??null,
            ...(livePrecedingUserInput!==undefined?{livePrecedingUserInput}:{})};
        }
        return projection;
      };
      const manualItems = Object.fromEntries([...edits].map(([itemId, edit]) => [itemId,
        { revision: edit.revision, revisionsByObservation: edit.revisionsByObservation }]));
      let covered = Array.isArray(ids) && ids.length === stored.batches.length;
      const present = new Set();
      // Aggregate in the existing coverage walk, without retaining any rows.
      let changedBatches=0, readBatches=0, changeRows=0;
      for (const [index,batch] of stored.batches.entries()) {
        if (batch.changes?.length) { changedBatches++; changeRows+=batch.changes.length; }
        if (batch.bodyReads?.length) readBatches++;
        if (batch.id !== ids?.[index]) covered = false;
        for (const item of batch.changes ?? []) present.add(item.id);
      }
      const projection=projectAt(visibleBodies,currentTime);
      const scopeInput = {projection,stored,items,covered,edits,annual,reachable,source,key,bodyKey,root,validBatches};
      const scope = stored.batches.length === 2 ? pairedDeadlineScope(scopeInput) : excludedDeadlineScope(scopeInput);
      const full = timeFingerprint([stored.head?.batchIds??[],annual.fingerprint,projection]);
      const [fingerprint, excludedScope] = scope ? await Promise.all([full,scope.digest]) : [await full,null];
      const value = { ...projection, manualTimeItems: manualItems, presentItemIds: [...present], fingerprint };
      if (timeCheck?.cancelled()) return null;
      tags.timeTag = value.fingerprint.slice(7, 19);
      tags.corrections = Object.keys(value.corrections).length;
      tags.reminders = value.reminders.length;
      timeCheck?.point?.('computed', state());
      timeCheck?.step('verify');
      const freshAnnual = await optionalAnnualSnapshot();
      timeCheck?.point?.('precommit', state());
      const issue = changed();
      if (issue) return reject(issue);
      if (!rootMatches(root, getReachable())) return reject('rootChanged');
      if (sourceKey(getReachable()) !== bodyKey || (scope && scopedSourceKey(source) !== scope.material)) return reject('sourceChanged');
      if (settings !== clockSettingsKey()) return reject('calendarChanged');
      if (freshAnnual.ready !== annual.ready || freshAnnual.fingerprint !== annual.fingerprint) return reject('annualChanged');
      if (directory !== lastDirectory) return reject('conflictingHead');
      const finalIssue = changed();
      if (finalIssue) return reject(finalIssue);
      // An absent head is fine for a first selection. A frozen choice needs
      // evidence from the directory itself before a disappearance is trusted.
      const headRevision = !stored.head ? null : Number.isSafeInteger(stored.revision) && stored.revision > 0
        && covered ? stored.revision : 0;
      bindTimeProof(value, timeProof(source.chatId, token, version, directory, tags, root, settings), headRevision, () => {
        if (projectionCache?.value === value) {
          clearProjection('unstable');
          if (lastDirectory === directory) lastDirectory = null;
        }
      }, scope?.hidden == null ? excludedScope : null, { stored, settings, covered, validBatches,
        recordTurn:acceptedSlots && headRevision
          ? turnRecorder(stored,acceptedSlots,projection,reachable,settings,annual.fingerprint):null,
        totals:{changedBatches,readBatches,changeRows,invalidBatches:stored.batches.length-validBatches.length},
        parts:covered && validBatches.length===ids.length
          ? modelTimeParts(stored,annual.fingerprint,tags.corrections,lastPublication,readSequences,currentBody?.floorId) : null,
        pair:scope?.hidden == null ? null : { index:scope.hidden, scope:excludedScope } });
      if (!readOnly) projectionCache = { key, bodyKey, value, version, tags, root, directory, chatId: source.chatId, scopedMaterial:scope?.material,
        head: source.headCheckpointId, host: witness.host };
      timeCheck?.point?.('verified', { ...state(), matched: true, reason: 'ready' });
      timeCheck?.exit?.('ready');
      onTimeExit?.('ready');
      return value;
    } catch (error) {
      if (timeCheck?.cancelled()) return reject('cancelled');
      if (!readOnly && token === epoch) { last = { status: 'failed', message: '时间记录暂时无法读取；本轮继续使用原记忆召回。' }; notify(); }
      logger?.warn?.('[qianqianjie] time projection unavailable', { code: error?.code ?? error?.name ?? 'QQJ_TIME_READ_FAILED' });
      return reject(error?.code === 'TIME_INCOMPLETE' ? 'incompleteRead' : reading
        ? (error?.code === 'BACKEND_TIMEOUT' || error?.name === 'TimeoutError' ? 'readTimeout' : 'readFailed') : 'projectionFailed');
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
    return { currentTime: currentBody.observationTime, ...lastKnownClock(reliable, cached.floors),
      recentStoryTimes: reliable.filter(item => item.timeSourceKind !== 'unknown').slice(-32).map(item => item.observationTime) };
  }
  function bind({ eventSource, eventTypes, foundationRuntime } = {}) {
    const event = eventTypes?.CHAT_CHANGED;
    if (event && eventSource?.on) eventSource.on(event, invalidate);
    const sentEvent = eventTypes?.MESSAGE_SENT;
    if (sentEvent && eventSource?.on) eventSource.on(sentEvent, messageIndex => {
      if (!enabled()) return;
      try {
        const host = hostAdapter.snapshot(), chatId = identity().chatId;
        const user = selectedUserInput(host.chat, messageIndex);
        if (!chatId || !user || !sentUserAnchorsAssistant(host.chat, messageIndex)) return;
        const assistantIndex = messageIndex - 1;
        continuedBody = { chatId, hostChatId: host.chatId, assistantIndex, selected: selectAssistantMessage(host.chat[assistantIndex]), user };
      } catch { /* The host may be between chat snapshots. */ }
    });
    const refreshAnnual = () => { void runBatch({ chatId: identity().chatId, annualOnly: true }); };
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
  async function readManualItems() {
    if(!enabled())return null;
    const source=getReachable(),chatId=source?.root?.chatId,token=epoch;
    if(!chatId||manualBlock({storedItems:true})||identity().chatId!==chatId)throw new Error('请等待近期事项读取就绪。');
    const stored=await store.read(chatId);
    if(epoch!==token||identity().chatId!==chatId||active)throw new Error('近期事项已变化，请重新查找。');
    const prepared=storedTimeSource(source,stored.batches);
    const items=replayTimeBatches(stored.batches,prepared);
    let graph=null;
    try{graph=projectQianshiGraph(prepared);}catch{/* 未能核对关联时不开放活跃事项的永久删除。 */}
    const stoppedIds=items.filter(item=>item.status!=='active'||linkedTimeFollowing(item,graph)===false).map(item=>item.id);
    const currentTime=stableCurrentTime(prepared);
    return {chatId,epoch:token,revision:stored.revision,items:items.map(item=>({...item,projectionCurrent:validTimeProjection(item,currentTime)})),stoppedIds,pendingDeletionCount:stored.head?.pendingDeletionRecords?.length??0,
      source:{root:prepared.root,entities:prepared.entities,floors:prepared.floors,floorMemories:prepared.floorMemories,bodyTimes:prepared.bodyTimes,calendar:prepared.calendar}};
  }
  return Object.freeze({ subscribeActivity: activity.subscribeActivity, runBatch, prepareHistoryPlan, organize, authorizeHistory, createItem, editItem, editItems, deleteItems, refreshStatus, recallProjection, currentStoryContext,
    readManualItems, readReplacementItems, applyManualChanges: (changes, expected) => saveItems([], null, expected, changes), replaceItems: (edits, expected) => saveItems(edits, null, expected),
    // Status reads and waiting for an existing summary do not start time writes.
    hasStudioBlockingActivity: () => Boolean(active || (startingController && startingController !== summaryWaitController)),
    getStudioRewriteWindow,
    getStudioRewriteWaits() {
      if (startingController && startingController !== summaryWaitController) return null;
      if (!active) return [];
      return active.studioWait && !active.controller.signal.aborted ? [active.studioWait] : null;
    },
    getQianshiTimeEdits, getQianshiReferences: () => qianshiReferences?.map(({ id, qianshiRef }) => ({ id, qianshiRef: { ...qianshiRef } })) ?? null, getQianshiReferencesForChat, getState, getActivityState, invalidate, stop, bind,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); } });
}
