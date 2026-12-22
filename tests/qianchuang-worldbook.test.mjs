import test from 'node:test';
import assert from 'node:assert/strict';
import { indexQianchuangWorldInfo } from '../src/place-worldbook-material.js';
import { selectPlaceWorldbookSources } from '../src/v3/place-foundation.js';

const candidate = (value, extra = {}) => ({ kind: 'worldbook', id: 'book:1', fingerprint: 'hash', constant: true,
  hostEnabled: true, availability: 'enabled', primaryKeys: [], content: JSON.stringify(value), ...extra });

test('千窗按同名节点的各自路径索引物理材料，保留括号别名、来源及楼层，不索引人物和剧情', () => {
  const book = candidate({
    甲苑: { 下层: { '1. 书房 (Study)': { 家具: ['书桌'], 使用者: ['人物甲'], 剧情: { 布局: '不可见' } } } },
    乙苑: { 书房: { 设备: ['落地灯'] } },
  });
  const records = indexQianchuangWorldInfo({ candidates: [book] });
  const rooms = records.filter(row => row.names.includes('书房'));
  assert.deepEqual(rooms.map(row => [row.path, row.texts]), [
    [['甲苑', '下层', '1. 书房 (Study)'], ['书桌']], [['乙苑', '书房'], ['落地灯']],
  ]);
  assert.ok(rooms[0].names.includes('Study'));
  assert.deepEqual(records[rooms[0].parent].names, ['下层']);
  assert.ok(rooms.every(row => row.sourceKey === book.id && row.fingerprint === book.fingerprint));
  assert.doesNotMatch(JSON.stringify(records), /人物甲|不可见/);
  assert.deepEqual(selectPlaceWorldbookSources({ candidates: [book] }).map(row => row.content), [book.content]);
});

test('世界书地点筛选使用静态宏的索引结果，原始材料不改，排除禁用、脚本、坏 JSON 和人物档案', () => {
  const book = candidate({ '{{user}}的房间': { 描述: '{{char}}的书桌' } });
  const candidates = [book, candidate({ 大厅: { 描述: '甲' } }, { hostEnabled: false }),
    candidate({ 大厅: { 描述: '乙' } }, { availability: 'disabled' }), candidate({}, { content: '{' }),
    candidate({ 大厅: { 描述: '<% throw Error() %>' } }), candidate({ 人物: { 性格: '安静', 外观: '长发' } })];
  const macros = { user: '林“川”', char: '林岚' }, before = structuredClone(candidates);
  const indexed = indexQianchuangWorldInfo({ candidates, macros }).filter(row => row.texts.length);
  assert.deepEqual(indexed.map(row => [row.names, row.texts]), [[['林“川”的房间'], ['林岚的书桌']]]);
  const selected = selectPlaceWorldbookSources({ candidates, macros });
  assert.deepEqual(selected.map(row => row.content), [book.content]);
  assert.deepEqual(selected[0].identityAliases, macros);
  assert.deepEqual(candidates, before);
});

test('普通摘要优先用当前地点标签和树中上级的逐字材料，不发送无关长人物或脚本条目', async () => {
  const { selectScenePlaceWorldbookSources } = await import('../src/v3/place-organization-sources.js');
  const palaceText = '塔尔诺城皇宫位于王都北侧。皇宫内院的旁门值房设有交接柜。';
  const palace = candidate({}, { id: 'palace', locator: 'palace', comment: '宫苑地图', content: palaceText + '\n\n' + '无关偏殿的宴会细节。'.repeat(150) });
  const person = candidate({}, { id: 'npc', locator: 'npc', comment: '人物档案', primaryKeys: ['凯'], content: '凯旋归来的个人经历。'.repeat(200) });
  const script = candidate({}, { id: 'script', locator: 'script', content: '<% ' + '凯旋'.repeat(1000) + ' %>' });
  const candidates = [person, script, palace], sources = selectPlaceWorldbookSources({ candidates, organize: true });
  const rows = selectScenePlaceWorldbookSources({ candidates, sources, texts: ['内院旁门值房，人物凯在交接柜旁。'], locationReferences: ['塔尔诺城·皇宫·内院旁门值房'], places: [{ entityId: 'palace', displayName: '塔尔诺城皇宫' }] });
  assert.ok(rows.some(row => row.content.includes(palaceText)));
  assert.ok(rows.every(row => row.locator === 'palace' && row.fingerprint === palace.fingerprint && palace.content.includes(row.content)));
  assert.ok(rows.every(row => row.content.length <= 700));
  assert.equal(selectPlaceWorldbookSources({ candidates, organize: true }).length, 3, '主动整理的全文读取保持原语义');
});

