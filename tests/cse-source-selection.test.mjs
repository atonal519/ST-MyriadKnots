import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/identity.js';
import { captureCseAuthorNote, captureCseRequestSources, CSE_SECONDARY_LOGIC, cseWorldInfoKeyMatches, selectCseWorldInfoEntries } from '../src/cse-source-selection.js';
import { createWorldInfoSourceCandidates, scanWorldInfo } from '../src/world-info-scanner.js';
import { selectRelevantWorldInfoCandidates } from '../src/v3/people-workspace.js';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const assistant = mes => ({ is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0 });
const user = mes => ({ is_user: true, is_system: false, mes });
const entry = (uid, patch = {}) => ({ uid: String(uid), source: '测试书', scope: 'global', content: `内容-${uid}`, hostEnabled: true, disabled: false, constant: false, primaryKeys: ['主键'], secondaryKeys: [], selective: false, selectiveLogic: 0, caseSensitive: null, matchWholeWords: null, ...patch });

test('蓝灯、禁用项与四种 secondary 数值枚举按宿主语义筛选', () => {
  assert.deepEqual(CSE_SECONDARY_LOGIC, { AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 });
  const entries = [
    entry('constant', { constant: true, primaryKeys: [] }),
    entry('disabled', { constant: true, disabled: true, hostEnabled: false }),
    entry('primary'),
    entry('and-any', { selective: true, secondaryKeys: ['命中', '缺失'], selectiveLogic: 0 }),
    entry('not-all-yes', { selective: true, secondaryKeys: ['命中', '缺失'], selectiveLogic: 1 }),
    entry('not-all-no', { selective: true, secondaryKeys: ['命中', '另一个'], selectiveLogic: 1 }),
    entry('not-any-yes', { selective: true, secondaryKeys: ['甲', '乙'], selectiveLogic: 2 }),
    entry('not-any-no', { selective: true, secondaryKeys: ['命中'], selectiveLogic: 2 }),
    entry('and-all-yes', { selective: true, secondaryKeys: ['命中', '另一个'], selectiveLogic: 3 }),
    entry('and-all-no', { selective: true, secondaryKeys: ['命中', '缺失'], selectiveLogic: 3 }),
  ];
  const selected = selectCseWorldInfoEntries({ entries, scanText: '主键 命中 另一个' }).filter(item => item.decision.selected).map(item => item.entry.uid);
  assert.deepEqual(selected, ['constant', 'primary', 'and-any', 'not-all-yes', 'not-any-yes', 'and-all-yes']);
});

test('关键词匹配支持正则、安全 user/char 宏、大小写与宿主同义 whole-word 中文边界', () => {
  assert.equal(cseWorldInfoKeyMatches('Alpha 左佐 辛夷', '/alpha/iu'), true);
  assert.equal(cseWorldInfoKeyMatches('Alpha', 'alpha', { caseSensitive: true }), false);
  assert.equal(cseWorldInfoKeyMatches('Alpha', 'alpha', { caseSensitive: false }), true);
  assert.equal(cseWorldInfoKeyMatches('左佐看向辛夷', '{{char}}看向{{user}}', { macros: { char: '左佐', user: '辛夷' } }), true);
  assert.equal(cseWorldInfoKeyMatches('保留{{unknown}}', '{{unknown}}'), true, '未知宏必须保留字面，不编造替换值');
  assert.equal(cseWorldInfoKeyMatches('concatenate', 'cat', { matchWholeWords: true }), false);
  assert.equal(cseWorldInfoKeyMatches('小猫咪', '猫', { matchWholeWords: true }), true, '应保持宿主基于 JS \\W 的中文边界语义');
});

