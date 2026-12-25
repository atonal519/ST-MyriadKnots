// F. Only a sealed checkpoint created under a new logical key can bypass
// the original pre-compression threshold. Keep .25's hash lanes and row count.
import {DATA, fitsPage, sizeOf, pagedStore} from '../../src/tt-pages.js';
import {packableChatSlot} from '../../src/tt-maintenance.js';
import {isUuid, sha256} from '../../src/identity.js';

export const PAGE_BYTES = 192 * 1024;
export const ROW_PLAIN = 2 * 1024 * 1024, PAGE_PLAIN = 8 * 1024 * 1024;
export const encodedPage = key => /^w-[0-3]{1,12}$/.test(key);
const checkpoint = v => v?.format === 'lab-checkpoint-v5';
// Point reads have no physical key at the codec layer. Track the actual
// in-memory objects, so deleting a length field cannot lift a page limit.
const paged = new WeakSet();
class FullPage extends Error {}

// Old .25 mixed-page headers came from <96 KiB slots. Budget them
// conservatively, and still enforce the actual stream limit on enumeration.
export function checkPage(value) {
  if (sizeOf(value) > PAGE_BYTES) throw new FullPage('Physical page overflow');
  let total = 0;
  for (const [,v] of value.rows) if (checkpoint(v)) {
    const n = v.inflated ?? 128 * 1024;
    if (!Number.isSafeInteger(n) || n < 1 || n > ROW_PLAIN || (total += n) > PAGE_PLAIN)
      throw new FullPage('Checkpoint expansion overflow');
  }
}
export function checkedPages(native) {
  // Intercept the final physical replacement, including ordinary edits and
  // soft deletion. Never retry as a loose copy after an ambiguous I/O error.
  return pagedStore({...native, async tryGetJson(loc) {
    const entry = await native.tryGetJson(loc);
    if (loc.namespace === DATA && encodedPage(loc.key) && entry.found) {
      const rows = entry.value.rows;
      if (rows.some(([,v])=>v?.inflated!==undefined)) checkPage(entry.value);
      for (const [,v] of rows) if (checkpoint(v)) paged.add(v);
    }
    return entry;
  }, async setJson(item) {
    if (item.namespace === DATA && encodedPage(item.key)) checkPage(item.value);
    return native.setJson(item);
  }});
}
// A mixed page close to the expansion limit can also reject an ordinary
// fresh insert. Only known pre-write failures can be retried as loose files.
export async function insertFresh(base, entries, guard) {
  const failures = await base.insert(entries,guard);
  if (!failures.size) return failures;
  for (const entry of entries) {
    if (!(failures.get(entry.key) instanceof FullPage)) continue;
    guard();
    try {
      await base.setJson(entry);
      failures.delete(entry.key);
    } catch (err) { failures.set(entry.key,err); }
  }
  return failures;
}
export async function afterEncoding(base, original, encoded, info) {
  if (!checkpoint(encoded.value) || !info.inflated) return base.setJson(encoded);
  const {table,key} = original;
  const marked = {...encoded,value:{...encoded.value,inflated:info.inflated}};
  const slot = info.slot, data = slot.current.data;
  if (slot.current.revision !== 1 || slot.trash.length || !data.sealedAt || data.recordStatus !== 'active'
      || !isUuid(data.id) || !packableChatSlot(slot) || fitsPage(original)) {
    // An update cannot move an existing key, even after restore.
    return base.setJson(marked);
  }
  if (table !== 'r-' + await sha256(JSON.stringify([slot.namespace,slot.collection]))
      || key !== 'r-' + await sha256(slot.recordId)) throw Error('Checkpoint owner mismatch');
  if (info.inflated > ROW_PLAIN || !fitsPage(marked)) return base.setJson(encoded);
  // Restoring an archived first generation also produces revision 1.
  // Rewrite its current location, never insert a second copy.
  const existing = await base.tryGetJson(original);
  if (existing.found === true) return base.setJson(marked);
  if (existing.found !== false) throw Error('Unknown checkpoint location');
  // Reuse the actual page writer. It includes the wrapper, pair, escaping
  // and separators. A pre-write refusal is the only safe loose fallback.
  const failed = await insertFresh(base,[marked], () => {});
  const error = failed.get(key);
  if (error) throw error;
}
export const admission = {afterEncoding, insertFresh, rowLimit:ROW_PLAIN, pageLimit:PAGE_PLAIN, encodedPage,
  inPage:v=>paged.has(v)};
