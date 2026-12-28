export function getHostContext() {
  const ctx = globalThis.SillyTavern?.getContext?.() ?? globalThis.Luker?.getContext?.();
  if (!ctx || typeof ctx !== 'object') throw new Error('宿主上下文不可用');
  return ctx;
}

// Host messages and metadata persist as JSON; omit transient live values at the same boundary.
export function cloneHostJsonMetadata(value) {
  return JSON.parse(JSON.stringify(value));
}

export function readHostState(ctx = getHostContext(), currentUserAvatar = ctx.userAvatar) {
  const characterId = ctx.characterId;
  if (ctx.groupId) return { ok: false, reason: '仅支持单人聊天' };
  const chatId = String(ctx.chatId ?? ctx.getCurrentChatId?.() ?? '').trim();
  if (!chatId) return { ok: false, noChat: true, reason: '当前没有聊天' };
  if (characterId === undefined || characterId === null || characterId === '') return { ok: false, reason: '仅支持单人聊天' };
  const character = Array.isArray(ctx.characters) ? ctx.characters[characterId] : ctx.characters?.[characterId];
  const characterAvatar = String(character?.avatar ?? ctx.characterAvatar ?? '').trim();
  const personaAvatar = String(currentUserAvatar ?? ctx.personaAvatar ?? globalThis.user_avatar ?? '').trim();
  if (!characterAvatar) return { ok: false, reason: '缺少角色身份' };
  if (!personaAvatar) return { ok: false, reason: '缺少 Persona 身份' };
  const metadata = ctx.chatMetadata?.qianqianjie;
  return { ok: true, hostChatId: chatId, chatId: isUuid(metadata?.chatId) && [1, 2].includes(metadata.schemaVersion) ? metadata.chatId : null, characterAvatar, personaAvatar, characterId: String(characterId) };
}

// A host snapshot captures the avatar from the imported live binding when the
// host context does not expose it. The semantic personaIdentifier is separate.
export function readHostSnapshotState(snapshot) {
  return readHostState(snapshot.context, snapshot.personaAvatar);
}

export function readCurrentHost(hostSnapshot, identity) {
  if (typeof hostSnapshot !== 'function') return null;
  const host = hostSnapshot();
  if (identity?.hostChatId && host.chatId !== identity.hostChatId) throw Error('宿主聊天已变化');
  if (host.context && identity) {
    const current = readHostSnapshotState(host);
    if (!current.ok || current.chatId !== identity.chatId
      || current.characterAvatar !== identity.characterLocator || current.personaAvatar !== identity.personaLocator
      || identity.hostChatId && current.hostChatId !== identity.hostChatId) throw Error('宿主聊天身份已变化');
  }
  return Array.isArray(host.chat) ? host : null;
}

export function isUuid(value) { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }

export function newUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  throw new Error('宿主缺少 UUID 生成能力');
}

const waiting = new WeakMap();
export const identityWaitStep = signal => waiting.get(signal) ?? null;

// Bound each host call, including body consumption. Some host bridges ignore abort.
export async function identityRequest(signal, step, request, pendingId = null) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const controller = new AbortController();
  let timer, cancel;
  if (signal) waiting.set(signal, step);
  const deadline = new Promise((_, reject) => {
    const stop = error => {
      reject(error);
      controller.abort();
    };
    cancel = () => stop(new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => stop(Object.assign(new Error('酒馆响应超时。'), { code: 'QQJ_HOST_TIMEOUT', hostStep: step })), 60_000);
  });
  try {
    return await Promise.race([deadline, request(controller.signal)]);
  } catch (error) {
    if (pendingId && error && typeof error === 'object') error.pendingIdentity = pendingId;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (signal) waiting.delete(signal);
  }
}

