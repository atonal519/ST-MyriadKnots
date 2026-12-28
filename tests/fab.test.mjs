import test from 'node:test';
import assert from 'node:assert/strict';
import { createFab } from '../src/ui/fab.js';

class FakeButton {
  constructor() { this.events = {}; this.attributes = {}; this.classes = new Set(); this.captured = []; this.released = []; }
  addEventListener(name, handler) { (this.events[name] ||= []).push(handler); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  setPointerCapture(id) { this.captured.push(id); }
  releasePointerCapture(id) { this.released.push(id); }
  get classList() { return { toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name), contains: name => this.classes.has(name) }; }
  async fire(name, values = {}) {
    const event = { type: name, pointerId: 1, clientX: 0, clientY: 0, prevented: false, preventDefault() { this.prevented = true; }, ...values };
    for (const handler of this.events[name] || []) await handler(event);
    return event;
  }
}

function harness({ width = 1000, height = 800, saved = null, stored = new Map(), visualViewport } = {}) {
  const button = new FakeButton();
  const root = { html: '', querySelector: selector => selector === 'button' ? button : null, set innerHTML(value) { this.html = value; }, get innerHTML() { return this.html; } };
  const host = {
    attributes: {}, style: { setProperty(name, value) { this[name] = value; } }, shadowRoot: null,
    setAttribute(name, value) { this.attributes[name] = String(value); },
    attachShadow() { this.shadowRoot = root; return root; },
    getBoundingClientRect() { return { left: Number.parseFloat(this.style.left) || 100, top: Number.parseFloat(this.style.top) || 100 }; },
  };
  if (saved) stored.set('qqj-fab-pos', JSON.stringify(saved));
  const writes = [];
  const storage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => { writes.push([key, value]); stored.set(key, value); } };
  const listeners = {};
  const windowRef = { visualViewport, innerWidth: width, innerHeight: height, localStorage: storage, matchMedia: query => ({ matches: windowRef.innerWidth <= 640 && query.includes('640') }), addEventListener: (name, fn) => { listeners[name] = fn; }, removeEventListener: name => { delete listeners[name]; } };
  const documentRef = { createElement: () => host };
  let clicks = 0;
  const fab = createFab({ documentRef, windowRef, storage, onClick: () => { clicks += 1; } });
  return { fab, host, button, root, stored, writes, listeners, windowRef, get clicks() { return clicks; } };
}