function scannerContexts() {
  const books = new Map([
    ['角色主书', { entries: { 1: { uid: 1, key: ['主'], content: '主书' } } }],
    ['角色附加', { entries: { 2: { uid: 2, key: ['附'], content: '附加' } } }],
    ['聊天书', { entries: { 3: { uid: 3, key: ['聊'], content: '聊天' } } }],
    ['人格书', { entries: { 4: { uid: 4, key: ['人'], content: '人格' } } }],
    ['全局书', { entries: { 5: { uid: 5, key: ['全'], content: '全局' } } }],
  ]);
  const base = {
    characterId: 0,
    characters: [{ avatar: 'char.png', data: { extensions: { world: '角色主书' }, character_book: { name: '内置书', entries: [
      { id: 6, keys: ['内'], secondary_keys: ['置'], selective: true, enabled: true, content: '内置', extensions: { selectiveLogic: 3, case_sensitive: true, match_whole_words: true } },
      { id: 7, keys: ['禁'], enabled: false, content: '内置禁用' },
    ] } } }],
    powerUserSettings: { persona_description_lorebook: '人格书' },
    chatMetadata: { world_info: '聊天书' },
  };
  const official = {
    ...structuredClone(base),
    async loadWorldInfo(name) { return books.get(name) ?? null; },
  };
  const officialBindings = {
    getSelectedWorldInfo: () => ['全局书'],
    getWorldInfoSettings: () => ({ charLore: [{ name: 'char', extraBooks: ['角色附加'] }] }),
    getDefaultCaseSensitive: () => false,
    getDefaultMatchWholeWords: () => false,
  };
  const luker = {
    ...structuredClone(base),
    chatWorldInfo: { getNames: () => ['聊天书'], globalSelection: ['全局书'] },
    getCharaFilename: () => 'char',
    getCharaAuxWorlds: () => ['角色附加'],
    async loadWorldInfoBatch(names) { return new Map(names.map(name => [name, books.get(name)])); },
  };
  return { official, officialBindings, luker };
}

test('原生单本与 Luker 批量读取等价，主外置书取代内嵌且保留全局与角色附加书', async () => {
  const { official, officialBindings, luker } = scannerContexts();
  const native = await scanWorldInfo(official, { bindings: officialBindings, strict: true, includeCatalog: false });
  const fork = await scanWorldInfo(luker, { strict: true, includeCatalog: false });
  const project = catalog => catalog.entries.map(item => ({ source: item.source, uid: item.uid, scope: item.scope, content: item.content, hostEnabled: item.hostEnabled, primaryKeys: item.primaryKeys, secondaryKeys: item.secondaryKeys, selective: item.selective, selectiveLogic: item.selectiveLogic, caseSensitive: item.caseSensitive, matchWholeWords: item.matchWholeWords }));
  assert.deepEqual(project(native), project(fork));
  assert.deepEqual(native.entries.map(item => item.source), ['角色主书', '角色附加', '聊天书', '人格书', '全局书']);
  assert.deepEqual(native.entries.filter(item => item.embedded), []);
});

test('严格关联书读取失败明确报错，且不会调用 simulate 或加载无关全库', async () => {
  let simulated = 0, loaded = [];
  const ctx = {
    characterId: 0, characters: [{ data: { extensions: { world: '缺失书' } } }],
    async loadWorldInfo(name) { loaded.push(name); return null; },
    async simulateWorldInfoActivation() { simulated += 1; return []; },
    getWorldInfoNames: () => ['缺失书', '无关全库'],
  };
  await assert.rejects(scanWorldInfo(ctx, { strict: true, includeCatalog: false }), error => error.code === 'V3_CSE_SOURCE_READ_FAILED');
  assert.deepEqual(loaded, ['缺失书']);
  assert.equal(simulated, 0);
  loaded = [];
  const excluded = await scanWorldInfo(ctx, { strict: true, includeCatalog: false, filterBookNames: names => names.filter(name => name !== '缺失书') });
  assert.deepEqual(excluded.entries, []);
  assert.deepEqual(loaded, [], '整本排除必须在读取前生效');
});

test('读取前整本排除坏主书，保留好书与人格书且不补内嵌；全部排除和零书正常', async () => {
  const loaded = [];
  const ctx = {
    characterId: 0,
    characters: [{ data: { extensions: { world: '坏书' }, character_book: { name: '角色内置书', entries: [{ id: 3, constant: true, content: '内置卡资料' }] } } }],
    powerUserSettings: { persona_description_lorebook: '人格书' },
    chatMetadata: { world_info: '好书' },
    async loadWorldInfo(name) {
      loaded.push(name);
      if (name === '坏书') return null;
      return { entries: { 1: { uid: 1, constant: true, content: `${name}资料` } } };
    },
  };
  const result = await scanWorldInfo(ctx, { strict: true, includeCatalog: false, filterBookNames: names => names.filter(name => name !== '坏书') });
  assert.deepEqual(loaded, ['好书', '人格书']);
  assert.deepEqual(result.entries.map(item => item.source), ['好书', '人格书']);
  const allExcluded = await scanWorldInfo(ctx, { strict: true, includeCatalog: false, filterBookNames: () => [] });
  assert.deepEqual(allExcluded.entries, []);
  const empty = await scanWorldInfo({ characters: [], chatMetadata: {} }, { strict: true, includeCatalog: false, filterBookNames: names => names });
  assert.deepEqual(empty.entries, []);
});

