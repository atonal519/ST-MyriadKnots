import { DATA, entriesOf, isPage, physical } from './tt-pages.js';
import { sha256 } from './identity.js';

export const TRASH_GC_CHECKPOINT = Object.freeze({ namespace: 'qqj-trash-gc-maintenance-v1', table: 'maintenance', key: 'trash-gc' });
const hashed = /^r-[a-f0-9]{64}$/;
const expiryKey = /^(?:complete|\d{16}-r-[a-f0-9]{64})$/;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const requireSafe = ok => { if (!ok) fail('QQJ_TT_RESET_UNVERIFIED'); };

// Never accept a namespace, table, or key from the UI. A chat's table name
// commits to its namespace and collection. Verify it against the publication
// root (or one surviving record for a rootless archive), not every floor.
export async function resetTtStorage({ native, tables, expiry, bindingTable, rootKey, verifiedSlot, idOf,
  guard, read, confirmReset, onProgress, invalidate }) {
  guard();
  if (typeof native.deleteTable !== 'function' || typeof native.listBlobKeys !== 'function') fail('QQJ_TT_RESET_UNSUPPORTED');
  async function inventory() {
    const targets = [];
    let files = 0, chats = 0;
    const names = await tables();
    for (const name of [...names, null]) {
      guard();
      const target = name === null ? expiry : { namespace: DATA, table: name };
      requireSafe(hashed.test(target.table));
      const blobs = await native.listBlobKeys(target);
      requireSafe(Array.isArray(blobs) && !blobs.length);
      const keys = await native.listKeys(target);
      requireSafe(Array.isArray(keys));
      if (!keys.length) continue;
      const pattern = name === null ? expiryKey : hashed;
      keys.sort();
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        requireSafe(typeof key === 'string' && (pattern.test(key) || isPage(key)) && key !== keys[i - 1]);
        if (i && i % 8192 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0));
          guard();
        }
      }
      let witness = null;
      if (name !== null) {
        const address = { ...target, key: keys.includes(rootKey) ? rootKey : keys[0] };
        const value = await physical(native, address);
        const [key, raw] = entriesOf(address, value)[0];
        const slot = await verifiedSlot(name, key, raw);
        if (name !== bindingTable) {
          requireSafe(idOf(slot.collection));
          chats++;
        }
        witness = await sha256(JSON.stringify(value));
      }
      targets.push({ target, signature: await sha256(keys.join('\n')), witness });
      files += keys.length;
    }
    const marker = await native.tryGetJson(TRASH_GC_CHECKPOINT);
    requireSafe(typeof marker?.found === 'boolean');
    if (marker.found) files++;
    guard();
    return { targets, marker, files, chats };
  }

  const before = await read(inventory);
  const { files, chats } = before;
  if (!files) return { cleared: 0 };
  // Keep the manager busy, but release the storage lock during both dialogs.
  for (const step of [1, 2]) {
    guard();
    if (await confirmReset({ step, files, chats }) !== true) return { cancelled: true };
  }
  guard();
  return read(async () => {
    const fresh = await inventory();
    if (JSON.stringify(fresh) !== JSON.stringify(before)) fail('QQJ_TT_RESET_CHANGED');
    let started = false;
    try {
      let done = 0;
      for (const { target } of fresh.targets) {
        guard();
        started = true;
        await native.deleteTable(target);
        onProgress(++done);
      }
      if (fresh.marker.found) {
        guard();
        started = true;
        await native.deleteJson(TRASH_GC_CHECKPOINT);
      }
      guard();
      if ((await inventory()).files) fail('QQJ_TT_RESET_INCOMPLETE');
      return { cleared: files };
    } catch (error) {
      // TT has no multi-table transaction. Never report a partial reset as success.
      if (started) fail('QQJ_TT_RESET_INCOMPLETE');
      throw error;
    } finally {
      if (started) invalidate();
    }
  });
}
