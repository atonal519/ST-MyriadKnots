import { connectionKey, createSettingsKit, sameConnectionAddress } from './kit.js';
import { normalizeVectorConfig, usesNativeXfyunProxy, VECTOR_DEFAULT_MODEL, VECTOR_DEFAULT_URL } from '../../vector-api.js';
import { publicErrorMessage } from '../../public-error.js';

// 向量配置独立保存；旧显式预设在保存前持续生效，用户保存后复制配置并解除共享引用。
export function createVectorApiSettings({ settings, vectorApi, vectorIndex, documentRef = globalThis.document, open = false, onToggle, confirmImpl } = {}) {
  const { element, field, button, subDrawer } = createSettingsKit(documentRef);
  const { drawer: node, body } = subDrawer({ title: '向量配置', id: 'qqj-settings-vector-api', open, onToggle });
  node.classList.add('qqj-vector-api-settings');
  const savedConfig = () => {
    const value = settings.get();
    const config = value.vectorPresetId
      ? settings.sharedPresets().find(preset => preset.id === value.vectorPresetId) ?? {}
      : { url: value.vectorUrl, key: value.vectorKey, model: value.vectorModel };
    return { url: String(config.url ?? '').trim() || VECTOR_DEFAULT_URL, key: String(config.key ?? '').trim(), model: String(config.model ?? '').trim() || VECTOR_DEFAULT_MODEL };
  };
  let current = savedConfig();
  const enabled = element('input'); enabled.type = 'checkbox'; enabled.checked = settings.get().vectorEnabled === true;
  enabled.setAttribute('aria-label', '开启向量召回');
  const enabledRow = element('label', 'setting-switch qqj-vector-enable');
  enabledRow.append(element('span', '', '开启向量召回'), enabled);
  const url = element('input', 'settings-input'); url.value = current.url; url.placeholder = VECTOR_DEFAULT_URL;
  const key = element('input', 'settings-input'); key.type = 'password';
  const model = element('input', 'settings-input'); model.value = current.model; model.placeholder = VECTOR_DEFAULT_MODEL;
  const xfyunHint = element('p', 'settings-hint qqj-vector-xfyun-hint', '讯飞 MaaS 模型名请手动填写。请先开启“向量召回”，再点“测试”。该地址尚未授权时，TauriTavern 2.5.0 及以上版本会弹出系统授权窗口。SillyTavern/Luker 需开启 CORS 代理并重启。');
  const syncXfyunHint = () => { xfyunHint.hidden = !usesNativeXfyunProxy(url.value); };
  url.addEventListener('input', syncXfyunHint);
  const result = element('p', 'settings-result');
  const progress = element('p', 'settings-result qqj-vector-progress');
  let testing = false, confirming = false, disposed = false;
  const updateKeyHint = () => { key.placeholder = current.key && sameConnectionAddress(url.value, current.url) ? '已保存，留空保持不变' : '输入向量 API Key'; };
  url.addEventListener('input', updateKeyHint);
  function refresh() {
    const next = savedConfig();
    // A typed key belongs to the visible draft address, even if a shared
    // preset changes in another editor.
    if (!key.value.trim() && url.value === current.url) url.value = next.url;
    if (model.value === current.model) model.value = next.model;
    current = next;
    enabled.checked = settings.get().vectorEnabled === true;
    updateKeyHint(); syncXfyunHint(); sync();
  }
  const draft = () => {
    refresh();
    const address = url.value.trim() || VECTOR_DEFAULT_URL;
    return { url: address, key: connectionKey(current, address, key.value), model: model.value.trim() || VECTOR_DEFAULT_MODEL };
  };
  const saveConfig = () => {
    const config = draft(), previous = current;
    settings.update({ vectorEnabled: enabled.checked, vectorPresetId: '', vectorUrl: config.url, vectorKey: config.key, vectorModel: config.model });
    url.value = config.url; model.value = config.model; key.value = ''; refresh();
    return ['url', 'key', 'model'].some(name => config[name] !== previous[name]);
  };
  enabled.addEventListener('change', () => {
    settings.update({ vectorEnabled: enabled.checked }); vectorIndex?.abortAll(); sync();
  });
  const save = button('保存', 'secondary-action', () => {
    try { if (saveConfig()) vectorIndex?.abortAll(); }
    catch (error) { result.textContent = publicErrorMessage(error, { fallback: '向量设置未保存。' }); result.className = 'settings-result error'; return; }
    result.textContent = '向量设置已应用，酒馆正在后台保存。'; result.className = 'settings-result success';
  });
  const test = button('测试', 'secondary-action', async () => {
    if (test.disabled) return;
    testing = true; sync(); result.textContent = '正在测试…'; result.className = 'settings-result';
    try { const config = draft(); if (!enabled.checked) return; await vectorApi.embed(normalizeVectorConfig(config), ['连接测试']); result.textContent = '连接成功'; result.className = 'settings-result success'; }
    catch (error) { result.textContent = publicErrorMessage(error, { fallback: '向量连接测试失败，请重试。' }); result.className = 'settings-result error'; }
    finally { testing = false; sync(); }
  });
  async function runBuild(full) {
    result.textContent = ''; result.className = 'settings-result';
    try {
      draft(); if (!enabled.checked) return;
      const outcome = await (full ? vectorIndex.rebuild({ saveConfiguration: saveConfig }) : vectorIndex.build({ saveConfiguration: saveConfig }));
      if (outcome?.status === 'busy') result.textContent = '索引任务正在运行，请等它结束后再建立。';
    }
    catch (error) { if (!vectorIndex.getState().error) { result.textContent = publicErrorMessage(error, { fallback: '索引建立失败，请重试。' }); result.className = 'settings-result error'; } }
  }
  const build = button('建立索引', 'secondary-action', () => { if (!build.disabled) return runBuild(false); });
  const rebuild = button('全部重建', 'secondary-action', async () => {
    if (rebuild.disabled) return;
    confirming = true; sync();
    try {
      const chatId = vectorIndex.getCurrentChatId?.();
      const confirmed = await confirmImpl({ title: '全部重建当前聊天的向量索引？',
        body: '将重新读取已记忆楼层的当前正文，所有片段都会重新发送给向量 API，可能产生费用。摘要和人物记忆保持不变。',
        note: '重建完成后才替换旧索引。中途取消或失败，再次重建会从头开始。',
        confirmText: '全部重建', cancelText: '取消' });
      if (!confirmed || disposed || !enabled.checked || vectorIndex.getState().active || vectorIndex.getState().updating) return;
      if (chatId !== vectorIndex.getCurrentChatId?.()) {
        result.textContent = '已切换聊天，请在目标聊天重新确认。'; result.className = 'settings-result'; return;
      }
      await runBuild(true);
    } catch (error) {
      result.textContent = publicErrorMessage(error, { fallback: '当前聊天尚未准备好，请稍后再试。' });
      result.className = 'settings-result error';
    } finally { confirming = false; if (!disposed) sync(); }
  });
  const cancel = button('取消', 'secondary-action', () => vectorIndex?.abortAll({ userInitiated: true }));
  const actions = element('div', 'settings-actions qqj-vector-actions'); actions.append(save, test, build, rebuild, cancel);
  function sync() {
    const state = vectorIndex?.getState(), busy = state?.active === true || state?.status === 'building';
    build.disabled = !enabled.checked || busy || confirming || !vectorIndex;
    rebuild.disabled = build.disabled || state?.updating === true || typeof vectorIndex?.rebuild !== 'function' || !confirmImpl;
    test.disabled = !enabled.checked || testing || !vectorApi;
    cancel.hidden = !busy;
    const diagnostic = state?.buildDiagnostic;
    const counts = diagnostic && Number.isSafeInteger(diagnostic.reusedChunks) && Number.isSafeInteger(diagnostic.newChunks)
      ? ` · 本轮复用 ${diagnostic.reusedChunks} · 新算 ${diagnostic.newChunks}` : '';
    const saved = !state?.rebuilding && state?.total > 0 && diagnostic?.errorCode !== 'VECTOR_SOURCE_CHANGED' ? `本轮已核对 ${state.completed}/${state.total} 段，可继续` : '';
    progress.textContent = busy ? state.total > 0
      ? `${state.rebuilding ? '正在全部重建' : state.background ? '后台补齐，已核对' : counts ? '正在核对并续建' : '建立中'} ${state.completed}/${state.total}${counts}`
      : state.background ? '正在读取已建索引…' : '正在读取原文…'
      : state?.error ? `${diagnostic?.status === 'cancelled' ? '已取消。' : state.error}${saved ? ` ${saved}` : ''}${counts}`
      : state?.status === 'ready' ? `${state.total > 0 ? `已索引 ${state.total} 个片段` : '当前没有可索引的原文。'}${counts}`
      : '';

    progress.className = `settings-result qqj-vector-progress${state?.error ? ' error' : state?.status === 'ready' && !busy ? ' success' : ''}`;
    progress.hidden = !progress.textContent;
  }
  body.append(enabledRow, field('URL', url), field('Key', key), field('模型', model), xfyunHint,
    element('p', 'settings-hint', '仅处理当前聊天。首次建库或中断续建用「建立索引」，后续新楼自动补齐。修改旧楼正文后，可用「全部重建」按当前正文重新计算所有向量。'), actions, result, progress);
  updateKeyHint(); syncXfyunHint(); sync();
  // 订阅属于设置界面；切页只释放监听，返回恢复运行时进度，不取消后台任务。
  const releaseProgress = vectorIndex?.subscribe(() => sync());
  return { node, refresh, dispose() { disposed = true; releaseProgress?.(); } };
}
