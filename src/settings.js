import { ttDaily } from './tt-daily.js';
import { getSharedBodyWrappers, updateSharedBodyWrappers } from './shared-body-wrappers.js';
import { initializeSharedProcessingPrompt, getSharedProcessingPrompt, updateSharedProcessingPrompt } from './shared-processing-prompt.js';
import { normalizeStoryClockReferenceTags } from './story-clock.js';
import { normalizeStoryCalendar } from './v3/calendar-rules.js';

export const SETTINGS_ID = 'qianqianjie';

export const DEFAULT_SETTINGS = Object.freeze({
  pluginEnabled: true,
  coreCacheEnabled: true,
  storyClockEnabled: true,
  timeEvolutionEnabled: false,
  storyCalendars: {},
  storyCalendarArchives: {},
  qianchuangBasemaps: {},
  storyClockPrompt: '',
  storyClockReferenceTags: '',
  autoMemoryBatchSize: 1,
  autoHideEnabled: true,
  autoHideKeepAiCount: 3,
  storageAutoCleanupEnabled: true,
  storageAutoCleanupProgress: {},
  storageTrashGcLastCompletedAt: '',
  apiMode: 'auto',
  selectedSevenDaysPresetId: '',
  summaryPresetId: '',
  recallPresetId: '',
  qianyuPresetId: '',
  recallTokenLimit: 8000,
  vectorEnabled: false,
  vectorPresetId: '',
  vectorUrl: '',
  vectorKey: '',
  vectorModel: '',
  apiUrl: '',
  apiKey: '',
  apiModel: '',
  apiExcludeParams: [],
  apiAdditionalParams: '',
  apiQianqianjieTemperature: null,
  apiTimeoutSec: 180,
  apiStream: false,
  apiPresets: [],
  apiPresetActiveId: '',
  sharedApiMigrationVersion: 0,
  sourceWorldInfoExcludedBooks: [],
  sourceKeepTags: 'content',
  sourceExtraTags: '',
  processingPrompt: '',
  summaryPrompt: '',
  csePrompt: '',
  profilePrompt: '',
  avatarPrompt: '',
  appearanceTheme: 'auto',
  inlineRecallVisible: true,
  inlineMemoryVisible: true,
  threadEchoEnabled: false,
  fabShow: true,
  appearanceScale: 1,
  appearanceFontCssUrl: '',
  appearanceFontFamily: '',
});

const API_MODES = new Set(['auto', 'seven-preset']);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const text = value => typeof value === 'string' ? value : '';
const APPEARANCE_THEMES = new Set(['auto', 'day', 'night']);
const normalizeScale = value => Math.min(1.5, Math.max(0.75, Number.isFinite(Number(value)) ? Number(value) : 1));
const normalizeStorageCleanupProgress = value => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).filter(([chatId, count]) => /^[0-9a-f-]{36}$/i.test(chatId) && Number.isSafeInteger(count) && count >= 0))
  : {};
const normalizeStoryCalendars = value => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).flatMap(([chatId,raw])=>{
      const calendar = /^[0-9a-f-]{36}$/iu.test(chatId) && normalizeStoryCalendar(raw);
      return calendar ? [[chatId,calendar]] : [];
    })) : {};
export function normalizeRecallTokenLimit(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 800 && number <= 32000 ? number : 8000;
}

export function normalizeAutoMemoryBatchSize(value) {
  return 1;
}

export function normalizeAutoHideKeepAiCount(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 50 ? number : 3;
}

export function normalizeTimeout(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 5 && number <= 600 ? number : 180;
}

