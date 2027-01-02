import { observeStalls } from './tt-timing.js';
import { API_BASE, NAMESPACE } from './constants.js';
import { createTauriBackendFetch, isTauriTavern } from './tauri-backend.js';
import { selectedCollection } from './solo-target.js';

const DEFAULT_TIMEOUT_MS = 15000;
// Limit the TT FIFO wait separately for summary checks and time maintenance.
// Web Locks, hashing and native work still share the original request budget.
const MAINTENANCE_QUEUE_LIMIT_MS = 45000;
const BATCH_WRITE_LIMIT = 64, BATCH_WRITE_BYTES = 1048576;
// Only the current package is serialized while walking the caller's existing records.
export function* recordWriteBatches(records) {
  const encoder = new TextEncoder(), overhead = encoder.encode('{"records":[]}').length;
  let group = [], size = overhead;
  for (const item of records) {
    const bytes = encoder.encode(JSON.stringify(item)).length;
    if (group.length && (group.length === BATCH_WRITE_LIMIT || size + 1 + bytes > BATCH_WRITE_BYTES)) {
      yield { records: group, single: false }; group = []; size = overhead;
    }
    if (overhead + bytes > BATCH_WRITE_BYTES) { yield { records: [item], single: true }; continue; }
    size += bytes + (group.length ? 1 : 0); group.push(item);
  }
  if (group.length) yield { records: group, single: false };
}