test('千人完整扫描保留超40k条目和筛选元数据，超过条目上限明确失败', async () => {
  const large = `${'前'.repeat(40000)}尾段`;
  const context = { characterId: 0, characters: [{ data: { extensions: { world: '完整书' } } }],
    async loadWorldInfo() { return { entries: { 7: { uid: 7, comment: '人物小传', key: ['林澈'], keysecondary: ['旧名'], content: large } } }; } };
  const ordinary = await scanWorldInfo(context, { includeCatalog: false });
  const complete = await scanWorldInfo(context, { complete: true, strict: true, includeCatalog: false });
  assert.equal(ordinary.entries[0].content.length, 40000);
  assert.equal(complete.entries[0].content, large);
  assert.equal(complete.entries[0].entryLabel, '人物小传');
  assert.deepEqual(complete.entries[0].primaryKeys, ['林澈']);
  assert.deepEqual(complete.entries[0].secondaryKeys, ['旧名']);
  const oversized = { ...context, async loadWorldInfo() {
    return { entries: Object.fromEntries(Array.from({ length: 5001 }, (_, index) => [String(index), { uid: index, content: '条目' }])) };
  } };
  await assert.rejects(scanWorldInfo(oversized, { complete: true, strict: true, includeCatalog: false }), error => error.code === 'QQJ_PEOPLE_WORLDBOOK_INCOMPLETE');
});

test('人物匹配分别读取完整 comment/title；完整模式超过500本明确失败', async () => {
  const longTitle = `${'说明'.repeat(300)}张三背景`;
  const context = { characterId: 0, characters: [{ data: { extensions: { world: '备注优先书' } } }],
    async loadWorldInfo() { return { entries: {
      1: { uid: 1, comment: '没有人物名的备注', title: longTitle, content: '正文' },
      2: { uid: 2, comment: '李四小传', title: '无关标题', content: '正文' },
    } }; } };
  const catalog = await scanWorldInfo(context, { complete: true, strict: true, includeCatalog: false });
  assert.equal(catalog.entries[0].title, longTitle);
  assert.equal(catalog.entries[0].comment, '没有人物名的备注');
  const candidates = await createWorldInfoSourceCandidates(catalog);
  assert.deepEqual(selectRelevantWorldInfoCandidates(candidates, [{ currentName: '张三', aliases: [] }]).map(item => item.uid), ['1']);
  assert.deepEqual(selectRelevantWorldInfoCandidates(candidates, [{ currentName: '李四', aliases: [] }]).map(item => item.uid), ['2']);

  const names = Array.from({ length: 501 }, (_, index) => `世界书${index}`);
  let loads = 0;
  const tooMany = { chatMetadata: { world_info: names }, async loadWorldInfo() { loads += 1; return { entries: {} }; } };
  await assert.rejects(scanWorldInfo(tooMany, { complete: true, strict: true, includeCatalog: false }), error => error.code === 'QQJ_PEOPLE_WORLDBOOK_INCOMPLETE');
  assert.equal(loads, 0, '超过书本上限时在读取前失败，不会只读前500本再继续');
});

test('作者注释区分缺失与明确空值，角色禁用及 replace/before/after 合并均忽略 interval', () => {
  const base = {
    characterId: 0, characters: [{ avatar: 'char.png', name: '左佐' }], getCharaFilename: () => 'char', chatMetadata: {},
    extensionSettings: { note: { default: '默认注释', defaultInterval: 9, chara: [{ name: 'char', prompt: '角色注释', useChara: true, position: 0 }] } },
  };
  assert.equal(captureCseAuthorNote(base).content, '角色注释');
  base.extensionSettings.note.chara[0].position = 1;
  assert.equal(captureCseAuthorNote(base).content, '角色注释\n默认注释');
  base.extensionSettings.note.chara[0].position = 2;
  assert.equal(captureCseAuthorNote(base).content, '默认注释\n角色注释');
  base.extensionSettings.note.chara[0].useChara = false;
  assert.equal(captureCseAuthorNote(base).content, '默认注释');
  base.chatMetadata.note_prompt = '';
  assert.equal(captureCseAuthorNote(base).content, '', '明确空字符串不得 truthy 回退默认注释');
  assert.equal(captureCseAuthorNote(base).intervalIgnored, true);
});