test('悬浮球使用构画同款视觉 token、独立位置和真实忙灯', () => {
  const h = harness({ saved: { x: 980, y: 790 } });
  assert.equal(h.host.id, 'qqj-fab-host'); assert.equal(h.host.style.left, '964px'); assert.equal(h.host.style.top, '764px');
  for (const token of ['width:36px', 'height:36px', 'background:transparent', '1.5px solid', 'z-index:2000000', 'right:60px', 'right:58px', 'width:24px', 'height:24px', '1.4s ease-in-out infinite', '0 0 28px', 'prefers-reduced-motion']) assert.match(h.root.innerHTML, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(h.root.innerHTML, /button\{[^}]*background:var\(--qqj-fab-surface\)/, '悬浮球在所有主题下保持透明底');
  assert.doesNotMatch(h.root.innerHTML, /--SmartTheme(?:Quote|Body)Color/, 'FAB 使用统一解析后的实色 palette，不绕过透明回退');
  assert.match(h.root.innerHTML, /stroke-width="1\.8"/);
  h.fab.setAppearance({ mode: 'auto', effectiveTheme: 'night', scale: 1.5, palette: { knot: '#resolved-knot', ink: '#resolved-ink', panel: '#resolved-panel' } });
  assert.equal(h.host.style['--qqj-ui-scale'], '1.5');
  assert.equal(h.host.style.left, '964px', '界面放大后悬浮球仍按固定36px约束边界');
  assert.equal(h.host.style.top, '764px');
  assert.equal(h.host.style['--qqj-fab-primary'], '#resolved-knot'); assert.equal(h.host.style['--qqj-fab-ink'], '#resolved-ink');
  assert.equal(h.host.style['--qqj-fab-surface'], '#resolved-panel');
  assert.equal(h.button.attributes['aria-busy'], 'false');
  assert.equal(h.fab.setBusy(true), true); assert.equal(h.button.classList.contains('busy'), true); assert.equal(h.button.attributes['aria-busy'], 'true');
  assert.equal(h.fab.setBusy(false), false); assert.equal(h.button.classList.contains('busy'), false); assert.equal(h.button.attributes['aria-busy'], 'false');
});

test('悬浮球区分点击和 5px 以上拖动，保存桌面位置并完整收尾 pointercancel', async () => {
  const h = harness();
  await h.button.fire('pointerdown', { pointerId: 7, clientX: 100, clientY: 100 });
  await h.button.fire('pointermove', { pointerId: 7, clientX: 110, clientY: 112 });
  await h.button.fire('pointerup', { pointerId: 7 });
  assert.deepEqual(JSON.parse(h.stored.get('qqj-fab-pos')), { x: 110, y: 112 }); assert.deepEqual(h.button.released, [7]);
  const suppressed = await h.button.fire('click'); assert.equal(suppressed.prevented, true); assert.equal(h.clicks, 0);
  await h.button.fire('click'); assert.equal(h.clicks, 1);

  await h.button.fire('pointerdown', { pointerId: 8, clientX: 110, clientY: 112 });
  await h.button.fire('pointermove', { pointerId: 8, clientX: 130, clientY: 132 });
  await h.button.fire('pointercancel', { pointerId: 8 });
  assert.deepEqual(h.button.released, [7, 8]);
  assertPosition(h, 110, 112);
  assert.equal(h.writes.length, 1);
  const cancelledClick = await h.button.fire('click'); assert.equal(cancelledClick.prevented, true); assert.equal(h.clicks, 1);
});

async function drag(h, x, y) {
  const { left, top } = h.host.getBoundingClientRect();
  await h.button.fire('pointerdown', { clientX: left, clientY: top });
  await h.button.fire('pointermove', { clientX: x, clientY: y });
  await h.button.fire('pointerup');
}

function assertPosition(h, x, y) {
  assert.equal(h.host.style.left, `${x}px`);
  assert.equal(h.host.style.top, `${y}px`);
  assert.equal(h.host.style.right, 'auto');
}

test('手机与旧桌面位置独立保存，刷新和跨断点往返恢复各自位置', async () => {
  const h = harness({ width: 390, height: 700, saved: { x: 12, y: 34 } });
  assert.equal(h.host.style.left, '');
  assert.equal(h.host.style.right, '58px');
  assert.equal(h.host.style.top, 'calc(100dvh - 100px - 44px)');
  await drag(h, 320, 620);
  assert.deepEqual(JSON.parse(h.stored.get('qqj-fab-pos')), { x: 12, y: 34 });
  assert.equal(h.writes.length, 1);
  h.fab.destroy();

  const fresh = harness({ width: 390, height: 700, stored: h.stored });
  assertPosition(fresh, 320, 620);
  fresh.windowRef.innerWidth = 641;
  fresh.listeners.resize();
  assertPosition(fresh, 12, 34);
  await drag(fresh, 512, 534);
  assert.deepEqual(JSON.parse(fresh.stored.get('qqj-fab-pos')), { x: 512, y: 534 });
  fresh.windowRef.innerWidth = 640;
  fresh.listeners.resize();
  assertPosition(fresh, 320, 620);
  assert.equal(fresh.writes.length, 1);
  assertPosition(harness({ stored: h.stored }), 512, 534);
  assertPosition(harness({ width: 390, stored: h.stored }), 320, 620);
});

test('短视口只限制当前显示，恢复尺寸后回到原拖动位置', async () => {
  const h = harness({ width: 390, height: 700 });
  await drag(h, 120, 600);
  h.windowRef.innerWidth = 70;
  h.windowRef.innerHeight = 90;
  h.fab.onResize();
  assertPosition(h, 34, 54);
  h.fab.restore();
  h.fab.setAppearance({ scale: 1.5 });
  assertPosition(h, 34, 54);
  const fresh = harness({ width: 70, height: 90, stored: h.stored });
  assertPosition(fresh, 34, 54);
  for (const page of [h, fresh]) {
    page.windowRef.innerWidth = 1000;
    page.windowRef.innerHeight = 800;
    page.fab.onResize();
    assert.equal(page.host.style.left, '');
    assert.equal(page.host.style.right, '60px');
    assert.equal(page.host.style.top, 'calc(100dvh - 80px - 44px)');
    page.windowRef.innerWidth = 390;
    page.windowRef.innerHeight = 700;
    page.fab.onResize();
    assertPosition(page, 120, 600);
  }
  assert.equal(h.writes.length, 1);
  assert.deepEqual(fresh.writes, []);
});

test('桌面缩窗和键盘改变可见区域时只临时限制位置，销毁后解绑', () => {
  const visual = Object.assign(new EventTarget(), { width: 900, height: 700 });
  const h = harness({ visualViewport: visual, saved: { x: 850, y: 650 } });
  visual.width = 740;
  visual.height = 320;
  visual.dispatchEvent(new Event('resize'));
  assertPosition(h, 704, 284);
  visual.offsetTop = 30;
  visual.dispatchEvent(new Event('scroll'));
  assertPosition(h, 704, 314);
  Object.assign(visual, { width: 900, height: 700, offsetTop: 0 });
  visual.dispatchEvent(new Event('resize'));
  assertPosition(h, 850, 650);
  h.fab.destroy();
  visual.height = 200;
  visual.dispatchEvent(new Event('resize'));
  visual.dispatchEvent(new Event('scroll'));
  assertPosition(h, 850, 650);
  assert.deepEqual(h.writes, []);
});
