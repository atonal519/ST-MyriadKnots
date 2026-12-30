import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_PROCESSING_PROMPT, resolveSharedProcessingPrompt } from '../src/shared-processing-prompt.js';
import { createPromptsSettings } from '../src/ui/settings/prompts-settings.js';
import { createAppearanceSettings } from '../src/ui/settings/appearance-settings.js';
import { createVectorApiClient, resolveVectorConfig, VECTOR_DEFAULT_URL, VECTOR_DEFAULT_MODEL } from '../src/vector-api.js';
import { createApiSettings } from '../src/ui/settings/api-settings.js';
import { createVectorApiSettings } from '../src/ui/settings/vector-api-settings.js';
import { createVectorIndex, VECTOR_INDEX_ID } from '../src/v3/vector-index.js';
import { createVectorAutoUpdater } from '../src/v3/vector-auto-update.js';
import { sha256 } from '../src/identity.js';
import { createSettingsStore } from '../src/settings.js';
import { createApiResolver, createTaskRouter } from '../src/api-routing.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { createQianyuRuntime } from '../src/v3/qianyu/runtime.js';
import { DEFAULT_EXTRACTOR_GUIDANCE } from '../src/v3/extractor.js';
import { DEFAULT_CSE_GUIDANCE } from '../src/v3/cse-engine.js';
import { DEFAULT_PROFILE_GUIDANCE } from '../src/v3/people-workspace.js';

class Node {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.events = {}; this.className = ''; this.id = '';
    this.open = false; this.checked = false; this.disabled = false; this.value = ''; this.type = '';
    this.placeholder = ''; this.min = ''; this.max = ''; this.step = ''; this.attributes = {}; this._text = '';
  }
  append(...nodes) { for (const node of nodes) { this.children.push(node); if (node instanceof Node) node.parentNode = this; } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, handler) { (this.events[name] ||= []).push(handler); }
  async fire(name, overrides = {}) { for (const handler of this.events[name] || []) await handler({ currentTarget: this, target: this, stopPropagation() {}, preventDefault() {}, ...overrides }); }
  focus(options) { this.focusOptions = options; documentRef.activeElement = this; }
  getRootNode() { return documentRef; }
  contains(target) { return target === this || this.descendants().includes(target); }
  closest(selector) { for (let node = this; node; node = node.parentNode) if (selector.startsWith('.') && node.className.split(' ').includes(selector.slice(1))) return node; return null; }
  getBoundingClientRect() { return this.rect ?? { top: 0, bottom: 100, height: 100 }; }
  get classList() { return { add: c => { if (!this.className.split(' ').includes(c)) this.className = `${this.className ? `${this.className} ` : ''}${c}`; }, remove: c => { this.className = this.className.split(' ').filter(value => value && value !== c).join(' '); }, contains: c => this.className.split(' ').includes(c) }; }
  get textContent() { return this._text || this.children.map(child => child?.textContent ?? '').join(''); }
  set textContent(value) { this._text = String(value); }
  descendants() { return this.children.flatMap(child => child instanceof Node ? [child, ...child.descendants()] : []); }
  find(predicate) { return this.descendants().find(predicate); }
  findAll(predicate) { return this.descendants().filter(predicate); }
}
const documentRef = { activeElement: null, createElement: tag => new Node(tag) };
const promptSettings=settings=>({...settings,processingPrompt:settings.processingPrompt??(()=>settings.get().processingPrompt??'')});
const flush = () => new Promise(resolve => setImmediate(resolve));
const fieldControl = (node, label) => {
  const field = node.find(n => n.tagName === 'label' && n.children[0]?.textContent === label)?.children[1];
  if (field) return field;
  const role = ({ '分析API（建议高质模型）': '分析 API', '摘要API（建议快速模型）': '摘要 API', '召回API（默认跟随摘要）': '召回 API' })[label];
  return role ? node.find(n => n.className === 'qqj-api-purpose' && n.children[0]?.textContent === role)?.children[1]?.children[0] : undefined;
};
const createSiblingApiSettings = options => {
  let editor;
  const api = createApiSettings({ ...options, customImpl: value => { editor = value.content; return new Promise(() => {}); } }), vector = createVectorApiSettings({ ...options, open: options.vectorOpen });
  const node = documentRef.createElement('div'); node.append(api.node, vector.node);
  return { node, getApiEditor: () => editor, dispose() { api.dispose?.(); vector.dispose(); } };
};
const inlineTrigger = control => control.find(n => n.className.split(' ').includes('qqj-inline-select-trigger'));
const chooseInline = async (control, value) => {
  await inlineTrigger(control).fire('click');
  const option = control.find(n => n.attributes['data-value'] === value);
  assert.ok(option, `缺少内联选项 ${value}`);
  await option.fire('click');
};
const focusInline = control => inlineTrigger(control).fire('focus');

test('提示词模块字段 change 即持久化', () => {
  const patches = [];
  const settings = { get: () => ({}), wrappers: () => ({ keepTags: 'content', extraTags: '' }), updateWrappers: patch => patches.push(patch), update: patch => { patches.push(patch); return patch; } };
  const { node } = createPromptsSettings({ settings:promptSettings(settings), documentRef });
  const wrappers = node.find(n => n.id === 'qqj-settings-wrappers');
  assert.ok(wrappers); assert.equal(wrappers.open, false);
  assert.equal(wrappers.children[0].textContent, '包裹符');
  assert.match(node.children[1].className, /settings-drawer-list/);
  const keep = fieldControl(wrappers, '保留包裹符');
  keep.value = 'content,summary'; keep.fire('change');
  assert.deepEqual(patches.at(-1), { keepTags: 'content,summary' });
  const clean = fieldControl(wrappers, '清洗包裹符');
  clean.value = 'think,reasoning'; clean.fire('change');
  assert.deepEqual(patches.at(-1), { extraTags: 'think,reasoning' });
  assert.equal(fieldControl(node, '通用附加提示词'), undefined, '退役入口不得继续显示');
});

test('包裹面板只保存编辑字段，宿主保存回显保留正在输入内容并在销毁时释放', async () => {
  const ext = { qianqianjie: { sourceKeepTags: 'content' }, 'schedule-planner': { extraTags: 'think', processingPrompt:'' } };
  let saves = 0;
  const settings = createSettingsStore({ extensionSettings: ext, save() { saves++; } });
  const listeners = new Set();
  const view = createPromptsSettings({ settings:promptSettings(settings), documentRef, subscribeSettingsChange: listener => { listeners.add(listener); return () => listeners.delete(listener); } });
  const keep = fieldControl(view.node, '保留包裹符'), extra = fieldControl(view.node, '清洗包裹符');
  assert.equal(keep.value, 'content'); assert.equal(extra.value, 'think');
  assert.equal(view.node.find(n => n.id === 'qqj-settings-wrappers').children[1].children[0].textContent, '白鳥系列插件全部共享');
  assert.match(view.node.textContent, /逗号.*content,orange.*自动保存/);
  ext['schedule-planner'].bodyWrappers.extraTags = '[[...]]';
  keep.value = 'CONTENT，正文'; await keep.fire('change');
  assert.deepEqual(settings.wrappers(), { keepTags: 'content,正文', extraTags: '[[...]]' }, '不以面板旧的另一个字段覆盖外部编辑');
  extra.focus(); extra.value = '正在输入';
  for (const listener of listeners) listener();
  assert.equal(keep.value, 'content,正文'); assert.equal(extra.value, '正在输入');
  documentRef.activeElement = null; await extra.fire('blur');
  assert.equal(extra.value, '[[...]]');
  extra.value = ''; await extra.fire('change');
  assert.equal(settings.wrappers().extraTags, ''); assert.equal(saves, 2);
  view.dispose(); assert.equal(listeners.size, 0);
});

