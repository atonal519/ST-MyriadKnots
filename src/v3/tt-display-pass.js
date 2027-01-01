// One TT opening only. Keep references to the selected strings instead of
// serializing chat history or retaining another copy beyond this operation.
import { selectUserStabilityAnchor } from './foundation-domain.js';
import { scanTurn } from '../tt-daily.js';

export function displayWitness(snapshot, graph, tags, calendar, bindingScanInput, sanitizerOptions) {
  const { chat, chatId, context } = snapshot;
  const { characterId, groupId, userAvatar } = context ?? {};
  const avatar = context?.characters?.[characterId]?.avatar;
  const { root, rootRevision, floors, floorMemories, migrationDescriptor } = graph;
  const { headCheckpointId, narrativeGeneration, chatId: owner, migrationDescriptorId } = root;
  const configuration = JSON.stringify([tags, calendar, sanitizerOptions()]);
  const rows = Array.from(chat, (message, index) => ({
    binding: bindingScanInput(chat, owner, index), text: message?.mes, user: message?.is_user,
    system: message?.is_system, type: message?.extra?.type, date: message?.send_date, swipe: message?.swipe_id,
  }));
  // Compare the original scalar fields directly on every notification.
  // Neither the current selection nor the authorization is cached.
  const stillMatches = (row, index) => {
    const message = chat[index];
    const current = bindingScanInput(chat, owner, index);
    if (current.length !== row.binding.length || message?.mes !== row.text || message?.is_user !== row.user
      || message?.is_system !== row.system || message?.extra?.type !== row.type
      || message?.send_date !== row.date || message?.swipe_id !== row.swipe) return false;
    for (let i = 0; i < current.length; i++) if (current[i] !== row.binding[i]) return false;
    return true;
  };
  return (next, nextTags, nextCalendar) => next.chat === chat && next.chatId === chatId
    && next.context?.chatMetadata?.qianqianjie?.chatId === owner
    && next.context?.characterId === characterId && next.context?.groupId === groupId
    && next.context?.userAvatar === userAvatar && next.context?.characters?.[characterId]?.avatar === avatar
    && graph.root === root && graph.rootRevision === rootRevision && root.chatId === owner
    && root.headCheckpointId === headCheckpointId && root.narrativeGeneration === narrativeGeneration
    && root.migrationDescriptorId === migrationDescriptorId && graph.migrationDescriptor === migrationDescriptor
    && graph.floors === floors && graph.floorMemories === floorMemories
    && configuration === JSON.stringify([nextTags, nextCalendar, sanitizerOptions()])
    && (rows.length === next.chat.length || next.chat.length === rows.length + 1 && selectUserStabilityAnchor(next.chat, rows.length))
    && rows.every(stillMatches);
}

// Yield between complete floors only. Never publish an intermediate map.
export async function runDisplaySlices(floors, project, current, display, ttOpen) {
  // For large foreground opens, combine at most two short display batches.
  // Keep the original 128-floor invalidation boundary and the first yield.
  const large = floors.length >= 1024;
  const turn = large && typeof globalThis.scheduler?.postTask === 'function' ? scanTurn({ ordinaryTasks:true }) : null;
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  let resumedAt = 0, nextTurn = 0, turns = 0;
  for (let offset = 0; offset < floors.length; offset += 128) {
    const start = now();
    const visible = globalThis.document?.hidden === false;
    if (!large || !visible || offset >= nextTurn || start - resumedAt >= 4) {
      turns++;
      if (visible && turn) await turn();
      else if (globalThis.scheduler?.yield && turns % 4) await globalThis.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve, 0));
      resumedAt = now();
      nextTurn = offset + 256;
      ttOpen?.stage?.('displayYieldMs', start);
    }
    if (!current()) return false;
    const end = Math.min(floors.length, offset + 128);
    for (let i = offset; i < end; i++) project(floors[i]);
    if (display) {
      display.slices++;
      display.slicedFloors += end - offset;
    }
  }
  return true;
}
