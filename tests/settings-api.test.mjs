import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyPluginEnabledImmediately, createSettingsStore, DEFAULT_SETTINGS, normalizeAutoHideKeepAiCount, normalizeAutoMemoryBatchSize } from '../src/settings.js';
import { BASE_PROCESSING_PROMPT } from '../src/shared-processing-prompt.js';
import { createApiResolver, createApiTools, createTaskRouter } from '../src/api-routing.js';

const configured = (name, id, key = 'TEST_KEY') => ({ id, name, url: 'https://api.example.test/v1', key, model: 'test-model', excludeParams: [], timeoutSec: 30, stream: false });
const setup = extensionSettings => {
  let saves = 0;
  const settings = createSettingsStore({ extensionSettings, save: () => { saves += 1; }, now: () => 1, random: () => 0.5 });
  // Other setting tests count writes after the one-time shared initialization.
  const initializationSaves=saves;
  return { settings, saves: () => saves-initializationSaves };
};

test('附加参数按主配置或共享预设保存，角色跟随与在途快照保持；清空恢复默认', async () => {
  const extensionSettings = {}, { settings, saves } = setup(extensionSettings);
  const disabled = '{"thinking":{"type":"disabled"}}';
  settings.saveMainConfig({ ...configured('主', 'main'), qqjAdditionalParams: disabled });
  assert.equal(settings.mainConfig().qqjAdditionalParams, disabled);
  const id = settings.upsertSharedPreset('召回', { ...configured('召回', 'recall'), qqjAdditionalParams: disabled }, 'recall');
  extensionSettings['schedule-planner'].apiPresets[0].otherPluginField = 'preserve';
  settings.setSummaryPresetId(id);
  const resolver = createApiResolver({ settings }), seen = [];
  let release; const gate = new Promise(resolve => { release = resolve; });
  const router = createTaskRouter({ resolver, compactClient: { generateTask: async ({ config }) => { seen.push(config); if (seen.length === 1) await gate; return { jsonData: {} }; } } });
  const pending = router.generateRecallTask({});
  settings.upsertSharedPreset('召回', { ...configured('召回', id), qqjAdditionalParams: '' }, id);
  release(); await pending;
  assert.equal(seen[0].qqjAdditionalParams, disabled);
  await router.generateRecallTask({});
  assert.equal(seen[1].qqjAdditionalParams, undefined);
  assert.equal(extensionSettings['schedule-planner'].apiPresets[0].otherPluginField, 'preserve');
  settings.setSummaryPresetId('');
  await router.generateAnalysisTask({});
  assert.equal(seen.at(-1).qqjAdditionalParams, disabled);
  const before = saves();
  assert.throws(() => settings.upsertSharedPreset('坏参数', { ...configured('坏', id), qqjAdditionalParams: '[]' }, id), TypeError);
  assert.equal(saves(), before);
  settings.saveMainConfig({ ...configured('主', 'main'), qqjAdditionalParams: '' });
  assert.equal(settings.mainConfig().qqjAdditionalParams, undefined);
  assert.equal(settings.get().apiAdditionalParams, '');
});

test('召回默认随摘要与分析链，独立选择冻结在途而下一次取新配置', async () => {
  const extensionSettings = { qianqianjie: { apiUrl: 'https://main.test/v1', apiKey: 'M', summaryPresetId: 'summary' }, 'schedule-planner': { apiPresets: [configured('摘要', 'summary'), configured('召回', 'recall')] } };
  const { settings } = setup(extensionSettings), resolver = createApiResolver({ settings });
  assert.equal(settings.get().recallPresetId, '');
  let release; const gate = new Promise(resolve => { release = resolve; }); const seen = [];
  const router = createTaskRouter({ resolver, compactClient: { generateTask: async ({ config }) => { seen.push(config); if (seen.length === 1) await gate; return { jsonData: {} }; } } });
  const first = router.generateRecallTask({});
  settings.update({ recallPresetId: 'recall' });
  settings.upsertSharedPreset('摘要已改', { ...configured('摘要', 'summary'), model: 'new-summary-model' }, 'summary');
  release(); const firstResult = await first;
  assert.equal(firstResult.taskMetadata.source, 'shared-summary-preset');
  assert.equal(seen[0].model, 'test-model');
  const independent = await router.generateRecallTask({});
  assert.equal(independent.taskMetadata.source, 'shared-recall-preset');
  assert.equal(seen.at(-1).id, 'recall');
  settings.update({ recallPresetId: '' });
  await router.generateRecallTask({});
  assert.equal(seen.at(-1).model, 'new-summary-model');
  settings.setSummaryPresetId('');
  await router.generateRecallTask({});
  assert.equal(seen.at(-1).url, 'https://main.test/v1');
});

test('失效独立召回不借其他配置，删除只清QQJ召回选择而保留构画角色', async () => {
  const extensionSettings = { qianqianjie: { apiUrl: 'https://main.test/v1', apiKey: 'M', recallPresetId: 'missing' }, 'schedule-planner': { apiPresets: [configured('召回', 'recall')], utilityPresetId: 'recall', apiPresetActiveId: 'recall' } };
  const { settings } = setup(extensionSettings), resolver = createApiResolver({ settings });
  let calls = 0;
  const router = createTaskRouter({ resolver, compactClient: { generateTask: async () => { calls += 1; } } });
  await assert.rejects(router.generateRecallTask({}), error => error.code === 'QQJ_PRESET_INVALID');
  assert.equal(calls, 0);
  settings.update({ recallPresetId: 'recall' }); settings.deleteSharedPreset('recall');
  assert.equal(settings.get().recallPresetId, '');
  assert.equal(extensionSettings['schedule-planner'].utilityPresetId, 'recall');
  assert.equal(extensionSettings['schedule-planner'].apiPresetActiveId, 'recall');
});

test('记忆提取周期固定为 1，旧配置与更新请求都不能继续生效', () => {
  const extensionSettings = {};
  const { settings, saves } = setup(extensionSettings);
  assert.equal('autoMemoryEnabled' in settings.get(), false);
  assert.equal(settings.get().autoMemoryBatchSize, 1);
  assert.equal(normalizeAutoMemoryBatchSize(1), 1);
  assert.equal(normalizeAutoMemoryBatchSize(20), 1);
  for (const invalid of [undefined, null, 0, 21, 1.5, 'abc']) assert.equal(normalizeAutoMemoryBatchSize(invalid), 1);
  assert.equal(saves(), 0, '读取与规范化默认值不触发保存');
  settings.update({ autoMemoryEnabled: true, autoMemoryBatchSize: 20 });
  assert.equal('autoMemoryEnabled' in extensionSettings.qianqianjie, false);
  assert.equal(extensionSettings.qianqianjie.autoMemoryBatchSize, 1);
  assert.equal(saves(), 1, '一次设置更新只保存一次');

  settings.update({ autoMemoryBatchSize: 2 });
  assert.equal(settings.get().autoMemoryBatchSize, 1);
});

test('自动隐藏默认开启并保留最近 3 个 AI 楼，已有明确关闭保持且读取不保存', () => {
  const extensionSettings = {};
  const { settings, saves } = setup(extensionSettings);
  assert.equal(settings.get().autoHideEnabled, true);
  assert.equal(settings.get().autoHideKeepAiCount, 3);
  assert.equal(saves(), 0, '新设置读取不额外保存');
  const oldMissing = setup({ qianqianjie: { pluginEnabled: true } });
  assert.equal(oldMissing.settings.get().autoHideEnabled, true, '旧配置缺字段时采用开启默认');
  assert.equal(oldMissing.saves(), 0);
  const oldDisabled = setup({ qianqianjie: { autoHideEnabled: false, autoHideKeepAiCount: 7 } });
  assert.equal(oldDisabled.settings.get().autoHideEnabled, false, '已保存的明确关闭不被默认值覆盖');
  assert.equal(oldDisabled.settings.get().autoHideKeepAiCount, 7);
  assert.equal(oldDisabled.saves(), 0);
  assert.equal(normalizeAutoHideKeepAiCount(1), 1); assert.equal(normalizeAutoHideKeepAiCount(50), 50);
  for (const invalid of [undefined, null, 0, 51, 2.5, 'abc']) assert.equal(normalizeAutoHideKeepAiCount(invalid), 3);
  settings.update({ autoHideEnabled: true, autoHideKeepAiCount: 7 });
  assert.equal(settings.get().autoHideEnabled, true); assert.equal(settings.get().autoHideKeepAiCount, 7); assert.equal(saves(), 1);
  settings.update({ autoHideKeepAiCount: -2 });
  assert.equal(settings.get().autoHideKeepAiCount, 3);
});

