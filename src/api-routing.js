import { normalizePreset, normalizeRetryCount } from './settings.js';

const validConfig = config => Boolean(config?.url && config?.key);
const sevenDaysPresets = value => Array.isArray(value?.apiPresets) ? value.apiPresets.map(item => item && typeof item === 'object' ? { ...item, ...normalizePreset(item) } : null).filter(item => item?.id) : [];
const abortError = () => new DOMException('The operation was aborted.', 'AbortError');
const disabledError = () => { const error = new Error('千千结已关闭'); error.code = 'QQJ_DISABLED'; return error; };
const unavailableError = route => {
  const error = new Error(route?.reason === 'preset_missing' ? '所选 API 预设已失效，请重新选择或保存' : '千千结主配置不完整，请先保存 URL 和 Key');
  error.code = route?.reason === 'preset_missing' ? 'QQJ_PRESET_INVALID' : 'QQJ_CONFIG';
  return error;
};
const bounded = (value, length, fallback = '') => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, length) || fallback;
const taskMetadata = (route, finishReason = '', transportAttempts = null) => ({
  source: bounded(route?.source, 80, 'unknown'),
  sourceLabel: bounded(route?.sourceLabel, 160, '未命名 API'),
  model: bounded(route?.config?.model, 160, 'unknown'),
  ...(finishReason ? { finishReason: bounded(finishReason, 32) } : {}),
  ...(Number.isSafeInteger(transportAttempts) ? { transportAttempts } : {}),
  sourceStage: 'utility-request',
});
const withTaskMetadata = (result, route) => {
  const finishReason = result?.taskMetadata?.finishReason || result?.finishReason;
  const metadata = taskMetadata(route, finishReason, result?.taskMetadata?.transportAttempts);
  for (const key of ['processingPromptFingerprint', 'systemPromptFingerprint']) if (/^sha256:[a-f0-9]{64}$/i.test(result?.taskMetadata?.[key] ?? '')) metadata[key] = result.taskMetadata[key];
  if (result && typeof result === 'object' && !Array.isArray(result) && (Object.hasOwn(result, 'jsonData') || Object.hasOwn(result, 'textData') || result.message?.role === 'assistant')) return { ...result, taskMetadata: metadata };
  return { jsonData: result, taskMetadata: metadata };
};

export function createApiResolver({ settings } = {}) {
  if (!settings?.get || !settings?.sevenDaysSettings) throw new Error('API 配置解析器依赖不可用');
  const describeSevenDaysPresets = () => sevenDaysPresets(settings.sevenDaysSettings()).map(({ id, name, url, key, model, excludeParams, timeoutSec, stream, qqjAdditionalParams }) => ({ id, name, url, key, model, excludeParams, timeoutSec, stream, ...(qqjAdditionalParams ? { qqjAdditionalParams } : {}) }));
  const resolveAuto = () => {
    const main = settings.mainConfig();
    if (validConfig(main)) return { kind: 'independent', source: 'qqj-main', sourceLabel: '主配置', config: main };
    return { kind: 'unavailable', source: 'qqj-main', sourceLabel: '主配置', config: null, reason: 'main_incomplete' };
  };
  const resolve = (override = null) => {
    const current = settings.get();
    const mode = override?.apiMode || current.apiMode;
    const selectedSevenDaysPresetId = override?.selectedSevenDaysPresetId ?? current.selectedSevenDaysPresetId;
    if (mode === 'seven-preset') {
      const preset = sevenDaysPresets(settings.sevenDaysSettings()).find(item => item.id === selectedSevenDaysPresetId);
      if (preset && validConfig(preset)) return { kind: 'independent', source: 'shared-preset', sourceLabel: preset.name, config: { ...preset } };
      return { kind: 'unavailable', source: 'shared-preset', sourceLabel: preset?.name || '失效预设', config: null, reason: 'preset_missing', selectedPresetId: selectedSevenDaysPresetId };
    }
    return resolveAuto();
  };
  const resolveUtility = () => {
    const selectedPresetId = settings.summaryPresetId();
    if (!selectedPresetId) return resolve();
    const preset = sevenDaysPresets(settings.sevenDaysSettings()).find(item => item.id === selectedPresetId);
    if (preset && validConfig(preset)) {
      const config = Object.freeze({ ...preset, excludeParams: Object.freeze([...preset.excludeParams]) });
      return Object.freeze({ kind: 'independent', source: 'shared-summary-preset', sourceLabel: preset.name, config });
    }
    // A missing user-selected preset is an error, never permission to send source material through another route.
    return Object.freeze({ kind: 'unavailable', source: 'shared-summary-preset', sourceLabel: preset?.name || '失效预设', config: null, reason: 'preset_missing', selectedPresetId });
  };
  const describe = () => {
    const resolved = resolve();
    return { kind: resolved.kind, source: resolved.source, sourceLabel: resolved.sourceLabel, configured: resolved.kind === 'independent', sevenDaysPresets: describeSevenDaysPresets() };
  };
  const resolveRecall = () => {
    const selectedPresetId = String(settings.get().recallPresetId ?? '').trim();
    if (!selectedPresetId) return resolveUtility();
    const preset = sevenDaysPresets(settings.sevenDaysSettings()).find(item => item.id === selectedPresetId);
    if (preset && validConfig(preset)) return { kind: 'independent', source: 'shared-recall-preset', sourceLabel: preset.name, config: { ...preset } };
    // A broken recall preset fails closed; recall material must not silently move to a different API.
    return { kind: 'unavailable', source: 'shared-recall-preset', sourceLabel: preset?.name || '失效预设', config: null, reason: 'preset_missing', selectedPresetId };
  };
  const resolveQianyu = () => {
    const selectedPresetId = String(settings.get().qianyuPresetId ?? '').trim();
    if (!selectedPresetId) return resolve();
    const preset = sevenDaysPresets(settings.sevenDaysSettings()).find(item => item.id === selectedPresetId);
    if (preset && validConfig(preset)) return { kind: 'independent', source: 'shared-qianyu-preset', sourceLabel: preset.name, config: { ...preset } };
    return { kind: 'unavailable', source: 'shared-qianyu-preset', sourceLabel: preset?.name || '失效预设', config: null, reason: 'preset_missing', selectedPresetId };
  };
  return { resolve, resolveUtility, resolveRecall, resolveQianyu, describe, describeSevenDaysPresets };
}

