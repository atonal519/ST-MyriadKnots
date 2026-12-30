import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicMemoryBridge, formatPublicMemoryProjection, installPublicMemoryBridge, QQJ_PUBLIC_MEMORY_BRIDGE_KEY } from '../src/v3/public-memory-bridge.js';

const QQJ_CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GENERATION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FLOOR1 = '11111111-1111-4111-8111-111111111111';
const FLOOR2 = '22222222-2222-4222-8222-222222222222';
const FLOOR3 = 'aaaaaaaa-1111-4111-8111-111111111111';
const MEMORY1 = '33333333-3333-4333-8333-333333333333';
const DELTA1 = '44444444-4444-4444-8444-444444444444';
const BASELINE = '55555555-5555-4555-8555-555555555555';
const PERSON = '66666666-6666-4666-8666-666666666666';
const ITEM = '77777777-7777-4777-8777-777777777777';
const identity = () => ({ hostChatId: 'host-chat', chatId: QQJ_CHAT, characterLocator: 'char.png', personaLocator: 'me.png' });
const source = () => ({
  status: 'ready', chatId: QQJ_CHAT, narrativeGeneration: 'generation', headCheckpointId: 'head', rootRevision: 7,
  coverage: { stableAiFloors: 20, rememberedAiFloors: 19, missingAssistantSeq: [20], cseThroughAssistantSeq: 19, memoryComplete: false, cseCurrent: false },
  entities: [
    { entityId: 'p1', entityType: 'person', displayName: '沈砚', aliases: ['阿砚'], specialRole: 'char' },
    { entityId: 'p2', entityType: 'person', displayName: '顾舟', aliases: [], specialRole: 'user' },
  ],
  floorMemories: [{
    assistantSeq: 1, summary: '用户修订后的长期摘要。', chronology: [{ time: { kind: 'relative', sourceText: '次日清晨', normalized: null, precision: 'unresolved', relativeToAssistantSeq: 7 }, description: '' }], events: [{ title: '雨夜会面', description: '二人在钟楼重逢。' }],
    actions: [{ actorEntityId: 'p1', targetEntityIds: ['p2'], action: '交出地图', completion: 'completed', result: '顾舟收下' }],
    commitments: [{ speakerEntityId: 'p1', targetEntityIds: ['p2'], kind: 'promise', content: '天亮前守住北门', status: 'accepted' }],
    openLoops: [{ description: '追兵身份仍未查明', ownerEntityIds: ['p1'] }],
    privateCognition: [{ ownerEntityId: 'p1', content: '不得对外暴露的原始内心全文' }],
  }],
  currentState: [{ subjectEntityId: 'p1', core: [{ text: '习惯独自承担风险', visibility: 'authorial', reason: '长期塑造', sourceAssistantSeq: 1 }], adaptive: [], situational: [{ text: '担心顾舟受伤', visibility: 'private', reason: '雨夜行动', sourceAssistantSeq: 19 }] }],
});

const emptyMemory = {
  participants: [], locations: [], commitments: [], openLoops: [], exactAnchors: [], eventFragments: [], actions: [], observations: [], privateCognition: [], informationTransfers: [],
};

function reachable({ revision = 7, head = '88888888-8888-4888-8888-888888888888', summary = '雨夜里约定下次在钟楼见。', cseUnavailable = false } = {}) {
  const stateItem = { id: ITEM, text: '始终记得雨夜承诺', visibility: 'private', reason: '亲口答应', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: DELTA1 };
  return {
    status: 'ready', rootRevision: revision,
    root: { status: 'ready', chatId: QQJ_CHAT, narrativeGeneration: GENERATION, headCheckpointId: head, sourceSnapshotFingerprint: `snapshot-${revision}` },
    checkpoint: { id: head, narrativeGeneration: GENERATION, sourceSnapshotFingerprint: `snapshot-${revision}` }, baseline: { id: BASELINE }, run: {},
    floors: [{ id: FLOOR1, assistantSeq: 1 }, { id: FLOOR2, assistantSeq: 2 }],
    floorMemories: [{ id: MEMORY1, floorId: FLOOR1, recordStatus: 'active', summary: { effectiveSource: 'ai', aiText: summary }, ...emptyMemory }],
    entities: [{ id: PERSON, entityType: 'person', displayName: '裴晚生', aliases: [{ name: '阿裴' }], specialRole: 'char', recordStatus: 'active', status: 'established' }],
    stateDeltas: cseUnavailable ? [] : [{ id: DELTA1, floorId: FLOOR1, floorMemoryId: MEMORY1, recordStatus: 'active', subjectSnapshots: [{ subjectEntityId: PERSON, core: [], adaptive: [], situational: [stateItem] }], fixedChanges: [{ subjectEntityId: PERSON, items: [{ category: 'situational', action: 'add', before: null, after: stateItem }] }] }],
    currentStates: [],
    ...(cseUnavailable ? { cseUnavailable: true } : {}),
  };
}

const rootEnvelope = value => ({ status: 'ready', revision: value.rootRevision, data: structuredClone(value.root) });
test('第一批辅助隔离：公开读取允许目录局部不可用并返回健康核心资料', async () => {
  let reads = 0;
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => source() }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    identityProjectionProvider: async (_target, options = {}) => {
      assert.equal(options.allowUnavailable, true);
      return { unavailableSources: ['people', 'places'] };
    },
    readSource: async ({ identityProjection }) => {
      reads += 1; assert.deepEqual(identityProjection.unavailableSources, ['people', 'places']);
      return source();
    },
  });
  const result = await bridge.readMemory();
  assert.equal(result.status, 'ready'); assert.equal(reads, 1);
  assert.match(JSON.stringify(result), /用户修订后的长期摘要/);
});
const readyFoundation = value => ({ getState: () => ({ status: 'ready' }), getReachable: () => value });

