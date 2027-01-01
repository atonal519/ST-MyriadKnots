import { filterPlaceFoundationSources, placeWorkspaceDependency } from '../src/v3/place-foundation.js';
import { captureQianchuangCharacterSources } from '../src/place-worldbook-material.js';
import { createWorldInfoSourceCandidates } from '../src/world-info-scanner.js';
import { filterSourcesByPermission } from '../src/source-permission.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeStoryCalendar, readAxisCalendar } from '../src/v3/calendar-rules.js';
import { captureCalendarYears, liveAxisCalendar, sameAxis, switchCalendar } from '../src/v3/calendar-history.js';
import { DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT } from '../src/story-clock.js';
import { ChatSessionError } from '../src/chat-session.js';
import { cloneHostJsonMetadata, readHostState, readHostSnapshotState, readCurrentHost } from '../src/host-context.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { createV3RecallRuntime } from '../src/v3/recall-runtime.js';
import { normalizeIdentityProjection } from '../src/v3/entity-identity.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { createRewriteSaveWindow } from '../src/v3/rewrite-save-window.js';
import { createPeopleWorkspaceStore, createPeopleWorkspaceRuntime } from '../src/v3/people-workspace.js';
import { createPluginUpdates } from '../src/plugin-updates.js';
import { readRecallSource } from '../src/v3/recall-source.js';
import { root, nativeJson, isolateBundle } from './helpers/production-entry-fixture.mjs';

test('生产bundle首次合并旧包裹规则，已有共享空值不从旧配置回灌', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const seed = { qianqianjie: { sourceKeepTags: '', sourceExtraTags: 'think,开始...结束' }, 'schedule-planner': { extraTags: '[DRAFT]...[/DRAFT],think' } };
    const merged = await isolateBundle(host, { wrapperSeed: seed });
    assert.deepEqual(merged.wrapperSettings, { keepTags: '', extraTags: 'think,开始...结束,[draft]...[/draft]' });
    assert.equal(merged.backendWriteCalls, 0); assert.equal(merged.chatSaveCalls, 0);
    seed['schedule-planner'].bodyWrappers = { keepTags: '', extraTags: '' };
    const cleared = await isolateBundle(host, { wrapperSeed: seed });
    assert.deepEqual(cleared.wrapperSettings, { keepTags: '', extraTags: '' });
    assert.equal(cleared.backendWriteCalls, 0); assert.equal(cleared.chatSaveCalls, 0);
  }
});

test('实际生产启动入口捕获首次 host event bind 异常并继续完成模块求值', async () => {
  const result = await isolateBundle('SillyTavern', { startupBindFailure: true });
  assert.equal(result.status, 'evaluated');
  assert.equal(result.startupWarnings.length, 1, 'startup catch 应记录一次原始入口失败');
  assert.equal(result.startupWarnings[0][0], '[qianqianjie] 身份或后端数据准备失败');
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  const testedBundle = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, manifest.js.split('?')[0]));
  assert.ok((result.startupWarnings[0][1]?.stack ?? '').includes(pathToFileURL(testedBundle).href), '原始异常栈应指向本次实际加载的bundle');
});

test('实际生产包无需打开面板或保存聊天，私有通道自动记录本轮结果', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, privateDiagnostics: true, invokeTypes: ['normal'] });
  const records = [...result.privateRecords.values()];
  assert.equal(records.length, 1);
  const latest = records[0].data.events.at(-1).data;
  assert.equal(latest.status, 'skipped');
  assert.equal(latest.last.receiptPersistence, 'none');
  assert.deepEqual(latest.last.skipReasons, ['emptyUserInput']);
  assert.doesNotMatch(JSON.stringify(records), /host-chat|char\.png|injectionText|apiKey/u);
});

test('实际生产 bundle 缺少 crypto.subtle 时经宿主 SHA 读取文件身份并完成地基指纹扫描', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, initializeWithoutSubtle: true });
  const bindings = [...result.backendRecords.values()].filter(record => record.data?.kind === 'qqj-chat-identity-binding');
  assert.equal(result.status, 'evaluated');
  assert.equal(result.hostShaCalls > 0, true, '实际 bundle 内部没有调用宿主 SHA 接口');
  assert.equal(bindings.length, 1, '读取沿用既有辅助记录，不新增认领');
  assert.equal(result.backendWriteCalls, 0);
  assert.equal(result.finalQqjMetadata.chatId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(result.hostShaInputs.some(bytes => new TextDecoder().decode(bytes) === '产物指纹🙂'), true, '实际地基扫描没有计算正文指纹');
});

test('实际生产入口把只有 AI0 正文的新聊天留在待记录状态，不报身份尚未建立错误', async () => {
  for (const hostName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostName, { enabled: true, initializeWithoutSubtle: true, unstableAi0: true, withoutQqjIdentity: true, allowIdentityWrites: true });
    const bindings = [...result.backendRecords.values()].filter(record => record.data?.kind === 'qqj-chat-identity-binding');
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0, `${hostName} 的正常待记录状态不能记为启动故障`);
    assert.equal(bindings.length, 0, `${hostName} 新文件身份无需ready目录认领`);
    assert.ok(result.finalQqjMetadata?.chatId); assert.equal(result.chatSaveCalls, 1);
    assert.deepEqual(result.finalQqjMetadata.file, { characterLocator: 'char.png', hostChatId: 'host-chat' });
    assert.ok(result.ai0BodyReadCount > 0, `${hostName} 生产入口应实际读取未稳定 AI0 正文`);
  }
});

test('实际生产入口为新卡正常准备身份，未稳定 AI0 仍不误报记忆读取失败', async () => {
  for (const hostName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostName, { enabled: true, initializeWithoutSubtle: true, allowIdentityWrites: true, unstableAi0: true, withoutQqjIdentity: true });
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0, `${hostName} 后端完成既有身份准备后不应留下读取错误`);
    assert.equal(result.backendWriteCalls, 0, `${hostName} 正常新卡身份直接保存到文件`);
    assert.ok(result.chatSaveCalls > 0, `${hostName} 正常新卡流程应通过宿主聊天保存入口写入身份`);
    assert.equal([...result.backendRecords.values()].filter(record => record.data?.kind === 'qqj-chat-identity-binding').length, 0);
    assert.ok(result.finalQqjMetadata?.chatId, `${hostName} 已有宿主聊天后应按既有合同准备 QQJ 身份`);
    assert.ok(result.ai0BodyReadCount > 0, `${hostName} 生产扫描会读取正文但不把未稳定 AI0 封存`);
  }
});

for (const hostName of ['SillyTavern', 'Luker']) {
  for (const [caseName, savedText, liveText] of [
    ['空开场', null, null],
    ['普通AI0', '相同开场白', '相同开场白'],
    ['宏开场', '你好，{{user}}。', '你好，测试用户。'],
  ]) test(`实际生产入口首次身份保留固定文件与页面正文：${hostName} ${caseName}`, async () => {
    const saved = savedText === null ? [] : [{ is_user: false, is_system: false, mes: savedText, extra: { otherPlugin: { message: '保留' } } }];
    const live = liveText === null ? [] : [{ is_user: false, is_system: false, mes: liveText, extra: { otherPlugin: { message: '保留' } } }];
    const result = await isolateBundle(hostName, { enabled: true, firstIdentityChat: { saved, live } });
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0);
    assert.equal(result.chatReadCalls, 2); assert.equal(result.chatSaveCalls, 1);
    assert.equal(result.backendWriteCalls, 0); assert.equal(result.saveMetadataCalls, 0);
    assert.deepEqual(result.hostFile.chat, saved, '首次编号保存保留文件原正文和其它插件字段');
    assert.deepEqual(result.hostChat, live, '编号投影保留宿主渲染后的页面消息');
    assert.deepEqual(result.hostFile.header.chat_metadata.otherPlugin, { header: '保留' });
    assert.match(result.finalQqjMetadata?.chatId ?? '', /^[0-9a-f-]{36}$/u);
    assert.deepEqual(result.finalQqjMetadata.file, { characterLocator: 'char.png', hostChatId: 'host-chat' });
    assert.deepEqual(result.hostFile.header.chat_metadata.qianqianjie, result.finalQqjMetadata);
    const snapshot = result.getPublicSnapshot();
    assert.equal(snapshot.identity.qqjChatId, result.finalQqjMetadata.chatId);
    assert.equal(snapshot.memory.floors.length, 0);
    assert.equal(result.fetchRequests.some(request => /generate|completion|openai/iu.test(request.url)), false);
    assert.equal(result.fetchRequests.some(request => request.url.includes('/chat-identity-bindings/')), false);
  });
}

test('实际生产入口串行新档事件在身份冲突恢复后自动摘要两楼', async () => {
  for (const hostName of ['SillyTavern', 'Luker']) {
    const opening = [{ is_user: false, is_system: false, mes: '初始开场' }];
    const result = await isolateBundle(hostName, { enabled: true, realtimeIdentityRecovery: true, firstIdentityChat: { saved: opening, live: opening } });
    const root = [...result.backendRecords.values()].find(record => record.data?.recordType === 'root').data;
    const checkpoint = [...result.backendRecords.values()].find(record => record.data?.id === root.headCheckpointId).data;
    assert.equal(result.realtimeSummaryCalls, 2);
    const run = [...result.backendRecords.values()].find(record => record.data?.id === checkpoint.runId).data;
    assert.equal(run.diagnostics.realtimeOriginV1.chatId, root.chatId);
    assert.equal(result.hostFile.chat[0].mes, '另一个开场');
    assert.equal(result.hostFile.chat.length, 5);
    assert.equal(checkpoint.producedRefs.floorMemories.length, 2);
  }
});

test('实际生产 bundle 原生与 Luker 启动均能捕获含其他插件临时字段的宿主元数据', async () => {
  for (const hostGlobalName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostGlobalName, {
      enabled: true, initializeWithoutSubtle: true, metadataWithUncloneableField: true,
      metadataProxy: hostGlobalName === 'Luker',
    });
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0, `${hostGlobalName} 的实际启动不能在 metadata snapshot 中 DataCloneError`);
    assert.ok(result.backendCalls > 0, `${hostGlobalName} 的生产启动必须越过 session 捕获进入真实身份协调流程`);
  }
});

