import { timeRecallProjection } from '../src/v3/time-recall-projection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatStoryTime, projectTime, projectTimeSource, timeDistance, timeHours, nextCycleTime, storyTimes, validTimeProjection } from '../src/v3/time-engine.js';
import { formatRecallInjection, selectRecall, buildRecallQueryContext, estimateRecallTokens } from '../src/v3/recall-selector.js';
import { projectInlineRecallReceipt } from '../src/ui/inline-projection.js';
import { inferCanonicalCurrentTime } from '../src/v3/extractor.js';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PERSON = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FLOOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MEMORY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const GEN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
function reachable(date = '2026-05-10', extra = false) {
  const memory = { id: MEMORY, floorId: FLOOR, recordStatus: 'active', summary: { aiText: '手腕受伤，约好三天后复查。' }, chronology: [{ time: { kind: 'explicit', normalized: extra ? '2026-05-10' : date } }],
    observations: [{ itemId: 'injury', subjectEntityId: PERSON, kind: 'injury', description: '手腕擦伤' }], commitments: [], cseSignals: [], participants: [], locations: [], actions: [], informationTransfers: [], privateCognition: [], openLoops: [], exactAnchors: [], eventFragments: [] };
  const floors = [{ id: FLOOR, assistantSeq: 1 }], memories = [memory];
  if (extra) { floors.push({ id: 'floor-2', assistantSeq: 2 }); memories.push({ ...structuredClone(memory), id: 'memory-2', floorId: 'floor-2', chronology: [{ time: { kind: 'explicit', normalized: date } }], observations: [] }); }
  return { status: 'ready', rootRevision: 1, root: { chatId: CHAT, narrativeGeneration: GEN, headCheckpointId: 'head' }, checkpoint: { id: 'head' }, cseUnavailable: true, floors, floorMemories: memories,
    entities: [{ id: PERSON, entityType: 'person', displayName: '甲', aliases: [], recordStatus: 'active', status: 'established' }] };
}
test('普通年月日按固定月表计算，无年日期保留跨年不确定性', () => {
  const anchor = projectTime('2026年5月10日');
  assert.equal(projectTime('昨天', anchor).date, '2026-05-09');
  assert.equal(timeDistance(projectTime('昨天', anchor), anchor), 1);
  assert.equal(projectTime('2026-02-30').date, null);
  assert.equal(timeDistance(projectTime('2026-05-31'), projectTime('2026-06-01')), 1);
  assert.equal(timeDistance(projectTime('2024-02-28'), projectTime('2024-03-01')), 1);
  assert.equal(timeDistance(projectTime('2026-12-31'), projectTime('2027-01-01')), 1);
  const yearless = projectTime('5月10日');
  assert.equal(yearless.year, null);
  assert.equal(timeDistance(yearless, projectTime('5月12日')), 2);
  assert.equal(timeDistance(yearless, projectTime('6月1日')), 22);
  assert.equal(timeDistance(projectTime('5月31日'), projectTime('6月1日')), 1);
  assert.equal(timeDistance(projectTime('9月29日'), projectTime('10月2日')), 3);
  assert.equal(timeDistance(projectTime('10月31日 23:15'), projectTime('11月1日 08:15')), 1);
  assert.equal(timeDistance(projectTime('11月1日 08:15'), projectTime('10月31日 23:15')), -1);
  assert.equal(timeHours(projectTime('10月31日 23:15'), projectTime('11月1日 08:15')), 9);
  assert.equal(timeDistance(projectTime('2月28日'), projectTime('3月1日')), 1);
  assert.equal(timeDistance(projectTime('3月1日'), projectTime('2月28日')), -1);
  assert.equal(timeDistance(projectTime('12月31日'), projectTime('1月1日')), null, '无年份不能把年末到年初猜成跨年');
  assert.equal(projectTime('次日', yearless).monthDay, 11);
  const next = projectTime('次日', projectTime('2月28日'));
  assert.equal(next.month, 3);
  assert.equal(next.monthDay, 1);
  assert.equal(projectTime('木叶历七年霜月').date, null);
  assert.equal(projectTime('昨天').date, null);
});

test('上午下午与 AM/PM 按 12 点边界换算，普通日期范围不取首日冒充单点', () => {
  for (const [raw, clock] of [['2026年5月10日 上午12:15', '00:15'], ['2026年5月10日 下午12:15', '12:15'], ['2026年5月10日 下午2:15', '14:15'], ['2026-05-10 12:15 AM', '00:15'], ['2026-05-10 12:15 PM', '12:15'], ['2026-05-10 2:15 PM', '14:15']]) {
    assert.equal(projectTime(raw).clock, clock, raw);
  }
  const range = projectTime('2026年5月10日 08:00 → 2026年5月12日 09:00');
  assert.equal(range.date, null);
  assert.equal(range.clock, null);
  assert.equal(range.raw, '2026年5月10日 08:00 → 2026年5月12日 09:00');
  for (const raw of ['2026年5月10日至2026年5月12日', '2026年5月10日～2026年5月12日', '2026-05-10 08:00－2026-05-12 09:00', '2026-05-10 08:00 - 2026-05-12 09:00']) {
    assert.equal(projectTime(raw).date, null, raw);
    assert.equal(projectTime(raw).raw, raw);
  }
  for (const [raw, minute, clock] of [['2026-05-10 08:00 → 2026-05-12 09:00', 8 * 60, '08:00'], ['2026-05-10 08:00至2026-05-12 09:00', 9 * 60, '09:00'], ['2026-05-10 08:00～2026-05-12 09:00', 9 * 60, '09:00']]) {
    assert.equal(projectTimeSource(raw).date, '2026-05-10', raw);
    assert.equal(projectTimeSource(raw).minute, minute, raw);
    assert.equal(projectTimeSource(raw).clock, clock, raw);
  }
});

