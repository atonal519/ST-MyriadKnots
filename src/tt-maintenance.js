import { isUuid, sha256 } from './identity.js';
import { NAMESPACE } from './constants.js';
import { resetTtStorage } from './tt-reset.js';
import { selectedChats } from './solo-target.js';
import { hostInventory, resetHostIds } from './tt-inventory.js';
import { DATA, EXPIRY, compactTable, duplicateCandidates, entriesOf, isPage, layout, pagedStore, physical, sizeOf } from './tt-pages.js';
import { validateFoundationRoot } from './v3/foundation-schema.js';
import { ECHO_WORKSPACE_RECORD_ID, validateEchoWorkspace } from './v3/thread-echo/workspace.js';
import { validateMigrationDescriptor } from './v3/migration-prefix.js';

const BINDINGS = 'chat-identity-bindings';
const fail = message => { throw new Error(message); };
const ensure = ok => { if (!ok) fail('数据不完整或已变化，请重新核对。'); };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const digest = data => sha256(JSON.stringify(data));
const idOf = collection => collection.startsWith('chat-') && isUuid(collection.slice(5)) ? collection.slice(5) : null;
const prefixes = new Map(Object.entries({ floor: 'floor', floorMemory: 'floor-memory', entity: 'entity', run: 'run',
  checkpoint: 'checkpoint', stateDelta: 'state-delta', currentState: 'current-state', baseline: 'baseline', migrationDescriptor: 'migration' }));
function owns(id, data, key) {
  if (!data || data.chatId !== id) return false;
  if (key === ECHO_WORKSPACE_RECORD_ID) {
    try { validateEchoWorkspace(data, id); return true; } catch { return false; }
  }
  if (key === 'v3-root') return data.recordType === 'root' && data.schemaVersion === 3;
  if (key === 'v3-time-head') return data.schemaVersion === 1 && Array.isArray(data.batchIds);
  if (key.startsWith('v3-time-batch-')) return data.schemaVersion === 1 && key === data.id;
  if (key === 'v3-people-workspace' || key === 'v3-place-workspace') return data.kind === 'qqj-' + key;
  if (key.startsWith('v3-people-snapshot-')) return data.kind === 'qqj-v3-frozen-people-snapshot' && isUuid(data.sourceChatId);
  if (key === 'self-use-memory-transfer-rollback-v1') return [1, 2].includes(data.schemaVersion) && isUuid(data.previousChatId);
  if (/^qqj-vector-(index|shard-[0-9a-f]{40})$/.test(key)) return data.recordType === 'vectorCache';
  if (data.recordType === 'index') return data.schemaVersion === 3 && key === ['v3-index', data.kind, data.shard, data.id].join('-');
  const prefix = prefixes.get(data.recordType);
  return !!prefix && data.id && key === ['v3', prefix, data.id].join('-') && data.schemaVersion === (data.recordType === 'migrationDescriptor' ? 1 : 3);
}

export function packableChatSlot(slot) {
  const id = idOf(slot.collection);
  return Boolean(id && slot.namespace === NAMESPACE && slot.recordId !== 'v3-root'
    && !/workspace$|rollback|time-head|vector-index/.test(slot.recordId)
    && (!slot.current || owns(id, slot.current.data, slot.recordId))
    && slot.trash.every(item => owns(id, item.envelope.data, slot.recordId)));
}

// TT-Sync 2.6 ManifestEntryV2, without optional content_hash. Estimate only
// these two QQJ namespaces, excluding the plan wrapper and other datasets.
export function manifestBytes(target, key, size = 1000) {
  const path = ['_tauritavern/extension-store', target.namespace, 'kv', target.table, key + '.json'].join('/');
  return 1 + sizeOf({ path, size_bytes: size, modified_ms: 1000000000000 });
}

