import { namedFloorEvidence } from './fact-plans.js';
import { sanitizeMemoryContent } from '../../memory-content-sanitizer.js';
import { selectAssistantMessage, precedingStoryMessageIndex, isConfirmedGenerationPlaceholder } from '../foundation-domain.js';
import { selectedUserInput } from '../user-input-source.js';
import { inspectMessageFloorAnchor } from '../message-floor-anchor.js';
import { isMemoryExcludedMessage } from '../memory-exclusion.js';
import { isStudioFeedbackMessage } from '../studio-message.js';
import { projectHistoricalRecallReceipt, RECALL_RECEIPT_KEY } from '../recall-receipt.js';
import { classifyInlineMessage, projectInlineRecallReceipt } from '../../ui/inline-projection.js';

function paginate(rows, args, defaultSize = 12, maxSize = 40) {
  const start = Math.max(0, args.cursor ?? 0), size = Math.max(1, Math.min(maxSize, args.limit ?? defaultSize));
  return { entries: rows.slice(start, start + size), total: rows.length, next: start + size < rows.length ? start + size : null };
}

function currentAssistant(chat, index) {
  const selected = selectAssistantMessage(chat[index]);
  if (!selected || isConfirmedGenerationPlaceholder(chat, index)) return null;
  let prior=index-1;
  while(prior>=0&&chat[prior]?.is_user!==true)prior--;
  return prior>=0&&isStudioFeedbackMessage(chat,prior)?null:selected;
}

// Use the floor identity before its coordinate. Archived source indices may
// overlap with live floors in a migrated chat.
function sourceIndex(snapshot, host) {
  const markers = new Map(), duplicates = new Set(), live = new Map(), byId = new Map(), excludedIndexes = new Set();
  const unavailableIndexes = new Set();
  const chat = host?.chat;
  if (chat) for (const [index, message] of chat.entries()) {
    if (!currentAssistant(chat, index)) continue;
    const marker = inspectMessageFloorAnchor(message, snapshot.identity.chatId);
    if (marker.status !== 'valid') continue;
    const id = marker.anchor.floorId;
    if (markers.has(id)) { duplicates.add(id); markers.delete(id); }
    else if (!duplicates.has(id)) markers.set(id, index);
  }
  for (const row of snapshot.rows) {
    let messageIndex = null;
    if (!row.frozen && !duplicates.has(row.floorId)) {
      const index = markers.get(row.floorId) ?? row.messageIndex;
      if (!chat) messageIndex = row.sourceUnavailable ? null : index;
      else if (currentAssistant(chat, index)) {
        const marker = inspectMessageFloorAnchor(chat[index], snapshot.identity.chatId);
        const sameIdentity = marker.status==='valid' && marker.anchor.floorId===row.floorId;
        if (row.excluded && (sameIdentity || marker.status==='none')) excludedIndexes.add(index);
        // 仅记录无法核验的坐标，不把旧摘要挂到当前正文。
        if (row.sourceUnavailable) unavailableIndexes.add(index);
        else if (sameIdentity || marker.status==='none') messageIndex = index;
      }
    }
    const excluded = row.excluded || (messageIndex !== null && isMemoryExcludedMessage(chat?.[messageIndex]));
    const location = { sourceRef: row.ref, sourceMessageIndex: messageIndex, ...(row.frozen ? { archivedSourceMessageIndex: row.archivedSourceMessageIndex ?? row.messageIndex } : {}),
      ...(excluded ? { excluded: true } : {}) };
    byId.set(row.floorId, location);
    if (messageIndex !== null) live.set(messageIndex, row);
  }
  return { live, byId, excludedIndexes, unavailableIndexes };
}

function inputRows(chat, index, options) {
  const result = [];
  for (let i = precedingStoryMessageIndex(chat, index); i >= 0; i--) {
    const selected = selectedUserInput(chat, i);
    if (!selected || isMemoryExcludedMessage(chat[i])) break;
    const text = sanitizeMemoryContent(selected.content, options);
    if (!text) break;
    result.unshift({ role: 'USER', messageIndex: i, text });
    if (result.length === 40) break;
  }
  return result;
}

