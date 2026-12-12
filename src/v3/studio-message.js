const STUDIO_RUNTIME = Symbol.for('st.auto-rewrite-studio.runtime');

function isRewriteId(id) {
  return typeof id === 'string' && id.startsWith('rewrite-') && id.length > 'rewrite-'.length;
}

export function isStudioFeedbackMessage(chat, messageIndex) {
  const message = chat?.[messageIndex];
  if (message?.is_user !== true || message.is_system !== false) return false;
  const marker = message.extra?.auto_rewrite_temporary;
  if (!isRewriteId(marker?.id) || !Number.isSafeInteger(marker.sourceIndex) || marker.sourceIndex < 0) return false;
  if (marker.kind === 'studio-feedback') return true;
  // Older Studio releases wrote the job and source index without a type.
  if (marker.kind !== undefined || marker.sourceIndex !== messageIndex - 1) return false;
  const source = chat[marker.sourceIndex];
  const text = typeof source?.mes === 'string' ? source.mes.trim() : '';
  return source?.is_user === false && source.is_system !== true
    && source.extra?.type !== 'narrator' && text !== '' && text !== '...';
}

export function studioFeedbackTailIndex(chat, endIndex = (chat?.length ?? 0) - 1) {
  for (let index = endIndex; index >= 0; index -= 1) {
    if (chat?.[index]?.is_user === true) return isStudioFeedbackMessage(chat, index) ? index : -1;
  }
  return -1;
}

export const hasStudioFeedbackTail = (chat, endIndex) => studioFeedbackTailIndex(chat, endIndex) >= 0;

export function withoutStudioTemporaryMessages(chat, hostChat = chat) {
  let result = chat, temporary = false;
  for (let index = 0; index < (chat?.length ?? 0); index += 1) {
    const message = chat[index];
    if (message?.is_user === true) {
      temporary = isStudioFeedbackMessage(chat, index);
      // Prompt preprocessing may remove hidden host rows before the legacy feedback marker.
      const marker = message.extra?.auto_rewrite_temporary;
      if (!temporary && hostChat !== chat && message.is_system === false && marker?.kind === undefined
        && Number.isSafeInteger(marker?.sourceIndex)) {
        const hostIndex = marker.sourceIndex + 1;
        temporary = hostChat?.[hostIndex]?.extra?.auto_rewrite_temporary?.id === marker.id
          && isStudioFeedbackMessage(hostChat, hostIndex);
      }
    }
    if (temporary && (message?.is_user === true || message?.is_user === false && message.is_system !== true)) {
      if (result === chat) result = chat.slice();
      result[index] = null;
    }
  }
  return result;
}

export function studioUsesPreparedRecall(chat, type) {
  try { return globalThis[STUDIO_RUNTIME]?.usesPreparedKnotsRecall?.(chat, type) === true; }
  catch { return false; }
}

export function hasLegacyStudioRewriteRuntime() {
  try {
    const runtime = globalThis[STUDIO_RUNTIME];
    return typeof runtime?.disable === 'function' && typeof runtime.usesPreparedKnotsRecall !== 'function';
  } catch { return false; }
}

export function studioDefersAutomaticCse(chat) {
  return globalThis[STUDIO_RUNTIME]?.defersAutomaticCharacterAnalysis?.(chat) === true;
}

function studioTimingRecorder() {
  try {
    const runtime = globalThis[STUDIO_RUNTIME], record = runtime?.recordKnotsTiming;
    if (typeof record !== 'function') {
      if (record != null) void Promise.resolve(record).catch(() => {});
      return null;
    }
    return (chat, details) => {
      try {
        const result = record.call(runtime, chat, details);
        if (result != null) void Promise.resolve(result).catch(() => {});
      } catch { /* Optional timing must not interrupt the task. */ }
    };
  } catch { return null; }
}

export function recordStudioKnotsTiming(chat, details) {
  studioTimingRecorder()?.(chat, details);
}

export function timeStudioKnotsStep(chat, operation, task, details = {}) {
  const record = studioTimingRecorder();
  if (!record) return task();
  return (async () => {
    const startedAt = Date.now();
    record(chat, { ...details, operation, phase: 'started', startedAt });
    let outcome = 'rejected';
    try {
      const value = await task();
      outcome = 'resolved';
      return value;
    } finally {
      const finishedAt = Date.now();
      record(chat, { ...details, operation, phase: 'finished',
        startedAt, finishedAt, runMs: finishedAt - startedAt, outcome });
    }
  })();
}

export function isStudioPendingOutput(chat, messageIndex) {
  const message = chat?.[messageIndex];
  if (message?.is_user !== false || message.is_system === true) return false;
  if (hasStudioFeedbackTail(chat, messageIndex - 1)) return true;
  try {
    return globalThis[STUDIO_RUNTIME]?.isRewriteOutputPending?.(chat, messageIndex, message) === true;
  } catch {
    return false;
  }
}

export function isStudioRewriteEvent(chat, name, value) {
  if (name === 'MESSAGE_RECEIVED') {
    return isStudioPendingOutput(chat, Number.isSafeInteger(value) ? value : (chat?.length ?? 0) - 1);
  }
  if (name === 'MESSAGE_SWIPED' || name === 'MESSAGE_EDITED') return isStudioPendingOutput(chat, value);
  if (name === 'MESSAGE_SWIPE_DELETED') return isStudioPendingOutput(chat, value?.messageId);
  if (name === 'MESSAGE_DELETED' && Array.isArray(chat) && value === chat.length) {
    const lastIndex = chat.length - 1;
    return isRewriteId(chat[lastIndex]?.extra?.auto_rewrite_revision?.id) && isStudioPendingOutput(chat, lastIndex);
  }
  return false;
}

export function isStudioSavedRewrite(chat, detail) {
  const { message, messageId, revisionId, swipeId } = detail ?? {};
  const revision = message?.extra?.auto_rewrite_revision;
  return Array.isArray(chat) && chat === detail?.chat && Number.isSafeInteger(messageId)
    && messageId === chat.length - 1 && chat[messageId] === message && message?.is_user === false
    && message.is_system !== true && isRewriteId(revisionId) && revision?.id === revisionId
    && Number.isSafeInteger(swipeId) && message.swipe_id === swipeId && revision.rewrittenSwipe === swipeId;
}

export function isStudioStoppedRewrite(chat, name, value) {
  const index = (chat?.length ?? 0) - 1;
  if (!(name === 'MESSAGE_DELETED' && value === index + 1 || name === 'MESSAGE_SWIPED' && value === index)) return false;
  const message = chat?.[index];
  const revision = message?.extra?.auto_rewrite_revision;
  return revision?.stopped === true && isRewriteId(revision.id)
    && Number.isSafeInteger(message.swipe_id) && revision.rewrittenSwipe === message.swipe_id;
}