function dependencies(data, refs) {
  const add = id => { if (id != null) { ensure(isUuid(id)); refs.add(id.toLowerCase()); } };
  add(data?.previousChatId);
  add(data?.sourceChatId);
  if (data?.recordType === 'migrationDescriptor') {
    const item = validateMigrationDescriptor(data);
    add(item.source.chatId);
    for (const group of [item.floorOrigins, item.summarySources, item.sourceCalendarSnapshots, item.sourceTimeHeadSnapshots])
      for (const source of group) add(source.sourceChatId);
  }
}

export function createTtMaintenance({ globalRef, io, unpack, decodeSlot, keyFor, tableFor, invalidate }) {
  // Preview data is kept private. Confirmation cannot supply a table or key.
  let preview = null;
  return async function run(action, { current, selected, check, signal, confirmReset, summaryOnly = false, onProgress = () => {} }) {
    const old = preview;
    if (action !== 'dedupe') preview = null;
    const native = globalRef.__TAURITAVERN__.api.extension.store;
    const store = pagedStore(native);
    const bindingTable = await tableFor(NAMESPACE, BINDINGS);
    const expiry = { namespace: EXPIRY, table: await keyFor(NAMESPACE) };
    const guard = () => {
      check();
      ensure(native === globalRef.__TAURITAVERN__.api.extension.store);
    };
    let processed = 0;
    const progress = () => { if (++processed % 64 === 0) onProgress(processed); };
    const read = task => io(async () => { guard(); return task(); });
    const tables = async () => {
      const names = await native.listTables({ namespace: DATA });
      ensure(Array.isArray(names) && new Set(names).size === names.length);
      return [...names].sort();
    };
    // TT lists keys without metadata. Estimate the size field from the key
    // type. Never open records, invalidate the page cache or issue a delete preview.
    if (action === 'scan' && !current && summaryOnly) {
      let files = 0, pages = 0, manifest = 0, expiryFiles = 0;
      const targets = (await read(tables)).map(table => ({ namespace: DATA, table }));
      for (const target of [...targets, expiry]) {
        const keys = await read(() => native.listKeys(target));
        guard();
        ensure(Array.isArray(keys));
        if (target === expiry) expiryFiles = keys.length;
        for (const key of keys) {
          const page = isPage(key);
          if (page) pages++;
          manifest += manifestBytes(target, key, page ? 10000 : target === expiry ? 150 : 1000);
          if (++files % 2048 === 0) {
            onProgress(files);
            await tick();
            guard();
          }
        }
      }
      guard();
      return { usageOnly: true, summaryOnly: true, verified: false, rows: [], files, pages, expiryFiles, manifest };
    }
    const verifiedSlot = async (table, key, value, collection) => {
      const slot = await unpack(value, NAMESPACE, collection);
      ensure(key === await keyFor(slot.recordId) && (collection || table === await tableFor(NAMESPACE, slot.collection)));
      return slot;
    };
    if (action === 'reset') {
      ensure(current === null && typeof confirmReset === 'function');
      return resetTtStorage({ native, tables, expiry, bindingTable, rootKey: await keyFor('v3-root'),
        decodeSlot, keyFor, tableFor, idOf, guard, read, confirmReset, onProgress,
        hostIds: () => resetHostIds(globalRef, guard, signal),
        invalidate() { store.invalidate({ afterReset: true }); invalidate(); } });
    }
    if (action === 'dedupe') {
      // Only remove an extra physical copy. No orphan decisions, repacking,
      // writes to pages, or changes to logical record versions in this pass.
      const rootKey = await keyFor('v3-root');
      const result = { removed: 0, conflicts: 0, skipped: 0 };
      const hashed = key => /^r-[a-f0-9]{64}$/.test(key);
      const list = await read(async () => {
        store.invalidate();
        invalidate();
        return tables();
      });
      for (const table of [...list, null]) {
        guard();
        if (table !== null && (!hashed(table) || table === bindingTable)) continue;
        const target = table === null ? expiry : { namespace: DATA, table };
        try {
          const keys = await read(() => native.listKeys(target));
          const candidates = await duplicateCandidates(native, target, keys, rootKey, read, async () => {
            await tick();
            guard();
          });
          if (!candidates.size) continue;
          let collection, root;
          const marker = { ...target, key: rootKey };
          if (table !== null) {
            root = await read(() => physical(native, marker));
            const owner = await verifiedSlot(table, rootKey, root);
            collection = owner.collection;
            const id = idOf(collection);
            ensure(id && owner.recordId === 'v3-root');
            const data = validateFoundationRoot(owner.current?.data, { expectedChatId: id });
            ensure(data.status === 'ready' && !data.activeRunId);
          }
          let count = 0;
          for (const [key, name] of candidates) {
            if (++count % 8 === 0) await tick();
            guard();
            if (!name) { result.conflicts++; continue; }
            await read(async () => {
              const loose = { ...target, key }, page = { ...target, key: name };
              const readCopy = async () => entriesOf(page, await physical(native, page))
                .find(([logical]) => logical === key)?.[1];
              const value = await physical(native, loose);
              const original = JSON.stringify(value);
              if (!original || original !== JSON.stringify(await readCopy())) {
                result.conflicts++;
                return;
              }
              if (table === null) {
                ensure(hashed(value?.table) && hashed(value?.key) && Object.keys(value).length === 2
                  && key.slice(17) === await keyFor(value.table + ':' + value.key));
              } else {
                ensure(value?.format === 'qqj-tt-json-v2' && Object.keys(value).length === 2);
                const slot = await verifiedSlot(table, key, value, collection);
                ensure((slot.current || slot.trash.length) && packableChatSlot(slot));
                ensure(JSON.stringify(root) === JSON.stringify(await physical(native, marker)));
              }
              // The TT store exposes no compare-and-delete. Re-read both
              // sides under the shared QQJ lock immediately before unlink.
              guard();
              ensure(original === JSON.stringify(await physical(native, loose)));
              ensure(original === JSON.stringify(await readCopy()));
              guard();
              try {
                await native.deleteJson(loose);
                result.removed++;
              } finally {
                preview = null;
                store.invalidate();
                invalidate();
              }
            });
          }
        } catch {
          guard(); // cancellation must stop the entire pass
          result.skipped++;
        }
      }
      return result;
    }
    const chosen = action === 'scan' || action === 'compact' ? selectedChats() : [];
    const fastTables = new Map(await Promise.all(chosen.map(async id => {
      const collection = 'chat-' + id;
      return [await tableFor(NAMESPACE, collection), collection];
    })));
    if (action === 'compact') {
      let reduced = 0;
      const tableList = await read(tables);
      for (const table of [...tableList, null]) {
        if (table === bindingTable) continue;
        const target = table === null ? expiry : { namespace: DATA, table };
        const keys = await read(() => native.listKeys(target));
        layout(keys);
        // Limit the lock to one prefix at a time; no record is unlinked before readback.
        for (const prefix of '0123456789abcdef') {
          const subset = keys.filter(k => isPage(k) ? k.startsWith('p-' + prefix) : k.slice(-64)[0] === prefix);
          if (subset.length < 2) continue;
          reduced += await read(async () => {
            let collection;
            try {
              // A sync replay may leave loose copies behind an existing write page.
              // Never pack them a second time, even when their contents conflict.
              const pages = (await native.listKeys(target)).filter(key => key.startsWith('w-'));
              const covered = pages.length ? await duplicateCandidates(native, target,
                [...pages, ...subset.filter(key => !isPage(key))], null,
                task => { guard(); return task(); }, tick) : new Map();
              guard();
              return await compactTable({ native, target, parallelRead: fastTables.has(table), keys: subset.filter(key => !covered.has(key)), check: guard, progress, accept: async (key, value) => {
                if (table === null) return /^r-[a-f0-9]{64}$/.test(value?.table) && /^r-[a-f0-9]{64}$/.test(value?.key)
                  && key.slice(17) === await keyFor(value.table + ':' + value.key);
                const slot = await verifiedSlot(table, key, value, collection);
                collection = slot.collection;
                return value.format === 'qqj-tt-json-v2' && packableChatSlot(slot);
              } });
            } finally { invalidate(); }
          });
        }
      }
      return { reduced };
    }

    async function survey(lock) {
      const rows = [], refs = new Set(), bindings = new Map(), signs = [];
      const selectedIds = new Set(selected ?? []);
      let files = 0, pages = 0, unknown = 0, unsafe = false, manifest = 0;
      if (current) store.invalidate();
      const dataTables = await lock(tables);
      for (const table of dataTables) {
        const target = { namespace: DATA, table };
        const keys = (await lock(() => native.listKeys(target))).sort();
        if (!keys.length) continue;
        layout(keys);
        files += keys.length;
        const fastCollection = fastTables.get(table);
        let collection, root, valid = true, bytes = 0, count = 0, updated = '';
        const seen = new Set(), signatures = [], pointers = [];
        let entryBytes = 0;
        for (let start = 0; start < keys.length; start += 6) {
          const batch = keys.slice(start, start + 6);
          const values = await lock(async () => {
            const result = await Promise.allSettled(batch.map(key => physical(native, { ...target, key })));
            return result.map(item => { ensure(item.status === 'fulfilled'); return item.value; });
          });
          for (const [i, value] of values.entries()) {
            guard();
            const key = batch[i];
            if (isPage(key)) pages++;
            const size = sizeOf(value);
            bytes += size;
            entryBytes += manifestBytes(target, key, size);
            if (current) signatures.push([key, await digest(value)]);
            const entries = entriesOf({ ...target, key }, value);
            let checked;
            for (const [row, [logical, payload]] of entries.entries()) {
              if (fastCollection && row % 8 === 0) {
                guard();
                checked = await Promise.all(entries.slice(row, row + 8).map(([id, data]) =>
                  verifiedSlot(table, id, data, fastCollection)));
              }
              if (seen.has(logical)) valid = false;
              seen.add(logical);
              const slot = checked ? checked[row % 8] : await verifiedSlot(table, logical, payload, collection);
              collection = slot.collection;
              count++;
              const id = idOf(collection);
              const data = slot.current?.data;
              if (action === 'delete' && selectedIds.has(id) && slot.trash.length) {
                const locator = await keyFor(table + ':' + logical);
                for (const stamp of new Set(slot.trash.map(item => Date.parse(item.expiresAt)))) {
                  ensure(Number.isFinite(stamp));
                  pointers.push({ key: String(stamp).padStart(16, '0') + '-' + locator, logical });
                }
              }
              if (collection === BINDINGS) {
                if (!data && !slot.current) continue;
                ensure(data?.kind === 'qqj-chat-identity-binding' && data.schemaVersion === 1 && isUuid(data.chatId)
                  && slot.recordId === 'binding-' + data.chatId && data.owner?.hostChatId && data.owner?.characterLocator);
                bindings.set(data.chatId, { data, key, signature: signatures.at(-1)?.[1], safe: !slot.trash.length && data.state === 'ready' && !isPage(key) });
              }
              for (const item of [slot.current, ...slot.trash.map(t => t.envelope)]) {
                if (!item) continue;
                if (current) {
                  dependencies(item.data, refs);
                  if (id && !owns(id, item.data, slot.recordId)) valid = false;
                }
                if (item.updatedAt > updated) updated = item.updatedAt;
              }
              if (current && slot.recordId === 'v3-root' && id && data) {
                root = validateFoundationRoot(data, { expectedChatId: id });
                if (isPage(key)) valid = false;
              }
            }
            progress();
          }
          if (start % 96 === 0) await tick();
        }
        if (current) signs.push([table, await digest(signatures)]);
        manifest += entryBytes;
        const id = idOf(collection);
        if (!id) {
          if (collection !== BINDINGS) unknown += keys.length;
          continue;
        }
        if (!valid) unsafe = true;
        rows.push({ id, table, entryBytes, pointers, signatures: selectedIds.has(id) ? signatures : null, bytes, count, files: keys.length, updated,
          ready: valid && root?.status === 'ready' && !root.activeRunId });
      }
      const expiryKeys = await lock(() => native.listKeys(expiry));
      layout(expiryKeys);
      for (const key of expiryKeys) manifest += manifestBytes(expiry, key, isPage(key) ? 10000 : 150);
      const snapshot = current ? await digest(signs) : null;
      let host;
      try { if (current) host = await hostInventory(globalRef, current, guard, signal); }
      catch { guard(); }
      const result = rows.map(row => {
        const id = row.id.toLowerCase(), binding = bindings.get(row.id), owner = binding?.data.owner;
        const named = owner && host?.files.has(JSON.stringify([owner.characterLocator, owner.hostChatId]));
        const reason = !current ? '仅统计占用' : id === current.chatId.toLowerCase() ? '当前聊天'
          : !host ? '身份核对不完整' : host.ids.has(id) || named ? '现存聊天'
            : refs.has(id) ? '分支、搬家或撤销引用' : unsafe || !row.ready || (binding && !binding.safe) ? '需保留核查' : '';
        return { ...row, binding, reason, name: host?.names.get(id) ?? owner?.hostChatId ?? '', selectable: !reason };
      });
      return { rows: result, files: files + expiryKeys.length, expiryFiles: expiryKeys.length, pages: pages + expiryKeys.filter(isPage).length,
        unknown, manifest, snapshot, inventory: host?.fingerprint, verified: Boolean(host) && !unsafe };
    }
    if (action === 'scan') {
      const report = await survey(read);
      guard();
      if (current && report.verified) {
        preview = { native, current: current.chatId, snapshot: report.snapshot, inventory: report.inventory,
          allowed: new Set(report.rows.filter(row => row.selectable).map(row => row.id)) };
      }
      return { ...report, usageOnly: !current, snapshot: undefined, inventory: undefined,
        rows: report.rows.map(({ id, name, reason, selectable, bytes, files, count, updated, entryBytes }) =>
          ({ id, name, reason, selectable, bytes, files, count, updated, entryBytes })) };
    }
    ensure(action === 'delete' && current && old?.native === native && old.current === current.chatId && Array.isArray(selected)
      && selected.length && selected.every(id => old.allowed.has(id)) && new Set(selected).size === selected.length);
    // Recheck on confirmation under the same namespace lock as every QQJ write.
    return read(async () => {
      const fresh = await survey(async task => { guard(); return task(); });
      ensure(fresh.verified && old.snapshot === fresh.snapshot && old.inventory === fresh.inventory);
      const targets = selected.map(id => fresh.rows.find(row => row.id === id && row.selectable));
      ensure(targets.every(Boolean));
      let removed = 0;
      const rootKey = await keyFor('v3-root');
      const remove = async (table, key, signature) => {
        guard();
        const o = { namespace: DATA, table, key };
        ensure(await digest(await physical(native, o)) === signature);
        guard();
        await native.deleteJson(o);
        removed++;
        progress();
      };
      try {
        for (const [index, row] of targets.entries()) {
          if (index) ensure((await hostInventory(globalRef, current, guard, signal)).fingerprint === old.inventory);
          const listed = await native.listKeys({ namespace: DATA, table: row.table });
          ensure(JSON.stringify(listed.sort()) === JSON.stringify(row.signatures.map(([key]) => key)));
          const keys = row.signatures.sort(([a], [b]) => Number(a === rootKey) - Number(b === rootKey));
          for (const [key, signature] of keys) await remove(row.table, key, signature);
          // Only discard derived locators for records that have actually gone.
          for (const { key, logical } of row.pointers) {
            guard();
            const o = { ...expiry, key }, entry = await store.tryGetJson(o);
            if (entry?.found && entry.value.table === row.table && entry.value.key === logical) {
              guard();
              await store.deleteJson(o);
              removed++;
            }
          }
          if (row.binding) await remove(bindingTable, row.binding.key, row.binding.signature);
        }
        return { deleted: targets.length, removed };
      } finally { store.invalidate(); invalidate(); }
    });
  };
}