test('生产入口行为接线：V3 memory 区分分析与摘要 API，session/lifecycle 与 recall 保持装配', async () => {
  const unloadCallbacks = [];
  const context = createContext({ console, setTimeout, clearTimeout, addEventListener: (name, callback) => { if (name === 'beforeunload') unloadCallbacks.push(callback); } });
  const toastCalls = [];
  let openMemoryCalls = 0;
  let confirmationCalls = 0;
  context.toastr = { warning: (...args) => { toastCalls.push(args); } };
  const entrySource = await readFile(resolve(root, 'index.js'), 'utf8');
  const utilityTask = async () => ({ jsonData: 'utility' });
  const peopleUtilityTask = async () => ({ jsonData: 'people-utility' });
  const taskRouters = [];
  const analysisTask = async () => ({ jsonData: 'analysis' });
  const recallTask = async () => ({ jsonData: 'recall' });
  const qianyuTask = async () => ({ message: { role: 'assistant', content: '千语' } });

  let vectorOptions, vectorClientOptions, vectorAutoOptions;
  const vectorRuntime = { getState: () => ({ status: 'idle' }), query: async value => value, abortAll() {}, subscribe: () => () => {} };
  const vectorApi = { embed: async () => [], abortAll() {} };
  let apiToolsOptions;
  let v3MemoryOptions;
  let v3MemoryRuntime;
  let v3RecallOptions;
  let v3RecallRuntime;
  let identityOptions;
  let hostChatListOptions;
  let sessionOptions;
  let lifecycleOptions;
  let peopleWorkspaceOptions;
  let peopleStoreOptions, placeStoreOptions, echoStoreOptions;
  const echoStore = { invalidate() {} };
  let placeReadError = null, peopleReadError = null;
  const placeStore = { read: async () => { if (placeReadError) throw placeReadError; return { data: null, revision: 0 }; }, put() {}, invalidate() {} };
  let publicMemoryBridgeOptions;
  let publicQianshiBridgeOptions;
  let autoHideOptions;
  let memoryManagementOptions, memoryMigrationOptions, memoryMigrationRuntime;
  let chatMemoryManagement;
  let storageManagementOptions;
  let storageManagement;
  let storageBusy = false, storageBlocksStudio = false;
  let identityPreparing = false, foundationInspecting = false, memoryWriting = false;
  const nativeGcProgressStore = {};
  let memoryTransferOptions, memoryTransferRuntime, transferActive = false;
  let inlineRendererOptions;
  let hostAdapterOptions;
  const inlineEnabled = [];
  const backgroundStarts = [];
  const runtimeEnables = [];
  const recallInvalidations = [];
  let bootstrapOptions, qianyuOptions;
  const qianyuRuntime = { invalidate() {} };
  let mapCatalogOptions;
  const mapCatalogStarts = [], mapSanitizerCalls = [], genericMapAssets = {}, cityMapAssets = {};
  let compactOptions;
  let pluginActivitySources;
  const compactStub = {};
  let foundationOptions;
  let coreCacheOptions;
  let coreCacheFactoryCalls = 0;
  let vectorCacheOptions, vectorCacheFactoryCalls = 0;
  const vectorCache = {};
  let historicalRebuildOptions;
  const foundationStoreOptions = [];
  let branchInitializerOptions;
  let v3MemoryBindOptions;
  const sessionState = { status: 'preparing' };
  let sessionIdentityError = null;
  const anchorCalls = [];
  const persistAnchors = async options => { anchorCalls.push(options); return { status: 'persisted' }; };
  const productionEventHandlers = new Map();
  const productionEventSource = {
    once(name, handler) { this.on(name, (...args) => { productionEventHandlers.delete(name); handler(...args); }); },
    on(name, handler) { const handlers = productionEventHandlers.get(name) ?? new Set(); handlers.add(handler); productionEventHandlers.set(name, handlers); },
    removeListener(name, handler) { productionEventHandlers.get(name)?.delete(handler); },
  };
  const productionEventTypes = { MESSAGE_RECEIVED:'calendar-received', APP_READY: 'app-ready', CHAT_CHANGED: 'chat', GENERATION_STARTED: 'generation-started', MESSAGE_SENT: 'sent', GENERATION_STOPPED: 'generation-stopped', GENERATION_ENDED: 'generation-ended', GROUP_WRAPPER_FINISHED: 'group-wrapper-finished' };
  const hostUuid = '123e4567-e89b-42d3-a456-426614174000';
  let hostUuidCalls = 0;
  const uuidv4 = () => { hostUuidCalls += 1; return hostUuid; };
  const productionListHostChats = async () => ['host-chat'];
  const modules = new Map();
  const define = (specifier, exports) => {
    const module = new SyntheticModule(Object.keys(exports), function initialize() {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context, identifier: `mock:${specifier}` });
    modules.set(specifier, module);
    return module;
  };
  define('/scripts/personas.js', { user_avatar: 'me.png', getUserAvatar: name => '/User Avatars/' + name });
  const hostDownload = async () => assert.fail('接线时不应发起文件下载');
  define('/scripts/utils.js', { download: hostDownload });
  define('/scripts/user.js', { getCurrentUserHandle: () => 'isolated-test-user' });
  const hostLocalForage = { INDEXEDDB: 'INDEXEDDB', createInstance: () => ({ async ready() {}, async getItem() { return null; }, async setItem() {}, async removeItem() {}, async keys() { return []; } }) };
  const hostShowdown = {}, hostDOMPurify = { sanitize: (svg, options) => { mapSanitizerCalls.push({ svg, options }); return 'clean-svg'; } };
  define('/lib.js', { showdown: hostShowdown, DOMPurify: hostDOMPurify, localforage: hostLocalForage });
  const assistantMarkdown = () => null;
  define('./src/ui/qianyu-markdown.js', { createQianyuMarkdownRenderer: dependencies => {
    assert.equal(dependencies.showdown, hostShowdown);
    assert.equal(dependencies.DOMPurify, hostDOMPurify);
    return assistantMarkdown;
  } });
  define('./src/qianchuang-map-assets.js', { QIANCHUANG_MAP_ASSETS: genericMapAssets });
  define('./src/ui/qianchuang-city-maps.js', { CITY_MAPS: cityMapAssets });
  define('./src/qianchuang-map-catalog.js', { startQianchuangMapCatalog: options => { mapCatalogOptions = options; mapCatalogStarts.push(options); return new Promise(() => {}); } });
  define('/scripts/power-user.js', { power_user: { persona_description: '' } });
  const peerExtensionSettings = { disabledExtensions: [], 'schedule-planner': {} };
  const peerExtensionNames = ['third-party/ST-SevenDaysCal'];
  define('/scripts/extensions.js', { extension_settings: peerExtensionSettings, extensionTypes: {}, extensionNames: peerExtensionNames });
  let liveGenerationState = false;
  const generationGetter = () => { if (liveGenerationState instanceof Error) throw liveGenerationState; return liveGenerationState; };
  const scriptModule = define('/script.js', { is_send_press: false, isGenerationInFlight: generationGetter, saveSettingsDebounced() {}, getRequestHeaders: () => ({}) });
  const groupModule = define('/scripts/group-chats.js', { is_group_generating: false });
  const nativeWorld = { entries: {} };
  const nativeWorldSettings = { charLore: [] };
  define('/scripts/world-info.js', { loadWorldInfo: async () => nativeWorld, selected_world_info: ['全局书'], world_info: nativeWorldSettings, world_info_case_sensitive: true, world_info_match_whole_words: true, world_names: ['全局书'] });
  define('./manifest.json', { version: '0.1.9-test', update_notice: 'docs/updates-0.8.0.md' });
  define('./src/plugin-updates.js', { createPluginUpdates });
  const backendSnapshot = { sinceClientCreatedRequestCounts: { get: 3, put: 1, delete: 0 }, latestRead: null, latestWrite: null, lastFailure: null };
  const backendClient = { getDiagnosticSnapshot: () => backendSnapshot };
  define('./src/tt-timing.js', {
    createTtTiming: () => assert.fail('非 TT 不应启用计时'),
    monotonic: () => assert.fail('非 TT 不应采集开档身份计时'),
  });
  define('./src/backend-client.js', { createBackendClient: () => backendClient });
  define('./src/v3/place-workspace.js', { createPlaceWorkspaceStore: options => { placeStoreOptions = options; return placeStore; } });
  define('./src/v3/thread-echo/workspace.js', { createEchoWorkspaceStore: options => { echoStoreOptions = options; return echoStore; } });
  define('./src/plugin-activity.js', { createPluginActivity: sources => { pluginActivitySources = sources; return ({ getState: () => ({ busy: false }), subscribe: () => () => {} }); } });
  define('./src/plugin-updates.js', { createPluginUpdates: () => ({}) });
  define('./src/avatar-generation.js', { createAvatarGenerator: () => ({}) });
  define('./src/avatar-image-store.js', { createAvatarImageStore: () => ({}) });
  let nativeTauri = false;
  define('./src/tauri-backend.js', { isTauriTavern: () => nativeTauri });
  define('./src/private-recall-diagnostics.js', { createPrivateRecallDiagnostics: () => ({ start: async () => false, dispose() {} }) });
  define('./src/bootstrap.js', { bootstrap: options => { bootstrapOptions = options; return { refresh() {}, setEnabled() {}, openMemory() { openMemoryCalls += 1; } }; } });
  let enableCalendarUpdates = false;
  const productionSettings = { generalPrompt: '旧通用附加残留', processingPrompt: '  破限接线\n', summaryPrompt: '摘要指导', csePrompt: 'CSE 指导', profilePrompt: '人物资料指导', storyClockReferenceTags: 'Ti,时标', storyCalendars: {} };
  define('./src/settings.js', { createSettingsStore: () => ({ migrateLegacyApiSettings() {}, isEnabled: () => enableCalendarUpdates, processingPrompt: () => productionSettings.processingPrompt, wrappers: () => ({ keepTags: 'content', extraTags: '' }), get: () => productionSettings, update: patch => Object.assign(productionSettings, patch) }) });
  define('./src/v3/calendar-rules.js', { normalizeStoryCalendar, readAxisCalendar });
  define('./src/v3/calendar-history.js', { captureCalendarYears,liveAxisCalendar,sameAxis,switchCalendar });
  define('./src/api-routing.js', {
    createApiResolver: () => ({}),
    createApiTools: options => { apiToolsOptions = options; return { abortAll() {} }; },
    createTaskRouter: options => { const router = { generateAnalysisTask: analysisTask, generateUtilityTask: taskRouters.length ? peopleUtilityTask : utilityTask, generateRecallTask: recallTask, generateQianyuTask: qianyuTask, abortAll() {} }; taskRouters.push({ options, router }); return router; },
  });
  define('./src/compact-api-client.js', { createCompactApiClient: options => { compactOptions = options; return compactStub; } });
  define('./src/chat-session.js', { createChatSession: options => {
    sessionOptions = options;
    return { prepare: () => options.identityCoordinator.prepare(), getActivityState: () => ({ busy: identityPreparing }), identity: () => { if (sessionIdentityError) throw sessionIdentityError; return { chatId: 'test' }; }, invalidate() {}, getState: () => sessionState };
  } });
  define('./src/chat-identity.js', { createChatIdentityCoordinator: options => { identityOptions = options; return { prepare: () => options.freshUuid() }; } });
  define('./src/host-context.js', { cloneHostJsonMetadata, readHostState, createHostChatList: options => { hostChatListOptions = options; return productionListHostChats; } });
  define('./src/chat-memory-management.js', { createChatMemoryManagement: options => { memoryManagementOptions = options; chatMemoryManagement = { getState: () => ({ status: 'idle' }), deleteCurrent() {} }; return chatMemoryManagement; } });
  define('./src/chat-memory-migration.js', { createChatMemoryMigration: options => { memoryMigrationOptions = options; memoryMigrationRuntime = { getState: () => ({ status: 'idle' }) }; return memoryMigrationRuntime; } });
  define('./src/memory-transfer.js', { createMemoryTransfer: options => { memoryTransferOptions = options; memoryTransferRuntime = { getState: () => ({ active: transferActive }), getActivityState: () => ({ busy: transferActive }) }; return memoryTransferRuntime; } });
  define('./src/storage-management.js', { createTauriTrashGcProgressStore: () => nativeGcProgressStore, createStorageManagement: options => { storageManagementOptions = options; storageManagement = { getState: () => ({ status: 'idle' }), getActivityState: () => ({ busy: storageBusy }), hasStudioBlockingActivity: () => storageBlocksStudio, scan() {}, cleanup() {}, setAutoEnabled() {}, subscribe() {}, dispose() {} }; return storageManagement; } });
  define('./src/plugin-lifecycle.js', {
    createPluginLifecycle: options => {
      lifecycleOptions = options;
      return {
        bind() {},
        async start() { if (failStartupLifecycleStart) { failStartupLifecycleStart = false; throw startupBindingError; } },
        async setEnabled(value) {
          runtimeEnables.push(`lifecycle:${value}`);
          if (value === true) {
            await options.session.prepare();
            void Promise.resolve(options.onPrepared?.({ result: { status: 'ready', identity: { chatId: 'test' } }, isCurrent: () => true, explicitEnable: true }))
              .catch(error => options.onDiagnostic?.(error, 'pluginEnable'));
          }
        },
      };
    },
  });
  define('./src/vector-api.js', { createVectorApiClient: options => { vectorClientOptions = options; return vectorApi; }, resolveVectorConfig: () => null });
  define('./src/v3/vector-index.js', { createVectorIndex: options => { vectorOptions = options; return vectorRuntime; } });
  let vectorWakeCount = 0;
  define('./src/v3/vector-auto-update.js', { createVectorAutoUpdater: options => { vectorAutoOptions = options; return { dispose() {}, refresh() { vectorWakeCount += 1; } }; } });
  define('./src/v3/recall-history.js', { createRecallHistory: options => ({ testOwner: options.account }) });
  define('./src/v3/recall-source.js', { readRecallSource: async options => options });
  define('./src/v3/vector-source-reader.js', { readVectorSource: async options => options });
  let scannedWorldInfoSources = null;
  define('./src/source-permission.js', { createSourcePermissionController: () => ({
    filterWorldInfoSources(sources) { return sources.filter(source => source.sourceName !== 'blocked-book'); },
    filterCandidates({candidates}) { return filterSourcesByPermission({candidates,settings:{sourceWorldInfoExcludedBooks:['blocked-book']}}); },
  }) });
  let worldInfoEntries=[{key:'allowed-book::7',source:'allowed-book',uid:'7',label:'灯塔',entryLabel:'灯塔',comment:'灯塔',primaryKeys:['灯塔'],secondaryKeys:[],content:'世界书原文',constant:true}];
  define('./src/world-info-scanner.js', { createWorldInfoSourceCandidates, scanWorldInfo: async (_context, options) => {
    scannedWorldInfoSources = options.filterBookNames(['blocked-book', 'allowed-book']);
    return {entries:worldInfoEntries};
  } });
  const productionHostContext = { eventSource: productionEventSource, eventTypes: productionEventTypes, uuidv4, getRequestHeaders: () => ({ 'X-CSRF-Token': 'token' }), groupId: null, characterId: 0, characters: [{ avatar: 'char.png', name: '角色' }] };
  define('./src/place-worldbook-material.js',{captureQianchuangCharacterSources});
  define('./src/v3/host-adapter.js', {
    captureTargetChatCoordinates: (_snapshot, identity) => ({ hostChatId: identity.hostChatId, characterLocator: identity.characterLocator, characterName: '角色', avatarUrl: 'char.png', requestHeaders: {} }),
    createHostAdapter: options => {
      hostAdapterOptions = options;
      const adapter = createHostAdapter({ ...options, globalRef: { Luker: { getContext: () => productionHostContext } } });
      return { ...adapter, getWorldInfoBindings: () => ({}) };
    },
  });
  define('./src/v3/foundation-store.js', { createFoundationStore: options => { foundationStoreOptions.push(options); return {}; } });
  define('./src/v3/historical-rebuild-task.js', { runHistoricalRebuildTask: async options => { historicalRebuildOptions = options; return { status: 'complete' }; } });
  define('./src/v3/historical-rebuild-sources.js', { captureHistoricalRebuildSources: async () => ({}) });
  let coreStats = { available: false };
  const coreRecordCache = { getStats: () => coreStats };
  define('./src/v3/indexeddb-core-cache.js', { createIndexedDbCoreRecordCache: options => { coreCacheFactoryCalls += 1; coreCacheOptions = options; return coreRecordCache; } });
  define('./src/v3/indexeddb-vector-cache.js', { createIndexedDbVectorCache: options => { vectorCacheFactoryCalls += 1; vectorCacheOptions = options; return vectorCache; } });
  const productionReachable = { baseline: { userPersona: { entityId: 'user-id', name: '用户' } }, entities: [
    { id: 'awake-id', entityType: 'person', displayName: '在场人物' }, { id: 'sleep-id', entityType: 'person', displayName: '休眠人物' },
  ] };
  define('./src/v3/foundation-runtime.js', { createFoundationRuntime: options => { foundationOptions = options; return { getReachable: () => productionReachable, hasStudioBlockingActivity: () => foundationInspecting }; } });
  define('./src/v3/place-foundation.js', { filterPlaceFoundationSources, placeWorkspaceDependency });
  define('./src/v3/entity-identity.js', {
    normalizeIdentityProjection,
    resolveIdentityEntityId: (entityId, projection = {}) => projection.identityRedirectsByEntityId?.[entityId] ?? entityId,
    isIdentityDeleted: (entityId, projection = {}) => (projection.deletedEntityIds ?? []).includes(entityId),
  });
  const branchInitializer = async () => ({ status: 'inherited' });
  define('./src/tt-checkpoint.js', { createCheckpointWorker: () => assert.fail('非 TT 不绑定检查点监听') });
  define('./src/solo-target.js', { connectSoloPreference: () => undefined, inheritChat: () => false, isSoloChat: () => false, selectedChat: () => null });
  define('./src/v3/chat-branch-inheritance.js', { projectSavedBranchMetadata: () => {}, createChatBranchInitializer: options => { branchInitializerOptions = options; return branchInitializer; }, copyLatestPeople: async () => null });
  let timeOptions, timeBindOptions, currentStoryContextReads = 0;
  let failStartupLifecycleStart = true;
  const startupBindingError = new TypeError('PRIVATE source startup binding detail');
  const qianshiRecallInputs = [];
  const timeBatches = [];
  let peopleWorkspaceListener = null;
  let calendarInvalidations = 0, calendarRefreshes = 0;
  const timeRuntime = { runBatch: receipt => { timeBatches.push(receipt); }, getState: () => ({}), getActivityState: () => ({ active: false }), invalidate() { calendarInvalidations += 1; }, async refreshStatus() { calendarRefreshes += 1; }, completeStoredUpdate() { timeOptions.onInvalidate?.(); }, recallProjection: async () => null, getQianshiTimeEdits: ids => ids.map(matterId => ({ matterId, time: '5月8日' })), currentStoryContext: async () => { currentStoryContextReads += 1; return { currentTime: { raw: '5月3日' } }; }, stop: async () => {}, bind(options) { timeBindOptions = options; } };
  define('./src/v3/time-runtime.js', { createTimeStore: () => ({}), createTimeRuntime: options => { timeOptions = options; return timeRuntime; } });
  const memoryStartOptions = [];
  let failMemoryStart = false;
  define('./src/v3/qianyu/runtime.js', { createQianyuRuntime: options => { qianyuOptions = options; return qianyuRuntime; } });
  define('./src/v3/memory-runtime.js', { createV3MemoryRuntime: options => { v3MemoryOptions = options; v3MemoryRuntime = { bind(bindOptions) { v3MemoryBindOptions = bindOptions; }, async start(startOptions) { memoryStartOptions.push(startOptions); backgroundStarts.push('memory'); if (failMemoryStart) throw new TypeError('PRIVATE late memory failure'); }, async setEnabled(value) { runtimeEnables.push(`memory:${value}`); }, async confirmConsecutiveAssistants() { confirmationCalls += 1; }, getState: () => ({}), hasForegroundStorageActivity: () => memoryWriting, getActivityState: () => ({ memoryWorkBusy: false, activeExtraction: false, activeCse: false, qianshiHistoryActive: false }), getQianshiDeletions: scope => scope, getQianshiRecall: input => { qianshiRecallInputs.push(input); return { text: '' }; }, shouldBlockMainGeneration: () => false, allowsRealtimeTailFromEmpty: () => false }; return v3MemoryRuntime; } });
  define('./src/v3/preparation-diagnostic.js', { preparationFailureDiagnostic: error => ({ prepareStep: null, name: error?.name ?? null, code: error?.code ?? null, detail: null, location: null }) });
  define('./src/v3/message-floor-anchor.js', { persistMessageFloorAnchors: persistAnchors, persistTargetChatIdentity: async () => ({ status: 'persisted' }), readTargetChatFile: async () => ({ header: { chat_metadata: {} }, chat: [] }) });
  define('./src/v3/recall-runtime.js', { createV3RecallRuntime: options => { v3RecallOptions = options; v3RecallRuntime = { bind() {}, async setEnabled(value) { runtimeEnables.push(`recall:${value}`); }, async intercept() {}, invalidate(reason) { recallInvalidations.push(reason); }, getState: () => ({}), getPromptSnapshot: () => null }; return v3RecallRuntime; } });
  define('./src/v3/auto-hide.js', { createAutoHideController: options => { autoHideOptions = options; return { applySettings() {}, stop() {}, dispose() {} }; } });
  define('./src/ui/inline-renderer.js', { createInlineRenderer: options => { inlineRendererOptions = options; return { setEnabled(value) { inlineEnabled.push(value); }, destroy() {} }; } });
  let peopleWorkspaceState = { status: 'ready', chatId: 'test',
    profilesByEntityId: { 'awake-id': { name: '在场人物', birthday: '1月1日', aliases: '人工称呼', manualFields: ['aliases'] }, 'sleep-id': { name: '休眠人物', birthday: '2月2日' }, 'old-id': { name: '旧身份', birthday: '3月3日' }, 'deleted-id': { name: '已删除', birthday: '4月4日' } },
    identityRedirectsByEntityId: { 'old-id': 'awake-id' }, deletedEntityIds: ['deleted-id'], revision: 1, people: [{ entityId: 'awake-id' }] };
  const peopleWorkspaceRuntime = { async refresh(options) { backgroundStarts.push(['people', options]); }, async setEnabled(value) { runtimeEnables.push(`people:${value}`); }, invalidate() {}, getState: () => peopleWorkspaceState, getIdentityProjection: () => normalizeIdentityProjection(peopleWorkspaceState),
    subscribe(listener) { peopleWorkspaceListener = listener; return () => { peopleWorkspaceListener = null; }; } };
  define('./src/v3/people-workspace.js', {
    createPeopleWorkspaceStore: options => { peopleStoreOptions = options; return { read: async () => { if (peopleReadError) throw peopleReadError; return { data: peopleWorkspaceState }; }, put() {} }; },
    createPeopleWorkspaceRuntime: options => { peopleWorkspaceOptions = options; return peopleWorkspaceRuntime; },
    projectAnnualPeople: (reachable, workspace) => {
      const projection = { identityRedirectsByEntityId: workspace.identityRedirectsByEntityId, deletedEntityIds: workspace.deletedEntityIds };
      const valid = new Set(reachable.entities.filter(entity => entity.entityType === 'person' && entity.specialRole !== 'user')
        .map(entity => projection.identityRedirectsByEntityId[entity.id] ?? entity.id)
        .filter(entityId => !projection.deletedEntityIds.includes(entityId)));
      const result = new Map();
      for (const [sourceId, profile] of Object.entries(workspace.profilesByEntityId)) {
        const entityId = projection.identityRedirectsByEntityId[sourceId] ?? sourceId;
        if (!valid.has(entityId) || projection.deletedEntityIds.includes(entityId) || result.has(entityId) && sourceId !== entityId) continue;
        result.set(entityId, { entityId, displayName: profile.name, profile });
      }
      return [...result.values()];
    },
  });
  define('./src/v3/public-memory-bridge.js', { installPublicMemoryBridge: options => { publicMemoryBridgeOptions = options; return { bridge: {}, cleanup() {} }; } });
  define('./src/v3/rewrite-save-window.js', { createRewriteSaveWindow });
  define('./src/v3/studio-rewrite-blocker.js', { createTuiqiaoActivity: () => ({ probe: () => false }), readStudioRewriteBlocker: (_target, { otherActivity }) => otherActivity(_target.studioWaits) ? 'busy' : '' });
  define('./src/v3/studio-message.js', { timeStudioKnotsStep: (_chat, _operation, task) => task() });
  define('./src/v3/public-qianshi-bridge.js', { installPublicQianshiBridge: options => { publicQianshiBridgeOptions = options; return { bridge: {}, cleanup() {} }; } });
  define('./src/story-clock.js', { createMyKnotsStoryClockController: () => ({ refresh: () => ({ status: 'closed' }), getState: () => ({ status: 'closed' }), clear() {} }), createStoryClockStatusProjection: ({ controller, labelFor }) => options => ({ ...controller.refresh(options), label: labelFor(controller.getState()) }), extensionStoryClockState: () => ({ active: false, custom: false }) });

  const entry = new SourceTextModule(entrySource, { context, identifier: pathToFileURL(resolve(root, 'index.js')).href });
  await entry.link(specifier => {
    const dependency = modules.get(specifier);
    assert.ok(dependency, `未声明的生产入口依赖：${specifier}`);
    return dependency;
  });
  await entry.evaluate();
  assert.equal(mapCatalogStarts.length, 0, '插件初始关闭时不启动外链目录');
  assert.equal(bootstrapOptions.pluginDiagnosticProvider(), null, 'APP_READY前不可先启动身份准备');
  assert.equal(failStartupLifecycleStart, true);
  assert.equal(productionEventHandlers.get('app-ready')?.size, 1);
  for (const handler of productionEventHandlers.get('app-ready')) assert.equal(handler(), undefined, '宿主就绪派发不等待QQJ工作Promise');
  await new Promise(resolvePromise => setImmediate(resolvePromise));

  const startupDiagnostic = nativeJson(bootstrapOptions.pluginDiagnosticProvider());
  assert.equal(startupDiagnostic.phase, 'startup');
  assert.equal(startupDiagnostic.failure.name, 'TypeError');
  assert.doesNotMatch(JSON.stringify(startupDiagnostic), /PRIVATE source startup binding detail/u, '真实 index startup provider 只给安全诊断字段');

  const vectorSourceOptions = await vectorOptions.sourceProvider({ targetIdentity: { hostChatId: 'host-chat', chatId: 'test', characterLocator: 'char.png', personaLocator: 'me.png' } });
  assert.equal(typeof vectorSourceOptions.getReachable, 'function');
  assert.equal(vectorSourceOptions.getReachable(), productionReachable);
  assert.equal(bootstrapOptions.memoryTransfer, memoryTransferRuntime);
  assert.equal(bootstrapOptions.renderAssistantMarkdown, assistantMarkdown);
  assert.notEqual(bootstrapOptions.renderUpdateMarkdown, assistantMarkdown);
  assert.equal(bootstrapOptions.hostDownload, hostDownload, 'ST/TT宿主保存工具透传给导出界面');
  assert.ok(pluginActivitySources.includes(memoryTransferRuntime), '导入导出使用现有活动状态显示');
  assert.equal(memoryTransferOptions.client, backendClient);
  assert.equal(memoryTransferOptions.pluginVersion, '0.1.9-test');
  assert.equal(memoryTransferOptions.captureCalendar('test'), null);
  const settledReads = [];
  const settleSession = memoryTransferOptions.session;
  const previousPrepare = settleSession.prepare, previousMemoryRefresh = v3MemoryRuntime.refreshStatus;
  const previousPeopleRefresh = peopleWorkspaceRuntime.refresh, previousTimeRefresh = timeRuntime.refreshStatus;
  try {
    settleSession.prepare = async options => { assert.equal(options.entryPoint, 'memoryTransfer'); settledReads.push('session'); return { status: 'ready' }; };
    v3MemoryRuntime.refreshStatus = async () => { settledReads.push('memory'); };
    peopleWorkspaceRuntime.refresh = async options => { assert.equal(options.refreshMemory, false); settledReads.push('people'); };
    timeRuntime.refreshStatus = async options => { assert.equal(options.force, true); settledReads.push('time'); };
    await memoryTransferOptions.onSettled({ streaming: true });
    assert.deepEqual(settledReads, ['session'], '分卷导入导出结束只准备身份，不立刻重读整份记忆与时间图');
    settledReads.length = 0;
    await memoryTransferOptions.onSettled();
    assert.deepEqual(settledReads, ['session', 'memory', 'people', 'time'], '普通旧包保留原有结束刷新流程');
  } finally {
    settleSession.prepare = previousPrepare;
    if (previousMemoryRefresh === undefined) delete v3MemoryRuntime.refreshStatus; else v3MemoryRuntime.refreshStatus = previousMemoryRefresh;
    peopleWorkspaceRuntime.refresh = previousPeopleRefresh; timeRuntime.refreshStatus = previousTimeRefresh;
  }
  assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  transferActive = true;
  assert.equal(v3MemoryOptions.isMainGenerationActive(), true, '导入导出期间阻止新的记忆任务');
  assert.equal(peopleWorkspaceOptions.isMainGenerationActive(), true);
  assert.equal(vectorAutoOptions.isMainGenerationActive(), true);
  assert.equal(memoryManagementOptions.isMainGenerationActive(), true);
  assert.equal(storageManagementOptions.isBusy(), true, '导入导出期间不清理存储');
  await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 4, prefix: '启航' } }), /当前记忆任务完成/);
  transferActive = false;
  assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  assert.equal(memoryManagementOptions.vectorRuntime, vectorRuntime);
  assert.equal(memoryManagementOptions.memoryMigration, memoryMigrationRuntime);
  assert.equal(typeof memoryMigrationOptions.captureStoryCalendar, 'function');
  assert.equal(typeof memoryMigrationOptions.persistStoryCalendar, 'function');
  assert.equal(coreCacheOptions.localForage, hostLocalForage);
  assert.equal(coreCacheFactoryCalls, 1, '旧设置缺少新字段时仍沿默认开启路径创建单个cache实例');
  assert.equal(coreCacheOptions.accountHandleProvider(), 'isolated-test-user');
  assert.equal(vectorCacheOptions.localForage, hostLocalForage);
  assert.equal(vectorCacheOptions.accountHandleProvider(), 'isolated-test-user');
  assert.equal(v3RecallOptions.recallHistory.testOwner(), 'isolated-test-user');
  assert.equal(typeof v3MemoryOptions.rewriteActivity.probe, 'function');
  assert.equal(vectorCacheFactoryCalls, 1);
  assert.equal(vectorOptions.vectorCache, vectorCache);
  assert.equal(branchInitializerOptions.coreRecordCacheProvider(), coreRecordCache, '分支延迟取得正常读取使用的同一核心缓存');
  assert.equal(foundationStoreOptions[0].coreRecordCache, coreRecordCache);
  assert.equal(foundationStoreOptions[1].coreRecordCache, coreRecordCache, '生产向量读取复用同一派生缓存实例');
  assert.deepEqual(vectorClientOptions.headers(), { 'X-CSRF-Token': 'token' }, '向量客户端从当前宿主上下文读取 CSRF 头');
  assert.equal(vectorOptions.api, vectorApi);
  assert.equal(typeof vectorOptions.identityProvider, 'function');
  assert.equal(typeof vectorOptions.sourceProvider, 'function');
  assert.equal(vectorAutoOptions.vectorRuntime, vectorRuntime);
  scriptModule.setExport('is_send_press', true);
  for (const eventName of ['generation-stopped', 'generation-ended', 'group-wrapper-finished']) {
    assert.equal(productionEventHandlers.get(eventName)?.size, 1, `${eventName} 唤醒接线必须注册一次`);
    for (const handler of productionEventHandlers.get(eventName)) handler();
  }
  assert.equal(vectorWakeCount, 0, '终止事件同步回调仍不抢在宿主释放生成门控前唤醒');
  scriptModule.setExport('is_send_press', false);
  await new Promise(resolvePromise => setTimeout(resolvePromise, 0));
  assert.equal(vectorWakeCount, 1, '相邻停止、结束和群生成结束事件合并为一次稳定来源检查');
  for (const handler of productionEventHandlers.get('generation-stopped')) handler();
  for (const callback of unloadCallbacks) callback();
  await new Promise(resolvePromise => setTimeout(resolvePromise, 0));
  assert.equal(vectorWakeCount, 1, '卸载清除待执行唤醒，避免页面关闭后触碰运行时');
  assert.equal(['generation-stopped', 'generation-ended', 'group-wrapper-finished']
    .reduce((count, eventName) => count + (productionEventHandlers.get(eventName)?.size ?? 0), 0), 0, '卸载解除向量唤醒事件监听');
  assert.equal(bootstrapOptions.vectorApi, vectorApi);
  assert.equal(bootstrapOptions.vectorIndex, vectorRuntime);
  assert.ok(lifecycleOptions.aborters.includes(vectorRuntime));
  assert.ok(lifecycleOptions.aborters.includes(vectorApi));
  assert.equal(await v3RecallOptions.semanticProvider('vector-input'), 'vector-input');
  assert.equal(placeStoreOptions.client, backendClient);
  assert.equal(echoStoreOptions.client, backendClient);
  assert.equal(v3MemoryOptions.placeWorkspaceStore, placeStore);
  const liveProjection = await v3RecallOptions.identityProjectionProvider({ chatId: 'test' });
  const storedProjection = await v3RecallOptions.identityProjectionProvider({ chatId: 'stored-chat' });
  assert.deepEqual(nativeJson(liveProjection), nativeJson(storedProjection));
  assert.deepEqual(nativeJson(liveProjection.manualAliasesByEntityId), { 'awake-id': ['人工称呼'] });
  placeReadError = new Error('place unavailable');
  await assert.rejects(v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }), /place unavailable/u);
  const optionalPlaces = await v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }, { allowUnavailablePlaces: true });
  assert.deepEqual(nativeJson(optionalPlaces.unavailableSources), ['places']);
  assert.deepEqual(nativeJson(optionalPlaces.manualAliasesByEntityId), { 'awake-id': ['人工称呼'] });
  assert.equal(Object.hasOwn(optionalPlaces, 'placeWorkspace'), false);
  peopleReadError = new Error('people unavailable');
  await assert.rejects(v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }, { allowUnavailablePlaces: true }), /people unavailable/u);
  const optionalPeople = await v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }, { includePlaces: false, allowUnavailable: true });
  assert.deepEqual(nativeJson(optionalPeople.unavailableSources), ['people'], 'CSE目录辅助失败沿现有allowUnavailable合同返回');
  peopleReadError = null; placeReadError = null;
  assert.equal(typeof publicMemoryBridgeOptions.beginRewriteSave, 'function');
  assert.notEqual(v3MemoryOptions.generateAnalysisTask, analysisTask);
  assert.deepEqual(await v3MemoryOptions.generateAnalysisTask({}), await analysisTask({}));
  assert.equal(timeOptions.generateTimeTask, recallTask);
  assert.equal(v3MemoryOptions.combineExtractorTask, undefined);
  assert.equal(v3MemoryOptions.onSummaryWorkSettled, undefined);
  v3MemoryRuntime.waitForCurrentSummary = async (floorId, options) => ({ floorId, signal: options.signal });
  const timeWaiting = new AbortController();
  const awaited = await timeOptions.waitForCurrentSummary('running-floor', { signal: timeWaiting.signal });
  assert.equal(awaited.floorId, 'running-floor');
  assert.equal(awaited.signal, timeWaiting.signal);
  assert.equal(Object.hasOwn(timeOptions, 'generateAnalysisTask'), false);
  assert.equal(timeOptions.sanitizerOptions, v3MemoryOptions.sanitizerOptions);
  assert.equal(timeOptions.storyClockReferenceTags(), 'Ti,时标');
  assert.equal(timeOptions.annualSettingsProvider().people.map(person => person.entityId).sort().join(','), 'awake-id,sleep-id', '年度来源保留不在当前人物展示候选中的有效资料，并应用合并/删除规则');
  assert.equal(typeof timeOptions.onInvalidate, 'function');
  timeOptions.onInvalidate('manualTimeEdited');
  timeOptions.onInvalidate('manualTimeDeleted');
  assert.deepEqual(recallInvalidations, ['timeManuallyEdited', 'timeManuallyEdited']);
  recallInvalidations.length = 0;
  timeRuntime.completeStoredUpdate();
  assert.deepEqual(recallInvalidations, [], '刻度正常落盘不得取消正在进行的召回');
  assert.ok(timeBindOptions.foundationRuntime);
  assert.equal(timeBindOptions.eventSource, productionEventSource);
  assert.equal(timeOptions.isEnabled(), false);
  assert.equal(Object.hasOwn(v3MemoryOptions, 'onMemoryBatchCommitted'), false, '时间从foundation生命周期读正文，不等摘要CSE完成回调');
  assert.equal(Object.hasOwn(v3MemoryOptions, 'onAutomaticSummaryCommitted'), false, '人物维护沿现有独立生命周期读取来源');
  assert.equal(timeBatches.length, 0);
  peopleWorkspaceListener({ ...peopleWorkspaceState });
  assert.equal(timeBatches.length, 0, '人物处理状态通知不重跑正文扫描与时间事项读取');
  const unchangedPeople = peopleWorkspaceState.people;
  peopleWorkspaceState = { ...peopleWorkspaceState, status: 'generating', people: unchangedPeople };
  peopleWorkspaceListener(peopleWorkspaceState);
  peopleWorkspaceState = { ...peopleWorkspaceState, status: 'ready', people: unchangedPeople };
  peopleWorkspaceListener(peopleWorkspaceState);
  assert.equal(timeBatches.length, 0, '同人物内容的忙碌/进度阶段结束不额外触发时间更新');
  peopleWorkspaceState = { ...peopleWorkspaceState, revision: 2,
    people: [{ entityId: 'awake-id', profile: { name: '在场人物', birthday: '2月2日' } }] };
  peopleWorkspaceListener(peopleWorkspaceState);
  assert.equal(timeBatches.length, 1, '人物资料/生日变化仍触发时间更新');
  assert.equal(timeBatches[0].chatId, 'test');
  assert.equal(timeBatches[0].annualOnly, true);
  timeBatches.length = 0;
  peopleWorkspaceState = { ...peopleWorkspaceState, revision: 3, identityRedirectsByEntityId: { 'former-id': 'awake-id' },
    people: [{ entityId: 'awake-id', profile: { name: '在场人物', birthday: '2月2日' } }] };
  peopleWorkspaceListener(peopleWorkspaceState);
  assert.equal(timeBatches.length, 1, '人物身份归并变化仍触发时间更新');
  timeBatches.length = 0;
  assert.equal(bootstrapOptions.calendarContextProvider().calendar, null);
  for (const code of ['CHAT_SESSION_DISABLED', 'CHAT_SESSION_NOT_READY', 'CHAT_SESSION_CONTEXT_INVALID', 'CHAT_SESSION_SUSPENDED']) {
    sessionIdentityError = new ChatSessionError('聊天身份暂不可用', code);
    assert.deepEqual(nativeJson(bootstrapOptions.calendarContextProvider()), { chatId: null, calendar: null }, `${code} 不得阻止设置页显示`);
    assert.equal(v3MemoryOptions.storyCalendarProvider(), null);
    assert.equal(timeOptions.storyCalendarProvider(), null);
    await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 4, prefix: '启航' } }), error => error.code === code);
    assert.deepEqual(nativeJson(productionSettings.storyCalendars), {}, '身份不可用时不得保存历法');
    assert.equal(calendarInvalidations, 0); assert.equal(calendarRefreshes, 0);
  }
  sessionIdentityError = null;
  await bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 4, prefix: '启航' } });
  assert.deepEqual(nativeJson(productionSettings.storyCalendars.test), { months: 4, prefix: '启航' });
  assert.equal(v3MemoryOptions.storyCalendarProvider().months, 4);
  productionSettings.storyCalendars.other = { months: 6, prefix: '远航' };
  assert.deepEqual(nativeJson(v3MemoryOptions.storyCalendarProvider('other')), { months: 6, prefix: '远航' }, '历史目标按其QQJ chatId读取已确认历法，不沿用当前可见聊天');
  assert.equal(v3MemoryOptions.storyCalendarProvider().months, 4, '无目标参数时仍沿用当前聊天历法');
  assert.equal(timeOptions.storyCalendarProvider().prefix, '启航');
  assert.equal(calendarInvalidations, 1); assert.equal(calendarRefreshes, 1);
  assert.equal(timeBatches.length, 0, '保存历法只刷新计算视图，不开启时间 API');
  await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'other', calendar: { months: 12, prefix: '' } }), /聊天已变化/u);
  await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 6, prefix: '' } }), /特殊年/u);
  const originalCalendar = productionSettings.storyCalendars.test;
  productionHostContext.chatId = 'host-calendar';
  productionHostContext.chatMetadata = { qianqianjie:{chatId:'test'}, 'sp-store':{data:{'almanac-user':{items:[]}}} };
  const builtinMonths = [31,29,31,30,31,30,31,31,30,31,30,31].map((days,i)=>({name:(i+1)+'月',days}));
  let axisReads = 0;
  context.STSevenDaysCal = { getAxisCalendar({expectedChatId}) {
    axisReads++;
    return { chatId:expectedChatId, source:'default', calendar:{months:builtinMonths}, anchor:{eraLabel:'星海',year:2,month:10,day:18} };
  } };
  assert.equal(bootstrapOptions.calendarContextProvider().calendar.months,4);
  assert.equal(axisReads,0,'未跟随也未打开选择时不访问接口');
  const defaultAxis = bootstrapOptions.calendarContextProvider({includeAxis:true}).axisCalendar;
  assert.equal(defaultAxis?.prefix,'星海');
  assert.equal(defaultAxis.axis[1].days,29);
  assert.equal(axisReads,1);
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:defaultAxis});
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[1].days,29);
  context.STSevenDaysCal = { getAxisCalendar(){throw new Error('unavailable');} };
  assert.equal(bootstrapOptions.calendarContextProvider({includeAxis:true}).axisCalendar,null);
  assert.equal(timeOptions.storyCalendarProvider().prefix,'星海','接口暂时不可用时保留已确认的月表');
  assert.equal(timeBatches.length,0);
  delete context.STSevenDaysCal;
  delete productionHostContext.chatId;
  productionSettings.storyCalendars.test = originalCalendar;
  const axisMonths = ['无月','虹月','微月','焰月','祭月','朔月','芒月'].map(name => ({ name, days: 50 }));
  productionHostContext.chatMetadata = { qianqianjie: { chatId:'test' }, 'sp-store':{ data:{ 'caldesc-user': { kind:'custom', title:'星夜纪', months:axisMonths } } } };
  const axisRule = bootstrapOptions.calendarContextProvider({ includeAxis:true }).axisCalendar;
  assert.equal(axisRule.months, 7);
  assert.equal(v3MemoryOptions.storyCalendarProvider().months, 4, '未选择跟随，原设置不受影响');
  await bootstrapOptions.onCalendarChange({ chatId:'test',calendar:axisRule });
  // 从构画默认历法编辑而来的表保留公历标记，手动改过的月份仍应继续跟随。
  Object.assign(productionHostContext.chatMetadata['sp-store'].data['caldesc-user'], { kind:'gregorian', id:'default-gregorian' });
  axisMonths[5].days = 51;
  assert.equal(timeOptions.storyCalendarProvider().axis[5].days, 51, '时间推演实时使用轴月长');
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[5].days, 51, '千事与召回跟随新月长');
  assert.equal(memoryTransferOptions.captureCalendar('test').axis[5].days, 51, '迁出取得有效历法');
  assert.equal(productionSettings.storyCalendars.test.axis[5].days,50, '只读不改保存的副本');
  assert.equal(timeBatches.length,0);
  productionHostContext.chatMetadata.qianqianjie.chatId = 'other';
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[5].days,50, '切聊后的数据不污染原聊天');
  assert.equal(v3MemoryOptions.storyCalendarProvider('other').months,6);
  productionHostContext.chatMetadata.qianqianjie.chatId='test';
  enableCalendarUpdates=true;
  const receiveYear=year=>{
    productionHostContext.chat=[{is_user:false,mes:'<!-- SDC-end | date='+year+'年无月1日 | weekday=未知 | time=11:30 -->'}];
    for(const handler of productionEventHandlers.get('calendar-received') ?? [])handler(0);
  };
  receiveYear(255);
  assert.equal(productionSettings.storyCalendars.test.activeYear,255);
  axisMonths[5].days=50;
  receiveYear(256);
  assert.equal(timeOptions.storyCalendarProvider().yearTables[0].axis[5].days,51);
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[5].days,50);
  assert.equal(memoryTransferOptions.captureCalendar('test').yearTables[0].year,255);
  const realRule={months:12,prefix:''};
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:realRule});
  assert.equal(timeOptions.storyCalendarProvider().months,12);
  const tickYear=year=>{
    productionHostContext.chat=[{is_user:false,mes:'<!-- QQJ-end | date='+year+'年1月1日 | weekday=未知 | time=11:00 -->'}];
    for (const handler of productionEventHandlers.get('calendar-received') ?? [])handler(0);
  };
  tickYear(2024);tickYear(2025);
  assert.equal(timeOptions.storyCalendarProvider().activeYear,2025);
  assert.equal(timeOptions.storyCalendarProvider().yearTables.at(-1).days[1],28);
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:{months:4,prefix:''}});
  tickYear(2026);
  assert.equal(timeOptions.storyCalendarProvider().yearTables.at(-1).days.length,4);
  productionHostContext.chat=[];
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:axisRule});
  assert.equal(timeOptions.storyCalendarProvider().yearTables[0].axis[5].days,51);
  assert.equal(timeBatches.length,0);
  enableCalendarUpdates=false;
  delete productionHostContext.chat;
  delete productionHostContext.chatMetadata;
  productionSettings.storyCalendars.test = originalCalendar;
  assert.equal(memoryManagementOptions.timeRuntime, timeRuntime);
  const ledgerEnabled = bootstrapOptions.isSevenDaysLedgerInjectionEnabled;
  const peer = peerExtensionSettings['schedule-planner'];
  assert.equal(ledgerEnabled(), false, '共享预设对象不代表开启刻度注入');
  peer.ledgerCaptureEnabled = true; assert.equal(ledgerEnabled(), false, '仅自动标注不冲突');
  peer.ledgerInject = true; assert.equal(ledgerEnabled(), true, '点击时读取当前实际注入设置');
  for (const setting of ['pluginEnabled', 'injectEnabled']) { peer[setting] = false; assert.equal(ledgerEnabled(), false); delete peer[setting]; }
  peerExtensionSettings.disabledExtensions.push(peerExtensionNames[0]); assert.equal(ledgerEnabled(), false);
  peerExtensionSettings.disabledExtensions.length = 0;
  const installed = peerExtensionNames.pop(); assert.equal(ledgerEnabled(), false, '无安装不能仅按设置对象判冲突'); peerExtensionNames.push(installed);
  peer.characterExcludeAvatars = ['char.png']; assert.equal(ledgerEnabled(), false, '当前单聊角色排除生效');
  productionHostContext.groupId = 'group'; assert.equal(ledgerEnabled(), true, '群聊不套单人排除');
  productionHostContext.groupId = null; productionHostContext.characters[0].avatar = ''; peer.characterExcludeAvatars.push(''); assert.equal(ledgerEnabled(), true, '空avatar不作为角色排除');
  productionHostContext.characters[0].avatar = 'char.png'; peer.characterExcludeAvatars = 'prefix-char.png-suffix'; assert.equal(ledgerEnabled(), true, '非数组排除池不作字符串子串匹配'); peer.characterExcludeAvatars = [];
  peer.ledgerInject = false; assert.equal(ledgerEnabled(), false);
  assert.equal(typeof v3RecallOptions.timeProjectionProvider, 'function');
  assert.notEqual(v3MemoryOptions.generateUtilityTask, utilityTask);
  assert.deepEqual(await v3MemoryOptions.generateUtilityTask({}), await utilityTask({}));
  assert.notEqual(v3MemoryOptions.generateAnalysisTask, v3MemoryOptions.generateUtilityTask);
  assert.equal(await hostAdapterOptions.worldInfoBindings.loadWorldInfo('全局书'), nativeWorld);
  assert.deepEqual(hostAdapterOptions.worldInfoBindings.getSelectedWorldInfo(), ['全局书']);
  assert.equal(hostAdapterOptions.worldInfoBindings.getWorldInfoSettings(), nativeWorldSettings);
  assert.deepEqual(hostAdapterOptions.worldInfoBindings.getWorldInfoNames(), ['全局书']);
  assert.equal(hostAdapterOptions.worldInfoBindings.getDefaultCaseSensitive(), true);
  assert.equal(hostAdapterOptions.worldInfoBindings.getDefaultMatchWholeWords(), true);
  assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  scriptModule.setExport('is_send_press', true); assert.equal(v3MemoryOptions.isMainGenerationActive(), true, '单聊生成状态必须读取宿主实时导出');
  scriptModule.setExport('is_send_press', false); groupModule.setExport('is_group_generating', true); assert.equal(v3MemoryOptions.isMainGenerationActive(), true, '群聊生成状态必须参与同一 OR 判断');
  groupModule.setExport('is_group_generating', false); assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  assert.equal(v3MemoryOptions.readMainGenerationState(), false);
  scriptModule.setExport('is_send_press', true);
  assert.equal(v3MemoryOptions.readMainGenerationState(), false, '完整空闲不能再OR旧sendpress');
  scriptModule.setExport('is_send_press', false); liveGenerationState = true;
  assert.equal(v3MemoryOptions.readMainGenerationState(), true, '宿主入口计数覆盖START之前的生成');
  liveGenerationState = false; groupModule.setExport('is_group_generating', true);
  assert.equal(v3MemoryOptions.readMainGenerationState(), true, '群聊wrapper仍参与busy事实');
  groupModule.setExport('is_group_generating', false); transferActive = true;
  assert.equal(v3MemoryOptions.readMainGenerationState(), true, '记忆转移busy仍保留');
  transferActive = false;
  for (const unknown of [null, undefined, 'false', 0, new Error('synthetic unavailable')]) {
    liveGenerationState = unknown;
    assert.equal(v3MemoryOptions.readMainGenerationState(), null, '宿主完整接口不可用时保持unknown');
  }
  scriptModule.setExport('isGenerationInFlight', undefined);
  assert.equal(v3MemoryOptions.readMainGenerationState(), null, '旧宿主无可选函数仍可装配');
  scriptModule.setExport('isGenerationInFlight', generationGetter); liveGenerationState = false;

  assert.equal(Object.hasOwn(v3MemoryOptions, 'customGuidance'), false, '退役通用附加不得继续接入运行时');
  assert.equal(v3MemoryOptions.extractorPromptGuidance(), '摘要指导');
  assert.equal(v3MemoryOptions.csePromptGuidance(), 'CSE 指导');
  assert.equal(v3MemoryOptions.processingPrompt(), '  破限接线\n');
  assert.equal(v3MemoryOptions.storyClockReferenceTags(), 'Ti,时标');
  assert.equal(typeof v3MemoryOptions.sanitizerOptions, 'function');
  assert.equal(Object.hasOwn(v3MemoryOptions.sanitizerOptions(), 'storyClockReferenceTags'), false);
  assert.equal(v3MemoryOptions.persistAnchors, persistAnchors, '生产入口必须把真实消息挂标能力注入 memory runtime');
  assert.equal(Object.hasOwn(foundationOptions, 'persistAnchors'), false, 'foundation runtime 不得吞掉挂标能力');
  assert.equal(foundationOptions.deferChatChangeRefreshUntilPrepared, true, '生产切聊刷新必须等待 lifecycle 完成身份准备后再由 memory.start 读取');
  assert.deepEqual(await v3MemoryOptions.persistAnchors({ probe: true }), { status: 'persisted' });
  assert.deepEqual(anchorCalls, [{ probe: true }], '注入的挂标函数必须可由 memory runtime 实际调用');
  assert.equal(v3MemoryBindOptions.eventSource, productionEventSource);
  assert.equal(v3MemoryBindOptions.eventTypes.MESSAGE_SENT, 'sent', '生产 memory runtime 必须接到真实 user 消息事件');
  assert.equal(Object.hasOwn(identityOptions, 'sanitizerOptions'), false);
  assert.equal(Object.hasOwn(identityOptions, 'migrateFork'), false);
  assert.equal(identityOptions.listHostChats, productionListHostChats, '生产入口必须注入真实宿主聊天列表读取器');
  assert.equal(identityOptions.initializeBranch, branchInitializer, '生产入口必须把同角色副本初始化器注入身份准备链');
  assert.equal(branchInitializerOptions.client, backendClient);
  assert.equal(typeof branchInitializerOptions.hostAdapter.snapshot, 'function');
  assert.equal(Object.hasOwn(branchInitializerOptions, 'sanitizerOptions'), false, '原生复制继承只读自有楼对应，不接正文清洗器');
  assert.deepEqual(hostChatListOptions.headers(), { 'X-CSRF-Token': 'token' });
  assert.equal(context.crypto, undefined, '入口接线回归必须在浏览器 crypto.randomUUID 不可用时验证');
  assert.equal(identityOptions.freshUuid, foundationOptions.newUuid);
  assert.equal(identityOptions.freshUuid, v3MemoryOptions.newUuid, '身份、地基、记忆及其 CSE 必须共用宿主 UUID provider');
  assert.equal(foundationOptions.newUuid(), hostUuid);
  assert.equal(v3MemoryOptions.newUuid(), hostUuid);
  assert.equal(hostUuidCalls, 2);
  assert.equal(Object.hasOwn(v3MemoryOptions, 'generatePrimaryTask'), false);
  assert.equal(typeof sessionOptions.contextProvider, 'function');
  assert.ok(sessionOptions.identityCoordinator);
  assert.ok(lifecycleOptions.session);
  assert.equal(lifecycleOptions.aborters.length, 7);
  assert.ok(lifecycleOptions.aborters.includes(qianyuRuntime));
  assert.equal(taskRouters.length, 2);
  assert.equal(taskRouters[0].options.resolver, taskRouters[1].options.resolver);
  assert.equal(taskRouters[0].options.compactClient, taskRouters[1].options.compactClient);
  assert.equal(taskRouters[0].options.isEnabled, taskRouters[1].options.isEnabled);
  assert.ok(lifecycleOptions.aborters.includes(taskRouters[1].router));
  assert.equal(lifecycleOptions.contextAborters.length, 5);
  assert.ok(lifecycleOptions.contextAborters.includes(qianyuRuntime));
  assert.ok(lifecycleOptions.contextAborters.includes(taskRouters[0].router));
  assert.equal(lifecycleOptions.contextAborters.includes(taskRouters[1].router), false);
  assert.equal(lifecycleOptions.contextAborters.includes(peopleWorkspaceRuntime), false);
  assert.ok(lifecycleOptions.aborters.includes(peopleWorkspaceRuntime));
  assert.equal(typeof lifecycleOptions.onPrepared, 'function', '生产入口必须把身份成功后的后台续接注入 lifecycle');
  assert.deepEqual(backgroundStarts, [], '插件初始关闭时不得绕过 lifecycle 单独启动 memory/people');
  await bootstrapOptions.onPluginEnabledChange(true);
  assert.equal(mapCatalogStarts.length, 0, '启用插件仍不请求地图目录');
  assert.equal(bootstrapOptions.sanitizeMapSvg('<svg/>'), 'clean-svg');
  assert.deepEqual(nativeJson(mapSanitizerCalls), [{ svg: '<svg/>', options: { USE_PROFILES: { svg: true, svgFilters: true } } }]);
  assert.equal(hostUuidCalls, 3, '关闭后打开插件的身份准备必须调用宿主 uuidv4 且不依赖浏览器 crypto.randomUUID');
  assert.equal(backgroundStarts[0], 'memory');
  assert.equal(memoryStartOptions[0].explicitEnable, true, '真实总开关路径必须把一次性初始化意图传到 memory.start');
  assert.equal(memoryStartOptions[0].targetIdentity.chatId, 'test', '首次启用必须沿准备时身份固定目标');
  assert.equal(backgroundStarts[1]?.[0], 'people');
  assert.equal(backgroundStarts[1]?.[1]?.refreshMemory, false, '人物 workspace 应复用刚完成的记忆快照');
  assert.equal(backgroundStarts.length, 2, '同一身份成功链只准备一次记忆和一次人物 workspace');
  await lifecycleOptions.onPrepared({ result: { status: 'ready', identity: { chatId: 'test' }, branchPrepared: true }, isCurrent: () => true, explicitEnable: false });
  assert.equal(memoryStartOptions.at(-1).reconcileFoundation, true, '198新分支成功才把正常登记意图传到memory.start');
  await lifecycleOptions.onPrepared({ result: { status: 'ready', identity: { chatId: 'test' } }, isCurrent: () => true, explicitEnable: false });
  assert.notEqual(memoryStartOptions.at(-1).reconcileFoundation, true, '普通准备保持只读');
  assert.deepEqual(runtimeEnables, ['lifecycle:true', 'recall:true'], '启用链不得在 lifecycle 回调后重复 setEnabled 读取 memory/people');
  assert.equal(peopleStoreOptions.client, backendClient);
  assert.equal(peopleWorkspaceOptions.generateUtilityTask, peopleUtilityTask);
  assert.equal(peopleWorkspaceOptions.profilePromptGuidance(), '人物资料指导');
  assert.equal(peopleWorkspaceOptions.processingPrompt(), '  破限接线\n');
  assert.equal(typeof peopleWorkspaceOptions.isMainGenerationActive, 'function', '首次人物整理需让过宿主主楼生成');
  assert.ok(peopleWorkspaceOptions.session); assert.ok(peopleWorkspaceOptions.foundationRuntime); assert.ok(peopleWorkspaceOptions.memoryRuntime);
  assert.equal(qianyuOptions.generateQianyuTask, qianyuTask);
  assert.equal(qianyuOptions.memoryRuntime, v3MemoryRuntime);
  assert.equal(qianyuOptions.timeRuntime, timeRuntime);
  assert.equal(qianyuOptions.recallRuntime, v3RecallRuntime);
  assert.equal(qianyuOptions.placeStore, placeStore);
  assert.equal(qianyuOptions.echoStore, echoStore);
  Object.assign(productionHostContext, {
    chatId: 'identity-fixture', chat: [], personaId: 'semantic-persona',
    chatMetadata: { qianqianjie: { schemaVersion: 2, chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } },
  });
  const actualIdentity = readHostState(sessionOptions.contextProvider());
  const targetIdentity = {
    hostChatId: actualIdentity.hostChatId, chatId: actualIdentity.chatId,
    characterLocator: actualIdentity.characterAvatar, personaLocator: actualIdentity.personaAvatar,
  };
  assert.equal(Object.hasOwn(productionHostContext, 'userAvatar'), false);
  assert.equal(targetIdentity.personaLocator, 'me.png');
  assert.equal(qianyuOptions.hostSnapshot().userIdentity.personaIdentifier, 'semantic-persona');
  assert.equal(readHostSnapshotState(qianyuOptions.hostSnapshot()).personaAvatar, 'me.png');
  assert.equal(readCurrentHost(qianyuOptions.hostSnapshot, targetIdentity).context, productionHostContext);
  const personasModule = modules.get('/scripts/personas.js');
  personasModule.setExport('user_avatar', 'another.png');
  assert.equal(readHostState(sessionOptions.contextProvider()).personaAvatar, 'another.png');
  assert.throws(() => readCurrentHost(qianyuOptions.hostSnapshot, targetIdentity), /宿主聊天身份已变化/);
  personasModule.setExport('user_avatar', 'me.png');
  delete productionHostContext.personaId;
  delete productionHostContext.chatId;
  delete productionHostContext.chat;
  delete productionHostContext.chatMetadata;

  assert.equal(bootstrapOptions.qianyuRuntime, qianyuRuntime);
  assert.equal(bootstrapOptions.peopleWorkspaceRuntime, peopleWorkspaceRuntime);
  assert.equal(bootstrapOptions.chatMemoryManagement, chatMemoryManagement);
  assert.equal(bootstrapOptions.storageManagement, storageManagement);
  assert.equal(storageManagementOptions.client, backendClient);
  assert.equal(storageManagementOptions.memoryRuntime, v3MemoryRuntime);
  assert.equal(storageManagementOptions.trashGcProgressStore, nativeGcProgressStore);
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), false);
  identityPreparing = true;
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), true);
  identityPreparing = false;
  foundationInspecting = true;
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), true);
  foundationInspecting = false;
  memoryWriting = true;
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), true);
  memoryWriting = false;
  storageBusy = true;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), '');
  vectorRuntime.getActivityState = vectorApi.getActivityState = () => ({ busy: true });
  vectorRuntime.isIncrementalOnly = () => false;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), 'busy');
  vectorRuntime.isIncrementalOnly = () => true;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), '', '仅增量向量入库和向量请求不占正文写入权');
  qianyuRuntime.hasStudioBlockingActivity = () => true;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), 'busy', '千语确认写入占用正文窗口');
  delete qianyuRuntime.hasStudioBlockingActivity;
  const timeWait = { budget: {} }, peopleWait = { budget: {} };
  const concurrentWaits = [];
  timeRuntime.getStudioRewriteWaits = () => [timeWait];
  peopleWorkspaceRuntime.getStudioRewriteWaits = () => [peopleWait];
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({ studioWaits: concurrentWaits }), '');
  assert.deepEqual(concurrentWaits, [timeWait, peopleWait]);
  peopleWorkspaceRuntime.getStudioRewriteWaits = () => null;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), 'busy', '不能证明人物整理正等回包时仍须拦截');
  delete peopleWorkspaceRuntime.getStudioRewriteWaits;
  delete timeRuntime.getStudioRewriteWaits;
  storageBlocksStudio = true;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), 'busy');
  delete vectorRuntime.getActivityState;
  delete vectorRuntime.isIncrementalOnly;
  delete vectorApi.getActivityState;
  storageBusy = false;
  storageBlocksStudio = false;
  assert.ok(storageManagementOptions.activitySources.includes(publicMemoryBridgeOptions.session));
  assert.deepEqual(bootstrapOptions.sessionStateProvider(), sessionState);
  const claimsBeforeUiWait = hostUuidCalls;
  assert.equal(await bootstrapOptions.prepareSession(), hostUuid);
  assert.equal(hostUuidCalls, claimsBeforeUiWait + 1, '人物页等待入口必须调用现有 session.prepare');
  assert.deepEqual(nativeJson(bootstrapOptions.backendDiagnosticProvider()), { ...backendSnapshot, coreCache: { available: false, enabled: true } });
  coreStats = { available: false, firstFailure: { phase: 'record-read', code: 'IDB_CACHE_TIMEOUT', name: 'Error', elapsedMs: 900, deadlineLatenessMs: 12, lateResult: 'pending', lateElapsedMs: null, lateAt: null, at: 123 } };
  assert.deepEqual(nativeJson(bootstrapOptions.backendDiagnosticProvider()).coreCache, { ...coreStats, enabled: true }, '复制诊断区分cache实例启用与当前不可用状态，并保留安全failure字段');
  assert.equal(bootstrapOptions.pluginVersion, '0.1.9-test');
  assert.equal(bootstrapOptions.enableFab, true);
  assert.equal(typeof bootstrapOptions.subscribeDialogContextChange, 'function');
  assert.ok(pluginActivitySources.includes(compactStub), '实际compact客户端沿统一活动源供悬浮球使用');
  assert.ok(publicMemoryBridgeOptions.session);
  assert.ok(publicMemoryBridgeOptions.store);
  assert.ok(publicMemoryBridgeOptions.hostAdapter);
  assert.equal(publicMemoryBridgeOptions.foundationRuntime, v3MemoryOptions.foundationRuntime, '公共记忆桥必须复用生产地基 runtime');
  assert.equal(publicMemoryBridgeOptions.memoryRuntime, v3MemoryRuntime, '结构化快照必须复用生产 memory runtime');
  assert.equal(publicMemoryBridgeOptions.peopleRuntime, peopleWorkspaceRuntime, '结构化快照必须复用生产 people runtime');
  assert.equal(publicMemoryBridgeOptions.recallRuntime, v3RecallRuntime, '轻量 prompt 快照必须接入生产 recall runtime');
  assert.equal(publicQianshiBridgeOptions.memoryRuntime, v3MemoryRuntime, '千事公共桥必须复用生产 memory runtime');
  assert.equal(typeof publicMemoryBridgeOptions.isEnabled, 'function');
  assert.equal(typeof publicMemoryBridgeOptions.sanitizerOptions, 'function');
  const worldInfo = await publicMemoryBridgeOptions.readWorldInfoProvider();
  assert.deepEqual(scannedWorldInfoSources, ['allowed-book'], '生产入口将整本排除权限映射到 scanner 的书名过滤契约');
  assert.deepEqual(worldInfo.worldbook.map(entry => [entry.uid, entry.content]), [['allowed-book::7', '世界书原文']]);
  worldInfoEntries.push({...worldInfoEntries[0],key:'allowed-book::8',uid:'8',hostEnabled:false});
  assert.equal(typeof bootstrapOptions.qianchuangWorldInfoProvider,'function');
  assert.equal(typeof v3MemoryOptions.placeWorldInfoProvider, 'function');
  const windowBook=await bootstrapOptions.qianchuangWorldInfoProvider({chatId:'test'});
  assert.deepEqual(nativeJson(await v3MemoryOptions.placeWorldInfoProvider({ chatId: 'test' })), nativeJson(windowBook), '普通摘要与地点入口共享获准世界书provider');
  productionHostContext.characters[0].data={description:'星舰地理设定',scenario:'边境基地',system_prompt:'角色指令不入材料'};
  const organizedMaterials=await v3MemoryOptions.placeWorldInfoProvider({chatId:'test',organize:true});
  assert.deepEqual(organizedMaterials.characterCardSources.map(row=>[row.kind,row.field,row.content]),[['characterCard','description','星舰地理设定'],['characterCard','scenario','边境基地']]);
  assert.equal(organizedMaterials.candidates.length,1,'整理仍过滤disabled和排除书');assert.equal(Object.hasOwn(windowBook,'characterCardSources'),false,'普通摘要不附整理角色全文');
  const invalidationsBeforeAuto = recallInvalidations.length;
  v3MemoryOptions.onPlaceChanged('test', { automatic: true });
  assert.equal(recallInvalidations.length, invalidationsBeforeAuto, '自动地点补充不清当轮召回槽');
  v3MemoryOptions.onPlaceChanged('test');
  assert.equal(recallInvalidations.at(-1), 'placeEdited');
  assert.equal(windowBook.chatId,'test');assert.equal(windowBook.candidates.length,1);assert.equal(windowBook.candidates[0].uid,'7','complete扫描的disabled条目仍须后过滤');
  assert.deepEqual(scannedWorldInfoSources,['allowed-book']);
  await assert.rejects(bootstrapOptions.qianchuangWorldInfoProvider({chatId:'different-chat'}),{code:'CHAT_SESSION_STALE'});

  assert.ok(v3RecallOptions.store);
  assert.ok(v3RecallOptions.hostAdapter);
  productionSettings.recallTokenLimit = 12000;
  assert.equal(v3RecallOptions.recallTokenLimit(), 12000, '生产入口读取已保存召回上限');
  productionSettings.recallTokenLimit = 800;
  assert.equal(v3RecallOptions.recallTokenLimit(), 800, '后续新计算可读取修改值');
  assert.equal(v3RecallOptions.manualMemorySnapshot(), productionReachable, '人工修订复用读取已载入图，不增加来源或模型请求');
  assert.equal(v3RecallOptions.generateUtilityTask, recallTask);
  const qianshiSchedules = { 'matter-1': { time: '5月8日' } };
  assert.deepEqual(await v3RecallOptions.qianshiProgressProvider({ status: 'ready', timeProjection: { qianshiSchedules } }), { text: '' }, '初始候选仍从同一 memory runtime 读取千事进度');
  assert.equal(qianshiRecallInputs[0].recallSchedules, qianshiSchedules);
  const frozen = await v3RecallOptions.qianshiDeletionProvider({ matterIds: ['matter-1'] });
  assert.deepEqual(frozen.timeEdits, [{ matterId: 'matter-1', time: '5月8日' }]);
  assert.equal(currentStoryContextReads, 1, '普通候选召回应保留当前故事时刻提取');
  assert.deepEqual(qianshiRecallInputs[0].currentTime, { raw: '5月3日' });
  const selectedContext = { selectedEventIds: ['saved-event'], selectedMatterIds: [] };
  assert.deepEqual(await v3RecallOptions.qianshiProgressProvider({ status: 'ready' }, selectedContext), { text: '' }, 'selected-only回执沿原保存ID投影');
  assert.equal(currentStoryContextReads, 1, 'selected-only回执不读取其投影不会消费的当前故事时刻');
  assert.equal(qianshiRecallInputs[1].selectedEventIds[0], 'saved-event');
  assert.equal(qianshiRecallInputs[1].selectedMatterIds.length, 0);
  const lastKnownTime = { observationTime:{ date:'2026-05-03' }, assistantSeq:3 };
  await v3RecallOptions.qianshiProgressProvider({ status:'ready', timeProjection:{ currentBodyWitness:{}, currentTime:{ date:null }, lastKnownTime } });
  assert.equal(qianshiRecallInputs[2].lastKnownTime,lastKnownTime);
  assert.equal(currentStoryContextReads,1);
  for (const options of [apiToolsOptions, timeOptions, v3RecallOptions, peopleWorkspaceOptions]) {
    assert.equal(options.processingPrompt, v3MemoryOptions.processingPrompt, '生产任务共用一个权威getter');
    assert.equal(options.processingPrompt(), '  破限接线\n');
  }
  productionSettings.processingPrompt = '下一请求的新破限';
  for (const options of [apiToolsOptions, timeOptions, v3RecallOptions, v3MemoryOptions, peopleWorkspaceOptions]) assert.equal(options.processingPrompt(), '下一请求的新破限');
  productionSettings.processingPrompt = '  破限接线\n';
  assert.equal(v3RecallOptions.pluginVersion, '0.1.9-test', '生产回执版本必须由 manifest.version 单一注入');
  assert.ok(autoHideOptions.hostAdapter); assert.equal(autoHideOptions.memoryRuntime, v3MemoryRuntime);
  assert.equal(inlineRendererOptions.memoryRuntime, v3MemoryRuntime); assert.equal(inlineRendererOptions.recallRuntime.getState() !== undefined, true); assert.ok(inlineRendererOptions.hostAdapter);
  assert.equal(inlineRendererOptions.echoStore, echoStore);
  assert.deepEqual(inlineEnabled, [false, true], '入口初始按关闭状态停用楼内渲染，启用链再同步开启');
  assert.equal(memoryManagementOptions.client, backendClient); assert.equal(memoryManagementOptions.session, lifecycleOptions.session); assert.equal(memoryManagementOptions.memoryRuntime, v3MemoryRuntime); assert.equal(typeof memoryManagementOptions.isMainGenerationActive, 'function');
  assert.equal(typeof v3RecallOptions.isEnabled, 'function');
  assert.equal(Object.hasOwn(v3RecallOptions, 'historicalMaintenance'), false);
  assert.equal(typeof v3RecallOptions.realtimeOrigin, 'function');
  assert.equal(typeof context.qqj_v3_recall_interceptor, 'function');
  v3MemoryOptions.notifyUser({ kind: 'warning', action: 'openMemory', text: '千千结：第 383 楼起等待确认。' });
  assert.equal(toastCalls.length, 1);
  assert.deepEqual(toastCalls[0].slice(0, 2), ['千千结：第 383 楼起等待确认。', undefined]);
  assert.deepEqual({ timeOut: toastCalls[0][2].timeOut, closeButton: toastCalls[0][2].closeButton }, { timeOut: 12000, closeButton: true });
  assert.equal(openMemoryCalls, 0);
  toastCalls[0][2].onclick();
  assert.equal(openMemoryCalls, 1, '提醒点击导航到既有千结入口');
  assert.equal(confirmationCalls, 0, '点击只导航，不直接确认连续 AI');
  failMemoryStart = true;
  await bootstrapOptions.onPluginEnabledChange(true);
  const asyncFailure = nativeJson(bootstrapOptions.pluginDiagnosticProvider());
  assert.equal(asyncFailure.phase, 'pluginEnable');
  assert.equal(asyncFailure.failure.name, 'TypeError', '后台 memory start 快速失败必须保留原异常类型');
  assert.doesNotMatch(JSON.stringify(asyncFailure), /PRIVATE late memory failure/u, '诊断不复制原始错误文本');
  await bootstrapOptions.onPluginEnabledChange(false);
  assert.equal(bootstrapOptions.pluginDiagnosticProvider(), null, '成功的后续总开关操作清除已知旧失败');

  nativeTauri = true;
  const ttEntry = new SourceTextModule(entrySource, { context, identifier: pathToFileURL(resolve(root, 'index.js')).href });
  await ttEntry.link(specifier => modules.get(specifier));
  await ttEntry.evaluate();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(coreCacheFactoryCalls, 2, 'TT也按同一开关创建既有core cache');
  assert.equal(vectorCacheFactoryCalls, 2);
  assert.equal(foundationStoreOptions.at(-1).coreRecordCache, coreRecordCache);
  await vectorOptions.sourceProvider({ targetIdentity: { hostChatId: 'host-chat', chatId: 'test', characterLocator: 'char.png', personaLocator: 'me.png' } });
  assert.equal(foundationStoreOptions.at(-1).coreRecordCache, coreRecordCache, 'TT向量来源复用同一cache');

  productionSettings.coreCacheEnabled = false;
  const previousStoreCount = foundationStoreOptions.length;
  const disabledEntry = new SourceTextModule(entrySource, { context, identifier: pathToFileURL(resolve(root, 'index.js')).href });
  await disabledEntry.link(specifier => {
    const dependency = modules.get(specifier);
    assert.ok(dependency, `关闭cache的生产入口依赖未声明：${specifier}`);
    return dependency;
  });
  await disabledEntry.evaluate();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(coreCacheFactoryCalls, 2, 'TT设置关闭后生产入口不再创建cache实例');
  assert.equal(vectorCacheFactoryCalls, 2);
  assert.equal(vectorOptions.vectorCache, null);
  await vectorOptions.sourceProvider({ targetIdentity: { hostChatId: 'host-chat', chatId: 'test', characterLocator: 'char.png', personaLocator: 'me.png' } });
  assert.equal(foundationStoreOptions.length, previousStoreCount + 2);
  assert.equal(foundationStoreOptions.at(-2).coreRecordCache, null, '关闭后主要Store接收null');
  assert.equal(foundationStoreOptions.at(-1).coreRecordCache, null, '关闭后向量来源Store接收null');
  assert.equal(memoryManagementOptions.coreRecordCache, null, '关闭后记忆管理失效消费者接收null');
  const inheritedCalendar = { months: 4, prefix: '启航' }, rebuiltTargetId = 'rebuild-target-without-calendar';
  await memoryManagementOptions.createHistoricalRebuild({ storyCalendar: inheritedCalendar });
  assert.equal(historicalRebuildOptions.coreRecordCache, null, '关闭后历史重建消费者接收null');
  assert.equal(historicalRebuildOptions.generateTimeTask, recallTask, '独立历史时间复用召回配置，按原独立请求执行');
  assert.deepEqual(historicalRebuildOptions.storyCalendarForChat(rebuiltTargetId), inheritedCalendar, 'index生产入口为新身份继承开始时捕获的目标历法');
  assert.deepEqual(nativeJson(productionSettings.storyCalendars[rebuiltTargetId]), inheritedCalendar, '新身份历法经正式设置保存入口持久化');
  productionSettings.storyCalendars['preconfigured-rebuild-target'] = { months: 12, prefix: '远航' };
  assert.deepEqual(historicalRebuildOptions.storyCalendarForChat('preconfigured-rebuild-target'), { months: 12, prefix: '远航' }, '目标身份已有历法时保留该值');
  assert.deepEqual(nativeJson(bootstrapOptions.backendDiagnosticProvider()).coreCache, { available: false, enabled: false });
});

