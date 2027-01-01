import { diagnosticCode, errorFields } from '../v3/error-diagnostic.js';
import { ttDaily } from '../tt-daily.js';
import { recallHistoryPanel } from './recall-history-panel.js';
import { describeSend } from '../v3/send-timeline.js';
import { describeTiming } from '../tt-first-send.js';
import { projectionDiagnostic } from '../v3/recall-time-check.js';
import { errorMessage } from './foundation-view-support.js';
import { memoryParticipantsForDisplay } from '../v3/memory-participants.js';
import { recordPersistenceDiagnostic, sanitizeSensitiveText } from '../v3/safe-metadata.js';
import { preparationContextDiagnostic } from '../v3/preparation-diagnostic.js';
import { projectCseSubjectDiagnostic } from '../v3/cse-failure-diagnostic.js';
import { safePrefixDifference } from '../v3/memory-prefix-diagnostic.js';
import { createInlineSelect } from './inline-select.js';
import { createOperationMenuController } from './operation-menu-controller.js';
import { openPeopleOrderDialog } from './people-interactions.js';
import { publicErrorMessage, sameErrorDetails } from '../public-error.js';
import { createHistoryReplace } from './history-replace.js';
import { formatStoryTime, mainlineTimeText } from '../v3/time-engine.js';
import { floorCopy, validMessageIndex, text, statusCopy, workBusy, plainSearchIncludes, searchSnippet } from './foundation-view-support.js';
import { createFoundationEditors } from './foundation-editors.js';
import { createFoundationPeopleView } from './foundation-people-view.js';
import { createFoundationRecallDetails, recallVerificationDiagnostic } from './foundation-recall-details.js';

const effectiveStatus = state => state.status === 'idle' ? state.foundationStatus : state.status;
const waitingForConfirmation = state => (state.unregisteredCandidates ?? []).filter(candidate => candidate.reason !== 'waitingNextUser').length;
const timeFailureCopy = state => state?.active || ['waiting', 'disabled'].includes(state?.status) ? ''
  : state?.last?.automaticFailure || state?.last?.status === 'failed' || state?.status === 'failed' ? '更新失败'
    : state?.last?.status === 'partial' || state?.status === 'partial' ? '部分未更新'
      : state?.last?.status === 'interrupted' ? '更新未完成' : '';
// A saved failure can reappear on reopening the chat. Show its original time.
function timeFailureDetail(state) {
  const failure = state?.last?.failure;
  const badPacket = state?.last?.status === 'partial' && failure?.phase === 'compile' && failure.code === 'QQJ_COMPLETION_JSON';
  if (state?.last?.automaticFailure || !(badPacket || state?.last?.status === 'failed'
    && failure?.phase === 'saving' && failure.code === 'BACKEND_TIMEOUT')) return '';
  const date = new Date(Number.isSafeInteger(failure.at) && failure.at > 0 ? failure.at : NaN);
  const pad = value => String(value).padStart(2, '0');
  const when = Number.isFinite(date.getTime())
    ? `（${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}）` : '';
  return (badPacket ? '上次返回格式异常' : '上次保存超时') + when;
}
function timeOutputDiagnostic(failure) {
  const data = failure?.output;
  if (failure?.phase !== 'compile' || !data) return {};
  return { output: {
    shape: ['array','string','multiple','invalid','unclosed','large','text','empty'].includes(data.shape) ? data.shape : 'unknown',
    finish: ['stop','length','max_tokens','content_filter','tool_calls','function_call','other'].includes(data.finish) ? data.finish : 'unknown',
    characters: countDiagnostic(data.characters),
  } };
}
// 只复制时间校验器的固定原因；旧汇总 message 仅用于命中这些常量，不输出自由文本。
const TIME_ITEM_FAILURE_REASONS = new Set([
  '当前评估只能更新选入的活跃事项。', '当前评估缺少推测、无法判断原因或退出理由。',
  '时间事项身份或字段无效。', '来源编号未在本次请求中出现。', '时间事项人物归属不明确。',
  '时间事项人物未在正文明确出现。', '时间事项来源无效。', '时间事项重复。', '时间事项缺少原观察。',
  '退出跟进只允许已有活跃身体事项，并需单独提供退出理由。', '归并组字段无效。',
  '归并组存在重复、自归并或交叉事项。', '归并组必须使用输入的同人物同类型事项。',
  '归并成员来源不完整。', '归并组含无效事项更新。', '归并主项缺少当前评估。',
  '已手动解除归并，缺少新观察不能重新归并。', '归并组不能撤销已停止或结束的事项。',
  '本次未返回该事项的有效当前评估。',
]);

const memoryFloorTitle = (state, floor) => {
  if (floor?.frozen !== true) return floorCopy(state, floor, '楼号未提供', { knownFloor: true });
  const origin = floor.sourceOrigin;
  const number = validMessageIndex(origin?.sourceMessageIndex) ? `第 ${origin.sourceMessageIndex} 楼` : floorCopy(state, floor, '归档楼', { knownFloor: true });
  const source = typeof origin?.sourceHostChatId === 'string' ? origin.sourceHostChatId.trim() : '';
  return source ? `${number} · ${source.replace(/\.jsonl$/iu, '')}` : number;
};

const waitingFloorCopy = value => ({
  waitingNextUser: '等待下一条用户消息',
  waitingEarlierFloor: '等待前面楼层处理',
  pendingRegistration: '等待登记楼层',
  consecutiveAssistant: '连续 AI，尚待确认',
  registrationNeedsReview: '消息对应关系待核对',
  emptyAfterSanitizing: '正文未识别',
})[value] ?? '尚待确认';
const waitingFloorExplanation = value => ({
  waitingNextUser: '尚未摘要，发送下一条用户消息后检查。',
  waitingEarlierFloor: '尚未摘要，先确认前面的 AI 楼。',
  pendingRegistration: '本楼已符合稳定条件，点击「记忆管理 → 刷新状态」登记后可继续补齐摘要。',
  consecutiveAssistant: '尚未摘要，请到「千结」页顶部，点击「确认连续 AI 并分别记录」。',
  registrationNeedsReview: '尚未摘要，需核对楼层与记忆的对应关系。',
  emptyAfterSanitizing: '原文经包裹符清洗后没有可提取正文。请检查原文包裹符及「设置 → 通用设置 → 提示词与包裹符 → 包裹符」中的“保留包裹符”和“清洗包裹符”。',
})[value] ?? '这一楼尚未摘要，正在等待确认。';
const reviewReasonCopy = value => {
  if (!value?.code) return '无';
  const label = ({
    indexNeedsReseal: '索引需要整理', stableCountMismatch: '稳定楼数量不符', candidateCountMismatch: '当前聊天楼数量不符',
    locatorMismatch: '楼位置已变化', markerMismatch: '消息记忆标识不一致', fingerprintMismatch: '楼正文指纹不一致', missingRoot: '记忆根记录缺失',
  })[value.code] ?? '记忆图与当前聊天不一致';
  const floor = validMessageIndex(value.messageIndex) ? ` · 实际第 ${value.messageIndex} 楼` : '';
  const counts = Number.isSafeInteger(value.expectedCount) && Number.isSafeInteger(value.actualCount) ? ` · 记录 ${value.expectedCount} / 当前 ${value.actualCount}` : '';
  const marker = Object.hasOwn(value, 'markerStatus')
    ? ` · 消息标识：${({ none: '无', valid: '有效', foreign: '来自其他聊天', invalid: '无效' })[value.markerStatus] ?? '未知'}`
    : '';
  const fingerprintLabels = [
    ['rawFingerprintMatches', '原始正文'],
    ['canonicalFingerprintMatches', '清洗后正文'],
    ['sanitizerFingerprintMatches', '清洗规则'],
  ];
  const mismatches = fingerprintLabels.filter(([key]) => value[key] === false).map(([, copy]) => copy);
  const fingerprints = mismatches.length ? ` · 不一致：${mismatches.join('、')}` : '';
  const binding = value.bindingIssue === 'markerConflict' ? ' · 绑定冲突：消息标识指向当前记录之外的楼'
    : ['duplicateMarker', 'duplicateBinding'].includes(value.bindingIssue) ? ' · 绑定冲突：多楼共用同一标识' : '';
  return `${label}${floor}${counts}${marker}${binding}${fingerprints}`;
};

const memoryBusy = state => Boolean((state.activeExtraction && state.activeExtraction.phase !== 'analyzingCse') || ['revising', 'checkingFloor', 'extracting', 'reconciling', 'committing'].includes(state.activeMemoryWork?.phase) || state.activeAutoMemory?.phase === 'extracting');
const cseBusy = state => Boolean(state.activeCse || state.activeMemoryWork?.phase === 'analyzingCse' || state.activeAutoMemory?.phase === 'analyzingCse');
const workPhaseCopy = state => {
  const parent = state.activeMemoryWork?.phase ?? state.activeAutoMemory?.phase;
  if (state.activeExtraction?.phase === 'committing' && (!parent || parent === 'extracting')) return '正在保存摘要';
  const phase = parent ?? state.activeExtraction?.phase ?? state.activeCse?.phase;
  if (state.activeMemoryWork?.kind === 'manual' && phase === 'extracting' && state.activeExtraction?.phase === 'extracting') return '正在等模型回复';
  return ({ checkingFloor: '正在核对本楼', reconciling: '正在同步楼层', syncing: '正在同步记忆状态', extracting: '正在提取摘要', analyzingCse: '正在分析人物状态', revisingCse: '正在保存人物状态', committing: '正在保存结果', resetting: '正在重建后端数据', revising: '正在保存修订' })[phase] ?? '正在处理';
};
const IDENTITY_HOST_STEPS = new Set(['identityBeforeSave', 'identitySave', 'identityVerify', 'chatList', 'metadataSave']);
const DIAGNOSTIC_STATUS = new Set(['idle', 'preparing', 'ready', 'error', 'disabled', 'suspended', 'running', 'uninitialized', 'stale', 'needsReview', 'conflict', 'empty', 'skipped', 'failed', 'partial', 'pending', 'noChange', 'notApplicable', 'unavailable', 'syncing', 'caughtUp', 'waitingRealtime', 'pendingRebuild', 'rebuilding', 'paused', 'completed', 'deleting', 'historicalDebt', 'realtimeTail', 'notReady', 'unknown']);
const DIAGNOSTIC_PHASE = new Set(['preparing', 'checkingIndexes', 'migrating', 'loading', 'inspecting', 'generating', 'generatingAvatar', 'building', 'sealing', 'savingProfile', 'savingSelection', 'savingAvatar', 'deleting', 'deletingPerson', 'qianshiHistory', 'qianshiRejudge', 'organizingPlaces', 'cleaning', 'scanning', 'trashGc', 'checking', 'updating', 'request', 'capturing', 'completed', 'stale', 'retryableError', 'anchor', 'load', 'foundation', 'checkingFloor', 'extracting', 'validating', 'committing', 'resetting', 'reconciling', 'syncing', 'analyzingCse', 'revisingCse', 'revising', 'baseline', 'analyzing', 'correcting', 'pending', 'input', 'source', 'selecting', 'receipt', 'starting', 'deletingRecords', 'deletingBinding', 'clearingHost', 'unknown']);
const DIAGNOSTIC_KIND = new Set(['manual', 'auto', 'unknown']);
const DIAGNOSTIC_REVIEW_REASON = new Set(['missingRoot', 'indexNeedsReseal', 'stableCountMismatch', 'candidateCountMismatch', 'locatorMismatch', 'markerMismatch', 'fingerprintMismatch']);
const DIAGNOSTIC_MARKER_STATUS = new Set(['none', 'valid', 'foreign', 'invalid']);
const DIAGNOSTIC_BINDING_ISSUE = new Set(['markerConflict', 'duplicateMarker', 'duplicateBinding', 'markerRejected', 'ambiguousLocatorCanonical', 'ambiguousFingerprint', 'archiveFloorMissing']);
const VECTOR_RUNTIME_STATUS = new Set(['idle', 'building', 'ready', 'error']);
const VECTOR_BUILD_STATUS = new Set(['building', 'ready', 'failed', 'cancelled', 'skipped']);
const VECTOR_BUILD_PHASE = new Set(['source', 'cache', 'embedding', 'verification', 'save', 'complete']);
const VECTOR_REQUEST_PHASE = new Set(['request', 'response', 'validation', 'complete']);
const VECTOR_REQUEST_STAGE = new Set(['request_prepared', 'fetch_call_start', 'fetch_called', 'response_headers', 'response_body', 'complete', 'aborted']);
const DIAGNOSTIC_PREPARE_STEP = new Set(['synchronizing', 'snapshotClone', 'sourceSelection', 'sourceSanitization', 'timeSources', 'identityDirectory', 'qianshiCandidates', 'extractorEnvelope', 'dependencySnapshot', 'rootCheck', 'extractorHandoff']);
const AUTOMATION_DETAILS = new Set(['Graphology 检测到重复图边。', '结构化复制失败。', '类型检查失败。', '插件内部错误码已记录。', '未分类错误。']);
const enumDiagnostic = (value, allowed) => allowed.has(value) ? value : 'unknown';
const booleanDiagnostic = value => typeof value === 'boolean' ? value : 'unknown';
const countDiagnostic = value => Number.isSafeInteger(value) && value >= 0 ? value : 'unknown';
const presenceDiagnostic = (source, key) => source && Object.hasOwn(source, key) ? Boolean(source[key]) : 'unknown';
const operationDiagnostic = (value, { kind = false } = {}) => value
  ? { present: true, ...(kind ? { kind: enumDiagnostic(value.kind, DIAGNOSTIC_KIND) } : {}), phase: enumDiagnostic(value.phase, DIAGNOSTIC_PHASE) }
  : { present: false, ...(kind ? { kind: null } : {}), phase: null };
const REQUEST_PHASES = new Set(['preparing', 'fetch', 'responseBody', 'sseBody', 'normalize', 'compile', 'validating', 'saving']);
const TIME_FAILURE_PHASES = new Set(['preparing', 'request', 'compile', 'compilePartial', 'sourceValidation', 'saving']);
const requestDiagnostic = value => value ? {
  phase: enumDiagnostic(value.phase, REQUEST_PHASES), outcome: enumDiagnostic(value.outcome, new Set(['running', 'completed', 'failed', 'cancelled'])),
  ...Object.fromEntries(['startedAt', 'endedAt', 'elapsedMs', 'phaseElapsedMs', 'attemptElapsedMs', 'attempts', 'timeoutMs', 'fromAssistantSeq', 'toAssistantSeq'].map(key => [key, value[key] === null ? null : countDiagnostic(value[key])])),
  error: errorDiagnostic(value.error), lastAttemptError: value.lastAttemptError ? { ...errorDiagnostic(value.lastAttemptError),
    attempt: countDiagnostic(value.lastAttemptError.attempt), at: countDiagnostic(value.lastAttemptError.at), phase: enumDiagnostic(value.lastAttemptError.phase, REQUEST_PHASES) } : null,
} : null;
function reviewReasonDiagnostic(value, sourceKnown = true) {
  if (!sourceKnown) return { present: 'unknown' };
  if (!value) return { present: false };
  const numberOrNull = (candidate, { zero = false } = {}) => Number.isSafeInteger(candidate) && candidate >= (zero ? 0 : 1) ? candidate : null;
  return {
    present: true,
    code: enumDiagnostic(value.code, DIAGNOSTIC_REVIEW_REASON),
    assistantSeq: numberOrNull(value.assistantSeq),
    messageIndex: numberOrNull(value.messageIndex, { zero: true }),
    expectedCount: numberOrNull(value.expectedCount, { zero: true }),
    actualCount: numberOrNull(value.actualCount, { zero: true }),
    markerStatus: value.markerStatus === undefined ? null : enumDiagnostic(value.markerStatus, DIAGNOSTIC_MARKER_STATUS),
    bindingIssue: value.bindingIssue === undefined ? null : enumDiagnostic(value.bindingIssue, DIAGNOSTIC_BINDING_ISSUE),
  };
}
const querySteps = new Set(['configIdentity', 'indexLoad', 'eligibility', 'queryCache', 'queryRequest', 'scoring', 'witnessVerification']);
function vectorQueryFailure(query, chatId) {
  if (!chatId || query?.chatId !== chatId || !['timeout', 'error', 'unavailable'].includes(query.status)) return null;
  const loadFailed = query.load?.exitReason === 'readFailed';
  const code = diagnosticCode(query.errorCode) ?? (loadFailed ? diagnosticCode(query.load.backendCode) : null);
  if (code == null && !loadFailed && query.status === 'unavailable') return null;
  const step = query.pendingStep ?? (loadFailed ? 'indexLoad' : query.lastCompletedStep);
  const httpStatus = loadFailed ? query.load.httpStatus : query.request?.httpStatus;
  return { ...errorFields({ code, httpStatus }), ...(querySteps.has(step) ? { step } : {}) };
}

function backendSnapshot(value) {
  if (!value) return null;
  const snapshot = { ...value };
  for (const key of ['latestRead', 'latestWrite', 'lastFailure', 'latestRootRead', 'timedOutRootRead']) {
    if (!value[key]) continue;
    const { backendMessage, backendError, ...record } = value[key];
    if (diagnosticCode(record.code) == null) delete record.code;
    if (typeof diagnosticCode(backendError) === 'string') record.backendError = backendError;
    if (record.outcome === 'httpError' && Number.isSafeInteger(record.httpStatus) && record.httpStatus >= 100 && record.httpStatus <= 599) record.code = 'BACKEND_HTTP';
    snapshot[key] = record;
  }
  return snapshot;
}
function errorDiagnostic(value, sourceKnown = true) {
  if (!sourceKnown) return { present: 'unknown' };
  if (!value) return { present: false };
  const result = { present: true };
  if (value && typeof value === 'object') {
    Object.assign(result, errorFields(value));
    if (typeof value.phase === 'string') result.phase = enumDiagnostic(value.phase, DIAGNOSTIC_PHASE);
    if (Number.isSafeInteger(value.count) && value.count > 0) result.count = value.count;
    if (typeof value.lastFailedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value.lastFailedAt) && Number.isFinite(Date.parse(value.lastFailedAt))) result.lastFailedAt = value.lastFailedAt;
    if (value.code === 'V3_MEMORY_PREFIX_CHANGED') {
      const difference = safePrefixDifference(value.prefixDifference);
      if (difference) result.prefixDifference = difference;
    }
  }
  return result;
}
function preparationErrorFields(value) {
  if (!value || typeof value !== 'object') return {};
  const fields = preparationContextDiagnostic(value);
  if (typeof value.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,79}$/u.test(value.name)) fields.name = value.name;
  if (Number.isSafeInteger(value.code) || typeof value.code === 'string' && /^(?:(?:QQJ|V3|CHAT_SESSION|QIANQIANJIE|QIANSHI)_[A-Z0-9_]{1,80}|BACKEND_(?:TIMEOUT|NETWORK|HTTP))$/u.test(value.code)) fields.code = value.code;
  return fields;
}
function automationErrorDiagnostic(value, sourceKnown = true) {
  const result = errorDiagnostic(value, sourceKnown);
  if (result.present !== true) return result;
  const safeName = typeof value?.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,79}$/u.test(value.name) ? value.name : null;
  const safeCode = diagnosticCode(value?.code);
  const safeLocation = typeof value?.location === 'string' && /^(?:src\/[A-Za-z0-9_./-]+\.js|index\.js|dist\/qqj-app\.js):[1-9]\d{0,6}:[1-9]\d{0,6}$/u.test(value.location) ? value.location : null;
  const failedAt = typeof value?.lastFailedAt === 'string' && Number.isFinite(Date.parse(value.lastFailedAt)) ? value.lastFailedAt.slice(0, 80) : null;
  return {
    ...result,
    name: safeName,
    code: safeCode,
    prepareStep: value?.prepareStep == null ? null : enumDiagnostic(value.prepareStep, DIAGNOSTIC_PREPARE_STEP),
    detail: AUTOMATION_DETAILS.has(value?.detail) ? value.detail : null,
    location: safeLocation,
    lastFailedAt: failedAt,
  };
}
const diagnosticVersion = value => typeof value === 'string' && /^[0-9A-Za-z][0-9A-Za-z.-]{0,39}$/.test(value) ? value : 'unknown';
const timeDisplay = chronology => [...new Set((chronology ?? []).map(item => item?.time?.sourceText || item?.time?.normalized || item?.description).map(item => String(item ?? '').trim()).filter(Boolean))].join('；');
const floorTimeDisplay = (memory, floor) => {
  const chronology = memory?.chronology ?? [], saved = floor?.manualTime ? timeDisplay(chronology)
    : mainlineTimeText(memory);
  const extracted = String(floor?.timeFallback ?? '').trim();
  if (floor?.manualTime) return saved;
  return extracted || saved;
};