test('浏览器记忆缓存默认开启并通过现有设置持久化，旧配置读取保持开启', () => {
  const extensionSettings = { qianqianjie: { pluginEnabled: false } };
  const { settings, saves } = setup(extensionSettings);
  assert.equal(settings.get().coreCacheEnabled, true);
  settings.update({ coreCacheEnabled: false });
  assert.equal(extensionSettings.qianqianjie.coreCacheEnabled, false);
  assert.equal(settings.get().coreCacheEnabled, false);
  assert.equal(saves(), 1);
  const reloaded = createSettingsStore({ extensionSettings, save() {} });
  assert.equal(reloaded.get().coreCacheEnabled, false, '重建设置store仍读到已修改值');
  reloaded.update({ coreCacheEnabled: true });
  assert.equal(extensionSettings.qianqianjie.coreCacheEnabled, true);
  assert.equal(reloaded.get().coreCacheEnabled, true);
});

test('楼层召回与记忆卡片默认显示，分别持久化且旧设置继续按默认显示', () => {
  const extensionSettings = { qianqianjie: { apiUrl: 'https://main.test/v1' } };
  const { settings, saves } = setup(extensionSettings);
  assert.equal(settings.get().inlineRecallVisible, true);
  assert.equal(settings.get().inlineMemoryVisible, true);
  settings.update({ inlineRecallVisible: false });
  assert.equal(settings.get().inlineRecallVisible, false);
  assert.equal(settings.get().inlineMemoryVisible, true);
  settings.update({ inlineMemoryVisible: false });
  assert.deepEqual([settings.get().inlineRecallVisible, settings.get().inlineMemoryVisible], [false, false]);
  assert.equal(saves(), 2);
});

test('存储维护进度只保存合法的逐聊天楼号与完整回收站检查时间', () => {
  const extensionSettings = {};
  const { settings, saves } = setup(extensionSettings);
  assert.equal(settings.get().storageAutoCleanupEnabled, true);
  assert.deepEqual(settings.get().storageAutoCleanupProgress, {});
  assert.equal(settings.get().storageTrashGcLastCompletedAt, '');
  settings.update({ storageAutoCleanupEnabled: true, storageAutoCleanupProgress: {
    '123e4567-e89b-42d3-a456-426614174000': 20,
    invalid: 10,
    '223e4567-e89b-42d3-a456-426614174000': -1,
  }, storageTrashGcLastCompletedAt: '2026-10-16T08:00:00.000Z' });
  assert.equal(settings.get().storageAutoCleanupEnabled, true);
  assert.deepEqual(settings.get().storageAutoCleanupProgress, { '123e4567-e89b-42d3-a456-426614174000': 20 });
  assert.equal(settings.get().storageTrashGcLastCompletedAt, '2026-10-16T08:00:00.000Z');
  settings.update({ storageTrashGcLastCompletedAt: 'invalid' });
  assert.equal(settings.get().storageTrashGcLastCompletedAt, '');
  assert.equal(saves(), 2);
});

test('自动清理新建及旧缺字段默认开启，已保存关闭在重载后保持，读取不另存设置', () => {
  for (const extensionSettings of [{}, { qianqianjie: {} }, { qianqianjie: { storageAutoCleanupEnabled: false } }]) {
    const expected = extensionSettings.qianqianjie?.storageAutoCleanupEnabled !== false;
    const { settings, saves } = setup(extensionSettings);
    assert.equal(settings.get().storageAutoCleanupEnabled, expected);
    assert.equal(saves(), 0, '补缺默认值和读取不会额外保存');
  }
  const extensionSettings = {}, { settings, saves } = setup(extensionSettings);
  settings.update({ storageAutoCleanupEnabled: false });
  assert.equal(saves(), 1);
  const reloaded = setup(extensionSettings);
  assert.equal(reloaded.settings.get().storageAutoCleanupEnabled, false);
  assert.equal(reloaded.saves(), 0);
});

test('旧千事重要覆盖设置读取时保持原样，但不再进入默认值或更新接口', () => {
  const oldOverrides = { 'chat-a': { 'event-1': true, 'event-2': false, invalid: 'true' }, broken: null };
  const extensionSettings = { qianqianjie: { qianshiImportanceOverrides: structuredClone(oldOverrides) } };
  const { settings, saves } = setup(extensionSettings);
  assert.deepEqual(settings.get().qianshiImportanceOverrides, oldOverrides);
  settings.update({ appearanceScale: 1.1 });
  assert.deepEqual(settings.get().qianshiImportanceOverrides, oldOverrides);
  assert.equal(Object.hasOwn(settings.get(), 'qianshiImportanceOverrides'), true, '现有字段只保留，不在读取或普通更新时改写');
  assert.equal(Object.hasOwn(DEFAULT_SETTINGS, 'qianshiImportanceOverrides'), false);
  settings.update({ qianshiImportanceOverrides: { 'chat-b': { 'event-3': true } } });
  assert.deepEqual(settings.get().qianshiImportanceOverrides, oldOverrides, '已移除的专用更新入口不再生效');
  assert.equal(saves(), 2);
});

test('时间戳功能默认开启，参考标签独立规范化，五类自定义提示词保留用户原文', () => {
  const extensionSettings = {};
  const { settings } = setup(extensionSettings);
  assert.equal(settings.get().storyClockEnabled, true); assert.equal(settings.get().storyClockPrompt, '');
  assert.equal(settings.get().storyClockReferenceTags, '');
  assert.equal(settings.processingPrompt(), BASE_PROCESSING_PROMPT); assert.equal(settings.get().summaryPrompt, ''); assert.equal(settings.get().csePrompt, ''); assert.equal(settings.get().profilePrompt, '');
  settings.update({ storyClockEnabled: false, storyClockPrompt: '  原样换行\n', storyClockReferenceTags: ' TI，时标\nti\n[[...]] ', processingPrompt: '  破限原样\n', summaryPrompt: '  摘要要求\n', csePrompt: '  CSE 要求\n', profilePrompt: '  人物资料要求\n' });
  assert.equal(settings.get().storyClockEnabled, false); assert.equal(settings.get().storyClockPrompt, '  原样换行\n');
  assert.equal(settings.get().storyClockReferenceTags, 'TI,时标');
  assert.equal(settings.processingPrompt(), '  破限原样\n'); assert.equal(settings.get().summaryPrompt, '  摘要要求\n'); assert.equal(settings.get().csePrompt, '  CSE 要求\n'); assert.equal(settings.get().profilePrompt, '  人物资料要求\n');
});

test('悬浮球偏好默认显示并独立持久化', () => {
  const extensionSettings = {};
  const { settings, saves } = setup(extensionSettings);
  assert.equal(settings.get().fabShow, true);
  settings.update({ fabShow: false });
  assert.equal(settings.get().fabShow, false); assert.equal(extensionSettings.qianqianjie.fabShow, false); assert.equal(saves(), 1);
});

test('退役通用附加入口不清理已有残留设置', () => {
  const extensionSettings = { qianqianjie: { generalPrompt: '旧通用附加内容' } };
  const { settings } = setup(extensionSettings);
  assert.equal(settings.get().generalPrompt, '旧通用附加内容');
  settings.update({ summaryPrompt: '摘要新要求' });
  assert.equal(extensionSettings.qianqianjie.generalPrompt, '旧通用附加内容');
});

test('剔除包裹符设置保留标签名与字面起止符混合配置', () => {
  const extensionSettings = {};
  const { settings } = setup(extensionSettings);
  settings.update({ sourceExtraTags: ' THINK，[[...]]\nreasoning ' });
  assert.equal(settings.wrappers().extraTags, 'think,[[...]],reasoning');
});

test('总开关 change 立即持久化并调用运行时；运行时失败时恢复原真值', async () => {
  const extensionSettings = {};
  const { settings, saves } = setup(extensionSettings);
  const runtimeValues = [];
  const disabled = await applyPluginEnabledImmediately({ settings, enabled: false, onChange: async value => { runtimeValues.push(value); } });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.persistence, 'scheduled');
  assert.equal(disabled.stale, false);
  assert.equal(settings.isEnabled(), false);
  assert.equal(extensionSettings.qianqianjie.pluginEnabled, false);
  assert.deepEqual(runtimeValues, [false]);
  assert.equal(saves(), 1);

  await assert.rejects(applyPluginEnabledImmediately({ settings, enabled: true, onChange: async value => {
    runtimeValues.push(value);
    if (value) throw new Error('模拟运行时切换失败');
  } }), /模拟运行时切换失败/);
  assert.equal(settings.isEnabled(), false);
  assert.equal(extensionSettings.qianqianjie.pluginEnabled, false);
  assert.deepEqual(runtimeValues.slice(-2), [true, false]);
});