test('生产 bundle 在 Luker-only 兼容全局下也可隔离加载，关闭时零后端请求', async () => {
  const result = await isolateBundle('Luker');
  assert.equal(result.status, 'evaluated');
  assert.equal(result.publicBridgeType, 'object');
  assert.equal(result.publicBridgeReadStatus, 'disabled');
  assert.equal(result.publicBridgeSnapshotType, 'function');
  assert.equal(result.publicBridgeSnapshotStatus, 'disabled');
  assert.equal(result.publicBridgePromptSnapshotType, 'function');
  assert.equal(result.publicBridgePromptSnapshotStatus, 'disabled');
  assert.equal(result.backendCalls, 0);
  assert.equal(result.backendHealthCalls, 0);
  assert.equal(result.backendDataCalls, 0);
});

test('生产 bundle 在 Luker-only 且插件启用时按文件身份读取旧 V3 root', async () => {
  const result = await isolateBundle('Luker', { enabled: true, fileOwnedIdentity: true, omitUserAvatar: true });
  assert.equal(result.status, 'evaluated');
  assert.ok(result.backendDataRequestPaths.some(path => path.endsWith('/v3-root')), '实际读取文件ID对应的V3 root');
  assert.equal(result.backendDataRequestPaths.some(path => path.includes('/chat-identity-bindings/')), false, '普通有归属文件不读目录');
  assert.equal(result.chatReadCalls, 0, '普通有归属文件不重读整聊天');
  assert.equal(result.startupWarnings.length, 0);
  assert.equal(result.backendHealthCalls, 1, '旧后端 capability 只核对一次');
  assert.equal(result.backendTrashGcPostCalls, 0, '旧后端不支持时不能提交回收站清理请求');
  assert.equal(result.backendWriteCalls, 0, '普通文件读取不认领新身份');
  console.log(JSON.stringify({ host: 'Luker', fileId: result.finalQqjMetadata.chatId, backendPaths: result.backendDataRequestPaths, chatGets: result.chatReadCalls, bindingWrites: result.backendWriteCalls }));
});