test('formatter 保留正式长期记忆和 CSE 可见性边界，不输出 privateCognition 原文', () => {
  const text = formatPublicMemoryProjection(source());
  assert.match(text, /用户修订后的长期摘要/);
  assert.match(text, /AI #1（相对时间（未解析；相对 AI #7）：次日清晨）/);
  assert.match(text, /雨夜会面/);
  assert.match(text, /沈砚 → 顾舟：完成「交出地图」/);
  assert.match(text, /承诺\/计划/);
  const joint = source();
  Object.assign(joint.floorMemories[0].commitments[0], { kind: 'agreement', coSpeakerEntityIds: ['p2'], targetEntityIds: ['p1', 'p2'] });
  const rendered = formatPublicMemoryProjection(joint);
  assert.match(rendered, /沈砚、顾舟：共同约定「天亮前守住北门」/u);
  assert.equal(rendered.split('天亮前守住北门').length, 2);
  assert.match(text, /追兵身份仍未查明/);
  assert.match(text, /作者塑造参考，不代表任何人物知情/);
  assert.match(text, /仅 沈砚 本人知情/);
  assert.match(text, /仅连续到 AI #19，不代表当前完整状态/);
  joint.coverage = { ...joint.coverage, stableThroughAssistantSeq:20, cseCurrent:true };
  assert.match(formatPublicMemoryProjection(joint), /仅连续到 AI #19/u);
  joint.coverage.cseThroughAssistantSeq = 20;
  assert.match(formatPublicMemoryProjection(joint), /已保存人物状态（截至 AI #20）/u);
  assert.doesNotMatch(text, /不得对外暴露的原始内心全文/);
  assert.match(formatPublicMemoryProjection(source()), /人工校准为最高依据/u);
});

test('公共桥只调用正式 projection 读取，区分宿主 chatId 与 QQJ UUID，且不触发任何写入或 AI', async () => {
  let reads = 0, writes = 0, aiCalls = 0, saveChatCalls = 0, promptCalls = 0, receiptCalls = 0;
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: {
      readReachable: async () => { reads += 1; return source(); },
      putRecord: async () => { writes += 1; }, replaceRecord: async () => { writes += 1; }, commitRoot: async () => { writes += 1; },
    },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    isEnabled: () => true,
    readSource: async ({ store }) => store.readReachable(),
  });
  const result = await bridge.readMemory();
  assert.equal(result.status, 'ready');
  assert.equal(result.identity.hostChatId, 'host-chat');
  assert.equal(result.identity.qqjChatId, QQJ_CHAT);
  assert.notEqual(result.identity.hostChatId, result.identity.qqjChatId);
  assert.equal(reads, 1);
  assert.equal(writes + aiCalls + saveChatCalls + promptCalls + receiptCalls, 0);
});

test('同版本 ready 地基快照只核对一次 root 并直接走真实 projectRecallSource，公开结果与冷读一致', async () => {
  const value = reachable();
  let rootReads = 0, reachableReads = 0;
  const hostAdapter = { snapshot: () => ({ chatId: 'host-chat', chat: [] }) };
  const session = { getState: () => ({ status: 'ready', identity: identity() }), identity };
  const cold = await createPublicMemoryBridge({
    session,
    store: { readReachable: async () => structuredClone(value) },
    hostAdapter,
  }).readMemory();
  const warm = await createPublicMemoryBridge({
    session,
    store: {
      readRoot: async () => { rootReads += 1; return rootEnvelope(value); },
      readReachable: async () => { reachableReads += 1; throw new Error('同版本缓存命中不应重新 readReachable'); },
    },
    hostAdapter,
    foundationRuntime: readyFoundation(value),
  }).readMemory();

  assert.equal(warm.status, 'ready');
  assert.equal(rootReads, 1);
  assert.equal(reachableReads, 0);
  assert.deepEqual({ text: warm.text, anchor: warm.anchor, coverage: warm.coverage }, { text: cold.text, anchor: cold.anchor, coverage: cold.coverage });
  assert.match(warm.text, /雨夜里约定下次在钟楼见/);
  assert.match(warm.text, /始终记得雨夜承诺/);
});

test('公共桥 fresh 投影使用当前人工合并映射，旧称历史归保留人物且 toward 同步改写', async () => {
  const value = reachable();
  const target = '99999999-9999-4999-8999-999999999999';
  value.entities.push({ ...value.entities[0], id: target, displayName: '裴今生', aliases: [] });
  value.stateDeltas[0].subjectSnapshots[0].situational[0].towardEntityId = PERSON;
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => structuredClone(value) },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    identityProjectionProvider: async () => ({ identityRedirectsByEntityId: { [PERSON]: target }, deletedEntityIds: [] }),
  });
  const result = await bridge.readMemory();
  assert.equal(result.status, 'ready'); assert.match(result.text, /裴今生（别名：裴晚生、阿裴）/);
  assert.match(result.text, /对象：裴今生/); assert.doesNotMatch(result.text, /- 裴晚生（/);
});

test('root 版本变化或无 ready 完整快照时沿用原 readRecallSource，并返回新版本', async () => {
  const cached = reachable();
  const changed = reachable({ revision: 8, head: '99999999-9999-4999-8999-999999999999', summary: '新版本钟楼记忆。' });
  let rootReads = 0, reachableReads = 0;
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: {
      readRoot: async () => { rootReads += 1; return rootEnvelope(changed); },
      readReachable: async () => { reachableReads += 1; return structuredClone(changed); },
    },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    foundationRuntime: readyFoundation(cached),
  });
  const result = await bridge.readMemory();
  assert.equal(result.status, 'ready');
  assert.match(result.text, /新版本钟楼记忆/);
  assert.deepEqual(result.anchor, { narrativeGeneration: GENERATION, headCheckpointId: changed.root.headCheckpointId, rootRevision: 8 });
  assert.equal(rootReads, 1);
  assert.equal(reachableReads, 1);

  let coldReads = 0;
  const noSnapshot = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => { coldReads += 1; return structuredClone(changed); } },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    foundationRuntime: { getState: () => ({ status: 'idle' }), getReachable: () => cached },
  });
  assert.equal((await noSnapshot.readMemory()).status, 'ready');
  assert.equal(coldReads, 1);
});