export function createV3FoundationView({ runtime, recallRuntime = null, vectorRuntime = null, onOpenVectorSettings = null, peopleRuntime = null, timeRuntime = null, memoryManagement = null, sessionStateProvider = null, prepareSession = null, rewriteActivity = null, backendDiagnosticProvider = null, pluginDiagnosticProvider = null, pluginVersion = 'unknown', documentRef = globalThis.document, navigatorRef = globalThis.navigator, confirmImpl: rawConfirmImpl = options => globalThis.confirm?.(typeof options === 'string' ? options : `${options?.title ?? '请确认'}\n\n${options?.body ?? ''}`) === true, chooseImpl = null, infoImpl = () => Promise.resolve(true), customImpl: rawCustomImpl = null, cancelDialogImpl = null } = {}) {
  if (!runtime || ['getState', 'refreshStatus', 'confirmLatest'].some(name => typeof runtime[name] !== 'function')) throw new TypeError('V3 foundation view runtime 无效');
  if (recallRuntime && typeof recallRuntime.getState !== 'function') throw new TypeError('V3 recall view runtime 无效');
  if (peopleRuntime && typeof peopleRuntime.getState !== 'function') throw new TypeError('V3 people workspace runtime 无效');
  if (memoryManagement && (typeof memoryManagement.getState !== 'function' || typeof memoryManagement.deleteCurrent !== 'function')) throw new TypeError('当前聊天记忆管理器无效');
  if (sessionStateProvider !== null && typeof sessionStateProvider !== 'function') throw new TypeError('聊天身份状态 provider 无效');
  if (prepareSession !== null && typeof prepareSession !== 'function') throw new TypeError('聊天身份准备 provider 无效');
  if (!documentRef?.createElement) throw new TypeError('V3 foundation view documentRef 无效');

  let pluginActivity = { busy: false, copy: '' };
  let refreshManagementProgress = null;
  let container = null, active = false, epoch = 0, feedback = '', feedbackFailure = null, refreshFeedback = null, receiptFeedback = '', prequelFeedback = '', fallbackText = '', unsubscribe = null;
  let refreshRequestEpoch = null;
  let page = 'management';
  let foundationState = runtime.getState(), recallState = recallRuntime?.getState?.() ?? null, peopleState = peopleRuntime?.getState?.() ?? null, managementState = memoryManagement?.getState?.() ?? null, chatId = foundationState?.chatId ?? null, healthNode = null, pageFeedbackNode = null, managementFeedbackNode = null;
  let fallbackContainer = null;
  let vectorIndexLink = null, vectorIndexReadErrorNode = null;
  let vectorStatusReadSerial = 0, vectorRefreshQueued = false;
  let vectorBuildState = vectorRuntime?.getState?.() ?? null;
  let vectorReadArmed = false, vectorReadStarted = false, vectorReadPromise = Promise.resolve(), vectorIndexResult = null;
  let syncingChatId = null, ownedDialogActive = false, dialogGeneration = 0;
  const customImpl = typeof rawCustomImpl === 'function' ? options => {
    const generation = ++dialogGeneration;
    ownedDialogActive = true;
    const originalOnClose = options?.onClose;
    const wrapped = { ...options, onClose: (...args) => {
      if (generation === dialogGeneration) ownedDialogActive = false;
      return originalOnClose?.(...args);
    } };
    try { return rawCustomImpl(wrapped); }
    catch (error) { if (generation === dialogGeneration) ownedDialogActive = false; throw error; }
  } : null;
  const confirmImpl = options => {
    const generation = ++dialogGeneration;
    let result;
    try { result = rawConfirmImpl(options); }
    catch (error) { if (generation === dialogGeneration) ownedDialogActive = false; throw error; }
    ownedDialogActive = true;
    return Promise.resolve(result).finally(() => {
      if (generation === dialogGeneration) ownedDialogActive = false;
    });
  };
  const closeOwnedDialog = () => {
    if (!ownedDialogActive) return;
    ownedDialogActive = false;
    dialogGeneration += 1;
    try { cancelDialogImpl?.(); } catch { /* dialog close is best effort during lifecycle teardown */ }
  };
  let recentItemsOpen = false, recentItemsUi = null, recentItemsDialogSuspended = false, showStoppedItems = false, recentItemDraft = null, recentBatchMode = false;
  let memorySearchQuery = '', memoryListPage = 0;
  let renderedMemoryInputs = null, activeMemoryFloorId = null;
  let memoryWorkControls = [], memoryRowWorkControls = [], memoryRowMenus = [];
  const memoryCardStatusViews = new Map();
  const selectedRecentItems = new Map();
  let prequelDraft = null;
  const openState = new Map();
  const operationMenus = createOperationMenuController(documentRef);

  const element = (tag, className = '', value = '') => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (value !== '') node.textContent = value;
    return node;
  };
  const confirmHistoricalMode = async ({ fullRebuild = false } = {}) => {
    const title = fullRebuild ? '完全重构当前聊天记忆' : '补齐当前聊天记忆';
    const hasArchivedPrefix = typeof foundationState?.migrationDescriptorId === 'string' && foundationState.migrationDescriptorId.length > 0;
    const body = fullRebuild
      ? hasArchivedPrefix
        ? '保留归档历史、千人人物资料（含头像与重要人物选择）和前情；重新整理当前部分的摘要与人物状态，并补查时间事项。聊天正文、其他插件数据和全局设置保留。时间事项使用召回 API 独立按正文分批补查，完成后最多追加一次评估，失败不自动重试。'
        : '删除本聊天全部千千结记录后，调用 API 从头重建。摘要、双丝网、千人人物资料、头像、重要人物选择、时间事项、前情及所有人工修改都会清除；聊天正文、其他插件和全局设置保留。时间事项使用召回 API 独立按正文分批补查，完成后最多追加一次评估，失败不自动重试。'
      : '已有摘要和人物状态会保留，只处理缺失部分；刷新页面后不会自动续跑。';
    if (typeof chooseImpl !== 'function') {
      if (!fullRebuild) return Object.freeze({ aggregate: false });
      const confirmed = await Promise.resolve(confirmImpl({ title, body, confirmText: '完全重构', cancelText: '取消' }));
      return confirmed ? Object.freeze({ aggregate: false }) : null;
    }
    const selected = await Promise.resolve(chooseImpl({
      title,
      body,
      note: '压缩模式：每 10 个 AI 楼合成一份记忆，批末分析一次人物状态；请求更少，细节也更少。普通模式逐楼处理。关闭窗口不开始任务。',
      choices: [
        { value: false, label: '否（普通逐楼模式）' },
        { value: true, label: '是（高楼压缩模式）', primary: true },
      ],
    }));
    return typeof selected === 'boolean' ? Object.freeze({ aggregate: selected }) : null;
  };
  const row = (label, value) => { const node = element('div', 'v3-foundation-row'); node.append(element('dt', '', label), element('dd', '', text(value))); return node; };
  const stageRow = (label, value) => {
    const node = element('div', 'v3-foundation-row'), copy = element('dd');
    copy.append(element('div', '', value.main));
    if (value.token) copy.append(element('div', '', value.token));
    node.append(element('dt', '', label), copy); return node;
  };
  const setDetailsState = (node, key, defaultOpen = false) => {
    node.open = openState.has(key) ? openState.get(key) : defaultOpen;
    node.addEventListener('toggle', () => openState.set(key, node.open === true));
    return node;
  };
  const redrawPage = () => render(foundationState);
  const reportFeedback = (message, state = foundationState) => { feedback = message; render(state); };
  const openDetails = key => openState.set(key, true);
  const editors = createFoundationEditors({
    documentRef, element, runtime, customImpl, openDetails, run, readState: () => foundationState,
    redrawPage, isActive: () => active, reportFeedback,
  });
  const { drafts, cseDrafts, openMemoryEditor } = editors;
  const renderRecallDetails = createFoundationRecallDetails({ element, row, stageRow, setDetailsState }, {
    copy, readRecallState: () => recallRuntime?.getState?.(),
  });
  const memoryReplace = createHistoryReplace({ scope: 'memories', runtime, element, confirm: confirmImpl });
  const resetForChat = nextChatId => {
    if (nextChatId === chatId) return false;
    memoryReplace.reset();
    showStoppedItems = false; recentItemDraft = null; recentBatchMode = false; selectedRecentItems.clear();
    if (chatId !== null) { prequelDraft = null; prequelFeedback = ''; }
    chatId = nextChatId;
    for (const [key, draft] of drafts) if (!draft.saving) drafts.delete(key);
    cseDrafts.clear(); peopleView.reset(nextChatId); openState.clear(); recentItemsOpen = false; recentItemsUi = null; memorySearchQuery = ''; memoryListPage = 0; fallbackText = ''; feedback = ''; refreshFeedback = null; refreshRequestEpoch = null;
    return true;
  };
  const sourceChanged = (previous, next) => (previous?.chatId ?? null) !== (next?.chatId ?? null);
  const searchControl = ({ value, placeholder, ariaLabel, onInput, onClear }) => {
    const control = element('div', 'qqj-history-search');
    const input = element('input', 'settings-input qqj-history-search-input'); input.type = 'search'; input.value = value; input.placeholder = placeholder; input.setAttribute('aria-label', ariaLabel);
    const clear = element('button', 'secondary-action qqj-history-search-clear', '清空'); clear.type = 'button'; clear.hidden = !String(value).trim();
    input.addEventListener('input', () => { clear.hidden = !String(input.value).trim(); onInput(input.value); });
    clear.addEventListener('click', () => { input.value = ''; clear.hidden = true; onClear(); input.focus(); });
    control.append(input, clear); return control;
  };
  const sessionErrorCopy = () => {
    const sessionState = readDiagnosticState(sessionStateProvider);
    return sessionState?.status === 'error' ? errorMessage(sessionState.error) || '当前聊天身份准备失败，请稍后重试。' : '';
  };
  const uninitializedCopy = state => {
    if (effectiveStatus(state) !== 'uninitialized') return '';
    if (readDiagnosticState(sessionStateProvider)?.status === 'idle') return '请先打开一个聊天。';
    return state.canInitialize === true || (state.inspectedStableCount ?? 0) > 0
      ? '当前聊天尚未建立记忆，可在记忆管理中点击“补齐缺失”处理已有楼层'
      : state.autoMemoryEnabled === false
        ? '当前聊天尚未开始记录，自动摘要已关闭；后续可在记忆管理中手动“补齐缺失”'
        : '当前聊天尚未开始记录，继续对话后可开始记录';
  };
  const peopleSharedError = state => {
    if (state.pluginEnabled === false) return '';
    const foundationError = errorMessage(state.lastError); if (foundationError) return `共享记忆：${foundationError}`;
    const foundationStatus = effectiveStatus(state);
    if (!['ready', 'running', 'uninitialized'].includes(foundationStatus)) return `共享记忆${statusCopy(foundationStatus)}`;
    const workspaceError = errorMessage(peopleState?.lastError); if (workspaceError) return `重要人物选择：${workspaceError}`;
    if (foundationStatus !== 'uninitialized' && peopleState && ['idle', 'stale', 'error', 'disabled'].includes(peopleState.status)) return `重要人物选择${statusCopy(peopleState.status)}`;
    return '';
  };
  const currentCseError = state => {
    const error = state.lastCseError;
    if (!error?.floorId || !(state.activeCse?.floorId === error.floorId || state.floors?.some(floor => floor.floorId === error.floorId && floor.cse?.status === 'running'))) return error;
    return null;
  };
  const pageFailure = state => {
    const session = sessionErrorCopy(); if (session) return { source: 'session', error: readDiagnosticState(sessionStateProvider)?.error, copy: session };
    const candidates = page === 'memories' ? [['sync', state.memorySyncError], ['foundation', state.lastError], ['extractor', state.lastExtractorError]]
      : page === 'people' ? [['sync', state.memorySyncError], ['shared', peopleSharedError(state)], ['cse', currentCseError(state)], ['cseReplay', state.cseReplayDiagnostic]]
        : [['sync', state.memorySyncError], ['foundation', state.lastError], ['extractor', state.lastExtractorError], ['cse', currentCseError(state)], ['cseReplay', state.cseReplayDiagnostic]];
    for (const [source, error] of candidates) {
      const floorTaskTransportFailure = ['extractor', 'cse'].includes(source) && error?.floorId
        && error.phase !== 'anchor' && ['BACKEND_NETWORK', 'BACKEND_TIMEOUT'].includes(error.code);
      if (state.memorySnapshotStatus === 'ready' && state.memorySyncStatus === 'idle' && floorTaskTransportFailure) continue;
      const copy = errorMessage(error);
      if (copy) return { source, error: source === 'shared' ? state.lastError ?? peopleState?.lastError ?? error : error, copy };
    }
    return null;
  };
  const errorCopy = state => pageFailure(state)?.copy ?? '';
  const replayErrorCopy = state => pageFailure(state)?.source === 'cseReplay' ? '' : errorMessage(state.cseReplayDiagnostic);
  const cseWorkCopy = state => [state.csePendingCount > 0 ? `待分析 ${state.csePendingCount} 楼` : '',
    state.cseFailedCount > 0 ? `待重试 ${state.cseFailedCount} 楼` : ''].filter(Boolean).join(' · ') || '待分析 0 楼';
  const healthCopy = (state, timeSnapshot = null, errorSlot = null) => {
    const ownsError = copy => { if (errorSlot) errorSlot.source = pageFailure(state)?.source; return copy; };
    if (state.pluginEnabled === false) return '千千结已关闭';
    if (pluginActivity.busy && ['memories', 'management'].includes(page) && !errorCopy(state)) return pluginActivity.copy;
    const time = timeSnapshot ?? timeRuntime?.getState?.();
    const sessionError = sessionErrorCopy(); if (sessionError) return ownsError(`记忆读取失败 · ${sessionError}`);
    if (state.memorySnapshotStatus === 'syncing' && !(state.floors ?? []).length) return '正在读取当前聊天记忆';
    if (state.activeExtraction && state.activeExtraction.phase !== 'analyzingCse' && state.activeCse) return `摘要与人物状态并行 · 摘要 ${state.rememberedCount ?? 0}/${state.stableCount ?? 0} 楼 · 人物状态待分析 ${state.csePendingCount ?? 0} 楼`;
    if (state.activeExtraction?.phase === 'analyzingCse') return '摘要已保存，正在分析人物状态';
    if (!memoryBusy(state) && !cseBusy(state) && !workBusy(state) && !errorCopy(state)) {
      if (time?.active) return time.phase === 'saving' ? '正在保存时间事项' : time.phase === 'projecting' ? '正在推算时间状态' : '正在整理时间事项';
      if (page === 'management' && timeFailureCopy(time)) return `时间事项${timeFailureDetail(time) || timeFailureCopy(time)}`;
    }
    if (page === 'memories') {
      if (state.activeMemoryWork?.kind === 'auto' && state.activeMemoryWork.phase === 'reconciling' && !state.activeExtraction) return `正在同步楼层 · 已记忆 ${state.rememberedCount ?? 0}/${state.stableCount ?? 0} 楼`;
      if (memoryBusy(state)) {
        const phase = state.activeMemoryWork?.phase === 'checkingFloor' || ['extracting', 'committing'].includes(state.activeExtraction?.phase) ? workPhaseCopy(state) : '正在处理摘要';
        return `${phase} · ${state.rememberedCount ?? 0}/${state.stableCount ?? 0} 楼${state.activeAutoMemory?.cseBlocked ? ' · 人物状态待重试' : ''}`;
      }
      const failure = pageFailure(state), error = failure?.copy;
      if (error && failure.source === 'extractor' && state.lastExtractorError?.code === 'V3_MEMORY_PREFIX_CHANGED') return ownsError(error);
      if (error) return ownsError(failure.source !== 'extractor' || state.lastExtractorError.floorId === null ? `记忆读取失败 · ${error}`
        : state.lastExtractorError.phase === 'anchor' ? `消息标识保存待重试 · ${error}` : `摘要提取失败 · ${error}`);
      if (cseBusy(state)) return `摘要已保存 · ${state.rememberedCount ?? 0}/${state.stableCount ?? 0} 楼 · 正在分析人物状态`;
      if (state.activeMemoryWork?.phase === 'syncing') return `摘要已保存 · ${state.rememberedCount ?? 0}/${state.stableCount ?? 0} 楼 · 正在同步记忆状态`;
      const uninitialized = uninitializedCopy(state); if (uninitialized) return uninitialized;
      const waiting = waitingForConfirmation(state);
      return `已记忆 ${state.rememberedCount ?? 0}/${state.stableCount ?? 0} 楼${state.unprocessedCount > 0 ? ` · 待摘要 ${state.unprocessedCount} 楼` : ''}${state.failedCount > 0 ? ` · 摘要待重试 ${state.failedCount} 楼` : ''}${waiting ? ` · ${waiting} 楼待登记` : ''}${state.memorySyncStatus === 'syncing' ? ' · 后台同步中' : ''}`;
    }
    if (page === 'people') {
      if (cseBusy(state)) return `正在分析人物状态 · 待分析 ${state.csePendingCount ?? 0} 楼${state.cseFailedCount > 0 ? ` · 待重试 ${state.cseFailedCount} 楼` : ''}`;
      const error = errorCopy(state); if (error) return ownsError(`人物状态需要处理 · ${error}`);
      const uninitialized = uninitializedCopy(state); if (uninitialized) return uninitialized;
      const complete = Math.max(0, (state.rememberedCount ?? 0) - (state.csePendingCount ?? 0) - (state.cseFailedCount ?? 0));
      return `人物状态 ${complete}/${state.rememberedCount ?? 0} 楼 · ${cseWorkCopy(state)}${state.memorySyncStatus === 'syncing' ? ' · 后台同步中' : ''}`;
    }
    if (workBusy(state) || state.status === 'running') return `${workPhaseCopy(state)} · ${state.rebuildCompletedCount ?? state.rememberedCount ?? 0}/${state.rebuildTotalCount ?? state.stableCount ?? 0} 楼${state.activeAutoMemory?.cseBlocked ? ' · 人物状态待重试' : ''}`;
    const failure = pageFailure(state), error = failure?.copy; if (error) return ownsError(failure.source === 'extractor' && state.lastExtractorError?.code === 'V3_MEMORY_PREFIX_CHANGED' ? error : `需要处理 · ${error}`);
    const uninitialized = uninitializedCopy(state); if (uninitialized) return '';
    return `已记忆 ${state.rememberedCount ?? 0}/${state.stableCount ?? 0} 楼${state.failedCount > 0 ? ` · 摘要待重试 ${state.failedCount} 楼` : ''} · 人物状态 ${state.cseReady ? '已跟上' : cseWorkCopy(state)}${time?.status === 'completed' ? ` · 时间推演完成 ${time.last?.items ?? 0} 项，未纳入 ${time.last?.omitted ?? 0} 项` : ''}`;
  };
  const healthClass = state => {
    if (errorCopy(state)) return 'qqj-page-health error';
    const checking = state.pluginEnabled === false || state.memorySnapshotStatus === 'syncing'
      || workBusy(state) || state.status === 'running'
      || (page !== 'people' && (state.failedCount > 0 || state.unprocessedCount > 0))
      || (page !== 'memories' && (state.csePendingCount > 0 || state.cseFailedCount > 0))
      || (page === 'memories' && waitingForConfirmation(state) > 0)
      || !['ready', 'uninitialized'].includes(effectiveStatus(state));
    return `qqj-page-health ${checking ? 'checking' : 'healthy'}`;
  };
  const updateHealth = (state, timeSnapshot = null) => {
    if (!healthNode) return;
    healthNode.textContent = healthCopy(state, timeSnapshot);
    healthNode.hidden = !healthNode.textContent;
    healthNode.className = healthClass(state);
  };
  const updatePageFeedback = state => {
    if (!pageFeedbackNode) return;
    const copy = pageFeedbackCopy(state);
    pageFeedbackNode.textContent = copy;
    pageFeedbackNode.hidden = !copy;
    pageFeedbackNode.className = `v3-foundation-feedback${copy.includes('失败') || (!feedback && errorCopy(state)) ? ' error' : ''}`;
  };
  const captureMemoryInputs = state => ({ chatId: state?.chatId ?? null, rootRevision: state?.rootRevision ?? null,
    headCheckpointId: state?.headCheckpointId ?? null, pluginEnabled: state?.pluginEnabled ?? null,
    foundationStatus: state?.foundationStatus ?? null, memorySnapshotStatus: state?.memorySnapshotStatus ?? null,
    memorySyncStatus: state?.memorySyncStatus ?? null,
    memorySyncError: state?.memorySyncError ? `${state.memorySyncError.code ?? ''}|${state.memorySyncError.message ?? ''}` : '',
    reviewReason: state?.reviewReason ? `${state.reviewReason.code ?? ''}|${state.reviewReason.assistantSeq ?? ''}|${state.reviewReason.messageIndex ?? ''}|${state.reviewReason.bindingIssue ?? ''}` : '',
    stableCount: state?.stableCount ?? null, rememberedCount: state?.rememberedCount ?? null,
    unprocessedCount: state?.unprocessedCount ?? null, failedCount: state?.failedCount ?? null,
    pendingAssistantSeq: state?.pending?.assistantSeq ?? null, pendingMessageIndex: state?.pending?.messageIndex ?? null,
    unregisteredCandidates: state?.unregisteredCandidates, contentIssues: state?.contentIssues, contentIssuesChatId: state?.contentIssuesChatId, consecutiveAssistantConfirmation: state?.consecutiveAssistantConfirmation, bindingIssues: state?.bindingIssues, excludedFloorRecovery: state?.excludedFloorRecovery,
    lastExtractorError: state?.lastExtractorError,
    lastCseError: state?.lastCseError ? `${state.lastCseError.floorId ?? ''}|${state.lastCseError.code ?? ''}|${state.lastCseError.message ?? ''}|${state.lastCseError.lastFailedAt ?? ''}` : '',
    lastError: state?.lastError, lastAutoMemory: state?.lastAutoMemory });
  const sameMemoryInputs = (left, right) => {
    if (!left || !right) return false;
    const current = captureMemoryInputs(right);
    return Object.keys(current).every(key => left[key] === current[key]);
  };
  const trackMemoryRowWorkControl = control => { memoryWorkControls.push(control); memoryRowWorkControls.push(control); };
  const forgetMemoryRows = () => {
    const rowWork = new Set(memoryRowWorkControls);
    memoryWorkControls = memoryWorkControls.filter(control => !rowWork.has(control));
    for (const menu of memoryRowMenus) operationMenus.unregister(menu);
    memoryRowWorkControls = []; memoryRowMenus = [];
    memoryCardStatusViews.clear(); activeMemoryFloorId = null;
  };
  const updateMemoryFloorStatus = (floorId, state) => {
    const view = memoryCardStatusViews.get(floorId);
    if (!view || view.frozen) return;
    const running = floorId === state?.activeExtraction?.floorId && state.activeExtraction.phase !== 'analyzingCse';
    const floor = (state?.floors ?? []).find(item => item.floorId === floorId);
    if (!floor) return;
    const userEdited = floor.summarySource === 'user' && floor.status === 'ready';
    view.card.className = `qqj-memory-card status-${view.hasContentIssue ? 'error' : floor.status}`;
    view.statusNode.textContent = view.hasContentIssue ? '正文未识别' : running ? workPhaseCopy(state) : floor.sourceUnavailable ? '来源待核' : userEdited ? '人工修订' : statusCopy(floor.status);
    view.statusNode.className = `v3-memory-status${userEdited ? ' is-user' : ''}`;
  };
  const updateMemoryFloorStatuses = state => {
    const nextId = state?.activeExtraction?.phase !== 'analyzingCse' ? state?.activeExtraction?.floorId ?? null : null;
    if (activeMemoryFloorId && activeMemoryFloorId !== nextId) updateMemoryFloorStatus(activeMemoryFloorId, state);
    if (nextId) updateMemoryFloorStatus(nextId, state);
    activeMemoryFloorId = nextId;
  };
  const updateMemoryControls = state => {
    for (const control of memoryWorkControls) control.node.disabled = control.disabled(state);
  };
  const managementBusy = state => Boolean(workBusy(state) || managementState?.workBusy || ['deleting', 'failed'].includes(managementState?.status));
  const reviewingRewrite = state => state?.memorySyncStatus === 'needsReview'
    && state.foundationStatus === 'ready' && state.memorySnapshotStatus === 'ready'
    && !state.reviewReason && !state.memorySyncError && !state.lastError && !state.bindingIssues?.length
    && !state.contentIssues?.length && rewriteActivity?.probeMemory?.(state.chatId) === true;
  const reviewCopy = state => {
    const reason = state?.reviewReason;
    if (state?.memorySnapshotStatus === 'ready' && (state.bindingIssues?.length || state.floors?.some(floor => floor.sourceUnavailable))) {
      return '异常楼已跳过，原记录保留。其余已确认楼可继续摘要。可在本页查看对应楼，或复制状态诊断。';
    }
    if (reviewingRewrite(state)) return '推敲正在改写正文，记忆对应关系待核对。请等待回写完成。';
    if (state.syncReviewOrigin === 'displayDiscarded' && !managementBusy(state) && !pluginActivity.busy) {
      return '读取期间聊天或人物资料发生变化，已停止显示旧结果。请点击“刷新状态”重新核对。';
    }
    const copy = ({ stableCountMismatch: '当前消息楼与已存记忆尚未同步。', markerMismatch: '有消息的记忆标记无法对应。', candidateCountMismatch: '有已存记忆楼尚未对应当前消息。', locatorMismatch: '有已存记忆楼的位置尚未对应。', fingerprintMismatch: '有消息与已存记录的正文版本依据不一致。', memoryExclusionChanged: '无需记录的楼标记尚未同步。', indexNeedsReseal: '记忆索引尚待同步。', missingRoot: '当前记忆记录尚未就绪。' })[reason?.code] || '当前记忆的对应关系尚未确认。';
    return copy + (managementBusy(state) || pluginActivity.busy ? '当前任务仍在进行，请等待结束后再刷新状态。'
      : '请点击“刷新状态”。');
  };
  const routineFeedback = () => !feedback || ['正在处理', '需要核对当前聊天记忆', '记忆状态已刷新。', '记忆状态已显示。', '当前聊天已读取完成。', '当前聊天尚未建立记忆，状态已读取完成。', '状态已显示。'].includes(feedback)
    || refreshFeedback !== null && feedback === refreshFeedback;
  const currentFeedback = state => {
    // A successful diagnostic copy shares this line with the review warning.
    const copiedDuringReview = feedback === '已复制。' && state?.memorySyncStatus === 'needsReview'
      && ['memories', 'management'].includes(page) && !refreshSyncing(state) && !pluginActivity.busy;
    if (!routineFeedback() && !copiedDuringReview) return feedback;
    const error = errorCopy(state); if (error) return error;
    if (copiedDuringReview) return feedback + reviewCopy(state);
    if (pluginActivity.busy && ['memories', 'management'].includes(page)) return '';
    if (['memories', 'management'].includes(page) && !refreshSyncing(state) && (effectiveStatus(state) === 'needsReview' || state.memorySyncStatus === 'needsReview')) return reviewCopy(state);
    if (page === 'management' && refreshRequestEpoch === null && !refreshSyncing(state)) return '';
    return feedback === statusCopy('running') ? '' : feedback;
  };
  const errorAlreadyInHealth = state => {
    const owner = {}; healthCopy(state, null, owner);
    return Boolean(owner.source && owner.source === pageFailure(state)?.source);
  };
  const pageFeedbackCopy = state => {
    const copy = currentFeedback(state) || errorCopy(state) || '记忆状态已显示。';
    const owned = ownedFailureFeedback(state); if (owned !== null) return owned;
    if (routineFeedback() && errorAlreadyInHealth(state)) return '';
    return (['memories', 'people'].includes(page) || pluginActivity.busy && page === 'management') && ['记忆状态已刷新。', '记忆状态已显示。'].includes(copy) ? errorCopy(state) : copy;
  };
  const ownedFailureFeedback = state => feedback.startsWith('刷新状态未完成：') && feedback === refreshResult(state) && errorAlreadyInHealth(state) ? '' : feedbackFailure && feedbackFailure.copy === feedback
    && sameErrorDetails(feedbackFailure.error, pageFailure(state)?.error) && errorAlreadyInHealth(state)
    ? feedbackFailure.receipt : null;
  const pageStatus = state => {
    const block = element('div', 'qqj-page-status');
    healthNode = element('p', healthClass(state), healthCopy(state));
    const copy = pageFeedbackCopy(state);
    pageFeedbackNode = element('p', `v3-foundation-feedback${copy.includes('失败') || (!feedback && errorCopy(state)) ? ' error' : ''}`, copy);
    pageFeedbackNode.hidden = !copy;
    block.append(healthNode, pageFeedbackNode);
    return block;
  };
  const updateManagementVectorIndex = state => {
    if (!vectorIndexLink && !vectorIndexReadErrorNode) return;
    const matches = vectorIndexResult?.chatId === state?.chatId && vectorIndexResult?.narrativeGeneration === state?.narrativeGeneration;
    const result = matches ? vectorIndexResult : null;
    const vectorState = vectorRuntime?.getState?.() ?? vectorBuildState;
    const building = vectorState?.status === 'building' && vectorState.buildTarget?.chatId === state?.chatId
      && vectorState.buildTarget?.narrativeGeneration === state?.narrativeGeneration;
    const zero = result?.status === 'ready' && result.chunkCount === 0;
    const partial = result?.status === 'partial';
    const unfinished = ['stale', 'unverified'].includes(result?.status);
    const readError = result?.status === 'error';
    if (vectorIndexLink) {
      vectorIndexLink.hidden = page !== 'management' || building || !(zero || partial || unfinished);
      vectorIndexLink.textContent = partial ? `向量索引已保存 ${result.chunkCount}/${result.totalChunks} 个片段，去继续 →`
        : unfinished ? '向量索引尚未就绪，去建立或继续 →'
        : result?.totalChunks === 0 ? '当前没有可索引的原文。' : '还没有向量索引，去建立吧 →';
      if (result?.totalChunks === 0) vectorIndexLink.hidden = true;
    }
    if (vectorIndexReadErrorNode) {
      vectorIndexReadErrorNode.hidden = page !== 'management' || !readError;
      vectorIndexReadErrorNode.textContent = readError
        ? `读取当前聊天的向量索引失败：${result.message}。${result.code === 'VECTOR_CACHE_INVALID' ? '请到设置的“向量召回”中点击“建立索引”。' : '请重新打开记忆管理重试。'}`
        : '';
    }
  };
  const readVectorIndexForReadyState = (state, { refresh = false } = {}) => {
    if (!vectorReadArmed || !active || page !== 'management' || !vectorRuntime?.readIndexStatus
      || state?.memorySnapshotStatus !== 'ready' || typeof state.chatId !== 'string' || !state.chatId
      || typeof state.narrativeGeneration !== 'string' || !state.narrativeGeneration) return Promise.resolve();
    if (refresh) {
      if (vectorRefreshQueued) return vectorReadPromise;
      vectorRefreshQueued = true;
      vectorReadPromise = Promise.resolve(vectorReadPromise).then(() => {
        vectorRefreshQueued = false;
        if (!active || !vectorReadArmed || page !== 'management') return;
        vectorReadStarted = false;
        return readVectorIndexForReadyState(foundationState);
      });
      return vectorReadPromise;
    }
    if (vectorReadStarted) return vectorReadPromise;
    vectorReadStarted = true;
    const serial = ++vectorStatusReadSerial;
    const target = { chatId: state.chatId, narrativeGeneration: state.narrativeGeneration };
    const mine = epoch;
    vectorReadPromise = Promise.resolve().then(() => vectorRuntime.readIndexStatus(target)).then(result => {
      if (!active || mine !== epoch || serial !== vectorStatusReadSerial) return;
      vectorIndexResult = { ...result, ...target };
      updateManagementVectorIndex(foundationState);
    }, error => {
      if (!active || mine !== epoch || serial !== vectorStatusReadSerial) return;
      vectorIndexResult = { status: 'error', ...errorFields(error),
        ...target, message: publicErrorMessage(error, { fallback: '索引状态暂时无法读取。' }) };
      updateManagementVectorIndex(foundationState);
    });
    return vectorReadPromise;
  };
  const renderManagementVectorIndex = state => {
    const link = element('button', 'qqj-vector-index-link', '还没有向量索引，去建立吧 →');
    link.type = 'button'; link.hidden = true;
    link.addEventListener('click', () => { onOpenVectorSettings?.(); });
    vectorIndexLink = link;
    vectorIndexReadErrorNode = element('p', 'settings-hint qqj-vector-index-read-error');
    vectorIndexReadErrorNode.hidden = true;
    updateManagementVectorIndex(state);
    return [link, vectorIndexReadErrorNode];
  };
  const heading = (title, description, state) => {
    const block = element('header', 'qqj-view-heading');
    block.append(element('h2', '', title), element('p', '', description));
    healthNode = element('p', healthClass(state), healthCopy(state));
    healthNode.hidden = !healthNode.textContent;
    block.append(healthNode); return block;
  };

  async function copy(value, { onFallback } = {}) {
    if (!onFallback) feedbackFailure = null;
    if (navigatorRef?.clipboard?.writeText) {
      try {
        await navigatorRef.clipboard.writeText(value); if (!onFallback) fallbackText = '';
        // 剪贴板写入成功才提示；通知失败不应误报复制失败或切到手动复制。
        try { globalThis.toastr?.success?.('已复制。'); } catch {}
        return '已复制。';
      }
      catch { /* 浏览器或壳层拒绝剪贴板权限时改用只读文本框。 */ }
    }
    if (onFallback) onFallback(value);
    else fallbackText = value;
    return '浏览器不允许直接复制，请在下方文本框长按全选复制。';
  }
  const readDiagnosticState = provider => { try { return provider?.() ?? null; } catch { return null; } };
  const stateDiagnostic = () => {
    const collectionErrors = {};
    const collect = (section, provider) => {
      try { return provider?.() ?? null; }
      catch (error) { collectionErrors[section] = errorFields(error); return null; }
    };
    const memory = collect('memory', () => runtime.getState());
    const qianshiState = collect('qianshiState', () => runtime.getQianshiStatus?.());
    const identity = collect('identity', sessionStateProvider);
    const hasPluginDiagnosticProvider = typeof pluginDiagnosticProvider === 'function';
    let pluginDiagnostic = null, pluginDiagnosticReadFailed = false;
    if (hasPluginDiagnosticProvider) {
      try { pluginDiagnostic = pluginDiagnosticProvider(); }
      catch (error) { collectionErrors.plugin = errorFields(error); pluginDiagnosticReadFailed = true; }
    }
    const recall = collect('recall', () => recallRuntime?.getState?.());
    const vector = collect('vector', () => vectorRuntime?.getState?.());
    const management = collect('management', () => memoryManagement?.getState?.());
    const managementActivity = collect('managementActivity', () => memoryManagement?.getActivityState?.());
    const historical = management?.rebuildState;
    const time = collect('time', () => typeof timeRuntime?.getActivityState === 'function' ? timeRuntime.getActivityState() : timeRuntime?.getState?.());
    const memoryKnown = memory !== null, identityKnown = identity !== null, recallKnown = recall !== null, managementKnown = management !== null;
    const deleting = management?.status === 'deleting', deletePending = management?.status === 'failed';
    const indexMatchesMemory = Boolean(memory && vectorIndexResult
      && vectorIndexResult.chatId === memory.chatId
      && vectorIndexResult.narrativeGeneration === memory.narrativeGeneration);
    const indexCheckStatus = indexMatchesMemory && ['ready', 'partial', 'unverified', 'stale', 'unavailable', 'disabled', 'error'].includes(vectorIndexResult.status)
      ? vectorIndexResult.status : 'notChecked';
    const indexStatusDiagnostic = {
      indexCheckStatus,
      ...(indexCheckStatus === 'error' ? { indexError: errorDiagnostic(vectorIndexResult) } : {}),
      indexChunkCount: ['ready', 'partial'].includes(indexCheckStatus) && Number.isSafeInteger(vectorIndexResult.chunkCount) && vectorIndexResult.chunkCount >= 0 ? vectorIndexResult.chunkCount : null,
      indexChatMatchesMemory: indexMatchesMemory,
    };
    const qianshiDiagnostic = (() => {
      if (!qianshiState) return { status: 'unknown', coverage: null, history: null };
      const coverage = qianshiState.coverage ?? {}, processable = coverage.processable ?? coverage;
      const outcomes = Array.isArray(qianshiState.history?.outcomes) ? qianshiState.history.outcomes : [];
      const history = qianshiState.history;
      return {
        status: enumDiagnostic(qianshiState.status, new Set(['ready', 'not-ready', 'unavailable', 'error'])),
        coverage: {
          eligibleFloors: countDiagnostic(processable.eligibleFloors),
          readyFloors: countDiagnostic(processable.readyFloors),
          completeFloors: countDiagnostic(processable.completeFloors),
          pendingFloors: countDiagnostic(processable.pendingFloors),
          partialFloors: countDiagnostic(processable.partialFloors),
          degradedFloors: countDiagnostic(processable.degradedFloors),
          unavailableFloors: countDiagnostic(processable.unavailableFloors),
          emptyFloors: countDiagnostic(processable.emptyFloors),
          frozenFloors: countDiagnostic(processable.frozenFloors),
        },
        history: history ? {
          status: enumDiagnostic(history.status, new Set(['idle', 'running', 'completed', 'partial', 'stopped', 'failed'])),
          request: requestDiagnostic(history.request),
          failure: history.failure ? { ...errorDiagnostic(history.failure),
            detail: typeof history.failure.detail === 'string' ? sanitizeSensitiveText(history.failure.detail).slice(0, 500) : null,
            stage: enumDiagnostic(history.failure.stage, new Set(['preparing', 'history', 'followup', 'validating', 'saving'])) } : null,
          mode: enumDiagnostic(history.mode, new Set(['history', 'rejudge'])),
          committing: booleanDiagnostic(history.committing),
          commitStatus: enumDiagnostic(history.commitStatus, new Set(['notAttempted', 'attempted', 'saved', 'unknown', 'conflict'])),
          processedFloors: countDiagnostic(history.processedFloors), totalFloors: countDiagnostic(history.totalFloors),
          calls: countDiagnostic(history.calls), attemptedFloors: countDiagnostic(history.attemptedFloors),
          savedCompleteFloors: countDiagnostic(history.savedCompleteFloors), savedPartialFloors: countDiagnostic(history.savedPartialFloors),
          savedFloors: countDiagnostic(history.savedFloors), failedFloors: countDiagnostic(history.failedFloors),
          skippedFloors: countDiagnostic(history.skippedFloors), aggregateSkippedCount: countDiagnostic(history.aggregateSkippedCount),
          outcomes: outcomes.filter(item => item?.status !== 'saved-complete').map(item => {
            return {
              messageIndex: countDiagnostic(item?.messageIndex), assistantSeq: countDiagnostic(item?.assistantSeq),
              status: enumDiagnostic(item?.status, new Set(['failed', 'skipped', 'conflict-review', 'commit-unknown', 'saved-partial'])),
              reasonCode: diagnosticCode(item?.reasonCode),
            };
          }),
        } : null,
      };
    })();
    return {
        formatVersion: 2,
      pluginVersion: diagnosticVersion(pluginVersion),
      capturedAt: new Date().toISOString(),
      backend: backendSnapshot(collect('backend', backendDiagnosticProvider)),
      ...(Object.keys(collectionErrors).length ? { collectionErrors } : {}),
      time: (() => {
        const statuses = new Set(['idle', 'running', 'waiting', 'disabled', 'completed', 'empty', 'partial', 'failed', 'interrupted']);
        const rawErrors = Array.isArray(time?.last?.itemErrors) ? time.last.itemErrors : [];
        const fixedReason = value => {
          const plain = typeof value === 'string' && value.startsWith('归并组：') ? value.slice(4) : value;
          return TIME_ITEM_FAILURE_REASONS.has(plain) ? plain : null;
        };
        const itemErrors = rawErrors.slice(0, 12).flatMap(item => {
          const reason = fixedReason(item?.reason);
          return reason ? [{ index: Number.isSafeInteger(item.index) && item.index > 0 ? item.index : null, reason }] : [];
        });
        const message = typeof time?.last?.message === 'string' ? time.last.message.slice(0, 12000) : '';
        const knownReasons = [...new Set([...itemErrors.map(item => item.reason), ...[...TIME_ITEM_FAILURE_REASONS].filter(reason => message.includes(reason))])];
        const failures = Array.isArray(time?.last?.failureDiagnostics) ? time.last.failureDiagnostics
          : Array.isArray(time?.last?.failedBodyAttempts) ? time.last.failedBodyAttempts : time?.last?.failure ? [{ failure: time.last.failure, cutoffAssistantSeq: time.last.cutoffAssistantSeq }] : [];
        return { status: enumDiagnostic(time?.status, statuses),
          phase: time?.phase == null ? null : enumDiagnostic(time.phase, new Set(['preparing', 'collecting', 'projecting', 'saving'])),
          active: time ? booleanDiagnostic(time.active) : 'unknown',
          progress: time?.progress ? { completed: countDiagnostic(time.progress.completed), total: countDiagnostic(time.progress.total) } : null,
          last: time?.last ? { status: enumDiagnostic(time.last.status, statuses),
            cutoffAssistantSeq: countDiagnostic(time.last.cutoffAssistantSeq), failedBatchCount: countDiagnostic(time.last.failedBatchCount),
            itemErrorIndexScope: 'batch', itemErrors, itemErrorsTruncated: rawErrors.length > 12,
            knownReasons, reasonStatus: knownReasons.length ? 'known' : 'unknown',
            batchFailures: failures.slice(0, 12).map(item => ({ ...errorDiagnostic(item.failure, Boolean(item.failure)), ...timeOutputDiagnostic(item.failure),
              phase: enumDiagnostic(item.failure?.phase, TIME_FAILURE_PHASES), at: countDiagnostic(item.failure?.at), currentReview: booleanDiagnostic(item.currentReview), fromAssistantSeq: countDiagnostic(item.fromAssistantSeq),
              toAssistantSeq: countDiagnostic(item.toAssistantSeq), cutoffAssistantSeq: countDiagnostic(item.cutoffAssistantSeq) })),
            batchFailuresTruncated: failures.length > 12 || time.last.failureDiagnosticsTruncated === true, failureDetails: time.last.failure || failures.some(item => item.failure) ? 'recorded' : 'unknown',
            ...(time.last.annualFailure ? { annualFailure: errorDiagnostic(time.last.annualFailure) } : {}),
            ...(time.last.automaticError ? { automaticError: errorDiagnostic(time.last.automaticError) } : {}),
            error: ['failed', 'partial'].includes(time.last.status) ? { ...errorDiagnostic(time.last.failure ?? time.last.error ?? time.last.annualFailure ?? time.last.automaticError ?? time.last, true),
              ...(time.last.failure ? { phase: enumDiagnostic(time.last.failure.phase, TIME_FAILURE_PHASES), at: countDiagnostic(time.last.failure.at) } : {}) } : null } : null };
      })(),
      identity: {
        status: identityKnown ? enumDiagnostic(identity.status, DIAGNOSTIC_STATUS) : 'unknown',
        ...(IDENTITY_HOST_STEPS.has(identity?.hostStep ?? identity?.error?.hostStep)
          ? { hostStep: identity.hostStep ?? identity.error.hostStep } : {}),
        identityPresent: identityKnown ? Boolean(identity.identity) : 'unknown',
        error: errorDiagnostic(identity?.error, identityKnown),
        preparationFailure: (() => {
          const failure = identity?.preparationFailure;
          if (!failure) return { present: identityKnown ? false : 'unknown' };
          return { present: true, ...errorDiagnostic(failure, true), ...preparationErrorFields(failure), prepareStep: enumDiagnostic(failure.prepareStep, DIAGNOSTIC_PREPARE_STEP), detail: AUTOMATION_DETAILS.has(failure.detail) ? failure.detail : null, location: typeof failure.location === 'string' && /^(?:src\/[A-Za-z0-9_./-]+\.js|index\.js|dist\/qqj-app\.js):[1-9]\d{0,6}:[1-9]\d{0,6}$/u.test(failure.location) ? failure.location : null };
        })(),
      },
      pluginLifecycle: (() => {
        if (!hasPluginDiagnosticProvider || pluginDiagnosticReadFailed) return { phase: 'unknown', failure: { present: 'unknown' } };
        if (!pluginDiagnostic) return { phase: 'unknown', failure: { present: false } };
        const failure = pluginDiagnostic.failure;
        if (!failure) return { phase: enumDiagnostic(pluginDiagnostic.phase, new Set(['settingsSave', 'pluginEnable', 'startup', 'identityPrepare'])), failure: { present: false } };
        return { phase: enumDiagnostic(pluginDiagnostic.phase, new Set(['settingsSave', 'pluginEnable', 'startup', 'identityPrepare'])), failure: { present: true, ...errorDiagnostic(failure, true), ...preparationErrorFields(failure), prepareStep: enumDiagnostic(failure.prepareStep, DIAGNOSTIC_PREPARE_STEP), detail: AUTOMATION_DETAILS.has(failure.detail) ? failure.detail : null, location: typeof failure.location === 'string' && /^(?:src\/[A-Za-z0-9_./-]+\.js|index\.js|dist\/qqj-app\.js):[1-9]\d{0,6}:[1-9]\d{0,6}$/u.test(failure.location) ? failure.location : null } };
      })(),
      foundation: {
        status: enumDiagnostic(memory?.status, DIAGNOSTIC_STATUS),
        foundationStatus: enumDiagnostic(memory?.foundationStatus, DIAGNOSTIC_STATUS),
        pluginEnabled: booleanDiagnostic(memory?.pluginEnabled),
        chatIdPresent: presenceDiagnostic(memory, 'chatId'),
        headCheckpointPresent: presenceDiagnostic(memory, 'headCheckpointId'),
        reviewReason: reviewReasonDiagnostic(memory?.reviewReason, memoryKnown),
        bindingIssues: (memory?.bindingIssues ?? []).map(issue => ({ code: enumDiagnostic(issue.code, DIAGNOSTIC_BINDING_ISSUE),
          messageIndex: countDiagnostic(issue.messageIndex), assistantSeq: countDiagnostic(issue.assistantSeq),
          markerStatus: enumDiagnostic(issue.markerStatus, DIAGNOSTIC_MARKER_STATUS) })),
        activeRun: memoryKnown ? operationDiagnostic(memory.activeRun) : { present: 'unknown', phase: 'unknown' },
        lastError: errorDiagnostic(memory?.lastError && (memory.lastErrorDiagnostic ?? memory.lastError), memoryKnown),
      },
      memory: {
        snapshotStatus: enumDiagnostic(memory?.memorySnapshotStatus, DIAGNOSTIC_STATUS),
        syncStatus: enumDiagnostic(memory?.memorySyncStatus, DIAGNOSTIC_STATUS),
        ...(reviewingRewrite(memory) ? { rewriteActive: true } : {}),
        ...(memory?.memorySyncStatus === 'needsReview' && ['readOnlyView','displayNotice','displayDiscarded','foundationRead','reviewUnbound','foundationEvent'].includes(memory.syncReviewOrigin)
          ? { syncReviewOrigin: memory.syncReviewOrigin } : {}),
        ...(memory?.memoryReview && { memoryReview: {
          ...Object.fromEntries(['adoptedAt','rootRevision','readyAt','readyRevision','checkedAt','incrementAt','incrementRevision']
            .map(key => [key, countDiagnostic(memory.memoryReview[key])])),
          ...Object.fromEntries(['awaitingAtAdoption','awaitingAtReady','awaitingAtIncrement']
            .map(key => [key, booleanDiagnostic(memory.memoryReview[key])])),
          result: ['confirmed', 'unverified'].includes(memory.memoryReview.result) ? memory.memoryReview.result : 'pending',
        } }),
        rebuildStatus: enumDiagnostic(memory?.rebuildStatus, DIAGNOSTIC_STATUS),
        rememberedCount: countDiagnostic(memory?.rememberedCount),
        stableCount: countDiagnostic(memory?.stableCount),
        memoryWorkBusy: booleanDiagnostic(memory?.memoryWorkBusy),
        activeMemoryWork: memoryKnown ? operationDiagnostic(memory.activeMemoryWork, { kind: true }) : { present: 'unknown', kind: 'unknown', phase: 'unknown' },
        activeExtraction: memoryKnown ? operationDiagnostic(memory.activeExtraction) : { present: 'unknown', phase: 'unknown' },
        activeAutoMemory: memoryKnown ? operationDiagnostic(memory.activeAutoMemory) : { present: 'unknown', phase: 'unknown' },
        syncError: errorDiagnostic(memory?.memorySyncError, memoryKnown),
        lastExtractorError: { ...errorDiagnostic(memory?.lastExtractorError ?? memory?.savedExtractorDiagnostic, memoryKnown),
          ...(memoryKnown && recordPersistenceDiagnostic(memory?.lastExtractorError ?? memory?.savedExtractorDiagnostic)) },
        request: requestDiagnostic(memory?.extractorRequest),
        lastAutomationError: automationErrorDiagnostic(memory?.lastAutomationError, memoryKnown),
      },
      cse: {
        request: requestDiagnostic(memory?.cseRequest),
        active: memoryKnown ? operationDiagnostic(memory.activeCse) : { present: 'unknown', phase: 'unknown' },
        rebuildStatus: enumDiagnostic(memory?.cseRebuildStatus, DIAGNOSTIC_STATUS),
        lastError: { ...errorDiagnostic(memory?.lastCseError, memoryKnown),
          ...(memory?.lastCseError ? { subjectResolution: projectCseSubjectDiagnostic(memory.lastCseError.diagnostics?.subjectResolution) } : {}) },
      },
      qianshi: qianshiDiagnostic,
      recall: {
        status: recallKnown ? enumDiagnostic(recall.recallStatus, DIAGNOSTIC_STATUS) : 'unknown',
        active: recallKnown ? operationDiagnostic(recall.activeRecall) : { present: 'unknown', phase: 'unknown' },
        lastError: errorDiagnostic(recall?.lastRecallError, recallKnown),
        ...(recall?.lastRecall ? { verification: recallVerificationDiagnostic(recall.lastRecall) } : {}),
      },
      vector: (() => {
        const build = vector?.buildDiagnostic;
        const queryError = vectorQueryFailure(vector?.query, memory?.chatId);
        const vectorStatus = { status: enumDiagnostic(vector?.status, VECTOR_RUNTIME_STATUS), ...indexStatusDiagnostic,
          ...(queryError ? { queryError } : {}) };
        if (!build) return { ...vectorStatus, build: null };
        const request = build.request;
        const safeField = value => typeof value === 'string' && value.length <= 80 && /^[A-Za-z0-9_.:\-\[\]]+$/u.test(value) ? value : null;
        return { ...vectorStatus,
          build: {
          status: enumDiagnostic(build.status, VECTOR_BUILD_STATUS),
          phase: enumDiagnostic(build.phase, VECTOR_BUILD_PHASE),
          batchNumber: countDiagnostic(build.batchNumber), completedChunks: countDiagnostic(build.completedChunks), totalChunks: countDiagnostic(build.totalChunks),
          inputCount: countDiagnostic(build.inputCount), inputCharacters: countDiagnostic(build.inputCharacters), longestInputCharacters: countDiagnostic(build.longestInputCharacters),
          ...(diagnosticCode(build.causeCode) != null ? { causeCode: diagnosticCode(build.causeCode) } : {}),
          errorCode: typeof build.errorCode === 'string' && /^VECTOR_[A-Z0-9_]{1,80}$/u.test(build.errorCode) ? build.errorCode : null,
          httpStatus: Number.isSafeInteger(build.httpStatus) && build.httpStatus >= 100 && build.httpStatus <= 599 ? build.httpStatus : null,
          request: request ? { requestId: typeof request.requestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\-]{7,127}$/u.test(request.requestId) ? request.requestId : null,
            phase: enumDiagnostic(request.phase, VECTOR_REQUEST_PHASE),
            pendingStage: enumDiagnostic(request.pendingStage, VECTOR_REQUEST_STAGE),
            elapsedMs: countDiagnostic(request.elapsedMs), deadlineMs: countDiagnostic(request.deadlineMs),
            httpStatus: Number.isSafeInteger(request.httpStatus) && request.httpStatus >= 100 && request.httpStatus <= 599 ? request.httpStatus : null,
            errorCode: typeof request.errorCode === 'string' && /^VECTOR_[A-Z0-9_]{1,80}$/u.test(request.errorCode) ? request.errorCode : null,
            providerRequestId: typeof request.providerRequestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\-]{7,127}$/u.test(request.providerRequestId) ? request.providerRequestId : null,
            providerError: request.providerError ? { code: safeField(request.providerError.code), type: safeField(request.providerError.type), param: safeField(request.providerError.param) } : null,
            fetchCallMs: countDiagnostic(request.fetchCallMs), responseHeadersMs: countDiagnostic(request.responseHeadersMs), responseBodyMs: countDiagnostic(request.responseBodyMs) } : null,
        } };
      })(),
      management: {
        status: managementKnown ? enumDiagnostic(management.status, DIAGNOSTIC_STATUS) : 'unknown',
        phase: managementKnown && management.phase !== null ? enumDiagnostic(management.phase, DIAGNOSTIC_PHASE) : managementKnown ? null : 'unknown',
        workBusy: managementKnown ? booleanDiagnostic(management.workBusy) : 'unknown',
        error: errorDiagnostic(management?.error && (management.errorDiagnostic ?? management.error), managementKnown),
        activity: {
          busy: booleanDiagnostic(managementActivity?.busy),
          phase: managementActivity?.busy === false ? null : enumDiagnostic(managementActivity?.phase, DIAGNOSTIC_PHASE),
        },
        ...(management?.rebuildFailure ? { rebuildFailure: errorDiagnostic(management.rebuildFailure) } : {}),
        rebuildState: historical ? {
          ...(historical.timeRebuild?.failure ? { timeFailure: errorDiagnostic(historical.timeRebuild.failure) } : {}),
          status: enumDiagnostic(historical.status, DIAGNOSTIC_STATUS),
          snapshotStatus: enumDiagnostic(historical.memorySnapshotStatus, DIAGNOSTIC_STATUS),
          syncStatus: enumDiagnostic(historical.memorySyncStatus, DIAGNOSTIC_STATUS),
          rebuildStatus: enumDiagnostic(historical.rebuildStatus, DIAGNOSTIC_STATUS),
          phase: historical.phase === null ? null : enumDiagnostic(historical.phase, DIAGNOSTIC_PHASE),
          rememberedCount: countDiagnostic(historical.rememberedCount), stableCount: countDiagnostic(historical.stableCount),
          rebuildCompletedCount: countDiagnostic(historical.rebuildCompletedCount), rebuildTotalCount: countDiagnostic(historical.rebuildTotalCount),
          memoryWorkBusy: booleanDiagnostic(historical.memoryWorkBusy),
          activeMemoryWork: operationDiagnostic(historical.activeMemoryWork, { kind: true }),
          activeExtraction: operationDiagnostic(historical.activeExtraction),
          activeAutoMemory: operationDiagnostic(historical.activeAutoMemory),
          activeCse: operationDiagnostic(historical.activeCse),
          syncError: errorDiagnostic(historical.memorySyncError),
          lastExtractorError: errorDiagnostic(historical.lastExtractorError),
          extractorRequest: requestDiagnostic(historical.extractorRequest), cseRequest: requestDiagnostic(historical.cseRequest),
          lastAutomationError: automationErrorDiagnostic(historical.lastAutomationError),
          lastCseError: errorDiagnostic(historical.lastCseError),
        } : null,
      },
      ui: {
        syncingOverlayActive: Boolean(syncingChatId && syncingChatId === foundationState?.chatId),
        workBusy: memoryKnown ? workBusy(memory) : 'unknown',
        pluginActivity: { busy: pluginActivity.busy === true, phase: pluginActivity.busy ? enumDiagnostic(pluginActivity.phase, DIAGNOSTIC_PHASE) : null,
          ...(pluginActivity.backgroundPhase ? { backgroundPhase: enumDiagnostic(pluginActivity.backgroundPhase, DIAGNOSTIC_PHASE) } : {}),
          ...(pluginActivity.trashGc ? { trashGc: { scanned: countDiagnostic(pluginActivity.trashGc.scanned), deleted: countDiagnostic(pluginActivity.trashGc.deleted) } } : {}) },
        deleting,
        deletePending,
      },
    };
  };
  const copyStateDiagnostic = async (timingOnly = false) => {
    let value;
    if (timingOnly === 'send') {
      const send = readDiagnosticState(() => recallRuntime?.getSendTimeline?.());
      value = JSON.stringify({ pluginVersion, 本轮发送: describeSend(send) ?? '暂无本轮记录', 发送时间线: send });
    } else if (timingOnly) {
      const { timing, latestRootRead, timedOutRootRead, queuedSummaryRootRead, coreCache, recallIO } = readDiagnosticState(() => backendDiagnosticProvider?.(true)) ?? {};
      const recall = readDiagnosticState(() => recallRuntime?.getState?.());
      const projection = projectionDiagnostic((recall?.activeRecall ?? recall?.lastRecall)?.timings);
      const send = readDiagnosticState(() => recallRuntime?.getSendTimeline?.());
      value = JSON.stringify({ pluginVersion, 本轮发送: describeSend(send), 发送时间线: send ?? undefined, 计时摘要: describeTiming(timing?.pending ?? timing?.open, timing?.commits, projection), timing, timedOutRootRead, queuedSummaryRootRead, recallIO,
        ...((projection.timeProjections?.length || projection.recallWork) && { projection }),
        latestRootRead: latestRootRead && latestRootRead.requestId !== timedOutRootRead?.requestId ? latestRootRead : undefined,
        cache: { enabled: coreCache?.enabled, available: coreCache?.available, writeFailures: coreCache?.writeFailures } });
    } else value = JSON.stringify(stateDiagnostic(), null, 2);
    refreshFeedback = null;
    feedback = await copy(value);
    if (active && container) {
      if (page === 'management') {
        updateManagementFeedback(foundationState);
        updateDiagnosticFallback();
      } else updatePageFeedback(foundationState);
    }
  };
  const refreshSyncing = state => state?.memorySnapshotStatus === 'syncing' || state?.memorySyncStatus === 'syncing';
  async function run(label, task, { after, failed, resultCopy, followState = false } = {}) {
    feedbackFailure = null;
    const mine = ++epoch, progressFeedback = `${label}…`; feedback = progressFeedback; refreshFeedback = followState ? progressFeedback : null; updateManagementFeedback(foundationState); updateHealth(foundationState);
    // 本次读取尚未返回时，之前排队的终态通知不结算新刷新的提示。
    refreshRequestEpoch = followState ? mine : null;
    const beforeState = runtime.getState?.() ?? foundationState;
    try {
      const next = await task();
      if (refreshRequestEpoch === mine) refreshRequestEpoch = null;
      const nextState = runtime.getState?.() ?? next;
      const settledRender = after?.(nextState) === true;
      if (!active) return next;
      if (mine !== epoch) { if (settledRender) { feedback = `${label}完成。`; render(nextState); } return next; }
      if (followState && (feedback === progressFeedback || refreshFeedback !== null && feedback === refreshFeedback) && (refreshSyncing(nextState) || pluginActivity.busy)) {
        feedback = resultCopy?.(nextState, beforeState, next) ?? `${label}结束：${statusCopy(nextState?.status)}`;
        refreshFeedback = feedback;
      } else {
        if (followState) refreshFeedback = null;
        if (!feedback || feedback.endsWith('…')) feedback = resultCopy?.(nextState, beforeState, next) || (nextState?.status === 'ready' ? `${label}完成。` : `${label}结束：${statusCopy(nextState?.status)}`);
      }
      render(nextState); return next;
    } catch (error) {
      if (refreshRequestEpoch === mine) refreshRequestEpoch = null;
      const settledRender = failed?.(error) === true;
      if (!active) return { status: 'stale' };
      if (mine !== epoch && !settledRender) return { status: 'stale' };
      if (followState) refreshFeedback = null;
      feedback = `${label}失败：${publicErrorMessage(error, { fallback: '操作没有完成，请重试。' })}`; feedbackFailure = { copy: feedback, error, receipt: `${label}未完成。` }; render(runtime.getState());
      return { status: 'error', error };
    }
  }
  const floorActionResult = (label, floorId, kind = 'extract') => (state, beforeState, result) => {
    const actualFloorId = kind === 'extract' ? result?.extractionFloorId ?? floorId : floorId;
    const floor = state?.floors?.find(item => item.floorId === actualFloorId);
    const beforeFloor = beforeState?.floors?.find(item => item.floorId === actualFloorId);
    const targetFloor = floorCopy(state, floor ?? { floorId: actualFloorId }, '目标楼');
    if (kind === 'cse') {
      const changed = Boolean(floor?.cse?.deltaId && floor.cse.deltaId !== beforeFloor?.cse?.deltaId);
      if (!changed || !['ready', 'noChange'].includes(floor?.cse?.status)) return `${label}未完成：${targetFloor} · ${errorMessage(state?.lastCseError) || errorMessage(floor?.cse?.error) || '人物状态尚未保存。'}`;
      return `${label}完成：${targetFloor}人物状态已保存。`;
    }
    const changed = Boolean(floor?.memoryId && floor.memoryId !== beforeFloor?.memoryId);
    if (!changed || floor.status !== 'ready') return `${label}未完成：${targetFloor} · ${errorMessage(state?.lastExtractorError) || errorMessage(floor?.error) || '没有保存新的摘要。'}`;
    if (['ready', 'noChange'].includes(floor.cse?.status)) return `${label}完成：${targetFloor}摘要和人物状态均已保存。`;
    return `${label}部分完成：${targetFloor}摘要已保存；人物状态${floor.cse?.status === 'failed' ? '分析失败，可单独重试' : '仍待分析'}。`;
  };
  const rebuildAnchorCopy = error => error?.code === 'QQJ_REBUILD_TARGET_CONFLICT'
    ? '原聊天已变化，消息标识尚未保存。已保留现有结果。请刷新整个酒馆页面，打开原聊天核对楼层，仍有缺失时再点“补齐缺失”。'
    : '消息标识尚未保存。请确认酒馆可以保存聊天，再点“继续完全重构”。';
  const automaticResult = label => (state, before, task) => {
    if (task?.rebuildStatus) state = task;
    if (state?.rebuildAnchorError || state?.memorySyncError?.phase === 'anchor') {
      const saved = state.rememberedCount ?? 0;
      return `${label}已暂停，已保留 ${saved} 楼摘要，消息标识待保存。${state.rebuildAnchorError ? '' : '请点击“刷新状态”重试保存。'}`;
    }
    if (task?.timeRebuild && task.rebuildStatus === 'partial') return `${label}部分完成，时间推演待继续。`;
    if (state?.rebuildStatus === 'caughtUp' && state.lastAutoMemory?.phase === 'anchor') return `${label}完成，消息标识已保存。`;
    if (task?.rebuildStatus === 'partial' && state.lastAutoMemory?.status !== 'partial') return `${label}部分完成，已保留本次结果。`;
    if (task?.rebuildStatus === 'paused') return `${label}已暂停。`;
    if (task?.rebuildStatus === 'failed' && state.lastAutoMemory?.status !== 'failed') return `${label}未完成。`;
    const result = state?.lastAutoMemory;
    const targetFloor = floorCopy(state, { messageIndex: result?.messageIndex, floorId: result?.floorId, assistantSeq: result?.assistantSeq }, '目标楼');
    if (result?.status === 'partial') return result.phase === 'analyzingCse'
      ? `${label}部分完成：新增摘要 ${result.processed ?? 0} 楼，补齐人物状态 ${result.cseProcessed ?? 0} 楼；${targetFloor}人物状态未完成。`
      : `${label}部分完成：新增摘要 ${result.processed ?? 0} 楼，补齐人物状态 ${result.cseProcessed ?? 0} 楼；${result.failedItems?.length || result.available || 0} 楼摘要需重试，详见楼层列表。`;
    if (result?.status === 'failed') {
      // 单楼错误保留具体楼号；多楼只报数量，避免提示随历史长度膨胀。
      const failedFloors = result.failedItems?.length === 1 ? result.failedItems[0].floorLabel || floorCopy(state, result.failedItems[0], '目标楼')
        : result.failedItems?.length ? `${result.failedItems.length} 楼失败` : '';
      return `${label}未完成：${failedFloors || (result.floorId ? targetFloor : '')}${failedFloors || result.floorId ? ' · ' : ''}${errorMessage(result.message) || '本次没有保存新结果，请重试。'}`;
    }
    if (result?.status === 'paused') return `${label}已暂停：已保存的结果不会丢失。`;
    if (['completed', 'caughtUp'].includes(result?.status)) return `${label}完成：新增摘要 ${result.processed ?? 0} 楼，补齐人物状态 ${result.cseProcessed ?? 0} 楼。`;
    if (state?.rebuildStatus === 'waitingRealtime') return `${label}结束，正在等待新楼。`;
    if (state?.rebuildStatus === 'caughtUp') return `${label}完成，记忆已追平。`;
    return `${label}结束：${statusCopy(state?.rebuildStatus ?? state?.status)}`;
  };
  const cseRebuildResult = label => state => {
    const status = state?.cseRebuildStatus;
    if (status === 'completed') return `${label}完成：人物状态 ${state.cseRebuildCompletedCount ?? 0}/${state.cseRebuildTotalCount ?? 0} 楼。`;
    if (status === 'paused') return `${label}已暂停：已完成 ${state.cseRebuildCompletedCount ?? 0}/${state.cseRebuildTotalCount ?? 0} 楼，可继续。`;
    if (status === 'failed') return `${label}未完成：${floorCopy(state, { assistantSeq: state.cseRebuildNextAssistantSeq }, '目标楼')} · ${errorMessage(state.cseRebuildError) || errorMessage(state.lastCseError) || '可继续重试。'}`;
    return `${label}结束：CSE ${statusCopy(status)}`;
  };
  const refreshResult = state => {
    if (state?.memorySnapshotStatus === 'error' || state?.memorySyncStatus === 'error' || state?.status === 'error') {
      return `刷新状态未完成：${errorMessage(state?.memorySyncError) || errorCopy(state) || '当前聊天读取失败，请重试。'}`;
    }
    if (pluginActivity.busy) return '';
    if (refreshSyncing(state)) return state?.memorySnapshotStatus === 'ready'
      ? '记忆资料已读入，正在同步与核验。'
      : '正在读取当前聊天记忆。';
    if (effectiveStatus(state) === 'needsReview' || state?.foundationStatus === 'needsReview' || state?.memorySyncStatus === 'needsReview') return statusCopy('needsReview');
    if (effectiveStatus(state) === 'uninitialized') return '当前聊天尚未建立记忆，状态已读取完成。';
    if (state?.memorySnapshotStatus === 'ready') return '当前聊天已读取完成。';
    return `刷新状态结束：${statusCopy(effectiveStatus(state))}`;
  };
  function validateDrafts(state) {
    let valid = true;
    const floors = new Map((state.floors ?? []).map(floor => [floor.floorId, floor]));
    for (const [key, draft] of drafts) {
      const floor = floors.get(draft.floorId);
      if (!floor) { drafts.delete(key); valid = false; }
    }
    return valid;
  }
  function adoptFoundationState(state = runtime.getState()) {
    if (sourceChanged(foundationState, state)) { epoch += 1; cseDrafts.clear(); }
    const chatChanged = resetForChat(state?.chatId ?? null);
    const draftsValid = validateDrafts(state);
    foundationState = state;
    return { state, mustReplace: chatChanged || state?.pluginEnabled === false || !draftsValid };
  }

  function memoryLocationLabelsByFloor(state, floors) {
    // Keep containment history on the loaded floor order and evidence floor IDs; display numbers may repeat across archived sources.
    const sourceOrder = new Map(), floorTargets = new Map();
    let nextOrder = 0;
    for (let index = 0; index < floors.length; index += 1) {
      const floor = floors[index];
      const sourceIds = Array.isArray(floor.sourceFloorIds) && floor.sourceFloorIds.length
        ? floor.sourceFloorIds : [floor.floorId];
      for (const sourceFloorId of sourceIds) {
        if (typeof sourceFloorId !== 'string' || !sourceFloorId) continue;
        if (!sourceOrder.has(sourceFloorId)) sourceOrder.set(sourceFloorId, nextOrder++);
      }
      const targetId = sourceIds.at(-1);
      floorTargets.set(floor.floorId, { order: sourceOrder.get(targetId) ?? index, index });
    }

    const relationChanges = new Map();
    for (const floor of floors) {
      const memory = floor.memory;
      if (memory?.recordStatus !== 'active') continue;
      const containments = memory.spatialFacts?.containments ?? [];
      for (const relation of containments) {
        const childId = relation?.placeEntityId, parentId = relation?.parentEntityId;
        if (typeof childId !== 'string' || !childId || typeof parentId !== 'string' || !parentId) continue;
        const sourceIds = new Set((relation.evidenceRefs ?? []).map(ref => ref?.floorId).filter(sourceFloorId => sourceOrder.has(sourceFloorId)));
        for (const sourceFloorId of sourceIds) {
          const order = sourceOrder.get(sourceFloorId);
          let byChild = relationChanges.get(order);
          if (!byChild) relationChanges.set(order, byChild = new Map());
          let parents = byChild.get(childId);
          if (!parents) byChild.set(childId, parents = new Set());
          parents.add(parentId);
        }
      }
    }

    const placeNames = new Map((state.memoryPlaceEntities ?? [])
      .filter(entity => typeof entity?.entityId === 'string' && entity.entityId && typeof entity.displayName === 'string' && entity.displayName.trim())
      .map(entity => [entity.entityId, entity.displayName.trim()]));
    const orderedTargets = [...floors].sort((left, right) => {
      const leftTarget = floorTargets.get(left.floorId), rightTarget = floorTargets.get(right.floorId);
      return leftTarget.order - rightTarget.order || leftTarget.index - rightTarget.index;
    });
    const orderedChanges = [...relationChanges].sort(([left], [right]) => left - right);
    const currentParents = new Map(), labelsByFloor = new Map();
    let changeIndex = 0;
    for (const floor of orderedTargets) {
      const targetOrder = floorTargets.get(floor.floorId).order;
      while (changeIndex < orderedChanges.length && orderedChanges[changeIndex][0] <= targetOrder) {
        const [, changes] = orderedChanges[changeIndex++];
        for (const [childId, parents] of changes) {
          if (parents.size === 1) currentParents.set(childId, parents.values().next().value);
          else currentParents.delete(childId);
        }
      }
      const labels = (floor.memory?.locations ?? []).map(location => {
        const originalName = location?.name;
        let entityId = location?.entityId;
        if (typeof entityId !== 'string' || !entityId || !originalName) return originalName;
        const path = [originalName], visited = new Set([entityId]);
        while (currentParents.has(entityId)) {
          const parentId = currentParents.get(entityId);
          if (visited.has(parentId)) break;
          const parentName = placeNames.get(parentId);
          if (!parentName) break;
          visited.add(parentId);
          path.unshift(parentName);
          entityId = parentId;
        }
        return path.join(' › ');
      });
      labelsByFloor.set(floor.floorId, labels);
    }
    return labelsByFloor;
  }

  function renderMemoryFloor(floor, state, locationLabelsByFloor, contentIssues = []) {
    const key = `${state.chatId ?? 'no-chat'}:${floor.floorId}`;
    const title = memoryFloorTitle(state, floor);
    const card = setDetailsState(element('details', `qqj-memory-card status-${contentIssues.length ? 'error' : floor.status}`), `memory:${key}`, false);
    card.setAttribute('data-qqj-floor-id', floor.floorId);
    const head = element('summary', `qqj-memory-card-head${floor.frozen ? ' is-archived' : ''}`);
    const memory = floor.memory;
    const times = floorTimeDisplay(memory, floor) || '时间未明确';
    const timeNode = element('span', 'qqj-floor-time', times); timeNode.setAttribute('title', times);
    const floorStatus = contentIssues.length ? '正文未识别' : floor.frozen ? '来源归档 · 只读' : floor.sourceUnavailable ? '来源待核' : floor.summarySource === 'user' && floor.status === 'ready' ? '人工修订' : statusCopy(floor.status);
    const statusNode = element('span', `v3-memory-status${floor.summarySource === 'user' && floor.status === 'ready' ? ' is-user' : ''}`, floorStatus);
    const chevron = element('span', 'qqj-memory-chevron'); chevron.setAttribute('aria-hidden', 'true');
    const numberNode = element('strong', 'qqj-floor-number', title);
    if (floor.frozen && floor.sourceOrigin?.sourceHostChatId) numberNode.setAttribute('title', floor.sourceOrigin.sourceHostChatId);
    head.append(numberNode, timeNode, statusNode, chevron);
    card.append(head);
    memoryCardStatusViews.set(floor.floorId, { card, statusNode, frozen: floor.frozen === true, hasContentIssue: contentIssues.length > 0 });
    let body = null;
    const buildBody = () => {
      if (body) return;
      const currentState = syncingDisplayState(foundationState ?? state);
      body = element('div', 'qqj-memory-card-body');
      if (contentIssues.length) body.append(element('p', 'v3-foundation-feedback error', `${contentIssues.map(issue => `第 ${issue.messageIndex} 楼`).join('、')}的正文未识别。${waitingFloorExplanation('emptyAfterSanitizing')}${floor.memoryId ? '已保存摘要可继续查看。' : ''}`));
      if (floor.frozen) {
        const sourceName = typeof floor.sourceOrigin?.sourceHostChatId === 'string' ? floor.sourceOrigin.sourceHostChatId : '';
        body.append(element('p', 'settings-hint qqj-memory-source', `来源：${sourceName || '未记录'}；来源聊天的已保存资料在此只读展示。`));
      }
      if (floor.sourceUnavailable) body.append(element('p', 'settings-hint', '本楼来源暂无法确认，自动任务已跳过，原记录保留。其余已确认楼可继续处理。'));
      if (memory) {
        const locations = (memory.locations ?? []).map((item, index) => locationLabelsByFloor.get(floor.floorId)?.[index] ?? item.name).filter(Boolean).join('、') || '未记录';
        const names = new Map((currentState.memoryEntities ?? []).flatMap(entity => [entity.entityId, ...(entity.memberEntityIds ?? [])].map(id => [id, entity.displayName])));
        const canonicalEntityByMemberId = new Map((currentState.memoryEntities ?? []).flatMap(entity => (entity.memberEntityIds ?? [entity.entityId]).map(id => [id, entity])));
        for (const [entityId, displayName] of Object.entries(floor.memoryEntityNames ?? {})) names.set(entityId, displayName);
        const people = memoryParticipantsForDisplay(currentState, memory, floor).map(entry => entry.displayName).join('、') || '未记录';
        body.append(element('p', 'qqj-memory-main', floor.summary || '暂无摘要。'));
        const meta = element('div', 'qqj-memory-meta');
        const metaItem = (label, value) => { const item = element('span', 'qqj-memory-meta-item'); item.append(element('strong', '', label), element('span', '', value)); return item; };
        meta.append(metaItem('人物', people), metaItem('地点', locations)); body.append(meta);
        const exactAnchors = (memory.exactAnchors ?? []).filter(anchor => typeof anchor?.exactText === 'string' && anchor.exactText.trim());
        if (exactAnchors.length) {
          const quoteLine = anchor => {
            const line = element('p', 'qqj-memory-key-quote');
            if (anchor.carrier) line.append(element('span', 'qqj-memory-key-quote-carrier', `载体：${anchor.carrier}　`));
            const speaker = names.get(anchor.speakerEntityId);
            if (speaker) line.append(element('span', 'qqj-memory-key-quote-speaker', `${speaker}：`));
            if (anchor.manual === true) {
              const knowers = [...new Set((anchor.knownEntityIds ?? []).map(id => canonicalEntityByMemberId.get(id)?.displayName ?? names.get(id)).filter(Boolean))];
              line.append(element('span', 'qqj-memory-key-quote-speaker', knowers.length ? `知情：${knowers.join('、')}（其余未知）　` : '人物均未知　'));
            }
            line.append(element('span', 'qqj-memory-key-quote-text', anchor.exactText));
            return line;
          };
          if (exactAnchors.length === 1) {
            const quote = element('div', 'qqj-memory-key-quotes');
            quote.append(element('strong', 'qqj-memory-key-quotes-label', '关键原文'), quoteLine(exactAnchors[0]));
            body.append(quote);
          } else {
            const quote = setDetailsState(element('details', 'qqj-memory-key-quotes is-collapsible'), `memory-key-quotes:${key}`, false);
            quote.append(element('summary', 'qqj-memory-key-quotes-summary', `关键原文（${exactAnchors.length}）`));
            exactAnchors.forEach(anchor => quote.append(quoteLine(anchor)));
            body.append(quote);
          }
        }
      } else body.append(element('p', 'qqj-memory-main is-empty', floor.summary || (floor.status === 'unprocessed' ? '这一楼尚未生成摘要。' : '暂无摘要。')));
      const actions = operationMenus.register(element('details', 'qqj-memory-menu')); memoryRowMenus.push(actions);
      const menuToggle = element('summary', 'qqj-memory-menu-toggle', '⋮');
      menuToggle.setAttribute('aria-label', `${title}操作`); menuToggle.setAttribute('title', '本楼操作');
      const menuBody = element('div', 'qqj-memory-menu-pop');
      if (floor.frozen) {
        menuBody.append(element('p', 'settings-hint', '来源聊天资料只读。'));
      } else if (floor.memoryId) {
        const edit = element('button', 'qqj-memory-menu-action', '编辑'); edit.type = 'button'; edit.disabled = workBusy(currentState);
        trackMemoryRowWorkControl({ node: edit, disabled: current => workBusy(current) });
        edit.addEventListener('click', () => { const latest = foundationState ?? currentState; const canonicalByMember = new Map((latest.memoryEntities ?? []).flatMap(entity => (entity.memberEntityIds ?? [entity.entityId]).map(id => [id, entity.entityId]))); const normalizeKnownIds = values => [...new Set((values ?? []).map(id => canonicalByMember.get(id) ?? id))].sort(); const originalTimeText = floorTimeDisplay(memory, floor); const locations = (memory?.locations ?? []).map(item => ({ itemId: item.itemId, name: item.name ?? '' })); const participantNames = memoryParticipantsForDisplay(latest, memory, floor).map(entry => entry.displayName); const exactAnchors = (memory?.exactAnchors ?? []).map(item => ({ anchorId: item.anchorId, carrier: item.carrier ?? '', exactText: item.exactText, knownEntityIds: normalizeKnownIds(item.knownEntityIds) })); const draft = { floorId: floor.floorId, canonicalFingerprint: floor.canonicalFingerprint, rawFingerprint: floor.rawFingerprint, summary: floor.summary, originalSummary: floor.summary, timeText: originalTimeText, originalTimeText, locations, originalLocations: locations.map(item => ({ ...item })), peopleText: participantNames.join('、'), originalParticipantNames: participantNames, exactAnchors, originalExactAnchors: structuredClone(exactAnchors), note: '', saving: false, saveError: '' }; void openMemoryEditor(floor, latest, key, draft); });
        const extract = element('button', 'qqj-memory-menu-action', '重新提取'); extract.type = 'button'; extract.disabled = workBusy(currentState) || typeof runtime.extractFloor !== 'function';
        trackMemoryRowWorkControl({ node: extract, disabled: current => workBusy(current) || typeof runtime.extractFloor !== 'function' });
        extract.addEventListener('click', async () => { const latest = foundationState ?? currentState; const ranged = (floor.sourceFloorIds?.length ?? 0) > 1;
          let extractionTarget;
          try { if (!ranged) extractionTarget = runtime.captureExtractionTarget?.(floor.floorId); }
          catch (error) { void run('重新提取', () => Promise.reject(error)); return; }
          if (!await Promise.resolve(confirmImpl({ title: ranged ? '重新提取整段压缩记忆' : '重新提取本楼摘要', body: `${ranged ? `${floorCopy(latest, floor)}将整体重新压缩。` : '将重新提取本楼摘要。'}已有的人物状态和其他楼不变；千事按字段保留人工修订，无法匹配时保留旧千事并提示。`, confirmText: '重新提取', cancelText: '取消' }))) { feedback = '已取消重新提取。'; render(foundationState); return; } void run('重新提取', () => extractionTarget ? runtime.extractFloor(floor.floorId, { extractionTarget }) : runtime.extractFloor(floor.floorId), { resultCopy: floorActionResult('重新提取', floor.floorId) }); });
        menuBody.append(edit, extract);
      } else {
        const extract = element('button', 'qqj-memory-menu-action', '提取摘要'); extract.type = 'button'; extract.disabled = workBusy(currentState) || typeof runtime.extractFloor !== 'function';
        trackMemoryRowWorkControl({ node: extract, disabled: current => workBusy(current) || typeof runtime.extractFloor !== 'function' });
        extract.addEventListener('click', () => {
          let extractionTarget;
          try { extractionTarget = runtime.captureExtractionTarget?.(floor.floorId); }
          catch (error) { void run('提取摘要', () => Promise.reject(error)); return; }
          void run('提取摘要', () => extractionTarget ? runtime.extractFloor(floor.floorId, { extractionTarget }) : runtime.extractFloor(floor.floorId), { resultCopy: floorActionResult('提取摘要', floor.floorId) });
        });
        menuBody.append(extract);
      }
      actions.append(menuToggle, menuBody); body.append(actions);
      if (floor.error) body.append(element('p', 'v3-foundation-feedback error', floor.error));
      card.append(body);
    };
    card.addEventListener('toggle', () => { if (card.open) buildBody(); });
    if (card.open) buildBody();
    return card;
  }
  function renderWaitingMemoryFloor(candidate, state) {
    const key = `${state.chatId ?? 'no-chat'}:waiting:${candidate.messageIndex}`;
    const card = setDetailsState(element('details', `qqj-memory-card status-${candidate.reason === 'emptyAfterSanitizing' ? 'error' : 'pending'}`), `memory:${key}`, false);
    const head = element('summary', 'qqj-memory-card-head');
    const statusNode = element('span', 'v3-memory-status', waitingFloorCopy(candidate.reason));
    const chevron = element('span', 'qqj-memory-chevron'); chevron.setAttribute('aria-hidden', 'true');
    head.append(element('strong', 'qqj-floor-number', floorCopy(state, candidate)), element('span', 'qqj-floor-time', '未提取'), statusNode, chevron);
    const body = element('div', 'qqj-memory-card-body');
    body.append(element('p', 'qqj-memory-main is-empty', waitingFloorExplanation(candidate.reason)));
    card.append(head, body);
    return card;
  }
  function updateRecentItems(timeSnapshot = null) {
    if (!active || page !== 'memories' || !recentItemsUi) return;
    const { toggle, body, status, organize, retryRead, reason, list, addItem, stoppedToggle, stop, batchEntry, batchControls, batchAll, batchProblems, batchActions, batchDelete, clockReminder } = recentItemsUi;
    const state = timeSnapshot ?? timeRuntime?.getState?.(), result = state?.last, tracked = state?.trackedItems, stopped = state?.stoppedItems, annual = state?.annualItems;
    if(addItem)addItem.disabled=(state?.canEdit??state?.canOrganize)!==true||Boolean(recentItemDraft)||typeof timeRuntime?.createItem!=='function';
    const selectable = new Map(((showStoppedItems ? stopped : tracked) ?? []).map(item => [item.id, item]));
    if (state?.pendingDeletionCount > 0) selectedRecentItems.clear();
    for (const [id, key] of selectedRecentItems) if (selectable.get(id)?.observationKey !== key) selectedRecentItems.delete(id);
    toggle.textContent = `近期事项${Array.isArray(tracked) ? `（${tracked.length + (annual?.length ?? 0)}）` : ''}`;
    toggle.className = `secondary-action qqj-profile-more${recentItemsOpen ? ' active' : ''}`;
    toggle.disabled = false;
    toggle.setAttribute('aria-expanded', String(recentItemsOpen)); body.hidden = !recentItemsOpen;
    const failureNotice = timeFailureCopy(state);
    clockReminder.hidden = state?.clockContentChanged !== true;
    const timeStatus = failureNotice === '更新失败' ? 'failed' : failureNotice === '部分未更新' ? 'partial' : failureNotice === '更新未完成' ? 'interrupted' : !clockReminder.hidden ? 'clock' : '';
    const detail = failureNotice && timeFailureDetail(state);
    const notices = [detail || failureNotice, !clockReminder.hidden ? clockReminder.textContent : ''].filter(Boolean);
    toggle.setAttribute('data-time-status', timeStatus);
    const toggleLabel = [toggle.textContent, ...notices].join('：');
    toggle.setAttribute('title', toggleLabel);
    toggle.setAttribute('aria-label', toggleLabel);
    if (!recentItemsOpen) return;
    const label = state?.status === 'disabled' ? '已关闭' : state?.active ? state.phase === 'saving' ? '保存中' : '处理中' : state?.status === 'waiting' ? '等待记忆同步' : failureNotice || (result?.status === 'completed' ? '已处理' : result?.status === 'empty' ? '已检查无适合事项' : '待初始化');
    status.textContent = [label, Array.isArray(tracked) ? `追踪中 ${tracked.length} 项` : '', state?.progress ? `本次进度 ${state.progress.completed}/${state.progress.total}` : ''].filter(Boolean).join(' · ');
    status.className = ['failed', 'partial'].includes(result?.status) ? 'settings-result error' : 'settings-result';
    organize.textContent = '补查历史';
    recentItemsUi.retryBody.hidden = !failureNotice || !state?.canRetryTimeBody;
    recentItemsUi.retryBody.disabled = !state?.canRetryTimeBody || Boolean(recentItemsUi.pendingAction);
    organize.disabled = state?.canOrganize !== true || result?.reason === 'read' || Boolean(recentItemsUi.pendingAction);
    if (stop) { stop.hidden = !state?.active || state.phase === 'saving'; stop.disabled = !state?.active; }
    retryRead.hidden = result?.reason !== 'read'; retryRead.disabled = state?.active === true || state?.status === 'disabled' || state?.status === 'waiting';
    stoppedToggle.textContent = showStoppedItems ? '追踪中' : '已停止';
    stoppedToggle.setAttribute('aria-pressed', String(showStoppedItems));
    stoppedToggle.disabled = recentItemDraft !== null || Boolean(recentItemsUi.pendingAction);
    batchEntry.textContent = recentBatchMode ? '取消批量' : '批量管理';
    batchEntry.disabled = recentItemDraft !== null || Boolean(recentItemsUi.pendingAction) || !Array.isArray(showStoppedItems ? stopped : tracked);
    batchControls.hidden = !recentBatchMode;
    const batchBusy = (state?.canEdit ?? state?.canOrganize) !== true || Boolean(recentItemsUi.pendingAction);
    batchAll.disabled = batchBusy || state?.pendingDeletionCount > 0 || !selectable.size;
    batchProblems.hidden = showStoppedItems;
    batchProblems.disabled = batchBusy || !(tracked ?? []).some(item => item.failureReason || item.assessmentReason || item.reviewStatus === 'unanswered');
    for (const control of batchActions) { control.hidden = showStoppedItems; control.disabled = batchBusy || selectedRecentItems.size === 0; }
    batchDelete.hidden = !showStoppedItems;
    batchDelete.textContent = state?.pendingDeletionCount ? '继续永久删除' : '批量永久删除';
    batchDelete.disabled = batchBusy || selectedRecentItems.size === 0 && !state?.pendingDeletionCount;
    const coverage = state?.coverage;
    const coverageCopy = coverage ? [
      `正文已检查 ${coverage.checkedFloors}/${coverage.totalFloors} 楼`,
      coverage.earlierUnchecked > 0 ? `此前 ${coverage.earlierUnchecked} 楼未检查` : '',
      coverage.pendingFloors > 0 ? `${coverage.pendingFloors} 楼等待稳定` : '',
    ].filter(Boolean).join('；') : '';
    reason.textContent = state?.disabledReason || recentItemsUi.planFeedback
      || (result?.reason === 'read' ? '近期事项读取失败，请点击“重试读取”。' : '')
      || (detail && state?.canRetryTimeBody ? `${detail}。可单独补查失败批次，已保存的事项保留。` : '')
      || (detail ? `${detail}。可先查看已有记录，仍有缺失时再补查历史。` : '')
      || (failureNotice ? `事项更新未完成，可点击“${organize.textContent}”重试。` : '')
      || (state?.status === 'waiting' ? '记忆同步后读取近期事项。' : coverageCopy);
    if (recentItemDraft) {
      for (const control of recentItemDraft.controls) control.disabled = recentItemDraft.saving || (state?.canEdit ?? state?.canOrganize) !== true;
      organize.disabled = true;
      return;
    }
    const visibleItems = showStoppedItems ? stopped : tracked;
    const message = !Array.isArray(visibleItems) ? state?.status === 'disabled' ? '时间推演已关闭；已有记录保留。' : result?.reason === 'read' ? '时间清单读取失败，请点击“重试读取”。' : '等待当前聊天记忆同步与时间记录读取。' : showStoppedItems ? '当前没有停止的时间事项。' : '当前没有追踪中的时间事项。';
    const displayItems = (Array.isArray(visibleItems) ? visibleItems : []).map(item => {
      const stoppedLabel = { completed: '已完成', paused: '已暂停', cancelled: '已移除' }[item.status];
      const statusLabel = item.mergedInto ? '已归并' : item.following === false ? '随关联待办停止跟进' : stoppedLabel;
      const times = [];
      if (item.occurrenceTime?.date) times.push(`发生：${formatStoryTime(item.occurrenceTime)}`);
      if (item.dueTime?.date || item.type === 'deadline' && item.dueTime?.raw && item.dueTime.raw !== '时间未知') times.push(`${item.type === 'cycle' ? '预计周期日' : item.type === 'deadline' ? '约定时间' : '预计节点'}：${formatStoryTime(item.dueTime)}`);
      const results = [];
      if (item.status === 'active' && item.type !== 'deadline' && item.projection) results.push({ text: `当前推测：${item.projection}`, error: false });
      else if (item.status === 'active' && item.type !== 'deadline' && item.assessmentReason) results.push({ text: `依据不足：${item.assessmentReason}`, error: true });
      if (item.status === 'active' && item.type !== 'deadline' && item.projection && item.projectionTime?.date) times.push(`推算至：${formatStoryTime(item.projectionTime)}`);
      if (item.failureReason) results.push({ text: '更新失败', error: true });
      const keywords = Array.isArray(item.keywords) ? item.keywords.filter(keyword => typeof keyword === 'string' && keyword.trim()).slice(0, 4) : [];
      return {
        item,
        title: `${item.person} · ${item.label}${statusLabel ? ` · ${statusLabel}` : ''}`,
        description: item.mergeDescription || item.observation || '',
        keywords,
        results,
        times,
        readOnly: item.following === false ? '此项随关联待办的跟进选择显示。' : '',
        issue: item.status === 'active' && Boolean(item.failureReason || item.type !== 'deadline' && item.assessmentReason),
      };
    });
    if (!showStoppedItems) for (const item of annual ?? []) displayItems.push({
      item: null,
      title: `${item.person} · ${item.label} · ${item.status}`,
      description: item.note ?? '',
      results: [],
      times: [item.originalDate ? `原日期：${item.originalDate}` : '', item.nextDate ? `本年日期：${item.nextDate}` : ''].filter(Boolean),
      readOnly: '只读事项，请在千人资料或用户人设中修改。',
      issue: false,
    });
    const titleIssues = displayItems.map(item => item.issue);
    const visibleProjection = displayItems.map(({ title, description, keywords, results, times, readOnly, issue }) => ({ title, description, keywords, results, times, readOnly, issue }));
    const signature = JSON.stringify([displayItems.length ? visibleProjection : message, titleIssues, recentBatchMode, [...selectedRecentItems], state?.pendingDeletionCount ?? 0, (visibleItems ?? []).map(item => [item.id, item.observationKey]), (annual ?? []).map(item => [item.id, item.status, item.nextDate])]);
    if (recentItemsUi.listSignature === signature) { for (const control of recentItemsUi.itemControls) control.disabled = (state?.canEdit ?? state?.canOrganize) !== true || Boolean(recentItemsUi.pendingAction) || showStoppedItems && state?.pendingDeletionCount > 0; return; }
    recentItemsUi.listSignature = signature;
    list.replaceChildren();
    recentItemsUi.itemControls = [];
    if (!displayItems.length) list.append(element('p', 'settings-hint', message));
    else for (const [index, display] of displayItems.entries()) {
      const entry = element('div', 'settings-field');
      const head = element('div', 'qqj-recent-item-head');
      const item = display.item;
      if (recentBatchMode && item) {
        const select = element('input', 'qqj-recent-item-select'); select.type = 'checkbox'; select.checked = selectedRecentItems.get(item.id) === item.observationKey;
        select.setAttribute('aria-label', `选择${item.label}`); select.disabled = batchBusy;
        select.addEventListener('change', () => { if (select.checked) selectedRecentItems.set(item.id, item.observationKey); else selectedRecentItems.delete(item.id); recentItemsUi.listSignature = null; updateRecentItems(); });
        select.disabled = batchBusy || showStoppedItems && state?.pendingDeletionCount > 0;
        head.append(select); recentItemsUi.itemControls.push(select);
      }
      head.append(element('span', `qqj-recent-item-title${titleIssues[index] ? ' error' : ''}`, display.title));
      entry.append(head);
      if (display.description) entry.append(element('p', 'settings-hint qqj-recent-item-description', display.description));
      if (display.keywords?.length) {
        const tags = element('div', 'qqj-recent-item-keywords');
        for (const keyword of display.keywords) tags.append(element('span', 'qqj-recent-item-keyword', keyword));
        entry.append(tags);
      }
      for (const result of display.results) entry.append(element('p', `settings-hint qqj-recent-item-result${result.error ? ' error' : ''}`, result.text));
      if (display.times.length) entry.append(element('p', 'settings-hint qqj-recent-item-times', display.times.join(' · ')));
      if (display.readOnly) entry.append(element('p', 'settings-hint qqj-recent-item-readonly', display.readOnly));
      list.append(entry);
      if (!item) continue;
      const actions = operationMenus.register(element('details', 'qqj-profile-menu'));
      const menuToggle = element('summary', 'qqj-profile-menu-toggle', '⋮'); menuToggle.setAttribute('aria-label', `${item.label}事项操作`); menuToggle.setAttribute('title', '事项操作'); menuToggle.setAttribute('aria-haspopup', 'menu');
      const menuBody = element('div', 'qqj-profile-menu-pop'); menuBody.setAttribute('role', 'menu');
      const actionFeedback = element('p', 'settings-result error');
      const addAction = (label, callback) => { const button = element('button', `qqj-profile-menu-action${label === '移除' ? ' danger' : ''}`, label); button.type = 'button'; button.setAttribute('role', 'menuitem'); button.disabled = (state?.canEdit ?? state?.canOrganize) !== true || Boolean(recentItemsUi.pendingAction); button.addEventListener('click', () => { if (button.disabled) return; actions.open = false; return callback(); }); menuBody.append(button); recentItemsUi.itemControls.push(button); };
      if (typeof timeRuntime?.editItem === 'function' && !recentBatchMode) {
        addAction('编辑事项', () => startRecentEdit(item));
        if (item.status === 'active' && item.following !== false) for (const [label, value] of [['完成', 'completed'], ['暂停', 'paused'], ['移除', 'cancelled']]) addAction(label, () => changeRecentStatus(item, value, actionFeedback));
        else if (item.following !== false) addAction('恢复追踪', () => changeRecentStatus(item, 'active', actionFeedback));
        actions.append(menuToggle, menuBody); head.append(actions); entry.append(actionFeedback);
      }
    }
  }
  async function changeRecentStatus(item, status, actionFeedback) {
    const ui = recentItemsUi, originalChatId = chatId, mine = epoch;
    const action = { completed: '完成', paused: '暂停', cancelled: '移除', active: '恢复追踪' }[status];
    const currentUi = () => active && page === 'memories' && recentItemsUi === ui && chatId === originalChatId && epoch === mine && runtime.getState()?.chatId === originalChatId;
    const canSave = () => { const state = timeRuntime.getState(); return currentUi() && !recentItemDraft && (state.canEdit ?? state.canOrganize) === true && [...(state.trackedItems ?? []), ...(state.stoppedItems ?? [])].some(value => value.id === item.id && value.observationKey === item.observationKey); };
    if (ui.pendingAction || !canSave()) return;
    const pending = {}; ui.pendingAction = pending; actionFeedback.textContent = ''; updateRecentItems();
    try {
      const confirmed = await confirmRecentAction({ title: `${action}时间事项`, body: `确认${action}“${item.label}”？${status === 'active' ? item.mergedInto ? '本次解除归并，恢复独立跟进；主项当前合并描述与推测失效，原观察保留。' : '恢复后可继续追踪。' : '停止项仍可查看和恢复。'}保存不调用模型，会清除旧推测。`, confirmText: action, cancelText: '取消' }, ui, originalChatId, mine);
      if (!confirmed || !canSave()) return;
      await timeRuntime.editItem(item.id, { status }, item.observationKey);
    } catch (error) { if (currentUi()) actionFeedback.textContent = `保存失败：${publicErrorMessage(error, { fallback: '事项未保存，请重试。' })}`; }
    finally { if (ui.pendingAction === pending) ui.pendingAction = null; updateRecentItems(); }
  }
  async function changeRecentStatuses(status, actionFeedback) {
    const ui = recentItemsUi, originalChatId = chatId, mine = epoch, selected = [...selectedRecentItems].map(([itemId, observationKey]) => ({ itemId, observationKey, fields: { status } }));
    const action = { completed: '完成', paused: '暂停', cancelled: '移除' }[status];
    const currentUi = () => active && page === 'memories' && recentItemsUi === ui && chatId === originalChatId && epoch === mine && runtime.getState()?.chatId === originalChatId;
    const canSave = () => {
      const state = timeRuntime.getState(), current = new Map((state.trackedItems ?? []).map(item => [item.id, item]));
      return currentUi() && recentBatchMode && !recentItemDraft && (state.canEdit ?? state.canOrganize) === true && selected.length > 0
        && selected.every(edit => current.get(edit.itemId)?.observationKey === edit.observationKey);
    };
    if (ui.pendingAction || typeof timeRuntime?.editItems !== 'function' || !canSave()) return;
    const pending = {}; ui.pendingAction = pending; actionFeedback.textContent = ''; updateRecentItems();
    try {
      const confirmed = await confirmRecentAction({ title: `批量${action}时间事项`, body: `确认${action}已选的 ${selected.length} 项？停止项仍可查看和恢复。保存不调用模型，会清除旧推测。`, confirmText: `批量${action}`, cancelText: '取消' }, ui, originalChatId, mine);
      if (!confirmed || !canSave()) return;
      await timeRuntime.editItems(selected);
      if (!currentUi()) return;
      selectedRecentItems.clear(); recentBatchMode = false;
    } catch (error) { if (currentUi()) actionFeedback.textContent = `保存失败：${publicErrorMessage(error, { fallback: '事项未保存，请重试。' })}`; }
    finally { if (ui.pendingAction === pending) ui.pendingAction = null; updateRecentItems(); }
  }
  async function deleteRecentItems(actionFeedback) {
    const ui = recentItemsUi, originalChatId = chatId, mine = epoch;
    const selected = [...selectedRecentItems].map(([itemId, observationKey]) => ({ itemId, observationKey }));
    const currentUi = () => active && page === 'memories' && recentItemsUi === ui && chatId === originalChatId && epoch === mine && runtime.getState()?.chatId === originalChatId;
    const canDelete = () => {
      const state = timeRuntime.getState(), current = new Map((state.stoppedItems ?? []).map(item => [item.id, item]));
      return currentUi() && showStoppedItems && recentBatchMode && !recentItemDraft && (state.canEdit ?? state.canOrganize) === true
        && (state.pendingDeletionCount > 0 || selected.length > 0 && selected.every(item => current.get(item.itemId)?.observationKey === item.observationKey));
    };
    if (ui.pendingAction || typeof timeRuntime?.deleteItems !== 'function' || !canDelete()) return;
    const pending = {}; ui.pendingAction = pending; actionFeedback.textContent = ''; updateRecentItems();
    try {
      if (!timeRuntime.getState().pendingDeletionCount) {
        const confirmed = await confirmRecentAction({ title: '批量永久删除时间事项',
          body: `永久删除 ${selected.length} 项及其全部时间历史，不可恢复。不调用模型，其他事项、摘要与千事保留。`, confirmText: '永久删除', cancelText: '取消' }, ui, originalChatId, mine);
        if (!confirmed || !canDelete()) return;
      }
      await timeRuntime.deleteItems(timeRuntime.getState().pendingDeletionCount ? [] : selected);
      if (!currentUi()) return;
      selectedRecentItems.clear(); recentBatchMode = false;
    } catch (error) { if (currentUi()) actionFeedback.textContent = `永久删除未完成：${publicErrorMessage(error, { fallback: '旧历史记录尚未清理完，可在同一入口继续。' })}`; }
    finally { if (ui.pendingAction === pending) ui.pendingAction = null; updateRecentItems(); }
  }
  function startRecentEdit(item = null) {
    const creating=!item;
    item??={label:'',observation:'',subjectEntityId:'',type:'body',periodDays:'',status:'active'};
    if (typeof customImpl !== 'function') return;
    const timeValue = value => value?.raw || (value?.date ? `${value.date}${value.clock ? ` ${value.clock}` : ''}` : '');
    const canEditProjection = item.status === 'active' && item.type !== 'deadline' && Boolean(item.projection && item.projectionTime?.date);
    const mine = epoch;
    const draft = { item, chatId, mine, foundationState, ui: recentItemsUi, fields: { label: item.label, observation: item.observation, observationTime: timeValue(item.observationTime), occurrenceTime: timeValue(item.occurrenceTime), dueTime: timeValue(item.dueTime), periodDays: item.periodDays ?? '', subjectEntityId: item.subjectEntityId ?? '', ...(creating?{type:'body'}:{}), ...(canEditProjection ? { projectionText: item.projection } : {}) }, controls: [], saving: false, error: '' };
    const initialFields = { ...draft.fields };
    recentItemDraft = draft;
    recentItemsDialogSuspended = true;
    const editor = element('div', 'qqj-editor-dialog qqj-profile-form');
    const groups = new Map();
    const group = (name, title, collapsed = false) => { let node = groups.get(name); if (!node) { node = element(collapsed ? 'details' : 'section', 'qqj-editor-group'); node.append(collapsed ? element('summary', 'qqj-editor-group-summary', title) : element('h3', '', title)); groups.set(name, node); editor.append(node); } return node; };
    const field = (name, labelText, multiline = false, section = '事项内容', groupKey = section, collapsed = false) => { const row = element('label', 'settings-field'), input = element(multiline ? 'textarea' : 'input', 'settings-input'); input.value = draft.fields[name]; input.addEventListener('input', () => { draft.fields[name] = input.value; }); input.setAttribute('aria-label', labelText); row.append(element('span', '', labelText), input); group(groupKey, section, collapsed).append(row); draft.controls.push(input); return row; };
    const people = new Map();
    for (const person of foundationState?.memoryEntities ?? []) if (person.entityId && person.displayName) people.set(person.entityId, person.displayName);
    const timeState = timeRuntime?.getState?.();
    for (const known of [...(timeState?.trackedItems ?? []), ...(timeState?.stoppedItems ?? [])]) if (String(known.subjectEntityId ?? '').startsWith('time-person-') && known.person) people.set(known.subjectEntityId, known.person);
    if (item.subjectEntityId && !people.has(item.subjectEntityId) && item.person) people.set(item.subjectEntityId, item.person);
    const personRow = element('label', 'settings-field');
    const personSelect = createInlineSelect({ documentRef, options: [...(creating?[{value:'',label:'选择人物'}]:[]),...people].map(item=>Array.isArray(item)?{value:item[0],label:item[1]}:item), value: draft.fields.subjectEntityId, ariaLabel: '人物归属', onChange: value => { draft.fields.subjectEntityId = value; } });
    personRow.append(element('span', '', '人物归属'), personSelect.node); draft.controls.push(personSelect.node);
    if (item.hasMergedMembers === true) editor.append(element('p', 'settings-hint', '此项仍有归并成员；请先在“停止项”中恢复追踪所有成员，再修改人物归属。'));
    else if (item.mergedInto && item.status !== 'active') editor.append(element('p', 'settings-hint', '此项仍归属于其他主项；请先恢复追踪并解除归并，再修改人物归属。'));
    if(creating){const row=element('label','settings-field');row.append(element('span','','事项类型'));const select=createInlineSelect({documentRef,options:[{value:'body',label:'身体状态'},{value:'cycle',label:'周期'},{value:'deadline',label:'约定期限'}],value:draft.fields.type,ariaLabel:'事项类型',onChange:value=>{draft.fields.type=value;dueField.hidden=!['cycle','deadline'].includes(value);periodField.hidden=value!=='cycle';}});row.append(select.node);draft.controls.push(select.node);group('事项内容','事项内容').append(row);}
    field('label', '事项名称'); field('observation', '观察描述', true);
    field('observationTime', '观察时间', false, '时间信息', 'time', true); field('occurrenceTime', '发生时间（可空，优先用于计算经过时间）', false, '时间信息', 'time', true);
    let dueField,periodField;
    if(creating){dueField=field('dueTime','约定期限 / 预计周期日（可空）',false,'时间信息','time',true);periodField=field('periodDays','周期天数（可空）',false,'时间信息','time',true);dueField.hidden=true;periodField.hidden=true;}
    if (!creating&&['cycle', 'deadline'].includes(item.type)) field('dueTime', item.type === 'cycle' ? '预计周期日' : '约定期限', false, '时间信息', 'time', true);
    if (!creating&&item.type === 'cycle') { field('periodDays', '周期天数（可空）', false, '时间信息', 'time', true); group('time', '时间信息', true).append(element('p', 'settings-hint', '已知发生时间与周期天数时，预计周期日由程序计算。模糊时间保留原词，不补现实年份。')); }
    group('identity', '人物归属', !creating).append(personRow);
    if (canEditProjection) { field('projectionText', '当前推测', true, '当前推测', 'projection', true); const projectionInput = draft.controls.at(-1); projectionInput.maxLength = 2000; }
    editor.append(element('p', 'qqj-editor-intro', creating?'保存后开始跟进；时间未知可留空，不调用模型。':'保存不调用模型。只改人物或推测会保留原推算时间；修改其他内容会清除旧推测。'));
    const finish = () => {
      recentItemDraft = null; draft.ui.listSignature = null; recentItemsDialogSuspended = false;
      if (active && container && page === 'memories' && draft.foundationState !== foundationState) render(foundationState); else updateRecentItems();
      if (active && page === 'memories' && chatId === draft.chatId && epoch === draft.mine) openRecentItemsDialog();
    };
    let saved = false;
    void Promise.resolve(customImpl({ title: creating?'新增事项':`编辑近期事项 · ${item.label}`, content: editor, confirmText: '保存事项', cancelText: '取消', submit: async () => {
      if (draft.saving) return false;
      const fields = creating?draft.fields:Object.fromEntries(Object.entries(draft.fields).filter(([name, value]) => value !== initialFields[name]));
      if (!Object.keys(fields).length) { saved = true; finish(); return true; }
      if (!active || page !== 'memories' || chatId !== draft.chatId || epoch !== draft.mine) return false;
      draft.saving = true; draft.error = '';
      try {
        if(creating)await timeRuntime.createItem(fields);else await timeRuntime.editItem(item.id, fields, item.observationKey);
        if (recentItemDraft !== draft || chatId !== draft.chatId) return false;
        saved = true; finish(); return true;
      } catch (error) { if (recentItemDraft === draft && chatId === draft.chatId) { draft.saving = false; draft.error = `保存失败：${publicErrorMessage(error, { fallback: '事项未保存，请重试。' })}`; } throw error; }
    }, onClose: () => { if (!saved && recentItemDraft === draft) finish(); } }));
    for (const control of recentItemsUi.itemControls) control.disabled = true;
    updateRecentItems();
  }
  function openRecentItemsDialog() {
    if (typeof customImpl !== 'function' || !recentItemsUi || recentItemsDialogSuspended) return;
    const ui = recentItemsUi, originalChatId = chatId, mine = epoch;
    recentItemsOpen = true; updateRecentItems();
    void Promise.resolve(customImpl({ title: '近期事项', content: ui.body, confirmText: '关闭', cancelText: '', submit: () => true, onClose: () => {
      ui.scrollTop = Math.max(0, ui.body.parentElement?.scrollTop ?? ui.scrollTop ?? 0);
      if (recentItemsDialogSuspended) return;
      if (active && page === 'memories' && chatId === originalChatId && epoch === mine) { recentItemsOpen = false; updateRecentItems(); }
    } }));
    if (ui.body.parentElement) ui.body.parentElement.scrollTop = ui.scrollTop ?? 0;
  }
  async function confirmRecentAction(options, ui, originalChatId, mine) {
    recentItemsDialogSuspended = true;
    try { return await Promise.resolve(confirmImpl(options)); }
    finally {
      if (active && page === 'memories' && recentItemsUi === ui && chatId === originalChatId && epoch === mine) {
        recentItemsDialogSuspended = false;
        openRecentItemsDialog();
      } else recentItemsDialogSuspended = false;
    }
  }
  function renderRecentItems() {
    if (recentItemsUi && (recentItemsOpen || recentItemDraft)) { updateRecentItems(); return recentItemsUi.section; }
    const section = element('section', 'qqj-profile-toolbar');
    const actions = element('div', 'qqj-profile-toolbar-actions');
    const toggle = element('button', 'secondary-action qqj-profile-more', '近期事项'); toggle.type = 'button';
    const clockReminder = element('small', 'settings-hint qqj-time-clock-reminder', '时间信息可能变化，请用户核实'); clockReminder.hidden = true;
    const body = element('div', 'qqj-editor-dialog qqj-recent-items-dialog'); body.id = 'qqj-recent-items'; toggle.setAttribute('aria-haspopup', 'dialog');
    const row = element('div', 'qqj-profile-switch-row'), copy = element('div');
    const status = element('p', 'settings-result'); status.setAttribute('role', 'status');
    const organize = element('button', 'secondary-action compact', '补查历史'); organize.type = 'button';
    const retryBody = element('button', 'secondary-action compact', '仅补失败批次'); retryBody.type = 'button'; retryBody.hidden = true;
    const retryRead = element('button', 'secondary-action', '重试读取'); retryRead.type = 'button';
    const stop = element('button', 'secondary-action', '停止补查'); stop.type = 'button'; stop.hidden = true;
    stop.addEventListener('click', () => timeRuntime?.stop?.());
    const buttons = element('div', 'qqj-recent-primary-actions'),addItem=element('button','secondary-action compact','新增');addItem.type='button';addItem.addEventListener('click',()=>{if(!addItem.disabled)startRecentEdit();});buttons.append(addItem,retryRead, stop, organize);
    const reason = element('p', 'settings-hint'), list = element('div', 'v3-foundation');
    const stoppedToggle = element('button', 'secondary-action compact', '已停止'); stoppedToggle.type = 'button';
    const batchEntry = element('button', 'secondary-action compact', '批量管理'); batchEntry.type = 'button';
    buttons.append(retryBody, stoppedToggle, batchEntry);
    const batchControls = element('div', 'qqj-recent-batch-controls'); batchControls.hidden = true;
    const batchAll = element('button', 'secondary-action', '选择当前列表'), batchProblems = element('button', 'secondary-action', '选择问题项'); batchAll.type = 'button'; batchProblems.type = 'button';
    const batchActions = [['批量完成', 'completed'], ['批量暂停', 'paused'], ['批量移除', 'cancelled']].map(([label, value]) => { const button = element('button', `secondary-action${value === 'cancelled' ? ' danger' : ''}`, label); button.type = 'button'; button.addEventListener('click', () => changeRecentStatuses(value, batchFeedback)); return button; });
    const batchDelete = element('button', 'secondary-action danger', '批量永久删除'); batchDelete.type = 'button'; batchDelete.addEventListener('click', () => deleteRecentItems(batchFeedback));
    const batchFeedback = element('p', 'settings-result error');
    batchControls.append(batchAll, batchProblems, ...batchActions, batchDelete);
    stoppedToggle.addEventListener('click', () => { if (stoppedToggle.disabled) return; showStoppedItems = !showStoppedItems; recentBatchMode = false; selectedRecentItems.clear(); updateRecentItems(); });
    batchEntry.addEventListener('click', () => { if (batchEntry.disabled) return; recentBatchMode = !recentBatchMode; if (!recentBatchMode) selectedRecentItems.clear(); recentItemsUi.listSignature = null; updateRecentItems(); });
    batchAll.addEventListener('click', () => { if (batchAll.disabled) return; selectedRecentItems.clear(); for (const item of showStoppedItems ? timeRuntime.getState().stoppedItems ?? [] : timeRuntime.getState().trackedItems ?? []) selectedRecentItems.set(item.id, item.observationKey); recentItemsUi.listSignature = null; updateRecentItems(); });
    batchProblems.addEventListener('click', () => { if (batchProblems.disabled) return; selectedRecentItems.clear(); for (const item of timeRuntime.getState().trackedItems ?? []) if (item.failureReason || item.assessmentReason || item.reviewStatus === 'unanswered') selectedRecentItems.set(item.id, item.observationKey); recentItemsUi.listSignature = null; updateRecentItems(); });
    copy.append(status, reason, clockReminder); row.append(copy); body.append(row, buttons, batchControls, batchFeedback, list); actions.append(toggle); section.append(actions);
    recentItemsUi = { section, toggle, body, status, organize, retryBody, retryRead, reason, list, addItem, stoppedToggle, stop, batchEntry, batchControls, batchAll, batchProblems, batchActions, batchDelete, clockReminder, itemControls: [], listSignature: null };
    toggle.addEventListener('click', () => {
      if (recentItemsOpen) {
        recentItemsOpen = false;
        updateRecentItems();
        return;
      }
      openRecentItemsDialog();
      void timeRuntime?.refreshStatus?.();
    });
    const requestPlan = async failedOnly => {
      if (failedOnly ? retryBody.disabled || retryBody.hidden : organize.disabled) return;
      const ui = recentItemsUi, mine = epoch, originalChatId = chatId;
      const pending = {}; ui.pendingAction = pending; ui.planFeedback = ''; updateRecentItems();
      try {
        const plan = await timeRuntime?.prepareHistoryPlan?.({ failedOnly });
        if (!plan || !active || recentItemsUi !== ui || epoch !== mine || chatId !== originalChatId) return;
        if (failedOnly) {
          if (!plan.failedOnly || plan.apiCalls !== 1) { ui.planFeedback = '失败批次已处理或来源已变化，可用「补查历史」重新核对。'; return; }
          const range = plan.fromAssistantSeq === plan.toAssistantSeq ? plan.fromAssistantSeq : `${plan.fromAssistantSeq} 至 ${plan.toAssistantSeq}`;
          const confirmed = await confirmRecentAction({ title: '仅补失败批次', body: `只处理第 ${range} 个 AI 楼的失败范围。最多调用一次召回 API，保留已有结果。`, confirmText: '开始补查', cancelText: '取消' }, ui, originalChatId, mine);
          if (confirmed && active && recentItemsUi === ui && epoch === mine && chatId === originalChatId) await timeRuntime.organize(plan);
          return;
        }
        if (!plan.apiCalls) { ui.planFeedback = plan.annualSetting?.pending ? `有 ${plan.annualSetting.pending} 个年度设定来源超过单次输入预算，未截断、未标记为已处理；请缩短对应基础资料后重试。` : '当前正文与年度设定已检查，暂无需要补算的事项。'; return; }
        const confirmed = await confirmRecentAction({ title: plan.retryCurrentReview ? '重新更新当前事项' : plan.supplement ? '更新当前时间事项' : '补查历史正文',
          body: `${plan.floorCount} 个 AI 楼，正文 ${plan.bodyBatchCount ?? plan.batchCount} 批；最多独立调用召回 API ${plan.apiCalls} 次。${plan.currentReview ? '含一次当前事项评估。' : ''}${plan.annualSetting?.shouldRequest ? '含一次年度设定读取。' : ''}${plan.supplement ? '正文已查，本次只更新活跃事项一次。' : '每批最多20楼，长楼分片；失败、部分完成或停止后暂停，已保存结果保留。'}不自动重试，未评估或依据不足的事项会列出。`, confirmText: '开始补查', cancelText: '取消' }, ui, originalChatId, mine);
        if (confirmed && active && recentItemsUi === ui && epoch === mine && chatId === originalChatId) await timeRuntime.organize(plan);
      } catch (error) { if (recentItemsUi === ui) ui.planFeedback = publicErrorMessage(error, { fallback: '历史计划读取失败，请重试。' }); }
      finally { if (ui.pendingAction === pending) ui.pendingAction = null; updateRecentItems(); }
    };
    organize.addEventListener('click', () => requestPlan(false));
    retryBody.addEventListener('click', () => requestPlan(true));
    retryRead.addEventListener('click', async () => { if (retryRead.disabled) return; await timeRuntime?.refreshStatus?.({ force: true }); updateRecentItems(); });
    updateRecentItems();
    if (recentItemsOpen) void timeRuntime?.refreshStatus?.();
    return section;
  }

  function renderMemories(state) {
    const pageNode = element('section', 'qqj-page qqj-memories-page');
    pageNode.append(pageStatus(state));
    const list = element('div', 'v3-memory-list');
    const paginationSlot = element('div', 'qqj-memory-page-slot'); paginationSlot.hidden = true;
    const floors = [...(state.floors ?? [])];
    const locationLabelsByFloor = memoryLocationLabelsByFloor(state, floors);
    const registeredMessageIndexes = new Set(floors.filter(floor => floor.frozen !== true).map(floor => floor.messageIndex).filter(validMessageIndex));
    const issuesByIndex = new Map((state.contentIssues ?? []).filter(issue => validMessageIndex(issue?.messageIndex)).map(issue => [issue.messageIndex, issue]));
    const issuesByFloor = new Map(floors.map(floor => {
      const indexes = floor.frozen ? [] : floor.sourceMessageIndexes ?? [floor.messageIndex];
      indexes.filter(validMessageIndex).forEach(index => registeredMessageIndexes.add(index));
      return [floor.floorId, indexes.map(index => issuesByIndex.get(index)).filter(Boolean)];
    }));
    const waiting = [
      ...(state.unregisteredCandidates ?? []).filter(candidate => validMessageIndex(candidate?.messageIndex) && !registeredMessageIndexes.has(candidate.messageIndex) && !issuesByIndex.has(candidate.messageIndex)),
      ...[...issuesByIndex.values()].filter(issue => !registeredMessageIndexes.has(issue.messageIndex)),
    ];
    const consecutive = waiting.filter(candidate => candidate.reason === 'consecutiveAssistant');
    const hasWaitingTail = waiting.some(candidate => candidate.reason === 'waitingNextUser');
    const confirmationScope = state.consecutiveAssistantConfirmation;
    const confirmationCandidates = Array.isArray(confirmationScope?.candidates) ? confirmationScope.candidates : [];
    const requiredConfirmationCandidates = confirmationCandidates.filter(candidate => candidate.confirmationRequired === true);
    if (consecutive.length && confirmationCandidates.length && typeof runtime.confirmConsecutiveAssistants === 'function') {
      const action = element('div', 'qqj-inline-panel');
      const registrationCopy = `本次登记范围共 ${confirmationCandidates.length} 楼，确认后继续补齐当前聊天的历史摘要和人物状态。${hasWaitingTail ? '最新 AI 楼等待下一条用户消息。' : ''}`;
      action.append(element('p', 'settings-hint', `有 ${requiredConfirmationCandidates.length} 个 AI 楼需要确认。${registrationCopy}`));
      const confirm = element('button', 'secondary-action', '确认连续 AI 并分别记录'); confirm.type = 'button'; confirm.disabled = workBusy(state);
      memoryWorkControls.push({ node: confirm, disabled: current => workBusy(current) });
      confirm.addEventListener('click', async () => {
        const indexes = requiredConfirmationCandidates.map(candidate => candidate.messageIndex).join('、');
        const accepted = await Promise.resolve(confirmImpl({ title: '确认连续 AI 回复',
          body: `第 ${indexes} 楼需要确认，共 ${requiredConfirmationCandidates.length} 楼。${registrationCopy}`, confirmText: '确认并分别记录', cancelText: '取消' }));
        if (!accepted) { feedback = '已取消连续 AI 确认。'; render(foundationState); return; }
        void run('确认连续 AI', () => runtime.confirmConsecutiveAssistants(confirmationScope));
      });
      action.append(confirm); pageNode.append(action);
    }
    const rows = [
      ...floors.map(value => ({ kind: 'registered', value })),
      ...waiting.map(value => ({ kind: 'waiting', value })),
    ].sort((left, right) => {
      if (left.kind === 'registered' && right.kind === 'registered') return (right.value.assistantSeq ?? right.value.messageIndex ?? 0) - (left.value.assistantSeq ?? left.value.messageIndex ?? 0);
      if (left.kind === 'waiting' && right.kind === 'waiting') return (right.value.messageIndex ?? 0) - (left.value.messageIndex ?? 0);
      const waitingRow = left.kind === 'waiting' ? left : right;
      const floorRow = left.kind === 'registered' ? left : right;
      const order = floorRow.value.frozen === true ? -1 : (floorRow.value.messageIndex ?? 0) - (waitingRow.value.messageIndex ?? 0);
      return left.kind === 'waiting' ? order : -order;
    });
    const pageSize = 50;
    const appendPagination = (total, ariaLabel) => {
      const pageCount = Math.ceil(total / pageSize);
      memoryListPage = Math.min(memoryListPage, Math.max(0, pageCount - 1));
      if (pageCount <= 1) return;
      const nav = element('nav', 'qqj-memory-pagination'); nav.setAttribute('aria-label', ariaLabel);
      const controls = element('div', 'qqj-memory-page-controls');
      const previous = element('button', 'secondary-action qqj-memory-page-button qqj-memory-page-arrow'); previous.type = 'button'; previous.disabled = memoryListPage === 0;
      previous.setAttribute('aria-label', '上一页'); previous.setAttribute('title', '上一页');
      previous.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14.5 5.5-6.5 6.5 6.5 6.5"/></svg>';
      previous.addEventListener('click', () => { if (memoryListPage > 0) { memoryListPage -= 1; fillList(); } });
      const status = element('span', 'qqj-memory-page-status', `第 ${memoryListPage + 1} / ${pageCount} 页 · 共 ${total} 条`);
      const input = element('input', 'settings-input qqj-memory-page-input'); input.type = 'number'; input.min = '1'; input.max = String(pageCount); input.step = '1'; input.value = String(memoryListPage + 1); input.setAttribute('aria-label', '跳转到摘要页');
      const go = element('button', 'secondary-action qqj-memory-page-button', '跳转'); go.type = 'button';
      const jump = () => { const requested = Number(input.value); if (!Number.isInteger(requested) || requested < 1 || requested > pageCount) { input.value = String(memoryListPage + 1); return; } memoryListPage = requested - 1; fillList(); };
      go.addEventListener('click', jump); input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); jump(); } });
      const next = element('button', 'secondary-action qqj-memory-page-button qqj-memory-page-arrow'); next.type = 'button'; next.disabled = memoryListPage + 1 >= pageCount;
      next.setAttribute('aria-label', '下一页'); next.setAttribute('title', '下一页');
      next.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 5.5 6.5 6.5-6.5 6.5"/></svg>';
      next.addEventListener('click', () => { if (memoryListPage + 1 < pageCount) { memoryListPage += 1; fillList(); } });
      controls.append(previous, input, go, next); nav.append(controls, status); paginationSlot.hidden = false; paginationSlot.append(nav);
    };
    const fillList = () => {
      forgetMemoryRows();
      list.replaceChildren();
      paginationSlot.replaceChildren(); paginationSlot.hidden = true;
      const query = memorySearchQuery.trim();
      if (query) {
        const matches = floors.filter(floor => floor.memoryId && plainSearchIncludes(floor.summary, query))
          .sort((left, right) => (right.assistantSeq ?? right.messageIndex ?? 0) - (left.assistantSeq ?? left.messageIndex ?? 0));
        list.append(element('p', 'qqj-search-count', `在全部摘要中找到 ${matches.length} 条结果`));
        appendPagination(matches.length, '摘要搜索结果页码');
        for (const floor of matches.slice(memoryListPage * pageSize, (memoryListPage + 1) * pageSize)) {
          const result = element('article', 'qqj-history-search-result');
          const title = memoryFloorTitle(state, floor), titleNode = element('div', 'qqj-history-search-title qqj-memory-search-title');
          titleNode.append(element('strong', '', title));
          result.append(titleNode, element('p', 'qqj-history-search-snippet', searchSnippet(floor.summary, query)));
          if (floor.frozen && floor.sourceOrigin?.sourceHostChatId) result.setAttribute('title', floor.sourceOrigin.sourceHostChatId);
          result.setAttribute('role', 'button'); result.setAttribute('tabindex', '0'); result.setAttribute('aria-label', `打开${title}完整摘要`);
          const openResult = () => { memorySearchQuery = ''; memoryReplace.queryChanged(); memoryListPage = Math.max(0, Math.floor(rows.findIndex(row => row.kind === 'registered' && row.value.floorId === floor.floorId) / pageSize)); memorySearch.children[0].value = ''; memorySearch.children[1].hidden = true; openState.set(`memory:${state.chatId ?? 'no-chat'}:${floor.floorId}`, true); fillList(); list.querySelector?.(`[data-qqj-floor-id="${floor.floorId}"]`)?.scrollIntoView?.({ block: 'nearest' }); };
          result.addEventListener('click', openResult); result.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openResult(); } });
          list.append(result);
        }
        if (!matches.length) list.append(element('div', 'qqj-inline-empty', '没有包含该文字的摘要。'));
        return;
      }
      appendPagination(rows.length, '摘要页码');
      for (const item of rows.slice(memoryListPage * pageSize, (memoryListPage + 1) * pageSize)) list.append(item.kind === 'registered' ? renderMemoryFloor(item.value, state, locationLabelsByFloor, issuesByFloor.get(item.value.floorId)) : renderWaitingMemoryFloor(item.value, state));
      if (!rows.length) list.append(element('div', 'qqj-inline-empty', state.autoMemoryEnabled === false ? '这里还没有已保存摘要。自动摘要已关闭，可到记忆管理中点击“补齐缺失”。' : '这里还没有已保存摘要。最新 AI 楼将在下一条用户消息发出后开始摘要。'));
    };
    const memorySearch = searchControl({ value: memorySearchQuery, placeholder: '搜索全部摘要', ariaLabel: '搜索当前聊天的全部摘要',
      onInput: value => { if (value !== memorySearchQuery) memoryListPage = 0; memorySearchQuery = value; memoryReplace.queryChanged(); fillList(); },
      onClear: () => { memorySearchQuery = ''; memoryListPage = 0; memoryReplace.queryChanged(); fillList(); } });
    const owner = chatId;
    memoryReplace.attach(memorySearch, { query: () => memorySearchQuery,
      current: () => active && page === 'memories' && chatId === owner && runtime.getState().chatId === owner,
      blocked: () => drafts.size > 0 || Boolean(recentItemDraft) || workBusy(runtime.getState()),
      saved: value => { memorySearchQuery = value; memoryListPage = 0; render(runtime.getState()); } });
    const toolbar = element('div', 'qqj-memory-toolbar'); toolbar.append(paginationSlot);
    if (timeRuntime) toolbar.append(renderRecentItems());
    pageNode.append(memorySearch, toolbar);
    fillList();
    pageNode.append(list); return pageNode;
  }

  function cseActionFor(floor, state) {
    if (floor.frozen || !floor.memoryId || typeof runtime.retryStateAnalysis !== 'function') return null;
    const status = floor.cse?.status; if (!['pending', 'failed', 'ready', 'noChange'].includes(status)) return null;
    const completed = ['ready', 'noChange'].includes(status); const label = completed ? '重新分析' : status === 'failed' ? '重试分析' : '分析本楼';
    const button = element('button', completed ? 'secondary-action' : 'primary-action', label); button.type = 'button'; button.disabled = workBusy(state);
    button.addEventListener('click', async () => { if (completed && !await Promise.resolve(confirmImpl({ title: '重新分析人物状态', body: '成功后只会替换本楼人物状态；本楼摘要与其他楼记录保持不变。', confirmText: '重新分析', cancelText: '取消' }))) { feedback = '已取消重新分析人物状态。'; render(foundationState); return; } void run(label, () => runtime.retryStateAnalysis(floor.floorId), { resultCopy: floorActionResult(label, floor.floorId, 'cse') }); });
    return button;
  }
  function renderPrequelDetails() {
    if (typeof recallRuntime?.getPrequel !== 'function' || typeof recallRuntime?.savePrequel !== 'function') return null;
    let saved;
    try { saved = recallRuntime.getPrequel(); }
    catch (error) { saved = { hostChatId: null, text: '' }; if (!prequelFeedback) prequelFeedback = errorMessage(error) || '前情读取失败。'; }
    if (!prequelDraft || prequelDraft.hostChatId !== saved.hostChatId) prequelDraft = { hostChatId: saved.hostChatId, text: saved.text, dirty: false, saving: false };
    else if (!prequelDraft.dirty && !prequelDraft.saving && prequelDraft.text !== saved.text) prequelDraft.text = saved.text;
    const drawer = setDetailsState(element('details', 'qqj-management-drawer qqj-prequel-drawer qqj-manual-editor-host'), 'prequel', false);
    const summary = element('summary', 'qqj-section-summary'); summary.append(element('strong', '', '前情'), element('span', 'v3-memory-status', saved.text ? `当前 ${[...saved.text].length} 字符` : '尚未设置')); drawer.append(summary);
    const body = element('div', 'qqj-management-drawer-body qqj-manual-editor');
    body.append(element('p', 'settings-hint', '粘贴旧聊天的大摘要。原文随当前聊天保存，生成时按需选段；清空文本后保存即可移除。'));
    const preview = saved.text ? element('pre', 'qqj-prequel-preview', saved.text.slice(0, 420) + (saved.text.length > 420 ? '…' : '')) : element('p', 'settings-hint', '尚未设置前情。');
    body.append(preview);
    const edit = element('button', 'secondary-action', saved.text ? '编辑前情' : '添加前情'); edit.type = 'button';
    edit.addEventListener('click', () => {
      if (typeof customImpl !== 'function') return;
      const draft = prequelDraft, editor = element('div', 'qqj-editor-dialog');
      editor.append(element('p', 'qqj-editor-intro', '前情保存在当前聊天；清空并保存即可移除。取消不更改已保存内容。'));
      const group = element('section', 'qqj-editor-group'); group.append(element('h3', '', '前情内容'));
      const input = element('textarea', 'settings-input qqj-editor-textarea qqj-prequel-editor'); input.value = draft.text; input.rows = 16;
      input.addEventListener('input', () => { draft.text = input.value; draft.dirty = true; }); group.append(input); editor.append(group);
      let committed = false;
      void Promise.resolve(customImpl({ title: '编辑前情', content: editor, confirmText: '保存前情', cancelText: '取消', submit: async () => {
        if (draft.saving) return false;
        draft.text = input.value; draft.dirty = true; draft.saving = true; prequelFeedback = '';
        try {
          const result = await recallRuntime.savePrequel(draft.text);
          if (prequelDraft !== draft) return false;
          prequelDraft = { hostChatId: result.hostChatId, text: result.text, dirty: false, saving: false };
          prequelFeedback = result.text ? '前情已更新，并已交给酒馆保存。' : '前情已移除，并已交给酒馆保存。';
          committed = true;
          if (active && container && page === 'management') render(foundationState);
          return true;
        } catch (error) { if (prequelDraft === draft) { draft.saving = false; prequelFeedback = errorMessage(error) || '前情保存失败。'; } throw error; }
      }, onClose: () => { if (!committed && prequelDraft === draft) prequelDraft = { hostChatId: saved.hostChatId, text: saved.text, dirty: false, saving: false }; } }));
    });
    body.append(edit);
    if (prequelFeedback) body.append(element('p', `v3-foundation-feedback${/失败|不支持|请先/u.test(prequelFeedback) ? ' error' : ''}`, prequelFeedback));
    const selected = recallState?.lastPrequel ?? null;
    if (selected?.status === 'error') body.append(element('p', 'v3-foundation-feedback error', publicErrorMessage(selected.error, { fallback: '本次前情注入失败；正文已继续生成。' })));
    else if (selected?.injectionText) {
      const details = setDetailsState(element('details', 'qqj-management-drawer'), 'prequel-selection', false);
      const detailSummary = element('summary', 'qqj-section-summary'); detailSummary.append(element('strong', '', '本次选用'), element('span', 'v3-memory-status', selected.fragmentIndexes.map(value => `片段 ${value}`).join('、'))); details.append(detailSummary);
      const ordinaryTokens = recallState?.lastRecall?.restoredReceipt ? 0 : Number(recallState?.lastRecall?.stages?.estimatedTokenCount) || 0;
      const selectedBody = element('div', 'qqj-management-drawer-body');
      selectedBody.append(element('p', 'settings-hint', `召回材料估算 ${ordinaryTokens} + 前情估算 ${selected.estimatedTokens} = 合计 ${ordinaryTokens + selected.estimatedTokens} Token`), element('pre', 'v3-recall-injection', selected.injectionText));
      details.append(selectedBody); body.append(details);
    }
    drawer.append(body); return drawer;
  }
  function updateDiagnosticFallback() {
    if (!fallbackContainer) return;
    fallbackContainer.replaceChildren();
    if (!fallbackText) return;
    const fallback = element('textarea', 'v3-diagnostic-fallback');
    fallback.value = fallbackText;
    fallback.textContent = fallbackText;
    fallback.readOnly = true;
    fallbackContainer.append(element('p', 'settings-hint', '诊断文本（长按全选复制）'), fallback);
  }

  function renderDiagnostics(state) {
    const drawer = setDetailsState(element('details', 'qqj-management-drawer'), 'diagnostics', false), summary = element('summary', 'qqj-section-summary'); summary.append(element('strong', '', '详细诊断'), element('span', 'v3-memory-status', '按需展开')); drawer.append(summary);
    const body = element('div', 'qqj-management-drawer-body'), details = element('dl', 'v3-foundation-grid');
    if (feedback.includes('历史召回回执已独立处理')) details.append(row('最近读取结果', feedback));
    const rebuildCopy = ({ rebuilding: '正在重建', paused: '已暂停', partial: '部分完成', waitingRealtime: '等待新楼', failed: '失败', caughtUp: '已追平', pendingRebuild: '等待开始', notReady: '覆盖待确认' })[state.rebuildStatus] ?? '尚未判断';
    details.append(row('当前聊天编号', state.chatId), row('记忆状态', statusCopy(effectiveStatus(state))), row('待核对原因', reviewReasonCopy(state.reviewReason)), row('自动维护新楼', state.autoMemoryEnabled ? '已开启 · 每楼更新' : '已关闭'), row('历史重建', `${rebuildCopy} · ${state.rebuildCompletedCount ?? 0}/${state.rebuildTotalCount ?? state.stableCount ?? 0}`), row('CSE 待分析 / 失败', `${state.csePendingCount ?? 0} / ${state.cseFailedCount ?? 0}`), row('当前记忆快照', state.headCheckpointId), row('最近记忆错误', errorMessage(state.lastExtractorError) || errorMessage(state.lastError) || '无'), row('最近自动任务错误', errorMessage(state.lastAutomationError) || '无'), row('最近 CSE 错误', errorMessage(state.lastCseError) || '无'));
    for (const issue of state.bindingIssues ?? []) details.append(row('来源待核', reviewReasonCopy({ ...issue, code: 'markerMismatch', bindingIssue: issue.code })));
    body.append(details);
    const stateDiagnosticAction = element('div', 'qqj-ui-diagnostic-action');
    const copyState = element('button', 'secondary-action', '复制状态诊断'); copyState.type = 'button';
    copyState.addEventListener('click', () => { void copyStateDiagnostic(); });
    stateDiagnosticAction.append(copyState, element('span', 'settings-hint', '包含运行状态、错误代码、变化类别与相关 AI 楼序；CSE 失败时附当次分析人物姓名、别名与拒收原因。不含聊天正文、请求头或 API 配置。'));
    body.append(stateDiagnosticAction);
    if (ttDaily() && typeof backendDiagnosticProvider === 'function') {
      const timingAction = element('div', 'qqj-ui-diagnostic-action');
      const timingButton = element('button', 'secondary-action', '复制加载与存储计时');
      timingButton.type = 'button';
      timingButton.addEventListener('click', () => { void copyStateDiagnostic(true); });
      timingAction.append(timingButton, element('span', 'settings-hint', '含本轮发送时间线、开档、向量、首发召回和存储计时。分项可能重叠，未确认的正文候选仅供参考。不含聊天编号、正文或人物信息。'));
      body.append(timingAction);
    } else if (typeof recallRuntime?.getSendTimeline === 'function') {
      const button = element('button', 'secondary-action', '复制发送计时');
      button.type = 'button';
      button.addEventListener('click', () => { void copyStateDiagnostic('send'); });
      body.append(button);
    }
    if (typeof recallRuntime?.getRecallHistory === 'function') body.append(recallHistoryPanel(element, recallRuntime, copy));

    if (typeof runtime.copySafeDiagnostic === 'function' && typeof runtime.copyFullDiagnostic === 'function' && state.floors?.length) {
      const floorDrawer = setDetailsState(element('details', 'qqj-management-drawer qqj-floor-diagnostics'), 'floor-diagnostics', false);
      const floorSummary = element('summary', 'qqj-section-summary');
      floorSummary.append(element('strong', '', '楼层诊断'), element('span', 'v3-memory-status', `${state.floors.length} 楼`));
      const floorList = element('div', 'qqj-floor-diagnostics-list');
      let floorListBuilt = false;
      const buildFloorList = () => {
        if (!drawer.open || !floorDrawer.open) return;
        if (floorListBuilt) return;
        floorListBuilt = true;
        for (const floor of [...(state.floors ?? [])].reverse()) {
          const diagnostic = element('div', 'qqj-diagnostic-row'); diagnostic.append(element('span', '', floorCopy(state, floor, '楼号未提供', { knownFloor: true })));
          const safe = element('button', 'secondary-action', '复制安全诊断'); safe.type = 'button'; safe.addEventListener('click', () => { void run('复制安全诊断', async () => { feedback = await copy(runtime.copySafeDiagnostic(floor.floorId)); return runtime.getState(); }); });
          const full = element('button', 'secondary-action', '复制完整诊断'); full.type = 'button'; full.addEventListener('click', () => { void run('复制完整诊断', async () => { if (!await Promise.resolve(confirmImpl({ title: '复制完整诊断', body: '完整诊断包含本楼正文与证据原文。确认复制吗？', confirmText: '复制', cancelText: '取消' }))) { feedback = '已取消完整诊断复制。'; return runtime.getState(); } feedback = await copy(runtime.copyFullDiagnostic(floor.floorId)); return runtime.getState(); }); });
          diagnostic.append(safe, full); floorList.append(diagnostic);
        }
      };
      drawer.addEventListener('toggle', buildFloorList); floorDrawer.addEventListener('toggle', buildFloorList);
      buildFloorList();
      floorDrawer.append(floorSummary, floorList); body.append(floorDrawer);
    }
    fallbackContainer = element('div');
    body.append(fallbackContainer);
    updateDiagnosticFallback();
    drawer.append(body); return drawer;
  }
  function updateManagementFeedback(state) {
    if (!managementFeedbackNode) return;
    let copy = (currentFeedback(state) || errorCopy(state) || '').replace('；历史召回回执已独立处理。', '');
    const owned = ownedFailureFeedback(state); if (owned !== null) copy = owned;
    if (routineFeedback() && errorAlreadyInHealth(state)) copy = '';
    if (!errorCopy(state) && uninitializedCopy(state) && [uninitializedCopy(state), statusCopy('uninitialized'), statusCopy('idle'), '状态已显示。', '当前聊天尚未建立记忆，状态已读取完成。'].includes(copy)) copy = '';
    const isError = errorCopy(state) || copy.startsWith('记忆读取失败') || copy.startsWith('刷新状态未完成');
    managementFeedbackNode.className = `v3-foundation-feedback qqj-management-feedback${isError ? ' error' : ''}`;
    managementFeedbackNode.textContent = copy; managementFeedbackNode.hidden = !copy;
  }
  function renderManagement(state) {
    const taskState = managementState?.rebuildState;
    if (taskState) state = { ...state, ...taskState };
    const pageNode = element('section', 'qqj-page qqj-management-page'); pageNode.append(heading('记忆管理', '管理当前聊天的现有记忆任务。', state));
    const recovery = state.excludedFloorRecovery;
    if (recovery?.floors?.length && recovery.chatId === state.chatId && typeof runtime.confirmExcludedFloor === 'function' && customImpl) {
      const notice = element('div', 'qqj-inline-panel');
      notice.append(element('p', 'settings-hint', '番外楼的正文已变化，请逐楼核对当前消息。确认只保存这一楼的对应关系。'));
      for (const floor of recovery.floors) {
        const button = element('button', 'secondary-action', `核对番外 · AI ${floor.assistantSeq}`); button.type = 'button'; button.disabled = managementBusy(state);
        button.addEventListener('click', () => {
          const content = element('div', 'v3-memory-edit');
          content.append(element('p', 'settings-hint', '此前登记的正文'), element('pre', 'v3-memory-json', floor.previousContent));
          let selected = null;
          const failure = element('p', 'v3-foundation-feedback error'); failure.hidden = true;
          content.append(element('p', 'settings-hint', '选择与它对应的一条当前番外消息：'));
          for (const choice of floor.choices) {
            const label = element('label', 'qqj-inline-panel');
            const input = element('input'); input.type = 'radio'; input.name = `qqj-excluded-${floor.floorId}`;
            input.addEventListener('change', () => { if (input.checked) selected = choice.messageIndex; });
            const preview = element('pre', 'v3-memory-json', choice.currentContent || '（当前正文清洗后为空）');
            label.append(input, element('span', '', `酒馆消息 #${choice.messageIndex}`), preview); content.append(label);
          }
          content.append(failure);
          void Promise.resolve(customImpl({ title: `核对番外 · AI ${floor.assistantSeq}`, content, confirmText: '确认这一楼', cancelText: '取消',
            submit: async () => {
              if (selected === null) { failure.textContent = '请先选择一条当前消息。'; failure.hidden = false; return false; }
              try {
                await runtime.confirmExcludedFloor({ chatId: recovery.chatId, token: recovery.token, floorId: floor.floorId, messageIndex: selected });
                if (active) render(runtime.getState());
                return true;
              } catch (error) {
                failure.textContent = publicErrorMessage(error, { fallback: '对应关系未保存，请刷新后重试。' }); failure.hidden = false; return false;
              }
            } })).catch(() => {});
        });
        notice.append(button);
      }
      pageNode.append(notice);
    }
    const cseResume = ['paused', 'failed'].includes(state.cseRebuildStatus);
    const onlyCseGap = state.rememberedCount > 0 && state.rememberedCount === state.stableCount
      && !(state.failedCount > 0) && !(state.unprocessedCount > 0) && (state.csePendingCount > 0 || state.cseFailedCount > 0);
    const hasRebuildTask = Boolean(taskState), pausedRebuildTask = hasRebuildTask && ['paused', 'failed', 'partial'].includes(state.rebuildStatus);
    if (pausedRebuildTask) pageNode.append(element('p', 'qqj-management-notice', state.rebuildAnchorError
      ? rebuildAnchorCopy(state.rebuildAnchorError) : '请点击“继续完全重构”，保留已有结果，从上次停下的位置继续。'));
    else if (cseResume) pageNode.append(element('p', 'qqj-management-notice', `人物状态重构${state.cseRebuildStatus === 'paused' ? '已暂停' : '未完成'}，请点击“继续人物状态重构”。`));
    else if ((!onlyCseGap || ['paused', 'failed'].includes(state.rebuildStatus))
      && (['pendingRebuild', 'paused', 'failed', 'partial'].includes(state.rebuildStatus) || (state.rebuildStatus === 'waitingRealtime' && state.rebuildHasActionableWork))) pageNode.append(element('p', 'qqj-management-notice', '记忆尚未完整。“补齐缺失”会保留已有结果，只处理摘要或人物状态缺口；刷新页面不会自动续跑旧档。'));
    const deleting = managementState?.status === 'deleting', deletePending = managementState?.status === 'failed';
    const actions = element('div', 'v3-foundation-actions qqj-management-actions'), busy = managementBusy(state);
    const refresh = element('button', 'secondary-action', '刷新状态'); refresh.type = 'button'; refresh.disabled = busy || Boolean(taskState?.rebuildAnchorError);
    refresh.addEventListener('click', () => {
      void run('正在刷新状态', async () => {
        if (readDiagnosticState(sessionStateProvider)?.status === 'error' && prepareSession) {
          const prepared = await prepareSession();
          if (prepared?.status !== 'ready') return runtime.getState();
        }
        return runtime.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
      }, { resultCopy: refreshResult, followState: true });
    });
    actions.append(refresh);
    const rebuildActionable = state.rebuildHasActionableWork ?? !['caughtUp', 'waitingRealtime'].includes(state.rebuildStatus);
    const pauseHistoricalRebuild = managementState?.pauseHistoricalRebuild ?? runtime.pauseHistoricalRebuild;
    if (state.rebuildStatus === 'rebuilding' && typeof pauseHistoricalRebuild === 'function') { const isTaskRebuild = typeof managementState?.pauseHistoricalRebuild === 'function'; const label = isTaskRebuild ? '暂停重构' : '暂停补齐'; const pause = element('button', 'primary-action', label); pause.type = 'button'; pause.disabled = !state.activeAutoMemory; pause.addEventListener('click', () => { void run(label, () => pauseHistoricalRebuild(), { resultCopy: automaticResult(isTaskRebuild ? '完全重构' : '补齐缺失') }); }); actions.append(pause); }
    else if (!hasRebuildTask && !['paused', 'failed'].includes(state.cseRebuildStatus)) { const begin = runtime.startHistoricalRebuild ?? runtime.retryAutomation; const proceedLabel = ['paused', 'failed', 'partial'].includes(state.rebuildStatus) ? '继续补齐' : '补齐缺失'; const proceed = element('button', 'primary-action', busy ? workPhaseCopy(state) : proceedLabel); proceed.type = 'button'; proceed.disabled = busy || typeof begin !== 'function' || !rebuildActionable; proceed.addEventListener('click', async () => { const mode = await confirmHistoricalMode(); if (!mode) { feedback = `已取消${proceedLabel}。`; render(foundationState); return; } void run(proceedLabel, () => begin === runtime.startHistoricalRebuild ? begin.call(runtime, mode) : begin.call(runtime), { resultCopy: automaticResult(proceedLabel) }); }); actions.append(proceed); }
    const reset = element('button', 'secondary-action', pausedRebuildTask ? '继续完全重构' : '完全重构'); reset.type = 'button'; reset.disabled = busy || typeof memoryManagement?.fullRebuild !== 'function'; reset.addEventListener('click', async () => { const mode = pausedRebuildTask ? {} : await confirmHistoricalMode({ fullRebuild: true }); if (!mode) { feedback = '已取消完全重构。'; render(foundationState); return; } const resetDraft = prequelDraft; void run(pausedRebuildTask ? '继续完全重构' : '完全重构', () => memoryManagement.fullRebuild(state.chatId, mode), { after: () => { if (prequelDraft === resetDraft) { prequelDraft = null; prequelFeedback = ''; } }, resultCopy: automaticResult('完全重构') }); }); actions.append(reset);
    const cseRunning = state.cseRebuildStatus === 'running' && state.activeAutoMemory?.mode === 'cseRebuild';
    const cseAction = element('button', 'secondary-action', cseRunning ? '暂停人物状态重构' : cseResume ? '继续人物状态重构' : '人物状态重构'); cseAction.type = 'button';
    cseAction.disabled = Boolean(taskState?.rebuildAnchorError) || (cseRunning ? typeof runtime.pauseCseRebuild !== 'function' || deleting : busy || typeof runtime.rebuildCse !== 'function' || (state.rememberedCount ?? 0) < 1);
    cseAction.addEventListener('click', async () => {
      if (cseRunning) { void run('暂停人物状态重构', () => runtime.pauseCseRebuild(), { resultCopy: cseRebuildResult('人物状态重构') }); return; }
      if (cseResume) { void run('继续人物状态重构', () => runtime.resumeCseRebuild(state.chatId), { resultCopy: cseRebuildResult('人物状态重构') }); return; }
      if (!await Promise.resolve(confirmImpl({ title: '重构当前聊天人物状态', body: '保留摘要，调用 API 重建其对应的双丝网状态；双丝网人工纠正会被覆盖。未摘要楼不处理。', confirmText: '人物状态重构', cancelText: '取消' }))) { feedback = '已取消人物状态重构。'; render(foundationState); return; }
      void run('人物状态重构', () => runtime.rebuildCse(state.chatId), { resultCopy: cseRebuildResult('人物状态重构') });
    });
    actions.append(cseAction);
    const progress = element('div', 'qqj-management-progress');
    if (state.cseRebuildStatus !== 'idle') progress.append(element('span', 'settings-hint', `人物状态${state.cseRebuildStatus === 'completed' ? '已完成' : state.cseRebuildStatus === 'failed' ? '失败' : state.cseRebuildStatus === 'paused' ? '已暂停' : '重构中'} · ${state.cseRebuildCompletedCount ?? 0}/${state.cseRebuildTotalCount ?? 0}`));
    const pendingCopy = [state.unprocessedCount > 0 ? `摘要待补 ${state.unprocessedCount} 楼` : '', state.csePendingCount > 0 ? `CSE 待分析 ${state.csePendingCount} 楼` : ''].filter(Boolean).join(' · ');
    const nextStepCopy = () => deletePending ? '上次删除尚未完成，请先继续删除当前聊天记忆。'
      : pluginActivity.busy ? ''
      : busy ? recallState?.activeRecall ? '本轮召回仍在准备或选材，请等待完成后再操作。'
        : state.mainGenerationActive ? '主生成任务仍在进行，结束后可继续操作。' : ''
        : ['needsReview', 'error'].includes(effectiveStatus(state)) || sessionErrorCopy() ? ''
          : uninitializedCopy(state) || (!state.chatId ? '当前记忆状态尚未载入，请点击“刷新状态”。'
            : hasRebuildTask ? ''
            : cseResume ? '完成后如仍有缺失，可继续补齐。'
            : !rebuildActionable ? ''
              : '可用“补齐缺失”保留已有结果；“完全重构”会替换全部摘要与人物状态。');
    const progressCopy = element('span', 'settings-hint');
    refreshManagementProgress = () => { progressCopy.textContent = [pendingCopy, nextStepCopy()].filter(Boolean).join('。'); progressCopy.hidden = !progressCopy.textContent; };
    refreshManagementProgress(); progress.append(progressCopy);
    const deleteActions = element('div', 'qqj-management-delete');
    if (memoryManagement) {
      const sessionState = readDiagnosticState(sessionStateProvider);
      const hasCurrentIdentity = Boolean(state.chatId || (sessionState?.status === 'ready' && sessionState.identity?.chatId));
      const remove = element('button', 'primary-action', deleting ? '删除中…' : deletePending ? '继续删除当前聊天记忆' : '删除当前聊天记忆');
      remove.type = 'button'; remove.disabled = deleting || (!deletePending && (managementState?.workBusy === true || !hasCurrentIdentity));
      remove.addEventListener('click', async () => {
        if (!await Promise.resolve(confirmImpl({ title: '删除当前聊天记忆', body: '删除本聊天的摘要、双丝网、人物资料、时间事项、召回及历史版本，下次需重新建档。正文、手动前情和全局设置保留；前情可另行清空。', note: '后台记录移入回收站，并非永久擦除。', confirmText: deletePending ? '继续删除' : '删除记忆', cancelText: '取消' }))) { feedback = '已取消删除当前聊天记忆。'; render(foundationState); return; }
        void run(deletePending ? '继续删除当前聊天记忆' : '删除当前聊天记忆', () => memoryManagement.deleteCurrent(), { after: () => { managementState = memoryManagement.getState(); feedback = '当前聊天记忆已删除；聊天正文、手动前情与全局设置均已保留。手动前情可在“前情”中清空。'; return true; }, failed: () => { managementState = memoryManagement.getState(); return true; } });
      });
      deleteActions.append(remove);
      if (typeof memoryManagement.migrateCurrent === 'function') {
        const migration = element('button', 'secondary-action', managementState?.migrationState?.status === 'migrating' ? '搬家中…' : '搬家');
        migration.type = 'button'; migration.disabled = busy || managementState?.migrationState?.status === 'migrating';
        migration.addEventListener('click', () => { void run('正在搬家', () => memoryManagement.migrateCurrent(), {
          resultCopy: (_state, _beforeState, result) => result?.status === 'completed'
            ? result.opened ? '搬家完成，新聊天已打开；原聊天保持不变。' : '搬家完成，新聊天已保存；可从当前角色的聊天列表打开。'
            : '搬家没有完成。',
        }); });
        deleteActions.append(migration);
      }
    }
    if (deletePending && managementState.error) pageNode.append(element('p', 'v3-foundation-feedback error', `上次删除未完成：${managementState.error} 已保留原聊天身份，可继续删除剩余记录。`));
    else if (managementState?.status === 'completed') pageNode.append(element('p', 'v3-foundation-feedback', '当前聊天记忆已清空；聊天正文、手动前情和全局设置仍保留。手动前情可在“前情”中清空。'));
    const previousCseError = (['paused', 'failed'].includes(state.cseRebuildStatus)
      ? errorMessage(state.cseRebuildError) || errorMessage(state.lastCseError)
      : '').replace(/[。；\s]+$/u, '');
    if (previousCseError) progress.append(element('span', 'settings-hint error', `上次人物状态分析失败：${previousCseError}；可继续人物状态重构。`));
    managementFeedbackNode = element('p');
    updateManagementFeedback(state);
    const statusRow = element('div', 'qqj-management-status-row');
    statusRow.append(managementFeedbackNode, ...renderManagementVectorIndex(state));
    pageNode.append(actions, progress, statusRow);
    const prequel = renderPrequelDetails(); if (prequel) pageNode.append(prequel);
    pageNode.append(renderRecallDetails(recallState, foundationState, receiptFeedback), renderDiagnostics(state));
    if (memoryManagement) pageNode.append(deleteActions);
    return pageNode;
  }

  const historyStatusKey = value => {
    const healthText = healthCopy(value), healthTone = healthClass(value);
    const feedbackText = pageFeedbackCopy(value);
    const feedbackTone = `v3-foundation-feedback${feedbackText.includes('失败') || (!feedback && errorCopy(value)) ? ' error' : ''}`;
    return [healthText, healthTone, feedbackText, feedbackTone].join('\u0000');
  };

  const peopleView = createFoundationPeopleView({
    editors, peopleRuntime, getContainer: () => container, redrawPage, historyStatusKey,
    controls: { element, setDetailsState, searchControl, pageStatus, openDetails, replayErrorCopy },
    actions: {
      cseActionFor, operationMenus,
      changeSelection: (ids, wasSelected) => run(wasSelected ? '移出重要人物' : '加入重要人物', () => peopleRuntime.setSelectedEntityIds(ids)),
      showOrder: (people, chatId) => {
        if (customImpl && peopleRuntime?.setPersonOrderEntityIds) void openPeopleOrderDialog({ customImpl, runtime: peopleRuntime, people, documentRef, chatId });
      },
    },
  });

  function renderAdopted(state) {
    if (!container) return;
    if (page === 'people' && peopleView.updateHistory(state)) return;
    peopleView.beforeRender(page);
    vectorIndexLink = null; vectorIndexReadErrorNode = null;
    if (!recentItemsOpen && !recentItemDraft) recentItemsUi = null;
    forgetMemoryRows(); renderedMemoryInputs = null; memoryWorkControls = [];
    operationMenus.reset();
    recallState = recallRuntime?.getState?.() ?? recallState; peopleState = peopleRuntime?.getState?.() ?? peopleState; managementState = memoryManagement?.getState?.() ?? managementState; healthNode = null; pageFeedbackNode = null; managementFeedbackNode = null;
    container.replaceChildren(page === 'memories' ? renderMemories(state) : page === 'people' ? peopleView.render(state, peopleState) : renderManagement(state));
    if (page === 'memories') { renderedMemoryInputs = captureMemoryInputs(state); updateMemoryFloorStatuses(state); }
    peopleView.restoreScroll(state);
  }
  const syncingDisplayState = state => syncingChatId && syncingChatId === state?.chatId
    ? { ...state, memorySnapshotStatus: 'syncing', memorySyncStatus: 'syncing', memoryWorkBusy: true }
    : state;
  const applySyncingPresentation = () => {
    if (page === 'memories') {
      const state = syncingDisplayState(foundationState);
      updateHealth(state); updatePageFeedback(state); updateMemoryControls(state); updateMemoryFloorStatuses(state);
      for (const draft of drafts.values()) for (const control of draft.controls ?? []) control.disabled = draft.saving === true || workBusy(state);
      return;
    }
    const safeButtons = new Set(['取消', '分析记录', '返回当前状态', '复制安全诊断', '复制完整诊断', '复制状态诊断', '复制发送计时', '复制加载与存储计时', '复制调用示例', '复制召回记录']);
    const visit = node => {
      for (const child of Array.from(node?.children ?? [])) {
        const tag = String(child?.tagName ?? child?.tag ?? '').toLowerCase();
        const classes = String(child.className ?? '').split(/\s+/);
        const diagnosticFallback = tag === 'textarea' && child.readOnly === true && classes.includes('v3-diagnostic-fallback');
        const prequelControl = tag === 'textarea' && classes.includes('qqj-prequel-editor');
        if ((['input', 'select', 'textarea'].includes(tag) && !diagnosticFallback && !prequelControl) || (tag === 'button' && !safeButtons.has(child.textContent) && child.textContent !== '保存前情')) child.disabled = true;
        visit(child);
      }
    };
    visit(container);
    updateHealth(syncingDisplayState(foundationState));
  };
  function render(state = runtime.getState()) {
    const adopted = adoptFoundationState(state).state;
    renderAdopted(syncingDisplayState(adopted));
    if (syncingChatId && syncingChatId === adopted?.chatId) applySyncingPresentation();
  }
  function receiveFoundation(snapshot) {
    const vectorSourceChanged = snapshot?.chatId !== foundationState?.chatId || snapshot?.narrativeGeneration !== foundationState?.narrativeGeneration
      || snapshot?.rootRevision !== foundationState?.rootRevision;
    if (vectorSourceChanged) { vectorStatusReadSerial++; vectorIndexResult = null; }
    if (snapshot?.chatId !== (foundationState?.chatId ?? null)) {
      epoch += 1;
      recentItemsOpen = false; recentItemsDialogSuspended = false; closeOwnedDialog();
    }
    if (snapshot?.memorySnapshotStatus === 'syncing' && snapshot?.chatId && snapshot.chatId === foundationState?.chatId) {
      syncingChatId = snapshot.chatId;
      applySyncingPresentation();
      updateRecentItems(); if (recentItemsOpen && page === 'memories') void timeRuntime?.refreshStatus?.();
      return;
    }
    const finishedSyncing = Boolean(syncingChatId && syncingChatId === (snapshot?.chatId ?? null));
    syncingChatId = null;
    const { state, mustReplace } = adoptFoundationState(snapshot);
    for (const draft of drafts.values()) for (const control of draft.controls ?? []) control.disabled = draft.saving === true || workBusy(state);
    if (page === 'memories' && recentItemDraft && !mustReplace) {
      const sameInputs = !finishedSyncing && sameMemoryInputs(renderedMemoryInputs, state);
      if (!sameInputs) renderedMemoryInputs = captureMemoryInputs(state);
      updateHealth(state); updatePageFeedback(state); updateMemoryControls(state); updateMemoryFloorStatuses(state);
      if (!sameInputs) { updateRecentItems(); if (recentItemsOpen) void timeRuntime?.refreshStatus?.(); }
      return;
    }
    if (page === 'people' && peopleView.mode === 'current' && cseDrafts.size && !mustReplace) {
      for (const draft of cseDrafts.values()) for (const control of draft.controls ?? []) control.disabled = draft.saving === true || workBusy(state);
      updateHealth(state); updatePageFeedback(state); return;
    }
    if (page === 'memories' && !mustReplace && !finishedSyncing && sameMemoryInputs(renderedMemoryInputs, state)) {
      updateHealth(state); updatePageFeedback(state); updateMemoryControls(syncingDisplayState(state)); updateMemoryFloorStatuses(state); return;
    }
    renderAdopted(state);
    readVectorIndexForReadyState(state, { refresh: vectorSourceChanged });
  }
  function subscribe() {
    if (!active || !container || unsubscribe) return;
    const releases = [];
    if (typeof rewriteActivity?.subscribeActivity === 'function') {
      const release = rewriteActivity.subscribeActivity(() => {
        if (!active || !container || foundationState?.memorySyncStatus !== 'needsReview'
          || !['memories', 'management'].includes(page)) return;
        updatePageFeedback(foundationState);
        updateManagementFeedback(foundationState);
      });
      if (typeof release === 'function') releases.push(release);
    }
    if (typeof runtime.subscribe === 'function') { const release = runtime.subscribe(snapshot => { if (refreshFeedback !== null && refreshRequestEpoch === null) { if (feedback !== refreshFeedback) refreshFeedback = null; else { feedback = refreshResult(snapshot); refreshFeedback = refreshSyncing(snapshot) || pluginActivity.busy ? feedback : null; } } if (snapshot?.status === 'ready' && feedback === statusCopy('stale')) feedback = '记忆状态已刷新。'; if (feedback === '正在读取当前聊天…' && snapshot?.memorySnapshotStatus !== 'syncing' && snapshot?.memorySyncStatus !== 'syncing') feedback = snapshot?.status === 'ready' ? '记忆状态已刷新。' : ''; if (active && container) receiveFoundation(snapshot); }); if (typeof release === 'function') releases.push(release); }
    if (typeof recallRuntime?.subscribe === 'function') { const release = recallRuntime.subscribe(snapshot => { recallState = snapshot; if (active && container && page === 'management') render(foundationState); }); if (typeof release === 'function') releases.push(release); }
    if (typeof peopleRuntime?.subscribe === 'function') { const release = peopleRuntime.subscribe(snapshot => { peopleState = snapshot; if (active && container && page === 'people') render(foundationState); }); if (typeof release === 'function') releases.push(release); }
    if (typeof timeRuntime?.subscribe === 'function') { const release = timeRuntime.subscribe(snapshot => { if (active && container) { updateHealth(foundationState, snapshot); updateRecentItems(snapshot); } }); if (typeof release === 'function') releases.push(release); }
    if (typeof memoryManagement?.subscribe === 'function') { const release = memoryManagement.subscribe(snapshot => { managementState = snapshot; if (active && container && page === 'management') render(foundationState); }); if (typeof release === 'function') releases.push(release); }
    if (typeof vectorRuntime?.subscribe === 'function') {
      const initialVector = vectorRuntime.getState?.();
      let manualBuild = initialVector?.status === 'building' && initialVector.background !== true;
      const release = vectorRuntime.subscribe(snapshot => {
        vectorBuildState = snapshot; updateManagementVectorIndex(foundationState);
        if (snapshot?.status === 'building' && snapshot.background !== true) { manualBuild = true; return; }
        if (snapshot?.cancelled && !snapshot.userCancelled) {
          manualBuild = false;
          vectorStatusReadSerial++; vectorIndexResult = null; updateManagementVectorIndex(foundationState);
          if (vectorReadArmed && page === 'management') void readVectorIndexForReadyState(foundationState, { refresh: true });
          return;
        }
        if (!manualBuild || snapshot?.buildDiagnostic?.status === 'building') return;
        manualBuild = false;
        if (['ready', 'error', 'idle'].includes(snapshot?.status) && vectorReadArmed && page === 'management') void readVectorIndexForReadyState(foundationState, { refresh: true });
      });
      if (typeof release === 'function') releases.push(release);
    }
    unsubscribe = () => { for (const release of releases) { try { release(); } catch { /* listener cleanup isolation */ } } };
  }
  function stopSubscription() { const release = unsubscribe; unsubscribe = null; try { release?.(); } catch { /* runtime listener cleanup is isolated from view lifecycle */ } }
  function mount(target, { page: initialPage = page } = {}) {
    closeOwnedDialog();
    if (!['memories', 'people', 'management'].includes(initialPage)) throw new TypeError('V3 view page 无效');
    page = initialPage; stopSubscription(); operationMenus.deactivate(); peopleView.forgetHistory(); container = target; active = true;
    recallState = recallRuntime?.getState?.() ?? null; render(runtime.getState()); operationMenus.activate(); subscribe();
  }
  async function activate() {
    if (!container) throw new Error('V3 foundation view 尚未挂载');
    active = true; operationMenus.activate(); subscribe(); const mine = ++epoch; vectorReadArmed = page === 'management';
    if (vectorReadArmed) { vectorReadStarted = false; vectorReadPromise = Promise.resolve(); vectorIndexResult = null; updateManagementVectorIndex(foundationState); }
    if (memoryManagement?.getState?.()?.rebuildState?.rebuildAnchorError) {
      feedback = '';
      const visible = runtime.getState();
      render(visible);
      return visible;
    }
    feedback = page === 'people' ? '' : '正在读取最新状态…'; feedbackFailure = null; receiptFeedback = ''; updateHealth(runtime.getState());
    const sessionState = readDiagnosticState(sessionStateProvider);
    if (sessionState?.status === 'idle' && typeof prepareSession === 'function') {
      let prepared;
      try { prepared = await prepareSession(); }
      catch (error) {
        if (!active || mine !== epoch) return { status: 'stale' };
        feedback = `聊天身份准备失败：${publicErrorMessage(error, { fallback: '当前聊天身份准备失败，请稍后重试。' })}`; feedbackFailure = { copy: feedback, error, receipt: '' };
        const result = runtime.getState(); render(result); return { status: 'error', error };
      }
      if (!active || mine !== epoch) return { status: 'stale' };
      if (prepared?.status === 'idle') {
        feedback = '';
        const result = runtime.getState(); render(result); return { status: 'uninitialized' };
      }
      if (prepared?.status && prepared.status !== 'ready') return prepared;
    }
    if (sessionState?.status === 'error' && prepareSession) {
      feedback = '';
      render(runtime.getState());
      return sessionState;
    }
    if (readDiagnosticState(sessionStateProvider)?.status === 'preparing') {
      feedback = page === 'people' ? '' : '正在读取当前聊天…';
      render(runtime.getState());
      const [receiptOutcome] = await Promise.allSettled([recallRuntime?.restorePersistedReceipt?.()]);
      if (!active || mine !== epoch) return { status: 'stale' };
      if (receiptOutcome.status === 'rejected') receiptFeedback = `历史召回回执恢复失败：${publicErrorMessage(receiptOutcome.reason, { fallback: '回执读取失败。' })}；不影响记忆读取。`;
      render(runtime.getState());
      return { status: 'preparing' };
    }
    const prepare = page === 'management' || typeof runtime.prepareCurrent !== 'function'
      ? runtime.refreshStatus({ preferCached: page !== 'management' })
      : runtime.prepareCurrent({ preferCached: true });
    const [foundationOutcome, receiptOutcome] = await Promise.allSettled([prepare, recallRuntime?.restorePersistedReceipt?.()]);
    if (!active || mine !== epoch) return { status: 'stale' };
    const peopleOutcome = page === 'people' && peopleRuntime?.refresh
      ? await Promise.resolve(peopleRuntime.refresh({ refreshMemory: false })).then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }))
      : { status: 'fulfilled', value: null };
    if (!active || mine !== epoch) return { status: 'stale' };
    if (receiptOutcome.status === 'rejected') receiptFeedback = `历史召回回执恢复失败：${publicErrorMessage(receiptOutcome.reason, { fallback: '回执读取失败。' })}；不影响记忆读取。`;
    const peopleFeedback = peopleOutcome.status === 'rejected' ? `重要人物选择读取失败：${publicErrorMessage(peopleOutcome.reason, { fallback: '人物选择暂时无法读取。' })}；人物状态仍可查看。` : '';
    if (foundationOutcome.status === 'rejected') { feedback = `记忆读取失败：${publicErrorMessage(foundationOutcome.reason, { fallback: '后端数据暂时无法读取。' })}`; feedbackFailure = { copy: feedback, error: foundationOutcome.reason, receipt: '' }; const result = runtime.getState(); render(result); return { status: 'error', error: foundationOutcome.reason }; }
    const result = runtime.getState(); feedback = peopleFeedback || (result?.status === 'ready' ? '记忆状态已刷新。' : statusCopy(result?.status));
    if (peopleFeedback) feedbackFailure = { copy: feedback, error: peopleOutcome.reason, receipt: '人物选择未更新，人物状态仍可查看。' };
    receiveFoundation(result); await readVectorIndexForReadyState(foundationState); return result;
  }
  function deactivate() { refreshManagementProgress = null; active = false; recentItemsOpen = false; recentItemsDialogSuspended = false; closeOwnedDialog(); vectorReadArmed = false; epoch += 1; operationMenus.deactivate(); stopSubscription(); forgetMemoryRows(); renderedMemoryInputs = null; healthNode = null; pageFeedbackNode = null; managementFeedbackNode = null; recentItemsUi = null; }
  function setPage(next) { if (!['memories', 'people', 'management'].includes(next)) throw new TypeError('V3 view page 无效'); if (page === next) return; const previousPage = page; page = next; if (previousPage === 'memories') { recentItemsOpen = false; recentItemsDialogSuspended = false; epoch += 1; closeOwnedDialog(); } if (page !== 'people' || peopleView.mode !== 'history') peopleView.forgetHistory(); if (active && container) render(foundationState); }
  return Object.freeze({ setActivity(value) {
    const becameIdle = pluginActivity.busy === true && value.busy === false;
    pluginActivity = value;
    if (becameIdle && sessionErrorCopy()) {
      feedback = '';
      if (active && container) render(runtime.getState());
      return;
    }
    if (refreshFeedback !== null && refreshRequestEpoch === null && feedback === refreshFeedback) { feedback = refreshResult(foundationState); refreshFeedback = pluginActivity.busy || refreshSyncing(foundationState) ? feedback : null; }
    if (active && container) {
      if (becameIdle && page === 'management' && (foundationState.mainGenerationActive === true || managementState?.workBusy === true)) { render(runtime.getState()); return; }
      updateHealth(foundationState); updatePageFeedback(foundationState); updateManagementFeedback(foundationState);
      if (page === 'management') refreshManagementProgress?.();
    }
  }, mount, activate, deactivate, render, setPage, getPage: () => page });
}
