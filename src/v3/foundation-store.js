import { annotateQianshiFollowingReviews } from './qianshi-domain.js';
import { isUuid, sha256 } from '../identity.js';
import { ttDaily } from '../tt-daily.js';
import { coreProof, loadTurns } from './tt-core-proof.js';
import { monotonic } from '../tt-timing.js';
import { selectedCollection } from '../solo-target.js';
import { recordWriteBatches } from '../backend-client.js';
import {
  validateFoundationCheckpoint,
  validateFoundationFloor,
  validateOpeningFloor,
  projectFloorPosition,
  validateFoundationFloorContent,
  verifyFrozenFloorContent,
  validateFoundationIndex,
  validateFoundationRoot,
  validateFoundationRun,
  sameFoundationRecordContent,
} from './foundation-schema.js';
import { reverseRefShardPrefix } from './foundation-domain.js';
import { LONG_LIST_SIZE, RECORD_BATCH_SIZE, yieldToHost } from './record-batches.js';
import { projectEntityFloorBounds, validateEntityRecord, validateFloorMemory, validateMemoryGraph, validateOpeningFloorMemory } from './memory-schema.js';
import { validateBaselineRecord, validateCurrentStateRecord, validateCseGraph, validateStateDeltaRecord } from './cse-schema.js';
import { migrationDescriptorRecordKey, validateMigrationDescriptor } from './migration-prefix.js';

export const V3_ROOT_RECORD_ID = 'v3-root';
export const V3_READ_MODES = Object.freeze({ full: 'full', runtime: 'runtime', projection: 'projection' });
const RECORD_PREFIX = Object.freeze({
  floor: 'v3-floor-',
  run: 'v3-run-',
  checkpoint: 'v3-checkpoint-',
  floorMemory: 'v3-floor-memory-',
  entity: 'v3-entity-',
  baseline: 'v3-baseline-',
  stateDelta: 'v3-state-delta-',
  currentState: 'v3-current-state-',
  migrationDescriptor: 'v3-migration-',
  index: 'v3-index-',
});
const CONFIRMED_CONTENT_TYPES = new Set(['floor', 'floorMemory', 'entity', 'baseline', 'stateDelta', 'currentState', 'migrationDescriptor']);
const CACHED_CONTENT_TYPES = new Set(['floor', 'floorMemory', 'entity', 'stateDelta', 'index']);
const READ_CONCURRENCY = 16;

function fail(code) { throw Object.assign(new TypeError(code), { code }); }
function identity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isUuid(raw.chatId)) fail('V3_STORE_CONTEXT_INVALID');
  return Object.freeze({
    chatId: raw.chatId,
    hostChatId: String(raw.hostChatId ?? ''),
    characterLocator: String(raw.characterLocator ?? ''),
    personaLocator: String(raw.personaLocator ?? ''),
  });
}
function sameIdentity(left, right) {
  return left.chatId === right.chatId
    && left.hostChatId === right.hostChatId
    && left.characterLocator === right.characterLocator
    && left.personaLocator === right.personaLocator;
}
function validateEnvelope(envelope, validator, chatId, orderedBatch = false) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
    || !Number.isSafeInteger(envelope.revision) || envelope.revision < 1) fail('V3_STORE_ENVELOPE_INVALID');
  const options = { expectedChatId: chatId };
  if (orderedBatch && validator === validateFoundationFloor) validator = validateOpeningFloor;
  const record = orderedBatch && validator === validateFloorMemory
    ? validateOpeningFloorMemory(envelope.data, options)
    : { data: validator(envelope.data, options) };
  const value = { ...record, revision: envelope.revision,
    generationId: typeof envelope.generationId === 'string' ? envelope.generationId : null };
  Object.defineProperty(value, 'rawEnvelope', { value: envelope, enumerable: false });
  return Object.freeze(value);
}
function validatorFor(type) {
  const validator = { root: validateFoundationRoot, floor: validateFoundationFloor, floorMemory: validateFloorMemory, entity: validateEntityRecord, baseline: validateBaselineRecord, stateDelta: validateStateDeltaRecord, currentState: validateCurrentStateRecord, run: validateFoundationRun, checkpoint: validateFoundationCheckpoint, index: validateFoundationIndex, migrationDescriptor: validateMigrationDescriptor }[type];
  if (!validator) fail('V3_STORE_RECORD_TYPE_INVALID');
  return validator;
}
function recordKey(record) {
  if (record.recordType === 'root') return V3_ROOT_RECORD_ID;
  if (record.recordType === 'index') return `${RECORD_PREFIX.index}${record.kind}-${record.shard}-${record.id}`;
  if (record.recordType === 'migrationDescriptor') return migrationDescriptorRecordKey(record.id);
  const prefix = RECORD_PREFIX[record.recordType];
  if (!prefix) fail('V3_STORE_RECORD_TYPE_INVALID');
  return `${prefix}${record.id}`;
}
function sameJson(left, right) { return JSON.stringify(left) === JSON.stringify(right); }
function cacheWitness(root, rootEnvelope) {
  if (typeof rootEnvelope?.generationId !== 'string' || !root.headCheckpointId) return null;
  return Object.freeze({ formatVersion: 1, generationId: rootEnvelope.generationId, revision: rootEnvelope.revision,
    headCheckpointId: root.headCheckpointId, narrativeGeneration: root.narrativeGeneration,
    sourceSnapshotFingerprint: root.sourceSnapshotFingerprint });
}
function cacheRecordRefs(checkpoint, selectedIndexIds = checkpoint.producedRefs.indexes) {
  const refs = checkpoint.producedRefs;
  return {
    floor: refs.floors.map(id => `${RECORD_PREFIX.floor}${id}`),
    floorMemory: refs.floorMemories.map(id => `${RECORD_PREFIX.floorMemory}${id}`),
    entity: refs.entities.map(id => `${RECORD_PREFIX.entity}${id}`),
    stateDelta: refs.stateDeltas.map(id => `${RECORD_PREFIX.stateDelta}${id}`),
    index: selectedIndexIds,
  };
}

function manifestMatchesIndexes(root, indexes, indexKeys) {
  const expected = Object.fromEntries(Object.keys(root.indexManifest).map(kind => [kind, []]));
  for (let index = 0; index < indexes.length; index += 1) {
    const bucket = indexes[index].kind === 'reverseRef' ? 'reverseRef'
      : indexes[index].kind === 'entity' ? 'entity' : 'floor';
    expected[bucket].push(indexKeys[index]);
  }
  const allKeys = Object.values(root.indexManifest).flat();
  if (new Set(allKeys).size !== allKeys.length) return false;
  return Object.keys(expected).every(kind => {
    const actual = root.indexManifest[kind];
    return actual.length === expected[kind].length
      && actual.every(key => expected[kind].includes(key));
  });
}

function activeFloorViews(floors, indexes) {
  const locators = new Map();
  const sequences = new Map();
  for (const index of indexes) {
    for (const entry of index.entries) {
      for (const ref of entry.refs) {
        if (index.kind === 'floorOrder' && ref.itemId) {
          try {
            const locator = JSON.parse(ref.itemId);
            if (locator && typeof locator === 'object') { locators.set(ref.recordId, locator); sequences.set(ref.recordId, Number(entry.key)); }
          } catch { /* malformed locator hints are rejected by graph refs, then ignored as an optional overlay */ }
        }
      }
    }
  }
  const ordered = [...floors].sort((left, right) => (sequences.get(left.id) ?? left.assistantSeq) - (sequences.get(right.id) ?? right.assistantSeq));
  return ordered.map((floor, index) => projectFloorPosition(floor,
    sequences.get(floor.id) ?? index + 1, ordered[index - 1]?.id ?? null,
    locators.has(floor.id) ? { ...locators.get(floor.id) } : floor.hostLocator));
}

// The editor always receives its own writable view. All fields below these
// objects are scalar in the floor schema.
function editableFloor(floor) {
  const stability = { ...floor.stability };
  if (stability.proof) stability.proof = { ...stability.proof };
  return { ...floor, hostLocator: { ...floor.hostLocator }, content: { ...floor.content },
    stability, processing: { ...floor.processing } };
}

