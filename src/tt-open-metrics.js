// Never capture bodies, file names, chat identifiers or request URLs in diagnostics.
const now = () => globalThis.performance?.now?.() ?? Date.now();
export function observeFrames(data, origin = now()) {
  if (typeof globalThis.requestAnimationFrame !== 'function' || typeof globalThis.cancelAnimationFrame !== 'function') return () => {};
  let stopped = false, previous = now(), id;
  function frame() {
    if (stopped) return;
    const current = now();
    if (!globalThis.document?.hidden && previous != null) {
      data.frames = (data.frames ?? 0) + 1;
      if (current - previous > (data.maxFrameGapMs ?? 0)) {
        data.maxFrameGapMs = current - previous;
        data.maxFrameGapAtMs = Math.max(0, previous - origin);
      }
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

// The host's existing per-generation observer can still see a resource
// after the page Resource Timing buffer fills. Keep only relative numbers.
export function observedRequest(start, send, read) {
  if (!read || send.interrupted || send.interceptorEndMs == null) return;
  try {
    const base = globalThis.performance?.timeOrigin + start;
    if (!Number.isFinite(base)) return;
    const observed = read();
    if (observed.status !== 'complete' || observed.droppedCount) return;
    const rows = observed.requests.filter(row => row.label === '生成请求' &&
      row.startedAt >= base + send.interceptorEndMs && row.startedAt <= base + send.endMs);
    if (rows.length > 1) return { status: 'ambiguous' };
    if (!rows.length) return;
    const row = rows[0];
    return { status: 'resourceCandidate',
      fetchStartMs: (row.fetchStartedAt ?? row.startedAt) - base,
      requestStartMs: row.requestStartedAt == null ? null : row.requestStartedAt - base,
      ...(row.responseStartedAt >= row.requestStartedAt && row.requestStartedAt != null &&
        { responseWaitMs: row.responseStartedAt - row.requestStartedAt }) };
  } catch { /* Optional observer data must never interrupt host cleanup. */ }
}

export function snapshotOpen(open) {
  if (!open) return;
  const { data } = open;
  if (!data.send) return { ...data };
  const measure = send => {
    const { observedHttp, ...details } = send;
    const resource = requestObservation(open.start, send, send.endMs ?? send.cutoffMs ?? now() - open.start);
    const mismatch = observedHttp && resource && (resource.status !== observedHttp.status ||
      Math.abs(resource.fetchStartMs - observedHttp.fetchStartMs) > 1);
    const http = mismatch ? { status: 'ambiguous' } : observedHttp ?? resource ?? { status: 'unobserved' };
    return { ...details, http };
  };
  const send = measure(data.send);
  return { ...data, send, firstSend: data.firstSend === data.send ? send : measure(data.firstSend) };
}
