import { createQianyuView } from './ui/qianyu-view.js';
import { createPanel } from './ui/panel.js';
import { createFab } from './ui/fab.js';
import { installWandEntry } from './ui/wand-entry.js';
import { createSourcePermissionView } from './ui/source-permission-view.js';
import { createV3FoundationView } from './ui/v3-foundation-view.js';
import { createPeopleProfilesView } from './ui/people-profiles-view.js';
import { createQianshiTimelineView } from './ui/qianshi-timeline-view.js';
import { createStorageManagementView } from './ui/storage-management-view.js';
import { createMemoryTransferView } from './ui/memory-transfer-view.js';
import { createDialogManager } from './ui/dialog.js';

// Map geometry and icon shapes are only needed while the 千窗 view is open.
function createDeferredQianchuangView(options) {
  let view=null, loading=null, target=null, epoch=0;
  return {
    mount(node){target=node;view?.mount(node);},
    async activate(){
      const current=++epoch;
      if(!view){
        loading??=import('./ui/qianchuang-view.js').then(module=>module.createQianchuangView(options)).catch(error=>{loading=null;throw error;});
        const loaded=await loading;
        if(current!==epoch||!target)return {status:'stale'};
        if(!view){view=loaded;view.mount(target);}
      }
      return view.activate();
    },
    deactivate(){epoch++;view?.deactivate();},
  };
}

