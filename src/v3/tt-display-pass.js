// One TT opening only. Keep references to the selected strings instead of
// serializing chat history or retaining another copy beyond this operation.
import { MESSAGE_FLOOR_ANCHOR_KEY } from './message-floor-anchor.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';

function selectedSwipe(message) {
  if (!Array.isArray(message?.swipes)) return null;
  const index = Number.isSafeInteger(message.swipe_id) ? message.swipe_id : 0;
  return message.swipes[index] ?? '';
}
function captureMessage(message) {
  const anchor = message?.extra?.[MESSAGE_FLOOR_ANCHOR_KEY];
  return { message, body: message?.mes, user: message?.is_user, system: message?.is_system,
    type: message?.extra?.type, sent: message?.send_date, swipe: message?.swipe_id, text: selectedSwipe(message),
    excluded: isMemoryExcludedMessage(message), marker: anchor !== undefined, schema: anchor?.schemaVersion,
    owner: anchor?.chatId, floor: anchor?.floorId };
}
function unchanged(row, message) {
  const anchor = message?.extra?.[MESSAGE_FLOOR_ANCHOR_KEY];
  return row.message === message && row.body === message?.mes && row.user === message?.is_user
    && row.system === message?.is_system && row.type === message?.extra?.type && row.sent === message?.send_date
    && row.swipe === message?.swipe_id && row.text === selectedSwipe(message)
    && row.excluded === isMemoryExcludedMessage(message) && row.marker === (anchor !== undefined)
    && row.schema === anchor?.schemaVersion && row.owner === anchor?.chatId && row.floor === anchor?.floorId;
}
export function displayWitness(snapshot, graph, tags, calendar) {
  const { chat, chatId, context } = snapshot;
  const { characterId, groupId, userAvatar } = context ?? {};
  const avatar = context?.characters?.[characterId]?.avatar;
  const { root, rootRevision, floors, floorMemories, migrationDescriptor } = graph;
  const { headCheckpointId, narrativeGeneration, chatId: owner, migrationDescriptorId } = root;
  const configuration = JSON.stringify([tags, calendar]);
  const rows = chat.map(captureMessage);
  return (next, nextTags, nextCalendar) => next.chat === chat && next.chatId === chatId
    && next.context?.chatMetadata?.qianqianjie?.chatId === owner
    && next.context?.characterId === characterId && next.context?.groupId === groupId
    && next.context?.userAvatar === userAvatar && next.context?.characters?.[characterId]?.avatar === avatar
    && graph.root === root && graph.rootRevision === rootRevision && root.chatId === owner
    && root.headCheckpointId === headCheckpointId && root.narrativeGeneration === narrativeGeneration
    && root.migrationDescriptorId === migrationDescriptorId && graph.migrationDescriptor === migrationDescriptor
    && graph.floors === floors && graph.floorMemories === floorMemories
    && configuration === JSON.stringify([nextTags, nextCalendar])
    && rows.length === next.chat.length && rows.every((row, index) => unchanged(row, next.chat[index]));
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