test('保留纪年原文；特殊月份只比较同一年同月，普通数字日期独立计算', () => {
  for (const value of ['纪元年10月4日', '星辉历纪元年霜月初四']) {
    const projected = projectTime(value);
    assert.equal(projected.raw, value);
    assert.equal(projected.year, null);
    assert.doesNotMatch(projected.date, /纪1年/u);
  }
  assert.equal(timeDistance(projectTime('纪元年10月3日'), projectTime('纪元年10月5日')), 2);
  assert.equal(timeDistance(projectTime('纪元年10月3日'), projectTime('纪元年11月5日')), null);
  assert.equal(timeDistance(projectTime('纪元年10月3日'), projectTime('纪元年霜月5日')), null);
  assert.equal(timeDistance(projectTime('星辉历纪元年霜月初三'), projectTime('星辉历纪元年霜月初五')), 2);
  assert.equal(timeDistance(projectTime('大陆历1686年7月29日'), projectTime('大陆历1686年8月1日')), null, '具名纪年即使数字月份也不套公历月长');
  const namedIso = projectTime('大陆历1686-09-29');
  assert.equal(namedIso.day, null, '具名前缀 ISO 写法不可落回普通公历日期');
  assert.ok(namedIso.monthIdentity);
  assert.equal(timeDistance(namedIso, projectTime('大陆历1686-09-30')), 1, '具名日期同月且同年仍可比较日号');
  assert.equal(timeDistance(namedIso, projectTime('大陆历1686-10-02')), null, '具名日期跨月不套普通月长');
  for (const prefixed of ['大陆历 1686-09-29', '大陆历：1686-09-29', '大陆历： 1686-09-29']) {
    const parsed = projectTime(prefixed);
    assert.equal(parsed.day, null, `${prefixed} 保留具名纪年身份`);
    assert.equal(timeDistance(parsed, projectTime(prefixed.replace('09-29', '09-30'))), 1, `${prefixed} 同月仍按日号比较`);
    assert.equal(timeDistance(parsed, projectTime(prefixed.replace('09-29', '10-02'))), null, `${prefixed} 跨月不套公历间隔`);
  }
  const shortEra = projectTime('四季历1-01-30');
  assert.equal(shortEra.year, 1); assert.ok(shortEra.monthIdentity);
  assert.equal(timeDistance(shortEra, projectTime('四季历1-02-01')), null, '具名短年日期不落入普通月日兜底');
  const dottedEra = projectTime('四季历1686.09.29');
  assert.ok(dottedEra.monthIdentity);
  assert.equal(timeDistance(dottedEra, projectTime('四季历1686.09.30')), 1, '点号日期同月按日号计算');
  assert.equal(timeDistance(dottedEra, projectTime('四季历1686.10.02')), null, '点号日期跨月不套公历间隔');
  assert.equal(timeDistance(projectTime('四季历1686-02-29'), projectTime('四季历1686-02-30')), 1,
    '特殊月份同月日号不因普通公历月长拒绝');
  const legacyNamedEra = projectTime('星纪元年霜月初一'); delete legacyNamedEra.yearIdentityKnown;
  assert.equal(timeDistance(legacyNamedEra, projectTime('星纪元年霜月初二')), 1, '旧缓存缺 yearIdentityKnown 时从原文读时兼容纪元年身份');
  assert.equal(timeDistance(projectTime('星纪年霜月初一'), projectTime('星纪年霜月初二')), null, '普通无年特殊月份仍不推算');
  assert.equal(timeDistance(projectTime('大陆历7月29日'), projectTime('大陆历7月30日')), null, '特殊月份没有明确年份时不推算日差');
  assert.equal(timeDistance(projectTime('2026年10月3日'), projectTime('大陆历1686年10月5日')), null, '普通裸日期不借用特殊纪年');
  assert.equal(timeDistance(projectTime('星辉历纪元年霜月初三'), projectTime('星辉历纪元年雪月初五')), null);
  assert.equal(projectTime('三零五三年10月4日').year, 3053);
  assert.equal(timeDistance(projectTime('三零五三年10月4日'), projectTime('三零五三年10月6日')), 2);
  assert.equal(projectTime('3053年10月4日').year, 3053);
  assert.equal(timeDistance(projectTime('3053年10月4日'), projectTime('3053年10月6日')), 2);
  assert.equal(projectTime('公历2026年10月4日').date, '2026-10-04');
  assert.equal(projectTime('公历 2026-09-29').date, '2026-09-29');
  assert.equal(timeDistance(projectTime('公历：2026-09-29'), projectTime('公历：2026-10-02')), 3,
    '明确普通公历前缀仍使用公历跨月间隔');
  assert.equal(projectTime('2026-10-04').date, '2026-10-04');
  assert.equal(projectTime('纪元年·秋').raw, '纪元年·秋', '未知自由文本保留，不拒存');
});

