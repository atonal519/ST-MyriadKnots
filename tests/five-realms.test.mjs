import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTime, shiftTime, timeDistance, timeHours, storyTimeFields, formatStoryTimeFields, createTimeBodyRequest } from '../src/v3/time-engine.js';
import { normalizeStoryCalendar, readAxisCalendar, calendarKey } from '../src/v3/calendar-rules.js';
import { parseClockFields, parseSharedStoryClock } from '../src/story-clock.js';
import { readTimeBody, readRecentBodyStoryTimes } from '../src/v3/time-body.js';
import { projectQianshiTimeline } from '../src/v3/qianshi-domain.js';
import { projectAnnualSettings } from '../src/v3/time-annual-setting.js';
import { createSettingsStore } from '../src/settings.js';

const names = ['无月','虹月','微月','焰月','祭月','朔月','芒月'];
const months = () => names.map(name => ({ name, days: 50 }));
const axis = (list = months(), title = '星夜纪') => ({ 'sp-store': { data: { 'caldesc-user': { kind: 'custom', title, era: '古历', months: list } } } });
const seven = readAxisCalendar(axis());
const read = (raw, calendar = seven) => projectTime(raw, null, { calendar });
test('千事沿用分年表识别省略月字的旧记录，与完整月名和数字月同日排序', () => {
  const calendar = normalizeStoryCalendar({ ...seven, prefix:'新历',
    yearTables:[{year:30020,prefix:'旧历',axis:months().map((m,i)=>i===1?{...m,days:15}:m)}] });
  const events = ['旧历30020年虹15日 22:30','旧历30020年虹月15日 21:00','旧历30020年2月15日 23:00']
    .map((storyTime,i)=>({id:String(i),storyTime,timeManuallyEdited:true}));
  const before = structuredClone(events);
  const timeline = projectQianshiTimeline({events},calendar);
  assert.deepEqual(timeline.undatedEventIds,[]);
  assert.equal(timeline.segments.length,1);
  assert.deepEqual(timeline.segments[0].groups.map(g=>[g.period,g.day,g.eventIds]),[['旧历30020年虹月','15日',['1','0','2']]]);
  assert.deepEqual(events,before);
  assert.equal(read('旧历30020年虹16日',calendar).date,null);
  assert.equal(parseClockFields('date=旧历30020年虹16日 | weekday=未知 | time=22:30',calendar).complete,false);
  assert.equal(read('新历30021年虹十六日',calendar).date,'新历30021年虹月16日');
});

test('月格按当年月名补全并校验天数，完整月名优先，歧义日期不猜',()=>{
  const fields={year:'19',month:'虹',day:'47'};
  assert.equal(formatStoryTimeFields(fields,selected),'19年虹月47日');
  assert.throws(()=>formatStoryTimeFields({...fields,day:'48'},selected),/虹月只有 47 天/u);
  const exact = readAxisCalendar(axis([{name:'虹',days:30},{name:'虹月',days:45}]));
  assert.equal(formatStoryTimeFields({...fields,day:'15'},exact),'19年虹15日');
  assert.equal(read('19年虹15日',exact).month,1);
  assert.equal(read('19年虹月15日',exact).month,2);
  const overlap = readAxisCalendar(axis([{name:'虹月',days:30},{name:'虹十月',days:25},{name:'二月',days:30}]));
  assert.equal(read('星夜纪19年虹十五日',overlap).date,null);
  assert.equal(read('星夜纪19年二十五日',overlap).date,null);
  assert.equal(read('星夜纪19年虹十月五日',overlap).month,2);
});

