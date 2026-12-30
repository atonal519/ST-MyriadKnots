import { sha256 } from '../identity.js';
import { ttDaily, recallTurn } from '../tt-daily.js';

// No timers survive the operation. Only pause between completed batches, never
// while holding a storage lock or an IndexedDB transaction.
export function loadTurns(ttOpen) {
  if (!ttDaily() || !globalThis.document) return null;
  const clock = () => globalThis.performance?.now?.() ?? Date.now();
  const foreground = ttOpen && typeof globalThis.scheduler?.postTask === 'function' && recallTurn(undefined,true);
  let start = clock(), turns = 0;
  return async () => {
    if (clock() - start < 7) return;
    const scheduler = globalThis.scheduler;
    const before = ttOpen && clock();
    if (foreground && !document.hidden) await foreground();
    else if (scheduler?.yield && (++turns % 2 || document.hidden)) await scheduler.yield();
    else if (!document.hidden) await new Promise(resolve => setTimeout(resolve, 0));
    else { start = clock(); return; }
    ttOpen?.count?.('graphYields');
    ttOpen?.stage?.('graphYieldMs', before);
    start = clock();
  };
}

// Only these four immutable sequences are candidates. Use the validated,
// unprojected records in checkpoint order, before entity bounds are derived.
// Keep serialization bounded. A missing proof only costs a cold read.
export async function coreProof(root, revision, { floorResults, memoryResults, entityResults, deltaResults }, signal) {
  if (!root.sourceSnapshotFingerprint || !Number.isSafeInteger(revision)) return null;
  const pause = loadTurns();
  const parts = ['tt-core-v1', root.chatId, revision, root.headCheckpointId, root.narrativeGeneration, root.sourceSnapshotFingerprint];
  try {
    for (const rows of [floorResults, memoryResults, entityResults, deltaResults]) {
      parts.push(rows.length);
      for (let i = 0; i < rows.length; i += 64) {
        if (signal?.aborted) return null;
        const block = rows.slice(i, i + 64);
        if (block.some(row => !row.generationId || !row.recordId || row.status !== 'ready')) return null;
        parts.push(await sha256(JSON.stringify(block.map(row => [row.recordId, row.generationId, row.revision, row.data]))));
        if (pause) await pause();
      }
    }
    return 'v1:' + await sha256(JSON.stringify(parts));
  } catch { return null; }
}
