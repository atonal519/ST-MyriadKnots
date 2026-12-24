// Offline, optional paired browser regression. Supply TT_FIXTURES_V1 and a
// clean .26 source directory via QQJ_BASELINE. No host profile or live service.
// QQJ_GUARD_ONLY=1 pairs .30 and .31 on the same invalidated selections.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const { chromium } = await import(process.env.PLAYWRIGHT_ENTRY ? pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href : 'playwright');
const { TT_FIXTURES_V1, QQJ_BASELINE } = process.env;
assert.ok(TT_FIXTURES_V1 && QQJ_BASELINE, 'Provide synthetic TT fixtures and the .26 source tree');
const fixtures = {};
for (const n of [24, 360]) {
  const [header, ...chat] = (await readFile(resolve(TT_FIXTURES_V1, 'chat/TT-QA-' + String(n).padStart(3, '0') + '楼.jsonl'), 'utf8'))
    .trim().split(/\r?\n/u).map(line => JSON.parse(line));
  assert.match(header.character_name, /^TT-QA-/u);
  assert.equal(chat.length, n);
  assert.equal(chat[18].swipes.length, 3);
  fixtures[n] = chat;
}
const guardOnly = process.env.QQJ_GUARD_ONLY === '1';
const stress = !guardOnly && process.env.QQJ_STRESS === '1';

async function bundle(root, version) {
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.3.10-tt-studio.' + version);
  const entry = resolve('tests/tt-recall-fixture-entry.js').replaceAll('\\', '/');
  const result = await build({ configFile: false, logLevel: 'error', resolve: { dedupe: ['graphology', 'graphology-dag'] },
    plugins: [{ name: 'fixture-entry', resolveId(id) { if (id.replaceAll('\\', '/') === entry) return '\0' + entry; },
      load(id) {
        if (id !== '\0' + entry) return;
        return ['v3/time-runtime', 'v3/recall-runtime', 'v3/recall-selector', 'v3/foundation-domain', 'ui/v3-foundation-view',
          ...(version >= 27 ? ['v3/recall-time-check'] : [])]
          .map(name => 'export * from ' + JSON.stringify(resolve(root, 'src', name + '.js').replaceAll('\\', '/'))).join(';');
      } }],
    build: { write: false, lib: { entry, formats: ['es'] }, rollupOptions: { output: { codeSplitting: false } } } });
  const { output } = Array.isArray(result) ? result[0] : result;
  assert.equal(output.length, 1);
  return output[0].code;
}

