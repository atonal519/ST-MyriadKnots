import { isUuid } from './identity.js';

const ensure = ok => { if (!ok) throw new Error('聊天身份未能完整核对，禁止删除。'); };
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const valid = v => typeof v === 'string' && v.length && v.trim() === v && !/[\\/\x00-\x1f]/.test(v);

// TT 2.5.1: simple:true enumerates JSONL filenames, including files for which
// summary generation failed. Never infer absence from recent chats or search.
export async function hostInventory(globalRef, current, check, signal) {
  ensure(isUuid(current?.chatId));
  return readInventory(globalRef, current, check, signal);
}

// Reset may use a positive metadata match without an open chat. This API
// exposes no orphan candidates and cannot authorize selective deletion.
export async function resetHostIds(globalRef, check, signal) {
  return (await readInventory(globalRef, null, check, signal)).ids;
}

async function readInventory(globalRef, current, check, signal) {
  const api = globalRef.__TAURITAVERN__?.api?.chat;
  const context = globalRef.SillyTavern?.getContext?.();
  ensure(api?.open && context);
  async function list(path, body = {}) {
    check();
    const response = await globalRef.fetch('/api/' + path, { method: 'POST', cache: 'no-store', signal,
      headers: { ...context.getRequestHeaders?.(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    ensure(response.ok);
    const result = await response.json();
    ensure(Array.isArray(result));
    return result;
  }
  const ids = new Set(), names = new Map(), avatars = new Set(), files = new Set();
  const fingerprint = [];
  let witnessed = false;
  async function visit(ref, avatar, name) {
    check();
    const path = JSON.stringify([avatar, name]);
    ensure(valid(name) && !files.has(path));
    files.add(path);
    const metadata = await api.open(ref).metadata.get();
    ensure(object(metadata));
    const item = metadata.qianqianjie;
    if (item !== undefined && item !== null) {
      ensure(object(item) && [1, 2].includes(item.schemaVersion) && isUuid(item.chatId));
      const id = item.chatId.toLowerCase();
      ids.add(id);
      names.set(id, name);
      if (current && id === current.chatId.toLowerCase() && avatar === current.characterLocator && name === current.hostChatId) witnessed = true;
    }
    fingerprint.push([path, item?.chatId ?? null]);
  }
  for (const ch of await list('characters/all')) {
    const avatar = ch?.avatar;
    ensure(valid(avatar) && avatar.endsWith('.png') && avatar.length > 4 && !avatars.has(avatar));
    avatars.add(avatar);
    for (const file of await list('characters/chats', { avatar_url: avatar, simple: true })) {
      ensure(valid(file?.file_id) && file.file_name === file.file_id + '.jsonl');
      await visit({ kind: 'character', characterId: avatar.slice(0, -4), fileName: file.file_id }, avatar, file.file_id);
    }
  }
  for (const ch of context.characters ?? []) ensure(avatars.has(ch?.avatar));
  for (const group of await list('groups/all')) {
    ensure(Array.isArray(group?.chats));
    for (const chatId of new Set([...group.chats, ...(group.chat_id ? [group.chat_id] : [])])) {
      await visit({ kind: 'group', chatId }, null, chatId);
    }
  }
  check();
  if (current) ensure(witnessed);
  return { ids, names, files, fingerprint: JSON.stringify(fingerprint.sort()) };
}