test('包裹符输入后可直接关面板，宿主回显和重开保持两个插件的最新值', async () => {
  const ext = { 'schedule-planner': { processingPrompt: '' } };
  let saved, saves = 0, refresh;
  const settings = createSettingsStore({ extensionSettings: ext, save() { saved = JSON.stringify(ext); saves++; } });
  const view = createPromptsSettings({ settings, documentRef, subscribeSettingsChange: handler => { refresh = handler; } });
  const keep = fieldControl(view.node, '保留包裹符'), extra = fieldControl(view.node, '清洗包裹符');
  const shared = ext['schedule-planner'].bodyWrappers;
  keep.focus();
  keep.value = 'content，<orange></orange>，<正文>…</正文>';
  await keep.fire('input');
  assert.equal(shared.keepTags, 'content,orange,正文');
  shared.extraTags = 'think';
  refresh();
  assert.equal(extra.value, 'think');
  assert.equal(keep.value, 'content，<orange></orange>，<正文>…</正文>');
  await keep.fire('change');
  assert.equal(saves, 1);
  documentRef.activeElement = null;
  await keep.fire('blur');
  assert.equal(keep.value, 'content,orange,正文');
  extra.value = 'think,[[...]]';
  await extra.fire('input');
  view.dispose();
  const reopened = createSettingsStore({ extensionSettings: JSON.parse(saved) });
  assert.deepEqual(reopened.wrappers(), { keepTags: 'content,orange,正文', extraTags: 'think,[[...]]' });
});

test('包裹符半截标签和无效项可原地更正，清空后重开显示空值', async () => {
  const ext = {};
  const settings = createSettingsStore({ extensionSettings: ext });
  let refresh;
  const open = store => createPromptsSettings({ settings: store, documentRef, subscribeSettingsChange: handler => { refresh = handler; } });
  const view = open(settings), keep = fieldControl(view.node, '保留包裹符');
  for (const value of ['<cont', 'content,<orange></other>', 'content,</bad>']) {
    keep.value = value;
    await keep.fire('input');
    await keep.fire('change');
    await keep.fire('blur');
    refresh();
    assert.equal(settings.wrappers().keepTags, 'content');
    assert.equal(keep.value, value);
    assert.equal(keep.attributes['aria-invalid'], 'true');
  }
  keep.value = 'content、正文';
  await keep.fire('input', { isComposing: true });
  assert.equal(settings.wrappers().keepTags, 'content');
  await keep.fire('compositionend');
  assert.equal(settings.wrappers().keepTags, 'content,正文');
  keep.value = '';
  await keep.fire('input');
  view.dispose();
  const reopened = open(createSettingsStore({ extensionSettings: JSON.parse(JSON.stringify(ext)) }));
  const blank = fieldControl(reopened.node, '保留包裹符');
  assert.equal(blank.value, '');
  assert.match(blank.placeholder, /未设置/);
  reopened.dispose();
});

test('逐字改写包裹符时共享区保留完整值，关闭面板提交最后一版', async () => {
  const ext = { 'schedule-planner': { processingPrompt: '', bodyWrappers: { keepTags: 'content,orange', extraTags: '' } } };
  let saves = 0;
  const settings = createSettingsStore({ extensionSettings: ext, save() { saves++; } });
  const view = createPromptsSettings({ settings, documentRef });
  const keep = fieldControl(view.node, '保留包裹符');
  for (const value of ['content,o', '', '<cont']) {
    keep.value = value;
    await keep.fire('input', { inputType: value ? 'insertText' : 'deleteContentBackward' });
    assert.equal(settings.wrappers().keepTags, 'content,orange');
    assert.equal(keep.attributes['aria-invalid'], 'false');
  }
  keep.value = '<正文>';
  await keep.fire('input', { inputType: 'insertText' });
  view.dispose();
  assert.equal(settings.wrappers().keepTags, '正文');
  assert.equal(saves, 1);
});

test('包裹符保存调度失败后保留草稿，回车重试和再次编辑可保存', async () => {
  const ext = { 'schedule-planner': { processingPrompt: '' } };
  let fail = true;
  const settings = createSettingsStore({ extensionSettings: ext, save() { if (fail) throw Error('failed'); } });
  const view = createPromptsSettings({ settings, documentRef });
  const keep = fieldControl(view.node, '保留包裹符');
  keep.value = 'content,orange';
  await keep.fire('input');
  await keep.fire('blur');
  assert.equal(keep.value, 'content,orange');
  assert.equal(settings.wrappers().keepTags, 'content');
  assert.match(view.node.textContent, /保存失败/);
  fail = false;
  await keep.fire('keydown', { key: 'Enter' });
  assert.equal(settings.wrappers().keepTags, 'content,orange');
  assert.doesNotMatch(view.node.textContent, /保存失败/);
  fail = true;
  keep.value = 'story'; await keep.fire('change');
  fail = false;
  keep.value = 'story,正文'; await keep.fire('change');
  assert.equal(settings.wrappers().keepTags, 'story,正文');
  view.dispose();
});

function resetPromptDraft(dialog) {
  assert.equal(dialog.content.find(n => n.textContent === '恢复默认'), undefined);
  assert.deepEqual([dialog.leadingAction.label, dialog.cancelText, dialog.confirmText], ['恢复默认', '取消', '保存']);
  dialog.leadingAction.onClick();
  assert.equal(dialog.content.find(n => n.tagName === 'textarea').value, '');
}

async function loadPromptDefault(dialog) {
  const load = dialog.content.find(n => n.tagName === 'button' && n.textContent === '载入内置默认');
  assert.equal(load.parentNode.tagName, 'h3');
  const input = dialog.content.find(n => n.tagName === 'textarea');
  input.value = '';
  await load.fire('click');
  assert.ok(input.value.length > 0);
}

test('长提示词从编辑入口打开草稿弹窗，取消不写设置', async () => {
  const current = { sourceKeepTags: 'content', sourceExtraTags: '', processingPrompt: '原文本' };
  const patches = [], opened = [];
  const settings = { wrappers: () => ({ keepTags: 'content', extraTags: '' }), updateWrappers() {}, get: () => ({ ...current }), update: patch => { patches.push(patch); Object.assign(current, patch); } };
  const { node } = createPromptsSettings({ settings:promptSettings(settings), documentRef, customImpl: options => { opened.push(options); return Promise.resolve(true); } });
  const edit = node.find(n => n.tagName === 'button' && n.textContent === '编辑破限提示词');
  assert.ok(edit, '长提示词应由明确编辑入口打开');
  await edit.fire('click');
  assert.equal(opened.length, 1);
  const input = opened[0].content.find(n => n.tagName === 'textarea');
  assert.equal(input.value, '原文本');
  input.value = '取消的草稿';
  await opened[0].onClose?.();
  assert.deepEqual(patches, [], '取消不得写入设置');
});

