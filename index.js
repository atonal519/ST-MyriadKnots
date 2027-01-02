import { createEchoWorkspaceStore } from './src/v3/thread-echo/workspace.js';
import { createQianyuMarkdownRenderer } from './src/ui/qianyu-markdown.js';
import { createQianyuRuntime } from './src/v3/qianyu/runtime.js';
import { filterPlaceFoundationSources } from './src/v3/place-foundation.js';
import { captureQianchuangCharacterSources } from './src/place-worldbook-material.js';
import { createPlaceWorkspaceStore } from './src/v3/place-workspace.js';
import { normalizeIdentityProjection } from './src/v3/entity-identity.js';
import { createVectorApiClient, resolveVectorConfig } from './src/vector-api.js';
import { createVectorIndex } from './src/v3/vector-index.js';
import { createVectorAutoUpdater } from './src/v3/vector-auto-update.js';
import { readVectorSource } from './src/v3/vector-source-reader.js';
import { user_avatar, getUserAvatar } from '/scripts/personas.js';
import { power_user } from '/scripts/power-user.js';
import { extension_settings, extensionNames, extensionTypes } from '/scripts/extensions.js';
import { is_send_press, saveSettingsDebounced, getRequestHeaders } from '/script.js';
import * as hostScript from '/script.js';
import { is_group_generating } from '/scripts/group-chats.js';
import { loadWorldInfo, selected_world_info, world_info, world_info_case_sensitive, world_info_match_whole_words, world_names } from '/scripts/world-info.js';
import { localforage, showdown, DOMPurify } from '/lib.js';
import { getCurrentUserHandle } from '/scripts/user.js';
import { download as hostDownload } from '/scripts/utils.js';
import { version as pluginVersion, update_notice as updateNoticePath } from './manifest.json';
import { createTtTiming } from './src/tt-timing.js';
import { createBackendClient } from './src/backend-client.js';
import { createPrivateRecallDiagnostics } from './src/private-recall-diagnostics.js';
import { createPluginUpdates } from './src/plugin-updates.js';
import { createPluginActivity } from './src/plugin-activity.js';
import { bootstrap } from './src/bootstrap.js';
import { createSettingsStore } from './src/settings.js';
import { createApiResolver, createApiTools, createTaskRouter } from './src/api-routing.js';
import { createCompactApiClient } from './src/compact-api-client.js';
import { createChatSession } from './src/chat-session.js';
import { createChatIdentityCoordinator } from './src/chat-identity.js';
import { readHostState, cloneHostJsonMetadata, createHostChatList } from './src/host-context.js';
import { createChatMemoryManagement } from './src/chat-memory-management.js';
import { createStorageManagement, createTauriTrashGcProgressStore } from './src/storage-management.js';
import { createMemoryTransfer } from './src/memory-transfer.js';
import { createPluginLifecycle } from './src/plugin-lifecycle.js';
import { createSourcePermissionController } from './src/source-permission.js';
import { captureTargetChatCoordinates, createHostAdapter } from './src/v3/host-adapter.js';
import { createFoundationStore } from './src/v3/foundation-store.js';
import { createIndexedDbCoreRecordCache } from './src/v3/indexeddb-core-cache.js';
import { createIndexedDbVectorCache } from './src/v3/indexeddb-vector-cache.js';
import { createFoundationRuntime } from './src/v3/foundation-runtime.js';
import { createTimeStore, createTimeRuntime } from './src/v3/time-runtime.js';
import { createV3MemoryRuntime } from './src/v3/memory-runtime.js';
import { preparationFailureDiagnostic } from './src/v3/preparation-diagnostic.js';
import { runHistoricalRebuildTask } from './src/v3/historical-rebuild-task.js';
import { captureHistoricalRebuildSources as captureRebuildSources } from './src/v3/historical-rebuild-sources.js';
import { persistMessageFloorAnchors, persistTargetChatIdentity, readTargetChatFile } from './src/v3/message-floor-anchor.js';
import { createV3RecallRuntime } from './src/v3/recall-runtime.js';
import { createRecallHistory } from './src/v3/recall-history.js';
import { createAutoHideController } from './src/v3/auto-hide.js';
import { createPeopleWorkspaceStore, createPeopleWorkspaceRuntime, projectAnnualPeople } from './src/v3/people-workspace.js';
import { createAvatarGenerator } from './src/avatar-generation.js';
import { createAvatarImageStore } from './src/avatar-image-store.js';
import { createChatBranchInitializer, projectSavedBranchMetadata } from './src/v3/chat-branch-inheritance.js';
import { createCheckpointWorker } from './src/tt-checkpoint.js';
import { connectSoloPreference, inheritChat, isSoloChat, selectedChat } from './src/solo-target.js';
import { copyLatestPeople } from './src/v3/chat-branch-inheritance.js';
import { createChatMemoryMigration } from './src/chat-memory-migration.js';
import { installPublicMemoryBridge } from './src/v3/public-memory-bridge.js';
import { createRewriteSaveWindow } from './src/v3/rewrite-save-window.js';
import { createTuiqiaoActivity, readStudioRewriteBlocker } from './src/v3/studio-rewrite-blocker.js';
import { timeStudioKnotsStep } from './src/v3/studio-message.js';
import { scanWorldInfo, createWorldInfoSourceCandidates } from './src/world-info-scanner.js';
import { installPublicQianshiBridge } from './src/v3/public-qianshi-bridge.js';
import { createMyKnotsStoryClockController, createStoryClockStatusProjection, extensionStoryClockState } from './src/story-clock.js';
import { createInlineRenderer } from './src/ui/inline-renderer.js';
import { normalizeStoryCalendar, readAxisCalendar } from './src/v3/calendar-rules.js';
import { captureCalendarYears, liveAxisCalendar, sameAxis, switchCalendar } from './src/v3/calendar-history.js';

