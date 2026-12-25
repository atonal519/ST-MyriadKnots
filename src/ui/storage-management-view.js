import { refreshSoloPreference, watchSoloPreference } from '../solo-target.js';
import { publicErrorMessage } from '../public-error.js';
import { createMaintenanceView } from './tt-maintenance-view.js';

const mib = bytes => `${(Math.max(0, Number(bytes) || 0) / (1024 * 1024)).toFixed(2)} MiB`;
const countAndSize = value => `${value?.count ?? 0} 条 · 约 ${mib(value?.bytes)}`;

export function createStorageManagementView({
  manager,
  promptImpl = () => null,
  documentRef = globalThis.document,
  confirmImpl = options => globalThis.confirm?.(`${options?.title ?? '请确认'}\n\n${options?.body ?? ''}`) === true,
} = {}) {
  if (!manager || ['getState', 'scan', 'cleanup', 'collectExpiredTrash', 'setAutoEnabled', 'subscribe'].some(name => typeof manager[name] !== 'function')) {
    throw new TypeError('存储管理视图 manager 无效');
  }
  if (!documentRef?.createElement) throw new TypeError('存储管理视图 documentRef 无效');
  let container = null, active = false, epoch = 0, unsubscribe = null, feedback = '', feedbackTone = '';
  const element = (tag, className = '', value = '') => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (value !== '') node.textContent = value;
    return node;
  };
  const maintenance = createMaintenanceView({ manager, element, confirmImpl, promptImpl });
  const metric = (label, value) => {
    const row = element('div', 'qqj-storage-row');
    row.append(element('span', '', label), element('strong', '', value));
    return row;
  };
  const statusCopy = state => {
    if (state.status === 'scanning') return state.scanned
      ? `正在读取当前聊天的后端记录，已处理 ${state.scanned} 条…` : '正在读取当前聊天的后端记录…';
    if (state.status === 'cleaning') return '正在安全清理旧版本，请勿切换聊天…';
    if (state.status === 'uninitialized') return '当前聊天尚未建立千千结基础数据，没有可清理的旧版本。';
    if (state.status === 'notReady') return '当前存档暂不能核对，请稍后刷新。';
    if (state.error) return publicErrorMessage(state.error, { fallback: '存储统计或清理暂时未完成，请稍后刷新。' });
    if (!state.stats) return maintenance ? '需要查看当前聊天的详细统计时，请点「刷新统计」。切换加速无需读取全部记忆。' : '展开后读取存储统计，不修改数据。';
    return '统计已刷新，占用大小为估算值。';
  };
  function render(state = manager.getState()) {
    if (!active || !container) return;
    const page = element('div', 'qqj-storage-management');
    if (maintenance && state.ttHome) {
      page.append(element('p', 'settings-hint', '首页可查看本机占用、整理同步文件。若要永久删除废弃记忆，请打开已有记忆的单人聊天并重新核对。'));
      maintenance.mount(page, state, ['checking', 'running'].includes(state.trashGc?.status));
      container.replaceChildren(page);
      return;
    }
    page.append(element('p', 'settings-hint', '旧版本清理仅针对本聊天；回收站记录保留 30 天，到期后在空闲时自动分批清理，完整检查后 24 小时内不重扫。'));
    const trashGc = state.trashGc ?? {};
    const trashActive = state.status === 'trashGc' || ['checking', 'running'].includes(trashGc.status);
    const trashProgress = `已查 ${trashGc.scanned ?? 0} 项，清理 ${trashGc.deleted ?? 0} 项`;
    const status = element('p', `settings-result${state.error && !trashActive ? ' error' : ''}`,
      trashActive ? `正在检查回收站 · ${trashProgress}` : statusCopy(state));
    status.setAttribute?.('role', 'status');
    page.append(status);
    if (state.stats) {
      const grid = element('div', 'qqj-storage-grid');
      grid.append(
        metric('总记录', countAndSize(state.stats.total)),
        metric('当前有效基础数据', countAndSize(state.stats.active)),
        metric('可清理的旧版本', countAndSize(state.stats.cleanup)),
        metric('其他保留资料', countAndSize(state.stats.retained)),
      );
      page.append(grid);
      const details = element('details', 'qqj-storage-breakdown');
      const summary = element('summary', '', '查看基础数据明细');
      const body = element('div', 'qqj-storage-breakdown-body');
      for (const [key, label] of [['story', '摘要与楼层'], ['people', '人物与状态'], ['runtime', '运行、检查点与索引']]) {
        body.append(metric(label, `有效 ${countAndSize(state.stats.breakdown.active[key])} · 旧版 ${countAndSize(state.stats.breakdown.cleanup[key])}`));
      }
      details.append(summary, body); page.append(details);
    }
    const toggle = element('label', 'setting-switch qqj-storage-auto');
    const input = element('input'); input.type = 'checkbox'; input.checked = state.autoEnabled === true;
    input.disabled = trashActive || ['scanning', 'cleaning'].includes(state.status) || (!state.autoEnabled && !state.stats);
    toggle.append(input, element('span', '', '自动清理旧版本'));
    input.addEventListener('change', () => {
      try {
        manager.setAutoEnabled(input.checked);
        feedback = input.checked ? '自动清理已开启。' : '自动清理已关闭。'; feedbackTone = 'success';
      } catch (error) {
        input.checked = !input.checked;
        feedback = publicErrorMessage(error, { fallback: '自动清理设置未能保存。' }); feedbackTone = 'error';
      }
      render(manager.getState());
    });
    page.append(toggle, element('p', 'settings-hint', '全局默认开启；每新增 10 个稳定 AI 楼检查一次。无引用旧文件达到 100 条或约 8 MiB 才清理，忙碌时延后。'));
    if (state.autoPending) page.append(element('p', 'settings-result', '已到检查节点；当前有千千结任务在运行，自动检查会在空闲后继续。'));
    const trashCopy = trashActive ? '' : trashGc.status === 'unsupported' ? '当前存储后端尚不支持回收站清理，请更新后端后重试。'
      : trashGc.status === 'pending' ? `回收站检查已暂停，将在空闲时继续。${trashProgress}。`
        : trashGc.status === 'partial' ? `回收站部分清理：${trashProgress}，${trashGc.failed ?? 0} 项未完成。`
          : trashGc.status === 'error' ? publicErrorMessage(trashGc.error, { fallback: '回收站检查未完成，可手动重试。' })
            : trashGc.status === 'completed' ? `回收站检查完成：${trashProgress}。` : '';
    if (trashCopy) page.append(element('p', `settings-result${['partial', 'error', 'unsupported'].includes(trashGc.status) ? ' error' : ''}`, trashCopy));
    const actions = element('div', 'settings-actions');
    const refresh = element('button', 'secondary-action', '刷新统计'); refresh.type = 'button';
    const clean = element('button', 'danger-action', '清理旧版本'); clean.type = 'button';
    const trashClean = element('button', 'secondary-action', '清理到期回收站'); trashClean.type = 'button';
    refresh.disabled = trashActive || ['scanning', 'cleaning'].includes(state.status);
    clean.disabled = trashActive || state.busy || !state.stats || (state.stats.cleanup?.count ?? 0) === 0 || state.status !== 'ready';
    trashClean.disabled = refresh.disabled || state.busy;
    refresh.addEventListener('click', async () => {
      feedback = ''; feedbackTone = '';
      try { await manager.scan({ panel:true }); }
      catch (error) { feedback = publicErrorMessage(error, { fallback: '刷新统计失败，请稍后重试。' }); feedbackTone = 'error'; }
      render(manager.getState());
    });
    clean.addEventListener('click', async () => {
      const mine = epoch;
      const confirmed = await Promise.resolve(confirmImpl({
        title: '清理当前聊天的后台旧版本',
        body: '删除已失效的后台旧版本，不可恢复。有效摘要、双丝网、人物资料、时间事项和聊天正文保留。',
        confirmText: '确认清理', cancelText: '取消',
      }));
      if (!active || mine !== epoch) return;
      if (!confirmed) { feedbackTone = ''; feedback = '已取消清理。'; render(manager.getState()); return; }
      feedback = ''; feedbackTone = '';
      try {
        const result = await manager.cleanup();
        feedbackTone = result.status === 'completed' ? 'success' : ['partial', 'error'].includes(result.status) ? 'error' : '';
        if (result.status === 'uninitialized' || result.status === 'notReady') feedback = statusCopy(result);
        else if (result.status === 'completed') feedback = result.deletedCount || result.convergedCount
          ? `清理完成：删除 ${result.deletedCount} 条${result.convergedCount ? `，另有 ${result.convergedCount} 条已由其他操作移除` : ''}。`
          : '当前已没有可清理的旧版本。';
        else if (result.status === 'stale') feedback = `已安全删除 ${result.deletedCount} 条，但当前版本在清理期间发生变化；请刷新后核对。`;
        else feedback = `${result.deletedCount > 0 ? `部分完成：已删除 ${result.deletedCount} 条。` : '清理未完成。'}${result.remainingCount > 0 ? `仍有 ${result.remainingCount} 条可清理。` : ''}${result.error ? ` ${publicErrorMessage(result.error, { fallback: '部分记录删除失败。' })}` : '请刷新统计后重试。'}`;
      } catch (error) { feedback = publicErrorMessage(error, { fallback: '清理未完成，请刷新后重试。' }); feedbackTone = 'error'; }
      render(manager.getState());
    });
    trashClean.addEventListener('click', async () => {
      const mine = epoch;
      const confirmed = await Promise.resolve(confirmImpl({
        title: '清理到期回收站记录',
        body: '永久删除已超过保留期限的千千结回收站记录；当前记录与未到期回收站记录保留。',
        confirmText: '清理到期记录', cancelText: '取消',
      }));
      if (!active || mine !== epoch) return;
      if (!confirmed) { feedbackTone = ''; feedback = '已取消回收站清理。'; render(manager.getState()); return; }
      feedback = ''; feedbackTone = '';
      try {
        const result = await manager.collectExpiredTrash();
        feedbackTone = result.status === 'completed' ? 'success' : ['partial', 'error', 'unsupported'].includes(result.status) ? 'error' : '';
        if (result.status === 'unsupported') feedback = '当前存储后端尚不支持回收站清理，请更新后端后重试。';
        else if (result.status === 'completed') feedback = `回收站检查完成：已查 ${result.scanned} 项，清理 ${result.deleted} 项。`;
        else if (result.status === 'pending') feedback = '当前有千千结任务运行，回收站检查会在空闲后继续。';
        else if (result.status === 'partial') feedback = `回收站部分清理：已查 ${result.scanned} 项，清理 ${result.deleted} 项，${result.failed} 项未完成。`;
        else feedback = publicErrorMessage(result.error, { fallback: '回收站检查未完成，可手动重试。' });
      } catch (error) { feedback = publicErrorMessage(error, { fallback: '回收站清理未完成，可稍后重试。' }); feedbackTone = 'error'; }
      render(manager.getState());
    });
    actions.append(refresh, clean, trashClean); page.append(actions);
    const result = element('p', `settings-result${state.error ? ' error' : feedback && feedbackTone ? ` ${feedbackTone}` : ''}`, feedback);
    result.setAttribute?.('role', 'status'); page.append(result);
    if (state.status === 'maintenance') input.disabled = refresh.disabled = true;
    maintenance?.mount(page, state, refresh.disabled);
    container.replaceChildren(page);
  }
  function mount(target) { container = target; render(manager.getState()); return target; }
  let stopChoice;
  async function activate() {
    active = true; const mine = ++epoch;
    unsubscribe?.(); unsubscribe = manager.subscribe(state => render(state));
    render(manager.getState());
    if (maintenance) {
      stopChoice?.();
      stopChoice = watchSoloPreference(() => maintenance.refreshChoice());
      void refreshSoloPreference();
      return manager.getState();
    }
    try { if (!manager.getState().ttHome) await manager.scan(); }
    catch { /* manager state contains the public failure */ }
    if (active && mine === epoch) {
      manager.requestDuplicateCheck?.();
      render(manager.getState());
    }
    return manager.getState();
  }
  function deactivate() { manager.stopPanelScan?.(); stopChoice?.(); stopChoice = null; active = false; epoch += 1; maintenance?.reset(); unsubscribe?.(); unsubscribe = null; }
  return Object.freeze({ mount, activate, deactivate });
}
