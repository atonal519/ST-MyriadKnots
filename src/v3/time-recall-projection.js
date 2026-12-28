import { resolveIdentityEntityId } from './entity-identity.js';
import { projectAnnualSettings } from './time-annual-setting.js';
import { deadlineReference, effectiveTime, formatStoryTime, linkedDeadline, linkedTimeFollowing, nextCycleTime, timeDistance, timeHours, timeHoursRange, validTimeProjection } from './time-engine.js';

export function timeRecallProjection(items, source, currentTime, annualRecords = [], qianshiProjection = null, edits = new Map()) {
  const names = new Map(source.entities.map(entity => [entity.entityId, entity.displayName]));
  const floorSequences = new Map((source.floors ?? []).map(floor => [floor.id, floor.assistantSeq]));
  const qianshiMatters = new Map((qianshiProjection?.matters ?? []).map(matter => [matter.matterId, matter]));
  const deletedQianshiEvents = new Map((qianshiProjection?.deletedEvents ?? []).map(event => [event.eventId, event.matterId]));
  const states = source.currentState.flatMap(subject => ['core', 'adaptive', 'situational'].flatMap(layer => subject[layer].filter(state => state.origin !== 'manual').map(state => ({ ...state, subjectEntityId: subject.subjectEntityId }))));
  const corrections = {}, reminders = [], pausedQianshiReminderIds = [], qianshiSchedules = {};
  const mapped = items.map(item => ({ ...item, observationTime: effectiveTime(item.observationTime), occurrenceTime: effectiveTime(item.occurrenceTime), dueTime: effectiveTime(item.dueTime), ...(item.projection ? { projection: { ...item.projection, applicableTime: effectiveTime(item.projection.applicableTime) } } : {}), subjectEntityId: resolveIdentityEntityId(item.subjectEntityId, source.identityProjection) }));
  for (const item of mapped) {
    if (item.status !== 'active' || !names.has(item.subjectEntityId) && !item.subjectName) continue;
    const personName = names.get(item.subjectEntityId) ?? item.subjectName;
    // 原起点被人工删除只沿同一稳定事项继续；整线删空则撤提醒，不降成无关联刻度。
    const deletedOrigin = item.qianshiRef && deletedQianshiEvents.get(item.qianshiRef.originEventId) === item.qianshiRef.matterId;
    if (item.type === 'deadline' && deletedOrigin && !qianshiMatters.has(item.qianshiRef.matterId)) continue;
    const linkedMatter = item.qianshiRef && (qianshiMatters.get(item.qianshiRef.matterId)?.origin?.eventId === item.qianshiRef.originEventId || deletedOrigin)
      ? qianshiMatters.get(item.qianshiRef.matterId) : null;
    const qianshiFollowing = linkedTimeFollowing(item, qianshiProjection) ?? true;
    const qianshiSignature = linkedMatter ? [linkedMatter.matterId, linkedMatter.origin.eventId, linkedMatter.status, linkedMatter.trackingOverride ?? null, qianshiFollowing,
      linkedMatter.title, linkedMatter.description, linkedMatter.storyTime, linkedMatter.scheduledTime,
      ...(linkedMatter.scheduleChange ? [linkedMatter.scheduleChange, formatStoryTime(linkedMatter.scheduleAnchor)] : [])] : null;
    const sourceSignature = JSON.stringify([item.subjectEntityId, item.observationKey, item.sourceRefs ?? [], qianshiSignature]);
    const since = timeDistance(item.occurrenceTime, currentTime);
    const timeText = value => formatStoryTime(value);
    const elapsedText = (days, hours, range) => range && range.min !== range.max ? (range.min >= 0 ? `约${Math.round(range.min * 10) / 10}–${Math.round(range.max * 10) / 10}小时` : null) : days !== null && days >= 1 ? `${days}天`
      : hours !== null && hours >= 0 ? `${Math.round(hours * 10) / 10}小时`
        : days === 0 ? '0天' : null;
    const observationAt = timeText(item.observationTime);
    const occurrenceAt = item.occurrenceTime?.date || item.occurrenceTime?.raw && item.occurrenceTime.raw !== '时间未知' ? timeText(item.occurrenceTime) : null;
    const sourceState = `${item.label}${item.mergeDescription ? `（归并：${item.mergeDescription}）` : ''}`;
    const hours = timeHours(item.occurrenceTime, currentTime);
    const observationDays = timeDistance(item.observationTime, currentTime), observationHours = timeHours(item.observationTime, currentTime);
    const occurrenceElapsed = elapsedText(since, hours, timeHoursRange(item.occurrenceTime, currentTime)), observationElapsed = elapsedText(observationDays, observationHours, timeHoursRange(item.observationTime, currentTime));
    const timing = occurrenceAt
      ? `${occurrenceAt === observationAt ? `观察/发生于${observationAt}` : `观察于${observationAt}；发生于${occurrenceAt}`}；${occurrenceElapsed ? `距发生${occurrenceElapsed}` : '距发生时长未知'}`
      : `观察于${observationAt}；发生时间未知；${observationElapsed ? `距观察${observationElapsed}` : '观察后时长未知'}`;
    const validProjection = validTimeProjection(item, currentTime);
    const corrected = `${sourceState}：${timing}；${validProjection ? `当前推测（${timeText(item.projection.applicableTime)}）：${item.projection.text}` : '当前状态待新观察确认'}`;
    for (const ref of item.stateRefs ?? []) {
      const match = states.find(state => state.stateId === ref.stateId && state.sourceFloorId === ref.sourceFloorId && state.subjectEntityId === item.subjectEntityId && (ref.stateText === undefined || state.text === ref.stateText) && (ref.sourceDeltaId === undefined || (state.sourceDeltaId ?? null) === ref.sourceDeltaId));
      if (match) { corrections[`${ref.stateId}|${item.subjectEntityId}|${ref.sourceFloorId}`] = { itemId: item.id, text: corrected, sourceSignature }; }
    }
    if (item.type === 'body' && validProjection) reminders.push({ itemId: item.id, type: item.type, subjectEntityId: item.subjectEntityId, rankText: `${item.observation} ${item.mergeDescription ?? ''} ${item.projection.text}`, distance: 0, text: `时间状态参考 / ${personName} / ${corrected}`, sourceSignature });
    const deadline = linkedDeadline(item, linkedMatter, edits.get(item.id), floorSequences);
    const due = item.type === 'deadline' ? deadline.due : nextCycleTime(item, currentTime);
    if (deadline.manual && linkedMatter) {
      qianshiSchedules[linkedMatter.matterId] = { matterId: linkedMatter.matterId, itemId: item.id, eventId: linkedMatter.scheduleEventId ?? linkedMatter.currentEventId,
        time: linkedMatter.scheduleManuallyEdited ? linkedMatter.scheduledTime : due ? timeText(due) : null,
        ...(deadline.conflict ? { conflict: true } : {}) };
    }
    const distance = timeDistance(currentTime, due);
    const anchor = due?.raw === item.dueTime?.raw
      ? source.deadlineObservations?.get(item.id)?.observationTime ?? item.observationTime
      : linkedMatter?.scheduleAnchor ?? linkedMatter?.parsedStoryTime;
    const reference = item.type === 'deadline' && distance === null ? deadlineReference(due, anchor, currentTime) : null;
    if (item.type === 'deadline' && linkedMatter && !qianshiFollowing) {
      if (reference || distance !== null && distance <= 7) pausedQianshiReminderIds.push(item.id);
      continue;
    }
    if (reference || ['cycle', 'deadline'].includes(item.type) && distance !== null && distance <= 7) {
      const overdue = item.type === 'deadline' && distance < 0;
      const alwaysRemind = item.type === 'deadline' && (linkedMatter?.trackingOverride === true || item.manualFields?.includes('status'));
      const advanced = linkedMatter?.title && linkedMatter.title !== linkedMatter.origin.title;
      const currentTitle = linkedMatter && (linkedMatter.title || linkedMatter.origin.title).replace(/[。；]+$/u, '');
      const qianshiContext = linkedMatter ? `${currentTitle}${linkedMatter.object ? `（${linkedMatter.object}）` : ''}${advanced ? `；原题（仅当时）：${linkedMatter.origin.title}` : ''}` : null;
      const manualLabel = item.manualFields?.includes('label') || Object.hasOwn(edits.get(item.id)?.fields ?? {}, 'label');
      const deadlineLabel = advanced && !manualLabel && !deadline.independent && !deadline.alternateSchedule ? item.mergeDescription : sourceState;
      const schedule = deadline.alternateSchedule;
      const reminderTime = schedule
        ? `刻度记录期限 ${timeText(due)}；千事计划时间 ${schedule}。按各自对应的安排和后续剧情判断。`
        : reference ? `约定期限 ${reference.text}。`
        : `${item.type === 'cycle' ? '预计周期日' : '约定期限'} ${timeText(due)}${item.type === 'cycle' && due.date !== item.dueTime.date ? `（上次预计 ${timeText(item.dueTime)} 尚未确认）` : ''}，${distance > 0 ? `还有${distance}天` : distance === 0 ? '已到本日' : `已过${-distance}天`}。${item.type === 'deadline' && distance < 0 ? '是否履行以之后的剧情为准。' : ''}`;
      reminders.push({ itemId: item.id, type: item.type, subjectEntityId: item.subjectEntityId, label: item.label, observation: item.observation, dueTime: due,
        rankText: [...new Set([...(item.type === 'deadline' ? [item.label, due.raw] : []), item.observation,
          item.mergeDescription, validProjection && item.projection.text, qianshiContext].filter(Boolean))].join(' '), distance, sourceSignature,
        ...(linkedMatter && item.type === 'deadline' ? { qianshiRef: { ...item.qianshiRef }, linkedDeadline: true, linkedSchedule: schedule || timeText(due) } : {}),
        ...(reference?.withinWeek ? { withinWeek: true } : {}),
        ...(alwaysRemind ? { alwaysRemind } : overdue ? { reviewOverdue: true } : {}),
        text: `${qianshiContext ? `千事事项 / ${qianshiContext}；刻度 / ` : ''}${personName}${deadlineLabel ? ` / ${deadlineLabel}` : ''}：${timing}；${reminderTime}` });
    }
  }
  reminders.push(...projectAnnualSettings(annualRecords.map(record => ({ ...record, subjectEntityId: resolveIdentityEntityId(record.subjectEntityId, source.identityProjection) })), currentTime, reminders).reminders);
  reminders.sort((a, b) => (Number.isFinite(a.distance) ? Math.abs(a.distance) : Infinity) - (Number.isFinite(b.distance) ? Math.abs(b.distance) : Infinity));
  return { corrections, reminders, currentTime, ...(Object.keys(qianshiSchedules).length ? { qianshiSchedules } : {}), ...(pausedQianshiReminderIds.length ? { pausedQianshiReminderIds } : {}) };
}
