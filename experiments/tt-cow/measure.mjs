import { prepareImage } from './compact.mjs';
import { device, seed, branch, graph, A, B, C, D } from './fixture.mjs';
import { measure } from './sync.mjs';
import { selectChat, inheritChat } from '../../src/solo-target.js';

export function simulateSelection(platform) {
  const values = new Map();
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgentData: { platform } } });
  globalThis.localStorage = { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) };
  globalThis.__TAURITAVERN__ = { api: { extension: { store: {} } } };
  if (!selectChat(A)) throw Error('selection');
}
const elapsed = start => Math.round((performance.now() - start) * 10) / 10;
export async function compare(count, repeat, rounds = 1, forks = 1, log = console.log, reference = null) {
  const old = device(false), raw = await seed(old, count, { repeat });
  const base = measure(old.files, [raw]);
  const baseline = reference ? reference(true, structuredClone(old.files)) : old;
  if (reference) {
    await baseline.client.health();
    await baseline.lab.prepare(A);
  }
  const comparison = measure(baseline.files, [raw]);
  const start = performance.now();
  const source = await prepareImage(old.files, raw);
  const pages = source.pages, packed = source.packed;
  const preparationMs = elapsed(start);
  const prepared = measure(source.files, [raw]);
  const output = [];
  log({ count, repeat, base, comparison, prepared, preparationMs, pages, packed });
  for (let round = 0; round < rounds; round++) {
    for (const cow of (round % 2 ? [true, false] : [false, true])) {
      const files = structuredClone(cow ? source.files : baseline.files);
      const chats = [raw];
      selectChat(null); selectChat(A);
      for (const id of [B,C,D].slice(0, forks)) {
        const dev = !cow && reference ? reference(true, files) : device(cow, files);
        const before = measure(files, chats);
        const start = performance.now();
        const child = await branch(dev, raw, id);
        const createMs = elapsed(start);
        if (!inheritChat(A, id)) throw Error('inherit');
        chats.push(child);
        const after = measure(files, chats);
        const cold = dev.cold(), boot = performance.now();
        const result = await graph(cold, child);
        const coldMs = elapsed(boot);
        if (result.status !== 'ready' || result.floors.length !== count || result.floorMemories.length !== count)
          throw Error('incomplete branch');
        const metrics = { round, fork: chats.length - 1, cow, createMs, coldMs, newFiles: after.files - before.files,
          newBytes: after.bytes - before.bytes, ...after, io: dev.io, coldReads: cold.io.reads, reused: dev.lab?.stats.rowsReused ?? 0 };
        output.push(metrics); log(metrics);
      }
    }
  }
  return { count, repeat, base, comparison, prepared, preparationMs, pages, packed, output };
}