test('总开关快速连续切换与面板重建共用顺序，最后选择获胜', async () => {
  const extensionSettings = {};
  const { settings } = setup(extensionSettings);
  const runtimeValues = [];
  let releaseFirst, firstStartedResolve;
  const firstStarted = new Promise(resolve => { firstStartedResolve = resolve; });
  const onChange = async value => {
    runtimeValues.push(value);
    if (!value) {
      firstStartedResolve();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
  };
  const firstPanelChange = applyPluginEnabledImmediately({ settings, enabled: false, onChange });
  await firstStarted;
  const rebuiltPanelChange = applyPluginEnabledImmediately({ settings, enabled: true, onChange });
  assert.equal(settings.isEnabled(), true, '新面板的最后选择应立即成为设置真值');
  releaseFirst();
  const [older, latest] = await Promise.all([firstPanelChange, rebuiltPanelChange]);
  assert.equal(older.stale, true);
  assert.equal(latest.stale, false);
  assert.equal(latest.enabled, true);
  assert.deepEqual(runtimeValues, [false, true]);
  assert.equal(settings.isEnabled(), true);
});

test('记忆设置修正异常容器后经宿主 JSON 重载保留，兼容同页已有字段', () => {
  const patch = { timeEvolutionEnabled: true, threadEchoEnabled: true, autoHideEnabled: false, autoHideKeepAiCount: 9, recallTokenLimit: 12000, coreCacheEnabled: false };
  for (const value of [[], 'bad', 1, false]) {
    const host = { qianqianjie: value, 'schedule-planner': Object.assign([], { custom: 'keep' }) };
    if (Array.isArray(value)) value.appearanceTheme = 'night';
    let serialized;
    const store = createSettingsStore({ extensionSettings: host, save: () => { serialized = JSON.stringify(host); } });
    store.update(patch);
    const restored = JSON.parse(serialized);
    assert.equal(restored['schedule-planner'].custom, 'keep');
    if (Array.isArray(value)) assert.equal(restored.qianqianjie.appearanceTheme, 'night');
    const current = setup(restored).settings.get();
    for (const [key, expected] of Object.entries(patch)) assert.equal(current[key], expected);
  }
});

test('总开关可检测的同步保存调度失败会恢复原值，不谎报已保存', async () => {
  const extensionSettings = {};
  const settings = createSettingsStore({ extensionSettings, save: () => { throw new Error('宿主保存调度失败'); } });
  assert.equal(settings.isEnabled(), true);
  await assert.rejects(applyPluginEnabledImmediately({ settings, enabled: false }), /宿主保存调度失败/);
  assert.equal(settings.isEnabled(), true);
});

test('旧用途分配只迁移一次：保留实际主配置与摘要选择，共享池不重复且构画用途不变', () => {
  const utility = configured('旧摘要', 'utility');
  const extensionSettings = {
    qianqianjie: { pluginEnabled: false, apiMode: 'local', apiUrl: 'legacy-url', apiKey: 'LEGACY_KEY', apiModel: 'legacy-model', apiPresets: [configured('旧摘要', 'utility')], apiPresetActiveId: 'utility' },
    'schedule-planner': { apiUrl: 'shared-url', apiKey: 'SHARED_KEY', apiModel: 'shared-model', utilityPresetId: 'utility', apiPresetActiveId: 'seven-active', apiPresets: [utility], unknownTop: { keep: true } },
  };
  const { settings, saves } = setup(extensionSettings); const current = settings.get();
  assert.equal(settings.migrateLegacyApiSettings(), true); assert.equal(settings.migrateLegacyApiSettings(), false);
  assert.deepEqual(settings.mainConfig(), { id: '', name: '主配置', url: 'shared-url', key: 'SHARED_KEY', model: 'shared-model', excludeParams: [], timeoutSec: 180, stream: false });
  assert.equal(settings.summaryPresetId(), 'utility'); assert.equal(settings.sharedPresets().length, 1);
  assert.equal(current.apiMode, 'seven-preset'); assert.equal(current.selectedSevenDaysPresetId, 'utility'); assert.equal(current.sharedApiMigrationVersion, 2);
  assert.equal(extensionSettings['schedule-planner'].utilityPresetId, 'utility'); assert.equal(extensionSettings['schedule-planner'].apiPresetActiveId, 'seven-active');
  assert.deepEqual(extensionSettings['schedule-planner'].unknownTop, { keep: true }); assert.equal(saves(), 1);
});

test('已完成旧共享迁移的配置升级到 v2 时快照当前实际配置，空或失效摘要仍跟随分析', () => {
  for (const utilityPresetId of ['', 'missing']) {
    const extensionSettings = {
      qianqianjie: { sharedApiMigrationVersion: 1, apiMode: 'auto', apiUrl: 'stale-url', apiKey: 'STALE_KEY', apiModel: 'stale-model' },
      'schedule-planner': { apiUrl: 'current-url', apiKey: 'CURRENT_KEY', apiModel: 'current-model', utilityPresetId, apiPresets: [configured('其他', 'other')] },
    };
    const { settings, saves } = setup(extensionSettings);
    assert.equal(settings.migrateLegacyApiSettings(), true); assert.equal(settings.migrateLegacyApiSettings(), false);
    assert.equal(settings.mainConfig().url, 'current-url'); assert.equal(settings.mainConfig().key, 'CURRENT_KEY'); assert.equal(settings.summaryPresetId(), '');
    assert.equal(extensionSettings['schedule-planner'].utilityPresetId, utilityPresetId); assert.equal(extensionSettings['schedule-planner'].apiPresets.length, 1); assert.equal(saves(), 1);
  }
});

test('千千结主配置独立，显式预设从共享池即时解析；失效预设不回退主配置', async () => {
  const utility = configured('机械', 'utility'), selected = configured('人物', 'people'), unavailable = configured('不可用', 'unavailable', '');
  selected.excludeParams = ['temperature']; selected.timeoutSec = 45; selected.stream = true;
  const extensionSettings = { qianqianjie: { apiUrl: 'https://main.example.test/v1', apiKey: 'MAIN_KEY', apiModel: 'main-model', apiExcludeParams: ['seed'], apiTimeoutSec: 60, apiStream: true }, 'schedule-planner': { utilityPresetId: utility.id, apiPresets: [utility, selected, unavailable], apiUrl: 'https://seven-main.example.test/v1', apiKey: 'SEVEN_MAIN', apiModel: 'seven-main-model' } };
  const { settings } = setup(extensionSettings), resolver = createApiResolver({ settings });
  assert.deepEqual(resolver.resolve().config, { id: '', name: '主配置', url: 'https://main.example.test/v1', key: 'MAIN_KEY', model: 'main-model', excludeParams: ['seed'], timeoutSec: 60, stream: true });
  assert.deepEqual(resolver.describeSevenDaysPresets().find(item => item.id === 'people'), selected);
  settings.update({ apiMode: 'seven-preset', selectedSevenDaysPresetId: selected.id });
  const exact = resolver.resolve(); assert.equal(exact.source, 'shared-preset'); assert.equal(exact.config.model, 'test-model'); assert.deepEqual(exact.config.excludeParams, ['temperature']); assert.equal(exact.config.stream, true);
  assert.equal(settings.get().selectedSevenDaysPresetId, selected.id); assert.equal(settings.get().apiKey, 'MAIN_KEY');
  extensionSettings['schedule-planner'].apiPresets = extensionSettings['schedule-planner'].apiPresets.filter(item => item.id !== selected.id);
  assert.equal(resolver.resolve().kind, 'unavailable'); assert.equal(resolver.resolve().reason, 'preset_missing');
  let calls = 0; const client = { generateTask: async () => { calls += 1; }, testConnection: async () => { calls += 1; }, fetchModels: async () => { calls += 1; } };
  const tools = createApiTools({ resolver, compactClient: client });
  await assert.rejects(tools.testConnection(), error => error.code === 'QQJ_PRESET_INVALID'); await assert.rejects(tools.fetchModels(), error => error.code === 'QQJ_PRESET_INVALID');
  assert.equal(calls, 0); assert.equal(settings.get().selectedSevenDaysPresetId, selected.id);
});

test('只双向共享 schedule-planner 预设池；千千结主配置与两边用途保持独立', async t => {
  const keep = { ...configured('保留', 'keep'), vendor: { nested: true } };
  const target = { ...configured('待改', 'target'), targetUnknown: 'KEEP_ME' };
  const extensionSettings = { qianqianjie: { apiUrl: 'https://qqj.old/v1', apiKey: 'QQJ_OLD', apiModel: 'qqj-old', summaryPresetId: 'keep' }, 'schedule-planner': { apiUrl: 'https://main.old/v1', apiKey: 'OLD', apiModel: 'old', apiPresetActiveId: 'keep', utilityPresetId: 'target', apiPresets: [keep, target], unknownTop: { keep: true } } };
  const { settings } = setup(extensionSettings);
  settings.saveMainConfig({ url: 'https://qqj.new/v1', key: 'NEW_KEY', model: 'new-model', excludeParams: ['temperature'], timeoutSec: 75, stream: true });
  settings.upsertSharedPreset('待改', { url: 'https://target.new/v1', key: 'TARGET_KEY', model: 'target-model', excludeParams: ['seed'], timeoutSec: 55, stream: true }, 'target');
  assert.deepEqual(extensionSettings['schedule-planner'].unknownTop, { keep: true }); assert.deepEqual(extensionSettings['schedule-planner'].apiPresets[0], keep); assert.equal(extensionSettings['schedule-planner'].apiPresets[1].targetUnknown, 'KEEP_ME');
  assert.equal(extensionSettings['schedule-planner'].apiUrl, 'https://main.old/v1'); assert.equal(extensionSettings['schedule-planner'].apiPresetActiveId, 'keep'); assert.equal(extensionSettings['schedule-planner'].utilityPresetId, 'target');
  assert.equal(settings.mainConfig().url, 'https://qqj.new/v1'); assert.equal(settings.summaryPresetId(), 'keep');

  await t.test('构画真实设置模块与千千结双向共享预设', async t => {
    const configuredRoot = process.env.QQJ_SEVEN_DAYS_CAL_ROOT;
    const sourceUrl = configuredRoot ? pathToFileURL(resolve(configuredRoot, 'runtime/settings.js'))
      : new URL('../../ST-SevenDaysCal/runtime/settings.js', import.meta.url);
    let source;
    try { source = await readFile(sourceUrl, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT' || configuredRoot) throw error;
      t.skip('可选跨插件集成需要 ST-SevenDaysCal 源码；可用 QQJ_SEVEN_DAYS_CAL_ROOT 指定目录。');
      return;
    }
    globalThis.__QQJ_SEVEN_TEST_SETTINGS__ = extensionSettings; globalThis.__QQJ_SEVEN_TEST_SAVES__ = 0;
    t.after(() => { delete globalThis.__QQJ_SEVEN_TEST_SETTINGS__; delete globalThis.__QQJ_SEVEN_TEST_SAVES__; });
    const executable = source
      .replace("'./api-profile.js'", JSON.stringify(new URL('./api-profile.js', sourceUrl).href))
      .replace("'../utils/shared-processing-prompt.js'", JSON.stringify(new URL('../utils/shared-processing-prompt.js', sourceUrl).href))
      .replace("'../utils/shared-body-wrappers.js'", JSON.stringify(new URL('../utils/shared-body-wrappers.js', sourceUrl).href))
      .replace("import { extension_settings } from '../../../../extensions.js';", 'const extension_settings = globalThis.__QQJ_SEVEN_TEST_SETTINGS__;')
      .replace("import { saveSettingsDebounced } from '../../../../../script.js';", 'const saveSettingsDebounced = () => { globalThis.__QQJ_SEVEN_TEST_SAVES__ += 1; };');
    const seven = await import(`data:text/javascript;base64,${Buffer.from(executable).toString('base64')}`);
    // 构画新版把预设编辑移到独立模块，内容 API 也改为直接读取所选预设。
    let editor;
    if (!seven.upsertApiPreset) {
      const { createApiEditorActions } = await import(new URL('./api-editor.js', sourceUrl));
      editor = createApiEditorActions({ getSettings: seven.getSettings, saveSettings: () => { globalThis.__QQJ_SEVEN_TEST_SAVES__++; }, validateAdditional: seven.parseAdditionalParams });
      assert.equal(seven.loadCfg().url, keep.url);
      assert.equal(seven.loadUtilityCfg().url, 'https://target.new/v1');
      await editor.select('content', '');
    }
    assert.deepEqual(seven.loadCfg(), { url: 'https://main.old/v1', key: 'OLD', model: 'old', excludeParams: [], timeoutSec: 180, stream: false, spAdditionalParams: '' });
    const list = editor?.list ?? seven.loadApiPresets;
    assert.deepEqual(list().find(item => item.id === 'target'), extensionSettings['schedule-planner'].apiPresets[1]);
    const update = { url: 'https://seven.changed/v1', key: 'SEVEN_KEY', model: 'seven-model', excludeParams: ['top_p'], timeoutSec: 88, stream: false };
    if (editor) {
      await editor.select('content', 'target');
      await editor.save(editor.capture('content').target, update, '构画侧已改');
      assert.equal(seven.loadCfg().url, update.url);
    } else seven.upsertApiPreset('构画侧已改', update, 'target');
    assert.deepEqual(settings.sharedPresets().find(item => item.id === 'target'), { id: 'target', name: '构画侧已改', url: 'https://seven.changed/v1', key: 'SEVEN_KEY', model: 'seven-model', excludeParams: ['top_p'], timeoutSec: 88, stream: false, targetUnknown: 'KEEP_ME' });
    settings.renameSharedPreset('target', '千千结改名'); assert.equal(list().find(item => item.id === 'target').name, '千千结改名');
    settings.deleteSharedPreset('target'); assert.equal(list().some(item => item.id === 'target'), false); assert.deepEqual(list()[0], keep);
    assert.equal(seven.loadCfg().url, 'https://main.old/v1');
    assert.equal(settings.mainConfig().url, 'https://qqj.new/v1');
    assert.equal(extensionSettings['schedule-planner'].utilityPresetId, 'target'); assert.equal(extensionSettings['schedule-planner'].apiPresetActiveId, 'target', '构画自己编辑预设时仍可维护自己的活动指针');
  });
});

test('记忆任务路由冻结本次配置，下一次才读取变化且在途可中止', async () => {
  let current = configured('一', 'one', 'KEY_ONE'), release; const calls = [];
  const resolver = { resolve: () => ({ kind: 'independent', source: 'local', config: { ...current } }), resolveUtility: () => ({ kind: 'independent', source: 'local', config: { ...current } }) };
  const compactClient = { generateTask: async options => { calls.push(options); await new Promise(resolve => { release = resolve; }); if (options.signal.aborted) throw new DOMException('Aborted', 'AbortError'); return { jsonData: {} }; } };
  const router = createTaskRouter({ resolver, compactClient });
  const pending = router.generateUtilityTask({ taskMessages: [{ role: 'user', content: 'frozen' }] });
  await new Promise(resolve => setImmediate(resolve)); current = configured('二', 'two', 'KEY_TWO');
  assert.equal(calls[0].config.key, 'KEY_ONE'); router.abortAll(); release(); await assert.rejects(pending, error => error.name === 'AbortError'); assert.equal(router.getActiveCount(), 0);
  compactClient.generateTask = async options => { calls.push(options); return { jsonData: {} }; };
  await router.generateUtilityTask({}); assert.equal(calls[1].config.key, 'KEY_TWO');
});

test('test、models 与记忆任务从同一共享预设解析同一套完整配置', async () => {
  const preset = { ...configured('共同预设', 'shared'), excludeParams: ['temperature'], timeoutSec: 77, stream: true };
  const extensionSettings = { qianqianjie: { apiMode: 'seven-preset', selectedSevenDaysPresetId: 'shared' }, 'schedule-planner': { apiPresets: [preset] } };
  const { settings } = setup(extensionSettings), resolver = createApiResolver({ settings }), seen = [];
  const compactClient = {
    generateTask: async ({ config }) => { seen.push(['task', config]); return { jsonData: { ok: true } }; },
    testConnection: async ({ config }) => { seen.push(['test', config]); return { ok: true }; },
    fetchModels: async ({ config }) => { seen.push(['models', config]); return ['test-model']; },
  };
  const router = createTaskRouter({ resolver, compactClient }), tools = createApiTools({ resolver, compactClient });
  await router.generateUtilityTask({}); await tools.testConnection(); await tools.fetchModels();
  assert.deepEqual(seen.map(([kind, config]) => [kind, config]), [['task', preset], ['test', preset], ['models', preset]]);
});

test('千千结 API 工具描述与调用读取自己的主配置', async () => {
  const extensionSettings = { qianqianjie: { apiUrl: 'https://main.example.test/v1', apiKey: 'QQJ_KEY', apiModel: 'model' }, 'schedule-planner': { apiUrl: 'https://seven.example.test/v1', apiKey: 'SEVEN_KEY', apiModel: 'seven-model' } };
  const { settings } = setup(extensionSettings), resolver = createApiResolver({ settings }); let testedKey = '';
  const tools = createApiTools({ resolver, compactClient: { testConnection: async ({ config }) => { testedKey = config.key; return { ok: true }; }, fetchModels: async () => ['model'] } });
  const description = tools.describe(); assert.equal(description.source, 'qqj-main'); assert.equal(Object.hasOwn(description, 'config'), false);
  await tools.testConnection({ apiMode: 'auto' }); assert.equal(testedKey, 'QQJ_KEY'); assert.equal(settings.get().apiKey, 'QQJ_KEY');
});

test('设置页测试与拉模型可显式使用未保存草稿，记忆任务仍只走已保存路由', async () => {
  const saved = configured('已保存摘要', 'saved-summary', 'SAVED_KEY');
  const draft = { url: 'https://draft.test/v1', key: 'DRAFT_KEY', model: 'draft-model', excludeParams: 'seed\ntop_p', timeoutSec: 55, stream: true };
  const seen = [];
  const resolver = {
    resolve: () => ({ kind: 'independent', source: 'shared-preset', config: saved }),
    resolveUtility: () => ({ kind: 'independent', source: 'shared-preset', config: saved }),
  };
  const compactClient = {
    testConnection: async ({ config }) => { seen.push(['test', config]); return { ok: true }; },
    fetchModels: async ({ config }) => { seen.push(['models', config]); return ['draft-model']; },
    generateTask: async ({ config }) => { seen.push(['task', config]); return { jsonData: {} }; },
  };
  const tools = createApiTools({ resolver, compactClient });
  const router = createTaskRouter({ resolver, compactClient });
  const selection = { apiMode: 'seven-preset', selectedSevenDaysPresetId: 'saved-summary', config: draft };
  await tools.testConnection(selection);
  await tools.fetchModels(selection);
  await router.generateUtilityTask({});
  assert.deepEqual(seen[0], ['test', { id: '', name: '未命名', url: 'https://draft.test/v1', key: 'DRAFT_KEY', model: 'draft-model', excludeParams: ['seed', 'top_p'], timeoutSec: 55, stream: true }]);
  assert.deepEqual(seen[1], ['models', seen[0][1]]);
  assert.deepEqual(seen[2], ['task', saved]);
});

test('调用方 external signal 可中止记忆任务路由', async () => {
  let seenSignal; const compactClient = { generateTask: async options => { seenSignal = options.signal; await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })); } };
  const router = createTaskRouter({ resolver: { resolve: () => ({ kind: 'independent', config: { url: 'x', key: 'y' } }), resolveUtility: () => ({ kind: 'independent', config: { url: 'x', key: 'y' } }) }, compactClient });
  const controller = new AbortController(), pending = router.generateUtilityTask({ signal: controller.signal, systemPrompt: 'memory' });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(seenSignal instanceof AbortSignal, true); controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError'); assert.equal(router.getActiveCount(), 0);
});

