const person = '66666666-6666-4666-8666-666666666666';
const user = '88888888-7777-4777-8777-777777777777';
export const queryContext = {
  text: '月湾档案员 访客 归还 馆藏钥匙', latestUserText: '月湾档案员 访客 归还 馆藏钥匙',
  recentAssistantText: '月湾档案员登记', previousUserText: '借阅', messageCount: 3,
};

export function makeSource(n) {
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

// A dense synthetic cast, invented state changes and TT-QA data only.
export function makeLongSource(chat, n) {
  const source = makeSource(n);
  for (let i = 2; i < 924; i++) source.entities.push({
    entityId: 'e' + i, entityType: 'person', displayName: '档案馆同伴' + i, aliases: ['借阅者' + i],
  });
  source.cseChanges = Array.from({ length: 1006 }, (_, i) => ({
    ...source.cseChanges[i % 18], deltaId: 'd' + i, assistantSeq: i + 1,
    floorId: 'floor-' + (i + 1), subjectEntityId: 'e' + (2 + i % 920),
  }));
  source.floorMemories.forEach((memory, i) => {
    const extra = chat[i % chat.length].slice(0, 175);
    memory.summary += extra;
    memory.events[0].description += extra;
    memory.actions[0].description += extra;
  });
  return source;
}