test('生产 bundle 在 official-only 且插件启用时按文件身份读取旧 V3 root', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, fileOwnedIdentity: true, omitUserAvatar: true });
  assert.equal(result.status, 'evaluated');
  assert.ok(result.backendDataRequestPaths.some(path => path.endsWith('/v3-root')), '实际读取文件ID对应的V3 root');
  assert.equal(result.backendDataRequestPaths.some(path => path.includes('/chat-identity-bindings/')), false, '普通有归属文件不读目录');
  assert.equal(result.chatReadCalls, 0, '普通有归属文件不重读整聊天');
  assert.equal(result.startupWarnings.length, 0);
  assert.equal(result.backendHealthCalls, 1, '旧后端 capability 只核对一次');
  assert.equal(result.backendTrashGcPostCalls, 0, '旧后端不支持时不能提交回收站清理请求');
  assert.equal(result.backendWriteCalls, 0, '普通文件读取不认领新身份');
  console.log(JSON.stringify({ host: 'SillyTavern', fileId: result.finalQqjMetadata.chatId, backendPaths: result.backendDataRequestPaths, chatGets: result.chatReadCalls, bindingWrites: result.backendWriteCalls }));
  const clockCalls = result.promptCalls.filter(call => call[0] === 'myknots_story_clock');
  assert.deepEqual(clockCalls[0], ['myknots_story_clock', '']);
  assert.equal(clockCalls.length, 2);
  assert.match(clockCalls[1][1], /<!-- QQJ-start/);
  assert.match(clockCalls[1][1], /<!-- QQJ-end/);
  assert.deepEqual(clockCalls[1].slice(2), [17, 0, false, 29]);
  assert.equal(clockCalls[1][1], DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, '实际bundle注入当前默认合同');
  const custom = '  自定义故事时标\n保持原文  ';
  const customResult = await isolateBundle('SillyTavern', { enabled: true, fileOwnedIdentity: true,
    wrapperSeed: { qianqianjie: { storyClockPrompt: custom }, 'schedule-planner': {} } });
  const customCalls = customResult.promptCalls.filter(call => call[0] === 'myknots_story_clock');
  assert.equal(customCalls.at(-1)[1], custom, '自定义提示包括空白仍逐字注入');
  assert.deepEqual(customCalls.at(-1).slice(2), [17, 0, false, 29]);
});

