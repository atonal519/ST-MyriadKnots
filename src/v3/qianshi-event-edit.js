function errorWith(code, message) { return Object.assign(new Error(message), { code }); }
const clone = value => structuredClone(value);
export const qianshiText = (value, maximum) => String(value ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maximum);
const qianshiTextEventSignature = event => { const value = clone(event); delete value.important; return JSON.stringify(value); };

export const qianshiManualOverrideKey = action => action?.type === 'tracking' ? 'trackingOverrides' : 'manualMatterStatusOverrides';

export function prepareQianshiEventEdit({ eventId, expected, title, description, object, status, actionStatus, storyTime, scheduledTime, people, manualAction = null, confirmActionStatus = false } = {}) {
  if (typeof eventId !== 'string' || !eventId || !expected || typeof expected.memoryId !== 'string'
    || typeof expected.title !== 'string' || typeof expected.description !== 'string'
    || (expected.object !== null && typeof expected.object !== 'string') || (object !== null && typeof object !== 'string')) {
    throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '事件编辑信息无效，请刷新页面后重试。');
  }
  // 人工时间是独立字段覆盖，null 为明确未知；没有提供该字段的旧编辑请求保持原时间。
  const timeProvided = storyTime !== undefined;
  if (timeProvided && (storyTime !== null && typeof storyTime !== 'string'
    || !Object.hasOwn(expected, 'storyTime'))) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '时间编辑信息无效，请刷新后重试。');
  const timeText = value => value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() || null;
  const normalizedTime = timeProvided && storyTime !== null ? timeText(storyTime) : null;
  if (normalizedTime?.length > 500) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '事件时间过长；原记录保持不变。');
  const normalizedObject = object === null ? null : qianshiText(object, 1001) || null;
  if (normalizedObject?.length > 1000) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '涉及物品最多 1000 个字符；原记录保持不变。');
  const scheduledTimeProvided = scheduledTime !== undefined;
  if (scheduledTimeProvided && (scheduledTime !== null && typeof scheduledTime !== 'string'
    || !Object.hasOwn(expected, 'scheduledTime'))) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '约定时间编辑信息无效，请刷新后重试。');
  const normalizedScheduledTime = scheduledTimeProvided && scheduledTime !== null ? timeText(scheduledTime) : null;
  if (normalizedScheduledTime?.length > 500) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '约定时间过长；原记录保持不变。');
  const peopleProvided = people !== undefined;
  if (peopleProvided && (!Array.isArray(people) || people.length > 40 || !Object.hasOwn(expected, 'people')))
    throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '人物编辑信息无效，请刷新后重试。');
  const nextText = { title: qianshiText(title, 500), description: qianshiText(description, 4000), object: normalizedObject };
  if (!nextText.title || !nextText.description) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '标题和经过说明都不能为空。');
  return { eventId, expected, nextText, status, actionStatus, people, peopleProvided, manualAction, confirmActionStatus,
    timeProvided, normalizedTime, scheduledTimeProvided, normalizedScheduledTime };
}