let memoryTransfer = null;
const isGenerating = () => Boolean(is_send_press || is_group_generating);
const isMemoryWorkBlocked = () => isGenerating() || memoryTransfer?.getState().active === true;
const readMainGenerationState = () => {
  try {
    if (typeof hostScript.isGenerationInFlight !== 'function') return null;
    const inFlight = hostScript.isGenerationInFlight();
    if (typeof inFlight !== 'boolean') return null;
    return inFlight || Boolean(is_group_generating) || memoryTransfer?.getState().active === true;
  } catch { return null; }
};
const hostAdapter = createHostAdapter({ personaAvatarProvider: () => user_avatar, worldInfoBindings: {
  loadWorldInfo,
  getSelectedWorldInfo: () => selected_world_info,
  getWorldInfoSettings: () => world_info,
  getWorldInfoNames: () => world_names,
  getDefaultCaseSensitive: () => world_info_case_sensitive,
  getDefaultMatchWholeWords: () => world_info_match_whole_words,
} });
const hostContext = () => hostAdapter.getContext();
const newUuid = () => hostContext().uuidv4();
const contextProvider = () => hostAdapter.getIdentityContext();
const settings = createSettingsStore({ extensionSettings: extension_settings, save: saveSettingsDebounced });
settings.migrateLegacyApiSettings();
const sevenDaysClockState = () => extensionStoryClockState({ extensionNames, disabledExtensions: extension_settings.disabledExtensions, extensionSuffix: '/ST-SevenDaysCal', peerSettings: extension_settings['schedule-planner'] });
const isSevenDaysAvailable = () => {
  const extensionId = extensionNames.find(name => String(name).endsWith('/ST-SevenDaysCal'));
  return Boolean(extensionId && !extension_settings.disabledExtensions?.includes(extensionId));
};
const isSevenDaysLedgerInjectionEnabled = () => {
  if (!isSevenDaysAvailable()) return false;
  const peer = extension_settings['schedule-planner'];
  if (peer?.pluginEnabled === false || peer?.injectEnabled === false || peer?.ledgerInject !== true) return false;
  const current = hostContext();
  const avatar = current.characters?.[current.characterId]?.avatar;
  return current.groupId != null || !(typeof avatar === 'string' && avatar !== '' && Array.isArray(peer.characterExcludeAvatars) && peer.characterExcludeAvatars.includes(avatar));
};
const storyClockController = createMyKnotsStoryClockController({ context: hostContext, settings: () => settings.get(), peerState: sevenDaysClockState });
const STORY_CLOCK_COORDINATION_EVENT = 'qqj-sdc-story-clock-settings-changed';
const storyClockLabel = state => ({
  custom: '使用自定义时间戳提示词',
  'adapted-sdc': '已适配构画时间戳',
  'adapted-peer-custom': '已适配构画的自定义时间戳',
  'primary-default': '已调用千千结时间戳',
  'standalone-default': '已调用千千结时间戳',
  closed: '正文时间戳已关闭',
  unavailable: '宿主暂不支持时间戳注入',
})[state?.status] ?? '时间戳状态会在下一次正文生成前刷新。';
const projectStoryClockStatus = createStoryClockStatusProjection({ controller: storyClockController, labelFor: storyClockLabel });
const announceStoryClockChange = () => {
  try { if (typeof globalThis.CustomEvent === 'function') globalThis.dispatchEvent?.(new globalThis.CustomEvent(STORY_CLOCK_COORDINATION_EVENT, { detail: { owner: 'myknots' } })); } catch { /* 宿主无 CustomEvent 时保持单插件行为 */ }
};
const refreshStoryClock = ({ readOnly = false, announce = false } = {}) => {
  try {
    const result = projectStoryClockStatus({ readOnly });
    if (announce) announceStoryClockChange();
    return result;
  } catch (error) { console.warn('[qianqianjie] 时间戳提示更新失败', error); }
};
globalThis.addEventListener?.(STORY_CLOCK_COORDINATION_EVENT, event => { if (event?.detail?.owner !== 'myknots') refreshStoryClock(); });
const sanitizerOptions = () => ({ ...settings.wrappers() });

const backendClient = createBackendClient({ headers: () => hostContext()?.getRequestHeaders?.() ?? {} });
const ttTiming = backendClient.maintenance ? createTtTiming() : null;
let ui;
let lifecycle;
let pluginLifecycleFailure = null;
let pluginLifecycleFailureRevision = 0;
const recordPluginLifecycleFailure = (error, phase = 'pluginEnable') => {
  pluginLifecycleFailureRevision += 1;
  pluginLifecycleFailure = Object.freeze({ phase, failure: preparationFailureDiagnostic(error?.cause ?? error, 'synchronizing') });
};
const clearPluginLifecycleFailure = () => { pluginLifecycleFailureRevision += 1; pluginLifecycleFailure = null; };
const clearPluginLifecycleFailureIfUnchanged = revision => {
  if (pluginLifecycleFailureRevision === revision) clearPluginLifecycleFailure();
};
const processingPrompt = () => settings.processingPrompt();
const compactClient = createCompactApiClient({
  headers: () => hostContext()?.getRequestHeaders?.() ?? {},
  processingPrompt,
});
const apiResolver = createApiResolver({ settings });
const taskRouter = createTaskRouter({
  resolver: apiResolver,
  compactClient,
  isEnabled: settings.isEnabled,
});
const peopleTaskRouter = createTaskRouter({ resolver: apiResolver, compactClient, isEnabled: settings.isEnabled });
const apiTools = createApiTools({ resolver: apiResolver, compactClient, processingPrompt, isEnabled: settings.isEnabled });
const listHostChats = createHostChatList({ headers: () => hostContext()?.getRequestHeaders?.() ?? {} });
const initializeChatBranch = createChatBranchInitializer({ client: backendClient, hostAdapter, vectorRuntimeProvider: () => vectorIndex,
  coreRecordCacheProvider: () => coreRecordCache,
  captureCalendar: chatId => chatId ? storyCalendarProvider(chatId) : null,
  persistCalendar: (chatId, calendar) => persistStoryCalendar(chatId, calendar),
});
const identityCoordinator = createChatIdentityCoordinator({ client: backendClient, freshUuid: newUuid, listHostChats, initializeBranch: initializeChatBranch,
  projectRecovered: (raw, host, captured, file, id) => projectSavedBranchMetadata(raw, hostAdapter, host.hostChatId, captured, file, id, { recovered: true }),
  branchHooks: backendClient.maintenance ? {
    inherit: inheritChat,
    needsParent: id => !!selectedChat() && !isSoloChat(id),
    project: (raw, host, captured, file, id) => projectSavedBranchMetadata(raw, hostAdapter, host.hostChatId, captured, file, id),
  } : null,
  readTargetFile: (raw, host, { signal }) => {
    const target = captureTargetChatCoordinates({ context: raw, chatId: host.hostChatId }, { hostChatId: host.hostChatId, characterLocator: host.characterAvatar });
    const original = target.avatarUrl !== host.characterAvatar;
    const card = original && Object.values(raw.characters ?? {}).find(item => item?.avatar === host.characterAvatar);
    return readTargetChatFile(original ? { ...target, avatarUrl: host.characterAvatar, characterName: card?.name || host.characterAvatar } : target,
      { signal, readPhase: 'identityBeforeSave' });
  },
  persist: (raw, chatId, taskInputs, signal) => {
    if (!taskInputs?.target) throw Object.assign(new Error('固定聊天保存坐标不可用。'), { code: 'QQJ_TARGET_CHAT_DESCRIPTOR_REQUIRED' });
    return persistTargetChatIdentity({ coordinates: taskInputs.target, raw, snapshot: taskInputs, chatId, listHostChats, signal });
  },
});
const session = createChatSession({ contextProvider, isEnabled: settings.isEnabled, identityCoordinator, onPrepared: ({ result }) => {
  const revision = pluginLifecycleFailureRevision;
  observeCalendarYear({prepared:result.identity,history:true});
  void v3MemoryRuntime.start({ preparedIdentity: result.identity }).then(() => {
    if (session.getState().identity !== result.identity) return;
    if (pluginLifecycleFailure?.phase === 'identityPrepare'
      || (pluginLifecycleFailure?.phase === 'startup' && pluginLifecycleFailure.failure?.code === 'QQJ_HOST_TIMEOUT')) {
      clearPluginLifecycleFailureIfUnchanged(revision);
    }
  }).catch(error => recordPluginLifecycleFailure(error, 'identityPrepare'));
}, captureTaskInputs: ({ raw, host, observeOnly = false }) => {
  if (observeOnly) {
    void v3MemoryRuntime.start({ preparationSnapshot: { chat: Array.isArray(raw.chat) ? raw.chat : [], identity: { hostChatId: host.hostChatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar } } });
    return null;
  }
  const target = captureTargetChatCoordinates({ context: raw, chat: raw.chat, chatId: host.hostChatId, source: 'captured' }, {
    hostChatId: host.hostChatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar,
  });
  return {
    chat: cloneHostJsonMetadata(Array.isArray(raw.chat) ? raw.chat : []),
    chatMetadata: cloneHostJsonMetadata(raw.chatMetadata ?? {}),
    target,
  };
} });
// 只向匹配的聊天取构画的即时月表。离线历史任务保留该聊天确认时的副本。
function currentAxis(chatId, hostChatId) {
  try {
    const host = hostContext();
    const currentId = String(host.chatId ?? host.getCurrentChatId?.() ?? '').trim();
    if (!chatId || host.chatMetadata?.qianqianjie?.chatId !== chatId || (hostChatId && currentId !== hostChatId)) return null;
    return readAxisCalendar(host.chatMetadata, { api:globalThis.STSevenDaysCal, hostChatId:currentId });
  } catch { return null; }
}
// 设置页在禁用、未选聊天及身份准备期间仍须可打开；此时不读写聊天历法，保存仍走严格身份校验。
const calendarContextProvider = ({ includeAxis = false } = {}) => {
  let owner;
  try { owner = session.identity(); }
  catch { return { chatId: null, calendar: null }; }
  const calendar = settings.get().storyCalendars[owner.chatId] ?? null;
  if (!includeAxis && !calendar?.axis) return { chatId: owner.chatId, calendar };
  const axisCalendar = currentAxis(owner.chatId, owner.hostChatId);
  return { chatId: owner.chatId, calendar: liveAxisCalendar(calendar,axisCalendar), axisCalendar,
    axisApiAvailable: includeAxis && typeof globalThis.STSevenDaysCal?.getAxisCalendar === 'function' };
};
// 历法设置按 QQJ 聊天身份保存；读取计算规则不依赖时间推演开关。
function storyCalendarProvider(chatId) {
  if (!chatId) return calendarContextProvider().calendar;
  const saved = settings.get().storyCalendars[chatId] ?? null;
  return saved?.axis ? liveAxisCalendar(saved,currentAxis(chatId)) : saved;
}
// 只在确认当前聊天身份后观察剧情年份，后台读其他聊天不能更新它的月表。
let inspectedCalendarChat = null;
function observeCalendarYear({prepared,history=false,newFloor=false,messageIndex} = {}) {
  try {
    if (!settings.isEnabled()) return;
    let owner = prepared;
    if (!owner) { try { owner = session.identity(); } catch { return; } }
    if (!owner?.chatId) return;
    const saved = settings.get().storyCalendars[owner.chatId];
    if (!saved) return;
    const live = saved.axis ? currentAxis(owner.chatId,owner.hostChatId) : null;
    if (saved.axis && !live) return;
    const chat = hostContext().chat;
    if (Number.isInteger(messageIndex) && messageIndex !== chat?.length-1) return;
    const inspect = history && inspectedCalendarChat !== owner.chatId;
    const next = captureCalendarYears(saved,live,chat,{ history:inspect,newFloor,referenceTags:settings.get().storyClockReferenceTags });
    if (next !== saved) {
      persistStoryCalendar(owner.chatId,next,{updateCurrent:true});
      if (!prepared && !timeRuntime.getActivityState().active) timeRuntime.invalidate();
    }
    if (inspect) inspectedCalendarChat = owner.chatId;
  } catch (error) {
    console.warn('[qianqianjie] 无法记录当前聊天的年度月表',error);
  }
}
const persistStoryCalendar = (targetChatId, calendar, {updateCurrent=false} = {}) => {
  const previous = { ...(settings.get().storyCalendars ?? {}) };
  if (!updateCurrent && Object.hasOwn(previous, targetChatId)) return previous[targetChatId] ?? null;
  try { settings.update({ storyCalendars: { ...previous, [targetChatId]: calendar } }, { observeSaveFailure: true }); }
  catch (error) { try { settings.update({ storyCalendars: previous }); } catch { /* restore in-memory settings if save scheduling failed */ } throw error; }
  return settings.get().storyCalendars?.[targetChatId] ?? null;
};
const sourcePermissions = createSourcePermissionController({ settings, contextProvider });
const summaryPrompt = () => settings.get().summaryPrompt;
const csePrompt = () => settings.get().csePrompt;
const profilePrompt = () => settings.get().profilePrompt;
const coreRecordCache = settings.get().coreCacheEnabled === false
  ? null : createIndexedDbCoreRecordCache({ localForage: localforage, accountHandleProvider: getCurrentUserHandle });