test('轴历法千事编辑预填不丢数字月第50日，保留实际前缀和时间段', () => {
  assert.deepEqual(storyTimeFields('7年6月50日 09:00',seven),{prefix:'',year:'7',month:'6',day:'50',clock:'09:00'});
  const fields = storyTimeFields('古历七年朔月五十日 09:00~11:00',seven);
  assert.deepEqual(fields,{prefix:'古历',year:'7',month:'朔月',day:'50',clock:'09:00~11:00'});
  assert.equal(formatStoryTimeFields(fields,seven),'古历7年朔月50日 09:00~11:00');
  assert.throws(()=>formatStoryTimeFields({...fields,day:'51'},seven),/50/);
});
test('轴历法正文状态栏第50日可供召回，使用轴前后不改变原始指纹',async()=>{
  const host={chat:[{is_user:false,mes:'<status>当前时间：7年6月50日 08:00</status>\n出发。'}]};
  const source={root:{chatId:'test'},floors:[],floorMemories:[]};
  const configured = await readTimeBody(source,host,{calendar:seven});
  assert.equal(configured.bodyFloors[0].observationTime.date,'星夜纪7年朔月50日');
  assert.equal(configured.bodyFloors[0].timeSourceFingerprint,(await readTimeBody(source,host)).bodyFloors[0].timeSourceFingerprint);
  assert.equal((await readRecentBodyStoryTimes(host,{calendar:seven}))[0].observationTime.monthDay,50);
});

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const frozenYear = (year, month, days) => ({year, prefix:seven.prefix, era:seven.era,axis:months().map((m,i)=>i===month-1?{...m,days}:m)});
const selected = normalizeStoryCalendar({ ...seven, yearTables:[frozenYear(19,2,47),frozenYear(8,6,51)] });
test('指定年份按当年的整张月表计算，跨年加减既能延长也能缩短月份', () => {
  assert.deepEqual(selected.yearTables.map(t=>t.year),[8,19]);
  assert.notEqual(calendarKey(selected),calendarKey(seven));
  assert.equal(normalizeStoryCalendar({...seven,yearTables:[frozenYear(3,1,5),frozenYear(3,1,6)]}),null);
  assert.deepEqual(normalizeStoryCalendar({...seven,yearTables:[]}),seven);
  const when = raw => read(raw,selected);
  for (const yr of [1,7,8,9,14,15,18,19,20,21,26]) {
    const extra = yr===8;
    const last = when(yr+'年朔月50日');
    assert.equal(shiftTime(last,1).date,'星夜纪'+yr+'年'+(extra?'朔月51日':'芒月1日'));
    assert.equal(timeDistance(when(yr+'年无月1日'),when((yr+1)+'年无月1日')),extra?351:yr===19?347:350);
    assert.equal(shiftTime(when(yr+'年芒月1日'),-1).date,'星夜纪'+yr+'年朔月'+(extra?51:50)+'日');
    assert.equal(when(yr+'年朔月51日').date!==null,extra);
    assert.equal(when(yr+'年朔月52日').date,null);
    assert.equal(parseClockFields('date='+yr+'年6月51日 | weekday=未知 | time=11:00',selected).complete,extra);
  }
  const begin = when('7年无月1日'), end = when('20年无月1日');
  assert.equal(timeDistance(begin,end),4548);
  assert.equal(shiftTime(begin,4548).date,end.date);
  assert.equal(shiftTime(end,-4548).date,begin.date);
  assert.equal(timeHours(when('8年朔月50日 23:30'),when('8年芒月1日 00:30')),25);
  assert.equal(timeDistance(when('朔月50日'),when('芒月1日')),null);
  assert.equal(shiftTime(when('朔月50日'),1).date,null);
  assert.equal(timeDistance(when('芒月1日'),when('芒月2日')),1);
  assert.equal(when('朔月51日').date,null);
  assert.equal(shiftTime(when('19年虹月47日'),1).date,'星夜纪19年微月1日');
});
test('历年变化兼容月名、月数和纪年更换，适用于不同世界观',()=>{
  const calendar=normalizeStoryCalendar({...seven,yearTables:[{year:30,prefix:'古纪',axis:[{name:'云季',days:11},{name:'水季',days:22}]}]});
  const old=read('古纪30年水季22日',calendar);
  assert.equal(shiftTime(old,1).date,'星夜纪31年无月1日');
  assert.equal(shiftTime(read('31年无月1日',calendar),-1).date,old.date);
  assert.equal(read('30年3月1日',calendar).date,null);
  assert.equal(read('30年水季23日',calendar).date,null);
  assert.equal(formatStoryTimeFields(storyTimeFields('古纪30年水季22日',calendar),calendar),'古纪30年水季22日');
  assert.equal(projectQianshiTimeline({events:[{id:'a',storyTime:old.date}]},calendar).segments[0].groups[0].period,'古纪30年水季');
});
test('朔日进入正文、千事、年度提醒和推演，未选择的年份不沿用朔日', async () => {
  const when = raw => read(raw,selected);
  const stamp = (tag, date) => '<!-- '+tag+'-end | date='+date+' | weekday=未知 | time=09:30 -->';
  const msg = stamp('QQJ','星夜纪八年朔月五十一日')+stamp('SDC','星夜纪8年6月51日');
  const parsed = parseSharedStoryClock(msg,selected);
  assert.equal(parsed.endMeta.complete,true);
  assert.equal(parsed.ambiguous,false);
  const source = await readTimeBody({root:{chatId:'test'},floors:[],floorMemories:[]},{chat:[{is_user:false,mes:'祭日。'+msg}]},{calendar:selected});
  assert.equal(source.bodyFloors[0].observationTime.monthDay,51);
  const fields = storyTimeFields('星夜纪八年朔月五十一日 09:30',selected);
  assert.equal(formatStoryTimeFields(fields,selected),'星夜纪8年朔月51日 09:30');
  assert.throws(()=>formatStoryTimeFields({...fields,year:'7'},selected),/50/);
  const timeline=projectQianshiTimeline({events:['8年芒月1日','8年朔月五十一日','8年朔月50日'].map((storyTime,i)=>({id:String(i),storyTime}))},selected);
  assert.deepEqual(timeline.segments[0].groups.map(g=>g.day),['50日','51日','1日']);
  for(const year of [7,8,9]){
    const now=when(year+'年朔月50日'), request=createTimeBodyRequest({root:{chatId:'test'}},[],{observationTime:now});
    assert.deepEqual(request.calendarRule.yearTables.map(t=>t.year),[8,19]);
    assert.equal(request.calendarRule.monthDays[5],year===8?51:50);
    const records=[{sourceKey:'a',items:['芒月1日','每年朔月51日','朔月五十一日'].map(originalDate=>({originalDate,label:'生日',category:'birthday'}))}];
    const items=projectAnnualSettings(records,now).items;
    assert.deepEqual(items.map(it=>it.distance),year===8?[2,1,1]:[1,null,null]);
  }
  const extensionSettings={};
  createSettingsStore({extensionSettings,save(){}}).update({storyCalendars:{[id]:selected}});
  assert.deepEqual(createSettingsStore({extensionSettings,save(){}}).get().storyCalendars[id],selected);
});

