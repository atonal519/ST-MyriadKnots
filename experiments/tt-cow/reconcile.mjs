// Pre-transport simulation. Requires two complete, quiescent TT snapshots
// and their last common baseline. Do not run after a destructive mirror.
import { isUuid, sha256 } from '../../src/identity.js';
import { NAMESPACE } from '../../src/constants.js';
import { DATA } from '../../src/tt-pages.js';
import { snapshot } from './sync.mjs';
import { BLOCKS } from './adapter.mjs';
import { repairBlocks } from './recover.mjs';
import { context, device, graph, transfer } from './fixture.mjs';

const requireOk = (ok, error) => { if (!ok) throw Error(error); };
const table = async id => DATA + '/r-' + await sha256(JSON.stringify([NAMESPACE, 'chat-' + id]));
const addr = raw => raw.chatMetadata.qianqianjie.chatId;
const cloneChat = raw => ({ ...context(addr(raw), raw.chatId, structuredClone(raw.chat)),
  chatMetadata: structuredClone(raw.chatMetadata) });

// Compare actual bytes. File size, mtime and a shared root revision are
// insufficient when both devices wrote the same page offline.
async function capture(world) {
  const files = structuredClone(world.files), byId = new Map(), byTable = new Map();
  const extras = new Map(), blocks = new Map();
  for (const raw of world.chats.map(cloneChat)) {
    const id = addr(raw);
    requireOk(isUuid(id) && !byId.has(id) && raw.chatMetadata.qianqianjie.file.hostChatId === raw.chatId,
      'Ambiguous chat identity');
    const item = { raw, records: new Map() };
    byId.set(id, item);
    byTable.set(await table(id), item);
  }
  for (const [key, value] of files) {
    if (key.startsWith(BLOCKS + '/')) blocks.set(key, value);
    else {
      const item = byTable.get(key.slice(0, key.lastIndexOf('/')));
      (item?.records ?? extras).set(key, value);
    }
  }
  for (const item of byId.values()) {
    const { chatId, chatMetadata, chat } = item.raw;
    item.hash = await sha256(JSON.stringify([chatId, chatMetadata, chat, [...item.records].sort(byPath)]));
  }
  const token = await sha256(JSON.stringify([[...byId].map(([id,v]) => [id,v.hash]).sort(byPath),
    [...extras].sort(byPath), [...blocks].sort(byPath)]));
  return { files, byId, extras, blocks, token };
}
// Bound temporary serialization to one physical file at a time.
export async function imageId(image) {
  const ids = [];
  for (const [path,file] of image) ids.push([path, await sha256(file.value)]);
  return sha256(JSON.stringify(ids.sort(byPath)));
}
const byPath = ([a],[b]) => a < b ? -1 : a > b ? 1 : 0;
async function inspect(base, pc, phone) {
  const worlds = await Promise.all([base, pc, phone].map(capture));
  const token = await sha256(JSON.stringify(worlds.map(w => w.token)));
  const ids = new Set(worlds.flatMap(w => [...w.byId.keys()]));
  const names = new Map(), selected = new Map(), conflicts = [];
  for (const id of ids) {
    const [prior, a, b] = worlds.map(w => w.byId.get(id));
    if (prior && (!a || !b)) throw Error('Deletion requires separate review');
    for (const item of [a,b].filter(Boolean)) {
      const name = item.raw.chatId.normalize().toLowerCase();
      requireOk(!names.has(name) || names.get(name) === id, 'Host filename collision');
      names.set(name, id);
    }
    if (!b || a?.hash === b.hash || prior?.hash === b.hash) selected.set(id, a);
    else if (!a || a.hash === prior?.hash) selected.set(id,b);
    else conflicts.push(id);
  }
  return { token, worlds, selected, conflicts, names };
}

export async function preview(base, pc, phone) {
  const { token, conflicts } = await inspect(base, pc, phone);
  return { token, conflicts };
}

async function read(dev, raw) {
  const g = await graph(dev, raw);
  requireOk(g.status === 'ready' && g.root.chatId === addr(raw), 'Incomplete sync candidate');
  return g;
}

