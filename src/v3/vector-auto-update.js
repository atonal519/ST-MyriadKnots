const stableSnapshotKey = (state, config, getSourceKey, account) => {
  if (!state || state.status !== 'ready' || state.memorySnapshotStatus !== 'ready' || state.memorySyncStatus !== 'idle'
    || state.memoryWorkBusy || state.activeExtraction || state.qianshiHistoryActive || typeof state.chatId !== 'string' || !state.chatId || !config) return null;
  const targetKey = state.chatId;
  const sourceKey = getSourceKey();
  if (sourceKey === null) return null;
  // The attempt signature is process-local. Keep a large source string
  // verbatim after one complete JSON array. The tagged prefix cannot equal
  // a legacy JSON signature, and the array fixes the suffix boundary.
  const signature = typeof sourceKey === 'string' && sourceKey.length >= 65536
    ? 'raw:' + JSON.stringify([account, targetKey, null, config]) + sourceKey
    : JSON.stringify([account, targetKey, sourceKey, config]);
  return { targetKey, signature, sourceKey, account,
    targetIdentity: Object.freeze({ chatId: state.chatId }),
    config: structuredClone(config) };
};

// Keep only the committed target identity and source signature; the reader rechecks that target before use.
export function createVectorAutoUpdater({ memoryRuntime, vectorRuntime, ttTiming,
  configProvider, accountHandleProvider = () => '', isEnabled = () => true, isMainGenerationActive = () => false } = {}) {
  if (typeof memoryRuntime?.subscribe !== 'function' || typeof memoryRuntime.getVectorScheduleKey !== 'function'
    || typeof vectorRuntime?.updateIncrementally !== 'function') return Object.freeze({ dispose() {}, refresh() {} });
  const getSourceKey = () => memoryRuntime.getVectorScheduleKey();
  const pending = new Map();
  let lastAttemptedKey = null, runningTask = null, draining = false, disposed = false;
  const configSignature = () => { try { return JSON.stringify([accountHandleProvider(), configProvider()]); } catch { return null; } };
  let observedConfig = configSignature();
  const nextTask = () => pending.values().next().value ?? null;
  const drain = async () => {
    if (draining || disposed || isMainGenerationActive()) return;
    draining = true;
    try {
      while (pending.size && !disposed && !isMainGenerationActive()) {
        const [targetKey, task] = pending.entries().next().value;
        pending.delete(targetKey);
        if (task.account !== accountHandleProvider() || task.signature === lastAttemptedKey || task.signature === runningTask?.signature) continue;
        const vectorState = vectorRuntime.getState?.();
        if (vectorState?.active || vectorState?.updating) { pending.set(targetKey, task); return; }
        runningTask = task;
        const result = await vectorRuntime.updateIncrementally(task);
        runningTask = null;
        if (result?.status === 'busy') { pending.set(targetKey, task); return; }
        // Readiness gates can clear on a later committed notification; real failures stay deduplicated.
        if (!['notReady', 'disabled', 'cancelled'].includes(result?.status)) lastAttemptedKey = task.signature;
      }
    } finally { runningTask = null; draining = false; }
  };
  const schedule = (state, manual = false) => {
    if (disposed || !isEnabled()) return;
    let config;
    try { config = configProvider(); } catch { return; }
    const finishScan = ttTiming?.vectorScan?.(state?.chatId);
    const task = stableSnapshotKey(state, config, getSourceKey, accountHandleProvider());
    if (!task) return;
    finishScan?.();
    // 手动建立已经处理本轮来源和配置。只有后续不同的稳定快照才补齐。
    if (manual) {
      pending.delete(task.targetKey);
      lastAttemptedKey = task.signature;
      return;
    }
    if (task.signature === lastAttemptedKey || task.signature === runningTask?.signature) return;
    pending.set(task.targetKey, task);
    void drain();
  };
  const releaseMemory = memoryRuntime.subscribe(schedule);
  const releaseVector = vectorRuntime.subscribe?.(state => {
    if (state?.cancelled === true && state.userCancelled === true) {
      const task = runningTask ?? nextTask();
      if (task) {
        if (pending.get(task.targetKey)?.signature === task.signature) pending.delete(task.targetKey);
        lastAttemptedKey = task.signature;
      }
      return;
    }
    const nextConfig = configSignature();
    if (state?.manualBuildStarted === true || nextConfig !== observedConfig) {
      observedConfig = nextConfig;
      schedule(memoryRuntime.getState?.(), state?.manualBuildStarted === true);
      return;
    }
    if (pending.size) void drain();
  });
  schedule(memoryRuntime.getState?.());
  return Object.freeze({ dispose() {
    disposed = true; pending.clear();
    try { releaseMemory?.(); } catch { /* teardown must not interrupt plugin shutdown */ }
    try { releaseVector?.(); } catch { /* teardown must not interrupt plugin shutdown */ }
  }, refresh() { schedule(memoryRuntime.getState?.()); } });
}
