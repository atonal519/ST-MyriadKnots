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
export function windowsTtHost() {
  return deviceKey() === windowsKey;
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
  const saved = setLocal(id);
  if (saved) void bridge?.publish();
  return saved;
}
function setLocal(id) {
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
    void bridge?.publish();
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

// One TT extension-store file follows the selected sync scope. Keep the old
// local keys as a synchronous hot path. No transcripts or host names here.
const preference = { namespace:'qqj-tt-preferences-v1', table:'options', key:'accelerated-family' };
let bridge;
const watchers = new Set();
export function watchSoloPreference(fn) { watchers.add(fn); return () => watchers.delete(fn); }
export const soloSyncStatus = () => bridge?.status ?? 'local';
export const refreshSoloPreference = () => bridge?.refresh();

export function connectSoloPreference({ documentRef = globalThis.document } = {}) {
  const key = deviceKey();
  if (!key) return;
  const store = globalThis.__TAURITAVERN__.api.extension.store;
  if (!store?.tryGetJson || !store?.setJson) return;
  bridge?.dispose();
  let revision = 0, disposed = false, reading, pending, writing;
  const marker = key + '.published';
  const snapshot = () => ({ version:1, root:selectedChat(), ids:selectedChats().slice(1).slice(-256) });
  const status = value => {
    if (disposed) return;
    api.status = value;
    for (const fn of watchers) { try { fn(); } catch { /* view closed */ } }
  };
  const publish = () => {
    revision++;
    pending = snapshot();
    if (writing) return writing;
    writing = Promise.resolve().then(async () => {
      while (!disposed && pending) {
        const value = pending;
        pending = null;
        try {
          await store.setJson({ ...preference, value });
          if (disposed) return;
          globalThis.localStorage.setItem(marker,'1');
          status('shared');
        } catch { status('error'); }
      }
    }).finally(() => { writing = null; });
    return writing;
  };
  const refresh = () => {
    if (disposed || documentRef?.hidden) return;
    if (writing || reading) return writing ?? reading;
    const mine = revision;
    reading = Promise.resolve().then(async () => {
      const entry = await store.tryGetJson(preference);
      if (disposed || revision !== mine) return;
      if (entry?.found === false) {
        // Only the legacy PC selection may seed an empty store once. Do not
        // recreate a missing file from a stale phone after a mirror pull.
        if (key === windowsKey && selectedChat() && !globalThis.localStorage.getItem(marker)) await publish();
        else status('local');
        return;
      }
      const value = entry?.value;
      if (entry?.found !== true || value?.version !== 1 || !(value.root === null || isUuid(value.root))
        || !Array.isArray(value.ids) || value.ids.length > 256 || !value.ids.every(isUuid)
        || (!value.root && value.ids.length) || new Set([value.root,...value.ids]).size !== value.ids.length+1)
        throw Error('Invalid TT acceleration preference');
      const { root, ids } = value;
      if (JSON.stringify(snapshot()) !== JSON.stringify({ version:1, root, ids })) {
        if (!setLocal(root)) throw Error('Local preference unavailable');
        if (ids.length) globalThis.localStorage.setItem(key+'.branches', JSON.stringify({ root, ids }));
        else globalThis.localStorage.removeItem(key+'.branches');
      }
      globalThis.localStorage.setItem(marker,'1');
      status('shared');
    }).catch(() => status('error')).finally(() => { reading = null; });
    return reading;
  };
  const wake = () => { if (!documentRef.hidden) void refresh(); };
  const api = { status:'local', refresh, publish, dispose() {
    disposed = true;
    documentRef?.removeEventListener?.('visibilitychange',wake);
    if (bridge === api) bridge = undefined;
  } };
  bridge = api;
  documentRef?.addEventListener?.('visibilitychange',wake);
  return api;
}