import { captureCalendarYears, liveAxisCalendar, sameAxis, switchCalendar } from '../src/v3/calendar-history.js';
test('四月制和十二月制可单独改一年，切换模式、重新加载后仍保留',()=>{
  const four = normalizeStoryCalendar({months:4,prefix:'启航',yearTables:[{year:27,days:[30,29,30,33]}]});
  const twelve = normalizeStoryCalendar({months:12,prefix:'',yearTables:[{year:2023,days:[31,30,31,30,31,30,31,31,30,31,30,31]}]});
  assert.equal(shiftTime(read('启航27年夏29日',four),1).date,'启航27年3月1日');
  assert.equal(shiftTime(read('启航27年冬33日',four),1).date,'启航28年1月1日');
  assert.equal(shiftTime(read('启航28年春1日',four),-1).date,'启航27年4月33日');
  assert.equal(read('启航28年冬31日',four).date,null);
  assert.equal(timeDistance(read('启航26年春1日',four),read('启航28年春1日',four)),242);
  assert.equal(parseClockFields('date=启航27年冬33日 | weekday=未知 | time=23:30',four).complete,true);
  assert.equal(shiftTime(read('2023-02-28',twelve),2).date,'2023年2月30日');
  assert.equal(shiftTime(read('2024-02-28',twelve),1).date,'2024年3月1日');
  assert.equal(timeDistance(read('2022-01-01',twelve),read('2025-01-01',twelve)),1097);
  assert.equal(shiftTime(read('2023年3月1日',twelve),-1).date,'2023年2月30日');
  const real = normalizeStoryCalendar({months:12,prefix:''});
  assert.equal(shiftTime(read('2024-02-28',real),1).date,'2024年3月1日');
  assert.equal(read('2023年2月29日',real).date,null);
  assert.equal(timeDistance(read('2023-02-28',real),read('2023-02-28',twelve)),null);
  const first=switchCalendar(four,twelve);
  const second=switchCalendar(twelve,seven,first.archives);
  const extensionSettings={};
  createSettingsStore({extensionSettings,save(){}}).update({storyCalendars:{[id]:real},storyCalendarArchives:{[id]:second.archives}});
  const loaded=createSettingsStore({extensionSettings,save(){}}).get();
  const third=switchCalendar(seven,{months:4,prefix:'启航'},loaded.storyCalendarArchives[id]);
  assert.deepEqual(third.calendar,four);
  assert.deepEqual(switchCalendar(third.calendar,{months:12,prefix:''},third.archives).calendar,twelve);
});