export function planQianshiEventEdit(event, priorOverride, prepared, peopleDirectory) {
  const { expected, status, actionStatus, timeProvided, normalizedTime, scheduledTimeProvided, normalizedScheduledTime,
    people, peopleProvided, manualAction, confirmActionStatus } = prepared;
  const nextText = { ...prepared.nextText };
  let nextStatus = status === undefined ? event.status : status;
  let nextActionStatus = actionStatus === undefined ? event.actionStatus ?? event.status : actionStatus;
  const allowedStatuses = new Set(['planned', 'inProgress', 'completed', 'cancelled', 'occurred', 'unknown']);
  if (!allowedStatuses.has(nextStatus) || !allowedStatuses.has(nextActionStatus)) {
    throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '事件状态无效；原记录保持不变。');
  }
  const nextStoryTime = timeProvided ? normalizedTime : event.storyTime;
  const timeUnchanged = nextStoryTime === event.storyTime && (!timeProvided
    || Object.hasOwn(priorOverride ?? {}, 'storyTime'));
  const nextScheduledTime = scheduledTimeProvided ? normalizedScheduledTime : event.scheduledTime;
  const scheduledTimeUnchanged = nextScheduledTime === event.scheduledTime && (!scheduledTimeProvided
    || Object.hasOwn(priorOverride ?? {}, 'scheduledTime'));
  let nextPeople = event.people;
  let peopleUnchanged = true;
  if (peopleProvided) {
    const selectable = new Map(peopleDirectory.filter(entry => entry.entityType === 'person').map(entry => [entry.entityId, entry]));
    const oldIds = new Set(event.people.map(person => person.entityId).filter(Boolean));
    const requestedIds = new Set();
    const requestedNameOnly = [];
    for (const person of people) {
      if (!person || typeof person !== 'object' || Array.isArray(person)
        || person.entityId !== null && typeof person.entityId !== 'string'
        || typeof person.name !== 'string' || !qianshiText(person.name, 501) || qianshiText(person.name, 501).length > 500) {
        throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '人物选择无效；原记录保持不变。');
      }
      if (person.entityId) requestedIds.add(person.entityId);
      else requestedNameOnly.push(person.name);
    }
    const oldNameOnly = event.people.filter(person => !person.entityId).map(person => person.name);
    const sameIds = oldIds.size === requestedIds.size && [...oldIds].every(id => requestedIds.has(id));
    const sameNameOnly = JSON.stringify([...oldNameOnly].sort()) === JSON.stringify([...requestedNameOnly].sort());
    peopleUnchanged = sameIds && sameNameOnly;
    if (!peopleUnchanged) {
      const retainedExistingIds = new Set();
      const next = [];
      for (const person of event.people) {
        if (person.entityId && requestedIds.has(person.entityId) && !retainedExistingIds.has(person.entityId)) {
          next.push(...event.people.filter(item => item.entityId === person.entityId));
          retainedExistingIds.add(person.entityId);
        } else if (!person.entityId && requestedNameOnly.includes(person.name) && !next.some(item => !item.entityId && item.name === person.name)) next.push(person);
      }
      for (const id of requestedIds) {
        if (retainedExistingIds.has(id)) continue;
        const candidate = selectable.get(id);
        if (!candidate) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '所选人物已不在当前人物目录中；原记录保持不变。');
        next.push({ entityId: id, name: candidate.displayName });
      }
      if (next.length > 40) throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '人物最多选择 40 位；原记录保持不变。');
      nextPeople = next;
    }
  }
  const desiredFields = { ...nextText, status: nextStatus, actionStatus: nextActionStatus,
    ...(timeProvided ? { storyTime: nextStoryTime } : {}), ...(scheduledTimeProvided ? { scheduledTime: nextScheduledTime } : {}),
    ...(peopleProvided ? { people: nextPeople } : {}) };
  const fields = Object.fromEntries(Object.entries(desiredFields).filter(([key, value]) =>
    (key === 'storyTime' && timeProvided || key === 'scheduledTime' && scheduledTimeProvided || key === 'actionStatus' && confirmActionStatus)
    || JSON.stringify(value) !== JSON.stringify(Object.hasOwn(expected, key) ? expected[key] : key === 'actionStatus' ? event.actionStatus ?? event.status : event[key])));
  for (const key of ['title', 'description', 'object']) if (!Object.hasOwn(fields, key)) nextText[key] = event[key];
  if (!Object.hasOwn(fields, 'status')) nextStatus = event.status;
  if (!Object.hasOwn(fields, 'actionStatus')) nextActionStatus = event.actionStatus ?? event.status;
  const textUnchanged = qianshiText(event.title, 500) === nextText.title && qianshiText(event.description, 4000) === nextText.description
    && event.object === nextText.object;
  const statusUnchanged = nextStatus === event.status && nextActionStatus === (event.actionStatus ?? event.status);
  if (manualAction?.type === 'deleteEvent' && (!textUnchanged || !statusUnchanged || timeProvided || scheduledTimeProvided || peopleProvided)) {
    throw errorWith('QIANSHI_TEXT_EDIT_INVALID', '删除事件时不能同时改写其内容。');
  }
  if (textUnchanged && statusUnchanged && timeUnchanged && scheduledTimeUnchanged && peopleUnchanged && !manualAction && confirmActionStatus !== true) return null;
  return { fields };
}

export function applyManualEventFields(delta, event, fields, { review = false } = {}) {
  if (!Object.keys(fields).length) return;
  const prior = (delta.manualEventOverrides ?? []).find(item => item.eventId === event.id) ?? {};
  const signature = qianshiTextEventSignature(event);
  Object.assign(event, clone(fields));
  if (!review) delta.manualEventOverrides = [...(delta.manualEventOverrides ?? []).filter(item => item.eventId !== event.id),
    { ...prior, eventId: event.id, ...clone(fields) }];
  // 同一正式目标的兼容旧候选沿人工字段更新，候选决策和已接收关系保持。
  for (const candidate of delta.historyReview?.candidates ?? []) {
    if (candidate.event.id === event.id && qianshiTextEventSignature(candidate.event) === signature) {
      candidate.event = { ...candidate.event, ...clone(fields) };
    }
  }
}

export function applyQianshiEventEdit(previous, edit) {
  const delta = structuredClone(previous);
  const event = delta?.events.find(item => item.id === edit.eventId);
  if (!event || event.sourceFloorId !== edit.sourceFloorId) throw errorWith('QIANSHI_TEXT_EDIT_UNAVAILABLE', '原事件已不在这份存档中。');
  const prior = (delta.manualEventOverrides ?? []).find(item => item.eventId === event.id) ?? {};
  for (const field of Object.keys(edit.fields)) {
    if (Object.hasOwn(prior, field) && JSON.stringify(event[field]) !== JSON.stringify(edit.baseline[field])) {
      throw errorWith('QIANSHI_TEXT_EDIT_BASELINE_CHANGED', '本次修改的人工字段已变化，请保留草稿并确认当前值。');
    }
  }
  applyManualEventFields(delta, event, edit.fields);
  const manual = edit.manualAction;
  if (manual?.type === 'deleteEvent') delta.deletedEventIds = [...new Set([...(delta.deletedEventIds ?? []), event.id])];
  if (manual?.type === 'tracking' || manual?.type === 'matterStatus') {
    const key = qianshiManualOverrideKey(manual);
    const currentOverride = (delta[key] ?? []).find(item => item.matterId === manual.matterId) ?? null;
    if (JSON.stringify(currentOverride) !== JSON.stringify(edit.baselineOverride)) throw errorWith('QIANSHI_TEXT_EDIT_BASELINE_CHANGED', '本次修改的人工事项状态已变化，请确认当前值。');
    delta[key] = (delta[key] ?? []).filter(item => item.matterId !== manual.matterId);
    if (manual.type === 'tracking') delta[key].push({ matterId: manual.matterId, following: manual.following });
    else if (manual.status !== null) delta[key].push({ matterId: manual.matterId, status: manual.status });
  }
  return delta;
}