test('生产dist在原生SillyTavern与Luker关闭缓存后不创建IndexedDB实例，仍读取文件ID对应的V3图', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, coreCacheEnabled: false, fileOwnedIdentity: true });
    assert.equal(result.status, 'evaluated', `${host}生产包应正常启动`);
    assert.equal(result.localForageCreateCalls, 0, `${host}关闭设置不得创建localForage实例`);
    assert.equal(result.startupWarnings.length, 0);
    assert.ok(result.backendDataRequestPaths.some(path => path.endsWith('/v3-root')));
    assert.equal(result.backendDataRequestPaths.some(path => path.includes('/chat-identity-bindings/')), false);
    assert.equal(result.chatReadCalls, 0);
    assert.equal(result.backendHealthCalls, 1, `${host}旧后端 capability 只核对一次`);
    assert.equal(result.backendTrashGcPostCalls, 0, `${host}旧后端不提交回收站清理请求`);
    assert.equal(result.backendWriteCalls, 0, `${host}读取文件身份无需目录CAS`);
  }
});

test('生产 bundle 不向现有消息楼插入节点、样式或楼卡专属订阅', async () => {
  const result = await isolateBundle('SillyTavern', { withExistingPanel: true });
  assert.equal(result.status, 'evaluated');
  assert.equal(result.mesAppendCalls, 0);
  assert.deepEqual(result.message.children, []);
  assert.equal(result.message.className, 'mes user-owned');
  assert.equal(result.styleAppendCalls, 0);
  assert.equal(result.observerInstances, 0);
  assert.equal(result.eventRegistrations.get('chat'), 6, '保留 lifecycle、V3 foundation、V3 memory、V3 recall、时间推演与时间戳协调六份结构订阅');
  assert.equal(result.eventRegistrations.get('persona'), 2, '人物身份变动除 lifecycle 外还需使年度提醒缓存失效');
});

