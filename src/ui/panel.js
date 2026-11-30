import html from './panel.html?raw';
import css from './panel.css?inline';
import { scrollbarCss } from './scrollbar-style.js';
import { createPanelGeometryController } from './layout.js';
import { createAppearanceController } from './appearance.js';
import { createSettingsDrawer, createSettingsDrawerState } from './settings-drawer.js';
import { createApiSettings } from './settings/api-settings.js';
import { createVectorApiSettings } from './settings/vector-api-settings.js';
import { createPromptsSettings } from './settings/prompts-settings.js';
import { createAppearanceSettings } from './settings/appearance-settings.js';
import { publicErrorMessage } from '../public-error.js';
import { openHelpGuide } from './help-guide.js';
import { applyPluginEnabledImmediately } from '../settings.js';
import { scaleCssFontSizes, scaleCssSpacing } from './font-scale.js';
import { createPluginUpdatesView } from './plugin-updates-view.js';
import { sharedUiCss } from './shared-ui-style.js';

const PUBLIC_API_EXAMPLE = `const bridge = globalThis.qqj_v3_public_bridge_v1;
const status = bridge.getStatus();
const promptSnapshot = bridge.getPromptSnapshot();
const snapshot = bridge.getSnapshot();

if (promptSnapshot.status === 'ready') {
  const recallText = promptSnapshot.recall.text;
  const prequelText = promptSnapshot.prequel.text;
}

if (snapshot.status === 'ready') {
  const summaries = snapshot.memory.floors;
  const currentStates = snapshot.cse.currentSubjects;
  const cseHistory = snapshot.cse.floors;
  const people = snapshot.people.items;
}`;

const shellCss = ':host{position:fixed;inset:0;z-index:4000;width:100dvw;height:100dvh;pointer-events:none;background:transparent;text-shadow:none!important;isolation:isolate}:host([hidden]){display:none!important}.panel{position:fixed;top:70px;right:20px;width:360px;height:600px;max-width:calc(100dvw - 20px);max-height:calc(100dvh - 20px);display:grid;grid-template-rows:auto auto minmax(0,1fr) 24px;pointer-events:auto}.body{min-height:0;overflow-y:auto;scrollbar-gutter:stable;touch-action:pan-y}.tabs{overflow-x:auto;flex-wrap:nowrap}.tab{flex:0 0 auto}@media(min-width:641px){:host{pointer-events:none}}@media(max-width:640px){.panel{top:calc(var(--qqj-panel-bounds-top,0px) + max(20px,env(safe-area-inset-top,0px)));left:calc(var(--qqj-panel-bounds-left,0px) + var(--qqj-panel-bounds-width,100dvw)/2);right:auto;transform:translateX(-50%);width:max(0px,calc(var(--qqj-panel-bounds-width,100dvw) - 20px));max-width:calc(var(--qqj-panel-bounds-width,100dvw) - 20px);height:max(0px,calc(var(--qqj-panel-bounds-height,100dvh) - max(40px,env(safe-area-inset-top,0px)) - max(40px,env(safe-area-inset-bottom,0px))));max-height:none;grid-template-rows:auto auto minmax(0,1fr)}.panel-resize-handle{display:none}.tabs{scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}}';