function buildReachableResult({
  openingGraph,
  root,
  rootRevision,
  checkpoint,
  runResult,
  floorResults,
  memoryResults,
  entityResults,
  baselineResult,
  deltaResults,
  currentStateResults,
  indexResults,
  indexesMissing = false,
  manifestNeedsReseal = false,
  indexesComplete,
  readMode,
  cseUnavailable = false,
  migrationDescriptor = undefined,
}) {
  const indexes = indexResults.filter(result => result.status === 'ready').map(result => result.data);
  const floors = openingGraph?.floors ?? activeFloorViews(floorResults.map(result => result.data), indexes);
  const floorMemories = memoryResults.map(result => result.data);
  const stateDeltas = deltaResults.map(result => result.data);
  return {
    status: indexesMissing || manifestNeedsReseal ? 'needsReseal' : 'ready',
    root,
    rootRevision,
    checkpoint,
    run: runResult.data,
    runRevision: runResult.revision,
    floors,
    floorRevisions: Object.fromEntries(floorResults.map(result => [result.data.id, result.revision])),
    floorMemories,
    memoryRevisions: Object.fromEntries(memoryResults.map(result => [result.data.id, result.revision])),
    entities: openingGraph?.entities ?? projectEntityFloorBounds(entityResults.map(result => result.data), floors, floorMemories, stateDeltas),
    entityRevisions: Object.fromEntries(entityResults.map(result => [result.data.id, result.revision])),
    baseline: baselineResult?.data ?? null,
    baselineRevision: baselineResult?.revision ?? null,
    stateDeltas,
    deltaRevisions: Object.fromEntries(deltaResults.map(result => [result.data.id, result.revision])),
    currentStates: currentStateResults.map(result => result.data),
    ...(migrationDescriptor ? { migrationDescriptor } : {}),
    currentStateRevisions: Object.fromEntries(currentStateResults.map(result => [result.data.id, result.revision])),
    indexes,
    indexesMissing: indexesMissing || manifestNeedsReseal,
    indexesComplete,
    readMode,
    ...(cseUnavailable ? { cseUnavailable: true } : {}),
  };
}

export async function reverseRefCandidateKeys(indexManifest, targetRecordId) {
  const prefix = await reverseRefShardPrefix(targetRecordId);
  const marker = `v3-index-reverseRef-${prefix}-`;
  return (Array.isArray(indexManifest?.reverseRef) ? indexManifest.reverseRef : [])
    .filter(key => String(key).startsWith(marker))
    .sort((left, right) => {
      const suffix = key => Number(String(key).slice(marker.length).split('-')[0]);
      return suffix(left) - suffix(right);
    });
}