test('有效别名：实际bundle原生和Luker读取已存人工全集，不回灌自动旧称', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, locationReferenceChat: true, manualAliases: true });
    assert.equal(result.status, 'evaluated');
    const person = result.effectivePeople.people.items.find(person => person.entityDisplayName === '合成人物');
    assert.ok(person); assert.deepEqual(person.aliases, ['人工新称']);
    assert.equal(person.profile.aliases, '人工新称');
    assert.ok(person.profile.manualFields.includes('aliases'));
  }
});


test('消息JSON：index实际capture回调保宿主可保存消息且不清洗live字段', async () => {
  const source = await readFile(resolve(root, 'index.js'), 'utf8');
  const start = source.indexOf('captureTaskInputs: ({ raw, host, observeOnly');
  const callback = source.slice(start + 'captureTaskInputs: '.length, source.indexOf('\n} });', start) + 2);
  const capture = Function('cloneHostJsonMetadata', 'captureTargetChatCoordinates', `return (${callback});`)(cloneHostJsonMetadata, () => ({ hostChatId: 'captured' }));
  const transient = () => 'live';
  const raw = { chat: [{ mes: '正文', swipes: ['正文'], swipe_id: 0, extra: { transient, other: ['保留'], qianqianjie: { keep: true } } }], chatMetadata: {} };
  const result = capture({ raw, host: { hostChatId: 'captured' } });
  assert.deepEqual(result.chat, JSON.parse(JSON.stringify(raw.chat)));
  assert.equal(raw.chat[0].extra.transient, transient);
  raw.chat[0].extra.invalid = 1n;
  assert.throws(() => capture({ raw, host: { hostChatId: 'captured' } }), TypeError);
});