function storedRow(row, location, host) {
  const archived = row.frozen === true;
  const excluded = !!(row.excluded || location?.excluded);
  const sourceUnavailable = !archived && (row.sourceUnavailable || host && location?.sourceMessageIndex == null);
  const { exactAnchors, ...evidence } = row.evidence ?? {};
  const messageIndex = archived ? null : location?.sourceMessageIndex ?? (host ? null : row.messageIndex);
  return { ...row, messageIndex, ...(archived ? { archivedSourceMessageIndex: location?.archivedSourceMessageIndex ?? row.messageIndex } : {}),
    status: excluded ? 'excluded' : sourceUnavailable ? 'sourceUnavailable' : row.summary ? 'ready' : 'noSummary',
    sourceUnavailable: !!sourceUnavailable, editable: row.editable && !excluded && !sourceUnavailable,
    ...(excluded ? { summary: null, raw: [], evidence: null, metadata: null, events: [], positionCount: 0, sourceLocationReference: null }
      : row.metadata && row.evidence ? { evidence } : {}) };
}

// 摘要和结构证据保留保存时的依据。普通编辑只在本次查阅中更新同一候选的正文。
function liveRow(snapshot, row, chat, index, options) {
  const selected = currentAssistant(chat, index);
  if (!selected) return null;
  const locator = snapshot.hostLocators?.get(row.floorId);
  const candidate = chat[index].swipe_info?.[selected.selectedSwipeIndex];
  if (candidate) {
    const marker = inspectMessageFloorAnchor(candidate, snapshot.identity.chatId);
    if (marker.status !== 'none' && (marker.status !== 'valid' || marker.anchor.floorId !== row.floorId)) return null;
  }
  // 宿主会把无候选的普通消息包装成仅含第 0 条的数组。
  const wrapped = locator?.selectedSwipeIndex === null && (locator.swipeId === null || locator.swipeId === 0)
    && chat[index].swipes?.length === 1 && selected.selectedSwipeIndex === 0 && selected.swipeId === 0;
  if (locator && !wrapped && (locator.swipeId !== selected.swipeId || locator.selectedSwipeIndex !== selected.selectedSwipeIndex)) return null;
  const saved = row.raw.find(item => item.role === 'AI')?.text;
  const text = sanitizeMemoryContent(selected.rawContent, options);
  if (saved === undefined || saved === text) return row;
  const marker = inspectMessageFloorAnchor(chat[index], snapshot.identity.chatId);
  if (!text || !locator || marker.status !== 'valid' || marker.anchor.floorId !== row.floorId) return null;
  const raw = row.raw.map(item => item.role === 'AI' ? { ...item, messageIndex: index, text } : item);
  return { ...row, raw, rawSource: 'currentChat' };
}

function currentRow(snapshot, chat, index, sources, options, details) {
  const message = chat[index];
  const selected = currentAssistant(chat, index);
  if (!selected) return { messageIndex: index, ref: null, summary: null, editable: false, status: 'sourceUnavailable', raw: [] };
  const row = sources.live.get(index);
  if (row) {
    const location = sources.byId.get(row.floorId);
    const current = location.excluded ? row : liveRow(snapshot, row, chat, index, options);
    if (current) return storedRow(current, location, true);
  }
  const excluded = isMemoryExcludedMessage(message) || sources.excludedIndexes.has(index);
  const text = excluded || !details ? '' : sanitizeMemoryContent(selected.rawContent, options);
  const marker = inspectMessageFloorAnchor(message, snapshot.identity.chatId);
  const status = excluded ? 'excluded' : snapshot.memoryAvailable === false || row || sources.unavailableIndexes.has(index) || marker.status !== 'none' ? 'sourceUnavailable' : 'noSummary';
  return { messageIndex: index, ref: null, summary: null, editable: false, status,
    ...(details ? { raw: excluded ? [] : [...inputRows(chat, index, options), { role: 'AI', messageIndex: index, text }], rawSource: 'currentChat' } : {}) };
}