export function bootstrap({
  settings,
  activity,
  apiTools,
  vectorApi,
  vectorIndex,
  pluginUpdates,
  renderUpdateMarkdown,
  renderAssistantMarkdown,
  sanitizeMapSvg,
  onPluginEnabledChange,
  onStoryClockChange,
  subscribeSettingsChange,
  onAutoHideChange,
  onTimeEvolutionChange,
  calendarContextProvider,
  onCalendarChange,
  timeRuntime,
  subscribeDialogContextChange,
  isSevenDaysLedgerInjectionEnabled,
  sourcePermissions,
  v3FoundationRuntime,
  v3RecallRuntime,
  peopleWorkspaceRuntime,
  qianchuangWorldInfoProvider,
  qianyuRuntime,
  userAvatarProvider,
  chatMemoryManagement,
  storageManagement,
  memoryTransfer,
  hostDownload,
  sessionStateProvider,
  prepareSession,
  rewriteActivity,
  backendDiagnosticProvider,
  pluginDiagnosticProvider,
  onPluginEnableFailure,
  pluginVersion,
  moduleUrl,
  inlineRenderer,
  sourcePermissionViewFactory = createSourcePermissionView,
  v3FoundationViewFactory = createV3FoundationView,
  peopleProfilesViewFactory = createPeopleProfilesView,
  qianshiTimelineViewFactory = createQianshiTimelineView,
  qianchuangViewFactory = createDeferredQianchuangView,
  qianyuViewFactory = createQianyuView,
  storageManagementViewFactory = createStorageManagementView,
  memoryTransferViewFactory = createMemoryTransferView,
  documentRef = globalThis.document,
  panelFactory = createPanel,
  fabFactory = createFab,
  wandInstaller = installWandEntry,
  dialogFactory = createDialogManager,
  enableFab = false,
} = {}) {
  if (!documentRef) return { show() {}, refresh() {}, setEnabled() {} };
  const existing = documentRef.getElementById?.('qqj-panel-host');
  if (existing?.__qqjInstance) return existing.__qqjInstance;
  const sourcePermissionView = sourcePermissions
    ? sourcePermissionViewFactory({ permissions: sourcePermissions, documentRef })
    : null;
  let panel, fab;
  const dialog = dialogFactory({ documentRef, $: globalThis.jQuery ?? globalThis.$, subscribeContextChange: subscribeDialogContextChange });
  if (dialog?.host) (documentRef.documentElement ?? documentRef.body).append(dialog.host);
  const foundationView = v3FoundationViewFactory({ runtime: v3FoundationRuntime, recallRuntime: v3RecallRuntime, vectorRuntime: vectorIndex, onOpenVectorSettings: () => panel?.openVectorSettings?.(), peopleRuntime: peopleWorkspaceRuntime, timeRuntime, memoryManagement: chatMemoryManagement, sessionStateProvider, prepareSession, rewriteActivity, backendDiagnosticProvider, pluginDiagnosticProvider, pluginVersion, documentRef, confirmImpl: options => dialog.confirm(options), chooseImpl: options => dialog.choose?.(options) ?? null, infoImpl: options => dialog.info(options), customImpl: options => dialog.custom(options), cancelDialogImpl: () => dialog.cancelTop?.() });
  const peopleProfilesView = peopleProfilesViewFactory({ runtime: peopleWorkspaceRuntime, sessionStateProvider, prepareSession, documentRef, dialog });
  const qianshiTimelineView = qianshiTimelineViewFactory({ runtime: v3FoundationRuntime, documentRef, dialog, calendarContextProvider });
  const qianchuangView = qianchuangViewFactory({ runtime: v3FoundationRuntime, settings, sessionStateProvider, prepareSession, dialog, moduleUrl, userAvatarProvider, sanitizeMapSvg, documentRef });
  const qianyuView = qianyuRuntime ? qianyuViewFactory({ runtime: qianyuRuntime, renderAssistantMarkdown, documentRef, confirmImpl: options=>dialog.confirm(options) }) : null;
  const storageManagementView = storageManagementViewFactory({ manager: storageManagement, documentRef,
    confirmImpl: options => dialog.confirm(options), promptImpl: options => dialog.prompt(options) });
  const syncAppearance = value => {
    fab?.setAppearance?.(value); inlineRenderer?.setAppearance?.(value);
    const current = settings?.get?.();
    inlineRenderer?.setVisibility?.({ recall: current?.inlineRecallVisible, memory: current?.inlineMemoryVisible, echo: current?.threadEchoEnabled });
  };
  let pluginEnabled = settings?.isEnabled?.() !== false;
  const enabled = () => pluginEnabled;
  const open = async event => {
    if (!enabled()) {
      panel.show(event?.currentTarget || event?.target || documentRef.activeElement);
      return panel.setEnabled(false);
    }
    try {
      const result = await panel.show(event?.currentTarget || event?.target || documentRef.activeElement);
      if (result?.status === 'disabled') panel.showStatus('千千结已关闭');
    } catch {
      panel.showStatus('当前聊天暂时无法建立稳定身份。');
    }
  };
  panel = panelFactory({
    settings,
    apiTools,
    vectorApi,
    vectorIndex,
    pluginUpdates,
    renderUpdateMarkdown,
    v3FoundationView: foundationView,
    peopleProfilesView,
    qianshiTimelineView,
    qianchuangView,
    qianyuView,
    storageManagementView,
    memoryTransferViewFactory: memoryTransfer ? options => memoryTransferViewFactory({ ...options, runtime: memoryTransfer, documentRef, hostDownload, confirmImpl: options => dialog.confirm(options) }) : null,
    sourcePermissionView,
    onPluginEnabledChange,
    onPluginEnableFailure,
    onStoryClockChange,
    subscribeSettingsChange,
    onAutoHideChange,
    onTimeEvolutionChange,
    calendarContextProvider,
    onCalendarChange,
    isSevenDaysLedgerInjectionEnabled,
    dialog,
    onFabShowChange: () => syncFabVisibility(),
    onAppearanceChange: syncAppearance,
    documentRef,
  });
  panel.host.hidden = true;
  documentRef.body.append(panel.host);
  const toggle = event => panel.host.hidden ? open(event) : panel.close();
  fab = (enableFab || typeof documentRef.createElement !== 'function')
    ? fabFactory({ onClick: toggle, documentRef, windowRef: documentRef.defaultView ?? globalThis })
    : { host: null };
  const fabShown = () => settings?.get?.().fabShow !== false;
  const syncFabVisibility = () => { if (fab?.host?.style) fab.host.style.display = enabled() && fabShown() ? '' : 'none'; };
  if (fab.host) {
    fab.host.style ||= {};
    syncFabVisibility();
    documentRef.body.append(fab.host);
  }
  const applyActivity = value => { fab?.setBusy?.(value.busy); panel.setActivity?.(value); foundationView.setActivity?.(value); };
  applyActivity(activity?.getState?.() ?? { busy: false, copy: '' });
  const releaseActivity = activity?.subscribe?.(applyActivity);
  syncAppearance(panel.syncAppearance?.());
  wandInstaller(open);
  const instance = {
    ...panel,
    disposeActivity: () => releaseActivity?.(),
    fab,
    dialog,
    show: open,
    setEnabled(value) {
      pluginEnabled = value === true;
      panel.setEnabled(pluginEnabled);
      syncFabVisibility();
    },
    async refresh() {
      if (panel.host.hidden || !enabled()) return { status: enabled() ? 'closed' : 'disabled' };
      return panel.refresh();
    },
  };
  panel.host.__qqjInstance = instance;
  return instance;
}
