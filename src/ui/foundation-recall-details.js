import { publicErrorMessage } from '../public-error.js';
import { statusCopy, generationTypeCopy, floorCopy, cseActionCopy, skipReasonCopy, selectorFailureCopy, userFloorCopy, localTimeCopy, selectorModeCopy, errorMessage } from './foundation-view-support.js';

import { projectionDiagnostic } from '../v3/recall-time-check.js';
import { receiptPhaseLabels, describeSwipe } from '../tt-first-send.js';
import { stateMismatchCode, stateMismatchText } from './recall-state-failure.js';

const VERIFY_STEP = { selectedReference: '已选材料', shape: '材料格式', sourcePreparation: '来源准备', rootVerification: '记忆版本',
  sourceBodyGuard: '来源楼正文', coveredBodyGuard: '覆盖正文', finalSync: '注入前复核', timeDependencies: '时间依赖', timeBodyWitness: '时间来源正文' };
const VERIFY_REFERENCE = { floor: '旧楼', state: '人物当前态', cseChange: '人物历史变化', rawWitness: '原文见证', summaryWitness: '摘要见证' };
const VERIFY_REASON = {
  chatUnavailable: '无法读取酒馆消息列表', missingBodyRef: '缺少正文核验记录，无法定位原楼',
  duplicateMarker: '两条回复使用了同一楼标', bindingLost: '原楼与当前回复无法匹配', replyUnavailable: '找不到可用的 AI 回复',
  swipeChanged: '选中的候选回复已切换', sourceExcluded: '该楼已排除出记忆', vectorBodyChanged: '原文向量对应的正文已更改',
  foreignMarker: '楼标属于其他聊天', invalidMarker: '楼标格式无效', markerRebound: '楼标已指向其他楼',
  markerChanged: '楼标已添加或移除', replyReplaced: '消息已替换',
  changed: '发生变化', timeout: '超时', invalid: '无效', recheckFailed: '新版本复核未通过',
  sourceStale: '来源已失效', sourceUnavailable: '版本未核实', selectedSourceChanged: '来源楼变化', narrativeChanged: '正文变化' };
const HOST_STOP = { requested: '已请求宿主停止本轮正文', unavailable: '宿主未提供停止回调，请手动停止', failed: '停止回调失败，请手动停止' };

// 复制状态和回执共用同一份白名单。内部引用含标识，不把原对象、名称或正文带出。
export function recallVerificationDiagnostic(record) {
  const source = record?.sourceVerification;
  const failure = record?.finalVerification?.failure;
  if (!failure && !record?.hostStop && !record?.reboundStates && !source) return null;
  const key = (map, value) => typeof value === 'string' && Object.hasOwn(map, value) ? value : null;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const reference = key(VERIFY_REFERENCE, failure?.reference?.kind);
  const stateMismatch = stateMismatchCode(failure);
  const positions = {};
  for (const field of ['messageIndex', 'previousMessageIndex', 'otherMessageIndex']) {
    const value = count(failure?.reference?.[field]);
    if (value !== null) positions[field] = value;
  }
  return { ...positions, selectedRevision: count(source?.selectedSource?.revision), checkedRevision: count(source?.checkedRoot?.revision),
    rootVerified: typeof source?.rootVerified === 'boolean' ? source.rootVerified : null,
    step: key(VERIFY_STEP, failure?.step), reason: key(VERIFY_REASON, failure?.reason), reference,
    index: reference ? count(failure.reference.index) : null, reboundStates: count(record.reboundStates) ?? 0,
    ...(stateMismatch && { stateMismatch }), hostStop: key(HOST_STOP, record.hostStop) };
}

function recallVerificationCopy(value) {
  if (!value) return '';
  const { selectedRevision, checkedRevision, rootVerified, step, reason, reference, index, reboundStates, hostStop } = value;
  return [selectedRevision != null && checkedRevision != null ? `记忆版本 ${selectedRevision} → ${checkedRevision}` : '',
    rootVerified === false ? '版本核验未通过' : '', VERIFY_STEP[step], VERIFY_REFERENCE[reference] && VERIFY_REFERENCE[reference] + (index == null ? '' : `第 ${index + 1} 条`),
    value.messageIndex != null ? `酒馆第 ${value.messageIndex} 楼` : '',
    value.otherMessageIndex != null ? `酒馆第 ${value.otherMessageIndex} 楼` : '',
    value.previousMessageIndex != null ? `选材时在酒馆第 ${value.previousMessageIndex} 楼` : '',
    stateMismatchText(value.stateMismatch) || VERIFY_REASON[reason], reboundStates ? `已核实同楼同内容的人物状态 ${reboundStates} 条，已更新引用` : '', HOST_STOP[hostStop]].filter(Boolean).join(' · ');
}

