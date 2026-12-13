import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT,
  MYKNOTS_STORY_CLOCK_KEY,
  buildMyKnotsClockPrompt,
  createMyKnotsStoryClockController,
  createStoryClockStatusProjection,
  decideStoryClockInjection,
  extensionStoryClockState,
  normalizeStoryClockReferenceTags,
  parseClockFields,
  parseSharedStoryClock,
  parseStoryClockEvidence,
  parseStoryClockReference,
  resolveStoryClock,
  storyClockSignature,
} from '../src/story-clock.js';

const pair = (namespace, start = '10月4日 | weekday=周二 | time=15:30', end = '10月4日 | weekday=周二 | time=16:00') => `<!-- ${namespace}-start | date=${start} -->正文<!-- ${namespace}-end | date=${end} -->`;

test('默认 QQJ，且 QQJ、SDC、旧 myknots 与星期别名均能读成完整时间戳', () => {
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /QQJ-start/);
  assert.doesNotMatch(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /myknots-start/);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /date=大陆历1686年10月4日/);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /世界书中的日期和时间要求仍须完整执行/);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /date.*年份.*月份.*日/);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /资料仍不足.*合理建立.*纪年.*日期/);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /持续沿用同一时间锚.*跨日.*跨年.*倒叙/);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /365 天，二月 28 天.*沿既有故事星期推进.*世界观不采用星期时写“未知”/s);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /不用系统或服务器现实日期填补/);
  assert.doesNotMatch(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /没有可靠年份时不要补写年份|不凭日期或现实时间猜星期/);
  assert.equal(parseClockFields('date=大陆历1686年10月4日 | weekday=周二 | time=15:30').date, '大陆历1686年10月4日');
  for (const namespace of ['QQJ', 'myknots', 'SDC']) {
    const parsed = parseSharedStoryClock(pair(namespace));
    assert.equal(parsed.namespace, namespace);
    assert.equal(parsed.complete, true);
    assert.equal(parsed.startMeta.weekday, '周二');
  }
  assert.equal(parseClockFields('date=10月4日 | 星期=星期三 | time=辰时').complete, true);
});

test('显式未知星期保留完整日期钟点，不猜星期且不接受缺字段或非法值', () => {
  const stamped = pair('QQJ', '春20日 | weekday=未知 | time=10:00', '春20日 | weekday=未知 | time=10:30');
  const calendar = { months: 4, prefix: '' };
  const parsed = parseSharedStoryClock(stamped, calendar);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.endMeta.weekday, null);
  assert.equal(resolveStoryClock(stamped, '', calendar).text, '春20日 10:30');
  assert.equal(parseClockFields('date=春20日 | time=10:30', calendar).complete, false);
  assert.equal(parseClockFields('date=春20日 | weekday=周八 | time=10:30', calendar).complete, false);
  assert.equal(parseClockFields('date=2月31日 | weekday=未知 | time=10:30', calendar).complete, false);
  assert.equal(parseClockFields('date=春20日 | weekday=未知 | time=99:99', calendar).complete, false);
  const conflict = parseSharedStoryClock(`${stamped}${pair('SDC', '春20日 | weekday=周一 | time=10:00', '春20日 | weekday=周一 | time=10:30')}`, calendar);
  assert.equal(conflict.ambiguous, false, '未知与有值并存不补算星期，健康日期时刻照常可用');
  assert.equal(conflict.endMeta.weekday, null);
});

test('生产 peer 状态只在已发现、未被宿主禁用且两级开关开启时生效', () => {
  const id = 'third-party/ST-SevenDaysCal', base = { extensionNames: [id], disabledExtensions: [], extensionSuffix: '/ST-SevenDaysCal', peerSettings: { pluginEnabled: true, storyClockEnabled: true, storyClockPrompt: '残留自定义' } };
  assert.deepEqual(extensionStoryClockState(base), { active: true, custom: true });
  assert.deepEqual(extensionStoryClockState({ ...base, extensionNames: [] }), { active: false, custom: false });
  assert.deepEqual(extensionStoryClockState({ ...base, disabledExtensions: [id] }), { active: false, custom: false });
  assert.deepEqual(extensionStoryClockState({ ...base, peerSettings: { ...base.peerSettings, pluginEnabled: false } }), { active: false, custom: false });
  assert.deepEqual(extensionStoryClockState({ ...base, peerSettings: { ...base.peerSettings, storyClockEnabled: false } }), { active: false, custom: false });
});