test('共享破限草稿：取消与恢复不写，保存纯空白后实际使用默认', async () => {
  const ext = { qianqianjie: {}, 'schedule-planner': { processingPrompt: '  自定义\n' } };
  let saves = 0, active;
  const settings = createSettingsStore({ extensionSettings: ext, save() { saves++; } });
  const { node } = createPromptsSettings({ settings, documentRef, customImpl: options => { active = options; return Promise.resolve(true); } });
  const drawer = node.find(n => n.id === 'qqj-settings-processing-prompt');
  const open = () => drawer.find(n => n.tagName === 'button' && n.textContent === '编辑破限提示词').fire('click');
  const before = saves;
  await open();
  resetPromptDraft(active);
  assert.equal(active.content.find(n => n.tagName === 'textarea').value, '');
  await active.onClose?.(); assert.equal(saves, before); assert.equal(settings.processingPrompt(), '  自定义\n');
  await open(); active.content.find(n => n.tagName === 'textarea').value = ' \n\t ';
  await active.submit();
  assert.equal(settings.processingPrompt(), ' \n\t '); assert.equal(resolveSharedProcessingPrompt(settings.processingPrompt()), BASE_PROCESSING_PROMPT); assert.equal(saves, before + 1);
  await open();
  assert.equal(active.content.find(n => n.tagName === 'textarea').value, ' \n\t ', '重开保留已保存空白草稿，实际默认仍由消费者解析');
  assert.equal(drawer.children[1].children.length, 2, '抽屉只保留说明和编辑按钮');
});

test('千语人格弹窗共读写构画间自定义文本，保存后只进入千语请求并按当前姓名替换宏', async () => {
  const ext = {
    qianqianjie: { apiUrl: 'https://offline.invalid/v1', apiKey: 'fixture-key', apiModel: 'fixture-model' },
    'schedule-planner': { spacePersona: '  构画已有的人格\n', spaceUseCharacterPersona: true, otherSetting: 17 },
  };
  let saves = 0, active;
  const settings = createSettingsStore({ extensionSettings: ext, save() { saves++; } });
  const { node } = createPromptsSettings({ settings, documentRef, customImpl: options => { active = options; return Promise.resolve(true); } });
  const drawer = node.find(n => n.id === 'qqj-settings-qianyu-persona');
  assert.equal(drawer.children[0].textContent, '千语');
  assert.match(drawer.textContent, /构画「间」共用自定义人格文本/u);
  const open = () => drawer.find(n => n.tagName === 'button' && n.textContent === '编辑千语人格').fire('click');
  const input = () => active.content.find(n => n.tagName === 'textarea');
  const before = saves;
  await open();
  assert.equal(input().value, ext['schedule-planner'].spacePersona);
  assert.equal(active.confirmText, '保存'); assert.equal(active.cancelText, '取消');
  assert.equal(active.content.find(n => n.tagName === 'button' && n.textContent === '载入内置默认'), undefined);
  resetPromptDraft(active);
  assert.equal(input().value, '');
  await active.onClose?.();
  assert.equal(saves, before);
  assert.equal(settings.qianyuPersona(), '  构画已有的人格\n');

  ext['schedule-planner'].spacePersona = '间中后来编辑的文本';
  await open();
  assert.equal(input().value, '间中后来编辑的文本');
  const edited = '  你好 {{user}}，以{{ CHAR }}的称呼交流，保留{{other}}。\n';
  input().value = edited;
  assert.equal(saves, before);
  await active.submit();
  assert.equal(saves, before + 1);
  assert.equal(ext['schedule-planner'].spacePersona, edited);
  assert.equal(settings.qianyuPersona(), edited);
  assert.equal(ext['schedule-planner'].spaceUseCharacterPersona, true);
  assert.equal(ext['schedule-planner'].otherSetting, 17);
  assert.equal(Object.hasOwn(ext.qianqianjie, 'qianyuPersona'), false);

  const bodies = [];
  const client = createCompactApiClient({ processingPrompt: () => '', fetchImpl: async (_url, options) => {
    const body = JSON.parse(options.body); bodies.push(body);
    return Response.json({ choices: [{ message: { role: 'assistant', content: body.tools ? '查证答复。' : '{"ok":true}' }, finish_reason: 'stop' }] });
  } });
  const router = createTaskRouter({ resolver: createApiResolver({ settings }), compactClient: client });
  const context = { name1: '作者甲', name2: '角色乙', get characters() { assert.fail('千语人格不读取角色卡'); } };
  const runtime = createQianyuRuntime({ identity: () => ({ chatId: 'persona-fixture', hostChatId: 'persona-fixture' }),
    settings, contextProvider: () => context, adapterFactory: () => ({ read: async () => assert.fail('无工具时不读取记忆') }), generateQianyuTask: router.generateQianyuTask });
  await runtime.send('核对资料');
  assert.equal(runtime.getState().error, '');
  const firstPrompt = bodies.at(-1).messages[0].content;
  assert.ok(firstPrompt.includes('你好 作者甲，以角色乙的称呼交流，保留{{other}}。'));
  assert.match(firstPrompt, /千语记忆助手.*用户界面确认才会写入/su);
  assert.equal(bodies.at(-1).tool_choice, 'auto');

  context.name1 = '作者丙'; context.name2 = '角色丁';
  ext['schedule-planner'].spacePersona = '间实时更新 {{user}} / {{char}}';
  await runtime.send('继续核对');
  assert.ok(bodies.at(-1).messages[0].content.includes('间实时更新 作者丙 / 角色丁'));
  assert.ok(!bodies.at(-1).messages[0].content.includes('你好 作者甲'));
  await router.generateAnalysisTask({ systemPrompt: '分析专用', taskMessages: [{ role: 'user', content: '资料' }] });
  await router.generateUtilityTask({ systemPrompt: '摘要专用', taskMessages: [{ role: 'user', content: '资料' }] });
  await router.generateRecallTask({ systemPrompt: '召回专用', taskMessages: [{ role: 'user', content: '资料' }] });
  for (const body of bodies.slice(-3)) assert.ok(!body.messages[0].content.includes('间实时更新'), '其他任务不带千语人格');

  await open(); resetPromptDraft(active);
  await active.submit();
  assert.equal(settings.qianyuPersona(), '');
  assert.equal(ext['schedule-planner'].spaceUseCharacterPersona, true);
  await runtime.send('默认语气');
  assert.ok(!bodies.at(-1).messages[0].content.includes('千语自定义人格'));
  assert.match(bodies.at(-1).messages[0].content, /千语记忆助手.*用户界面确认才会写入/su);
});

test('千语独立安装也能编辑共享人格，清空后重新创建设置不回填', () => {
  const ext = {};
  const settings = createSettingsStore({ extensionSettings: ext });
  assert.equal(settings.qianyuPersona(), '');
  assert.equal(Object.hasOwn(ext['schedule-planner'], 'spacePersona'), false);
  settings.update({ qianyuPersona: '  独立设置\n' });
  assert.equal(ext['schedule-planner'].spacePersona, '  独立设置\n');
  assert.equal(Object.hasOwn(ext['schedule-planner'], 'spaceUseCharacterPersona'), false);
  settings.update({ qianyuPersona: '' });
  assert.equal(createSettingsStore({ extensionSettings: ext }).qianyuPersona(), '');
});

