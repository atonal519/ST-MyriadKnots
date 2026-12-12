const COPIES = Object.freeze({
  readingBranch: '正在读取分支资料', preparingBranch: '正在整理分支资料', copyingBranch: '正在复制分支记忆', copyingPeople: '正在复制人物资料', copyingTime: '正在复制时间资料', readingVectors: '正在读取向量索引', copyingVectors: '正在复制向量索引', committingBranch: '正在保存分支入口', savingBranchChat: '正在保存分支聊天',
  preparing: '正在准备记忆', migrating: '正在搬家', capturing: '正在读取资料', loading: '正在读取资料', source: '正在读取资料',
  checkingIndexes: '正在核对楼层索引', inspecting: '正在核验记忆', validating: '正在核验记忆', reconciling: '正在同步楼层', syncing: '正在同步记忆',
  checkingFloor: '正在核对本楼', extracting: '正在提取摘要', analyzingCse: '正在分析人物状态', analyzing: '正在分析人物状态',
  selecting: '正在选取记忆', generating: '正在整理人物资料', generatingAvatar: '正在生成头像', building: '正在整理向量索引',
  committing: '正在保存记忆', sealing: '正在保存记忆', revising: '正在保存记忆', revisingCse: '正在保存人物状态',
  savingProfile: '正在保存人物资料', savingSelection: '正在保存人物选择', savingAvatar: '正在保存人物头像',
  deleting: '正在删除记忆', deletingPerson: '正在删除人物', qianshiHistory: '正在补齐千事', qianshiRejudge: '正在整理千事', organizingPlaces: '正在整理地点', cleaning: '正在清理存储', scanning: '正在读取存储',
  trashGc: '正在检查回收站', checking: '正在检查更新', updating: '正在更新插件', request: '正在请求资料',
});

// 活动直接来自已有任务/Promise 的生命周期，不登记任务，也不驱动业务。
export function createActivitySignal(read) {
  const listeners = new Set();
  return Object.freeze({
    getActivityState: read,
    subscribeActivity(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    notifyActivity() { const value = read(); for (const listener of listeners) try { listener(value); } catch { /* display only */ } },
  });
}

export function createPluginActivity(sources = []) {
  const listeners = new Set();
  const read = () => {
    const active = sources.map(source => source.getActivityState?.()).filter(state => state?.busy === true);
    const backgroundPhase = active.find(state => state.background === true)?.phase;
    const states = active.filter(state => state.background !== true);
    const phase = states[0]?.phase ?? null;
    let copy = states.length ? COPIES[phase] ?? '千千结正在处理' : '';
    if (phase === 'checkingIndexes' && Number.isSafeInteger(states[0]?.messageIndex)) copy = `正在核对第 ${states[0].messageIndex} 楼的楼层索引`;
    if (['copyingBranch', 'copyingVectors'].includes(phase) && Number.isSafeInteger(states[0].completed) && Number.isSafeInteger(states[0].total)) copy += `：${states[0].completed}/${states[0].total} ${phase === 'copyingBranch' ? '份资料' : '份'}`;
    const trashGc = phase === 'trashGc' ? { scanned: states[0].scanned ?? 0, deleted: states[0].deleted ?? 0 } : null;
    if (trashGc) copy += ` · 已查 ${trashGc.scanned} 项，清理 ${trashGc.deleted} 项`;
    return Object.freeze({ busy: states.length > 0, phase, copy, ...(trashGc ? { trashGc: Object.freeze(trashGc) } : {}), ...(backgroundPhase ? { backgroundPhase } : {}) });
  };
  let state = read();
  const publish = () => {
    const next = read();
    if (next.busy === state.busy && next.phase === state.phase && next.copy === state.copy && next.backgroundPhase === state.backgroundPhase) return;
    state = next;
    for (const listener of listeners) try { listener(state); } catch { /* display only */ }
  };
  const releases = sources.map(source => (source.subscribeActivity ?? source.subscribe)?.call(source, publish)).filter(Boolean);
  return Object.freeze({ getState: () => state, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    dispose() { for (const release of releases) release(); listeners.clear(); } });
}
