import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorageManagementView } from '../src/ui/storage-management-view.js';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { selectedChat } from '../src/solo-target.js';

class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.className = ''; this._text = ''; this.hidden = false; this.disabled = false; this.checked = false; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  fire(name) { return this.listeners[name]?.({ currentTarget: this, target: this }); }
  setAttribute(name, value) { this[name] = String(value); }
  get textContent() { return this._text || this.children.map(node => node.textContent).join(''); }
  set textContent(value) { this._text = String(value); }
}
const documentRef = { createElement: tag => new Node(tag) };
const flatten = node => [node, ...(node.children ?? []).flatMap(flatten)];
const stats = {
  total: { count: 220, bytes: 20 * 1024 * 1024 }, active: { count: 20, bytes: 4 * 1024 * 1024 }, cleanup: { count: 180, bytes: 14 * 1024 * 1024 }, retained: { count: 20, bytes: 2 * 1024 * 1024 },
  breakdown: {
    active: { story: { count: 8, bytes: 1 }, people: { count: 7, bytes: 1 }, runtime: { count: 4, bytes: 1 } },
    cleanup: { story: { count: 80, bytes: 1 }, people: { count: 60, bytes: 1 }, runtime: { count: 40, bytes: 1 } },
  },
};

function fixture() {
  let state = { status: 'idle', stats: null, busy: false, autoEnabled: false, autoPending: false, error: null, trashGc: { status: 'idle', scanned: 0, deleted: 0, failed: 0 } };
  const listeners = new Set(), calls = [];
  const publish = () => { for (const listener of listeners) listener(state); };
  const manager = {
    getState: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async scan() { calls.push('scan'); state = { ...state, status: 'ready', stats }; publish(); return state; },
    async cleanup() { calls.push('cleanup'); state = { ...state, status: 'ready', stats: { ...stats, cleanup: { count: 0, bytes: 0 } } }; publish(); return { status: 'completed', deletedCount: 180, convergedCount: 0, remainingCount: 0 }; },
    async collectExpiredTrash() { calls.push('trashGc'); state = { ...state, trashGc: { status: 'completed', scanned: 64, deleted: 4, failed: 0 } }; publish(); return { status: 'completed', scanned: 64, deleted: 4, failed: 0 }; },
    setAutoEnabled(value) { calls.push(['auto', value]); state = { ...state, autoEnabled: value }; publish(); return state; },
  };
  return { manager, calls, setState(patch) { state = { ...state, ...patch }; publish(); } };
}

test('Android TT 记忆层数仅作建议，统计中可切换本机加速，危险操作仍锁定', async t => {
  mockWindowsTt(t).navigator.userAgentData = { platform: 'Android' };
  const f = fixture(), container = new Node('div');
  f.manager.maintenance = () => assert.fail('选择加速不能启动维护操作');
  const id = '12345678-1234-4123-8123-123456789012';
  f.setState({ chatId: id, rememberedFloors: 510 });
  const view = createStorageManagementView({ manager: f.manager, documentRef });
  view.mount(container); await view.activate();
  const button = label => flatten(container).find(n => n.tag === 'button' && n.textContent.startsWith(label));
  assert.match(container.textContent, /当前聊天已记忆 510 层/);
  assert.equal(selectedChat(), null);
  f.setState({ status: 'scanning', rememberedFloors: 120 });
  assert.match(container.textContent, /当前聊天已记忆 120 层/);
  assert.equal(button('整理同步文件').disabled, true);
  assert.equal(button('加速当前聊天及新分支').disabled, false);
  assert.equal(button('加速当前聊天及新分支').className, button('刷新统计').className);
  assert.equal(button('永久删除所选').className, button('清理旧版本').className);
  await button('加速当前聊天及新分支').fire('click');
  assert.equal(selectedChat(), id);
  assert.equal(button('加速当前聊天及新分支').disabled, true);
  await button('关闭聊天加速').fire('click');
  assert.equal(selectedChat(), null);
  assert.deepEqual(f.calls, []);
  f.setState({ status:'idle' });
  for (let i=0;i<20;i++) { view.deactivate(); await view.activate(); }
  assert.deepEqual(f.calls, []);
  await button('刷新统计').fire('click');
  assert.deepEqual(f.calls, ['scan']);
  view.deactivate();
});