function compactFloor(row) {
  const { ref, messageIndex, archivedSourceMessageIndex, summary, editable, positionCount, status } = row;
  return { ref, messageIndex, ...(archivedSourceMessageIndex !== undefined ? { archivedSourceMessageIndex } : {}), status, summary, editable, positionCount };
}

function projectRow(snapshot, row, host, sources, options) {
  const source = sources.byId.get(row.floorId), index = source.sourceMessageIndex;
  if (!host?.chat || index === null || source.excluded) return storedRow(row, source, host);
  const current = liveRow(snapshot, row, host.chat, index, options);
  return current ? storedRow(current, source, host) : storedRow(row, { ...source, sourceMessageIndex: null }, host);
}

export function verifiedRows(snapshot, host, options = {}) {
  const sources = sourceIndex(snapshot, host);
  return snapshot.rows.map(row => projectRow(snapshot, row, host, sources, options));
}

export function floorEvidence(snapshot, host, name, args = {}, options = {}) {
  const details = name === 'read_floor', sources = sourceIndex(snapshot, host), chat = host?.chat;
  const byRow = row => projectRow(snapshot, row, host, sources, options);
  const byRef = ref => {
    const row = snapshot.rows.find(item => item.ref === ref);
    return row ? byRow(row) : { ref, status: 'sourceUnavailable', summary: null, editable: false, raw: [] };
  };
  const byIndex = index => {
    if (chat) return currentRow(snapshot, chat, index, sources, options, details);
    const row = sources.live.get(index);
    return row ? byRef(row.ref) : { messageIndex: index, ref: null, summary: null, editable: false, status: 'sourceUnavailable', raw: [] };
  };
  if (args.refs?.length || args.messageIndexes?.length) {
    const requested = (args.refs?.length ?? 0) + (args.messageIndexes?.length ?? 0);
    if (details && requested > 8) throw Error('原文较长，每次请至多展开8楼，可继续查阅');
    const rows = [...new Set(args.refs)].map(byRef).concat([...new Set(args.messageIndexes)].map(byIndex));
    return details ? rows.map(row=>namedFloorEvidence(snapshot,row)) : paginate(rows.map(compactFloor), args);
  }
  const recent = details || args.recent;
  if (recent && chat) {
    const indexes = [...chat.keys()].reverse().filter(index => currentAssistant(chat, index));
    const result = paginate(indexes, args, details ? 1 : 12, details ? 8 : 40);
    return { ...result, entries: result.entries.map(index => details ? namedFloorEvidence(snapshot,byIndex(index)) : compactFloor(byIndex(index))) };
  }
  const refs = snapshot.rows.map(row => row.ref);
  if (recent) refs.reverse();
  const result = paginate(refs, args, details ? 1 : 12, details ? 8 : 40);
  return { ...result, entries: result.entries.map(ref => details ? namedFloorEvidence(snapshot,byRef(ref)) : compactFloor(byRef(ref))) };
}

function recallUser(chat, index) {
  return classifyInlineMessage(chat[index])==='user' && !isStudioFeedbackMessage(chat,index);
}

function recallSource(sources, floorId) {
  return sources.byId.get(floorId) ?? { sourceMessageIndex: null };
}