test('同版本候选的 readRoot 报错不把旧快照当成功，旧格式 CSE fallback 冷读仍保留摘要', async () => {
  const cached = reachable();
  let reachableReads = 0;
  const failed = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: {
      readRoot: async () => { throw new Error('root GET failed'); },
      readReachable: async () => { reachableReads += 1; return structuredClone(cached); },
    },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    foundationRuntime: readyFoundation(cached),
  });
  const error = await failed.readMemory();
  assert.equal(error.status, 'error');
  assert.equal(error.message, '千千结记忆读取失败。');
  assert.equal(reachableReads, 0);

  const legacyCse = reachable({ cseUnavailable: true, summary: '旧格式仍可用的长期摘要。' });
  const fallback = await createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async options => {
      assert.deepEqual(options, { mode: 'projection', allowRecallCseFallback: true, signal: null });
      return structuredClone(legacyCse);
    } },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
  }).readMemory();
  assert.equal(fallback.status, 'ready');
  assert.match(fallback.text, /旧格式仍可用的长期摘要/);
  assert.doesNotMatch(fallback.text, /当前人物状态/);
});

test('关闭、未 ready 和切聊天迟到均返回简明状态，不自动 prepare 身份', async () => {
  let prepareCalls = 0, rootReads = 0, resolveRead;
  let current = identity();
  const session = {
    getState: () => ({ status: 'ready', identity: current }),
    identity: () => current,
    prepare: () => { prepareCalls += 1; },
  };
  const foundationRuntime = readyFoundation(reachable());
  const disabled = createPublicMemoryBridge({ session, store: { readRoot: async () => { rootReads += 1; }, readReachable: async () => source() }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) }, foundationRuntime, isEnabled: false });
  assert.equal((await disabled.readMemory()).status, 'disabled');
  const notReady = createPublicMemoryBridge({ session: { ...session, getState: () => ({ status: 'idle' }) }, store: { readRoot: async () => { rootReads += 1; }, readReachable: async () => source() }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) }, foundationRuntime });
  assert.equal((await notReady.readMemory()).status, 'not-ready');
  const pending = createPublicMemoryBridge({ session, store: { readReachable: () => new Promise(resolve => { resolveRead = resolve; }) }, hostAdapter: { snapshot: () => ({ chatId: current.hostChatId, chat: [] }) }, readSource: async ({ store }) => store.readReachable() });
  const task = pending.readMemory();
  current = { ...identity(), hostChatId: 'other-host-chat' };
  resolveRead(source());
  assert.equal((await task).status, 'stale');
  assert.equal(prepareCalls, 0);
  assert.equal(rootReads, 0);
});