test('peer 状态变化后 refresh 同步刷新已挂载的协调文案', () => {
  const settings = { pluginEnabled: true, storyClockEnabled: true, storyClockPrompt: '' }, peer = { active: false, custom: false };
  const host = { setExtensionPrompt() {}, constants: { promptTypes: { IN_CHAT: 1 }, promptRoles: { SYSTEM: 0 } } };
  const controller = createMyKnotsStoryClockController({ context: () => host, settings: () => settings, peerState: () => peer });
  const statusNode = { textContent: '' }, documentRef = { getElementById: () => ({ shadowRoot: { getElementById: () => statusNode } }) };
  const project = createStoryClockStatusProjection({ controller, documentRef, labelFor: state => state.status === 'adapted-sdc' ? '已适配构画时间戳' : '已调用千千结时间戳' });
  assert.equal(project().status, 'standalone-default'); assert.equal(statusNode.textContent, '已调用千千结时间戳');
  peer.active = true;
  assert.equal(project().status, 'adapted-sdc'); assert.equal(statusNode.textContent, '已适配构画时间戳');
});

test('三前缀各自配对，合法并存不算重复，残缺格式按完整与正文位置回退', () => {
  const both = parseSharedStoryClock(`${pair('SDC')}\n${pair('QQJ')}\n${pair('myknots')}`);
  assert.equal(both.namespace, 'SDC'); assert.equal(both.complete, true); assert.equal(both.duplicate, false);
  const fallback = parseSharedStoryClock(`<!-- SDC-start | date=10月4日 | weekday=周二 | time=15:30 -->${pair('QQJ')}`);
  assert.equal(fallback.namespace, 'QQJ'); assert.equal(fallback.complete, true);
  const legacyFallback = parseSharedStoryClock(`<!-- QQJ-start | date=10月4日 | weekday=周二 | time=15:30 -->${pair('myknots')}`);
  assert.equal(legacyFallback.namespace, 'myknots'); assert.equal(legacyFallback.complete, true);
  const duplicate = parseSharedStoryClock(`${pair('QQJ')}<!-- QQJ-start | date=10月4日 | weekday=周二 | time=16:10 -->`);
  assert.equal(duplicate.complete, true); assert.equal(duplicate.duplicate, true); assert.equal(duplicate.pairs.length, 1);
  assert.equal(storyClockSignature(parseSharedStoryClock(pair('QQJ'))), '["qqj","| date=10月4日 | weekday=周二 | time=15:30","| date=10月4日 | weekday=周二 | time=16:00"]');
  assert.match(storyClockSignature(duplicate), /16:10/, '残缺同楼时间戳也必须参与 raw 元数据变化检测');
});

test('同一前缀按标签顺序逐段配对，保留完整区间且不猜悬空标签', () => {
  const twoWithTail = parseSharedStoryClock(`${pair('QQJ', '10月30日 | weekday=周五 | time=12:45', '10月30日 | weekday=周五 | time=13:10')}${pair('QQJ', '10月30日 | weekday=周五 | time=14:30', '10月30日 | weekday=周五 | time=14:50')}<!-- QQJ-start | date=10月30日 | weekday=周五 | time=15:15 -->`);
  assert.equal(twoWithTail.complete, true);
  assert.deepEqual(twoWithTail.pairs.map(item => [item.startMeta.time, item.endMeta.time]), [['12:45', '13:10'], ['14:30', '14:50']]);
  assert.match(storyClockSignature(twoWithTail), /15:15/, '坏尾巴仍须进入变更签名');

  const four = parseSharedStoryClock([
    pair('myknots', '10月30日 | weekday=周五 | time=15:40', '10月30日 | weekday=周五 | time=16:15'),
    pair('myknots', '10月30日 | weekday=周五 | time=16:30', '10月30日 | weekday=周五 | time=17:00'),
    pair('myknots', '10月30日 | weekday=周五 | time=19:00', '10月30日 | weekday=周五 | time=19:15'),
    pair('myknots', '10月30日 | weekday=周五 | time=19:30', '10月30日 | weekday=周五 | time=19:40'),
  ].join('正文'));
  assert.deepEqual(four.pairs.map(item => [item.startMeta.time, item.endMeta.time]), [['15:40', '16:15'], ['16:30', '17:00'], ['19:00', '19:15'], ['19:30', '19:40']]);
  assert.equal(four.endMeta.time, '19:40', '本楼当前时钟使用最后一对完整标签的结束时间');
  assert.equal(resolveStoryClock(`${pair('QQJ', '10月30日 | weekday=周五 | time=12:45', '10月30日 | weekday=周五 | time=13:10')}${pair('QQJ', '10月30日 | weekday=周五 | time=14:30', '10月30日 | weekday=周五 | time=14:50')}`).text, '10月30日 14:50');

  const startStartEnd = parseSharedStoryClock('<!-- SDC-start | date=10月30日 | weekday=周五 | time=10:00 --><!-- SDC-start | date=10月30日 | weekday=周五 | time=10:10 --><!-- SDC-end | date=10月30日 | weekday=周五 | time=10:20 -->');
  assert.deepEqual(startStartEnd.pairs.map(item => [item.startMeta.time, item.endMeta.time]), [['10:10', '10:20']]);
  assert.equal(parseSharedStoryClock('<!-- SDC-end | date=10月30日 | weekday=周五 | time=10:20 -->').pairs.length, 0);
  assert.equal(parseSharedStoryClock('<!-- SDC-end | date=10月30日 | weekday=周五 | time=10:20 --><!-- SDC-start | date=10月30日 | weekday=周五 | time=10:30 -->').pairs.length, 0);
});

