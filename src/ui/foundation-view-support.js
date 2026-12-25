import { publicErrorMessage } from '../public-error.js';

function text(value, fallback = '—') { return value === null || value === undefined || value === '' ? fallback : String(value); }

const cseReadingPairs = new Map([['（', '）'], ['(', ')'], ['［', '］'], ['[', ']'], ['【', '】'], ['〔', '〕'], ['｛', '｝'], ['{', '}'], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['《', '》'], ['〈', '〉']]);

const cseReadingClosers = new Set(cseReadingPairs.values());

function cseReadingText(value) {
  const source = String(value ?? '');
  if (!/[。？！]/u.test(source)) return source;
  const stack = [];
  const output = [];
  let pendingBreak = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const previous = source[index - 1] ?? '';
    const next = source[index + 1] ?? '';
    if (pendingBreak) {
      if (character === '\n' || character === '\r') pendingBreak = false;
      else if (/\s/u.test(character) || cseReadingClosers.has(character) || /[。？！,，、]/u.test(character)) {
        // Keep original spacing, closing punctuation, and existing punctuation runs with this sentence.
      } else if (stack.length) pendingBreak = false;
      else {
        output.push('\n');
        pendingBreak = false;
      }
    }
    output.push(character);
    if ((character === '"' || character === "'") && !(character === "'" && /[\p{L}\p{N}]/u.test(previous) && /[\p{L}\p{N}]/u.test(next))) {
      if (stack.at(-1) === character) stack.pop();
      else stack.push(character);
    } else if (cseReadingPairs.has(character)) stack.push(cseReadingPairs.get(character));
    else if (cseReadingClosers.has(character) && stack.at(-1) === character) stack.pop();
    if (!stack.length && /[。？！]/u.test(character)) pendingBreak = true;
  }
  return output.join('');
}

function statusCopy(value) {
  return ({
    pendingRebuild: '等待开始', rebuilding: '正在重建', paused: '已暂停', caughtUp: '已追平', waitingRealtime: '等待新楼', notReady: '覆盖待确认',
    uninitialized: '尚未开始记录', ready: '可用', running: '正在处理', empty: '完成 · 无需注入',
    skipped: '本轮已跳过', idle: '尚无生成记录', conflict: '并发冲突，未覆盖新数据', error: '处理失败，可重试',
    disabled: '插件已关闭', stale: '状态待刷新', needsReview: '需要核对当前聊天记忆', unprocessed: '未处理',
    failed: '失败可重试', partial: '部分完成，可继续补齐', pending: '待分析', noChange: '沿用前态', notApplicable: '尚无摘要', excluded: '不计入记忆', archived: '来源归档',
  })[value] ?? text(value, '尚未初始化');
}

const validMessageIndex = value => Number.isSafeInteger(value) && value >= 0;

const messageIndexFor = (state, reference = {}) => {
  if (validMessageIndex(reference.messageIndex)) return reference.messageIndex;
  const floors = state?.floors ?? [];
  const floorId = reference.floorId ?? reference.sourceFloorId;
  if (floorId !== undefined && floorId !== null) {
    const floor = floors.find(value => value.floorId === floorId);
    return validMessageIndex(floor?.messageIndex) ? floor.messageIndex : null;
  }
  if (Number.isSafeInteger(reference.assistantSeq) && reference.assistantSeq > 0) {
    const floor = floors.find(value => value.assistantSeq === reference.assistantSeq);
    return validMessageIndex(floor?.messageIndex) ? floor.messageIndex : null;
  }
  return null;
};

const floorCopy = (state, reference, fallback = '楼号未提供', { knownFloor = false } = {}) => {
  const floorId = reference?.floorId ?? reference?.sourceFloorId;
  const floor = knownFloor ? reference : floorId ? state?.floors?.find(value => value.floorId === floorId) : null;
  const origin = reference?.sourceOrigin ?? floor?.sourceOrigin;
  if ((reference?.frozen === true || floor?.frozen === true) && Number.isSafeInteger(origin?.sourceMessageIndex)) return `来源聊天第 ${origin.sourceMessageIndex} 楼`;
  const range = Array.isArray(reference?.sourceMessageIndexes) ? reference.sourceMessageIndexes.filter(validMessageIndex) : [];
  if (range.length > 1) return `第 ${range[0]}–${range.at(-1)} 楼`;
  const messageIndex = knownFloor && validMessageIndex(reference?.messageIndex) ? reference.messageIndex : messageIndexFor(state, reference);
  return messageIndex === null ? fallback : `第 ${messageIndex} 楼`;
};

