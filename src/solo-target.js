import { isUuid } from './identity.js';

const key = 'qqj.local.single-chat.v1';
export function soloHost() {
  try {
    const platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '';
    return /^Win/i.test(platform) && !!globalThis.__TAURITAVERN__?.api?.extension?.store;
  } catch { return false; }
}
export function selectedChat() {
  try {
    const id = soloHost() && globalThis.localStorage.getItem(key);
    return id && isUuid(id) ? id : null;
  } catch { return null; }
}
export function selectChat(id) {
  if (!soloHost() || (id !== null && !isUuid(id))) return false;
  try {
    if (id === null) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, id);
    return (globalThis.localStorage.getItem(key) ?? null) === id;
  } catch { return false; }
}
export function selectedCollection(collection) {
  const id = selectedChat();
  return !!id && collection === 'chat-' + id;
}
export function isSoloChat(id) {
  return !!id && selectedChat() === id;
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
