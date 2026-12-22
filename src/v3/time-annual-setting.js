import { normalizeModelFields, readModelTaskPacket } from './model-output.js';
import { axisPrefix, BUILTIN_CALENDAR, TWELVE_MONTHS, calendarForYear, calendarKey, fixedCalendarDate, knownMonthSpan } from './calendar-rules.js';
import { effectiveTime, projectTime } from './time-engine.js';

const clean = (value, maximum = 4000) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, maximum);
const ANNUAL_WORDS = /生日|诞辰|誕辰|忌日|周年|週年|纪念日|紀念日|每年|每逢|年年/u;
const DATE_CONTEXT = /(?:年|月|日|号|號|初[一二三四五六七八九十]|\d{1,2}[/.~-]\d{1,2})/u;

export const ANNUAL_SETTING_SYSTEM_PROMPT = `你是“千千结”的年度日期设定整理器。输入仅含人物基础资料或用户人设中与年度日期有关的小段。
逐个 sourceId 返回且只能返回一次；即使没有合格事项也返回空 items。只提取明确生日、诞辰、忌日、周年、纪念日或明确“每年此日”行动。普通历史事件只有一次日期时不创建年度事项，也不提取身体恢复、生理周期或普通承诺。
输出浅层 JSON：{"sources":[{"sourceId":"S1","items":[{"category":"birthday|anniversary|memorial","label":"简短名称","originalDate":"原设定日期文本","note":"简短年度含义"}]}]}。
原样保留日期文字，不换算、补年份或猜测下一次日期。不得创造数据库 ID、日期、仪式、已庆祝或已履约事实。`;

function fragments(value, always = false) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const pieces = text.split(/\n+|(?<=[。！？!?；;])\s*/u).map(part => clean(part, 1000000)).filter(Boolean);
  if (always) return [...new Set(pieces)].join('\n');
  const relevant = new Set();
  pieces.forEach((part, index) => {
    if (!ANNUAL_WORDS.test(part)) return;
    relevant.add(part);
    for (const nearby of [pieces[index - 1], pieces[index + 1]]) if (nearby && DATE_CONTEXT.test(nearby)) relevant.add(nearby);
  });
  return [...relevant].join('\n');
}

export function buildAnnualSettingSources({ people = [], userPersona = null } = {}) {
  const sources = [];
  const add = (owner, field, value, always = false) => {
    const content = fragments(value, always);
    if (!content || !owner?.entityId) return;
    sources.push({ sourceKey: `${owner.kind}:${owner.entityId}:${field}`, subjectEntityId: owner.entityId,
      subjectName: clean(owner.name, 100) || '人物未提供', field, content });
  };
  for (const person of people) {
    const profile = person?.profile;
    if (!profile || !person.entityId) continue;
    const owner = { kind: 'person', entityId: person.entityId, name: profile.name || person.displayName };
    add(owner, 'birthday', profile.birthday, true);
    for (const field of ['notes', 'background', 'identityRelations']) add(owner, field, profile[field]);
  }
  if (userPersona?.entityId) add({ kind: 'user', entityId: userPersona.entityId, name: userPersona.name }, 'description', userPersona.description);
  return sources;
}

// 旧年度设定仍可把二月二十九日作为原始文字保留下来。
const validMonthDay = (month, day) => Number.isInteger(month) && Number.isInteger(day) && day >= 1 && day <= (month === 2 ? 29 : TWELVE_MONTHS[month - 1]);
function ordinaryMonthDay(value, calendar = null, year = null) {
  const raw = clean(value, 300).normalize('NFKC').replace(/^每年\s*/u, '').trim();
  if (calendar) {
    // 已确认历法与正文共用日期解析，保留原文；不借当前锚点把相对词当年度日期。
    const key = calendarKey(calendar);
    const parse = input => {
      const date = projectTime(input,null,{calendar,includeMonthName:true});
      return calendarKey(date.calendar) === key ? date : null;
    };
    let date = parse(raw);
    if (!date && calendar.yearTables) {
      // 仅个别年份才出现的无年日期也要识别，以便说明目标年没有该日。
      const prefix = calendar.axis ? axisPrefix(raw,calendar) : calendar.prefix && raw.startsWith(calendar.prefix) ? calendar.prefix : '';
      const rest = raw.slice(prefix.length).replace(/^[\s:：,，·]+/u,'');
      const spacer = /\d$/u.test(prefix) ? ' ' : '';
      const separator = /^\d{1,2}[-/.]\d{1,2}$/u.test(rest) ? '-' : '年';
      for (const candidate of new Set([year,...calendar.yearTables.map(table=>table.year)])) {
        if (candidate == null) continue;
        date = parse(`${prefix}${spacer}${candidate}${separator}${rest}`);
        if (date) break;
      }
    }
    if (!date) {
      const original = ordinaryMonthDay(raw);
      return original?.month === 2 && original.day === 29 ? original : null;
    }
    // 带年份的原设定用于识别原月名；年度重复时按目标年的同名月份定位。
    const month = date.monthName ? calendarForYear(calendar,year).axis.findIndex(item => item.name === date.monthName) + 1 : date.month;
    return {month:month || null,day:date.monthDay};
  }
  if (/[历曆紀纪闰閏]/u.test(raw.replace(/^(?:公元|公历|公曆|西历|西曆)\s*/u, ''))) return null;
  const full = raw.match(/^(?:(?:公元|公历|公曆|西历|西曆)\s*)?(?:\d{1,4}[-/.年])?(\d{1,2})[-/.月](\d{1,2})(?:日|号)?$/u);
  if (!full) return null;
  const month = Number(full[1]), day = Number(full[2]);
  return validMonthDay(month, day) ? { month, day } : null;
}

