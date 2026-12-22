import { API_BASE, NAMESPACE } from '../constants.js';
import { sha256 } from '../identity.js';

const FORMAT = 'qqj-vector-cache-1';
const SLOT_COUNT = 4;
const MAX_SLOT_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();

function within(promise, timeout) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })])
    .catch(() => null).finally(() => clearTimeout(timer));
}

export function createIndexedDbVectorCache({
  localForage, accountHandleProvider, originProvider = () => globalThis.location?.origin, maxSlotBytes = MAX_SLOT_BYTES,
  ioTimeoutMs = 900,
} = {}) {
  let ready;
  const instance = () => ready ??= within(Promise.resolve().then(async () => {
    if (!localForage?.INDEXEDDB || typeof localForage.createInstance !== 'function') return null;
    const storage = localForage.createInstance({ name: 'qqj-v3-vector-cache', storeName: 'vector_shards', driver: localForage.INDEXEDDB });
    await storage.ready();
    return storage.driver() === localForage.INDEXEDDB ? storage : null;
  }), ioTimeoutMs);
  const account = () => String(accountHandleProvider?.() ?? '').trim();
  async function slotFor(chatId, expectedAccount) {
    const origin = originProvider?.();
    if (!origin || !chatId || !expectedAccount || account() !== expectedAccount) return null;
    const owner = await sha256(JSON.stringify([origin, API_BASE, NAMESPACE, expectedAccount, chatId]));
    return { owner, key: `slot-${Number.parseInt(owner.slice(0, 2), 16) % SLOT_COUNT}` };
  }
  function indexKey(context, manifest) {
    const data = manifest.data;
    return sha256(JSON.stringify([context.configSignature, data.narrativeGeneration,
      manifest.generationId ?? null, data.modelKey, data.rebuildId ?? null, data.dimensions]));
  }
  async function storedShards(storage, slot, index, ids) {
    const entry = await storage.getItem(slot.key);
    if (entry?.format !== FORMAT || entry.owner !== slot.owner || entry.index !== index || typeof entry.body !== 'string'
      || entry.body.length > maxSlotBytes || entry.digest !== await sha256(entry.body)) return null;
    let shards;
    try { shards = JSON.parse(entry.body); } catch { return null; }
    const allowed = new Set(ids);
    return Array.isArray(shards) ? new Map(shards.filter(row => Array.isArray(row) && row.length === 2 && allowed.has(row[0]))) : null;
  }
  async function read(context, manifest) {
    return within(Promise.resolve().then(async () => {
      const slot = await slotFor(context.chatId, context.account);
      const storage = slot && await instance();
      if (!storage) return null;
      const shards = await storedShards(storage, slot, await indexKey(context, manifest), manifest.data.shardIds);
      return account() === context.account ? shards : null;
    }), ioTimeoutMs);
  }
  async function write(context, manifest, records) {
    return within(Promise.resolve().then(async () => {
      const slot = await slotFor(context.chatId, context.account);
      const storage = slot && await instance();
      if (!storage) return null;
      const index = await indexKey(context, manifest), ids = manifest.data.shardIds;
      let shards = records;
      if (records.length !== ids.length) {
        const previous = await storedShards(storage, slot, index, ids);
        if (previous) shards = [...new Map([...previous, ...records])];
      }
      let bytes = 2;
      const parts = [];
      for (const row of shards) {
        const part = JSON.stringify(row), size = encoder.encode(part).length + Number(parts.length > 0);
        if (bytes + size > maxSlotBytes) continue;
        parts.push(part);
        bytes += size;
      }
      if (!parts.length) return null;
      const body = `[${parts.join(',')}]`;
      const digest = await sha256(body);
      if (account() !== context.account) return null;
      // 四个独立槽位只保存派生向量。槽位碰撞只会重新读取正式记录。
      return storage.setItem(slot.key, { format: FORMAT, owner: slot.owner, index, digest, body });
    }), ioTimeoutMs);
  }
  function sourceProof(context, manifest, sourceFingerprint, remember = false) {
    return within(Promise.resolve().then(async () => {
      if (!Number.isSafeInteger(manifest.revision) || manifest.revision < 1) return null;
      const slot = await slotFor(context.chatId, context.account);
      const storage = slot && await instance();
      if (!storage) return null;
      // 单独读小记录，后台检查不必为核对来源读取整份分片缓存。
      const key = `source-${slot.key}`;
      const { shardIds, chunkCount } = manifest.data;
      const digest = await sha256(JSON.stringify([slot.owner, await indexKey(context, manifest),
        manifest.revision, shardIds, chunkCount, sourceFingerprint]));
      if (account() !== context.account) return null;
      if (remember) return storage.setItem(key, { owner: slot.owner, digest });
      const entry = await storage.getItem(key);
      return account() === context.account && entry?.owner === slot.owner && entry.digest === digest;
    }), ioTimeoutMs);
  }
  async function invalidateIdentity({ chatId } = {}) {
    return within(Promise.resolve().then(async () => {
      const expectedAccount = account();
      const slot = await slotFor(chatId, expectedAccount);
      const storage = slot && await instance();
      if (!storage) return;
      for (const key of [slot.key, `source-${slot.key}`]) {
        if ((await storage.getItem(key))?.owner === slot.owner && account() === expectedAccount) await storage.removeItem(key);
      }
    }), ioTimeoutMs);
  }
  return Object.freeze({ read, write,
    matchesSource: (context, manifest, fingerprint) => sourceProof(context, manifest, fingerprint),
    rememberSource: (context, manifest, fingerprint) => sourceProof(context, manifest, fingerprint, true),
    invalidateIdentity });
}
