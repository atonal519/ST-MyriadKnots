const CHINESE_TEXT = /[\u3400-\u9fff]/u;

const CODE_COPY = Object.freeze({
  QQJ_TIME_CALENDAR_CHANGED: '历法已变化，未采用旧月表的推演结果。请按当前历法重新补查。',
  QQJ_DISABLED: '千千结当前已关闭。',
  QQJ_CONFIG: 'API 配置不完整，请检查 URL、Key 和模型。',
  QQJ_PRESET_INVALID: '所选 API 预设已失效。',
  QQJ_TIMEOUT: 'API 请求超时，请检查网络或调高超时时间。',
  QQJ_AUTH: 'API 认证失败，请检查 Key 和模型权限。',
  QQJ_NOT_FOUND: 'API 404，请检查地址和模型名。',
  QQJ_RATE_LIMIT: 'API 请求过于频繁，请稍后再试。',
  QQJ_SERVER: 'API 服务暂时异常，请稍后再试。',
  QQJ_UPSTREAM: 'API 请求失败，上游返回了错误。',
  QQJ_NETWORK: '无法连接 API，请检查地址和网络。',
  QQJ_REQUEST_FORMAT: 'API 请求参数或响应格式与当前网关不兼容。',
  QQJ_HTTP_RESPONSE_JSON: 'API 响应不是合法 JSON。',
  QQJ_STREAM_EVENT_JSON: '流式响应事件不是合法 JSON。',
  QQJ_COMPLETION_JSON: '模型输出中没有完整的 JSON 结果。',
  QQJ_OUTPUT_TRUNCATED: '模型输出疑似被截断。',
  QQJ_TRANSPORT_BUDGET: '本次任务的网络尝试次数已用完，请稍后重试。',
  BACKEND_TIMEOUT: '记忆存储请求超时，请稍后重试。',
  BACKEND_NETWORK: '记忆存储连接失败，请稍后重试。',
  QQJ_EMPTY: '模型没有返回可用结果，请重试。',
  V3_RECALL_MEMORY_PREPARATION_TIMEOUT: '当前聊天记忆准备超时。',
  V3_RECALL_SOURCE_UNAVAILABLE: '当前聊天记忆暂时无法读取。',
  V3_MEMORY_FOUNDATION_NOT_READY: '后端数据尚未就绪，请稍后重试。',
  V3_MEMORY_LOAD_FAILED: '记忆数据读取失败，请稍后重试。',
  V3_MEMORY_PERSIST_FAILED: '记忆保存失败，请稍后重试。',
  V3_MEMORY_PREFIX_CHANGED: '资料依据已变化，本次操作未完成，请刷新状态后重试。',
  V3_MEMORY_COMMIT_FAILED: '记忆保存失败，请稍后重试。',
  V3_MEMORY_SUMMARY_TOO_LONG: '摘要超过 4000 字，请缩短后保存。',
  V3_MEMORY_EXACT_ANCHORS_LIMIT: '每楼关键原文最多保存 60 条，请删除多余条目后再保存。',
  V3_MEMORY_EXACT_ANCHOR_INVALID: '关键原文需要填写载体名称和完整内容；请检查后再保存。',
  V3_MEMORY_EXACT_ANCHOR_STALE: '关键原文条目已变化，请刷新后重新编辑。',
  V3_MEMORY_EXACT_ANCHOR_CARRIER_LIMIT: '载体名称超过 500 字，请缩短后保存。',
  V3_MEMORY_EXACT_ANCHOR_TEXT_LIMIT: '关键原文内容超过 2000 字，请缩短后保存。',
  V3_MEMORY_EXACT_ANCHOR_KNOWLEDGE_INVALID: '原文所选知情人物已不存在或已变化，请刷新后重新选择。',
  V3_MEMORY_EXACT_ANCHOR_KNOWLEDGE_LIMIT: '每条关键原文最多选择 80 位知情人物。',
  V3_MEMORY_REVISION_NOTE_TOO_LONG: '修订说明超过 1000 字，请缩短后保存。',
  V3_RECALL_FAILED: '记忆召回失败，请稍后重试。',
  V3_CSE_FAILED: '人物状态分析失败，请稍后重试。',
  V3_EXTRACTOR_SUMMARY_INVALID: '模型没有返回可用摘要，请重新提取本楼。',
  V3_EXTRACTOR_MULTIPLE_RESULTS: '模型返回了多份不同摘要，无法确认；请重新提取本楼。',
  V3_EXTRACTOR_LOCAL_SCOPE_INVALID: '当前楼与提取目标不一致，请刷新后重新提取本楼。',
  V3_EXTRACTOR_LOCAL_CATALOG_INVALID: '人物资料与当前记忆不一致，请刷新后重新提取本楼。',
  V3_EXTRACTOR_ENTITY_KEY_INVALID: '返回的人物身份无法确认，请重新提取本楼。',
  V3_EXTRACTOR_ENTITY_TYPE_CONFLICT: '返回的人物类型与现有身份不一致，请重新提取本楼。',
  V3_EXTRACTOR_ENTITY_AMBIGUOUS: '人物称谓对应多人，无法确认；请重新提取本楼。',
  V3_EXTRACTOR_USER_ROLE_CONFLICT: '返回的人物身份与用户身份冲突，请检查称谓后重试。',
});

