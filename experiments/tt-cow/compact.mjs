// Build a separate image. Shared mode replaces complete reference pages only.
// Independent mode preserves hot records and verifies the entire cold graph.
import { sha256 } from '../../src/identity.js';
import { NAMESPACE } from '../../src/constants.js';
import { DATA, entriesOf } from '../../src/tt-pages.js';
import { REF, packable } from './adapter.mjs';
import { batchPages } from './batches.mjs';
import { device, graph } from './fixture.mjs';

export async function prepareImage(original, raw, mode = true) {
  const split = mode === 'split', local = split || mode === 'local';
  const id = raw.chatMetadata.qianqianjie.chatId;
  const table = 'r-' + await sha256(JSON.stringify([NAMESPACE, 'chat-' + id]));
  const source = device(mode, structuredClone(original));
  await source.client.health();
  const pages = local ? 0 : await source.lab.prepare(id, true);
  const files = new Map(), eligible = [];
  for (const [path, value] of source.files) {
    const [namespace, t, key] = path.split('/');
    if (namespace === DATA && table === t && /^w-[0-3]+$/.test(key)) {
      const pairs = entriesOf({ namespace, table, key }, value);
      if (local) {
        const retained = [], moved = [];
        for (const pair of pairs) {
          const [key,value] = pair;
          if (packable({namespace,table,key,value}, 'chat-' + id, split)) {
            if (key !== 'r-' + await sha256(JSON.parse(value.serialized).recordId)) throw Error('Wrong address');
            moved.push(pair);
          } else retained.push(pair);
        }
        if (moved.length) eligible.push(moved);
        if (retained.length) files.set(path, { ...value, rows:retained });
        continue;
      }
      if (pairs.every(([,ref]) => ref.format === REF)) {
        eligible.push(pairs);
        continue;
      }
    }
    files.set(path, value);
  }
  const target = device(mode, files);
  const writer = batchPages(target.native, {}), scope = {};
  let batch = [];
  const flush = async () => {
    await writer.publish(batch, () => {}, scope);
    batch = [];
  };
  // Offline only. Sort by type and stable logical address. Later writes never repartition the image.
  if (local) {
    const ordered = eligible.flat().map(pair => [JSON.parse(pair[1].serialized).current.data.recordType, pair]);
    ordered.sort(([a,x],[b,y]) => a.localeCompare(b) || x[0].localeCompare(y[0]));
    eligible.length=0;
    let last;
    for (const [kind,pair] of ordered) {
      if (!eligible.length || (split && last!==kind)) eligible.push([]);
      eligible.at(-1).push(pair);
      last=kind;
    }
  }
  for (const rows of eligible) {
    for (const [key,value] of rows) {
      if (files.has([DATA,table,key].join('/'))) throw Error('Loose record collision');
      batch.push({ namespace:DATA, table, key, value });
      if (batch.length === 64) await flush();
    }
    if (split) {
      if (batch.length) await flush();
      await writer.seal(scope);
    }
  }
  if (batch.length) await flush();
  await writer.seal(scope);
  const before = await graph(device(false, structuredClone(original)), raw);
  const after = await graph(target.cold(), raw);
  if (before.status !== 'ready' || JSON.stringify(before) !== JSON.stringify(after))
    throw Error('Source graph changed during preparation');
  return { files, pages, packed:eligible.length };
}
