import { isUuid, readHostState } from './host-context.js';
import { createActivitySignal } from './plugin-activity.js';
import { captureTargetChatCoordinates } from './v3/host-adapter.js';
import { readTargetChatFile } from './v3/message-floor-anchor.js';

// TT 2.5.1 publishes bookmark_link after saving the named file. Watch just the
// clicked row while the name dialog is open. Never patch fetch or host saving.
export function createCheckpointWorker({ context, session, coordinator, enabled, blocked,
  documentRef = globalThis.document, Observer = globalThis.MutationObserver, readFile = readTargetChatFile,
  notify = text => globalThis.toastr?.info?.(text, '千千结') }) {
  const queue = new Map();
  let stopWatching, timer, active, bound = false;
  const activity = createActivitySignal(() => ({ busy: !!active, background: true, phase: 'copyingBranch' }));
  function schedule(delay = 0) {
    if (active || timer || !queue.size) return;
    timer = setTimeout(run, delay);
  }
  async function run() {
    timer = null;
    const [key, job] = queue.entries().next().value;
    let progressTimer;
    try {
      if (!enabled()) return cancel();
      if (blocked()) {
        if (Date.now() < job.deadline) return schedule(600);
        queue.delete(key);
        notify('当前任务繁忙，打开检查点时将核对记忆。');
        return;
      }
      queue.delete(key);
      const { host, target, source, count } = job;
      active = new AbortController();
      activity.notifyActivity();
      const signal = active.signal;
      const file = await readFile(target, { signal });
      const integrity = file.header.chat_metadata.integrity;
      function checkCheckpoint(latest) {
        const metadata = latest.header.chat_metadata, q = metadata.qianqianjie;
        if (!enabled() || signal.aborted || !isUuid(integrity) || metadata.integrity !== integrity
          || metadata.main_chat !== source || latest.chat.length !== count
          || q?.schemaVersion !== 2 || q.chatId !== host.chatId || q.file?.hostChatId !== source
          || q.file.characterLocator !== host.characterAvatar) throw new Error('检查点归属已变化');
      }
      checkCheckpoint(file);
      // If the user already entered this file, foreground initialization owns it.
      const current = session.identity();
      if (current.chatId !== host.chatId || current.hostChatId !== source
        || current.characterLocator !== host.characterAvatar || current.personaLocator !== host.personaAvatar) return;
      const taskInputs = { target, initialTargetFile: file, chat: file.chat, chatMetadata: file.header.chat_metadata };
      progressTimer = setTimeout(() => {
        if (!signal.aborted) notify('正在后台复制检查点记忆，可继续聊天。请等复制完成后再同步。');
      }, 2000);
      const saved = await coordinator.prepareCheckpoint({ host, taskInputs, checkCheckpoint, signal });
      if (saved) notify('检查点记忆已复制完成。');
    } catch {
      if (active && !active.signal.aborted) notify('检查点记忆未能在后台完成，打开存档时将重新核对。');
    } finally {
      clearTimeout(progressTimer);
      active = null;
      activity.notifyActivity();
      schedule();
    }
  }
  function click(event) {
    const button = event.target?.closest?.('.mes_create_bookmark, #option_new_bookmark, .mes_bookmark');
    if (!button || (button.classList.contains('mes_bookmark') && !event.shiftKey) || !enabled()) return;
    stopWatching?.();
    try {
      const raw = context(), source = readHostState(raw), owner = session.identity();
      if (!source.ok || !source.chatId || source.chatId !== owner.chatId || source.hostChatId !== owner.hostChatId) return;
      const menu = button.id === 'option_new_bookmark';
      const index = menu ? raw.chat.length - 1 : Number(button.closest('.mes[mesid]')?.getAttribute('mesid'));
      const row = menu ? documentRef.querySelector('.mes[mesid="' + index + '"]') : button.closest('.mes[mesid]');
      const message = raw.chat[index];
      if (!row || !message) return;
      const observer = new Observer(() => {
        const name = row.getAttribute('bookmark_link');
        if (!name || name !== message.extra?.bookmark_link || name === source.hostChatId || /[\\/\0]/.test(name)) return;
        stopWatching?.();
        try {
          const live = context(), state = readHostState(live);
          if (state.chatId !== source.chatId || state.hostChatId !== source.hostChatId || state.characterAvatar !== source.characterAvatar
            || state.personaAvatar !== source.personaAvatar || live.chat[index] !== message || !enabled()) return;
          const host = { ...source, hostChatId: name };
          const target = captureTargetChatCoordinates({ context: live }, host);
          const key = JSON.stringify([source.characterAvatar, name]);
          if (queue.size >= 8 && !queue.has(key)) return;
          queue.set(key, { host, target, source: source.hostChatId, count: index + 1, deadline: Date.now() + 120000 });
          schedule();
        } catch { /* Missing coordinates leave the normal open path intact. */ }
      });
      observer.observe(row, { attributes: true, attributeFilter: ['bookmark_link'] });
      const timeout = setTimeout(() => stopWatching?.(), 120000);
      stopWatching = () => { observer.disconnect(); clearTimeout(timeout); stopWatching = null; };
    } catch { /* No prepared single chat or unsupported host. */ }
  }
  function cancel() {
    stopWatching?.();
    queue.clear();
    clearTimeout(timer);
    timer = null;
    active?.abort();
  }
  return {
    busy: () => !!active,
    subscribeActivity: activity.subscribeActivity,
    bind() {
      if (bound || !documentRef?.addEventListener || !Observer) return;
      bound = true;
      documentRef.addEventListener('click', click, true);
      globalThis.addEventListener?.('pagehide', cancel);
    },
    dispose() {
      cancel();
      if (!bound) return;
      bound = false;
      documentRef.removeEventListener('click', click, true);
      globalThis.removeEventListener?.('pagehide', cancel);
    },
  };
}
