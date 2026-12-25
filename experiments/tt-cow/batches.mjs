import { packPage, unpackPage, pageKeys, rememberWritten, bundleLimit, maxStored, bundle } from './codec.mjs';
import { DATA, sizeOf, isPage, entriesOf } from '../../src/tt-pages.js';
import { runPage, readRuns, appendRuns, runValue, forgetTail, resumeTail, verifyRun, RUN_BYTES } from './runs7.mjs';

// Keep a fork's reference rows together in the same order as the V3 batch.
// No change to the ordinary TT hashed page format. The directory is derived,
// not another file which two offline clients would have to update together.
const grouped = key => runPage(key) || /^g-(?:[0-9a-f]{32}|[0-9a-f]{64})$/.test(key);
function check(ok) { if (!ok) throw new Error('Invalid lab batch'); }
export function batchPages(native, base, runBytes = RUN_BYTES) {
  const tables = new Map(), cache = new Map(), edits = new Map();
  const rowLimit = 64, byteLimit = 192 * 1024;
  const name = o => o.table + '/' + o.key;
  function remember(loc, rows) {
    if (cache.size >= 24) cache.delete(cache.keys().next().value);
    cache.set(name(loc), Promise.resolve(rows));
  }
  async function read(loc) {
    if (runPage(loc.key)) {
      const index = await directory(loc);
      const result = await native.tryGetJson(loc);
      check(result.found);
      return readRuns(loc,result.value,runBytes,index);
    }
    const id = name(loc);
    if (!cache.has(id)) {
      const operation = native.tryGetJson(loc).then(async result => {
        check(result.found);
        const rows = await unpackPage(loc, result.value);
        check(Array.isArray(rows) && rows.length && rows.length <= rowLimit * bundleLimit);
        return rows;
      });
      if (cache.size >= 24) cache.delete(cache.keys().next().value);
      cache.set(id, operation);
      operation.catch(() => cache.delete(id));
    }
    return cache.get(id);
  }
  function directory(o) {
    if (o.namespace !== DATA) return null;
    const { namespace, table } = o;
    if (!tables.has(table)) {
      if (tables.size >= 8) tables.delete(tables.keys().next().value);
      const promise = (async () => {
        const keys = await native.listKeys({ namespace, table });
        const index = new Map(), loose = new Set(keys);
        for (const key of keys.filter(grouped)) {
          const loc = { namespace, table, key };
          const result = await native.tryGetJson(loc);
          check(result.found);
          const runs = runPage(key) ? await readRuns(loc,result.value,runBytes) : null;
          if (runs) resumeTail(index,loc,runs);
          const ids = runs ? runs.map(([id]) => id) : result.value?.codec ? await pageKeys(loc, result.value)
            : (await unpackPage(loc, result.value)).map(([id]) => id);
          for (const logical of ids) {
            check(/^r-[0-9a-f]{64}$/.test(logical) && !index.has(logical) && !loose.has(logical));
            index.set(logical, key);
          }
        }
        // An older peer may send a whole packed page back after offline
        // conversion. Never choose one of two owners of a logical address.
        if (index.size) for (const key of keys.filter(isPage)) {
          const loc = { namespace, table, key };
          const result = await native.tryGetJson(loc);
          check(result.found);
          for (const [logical] of entriesOf(loc, result.value)) check(!index.has(logical));
        }
        return index;
      })();
      tables.set(table, promise);
      promise.catch(() => tables.delete(table));
    }
    return tables.get(table);
  }
  async function save(loc, rows, encoded = null) {
    try {
      if (rows.length) {
        const value = runPage(loc.key) ? runValue(loc,rows,runBytes) : encoded ?? await repack(loc, rows);
        check(sizeOf(value) <= maxStored);
        await native.setJson({ ...loc, value });
        if (runPage(loc.key)) return;
        rememberWritten(rows);
        remember(loc, rows);
      } else {
        await native.deleteJson(loc);
        cache.delete(name(loc));
      }
    } catch (error) {
      tables.delete(loc.table); cache.delete(name(loc)); throw error;
    }
  }
  // A normal edit replaces only this local reference file. Never touch the pool.
  async function repack(loc, rows) {
    const parts = [];
    let current = [], bytes = 256;
    for (const pair of rows) {
      const cost = sizeOf(pair) + 1;
      if (current.length && (current.length >= rowLimit || bytes + cost > byteLimit)) {
        parts.push(await packPage(loc, current));
        current = []; bytes = 256;
      }
      current.push(pair); bytes += cost;
    }
    parts.push(await packPage(loc, current));
    return bundle(loc, parts);
  }
  async function change(o, remove) {
    const index = await directory(o);
    const key = index?.get(o.key);
    if (!key) return remove ? base.deleteJson(o) : base.setJson(o);
    const loc = { namespace: DATA, table: o.table, key }, id = name(loc);
    const pending = (edits.get(id) ?? Promise.resolve()).then(async () => {
      const next = (await read(loc)).slice();
      const i = next.findIndex(([logical]) => logical === o.key);
      check(i >= 0);
      if (runPage(key) && !remove) await verifyRun(o);
      if (remove) next.splice(i, 1);
      else next[i] = [o.key, o.value];
      await save(loc, next);
      if (!next.length && runPage(key)) forgetTail(index,loc);
      if (remove) index.delete(o.key);
    });
    edits.set(id, pending);
    try { await pending; } finally { if (edits.get(id) === pending) edits.delete(id); }
  }
  // Only the offline builder and a private, unpublished fork have a tail.
  // Seal at most one bundle at a time, and read back before exposing its keys.
  function seal(scope) {
    const tail = scope?.tail;
    if (!tail) return;
    // Several workers can hit the same last index page during commit validation.
    // All must wait for the same verified publication, including failures.
    return tail.pending ??= sealOnce(scope,tail);
  }
  async function sealOnce(scope,tail) {
    const { loc, rows, parts, guard } = tail;
    const value = await bundle(loc, parts);
    const index = await directory(loc);
    check(!(await native.tryGetJson(loc)).found);
    guard();
    await save(loc, rows, value);
    const found = await native.tryGetJson(loc);
    check(found.found && found.value.hash === value.hash);
    await pageKeys(loc, found.value);
    guard();
    for (const [key] of rows) index.set(key,loc.key);
    scope.tail = null;
  }
  return {
    ...base, seal,
    async insertRuns(entries, guard) {
      return appendRuns(entries, await directory(entries[0]), guard, native, save, runBytes);
    },
    invalidate: options => { tables.clear(); cache.clear(); base.invalidate(options); },
    async publish(entries, guard, scope) {
      const index = await directory(entries[0]), table = entries[0].table;
      let rows = [], bytes = 256;
      async function flush() {
        guard();
        const start = () => ({
          loc: { namespace:DATA, table, key:'g-' + rows[0][0].slice(2,34) },
          parts:[], ids:new Set(), rows:[], bytes:256, guard,
        });
        let tail = scope.tail ??= start();
        check(tail.loc.table === table);
        let part = await packPage(tail.loc, rows);
        if (tail.parts.length && tail.bytes + sizeOf(part) > maxStored - 32768) {
          await seal(scope);
          tail = scope.tail = start();
          part = await packPage(tail.loc, rows);
        }
        tail.guard = guard;
        tail.parts.push(part);
        tail.bytes += sizeOf(part) + 1;
        for (const pair of rows) {
          check(!tail.ids.has(pair[0]));
          tail.ids.add(pair[0]);
          tail.rows.push(pair);
        }
        if (tail.parts.length === bundleLimit) await seal(scope);
        rows = []; bytes = 256;
      }
      for (const entry of entries) {
        check(entry.table === table && !index.has(entry.key));
        const pair = [entry.key, entry.value], size = sizeOf(pair) + 1;
        if (rows.length && (rows.length >= rowLimit || bytes + size > byteLimit)) await flush();
        rows.push(pair); bytes += size;
      }
      if (rows.length) await flush();
    },
    async tryGetJson(o, window) {
      const key = (await directory(o))?.get(o.key);
      if (!key) return base.tryGetJson(o, window);
      const row = (await read({ namespace: DATA, table: o.table, key })).find(([id]) => id === o.key);
      check(row);
      return { found: true, value: row[1] };
    },
    async listKeys(o) {
      const keys = await base.listKeys(o);
      if (o.namespace !== DATA) return keys;
      const old = keys.filter(k => !grouped(k)), all = [...old, ...(await directory(o)).keys()];
      check(new Set(all).size === all.length);
      return all;
    },
    physicalEntries: o => o.namespace === DATA && grouped(o.key) ? read(o) : base.physicalEntries(o),
    setJson: o => change(o, false),
    deleteJson: o => change(o, true),
  };
}
