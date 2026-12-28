import { identityRequest } from '../host-context.js';
import { branchTargetDifferenceDiagnostic, identityReadDiagnostic } from './preparation-diagnostic.js';
import { isUuid } from '../identity.js';
import { MESSAGE_MEMORY_EXCLUSION_KEY, isMemoryExcludedMessage } from './memory-exclusion.js';

export const MESSAGE_FLOOR_ANCHOR_KEY = 'qianqianjie_floor';
export const MESSAGE_FLOOR_ANCHOR_SCHEMA_VERSION = 1;
const RECALL_RECEIPT_KEY = 'qqj_v3_recall_receipt';
const AUTO_HIDE_MARKER_KEY = 'qianqianjieAutoHide';
const BRANCH_QQJ_MESSAGE_KEYS = Object.freeze([MESSAGE_FLOOR_ANCHOR_KEY, MESSAGE_MEMORY_EXCLUSION_KEY, RECALL_RECEIPT_KEY, AUTO_HIDE_MARKER_KEY]);
const QQJ_MESSAGE_KEYS = Object.freeze([...BRANCH_QQJ_MESSAGE_KEYS, 'qianqianjie_migration_alias']);

const chatIdFrom = snapshot => String(snapshot?.context?.chatMetadata?.qianqianjie?.chatId ?? '').trim();
const fail = (code, message) => Object.assign(new Error(message), { code });
const assistantMessage = message => Boolean(message && typeof message === 'object' && message.is_user === false
  && !(message.extra?.type === 'narrator') && !(message.is_system === true && message.extra?.type)
  && (typeof message.mes === 'string' || (Array.isArray(message.swipes) && typeof message.swipes[Number.isSafeInteger(message.swipe_id) ? message.swipe_id : 0] === 'string')));

function normalizeJsonOrder(value) {
  if (Array.isArray(value)) return value.map(normalizeJsonOrder);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalizeJsonOrder(value[key])]));
}
const stableJson = value => JSON.stringify(normalizeJsonOrder(value));
const absentValue = Object.freeze({ present: false });
const ownValue = (object, key) => Object.hasOwn(object ?? {}, key)
  ? Object.freeze({ present: true, value: object[key] }) : absentValue;
const qqjMessageMetadataProjection = (extra, keys = BRANCH_QQJ_MESSAGE_KEYS) => Object.freeze(Object.fromEntries(keys
  .filter(key => Object.hasOwn(extra ?? {}, key)).map(key => [key, extra[key]])));
export const sameQqjMessageMetadata = (left, right) => stableJson(qqjMessageMetadataProjection(left)) === stableJson(qqjMessageMetadataProjection(right));

// Rendering may fill empty swipe containers and mirror the selected outer extra.
// Keep distinct per-swipe ownership; omit only that exact host-created mirror.
function swipeMetadataProjection(message, keys = BRANCH_QQJ_MESSAGE_KEYS, { allOuterMirrors = false } = {}) {
  const selectedIndex = Number.isSafeInteger(message?.swipe_id) ? message.swipe_id : 0;
  const projected = Array.isArray(message?.swipe_info) ? message.swipe_info.map((swipe, index) => Object.fromEntries(keys
    .filter(key => Object.hasOwn(swipe?.extra ?? {}, key)
      && !((allOuterMirrors || index === selectedIndex) && Object.hasOwn(message?.extra ?? {}, key)
        && stableJson(swipe.extra[key]) === stableJson(message.extra[key])))
    .map(key => [key, swipe.extra[key]]))) : [];
  while (projected.length && Object.keys(projected.at(-1)).length === 0) projected.pop();
  return projected;
}
// QQJ chat metadata is owned by the plugin; the native host owns message text.
export function sameQqjChatMetadata(left, right, { includePrequel = false, includeFile = false } = {}) {
  const keys = includePrequel ? ['qianqianjie', 'qianqianjiePrequel'] : ['qianqianjie'];
  const value = (metadata, key) => {
    const projected = ownValue(metadata, key);
    if (includeFile || key !== 'qianqianjie' || !projected.value || typeof projected.value !== 'object') return projected;
    const { file, ...business } = projected.value;
    return { ...projected, value: business };
  };
  return stableJson(Object.fromEntries(keys.map(key => [key, value(left, key)])))
    === stableJson(Object.fromEntries(keys.map(key => [key, value(right, key)])));
}

function branchQqjMessageProjection(chat) {
  return chat.flatMap((message, messageIndex) => {
    const extra = qqjMessageMetadataProjection(message?.extra, QQJ_MESSAGE_KEYS);
    const swipeInfo = swipeMetadataProjection(message, QQJ_MESSAGE_KEYS, { allOuterMirrors: true });
    return Object.keys(extra).length || swipeInfo.length ? [{ messageIndex, extra, swipeInfo }] : [];
  });
}

export function sameChatQqjData(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && stableJson(branchQqjMessageProjection(left)) === stableJson(branchQqjMessageProjection(right));
}

export function snapshotChatQqjData(chat) {
  return Array.isArray(chat) ? chat.map(message => ({
    extra: structuredClone(qqjMessageMetadataProjection(message?.extra, QQJ_MESSAGE_KEYS)),
    ...(Array.isArray(message?.swipe_info) ? { swipe_info: message.swipe_info.map(swipe => ({
      extra: structuredClone(qqjMessageMetadataProjection(swipe?.extra, QQJ_MESSAGE_KEYS)),
    })) } : {}),
  })) : null;
}

export function branchMessageCoreProjection(message) {
  const hasSwipes = Array.isArray(message?.swipes);
  const selectedIndex = hasSwipes ? (Number.isSafeInteger(message.swipe_id) ? message.swipe_id : 0) : null;
  const defaultReply = typeof message?.mes === 'string' && (!hasSwipes
    || (message.swipes.length === 1 && selectedIndex === 0 && message.swipes[0] === message.mes));
  return Object.freeze({
    isUser: ownValue(message, 'is_user'),
    // 宿主可以省略可见消息的 false。明确隐藏及异常值仍须按原值比对。
    isSystem: message?.is_system === false ? absentValue : ownValue(message, 'is_system'),
    name: ownValue(message, 'name'),
    mes: ownValue(message, 'mes'),
    messageType: ownValue(message?.extra, 'type'),
    selectedReply: Object.freeze({
      hasSwipes: hasSwipes && !defaultReply,
      selectedIndex: defaultReply ? null : selectedIndex,
      value: hasSwipes && !defaultReply ? ownValue(message.swipes, String(selectedIndex)) : ownValue(message, 'mes'),
    }),
  });
}