test('唯一合法 end 可作为时间点，start-only、无效或冲突 end 不提升为精确时刻', () => {
  const end = '<!-- QQJ-end | date=2026年5月10日 | weekday=周日 | time=18:20 -->';
  const resolved = resolveStoryClock(end);
  assert.equal(resolved.status, 'available');
  assert.equal(resolved.text, '2026年5月10日 18:20');
  assert.equal(resolved.evidence.complete, false, '单端仍不是完整时间范围');
  assert.equal(resolved.evidence.singleEnd, true);
  assert.equal(resolveStoryClock(`${end}<Ti>另一个较弱参考</Ti>`, 'Ti').text, '2026年5月10日 18:20', '唯一合法标准 end 优先于参考标签');
  assert.equal(resolveStoryClock('<!-- QQJ-start | date=2026年5月10日 | weekday=周日 | time=18:00 -->').status, 'incomplete');
  assert.equal(resolveStoryClock('<!-- QQJ-end | date=2026-02-30 | weekday=周一 | time=18:20 -->').status, 'incomplete');
  const conflict = resolveStoryClock(`${end}<!-- SDC-end | date=2026年5月10日 | weekday=周日 | time=19:20 -->`);
  assert.equal(conflict.status, 'ambiguous');
  const pairConflict = resolveStoryClock(`${pair('QQJ', '2026年5月10日 | weekday=周日 | time=18:00', '2026年5月10日 | weekday=周日 | time=18:20')}<!-- SDC-end | date=2026年5月10日 | weekday=周日 | time=19:20 -->`);
  assert.equal(pairConflict.status, 'ambiguous');
});

test('完整戳并存时保留共同字段，残缺高优先戳回退真实 BBS 标签', () => {
  const conflict = parseSharedStoryClock(`${pair('SDC', '2026年5月10日 | weekday=周日 | time=09:00', '2026年5月10日 | weekday=周日 | time=10:00')}\n${pair('QQJ', '2026年5月10日 | weekday=周日 | time=09:00', '2026年5月11日 | weekday=周一 | time=11:00')}`);
  assert.equal(conflict.ambiguous, true);
  assert.equal(conflict.endMeta.date, null, '冲突日期不得暗选');
  assert.equal(conflict.endMeta.time, null, '冲突钟点不得暗选');
  assert.equal(conflict.startMeta.time, '09:00', '共同确认部分仍可保留');
  const withBbs = `${pair('SDC', '2026年5月10日 | weekday=周日 | time=09:00', '2026年5月10日 | weekday=周日 | time=10:00')}${pair('QQJ', '2026年5月10日 | weekday=周日 | time=09:00', '2026年5月11日 | weekday=周一 | time=11:00')}<bbs_start>2026年5月12日 12:00</bbs_start><bbs_end>2026年5月12日 13:00</bbs_end>`;
  assert.equal(resolveStoryClock(withBbs).status, 'ambiguous', '高层完整戳冲突不能被 BBS 静默覆盖');
  const fallback = parseStoryClockEvidence(`<!-- SDC-start | date=2026年5月10日 -->正文<bbs_start>2026年5月11日 12:30</bbs_start><bbs_end>2026年5月11日 13:00</bbs_end>`);
  assert.equal(fallback.namespace, 'tag:bbs_start,bbs_end');
  assert.match(fallback.lastReferenceText, /13:00/u);
  assert.equal(parseClockFields('date=2026-02-30 | weekday=周一 | time=12:00').complete, false);
  assert.equal(parseClockFields('date=2026年5月10日 | weekday=周日 | time=99:99').complete, false);
  assert.equal(parseClockFields('date=2026年5月10日 | weekday=周日 | time=25:7').complete, false);
  assert.equal(parseStoryClockEvidence('<bbs_start>2026年5月11日 12:30</bbs_start><bbs_end>2026年5月11日 13:00</bbs_end><!-- SDC-start | date=2026年5月10日 | weekday=周日 | time=99:99 --><!-- SDC-end | date=2026年5月10日 | weekday=周日 | time=10:00 -->').namespace, 'SDC');
  assert.equal(parseStoryClockEvidence('<bbs_start>2026年5月11日 12:30</bbs_start><bbs_end>2026年5月11日 13:00</bbs_end><!-- SDC-start | date=2026年5月10日 | weekday=周日 | time=25:7 --><!-- SDC-end | date=2026年5月10日 | weekday=周日 | time=10:00 -->').namespace, 'SDC');
  assert.equal(parseClockFields('date=10月4日 | weekday=周二 | time=辰时').complete, true, '非数字架空时间保持可用');
});

