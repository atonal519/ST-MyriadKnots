// This file receives only fixed counters, phase names and relative timings.
// No chat, request, API options, raw errors or receipt is retained by a send.
const numbers = (src, keys) => Object.fromEntries(keys
  .filter(key => Number.isFinite(src?.[key]) && src[key] >= 0).map(key => [key, src[key]]));
export const swipeGates = Object.freeze({
  same:'记忆版本与检查点一致', advanced:'保存后记忆版本已推进，按最新快照核验',
  budget:'上下文或预算变化', target:'末条回复或用户位置不符', identity:'存档或叙事代次变化',
  root:'未取得可核对的当前记忆快照', certificate:'不适用多批模型回执重算',
});
export const swipeChecks = Object.freeze({
  directory:'时间目录不完整', root:'核验快照与当前记忆不符', target:'回复位置或前文不符',
  bound:'回复已绑定楼层', stable:'回复已稳定', invalid:'追加的时间批次未通过核验',
  revision:'目录修订不在可核验范围', record:'记录顺序或修订不符', run:'末批任务状态或范围不符',
  noRun:'缺少末批任务记录', review:'末批为手动或复查任务', deleting:'目录有待清理记录',
  automatic:'自动提取完成，已核对原选时间记录', completed:'末批变更记录不完整', partial:'末批任务仅部分完成', unfinished:'末批未确认完成',
  signature:'末批签名与任务不符', range:'末批截止楼与任务不符',
  material:'末批含事项变化或人工修订', body:'末批阅读来源未通过核验',
  cached:'复用已核验的同一轮快照', exact:'按原目录核验', append:'已核对新增阅读记录',
});
export function describeSwipe(row) {
  return [Object.hasOwn(swipeGates,row.swipeGate) && swipeGates[row.swipeGate],
    Object.hasOwn(swipeChecks,row.swipeCheck) && swipeChecks[row.swipeCheck],
    row.swipeScope==='matched'?'原回执引用核对一致':row.swipeScope==='different'?'原回执引用或选材条件已变':'']
    .filter(Boolean).join('，');
}
export const receiptPhaseLabels = Object.freeze({
  receiptCheck: '回执校验', receiptSummary: '摘要修订', receiptIdentity: '人物与地点', receiptState: '状态修订',
  receiptTime: '时间核验', receiptSources: '来源复核', receiptFilter: '千事过滤及提交准备',
});
const recallPhases = ['input', 'source', 'history', 'semantic', 'fragments', 'characters', 'candidates', 'model', 'parse', 'selection', 'background', 'verify', ...Object.keys(receiptPhaseLabels)];
const queryPhases = ['configIdentity', 'indexLoad', 'eligibility', 'queryCache', 'queryRequest', 'scoring', 'witnessVerification'];
const recallKeys = ['inputMs', 'sourceMs', 'selectorMs', 'commitMs', 'commitBodyMatchMs', 'commitAuxiliaryMs', 'receiptMs', 'totalMs'];
const prepareKeys = ['identityMs', 'rootMs', 'prepareMs', 'readMs', 'projectionMs', 'totalMs'];
const allowed = (value, list) => list.includes(value) ? value : 'unknown';

// One callback per actual root read, even when a projection retries. Do not
// consult latestRootRead here: a different client operation can replace it.
const rootLabels = { source: '来源', commit: '提交', recheck: '再次核验', rebound: '替换后核验', receipt: '回执', projection: '投影' };
export function trackRecallRoot(send, phase, attempt, clock) {
  const closed = () => send.interceptorEndMs != null || send.cutoffMs != null || (send.attempts?.length ?? 0) >= attempt;
  if (closed() || !Object.hasOwn(rootLabels, phase) || !Number.isSafeInteger(attempt) || attempt < 1) return;
  return trackRoot(send, { phase, attempt }, closed, clock);
}

export function trackOpeningRoot(open, closed, clock) {
  if (!closed()) return trackRoot(open, { phase: 'open' }, closed, clock);
}

// Preserve the queue in front of this root even after a later request
// replaces latestRootRead. Copy bounded classes only, never record keys.
const queueKinds = ['read', 'rootRead', 'batchRead', 'put', 'batchPut', 'maintenance'];
function openingQueue(ahead) {
  const first = ahead.first;
  const queue = {
    counts: numbers(ahead.counts, queueKinds),
    first: { kind: allowed(first.kind, queueKinds), phase: allowed(first.phase, ['queued', 'dequeued', 'webLock', 'entered', 'leaving']),
      ...numbers(first, ['phaseMs']) },
  };
  if (ahead.readTypes) queue.readTypes = numbers(ahead.readTypes,
    ['time', 'peopleWorkspace', 'binding', 'floor', 'floorMemory', 'index', 'entity', 'stateDelta', 'checkpoint', 'run', 'baseline', 'currentState', 'unknown']);
  if (Array.isArray(ahead.batches)) queue.batchSources = ahead.batches.slice(0, 4).map(batch =>
    allowed(batch?.source, ['foundation', 'open', 'commit', 'time', 'vectorQuery', 'vectorUpdate', 'vectorCopy', 'transfer', 'listing']));
  return queue;
}