const vectorCache = settings.get().coreCacheEnabled === false
  ? null : createIndexedDbVectorCache({ localForage: localforage, accountHandleProvider: getCurrentUserHandle });
const foundationStore = createFoundationStore({ client: backendClient, contextProvider: () => session.identity(), isEnabled: settings.isEnabled, coreRecordCache });
const targetFoundationStore = identity => foundationStore.forIdentity(identity);
const timeStore = createTimeStore({ client: backendClient });
const foundationRuntime = createFoundationRuntime({
  hostAdapter,
  store: foundationStore,
  contextProvider,
  prepareSession: () => session.prepare({ entryPoint: 'sourcePrepare' }),
  deferChatChangeRefreshUntilPrepared: true,
  isEnabled: settings.isEnabled,
  sanitizerOptions,
  newUuid,
  hasTimeFloorReference: (chatId, floorId) => timeStore.hasFloorReference(chatId, floorId),
});
const peopleWorkspaceStore = createPeopleWorkspaceStore({ client: backendClient });
const placeWorkspaceStore = createPlaceWorkspaceStore({ client: backendClient });
const echoWorkspaceStore = createEchoWorkspaceStore({client:backendClient});
let peopleWorkspaceRuntime;
const identityProjectionProvider = async (identityValue, { includePlaces = true, allowUnavailable = false, allowUnavailablePlaces = false, onPartial = null } = {}) => {
  const identity = identityValue ?? session.identity();
  const state = peopleWorkspaceRuntime?.getState?.();
  const settled = {};
  const project = () => normalizeIdentityProjection({ ...(settled.people?.status === 'fulfilled' ? settled.people.value : {}),
    ...(settled.places?.status === 'fulfilled' ? settled.places.value : {}),
    unavailableSources: ['people', ...(includePlaces ? ['places'] : [])].filter(kind => settled[kind]?.status !== 'fulfilled'),
  });
  const read = async (kind, task) => {
    try {
      const value = await task(); settled[kind] = { status: 'fulfilled', value };
      if (allowUnavailable) onPartial?.(project());
      return value;
    } catch (error) { settled[kind] = { status: 'rejected' }; throw error; }
  };
  const [people, places] = await Promise.allSettled([
    read('people', async () => state?.chatId === identity.chatId && state.status === 'ready' && !state.lastError
      ? peopleWorkspaceRuntime.getIdentityProjection() : (await peopleWorkspaceStore.read(identity)).data),
    includePlaces ? read('places', async () => {
      const value = await placeWorkspaceStore.read(identity);
      return { placeWorkspace: filterPlaceFoundationSources(value.data, { filterWorldInfoSources: sourcePermissions.filterWorldInfoSources }), placeWorkspaceRevision: value.revision };
    }) : Promise.resolve(null),
  ]);
  if (!allowUnavailable) {
    if (people.status === 'rejected') throw people.reason;
    if (places.status === 'rejected' && !allowUnavailablePlaces) throw places.reason;
  }
  return project();
};