const clean = value => String(value ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 500);

export function publicErrorMessage(error, { fallback = '' } = {}) {
  if (error === null || error === undefined || error === '') return clean(fallback);
  const message = clean(typeof error === 'string' ? error : error?.message);
  const code = clean(typeof error === 'object' ? error?.code : '');
  if (code === 'QQJ_HOST_TIMEOUT') {
    const step = { identityBeforeSave: '读取聊天存档', chatList: '读取聊天列表', identitySave: '保存聊天身份',
      identityVerify: '读回聊天身份', metadataSave: '保存聊天归属' }[error.hostStep];
    return `${step || '准备聊天身份'}超时。请在记忆管理中点击“刷新状态”，重新核对当前存档。`;
  }
  if (code === 'V3_COMMIT_INDEX_TIMEOUT') return message || '核对楼层索引超时，请稍后重试。';
  if (code.startsWith('V3_MEMORY_EXACT_ANCHOR_') && CODE_COPY[code] && CHINESE_TEXT.test(message)) return message;
  // Older browser failure hints have the backend client's operation text but no
  // transport code. Recognize that producer's formats, without trimming user input.
  if (code === 'BACKEND_NETWORK' || /^(?:读取|保存|删除)记忆失败，无法连接记忆存储(?:服务)?/u.test(message)) return CODE_COPY.BACKEND_NETWORK;
  if (code === 'BACKEND_TIMEOUT' || /^(?:读取|保存|删除)记忆超时/u.test(message)) return CODE_COPY.BACKEND_TIMEOUT;
  if (code === 'BACKEND_HTTP') {
    const status = Number(error?.httpStatus ?? error?.status);
    return status === 409 ? '记忆记录已更新，请刷新后重试。'
      : Number.isSafeInteger(status) && status >= 400 && status <= 599 ? `记忆存储请求失败（HTTP ${status}）。` : '记忆存储请求失败，请稍后重试。';
  }
  if (CODE_COPY[code]) return CODE_COPY[code];

  const name = clean(typeof error === 'object' ? error?.name : '');
  if (name === 'AbortError' || /(?:operation was aborted|request (?:was )?aborted|aborterror)/iu.test(message)) return '操作已取消。';
  if (name === 'TimeoutError' || /(?:timed?\s*out|timeout)/iu.test(message)) return '请求超时，请稍后重试。';

  const status = Number(typeof error === 'object' ? (error?.httpStatus ?? error?.status) : 0);
  if (status === 401) return '认证失败，请检查账号凭据或 API Key。';
  if (status === 403) return '当前账号没有执行此操作的权限。';
  if (status === 404) return '请求的资源不存在，请检查配置。';
  if (status === 408 || status === 504) return '请求超时，请稍后重试。';
  if (status === 409) return '数据发生冲突，请刷新后重试。';
  if (status === 429) return '请求过于频繁，请稍后再试。';
  if (status >= 500) return '服务暂时异常，请稍后再试。';

  if (/^(?:load failed|failed to fetch)$/iu.test(message) || /(?:networkerror|network request failed|fetch failed|internet disconnected|connection (?:refused|reset))/iu.test(message)) {
    return '网络连接失败，请检查网络或 API 地址。';
  }
  if (/(?:unauthori[sz]ed|authentication failed|invalid api key|incorrect api key|forbidden|permission denied|access denied)/iu.test(message)) {
    return '认证或权限检查失败，请检查账号凭据和 API Key。';
  }
  if (/(?:rate.?limit|too many requests)/iu.test(message)) return '请求过于频繁，请稍后再试。';
  if ((name === 'SyntaxError' && /json/iu.test(message)) || /(?:unexpected end of json input|unexpected token.+(?:in json at position|is not valid json)|json(?:\.|\s+)parse(?:\s+error)?)/iu.test(message)) {
    return '返回数据不是合法 JSON，请稍后重试。';
  }

  if (message && CHINESE_TEXT.test(message)) return message;
  return clean(fallback);
}

// Compare original details, never two generalized UI sentences. Missing names or
// codes are common in older state projections; operation identity still has to match.
export function sameErrorDetails(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  const a = typeof left === 'string' ? { message: left } : left;
  const b = typeof right === 'string' ? { message: right } : right;
  if (!a.message || a.message !== b.message || a.code && b.code && a.code !== b.code) return false;
  if (a.runId && a.runId === b.runId && a.floorId && a.floorId === b.floorId) {
    return !a.lastFailedAt || !b.lastFailedAt || a.lastFailedAt === b.lastFailedAt;
  }
  return ['runId', 'floorId', 'lastFailedAt'].every(key => a[key] === b[key]);
}