test('getSnapshot 同步返回三分区副本，保留重分析中的人工摘要并区分 CSE 已知空与未知', () => {
  let memoryReads = 0, peopleReads = 0, forbiddenCalls = 0;
  const forbiddenCall = () => { forbiddenCalls += 1; throw new Error('getSnapshot 不得调用读取之外的入口'); };
  const stateItem = { id: ITEM, text: '仍在等待答复', visibility: 'private', reason: '已保存依据', origin: 'delta', towardEntityId: PERSON, towardDisplayName: '裴晚生', sourceFloorId: FLOOR1, sourceAssistantSeq: 1, internal: '不公开' };
  const beforeItem = { id: 'old-item', text: '原先保持距离', visibility: 'observable', reason: '旧依据', origin: 'delta', towardEntityId: PERSON, towardDisplayName: '裴晚生', sourceFloorId: FLOOR1, sourceAssistantSeq: 1 };
  const savedItem = { text: '楼内保存状态', visibility: 'expressed', reason: '当楼表达', origin: 'delta', towardEntityId: null, towardDisplayName: null, sourceFloorId: FLOOR1, sourceAssistantSeq: 1 };
  const memoryState = {
    status: 'running', chatId: QQJ_CHAT, memorySnapshotStatus: 'ready', memorySyncStatus: 'syncing', headCheckpointId: 'head-public', cseReady: false,
    cseSubjects: [{ subjectEntityId: PERSON, displayName: '裴晚生', core: [stateItem], adaptive: [], situational: [] }],
    floors: [{
      floorId: FLOOR1, messageIndex: 12, assistantSeq: 7, status: 'running', summary: '人工摘要第一行\n人工摘要第二行', summarySource: 'user', memory: { recordStatus: 'active', raw: '不公开' },
      cse: { status: 'running', deltaId: DELTA1, record: { fixedChangesAvailable: true, subjects: [{ subjectEntityId: PERSON, displayName: '裴晚生', changes: [{ category: 'situational', action: 'update', beforeText: '重复旧文本', afterText: '重复新文本', before: beforeItem, after: stateItem }] }], endStateSubjects: [{ subjectEntityId: PERSON, displayName: '裴晚生', core: [], adaptive: [], situational: [savedItem] }] } },
    }, {
      floorId: FLOOR2, messageIndex: 14, assistantSeq: 8, status: 'ready', summary: '旧楼摘要', summarySource: 'ai', memory: { recordStatus: 'active' },
      cse: { status: 'ready', deltaId: 'legacy-delta', record: { fixedChangesAvailable: false, subjects: [{ subjectEntityId: PERSON, displayName: '裴晚生', changes: [{ category: 'core', action: 'add', before: null, after: stateItem }] }], endStateSubjects: [{ subjectEntityId: PERSON, displayName: '裴晚生', core: [savedItem], adaptive: [], situational: [] }] } },
    }, {
      floorId: FLOOR3, messageIndex: 16, assistantSeq: 9, status: 'ready', summary: '零变化摘要', summarySource: 'ai', memory: { recordStatus: 'active' },
      cse: { status: 'noChange', deltaId: 'empty-delta', record: { fixedChangesAvailable: true, subjects: [], endStateSubjects: [] } },
    }],
  };
  const profile = { entityId: PERSON, name: '裴晚生', aliases: '阿裴', gender: '', notes: '保留全文资料', manualFields: ['notes'], source: 'manual', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-02T00:00:00.000Z', privateProgress: '不公开' };
  const peopleState = { status: 'generating', chatId: QQJ_CHAT, revision: 9, people: [{ entityId: PERSON, displayName: '裴晚生', entityDisplayName: '旧称甲', aliases: ['阿裴'], specialRole: 'char', selected: true, profiled: true, profile, avatar: 'data:image/png;base64,PRIVATE' }] };
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity, prepare: forbiddenCall },
    store: { readReachable: forbiddenCall, readRoot: forbiddenCall, putRecord: forbiddenCall, replaceRecord: forbiddenCall, commitRoot: forbiddenCall },
    hostAdapter: { snapshot: forbiddenCall },
    memoryRuntime: { getState: () => { memoryReads += 1; return memoryState; }, refreshStatus: forbiddenCall, prepareCurrent: forbiddenCall, extractFloor: forbiddenCall, analyzeNextState: forbiddenCall },
    peopleRuntime: { getState: () => { peopleReads += 1; return peopleState; }, refresh: forbiddenCall, generateMissingProfiles: forbiddenCall, regenerateProfile: forbiddenCall },
  });

  const result = bridge.getSnapshot();
  assert.equal(result instanceof Promise, false);
  assert.equal(memoryReads, 1); assert.equal(peopleReads, 1);
  assert.equal(forbiddenCalls, 0, '不得读取 store、宿主正文或触发准备、刷新、摘要/CSE分析及人物生成');
  assert.deepEqual(result.identity, { hostChatId: 'host-chat', qqjChatId: QQJ_CHAT, characterLocator: 'char.png', personaLocator: 'me.png' });
  assert.deepEqual(result.memory, { status: 'ready', syncStatus: 'syncing', headCheckpointId: 'head-public', floors: [
    { floorId: FLOOR1, messageIndex: 12, assistantSeq: 7, summary: '人工摘要第一行\n人工摘要第二行', summarySource: 'user' },
    { floorId: FLOOR2, messageIndex: 14, assistantSeq: 8, summary: '旧楼摘要', summarySource: 'ai' },
    { floorId: FLOOR3, messageIndex: 16, assistantSeq: 9, summary: '零变化摘要', summarySource: 'ai' },
  ] });
  assert.equal(result.cse.ready, false, '部分 CSE 仍可在 cseReady=false 时公开');
  assert.equal(result.cse.currentSubjects[0].core[0].id, ITEM);
  assert.equal(Object.hasOwn(result.cse.currentSubjects[0].core[0], 'internal'), false);
  assert.deepEqual(result.cse.floors.map(floor => [floor.status, floor.changesKnown]), [['running', true], ['ready', false], ['noChange', true]]);
  assert.deepEqual(result.cse.floors[0].changes[0].changes[0], { category: 'situational', action: 'update', before: { id: 'old-item', text: '原先保持距离', visibility: 'observable', reason: '旧依据', origin: 'delta', towardEntityId: PERSON, towardDisplayName: '裴晚生', sourceFloorId: FLOOR1, sourceAssistantSeq: 1 }, after: { id: ITEM, text: '仍在等待答复', visibility: 'private', reason: '已保存依据', origin: 'delta', towardEntityId: PERSON, towardDisplayName: '裴晚生', sourceFloorId: FLOOR1, sourceAssistantSeq: 1 } });
  assert.equal(Object.hasOwn(result.cse.floors[0].changes[0].changes[0], 'beforeText'), false);
  assert.equal(result.cse.floors[1].changes, null, '旧记录逐项变化未知，不得冒充已确认零变化');
  assert.equal(result.cse.floors[1].savedSubjects[0].core[0].text, '楼内保存状态', '旧记录自身保存的楼内快照仍可读取');
  assert.deepEqual(result.cse.floors[2].changes, [], '新记录明确保存的零变化保持为空数组');
  assert.equal(result.cse.floors[0].savedSubjects[0].situational[0].id, null, '历史 DTO 未提供 id 时明确返回 null');
  assert.equal(result.people.status, 'generating'); assert.equal(result.people.revision, 9);
  assert.equal(result.people.items[0].profile.notes, '保留全文资料');
  assert.equal(Object.hasOwn(result.people.items[0], 'avatar'), false); assert.equal(Object.hasOwn(result.people.items[0].profile, 'privateProgress'), false);

  result.memory.floors[0].summary = '第三方篡改';
  result.cse.currentSubjects[0].core[0].text = '第三方篡改';
  result.cse.floors[0].changes[0].changes[0].after.text = '第三方篡改';
  result.people.items[0].aliases.push('第三方别名'); result.people.items[0].profile.notes = '第三方篡改';
  const again = bridge.getSnapshot();
  assert.equal(memoryReads, 2); assert.equal(peopleReads, 2);
  assert.equal(forbiddenCalls, 0);
  assert.equal(again.memory.floors[0].summary, '人工摘要第一行\n人工摘要第二行');
  assert.equal(again.cse.currentSubjects[0].core[0].text, '仍在等待答复');
  assert.equal(again.cse.floors[0].changes[0].changes[0].after.text, '仍在等待答复');
  assert.deepEqual(again.people.items[0].aliases, ['阿裴']); assert.equal(again.people.items[0].profile.notes, '保留全文资料');
  assert.deepEqual(peopleState.people[0].aliases, ['阿裴']); assert.equal(profile.notes, '保留全文资料');
});

