// A save may defer only the replies of already dispatched, independent
// old-floor requests. No host lock, response body or general "idle" flag.
const resumed = new WeakSet();

// Only a response actually deferred by a peer gets extra work boundaries.
// Yield outside transport, database transactions and the final host checks.
export function resumedWork(budget, signal) {
  if (!resumed.delete(budget)) return null;
  let since = performance.now();
  return async () => {
    if (performance.now() - since >= 8) {
      await new Promise(resolve => setTimeout(resolve, 0));
      since = performance.now();
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  };
}

// A zero-delay timer alone can join the frame that confirmed the save.
// Give that frame a chance to paint. A suspended WebView may stop firing RAF.
function afterConfirmationFrame() {
  return new Promise(resolve => {
    if (globalThis.document?.visibilityState !== 'visible' ||
        typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') {
      setTimeout(resolve, 0);
      return;
    }
    const frame = requestAnimationFrame(() => {
      clearTimeout(fallback);
      setTimeout(resolve, 0);
    });
    const fallback = setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve();
    }, 40);
  });
}

export function createRewriteSaveWindow(snapshot, waits, client) {
  const claims = new WeakMap();
  function begin({ chat, messageId, message }, signal) {
    if (!signal || signal.aborted || typeof signal.addEventListener !== 'function') return;
    const host = snapshot(), chatId = host.context?.chatMetadata?.qianqianjie?.chatId;
    if (!chatId || !host.chatId || chat !== host.chat || !Number.isSafeInteger(messageId) ||
        chat[messageId] !== message || message?.is_user !== false || message.is_system) return;
    const pending = waits();
    if (!pending?.length || pending.length > 2 || pending.some(t => t.chat !== chat || t.hostChatId !== host.chatId || t.chatId !== chatId ||
        !Number.isSafeInteger(t.through) || t.through < 0 || t.through >= messageId ||
        !t.budget || claims.has(t.budget) || !client.isWaitingForReply(t.budget))) return;
    const claim = { signal, chat, message, messageId, swipe: message.swipe_id ?? 0, chatId, hostId: host.chatId };
    const budgets = pending.map(t => t.budget);
    let timer;
    function release() {
      clearTimeout(timer);
      signal.removeEventListener('abort', release);
      for (const b of budgets) if (claims.get(b) === claim) claims.delete(b);
      claim.finish();
    }
    claim.done = new Promise(resolve => { claim.finish = resolve; });
    signal.addEventListener('abort', release, { once: true });
    // Bound only this courtesy delay if the peer disappears. No write is
    // unlocked or accepted by this timer. Normal validity checks still run.
    timer = setTimeout(release, 31000);
    for (const b of budgets) claims.set(b, claim);
    return true;
  }
  function matches(c, host) {
    return c.chat === host.chat && c.hostId === host.chatId &&
      c.chatId === host.context?.chatMetadata?.qianqianjie?.chatId &&
      c.chat[c.messageId] === c.message && (c.message.swipe_id ?? 0) === c.swipe;
  }
  function parked(budget, target, host) {
    const c = claims.get(budget);
    return !!c && c.signal === target.saveSignal && c.messageId === target.messageId &&
      c.message === target.message && matches(c, host) && c.parked?.has(budget) === true;
  }
  function wrap(generate) {
    return async options => {
      const reply = await generate(options);
      const { transportBudget: budget, signal } = options;
      const c = claims.get(budget);
      if (c && !c.signal.aborted && !signal?.aborted && matches(c, snapshot())) {
        (c.parked ??= new Set()).add(budget);
        // The transport and its timeout are already finished. Cancellation
        // must release this request without disturbing other in-flight work.
        let wake;
        const cancelled = new Promise(resolve => { wake = resolve; });
        signal?.addEventListener('abort', wake, { once: true });
        try { await Promise.race([c.done, cancelled]); }
        finally { signal?.removeEventListener('abort', wake); c.parked.delete(budget); }
        if (!signal?.aborted) {
          await afterConfirmationFrame();
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const host = snapshot();
          if (host.chat !== c.chat || host.chatId !== c.hostId ||
              host.context?.chatMetadata?.qianqianjie?.chatId !== c.chatId)
            throw new DOMException('Stale chat', 'AbortError');
          resumed.add(budget);
        }
      }
      if (c && signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return reply;
    };
  }
  return { begin, parked, wrap };
}
