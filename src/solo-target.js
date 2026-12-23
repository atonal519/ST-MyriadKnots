import { isUuid } from './identity.js';

const windowsKey = 'qqj.local.single-chat.v1';
const androidKey = 'qqj.local.single-chat.android.v1';
function deviceKey() {
  try {
    if (!globalThis.__TAURITAVERN__?.api?.extension?.store) return null;
    const nav = globalThis.navigator;
    const platform = nav?.userAgentData?.platform || nav?.platform || '';
    // Android WebView can identify itself as Linux arm when client hints are absent.
    if (/^Android/i.test(platform) || /\bAndroid\b/i.test(nav?.userAgent ?? '')) return androidKey;
    return /^Win/i.test(platform) ? windowsKey : null;
  } catch { return null; }
}
export function soloHost() {
  return !!deviceKey();
}
export function selectedChat() {
  try {
    const key = deviceKey();
    const id = key && globalThis.localStorage.getItem(key);
    return id && isUuid(id) ? id : null;
  } catch { return null; }
}
export function selectChat(id) {
  const key = deviceKey();
  if (!key || (id !== null && !isUuid(id))) return false;
  try {
    if (id !== selectedChat()) globalThis.localStorage.removeItem(key + '.branches');
    if (id === null) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, id);
    return (globalThis.localStorage.getItem(key) ?? null) === id;
  } catch { return false; }
}
// Keep the .19 root preference. Cache only the last device-local list, never chat data.
let cachedList, members;
function family(root) {
  const stored = globalThis.localStorage.getItem(deviceKey() + '.branches');
  if (stored !== cachedList || members?.root !== root) {
    const list = stored && JSON.parse(stored);
    const ids = list?.root === root && Array.isArray(list.ids) ? list.ids.filter(isUuid) : [];
    members = { root, ids: new Set([root, ...ids]) };
    cachedList = stored;
  }
  return members.ids;
}
export function selectedChats() {
  const root = selectedChat();
  if (!root) return [];
  try { return [...family(root)]; } catch { return [root]; }
}
export function inheritChat(source, target) {
  if (!isUuid(target) || !isSoloChat(source) || isSoloChat(target)) return false;
  try {
    const [root, ...ids] = selectedChats();
    ids.push(target);
    globalThis.localStorage.setItem(deviceKey() + '.branches', JSON.stringify({ root, ids: ids.slice(-256) }));
    return true;
  } catch { return false; }
}
export function selectedCollection(collection) {
  return typeof collection === 'string' && collection.startsWith('chat-') && isSoloChat(collection.slice(5));
}
export function isSoloChat(id) {
  const root = selectedChat();
  if (!root || !id) return false;
  if (root === id) return true;
  try { return family(root).has(id); } catch { return false; }
}

// Only independent calculations on an already cloned export snapshot.
// Limit live promises, preserve order, and propagate any error.
export async function orderedWitnesses(messages, witness) {
  const result = [];
  for (let i = 0; i < messages.length; i += 8) {
    const pending = messages.slice(i, i + 8).map(async message => witness(message));
    result.push(...await Promise.all(pending));
  }
  return result;
}

export function limitProgress(notify, now = () => performance.now()) {
  let phase, last = -Infinity;
  return event => {
    const time = now();
    if (event.phase === phase && event.completed !== event.total && time - last < 80) return;
    phase = event.phase;
    last = time;
    notify(event);
  };
}