test('getPromptSnapshot 同步返回当前已注册双槽文本副本，且不读取后端、正文或其他 runtime', () => {
  let promptReads = 0, forbiddenCalls = 0;
  const forbiddenCall = () => { forbiddenCalls += 1; throw new Error('轻量 prompt 快照不得调用其他入口'); };
  const live = { chatId: QQJ_CHAT, hostChatId: 'host-chat', recall: { text: '<qqj_recalled_context>召回正文</qqj_recalled_context>' }, prequel: { text: '<qqj_prequel>前情正文</qqj_prequel>' } };
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity, prepare: forbiddenCall },
    store: { readReachable: forbiddenCall, readRoot: forbiddenCall, putRecord: forbiddenCall },
    hostAdapter: { snapshot: forbiddenCall },
    memoryRuntime: { getState: forbiddenCall }, peopleRuntime: { getState: forbiddenCall },
    recallRuntime: { getPromptSnapshot: () => { promptReads += 1; return live; }, getState: forbiddenCall, intercept: forbiddenCall },
  });

  const result = bridge.getPromptSnapshot();
  assert.equal(result instanceof Promise, false);
  assert.deepEqual(result, { status: 'ready', scope: 'latest-prepared', identity: { hostChatId: 'host-chat', qqjChatId: QQJ_CHAT, characterLocator: 'char.png', personaLocator: 'me.png' }, recall: { text: live.recall.text }, prequel: { text: live.prequel.text } });
  assert.equal(promptReads, 1); assert.equal(forbiddenCalls, 0);
  result.recall.text = '第三方篡改'; result.prequel.text = '第三方篡改';
  const again = bridge.getPromptSnapshot();
  assert.equal(again.recall.text, live.recall.text); assert.equal(again.prequel.text, live.prequel.text);
  assert.equal(promptReads, 2); assert.equal(forbiddenCalls, 0);
});

test('getPromptSnapshot 对未注册、关闭、未 ready、错聊天和 getter 异常诚实降级', () => {
  let reads = 0;
  const base = {
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => source() },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
  };
  const empty = createPublicMemoryBridge({ ...base, recallRuntime: { getPromptSnapshot: () => { reads += 1; return null; } } }).getPromptSnapshot();
  assert.deepEqual(empty, { status: 'empty', scope: 'latest-prepared', message: '当前没有千千结已注册的记忆材料。', identity: { hostChatId: 'host-chat', qqjChatId: QQJ_CHAT, characterLocator: 'char.png', personaLocator: 'me.png' }, recall: { text: '' }, prequel: { text: '' } });
  const disabled = createPublicMemoryBridge({ ...base, isEnabled: false, recallRuntime: { getPromptSnapshot: () => { reads += 1; return null; } } }).getPromptSnapshot();
  assert.equal(disabled.status, 'disabled');
  const notReady = createPublicMemoryBridge({ ...base, session: { ...base.session, getState: () => ({ status: 'idle' }) }, recallRuntime: { getPromptSnapshot: () => { reads += 1; return null; } } }).getPromptSnapshot();
  assert.equal(notReady.status, 'not-ready');
  assert.equal(reads, 1, '关闭和身份未 ready 时不得读取 recall runtime');

  const mismatch = createPublicMemoryBridge({ ...base, recallRuntime: { getPromptSnapshot: () => ({ chatId: 'other-chat', hostChatId: 'other-host', recall: { text: '串档' }, prequel: { text: '串档' } }) } }).getPromptSnapshot();
  assert.equal(mismatch.status, 'empty'); assert.equal(mismatch.recall.text, ''); assert.equal(mismatch.prequel.text, '');
  const failed = createPublicMemoryBridge({ ...base, recallRuntime: { getPromptSnapshot: () => { throw new Error('private detail'); } } }).getPromptSnapshot();
  assert.deepEqual(failed, { status: 'error', scope: 'latest-prepared', message: '千千结当前记忆材料读取失败。', identity: { hostChatId: 'host-chat', qqjChatId: QQJ_CHAT, characterLocator: 'char.png', personaLocator: 'me.png' }, recall: { text: '' }, prequel: { text: '' } });
});