export function createPanel({
  settings,
  apiTools,
  vectorApi,
  vectorIndex,
  pluginUpdates,
  renderUpdateMarkdown,
  v3FoundationView,
  peopleProfilesView,
  qianshiTimelineView,
  qianchuangView,
  storageManagementView,
  memoryTransferViewFactory,
  sourcePermissionView,
  onPluginEnabledChange,
  onPluginEnableFailure,
  onStoryClockChange,
  subscribeSettingsChange,
  onAutoHideChange,
  onTimeEvolutionChange,
  calendarContextProvider = () => ({ chatId: null, calendar: null }),
  onCalendarChange,
  isSevenDaysAvailable,
  isSevenDaysLedgerInjectionEnabled,
  dialog,
  onFabShowChange,
  onAppearanceChange,
  documentRef = globalThis.document,
  navigatorRef = documentRef.defaultView?.navigator ?? globalThis.navigator,
} = {}) {
  if (!documentRef?.createElement) throw new TypeError('panel documentRef 无效');
  if (!v3FoundationView || ['mount', 'activate', 'deactivate'].some(name => typeof v3FoundationView[name] !== 'function')) {
    throw new TypeError('v3FoundationView 无效');
  }
  if (!peopleProfilesView || ['mount', 'activate', 'deactivate'].some(name => typeof peopleProfilesView[name] !== 'function')) {
    throw new TypeError('peopleProfilesView 无效');
  }
  if (!qianshiTimelineView || ['mount', 'activate', 'deactivate'].some(name => typeof qianshiTimelineView[name] !== 'function')) {
    throw new TypeError('qianshiTimelineView 无效');
  }
  if (!qianchuangView || ['mount', 'activate', 'deactivate'].some(name => typeof qianchuangView[name] !== 'function')) throw new TypeError('qianchuangView 无效');
  if (!storageManagementView || ['mount', 'activate', 'deactivate'].some(name => typeof storageManagementView[name] !== 'function')) {
    throw new TypeError('storageManagementView 无效');
  }
  const host = documentRef.createElement('div');
  host.id = 'qqj-panel-host';
  host.hidden = true;
  host.setAttribute('aria-hidden', 'true');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${sharedUiCss}\n${scrollbarCss}\n${shellCss}\n${scaleCssSpacing(scaleCssFontSizes(css, '--qqj-ui-fixed-scale', true))}</style>${html}`;
  const panel = root.querySelector('.panel');
  const setActivity = value => {
    panel?.setAttribute?.('aria-busy', String(value.busy === true));
  };
  const body = root.querySelector('.body');
  const view = root.querySelector('.view');
  const tabs = [...root.querySelectorAll('.tab')];
  const geometry = createPanelGeometryController({
    panel,
    dragHandle: root.querySelector('.topbar'),
    resizeHandle: root.querySelector('.panel-resize-handle'),
    viewport: documentRef.defaultView ?? globalThis,
    documentRef,
  });
  let activeTab = 'profiles';
  let screen = 'content';
  let mountedContentView = null;
  let enabled = settings?.isEnabled?.() !== false;
  let trigger = null;
  let activationEpoch = 0;
  const settingsDrawerState = createSettingsDrawerState();
  let apiEditingRole = 'analysis';
  let apiSettingsView = null;
  let vectorSettingsView = null;
  let promptsSettingsView = null;
  let updatesSettingsView = null;
  let memoryTransferView = null;
  const scrollPositions = new Map();
  const themeButton = root.querySelector('.theme-btn');
  const fabToggleButton = root.querySelector('.fab-toggle-btn');
  let swipeGesture = null;
  let backdropGesture = null;
  let settingsManagementError = null;
  let documentationFallbackText = '', documentationCopyFeedback = '';


  let dialogAppearanceRevision = 0;
  const syncHeader = appearance => {
    const mode = settings?.get?.().appearanceTheme ?? 'auto';
    const next = mode === 'auto' ? '日间' : mode === 'day' ? '夜间' : '跟随酒馆';
    const labelCopy = mode === 'auto' ? '跟随酒馆' : mode === 'day' ? '日间' : '夜间';
    if (themeButton) {
      themeButton.dataset.themeMode = mode;
      themeButton.title = `主题：${labelCopy}（点击切换到${next}）`;
      themeButton.setAttribute('aria-label', `主题：${labelCopy}`);
      const icon = themeButton.querySelector?.('svg');
      if (icon) icon.innerHTML = mode === 'day'
        ? '<circle cx="12" cy="12" r="4"></circle><path d="M12 3v2M12 19v2M5.64 5.64l1.42 1.42M16.94 16.94l1.42 1.42M3 12h2M19 12h2M5.64 18.36l1.42-1.42M16.94 7.06l1.42-1.42"></path>'
        : mode === 'night' ? '<path d="M21 15.5A9 9 0 0 1 8.5 3 9 9 0 1 0 21 15.5Z"></path>'
          : '<path d="M12 3a9 9 0 1 0 0 18V3Z"></path><circle cx="12" cy="12" r="9"></circle>';
    }
    const showFab = settings?.get?.().fabShow !== false;
    if (fabToggleButton) {
      fabToggleButton.classList.toggle('active', showFab);
      fabToggleButton.title = `悬浮球：${showFab ? '显示' : '隐藏'}`;
      fabToggleButton.setAttribute('aria-label', showFab ? '隐藏悬浮球' : '显示悬浮球');
      fabToggleButton.setAttribute('aria-pressed', String(showFab));
    }
    const revision = ++dialogAppearanceRevision;
    const applyDialogAppearance = () => {
      const current = settings?.get?.() ?? {};
      dialog?.setAppearance?.({ ...appearance, family: current.appearanceFontFamily ?? '', fontCssUrl: current.appearanceFontCssUrl ?? '' });
    };
    applyDialogAppearance();
    Promise.resolve(appearance.fontReady).then(() => { if (revision === dialogAppearanceRevision) applyDialogAppearance(); });
    onAppearanceChange?.(appearance);
  };
  const appearance = createAppearanceController({ host, root, settings, documentRef, onChange: syncHeader });

  const element = (tag, className = '', text = '') => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== '') node.textContent = text;
    return node;
  };
  const copyPublicApiExample = async () => {
    if (navigatorRef?.clipboard?.writeText) {
      try {
        await navigatorRef.clipboard.writeText(PUBLIC_API_EXAMPLE);
        documentationFallbackText = '';
        documentationCopyFeedback = '已复制。';
        return;
      } catch { /* 浏览器或壳层拒绝剪贴板权限时改用只读文本框。 */ }
    }
    documentationFallbackText = PUBLIC_API_EXAMPLE;
    documentationCopyFeedback = '浏览器不允许直接复制，请在下方文本框长按全选复制。';
  };
  const activateManagement = async () => {
    const mine = activationEpoch, errorNode = settingsManagementError;
    if (errorNode) { errorNode.hidden = true; errorNode.textContent = ''; }
    try { return await v3FoundationView.activate(); }
    catch (error) {
      if (mine !== activationEpoch || screen !== 'settings' || !errorNode || settingsManagementError !== errorNode) return { status: 'stale' };
      errorNode.textContent = `记忆管理暂时无法读取：${publicErrorMessage(error, { fallback: '请稍后重试。' })}`;
      errorNode.hidden = false;
      return { status: 'error', error };
    }
  };
  const unmountContent = () => {
    memoryTransferView?.dispose(); memoryTransferView = null;
    apiSettingsView?.dispose?.(); apiSettingsView = null;
    vectorSettingsView?.dispose(); vectorSettingsView = null;
    promptsSettingsView?.dispose(); promptsSettingsView = null;
    updatesSettingsView?.dispose(); updatesSettingsView = null;
    v3FoundationView.deactivate();
    peopleProfilesView.deactivate();
    qianshiTimelineView.deactivate();
    qianchuangView.deactivate();
    storageManagementView.deactivate();
    view.replaceChildren();
    mountedContentView = null;
    settingsManagementError = null;
  };
  const scrollKey = () => screen === 'settings' ? 'settings' : activeTab;
  const rememberScroll = () => { if (body) scrollPositions.set(scrollKey(), body.scrollTop || 0); };
  const restoreScroll = key => { if (body) body.scrollTop = scrollPositions.get(key) || 0; };
  const showStatus = text => {
    activationEpoch += 1;
    unmountContent();
    const box = element('section', 'empty-state');
    box.append(element('h2', '', '千千结'), element('p', '', text));
    view.append(box);
  };
  async function activateFoundation() {
    if (host.hidden || screen !== 'content') return { status: 'closed' };
    if (!enabled) { showStatus('千千结当前已关闭。记忆不会读取后端或写入数据。'); return { status: 'disabled' }; }
    activationEpoch += 1;
    if (activeTab === 'profiles') {
      if (mountedContentView !== 'profiles') {
        unmountContent(); peopleProfilesView.mount(view); mountedContentView = 'profiles';
      }
      restoreScroll(activeTab);
      const result = await peopleProfilesView.activate();
      return result;
    }
    if (activeTab === 'qianshi') {
      if (mountedContentView !== 'qianshi') {
        unmountContent(); qianshiTimelineView.mount(view); mountedContentView = 'qianshi';
      }
      restoreScroll(activeTab);
      return qianshiTimelineView.activate();
    }
    if (activeTab === 'qianchuang') {
      if (mountedContentView !== 'qianchuang') {
        unmountContent(); qianchuangView.mount(view); mountedContentView = 'qianchuang';
      }
      restoreScroll(activeTab);
      return qianchuangView.activate();
    }
    v3FoundationView.setPage?.(activeTab === 'people' ? 'people' : 'memories');
    if (mountedContentView !== 'foundation') {
      unmountContent(); v3FoundationView.mount(view); mountedContentView = 'foundation';
    }
    restoreScroll(activeTab);
    const result = await v3FoundationView.activate();
    return result;
  }

  function selectTab(tab) {
    if (tab === 'settings') { if (screen !== 'settings') renderSettings(); return; }
    rememberScroll();
    activationEpoch += 1;
    screen = 'content';
    activeTab = tab;
    tabs.forEach(node => {
      const active = node.dataset.tab === activeTab;
      node.classList.toggle('active', active);
      node.setAttribute('aria-selected', String(active));
    });
    swipeGesture = null;
    void activateFoundation().catch(() => showStatus('当前聊天暂时无法读取千千结记忆。'));
  }

  function renderSettings({ focusSources = false } = {}) {
    rememberScroll();
    activationEpoch += 1;
    screen = 'settings';
    tabs.forEach(node => { const active = node.dataset.tab === 'settings'; node.classList.toggle('active', active); node.setAttribute('aria-selected', String(active)); });
    unmountContent();
    if (focusSources) { settingsDrawerState.open('general'); settingsDrawerState.open('worldbook'); }

    const page = element('section', 'settings-page');

    // 总开关：standalone 主控，统管整个插件（含记忆自动提取）。
    const master = element('div', 'master-switch');
    const toggle = element('label', 'setting-switch');
    const enabledInput = element('input');
    enabledInput.type = 'checkbox';
    enabledInput.checked = settings.get().pluginEnabled !== false;
    toggle.append(enabledInput, element('span', '', '启用千千结'));
    const enabledResult = element('p', 'settings-result');
    enabledInput.addEventListener('change', async () => {
      const previous = settings.isEnabled();
      const desired = enabledInput.checked;
      enabledInput.disabled = true;
      enabledResult.textContent = desired ? '正在开启并保存…' : '正在关闭并保存…';
      enabledResult.className = 'settings-result';
      let failurePhase = 'settingsSave';
      try {
        const applied = await applyPluginEnabledImmediately({ settings, enabled: desired, onChange: value => { failurePhase = 'pluginEnable'; return onPluginEnabledChange?.(value); } });
        if (applied.stale) return;
        enabled = applied.enabled;
        setEnabled(desired);
        enabledResult.textContent = desired ? '千千结已开启；酒馆正在后台保存设置。' : '千千结已关闭，已发出停止后台任务的请求；已有档案保留，酒馆正在后台保存设置。';
        enabledResult.className = 'settings-result success';
      } catch (error) {
        onPluginEnableFailure?.(error, failurePhase);
        enabled = previous;
        enabledInput.checked = previous;
        setEnabled(previous);
        const fallback = failurePhase === 'settingsSave' ? '设置保存失败，请重试。' : `${desired ? '启用' : '关闭'}千千结失败，请复制状态诊断。`;
        enabledResult.textContent = `${desired ? '启用' : '关闭'}失败，开关已退回原值：${publicErrorMessage(error, { fallback })}`;
        enabledResult.className = 'settings-result error';
      } finally {
        enabledInput.disabled = false;
      }
    });
    const masterRow = element('div', 'master-switch-row');
    masterRow.append(toggle);
    if (pluginUpdates) {
      updatesSettingsView = createPluginUpdatesView({ updates: pluginUpdates, dialog, documentRef, renderMarkdown: renderUpdateMarkdown });
      masterRow.append(updatesSettingsView.controls);
    }
    master.append(masterRow, enabledResult);
    if (updatesSettingsView) master.append(updatesSettingsView.feedback);
    page.append(master);

    const managementMount = element('div', 'qqj-settings-management');
    settingsManagementError = element('p', 'v3-foundation-feedback error');
    settingsManagementError.hidden = true;

    const groupOf = (key, title) => createSettingsDrawer({
      documentRef, title, level: 'group', id: `qqj-settings-group-${key}`,
      open: settingsDrawerState.isOpen(key, false),
      onToggle: open => settingsDrawerState.set(key, open),
    });
    const subOpen = key => settingsDrawerState.isOpen(key, false);
    const subToggle = key => open => settingsDrawerState.set(key, open);

    // 通用设置：世界书排除、提示词和外观即时保存；API 角色选择即时生效，配置编辑需点“保存设置”。
    const { drawer: general, body: generalBody } = groupOf('general', '通用设置');
    const api = createApiSettings({
      settings, apiTools, vectorIndex, documentRef,
      initialEditingRole: apiEditingRole, onEditingRoleChange: role => { apiEditingRole = role; },
      open: subOpen('api'), onToggle: subToggle('api'),
      advancedOpen: subOpen('api-advanced'), onAdvancedToggle: subToggle('api-advanced'),
      rerender: () => renderSettings(),
      isSevenDaysAvailable,
      confirmImpl: options => dialog?.confirm?.(options) ?? false,
      promptImpl: options => dialog?.prompt?.(options) ?? null,
      customImpl: options => dialog?.custom?.(options) ?? Promise.resolve(null),
    });
    apiSettingsView = api;
    const vector = createVectorApiSettings({ settings, vectorApi, vectorIndex, documentRef,
      open: subOpen('vector'), onToggle: subToggle('vector') });
    vectorSettingsView = vector;
    const worldbook = sourcePermissionView?.renderSettings?.({
      open: subOpen('worldbook'), onDrawerToggle: subToggle('worldbook'),
    });
    const prompts = createPromptsSettings({ settings, documentRef, open: subOpen('prompts'), onToggle: subToggle('prompts'), onStoryClockChange, subscribeSettingsChange, customImpl: options => dialog?.custom?.(options) });
    promptsSettingsView = prompts;
    const appearanceSettings = createAppearanceSettings({
      settings, documentRef, open: subOpen('appearance'), onToggle: subToggle('appearance'),
      applyAppearance: () => appearance.apply(),
    });
    generalBody.append(api.node, vector.node);
    if (worldbook) generalBody.append(worldbook);
    generalBody.append(prompts.node, appearanceSettings.node);
    page.append(general);

    let storageGroup;
    const storageOpen = settingsDrawerState.isOpen('storage', false);
    const syncStorageActivation = () => {
      if (memoryGroup.open && storageGroup?.open) void storageManagementView.activate();
      else storageManagementView.deactivate();
    };
    const { drawer: memoryGroup, body: memoryBody } = createSettingsDrawer({
      documentRef, title: '记忆设置', level: 'group', id: 'qqj-settings-group-memory',
      open: settingsDrawerState.isOpen('memory', false),
      onToggle: open => { settingsDrawerState.set('memory', open); syncStorageActivation(); },
    });
    const timeToggle = element('label', 'setting-switch');
    timeToggle.id = 'qqj-settings-time';
    const timeInput = element('input'); timeInput.type = 'checkbox'; timeInput.checked = settings.get().timeEvolutionEnabled === true;
    timeInput.setAttribute('aria-label', '时间推演');
    timeToggle.append(element('span', '', '时间推演'), timeInput);
    timeToggle.addEventListener('click', event => event.stopPropagation());
    timeInput.addEventListener('change', async () => {
      if (timeInput.checked && settings.get().timeEvolutionEnabled !== true && isSevenDaysLedgerInjectionEnabled?.()) {
        const confirmationEpoch = activationEpoch;
        timeInput.checked = false;
        timeInput.disabled = true;
        let confirmed;
        try {
          confirmed = await dialog?.confirm?.({ title: '时间参考重复注入', body: '构画的刻度已在注入时间参考，建议只启用一方。仍要开启时间推演吗？', confirmText: '仍要开启', cancelText: '取消' });
        } finally { timeInput.disabled = false; }
        if (!confirmed || confirmationEpoch !== activationEpoch || host.hidden) return;
        timeInput.checked = true;
      }
      settings.update({ timeEvolutionEnabled: timeInput.checked });
      await onTimeEvolutionChange?.();
    });
    memoryBody.append(timeToggle, element('p', 'settings-hint', '按剧情时间推算身体状态、周期与期限，直接读 AI 正文，使用召回 API 独立后台请求（每批最多一次）。“跟随摘要 API”会沿用摘要配置，要隔离额度请为召回单独选择预设。从当前楼开始追踪；旧楼请到“近期事项”补查。已保存结果可保留并续跑。与构画刻度建议只开一方注入。'));
    const autoHideToggle = element('label', 'setting-switch');
    autoHideToggle.id = 'qqj-settings-auto-hide';
    const autoHideInput = element('input'); autoHideInput.type = 'checkbox'; autoHideInput.checked = settings.get().autoHideEnabled === true;
    autoHideToggle.append(element('span', '', '自动隐藏'), autoHideInput);
    const keepRow = element('label', 'qqj-auto-hide-row');
    keepRow.append(element('span', '', '保留历史 AI 楼数'));
    const keepInput = element('input', 'settings-input settings-num'); keepInput.type = 'number'; keepInput.min = '1'; keepInput.max = '50'; keepInput.step = '1'; keepInput.value = String(settings.get().autoHideKeepAiCount ?? 3);
    keepRow.append(keepInput);
    const autoHideResult = element('p', 'settings-result');
    const applyAutoHide = async patch => {
      autoHideInput.disabled = true; keepInput.disabled = true; autoHideResult.className = 'settings-result'; autoHideResult.textContent = '正在保存并整理当前聊天…';
      let settingsApplied = false;
      try {
        settings.update(patch); settingsApplied = true;
        const current = settings.get();
        autoHideInput.checked = current.autoHideEnabled === true; keepInput.value = String(current.autoHideKeepAiCount);
        const applied = await onAutoHideChange?.({ enabled: current.autoHideEnabled, keepAiCount: current.autoHideKeepAiCount });
        if (applied?.status === 'disabled') {
          autoHideResult.textContent = '设置已应用；重新启用千千结后生效。';
          autoHideResult.className = 'settings-result success';
          return;
        }
        if (!['applied', 'unchanged'].includes(applied?.status)) {
          const reason = ({ stale: '当前聊天已变化', busy: '当前记忆任务仍在运行', syncing: '记忆仍在读取', unavailable: '当前记忆暂不可用', stopped: '整理已停止', disposed: '自动隐藏任务已结束' })[applied?.status] ?? '本次整理尚未完成';
          autoHideResult.textContent = `设置已应用；${reason}，${current.autoHideEnabled ? '本次自动隐藏尚未完成' : '本次尚未确认消息已全部恢复'}。`;
          return;
        }
        autoHideResult.textContent = current.autoHideEnabled ? `已开启；后续保留最近 ${current.autoHideKeepAiCount} 个 AI 楼，并另留当前回复供重生成；已隐藏楼保持隐藏。` : '已关闭；由千千结隐藏的消息已恢复。';
        autoHideResult.className = 'settings-result success';
      } catch (error) {
        autoHideResult.textContent = `${settingsApplied ? '设置已应用，' : '设置更新未完成，'}自动隐藏未完成：${publicErrorMessage(error, { fallback: '操作失败。' })}`;
        autoHideResult.className = 'settings-result error';
      } finally { autoHideInput.disabled = false; keepInput.disabled = false; }
    };
    autoHideInput.addEventListener('change', () => { void applyAutoHide({ autoHideEnabled: autoHideInput.checked }); });
    keepInput.addEventListener('change', () => { void applyAutoHide({ autoHideKeepAiCount: Number(keepInput.value) }); });
    const recallRow = element('label', 'qqj-auto-hide-row'); recallRow.id = 'qqj-settings-recall-limit';
    recallRow.append(element('span', '', '召回上限（token）'));
    const recallInput = element('input', 'settings-input settings-num'); recallInput.type = 'number';
    recallInput.min = '800'; recallInput.max = '32000'; recallInput.step = '1'; recallInput.value = String(settings.get().recallTokenLimit ?? 8000);
    recallInput.setAttribute('aria-label', '召回上限（token）');
    const recallResult = element('p', 'settings-result'); recallResult.setAttribute('aria-live', 'polite');
    recallInput.addEventListener('change', () => {
      const value = Number(recallInput.value);
      if (!Number.isInteger(value) || value < 800 || value > 32000) { recallInput.value = String(settings.get().recallTokenLimit ?? 8000); recallResult.className = 'settings-result error'; recallResult.textContent = '请填 800–32000 的整数，已保留上次设置。'; return; }
      settings.update({ recallTokenLimit: value }); recallInput.value = String(settings.get().recallTokenLimit);
      recallResult.className = 'settings-result success'; recallResult.textContent = '已保存，下次新计算召回时生效。';
    });
    recallRow.append(recallInput);
    const recallHint = element('p', 'settings-hint', '所有聊天共用，默认 8000，可填 800–32000。下次新计算召回时生效；前情与千事共用估算预算，实际注入量也受上下文限制。已冻结回执继续复用。');
    const calendarContext = calendarContextProvider();
    const calendarRow = element('div', 'qqj-calendar-row'); calendarRow.id = 'qqj-settings-calendar';
    calendarRow.append(element('span', '', '历法选择'));
    const choices = element('div', 'qqj-calendar-choices'); choices.setAttribute('role', 'group'); choices.setAttribute('aria-label', '历法选择');
    const calendarInputs = [4, 12].map(months => {
      const label = element('label', 'setting-switch'), input = element('input'); input.type = 'checkbox';
      input.setAttribute('aria-label', `${months}个月`); input.checked = (calendarContext.calendar?.months ?? 12) === months;
      input.disabled = !calendarContext.chatId; label.append(element('span', '', String(months)), input); choices.append(label);
      return { months, input };
    });
    calendarRow.append(choices);
    const prefixRow = element('label', 'qqj-calendar-row'); prefixRow.append(element('span', '', '特殊年'));
    const prefixInput = element('input', 'settings-input qqj-calendar-prefix'); prefixInput.type = 'text'; prefixInput.maxLength = 40;
    prefixInput.placeholder = '如：启航'; prefixInput.value = calendarContext.calendar?.prefix ?? ''; prefixInput.disabled = !calendarContext.chatId;
    prefixInput.setAttribute('aria-label', '特殊纪年名称'); prefixRow.append(prefixInput);
    const calendarResult = element('p', 'settings-result'); calendarResult.hidden = true;
    const syncCalendarInputs = () => {
      const saved = calendarContextProvider().calendar;
      for (const { months, input } of calendarInputs) input.checked = (saved?.months ?? 12) === months;
      prefixInput.value = saved?.prefix ?? '';
    };
    const changeCalendar = async months => {
      const prefix = prefixInput.value.normalize('NFKC').trim();
      const saved = calendarContextProvider();
      if (saved.chatId !== calendarContext.chatId) { syncCalendarInputs(); return; }
      if (saved.calendar?.months === months && saved.calendar.prefix === prefix) { syncCalendarInputs(); return; }
      const confirmationEpoch = activationEpoch;
      for (const { input } of calendarInputs) input.disabled = true;
      prefixInput.disabled = true; calendarResult.hidden = true;
      try {
        const confirmed = await dialog?.confirm?.({ title: '确认历法', body: '仅当前聊天生效，仅影响间隔计算。', confirmText: '确认', cancelText: '取消' });
        if (!confirmed || confirmationEpoch !== activationEpoch || calendarContextProvider().chatId !== calendarContext.chatId) return;
        await onCalendarChange?.({ chatId: calendarContext.chatId, calendar: { months, prefix } });
      } catch (error) {
        if (confirmationEpoch === activationEpoch) { calendarResult.hidden = false; calendarResult.className = 'settings-result error'; calendarResult.textContent = publicErrorMessage(error, { fallback: '历法未保存，请重试。' }); }
      } finally {
        syncCalendarInputs();
        for (const { input } of calendarInputs) input.disabled = !calendarContextProvider().chatId;
        prefixInput.disabled = !calendarContextProvider().chatId;
      }
    };
    for (const { months, input } of calendarInputs) input.addEventListener('change', () => {
      for (const choice of calendarInputs) choice.input.checked = choice.months === months;
      return changeCalendar(months);
    });
    prefixInput.addEventListener('change', () => changeCalendar(calendarInputs.find(({ input }) => input.checked)?.months ?? 12));
    const coreCacheToggle = element('label', 'setting-switch');
    coreCacheToggle.id = 'qqj-settings-core-cache';
    const coreCacheInput = element('input'); coreCacheInput.type = 'checkbox'; coreCacheInput.checked = settings.get().coreCacheEnabled !== false;
    coreCacheInput.setAttribute('aria-label', '浏览器缓存（IndexedDB）');
    coreCacheToggle.append(element('span', '', '浏览器缓存（IndexedDB）'), coreCacheInput);
    coreCacheToggle.addEventListener('click', event => event.stopPropagation());
    const coreCacheHint = element('p', 'settings-hint', '关闭不会删除记忆，之后直接从正式存储读取，打开长聊天可能更慢。更改后整页刷新酒馆生效。');
    const coreCacheResult = element('p', 'settings-result');
    coreCacheResult.id = 'qqj-settings-core-cache-result';
    coreCacheInput.addEventListener('change', () => {
      settings.update({ coreCacheEnabled: coreCacheInput.checked });
      coreCacheResult.textContent = '设置已修改；整页刷新酒馆后生效。';
      coreCacheResult.className = 'settings-result success';
    });
    memoryBody.append(coreCacheToggle, coreCacheHint, coreCacheResult);
    const storageDrawer = createSettingsDrawer({
      documentRef, title: '存储管理', level: 'sub', id: 'qqj-settings-sub-storage', open: storageOpen,
      onToggle: open => { settingsDrawerState.set('storage', open); syncStorageActivation(); },
    });
    storageGroup = storageDrawer.drawer;
    const storageMount = element('div');
    storageManagementView.mount(storageMount);
    storageDrawer.body.append(storageMount);
    memoryTransferView = memoryTransferViewFactory?.({ open: settingsDrawerState.isOpen('memory-transfer', false),
      onToggle: open => settingsDrawerState.set('memory-transfer', open) }) ?? null;
    if (memoryTransferView) storageDrawer.body.append(memoryTransferView.node);
    memoryBody.append(autoHideToggle, keepRow, autoHideResult, recallRow, recallHint, recallResult, calendarRow, prefixRow,
      element('p', 'settings-hint', '历法用于推算时间间隔，仅当前聊天生效。特殊年只填年份前的完整纪年名称，不填数字或“年”。'),
      element('p', 'settings-hint', '例：启航387年，填启航。'), calendarResult, storageGroup);
    page.append(memoryGroup);

    page.append(managementMount, settingsManagementError);

    const { drawer: documentationGroup, body: documentationBody } = groupOf('documentation', '教程与配置文件');
    const tutorialActions = element('div', 'settings-document-row');
    const tutorial = element('button', 'secondary-action', '教程文档'); tutorial.type = 'button';
    tutorial.addEventListener('click', () => { void openHelpGuide({ documentRef, customImpl: options => dialog?.custom?.(options) }); });
    tutorialActions.append(element('span', '', '教程文档'), tutorial);
    const apiActions = element('div', 'settings-document-row');
    const copyExample = element('button', 'secondary-action', '复制接口示例'); copyExample.type = 'button';
    const copyFeedback = element('span', 'settings-hint', documentationCopyFeedback), fallbackHost = element('div');
    const updateCopyResult = () => {
      copyFeedback.textContent = documentationCopyFeedback;
      fallbackHost.replaceChildren();
      if (!documentationFallbackText) return;
      const fallback = element('textarea', 'v3-diagnostic-fallback');
      fallback.value = documentationFallbackText; fallback.textContent = documentationFallbackText; fallback.readOnly = true;
      fallbackHost.append(element('p', 'settings-hint', '调用示例（长按全选复制）'), fallback);
    };
    copyExample.addEventListener('click', async () => { await copyPublicApiExample(); updateCopyResult(); });
    apiActions.append(element('span', '', 'API 接口'), copyExample);
    copyFeedback.setAttribute('role', 'status');
    documentationBody.append(tutorialActions, apiActions);
    if (updatesSettingsView) documentationBody.append(updatesSettingsView.noticeRow);
    documentationBody.append(copyFeedback, fallbackHost);
    updateCopyResult();
    page.append(documentationGroup);

    v3FoundationView.mount(managementMount, { page: 'management' });
    mountedContentView = 'foundation-settings';
    view.append(page);
    if (enabled) void activateManagement();
    syncStorageActivation();
    restoreScroll('settings');
    if (focusSources) worldbook?.scrollIntoView?.({ block: 'start' });
  }

  function show(nextTrigger) {
    void pluginUpdates?.ensureChecked();
    trigger = nextTrigger ?? trigger;
    host.hidden = false;
    host.setAttribute('aria-hidden', 'false');
    geometry.restore();
    let result = { status: 'ready' };
    if (screen === 'settings') renderSettings();
    else result = activateFoundation();
    root.querySelector('.close')?.focus?.();
    return result;
  }

  function close({ restoreFocus = true } = {}) {
    memoryTransferView?.dispose(); memoryTransferView = null;
    rememberScroll();
    activationEpoch += 1;
    apiSettingsView?.dispose?.(); apiSettingsView = null;
    vectorSettingsView?.dispose(); vectorSettingsView = null;
    promptsSettingsView?.dispose(); promptsSettingsView = null;
    updatesSettingsView?.dispose(); updatesSettingsView = null;
    v3FoundationView.deactivate();
    peopleProfilesView.deactivate();
    qianshiTimelineView.deactivate();
    qianchuangView.deactivate();
    storageManagementView.deactivate();
    geometry.cancelGesture();
    swipeGesture = null;
    backdropGesture = null;
    dialog?.closeAll?.();
    host.hidden = true;
    host.setAttribute('aria-hidden', 'true');
    const previous = trigger;
    trigger = null;
    if (restoreFocus) previous?.focus?.();
  }

  function openVectorSettings() {
    if (screen !== 'settings') return false;
    settingsDrawerState.open('general');
    settingsDrawerState.open('vector');
    const general = view?.querySelector?.('#qqj-settings-group-general');
    const vector = view?.querySelector?.('#qqj-settings-vector-api');
    if (!general || !vector) return false;
    // 直接展开已有节点，以保留未保存的 API 输入。
    general.open = true; vector.open = true;
    vector.scrollIntoView?.({ block: 'center' });
    vector.querySelector?.('summary')?.focus?.();
    return true;
  }

  function setEnabled(value) {
    enabled = value === true;
    if (!enabled) {
      activationEpoch += 1;
      v3FoundationView.deactivate();
      qianshiTimelineView.deactivate();
    qianchuangView.deactivate();
      if (!host.hidden && screen === 'content') showStatus('千千结当前已关闭。设置仍可打开。');
    } else if (!host.hidden && screen === 'content') void activateFoundation().catch(() => showStatus('当前聊天暂时无法读取千结记忆。'));
    else if (!host.hidden && screen === 'settings') void activateManagement();
  }

  const mobile = () => Number(documentRef.defaultView?.innerWidth) <= 640 || documentRef.defaultView?.matchMedia?.('(max-width: 640px)')?.matches === true;
  const blocksSwipe = target => Boolean(target?.closest?.('input,textarea,select,[contenteditable="true"],.qqj-inline-select,.qqj-profile-switcher,.qqj-relation-switcher,.qqj-model-list-items,.source-permission-list,.v3-memory-json,.v3-recall-injection,.qqj-dialog-overlay'));
  const point = event => event.touches?.[0] ?? event.changedTouches?.[0] ?? null;
  body?.addEventListener?.('touchstart', event => {
    const touch = point(event);
    if (!mobile() || !touch || event.touches?.length !== 1 || blocksSwipe(event.target)) { swipeGesture = null; return; }
    swipeGesture = { x: touch.clientX, y: touch.clientY, dx: 0, dy: 0, horizontal: false };
  }, { passive: true });
  body?.addEventListener?.('touchmove', event => {
    if (!swipeGesture) return; const touch = point(event); if (!touch) return;
    swipeGesture.dx = touch.clientX - swipeGesture.x; swipeGesture.dy = touch.clientY - swipeGesture.y;
    if (!swipeGesture.horizontal && Math.abs(swipeGesture.dy) > Math.abs(swipeGesture.dx)) { swipeGesture = null; return; }
    if (Math.abs(swipeGesture.dx) >= 12 && Math.abs(swipeGesture.dx) > Math.abs(swipeGesture.dy) * 1.35) { swipeGesture.horizontal = true; event.preventDefault?.(); }
  }, { passive: false });
  body?.addEventListener?.('touchend', event => {
    if (!swipeGesture) return; const touch = point(event); if (touch) { swipeGesture.dx = touch.clientX - swipeGesture.x; swipeGesture.dy = touch.clientY - swipeGesture.y; }
    const gesture = swipeGesture; swipeGesture = null;
    if (Math.abs(gesture.dx) < 60 || Math.abs(gesture.dx) <= Math.abs(gesture.dy) * 1.35) return;
    event.preventDefault?.();

    const swipeTabs = ['profiles', 'events', 'qianshi', 'qianchuang', 'people', 'settings'], current = screen === 'settings' ? 'settings' : activeTab, index = swipeTabs.indexOf(current), next = index + (gesture.dx < 0 ? 1 : -1);
    if (next >= 0 && next < swipeTabs.length) selectTab(swipeTabs[next]);
  }, { passive: false });
  body?.addEventListener?.('touchcancel', () => { swipeGesture = null; }, { passive: true });

  const isForeignWindow = event => {
    const path = event.composedPath?.();
    if (path?.includes(panel)) return false;
    return path?.some(node => node?.matches?.('button,input,textarea,select,a[href],label,summary,[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex="-1"]),[role~="button"],[role~="link"],[role~="checkbox"],[role~="radio"],[role~="switch"],[role~="textbox"],dialog,[role~="dialog"],[role~="alertdialog"],[role~="menu"],[role~="listbox"],[role~="combobox"]')
      || ['true', 'menu', 'listbox', 'tree', 'grid', 'dialog'].includes(node?.getAttribute?.('aria-haspopup'))
      || typeof node?.popover === 'string' && node.matches?.(':popover-open')
      || node?.nodeType === 11 && node.host !== host
      && documentRef.defaultView?.getComputedStyle?.(node.host)?.position === 'fixed');
  };
  const isBackdrop = event => {
    const path = event.composedPath?.();
    const foreignWindow = path?.some(node => node !== panel && (node?.matches?.('dialog,[role~="dialog"],[role~="alertdialog"],[role~="menu"],[role~="listbox"],[role~="combobox"]')
      || typeof node?.popover === 'string' && node.matches?.(':popover-open'))
      || node?.nodeType === 11 && node.host !== host
      && documentRef.defaultView?.getComputedStyle?.(node.host)?.position === 'fixed');
    const inside = path?.includes(panel) ?? panel?.contains?.(event.target);
    const rect = inside ? panel?.getBoundingClientRect?.() : null;
    const outsidePoint = rect && (event.clientX < rect.left || event.clientX > rect.left + rect.width
      || event.clientY < rect.top || event.clientY > rect.top + rect.height);
    return mobile() && !host.hidden && !dialog?.hasActive?.() && !foreignWindow && (!inside || outsidePoint);
  };
  const moveBackdrop = event => {
    if (backdropGesture?.id === event.pointerId && Math.hypot(event.clientX - backdropGesture.x, event.clientY - backdropGesture.y) > 5) backdropGesture.moved = true;
  };
  documentRef.addEventListener?.('pointerdown', event => {
    backdropGesture = event.button === 0 && event.isPrimary !== false && isBackdrop(event)
      ? { id: event.pointerId, x: event.clientX, y: event.clientY, up: false, moved: false } : null;
  }, true);
  documentRef.addEventListener?.('pointermove', moveBackdrop, true);
  documentRef.addEventListener?.('pointerup', event => {
    if (backdropGesture?.id !== event.pointerId) { backdropGesture = null; return; }
    moveBackdrop(event);
    backdropGesture.up = isBackdrop(event);
  }, true);
  documentRef.addEventListener?.('pointercancel', () => { backdropGesture = null; }, true);
  documentRef.addEventListener?.('click', event => {
    const outsideClick = backdropGesture?.up && !backdropGesture.moved && mobile() && !host.hidden && !dialog?.hasActive?.();
    backdropGesture = null;
    if (outsideClick) {
      if (event.composedPath?.().includes(panel)) {
        event.preventDefault?.();
        event.stopImmediatePropagation?.();
      }
      close({ restoreFocus: false });
    }
  }, true);
  root.querySelector('.close')?.addEventListener('click', close);
  themeButton?.addEventListener('click', () => {
    const current = settings.get().appearanceTheme ?? 'auto';
    settings.update({ appearanceTheme: current === 'auto' ? 'day' : current === 'day' ? 'night' : 'auto' });
    appearance.apply();
    const select = root.querySelector('#qqj-appearance-theme'); if (select) select.value = settings.get().appearanceTheme;
  });
  fabToggleButton?.addEventListener('click', () => {
    const showFab = settings.get().fabShow === false;
    settings.update({ fabShow: showFab }); syncHeader(appearance.getState()); onFabShowChange?.(showFab);
  });
  tabs.forEach(tab => tab.addEventListener('click', () => selectTab(tab.dataset.tab)));
  documentRef.addEventListener?.('keydown', event => {
    if (event.key !== 'Escape' || host.hidden || event.defaultPrevented || event.isComposing) return;
    if (isForeignWindow(event)) return;
    if (dialog?.hasActive?.()) { dialog.cancelTop(); event.preventDefault?.(); return; }
    close();
  });

  return Object.freeze({ setActivity,
    host,
    root,
    show,
    openMemory(nextTrigger) { selectTab('events'); return show(nextTrigger); },
    openVectorSettings,
    close,
    setEnabled,
    showStatus,
    openSourceSettings: () => renderSettings({ focusSources: true }),
    activateFoundation,
    syncAppearance: () => appearance.apply(),
    async refresh() {
      if (host.hidden || screen !== 'content') return { status: 'closed' };
      v3FoundationView.deactivate();
      qianshiTimelineView.deactivate();
    qianchuangView.deactivate();
      return activateFoundation();
    },
    getState: () => ({ enabled, activeTab, screen, open: !host.hidden }),
  });
}