export function normalizeRetryCount(value) {
  if (!['number', 'string'].includes(typeof value) || typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 && Number.isSafeInteger(number + 1) ? number : null;
}

export function normalizeTemperature(value) {
  if (value === null || value === undefined || typeof value === 'string' && value.trim() === '') return null;
  if (!['number', 'string'].includes(typeof value)) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 2 ? number : null;
}

export function parseExcludeParams(value) {
  const values = Array.isArray(value) ? value : String(value ?? '').split(/[\n,，]/);
  return [...new Set(values.map(item => String(item).trim()).filter(Boolean))];
}

// 附加字段只控制模型参数；连接、认证、材料与结构化输出仍由千千结的任务合同决定。
const ADDITIONAL_RESERVED_KEYS = new Set(['chat_completion_source', 'reverse_proxy', 'proxy_password', 'custom_url', 'custom_include_body', 'custom_include_headers', 'custom_exclude_body', 'base_url', 'api_key', 'apiKey', 'key', 'headers', 'secret_id', 'secretId', 'model', 'messages', 'prompt', 'json_schema', 'response_format', 'stream']);
export function parseAdditionalParams(value) {
  if (value == null || typeof value === 'string' && !value.trim()) return {};
  if (typeof value !== 'string') throw new TypeError('附加参数须为 JSON 对象。');
  let parsed;
  try { parsed = JSON.parse(value); }
  catch { throw new TypeError('附加参数须为 JSON 对象。'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('附加参数须为 JSON 对象。');
  const validate = item => {
    if (item === null || ['string', 'boolean'].includes(typeof item)) return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object') throw new TypeError('附加参数须为 JSON 对象。');
    for (const [key, child] of Object.entries(item)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new TypeError('附加参数包含不支持的字段。');
      validate(child);
    }
  };
  validate(parsed);
  if (Object.keys(parsed).some(key => ADDITIONAL_RESERVED_KEYS.has(key))) throw new TypeError('附加参数不能覆盖连接、模型、消息或输出格式。');
  return parsed;
}

export function normalizePreset(value = {}) {
  const normalized = {
    id: text(value.id).trim(),
    name: text(value.name).trim() || '未命名',
    url: text(value.url).trim(),
    key: text(value.key).trim(),
    model: text(value.model).trim(),
    excludeParams: parseExcludeParams(value.excludeParams),
    timeoutSec: normalizeTimeout(value.timeoutSec),
    stream: value.stream === true,
  };
  const qqjRetryCount = normalizeRetryCount(value.qqjRetryCount);
  if (qqjRetryCount !== null) normalized.qqjRetryCount = qqjRetryCount;
  const qqjTemperature = normalizeTemperature(value.qqjTemperature);
  if (qqjTemperature !== null) normalized.qqjTemperature = qqjTemperature;
  if (text(value.qqjAdditionalParams).trim()) normalized.qqjAdditionalParams = text(value.qqjAdditionalParams).trim();
  return normalized;
}

export function createPresetId(now = Date.now, random = Math.random) {
  return `q${now().toString(36)}${random().toString(36).slice(2, 7)}`;
}

const pluginEnabledFlows = new WeakMap();

export async function applyPluginEnabledImmediately({ settings, enabled, onChange } = {}) {
  if (!settings || typeof settings.update !== 'function' || typeof settings.isEnabled !== 'function') throw new TypeError('千千结总开关设置存储无效');
  const previous = settings.isEnabled();
  const desired = enabled === true;
  const flow = pluginEnabledFlows.get(settings) ?? { sequence: 0, tail: Promise.resolve() };
  pluginEnabledFlows.set(settings, flow);
  const sequence = ++flow.sequence;
  try { settings.update({ pluginEnabled: desired }, { observeSaveFailure: true }); }
  catch (error) {
    try { settings.update({ pluginEnabled: previous }); } catch { /* restore the in-memory truth even if host scheduling also fails */ }
    throw error;
  }
  const task = flow.tail.catch(() => {}).then(async () => {
    if (sequence !== flow.sequence) return Object.freeze({ enabled: settings.isEnabled(), previous, persistence: 'scheduled', stale: true });
    try {
      await onChange?.(desired);
      if (sequence !== flow.sequence) return Object.freeze({ enabled: settings.isEnabled(), previous, persistence: 'scheduled', stale: true });
      return Object.freeze({ enabled: desired, previous, persistence: 'scheduled', stale: false });
    } catch (error) {
      if (sequence !== flow.sequence) return Object.freeze({ enabled: settings.isEnabled(), previous, persistence: 'scheduled', stale: true });
      if (sequence === flow.sequence) {
        try { settings.update({ pluginEnabled: previous }); } catch { /* in-memory rollback happens before host save scheduling */ }
        try { await onChange?.(previous); } catch { /* rollback is best effort */ }
      }
      throw error;
    }
  });
  flow.tail = task.catch(() => {});
  return task;
}

const normalizeQianchuangBasemaps = value => Object.fromEntries(Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {}).filter(([id, type]) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id) && ['modern','town','palace','modern-town','old-town','sci-fi'].includes(type)));

export function createSettingsStore({ extensionSettings, save = () => {}, now, random } = {}) {
  if (!extensionSettings || typeof extensionSettings !== 'object') throw new Error('千千结设置存储不可用');
  // 宿主将空映射读作数组时，命名属性在页面内可用，却会被 JSON 序列化丢弃。
  const settingsObject = key => {
    const value = extensionSettings[key];
    if (Array.isArray(value)) extensionSettings[key] = { ...value };
    else if (!value || typeof value !== 'object') extensionSettings[key] = {};
    return extensionSettings[key];
  };
  settingsObject(SETTINGS_ID);
  const wrappers = () => {
    const shared = settingsObject('schedule-planner');
    // 宿主也可能将内层空映射还原成数组。共享区已存在时，缺项只用正文解析的默认值。
    const value = getSharedBodyWrappers(extensionSettings);
    if (Array.isArray(value)) shared.bodyWrappers = { ...value };
    else if (!value || typeof value !== 'object') shared.bodyWrappers = {};
    const rules = shared.bodyWrappers;
    rules.keepTags ??= 'content';
    rules.extraTags ??= '';
    return rules;
  };
  wrappers();
  initializeSharedProcessingPrompt(extensionSettings, () => notify());
  const get = () => {
    const settings = settingsObject(SETTINGS_ID);
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) if (!own(settings, key)) {
      settings[key] = Array.isArray(value) ? [] : (value && typeof value === 'object' ? {} : value);
    }
    if (!API_MODES.has(settings.apiMode)) settings.apiMode = 'auto';
    if (!Array.isArray(settings.apiExcludeParams)) settings.apiExcludeParams = [];
    if (!Array.isArray(settings.apiPresets)) settings.apiPresets = [];
    if (!Array.isArray(settings.sourceWorldInfoExcludedBooks)) settings.sourceWorldInfoExcludedBooks = [];
    if (!APPEARANCE_THEMES.has(settings.appearanceTheme)) settings.appearanceTheme = 'auto';
    settings.inlineRecallVisible = settings.inlineRecallVisible !== false;
    settings.inlineMemoryVisible = settings.inlineMemoryVisible !== false;
    settings.threadEchoEnabled = settings.threadEchoEnabled === true;
    settings.coreCacheEnabled = settings.coreCacheEnabled !== false;
    settings.fabShow = settings.fabShow !== false;
    settings.appearanceScale = normalizeScale(settings.appearanceScale);
    settings.apiTimeoutSec = normalizeTimeout(settings.apiTimeoutSec);
    settings.autoMemoryBatchSize = normalizeAutoMemoryBatchSize(settings.autoMemoryBatchSize);
    settings.timeEvolutionEnabled = settings.timeEvolutionEnabled === true;
    settings.storyCalendars = normalizeStoryCalendars(settings.storyCalendars);
    settings.qianchuangBasemaps = normalizeQianchuangBasemaps(settings.qianchuangBasemaps);
    settings.autoHideEnabled = settings.autoHideEnabled === true;
    settings.autoHideKeepAiCount = normalizeAutoHideKeepAiCount(settings.autoHideKeepAiCount);
    settings.recallTokenLimit = normalizeRecallTokenLimit(settings.recallTokenLimit);
    settings.storageAutoCleanupEnabled = settings.storageAutoCleanupEnabled === true;
    settings.storageAutoCleanupProgress = normalizeStorageCleanupProgress(settings.storageAutoCleanupProgress);
    settings.storageTrashGcLastCompletedAt = Number.isFinite(Date.parse(settings.storageTrashGcLastCompletedAt))
      ? new Date(settings.storageTrashGcLastCompletedAt).toISOString() : '';
    settings.storyClockReferenceTags = normalizeStoryClockReferenceTags(settings.storyClockReferenceTags).join(',');
    return settings;
  };
  function notify(observeSaveFailure = false) {
    try { return save(); }
    catch (error) { if (observeSaveFailure) throw error; }
  }
  const persistApiEdit = (value, options, rollback) => {
    if (options?.observeSaveFailure !== true) { notify(); return value; }
    const failed = error => { rollback(); throw error; };
    let saved;
    try { saved = notify(true); } catch (error) { return failed(error); }
    return saved && typeof saved.then === 'function' ? Promise.resolve(saved).then(() => value, failed) : value;
  };
  const restoreApiFields = (target, before, applied) => {
    for (const key of Object.keys(before)) if (JSON.stringify(target[key]) === JSON.stringify(applied[key])) target[key] = before[key];
  };
  const update = (patch, { observeSaveFailure = false } = {}) => {
    if (own(patch, 'apiAdditionalParams')) parseAdditionalParams(patch.apiAdditionalParams);
    const settings = get();
    if (own(patch, 'pluginEnabled')) settings.pluginEnabled = patch.pluginEnabled !== false;
    if (own(patch, 'coreCacheEnabled')) settings.coreCacheEnabled = patch.coreCacheEnabled !== false;
    if (own(patch, 'timeEvolutionEnabled')) settings.timeEvolutionEnabled = patch.timeEvolutionEnabled === true;
    if (own(patch, 'qianchuangBasemaps')) settings.qianchuangBasemaps = normalizeQianchuangBasemaps(patch.qianchuangBasemaps);
    if (own(patch, 'storyCalendars')) settings.storyCalendars = normalizeStoryCalendars(patch.storyCalendars);
    if (own(patch,'storyCalendarArchives')) settings.storyCalendarArchives = Object.fromEntries(Object.entries(patch.storyCalendarArchives ?? {})
      .filter(([chatId])=>/^[0-9a-f-]{36}$/iu.test(chatId))
      .map(([chatId,modes])=>[chatId,Object.fromEntries(Object.entries(modes ?? {}).flatMap(([mode,raw])=>{
        const calendar = normalizeStoryCalendar(raw);
        return calendar && ['4','12','axis'].includes(mode) ? [[mode,calendar]] : [];
      }))]));
    if (own(patch, 'storyClockEnabled')) settings.storyClockEnabled = patch.storyClockEnabled !== false;
    if (own(patch, 'storyClockPrompt')) settings.storyClockPrompt = text(patch.storyClockPrompt);
    if (own(patch, 'storyClockReferenceTags')) settings.storyClockReferenceTags = normalizeStoryClockReferenceTags(patch.storyClockReferenceTags).join(',');
    if (own(patch, 'autoMemoryBatchSize')) settings.autoMemoryBatchSize = normalizeAutoMemoryBatchSize(patch.autoMemoryBatchSize);
    if (own(patch, 'autoHideEnabled')) settings.autoHideEnabled = patch.autoHideEnabled === true;
    if (own(patch, 'autoHideKeepAiCount')) settings.autoHideKeepAiCount = normalizeAutoHideKeepAiCount(patch.autoHideKeepAiCount);
    if (own(patch, 'storageAutoCleanupEnabled')) settings.storageAutoCleanupEnabled = patch.storageAutoCleanupEnabled === true;
    if (own(patch, 'storageAutoCleanupProgress')) settings.storageAutoCleanupProgress = normalizeStorageCleanupProgress(patch.storageAutoCleanupProgress);
    if (own(patch, 'storageTrashGcLastCompletedAt')) settings.storageTrashGcLastCompletedAt = Number.isFinite(Date.parse(patch.storageTrashGcLastCompletedAt))
      ? new Date(patch.storageTrashGcLastCompletedAt).toISOString() : '';
    if (own(patch, 'apiMode')) settings.apiMode = API_MODES.has(patch.apiMode) ? patch.apiMode : 'auto';
    if (own(patch, 'selectedSevenDaysPresetId')) settings.selectedSevenDaysPresetId = text(patch.selectedSevenDaysPresetId).trim();
    if (own(patch, 'summaryPresetId')) settings.summaryPresetId = text(patch.summaryPresetId).trim();
    if (own(patch, 'recallPresetId')) settings.recallPresetId = text(patch.recallPresetId).trim();
    if (own(patch, 'qianyuPresetId')) settings.qianyuPresetId = text(patch.qianyuPresetId).trim();
    if (own(patch, 'recallTokenLimit')) settings.recallTokenLimit = normalizeRecallTokenLimit(patch.recallTokenLimit);
    if (own(patch, 'vectorEnabled')) settings.vectorEnabled = patch.vectorEnabled === true;
    for (const field of ['vectorPresetId', 'vectorUrl', 'vectorKey', 'vectorModel']) if (own(patch, field)) settings[field] = text(patch[field]).trim();
    if (own(patch, 'apiUrl')) settings.apiUrl = text(patch.apiUrl).trim();
    if (own(patch, 'apiKey')) settings.apiKey = text(patch.apiKey).trim();
    if (own(patch, 'apiModel')) settings.apiModel = text(patch.apiModel).trim();
    if (own(patch, 'apiExcludeParams')) settings.apiExcludeParams = parseExcludeParams(patch.apiExcludeParams);
    if (own(patch, 'apiAdditionalParams')) settings.apiAdditionalParams = text(patch.apiAdditionalParams).trim();
    if (own(patch, 'apiQianqianjieRetryCount')) {
      const value = normalizeRetryCount(patch.apiQianqianjieRetryCount);
      if (value === null) delete settings.apiQianqianjieRetryCount; else settings.apiQianqianjieRetryCount = value;
    }
    if (own(patch, 'apiQianqianjieTemperature')) settings.apiQianqianjieTemperature = normalizeTemperature(patch.apiQianqianjieTemperature);
    if (own(patch, 'apiTimeoutSec')) settings.apiTimeoutSec = normalizeTimeout(patch.apiTimeoutSec);
    if (own(patch, 'apiStream')) settings.apiStream = patch.apiStream === true;
    if (own(patch, 'apiPresetActiveId')) settings.apiPresetActiveId = text(patch.apiPresetActiveId).trim();
    if (own(patch, 'sourceWorldInfoExcludedBooks')) settings.sourceWorldInfoExcludedBooks = Array.isArray(patch.sourceWorldInfoExcludedBooks) ? patch.sourceWorldInfoExcludedBooks : [];
    if (own(patch, 'sourceKeepTags')) updateSharedBodyWrappers(extensionSettings, { keepTags: patch.sourceKeepTags });
    if (own(patch, 'sourceExtraTags')) updateSharedBodyWrappers(extensionSettings, { extraTags: patch.sourceExtraTags });
    if (own(patch, 'processingPrompt')) updateSharedProcessingPrompt(extensionSettings, patch.processingPrompt);
    if (own(patch, 'qianyuPersona')) ensureSevenDaysSettings().spacePersona = text(patch.qianyuPersona);
    if (own(patch, 'summaryPrompt')) settings.summaryPrompt = text(patch.summaryPrompt);
    if (own(patch, 'csePrompt')) settings.csePrompt = text(patch.csePrompt);
    if (own(patch, 'profilePrompt')) settings.profilePrompt = text(patch.profilePrompt);
    if (own(patch, 'avatarPrompt')) settings.avatarPrompt = text(patch.avatarPrompt);
    if (own(patch, 'appearanceTheme')) settings.appearanceTheme = APPEARANCE_THEMES.has(patch.appearanceTheme) ? patch.appearanceTheme : 'auto';
    if (own(patch, 'inlineRecallVisible')) settings.inlineRecallVisible = patch.inlineRecallVisible !== false;
    if (own(patch, 'inlineMemoryVisible')) settings.inlineMemoryVisible = patch.inlineMemoryVisible !== false;
    if (own(patch, 'threadEchoEnabled')) settings.threadEchoEnabled = patch.threadEchoEnabled === true;
    if (own(patch, 'fabShow')) settings.fabShow = patch.fabShow !== false;
    if (own(patch, 'appearanceScale')) settings.appearanceScale = normalizeScale(patch.appearanceScale);
    if (own(patch, 'appearanceFontCssUrl')) settings.appearanceFontCssUrl = text(patch.appearanceFontCssUrl).trim();
    if (own(patch, 'appearanceFontFamily')) settings.appearanceFontFamily = text(patch.appearanceFontFamily).trim();
    notify(observeSaveFailure);
    return settings;
  };
  const localConfig = () => {
    const settings = get();
    return normalizePreset({
      url: settings.apiUrl,
      key: settings.apiKey,
      model: settings.apiModel,
      excludeParams: settings.apiExcludeParams,
      qqjAdditionalParams: settings.apiAdditionalParams,
      timeoutSec: settings.apiTimeoutSec,
      stream: settings.apiStream,
      qqjTemperature: settings.apiQianqianjieTemperature,
      qqjRetryCount: settings.apiQianqianjieRetryCount,
    });
  };
  const mainConfig = () => ({ ...localConfig(), name: '主配置' });
  const presets = () => get().apiPresets.map(normalizePreset).filter(item => item.id);
  const upsertPreset = (name, config, id = '') => {
    parseAdditionalParams(config?.qqjAdditionalParams);
    const settings = get();
    const list = presets();
    const existingId = text(id).trim();
    const preset = normalizePreset({ ...config, id: existingId || createPresetId(now, random), name });
    const index = list.findIndex(item => item.id === preset.id);
    if (index >= 0) list[index] = preset; else list.push(preset);
    settings.apiPresets = list;
    settings.apiPresetActiveId = preset.id;
    notify();
    return preset.id;
  };
  const renamePreset = (id, name) => {
    const settings = get(), list = presets(), preset = list.find(item => item.id === id), nextName = text(name).trim();
    if (!preset || !nextName) return false;
    preset.name = nextName; settings.apiPresets = list; notify(); return true;
  };
  const deletePreset = id => {
    const settings = get(), list = presets(), next = list.filter(item => item.id !== id);
    if (next.length === list.length) return false;
    settings.apiPresets = next;
    if (settings.apiPresetActiveId === id) settings.apiPresetActiveId = '';
    notify(); return true;
  };
  const sevenDaysSettings = () => {
    const value = extensionSettings['schedule-planner'];
    return value && typeof value === 'object' ? value : null;
  };
  const ensureSevenDaysSettings = () => {
    const current = sevenDaysSettings();
    if (current) return current;
    const created = {};
    extensionSettings['schedule-planner'] = created;
    return created;
  };
  const normalizeWorldBookNames = value => {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    return value.map(item => text(item).trim()).filter(item => {
      if (!item) return false;
      const key = item.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('zh-Hans-CN');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const sharedWorldInfoExcludedBooks = () => {
    try { return normalizeWorldBookNames(sevenDaysSettings()?.wiExcludeBooks); }
    catch { return []; }
  };
  const setSharedWorldInfoExcluded = (bookName, excluded) => {
    const name = text(bookName).trim();
    if (!name) throw new TypeError('世界书名称无效');
    const canonical = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('zh-Hans-CN');
    const shared = ensureSevenDaysSettings();
    const next = sharedWorldInfoExcludedBooks().filter(item => canonical(item) !== canonical(name));
    if (excluded === true) next.push(name);
    shared.wiExcludeBooks = next;
    notify();
    return [...next];
  };
  const sourcePermissionSnapshot = () => ({
    ...get(),
    sourceWorldInfoExcludedBooks: sharedWorldInfoExcludedBooks(),
  });
  const summaryPresetId = () => text(get().summaryPresetId).trim();
  const setSummaryPresetId = id => {
    const current = get();
    current.summaryPresetId = text(id).trim();
    notify();
    return current.summaryPresetId;
  };
  const sharedPresets = () => {
    const list = sevenDaysSettings()?.apiPresets;
    if (!Array.isArray(list)) return [];
    return list.map(value => {
      if (!value || typeof value !== 'object') return null;
      const normalized = normalizePreset(value), preset = { ...value, ...normalized };
      if (normalized.qqjTemperature === undefined) delete preset.qqjTemperature;
      if (normalized.qqjRetryCount === undefined) delete preset.qqjRetryCount;
      return preset;
    }).filter(value => value?.id);
  };
  const saveMainConfig = (config, options = {}) => {
    parseAdditionalParams(config?.qqjAdditionalParams);
    const current = get(), normalized = normalizePreset(config);
    const keys = ['apiUrl', 'apiKey', 'apiModel', 'apiExcludeParams', 'apiAdditionalParams', 'apiTimeoutSec', 'apiStream', 'apiQianqianjieTemperature', 'apiQianqianjieRetryCount'];
    const before = Object.fromEntries(keys.map(key => [key, current[key]]));
    const hadRetryCount = own(current, 'apiQianqianjieRetryCount');
    current.apiUrl = normalized.url;
    current.apiKey = normalized.key;
    current.apiModel = normalized.model;
    current.apiExcludeParams = normalized.excludeParams;
    current.apiAdditionalParams = normalized.qqjAdditionalParams ?? '';
    current.apiTimeoutSec = normalized.timeoutSec;
    current.apiStream = normalized.stream;
    current.apiQianqianjieTemperature = normalized.qqjTemperature ?? null;
    if (normalized.qqjRetryCount === undefined) delete current.apiQianqianjieRetryCount; else current.apiQianqianjieRetryCount = normalized.qqjRetryCount;
    const result = mainConfig(), applied = Object.fromEntries(keys.map(key => [key, current[key]]));
    return persistApiEdit(result, options, () => {
      restoreApiFields(current, before, applied);
      if (!hadRetryCount && current.apiQianqianjieRetryCount === undefined) delete current.apiQianqianjieRetryCount;
    });
  };
  const upsertSharedPreset = (name, config, id = '', options = {}) => {
    parseAdditionalParams(config?.qqjAdditionalParams);
    // Every mutation re-reads the shared source so a concurrently changed preset pool is never replaced from a stale UI snapshot.
    const priorShared = sevenDaysSettings(), shared = ensureSevenDaysSettings();
    const previous = shared.apiPresets;
    const list = Array.isArray(shared.apiPresets) ? [...shared.apiPresets] : [];
    const requestedId = text(id).trim();
    const presetId = requestedId || createPresetId(now, random).replace(/^q/, 'p');
    const index = list.findIndex(value => value && typeof value === 'object' && text(value.id).trim() === presetId);
    if (options.requireExisting && index < 0) throw new Error('这个共享预设已不存在，请重新选择。');
    const priorRecord = index >= 0 ? { ...list[index] } : null;
    const normalized = normalizePreset({ ...config, id: presetId, name });
    const snapshot = {
      name: normalized.name,
      url: normalized.url,
      key: normalized.key,
      model: normalized.model,
      excludeParams: normalized.excludeParams,
      timeoutSec: normalized.timeoutSec,
      stream: normalized.stream,
    };
    if (normalized.qqjRetryCount !== undefined) snapshot.qqjRetryCount = normalized.qqjRetryCount;
    else if (index >= 0 && list[index] && typeof list[index] === 'object') {
      list[index] = { ...list[index] };
      delete list[index].qqjRetryCount;
    }
    if (normalized.qqjTemperature !== undefined) snapshot.qqjTemperature = normalized.qqjTemperature;
    else if (index >= 0 && list[index] && typeof list[index] === 'object') {
      list[index] = { ...list[index] };
      delete list[index].qqjTemperature;
    }
    if (normalized.qqjAdditionalParams !== undefined) snapshot.qqjAdditionalParams = normalized.qqjAdditionalParams;
    else if (index >= 0 && list[index] && typeof list[index] === 'object') {
      list[index] = { ...list[index] };
      delete list[index].qqjAdditionalParams;
    }
    if (index >= 0) list[index] = { ...list[index], ...snapshot, id: presetId };
    else list.push({ ...snapshot, id: presetId });
    shared.apiPresets = list;
    const appliedRecord = list[index >= 0 ? index : list.length - 1];
    const fields = ['name', 'url', 'key', 'model', 'excludeParams', 'timeoutSec', 'stream', 'qqjTemperature', 'qqjAdditionalParams', 'qqjRetryCount'];
    const appliedValues = options.observeSaveFailure ? Object.fromEntries(fields.map(field => [field, JSON.stringify(appliedRecord[field])])) : {};
    const createdSnapshot = options.observeSaveFailure && !priorRecord ? JSON.stringify(appliedRecord) : '';
    return persistApiEdit(presetId, options, () => {
      const owner = sevenDaysSettings();
      if (!Array.isArray(owner?.apiPresets)) return;
      owner.apiPresets = owner.apiPresets.flatMap(record => {
        if (!record || typeof record !== 'object' || text(record.id).trim() !== presetId) return [record];
        if (!priorRecord) return JSON.stringify(record) === createdSnapshot ? [] : [record];
        const restored = { ...record };
        for (const field of fields) if (JSON.stringify(record[field]) === appliedValues[field]) {
          if (own(priorRecord, field)) restored[field] = priorRecord[field]; else delete restored[field];
        }
        return [restored];
      });
      if (previous === undefined && !owner.apiPresets.length) delete owner.apiPresets;
      if (!priorShared && !Object.keys(owner).length) delete extensionSettings['schedule-planner'];
    });
  };
  const renameSharedPreset = (id, name) => {
    const presetId = text(id).trim(), nextName = text(name).trim();
    if (!presetId || !nextName) return false;
    const shared = ensureSevenDaysSettings();
    const list = Array.isArray(shared.apiPresets) ? [...shared.apiPresets] : [];
    const index = list.findIndex(value => value && typeof value === 'object' && text(value.id).trim() === presetId);
    if (index < 0) return false;
    list[index] = { ...list[index], name: nextName };
    shared.apiPresets = list;
    notify();
    return true;
  };
  const deleteSharedPreset = (id, options = {}) => {
    const presetId = text(id).trim();
    if (!presetId) return false;
    const shared = ensureSevenDaysSettings();
    const list = Array.isArray(shared.apiPresets) ? shared.apiPresets : [];
    const next = list.filter(value => !(value && typeof value === 'object' && text(value.id).trim() === presetId));
    if (next.length === list.length) return false;
    shared.apiPresets = next;
    const current = get();
    const keys = ['apiMode', 'selectedSevenDaysPresetId', 'summaryPresetId', 'recallPresetId', 'qianyuPresetId', 'vectorEnabled'];
    const before = Object.fromEntries(keys.map(key => [key, current[key]]));
    if (current.apiMode === 'seven-preset' && text(current.selectedSevenDaysPresetId).trim() === presetId) {
      current.apiMode = 'auto';
      current.selectedSevenDaysPresetId = '';
    }
    if (text(current.summaryPresetId).trim() === presetId) current.summaryPresetId = '';
    if (text(current.recallPresetId).trim() === presetId) current.recallPresetId = '';
    if (text(current.qianyuPresetId).trim() === presetId) current.qianyuPresetId = '';
    if (text(current.vectorPresetId).trim() === presetId) current.vectorEnabled = false;
    const applied = Object.fromEntries(keys.map(key => [key, current[key]]));
    return persistApiEdit(true, options, () => {
      const owner = sevenDaysSettings(), original = list.find(value => value && typeof value === 'object' && text(value.id).trim() === presetId);
      if (Array.isArray(owner?.apiPresets) && !owner.apiPresets.some(value => value && typeof value === 'object' && text(value.id).trim() === presetId)) {
        const restored = [...owner.apiPresets]; restored.splice(Math.min(list.indexOf(original), restored.length), 0, original); owner.apiPresets = restored;
      }
      restoreApiFields(current, before, applied);
    });
  };
  const sharedSnapshotKey = () => {
    const shared = sevenDaysSettings() || {};
    return JSON.stringify({
      presets: Array.isArray(shared.apiPresets) ? shared.apiPresets : [],
    });
  };
  const migrateLegacyApiSettings = () => {
    const current = get();
    const migrationVersion = Number(current.sharedApiMigrationVersion) || 0;
    if (migrationVersion >= 2) return false;
    const existingShared = sevenDaysSettings();
    const sharedList = Array.isArray(existingShared?.apiPresets) ? [...existingShared.apiPresets] : [];
    const ids = new Set(sharedList.map(value => value && typeof value === 'object' ? text(value.id).trim() : '').filter(Boolean));
    if (migrationVersion < 1) {
      for (const legacy of presets()) {
        if (ids.has(legacy.id)) continue;
        sharedList.push({ ...legacy }); ids.add(legacy.id);
      }
      if (sharedList.length || Array.isArray(existingShared?.apiPresets)) ensureSevenDaysSettings().apiPresets = sharedList;
      const legacySelectedId = text(current.apiPresetActiveId).trim();
      if (!current.selectedSevenDaysPresetId && legacySelectedId && ids.has(legacySelectedId)) {
        current.apiMode = 'seven-preset';
        current.selectedSevenDaysPresetId = legacySelectedId;
      }
    }
    const shared = existingShared || {};
    const migratedMain = normalizePreset({
      name: '主配置',
      url: own(shared, 'apiUrl') ? shared.apiUrl : current.apiUrl,
      key: own(shared, 'apiKey') ? shared.apiKey : current.apiKey,
      model: own(shared, 'apiModel') ? shared.apiModel : current.apiModel,
      excludeParams: own(shared, 'apiExcludeParams') ? shared.apiExcludeParams : current.apiExcludeParams,
      timeoutSec: own(shared, 'apiTimeoutSec') ? shared.apiTimeoutSec : current.apiTimeoutSec,
      stream: own(shared, 'apiStream') ? shared.apiStream : current.apiStream,
      qqjTemperature: own(shared, 'apiQianqianjieTemperature') ? shared.apiQianqianjieTemperature : current.apiQianqianjieTemperature,
    });
    current.apiUrl = migratedMain.url;
    current.apiKey = migratedMain.key;
    current.apiModel = migratedMain.model;
    current.apiExcludeParams = migratedMain.excludeParams;
    current.apiTimeoutSec = migratedMain.timeoutSec;
    current.apiStream = migratedMain.stream;
    current.apiQianqianjieTemperature = migratedMain.qqjTemperature ?? null;
    const legacySummaryId = text(shared.utilityPresetId).trim();
    const legacySummary = legacySummaryId ? sharedList.map(normalizePreset).find(item => item.id === legacySummaryId) : null;
    current.summaryPresetId = legacySummary?.url && legacySummary?.key ? legacySummaryId : '';
    current.sharedApiMigrationVersion = 2;
    notify();
    return true;
  };
  return {
    get,
    update,
    processingPrompt: () => getSharedProcessingPrompt(extensionSettings),
    qianyuPersona: () => text(sevenDaysSettings()?.spacePersona),
    wrappers,
    updateWrappers: (patch, options = {}) => {
      const current = wrappers(), before = { ...current };
      if(options.expected&&['keepTags','extraTags'].some(key=>current[key]!==options.expected[key]))throw Error('共享正文清洗规则已变化，请重新核对');
      updateSharedBodyWrappers(extensionSettings,patch);
      const applied={...current};
      return persistApiEdit(undefined,options,()=>restoreApiFields(current,before,applied));
    },
    localConfig,
    mainConfig,
    presets,
    upsertPreset,
    renamePreset,
    deletePreset,
    sevenDaysSettings,
    summaryPresetId,
    setSummaryPresetId,
    sharedPresets,
    saveMainConfig,
    upsertSharedPreset,
    renameSharedPreset,
    deleteSharedPreset,
    sharedSnapshotKey,
    sharedWorldInfoExcludedBooks,
    setSharedWorldInfoExcluded,
    sourcePermissionSnapshot,
    migrateLegacyApiSettings,
    isEnabled: () => {
      // The TT store checks cancellation per record. Read the live switch
      // without rebuilding every calendar and map preference on each check.
      const flag = ttDaily() ? extensionSettings[SETTINGS_ID]?.pluginEnabled : undefined;
      return typeof flag === 'boolean' ? flag : get().pluginEnabled !== false;
    },
  };
}