test('提示词模块提供时间戳开关、独立参考标签与保存后生效的时间戳编辑弹窗', async () => {
  const current = { sourceKeepTags: 'content', sourceExtraTags: '', storyClockEnabled: true, storyClockPrompt: '', storyClockReferenceTags: '' };
  const patches = [], refreshes = []; let active = null;
  const settings = { wrappers: () => ({ keepTags: 'content', extraTags: '' }), updateWrappers() {}, get: () => ({ ...current }), update: patch => { Object.assign(current, patch); patches.push(patch); return { ...current }; } };
  const { node } = createPromptsSettings({ settings:promptSettings(settings), documentRef, customImpl: options => { active = options; return Promise.resolve(true); }, onStoryClockChange: options => { refreshes.push(options ?? {}); return { label: current.storyClockPrompt ? '使用自定义时间戳提示词' : '已调用千千结时间戳' }; } });
  assert.equal(node.find(n => n.id === 'qqj-story-clock-status').textContent, '已调用千千结时间戳');
  const referenceTags = fieldControl(node, '正文时间参考标签');
  assert.equal(referenceTags.value, '');
  assert.doesNotMatch(referenceTags.placeholder, /Ti/u);
  referenceTags.value = 'Ti,时标'; await referenceTags.fire('change');
  assert.deepEqual(patches.at(-1), { storyClockReferenceTags: 'Ti,时标' });
  assert.match(node.textContent, /不改变正文清洗/);
  assert.equal(node.find(n => n.tagName === 'textarea'), undefined, '长提示词仅在弹窗中编辑');
  await node.find(n => n.tagName === 'button' && n.textContent === '编辑时间戳提示词').fire('click');
  let textarea = active.content.find(n => n.tagName === 'textarea');
  assert.equal(textarea.value, '');
  textarea.value = '  自定义\n'; await textarea.fire('change');
  assert.equal(current.storyClockPrompt, '', '输入仍是草稿'); assert.equal(refreshes.length, 1, '输入不刷新时间服务');
  await active.submit(); active = null;
  assert.deepEqual(patches.at(-1), { storyClockPrompt: '  自定义\n' });
  assert.equal(node.find(n => n.id === 'qqj-story-clock-status').textContent, '使用自定义时间戳提示词');
  await node.find(n => n.tagName === 'button' && n.textContent === '编辑时间戳提示词').fire('click');
  textarea = active.content.find(n => n.tagName === 'textarea');
  assert.equal(textarea.value, '  自定义\n', '再次打开从最新设置读取');
  await active.onClose?.(); active = null;
  assert.equal(current.storyClockPrompt, '  自定义\n', '取消不回滚已保存内容');
  await node.find(n => n.tagName === 'button' && n.textContent === '编辑时间戳提示词').fire('click');
  textarea = active.content.find(n => n.tagName === 'textarea');
  await loadPromptDefault(active);
  assert.match(textarea.value, /<!-- QQJ-start/); assert.doesNotMatch(textarea.value, /myknots-start/);
  resetPromptDraft(active);
  assert.equal(textarea.value, ''); assert.equal(current.storyClockPrompt, '  自定义\n', '恢复默认按钮也只改草稿');
  await active.submit(); active = null;
  assert.deepEqual(patches.at(-1), { storyClockPrompt: '' }); assert.equal(textarea.value, '');
  assert.match(node.textContent, /QQJ-start\/end.*兼容 SDC 和旧 myknots 格式/);
  assert.equal(refreshes[0].readOnly, true); assert.equal(refreshes.length, 3);
});

test('破限、摘要、CSE、人物资料与头像提示词在弹窗保存后生效，默认操作留在草稿直到保存', async () => {
  const current = { sourceKeepTags: 'content', sourceExtraTags: '', storyClockEnabled: true, storyClockPrompt: '', processingPrompt: '', summaryPrompt: '', csePrompt: '', profilePrompt: '', avatarPrompt: '' };
  const patches = []; let active = null;
  const settings = { wrappers: () => ({ keepTags: 'content', extraTags: '' }), updateWrappers() {}, get: () => ({ ...current }), update: patch => { Object.assign(current, patch); patches.push(patch); return { ...current }; } };
  const { node } = createPromptsSettings({ settings:promptSettings(settings), documentRef, customImpl: options => { active = options; return Promise.resolve(true); } });
  const processingDrawer = node.find(n => n.id === 'qqj-settings-processing-prompt');
  const summaryDrawer = node.find(n => n.id === 'qqj-settings-summary-prompt');
  const cseDrawer = node.find(n => n.id === 'qqj-settings-cse-prompt');
  const profileDrawer = node.find(n => n.id === 'qqj-settings-profile-prompt');
  const avatarDrawer = node.find(n => n.id === 'qqj-settings-avatar-prompt');
  const prompts = [
    [processingDrawer, '破限提示词', 'processingPrompt', '  用户破限文本\n'],
    [summaryDrawer, '摘要内容指导', 'summaryPrompt', '  用户摘要要求\n'],
    [cseDrawer, 'CSE 内容指导', 'csePrompt', '  用户 CSE 要求\n'],
    [profileDrawer, '人物资料内容指导', 'profilePrompt', '  用户人物资料要求\n'],
    [avatarDrawer, '头像生图提示词', 'avatarPrompt', '  custom portrait\n'],
  ];
  const savedTextareas = [];
  for (const [drawer, labelText, key, value] of prompts) {
    await drawer.find(n => n.tagName === 'button' && n.textContent === `编辑${labelText}`).fire('click');
    const textarea = active.content.find(n => n.tagName === 'textarea'); textarea.value = value;
    assert.equal(current[key], '', '输入不立即写设置');
    await active.submit(); active = null; savedTextareas.push(textarea);
    assert.equal(drawer.children[1].children.length, 2, '同类提示词抽屉只保留说明和编辑按钮');
    assert.equal(drawer.textContent.includes(value), false, '保存后不在抽屉显示当前内容预览');
  }
  assert.deepEqual(patches.slice(-prompts.length),prompts.map(([, ,key,value])=>({[key]:value})));

  for (const [drawer, labelText, key] of prompts) {
    await drawer.find(n => n.tagName === 'button' && n.textContent === `编辑${labelText}`).fire('click');
    const textarea = active.content.find(n => n.tagName === 'textarea'); assert.equal(textarea.value, current[key], '重开读取已保存值');
    await loadPromptDefault(active);
    resetPromptDraft(active);
    assert.equal(current[key], prompts.find(item => item[2] === key)[3], '默认操作未提交前保持原值');
    await active.submit(); active = null;
  }
  assert.deepEqual(patches.slice(-prompts.length),prompts.map(([, ,key])=>({[key]:''})));
  assert.deepEqual(savedTextareas.map(textarea => textarea.value),prompts.map(([, ,,value])=>value));
});

test('外观模块内联选择即存并即时应用；程序设置同步标签，改 URL 清空缓存 family', async () => {
  const patches = []; let applied = 0;
  const settings = { get: () => ({ appearanceTheme: 'auto', appearanceScale: 1, appearanceFontCssUrl: '' }), update: patch => { patches.push(patch); return patch; } };
  const { node } = createAppearanceSettings({ settings, documentRef, applyAppearance: () => { applied += 1; } });
  assert.equal(node.find(n => n.tagName === 'select'), undefined, '外观设置不得唤起手机原生选择器');
  const theme = fieldControl(node, '主题');
  await chooseInline(theme, 'night');
  assert.deepEqual(patches.at(-1), { appearanceTheme: 'night' });
  assert.equal(theme.find(n => n.className === 'qqj-inline-select-value').textContent, '夜间');
  theme.value = 'day';
  assert.equal(theme.find(n => n.className === 'qqj-inline-select-value').textContent, '日间', '顶栏程序化切换应同步内联标签');
  const url = fieldControl(node, '自定义字体 CSS URL');
  url.value = 'https://f.test/a.css'; url.fire('change');
  assert.deepEqual(patches.at(-1), { appearanceFontCssUrl: 'https://f.test/a.css', appearanceFontFamily: '' });
  assert.equal(applied, 2);
  assert.equal(node.find(n => n.tagName === 'label' && n.children[0]?.textContent === '字体 family'), undefined);
});