const sourceFloorCopy = (state, reference) => {
  const value = floorCopy(state, reference.sourceFloorId
    ? { floorId: reference.sourceFloorId }
    : { assistantSeq: reference.sourceAssistantSeq }, '');
  return value ? `来源：${value}` : '来源楼号未提供';
};

const userFloorCopy = value => validMessageIndex(value) ? `第 ${value} 楼` : '旧记录未提供';

const localTimeCopy = value => {
  if (!value || !Number.isFinite(Date.parse(value))) return '旧记录未提供';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
};

const generationTypeCopy = value => ({ normal: '正常生成', regenerate: '重新生成', swipe: '切换候选回复', continue: '继续生成' })[value] ?? text(value, '旧记录未提供');

const selectorModeCopy = value => ({ llm: 'LLM 明确排除', fallback: '默认保留兜底', local: '本地直接处理' })[value] ?? '未记录';

const cseActionCopy = value => ({ add: '新增', remove: '移除', update: '更新', refine: '调整' })[value] ?? text(value);

const selectorFailureCopy = value => ({
  QQJ_TIMEOUT: 'API 请求超时', QQJ_RATE_LIMIT: 'API 请求过于频繁', QQJ_SERVER: 'API 服务暂时异常', QQJ_NETWORK: '无法连接 API',
  QQJ_AUTH: 'API 认证失败', QQJ_CONFIG: 'API 配置不完整', QQJ_PRESET_INVALID: '所选 API 预设已失效',
  QQJ_COMPLETION_JSON: '模型输出格式无效', QQJ_OUTPUT_TRUNCATED: '模型输出疑似截断', QQJ_STREAM_PROTOCOL: '流式接口响应协议不符', QQJ_STREAM_EVENT_JSON: '流式接口事件格式无效',
  V3_RECALL_LLM_SCHEMA_INVALID: '选材结果结构无效', V3_RECALL_LLM_KEYS_INVALID: '选材返回了本次候选池之外的键', V3_RECALL_LLM_FIELDS_MISSING: '非空候选池没有有效答复', V3_RECALL_LLM_UNAVAILABLE: '智能选材路由不可用',
})[value] ?? text(value, '无');

const skipReasonCopy = value => ({
  timeProjectionTimeout: '提交前时间核验超时，已移除未核实的时间材料',
  optionalTimeChanged: '已移除发生变化的时间材料',
  recentBodyOnly: '近期正文已覆盖，无需召回',
  coreBodyDuplicate: '已排除当前正文完整覆盖的摘要', partialAggregateBodyOverlap: '部分聚合摘要与当前正文来源重叠；整条材料仍参与相关性和预算筛选，可能重复，未逐成员拆分',
  uninitialized: '尚未开始记录，本轮不注入普通记忆，正文继续生成',
  noReliableMemoryMatch: '未找到可靠的远期匹配', persistentStateDuplicate: '已去除重复材料',
  dynamicStateCoverageIncomplete: '当前人物状态覆盖不完整，本轮只参考可信历史变化', cseReplayUnavailable: '人物状态重放不可用',
  memoryNotReady: '当前记忆仍有缺口', coverageUnconfirmed: '记忆与正文对应关系尚未确认', memoryRebuildFailed: '上次记忆补齐未完成',
  historicalRebuildRequired: '仍有历史摘要缺口', memoryPreparationTimeout: '记忆准备超时', memoryPreparationFailed: '记忆准备失败',
  sourceStale: '本次读取的记忆来源已失效', sourceUnavailable: '记忆来源暂不可用', memoryRebuilding: '历史记忆正在重建',
  placeSourceUnavailable: '地点资料暂不可用', manualArtifactBudget: '关键原文超出本轮预算，全文未注入', emptyQuery: '没有可用的选材输入',
  stopped: '召回已停止', superseded: '已由另一轮生成接管', disabled: '插件已关闭', error: '本轮召回失败',
  chatChanged: '聊天已切换', userChanged: '用户输入已变化', narrativeChanged: '正文已变化', selectedRefsChanged: '已选材料发生变化',
  optionalQianshiChanged: '已移除发生变化的千事材料', optionalQianshiDeletionUnavailable: '千事删除状态暂不可用，已移除相关材料',
  quiet: '静默生成不使用召回', impersonate: '用户代写不使用召回', unsupportedGenerationType: '当前生成类型不使用召回', emptyUserInput: '尚无用户消息可供召回',
  qianshiManuallyDeleted: '已移除手动删除的千事材料', qianshiManuallyStopped: '已按人工标记移除待接续与关联提醒', timeManuallyEdited: '已移除手动修改前的时间材料',
})[value] ?? text(value);

