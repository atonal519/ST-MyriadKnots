// One volatile, content-free trace. Clocks are relative to GENERATION_STARTED.
// Only the operation holding the same signal / budget can append transport marks.
const owners = new WeakMap();
const clock = () => globalThis.performance?.now?.() ?? Date.now();
const types = ['normal', 'swipe', 'regenerate', 'continue'];
const phases = ['history','semantic','fragments','characters','candidates','model','parse','selection','background'];
const results = ['ready','empty','skipped','stale','error','cancelled','stopped'];
export function vectorTimeline(signal) {
  return owners.get(signal)?.vector;
}
export function startRecallCall(key, kind) {
  return owners.get(key)?.call(kind);
}

// A TT streaming response can be constructed locally before any content arrives.
// Observe only the exact host processor's signal, never inspect a payload, clone
// a response, modify a header or replace the caller's promise. No persistent hook.
function observeStreamCall(signal, record, at, live) {
  let timer, installed = false;
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  if (!prior?.writable || typeof prior.value !== 'function' || !signal || signal.aborted) return;
  function detach() {
    if (!installed) return;
    installed = false;
    clearTimeout(timer);
    try {
      if (globalThis.fetch === watch) globalThis.fetch = prior.value;
    } catch { /* A new host descriptor may no longer be writable. */ }
  }
  function watch(input, init) {
    let match = false;
    try {
      match = installed && input === '/api/backends/chat-completions/generate'
        && live() && init?.signal === signal && init.method === 'POST';
      if (match) {
        detach();
        record.callMs = at();
      }
    } catch { match = false; }
    let pending;
    try { pending = Reflect.apply(prior.value, this, arguments); }
    catch (error) {
      if (match && live()) record.errorMs = at();
      throw error;
    }
    if (match) {
      try {
        Promise.prototype.then.call(pending, response => {
          if (!live()) return;
          record.responseMs = at();
          if (response?.ok === false) record.errorMs = record.responseMs;
        }, () => {
          if (live()) record[signal.aborted ? 'abortedMs' : 'errorMs'] = at();
        });
      } catch { /* Non-native thenables remain untouched. */ }
    }
    return pending;
  }
  timer = setTimeout(detach, 15000);
  try { globalThis.fetch = watch; installed = true; }
  catch { clearTimeout(timer); return; }
  return detach;
}

