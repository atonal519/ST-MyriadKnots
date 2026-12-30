// Details are read only on demand. Feedback is local so copying never masks
// a review warning or changes the current diagnostic page.
const kind = { normal: '发送', swipe: '翻页', regenerate: '重新生成', continue: '续写' };
const reasons = {
  VECTOR_INDEX_LOAD_TIMEOUT: '索引加载超时', VECTOR_TIMEOUT: '向量请求超时', VECTOR_QUERY_BUDGET_EXHAUSTED: '向量请求次数耗尽',
  disabled: '未启用向量', unindexed: '无可用索引条目', changed: '向量来源变更', unavailable: '向量不可用',
  dimensionMismatch: '向量维度不符', cancelled: '向量已取消', VECTOR_ABORTED: '向量已取消',
  timeout: '向量超时', error: '向量出错', unknown: '无向量诊断',
};
const outcomes = { skipped: '已跳过', error: '召回失败', stale: '已失效', cancelled: '已取消' };
export function historyText({ rows, limit, storage }) {
  const fresh = rows.filter(row => !row.reused);
  const retried = fresh.filter(row => row.firstTimeout && ['retry_succeeded','retry_failed'].includes(row.retry));
  const count = values => values.filter(r => r.degraded === true).length;
  const reuse = rows.filter(row => row.reused);
  const hint = storage === 'session' ? '本机存储不可用，仅显示本次会话' :
    storage === 'partial' ? '包含暂未保存的会话记录' : '仅保存在本机';
  const result = [
    `当前聊天共 ${rows.length} 条，新的召回降级 ${count(fresh)} 次，复用降级结果 ${count(reuse)} 次。`,
    `向量请求首次超时后补试成功 ${retried.filter(r => r.retry === 'retry_succeeded').length} / ${retried.length} 次。`,
    `${hint}，本机各档合计最多 ${limit} 条。候选数不代表最终注入数。时间为本机时间，消息序号从 0 开始。`,
  ];
  for (const r of rows) {
    const status = outcomes[r.status] ?? (r.degraded === true ? '降级' : r.degraded === false ? '正常' : '未判定');
    const reason = reasons[r.vector] ?? (r.candidates === 0 ? '无匹配' : '向量就绪');
    const details = [new Date(r.at).toLocaleString(),kind[r.type],r.userIndex != null && '消息 #'+r.userIndex,
      r.reused ? '复用回执 · '+status : status, r.fallback && '备用选材',reason,
      r.partialMemory && '历史记忆覆盖不完整',r.partialState && '人物状态覆盖不完整',
      r.partialPlace && '地点来源不可用',r.partialProgress && '千事材料有变化',
      r.candidates != null && '向量候选 '+r.candidates, r.selectedFloors != null && '已选楼层 '+r.selectedFloors,
      r.rawFloors != null && '含原文来源 '+r.rawFloors, r.vectorMs != null && '向量 '+r.vectorMs+' ms',
      r.requests != null && !r.reused && '向量请求 '+r.requests+' 次',
      r.totalMs != null && '拦截 '+r.totalMs+' ms', r.attempts > 1 && '拦截尝试 '+r.attempts+' 次',
      r.retry === 'retry_succeeded' && '向量补试成功',r.retry === 'retry_failed' && '向量补试失败',
      r.retryMs != null && '补试 '+r.retryMs+' ms', r.reused && r.sourceAt && '来源 '+new Date(r.sourceAt).toLocaleString()];
    result.push(details.filter(Boolean).join(' · '));
  }
  return result.join('\n');
}

export function recallHistoryPanel(element, runtime, copy) {
  const box = element('div', 'qqj-ui-diagnostic-action');
  const show = element('button', 'secondary-action', '复制召回记录');
  const hint = element('span','settings-hint','复制当前聊天的召回记录和降级原因，不含正文或提示词。');
  const output = element('div','qqj-recall-history');
  show.type = 'button';
  hint.setAttribute('aria-live','polite');
  let busy = false;
  show.addEventListener('click', async () => {
    if (busy) return;
    busy = show.disabled = true;
    hint.textContent = '正在读取本机记录…';
    output.replaceChildren();
    try {
      const report = await runtime.getRecallHistory();
      if (!report) { hint.textContent = '聊天已切换或尚未就绪。'; return; }
      if (!report.rows.length) { hint.textContent = '当前聊天还没有召回记录。'; return; }
      const lines = historyText(report);
      hint.textContent = await copy(lines, { onFallback: () => {
        const area = element('textarea','v3-diagnostic-fallback');
        area.setAttribute('aria-label','本档召回记录');
        area.readOnly = true;
        area.rows = 10;
        area.setAttribute('style','max-width:100%;box-sizing:border-box');
        area.value = lines;
        output.append(area);
      } });
    } catch { hint.textContent='读取本机记录失败，可稍后重试。'; }
    finally { busy = show.disabled = false; }
  });
  box.append(show,hint);
  const panel = element('div','qqj-recall-history-panel');
  panel.append(box,output);
  return panel;
}
