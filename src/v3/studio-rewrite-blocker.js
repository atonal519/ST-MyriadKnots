export function studioInputBoundary(floors) {
  let through = -1;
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

export function readStudioRewriteBlocker({ chat, messageId, message } = {}, {
  currentHost, memoryRuntime, compactClient, otherActivity,
}) {
  if (!Array.isArray(chat) || chat !== currentHost?.chat || !Number.isSafeInteger(messageId) || messageId < 0
    || !message || chat[messageId] !== message || message.is_user !== false || message.is_system === true) {
    return '千千结暂时无法核对当前聊天或目标楼。';
  }
  if (otherActivity()) return '千千结正在准备、核对或写入记忆，请稍候。';
  const waiting = memoryRuntime.getStudioRewriteWaits();
  if (!waiting) return '千千结正在准备、核对或写入楼层记忆，请稍候。';
  const budgets = new Set();
  const memoryChatId = currentHost.context?.chatMetadata?.qianqianjie?.chatId;
  for (const task of waiting) {
    // TT reuses the same array when switching chats.
    if (task.chat !== chat || !currentHost.chatId || task.hostChatId !== currentHost.chatId || !memoryChatId
      || task.chatId !== memoryChatId || !Number.isSafeInteger(task.through) || task.through < 0 || task.through >= messageId) {
      return '千千结正在处理目标楼或相关材料，请稍候。';
    }
    if (!compactClient.isWaitingForReply(task.budget)) return '千千结正在准备或处理模型回包，请稍候。';
    budgets.add(task.budget);
  }
  return compactClient.hasStudioBlockingActivity(budgets) ? '千千结正在处理其他模型请求，请稍候。' : '';
}