export function createFoundationStore({ client, contextProvider, isEnabled = true, coreRecordCache = null } = {}) {
  if (typeof client?.get !== 'function' || typeof client?.put !== 'function') throw new TypeError('V3 store client 必须提供 get/put');
  if (typeof contextProvider !== 'function') throw new TypeError('V3 store contextProvider 必须是函数');
  const confirmedContent = new Map();
  const stagedCoreRecords = new Map();
  const identityViewBorrowers = new Map();
  const enabled = () => {
    try { return (typeof isEnabled === 'function' ? isEnabled() : isEnabled) === true; }
    catch { return false; }
  };
  const capture = () => identity(contextProvider());
  const collection = current => `chat-${current.chatId}`;
  const confirmedKey = (current, key) => `${collection(current)}\u0000${key}`;
  const stageCoreRecord = (current, key, recordType, envelope, cacheScope) => {
    if (!cacheScope || !CACHED_CONTENT_TYPES.has(recordType) || !envelope || typeof envelope.generationId !== 'string' || !Number.isSafeInteger(envelope.revision)) return;
    stagedCoreRecords.set(confirmedKey(current, key), { recordId: key, envelope });
  };
  // Only the detached, validated v3 floor can take this path. All remaining
  // fields are primitives. The graph and the commit cache must never share
  // mutable nested data, including a next-user stability proof.
  const confirmedCopy = (value, keepFrozenFloor = false) => ({ status: 'ready',
    data: value.openingCopy ? value.openingCopy.copy()
      : keepFrozenFloor ? value.data : structuredClone(value.data),
    revision: value.revision, generationId: value.generationId ?? null, recordId: value.recordId });
  const rememberConfirmed = (current, value, operation, checkedFloor = false) => {
    if (value?.status !== 'ready' || !CONFIRMED_CONTENT_TYPES.has(value.data?.recordType)) return value;
    const stored = value.openingCopy ? { ...value, data: undefined } : confirmedCopy(value, checkedFloor);
    (operation?.provisional ?? confirmedContent).set(confirmedKey(current, value.recordId), stored);
    return value;
  };
  const readConfirmed = (current, key, validator, operation = null) => {
    const value = confirmedContent.get(confirmedKey(current, key));
    return value ? Promise.resolve(confirmedCopy(value)) : read(current, key, validator, 'missing', null, null, operation);
  };
  const pruneConfirmed = (current, root, checkpoint) => {
    const keep = new Set([
      ...checkpoint.producedRefs.floors.map(id => `${RECORD_PREFIX.floor}${id}`),
      ...checkpoint.producedRefs.floorMemories.map(id => `${RECORD_PREFIX.floorMemory}${id}`),
      ...checkpoint.producedRefs.entities.map(id => `${RECORD_PREFIX.entity}${id}`),
      ...(root.baselineId ? [`${RECORD_PREFIX.baseline}${root.baselineId}`] : []),
      ...checkpoint.producedRefs.stateDeltas.map(id => `${RECORD_PREFIX.stateDelta}${id}`),
      ...checkpoint.producedRefs.currentStates.map(id => `${RECORD_PREFIX.currentState}${id}`),
      ...(root.migrationDescriptorId ? [`${RECORD_PREFIX.migrationDescriptor}${root.migrationDescriptorId}`] : []),
    ].map(key => confirmedKey(current, key)));
    const prefix = `${collection(current)}\u0000`;
    for (const key of confirmedContent.keys()) if (key.startsWith(prefix) && !keep.has(key)) confirmedContent.delete(key);
  };
  const clearConfirmedIdentity = current => {
    const prefix = `${collection(current)}\u0000`;
    for (const key of confirmedContent.keys()) if (key.startsWith(prefix)) confirmedContent.delete(key);
  };
  const clearStagedIdentity = current => {
    const prefix = `${collection(current)}\u0000`;
    for (const key of stagedCoreRecords.keys()) if (key.startsWith(prefix)) stagedCoreRecords.delete(key);
  };
  const operationState = operation => !enabled() ? 'disabled' : operation?.signal?.aborted ? 'stale' : 'current';
  function execute(task, fixedIdentity = null, signal = null) {
    if (!enabled()) return Promise.resolve({ status: 'disabled' });
    if (signal?.aborted) return Promise.resolve({ status: 'stale' });
    const operation = { identity: fixedIdentity ?? capture(), signal, cacheScope: null, cacheVersion: null, cacheWitness: null, cacheManifest: null, cacheBatch: null, cacheObserved: null, cacheHits: 0 };
    try { operation.cacheVersion = coreRecordCache?.captureIdentityVersion?.(operation.identity) ?? null; } catch { operation.cacheVersion = null; }
    return (async () => {
      try { operation.cacheScope = await coreRecordCache?.scopeFor?.(operation.identity) ?? null; } catch { operation.cacheScope = null; }
      const before = operationState(operation);
      if (before !== 'current') return { status: before };
      try {
        const result = await task(operation.identity, operation);
        const after = operationState(operation);
        return after === 'current' ? result : { status: after };
      } catch (error) {
        const after = operationState(operation);
        if (after !== 'current') return { status: after };
        throw error;
      }
    })();
  }
  async function readMany(operation, values, reader, { settled = false } = {}) {
    const items = Array.from(values ?? []);
    const results = new Array(items.length);
    let cursor = 0;
    let firstError = null;
    async function worker() {
      while (firstError === null) {
        const before = operationState(operation);
        if (before !== 'current') { firstError = Object.assign(new Error(`V3_${before.toUpperCase()}`), { operationStatus: before }); return; }
        const index = cursor;
        if (index >= items.length) return;
        cursor += 1;
        if (settled) {
          try { results[index] = { status: 'fulfilled', value: await reader(items[index], index) }; }
          catch (reason) { results[index] = { status: 'rejected', reason }; }
        } else {
          try { results[index] = await reader(items[index], index); }
          catch (error) { firstError ??= error; return; }
        }
        const after = operationState(operation);
        if (after !== 'current') { firstError ??= Object.assign(new Error(`V3_${after.toUpperCase()}`), { operationStatus: after }); return; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, () => worker()));
    if (firstError) throw firstError;
    return results;
  }
  // TT maps adjacent address prefixes to the same physical page. Group
  // cold reads before the 64-key split, then restore checkpoint order.
  async function readManyBatched(operation, values, recordType, identityValue, reader, { settled = false } = {}) {
    let items = Array.from(values ?? []);
    if (!items.length || typeof client.getMany !== 'function') {
      return readMany(operation, items, value => reader(value, null), { settled });
    }
    const results = new Array(items.length);
    const rangeOrder = operation.ttOpen && operation.cacheManifest && !operation.provisional
      ? coreRecordCache?.recordReadOrder?.(operation.cacheManifest, recordType, items, RECORD_PREFIX[recordType]) : null;
    if (rangeOrder) items = rangeOrder.map(row => items[row.index]);
    // Exact, dense, same-version ranges only. Never carry a result to another read.
    const pipeline = rangeOrder && operation.ttOpen && !operation.provisional && items.length >= 512
      ? { signal: operation.signal, version: operation.cacheVersion, next: null, pending: null } : null;
    const canGroup = operation.frozenIds && items.length > 64
      && (recordType === 'floor' || recordType === 'floorMemory') && selectedCollection(collection(identityValue));
    // A directory can outlive most of its payloads. Sample one ordinary batch
    // before paying to sort a warm manifest. Never discard a remaining hit.
    let groupPages = canGroup && !operation.cacheManifest;
    let windowStart = 0, order;
    for (let offset = 0; offset < items.length; offset += 64) {
      if (groupPages && (!order || offset - windowStart === 4096)) {
        windowStart = offset;
        order = [];
        const end = Math.min(items.length, offset + 4096);
        for (let start = offset; start < end; start += 64) {
          const state = operationState(operation);
          if (state !== 'current') throw Object.assign(new Error(`V3_${state.toUpperCase()}`), { operationStatus: state });
          const batch = items.slice(start, Math.min(start + 64, end));
          const hashes = await Promise.all(batch.map(id => sha256(RECORD_PREFIX[recordType] + id)));
          hashes.forEach((hash, i) => order.push({ hash, index: start + i }));
        }
        order.sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : a.index - b.index);
      }
      const before = operationState(operation);
      if (before !== 'current') throw Object.assign(new Error(`V3_${before.toUpperCase()}`), { operationStatus: before });
      const indices = order?.slice(offset - windowStart, offset - windowStart + 64);
      const chunk = indices ? indices.map(row => items[row.index]) : items.slice(offset, offset + 64);
      const keys = rangeOrder && !groupPages ? rangeOrder.slice(offset, offset + 64).map(row => row.key)
        : recordType === 'mixed' ? chunk.map(row => row.key)
        : chunk.map(value => String(value).startsWith('v3-') ? String(value) : `${RECORD_PREFIX[recordType] ?? ''}${value}`);
      try {
        let cached = null;
        if (operation.cacheManifest && CACHED_CONTENT_TYPES.has(recordType)) {
          const cacheRead = { operation, witness: operation.cacheWitness, manifest: operation.cacheManifest, recordType,
            orderedBatch: Boolean(rangeOrder && !groupPages) };
          let envelopes;
          if (typeof coreRecordCache?.readRecords === 'function') {
            const plan = cacheRead.orderedBatch ? pipeline : null;
            if (plan) plan.next = rangeOrder.slice(offset + 64, offset + 128).map(row => row.key);
            try {
              envelopes = await coreRecordCache.readRecords(operation.cacheScope, operation.cacheWitness, recordType,
                keys, operation.cacheManifest, operation.ttOpen, cacheRead.orderedBatch, plan);
            }
            catch { envelopes = null; }
          } else envelopes = await readMany(operation, keys, async key => {
            try { return await coreRecordCache.readRecord(operation.cacheScope, operation.cacheWitness, recordType, key, operation.cacheManifest); }
            catch { return null; }
          });
          operation.cacheBatch = new Map(keys.map((key, index) => [key, envelopes?.[index] ?? null]));
          const batchStart = operation.ttOpen && monotonic();
          cached = await readMany(operation, keys, key => readCached(identityValue, key, validatorFor(recordType), cacheRead));
          operation.ttOpen?.stage?.('cacheCheckBatchMs', batchStart);
        }
        const loaded = new Array(chunk.length), missing = [];
        for (let index = 0; index < chunk.length; index++) {
          if (cached?.[index]) loaded[index] = { status: 'fulfilled', value: cached[index] };
          else missing.push(index);
        }
        const ttBatch = recordType === 'mixed' ? operation.ttOpen.mixedBatch(chunk.map(row => row.type))
          : operation.ttOpen?.batch(recordType, !!operation.cacheManifest && !operation.provisional, chunk.length, missing.length);
        if (canGroup && offset === 0 && missing.length >= 32 && items.length >= 192) groupPages = true;
        if (missing.length) {
          const missingKeys = missing.map(index => keys[index]);
          let batch, transportFailure = null;
          try { batch = await client.getMany(collection(identityValue), missingKeys, { signal: operation.signal,
            ttBatchSource: operation.ttOpen ? 'open' : operation.ttCommit ? 'commit' : 'foundation', ttBatchType: recordType,
            ...(ttBatch && { ttBatch }), ...(operation.ttCommit && { ttCommit: operation.ttCommit }) }); }
          catch (reason) { if (!settled) throw reason; transportFailure = reason; }
          if (transportFailure) {
            for (const index of missing) loaded[index] = { status: 'rejected', reason: transportFailure };
          } else {
            if (!Array.isArray(batch) || batch.length !== missingKeys.length) fail('V3_STORE_BATCH_RESPONSE_INVALID');
            const readResults = await readMany(operation, missing, (index, batchIndex) => {
              const item = batch[batchIndex];
              if (!item || item.recordId !== keys[index] || ![200, 404, 500].includes(item.status)) fail('V3_STORE_BATCH_RESPONSE_INVALID');
              return reader(chunk[index], item);
            }, { settled: true });
            for (let index = 0; index < missing.length; index++) loaded[missing[index]] = readResults[index];
          }
        }
        for (let index = 0; index < loaded.length; index++) {
          const result = loaded[index];
          const position = indices ? indices[index].index : offset + index;
          const destination = rangeOrder ? rangeOrder[position].index : position;
          if (settled) results[destination] = result;
          else if (result.status === 'rejected') throw result.reason;
          else results[destination] = result.value;
        }
      } finally { operation.cacheBatch = null; }
      if (operation.pause && offset + 64 < items.length) await operation.pause();
      const state = operationState(operation);
      if (state !== 'current') throw Object.assign(new Error(`V3_${state.toUpperCase()}`), { operationStatus: state });
    }
    return results;
  }

  // Cold TT only: interleave immutable types by their native address. Group
  // within the existing eight-read locks, never hold page values across them.
  async function coldGroups(operation, current, refs, readType) {
    if (!operation.ttOpen?.mixedBatch || operation.cacheManifest || !ttDaily()
      || typeof client.getMany !== 'function' || refs.floors.length < 96) return null;
    const groups = { floor: refs.floors, floorMemory: refs.floorMemories, entity: refs.entities, stateDelta: refs.stateDeltas };
    const total = Object.values(groups).reduce((n, rows) => n + rows.length, 0);
    if (total > 16384) return null;
    const rows = [], result = {};
    for (const [type, ids] of Object.entries(groups)) {
      result[type] = new Array(ids.length);
      for (let offset = 0; offset < ids.length; offset += 64) {
        if (operationState(operation) !== 'current') return null;
        const keys = ids.slice(offset, offset + 64).map(id => RECORD_PREFIX[type] + id);
        const hashes = await Promise.all(keys.map(key => sha256(key)));
        keys.forEach((key, i) => rows.push({ type, key, hash: hashes[i], index: offset + i }));
        if (operation.pause) await operation.pause();
      }
    }
    rows.sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);
    const loaded = await readManyBatched(operation, rows, 'mixed', current,
      (row, item) => readType(row.type, row.key, item));
    rows.forEach(({ type, index }, i) => { result[type][index] = loaded[i]; });
    return result;
  }
  async function checkFloor(floor, chatId, operation, orderedBatch = false) {
    const timing = operation?.ttOpen;
    timing?.fingerprint(true);
    try {
      // validateEnvelope already returned a private, shape-checked copy. On
      // exact-cache TT opens use the existing one-use digest for this same
      // content object only. The graph rechecks shape, owner, text and digest.
      if (orderedBatch || operation?.frozenIds?.has(floor.id)) {
        await verifyFrozenFloorContent(floor, orderedBatch ? operation.openingCoverage : null);
      } else await validateFoundationFloorContent(floor, { expectedChatId: chatId });
    } finally { timing?.fingerprint(false); }
  }
  async function readCached(identityValue, key, validator, cacheRead) {
    if (cacheRead?.manifest && cacheRead.recordType && operationState(cacheRead.operation) === 'current') {
      try {
        const prefetched = cacheRead.operation.cacheBatch;
        let cachedEnvelope;
        if (prefetched?.has(key)) { cachedEnvelope = prefetched.get(key); prefetched.set(key, null); }
        else cachedEnvelope = await coreRecordCache.readRecord(cacheRead.operation.cacheScope, cacheRead.witness, cacheRead.recordType, key, cacheRead.operation.cacheManifest);
        if (cachedEnvelope) {
          try {
            const { ttOpen } = cacheRead.operation;
            const checkStart = ttOpen && monotonic();
            const safe = validateEnvelope(cachedEnvelope, validator, identityValue.chatId, cacheRead.orderedBatch);
            ttOpen?.stage?.('cacheValidateMs', checkStart);
            if (validator === validateFoundationFloor) await checkFloor(safe.data, identityValue.chatId, cacheRead.operation, cacheRead.orderedBatch);
            cacheRead.operation.cacheHits += 1;
            const result = { status: 'ready', ...safe, recordId: key };
            Object.defineProperty(result, 'rawEnvelope', { value: cachedEnvelope, enumerable: false });
            const copyStart = ttOpen && monotonic();
            const keepFrozenFloor = cacheRead.orderedBatch && validator === validateFoundationFloor;
            if (keepFrozenFloor) cacheRead.operation.hasOpeningFloors = true;
            const confirmed = rememberConfirmed(identityValue, result, cacheRead.operation, keepFrozenFloor);
            ttOpen?.stage?.('cacheCopyMs', copyStart);
            return confirmed;
          } catch {
            await coreRecordCache.removeRecord?.(cacheRead.operation.cacheScope, cacheRead.witness, cacheRead.recordType, key);
          }
        }
      } catch { /* IDB errors are misses; the formal store remains authoritative. */ }
    }
    return null;
  }
  async function read(identityValue, key, validator, missingStatus = 'missing', cacheRead = null, batchItem = null, operation = null, traceRoot = null) {
    const before = operationState(operation);
    if (before !== 'current') throw Object.assign(new Error(`V3_${before.toUpperCase()}`), { operationStatus: before });
    const cached = await readCached(identityValue, key, validator, cacheRead);
    if (cached) return cached;
    let ttRecallRoot;
    try {
      const state = operationState(operation);
      if (state !== 'current') throw Object.assign(new Error(`V3_${state.toUpperCase()}`), { operationStatus: state });
      if (batchItem?.status === 404) return { status: missingStatus };
      if (batchItem && batchItem.status !== 200) {
        const error = new Error(batchItem.message || '后端读取记录失败');
        error.status = batchItem.status;
        error.code = batchItem.error;
        throw error;
      }
      ttRecallRoot = traceRoot?.();
      const envelope = batchItem ? batchItem.envelope : await client.get(collection(identityValue), key, { signal: operation?.signal,
        ...(ttRecallRoot && { ttRecallRoot }),
        ...(operation?.openingRoot && key === V3_ROOT_RECORD_ID && { ttOpeningRoot: true }),
        ...(operation?.summaryCheck && { summaryCheck: true }), ...(operation?.ttCommit && { ttCommit: operation.ttCommit }) });
      ttRecallRoot?.('validate');
      const safe = validateEnvelope(envelope, validator, identityValue.chatId);
      if (validator === validateFoundationFloor) await checkFloor(safe.data, identityValue.chatId, operation);
      if (cacheRead?.operation?.cacheScope && cacheRead.witness && cacheRead.recordType && safe.rawEnvelope) {
        cacheRead.operation.cacheObserved ??= new Map();
        cacheRead.operation.cacheObserved.set(`${cacheRead.recordType}\u0000${key}`, { recordId: key, envelope: safe.rawEnvelope });
      }
      const result = { status: 'ready', ...safe, recordId: key };
      Object.defineProperty(result, 'rawEnvelope', { value: envelope, enumerable: false });
      return rememberConfirmed(identityValue, result, operation);
    } catch (error) {
      if (error?.status === 404) return { status: missingStatus };
      throw error;
    } finally {
      ttRecallRoot?.('done');
    }
  }
  async function verifyCacheRootGeneration(current, signal = null) {
    try {
      const envelope = await client.get(collection(current), V3_ROOT_RECORD_ID, { signal });
      const root = validateEnvelope(envelope, validateFoundationRoot, current.chatId);
      return { generationId: root.generationId, revision: root.revision };
    } catch (error) {
      if (error?.status === 404) return { generationId: null, revision: null };
      throw error;
    }
  }
  function readRoot(identityOverride = null, ttCommit = null, summarySignal = null, traceRoot = null) {
    return execute(current => read(current, V3_ROOT_RECORD_ID, validateFoundationRoot, 'uninitialized', null, null,
      summarySignal ? { identity: current, signal: summarySignal, summaryCheck: true }
        : ttCommit ? { identity: current, ttCommit } : null, traceRoot), identityOverride, summarySignal);
  }
  function readRecord(recordType, idOrKey, identityOverride = null) {
    return execute(current => {
      const key = String(idOrKey).startsWith('v3-') ? String(idOrKey) : `${RECORD_PREFIX[recordType] ?? ''}${idOrKey}`;
      return read(current, key, validatorFor(recordType));
    }, identityOverride);
  }
  function putRecord(record, { signal, reuseLibraryPlace = false, ttSummaryWrite = false } = {}, identityOverride = null) {
    return execute(async (current, operation) => {
      const validator = validatorFor(record?.recordType);
      const safe = validator(record, { expectedChatId: current.chatId });
      if (safe.recordType === 'floor') await validateFoundationFloorContent(safe, { expectedChatId: current.chatId });
      const key = recordKey(safe);
      try {
        const envelope = await client.put(collection(current), key, safe, 0, { signal, ...(ttSummaryWrite && { ttSummaryWrite: true }) });
        const saved = validateEnvelope(envelope, validator, current.chatId);
        if (!sameJson(saved.data, safe)) fail('V3_STORE_RESPONSE_MISMATCH');
        const result = { status: 'saved', ...saved, recordId: key };
        rememberConfirmed(current, { ...result, status: 'ready' });
        stageCoreRecord(current, key, safe.recordType, saved.rawEnvelope, operation.cacheScope);
        return result;
      } catch (error) {
        if (error?.status !== 409) throw error;
        const winner = await read(current, key, validator);
        // Library identities project only the two floor bounds away. Validate the
        // backend original before comparing, and keep that original in storage/cache.
        const sameLibraryPlace = reuseLibraryPlace === true && safe.recordType === 'entity'
          && safe.entityType === 'place' && safe.firstSeenFloorId === null && safe.lastSeenFloorId === null
          && winner.status === 'ready' && winner.data.id === safe.id
          && sameFoundationRecordContent({ ...winner.data, firstSeenFloorId: null, lastSeenFloorId: null }, safe);
        if (winner.status === 'ready' && (sameFoundationRecordContent(winner.data, safe) || sameLibraryPlace)) {
          stageCoreRecord(current, key, safe.recordType, winner.rawEnvelope, operation.cacheScope);
          return { ...winner, status: 'reused', recordId: key };
        }
        return { status: 'conflict', recordId: key };
      }
    }, identityOverride);
  }
  function putRecords(records, { signal, onProgress, serialBudget = false } = {}, identityOverride = null) {
    return execute(async (current, operation) => {
      if (!Array.isArray(records) || records.length < 1 || records.length > 64) fail('V3_STORE_BATCH_INVALID');
      const prepared = [];
      for (const record of records) {
        const validator = validatorFor(record?.recordType), safe = validator(record, { expectedChatId: current.chatId });
        if (safe.recordType === 'floor') await validateFoundationFloorContent(safe, { expectedChatId: current.chatId });
        prepared.push({ recordId: recordKey(safe), data: safe, expectedRevision: 0, validator });
      }
      if (new Set(prepared.map(item => item.recordId)).size !== prepared.length) fail('V3_STORE_BATCH_INVALID');
      const byId = new Map(prepared.map(item => [item.recordId, item])), results = [];
      // Only the two immutable extractor records on serial fallback. Do not
      // replay a failed batch or treat a root update as an insert.
      const ttSummaryWrite = serialBudget && ttDaily() && prepared.length === 2
        && prepared[0].data.recordType === 'run' && prepared[0].data.diagnostics?.kind === 'extractor'
        && prepared[1].data.recordType === 'checkpoint' && prepared[1].data.runId === prepared[0].data.id;
      let completed = 0;
      for (const group of recordWriteBatches(prepared.map(({ validator, ...item }) => item))) {
        const response = !group.single && typeof client.putMany === 'function'
          ? await client.putMany(collection(current), group.records, { signal, negotiate: group.records.length > 1, serialBudget }) : null;
        const batchResults = new Array(group.records.length); let firstError = null;
        if (response === null) {
          let cursor = 0;
          await Promise.all(Array.from({ length: serialBudget ? 1 : Math.min(4, group.records.length) }, async () => {
            while (!firstError) {
              const index = cursor++; if (index >= group.records.length) return;
              try { batchResults[index] = await putRecord(group.records[index].data, { signal, ttSummaryWrite }, current); }
              catch (error) { firstError ??= error; }
            }
          }));
        } else {
          if (!Array.isArray(response) || response.length !== group.records.length) fail('V3_STORE_BATCH_RESPONSE_INVALID');
          // Retain every acknowledged success before processing any conflict or failure.
          for (let index = 0; index < response.length; index++) {
            const item = response[index], expected = group.records[index];
            try {
              if (item?.recordId !== expected.recordId) fail('V3_STORE_BATCH_RESPONSE_INVALID');
              if (item.status !== 200) continue;
              const saved = validateEnvelope(item.envelope, byId.get(item.recordId).validator, current.chatId);
              if (!sameJson(saved.data, expected.data)) fail('V3_STORE_RESPONSE_MISMATCH');
              const result = { status: 'saved', ...saved, recordId: item.recordId };
              rememberConfirmed(current, { ...result, status: 'ready' });
              stageCoreRecord(current, item.recordId, saved.data.recordType, saved.rawEnvelope, operation.cacheScope);
              batchResults[index] = result;
            } catch (error) { firstError ??= error; }
          }
          for (let index = 0; index < response.length; index++) {
            const item = response[index]; if (item?.status === 200) continue;
            try {
              const expected = group.records[index];
              if (item?.recordId !== expected.recordId) fail('V3_STORE_BATCH_RESPONSE_INVALID');
              if (item.status !== 409) throw Object.assign(new Error('记忆保存失败，请到“记忆管理”页复制状态诊断反馈。'), { status: item.status });
              const winner = await read(current, item.recordId, byId.get(item.recordId).validator);
              if (winner.status === 'ready' && sameFoundationRecordContent(winner.data, expected.data)) {
                stageCoreRecord(current, item.recordId, expected.data.recordType, winner.rawEnvelope, operation.cacheScope);
                batchResults[index] = { ...winner, status: 'reused', recordId: item.recordId };
              } else batchResults[index] = { status: 'conflict', recordId: item.recordId };
            } catch (error) { firstError ??= error; }
          }
        }
        completed += batchResults.filter(item => ['saved', 'reused'].includes(item?.status)).length;
        onProgress?.({ completed, total: records.length });
        if (firstError) throw firstError;
        await new Promise(resolve => setTimeout(resolve, 0));
        results.push(...batchResults);
        if (batchResults.some(item => item.status === 'conflict')) break;
      }
      return results;
    }, identityOverride);
  }
  function replaceRecord(record, expectedRevision, { signal } = {}, identityOverride = null) {
    return execute(async current => {
      const validator = validatorFor(record?.recordType);
      const safe = validator(record, { expectedChatId: current.chatId });
      if (safe.recordType === 'floor') await validateFoundationFloorContent(safe, { expectedChatId: current.chatId });
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail('V3_STORE_REVISION_INVALID');
      const key = recordKey(safe);
      try {
        const envelope = await client.put(collection(current), key, safe, expectedRevision, { signal });
        const saved = validateEnvelope(envelope, validator, current.chatId);
        if (!sameJson(saved.data, safe)) fail('V3_STORE_RESPONSE_MISMATCH');
        return { status: 'saved', ...saved, recordId: key };
      } catch (error) {
        if (error?.status === 409) return { status: 'conflict', recordId: key };
        throw error;
      }
    }, identityOverride);
  }
  async function validateCommitGraph(current, root, operation, onProgress, trace) {
    if (!root.headCheckpointId) fail('V3_STORE_CHECKPOINT_MISSING');
    let migrationDescriptorResult = null;
    if (root.migrationDescriptorId) {
      migrationDescriptorResult = await readConfirmed(current, `${RECORD_PREFIX.migrationDescriptor}${root.migrationDescriptorId}`, validateMigrationDescriptor);
      if (migrationDescriptorResult.status !== 'ready' || migrationDescriptorResult.data.id !== root.migrationDescriptorId) fail('V3_STORE_MIGRATION_DESCRIPTOR_MISSING');
    }
    const checkpointResult = await read(current, `${RECORD_PREFIX.checkpoint}${root.headCheckpointId}`, validateFoundationCheckpoint);
    if (checkpointResult.status !== 'ready') fail('V3_STORE_CHECKPOINT_MISSING');
    const checkpoint = checkpointResult.data;
    const readConcurrency = 16;
    // 命中确认副本时可能连续复制整档。楼层和记忆共用让行，已在途的读取仍按原序落位。
    const { floors, floorMemories } = checkpoint.producedRefs;
    let completed = 0, yielding = null;
    async function readGroup(values, loader) {
      const sliced = floors.length + floorMemories.length >= LONG_LIST_SIZE && (values === floors || values === floorMemories);
      const results = new Array(values.length);
      let cursor = 0;
      let firstError = null;
      async function worker() {
        while (firstError === null) {
          const index = cursor;
          if (index >= values.length) return;
          cursor += 1;
          try {
            results[index] = await loader(values[index]);
            if (sliced && cursor < values.length && (yielding || ++completed >= RECORD_BATCH_SIZE)) {
              yielding ??= yieldToHost().finally(() => { completed = 0; yielding = null; });
              await yielding;
            }
          }
          catch (error) { firstError ??= error; }
        }
      }
      await Promise.all(Array.from({ length: Math.min(readConcurrency, values.length) }, () => worker()));
      if (firstError) throw firstError;
      return results;
    }
    const indexKeys = Object.values(root.indexManifest).flat();
    const settledGroups = await Promise.allSettled([
      readGroup(checkpoint.producedRefs.floors, id => readConfirmed(current, `${RECORD_PREFIX.floor}${id}`, validateFoundationFloor)),
      (async () => {
        if (indexKeys.length) onProgress?.({ phase: 'checkingIndexes' });
        try {
          return await (indexKeys.length > 1
            ? readManyBatched(operation, indexKeys, 'index', current, (key, item) => read(current, key, validateFoundationIndex, 'missing', null, item, operation))
            : readGroup(indexKeys, key => read(current, key, validateFoundationIndex, 'missing', null, null, operation)));
        } catch (error) {
          if (error?.code === 'BACKEND_TIMEOUT' || error?.name === 'TimeoutError') {
            throw Object.assign(new Error('核对楼层索引超时，请稍后重试。'), { code: 'V3_COMMIT_INDEX_TIMEOUT', cause: error });
          }
          throw error;
        }
      })(),
      read(current, `${RECORD_PREFIX.run}${checkpoint.runId}`, validateFoundationRun),
      readGroup(checkpoint.producedRefs.floorMemories, id => readConfirmed(current, `${RECORD_PREFIX.floorMemory}${id}`, validateFloorMemory)),
      readGroup(checkpoint.producedRefs.entities, id => readConfirmed(current, `${RECORD_PREFIX.entity}${id}`, validateEntityRecord)),
      root.baselineId ? readConfirmed(current, `${RECORD_PREFIX.baseline}${root.baselineId}`, validateBaselineRecord) : Promise.resolve(null),
      readGroup(checkpoint.producedRefs.stateDeltas, id => readConfirmed(current, `${RECORD_PREFIX.stateDelta}${id}`, validateStateDeltaRecord)),
      readGroup(checkpoint.producedRefs.currentStates, id => readConfirmed(current, `${RECORD_PREFIX.currentState}${id}`, validateCurrentStateRecord)),
    ]);
    const rejected = settledGroups.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
    const [floorResults, indexResults, runResult, memoryResults, entityResults, baselineResult, deltaResults, currentStateResults] = settledGroups.map(result => result.value);
    if (floorResults.some(result => result.status !== 'ready')) fail('V3_STORE_FLOOR_MISSING');
    if (indexResults.some(result => result.status !== 'ready')) fail('V3_STORE_INDEX_MISSING');
    if (runResult.status !== 'ready') fail('V3_STORE_RUN_MISSING');
    if (memoryResults.some(result => result.status !== 'ready')) fail('V3_STORE_FLOOR_MEMORY_MISSING');
    if (entityResults.some(result => result.status !== 'ready')) fail('V3_STORE_ENTITY_MISSING');
    if (baselineResult && baselineResult.status !== 'ready') fail('V3_STORE_BASELINE_MISSING');
    if (deltaResults.some(result => result.status !== 'ready')) fail('V3_STORE_STATE_DELTA_MISSING');
    if (currentStateResults.some(result => result.status !== 'ready')) fail('V3_STORE_CURRENT_STATE_MISSING');
    trace?.mark?.('verify');
    const activeFloors = activeFloorViews(floorResults.map(result => result.data), indexResults.map(result => result.data));
    await validateCseGraph({
      root,
      checkpoint,
      run: runResult.data,
      floors: activeFloors,
      floorMemories: memoryResults.map(result => result.data),
      entities: projectEntityFloorBounds(entityResults.map(result => result.data), activeFloors, memoryResults.map(result => result.data), deltaResults.map(result => result.data)),
      indexes: indexResults.map(result => result.data),
      indexKeys,
      baseline: baselineResult?.data ?? null,
      stateDeltas: deltaResults.map(result => result.data),
      currentStates: currentStateResults.map(result => result.data),
    });
    return {
      checkpoint,
      runResult,
      floorResults,
      memoryResults,
      entityResults,
      baselineResult,
      deltaResults,
      currentStateResults,
      indexResults,
      migrationDescriptor: migrationDescriptorResult?.data ?? null,
    };
  }
  function commitRoot(root, expectedRevision, { signal, awaitCoreCachePublish = false, onProgress = null, ttCommit = null } = {}, identityOverride = null) {
    return execute(async (current, operation) => {
      const safe = validateFoundationRoot(root, { expectedChatId: current.chatId });
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail('V3_STORE_REVISION_INVALID');
      // 根入口提交前先读取并校验图记录，再执行根 CAS；两步没有跨记录事务，后端须保证这段期间图记录不可改写。
      let validatedGraph;
      try { validatedGraph = await validateCommitGraph(current, safe, operation, onProgress, ttCommit); }
      catch (error) { clearStagedIdentity(current); throw error; }
      try {
        ttCommit?.mark?.('proof');
        const ttCoreProof = ttDaily() && operation.cacheScope
          ? await coreProof(safe, expectedRevision + 1, validatedGraph, signal) : null;
        if (operationState(operation) !== 'current') return { status: operationState(operation) };
        onProgress?.({ phase: 'committing' });
        ttCommit?.mark?.('root');
        let envelope;
        try {
          envelope = await client.put(collection(current), V3_ROOT_RECORD_ID, safe, expectedRevision,
            { signal, ...(ttCoreProof && { ttCoreProof }) });
        }
        catch (error) {
          if (error?.status === 409 || !(error?.code === 'BACKEND_TIMEOUT' || error?.code === 'BACKEND_NETWORK' || ['TimeoutError', 'TypeError'].includes(error?.name))) throw error;
          let confirmed = null;
          try { confirmed = await client.get(collection(current), V3_ROOT_RECORD_ID, { signal }); } catch { /* keep the original write failure */ }
          if (!confirmed || confirmed.revision !== expectedRevision + 1 || !sameJson(confirmed.data, safe)) throw error;
          envelope = confirmed;
        }
        const saved = validateEnvelope(envelope, validateFoundationRoot, current.chatId);
        if (!sameJson(saved.data, safe)) fail('V3_STORE_RESPONSE_MISMATCH');
        ttCommit?.mark?.('refresh');
        const reachable = await annotateQianshiFollowingReviews(buildReachableResult({
          root: saved.data,
          rootRevision: saved.revision,
          ...validatedGraph,
          indexesComplete: true,
          readMode: V3_READ_MODES.full,
        }));
        pruneConfirmed(current, saved.data, validatedGraph.checkpoint);
        const reachableCore = [
          ...validatedGraph.floorResults, ...validatedGraph.memoryResults, ...validatedGraph.entityResults,
          ...validatedGraph.deltaResults, ...validatedGraph.indexResults,
        ];
        const stagePrefix = `${collection(current)}\u0000`;
        const staged = [];
        for (const record of reachableCore) {
          const item = stagedCoreRecords.get(confirmedKey(current, record.recordId));
          if (item?.envelope && item.envelope.revision === record.revision && item.envelope.generationId === record.generationId) staged.push(item);
        }
        if (operation.cacheScope && saved.generationId) {
          const witness = cacheWitness(saved.data, saved);
          let cachePublish = Promise.resolve();
          try {
            cachePublish = Promise.resolve(coreRecordCache?.publish?.(operation.cacheScope, witness, staged,
              cacheRecordRefs(validatedGraph.checkpoint), operation.cacheVersion, () => verifyCacheRootGeneration(current))).catch(() => {});
          } catch { /* A derived cache must not change a successful root save. */ }
          if (awaitCoreCachePublish) await cachePublish;
        }
        for (const key of stagedCoreRecords.keys()) if (key.startsWith(stagePrefix)) stagedCoreRecords.delete(key);
        return {
          status: 'saved',
          ...saved,
          recordId: V3_ROOT_RECORD_ID,
          reachable,
        };
      } catch (error) {
        clearStagedIdentity(current);
        if (error?.status === 409) return { status: 'conflict' };
        throw error;
      }
    }, identityOverride);
  }
  async function settleRun(record, expectedRevision, identityValue) {
    if (!enabled()) return { status: 'disabled' };
    const captured = identity(identityValue);
    const safe = validateFoundationRun(record, { expectedChatId: captured.chatId });
    if (!['stale', 'retryableError', 'cancelled'].includes(safe.phase)) fail('V3_STORE_SETTLE_PHASE_INVALID');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail('V3_STORE_REVISION_INVALID');
    try {
      const envelope = await client.put(collection(captured), recordKey(safe), safe, expectedRevision);
      const saved = validateEnvelope(envelope, validateFoundationRun, captured.chatId);
      if (!sameJson(saved.data, safe)) fail('V3_STORE_RESPONSE_MISMATCH');
      return { status: 'saved', ...saved, recordId: recordKey(safe) };
    } catch (error) {
      if (error?.status === 409) return { status: 'conflict', recordId: recordKey(safe) };
      throw error;
    }
  }
  async function readReachable({ mode = V3_READ_MODES.full, ttOpen, ttCommit, traceRoot, openingScan, openingCoverage, onCachedRestore, deferProjectionCache = null, allowRecallCseFallback = false, identity: identityOverride = null, bypassCache = false, signal = null } = {}, repair = null) {
    if (!Object.values(V3_READ_MODES).includes(mode)) fail('V3_STORE_READ_MODE_INVALID');
    return execute(async (current, operation) => {
    operation.ttOpen = ttOpen;
    operation.openingRoot = Boolean(openingScan);
    operation.ttCommit = ttCommit;
    let repairCache = false;
    const readType = (recordType, idOrKey, batchItem = null) => {
      const key = String(idOrKey).startsWith('v3-') ? String(idOrKey) : `${RECORD_PREFIX[recordType] ?? ''}${idOrKey}`;
      const cachedType = CACHED_CONTENT_TYPES.has(recordType) ? recordType : null;
      return read(current, key, validatorFor(recordType), 'missing', cachedType && (!bypassCache || repairCache)
        ? { operation, witness: operation.cacheWitness, manifest: operation.cacheManifest, recordType: cachedType }
        : null, batchItem, operation);
    };
    const rootReadStart = ttOpen && monotonic();
    let rootResult;
    try {
      rootResult = await read(current, V3_ROOT_RECORD_ID, validateFoundationRoot, 'uninitialized', null, null, operation, traceRoot ?? ttOpen?.rootRead);
    } finally { ttOpen?.stage?.('rootReadMs', rootReadStart); }
    if (openingScan) {
      // The native lock has already been released. Never start reading the
      // graph before the scan and its identity check have both completed.
      const readEnd = monotonic(), scanEnd = await openingScan;
      if (scanEnd === null || operationState(operation) !== 'current') return { status:'stale' };
      const overlap = Math.min(readEnd, scanEnd) - rootReadStart;
      if (overlap > 0) ttOpen?.addStage?.('scanRootOverlapMs', overlap);
      if (operation.cacheVersion && !sameJson(operation.cacheVersion, coreRecordCache.captureIdentityVersion(current))) {
        return readReachable({ mode, ttOpen, signal, deferProjectionCache, bypassCache:true });
      }
    }
    if (rootResult.status !== 'ready') return rootResult;
    const root = rootResult.data;
    let migrationDescriptor = null, checkpointItem = null;
    if (root.migrationDescriptorId) {
      const descriptorKey = RECORD_PREFIX.migrationDescriptor + root.migrationDescriptorId;
      // Both addresses are pinned by this root. Use one ordered TT read
      // window, with the normal validators and cancellation on both rows.
      let descriptorItem = null;
      if (openingScan && ttDaily() && root.headCheckpointId && typeof client.getMany === 'function'
        && !confirmedContent.has(confirmedKey(current,descriptorKey))) {
        const start = monotonic(), keys = [descriptorKey, RECORD_PREFIX.checkpoint + root.headCheckpointId];
        const rows = await client.getMany(collection(current),keys,
          {signal:operation.signal,ttBatchSource:'open',ttBatchType:'openingMetadata'});
        ttOpen?.stage?.('openingMetadataMs',start);
        if (!Array.isArray(rows) || rows.length !== keys.length
          || keys.some((key,i)=>rows[i]?.recordId !== key || ![200,404,500].includes(rows[i].status))) {
          fail('V3_STORE_BATCH_RESPONSE_INVALID');
        }
        [descriptorItem,checkpointItem] = rows;
      }
      const migrationStart = ttOpen && monotonic();
      const descriptorResult = descriptorItem
        ? await read(current,descriptorKey,validateMigrationDescriptor,'missing',null,descriptorItem,operation)
        : await readConfirmed(current,descriptorKey,validateMigrationDescriptor,operation);
      ttOpen?.stage?.('migrationReadMs', migrationStart);
      if (descriptorResult.status !== 'ready' || descriptorResult.data.id !== root.migrationDescriptorId) fail('V3_STORE_MIGRATION_DESCRIPTOR_MISSING');
      migrationDescriptor = descriptorResult.data;
      if (ttDaily() && mode === V3_READ_MODES.projection && migrationDescriptor.frozenFloorIds.length) {
        operation.frozenIds = new Set(migrationDescriptor.frozenFloorIds);
      }
    }
    if (!root.headCheckpointId) return { ...rootResult, checkpoint: null, floors: [], indexes: [], ...(migrationDescriptor ? { migrationDescriptor } : {}) };
    const checkpointReadStart = ttOpen && monotonic();
    const checkpointResult = await readType('checkpoint', root.headCheckpointId, checkpointItem);
    ttOpen?.stage?.('checkpointReadMs', checkpointReadStart);
    if (checkpointResult.status !== 'ready') fail('V3_STORE_CHECKPOINT_MISSING');
    const checkpoint = checkpointResult.data;
    if (checkpoint.narrativeGeneration !== root.narrativeGeneration || !checkpoint.capabilities.foundationReady) fail('V3_STORE_CHECKPOINT_MISMATCH');
    const runReadStart = ttOpen && monotonic();
    const runResult = await readType('run', checkpoint.runId);
    ttOpen?.stage?.('runReadMs', runReadStart);
    if (runResult.status !== 'ready') fail('V3_STORE_RUN_MISSING');
    if (operation.cacheScope && rootResult.generationId) {
      operation.cacheWitness = cacheWitness(root, rootResult);
      repairCache = Boolean(repair && repair.scope === operation.cacheScope
        && sameJson(repair.witness, operation.cacheWitness) && sameJson(repair.version, operation.cacheVersion)
        && repair.proof === rootResult.rawEnvelope?.coreProof);
      if (!bypassCache) {
        const cacheManifestStart = ttOpen && monotonic();
        try { operation.cacheManifest = await coreRecordCache?.readManifest?.(operation.cacheScope, operation.cacheWitness) ?? null; }
        catch { operation.cacheManifest = null; }
        ttOpen?.stage?.('cacheManifestMs', cacheManifestStart);
      }
    }
    const legacySnapshot = root.sourceSnapshotFingerprint === null
      || checkpoint.sourceSnapshotFingerprint === null
      || runResult.data.inputSnapshotFingerprint === null;
    const effectiveMode = legacySnapshot ? V3_READ_MODES.full : mode;
    const selectedIndexKeys = effectiveMode === V3_READ_MODES.full
      ? checkpoint.producedRefs.indexes
      : effectiveMode === V3_READ_MODES.runtime
        ? checkpoint.producedRefs.indexes.filter(key => String(key).startsWith('v3-index-floorOrder-') || String(key).startsWith('v3-index-fingerprint-'))
        : checkpoint.producedRefs.indexes.filter(key => String(key).startsWith('v3-index-floorOrder-'));
    const proof = rootResult.rawEnvelope?.coreProof;
    const canCheck = !bypassCache && ttDaily() && !legacySnapshot && operation.cacheScope && operation.cacheWitness
      && typeof proof === 'string' && /^v1:[0-9a-f]{64}$/.test(proof);
    const reuse = ttOpen?.data && ttDaily() ? ttOpen.data.reuse ??= {
      status: bypassCache ? 'bypass' : operation.cacheManifest ? 'exact' : canCheck ? 'cold' : 'noProof',
    } : null;
    if (openingScan && reuse?.status === 'exact' && !repair && mode === V3_READ_MODES.projection) {
      operation.openingCoverage = openingCoverage;
    }
    // Only a long, exact local restore has a useful window without competing
    // for native pages. Leave cold reads, repairs and background tasks alone.
    if (onCachedRestore && reuse?.status === 'exact' && !repair && !signal?.aborted
      && mode === V3_READ_MODES.projection && checkpoint.producedRefs.floors.length >= 512) {
      onCachedRestore(current.chatId);
    }
    if (canCheck && !operation.cacheManifest) {
      const cachePriorStart = ttOpen && monotonic();
      try { operation.cacheManifest = await coreRecordCache?.priorCandidates?.(operation.cacheScope, operation.cacheWitness); }
      catch { operation.cacheManifest = null; }
      ttOpen?.stage?.('cachePriorMs', cachePriorStart);
      if (operation.cacheManifest) {
        // Do not expose candidates to concurrent commit/readConfirmed calls.
        operation.provisional = new Map();
        if (reuse) reuse.status = 'checking';
      }
    }
    operation.pause = ttOpen && checkpoint.producedRefs.floors.length >= 64 ? loadTurns(ttOpen) : null;
    ttOpen?.graphPhase?.(false);
    const recordStart = ttOpen && monotonic();
    const cold = !allowRecallCseFallback && !legacySnapshot
      ? await coldGroups(operation, current, checkpoint.producedRefs, readType) : null;
    const floorResults = cold?.floor ?? await readManyBatched(operation, checkpoint.producedRefs.floors, 'floor', current, (id, item) => readType('floor', id, item));
    if (floorResults.some(result => result.status !== 'ready')) fail('V3_STORE_FLOOR_MISSING');
    const indexResults = await readManyBatched(operation, selectedIndexKeys, 'index', current, (key, item) => readType('index', key, item));
    const indexesMissing = indexResults.some(result => result.status === 'missing');
    if (indexResults.some(result => !['ready', 'missing'].includes(result.status))) fail('V3_STORE_INDEX_UNAVAILABLE');
    if (indexesMissing && !legacySnapshot) fail('V3_STORE_INDEX_MISSING');
    const memoryResults = cold?.floorMemory ?? await readManyBatched(operation, checkpoint.producedRefs.floorMemories, 'floorMemory', current, (id, item) => readType('floorMemory', id, item));
    if (memoryResults.some(result => result.status !== 'ready')) fail('V3_STORE_FLOOR_MEMORY_MISSING');
    const entityResults = cold?.entity ?? await readManyBatched(operation, checkpoint.producedRefs.entities, 'entity', current, (id, item) => readType('entity', id, item));
    if (entityResults.some(result => result.status !== 'ready')) fail('V3_STORE_ENTITY_MISSING');
    let baselineResult;
    let deltaResults;
    let currentStateResults;
    let baselineFailed = false;
    let deltaFailed = false;
    let currentStateFailed = false;
    if (!allowRecallCseFallback) {
      const baselineStart = ttOpen && monotonic();
      baselineResult = root.baselineId ? await readType('baseline', root.baselineId) : null;
      if (baselineResult && baselineResult.status !== 'ready') fail('V3_STORE_BASELINE_MISSING');
      ttOpen?.stage?.('baselineReadMs', baselineStart);
      deltaResults = cold?.stateDelta ?? await readManyBatched(operation, checkpoint.producedRefs.stateDeltas, 'stateDelta', current, (id, item) => readType('stateDelta', id, item));
      if (deltaResults.some(result => result.status !== 'ready')) fail('V3_STORE_STATE_DELTA_MISSING');
      const stateStart = ttOpen && monotonic();
      currentStateResults = await readManyBatched(operation, checkpoint.producedRefs.currentStates, 'currentState', current, (id, item) => readType('currentState', id, item));
      ttOpen?.stage?.('currentStateReadMs', stateStart);
      if (currentStateResults.some(result => result.status !== 'ready')) fail('V3_STORE_CURRENT_STATE_MISSING');
    } else {
      const baselineSettled = root.baselineId ? await readManyBatched(operation, [root.baselineId], 'baseline', current, (id, item) => readType('baseline', id, item), { settled: true }) : [];
      const deltaSettled = await readManyBatched(operation, checkpoint.producedRefs.stateDeltas, 'stateDelta', current, (id, item) => readType('stateDelta', id, item), { settled: true });
      const currentSettled = await readManyBatched(operation, checkpoint.producedRefs.currentStates, 'currentState', current, (id, item) => readType('currentState', id, item), { settled: true });
      const interrupted = [...baselineSettled, ...deltaSettled, ...currentSettled]
        .find(result => result.status === 'fulfilled' && ['stale', 'disabled'].includes(result.value?.status));
      if (interrupted) return { status: interrupted.value.status };
      const identityFailure = [...baselineSettled, ...deltaSettled, ...currentSettled]
        .find(result => result.status === 'rejected' && result.reason?.validationPath === 'chatId');
      if (identityFailure) throw identityFailure.reason;
      const ready = settled => settled.filter(result => result.status === 'fulfilled' && result.value?.status === 'ready').map(result => result.value);
      const failed = settled => settled.some(result => result.status === 'rejected' || result.value?.status !== 'ready');
      baselineFailed = failed(baselineSettled);
      deltaFailed = failed(deltaSettled);
      currentStateFailed = failed(currentSettled);
      [baselineResult] = ready(baselineSettled);
      deltaResults = ready(deltaSettled);
      currentStateResults = ready(currentSettled);
    }
    const retryFresh = (repair = null) => {
      if (reuse && operation.provisional) { reuse.status = 'fallback'; reuse.discarded = operation.cacheHits; }
      return readReachable({ mode, allowRecallCseFallback, identity: current, bypassCache: true, signal, deferProjectionCache, ttOpen, ttCommit, traceRoot }, repair);
    };
    if ((operation.provisional && operation.cacheHits) || repairCache) {
      const actual = await coreProof(root, rootResult.revision, { floorResults, memoryResults, entityResults, deltaResults }, signal);
      // 候选记录有误时只回源一次。正式记录与同一根的校验值一致，才允许修复这份缓存。
      if (actual !== proof) {
        if (!repairCache) return retryFresh({ scope: operation.cacheScope, witness: operation.cacheWitness, version: operation.cacheVersion, proof });
        repairCache = false;
      }
    }
    ttOpen?.stage?.('recordLoadMs', recordStart);
    ttOpen?.graphPhase?.(true);
    const graphStart = ttOpen && monotonic();
    const indexes = indexResults.filter(result => result.status === 'ready').map(result => result.data);
    const indexKeys = indexResults.filter(result => result.status === 'ready').map(result => result.recordId);
    const indexesComplete = selectedIndexKeys.length === checkpoint.producedRefs.indexes.length;
    const manifestNeedsReseal = indexesComplete && legacySnapshot && !manifestMatchesIndexes(root, indexes, indexKeys);
    const activeFloors = activeFloorViews(floorResults.map(result => result.data), indexes);
    const activeMemories = memoryResults.map(result => result.data);
    const activeDeltas = baselineFailed || deltaFailed ? [] : deltaResults.map(result => result.data);
    let activeEntities;
    try { activeEntities = projectEntityFloorBounds(entityResults.map(result => result.data), activeFloors, activeMemories, activeDeltas); }
    catch (error) {
      if (operation.cacheHits > 0 && !bypassCache) return retryFresh();
      throw error;
    }
    ttOpen?.stage?.('graphPrepareMs', graphStart);
    const checkStart = ttOpen && monotonic();
    if (operation.pause) await operation.pause();
    const graphInput = {
      root,
      pauseValidation: operation.pause,
      checkpoint,
      run: runResult.data,
      floors: activeFloors,
      floorMemories: memoryResults.some(result => result.openingCopy)
        ? memoryResults.map(result => result.openingCopy ?? result.data) : activeMemories,
      entities: activeEntities,
      indexes,
      indexKeys,
      allowMissingIndexes: !indexesComplete || (indexesMissing && legacySnapshot), allowLegacySnapshot: true,
    };
    let cseUnavailable = false;
    if (!allowRecallCseFallback) {
      try {
        await validateCseGraph({ ...graphInput, baseline: baselineResult?.data ?? null, stateDeltas: activeDeltas, currentStates: currentStateResults.map(result => result.data) });
      } catch (error) {
        if (operation.cacheHits > 0 && !bypassCache) return retryFresh();
        throw error;
      }
    } else {
      try {
        if (baselineFailed || deltaFailed) throw new TypeError('V3_RECALL_CSE_RECORD_UNAVAILABLE');
        try {
          if (currentStateFailed) throw new TypeError('V3_RECALL_CURRENT_STATE_UNAVAILABLE');
          await validateCseGraph({ ...graphInput, baseline: baselineResult?.data ?? null, stateDeltas: activeDeltas, currentStates: currentStateResults.map(result => result.data) });
        } catch {
          const checkpointWithoutCurrent = { ...checkpoint, producedRefs: { ...checkpoint.producedRefs, currentStates: [] } };
          await validateCseGraph({ ...graphInput, checkpoint: checkpointWithoutCurrent, baseline: baselineResult?.data ?? null, stateDeltas: activeDeltas, currentStates: [] });
          currentStateResults = [];
        }
      } catch {
        if (operation.cacheHits > 0 && !bypassCache) return retryFresh();
        await validateMemoryGraph(graphInput);
        baselineResult = null;
        deltaResults = [];
        currentStateResults = [];
        cseUnavailable = true;
      }
    }
    if (operation.pause) await operation.pause();
    ttOpen?.stage?.('graphCheckMs', checkStart);
    const buildStart = ttOpen && monotonic();
    let reachable;
    try { reachable = buildReachableResult({
      openingGraph: ttOpen && !allowRecallCseFallback && !cseUnavailable && reuse?.status === 'exact' ? graphInput : null,
      root,
      rootRevision: rootResult.revision,
      checkpoint,
      runResult,
      floorResults,
      memoryResults,
      entityResults,
      baselineResult,
      deltaResults,
      currentStateResults,
      indexResults,
      indexesMissing,
      manifestNeedsReseal,
      indexesComplete,
      readMode: effectiveMode,
      cseUnavailable,
      migrationDescriptor,
    }); } catch (error) {
      if (operation.cacheHits > 0 && !bypassCache) return retryFresh();
      throw error;
    }
    if (operation.hasOpeningFloors) {
      // Only the private graph holds these views. Use the same slice budget
      // as validation, and never hand off a partially detached graph.
      const { floors } = reachable;
      for (let offset = 0; offset < floors.length; offset += 64) {
        if (operation.pause) await operation.pause();
        const state = operationState(operation);
        if (state !== 'current') return { status: state };
        const end = Math.min(floors.length, offset + 64);
        for (let i = offset; i < end; i++) {
          if (Object.isFrozen(floors[i])) floors[i] = editableFloor(floors[i]);
        }
      }
    }
    if (operation.provisional) {
      // A write, reset, deletion or account switch while checking voids the
      // candidate set. Re-read the root before any publication or hand-off.
      const live = await read(current, V3_ROOT_RECORD_ID, validateFoundationRoot, 'uninitialized', null, null, operation, ttOpen?.rootRead);
      const version = coreRecordCache.captureIdentityVersion?.(current);
      if (live.status !== 'ready' || !sameJson(cacheWitness(live.data, live), operation.cacheWitness)
        || live.rawEnvelope?.coreProof !== proof || !sameJson(version, operation.cacheVersion)) return retryFresh();
    }
    // Finish the private graph before yielding. Recheck cancellation before any publication.
    if (operation.pause && !operation.provisional && reuse?.status === 'exact') await operation.pause();
    const state = operationState(operation);
    if (state !== 'current') return { status: state };
    if (operation.provisional) {
      for (const [key, row] of operation.provisional) confirmedContent.set(key, row);
      if (reuse) { reuse.status = operation.cacheHits ? 'verified' : 'cold'; reuse.records = operation.cacheHits; }
    }
    ttOpen?.stage?.('graphBuildMs', buildStart);
    ttOpen?.stage('graphMs', graphStart);
    if ((!bypassCache || repairCache) && operation.cacheScope && operation.cacheWitness && reachable.status === 'ready' && !manifestNeedsReseal && !cseUnavailable) {
      const updateCache = () => {
        if (operationState(operation) !== 'current') return;
        const maintain = coreRecordCache?.maintain?.(operation.cacheScope);
        if (ttOpen) ttOpen.cacheJob('maintenance', maintain);
        else void Promise.resolve(maintain).catch(() => {});
        // 命中已核对同版本清单中的类型和记录号，缺项回源后进入 cacheObserved。
        if (!operation.cacheManifest || operation.provisional || operation.cacheObserved?.size) {
          const publication = coreRecordCache?.publish?.(operation.cacheScope, operation.cacheWitness, [...(operation.cacheObserved?.values() ?? [])], cacheRecordRefs(checkpoint, indexKeys), operation.cacheVersion,
            () => verifyCacheRootGeneration(current, signal));
          if (ttOpen) ttOpen.cacheJob('publication', publication);
          else void Promise.resolve(publication).catch(() => {});
        }
      };
      if (mode === V3_READ_MODES.projection && typeof deferProjectionCache === 'function') {
        deferProjectionCache(updateCache, reachable);
      } else updateCache();
    }
    return annotateQianshiFollowingReviews(reachable);
    }, identityOverride, signal);
  }
  const forIdentity = identityValue => {
    const fixedIdentity = identity(identityValue);
    const leaseKey = collection(fixedIdentity);
    identityViewBorrowers.set(leaseKey, (identityViewBorrowers.get(leaseKey) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = Math.max(0, (identityViewBorrowers.get(leaseKey) ?? 1) - 1);
      if (remaining) { identityViewBorrowers.set(leaseKey, remaining); return; }
      identityViewBorrowers.delete(leaseKey);
      const stagedPrefix = `${leaseKey}\u0000`;
      for (const key of stagedCoreRecords.keys()) if (key.startsWith(stagedPrefix)) stagedCoreRecords.delete(key);
      try { if (!sameIdentity(fixedIdentity, capture())) clearConfirmedIdentity(fixedIdentity); }
      catch { clearConfirmedIdentity(fixedIdentity); }
    };
    return Object.freeze({
      readRoot: (_, ttCommit, summarySignal, traceRoot) => readRoot(fixedIdentity, ttCommit, summarySignal, traceRoot),
      readRecord: (recordType, idOrKey) => readRecord(recordType, idOrKey, fixedIdentity),
      readReachable: (options = {}) => readReachable({ ...options, identity: fixedIdentity }),
      putRecord: (record, options = {}) => putRecord(record, options, fixedIdentity),
      putRecords: (records, options = {}) => putRecords(records, options, fixedIdentity),
      replaceRecord: (record, revision, options = {}) => replaceRecord(record, revision, options, fixedIdentity),
      settleRun: (record, revision) => settleRun(record, revision, fixedIdentity),
      commitRoot: (root, revision, options = {}) => commitRoot(root, revision, options, fixedIdentity),
      release,
      recordKey,
    });
  };
  return Object.freeze({
    readRoot,
    readRecord,
    readReachable,
    putRecord,
    putRecords,
    replaceRecord,
    settleRun,
    commitRoot,
    forIdentity,
    invalidate() { confirmedContent.clear(); },
    recordKey,
  });
}