test('四月制与十二月制按剧情年份自动留存，无构画也能跨年，指定年份优先',()=>{
  for (const n of [4,12]){
    const base=n===4?[30,30,30,30]:[31,28,31,30,31,30,31,31,30,31,30,31];
    const manual=[...base];manual[1]=n===4?33:29;
    const start=normalizeStoryCalendar({months:n,prefix:'',yearTables:[{year:2025,days:manual,manual:true}]});
    const floor=y=>({is_user:false,mes:'<!-- QQJ-end | date='+(n===4?y+'年春1日':y+'-01-01')+' | weekday=未知 | time=10:00 -->'});
    const one=captureCalendarYears(start,null,[floor(2024)]);
    const two=captureCalendarYears(one,null,[floor(2025)],{newFloor:true});
    const three=captureCalendarYears(two,null,[floor(2026)],{newFloor:true});
    assert.equal(one.activeYear,2024);assert.equal(two.activeYear,2025);assert.equal(three.activeYear,2026);
    assert.deepEqual(three.yearTables.map(t=>t.year),[2024,2025]);
    assert.deepEqual(three.yearTables[0].days,base);
    assert.deepEqual(three.yearTables[1].days,manual);
    assert.equal(three.yearTables[0].manual,undefined);
    assert.equal(three.yearTables[1].manual,true);
    assert.equal(captureCalendarYears(three,null,[floor(2024)]),three);
    assert.equal(shiftTime(read('2024年2月'+base[1]+'日',three),1).date,'2024年3月1日');
    assert.equal(shiftTime(read('2025年2月'+base[1]+'日',three),1).date,'2025年2月'+(base[1]+1)+'日');
    assert.equal(shiftTime(read('2026年2月'+base[1]+'日',three),1).date,'2026年3月1日');
    const saved=switchCalendar(three,seven);
    assert.deepEqual(switchCalendar(seven,{months:n,prefix:''},saved.archives).calendar,three);
    assert.equal(timeDistance(read('2024年1月1日',three),read('2026年1月1日',three)),n===4?243:731);
  }
});
test('十二月制不套现实闰年，按手填月长校验时间戳、年度提醒、跨年和推演',()=>{
  const base = {months:12,prefix:''};
  const patch=(year,feb)=>({year,manual:true,days:[31,feb,31,30,31,30,31,31,30,31,30,31]});
  const custom=normalizeStoryCalendar({...base,yearTables:[patch(2024,28),patch(2026,29)]});
  assert.ok(custom);
  const when = raw=>read(raw,custom);
  assert.equal(shiftTime(when('2024-02-28'),1).date,'2024年3月1日');
  assert.equal(when('2024-02-29').date,null);
  assert.equal(shiftTime(when('2024-03-01'),-1).date,'2024年2月28日');
  assert.equal(shiftTime(when('2026-02-28'),1).date,'2026年2月29日');
  assert.equal(shiftTime(when('2028-02-28'),1).date,'2028年3月1日');
  assert.equal(timeDistance(when('2023-01-01'),when('2029-01-01')),2191);
  for (const y of [2024,2026,2028]){
    const feb=y===2026?29:28;
    const last=when(y+'年2月'+feb+'日 23:59');
    assert.equal(timeHours(last,when(y+'年3月1日 00:59')),1);
    assert.equal(shiftTime(when(y+'-12-31'),1).date,(y+1)+'年1月1日');
    assert.equal(shiftTime(when((y+1)+'-01-01'),-1).date,y+'年12月31日');
    assert.equal(parseClockFields('date='+y+'-02-29 | weekday=未知 | time=18:00',custom).complete,feb===29);
    const request=createTimeBodyRequest({root:{chatId:'test'}},[],{observationTime:last});
    assert.equal(request.calendarRule.monthDays[1],feb);
    assert.equal(request.calendarRule.leapYears,false);
    const anniversary=projectAnnualSettings([{sourceKey:'b',items:[{originalDate:'2月29日',label:'生日',category:'birthday'}]}],last).items[0];
    assert.equal(anniversary.distance,feb===29?0:null);
  }
  assert.throws(()=>formatStoryTimeFields({year:'2024',month:'2',day:'29'},custom),/28/);
});
test('分年历法的空格与中文相对日期不落到系统时间计算',()=>{
  const twelve={months:12,prefix:'',yearTables:[{year:2025,manual:true,days:[31,29,31,30,31,30,31,31,30,31,30,31]}]};
  for (const [calendar,raw] of [[twelve,'2025年2月28日'],[selected,'星夜纪8年朔月50日'],[{months:4,prefix:''},'31年冬30日']]){
    const start=read(raw,calendar);
    for (const [phrase,days] of [['1 天后',1],['一 日后',1],['1 周后',7],['1 日前',-1],['两 天 后',2]]) {
      const projected=projectTime(phrase,start,{calendar});
      assert.equal(projected.date,shiftTime(start,days).date,phrase);
      assert.equal(timeDistance(start,projected),days);
    }
  }
  assert.equal(read('2025 年 2 月 29 日',twelve).date,'2025年2月29日');
  assert.equal(read('2024 年 2 月 29 日',twelve).date,null);
  assert.equal(parseClockFields('date=2024 年 2 月 29 日 | weekday=未知 | time=10:30',twelve).complete,false);
  assert.equal(parseClockFields('date=2025 年 2 月 29 日 | weekday=未知 | time=10:30',twelve).complete,true);
});
const table = (days,month=6) => {
  const list=months(); list[month-1].days=days;
  return readAxisCalendar(axis(list));
};
const message = (year, rule, anchorYear=year) => ({
  is_user:false,mes:'正文<!-- SDC-end | date='+year+'年无月1日 | weekday=未知 | time=09:30 -->',
  ...(rule?{extra:{gouhua_snapshot:{v:2,calendar:axis(rule.axis)['sp-store'].data['caldesc-user'],anchor:{year:anchorYear,month:1,day:1}}}}:{})
});
test('初次跟随用旧楼快照补齐历年，跨年冻结上一年，读取不写构画',()=>{
  const chat=[message(2031,table(47)),message(2031,table(48)),message(2032,table(51)),message(2033,seven)];
  const before=JSON.stringify(chat);
  const start=captureCalendarYears(seven,seven,chat,{history:true});
  assert.equal(start.activeYear,2033);
  assert.deepEqual(start.yearTables.map(t=>[t.year,t.axis[5].days]),[[2031,48],[2032,51]]);
  assert.equal(JSON.stringify(chat),before);
  const now=table(43,2);
  chat.push(message(2034,now));
  const next=captureCalendarYears(start,now,chat);
  assert.equal(next.activeYear,2034);
  assert.equal(read('2033年虹月50日',next).monthDay,50);
  assert.equal(read('2034年虹月50日',next).date,null);
  assert.equal(read('2032年朔月51日',next).monthDay,51);
  assert.equal(timeDistance(read('2031年无月1日',next),read('2035年无月1日',next)),1392);
  assert.equal(sameAxis(next,now),true);
  assert.equal(sameAxis(next,seven),false);
  assert.deepEqual(liveAxisCalendar(next,null),next);
  assert.deepEqual(captureCalendarYears(next,now,[message(2031,seven)]),next);
  assert.deepEqual(liveAxisCalendar(next,seven).yearTables,next.yearTables);
  const settings={};createSettingsStore({extensionSettings:settings,save(){}}).update({storyCalendars:{[id]:next}});
  assert.deepEqual(createSettingsStore({extensionSettings:settings,save(){}}).get().storyCalendars[id],next);
});
test('无历史快照也能留住上一年，年份只取可信消息，手动表优先',()=>{
  const start=captureCalendarYears(seven,seven,[message(6)]);
  const live=table(51);
  const next=captureCalendarYears(start,live,[message(7)]);
  assert.equal(next.activeYear,7);assert.equal(next.yearTables[0].year,6);
  assert.equal(read('6年朔月51日',next).date,null);
  assert.equal(read('7年朔月51日',next).monthDay,51);
  assert.equal(captureCalendarYears(next,live,[{is_user:false,mes:'我们约好999年见。'}]),next);
  for(const msg of [message(9,seven,10),{...message(10),is_user:true},{...message(10),is_hidden:true},
    {...message(10),extra:{qianqianjie_memory_excluded:true}},{is_user:false,mes:'<!-- SDC-end | date=朔月40日 | weekday=未知 | time=09:00 -->'}]){
    assert.equal(captureCalendarYears(next,live,[msg]),next);
  }
  const back=captureCalendarYears(next,seven,[{is_user:false,mes:'<status>当前时间：8年无月1日 07:30</status>'}]);
  assert.equal(back.activeYear,8);
  assert.equal(read('7年朔月51日',back).monthDay,51);
  assert.equal(read('8年朔月51日',back).date,null);
  const manual=normalizeStoryCalendar({...back,yearTables:[...back.yearTables,{...frozenYear(8,4,39),manual:true}]});
  const keep=captureCalendarYears(manual,seven,[message(8,seven),message(9,seven)],{history:true});
  assert.equal(read('8年焰月40日',keep).date,null);
  assert.equal(read('9年焰月40日',keep).monthDay,40);
  assert.equal(keep.yearTables.at(-1).manual,true);
});