const vectorApi = createVectorApiClient({ headers: () => hostContext()?.getRequestHeaders?.() ?? {} });
const vectorIndex = createVectorIndex({
  ttTiming,
  currentRoot: () => foundationRuntime.getReachable()?.root,
  client: backendClient, api: vectorApi, configProvider: () => resolveVectorConfig(settings),
  identityProvider: () => session.identity(),
  accountHandleProvider: getCurrentUserHandle, vectorCache,
  isEnabled: settings.isEnabled,
  newUuid, sanitizerOptions,
  sourceProvider: ({ targetIdentity, currentBody, incremental, stage, trace }) => readVectorSource({ trace,
    store: createFoundationStore({ client: backendClient, contextProvider: () => targetIdentity, isEnabled: settings.isEnabled, coreRecordCache }),
    targetIdentity, getReachable: () => foundationRuntime.getReachable(),
    currentBody, getHostSnapshot: () => hostAdapter.snapshot(), sanitizerOptions: currentBody ? sanitizerOptions() : {},
    getCoverage: incremental && stage === 'source' ? source => v3MemoryRuntime.getVectorCoverage(source) : null,
  }),
});
let v3RecallRuntime;
const timeRuntime = createTimeRuntime({
  waitForRecall: (chatId, signal) => v3RecallRuntime?.waitForNormalRecall(chatId, signal),
  storyCalendarProvider,
  newUuid,
  store: timeStore, foundationStore, hostAdapter, session,
  getReachable: () => foundationRuntime.getReachable(),
  getNonQianshiSourceKey: source => v3MemoryRuntime.getNonQianshiSourceKey(source),
  getMemoryState: () => v3MemoryRuntime.getState(),
  getMemoryActivityState: () => v3MemoryRuntime.getActivityState(),
  waitForCurrentSummary: (floorId, options) => v3MemoryRuntime.waitForCurrentSummary(floorId, options),
  generateTimeTask: taskRouter.generateRecallTask,
  processingPrompt,
  annualSettingsProvider: () => {
    const reachable = foundationRuntime.getReachable(), state = peopleWorkspaceRuntime?.getState?.();
    if (!reachable?.baseline?.userPersona?.entityId || state?.status !== 'ready' || state.chatId !== session.identity().chatId) return { ready: false };
    return { ready: true, people: projectAnnualPeople(reachable, state), userPersona: { entityId: reachable.baseline.userPersona.entityId,
      name: reachable.baseline.userPersona.name, description: power_user.persona_description ?? '' } };
  },
  sanitizerOptions,
  storyClockReferenceTags: () => settings.get().storyClockReferenceTags,
  isEnabled: () => settings.isEnabled() && settings.get().timeEvolutionEnabled === true,
  onInvalidate: reason => { if (['manualTimeEdited', 'manualTimeDeleted'].includes(reason)) v3RecallRuntime?.invalidate('timeManuallyEdited'); },
});
const tuiqiaoActivity = createTuiqiaoActivity(() => hostAdapter.snapshot());
const rewriteSave = createRewriteSaveWindow(() => hostAdapter.snapshot(), () => v3MemoryRuntime.getStudioRewriteWaits(), compactClient);
const v3MemoryRuntime = createV3MemoryRuntime({
  rewriteActivity: tuiqiaoActivity,
  getRecallRuntime: () => v3RecallRuntime,
  ttTiming,
  storyCalendarProvider,
  foundationRuntime,
  store: foundationStore,
  hostAdapter,
  generateAnalysisTask: rewriteSave.wrap(taskRouter.generateAnalysisTask),
  generateUtilityTask: rewriteSave.wrap(taskRouter.generateUtilityTask),
  isEnabled: settings.isEnabled,
  automationSettings: () => ({
    enabled: settings.isEnabled(),
    batchSize: 1,
  }),
  notifyUser: notification => notification?.action === 'openMemory'
    ? globalThis.toastr?.warning?.(notification.text, undefined, { timeOut: 12000, closeButton: true, onclick: () => ui?.openMemory?.() })
    : globalThis.toastr?.[notification?.kind]?.(notification?.text),
  isMainGenerationActive: isMemoryWorkBlocked,
  readMainGenerationState,
  extractorPromptGuidance: summaryPrompt,
  csePromptGuidance: csePrompt,
  processingPrompt,
  storyClockReferenceTags: () => settings.get().storyClockReferenceTags,
  filterWorldInfoSources: sourcePermissions.filterWorldInfoSources,
  sanitizerOptions,
  persistAnchors: persistMessageFloorAnchors,
  identityProjectionProvider,
  placeWorkspaceStore,
  placeWorldInfoProvider: request=>qianchuangWorldInfoProvider(request),
  onPlaceChanged: (chatId,change) => { if(change?.automatic!==true&&session.identity().chatId===chatId)v3RecallRuntime?.invalidate('placeEdited'); },
  captureBusinessIdentity: options => {
    if (!options?.allowUnprepared) return session.identity();
    const host = readHostState(contextProvider());
    return host.ok ? { chatId: host.chatId, hostChatId: host.hostChatId, characterLocator: host.characterAvatar, personaLocator: host.personaAvatar } : null;
  },
  recoverObservedChatIdentity: () => {
    const current = session.getState();
    if (current.status !== 'error' || current.error?.code !== 'V3_TARGET_CHAT_CHANGED') return false;
    // The first real user anchor can resume identity preparation after the opening save conflicted.
    void session.prepare({ entryPoint: 'sourcePrepare' }).catch(error => recordPluginLifecycleFailure(error, 'identityPrepare'));
    return true;
  },
  storeForIdentity: targetFoundationStore,
  onQianshiEventDeleted: () => v3RecallRuntime?.invalidate('qianshiManuallyDeleted'),
  historyTimeRuntime: timeRuntime,
  onHistoryReplaced: () => v3RecallRuntime?.invalidate('historyReplaced'),
  qianshiExternalReferenceProvider: (targetChatId, targetReachable) => {
    if (!settings.get().timeEvolutionEnabled) return [];
    return targetChatId ? timeRuntime.getQianshiReferencesForChat(targetChatId, targetReachable) : timeRuntime.getQianshiReferences();
  },
  newUuid,
});
const vectorAutoUpdater = createVectorAutoUpdater({ ttTiming, memoryRuntime: v3MemoryRuntime, vectorRuntime: vectorIndex,
  accountHandleProvider: getCurrentUserHandle, configProvider: () => resolveVectorConfig(settings), isEnabled: settings.isEnabled, isMainGenerationActive: isMemoryWorkBlocked });