test('TT 首页回收站和记忆任务忙时仍可查看概览和明细，整理与删除入口保持受限', async () => {
  const f = fixture(), container = new Node('div'), calls = [];
  f.setState({ ttHome: true, chatId: null, busy: true, trashGc: { status: 'running' } });
  f.manager.maintenance = async (action, { summaryOnly }) => {
    calls.push([action, summaryOnly]);
    return { files: 12, pages: 3, expiryFiles: 2, usageOnly: true, summaryOnly, manifest: 4096, rows: [] };
  };
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: async () => true });
  view.mount(container); await view.activate();
  const button = label => flatten(container).find(node => node.tag === 'button' && node.textContent.startsWith(label));
  assert.equal(button('查看本机占用').disabled, false);
  assert.equal(button('整理同步文件').disabled, true);
  assert.equal(button('查看各聊天明细').hidden, true);
  await button('整理同步文件').fire('click');
  await button('查看本机占用').fire('click');
  assert.match(container.textContent, /按文件名估算/);
  assert.equal(button('查看各聊天明细').hidden, false);
  await button('查看各聊天明细').fire('click');
  assert.equal(button('永久删除所选').hidden, true);
  assert.deepEqual(calls, [['scan', true], ['scan', false]]);
  f.setState({ ttHome: false, chatId: 'chat-a', trashGc: { status: 'idle' } });
  assert.equal(button('核对聊天与占用').disabled, true);
  assert.equal(button('查看各聊天明细').hidden, true);
  view.deactivate();
});

test('TT 首页重置要求两次确认，输入不匹配、取消、离开和聊天内均不清除', async () => {
  const f = fixture(), container = new Node('div');
  f.setState({ ttHome: true, chatId: null });
  let first = false, answer = '重置', prompts = 0, deleted = 0, leave = false;
  f.manager.maintenance = async (action, { confirmReset }) => {
    assert.equal(action, 'reset');
    for (const step of [1, 2]) if (!await confirmReset({ step, chats: 2, files: 123, preserved: 2 })) return { cancelled: true };
    deleted++;
    return { cleared: 123, preserved: 2 };
  };
  const view = createStorageManagementView({ manager: f.manager, documentRef,
    confirmImpl: ({ body }) => {
      assert.match(body, /2 个聊天存档，共 123 个文件/);
      assert.match(body, /另有 2 个非聊天文件将保留/);
      assert.match(body, /同步配对/);
      return first;
    },
    promptImpl: ({ validate }) => {
      prompts++;
      assert.ok(validate('错误'));
      assert.equal(validate('重置'), '');
      if (leave) view.deactivate();
      return answer;
    },
  });
  view.mount(container); await view.activate();
  const button = flatten(container).find(n => n.tag === 'button' && n.textContent === '重置本机千千结存储');
  assert.equal(button.hidden, false);
  await button.fire('click');
  assert.equal(prompts, 0);
  first = true;
  for (answer of [null, '错误']) await button.fire('click');
  assert.match(container.textContent, /已取消重置/);
  answer = '重置'; leave = true;
  await button.fire('click');
  assert.equal(deleted, 0);
  leave = false;
  await view.activate();
  await button.fire('click');
  assert.match(container.textContent, /重置完成，已清除 123 个文件。已保留 2 个非聊天文件/);
  f.setState({ ttHome: false, chatId: 'chat-a' });
  assert.equal(button.hidden, true);
  await button.fire('click');
  assert.equal(deleted, 1);
  view.deactivate();
});