test('记忆任务结果与错误只附带有界 API 来源/模型元数据', async () => {
  const independent = createTaskRouter({
    resolver: { resolve: () => ({ kind: 'independent', config: {} }), resolveUtility: () => ({ kind: 'independent', source: 'seven-utility', sourceLabel: '构画机械预设 · G3.5F', config: { url: 'https://SECRET.example', key: 'SECRET_KEY', model: 'gemini-3-flash-preview' } }) },
    compactClient: { generateTask: async () => ({ jsonData: { ok: true }, taskMetadata: { finishReason: 'stop' } }) },
  });
  const result = await independent.generateUtilityTask({});
  assert.deepEqual(result.taskMetadata, { source: 'seven-utility', sourceLabel: '构画机械预设 · G3.5F', model: 'gemini-3-flash-preview', finishReason: 'stop', sourceStage: 'utility-request' });
  assert.doesNotMatch(JSON.stringify(result.taskMetadata), /SECRET|https?:\/\//i);
  const failed = createTaskRouter({
    resolver: { resolve: () => ({ kind: 'independent', config: {} }), resolveUtility: () => ({ kind: 'independent', source: 'local', sourceLabel: '本地', config: { url: 'SECRET_URL', key: 'SECRET_KEY', model: 'safe-model' } }) },
    compactClient: { generateTask: async () => { const error = new Error('安全失败'); error.code = 'QQJ_COMPLETION_JSON'; error.formatStage = 'completion_json'; throw error; } },
  });
  await assert.rejects(failed.generateUtilityTask({}), error => error.taskMetadata?.source === 'local' && error.taskMetadata?.model === 'safe-model' && !JSON.stringify(error.taskMetadata).includes('SECRET'));
});

test('关闭态测试/模型列表零启动，在途两类工具统一 abortAll 且迟到结果不可成功', async () => {
  let enabled = false, testCalls = 0, modelCalls = 0, testRelease, modelRelease;
  const resolver = { resolve: () => ({ kind: 'independent', config: configured('x', 'x') }), describe: () => ({}) };
  const compactClient = {
    testConnection: async ({ signal }) => { testCalls += 1; await new Promise(resolve => { testRelease = resolve; }); if (signal.aborted) throw new DOMException('Aborted', 'AbortError'); return { ok: true }; },
    fetchModels: async ({ signal }) => { modelCalls += 1; await new Promise(resolve => { modelRelease = resolve; }); if (signal.aborted) throw new DOMException('Aborted', 'AbortError'); return ['x']; },
  };
  const tools = createApiTools({ resolver, compactClient, isEnabled: () => enabled });
  await assert.rejects(tools.testConnection(), error => error.code === 'QQJ_DISABLED'); await assert.rejects(tools.fetchModels(), error => error.code === 'QQJ_DISABLED'); assert.equal(testCalls + modelCalls, 0);
  enabled = true; const testing = tools.testConnection(), listing = tools.fetchModels(); await new Promise(resolve => setImmediate(resolve)); assert.equal(tools.getActiveCount(), 2);
  enabled = false; tools.abortAll(); testRelease(); modelRelease(); await assert.rejects(testing, error => error.name === 'AbortError'); await assert.rejects(listing, error => error.name === 'AbortError'); assert.equal(tools.getActiveCount(), 0);
});

test('摘要用途只写千千结，删除共享预设只清千千结引用并保留构画用途', () => {
  const utility = { ...configured('机械', 'utility'), vendor: { keep: true } };
  const keep = { ...configured('保留', 'keep'), custom: 'KEEP' };
  const extensionSettings = { qianqianjie: { summaryPresetId: 'utility' }, 'schedule-planner': { utilityPresetId: '  utility  ', apiPresetActiveId: 'keep', apiPresets: [utility, keep], unknownTop: { nested: true } } };
  const { settings, saves } = setup(extensionSettings);
  assert.equal(settings.summaryPresetId(), 'utility');
  assert.equal(saves(), 0);
  const before = settings.sharedSnapshotKey();
  settings.setSummaryPresetId(' keep ');
  assert.equal(settings.summaryPresetId(), 'keep');
  assert.equal(settings.sharedSnapshotKey(), before);
  assert.equal(extensionSettings['schedule-planner'].utilityPresetId, '  utility  ');
  assert.deepEqual(extensionSettings['schedule-planner'].unknownTop, { nested: true });
  assert.deepEqual(extensionSettings['schedule-planner'].apiPresets[0].vendor, { keep: true });
  assert.equal(saves(), 1);
  settings.deleteSharedPreset('keep');
  assert.equal(settings.summaryPresetId(), '');
  assert.equal(extensionSettings['schedule-planner'].utilityPresetId, '  utility  '); assert.equal(extensionSettings['schedule-planner'].apiPresetActiveId, 'keep');
  assert.deepEqual(extensionSettings['schedule-planner'].apiPresets[0], utility);
  assert.deepEqual(extensionSettings['schedule-planner'].unknownTop, { nested: true });

  const rawUtility = { ...configured('原始机械', 'raw-utility'), vendor: { untouched: true } };
  const rawKeep = { ...configured('原始保留', 'raw-keep'), extra: { untouched: true } };
  const rawExtensionSettings = { 'schedule-planner': {
    utilityPresetId: '  raw-utility  ', apiPresets: [rawUtility, rawKeep], unknownTop: { untouched: true },
  } };
  const raw = setup(rawExtensionSettings);
  assert.equal(raw.settings.deleteSharedPreset('raw-utility'), true);
  assert.equal(rawExtensionSettings['schedule-planner'].utilityPresetId, '  raw-utility  ');
  assert.deepEqual(rawExtensionSettings['schedule-planner'].apiPresets, [rawKeep]);
  assert.deepEqual(rawExtensionSettings['schedule-planner'].unknownTop, { untouched: true });
  assert.equal(raw.saves(), 1);
});

test('整本排除双向共享 schedule-planner.wiExcludeBooks，保留未知字段且缺失／损坏安全返回零排除', () => {
  const extensionSettings = {
    qianqianjie: { sourceWorldInfoExcludedBooks: Array.from({ length: 43 }, (_, index) => `错误目录${index}`) },
    'schedule-planner': { wiExcludeBooks: ['甲书'], unknownTop: { keep: true } },
  };
  const { settings, saves } = setup(extensionSettings);
  assert.deepEqual(settings.sharedWorldInfoExcludedBooks(), ['甲书']);
  assert.deepEqual(settings.sourcePermissionSnapshot().sourceWorldInfoExcludedBooks, ['甲书']);
  extensionSettings['schedule-planner'].wiExcludeBooks = ['构画侧新排除'];
  assert.deepEqual(settings.sharedWorldInfoExcludedBooks(), ['构画侧新排除']);
  settings.setSharedWorldInfoExcluded('乙书', true);
  assert.deepEqual(extensionSettings['schedule-planner'].wiExcludeBooks, ['构画侧新排除', '乙书']);
  settings.setSharedWorldInfoExcluded('构画侧新排除', false);
  assert.deepEqual(extensionSettings['schedule-planner'].wiExcludeBooks, ['乙书']);
  assert.deepEqual(extensionSettings['schedule-planner'].unknownTop, { keep: true });
  assert.equal(saves(), 2);
  extensionSettings['schedule-planner'].wiExcludeBooks = { damaged: true };
  assert.deepEqual(settings.sharedWorldInfoExcludedBooks(), []);

  const missing = setup({ qianqianjie: { sourceWorldInfoExcludedBooks: ['旧错误值'] } });
  assert.deepEqual(missing.settings.sharedWorldInfoExcludedBooks(), []);
  assert.deepEqual(missing.settings.sourcePermissionSnapshot().sourceWorldInfoExcludedBooks, []);
});

test('来源旧逐条设置不再默认创建或接受更新，已有用户值原样保留', () => {
  const fresh = {};
  const freshStore = setup(fresh).settings;
  const freshSettings = freshStore.get();
  assert.equal(Object.hasOwn(freshSettings, 'sourceWorldInfoDisabledByChat'), false);
  assert.equal(Object.hasOwn(freshSettings, 'sourceWorldInfoOverridesByChat'), false);
  assert.equal(Object.hasOwn(freshSettings, 'sourceWorldInfoConfirmedChats'), false);
  freshStore.update({ sourceWorldInfoDisabledByChat: { ignored: ['entry'] }, sourceWorldInfoOverridesByChat: { ignored: {} }, sourceWorldInfoConfirmedChats: { ignored: true } });
  assert.equal(Object.hasOwn(fresh.qianqianjie, 'sourceWorldInfoDisabledByChat'), false);
  assert.equal(Object.hasOwn(fresh.qianqianjie, 'sourceWorldInfoOverridesByChat'), false);
  assert.equal(Object.hasOwn(fresh.qianqianjie, 'sourceWorldInfoConfirmedChats'), false);

  const legacyValues = {
    sourceWorldInfoDisabledByChat: { legacy: ['旧条目'] },
    sourceWorldInfoOverridesByChat: { legacy: { 旧条目: false } },
    sourceWorldInfoConfirmedChats: { legacy: true },
  };
  const legacy = { qianqianjie: structuredClone(legacyValues) };
  const legacyStore = setup(legacy).settings;
  legacyStore.get();
  legacyStore.update({ sourceWorldInfoDisabledByChat: {}, sourceWorldInfoOverridesByChat: {}, sourceWorldInfoConfirmedChats: {} });
  assert.deepEqual(legacy.qianqianjie.sourceWorldInfoDisabledByChat, legacyValues.sourceWorldInfoDisabledByChat);
  assert.deepEqual(legacy.qianqianjie.sourceWorldInfoOverridesByChat, legacyValues.sourceWorldInfoOverridesByChat);
  assert.deepEqual(legacy.qianqianjie.sourceWorldInfoConfirmedChats, legacyValues.sourceWorldInfoConfirmedChats);
});

test('有效副 API 精确走机械预设且元数据不泄密', async () => {
  const utility = { ...configured('机械预设', 'utility', 'UTILITY_SECRET'), model: 'utility-model' };
  const people = { ...configured('人物预设', 'people', 'PEOPLE_SECRET'), model: 'people-model' };
  const extensionSettings = {
    qianqianjie: { apiMode: 'seven-preset', selectedSevenDaysPresetId: 'people', summaryPresetId: 'utility' },
    'schedule-planner': { utilityPresetId: 'utility', apiPresets: [utility, people] },
  };
  const { settings } = setup(extensionSettings);
  const resolver = createApiResolver({ settings });
  const seen = [];
  const router = createTaskRouter({
    resolver,
    compactClient: { generateTask: async options => { seen.push(options); return { jsonData: { ok: true } }; } },
  });
  const utilityResult = await router.generateUtilityTask({ taskMessages: [] });
  assert.equal(seen[0].config.key, 'UTILITY_SECRET');
  assert.equal(Object.isFrozen(seen[0].config), true);
  assert.deepEqual(utilityResult.taskMetadata, { source: 'shared-summary-preset', sourceLabel: '机械预设', model: 'utility-model', sourceStage: 'utility-request' });
  assert.doesNotMatch(JSON.stringify(utilityResult.taskMetadata), /SECRET|https?:\/\//);
});

test('分析任务与摘要任务按各自设置路由，摘要跟随分析时才使用同一预设', async () => {
  const analysis = { ...configured('分析预设', 'analysis', 'ANALYSIS_SECRET'), model: 'glm-5.2' };
  const summary = { ...configured('摘要预设', 'summary', 'SUMMARY_SECRET'), model: 'gemini-3.1-pro' };
  const extensionSettings = {
    qianqianjie: { apiMode: 'seven-preset', selectedSevenDaysPresetId: 'analysis', summaryPresetId: 'summary' },
    'schedule-planner': { utilityPresetId: 'summary', apiPresets: [analysis, summary] },
  };
  const { settings } = setup(extensionSettings);
  const seen = [];
  const router = createTaskRouter({
    resolver: createApiResolver({ settings }),
    compactClient: { generateTask: async options => { seen.push(options.config); return { jsonData: {} }; } },
  });

  const analysisResult = await router.generateAnalysisTask({});
  const summaryResult = await router.generateUtilityTask({});
  assert.deepEqual(seen.map(config => [config.key, config.model]), [
    ['ANALYSIS_SECRET', 'glm-5.2'],
    ['SUMMARY_SECRET', 'gemini-3.1-pro'],
  ]);
  assert.equal(analysisResult.taskMetadata.model, 'glm-5.2');
  assert.equal(summaryResult.taskMetadata.model, 'gemini-3.1-pro');

  extensionSettings['schedule-planner'].apiPresets[1].key = 'SUMMARY_CHANGED';
  await router.generateAnalysisTask({});
  assert.equal(seen.at(-1).key, 'ANALYSIS_SECRET', '修改摘要预设不得改变 CSE 分析路由');

  extensionSettings['schedule-planner'].utilityPresetId = '';
  await router.generateUtilityTask({});
  assert.equal(seen.at(-1).key, 'SUMMARY_CHANGED', '构画用途变化不得改变千千结摘要路由');
  settings.setSummaryPresetId('');
  await router.generateUtilityTask({});
  assert.equal(seen.at(-1).key, 'ANALYSIS_SECRET', '摘要明确跟随分析时才回到当前分析路由');
});

test('分析预设失效不借用有效摘要预设，且分析调用冻结在途路由快照', async () => {
  const analysis = { ...configured('分析预设', 'analysis', 'ANALYSIS_ONE'), model: 'glm-5.2' };
  const summary = { ...configured('摘要预设', 'summary', 'SUMMARY_SECRET'), model: 'gemini-3.1-pro' };
  const extensionSettings = {
    qianqianjie: { apiMode: 'seven-preset', selectedSevenDaysPresetId: 'missing-analysis', summaryPresetId: 'summary' },
    'schedule-planner': { utilityPresetId: 'summary', apiPresets: [analysis, summary] },
  };
  const { settings } = setup(extensionSettings);
  let calls = 0;
  const invalidRouter = createTaskRouter({
    resolver: createApiResolver({ settings }),
    compactClient: { generateTask: async () => { calls += 1; return { jsonData: {} }; } },
  });
  await assert.rejects(invalidRouter.generateAnalysisTask({}), error => error.code === 'QQJ_PRESET_INVALID');
  const utility = await invalidRouter.generateUtilityTask({});
  assert.equal(utility.taskMetadata.model, 'gemini-3.1-pro');
  assert.equal(calls, 1, '失效分析预设必须在 client 前失败，不能借摘要配置发出请求');

  extensionSettings.qianqianjie.selectedSevenDaysPresetId = 'analysis';
  let release;
  const seen = [];
  const router = createTaskRouter({
    resolver: createApiResolver({ settings }),
    compactClient: { generateTask: options => new Promise(resolve => { seen.push(options.config); release = () => resolve({ jsonData: {} }); }) },
  });
  const pending = router.generateAnalysisTask({});
  await new Promise(resolve => setImmediate(resolve));
  extensionSettings['schedule-planner'].apiPresets[0].key = 'ANALYSIS_TWO';
  assert.equal(seen[0].key, 'ANALYSIS_ONE');
  assert.equal(Object.isFrozen(seen[0]), true);
  release();
  await pending;
});

test('摘要空选择才跟随分析；悬空或不完整选择明确失败且不借用其他模型', async () => {
  const analysis = configured('分析预设', 'analysis', 'ANALYSIS_KEY');
  const incomplete = configured('缺 Key', 'incomplete', '');
  const extensionSettings = {
    qianqianjie: { apiMode: 'seven-preset', selectedSevenDaysPresetId: 'analysis', summaryPresetId: '' },
    'schedule-planner': { utilityPresetId: 'construction-only', apiPresets: [analysis, incomplete], unknownTop: { keep: true } },
  };
  const { settings, saves } = setup(extensionSettings);
  const seen = [];
  const router = createTaskRouter({
    resolver: createApiResolver({ settings }),
    compactClient: { generateTask: async options => { seen.push(options); return { jsonData: {} }; } },
  });
  const followed = await router.generateUtilityTask({});
  assert.equal(seen[0].config.key, 'ANALYSIS_KEY'); assert.equal(followed.taskMetadata.source, 'shared-preset');
  for (const summaryPresetId of ['gone', 'incomplete']) {
    settings.setSummaryPresetId(summaryPresetId);
    await assert.rejects(router.generateUtilityTask({}), error => error.code === 'QQJ_PRESET_INVALID');
  }
  assert.equal(seen.length, 1); assert.equal(extensionSettings['schedule-planner'].utilityPresetId, 'construction-only');
  assert.deepEqual(extensionSettings['schedule-planner'].unknownTop, { keep: true }); assert.equal(saves(), 2);
});

test('副 API 与主路由都不可用时零 client；记忆任务 active/epoch/abortAll 且配置按调用冻结', async () => {
  const invalidSettings = setup({ qianqianjie: { summaryPresetId: 'bad' }, 'schedule-planner': { utilityPresetId: 'construction', apiPresets: [configured('坏摘要', 'bad', '')] } }).settings;
  let invalidCalls = 0;
  const invalidRouter = createTaskRouter({
    resolver: createApiResolver({ settings: invalidSettings }),
    compactClient: { generateTask: async () => { invalidCalls += 1; } },
  });
  await assert.rejects(invalidRouter.generateUtilityTask({}), error => error.code === 'QQJ_PRESET_INVALID');
  assert.equal(invalidCalls, 0);

  const utility = configured('机械', 'utility', 'UTILITY_ONE');
  const people = configured('人物', 'people', 'PEOPLE_ONE');
  const extensionSettings = {
    qianqianjie: { apiMode: 'seven-preset', selectedSevenDaysPresetId: 'people', summaryPresetId: 'utility' },
    'schedule-planner': { utilityPresetId: 'utility', apiPresets: [utility, people] },
  };
  const { settings } = setup(extensionSettings);
  const calls = [];
  const releases = [];
  const router = createTaskRouter({
    resolver: createApiResolver({ settings }),
    compactClient: { generateTask: options => new Promise((resolve, reject) => {
      calls.push(options);
      releases.push(() => options.signal.aborted ? reject(new DOMException('Aborted', 'AbortError')) : resolve({ jsonData: {} }));
    }) },
  });
  const utilityPending = router.generateUtilityTask({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(router.getActiveCount(), 1);
  extensionSettings['schedule-planner'].apiPresets[0].key = 'UTILITY_TWO';
  assert.equal(calls[0].config.key, 'UTILITY_ONE');
  assert.equal(Object.isFrozen(calls[0].config), true);
  router.abortAll();
  releases.forEach(release => release());
  await assert.rejects(utilityPending, error => error.name === 'AbortError');
  assert.equal(router.getActiveCount(), 0);
  const next = [];
  const nextRouter = createTaskRouter({
    resolver: createApiResolver({ settings }),
    compactClient: { generateTask: async options => { next.push(options.config.key); return { jsonData: {} }; } },
  });
  await nextRouter.generateUtilityTask({});
  assert.deepEqual(next, ['UTILITY_TWO']);
});

test('副任务沿用统一 disabled 与 external signal 守卫', async () => {
  let enabled = false;
  let calls = 0;
  let seenSignal;
  const router = createTaskRouter({
    resolver: {
      resolve: () => ({ kind: 'independent', source: 'shared-main', config: configured('主', 'main') }),
      resolveUtility: () => ({ kind: 'independent', source: 'shared-utility', config: configured('机械', 'utility') }),
    },
    compactClient: { generateTask: async options => {
      calls += 1;
      seenSignal = options.signal;
      await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }));
    } },
    isEnabled: () => enabled,
  });
  await assert.rejects(router.generateUtilityTask({}), error => error.code === 'QQJ_DISABLED');
  assert.equal(calls, 0);
  enabled = true;
  const controller = new AbortController();
  const pending = router.generateUtilityTask({ signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seenSignal instanceof AbortSignal, true);
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(calls, 1);
  assert.equal(router.getActiveCount(), 0);
});

test('共享破限缺键只初始化一次，显式空值保持原样且旧局部自定义不再回灌',()=>{const extensionSettings={qianqianjie:{processingPrompt:'旧QQJ生效全文'},'schedule-planner':{unknown:true}};let saves=0;const settings=createSettingsStore({extensionSettings,save(){saves++;}});assert.equal(saves,1);assert.equal(settings.processingPrompt(),'旧QQJ生效全文');settings.update({processingPrompt:''});assert.equal(extensionSettings['schedule-planner'].processingPrompt,'');extensionSettings.qianqianjie.processingPrompt='旧值不回灌';const reloaded=createSettingsStore({extensionSettings,save(){saves++;}});assert.equal(reloaded.processingPrompt(),'');assert.equal(extensionSettings['schedule-planner'].unknown,true);assert.equal(saves,2);assert.ok(BASE_PROCESSING_PROMPT);});

test('人物独立router复用同resolver与client，按实际派发读配置并保持signal和全量取消', async () => {
  const extensionSettings = { qianqianjie: { summaryPresetId: 'utility' }, 'schedule-planner': { apiPresets: [configured('副', 'utility', 'FIRST')] } };
  const { settings } = setup(extensionSettings), resolver = createApiResolver({ settings }), calls = [], releases = [];
  const compactClient = { generateTask: options => new Promise((resolve, reject) => { calls.push(options); releases.push(() => options.signal.aborted ? reject(new DOMException('Aborted', 'AbortError')) : resolve({ jsonData: {} })); }) };
  const common = { resolver, compactClient, isEnabled: settings.isEnabled };
  const shared = createTaskRouter(common), people = createTaskRouter(common);
  const original = shared.generateUtilityTask({}).then(value => ({ value }), error => ({ error }));
  const first = people.generateUtilityTask({});
  assert.equal(shared.getActiveCount(), 1); assert.equal(people.getActiveCount(), 1);
  shared.abortAll(); releases[0](); releases[1]();
  assert.equal((await original).error.name, 'AbortError'); await first;
  assert.equal(calls[1].signal.aborted, false);
  extensionSettings['schedule-planner'].apiPresets[0].key = 'SECOND';
  const controller = new AbortController(), pending = people.generateUtilityTask({ signal: controller.signal });
  assert.equal(calls[2].config.key, 'SECOND'); assert.equal(calls[1].config.key, 'FIRST');
  controller.abort(); releases[2](); await assert.rejects(pending, { name: 'AbortError' });
  const stopped = people.generateUtilityTask({}); people.abortAll(); releases[3]();
  await assert.rejects(stopped, { name: 'AbortError' });
  assert.equal(people.getActiveCount(), 0); assert.equal(shared.getActiveCount(), 0);
});

test('API编辑器显式等待保存失败，回退自己参数且新建不遗留重复预设，旧同步调用不变', async () => {
  let fail = false;
  const data = { 'schedule-planner': { marker: true, apiPresets: [{ id: 'p', name: '旧名', url: 'https://old.test', key: 'old', model: 'old', vendor: 1 }] } };
  const settings = createSettingsStore({ extensionSettings: data, save: () => fail ? Promise.reject(Error('异步保存失败')) : undefined });
  settings.get();const before = structuredClone(data);fail = true;
  await assert.rejects(async () => settings.upsertSharedPreset('新名', { url: 'https://new.test', key: 'new', model: 'new' }, 'p', { observeSaveFailure: true, requireExisting: true }), /异步保存失败/);
  assert.deepEqual(data, before);
  await assert.rejects(async () => settings.upsertSharedPreset('新增', { url: 'https://new.test', key: 'new', model: 'new' }, '', { observeSaveFailure: true }), /异步保存失败/);assert.deepEqual(data, before);
  await assert.rejects(async () => settings.saveMainConfig({ url: 'https://new.test', key: 'new', model: 'new' }, { observeSaveFailure: true }), /异步保存失败/);assert.deepEqual(data, before);
  fail = false;const id=settings.upsertSharedPreset('旧同步', { url: 'https://new.test', key: 'new', model: 'new' });assert.equal(typeof id,'string');
  const count=settings.sharedPresets().length;
  assert.throws(()=>settings.upsertSharedPreset('不复活', {}, 'missing', { requireExisting: true }), /不存在|失效/);assert.equal(settings.sharedPresets().length,count);
});

test('API保存失败只撤回本次字段或新增项，不覆盖期间其它预设和目标新改动', async () => {
  const data = { 'schedule-planner': { apiPresets: [{ id: 'p', name: '原名', url: 'https://old.test', key: 'key', model: 'old', vendor: 1 }] } };
  let mode='init';
  const settings=createSettingsStore({extensionSettings:data,save(){
    if(mode==='init')return;
    const list=data['schedule-planner'].apiPresets;
    if(mode==='edit'){const p=list.find(p=>p.id==='p');p.url='https://other.test';p.late=true;}
    list.push({id:'other-'+mode,name:'外部新增'});return Promise.reject(Error('保存失败'));
  }});
  settings.get();mode='edit';
  await assert.rejects(async()=>settings.upsertSharedPreset('已改', {url:'https://draft.test',key:'key',model:'draft'},'p',{observeSaveFailure:true}),/保存失败/);
  const p=data['schedule-planner'].apiPresets.find(p=>p.id==='p');assert.equal(p.name,'原名');assert.equal(p.model,'old');assert.equal(p.url,'https://other.test');assert.equal(p.late,true);assert.ok(data['schedule-planner'].apiPresets.some(p=>p.id==='other-edit'));
  mode='new';await assert.rejects(async()=>settings.upsertSharedPreset('本轮新增',{url:'https://new.test',key:'key',model:'new'},'',{observeSaveFailure:true}),/保存失败/);
  assert.deepEqual(data['schedule-planner'].apiPresets.map(p=>p.id),['p','other-edit','other-new']);
});


test('连接重试配置缺省不回写，零值贯通主配置、共享用途与失败回滚', async () => {
  const data = {}, { settings } = setup(data);
  settings.saveMainConfig(configured('主', 'main'));
  const before = structuredClone(data); settings.mainConfig(); settings.sharedPresets();
  assert.deepEqual(data, before); assert.equal(Object.hasOwn(settings.get(), 'apiQianqianjieRetryCount'), false);
  settings.saveMainConfig({ ...settings.mainConfig(), qqjRetryCount: 0 });
  assert.equal(settings.mainConfig().qqjRetryCount, 0);
  const id = settings.upsertSharedPreset('连接', { ...configured('连接', 'p'), qqjRetryCount: 4 }, 'p');
  data['schedule-planner'].apiPresets[0].unknown = { keep: true };
  settings.update({ apiMode: 'seven-preset', selectedSevenDaysPresetId: id, summaryPresetId: id, recallPresetId: id });
  const resolver = createApiResolver({ settings });
  for (const route of [resolver.resolve(), resolver.resolveUtility(), resolver.resolveRecall()]) assert.equal(route.config.qqjRetryCount, 4);
  settings.upsertSharedPreset('连接', { ...settings.sharedPresets()[0], qqjRetryCount: 0 }, id);
  assert.equal(resolver.resolveRecall().config.qqjRetryCount, 0); assert.deepEqual(settings.sharedPresets()[0].unknown, { keep: true });
  const original = structuredClone(data);
  const failing = createSettingsStore({ extensionSettings: data, save: () => { throw Error('save failed'); } });
  assert.throws(() => failing.upsertSharedPreset('连接', { ...failing.sharedPresets()[0], qqjRetryCount: 2 }, id, { observeSaveFailure: true }));
  assert.deepEqual(data, original);
});

test('同一逻辑预算固定连接与次数，后续正常任务读新连接', async () => {
  const data = {}, { settings } = setup(data);
  settings.saveMainConfig({ ...configured('主', 'main'), qqjRetryCount: 4 });
  const { createCompactApiClient } = await import('../src/compact-api-client.js'); const bodies = [];
  const client = createCompactApiClient({ fetchImpl: async (_path, options) => { bodies.push(JSON.parse(options.body)); return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '尚待编译' } }] }) }; } });
  const router = createTaskRouter({ resolver: createApiResolver({ settings }), compactClient: client });
  const budget = { remaining: 3, used: 0 };
  await router.generateAnalysisTask({ taskMessages: [], parseMode: 'semantic', transportBudget: budget });
  settings.saveMainConfig({ ...settings.mainConfig(), model: 'new-model', qqjRetryCount: 0 });
  for (let i = 0; i < 4; i++) await router.generateAnalysisTask({ taskMessages: [], parseMode: 'semantic', transportBudget: budget });
  assert.deepEqual(bodies.map(body => body.model), Array(5).fill('test-model')); assert.equal(budget.remaining, 0); assert.equal(budget.used, 5);
  await assert.rejects(router.generateAnalysisTask({ taskMessages: [], transportBudget: budget })); assert.equal(bodies.length, 5);
  await router.generateAnalysisTask({ taskMessages: [], parseMode: 'semantic' }); assert.equal(bodies.at(-1).model, 'new-model');
});

