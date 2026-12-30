// Physical pages are confined to one TT table. The original hashed keys remain
// the logical addresses (including the trash collector's cursors and locators).
export const DATA = 'qqj-bainiao-v1';
export const EXPIRY = 'qqj-bainiao-trash-expiry-v1';
const FORMAT = 'qqj-tt-page-v1';
const MAX_BYTES = 192 * 1024, MAX_ROWS = 48;
const encoder = new TextEncoder();
export const sizeOf = value => encoder.encode(JSON.stringify(value)).length;
// p- files are studio.10 manual packs. New writes use disjoint w- pages.
// A full page stays in place. The next two hash bits select a child page.
const isWritePage = key => /^w-[0-3]{1,12}$/.test(key);
export const isPage = key => /^p-[a-f0-9]{1,8}$/.test(key) || isWritePage(key);
const lane = key => parseInt(key.slice(-64, -58), 16).toString(4).padStart(12, '0');
export const fitsPage = entry => sizeOf([entry.key, entry.value]) < MAX_BYTES / 2;
const hash = key => key.slice(-64);
const eligible = (namespace, key) => namespace === DATA ? /^r-[a-f0-9]{64}$/.test(key)
  : namespace === EXPIRY && /^\d{16}-r-[a-f0-9]{64}$/.test(key);
const invalid = () => { throw new Error('整理文件校验失败，已停止。请检查同步状态和备份。'); };
const address = ({ namespace, table }, key) => ({ namespace, table, key });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tableId = o => o.namespace + '/' + o.table;
const pageFor = (prefixes, key) => {
  for (let n = 1; n <= 8; n++) {
    const name = 'p-' + hash(key).slice(0, n);
    if (prefixes.has(name)) return name;
  }
};
export function entriesOf(o, value) {
  if (!isPage(o.key)) return [[o.key, value]];
  if (value?.format !== FORMAT || value.table !== o.table || value.namespace !== o.namespace
    || value.key !== o.key || !Array.isArray(value.rows) || !value.rows.length || value.rows.length > MAX_ROWS) invalid();
  const keys = new Set();
  for (const pair of value.rows) {
    if (!Array.isArray(pair) || pair.length !== 2 || !eligible(o.namespace, pair[0])
      || !(isWritePage(o.key) ? lane(pair[0]) : hash(pair[0])).startsWith(o.key.slice(2)) || keys.has(pair[0])) invalid();
    keys.add(pair[0]);
  }
  return value.rows;
}
export async function physical(native, o) {
  const result = await native.tryGetJson(o);
  if (result?.found !== true) invalid();
  return result.value;
}
export function layout(keys) {
  if (!Array.isArray(keys) || new Set(keys).size !== keys.length) invalid();
  const names = new Set(keys.filter(isPage));
  for (const name of names) if (!isWritePage(name)) {
    for (let i = 3; i < name.length; i++) if (names.has(name.slice(0, i))) invalid();
  }
  return names;
}