test('TT 重置失败只显示步骤编号，不泄露聊天内容或将部分删除误报为未删除', async () => {
  const f = fixture(), container = new Node('div');
  f.setState({ ttHome: true, chatId: null });
  let code;
  f.manager.maintenance = async () => { throw Object.assign(Error('sensitive'), { code }); };
  const view = createStorageManagementView({ manager: f.manager, documentRef });
  view.mount(container); await view.activate();
  const button = flatten(container).find(n => n.tag === 'button' && n.textContent === '重置本机千千结存储');
  for (const [i, suffix] of ['TABLES', 'BLOBS', 'KEYS', 'HASH', 'OWNER', 'MARKER', 'DIALOG', 'UNVERIFIED', 'UNKNOWN'].entries()) {
    code = 'QQJ_TT_RESET_' + suffix;
    await button.fire('click');
    assert.match(container.textContent, new RegExp('R0' + (i + 1) + '.*未删除文件'));
    assert.doesNotMatch(container.textContent, /sensitive/);
  }
  code = 'QQJ_TT_RESET_INCOMPLETE';
  await button.fire('click');
  assert.match(container.textContent, /部分文件可能已删除/);
  assert.doesNotMatch(container.textContent, /未删除文件/);
  view.deactivate();
});

test('TT 首页不启动聊天统计，支持整理、查看本机占用并区分忙碌提示', async () => {
  const f = fixture(), container = new Node('div');
  f.setState({ ttHome: true, chatId: null });
  const calls = [];
  f.manager.maintenance = async action => {
    calls.push(action);
    if (calls.length === 1) throw Object.assign(new Error(), { code: 'QQJ_STORAGE_BUSY' });
    if (action === 'compact') return { reduced: 123 };
    return { files: 6, pages: 2, expiryFiles: 1, usageOnly: true, verified: false, manifest: 2048, rows: [] };
  };
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: async () => true });
  view.mount(container); await view.activate();
  const button = label => flatten(container).find(node => node.tag === 'button' && node.textContent.startsWith(label));
  assert.deepEqual(f.calls, []);
  assert.equal(button('清理旧版本'), undefined);
  await button('整理同步文件').fire('click');
  assert.match(container.textContent, /其他任务正在运行/);
  await button('整理同步文件').fire('click');
  assert.match(container.textContent, /减少 123/);
  await button('查看本机占用').fire('click');
  assert.match(container.textContent, /首页仅统计/);
  assert.equal(button('永久删除所选').hidden, true);
  f.setState({ ttHome: false, chatId: 'chat-a' });
  assert.ok(button('核对聊天与占用'));
  assert.doesNotMatch(container.textContent, /首页仅统计/);
  assert.deepEqual(calls, ['compact', 'compact', 'scan']);
  view.deactivate();
});

test('TT 废弃聊天默认不选，现存聊天禁选，取消与离开面板都不删除，确认只传所选身份', async () => {
  const f = fixture(), container = new Node('div'), calls = [];
  const active = { id: 'a', name: '现存', count: 8, bytes: 4096, files: 3, entryBytes: 800, reason: '现存聊天', selectable: false };
  f.manager.maintenance = async (action, options) => {
    calls.push([action, options.selected]);
    if (action === 'scan') return { files: 6, pages: 2, expiryFiles: 1, verified: true, manifest: 2048,
      rows: [active, { ...active, id: 'b', name: '旧档', reason: '', selectable: true }] };
    return { deleted: 1 };
  };
  let answer = false;
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: options => {
    assert.match(options.body, /旧档/); assert.doesNotMatch(options.body, /现存/); return answer;
  } });
  const button = title => flatten(container).find(node => node.tag === 'button' && node.textContent.startsWith(title));
  const choose = async () => {
    await button('核对聊天与占用').fire('click');
    const [candidate, live] = flatten(container).filter(n => n.className === 'qqj-maintenance-item').map(n => n.children[0]);
    assert.equal(live.disabled, true); assert.equal(candidate.checked, false); assert.equal(button('永久删除所选').disabled, true);
    candidate.checked = true; candidate.fire('change');
  };
  view.mount(container); await view.activate();
  assert.deepEqual(calls, []);
  await choose(); await button('永久删除所选').fire('click');
  assert.deepEqual(calls, [['scan', []]]);
  let finish;
  answer = new Promise(resolve => { finish = resolve; });
  const pending = button('永久删除所选').fire('click');
  view.deactivate(); finish(true); await pending;
  assert.equal(calls.length, 1);
  await view.activate(); answer = true; await choose(); await button('永久删除所选').fire('click');
  assert.deepEqual(calls.at(-1), ['delete', ['b']]);
  assert.match(container.textContent, /已永久删除 1/);
  view.deactivate();
});

