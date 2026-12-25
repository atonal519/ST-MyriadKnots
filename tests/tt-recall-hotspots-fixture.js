import { makeLongSource, makeSource, queryContext } from './tt-recall-work-fixture.js';

// Fictional topics repeat across nonadjacent memories. No real chats or requests.
export function hotspotCase(chat, count, dense = false) {
  const source = count > 360 ? makeLongSource(chat, count) : makeSource(count);
  source.entities.push({ entityId: 'room', entityType: 'place', displayName: '月湾书库', aliases: [] });
  source.placeWorkspace = { chatId: source.chatId, placesByEntityId: { room: { description: '柜台有橡木抽屉', relations: '入口在东侧' } } };
  const query = { ...queryContext, text: '访客归还月湾书库的馆藏钥匙', latestUserText: '访客归还月湾书库的馆藏钥匙' };
  const groups = dense ? 12 : 72;
  for (const [i, memory] of source.floorMemories.entries()) {
    const topic = i % groups;
    const label = Array.from({ length: dense ? 36 : 10 }, (_, j) => 'topic' + topic + 'ref' + j).join(' ');
    memory.summary = [
      '档案员核对第' + i + '次借阅记录。', label + '，有关藏书的交接手续已在当日登记。',
      '访客查阅文档并在柜台登记。', chat[(i * 13) % chat.length].slice(0, 95) + '。',
      '另外一份文书已交给馆员。', '离开前需要再检查柜台。', '归还钥匙后暂时没有其他安排。'
    ].join('');
    memory.summarySource = i % 71 === 0 ? 'user' : 'ai';
    memory.participants = [{ entityId: 'reader' + (i % 3) }];
  }
  const selection = { status: 'ready', coverage: source.coverage, floors: [], states: [], cseChanges: [],
    storylines: [], injectionText: '', stages: { finalInjectionItemCount: 0 }, limits: {} };
  const excludedHistoryCandidates = source.floorMemories.slice(0, 44).map(m => ({ text: m.summary, kind: 'summary', floorId: m.floorId }));
  return { source, selection, queryContext: query, excludedHistoryCandidates, contextSize: 32000, recallTokenLimit: 8000 };
}