test('并发正常任务各自使用连接重试额度，缺省字段的失败保存恢复缺省身份', async () => {
 let save=()=>{};const data={};const settings=createSettingsStore({extensionSettings:data,save:()=>save()});
 settings.saveMainConfig(configured('主','main'));const before=structuredClone(data);save=()=>{throw Error('save failed');};
 assert.throws(()=>settings.saveMainConfig({...settings.mainConfig(),qqjRetryCount:0},{observeSaveFailure:true}));assert.deepEqual(data,before);assert.equal(Object.hasOwn(settings.get(),'apiQianqianjieRetryCount'),false);save=()=>{};
 settings.saveMainConfig({...settings.mainConfig(),qqjRetryCount:2});
 const {createCompactApiClient}=await import('../src/compact-api-client.js');let release,started;const gate=new Promise(r=>{release=r;}),ready=new Promise(r=>{started=r;}),calls=[];
 const client=createCompactApiClient({retryWait:async()=>{},fetchImpl:async(_path,options)=>{const body=JSON.parse(options.body);calls.push(body.model);if(calls.length===1){started();await gate;return{ok:false,status:503,text:async()=>''};}if(body.model==='new-model')return{ok:false,status:503,text:async()=>''};return{ok:true,status:200,json:async()=>({choices:[{message:{content:'{"ok":true}'}}]})};}});
 const router=createTaskRouter({resolver:createApiResolver({settings}),compactClient:client});const first=router.generateAnalysisTask({taskMessages:[]});await ready;
 settings.saveMainConfig({...settings.mainConfig(),model:'new-model',qqjRetryCount:0});await assert.rejects(router.generateAnalysisTask({taskMessages:[]}));release();await first;
 assert.deepEqual(calls,['test-model','new-model','test-model']);
});


