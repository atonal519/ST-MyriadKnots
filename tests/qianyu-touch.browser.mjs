// Run separately from npm test with QQJ_PLAYWRIGHT_MODULE and QQJ_CHROMIUM_EXECUTABLE.
// The host's installed Showdown, DOMPurify and jQuery are resolved from QQJ_HOST_NODE_MODULES
// or the parent SillyTavern installation. No real chat, network or persisted data is used.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const hostModules = process.env.QQJ_HOST_NODE_MODULES ?? resolve(root, '../../../../../node_modules');
const browserTools = await import(process.env.QQJ_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.QQJ_PLAYWRIGHT_MODULE).href : 'playwright-core');
const showdown = await readFile(resolve(hostModules, 'showdown/dist/showdown.min.js'), 'utf8');
const purify = await readFile(resolve(hostModules, 'dompurify/dist/purify.es.mjs'), 'utf8');
const jquery = await readFile(resolve(hostModules, '../public/lib/jquery-3.5.1.min.js'), 'utf8');
const fixtureEntry = resolve(root, 'tests/qianyu-touch-fixture.js');
const longReply = [
  ...Array.from({ length: 16 }, (_, index) => '第' + index + '段：守门人留下了铜钥匙。往来的使者应当核对旧记录。'),
  [
    '| 日期 | 地点 | 角色 | 摘要 | 原文 | 线索 | 关系 | 状态 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| 今日 | 城门 | 守门人 | 归还钥匙 | 约好明年归还 | 同一物件 | 可信记录 | 已完成 |'
  ].join('\n'),
  ['```text', '长原文 ' + '0123456789'.repeat(24), '```'].join('\n'),
  '请核对最后一楼原文。'
].join('\n\n');
const fixtureSource = `
import { createPanel } from '../src/ui/panel.js';
import { createDialogManager } from '../src/ui/dialog.js';
import { createQianshiTimelineView } from '../src/ui/qianshi-timeline-view.js';
import { createQianyuView } from '../src/ui/qianyu-view.js';
import { createQianyuMarkdownRenderer } from '../src/ui/qianyu-markdown.js';
import { createQianyuRuntime } from '../src/v3/qianyu/runtime.js';
import { createSettingsStore } from '../src/settings.js';
import DOMPurify from '/purify.mjs';

const settings = createSettingsStore({ extensionSettings: { qianqianjie: { appearanceTheme: 'day' } }, save() {} });
const longReply = ${JSON.stringify(longReply)};
let calls = 0;
const memory = {
  identity: { chatId: 'touch-fixture', rootRevision: 1 }, profileWritable: false,
  rows: [{ ref: 'M1', seq: 1, messageIndex: 0, floorId: 'floor', editable: true,
    memoryId: 'memory', summary: { text: '尚未归还铜钥匙。', source: 'ai' }, raw: [], events: [], positionCount: 0 }],
  people: [], events: [], places: [], stateHistory: [], currentState: []
};
const runtime = createQianyuRuntime({
  identity: () => ({ chatId: 'touch-fixture', hostChatId: 'touch-fixture' }),
  adapterFactory: () => ({
    read: async () => structuredClone(memory),
    previewSelected: async (_scope, entries) => ({ status: 'ready', entries })
  }),
  complete: async () => {
    calls++;
    if (calls === 1) return { content: longReply };
    if (calls === 2) return { tool_calls: [{ id: 'draft-1', type: 'function',
      function: { name: 'propose_edit', arguments: JSON.stringify({
        kind: 'summary', ref: 'M1', from: '尚未归还', to: '已经归还', reason: '原文核对', locationEffect: 'preserve'
      }) }
    }] };
    return { content: '一项摘要修改待确认。' };
  }
});
const quietView = {
  mount(target) { target.textContent = '相邻模块'; },
  activate() { return { status: 'ready' }; }, deactivate() {}
};
const qianyuView = createQianyuView({
  runtime, renderAssistantMarkdown: createQianyuMarkdownRenderer({ showdown: window.showdown, DOMPurify })
});
const dialog = createDialogManager();
document.body.append(dialog.host);
const scene = { id: 'scene', title: '同场准备', description: '两人分工', status: 'occurred', storyTime: '12月1日' };
const effects = [
  { id: 'move', matterId: 'home', title: '准备搬家', description: '整理行李' },
  { id: 'meal', matterId: 'dinner', title: '准备家宴' + 'GuestList'.repeat(5), description: '邀请亲友' },
].slice(0, innerWidth === 320 ? 2 : 1).map(item => ({ ...item, narrativeEventId: scene.id, updatesMatter: true, status: 'inProgress' }));
const snapshot = { identity: { qqjChatId: 'fixture' }, status: 'ready', events: [scene, ...effects],
  matters: effects.map(item => ({ ...item, currentEventId: item.id, recordIds: [item.id] })),
  timeline: { segments: [{ id: 'month', groups: [{ id: 'day', day: '1日', period: '12月', eventIds: ['scene'] }] }] },
  diagnostics: { anomalyFloors: [{ floorId: 'first', messageIndex: 1, eventIds: ['scene'], reasons: ['待核对'] }] } };
const writes = [];
const qianshiTimelineView = createQianshiTimelineView({ dialog, runtime: {
  getState: () => ({ status: 'ready' }), getQianshiSnapshot: () => snapshot, subscribe() {},
  prepareQianshiHistory() {}, startQianshiHistory() {}, stopQianshiHistory() {}, canEditQianshiEventText: () => true,
  editQianshiEventText: input => writes.push(input), deleteQianshiEvent: input => writes.push(input),
  setQianshiMatterStatus({ matterId, status }) {
    writes.push({ matterId, status });
    snapshot.matters.find(item => item.matterId === matterId).status = status;
  }
} });
const panel = createPanel({
  settings, v3FoundationView: quietView, peopleProfilesView: quietView,
  qianshiTimelineView, qianchuangView: quietView,
  storageManagementView: quietView, qianyuView
});
document.body.append(panel.host);
document.querySelector('#open').addEventListener('click', event => panel.show(event.currentTarget));
window.fixture = { panel, runtime, writes, get calls() { return calls; } };
`;
const built = await build({
  configFile: false, root, logLevel: 'silent',
  plugins: [{ name: 'qianyu-touch-fixture', resolveId(id) {
    if (id === fixtureEntry) return id;
    if (id === '/purify.mjs') return { id, external: true };
  }, load(id) { if (id === fixtureEntry) return fixtureSource; } }],
  build: { write: false, minify: false, lib: { entry: fixtureEntry, formats: ['es'] } },
});
const fixtureJs = (Array.isArray(built) ? built[0] : built).output.find(item => item.type === 'chunk' && item.isEntry).code;
const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;font-family:sans-serif}#open{position:fixed;top:1px;right:1px}#host-input{position:fixed;bottom:1px;left:40px;width:180px;height:32px} </style>
<button id="open">打开千千结</button><textarea id="host-input" aria-label="宿主输入"></textarea>
<script src="/jquery.js"></script><script src="/showdown.js"></script><script type="module" src="/fixture.js"></script></html>`;
const origin = 'https://qqj-fixture.invalid';
const resources = new Map([
  ['/', ['text/html; charset=utf-8', html]],
  ['/showdown.js', ['text/javascript', showdown]],
  ['/jquery.js', ['text/javascript', jquery]],
  ['/purify.mjs', ['text/javascript', purify]],
  ['/fixture.js', ['text/javascript', fixtureJs]],
]);
let browser;
const errors = [];
try {
  browser = await browserTools.chromium.launch({
    headless: true, executablePath: process.env.QQJ_CHROMIUM_EXECUTABLE,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  for (const width of [320, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    page.on('console', message => { if (message.type() === 'error') { errors.push(message.text()); console.error(message.text()); } });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || !resources.has(url.pathname)) {
        if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
        errors.push('意外浏览器请求 ' + url.href); return route.abort();
      }
      const [contentType, body] = resources.get(url.pathname);
      await route.fulfill({ contentType, body });
    });
    const cdp = await page.context().newCDPSession(page);
    await page.goto(origin);
    await page.waitForFunction(() => window.fixture);
    const host = page.locator('#qqj-panel-host');
    const selectTab = tab => host.locator('[data-tab="' + tab + '"]');
    const currentTab = () => host.locator('.tab[aria-selected="true"]').getAttribute('data-tab');
    const modelCalls = () => page.evaluate(() => window.fixture.calls);
    const input = host.locator('.qqj-qianyu-input');
    const transcript = host.locator('.qqj-qianyu-transcript');
    const table = transcript.locator('table');
    const code = transcript.locator('pre');
    const scroll = (element, axis) => element.evaluate((node, axis) => ({ offset: node[axis === 'x' ? 'scrollLeft' : 'scrollTop'], available: axis === 'x' ? node.scrollWidth - node.clientWidth : node.scrollHeight - node.clientHeight }), axis);
    async function swipe(element, dx, dy) {
      const box = await element.boundingBox();
      assert.ok(box && box.width > Math.abs(dx) + 8 && box.height > Math.abs(dy) + 8, JSON.stringify({ box, dx, dy }));
      const x = box.x + box.width / 2 - dx / 2;
      const y = box.y + box.height / 2 - dy / 2;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let step = 1; step <= 8; step++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * step / 8, y: y + dy * step / 8 }] });
        await new Promise(resolve => setTimeout(resolve, 24));
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await page.locator('#open').tap();
    await selectTab('qianshi').tap();
    await host.locator('.qqj-qianshi-event-summary').tap();
    const dialog = page.locator('#qqj-dialog-host');
    const menu = (scope, id) => scope.locator('[data-qianshi-event-id="' + id + '"]');
    const effectIds = width === 320 ? ['move', 'meal'] : ['move'];
    async function checkTriggers(scope) {
      for (const id of ['scene', ...effectIds]) {
        const trigger = menu(scope, id).locator('summary');
        await trigger.scrollIntoViewIfNeeded();
        const hit = await trigger.evaluate(node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return node.getRootNode().elementFromPoint(x + width / 2, y + height / 2)?.closest('details')?.dataset.qianshiEventId;
        });
        assert.equal(hit, id, width + 'px 菜单命中 ' + id);
        if (id !== 'scene') assert.ok(await trigger.evaluate(node => {
          const box = node.getBoundingClientRect();
          const title = node.closest('[data-effect-event-id]').querySelector('.qqj-qianshi-event-title');
          return box.width >= 36 && box.height >= 36 && title.scrollWidth <= title.clientWidth + 1
            && title.getBoundingClientRect().right < box.left;
        }), width + 'px 进展标题换行并给菜单留足触摸空间');
      }
    }
    await checkTriggers(host);
    const move = menu(host, 'move');
    await move.locator('summary').tap();
    await move.getByText('修改状态', { exact: true }).tap();
    assert.equal(await dialog.locator('.qqj-qianshi-status-intro').textContent(), '整件事：准备搬家');
    await dialog.locator('input[value="completed"]').tap();
    await dialog.getByRole('button', { name: '保存', exact: true }).tap();
    await host.locator('[data-effect-event-id="move"] .status-completed').waitFor();
    assert.equal(await host.locator('[data-effect-event-id] .status-inProgress').count(), effectIds.length - 1);
    await host.getByRole('button', { name: '关联诊断' }).tap();
    await dialog.locator('.qqj-qianshi-anomaly-floor > summary').tap();
    await checkTriggers(dialog);
    const target = menu(dialog, effectIds.at(-1));
    await target.locator('summary').tap();
    await target.getByText('删除', { exact: true }).tap();
    assert.match(await dialog.locator('.sp-dialog-body').textContent(), width === 320 ? /家宴.*这条进展？\s*邀请亲友/u : /搬家.*这条进展？\s*整理行李/u);
    await dialog.getByRole('button', { name: '取消', exact: true }).tap();
    await dialog.getByRole('button', { name: '关闭', exact: true }).tap();
    assert.deepEqual(await page.evaluate(() => window.fixture.writes), [{ matterId: 'home', status: 'completed' }]);
    console.log(width + 'px 千事触屏菜单通过');
    await selectTab('qianyu').tap();
    assert.equal(await currentTab(), 'qianyu');
    assert.equal(await modelCalls(), 0);
    await input.tap();
    assert.equal(await host.evaluate(node => node.shadowRoot.activeElement?.classList.contains('qqj-qianyu-input')), true);
    await input.fill('请查铜钥匙的旧记录');
    await host.getByRole('button', { name: '发送', exact: true }).tap();
    await page.waitForFunction(() => window.fixture.calls === 1 || window.fixture.runtime.getState().error);
    assert.equal(await page.evaluate(() => window.fixture.runtime.getState().error), '');
    await transcript.locator('.assistant').waitFor();
    assert.equal(await table.count(), 1, await transcript.textContent());
    assert.equal(await code.count(), 1, await transcript.textContent());
    assert.equal(await modelCalls(), 1);
    assert.equal(await input.inputValue(), '');
    assert.match(await transcript.locator('.user').textContent(), /请查铜钥匙的旧记录/u);

    // Native vertical scroll consumes a touch drag without changing the module.
    const beforeVertical = await scroll(transcript, 'y');
    assert.ok(beforeVertical.available > 100 && beforeVertical.offset > 100, JSON.stringify(beforeVertical));
    await swipe(transcript, 0, 155);
    await page.waitForFunction(before => window.fixture.panel.root.querySelector('.qqj-qianyu-transcript').scrollTop < before - 20, beforeVertical.offset);
    assert.equal(await currentTab(), 'qianyu');

    // Wide Markdown elements retain their own native horizontal scroll.
    for (const element of [table, code]) {
      await element.scrollIntoViewIfNeeded();
      const before = await scroll(element, 'x');
      assert.ok(before.available > 80, JSON.stringify(before));
      await swipe(element, -100, 0);
      const handle = await element.elementHandle();
      await page.waitForFunction(({ node, offset }) => node.scrollLeft > offset + 10, { node: handle, offset: before.offset });
      await handle.dispose();
      const after = await scroll(element, 'x');
      assert.ok(after.offset > before.offset + 10, JSON.stringify({ before, after }));
      assert.equal(await currentTab(), 'qianyu');
    }

    await input.tap();
    assert.equal(await host.evaluate(node => node.hidden), false);
    await host.getByRole('button', { name: '关闭' }).tap();
    assert.equal(await host.evaluate(node => node.hidden), true);
    await page.locator('#open').tap();
    await table.waitFor();
    assert.equal(await modelCalls(), 1);
    await page.locator('#host-input').tap();
    assert.equal(await host.evaluate(node => node.hidden), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'host-input');
    await page.locator('#open').tap();
    await table.waitFor();

    // A horizontal gesture on ordinary reply text still switches to the adjacent module.
    const paragraph = transcript.locator('.assistant p').last();
    await paragraph.scrollIntoViewIfNeeded();
    await swipe(paragraph, 100, 0);
    assert.equal(await currentTab(), 'people');
    await selectTab('qianyu').tap();
    assert.equal(await currentTab(), 'qianyu');
    assert.equal(await page.evaluate(() => window.fixture.runtime.getState().messages.length), 2);
    assert.equal(await table.count(), 1, '切回千语后应重新渲染所保留的对话');
    assert.equal(await modelCalls(), 1);

    await input.tap();
    await input.fill('更正摘要里钥匙的归还状态');
    await host.getByRole('button', { name: '发送', exact: true }).tap();
    const confirm = host.getByRole('button', { name: '确认保存（1项）' });
    await confirm.waitFor();
    assert.ok(await confirm.isEnabled());
    await selectTab('people').tap();
    await selectTab('qianyu').tap();
    assert.equal(await currentTab(), 'qianyu');
    assert.equal(await confirm.count(), 1);
    assert.ok(await confirm.isEnabled());
    assert.match(await transcript.locator('.qqj-qianyu-item > .qqj-qianyu-after').textContent(), /已经归还/u);
    assert.equal(await table.count(), 1);
    assert.equal(await modelCalls(), 3, '重挂载不发起模型请求');
    await page.close();
    console.log(width + 'px 千语触屏冒烟通过');
  }
  assert.deepEqual(errors, []);
} finally { await browser?.close(); }