test('getSnapshot 在关闭、未加载及聊天不匹配时不触发准备并让三个分区独立降级', () => {
  let memoryReads = 0, peopleReads = 0, prepares = 0;
  const base = {
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity, prepare: () => { prepares += 1; } },
    store: { readReachable: async () => source() },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    memoryRuntime: { getState: () => { memoryReads += 1; return { chatId: QQJ_CHAT, memorySnapshotStatus: 'unavailable', memorySyncStatus: 'syncing', headCheckpointId: 'wrong', floors: [], cseReady: false, cseSubjects: [] }; } },
    peopleRuntime: { getState: () => { peopleReads += 1; return { chatId: QQJ_CHAT, status: 'ready', revision: 3, people: [] }; } },
  };
  const disabled = createPublicMemoryBridge({ ...base, isEnabled: false });
  assert.equal(disabled.getSnapshot().status, 'disabled');
  assert.equal(memoryReads + peopleReads + prepares, 0, '关闭时不得读取任何 runtime getter');

  const partial = createPublicMemoryBridge(base).getSnapshot();
  assert.deepEqual(partial.memory, { status: 'unavailable', syncStatus: 'syncing', headCheckpointId: null, floors: [] });
  assert.deepEqual(partial.cse, { ready: false, currentSubjects: [], floors: [] });
  assert.deepEqual(partial.people, { status: 'ready', revision: 3, items: [] });

  const mismatch = createPublicMemoryBridge({
    ...base,
    memoryRuntime: { getState: () => { memoryReads += 1; return { chatId: 'other-chat', memorySnapshotStatus: 'ready', memorySyncStatus: 'idle', headCheckpointId: 'foreign', floors: [{ memory: { recordStatus: 'active' }, summary: '串档' }] }; } },
    peopleRuntime: { getState: () => { peopleReads += 1; return { chatId: 'other-chat', status: 'ready', revision: 10, people: [{ entityId: PERSON, displayName: '串档' }] }; } },
  }).getSnapshot();
  assert.deepEqual(mismatch.memory, { status: 'not-ready', syncStatus: 'idle', headCheckpointId: null, floors: [] });
  assert.deepEqual(mismatch.cse, { ready: false, currentSubjects: [], floors: [] });
  assert.deepEqual(mismatch.people, { status: 'not-ready', revision: null, items: [] });
  assert.equal(prepares, 0);
});

test('getSnapshot getter 异常保留后续健康人物分区', () => {
  let peopleReads = 0;
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => source() },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    memoryRuntime: { getState: () => { throw new Error('snapshot provider failed'); } },
    peopleRuntime: { getState: () => { peopleReads += 1; return { chatId: QQJ_CHAT, status: 'ready', people: [{ entityId: PERSON, displayName: '健康人物' }] }; } },
  });
  const result = bridge.getSnapshot();
  assert.equal(result.status, 'ready');
  assert.equal(result.memory.status, 'error');
  assert.equal(result.people.status, 'ready');
  assert.equal(result.people.items[0].displayName, '健康人物');
  assert.equal(peopleReads, 1);
});

test('getPeopleAvatars 批量读取已加载人物头像，不调用通用快照或其他读取入口', () => {
  const avatar = 'data:image/png;base64,PRIVATE';
  const calls = [];
  const requested = [PERSON, 'missing-person', PERSON];
  const peopleRuntime = {
    getPeopleAvatars: ids => {
      calls.push(ids);
      return { status: 'ready', chatId: QQJ_CHAT, avatarsByEntityId: { [PERSON]: avatar, 'missing-person': null } };
    },
    getState: () => assert.fail('头像桥不得复制通用人物档案状态'),
    refresh: () => assert.fail('头像桥不得刷新人物档案'),
  };
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: () => assert.fail('头像桥不得读取记忆图') },
    hostAdapter: { snapshot: () => assert.fail('头像桥不得读取宿主聊天') },
    peopleRuntime,
  });

  assert.equal(typeof bridge.getPeopleAvatars, 'function', '版本化公开桥应提供批量头像入口');
  const result = bridge.getPeopleAvatars(requested);
  assert.equal(result instanceof Promise, false);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.identity, { hostChatId: 'host-chat', qqjChatId: QQJ_CHAT, characterLocator: 'char.png', personaLocator: 'me.png' });
  assert.deepEqual(result.avatarsByEntityId, { [PERSON]: avatar, 'missing-person': null });
  assert.deepEqual(calls, [[PERSON, 'missing-person']], '重复请求 ID 合并后只交给运行时一次');
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.avatarsByEntityId), true);
  assert.throws(() => { result.avatarsByEntityId[PERSON] = 'tampered'; }, TypeError);
  assert.equal(bridge.getPeopleAvatars([PERSON]).avatarsByEntityId[PERSON], avatar);
});

test('安装器只清理自己挂载的版本化桥', () => {
  const globalRef = {};
  const mount = installPublicMemoryBridge({ globalRef, session: { getState: () => ({ status: 'ready', identity: identity() }), identity }, store: { readReachable: async () => source() }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) } });
  assert.equal(globalRef[QQJ_PUBLIC_MEMORY_BRIDGE_KEY], mount.bridge);
  assert.equal(typeof mount.bridge.getSnapshot, 'function');
  assert.equal(typeof mount.bridge.getPromptSnapshot, 'function');
  assert.equal(typeof mount.bridge.getPeopleAvatars, 'function');
  mount.cleanup();
  assert.equal(Object.hasOwn(globalRef, QQJ_PUBLIC_MEMORY_BRIDGE_KEY), false);
});


test('用户权威：公开上下文以baseline统一旧user查询、状态和本人记忆', async () => {
  const value = reachable(), oldUser = 'edededed-1111-4111-8111-edededededed';
  value.baseline.userPersona = { entityId: PERSON };
  const canonical = { ...value.entities[0], specialRole: 'user', displayName: '合成用户', aliases: [] };
  value.entities = [{ ...canonical, id: oldUser }, canonical];
  value.floorMemories[0].privateCognition = [{ ownerEntityId: oldUser, content: '旧用户本人的合成想法' }];
  const bridge = createPublicMemoryBridge({ session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => value }, foundationRuntime: readyFoundation(value), hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    peopleRuntime: { getState: () => ({ status: 'ready', chatId: QQJ_CHAT, people: [] }) },
    memoryRuntime: { getCurrentSubjectStates: () => ({ status: 'ready', subjects: [{ subjectEntityId: PERSON, core: [], adaptive: [],
      situational: [{ text: 'canonical用户状态', visibility: 'private', sourceAssistantSeq: 1 }] }] }) } });
  const context = await bridge.readContext({ entityIds: [oldUser] });
  assert.equal(context.status, 'ready');
  assert.equal(context.actors.length, 1);
  assert.equal(context.actors[0].entityId, PERSON);
  assert.match(context.actors[0].stateText, /canonical用户状态/u);
  assert.match(context.actors[0].memoryText, /旧用户本人的合成想法/u);
});

