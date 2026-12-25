// Offline comparison using the same TT tables for .29 and .33. The two
// receivers use separate local scopes. No chat, model or sync service access.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const { TT_FIXTURES_V1, QQJ_BASELINE, PLAYWRIGHT_ENTRY, CHROMIUM_PATH } = process.env;
const { chromium } = await import(PLAYWRIGHT_ENTRY ? pathToFileURL(PLAYWRIGHT_ENTRY).href : 'playwright');
assert.ok(TT_FIXTURES_V1 && QQJ_BASELINE);
const fixtures = {};
for (const n of [24, 360]) {
  const path = resolve(TT_FIXTURES_V1, 'chat/TT-QA-' + String(n).padStart(3, '0') + '楼.jsonl');
  const [header, ...rows] = (await readFile(path, 'utf8')).trim().split(/\r?\n/u).map(line => JSON.parse(line));
  assert.match(header.character_name, /^TT-QA-/u);
  assert.equal(rows.length, n);
  assert.equal(rows[18].swipes.length, 3);
  fixtures[n] = rows.map(row => row.mes);
}

async function bundle(root, version) {
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.3.10-tt-studio.' + version);
  const entry = resolve('tests/tt-qa-work-entry.js').replaceAll('\\', '/');
  const files = ['backend-client', 'tt-timing', 'v3/indexeddb-core-cache', 'v3/foundation-store',
    'v3/host-adapter', 'v3/foundation-runtime', 'v3/extractor', 'identity'].map(id => resolve(root, 'src/' + id + '.js'));
  const result = await build({
    configFile: false, publicDir: false, logLevel: 'error', resolve: { dedupe: ['graphology', 'graphology-dag'] },
    plugins: [{ name: 'offline-qa',
      resolveId: id => id.replaceAll('\\', '/') === entry ? '\0qa' : null,
      load: id => id === '\0qa' ? files.map(path => 'export * from ' + JSON.stringify(path.replaceAll('\\', '/'))).join(';') : null,
    }],
    build: { write: false, minify: false, target: 'esnext', lib: { entry, formats: ['iife'], name: 'qa' + version },
      rollupOptions: { output: { codeSplitting: false } } },
  });
  const { output } = Array.isArray(result) ? result[0] : result;
  assert.equal(output.length, 1);
  return output[0].code;
}

