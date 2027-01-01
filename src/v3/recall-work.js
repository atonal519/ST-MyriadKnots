import { ttDaily, recallTurn } from '../tt-daily.js';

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

// Sort complete, dense candidate lists only. Every comparison uses the
// original rule, with the earlier run winning ties (stable Array.sort).
// The scratch array belongs to this traversal and holds only references.
export function* orderRecallRows(rows, compare) {
  const n = rows.length;
  if (n < 4096 || !ttDaily()) return rows.sort(compare);
  const block = 1024;
  let from = rows, to;
  for (let i = 0; i < n; i += block) {
    yield;
    const run = rows.slice(i, i + block).sort(compare);
    for (let j = 0; j < run.length; j++) rows[i + j] = run[j];
  }
  for (let width = block; width < n; width *= 2) {
    let ordered = true;
    for (let i = width; i < n; i += width) {
      if (compare(from[i - 1], from[i]) > 0) { ordered = false; break; }
    }
    if (ordered) return from;
    to ??= new Array(n);
    for (let i = 0; i < n; i += 2 * width) {
      const mid = Math.min(i + width, n), end = Math.min(i + 2 * width, n);
      if (mid === end || compare(from[mid - 1], from[mid]) <= 0) {
        for (let k = i; k < end; k++) {
          if (k % 512 === 0) yield;
          to[k] = from[k];
        }
        continue;
      }
      let left = i, right = mid;
      for (let k = i; k < end; k++) {
        if (k % 512 === 0) yield;
        const takeRight = right < end && (left === mid || compare(from[left], from[right]) > 0);
        to[k] = takeRight ? from[right++] : from[left++];
      }
    }
    [from, to] = [to, from];
  }
  return from;
}

export async function scheduleRecallWork(steps, signal, work, onYield) {
  const clock = () => globalThis.performance?.now?.() ?? Date.now();
  const turn = recallTurn(undefined, ttDaily() && 'adaptive');
  let start = clock();
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const measuring = onYield?.step;
    const entered = measuring ? clock() : 0;
    const step = steps.next();
    const ended = clock();
    if (measuring) measuring(entered, ended);
    if (step.done) return step.value;
    if (ended - start < 6) continue;
    const state = onYield?.screen?.();
    const waiting = onYield && clock();
    work?.wait('yield');
    const method = await turn();
    onYield?.(clock() - waiting, method, waiting, state);
    work?.resume();
    start = clock();
  }
}
