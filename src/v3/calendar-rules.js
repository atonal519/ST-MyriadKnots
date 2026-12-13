const TWELVE_MONTHS = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
const GREGORIAN_MONTHS = Object.freeze(TWELVE_MONTHS.map((days, index) => index === 1 ? 29 : days));
const FOUR_MONTHS = Object.freeze([30, 30, 30, 30]);

export const CN_DIGITS = '零〇一二两兩三四五六七八九壹贰貳叁參叄肆伍陆陸柒捌玖';
export const CN_NUMBER = `(?:元|[0-9${CN_DIGITS}十拾百佰千仟廿卄卅卌]+)`;
const CN_VALUES = Object.fromEntries([...CN_DIGITS].map((char, index) => [char, [0,0,1,2,2,2,3,4,5,6,7,8,9,1,2,2,3,3,3,4,5,6,6,7,8,9][index]]));
export function cnNumber(value) {
  if (value === '元') return 1;
  if (/^\d+$/u.test(value)) return Number(value);
  if ([...value].every(char => char in CN_VALUES)) return Number([...value].map(char => CN_VALUES[char]).join(''));
  const compact = value.match(/^([廿卄卅卌])([零〇一二三四五六七八九])?$/u);
  if (compact) return ({ 廿: 20, 卄: 20, 卅: 30, 卌: 40 })[compact[1]] + (CN_VALUES[compact[2]] ?? 0);
  let total = 0, digit = null;
  for (const char of value) {
    if (char in CN_VALUES) { if (digit !== null && digit !== 0) return null; digit = CN_VALUES[char]; }
    else {
      const unit = ({ 十: 10, 拾: 10, 百: 100, 佰: 100, 千: 1000, 仟: 1000 })[char];
      if (!unit) return null;
      total += (digit ?? 1) * unit; digit = null;
    }
  }
  return total + (digit ?? 0);
}

// 时间戳和千事共用同一套年月日识别。月名按字面最长匹配，避免解释成正则。
const dateSpaces = new RegExp(`(?<=[0-9${CN_DIGITS}十拾百佰千仟廿卄卅卌元])\\s+(?=[年月日号號])|(?<=[年月])\\s+(?=[0-9${CN_DIGITS}十拾初])`, 'gu');
export const calendarDateText = text => text.replace(dateSpaces,'');
const yearPart = new RegExp(`^(${CN_NUMBER})\\s*年\\s*`, 'u');
const monthPart = new RegExp(`^(${CN_NUMBER})\\s*月\\s*`, 'u');
const dayPart = new RegExp(`^(?:第\\s*)?(?:初)?(${CN_NUMBER})(?:日|号|號)?$`, 'u');
const numericMonth = new RegExp(`^${CN_NUMBER}$`, 'u');
// 只省略具名月份末尾的“月”。数字月份不能与日期连写，初五等也不能当成月日。
export function axisMonthShortName(name) {
  if (!name.endsWith('月')) return '';
  const short = name.slice(0,-1).trimEnd();
  return short === '初' || short === '第' || numericMonth.test(short) ? '' : short;
}

