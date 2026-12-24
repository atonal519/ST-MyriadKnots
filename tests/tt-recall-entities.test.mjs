import test from 'node:test';
import assert from 'node:assert/strict';
import { cseSelectionContext, historySelectionContext, scheduledHistorySelection } from '../src/v3/recall-selector.js';
import { selectRecallWithLlm } from '../src/v3/recall-llm-selector.js';

const person = '66666666-6666-4666-8666-666666666666';
const user = '88888888-7777-4777-8777-777777777777';
const queryContext = {
  text: '月湾档案员 访客 归还 馆藏钥匙', latestUserText: '月湾档案员 访客 归还 馆藏钥匙',
  recentAssistantText: '月湾档案员登记', previousUserText: '借阅', messageCount: 3,
};

function makeSource(n) {
  return {
    status: 'ready', chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    narrativeGeneration: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', headCheckpointId: 'head', rootRevision: 1,
    coverage: {
      stableAiFloors: n, stableThroughAssistantSeq: n, rememberedAiFloors: n,
      missingAssistantSeq: [], cseThroughAssistantSeq: n, memoryComplete: true, cseCurrent: true,
    },
    entities: [
      { entityId: person, entityType: 'person', displayName: '月湾档案员', aliases: ['阿月'], specialRole: 'char' },
      { entityId: user, entityType: 'person', displayName: '访客', aliases: ['客人'], specialRole: 'user' },
    ],
    floorMemories: Array.from({ length: n }, (_, i) => ({
      floorId: 'floor-' + (i + 1), floorMemoryId: 'memory-' + (i + 1), assistantSeq: i + 1,
      summary: '访客与月湾档案员办理馆藏钥匙归还手续 ' + i, participants: [person, user],
      chronology: [], locations: [], commitments: [], openLoops: [], exactAnchors: [],
      observations: [], privateCognition: [], informationTransfers: [],
      events: [{
        title: '归还钥匙', description: '月湾档案员向访客确认归还馆藏钥匙 ' + i,
        candidateStatus: 'accepted', participantEntityIds: [person, user],
      }],
      actions: [{
        actorEntityId: person, action: '将钥匙转交访客 ' + i, description: '交还馆藏钥匙 ' + i,
        targetEntityIds: [user], candidateStatus: 'accepted',
      }],
    })),
    currentState: [],
    cseChanges: Array.from({ length: 18 }, (_, i) => ({
      deltaId: 'd' + i, floorId: 'floor-' + (i + 1), assistantSeq: i + 1,
      subjectEntityId: person, layer: 'adaptive', action: 'refine',
      before: { text: '对访客借钥匙尚有疑虑 ' + i, towardEntityId: user },
      after: { text: '归还馆藏钥匙后信任访客 ' + i, towardEntityId: user },
    })),
  };
}

test('TT 分片沿用整组评分和顺序，实体改名与人物变化重新参与选材', async t => {
  const key = '__TAURITAVERN__';
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  Object.defineProperty(globalThis, key, { configurable: true, value: { api: { extension: { store: {} } } } });
  const source = makeSource(540);
  const prompts = [];
  for (const edited of [false, true]) {
    if (edited) {
      source.entities[0].displayName = '月湾副馆长';
      source.entities[0].aliases.push('月湾档案员');
      source.cseChanges[1].after.text = '归还钥匙后仍有疑虑';
    }
    const sync = historySelectionContext(source, queryContext);
    assert.ok(sync.facts.some(value => value._entityText.includes(source.entities[0].displayName)));
    assert.deepEqual(await scheduledHistorySelection(source, queryContext), sync);
    const { changes } = cseSelectionContext(source, queryContext);
    assert.equal(changes.length, 18);
    const result = await selectRecallWithLlm({
      source, queryContext, contextSize: 32000,
      generateUtilityTask: async ({ taskMessages }) => {
        prompts.push(taskMessages[0].content);
        return { jsonData: { history_exclude_keys: [], state_exclude_keys: [] } };
      },
    });
    assert.equal(result.cseChanges.length, 18);
    assert.ok(result.injectionText.includes(source.entities[0].displayName));
  }
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], prompts[1]);
});