test('召回估算token上限全局持久化，旧设置默认8000，独立于API参数', () => {
  const extensionSettings = {}, {settings, saves} = setup(extensionSettings);
  assert.equal(settings.get().recallTokenLimit, 8000);
  const before = structuredClone(settings.mainConfig());
  for (const value of [800, 4000, 12000, 32000]) {
    settings.update({ recallTokenLimit: value });
    assert.equal(setup(JSON.parse(JSON.stringify(extensionSettings))).settings.get().recallTokenLimit, value);
  }
  assert.equal(saves(), 4);
  assert.deepEqual(settings.mainConfig(), before);
  for (const value of [0, '', 799, 32001, 4000.5, 'bad']) {
    assert.equal(setup({qianqianjie:{recallTokenLimit:value}}).settings.get().recallTokenLimit, 8000);
  }
});

test('千语默认沿用分析，独立预设只给原生工具任务，失效后不借其他路线',async()=>{
 const extensionSettings={qianqianjie:{apiMode:'seven-preset',selectedSevenDaysPresetId:'analysis',apiUrl:'https://main.test/v1',apiKey:'M',summaryPresetId:'summary',recallPresetId:'recall'},'schedule-planner':{apiPresets:[configured('分析','analysis'),configured('摘要','summary'),configured('召回','recall'),configured('千语','qianyu')]}};
 const {settings}=setup(extensionSettings),resolver=createApiResolver({settings}),seen=[];
 const router=createTaskRouter({resolver,compactClient:{generateTask:async({config})=>{seen.push(['ordinary',config.id]);return{jsonData:{}};},generateToolTask:async({config})=>{seen.push(['tool',config.id]);return{message:{role:'assistant',content:'正常中文'}};}}});
 assert.equal(resolver.resolveQianyu().config.id,'analysis');assert.equal(resolver.resolveUtility().config.id,'summary');const first=await router.generateQianyuTask({});assert.equal(first.message.content,'正常中文');
 settings.update({qianyuPresetId:'qianyu'});const next=await router.generateQianyuTask({});assert.equal(next.taskMetadata.source,'shared-qianyu-preset');await router.generateRecallTask({});
 assert.deepEqual(seen,[['tool','analysis'],['tool','qianyu'],['ordinary','recall']]);
 settings.update({qianyuPresetId:'missing'});await assert.rejects(router.generateQianyuTask({}),e=>e.code==='QQJ_PRESET_INVALID');assert.equal(seen.length,3);
 settings.update({qianyuPresetId:'qianyu'});settings.deleteSharedPreset('qianyu');assert.equal(settings.get().qianyuPresetId,'');assert.equal(settings.get().recallPresetId,'recall');
 assert.equal(resolver.resolveQianyu().config.id,'analysis');settings.update({apiMode:'auto'});assert.equal(resolver.resolveQianyu().source,'qqj-main');
});