const vectorWakeListeners = [];
const vectorWakeHost = hostContext();
let vectorWakeTimer = null, vectorWakeDisposed = false;
for (const name of ['GENERATION_STOPPED', 'GENERATION_ENDED', 'GROUP_WRAPPER_FINISHED']) {
  const eventName = vectorWakeHost?.eventTypes?.[name];
  const eventSource = vectorWakeHost?.eventSource;
  if (!eventName || !eventSource?.on) continue;
  // Some host paths unblock generation after awaiting STOPPED handlers; defer one tick and coalesce both terminal events.
  const handler = () => {
    if (vectorWakeDisposed || vectorWakeTimer !== null) return;
    vectorWakeTimer = globalThis.setTimeout(() => {
      vectorWakeTimer = null;
      if (!vectorWakeDisposed) {
        vectorAutoUpdater.refresh();
        peopleWorkspaceRuntime?.wakeAutomaticMaintenance?.();
      }
    }, 0);
  };
  eventSource.on(eventName, handler);
  vectorWakeListeners.push({ eventSource, eventName, handler });
}
globalThis.addEventListener?.('beforeunload', () => {
  vectorWakeDisposed = true;
  if (vectorWakeTimer !== null) globalThis.clearTimeout(vectorWakeTimer);
  vectorWakeTimer = null;
  for (const { eventSource, eventName, handler } of vectorWakeListeners) {
    if (eventSource.removeListener) eventSource.removeListener(eventName, handler);
    else eventSource.off?.(eventName, handler);
  }
  vectorAutoUpdater.dispose();
}, { once: true });
v3RecallRuntime = createV3RecallRuntime({
  ttTiming,
  recallHistory: createRecallHistory({ account: getCurrentUserHandle }),
  store: foundationStore,
  hostAdapter,
  generateUtilityTask: taskRouter.generateRecallTask,
  processingPrompt,
  semanticProvider: options => vectorIndex.query(options),
  recallSample: chatId => {
    const live=foundationRuntime.getReachable();
    if (!chatId || live?.root?.chatId!==chatId) return null;
    return {root:live.rootRevision, head:live.root.headCheckpointId, generation:live.root.narrativeGeneration,
      epoch:timeStore.readVersion(chatId), ...vectorIndex.recallIndexSample(chatId)};
  },
  isEnabled: settings.isEnabled,
  memoryStatus: () => v3MemoryRuntime.getState(),
  manualMemorySnapshot: () => foundationRuntime.getReachable(),
  prepareMemory: options => v3MemoryRuntime.prepareCurrent(options),
  realtimeOrigin: () => v3MemoryRuntime.allowsRealtimeTailFromEmpty(),
  recentBodyFloorLimit: () => settings.get().autoHideKeepAiCount,
  recallTokenLimit: () => settings.get().recallTokenLimit,
  notifyUser: notification => {
    const toast = globalThis.toastr;
    if (!notification.reselect) return toast?.[notification.kind]?.(notification.text);
    const notice = toast?.warning?.(notification.text, undefined, { timeOut: 20000, closeButton: true, tapToDismiss: false });
    const message = notice?.[0]?.querySelector?.('.toast-message');
    if (!message) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'menu_button';
    button.textContent = '下次重新召回一次';
    button.addEventListener('click', event => {
      event.stopPropagation();
      button.disabled = true;
      const allowed = notification.reselect();
      message.textContent = allowed ? '请在酒馆点“重新生成”。只会为这条发言重新召回一次。' : '这次提示已过期，请重新核对当前楼。';
    }, { once: true });
    message.append(button);
  },
  sanitizerOptions,
  identityProjectionProvider,
  timeProjectionProvider: (source, options) => timeRuntime.recallProjection(source, options),
  qianshiProgressProvider: async (source, context) => {
    // Selected Qianshi receipts replay saved IDs and do not consume current story time.
    const selectedOnly = Array.isArray(context?.selectedEventIds) || Array.isArray(context?.selectedMatterIds);
    const time = source?.timeProjection;
    const storyContext = selectedOnly ? null : time?.currentBodyWitness
      ? { currentTime: time.currentTime, lastKnownTime: time.lastKnownTime }
      : await timeRuntime.currentStoryContext(source);
    return v3MemoryRuntime.getQianshiRecall({ ...context, ...(storyContext ?? {}), recallSchedules: source?.timeProjection?.qianshiSchedules });
  },
  qianshiDeletionProvider: scope => v3MemoryRuntime.getQianshiDeletions({ ...scope, timeEdits: timeRuntime.getQianshiTimeEdits(scope?.matterIds) }),
  pluginVersion,
});
// 本机私有开关启用后独立留存临时诊断；专用客户端不混入记忆存储计数，也不等待诊断写入。
const localRecallDiagnosticsAvailable = Boolean(globalThis.location?.origin && !globalThis.__TAURITAVERN__
  && typeof import.meta.url === 'string' && new URL(import.meta.url).pathname.includes('/ST-QianQianJie/'));
const privateRecallDiagnostics = createPrivateRecallDiagnostics({
  client: createBackendClient({ headers: () => hostContext()?.getRequestHeaders?.() ?? {}, timeoutMs: 5000 }),
  recallRuntime: v3RecallRuntime, vectorRuntime: vectorIndex, session, isEnabled: settings.isEnabled,
  memoryRuntime: v3MemoryRuntime, backendDiagnosticProvider: () => ({ ...backendClient.getDiagnosticSnapshot(), coreCache: {
    ...(coreRecordCache?.getStats?.() ?? { available: false }), enabled: Boolean(coreRecordCache),
  } }),
});
if (localRecallDiagnosticsAvailable) void privateRecallDiagnostics.start();
globalThis.addEventListener?.('beforeunload', privateRecallDiagnostics.dispose, { once: true });
peopleWorkspaceRuntime = createPeopleWorkspaceRuntime({
  store: peopleWorkspaceStore,
  sanitizerOptions,
  session,
  foundationRuntime,
  foundationStore,
  hostAdapter,
  memoryRuntime: v3MemoryRuntime,
  generateUtilityTask: peopleTaskRouter.generateUtilityTask,
  sourcePermissions,
  contextProvider,
  profilePromptGuidance: profilePrompt,
  avatarGenerator: createAvatarGenerator(),
  avatarImageStore: createAvatarImageStore({ headers: getRequestHeaders, uuid: newUuid }),
  avatarPrompt: () => settings.get().avatarPrompt,
  processingPrompt,
  isEnabled: settings.isEnabled,
  isMainGenerationActive: isMemoryWorkBlocked,
});
let qianyuConversationStore;
const qianyuStorage = () => qianyuConversationStore ??= localforage.createInstance({ name: 'qqj-qianyu', storeName: 'conversations' });
const qianyuRuntime = createQianyuRuntime({ identity: () => session.identity(), prepareSession: () => session.prepare({ entryPoint: 'memoryManagement' }),
  isEnabled: settings.isEnabled, store: foundationStore, memoryRuntime: v3MemoryRuntime, peopleRuntime: peopleWorkspaceRuntime,
  peopleStore: peopleWorkspaceStore, placeStore: placeWorkspaceStore, timeRuntime, recallRuntime: v3RecallRuntime, settings, contextProvider: hostContext, echoStore:echoWorkspaceStore, hostSnapshot: () => hostAdapter.snapshot(), sanitizerOptions, generateQianyuTask: taskRouter.generateQianyuTask,
  conversationStore: { getItem: key => qianyuStorage().getItem(key), setItem: (key,value) => qianyuStorage().setItem(key,value), removeItem: key => qianyuStorage().removeItem(key) }, accountHandle: getCurrentUserHandle, tokenFactory: newUuid });
let previousPeopleTimeState = peopleWorkspaceRuntime.getState?.() ?? null;
peopleWorkspaceRuntime.subscribe?.(state => {
  if (memoryTransfer?.getState().active) return;
  const currentChatId = session.identity().chatId;
  if (state?.status !== 'ready' || state.chatId !== currentChatId) {
    if (previousPeopleTimeState?.chatId !== state?.chatId || state?.chatId !== currentChatId) previousPeopleTimeState = null;
    return;
  }
  if (previousPeopleTimeState?.chatId === state.chatId && previousPeopleTimeState.revision === state.revision
    && previousPeopleTimeState.people === state.people) return;
  previousPeopleTimeState = state;
  void timeRuntime.runBatch({ chatId: state.chatId, annualOnly: true });
});
const autoHideController = createAutoHideController({
  hostAdapter,
  memoryRuntime: v3MemoryRuntime,
  settings,
  notifyUser: notification => globalThis.toastr?.[notification?.kind]?.(notification?.text),
});
const captureHistoricalRebuildSources = (snapshot, overrides = {}) => captureRebuildSources(snapshot, {
  ...overrides,
  worldInfoBindings: hostAdapter.getWorldInfoBindings(),
  getCharacterLorebooks: () => globalThis.TavernHelper?.getCharLorebooks?.(),
  getGlobalSelection: () => globalThis.TavernHelper?.getLorebookSettings?.()?.selected_global_lorebooks,
  loadWorldInfo,
  calendarForChat: chatId => chatId ? storyCalendarProvider(chatId) : null,
});
const createHistoricalRebuild = options => runHistoricalRebuildTask({
  ...options,
  client: backendClient,
  coreRecordCache,
  isEnabled: settings.isEnabled,
  newUuid,
  sanitizerOptions,
  generateAnalysisTask: taskRouter.generateAnalysisTask,
  generateUtilityTask: taskRouter.generateUtilityTask,
  automationSettings: () => ({ enabled: false, batchSize: 1 }),
  extractorPromptGuidance: summaryPrompt,
  csePromptGuidance: csePrompt,
  processingPrompt,
  storyClockReferenceTags: () => settings.get().storyClockReferenceTags,
  storyCalendarForChat: chatId => {
    const calendars = settings.get().storyCalendars ?? {};
    if (Object.hasOwn(calendars, chatId)) return storyCalendarProvider(chatId);
    return options.storyCalendar ? persistStoryCalendar(chatId, options.storyCalendar) : null;
  },
  generateTimeTask: taskRouter.generateRecallTask,
  isTimeEvolutionEnabled: () => settings.isEnabled() && settings.get().timeEvolutionEnabled === true,
  filterWorldInfoSources: sourcePermissions.filterWorldInfoSources,
  identityProjectionProvider,
  qianshiExternalReferenceProvider: (chatId, reachable) => settings.get().timeEvolutionEnabled ? timeRuntime.getQianshiReferencesForChat(chatId, reachable) : [],
  persistAnchors: persistMessageFloorAnchors,
  fetchImpl: globalThis.fetch,
});
const inlineRenderer = createInlineRenderer({ memoryRuntime: v3MemoryRuntime, recallRuntime: v3RecallRuntime, hostAdapter, echoStore:echoWorkspaceStore,
  chatSurface:globalThis.__TAURITAVERN__?.api?.chatSurface, accountHandleProvider: getCurrentUserHandle });
