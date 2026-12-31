import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIndexedDbVectorCache } from '../src/v3/indexeddb-vector-cache.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
for (const platform of ['Windows', 'Android']) test(platform + ' TT 累计等页耗尽时只核对已完成的连续页', async t => {
  mockWindowsTt(t).navigator.userAgentData = { platform };
  for (const mode of ['ready', 'noNewRead', 'pending', 'late', 'hidden', 'detach', 'switch', 'reject', 'wrongKey', 'digest', 'background']) {
    await t.test(mode, async sub => {
      const old = globalThis.document;
      globalThis.document = { hidden: false };
      sub.after(() => { if (old === undefined) delete globalThis.document; else globalThis.document = old; });
      let clock = 0, account = 'qa', foreground = true, active = 0, peak = 0, stats;
      sub.mock.method(Date, 'now', () => clock);
      const gate = Promise.withResolvers(), seen = [], delivered = [], stored = new Map();
      // Match the .11 mid-directory cutoff in one case, without replaying a real archive.
      const mid = mode === 'noNewRead', size = mid ? 204 : 64, head = mid ? 104 : 55;
      // A prefetched page can finish during another page's decode. Start
      // the simulated wait only after its predecessor was consumed, so a
      // busy host can't turn a budget test into a prefetch hit.
      const slowHeads = new Map([10, 23, 36, head].map(n => [n, Promise.withResolvers()]));
      const db = {
        ready: async () => {}, driver: () => 1, setItem: async (k, v) => stored.set(k, v),
        async getItem(key) {
          if (!key.startsWith('tt-page-')) return stored.get(key);
          const n = Number(key.slice(8));
          seen.push({ n, at: clock });
          peak = Math.max(++active, peak);
          try {
            // Seven 750ms waits on a virtual clock. Space slow heads farther apart
            // than the bounded queue so the successful successors finish first.
            if (n < 3) clock += 750;
            if (slowHeads.has(n)) {
              await slowHeads.get(n).promise;
              await sleep(35);
              clock += 750;
            }
            if (n === 56 && ['pending', 'late'].includes(mode)) await gate.promise;
            if (n === 56 && mode === 'digest') return { ...stored.get(key), digest: 'invalid' };
            if (n === 56 && mode === 'wrongKey') return stored.get('tt-page-57');
            return stored.get(key);
          } finally { active--; }
        },
      };
      const cache = createIndexedDbVectorCache({
        localForage: { INDEXEDDB: 1, createInstance: () => db },
        originProvider: () => 'https://tt.invalid', accountHandleProvider: () => account,
      });
      const rows = Array.from({ length: size * 5 }, (_, i) => ['id' + i, { i }]);
      const context = { chatId: 'qa', account: 'qa', configSignature: 'model' };
      const manifest = { revision: 1, generationId: 'G', data: { modelKey: 'X', dimensions: 1024,
        shardIds: rows.map(r => r[0]), chunkCount: rows.length * 16, narrativeGeneration: 'g' } };
      await cache.write(context, manifest, rows);
      const result = await cache.read(context, manifest, {
        current: () => true, recoverTail: mode !== 'background', foreground: () => foreground,
        report: value => { if (!value.legacy) stats = value; },
        async consume(offset, ids, entries) {
          const n = offset / 5;
          if (n === 55) {
            if (mode === 'late') { gate.resolve(); await sleep(15); }
            if (mode === 'hidden') globalThis.document.hidden = true;
            if (mode === 'switch') account = 'other';
          }
          if (n === 56 && mode === 'detach') foreground = false;
          if (n === 56 && mode === 'reject') return false;
          delivered.push([n, ...ids.map(id => entries.get(id)?.i)]);
          slowHeads.get(n + 1)?.resolve();
          return true;
        },
      });
      gate.resolve();
      await sleep(5);
      assert.equal(active, 0);
      assert.ok(peak <= 4);
      assert.equal(stats.timeouts + stats.errors + stats.probes, 0);
      assert.equal(stats.stop, mode === 'switch' ? 'cancelled' : 'budget');
      assert.equal(stats.waitMs, 5250);
      assert.ok(seen.every(row => row.at < 5000), 'no new reads after cutoff');
      assert.equal(seen.length, new Set(seen.map(r => r.n)).size);
      if (mode === 'switch') assert.equal(result, null);
      if (mid) {
        assert.ok(seen.length > 105 && seen.length <= 116);
        assert.equal(stats.hits, 525 + stats.budgetReady * 5);
        assert.equal(rows.length - stats.hits, 495 - stats.budgetReady * 5);
        sub.diagnostic(JSON.stringify({pages: size, hits: stats.hits, remaining: rows.length - stats.hits, extra: stats.budgetReady}));
      }
      const count = mode === 'ready' ? size : mid ? seen.length : mode === 'detach' ? 57 : 56;
      assert.equal(delivered.length, count);
      assert.equal(stats.budgetReady ?? 0, count - (head + 1));
      for (let i = 0; i < count; i++) assert.deepEqual(delivered[i], [i, ...rows.slice(i * 5, i * 5 + 5).map(r => r[1].i)]);
    });
  }
});