test('可配置时间参考标签保留完整语义与原文顺序，标准时间戳仍优先', () => {
  assert.deepEqual(normalizeStoryClockReferenceTags(' Ti，时标\nti '), ['Ti', '时标']);
  const raw = '<Slate><Ti>0081年10月20日·<b>清晨</b>·06:12</Ti><content>正文</content><ti>0081年10月20日·午前·10:40</ti></Slate>';
  assert.equal(parseStoryClockReference(raw), null);
  const reference = parseStoryClockReference(raw, 'TI,时标');
  assert.equal(reference.namespace, 'tag:TI');
  assert.equal(reference.referenceText, '0081年10月20日·清晨·06:12\n0081年10月20日·午前·10:40');
  assert.equal(reference.lastReferenceText, '0081年10月20日·午前·10:40');
  assert.equal(reference.complete, false);
  assert.equal(reference.start, null);
  assert.equal(reference.end, null);
  assert.match(storyClockSignature(reference), /0081年10月20日/);
  assert.equal(parseStoryClockReference('<时标>第三次忍界大战后某年·7月15日·18:00</时标>', '时标').referenceText, '第三次忍界大战后某年·7月15日·18:00');
  const multiline = parseStoryClockReference('<bbs_start><i>大陆历1686年10月30日</i>\n13:30</bbs_start><section><bbs_end>大陆历1686年10月30日\n14:15</bbs_end></section>', 'bbs_start,bbs_end');
  assert.equal(multiline.referenceText, '大陆历1686年10月30日\n13:30\n大陆历1686年10月30日\n14:15');
  assert.equal(multiline.lastReferenceText, '大陆历1686年10月30日\n14:15');
  assert.equal(parseStoryClockReference('<Ti>时间不明</Ti>', ''), null);
  assert.equal(parseStoryClockReference('<Ti>没有闭合', 'Ti'), null);
  const standard = parseStoryClockEvidence(`${raw}${pair('QQJ')}`, 'Ti');
  assert.equal(standard.namespace, 'QQJ');
  assert.equal(standard.complete, true);
});

test('协调矩阵与 controller 只操作自己的 prompt key', () => {
  assert.deepEqual(decideStoryClockInjection({ owner: 'myknots', ownActive: true, ownCustom: false, peerActive: true, peerCustom: false }), { inject: false, status: 'adapted-sdc' });
  assert.deepEqual(decideStoryClockInjection({ owner: 'myknots', ownActive: true, ownCustom: true, peerActive: true, peerCustom: true }), { inject: true, status: 'custom' });
  assert.deepEqual(decideStoryClockInjection({ owner: 'myknots', ownActive: true, ownCustom: false, peerActive: true, peerCustom: true }), { inject: false, status: 'adapted-peer-custom' });
  assert.equal(buildMyKnotsClockPrompt({ storyClockPrompt: '  自定义\n' }), '  自定义\n');
  assert.equal(buildMyKnotsClockPrompt({ storyClockPrompt: '' }), DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT);
  const calls = [], settings = { pluginEnabled: true, storyClockEnabled: true, storyClockPrompt: '逐字原样' };
  const host = { constants: { promptTypes: { IN_CHAT: 7 }, promptRoles: { SYSTEM: 9 } }, setExtensionPrompt: (...args) => calls.push(args) };
  const controller = createMyKnotsStoryClockController({ context: () => host, settings: () => settings, peerState: () => ({ active: true, custom: true }) });
  assert.equal(controller.refresh().status, 'custom');
  assert.deepEqual(calls, [[MYKNOTS_STORY_CLOCK_KEY, ''], [MYKNOTS_STORY_CLOCK_KEY, '逐字原样', 7, 0, false, 9]]);
  assert.equal(calls.some(call => call[0] === 'sdc_story_clock'), false);

  const peerCalls = [], peerController = createMyKnotsStoryClockController({ context: () => ({ ...host, setExtensionPrompt: (...args) => peerCalls.push(args) }), settings: () => ({ ...settings, storyClockPrompt: '' }), peerState: () => ({ active: true, custom: false }) });
  assert.equal(peerController.refresh().status, 'adapted-sdc');
  assert.deepEqual(peerCalls, [[MYKNOTS_STORY_CLOCK_KEY, '']]);
});