export function axisPrefix(raw, calendar) {
  const labels = [calendar.prefix, calendar.era];
  for (const entry of calendar.yearTables ?? []) {
    if (!entry.axis) continue;
    for (const name of [entry.prefix,entry.era]) {
      if (!name) continue;
      const rest = raw.startsWith(name) ? raw.slice(name.length) : raw.startsWith('【'+name+'】') ? raw.slice(name.length+2) : '';
      const input = rest.replace(/^[\s:：,，·]+/u, '');
      const token = input.match(yearPart)?.[1] ?? input.match(/^(\d+)[-/.]/u)?.[1];
      if (token && cnNumber(token) === entry.year) labels.push(name);
    }
  }
  return labels.filter(Boolean).flatMap(label => [label, `【${label}】`])
    .sort((a,b) => b.length - a.length).find(label => raw.startsWith(label)) ?? '';
}
export function axisDateParts(raw, calendar, { namedMonth, numberMonthsByPosition = false } = {}) {
  if (!calendar?.axis) return undefined;
  const label = axisPrefix(raw, calendar);
  const input = label ? raw.slice(label.length).replace(/^[\s:：,，·]+/u, '')
    : !calendar.prefix && calendar.gregorian ? raw.replace(/^(?:公元|公历|公曆|西历|西曆)[\s:：,，·]*/u, '') : raw;
  const numeric = input.match(/^(?:(\d+)[-/.])?(\d{1,2})[-/.](\d{1,2})$/u);
  if (numeric) {
    const year = numeric[1] ? Number(numeric[1]) : null;
    const table = calendarForYear(calendar, year);
    return year !== null && (!validCalendarYear(year, table) || table.gregorian && numeric[1].length > 4)
      ? null : [table.prefix,year,Number(numeric[2]),Number(numeric[3])];
  }
  const match = input.match(yearPart), year = match ? cnNumber(match[1]) : null;
  calendar = calendarForYear(calendar,year);
  if (match && !validCalendarYear(year, calendar)) return null;
  const body = input.slice(match?.[0].length ?? 0).trim();
  const numericToken = body.match(monthPart);
  let month = 0, length = 0;
  if (!numberMonthsByPosition || !numericToken) {
    for (const [index, item] of calendar.axis.entries()) {
      if (item.name.length > length && body.startsWith(item.name)) { month = index + 1; length = item.name.length; }
    }
  }
  const token = !month && numericToken;
  if (token) { month = cnNumber(token[1]); length = token[0].length; }
  if (length) {
    const day = body.slice(length).trim().match(dayPart);
    if (day) {
      if (!token && !numericMonth.test(calendar.axis[month-1].name.replace(/月$/u, ''))) namedMonth?.(calendar.axis[month-1].name);
      return [calendar.prefix,year,month,cnNumber(day[1])];
    }
  }
  // 完整月名、数字月优先。简称必须能唯一地分出月和日，不靠月长猜测。
  let matchParts;
  for (const [index,item] of calendar.axis.entries()) {
    const short = axisMonthShortName(item.name);
    if (!short || !body.startsWith(short)) continue;
    const day = body.slice(short.length).trim().match(dayPart);
    if (!day) continue;
    if (matchParts) return null;
    matchParts = [calendar.prefix,year,index+1,cnNumber(day[1])];
  }
  if (matchParts) namedMonth?.(calendar.axis[matchParts[2]-1].name);
  return matchParts ?? (length ? null : undefined);
}

function normalizeTable(value) {
  if (!value || typeof value.prefix !== 'string') return null;
  const prefix = value.prefix.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/gu, '').trim();
  if (!Object.hasOwn(value, 'axis')) {
    if (prefix.length > 40 || /[\d<>\r\n]/u.test(prefix)) return null;
    return [4, 12].includes(value.months) ? { months: value.months, prefix } : null;
  }
  if (prefix.length > 24 || /[<>|｜\u0000-\u001f\u007f]/u.test(value.prefix)) return null;
  if (!Array.isArray(value.axis) || value.axis.length !== value.months || value.months < 1 || value.months > 60) return null;
  const axis = [], seen = new Set();
  let total = 0;
  for (const month of value.axis) {
    const name = typeof month?.name === 'string' ? month.name.normalize('NFKC').trim() : '';
    if (!name || name.length > 12 || /[<>|｜\u0000-\u001f\u007f]/u.test(name) || seen.has(name)
      || !Number.isInteger(month.days) || month.days < 1 || month.days > 60) return null;
    seen.add(name);
    total += month.days;
    axis.push({ name, days: month.days });
  }
  if (total > 2000) return null;
  const era = typeof value.era === 'string' ? value.era.normalize('NFKC').trim() : '';
  if (era.length > 24 || /[<>|｜\u0000-\u001f\u007f]/u.test(era)) return null;
  const gregorian = value.gregorian === true && axis.length === GREGORIAN_MONTHS.length
    && axis.every((item, index) => item.name === `${index+1}月` && item.days === GREGORIAN_MONTHS[index]);
  return { months: axis.length, prefix, axis, ...(era && era !== prefix ? { era } : {}), ...(gregorian ? {gregorian:true} : {}) };
}

// 构画按聊天解析生效月表，含未另存的内建历法。只有旧版缺少接口时才走存档兼容路径。
export function readAxisCalendar(metadata, { api, hostChatId } = {}) {
  if (!metadata || Object.hasOwn(metadata, 'sp-storage')) return null;
  if (typeof api?.getAxisCalendar === 'function') {
    if (!hostChatId) return null;
    const state = api.getAxisCalendar({ expectedChatId:hostChatId });
    if (state?.chatId !== hostChatId) return null;
    return axisFromDescriptor(state.calendar, state.anchor, {source: state.source ?? 'saved', gregorian: state.gregorian});
  }
  const data = metadata['sp-store']?.data;
  const record = data?.['date-anchor-user'];
  const anchor = hostChatId && record?.schemaVersion === 1 && record.state === 'set'
    && record.chatId === hostChatId && (!record.anchor?.chatId || record.anchor.chatId === hostChatId)
    ? record.anchor : null;
  return axisFromDescriptor(data?.['caldesc-user'], anchor);
}