test('具名历法期间不要求“月”字，期间内按日号计算并保留来源解析合同', () => {
  const summer = projectTime('1年夏1日');
  assert.equal(summer.year, 1);
  assert.equal(summer.monthDay, 1);
  assert.equal(timeDistance(summer, projectTime('1年夏27日')), 26);
  assert.equal(timeDistance(summer, projectTime('1年秋1日')), null);
  assert.equal(timeDistance(summer, projectTime('2年夏1日')), null);
  assert.equal(timeDistance(summer, projectTime('大陆历1年夏1日')), null);
  for (const [raw, day] of [['1年夏初一日', 1], ['1年夏廿三日', 23], ['1年夏三十日', 30]]) {
    assert.equal(projectTime(raw).monthIdentity, summer.monthIdentity, raw);
    assert.equal(projectTime(raw).monthDay, day, raw);
  }
  assert.equal(timeDistance(projectTime('1年夏初一日'), projectTime('1年夏初三日')), 2);
  assert.equal(timeDistance(projectTime('1年夏廿三日'), projectTime('1年夏三十日')), 7);
  assert.equal(timeDistance(projectTime('大陆历1686年收获期初三'), projectTime('大陆历1686年收获期五日')), 2);
  assert.equal(timeDistance(projectTime('夏1日'), projectTime('夏2日')), null);
  assert.equal(projectTime('1年夏1日 周一 10:15-10:25').date, null);
  assert.equal(projectTimeSource('1年夏1日').date, null);
  assert.equal(inferCanonicalCurrentTime('当前时间：1年夏1日 10:15')?.text, '1年夏1日 10:15');
  for (const value of [
    '<StatusBar>当前时间：1年夏1日 周一 10:15-10:25</StatusBar>',
    '<StatusBar>当前时间：1年夏1日到1年夏3日</StatusBar>',
    '<StatusBar>1年夏1日 周一 10:15-10:25</StatusBar>',
    '<StatusBar>1年夏1日到1年夏3日</StatusBar>',
  ]) assert.equal(inferCanonicalCurrentTime(value)?.kind, 'ambiguous', value);
  assert.equal(inferCanonicalCurrentTime('<StatusBar>1年夏1日 周一 10:15</StatusBar>')?.text, '1年夏1日 周一 10:15');
});


test('程序回灌区分观察与发生时间、经过单一单位及预计标识，明确关联状态成组预算', async () => {
  const source = { entities: [{ entityId: PERSON, displayName: '甲' }], identityProjection: {}, currentState: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [{ stateId: 'state', sourceFloorId: FLOOR }] }] };
  const item = { id: 'item', subjectEntityId: PERSON, type: 'cycle', label: '周期', status: 'active', observation: '周期开始', observationKey: 'key', observationTime: projectTime('2026-05-09'), occurrenceTime: projectTime('2026-05-09'), dueTime: projectTime('2026-05-12'), stateRefs: [{ stateId: 'state', sourceFloorId: FLOOR }], projection: { text: '自然进程可能减轻', observationKey: 'key', applicableTime: projectTime('2026-05-11') } };
  const projection = timeRecallProjection([item], source, projectTime('2026-05-11'));
  assert.match(projection.corrections[`state|${PERSON}|${FLOOR}`].text, /周期：观察\/发生于2026-05-09；距发生2天；当前推测（2026-05-11）：自然进程可能减轻/u);
  assert.doesNotMatch(projection.corrections[`state|${PERSON}|${FLOOR}`].text, /第3天|小时/u);
  assert.match(projection.reminders[0].text, /预计周期日 2026-05-12，还有1天/u);
  assert.doesNotMatch(projection.reminders[0].text, /尚未确认发生或完成/u);
  const state = { stateId: 'state', sourceFloorId: FLOOR, subjectEntityId: PERSON, subject: '甲', layer: 'situational', text: '现在仍受伤', reason: '旧观察', visibility: 'observable' };
  const injection = formatRecallInjection({ floors: [], states: [state], coverage: { memoryComplete: true, cseCurrent: true }, entityById: new Map(), timeProjection: projection,
    timeReminders: [{ ...projection.reminders[0], itemId: 'separate-due' }] });
  assert.equal(injection.includes('现在仍受伤'), false);
  assert.match(injection, /观察\/发生于.*当前推测/u);
  assert.match(injection, /\[时间参考\]/u);
  assert.doesNotMatch(injection, /当前推测及预计\/期限节点尚未获正文确认，不代表已经发生或完成/u);
  assert.equal(state.text, '现在仍受伤');
  const without = formatRecallInjection({ floors: [], states: [state], coverage: { memoryComplete: true, cseCurrent: true }, entityById: new Map() }); assert.match(without, /现在仍受伤/u);
  const fresh = { ...source, currentState: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [{ stateId: 'new', sourceFloorId: 'floor-2' }] }] };
  assert.equal(Object.keys(timeRecallProjection([item], fresh, projectTime('2026-05-11')).corrections).length, 0);
});