// Only page names survive a request. A read in flight can be shared by a
// batch, but never cache payloads across mutations, restarts or sync.
const adapters = new WeakMap();
export function pagedStore(native) {
  if (adapters.has(native)) return adapters.get(native);
  const tables = new Map(), pending = new Map(), edits = new Map();
  let awaitingRestore = false;
  function remember(o, keys) {
    const names = layout(keys);
    if (names.size) names.loose = new Set(keys.filter(key => !isPage(key)));
    // After a local reset a mirror pull can recreate packed pages outside JS.
    // Don't let an intervening empty listing hide those pages until reload.
    if (awaitingRestore && !keys.length) {
      tables.delete(tableId(o));
      return names;
    }
    if (tables.size >= 48) tables.delete(tables.keys().next().value);
    tables.set(tableId(o), names);
    return names;
  }
  async function directory(o) {
    const id = tableId(o);
    let names = tables.get(id);
    if (!names) {
      let request = pending.get(id);
      if (!request) {
        request = native.listTables({ namespace: o.namespace }).then(async present => {
          if (!Array.isArray(present)) invalid();
          // A new chat cannot have packed rows. Do not enumerate its growing
          // key set while seeding an import or rebuilding a branch.
          return remember(o, present.includes(o.table)
            ? await native.listKeys({ namespace: o.namespace, table: o.table }) : []);
        })
          .finally(() => pending.delete(id));
        pending.set(id, request);
      }
      names = await request;
    }
    return names;
  }

  // Bounded derived membership only. Native values are reread under the
  // namespace lock. Never cache missing entries after a failed write.
  function rememberPage(o, value, measuredBytes) {
    const names = tables.get(tableId(o));
    if (!names) return;
    const members = names.members ??= new Map();
    if (members.size >= 512) members.delete(members.keys().next().value);
    const keys = new Set(value.rows.map(([key]) => key));
    // Only a size already measured by insert is a hint. Reads, edits, resets
    // and eviction discard it. Never serialize a page to populate this hint.
    if (measuredBytes != null) keys.freeBytes = MAX_BYTES - measuredBytes;
    members.set(o.key, keys);
  }
  async function route(o, readWindow, meter) {
    if (!eligible(o.namespace, o.key)) return;
    const names = await directory(o);
    if (!names.size) return;
    const candidates = [], legacy = pageFor(names, o.key), path = lane(o.key);
    if (legacy) candidates.push(legacy);
    for (let i = 1; i <= path.length; i++) {
      const name = 'w-' + path.slice(0, i);
      if (names.has(name)) candidates.push(name);
    }
    let found;
    for (const name of candidates) {
      const cached = names.members?.get(name);
      if (cached && !cached.has(o.key)) continue;
      // The caller owns this map only while the eight-read lock is held.
      if (readWindow && !readWindow.has(name)) readWindow.set(name, page(address(o, name), meter));
      const value = await (readWindow?.get(name) ?? page(address(o, name), meter));
      const entry = value.rows.find(([key]) => key === o.key);
      if (!entry) continue;
      if (found) invalid();
      found = { name, entry };
    }
    return found;
  }
  async function page(o, meter) {
    const id = tableId(o) + '/' + o.key;
    if (!pending.has(id)) meter?.issue(o.key);
    if (!pending.has(id)) pending.set(id, physical(native, o).then(value => {
      meter?.returned(value);
      entriesOf(o, value);
      rememberPage(o, value);
      return value;
    }).finally(() => pending.delete(id)));
    return pending.get(id);
  }
  const mutate = async (o, remove) => {
    const key = (await route(o))?.name;
    if (!key) return remove ? native.deleteJson(o) : native.setJson(o);
    const target = address(o, key), id = tableId(o) + '/' + key;
    // Batch PUT workers can target the same file within the namespace lock.
    const change = (edits.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const value = await page(target);
      const at = value.rows.findIndex(([k]) => k === o.key);
      if (at < 0) return remove ? native.deleteJson(o) : native.setJson(o);
      const loose = await native.tryGetJson(address(o, o.key));
      if (loose?.found === true) {
        if (!same(loose.value, value.rows[at][1])) invalid();
        await native.deleteJson(address(o, o.key));
      } else if (loose?.found !== false) invalid();
      const rows = value.rows.slice();
      if (remove) rows.splice(at, 1);
      else rows[at] = [o.key, o.value];
      if (rows.length) {
        const next = { ...value, rows };
        await native.setJson({ ...target, value: next });
        rememberPage(target, next);
        return;
      }
      await native.deleteJson(target);
      tables.get(tableId(o))?.delete(key);
      tables.get(tableId(o))?.members?.delete(key);
    });
    edits.set(id, change);
    try { return await change; } finally { if (edits.get(id) === change) edits.delete(id); }
  };
  // Called only after revision/absence checks, while the caller holds the QQJ
  // namespace lock. One PUT batch publishes each touched page once. No loose
  // files or manual packs are migrated, and no second index must commit.
  async function insert(entries, check, single = null) {
    const failures = new Map();
    if (!entries.length) return failures;
    const names = await directory(entries[0]);
    const cost = single && entries.length === 1 ? sizeOf([entries[0].key, entries[0].value]) + 1 : null;
    const publish = async item => {
      single?.mark('beforeNativePut');
      check();
      single?.mark('nativePutStart');
      await native.setJson(item);
      single?.mark('nativePutEnd');
    };
    async function append(items, depth) {
      if (depth > 12) {
        for (const item of items) {
          check();
          try { await publish(item); } catch (err) { failures.set(item.key, err); }
        }
        return;
      }
      const target = address(items[0], 'w-' + lane(items[0].key).slice(0, depth));
      const accepted = [], rest = [];
      try {
        check();
        const cached = names.members?.get(target.key);
        if (cached?.size === MAX_ROWS || (cost !== null && cached?.freeBytes < cost)) {
          single?.mark('fullPageSkip');
          return descend(items, depth + 1);
        }
        // A single request can reuse the page it just validated under this
        // same exclusive lock. No page payload survives unlocking.
        const checked = single?.readWindow.get(target.key);
        single?.mark(checked ? 'pageReuse' : 'pageProbe');
        const prior = checked ? { found: true, value: await checked } : await native.tryGetJson(target);
        if (prior?.found !== names.has(target.key)) invalid();
        const rows = prior.found ? entriesOf(target, prior.value).slice() : [];
        const value = { format: FORMAT, ...target, rows };
        let bytes = sizeOf(value);
        for (const item of items) {
          if (rows.some(([key]) => key === item.key)) invalid();
          const pair = [item.key, item.value], itemBytes = cost ?? sizeOf(pair) + 1;
          if (rows.length === MAX_ROWS || bytes + itemBytes > MAX_BYTES) { rest.push(item); continue; }
          rows.push(pair);
          bytes += itemBytes;
          accepted.push(item);
        }
        if (accepted.length) {
          await publish({ ...target, value });
          names.add(target.key);
          rememberPage(target, value, bytes);
        } else if (prior.found) rememberPage(target, prior.value, bytes);
      } catch (cause) {
        tables.delete(tableId(target));
        for (const item of items) failures.set(item.key, cause);
        return;
      }
      if (rest.length) await descend(rest, depth + 1);
    }
    function group(items, depth) {
      const result = new Map();
      for (const item of items) {
        const digit = lane(item.key)[depth - 1];
        if (!result.has(digit)) result.set(digit, []);
        result.get(digit).push(item);
      }
      return result;
    }
    async function descend(items, depth) {
      const groups = group(items, depth);
      for (const group of groups.values()) await append(group, depth);
    }
    const lanes = group(entries, 1);
    const settled = await Promise.allSettled(Array.from(lanes.values(), items => append(items, 1)));
    const failed = settled.find(item => item.status === 'rejected');
    if (failed) throw failed.reason;
    check();
    return failures;
  }
  // Hint only. Do not read or retain page payloads here. Routing and conflict
  // checks still run inside each lock, even if these hints are out of date.
  function groupReadWindow(namespace, table, keys, order) {
    const names = tables.get(tableId({ namespace, table }));
    if (!names?.members?.size || order.length <= 8) return;
    const groups = new Map(), spare = [];
    for (const index of order) {
      const key = keys[index], path = lane(key);
      let name = pageFor(names, key);
      if (!name || !names.members.get(name)?.has(key)) {
        name = null;
        for (let length = 1; length <= path.length; length++) {
          const candidate = 'w-' + path.slice(0, length);
          if (names.members.get(candidate)?.has(key)) { name = candidate; break; }
        }
      }
      if (!name) { spare.push(index); continue; }
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(index);
    }
    if (!groups.size) return;
    const windows = [];
    for (const group of [...groups.values()].sort((a, b) => b.length - a.length)) {
      while (group.length >= 8) windows.push(group.splice(0, 8));
      if (!group.length) continue;
      const available = windows.find(window => window.length + group.length <= 8);
      if (available) available.push(...group);
      else windows.push(group);
    }
    for (const window of windows) window.push(...spare.splice(0, 8 - window.length));
    order.splice(0, order.length, ...windows.flat(), ...spare);
  }
  const adapter = {
    groupReadWindow,
    insert,
    // Non-chat operations never need to enumerate record files. Expiry
    // pointers are shared across collections and still use their packed view.
    direct: {
      get versionOwner() { return adapter; },
      tryGetJson: o => native.tryGetJson(o),
      setJson: o => o.namespace === EXPIRY ? mutate(o, false) : native.setJson(o),
      deleteJson: o => native.deleteJson(o),
    },
    async physicalKeys(o) {
      const keys = await native.listKeys(o);
      remember(o, keys);
      return keys;
    },
    async physicalEntries(o) {
      const entries = entriesOf(o, await physical(native, o));
      if (isPage(o.key)) {
        for (const [key, value] of entries) await checkCollision(o, key, value);
      }
      return entries;
    },
    listTables: o => native.listTables(o),
    async listKeys(o) {
      const keys = await native.listKeys(o), names = remember(o, keys);
      if (!names.size) return keys;
      const result = new Set(keys.filter(k => !names.has(k)));
      for (const name of names) {
        for (const [key] of (await page(address(o, name))).rows) result.add(key);
      }
      return [...result];
    },
    async tryGetJson(o, readWindow, meter) {
      const match = await route(o, readWindow, meter);
      if (match) {
        await checkCollision(o, o.key, match.entry[1]);
        return { found: true, value: match.entry[1] };
      }
      if (!meter) return native.tryGetJson(o);
      meter.issue();
      const result = await native.tryGetJson(o);
      meter.returned(result?.value);
      return result;
    },
    setJson: o => mutate(o, false),
    deleteJson: o => mutate(o, true),
    invalidate({ afterReset = false } = {}) {
      tables.clear();
      if (afterReset) awaitingRestore = true;
    },
  };
  async function checkCollision(o, key, value) {
    const loose = tables.get(tableId(o))?.loose;
    if (!loose?.has(key)) return;
    const other = await native.tryGetJson(address(o, key));
    if (other?.found === false) loose.delete(key);
    else if (other?.found !== true || !same(other.value, value)) invalid();
  }
  adapters.set(native, adapter);
  return adapter;
}

