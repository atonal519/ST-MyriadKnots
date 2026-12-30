import { sha256 } from '../identity.js';

// This database belongs only to the local diagnostic. Never write chat data,
// account names, text, request IDs, endpoints, provider errors or receipt keys.
const LIMIT = 1024, SESSION_LIMIT = 128;
const types = ['normal', 'regenerate', 'swipe', 'continue'];
const statuses = ['ready', 'empty', 'error', 'stale', 'cancelled', 'skipped'];
const reasons = ['ready', 'cached', 'disabled', 'unindexed', 'changed', 'unavailable', 'cancelled',
  'dimensionMismatch', 'VECTOR_INDEX_LOAD_TIMEOUT', 'VECTOR_TIMEOUT', 'VECTOR_QUERY_BUDGET_EXHAUSTED',
  'VECTOR_ABORTED', 'timeout', 'error', 'unknown'];
const retries = ['retry_succeeded', 'retry_failed', 'budget_exhausted', 'not_retried', 'cancelled'];
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const pick = (values, v, fallback = null) => values.includes(v) ? v : fallback;

// Project again when reading. Data from the local store is not trusted.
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

function transaction(scope, entry) {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open('qqj-local-recall-history-v1', 1);
    let db, result, expired = false;
    const timer = setTimeout(fail, 3000);
    function fail() { expired = true; clearTimeout(timer); db?.close(); reject(new Error('history unavailable')); }
    req.onerror = req.onblocked = fail;
    req.onupgradeneeded = () => {
      if (expired) { req.transaction.abort(); return; }
      req.result.createObjectStore('rounds', { autoIncrement: true }).createIndex('scope', 'scope');
    };
    req.onsuccess = () => {
      db = req.result;
      if (expired) { db.close(); return; }
      try {
        const tx = db.transaction('rounds', entry ? 'readwrite' : 'readonly');
        const store = tx.objectStore('rounds');
        tx.onabort = fail;
        tx.oncomplete = () => { clearTimeout(timer); db.close(); resolve(result); };
        if (entry) {
          const added = store.add({ scope, ...entry });
          added.onsuccess = () => {
            if (added.result > LIMIT) store.delete(IDBKeyRange.upperBound(added.result - LIMIT));
          };
        } else {
          const read = store.index('scope').getAll(scope, LIMIT);
          read.onsuccess = () => { result = read.result; };
        }
      } catch { fail(); }
    };
  });
}

export function createRecallHistory({ account, store = transaction }) {
  const recent = [];
  let serial = 0;
  let session;
  try { session = globalThis.crypto?.randomUUID?.(); } catch { /* optional in restricted WebViews */ }
  session ??= Date.now() + '-' + Math.random().toString(36).slice(2);
  const identity = chatId => {
    if (typeof chatId !== 'string' || !chatId) return null;
    const user = String(account?.() ?? '').trim();
    return { user, key: JSON.stringify([user, chatId]) };
  };
  // Capture identity before awaiting the selector. A late stop cannot attach a
  // result to the newly opened chat. The IDB transaction never delays release.
  function start(chatId) {
    const owner = identity(chatId);
    if (!owner) return null;
    let finished = false;
    return (op, last) => {
      if (finished) return;
      finished = true;
      const row = recallHistoryRow(op, last);
      if (!row || op.chatId && op.chatId !== chatId) return;
      const entry = { id: session + '-' + (++serial), row };
      const item = { owner: owner.key, entry, saved: false };
      recent.push(item);
      if (recent.length > SESSION_LIMIT) recent.shift();
      if (owner.user) void sha256(owner.key).then(scope => store(scope, entry))
        .then(() => { item.saved = true; }).catch(() => {});
    };
  }
  async function read(currentChatId) {
    const owner = identity(currentChatId());
    if (!owner) return null;
    const pending = new Set(recent.filter(item => !item.saved));
    let saved = null;
    try { if (owner.user) saved = await store(await sha256(owner.key)); } catch { /* use the session ring */ }
    if (owner.key !== identity(currentChatId())?.key) return null;
    const local = recent.filter(item => item.owner === owner.key && (!saved || !item.saved || pending.has(item)));
    const merged = new Map();
    for (const entry of [...(saved ?? []), ...local.map(item => item.entry)]) {
      const row = clean(entry?.row);
      if (row && typeof entry.id === 'string') merged.set(entry.id, row);
    }
    const rows = [...merged.values()].sort((a,b) => b.at - a.at).slice(0, LIMIT);
    return { rows, storage: !saved ? 'session' : local.length ? 'partial' : 'local', limit: saved ? LIMIT : SESSION_LIMIT };
  }
  return { start, read };
}