test('刻度召回日期标签优先保留来源文本且不重复追加时钟', () => {
  const source = { entities: [{ entityId: PERSON, displayName: '甲' }], identityProjection: {}, currentState: [] };
  const item = { id: 'deadline', subjectEntityId: PERSON, type: 'deadline', label: '归还档案', status: 'active', observation: '约定归还',
    observationKey: 'key', observationTime: projectTime('3053年10月3日 08:00'), occurrenceTime: projectTime(''),
    dueTime: projectTime('3053年10月4日 08:00') };
  const projection = timeRecallProjection([item], source, projectTime('3053年10月3日 08:00'));
  assert.match(projection.reminders[0].text, /约定期限 3053年10月4日 08:00，还有1天/u);
  assert.doesNotMatch(projection.reminders[0].text, /08:00 08:00/u);
  const unpadded = projectTime('3053年10月4日 8:00');
  assert.equal(unpadded.clock, '08:00');
  assert.equal((formatStoryTime(unpadded).match(/8:00|08:00/gu) ?? []).length, 1, '原文 8:00 与解析后的 08:00 按分钟等价去重');
  const eraFullWidthClock = projectTime('纪元年10月4日 ８：００');
  assert.equal(formatStoryTime(eraFullWidthClock), '纪元年10月4日 ８：００', '识别全角时钟去重，但显示保持原文');
  for (const raw of ['昨天 ８：００', '昨天 8：00']) {
    const anchoredRelative = projectTime(raw, projectTime('2026-05-10'));
    assert.equal(anchoredRelative.date, '2026-05-09');
    assert.equal(formatStoryTime(anchoredRelative), '2026-05-09 08:00', '识别全角数字或混合冒号后，仍显示已锚定的相对日期投影');
  }
});


test('真实selectRecall校正与原状态共同保留或舍弃，到期无话题独立入预算', () => {
  const state = { stateId: 'state', text: '手腕擦伤', visibility: 'observable', reason: '身体观察', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR, sourceDeltaId: 'delta', sourceAssistantSeq: 1 };
  const source = { status: 'ready', chatId: CHAT, entities: [{ entityId: PERSON, displayName: '甲', aliases: [], entityType: 'person', specialRole: 'char' }], floorMemories: [], cseChanges: [], currentState: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [state] }], coverage: { memoryComplete: true, cseCurrent: true }, bodyMatch: { visibleFloorIds: [], summaryCoveredFloorIds: [] }, timeProjection: {
    corrections: { [`state|${PERSON}|${FLOOR}`]: { itemId: 'item', text: '原观察（5月9日）：手腕擦伤；已过2天（第3天）；当前推测：可能减轻' } }, reminders: [{ itemId: 'due', type: 'deadline', subjectEntityId: PERSON, rankText: '约定期限 归还', text: '甲 / 约定期限5月12日；尚未确认完成', distance: 1 }],
  } };
  const queryContext = buildRecallQueryContext({ coreChat: [{ is_user: true, mes: '甲的手腕怎么样' }] });
  const selected = selectRecall({ source, queryContext, contextSize: 8192 });
  assert.match(selected.injectionText, /原观察.*当前推测/u);
  assert.match(selected.injectionText, /约定期限5月12日/u);
  assert.deepEqual(selected.timeDependencies.corrections, [{ key: `state|${PERSON}|${FLOOR}`, itemId: 'item', text: source.timeProjection.corrections[`state|${PERSON}|${FLOOR}`].text, sourceSignature: null }]);
  assert.deepEqual(selected.timeDependencies.reminders, [{ itemId: 'due', text: source.timeProjection.reminders[0].text, sourceSignature: null }]);
  assert.equal(selected.states[0].text, '手腕擦伤', 'receipt留原观察供源校验，临时文本只在renderer');
  assert.ok(estimateRecallTokens(selected.injectionText) <= selected.limits.estimatedTokenBudget);
  source.timeProjection.corrections[`state|${PERSON}|${FLOOR}`].text = '原观察和预计'.repeat(6000);
  const dropped = selectRecall({ source, queryContext, contextSize: 8192 });
  assert.equal(dropped.states.length, 0);
  assert.deepEqual(dropped.timeDependencies.corrections, []);
  assert.equal(dropped.injectionText.includes('手腕擦伤'), false, '不能只截掉校正而留下旧状态');
  const breakfast = buildRecallQueryContext({ coreChat: [{ is_user: true, mes: '早餐吃什么' }] });
  const deadline = selectRecall({ source, queryContext: breakfast, contextSize: 8192 });
  assert.match(deadline.injectionText, /约定期限5月12日/u);
});