test('存储面板渲染约数、刷新、自动开关和危险清理确认；忙碌时按钮禁用', async () => {
  const f = fixture(); let confirm = false, confirmOptions = null;
  const container = new Node('div');
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: options => { confirmOptions = options; return confirm; } });
  view.mount(container); await view.activate();
  assert.deepEqual(f.calls, ['scan']);
  let text = container.textContent;
  for (const copy of ['本聊天', '总记录', '当前有效基础数据', '可清理的旧版本', '约 20.00 MiB', '全局默认开启', '每新增 10 个稳定 AI 楼', '100 条', '约 8 MiB']) assert.match(text, new RegExp(copy));
  let nodes = flatten(container), refresh = nodes.find(node => node.tag === 'button' && node.textContent === '刷新统计');
  await refresh.fire('click'); assert.deepEqual(f.calls, ['scan', 'scan']);
  nodes = flatten(container); let clean = nodes.find(node => node.tag === 'button' && node.textContent === '清理旧版本');
  assert.equal(clean.disabled, false);
  await clean.fire('click'); assert.equal(f.calls.includes('cleanup'), false); assert.match(container.textContent, /已取消清理/);
  assert.match(confirmOptions.body, /不可恢复.*有效摘要.*双丝网.*人物资料.*时间事项.*聊天正文保留/);
  nodes = flatten(container); const auto = nodes.find(node => node.tag === 'input'); auto.checked = true; auto.fire('change');
  assert.deepEqual(f.calls.at(-1), ['auto', true]); assert.match(container.textContent, /自动清理已开启/);
  confirm = true; clean = flatten(container).find(node => node.tag === 'button' && node.textContent === '清理旧版本'); await clean.fire('click');
  assert.ok(f.calls.includes('cleanup')); assert.match(container.textContent, /清理完成：删除 180 条/);
  f.setState({ busy: true, stats }); clean = flatten(container).find(node => node.tag === 'button' && node.textContent === '清理旧版本');
  assert.equal(clean.disabled, true);
  f.setState({ busy: false, status: 'scanning' }); nodes = flatten(container);
  refresh = nodes.find(node => node.tag === 'button' && node.textContent === '刷新统计');
  clean = nodes.find(node => node.tag === 'button' && node.textContent === '清理旧版本');
  assert.equal(refresh.disabled, true); assert.equal(clean.disabled, true);
});

test('storage面板提供到期回收站手动清理并显示实际结果', async () => {
  const f = fixture(), container = new Node('div');
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: () => true });
  view.mount(container); await view.activate();
  const button = flatten(container).find(node => node.tag === 'button' && node.textContent === '清理到期回收站');
  await button.fire('click');
  assert.ok(f.calls.includes('trashGc'));
  assert.match(container.textContent, /回收站检查完成：已查 64 项，清理 4 项/u);
  view.deactivate();
});

test('回收站检查期间禁用会触发冲突的存储管理操作', async () => {
  const f = fixture(), container = new Node('div');
  const view = createStorageManagementView({ manager: f.manager, documentRef });
  view.mount(container); await view.activate();
  f.setState({ status: 'trashGc', busy: false, stats });
  const nodes = flatten(container);
  assert.equal(nodes.find(node => node.tag === 'button' && node.textContent === '刷新统计').disabled, true);
  assert.equal(nodes.find(node => node.tag === 'button' && node.textContent === '清理旧版本').disabled, true);
  assert.equal(nodes.find(node => node.tag === 'button' && node.textContent === '清理到期回收站').disabled, true);
  assert.equal(nodes.find(node => node.tag === 'input').disabled, true);
  assert.match(container.textContent, /旧版本清理仅针对本聊天/u);
  assert.match(container.textContent, /回收站记录保留 30 天/u);
  view.deactivate();
});