export async function readHistoricalRecall(snapshot, host, args = {}, options = {}) {
  if (!host) throw Error('当前聊天回执来源不可用');
  const chat = host.chat;
  const requested = args.messageIndex;
  if (requested !== undefined && !recallUser(chat, requested) && !currentAssistant(chat, requested)) {
    return { messageIndex: requested, status: 'sourceUnavailable' };
  }
  const start = requested ?? chat.length - 1;
  let userMessageIndex = start;
  while (userMessageIndex >= 0 && !recallUser(chat, userMessageIndex)) userMessageIndex--;
  if (userMessageIndex < 0) return { messageIndex: requested ?? null, status: 'noUser' };
  const user = chat[userMessageIndex];
  const assistantMessageIndexes = [];
  for (let i = userMessageIndex + 1; i < chat.length && !recallUser(chat, i); i++) {
    if (currentAssistant(chat, i)) assistantMessageIndexes.push(i);
  }
  const base = { userMessageIndex, assistantMessageIndexes };
  if (isMemoryExcludedMessage(user)) return { ...base, status: 'excluded' };
  const userInput = sanitizeMemoryContent(user.mes, options);
  const receipt = await projectHistoricalRecallReceipt(user, { chatId: snapshot.identity.chatId, userMessageIndex });
  if (!receipt) return { ...base, userInput, status: user.extra?.[RECALL_RECEIPT_KEY] ? 'invalidReceipt' : 'noReceipt' };

  const projection = projectInlineRecallReceipt(receipt);
  const sources = sourceIndex(snapshot, host);
  const location = floorId => {
    const source=recallSource(sources,floorId);
    const index=source.sourceMessageIndex;
    if(index===null)return source;
    const row=sources.live.get(index), message=chat[index];
    if(inspectMessageFloorAnchor(message,snapshot.identity.chatId).status==='none'){
      const saved=row?.raw.find(item=>item.role==='AI')?.text;
      if(saved!==undefined&&saved!==sanitizeMemoryContent(currentAssistant(chat,index).rawContent,options))return {...source,sourceMessageIndex:null};
    }
    return source;
  };
  const sourceFloors = projection.selectedFloors.map(floor => location(floor.floorId));
  const floorBySeq = new Map(projection.selectedFloors.map(floor => [floor.assistantSeq, floor.floorId]));
  const result = { ...base, status: projection.status, statusText: projection.statusText,
    historical: true, legacyReadOnly: receipt.legacyReadOnly === true, protocolRecognized: projection.protocolRecognized };
  const section = args.section ?? 'overview';
  if (section === 'injection') {
    const text = projection.injectionText, start = Math.max(0, args.cursor ?? 0);
    const size = Math.max(1, Math.min(16000, args.limit ?? 8000));
    return { ...result, section, text: text.slice(start, start + size), total: text.length, next: start + size < text.length ? start + size : null };
  }
  if (section === 'history') {
    const history = [...projection.historyItems, ...projection.personHistoryItems].map(({assistantSeq, ...item}) => ({...item, ...location(floorBySeq.get(assistantSeq))}));
    return { ...result, section, ...paginate(history, args) };
  }
  if (section === 'people') {
    const people = projection.stateItems.map(({sourceFloorId, sourceAssistantSeq, sourceDeltaId, subjectEntityId, towardEntityId, ...item}) => ({
      ...item, ...location(sourceFloorId), ...(subjectEntityId ? { personRef: 'R:' + subjectEntityId } : {}), ...(towardEntityId ? { towardRef: 'R:' + towardEntityId } : {}),
    }));
    return { ...result, section, ...paginate(people, args) };
  }
  if (section === 'changes') {
    const changes = projection.cseChangeItems.map(({floorId, assistantSeq, subjectEntityId, before, after, ...item}) => ({
      ...item, ...location(floorId), ...(subjectEntityId ? { personRef: 'R:' + subjectEntityId } : {}),
      before: before ? { ...before, ...location(before.sourceFloorId) } : null,
      after: after ? { ...after, ...location(after.sourceFloorId) } : null,
    }));
    return { ...result, section, ...paginate(changes, args) };
  }
  if (section === 'objects') {
    const objects = projection.objectItems.map(({assistantSeq, sourceFloorId, hostLocator, ...item}) => ({
      ...item, ...location(sourceFloorId ?? floorBySeq.get(assistantSeq)), ...(hostLocator ? { recordedMessageIndex: hostLocator.messageIndex } : {}),
    }));
    return { ...result, section, ...paginate(objects, args) };
  }
  return { ...result, userInput, injectionCharacters: projection.injectionText.length, sourceFloors,
    historyCount: projection.historyCount ?? 0, personHistoryCount: projection.personHistoryCount,
    stateCount: projection.stateCount, changeCount: projection.cseChangeCount, objectCount: projection.objectCount,
    people: [...new Set([...projection.stateItems, ...projection.cseChangeItems].map(item => item.subject))] };
}