function branchMessageOwnershipProjection(message) {
  return Object.freeze({
    ownership: Object.freeze({
      outer: ownValue(message?.extra, MESSAGE_FLOOR_ANCHOR_KEY),
      memoryExcluded: ownValue(message?.extra, MESSAGE_MEMORY_EXCLUSION_KEY),
      swipes: swipeMetadataProjection(message, [MESSAGE_FLOOR_ANCHOR_KEY], { allOuterMirrors: true }).map(extra => ownValue(extra, MESSAGE_FLOOR_ANCHOR_KEY)),
    }),
  });
}

export function messageCoreAndQqjDataProjection(message) {
  return { core: branchMessageCoreProjection(message), qqj: {
    outer: qqjMessageMetadataProjection(message?.extra),
    swipes: swipeMetadataProjection(message),
  } };
}

export function snapshotChatCoreAndQqjData(chat) {
  return Array.isArray(chat) ? chat.map(message => structuredClone(messageCoreAndQqjDataProjection(message))) : null;
}

export function sameChatCoreAndQqjDataSnapshot(snapshot, chat) {
  return Array.isArray(snapshot) && Array.isArray(chat) && snapshot.length === chat.length
    && stableJson(snapshot) === stableJson(chat.map(messageCoreAndQqjDataProjection));
}

export function sameMessageCoreAndQqjData(left, right) {
  return stableJson(messageCoreAndQqjDataProjection(left)) === stableJson(messageCoreAndQqjDataProjection(right));
}

export function sameBranchMessageCore(left, right) {
  return stableJson(branchMessageCoreProjection(left)) === stableJson(branchMessageCoreProjection(right));
}

export function assertCapturedBranchTargetMatches(snapshot, targetFile, sourceChatId, targetChatId, { expectedBindings = [], deferNewTargetAnchors = false } = {}) {
  const capturedChat = snapshot?.chat, persistedChat = targetFile?.chat;
  if (!Array.isArray(capturedChat) || !Array.isArray(persistedChat)) {
    throw fail('V3_BRANCH_TARGET_CHANGED', '分支目标消息无法核对。');
  }
  const length = Math.min(capturedChat.length, persistedChat.length);
  const normalizeAnchor = value => value?.chatId === sourceChatId ? { ...value, chatId: targetChatId } : value;
  const expectedFloorByMessage = new Map(expectedBindings.map(binding => [binding.messageIndex, binding.floorId]));
  const sameAnchor = (expected, actual, messageIndex) => {
    if (!expected?.present && actual?.present
      && inspectMessageFloorAnchor({ extra: { [MESSAGE_FLOOR_ANCHOR_KEY]: actual.value } }, targetChatId).status === 'valid') {
      return deferNewTargetAnchors || expectedFloorByMessage.get(messageIndex) === actual.value.floorId;
    }
    if (expected?.present !== actual?.present) return false;
    return !expected?.present || stableJson(normalizeAnchor(expected.value)) === stableJson(normalizeAnchor(actual.value));
  };
  for (let index = 0; index < length; index += 1) {
    const captured = branchMessageOwnershipProjection(capturedChat[index]);
    const persisted = branchMessageOwnershipProjection(persistedChat[index]);
    const swipeCount = Math.max(captured.ownership.swipes.length, persisted.ownership.swipes.length);
    const ownershipMatches = sameAnchor(captured.ownership.outer, persisted.ownership.outer, index)
      && stableJson(captured.ownership.memoryExcluded) === stableJson(persisted.ownership.memoryExcluded)
      && Array.from({ length: swipeCount }, (_, swipeIndex) => sameAnchor(
        captured.ownership.swipes[swipeIndex], persisted.ownership.swipes[swipeIndex], index,
      )).every(Boolean);
    if (ownershipMatches) continue;
    throw Object.assign(fail('V3_BRANCH_TARGET_CHANGED', `分支页面与保存文件的第 ${index + 1} 条消息的记忆归属不同。请到“记忆管理”点击“刷新状态”；仍失败时复制状态诊断反馈。`), {
      branchTargetDifference: branchTargetDifferenceDiagnostic({ reason: 'message', messageIndex: index,
        capturedCount: capturedChat.length, persistedCount: persistedChat.length, fields: ['ownership'] }),
    });
  }
  for (const binding of expectedBindings) {
    const inspected = inspectMessageFloorAnchor(persistedChat[binding.messageIndex], '');
    if (inspected.status !== 'valid' || ![sourceChatId, targetChatId].includes(inspected.anchor.chatId)
      || inspected.anchor.floorId !== binding.floorId) throw fail('V3_BRANCH_TARGET_CHANGED', '分支目标楼的记忆归属无法对应。');
  }
  const persistedQqj = targetFile.header?.chat_metadata?.qianqianjie ?? {};
  if (![sourceChatId, targetChatId].includes(persistedQqj.chatId)) {
    throw fail('V3_BRANCH_TARGET_CHANGED', '分支固定目标身份已被修改。');
  }
  const capturedQqj = snapshot.chatMetadata?.qianqianjie;
  if (capturedQqj) {
    const expected = structuredClone(capturedQqj);
    expected.chatId = persistedQqj.chatId;
    expected.schemaVersion = persistedQqj.schemaVersion;
    delete expected.file;
    const { file, ...persistedBusiness } = persistedQqj;
    if (stableJson(expected) !== stableJson(persistedBusiness)) {
      throw fail('V3_BRANCH_TARGET_CHANGED', '分支固定目标身份元数据已被修改。');
    }
  }
}