function trackRoot(send, info, closed, clock) {
  const rows = send.rootReads ??= [];
  if (rows.length >= 8) { send.omittedRoots = (send.omittedRoots ?? 0) + 1; return; }
  const row = { ...info, pending: 'start' };
  rows.push(row);
  let queued, lock, native, returned, validating;
  return (step, ms, detail) => {
    if (closed() || !row.pending) return;
    if (step === 'validate') { validating = clock(); row.pending = 'validate'; return; }
    if (step === 'done') {
      if (validating != null) row.validateMs = Math.max(0, Math.round(clock() - validating));
      delete row.pending;
      return;
    }
    if (!Number.isFinite(ms) || ms < 0 || row.storageMs != null) return;
    const since = start => Math.max(0, ms - start);
    if (step === 'start' && Number.isSafeInteger(detail)) row.requestId = detail;
    if (step === 'queued') {
      queued = ms; row.pending = 'queue';
      if (info.phase === 'open' && detail?.first) row.queueAtStart = openingQueue(detail);
    }
    if (step === 'dequeued' && queued != null) { row.queueMs = since(queued); row.pending = 'dispatch'; }
    if (step === 'pairedPeople') {
      row.pairedPeople = true;
      row.peopleJoin = lock != null ? 'waiting' : 'active';
    }
    if (step === 'webLock') { lock = ms; row.pending = 'lock'; }
    if (step === 'entered') {
      if (lock != null) row.lockMs = since(lock);
      row.pending = 'dispatch';
    }
    if (step === 'nativeStart') { native = ms; row.pending = 'native'; }
    if (step === 'nativeEnd' && native != null) { row.nativeMs = since(native); returned = ms; row.pending = 'return'; }
    if (step === 'timer') { row.timeoutAt = row.pending; row.timeoutMs = ms; }
    if (step === 'settled') {
      row.storageMs = ms;
      if (returned != null) row.returnMs = since(returned);
      row.pending = 'settled';
    }
  };
}

export function recordAttempt(send, timings, attempt) {
  const row = {
    attempt, ...numbers(timings, recallKeys), stages: numbers(timings?.recallWork?.stages, recallPhases),
    ...numbers(timings?.recallWork, ['localMs']),
    preparation: (timings?.preparationAttempts ?? []).slice(0, 6).map(step => ({
      phase: allowed(step.phase, ['source', 'commit']), ...numbers(step, prepareKeys),
    })),
  };
  (send.attempts ??= []).push(row);
  if (send.attempts.length > 3) send.attempts.shift();
}

export function trackQuery(send) {
  if (!send || send.interceptorEndMs != null) return;
  const query = { attempt: (send.attempts?.length ?? 0) + 1 };
  (send.queries ??= []).push(query);
  if (send.queries.length > 3) send.queries.shift();
  return value => {
    if (send.interceptorEndMs != null) return;
    query.status = allowed(value.status, ['running', 'ready', 'cached', 'unavailable', 'disabled', 'empty', 'aborted', 'stale', 'failed', 'timeout', 'changed', 'cancelled', 'error', 'unindexed', 'dimensionMismatch']);
    query.step = value.pendingStep ? allowed(value.pendingStep, queryPhases) : null;
    query.stages = numbers(value.timings, [...queryPhases.map(key => key + 'Ms'), 'eligibilityYieldMs', 'scoringYieldMs']);
    if (value.indexMemoryHit === true) query.indexMemoryHit = true;
    Object.assign(query, numbers(value, ['elapsedMs', 'totalIndexRows', 'eligibleRows', 'candidateCount', 'requestCount', 'loadId', 'loadWaiter']));
    if (value.timeoutOrigin === 'index_load' || value.timeoutOrigin === 'api') query.timeout = value.timeoutOrigin;
  };
}

const duration = n => Number.isFinite(n) ? Math.max(0, Math.round(n)) + 'ms' : '未记录';
const fields = (obj, labels) => Object.entries(labels).flatMap(([key, name]) =>
  Number.isFinite(obj?.[key]) ? [name + ' ' + duration(obj[key])] : []).join('，');
const state = value => ({ running: '运行中', finished: '已结束', notObserved: '未观测到任务' })[value] ?? '未记录';

const storageSteps = { start: '起始', queue: '排队', dispatch: '调度', lock: '浏览器锁', native: '原生读取',
  return: '读取返回', settled: '存储返回', validate: '校验' };
function describeRecall(summary, send, first, prefix = first ? '' : '最近一次') {
  const r = send.attempts?.at(-1);
  if (r) {
    summary[first ? '首发召回' : prefix + '召回'] = '第' + r.attempt + '次尝试，' + fields(r, {
      inputMs: '输入', sourceMs: '来源准备', selectorMs: '选材总计', localMs: '其中本地处理（含让行）', commitMs: '提交核验' });
    const selection = fields(r.stages, { history: '历史', semantic: '向量查询', fragments: '片段与关联',
      characters: '人物', candidates: '候选', model: '选材模型', parse: '解析', selection: '选择', background: '背景' });
    if (selection) summary[prefix + '选材分项'] = selection;
    const receipt = fields(r.stages, receiptPhaseLabels);
    if (receipt) summary[prefix + '回执分项'] = receipt;
    // When a saved receipt is reused its original async persistence can
    // outlast the entire current interception.
    if (Number.isFinite(r.receiptMs)) summary[prefix + '关联回执保存'] =
      '异步保存 ' + duration(r.receiptMs) + '，复用时可能来自前次发送，不与本次拦截相加。';
  }
  const q = send.queries?.at(-1);
  if (q) summary[prefix + '向量查询'] = (q.attempt ? '第' + q.attempt + '次尝试，' : '') + fields(q.stages, {
    configIdentityMs: '配置核对', indexLoadMs: '索引读取', eligibilityMs: '范围核验', eligibilityYieldMs: '其中范围核验让行', queryCacheMs: '查询缓存',
    queryRequestMs: '查询请求', scoringMs: '评分', scoringYieldMs: '其中让行等待', witnessVerificationMs: '来源复核' })
    + (q.indexMemoryHit ? '，复用内存索引' : '')
    + (Number.isFinite(q.candidateCount) ? '，向量候选 ' + q.candidateCount + ' 条' : '');
  if (send.rootReads?.length) {
    summary[prefix + '根读取'] = send.rootReads.map(row => {
      const title = '第' + row.attempt + '次尝试，' + rootLabels[row.phase] + ' #' + (row.requestId ?? '未发起');
      const stages = fields(row, { storageMs: '存储总计', queueMs: '排队', lockMs: '浏览器锁', nativeMs: '原生读取',
        returnMs: '读取返回处理', validateMs: '记录校验' });
      const step = row.timeoutAt ?? row.pending;
      return [title, stages, step && (row.timeoutAt ? '超时于' : '观测至') + storageSteps[step]].filter(Boolean).join('，');
    });
    if (send.omittedRoots) summary[prefix + '根读取'].push('另有 ' + send.omittedRoots + ' 笔未展开');
  }
}

