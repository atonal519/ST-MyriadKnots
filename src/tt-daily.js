// Enable TT scheduling only on hosts with the native extension store.
export const ttDaily = () => Boolean(globalThis.__TAURITAVERN__?.api?.extension?.store);

// Keep the 6 ms slices. With postTask, yield to input twice per ordinary
// queue turn at most. A slow slice ends the pair early.
export function recallTurn(report, ordinaryTasks = false) {
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  let boosted = 0, lastOrdinary = now(), delayed = false, failed = false;
  // Several short foreground timers can cost as much as one slow timer.
  // Only this pass changes queues. Selection keeps its own boost limit.
  let postFailed = false, timerWait = 0;
  return async () => {
    const start = now(), scheduler = globalThis.scheduler;
    const visible = globalThis.document?.hidden === false;
    const opening = ordinaryTasks === true;
    const post = (opening || (ordinaryTasks === 'adaptive' && timerWait >= 8)) && visible && !postFailed
      && typeof scheduler?.postTask === 'function';
    const allowance = (opening && post) || (delayed && visible) ? 2 : 1;
    // A slow first step must not bypass every scheduler checkpoint.
    const normalDue = boosted >= allowance || (boosted > 0 && start - lastOrdinary >= (opening && post ? 16 : 18));
    if (!failed && typeof scheduler?.yield === 'function' && (globalThis.document?.hidden || !normalDue)) {
      try { await scheduler.yield(); } catch { failed = true; }
      if (!failed) {
        boosted++;
        report?.(now() - start);
        return 'scheduler';
      }
    }
    // A normal foreground task gives input and earlier work a turn without
    // the nested-timer clamp. Keep boosts bounded and preserve the timer
    // path on older hosts, hidden pages, or a rejected scheduler call.
    let method = 'timer';
    if (post) {
      try {
        await scheduler.postTask(() => {}, { priority:'user-visible' });
        method = 'postTask';
      } catch { postFailed = true; }
    }
    if (method === 'timer') await new Promise(resolve => setTimeout(resolve, 0));
    lastOrdinary = now();
    boosted = 0;
    delayed = visible && lastOrdinary - start >= 16;
    if (visible && method === 'timer') timerWait += lastOrdinary - start;
    report?.(lastOrdinary - start);
    return method;
  };
}

// Alternate an immediate continuation with a normal task. Never turn a
// background WebView's timer floor into a busy loop.
export function scanTurn({ ordinaryTasks = false } = {}) {
  let turns = 0, rejected = false;
  const timer = () => new Promise(resolve => setTimeout(resolve, 0));
  return async () => {
    if (++turns % 2 && globalThis.document?.hidden === false && typeof globalThis.scheduler?.yield === 'function') {
      try { await globalThis.scheduler.yield(); }
      catch { await timer(); }
    } else if (ordinaryTasks && !rejected && globalThis.document?.hidden === false
      && typeof globalThis.scheduler?.postTask === 'function') {
      // Keep an ordinary task between continuations. A foreground timer
      // can be clamped even when the previous slice took less than 1 ms.
      try { await globalThis.scheduler.postTask(() => {}, { priority: 'user-visible' }); }
      catch { rejected = true; await timer(); }
    } else await timer();
  };
}

// A single generation of display-only parsing results. Never reuse a computed
// summary time: manual overrides and the effective memory are read on each load.
export function clockPass(previous, scope, force) {
  const current = { scope, rows: new Map() };
  const prior = !force && previous?.scope === scope ? previous.rows : null;
  let remaining = 4 * 1024 * 1024; // UTF-16 units, including the selected body
  function parse(id, inputs, compute) {
    const old = prior?.get(id);
    const hit = old && inputs.length === old.inputs.length && inputs.every((value, i) => value === old.inputs[i]);
    const text = hit ? old.text : compute();
    if (current.rows.size < 8192) {
      const size = inputs.reduce((n, value) => n + (typeof value === 'string' ? value.length : 0), text.length);
      if (size <= remaining) {
        current.rows.set(id, hit ? old : { inputs, text });
        remaining -= size;
      }
    }
    return text;
  }
  return { current, parse };
}

// A single bounded pass per live, verified projection root. Weak keys let the
// snapshot and its strings go together on invalidation. Never cache bindings,
// exclusion decisions, the chosen swipe, or the final coverage result.
const coverageRows = new WeakMap();

// The scan has already hashed this exact string. The position is only a
// lookup hint, never evidence of floor identity, binding or visibility.
export function openingBodyFingerprint(scan, floor) {
  if (!scan || scan.chatId !== floor.chatId) return;
  const row = coverageRows.get(scan)?.rows.get(floor.hostLocator.messageIndex);
  if (row && row.canonical === floor.content.canonicalContent) return row.canonicalFingerprint;
}

// The opening scan runs before the verified root exists. Move only the
// bounded per-message computation memo into this load's empty root slot.
// A fresh scan still selects every reply, inspects markers and checks anchors.
export function seedOpeningCoverage(scan, root) {
  if (!scan?.chatId || root?.chatId !== scan.chatId || coverageRows.has(root)) return;
  const memo = coverageRows.get(scan);
  if (!memo) return;
  coverageRows.delete(scan);
  coverageRows.set(root, memo);
}
export function coveragePass(root, chatId, options) {
  if (!root || typeof root !== 'object' || !chatId || root.chatId !== chatId) return null;
  const keep = options.keepTags ?? 'content', extra = options.extraTags ?? '';
  if (typeof keep !== 'string' || typeof extra !== 'string') return null;
  const previous = coverageRows.get(root);
  const prior = previous?.keep === keep && previous.extra === extra ? previous.rows : null;
  const rows = new Map();
  let remaining = 4 * 1024 * 1024;
  return {
    get(index, raw) {
      const row = prior?.get(index);
      return row?.raw === raw ? row : null;
    },
    save(index, raw, canonical, rawFingerprint, canonicalFingerprint, proofInput, proof) {
      const size = raw.length + (raw === canonical ? 0 : canonical.length) + (proofInput?.length ?? 0);
      if (rows.size >= 8192 || size > remaining) return;
      remaining -= size;
      rows.set(index, { raw, canonical, rawFingerprint, canonicalFingerprint, proofInput, proof });
    },
    finish() {
      if (coverageRows.get(root) === previous) coverageRows.set(root, { keep, extra, rows });
    },
  };
}
