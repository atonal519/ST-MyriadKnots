import { calendarKey, normalizeStoryCalendar, calendarMonthDays, calendarForYear, validCalendarYear } from '../../v3/calendar-rules.js';
import { publicErrorMessage } from '../../public-error.js';
import { createInlineSelect } from '../inline-select.js';
import { createSettingsDrawer } from '../settings-drawer.js';

const daysText = (calendar,year,days) => calendarForYear(calendar,year).gregorian && year == null ? '365 或 366' : days.reduce((sum, day) => sum + day, 0);
const overview = calendar => `${calendar.prefix || '构画历法'} · ${calendar.months} 个月 · 全年 ${daysText(calendar,null,calendarMonthDays(calendar))} 日`;
const monthsText = calendar => calendar.axis.map((m,i) => m.name + ' ' + (calendar.gregorian && i === 1 ? '28 或 29' : m.days) + ' 日').join(' · ');

export function createCalendarControls({ element, documentRef, open, onToggle, read, save, dialog, epoch }) {
  const initial = read();
  const { drawer, summary, body } = createSettingsDrawer({
    documentRef, title: '历法选择', level: 'sub', id: 'qqj-settings-calendar', open, onToggle,
  });
  const current = element('span', 'qqj-calendar-current');
  summary.append(current);
  const selector = createInlineSelect({
    documentRef, ariaLabel: '历法选择',
    options: [{ value:'4', label:'4 个月' }, { value:'12', label:'12 个月' }, { value:'axis', label:'跟随构画「轴」' }],
    onSelect: mode => change(mode),
  });
  const prefixRow = element('label', 'qqj-auto-hide-row qqj-calendar-era');
  const prefix = element('input', 'settings-input qqj-calendar-prefix');
  prefix.type = 'text'; prefix.maxLength = 40; prefix.placeholder = '可留空，如星夜纪'; prefix.setAttribute('aria-label', '特殊纪年名称');
  prefixRow.append(element('span', '', '纪年名称'), prefix);
  const info = element('div', 'qqj-axis-info');
  const hint = element('p', 'settings-hint');
  const result = element('p', 'settings-result'); result.hidden = true; result.setAttribute('aria-live', 'polite');
  const byYear = element('div','qqj-year-tables');
  body.append(selector.node,prefixRow,info,hint,byYear,result);
  const show = (message, error = false) => {
    result.hidden = false; result.className = 'settings-result ' + (error ? 'error' : 'success'); result.textContent = message;
  };
  const modeOf = calendar => calendar?.axis ? 'axis' : String(calendar?.months ?? 12);
  let yearVisible = false, editingYear = '', saving = false;

  function yearsPanel(previous) {
    const cal = previous.calendar ?? {months:12,prefix:''};
    const { drawer: section,body:editor,summary:heading } = createSettingsDrawer({
      documentRef,title:'分年历法',level:'sub',open:yearVisible,onToggle:open => { yearVisible = open; },
    });
    const tables = cal.yearTables ?? [];
    if (tables.length) heading.append(element('span','qqj-year-count',`已存 ${tables.length} 年`));
    const years = element('div','qqj-year-choices');
    const line = element('label','qqj-auto-hide-row qqj-calendar-era');
    const yearInput = element('input','settings-input qqj-calendar-prefix');
    yearInput.disabled = false;
    yearInput.type = 'text'; yearInput.inputMode = 'numeric'; yearInput.placeholder = '输入剧情年份';
    yearInput.setAttribute('aria-label','剧情年份');
    yearInput.value = editingYear || String(cal.activeYear ?? '');
    line.append(element('span','','年份'),yearInput);
    const edit = element('div','qqj-year-editor');
    const button = (title,action) => {
      const node = element('button','secondary-action compact',title);
      node.type = 'button'; node.disabled = false; node.addEventListener('click',action);
      return node;
    };
    const display = () => {
      edit.replaceChildren();
      editingYear = yearInput.value.normalize('NFKC').trim();
      if (!editingYear) return;
      const year = Number(editingYear);
      if (!/^\d+$/u.test(editingYear) || !validCalendarYear(year,calendarForYear(cal,year))) {
        edit.append(element('p','settings-hint','请填写有效的年份数字。')); return;
      }
      const table = calendarForYear(cal,year);
      const existing = tables.find(t=>t.year === year);
      const source = existing ? existing.manual ? '手动指定' : '已留存' : cal.axis ? '构画月表' : '基础月表';
      const values = calendarMonthDays(cal,year);
      const grid = element('div','qqj-year-grid');
      const caption = element('p','settings-hint');
      const title = i => table.axis?.[i]?.name ?? (cal.months === 4 ? ['春','夏','秋','冬'][i] : (i+1)+'月');
      const fields = values.map((days,i)=>{
        const label = element('label');
        const input = element('input','settings-input settings-num');
        input.disabled = false; input.type = 'text'; input.inputMode = 'numeric'; input.maxLength = 2;
        input.value = String(days); input.setAttribute('aria-label',title(i)+'天数');
        label.append(element('span','',title(i)),input); grid.append(label);
        return input;
      });
      const actions = element('div','qqj-year-choices');
      const revised = () => fields.map(node=>{
        const day = node.value.normalize('NFKC').trim();
        return /^\d{1,2}$/u.test(day) && Number(day)>=1 && Number(day)<=60 ? Number(day) : NaN;
      });
      const apply = button('保存该年',async () => {
        const days = revised();
        if (days.some(Number.isNaN)) return;
        const changes = days.flatMap((d,i)=>d===values[i]?[]:[title(i)+' '+values[i]+' → '+d+' 天']);
        const original = existing?.manual ? existing.original : existing;
        const entry = table.axis ? {year,manual:true,prefix:table.prefix,era:table.era,
          axis:table.axis.map((m,i)=>({name:m.name,days:days[i]})),...(original ? {original} : {})} : {year,days,manual:true,...(original ? {original} : {})};
        const next = normalizeStoryCalendar({...cal,yearTables:[...tables.filter(t=>t.year!==year),entry]});
        if (!next) { show('请核对每月天数，全年最多 2000 天。',true); return; }
        await commit(previous,next,'保存 '+year+' 年的月表',
          [changes.join('、'), cal.axis ? '仅在当前聊天的这一年生效。其他年份和构画原表保持不变。' : '仅在当前聊天的这一年生效。其他年份保持原样。'].filter(Boolean).join('\n'));
      });
      const sync = () => {
        const days = revised(), total = days.reduce((a,b)=>a+b,0);
        apply.disabled = !Number.isInteger(total) || total>2000;
        caption.textContent = apply.disabled ? '每月请填 1 至 60 天，全年最多 2000 天。' : (days.some((d,i)=>d!==values[i]) ? '待保存' : source)+' · 全年 '+total+' 天';
      };
      for (const field of fields) field.addEventListener('input',sync);
      sync(); actions.append(apply);
      if (existing?.manual) actions.append(button('撤销指定',async () => {
        const remaining = tables.filter(t=>t.year!==year);
        if (existing.original) remaining.push(existing.original);
        await commit(previous,normalizeStoryCalendar({...cal,yearTables:remaining}),'撤销 '+year+' 年的指定月表',
          existing.original ? '恢复该年自动留存的月表。' : '该年重新使用基础月表。');
      }));
      edit.append(caption,grid,actions);
    };
    for (const t of tables) years.append(button(t.year+' 年',()=>{
      yearInput.value = String(t.year); display();
    }));
    yearInput.addEventListener('input',display);
    editor.append(element('p','settings-hint',tables.length ? '选择已存年份查看月表，也可以输入其他年份。' : '输入剧情年份，按需要修改各月天数。'),years,line,edit);
    display(); return section;
  }

  function render() {
    const previous = read({includeAxis:true});
    const {chatId,calendar,axisCalendar} = previous;
    const following = Boolean(calendar?.axis);
    const disabled = !chatId || chatId !== initial.chatId;
    selector.setValue(modeOf(calendar));
    selector.setDisabled(disabled || saving);
    prefix.value = calendar?.prefix ?? '';
    prefix.disabled = disabled || following || saving;
    prefixRow.hidden = following;
    current.textContent = disabled ? '' : following
      ? (axisCalendar ? '跟随构画' : '构画副本') : (calendar?.months ?? 12)+' 个月';
    info.hidden = !following; info.replaceChildren();
    if (following) {
      const header = element('div','qqj-calendar-summary');
      const year = calendar.activeYear;
      const active = calendarForYear(calendar,year);
      const days = calendarMonthDays(calendar,year);
      header.append(element('strong','',(active.prefix || '构画历法')+(year == null?'':' '+year+' 年')),
        element('span','',`${active.months} 个月，全年 ${daysText(calendar,year,days)} 天`));
      const list = element('ol','qqj-calendar-months');
      list.setAttribute('aria-label','各月天数');
      for (const [index,month] of active.axis.entries()) {
        const item = element('li');
        item.append(element('span','',month.name),element('small','',(active.gregorian && year == null && index === 1 ? '28 或 29' : days[index])+' 天'));list.append(item);
      }
      info.append(header,list);
    }
    hint.textContent = disabled ? '打开聊天后可选择历法。' : following
      ? !axisCalendar ? '暂时读不到构画历法，沿用上次留存的月表。'
        : calendar.activeYear == null ? '跟随当前聊天的构画月表。识别到剧情年份后自动分年记录。'
        : calendarForYear(calendar,calendar.activeYear).manual ? '该年已手动指定，其他年份继续跟随构画。' : '跨年后自动保留旧月表，新一年跟随构画。'
      : calendar?.activeYear != null
        ? `${calendar.prefix}${calendar.activeYear} 年共 ${calendarMonthDays(calendar,calendar.activeYear).reduce((a,b)=>a+b,0)} 天。跨年自动留存，指定月长只在该年生效。`
        : '仅当前聊天生效。'+(calendar?.months===4 ? '春夏秋冬默认各 30 天，按此推算时间间隔。' : '默认按平年推算时间间隔，二月 28 天。')+'跨年自动留存月表。';
    byYear.replaceChildren();
    byYear.hidden = disabled || (following && !axisCalendar);
    if (!byYear.hidden) byYear.append(yearsPanel(previous));
  }
  drawer.addEventListener('toggle',()=>{if(drawer.open) render();});

  async function commit(previous,next,title,body) {
    if (saving || !next || !previous.chatId || previous.chatId !== initial.chatId) return;
    const active = epoch();
    saving=true; selector.setValue(modeOf(next)); selector.setDisabled(true);
    prefix.disabled=true;result.hidden=true;
    try {
      const ok = await dialog?.confirm?.({title,body,confirmText:'确认',cancelText:'取消'});
      if (!ok || epoch() !== active) return;
      const now = read({includeAxis:true});
      if (now.chatId !== initial.chatId) return;
      if (calendarKey(previous.calendar)!==calendarKey(now.calendar) || previous.calendar?.activeYear!==now.calendar?.activeYear ||
          (next.axis && calendarKey(now.axisCalendar)!==calendarKey(previous.axisCalendar))) {
        show('历法已变化，请重新核对后再确认。',true);return;
      }
      await save({chatId:initial.chatId,calendar:next});
      if (modeOf(next)!==modeOf(previous.calendar)) {editingYear='';yearVisible=false;}
      if (epoch()===active && (!next.axis || next.yearTables || previous.calendar?.yearTables)) show('已保存到当前聊天。');
    } catch(error) {
      if(epoch()===active) show(publicErrorMessage(error,{fallback:'历法未保存，请重试。'}),true);
    } finally {saving=false;render();}
  }
  async function change(mode) {
    const previous = read({includeAxis:true}), saved = previous.calendar;
    if (!previous.chatId || previous.chatId!==initial.chatId) {render();return;}
    const next = mode==='axis' ? (saved?.axis && previous.axisCalendar ? saved : previous.axisCalendar)
      : normalizeStoryCalendar({...(modeOf(saved)===mode ? saved : {}),months:Number(mode),prefix:saved?.axis?'':prefix.value});
    if (!next) {
      render();
      const missing = previous.axisApiAvailable
        ? '构画暂未返回当前聊天的历法。请检查此角色是否已启用构画。已保留原设置。'
        : '未检测到构画的历法接口。请更新构画并刷新酒馆，或在旧版「轴 → 历法管理」中保存当前历法。已保留原设置。';
      show(mode==='axis' ? missing : '纪年名称请勿包含数字或尖括号。',true);return;
    }
    if (calendarKey(saved)===calendarKey(next)) {render();return;}
    const text = next.axis ? [overview(next),monthsText(next),'识别到剧情年份后，跨年自动保留旧月表。不改写构画和旧楼。'].join('\n')
      : `当前聊天将使用 ${mode} 个月的历法，${next.prefix?'纪年名为'+next.prefix:'不设纪年前缀'}。原有日期文字不变。`;
    await commit(previous,next,next.axis?'跟随构画「轴」':'确认历法',text+
      (saved?.yearTables && mode!==modeOf(saved)?'\n切回原历法时会恢复已存的分年记录。':''));
  }
  prefix.addEventListener('change',()=>change(modeOf(read().calendar)));
  render();
  return [drawer];
}