export function inspectMessageFloorAnchor(message, expectedChatId = '') {
  const value = message?.extra?.[MESSAGE_FLOOR_ANCHOR_KEY];
  if (value === undefined) return Object.freeze({ status: 'none', anchor: null });
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.schemaVersion !== MESSAGE_FLOOR_ANCHOR_SCHEMA_VERSION
    || !isUuid(value.chatId) || !isUuid(value.floorId)) return Object.freeze({ status: 'invalid', anchor: null });
  const anchor = Object.freeze({ schemaVersion: MESSAGE_FLOOR_ANCHOR_SCHEMA_VERSION, chatId: value.chatId, floorId: value.floorId });
  return Object.freeze({ status: expectedChatId && value.chatId !== expectedChatId ? 'foreign' : 'valid', anchor });
}

export function messageFloorAnchorCandidateSnapshot(value) {
  return JSON.stringify({
    is_user: value?.is_user, is_system: value?.is_system, mes: value?.mes, swipes: value?.swipes,
    swipe_id: value?.swipe_id, send_date: value?.send_date, type: value?.extra?.type,
    ...(isMemoryExcludedMessage(value) ? { memoryExcluded: true } : {}),
  });
}

const targetReadMismatch = (target, payload, reason, readPhase, acceptedIds, allowMissingIdentity) => {
  const actual = payload?.[0]?.chat_metadata?.qianqianjie?.chatId;
  const message = reason === 'identityDifferent' ? '读取到的聊天身份与原目标不一致。'
    : reason === 'identityMissing' ? '读取到的聊天缺少千千结身份。' : '读取到的聊天头信息不完整。';
  return Object.assign(fail('V3_MESSAGE_ANCHOR_READ_SCOPE_MISMATCH', `${message}请到“记忆管理”页复制状态诊断反馈。`), {
    identityRead: identityReadDiagnostic({ reason, readPhase, payloadType: payload === null ? 'null' : Array.isArray(payload) ? 'array' : typeof payload,
      headerPresent: Boolean(payload?.[0]), metadataPresent: Boolean(payload?.[0]?.chat_metadata), qqjPresent: Boolean(payload?.[0]?.chat_metadata?.qianqianjie),
      qqjSchemaVersion: payload?.[0]?.chat_metadata?.qianqianjie?.schemaVersion, expectedChatId: target.chatId, actualChatId: actual,
      actualIdentityPresent: Boolean(actual), allowedChatIds: acceptedIds, allowMissingIdentity, target }),
  });
};

export async function readTargetChatFile(target, { signal, fetchImpl = globalThis.fetch, readPhase = 'readTargetChat' } = {}) {
  if (!target?.hostChatId || !target?.characterName || !target?.avatarUrl) throw fail('V3_MESSAGE_ANCHOR_TARGET_INVALID', '原聊天存档定位信息无效。');
  if (typeof fetchImpl !== 'function') throw fail('V3_MESSAGE_ANCHOR_READ_UNAVAILABLE', '宿主不支持读取指定聊天。');
  const read = async requestSignal => {
    const response = await fetchImpl('/api/chats/get', { method: 'POST', cache: 'no-cache', headers: target.requestHeaders ?? {},
      body: JSON.stringify({ ch_name: target.characterName, file_name: target.hostChatId, avatar_url: target.avatarUrl }), signal: requestSignal });
    if (!response?.ok) throw Object.assign(fail('V3_MESSAGE_ANCHOR_READ_FAILED', '无法读取原聊天存档。'), { status: response?.status });
    return response.json();
  };
  const payload = readPhase.startsWith('identity')
    ? await identityRequest(signal, readPhase, read, readPhase === 'identityVerify' ? target.chatId : null)
    : await read(signal);
  if (payload?.new_chat === true) throw Object.assign(fail('V3_MESSAGE_ANCHOR_READ_FAILED', '目标聊天文件尚未创建。'), { missing: true });
  if (payload?.corrupted === true) throw fail('V3_MESSAGE_ANCHOR_READ_FAILED', '目标聊天文件已损坏。');
  if (!Array.isArray(payload) || !payload[0] || !payload[0].chat_metadata) {
    const reason = !Array.isArray(payload) ? 'payloadNotArray' : !payload[0] ? 'headerMissing' : 'metadataMissing';
    throw targetReadMismatch(target, payload, reason, readPhase, [], true);
  }
  return Object.freeze({ header: payload[0], chat: payload.slice(1) });
}

export async function readTargetChat(target, { signal, fetchImpl = globalThis.fetch, allowMissingIdentity = false, allowedChatIds = null, readPhase = 'readTargetChat' } = {}) {
  if (!isUuid(target?.chatId)) throw fail('V3_MESSAGE_ANCHOR_TARGET_INVALID', '原聊天存档定位信息无效。');
  const result = await readTargetChatFile(target, { signal, fetchImpl, readPhase });
  const id = result.header.chat_metadata.qianqianjie?.chatId;
  const acceptedIds = Array.isArray(allowedChatIds) ? allowedChatIds : [target.chatId];
  if (id ? !acceptedIds.includes(id) : !allowMissingIdentity) {
    const mismatch = targetReadMismatch(target, [result.header], id ? 'identityDifferent' : 'identityMissing', readPhase, acceptedIds, allowMissingIdentity);
    if (readPhase === 'identityVerify') mismatch.pendingIdentity = target.chatId;
    throw mismatch;
  }
  return result;
}