test('formatter仅记录实际渲染的校正，时间项来源变化也进入依赖', () => {
  const state = { stateId: 'state', subjectEntityId: PERSON, sourceFloorId: FLOOR, storylineId: 'unrendered-line', text: '原状态' };
  const projection = { corrections: { [`state|${PERSON}|${FLOOR}`]: { itemId: 'body', text: '时间校正文本' } } };
  const deps = { corrections: [], reminders: [] };
  const text = formatRecallInjection({ states: [state], floors: [], cseChanges: [], coverage: { memoryComplete: true, cseCurrent: true }, entityById: new Map(), storylines: [{ storylineId: 'other-line', title: '另一条线', basis: '测试' }], timeProjection: projection, timeReminders:[{ itemId:'body', text:'独立提醒' }], timeDependencies: deps });
  assert.equal(text.includes('时间校正文本'), false); assert.deepEqual(deps.corrections, []);
  assert.match(text, /独立提醒/); assert.equal(deps.reminders.length, 1, '未渲染的校正不能删除实际提醒');
  const item = { id: 'body', subjectEntityId: PERSON, type: 'body', label: '擦伤', status: 'active', observation: '擦伤', observationKey: 'observation', observationTime: projectTime('2026-05-09'), occurrenceTime: projectTime('2026-05-09'), dueTime: projectTime(''), stateRefs: [{ stateId: 'state', sourceFloorId: FLOOR }], sourceRefs: [{ floorId: FLOOR, canonicalFingerprint: 'old-body' }] };
  const source = { entities: [{ entityId: PERSON, displayName: '甲' }], currentState: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [state] }] };
  const first = timeRecallProjection([item], source, projectTime('2026-05-11')).corrections[`state|${PERSON}|${FLOOR}`];
  item.sourceRefs[0].canonicalFingerprint = 'new-body';
  const second = timeRecallProjection([item], source, projectTime('2026-05-11')).corrections[`state|${PERSON}|${FLOOR}`];
  assert.equal(first.text, second.text); assert.notEqual(first.sourceSignature, second.sourceSignature);
});

test('有效身体推测无同源CSE时独立参考同预算，未知发生时间不冒充观察时间', () => {
  const current = projectTime('2026-05-10 20:30');
  const item = { id: 'body', subjectEntityId: PERSON, type: 'body', label: '擦伤', status: 'active', observation: '擦伤', observationKey: 'observed', observationTime: projectTime('2026-05-10 04:40'), occurrenceTime: projectTime(''), dueTime: projectTime(''), stateRefs: [], projection: { observationKey: 'observed', applicableTime: current, text: '可能逐渐减轻，仍待新观察确认' } };
  const source = { status: 'ready', chatId: CHAT, entities: [{ entityId: PERSON, displayName: '甲', aliases: [], entityType: 'person', specialRole: 'char' }], currentState: [], floorMemories: [], cseChanges: [], identityProjection: {}, coverage: { memoryComplete: true, cseCurrent: true }, bodyMatch: { visibleFloorIds: [], summaryCoveredFloorIds: [] } };
  source.timeProjection = timeRecallProjection([item], source, current);
  assert.equal(source.timeProjection.reminders.length, 1);
  const relevantQuery = buildRecallQueryContext({ coreChat: [{ is_user: true, mes: '擦伤现在怎么样' }] });
  const selected = selectRecall({ source, queryContext: relevantQuery, contextSize: 8192 });
  assert.match(selected.injectionText, /时间状态参考 \/ 甲 \/ 擦伤：观察于2026-05-10 04:40；发生时间未知；距观察15\.8小时；当前推测/u);
  assert.doesNotMatch(selected.injectionText, /擦伤：擦伤|距观察0天|距发生/u);
  assert.ok(estimateRecallTokens(selected.injectionText) <= selected.limits.estimatedTokenBudget);
  item.projection.text = '当前预计'.repeat(6000);
  source.timeProjection = timeRecallProjection([item], source, current);
  const omitted = selectRecall({ source, queryContext: relevantQuery, contextSize: 8192 });
  assert.equal(omitted.injectionText.includes('时间状态参考'), false);
  assert.equal(projectInlineRecallReceipt({ schemaVersion: 11, status: omitted.status, injectionText: omitted.injectionText, selectedFloors: omitted.floors, selectedStates: omitted.states }).timeReferenceCount, 0, '楼内不从后台补入预算舍弃项');
  assert.equal(selected.stages.finalInjectionItemCount, selected.stages.timeReminderCount);
  assert.ok(omitted.stages.budgetDroppedCount >= omitted.stages.timeBudgetDropped);
  item.projection = null;
  assert.equal(timeRecallProjection([item], source, current).reminders.length, 0);
  item.projection = { observationKey: 'observed', applicableTime: current, text: '可能减轻' };
  item.stateRefs = [{ stateId: 'state', sourceFloorId: FLOOR }];
  source.currentState = [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [{ stateId: 'state', sourceFloorId: FLOOR, text: '擦伤' }] }];
  const matched = timeRecallProjection([item], source, current);
  assert.equal(Object.keys(matched.corrections).length, 1);
  assert.equal(matched.reminders.length, 1, "候选匹配不等于实际注入，最终由formatter去重");
});