// TauriTavern invokes this manifest hook before managed chat projection begins.
export function registerChatSurface() { return inlineRenderer.registerChatSurface(); }
const chatMemoryManagement = createChatMemoryManagement({
  contextProvider,
  client: backendClient,
  session,
  hostAdapter,
  foundationRuntime,
  memoryRuntime: v3MemoryRuntime,
  recallRuntime: v3RecallRuntime,
  peopleRuntime: peopleWorkspaceRuntime,
  vectorRuntime: vectorIndex,
  timeRuntime,
  memoryMigration: createChatMemoryMigration({ client: backendClient, session, hostAdapter,
    placeWorkspaceStore,
    sourceStoreForIdentity: targetFoundationStore, sanitizerOptions, listHostChats, freshUuid: newUuid,
    copyPeople: ({ sourceIdentity, targetIdentity, entities, sourceReachable }) => copyLatestPeople({ peopleStore: peopleWorkspaceStore,
      sourceIdentity, targetIdentity, entities, snapshotSourceIds: sourceReachable?.migrationDescriptor?.recordRefs?.peopleSnapshotIds ?? [], now: new Date().toISOString() }),
    copyTime: ({ sourceIdentity, targetIdentity, reachable }) => timeStore.copyPrefix(sourceIdentity.chatId, targetIdentity.chatId, reachable.floors, undefined, { migration: true }),
    copyVector: ({ sourceIdentity, targetIdentity, targetNarrativeGeneration, sourceReachable }) => vectorIndex.copyPrefix(sourceIdentity, targetIdentity, targetNarrativeGeneration, sourceReachable),
    captureStoryCalendar: sourceChatId => sourceChatId ? storyCalendarProvider(sourceChatId) : null,
    persistStoryCalendar: (targetChatId, calendar) => persistStoryCalendar(targetChatId, calendar),
  }),
  autoHideController,
  coreRecordCache,
  captureHistoricalRebuildSources,
  freshUuid: newUuid,
  createHistoricalRebuild,
  isMainGenerationActive: isMemoryWorkBlocked,
});
const trashGcProgressStore = createTauriTrashGcProgressStore();

const studioRewriteActivity = {
  subscribeActivity(listener) {
    const event = 'auto-rewrite-studio:rewrite-activity';
    globalThis.addEventListener?.(event, listener);
    return () => globalThis.removeEventListener?.(event, listener);
  },
};
const checkpoints = backendClient.maintenance ? createCheckpointWorker({
  context: contextProvider, session, coordinator: identityCoordinator, enabled: settings.isEnabled,
  blocked: () => ttTiming?.opening() || storageManagement.getActivityState().busy || session.getActivityState().busy
    || isGenerating() || v3MemoryRuntime.hasForegroundStorageActivity() || foundationRuntime.hasStudioBlockingActivity()
    || globalThis[Symbol.for('st.auto-rewrite-studio.runtime')]?.hasRewriteWork?.(contextProvider().chat) || tuiqiaoActivity.probe(),
}) : null;
const storageManagement = createStorageManagement({
  isMaintenanceBusy: () => isGenerating() || v3RecallRuntime.getActivityState().busy
    || v3MemoryRuntime.getActivityState().busy || peopleWorkspaceRuntime.getActivityState().busy,
  trashGcProgressStore,
  isTrashGcForegroundBusy: () => Boolean(ttTiming?.opening() || (trashGcProgressStore && (session.getActivityState().busy
    || foundationRuntime.hasStudioBlockingActivity() || v3MemoryRuntime.hasForegroundStorageActivity()))),
  isStudioRewriteBusy: () => Boolean(globalThis.__TAURITAVERN__ &&
    (globalThis[Symbol.for('st.auto-rewrite-studio.runtime')]?.hasRewriteWork?.(contextProvider().chat) || tuiqiaoActivity.probe())),
  client: backendClient,
  store: foundationStore,
  session,
  hostAdapter,
  settings,
  memoryRuntime: v3MemoryRuntime,
  foundationRuntime,
  vectorRuntime: vectorIndex,
  activitySources: [checkpoints, session, vectorIndex, foundationRuntime, v3RecallRuntime, peopleWorkspaceRuntime, timeRuntime, chatMemoryManagement, studioRewriteActivity, tuiqiaoActivity],
  isEnabled: () => settings.isEnabled(),
  isBusy: () => {
    const memory = v3MemoryRuntime.getActivityState(), management = chatMemoryManagement.getState();
    return Boolean(checkpoints?.busy() || memoryTransfer?.getState().active || vectorIndex.getState().active || management.workBusy || management.status === 'deleting' || timeRuntime.getActivityState().active || memory.qianshiHistoryActive);
  },
});
memoryTransfer = createMemoryTransfer({
  client: backendClient,
  sanitizerOptions,
  session,
  hostAdapter,
  pluginVersion,
  freshUuid: newUuid,
  captureCalendar: chatId => chatId ? storyCalendarProvider(chatId) : null,
  readStoredCalendar: chatId => settings.get().storyCalendars[chatId] ?? null,
  persistCalendar: persistStoryCalendar,
  isBusy: () => isGenerating() || [session, foundationRuntime, v3MemoryRuntime, v3RecallRuntime,
    peopleWorkspaceRuntime, vectorIndex, timeRuntime, chatMemoryManagement, storageManagement]
    .some(runtime => runtime.getActivityState().busy),
  quiesce: async () => {
    v3MemoryRuntime.invalidate();
    foundationRuntime.invalidate();
    v3RecallRuntime.invalidate('memoryTransfer');
    v3RecallRuntime.clearCurrent();
    peopleWorkspaceRuntime.invalidate();
    vectorIndex.abortAll();
    await Promise.all([timeRuntime.stop(), autoHideController.stop()]);
  },
  onSettled: async ({ streaming = false } = {}) => {
    echoWorkspaceStore.invalidate();
    const result = await session.prepare({ entryPoint: 'memoryTransfer' });
    if (result.status !== 'ready' || streaming) return;
    await v3MemoryRuntime.refreshStatus();
    await peopleWorkspaceRuntime.refresh({ refreshMemory: false });
    await timeRuntime.refreshStatus({ force: true });
  },
});
const studioActivitySources = [
  ['chat-session', session], ['recall', v3RecallRuntime], ['foundation', foundationRuntime],
  ['qianyu-save', qianyuRuntime], ['story-time', timeRuntime], ['people-workspace', peopleWorkspaceRuntime], ['vector-index', vectorIndex],
  ['chat-memory-management', chatMemoryManagement], ['storage-management', storageManagement],
  ['memory-transfer', memoryTransfer],
];
const publicMemoryBridgeMount = installPublicMemoryBridge({
  session,
  store: foundationStore,
  hostAdapter,
  foundationRuntime,
  memoryRuntime: v3MemoryRuntime,
  peopleRuntime: peopleWorkspaceRuntime,
  recallRuntime: v3RecallRuntime,
  beginRewriteSave: rewriteSave.begin,
  studioRewriteBlocker: target => {
    const rewriting = tuiqiaoActivity.probe(target);
    let reason;
    const result = readStudioRewriteBlocker(target, {
      currentHost: hostAdapter.snapshot(),
      memoryRuntime: v3MemoryRuntime,
      parkedReply: (budget, host) => rewriteSave.parked(budget, target, host),
      timeRuntime: rewriting ? timeRuntime : undefined, tuiqiao: rewriting,
      compactClient,
      onBlocked: source => { reason = source; },
      otherActivity: (waits = []) => studioActivitySources.find(([, source]) => {
        if (source === timeRuntime && rewriting) return false;
        if (source === vectorIndex && vectorIndex.isIncrementalOnly?.() === true) return false;
        if (source.getStudioRewriteWaits) {
          const pending = source.getStudioRewriteWaits();
          if (!pending) return true;
          waits.push(...pending);
          return false;
        }
        return source.hasStudioBlockingActivity?.() ?? source.getActivityState?.().busy === true;
      })?.[0],
    });
    ttTiming?.rewriteProbe?.(result ? reason ?? 'unknown' : null, tuiqiaoActivity.sequence(), rewriting);
    return result;
  },
  isEnabled: settings.isEnabled,
  sanitizerOptions,
  identityProjectionProvider,
  readWorldInfoProvider: async () => {
    const catalog = await scanWorldInfo(contextProvider(), {
      bindings: hostAdapter.getWorldInfoBindings(),
      complete: true,
      strict: true,
      includeCatalog: false,
      filterBookNames: names => sourcePermissions.filterWorldInfoSources(names.map(sourceName => ({ sourceName }))).map(source => source.sourceName),
    });
    return { status: 'ready', worldbook: catalog.entries.map(entry => ({
      uid: entry.key,
      comment: entry.comment,
      keys: [...entry.primaryKeys, ...entry.secondaryKeys],
      content: entry.content,
      constant: entry.constant,
      position: null,
    })) };
  },
});
const publicQianshiBridgeMount = installPublicQianshiBridge({ memoryRuntime: v3MemoryRuntime });
globalThis.addEventListener?.('beforeunload', publicMemoryBridgeMount.cleanup, { once: true });
globalThis.addEventListener?.('beforeunload', publicQianshiBridgeMount.cleanup, { once: true });
globalThis.addEventListener?.('beforeunload', autoHideController.dispose, { once: true });
globalThis.addEventListener?.('beforeunload', inlineRenderer.destroy, { once: true });
globalThis.addEventListener?.('beforeunload', storageManagement.dispose, { once: true });
globalThis.qqj_v3_recall_interceptor = (coreChat, contextSize, abort, type) => timeStudioKnotsStep(contextProvider().chat,
  'recall', () => v3RecallRuntime.intercept(coreChat, contextSize, abort, type), { generationType: type });