export async function clearExactMessageFloorAnchor({ hostAdapter, targetChat, chatId, floorId, messageIndex, signal, fetchImpl = globalThis.fetch } = {}) {
  if (!hostAdapter || typeof hostAdapter.snapshot !== 'function') throw new TypeError('V3 message anchor HostAdapter 无效');
  if (!isUuid(chatId) || !isUuid(floorId) || !Number.isSafeInteger(messageIndex) || messageIndex < 0) {
    throw fail('V3_MESSAGE_ANCHOR_CLEAR_SCOPE_INVALID', '待清理的消息记忆标识范围无效。');
  }
  if (!targetChat || targetChat.chatId !== chatId || !targetChat.header || typeof targetChat.onPersisted !== 'function') {
    throw fail('V3_MESSAGE_ANCHOR_TARGET_INVALID', '缺少已固定的原聊天保存目标。');
  }
  const before = hostAdapter.snapshot();
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (chatIdFrom(before) !== chatId || !Array.isArray(before.chat)) throw fail('V3_MESSAGE_ANCHOR_TARGET_INVALID', '固定聊天来源与待清理标识不一致。');
  const message = before.chat[messageIndex];
  const exactTarget = extra => {
    const inspected = inspectMessageFloorAnchor({ extra }, chatId);
    return inspected.status === 'valid' && inspected.anchor.floorId === floorId;
  };
  if (!assistantMessage(message) || !exactTarget(message.extra)) throw fail('V3_MESSAGE_ANCHOR_CLEAR_TARGET_CHANGED', '待清理的孤儿标识已经变化。');
  const capturedCandidate = messageFloorAnchorCandidateSnapshot(message);
  const previousOuter = message.extra?.[MESSAGE_FLOOR_ANCHOR_KEY];
  const clearTarget = extra => {
    if (!exactTarget(extra)) return null;
    const next = extra && typeof extra === 'object' && !Array.isArray(extra) ? { ...extra } : {};
    delete next[MESSAGE_FLOOR_ANCHOR_KEY];
    return next;
  };
  const appliedOuter = clearTarget(message.extra);
  message.extra = appliedOuter;
  const changedSwipes = [];
  if (Array.isArray(message.swipe_info)) message.swipe_info = message.swipe_info.map(swipe => {
    const extra = clearTarget(swipe?.extra);
    if (!extra) return swipe;
    const applied = { ...swipe, extra };
    changedSwipes.push({ applied, previousAnchor: swipe?.extra?.[MESSAGE_FLOOR_ANCHOR_KEY] });
    return applied;
  });
  const metadata = targetChat.header.chat_metadata ?? {};
  const expectedMetadata = Object.fromEntries(['qianqianjie', 'qianqianjiePrequel']
    .filter(key => Object.hasOwn(metadata, key)).map(key => [key, structuredClone(metadata[key])]));
  const expectedChat = snapshotChatQqjData(before.chat);
  const restoreAnchor = (extra, previous, present = true) => {
    const next = extra && typeof extra === 'object' && !Array.isArray(extra) ? { ...extra } : {};
    if (present) next[MESSAGE_FLOOR_ANCHOR_KEY] = previous;
    else delete next[MESSAGE_FLOOR_ANCHOR_KEY];
    return next;
  };
  const rollback = () => {
    if (message.extra === appliedOuter && messageFloorAnchorCandidateSnapshot(message) === capturedCandidate) {
      message.extra = restoreAnchor(message.extra, previousOuter);
    }
    if (Array.isArray(message.swipe_info)) for (const changed of changedSwipes) {
      const index = message.swipe_info.indexOf(changed.applied);
      if (index >= 0) message.swipe_info[index] = { ...changed.applied, extra: restoreAnchor(changed.applied.extra, changed.previousAnchor) };
    }
  };
  try {
    if (typeof fetchImpl !== 'function') throw fail('V3_MESSAGE_ANCHOR_SAVE_UNAVAILABLE', '宿主不支持保存指定聊天。');
    const response = await fetchImpl('/api/chats/save', {
      method: 'POST', cache: 'no-cache', headers: targetChat.requestHeaders ?? {},
      body: JSON.stringify({
        ch_name: targetChat.characterName,
        file_name: targetChat.hostChatId,
        avatar_url: targetChat.avatarUrl,
        chat: [targetChat.header, ...before.chat],
        force: false,
      }), signal,
    });
    if (!response?.ok) throw fail([400, 409].includes(response?.status) ? 'V3_MESSAGE_ANCHOR_SAVE_CONFLICT' : 'V3_MESSAGE_ANCHOR_SAVE_FAILED', '原聊天未确认保存孤儿消息标记。');
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const persisted = await readTargetChat(targetChat, { signal, fetchImpl });
    if (!sameQqjChatMetadata(persisted.header.chat_metadata, expectedMetadata, { includePrequel: true, includeFile: true })
      || !sameChatQqjData(persisted.chat, expectedChat)) {
      throw fail('V3_MESSAGE_ANCHOR_VERIFY_FAILED', '孤儿消息记忆标识没有完成持久化，可安全重试。');
    }
    targetChat.onPersisted(persisted, { messageIndex, floorId, candidateFingerprint: capturedCandidate });
    return Object.freeze({ status: 'persisted', persisted: 1 });
  } catch (error) {
    rollback();
    throw error;
  }
}