test('外观设置的两个楼层卡片开关分别保存并立即应用', async () => {
  const current = { appearanceTheme: 'auto', appearanceScale: 1, appearanceFontCssUrl: '', inlineRecallVisible: true, inlineMemoryVisible: true };
  const patches = []; let applied = 0;
  const settings = { wrappers: () => ({ keepTags: 'content', extraTags: '' }), updateWrappers() {}, get: () => ({ ...current }), update: patch => { Object.assign(current, patch); patches.push(patch); return { ...current }; } };
  const { node } = createAppearanceSettings({ settings, documentRef, applyAppearance: () => { applied += 1; } });
  const recall = node.find(n => n.tagName === 'input' && n.attributes['aria-label'] === '显示楼层召回卡片');
  const memory = node.find(n => n.tagName === 'input' && n.attributes['aria-label'] === '显示楼层记忆卡片');
  assert.equal(recall.checked, true); assert.equal(memory.checked, true);
  recall.checked = false; await recall.fire('change');
  assert.deepEqual(patches.at(-1), { inlineRecallVisible: false });
  assert.equal(current.inlineMemoryVisible, true);
  memory.checked = false; await memory.fire('change');
  assert.deepEqual(patches.at(-1), { inlineMemoryVisible: false });
  assert.equal(applied, 2);
});

test('无构画设置可从 UI 点击已存预设，并让后续分析与摘要路由使用该配置', async () => {
  const extensionSettings = {};
  const settings = createSettingsStore({ extensionSettings, save() {}, now: () => 1, random: () => 0.5 });
  const presetId = settings.upsertSharedPreset('预设 A', { url: 'https://preset-a.test/v1', key: 'KEY_A', model: 'model-a', excludeParams: ['seed'], timeoutSec: 45, stream: true, qqjTemperature: 0.73 }, 'preset-a');
  assert.equal(presetId, 'preset-a');
  assert.equal(settings.sharedPresets().length, 1, '没有构画初始记录时仍能建立共享预设池');
  assert.equal(settings.sharedPresets()[0].qqjTemperature, 0.73, '共享预设保留千千结专属温度');

  const routed = [];
  const resolver = createApiResolver({ settings });
  const router = createTaskRouter({ resolver, compactClient: { generateTask: async ({ config }) => { routed.push(config); return { jsonData: { ok: true } }; } } });
  const { node } = createApiSettings({ settings, apiTools: { fetchModels: async () => [], testConnection: async () => ({ ok: true }) }, documentRef });
  const analysis = fieldControl(node, '分析API（建议高质模型）');
  const trigger = inlineTrigger(analysis);
  await trigger.fire('click');
  const optionA = analysis.find(n => n.attributes['data-value'] === 'preset-a');
  documentRef.activeElement = null;
  const focusout = analysis.fire('focusout', { relatedTarget: null });
  await focusout; await Promise.resolve();
  assert.equal(analysis.find(n => n.className === 'qqj-inline-select-options').hidden, false, '焦点清理微任务结束时仍不能提前隐藏菜单');
  optionA.focus();
  await optionA.fire('click');
  await new Promise(resolve => setTimeout(resolve, 0));
  await trigger.fire('focus');

  assert.equal(analysis.find(n => n.className === 'qqj-inline-select-options').hidden, true);
  assert.equal(analysis.find(n => n.className === 'qqj-inline-select-value').textContent, '预设 A');
  assert.equal(settings.get().apiMode, 'seven-preset');
  assert.equal(settings.get().selectedSevenDaysPresetId, 'preset-a');
  assert.equal(fieldControl(node, 'URL'), undefined, '连接字段仅在点击编辑后出现');

  await router.generateAnalysisTask({});
  assert.equal(routed.at(-1).qqjTemperature, 0.73, '路由后的实际配置包含预设温度');
  await router.generateUtilityTask({});
  assert.deepEqual(routed.map(config => [config.url, config.key, config.model]), [
    ['https://preset-a.test/v1', 'KEY_A', 'model-a'],
    ['https://preset-a.test/v1', 'KEY_A', 'model-a'],
  ]);
});

test('共享预设更新保留宿主未知字段，清空温度后回显未设置', () => {
  const extensionSettings = { 'schedule-planner': { apiPresets: [{ id: 'shared', name: '旧名', url: 'https://old.test/v1', key: 'OLD_KEY', model: 'old', timeoutSec: 30, stream: false, qqjTemperature: 0.44, hostField: 'keep' }] } };
  const settings = createSettingsStore({ extensionSettings, save() {} });
  settings.upsertSharedPreset('更新后', { url: 'https://new.test/v1', key: 'NEW_KEY', model: 'new', timeoutSec: 45, stream: true, qqjTemperature: 0.91 }, 'shared');
  assert.equal(extensionSettings['schedule-planner'].apiPresets[0].qqjTemperature, 0.91);
  assert.equal(extensionSettings['schedule-planner'].apiPresets[0].hostField, 'keep');
  settings.upsertSharedPreset('更新后', { url: 'https://new.test/v1', key: 'NEW_KEY', model: 'new', timeoutSec: 45, stream: true, qqjTemperature: null }, 'shared');
  assert.equal(Object.hasOwn(extensionSettings['schedule-planner'].apiPresets[0], 'qqjTemperature'), false, '清空时删除旧值');
  assert.equal(settings.sharedPresets()[0].qqjTemperature, undefined, '清空后回显为空');
});

test('全部重建与建立索引各自独立，明确确认后才启动，切页或取消未确认的操作不发请求', async () => {
  const settings = createSettingsStore({ extensionSettings: {}, save() {} });
  const calls = [];
  let confirmed = false, state = { status: 'idle' }, sync, chatId = 'first';
  const vectorIndex = { abortAll() {}, getCurrentChatId: () => chatId, getState: () => state, subscribe(fn) { sync = fn; return () => {}; },
    async build({ saveConfiguration }) { assert.equal(saveConfiguration(), false); calls.push('build'); },
    async rebuild({ saveConfiguration }) { assert.equal(saveConfiguration(), true); calls.push('rebuild'); } };
  const view = createVectorApiSettings({ settings, vectorIndex, documentRef,
    confirmImpl: async options => { assert.match(options.body, /所有片段.*向量 API.*费用/); return confirmed; } });
  const button = text => view.node.find(n => n.tagName === 'button' && n.textContent === text);
  const rebuild = button('全部重建');
  assert.equal(rebuild.disabled, true);
  const enable = view.node.find(n => n.attributes['aria-label'] === '开启向量召回');
  fieldControl(view.node, '模型').value = '新模型';
  enable.checked = true; await enable.fire('change');
  await rebuild.fire('click'); assert.deepEqual(calls, []);
  assert.notEqual(settings.get().vectorModel, '新模型', '取消确认时保留未保存的向量草稿');
  confirmed = true;
  const switching = rebuild.fire('click'); chatId = 'second'; await switching;
  assert.deepEqual(calls, []); assert.match(view.node.textContent, /已切换聊天/);
  await rebuild.fire('click'); await button('建立索引').fire('click');
  assert.deepEqual(calls, ['rebuild', 'build']);
  assert.equal(settings.get().vectorModel, '新模型');
  state = { status: 'building', active: true, rebuilding: true, completed: 16, total: 17 }; sync();
  assert.equal(rebuild.disabled, true); assert.match(view.node.textContent, /正在全部重建 16\/17/);
  await rebuild.fire('click');
  state = { ...state, status: 'error', active: false, error: '请求失败' }; sync();
  assert.doesNotMatch(view.node.textContent, /可继续/);
  const pending = rebuild.fire('click'); view.dispose(); await pending;
  assert.deepEqual(calls, ['rebuild', 'build']);
});

