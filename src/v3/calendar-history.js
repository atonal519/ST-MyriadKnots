import { axisFromDescriptor, calendarMonthDays, calendarKey, fixedCalendarDate, normalizeStoryCalendar } from './calendar-rules.js';
import { projectTime } from './time-engine.js';
import { resolveStoryClock } from '../story-clock.js';
import { inferCanonicalCurrentTime } from './extractor.js';
import { selectAssistantMessage } from './foundation-domain.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';

// 永远不把留存的年份写回构画。无可用活表时沿用本聊天最后确认的副本。
export function liveAxisCalendar(saved, live) {
  if (!saved?.axis || !live) return saved;
  return { ...live, ...(saved.activeYear != null ? {activeYear:saved.activeYear} : {}),
    ...(saved.yearTables?.length ? {yearTables:saved.yearTables} : {}) };
}

export function sameAxis(a,b) {
  if (!a?.axis || !b?.axis) return false;
  return calendarKey({...a,yearTables:undefined}) === calendarKey({...b,yearTables:undefined});
}

function readYear(message,live,tags,historical) {
  if (message?.is_user !== false || message.is_system || message.is_hidden || message.hidden || isMemoryExcludedMessage(message)) return null;
  const snap = live.axis ? message.extra?.gouhua_snapshot : null;
  const table = snap?.v >= 2 ? axisFromDescriptor(snap.calendar,snap.anchor,{source:'snapshot'}) : null;
  if (historical && !table) return null;
  const selected = selectAssistantMessage(message);
  if (!selected?.rawContent) return null;
  const {anchor} = snap ?? {};
  const explicit = live.yearTables?.filter(entry => entry.manual);
  const calendar = table && explicit?.length ? {...table,yearTables:explicit} : table ?? live;
  const anchored = anchor?.year != null && fixedCalendarDate(anchor.year,anchor.month,anchor.day,calendar) ? anchor.year : null;
  const raw = selected.rawContent;
  const clock = resolveStoryClock(raw,tags,calendar);
  if (clock?.status === 'ambiguous') return null;
  let date = clock?.meta?.date;
  if (!date && !historical && !clock && anchored === null) {
    const status = inferCanonicalCurrentTime(raw,{allowOpeningFallback:false,calendar});
    if (status?.kind === 'ambiguous') return null;
    date = status?.text?.split(/\s*(?:→|->|⟶)\s*/u).at(-1)?.replace(/\s+\d{1,2}[:：]\d{2}.*$/u,'');
  }
  const stamped = date && projectTime(date,null,{calendar});
  if (date && !stamped?.calendar || anchored != null && stamped?.year != null && anchored !== stamped.year) return null;
  const year = stamped?.year ?? anchored;
  return year == null ? null : {year,table};
}

// 仅在确认跟随、打开聊天、收到有效新楼时调用。普通时间计算不扫描聊天也不触发保存。
export function captureCalendarYears(saved,live,chat,{history=false,referenceTags='',newFloor=false}={}) {
  if (!saved || !Array.isArray(chat) || saved.axis && !live) return saved;
  // 四月制与十二月制只依据各自的月表和正文时间，不取构画的月长和锚点。
  if (!saved.axis) live = saved;
  const view = liveAxisCalendar(saved,live);
  const tables = new Map((saved.yearTables ?? []).map(t=>[t.year,t]));
  let active = saved.activeYear, latest = null;
  for (let i=chat.length-1; i>=0; i--) {
    const message = chat[i];
    if (!latest && message?.is_user === false && !message.is_system && !message.is_hidden && !message.hidden && !isMemoryExcludedMessage(message)) {
      latest = readYear(message,view,referenceTags,false);
      if (latest && (active == null || latest.year > active)) {
        // 旧年使用上次确认时的完整月表。跨年后即使构画改过月长，也不能倒灌到旧年。
        if (active != null && !tables.has(active)) tables.set(active,saved.axis
          ? {year:active,axis:saved.axis,prefix:saved.prefix,era:saved.era,...(saved.gregorian ? {gregorian:true} : {})}
          : {year:active,days:calendarMonthDays(saved,active)});
        active = latest.year;
      }
      if (!history || !saved.axis) break;
    } else if (history && message?.extra?.gouhua_snapshot?.v >= 2) {
      const old = readYear(message,live,referenceTags,true);
      if (old?.table && old.year < active && !tables.has(old.year)) tables.set(old.year,{year:old.year,...old.table});
    }
  }
  if (active == null) return saved;
  const changed = active !== saved.activeYear;
  const refresh = saved.axis && newFloor && latest?.year === active && !sameAxis(saved,live);
  if (!changed && !refresh && tables.size === (saved.yearTables?.length ?? 0)) return saved;
  return normalizeStoryCalendar({ ...(changed || refresh ? live : saved), activeYear:active, yearTables:[...tables.values()] }) ?? saved;
}

// 切换到另一个模式时保留已有的分年记录。仅当前模式参与推算和记忆迁移。
export function switchCalendar(previous,next,archives={}) {
  const mode = cal => cal?.axis ? 'axis' : String(cal?.months);
  if (mode(previous) === mode(next)) return {calendar:next,archives};
  const kept = {...archives};
  if (previous?.yearTables || previous?.activeYear != null) kept[mode(previous)] = previous;
  const restored = normalizeStoryCalendar(kept[mode(next)]);
  delete kept[mode(next)];
  if (!restored || mode(restored)!==mode(next)) return {calendar:next,archives:kept};
  return {calendar:next.axis ? restored : normalizeStoryCalendar({...next,activeYear:restored.activeYear,yearTables:restored.yearTables ?? []}),archives:kept};
}