export async function persistMessageFloorAnchors({ hostAdapter, chatId, bindings, signal, fetchImpl = globalThis.fetch } = {}) {
  if (!hostAdapter || typeof hostAdapter.snapshot !== 'function') throw new TypeError('V3 message anchor HostAdapter 无效');
  if (!isUuid(chatId)) throw fail('V3_MESSAGE_ANCHOR_CHAT_INVALID', '消息记忆标识缺少有效聊天身份。');
  if (!Array.isArray(bindings)) throw new TypeError('V3 message anchor bindings 无效');
  const before = hostAdapter.snapshot();
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (chatIdFrom(before) !== chatId || !Array.isArray(before.chat)) throw fail('V3_MESSAGE_ANCHOR_CHAT_CHANGED', '聊天已切换，未写入旧聊天的记忆标识。');
  const prepared = [];
  const seenMessages = new Set(), seenFloors = new Set();
  const candidateMatches = (binding, message, persisted = false) => binding.expectedCandidateSnapshot === undefined
    || ((persisted || message === binding.expectedMessage)
      && messageFloorAnchorCandidateSnapshot(message) === binding.expectedCandidateSnapshot);
  const targetChanged = () => fail('V3_MESSAGE_ANCHOR_TARGET_CHANGED', '待确认的消息正文或所选回复已变化，请重新点击本楼的重新提取。');
  for (const binding of bindings) {
    const messageIndex = binding?.messageIndex, floorId = binding?.floorId;
    if (!Number.isSafeInteger(messageIndex) || messageIndex < 0 || !isUuid(floorId) || seenMessages.has(messageIndex) || seenFloors.has(floorId)) {
      throw fail('V3_MESSAGE_ANCHOR_BINDING_INVALID', '消息与记忆楼的绑定关系不唯一。');
    }
    const message = before.chat[messageIndex];
    if (!assistantMessage(message)) throw fail('V3_MESSAGE_ANCHOR_TARGET_MISSING', '待挂载的 AI 消息已经不存在。');
    if (!candidateMatches(binding, message)) throw targetChanged();
    const inspected = inspectMessageFloorAnchor(message, chatId);
    if (!(binding.replaceExisting === true && binding.expectedCandidateSnapshot !== undefined) && (inspected.status === 'foreign' || inspected.status === 'invalid'
      || (inspected.status === 'valid' && inspected.anchor.floorId !== floorId))) {
      throw fail('V3_MESSAGE_ANCHOR_CONFLICT', '消息已有不属于当前记忆楼的标识，未静默覆盖。');
    }
    seenMessages.add(messageIndex); seenFloors.add(floorId);
    if (inspected.status !== 'valid' || inspected.anchor.floorId !== floorId) prepared.push({ ...binding, message, messageIndex, floorId, previousAnchor: message?.extra?.[MESSAGE_FLOOR_ANCHOR_KEY] });
  }
  if (!prepared.length) return Object.freeze({ status: 'unchanged', persisted: 0 });
  const context = before.context;
  if (typeof context?.saveChat !== 'function') throw fail('V3_MESSAGE_ANCHOR_SAVE_UNAVAILABLE', '宿主不支持保存消息记忆标识。');
  const rollback = () => {
    for (const item of prepared) {
      const current = inspectMessageFloorAnchor(item.message, chatId);
      if (current.status !== 'valid' || current.anchor.floorId !== item.floorId) continue;
      const concurrent = item.message.extra && typeof item.message.extra === 'object' && !Array.isArray(item.message.extra) ? { ...item.message.extra } : {};
      if (item.previousAnchor === undefined) delete concurrent[MESSAGE_FLOOR_ANCHOR_KEY];
      else concurrent[MESSAGE_FLOOR_ANCHOR_KEY] = item.previousAnchor;
      item.message.extra = concurrent;
    }
  };
  for (const item of prepared) {
    const extra = item.message.extra && typeof item.message.extra === 'object' && !Array.isArray(item.message.extra) ? item.message.extra : {};
    item.message.extra = { ...extra, [MESSAGE_FLOOR_ANCHOR_KEY]: { schemaVersion: MESSAGE_FLOOR_ANCHOR_SCHEMA_VERSION, chatId, floorId: item.floorId } };
  }
  try {
    const saved = await context.saveChat();
    if (saved === false) throw fail('V3_MESSAGE_ANCHOR_SAVE_FAILED', '宿主未确认消息记忆标识已保存。');
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const after = hostAdapter.snapshot();
    if (prepared.some(item => !candidateMatches(item, after.chat?.[item.messageIndex]))) throw targetChanged();
    if (chatIdFrom(after) !== chatId || after.chat !== before.chat
      || prepared.some(item => after.chat[item.messageIndex] !== item.message
        || inspectMessageFloorAnchor(item.message, chatId).anchor?.floorId !== item.floorId)) {
      throw fail('V3_MESSAGE_ANCHOR_CHAT_CHANGED', '保存消息记忆标识时聊天发生变化。');
    }
    if (typeof fetchImpl !== 'function') throw fail('V3_MESSAGE_ANCHOR_VERIFY_UNAVAILABLE', '宿主不支持读回消息记忆标识。');
    const character = Array.isArray(context.characters) ? context.characters[context.characterId] : context.characters?.[context.characterId];
    const response = await fetchImpl('/api/chats/get', { method: 'POST', cache: 'no-cache', headers: context.getRequestHeaders?.() ?? {}, body: JSON.stringify({ ch_name: String(character?.name ?? context.name2 ?? ''), file_name: before.chatId, avatar_url: String(character?.avatar ?? before.characterAvatar ?? '') }) });
    if (!response?.ok) throw fail('V3_MESSAGE_ANCHOR_VERIFY_FAILED', '宿主保存后无法读回消息记忆标识。');
    const payload = await response.json();
    const persisted = Array.isArray(payload) ? payload.slice(1) : null;
    const current = hostAdapter.snapshot();
    if (prepared.some(item => item.expectedCandidateSnapshot !== undefined) && (chatIdFrom(current) !== chatId || current.chat !== before.chat
      || prepared.some(item => !candidateMatches(item, current.chat?.[item.messageIndex])
        || persisted && !candidateMatches(item, persisted[item.messageIndex], true)))) throw targetChanged();
    if (!persisted || prepared.some(item => inspectMessageFloorAnchor(persisted[item.messageIndex], chatId).anchor?.floorId !== item.floorId)) {
      throw fail('V3_MESSAGE_ANCHOR_VERIFY_FAILED', '消息记忆标识没有完成持久化，可安全重试。');
    }
    return Object.freeze({ status: 'persisted', persisted: prepared.length });
  } catch (error) {
    rollback();
    throw error;
  }
}