export function compileAnnualSettingResponse(response, prepared) {
  const data = readModelTaskPacket(response, [['sources']]);
  if (!data || !Array.isArray(data.sources)) throw new Error('年度设定结果格式无效。');
  const byId = new Map(), duplicated = new Set();
  for (const value of data.sources) {
    const row = normalizeModelFields(value, [['sourceId', 'source_id']]);
    if (byId.has(row?.sourceId)) duplicated.add(row?.sourceId);
    else byId.set(row?.sourceId, row);
  }
  const succeeded = [], errors = [];
  for (const source of prepared.sources) {
    const row = byId.get(source.id);
    try {
      if (!row || duplicated.has(source.id) || !Array.isArray(row.items)) throw new Error('来源缺失、重复或 items 无效。');
      const items = row.items.slice(0, 20).map(value => {
        const item = normalizeModelFields(value, [['originalDate', 'original_date']]);
        const category = item?.category;
        const label = typeof item?.label === 'string' ? clean(item.label, 150) : '', originalDate = typeof item?.originalDate === 'string' ? clean(item.originalDate, 300) : '', note = typeof item?.note === 'string' ? clean(item.note, 500) : '';
        if (!['birthday', 'anniversary', 'memorial'].includes(category) || !label || !originalDate) return null;
        const { month = null, day = null } = ordinaryMonthDay(originalDate) ?? {};
        return { category, label, originalDate, month, day, note };
      }).filter(Boolean);
      if (row.items.length && !items.length) throw new Error('来源没有有效年度事项。');
      succeeded.push({ sourceKey: source.sourceKey, fingerprint: source.fingerprint, subjectEntityId: source.subjectEntityId,
        subjectName: source.subjectName, field: source.field, items });
    } catch (error) { errors.push({ sourceKey: source.sourceKey, reason: error.message }); }
  }
  if (!succeeded.length && prepared.sources.length) throw Object.assign(new Error('年度设定结果没有可保存的来源。'), { annualErrors: errors });
  return { succeeded, errors };
}

function occurrence(item, currentTime, monthDay) {
  const legacyCalendar = item.calendar;
  if (legacyCalendar && legacyCalendar !== 'gregorian' && !currentTime?.calendar) return { reason: 'unknown-date' };
  if (currentTime?.monthIdentity) return { reason: 'unknown-date' };
  const raw = clean(item.originalDate, 300).normalize('NFKC');
  if (!currentTime?.calendar && /[历曆紀纪闰閏]/u.test(raw.replace(/^(?:公元|公历|公曆|西历|西曆)\s*/u, ''))) return { reason: 'unknown-date' };
  const parsed = monthDay ?? (!currentTime?.calendar && legacyCalendar === 'gregorian' && validMonthDay(item.month, item.day) ? { month: item.month, day: item.day } : null);
  if (!parsed) return { reason: 'unknown-date' };
  const { month, day } = parsed;
  if (currentTime?.calendar) {
    const next = fixedCalendarDate(currentTime.year, month, day, currentTime.calendar);
    if (!next && Number.isInteger(currentTime.year)) return { reason: 'no-date-this-year' };
    if (currentTime.year == null && next && !knownMonthSpan(currentTime.calendar,currentTime.month,month)) return { reason:'unknown-year' };
    const distance = next && Number.isInteger(currentTime.calendarOrdinal) ? next.calendarOrdinal - currentTime.calendarOrdinal : null;
    if (distance === null) return { reason: 'unknown-date' };
    if (distance < 0) return { reason: currentTime.year === null ? 'unknown-year' : 'past-this-year' };
    return { year: next.year, day: next.day, date: next.date, distance };
  }
  if (!Number.isInteger(currentTime?.year) || !Number.isInteger(currentTime?.day)) {
    if (currentTime?.year !== null) return { reason: 'unknown-year' };
    const before = fixedCalendarDate(null,currentTime.month,currentTime.monthDay,BUILTIN_CALENDAR);
    const after = fixedCalendarDate(null,month,day,BUILTIN_CALENDAR);
    if (!before || !after || after.calendarOrdinal < before.calendarOrdinal) return { reason: 'unknown-year' };
    return { year:null,day:null,date:after.date,distance:after.calendarOrdinal-before.calendarOrdinal };
  }
  {
    const year = currentTime.year;
    const next = fixedCalendarDate(year,month,day,BUILTIN_CALENDAR);
    if (!next) return { reason: 'no-date-this-year' };
    const date = [String(year).padStart(4,'0'),String(month).padStart(2,'0'),String(day).padStart(2,'0')].join('-');
    if (next.day >= currentTime.day) return { year, day:next.day, date, distance:next.day-currentTime.day };
    return { reason: 'past-this-year' };
  }
}

