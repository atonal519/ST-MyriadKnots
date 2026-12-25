// Never capture bodies, file names, chat identifiers or request URLs in diagnostics.
const now = () => globalThis.performance?.now?.() ?? Date.now();
export function observeFrames(data) {
  if (typeof globalThis.requestAnimationFrame !== 'function' || typeof globalThis.cancelAnimationFrame !== 'function') return () => {};
  let stopped = false, previous = now(), id;
  function frame() {
    if (stopped) return;
    const current = now();
    if (!globalThis.document?.hidden && previous != null) {
      data.frames = (data.frames ?? 0) + 1;
      data.maxFrameGapMs = Math.max(data.maxFrameGapMs ?? 0, current - previous);
    }
    previous = globalThis.document?.hidden ? null : current;
    if (!stopped && current - begin < 300000) id = globalThis.requestAnimationFrame(frame);
  }
  const begin = previous;
  id = globalThis.requestAnimationFrame(frame);
  return () => {
    stopped = true;
    globalThis.cancelAnimationFrame(id);
    if (previous != null && !globalThis.document?.hidden) data.lastFrameWaitMs = now() - previous;
  };
}

export function vectorTrace(open) {
  const data = open.data.vector = { startMs: open.at(), status: 'running', stages: {}, chunks: 0, characters: 0,
    witnessBatches: 0, manifestReads: 0, shardReads: 0, clientReads: 0, clientWrites: 0, embedCalls: 0,
    sourceRootReads: 0, sourceGraphReads: 0, storageReadCalls: 0, storageWriteCalls: 0,
    newChunks: 0, reusedChunks: 0, explicitYields: 0, yieldMs: 0 };
  return {
    data,
    now,
    add(key, n = 1) { data[key] += n; },
    stage(key, start) { data.stages[key] = (data.stages[key] ?? 0) + now() - start; },
    finish(status, info) {
      data.status = status;
      data.endMs = open.at();
      data.durationMs = data.endMs - data.startMs;
      data.overlapMs = Math.max(0, Math.min(open.data.totalMs ?? data.endMs, data.endMs) - data.startMs);
      data.newChunks = info?.newChunks ?? 0;
      data.reusedChunks = status === 'unchanged' ? data.chunks : (info?.reusedChunks ?? 0);
    },
  };
}

// Resource Timing can show a browser request starting, not JS object creation,
// physical transmission or delivery. Only correlate a unique local candidate.
export function requestObservation(start, send, end) {
  if (!send || send.interceptorEndMs == null || send.interrupted) return;
  try {
    const resources = globalThis.performance?.getEntriesByType?.('resource');
    if (!resources || !globalThis.location?.origin) return;
    let candidate;
    for (const row of resources) {
      const offset = row.startTime - start;
      if (row.initiatorType !== 'fetch' || offset < send.interceptorEndMs || offset > end) continue;
      const url = new URL(row.name);
      if (url.origin !== globalThis.location.origin ||
          !/^\/api\/backends\/(chat-completions|text-completions)\/generate$/.test(url.pathname)) continue;
      if (candidate) return { status: 'ambiguous' };
      candidate = row;
    }
    if (candidate) return { status: 'resourceCandidate', fetchStartMs: (candidate.fetchStart || candidate.startTime) - start,
      requestStartMs: candidate.requestStart > 0 ? candidate.requestStart - start : null };
  } catch { /* No Resource Timing support in this host. */ }
}

export function snapshotOpen(open) {
  if (!open) return;
  const { data } = open;
  if (!data.send) return data;
  const send = data.send;
  const http = requestObservation(open.start, send, send.endMs ?? now() - open.start);
  return { ...data, send: { ...send, http: http ?? { status: 'unobserved' } } };
}