test('不同发生与观察时间分别保留，归并说明逐字保留且经过只从发生起算', () => {
  const item = { id: 'merged-body', subjectEntityId: PERSON, type: 'body', label: '多处擦伤', mergeDescription: '腰侧、手腕与膝盖的擦伤共同观察', status: 'active', observation: '较长的原始观察正文不进入时间注入', observationKey: 'merged-key',
    observationTime: projectTime('2026-05-10 04:00'), occurrenceTime: projectTime('2026-05-08 20:00'), dueTime: projectTime(''), stateRefs: [{ stateId: 'state', sourceFloorId: FLOOR }],
    projection: { observationKey: 'merged-key', applicableTime: projectTime('2026-05-11 20:00'), text: '仍可能有压痛，暂无最新观察确认' } };
  const source = { entities: [{ entityId: PERSON, displayName: '甲' }], identityProjection: {}, currentState: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [{ stateId: 'state', sourceFloorId: FLOOR }] }] };
  const projection = timeRecallProjection([item], source, projectTime('2026-05-11 20:00'));
  const correction = projection.corrections[`state|${PERSON}|${FLOOR}`].text;
  assert.equal(correction, '多处擦伤（归并：腰侧、手腕与膝盖的擦伤共同观察）：观察于2026-05-10 04:00；发生于2026-05-08 20:00；距发生3天；当前推测（2026-05-11 20:00）：仍可能有压痛，暂无最新观察确认');
  assert.equal(correction.includes(item.observation), false);
  assert.equal(correction.match(/腰侧、手腕与膝盖的擦伤共同观察/gu)?.length, 1);
  assert.doesNotMatch(correction, /距观察|小时/u);
  assert.match(projection.reminders[0].text, /时间状态参考 \/ 甲 \/ 多处擦伤（归并：腰侧、手腕与膝盖的擦伤共同观察）：观察于/u);
  assert.equal(projection.reminders[0].rankText, `${item.observation} ${item.mergeDescription} ${item.projection.text}`, '压缩展示不能改排序材料');
});


test('正文明确时间范围取末端，unknown参考原文有明确格式仍可算', () => {
  const value = reachable();
  value.floorMemories[0].chronology = [{ time: { kind: 'explicit', normalized: null, sourceText: '5月10日 22:00 → 5月11日 08:00' } }];
  const time = storyTimes(value.floorMemories, value.floors).get(FLOOR);
  assert.equal(time.monthDay, 11); assert.equal(time.clock, '08:00'); assert.match(time.rangeText, /22:00/u);
  value.floorMemories[0].chronology[0].time.kind = 'unknown';
  assert.equal(storyTimes(value.floorMemories, value.floors).get(FLOOR).monthDay, 11);
});



test('未确认周期超期仍在真实到期回灌，不滚到下月隐藏', () => {
  const item = { id: 'cycle', subjectEntityId: PERSON, type: 'cycle', label: '周期', status: 'active', periodDays: 28, dueTime: projectTime('2026-09-17'), occurrenceTime: projectTime('2026-08-20'), observationTime: projectTime('2026-08-20'), observation: '上次周期开始', observationKey: 'cycle-key', projection: null, stateRefs: [] };
  const source = { entities: [{ entityId: PERSON, displayName: '甲' }], currentState: [], identityProjection: {} };
  const projection = timeRecallProjection([item], source, projectTime('2026-09-18'));
  assert.equal(projection.reminders.length, 1);
  assert.match(projection.reminders[0].text, /2026-09-17.*已过1天/u);
  assert.doesNotMatch(projection.reminders[0].text, /尚未确认发生或完成/u);
});


test('同日时钟回退时未来推演不可采用', () => {
  const item = { id: 'body', subjectEntityId: PERSON, type: 'body', status: 'active', label: '擦伤', observation: '擦伤', observationKey: 'key', observationTime: projectTime('2026-05-10 07:00'), occurrenceTime: projectTime('2026-05-10 07:00'), dueTime: projectTime(''), stateRefs: [{ stateId: 'state', sourceFloorId: FLOOR }], projection: { observationKey: 'key', applicableTime: projectTime('2026-05-10 14:00'), text: '未来预计状态' } };
  const source = { entities: [{ entityId: PERSON, displayName: '甲' }], identityProjection: {}, currentState: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [{ stateId: 'state', sourceFloorId: FLOOR }] }] };
  const projection = timeRecallProjection([item], source, projectTime('2026-05-10 08:00'));
  assert.equal(projection.corrections[`state|${PERSON}|${FLOOR}`].text.includes('未来预计状态'), false);
  assert.match(projection.corrections[`state|${PERSON}|${FLOOR}`].text, /待新观察确认/u);
});

function budgetSource() {
  return { status: 'ready', chatId: CHAT, entities: [
    { entityId: PERSON, displayName: '阿岚', aliases: ['岚岚'], specialRole: 'char' },
    { entityId: 'other', displayName: '别人', aliases: ['你', 'user'] },
  ], floorMemories: [], cseChanges: [], currentState: [], coverage: { memoryComplete: true, cseCurrent: true, stableThroughAssistantSeq: 40 }, bodyMatch: { visibleFloorIds: [], summaryCoveredFloorIds: [] } };
}
const budgetQuery = buildRecallQueryContext({ coreChat: [{ is_user: false, mes: '阿岚的手腕擦伤需要复查。' }, { is_user: true, mes: '岚岚今天手腕复查怎么样' }] });
const runBudget = (source, options = {}) => selectRecall({ source, queryContext: budgetQuery, contextSize: 50000, ...options });

