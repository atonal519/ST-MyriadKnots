// Offline repair on a private copy. Neither the caller's map nor the peer is
// mutated. Do not publish a partial result if any reference fails validation.
import { sha256 } from '../../src/identity.js';
import { DATA, isPage, entriesOf } from '../../src/tt-pages.js';
import { BLOCKS, REF } from './adapter.mjs';
import { unpackPage } from './codec.mjs';

export async function repairBlocks(files, donors = []) {
  const staged = new Map(files);
  const needed = new Set(), recovered = [];
  for (const [path, value] of files) {
    const [namespace, table, key] = path.split('/');
    if (namespace !== DATA) continue;
    const loc = { namespace, table, key };
    const rows = key.startsWith('g-') ? await unpackPage(loc, value)
      : isPage(key) ? entriesOf(loc, value) : [[key, value]];
    for (const [, ref] of rows) {
      if (![REF, 'qqj-cow-ref-v2'].includes(ref?.format)) continue;
      if (!/^[0-9a-f]{64}$/.test(ref.block)) throw Error('Invalid block address');
      needed.add(ref.block);
    }
  }
  const missing = [];
  for (const hash of needed) {
    const path = BLOCKS + '/immutable/b-' + hash;
    let found = false;
    for (const source of [files, ...donors]) {
      const text = source.get(path);
      if (typeof text !== 'string' || await sha256(text) !== hash) continue;
      if (source !== files) {
        staged.set(path, text);
        recovered.push(path);
      }
      found = true;
      break;
    }
    if (!found) missing.push(path);
  }
  if (missing.length) throw Object.assign(Error('No verified copy of required history'), { missing });
  return { files: staged, recovered };
}
