// Compare an extracted .31 and the current tree. TT_HOTSPOTS=1 isolates
// cross-line selection and commit-time places, without a model or user profile.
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

const hotspots = process.env.TT_HOTSPOTS === '1';
async function bundle(root, version) {
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.3.10-tt-studio.' + version);
  const entry = resolve('tests/tt-qa-work-entry.js').replaceAll('\\', '/');
  const files = [resolve(root, 'src/v3/recall-llm-selector.js'), resolve('tests/tt-recall-work-fixture.js')];
  if (hotspots) files.push(...['recall-background', 'recall-selector', 'recall-work'].map(name => resolve(root, 'src/v3/' + name + '.js')),
    resolve('tests/tt-recall-hotspots-fixture.js'));
  const result = await build({
    configFile: false, publicDir: false, logLevel: 'error', resolve: { dedupe: ['graphology', 'graphology-dag'] },
    plugins: [{ name: 'offline-qa',
      resolveId: id => id.replaceAll('\\', '/') === entry ? '\0qa' : null,
      load: id => id === '\0qa' ? files.map(path => 'export * from ' + JSON.stringify(path.replaceAll('\\', '/'))).join(';') : null,
    }],
    build: { write: false, minify: false, target: 'esnext', lib: { entry, formats: ['iife'], name: 'qa' },
      rollupOptions: { output: { codeSplitting: false } } },
  });
  const { output } = Array.isArray(result) ? result[0] : result;
  assert.equal(output.length, 1);
  return output[0].code;
}

async function measure({ fixtures, platform, n, exclude, hotspots }) {
  if (platform !== 'ST') window.__TAURITAVERN__ = { api: { extension: { store: {} } } };
  const chat = fixtures[n === 24 ? 24 : 360];
  const hot = hotspots ? qa.hotspotCase(chat, n, exclude) : null;
  const source = hot?.source ?? (n === 4608 ? qa.makeLongSource(chat, n) : qa.makeSource(n));
  const queryContext = { ...qa.queryContext, recentAssistantText: chat.slice(5, 35).join(' ').slice(0, 3600) };
  let prompt, calls = 0, beats = 0, gap = 0, previous = performance.now();
  const phases = {};
  let startPhase = previous, phase = 'start';
  const mark = next => {
    phases[phase] = Math.round(performance.now() - startPhase);
    startPhase = performance.now();
    phase = next;
  };
  const tick = () => {
    const now = performance.now();
    gap = Math.max(gap, now - previous);
    previous = now;
    beats++;
  };
  let frames = 0, id, lastFrame = previous, frameGap = 0;
  const sampleFrame = () => {
    const now = performance.now();
    frameGap = Math.max(frameGap, now - lastFrame);
    lastFrame = now;
  };
  function frame() {
    sampleFrame();
    frames++;
    id = requestAnimationFrame(frame);
  }
  id = requestAnimationFrame(frame);
  const start = previous, pulse = setInterval(tick, 8);
  let result;
  try {
    if (hot) {
      const tt = platform !== 'ST';
      mark('background');
      result = tt ? await qa.scheduleRecallWork(qa.backgroundSteps(hot)) : qa.appendRecallBackground(hot);
      mark('places');
      const facts = qa.recallPlaceFacts ? await qa.recallPlaceFacts(source, hot.queryContext)
        : (tt ? await qa.scheduledHistorySelection(source, hot.queryContext) : qa.historySelectionContext(source, hot.queryContext)).facts;
      prompt = facts.flatMap(item => item._placeMembers ?? [item]).filter(item => ['placeFoundation', 'manualPlace'].includes(item.kind));
      if (prompt.length !== 2) throw Error('unexpected place count');
    } else result = await qa.selectRecallWithLlm({
      source, queryContext, contextSize: 32000, onWorkPhase: mark,
      async generateUtilityTask({ systemPrompt, taskMessages }) {
        calls++;
        prompt = [systemPrompt, taskMessages];
        const data = JSON.parse(taskMessages[0].content);
        const rows = data.cseContextGroups.flatMap(group => group.items);
        return { jsonData: {
          history_exclude_keys: exclude ? data.candidates.slice(2).map(row => row.key) : [],
          state_exclude_keys: exclude ? rows.slice(6).map(row => row.key) : [],
        } };
      },
    });
  } finally { clearInterval(pulse); cancelAnimationFrame(id); sampleFrame(); tick(); mark('done'); }
  const ms = Math.round(previous - start);
  const { selectorDiagnostic, ...material } = result;
  const bytes = new TextEncoder().encode(JSON.stringify([prompt, material]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return { n, exclude, calls, ms, gap: Math.round(gap), beats: beats - 1, frames, frameGap: Math.round(frameGap), phases,
    history: selectorDiagnostic?.historyCandidateCount, background: result.stages.backgroundItemCount ?? 0,
    proof: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') };
}

const code = { 31: await bundle(QQJ_BASELINE, 31), 32: await bundle('.', 32) };
const browser = await chromium.launch({ headless: true, executablePath: CHROMIUM_PATH,
  args: ['--disable-background-networking', '--disable-sync', '--no-first-run'] });
const proofs = new Map();
try {
  console.log('Chromium', browser.version());
  for (const platform of ['Windows', 'Android', 'ST']) {
    const mobile = platform === 'Android';
    const runs = platform === 'ST' ? [31, 32] : [31, 32, 32, 31, 31, 32];
    for (const [index, version] of runs.entries()) {
      const context = await browser.newContext({ isMobile: mobile, hasTouch: mobile, colorScheme: mobile ? 'dark' : 'light',
        viewport: mobile ? { width: 360, height: 751 } : { width: 1280, height: 720 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => route.request().url() === 'https://tt.invalid/'
        ? route.fulfill({ contentType: 'text/html', body: '<main>TT-QA</main>' }) : route.abort());
      await page.goto('https://tt.invalid/');
      await page.addScriptTag({ content: code[version] });
      for (const [n, exclude] of [[24, false], [360, false], [4608, true], [4608, false]]) {
        const sample = await page.evaluate(measure, { fixtures, platform, n, exclude, hotspots });
        const key = [n, exclude].join('-');
        if (!proofs.has(key)) proofs.set(key, sample.proof);
        assert.equal(sample.proof, proofs.get(key), '选材输入或注入内容有差异 ' + key);
        assert.equal(sample.calls, hotspots ? 0 : 1);
        if (platform !== 'ST' && n === 4608 && version === 32) assert.ok(sample.beats > 0 && sample.frames > 0);
        console.log(JSON.stringify({ platform, index, version, ...sample }));
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  }
} finally { await browser.close(); }