export function axisFromDescriptor(descriptor, anchor, { source = 'saved', gregorian: indicated } = {}) {
  if (!Array.isArray(descriptor?.months)) return null;
  // 新版构画直接返回平闰规则。旧接口仅在明确默认来源时识别公历。
  const legacyDefault = source === 'default' && descriptor.id === 'default-gregorian' && !descriptor.title && !descriptor.era;
  // v2 快照保留实际月表与完整描述符。标题、纪年与显示形式不改变公历月长。
  const snapshot = source === 'snapshot' && typeof descriptor.id === 'string' && !!descriptor.id
    && Number.isInteger(descriptor.revision) && descriptor.revision > 0 && descriptor.weekdayCycle === 7
    && ['numeric','classical'].includes(descriptor.displayStyle) && !descriptor.absoluteCycle
    && descriptor.epochYear == null && descriptor.epochOrdinal == null && descriptor.epochWeekday == null;
  const gregorian = descriptor.kind === 'gregorian' && (indicated ?? (legacyDefault || snapshot)) === true;
  const prefix = String(descriptor.title ?? '').trim() || String(descriptor.era ?? '').trim();
  const calendar = normalizeStoryCalendar({ months: descriptor.months.length, prefix, era: descriptor.era, axis: descriptor.months, gregorian });
  // 未命名的月表也能有剧情纪年。只用同一份日期锚的名称，不用锚点日期替代楼内时间戳。
  if (calendar && !calendar.prefix && typeof anchor?.eraLabel === 'string') {
    const label = anchor.eraLabel.normalize('NFKC').trim();
    if (label.length <= 24 && !/[<>|｜\u0000-\u001f\u007f]/u.test(label)
      && Number.isInteger(anchor.month) && Number.isInteger(anchor.day) && anchor.day >= 1
      && anchor.day <= calendar.axis[anchor.month-1]?.days) calendar.prefix = label;
  }
  return calendar;
}

// 构画保存当前月表。千千结只为已确认的年份留存独立的月表，不按间隔重复。
const total = days => days.reduce((sum, count) => sum + count, 0);
export const validCalendarYear = (year, table) => Number.isSafeInteger(year) && year >= (table?.axis || !table ? 0 : 1)
  && (!table?.gregorian || year <= 9999);
export function normalizeStoryCalendar(value) {
  const base = normalizeTable(value);
  if (!base) return null;
  if (Object.hasOwn(value,'yearTables') && !Array.isArray(value.yearTables)) return null;
  if (value.activeYear !== undefined) {
    if (!validCalendarYear(value.activeYear,calendarForYear(value,value.activeYear))) return null;
    base.activeYear = value.activeYear;
  }
  if (!Object.hasOwn(value,'yearTables')) return base;
  const tables = [], seen = new Set();
  for (const entry of value.yearTables) {
    const year = entry?.year;
    if (!validCalendarYear(year,base.axis ? entry : base) || seen.has(year)) return null;
    seen.add(year);
    const manual = entry.manual === true ? { manual:true } : {};
    if (base.axis) {
      if (!Array.isArray(entry.axis)) return null;
      const snapshot = normalizeTable({...entry,months:entry.axis.length});
      if (!snapshot) return null;
      if (manual.manual && entry.original) {
        const old = entry.original;
        const original = normalizeTable({...old,months:old.axis?.length});
        if (!original?.axis || old.year !== year) return null;
        manual.original = {year,...original};
      }
      tables.push({year,...snapshot,...manual});
    } else {
      if (!Array.isArray(entry.days) || entry.days.length !== base.months ||
        entry.days.some(d => !Number.isInteger(d) || d < 1 || d > 60)) return null;
      if (manual.manual && entry.original) {
        const old = entry.original;
        if (old.year !== year || !Array.isArray(old.days) || old.days.length !== base.months ||
          old.days.some(d=>!Number.isInteger(d)||d<1||d>60)) return null;
        manual.original = {year,days:[...old.days]};
      }
      tables.push({year,days:[...entry.days],...manual});
    }
  }
  if (tables.length) base.yearTables = tables.sort((a,b) => a.year-b.year);
  return base;
}

export function calendarForYear(calendar, year) {
  const snapshot = calendar?.yearTables?.find(t => t?.year === year);
  return !snapshot ? calendar : snapshot.axis ? snapshot : { months:calendar.months,prefix:calendar.prefix,days:snapshot.days };
}
export const calendarMonthName = (calendar,month,year = null) => calendarForYear(calendar,year)?.axis?.[month-1]?.name ?? `${month}月`;
export function calendarMonthDays(calendar,year = null) {
  const table = calendarForYear(calendar,year);
  return tableMonthDays(table,year);
}