test('可选时间戳：实际refresh封装失败仍启动核心，所有停止先触发再各自结算', async t => {
  const source = await readFile(resolve(root, 'index.js'), 'utf8');
  const clock = source.slice(source.indexOf('const refreshStoryClock ='), source.indexOf('globalThis.addEventListener?.(STORY_CLOCK_COORDINATION_EVENT'));
  const toggle = source.slice(source.indexOf('const setAllEnabled ='), source.indexOf('const pluginUpdates ='));
  for (const failure of ['clock', 'sync-stop', 'pending-stop']) await t.test(failure, async () => {
    const calls = []; let release;
    const stop = name => () => { calls.push(name); if (name === 'time' && failure === 'sync-stop') throw new Error('stop failed'); if (name === 'time' && failure === 'pending-stop') return new Promise(resolve => { release = resolve; }); return name; };
    const ctx = createContext({ console: { warn() {} }, globalThis: {}, pluginLifecycleFailureRevision: 0,
      ttTiming: { bind(enabled) { assert.equal(enabled, false); } },
      projectStoryClockStatus() { calls.push('clock'); if (failure === 'clock') throw new Error('clock failed'); }, announceStoryClockChange() {},
      checkpoints: { dispose: stop('checkpoints') },
      inlineRenderer: { setEnabled: stop('inline') }, autoHideController: { stop: stop('hide') }, timeRuntime: { stop: stop('time') },
      peopleWorkspaceRuntime: { setEnabled: stop('people') }, v3RecallRuntime: { setEnabled: stop('recall') }, v3MemoryRuntime: { setEnabled: stop('memory') },
      lifecycle: { setEnabled: stop('lifecycle') }, clearPluginLifecycleFailureIfUnchanged() {},
    });
    runInContext(`${clock}\n${toggle}\nglobalThis.toggle = setAllEnabled;`, ctx);
    const task = ctx.globalThis.toggle(false);
    const observed = task.catch(() => null);
    await Promise.resolve();
    const beforeRelease = [...calls];
    if (failure === 'pending-stop') release?.();
    await observed;
    assert.deepEqual(beforeRelease.filter(name => name !== 'clock'), ['checkpoints', 'inline', 'hide', 'time', 'people', 'recall', 'memory', 'lifecycle']);
    assert.equal(await task, 'memory');
  });
});