async function sourceHarness({ onLoad } = {}) {
  const chat = [user('旧用户谈到旧钥匙'), assistant('旧 AI 回应'), user('目标用户让左佐开门'), assistant('目标 AI 提到钥匙'), user('未来用户提到禁词'), assistant('未来 AI 提到未来词')];
  const floor = { hostLocator: { messageIndex: 3 }, content: { rawFingerprint: `sha256:${await sha256(chat[3].mes)}` } };
  const loaded = [];
  const context = {
    characterId: 0, characters: [{ avatar: 'char.png', name: '左佐', data: { description: '最新描述', personality: '最新性格', scenario: '最新场景', extensions: { world: '当前书' }, character_book: { name: '卡内旧副本', entries: [{ id: 99, enabled: true, constant: true, content: '外置已删除的旧资料不得发送' }] } } }],
    name1: '辛夷', name2: '左佐', powerUserSettings: { persona_description: '最新用户人设' },
    chatMetadata: { qianqianjie: { chatId: CHAT }, note_prompt: '持续作者参考' }, extensionSettings: { note: { default: '默认不该覆盖' } }, chat,
    async loadWorldInfo(name) {
      loaded.push(name);
      await onLoad?.({ context, chat, floor, name });
      return { entries: {
        1: { uid: 1, constant: true, content: '<背景>蓝灯 {{char}}</背景>' },
        2: { uid: 2, key: ['钥匙'], content: '绿灯 {{user}}' },
        3: { uid: 3, key: ['未来词'], content: '未来不得倒灌' },
        4: { uid: 4, constant: true, disable: true, content: '禁用不得进入' },
      } };
    },
  };
  const hostAdapter = { snapshot: () => ({ context, chat: context.chat }), getWorldInfoBindings: () => ({}) };
  const baseline = {
    userPersona: { entityId: 'user-id', name: '辛夷', description: '旧用户人设', aliases: ['辛夷'] },
    characterCard: { entityId: 'char-id', name: '左佐', description: '旧描述', personality: '旧性格', scenario: '旧场景' },
  };
  return { context, chat, floor, hostAdapter, baseline, loaded };
}

test('请求来源使用最新人设/角色/note和目标最近两轮，排除未来、禁用、旧 CSE 与共享整本排除', async () => {
  const h = await sourceHarness();
  h.chat[0].is_system = true; h.chat[0].extra = { type: 'narrator' };
  h.chat[2].is_system = true; h.chat[2].extra = { qianqianjieAutoHide: true };
  h.chat[1].mes = '<qqj-cse>旧 CSE 不可自激活</qqj-cse>旧 AI 回应'; h.chat[1].swipes = [h.chat[1].mes];
  const result = await captureCseRequestSources({
    hostAdapter: h.hostAdapter, baseline: h.baseline, floor: h.floor, expectedChatId: CHAT,
    filterWorldInfoSources: sources => sources, sanitizerOptions: {},
  });
  assert.equal(result.userPersona.description, '最新用户人设');
  assert.deepEqual([result.characterCard.description, result.characterCard.personality, result.characterCard.scenario], ['最新描述', '最新性格', '最新场景']);
  assert.equal(result.authorNote.content, '持续作者参考');
  assert.deepEqual(result.worldInfoSources.map(source => [source.locator, source.content, source.triggerReason]), [
    ['当前书:1', '<背景>蓝灯 左佐</背景>', 'constant'], ['当前书:2', '绿灯 辛夷', 'primary'],
  ]);
  assert.doesNotMatch(result.targetWindow.scanText, /未来|旧 CSE/);
  assert.doesNotMatch(result.targetWindow.scanText, /旧用户谈到旧钥匙/, '带宿主 extra.type 的真实系统 user 消息必须排除');
  assert.match(result.targetWindow.scanText, /目标用户让左佐开门/, '自动隐藏但仍是 user 的正常楼必须进入扫描窗');
  assert.equal(h.baseline.userPersona.description, '旧用户人设');
  assert.equal(result.diagnostics.selectedEntries, 2);
  assert.equal(JSON.stringify(result.diagnostics).includes('蓝灯 左佐'), false, '内部诊断不得复制正文');

  const excluded = await captureCseRequestSources({
    hostAdapter: h.hostAdapter, baseline: h.baseline, floor: h.floor, expectedChatId: CHAT,
    filterWorldInfoSources: sources => sources.filter(source => source.sourceName !== '当前书'), sanitizerOptions: {},
  });
  assert.deepEqual(excluded.worldInfoSources, [], '共享整本排除必须在发送前作用于最终选择条目');
  assert.deepEqual(h.loaded, ['当前书'], '第二次调用已排除整本，不得再次读取该书');
});

