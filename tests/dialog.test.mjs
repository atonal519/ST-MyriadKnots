import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createDialogManager } from '../src/ui/dialog.js';

function fakeDom({ withContextChange = false, viewport } = {}) {
  let uid = 0;
  const mounted = [];
  const documentRef = { activeElement: null, defaultView: viewport };
  class Element {
    constructor({ tag = 'div', classes = [], attrs = {} } = {}) {
      this.uid = ++uid; this.tag = tag; this.classes = new Set(classes); this.attrs = { ...attrs }; this.value = attrs.value ?? '';
      this.handlers = new Map(); this.children = []; this.parent = null; this.removed = false; this.htmlValue = ''; this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    }
    getBoundingClientRect() { return { left: (Number.parseFloat(this.style.left) || 0) - (viewport?.scrollX || 0), top: (Number.parseFloat(this.style.top) || 0) - (viewport?.scrollY || 0) }; }
    focus(options) { documentRef.activeElement = this; this.focused = (this.focused ?? 0) + 1; this.focusOptions = options; }
    select() { this.selected = true; }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    appendChild(child) { return addChild(this, child); }
    remove() { this.removed = true; }
    addEventListener(event, handler) { const list = this.handlers.get(`native:${event}`) ?? []; list.push(handler); this.handlers.set(`native:${event}`, list); }
    fire(event, details = {}) { const fired = { type: event, ...details, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, target: this }; for (let node = this; node; node = node.parent) for (const handler of node.handlers.get(`native:${event}`) ?? []) handler(fired); return fired; }
  }
  const addChild = (parent, child) => { child.parent = parent; parent.children.push(child); return child; };
  const descendants = root => root.children.flatMap(child => [child, ...descendants(child)]);
  const matches = (element, selector) => {
    if (selector.startsWith('#')) return element.attrs.id === selector.slice(1);
    if (selector.startsWith('.')) return element.classes.has(selector.slice(1));
    const attr = selector.match(/^\[([^=\]]+)(?:="?([^"\]]+)"?)?\]$/);
    return Boolean(attr && Object.hasOwn(element.attrs, attr[1]) && (attr[2] == null || String(element.attrs[attr[1]]) === attr[2]));
  };
  const parseInto = (root, html) => {
    root.children = [];
    for (const match of String(html).matchAll(/<(button|input|div)\b([^>]*)>/gi)) {
      const attrs = {};
      for (const item of match[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[item[1]] = item[2] ?? '';
      addChild(root, new Element({ tag: match[1], classes: String(attrs.class || '').split(/\s+/).filter(Boolean), attrs }));
    }
  };
  class Collection {
    constructor(elements = []) { this.elements = elements; }
    get 0() { return this.elements[0]; }
    get length() { return this.elements.length; }
    first() { return new Collection(this.elements.slice(0, 1)); }
    last() { return new Collection(this.elements.slice(-1)); }
    find(selector) { return new Collection(this.elements.flatMap(element => descendants(element).filter(child => matches(child, selector)))); }
    on(event, handler) { for (const element of this.elements) { const list = element.handlers.get(event) ?? []; list.push(handler); element.handlers.set(event, list); } return this; }
    trigger(event) {
      for (const element of this.elements) {
        if (event === 'focus') element.focus();
        else if (event === 'select') element.select();
        const value = typeof event === 'string' ? { type: event, target: element, preventDefault() {} } : event;
        for (const handler of element.handlers.get(value.type) ?? []) handler.call(element, value);
      }
      return this;
    }
    attr(name) { return this.elements[0]?.attrs?.[name]; }
    val(value) { if (value === undefined) return this.elements[0]?.value; for (const element of this.elements) element.value = String(value); return this; }
    html(value) { if (value === undefined) return this.elements[0]?.htmlValue ?? ''; for (const element of this.elements) element.htmlValue = String(value); return this; }
    empty() { return this.html(''); }
    addClass(names) { for (const element of this.elements) for (const name of String(names).split(/\s+/).filter(Boolean)) element.classes.add(name); return this; }
    remove() { for (const element of this.elements) element.removed = true; return this; }
  }
  const $ = value => {
    if (value instanceof Element) return new Collection([value]);
    if (typeof value === 'string' && value.trim().startsWith('<')) {
      const root = new Element({ classes: ['sp-dialog-overlay'], attrs: { id: 'sp-addon-dialog' } }); parseInto(root, value); return new Collection([root]);
    }
    return new Collection([]);
  };
  const shadow = {
    innerHTML: '', activeElement: null,
    appendChild(element) { mounted.push(element); },
    querySelector(selector) { return mounted.findLast(item => !item.removed && matches(item, selector)) ?? null; },
  };
  documentRef.createElement = tag => { const host = new Element({ tag }); host.id = ''; host.attachShadow = () => shadow; return host; };
  const contextListeners = new Set();
  const manager = createDialogManager({ documentRef, $, schedule: callback => callback(), subscribeContextChange: withContextChange ? handler => { contextListeners.add(handler); return () => contextListeners.delete(handler); } : undefined });
  const active = () => mounted.findLast(item => !item.removed && item.attrs.id === 'sp-addon-dialog');
  const find = selector => $(active()).find(selector);
  return { $, documentRef, manager, shadow, mounted, active, find, fireContextChange: () => { for (const handler of [...contextListeners]) handler(); } };
}

test('构画同源确认、提示、输入校验与外部关闭保留 QQJ 生命周期', async () => {
  const h = fakeDom();
  const trigger = { focus(options) { this.focused = (this.focused ?? 0) + 1; this.focusOptions = options; } };
  h.documentRef.activeElement = { shadowRoot: { activeElement: trigger } };

  const cancelled = h.manager.confirm({ title: '删除', body: '确定吗？' });
  assert.equal(h.manager.hasActive(), true);
  h.find('[data-dialog-choice="0"]').trigger('click');
  assert.equal(await cancelled, false);
  assert.equal(trigger.focused, 1); assert.deepEqual(trigger.focusOptions, { preventScroll: true });

  h.documentRef.activeElement = trigger;
  const accepted = h.manager.confirm({ title: '删除', body: '确定吗？' });
  h.find('[data-dialog-choice="1"]').trigger('click');
  assert.equal(await accepted, true);

  const prompted = h.manager.prompt({ title: '另存为', initialValue: ' 草稿 ', validate: value => value ? '' : '请输入名称' });
  const input = h.find('.sp-dialog-input');
  input.val(''); h.find('.sp-dialog-submit').trigger('click');
  assert.match(h.find('.sp-dialog-input-error').html(), /请输入名称/);
  assert.equal(h.manager.hasActive(), true);
  input.val(' 新预设 '); h.find('.sp-dialog-submit').trigger('click');
  assert.equal(await prompted, '新预设');

  const informed = h.manager.info({ title: '说明', body: '帮助', confirmText: '知道了' });
  assert.equal(h.find('[data-dialog-choice]').length, 1);
  h.find('[data-dialog-choice="0"]').trigger('click');
  assert.equal(await informed, true);

  const chosen = h.manager.choose({ title: '选择模式', choices: [{ value: false, label: '否' }, { value: true, label: '是', primary: true }] });
  assert.equal(h.find('[data-dialog-choice]').length, 2);
  h.find('[data-dialog-choice="1"]').trigger('click');
  assert.equal(await chosen, true);

  const declinedMode = h.manager.choose({ title: '普通逐楼', choices: [{ value: false, label: '否' }, { value: true, label: '是' }] });
  h.find('[data-dialog-choice="0"]').trigger('click');
  assert.equal(await declinedMode, false, 'choose 必须保留严格 false，不能把普通逐楼误作关闭');

  const escaped = h.manager.choose({ title: '关闭不执行', choices: [{ value: false, label: '否' }, { value: true, label: '是' }] });
  h.$(h.active()).trigger({ type: 'keydown', key: 'Escape', target: h.active(), preventDefault() {} });
  assert.equal(await escaped, null);

  const outsideChoice = h.manager.choose({ title: '点遮罩关闭', choices: [{ value: false, label: '否' }, { value: true, label: '是' }] });
  h.$(h.active()).trigger('pointerdown').trigger('pointerup').trigger({ type: 'click', target: h.active(), preventDefault() {} });
  assert.equal(await outsideChoice, null);

  const outside = h.manager.prompt({ title: '外部关闭', initialValue: '保留草稿' });
  h.$(h.active()).trigger('pointerdown').trigger('pointerup').trigger({ type: 'click', target: h.active(), preventDefault() {} });
  assert.equal(await outside, null);
  assert.equal(h.manager.hasActive(), false);
});

test('打开新窗结算旧 Promise，closeAll/cancelTop 继续可用', async () => {
  const h = fakeDom();
  const old = h.manager.prompt({ title: '旧窗', initialValue: '未提交草稿' });
  const next = h.manager.confirm({ title: '新窗' });
  assert.equal(await old, null);
  assert.equal(h.manager.cancelTop(), true);
  assert.equal(await next, false);
  const final = h.manager.prompt({ title: '最终窗' });
  assert.equal(h.manager.closeAll(), true);
  assert.equal(await final, null);
});

test('自定义内容沿用同一关闭生命周期，提交失败留窗可重试', async () => {
  const h = fakeDom(); let closed = 0, attempts = 0;
  const content = h.documentRef.createElement('section');
  const pending = h.manager.custom({ title: '裁剪头像', content, onClose: () => { closed += 1; }, submit: async () => { attempts += 1; if (attempts === 1) throw new Error('保存失败'); return 'saved'; } });
  assert.equal(h.find('.sp-dialog-custom')[0].children[0], content);
  assert.equal(h.find('.sp-dialog-cancel').length, 1, '原 custom 默认仍显示取消与确定两个按钮');
  h.find('.sp-dialog-submit').trigger('click'); await new Promise(resolve => setImmediate(resolve));
  assert.match(h.find('.sp-dialog-input-error').html(), /保存失败/); assert.equal(h.manager.hasActive(), true); assert.equal(closed, 0);
  h.find('.sp-dialog-submit').trigger('click'); assert.equal(await pending, 'saved'); assert.equal(closed, 1);

  const guide = h.manager.custom({ title: '千千结使用说明', content: h.documentRef.createElement('section'), confirmText: '关闭', cancelText: '', submit: () => true });
  assert.equal(h.find('.sp-dialog-cancel').length, 0, '显式空 cancelText 的纯说明窗只显示关闭按钮');
  assert.equal(h.find('.sp-dialog-submit').length, 1);
  h.find('.sp-dialog-submit').trigger('click'); assert.equal(await guide, true);
});

test('自定义弹窗可在取消和保存前放置独立操作，点击后保留弹窗且不提交', async () => {
  const h = fakeDom();
  const content = h.documentRef.createElement('textarea');
  content.value = '待编辑';
  let saves = 0;
  const pending = h.manager.custom({
    content, confirmText: '保存', submit: () => { saves++; },
    leadingAction: { label: '恢复默认', onClick: () => { content.value = ''; } },
  });
  const actions = h.find('.sp-dialog-button').elements;
  assert.deepEqual(actions, ['.sp-dialog-leading', '.sp-dialog-cancel', '.sp-dialog-submit'].map(selector => h.find(selector)[0]));
  assert.ok(actions[0].classes.has('sp-dialog-button-secondary'));
  h.find('.sp-dialog-leading').trigger('click');
  assert.equal(content.value, '');
  assert.equal(h.manager.hasActive(), true);
  h.find('.sp-dialog-cancel').trigger('click');
  assert.equal(await pending, null);
  assert.equal(saves, 0);
  const next = h.manager.custom({ content, submit: () => true });
  assert.equal(h.find('.sp-dialog-leading').length, 0);
  h.find('.sp-dialog-submit').trigger('click');
  assert.equal(await next, true);
});

test('自定义表单Enter复用弹窗提交入口，失败保留窗口且只执行一次保存', async () => {
  const h = fakeDom(); let attempts = 0;
  const content = h.documentRef.createElement('form');
  const input = h.documentRef.createElement('input'), textarea = h.documentRef.createElement('textarea');
  content.appendChild(input); content.appendChild(textarea);
  const pending = h.manager.custom({ title: '编辑事件', content, submit: async () => { attempts += 1; if (attempts === 1) throw new Error('保存失败'); return true; } });
  const composing = input.fire('keydown', { key: 'Enter', isComposing: true });
  assert.equal(composing.defaultPrevented, false); assert.equal(attempts, 0, '输入法组合输入不提交');
  const textEnter = textarea.fire('keydown', { key: 'Enter' });
  assert.equal(textEnter.defaultPrevented, false); assert.equal(attempts, 0, '多行文本的 Enter 保留换行');
  const enter = input.fire('keydown', { key: 'Enter' });
  assert.equal(enter.defaultPrevented, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(h.manager.hasActive(), true);
  assert.match(h.find('.sp-dialog-input-error').html(), /保存失败/u);
  h.find('.sp-dialog-submit').trigger('click');
  assert.equal(await pending, true);
  assert.equal(attempts, 2);
});

test('宿主 CHAT_CHANGED 经同源生命周期立即关闭确认窗', async () => {
  const h = fakeDom({ withContextChange: true });
  let selected = 'pending';
  const pending = h.manager.choose({ title: '完全重构', body: '切聊后不可继续', choices: [{ value: false, label: '否' }, { value: true, label: '是' }] }).then(value => { selected = value; return value; });
  h.fireContextChange();
  assert.equal(await pending, null);
  assert.equal(selected, null);
  assert.equal(h.manager.hasActive(), false);
});

test('复制构画实际结构/CSS闭包并映射 QQJ 实色主题', async () => {
  const h = fakeDom();
  const css = h.shadow.innerHTML;
  for (const marker of ['.sp-dialog-overlay', 'background:rgba(0,0,0,.55)', 'align-items:center', '.sp-dialog-sheet', 'box-shadow:var(--sp-shadow)', '.sp-dialog-note', '.sp-dialog-actions', '.sp-dialog-button-secondary', '.sp-dialog-input-error', '.qqj-merge-dialog{display:grid', '.qqj-merge-dialog .qqj-inline-select-trigger', '.qqj-merge-dialog .qqj-inline-select-options[hidden]', 'max-height:min(220px,36dvh)', 'overflow-wrap:anywhere', 'var(--sp-sheet-bg)', 'var(--sp-on-surface)', '--sp-on-primary:var(--qqj-dialog-on-primary,#fff)', 'width:100dvw', 'height:100dvh', '@keyframes sp-wi-fullview-in', 'prefers-reduced-motion:reduce']) assert.match(css, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const sticky = [...css.matchAll(/([^{}]+)\{[^{}]*position:sticky/gu)].map(([, selector]) => selector.trim());
  assert.deepEqual(sticky, ['.qqj-help-search'], '仅教程搜索框吸顶，弹窗底栏与标题仍由布局固定');
  const mobileRoot = css.indexOf('@media(max-width:640px){.sp-root{');
  const clickableOverlay = css.indexOf('.sp-dialog-overlay{');
  assert.ok(mobileRoot >= 0 && mobileRoot < clickableOverlay, '须保持构画原顺序：mobile root none 在前，overlay auto 在后');
  const active = h.manager.confirm({ title: '级联验证' });
  assert.equal(h.active().classes.has('sp-root'), true);
  assert.equal(h.active().classes.has('sp-dialog-overlay'), true, '同一遮罩同时命中两条同权重规则，顺序才决定最终点击能力');
  h.manager.closeAll(); await active;
  h.manager.setAppearance({ mode: 'auto', effectiveTheme: 'night', fixedScale: 1.5 / 0.85, palette: { paper: '#paper', panel: '#panel', ink: '#ink', soft: '#soft', line: '#line', knot: '#knot', onPrimary: '#22282b' }, family: '测试字体', fontCssUrl: 'https://example.invalid/font.css' });
  assert.equal(h.manager.host.style['--qqj-dialog-sheet'], '#panel');
  assert.equal(h.manager.host.style['--qqj-dialog-surface'], '#paper');
  assert.equal(h.manager.host.style['--qqj-dialog-primary'], '#knot');
  assert.equal(h.manager.host.style['--qqj-dialog-on-primary'], '#22282b', '同一 palette 前景 token 传入弹窗按钮');
  assert.equal(h.manager.host.style['--qqj-dialog-scale'], String(1.5 / 0.85));
  assert.equal(h.manager.host.style['--qqj-dialog-font'], '"测试字体"', '编辑窗继承外观已解析字体');
  const fontLinks = () => h.mounted.filter(item => item.attrs?.['data-qqj-dialog-font'] === 'true');
  assert.equal(fontLinks().filter(item => !item.removed).length, 1, '字体样式表挂在弹窗自己的 shadow root');
  const fontLink = fontLinks().find(item => !item.removed);
  assert.equal(fontLink.href, 'https://example.invalid/font.css');
  h.manager.setAppearance({ family: '测试字体', fontCssUrl: 'https://example.invalid/font.css' });
  assert.equal(fontLinks().filter(item => !item.removed).length, 1, '同一字体地址重复同步时复用 link');
  h.manager.setAppearance({ family: '测试字体', fontCssUrl: '' });
  assert.equal(h.manager.host.style['--qqj-dialog-font'], 'system-ui', '清空字体地址后回到弹窗默认字体');
  assert.equal(fontLinks().filter(item => !item.removed).length, 0, '移除字体地址后清掉弹窗 stylesheet link');
  const source = await readFile(new URL('../src/ui/gouhua-dialog-core.js', import.meta.url), 'utf8');
  for (const name of ['prepareDialog', 'mountDialog', 'choose', 'confirm', 'prompt']) assert.match(source, new RegExp(`function ${name}\\(`));
  assert.doesNotMatch(source, /selectMany|selectOne|promptTextarea|promptFields/);
});

test('自定义弹窗提交立即可见忙态，重复确认不多保存，失败恢复后可重试', async () => {
  const h = fakeDom(); let attempts = 0, settle;
  const pending = h.manager.custom({ title: '确认头像', content: h.documentRef.createElement('section'), confirmText: '确认头像',
    submit: async () => { attempts += 1; await new Promise(resolve => { settle = resolve; }); if (attempts === 1) throw new Error('头像保存失败'); return true; } });
  const button = h.find('.sp-dialog-submit');button.trigger('click');
  assert.equal(button[0].disabled, true);assert.equal(button[0].textContent, '处理中…');assert.equal(button[0].attrs['aria-busy'], 'true');
  button.trigger('click');assert.equal(attempts, 1, '原提交入口拒绝重复点击');
  settle();await new Promise(resolve => setImmediate(resolve));
  assert.match(h.find('.sp-dialog-input-error').html(), /头像保存失败/);assert.equal(h.manager.hasActive(), true);
  assert.equal(button[0].disabled, false);assert.equal(button[0].textContent, '确认头像');assert.equal(button[0].attrs['aria-busy'], 'false');
  button.trigger('click');assert.equal(attempts, 2);assert.equal(button[0].disabled, true);settle();assert.equal(await pending, true);
});

test('Escape在模态中被消费，关闭弹窗后不继续冒泡关闭父面板', async () => {
  const h=fakeDom();
  for(const mode of ['overlay','prompt-input']){
    const pending=mode==='overlay'?h.manager.choose({title:'选择',choices:[{value:true,label:'确定'}]}):h.manager.prompt({title:'名称',initialValue:'草稿'});
    let stopped=false,parentOpen=true;
    const event={type:'keydown',key:'Escape',target:h.active(),preventDefault(){},stopPropagation(){stopped=true;}};
    (mode==='overlay'?h.$(h.active()):h.find('.sp-dialog-input')).trigger(event);
    if(!stopped&&!h.manager.hasActive())parentOpen=false;
    assert.equal(await pending,null);assert.equal(stopped,true,mode);assert.equal(parentOpen,true,mode);
  }
});


test('共享弹窗仅在遮罩内按下并松开时外部关闭，跨边界拖选与取消手势保留草稿',async()=>{
 const h=fakeDom(),content=h.documentRef.createElement('section'),pending=h.manager.custom({title:'编辑地点',content,submit:()=>true}),overlay=h.active(),sheet=h.find('.sp-dialog-sheet')[0];
 const fire=(type,target)=>h.$(overlay).trigger({type,target,preventDefault(){}});
 fire('pointerdown',content);fire('pointerup',overlay);fire('click',overlay);assert.equal(h.manager.hasActive(),true,'从内容拖选到外面松手不能关闭');
 fire('pointerdown',overlay);fire('pointerup',sheet);fire('click',overlay);assert.equal(h.manager.hasActive(),true,'跨入弹窗后的共同祖先click也不能关闭');
 fire('pointerdown',overlay);fire('pointercancel',overlay);fire('click',overlay);assert.equal(h.manager.hasActive(),true,'取消的触屏手势不能成为遮罩点击');
 assert.equal(h.find('.sp-dialog-custom')[0].children[0],content);fire('pointerdown',overlay);fire('pointerup',overlay);fire('click',overlay);assert.equal(await pending,null);assert.equal(h.manager.hasActive(),false);
});


test('内部弹窗按可视视口定位并随关闭释放所有视口监听', async () => {
  const win = new EventTarget(), visual = new EventTarget();
  Object.assign(win, { innerWidth: 820, innerHeight: 1180, scrollX: 0, scrollY: 0, visualViewport: visual });
  Object.assign(visual, { width: 820, height: 1180, offsetLeft: 0, offsetTop: 0 });
  const listeners = new Set();
  for (const [label, target] of [['window', win], ['visual', visual]]) {
    const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
    target.addEventListener = (type, listener) => { listeners.add(`${label}:${type}`); add(type, listener); };
    target.removeEventListener = (type, listener) => { listeners.delete(`${label}:${type}`); remove(type, listener); };
  }
  const h = fakeDom({ withContextChange: true, viewport: win });
  assert.equal(listeners.size, 0);
  assert.match(h.shadow.innerHTML, /\.sp-dialog-overlay\{position:absolute;inset:0;width:auto;height:auto;/u);
  assert.match(h.shadow.innerHTML, /max-height:min\(80dvh,100%\)/u);
  const first = h.manager.confirm({ title: '定位' });
  assert.equal(h.manager.host.style.width, '820px');
  assert.equal(h.manager.host.style.height, '1180px');
  assert.equal(listeners.size, 5);
  Object.assign(visual, { width: 400, height: 420, offsetLeft: 30, offsetTop: 70 });
  Object.assign(win, { scrollX: 15, scrollY: 220 });
  visual.dispatchEvent(new Event('resize'));
  assert.equal(h.manager.host.style.width, '400px');
  assert.equal(h.manager.host.style.height, '420px');
  assert.equal(h.manager.host.style.left, '45px');
  assert.equal(h.manager.host.style.top, '290px');
  const replacement = h.manager.prompt({ title: '替换' });
  assert.equal(await first, false);
  assert.equal(listeners.size, 5);
  h.fireContextChange();
  assert.equal(await replacement, null);
  assert.equal(listeners.size, 0);
  const closed = h.manager.confirm({ title: '再次打开' });
  h.manager.closeAll();
  assert.equal(await closed, false);
  assert.equal(listeners.size, 0);
  win.visualViewport = undefined;
  const fallback = h.manager.confirm({ title: '完整视口' });
  assert.equal(h.manager.host.style.width, '820px');
  assert.equal(h.manager.host.style.height, '1180px');
  assert.equal(listeners.size, 3);
  h.manager.cancelTop();
  assert.equal(await fallback, false);
  assert.equal(listeners.size, 0);
});