export function createFoundationRecallDetails({ element, row, stageRow, setDetailsState }, { copy, readRecallState }) {
  return function renderRecallDetails(state, foundationState, receiptFeedback) {
    const drawer = setDetailsState(element('details', 'qqj-management-drawer'), 'recall-details', false), record = state?.lastRecall ?? null, status = state?.recallStatus ?? 'idle';
    const terminationStatus = record?.terminationEvent === 'GENERATION_STOPPED' ? '召回已停止'
      : record?.terminationEvent === 'GENERATION_ENDED' ? '生成已结束，召回未完成'
        : record?.status === 'stale' && record?.skipReasons?.includes('stopped') ? '召回已停止' : null;
    const recallStatus = record?.legacyReadOnly ? '旧版只读记录 · 不代表本轮已注入' : record?.restoredReceipt ? '聊天记录中的回执 · 恢复显示' : terminationStatus ?? (status === 'stale' ? '本轮召回已失效' : statusCopy(status));
    const summary = element('summary', 'qqj-section-summary'); summary.append(element('strong', '', record?.restoredReceipt ? '最近一次召回结果' : '最近召回回执'), element('span', 'v3-memory-status', recallStatus)); drawer.append(summary);
    const body = element('div', 'qqj-management-drawer-body'); if (receiptFeedback) body.append(element('p', 'v3-foundation-feedback error', receiptFeedback));
    if (!record) { body.append(element('p', 'settings-hint', state?.activeRecall ? `正在处理${generationTypeCopy(state.activeRecall.generationType)}召回 · ${({ input: '准备输入', source: '读取来源', selecting: '选取材料', commit: '提交前核验', receipt: '保存回执' })[state.activeRecall.phase] ?? '处理中'}` : '尚无已记录的召回结果。')); drawer.append(body); return drawer; }
    const coverage = record.coverage, stages = record.stages, timings = record.timings, sourceReads = timings?.sourceReadAttempts;
    const uncommitted = ['error', 'stale'].includes(record.status);
    const phaseCopy = value => ({ input: '输入准备', source: '来源读取', selecting: '选材', commit: '提交前核验', receipt: '回执保存' })[value] ?? '未记录阶段';
    const stepCopy = value => ({ input: '输入准备', source: '来源读取', identity: '身份读取', root: '根版本读取', prepare: '准备缓存', read: '独立来源读取', projection: '来源投影', timeProjection: '时间投影', bodyWitness: '正文关联核验', qianshiProgress: '千事进度准备', queryContext: '查询上下文', prequelSelection: '前情选择', receiptValidation: '已有回执校验', receiptSourceVerification: '回执来源核验', semanticQuery: '语义查询', candidateBuild: '候选构建', utilityTask: '模型选材', responseParse: '结果解析', localSelection: '本地选材', qianshiSeal: '千事结果校验', commitVerification: '提交前核验', deletionWitness: '删除状态核验', receiptSeal: '回执封签', receiptSaveCall: '回执保存请求', receiptSaveWait: '等待回执保存', receiptSaveReturned: '回执保存返回', receiptSaveFailed: '回执保存失败', complete: '完成' })[value] ?? '未记录步骤';
    const preparationCopy = values => (Array.isArray(values) ? values : []).slice(0, 2).map(value => {
      const stages = { identity: '身份读取', root: '根版本读取', prepare: '准备缓存', read: '独立来源读取', projection: '来源投影' };
      const status = { ready: '完成', inProgress: '等待中（终止时）', timeout: '超时', stale: '已失效', unavailable: '不可用', disabled: '已关闭' };
      return `${phaseCopy(value.phase)} · ${value.mode === 'fresh' ? '只读核验' : '常规准备'} · ${status[value.status] ?? '未记录'}于${stages[value.stage] ?? '未知阶段'}${Number.isFinite(value.totalMs) ? ` · ${value.totalMs} ms` : ''}${Number.isFinite(value.budgetMs) ? ` / 期限 ${value.budgetMs} ms` : ''} · ${Object.entries(stages).filter(([stage]) => Number.isFinite(value[`${stage}Ms`])).map(([stage, label]) => `${label} ${value[`${stage}Ms`]} ms`).join(' · ')}`;
    }).join('；');
    const selectionCopy = value => ({ notStarted: '未执行选材', incomplete: '选材未完成', completed: '选材已完成', receiptCandidate: '回执复用候选，未提交', reused: '已复用回执' })[value] ?? (record.reusedReceipt ? '复用回执，未发起新选材' : record.restoredReceipt ? '历史回执未记录阶段' : stages ? '选材已完成' : '未执行选材');
    const sourceExitCopy = { ready: '读取成功', validatedSnapshot: '已使用完成校验的快照', memoryPreparation: '记忆准备未完成', memoryPreparationTimeout: '记忆准备超时', memoryPreparationFailed: '记忆准备失败', stale: '读取时已失效', unavailable: '来源不可用' };
    const sourceReadCopy = sourceReads ? `完整快照 ${sourceReads.reachableReads} 次 · 退出 ${sourceExitCopy[sourceReads.exitPoint] ?? '未知'}` : record.restoredReceipt ? '历史回执不重新读取来源' : '未记录';
    const floors = (record.selectedFloors ?? []).map(value => floorCopy(foundationState, value, '来源楼号未提供')).join('、') || '无', states = (record.selectedStates ?? []).map(value => `${value.subject} / ${value.layer}`).join('、') || '无';
    const changes = (record.selectedCseChanges ?? []).map(value => `${value.subject} / ${value.layer} / ${cseActionCopy(value.action)} / ${floorCopy(foundationState, value, '来源楼号未提供')}`).join('、') || '无';
    const droppedCopy = record.strategyVersion === 'continuity-v15'
      ? `${Number.isSafeInteger(stages?.relevanceFilteredCount) ? ` → 相关性或锚依据不足 ${stages.relevanceFilteredCount}` : ''}${Number.isSafeInteger(stages?.budgetDroppedCount) ? ` → 总容量未选入 ${stages.budgetDroppedCount}` : ''}`
      : Number.isSafeInteger(stages?.budgetDroppedCount) ? ` → 未选入 ${stages.budgetDroppedCount}（含预算、条数或剧情线限制）` : '';
    const stageCopy = stages && [stages.recentSummaryCount, stages.distantHistoryItemCount, stages.stateCount].every(Number.isSafeInteger)
      ? { main:`输入 ${stages.input} → 记忆楼 ${stages.candidates} → 近期摘要 ${stages.recentSummaryCount} → 远期旧事 ${stages.distantHistoryItemCount}${Number.isSafeInteger(stages.backgroundItemCount) ? `（跨线背景 ${stages.backgroundLineCount ?? 0} 线 / ${stages.backgroundItemCount} 条）` : ''}${Number.isSafeInteger(stages.linkedHistoryItemCount) ? `（关联补入 ${stages.linkedHistoryItemCount}）` : ''} → 当前态 ${stages.currentStateCount ?? stages.stateCount} → 历史变化 ${stages.cseChangeCount ?? 0}${Number.isSafeInteger(stages.linkedCseChangeCount) ? `（关联补入 ${stages.linkedCseChangeCount}）` : ''}${[stages.timeCorrectionCount, stages.timeReminderCount].every(Number.isSafeInteger) ? ` → 时间参考 ${stages.timeCorrectionCount + stages.timeReminderCount}` : ''}${Number.isSafeInteger(stages.storylineCount) ? ` → 剧情线 ${stages.storylineCount}` : ''}${droppedCopy}${Number.isSafeInteger(stages.finalInjectionItemCount) ? ` → 最终材料 ${stages.finalInjectionItemCount}` : ''}`, token:Number.isSafeInteger(stages.estimatedTokenCount) && Number.isSafeInteger(stages.estimatedTokenBudget) ? `Token 保守估算 ${stages.estimatedTokenCount}/${stages.estimatedTokenBudget}` : '' }
      : { main:stages ? `输入 ${stages.input} → 记忆楼 ${stages.candidates} → 去近期 ${stages.dropRecent} → 去常驻重复 ${stages.dropPersistent ?? 0} → 去越界 ${stages.dropVisibility} → 选中楼 ${stages.selected}` : selectionCopy(record.selectionStatus), token:'' };
    if (uncommitted) stageCopy.main = `${record.diagnosticAttempt ? `第 ${record.diagnosticAttempt} 次尝试的` : ''}候选选材结果（本轮未注入） · ${stageCopy.main.replace('最终材料', '候选材料')}`;
    const selector = record.selectorDiagnostic;
    const selectorCount = value => Number.isSafeInteger(value) ? String(value) : '未知';
    const semanticStatusCopy = { ready: '可用', cached: '缓存命中', disabled: '已关闭', busy: '忙碌', unindexed: '本轮无可用向量片段', changed: '来源已变化', dimensionMismatch: '维度不匹配', unavailable: '不可用',
      VECTOR_TIMEOUT: '查询超时', VECTOR_INDEX_LOAD_TIMEOUT: '索引读取超时', VECTOR_ABORTED: '查询已取消', VECTOR_QUERY_BUDGET_EXHAUSTED: '本轮次数已用尽' };
    const semanticStatus = status => semanticStatusCopy[status] ?? (String(status ?? '').startsWith('VECTOR_') ? '不可用' : '状态未记录');
    const hasExclusionCounts = ['historyExcludedCount', 'stateExcludedCount', 'historyRetainedCount', 'stateRetainedCount'].some(key => Number.isSafeInteger(selector?.[key]));
    let selectorCountCopy = hasExclusionCounts
      ? `历史候选 ${selectorCount(selector?.historyCandidateCount)} → 模型排除 ${selectorCount(selector?.historyExcludedCount)} → 保留 ${selectorCount(selector?.historyRetainedCount)} → 关联补入 ${selectorCount(stages?.linkedHistoryItemCount)} → 最终远期 ${selectorCount(stages?.distantHistoryItemCount)}${Number.isSafeInteger(stages?.backgroundItemCount) ? `（跨线背景 ${stages.backgroundLineCount ?? 0} 线 / ${stages.backgroundItemCount} 条）` : ''} · 人物候选 ${selectorCount(selector?.stateCandidateCount)} → 模型排除 ${selectorCount(selector?.stateExcludedCount)} → 保留 ${selectorCount(selector?.stateRetainedCount)} → 关联补入 ${selectorCount(stages?.linkedCseChangeCount)} → 最终注入 ${Number.isSafeInteger(stages?.currentStateCount) && Number.isSafeInteger(stages?.cseChangeCount) ? stages.currentStateCount + stages.cseChangeCount : '未知'}`
      : `历史候选 ${selectorCount(selector?.historyCandidateCount)} → 模型选择 ${selectorCount(selector?.historyModelSelectedCount)} → 最终远期 ${selectorCount(stages?.distantHistoryItemCount)}${Number.isSafeInteger(stages?.backgroundItemCount) ? `（跨线背景 ${stages.backgroundLineCount ?? 0} 线 / ${stages.backgroundItemCount} 条）` : ''} · 人物候选 ${selectorCount(selector?.stateCandidateCount)} → 模型选择 ${selectorCount(selector?.stateModelSelectedCount)} → 最终注入 ${Number.isSafeInteger(stages?.currentStateCount) && Number.isSafeInteger(stages?.cseChangeCount) ? stages.currentStateCount + stages.cseChangeCount : '未知'}`;
    if (selector?.priority && selector.priority.status !== 'missing') {
      const priority = selector.priority;
      selectorCountCopy += ` · 优先证据 保留 ${priority.selectedKeys.length}/${priority.keys.length}${priority.status === 'timeGuard' ? ' · 时间材料参与，本轮原序' : priority.status === 'invalid' ? ' · 提示无效' : ''}`;
    }
    if (uncommitted) selectorCountCopy = selectorCountCopy.replace('最终注入', '候选材料');
    const persistenceCopy = { saving: '后台保存中；刷新可能丢失本轮回执', sessionOnly: '未保存；仅当前页面可复用', saveUnconfirmed: '已请求宿主保存，结果未确认', chatRecord: '从聊天记录读取', none: '未保存' };
    const selectorBreakdown = selector?.mode === 'local' && Number.isFinite(selector?.localSelectionMs)
      ? `未发起选材接口 · 本地选材 ${Number(selector.localSelectionMs).toFixed(1)} ms`
      : Number.isFinite(selector?.utilityRoundTripMs) && Number.isFinite(selector?.localSelectionMs)
      ? `接口往返（含传输） ${Number(selector.utilityRoundTripMs).toFixed(1)} ms · 本地选材 ${Number(selector.localSelectionMs).toFixed(1)} ms`
      : '接口往返与本地选材未记录';
    let timingCopy = record.terminationEvent === 'GENERATION_STOPPED' || record.terminationEvent === 'GENERATION_ENDED'
      ? `${terminationStatus} · ${Number.isFinite(timings?.totalMs) ? `本轮召回等待 ${Number(timings.totalMs).toFixed(1)} ms` : '本轮召回等待未记录'}${Number.isFinite(timings?.sourceMs) ? ` · 读取 ${Number(timings.sourceMs).toFixed(1)} ms` : ''}${Number.isFinite(timings?.selectorMs) ? ` · 选材 ${Number(timings.selectorMs).toFixed(1)} ms` : ''} · ${selectorBreakdown}`
      : record.reusedReceipt
      ? `${Number.isFinite(timings?.totalMs) ? `本轮复用耗时 ${Number(timings.totalMs).toFixed(1)} ms` : '本轮复用耗时未记录'} · 未发起新选材请求 · 原回执${selectorBreakdown}`
      : record.restoredReceipt
        ? `历史原始耗时：${Number.isFinite(timings?.totalMs) ? `总等待 ${Number(timings.totalMs).toFixed(1)} ms · ` : ''}${Number.isFinite(timings?.selectorMs) ? `选材总等待 ${Number(timings.selectorMs).toFixed(1)} ms · ` : ''}${selectorBreakdown}${Number.isFinite(timings?.sourceMs) ? ` · 读取 ${Number(timings.sourceMs).toFixed(1)} ms` : ''}`
        : timings ? `${Number.isFinite(timings.totalMs) ? `本轮召回等待 ${Number(timings.totalMs).toFixed(1)} ms · ` : ''}${Number.isFinite(timings.selectorMs) ? `选材总等待 ${Number(timings.selectorMs).toFixed(1)} ms · ` : ''}${selectorBreakdown}${Number.isFinite(timings.sourceMs) ? ` · 读取 ${Number(timings.sourceMs).toFixed(1)} ms` : ''}` : '未记录';
    if (!record.restoredReceipt) {
      if (Number.isFinite(timings?.commitMs)) timingCopy += ` · 核验 ${Number(timings.commitMs).toFixed(1)} ms`;
      // 保存耗时单列，不计入放行正文前的召回等待，也不表示落盘已确认。
      if (Number.isFinite(timings?.receiptMs)) timingCopy += ` · 后台保存 ${Number(timings.receiptMs).toFixed(1)} ms`;
      else if (record.receiptPersistence === 'saving') timingCopy += ' · 后台保存中';
    }
    if (uncommitted && record.diagnosticAttempt) timingCopy = `选材与读取耗时来自第 ${record.diagnosticAttempt} 次尝试 · ${timingCopy}`;
    if (selector?.semantic) timingCopy += ` · 向量 ${semanticStatus(selector.semantic.status)} · 候选 ${selector.semantic.candidateCount} · ${Number(selector.semantic.durationMs).toFixed(1)} ms`;
    const lastTiming=record.attemptDiagnostics?.at(-1)?.timings ?? timings;
    const checkedReceipt=uncommitted && (lastTiming?.timeProjections?.some(item=>item.phase==='receipt')
      || Number.isFinite(lastTiming?.recallWork?.stages?.receiptTime));
    if (checkedReceipt) {
      stageCopy.main='已找到旧回执，复核未通过，本轮未注入';
      timingCopy='核对旧回执，未重新选材'+(Number.isFinite(timings?.totalMs)?' · 本轮等待 '+Math.round(timings.totalMs)+' ms':'');
    }
    const incomplete=lastTiming?.timeOutcome?.reason==='incompleteRead' || timings?.timeOutcome?.reason==='incompleteRead';
    const filterReasons = (record.skipReasons ?? []).filter(value => value !== 'historySelectionFallback').map(value=>
      value==='selectedRefsChanged' && incomplete ? '时间记录未能完整核验，本轮未注入'
      : value==='selectedRefsChanged' && checkedReceipt && lastTiming?.timeOutcome?.reason==='batchInputsChanged'
        ? '本次时间核验无法确认与旧回执一致' : skipReasonCopy(value));
    const selectorMetadataCopy = selector?.code ? `${selectorFailureCopy(selector.code)}${selector.httpStatus ? ` · HTTP ${selector.httpStatus}` : ''}${selector.formatStage ? ` · 格式阶段 ${selector.formatStage}` : ''}${selector.sourceStage ? ` · 阶段 ${selector.sourceStage}` : ''}${selector.finishReason ? ` · 结束原因 ${selector.finishReason}` : ''}${selector.sourceLabel && selector.sourceLabel !== '未命名 API' ? ` · 来源 ${selector.sourceLabel}` : ''}${selector.model && selector.model !== 'unknown' ? ` · 模型 ${selector.model}` : ''}${Number.isSafeInteger(selector.transportAttempts) ? ` · 网络尝试 ${selector.transportAttempts}` : ''}${Number.isSafeInteger(selector.requestCharacters) ? ` · 请求约 ${selector.requestCharacters} 字符 / ${selector.requestEstimatedTokens} token` : ''}` : '';
    const errorMetadataCopy = record.error ? `${record.error.code}${record.error.httpStatus ? ` · HTTP ${record.error.httpStatus}` : ''}${record.error.formatStage ? ` · 格式阶段 ${record.error.formatStage}` : ''}${record.error.sourceStage ? ` · 阶段 ${record.error.sourceStage}` : ''}${record.error.finishReason ? ` · 结束原因 ${record.error.finishReason}` : ''}${record.error.sourceLabel && record.error.sourceLabel !== '未命名 API' ? ` · 来源 ${record.error.sourceLabel}` : ''}${record.error.model && record.error.model !== 'unknown' ? ` · 模型 ${record.error.model}` : ''}${Number.isSafeInteger(record.error.transportAttempts) ? ` · 网络尝试 ${record.error.transportAttempts}` : ''}` : '';
    const details = element('dl', 'v3-foundation-grid'); details.append(row('触发用户楼', userFloorCopy(record.userMessageIndex)), row('生成时间', localTimeCopy(record.createdAt)), row('生成类型', generationTypeCopy(record.generationType)), row('收据', checkedReceipt ? '旧回执未通过核验' : record.legacyReadOnly ? '旧版只读记录' : record.restoredReceipt ? '从聊天记录读取 · 本次仅恢复显示' : `${record.reusedReceipt ? '复用' : '新算'} · ${persistenceCopy[record.receiptPersistence] ?? record.receiptPersistence ?? '未知'}`), row('召回旧楼', floors), row('当前人物状态', states), row('人物状态历史变化', changes), row('覆盖范围', coverage ? `记忆 ${coverage.rememberedAiFloors}/${coverage.stableAiFloors} · ${coverage.cseThroughAssistantSeq ? `CSE 到${floorCopy(foundationState, { assistantSeq: coverage.cseThroughAssistantSeq }, '终点楼号未提供')}` : 'CSE 尚未覆盖'}` : '本轮未读取'), stageRow('筛选阶段', stageCopy), row('选材方式', selector?.code ? '智能选材失败' : selectorModeCopy(selector?.mode)), row('智能选材计数', selectorCountCopy), ...(selectorMetadataCopy ? [row('选材失败诊断', selectorMetadataCopy)] : []), ...(errorMetadataCopy ? [row('失败诊断', errorMetadataCopy)] : []), row('耗时', timingCopy), row('来源读取', sourceReadCopy), row('普通过滤说明', filterReasons.join('、') || '无'));
    const verification = recallVerificationCopy(recallVerificationDiagnostic(record));
    if (verification) details.append(row('提交核验详情', verification));
    if (record.diagnosticPhase) details.append(row('所示诊断阶段', `${record.diagnosticAttempt ? `第 ${record.diagnosticAttempt} 次尝试 · ` : ''}${phaseCopy(record.diagnosticPhase)} · ${selectionCopy(record.selectionStatus)}${record.pendingStep ? ` · ${terminationStatus || record.status==='stale' ? '终止时步骤' : '正在'} ${stepCopy(record.pendingStep)}` : ''}${record.lastCompletedStep ? ` · 上一步 ${stepCopy(record.lastCompletedStep)}` : ''}${uncommitted ? ' · 本轮未注入' : ''}`));
    const appendProjection = (value, prefix = '') => {
      const data = projectionDiagnostic(value);
      if (data.reselectedReceipt) details.append(row(prefix+'重新召回','旧回执不再适用，已转入完整召回'));
      if (data.recallWork) {
        const { stages, maxHeartbeatGapMs, from, to, hidden } = data.recallWork;
        const labels = { ...receiptPhaseLabels, input: '输入', source: '来源', history: '历史评分', semantic: '向量查询', fragments:'片段与关联', characters: '人物评分',
          candidates: '候选准备', model: '选材接口', parse: '解析', selection: '选材排版', background: '跨线背景', verify: '提交核验' };
        const parts = Object.entries(stages).map(([key, ms]) => (labels[key] ?? '其他处理') + ' ' + ms + ' ms');
        if (parts.length) details.append(row(prefix + '召回分段', parts.join(' · ')));
        if (maxHeartbeatGapMs != null) {
          const interval = [labels[from], from === to ? null : labels[to]].filter(Boolean).join(' → ');
          details.append(row(prefix + '召回最大心跳间隔', [maxHeartbeatGapMs + ' ms', interval, hidden ? '期间曾切到后台' : ''].filter(Boolean).join(' · ')));
        }
      }
      const names = { key: '整档比对键', annual: '年度设定', publication: '等待本次时间写入', read: '读取', body: '正文', replay: '时间重放', qianshi: '千事投影', compute: '计算', verify: '末尾复核' };
      if (data.pendingStepMs != null) details.append(row('终止时当前步骤', '已等待 ' + data.pendingStepMs + ' ms'));
      if (data.commitAuxiliaryMs != null) details.append(row(prefix + '提交前准备',
        (data.commitBodyMatchMs == null ? '沿用正文匹配' : '正文匹配 ' + data.commitBodyMatchMs + ' ms') + ' · 辅助材料 ' + data.commitAuxiliaryMs + ' ms'));
      for (const item of data.timeProjections ?? []) {
        const label = prefix + (item.phase === 'commit' ? '提交前' : item.phase==='receipt'?'旧回执核验':'选材前') + '时间投影';
        const status = { ready: '完成', unavailable: '未取得投影', timeout: '超时', stopped: '已停止', inProgress: '进行中' }[item.status];
        const parts = [status, '共 ' + item.totalMs + ' ms'];
        if (item.budgetMs != null) parts.push('上限 ' + item.budgetMs + ' ms');
        if (item.cacheHit) parts.push('投影缓存命中');
        if (item.swipeGate || item.swipeCheck || item.swipeScope) parts.push(describeSwipe(item));
        if (item.headRecheck) parts.push('后台登记与核验重叠，'+(item.headRecheck==='confirmed'?'目录补读一致'
          :item.headRecheck==='waiting'?'等待登记结束':item.headRecheck==='reading'?'正在补读目录':'目录补读未通过'));
        if (['timeout', 'stopped'].includes(item.status)) parts.push('停在' + names[item.stage]);
        for (const [key, name] of Object.entries(names)) if (item[key + 'Ms'] != null) parts.push(name + ' ' + item[key + 'Ms'] + ' ms');
        if (item.maxHeartbeatGapMs != null) parts.push('最大心跳间隔 ' + item.maxHeartbeatGapMs + ' ms');
        details.append(row(label, parts.join(' · ')));
        const read = item.read;
        if (!read) continue;
        const owner = { source: '选材前', commit: '提交前', time: '时间模块' }[read.owner];
        const io = [owner + '发起 #' + read.id, read.shared ? '第 ' + read.joinedMs + ' ms 加入' : '发起读取', '共用方 ' + read.joins,
          '缓存代次 ' + read.epoch, read.snapshotHit ? '快照命中' : '批读 ' + read.batches + ' 批'];
        if (read.reusedBatches) io.push('复用已核对的旧记录 ' + read.reusedBatches + ' 条');
        if (read.sinceInvalidationMs != null) io.push('距上次失效 ' + read.sinceInvalidationMs + ' ms');
        if (read.invalidatedMs != null) io.push('读取后第 ' + read.invalidatedMs + ' ms 失效');
        if (read.windows) io.push('排队与等锁 ' + read.queueMs + ' ms', '桥往返 ' + read.nativeMs + ' ms', '原生读取 ' + read.reads + ' 次');
        details.append(row(label + '读取', io.join(' · ')));
      }
    };
    // 准备子阶段只展示枚举与计时；历史回执没有尝试列表时沿已封签的可选计时恢复。
    if (!record.attemptDiagnostics?.length) appendProjection(timings);
    if (!record.attemptDiagnostics?.length && timings?.preparationAttempts?.length) details.append(row('准备等待', preparationCopy(timings.preparationAttempts)));
    for (const attempt of record.attemptDiagnostics ?? []) {
      const attemptError = attempt.error;
      const attemptSelector = attempt.selectorDiagnostic;
      const attemptMetadata = attemptError ? `${attemptError.code}${attemptError.httpStatus ? ` · HTTP ${attemptError.httpStatus}` : ''}${attemptError.formatStage ? ` · 格式阶段 ${attemptError.formatStage}` : ''}${attemptError.sourceStage ? ` · 阶段 ${attemptError.sourceStage}` : ''}${attemptError.finishReason ? ` · 结束原因 ${attemptError.finishReason}` : ''}${attemptError.sourceLabel && attemptError.sourceLabel !== '未命名 API' ? ` · 来源 ${attemptError.sourceLabel}` : ''}${attemptError.model && attemptError.model !== 'unknown' ? ` · 模型 ${attemptError.model}` : ''}${Number.isSafeInteger(attemptError.transportAttempts) ? ` · 网络尝试 ${attemptError.transportAttempts}` : ''}${Number.isSafeInteger(attemptSelector?.requestCharacters) ? ` · 请求约 ${attemptSelector.requestCharacters} 字符 / ${attemptSelector.requestEstimatedTokens} token` : ''}` : '';
      details.append(row(`第 ${attempt.attempt} 次尝试`, `${phaseCopy(attempt.phase)} · ${selectionCopy(attempt.selectionStatus)}${attemptMetadata ? ` · ${attemptMetadata}` : ''}${Number.isFinite(attempt.timings?.totalMs) ? ` · ${Number(attempt.timings.totalMs).toFixed(1)} ms` : ''}`));
      if (attempt.timings?.preparationAttempts?.length) details.append(row(`第 ${attempt.attempt} 次准备`, preparationCopy(attempt.timings.preparationAttempts)));
      appendProjection(attempt.timings, record.attemptDiagnostics.length > 1 ? '第 ' + attempt.attempt + ' 次' : '');
    }
    const vectorRequest = selector?.semantic?.request;
    if (vectorRequest) {
      const vectorPhase = { request: '等待响应', response: '读取结果', validation: '校验结果', complete: '完成' };
      details.append(row('向量请求', `${vectorPhase[vectorRequest.phase] ?? '未记录'} · ${vectorRequest.inputCharacters ?? '未知'} 字符 · 上限 ${vectorRequest.timeoutMs ?? '未知'} ms${Number.isSafeInteger(vectorRequest.httpStatus) ? ` · HTTP ${vectorRequest.httpStatus}` : ''}${Number.isFinite(vectorRequest.responseHeadersMs) ? ` · 响应可读 ${vectorRequest.responseHeadersMs} ms` : ' · 响应尚未可读'}${Number.isFinite(vectorRequest.responseBodyMs) ? ` · 结果读取 ${vectorRequest.responseBodyMs} ms` : ''}`));
    }
    const countCopy = values => values.length ? String(values.length) : '0';
    const materialLabel = record.restoredReceipt || record.legacyReadOnly ? '历史展示' : uncommitted ? '候选材料（本轮未注入）' : '本轮选入';
    const selectedCountCopy = `${materialLabel}：旧楼 ${countCopy(record.selectedFloors ?? [])} · 当前状态 ${countCopy(record.selectedStates ?? [])} · 历史变化 ${countCopy(record.selectedCseChanges ?? [])}${Number.isSafeInteger(stages?.locationReferenceCount) ? ` · 地点参照 ${stages.locationReferenceCount}` : ''}${[stages?.timeCorrectionCount, stages?.timeReminderCount].every(Number.isSafeInteger) ? ` · 时间参考 ${stages.timeCorrectionCount + stages.timeReminderCount}` : ''}`;
    const tokenSummary = Number.isSafeInteger(stages?.estimatedTokenCount) && Number.isSafeInteger(stages?.estimatedTokenBudget)
      ? `${stages.estimatedTokenCount}/${stages.estimatedTokenBudget}（保守估算）` : '未记录';
    const totalWaitCopy = Number.isFinite(timings?.totalMs)
      ? `${record.restoredReceipt ? '历史耗时' : record.reusedReceipt ? '复用耗时' : '本轮召回等待'} ${ (Number(timings.totalMs) / 1000).toFixed(1) } 秒`
      : record.restoredReceipt ? '历史耗时未记录' : record.reusedReceipt ? '复用耗时未记录' : '召回等待未记录';
    const semantic = selector?.semantic;
    let vectorSummary = '向量未记录';
    if (semantic) {
      const schemaHasWitnesses = Number(record.schemaVersion) >= 17 || (record.selectedFloors ?? []).some(value => Array.isArray(value?.rawWitnesses));
      const rawWitnessCount = schemaHasWitnesses
        ? (record.selectedFloors ?? []).reduce((sum, value) => sum + (Array.isArray(value?.rawWitnesses) ? value.rawWitnesses.length : 0), 0)
        : null;
      const summaryWitnessCount = (record.selectedFloors ?? []).reduce((sum, value) => sum + (Array.isArray(value?.summaryWitnesses) ? value.summaryWitnesses.length : 0), 0);
      const statusCopy = semanticStatus(semantic.status);
      const witnessLabel = uncommitted ? '候选原文段' : record.restoredReceipt || record.legacyReadOnly ? '历史选入原文段' : '选入原文段';
      vectorSummary = `向量 ${statusCopy} · 候选 ${Number.isSafeInteger(semantic.candidateCount) ? semantic.candidateCount : '未记录'} · ${rawWitnessCount === null ? '原文段未记录' : `${witnessLabel} ${rawWitnessCount}`}${summaryWitnessCount ? ` · 历史人工摘要 ${summaryWitnessCount}条` : ''}`;
    }
    // 候选与历史材料不得伪装成本轮注入；将诊断折叠也不应影响复制完整回执。
    const overview = element('div', 'v3-foundation-grid qqj-recall-overview');
    overview.append(row('本轮材料', selectedCountCopy), row('来源楼号', floors), row('召回等待', totalWaitCopy), row('向量', vectorSummary), row('Token', tokenSummary));
    body.append(overview);
    const diagnosticDrawer = setDetailsState(element('details', 'qqj-management-drawer qqj-recall-diagnostics'), 'recall-diagnostics', false);
    const diagnosticSummary = element('summary', 'qqj-section-summary'); diagnosticSummary.append(element('strong', '', '诊断'), element('span', 'v3-memory-status', '按需展开')); diagnosticDrawer.append(diagnosticSummary);
    const diagnosticBody = element('div', 'qqj-management-drawer-body'); diagnosticBody.append(details); diagnosticDrawer.append(diagnosticBody); body.append(diagnosticDrawer);
    const safeError = errorMessage(state?.lastRecallError) || errorMessage(record.error); if (safeError) body.append(element('p', 'v3-foundation-feedback error', safeError));
    const errorCode = state?.lastRecallError?.code ?? record.error?.code;
    if (errorCode) diagnosticBody.append(element('p', 'settings-hint', `错误代码：${errorCode}`));
    const copyButton = element('button', 'secondary-action qqj-recall-copy', '复制回执'); copyButton.type = 'button'; copyButton.setAttribute('aria-label', '复制召回回执诊断');
    summary.append(copyButton);
    const copyFeedback = element('p', 'settings-result'), copyFallback = element('div'); body.append(copyFeedback, copyFallback);
    copyButton.addEventListener('click', async event => {
      event.preventDefault(); event.stopPropagation();
      const excluded = new Set(['召回旧楼', '当前人物状态', '人物状态历史变化']);
      const nodeCopy = node => node.children?.length ? Array.from(node.children).map(nodeCopy).filter(Boolean).join(' ') : node.textContent || '';
      // 复制时读最新时间记录，才能包含回执显示之后发出的主楼请求；不附别轮或刷新前的记录。
      const latest = readRecallState();
      const requests = Number.isSafeInteger(record.requestDiagnosticId) && latest?.lastRecall?.requestDiagnosticId === record.requestDiagnosticId
        ? latest.requestDiagnostic : null;
      const stamp = value => Number.isFinite(value) ? new Date(value).toISOString() : '未记录';
      const requestCopy = !requests || requests.status === 'unavailable' ? ['请求计时：未记录（刷新后不可恢复）。']
        : requests.status === 'unsupported' ? ['请求计时：浏览器不支持。']
        : ['请求计时（UTC，仅 HTTP，可能含后台请求；首响应不代表模型首字）：',
          ...(requests.requests ?? []).map((item, index) => `${index + 1}. ${item.label}：发起 ${stamp(item.startedAt)} · 发送 ${stamp(item.requestStartedAt)} · 首响应 ${stamp(item.responseStartedAt)} · 完成 ${stamp(item.finishedAt)}`),
          ...(requests.droppedCount ? [`仅保留最近 64 条；较早 ${requests.droppedCount} 条已略去。`] : [])];
      const value = [`召回回执：${recallStatus}`, ...Array.from(details.children).filter(node => !excluded.has(node.children[0]?.textContent)).map(node => nodeCopy(node)),
        `实际注入：${record.restoredReceipt || record.legacyReadOnly ? '历史展示，不代表本轮' : record.injectionText && !uncommitted ? '有' : '无'}；旧楼 ${record.selectedFloors?.length ?? 0}，状态 ${record.selectedStates?.length ?? 0}，变化 ${record.selectedCseChanges?.length ?? 0}`,
        ...requestCopy,
        ...(errorCode ? [`错误代码：${errorCode}`, `错误：${publicErrorMessage({ code: errorCode }, { fallback: '召回未完成，请按错误代码检查。' })}`] : []), ...(errorMetadataCopy ? [`安全错误诊断：${errorMetadataCopy}`] : [])].join('\n');
      copyFeedback.textContent = await copy(value, { local: true }); copyFallback.replaceChildren();
      if (copyFeedback.textContent !== '已复制。') { const input = element('textarea', 'v3-diagnostic-fallback qqj-recall-copy-fallback'); input.value = value; input.readOnly = true; input.setAttribute('aria-label', '召回回执诊断复制文本'); copyFallback.append(input); }
    });
    if (record.legacyReadOnly) body.append(element('p', 'settings-hint', '这是旧版只读记录，不会复用、注入或升级为当前回执。'));
    if (record.injectionText) {
      body.append(element('pre', 'v3-recall-injection', record.injectionText));
      if ((record.skipReasons ?? []).includes('memoryNotReady')) body.append(element('p', 'settings-hint', '当前仍有摘要或人物状态缺口；本轮已注入能确认归属的已保存部分，正文继续生成。'));
    }
    else if (record.status === 'empty' || record.status === 'completed-empty') body.append(element('p', 'settings-hint', '本轮没有需要注入的记忆。'));
    else if ((record.skipReasons ?? []).includes('uninitialized')) body.append(element('p', 'settings-hint', '尚未开始记录，本轮不注入普通记忆，正文继续生成。'));
    else if ((record.skipReasons ?? []).includes('sourceStale')) body.append(element('p', 'settings-hint', '本次读取的记忆来源已失效，本轮已跳过普通记忆注入。'));
    else if ((record.skipReasons ?? []).includes('sourceUnavailable')) body.append(element('p', 'settings-hint', '记忆来源暂不可用，本轮未注入普通记忆。'));
    else if ((record.skipReasons ?? []).includes('memoryPreparationTimeout')) body.append(element('p', 'settings-hint', '记忆在准备期限内未准备完成，本轮未注入普通记忆。'));
    else if ((record.skipReasons ?? []).includes('memoryPreparationFailed')) body.append(element('p', 'settings-hint', '记忆准备失败，本轮未注入普通记忆。'));
    else if ((record.skipReasons ?? []).includes('memoryRebuilding')) body.append(element('p', 'settings-hint', '历史记忆正在后台重建；本轮没有注入不完整的记忆。'));
    else if ((record.skipReasons ?? []).includes('memoryNotReady')) body.append(element('p', 'settings-hint', (record.skipReasons ?? []).includes('coverageUnconfirmed') ? '当前记忆与正文对应关系尚未确认；本轮未注入普通记忆，正文已继续生成。' : '当前存在历史记忆缺口；本轮没有找到可注入的已保存普通记忆，正文已继续生成。'));
    drawer.append(body); return drawer;
  };
}