const workBusy = state => Boolean(state.memoryWorkBusy || state.activeMemoryWork || state.activeAutoMemory || state.activeExtraction || state.activeCse);

const comparableLocations = locations => (locations ?? []).map(item => ({ itemId: item?.itemId ?? null, name: String(item?.name ?? '').trim() })).filter(item => item.name);

const sameList = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const unchangedDraft = (draft, payload) => String(payload.summary ?? '').trim() === String(draft.originalSummary ?? '').trim()
  && String(payload.timeText ?? '').trim() === String(draft.originalTimeText ?? '').trim()
  && sameList(comparableLocations(payload.locations), comparableLocations(draft.originalLocations))
  && (!Object.hasOwn(payload, 'participantNames') || sameList(payload.participantNames, draft.originalParticipantNames))
  && sameList(payload.exactAnchors, draft.originalExactAnchors)
  && !String(payload.revisionNote ?? '').trim();

const CSE_VISIBILITY_OPTIONS = Object.freeze([['private', '私密'], ['expressed', '已表达'], ['observable', '可观察'], ['shared', '共享'], ['authorial', '作者设定']]);

const visibilityBadgeCopy = value => CSE_VISIBILITY_OPTIONS.find(([key]) => key === value)?.[1] ?? '未标注';

const visibilityCopy = value => Object.fromEntries(CSE_VISIBILITY_OPTIONS)[value] ?? text(value);

const originCopy = value => ({ baseline: '聊天基线', floor: '本楼分析', reasonableProgression: '合理进展', manual: '用户纠正' })[value] ?? '本地重放';

const plainSearchIncludes = (value, query) => String(value ?? '').toLocaleLowerCase().includes(String(query ?? '').trim().toLocaleLowerCase());

const searchSnippet = (value, query, limit = 110) => {
  const source = String(value ?? ''), needle = String(query ?? '').trim();
  const index = source.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (index < 0 || source.length <= limit) return source.replace(/\s+/gu, ' ').trim();
  const start = Math.max(0, index - Math.floor((limit - needle.length) / 2));
  const end = Math.min(source.length, Math.max(index + needle.length, start + limit));
  return `${start > 0 ? '…' : ''}${source.slice(start, end).replace(/\s+/gu, ' ').trim()}${end < source.length ? '…' : ''}`;
};

export { CSE_VISIBILITY_OPTIONS, comparableLocations, cseActionCopy, cseReadingText, floorCopy, generationTypeCopy, localTimeCopy, messageIndexFor, originCopy, plainSearchIncludes, sameList, searchSnippet, selectorFailureCopy, selectorModeCopy, skipReasonCopy, sourceFloorCopy, statusCopy, text, unchangedDraft, userFloorCopy, validMessageIndex, visibilityBadgeCopy, visibilityCopy, workBusy };

export const errorMessage = value => {
  if (value === null || value === undefined || value === '') return '';
  return publicErrorMessage(value, { fallback: '记忆处理失败，请稍后重试。' });
};