test('七个月完全按轴定义，任何年份都不另加天数，改月长后重新计算', () => {
  assert.equal(seven.axis.length, 7);
  assert.equal(normalizeStoryCalendar({months:7,prefix:'星夜纪'}), null, '月数不代表规则');
  for (const [i, name] of names.entries()) {
    const end = read('星夜纪七年' + name + '五十日');
    assert.equal(end.month, i + 1);
    assert.equal(end.monthDay, 50);
    assert.equal(shiftTime(end, 1).date, i === 6 ? '星夜纪8年无月1日' : '星夜纪7年' + names[i + 1] + '1日');
    assert.equal(read('星夜纪7年' + name + '51日').date, null);
  }
  assert.equal(read('7年8月1日').date, null);
  assert.equal(timeDistance(read('1年无月1日'), read('8年无月1日')), 2450);
  assert.equal(timeHours(read('7年朔月50日 23:00'),read('7年芒月1日 00:00')), 1);
  assert.equal(shiftTime(shiftTime(read('8年无月1日'), -1), -1).date,'星夜纪7年芒月49日');
  assert.equal(timeDistance(read('朔月50日'), read('芒月1日')), 1);
  assert.equal(timeDistance(read('芒月50日'), read('无月1日')), null);
  assert.equal(timeDistance(read('空灵纪7年无月1日'), read('星夜纪7年无月1日')), null);
  const custom = months(); custom[5].days = 51;
  const changed = readAxisCalendar(axis(custom));
  assert.notEqual(calendarKey(changed),calendarKey(seven));
  assert.equal(timeDistance(read('7年朔月50日', changed),read('7年芒月1日', changed)), 2);
  assert.equal(shiftTime(read('7年朔月50日', changed), 1).date, '星夜纪7年朔月51日');
  assert.equal(read('古历七年虹月初一').day, read('7年二月一日').day);
  assert.equal(read('星夜纪7年5月第40日').monthDay,40);
  assert.equal(shiftTime(read('星夜纪7年芒月50日'), 1).date, '星夜纪8年无月1日');
  assert.equal(read('7年朔月50日').raw,'7年朔月50日');
});