test('双丝网只省略动态调度、加载和写入协议，保留条件与独立引文', async () => {
  const { createCseEnvelope, locateEvidenceQuote } = await import('../src/v3/cse-engine.js');
  const h = await sourceHarness();
  const loader = "<%_ await getwi('外部条目').then(value => print(String(value))) _%>";
  const dispatcher = '<%_ await Promise.resolve(getvar("flag")); print( "<event_trigger>" ); ids.map(id => getwi(id)); print( "</event_trigger>" ); _%>';
  const profile = "<% if (x) { %>甲信任乙<% } else { %>甲防备乙<% } %>";
  const custom = "<%_ const x=await getwi('甲'); print(String('她答应陪同'+x)) _%>";
  const mixed = '---\n变量更新规则:\n  变量: 1\n人物:\n  乙: 船长';
  h.context.loadWorldInfo = async () => ({ entries: [
    { uid: 1, constant: true, content: "<%_ if (getvar('x')) { _%>" + loader + '<%_ } _%>' },
    { uid: 2, constant: true, content: profile + loader + '乙信任甲' },
    { uid: 3, constant: true, content: "<% print('甲是船长') %>" },
    { uid: 4, constant: true, comment: '[mvu_update]变量输出格式', content: '<UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>' },
    { uid: 5, constant: true, content: custom },
    { uid: 6, constant: true, comment: '[mvu_update]变量更新规则', content: mixed },
    { uid: 7, constant: true, content: dispatcher },
    { uid: 8, constant: true, content: dispatcher + profile },
    { uid: 9, constant: true, content: '<%_ await getwi("甲").then( ( result ) => print( String(result) ) ) _%>' },
  ] });
  const sources = await captureCseRequestSources({ ...h, expectedChatId: CHAT });
  assert.deepEqual(sources.worldInfoSources.map(row => row.locator), ['当前书:2', '当前书:3', '当前书:5', '当前书:6', '当前书:8']);
  assert.deepEqual(sources.worldInfoSources.slice(2).map(row => row.content), [custom, mixed, dispatcher + profile]);
  assert.ok(sources.worldInfoSources[0].content.includes(profile));
  assert.equal(sources.worldInfoSources[1].content, "<% print('甲是船长') %>");
  const envelope = createCseEnvelope({ floor: h.floor, floorMemory: { summary: { aiText: '在船上' } }, baseline: h.baseline,
    requestSources: sources, trackedSubjects: [], entities: [] });
  const ref = envelope.request.payload.relevantBaseline.worldInfo[0].evidenceSource;
  const evidence = envelope.scope.evidenceSources.find(row => row.source === ref);
  assert.equal(evidence.locator, '当前书:2');
  assert.equal(locateEvidenceQuote(evidence.contents, '乙信任甲'), '乙信任甲');
  assert.equal(locateEvidenceQuote(evidence.contents, profile + '乙信任甲'), null);
  assert.equal(locateEvidenceQuote(evidence.contents, '外部条目'), null);
});