test('独立向量区开关靠右，默认地址模型直接回填，只保存向量配置且仅手动建立', async () => {
  const settings = createSettingsStore({ extensionSettings: {}, save: () => {} });
  settings.saveMainConfig({ url: 'https://analysis.invalid/v1', key: 'analysis-key', model: 'analysis' });
  let builds = 0, aborts = 0;
  const vectorIndex = { getState: () => ({ status: 'idle' }), subscribe: () => () => {}, build: async () => { builds++; return { status: 'ready' }; }, abortAll: () => { aborts++; } };
  const calls = [];
  const apiTools = { fetchModels: async () => { calls.push(['models']); return []; }, testConnection: async () => { calls.push(['chat']); } };
  const vectorApi = { embed: async (config, input) => { calls.push(['embedding', config, input]); return [new Float32Array([1, 0])]; } };
  const { node, dispose } = createSiblingApiSettings({ settings, apiTools, vectorApi, vectorIndex, documentRef, vectorOpen: true });
  const vector = node.find(n => n.id === 'qqj-settings-vector-api');
  assert.equal(vector.open, true);
  const editor = node.find(n => n.className.includes('qqj-api-editor'));
  assert.ok(node.children.includes(vector), '向量区与聊天API是同级组件');
  assert.equal(editor.children.includes(vector), false);
  assert.equal(fieldControl(node, '向量API'), undefined, '向量不再混入聊天 API 的角色预设');
  assert.equal(vector.find(n => n.className.includes('qqj-inline-select')), undefined);
  assert.equal(vector.find(n => n.tagName === 'button' && n.textContent === '另存为'), undefined);
  const enabled = vector.find(n => n.attributes['aria-label'] === '开启向量召回');
  assert.equal(enabled.checked, false);
  assert.deepEqual(enabled.parentNode.children.map(n => n.tagName), ['span', 'input']);
  assert.match(enabled.parentNode.className, /setting-switch qqj-vector-enable/);
  assert.equal(enabled.parentNode.className.includes('settings-field'), false, '开关不套用输入框宽度与内边距');
  assert.equal(fieldControl(vector, 'URL').value, VECTOR_DEFAULT_URL);
  assert.equal(fieldControl(vector, '模型').value, VECTOR_DEFAULT_MODEL);
  assert.equal(vector.find(n => n.className.includes('qqj-vector-xfyun-hint')).hidden, true);
  fieldControl(vector, 'URL').value = 'https://maas-api.cn-huabei-1.xf-yun.com/v2/embeddings';
  await fieldControl(vector, 'URL').fire('input');
  assert.equal(vector.find(n => n.className.includes('qqj-vector-xfyun-hint')).hidden, false);
  fieldControl(vector, 'URL').value = 'https://maas-api.cn-huabei-1.xf-yun.com.evil.test/v2';
  await fieldControl(vector, 'URL').fire('input');
  assert.equal(vector.find(n => n.className.includes('qqj-vector-xfyun-hint')).hidden, true);
  assert.equal(fieldControl(vector, 'Key').placeholder, '输入向量 API Key');
  fieldControl(vector, 'URL').value = VECTOR_DEFAULT_URL;
  await fieldControl(vector, 'URL').fire('input');
  const build = vector.find(n => n.tagName === 'button' && n.textContent === '建立索引');
  const testConnection = vector.find(n => n.tagName === 'button' && n.textContent === '测试');
  assert.equal(build.disabled, true); assert.equal(testConnection.disabled, true);
  await build.fire('click'); await testConnection.fire('click'); assert.deepEqual(calls, []); assert.equal(builds, 0);
  enabled.checked = true; await enabled.fire('change');
  assert.equal(settings.get().vectorEnabled, true); assert.equal(build.disabled, false); assert.equal(builds, 0);
  fieldControl(vector, 'Key').value = 'vector-key';
  await vector.find(n => n.tagName === 'button' && n.textContent === '保存').fire('click');
  assert.equal(builds, 0); assert.equal(settings.get().apiKey, 'analysis-key');
  assert.equal(settings.get().vectorPresetId, '');
  assert.deepEqual(resolveVectorConfig(settings), { url: VECTOR_DEFAULT_URL, model: VECTOR_DEFAULT_MODEL, key: 'vector-key', dimensions: 1024 });
  await testConnection.fire('click');
  assert.deepEqual(calls, [['embedding', resolveVectorConfig(settings), ['连接测试']]], '向量测试不调用聊天接口');
  const abortsBeforeBuild = aborts;
  await build.fire('click'); assert.equal(builds, 1); assert.equal(aborts, abortsBeforeBuild, '相同配置重建不能清空可复用向量');
  assert.equal(settings.get().apiModel, 'analysis');
  enabled.checked = false; await enabled.fire('change');
  assert.equal(settings.get().vectorEnabled, false); assert.equal(settings.get().vectorKey, 'vector-key');
  assert.equal(settings.mainConfig().url, 'https://analysis.invalid/v1');
  assert.equal(settings.mainConfig().model, 'analysis');
  assert.equal(fieldControl(editor, 'URL'), undefined, '聊天参数只在编辑弹窗，不与向量字段混读');
  dispose();
});

test('已选向量预设回填但不自动改设置；保存复制凭证解除共享引用，不改其他 API 或原预设', async () => {
  let writes = 0;
  const settings = createSettingsStore({ extensionSettings: {}, save: () => { writes++; } });
  settings.saveMainConfig({ url: 'https://main.invalid/v1', key: 'main-key', model: 'chat-model' });
  const sharedId = settings.upsertSharedPreset('旧向量预设', { url: 'https://vector.invalid/v1', key: 'vector-key', model: 'embed', excludeParams: ['seed'], timeoutSec: 73, stream: true, qqjTemperature: 0.42 });
  settings.update({ vectorEnabled: true, vectorPresetId: sharedId });
  const initialWrites = writes;
  const { node, dispose } = createVectorApiSettings({ settings, documentRef });
  assert.equal(writes, initialWrites, '打开设置不自动迁移或保存');
  assert.equal(settings.get().vectorPresetId, sharedId);
  assert.equal(fieldControl(node, 'URL').value, 'https://vector.invalid/v1');
  assert.equal(fieldControl(node, '模型').value, 'embed');
  assert.equal(fieldControl(node, 'Key').value, ''); assert.match(fieldControl(node, 'Key').placeholder, /已保存/);
  fieldControl(node, '模型').value = 'embed-v2';
  await node.find(n => n.tagName === 'button' && n.textContent === '保存').fire('click');
  assert.equal(settings.get().vectorPresetId, ''); assert.equal(settings.get().vectorKey, 'vector-key');
  assert.equal(settings.get().vectorModel, 'embed-v2');
  const shared = settings.sharedPresets().find(item => item.id === sharedId);
  assert.equal(shared.model, 'embed'); assert.equal(shared.key, 'vector-key');
  assert.deepEqual(shared.excludeParams, ['seed']); assert.equal(shared.timeoutSec, 73); assert.equal(shared.stream, true); assert.equal(shared.qqjTemperature, 0.42);
  settings.deleteSharedPreset(sharedId);
  assert.equal(settings.get().vectorEnabled, true, '删除已脱离的共享预设不影响独立向量');
  assert.equal(resolveVectorConfig(settings).model, 'embed-v2');
  assert.equal(settings.get().apiMode, 'auto'); assert.equal(settings.summaryPresetId(), ''); assert.equal(settings.get().recallPresetId, '');
  assert.equal(settings.mainConfig().model, 'chat-model'); dispose();
});