test('QQJ 和 SDC 的月名和数字时间戳同日，千事、近期事项与年度提醒采用轴的月长', async () => {
  const stamp = (tag, date) => '<!-- ' + tag + '-end | date=' + date + ' | weekday=未知 | time=12:30 -->';
  const end = stamp('QQJ','星夜纪7年朔月50日') + stamp('SDC','星夜纪7年6月50日');
  const clock = parseSharedStoryClock(end, seven);
  assert.equal(clock.ambiguous, false);
  assert.equal(clock.endMeta.complete, true);
  for (const raw of ['星夜纪6年朔月51日','7年无月51日','7年虹月六十日','7年8月1日']) {
    assert.equal(parseClockFields('date=' + raw + ' | weekday=未知 | time=11:00', seven).complete, false, raw);
  }
  const dates = ['星夜纪7年朔月49日','星夜纪七年朔月五十日','星夜纪7年芒月1日'];
  const host = { chat: dates.map(raw => ({ is_user: false, mes: '日记' + stamp('SDC', raw) })) };
  const reachable = { root: { chatId: 'test' }, floors: [], floorMemories: [] };
  const source = await readTimeBody(reachable, host, { calendar: seven }), legacy = await readTimeBody(reachable, host);
  assert.deepEqual(source.bodyFloors.map(f => f.timeSourceFingerprint), legacy.bodyFloors.map(f => f.timeSourceFingerprint));
  assert.equal(timeHours(source.bodyFloors[0].observationTime, source.bodyFloors[2].observationTime), 48);
  const graph = projectQianshiTimeline({ events: dates.map((storyTime, i) => ({ id: String(i), storyTime })).reverse() }, seven);
  assert.deepEqual(graph.segments[0].groups.map(g => g.day), ['49日','50日','1日']);
  assert.equal(graph.segments[0].groups[2].period, '星夜纪7年芒月');
  const request = createTimeBodyRequest(reachable, [], { observationTime: read('7年朔月50日') });
  assert.deepEqual(request.calendarRule.monthDays, [50,50,50,50,50,50,50]);
  assert.equal(request.calendarRule.leapYears,false);
  const records = [{sourceKey:'a',items:[{originalDate:'芒月1日',label:'生日',category:'birthday'}]}];
  assert.equal(projectAnnualSettings(records, read('7年朔月50日')).items[0].distance,1);
});