function tableMonthDays(table,year) {
  if (table?.gregorian) return year == null || year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? GREGORIAN_MONTHS : TWELVE_MONTHS;
  if (table?.axis) return table.axis.map(m => m.days);
  if (table?.days) return table.days;
  return table?.months === 4 ? FOUR_MONTHS : TWELVE_MONTHS;
}
export function calendarKey(calendar) {
  if (!calendar) return null;
  const key = [calendar.months,calendar.prefix];
  if (calendar.axis) key.push(calendar.era, calendar.axis.map(m=>[m.name,m.days]));
  if (calendar.gregorian) key.push('gregorian');
  if (calendar.yearTables?.length) key.push(calendar.yearTables);
  return JSON.stringify(key);
}

// 以元年首日为 0。只加已保存年份和基准年长的差额，跨多年无需逐年遍历。
function yearStart(calendar,year,baseLength) {
  const before = year-1;
  let day = before*baseLength;
  if (calendar.gregorian) day += Math.floor(before/4) - Math.floor(before/100) + Math.floor(before/400);
  for (const table of calendar.yearTables ?? []) {
    if (table.year >= Math.max(year,1)) break;
    // 元年首日是原点，零年只影响零年自身。
    if (table.year === 0 && year > 0) continue;
    day += (total(tableMonthDays(table,table.year))-total(tableMonthDays(calendar,table.year)))*(year === 0 ? -1 : 1);
  }
  return day;
}

// 年份未知时，跨月间隔和未观察到的闰日都取决于可能的月表。
export function knownMonthSpan(calendar,a,b,fromDay = null,toDay = null) {
  if (calendar.gregorian && b === 2 && toDay === 29 && (a !== b || fromDay !== toDay)) return false;
  if (a === b) return true;
  const start = Math.min(a,b)-1, end = Math.max(a,b)-1;
  if (calendar.gregorian && start <= 1 && end > 1) return false;
  if (!calendar.yearTables?.length) return true;
  const normal = total(calendarMonthDays(calendar).slice(start,end));
  return calendar.yearTables.every(t => !(t.gregorian && start <= 1 && end > 1)
    && total(tableMonthDays(t,t.year).slice(start,end)) === normal &&
    (!t.axis || t.axis[start]?.name === calendar.axis[start]?.name && t.axis[end]?.name === calendar.axis[end]?.name));
}

export function fixedCalendarDate(year,month,monthDay,calendar) {
  const table = calendarForYear(calendar, year);
  const days = calendarMonthDays(calendar,year);
  if (!Number.isInteger(month) || month < 1 || month > days.length || !Number.isInteger(monthDay) || monthDay < 1
    || monthDay > days[month-1] || year !== null && !validCalendarYear(year,table)) return null;
  const ordinal = total(days.slice(0,month-1)) + monthDay - 1;
  const day = year === null ? null : yearStart(calendar,year,calendar.gregorian ? 365 : total(tableMonthDays(calendar,null))) + ordinal;
  if (day !== null && !Number.isSafeInteger(day)) return null;
  const spacer = table.axis && /\d$/u.test(table.prefix) ? ' ' : '';
  return { year,month,monthDay,day,calendar,calendarOrdinal:ordinal,
    date:`${table.prefix}${year === null ? '' : spacer+year+'年'}${calendarMonthName(table,month)}${monthDay}日${year === null ? '（年份未明）' : ''}` };
}

export function shiftCalendarDate(time,days) {
  if (!time?.calendar || !Number.isInteger(time.calendarOrdinal) || !Number.isSafeInteger(days)) return null;
  const calendar = time.calendar, baseLength = calendar.gregorian && time.year !== null ? 365 : total(tableMonthDays(calendar,null));
  let ordinal = time.calendarOrdinal + days, year = time.year;
  if (year === null) {
    if (ordinal < 0 || ordinal >= baseLength) return null;
  } else if (!calendar.gregorian && !calendar.yearTables?.length) {
    year += Math.floor(ordinal/baseLength);
    ordinal = (ordinal % baseLength + baseLength) % baseLength;
  } else {
    const target = yearStart(calendar,year,baseLength) + ordinal;
    let low = calendar.axis ? 0 : 1;
    if (!Number.isSafeInteger(target) || target < yearStart(calendar,low,baseLength)) return null;
    // 跨不等长年份时，二分定位目标日所在的年份。
    let high = Math.max(year+1,2);
    while (yearStart(calendar,high,baseLength) <= target) high *= 2;
    while (low+1 < high) {
      const mid = low + Math.floor((high-low)/2);
      if (yearStart(calendar,mid,baseLength) <= target) low = mid;
      else high = mid;
    }
    year = low;
    ordinal = target - yearStart(calendar,year,baseLength);
  }
  const months = calendarMonthDays(calendar,year);
  let month = 1;
  while (ordinal >= months[month-1]) ordinal -= months[month++ - 1];
  if (year === null && !knownMonthSpan(calendar,time.month,month,time.monthDay,ordinal+1)) return null;
  return fixedCalendarDate(year,month,ordinal+1,calendar);
}