test('公开人物目录沿用当前有效称谓类别，正式晋升和旧版缺省按本次快照读取', async () => {
  const person = { entityId: PERSON, displayName: '代称', nameKind: 'temporary', mainCharacter: true };
  const bridge = createPublicMemoryBridge({
    session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => reachable() },
    hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) },
    peopleRuntime: { getState: () => ({ chatId: QQJ_CHAT, status: 'ready', people: [person] }) },
  });
  const read = () => bridge.getPeopleSnapshot().people.items[0];
  assert.equal(read().nameKind, 'temporary');
  assert.equal(read().mainCharacter, true);
  person.nameKind = 'named';
  assert.equal(read().nameKind, 'named');
  delete person.nameKind;
  delete person.mainCharacter;
  assert.equal(Object.hasOwn(read(), 'nameKind'), false);
  assert.equal(Object.hasOwn(read(), 'mainCharacter'), false);
});

test('有效别名：公开人物DTO及人物上下文读取同一有效目录，不改原资料', async () => {
  const value = reachable(), profile = { aliases: '旧档案三项', manualFields: [], notes: '已存资料' };
  const peopleState = { chatId: QQJ_CHAT, status: 'ready', profilesByEntityId: { [PERSON]: profile }, people: [{ entityId: PERSON, displayName: '裴晚生', entityDisplayName: '裴晚生', aliases: ['阿裴', '新称'], profile, profiled: true }] };
  value.entities[0].aliases.push({ name: '新称' });
  const bridge = createPublicMemoryBridge({ session: { getState: () => ({ status: 'ready', identity: identity() }), identity }, store: { readReachable: async () => value }, foundationRuntime: readyFoundation(value), hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) }, peopleRuntime: { getState: () => peopleState } });
  assert.equal(bridge.getPeopleSnapshot().people.items[0].profile.aliases, '阿裴、新称');
  const context = await bridge.readContext({ entityIds: [PERSON] });
  assert.match(context.actors[0].profileText, /aliases：阿裴、新称/);
  assert.equal(profile.aliases, '旧档案三项');
  profile.manualFields = ['aliases']; profile.aliases = '';
  peopleState.people[0].aliases = [];
  const cleared = await bridge.readContext({ entityIds: [PERSON] });
  assert.doesNotMatch(cleared.actors[0].profileText, /aliases：/);
  assert.equal(bridge.getPeopleSnapshot().people.items[0].profile.aliases, '');
  profile.manualFields = []; profile.aliasesComplete = true; profile.aliases = '已审称谓';
  peopleState.people[0].aliases = ['已审称谓'];
  const reviewed = await bridge.readContext({ entityIds: [PERSON] });
  assert.match(reviewed.actors[0].profileText, /aliases：已审称谓/);
  assert.equal(bridge.getPeopleSnapshot().people.items[0].profile.aliases, '已审称谓');
  profile.name = '裴新名'; peopleState.people[0].displayName = '裴新名';
  const renamed = await bridge.readContext({ entityIds: [PERSON] });
  assert.match(renamed.actors[0].profileText, /name：裴新名/);
  assert.equal(bridge.getPeopleSnapshot().people.items[0].displayName, '裴新名');
});


const partitionMemory = () => ({ chatId: QQJ_CHAT, memorySnapshotStatus: 'ready', memorySyncStatus: 'idle', headCheckpointId: 'head', cseReady: true,
  floors: [{ floorId: FLOOR1, assistantSeq: 1, summary: '人工健康摘要', summarySource: 'user', memory: { recordStatus: 'active' } }], cseSubjects: [] });
const partitionPeople = () => ({ chatId: QQJ_CHAT, status: 'ready', people: [{ entityId: PERSON, displayName: '人工名', aliases: [], profile: { notes: '', manualFields: ['notes'] } }] });
test('公开快照分区：getter投影与复制错误只影响自身，memory/CSE共读一次', async t => {
  for (const failure of ['people-get', 'people-project', 'people-copy', 'memory-copy', 'cse-project', 'cse-copy']) await t.test(failure, () => {
    let memoryReads = 0, peopleReads = 0;
    const memory = partitionMemory(), people = partitionPeople();
    if (failure === 'people-project') people.people = {};
    if (failure === 'people-copy') people.people[0].profile.source = () => 'bad copy';
    if (failure === 'memory-copy') memory.floors[0].summary = () => 'bad copy';
    if (failure === 'cse-project') memory.cseSubjects = {};
    if (failure === 'cse-copy') memory.cseSubjects = [{ subjectEntityId: PERSON, core: [{ text: () => 'bad copy' }], adaptive: [], situational: [] }];
    const bridge = createPublicMemoryBridge({ store: { readReachable: async () => source() }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) }, session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
      memoryRuntime: { getState: () => { memoryReads++; return memory; } },
      peopleRuntime: { getState: () => { peopleReads++; if (failure === 'people-get') throw new Error('unavailable'); return people; } } });
    const result = bridge.getSnapshot();
    assert.equal(result.status, 'ready');
    if (failure === 'memory-copy') assert.equal(result.memory.status, 'error');
    else assert.equal(result.memory.floors[0].summary, '人工健康摘要');
    assert.equal(result.people.status, failure.startsWith('people') ? 'error' : 'ready');
    assert.equal(result.cse.ready, !failure.startsWith('cse'));
    assert.equal(memoryReads, 1); assert.equal(peopleReads, 1);
  });
});