test('来源异步读取期间切聊天或改目标窗口会 stale，修改目标后的无关尾楼不会作废冻结请求', async () => {
  const switched = await sourceHarness({ onLoad: ({ context }) => { context.chatMetadata.qianqianjie.chatId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; } });
  await assert.rejects(captureCseRequestSources({ hostAdapter: switched.hostAdapter, baseline: switched.baseline, floor: switched.floor, expectedChatId: CHAT }), error => error.code === 'V3_CSE_STALE');

  const changedTarget = await sourceHarness({ onLoad: ({ chat }) => { chat[3].mes = '目标正文被改'; chat[3].swipes = ['目标正文被改']; } });
  await assert.rejects(captureCseRequestSources({ hostAdapter: changedTarget.hostAdapter, baseline: changedTarget.baseline, floor: changedTarget.floor, expectedChatId: CHAT }), error => error.code === 'V3_CSE_STALE');

  const changedTail = await sourceHarness({ onLoad: ({ chat }) => { chat[5].mes = '无关尾楼被改'; chat[5].swipes = ['无关尾楼被改']; } });
  const frozen = await captureCseRequestSources({ hostAdapter: changedTail.hostAdapter, baseline: changedTail.baseline, floor: changedTail.floor, expectedChatId: CHAT });
  assert.equal(frozen.worldInfoSources.length, 2);
});


test('主外置书删除的额外UID不从同名或异名内嵌恢复，普通与完整扫描一致', async t => {
  for (const embeddedName of ['当前主书', '卡内旧书']) await t.test(embeddedName, async () => {
    for (const complete of [false, true]) {
      const loaded = [];
      const ctx = { characterId: 0, characters: [{ data: { extensions: { world: '当前主书' }, character_book: { name: embeddedName, entries: [
        { id: 1, enabled: true, constant: true, content: '卡内旧版' },
        { id: 2, enabled: true, constant: true, content: '外置已删除的旧总结' },
      ] } } }], async loadWorldInfo(name) { loaded.push(name); return { entries: { 1: { uid: 1, constant: true, content: '外置现行资料' } } }; } };
      const catalog = await scanWorldInfo(ctx, { complete, strict: true, includeCatalog: false });
      assert.deepEqual(catalog.entries.map(item => [item.key, item.content, item.embedded]), [['当前主书::1', '外置现行资料', false]]);
      assert.deepEqual(loaded, ['当前主书']);
      assert.deepEqual(catalog.bookNames, ['当前主书']);
    }
  });
});

test('主绑定在过滤和加载前决定权威：空书、整本排除、读取失败均不回退内嵌', async () => {
  let reads = 0;
  const ctx = { characterId: 0, characters: [{ data: { extensions: { world: '主外置' }, character_book: { name: '内嵌旧书', entries: [{ id: 9, enabled: true, content: '旧材料' }] } } }],
    async loadWorldInfo() { reads += 1; return { entries: {} }; } };
  assert.deepEqual((await scanWorldInfo(ctx, { strict: true, includeCatalog: false })).entries, []);
  assert.equal(reads, 1);
  assert.deepEqual((await scanWorldInfo(ctx, { strict: true, includeCatalog: false, filterBookNames: names => names.filter(name => name !== '主外置') })).entries, []);
  assert.equal(reads, 1, '排除主书后不读外置，也不能补不同名内嵌');
  ctx.loadWorldInfo = async () => { reads += 1; throw new Error('模拟读取失败'); };
  const permissive = await scanWorldInfo(ctx, { includeCatalog: false });
  assert.deepEqual(permissive.entries, []); assert.ok(permissive.warnings.some(item => item.code === 'WORLDBOOK_READ_FAILED'));
  await assert.rejects(scanWorldInfo(ctx, { strict: true, includeCatalog: false }), error => error.code === 'V3_CSE_SOURCE_READ_FAILED');
  await assert.rejects(scanWorldInfo(ctx, { complete: true, includeCatalog: false }), error => error.code === 'QQJ_PEOPLE_WORLDBOOK_INCOMPLETE');
});

test('兼容根层和助手primary主绑定，外置disabled不被内嵌enabled覆盖', async t => {
  for (const mode of ['root', 'helper']) await t.test(mode, async () => {
    const character = { data: { character_book: { name: '旧内嵌', entries: [{ id: 2, enabled: true, constant: true, content: '不再允许的内嵌资料' }] } } };
    if (mode === 'root') character.extensions = { world: '外置' };
    const ctx = { characterId: 0, characters: [character], async loadWorldInfo() { return { entries: { 1: { uid: 1, disable: true, constant: true, content: '宿主禁用' } } }; } };
    const bindings = mode === 'helper' ? { getCharLorebooks: () => ({ primary: '外置', additional: [] }) } : {};
    const catalog = await scanWorldInfo(ctx, { bindings, strict: true, includeCatalog: false });
    assert.deepEqual(catalog.entries.map(item => [item.source, item.hostEnabled, item.availability]), [['外置', false, 'disabled']]);
    assert.deepEqual(selectCseWorldInfoEntries({ entries: catalog.entries, scanText: '' }).filter(item => item.decision.selected), []);
  });
});

