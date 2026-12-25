// One TT opening only. Keep references to the selected strings instead of
// serializing chat history or retaining another copy beyond this operation.
import { selectUserStabilityAnchor } from './foundation-domain.js';

export function displayWitness(snapshot, graph, tags, calendar, bindingScanInput, sanitizerOptions) {
  const { chat, chatId, context } = snapshot;
  const { characterId, groupId, userAvatar } = context ?? {};
  const avatar = context?.characters?.[characterId]?.avatar;
  const { root, rootRevision, floors, floorMemories, migrationDescriptor } = graph;
  const { headCheckpointId, narrativeGeneration, chatId: owner, migrationDescriptorId } = root;
  const configuration = JSON.stringify([tags, calendar, sanitizerOptions()]);
  const capture = (messages, index) => {
    const message = messages[index];
    return [...bindingScanInput(messages, owner, index), message?.mes, message?.is_user, message?.is_system,
      message?.extra?.type, message?.send_date, message?.swipe_id];
  };
  const rows = Array.from(chat, (_, index) => capture(chat, index));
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
    && rows.every((row, index) => capture(next.chat, index).every((field, i) => field === row[i]));
}

// Yield between complete floors only. Never publish an intermediate map.
export async function runDisplaySlices(floors, project, current, display) {
  for (let offset = 0; offset < floors.length; offset += 128) {
    // A chain of boosted continuations can still starve animation frames in a WebView.
    if (globalThis.scheduler?.yield && (offset / 128) % 4 !== 3) await globalThis.scheduler.yield();
    else await new Promise(resolve => setTimeout(resolve, 0));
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
