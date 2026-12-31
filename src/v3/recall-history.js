// Keep only projected counters and fixed status codes for this page.
const LIMIT = 32;
const types = ['normal', 'regenerate', 'swipe', 'continue'];
const statuses = ['ready', 'empty', 'error', 'stale', 'cancelled', 'skipped'];
const reasons = ['ready', 'cached', 'disabled', 'unindexed', 'changed', 'unavailable', 'cancelled',
  'dimensionMismatch', 'VECTOR_INDEX_LOAD_TIMEOUT', 'VECTOR_TIMEOUT', 'VECTOR_QUERY_BUDGET_EXHAUSTED',
  'VECTOR_ABORTED', 'timeout', 'error', 'unknown'];
const retries = ['retry_succeeded', 'retry_failed', 'budget_exhausted', 'not_retried', 'cancelled'];
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const pick = (values, v, fallback = null) => values.includes(v) ? v : fallback;

function clean(row) {
  if (!row || !types.includes(row.type) || !statuses.includes(row.status) || !count(row.at) || row.at > 8640000000000000) return null;
  const value = {
    at: row.at, type: row.type, userIndex: count(row.userIndex), status: row.status, reused: row.reused === true,
    sourceAt: count(row.sourceAt), vector: pick(reasons, row.vector, 'unknown'), candidates: count(row.candidates),
    fallback: row.fallback === true, partialMemory: row.partialMemory === true, partialState: row.partialState === true,
    partialPlace: row.partialPlace === true, partialProgress: row.partialProgress === true,
    selectedFloors: count(row.selectedFloors), rawFloors: count(row.rawFloors),
    attempts: count(row.attempts), totalMs: count(row.totalMs), vectorMs: count(row.vectorMs),
    requests: count(row.requests), retry: pick(retries, row.retry), firstTimeout: row.firstTimeout === true,
    retryMs: count(row.retryMs),
  };
  const done = ['ready','empty'].includes(value.status);
  const ok = ['ready','cached'].includes(value.vector);
  const absent = ['disabled','unindexed','unknown'].includes(value.vector);
  // null means no decision (stopped, unknown, disabled or no eligible source).
  const partial = value.fallback || value.partialMemory || value.partialState || value.partialPlace || value.partialProgress;
  value.degraded = !done ? null : partial ? true : ok ? false : absent ? null : true;
  return value;
}

export function recallHistoryRow(op, last) {
  const selection = last?.selectorDiagnostic ?? op.diagnostics?.at(-1)?.selectorDiagnostic;
  const reused = last?.reusedReceipt === true;
  const v = reused ? selection?.semantic : op.vectorResult ?? selection?.semantic;
  const attempts = Array.isArray(v?.requestAttempts) ? v.requestAttempts : [];
  const status = pick(statuses, last?.status, 'cancelled');
  const selected = last?.selectedFloors;
  const skipped = Array.isArray(last?.skipReasons) ? last.skipReasons : [];
  const code = v?.status;
  return clean({
    at: op.started, type: op.type, userIndex: op.user?.index, status, reused,
    sourceAt: reused ? Date.parse(last?.createdAt) : null,
    vector: pick(reasons, code, typeof code === 'string' && code.startsWith('VECTOR_') ? 'error' : 'unknown'),
    candidates: v?.candidateCount, fallback: selection?.mode === 'fallback',
    partialMemory: skipped.includes('memoryNotReady') || skipped.includes('coverageUnconfirmed'),
    partialState: skipped.includes('dynamicStateCoverageIncomplete') || skipped.includes('cseReplayUnavailable'),
    partialPlace: skipped.includes('placeSourceUnavailable'),
    partialProgress: skipped.includes('optionalQianshiChanged') || skipped.includes('optionalQianshiDeletionUnavailable'),
    selectedFloors: selected?.length, rawFloors: selected?.filter(f => f?.rawWitnesses?.length).length,
    attempts: op.diagnostics?.length, totalMs: Math.max(0, Date.now() - op.started),
    // A swipe inherits the outcome of its source. Do not count its old query twice.
    vectorMs: reused ? null : v?.durationMs,
    requests: reused || code === 'VECTOR_INDEX_LOAD_TIMEOUT' ? 0 : v?.requestCount,
    retry: reused ? null : v?.retryOutcome, firstTimeout: !reused && attempts[0]?.result === 'timeout',
    retryMs: reused ? null : attempts[1]?.durationMs,
  });
}


export function createRecallHistory({ account }) {
  const recent = [];
  function identity(chatId) {
    const user = String(account() ?? '').trim();
    return user && typeof chatId === 'string' && chatId ? JSON.stringify([user, chatId]) : null;
  }

  // A delayed completion still belongs to the account and chat that started it.
  function start(chatId) {
    const owner = identity(chatId);
    if (!owner) return null;
    let finished = false;
    return (op, last) => {
      if (finished) return;
      finished = true;
      if (op.chatId && op.chatId !== chatId) return;
      const row = recallHistoryRow(op, last);
      if (!row) return;
      recent.push({ owner, row });
      if (recent.length > LIMIT) recent.shift();
    };
  }

  function read(chatId) {
    const owner = identity(chatId);
    if (!owner) return null;
    const rows = recent.filter(item => item.owner === owner).reverse().map(item => ({ ...item.row }));
    return { rows, limit: LIMIT };
  }
  return { start, read };
}
