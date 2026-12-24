import { ttDaily } from '../tt-daily.js';

// Even two dozen dense memories can fill all 48 candidate slots.
export const sliceRecall = source => ttDaily() && (
  (source?.floorMemories?.length ?? 0) >= 16 || (source?.cseChanges?.length ?? 0) >= 512
  || (source?.entities?.length ?? 0) >= 512
);

// The synchronous API and the TT scheduler drain exactly the same traversal.
// No intermediate result is published. Only the caller may commit a selection.
export function finishRecallWork(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export async function scheduleRecallWork(steps, signal) {
  const clock = () => globalThis.performance?.now?.() ?? Date.now();
  let start = clock(), turns = 0;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const step = steps.next();
    if (step.done) return step.value;
    if (clock() - start < 6) continue;
    // Chromium can keep running boosted yield continuations ahead of ordinary
    // tasks. Give timers a turn as well. Hidden pages can throttle timers heavily.
    const scheduler = globalThis.scheduler;
    if (typeof scheduler?.yield === 'function' && (++turns % 2 || globalThis.document?.hidden)) await scheduler.yield();
    else await new Promise(resolve => setTimeout(resolve, 0));
    start = clock();
  }
}