test('日期按年号数字月别名比较，冲突只剔除对应字段', () => {
  const qqj = pair('QQJ', '永熙二十六年11月16日 | weekday=未知 | time=07:45', '永熙二十六年11月16日 | weekday=未知 | time=07:45');
  const sdc = pair('SDC', '永熙二十六年冬月十六日 | weekday=周三 | time=辰时三刻', '永熙二十六年冬月十六日 | weekday=周三 | time=辰时三刻');
  const clock = resolveStoryClock(qqj + sdc);
  assert.equal(clock.status, 'ambiguous');
  assert.ok(clock.meta.date.includes('永熙'));
  assert.equal(clock.meta.time, null);
  assert.equal(clock.meta.weekday, null);
  assert.equal(clock.text, clock.meta.date);
  const equal = resolveStoryClock(qqj + pair('SDC', '永熙26年冬月十六日 | weekday=未知 | time=7:45', '永熙26年冬月十六日 | weekday=未知 | time=7:45'));
  assert.equal(equal.status, 'available');
  assert.equal(equal.meta.time, '07:45');
  const bad = resolveStoryClock(pair('QQJ', '2026年5月10日 | weekday=周八 | time=99:99', '2026年5月10日 | weekday=周八 | time=99:99'));
  assert.equal(bad.status, 'incomplete');
  assert.equal(bad.text, '2026年5月10日');
  assert.equal(bad.meta.time, null);
});

test('单坏字段及重复字段不冒充完整戳', () => {
  const unknown = resolveStoryClock(pair('QQJ', '未知 | weekday=未知 | time=07:45', '未知 | weekday=未知 | time=07:45'));
  assert.equal(unknown.evidence.complete, false); assert.equal(unknown.meta.date, null); assert.equal(unknown.text, '07:45');
  const repeated = parseClockFields('date=2026年5月10日 | date=2026年5月11日 | weekday=未知 | time=07:45');
  assert.equal(repeated.complete, false); assert.equal(repeated.date, null); assert.equal(repeated.time, '07:45');
});

test('当前四月历按已有季节月名比较，越界中文日期不成为完整戳', () => {
  const calendar = { months: 4, prefix: '永熙' };
  const clock = resolveStoryClock(pair('QQJ', '永熙二十六年冬十六日 | weekday=未知 | time=07:45', '永熙二十六年冬十六日 | weekday=未知 | time=07:45') + pair('SDC', '永熙26年4月16日 | weekday=未知 | time=07:45', '永熙26年4月16日 | weekday=未知 | time=07:45'), '', calendar);
  assert.equal(clock.status, 'available');
  assert.equal(parseClockFields('date=永熙二十六年五月十六日 | weekday=未知 | time=07:45', calendar).complete, false);
});

test('字段内混入赋值不被认作完整健康时间', () => {
  const meta = parseClockFields('date=2026年5月10日 | weekday=未知 | time=07:45 weekday=周三');
  assert.equal(meta.complete, false); assert.equal(meta.date, '2026年5月10日'); assert.equal(meta.time, null);
});

test('默认输出限定本格式一套，历史双套不要求继续复制', () => {
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /一套.*start\/end/);
  assert.match(DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, /历史.*SDC.*myknots.*重复/);
});

test('悬空前缀不遮蔽另一前缀的闭合局部时间戳', () => {
  const raw = '<!-- SDC-start | date=2026-11-16 | weekday=周三 | time=07:45 --><!-- QQJ-start | date=2026-11-16 | weekday=周三 | time=未知 -->正文<!-- QQJ-end | date=2026-11-16 | weekday=周三 | time=未知 -->';
  const clock = resolveStoryClock(raw);
  assert.equal(clock.status, 'incomplete');
  assert.equal(clock.text, '2026-11-16');
  assert.equal(clock.meta.weekday, '周三');
  assert.equal(clock.evidence.namespace, 'QQJ');
});