function fillBudgetHistory(source) {
  source.floorMemories = Array.from({ length: 40 }, (_, index) => ({
    floorId: `budget-floor-${index}`, floorMemoryId: `budget-memory-${index}`, assistantSeq: index + 1,
    summary: `阿岚手腕复查 ${index + 1} ${String.fromCodePoint(0x4e00 + index).repeat(420)}`,
    observations: [{ subjectEntityId: PERSON, description: `阿岚手腕复查${index + 1} ${String.fromCodePoint(0x4f00 + index).repeat(400)}` }],
    chronology: [], participants: [{ entityId: PERSON }], locations: [], commitments: [], openLoops: [], exactAnchors: [], events: [], actions: [], privateCognition: [], informationTransfers: [],
  }));
}

test('时间BM25先选相关观察，人物别名与临近节点参与排序，同分稳定且身体0不作到期', () => {
  const source = budgetSource();
  const padding = '事项说明'.repeat(75);
  source.timeProjection = { corrections: {}, reminders: [
    { itemId: 'expired', type: 'deadline', distance: -100, text: `别人旧买菜 ${padding}` },
    { itemId: 'body', type: 'body', distance: 0, text: `身体无关 ${padding}` },
    { itemId: 'near', type: 'deadline', distance: 1, text: `临近节点 ${padding}` },
    { itemId: 'relevant', type: 'deadline', subjectEntityId: PERSON, distance: 5, rankText: '手腕擦伤 复查', text: `复查相关 ${padding}` },
  ] };
  const ranked = runBudget(source).timeDependencies.reminders.map(value => value.itemId);
  assert.equal(ranked[0], 'relevant');
  assert.equal(ranked.includes('body'), false, '身体0距离本身不能冒充到期加分');
  assert.equal(ranked.includes('expired'), false, '远期且无关的旧节点不能挤入');
  source.timeProjection.reminders = source.timeProjection.reminders.slice(0, 3);
  assert.deepEqual(runBudget(source).timeDependencies.reminders.map(value => value.itemId), ['near']);
  source.timeProjection.reminders = [
    { itemId: 'generic', subjectEntityId: 'other', rankText: '手腕复查 独立事务', text: `无关人物 ${padding}` },
    { itemId: 'person', subjectEntityId: PERSON, rankText: '手腕复查 独立事务', text: `相关人物 ${padding}` },
  ];
  assert.equal(runBudget(source).timeDependencies.reminders.map(value => value.itemId)[0], 'person');
  source.timeProjection.reminders[0].subjectEntityId = null;
  source.timeProjection.reminders[1].subjectEntityId = null;
  assert.equal(runBudget(source).timeDependencies.reminders.map(value => value.itemId)[0], 'generic');
});

test('满普通预算时间仍入选，少量实际预占余量给普通；无项与超大项不改变普通选材', () => {
  const source = budgetSource(); fillBudgetHistory(source);
  const original = runBudget(source);
  assert.ok(original.stages.estimatedTokenCount > 3400, `实际近满预算fixture ${original.stages.estimatedTokenCount} floors ${original.floors.length}`);
  source.timeProjection = { corrections: {}, reminders: [] };
  assert.deepEqual(runBudget(source), original);
  source.timeProjection.reminders = [{ itemId: 'huge', text: '复查'.repeat(4000) }];
  const oversized = runBudget(source);
  assert.deepEqual(oversized.floors, original.floors);
  assert.equal(oversized.injectionText, original.injectionText);
  assert.equal(oversized.stages.timeBudgetDropped, 1);
  source.timeProjection.reminders = [{ itemId: 'small', type: 'deadline', subjectEntityId: PERSON, text: '阿岚今天手腕复查', distance: 0 }];
  const small = runBudget(source);
  assert.equal(small.stages.timeReminderCount, 1);
  assert.ok(small.stages.estimatedTokenCount > 3400, '只消耗实际文本，未固定扣掉600');
  assert.ok(small.stages.estimatedTokenCount <= small.limits.estimatedTokenBudget);
  assert.ok(small.injectionText.length <= small.limits.maxCharacters);
  const reserved = runBudget(source, { reservedTokens: 7750, reservedCharacters: 31700 });
  assert.ok(reserved.stages.estimatedTokenCount <= 250);
  assert.ok(reserved.injectionText.length <= 300);
});

