import { migrationPartition, MIGRATION_ALIAS_KEY } from './migration-prefix.js';
import { recordStudioKnotsTiming } from './studio-message.js';

// TT maintenance and the pending-review hint use this read-only signal. The job
// ticket grants no write permission and its completion carries no chat data.
export function createTuiqiaoActivity(snapshot, root = globalThis) {
  const listeners = new Set();
  let active = null, sequence = 0;
  const notify = () => { for (const listener of listeners) { try { listener(); } catch { /* optional observer */ } } };
  const finished = new WeakSet();
  function probe(target, memoryChatId) {
    try {
      if (!root.__TAURITAVERN__) return false;
      const api = root[Symbol.for('st.tuiqiao.job-state.v1')];
      if (api?.apiVersion !== 1 || typeof api.probe !== 'function') return false;
      const { chatId, chat, context } = snapshot();
      if (memoryChatId !== undefined && context?.chatMetadata?.qianqianjie?.chatId !== memoryChatId) return false;
      if (!chatId || !Array.isArray(chat)) return false;
      const messageIndex = target ? target.messageId : active?.index ?? chat.length - 1;
      const row = chat[messageIndex];
      if (!row || (target && (chat !== target.chat || row !== target.message))) return false;
      const ticket = api.probe({ chatId, messageIndex, swipeId: row.swipe_id ?? 0 });
      if (!ticket || typeof ticket.done?.then !== 'function') return false;
      if (memoryChatId !== undefined && finished.has(ticket)) return false;
      if (active?.ticket !== ticket) {
        sequence += 1;
        const job = { ticket, index: messageIndex, announced: false };
        const finish = () => { finished.add(ticket); if (active === job) { active = null; notify(); } };
        active = job;
        Promise.resolve(ticket.done).then(finish, finish);
      }
      if (target && (!active.announced || active.index !== messageIndex)) {
        active.index = messageIndex;
        active.announced = true;
        notify();
      }
      return true;
    } catch { return false; }
  }
  return { probe, probeMemory: id => Boolean(id) && probe(undefined, id), sequence: () => sequence,
    subscribeActivity(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
}

export function studioInputBoundary(source, chat) {
  // 冻结楼的定位和稳定见证都属于原档。本档若保留副本，只以当前唯一的迁移标记为界。
  const partition = source?.migrationDescriptor ? migrationPartition(source) : null;
  const floors = partition?.liveFloors ?? source?.floors ?? source;
  if (!Array.isArray(floors)) return null;
  let through = -1;
  const aliases = partition?.descriptor?.carriedAliases;
  if (partition && (!Array.isArray(aliases) || partition.frozenFloors.length !== partition.frozenFloorIds.size)) return null;
  if (aliases?.length) {
    if (!Array.isArray(chat)) return null;
    const ids = new Set(aliases.map(row => row.aliasId)), found = new Set();
    if (aliases.some(row => !partition.isFrozenFloor(row.floorId))) return null;
    for (let index = 0; index < chat.length; index++) {
      const id = chat[index]?.extra?.[MIGRATION_ALIAS_KEY];
      if (!ids.has(id)) continue;
      if (!id || found.has(id) || chat[index].is_user !== false || chat[index].is_system === true) return null;
      found.add(id);
      through = index;
    }
    if (found.size !== aliases.length) return null;
  }
  for (const [index, floor] of floors.entries()) {
    const position = floor.hostLocator?.messageIndex;
    const stability = floor.stability;
    if (!Number.isSafeInteger(position) || position < 0 || stability?.status !== 'stable') return null;
    // Early stabilization depends on the start of the following assistant turn.
    const witness = stability.proof?.messageIndex
      ?? (stability.stabilizedBy === 'nextAssistant' ? floors[index + 1]?.hostLocator?.messageIndex : position);
    if (!Number.isSafeInteger(witness) || witness < position) return null;
    through = Math.max(through, position, witness);
  }
  return through >= 0 ? through : null;
}

// 在取材或派发时捕获身份和最大依据位置。Studio 探测只核对这份凭据。
export function studioRequestScope(host, owner, source, budget) {
  if (!owner?.chatId || !host?.chatId || owner.hostChatId !== host.chatId
    || owner.chatId !== host.context?.chatMetadata?.qianqianjie?.chatId) return null;
  const through = studioInputBoundary(source, host.chat);
  return through === null ? null : { chat: host.chat, hostChatId: host.chatId, chatId: owner.chatId, through, budget };
}

export function readStudioRewriteBlocker({ chat, messageId, message } = {}, {
  currentHost, memoryRuntime, timeRuntime, tuiqiao = false, compactClient, otherActivity, onBlocked, parkedReply,
}) {
  const blocked = (source, text) => {
    onBlocked?.(source);
    recordStudioKnotsTiming(chat, { operation: 'studio-rewrite-blocker', phase: 'waiting', source, floor: messageId });
    return text;
  };
  if (!Array.isArray(chat) || chat !== currentHost?.chat || !Number.isSafeInteger(messageId) || messageId < 0
    || !message || chat[messageId] !== message || message.is_user !== false || message.is_system === true) {
    return blocked('chat-or-target', '千千结暂时无法核对当前聊天或目标楼。');
  }
  const timeBusy = timeRuntime?.hasStudioBlockingActivity();
  const timeWindow = timeBusy && tuiqiao && timeRuntime.getStudioRewriteWindow?.({ chat, messageId, message }, currentHost);
  const additionalWaits = [];
  // For the TT rewrite ticket keep the narrower automatic-task proof,
  // including the selected swipe and queue generation. Standard Studio
  // requests may use upstream's captured wait scopes and transport checks.
  const other = otherActivity(additionalWaits) || (timeBusy && !timeWindow && 'story-time');
  if (other) return blocked(typeof other === 'string' ? other : 'other-memory-activity', '千千结正在准备、核对或写入记忆，请稍候。');
  const waiting = memoryRuntime.getStudioRewriteWaits();
  if (!waiting) return blocked(memoryRuntime.getActivityState?.()?.phase ?? 'floor-memory-activity', '千千结正在准备、核对或写入楼层记忆，请稍候。');
  const budgets = new Set();
  // The compact client still checks that this precise request is waiting for
  // its reply. No other request or memory job inherits the exception.
  if (timeWindow?.budget) budgets.add(timeWindow.budget);
  const memoryChatId = currentHost.context?.chatMetadata?.qianqianjie?.chatId;
  for (const task of [...waiting, ...additionalWaits]) {
    // TT reuses the same array when switching chats.
    if (task.chat !== chat || !currentHost.chatId || task.hostChatId !== currentHost.chatId || !memoryChatId
      || task.chatId !== memoryChatId || !Number.isSafeInteger(task.through) || task.through < 0 || task.through >= messageId) {
      return blocked('memory-depends-on-target', '千千结正在处理目标楼或相关材料，请稍候。');
    }
    // A parked reply can only pass its own rewrite's second check. All
    // identity, dependency and competing-work checks still apply.
    if (!compactClient.isWaitingForReply(task.budget) && !(waiting.includes(task) && parkedReply?.(task.budget, currentHost))) return blocked('model-prepare-or-verify', '千千结正在准备或处理模型回包，请稍候。');
    budgets.add(task.budget);
  }
  return compactClient.hasStudioBlockingActivity(budgets)
    ? blocked('other-model-request', '千千结正在处理其他模型请求，请稍候。') : '';
}