test('向量设置首次直接建立成功，换 Key 手动失败不由后台重试，新楼仍可补齐', { timeout: 5000 }, async t => {
  const settings = createSettingsStore({ extensionSettings: {}, save() {} });
  const chatId = 'vector-settings', narrativeGeneration = 'settings-generation', records = new Map();
  const raw = async assistantSeq => {
    const floorId = `floor-${assistantSeq}`, canonicalContent = `第 ${assistantSeq} 楼的原文。`;
    return { floorId, assistantSeq, floorMemoryId: `memory-${assistantSeq}`, memoryFloorId: floorId, memoryAssistantSeq: assistantSeq,
      canonicalContent, fingerprint: `sha256:${await sha256(canonicalContent)}` };
  };
  const source = { status: 'ready', chatId, narrativeGeneration, rawSources: [await raw(1)] };
  const memorySubscribers = new Set();
  const memoryRuntime = { getVectorScheduleKey: () => JSON.stringify([narrativeGeneration, source.rawSources.map(row => [row.floorId, row.assistantSeq, row.fingerprint])]),
    subscribe(fn) { memorySubscribers.add(fn); return () => memorySubscribers.delete(fn); },
    getState: () => ({ status: 'ready', memorySnapshotStatus: 'ready', memorySyncStatus: 'idle', chatId,
      floors: source.rawSources.map(row => ({ ...row, status: 'ready', canonicalFingerprint: row.fingerprint, memoryId: row.floorMemoryId })),
    }) };
  const emit = () => { for (const fn of memorySubscribers) fn(memoryRuntime.getState()); };
  const configProvider = () => resolveVectorConfig(settings);
  const requests = [];
  let reads = 0, fail = false;
  const vectorIndex = createVectorIndex({ configProvider, identityProvider: () => ({ chatId }),
    sourceProvider: async () => { reads += 1; return structuredClone(source); },
    client: {
      async get(_collection, id) {
        if (!records.has(id)) throw Object.assign(new Error('missing'), { status: 404 });
        return structuredClone(records.get(id));
      },
      async put(_collection, id, data, expectedRevision) {
        assert.equal(expectedRevision, records.get(id)?.revision ?? 0);
        const value = { revision: expectedRevision + 1, data: structuredClone(data) };
        records.set(id, value); return value;
      },
    },
    api: { async embed(config, texts) {
      requests.push({ key: config.key, texts });
      if (fail) throw Object.assign(new Error('向量 API 请求失败。'), { code: 'VECTOR_HTTP_ERROR' });
      return texts.map(() => [1, 0]);
    } },
  });
  const updater = createVectorAutoUpdater({ memoryRuntime, vectorRuntime: vectorIndex, configProvider });
  const view = createVectorApiSettings({ settings, vectorIndex, documentRef });
  t.after(() => { view.dispose(); updater.dispose(); });
  const enabled = view.node.find(node => node.type === 'checkbox');
  const build = view.node.find(node => node.tagName === 'button' && node.textContent === '建立索引');
  const key = fieldControl(view.node, 'Key');
  enabled.checked = true; await enabled.fire('change');
  key.value = 'first-key'; await build.fire('click'); await flush();
  assert.deepEqual(requests, [{ key: 'first-key', texts: [source.rawSources[0].canonicalContent] }]);
  assert.equal(reads, 2, '本次手动建立只读来源与提交复验');
  assert.equal(records.get(VECTOR_INDEX_ID)?.data.chunkCount, 1);
  assert.match(view.node.textContent, /已索引 1 个片段/u);

  source.rawSources.push(await raw(2));
  fail = true;
  key.value = 'second-key'; await build.fire('click'); emit(); await flush();
  assert.deepEqual(requests[1], { key: 'second-key', texts: source.rawSources.map(row => row.canonicalContent) });
  assert.equal(requests.length, 2, '手动失败和同一快照的通知均不补发');
  assert.equal(reads, 3, '手动失败后后台也不重复读取同一快照');
  assert.equal(records.get(VECTOR_INDEX_ID)?.data.chunkCount, 1);
  assert.match(view.node.textContent, /向量 API 请求失败/u);

  fail = false;
  source.rawSources.push(await raw(3));
  const updated = new Promise(resolve => {
    const stop = vectorIndex.subscribe(() => {
      if (!vectorIndex.getState().updating && records.get(VECTOR_INDEX_ID)?.data.chunkCount === 3) { stop(); resolve(); }
    });
  });
  emit(); await updated;
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], { key: 'second-key', texts: source.rawSources.slice(1).map(row => row.canonicalContent) });
});

test('向量区显示小字进度与取消，编辑其他 API 时进度保留，连接结果互不覆盖', async () => {
  const settings = createSettingsStore({ extensionSettings: {}, save: () => {} });
  settings.update({ vectorEnabled: true, vectorKey: 'vector-key' });
  let state = { status: 'idle' }, listener, endBuild, endTest;
  const vectorIndex = {
    getState: () => state,
    subscribe: fn => { listener = fn; return () => { listener = null; }; },
    build: () => { state = { status: 'building', active: true, completed: 3, total: 7 }; listener?.(); return new Promise(resolve => { endBuild = resolve; }); },
    abortAll: () => { state = { status: 'idle', active: false }; listener?.(); endBuild?.(); },
  };
  const vectorApi = { embed: () => new Promise(resolve => { endTest = resolve; }) };
  const apiTools = { testConnection: async () => ({ model: 'chat-model' }) };
  const { node, dispose, getApiEditor } = createSiblingApiSettings({ settings, apiTools, vectorIndex, vectorApi, documentRef });
  const vector = node.find(n => n.id === 'qqj-settings-vector-api');
  const build = vector.find(n => n.tagName === 'button' && n.textContent === '建立索引');
  const cancel = vector.find(n => n.tagName === 'button' && n.textContent === '取消');
  const building = build.fire('click'); await flush();
  assert.equal(build.disabled, true); assert.equal(cancel.hidden, false);
  const progress = vector.find(n => n.className.includes('qqj-vector-progress'));
  assert.equal(progress.textContent, '建立中 3/7');
  await focusInline(fieldControl(node, '分析API（建议高质模型）'));
  assert.equal(cancel.hidden, false); assert.equal(progress.hidden, false); listener?.();
  assert.equal(node.find(n => n.className === 'settings-result').textContent, '');
  await cancel.fire('click'); await building;
  assert.equal(build.disabled, false); assert.equal(cancel.hidden, true); assert.equal(typeof listener, 'function');
  const testing = vector.find(n => n.tagName === 'button' && n.textContent === '测试').fire('click'); await flush();
  await focusInline(fieldControl(node, '摘要API（建议快速模型）'));
  await node.find(n => n.tagName === 'button' && n.attributes['aria-label'] === '编辑摘要 API').fire('click');
  const editor = getApiEditor();
  await editor.find(n => n.tagName === 'button' && n.textContent === '测试').fire('click');
  const mainResult = editor.find(n => n.className === 'qqj-api-result success');
  assert.equal(mainResult.textContent, '连接成功 · chat-model');
  endTest([]); await testing;
  assert.equal(mainResult.textContent, '连接成功 · chat-model');
  assert.equal(vector.find(n => n.className === 'settings-result success').textContent, '连接成功');
  dispose(); assert.equal(listener, null);
});

