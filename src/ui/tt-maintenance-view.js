import { isSoloChat, selectedChat, selectChat, soloHost, soloSyncStatus } from '../solo-target.js';
const mib = bytes => (bytes / 1048576).toFixed(2) + ' MiB';
const title = '废弃聊天记忆清理';
const resetErrors = {
  QQJ_TT_RESET_TABLES: 'R01 · 无法列出千千结存储表',
  QQJ_TT_RESET_BLOBS: 'R02 · TT 无法核对表内的二进制文件',
  QQJ_TT_RESET_KEYS: 'R03 · 无法列出记忆或到期索引文件',
  QQJ_TT_RESET_HASH: 'R04 · 无法计算文件清单或记录校验值',
  QQJ_TT_RESET_OWNER: 'R05 · 找不到可读取的记录来确认聊天归属',
  QQJ_TT_RESET_MARKER: 'R06 · 无法列出回收站清理进度',
  QQJ_TT_RESET_DIALOG: 'R07 · 无法打开重置确认窗口',
  QQJ_TT_RESET_UNVERIFIED: 'R08 · 文件类型或记录归属不匹配',
};
const ownershipErrors = {
  table: 'R08-1 · 存储表名异常',
  blob: 'R08-2 · 表内含有二进制文件或无法确认文件类型',
  keys: 'R08-3 · 文件名异常或重复',
  page: 'R08-4 · 合并文件结构异常',
  record: 'R08-5 · 无法识别记录格式',
  address: 'R08-6 · 记录归属与存储地址不一致',
  identity: 'R08-7 · 聊天身份格式异常',
};
const preservedText = count => count ? '已保留 ' + count + ' 个非聊天文件，查看占用时仍会计入。' : '';
function resetFailure(error) {
  const detail = error?.code === 'QQJ_TT_RESET_UNVERIFIED' ? ownershipErrors[error.detail] : null;
  const reason = detail ?? resetErrors[error?.code] ?? 'R09 · 无法完成重置前检查';
  return reason + '，未删除文件。请保持暂停同步，重新加载 TT 后重试。若仍失败，请反馈提示编号。';
}
export function createMaintenanceView({ manager, element, confirmImpl, promptImpl }) {
  if (!manager.maintenance) return null;
  const section = element('section', 'qqj-maintenance');
  const actions = element('div', 'settings-actions');
  const output = element('div', 'qqj-maintenance-list');
  const duplicates = element('p', 'settings-hint');
  const status = element('p', 'settings-result');
  status.setAttribute('role', 'status');
  let task, report, busy = false, choiceBusy = false, chatId, rememberedFloors, home = false, pending = false;
  const selection = new Set();
  function button(label, handler, danger = false) {
    const b = element('button', danger ? 'danger-action' : 'secondary-action', label);
    b.type = 'button'; b.addEventListener('click', handler);
    return b;
  }
  const scan = button('核对聊天与占用', () => start('scan'));
  const details = button('查看各聊天明细', () => start('scan', true));
  const pack = button('整理同步文件', () => start('compact'));
  const erase = button('永久删除所选', () => start('delete'), true);
  const eraseActions = element('div', 'settings-actions');
  const resetActions = element('div', 'settings-actions');
  const stop = button('停止', () => task?.abort());
  const wipe = button('重置本机千千结存储', () => start('reset'), true);
  const warning = element('p', 'settings-hint', '仅用于从备份或另一台设备重新拉取。重置会清空本机所有聊天的千千结记忆，包括现存聊天。');
  const local = element('div', 'settings-actions');
  const hint = element('p', 'settings-hint');
  const choose = button('加速当前聊天及新分支', () => changeTarget(chatId));
  const off = button('关闭聊天加速', () => changeTarget(null));
  function changeTarget(id) {
    const state = manager.getState();
    if (!chatId || home || choiceBusy || pending || task || state.ttHome || state.chatId !== chatId) return;
    if (!selectChat(id)) hint.textContent = '本机无法保存选择。';
    else showChoice();
  }
  function showChoice() {
    if (!soloHost() || home || !chatId) {
      if (local.parentNode) { local.remove(); hint.remove(); }
      return;
    }
    const selected = selectedChat();
    const blocked = choiceBusy || !!task || pending;
    const active = isSoloChat(chatId);
    choose.disabled = blocked || active;
    off.disabled = blocked || !selected;
    const count = Number.isSafeInteger(rememberedFloors) ? '当前聊天已记忆 ' + rememberedFloors + ' 层。' : '';
    hint.textContent = count + (selected === chatId ? '已选择当前聊天。' : active ? '已继承原聊天的加速选择。' : selected ? '已选择另一聊天，重新选择会替换原聊天及其分支。' : '未开启。')
      + (active ? '' : '建议记忆达到 500 层或已感到卡顿时开启。')
      + (soloSyncStatus() === 'error' ? '加速偏好同步读写失败，当前沿用本机选择。'
        : '选择、继承和关闭会随 TT 扩展存储同步。同步后重新打开面板即可读取。');
    if (!local.parentNode) section.append(hint, local);
  }
  eraseActions.append(erase);
  resetActions.append(wipe);
  local.append(choose, off);
  actions.append(scan, details, pack, stop);
  section.append(element('strong', '', 'TT 同步文件整理与' + title),
    element('p', 'settings-hint', '新增小记录会自动合并写入。手动整理仅处理旧散文件。同步前请将所有设备升级到兼容版本。清理只核对本机，请先备份、暂停同步并确认其他设备没有独有聊天。'),
    duplicates, actions, status, output, eraseActions, warning, resetActions);
  function controls() {
    showChoice();
    scan.disabled = !!task || pending || (!home && busy);
    details.hidden = !home || !report?.summaryOnly;
    details.disabled = scan.disabled;
    pack.disabled = busy || !!task || pending;
    resetActions.hidden = wipe.hidden = warning.hidden = !home;
    wipe.disabled = !home || pack.disabled;
    stop.hidden = !task;
    eraseActions.hidden = erase.hidden = home || !report?.rows.some(row => row.selectable);
    erase.disabled = home || pack.disabled || !selection.size;
    erase.textContent = '永久删除所选（' + selection.size + '）';
  }
  function clear() {
    report = null; selection.clear(); output.replaceChildren(); status.textContent = '';
  }
  function render() {
    const rows = report.rows.slice().sort((a, b) => Number(b.selectable) - Number(a.selectable) || b.bytes - a.bytes);
    status.textContent = '千千结记录及到期索引的清单估计占 ' + mib(report.manifest) + '（不含可选哈希）。共 '
      + report.files + ' 个文件，含到期索引 ' + report.expiryFiles + ' 个，合并文件 ' + report.pages
      + ' 个。' + (report.usageOnly ? '首页仅统计占用，不判定废弃聊天。'
        : report.verified ? '可选 ' + rows.filter(row => row.selectable).length + ' 个未匹配存档。' : '身份或记录未核对完整，禁止删除。')
      + (report.summaryOnly ? '按文件名估算，后台写入时数量可能变化。查看各聊天明细需读取记录，耗时较长。' : '容量按记录估算。')
      + (report.summaryOnly ? '共享目录中的非聊天文件也会计入。' : '') + '不代表整个 TT 同步清单大小。';
    let offset = 0;
    function next() {
      for (const row of rows.slice(offset, offset + 30)) {
        const label = element('label', 'qqj-maintenance-item');
        const info = element('span');
        info.append(element('strong', '', row.name || '未登记聊天名'),
          element('small', '', row.id),
          element('small', '', (row.reason || '本机未匹配') + ' · ' + row.count + ' 条 · ' + row.files + ' 文件 · 约 ' + mib(row.bytes)
            + ' · 清单约 ' + (row.entryBytes / 1024).toFixed(1) + ' KiB' + (row.updated ? ' · ' + row.updated.slice(0, 10) : '')));
        const box = element('input'); box.type = 'checkbox'; box.checked = false; box.disabled = !row.selectable;
        box.addEventListener('change', () => {
          if (!row.selectable || pending || task) { box.checked = selection.has(row.id); return; }
          if (box.checked) selection.add(row.id); else selection.delete(row.id);
          controls();
        });
        label.append(box, info); output.append(label);
      }
      offset += 30;
      if (offset < rows.length) {
        const more = button('继续显示', () => { more.remove(); next(); });
        output.append(more);
      }
    }
    next();
  }
  async function confirmReset({ step, files, chats, recovered, preserved }) {
    if (step === 1) return confirmImpl({
      title: '重置本机千千结存储（1/2）',
      body: '涉及本机 ' + chats + ' 个聊天存档，共 ' + files + ' 个文件。现存和废弃聊天的记忆、回收站、向量索引及身份绑定都会永久删除。'
        + (recovered ? '其中 ' + recovered + ' 个存档有记录无法读取，已通过其他记录或聊天元数据核实归属。' : '')
        + (preserved ? '另有 ' + preserved + ' 个非聊天文件将保留。' : '')
        + '保留聊天正文、同步配对、插件设置和其他插件数据。请暂停同步，确认另一端或备份可用。',
      confirmText: '已暂停同步并确认有备份', cancelText: '取消',
    });
    const answer = await promptImpl({
      title: '永久清空本机记忆（2/2）',
      body: '此操作无法撤销。请确认这是要重新拉取数据的设备，切勿在保留原件的设备上操作。输入「重置」继续。',
      placeholder: '重置', confirmText: '永久清空本机记忆', cancelText: '取消',
      validate: value => value === '重置' ? '' : '请输入“重置”或取消。',
    });
    return answer === '重置';
  }
  async function start(action, detailed = false) {
    const usage = home && action === 'scan';
    if (task || pending || (busy && !usage) || (action === 'reset' && !home)) return;
    const selected = [...selection];
    if (action === 'delete' && (home || !selected.length)) return;
    const controller = new AbortController();
    task = controller;
    const live = () => task === controller && !controller.signal.aborted;
    try {
      if (action === 'compact' || action === 'delete') {
        pending = true; controls();
        const items = report?.rows.filter(row => selection.has(row.id)) ?? [];
        const ok = await confirmImpl(action === 'compact' ? {
          title: '整理 TT 同步文件',
          body: '将本机各聊天的小记录和到期索引合并，读回一致后移除散文件。请先备份，暂停同步，并把所有设备升级到本版或兼容版本。旧版无法读取合并记录。',
          confirmText: '已备份，开始整理', cancelText: '取消',
        } : {
          title: '永久删除所选记忆',
          body: items.map(row => (row.name || '未登记') + ' · ' + row.id).join('\n') + '\n共 ' + items.length
            + ' 个存档，约 ' + mib(items.reduce((sum, row) => sum + row.bytes, 0))
            + '。含这些存档的回收站版本，无法恢复。不会删除聊天正文。请确认其他设备不再需要这些记忆。',
          confirmText: '确认永久删除', cancelText: '取消',
        });
        if (!ok || !live()) return;
      }
      pending = false;
      clear(); controls();
      const phase = { scan: usage ? (detailed ? '正在读取聊天明细' : '正在统计本机占用') : '正在核对聊天',
        compact: '正在整理文件', delete: '正在复核并删除', reset: '正在核对本机千千结存储' }[action];
      status.textContent = phase + '…';
      const result = await manager.maintenance(action, { selected, signal: controller.signal, summaryOnly: usage && !detailed,
        confirmReset: async info => live() && await confirmReset(info) === true && live(),
        onProgress: count => {
          if (live()) status.textContent = action === 'reset' ? '正在重置，已清空 ' + count + ' 张表。请勿退出。'
            : phase + ' · 已处理 ' + count + ' 项';
        } });
      if (live()) {
        if (action === 'scan') { report = result; render(); }
        else if (action === 'reset') status.textContent = result.cancelled ? '已取消重置，未删除文件。'
          : !result.cleared ? '本机没有需要重置的千千结存储文件。' + preservedText(result.preserved)
            : '重置完成，已清除 ' + result.cleared + ' 个文件。' + preservedText(result.preserved)
              + '请从有完整记忆的设备单向拉取，完成后重新加载 TT。请勿反向覆盖。';
        else status.textContent = (action === 'compact' ? '整理完成，减少 ' + result.reduced + ' 个同步文件。'
          : '已永久删除 ' + result.deleted + ' 个存档的记忆。') + '请重新核对占用。';
      }
    } catch (error) {
      const reason = error?.code === 'QQJ_TT_RESET_INCOMPLETE' ? '重置未完成，部分文件可能已删除。请保持暂停同步，重新执行重置。'
        : controller.signal.aborted ? '已停止。'
        : error?.code === 'QQJ_TT_RESET_UNSUPPORTED' ? '当前 TT 缺少按表重置接口，未删除文件。'
        : error?.code === 'QQJ_TT_RESET_CHANGED' ? '确认期间存储已变化，未删除文件。请暂停同步后重试。'
        : error?.code === 'QQJ_STORAGE_BUSY' ? '有其他任务正在运行，请等它结束后重试。'
        : error?.code === 'QQJ_STORAGE_CHAT_CHANGED' ? '已切换聊天或离开首页，请重新操作。'
        : error?.code === 'QQJ_STORAGE_STOPPED' ? '已停止。'
        : error?.code === 'QQJ_STORAGE_CHAT_REQUIRED' || error?.code?.startsWith?.('CHAT_SESSION_')
          ? '当前聊天身份未就绪，请返回首页整理或等待聊天加载完成。'
          : action === 'reset' ? resetFailure(error)
          : '文件读取或校验未通过，请暂停同步、核对备份后重试。';
      if (task === controller) status.textContent = reason + (action === 'compact' || action === 'delete' ? '已完成的部分会保留。' : '');
    } finally {
      if (task === controller) { task = null; pending = false; controls(); }
    }
  }
  function reset() { task?.abort(); task = null; pending = false; clear(); controls(); }
  return { reset, refreshChoice: showChoice, mount(page, state, blocked) {
    if (chatId !== state.chatId || home !== !!state.ttHome) {
      reset(); chatId = state.chatId; home = !!state.ttHome;
    }
    scan.textContent = home ? '查看本机占用' : '核对聊天与占用';
    const result = state.duplicateReport;
    duplicates.textContent = !result ? '重新加载或返回前台后，空闲时自动核对重复散文件。'
      : result.failed ? '自动去重未完成，请在同步结束后重新加载。'
        : '最近一次自动去重移除 ' + result.removed + ' 个相同副本。'
          + (result.conflicts || result.skipped ? '有 ' + result.conflicts + ' 个冲突，' + result.skipped
            + ' 张表未完成核验。已保留疑似冲突的文件，请暂停同步并核对备份。' : '');
    rememberedFloors = state.rememberedFloors;
    busy = blocked || state.busy;
    // Choosing a local preference never reruns an in-flight read-only scan.
    choiceBusy = state.busy || (blocked && state.status !== 'scanning');
    controls(); page.append(section);
  } };
}