test('可选时间戳：实际bundle setter失败仍注册APP_READY并读取核心身份', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, fileOwnedIdentity: true, clockSetterFailure: true });
    assert.equal(result.eventRegistrations.get('app-ready'), 1);
    assert.equal(result.getPublicSnapshot().status, 'ready');
  }
});


test('消息JSON：实际bundle原生与Luker临时函数字段不阻新卡身份，live字段保留', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, initializeWithoutSubtle: true, withoutQqjIdentity: true,
      messagesWithUncloneableField: true, allowIdentityWrites: true });
    assert.equal(result.getPublicSnapshot().status, 'ready');
    assert.equal(typeof result.hostChat[0].extra.transient, 'function');
    assert.equal(result.hostFile.chat[0].extra?.transient, undefined);
    assert.equal(result.hostFile.chat[0].mes, result.hostChat[0].mes);
    assert.equal(result.fetchRequests.some(request => /generate|completion|embedding/iu.test(request.url)), false);
  }
});

test('最终bundle原生和Luker冷读临时语义实体，公开人物仍完整可用且不补调摘要', async () => {
 for(const host of ['SillyTavern','Luker']){
  const result=await isolateBundle(host,{enabled:true,locationReferenceChat:true,temporaryPeople:true});
  assert.equal(result.status,'evaluated');
  const person=result.effectivePeople.people.items.find(p=>p.entityDisplayName==='戴斗笠的人');
  assert.ok(person,'显示收起不删除公共人物候选');assert.equal(person.selected,false);
  assert.equal(result.backendWriteCalls,0,'冷读新标记不重写图或补做摘要');
  assert.equal(result.numericRecallCalls,0);
 }
});
