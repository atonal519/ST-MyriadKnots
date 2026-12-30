import { diagnosticCode } from './error-diagnostic.js';
import { newIdentityUuid, sha256 } from '../identity.js';
import { ttDaily, scanTurn } from '../tt-daily.js';
import { measureShardReads } from './tt-shard-reads.js';
import { recordWriteBatches } from '../backend-client.js';
import { normalizeVector, vectorRequestBatchSize } from '../vector-api.js';
import { rawWitnessShape, rawWitnessValid, vectorWitnessShape } from './vector-source.js';
import { createRawSourceLookup, projectVectorSources, rawSourceKey, rawSourceChunks } from './vector-source.js';
export { rawSourceChunks };
import { selectRecallMemories } from './recall-source.js';
import { assessMemoryCoverageFromHost, memoryCoverageHostBindings } from './memory-coverage.js';

export const VECTOR_INDEX_ID = 'qqj-vector-index';
export const VECTOR_SHARD_PREFIX = 'qqj-vector-shard-';
const SCHEMA = 1, BATCH = 16, COPY_BATCH = 4, INDEX_LOAD_TIMEOUT_MS = 15000, VECTOR_QUERY_TIMEOUT_MS = 15000;
const MANUAL_RESUME_TIMEOUT_MS = 60000;
const MAX_QUERY_CHARACTERS = 6000;
const hash = async value => `sha256:${await sha256(value)}`;
const configKey = config => JSON.stringify([config.url, config.model, config.dimensions]);
const ownerKey = (source, modelKey) => JSON.stringify([source.chatId, source.narrativeGeneration, modelKey]);
const warmKey = (owner, configSignature, account) => JSON.stringify([owner, configSignature, account]);
const rawChunkKey = value => JSON.stringify([rawSourceKey(value), value.offset, value.length]);
const sameDirectory = (left, right) => Boolean(left && right && left.revision === right.revision
  && left.generationId === right.generationId && left.data.rebuildId === right.data.rebuildId
  && left.data.dimensions === right.data.dimensions && left.data.chunkCount === right.data.chunkCount
  && left.data.shardIds.length === right.data.shardIds.length && left.data.shardIds.every((id, index) => id === right.data.shardIds[index]));
// 此版本标识同时约束原文切片规则。本地校对只存指纹，不存正文。
const vectorSourceFingerprint = source => hash(JSON.stringify(['raw-chunks-v1',
  source.rawSources.map(raw => [rawSourceKey(raw), raw.canonicalContent])]));

// Only the background updater can skip a load. Queries still verify the actual
// shards. Bind the proof to this exact directory, including its ordered IDs.
async function chunkSetProof(data, chunks, keys, check, published = chunks) {
  const indices = keys.map((_, i) => i);
  indices.sort((a, b) => keys[a] < keys[b] ? -1 : keys[a] > keys[b] ? 1
    : chunks[a].text < chunks[b].text ? -1 : chunks[a].text > chunks[b].text ? 1 : 0);
  // Keep repeated keys, and bind the actual UTF-16 slices as well as the
  // source fingerprint. Only one small group is serialized at a time.
  const parts = [];
  for (let offset = 0; offset < indices.length; offset += 128) {
    check();
    const group = indices.slice(offset, offset + 128).map(i => [keys[i], chunks[i].text]);
    parts.push(await sha256(JSON.stringify(group)));
  }
  check();
  const ttSourceProof = 'v1:' + await sha256(JSON.stringify(['tt-raw-chunks', data.chatId, data.narrativeGeneration,
    data.modelKey, data.rebuildId ?? null, data.dimensions, data.chunkCount, data.shardIds, parts]));
  // A cold index used to be warmed when the ordered witnesses differed.
  // Bind the permutation and *saved* IDs: a reused row can retain its old ID.
  check();
  const ttOrderProof = 'v1:' + await sha256(JSON.stringify([ttSourceProof,
    indices.map(i => [i, published[i].witness.floorMemoryId])]));
  return { ttSourceProof, ttOrderProof };
}

function sameChunkCounts(keys, rows) {
  if (keys.length !== rows.length) return false;
  const counts = new Map();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const row of rows) {
    const key = rawChunkKey(row.witness);
    if (!counts.get(key)) return false;
    counts.set(key, counts.get(key) - 1);
  }
  return true;
}

async function verifiedDirectoryRows(chunks, rows) {
  if (rows.length !== chunks.length) return false;
  for (const [index, chunk] of chunks.entries()) {
    const { witness } = rows[index];
    if (!rawWitnessShape(witness) || rawChunkKey(witness) !== rawChunkKey(chunk.witness)
      || witness.textFingerprint !== await hash(chunk.text)) return false;
  }
  return true;
}
// 每次全部重建使用独立的分片地址，写到一半失败或取消也不会改动旧目录引用的分片。
async function shardKey(generation, modelKey, witnesses, rebuildId) {
  const parts = [generation, modelKey, witnesses];
  if (rebuildId) parts.push(rebuildId);
  return VECTOR_SHARD_PREFIX + (await sha256(JSON.stringify(parts))).slice(0, 40);
}
const bindRawWitness = (raw, witness) => ({ floorId: raw.floorId, assistantSeq: raw.assistantSeq, floorMemoryId: raw.floorMemoryId,
  memoryFloorId: raw.memoryFloorId, memoryAssistantSeq: raw.memoryAssistantSeq, fingerprint: raw.fingerprint,
  offset: witness.offset, length: witness.length, textFingerprint: witness.textFingerprint });
const orderedRawWitness = value => ({ floorId: value.floorId, assistantSeq: value.assistantSeq, floorMemoryId: value.floorMemoryId,
  memoryFloorId: value.memoryFloorId, memoryAssistantSeq: value.memoryAssistantSeq, fingerprint: value.fingerprint,
  offset: value.offset, length: value.length, textFingerprint: value.textFingerprint });
const witnessMatches = (actual, expected) => {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const keys = Object.keys(expected);
  return keys.every(key => Object.prototype.hasOwnProperty.call(actual, key) && actual[key] === expected[key]);
};
const errorWith = (code, message) => Object.assign(new Error(message), { code });

function vectorQueryText(context) {
  const text = String(context?.text ?? '');
  const latest = String(context?.latestUserText ?? '');
  if (text.length <= MAX_QUERY_CHARACTERS || !latest) return text.slice(0, MAX_QUERY_CHARACTERS);
  // The merged context can already be truncated before the latest user turn.
  const current = `用户:${latest}`.slice(0, MAX_QUERY_CHARACTERS);
  const remaining = MAX_QUERY_CHARACTERS - current.length - 1;
  const background = remaining > 0 ? String(context?.backgroundText ?? context?.recentAssistantText ?? '').slice(-remaining).replace(/^[\uDC00-\uDFFF]/u, '') : '';
  return background ? `${background}\n${current}` : current;
}

// vectorWitnessShape 保持 schema 1 的旧摘要行可读；查询阶段只接受原文见证。
export function vectorRecordOwned(record) {
  return vectorRecordShape(record, false);
}

// Native fromBase64 checks alphabet and padding when the whole string is
// decoded. It ignores five ASCII whitespace characters, which our stored
// format rejects. Only use this split check immediately before decoding
// every row. Standalone ownership checks and legacy engines use the full rule.
function encodedRow(value, nativeDecode) {
  if (typeof value !== 'string' || !value.length || value.length > 44000) return false;
  if (!nativeDecode) return /^[A-Za-z0-9+/]+={0,2}$/u.test(value);
  return !value.includes(' ') && !value.includes('\t') && !value.includes('\n') && !value.includes('\r') && !value.includes('\f');
}
function vectorRecordShape(record, nativeDecode) {
  const data = record?.data;
  if (!data || data.schemaVersion !== SCHEMA || data.recordType !== 'vectorCache' || typeof data.chatId !== 'string'
    || typeof data.narrativeGeneration !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(data.modelKey ?? '')) return false;
  const shardId = id => /^qqj-vector-shard-[a-f0-9]{40}$/u.test(id);
  if (record.recordId === VECTOR_INDEX_ID) return Number.isSafeInteger(data.dimensions) && data.dimensions > 0 && data.dimensions <= 8192
    && (data.rebuildId === undefined || typeof data.rebuildId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/u.test(data.rebuildId))
    && Number.isSafeInteger(data.chunkCount) && data.chunkCount >= 0 && Array.isArray(data.shardIds) && data.shardIds.every(shardId) && new Set(data.shardIds).size === data.shardIds.length;
  return shardId(record.recordId) && Array.isArray(data.rows) && data.rows.length > 0 && data.rows.length <= BATCH
    && data.rows.every(row => vectorWitnessShape(row?.witness) && encodedRow(row.vector, nativeDecode));
}

// 新索引统一取当前可验证的原文；旧摘要向量只保留在读取兼容合同中。
const vectorSourceChunks = source => rawSourceChunks(source);

function encodeVector(vector) {
  const bytes = new Uint8Array(new Float32Array(vector).buffer);
  return btoa(Array.from(bytes, value => String.fromCharCode(value)).join(''));
}
// The five fields of rawSourceKey are immutable snapshots for one query.
// A unique floor ID locates the row, but never proves the other four fields.
// Duplicates and legacy input retain the exact serialized-key fallback.
function queryRawSource(sources, direct) {
  if (direct) {
    const floors = new Map();
    for (const raw of sources) {
      const { floorId, assistantSeq, memoryFloorId, memoryAssistantSeq, fingerprint } = raw;
      if (typeof floorId !== 'string' || typeof memoryFloorId !== 'string' || typeof fingerprint !== 'string'
        || !Number.isSafeInteger(assistantSeq) || !Number.isSafeInteger(memoryAssistantSeq) || floors.has(floorId)) {
        return queryRawSource(sources, false);
      }
      floors.set(floorId, { assistantSeq, memoryFloorId, memoryAssistantSeq, fingerprint, raw });
    }
    return witness => {
      const item = floors.get(witness.floorId);
      if (!item || item.assistantSeq !== witness.assistantSeq || item.memoryFloorId !== witness.memoryFloorId
        || item.memoryAssistantSeq !== witness.memoryAssistantSeq || item.fingerprint !== witness.fingerprint) return undefined;
      return item.raw;
    };
  }
  const rows = new Map(sources.map(raw => [rawSourceKey(raw), raw]));
  return witness => rows.get(rawSourceKey(witness));
}