// A sync may bring back a loose key already present in a page. Only read
// pages with a matching prefix. Never use the cached directory for deletion.
export async function duplicateCandidates(native, target, keys, rootKey, read, yieldTurn) {
  const names = layout(keys);
  const candidates = new Map();
  if (!names.size) return candidates;
  const loose = new Set(), pages = new Set();
  let examined = 0;
  for (const key of keys) {
    if (++examined % 1024 === 0) await yieldTurn();
    if (key === rootKey || !eligible(target.namespace, key)) continue;
    loose.add(key);
    const legacy = pageFor(names, key);
    if (legacy) pages.add(legacy);
    const path = lane(key);
    for (let i = 1; i <= path.length; i++) {
      const name = 'w-' + path.slice(0, i);
      if (names.has(name)) pages.add(name);
    }
  }
  let processed = 0;
  for (const name of pages) {
    const o = address(target, name);
    const rows = entriesOf(o, await read(() => physical(native, o)));
    for (const [key] of rows) {
      if (loose.has(key)) candidates.set(key, candidates.has(key) ? null : name);
    }
    if (++processed % 16 === 0) await yieldTurn();
  }
  return candidates;
}

// Partition by hash prefix, never split an existing page. Loose records may
// coexist with a page after cancellation. A retry reconciles identical copies.
export async function compactTable({ native, target, keys, check, accept, progress, parallelRead = false }) {
  const names = layout(keys), groups = new Map();
  for (const key of keys) {
    if (!eligible(target.namespace, key)) continue;
    const name = pageFor(names, key) ?? 'p-' + hash(key)[0];
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(key);
  }
  let removed = 0, yieldedAt = parallelRead ? performance.now() : 0;
  async function pack(name, ids) {
    check();
    const o = address(target, name);
    const split = async () => {
      if (name.length >= 10) return;
      const children = new Map();
      for (const key of ids) {
        const child = name + hash(key)[name.length - 2];
        if (!children.has(child)) children.set(child, []);
        children.get(child).push(key);
      }
      for (const [child, keys] of children) await pack(child, keys);
    };
    const exists = names.has(name);
    if (!exists && (ids.length > MAX_ROWS || [...names].some(k => k.startsWith(name)))) return split();
    if (!exists && ids.length < 2) return;
    const old = exists ? entriesOf(o, await physical(native, o)) : [];
    const rows = new Map(old), copies = [];
    let bytes = sizeOf(old) + 256;
    let window;
    for (const [index, key] of ids.entries()) {
      check();
      if (parallelRead && index % 4 === 0) {
        window = await Promise.allSettled(ids.slice(index, index + 4).map(id => physical(native, address(o, id))));
        check();
        const failed = window.find(item => item.status === 'rejected');
        if (failed) throw failed.reason;
      }
      const value = parallelRead ? window[index % 4].value : await physical(native, address(o, key));
      if (!await accept(key, value)) continue;
      if (rows.has(key)) {
        if (!same(rows.get(key), value)) invalid();
      } else {
        const cost = sizeOf([key, value]) + 1;
        if (cost > MAX_BYTES / 2) continue;
        if (bytes + cost > MAX_BYTES || rows.size >= MAX_ROWS) {
          if (!exists) return split();
          continue;
        }
        bytes += cost;
        rows.set(key, value);
      }
      copies.push(key);
    }
    if (!copies.length || (!exists && copies.length < 2)) return;
    check();
    const value = { format: FORMAT, ...o, rows: [...rows] };
    if (rows.size !== old.length) {
      await native.setJson({ ...o, value });
      pagedStore(native).invalidate();
    }
    const verified = entriesOf(o, await physical(native, o));
    if (!same(verified, value.rows)) invalid();
    for (const key of copies) {
      check();
      const single = address(o, key);
      if (!same(await physical(native, single), rows.get(key))) invalid();
      check();
      await native.deleteJson(single);
      removed++;
      progress();
    }
    if (!exists) removed--;
    if (!parallelRead || performance.now() - yieldedAt >= 8) {
      if (parallelRead && typeof globalThis.scheduler?.yield === 'function') await globalThis.scheduler.yield();
      else await new Promise(resolve => setTimeout(resolve, 0));
      if (parallelRead) yieldedAt = performance.now();
    }
  }
  for (const [name, ids] of groups) await pack(name, ids);
  return removed;
}