test('人物上下文分区：未知人物保核心摘要不猜回身份，CSE失败保人工资料与清空', async t => {
  for (const failure of ['people-get', 'people-project', 'people-copy', 'cse-get', 'cse-project', 'cse-copy']) await t.test(failure, async () => {
    const value = reachable(); value.floorMemories[0].summary = { effectiveSource: 'user', userText: '人工健康摘要' };
    const people = partitionPeople(); people.people[0].profile.manualFields = ['notes', 'personality']; people.people[0].profile.personality = '人工资料';
    if (failure === 'people-project') people.people[0].profile.manualFields = {};
    if (failure === 'people-copy') people.people[0].profile.personality = () => 'cannot clone';
    const bridge = createPublicMemoryBridge({ store: { readReachable: async () => source() }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) }, session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
      foundationRuntime: readyFoundation(value), peopleRuntime: { getState: () => { if (failure === 'people-get') throw new Error('people unavailable'); return people; } },
      memoryRuntime: { getCurrentSubjectStates: () => { if (failure === 'cse-get') throw new Error('CSE unavailable'); return { status: 'ready', subjects: failure === 'cse-project' ? {} : [{ subjectEntityId: PERSON, core: [{ text: failure === 'cse-copy' ? () => 'bad' : '健康CSE', visibility: 'private' }], adaptive: [], situational: [] }] }; } },
    });
    const result = await bridge.readContext({ entityIds: [PERSON] });
    assert.equal(result.status, 'ready'); assert.match(result.routerText, /人工健康摘要/); assert.equal(result.coverage.partial, true);
    if (failure.startsWith('people')) assert.equal(result.actors.length, 0);
    else { assert.match(result.actors[0].profileText, /人工资料/); assert.match(result.actors[0].profileText, /已明确清空/); assert.equal(result.actors[0].stateText, ''); }
  });
});

test('世界书返回仅按当前本地身份开关判断，A到B到A仍接受一次provider结果', async t => {
  for (const change of ['same', 'switch', 'disabled', 'return', 'identity-error']) await t.test(change, async () => {
    let current = identity(), enabled = true, release, calls = 0;
    const bridge = createPublicMemoryBridge({ store: { readReachable: async () => source() }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat', chat: [] }) }, session: { getState: () => ({ status: 'ready', identity: current }), identity: () => { if (!current) throw new Error('no identity'); return current; } },
      isEnabled: () => enabled, readWorldInfoProvider: async () => { calls++; return new Promise(resolve => { release = resolve; }); } });
    const task = bridge.readWorldInfo();
    if (['switch', 'return'].includes(change)) current = { ...identity(), hostChatId: 'B', chatId: 'B' };
    if (change === 'return') current = identity();
    if (change === 'disabled') enabled = false;
    if (change === 'identity-error') current = null;
    release([{ uid: 'A-book', content: 'A资料' }]);
    const result = await task; assert.equal(calls, 1);
    if (['same', 'return'].includes(change)) { assert.equal(result.status, 'ready'); assert.equal(result.worldbook[0].content, 'A资料'); }
    else { assert.notEqual(result.status, 'ready'); assert.deepEqual(result.worldbook, []); }
  });
});


test('人物上下文只消费选中DTO，未消费临时字段不扩大复制边界', async () => {
  const value = reachable(), people = partitionPeople();
  people.transient = () => '不读'; people.people[0].profile.source = () => '未消费';
  people.people[0].profile.notes = '健康人工备注'; people.people[0].profile.manualFields = ['notes'];
  const bridge = createPublicMemoryBridge({ session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
    store: { readReachable: async () => value }, hostAdapter: { snapshot: () => ({ chatId: 'host-chat' }) },
    foundationRuntime: readyFoundation(value), peopleRuntime: { getState: () => people },
    memoryRuntime: { getCurrentSubjectStates: () => ({ status: 'ready', unused: () => '不读', subjects: [
      { subjectEntityId: PERSON, unused: () => '不读', core: [], adaptive: [], situational: [{ text: '健康CSE', visibility: 'private', unused: () => '不读' }] },
    ] }) },
  });
  const result = await bridge.readContext({ entityIds: [PERSON] });
  assert.equal(result.status, 'ready'); assert.match(result.actors[0].profileText, /健康人工备注/); assert.match(result.actors[0].stateText, /健康CSE/);
});

test('人物初始未知只保核心摘要，loading已加载资料继续保人工备注和清空', async t => {
  for (const kind of ['idle', 'loading-empty', 'loading-loaded']) await t.test(kind, async () => {
    const value = reachable(), people = kind === 'loading-loaded' ? partitionPeople() : { chatId: QQJ_CHAT, people: [] };
    value.floorMemories[0].summary = { effectiveSource: 'user', userText: '健康人工摘要' };
    people.status = kind === 'idle' ? 'idle' : 'loading';
    if (kind === 'loading-loaded') {
      people.people[0].profile.notes = '人工备注';
      people.people[0].profile.personality = '';
      people.people[0].profile.manualFields = ['notes', 'personality'];
    }
    let reads = 0;
    const bridge = createPublicMemoryBridge({ session: { getState: () => ({ status: 'ready', identity: identity() }), identity },
      foundationRuntime: readyFoundation(value), store: { readReachable: async () => assert.fail('不增加后端读取') },
      hostAdapter: { snapshot: () => ({ chatId: 'host-chat' }) }, peopleRuntime: { getState: () => { reads++; return people; } } });
    const result = await bridge.readContext({ entityIds: [PERSON] });
    assert.equal(result.status, 'ready'); assert.match(result.routerText, /健康人工摘要/); assert.equal(reads, 1);
    if (kind !== 'loading-loaded') { assert.equal(result.actors.length, 0); assert.equal(result.coverage.partial, true); }
    else { assert.equal(result.actors.length, 1); assert.match(result.actors[0].profileText, /人工备注/); assert.match(result.actors[0].profileText, /personality（人工决定）：已明确清空/); }
  });
});
