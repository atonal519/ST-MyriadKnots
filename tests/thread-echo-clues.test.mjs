import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceIndex } from '../src/v3/story-source.js';
import { findEchoes } from '../src/v3/thread-echo/select.js';

function row(order, text, summary = '', title = '', extra = {}) {
  return {
    id: `f${order}`, order, floor: order * 2, fingerprint: `body-${order}`, text, entities: [],
    evidence: { summary, signals: [], matters: title ? [{ id: `event-${order}`, title, text: title, previous: [] }] : [] },
    ...extra,
  };
}

const first = row(1, '旧祭司说，先祖受赐的星燧并非石头，排列古怪的紫晶球体上带有冷香。', '旧祭司记录紫晶球体和冷香。');
const current = row(8, '如今终于知道，先祖受赐的星燧不是石头，它是排列古怪、带着冷香的紫晶球体。', '星燧的真形终于查明。', '揭示星燧真形');
const rows = [first, row(2,'散步的人走过小路。'), row(3,'钟声响起。'), row(4,'大家到庭院集合。'), row(5,'天亮了。'),
  row(7,'他翻开账册，星燧是这家商店出售的一款酒。','酒馆卖酒。','酒馆出售商品'), current,
  row(9,'后来才知道星燧发出光芒。','星燧的新作用','星燧放光')];

test('剧情回声依据更早的独立上下文，可越过最近同词异义的提及', () => {
  const links = findEchoes(createSourceIndex(rows), current.id);
  assert.equal(links.length, 1);
  assert.equal(links[0].term, '星燧');
  assert.equal(links[0].sources[0].sourceId, first.id);
  assert.equal(links[0].sources[0].quote, first.text);
});

test('回声来源按查询楼截断，查询顺序、后文、失效或排除内容均不影响历史原文', () => {
  const expected = findEchoes(createSourceIndex(rows.slice(0,-1)),current.id);
  const index = createSourceIndex(rows);
  findEchoes(index,'f9');
  assert.deepEqual(findEchoes(index,current.id),expected);
  for (const extra of [{ isCurrent:()=>false }, { excluded:true }]) {
    const edited = createSourceIndex(rows.map(item=>item===first ? {...item,...extra} : item));
    assert.ok(!findEchoes(edited,current.id).some(link=>link.sources.some(source=>source.sourceId===first.id)));
  }
});

test('同一个普通名词属于不同事项时不串接', () => {
  const moneyRows = [row(1,'本周五结清尾款并办完房屋过户。','房屋过户与尾款约定。','房屋过户与尾款约定'),
    row(2,'去商店买菜。'), row(3,'老板催品牌广告尾款，还没安排财务付款。','品牌广告合同尚未结清尾款。','品牌广告尾款'),
    row(4,'回到办公室。'), row(5,'把品牌广告的尾款付清。','品牌广告合同结清尾款。','品牌广告尾款')];
  assert.ok(!findEchoes(createSourceIndex(moneyRows),'f5').some(link=>link.sources.some(source=>source.sourceId==='f1')));
});