async function measure({ fixtures, mode, version, stress, guardOnly }) {
  const api = await import('/qa.js');
  if (mode !== 'ST') globalThis.__TAURITAVERN__ = { api: { extension: { store: {} } } };
  const chatId = '00000001-0000-4000-8000-000000000000', generation = '00000002-0000-4000-8000-000000000000';
  const intervals = new Set(), originalSet = window.setInterval, originalClear = window.clearInterval;
  window.setInterval = (...args) => { const id = originalSet(...args); intervals.add(id); return id; };
  window.clearInterval = id => { intervals.delete(id); originalClear(id); };
  const result = { guards: [], bodyStarts: 0, samples: [], intervals: 0, stopped: false, copied: false };
  for (const count of stress ? [4607 * 2] : [24, 360]) {
    const chat = stress ? Array.from({ length: count }, (_, i) => {
      const message = structuredClone(fixtures[360][i % 360]);
      message.send_date = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      if (message.swipes) message.swipes = message.swipes.map(text => text + ' / QA-' + i);
      message.mes += ' / QA-' + i;
      return message;
    }) : structuredClone(fixtures[count]);
    const original = JSON.stringify(chat);
    const context = { chatMetadata: { qianqianjie: { chatId } }, setExtensionPrompt(slot, text) {
      if (slot === api.RECALL_PROMPT_SLOT) context.injected = text;
    } };
    const hostAdapter = { snapshot: () => ({ context, chat, chatId: 'isolated' }) };
    const root = { chatId, narrativeGeneration: generation, headCheckpointId: 'head' };
    const candidates = await api.scanAssistantCandidates(chat, { chatId });
    const floors = candidates.filter(c => c.stabilityProof).map((candidate, i) => api.createFloorRecord({
      candidate, id: 'floor-' + (i + 1), chatId, narrativeGeneration: generation }));
    if (floors.length !== count / 2) throw Error('unexpected synthetic floor count: ' + floors.length);
    const graph = { status: 'ready', root, rootRevision: 1, floors, floorMemories: [], stateDeltas: [], entities: [], capabilities: {} };
    let reads = 0;
    const store = api.createTimeStore({ client: { async get() { reads++; return { data: null, revision: 0 }; } } });
    const clock = api.createTimeRuntime({ store, hostAdapter, session: { identity: () => ({ chatId, hostChatId: 'isolated' }) },
      getReachable: () => graph, isEnabled: () => true, getMemoryState: () => ({ memorySyncStatus: 'idle' }) });
    const memories = floors.map(({ id, assistantSeq }) => ({ floorId: id, floorMemoryId: 'memory-' + assistantSeq, assistantSeq,
      summary: '虚构月湾索引 ' + assistantSeq, chronology: [], participants: [], locations: [], commitments: [], openLoops: [],
      exactAnchors: [], events: [], actions: [], observations: [], privateCognition: [], informationTransfers: [] }));
    graph.floorMemories = memories.map(item => ({ ...item, id: item.floorMemoryId, recordStatus: 'active' }));
    const source = { ...root, status: 'ready', rootRevision: 1, floorMemories: memories, currentState: [], entities: [],
      coverage: { stableAiFloors: floors.length, stableThroughAssistantSeq: floors.length, rememberedAiFloors: floors.length,
        memoryComplete: true, cseCurrent: true, cseThroughAssistantSeq: floors.length, missingAssistantSeq: [] } };
    const projection = async (input, readOnly = false) => {
      const timeCheck = api.createProjectionCheck?.('commit', null, 15000);
      try { return await clock.recallProjection(input, { readOnly, timeCheck }); }
      finally { timeCheck?.finish('ready'); }
    };
    const cold = performance.now();
    const value = await projection(source);
    if (!value?.fingerprint) throw Error('projection failed');
    const coldMs = performance.now() - cold, hits = [];
    for (let j = 0; j < 5; j++) {
      const start = performance.now();
      for (let i = 0; i < 12; i++) if (await projection(source) !== value) throw Error('miss');
      hits.push((performance.now() - start) / 12);
    }
    if (reads !== 1) throw Error('cache hit re-read');
    const durations = [], ordinary = [];
    if (stress) {
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        const checked = await projection({ ...source, rootRevision: i + 2 }, true);
        if (checked?.fingerprint !== value.fingerprint) throw Error('replay changed projection');
        ordinary.push(checked.fingerprint);
        durations.push(Math.round(performance.now() - start));
      }
      if (reads !== 4 || original !== JSON.stringify(chat)) throw Error('unplanned read or mutation');
      result.samples.push({ count, coldMs, hits, durations, ordinary, reads });
      continue;
    }
    const before = JSON.stringify(chat[18]);
    if (guardOnly) {
      // 按宿主语义等待拦截器。只有 abort(true) 才拦住当前请求，返回的状态仅供断言。
      const holds = [];
      for (const type of ['normal', 'regenerate', 'swipe', 'continue']) {
        let sources = 0, selections = 0, stops = 0, forced = false;
        const runtime = api.createV3RecallRuntime({
          store: { readRoot: async () => ({ status: 'ready', revision: 2, data: root }), readReachable: async () => graph },
          hostAdapter, pluginVersion: '1.3.10-tt-studio.' + version,
          sourceReader: async () => ++sources === 1 ? structuredClone(source) : { ...structuredClone(source), rootRevision: 2, floorMemories: [] },
          selector(input) {
            selections++;
            const selection = api.selectRecall(input);
            if (!selection.floors.length) throw Error('expected selected floors');
            return selection;
          },
        });
        const state = await runtime.intercept(chat, 12000, force => { stops++; forced = force === true; }, type);
        const receipt = state.lastRecall;
        if (!forced) result.bodyStarts++;
        if (selections !== 1 || sources !== 2 || stops !== Number(version >= 31) || forced !== (version >= 31)
          || receipt?.status !== 'stale' || receipt.finalVerification?.failure?.reference?.kind !== 'floor'
          || context.injected || receipt.injectionText || receipt.receiptPersistence !== 'none') {
          throw Error(JSON.stringify({ type, count, version, sources, selections, stops, forced, status: receipt?.status, reason: receipt?.skipReasons }));
        }
        holds.push(forced);
        if (version >= 31 && type === 'normal') {
          const base = { status: 'ready', pluginEnabled: true, chatId, foundationStatus: 'ready', stableCount: 0, rememberedCount: 0, memorySyncStatus: 'idle', floors: [] };
          const view = api.createV3FoundationView({ runtime: { getState: () => base, refreshStatus: () => base, confirmLatest: () => base },
            recallRuntime: runtime, navigatorRef: { clipboard: { writeText: async text => {
              result.copied = text.includes('记忆版本 1 → 2') && text.includes('旧楼第 1 条') && text.includes('已请求宿主停止本轮正文')
                && text.includes('实际注入：无') && !text.includes('TTQA-F');
            } } } });
          view.mount(document.querySelector('main'));
          await globalThis.testCopyButton();
          if (!result.copied) throw Error('stale receipt diagnostics');
          view.deactivate();
          document.querySelector('main').replaceChildren();
        }
        runtime.invalidate();
        if (intervals.size || original !== JSON.stringify(chat)) throw Error('timer leak or changed chat');
      }
      result.guards.push({ count, stops: holds.filter(Boolean).length });
      continue;
    }
    async function send(kind, budget = 40) {
      const handlers = new Map();
      const late = Promise.withResolvers();
      let n = 0, aborted = false, exit = 0;
      const runtime = api.createV3RecallRuntime({
        store: { readRoot: async () => ({ status: 'ready', revision: 1, data: root }), readReachable: async () => graph },
        hostAdapter, selector: api.selectRecall, sourceReader: async () => structuredClone(source),
        ...(kind === 'default' ? {} : { commitTimeTimeoutMs: budget }), pluginVersion: '1.3.10-tt-studio.' + version,
        timeProjectionProvider: async (input, options) => {
          if (++n === 2) {
            if (kind === 'cancel') {
              options?.timeCheck?.step('read');
              setTimeout(() => handlers.get('stopped')(), 8);
              return late.promise;
            }
            if (kind === 'default') {
              options.timeCheck.step('read');
              const guard = setTimeout(late.resolve, 19000);
              try { return await late.promise; } finally { clearTimeout(guard); }
            }
            if (kind === 'slow') {
              options?.timeCheck?.step('read');
              await new Promise(resolve => setTimeout(resolve, 200));
            }
          }
          const projection = await clock.recallProjection(input, options);
          return { ...projection, fingerprint: 'time', corrections: {}, reminders: [
            { itemId: 'reminder', text: '虚构月湾索引 / 明日归还旧书', sourceSignature: 'witness' }] };
        },
      });
      runtime.bind({ eventSource: { on(name, fn) { handlers.set(name, fn); } },
        eventTypes: { GENERATION_STARTED: 'started', GENERATION_STOPPED: 'stopped' } });
      handlers.get('started')('normal');
      const started = performance.now();
      const state = await runtime.intercept(chat, 12000, () => { aborted = true; }, 'normal');
      exit = performance.now() - started;
      const record = state.lastRecall;
      if (kind === 'cancel') {
        late.resolve(null);
        if (!state.lastTerminated || context.injected) throw Error('stop');
        result.stopped = true;
      } else {
        if (n !== 2 || aborted || record?.status !== 'ready' || !context.injected || context.injected !== record.injectionText) {
          throw Error(JSON.stringify({ count, kind, n, aborted, status: record?.status, code: record?.error?.code }));
        }
        if ((version >= 27 && kind !== 'ordinary') === context.injected.includes('明日归还旧书')) throw Error('time fallback');
        if (kind === 'default') {
          const check = record.timings.timeProjections.at(-1);
          late.resolve(null);
          if (check.status !== 'timeout' || check.budgetMs !== 15000 || check.totalMs < 14990 || check.totalMs >= 19000) throw Error('default deadline');
          result.defaultMs = check.totalMs;
        } else if (kind === 'slow') durations.push(Math.round(exit));
        else ordinary.push(context.injected);
        if (version >= 27 && kind === 'slow' && !result.copied) {
          const foundation = { status: 'ready', pluginEnabled: true, chatId, foundationStatus: 'ready', stableCount: 0, rememberedCount: 0,
            memorySyncStatus: 'idle', floors: [] };
          const view = api.createV3FoundationView({ runtime: { getState: () => foundation, refreshStatus: () => foundation, confirmLatest: () => foundation },
            recallRuntime: runtime, navigatorRef: { clipboard: { writeText: async text => {
              result.copied = text.includes('提交前时间投影') && text.includes('超时') && !text.includes('TTQA-F')
                && (mode === 'ST' || (text.includes('召回分段') && text.includes('召回最大心跳间隔')));
            } } } });
          view.mount(document.querySelector('main'));
          const copy = document.querySelector('.qqj-recall-copy');
          if (!copy) throw Error('copy control missing');
          await globalThis.testCopyButton();
          await new Promise(resolve => setTimeout(resolve, 0));
          view.deactivate();
        }
      }
      runtime.invalidate();
      if (intervals.size) throw Error('leaked heartbeat');
    }
    for (let i = 0; i < 3; i++) { await send('ordinary', 15000); await send('slow'); }
    if (version >= 27) for (let i = 0; i < 10; i++) await send('cancel', 15000);
    if (version >= 27 && count === 360 && mode !== 'ST') await send('default');
    if (before !== JSON.stringify(chat[18]) || original !== JSON.stringify(chat)) throw Error('fixture mutated');
    if (reads !== 1) throw Error('unexpected store work');
    result.samples.push({ count, coldMs, hits, durations, ordinary, reads });
  }
  await new Promise(resolve => setTimeout(resolve, 220));
  result.intervals = intervals.size;
  return result;
}