export async function persistMessageMemoryExclusion({ hostAdapter, chatId, messageIndex, excluded, floorId = null, expectedCandidateSnapshot = null, expectedMessage = null } = {}) {
  if (!hostAdapter || typeof hostAdapter.snapshot !== 'function') throw new TypeError('V3 message exclusion HostAdapter 无效');
  if (!isUuid(chatId) || !Number.isSafeInteger(messageIndex) || messageIndex < 0 || typeof excluded !== 'boolean') {
    throw fail('V3_MESSAGE_EXCLUSION_SCOPE_INVALID', '待标记的消息范围无效。');
  }
  const before = hostAdapter.snapshot();
  if (chatIdFrom(before) !== chatId || !Array.isArray(before.chat)) throw fail('V3_MESSAGE_EXCLUSION_TARGET_MISSING', '当前聊天消息无法核对。');
  const message = before.chat[messageIndex];
  if (!assistantMessage(message)) throw fail('V3_MESSAGE_EXCLUSION_TARGET_MISSING', '只有 AI 正文楼可以标记。');
  const capturedCandidate = messageFloorAnchorCandidateSnapshot(message);
  if (expectedMessage !== null && expectedMessage !== message || expectedCandidateSnapshot !== null && expectedCandidateSnapshot !== capturedCandidate) throw fail('V3_MESSAGE_EXCLUSION_TARGET_CHANGED', '当前消息已经变化，请重新标记。');
  const marker = inspectMessageFloorAnchor(message, chatId);
  if (floorId !== null && (!isUuid(floorId) || !['none', 'valid'].includes(marker.status)
    || marker.status === 'valid' && marker.anchor.floorId !== floorId)) throw fail('V3_MESSAGE_ANCHOR_CONFLICT', '当前消息的记忆归属需要先核对。');
  const previous = message.extra?.[MESSAGE_MEMORY_EXCLUSION_KEY];
  const previousAnchor = message.extra?.[MESSAGE_FLOOR_ANCHOR_KEY];
  const anchorChanged = floorId !== null && marker.status === 'none';
  if ((previous === true) === excluded && !anchorChanged) return Object.freeze({ status: 'unchanged', persisted: 0 });
  const apply = (extra, value) => {
    const next = extra && typeof extra === 'object' && !Array.isArray(extra) ? { ...extra } : {};
    if (value === true) next[MESSAGE_MEMORY_EXCLUSION_KEY] = true;
    else delete next[MESSAGE_MEMORY_EXCLUSION_KEY];
    return next;
  };
  message.extra = apply(message.extra, excluded);
  if (anchorChanged) message.extra[MESSAGE_FLOOR_ANCHOR_KEY] = { schemaVersion: MESSAGE_FLOOR_ANCHOR_SCHEMA_VERSION, chatId, floorId };
  const appliedCandidate = messageFloorAnchorCandidateSnapshot(message);
  const appliedExtra = message.extra;
  const rollback = () => {
    if (message.extra?.[MESSAGE_MEMORY_EXCLUSION_KEY] !== (excluded ? true : undefined)) return;
    message.extra = apply(message.extra, previous === true);
    if (anchorChanged && inspectMessageFloorAnchor(message, chatId).anchor?.floorId === floorId) {
      if (previousAnchor === undefined) delete message.extra[MESSAGE_FLOOR_ANCHOR_KEY];
      else message.extra[MESSAGE_FLOOR_ANCHOR_KEY] = previousAnchor;
    }
  };
  try {
    if (typeof before.context?.saveChat !== 'function') throw fail('V3_MESSAGE_EXCLUSION_SAVE_UNAVAILABLE', '宿主不支持保存当前聊天。');
    const saved = await before.context.saveChat();
    if (saved === false) throw fail('V3_MESSAGE_EXCLUSION_SAVE_FAILED', '宿主未确认该标记已保存。');
    const after = hostAdapter.snapshot();
    if (chatIdFrom(after) !== chatId || after.chat !== before.chat || after.chat[messageIndex] !== message
      || messageFloorAnchorCandidateSnapshot(message) !== appliedCandidate) throw fail('V3_MESSAGE_EXCLUSION_TARGET_CHANGED', '保存时聊天或当前消息已经变化，请重新标记。');
    if (message.extra?.[MESSAGE_MEMORY_EXCLUSION_KEY] !== (excluded ? true : undefined)) {
      throw fail('V3_MESSAGE_EXCLUSION_SAVE_FAILED', '宿主保存前未保留该消息标记。');
    }
    return Object.freeze({ status: 'persisted', persisted: 1 });
  } catch (error) {
    if (message.extra === appliedExtra || message.extra?.[MESSAGE_MEMORY_EXCLUSION_KEY] === (excluded ? true : undefined)) rollback();
    throw error;
  }
}