test('索引切页后重新订阅进行中的任务，恢复完成/失败结果，不重复建索引或中止任务', async () => {
  const settings = createSettingsStore({ extensionSettings: {}, save: () => {} });
  settings.update({ vectorEnabled: true, vectorKey: 'vector-key' });
  let state = { status: 'idle', active: false, completed: 0, total: 0 }, builds = 0, aborts = 0;
  const listeners = new Set();
  const publish = next => { state = next; for (const listener of listeners) listener(state); };
  const vectorIndex = { getState: () => state, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, build: async () => { builds++; }, abortAll: () => { aborts++; } };
  const mount = () => createVectorApiSettings({ settings, vectorIndex, documentRef });
  const idle = mount();
  const idleBuild = idle.node.find(n => n.tagName === 'button' && n.textContent === '建立索引');
  assert.equal(idleBuild.disabled, false, '无已建索引时首次手动建立入口保持可用');
  assert.doesNotMatch(idle.node.textContent, /正在读取|建立中/);
  idle.dispose();
  publish({ status: 'building', active: true, completed: 3, total: 7 });
  const first = mount(); assert.match(first.node.textContent, /3\/7/);
  publish({ ...state, completed: 5 }); assert.match(first.node.textContent, /5\/7/);
  assert.equal(listeners.size, 1);
  first.dispose(); assert.equal(listeners.size, 0); assert.equal(aborts, 0);
  const second = mount(); assert.match(second.node.textContent, /5\/7/);
  publish({ status: 'ready', active: false, completed: 7, total: 7 });
  assert.match(second.node.textContent, /已索引 7 个片段/);
  assert.doesNotMatch(first.node.textContent, /已索引 7/);
  second.dispose();
  const complete = mount(); assert.match(complete.node.textContent, /已索引 7 个片段/); complete.dispose();
  publish({ status: 'error', active: false, completed: 5, total: 7, error: '向量请求超时。' });
  const failed = mount(); assert.match(failed.node.textContent, /向量请求超时/); failed.dispose();
  publish({ status: 'building', active: true, completed: 0, total: 0 });
  const preparing = mount(); assert.match(preparing.node.textContent, /正在读取原文/); assert.doesNotMatch(preparing.node.textContent, /0\/0/); preparing.dispose();
  publish({ status: 'ready', active: false, completed: 0, total: 0 });
  const empty = mount(); assert.match(empty.node.textContent, /当前没有可索引的原文/); empty.dispose();
  assert.equal(builds, 0); assert.equal(aborts, 0); assert.equal(listeners.size, 0);
});

test('千窗底图偏好只接受聊天UUID和支持的素材，保存不改变其它设置',()=>{
 const data={},store=createSettingsStore({extensionSettings:data}),chat='11111111-1111-4111-8111-111111111111';
 store.update({apiModel:'keep',qianchuangBasemaps:{[chat]:'town',bad:'palace','22222222-2222-4222-8222-222222222222':'unknown'}});
 assert.deepEqual(store.get().qianchuangBasemaps,{[chat]:'town'});assert.equal(store.get().apiModel,'keep');
});

test('三张新增通用底图可保存到原聊天偏好，保其它配置且未知值仍忽略',()=>{
 const store=createSettingsStore({extensionSettings:{}}),ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'],value=Object.fromEntries(ids.map((id,i)=>[id,['modern-town','old-town','sci-fi'][i]]));store.update({apiModel:'keep',qianchuangBasemaps:{...value,bad:'sci-fi'}});assert.deepEqual(store.get().qianchuangBasemaps,value);assert.equal(store.get().apiModel,'keep');
});

test('讯飞提示先开启再测试，地址未授权说明和取消后的再次测试均可达', async () => {
  const settings = createSettingsStore({ extensionSettings: {}, save: () => {} });
  settings.update({ vectorUrl: 'https://maas-api.cn-huabei-1.xf-yun.com/v2', vectorKey: 'test-key', vectorModel: 'embedding-test' });
  let requests = 0;
  const vectorApi = createVectorApiClient({ globalRef: { __TAURITAVERN__: {} }, fetchImpl: async () => {
    requests++;
    return requests === 1 ? new Response('Endpoint authorization cancelled by user', { status: 500 })
      : Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
  } });
  const { node, dispose } = createVectorApiSettings({ settings, vectorApi, documentRef });
  const hint = node.find(n => n.className.includes('qqj-vector-xfyun-hint'));
  assert.match(hint.textContent, /先开启.*向量召回.*再.*测试/u);
  assert.match(hint.textContent, /该地址尚未授权.*TauriTavern 2\.5\.0.*系统/u);
  const testButton = node.find(n => n.tagName === 'button' && n.textContent === '测试');
  assert.equal(testButton.disabled, true); await testButton.fire('click'); assert.equal(requests, 0);
  const enabled = node.find(n => n.type === 'checkbox'); enabled.checked = true; await enabled.fire('change');
  await testButton.fire('click');
  const result = node.find(n => n.className === 'settings-result error');
  assert.equal(result.textContent, '已取消讯飞代理授权，可再次点击“测试”完成授权。');
  assert.equal(testButton.disabled, false); await testButton.fire('click');
  assert.equal(result.textContent, '连接成功'); assert.equal(requests, 2); dispose();
});

test('向量续建在核对、复用、新算及失败取消时显示已保存与可继续', () => {
  const settings = createSettingsStore({ extensionSettings: {}, save: () => {} }); settings.update({ vectorEnabled: true, vectorKey: 'test' });
  let listener;
  let state = { status: 'building', active: true, completed: 48, total: 1049, buildDiagnostic: { reusedChunks: 48, newChunks: 0, completedChunks: 48, totalChunks: 1049 } };
  const vectorIndex = { getState: () => state, subscribe: fn => { listener = fn; return () => {}; } };
  const view = createVectorApiSettings({ settings, vectorIndex, documentRef });
  const progress = view.node.find(n => n.className.includes('qqj-vector-progress'));
  assert.match(progress.textContent, /核对.*48\/1049.*本轮复用 48.*新算 0/u);
  state = { ...state, status: 'error', active: false, error: '余额不足。' }; listener();
  assert.match(progress.textContent, /余额不足.*本轮已核对 48\/1049.*可继续/u);
  state = { ...state, status: 'idle', error: '索引建立已取消。', buildDiagnostic: { ...state.buildDiagnostic, status: 'cancelled' } }; listener();
  assert.match(progress.textContent, /已取消.*本轮已核对 48\/1049.*可继续/u);
  state = { ...state, status: 'building', active: true, error: null, completed: 32, total: 40, buildDiagnostic: { reusedChunks: 17, newChunks: 15, completedChunks: 32, totalChunks: 40 } }; listener();
  assert.match(progress.textContent, /本轮复用 17.*新算 15/u);
  state = { ...state, status: 'error', active: false, error: '来源已变化，请重新建立索引。', buildDiagnostic: { ...state.buildDiagnostic, errorCode: 'VECTOR_SOURCE_CHANGED' } }; listener();
  assert.doesNotMatch(progress.textContent, /可继续/u, '过期来源不能冒充当前可继续的片段');
  view.dispose();
});

test('共享向量预设更新保留模型草稿，换址不沿用密钥，删除后关闭', async () => {
  const settings = createSettingsStore({ extensionSettings: {}, save() {} }), calls = [];
  const preset = id => ({ url: 'https://' + id + '.invalid', key: id, model: id });
  const id = settings.upsertSharedPreset('共享', preset('a'));
  settings.update({ vectorEnabled: true, vectorPresetId: id });
  const { node, refresh } = createVectorApiSettings({ settings, documentRef, vectorApi: { embed: config => calls.push(config) } });
  const click = text => node.find(n => n.tagName === 'button' && n.textContent === text).fire('click');
  fieldControl(node, '模型').value = 'draft';
  settings.upsertSharedPreset('共享', preset('b'), id); refresh();
  await click('测试'); assert.equal(calls[0].url, preset('b').url); assert.equal(calls[0].key, 'b'); assert.equal(calls[0].model, 'draft');
  fieldControl(node, 'URL').value = preset('c').url;
  await click('测试'); await click('保存'); assert.equal(calls.length, 1); assert.equal(settings.get().vectorPresetId, id);
  settings.deleteSharedPreset(id); refresh(); assert.equal(node.find(n => n.type === 'checkbox').checked, false);
  await click('保存'); assert.equal(settings.get().vectorEnabled, false);
});
