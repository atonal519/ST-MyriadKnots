import { DATA, entriesOf, isPage, physical } from './tt-pages.js';
import { sha256 } from './identity.js';
import { NAMESPACE } from './constants.js';

export const TRASH_GC_CHECKPOINT = Object.freeze({ namespace: 'qqj-trash-gc-maintenance-v1', table: 'maintenance', key: 'trash-gc' });
const hashed = /^r-[a-f0-9]{64}$/;
const expiryKey = /^(?:complete|\d{16}-r-[a-f0-9]{64})$/;
const fail = (code, detail) => { throw Object.assign(new Error(code), { code, detail }); };
const requireSafe = (ok, detail) => { if (!ok) fail('QQJ_TT_RESET_UNVERIFIED', detail); };
async function stage(code, task) {
  try { return await task(); }
  catch { fail('QQJ_TT_RESET_' + code); }
}

// Avoid a single multi-MiB join and UTF-8 copy in Android's WebView.
async function keySignature(keys, pattern, guard) {
  const chunks = [];
  for (let start = 0; start < keys.length; start += 2048) {
    const block = keys.slice(start, start + 2048);
    for (const [offset, key] of block.entries()) {
      requireSafe(typeof key === 'string' && (pattern.test(key) || isPage(key)) && key !== keys[start + offset - 1], 'keys');
    }
    chunks.push(await stage('HASH', () => sha256(block.join('\n'))));
    if (chunks.length % 4 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    guard();
  }
  return chunks.join('');
}

// Never accept a namespace, table, or key from the UI. Only an unreadable
// record may be replaced as evidence. A readable identity conflict is fatal.
export async function resetTtStorage({ native, tables, expiry, bindingTable, rootKey, decodeSlot, keyFor, tableFor, idOf,
  guard, read, hostIds, confirmReset, onProgress, invalidate }) {
  guard();
  if (typeof native.deleteTable !== 'function' || typeof native.listBlobKeys !== 'function') fail('QQJ_TT_RESET_UNSUPPORTED');
  async function owner(target, keys, knownTables) {
    const candidates = new Set();
    if (keys.includes(rootKey)) candidates.add(rootKey);
    // Sample a bounded spread of loose records and pages, even after a truncated sync.
    const samples = Math.min(8, keys.length);
    for (let i = 0; i < samples; i++) candidates.add(keys[Math.floor(i * keys.length / samples)]);
    const failed = [];
    for (const key of candidates) {
      guard();
      const address = { ...target, key };
      let value;
      try { value = await physical(native, address); }
      catch { failed.push([key, null]); continue; }
      const fingerprint = await stage('HASH', () => sha256(JSON.stringify(value)));
      let entry;
      try { entry = entriesOf(address, value)[0]; }
      catch { fail('QQJ_TT_RESET_UNVERIFIED', 'page'); }
      const [logical, raw] = entry;
      let slot;
      try { slot = decodeSlot(raw).slot; }
      catch { failed.push([key, fingerprint]); continue; }
      // The outer TT directory can contain other BaiNiao clients' tables.
      // Authenticate both addresses before classifying a table. Only a
      // QQJ chat can become a deletion target through this discovery path.
      requireSafe(slot?.format === 'qqj-tt-record-v1'
        && [slot.namespace, slot.collection, slot.recordId].every(id => typeof id === 'string' && id.length), 'record');
      requireSafe(logical === await stage('HASH', () => keyFor(slot.recordId))
        && target.table === await stage('HASH', () => tableFor(slot.namespace, slot.collection)), 'address');
      if (slot.namespace !== NAMESPACE || !slot.collection.startsWith('chat-')) return { preserve: true };
      requireSafe(idOf(slot.collection), 'identity');
      return { key, fingerprint, failed };
    }
    // A single truncated root may be all that remains on the receiver.
    // Require BOTH the exact root key and a table derived from live TT metadata.
    if (keys.includes(rootKey) && (await knownTables()).has(target.table)) return { metadata: true, failed };
    fail('QQJ_TT_RESET_OWNER');
  }
  async function inventory() {
    const targets = [];
    let known;
    async function knownTables() {
      if (known) return known;
      known = new Set();
      const ids = await stage('OWNER', hostIds);
      for (const id of ids) {
        guard();
        known.add(await stage('HASH', () => tableFor(NAMESPACE, 'chat-' + id)));
      }
      return known;
    }
    let files = 0, chats = 0, recovered = 0, preserved = 0;
    const names = await stage('TABLES', tables);
    for (const name of [...names, null]) {
      guard();
      const target = name === null ? expiry : { namespace: DATA, table: name };
      requireSafe(typeof target.table === 'string' && hashed.test(target.table), 'table');
      const blobs = await stage('BLOBS', () => native.listBlobKeys(target));
      requireSafe(Array.isArray(blobs) && !blobs.length, 'blob');
      const keys = await stage('KEYS', () => native.listKeys(target));
      requireSafe(Array.isArray(keys));
      if (!keys.length) continue;
      const sorted = Object.isFrozen(keys) ? [...keys].sort() : keys.sort();
      const signature = await keySignature(sorted, name === null ? expiryKey : hashed, guard);
      // Both fixed tables are computed from QQJ constants, not a discovered chat.
      const witness = name !== null && name !== bindingTable ? await owner(target, sorted, knownTables) : null;
      if (witness?.preserve) {
        preserved += keys.length;
        continue;
      }
      if (witness) {
        chats++;
        if (witness.failed.length) recovered++;
      }
      targets.push({ target, signature, witness });
      files += keys.length;
    }
    // A damaged GC cursor must not block resetting the one exact QQJ key.
    const { namespace, table, key } = TRASH_GC_CHECKPOINT;
    const progress = await stage('MARKER', () => native.listKeys({ namespace, table }));
    requireSafe(Array.isArray(progress));
    const marker = progress.includes(key);
    if (marker) files++;
    guard();
    return { targets, marker, files, chats, recovered, preserved };
  }

  const before = await read(inventory);
  const { files, chats, recovered, preserved } = before;
  const result = { cleared: files, ...(preserved ? { preserved } : {}) };
  if (!files) return result;
  // Keep the manager busy, but release the storage lock during both dialogs.
  for (const step of [1, 2]) {
    guard();
    if (await stage('DIALOG', () => confirmReset({ step, files, chats, recovered, preserved })) !== true) return { cancelled: true };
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
      if (fresh.marker) {
        guard();
        started = true;
        await native.deleteJson(TRASH_GC_CHECKPOINT);
      }
      guard();
      if ((await inventory()).files) fail('QQJ_TT_RESET_INCOMPLETE');
      return result;
    } catch (error) {
      // TT has no multi-table transaction. Never report a partial reset as success.
      if (started) fail('QQJ_TT_RESET_INCOMPLETE');
      throw error;
    } finally {
      if (started) await stage('INCOMPLETE', invalidate);
    }
  });
}
