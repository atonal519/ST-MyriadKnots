import { selectRecallMemories } from './memory-snapshot.js';
import { collectRawVectorSources, projectVectorSources, rawSourceKey } from './vector-source.js';
import { assessMemoryCoverageFromHost, memoryCoverageHostBindings } from './memory-coverage.js';
import { memorySourceFloorIds } from './memory-schema.js';

function sameRootVersion(rootResult, reachable, targetChatId) {
  const root = rootResult?.data, cachedRoot = reachable?.root;
  return rootResult?.status === 'ready' && ['ready', 'needsReseal'].includes(reachable?.status)
    && root?.chatId === targetChatId && cachedRoot?.chatId === targetChatId
    && rootResult.revision === reachable.rootRevision
    && root.headCheckpointId === cachedRoot.headCheckpointId
    && root.narrativeGeneration === cachedRoot.narrativeGeneration
    && root.sourceSnapshotFingerprint === cachedRoot.sourceSnapshotFingerprint;
}

// 调度只记录读取器会消费的有序原文。复用正式指纹，旧冻结快照无指纹时比较实际文字。
export function vectorScheduleSourceKey(reachable, coverage) {
  if (!reachable?.root || !['ready', 'needsReseal'].includes(reachable.status)) return null;
  const { activeMemories, floorById } = selectRecallMemories(reachable);
  const keys = rows => rows.map(raw => [rawSourceKey(raw), raw.fingerprint ? null : raw.canonicalContent]);
  const candidates = memoryCoverageHostBindings(coverage)?.candidateByFloorId;
  const host = candidates && activeMemories.every(memory => memorySourceFloorIds(memory).every(id => candidates.has(id)))
    ? collectRawVectorSources(activeMemories, floorById, candidates) : null;
  const stored = collectRawVectorSources(activeMemories, floorById);
  const generation = reachable.root.narrativeGeneration;
  // Common long-chat case: both independent selections produced the same
  // ordered source keys. Match every rawSourceKey field, including the
  // anchor. A legacy record without a fingerprint also needs its exact text.
  if (host && stored.length >= 512 && host.length === stored.length && typeof generation === 'string'
    && stored.every((row, i) => {
      const current = host[i];
      return row.floorId === current.floorId && row.assistantSeq === current.assistantSeq
        && row.memoryFloorId === current.memoryFloorId && row.memoryAssistantSeq === current.memoryAssistantSeq
        && row.fingerprint === current.fingerprint && (row.fingerprint || row.canonicalContent === current.canonicalContent);
    })) {
    const list = JSON.stringify(keys(stored));
    return `[${JSON.stringify(generation)},${list},${list}]`;
  }
  return JSON.stringify([generation, keys(stored), host ? keys(host) : null]);
}

// A fresh root read is cheap; only borrow a graph already validated for that exact root.
export async function readVectorSource({ store, targetIdentity, cachedReachable = null, getReachable = () => cachedReachable,
  currentBody = false, getHostSnapshot, sanitizerOptions = {}, getCoverage, trace } = {}) {
  if (!store || typeof store.readRoot !== 'function' || typeof store.readReachable !== 'function') {
    throw new TypeError('V3 vector source store 无效');
  }
  const chatId = targetIdentity?.chatId;
  if (typeof chatId !== 'string' || !chatId) throw new TypeError('V3 vector source target 无效');
  const rootStart = trace?.now();
  trace?.add('sourceRootReads');
  const rootResult = await store.readRoot();
  trace?.stage('sourceRootMs', rootStart);
  // Foundation may finish loading while the root read waits on native storage.
  cachedReachable = getReachable();
  let source, exitPoint;
  if (sameRootVersion(rootResult, cachedReachable, chatId)) {
    source = cachedReachable;
    exitPoint = 'validatedSnapshot';
  } else {
    const fallbackStart = trace?.now();
    trace?.add('sourceGraphReads');
    source = await store.readReachable({ mode: 'projection', allowRecallCseFallback: true });
    trace?.stage('sourceGraphMs', fallbackStart);
    exitPoint = source?.status === 'stale' ? 'stale' : ['ready', 'needsReseal'].includes(source?.status) ? 'ready' : 'unavailable';
  }
  if (trace) trace.data.sourcePath = exitPoint;
  const sourceReadAttempts = Object.freeze({ lightweightRootReads: 1,
    reachableReads: exitPoint === 'validatedSnapshot' ? 0 : 1, exitPoint });
  if (!['ready', 'needsReseal'].includes(source?.status) || !source.root || !source.checkpoint
    || source.root.chatId !== chatId) {
    return Object.freeze({ status: source?.status === 'stale' ? 'stale' : 'unavailable', sourceReadAttempts });
  }
  const projectionStart = trace?.now();
  const { floors, activeMemories } = selectRecallMemories(source);
  let currentCandidates = null;
  if (currentBody) {
    const snapshot = getHostSnapshot?.();
    if (snapshot?.context?.chatMetadata?.qianqianjie?.chatId !== chatId || !Array.isArray(snapshot.chat)) {
      return Object.freeze({ status: 'stale', sourceReadAttempts });
    }
    const bindings = memoryCoverageHostBindings(getCoverage?.(source))
      ?? memoryCoverageHostBindings(await assessMemoryCoverageFromHost({ reachable: source, snapshot, sanitizerOptions }));
    currentCandidates = bindings?.candidateByFloorId;
    // 部分加载或重复标记时不能把未对上的记忆当成删楼，更不能退回旧正文。
    if (!currentCandidates || activeMemories.some(memory => memorySourceFloorIds(memory).some(id => !currentCandidates.has(id)))) {
      return Object.freeze({ status: 'unmatched', sourceReadAttempts });
    }
  }
  const { rawSources } = await projectVectorSources(activeMemories, floors, { includeSummaries: false, currentCandidates });
  trace?.stage('sourceProjectionMs', projectionStart);
  return Object.freeze({ status: 'ready', chatId: source.root.chatId,
    narrativeGeneration: source.root.narrativeGeneration, headCheckpointId: source.root.headCheckpointId,
    rootRevision: source.rootRevision, sourceSnapshotFingerprint: source.root.sourceSnapshotFingerprint,
    rawSources, sourceReadAttempts });
}