const RECORD_TYPE_PREFIXES = Object.freeze([
  ['v3-floor-', 'floor'], ['v3-run-', 'run'], ['v3-checkpoint-', 'checkpoint'],
  ['v3-entity-', 'entity'], ['v3-baseline-', 'baseline'], ['v3-state-delta-', 'stateDelta'],
  ['v3-current-state-', 'currentState'], ['v3-index-', 'index'],
]);
const ACTION_FOR_METHOD = Object.freeze({ GET: '读取记忆', POST: '读取记忆', PUT: '保存记忆', DELETE: '删除记忆' });
function safeError(status, action) {
  return Object.assign(new Error(`${action}失败（HTTP ${status}）。`), { code: 'BACKEND_HTTP' });
}
function shortDiagnosticText(value, limit) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
  return text || undefined;
}
function timeoutError(action = null) {
  const message = action
    ? `${action}超时，请稍后重试。`
    : '后端请求超时';
  const error = new Error(message); error.name = 'TimeoutError'; error.code = 'BACKEND_TIMEOUT'; return error;
}
// Fetch receives one complete body (without streaming-duplex); the shared abort also cancels preparation.
async function gzipRequestBody(bytes, signal) {
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  const reader = stream.getReader(), chunks = [];
  const cancel = () => { reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    let size = 0;
    while (true) {
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.byteLength;
    }
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const compressed = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { compressed.set(chunk, offset); offset += chunk.byteLength; }
    return compressed;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}
function recordTypeFromId(recordId) {
  const value = String(recordId);
  if (value === 'v3-root') return 'root';
  if (value === 'self-use-memory-transfer-rollback-v1') return 'memoryTransferRollback';
  if (value === 'v3-people-workspace') return 'peopleWorkspace';
  if (value.startsWith('binding-')) return 'binding';
  if (value.startsWith('v3-floor-memory-')) return 'floorMemory';
  return RECORD_TYPE_PREFIXES.find(([prefix]) => value.startsWith(prefix))?.[1] ?? 'unknown';
}

export function createBackendClient({ fetchImpl, headers = () => ({}), baseUrl = API_BASE, timeoutMs = DEFAULT_TIMEOUT_MS, listTimeoutMs = 120000 } = {}) {
  // TT routing is limited to the default transport so injected and custom HTTP clients retain ownership.
  const defaultTransport = !fetchImpl && baseUrl === API_BASE;
  const useTauri = defaultTransport && isTauriTavern();
  fetchImpl ??= useTauri ? createTauriBackendFetch() : globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch 不可用');
  // The native TT bridge, injected fetch clients, and custom endpoints keep their JSON transport contract.
  const allowGzipPut = defaultTransport && !useTauri;
  const diagnostic = { sinceClientCreatedRequestCounts: { get: 0, put: 0, delete: 0 }, latestRead: null, latestWrite: null, lastFailure: null };
  // Only the most recent operation in each known class, with no record IDs or payloads.
  const recallIO = {};
  // Keep only the latest TT root, timeout and batch-delayed summary check.
  // A late native completion updates its own trace, never a newer request.
  let rootSequence = 0, latestRootRead, timedOutRootRead, queuedSummaryRootRead;
  function traceStorage(startedAt, budgetMs, commit, timeOperation, summaryOperation, recallRoot) {
    const visibility = () => globalThis.document?.visibilityState ?? 'unknown';
    const clock = () => globalThis.performance?.now?.() ?? Date.now();
    const start = clock();
    const operation = timeOperation || summaryOperation;
    const data = { ...(operation ? { operation } : { requestId: ++rootSequence }),
      startedAt, budgetMs, deadlineAt: startedAt + budgetMs,
      visibilityStart: visibility() };
    const stop = observeStalls(data);
    if (commit && !operation) data.commit = commit.root();
    if (!operation) {
      latestRootRead = data;
      recallRoot?.('start', 0, data.requestId);
    }
    let queue;
    const mark = (name, ahead) => {
      if (name === 'fullPageSkip' || name === 'pageReuse' || name === 'pageProbe') {
        data[name] = (data[name] ?? 0) + 1;
        return;
      }
      if (name === 'queued') { queue = ahead; data.queueAtStart = ahead(); }
      if (name === 'timer' && queue) data.queueAtTimeout = queue();
      if (name === 'settled') { stop(); queue = null; }
      data[name + 'Ms'] = Math.max(0, Math.round(clock() - start));
      recallRoot?.(name, data[name + 'Ms'], name === 'queued' ? data.queueAtStart : undefined);
      data[name + 'Visibility'] = visibility();
      if (name === 'timer') {
        data.firedAt = Date.now();
        data.lateMs = Math.max(0, data.timerMs - (data.effectiveBudgetMs ?? budgetMs));
        if (summaryOperation) recallIO.timedOutSummaryWrite = data;
        else if (timeOperation) {
          recallIO.timedOutTime = data;
          if (recallIO.queuedTime === data) delete recallIO.queuedTime;
        } else timedOutRootRead = data;
      }
    };
    return { data, mark, elapsed: () => Math.max(0, clock() - start) };
  }
  let diagnosticSequence = 0;
  let capabilities = null;
  let capabilityRequest = null;
  let batchWriteCapabilityRequest = null;
  const finishDiagnostic = (requestDiagnostic, startedAt, outcome, { httpStatus, code, backendError, backendMessage, transport } = {}) => {
    if (!requestDiagnostic) return;
    const record = {
      sequence: ++diagnosticSequence,
      ...(requestDiagnostic.requestId ? { requestId: requestDiagnostic.requestId } : {}),
      method: requestDiagnostic.method,
      recordType: requestDiagnostic.recordType,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      completedAt: new Date().toISOString(),
      outcome,
      ...(Number.isSafeInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
      ...(['BACKEND_TIMEOUT', 'BACKEND_NETWORK'].includes(code) ? { code } : {}),
      ...(backendError ? { backendError } : {}),
      ...(backendMessage ? { backendMessage } : {}),
      ...(requestDiagnostic.method === 'PUT' && transport ? {
        bodyBytes: transport.bodyBytes,
        ...(Number.isSafeInteger(transport.encodedBodyBytes) ? { encodedBodyBytes: transport.encodedBodyBytes } : {}),
        ...(transport.contentEncoding ? { contentEncoding: transport.contentEncoding } : {}),
      } : {}),
    };
    diagnostic[requestDiagnostic.method === 'GET' || requestDiagnostic.method === 'POST' ? 'latestRead' : 'latestWrite'] = record;
    if (outcome !== 'success') diagnostic.lastFailure = record;
    const { timeRead, ttCommit, timeWrite } = requestDiagnostic;
    const kind = timeRead ? 'timeRead' : timeWrite ? 'timeWrite' : ttCommit?.kind;
    if (['timeRead', 'timeWrite', 'cse', 'memory'].includes(kind)) {
      recallIO[kind] = { sequence: record.sequence, startedAt, elapsedMs: record.elapsedMs, method: record.method, outcome,
        ...(timeRead && { id: timeRead.id, owner: timeRead.owner }) };
    }
  };
  const request = async (path, options = {}, requestDiagnostic = null, requestTimeoutMs = timeoutMs, responseProvider = fetchImpl) => {
    const startedAt = Date.now();
    const action = requestDiagnostic ? ACTION_FOR_METHOD[requestDiagnostic.method] ?? null : null;
    let http400Diagnostic = null;
    let fetchFailed = false;
    if (requestDiagnostic) {
      const method = requestDiagnostic.method.toLowerCase();
      diagnostic.sinceClientCreatedRequestCounts[method] ??= 0;
      diagnostic.sinceClientCreatedRequestCounts[method] += 1;
    }
    const controller = new AbortController(), outerSignal = options.signal; let timedOut = false;
    const abortFromOuter = () => controller.abort(outerSignal?.reason);
    if (outerSignal?.aborted) abortFromOuter(); else outerSignal?.addEventListener?.('abort', abortFromOuter, { once: true });
    const budget = Math.max(1, Number(requestTimeoutMs) || DEFAULT_TIMEOUT_MS);
    const timeOperation = useTauri && requestDiagnostic?.timeOperation;
    const summaryOperation = useTauri && requestDiagnostic?.summaryOperation;
    const rootRead = useTauri && requestDiagnostic?.method === 'GET' && requestDiagnostic.recordType === 'root';
    const trace = rootRead || timeOperation || summaryOperation ? traceStorage(startedAt, budget, requestDiagnostic.ttCommit,
      timeOperation, summaryOperation, rootRead ? requestDiagnostic.ttRecallRoot : undefined) : null;
    if (rootRead) requestDiagnostic.requestId = trace.data.requestId;
    const expire = () => {
      if (controller.signal.aborted) return;
      timedOut = true;
      trace?.mark('timer');
      controller.abort();
    };
    let timer = setTimeout(expire, budget);
    const setStorageDeadline = (limitMs, elapsed) => {
      trace.data.effectiveBudgetMs = limitMs;
      trace.data.deadlineAt = startedAt + limitMs;
      clearTimeout(timer);
      timer = setTimeout(expire, Math.ceil(limitMs - elapsed));
    };
    let batchQueuedAt;
    let transport = null;
    try {
      const requestOptions = { ...options };
      if (useTauri && requestDiagnostic?.method === 'GET') {
        requestOptions.ttReadType = requestDiagnostic.timeRead ? 'time' : requestDiagnostic.recordType;
      }
      if (trace) requestOptions[rootRead ? 'ttRootMark' : summaryOperation ? 'ttSummaryWriteMark' : 'ttTimeMark'] = (phase, ahead) => {
        if (timeOperation) requestDiagnostic.timeRead?.mark?.(phase, ahead);
        trace.mark(phase, ahead);
        const data = trace.data;
        if (controller.signal.aborted || data.settledMs != null) return;
        // Queue credit applies only when every earlier entry is a batch read.
        // In particular, a queued write stays in the original slot with its CAS.
        if (phase === 'queued' && (requestDiagnostic.summaryCheck || timeOperation) && budget === DEFAULT_TIMEOUT_MS) {
          const { counts } = data.queueAtStart;
          if (requestDiagnostic.summaryCheck) data.summaryCheck = true;
          if (counts.batchRead && Object.keys(counts).length === 1) {
            batchQueuedAt = trace.elapsed();
            if (batchQueuedAt >= budget) return expire();
            if (timeOperation) recallIO.queuedTime = data;
            else queuedSummaryRootRead = data;
            data.queueLimitMs = MAINTENANCE_QUEUE_LIMIT_MS;
            setStorageDeadline(MAINTENANCE_QUEUE_LIMIT_MS, batchQueuedAt);
          }
        }
        if (phase === 'dequeued' && batchQueuedAt != null) {
          const elapsed = trace.elapsed();
          if (elapsed >= MAINTENANCE_QUEUE_LIMIT_MS) return expire();
          data.queueCreditMs = Math.max(0, Math.floor(elapsed - batchQueuedAt));
          setStorageDeadline(budget + data.queueCreditMs, elapsed);
        }
        if (phase === 'entered') {
          const elapsed = trace.elapsed();
          if (elapsed >= (data.effectiveBudgetMs ?? budget)) return expire();
          if (batchQueuedAt != null || timeOperation || summaryOperation) return;
          if (!data.queueAtStart?.first || budget !== DEFAULT_TIMEOUT_MS) return;
          const credit = Math.min(budget, Math.max(0, data.dequeuedMs - data.queuedMs));
          if (!credit) return;
          data.queueCreditMs = credit;
          setStorageDeadline(budget + credit, elapsed);
        }
        // A stalled WebView can deliver a completion before an overdue timer.
        if ((phase === 'nativeStart' || phase === 'nativeEnd' || phase === 'beforeWrite' || phase === 'beforeNativePut')
          && trace.elapsed() >= (data.effectiveBudgetMs ?? budget)) expire();
      };
      if (!trace && useTauri && requestDiagnostic?.method === 'GET' && requestDiagnostic.timeRead) requestOptions.ttTimeMark = requestDiagnostic.timeRead.mark;
      const requestHeaders = { Accept: 'application/json', ...(useTauri ? {} : headers()), ...(options.body ? { 'Content-Type': 'application/json' } : {}) };
      if (requestDiagnostic?.method === 'PUT' && typeof options.body === 'string') {
        const bytes = new TextEncoder().encode(options.body);
        transport = { bodyBytes: bytes.byteLength };
        if (allowGzipPut && bytes.byteLength >= 32 * 1024 && typeof CompressionStream === 'function') {
          try {
            const compressed = await gzipRequestBody(bytes, controller.signal);
            if (controller.signal.aborted) throw controller.signal.reason ?? new DOMException('Aborted', 'AbortError');
            if (compressed.byteLength < bytes.byteLength) {
              requestOptions.body = compressed;
              requestHeaders['Content-Encoding'] = 'gzip';
              transport = { bodyBytes: bytes.byteLength, encodedBodyBytes: compressed.byteLength, contentEncoding: 'gzip' };
            }
          } catch (error) {
            // Only compression preparation may fall back; cancellation keeps the shared request deadline authoritative.
            if (controller.signal.aborted) throw error;
          }
        }
        if (!transport.contentEncoding) transport = { bodyBytes: bytes.byteLength, encodedBodyBytes: bytes.byteLength, contentEncoding: 'identity' };
      }
      if (controller.signal.aborted) throw controller.signal.reason ?? new DOMException('Aborted', 'AbortError');
      let response;
      try {
        // Count dispatched vector storage calls here, after batching or single-read fallback.
        requestDiagnostic?.ttVector?.add(requestDiagnostic.method === 'PUT' ? 'storageWriteCalls' : 'storageReadCalls');
        response = await responseProvider(`${baseUrl}${path}`, { ...requestOptions, signal: controller.signal, headers: requestHeaders });
      } catch (error) {
        fetchFailed = true;
        throw error;
      }
      if (!response.ok) {
        if (response.status === 400 && requestDiagnostic) {
          try {
            const body = await response.json();
            if (body && typeof body === 'object' && !Array.isArray(body)) {
              http400Diagnostic = {
                backendError: shortDiagnosticText(body.error, 80),
                backendMessage: shortDiagnosticText(body.message, 180),
              };
            }
          } catch { /* 保留原始 HTTP 400；诊断响应可能不是 JSON。 */ }
        }
        const error = safeError(response.status, action ?? '请求'); error.status = response.status; throw error;
      }
      const body = await response.json();
      finishDiagnostic(requestDiagnostic, startedAt, 'success', { transport });
      return body;
    } catch (error) {
      if (timedOut) {
        const timeout = timeoutError(action);
        if (summaryOperation) {
          requestDiagnostic.timedOutSummaryWrite = trace.data;
          Object.assign(timeout, { failureSource: 'backend', recordType: requestDiagnostic.recordType });
        }
        if (timeOperation && requestDiagnostic.timeWrite) {
          timeout.ttWriteSubmitted = trace.data.packedInsertMs != null
            ? trace.data.nativePutStartMs != null : trace.data.writeStartMs != null;
          if (!timeout.ttWriteSubmitted) trace.data.verification = 'notSubmitted';
          else Object.defineProperty(timeout, 'ttVerification', { value: status => {
            if (['pending','confirmed','cancelled','missing','mismatch','readFailed'].includes(status)) trace.data.verification = status;
          } });
        }
        finishDiagnostic(requestDiagnostic, startedAt, 'timeout', { code: timeout.code, transport });
        throw timeout;
      }
      if (Number.isSafeInteger(error?.status)) finishDiagnostic(requestDiagnostic, startedAt, 'httpError', { httpStatus: error.status, ...(error.status === 400 ? http400Diagnostic : {}), transport });
      else finishDiagnostic(requestDiagnostic, startedAt, outerSignal?.aborted ? 'aborted' : 'failure', { ...(action && fetchFailed && error?.name === 'TypeError' && !outerSignal?.aborted ? { code: 'BACKEND_NETWORK' } : {}), transport });
      if (action && fetchFailed && !useTauri && error?.name === 'TypeError' && !outerSignal?.aborted) {
        const failure = new Error(`${action}失败，无法连接记忆存储服务。请稍后重试。`, { cause: error });
        failure.name = error?.name ?? 'Error';
        failure.code = 'BACKEND_NETWORK';
        throw failure;
      }
      throw error;
    }
    finally { clearTimeout(timer); trace?.mark('settled'); outerSignal?.removeEventListener?.('abort', abortFromOuter); }
  };
  const collectionKey = collection => `/v1/records/${encodeURIComponent(NAMESPACE)}/${encodeURIComponent(collection)}`;
  const key = (collection, recordId) => `${collectionKey(collection)}/${encodeURIComponent(recordId)}`;
  const recordIdsKey = collection => `/v1/record-ids/${encodeURIComponent(NAMESPACE)}/${encodeURIComponent(collection)}`;
  const recordBatchKey = collection => `/v1/record-batch/${encodeURIComponent(NAMESPACE)}/${encodeURIComponent(collection)}`;
  const negotiateCapabilities = async () => {
    if (capabilities) return capabilities;
    if (!capabilityRequest) {
      capabilityRequest = Promise.resolve().then(async () => { await client.health(); return capabilities; })
        .finally(() => { capabilityRequest = null; });
    }
    return capabilityRequest;
  };
  const batchResponse = (body, recordIds) => {
    if (!Array.isArray(body) || body.length !== recordIds.length) throw new Error('后端批量读取结果无效');
    return body.map((item, index) => {
      const recordId = recordIds[index];
      if (!item || item.recordId !== recordId || ![200, 404, 500].includes(item.status)) throw new Error('后端批量读取结果无效');
      if (item.status === 200) {
        const envelope = item.envelope;
        if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !Number.isSafeInteger(envelope.revision) || !Object.hasOwn(envelope, 'data')) throw new Error('后端批量读取结果无效');
        return { recordId, status: 200, envelope };
      }
      if (typeof item.error !== 'string' || typeof item.message !== 'string') throw new Error('后端批量读取结果无效');
      return { recordId, status: item.status, error: item.error, message: item.message };
    });
  };
  const recordEnvelope = item => {
    if (item.status === 200) return { recordId: item.recordId, ...item.envelope };
    const error = safeError(item.status); error.status = item.status; throw error;
  };
  const client = {
    ...(useTauri ? { maintenance: fetchImpl.maintenance } : {}),
    async health({ signal } = {}) {
      const result = await request('/v1/health', { signal });
      if (!result?.ok || result.api?.current !== 1 || !result.api?.supported?.includes(1) || result.capabilities?.records !== true || result.capabilities?.optimisticRevision !== true) throw new Error('后端能力不兼容');
      capabilities = Object.freeze({ recordBatchRead: result.capabilities.recordBatchRead === true, recordBatchWrite: result.capabilities.recordBatchWrite === true, recordIdList: result.capabilities.recordIdList === true });
      return result;
    },
    async list(collection, { signal } = {}) { return request(collectionKey(collection), { signal }, { method: 'GET', recordType: 'collection' }, listTimeoutMs); },
    async listRecordIds(collection, { signal } = {}) {
      await negotiateCapabilities();
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      // A missing directory capability must never download all stored vectors.
      if (capabilities?.recordIdList !== true) return null;
      const ids = await request(recordIdsKey(collection), { signal }, { method: 'GET', recordType: 'collection' }, listTimeoutMs);
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('后端没有返回有效的记录 ID 清单');
      return ids;
    },
    async get(collection, recordId, { signal, ttCommit, timeRead, ttTimeIds, ttVector, summaryCheck, ttRecallRoot, ttShardMark, ttOpeningRoot } = {}) {
      // Do not extend either recall projection deadline, even on a shared read.
      const timeOperation = recordId === 'v3-time-head' && timeRead?.owner === 'time' ? 'headRead' : null;
      // Only the built-in TT adapter guarantees an eight-record read window.
      // Keep the head's deadline, cancellation and queue accounting.
      if (useTauri && timeOperation && ttTimeIds?.length && ttTimeIds.length < 8) {
        const recordIds = [recordId, ...ttTimeIds];
        const body = await request(recordBatchKey(collection), { method: 'POST', body: JSON.stringify({ recordIds }),
          signal, ttBatchSource: 'time' }, { method: 'POST', recordType: 'collection', timeRead, timeOperation });
        const [head, ...references] = batchResponse(body, recordIds);
        return { ...recordEnvelope(head), references };
      }
      return request(key(collection, recordId), { signal, ...(useTauri && ttShardMark && { ttShardMark }),
        ...(useTauri && ttOpeningRoot && recordId === 'v3-root' && { ttOpeningRoot: true }) }, { method: 'GET', ttCommit, timeRead, timeOperation, ttVector,
        summaryCheck, ttRecallRoot, recordType: recordTypeFromId(recordId) });
    },
    async getMany(collection, recordIds, { signal, negotiate = true, ttBatch, ttBatchSource, ttBatchType, timeRead, ttCommit, ttVector } = {}) {
      if (!Array.isArray(recordIds) || recordIds.length < 1 || recordIds.length > 64 || recordIds.some(id => typeof id !== 'string')) throw new TypeError('recordIds must contain 1..64 strings');
      if (negotiate) await negotiateCapabilities();
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      if (capabilities?.recordBatchRead) {
        ttBatch?.vectorPath?.('batch');
        const body = await request(recordBatchKey(collection), { method: 'POST', body: JSON.stringify({ recordIds }), signal,
          ...(useTauri && { ttBatch, ttBatchType, ttBatchSource: timeRead ? 'time' : ttBatchSource }) },
          { method: 'POST', recordType: 'collection', timeRead, ttCommit, ttVector }, listTimeoutMs);
        return batchResponse(body, recordIds);
      }
      ttBatch?.vectorPath?.('parallel');
      const results = new Array(recordIds.length); let cursor = 0, firstError = null;
      await Promise.all(Array.from({ length: Math.min(16, recordIds.length) }, async () => {
        while (!firstError && !signal?.aborted) {
          const index = cursor++; if (index >= recordIds.length) return;
          const recordId = recordIds[index];
          const single = ttBatch?.vectorPath && ttBatch.single?.();
          try { results[index] = { recordId, status: 200, envelope: await this.get(collection, recordId, {
            signal, ttVector, ...(single && { ttShardMark: single.mark }),
          }) }; }
          catch (error) {
            if (error?.status === 404 || error?.status === 500) results[index] = { recordId, status: error.status, error: error.status === 404 ? 'not_found' : 'storage_error', message: error.status === 404 ? 'Record not found' : 'Unable to read record' };
            else { firstError ??= error; return; }
          }
          finally { single?.finish(); }
        }
      }));
      if (firstError) throw firstError;
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      return results;
    },
    async *iterRecords(collection, { signal, requireStreaming = false, batchNativeReads = false } = {}) {
      if (typeof fetchImpl.iterRecords === 'function') {
        const source = fetchImpl.iterRecords(NAMESPACE, collection, { signal });
        try {
          const batched = (batchNativeReads || selectedCollection(collection)) && typeof source.nextBatch === 'function';
          while (true) {
            const next = await request(collectionKey(collection), { signal }, { method: 'GET', recordType: 'collection' }, timeoutMs,
              async (_url, options) => ({ ok: true, status: 200, json: () => batched ? source.nextBatch(options.signal) : source.next(options.signal) }));
            if (next.done) return;
            for (const value of batched ? next.value : [next.value]) {
              signal?.throwIfAborted();
              yield value;
            }
          }
        } finally { await source.return(); }
      }
      await negotiateCapabilities();
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      if (capabilities?.recordIdList !== true) {
        if (requireStreaming) throw new Error('当前记忆存储后端不支持分批读取，请更新白鸟数据后端后重试。');
        const records = await this.list(collection, { signal });
        if (!Array.isArray(records)) throw new Error('后端没有返回有效的记录清单');
        yield* records; return;
      }
      const ids = await request(recordIdsKey(collection), { signal }, { method: 'GET', recordType: 'collection' }, listTimeoutMs);
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('后端没有返回有效的记录 ID 清单');
      for (let offset = 0; offset < ids.length; offset += 64) {
        const batch = await this.getMany(collection, ids.slice(offset, offset + 64), { signal, ttBatchSource: 'listing' });
        for (const item of batch) yield recordEnvelope(item);
      }
    },
    async put(collection, recordId, data, expectedRevision, { signal, ttCoreProof, ttVector, ttTimeStore, ttSummaryWrite } = {}) {
      const timeOperation = !ttTimeStore ? null : recordId === 'v3-time-head' ? 'headWrite'
        : recordId.startsWith('v3-time-batch-') ? 'batchWrite' : null;
      const recordType = recordTypeFromId(recordId);
      const summaryOperation = useTauri && ttSummaryWrite === true && expectedRevision === 0
        && ['floorMemory','entity','currentState','index','run','checkpoint'].includes(recordType)
        && recordType === data?.recordType && data.schemaVersion === 3 && collection === 'chat-' + data.chatId
        && data.id && recordId.endsWith('-' + data.id) ? recordType + 'Write' : null;
      const diagnostic = { method: 'PUT', ttVector, timeOperation, timeWrite: recordId.startsWith('v3-time-'), recordType, summaryOperation };
      const body = JSON.stringify({ data, expectedRevision });
      try {
        return await request(key(collection, recordId), { method: 'PUT', body, signal,
          ...(useTauri && recordId === 'v3-root' && ttCoreProof ? { ttCoreProof } : {}) }, diagnostic);
      } catch (error) {
        const trace = diagnostic.timedOutSummaryWrite;
        if (!trace || error.code !== 'BACKEND_TIMEOUT') throw error;
        if (trace.nativePutStartMs == null || signal?.aborted) {
          trace.verification = signal?.aborted ? 'cancelled' : 'notSubmitted';
          throw error;
        }
        // Queue exactly one read behind the original immutable write. Reuse
        // only the identical first revision, still subject to store validation.
        trace.verification = 'pending';
        try {
          const saved = await client.get(collection, recordId, { signal });
          if (!signal?.aborted && saved.revision === 1 && JSON.stringify({ data: saved.data, expectedRevision }) === body) {
            trace.verification = 'confirmed';
            return saved;
          }
          trace.verification = signal?.aborted ? 'cancelled' : 'mismatch';
        } catch (verification) {
          trace.verification = signal?.aborted ? 'cancelled' : verification?.status === 404 ? 'missing' : 'readFailed';
        }
        throw error;
      }
    },
    async putMany(collection, records, { signal, negotiate = false, serialBudget = false } = {}) {
      if (!Array.isArray(records) || records.length < 1 || records.length > BATCH_WRITE_LIMIT
        || records.some(item => !item || typeof item.recordId !== 'string' || !Object.hasOwn(item, 'data') || !Number.isSafeInteger(item.expectedRevision) || item.expectedRevision < 0)
        || new Set(records.map(item => item.recordId)).size !== records.length) throw new TypeError('批量保存参数无效');
      const body = JSON.stringify({ records });
      if (new TextEncoder().encode(body).length > BATCH_WRITE_BYTES) throw new TypeError('批量保存超过1MiB');
      // A warm core cache can skip every batch read. Negotiate once for an explicit
      // multi-record save; a failed probe keeps subsequent packages on single CAS.
      if (negotiate && records.length > 1 && !capabilities) {
        batchWriteCapabilityRequest ??= negotiateCapabilities().catch(() => null);
        await batchWriteCapabilityRequest;
      }
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      if (capabilities?.recordBatchWrite !== true) return null;
      // 合并原本串行的两笔封存写入时，为同样的上传量保留原总时限。
      const writeTimeout = serialBudget && records.length === 2 ? timeoutMs * 2 : timeoutMs;
      const result = await request(recordBatchKey(collection), { method: 'PUT', body, signal }, { method: 'PUT', recordType: 'collection' }, writeTimeout);
      if (!Array.isArray(result) || result.length !== records.length) throw new Error('后端批量保存结果无效');
      for (let index = 0; index < result.length; index++) {
        const item = result[index];
        if (!item || item.recordId !== records[index].recordId || ![200, 400, 409, 500].includes(item.status)
          || (item.status === 200 ? !item.envelope || !Number.isSafeInteger(item.envelope.revision) || item.envelope.revision < 1 || !Object.hasOwn(item.envelope, 'data') : typeof item.error !== 'string' || typeof item.message !== 'string')) throw new Error('后端批量保存结果无效');
      }
      return result;
    },
    async remove(collection, recordId, expectedRevision, { signal } = {}) { return request(key(collection, recordId), { method: 'DELETE', body: JSON.stringify({ expectedRevision }), signal }, { method: 'DELETE', recordType: recordTypeFromId(recordId) }); },
    async removePermanent(collection, recordId, expectedRevision, { signal } = {}) { return request(`${key(collection, recordId)}/permanent`, { method: 'DELETE', body: JSON.stringify({ expectedRevision }), signal }, { method: 'DELETE', recordType: recordTypeFromId(recordId) }); },
    async collectExpiredTrash(namespace = NAMESPACE, { limit = 32, cursor = null, scanId = null, rebuildExpiryIndex = false, signal } = {}) {
      const path = `/v1/trash/${encodeURIComponent(namespace)}/collect-expired`;
      const body = { limit, cursor };
      if (useTauri && scanId !== null) {
        body.scanId = scanId;
        body.expiryIndex = rebuildExpiryIndex ? 'rebuild' : true;
      }
      return request(path, { method: 'POST', body: JSON.stringify(body), signal }, null, listTimeoutMs);
    },
    getDiagnosticSnapshot() {
      const copy = value => value ? { ...value } : null;
      return {
        sinceClientCreatedRequestCounts: { ...diagnostic.sinceClientCreatedRequestCounts },
        latestRead: copy(diagnostic.latestRead),
        latestWrite: copy(diagnostic.latestWrite),
        lastFailure: copy(diagnostic.lastFailure),
        ...(Object.keys(recallIO).length && { recallIO: structuredClone(recallIO) }),
        ...(latestRootRead ? { latestRootRead: copy(latestRootRead) } : {}),
        ...(timedOutRootRead ? { timedOutRootRead: copy(timedOutRootRead) } : {}),
        ...(queuedSummaryRootRead && queuedSummaryRootRead !== latestRootRead && queuedSummaryRootRead !== timedOutRootRead
          ? { queuedSummaryRootRead: copy(queuedSummaryRootRead) } : {}),
      };
    },
  };
  return client;
}