test('确认弹窗等待期间停用视图，迟到确认不会执行清理或污染新界面', async () => {
  const f = fixture(); let resolveConfirm;
  const container = new Node('div');
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: () => new Promise(resolve => { resolveConfirm = resolve; }) });
  view.mount(container); await view.activate();
  const clean = flatten(container).find(node => node.tag === 'button' && node.textContent === '清理旧版本');
  const pending = clean.fire('click'); view.deactivate(); resolveConfirm(true); await pending;
  assert.equal(f.calls.includes('cleanup'), false);
});

test('未确认永久删除时保留真实不确定性并提示刷新', async () => {
  const f = fixture();
  f.manager.cleanup = async () => ({
    status: 'partial', deletedCount: 0, convergedCount: 0, remainingCount: 180,
    error: Object.assign(new Error('本次未确认永久删除；记录可能已被其他操作移除，或当前后端不支持永久清理。请刷新统计核对。'), { code: 'QQJ_STORAGE_PERMANENT_DELETE_UNAVAILABLE' }),
  });
  const container = new Node('div');
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: () => true });
  view.mount(container); await view.activate();
  const clean = flatten(container).find(node => node.tag === 'button' && node.textContent === '清理旧版本');
  await clean.fire('click');
  assert.match(container.textContent, /未确认永久删除.*刷新统计/u);
});


test('清理前状态变化与部分失败按实际结果显示，不能伪报完成或成功颜色', async () => {
  const f = fixture(), container = new Node('div');
  const view = createStorageManagementView({ manager: f.manager, documentRef, confirmImpl: () => true });
  view.mount(container); await view.activate();
  for (const status of ['uninitialized', 'notReady', 'partial']) {
    f.manager.cleanup = async () => ({ status, deletedCount: 0, remainingCount: 0 });
    await flatten(container).find(node => node.textContent === '清理旧版本').fire('click');
    const result = flatten(container).findLast(node => node.className.startsWith('settings-result'));
    assert.doesNotMatch(result.className, /success/u);
    assert.doesNotMatch(result.textContent, /仍有 0 条|部分完成.*0 条/u);
    assert.match(result.textContent, status === 'uninitialized' ? /尚未建立/u : status === 'notReady' ? /暂不能核对/u : /清理未完成/u);
  }
  f.manager.collectExpiredTrash = async () => ({ status: 'partial', scanned: 2, deleted: 1, failed: 1 });
  await flatten(container).find(node => node.textContent === '清理到期回收站').fire('click');
  assert.doesNotMatch(flatten(container).findLast(node => node.className.startsWith('settings-result')).className, /success/u);
});

test('存储页跨聊天显示回收检查进度，暂停时可刷新统计', async () => {
  const f = fixture(), container = new Node('div');
  const view = createStorageManagementView({ manager: f.manager, documentRef });
  view.mount(container); await view.activate();
  const findButton = label => flatten(container).find(node => node.tag === 'button' && node.textContent === label);
  f.setState({ status: 'ready', trashGc: { status: 'running', scanned: 69370, deleted: 4 } });
  assert.match(container.textContent, /正在检查回收站 · 已查 69370 项，清理 4 项/u);
  assert.equal(findButton('刷新统计').disabled, true);
  f.setState({ trashGc: { status: 'pending', scanned: 69370, deleted: 4 } });
  assert.match(container.textContent, /回收站检查已暂停，将在空闲时继续。已查 69370 项，清理 4 项/u);
  assert.equal(findButton('刷新统计').disabled, false);
  f.setState({ trashGc: { status: 'running', scanned: 69402, deleted: 5 } });
  assert.match(container.textContent, /正在检查回收站 · 已查 69402 项，清理 5 项/u);
  view.deactivate();
});
