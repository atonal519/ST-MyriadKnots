import { safeErrorCode } from './preparation-diagnostic.js';

const errorNames = new Set(['Error', 'EvalError', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'AggregateError',
  'AbortError', 'DOMException', 'TimeoutError', 'DataCloneError', 'QuotaExceededError', 'InvalidStateError',
  'NotFoundError', 'SecurityError', 'NetworkError', 'ConstraintError', 'UsageGraphError', 'ChatSessionError']);
const internalMessages = new Set(['V3_INPUT_SNAPSHOT_BOUNDARY_INVALID', 'V3_RECALL_CSE_RECORD_UNAVAILABLE',
  'V3_RECALL_CURRENT_STATE_UNAVAILABLE', 'V3_RUNTIME_TIME_INVALID']);
const backendCodes = new Set(['validation', 'VALIDATION_ERROR', 'not_found', 'conflict', 'revision_conflict', 'storage_error']);
const steps = new Set([
  'checkingIndexes', 'prepareSession', 'capture', 'scan', 'readRoot', 'readReachable', 'restoreProjection', 'recoverCommit',
  'matchFloors', 'repairAnchor', 'snapshot', 'plan', 'recoverRun', 'buildFloors', 'projectPrefix', 'buildIndexes',
  'persistRun', 'validate', 'seal', 'verifyInput', 'validateGraph', 'commitRoot', 'resolveConflict', 'verifyCommit',
  'completeRun', 'recoverTarget', 'recoverExcluded', 'schedule', 'sync', 'refresh', 'cse', 'anchors', 'coverage', 'cseSync',
]);

export function diagnosticCode(value) {
  if (backendCodes.has(value)) return value;
  if (typeof value === 'string' && /^(?:VECTOR|ROOT)_[A-Z0-9_]{1,80}$/u.test(value)) return value;
  return safeErrorCode(value);
}

// 只保留本次异常的有限字段。导出时对运行时快照和外部注入的状态使用同一筛选。
export function errorFields(error, step = error?.step) {
  const result = {};
  if (steps.has(step)) result.step = step;
  if (typeof error?.sourceStage === 'string' && ['input', 'source', 'selecting', 'commit', 'receipt', 'recall-selector', 'selector-parse'].includes(error.sourceStage)) {
    result.sourceStage = error.sourceStage;
  }
  if (errorNames.has(error?.name)) result.name = error.name;
  else if (errorNames.has(error?.code)) result.name = error.code;
  const code = diagnosticCode(error?.code);
  if (code != null) result.code = code;
  else if (error?.name === 'TypeError' && internalMessages.has(error.message)) result.code = error.message;
  const causeCode = diagnosticCode(error?.cause?.code ?? error?.causeCode);
  if (causeCode != null && causeCode !== result.code) result.causeCode = causeCode;
  const httpStatus = [error?.httpStatus, error?.status, error?.cause?.httpStatus, error?.cause?.status]
    .find(value => Number.isSafeInteger(value) && value >= 100 && value <= 599);
  if (httpStatus !== undefined) result.httpStatus = httpStatus;
  return Object.freeze(result);
}