const setAllEnabled = async enabled => {
  ttTiming?.bind(enabled);
  const diagnosticRevisionAtStart = pluginLifecycleFailureRevision;
  refreshStoryClock({ announce: true });
  if (!enabled) {
    checkpoints?.dispose();
    const stopped = await Promise.allSettled([
      () => inlineRenderer.setEnabled(false), () => autoHideController.stop(), () => timeRuntime.stop(),
      () => peopleWorkspaceRuntime.setEnabled(false), () => v3RecallRuntime.setEnabled(false),
      () => v3MemoryRuntime.setEnabled(false), () => lifecycle?.setEnabled(false),
    ].map(stop => { try { return stop(); } catch (error) { return Promise.reject(error); } }));
    for (const result of stopped) if (result.status === 'rejected') console.warn('[qianqianjie] 停止辅助任务失败', result.reason);
    clearPluginLifecycleFailureIfUnchanged(diagnosticRevisionAtStart);
    return stopped[5].value ?? stopped[6].value;
  }
  checkpoints?.bind();
  inlineRenderer.setEnabled(true);
  if (localRecallDiagnosticsAvailable) void privateRecallDiagnostics.start();
  const lifecycleResult = await lifecycle?.setEnabled(enabled);
  await v3RecallRuntime.setEnabled(enabled);
  clearPluginLifecycleFailureIfUnchanged(diagnosticRevisionAtStart);
  return lifecycleResult;
};
const pluginUpdates = createPluginUpdates({ moduleUrl: import.meta.url, extensionTypes: () => extensionTypes, noticePath: updateNoticePath, headers: getRequestHeaders });
const pluginActivity = createPluginActivity([session, v3RecallRuntime, foundationRuntime, v3MemoryRuntime, timeRuntime, peopleWorkspaceRuntime, vectorIndex, chatMemoryManagement, storageManagement, memoryTransfer, compactClient, vectorApi, pluginUpdates]);
const qianchuangWorldInfoProvider = async ({chatId,organize=false}) => {
  const isCurrent=()=>chatId && session.identity().chatId===chatId;
  const stale=()=>Object.assign(new Error('当前聊天已变化。'),{code:'CHAT_SESSION_STALE'});
  if(!isCurrent())throw stale();
  const context=contextProvider(),macros={user:context.name1??'',char:context.name2??''};
  const characterCardSources=organize?await captureQianchuangCharacterSources(context,session.identity().characterLocator):[];
  const catalog=await scanWorldInfo(context,{bindings:hostAdapter.getWorldInfoBindings(),complete:true,strict:true,includeCatalog:false,
    filterBookNames:names=>sourcePermissions.filterWorldInfoSources(names.map(sourceName=>({sourceName}))).map(source=>source.sourceName)});
  if(!isCurrent())throw stale();
  const candidates=await createWorldInfoSourceCandidates(catalog);
  if(!isCurrent())throw stale();
  return {chatId,candidates:sourcePermissions.filterCandidates({chatId,candidates}),macros,...(organize?{characterCardSources}:{})};
};
ui = bootstrap({
  userAvatarProvider: () => user_avatar ? getUserAvatar(user_avatar) : null,
  moduleUrl: import.meta.url,
  activity: pluginActivity,
  pluginUpdates,
  renderUpdateMarkdown: text => DOMPurify.sanitize(new showdown.Converter().makeHtml(text), { FORBID_TAGS: ['img', 'iframe', 'object', 'embed', 'style', 'form'], FORBID_ATTR: ['style'] }),
  renderAssistantMarkdown: createQianyuMarkdownRenderer({ showdown, DOMPurify }),
  sanitizeMapSvg: svg => DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } }),
  settings,
  apiTools,
  vectorApi,
  vectorIndex,
  onPluginEnabledChange: setAllEnabled,
  onPluginEnableFailure: (error, phase) => recordPluginLifecycleFailure(error, error?.qqjDiagnosticPhase ?? phase),
  onStoryClockChange: options => refreshStoryClock({ ...options, announce: options?.readOnly !== true }),
  onAutoHideChange: options => autoHideController.applySettings(options),
  onTimeEvolutionChange: async () => { await timeRuntime.stop(); await timeRuntime.runBatch(); },
  calendarContextProvider,
  onCalendarChange: async ({ chatId, calendar }) => {
    let normalized = normalizeStoryCalendar(calendar);
    if (!normalized) throw new Error('特殊年请填写不含数字的纪年名称，例如启航。');
    const owner = session.identity();
    if (!chatId || owner?.chatId !== chatId || owner.hostChatId && owner.hostChatId !== hostAdapter.snapshot().chatId) throw new Error('当前聊天已变化，请重新设置历法。');
    const state = v3MemoryRuntime.getActivityState();
    if (memoryTransfer.getState().active || state.memoryWorkBusy || state.activeExtraction || state.activeCse || state.qianshiHistoryActive || timeRuntime.getActivityState().active) throw new Error('请等当前记忆任务完成后再设置历法。');
    const live = normalized.axis && currentAxis(chatId,owner.hostChatId);
    if (normalized.axis && !sameAxis(live,normalized)) {
      throw new Error('构画历法已变化，请重新确认。');
    }
    const {storyCalendars:previous,storyCalendarArchives:archives={}} = settings.get();
    const switched = switchCalendar(previous[chatId],normalized,archives[chatId]);
    normalized = switched.calendar;
    if (normalized.activeYear == null || Boolean(normalized.axis)!==Boolean(previous[chatId]?.axis) || normalized.months!==previous[chatId]?.months) {
      normalized = captureCalendarYears(normalized,live,hostContext().chat,{history:true,referenceTags:settings.get().storyClockReferenceTags});
    }
    const kept = {...archives};
    if (Object.keys(switched.archives).length) kept[chatId] = switched.archives;
    else delete kept[chatId];
    try { settings.update({storyCalendars:{...previous,[chatId]:normalized},storyCalendarArchives:kept},{observeSaveFailure:true}); }
    catch(error) { settings.update({storyCalendars:previous,storyCalendarArchives:archives}); throw error; }
    // 更新本地计算缓存，不启动旧楼提取或时间 API。
    timeRuntime.invalidate();
    await timeRuntime.refreshStatus({ force: true });
  },
  timeRuntime,
  subscribeSettingsChange: handler => {
    const currentHost = hostContext(), eventName = currentHost?.eventTypes?.SETTINGS_UPDATED;
    if (!eventName || !currentHost?.eventSource?.on) return () => {};
    currentHost.eventSource.on(eventName, handler);
    return () => currentHost.eventSource.removeListener?.(eventName, handler);
  },
  subscribeDialogContextChange: handler => {
    const currentHost = hostContext();
    const eventName = currentHost?.eventTypes?.CHAT_CHANGED;
    if (!eventName || !currentHost?.eventSource?.on) return () => {};
    currentHost.eventSource.on(eventName, handler);
    return () => currentHost.eventSource.removeListener?.(eventName, handler);
  },
  isSevenDaysLedgerInjectionEnabled,
  sourcePermissions,
  v3FoundationRuntime: v3MemoryRuntime,
  v3RecallRuntime,
  peopleWorkspaceRuntime,
  qianchuangWorldInfoProvider,
  qianyuRuntime,
  chatMemoryManagement,
  storageManagement,
  memoryTransfer,
  hostDownload,
  sessionStateProvider: () => session.getState(),
  pluginDiagnosticProvider: () => pluginLifecycleFailure,
  prepareSession: () => session.prepare({ entryPoint: 'memoryManagement' }),
  rewriteActivity: tuiqiaoActivity,
  backendDiagnosticProvider: detail => ({ ...backendClient.getDiagnosticSnapshot(), ...(ttTiming && {
    timing: { ...ttTiming.snapshot(detail), automaticScan: storageManagement.getAutomaticScanDiagnostic?.() },
  }), coreCache: {
    ...(coreRecordCache?.getStats?.() ?? { available: false }), enabled: Boolean(coreRecordCache),
  } }),
  pluginVersion,
  inlineRenderer,
  enableFab: true,
});
lifecycle = createPluginLifecycle({
  session,
  aborters: [taskRouter, apiTools, peopleTaskRouter, peopleWorkspaceRuntime, qianyuRuntime, vectorIndex, vectorApi],
  contextAborters: [taskRouter, apiTools, qianyuRuntime, vectorIndex, vectorApi],
  isEnabled: settings.isEnabled,
  getUi: () => ui,
  onPrepared: async ({ result, isCurrent, explicitEnable }) => {
    if (!isCurrent() && !explicitEnable) return;
    await v3MemoryRuntime.start({ explicitEnable, targetIdentity: explicitEnable ? result.identity : null,
      ...(result.branchPrepared === true ? { reconcileFoundation: true } : {}) });
    if (!isCurrent()) return;
    await peopleWorkspaceRuntime.refresh({ refreshMemory: false });
  },
  onDiagnostic: (error, phase) => {
    if (error) recordPluginLifecycleFailure(error, phase);
    else if (phase === 'identityPrepare' && pluginLifecycleFailure?.phase === 'identityPrepare') clearPluginLifecycleFailure();
  },
});
void (async () => {
  const diagnosticRevisionAtStart = pluginLifecycleFailureRevision;
  try {
    const host = hostContext();
    for (const name of ['MESSAGE_RECEIVED','MESSAGE_EDITED','MESSAGE_SWIPED']) {
      const event = host?.eventTypes?.[name];
      if (event) host.eventSource?.on?.(event,index => observeCalendarYear({
        newFloor:name === 'MESSAGE_RECEIVED',
        messageIndex:index,
      }));
    }
    ttTiming?.bind(settings.isEnabled());
    lifecycle.bind({ eventSource: host?.eventSource, eventTypes: host?.eventTypes });
    if (settings.isEnabled()) checkpoints?.bind();
    v3MemoryRuntime.bind({ eventSource: host?.eventSource, eventTypes: host?.eventTypes });
    v3RecallRuntime.bind({ eventSource: host?.eventSource, eventTypes: host?.eventTypes });
    timeRuntime.bind({ eventSource: host?.eventSource, eventTypes: host?.eventTypes, foundationRuntime });
    for (const name of ['CHAT_CHANGED', 'GENERATION_STARTED']) {
      const eventName = host?.eventTypes?.[name];
      if (eventName) host?.eventSource?.on?.(eventName, () => {
        if (name === 'GENERATION_STARTED') observeCalendarYear();
        else inspectedCalendarChat = null;
        refreshStoryClock();
      });
    }
    refreshStoryClock({ announce: true });
    inlineRenderer.setEnabled(settings.isEnabled());
    const start = async () => {
      try {
        const preference = connectSoloPreference();
        if (preference) {
          globalThis.addEventListener?.('beforeunload', preference.dispose, { once:true });
          void preference.refresh();
        }
        storageManagement.requestDuplicateCheck?.();
        await lifecycle.start();
        clearPluginLifecycleFailureIfUnchanged(diagnosticRevisionAtStart);
      } catch (error) {
        recordPluginLifecycleFailure(error, 'startup');
        console.warn('[qianqianjie] 身份或后端数据准备失败', error);
      }
    };
    // APP_READY会向后加载的扩展回放；回调不让宿主等待千千结的后台准备。
    if (host?.eventTypes?.APP_READY && typeof host?.eventSource?.once === 'function') {
      host.eventSource.once(host.eventTypes.APP_READY, () => { void start(); });
    } else void start();
  } catch (error) {
    recordPluginLifecycleFailure(error, 'startup');
    console.warn('[qianqianjie] 身份或后端数据准备失败', error);
  }
})();