test('无主绑定的纯内嵌及仅辅助书卡继续可读，保内嵌disabled与匹配元数据', async t => {
  for (const mode of ['none', 'aux-api', 'charLore', 'helper-additional']) await t.test(mode, async () => {
    const ctx = { characterId: 0, characters: [{ avatar: '角色.png', data: { character_book: { name: '未导入内嵌', entries: [
      { id: 6, keys: ['内'], secondary_keys: ['置'], selective: true, enabled: true, content: '内嵌资料', extensions: { selectiveLogic: 3, case_sensitive: true, match_whole_words: true } },
      { id: 7, enabled: false, content: '内嵌禁用' },
    ] } } }], async loadWorldInfo(name) { assert.equal(name, '辅助书'); return { entries: { 1: { uid: 1, content: '辅助资料' } } }; } };
    const bindings = {};
    if (mode === 'aux-api') ctx.getCharaAuxWorlds = () => ['辅助书'];
    if (mode === 'charLore') bindings.getWorldInfoSettings = () => ({ charLore: [{ name: '角色', extraBooks: ['辅助书'] }] });
    if (mode === 'helper-additional') bindings.getCharLorebooks = () => ({ primary: '', additional: ['辅助书'] });
    const catalog = await scanWorldInfo(ctx, { bindings, strict: true, includeCatalog: false });
    const embedded = catalog.entries.filter(item => item.embedded);
    assert.deepEqual(embedded.map(item => [item.uid, item.hostEnabled, item.selectiveLogic]), [['6', true, 3], ['7', false, 0]]);
    assert.deepEqual(embedded[0].primaryKeys, ['内']); assert.deepEqual(embedded[0].secondaryKeys, ['置']);
    assert.equal(embedded[0].caseSensitive, true); assert.equal(embedded[0].matchWholeWords, true);
    assert.deepEqual(catalog.entries.filter(item => !item.embedded).map(item => item.source), mode === 'none' ? [] : ['辅助书']);
    const excluded = await scanWorldInfo(ctx, { bindings, strict: true, includeCatalog: false, filterBookNames: names => names.filter(name => name !== '未导入内嵌') });
    assert.deepEqual(excluded.entries.filter(item => item.embedded), []);
  });
});


test('USER异常swipes沿可见正文激活关键词，明确空串保留清空语义', async t => {
  for (const shape of ['emptySwipes', 'outOfRange', 'selectedBlank', 'selectedValid']) await t.test(shape, async () => {
    const message = user('激活词');
    if (shape === 'emptySwipes') message.swipes = [];
    if (shape === 'outOfRange') { message.swipes = ['旧候选']; message.swipe_id = 9; }
    if (shape === 'selectedBlank') { message.swipes = ['']; message.swipe_id = 0; }
    if (shape === 'selectedValid') { message.swipes = ['明确所选激活词']; message.swipe_id = 0; }
    const chat = [message, assistant('正常回应')];
    const context = { chatMetadata: { qianqianjie: { chatId: CHAT } }, characterId: 0,
      characters: [{ data: { character_book: { name: '内置书', entries: [{ id: 1, keys: ['激活词'], enabled: true, content: '关键词作者资料' }] } } }] };
    const floor = { hostLocator: { messageIndex: 1 }, content: { rawFingerprint: `sha256:${await sha256(chat[1].mes)}` } };
    const result = await captureCseRequestSources({ hostAdapter: { snapshot: () => ({ chat, context }) },
      baseline: { userPersona: { name: '用户' }, characterCard: { name: '角色' } }, floor, expectedChatId: CHAT });
    const expected = shape === 'selectedBlank' ? [] : [shape === 'selectedValid' ? '明确所选激活词' : '激活词'];
    assert.deepEqual(result.targetWindow.rows.filter(row => row.role === 'user').map(row => row.content), expected);
    assert.deepEqual(result.worldInfoSources.map(source => source.content), expected.length ? ['关键词作者资料'] : []);
  });
});