export function createHostChatList({ fetchImpl = globalThis.fetch, headers = () => ({}) } = {}) {
  return async function listHostChats(characterAvatar, { signal } = {}) {
    const avatar = String(characterAvatar ?? '').trim();
    const data = await identityRequest(signal, 'chatList', async requestSignal => {
      let response;
      try {
        response = await fetchImpl('/api/characters/chats', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ avatar_url: avatar, simple: true }),
          signal: requestSignal,
        });
      } catch (cause) {
        throw Object.assign(new Error('读取宿主聊天列表失败，未变更千千结身份。', { cause }), { code: 'QQJ_HOST_CHAT_LIST_FAILED' });
      }
      if (!response.ok) {
        throw Object.assign(new Error(`读取宿主聊天列表失败（HTTP ${response.status}），未变更千千结身份。`), {
          code: 'QQJ_HOST_CHAT_LIST_FAILED', status: response.status,
        });
      }
      try { return await response.json(); }
      catch (cause) {
        throw Object.assign(new Error('宿主聊天列表响应无效，未变更千千结身份。', { cause }), { code: 'QQJ_HOST_CHAT_LIST_INVALID' });
      }
    });
    if (!Array.isArray(data)) {
      throw Object.assign(new Error('宿主聊天列表响应无效，未变更千千结身份。'), { code: 'QQJ_HOST_CHAT_LIST_INVALID' });
    }
    const names = [];
    for (const item of data) {
      const fileId = typeof item?.file_id === 'string' ? item.file_id.trim() : '';
      const fileName = typeof item?.file_name === 'string' ? item.file_name.trim() : '';
      if (!fileId && !fileName) {
        throw Object.assign(new Error('宿主聊天列表响应无效，未变更千千结身份。'), { code: 'QQJ_HOST_CHAT_LIST_INVALID' });
      }
      names.push(fileId || fileName.replace(/\.jsonl$/i, ''));
    }
    return names;
  };
}

export const chatFileFromHost = host => Object.freeze({
  characterLocator: String(host.characterAvatar ?? host.characterLocator ?? ''),
  hostChatId: String(host.hostChatId ?? ''),
});

// File ownership is auxiliary metadata. Native ST saves the whole chat through
// saveMetadata, so let its next normal save carry this small addition instead.
export async function persistChatFile(raw, host, signal) {
  const metadata = raw.chatMetadata ??= {};
  const qqj = metadata.qianqianjie;
  if (!isUuid(qqj?.chatId)) return false;
  const file = chatFileFromHost(host);
  if (qqj.file?.hostChatId === file.hostChatId && qqj.file?.characterLocator === file.characterLocator && qqj.schemaVersion === 2) return false;
  const next = metadata.qianqianjie = { ...qqj, schemaVersion: 2, file };
  if (typeof raw.saveChatMetadata === 'function') {
    try {
      const saved = await identityRequest(signal, 'metadataSave', () => raw.saveChatMetadata(), qqj.chatId);
      if (saved === false) throw new Error('聊天文件归属未能保存。');
    } catch (error) {
      if (metadata.qianqianjie === next) metadata.qianqianjie = qqj;
      throw error;
    }
  }
  return true;
}

export async function persistChatId(ctx, chatId, _snapshot, signal) {
  const metadata = ctx.chatMetadata ??= {};
  const host = readHostState(ctx);
  const file = host.ok ? chatFileFromHost(host) : null;
  if (metadata.qianqianjie?.chatId === chatId && metadata.qianqianjie.schemaVersion === 2) {
    if (file) await persistChatFile(ctx, host, signal);
    return false;
  }
  if (typeof ctx.saveMetadata !== 'function' && typeof ctx.saveChatMetadata !== 'function') throw new Error('宿主不支持聊天元数据保存');
  const previous = metadata.qianqianjie;
  const next = metadata.qianqianjie = { ...previous, schemaVersion: 2, chatId, ...(file ? { file } : {}) };
  try {
    if (typeof ctx.saveChatMetadata === 'function') {
      const saved = await identityRequest(signal, 'metadataSave', () => ctx.saveChatMetadata(), chatId);
      if (saved !== true) throw new Error('聊天元数据未能持久化');
    } else await identityRequest(signal, 'metadataSave', () => ctx.saveMetadata(), chatId);
  } catch (error) {
    if (metadata.qianqianjie === next) {
      if (previous === undefined) delete metadata.qianqianjie;
      else metadata.qianqianjie = previous;
    }
    throw error;
  }
  return true;
}

export async function ensureChatUuid(ctx, state) {
  if (state.chatId) return state.chatId;
  const chatId = newUuid();
  await persistChatId(ctx, chatId);
  return chatId;
}