export function createSendTimeline(getContext, now = clock) {
  let serial = 0, current, detach, processorSignal;
  const clearProbe = () => { detach?.(); detach = processorSignal = undefined; };
  function clear() { clearProbe(); current = undefined; }
  function start(type, standalone = false) {
    clear();
    if (!types.includes(type)) return;
    const base = now(), row = { generation: ++serial, type, origin: standalone ? 'intercept' : 'generation', attempts: [] };
    const at = () => Math.max(0, Math.round(now() - base));
    const live = () => current?.row === row && row.endMs == null;
    current = { row, at, live, base };
    return current;
  }
  function intercept(trace, type) {
    if (!trace) trace = start(type, true);
    if (!trace?.live() || trace.row.interceptMs != null) return;
    const { row, at, live } = trace;
    row.interceptMs = at();
    return (number, budget, signal) => {
      if (!live()) return;
      const attempt = { attemptId: row.generation + '.' + number, startMs: at(), phases: {}, calls: [], preparation: [] };
      row.attempts.push(attempt);
      if (row.attempts.length > 4) row.attempts.shift();
      const active = () => live() && attempt.endMs == null && row.attempts.at(-1) === attempt;
      const recorder = {
        vector(name) {
          if (active() && ['indexStart','indexEnd','memoryHit','cacheHit','eligible','score','verify','end'].includes(name)) {
            (attempt.vector ??= {})[name + 'Ms'] ??= at();
          }
        },
        prepare(verify) {
          if (!active() || attempt.preparation.length >= 8) return;
          const entry = { phase: verify ? 'commit' : 'source', startMs: at() };
          attempt.preparation.push(entry);
          return () => { if (active()) entry.endMs = at(); };
        },
        mark(name) {
          if (active() && phases.includes(name)) attempt.phases[name] ??= at();
        },
        stamp(name) { if (active()) attempt[name] ??= at(); },
        call(kind) {
          if (!active() || !['model','vector'].includes(kind)) return;
          if (attempt.calls.length >= 16) { attempt.truncated = true; return; }
          const call = { kind, startMs: at() };
          attempt.calls.push(call);
          return (name, status) => {
            if (!active() || call.endMs != null) return;
            if (name === 'endMs') call.result = status;
            call[name] ??= at();
          };
        },
        finish(retry, status, work) {
          if (owners.get(signal) === recorder) owners.delete(signal);
          if (owners.get(budget) === recorder) owners.delete(budget);
          if (!active()) return;
          attempt.endMs = at();
          attempt.result = retry ? 'retry' : results.includes(status) ? status : 'unknown';
          if (work?.pauses) {
            const waits = attempt.waits = {};
            for (const stage of Object.values(work.pauses)) {
              for (const key of ['timer','scheduler','stageTimer','stageScheduler','postTask']) {
                const item = stage.methods?.[key];
                if (!item) continue;
                const m = waits[key] ??= { count:0, totalMs:0, peakMs:0 };
                m.count += item.count;
                m.totalMs += item.waitMs;
                m.peakMs = Math.max(m.peakMs, item.peakMs);
              }
            }
            for (const m of Object.values(waits)) {
              m.totalMs = Math.round(m.totalMs);
              m.peakMs = Math.round(m.peakMs);
            }
          }
          if (!retry) {
            row.attemptId = attempt.attemptId;
            row.interceptEndMs = attempt.endMs;
            row.outcome = attempt.result;
          }
        },
      };
      owners.set(budget, recorder);
      owners.set(signal, recorder);
      return recorder;
    };
  }
  function host(trace, event) {
    if (!trace?.live() || trace.row.interceptEndMs == null || trace.row.terminal) return;
    const { row, at, live } = trace;
    if (['error','stale','cancelled','stopped'].includes(row.outcome)) return;
    if (event === 'data') { row.dataMs ??= at(); return; }
    if (event === 'settings') {
      if (row.dataMs == null || row.settingsMs != null) return;
      row.settingsMs = at();
      try {
        const processor = getContext()?.streamingProcessor;
        if (!processor || processor.isStopped) return;
        processorSignal = processor.abortController?.signal;
        detach = observeStreamCall(processorSignal, row, at, live);
      } catch { /* Resource timing and host events still work. */ }
      return;
    }
    if (row.textMs != null || (event === 'event' && row.firstEventMs != null)) return;
    if (processorSignal) {
      try { if (getContext()?.streamingProcessor?.abortController?.signal !== processorSignal) return; }
      catch { return; }
    }
    row.firstEventMs ??= at();
    if (event === 'text') { row.textMs = at(); clearProbe(); }
  }
  function end(trace, stopped, read) {
    if (!trace?.live()) return;
    clearProbe();
    const { row, at } = trace;
    row.endMs = at();
    const last = row.attempts.at(-1);
    if (last && last.endMs == null) {
      last.result = stopped ? 'stopped' : 'interrupted';
      last.endMs = row.endMs;
      row.attemptId = last.attemptId;
    }
    row.terminal = stopped || row.abortedMs != null ? 'stopped' : row.errorMs != null ? 'error' : 'ended';
    if (stopped || row.callMs != null || row.interceptEndMs == null) return;
    // Browser-only fallback. Never promote a time-window match to a confirmed request.
    try {
      const observed = read?.();
      if (observed?.status !== 'complete' || observed.droppedCount) return;
      const base = globalThis.performance.timeOrigin + trace.base;
      const candidates = observed.requests.filter(r => r.label === '生成请求'
        && r.startedAt >= base + row.interceptEndMs && r.startedAt <= base + (row.firstEventMs ?? row.endMs));
      if (candidates.length > 1) row.ambiguous = true;
      if (candidates.length !== 1) return;
      const selected = candidates[0];
      row.candidate = { startMs: Math.round(selected.startedAt - base) };
      if (selected.responseStartedAt >= selected.startedAt) row.candidate.responseMs = Math.round(selected.responseStartedAt - base);
    } catch { /* Optional browser measurements. */ }
  }
  return { start, intercept, host, end, clear, snapshot: () => current && JSON.parse(JSON.stringify(current.row)) };
}