export function projectAnnualSettings(records = [], currentTime = null, bodyReminders = []) {
  currentTime = effectiveTime(currentTime);
  const items = [], reminders = [];
  for (const record of records) for (const [index, item] of (record.items ?? []).entries()) {
    const monthDay = ordinaryMonthDay(item.originalDate, currentTime?.calendar,currentTime?.year);
    const next = occurrence(item, currentTime, monthDay);
    const { calendar: _legacyCalendar, ...currentItem } = item;
    const duplicate = next && bodyReminders.some(body => body.type === 'deadline' && body.subjectEntityId === record.subjectEntityId
      && calendarKey(body.dueTime?.calendar) === calendarKey(currentTime?.calendar)
      && (Number.isInteger(next.day) ? effectiveTime(body.dueTime)?.day === next.day
        : next.year === null && body.dueTime?.year == null && body.dueTime?.month === monthDay?.month && body.dueTime?.monthDay === monthDay?.day)
      && (item.category === 'birthday' ? /生日|诞辰|誕辰/u : /周年|週年|纪念|紀念|忌日/u).test(`${body.label ?? ''} ${body.observation ?? ''}`));
    const id = `annual:${record.sourceKey}:${index}`;
    const status = !Number.isInteger(next?.distance) ? next?.reason === 'past-this-year' ? '本年日期已过'
      : next?.reason === 'no-date-this-year' ? '本年没有该日期' : '日期或年份未明确'
      : next.distance <= 7 ? next.distance === 0 ? '今天' : `临近（${next.distance}天后）` : '休眠';
    items.push({ id, sourceKey: record.sourceKey, subjectEntityId: record.subjectEntityId, person: record.subjectName,
      ...currentItem, month: monthDay ? monthDay.month : item.month ?? null,
      day: monthDay ? monthDay.day : item.day ?? null,
      nextDate: Number.isInteger(next?.distance) ? next.date : null, distance: Number.isInteger(next?.distance) ? next.distance : null, status });
    if (next && Number.isInteger(next.distance) && next.distance <= 7 && !duplicate) reminders.push({ itemId: id, type: 'annual', subjectEntityId: record.subjectEntityId,
      rankText: `${record.subjectName} ${item.label} ${item.note}`, distance: next.distance, sourceSignature: JSON.stringify([record.sourceKey, record.fingerprint, item]),
      text: `${record.subjectName} / ${item.label}：原日期 ${item.originalDate}；下次日期 ${next.date}，${next.distance ? `还有${next.distance}天` : '已到本日'}。${item.note ? `年度含义：${item.note}` : ''}` });
    // 已过日期/本年无此日仍可回答本轮日期问题，但不能伪装成日期关系未知或临期提醒。
    else if (next?.reason) reminders.push({ itemId: id, type: 'annual', subjectEntityId: record.subjectEntityId, label: item.label,
      rankText: `${record.subjectName} ${item.label} ${item.originalDate} ${item.note}`, distance: null,
      sourceSignature: JSON.stringify([record.sourceKey, record.fingerprint, item]),
      text: `${record.subjectName} / ${item.label}：原日期 ${item.originalDate}；${item.note ? `年度含义：${item.note}；` : ''}${next.reason === 'past-this-year' ? '本年日期已过，不推算下一年。' : next.reason === 'no-date-this-year' ? '本年没有该日期，不推算下一次。' : '当前日期关系不明确，保留原文供判断。'}` });
  }
  return { items, reminders };
}
