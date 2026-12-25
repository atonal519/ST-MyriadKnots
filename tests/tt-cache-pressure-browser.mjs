// Standalone, isolated TT simulation. Seed synthetic size metadata, not user data.
// Run with the same PLAYWRIGHT_ENTRY / CHROMIUM_PATH as tt-mobile-browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_ENTRY ? pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href : 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true,
  args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
const modules = new Set(['/src/v3/indexeddb-core-cache.js', '/src/v3/tt-core-proof.js', '/src/constants.js', '/src/tt-daily.js', '/src/identity.js']);
try {
  for (const platform of ['Android', 'Windows']) {
    const mobile = platform === 'Android';
    const context = await browser.newContext({ isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://tt.invalid') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>TT</title>' });
      if (!modules.has(url.pathname)) return route.abort();
      return route.fulfill({ contentType: 'text/javascript', body: await readFile('.' + url.pathname, 'utf8') });
    });
    const page = await context.newPage();
    await page.goto('https://tt.invalid/');
    if (mobile) await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 3 });
    const outcome = await page.evaluate(async platform => {
      const { createIndexedDbCoreRecordCache } = await import('/src/v3/indexeddb-core-cache.js');
      globalThis.__TAURITAVERN__ = { api: { extension: { store: {} } } };
      Object.defineProperty(navigator, 'userAgentData', { value: { platform } });
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('qqj-v3-core-cache');
        open.onupgradeneeded = () => open.result.createObjectStore('core_records');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const total = 182 * 1024 * 1024, count = 19000, perRecord = Math.floor(total / count);
      await new Promise((resolve, reject) => {
        const tx = db.transaction('core_records', 'readwrite'), records = tx.objectStore('core_records');
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        records.put({ format: 'qqj-v3-core-cache-1-directory-1', migratedAt: 1 }, 'g:core-directory-v1');
        records.put({ format: 'qqj-v3-core-cache-1', estimatedBytes: total }, 'b:core-cache');
        for (let i = 0; i < count; i++) {
          const key = 'r:' + 'a'.repeat(64) + ':gen:floor:' + i;
          records.put({ cacheKey: key, kind: 'record', createdAt: i, bytes: perRecord + (i === 0 ? total % count : 0) }, 's:' + key);
          records.put({ synthetic: true }, key);
        }
      });
      const localForage = { INDEXEDDB: 'idb', createInstance({ storeName }) {
        const request = (mode, method, ...args) => new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, mode), req = tx.objectStore(storeName)[method](...args);
          tx.oncomplete = () => resolve(req.result ?? null);
          tx.onabort = () => reject(tx.error);
        });
        return { ready: async () => {}, keys: () => request('readonly', 'getAllKeys'),
          // Model the async driver handoff before the transaction is opened.
          async getItem(key) { await Promise.resolve(); await Promise.resolve(); return request('readonly', 'get', key); },
          setItem: (key, value) => request('readwrite', 'put', value, key), removeItem: key => request('readwrite', 'delete', key) };
      } };
      const cache = createIndexedDbCoreRecordCache({ localForage, accountHandleProvider: () => 'synthetic' });
      const scope = 'b'.repeat(64), witness = { generationId: 'gen', revision: 1, headCheckpointId: 'head' };
      const recordId = 'v3-floor-f', envelope = { generationId: 'g', revision: 1, data: { recordType: 'floor', id: 'f' } };
      await cache.readManifest(scope, witness);
      const results = await Promise.all([cache.maintain(), cache.publish(scope, witness, [{ recordId, envelope }], { floor: [recordId] })]);
      const manifest = await cache.readManifest(scope, witness);
      const hit = await cache.readRecord(scope, witness, 'floor', recordId, manifest);
      return { platform, results, hit: hit?.data.id, stats: cache.getStats() };
    }, platform);
    console.log(JSON.stringify(outcome));
    assert.deepEqual(outcome.results, [true, true]);
    assert.equal(outcome.hit, 'f');
    assert.equal(outcome.stats.available, true);
    assert.equal(outcome.stats.firstFailure, null);
    assert.ok(outcome.stats.evictedRecords > 0 && outcome.stats.estimatedBytes <= 128 * 1024 * 1024);
    await context.close();
  }
} finally { await browser.close(); }