function decodeVector(value, dimensions, meter, normInput = null) {
  const begin = meter?.now();
  if (typeof value !== 'string' || value.length > 44000) throw errorWith('VECTOR_CACHE_INVALID', '向量索引无效，请重新建立。');
  if (ttDaily()) {
    let data;
    if (typeof Uint8Array.fromBase64 === 'function') data = Uint8Array.fromBase64(value);
    else {
      const binary = atob(value);
      data = new Uint8Array(binary.length);
      for (let i = 0; i < data.length; i++) data[i] = binary.charCodeAt(i);
    }
    if (data.byteLength !== dimensions * 4) throw errorWith('VECTOR_CACHE_INVALID', '向量索引无效，请重新建立。');
    const values = new Float32Array(data.buffer);
    // Same Math.hypot, division order and Float32 rounding as normalizeVector.
    // Non-finite coordinates give NaN/Infinity. Preserve all API error details.
    if (!values.length || values.length > 8192) return normalizeVector([...values]);
    const normalizedAt = meter?.now();
    // A load owns one bounded argument array. Replace every coordinate before
    // hypot. Preserve order, Float32 values, and an independent output buffer.
    if (normInput) for (let i = 0; i < values.length; i++) normInput[i] = values[i];
    const norm = Math.hypot.apply(null, normInput ?? values);
    if (!Number.isFinite(norm) || norm === 0) return normalizeVector([...values]);
    for (let i = 0; i < values.length; i++) values[i] /= norm;
    if (meter) {
      meter.decode += normalizedAt - begin;
      meter.normalize += meter.now() - normalizedAt;
    }
    return values;
  }
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  if (bytes.byteLength !== dimensions * 4) throw errorWith('VECTOR_CACHE_INVALID', '向量索引无效，请重新建立。');
  return normalizeVector([...new Float32Array(bytes.buffer)]);
}
const safeProviderErrorFields = value => {
  if (!value || typeof value !== 'object') return null;
  const field = item => typeof item === 'string' && item.length <= 80 && /^[A-Za-z0-9_.:\-\[\]]+$/u.test(item) ? item : null;
  const result = { code: field(value.code), type: field(value.type), param: field(value.param) };
  return Object.values(result).some(Boolean) ? result : null;
};
const buildPhases = ['source', 'cache', 'embedding', 'verification', 'save', 'complete'];
function safeBuildRequest(value) {
  if (!value || typeof value !== 'object') return null;
  const safeString = (text, pattern, max = 128) => typeof text === 'string' && text.length <= max && pattern.test(text) ? text : null;
  return Object.freeze({
    requestId: safeString(value.requestId, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u),
    phase: ['request', 'response', 'validation', 'complete'].includes(value.phase) ? value.phase : null,
    pendingStage: ['request_prepared', 'fetch_call_start', 'fetch_called', 'response_headers', 'response_body', 'complete', 'aborted'].includes(value.pendingStage) ? value.pendingStage : null,
    elapsedMs: Number.isFinite(value.elapsedMs) ? Math.max(0, value.elapsedMs) : null,
    deadlineMs: Number.isFinite(value.deadlineMs) ? Math.max(0, value.deadlineMs) : null,
    httpStatus: Number.isSafeInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : null,
    errorCode: safeString(value.errorCode, /^VECTOR_[A-Z0-9_]{1,80}$/u, 80),
    networkCode: safeString(value.networkCode, /^[A-Z][A-Z0-9_]{1,63}$/u, 64),
    providerRequestId: safeString(value.providerRequestId, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u),
    providerError: safeProviderErrorFields(value.providerError),
    fetchCallMs: Number.isFinite(value.fetchCallMs) ? Math.max(0, value.fetchCallMs) : null,
    responseHeadersMs: Number.isFinite(value.responseHeadersMs) ? Math.max(0, value.responseHeadersMs) : null,
    responseBodyMs: Number.isFinite(value.responseBodyMs) ? Math.max(0, value.responseBodyMs) : null,
  });
}
function safeBuildDiagnostic(value) {
  if (!value) return null;
  return Object.freeze({
    status: ['building', 'ready', 'failed', 'cancelled', 'skipped'].includes(value.status) ? value.status : 'building',
    phase: buildPhases.includes(value.phase) ? value.phase : 'source',
    batchNumber: Number.isSafeInteger(value.batchNumber) && value.batchNumber > 0 ? value.batchNumber : 0,
    completedChunks: Number.isSafeInteger(value.completedChunks) && value.completedChunks >= 0 ? value.completedChunks : 0,
    reusedChunks: Number.isSafeInteger(value.reusedChunks) && value.reusedChunks >= 0 ? value.reusedChunks : 0,
    newChunks: Number.isSafeInteger(value.newChunks) && value.newChunks >= 0 ? value.newChunks : 0,
    totalChunks: Number.isSafeInteger(value.totalChunks) && value.totalChunks >= 0 ? value.totalChunks : 0,
    inputCount: Number.isSafeInteger(value.inputCount) && value.inputCount >= 0 ? value.inputCount : 0,
    inputCharacters: Number.isSafeInteger(value.inputCharacters) && value.inputCharacters >= 0 ? value.inputCharacters : 0,
    longestInputCharacters: Number.isSafeInteger(value.longestInputCharacters) && value.longestInputCharacters >= 0 ? value.longestInputCharacters : 0,
    ...(diagnosticCode(value.causeCode) != null ? { causeCode: diagnosticCode(value.causeCode) } : {}),
    errorCode: typeof value.errorCode === 'string' && /^VECTOR_[A-Z0-9_]{1,80}$/u.test(value.errorCode) ? value.errorCode : null,
    httpStatus: Number.isSafeInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : null,
    request: safeBuildRequest(value.request),
  });
}