const previous = guardOnly ? 30 : 26;
const codes = { [previous]: await bundle(QQJ_BASELINE, previous), 31: await bundle('.', 31) };
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH,
  args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
  console.log('Chromium', browser.version());
  for (const mode of stress ? ['Windows', 'Android'] : ['Windows', 'Android', 'ST']) {
    const mobile = mode === 'Android';
    let baseline;
    for (const version of stress ? [26, 31, 31, 26] : [previous, 31]) {
      const context = await browser.newContext({ isMobile: mobile, hasTouch: mobile, colorScheme: mobile ? 'dark' : 'light',
        viewport: mobile ? { width: 360, height: 751 } : { width: 1280, height: 720 } });
      const page = await context.newPage(), errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== 'https://tt.invalid') return route.abort();
        if (url.pathname === '/qa.js') return route.fulfill({ contentType: 'text/javascript', body: codes[version] });
        return route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width"><main></main>' });
      });
      await page.goto('https://tt.invalid/');
      await page.exposeFunction('testCopyButton', async () => {
        const button = page.locator('.qqj-recall-copy').first();
        await button.evaluate(el => { for (let node = el.parentElement; node; node = node.parentElement) if (node.tagName === 'DETAILS') node.open = true; });
        if (mobile) await button.tap({ timeout: 3000 });
        else await button.press('Enter', { timeout: 3000 });
        await page.setViewportSize(mobile ? { width: 414, height: 800 } : { width: 1024, height: 600 });
        await button.click({ timeout: 3000 });
      });
      const data = await page.evaluate(measure, { fixtures, mode, version, stress, guardOnly });
      assert.deepEqual(errors, []);
      assert.equal(data.intervals, 0);
      if (guardOnly) {
        assert.equal(data.bodyStarts, version >= 31 ? 0 : 8);
        assert.equal(data.copied, version >= 31);
        console.log(JSON.stringify({ mode, version, guards: data.guards, bodyStarts: data.bodyStarts, copied: data.copied, timers: data.intervals }));
        await context.close();
        continue;
      }
      if (!baseline) baseline = data.samples.map(row => row.ordinary);
      else {
        assert.deepEqual(data.samples.map(row => row.ordinary), baseline);
        if (!stress) assert.ok(data.copied && data.stopped);
        if (!stress && mode !== 'ST') console.log(mode, 'default ms', data.defaultMs);
      }
      for (const { count, coldMs, hits, durations, reads } of data.samples) console.log(JSON.stringify({
        mode, version, count, reads, coldMs: Math.round(coldMs), hitMs: +median(hits).toFixed(3), durations, median: median(durations) }));
      await context.close();
    }
  }
} finally { await browser.close(); }
