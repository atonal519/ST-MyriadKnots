// E. Uncompressed per-chat run pages. Directory entries are derived from
// native files, shared with the fork batches. Nothing is moved from old pages.
import {DATA, sizeOf} from '../../src/tt-pages.js';
import {packableChatSlot} from '../../src/tt-maintenance.js';
import {sha256, isUuid} from '../../src/identity.js';

export const RUN_BYTES = 32 * 1024, RUN_ROWS = 16;
export const WIDE_RUN_BYTES = 64 * 1024;
export const runPage = key => /^u-[0-9a-f]{32}$/.test(key);
const format = 'lab-run-page-v7';
const ensure = ok => { if (!ok) throw Error('Invalid run page or budget exceeded'); };
const shape = ({table,key},rows) => ({format,table,key,rows});
const tails = new WeakMap();

function runSlot(value) {
  if (value?.format !== 'qqj-tt-json-v2' || !value.serialized.includes('"recordType":"run"')) return;
  const slot = JSON.parse(value.serialized);
  const data = slot.current?.data ?? slot.trash?.[0]?.envelope?.data;
  if (data?.recordType === 'run' && isUuid(data.id) && packableChatSlot(slot)) return slot;
}
async function checkOwner(loc, key, slot, tables = new Map()) {
  ensure(slot && loc.namespace === DATA && slot.format === 'qqj-tt-record-v1');
  const owner = JSON.stringify([slot.namespace,slot.collection]);
  if (!tables.has(owner)) tables.set(owner,sha256(owner));
  const [table,id] = await Promise.all([tables.get(owner),sha256(slot.recordId)]);
  ensure(loc.table === 'r-' + table && key === 'r-' + id);
}
export function runValue(loc, rows, cap) {
  const value = shape(loc,rows);
  ensure(rows.length && rows.length <= RUN_ROWS && sizeOf(value) <= cap);
  return value;
}
export async function readRuns(loc, value, cap, index = null) {
  ensure(value?.format === format && value.table === loc.table && value.key === loc.key &&
    Array.isArray(value.rows) && value.rows.length && value.rows.length <= RUN_ROWS && sizeOf(value) <= cap);
  const seen = new Set(), tables = new Map();
  for (const pair of value.rows) {
    ensure(Array.isArray(pair) && pair.length === 2);
    const [key] = pair;
    ensure(!seen.has(key));
    seen.add(key);
    if (index) ensure(index.get(key) === loc.key);
  }
  if (!index) await Promise.all(value.rows.map(([key,v]) => checkOwner(loc,key,runSlot(v),tables)));
  return value.rows;
}

// Reserve room for the collecting run to add its completed floor IDs.
// A larger run starts as a standalone slot, never in a mixed page.
export async function appendRuns(entries, index, guard, native, save, cap) {
  const failures = new Map();
  for (const item of entries) {
    const {namespace,table,key,value} = item;
    const slot = runSlot(value);
    await checkOwner(item,key,slot);
    ensure(slot.current?.revision === 1 && !slot.trash.length && !index.has(key));
    const pair = [key,value], reserve = slot.current.data.phase === 'completed' ? 0 : Math.ceil(sizeOf(pair)/2);
    const fresh = {namespace,table,key:'u-' + key.slice(2,34)};
    const fits = (loc,rows) => rows.length <= RUN_ROWS && sizeOf(shape(loc,rows)) + reserve <= cap;
    guard();
    if (!fits(fresh,[pair])) {
      try { await native.setJson(item); } catch (err) { failures.set(key,err); }
      continue;
    }
    let loc = tails.get(index), rows;
    if (loc) {
      const prior = await native.tryGetJson(loc);
      ensure(prior.found);
      rows = await readRuns(loc,prior.value,cap,index);
      rows.push(pair);
      if (!fits(loc,rows)) loc = null;
    }
    if (!loc) {
      loc = fresh;
      ensure((await native.tryGetJson(loc)).found === false);
      rows = [pair];
    }
    guard();
    await save(loc,rows);
    index.set(key,loc.key);
    tails.set(index,loc);
  }
  return failures;
}
export function forgetTail(index,loc) {
  if (tails.get(index)?.key === loc.key) tails.delete(index);
}
export function resumeTail(index,loc,rows) {
  if (rows.length < RUN_ROWS) tails.set(index,loc);
}
export const verifyRun = o => checkOwner(o,o.key,runSlot(o.value));
export function isolateRuns(store, capturingOnly=false, firstRetry=false) {
  return {...store, async insert(entries,guard) {
    const runs = [], rest = [];
    for (const item of entries) {
      const slot = item.namespace === DATA && runSlot(item.value);
      // The incremental path opens in capturing. A completed fork, edit
      // or extraction run is published once and can stay on the D path.
      const data = slot?.current?.data;
      const retry = firstRetry && data?.phase === 'retryableError' && ['initialize','incremental'].includes(data.mode);
      (slot && (!capturingOnly || data?.phase === 'capturing' || retry) ? runs : rest).push(item);
    }
    if (!runs.length) return store.insert(entries,guard);
    const failed = await store.insertRuns(runs,guard);
    if (rest.length) for (const [key,err] of await store.insert(rest,guard)) failed.set(key,err);
    return failed;
  }};
}