// 分片只保存向量与片段见证，不保存正文。
export function createVectorIndex({ client, api, ttTiming, configProvider, sourceProvider, identityProvider, currentRoot,
  isEnabled = () => true, newUuid = newIdentityUuid, sanitizerOptions = () => ({}), vectorCache = null, accountHandleProvider = () => '',
  loadExperiment = null } = {}) {
  const accountHandle = () => String(accountHandleProvider() ?? '').trim();
  let cached = null, lastQuery = null, loading = null, active = null, updating = null, queryOperation = null, querySnapshot = null, querySerial = 0, epoch = 0;
  let lastIncrementalFailureKey = null, lastIncrementalCancelledKey = null;
  let loadSerial = 0, lastInvalidation = 'cold';
  const timelineFor = source => ttTiming?.indexTimeline?.(source.chatId);
  function invalidate(reason) {
    // A lifecycle reset with no warm slot must not look like a cache eviction.
    if (cached) {
      lastInvalidation = reason;
      timelineFor(cached)?.event(cached.loadId, 'invalidate', { reason, epoch });
    }
    cached = null; lastQuery = null;
  }
  const requestScopes = new WeakMap();
  const newRequestScope = () => ({ requestCount: 0, requestAttempts: [], requestSent: [], retryOutcome: 'not_retried', terminalCode: null });
  const requestScopeFor = signal => {
    if (!signal || typeof signal !== 'object') return newRequestScope();
    let scope = requestScopes.get(signal);
    if (!scope) { scope = newRequestScope(); requestScopes.set(signal, scope); }
    return scope;
  };
  let state = { status: 'idle', completed: 0, total: 0, error: null, cancelled: false, userCancelled: false, buildDiagnostic: null };
  const subscribers = new Set();
  // Cancellation markers describe this notification only; query progress must not replay an old cancel.
  const notify = (patch, event = {}) => {
    state = { ...state, ...patch, cancelled: patch?.cancelled === true, userCancelled: patch?.userCancelled === true };
    for (const fn of subscribers) {
      try { fn({ ...state, ...event }); } catch { /* A view failure does not own the vector task or other subscribers. */ }
    }
  };
  const updateBuildDiagnostic = (operation, patch) => {
    operation.buildDiagnostic = { ...(operation.buildDiagnostic ?? {}), ...patch };
    const safe = safeBuildDiagnostic(operation.buildDiagnostic);
    if (epoch === operation.epoch || operation.userCancelled === true) notify({ buildDiagnostic: safe });
  };
  const targetIdentity = value => {
    const identity = value ?? identityProvider?.();
    if (!identity || typeof identity.chatId !== 'string' || !identity.chatId) throw errorWith('VECTOR_SOURCE_TARGET_INVALID', '索引来源无效。');
    return Object.freeze({ chatId: identity.chatId });
  };
  const readRecord = async (collection, recordId, trace, meter) => {
    trace?.add('clientReads');
    trace?.add(recordId === VECTOR_INDEX_ID ? 'manifestReads' : 'shardReads');
    // 新派生记录尚不存在是正常状态；白鳥 GET 的信封不带编号，由请求路径提供。
    const single = meter?.single();
    const options = single ? { ttShardMark: single.mark, ...(trace && { ttVector: trace }) } : trace && { ttVector: trace };
    try { return { ...await client.get(collection, recordId, options), recordId }; }
    catch (error) { if (error?.status === 404) return null; throw error; }
    finally { single?.finish(); }
  };
  const readRecords = async (collection, recordIds, { negotiate = false, trace, ttBatch, ttBatchSource = 'vectorCopy' } = {}) => {
    if ((recordIds.length > 1 || negotiate) && typeof client.getMany === 'function') {
      trace?.add('clientReads');
      trace?.add('shardReads', recordIds.length);
      const result = await client.getMany(collection, recordIds, { negotiate, ttBatchSource, ...(ttBatch && { ttBatch }), ...(trace && { ttVector: trace }) });
      if (!Array.isArray(result) || result.length !== recordIds.length) throw new Error('后端批量读取结果无效');
      return result.map((item, index) => {
        const recordId = recordIds[index];
        if (!item || item.recordId !== recordId) throw new Error('后端批量读取结果无效');
        if (item.status === 404) return null;
        if (item.status === 200 && item.envelope && typeof item.envelope === 'object') return { ...item.envelope, recordId };
        const error = new Error('后端批量读取失败');
        if (Number.isSafeInteger(item.status)) error.status = item.status;
        throw error;
      });
    }
    const records = [];
    for (const recordId of recordIds) records.push(await readRecord(collection, recordId, trace, ttBatch));
    return records;
  };
  async function batchWitnesses(source, modelKey, batch, reusable = null, trace) {
    const witnessStart = trace?.now();
    trace?.add('witnessBatches');
    const witnesses = [];
    for (const chunk of batch) {
      const known = reusable?.get(rawChunkKey(chunk.witness));
      let witness;
      if (known && rawWitnessShape(known.witness) && rawChunkKey(known.witness) === rawChunkKey(chunk.witness)) {
        witness = orderedRawWitness(known.witness);
      } else witness = { ...chunk.witness, textFingerprint: await hash(chunk.text) };
      witnesses.push(witness);
    }
    trace?.stage('witnessMs', witnessStart);
    const idStart = trace?.now();
    const id = await shardKey(source.narrativeGeneration, modelKey, witnesses, source.rebuildId);
    trace?.stage('shardIdMs', idStart);
    return { witnesses, id };
  }
  async function validSavedBatch(record, source, modelKey, batch, witnesses, expectedId, expectedDimensions = null) {
    if (!record || record.recordId !== expectedId || !vectorRecordOwned(record)
      || ownerKey(record.data, record.data.modelKey) !== ownerKey(source, modelKey)
      || record.data.rows.length !== batch.length) return null;
    const rows = [];
    let dimensions = expectedDimensions;
    for (let index = 0; index < batch.length; index += 1) {
      const saved = record.data.rows[index];
      if (!witnessMatches(saved.witness, witnesses[index])) return null;
      try {
        const encodedBytes = atob(saved.vector).length;
        const rowDimensions = encodedBytes / 4;
        if (!Number.isSafeInteger(rowDimensions) || rowDimensions < 1 || rowDimensions > 8192 || dimensions && dimensions !== rowDimensions) return null;
        dimensions ??= rowDimensions;
        rows.push({ witness: witnesses[index], vector: decodeVector(saved.vector, rowDimensions) });
      } catch { return null; }
    }
    return { rows, dimensions };
  }
  function persistLocalIndex(context, manifest, records, current, report) {
    if (!vectorCache || !manifest.data.shardIds.length) return;
    void Promise.resolve().then(() => {
      if (current()) return vectorCache.write(context, manifest, records(), { current, report });
    }).catch(() => {});
  }

  // The diagnostic tag is session-local. The actual warm key includes account
  // and configuration material and must never be copied into timing output.
  let salt;
  function recordKey(line, id, key) {
    if (!line || !globalThis.crypto?.randomUUID) return;
    salt ??= globalThis.crypto.randomUUID();
    void sha256(salt + key).then(value => line.event(id, 'warmKey', { tag: value.slice(0, 16) })).catch(() => {});
  }
  function cacheMiss(key) {
    if (!cached) return lastInvalidation;
    const [prevOwner, prevConfig, prevAccount] = JSON.parse(cached.key);
    const [owner, config, account] = JSON.parse(key);
    if (prevAccount !== account) return 'account';
    if (prevConfig !== config) return 'config';
    return JSON.parse(prevOwner)[0] === JSON.parse(owner)[0] ? 'narrative' : 'chat';
  }
  function acquire(job, purpose, diagnostic) {
    const token = { diagnostic };
    if (purpose !== 'prewarm') job.warmUntil = null;
    if (purpose === 'query') job.foreground = true;
    const waiter = purpose === 'query' && job.line ? ++job.waiters : 0;
    job.users.add(token);
    job.event('join', { purpose, count: job.users.size });
    if (diagnostic) {
      diagnostic.loadId = job.id;
      if (waiter) diagnostic.loadWaiter = waiter;
      if (job.progress) diagnostic.load = job.progress;
    }
    job.wake?.();
    return {
      promise: job.promise, id: job.id, line: job.line,
      leave(reason, work) {
        if (!job.users.delete(token)) return;
        job.event('consumer_detached', { purpose, reason, count: job.users.size,
          ...(waiter && { waiter, backfill: job.profile?.progress() ?? null, ...(job.fullLocal && { fullLocal: true }) }) });
        if (reason === 'timeout' && job.line) { job.detached = true; job.probe?.timeout(); }
        if (reason !== 'timeout' || !work || !loadExperiment?.pauseDetached || job.finished) return;
        job.holds++;
        work.hold(() => { if (--job.holds === 0) job.wake?.(); });
      },
    };
  }

  function load(source, config, modelKey, purpose, { trace, diagnostic, account = accountHandle(), expected } = {}) {
    const owner = ownerKey(source, modelKey), configSignature = JSON.stringify(config), captured = epoch;
    const key = warmKey(owner, configSignature, account);
    const cacheContext = { chatId: source.chatId, configSignature, account };
    if (loading?.key === key && loading.epoch === captured && !loading.invalid) {
      if (expected) loading.expected = expected;
      return acquire(loading, purpose, diagnostic);
    }
    const line = timelineFor(source), id = ++loadSerial;
    const event = (name, info) => line?.event(id, name, info);
    const job = { id, key, chatId:source.chatId, line, event, expected, epoch: captured, users: new Set(), holds: 0, waiters: 0,
      warmUntil: purpose === 'prewarm' && line && loadExperiment?.warmWindowMs > 0 ? line.now() + loadExperiment.warmWindowMs : null };
    // Keep an already-targeted background update valid across ordinary chat
    // navigation. A foreground load, including a detached one, follows its chat.
    job.foreground = purpose === 'query' || purpose === 'prewarm';
    const live = () => {
      if (job.invalid) return job.invalid;
      if (captured !== epoch) return 'epoch';
      if (!isEnabled()) return 'disabled';
      if (active) return 'manual';
      if (account !== accountHandle()) return 'account';
      if (configSignature !== JSON.stringify(configProvider())) return 'config';
      if (job.warmUntil != null && line.now() >= job.warmUntil) return 'warmWindow';
      if (job.foreground && currentRoot && ttDaily()) {
        if (identityProvider?.()?.chatId !== source.chatId) return 'chat';
        const root = currentRoot();
        if (!root || root.chatId !== source.chatId) return 'chat';
        if (root.narrativeGeneration !== source.narrativeGeneration) return 'narrative';
      }
      return null;
    };
    const current = () => {
      job.invalid ??= live();
      return !job.invalid;
    };
    function pause() {
      if (job.users.size || !job.holds || !current()) return;
      if (!job.paused) {
        event('pause');
        job.paused = new Promise(resolve => { job.wake = () => {
          job.paused = job.wake = null;
          event('resume', { count: job.users.size }); resolve();
        }; });
      }
      return job.paused;
    }
    const reportLoad = value => {
      job.progress = { ...job.progress, ...value };
      for (const { diagnostic } of job.users) if (diagnostic) {
        diagnostic.load = job.progress; diagnostic.onLoadProgress?.();
      }
    };
    const stop = line?.watch(), finishJob = ttTiming?.trackJob?.();
    if (purpose === 'query' && ttDaily()) job.probe = line?.beginIndexTrace?.(id);
    event('create', { epoch: captured, reason: cacheMiss(key), sourceRevision: Number.isSafeInteger(source.rootRevision) ? source.rootRevision : null });
    recordKey(line, id, key);
    loading = job;
    job.promise = Promise.resolve().then(async () => {
      let published = false;
      const publish = index => {
        if (!current()) return;
        if (cached && cached.key !== key) invalidate('replaced');
        cached = { ...index, key, loadId: id, chatId: source.chatId };
        published = true;
        const revision = index.manifest?.revision;
        event('publish', { rows: index.rows.length, epoch, revision: Number.isSafeInteger(revision) ? revision : null,
          result: index.manifest ? 'ready' : job.progress.exitReason });
      };
      try {
        notify({});
        if (!current()) return;
        reportLoad({ pending: 'manifest', shardsRead: 0, shardCount: null, exitReason: null, backendCode: null, httpStatus: null });
        const collection = `chat-${source.chatId}`;
        const start = line?.now();
        const manifest = await readRecord(collection, VECTOR_INDEX_ID, trace);
        line?.span(id, 'manifestRead', start);
        if (!current()) return;
        const exitReason = !manifest ? 'missing' : !vectorRecordOwned(manifest) ? 'invalid'
          : ownerKey(manifest.data, manifest.data.modelKey) !== owner ? 'ownerMismatch' : null;
        if (exitReason) {
          reportLoad({ pending: null, exitReason });
          if (!job.expected && !job.detached && purpose !== 'prewarm') publish({ rows: [], dimensions: 1024 });
          return;
        }
        const { dimensions, shardIds } = manifest.data;
        const normInput = ttDaily() && shardIds.length >= 32 && Number.isSafeInteger(dimensions)
          && dimensions > 0 && dimensions <= 8192 ? new Array(dimensions) : null;
        event('directory', { revision: Number.isSafeInteger(manifest.revision) ? manifest.revision : null,
          shards: shardIds.length, rows: manifest.data.chunkCount, rebuild: Boolean(manifest.data.rebuildId) });
        if (job.expected && !sameDirectory(manifest, job.expected)) { job.invalid = 'directory'; return; }
        reportLoad({ pending: 'shard', shardCount: shardIds.length });
        const shards = new Array(shardIds.length), persisted = vectorCache ? new Array(shardIds.length) : null;
        let nextShard = 0, shardsRead = 0, failed = null, readError = null, fetched = false;
        // Only the isolated budget arm slices decoding. Charge actual execution
        // time, excluding reads and scheduled waits, even with a partial hit.
        const budget = line && ttDaily() && loadExperiment?.decodeBudgetMs > 0 ? loadExperiment.decodeBudgetMs : 0;
        let spent = 0, turns = 0;
        async function yieldIndex(kind) {
          const start = line.now();
          spent = 0;
          if (typeof globalThis.scheduler?.yield === 'function' && (++turns % 2 || globalThis.document?.hidden)) await globalThis.scheduler.yield();
          else await new Promise(resolve => setTimeout(resolve, 0));
          line.span(id, 'decodeYield', start);
          const wait = kind === 'local' && pause();
          if (wait) await wait;
        }
        let local = null, consumingPage = false, legacyLarge = false;
        const acceptShard = (shard, index, shardId, kind) => {
          if (!shard) return 'missing';
          const t = line?.now();
          const nativeDecode = ttDaily() && typeof Uint8Array.fromBase64 === 'function';
          if (shard.recordId !== shardId || !vectorRecordShape(shard, nativeDecode)) return 'invalid';
          if (ownerKey(shard.data, shard.data.modelKey) !== owner) return 'ownerMismatch';
          const rows = shard.data.rows;
          const decoded = new Array(rows.length);
          function fill(from, started) {
            const meter = line && { now: line.now, decode: 0, normalize: 0, assemble: 0 };
            const begin = line?.now();
            let cursor = from;
            while (cursor < rows.length) {
              const row = rows[cursor];
              try {
                decoded[cursor++] = { witness: row.witness, vector: decodeVector(row.vector, dimensions, meter, normInput), shardId };
              } catch (error) {
                // Preserve the former shape-error path for malformed alphabet
                // or padding, including when a shard resumes after yielding.
                if (nativeDecode && !encodedRow(row.vector, false)) return 'invalid';
                throw error;
              }
              if (budget && spent + line.now() - started >= budget) break;
            }
            if (meter) meter.assemble = Math.max(0, line.now() - begin - meter.decode - meter.normalize);
            if (cursor === rows.length) {
              shards[index] = decoded;
              if (persisted && !(kind === 'local' && consumingPage)) persisted[index] = [shardId, shard.data];
              reportLoad({ shardsRead: ++shardsRead });
            }
            line?.span(id, kind, started, index, cursor - from, meter);
            if (budget) {
              spent += line.now() - started;
              if (cursor < rows.length || spent >= budget && shardsRead < shardIds.length) return yieldIndex(kind).then(() => {
                if (!current()) return 'cancelled';
                return cursor === rows.length ? null : fill(cursor, line.now());
              });
            }
            return null;
          }
          return fill(0, t);
        };
        const acceptLocal = async (index, shardId, data) => {
          if (!data) return;
          try {
            const accepted = acceptShard({ recordId: shardId, data }, index, shardId, 'local');
            if (accepted?.then) await accepted;
          } catch { /* Invalid derived cache entries fall back individually. */ }
        };
        const pending = pause();
        if (pending) await pending;
        if (vectorCache && current() && shardIds.length) {
          const start = line?.now();
          try {
            local = await vectorCache.read(cacheContext, manifest, { current, recoverTail: purpose === 'query' && !!currentRoot,
              indexProbe: job.probe,
              foreground: () => job.users.size > 0 && !job.detached,
              report: stats => { legacyLarge = stats.legacy === true; event('pageRead', stats); },
              async consume(offset, ids, data, yieldSlice) {
                consumingPage = true;
                const wait = pause();
                if (wait) await wait;
                for (let i = 0; i < ids.length && current(); i++) {
                  if (i && yieldSlice) {
                    const turn = yieldSlice();
                    if (turn) { await turn; if (!current()) return false; }
                  }
                  await acceptLocal(offset + i, ids[i], data.get(ids[i]));
                }
                return ids.every((_, i) => !!shards[offset + i]);
              } });
          } catch { /* Missing shards use the regular backend. */ }
          if (consumingPage && !local) { shards.fill(undefined); shardsRead = 0; }
          line?.span(id, 'localRead', start, 0, consumingPage ? shardsRead : local?.size ?? 0);
          job.probe?.cache(start,line.now());
          consumingPage = false;
        }
        if (!current()) return;
        const missing = [];
        const localWait = pause();
        if (localWait) await localWait;
        if (!current()) return;
        // The .7 slot is one large string. During its one-time migration avoid
        // decoding its entire prefix in a single task. New pages already yield on I/O.
        let sliceStart = legacyLarge && line?.now();
        for (let index = 0; index < shardIds.length; index++) {
          const shardId = shardIds[index];
          if (local?.has(shardId)) {
            if (legacyLarge && line && line.now() - sliceStart >= 16) {
              await yieldIndex('local');
              if (!current()) return;
              sliceStart = line.now();
            }
            await acceptLocal(index, shardId, local.get(shardId));
          }
          if (!shards[index]) missing.push({ id: shardId, index });
        }
        if (!current()) return;
        event('localChecked', { hits: shardsRead, missing: missing.length });
        job.fullLocal = missing.length === 0;
        const batch = typeof client.getMany === 'function';
        // A query may join an already running load. Track the same load until
        // publication, with no sampling on a complete local hit.
        if (line && ttDaily() && missing.length) job.profile = measureShardReads(line.now, missing.length, batch ? COPY_BATCH : 1, job.probe);
        const readShard = async () => {
          while (!failed && !readError && nextShard < missing.length) {
            const wait = pause();
            if (wait) await wait;
            if (!current() || failed || readError || nextShard >= missing.length) return;
            const offset = nextShard;
            nextShard += batch ? COPY_BATCH : 1;
            const targets = missing.slice(offset, nextShard);
            try {
              fetched = true;
              const start = line?.now();
              const meter = job.profile?.begin(start, offset, targets.length);
              if (meter && offset === 0) event('backfillStart', { missing: missing.length, ...job.profile.progress() });
              let records, verified = false;
              try {
                try {
                  records = await readRecords(collection, targets.map(target => target.id), { negotiate: batch, trace, ttBatch: meter,
                    ttBatchSource: purpose === 'query' ? 'vectorQuery' : purpose === 'prewarm' ? 'vectorPrewarm' : 'vectorUpdate' });
                } finally { meter?.readDone(!!records); line?.span(id, 'batchRead', start, offset, targets.length); }
                if (!current()) return;
                // Finish validating the issued batch. Never interrupt native I/O.
                for (let i = 0; i < targets.length; ++i) {
                  const target = targets[i];
                  const accepted = acceptShard(records[i], target.index, target.id, 'remote');
                  const reason = accepted?.then ? await accepted : accepted;
                  if (reason) { failed ??= reason; return; }
                }
                verified = true;
              } finally { meter?.finish(verified); }
            } catch (error) { readError = error; }
          }
        };
        if (batch) await readShard();
        else await Promise.all(Array.from({ length: Math.min(COPY_BATCH, missing.length) }, readShard));
        if (readError) throw readError;
        if (failed) { reportLoad({ pending: null, exitReason: failed }); return; }
        const wait = pause();
        if (wait) await wait;
        if (!current()) return;
        const flat = line?.now();
        const rows = shards.flat();
        line?.span(id, 'flat', flat, 0, rows.length);
        // Old mixed directories count only the raw rows, but may also contain
        // legacy summary witnesses. They remain readable, never persisted anew.
        if (shardsRead !== shardIds.length || (rows.length !== manifest.data.chunkCount
          && rows.filter(row => rawWitnessShape(row.witness)).length !== manifest.data.chunkCount)) {
          reportLoad({ pending: null, exitReason: 'invalid' }); return;
        }
        // TT can have a late native response after a foreground timeout. Compare
        // against the authoritative directory, including ordered IDs and rebuild.
        if ((currentRoot && ttDaily()) || job.detached || purpose === 'prewarm') {
          const read = line?.now();
          const fresh = await readRecord(collection, VECTOR_INDEX_ID, trace);
          line?.span(id, 'directoryRead', read);
          const verify = line?.now();
          const valid = current() && vectorRecordOwned(fresh) && ownerKey(fresh.data, fresh.data.modelKey) === owner
            && sameDirectory(fresh, manifest) && (!job.expected || sameDirectory(fresh, job.expected));
          event('recheck', { valid, epoch, revision: Number.isSafeInteger(fresh?.revision) ? fresh.revision : null,
            sameRebuild: fresh?.data?.rebuildId === manifest.data.rebuildId, foreground: job.foreground });
          line?.span(id, 'verify', verify);
          if (!valid) { job.invalid ??= 'directory'; return; }
        }
        if (!current()) return;
        publish({ rows, dimensions, rebuildId: manifest.data.rebuildId, manifest });
        if (fetched && published && rows.length === manifest.data.chunkCount) persistLocalIndex(cacheContext, manifest,
          () => persisted.filter(Boolean), current, stats => event('pageWrite', stats));
        if (published && !active && !updating) notify({ status: 'ready', completed: rows.length, total: rows.length, error: null });
        reportLoad({ pending: null, exitReason: 'ready' });
      } catch (error) {
        reportLoad({ pending: null, exitReason: 'readFailed',
          backendCode: /^(?:BACKEND_|ROOT_|QQJ_)[A-Z0-9_]{1,80}$/u.test(error?.code ?? '') ? error.code : null,
          httpStatus: Number.isSafeInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : null });
      } finally {
        if (job.profile?.totals.batches) event('readProfile', job.profile.totals);
        if (!published) event('discard', { reason: job.invalid ?? job.progress?.exitReason ?? 'cancelled' });
        job.finished = true;
        job.probe?.finish();
        stop?.();
        finishJob?.();
        if (loading === job) loading = null;
        notify({});
      }
    });
    return acquire(job, purpose, diagnostic);
  }

  async function executeBuild(operation, incremental) {
    const { trace } = operation;
    const owner = () => incremental ? updating === operation : active === operation;
    const guard = source => {
      if (!owner() || operation.controller.signal.aborted || epoch !== operation.epoch || !isEnabled()
        || source?.chatId !== operation.targetIdentity.chatId
        || operation.rebuild && identityProvider()?.chatId !== operation.targetIdentity.chatId
        || operation.account !== accountHandle() || JSON.stringify(configProvider()) !== operation.config) throw errorWith('VECTOR_ABORTED', '索引建立已取消。');
    };
    let phase = 'source';
    try {
      if (!incremental) notify({ status: 'building', completed: 0, total: 0, error: null, background: false, cancelled: false, buildTarget: null, rebuilding: operation.rebuild });
      updateBuildDiagnostic(operation, { status: 'building', phase, batchNumber: 0, completedChunks: 0, totalChunks: 0, reusedChunks: 0, newChunks: 0,
        inputCount: 0, inputCharacters: 0, longestInputCharacters: 0, errorCode: null, httpStatus: null, request: null });
      const collection = `chat-${operation.targetIdentity.chatId}`;
      phase = 'cache';
      const manifestStart = trace?.now();
      const previous = await readRecord(collection, VECTOR_INDEX_ID, trace);
      trace?.stage('manifestMs', manifestStart);
      guard(operation.targetIdentity);
      if (previous && previous.data?.chatId !== operation.targetIdentity.chatId) throw errorWith('VECTOR_CACHE_OWNER_MISMATCH', '向量索引归属与当前聊天不一致。');
      const rebuildId = operation.rebuild ? newUuid() : previous?.data?.rebuildId;
      if (operation.rebuild && (typeof rebuildId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/u.test(rebuildId)
        || rebuildId === previous?.data?.rebuildId)) throw errorWith('VECTOR_REBUILD_ID', '无法创建独立重建任务，请重试。');
      const readSource = stage => sourceProvider({ targetIdentity: operation.targetIdentity, stage, sourceKey: operation.sourceKey,
        currentBody: Boolean(rebuildId), incremental, ...(trace && { trace }) });
      phase = 'source';
      const sourceStart = trace?.now();
      const initial = await readSource('source');
      trace?.stage('sourceMs', sourceStart);
      const source = rebuildId ? { ...initial, rebuildId } : initial;
      if (source?.status !== 'ready') {
        if (incremental) { updateBuildDiagnostic(operation, { status: 'skipped', phase: 'source' }); return { status: 'notReady' }; }
        if (source?.status === 'unmatched') throw errorWith('VECTOR_SOURCE_UNMATCHED', '有已记忆楼层未对应到正文。请完整加载聊天，在记忆管理中刷新状态后重试。');
        throw errorWith('VECTOR_SOURCE_UNAVAILABLE', '当前聊天记忆尚未准备好。');
      }
      const modelStart = trace?.now();
      const modelKey = await hash(configKey(operation.configValue)), owner = ownerKey(source, modelKey);
      trace?.stage('modelMs', modelStart);
      const key = warmKey(owner, operation.config, operation.account);
      guard(source);
      if (incremental && (!previous || !vectorRecordOwned(previous) || ownerKey(previous.data, previous.data.modelKey) !== owner)) {
        updateBuildDiagnostic(operation, { status: 'skipped', phase: 'cache' }); return { status: 'notIndexed' };
      }
      if (!operation.rebuild && cached?.key === key && (cached.rebuildId !== rebuildId
        || incremental && !sameDirectory(cached.manifest, previous))) invalidate(cached.rebuildId !== rebuildId ? 'rebuild' : 'directory');
      if (incremental && cached?.key === key) timelineFor(source)?.event(cached.loadId, 'hit', { purpose: 'incremental' });
      const cacheContext = { chatId: source.chatId, account: operation.account, configSignature: operation.config };
      const current = () => epoch === operation.epoch && !operation.controller.signal.aborted && isEnabled()
        && accountHandle() === operation.account && JSON.stringify(configProvider()) === operation.config;
      let fingerprint;
      const rawFingerprint = () => fingerprint ??= vectorSourceFingerprint(source);
      const rememberSource = manifest => {
        if (operation.account && vectorCache?.rememberSource) {
          void rawFingerprint().then(value => {
            if (current()) return vectorCache.rememberSource(cacheContext, manifest, value);
          }).catch(() => {});
        }
      };
      const unchanged = chunkCount => {
        if (incremental) timelineFor(source)?.event(cached?.key === key ? cached.loadId : null, 'unchanged', {
          warmed: cached?.key === key, proof: trace?.data.unchangedBy ?? 'source' });
        updateBuildDiagnostic(operation, { status: 'ready', phase: 'complete', completedChunks: chunkCount, totalChunks: chunkCount });
        return { status: 'unchanged', chunkCount };
      };
      phase = 'cache';
      if (incremental && operation.account && vectorCache?.matchesSource) {
        const matches = await vectorCache.matchesSource(cacheContext, previous, await rawFingerprint());
        guard(source);
        if (matches) return unchanged(previous.data.chunkCount);
      }
      const splitStart = trace?.now();
      const chunks = vectorSourceChunks(source);
      trace?.stage('splitMs', splitStart);
      trace?.add('chunks', chunks.length);
      trace?.add('characters', chunks.reduce((sum, chunk) => sum + chunk.text.length, 0));
      if (operation.rebuild && !chunks.length) throw errorWith('VECTOR_SOURCE_EMPTY', '当前没有可重建的已记忆正文，索引未替换。');
      notify({ buildTarget: { chatId: source.chatId, narrativeGeneration: source.narrativeGeneration } });
      updateBuildDiagnostic(operation, { phase: 'cache', totalChunks: chunks.length });
      const signatureStart = trace?.now();
      const chunkKeys = chunks.map(value => rawChunkKey(value.witness));
      operation.signature = JSON.stringify([key, chunkKeys]);
      trace?.stage('signatureMs', signatureStart);
      guard(source);
      if (incremental && (lastIncrementalFailureKey === operation.signature || lastIncrementalCancelledKey === operation.signature)) {
        updateBuildDiagnostic(operation, { status: 'skipped', phase: 'cache' }); return { status: 'suppressed' };
      }
      let warmBeforeQuery = false;
      if (incremental && ttDaily() && Number.isSafeInteger(previous.revision) && previous.revision > 0
        && previous.data.chunkCount === chunks.length
        && previous.data.shardIds.length === Math.ceil(chunks.length / BATCH)
        && /^v1:[0-9a-f]{64}$/.test(previous.data.ttSourceProof ?? '')
        && /^v1:[0-9a-f]{64}$/.test(previous.data.ttOrderProof ?? '')) {
        const started = trace?.now();
        const proof = await chunkSetProof(previous.data, chunks, chunkKeys, () => guard(source));
        trace?.stage('sourceProofMs', started);
        guard(source);
        if (proof.ttSourceProof === previous.data.ttSourceProof) {
          if (cached?.key === key || proof.ttOrderProof === previous.data.ttOrderProof) {
            if (trace) trace.data.unchangedBy = 'sourceProof';
            rememberSource(previous);
            return unchanged(chunks.length);
          }
          // The original path would have warmed the query index. Skip the
          // serial shard-ID reconstruction, but retain that background load.
          warmBeforeQuery = true;
          if (trace) trace.data.warmBeforeQuery = true;
        }
      }
      if (incremental && !warmBeforeQuery && cached?.key !== key && previous.data.chunkCount === chunks.length
        && previous.data.shardIds.length === Math.ceil(chunks.length / BATCH)) {
        // 目录ID由完整原文见证生成；一致只说明无需增量更新，真正查询仍加载并校验向量。
        let matches = true;
        for (let start = 0; start < chunks.length; start += BATCH) {
          const { id } = await batchWitnesses(source, modelKey, chunks.slice(start, start + BATCH), null, trace);
          guard(source);
          if (previous.data.shardIds[start / BATCH] !== id) { matches = false; break; }
        }
        guard(source);
        if (matches) {
          if (trace) trace.data.unchangedBy = 'shardIds';
          rememberSource(previous);
          return unchanged(chunks.length);
        }
      }
      // 后台先恢复完整旧缓存；手动建立在下方逐片读回，坏派生片可独立重建。
      if (incremental && cached?.key !== key) {
        const loadStart = trace?.now();
        const lease = load(source, operation.configValue, modelKey, warmBeforeQuery ? 'incrementalWarm' : 'incremental',
          { trace, account: operation.account, expected: previous });
        try { await lease.promise; }
        finally { lease.leave(operation.controller.signal.aborted ? 'cancelled' : 'complete'); }
        trace?.stage('oldIndexMs', loadStart);
      }
      guard(source);
      if (incremental && cached?.key !== key) {
        updateBuildDiagnostic(operation, { status: 'skipped', phase: 'cache' });
        return { status: 'notIndexed' };
      }
      const compareStart = trace?.now();
      const cachedRawRows = !operation.rebuild && cached?.key === key ? cached.rows.filter(row => rawWitnessShape(row.witness)) : [];
      if (incremental && previous.data.chunkCount > 0 && cachedRawRows.length === 0) {
        updateBuildDiagnostic(operation, { status: 'skipped', phase: 'cache' });
        return { status: 'legacySummaryOnly' };
      }
      const reusable = new Map(cachedRawRows.map(row => [rawChunkKey(row.witness), row]));
      const same = incremental && sameChunkCounts(chunkKeys, cachedRawRows);
      trace?.stage('compareMs', compareStart);
      if (same) {
        if (trace) trace.data.unchangedBy = 'chunkKeys';
        const index = cached;
        // 旧分片 ID 包含摘要版本。只有逐片原文、顺序和证据与已读目录一致才记下对应关系。
        if (operation.account && vectorCache?.rememberSource && index.manifest?.data.chunkCount === chunks.length
          && await verifiedDirectoryRows(chunks, index.rows)) rememberSource(index.manifest);
        guard(source);
        return unchanged(chunks.length);
      }
      operation.building = true;
      notify({ status: 'building', completed: 0, total: chunks.length, error: null, background: incremental, cancelled: false, rebuilding: Boolean(operation.rebuild) });
      const rows = [], shardIds = [];
      const localRecords = vectorCache ? [] : null;
      const previousShardIds = new Set(previous?.data?.shardIds ?? []);
      const requestBatchSize = vectorRequestBatchSize(operation.configValue);
      let resuming = false;
      let dimensions = null;
      for (let start = 0; start < chunks.length; start += BATCH) {
        guard(source);
        const batch = chunks.slice(start, start + BATCH);
        updateBuildDiagnostic(operation, { phase: 'cache', batchNumber: Math.floor(start / BATCH) + 1,
          completedChunks: rows.length, totalChunks: chunks.length, inputCount: 0, inputCharacters: 0, longestInputCharacters: 0, request: null });
        const { witnesses, id: expectedId } = await batchWitnesses(source, modelKey, batch, reusable, trace);
        let savedBatch = null, existingBatch = null;
        let persistedBatch = false;
        const cachedBatchRows = batch.map(value => reusable.get(rawChunkKey(value.witness)) ?? null);
        if (cachedBatchRows.every(Boolean)) {
          const cachedDimensions = cachedBatchRows[0].vector.length;
          if (cachedBatchRows.every((row, index) => row.vector.length === cachedDimensions && witnessMatches(row.witness, witnesses[index]))
            && (!dimensions || cachedDimensions === dimensions)) {
            savedBatch = { rows: cachedBatchRows.map((row, index) => ({ witness: witnesses[index], vector: row.vector })), dimensions: cachedDimensions };
          }
        }
        // A failed build may already have persisted this exact batch; check its deterministic ID before re-embedding.
        if (!operation.rebuild && (!savedBatch || !previousShardIds.has(expectedId))) {
          phase = 'cache';
          existingBatch = await readRecord(collection, expectedId, trace); guard(source);
          const persisted = await validSavedBatch(existingBatch, source, modelKey, batch, witnesses, expectedId, dimensions);
          if (persisted) { savedBatch = persisted; persistedBatch = true; }
        }
        let batchRows, reusedCount = batch.length;
        if (savedBatch) {
          // Only a verified prior batch enables this trial. The first run,
          // explicit rebuild, automatic updater and recall keep their own limits.
          if (!incremental && !operation.rebuild && (persistedBatch || previousShardIds.has(expectedId))) resuming = true;
          batchRows = savedBatch.rows;
          dimensions ??= savedBatch.dimensions;
        } else {
          const missing = batch.filter((value, index) => !cachedBatchRows[index] || !witnessMatches(cachedBatchRows[index].witness, witnesses[index]));
          reusedCount = batch.length - missing.length;
          phase = 'embedding';
          const newVectors = [];
          for (let offset = 0; offset < missing.length; offset += requestBatchSize) {
            guard(source);
            const request = missing.slice(offset, offset + requestBatchSize);
            updateBuildDiagnostic(operation, { phase, batchNumber: Math.floor(start / BATCH) + 1, completedChunks: rows.length,
              totalChunks: chunks.length, inputCount: request.length, inputCharacters: request.reduce((sum, value) => sum + value.text.length, 0),
              longestInputCharacters: request.reduce((max, value) => Math.max(max, value.text.length), 0), httpStatus: null, request: null });
            trace?.add('embedCalls');
            const embedStart = trace?.now();
            const vectors = await api.embed(operation.configValue, request.map(value => value.text), {
              signal: operation.controller.signal,
              ...(resuming && { timeoutMs: MANUAL_RESUME_TIMEOUT_MS }),
              onProgress: value => updateBuildDiagnostic(operation, { request: value }),
              onDiagnostic: value => updateBuildDiagnostic(operation, { request: value, httpStatus: value.httpStatus ?? operation.buildDiagnostic?.httpStatus }),
            });
            trace?.stage('embedMs', embedStart);
            guard(source);
            newVectors.push(...vectors);
            updateBuildDiagnostic(operation, { newChunks: operation.buildDiagnostic.newChunks + vectors.length });
          }
          let nextVector = 0;
          const vectors = batch.map((value, index) => {
            const cachedRow = cachedBatchRows[index];
            return cachedRow && witnessMatches(cachedRow.witness, witnesses[index]) ? cachedRow.vector : newVectors[nextVector++];
          });
          guard(source);
          dimensions ??= vectors[0]?.length;
          if (!dimensions || vectors.some(vector => vector.length !== dimensions)) throw errorWith('VECTOR_RESPONSE_INVALID', '向量维度不一致。');
          batchRows = batch.map((value, index) => ({
            witness: witnesses[index], vector: vectors[index],
          }));
        }
        const id = expectedId;
        let stored = persistedBatch ? existingBatch.data : null;
        if (!persistedBatch && (!savedBatch || !previousShardIds.has(id))) {
          const storedRows = batchRows.map(row => ({ witness: row.witness, vector: encodeVector(row.vector) }));
          phase = 'cache';
          const existing = id === expectedId ? existingBatch : await readRecord(collection, id, trace); guard(source);
          phase = 'save';
          trace?.add('clientWrites');
          stored = { schemaVersion: SCHEMA, recordType: 'vectorCache', chatId: source.chatId, narrativeGeneration: source.narrativeGeneration, modelKey, rows: storedRows };
          await client.put(collection, id, stored, existing?.revision ?? 0, { signal: operation.controller.signal });
        }
        if (stored) localRecords?.push([id, stored]);
        rows.push(...batchRows.map(row => ({ ...row, shardId: id })));
        shardIds.push(id);
        updateBuildDiagnostic(operation, { phase: 'cache', completedChunks: rows.length, totalChunks: chunks.length,
          reusedChunks: operation.buildDiagnostic.reusedChunks + reusedCount });
        if (epoch === operation.epoch || operation.userCancelled === true) notify({ completed: rows.length });
      }
      // 先完整写入新 shard，再核验原文并 CAS 切换 manifest；失败时旧索引仍可查询。
      phase = 'verification';
      updateBuildDiagnostic(operation, { phase, completedChunks: rows.length, totalChunks: chunks.length });
      const data = { schemaVersion: SCHEMA, recordType: 'vectorCache', chatId: source.chatId,
        narrativeGeneration: source.narrativeGeneration, modelKey, ...(rebuildId ? { rebuildId } : {}),
        dimensions: dimensions ?? cached?.dimensions ?? operation.configValue.dimensions ?? 1024, shardIds, chunkCount: rows.length };
      if (ttDaily() && chunks.length && rows.length === chunks.length) {
        const started = trace?.now();
        Object.assign(data, await chunkSetProof(data, chunks, chunkKeys, () => guard(source), rows));
        trace?.stage('publishProofMs', started);
        guard(source);
      }
      const verificationStart = trace?.now();
      const fresh = await readSource('verification'); guard(source);
      trace?.stage('verificationMs', verificationStart);
      const valid = new Set((fresh?.rawSources ?? []).map(rawSourceKey));
      if (fresh?.status !== 'ready' || fresh.chatId !== source.chatId || fresh.narrativeGeneration !== source.narrativeGeneration
        || rebuildId && (fresh.rawSources.length !== source.rawSources.length || source.rawSources.some(raw => !valid.has(rawSourceKey(raw))))
        || rows.some(row => !valid.has(rawSourceKey(row.witness)))) throw errorWith('VECTOR_SOURCE_CHANGED', '来源已变化，请重新建立索引。');
      phase = 'save';
      updateBuildDiagnostic(operation, { phase, completedChunks: rows.length, totalChunks: chunks.length });
      trace?.add('clientWrites');
      const published = await client.put(collection, VECTOR_INDEX_ID, data, previous?.revision ?? 0, { signal: operation.controller.signal });
      guard(source);
      const manifest = { data, revision: published?.revision ?? (previous?.revision ?? 0) + 1, generationId: published?.generationId };
      if (loading?.key === key) { loading.invalid = 'directory'; loading.wake?.(); }
      if (cached && cached.key !== key) invalidate('replaced');
      cached = { key, rows, rebuildId, dimensions: data.dimensions, manifest, chatId: source.chatId, loadId: ++loadSerial };
      const line = timelineFor(source);
      recordKey(line, cached.loadId, key);
      line?.event(cached.loadId, 'publish', { purpose: incremental ? 'incremental' : 'build', rows: rows.length, epoch });
      if (localRecords?.length) {
        const loadId = cached.loadId;
        persistLocalIndex(cacheContext, manifest, () => localRecords, current, stats => line?.event(loadId, 'pageWrite', stats));
      }
      rememberSource(manifest);
      lastIncrementalFailureKey = null; lastIncrementalCancelledKey = null;
      updateBuildDiagnostic(operation, { status: 'ready', phase: 'complete', completedChunks: rows.length, totalChunks: chunks.length, errorCode: null, httpStatus: null });
      if (operation.rebuild) lastQuery = null;
      notify({ status: 'ready', error: null, background: false }); return { status: 'ready', chunkCount: rows.length };
    } catch (error) {
      // 只公开阶段与 HTTP 状态，不把后端正文或网络异常中的凭证放进提示。
      const labels = { source: '读取原文', cache: '读取索引', embedding: '生成向量', verification: '核验原文', save: '索引保存' };
      const detail = Number.isSafeInteger(error?.status) ? `（HTTP ${error.status}）` : error?.code === 'BACKEND_TIMEOUT' ? '（请求超时）' : '';
      const safe = operation.controller.signal.aborted ? errorWith('VECTOR_ABORTED', '索引建立已取消。')
        : String(error?.code ?? '').startsWith('VECTOR_') ? error : errorWith(`VECTOR_${phase.toUpperCase()}_FAILED`, `${labels[phase]}失败${detail}，请重试。`);
      const reportTerminal = epoch === operation.epoch || operation.userCancelled === true;
      if (reportTerminal) updateBuildDiagnostic(operation, { status: safe.code === 'VECTOR_ABORTED' ? 'cancelled' : 'failed', phase,
        errorCode: safe.code, causeCode: safe !== error && safe.code !== 'VECTOR_ABORTED' ? diagnosticCode(error?.code) : null,
        httpStatus: error?.httpStatus ?? error?.status ?? (phase === 'embedding' ? operation.buildDiagnostic?.httpStatus : null) });
      if (incremental && operation.signature) {
        if (safe.code === 'VECTOR_ABORTED') {
          if (operation.userCancelled === true) lastIncrementalCancelledKey = operation.signature;
        } else lastIncrementalFailureKey = operation.signature;
      }
      if (reportTerminal) notify({ status: safe.code === 'VECTOR_ABORTED' ? 'idle' : 'error', error: safe.message, background: false });
      if (incremental) return { status: safe.code === 'VECTOR_ABORTED' ? 'cancelled' : 'error', error: safe.message };
      throw safe;
    } finally {
      if (incremental && updating === operation) {
        updating = null; notify({});
      }
    }
  }

  async function readIndexStatus({ chatId, narrativeGeneration } = {}) {
    if (!isEnabled()) return { status: 'disabled' };
    const config = configProvider?.();
    if (!config) return { status: 'disabled' };
    if (typeof chatId !== 'string' || !chatId || typeof narrativeGeneration !== 'string' || !narrativeGeneration) return { status: 'unavailable' };
    const stillCurrent = () => { const current = configProvider?.(); return isEnabled() && current && configKey(current) === configKey(config); };
    const modelKey = await hash(configKey(config));
    const manifest = await readRecord(`chat-${chatId}`, VECTOR_INDEX_ID);
    if (manifest && !vectorRecordOwned(manifest)) throw errorWith('VECTOR_CACHE_INVALID', '当前聊天的向量索引格式无效。');
    if (manifest && manifest.data.chatId !== chatId) throw errorWith('VECTOR_CACHE_OWNER_MISMATCH', '向量索引归属与当前聊天不一致。');
    const matches = manifest && manifest.data.narrativeGeneration === narrativeGeneration && manifest.data.modelKey === modelKey;
    if (!stillCurrent()) return { status: 'unavailable' };
    // A published index remains usable while stable new floors are filled by the existing updater.
    if (matches && manifest.data.chunkCount > 0) return { status: 'ready', chunkCount: manifest.data.chunkCount };
    const ids = typeof client.listRecordIds === 'function' ? await client.listRecordIds(`chat-${chatId}`) : null;
    if (!stillCurrent()) return { status: 'unavailable' };
    if (ids === null) return { status: 'unverified' };
    const savedIds = new Set(ids.filter(id => id.startsWith(VECTOR_SHARD_PREFIX)));
    if (!savedIds.size && !matches) return { status: 'ready', chunkCount: 0 };
    // IDs bind generation, model and every source witness, including the text hash.
    // Compare that small directory with the current source; never load vectors for a status label.
    const rebuildId = manifest?.data.rebuildId;
    const source = { ...await sourceProvider({ targetIdentity: { chatId }, stage: 'status', currentBody: Boolean(rebuildId) }), rebuildId };
    if (source?.status !== 'ready' || source.chatId !== chatId || source.narrativeGeneration !== narrativeGeneration) return { status: 'unavailable' };
    if (!stillCurrent()) return { status: 'unavailable' };
    const chunks = vectorSourceChunks(source);
    let chunkCount = 0;
    for (let start = 0; start < chunks.length; start += BATCH) {
      const batch = chunks.slice(start, start + BATCH), { id } = await batchWitnesses(source, modelKey, batch);
      if (savedIds.has(id)) chunkCount += batch.length;
    }
    if (!stillCurrent()) return { status: 'unavailable' };
    return { status: chunkCount > 0 ? 'partial' : 'ready',
      chunkCount, totalChunks: chunks.length };
  }

  async function build({ rebuild = false, saveConfiguration } = {}) {
    if (active || updating?.building) return { status: 'busy' };
    const operation = { controller: new AbortController(), sourceKey: null, rebuild };
    // 先占用手动任务位置，设置生效的通知才不会让自动补齐抢先。后台准备阶段只有读取。
    active = operation;
    const finishManual = ttTiming?.trackJob?.();
    try {
      const changed = saveConfiguration?.() === true;
      queryOperation?.controller.abort();
      // 迟到的索引读取不能覆盖重建完成的缓存。
      if (rebuild || changed || updating) epoch += 1;
      if (loading) { loading.invalid = rebuild ? 'rebuild' : changed ? 'config' : 'manual'; loading.wake?.(); }
      if (updating) {
        updating.controller.abort('manualBuild');
        updating = null;
      }
      if (changed) invalidate('config');
      const config = configProvider();
      if (!config || !isEnabled()) throw errorWith('VECTOR_DISABLED', '请先启用向量 API。');
      Object.assign(operation, { epoch, targetIdentity: targetIdentity(), configValue: config, config: JSON.stringify(config), account: accountHandle() });
      lastIncrementalFailureKey = null; lastIncrementalCancelledKey = null;
      notify({}, { manualBuildStarted: true });
      return await executeBuild(operation, false);
    } finally {
      active = null;
      finishManual?.();
      notify(state.status === 'building' ? { status: cached?.rows?.length ? 'ready' : 'idle', background: false } : {});
    }
  }

  async function updateIncrementally(task = {}) {
    if (active) return { status: 'busy' };
    if (updating) return { status: 'busy' };
    const config = task.config ?? configProvider();
    if (!config || !isEnabled()) return { status: 'disabled' };
    const operation = { controller: new AbortController(), epoch, targetIdentity: targetIdentity(task.targetIdentity),
      configValue: config, config: JSON.stringify(config), account: accountHandle(), sourceKey: task.sourceKey ?? null, signature: null };
    updating = operation;
    const trace = operation.trace = ttTiming?.vector?.(operation.targetIdentity.chatId);
    const finishOther = !trace && ttTiming?.trackJob?.();
    operation.promise = executeBuild(operation, true);
    if (finishOther) void operation.promise.then(finishOther, finishOther);
    if (trace) void operation.promise.then(result => trace.finish(result.status, operation.buildDiagnostic),
      () => trace.finish('error', operation.buildDiagnostic));
    return operation.promise;
  }

  function cancelIncrementally(reason = 'external') {
    if (!updating) return false;
    updating.controller.abort(reason);
    return true;
  }

  async function copyPrefix(sourceIdentity, targetIdentity, targetNarrativeGeneration, sourceReachable, options = null) {
    const report = value => { try { options?.onProgress?.(value); } catch { /* Display only. */ } };
    const config = configProvider();
    if (!config || !sourceIdentity?.chatId || !targetIdentity?.chatId || sourceIdentity.chatId === targetIdentity.chatId
      || typeof targetNarrativeGeneration !== 'string' || sourceReachable?.root?.chatId !== sourceIdentity.chatId
      || sourceReachable.status !== 'ready') return Object.freeze([]);
    const branchPrefix = Array.isArray(options?.retainedFloorIds);
    if (branchPrefix && (!options.retainedFloorIds.length || options.targetReachable?.status !== 'ready'
      || options.targetReachable.root?.chatId !== targetIdentity.chatId
      || options.targetReachable.root?.narrativeGeneration !== targetNarrativeGeneration)) return Object.freeze([]);
    const sourceCollection = `chat-${sourceIdentity.chatId}`, targetCollection = `chat-${targetIdentity.chatId}`;
    // Preserve B's own index; initialization never merges or updates an existing target directory.
    if (await readRecord(targetCollection, VECTOR_INDEX_ID)) return Object.freeze([]);
    const modelKey = await hash(configKey(config));
    const sourceManifest = await readRecord(sourceCollection, VECTOR_INDEX_ID);
    if (!sourceManifest || !vectorRecordOwned(sourceManifest) || sourceManifest.data.modelKey !== modelKey
      || ownerKey(sourceManifest.data, modelKey) !== ownerKey(sourceReachable.root, modelKey)) return Object.freeze([]);
    report({ phase: 'readingVectors' });
    let rawSources;
    if (branchPrefix) {
      const retained = new Set(options.retainedFloorIds);
      const targetSelected = selectRecallMemories(options.targetReachable);
      let currentCandidates = null;
      if (sourceManifest.data.rebuildId && options.targetSnapshot) {
        const coverage = await assessMemoryCoverageFromHost({ reachable: options.targetReachable, snapshot: options.targetSnapshot,
          sanitizerOptions: sanitizerOptions() });
        currentCandidates = memoryCoverageHostBindings(coverage)?.candidateByFloorId;
        if (!currentCandidates) return Object.freeze([]);
      }
      const targetProjection = await projectVectorSources(targetSelected.activeMemories, targetSelected.floors, { includeSummaries: false, currentCandidates });
      rawSources = targetProjection.rawSources.filter(raw => retained.has(raw.floorId) && retained.has(raw.memoryFloorId));
    } else {
      const selected = selectRecallMemories(sourceReachable);
      const projection = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
      rawSources = projection.rawSources;
    }
    const source = { status: 'ready', chatId: sourceReachable.root.chatId,
      narrativeGeneration: sourceReachable.root.narrativeGeneration, rawSources };
    const target = branchPrefix
      ? { status: 'ready', chatId: targetIdentity.chatId, narrativeGeneration: targetNarrativeGeneration, rawSources }
      : { ...source, chatId: targetIdentity.chatId, narrativeGeneration: targetNarrativeGeneration };
    const witnessSource = branchPrefix ? target : source;
    const rawLookup = createRawSourceLookup(witnessSource);
    const rows = [], seen = new Set();
    for (let start = 0; start < sourceManifest.data.shardIds.length; start += COPY_BATCH) {
      const ids = sourceManifest.data.shardIds.slice(start, start + COPY_BATCH);
      const shards = await readRecords(sourceCollection, ids);
      for (const shard of shards) {
        if (!shard || !vectorRecordOwned(shard) || shard.data.modelKey !== modelKey
          || ownerKey(shard.data, modelKey) !== ownerKey(source, modelKey)) return Object.freeze([]);
        for (const row of shard.data.rows) {
          if (!rawWitnessShape(row.witness) || !await rawWitnessValid(row.witness, witnessSource, rawLookup)
            || seen.has(rawChunkKey(row.witness))) continue;
          try { decodeVector(row.vector, sourceManifest.data.dimensions); } catch { continue; }
          seen.add(rawChunkKey(row.witness));
          rows.push(row);
        }
      }
    }
    if (!rows.length) return Object.freeze([]);
    const shardIds = [];
    const totalShards = Math.ceil(rows.length / BATCH);
    for (let start = 0; start < rows.length; start += BATCH * 64) {
      const work = [];
      for (let offset = start; offset < Math.min(rows.length, start + BATCH * 64); offset += BATCH) {
        const copiedRows = rows.slice(offset, offset + BATCH).map(row => ({ ...row, witness: orderedRawWitness(row.witness) }));
        const witnesses = copiedRows.map(row => row.witness);
        const id = await shardKey(targetNarrativeGeneration, modelKey, witnesses, sourceManifest.data.rebuildId);
        work.push({ id, copiedRows, witnesses });
      }
      const saved = await readRecords(targetCollection, work.map(item => item.id));
      const pending = [];
      for (let index = 0; index < work.length; index += 1) {
        const item = work[index], savedShard = saved[index];
        if (await validSavedBatch(savedShard, target, modelKey, item.copiedRows, item.witnesses, item.id, sourceManifest.data.dimensions)) continue;
        if (savedShard) return Object.freeze([]);
        pending.push(item);
      }
      const pendingById = new Map(pending.map(item => [item.id, item]));
      let completed = shardIds.length + work.length - pending.length;
      if (!pending.length) report({ phase: 'copyingVectors', completed, total: totalShards });
      const writes = pending.map(item => ({ recordId: item.id, data: { schemaVersion: SCHEMA, recordType: 'vectorCache',
        chatId: targetIdentity.chatId, narrativeGeneration: targetNarrativeGeneration, modelKey, rows: item.copiedRows }, expectedRevision: 0 }));
      for (const group of recordWriteBatches(writes)) {
        let response = null;
        if (!group.single && typeof client.putMany === 'function') {
          try { response = await client.putMany(targetCollection, group.records); }
          catch {
            // Keep the existing vector read-back contract without resending the failed write.
            const persisted = await readRecords(targetCollection, group.records.map(item => item.recordId));
            response = persisted.map((record, index) => ({ recordId: group.records[index].recordId, status: record ? 200 : 500, envelope: record }));
          }
        }
        const written = new Array(group.records.length); let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(4, group.records.length) }, async () => {
          while (true) {
            const index = cursor++; if (index >= group.records.length) return;
            const entry = group.records[index], item = pendingById.get(entry.recordId);
            let persisted;
            if (response === null) {
              try { persisted = { ...await client.put(targetCollection, item.id, entry.data, 0), recordId: item.id }; }
              catch { persisted = await readRecord(targetCollection, item.id); }
            } else {
              const result = response[index];
              if (result?.recordId !== item.id) { written[index] = false; continue; }
              persisted = result.status === 200 ? { ...result.envelope, recordId: item.id } : await readRecord(targetCollection, item.id);
            }
            written[index] = Boolean(await validSavedBatch(persisted, target, modelKey, item.copiedRows, item.witnesses, item.id, sourceManifest.data.dimensions));
          }
        }));
        completed += written.filter(Boolean).length;
        report({ phase: 'copyingVectors', completed, total: totalShards });
        if (written.some(value => !value)) return Object.freeze([]);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      shardIds.push(...work.map(item => item.id));
    }
    const manifest = { schemaVersion: SCHEMA, recordType: 'vectorCache',
      chatId: targetIdentity.chatId, narrativeGeneration: targetNarrativeGeneration, modelKey,
      ...(sourceManifest.data.rebuildId ? { rebuildId: sourceManifest.data.rebuildId } : {}),
      dimensions: sourceManifest.data.dimensions, shardIds, chunkCount: rows.length };
    try { await client.put(targetCollection, VECTOR_INDEX_ID, manifest, 0); }
    catch {
      const saved = await readRecord(targetCollection, VECTOR_INDEX_ID);
      if (!saved || !vectorRecordOwned(saved) || saved.data.chatId !== manifest.chatId
        || saved.data.narrativeGeneration !== manifest.narrativeGeneration || saved.data.modelKey !== manifest.modelKey
        || saved.data.dimensions !== manifest.dimensions || saved.data.chunkCount !== manifest.chunkCount
        || saved.data.shardIds.length !== shardIds.length || saved.data.shardIds.some((id, index) => id !== shardIds[index])) return Object.freeze([]);
    }
    return Object.freeze(shardIds);
  }

  async function getResumableShardIds(reachable, records) {
    const config = configProvider();
    const root = reachable?.root;
    if (!isEnabled() || !config || reachable?.status !== 'ready' || !root?.chatId || !root?.narrativeGeneration || !Array.isArray(records)) return Object.freeze([]);
    const modelKey = await hash(configKey(config));
    const manifest = records.find(record => record.recordId === VECTOR_INDEX_ID && vectorRecordOwned(record)
      && record.data.chatId === root.chatId && record.data.narrativeGeneration === root.narrativeGeneration
      && record.data.modelKey === modelKey);
    const referenced = new Set(manifest?.data?.shardIds ?? []);
    const candidates = new Map(records.filter(record => vectorRecordOwned(record)
      && record.recordId.startsWith(VECTOR_SHARD_PREFIX) && record.data.chatId === root.chatId
      && record.data.narrativeGeneration === root.narrativeGeneration && record.data.modelKey === modelKey
      && !referenced.has(record.recordId)).map(record => [record.recordId, record]));
    if (!candidates.size) return Object.freeze([]);
    let source;
    if (manifest?.data.rebuildId) {
      if (identityProvider?.()?.chatId !== root.chatId) return Object.freeze([]);
      const current = await sourceProvider({ targetIdentity: { chatId: root.chatId }, stage: 'status', currentBody: true });
      if (current?.status !== 'ready' || current.chatId !== root.chatId || current.narrativeGeneration !== root.narrativeGeneration) return Object.freeze([]);
      source = { ...current, rebuildId: manifest.data.rebuildId };
    } else {
      const selected = selectRecallMemories(reachable);
      const { rawSources } = await projectVectorSources(selected.activeMemories, selected.floors, { includeSummaries: false });
      source = { status: 'ready', chatId: root.chatId, narrativeGeneration: root.narrativeGeneration, rawSources };
    }
    const chunks = vectorSourceChunks(source), resumable = [];
    for (let start = 0; start < chunks.length; start += BATCH) {
      const batch = chunks.slice(start, start + BATCH);
      const { witnesses, id } = await batchWitnesses(source, modelKey, batch);
      const record = candidates.get(id);
      if (!record) continue;
      const valid = await validSavedBatch(record, source, modelKey, batch, witnesses, id);
      if (valid) resumable.push(id);
    }
    return Object.freeze(resumable);
  }

  // Only the isolated experiment can opt into an explicit reader. Production
  // opening and sending never initiate a prefetch or wait for this method.
  async function prewarm(source) {
    const config = configProvider(), account = accountHandle(), captured = epoch;
    if (!config || !isEnabled() || active) return false;
    const modelKey = await hash(configKey(config));
    if (captured !== epoch || active || !isEnabled() || account !== accountHandle()
      || JSON.stringify(config) !== JSON.stringify(configProvider())) return false;
    const key = warmKey(ownerKey(source, modelKey), JSON.stringify(config), account);
    if (cached?.key === key) { timelineFor(source)?.event(cached.loadId, 'hit', { purpose: 'prewarm' }); return true; }
    const lease = load(source, config, modelKey, 'prewarm', { account });
    try { await lease.promise; return cached?.key === key; }
    finally { lease.leave('complete'); }
  }

  async function query({ source, queryContext, signal, eligibleFloorMemoryIds = null, work } = {}) {
    const started = Date.now();
    const requestScope = requestScopeFor(signal);
    let requestDiagnostic = null, requestConfig = null, requestText = '';
    const legacyResult = (status, candidates = []) => ({ candidates, diagnostic: { status, candidateCount: candidates.length, durationMs: Date.now() - started,
      ...(requestDiagnostic ? { request: requestDiagnostic } : {}) } });
    if (active || queryOperation) return legacyResult('busy');
    const captured = epoch, account = accountHandle();
    const operation = { id: `vq-${started}-${++querySerial}`, controller: new AbortController(), source, epoch: captured,
      started, step: null, lastCompletedStep: null, timings: {}, request: requestScope.requestAttempts.at(-1) ? { ...requestScope.requestAttempts.at(-1) } : null, requestAttempts: requestScope.requestAttempts.slice(0, 2),
      requestCount: requestScope.requestCount, retryOutcome: requestScope.retryOutcome,
      totalIndexRows: null, eligibleRows: null, candidateCount: 0, cached: false, status: 'running', timeoutOrigin: null, errorCode: null };
    queryOperation = operation;
    const reportTiming = ttTiming?.query?.();
    const publish = (terminal = false) => {
      if (queryOperation !== operation || !terminal && operation.epoch !== epoch) return;
      querySnapshot = Object.freeze({ queryId: operation.id, chatId: source?.chatId ?? null, status: operation.status,
        pendingStep: operation.step, lastCompletedStep: operation.lastCompletedStep, timings: Object.freeze({ ...operation.timings,
          ...(operation.step ? { [`${operation.step}Ms`]: Math.max(0, Date.now() - operation.stepStarted) } : {}) }),
        request: operation.request ? Object.freeze({ ...operation.request }) : null,
        requestAttempts: Object.freeze(requestScope.requestAttempts.slice(0, 2).map(value => Object.freeze({ ...value }))),
        requestCount: requestScope.requestCount, retryOutcome: requestScope.retryOutcome, cached: operation.cached,
        totalIndexRows: operation.totalIndexRows, eligibleRows: operation.eligibleRows, candidateCount: operation.candidateCount,
        timeoutOrigin: operation.timeoutOrigin, errorCode: operation.errorCode, load: operation.load ? Object.freeze({ ...operation.load }) : null,
        ...(operation.indexMemoryHit && { indexMemoryHit: true }),
        ...(operation.loadId && { loadId: operation.loadId }),
        ...(operation.loadWaiter && { loadWaiter: operation.loadWaiter }),
        abortOrigin: operation.abortOrigin ?? null, abortReason: operation.abortReason ?? null, elapsedMs: Math.max(0, Date.now() - operation.started) });
      reportTiming?.(querySnapshot);
      try { notify({}); } catch { /* 私有诊断订阅失败不能中断向量召回。 */ }
    };
    operation.onLoadProgress = () => publish();
    operation.publishTerminal = () => publish(true);
    const finishStep = () => {
      if (!operation.step) return;
      const key = `${operation.step}Ms`;
      operation.timings[key] = (operation.timings[key] ?? 0) + Math.max(0, Date.now() - operation.stepStarted);
      operation.lastCompletedStep = operation.step;
      operation.step = null;
    };
    const step = name => {
      finishStep();
      operation.step = name;
      operation.stepStarted = Date.now();
      publish();
    };
    const complete = (status, candidates = []) => {
      operation.status = status; operation.candidateCount = candidates.length;
      const incomplete = ['timeout', 'cancelled', 'changed', 'error'].includes(status) || /^VECTOR_/u.test(status)
        || status === 'unavailable' && operation.load?.exitReason === 'readFailed';
      if (queryOperation === operation && operation.epoch === epoch) {
        if (incomplete) { publish(true); }
        else {
        finishStep(); operation.status = status; operation.candidateCount = candidates.length; operation.step = 'complete'; operation.stepStarted = Date.now();
        publish(true); finishStep(); operation.step = null; publish(true);
        }
      }
      const resultStatus = status === 'cached' ? 'ready' : status;
      return { candidates, diagnostic: { status: resultStatus, candidateCount: candidates.length, durationMs: Date.now() - started,
        ...(operation.id ? { queryId: operation.id } : {}), ...(operation.request ? { request: { ...operation.request } } : requestDiagnostic ? { request: requestDiagnostic } : {}),
        ...(requestScope.requestAttempts.length ? { requestCount: requestScope.requestCount, requestAttempts: requestScope.requestAttempts.slice(0, 2).map(value => ({ ...value })), retryOutcome: requestScope.retryOutcome } : {}) } };
    };
    const abortQuery = () => operation.controller.abort(signal?.reason);
    if (signal?.aborted) abortQuery(); else signal?.addEventListener('abort', abortQuery, { once: true });
    const changed = signature => operation.controller.signal.aborted || active || captured !== epoch || !isEnabled()
      || account !== accountHandle() || signature !== JSON.stringify(configProvider());
    const requestSnapshot = value => {
      const id = typeof value?.requestId === 'string' && /^[a-z0-9-]{1,80}$/iu.test(value.requestId) ? value.requestId : null;
      const fingerprint = typeof value?.inputSha256 === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value.inputSha256) ? value.inputSha256 :
        typeof value?.inputSha256 === 'string' && /^[a-f0-9]{64}$/u.test(value.inputSha256) ? `sha256:${value.inputSha256}` : null;
      return { requestId: id, startedAt: typeof value?.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt)) ? value.startedAt : null,
        inputCharacters: Number.isSafeInteger(value?.inputCharacters) && value.inputCharacters >= 0 ? value.inputCharacters : null,
        inputSha256: fingerprint, deadlineMs: Number.isFinite(value?.deadlineMs ?? value?.timeoutMs) ? Math.max(0, value.deadlineMs ?? value.timeoutMs) : null,
        timeoutMs: Number.isFinite(value?.timeoutMs ?? value?.deadlineMs) ? Math.max(0, value.timeoutMs ?? value.deadlineMs) : null,
        elapsedMs: Number.isFinite(value?.elapsedMs ?? value?.durationMs) ? Math.max(0, value.elapsedMs ?? value.durationMs) : null,
        durationMs: Number.isFinite(value?.durationMs ?? value?.elapsedMs) ? Math.max(0, value.durationMs ?? value.elapsedMs) : null,
        deadlineOverrunMs: Number.isFinite(value?.deadlineOverrunMs) ? Math.max(0, value.deadlineOverrunMs) : null,
        phase: ['request', 'response', 'validation', 'complete'].includes(value?.phase) ? value.phase : null,
        pendingStage: ['request_prepared', 'fetch_call_start', 'fetch_called', 'response_headers', 'response_body', 'complete', 'aborted'].includes(value?.pendingStage) ? value.pendingStage : null,
        lastSuccessfulStage: ['request_prepared', 'fetch_called', 'response_headers', 'response_body', 'validated'].includes(value?.lastSuccessfulStage) ? value.lastSuccessfulStage : null,
        timeoutOrigin: value?.timeoutOrigin === 'vector_api_deadline' ? value.timeoutOrigin : null,
        abortOrigin: ['caller_signal', 'client_abort_all', 'vector_api_deadline'].includes(value?.abortOrigin) ? value.abortOrigin : null,
        abortReason: ['stopped', 'superseded', 'chatChanged', 'userChanged', 'narrativeChanged', 'disabled', 'invalidated', 'timeout', 'indexReset', 'external'].includes(value?.abortReason) ? value.abortReason : null,
        result: ['running', 'succeeded', 'timeout', 'failed', 'cancelled'].includes(value?.result) ? value.result : null,
        errorCode: typeof value?.errorCode === 'string' && /^VECTOR_[A-Z0-9_]{1,80}$/u.test(value.errorCode) ? value.errorCode : null,
        networkCode: typeof value?.networkCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(value.networkCode) ? value.networkCode : null,
        httpStatus: Number.isSafeInteger(value?.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : null,
        providerRequestId: typeof value?.providerRequestId === 'string' && (/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value.providerRequestId)
          || /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u.test(value.providerRequestId)) ? value.providerRequestId : null,
        providerError: safeProviderErrorFields(value.providerError),
        fetchCallMs: Number.isFinite(value?.fetchCallMs) ? Math.max(0, value.fetchCallMs) : null,
        responseHeadersMs: Number.isFinite(value?.responseHeadersMs) ? Math.max(0, value.responseHeadersMs) : null,
        responseBodyMs: Number.isFinite(value?.responseBodyMs) ? Math.max(0, value.responseBodyMs) : null };
    };
    const syncRequestScope = () => {
      operation.requestAttempts = requestScope.requestAttempts.slice(0, 2);
      operation.requestCount = requestScope.requestCount;
      operation.retryOutcome = requestScope.retryOutcome;
      publish();
    };
    const sendQueryRequest = async () => {
      if (requestScope.requestAttempts.length >= 2) throw errorWith('VECTOR_QUERY_BUDGET_EXHAUSTED', '向量请求次数已达本轮上限。');
      const attemptIndex = requestScope.requestAttempts.length;
      requestScope.requestAttempts[attemptIndex] = { ...requestSnapshot({ timeoutMs: VECTOR_QUERY_TIMEOUT_MS, deadlineMs: VECTOR_QUERY_TIMEOUT_MS }), result: 'running', errorCode: null };
      operation.request = requestScope.requestAttempts[attemptIndex];
      syncRequestScope();
      const update = value => {
        const snapshot = requestSnapshot(value);
        const fetchStarted = value?.pendingStage === 'fetch_called' || value?.lastSuccessfulStage === 'fetch_called'
          || ['response_headers', 'response_body', 'complete'].includes(value?.pendingStage);
        if (fetchStarted && !requestScope.requestSent[attemptIndex]) { requestScope.requestSent[attemptIndex] = true; requestScope.requestCount++; }
        const previous = requestScope.requestAttempts[attemptIndex];
        requestScope.requestAttempts[attemptIndex] = { ...snapshot, result: previous.result ?? 'running', errorCode: previous.errorCode ?? null };
        operation.request = requestScope.requestAttempts[attemptIndex];
        requestDiagnostic = operation.request;
        syncRequestScope();
      };
      try {
        const vector = (await api.embed(requestConfig, [requestText], { signal: operation.controller.signal, timeoutMs: VECTOR_QUERY_TIMEOUT_MS,
          onProgress: update, onDiagnostic: update }))[0];
        requestScope.requestAttempts[attemptIndex] = { ...requestScope.requestAttempts[attemptIndex], result: 'succeeded', errorCode: null };
        operation.request = requestScope.requestAttempts[attemptIndex]; requestDiagnostic = operation.request; syncRequestScope();
        return vector;
      } catch (error) {
        if (!requestScope.requestSent[attemptIndex] && (requestScope.requestAttempts[attemptIndex].pendingStage === 'fetch_called'
          || requestScope.requestAttempts[attemptIndex].lastSuccessfulStage === 'fetch_called')) { requestScope.requestSent[attemptIndex] = true; requestScope.requestCount++; }
        const errorCode = /^VECTOR_[A-Z0-9_]{1,80}$/u.test(error?.code ?? '') ? error.code : null;
        const result = error?.code === 'VECTOR_TIMEOUT' ? 'timeout' : error?.code === 'VECTOR_ABORTED' ? 'cancelled' : 'failed';
        requestScope.requestAttempts[attemptIndex] = { ...requestScope.requestAttempts[attemptIndex], result, errorCode };
        operation.request = requestScope.requestAttempts[attemptIndex]; requestDiagnostic = operation.request;
        if (result === 'cancelled') requestScope.retryOutcome = 'cancelled';
        if (attemptIndex > 0) {
          requestScope.retryOutcome = result === 'cancelled' ? 'cancelled' : 'retry_failed';
          if (result !== 'cancelled') requestScope.terminalCode = errorCode ?? 'VECTOR_CONNECTION_FAILED';
        }
        else if (result === 'failed') requestScope.terminalCode = errorCode ?? 'VECTOR_CONNECTION_FAILED';
        syncRequestScope();
        throw error;
      }
    };
    try {
      step('configIdentity');
      const config = configProvider();
      if (!config || !isEnabled()) return complete('disabled');
      if (operation.controller.signal.aborted) return complete('cancelled');
      const signature = JSON.stringify(config), modelKey = await hash(configKey(config));
      const key = warmKey(ownerKey(source, modelKey), signature, account);
      requestConfig = config;
      if (changed(signature)) return complete('changed');
      if (cached?.key !== key) {
        step('indexLoad');
        // 索引读取单独受十五秒 deadline 约束；这不是向量 API timeout。
        let timer, onAbort, reason = 'complete';
        const lease = load(source, config, modelKey, 'query', { diagnostic: operation, account });
        const due = lease.line && lease.line.now() + INDEX_LOAD_TIMEOUT_MS;
        lease.line?.event(lease.id, 'deadline', { due, waiter: operation.loadWaiter });
        try {
          await Promise.race([lease.promise, new Promise((_, reject) => {
            onAbort = () => { reason = 'cancelled'; reject(errorWith('VECTOR_ABORTED', '向量请求已取消。')); };
            if (operation.controller.signal.aborted) onAbort(); else operation.controller.signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => {
              reason = 'timeout';
              lease.line?.event(lease.id, 'timeout', { due, lateMs: Math.round((lease.line.now() - due) * 1000) / 1000 });
              reject(errorWith('VECTOR_INDEX_LOAD_TIMEOUT', '向量索引读取超时。'));
            }, INDEX_LOAD_TIMEOUT_MS);
          })]);
        } finally {
          clearTimeout(timer); operation.controller.signal.removeEventListener('abort', onAbort);
          lease.leave(reason, work);
        }
        if (changed(signature)) return complete('changed');
        if (cached?.key !== key) {
          if (operation.load?.exitReason !== 'readFailed') finishStep();
          else operation.errorCode = operation.load.backendCode;
          return complete('unavailable');
        }
      } else {
        operation.indexMemoryHit = true;
        operation.loadId = cached.loadId;
        timelineFor(source)?.event(cached.loadId, 'hit', { purpose: 'query' });
      }
      // A request continues against the index it loaded, even if another target replaces the single warm slot.
      const indexSnapshot = cached;
      const indexDimensions = indexSnapshot.dimensions;
      operation.totalIndexRows = indexSnapshot.rows.length;
      step('eligibility');
      const rawFor = queryRawSource(source.rawSources ?? [], ttDaily() && indexSnapshot.rows.length >= 1024);
      const covered = new Set(source.bodyMatch?.recentBodyFloorIds ?? source.bodyMatch?.coveredFloorIds ?? []);
      const eligible = eligibleFloorMemoryIds ? new Set(eligibleFloorMemoryIds) : null;
      // 已发布的摘要向量可解码，但不能成为新一轮查询候选。
      const inScope = row => {
        if (!rawWitnessShape(row.witness)) return false;
        const raw = rawFor(row.witness);
        return Boolean(raw && !covered.has(row.witness.floorId) && (!eligible || eligible.has(raw.floorMemoryId)));
      };
      let rows;
      if (ttDaily() && indexSnapshot.rows.length >= 1024 && globalThis.document?.hidden === false) {
        // Snapshot exactly the same source/eligibility sets. Preserve order,
        // recheck ownership at every new async boundary and before sending.
        const resume = scanTurn();
        let begin = Date.now();
        rows = [];
        for (let i = 0; i < indexSnapshot.rows.length; i++) {
          const row = indexSnapshot.rows[i];
          if (inScope(row)) rows.push(row);
          if (i % 256 === 255 && Date.now() - begin >= 6) {
            const start = Date.now();
            await resume();
            begin = Date.now();
            if (reportTiming) operation.timings.eligibilityYieldMs = (operation.timings.eligibilityYieldMs ?? 0) + Math.max(0, begin - start);
            if (changed(signature)) return complete('changed');
          }
        }
      } else rows = indexSnapshot.rows.filter(inScope);
      operation.eligibleRows = rows.length;
      if (changed(signature)) return complete('changed');
      if (!rows.length) return complete('unindexed');
      const text = vectorQueryText(queryContext);
      requestText = text;
      const reused = lastQuery?.key === key && lastQuery.text === text;
      let vector;
      if (reused) {
        step('queryCache'); operation.cached = true; vector = lastQuery.vector; finishStep(); publish();
      } else {
        if (requestScope.terminalCode) {
          operation.errorCode = requestScope.terminalCode;
          if (requestScope.terminalCode === 'VECTOR_TIMEOUT') operation.timeoutOrigin = 'api';
          const result = complete(requestScope.terminalCode === 'VECTOR_TIMEOUT' ? 'timeout' : 'error');
          return { ...result, diagnostic: { ...result.diagnostic, status: requestScope.terminalCode } };
        }
        if (requestScope.requestCount >= 2) {
          requestScope.retryOutcome = 'budget_exhausted'; syncRequestScope();
          operation.errorCode = 'VECTOR_QUERY_BUDGET_EXHAUSTED';
          const result = complete('error');
          return { ...result, diagnostic: { ...result.diagnostic, status: 'VECTOR_QUERY_BUDGET_EXHAUSTED' } };
        }
        step('queryRequest');
        // 浏览器 fetch 没有 body-sent 信号：只报告生产 client 可见的调用与响应边界。
        // 同一 signal 是整轮召回的预算边界；内层超时最多补发一次，外层重算不能重置次数。
        try { vector = await sendQueryRequest(); }
        catch (error) {
          if (error?.code !== 'VECTOR_TIMEOUT') throw error;
          if (changed(signature)) {
            requestScope.retryOutcome = 'cancelled'; syncRequestScope();
            return complete(operation.controller.signal.aborted ? 'cancelled' : 'changed');
          }
          if (requestScope.requestCount >= 2) {
            requestScope.retryOutcome = 'budget_exhausted'; syncRequestScope();
            operation.errorCode = 'VECTOR_QUERY_BUDGET_EXHAUSTED';
            const result = complete('error');
            return { ...result, diagnostic: { ...result.diagnostic, status: 'VECTOR_QUERY_BUDGET_EXHAUSTED' } };
          }
          requestScope.retryOutcome = 'retrying'; syncRequestScope();
          if (changed(signature)) {
            requestScope.retryOutcome = 'cancelled'; syncRequestScope();
            return complete(operation.controller.signal.aborted ? 'cancelled' : 'changed');
          }
          try { vector = await sendQueryRequest(); requestScope.retryOutcome = 'retry_succeeded'; syncRequestScope(); }
          catch (retryError) {
            requestScope.retryOutcome = retryError?.code === 'VECTOR_ABORTED' ? 'cancelled' : 'retry_failed'; syncRequestScope();
            if (retryError?.code !== 'VECTOR_ABORTED') requestScope.terminalCode = /^VECTOR_[A-Z0-9_]{1,80}$/u.test(retryError?.code ?? '') ? retryError.code : 'VECTOR_CONNECTION_FAILED';
            throw retryError;
          }
        }
        if (changed(signature)) return complete('changed');
        finishStep();
      }
      if (changed(signature)) return complete('changed');
      if (vector.length !== indexDimensions) return complete('dimensionMismatch');
      if (!reused) lastQuery = { key, text, vector };
      step('scoring');
      const scored = [];
      // Keep every 256-row checkpoint and a regular timer turn between scheduler continuations.
      const turn = ttDaily() && rows.length >= 1024 ? scanTurn() : null;
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        let score = 0;
        for (let dimension = 0; dimension < vector.length; dimension += 1) score += vector[dimension] * row.vector[dimension];
        scored.push({ ...row, score });
        if (index % 256 === 255) {
          const pauseStart = reportTiming && Date.now();
          if (turn) await turn();
          else await new Promise(resolve => setTimeout(resolve, 0));
          if (reportTiming) operation.timings.scoringYieldMs = (operation.timings.scoringYieldMs ?? 0) + Math.max(0, Date.now() - pauseStart);
          if (changed(signature)) return complete('changed');
        }
      }
      scored.sort((a, b) => b.score - a.score || a.witness.assistantSeq - b.witness.assistantSeq || a.witness.offset - b.witness.offset);
      step('witnessVerification');
      const candidates = [];
      for (const row of scored.slice(0, 12)) {
        const raw = rawFor(row.witness);
        const text = raw.canonicalContent.slice(row.witness.offset, row.witness.offset + row.witness.length);
        if (await hash(text) !== row.witness.textFingerprint) continue;
        candidates.push({ text, witness: bindRawWitness(raw, row.witness), similarity: row.score });
      }
      if (changed(signature)) return complete('changed');
      operation.candidateCount = candidates.length;
      return complete(reused ? 'cached' : 'ready', candidates);
    } catch (error) {
      const code = String(error?.code ?? '');
      if (code === 'VECTOR_INDEX_LOAD_TIMEOUT') operation.timeoutOrigin = 'index_load';
      else if (code === 'VECTOR_TIMEOUT' || operation.request?.timeoutOrigin === 'vector_api_deadline') operation.timeoutOrigin = 'api';
      const status = code === 'VECTOR_INDEX_LOAD_TIMEOUT' || code === 'VECTOR_TIMEOUT' ? 'timeout'
        : code === 'VECTOR_ABORTED' ? 'cancelled' : code.startsWith('VECTOR_') ? 'error' : 'unavailable';
      operation.errorCode = diagnosticCode(code) ?? operation.load?.backendCode ?? null;
      const result = complete(status);
      return code.startsWith('VECTOR_') ? { ...result, diagnostic: { ...result.diagnostic, status: code } } : result;
    } finally {
      signal?.removeEventListener('abort', abortQuery);
      if (queryOperation === operation) queryOperation = null; notify({});
    }
  }
  return Object.freeze({
    getCurrentChatId: () => identityProvider?.()?.chatId ?? null,
    // Residency is not query readiness. Never return a key, owner or config.
    recallIndexSample: chatId => loading?.chatId===chatId && !loading.invalid ? {index:'loading',load:loading.id}
      : cached?.chatId===chatId ? {index:'resident',load:cached.loadId} : {index:'absent'},
    ...(loadExperiment && { prewarm }),
    // Incremental builds use committed memory, never the current host body.
    // A concurrent query or a manual build still owns its normal protection.
    isIncrementalOnly: () => Boolean(updating && !active && !queryOperation),
    getActivityState: () => ({ busy: Boolean(active || updating || loading || queryOperation), phase: queryOperation ? 'selecting' : active || updating ? 'building' : loading ? 'loading' : null }),
    build, rebuild: options => build({ ...options, rebuild: true }), updateIncrementally, query, readIndexStatus, getState: () => ({ ...state, active: Boolean(active || updating && state.status === 'building'), updating: Boolean(updating), background: Boolean(updating && state.status === 'building'), query: querySnapshot }), subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
    cancelIncrementally,
    invalidateLocalCache: identity => vectorCache?.invalidateIdentity(identity),
    copyPrefix,
    getResumableShardIds,
    abortAll({ userInitiated = false } = {}) {
      const pending = queryOperation;
      if (pending) {
        pending.status = 'cancelled'; pending.errorCode = 'VECTOR_ABORTED'; pending.abortOrigin = 'client_abort_all'; pending.abortReason = 'indexReset';
        pending.controller.abort('indexReset'); pending.publishTerminal?.();
      }
      if (updating) {
        updating.userCancelled = userInitiated === true;
        updating.controller.abort('indexReset');
      }
      if (active) active.userCancelled = userInitiated === true;
      const keepProgress = userInitiated && Boolean(active || updating);
      epoch += 1; active?.controller.abort('indexReset');
      if (loading) { loading.invalid = 'epoch'; loading.wake?.(); }
      invalidate('epoch');
      notify({ status: 'idle', ...(keepProgress ? {} : { completed: 0, total: 0, buildDiagnostic: null, buildTarget: null }), error: null, background: false, cancelled: true, userCancelled: userInitiated === true });
    },
  });
}