test('实际CSE校正代替提醒且空间归还，候选没渲染则提醒保留，超大替代不算预算丢失', () => {
  const source = budgetSource(); fillBudgetHistory(source);
  const state = { stateId: 'wrist', sourceFloorId: 'state-floor', text: '岚岚手腕仍有擦伤', visibility: 'observable', reason: '观察', sourceAssistantSeq: 1 };
  source.currentState = [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [state] }];
  const key = `wrist|${PERSON}|state-floor`;
  source.timeProjection = { corrections: { [key]: { itemId: 'wrist', text: '擦伤当前可能减轻' } }, reminders: [{ itemId: 'wrist', type: 'body', subjectEntityId: PERSON, text: '擦伤独立时间推测'.repeat(30) }] };
  const selected = runBudget(source);
  assert.equal(selected.timeDependencies.corrections.length, 1);
  assert.equal(selected.timeDependencies.reminders.length, 0);
  assert.equal(selected.stages.timeReminderCount, 0);
  assert.equal(selected.stages.timeCorrectionCount, 1);
  assert.equal(selected.stages.timeBudgetDropped, 0);
  assert.equal(selected.injectionText.includes('独立时间推测'), false);
  const noReminder = structuredClone(source); noReminder.timeProjection.reminders = [];
  assert.equal(selected.injectionText, runBudget(noReminder).injectionText, '去重后空出的空间供后续普通材料使用');
  source.timeProjection.reminders[0].text = '巨型提醒'.repeat(300);
  assert.equal(runBudget(source).stages.timeBudgetDropped, 0, '被实际校正代替不是预算丢失');
  source.timeProjection.reminders[0].text = '擦伤独立时间推测';
  const excluded = runBudget(source, { selectedCseCandidates: [] });
  assert.equal(excluded.timeDependencies.corrections.length, 0);
  assert.equal(excluded.stages.timeReminderCount, 1);
});


test('同日古时辰倒退不采纳未来推测，不能以minute空放过', () => {
  const observation = projectTime('2026年10月23日 酉时');
  const current = projectTime('2026年10月23日 卯时');
  const item = { observationKey: 'key', observationTime: observation, projection: { observationKey: 'key', applicableTime: observation, text: '旧推测' } };
  assert.equal(validTimeProjection(item, current), false);
});

test('正文状态栏古法钟点与中文纪年由实际extractor入口完整读取', () => {
  const value = inferCanonicalCurrentTime('<status><date>嘉靖三年正月初五</date><time>卯時</time></status>');
  assert.equal(value?.text, '嘉靖三年正月初五 卯時');
  assert.equal(inferCanonicalCurrentTime('<status><date>正月初五</date><time>卯时</time></status>')?.text,'正月初五 卯时');
  for (const clock of ['戌时初刻', '戌时正刻', '戌时末刻']) {
    const raw = `大梁二十九年十二月十四${clock}`;
    assert.equal(inferCanonicalCurrentTime(`<status><date>大梁二十九年十二月十四</date><time>${clock}</time></status>`)?.text, `大梁二十九年十二月十四 ${clock}`);
    assert.equal(inferCanonicalCurrentTime(raw)?.text, `大梁二十九年十二月十四 ${clock}`);
  }
  for (const raw of ['任务尚未正式开始','人物张子正正在等候']) assert.equal(projectTime(`2026年10月23日 ${raw}`).clock,null,raw);
  assert.equal(inferCanonicalCurrentTime('2026年10月23日，任务尚未正式开始')?.text,'2026年10月23日');
  for (const raw of ['约辰时','辰时（左右）']) {
    const approximate=inferCanonicalCurrentTime(`<status><date>2026年10月23日</date><time>${raw}</time></status>`);
    assert.ok(approximate?.text.includes(raw));
    assert.equal(projectTime(approximate.text).clock,null);
  }
});

test('时间自动校正保人工CSE原句和原接收范围', () => {
  const state = { stateId: 'manual-state', sourceFloorId: FLOOR, subjectEntityId: PERSON, subject: '甲', layer: 'situational', text: '人工确认的情感变化', reason: '用户纠正', visibility: 'private', origin: 'manual' };
  const source = { entities: [{ entityId: PERSON, displayName: '甲' }], identityProjection: {}, currentState: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [state] }] };
  const item = { id: 'item', subjectEntityId: PERSON, type: 'body', label: '旧观察', status: 'active', observation: '当时观察', observationKey: 'key', observationTime: projectTime('2026-05-09'), occurrenceTime: projectTime('2026-05-09'), dueTime: projectTime(''), stateRefs: [{ stateId: state.stateId, sourceFloorId: FLOOR }], projection: { text: '自动时间推测', observationKey: 'key', applicableTime: projectTime('2026-05-11') } };
  const projection = timeRecallProjection([item], source, projectTime('2026-05-11'));
  assert.deepEqual(projection.corrections, {});
  const text = formatRecallInjection({ floors: [], states: [state], coverage: { memoryComplete: true, cseCurrent: true }, entityById: new Map(), timeProjection: projection });
  assert.match(text, /人工确认的情感变化/u);
  const oldProjection = { corrections: { [`${state.stateId}|${PERSON}|${FLOOR}`]: { itemId: item.id, text: '旧票自动推测', sourceSignature: 'old' } }, reminders: [] };
  const legacyText = formatRecallInjection({ floors: [], states: [state], coverage: { memoryComplete: true, cseCurrent: true }, entityById: new Map(), timeProjection: oldProjection });
  assert.match(legacyText, /人工确认的情感变化/u);
  assert.doesNotMatch(legacyText, /旧票自动推测/u);
});