async function exercise({ platform, size, input }) {
  const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', NOW = '2026-10-28T00:00:00.000Z';
  const check = (ok, label) => { if (!ok) throw new Error(label); };
  const slots = new Map();
  const slotKey = ({ namespace, table = 'main', key }) => namespace + '/' + table + '/' + key;
  const native = {
    async tryGetJson(o) {
      const value = slots.get(slotKey(o));
      return value ? { found: true, value: structuredClone(value) } : { found: false };
    },
    async setJson(o) { slots.set(slotKey(o), structuredClone(o.value)); },
    async deleteJson(o) { slots.delete(slotKey(o)); },
    async listKeys({ namespace, table }) {
      const prefix = namespace + '/' + table + '/';
      return [...slots.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
    },
    async listTables({ namespace }) { return [...new Set([...slots.keys()].filter(key => key.startsWith(namespace + '/')).map(key => key.split('/')[1]))]; },
  };
  Object.defineProperty(navigator, 'userAgentData', { value: { platform } });
  localStorage.setItem(platform === 'Android' ? 'qqj.local.single-chat.android.v1' : 'qqj.local.single-chat.v1', CHAT);
  const activate = () => { globalThis.__TAURITAVERN__ = { api: { extension: { store: { ...native } } } }; };
  activate();
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('qqj-v3-core-cache');
    open.onupgradeneeded = () => open.result.createObjectStore('core_records');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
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
  const chat = [{ is_user: true, mes: '开始', send_date: NOW }];
  for (let index = 0; index < size; index++) chat.push(
    { is_user: false, is_system: false, mes: 'TT-QA-' + index + ' ' + input[index % input.length], swipe_id: 0 },
    { is_user: true, mes: `继续${index}`, send_date: new Date(Date.parse(NOW) + (index + 1) * 1000).toISOString() });
  const context = { name1: '访客', name2: '守门人', characterId: 0, groupId: null, chatId: 'cache-chat',
    characters: [{ avatar: 'character.png', name: '守门人', data: { description: '负责保管钥匙。' } }],
    userAvatar: 'persona.png', powerUserSettings: { persona_description: '前来取钥匙的访客。' },
    chatMetadata: { qianqianjie: { schemaVersion: 2, chatId: CHAT } }, chat,
    async saveMetadata() {}, async saveChat() { return true; }, getRequestHeaders() { return {}; } };
  const identity = () => ({ hostChatId: context.chatId, chatId: context.chatMetadata.qianqianjie.chatId,
    characterLocator: 'character.png', personaLocator: 'persona.png' });
  const qa = globalThis.qa33;
  const host = qa.createHostAdapter({ globalRef: { SillyTavern: { getContext: () => context } } });
  const make = (lib, account) => {
    activate();
    const client = lib.createBackendClient();
    const tracker = { jobs: [] };
    const cache = lib.createIndexedDbCoreRecordCache({ localForage, accountHandleProvider: () => account });
    const store = lib.createFoundationStore({ client, contextProvider: identity, coreRecordCache: {
      ...cache, publish(...args) { const job = cache.publish(...args); tracker.jobs.push(job); return job; },
    } });
    return { cache, store, tracker };
  };
  const sender = make(qa, 'sender');
  const { store } = sender;
  const foundation = qa.createFoundationRuntime({ hostAdapter: host, store, contextProvider: () => context,
    newUuid: () => crypto.randomUUID(), now: () => new Date(NOW), logger: { warn() {} } });
  const state = await foundation.start();
  check(state.status === 'ready', 'seed ' + JSON.stringify(state.lastError));
  const original = foundation.getReachable(), { floors, root } = original;
  check(floors.length === size, 'seed floors ' + floors.length);
  const narrativeGeneration = root.narrativeGeneration, memories = [];
  async function summary(floor, text) {
    const envelope = await qa.createExtractorEnvelope({ batchId: crypto.randomUUID(), chatId: CHAT,
      narrativeGeneration, floor, entities: [] });
    const { memory } = await qa.normalizeExtractorResponse({ response: { summary: text }, envelope,
      floor, existingEntities: [], now: NOW, expectedScope: envelope.scope });
    return memory;
  }
  async function put(rows) {
    for (let i = 0; i < rows.length; i += 64) {
      const saved = await store.putRecords(rows.slice(i, i + 64));
      check(saved.status !== 'conflict', 'write conflict');
    }
  }
  for (let i = 0; i < size; i += 32) {
    const batch = await Promise.all(floors.slice(i, i + 32).map(floor => summary(floor, '合成记忆' + floor.assistantSeq)));
    memories.push(...batch);
  }
  await put(memories);
  const commit = async revision => {
    const checkpointId = crypto.randomUUID();
    const indexes = await qa.buildFoundationIndexes({ chatId: CHAT, narrativeGeneration, checkpointId, floors,
      candidates: floors.map(floor => ({ hostLocator: floor.hostLocator })), now: NOW });
    await put(indexes);
    const keys = indexes.map(store.recordKey);
    const checkpoint = { ...original.checkpoint, id: checkpointId,
      capabilities: { ...original.checkpoint.capabilities, memoryReady: true },
      producedRefs: { ...original.checkpoint.producedRefs, floorMemories: memories.map(m => m.id), indexes: keys } };
    await store.putRecord(checkpoint);
    const result = await store.commitRoot({ ...root, headCheckpointId: checkpointId,
      capabilities: { ...root.capabilities, memoryReady: true },
      indexManifest: { ...root.indexManifest, floor: keys } }, revision, { awaitCoreCachePublish: true });
    check(result.status === 'saved', 'commit ' + result.status);
    return result;
  };
  const base = await commit(original.rootRevision);
  await Promise.all(sender.tracker.jobs);
  const scroller = document.querySelector('main');
  scroller.style.cssText = 'height:60vh;overflow:auto;overscroll-behavior:contain';
  const list = document.createDocumentFragment();
  for (const text of input) {
    const row = document.createElement('p');
    row.textContent = text;
    row.style.minHeight = '90px';
    list.appendChild(row);
  }
  scroller.replaceChildren(list);
  const measures = [];
  async function measure(version, phase) {
    const lib = globalThis['qa' + version];
    const device = make(lib, 'receiver' + version);
    scroller.scrollTop = 0;
    const limit = scroller.scrollHeight - scroller.clientHeight;
    await new Promise(requestAnimationFrame);
    let moved = 0;
    let frames = 0, longest = 0, previous = performance.now(), raf;
    const frame = () => {
      const now = performance.now();
      longest = Math.max(longest, now - previous); previous = now; frames++;
      const before = scroller.scrollTop;
      scroller.scrollTop = (before + 14) % limit;
      if (scroller.scrollTop !== before) moved++;
      raf = requestAnimationFrame(frame);
    };
    frame();
    const ttOpen = lib.createTtTiming().begin();
    const graph = await device.store.readReachable({ mode: 'projection', ttOpen });
    ttOpen.finish(graph.status);
    check(graph.status === 'ready', 'read ' + graph.status);
    check((await Promise.all(device.tracker.jobs)).every(Boolean), 'cache commit');
    await new Promise(requestAnimationFrame);
    cancelAnimationFrame(raf);
    const { io, cache, totalMs, publication, reuse } = ttOpen.data;
    const proof = await lib.sha256(JSON.stringify(graph));
    const stats = device.cache.getStats();
    measures.push({ version, phase, ms: Math.round(totalMs), publication: Math.round((publication?.endMs ?? 0) - (publication?.startMs ?? 0)),
      frames, moved, graphMs: Math.round(ttOpen.data.stages.graphMs), longest: Math.round(longest), reuse, hits: Object.values(cache).reduce((a, b) => a + b.hit, 0), reads: io.reads, windows: io.windows,
      repeats: io.repeatAcrossBatches + io.repeatAcrossTypes + io.repeatWithinBatch, mixed: !!io.mixedWindows,
      bytes: io.estimatedBytes, writes: stats.writes, cacheBytes: stats.estimatedBytes, failures: stats.writeFailures, proof });
  }
  const versions = platform === 'Windows' ? [29, 33] : [33, 29];
  for (const v of versions) await measure(v, 'cold');
  const tail = await summary(floors.at(-1), '修订后的合成记忆');
  memories[memories.length - 1] = tail;
  await put([tail]);
  await commit(base.revision);
  const nativeKeys = slots.size;
  const stored = [...slots.values()].find(v => v.serialized && JSON.parse(v.serialized).recordId === 'v3-root');
  const content = JSON.parse(stored.serialized);
  check(/^v1:[0-9a-f]{64}$/.test(content.current.coreProof), 'missing proof');
  delete content.current.coreProof;
  const metadataBytes = JSON.stringify(stored).length - JSON.stringify({ ...stored, serialized: JSON.stringify(content) }).length;
  for (const v of versions) await measure(v, 'sync');
  for (const v of versions) await measure(v, 'hot');
  check(nativeKeys === slots.size, 'reader must not add TT storage keys');
  db.close();
  return { size, platform, metadataBytes, measures };
}

const codes = { 29: await bundle(QQJ_BASELINE, 29), 33: await bundle('.', 33) };
const browser = await chromium.launch({ headless: true, executablePath: CHROMIUM_PATH,
  args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
try {
  console.log('Chromium', browser.version());
  for (const size of process.env.TT_STRESS === '1' ? [4612] : [24, 360]) {
    for (const platform of ['Windows', 'Android']) {
      const mobile = platform === 'Android';
      const context = await browser.newContext({ isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
        viewport: mobile ? { width: 360, height: 751 } : { width: 1280, height: 720 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => route.request().url() === 'https://tt.invalid/'
        ? route.fulfill({ contentType: 'text/html', body: '<main>TT-QA</main>' }) : route.abort());
      await page.goto('https://tt.invalid/');
      for (const content of Object.values(codes)) await page.addScriptTag({ content });
      const data = await page.evaluate(exercise, { platform, size, input: fixtures[Math.min(size, 360)] });
      console.log(JSON.stringify(data));
      assert.deepEqual(errors, []);
      assert.ok(data.metadataBytes < 100);
      const get = (version, phase) => data.measures.find(m => m.version === version && m.phase === phase);
      for (const phase of ['cold', 'sync', 'hot']) {
        assert.equal(get(29, phase).proof, get(33, phase).proof);
        assert.equal(get(33, phase).failures, 0);
      }
      assert.equal(get(33, 'sync').reuse.status, 'verified');
      assert.ok(get(33, 'sync').reads < get(29, 'sync').reads);
      assert.equal(get(33, 'hot').proof, get(33, 'sync').proof);
      assert.notEqual(get(33, 'hot').proof, get(33, 'cold').proof);
      assert.equal(get(33, 'hot').reuse.status, 'exact');
      if (size >= 360) {
        assert.ok(get(33, 'cold').mixed);
        assert.ok(get(33, 'cold').reads < get(29, 'cold').reads);
        assert.ok(get(33, 'sync').frames > 1);
        assert.ok(get(33, 'sync').moved > 1);
      }
      await context.close();
    }
  }
} finally { await browser.close(); }
