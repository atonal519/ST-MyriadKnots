// Run with QQJ_PLAYWRIGHT_MODULE and QQJ_CHROMIUM_EXECUTABLE pointing to local browser tools.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, sep } from 'node:path';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const browserTools = await import(process.env.QQJ_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.QQJ_PLAYWRIGHT_MODULE).href : 'playwright-core');
const engine = process.env.QQJ_BROWSER_ENGINE || 'chromium';
const panelSource = await readFile(resolve(root, 'src/ui/panel.js'), 'utf8');
const shellCss = panelSource.match(/const shellCss = '([^']+)';/u)[1];
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="fixture"></div><script type="module">
import { createV3FoundationView } from '/src/ui/v3-foundation-view.js';
import { sharedUiCss } from '/src/ui/shared-ui-style.js';
import { scaleCssFontSizes, scaleCssSpacing } from '/src/ui/font-scale.js';
const host = document.querySelector('#fixture');
const root = host.attachShadow({ mode: 'open' });
const [css, html] = await Promise.all(['/src/ui/panel.css', '/src/ui/panel.html'].map(url => fetch(url).then(response => response.text())));
root.innerHTML = '<style>' + scaleCssSpacing(scaleCssFontSizes(css, '--qqj-ui-fixed-scale', true)) + sharedUiCss + ${JSON.stringify(shellCss)} + '</style>' + html;
const scale = Number(new URL(location.href).searchParams.get('scale') || 1);
host.style.setProperty('--qqj-ui-scale', scale);
host.style.setProperty('--qqj-ui-fixed-scale', scale / .85);
host.dataset.qqjTheme = 'night';
const listeners = new Set();
const floors = [[498,'pending'],[496,'failed'],[494,'running'],[493,'ready'],[491,'noChange']].map(([messageIndex,status]) => ({
  floorId: 'floor-' + messageIndex, messageIndex, memoryId: 'memory-' + messageIndex, status: 'ready',
  cse: { status, error: status === 'failed' ? '无法连接 API，请检查地址和网络。' : null,
    record: ['ready','noChange'].includes(status) ? { noMaterialChange: true, fixedChangesAvailable: true, endStateSubjects: [{ displayName: '林岚', core: [], adaptive: [], situational: [{ text: '等待同伴回来', reason: '本楼线索' }] }] } : null }
}));
let state = { status: 'running', pluginEnabled: true, chatId: 'layout-fixture', foundationStatus: 'ready', memorySnapshotStatus: 'ready', memorySyncStatus: 'idle',
  rememberedCount: 5, stableCount: 5, csePendingCount: 1, cseFailedCount: 1, cseSubjects: [], floors,
  activeCse: { floorId: 'floor-494', phase: 'analyzing' }, lastCseError: { floorId: 'floor-496', message: '无法连接 API，请检查地址和网络。' } };
const runtime = { getState: () => state, refreshStatus: async () => state, confirmLatest: async () => state,
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
const view = createV3FoundationView({ runtime });
view.mount(root.querySelector('.view'), { page: 'people' });
const historyButton = [...root.querySelectorAll('button')].find(node => node.textContent === '分析记录');
if (!historyButton) throw new Error('Missing history button: ' + root.querySelector('.view').innerHTML);
historyButton.click();
window.fixture = { root, update() { state = { ...state, activeCse: null, status: 'ready', csePendingCount: 0, cseFailedCount: 0,
  lastCseError: null, floors: state.floors.map(floor => ({ ...floor, cse: { ...floor.cse, status: 'noChange', error: null } })) };
  for (const listener of listeners) listener(state); } };
</script>`;
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://fixture').pathname;
    if (pathname === '/') { response.setHeader('content-type', 'text/html'); response.end(html); return; }
    const file = resolve(root, '.' + pathname);
    assert.ok(file.startsWith(root + sep) && pathname.startsWith('/src/'));
    response.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/plain');
    response.end(await readFile(pathname === '/src/ui/panel.css' && process.env.QQJ_CSE_CSS ? process.env.QQJ_CSE_CSS : file));
  } catch { response.writeHead(404); response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
const errors = [], reports = [];
try {
  browser = await browserTools[engine].launch({ headless: true,
    executablePath: engine === 'webkit' ? process.env.QQJ_WEBKIT_EXECUTABLE : process.env.QQJ_CHROMIUM_EXECUTABLE,
    ...(engine === 'chromium' ? { args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader'] } : {}) });
  for (const width of [320, 360, 375, 390, 393, 414, 430, 640, 900]) for (const scale of [1, 1.5]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, isMobile: width <= 640, hasTouch: width <= 640 });
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
    await page.goto(`http://127.0.0.1:${server.address().port}/?scale=${scale}`);
    await page.waitForFunction(() => window.fixture?.root);
    const host = page.locator('#fixture');
    const measure = () => page.evaluate(() => {
      const root = window.fixture.root, body = root.querySelector('.body'), page = root.querySelector('.qqj-cse-history-page');
      const bodyBox = body.getBoundingClientRect(), pageBox = page.getBoundingClientRect();
      const nodes = [...page.querySelectorAll('.qqj-cse-page-heading > *, .qqj-cse-floor-summary > *, .qqj-cse-floor-body button, .qqj-cse-floor-body p')];
      return { bodyOverflow: body.scrollWidth - body.clientWidth, pageOverflow: page.scrollWidth - page.clientWidth,
        outside: nodes.filter(node => { const box = node.getBoundingClientRect(); return getComputedStyle(node).display === 'none' || box.width === 0 || box.left < bodyBox.left - 1 || box.right > bodyBox.right + 1 || box.right > pageBox.right + 1; }).map(node => node.textContent),
        count: root.querySelector('.qqj-cse-page-heading > .v3-memory-status').textContent };
    });
    const report = await measure(); reports.push({ width, scale, ...report });
    if (process.env.QQJ_CSE_BASELINE === '1') { await page.close(); continue; }
    assert.ok(report.bodyOverflow <= 1 && report.pageOverflow <= 1 && !report.outside.length, JSON.stringify(reports.at(-1)));
    assert.match(report.count, /1 待分析.*1 处理中.*1 待重试/u);
    const search = host.locator('.qqj-cse-page-heading input');
    await search.fill('等待同伴');
    await host.getByRole('button', { name: '清空', exact: true }).click();
    await search.fill('等待同伴');
    await host.locator('.qqj-history-search-result').first().click();
    const failure = host.locator('.qqj-cse-history-row').filter({ hasText: '第 496 楼' });
    await failure.locator('summary').click();
    await failure.locator('.qqj-cse-floor-body').waitFor();
    assert.match(await failure.textContent(), /无法连接 API/u);
    const expanded = await measure();
    assert.ok(expanded.bodyOverflow <= 1 && expanded.pageOverflow <= 1 && !expanded.outside.length, JSON.stringify({ width, scale, expanded }));
    await page.evaluate(() => window.fixture.update());
    assert.match(await host.locator('.qqj-cse-page-heading > .v3-memory-status').textContent(), /0 待分析.*0 待重试/u);
    if (process.env.QQJ_CSE_SCREENSHOT_DIR && [320, 393, 900].includes(width)) await page.screenshot({ path: `${process.env.QQJ_CSE_SCREENSHOT_DIR}/${width}-${scale}.png` });
    await host.getByRole('button', { name: '返回当前状态', exact: true }).click();
    await host.getByRole('button', { name: '分析记录', exact: true }).waitFor();
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ engine, scenes: reports.length, reports, pageErrors: errors }, null, 2));
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
