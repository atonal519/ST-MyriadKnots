import { RECALL_KNOWLEDGE_GUIDANCE } from './recall-text.js';
import { estimateRecallTokens } from './recall-selector.js';
import { qianshiRecallPendingHeader } from './qianshi-domain.js';

export const qianshiProgressScopeLine = value => value?.text?.match(/(?:^|\n\n)(本轮千事资料来源截至：AI #\d+。)(?=\n\n|$)/u)?.[1] ?? '';
const qianshiHasMaterialSection = sections => sections.some(section => section.startsWith('[相关时间线]')
  || qianshiRecallPendingHeader(section, null) !== null);
export function renderedQianshiProgressText(value, timeDependencies = null) {
  const source = typeof value?.text === 'string' ? value.text : '';
  const linked = (timeDependencies?.reminders ?? []).filter(item => item.linkedDeadline);
  // Historical receipts suppressed the entire line. Keep that exact rendering
  // for their signed text, including when removing the old block on reuse.
  const suppressed = new Set((timeDependencies?.reminders ?? []).filter(item => !item.linkedDeadline).map(item => item.qianshiRef?.matterId).filter(Boolean));
  if (!source || !suppressed.size && !linked.length || !Array.isArray(value?.matterIds) || !value.matterIds.length) return source;
  let matterIndex = 0;
  const sections = source.split(/\n\n/u).map(section => {
    const lines = section.split('\n');
    if (qianshiRecallPendingHeader(lines[0], null) === null) return section;
    const kept = lines.slice(1).flatMap(line => {
      if (!line.startsWith('- ')) return [line];
      const matterId = value.matterIds[matterIndex++];
      const reminders = linked.filter(item => item.qianshiRef?.matterId === matterId);
      if (reminders.length) return [line.replace(/。计划时间：(.*?)(?=。记录状态：)/u, (full, time) =>
        reminders.some(item => !item.linkedSchedule || item.linkedSchedule === time) ? '' : full)];
      return suppressed.has(matterId) ? [] : [line];
    });
    return kept.some(line => line.startsWith('- ')) ? [lines[0], ...kept].join('\n') : '';
  }).filter(Boolean);
  return (qianshiHasMaterialSection(sections) ? sections : sections.filter(section => section !== RECALL_KNOWLEDGE_GUIDANCE && !/^本轮千事资料来源截至：AI #\d+。$/u.test(section))).join('\n\n');
}
// Match the saved ID and its exact rendered row. A later projection may have
// dropped or reordered rows, but cannot add material to this selection.
export function unchangedQianshiRows(saved, current, verificationRows) {
  if (!saved || !current || saved.projectionVersion !== current.projectionVersion) return null;
  const rows = progress => {
    const result = { eventIds: new Map(), matterIds: new Map() };
    for (const section of progress.text.split('\n\n')) {
      const [header, ...lines] = section.split('\n');
      const key = header === '[相关时间线]' ? 'eventIds' : qianshiRecallPendingHeader(header, null) ? 'matterIds' : null;
      if (!key) continue;
      for (const line of lines) result[key].set(progress[key][result[key].size], line);
    }
    return result;
  };
  const before = rows(saved), after = rows(current);
  const unchanged = key => saved[key].filter(id => before[key].has(id) && (before[key].get(id) === after[key].get(id)
    || before[key].get(id) === verificationRows?.[key]?.[id]));
  const eventIds = unchanged('eventIds'), matterIds = unchanged('matterIds');
  if (!eventIds.length && !matterIds.length) return null;
  const text = filterFrozenQianshiText(saved, { eventIds, matterIds, closedTimeline: [] });
  return { ...saved, text, eventIds, matterIds };
}

export function filterFrozenQianshiText(progress, { eventIds, matterIds, closedTimeline, schedules = {} }) {
  const scopeLine = qianshiProgressScopeLine(progress);
  const sections = progress.text.split(/\n\n/u);
  const keptEvents = new Set(eventIds), keptMatters = new Set(matterIds);
  const titles = new Map(closedTimeline.map(item => [item.eventId, item.title]));
  let eventIndex = 0, matterIndex = 0;
  const kept = sections.flatMap(section => {
    const [header, ...lines] = section.split('\n');
    if (header !== '[相关时间线]' && qianshiRecallPendingHeader(header, null) === null) return [];
    const rows = lines.flatMap(line => {
      if (header !== '[相关时间线]') {
        const id = progress.matterIds[matterIndex++];
        if (!keptMatters.has(id)) return [];
        if (!Object.hasOwn(schedules, id)) return [line];
        const time = schedules[id];
        return [line.replace(/(?:。计划时间：.*?)?。记录状态：/u, () => (time ? '。计划时间：' + time : '') + '。记录状态：')];
      }
      const id = progress.eventIds[eventIndex++];
      if (!keptEvents.has(id)) return [];
      const title = titles.get(id);
      const suffix = title && /（事项状态：(待办|进行中)）$/u.exec(line);
      if (suffix && !line.endsWith(`：${title}`) && line.slice(0, suffix.index).endsWith(`：${title}`)) return [line.slice(0, suffix.index)];
      return [line];
    });
    return rows.length ? [[header, ...rows].join('\n')] : [];
  });
  if (!kept.length) return '';
  const guidance = sections.includes(RECALL_KNOWLEDGE_GUIDANCE) ? RECALL_KNOWLEDGE_GUIDANCE : '';
  return [scopeLine, guidance, ...kept].filter(Boolean).join('\n\n');
}

export const qianshiBlock = (value, timeDependencies = null) => {
  const content = renderedQianshiProgressText(value, timeDependencies);
  return content ? `<qqj_qianshi_progress>\n${content}\n</qqj_qianshi_progress>` : '';
};
export const appendQianshiProgress = (text, value, timeDependencies = null) => [String(text ?? '').trim(), qianshiBlock(value, timeDependencies)].filter(Boolean).join('\n\n');
const qianshiTokenBudget = value => estimateRecallTokens(qianshiBlock(value));
export const reservedQianshiTokenBudget = value => value?.text ? estimateRecallTokens(`\n\n${qianshiBlock(value)}`) : 0;
export const stagesWithQianshiBudget = (stages, value) => {
  if (!stages || !value?.text) return stages;
  const tokens = qianshiTokenBudget(value);
  if (Number.isSafeInteger(stages.qianshiTokenBudget)) return stages;
  return { ...stages, estimatedTokenBudget: (Number.isSafeInteger(stages.estimatedTokenBudget) ? stages.estimatedTokenBudget : 0) + tokens, qianshiTokenBudget: tokens };
};
export const stagesWithoutQianshi = (stages, value, injectionText) => {
  if (!stages) return stages;
  const reserved = Number.isSafeInteger(stages.qianshiTokenBudget) ? stages.qianshiTokenBudget : 0;
  const next = { ...stages, estimatedTokenCount: estimateRecallTokens(injectionText), estimatedTokenBudget: Math.max(0, (Number.isSafeInteger(stages.estimatedTokenBudget) ? stages.estimatedTokenBudget : 0) - reserved) };
  delete next.qianshiTokenBudget;
  return next;
};
export const removeQianshiProgress = (text, value, timeDependencies = null) => {
  const block = qianshiBlock(value, timeDependencies);
  const source = String(text ?? '');
  return block && source.endsWith(block) ? source.slice(0, -block.length).trimEnd() : source;
};
export const qianshiProgressCurrent = (saved, current) => !saved || Boolean(current && saved.fingerprint === current.fingerprint);