export async function persistBranchedMessageMetadata({
  checkCheckpoint,
  target,
  chat,
  chatMetadata = null,
  initialSnapshot,
  sourceChatId,
  targetChatId,
  bindings = [],
  retainedFloorIds = [],
  signal,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!target?.hostChatId || !target?.characterName || !target?.avatarUrl || !Array.isArray(chat)) throw new TypeError('V3 branch target is invalid');
  if (!isUuid(sourceChatId) || !isUuid(targetChatId) || sourceChatId === targetChatId) throw fail('V3_BRANCH_MESSAGE_CHAT_INVALID', '分支消息缺少有效的新旧聊天身份。');
  if (!Array.isArray(bindings) || !Array.isArray(retainedFloorIds)) throw new TypeError('V3 branch message bindings 无效');
  const allowedFloors = new Set(retainedFloorIds);
  if ([...allowedFloors].some(floorId => !isUuid(floorId))) throw fail('V3_BRANCH_MESSAGE_BINDING_INVALID', '分支消息包含无效记忆楼。');
  const forcedByMessage = new Map(), boundFloors = new Set();
  for (const binding of bindings) {
    if (!Number.isSafeInteger(binding?.messageIndex) || binding.messageIndex < 0 || !allowedFloors.has(binding?.floorId)
      || forcedByMessage.has(binding.messageIndex) || boundFloors.has(binding.floorId)) throw fail('V3_BRANCH_MESSAGE_BINDING_INVALID', '分支消息与记忆楼的绑定关系无效。');
    forcedByMessage.set(binding.messageIndex, binding.floorId);
    boundFloors.add(binding.floorId);
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const allowedChatIds = [sourceChatId, targetChatId];
  const before = await readTargetChat(target, { signal, fetchImpl, readPhase: 'identityBeforeSave', allowedChatIds });
  checkCheckpoint?.(before);
  const capturedSnapshot = { chat, chatMetadata: chatMetadata ?? initialSnapshot?.header?.chat_metadata ?? before.header?.chat_metadata ?? {} };
  assertCapturedBranchTargetMatches(capturedSnapshot, before, sourceChatId, targetChatId, { expectedBindings: bindings });
  // Rebase the QQJ edits onto the latest saved file so other plugins' metadata survives.
  const targetChat = structuredClone(before.chat);

  // Branch copies invalidate recall receipts and rehome only retained floor anchors and this plugin's hide markers.
  const rewriteExtra = (extra, forcedFloorId = null, retainedMessageFloorId = forcedFloorId) => {
    const object = extra && typeof extra === 'object' && !Array.isArray(extra);
    const hasReceipt = object && Object.hasOwn(extra, RECALL_RECEIPT_KEY);
    const hasAnchor = object && Object.hasOwn(extra, MESSAGE_FLOOR_ANCHOR_KEY);
    const rebindAutoHide = object && extra[AUTO_HIDE_MARKER_KEY]?.schemaVersion === 1 && extra[AUTO_HIDE_MARKER_KEY].chatId === sourceChatId;
    if (!forcedFloorId && !hasReceipt && !hasAnchor && !rebindAutoHide) return null;
    const next = object ? { ...extra } : {};
    delete next[RECALL_RECEIPT_KEY];
    if (rebindAutoHide) next[AUTO_HIDE_MARKER_KEY] = { schemaVersion: 1, chatId: targetChatId };
    if (forcedFloorId) {
      next[MESSAGE_FLOOR_ANCHOR_KEY] = { schemaVersion: MESSAGE_FLOOR_ANCHOR_SCHEMA_VERSION, chatId: targetChatId, floorId: forcedFloorId };
    } else if (hasAnchor) {
      const inspected = inspectMessageFloorAnchor({ extra }, '');
      if (inspected.status === 'valid' && [sourceChatId, targetChatId].includes(inspected.anchor.chatId)
        && inspected.anchor.floorId === retainedMessageFloorId) {
        next[MESSAGE_FLOOR_ANCHOR_KEY] = { ...inspected.anchor, chatId: targetChatId };
      } else {
        delete next[MESSAGE_FLOOR_ANCHOR_KEY];
      }
    }
    return next;
  };
  const changed = [];
  for (const [messageIndex, message] of targetChat.entries()) {
    if (!message || typeof message !== 'object') continue;
    const nextExtra = rewriteExtra(message.extra, forcedByMessage.get(messageIndex) ?? null);
    let swipeChanged = false;
    const nextSwipeInfo = Array.isArray(message.swipe_info) ? message.swipe_info.map(swipe => {
      const next = rewriteExtra(swipe?.extra, null, forcedByMessage.get(messageIndex) ?? null);
      if (!next) return swipe;
      swipeChanged = true;
      return { ...swipe, extra: next };
    }) : message.swipe_info;
    if (!nextExtra && !swipeChanged) continue;
    const effectiveExtra = nextExtra ?? message.extra;
    const extrasEqual = stableJson(qqjMessageMetadataProjection(effectiveExtra)) === stableJson(qqjMessageMetadataProjection(message.extra));
    const swipesEqual = stableJson(Array.isArray(nextSwipeInfo) ? nextSwipeInfo.map(swipe => qqjMessageMetadataProjection(swipe?.extra)) : null)
      === stableJson(Array.isArray(message.swipe_info) ? message.swipe_info.map(swipe => qqjMessageMetadataProjection(swipe?.extra)) : null);
    if (extrasEqual && swipesEqual) continue;
    changed.push({ message, extra: message.extra, swipeInfo: message.swipe_info });
    if (nextExtra) message.extra = nextExtra;
    if (swipeChanged) message.swipe_info = nextSwipeInfo;
  }
  const header = structuredClone(before.header);
  header.chat_metadata.qianqianjie = {
    ...(header.chat_metadata.qianqianjie && typeof header.chat_metadata.qianqianjie === 'object' ? header.chat_metadata.qianqianjie : {}),
    schemaVersion: 2,
    chatId: targetChatId,
    file: { characterLocator: target.characterLocator ?? target.avatarUrl, hostChatId: target.hostChatId },
  };
  if (!changed.length && before.header.chat_metadata?.qianqianjie?.chatId === targetChatId
    && stableJson(before.header.chat_metadata.qianqianjie.file) === stableJson(header.chat_metadata.qianqianjie.file)) {
    return Object.freeze({ status: 'unchanged', persisted: 0, header: before.header, chat: before.chat });
  }
  if (typeof fetchImpl !== 'function') throw fail('V3_BRANCH_MESSAGE_SAVE_UNAVAILABLE', '宿主不支持保存分支消息标识。');
  const response = await identityRequest(signal, 'identitySave', async requestSignal => {
    const response = await fetchImpl('/api/chats/save', {
      method: 'POST', cache: 'no-cache', headers: target.requestHeaders ?? {},
      body: JSON.stringify({ ch_name: target.characterName, file_name: target.hostChatId, avatar_url: target.avatarUrl, chat: [header, ...targetChat], force: false }),
      signal: requestSignal,
    });
    if (response?.ok) await response.text?.();
    return response;
  }, targetChatId);
  if (!response?.ok) throw fail([400, 409].includes(response?.status) ? 'V3_BRANCH_MESSAGE_SAVE_CONFLICT' : 'V3_BRANCH_MESSAGE_SAVE_FAILED', '分支消息标识未能保存到固定目标。');
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const persisted = await readTargetChat(target, { signal, fetchImpl, readPhase: 'identityVerify', allowedChatIds });
  const persistedQqj = persisted.header?.chat_metadata?.qianqianjie;
  const expectedQqj = header.chat_metadata?.qianqianjie;
  try {
    assertCapturedBranchTargetMatches({ chat: targetChat, chatMetadata: header.chat_metadata }, persisted, sourceChatId, targetChatId);
  } catch {
    throw fail('V3_BRANCH_MESSAGE_VERIFY_FAILED', '固定分支目标保存后业务内容或消息归属不一致，可重试。');
  }
  if (stableJson(persistedQqj) !== stableJson(expectedQqj)) {
    throw fail('V3_BRANCH_MESSAGE_VERIFY_FAILED', '固定分支目标保存后读回不一致，可重试。');
  }
  if (stableJson(branchQqjMessageProjection(persisted.chat)) !== stableJson(branchQqjMessageProjection(targetChat))) {
    throw fail('V3_BRANCH_MESSAGE_VERIFY_FAILED', '固定分支目标保存后QQJ消息标识不一致，可重试。');
  }
  return Object.freeze({ status: 'persisted', persisted: changed.length, header: persisted.header, chat: persisted.chat });
}

// Independent imports keep the host's visibility and user exclusions, but no
// references to the original card's floors, migration aliases or receipts.
function detachCopiedMessages(chat, sourceId, chatId) {
  for (const message of chat) {
    for (const item of [message, ...(message.swipe_info ?? [])]) {
      const extra = item?.extra;
      if (!extra) continue;
      delete extra[MESSAGE_FLOOR_ANCHOR_KEY];
      delete extra.qianqianjie_migration_alias;
      delete extra[RECALL_RECEIPT_KEY];
      if (extra[AUTO_HIDE_MARKER_KEY]?.schemaVersion === 1 && extra[AUTO_HIDE_MARKER_KEY].chatId === sourceId
        && message.is_system && !message.extra?.type) extra[AUTO_HIDE_MARKER_KEY] = { schemaVersion: 1, chatId };
      else delete extra[AUTO_HIDE_MARKER_KEY];
    }
  }
}

export async function persistTargetChatIdentity({ coordinates, raw, snapshot, chatId, initialTargetFile = snapshot?.initialTargetFile, listHostChats = null, signal, fetchImpl = globalThis.fetch } = {}) {
  if (!coordinates?.hostChatId || !coordinates?.characterName || !coordinates?.avatarUrl || !isUuid(chatId)
    || !Array.isArray(snapshot?.chat) || !snapshot.chatMetadata || typeof snapshot.chatMetadata !== 'object') {
    throw fail('V3_MESSAGE_ANCHOR_TARGET_INVALID', '固定聊天身份保存输入无效。');
  }
  if (snapshot.chatMetadata.qianqianjie?.chatId === chatId && snapshot.chatMetadata.qianqianjie?.schemaVersion === 2) {
    return Object.freeze({ persistedIdentity: chatId, header: null, chat: null, status: 'unchanged' });
  }
  const target = { ...coordinates, chatId };
  const capturedQqjId = snapshot.chatMetadata.qianqianjie?.chatId ?? null;
  let before;
  try {
    if (initialTargetFile === null) throw Object.assign(new Error('目标聊天文件尚未创建。'), { missing: true });
    before = initialTargetFile ?? await readTargetChat(target, { signal, fetchImpl, readPhase: 'identityBeforeSave', allowMissingIdentity: true,
      allowedChatIds: [capturedQqjId, chatId].filter(Boolean) });
  } catch (error) {
    if (!(error?.missing === true || error?.status === 404)) throw error;
    if (capturedQqjId) throw fail('QQJ_TARGET_CHAT_DELETED', '待保存身份的聊天文件已不存在，未重建已删除聊天。');
    if (typeof listHostChats === 'function') {
      const names = await listHostChats(coordinates.characterLocator, { signal });
      if (names.includes(coordinates.hostChatId)) throw fail('QQJ_TARGET_CHAT_DELETED', '待保存身份的聊天文件已不存在，未重建已删除聊天。');
    }
    before = { header: { chat_metadata: structuredClone(snapshot.chatMetadata) }, chat: structuredClone(snapshot.chat) };
  }
  const header = structuredClone(before.header);
  header.chat_metadata ??= {};
  const independent = snapshot.independentFrom;
  if (independent) {
    if (header.chat_metadata.qianqianjie?.chatId !== independent) throw fail('V3_TARGET_CHAT_CHANGED', '导入的聊天身份已变化，请重新打开。');
    detachCopiedMessages(before.chat, independent, chatId);
  }
  if (header.chat_metadata.qianqianjie?.chatId === chatId && header.chat_metadata.qianqianjie?.schemaVersion === 2) {
    return Object.freeze({ persistedIdentity: chatId, header: before.header, chat: before.chat, status: 'unchanged' });
  }
  header.chat_metadata.qianqianjie = {
    ...(header.chat_metadata.qianqianjie && typeof header.chat_metadata.qianqianjie === 'object' ? header.chat_metadata.qianqianjie : {}),
    schemaVersion: 2, chatId, file: { characterLocator: coordinates.characterLocator ?? coordinates.avatarUrl, hostChatId: coordinates.hostChatId },
  };
  const response = await identityRequest(signal, 'identitySave', async requestSignal => {
    const response = await fetchImpl('/api/chats/save', {
      method: 'POST', cache: 'no-cache', headers: target.requestHeaders ?? {},
      body: JSON.stringify({ ch_name: target.characterName, file_name: target.hostChatId, avatar_url: target.avatarUrl,
        chat: [header, ...before.chat], force: false }), signal: requestSignal,
    });
    if (response?.ok) await response.text?.();
    return response;
  }, chatId);
  if (!response?.ok) throw fail([400, 409].includes(response?.status) ? 'V3_TARGET_CHAT_CHANGED' : 'V3_TARGET_CHAT_SAVE_FAILED', '千千结身份未能保存到聊天。请确认当前聊天仍可正常保存，再重新打开当前聊天。');
  const persisted = await readTargetChat(target, { signal, fetchImpl, readPhase: 'identityVerify' });
  if ((independent && !sameChatQqjData(before.chat, persisted.chat))
    || stableJson(header.chat_metadata.qianqianjie) !== stableJson(persisted.header.chat_metadata?.qianqianjie)) {
    throw fail('V3_TARGET_CHAT_VERIFY_FAILED', '保存后无法确认聊天身份已写入。请到“记忆管理”页点击“复制状态诊断”反馈。');
  }
  if (raw?.chatId === coordinates.hostChatId && raw?.chatMetadata
    && sameQqjChatMetadata(raw.chatMetadata, snapshot.chatMetadata)) {
    if (independent) detachCopiedMessages(raw.chat, independent, chatId);
    raw.chatMetadata.qianqianjie = { ...persisted.header.chat_metadata.qianqianjie };
    if (Object.hasOwn(persisted.header.chat_metadata, 'integrity')) raw.chatMetadata.integrity = persisted.header.chat_metadata.integrity;
    else delete raw.chatMetadata.integrity;
  }
  return Object.freeze({ persistedIdentity: chatId, header: persisted.header, chat: persisted.chat, status: 'persisted' });
}