test('构画历法只读、逐聊天保存、拒绝不完整或未迁回的旧存档', () => {
  const metadata = axis([{name:'霜月',days:22},{name:'晴月',days:41}], '');
  const before = JSON.stringify(metadata);
  const custom = readAxisCalendar(metadata);
  assert.equal(JSON.stringify(metadata),before);
  assert.equal(custom.prefix,'古历');
  const named = readAxisCalendar(axis(months(),'五境历2'));
  assert.equal(named.prefix,'五境历2');
  assert.equal(read('五境历2 7年虹月50日', named).monthDay,50);
  assert.equal(shiftTime(read('星夜纪0年芒月50日'),1).date,'星夜纪1年无月1日');
  assert.equal(read('【星夜纪】七年朔月五十日').day,read('7年6月50日').day);
  const one = readAxisCalendar(axis([{name:'长月',days:55}]));
  assert.equal(timeDistance(read('长月45日',one),read('长月50日',one)),5);
  assert.equal(shiftTime(read('古历7年霜月22日', custom), 1).date, '古历7年晴月1日');
  metadata['sp-store'].data['caldesc-user'].months[0].days = 36;
  assert.equal(custom.axis[0].days,22);
  const extensionSettings = {};
  createSettingsStore({ extensionSettings,save() {} }).update({storyCalendars:{[id]:custom}});
  const restored = createSettingsStore({ extensionSettings,save() {} }).get().storyCalendars;
  assert.deepEqual(restored,{[id]:custom});
  const long = readAxisCalendar(axis(Array.from({ length: 13 },(_, i) => ({ name:'第'+(i+1)+'月', days:40 }))));
  assert.equal(shiftTime(read('星夜纪12年第13月40日', long),1).date,'星夜纪13年第1月1日');
  assert.equal(parseClockFields('date=星夜纪12年第13月40日 | weekday=未知 | time=08:00', long).complete,true);
  for (const invalid of [undefined, {}, { ...metadata, 'sp-storage':{} }, axis([]),axis([{name:'甲',days:0}]),
    axis([{name:'甲',days:3},{name:'甲',days:5}]),axis([{name:'<b>',days:50}]),axis(Array(61).fill({name:'a',days:1}))]) {
    assert.equal(readAxisCalendar(invalid), null);
  }
  assert.equal(readAxisCalendar({ 'sp-store': { data: { 'caldesc-user': { kind:'gregorian', months:months() } } } }), null);
});