export async function recover(world, donorFiles) {
  const chats = world.chats.map(cloneChat);
  const { files, recovered } = await repairBlocks(structuredClone(world.files), donorFiles);
  const cold = device(true, files);
  for (const raw of chats) await read(cold, raw);
  return { files, chats, recovered };
}

// No last-writer-wins for chat tables. The decision names the primary and
// allocates an unused identity for an independent copy of the other version.
export async function reconcile(base, pc, phone, review, choices = {}) {
  const { token, worlds, selected, conflicts, names } = await inspect(base, pc, phone);
  requireOk(review?.token === token, 'Stale review');
  const forks = [], files = new Map(), chats = [], backups = [];
  for (const id of conflicts) {
    const choice = choices[id];
    requireOk(['pc','phone'].includes(choice?.primary), 'Review required');
    const { newId, name } = choice;
    requireOk(isUuid(newId) && typeof name === 'string' && /^[\p{L}\p{N}_-]{1,96}$/u.test(name),
      'Invalid conflict identity');
    const label = name.normalize().toLowerCase(), prefix = await table(newId) + '/';
    requireOk(!names.has(label) && !forks.some(f => f.newId === newId)
      && !worlds.some(w => w.byId.has(newId) || [...w.files.keys()].some(k => k.startsWith(prefix))),
      'Conflict destination occupied');
    names.set(label, newId);
    const [main, alt] = choice.primary === 'pc' ? [1,2] : [2,1];
    selected.set(id, worlds[main].byId.get(id));
    forks.push({ newId, name, alt, id });
  }
  // Never combine disjoint writes to global plugin state without a policy.
  const [prior, left, right] = worlds.map(w => JSON.stringify([...w.extras].sort(byPath)));
  requireOk(left === right || left === prior || right === prior, 'Global conflict requires review');
  for (const [key,v] of worlds[left === prior ? 2 : 1].extras) files.set(key,v);
  for (const { raw, records } of selected.values()) {
    chats.push(raw);
    for (const [k,v] of records) {
      requireOk(!files.has(k), 'Overlapping table');
      files.set(k,v);
    }
  }
  // Keep both pools, including orphan blocks. Never trust a donor by path alone.
  const pool = new Set(worlds.slice(1).flatMap(w => [...w.blocks.keys()]));
  for (const key of pool) {
    const hash = key.slice((BLOCKS + '/immutable/b-').length);
    for (const w of [worlds[1], worlds[2], worlds[0]]) {
      const text = w.blocks.get(key);
      if (typeof text === 'string' && await sha256(text) === hash) { files.set(key,text); break; }
    }
    requireOk(files.has(key), 'No verified copy of pool block');
  }
  const donors = worlds.map(w => w.files);
  const staged = await recover({ files, chats }, donors);
  const target = device(true, staged.files);
  for (const { newId, name, alt, id } of forks) {
    const other = worlds[alt], original = other.byId.get(id).raw;
    const source = device(true, (await repairBlocks(other.files, donors)).files);
    const before = await read(source, original);
    const archive = await (await transfer(source, original)).exportCurrent();
    const restored = context(crypto.randomUUID(), name, structuredClone(original.chat));
    const importer = await transfer(target, restored, newId);
    await importer.importPreview(await importer.preview(archive.text));
    const after = await read(target.cold(), restored);
    const summaries = g => JSON.stringify(g.floorMemories.map(m => m.summary));
    requireOk(addr(restored) === newId && before.floors.length === after.floors.length
      && summaries(before) === summaries(after), 'Conflict copy differs');
    staged.chats.push(restored);
    backups.push({ id, newId, archive: archive.text,
      displaced: [...other.byId.get(id).records.keys()].filter(path => !staged.files.has(path)) });
  }
  // Recheck both inputs after potentially slow exports. Only return a candidate;
  // the caller can discard it without reverting either original snapshot.
  const verified = await recover(staged, []);
  const inputs = await Promise.all(worlds.slice(1).map(w =>
    imageId(snapshot(w.files, [...w.byId.values()].map(item => item.raw)))));
  const outgoing = await imageId(snapshot(verified.files, verified.chats));
  requireOk((await inspect(base, pc, phone)).token === token, 'Changed during reconciliation');
  return { ...verified, recovered: staged.recovered, backups, inputs, outgoing };
}