export function createTaskRouter({ resolver, compactClient, isEnabled = () => true } = {}) {
  if (!resolver?.resolve || !compactClient?.generateTask) throw new Error('API 路由依赖不可用');
  const active = new Set(), budgetRoutes = new WeakMap(); let epoch = 0;
  const abortAll = () => { epoch += 1; for (const controller of active) controller.abort(); active.clear(); };
  const run = async (options, resolveRoute, method = 'generateTask') => {
    if (!isEnabled()) throw disabledError();
    const mine = epoch, transportBudget = options?.transportBudget ?? { remaining: 0, used: 0 };
    let route = budgetRoutes.get(transportBudget);
    if (!route) {
      const resolved = resolveRoute();
      route = resolved?.config
        ? { ...resolved, config: Object.freeze({ ...resolved.config, excludeParams: Object.freeze([...(resolved.config.excludeParams || [])]) }) }
        : resolved;
      if (route?.kind === 'independent') {
        transportBudget.totalAttempts = transportBudget.singleSelection ? 1 : 1 + (normalizeRetryCount(route.config?.qqjRetryCount) ?? 2);
        transportBudget.remaining = Math.max(0, transportBudget.totalAttempts - transportBudget.used);
        budgetRoutes.set(transportBudget, route);
      }
    }
    if (route.kind === 'unavailable') throw unavailableError(route);
    if (route.kind !== 'independent') throw new Error('API 路由类型不受支持');
    if (!isEnabled() || mine !== epoch) throw abortError();
    const controller = new AbortController(); active.add(controller);
    const externalSignal = options?.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal?.aborted) controller.abort(); else externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });
    try {
      const result = await compactClient[method]({ ...options, transportBudget, config: route.config, signal: controller.signal });
      if (!isEnabled() || mine !== epoch) throw abortError();
      return withTaskMetadata(result, route);
    }
    catch (error) {
      if (controller.signal.aborted || !isEnabled() || mine !== epoch) throw abortError();
      if (error && (typeof error === 'object' || typeof error === 'function')) {
        try { error.taskMetadata = { ...taskMetadata(route, error?.finishReason || error?.taskMetadata?.finishReason, error?.transportAttempts ?? error?.taskMetadata?.transportAttempts),
          ...(Number.isSafeInteger(error?.httpStatus ?? error?.status) ? { httpStatus: error.httpStatus ?? error.status } : {}),
          ...(typeof error?.formatStage === 'string' ? { formatStage: bounded(error.formatStage, 80) } : {}) };
        } catch { /* 外部冻结错误无法附加诊断，仍原样抛出。 */ }
      }
      throw error;
    }
    finally { externalSignal?.removeEventListener?.('abort', onExternalAbort); active.delete(controller); }
  };
  const generateUtilityTask = options => run(options, () => {
    if (typeof resolver.resolveUtility !== 'function') throw new Error('副 API 配置解析器不可用');
    return resolver.resolveUtility();
  });
  const generateAnalysisTask = options => run(options, () => resolver.resolve());
  const generateRecallTask = options => run(options, () => resolver.resolveRecall());
  const generateQianyuTask = options => run(options, () => resolver.resolveQianyu(), 'generateToolTask');
  return { generateAnalysisTask, generateUtilityTask, generateRecallTask, generateQianyuTask, abortAll, getActiveCount: () => active.size };
}

export function createApiTools({ resolver, compactClient, processingPrompt = () => '', isEnabled = () => true } = {}) {
  const active = new Set(); let epoch = 0;
  const abortAll = () => { epoch += 1; for (const controller of active) controller.abort(); active.clear(); };
  const independent = (selection = null) => {
    if (selection?.config) {
      const config = normalizePreset(selection.config);
      if (!validConfig(config)) throw unavailableError({ reason: selection?.selectedSevenDaysPresetId ? 'preset_missing' : 'main_incomplete' });
      return config;
    }
    const route = resolver.resolve(selection);
    if (route.kind === 'unavailable') throw unavailableError(route);
    if (route.kind !== 'independent') { const error = new Error('当前没有可测试的独立 API'); error.code = 'QQJ_TAVERN'; throw error; }
    return route.config;
  };
  const run = async (method, selection) => {
    if (!isEnabled()) throw disabledError();
    const mine = epoch, config = independent(selection);
    if (!isEnabled() || mine !== epoch) throw abortError();
    const controller = new AbortController(); active.add(controller);
    try {
      const result = await compactClient[method]({ config, signal: controller.signal, ...(method === 'testConnection' ? { processingPrompt: typeof processingPrompt === 'function' ? processingPrompt() : processingPrompt } : {}) });
      if (!isEnabled() || mine !== epoch) throw abortError();
      return result;
    } finally { active.delete(controller); }
  };
  return {
    describe: () => resolver.describe(),
    testConnection: selection => run('testConnection', selection),
    fetchModels: selection => run('fetchModels', selection),
    abortAll,
    getActiveCount: () => active.size,
  };
}