// Run only when the user copies timings. Nested stages are never summed.
export function describeTiming(open, commits, projection) {
  if (!open?.vectorState) return;
  const s = open.firstSend;
  const origin = { recentClick: '最近聊天点击', chatChanged: '聊天切换事件', memoryStart: '插件开始读取' }[open.origin];
  const v = open.vectorState;
  const summary = {
    计时起点: origin,
    开档前向量: '开档时' + state(v.atOpen ?? v.atEvent) + '，首发拦截时' + state(s?.vectorAtIntercept?.prior) + '，复制时' + state(v.priorNow),
    开档: fields(open, { eventMs: '到聊天事件', startMs: '到插件开始', snapshotMs: '到记忆可用', totalMs: '到同步结束' }) || '尚无结果',
    开档分项: fields(open.stages, { candidateScanMs: '扫描', rootReadMs: '根读取', idbBatchMs: '本机缓存读取', cacheValidateMs: '缓存核验',
      graphMs: '建图', displayMs: '显示准备', coverageMs: '覆盖度', cseMs: '人物状态' }),
    首发: '未观测到正式拦截',
  };
  if (open.priorVector) summary.上轮向量结束 = open.priorVector.endMs == null ? '仍在运行' : '自计时起点 ' + duration(open.priorVector.endMs);
  const stages = open.stages;
  if (Number.isFinite(open.eventMs) && Number.isFinite(open.startMs)) {
    const detail = fields(open.preload ?? {}, { beforeMs: '身份准备前', identityMs: '聊天身份准备', callbackMs: '身份确认后回调' });
    summary.开档准备 = '聊天事件到记忆加载开始 ' + duration(open.startMs - open.eventMs)
      + (detail ? '，其中' + detail : '');
  }
  if (open.idbEarlyReads) summary.本机提前读取 = '在前一批收齐后提前发起 ' + open.idbEarlyReads + ' 批，仍逐批等待事务完成并核验';
  if (stages?.scanRootOverlapMs > 0) summary.开档并行='扫描与根读取重叠 '+duration(stages.scanRootOverlapMs)+'，已计入开档总耗时';
  if (open.idbWait?.batches) {
    const parts = { waitMs: '扣除预读重叠后等待', beforeMs: '等首个结果回调',
      receiveMs: '收齐结果', finishMs: '等事务完成与恢复' };
    summary.本机读取等待 = '已完成 ' + open.idbWait.batches + ' 批，' + fields(open.idbWait, parts)
      + '。等待包含调度时间，不能据此判断页面阻塞。';
    const peak = open.idbWait.slowest;
    const types = { floor: '楼层', floorMemory: '楼层记忆', entity: '实体',
      stateDelta: '状态变化', currentState: '当前状态', index: '索引' };
    if (peak) summary.本机等待最久批次 = (types[peak.type] ?? '记录') + ' ' + peak.rows + ' 条，'
      + fields(peak, { atMs: '起始于', totalMs: '整批', overlapMs: '其中预读重叠', ...parts });
  }
  if (open.peopleReads?.length) {
    const sources = { projection: '身份投影', recall: '召回', history: '历史整理', bridge: '公共接口',
      refresh: '人物刷新', operation: '人物操作', direct: '其他入口' };
    summary.开档人物读取 = open.peopleReads.map(row => [
      Object.hasOwn(sources, row.source) ? sources[row.source] : '其他入口',
      row.sameChat ? '同档' : '归属未确认',
      row.shared ? '合并等锁请求' : row.submitted ? '独立读取' : '未观测到读取',
      row.sameRevision === true ? '与上次成功读取的版本号相同' : row.sameRevision === false ? '版本号已变化' : null,
      fields(row, { atMs: '开始于', queueMs: '排队', lockMs: '浏览器锁', nativeMs: '存储调用', totalMs: '总计' }),
      row.outcome === 'failed' ? '未成功' : row.outcome === 'absent' ? '无记录' : null,
    ].filter(Boolean).join('，'));
    if (open.omittedPeopleReads) summary.开档人物读取.push('另有 ' + open.omittedPeopleReads + ' 笔未展开');
  }
  if (open.rootReads?.length) {
    summary.开档根读取 = open.rootReads.map(row => {
      const step = row.timeoutAt ?? row.pending;
      const ahead = row.queueAtStart;
      const queueLabel = { read: '读取', rootRead: '根读取', batchRead: '批读', put: '写入', batchPut: '批写', maintenance: '维护' };
      return ['请求 #' + (row.requestId ?? '未发起'), row.pairedPeople && '与本档人物资料共用读锁',
        row.peopleJoin === 'waiting' ? '等锁时加入' : row.peopleJoin === 'active' ? '读取中加入' : null,
        fields(row, { storageMs: '存储总计', queueMs: '排队',
        lockMs: '浏览器锁', nativeMs: '原生读取', returnMs: '返回处理', validateMs: '记录校验' }),
        ahead && '排队时前方' + Object.entries(ahead.counts).map(([kind, count]) => queueLabel[kind] + ' ' + count + ' 笔').join('、'),
        step && (row.timeoutAt ? '超时于' : '观测至') + storageSteps[step]].filter(Boolean).join('，');
    });
    if (open.omittedRoots) summary.开档根读取.push('另有 ' + open.omittedRoots + ' 笔未展开');
  }
  for (const [key, labels] of Object.entries({
    基础加载: { foundationMs: '总计', scanYieldMs: '扫描让行', openingMetadataMs: '迁移记录与检查点合读', checkpointReadMs: '检查点', runReadMs: '运行记录',
      migrationReadMs: '迁移记录', cacheManifestMs: '缓存目录', recordLoadMs: '记录恢复', restoreMs: '楼层匹配与复核' },
    记录恢复分项: { idbBatchMs: '本机读取', cacheDigestBatchMs: '内容摘要比对', cacheCheckBatchMs: '批量校验与复制',
      baselineReadMs: '人物基线', currentStateReadMs: '当前状态', recordYieldMs: '批间让行', cacheOverlapMs: '其中重叠' },
    建图分项: { graphPrepareMs: '楼序与实体范围', graphCheckMs: '关系核验', graphBuildMs: '组装', graphPauseMs: '其中让行' },
    显示分项: { identityMs: '身份读取', identityRetryMs: '身份重读', displayFloorsMs: '分段整理', displayYieldMs: '其中让行', identityOverlapMs: '身份读取与整理重叠', snapshotBuildMs: '快照' },
    开档身份分项: { placeAheadMs: '地点提前读取（可与恢复重叠）', placeAheadFailedMs:'地点提前读取失败', identityPeopleMs:'人物', identityPlaceMs:'地点等候与过滤', identityDeriveMs:'身份推导' },
  })) {
    const value = fields(stages, labels);
    if (value) summary[key] = value;
  }
  const display = open.display;
  if (display?.invalidatedBy || display?.retryReason) {
    const reason = { hostChat: '宿主聊天', character: '角色头像标识', persona: '用户头像标识', group: '群组',
      binding: '记忆绑定', hostUnavailable: '宿主不可读', hostView: '消息或显示配置', graph: '基础资料',
      graphVersion: '资料版本', memoryVersion: '记忆状态', identity: '人物或地点资料', send: '发送状态',
      cse: '人物状态', snapshot: '显示快照', replaced: '接替任务', disabled: '插件开关' };
    const retry = display.retryReason === 'identity' ? '已重读一次人物与地点资料' : display.retryReason === 'graph' ? '已按新资料重试一次' : '';
    const result = display.exit === 'committed' ? '已确认显示' : display.exit === 'staleView'
      ? '未提交，校验失效项为' + (Object.hasOwn(reason, display.invalidatedBy) ? reason[display.invalidatedBy] : '未知') : '';
    summary.显示校验 = [retry, result].filter(Boolean).join('，');
  }
  if (stages?.recordLoadMs != null) summary.开档说明 = '各分项包含在对应总计内，重叠与让行时间不重复相加。';
  if (!s) return summary;
  summary.首发状态 = s.interrupted ? '生成已停止' : s.interceptorEndMs == null ? '拦截进行中' :
    s.endMs == null ? '拦截结束，未观测到生成结束' : '生成结束';
  summary.首发 = fields(s, { hostToInterceptorMs: '生成开始到拦截', prepareWaitMs: '记忆准备累计', interceptorDurationMs: '插件拦截',
    toFirstStreamMs: '拦截结束到首次流式事件', afterInterceptorMs: '拦截结束到生成结束' }) || '拦截进行中';
  summary.首发时向量 = '生成开始时' + state(s.vectorAtHostStart?.any) + '，拦截时' + state(s.vectorAtIntercept.any)
    + '，拦截结束时' + state(s.vectorAtRelease?.any);
  summary.计时说明 = '分项包含在对应总计内。复核可能读取多次，按请求序号逐笔显示。';
  describeRecall(summary, s, true);
  if (open.sendCount > 1 && open.send) {
    summary.最近一次 = fields(open.send, { interceptorDurationMs: '插件拦截', toFirstStreamMs: '拦截结束到首次流式事件' })
      || (open.send.interrupted ? '已停止' : '拦截进行中');
    describeRecall(summary, open.send, false);
  }
  const kinds = { normal: '正常发送', swipe: '翻页', regenerate: '重新生成', continue: '续写' };
  if (open.send && kinds[open.send.type]) summary.最近一次类型 = kinds[open.send.type];
  for (const [type, send] of Object.entries(open.previousByType ?? {})) {
    const label = '最近' + kinds[type];
    summary[label] = fields(send, { interceptorDurationMs: '插件拦截' }) || '未完成';
    describeRecall(summary, send, false, label);
  }
  const tail = open.send?.afterGeneration;
  if (tail) summary.最近一次生成后 = '已观测 ' + duration(tail.observedMs)
    + (tail.maxHeartbeatGapMs == null ? '' : '，最大心跳间隔 ' + duration(tail.maxHeartbeatGapMs))
    + (tail.taskSupported ? '，浏览器长任务 ' + tail.taskCount + ' 次'
      + (tail.taskCount ? '，最长 ' + duration(tail.maxTaskMs) : '') : '，浏览器未提供长任务计时')
    + '。仅记录页面情况，无法确定具体来源。';
  if (open.timeline?.pools?.length) {
    const t = open.timeline;
    summary.索引重叠 = '人物及候选期间 ' + duration(t.loadOverlapMs) + '，其中等待恢复 ' + duration(t.yieldOverlapMs)
      + (t.dropped ? '，记录已截断' : '') + '。重叠时间不等于可节省时间。';
  }
  const attr = open.timeline?.yieldAttribution;
  for (const [kind, label] of [['memory','最近记忆保存'],['cse','最近人物状态保存']]) {
    const commit = commits?.[kind];
    if (!commit?.stages || commit.totalMs == null) continue;
    const parts = fields(commit.stages, { dependencies: '依赖核对', prepare: '整理', validate: '写前核验',
      records: '记录写入', checkpoint: '检查点', readback: '回读', verify: '复核', proof: '缓存核对',
      root: '根提交', refresh: '提交后处理' });
    summary[label] = '总计 ' + duration(commit.totalMs) + '，其中排队 ' + duration(commit.queueMs ?? 0) + (parts ? '，' + parts : '');
  }
  const phases = { source: '来源', commit: '提交', receipt: '回执' };
  const misses = { cold: '无缓存', version: '时间记录版本', unreadable: '写入中暂不可读', body: '正文或来源依赖', context: '根、身份或历法等条件' };
  const exits = { ready: '核验通过', hit: '命中', unreadable: '暂不可读', versionChanged: '读取代次已变化',
    emptyRead: '读取为空', olderHead: '目录版本回退', conflictingHead: '目录冲突', readTimeout: '读取超时',
    readFailed: '读取失败', sourceChanged: '来源已变化', annualChanged: '年度设置已变化', invalidated: '已失效',
    identityChanged: '身份变化', rootChanged: '记忆版本已变化', missingSource: '无来源', cancelled: '已取消', timeout: '核验超时',
    disabled: '已关闭', projectionFailed: '重算失败', unverified: '未取得核验结果',
    missingDirectory: '缺少可核对的时间目录', incompleteRead: '时间记录覆盖不足', confirmedAbsent: '已确认记录移除',
    dependencyUnknown: '无法单独移除时间项', remainingChanged: '其余材料发生变化', budgetExceeded: '超过当前预算',
    calendarChanged:'历法或时钟设置已变化', selectionContextChanged:'选材上下文或预算已变化',
    batchInputsChanged:'多批时间投影未通过输入核对',
    selectionInputChanged: '未选中提醒的选材依据已变化', excludedInputVerified: '已核对未选中提醒的影响' };
  if (projection?.timeProjections?.length) summary.最近时间核验 = projection.timeProjections.map(row => {
    const label = row.cacheHit ? '复用投影' : misses[row.cacheMiss] ? '未复用（' + misses[row.cacheMiss] + '）' : '未复用';
    const detail = fields(row, { bodyMs: '正文', bodyWaitMs: '其中正文让行', qianshiMs: '千事', qianshiWaitMs: '其中千事让行' });
    const recheck={waiting:'等待登记',reading:'正在补读目录',confirmed:'补读目录一致',blocked:'目录复核未通过'};
    return (phases[row.phase] ?? '核验') + ' ' + label + (exits[row.exit] ? '，' + exits[row.exit] : '') + (detail ? '，' + detail : '')
      + (row.swipeGate || row.swipeCheck || row.swipeScope ? '，'+describeSwipe(row) : '')
      + (Object.hasOwn(recheck,row.headRecheck)?'，后台登记重叠，'+recheck[row.headRecheck]+(row.headRecheckMs!=null?'（含等待 '+row.headRecheckMs+'ms）':''):'')
      + (row.bodyRows == null || row.reusedRows == null ? '' : '，正文计算复用 ' + row.reusedRows + '/' + row.bodyRows);
  });
  if (projection?.reselectionReason && Object.hasOwn(exits, projection.reselectionReason))
    summary.正文重试 = '上次未生成正文，旧回执未通过。' + exits[projection.reselectionReason] + '，转入一次重新选材流程';
  const comparison=projection?.retryComparison;
  if (comparison) {
    const causes={duplicate:'提醒标识重复',absent:'原提醒不在当前候选中',text:'提醒文字不同',source:'提醒来源不同',
      correction:'时间修订项不同',missingProof:'原输入凭据不全',count:'候选数量不同',inputs:'候选内容或顺序未通过核对'};
    const latest={automatic:'自动处理',manual:'人工编辑',review:'补查或评估'};
    summary.旧回执核对 = [causes[comparison.cause], '时间批次 '+(comparison.previous??'未知')+' → '+(comparison.current??'未知'),
      '提醒候选 '+(comparison.oldInputs??'未知')+' → '+(comparison.newInputs??'未知'),
      comparison.latest && '最近一批为'+latest[comparison.latest]].filter(Boolean).join('，');
  }
  const outcome = projection?.timeOutcome;
  if (outcome) summary.最终时间项 = (outcome.accepted ? '通过' : '未提交') + '，选中 ' + outcome.selected
    + '，保留 ' + outcome.retained + '，移除 ' + outcome.removed
    + (outcome.blocked ? '，拦截 ' + outcome.blocked : '')
    + (outcome.added ? '，新增 ' + outcome.added : '') + (exits[outcome.reason] ? '，' + exits[outcome.reason] : '')
    + (outcome.unselectedCount ? '，未选中提醒 ' + outcome.unselectedCount : '')
    + (outcome.proof === 'counterfactual' ? '，去掉提醒后复选一致' : outcome.proof === 'unproven' ? '，未证实提醒可独立移除' : '')
    + (/^[a-f0-9]{12}$/u.test(outcome.evidenceTag) ? '，证据 ' + outcome.evidenceTag : '');
  if (outcome?.receiptSourceReuse && outcome?.selectionReuse && outcome?.timeProjectionReuse) {
    summary.冻结回执复用 = '正文与来源' + (outcome.receiptSourceReuse === 'allowed' ? '可复用' : '未放行')
      + '，选材' + (outcome.selectionReuse === 'allowed' ? '可复用' : '未放行')
      + '，原时间投影' + (outcome.timeProjectionReuse === 'hit' ? '命中' : '未命中');
  }
  const batch = outcome?.batchStats;
  if (batch) {
    const counts = {titleOnly:'仅标题',metadata:'元数据',content:'正文',added:'新增',deleted:'删除',
      manual:'人工修订',paused:'暂停',resumed:'恢复',clockSettings:'历法或时钟设置',rebound:'来源变动',
      timeChanged:'时间或状态',budgetChanged:'预算或上下文',lateWrite:'核验后写入或失效',
      sharedFloor:'共用楼层',sharedItem:'共用记录',stableRows:'未见变化的记录'};
    const describe = Object.entries(counts).filter(([k])=>Number.isSafeInteger(batch[k]) && batch[k]>0)
      .map(([k,name])=>name+' '+batch[k]);
    if (Number.isSafeInteger(batch.scored) && Number.isSafeInteger(batch.ranked)) {
      describe.push('首次评分 '+batch.scored+'，筛选后 '+batch.ranked);
    }
    if (batch.detailLimit) {
      const count=n=>Number.isSafeInteger(n)?n:'未知';
      const pair=(a,b)=>count(a)+' → '+count(b);
      describe.push('批次数 '+pair(batch.before,batch.after),
        '含事项变更 '+pair(batch.oldChanged,batch.newChanged)+' 批',
        '变更记录 '+pair(batch.oldRows,batch.newRows)+' 条',
        '含正文阅读 '+pair(batch.oldRead,batch.newRead)+' 批',
        '无效批次 '+pair(batch.oldInvalid,batch.newInvalid),
        '大档仅汇总，未逐条分类');
    } else if (batch.unknown || batch.incomplete) describe.push('资料不足');
    const replay = outcome.selectionProof==='bounded-replay'?'本地复选一致，已通过最终核验'
      : outcome.selectionGate==='limit'?'本地复选达到上限'
      : outcome.pairRuns===1?'已复选，最终未放行'
      : outcome.selectionGate==='different'?'评分输入或上下文不同，未重新选材':'仅供排查，未重新选材';
    summary.提醒批次核对 = (batch.multi?'多批':batch.single?'单批':'批次不详')+'，'
      + (describe.join('，') || '未观察到分类变化')+'。'+replay+'。';
  }
  const audit = projection?.modelAudit;
  if (audit) {
    const types = {same:'时间投影未见差异',head:'目录版本递增，投影指纹未变',directory:'投影中仅批次编号变化',append:'追加批次后投影指纹变化',selected:'选中提醒变化',
      unselected:'投影中仅未选提醒变化',order:'提醒顺序变化',other:'其他投影输入变化',
      unreadable:'未取得最新投影',unknown:'投影差异无法判定'};
    const query = {ready:'查询就绪',indexTimeout:'索引加载超时',apiTimeout:'向量接口超时',
      unavailable:'向量不可用',disabled:'向量未启用'};
    const d=audit.difference, p=audit.points??{};
    const details=[types[d?.kind]??types.unknown,query[audit.query]??'向量查询状态不明'];
    const layout={replace:'批次编号被替换',reorder:'批次顺序变化',shorter:'批次数减少',mixed:'批次新增并伴随其他编号或顺序变化'};
    if (d?.layout==='append') {
      details.push('目录追加 '+d.appended+' 批');
      const writers={background:'后台处理',supplement:'手动补查',retry:'单独重试失败批次',review:'当前评估'};
      if (Object.hasOwn(writers,d.writer)) details.push(writers[d.writer]);
      if (d.priorFailure) details.push('上轮有未完成项');
      if (d.sameAttempt!=null) details.push(d.sameAttempt?'本批与上次准备签名一致':'本批与上次准备签名不同');
      if (d.empty) details.push('其中 '+d.empty+' 批无事项变更'+(d.body?'（含正文阅读记录 '+d.body+' 批）':''));
      if (d.edits) details.push('含事项变更 '+d.edits+' 批');
      if (d.manual) details.push('手动编辑 '+d.manual+' 批');
      if (d.partial) details.push('部分处理 '+d.partial+' 批');
    } else if (Object.hasOwn(layout,d?.layout)) details.push(layout[d.layout]);
    if (d?.records) details.push('原有批次记录版本变化');
    if (d?.coverageChanged!=null) details.push(d.coverageChanged?'正文阅读范围或版本变化':'正文阅读范围及版本未变');
    const coverage=audit.coverage;
    if (coverage?.status==='read-index-representation-only') {
      details.push('已读区间并集相同，仅分段或读取顺序变化，含阅读记录的批次 '+coverage.before.readBatches+' → '+coverage.after.readBatches);
    } else if (coverage?.status==='coverage-change') {
      details.push('覆盖新增 '+coverage.addedFloors+' 个来源楼、'+coverage.addedRecords+' 条阅读记录');
      if (coverage.removedRecords) details.push('覆盖移出 '+coverage.removedFloors+' 个来源楼、'+coverage.removedRecords+' 条阅读记录');
      const span=coverage.after;
      if (span?.coverageStart!=null) details.push('已读边界 AI #'+span.coverageStart+' 至 #'+span.coverageEnd+'（含间隔）');
      details.push(coverage.selectedDependency==='touch'?'触碰选中来源'
        :coverage.selectedDependency==='possible-background'?'可能触碰背景来源，需核对'
        :coverage.selectedDependency==='no-overlap'?'已查来源未见重叠，不能据此复用':'与选中来源的关系待核');
    } else if (d?.directory && d.coverageChanged==null) details.push('阅读范围资料不足');
    if (d?.floorsChanged) details.push('来源楼集合变化');
    if (d?.dependenciesChanged) details.push('批次依赖变化');
    if (audit.timeProjectionReuse==='miss') details.push('已重算时间投影');
    if (d?.selected || d?.unselected) details.push('选中项变化 '+d.selected+'，未选项变化 '+d.unselected);
    if (d?.bindings) details.push('来源绑定变化');
    if (d?.order && d.kind!=='order') details.push('提醒顺序变化');
    if (d?.rankInput) details.push('评分输入变化');
    if (d?.added) details.push('新增 '+d.added);
    if (d?.removed) details.push('移出投影 '+d.removed);
    if (p.request?.root!=null && [p.response,p.commit,p.inject,p.sealed].some(v=>v?.root!=null && v.root!==p.request.root)) {
      details.push('请求发出后根版本变化');
    }
    const shifted=(a,b)=>a && b && (a.writing || b.writing ||
      (Number.isSafeInteger(a.epoch) && Number.isSafeInteger(b.epoch) && a.epoch!==b.epoch));
    if (shifted(p.request,p.response)) details.push('等待模型时有写入或失效');
    const verified=Number.isSafeInteger(p.commit?.verifiedEpoch) ? {epoch:p.commit.verifiedEpoch} : null;
    if (shifted(p.response,verified??p.commit)) details.push('模型返回后至提交核验有写入或失效');
    if (shifted(verified,p.commit) || shifted(p.commit,p.inject) || shifted(p.inject,p.sealed)) details.push('提交核验后有写入或失效');
    if (p.request && p.request.index!=='unknown' && [p.response,p.commit,p.inject,p.sealed].some(v=>
      v && v.index!=='unknown' && (v.index!==p.request.index || v.load!==p.request.load))) details.push('索引状态或加载编号变化');
    summary.模型选材核对=details.join('，')+'。本项仅用于排查，不额外请求模型。';
  }
  const work = projection?.recallWork;
  if (work?.intervals?.length) {
    const labels = { history: '历史', semantic: '向量', fragments: '片段', characters: '人物与实体',
      candidates: '候选生成', selection: '选材', background: '背景', parse: '解析', source: '来源',
      verify: '提交核验', projection: '时间投影', sourceCheck: '来源复核', references: '逐条引用',
      hostCheck: '宿主终检', seal: '回执封签', ...receiptPhaseLabels };
    summary.召回分段 = work.intervals.filter(row => labels[row.phase]).sort((a,b) => a.fromMs - b.fromMs)
      .map(row => (row.parent ? (labels[row.parent] ?? '上层') + '内的' : '') + labels[row.phase]
        + ' ' + row.fromMs + '–' + row.toMs + ' ms');
    summary.阶段内让行 = Object.entries(work.pauses ?? {}).filter(([key]) => labels[key])
      .map(([key, row]) => labels[key] + ' ' + row.count + ' 次，共 ' + duration(row.waitMs) + '，最长 ' + duration(row.peakMs));
    summary.计时口径 = '相对本次召回开始。让行和子阶段已计入上层，重叠区间不累加。'
      + (work.omittedReturns || work.omittedIntervals ? '区间明细已截断，阶段合计包含全部记录。' : '');
  }
  if (attr?.waitCount) summary.最近观测的选材让行 = attribution(attr,attr,'等待恢复 ' + duration(attr.waitMs));
  if (attr?.receiptTime) summary.最近观测的回执时间核验 = attribution(attr,attr.receiptTime,'复核共 ' + duration(attr.receiptTime.elapsedMs));
  describePages(summary, s, open.timeline, true);
  if (open.sendCount > 1 && open.send) describePages(summary, open.send, open.timeline, false);
  // The first operation may be a swipe. Do not label its resource as the latest request.
  const latest = open.send ?? s;
  summary.正文请求 = latest.http?.status === 'resourceCandidate' ? '浏览器候选，拦截结束到发起 ' + duration(latest.http.fetchStartMs - latest.interceptorEndMs)
    + (latest.http.responseWaitMs == null ? '' : '，请求到响应 ' + duration(latest.http.responseWaitMs))
    : latest.http?.status === 'ambiguous' ? '多个候选，无法确定' : '未观测到唯一请求';
  return summary;
}

