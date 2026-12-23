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

test('已确认的短名凭共同细节续接，原链和时间顺序不变，排除只影响对应旧句', async () => {
  const { createConfirmedEchoProjection, occurrencePair } = await import('../src/v3/thread-echo/chains.js');
  const start = row(1, '山洞里藏着一块银矿。');
  const source = row(4, '祭司称这块星燧能照亮古井。','古井旁的星燧。');
  const next = row(9, '孩子在古井旁边举起星燧。','星燧和古井。');
  const unrelated = row(14, '欢迎来到星燧，今日特价。','新开的酒馆星燧。');
  const future = row(18, '银矿发出耀眼的光。');
  const point = (r,term) => ({ floorId:r.id, fingerprint:r.fingerprint, term, start:r.text.indexOf(term), quoteStart:0, quote:r.text });
  const chain = {id:'c',nodes:[point(start,'银矿'), point(source,'星燧'), point(future,'银矿')]};
  const snapshot = structuredClone(chain);
  const index = createSourceIndex([start,source,next,unrelated,future]);
  const projection = createConfirmedEchoProjection(index,{chains:[chain]});
  const links = findEchoes(index,next.id,projection);
  assert.deepEqual(links.map(link => [link.term,link.kind,link.sources.map(item => item.floor)]), [['星燧','clue',[8,2]]]);
  assert.deepEqual(findEchoes(index,unrelated.id,projection),[]);
  const pair = occurrencePair(next,links[0],source);
  const filtered = createConfirmedEchoProjection(index,{chains:[chain],rejectedPairs:[pair]}).filterAutomatic(next,links,[]);
  assert.deepEqual(filtered[0].sources.map(item => item.floor),[2]);
  assert.deepEqual(projection.confirmedAt(index.byId.get(source.id))[0].sources.map(item => item.floor),[2,8]);
  assert.deepEqual(chain,snapshot);
  const stale = createSourceIndex([{...start,isCurrent:()=>false},source,next,future]);
  assert.deepEqual(findEchoes(stale,next.id,createConfirmedEchoProjection(stale,{chains:[chain]})),[]);
});

test('标题中的普通词让位于明列的物件，另一段可独立回看先前选中且属同事项的原句', () => {
  const a = row(1,'西门的铜质水车由老匠人安装，轮轴缺角，水闸已经锈死。','铜质水车，老匠人安装，轮轴缺角，水闸锈死。','铜质水车');
  const b = row(3,'河口两艘渡船困在浅滩，洪水淹没堤坝，工兵争论是否撤离。','河口两艘渡船，浅滩、洪水、堤坝、工兵争论。','渡船争论');
  const last = row(12,'那架铜质水车，老匠人安装，轮轴缺角，水闸锈死。\n河口两艘渡船还在浅滩，工兵争论是否撤离，洪水淹没堤坝。','铜质水车，老匠人安装，轮轴缺角，水闸锈死。河口两艘渡船，工兵争论，浅滩、洪水和堤坝。','渡船争论');
  Object.assign(b.evidence.matters[0],{text:b.evidence.summary,matterId:'crossing'});
  Object.assign(last.evidence.matters[0],{text:last.evidence.summary,matterId:'crossing',object:'铜质水车、灯笼'});
  last.evidence.selectedFloors=[b.id];
  const index = createSourceIndex([a,b,row(4,'行人折返。'),row(5,'深夜。'),last]);
  assert.deepEqual(findEchoes(index,last.id).map(link => [link.term,link.sources[0].floor]),[['铜质水车',2],['河口两艘渡船',6]]);
});