export function describeSend(row) {
  if (!row) return;
  const parts = [];
  function span(label, from, to) {
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) parts.push(label + ' ' + (to - from) + 'ms');
  }
  span('生成到拦截', row.origin === 'generation' ? 0 : null, row.interceptMs);
  span('拦截', row.interceptMs, row.interceptEndMs);
  const attempt = row.attempts.at(-1);
  for (const p of attempt?.preparation ?? []) span(p.phase === 'commit' ? '提交时准备' : '来源准备', p.startMs, p.endMs);
  if (attempt) {
    const p = attempt.phases;
    span('历史准备', p.history, p.semantic);
    span('向量阶段', p.semantic, p.fragments);
    const v = attempt.vector;
    if (v?.memoryHitMs != null) parts.push('复用内存索引');
    if (v?.cacheHitMs != null) parts.push('复用查询向量');
    span('索引等候', v?.indexStartMs, v?.indexEndMs);
    span('向量评分', v?.scoreMs, v?.verifyMs);
    span('材料和候选准备', p.fragments, p.model ?? p.selection);
    span('选材模型阶段', p.model, p.parse);
    span('解析及校验', p.parse, attempt.parsedMs);
    span('本地选择及封装', p.selection, attempt.commitMs);
    span('提交核验', attempt.commitMs, attempt.commitPassMs ?? attempt.endMs);
    if (attempt.commitMs != null) parts.push(attempt.commitPassMs != null ? '提交已通过' : '未观测到提交通过');
  }
  for (const c of attempt?.calls ?? []) {
    const name = c.kind === 'model' ? '选材模型' : '向量';
    span(name + '调用到响应对象', c.fetchMs, c.responseMs);
    span(name + '响应到首块', c.responseMs, c.chunkMs);
    span(name + '整次（' + ({ok:'返回',timeout:'超时',error:'失败',aborted:'取消'}[c.result] ?? '处理中') + '）', c.startMs, c.endMs);
  }
  const timer = attempt?.waits?.timer;
  if (timer) parts.push('普通定时器让行 ' + timer.count + ' 次共 ' + timer.totalMs + 'ms，最长 ' + timer.peakMs + 'ms');
  span('拦截结束到宿主数据就绪', row.interceptEndMs, row.dataMs);
  span('数据就绪到参数就绪', row.dataMs, row.settingsMs);
  if (row.callMs != null) {
    span('拦截结束到正文调用', row.interceptEndMs, row.callMs);
    span('正文调用到响应对象', row.callMs, row.responseMs);
    span('响应对象到首个流事件', row.responseMs, row.firstEventMs);
  } else if (row.candidate) {
    span('拦截结束到浏览器候选（未确认归属）', row.interceptEndMs, row.candidate.startMs);
    span('候选到响应', row.candidate.startMs, row.candidate.responseMs);
  } else parts.push(row.ambiguous ? '多个正文候选，归属未定' : '未确认正文调用');
  span('首个流事件到非空文字', row.firstEventMs, row.textMs);
  span('拦截结束到非空流事件', row.interceptEndMs, row.textMs);
  span('生成到结束或停止', row.origin === 'generation' ? 0 : null, row.endMs);
  return { 尝试: attempt?.attemptId, 状态: ({ended:'宿主结束',stopped:'已停止',error:'请求出错'})[row.terminal] ?? '进行中', 分段: parts,
    说明: '时间线为本轮相对毫秒，分段可能重叠。响应对象可能由宿主本地创建，不代表模型首字。流事件不代表屏幕绘制。' };
}