function attribution(attr, row, label) {
  const labels = { qqj:'千千结入口', host:'宿主入口', thirdParty:'其他插件入口', unknown:'来源不明', unreported:'浏览器未报脚本' };
  const owners = Object.entries(labels).filter(([k]) => Math.round(row[k]) > 0)
    .map(([k,name]) => name + ' ' + duration(row[k])).join('，');
  return label + (!attr.taskAvailable ? '，未提供页面长任务计时'
    : '，与页面长任务重叠 ' + duration(row.longTaskMs)
      + (!attr.frameSupported ? '，未提供脚本计时' : owners ? '。其中' + owners : ''))
    + (!attr.finished ? '，仍在记录' : '') + (attr.partial ? '，记录不完整' : '')
    + '。入口可能调用其他代码，重叠耗时不另加。';
}

function describePages(summary, send, timeline, first) {
  const q = send.queries?.at(-1);
  if (!q?.loadId || q.indexMemoryHit) return;
  const events = timeline?.events?.filter(e => e.loadId === q.loadId) ?? [];
  const local = events.find(e => e.action === 'localChecked');
  const page = events.find(e => e.action === 'pageRead');
  const batch = events.find(e => e.action === 'readProfile');
  const prefix = first ? '首发' : '最近一次';
  if (page?.yields) summary[prefix+'向量缓存让行'] = '共 ' + page.yields + ' 次，等待恢复 ' + duration(page.yieldMs)
    + '，最长 ' + duration(page.longestYieldMs) + '，与并行读页可能重叠';
  const index = timeline?.indexAttribution;
  if (index?.loadId === q.loadId) {
    if (index.faults.length) summary[prefix+'缓存超时位置'] = index.faults.map(f =>
      '第 '+f.page+' 页'+(f.retry?'补试':'')+'，仍等'+(f.pending==='storage'?'本机缓存返回':'内容摘要比对')
      +'，限时 '+duration(f.limitMs)+'，计时器实际触发 '+duration(f.timerMs-f.startMs)
      +(f.storageEndMs!=null?'，缓存返回 '+duration(f.storageEndMs-f.startMs):'')
      +(f.checkedMs!=null?'，迟到结果已丢弃':''));
    const names = {cache:'缓存读取',faults:'超时页等待（已去重）',queue:'补读排队',lock:'补读等锁',native:'补读原生往返',
      queueAfter:'前台超时后排队',lockAfter:'前台超时后等锁',nativeAfter:'前台超时后原生往返'};
    const details = Object.entries(names).filter(([k])=>index.stages[k])
      .map(([k,label])=>attribution(index,index.stages[k],label+' '+duration(index.stages[k].elapsedMs)));
    if (details.length) summary[prefix+'索引期间的脚本入口'] = details;
    const queue = Object.entries(index.ahead ?? {});
    if (queue.length) {
      const labels = {read:'单条读取',timeRead:'时间记录读取',rootRead:'根读取',batchRead:'批量读取',
        put:'单条写入',batchPut:'批量写入',maintenance:'维护',empty:'未见前序操作',unconfirmed:'未识别'};
      summary[prefix+'补读慢排队'] = queue.map(([k,g]) => '入队时'+(k==='empty'?labels.empty:'队首为'+(labels[k] ?? '未识别'))+'，共 '+g.count
        +' 批，累计等待 '+duration(g.waitMs)+'，最长 '+duration(g.maxMs))
        .concat('仅统计排队至少 50 ms 的批次。期间队首可能变化，等待包含页面调度。');
    }
  }
  const begin = events.find(e => e.action === 'backfillStart');
  const exit = q.loadWaiter && events.find(e => e.action === 'consumer_detached' && e.waiter === q.loadWaiter);
  if (begin || exit?.reason === 'timeout') {
    const origin = events.find(e => e.action === 'create')?.at;
    const deadline = events.find(e => e.action === 'deadline' && e.waiter === q.loadWaiter);
    const publish = events.find(e => e.action === 'publish' && e.result === 'ready');
    const progress = exit?.backfill, unit = progress?.unit === 'single' ? ' 笔' : ' 批';
    summary[prefix + '向量进度'] = '加载 ' + q.loadId + ' 起算'
      + (begin ? '，开始补读 ' + duration(begin.at - origin) : '，未记录补读开始')
      + (exit ? '，前台' + (exit.reason === 'timeout' ? '超时' : exit.reason === 'cancelled' ? '取消' : '结束等待')
        + ' ' + duration(exit.at - origin) + '（本轮等待 ' + duration(exit.at - deadline?.at) + '）' : '')
      + (progress ? '，退出时已核验 ' + progress.verified + '/' + progress.planned + unit + '，剩 ' + progress.remaining + unit
        + (progress.remaining ? '（含在途）' : '') : exit?.fullLocal ? '，本机分片已全部通过核验，无需补读'
          : exit?.reason === 'timeout' ? '，退出时待补数量未定' : '')
      + (publish ? '，索引发布 ' + duration(publish.at - origin) : '，未观测到发布');
  }
  if (batch) {
    const timing = { totalMs: '读取', queueMs: '排队', lockMs: '等锁', nativeSpanMs: '原生往返跨度', otherMs: '其余处理' };
    const direct = batch.unit === 'single';
    summary[prefix + '向量补读'] = batch.batches + (direct ? ' 笔并行单读' : ' 批')
      + (direct || batch.batchReads == null ? '' : '（批读 ' + batch.batchReads + '，逐条回退 ' + batch.parallelReads
        + (batch.unclassified ? '，路径未确认 ' + batch.unclassified : '') + '）')
      + (batch.wallMs == null ? '' : '，含校验总经过 ' + duration(batch.wallMs))
      + (direct ? '，各笔累计' : '，观测到锁阶段 ' + batch.observed + ' 批，')
      + fields(batch.observed ? batch : { totalMs: batch.totalMs }, timing)
      + (batch.checkMs == null ? '' : '，分片校验 ' + duration(batch.checkMs)
        + (direct ? '（各笔含重叠，不另加）' : '，批间空档 ' + duration(batch.gapMs)))
      + (batch.slowest ? (direct ? '，最慢单读 ' : '，最慢批 ') + fields(batch.slowest, timing) : '')
      + (batch.nativeSumMs == null ? '' : '，原生单次累加 ' + duration(batch.nativeSumMs) + '（含重叠，不另加）')
      + (batch.requestSumMs == null ? '' : '，单读请求累加 ' + duration(batch.requestSumMs) + '（含重叠，不另加）');
  }
  const write = events.find(e => e.action === 'pageWrite');
  if (local) summary[first ? '向量分片' : '最近一次向量分片'] = (first ? '首发' : '最近一次') + '本地核验通过 ' + local.hits + '/' + (local.hits + local.missing)
    + '，待从正式记录读取 ' + local.missing
    + (page?.legacy ? '，尚无匹配的分页缓存' : page ? '，已读 ' + page.pagesRead + '/' + page.pages + ' 页' : '')
    + (page?.timeouts || (page?.stop === 'budget' && page.timeouts === 0) ? '，单页超时 ' + page.timeouts + ' 次' : '')
    + (page?.errors ? '，读页错误 ' + page.errors + ' 次' : '')
    + (page?.firstFault ? '，首次异常第 ' + page.firstFault + ' 页' : '')
    + (page?.secondFault ? '，第二次异常第 ' + page.secondFault + ' 页' : '')
    + (page?.recovered ? '，后续页可用，重新核验通过 ' + page.restored + '/' + page.probes + ' 页' : '')
    + (page?.stop === 'budget' ? '，缓存累计等待达到上限 1 次（' + duration(page.waitMs) + '）' : page?.stop === 'faults' ? '，多页异常停止读缓存' : '')
    + (page?.stop === 'budget' && page.budgetReady > 0 ? '，其中已就绪的 ' + page.budgetReady + ' 页通过后续核验' : '')
    + (page?.capped ? '，目录超出分页容量' : '')
    + (write?.lowSpace ? '，本机可用空间不足，未写入分页缓存' : write?.failed ? '，分页缓存写入未完成' : '');
}