test('未知地点的结构化名字及同名地址分支可以首次发现，并携带原文中的设施', async () => {
  const { selectScenePlaceWorldbookSources } = await import('../src/v3/place-organization-sources.js');
  const book = candidate({ 甲馆: { 描述: '东区的馆', 书房: { 家具: ['栗木桌'] } }, 乙馆: { 描述: '西区的馆', 书房: { 家具: ['银台灯'] } }, 无关: { 描述: '路人'.repeat(1000) } }, { comment: '地点地图' });
  const rows = selectScenePlaceWorldbookSources({ candidates: [book], sources: selectPlaceWorldbookSources({ candidates: [book], organize: true }), texts: ['来到书房'], locationReferences: ['书房'] });
  const sent = rows.map(row => row.content).join('\n');
  assert.match(sent, /甲馆/); assert.match(sent, /乙馆/); assert.match(sent, /栗木桌/); assert.match(sent, /银台灯/);
  assert.ok(rows.every(row => book.content.includes(row.content)));
});

test('普通摘要从混合条目保留真实地点原文并排除脚本中段及仅匹配泛化标签的远处宫殿', async () => {
  const { selectScenePlaceWorldbookSources } = await import('../src/v3/place-organization-sources.js');
  const location = '塔尔诺城皇宫内院旁门值房位于西翼门庭。';
  const mixed = candidate({}, { id: 'mixed', locator: 'mixed', comment: '地图', content: '<%' + '脚本内容'.repeat(60) + '塔尔诺城皇宫内院旁门值房执行动态事件。' + '脚本内容'.repeat(60) + '%>\n\n' + location });
  const remote = candidate({}, { id: 'remote', locator: 'remote', comment: '远方宫殿', content: '另一王国的皇宫设有百座喷泉。' });
  const candidates = [mixed, remote], sources = selectPlaceWorldbookSources({ candidates, organize: true });
  const rows = selectScenePlaceWorldbookSources({ candidates, sources, texts: ['你走进值房。'], locationReferences: ['塔尔诺城·皇宫·内院旁门值房'] });
  assert.ok(rows.some(row => row.content.includes(location)));
  assert.ok(rows.every(row => row.locator === 'mixed' && !row.content.includes('脚本内容') && !row.content.includes('动态事件')));
});

test('摘要模型只收到必要世界书键与共享宏，本地来源字段仍支持逐字验证和保存', async () => {
  const { createExtractorEnvelope } = await import('../src/v3/extractor.js');
  const { expandPlacePaths } = await import('../src/v3/place-foundation.js');
  const id = n => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const content = '宿舍位于甲馆内，设有书房。';
  const worldbook = [{ sourceKey: 'worldbook-1', kind: 'worldbook', sourceName: '地点书', locator: 'book:1', fingerprint: 'sha256:test', content,
    identityAliases: { user: '林岚', char: '顾清和' } }];
  const floor = { id: id(3), chatId: id(1), narrativeGeneration: id(2), assistantSeq: 1, content: { canonicalContent: '进入宿舍。' } };
  const envelope = await createExtractorEnvelope({ batchId: id(4), chatId: floor.chatId, narrativeGeneration: floor.narrativeGeneration, floor, placeWorldbookSources: worldbook });
  assert.deepEqual(envelope.request.payload.placeWorldbookSources, [{ sourceKey: 'worldbook-1', sourceName: '地点书', content }]);
  assert.deepEqual(envelope.request.payload.placeWorldbookIdentityAliases, worldbook[0].identityAliases);
  assert.deepEqual(envelope.scope.placeWorldbookSources, worldbook);
  const patch = await expandPlacePaths({ envelope, now: '2026-11-08T00:00:00.000Z', packet: { placePaths: [{ path: [{ name: '甲馆' }, { name: '宿舍' }], source: 'worldbook', sourceKey: 'worldbook-1', exactQuote: content }] } });
  assert.ok(patch.foundationPatch.facts.some(fact => fact.kind === 'containment' && fact.source.locator === worldbook[0].locator && fact.source.fingerprint === worldbook[0].fingerprint));
});

test('新地点的自然语言主键在到达场景且原世界书正文也命中时保留可引用材料', async () => {
  const { selectScenePlaceWorldbookSources } = await import('../src/v3/place-organization-sources.js');
  for (const [name, content] of [['红桦居', '青原村的红桦居在谷仓旁。'], ['琥珀堂', '北塔的琥珀堂靠近古钟。']]) {
    const book = candidate({}, { content, primaryKeys: [name], constant: false });
    const rows = selectScenePlaceWorldbookSources({ candidates: [book], sources: selectPlaceWorldbookSources({ candidates: [book], organize: true }), texts: [`我走进了${name}。`] });
    assert.equal(rows[0]?.content, content);
  }
});
