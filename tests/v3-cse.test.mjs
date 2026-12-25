import test from 'node:test';
import { reviewedCsePacket } from './helpers/reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { EXTRACTOR_SYSTEM_PROMPT } from '../src/v3/extractor.js';
import {
  CSE_CALIBRATION_VERSION, CSE_COMPILER_VERSION, CSE_PROMPT_VERSION, CSE_SYSTEM_PROMPT, buildCseSystemPrompt, captureCseBaseline, compileCseResponse, createCseEnvelope, createManualCseCorrection, deriveCseTimeline, preserveManualCseDelta, replayCurrentState, runCseRequest, serializeCseRequest, selectTrackedSubjects,
} from '../src/v3/cse-engine.js';
import { stateFingerprint, validateStateDeltaRecord } from '../src/v3/cse-schema.js';
import { scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { estimateRecallTokens } from '../src/v3/recall-selector.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { createTaskRouter } from '../src/api-routing.js';
import { projectCseStateIdentityReferences } from '../src/v3/entity-identity.js';
import { buildEntityIdentityDirectory, compatibleIdentityDirectories, deriveUserIdentityProjection, entitiesThroughFloorIds, resolveIdentityEntityId, reuseIdentityProjection } from '../src/v3/entity-identity.js';
import { createCseRuntime, selectRelationHistory, selectUserAdaptiveHistory } from '../src/v3/cse-runtime.js';
import { createMigrationDescriptor } from '../src/v3/migration-prefix.js';
import { createPeopleWorkspaceRuntime, createPeopleWorkspaceStore } from '../src/v3/people-workspace.js';
import { createPublicMemoryBridge } from '../src/v3/public-memory-bridge.js';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GEN = '22222222-2222-4222-8222-222222222222';
const FLOOR1 = '11111111-1111-4111-8111-111111111111';
const FLOOR2 = '22222222-1111-4111-8111-111111111111';
const MEMORY1 = '33333333-1111-4111-8111-111111111111';
const MEMORY2 = '44444444-1111-4111-8111-111111111111';
const USER = '55555555-1111-4111-8111-111111111111';
const A = '66666666-1111-4111-8111-111111111111';
const B = '77777777-1111-4111-8111-111111111111';
const NOW = '2026-09-03T00:00:00.000Z';

test('用户历史按有资格候选的稀疏中段选择，并归一合并后的用户信号', () => {
  const floors = Array.from({ length: 7 }, (_, index) => ({ id: `floor-${index}`, assistantSeq: index + 1,
    content: { canonicalContent: `完整楼${index}` } }));
  const floorMemories = [0, 3, 4, 6].map(index => ({ id: `memory-${index}`, floorId: `floor-${index}`, recordStatus: 'active',
    sourceFloorIds: [`floor-${index}`], sourceCanonicalContent: `完整楼${index}`, actions: [{ actorEntityId: 'user-old' }] }));
  assert.deepEqual(selectUserAdaptiveHistory({ floors, floorMemories, targetIndex: 7, userEntityId: 'user-current',
    identityProjection: { identityRedirectsByEntityId: { 'user-old': 'user-current' } } }).map(item => item.floorId),
  ['floor-0', 'floor-3', 'floor-6'], '中段以符合条件的候选序号计算，不被原 floors 空洞偏移');
});
const assistant = mes => ({ is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0 });
const user = mes => ({ is_user: true, is_system: false, mes });
const legacyScanner = async (chat, options) => {
  const candidates = await scanAssistantCandidates(chat, options);
  return Object.freeze(candidates.map((candidate, index) => index < candidates.length - 1 || candidate.stabilityProof
    ? Object.freeze({ ...candidate, stabilityProof: Object.freeze({ kind: 'nextUser', messageIndex: candidate.hostLocator.messageIndex + 1, fingerprint: `sha256:${createHash('sha256').update(`legacy-cse-test-${index}`).digest('hex')}` }) })
    : candidate));
};
const uuidFactory = () => { let value = 100; return () => `${(++value).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`; };
const compactResponse = (content, status = 200) => status >= 400
  ? { ok: false, status, text: async () => '' }
  : { ok: true, status, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] }) };
const analysisRouter = fetchImpl => {
  const route = { kind: 'independent', source: 'test', sourceLabel: '测试 API', config: { url: 'https://api.example.test/v1', key: 'TEST_KEY', model: 'test-model', excludeParams: [], timeoutSec: 5, stream: false } };
  return createTaskRouter({ resolver: { resolve: () => route, resolveUtility: () => route }, compactClient: createCompactApiClient({ fetchImpl, retryWait: async () => {} }) });
};

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(message);
}

function backendHarness({ conflictRootPut = null, beforeGet = null, beforePut = null } = {}) {
  const records = new Map();
  const getCalls = [];
  let rootPuts = 0;
  const envelope = (data, revision) => ({ schemaVersion: 1, revision, generationId: '99999999-1111-4111-8111-111111111111', createdAt: NOW, updatedAt: NOW, data: structuredClone(data) });
  const failure = status => Object.assign(new Error(`HTTP ${status}`), { status });
  return { records, getCalls, getRootPuts: () => rootPuts, client: {
    async get(collection, key) { getCalls.push(key); await beforeGet?.({ collection, key }); const found = records.get(`${collection}/${key}`); if (!found) throw failure(404); return envelope(found.data, found.revision); },
    async put(collection, key, data, expectedRevision) { const mapKey = `${collection}/${key}`, previous = records.get(mapKey); await beforePut?.({ collection, key, data, expectedRevision }); if (key === 'v3-root') { rootPuts += 1; if (rootPuts === conflictRootPut) throw failure(409); } if ((previous?.revision ?? 0) !== expectedRevision) throw failure(409); const revision = (previous?.revision ?? 0) + 1; records.set(mapKey, { revision, data: structuredClone(data) }); return envelope(data, revision); },
  } };
}

function runtimeHarness({ cse, extractor, host = 'official', backendOptions, sharedBackend = null, clock = () => new Date(NOW), chat = null, chatWorldInfo = null, npcWorldInfoContent = '启用作者设定', filterWorldInfoSources = sources => sources, failureStorage = undefined, personaIdentifierProvider = null, testPersonaIdentifierOverride = null, identityProjectionProvider = null } = {}) {
  const handlers = new Map(), calls = [], backend = sharedBackend ?? backendHarness(backendOptions);
  let enabled = true;
  const books = new Map([['当前书', { entries: { 1: { uid: 1, constant: true, content: `<content>${npcWorldInfoContent}</content>` }, 2: { uid: 2, constant: true, content: '禁用支线', disable: true } } }], ['聊天书', { entries: { 4: { uid: 4, constant: true, content: '聊天书作者设定' } } }], ['未链接书', { entries: { 3: { uid: 3, constant: true, content: '不得进入基线' } } }]]);
  const context = {
    name1: '林岚', name2: '裴晚生', personaId: 'persona-linlan', characterId: 0, groupId: null, chatId: 'host-chat',
    characters: [{ avatar: 'character.png', name: '裴晚生', data: { description: '角色描述', personality: '冷静克制', scenario: '雨夜', extensions: { world: '当前书' } } }],
    userAvatar: 'persona.png', powerUserSettings: { persona_description: '调查员林岚' },
    chatMetadata: { qianqianjie: { schemaVersion: 1, chatId: CHAT }, ...(chatWorldInfo ? { world_info: chatWorldInfo } : {}) }, chat: chat ?? [user('继续'), assistant('裴晚生提醒你带伞。'), assistant('用于确认上一楼稳定。')],
    async loadWorldInfoBatch(names) { return new Map(names.filter(name => books.has(name)).map(name => [name, books.get(name)])); },
    getWorldInfoNames() { return [...books.keys()]; }, async simulateWorldInfoActivation() { return { activatedEntries: [{ world: '当前书', uid: 1 }] }; },
    eventTypes: Object.fromEntries(['CHAT_CHANGED', 'MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MORE_MESSAGES_LOADED'].map(name => [name, name])),
    eventSource: { on(name, listener) { handlers.set(name, [...(handlers.get(name) ?? []), listener]); } },
  };
  const globalRef = host === 'luker' ? { Luker: { getContext: () => context } } : { SillyTavern: { getContext: () => context } };
  const baseHostAdapter = createHostAdapter({ globalRef, personaIdentifierProvider });
  const hostAdapter = testPersonaIdentifierOverride ? Object.freeze({
    ...baseHostAdapter,
    snapshot: () => {
      const snapshot = baseHostAdapter.snapshot();
      return Object.freeze({ ...snapshot, userIdentity: Object.freeze({ ...snapshot.userIdentity, personaIdentifier: testPersonaIdentifierOverride() }) });
    },
    getUserIdentity: () => Object.freeze({ ...baseHostAdapter.getUserIdentity(), personaIdentifier: testPersonaIdentifierOverride() }),
  }) : baseHostAdapter;
  const baseStore = createFoundationStore({ client: backend.client, contextProvider: () => ({ hostChatId: context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }), isEnabled: () => enabled });
  const readModes = [];
  const commitResults = [];
  const store = {
    ...baseStore,
    readReachable(options) { readModes.push(options?.mode ?? 'full'); return baseStore.readReachable(options); },
    async commitRoot(...args) { const result = await baseStore.commitRoot(...args); commitResults.push(result); return result; },
  };
  const foundationContext = () => personaIdentifierProvider ? { ...context, userAvatar: personaIdentifierProvider() } : context;
  const foundationRuntime = createFoundationRuntime({ hostAdapter, store, contextProvider: foundationContext, isEnabled: () => enabled, scanCandidates: legacyScanner, now: clock, newUuid: uuidFactory(), logger: { warn() {} } });
  const generateUtilityTask = async options => {
    calls.push({ ...options, testRoute: 'utility' });
    assert.equal(options.systemPrompt, EXTRACTOR_SYSTEM_PROMPT, 'Extractor 必须只走摘要路由');
    return extractor ? extractor(options, calls) : { jsonData: { summary: '裴晚生提醒用户带伞。', people: [{ name: '你', role: 'user' }, { name: '裴晚生' }], commitments: [{ speaker: '裴晚生', targets: ['你'], content: '提醒带伞' }] }, taskMetadata: { source: 'test-utility', sourceLabel: '测试摘要 API', model: 'summary-mock' } };
  };
  const generateAnalysisTask = async options => {
    calls.push({ ...options, testRoute: 'analysis' });
    assert.equal(options.systemPrompt, CSE_SYSTEM_PROMPT, 'CSE 必须只走分析路由');
    return cse ? cse(options, calls) : { jsonData: { subjects: [{ subject: '主角', situational: [{ text: '记得带伞', visibility: 'private', reason: '收到提醒' }] }] }, taskMetadata: { source: 'test-analysis', sourceLabel: '测试分析 API', model: 'analysis-mock' } };
  };
  const runtime = createV3MemoryRuntime({ foundationRuntime, store, hostAdapter, generateAnalysisTask, generateUtilityTask, identityProjectionProvider, isEnabled: () => enabled, filterWorldInfoSources, sanitizerOptions: () => ({ keepTags: 'content' }), failureStorage, now: clock, newUuid: uuidFactory(), logger: { warn() {} } });
  runtime.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });
  return { runtime, foundationRuntime, store, baseStore, backend, context, hostAdapter, calls, commitResults, readModes, emit(name, ...args) { for (const listener of handlers.get(name) ?? []) listener(...args); }, setEnabled(value) { enabled = value; } };
}

const entities = [
  { id: USER, entityType: 'person', displayName: '林岚', aliases: [{ name: '你' }], specialRole: 'user' },
  { id: A, entityType: 'person', displayName: '甲', aliases: [{ name: 'A' }], specialRole: 'none' },
  { id: B, entityType: 'person', displayName: '乙', aliases: [{ name: 'B' }], specialRole: 'none' },
];
const baseline = { id: '88888888-1111-4111-8111-111111111111', userPersona: { entityId: USER, name: '林岚', description: '用户设定' }, characterCard: { entityId: A, name: '甲', description: '', personality: '', scenario: '' }, worldInfoSources: [{ sourceName: '世界', content: '作者事实', activated: true }] };
const memory = id => ({ id, summary: { effectiveSource: 'ai', aiText: '摘要' }, chronology: [], locations: [], participants: [], actions: [], observations: [], informationTransfers: [], privateCognition: [], commitments: [], cseSignals: [] });
const floor = (id, content) => ({ id, chatId: CHAT, narrativeGeneration: GEN, content: { canonicalContent: content } });

test('可选量化：复合情绪与数字单独更新保存重放，不编造文字变化；坏数字不补请求', async () => {
  const make = currentState => createCseEnvelope({ floor: floor(FLOOR1, '甲说喜欢相处，也反感冒险。'), floorMemory: memory(MEMORY1), baseline,
    currentState, trackedSubjects: [entities[1]], entities });
  const response = (emotions, expression) => ({ subjects: [{ subject: '甲', situational: [{ text: '喜欢与乙相处，仍反感乙冒险。', toward: '乙', visibility: 'expressed', reason: '本楼明确表达', quantification: { emotions, expression } }] }] });
  let calls = 0;
  const first = await runCseRequest({ generateAnalysisTask: async options => { calls++; return { jsonData: response({ 亲近: 65, 反感: 45 }, 0) }; },
    envelope: make(null), previousCurrentState: null, now: NOW, deltaId: '99999999-1111-4111-8111-111111111111' });
  const original = first.delta.subjectSnapshots[0].situational[0];
  assert.deepEqual(original.quantification, { emotions: { 亲近: 65, 反感: 45 }, expression: 0 });
  const previous = { id: '99999998-1111-4111-8111-111111111111', subjects: first.delta.subjectSnapshots };
  const envelope = make(previous);
  assert.deepEqual(envelope.request.payload.previousState[0].ownState.situational[0].quantification, original.quantification);
  const second = await compileCseResponse({ response: response({ 亲近: 70, 反感: 40 }, 20), envelope, previousCurrentState: previous, now: NOW, deltaId: '99999997-1111-4111-8111-111111111111' });
  const next = second.delta.subjectSnapshots[0].situational[0];
  assert.deepEqual(next.quantification, { emotions: { 亲近: 70, 反感: 40 }, expression: 20 });
  assert.equal(next.id, original.id); assert.deepEqual(second.delta.subjectSnapshots[0].changeSummary, []);
  assert.equal(second.delta.fixedChanges[0].items.length, 1); assert.equal(second.delta.noMaterialChange, false);
  const secondState = { id: '99999987-1111-4111-8111-111111111111', subjects: second.delta.subjectSnapshots };
  const third = await compileCseResponse({ response: response({ 亲近: 70, 反感: 40 }, 55), envelope: make(secondState), previousCurrentState: secondState,
    now: NOW, deltaId: '99999986-1111-4111-8111-111111111111' });
  const expressionOnly = third.delta.subjectSnapshots[0].situational[0];
  assert.equal(expressionOnly.quantification.expression, 55); assert.equal(expressionOnly.id, original.id);
  assert.equal(expressionOnly.towardEntityId, B); assert.equal(expressionOnly.visibility, 'expressed');
  assert.deepEqual(third.delta.subjectSnapshots[0].changeSummary, []); assert.equal(third.delta.fixedChanges[0].items.length, 1);
  assert.equal(third.delta.noMaterialChange, false);
  assert.deepEqual(make({ id: secondState.id, subjects: third.delta.subjectSnapshots }).request.payload.previousState[0].ownState.situational[0].quantification, expressionOnly.quantification);
  const replay = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id,
    floors: [floor(FLOOR1, '甲说喜欢相处，也反感冒险。')], floorMemories: [memory(MEMORY1)], stateDeltas: [third.delta], now: NOW });
  assert.deepEqual(replay.subjects[0].situational[0].quantification, expressionOnly.quantification);
  const bad = await runCseRequest({ generateAnalysisTask: async options => { calls++; return { jsonData: response({ 亲近: '60', 反感: 101 }) }; },
    envelope: make(null), previousCurrentState: null, now: NOW, deltaId: '99999996-1111-4111-8111-111111111111' });
  assert.equal(bad.delta.subjectSnapshots[0].situational[0].text, original.text);
  assert.equal(bad.delta.subjectSnapshots[0].situational[0].quantification, undefined);
  assert.deepEqual(bad.isolated, []); assert.equal(calls, 2);
});

test('可选量化：Adaptive refine沿原review目标平滑，keep不累计，未知keep可初始化，重复楼从同一前态算', async () => {
  const item = { id: '99999995-1111-4111-8111-111111111111', text: '向乙求助仍坚持自己决定', visibility: 'expressed', reason: '旧依据', origin: 'floor', towardEntityId: B,
    sourceFloorId: FLOOR1, sourceDeltaId: '99999994-1111-4111-8111-111111111111', quantification: { strength: 30 } };
  const previous = { id: '99999993-1111-4111-8111-111111111111', subjects: [{ subjectEntityId: A, core: [], adaptive: [item], situational: [] }] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '甲说我愿意向乙求助，但最后仍自己决定。'), floorMemory: memory(MEMORY2), baseline,
    currentState: previous, trackedSubjects: [entities[1]], entities });
  const compile = (action, current = previous) => compileCseResponse({ response: { subjects: [{ subject: '甲', review: { adaptive: [{ previousText: item.text, action, text: item.text, toward: '乙',
    evidence: [{ source: 'canonicalContent', quote: '我愿意向乙求助，但最后仍自己决定' }], quantification: { strength: 80 } }] } }] },
    envelope, previousCurrentState: current, now: NOW, deltaId: '99999992-1111-4111-8111-111111111111' });
  assert.equal((await compile('refine')).delta.subjectSnapshots[0].adaptive[0].quantification.strength, 35);
  assert.equal((await compile('refine')).delta.subjectSnapshots[0].adaptive[0].quantification.strength, 35);
  assert.equal((await compile('keep')).delta.subjectSnapshots[0].adaptive[0].quantification.strength, 30);
  const unknown = structuredClone(previous); delete unknown.subjects[0].adaptive[0].quantification;
  assert.equal((await compile('keep', unknown)).delta.subjectSnapshots[0].adaptive[0].quantification.strength, 80);
});

test('可选量化：人工改单项撤该项数字，未改项保持，清空不复活；包装仅数字不同不构成文字歧义', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲表达担忧，同时愿意接近乙。'), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: [entities[1]], entities });
  const packet = { subjects: [{ subject: '甲', situational: [
    { text: '仍有担忧', reason: '明确表达', visibility: 'expressed', quantification: { emotions: { 担忧: 40 } } },
    { text: '愿意接近乙', toward: '乙', reason: '明确表达', visibility: 'expressed', quantification: { emotions: { 亲近: 60 }, expression: 70 } },
  ] }] };
  const another = structuredClone(packet); another.subjects[0].situational[0].quantification.emotions.担忧 = 50;
  const result = await compileCseResponse({ response: '```json\n' + JSON.stringify(packet) + '\n```\n```json\n' + JSON.stringify(another) + '\n```', envelope, previousCurrentState: null, now: NOW, deltaId: '99999991-1111-4111-8111-111111111111' });
  assert.equal(result.delta.subjectSnapshots[0].situational[0].quantification, undefined, '同文包装数字冲突只省该项数字');
  assert.deepEqual(result.delta.subjectSnapshots[0].situational[1].quantification, { emotions: { 亲近: 60 }, expression: 70 }, '不冲突条目保合法数字');
  const subject = result.delta.subjectSnapshots[0], currentState = { subjects: [subject] };
  const edits = subject.situational.map((item, index) => ({ itemId: item.id, text: index ? item.text : '已安心', visibility: item.visibility, towardEntityId: item.towardEntityId }));
  const correction = await createManualCseCorrection({ anchorDelta: result.delta, currentState, subjectEntityId: A,
    edits: { situational: edits }, allowedTowardEntityIds: [B], deltaId: '99999990-1111-4111-8111-111111111111', now: NOW });
  assert.equal(correction.delta.subjectSnapshots[0].situational[0].quantification, undefined);
  assert.deepEqual(correction.delta.subjectSnapshots[0].situational[1].quantification, { emotions: { 亲近: 60 }, expression: 70 });
  for (const patch of [{ text: '保持礼貌距离' }, { visibility: 'private' }, { towardEntityId: null }]) {
    const changedEdits = edits.map((item, index) => index ? { ...item, ...patch } : item);
    const changed = await createManualCseCorrection({ anchorDelta: result.delta, currentState, subjectEntityId: A,
      edits: { situational: changedEdits }, allowedTowardEntityIds: [B], deltaId: '99999985-1111-4111-8111-111111111111', now: NOW });
    assert.equal(changed.delta.subjectSnapshots[0].situational[1].quantification, undefined, JSON.stringify(patch));
  }
  const lateAutomatic = await compileCseResponse({ response: packet, envelope, previousCurrentState: currentState, now: NOW, deltaId: '99999984-1111-4111-8111-111111111111' });
  const preserved = await preserveManualCseDelta(lateAutomatic.delta, correction.delta);
  assert.ok(preserved.subjectSnapshots[0].situational.some(item => item.text === '已安心' && !item.quantification));
  assert.equal(preserved.subjectSnapshots[0].situational.some(item => item.text === '仍有担忧'), false, '迟到自动数字不能盖回人工文字');
  const clear = await createManualCseCorrection({ anchorDelta: correction.delta, currentState: { subjects: correction.delta.subjectSnapshots }, subjectEntityId: A,
    edits: { situational: [] }, deltaId: '99999989-1111-4111-8111-111111111111', now: NOW });
  assert.deepEqual(clear.delta.subjectSnapshots[0].situational, []);
});

test('可选量化：旧式Adaptive整表仅保文字，未变manual的keep及同文回抄不附自动数字', async () => {
  const item = { id: '99999988-1111-4111-8111-111111111111', text: '仍自己决定', visibility: 'private', reason: '人工校准', origin: 'manual', towardEntityId: null,
    sourceFloorId: FLOOR1, sourceDeltaId: '99999987-1111-4111-8111-111111111111' };
  const previous = { subjects: [{ subjectEntityId: A, core: [], adaptive: [item], situational: [{ ...item, text: '愿意亲近但有顾虑' }] }] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '甲再次说仍自己决定，也有顾虑。'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[1]], entities });
  const keep = await compileCseResponse({ response: { subjects: [{ subject: '甲', review: { adaptive: [{ previousText: item.text, action: 'keep', quantification: { strength: 90 } }] },
    situational: [{ text: '愿意亲近但有顾虑', visibility: 'private', quantification: { emotions: { 亲近: 90 } } }] }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '99999986-1111-4111-8111-111111111111' });
  assert.deepEqual(keep.delta.subjectSnapshots[0].adaptive[0], item);
  assert.deepEqual(keep.delta.subjectSnapshots[0].situational[0], previous.subjects[0].situational[0]);
  const legacy = await compileCseResponse({ response: { subjects: [{ subject: '甲', adaptive: [{ text: '仍自己决定', quantification: { strength: 90 } }] }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '99999985-1111-4111-8111-111111111111' });
  assert.equal(legacy.delta.subjectSnapshots[0].adaptive[0].text, '仍自己决定'); assert.equal(legacy.delta.subjectSnapshots[0].adaptive[0].quantification, undefined);
  const duplicated = structuredClone(previous); duplicated.subjects[0].adaptive = [10, 70].map((strength, index) => ({ ...item, id: index ? '99999983-1111-4111-8111-111111111111' : item.id, origin: 'floor', quantification: { strength } }));
  const ambiguous = await compileCseResponse({ response: { subjects: [{ subject: '甲', adaptive: [{ text: item.text, visibility: item.visibility }] }] },
    envelope, previousCurrentState: duplicated, now: NOW, deltaId: '99999982-1111-4111-8111-111111111111' });
  assert.equal(ambiguous.delta.subjectSnapshots[0].adaptive[0].quantification, undefined, '同文重复旧项不猜首项分数');
});

test('可选量化：真实逐楼保存和同楼重算均从楼前强度计算，人工修订与冷读保结果且不补调用', async () => {
  const starts = [];
  const h = runtimeHarness({ chat: [user('开始'), assistant('裴晚生说愿求助仍自己决定。'), user('继续'), assistant('后来裴晚生又说愿求助仍自己决定。'), user('确认')], cse: options => {
    const payload = JSON.parse(options.taskMessages[0].content).payload, later = payload.canonicalContent.startsWith('后来');
    const old = payload.previousState.find(item => item.subject === '裴晚生')?.ownState.adaptive?.[0];
    if (later) starts.push(old?.quantification?.strength);
    const item = { text: '愿求助仍自己决定', visibility: 'expressed', evidence: [{ source: 'canonicalContent', quote: payload.canonicalContent }], quantification: { strength: later ? 80 : 30 } };
    return { jsonData: { userCoreExtraction: { status: 'insufficient' }, subjects: [{ subject: '裴晚生',
      ...(later ? { review: { adaptive: [{ ...item, previousText: item.text, action: 'refine' }] } } : { additions: { adaptive: [item] } }),
      situational: [{ text: '平安后安心仍不满冒险', visibility: 'expressed', reason: '本楼表达', quantification: { emotions: { 满足: 60, 不满: 30 } } }],
    }] } };
  } });
  await h.runtime.start(); await h.runtime.extractNext(); let state = await h.runtime.extractNext();
  const target = state.floors[1].floorId; state = await h.runtime.retryStateAnalysis(target);
  const subject = state.cseSubjects.find(item => item.displayName === '裴晚生'); assert.equal(subject.adaptive[0].quantification.strength, 35);
  assert.deepEqual(starts, [30, 30]); assert.equal(h.calls.filter(call => call.testRoute === 'analysis').length, 3);
  state = await h.runtime.correctSubjectState(subject.subjectEntityId, { expectedCurrentStateId: state.currentStateId, expectedCurrentStateFingerprint: state.currentStateFingerprint,
    core: subject.core.map(item => ({ itemId: item.id, ...item })), adaptive: subject.adaptive.map(item => ({ itemId: item.id, ...item })),
    situational: subject.situational.map(item => ({ itemId: item.id, ...item, text: '人工确认已经释然' })),
  });
  const corrected = state.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId);
  assert.equal(corrected.situational[0].quantification, undefined); assert.equal(corrected.adaptive[0].quantification.strength, 35);
  const cold = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat }); const reopened = await cold.runtime.start();
  const saved = reopened.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId);
  assert.equal(saved.adaptive[0].quantification.strength, 35); assert.equal(saved.situational[0].quantification, undefined); assert.equal(cold.calls.length, 0);
});

test('单方明晚邀约在同次CSE材料中保提出者和made，提示不代替接受方答应',()=>{
  const target=memory(MEMORY1);target.commitments=[{speakerEntityId:A,targetEntityIds:[USER],kind:'plan',content:'明晚一起做饭',status:'made'}];
  const envelope=createCseEnvelope({floor:floor(FLOOR1,'甲说明晚一起做饭，林岚还没有回应。'),floorMemory:target,baseline,currentState:null,trackedSubjects:entities.slice(0,2),entities});
  assert.deepEqual(envelope.request.payload.floorMemory.commitments,[{speaker:'甲',targets:['林岚'],kind:'plan',content:'明晚一起做饭',status:'made'}]);
  assert.match(CSE_SYSTEM_PROMPT,/单方邀请.*接受方.*实际回应/u);
  assert.match(CSE_SYSTEM_PROMPT,/made.*accepted/u);
});

test('正常结束别名：CSE共用解析在end_turn后保留台词原文且仅请求一次', async () => {
  const quote = '他说"忍一忍"';
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, quote + '，继续观察。'), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: [entities[0]], entities });
  for (const [text, fenced] of [['他默念"忍一忍",继续观察。', true], ['这根棒长6"。', false]]) {
    const packet = JSON.stringify({ subjects: [{ subject: '林岚', situational: [{ text, reason: '本人明确的合成想法', visibility: 'private' }],
      additions: { adaptive: [{ text: '会用短句鼓励自己', evidence: [{ source: 'canonicalContent', quote }] }] } }] });
    const raw = packet.replace(JSON.stringify(text), '"' + text + '"').replace(JSON.stringify(quote), '"' + quote + '"');
    const response = fenced ? '```json\n' + raw + '\n```' : raw;
    let calls = 0;
    const result = await runCseRequest({ generateAnalysisTask: async options => { calls++; return { textData: response, taskMetadata: { finishReason: 'end_turn' } }; },
      envelope, previousCurrentState: null, now: NOW, deltaId: '99999999-1111-4111-8111-111111111111' });
    assert.equal(result.delta.subjectSnapshots[0].situational[0].text, text);
    assert.equal(validateStateDeltaRecord(result.delta).subjectSnapshots[0].situational[0].text, text);
    assert.equal(result.delta.source.calibrationAudit[0].evidence[0].quote, quote);
    assert.equal(calls, 1); assert.equal(result.attempts, 1);
  }
});

test('同楼CSE提交复用既有floorOrder索引且冷读新checkpoint可达', async () => {
  const indexPuts = [], h = runtimeHarness({ backendOptions: { beforePut: ({ key, data }) => {
    if (data?.recordType === 'index') indexPuts.push(key);
  } } });
  await h.foundationRuntime.start();
  let state = await h.runtime.start();
  state = await h.runtime.extractNext();
  const before = await h.store.readReachable({ mode: 'runtime' });
  const beforeRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const beforeCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${beforeRoot.headCheckpointId}`).data;
  const oldIndexKeys = [...beforeCheckpoint.producedRefs.indexes];
  indexPuts.length = 0; h.backend.getCalls.length = 0;
  const result = await h.runtime.retryStateAnalysis(before.floors.at(-1).id);
  assert.equal(result.lastCseError, null);
  const afterRoot = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const afterCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${afterRoot.headCheckpointId}`).data;
  assert.notEqual(afterCheckpoint.id, beforeCheckpoint.id);
  assert.deepEqual(afterCheckpoint.producedRefs.indexes, oldIndexKeys);
  assert.deepEqual(indexPuts, [], '复用索引不应再次 PUT 或触发 PUT 冲突读');
  const coldStore = createFoundationStore({ client: h.backend.client, contextProvider: () => ({ hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' }) });
  const cold = await coldStore.readReachable({ mode: 'runtime' });
  assert.equal(cold.status, 'ready');
  assert.deepEqual(cold.indexes.map(index => h.store.recordKey(index)), oldIndexKeys);
  const beforeByKey = new Map(before.indexes.map(index => [h.store.recordKey(index), index]));
  for (const index of cold.indexes) {
    const key = h.store.recordKey(index);
    assert.equal(index.sourceCheckpointId, beforeByKey.get(key)?.sourceCheckpointId, '复用索引应保留原 sourceCheckpointId');
    assert.notEqual(index.sourceCheckpointId, afterCheckpoint.id, '复用索引不能伪装成新 checkpoint 产物');
  }
  assert.ok(cold.stateDeltas.length >= before.stateDeltas.length, '新CSE delta应保留在冷读图中');
});

test('用户权威：正常补提较早楼复用较晚楼已有user，原生与Luker请求和提交一致', async () => {
  for (const host of ['official', 'luker']) {
    const h = runtimeHarness({ host, chat: [user('继续'), assistant('较早楼的合成观察。'), assistant('较晚楼的合成观察。'), assistant('确认前楼稳定。')] });
    await h.foundationRuntime.start();
    let state = await h.runtime.start();
    const early = state.floors[0].floorId, later = state.floors[1].floorId;
    await h.runtime.extractFloor(later);
    const before = await h.store.readReachable({ mode: 'runtime' });
    const originalUser = before.entities.find(entity => entity.id === before.baseline.userPersona.entityId);
    assert.equal(originalUser.firstSeenFloorId, later);
    await h.runtime.extractFloor(early, { analyzeState: false });
    let after = await h.store.readReachable({ mode: 'runtime' });
    assert.equal(after.entities.filter(entity => entity.specialRole === 'user').length, 1, '补提更早楼不能另建user');
    assert.ok(after.floorMemories.find(item => item.floorId === early).participants.some(item => item.entityId === originalUser.id));
    state = await h.runtime.retryStateAnalysis(early);
    assert.equal(state.cseFloors.find(item => item.floorId === early).status, 'ready');
    after = await h.store.readReachable({ mode: 'runtime' });
    assert.ok(after.stateDeltas.find(item => item.floorId === early).subjectSnapshots.some(item => item.subjectEntityId === originalUser.id));
    assert.equal(h.calls.filter(call => call.systemPrompt === EXTRACTOR_SYSTEM_PROMPT).length, 2);
    assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, 2);
  }
});

test('首次基线确认后跨楼复用，失败保留待办，换根只重读一次', async t => {
  for (const race of [false, true]) await t.test(race ? '另一任务先提交基线' : '本次提交基线', async () => {
    const h = runtimeHarness({ chat: [assistant('第一楼。'), user('继续'), assistant('第二楼。'), user('确认')] });
    await h.foundationRuntime.start();
    await h.runtime.start();
    for (const floor of h.runtime.getState().floors) await h.runtime.extractFloor(floor.floorId, { analyzeState: false });
    const graph = await h.store.readReachable({ mode: 'runtime' });
    const [first, second] = graph.floors;
    assert.equal(graph.baseline, null);
    let succeed = false, calls = 0, rootReads = 0;
    const store = { ...h.store,
      readRoot() { rootReads++; return h.store.readRoot(); },
      async commitRoot(...args) {
        const saved = await h.store.commitRoot(...args);
        return race && !succeed ? { status: 'conflict' } : saved;
      },
    };
    const runtime = createCseRuntime({ store, hostAdapter: h.hostAdapter,
      generateAnalysisTask: async options => {
        calls++;
        if (!succeed) throw Object.assign(new Error('分析失败'), { code: 'TEST_CSE_FAILURE' });
        return { jsonData: reviewedCsePacket(options) };
      }, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await runtime.load(graph);
    h.readModes.length = 0;
    await runtime.analyzeFloor(first.id);
    const afterFirst = h.readModes.length;
    await runtime.analyzeFloor(second.id);
    assert.equal(h.readModes.length, afterFirst, '第二楼不重读已确认的基线图');
    assert.equal(afterFirst, race ? 1 : 0);
    assert.ok(rootReads >= 3, '两楼准备与首次提交前都核验当前根');
    const { baselineId, lastCseError, cseReady, cseFloors } = runtime.getState();
    const saved = await h.baseStore.readReachable();
    assert.equal(baselineId, saved.baseline.id);
    assert.equal(lastCseError.floorId, second.id);
    assert.equal(cseReady, false);
    assert.ok(cseFloors.every(floor => !floor.deltaId));
    assert.equal(saved.stateDeltas.length, 0);
    assert.equal((await h.baseStore.commitRoot(saved.root, saved.rootRevision)).status, 'saved');
    await runtime.analyzeFloor(first.id);
    const attempts = calls;
    succeed = true;
    await runtime.analyzeFloor(second.id);
    assert.equal(calls, attempts + 1);
    assert.equal(h.readModes.length, afterFirst + 1, '外部版本变化后重读一次，失败也保留已核验图');
    assert.equal(runtime.getState().lastCseError, null);
    assert.deepEqual((await h.baseStore.readReachable()).stateDeltas.map(delta => delta.floorId), [second.id]);
  });
});

test('竞争任务已完成基线与本楼增量时沿用结果，明确重算仍可执行', async () => {
  const h = runtimeHarness();
  await h.foundationRuntime.start();
  const { floorId } = (await h.runtime.start()).floors[0];
  await h.runtime.extractFloor(floorId, { analyzeState: false });
  const graph = await h.store.readReachable({ mode: 'runtime' });
  let dispatches = 0, competing = true;
  const runtime = createCseRuntime({ store: h.store, hostAdapter: h.hostAdapter,
    commitGate: async task => {
      if (competing) { competing = false; await h.runtime.retryStateAnalysis(floorId); }
      return task();
    },
    generateAnalysisTask: async options => { dispatches++; return { jsonData: reviewedCsePacket(options) }; },
    now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await runtime.load(graph);
  const completed = await runtime.analyzeFloor(floorId);
  assert.equal(dispatches, 0);
  assert.ok(completed.cseFloors[0].deltaId);
  assert.equal(completed.activeCse, null);
  assert.equal(completed.lastCseError, null);
  const replaced = await runtime.analyzeFloor(floorId, { replaceExisting: true });
  assert.equal(dispatches, 1);
  assert.notEqual(replaced.cseFloors[0].deltaId, completed.cseFloors[0].deltaId);
});

test('人物状态分析只要求人物身份工作区，地点故障不进入依赖', async () => {
  const h = runtimeHarness(); await h.runtime.start(); await h.runtime.extractNext();
  const graph = await h.store.readReachable({mode:'runtime'}); let requests = 0, reads = 0;
  const runtime = createCseRuntime({store:h.store,hostAdapter:h.hostAdapter,
    identityProjectionProvider: async (_identity, options) => {
      reads++; if (options?.includePlaces !== false) throw new Error('地点库失败'); return {};
    },generateAnalysisTask:async options=>{requests++;return{jsonData:reviewedCsePacket(options)};},
    now:()=>new Date(NOW),newUuid:uuidFactory(),logger:{warn(){}}});
  await runtime.load(graph); await runtime.analyzeFloor(graph.floors[0].id,{replaceExisting:true});
  assert.equal(reads,2, '请求前与提交前分别读取人物身份，均不要求地点库'); assert.equal(requests,1); assert.equal(runtime.getState().lastCseError,null);
});

test('用户权威：旧明确user双ID在CSE加载与人工纠正中保留状态并统一归属', async () => {
  const h = runtimeHarness();
  await h.runtime.start(); await h.runtime.extractNext();
  const graph = await h.store.readReachable({ mode: 'runtime' });
  const original = graph.entities.find(entity => entity.id === graph.baseline.userPersona.entityId);
  const duplicate = { ...original, id: 'fafafafa-1111-4111-8111-fafafafafafa', displayName: '旧用户称呼', aliases: [] };
  const targetFloor = graph.floors[0], targetMemory = graph.floorMemories[0];
  const envelope = createCseEnvelope({ floor: targetFloor, floorMemory: targetMemory, baseline: graph.baseline, currentState: null,
    trackedSubjects: [original, duplicate], entities: [...graph.entities, duplicate],
    identityDirectory: buildEntityIdentityDirectory({ entities: [...graph.entities, duplicate], identityProjection: { userEntityId: null } }) });
  const compiled = await compileCseResponse({ response: { subjects: [
    { subject: original.displayName, situational: ['保留原用户状态'] },
    { subject: duplicate.displayName, adaptive: ['保留旧用户状态'] },
  ] }, envelope, previousCurrentState: null, now: NOW, deltaId: 'fbfbfbfb-1111-4111-8111-fbfbfbfbfbfb' });
  const fixture = { ...graph, entities: [...graph.entities, { ...duplicate, displayName: original.displayName, aliases: original.aliases }],
    stateDeltas: [compiled.delta], currentStates: [] };
  const cse = createCseRuntime({ store: { ...h.store, readReachable: async () => fixture }, hostAdapter: h.hostAdapter,
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }), now: () => new Date(NOW), logger: { warn() {} } });
  const state = await cse.load(fixture);
  const users = state.cseSubjects.filter(subject => subject.displayName === original.displayName);
  assert.equal(users.length, 1, '旧明确user不能形成两个人物状态主体');
  assert.equal(users[0].subjectEntityId, original.id);
  assert.deepEqual(users[0].adaptive.map(item => item.text), ['保留旧用户状态']);
  assert.deepEqual(users[0].situational.map(item => item.text), ['保留原用户状态']);
  assert.deepEqual(fixture.stateDeltas[0], compiled.delta, '派生归属不能改历史delta');
  const { projectRecallSource } = await import('../src/v3/recall-source.js');
  const recalled = await projectRecallSource(fixture, () => new Date(NOW));
  assert.equal(recalled.entities.filter(entity => entity.specialRole === 'user').length, 1);
  assert.equal(recalled.currentState.filter(subject => subject.subjectEntityId === original.id).length, 1);
  assert.ok(recalled.currentState.find(subject => subject.subjectEntityId === original.id).adaptive.some(item => item.text === '保留旧用户状态'));
  await h.store.putRecord(compiled.delta);
  await h.store.putRecord(fixture.entities.at(-1));
  const corrected = await cse.correctSubjectState({ subjectEntityId: original.id, expectedCurrentStateId: state.currentStateId,
    expectedCurrentStateFingerprint: state.currentStateFingerprint, core: [], adaptive: [], situational: [] });
  assert.equal(corrected.lastCseError, null);
  const saved = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(saved.status, 'ready');
  assert.ok(saved.entities.some(entity => entity.id === duplicate.id), '旧实体原记录仍保留');
  const last = saved.stateDeltas[0];
  assert.deepEqual(last.subjectSnapshots.find(subject => subject.subjectEntityId === original.id).adaptive, []);
  assert.deepEqual(last.subjectSnapshots.find(subject => subject.subjectEntityId === duplicate.id).adaptive, [], '成员按现有人工纠正合同写空');
});

test('用户权威：baseline与人工映射优先，空别名全集不回灌且未来同名NPC不泄漏', () => {
  const original = { ...entities[0], firstSeenFloorId: FLOOR2, lastSeenFloorId: FLOOR2, recordStatus: 'active', status: 'established', identityBrief: '未来剧情身份简介' };
  const duplicate = { ...original, id: 'fafafafa-1111-4111-8111-fafafafafafa', displayName: '旧用户称呼', aliases: [{ name: '历史别名' }] };
  const npc = { ...entities[1], displayName: original.displayName, firstSeenFloorId: FLOOR2, lastSeenFloorId: FLOOR2, recordStatus: 'active', status: 'established' };
  const all = [duplicate, original, npc];
  const projection = deriveUserIdentityProjection({ entities: all, baseline,
    identityProjection: { manualAliasesByEntityId: { [duplicate.id]: [] } } });
  assert.equal(projection.userEntityId, original.id, 'baseline优先于加载顺序');
  assert.equal(resolveIdentityEntityId(duplicate.id, projection), original.id);
  assert.equal(resolveIdentityEntityId(npc.id, projection), npc.id, '普通同名NPC不归并');
  const scoped = entitiesThroughFloorIds(all, new Set([FLOOR1]), projection);
  assert.deepEqual(scoped.map(entity => entity.id), [original.id]);
  assert.equal(Object.hasOwn(scoped[0], 'identityBrief'), false, '旧楼只复用user身份，不带未来剧情简介');
  const directory = buildEntityIdentityDirectory({ entities: all, floorIds: [FLOOR1], identityProjection: projection });
  assert.deepEqual(directory[0].labels, [original.displayName], '空别名全集盖住历史成员别名');
  assert.equal(reuseIdentityProjection(projection, projection), projection);
  const manual = deriveUserIdentityProjection({ entities: all, baseline, identityProjection: {
    identityRedirectsByEntityId: { [original.id]: npc.id }, manualAliasesByEntityId: { [npc.id]: [] },
  } });
  assert.equal(manual.userEntityId, npc.id);
  assert.equal(resolveIdentityEntityId(duplicate.id, manual), npc.id);
  const manuallyChosen = buildEntityIdentityDirectory({ entities: all, floorIds: [FLOOR1], identityProjection: manual });
  assert.equal(manuallyChosen[0].entityId, npc.id);
  assert.equal(manuallyChosen[0].specialRole, 'user');
  assert.equal(npc.specialRole, 'none', '派生角色不改原始实体');
  const absentBaseline = deriveUserIdentityProjection({ entities: [original, npc] });
  assert.equal(absentBaseline.userEntityId, original.id);
  assert.ok(entitiesThroughFloorIds([original, npc], [FLOOR1], absentBaseline).some(entity => entity.id === original.id));
});

test('用户权威：旧user人工清空Core的保护标记贯穿前态、请求和正式提交', async () => {
  const h = runtimeHarness();
  h.context.chat.push(assistant('确认第二楼稳定。'));
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  await h.runtime.extractFloor(state.floors[1].floorId, { analyzeState: false });
  const graph = await h.store.readReachable({ mode: 'runtime' });
  const first = graph.floors[0], next = graph.floors[1];
  const firstMemory = graph.floorMemories.find(item => item.floorId === first.id);
  const original = graph.entities.find(entity => entity.id === graph.baseline.userPersona.entityId);
  const duplicate = { ...original, id: 'edededed-1111-4111-8111-edededededed', displayName: '旧用户称呼', aliases: [] };
  const allEntities = [...graph.entities, duplicate];
  const envelope = createCseEnvelope({ floor: first, floorMemory: firstMemory, baseline: graph.baseline, currentState: null,
    trackedSubjects: [original, duplicate], entities: allEntities,
    identityDirectory: buildEntityIdentityDirectory({ entities: allEntities, identityProjection: { userEntityId: null } }) });
  const before = await compileCseResponse({ response: { subjects: [
    { subject: original.displayName, situational: ['原用户状态'] },
    { subject: duplicate.displayName, core: ['稍后清空的旧Core'], adaptive: ['旧用户长期状态'] },
  ] }, envelope, previousCurrentState: null, now: NOW, deltaId: 'ecececec-1111-4111-8111-ecececececec' });
  const previous = await replayCurrentState({ chatId: graph.root.chatId, narrativeGeneration: graph.root.narrativeGeneration,
    baselineId: graph.baseline.id, floors: [first], floorMemories: [firstMemory], stateDeltas: [before.delta], now: NOW });
  const oldSubject = previous.subjects.find(subject => subject.subjectEntityId === duplicate.id);
  const corrected = await createManualCseCorrection({ anchorDelta: before.delta, currentState: previous, subjectEntityId: duplicate.id,
    allowedTowardEntityIds: allEntities.map(entity => entity.id), deltaId: 'ebebebeb-1111-4111-8111-ebebebebebeb', now: NOW,
    edits: { core: [], adaptive: oldSubject.adaptive.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility })), situational: [] } });
  assert.ok(corrected.delta.source.manualCoreSubjectEntityIds.includes(duplicate.id));
  const fixture = { ...graph, entities: [...graph.entities, { ...duplicate, displayName: original.displayName, aliases: original.aliases }],
    stateDeltas: [corrected.delta], currentStates: [] };
  for (const record of [fixture.entities.at(-1), before.delta, corrected.delta]) await h.store.putRecord(record);
  const requests = [];
  const cse = createCseRuntime({ store: { ...h.store, async readReachable(options) {
    const value = await h.store.readReachable(options);
    return value.root?.headCheckpointId === fixture.root.headCheckpointId ? fixture : value;
  } }, hostAdapter: h.hostAdapter, now: () => new Date(NOW), logger: { warn() {} }, generateAnalysisTask: async options => {
    const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    assert.equal(request.payload.userCoreExtraction, undefined, '旧ID人工清空不能误触发Persona Core首次提取');
    assert.equal(request.payload.trackedSubjects.filter(person => person.name === original.displayName).length, 1);
    assert.equal(request.payload.trackedSubjects.find(person => person.name === original.displayName).coreUserEdited, true);
    assert.match(JSON.stringify(request.payload.previousState), /旧用户长期状态/u);
    assert.doesNotMatch(JSON.stringify(request.payload.previousState), /稍后清空的旧Core/u);
    return { jsonData: { subjects: [{ subject: '你', situational: ['本楼正常状态'] }] } };
  } });
  await cse.load(fixture);
  state = await cse.analyzeFloor(next.id);
  assert.equal(state.lastCseError, null);
  assert.equal(requests.length, 1);
  const saved = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(saved.status, 'ready');
  const savedTarget = saved.stateDeltas.find(delta => delta.floorId === next.id);
  assert.deepEqual(savedTarget.subjectSnapshots.find(subject => subject.subjectEntityId === original.id).core, []);
  assert.deepEqual(savedTarget.subjectSnapshots.find(subject => subject.subjectEntityId === duplicate.id).adaptive, []);
  assert.ok(savedTarget.subjectSnapshots.find(subject => subject.subjectEntityId === original.id).adaptive.some(item => item.text === '旧用户长期状态'));
});

test('用户权威：旧user已完成的Core不足检查归一后继续复用，不重复附首次提取任务', async () => {
  const h = runtimeHarness(); h.context.chat.push(assistant('确认第二楼稳定。'));
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  await h.runtime.extractFloor(state.floors[1].floorId, { analyzeState: false });
  const graph = await h.store.readReachable({ mode: 'runtime' });
  const original = graph.entities.find(entity => entity.id === graph.baseline.userPersona.entityId);
  const duplicate = { ...original, id: 'eaeaeaea-1111-4111-8111-eaeaeaeaeaea', displayName: '旧用户称呼', aliases: [] };
  const check = { ...graph.stateDeltas[0].source.userCoreExtraction, userEntityId: duplicate.id, hasDescription: true };
  assert.ok(check.descriptionFingerprint);
  const all = [...graph.entities, duplicate], first = graph.floors[0], next = graph.floors[1];
  const envelope = createCseEnvelope({ floor: first, floorMemory: graph.floorMemories.find(item => item.floorId === first.id), baseline: graph.baseline,
    currentState: null, trackedSubjects: [duplicate], entities: all, userCoreExtraction: check,
    identityDirectory: buildEntityIdentityDirectory({ entities: all, identityProjection: { userEntityId: null } }) });
  const compiled = await compileCseResponse({ response: { userCoreExtraction: { status: 'insufficient' }, subjects: [{ subject: duplicate.displayName, situational: ['旧用户状态'] }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: 'e9e9e9e9-1111-4111-8111-e9e9e9e9e9e9', userCoreExtraction: envelope.scope.userCoreExtraction });
  assert.equal(compiled.delta.source.userCoreExtraction.status, 'insufficient');
  const fixture = { ...graph, entities: [...graph.entities, { ...duplicate, displayName: original.displayName, aliases: original.aliases }], stateDeltas: [compiled.delta], currentStates: [] };
  for (const record of [fixture.entities.at(-1), compiled.delta]) await h.store.putRecord(record);
  let requests = 0;
  const cse = createCseRuntime({ store: { ...h.store, async readReachable(options) {
    const value = await h.store.readReachable(options); return value.root?.headCheckpointId === fixture.root.headCheckpointId ? fixture : value;
  } }, hostAdapter: h.hostAdapter, now: () => new Date(NOW), logger: { warn() {} }, generateAnalysisTask: async options => {
    requests += 1; const payload = JSON.parse(options.taskMessages[0].content).payload;
    assert.equal(payload.userCoreExtraction, undefined);
    return { jsonData: { subjects: [{ subject: '你', situational: ['本楼状态'] }] } };
  } });
  await cse.load(fixture); state = await cse.analyzeFloor(next.id);
  assert.equal(state.lastCseError, null); assert.equal(requests, 1);
});

test('CSE 拒收诊断保留本次真实人物范围及零/多匹配原因，不带状态正文', async () => {
  for (const ambiguous of [false, true]) {
    const scoped = entities.map(entity => ({ ...entity, aliases: ambiguous ? [{ name: '共同称呼' }] : entity.aliases }));
    const envelope = createCseEnvelope({ floor: floor(FLOOR1, '不应进入诊断的正文'), floorMemory: memory(MEMORY1), baseline,
      currentState: null, trackedSubjects: scoped.slice(1), entities: scoped });
    const subject = ambiguous ? '共同称呼' : '范围外人物';
    let failure;
    try {
      await compileCseResponse({ response: { subjects: [{ subject, situational: [{ text: '不应进入诊断的候选状态', reason: '不应进入诊断的依据' }] }] },
        envelope, previousCurrentState: null, now: NOW, deltaId: MEMORY2 });
    } catch (error) { failure = error; }
    assert.equal(failure?.code, 'V3_CSE_ALL_CANDIDATES_ISOLATED');
    const diagnostic = failure.cseDiagnostics?.subjectResolution;
    assert.equal(diagnostic?.status, 'recorded');
    assert.deepEqual(diagnostic.trackedSubjects.items.map(item => item.name), envelope.request.payload.trackedSubjects.map(item => item.name));
    assert.equal(diagnostic.isolated.items[0].label, subject);
    assert.equal(diagnostic.isolated.items[0].matchCount, ambiguous ? 2 : 0);
    assert.equal(diagnostic.isolated.items[0].code, 'V3_CSE_SUBJECT_UNBOUND');
    assert.doesNotMatch(JSON.stringify(diagnostic), /不应进入诊断/u);
    assert.match(failure.message, /人物状态未保存/u);
    assert.match(failure.message, /复制状态诊断/u);
  }
});

test('CSE 诊断截断名单后仍按完整绑定计算歧义，已知未追踪人物不冒充分析范围', async () => {
  const people = Array.from({ length: 42 }, (_, index) => ({ ...entities[1], id: `${(index + 100).toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`,
    displayName: `合成人物${index}`, aliases: [{ name: index === 0 || index === 41 ? '重复称呼' : `称呼${index}` }] }));
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '合成正文'), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: people, entities: [...entities, ...people] });
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '重复称呼', situational: ['状态'] }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: MEMORY2 }), error => {
    const diagnostic = error.cseDiagnostics?.subjectResolution;
    assert.equal(diagnostic?.trackedSubjects.total, 42);
    assert.equal(diagnostic.trackedSubjects.truncated, true);
    assert.equal(diagnostic.isolated.items[0].matchCount, 2);
    return error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED';
  });
  const knownOnly = createCseEnvelope({ floor: floor(FLOOR1, '合成正文'), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: [entities[1]], entities });
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '乙', situational: ['状态'] }] },
    envelope: knownOnly, previousCurrentState: null, now: NOW, deltaId: MEMORY2 }), error => {
    const diagnostic = error.cseDiagnostics?.subjectResolution;
    assert.equal(diagnostic.isolated.items[0].matchCount, 0);
    assert.deepEqual(diagnostic.trackedSubjects.items.map(item => item.name), ['甲']);
    assert.ok(diagnostic.knownPeople.items.some(item => item.name === '乙'));
    return error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED';
  });
  const mixed = await compileCseResponse({ response: { subjects: [{ subject: '甲', situational: [{ text: '合法状态' }, { text: '隔离状态', toward: '不存在的人物' }] }] },
    envelope: knownOnly, previousCurrentState: null, now: NOW, deltaId: MEMORY2 });
  assert.deepEqual(mixed.delta.subjectSnapshots[0].situational.map(item => item.text), ['合法状态']);
  assert.deepEqual(mixed.isolated, [{ field: 'situational', index: 1, code: 'V3_CSE_TOWARD_UNBOUND' }]);
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '甲', situational: [{ text: '隔离状态', toward: '不存在的人物' }] }] },
    envelope: knownOnly, previousCurrentState: null, now: NOW, deltaId: MEMORY2 }), error => {
    const rejection = error.cseDiagnostics?.subjectResolution?.isolated.items[0];
    assert.equal(rejection?.code, 'V3_CSE_TOWARD_UNBOUND');
    assert.equal(rejection.label, '不存在的人物');
    assert.equal(rejection.matchCount, 0);
    assert.equal(rejection.subjectIndex, 0);
    return error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED';
  });
});

test('CSE 失败诊断经真实请求和现有失败提示保留，重载后仍是当次范围', async () => {
  const values = new Map();
  const failureStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  for (const host of ['official', 'luker']) {
    values.clear();
    const h = runtimeHarness({ host, failureStorage, cse: options => ({ jsonData: { subjects: [{ subject: '范围外人物', situational: ['候选正文禁止进入诊断'] }] } }) });
    let state = await h.runtime.start().then(() => h.runtime.extractNext());
    const original = state.lastCseError?.diagnostics?.subjectResolution;
    assert.equal(original?.status, 'recorded');
    assert.equal(original.isolated.items[0].matchCount, 0);
    assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, 3, '沿用现有请求次数');
    const saved = JSON.parse([...values.values()][0]);
    assert.deepEqual(saved.cseFailures[state.floors[0].floorId].subjectResolution, original);
    assert.doesNotMatch(JSON.stringify(saved), /候选正文禁止|canonicalContent|candidate|evidence/u);
    const cold = runtimeHarness({ host, failureStorage, sharedBackend: h.backend });
    cold.context.name1 = '后来更改的名字';
    state = await cold.runtime.start();
    assert.deepEqual(state.lastCseError?.diagnostics?.subjectResolution, original);
    assert.equal(cold.calls.length, 0);
    const key = [...values.keys()][0];
    const old = JSON.parse(values.get(key));
    for (const hint of Object.values(old.cseFailures)) delete hint.subjectResolution;
    values.set(key, JSON.stringify(old));
    const legacy = runtimeHarness({ host, failureStorage, sharedBackend: h.backend });
    state = await legacy.runtime.start();
    assert.equal(state.lastCseError?.diagnostics?.subjectResolution?.status, 'notRecorded');
  }
});

test('CSE 直接消费该楼当前保存的人工 chronology，不重新解析自动时间戳', () => {
  const chronology = [{ itemId: 'manual-clock', time: { kind: 'explicit', sourceText: '后来入夜时', normalized: null, precision: 'unresolved' }, description: '后来入夜时', evidenceRefs: [] }];
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '<!-- QQJ-start | date=2026-05-10 | weekday=周日 | time=08:00 -->正文<!-- QQJ-end | date=2026-05-10 | weekday=周日 | time=09:00 -->'),
    floorMemory: { ...memory(MEMORY1), chronology }, baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  assert.deepEqual(envelope.request.payload.floorMemory.chronology, chronology);
});

test('CSE 只读取目标来源楼冻结的地点参照，且不把参照提升为证据来源', () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '林岚仍在卧室。'),
    floorMemory: { ...memory(MEMORY2), sourceFloorIds: [FLOOR1, FLOOR2], sourceFloorSnapshots: [
      { floorId: FLOOR1, locationReference: ['不属于目标楼的旧馆卧室'] },
      { floorId: FLOOR2, locationReference: ['东区公寓·卧室'] },
    ] }, baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  assert.deepEqual(envelope.request.payload.sourceLocationReference?.values, ['东区公寓·卧室']);
  assert.doesNotMatch(JSON.stringify(envelope.scope.evidenceSources), /东区公寓|locationReference/u,
    '冻结地点标注只作辅助上下文，不取得事实证据资格');
});

test('空用户 Adaptive 只用现有归一请求材料附加独立核验任务', async () => {
  const makeEnvelope = ({ trackedSubjects = [entities[0]], currentState = null, identityMemberEntityIdsBySubject = {} } = {}) => createCseEnvelope({
    floor: floor(FLOOR1, '林岚继续核对资料。'), floorMemory: memory(MEMORY1), baseline, currentState, trackedSubjects, entities, identityMemberEntityIdsBySubject,
  });
  const coreOnly = { subjects: [{ subjectEntityId: USER, core: [{ id: 'old-core', text: '已确认核心', visibility: 'private', origin: 'baseline' }], adaptive: [], situational: [] }] };
  const eligible = makeEnvelope({ currentState: coreOnly });
  const task = eligible.request.payload.userAdaptiveReview;
  assert.deepEqual(Object.keys(task), ['subject', 'task']);
  assert.equal(task.subject, '林岚');
  assert.equal(eligible.request.payload.userCoreExtraction, undefined);

  const alreadyHasAdaptive = makeEnvelope({ currentState: { subjects: [{ subjectEntityId: USER, core: [], adaptive: [{ id: 'old-adaptive', text: '已有倾向', visibility: 'private', origin: 'baseline', towardEntityId: A }], situational: [] }] } });
  assert.equal(alreadyHasAdaptive.request.payload.userAdaptiveReview, undefined, '已有任一自身或 toward Adaptive 时不重复附加检查');
  assert.equal(makeEnvelope({ trackedSubjects: [entities[1]], currentState: coreOnly }).request.payload.userAdaptiveReview, undefined, '用户未追踪时不猜身份');
  assert.equal(makeEnvelope({ trackedSubjects: [entities[0], entities[1]], identityMemberEntityIdsBySubject: { [A]: [USER, A] } }).request.payload.userAdaptiveReview, undefined, '同一旧身份映射到多个 tracked subject 时不猜归属');

  const normalizedUser = { ...entities[0], id: B, displayName: '林岚' };
  const merged = createCseEnvelope({ floor: floor(FLOOR1, '林岚继续核对资料。'), floorMemory: memory(MEMORY1), baseline,
    currentState: { subjects: [{ subjectEntityId: B, core: [{ id: 'old-core', text: '已确认核心', visibility: 'private', origin: 'baseline' }], adaptive: [], situational: [] }] },
    trackedSubjects: [normalizedUser], entities: [normalizedUser, entities[1]], identityMemberEntityIdsBySubject: { [B]: [USER, B] } });
  assert.equal(merged.request.payload.userAdaptiveReview.subject, '林岚', '使用已归一的 tracked 身份与规范名称');

  const payloadChars = envelope => {
    const withoutTask = { ...envelope.request.payload };
    delete withoutTask.userAdaptiveReview;
    return JSON.stringify(envelope.request.payload).length - JSON.stringify(withoutTask).length;
  };
  const payloadDeltaCharacters = payloadChars(eligible);
  assert.ok(payloadDeltaCharacters > task.task.length, '增加量仅为该可选字段及其 JSON 键值包装');
  const routeCalls = [];
  for (const promptGuidance of ['', '自定义状态说明']) {
    await runCseRequest({ generateAnalysisTask: async options => { routeCalls.push(options); return { jsonData: reviewedCsePacket(options) }; },
      envelope: eligible, previousCurrentState: null, now: NOW, deltaId: `38383838-1111-4111-8111-${String(routeCalls.length + 1).padStart(12, '0')}`, promptGuidance });
  }
  assert.equal(routeCalls.length, 2, '默认与自定义提示各仅使用现有一次 CSE 路由');
  for (const options of routeCalls) assert.deepEqual(JSON.parse(options.taskMessages[0].content).payload.userAdaptiveReview, task);
  for (const options of routeCalls) assert.match(options.systemPrompt, /两项有限历史例外是用户自身的独立历史检查任务/,
    '默认与自定义请求都明确遵守同一历史证据例外');
  assert.notEqual(routeCalls[0].systemPrompt, routeCalls[1].systemPrompt, '同一个 envelope 可沿默认和自定义 system prompt');

  let runtimeCalls = 0;
  const h = runtimeHarness({ chat: [user('继续'), assistant('第一楼核对资料。'), user('再核对'), assistant('第二楼仍在整理。'), user('确认'), assistant('第三楼结束。')], cse: options => {
    runtimeCalls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    assert.ok(request.payload.userAdaptiveReview, '实际 CSE runtime 将独立检查任务交给 analysis API');
    if (runtimeCalls === 1) return { jsonData: { userCoreExtraction: { status: 'traits' }, subjects: [
      { subject: '林岚', additions: { core: [{ text: '重视核实事实', evidence: [{ source: 'userPersona', quote: '林岚一贯重视核实事实。' }] }] } },
      { subject: '裴晚生', situational: [{ text: '仍在整理资料', visibility: 'observable', reason: '本楼现场' }] },
    ] } };
    assert.equal(request.payload.userCoreExtraction, undefined, '已有 Core 不触发 Core 提取任务');
    assert.deepEqual(request.payload.previousState.find(subject => subject.subject === '林岚')?.ownState.core.map(item => item.text), ['重视核实事实']);
    return { jsonData: reviewedCsePacket(options) };
  } });
  h.context.powerUserSettings.persona_description = '林岚一贯重视核实事实。';
  await h.runtime.start();
  let state = await h.runtime.extractNext();
  state = await h.runtime.extractNext();
  assert.equal(runtimeCalls, 2, '两楼各运行原有一次 CSE 请求，无独立追加 API');
  const userState = state.cseSubjects.find(subject => subject.displayName === '林岚');
  assert.deepEqual(userState.core.map(item => item.text), ['重视核实事实'], '复核当前情境时保留既有 Core');
  assert.deepEqual(userState.adaptive, [], '没有充分依据时不强填自身或 toward Adaptive');
  assert.deepEqual(state.cseSubjects.find(subject => subject.displayName === '裴晚生').situational.map(item => item.text), ['仍在整理资料'], '用户独立检查不阻断其他 tracked 人物的常规分析');
  assert.equal(state.cseReady, true, '明确复核后的 CSE 结果仍正常保存');
  assert.equal(h.commitResults.at(-1).status, 'saved');
});

test('baseline 一次冻结；摘要重提不自动改 CSE，显式重分析才读取新来源', async () => {
  const h = runtimeHarness({ host: 'luker' });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  const firstMemoryId = state.floors[0].memoryId;
  const firstDeltaId = state.cseFloors[0].deltaId;
  assert.equal(state.rememberedCount, 1);
  assert.ok(state.baselineId);
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const saved = h.backend.records.get(`chat-${CHAT}/v3-baseline-${root.baselineId}`).data;
  assert.deepEqual(saved.worldInfoSources.map(item => item.content), ['启用作者设定']);
  assert.equal(saved.worldInfoSources.some(item => /禁用支线|不得进入基线/.test(item.content)), false);
  const fingerprint = saved.fingerprint;
  h.context.powerUserSettings.persona_description = '事后变化不得漂移';
  h.context.characters[0].data.description = '事后更新的角色描述';
  h.context.chatMetadata.note_prompt = '事后更新的作者注释';
  h.context.chat[0].mes = '手动重提后的作者输入';
  state = await h.runtime.extractFloor(state.floors[0].floorId);
  assert.notEqual(state.floors[0].memoryId, firstMemoryId, '明确重提应产生绑定新 USER 快照的新 memory id');
  assert.equal(state.cseFloors[0].deltaId, firstDeltaId, '明确重提摘要不得自动替换已落盘 CSE');
  assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, 1);
  state = await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  assert.notEqual(state.cseFloors[0].deltaId, firstDeltaId, '只有显式 CSE 重分析才替换目标楼');
  const latestRequest = JSON.parse(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).at(-1).taskMessages[0].content);
  assert.deepEqual(latestRequest.payload.currentUserInput, { source: 'currentUserInput', messages: [{ sourceSnapshotIndex: 0, messageIndex: 0, content: '手动重提后的作者输入' }] });
  assert.equal(latestRequest.payload.relevantBaseline.userPersona.description, '事后变化不得漂移');
  assert.equal(latestRequest.payload.relevantBaseline.characterCard.description, '事后更新的角色描述');
  assert.equal(latestRequest.payload.relevantBaseline.authorNote.content, '事后更新的作者注释');
  assert.ok(latestRequest.payload.evidenceSourceCatalog.some(item => item.source === 'authorNote' && item.kind === 'authorialReference'));
  const same = h.backend.records.get(`chat-${CHAT}/v3-baseline-${root.baselineId}`).data;
  assert.equal(same.fingerprint, fingerprint);
  assert.equal(same.userPersona.description, '调查员林岚');
});

test('root 挂接冲突留下的合法同聊天 orphan baseline 可在时间变化后严格校验并接管', async () => {
  let tick = 0;
  const h = runtimeHarness({ backendOptions: { conflictRootPut: 3 }, clock: () => new Date(Date.parse(NOW) + tick++ * 1000) });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  assert.equal(state.rememberedCount, 1);
  assert.equal(state.cseFloors[0].status, 'failed');
  let root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  assert.equal(root.baselineId, null);
  const orphanKeys = [...h.backend.records.keys()].filter(key => key.includes('/v3-baseline-'));
  assert.equal(orphanKeys.length, 1);
  const orphanFingerprint = h.backend.records.get(orphanKeys[0]).data.fingerprint;
  state = await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  assert.ok(root.baselineId);
  assert.equal(state.cseReady, true);
  assert.equal(h.backend.records.get(orphanKeys[0]).data.fingerprint, orphanFingerprint);
  assert.equal([...h.backend.records.keys()].filter(key => key.includes('/v3-baseline-')).length, 1);
});

test('自动 CSE 输入同时含正文、FloorMemory、previousState、baseline，且只提交一份对应 delta/current state', async () => {
  const h = runtimeHarness();
  const state = await h.runtime.start().then(() => h.runtime.extractNext());
  const cseCall = h.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT);
  assert.ok(cseCall);
  const request = JSON.parse(cseCall.taskMessages[0].content);
  assert.deepEqual(Object.keys(request.payload).slice(0, 5), ['userCoreExtraction', 'userAdaptiveReview', 'canonicalContent', 'floorMemory', 'previousState']);
  assert.match(request.payload.canonicalContent, /裴晚生提醒你带伞/);
  assert.deepEqual(request.payload.currentUserInput, { source: 'currentUserInput', messages: [{ sourceSnapshotIndex: 0, messageIndex: 0, content: '继续' }] });
  assert.ok(request.payload.evidenceSourceCatalog.some(item => item.source === 'currentUserInput' && item.kind === 'userInput'));
  assert.match(JSON.stringify(request.payload.floorMemory), /提醒用户带伞/);
  assert.equal(request.payload.relevantBaseline.worldInfo[0].evidenceSource, 'worldbook:1');
  assert.match(CSE_SYSTEM_PROMPT, /所有这些世界书均为作者设定/);
  assert.equal(request.payload.evidenceSourceCatalog.some(item => item.source === 'worldbook:1'), false);
  assert.deepEqual(request.payload.trackedSubjects.map(item => item.name).sort(), ['林岚', '裴晚生'].sort(), 'user 永远追踪，承诺强证据自动追踪其他人物');
  assert.equal(state.cseReady, true);
  assert.equal(state.cseFloors[0].status, 'ready');
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.equal(checkpoint.producedRefs.stateDeltas.length, 1);
  assert.equal(checkpoint.producedRefs.currentStates.length, 1);
  const committed = h.commitResults.at(-1);
  assert.equal(committed.status, 'saved');
  assert.equal(committed.reachable.readMode, 'full');
  assert.equal(committed.reachable.indexesComplete, true);
  assert.equal(committed.reachable.indexesMissing, false);
  assert.equal(Object.keys(committed.reachable.floorRevisions).length, committed.reachable.floors.length);
  assert.equal(Object.keys(committed.reachable.memoryRevisions).length, committed.reachable.floorMemories.length);
  assert.equal(Object.keys(committed.reachable.deltaRevisions).length, committed.reachable.stateDeltas.length);
  const independentlyRead = await h.baseStore.readReachable();
  assert.deepEqual(committed.reachable.floors.map(item => item.hostLocator), independentlyRead.floors.map(item => item.hostLocator));
  assert.deepEqual(committed.reachable.floors.map(item => item.content.rawFingerprint), independentlyRead.floors.map(item => item.content.rawFingerprint));
  assert.deepEqual(committed.reachable, independentlyRead, 'CAS 返回快照必须与同一后端独立 full readReachable 完全同义');
});

test('本楼CSE首次提及NPC可检查状态并独立保存有来源依据的身份简介', async () => {
  const worldbookQuote = '阿青是北城图书馆的管理员。';
  const contaminatedBrief = '北城图书馆助理；清晨为林岚送来蔬菜。';
  for (const priorBrief of [null, contaminatedBrief]) {
    const contaminatedCase = Boolean(priorBrief);
    const oldFloorText = '旧记录称阿青是北城图书馆助理，清晨为林岚送来蔬菜。';
    const currentFloorText = '本楼再次明确阿青是北城图书馆管理员。';
    let cseCalls = 0, nowOffset = 0;
    const h = runtimeHarness({
      clock: () => new Date(Date.parse(NOW) + nowOffset),
      npcWorldInfoContent: worldbookQuote,
      chat: contaminatedCase
        ? [user('请看一下。'), assistant(oldFloorText), user('继续核对。'), assistant(currentFloorText), user('确认这一楼。')]
        : [user('请看一下。'), assistant(`${currentFloorText} 清晨为林岚送来蔬菜；裴晚生也在记录中。`), assistant('用于确认上一楼稳定。')],
      extractor: options => {
        const payload = JSON.parse(options.taskMessages[0].content).payload;
        const oldIdentityEvidence = payload.canonicalContent === oldFloorText;
        return { jsonData: { summary: payload.canonicalContent, people: [
          { name: '阿青', presence: 'mentioned', ...(oldIdentityEvidence ? { identityBrief: contaminatedBrief,
            identityBriefEvidence: [{ quoteSegments: [oldFloorText], supports: '旧返回中的身份专属依据', evidenceMode: 'explicit', sourceMentionKey: null }] } : {}) },
          { name: '裴晚生', presence: 'mentioned' },
        ] } };
      },
      cse: options => {
        cseCalls += 1;
        const request = JSON.parse(options.taskMessages[0].content);
        const target = request.payload.identityBriefTargets?.find(item => item.name === '阿青');
        const hasCurrentIdentityEvidence = request.payload.canonicalContent !== oldFloorText;
        return { jsonData: { userCoreExtraction: { status: 'insufficient' }, ...reviewedCsePacket(options), ...(target && hasCurrentIdentityEvidence ? { identityBriefUpdates: [{ targetKey: target.key,
          identityBrief: '北城图书馆管理员。', evidence: [{ source: 'worldbook:1', quote: worldbookQuote }] }] } : {}) } };
      },
    });

    await h.runtime.start();
    let result = await h.runtime.extractNext();
    if (contaminatedCase) {
      const beforeCurrentEvidence = await h.store.readReachable({ mode: 'runtime' });
      const beforeBrief = buildEntityIdentityDirectory({ entities: beforeCurrentEvidence.entities }).find(entry => entry.displayName === '阿青')?.identityBrief;
      assert.equal(beforeBrief, contaminatedBrief, '先由更早一楼保存污染简介，避免同楼新建与修订时间相同');
      nowOffset += 1000;
      result = await h.runtime.extractNext();
    }
    const cseRequests = h.calls.filter(call => call.testRoute === 'analysis');
    assert.equal(cseCalls, contaminatedCase ? 2 : 1, '每楼简介检查与该楼原CSE共用一次请求');
    assert.equal(cseRequests.length, contaminatedCase ? 2 : 1);
    const finalCseRequest = cseRequests.at(-1);
    const request = JSON.parse(finalCseRequest.taskMessages[0].content);
    const npcTargets = request.payload.identityBriefTargets;
    assert.ok(Array.isArray(npcTargets), 'CSE 应提供本楼身份简介目标，即使 NPC 不在 trackedSubjects');
    const npcTarget = npcTargets.find(item => item.name === '阿青');
    assert.ok(npcTarget, '本楼已识别NPC应进入单独简介目标');
    assert.equal(npcTarget.identityBrief, undefined);
    assert.equal(npcTarget.identityFacts?.[0]?.text, contaminatedCase ? contaminatedBrief : undefined, '有据条目只给短对照，不重复派生全文');
    assert.match(finalCseRequest.systemPrompt, /identityFacts.*列表是完整当前稳定身份/su, '正式CSE请求使用逐条稳定身份与依据合同');
    assert.ok(!npcTargets.some(item => item.name === '裴晚生'), 'baseline 主角色即使以普通人物参与者出现，也不应进入 NPC 简介目标');
    assert.ok(request.payload.trackedSubjects.some(item => item.name === '阿青'), '首次有来源提及获得检查机会，无变化仍可只保存简介');
    assert.ok(request.payload.relevantBaseline.worldInfo.some(item => item.evidenceSource === 'worldbook:1'));
    assert.equal(request.payload.evidenceSourceCatalog.some(item => item.source === 'worldbook:1'), false);
    assert.equal(result.cseFloors.find(item => item.floorId === result.floors.at(-1).floorId)?.status, 'noChange', '无状态变化仍正常完成CSE');

    const saved = await h.store.readReachable({ mode: 'runtime' });
    const npc = saved.entities.find(entity => entity.displayName === '阿青' && entity.status !== 'merged');
    const npcDirectoryEntry = buildEntityIdentityDirectory({ entities: saved.entities }).find(entry => entry.entityId === npc?.id);
    assert.equal(npcDirectoryEntry?.identityBrief, '北城图书馆管理员。', `身份简介通过现有实体修订冷读可见（priorBrief=${priorBrief ?? 'null'}）`);
    assert.ok(saved.stateDeltas.some(delta => delta.floorId === result.floors.at(-1).floorId), '无状态变化的CSE增量仍照常保存');
    assert.equal(h.calls.filter(call => call.testRoute === 'analysis').length, contaminatedCase ? 2 : 1, '每楼简介与状态结果均由同一次CSE请求保存');

    await h.runtime.retryStateAnalysis(result.floors.at(-1).floorId);
    const retriedRequest = JSON.parse(h.calls.filter(call => call.testRoute === 'analysis').at(-1).taskMessages[0].content);
    assert.equal(retriedRequest.payload.identityBriefTargets.find(item => item.name === '阿青')?.identityFacts?.[0]?.text, '北城图书馆管理员。', '后续本楼分析会携带已合并简介');
    const retried = await h.store.readReachable({ mode: 'runtime' });
    assert.equal(retried.entities.filter(entity => entity.status === 'merged' && entity.mergedIntoEntityId === npc?.id && entity.identityBrief).length, 1, '相同简介不会重复新增修订');
  }
});

test('有据简介实际runtime：提交后直接公开快照，冷读同源且人工清空不被补回', async () => {
  for (const host of ['official', 'luker']) {
    const quote = '沈禾是北城图书馆管理员。';
    const h = runtimeHarness({ host, npcWorldInfoContent: quote,
      chat: [user('继续'), assistant('沈禾递来一本新书。'), user('记录这一楼。')],
      extractor: () => ({ jsonData: { summary: '沈禾递来一本书。', people: [{ name: '沈禾', presence: 'mentioned' }] } }),
      cse: options => {
        const target = JSON.parse(options.taskMessages[0].content).payload.identityBriefTargets.find(item => item.name === '沈禾');
        return { jsonData: { userCoreExtraction: { status: 'insufficient' }, ...reviewedCsePacket(options), identityBriefUpdates: [{ targetKey: target.key,
          identityFacts: [{ kind: 'occupation', text: '北城图书馆管理员。', evidence: [{ source: 'worldbook:1', quote }] }] }] } };
      } });
    await h.runtime.start();
    const identity = { hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' };
    const makePeople = harness => createPeopleWorkspaceRuntime({ store: createPeopleWorkspaceStore({ client: h.backend.client }),
      session: { identity: () => identity }, foundationRuntime: harness.foundationRuntime, memoryRuntime: harness.runtime,
      generateUtilityTask: async () => { throw new Error('未选择NPC，不应生成完整档案'); }, contextProvider: () => harness.context,
      sourcePermissions: { filterCandidates: ({ candidates }) => candidates, filterWorldInfoSources: sources => sources }, now: () => new Date(NOW), logger: { warn() {} } });
    const people = makePeople(h);
    await people.refresh({ refreshMemory: false });
    const revision = people.getState().revision;
    const bridge = createPublicMemoryBridge({ session: { identity: () => identity, getState: () => ({ status: 'ready', identity }) },
      store: h.store, hostAdapter: h.hostAdapter, foundationRuntime: h.foundationRuntime, memoryRuntime: h.runtime, peopleRuntime: people });
    await h.runtime.extractNext();
    const snapshot = bridge.getPeopleSnapshot(), npc = snapshot.people.items.find(person => person.displayName === '沈禾');
    const expectedSource = structuredClone(npc.identityBriefSource);
    assert.equal(npc.identityBrief, '北城图书馆管理员。');
    assert.equal(npc.identityBriefSource.origin, 'cse');
    assert.equal(npc.identityBriefSource.facts[0].evidence[0].locator, '当前书:1');
    assert.equal(npc.identityBriefSource.facts[0].evidence[0].quotedText, quote);
    assert.equal(npc.profiled, false); assert.equal(npc.profile, null);
    assert.equal(people.getState().revision, revision, '简介更新不写人物工作区抬版本');
    const beforeReads = h.backend.getCalls.length;
    snapshot.people.items.find(person => person.entityId === npc.entityId).identityBriefSource.facts[0].text = '外部更改';
    assert.equal(bridge.getSnapshot().people.items.find(person => person.entityId === npc.entityId).identityBriefSource.facts[0].text, '北城图书馆管理员。');
    assert.equal(h.backend.getCalls.length, beforeReads, '同步公开快照不新增读取');
    const context = await bridge.readContext({ entityIds: [npc.entityId], maxCharacters: 1200 });
    assert.match(context.actors[0].profileText, /有据身份简介/u);
    assert.equal(h.calls.length, 2, '摘要与CSE各一次，不另发简介请求');
    const cold = runtimeHarness({ host, sharedBackend: h.backend, chat: h.context.chat });
    await cold.runtime.start();
    const coldPeople = makePeople(cold); await coldPeople.refresh({ refreshMemory: false });
    const coldPerson = coldPeople.getState().people.find(person => person.entityId === npc.entityId);
    assert.deepEqual(coldPerson.identityBriefSource, expectedSource);
    await people.saveProfile(npc.entityId, { name: '沈禾', occupation: '资料员' });
    await people.saveProfile(npc.entityId, { occupation: '' }, { manualFields: ['occupation'] });
    const manual = await bridge.readContext({ entityIds: [npc.entityId], maxCharacters: 1200 });
    assert.match(manual.actors[0].profileText, /occupation（人工决定）：已明确清空，不补填/u);
    assert.doesNotMatch(manual.actors[0].profileText, /管理员/u);
    assert.equal(h.calls.length, 2); assert.equal(cold.calls.length, 0);
    people.destroy(); coldPeople.destroy();
  }
});

test('有据简介旧楼补提：真实提交与公开上下文按剧情顺序保留后楼身份', async () => {
  let offset = 0;
  const early = '沈禾是图书馆学徒。', later = '沈禾已担任图书馆管理员。';
  const h = runtimeHarness({ clock: () => new Date(Date.parse(NOW) + offset), chat: [user('记录'), assistant(early), user('继续'), assistant(later), user('确认')],
    extractor: options => {
      const payload = JSON.parse(options.taskMessages[0].content).payload;
      const target = payload.knownPeople.find(person => person.displayName === '沈禾');
      return { jsonData: { summary: payload.canonicalContent, people: [{ name: '沈禾', ...(target ? { sameAsEntityKey: target.entityKey } : {}),
        identityFacts: [{ kind: 'occupation', text: payload.canonicalContent === early ? '图书馆学徒。' : '图书馆管理员。', evidence: [{
          quoteSegments: [payload.canonicalContent], supports: '正文明确职业', evidenceMode: 'explicit', sourceMentionKey: null }] }] }] } };
    }, cse: options => ({ jsonData: { userCoreExtraction: { status: 'insufficient' }, ...reviewedCsePacket(options) } }) });
  await h.runtime.start(); await h.runtime.extractNext(); offset += 1000; await h.runtime.extractNext();
  let saved = await h.store.readReachable({ mode: 'runtime' });
  const first = saved.floors[0].id, second = saved.floors[1].id;
  const npc = saved.entities.find(entity => entity.displayName === '沈禾' && entity.status !== 'merged');
  offset += 1000; await h.runtime.extractFloor(first, { analyzeState: false });
  saved = await h.store.readReachable({ mode: 'runtime' });
  const directory = buildEntityIdentityDirectory({ entities: saved.entities, floorOrder: new Map(saved.floors.map((floor, index) => [floor.id, index])) });
  const entry = directory.find(entry => entry.entityId === npc.id);
  assert.equal(entry.identityBrief, '图书馆管理员。');
  assert.equal(entry.identityBriefSource.sourceFloorId, second);
  const identity = { hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' };
  const bridge = createPublicMemoryBridge({ session: { identity: () => identity, getState: () => ({ status: 'ready', identity }) }, store: h.store,
    hostAdapter: h.hostAdapter, foundationRuntime: h.foundationRuntime, memoryRuntime: h.runtime });
  const context = await bridge.readContext({ entityIds: [npc.id], maxCharacters: 1200 });
  assert.match(context.actors[0].profileText, /图书馆管理员/u); assert.doesNotMatch(context.actors[0].profileText, /学徒/u);
  assert.equal(h.calls.filter(call => call.testRoute === 'utility').length, 3);
  assert.equal(h.calls.filter(call => call.testRoute === 'analysis').length, 2);
});

test('CSE mixed tracked 首次预算优先缺记录人物，并能用合并旧名命中前情', async () => {
  const requests = [];
  const h = runtimeHarness({
    chat: [user('开始'), assistant('旧称甲从远处路过。'), assistant('目标乙作出承诺。'), assistant('目标乙继续守住北境入口。'), assistant('用于确认第三楼稳定。')],
    extractor: options => {
      const request = JSON.parse(options.taskMessages[0].content);
      if (request.payload.canonicalContent.includes('旧称甲')) return { jsonData: { summary: '旧称甲被提及。', people: [{ name: '你', role: 'user', presence: 'present' }, { name: '旧称甲', presence: 'mentioned' }] } };
      return { jsonData: { summary: '目标乙作出承诺。', people: [{ name: '你', role: 'user', presence: 'present' }, { name: '目标乙', presence: 'present' }], commitments: [{ issuer: '目标乙', recipient: '林岚', content: '会守住北境入口' }] } };
    },
    cse: options => {
      const request = JSON.parse(options.taskMessages[0].content);
      requests.push(request);
      if (requests.length === 1) return { jsonData: { subjects: [{ subject: '主角', situational: [{ text: '正在观察远处来客', visibility: 'private', reason: '本楼' }] }] } };
      if (requests.length === 2) return { jsonData: { subjects: [{ subject: '目标乙', situational: [{ text: '正在履行北境承诺', visibility: 'observable', reason: '本楼' }] }] } };
      return { jsonData: reviewedCsePacket(options) };
    },
  });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  await h.runtime.extractFloor(state.floors[1].floorId, { analyzeState: false });
  const reachable = await h.store.readReachable({ mode: 'runtime' });
  const oldEntity = reachable.entities.find(entity => entity.displayName === '旧称甲' && entity.status !== 'merged');
  const newEntity = reachable.entities.find(entity => entity.displayName === '目标乙' && entity.status !== 'merged');
  assert.ok(oldEntity && newEntity);
  h.runtime.setIdentityProjection({ identityRedirectsByEntityId: { [oldEntity.id]: newEntity.id }, deletedEntityIds: [] });
  const matching = Array.from({ length: 14 }, (_, index) => `旧称甲曾在北境守门，第${index + 1}段记录了只有他知道的暗号与路线。${'北境旧事'.repeat(24)}`).join('\n\n');
  const userNoise = Array.from({ length: 14 }, (_, index) => `林岚用户噪音标记${index + 1}。${'用户近况'.repeat(24)}`).join('\n\n');
  h.context.chatMetadata.qianqianjiePrequel = `${userNoise}\n\n${matching}`;
  await h.runtime.retryStateAnalysis(state.floors[1].floorId);
  const request = requests.at(-1);
  assert.ok(request.payload.previousState.some(subject => subject.subject === '林岚'), '混合批应保留已有 user 前态');
  assert.ok(request.payload.trackedSubjects.some(subject => subject.name === '目标乙'), '目标乙应作为尚无前态的新追踪人物');
  assert.match(request.payload.relevantPriorContext, /旧称甲曾在北境守门/);
  assert.doesNotMatch(request.payload.relevantPriorContext, /用户噪音标记/);
  assert.ok(request.payload.relevantPriorContext.length > 1000, '任一追踪人物无前态时应使用共享首次预算，而非后续 1000 token 小预算');
  assert.ok(request.payload.relevantPriorContext.length <= 6000);

  state = h.runtime.getState();
  await h.runtime.extractFloor(state.floors[2].floorId);
  const later = requests.at(-1);
  assert.match(later.payload.canonicalContent, /目标乙继续守住北境入口/);
  assert.ok(later.payload.previousState.some(subject => subject.subject === '林岚'));
  assert.ok(later.payload.previousState.some(subject => subject.subject === '目标乙'));
  assert.ok(later.payload.relevantPriorContext.length <= 2400);
  assert.ok(estimateRecallTokens(later.payload.relevantPriorContext) <= 1000, '全部追踪人物已有前态时应使用后续小预算');
  const publicState = h.runtime.getCurrentSubjectStates([oldEntity.id, newEntity.id]);
  assert.equal(publicState.status, 'ready');
  assert.deepEqual(publicState.subjects.map(subject => subject.subjectEntityId), [newEntity.id], '窄查询按已应用合并身份返回当前主体，不携带其他人物状态');
});

test('真实 runtime 让合并身份的模型前态与编译前态一致，接管后 raw replay 和冷启动不复活旧成员', async () => {
  let mergedRequest = null;
  const laterRequests = [];
  const h = runtimeHarness({
    chat: [user('开始'), assistant('旧称甲承诺会守住北境入口。'), assistant('目标乙确认旧称甲留下的暗号后，决定继续守门。'), assistant('用于确认第二楼稳定。')],
    extractor: options => {
      const content = JSON.parse(options.taskMessages[0].content).payload.canonicalContent;
      if (content.includes('旧称甲承诺')) return { jsonData: { summary: content, people: [{ name: '旧称甲', presence: 'present' }], commitments: [{ issuer: '旧称甲', recipient: '林岚', content: '会守住北境入口' }] } };
      return { jsonData: { summary: content, people: [{ name: '目标乙', presence: 'present' }], commitments: [{ issuer: '目标乙', recipient: '林岚', content: '继续守门' }] } };
    },
    cse: options => {
      const request = JSON.parse(options.taskMessages[0].content);
      if (request.payload.canonicalContent.includes('旧称甲承诺')) return { jsonData: { subjects: [{ subject: '旧称甲', core: [{ text: '重视承诺', visibility: 'authorial', reason: '明确承诺' }], adaptive: [{ text: '会守住北境入口', visibility: 'observable', reason: '本楼承诺' }] }] } };
      if (!request.payload.canonicalContent.includes('目标乙确认')) { laterRequests.push(request); return { jsonData: reviewedCsePacket(options) }; }
      mergedRequest = request;
      return { jsonData: { subjects: [{ subject: '目标乙', review: { adaptive: [{ previousText: '会守住北境入口', action: 'refine', text: '核实暗号后继续守门', evidence: [{ source: 'canonicalContent', quote: '确认旧称甲留下的暗号后' }] }] }, situational: [{ text: '正在继续守门', visibility: 'observable', reason: '本楼结尾' }] }] } };
    },
  });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  await h.runtime.extractFloor(state.floors[1].floorId, { analyzeState: false });
  const reachable = await h.store.readReachable({ mode: 'runtime' });
  const oldEntity = reachable.entities.find(entity => entity.displayName === '旧称甲' && entity.status !== 'merged');
  const canonicalEntity = reachable.entities.find(entity => entity.displayName === '目标乙' && entity.status !== 'merged');
  assert.ok(oldEntity && canonicalEntity);
  const projection = { identityRedirectsByEntityId: { [oldEntity.id]: canonicalEntity.id }, deletedEntityIds: [] };
  h.runtime.setIdentityProjection(projection);
  await h.runtime.refreshStatus();
  state = h.runtime.getState();

  const editPayload = subject => ({
    expectedCurrentStateId: state.currentStateId,
    expectedCurrentStateFingerprint: state.currentStateFingerprint,
    core: subject.core.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: null })),
    adaptive: subject.adaptive.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
    situational: subject.situational.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
  });
  let editable = state.cseSubjects.find(subject => subject.subjectEntityId === canonicalEntity.id);
  state = await h.runtime.correctSubjectState(canonicalEntity.id, {
    ...editPayload(editable),
    situational: [{ itemId: null, text: '人工确认继续守门', visibility: 'observable', towardEntityId: null }],
  });
  state = await h.runtime.retryStateAnalysis(state.floors[1].floorId);

  const previous = mergedRequest.payload.previousState.find(subject => subject.subject === '目标乙');
  assert.deepEqual(previous.ownState.core.map(item => item.text), ['重视承诺']);
  assert.deepEqual(previous.ownState.adaptive.map(item => item.text), ['会守住北境入口']);
  assert.equal(previous.coreUserEdited, false, '合并后首次人工只改情境时，物理接管不得冒充人工 Core 修改');
  assert.equal(JSON.stringify(mergedRequest.payload).includes(oldEntity.id), false, '模型载荷不得泄漏合并成员内部 ID');
  const canonicalState = state.cseSubjects.find(subject => subject.subjectEntityId === canonicalEntity.id);
  assert.deepEqual(canonicalState.adaptive.map(item => item.text), ['核实暗号后继续守门']);
  assert.equal(state.cseSubjects.some(subject => subject.subjectEntityId === oldEntity.id), false);

  const deltaId = state.cseFloors.find(item => item.floorId === state.floors[1].floorId).deltaId;
  const delta = h.backend.records.get(`chat-${CHAT}/v3-state-delta-${deltaId}`).data;
  const oldSnapshot = delta.subjectSnapshots.find(subject => subject.subjectEntityId === oldEntity.id);
  const canonicalSnapshot = delta.subjectSnapshots.find(subject => subject.subjectEntityId === canonicalEntity.id);
  assert.equal(oldSnapshot, undefined, '首次人工接管已清空的旧成员不得在下一楼重复写空快照');
  assert.deepEqual(canonicalSnapshot.adaptive.map(item => item.text), ['核实暗号后继续守门']);
  assert.deepEqual(new Set(delta.fixedChanges.map(subject => subject.subjectEntityId)), new Set([canonicalEntity.id]));

  const cold = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat, identityProjectionProvider: () => projection });
  await cold.runtime.start();
  await cold.runtime.prepareCurrent({ preferCached: true });
  const coldState = cold.runtime.getState();
  assert.deepEqual(coldState.cseSubjects.find(subject => subject.subjectEntityId === canonicalEntity.id).adaptive.map(item => item.text), ['核实暗号后继续守门']);
  assert.equal(coldState.cseSubjects.some(subject => subject.subjectEntityId === oldEntity.id), false);

  editable = state.cseSubjects.find(subject => subject.subjectEntityId === canonicalEntity.id);
  state = await h.runtime.correctSubjectState(canonicalEntity.id, { ...editPayload(editable), core: [{ itemId: editable.core[0].id, text: '坚定履行承诺', visibility: editable.core[0].visibility, towardEntityId: null }] });
  h.context.chat.push(assistant('再下一楼用于检查真实 Core 修改标记。'));
  await h.runtime.refreshStatus();
  await h.runtime.extractNext();
  const nextPrevious = laterRequests.at(-1).payload.previousState.find(subject => subject.subject === '目标乙');
  assert.equal(nextPrevious.coreUserEdited, true, '真实人工 Core 修改必须继续锁定');
});

test('真实 runtime 对明确人工 Core 的连续修改在后续分析均不读取旧祖先', async () => {
  let cseCalls = 0;
  const h = runtimeHarness({
    chat: [user('开始'), assistant('林岚确认会逐条核对手稿。'), assistant('用于确认第一楼稳定。')],
    extractor: () => ({ jsonData: { summary: '林岚确认会逐条核对手稿。', people: [{ name: '你', presence: 'present' }] } }),
    cse: options => { cseCalls += 1; return { jsonData: { userCoreExtraction: { status: 'traits' }, subjects: [
      { subject: '林岚', additions: { core: [{ text: '认真核对手稿', evidence: [{ source: 'userPersona', quote: '林岚认真核对手稿。' }] }] } },
    ] } }; },
  });
  h.context.powerUserSettings.persona_description = '林岚认真核对手稿。';
  await h.runtime.start();
  let state = await h.runtime.extractNext();
  const userEntityId = state.cseSubjects.find(item => item.displayName === '林岚')?.subjectEntityId;
  let subject = state.cseSubjects.find(item => item.subjectEntityId === userEntityId);
  assert.ok(subject?.core.length, '首楼建立可供后续手改的 Core 状态');
  for (let index = 0; index < 5; index += 1) {
    state = await h.runtime.correctSubjectState(userEntityId, {
      expectedCurrentStateId: state.currentStateId,
      expectedCurrentStateFingerprint: state.currentStateFingerprint,
      core: [{ itemId: state.cseSubjects.find(item => item.subjectEntityId === userEntityId).core[0]?.id ?? null,
        text: `人工逐次修订 ${index + 1}`, visibility: 'authorial', towardEntityId: null }],
      adaptive: state.cseSubjects.find(item => item.subjectEntityId === userEntityId).adaptive.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
      situational: state.cseSubjects.find(item => item.subjectEntityId === userEntityId).situational.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
    });
  }
  const before = await h.store.readReachable({ mode: 'runtime' });
  const corrected = before.stateDeltas.find(delta => delta.floorId === before.floors[0].id);
  const ancestorIds = [];
  let anchorId = corrected?.supersedes;
  while (anchorId) {
    ancestorIds.push(anchorId);
    const record = before.stateDeltas.find(delta => delta.id === anchorId)
      ?? h.backend.records.get(`chat-${CHAT}/v3-state-delta-${anchorId}`)?.data;
    anchorId = record?.supersedes ?? null;
  }
  assert.ok(ancestorIds.length >= 4, 'fixture has several historical manual corrections');
  const readCounts = new Map(), originalReadRecord = h.store.readRecord.bind(h.store);
  h.store.readRecord = async (...args) => {
    if (args[0] === 'stateDelta') readCounts.set(args[1], (readCounts.get(args[1]) ?? 0) + 1);
    return originalReadRecord(...args);
  };
  h.context.chat.push(assistant('林岚继续按新的清单逐条核对手稿。'), assistant('用于确认第二楼稳定。'));
  await h.runtime.refreshStatus();
  const callsBeforeNext = cseCalls;
  state = await h.runtime.extractNext();
  assert.ok(cseCalls > callsBeforeNext, '下一楼仍正常进入真实 CSE 请求入口');
  for (const id of ancestorIds) assert.equal(readCounts.get(id) ?? 0, 0, `明确人工 Core 不读取祖先 ${id}`);

  h.context.chat.push(assistant('林岚再次逐条核对新增页码。'), assistant('用于确认第三楼稳定。'));
  await h.runtime.refreshStatus();
  const callsBeforeAnother = cseCalls;
  state = await h.runtime.extractNext();
  assert.ok(cseCalls > callsBeforeAnother, '再下一楼也正常分析');
  for (const id of ancestorIds) assert.equal(readCounts.get(id) ?? 0, 0, `后续独立分析也不读取明确归属的祖先 ${id}`);
  assert.equal(state.cseSubjects.find(item => item.subjectEntityId === userEntityId).core[0].text, '人工逐次修订 5');
});

test('身份投影残留旧成员但当前图已无该实体时，首楼只写实际 canonical 快照', async () => {
  const absentMemberId = '81808080-1111-4111-8111-818080808080';
  const h = runtimeHarness({
    chat: [user('开始'), assistant('目标乙承诺守住入口。'), assistant('用于确认首楼稳定。')],
    extractor: () => ({ jsonData: { summary: '目标乙承诺守住入口。', people: [{ name: '目标乙', presence: 'present' }], commitments: [{ issuer: '目标乙', recipient: '林岚', content: '守住入口' }] } }),
    cse: options => ({ jsonData: { subjects: [{ subject: '目标乙', situational: [{ text: '正在守住入口', visibility: 'observable', reason: '本楼承诺' }] }] } }),
  });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  const reachable = await h.store.readReachable({ mode: 'runtime' });
  const canonicalEntity = reachable.entities.find(entity => entity.displayName === '目标乙' && entity.status !== 'merged');
  assert.ok(canonicalEntity);
  assert.equal(reachable.entities.some(entity => entity.id === absentMemberId), false);
  h.runtime.setIdentityProjection({ identityRedirectsByEntityId: { [absentMemberId]: canonicalEntity.id }, deletedEntityIds: [] });
  state = await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  assert.equal(state.cseFloors[0].status, 'ready');
  const delta = h.backend.records.get(`chat-${CHAT}/v3-state-delta-${state.cseFloors[0].deltaId}`).data;
  assert.equal(delta.subjectSnapshots.some(subject => subject.subjectEntityId === absentMemberId), false, '不存在于 raw 前态的旧成员不得写入空快照');
  assert.ok(delta.subjectSnapshots.some(subject => subject.subjectEntityId === canonicalEntity.id));
});

test('摘要与 CSE 复用目标楼冻结变量快照，宿主后续改值不倒灌且无变量时不增空字段', async () => {
  const schema = { type: 'object', properties: { 裴晚生: { type: 'object' } } };
  const display_data = { 裴晚生: { 情绪: '担忧' } };
  const target = { ...assistant('裴晚生提醒你带伞。'), swipes: ['第一 swipe 不采用。', '裴晚生提醒你带伞。'], swipe_id: 1,
    variables: [{ stat_data: { 裴晚生: { 情绪: '错误 swipe' } }, wrongSwipeOnly: true }, { schema, display_data, stat_data: { 裴晚生: { 情绪: '担忧' } }, ejsSaved: { weather: '雨' } }] };
  const latest = { ...assistant('用于确认上一楼稳定。'), variables: [{ stat_data: { 裴晚生: { 情绪: '最新楼' } }, latestOnly: true }] };
  let capturedExtractorPayload;
  const h = runtimeHarness({
    chat: [user('继续'), target, latest],
    extractor: options => {
      capturedExtractorPayload = JSON.parse(options.taskMessages[0].content).payload;
      target.variables[0].stat_data.裴晚生.情绪 = '事后平静';
      return { jsonData: { summary: '裴晚生担忧用户淋雨并提醒带伞。', people: [{ name: '你', role: 'user' }, { name: '裴晚生' }], commitments: [{ speaker: '裴晚生', targets: ['你'], content: '提醒带伞' }] } };
    },
  });
  const state = await h.runtime.start().then(() => h.runtime.extractNext());
  assert.deepEqual(capturedExtractorPayload.auxiliaryStateSnapshot, { stat_data: { 裴晚生: { 情绪: '担忧' } }, ejsSaved: { weather: '雨' } });
  const stored = h.runtime.getState().floors.find(item => item.floorId === state.floors[0].floorId).memory;
  assert.deepEqual(stored.sourceVariableReference, { schema, display_data, ...capturedExtractorPayload.auxiliaryStateSnapshot });
  const cseRequest = JSON.parse(h.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT).taskMessages[0].content);
  assert.deepEqual(cseRequest.payload.auxiliaryStateSnapshot, capturedExtractorPayload.auxiliaryStateSnapshot);
  assert.equal(cseRequest.payload.evidenceSourceCatalog.some(item => item.source === 'auxiliaryStateSnapshot'), false, '辅助变量不得升级为可引用证据源');
  assert.equal(JSON.stringify(cseRequest.payload).includes('事后平静'), false);

  const without = runtimeHarness();
  await without.runtime.start().then(() => without.runtime.extractNext());
  const requests = without.calls.map(call => JSON.parse(call.taskMessages[0].content));
  assert.ok(requests.every(request => !Object.hasOwn(request.payload, 'auxiliaryStateSnapshot')), '无变量时保持原有 payload 形状');
});

test('CSE 请求仅省略可识别的顶层辅助变量 schema 和同路径重复的显示值', () => {
  const structuralSchema = { type: 'object', properties: { stat_data: { type: 'object', properties: { 甲: { type: 'object' } } } } };
  const original = { stat_data: { 甲: { 心情: '担忧', nested: { schema: { type: 'business' } } } }, schema: structuralSchema,
    initialized_lorebooks: ['当前书'], ejsSaved: { weather: '雨' }, applicationField: { schema: '业务值' } };
  const sourceVariableReference = structuredClone(original);
  const project = snapshot => createCseEnvelope({ floor: floor(FLOOR1, '甲担心天气。'),
    floorMemory: { ...memory(MEMORY1), sourceVariableReference: snapshot }, baseline, currentState: null, trackedSubjects: [entities[1]], entities }).request.payload.auxiliaryStateSnapshot;
  const projected = project(sourceVariableReference);
  assert.deepEqual(projected, { stat_data: original.stat_data, initialized_lorebooks: original.initialized_lorebooks, ejsSaved: original.ejsSaved, applicationField: original.applicationField });
  assert.deepEqual(sourceVariableReference, original, '构造请求不得改写已冻结源变量');

  const stat_data = { 甲: { 心情: '担忧', 标志: false, 数组: [1, '甲'], 空值: null, 物品: {} } };
  const delta_data = { 甲: { 变化: '收伞' } };
  const repeated = { 甲: { ...stat_data.甲, ...delta_data.甲 } };
  assert.deepEqual(project({ stat_data, delta_data, display_data: repeated }), { stat_data, delta_data });
  for (const extra of [{ 标志: 0 }, { 数组: [1] }, { 心情: {} }, { 缺项: null }, { 物品: { 名字: '伞' } }, { 变化: '刚收伞' }]) {
    const snapshot = { stat_data, delta_data, display_data: { 甲: { ...repeated.甲, ...extra } } };
    assert.deepEqual(project(snapshot), snapshot, '只要有独有信息就保留整块显示数据');
  }
  const unknownSchema = { stat_data: { 甲: '保留' }, schema: { type: 'object', properties: [] }, ejsSaved: { schema: '保留' } };
  assert.deepEqual(project(unknownSchema), unknownSchema, '无法识别 properties 结构时原样保留 schema');
  const businessSchema = { profile: { mood: '担忧' }, schema: structuralSchema };
  assert.deepEqual(project(businessSchema), businessSchema, '没有 stat_data 的 schema 可能是业务字段');
  const arraySnapshot = { stat_data: [], schema: structuralSchema };
  assert.deepEqual(project(arraySnapshot), arraySnapshot, 'stat_data 非对象时不省略顶层 schema');
});

test('人工纠正以末 delta 为锚不可变替换，支持增删清空 core、连续多人、冷读与后续 CSE 前态', async () => {
  const h = runtimeHarness({
    cse: options => {
      const request = JSON.parse(options.taskMessages[0].content);
      if (request.payload.canonicalContent.includes('后续楼')) return { jsonData: reviewedCsePacket(options) };
      return { jsonData: { userCoreExtraction: { status: 'traits' }, subjects: [
        { subject: '林岚', additions: { core: [{ text: '谨慎', evidence: [{ source: 'userPersona', quote: '谨慎' }] }] }, situational: [{ text: '记得带伞', visibility: 'private', reason: '收到提醒' }] },
        { subject: '裴晚生', situational: [{ text: '等待回应', visibility: 'observable', reason: '已经提醒' }] },
      ] } };
    },
  });
  h.context.powerUserSettings.persona_description = '调查员林岚，谨慎。';
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  const initialCalls = h.calls.length;
  const initialRoot = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`));
  const initialCheckpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${initialRoot.data.headCheckpointId}`).data;
  const initialDeltaId = initialCheckpoint.producedRefs.stateDeltas.at(-1);
  const initialDeltaKey = `chat-${CHAT}/v3-state-delta-${initialDeltaId}`;
  const initialDelta = structuredClone(h.backend.records.get(initialDeltaKey).data);
  const savedBaseline = h.backend.records.get(`chat-${CHAT}/v3-baseline-${initialRoot.data.baselineId}`).data;
  const initialUser = state.cseSubjects.find(subject => subject.subjectEntityId === savedBaseline.userPersona.entityId);
  const initialChar = state.cseSubjects.find(subject => subject.subjectEntityId === savedBaseline.characterCard.entityId);
  assert.ok(initialUser && initialChar);
  const userEntityId = initialUser.subjectEntityId;
  const charEntityId = initialChar.subjectEntityId;

  const editPayload = (subject, patch = {}) => ({
    expectedCurrentStateId: state.currentStateId,
    expectedCurrentStateFingerprint: state.currentStateFingerprint,
    core: subject.core.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: null })),
    adaptive: subject.adaptive.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
    situational: subject.situational.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
    ...patch,
  });
  const staleReceipt = { id: state.currentStateId, fingerprint: state.currentStateFingerprint };
  state = await h.runtime.correctSubjectState(userEntityId, editPayload(initialUser, {
    core: [],
    adaptive: [{ itemId: null, text: '逐渐信任裴晚生', visibility: 'private', towardEntityId: initialChar.subjectEntityId }],
    situational: [{ itemId: initialUser.situational[0].id, text: '已经收好雨伞', visibility: 'private', towardEntityId: null }, { itemId: null, text: '准备出门', visibility: 'observable', towardEntityId: null }],
  }));
  assert.equal(h.calls.length, initialCalls, '人工保存不得调用模型');
  const correctedUser = state.cseSubjects.find(subject => subject.subjectEntityId === userEntityId);
  assert.deepEqual(correctedUser.core, [], 'manual subject 标记必须允许清空已有 core');
  assert.deepEqual(correctedUser.adaptive.map(item => [item.text, item.towardEntityId, item.origin, item.reason]), [['逐渐信任裴晚生', initialChar.subjectEntityId, 'manual', '用户纠正当前状态']]);
  assert.deepEqual(correctedUser.situational.map(item => item.text), ['已经收好雨伞', '准备出门']);
  let root = h.backend.records.get(`chat-${CHAT}/v3-root`);
  let checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.data.headCheckpointId}`).data;
  let replacement = h.backend.records.get(`chat-${CHAT}/v3-state-delta-${checkpoint.producedRefs.stateDeltas.at(-1)}`).data;
  assert.equal(replacement.supersedes, initialDeltaId);
  assert.equal(replacement.previousCurrentStateId, initialDelta.previousCurrentStateId, '替代 delta 必须保留原锚前态引用');
  assert.deepEqual(replacement.source.manualSubjectEntityIds, [userEntityId]);
  const oldCharItem = initialDelta.subjectSnapshots.find(subject => subject.subjectEntityId === initialChar.subjectEntityId).situational[0];
  const rebasedCharItem = replacement.subjectSnapshots.find(subject => subject.subjectEntityId === initialChar.subjectEntityId).situational[0];
  assert.equal(rebasedCharItem.id, oldCharItem.id, '纠正一人不得改写同楼其他人物的已存状态项');
  assert.equal(rebasedCharItem.sourceDeltaId, oldCharItem.sourceDeltaId, '旧 sourceDeltaId 作为历史出处保留');
  assert.deepEqual(h.backend.records.get(initialDeltaKey).data, initialDelta, '旧 delta 不得被原地修改');

  const currentChar = state.cseSubjects.find(subject => subject.subjectEntityId === initialChar.subjectEntityId);
  const firstManualUserItemId = correctedUser.adaptive[0].id;
  state = await h.runtime.correctSubjectState(initialChar.subjectEntityId, editPayload(currentChar, {
    core: [{ itemId: null, text: '克制负责', visibility: 'authorial', towardEntityId: null }],
    situational: [],
  }));
  assert.deepEqual(state.cseSubjects.find(subject => subject.subjectEntityId === userEntityId).adaptive.map(item => item.text), ['逐渐信任裴晚生'], '连续修正另一人物必须保留此前人工状态');
  assert.deepEqual(state.cseSubjects.find(subject => subject.subjectEntityId === initialChar.subjectEntityId).core.map(item => item.text), ['克制负责']);
  checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${h.backend.records.get(`chat-${CHAT}/v3-root`).data.headCheckpointId}`).data;
  replacement = h.backend.records.get(`chat-${CHAT}/v3-state-delta-${checkpoint.producedRefs.stateDeltas.at(-1)}`).data;
  assert.deepEqual(new Set(replacement.source.manualSubjectEntityIds), new Set([userEntityId, initialChar.subjectEntityId]));
  const twiceRebasedUserItem = replacement.subjectSnapshots.find(subject => subject.subjectEntityId === userEntityId).adaptive[0];
  assert.equal(twiceRebasedUserItem.id, firstManualUserItemId, '连续修正另一人物不得改写已固定的人工条目');

  const withCore = state.cseSubjects.find(subject => subject.subjectEntityId === initialChar.subjectEntityId);
  state = await h.runtime.correctSubjectState(initialChar.subjectEntityId, editPayload(withCore, { core: [] }));
  assert.deepEqual(state.cseSubjects.find(subject => subject.subjectEntityId === initialChar.subjectEntityId).core, [], '重复人工修正仍须允许清空 core');
  const rootPutsBeforeNoop = h.backend.getRootPuts();
  const noChangeSubject = state.cseSubjects.find(subject => subject.subjectEntityId === userEntityId);
  state = await h.runtime.correctSubjectState(userEntityId, editPayload(noChangeSubject));
  assert.equal(h.backend.getRootPuts(), rootPutsBeforeNoop, '同内容保存不得写新 root');

  await h.runtime.correctSubjectState(userEntityId, { ...editPayload(noChangeSubject), expectedCurrentStateId: staleReceipt.id, expectedCurrentStateFingerprint: staleReceipt.fingerprint });
  assert.equal(h.backend.getRootPuts(), rootPutsBeforeNoop, '整图见证过期但实际内容未改时保存为无变化');

  const cold = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat });
  state = await cold.runtime.start();
  assert.deepEqual(state.cseSubjects.find(subject => subject.subjectEntityId === userEntityId).adaptive.map(item => item.text), ['逐渐信任裴晚生']);
  assert.deepEqual(state.cseSubjects.find(subject => subject.subjectEntityId === initialChar.subjectEntityId).core, []);
  h.context.chat.push(assistant('后续楼用于读取人工纠正前态。'), assistant('确认后续楼稳定。'));
  await h.runtime.refreshStatus();
  await h.runtime.extractNext();
  const nextRequest = JSON.parse(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).at(-1).taskMessages[0].content);
  assert.ok(nextRequest.payload.previousState.some(subject => subject.subject === '林岚' && subject.ownState.adaptive.some(item => item.text === '逐渐信任裴晚生')), '后续模型分析必须读取人工纠正后的前态');
  assert.ok(nextRequest.payload.previousState.some(subject => subject.subject === '林岚' && subject.coreUserEdited === true && subject.ownState.core.length === 0), '人工清空 Core 后也必须继续标记为用户已编辑，不能被旧 baseline 自动补回');
  assert.equal(h.backend.records.get(`chat-${CHAT}/v3-root`).revision > initialRoot.revision, true);
});

test('旧 CSE load 的重放迟到时不得覆盖已经成功提交的人工长期倾向', async () => {
  const h = runtimeHarness({
    cse: options => ({ jsonData: { subjects: [{ subject: '林岚', adaptive: [{ text: '旧长期倾向', visibility: 'private', reason: '既有表现' }] }] } }),
  });
  await h.runtime.start().then(() => h.runtime.extractNext());
  const oldGraph = await h.store.readReachable({ mode: 'runtime' });
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } });
  const cseRuntime = createCseRuntime({
    store: h.store,
    hostAdapter,
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }),
    now: () => new Date(NOW),
    newUuid: uuidFactory(),
    logger: { warn() {} },
  });
  await cseRuntime.load(oldGraph);
  const initial = cseRuntime.getState();
  const subject = initial.cseSubjects.find(item => item.subjectEntityId === oldGraph.baseline.userPersona.entityId);
  assert.deepEqual(subject.adaptive.map(item => item.text), ['旧长期倾向']);
  const historicalRecord = initial.cseFloors.find(item => item.deltaId)?.record;
  assert.ok(historicalRecord);
  assert.strictEqual(cseRuntime.getState().cseFloors.find(item => item.deltaId)?.record, historicalRecord,
    '同一reachable与身份投影复用不可变历史记录对象');

  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const realCrypto = globalThis.crypto;
  const realDigest = realCrypto.subtle.digest.bind(realCrypto.subtle);
  let releaseReplay;
  let markReplayStarted;
  const replayStarted = new Promise(resolve => { markReplayStarted = resolve; });
  const replayGate = new Promise(resolve => { releaseReplay = resolve; });
  let gateNextDigest = true;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, enumerable: true, value: {
    subtle: { digest: async (...args) => { if (gateNextDigest) { gateNextDigest = false; markReplayStarted(); await replayGate; } return realDigest(...args); } },
  } });
  let afterLateLoad;
  try {
    const staleLoad = cseRuntime.load(oldGraph);
    await replayStarted;
    const saved = await cseRuntime.correctSubjectState({
      subjectEntityId: subject.subjectEntityId,
      expectedCurrentStateId: initial.currentStateId,
      expectedCurrentStateFingerprint: initial.currentStateFingerprint,
      core: subject.core.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: null })),
      adaptive: subject.adaptive.map(item => ({ itemId: item.id, text: '新长期倾向', visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
      situational: subject.situational.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
    });
    assert.notStrictEqual(saved.cseFloors.find(item => item.deltaId)?.record, historicalRecord,
      '图身份变化后历史投影按新reachable重建');
    assert.deepEqual(saved.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId).adaptive.map(item => item.text), ['新长期倾向']);
    releaseReplay();
    await staleLoad;
    afterLateLoad = cseRuntime.getState();
  } finally {
    releaseReplay();
    Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
  }
  assert.deepEqual(afterLateLoad.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId).adaptive.map(item => item.text), ['新长期倾向']);
});

test('CSE root耐久后重放期间失效，不向外层回传旧epoch图', async () => {
  const h = runtimeHarness({ chat: [user('开始'), assistant('第一楼。'), user('确认一'), assistant('第二楼。'), user('确认二')],
    cse: options => ({ jsonData: reviewedCsePacket(options) }) });
  await h.runtime.start();
  await h.runtime.extractNext();
  const [, second] = h.runtime.getState().floors;
  await h.runtime.extractFloor(second.floorId, { analyzeState: false });
  const graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas.length, 1);

  let gateNextDigest = false, releaseReplay, markReplayStarted, callbacks = 0;
  const replayStarted = new Promise(resolve => { markReplayStarted = resolve; });
  const replayGate = new Promise(resolve => { releaseReplay = resolve; });
  const wrappedStore = {
    ...h.store,
    async commitRoot(...args) {
      const result = await h.store.commitRoot(...args);
      if (result.status === 'saved' && result.reachable?.stateDeltas?.length > graph.stateDeltas.length) gateNextDigest = true;
      return result;
    },
  };
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => h.context } } });
  const runtime = createCseRuntime({ store: wrappedStore, hostAdapter,
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }),
    onGraphCommitted: () => { callbacks += 1; }, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  await runtime.load(graph);

  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const realCrypto = globalThis.crypto;
  const realDigest = realCrypto.subtle.digest.bind(realCrypto.subtle);
  Object.defineProperty(globalThis, 'crypto', { configurable: true, enumerable: true, value: {
    subtle: { digest: async (...args) => {
      if (gateNextDigest) { gateNextDigest = false; markReplayStarted(); await replayGate; }
      return realDigest(...args);
    } },
  } });
  try {
    const running = runtime.analyzeFloor(second.floorId);
    await replayStarted;
    runtime.invalidate();
    releaseReplay();
    await running;
  } finally {
    releaseReplay();
    Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
  }
  assert.equal(callbacks, 0, '失效重放不得向外层memory runtime回灌旧图');
  assert.equal((await h.store.readReachable({ mode: 'runtime' })).stateDeltas.length, 2, 'root已耐久的CSE仍保留给后续冷读');
});

test('原目标CSE在当前视图切换后仍向失败记录回调原图成功清理或失败落账', async () => {
  for (const outcome of ['success', 'failure']) {
    let taskStartedResolve, releaseTaskResolve;
    const taskStarted = new Promise(resolve => { taskStartedResolve = resolve; });
    const taskGate = new Promise(resolve => { releaseTaskResolve = resolve; });
    const h = runtimeHarness();
    await h.runtime.start();
    await h.runtime.extractNext();
    const original = await h.store.readReachable({ mode: 'runtime' });
    const floor = original.floors.at(-1), memory = original.floorMemories.find(item => item.floorId === floor.id);
    const memoryKey = `chat-${CHAT}/v3-floor-memory-${memory.id}`;
    const memoryEnvelope = h.backend.records.get(memoryKey);
    delete memoryEnvelope.data.sourceStoryClockSignature;
    h.backend.records.set(memoryKey, memoryEnvelope);
    const runKey = `chat-${CHAT}/v3-run-${original.run.id}`;
    const runEnvelope = h.backend.records.get(runKey);
    const provenance = runEnvelope?.data?.diagnostics?.floorProvenance?.[floor.id];
    if (provenance) delete provenance.storyClockSignature;

    const targetIdentity = { hostChatId: h.context.chatId, chatId: CHAT, characterLocator: 'character.png', personaLocator: 'persona.png' };
    let visibleIdentity = targetIdentity;
    const callbacks = [];
    const runtime = createCseRuntime({
      store: h.store,
      storeForIdentity: identity => h.store.forIdentity(identity),
      captureBusinessIdentity: () => visibleIdentity,
      hostAdapter: h.hostAdapter,
      generateAnalysisTask: async options => {
        taskStartedResolve();
        await taskGate;
        if (outcome === 'failure') throw Object.assign(new Error('离线用例故意失败'), { code: 'TEST_CSE_FAILURE' });
        return { jsonData: reviewedCsePacket(options) };
      },
      onFailureHint: (value, floorId, failure) => callbacks.push({ chatId: value.root.chatId, floorId, failure }),
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} },
    });
    const oldGraph = await h.store.readReachable({ mode: 'runtime' });
    await runtime.load(oldGraph);
    const running = runtime.analyzeFloor(floor.id, { replaceExisting: true });
    await taskStarted;
    visibleIdentity = { ...targetIdentity, hostChatId: 'later-host-chat', chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
    h.context.chatId = visibleIdentity.hostChatId;
    h.context.chatMetadata.qianqianjie.chatId = visibleIdentity.chatId;
    runtime.clearView();
    releaseTaskResolve();
    await running;
    assert.equal(callbacks.length, 1, `${outcome} 原目标回调必须完成`);
    assert.equal(callbacks[0].chatId, CHAT, `${outcome} 回调使用原目标图`);
    assert.equal(callbacks[0].floorId, floor.id);
    assert.equal(callbacks[0].failure?.phase ?? null, outcome === 'failure' ? 'retryableError' : null);
  }
});

test('人工纠正可追加末 delta 未携带主体，并识别情境对象的无变、改向与清空', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲在场。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const compiled = await compileCseResponse({
    response: { subjects: [{ subject: '甲', situational: [{ text: '正在观察', visibility: 'observable', reason: '正文' }] }] },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '13131313-1313-4131-8131-131313131313',
  });
  assert.equal(compiled.delta.subjectSnapshots.some(subject => subject.subjectEntityId === B), false);
  const currentState = {
    subjects: [
      ...compiled.delta.subjectSnapshots.map(subject => ({ subjectEntityId: subject.subjectEntityId, core: subject.core, adaptive: subject.adaptive, situational: subject.situational })),
      { subjectEntityId: B, core: [], adaptive: [], situational: [] },
    ],
  };
  const corrected = await createManualCseCorrection({
    anchorDelta: compiled.delta,
    currentState,
    subjectEntityId: B,
    edits: { core: [], adaptive: [], situational: [{ itemId: null, text: '等待甲的决定', visibility: 'private', towardEntityId: A }] },
    allowedTowardEntityIds: [A, B],
    deltaId: '14141414-1414-4141-8141-141414141414',
    now: NOW,
  });
  assert.equal(corrected.status, 'ready');
  assert.equal(corrected.delta.subjectSnapshots.at(-1).subjectEntityId, B);
  assert.deepEqual(corrected.delta.source.manualSubjectEntityIds, [B]);
  assert.equal(corrected.delta.source.manualCoreSubjectEntityIds, undefined, 'Core 原本为空且只改情境时不得记录成人工清空');
  const replayed = await replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: [floor(FLOOR1, '甲在场。')],
    floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }],
    stateDeltas: [corrected.delta],
    now: NOW,
  });
  const replayedB = replayed.subjects.find(subject => subject.subjectEntityId === B);
  assert.deepEqual(replayedB.situational.map(item => [item.text, item.towardEntityId]), [['等待甲的决定', A]]);
  const sameEdits = { core: [], adaptive: [], situational: replayedB.situational.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId })) };
  const unchanged = await createManualCseCorrection({ anchorDelta: corrected.delta, currentState: replayed, subjectEntityId: B, edits: sameEdits, allowedTowardEntityIds: [A, B], deltaId: '15151515-1414-4141-8141-141414141414', now: NOW });
  assert.equal(unchanged.status, 'unchanged', '情境对象未变时不得误建人工 delta');
  const redirected = await createManualCseCorrection({ anchorDelta: corrected.delta, currentState: replayed, subjectEntityId: B, edits: { ...sameEdits, situational: [{ ...sameEdits.situational[0], towardEntityId: B }] }, allowedTowardEntityIds: [A, B], deltaId: '16161616-1414-4141-8141-141414141414', now: NOW });
  const redirectedB = redirected.delta.subjectSnapshots.find(subject => subject.subjectEntityId === B);
  assert.equal(redirectedB.situational[0].towardEntityId, B, '只改同一文字的对象也必须形成变更');
  const redirectedCurrent = { ...replayed, subjects: replayed.subjects.map(subject => subject.subjectEntityId === B ? redirectedB : subject) };
  const cleared = await createManualCseCorrection({ anchorDelta: redirected.delta, currentState: redirectedCurrent, subjectEntityId: B, edits: { ...sameEdits, situational: [{ itemId: redirectedB.situational[0].id, text: '等待甲的决定', visibility: 'private', towardEntityId: null }] }, allowedTowardEntityIds: [A, B], deltaId: '17171717-1414-4141-8141-141414141414', now: NOW });
  assert.equal(cleared.status, 'ready'); assert.equal(cleared.delta.subjectSnapshots.find(subject => subject.subjectEntityId === B).situational[0].towardEntityId, null, '清空对象必须持久化为 null');
});

test('NPC身份简介相同项去重、冲突只隔离简介而保留本轮结果', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '乙继续处理作者事实。'), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: [entities[2]], entities,
    identityBriefTargets: [{ entityId: B, name: '乙', labels: ['乙', 'B'], identityBrief: null }] });
  const targetKey = envelope.scope.identityBriefBindings[0].key;
  const update = { targetKey, identityBrief: '作者事实中的稳定身份。', evidence: [{ source: 'worldbook:1', quote: '作者事实' }] };
  const duplicate = await compileCseResponse({ response: { ...reviewedCsePacket(envelope), identityBriefUpdates: [update, structuredClone(update)] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '18181818-1111-4111-8111-181818181818' });
  assert.equal(duplicate.delta.noMaterialChange, true);
  assert.deepEqual(duplicate.identityBriefUpdates.map(({ entityId, identityBrief }) => ({ entityId, identityBrief })), [{ entityId: B, identityBrief: '作者事实中的稳定身份。' }], '同目标同简介只生成一项更新');

  const conflict = await compileCseResponse({ response: { ...reviewedCsePacket(envelope), identityBriefUpdates: [update,
    { ...update, identityBrief: '相冲突的另一简介。' }, { targetKey: 'unknown-target', identityBrief: '不应写入。' },
    { ...update, identityBrief: '引文无效的简介。', evidence: [{ source: 'worldbook:1', quote: '不存在于来源中的话' }] }] }, envelope, previousCurrentState: null, now: NOW,
  deltaId: '19191919-1111-4111-8111-191919191919' });
  assert.equal(conflict.delta.noMaterialChange, true, '简介冲突不使可识别的 CSE 结果失败');
  assert.deepEqual(conflict.identityBriefUpdates, [], '含义冲突时不猜选其中一条');
  assert.ok(conflict.isolated.some(item => item.code === 'V3_CSE_IDENTITY_BRIEF_TARGET_AMBIGUOUS'));
  assert.ok(conflict.isolated.some(item => item.code === 'V3_CSE_IDENTITY_BRIEF_TARGET_UNBOUND'));
  assert.equal(conflict.delta.source.isolationSummary, undefined, '简介引用问题只进入本次运行诊断，不污染状态增量隔离摘要');
  assert.ok(conflict.isolated.some(item => item.code === 'V3_CSE_EVIDENCE_UNLOCATED'));
});

test('NPC简介坏引用、未知目标或缺字段不丢状态结果，正文与角色卡证据可用', async () => {
  const compile = async ({ name = '乙', entity = entities[2], content, baseline: sourceBaseline = baseline, existingBrief = null, updates }) => {
    const quotedState = `${name}正在核对资料。`;
    const envelope = createCseEnvelope({ floor: floor(FLOOR1, content), floorMemory: memory(MEMORY1), baseline: sourceBaseline,
      currentState: null, trackedSubjects: [entity], entities,
      identityBriefTargets: [{ entityId: entity.id, name, labels: [name], identityBrief: existingBrief }] });
    const targetKey = envelope.scope.identityBriefBindings[0].key;
    const response = { subjects: [{ subject: name, situational: { self: [{ text: '正在核对资料', visibility: 'observable', reason: '正文描述当前动作', evidence: [{ source: 'canonicalContent', quote: quotedState }] }], relations: [] } }],
      ...(updates === undefined ? {} : { identityBriefUpdates: updates(targetKey) }) };
    const result = await compileCseResponse({ response, envelope, previousCurrentState: null, now: NOW, deltaId: uuidFactory()() });
    assert.equal(result.delta.noMaterialChange, false, '有效情境状态应正常保留');
    assert.ok(result.delta.subjectSnapshots.find(subject => subject.subjectEntityId === entity.id)?.situational.some(item => item.text === '正在核对资料'));
    return { result, targetKey, entity };
  };
  const body = await compile({ content: '乙是林岚的同事。乙正在核对资料。', updates: key => [{ targetKey: key, identityBrief: '林岚的同事。', evidence: [{ source: 'canonicalContent', quote: '乙是林岚的同事' }] }] });
  assert.deepEqual(body.result.identityBriefUpdates.map(({ entityId, identityBrief }) => ({ entityId, identityBrief })), [{ entityId: B, identityBrief: '林岚的同事。' }], '正文明确身份可成为简介证据');

  const cardBaseline = { ...baseline, characterCard: { ...baseline.characterCard, description: '乙是北城图书馆管理员。' } };
  const card = await compile({ name: '乙', entity: entities[2], content: '乙正在核对资料。', baseline: cardBaseline,
    updates: key => [{ targetKey: key, identityBrief: '北城图书馆管理员。', evidence: [{ source: 'characterCard', quote: '乙是北城图书馆管理员' }] }] });
  assert.deepEqual(card.result.identityBriefUpdates.map(({ entityId, identityBrief }) => ({ entityId, identityBrief })), [{ entityId: B, identityBrief: '北城图书馆管理员。' }], '角色卡明确描述另一NPC时可成为简介证据');

  const roleBaseline = { ...baseline, userPersona: { ...baseline.userPersona, entityId: B } };
  const protectedRoles = createCseEnvelope({ floor: floor(FLOOR1, '甲与乙正在核对资料。'), floorMemory: memory(MEMORY1), baseline: roleBaseline,
    currentState: null, trackedSubjects: [entities[1], entities[2]], entities,
    identityBriefTargets: [
      { entityId: A, name: '甲', labels: ['甲'] },
      { entityId: B, name: '乙', labels: ['乙'] },
    ] });
  assert.deepEqual(protectedRoles.request.payload.identityBriefTargets ?? [], [], 'baseline 两个主角色即使 specialRole 为 none，也不得进入 NPC 简介目标');
  assert.deepEqual(protectedRoles.scope.identityBriefBindings, [], '主角色不能获得可写的 NPC 简介绑定');

  const invalidCases = [
    ['唯一坏引用', '乙正在核对资料。', null, key => [{ targetKey: key, identityBrief: '无效简介。', evidence: [{ source: 'canonicalContent', quote: '正文没有这句话' }] }], 'V3_CSE_EVIDENCE_UNLOCATED'],
    ['未知目标', '乙正在核对资料。', null, () => [{ targetKey: 'unknown-target', identityBrief: '不应保存。', evidence: [{ source: 'canonicalContent', quote: '乙正在核对资料' }] }], 'V3_CSE_IDENTITY_BRIEF_TARGET_UNBOUND'],
    ['缺少简介字段', '乙正在核对资料。', null, key => [{ targetKey: key, evidence: [{ source: 'canonicalContent', quote: '乙正在核对资料' }] }], 'V3_CSE_IDENTITY_BRIEF_INVALID'],
  ];
  for (const [label, content, existingBrief, updates, expectedCode] of invalidCases) {
    const { result } = await compile({ content, existingBrief, updates });
    assert.deepEqual(result.identityBriefUpdates, [], `${label}不得写入简介`);
    if (expectedCode) assert.ok(result.isolated.some(item => item.code === expectedCode), `${label}应保留在运行诊断中`);
    assert.equal(result.delta.source.isolationSummary, undefined, `${label}不能改变状态增量的隔离摘要`);
  }
});

test('合并身份人工纠正只替换目标组并保留其他人物，legacy 锚也能用成员 manual 标记清空旧 Core', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '三人各自留下状态。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: entities, entities });
  const anchor = await compileCseResponse({
    response: { subjects: [
      { subject: '甲', core: [{ text: '旧甲核心', visibility: 'authorial', reason: '旧设定' }], adaptive: [{ text: '旧甲模式', toward: '乙', visibility: 'private', reason: '旧经历' }] },
      { subject: '乙', situational: [{ text: '乙在等待', visibility: 'observable', reason: '本楼' }] },
      { subject: '林岚', situational: [{ text: '林岚在观察', visibility: 'private', reason: '本楼' }] },
    ] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '18171717-1414-4141-8141-181717171717',
  });
  const rawCurrent = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '三人各自留下状态。')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }], stateDeltas: [anchor.delta], now: NOW });
  const projection = { identityRedirectsByEntityId: { [A]: B }, deletedEntityIds: [] };
  const projected = projectCseStateIdentityReferences(rawCurrent, projection);
  const currentB = projected.subjects.find(subject => subject.subjectEntityId === B);
  const otherSnapshot = structuredClone(anchor.delta.subjectSnapshots.find(subject => subject.subjectEntityId === USER));
  const otherChanges = structuredClone(anchor.delta.fixedChanges.find(subject => subject.subjectEntityId === USER));
  const correction = await createManualCseCorrection({
    anchorDelta: anchor.delta,
    currentState: projected,
    subjectEntityId: B,
    subjectMemberEntityIds: [B, A],
    edits: {
      core: [],
      adaptive: currentB.adaptive.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId })),
      situational: [{ itemId: currentB.situational[0].id, text: '乙已结束等待', visibility: currentB.situational[0].visibility, towardEntityId: null }],
    },
    allowedTowardEntityIds: [B, USER],
    deltaId: '19171717-1414-4141-8141-191717171717',
    now: NOW,
  });
  assert.deepEqual(correction.delta.subjectSnapshots.find(subject => subject.subjectEntityId === USER), otherSnapshot);
  assert.deepEqual(correction.delta.fixedChanges.find(subject => subject.subjectEntityId === USER), otherChanges);
  assert.deepEqual(correction.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A).core, []);
  assert.deepEqual(correction.delta.subjectSnapshots.find(subject => subject.subjectEntityId === B).core, []);
  assert.deepEqual(new Set(correction.delta.source.manualSubjectEntityIds), new Set([A, B]));
  assert.equal(correction.delta.fixedChanges.some(subject => subject.subjectEntityId === A), false);

  const legacyEnvelope = createCseEnvelope({
    floor: floor(FLOOR2, '乙沿用合并前的状态。'), floorMemory: { ...memory(MEMORY2), floorId: FLOOR2 }, baseline,
    currentState: projected, trackedSubjects: [entities[2]], entities,
    identityMemberEntityIdsBySubject: { [B]: [B, A] },
  });
  const secondAnchor = await compileCseResponse({
    response: reviewedCsePacket(legacyEnvelope), envelope: legacyEnvelope, previousCurrentState: projected,
    now: NOW, deltaId: '20202020-1414-4141-8141-202020202020',
  });
  const legacyAnchor = structuredClone(secondAnchor.delta);
  delete legacyAnchor.source.calibrationVersion;
  const legacyCorrection = await createManualCseCorrection({
    anchorDelta: legacyAnchor,
    currentState: projected,
    subjectEntityId: B,
    subjectMemberEntityIds: [B, A],
    edits: {
      core: [],
      adaptive: currentB.adaptive.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId })),
      situational: [{ itemId: currentB.situational[0].id, text: 'legacy 人工结束等待', visibility: currentB.situational[0].visibility, towardEntityId: null }],
    },
    allowedTowardEntityIds: [B, USER],
    deltaId: '20271717-1414-4141-8141-202717171717',
    now: NOW,
  });
  assert.equal(legacyCorrection.delta.source.calibrationVersion, undefined);
  assert.deepEqual(new Set(legacyCorrection.delta.source.manualSubjectEntityIds), new Set([A, B]));
  const legacyFloors = [floor(FLOOR1, '三人各自留下状态。'), floor(FLOOR2, '乙沿用合并前的状态。')];
  const legacyMemories = [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }];
  const legacyReplayed = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: legacyFloors, floorMemories: legacyMemories, stateDeltas: [anchor.delta, legacyCorrection.delta], now: NOW });
  assert.deepEqual(legacyReplayed.subjects.find(subject => subject.subjectEntityId === A).core, []);
  assert.deepEqual(projectCseStateIdentityReferences(legacyReplayed, projection).subjects.find(subject => subject.subjectEntityId === B).core, []);
  const missingManualMarker = structuredClone(legacyCorrection.delta);
  delete missingManualMarker.source.manualSubjectEntityIds;
  const withoutMarker = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: legacyFloors, floorMemories: legacyMemories, stateDeltas: [anchor.delta, missingManualMarker], now: NOW });
  assert.deepEqual(projectCseStateIdentityReferences(withoutMarker, projection).subjects.find(subject => subject.subjectEntityId === B).core.map(item => item.text), ['旧甲核心'], '两楼重放必须真实依赖 legacy 成员人工标记完成 Core 清空');
});

test('重算早期楼的候选计数只看截至目标楼，目标前与本楼累计有效而未来人物不倒灌', async () => {
  const requests = [];
  const h = runtimeHarness({
    chat: [
      user('继续'),
      assistant('第一楼，无新人物。'),
      assistant('第二楼，乙第一次出现。'),
      assistant('第三楼，乙再次出现。'),
      assistant('第四楼，丙第一次出现。'),
      assistant('第五楼，丙再次出现。'),
      assistant('第六楼，用于确认第五楼稳定。'),
    ],
    extractor: options => {
      const content = JSON.parse(options.taskMessages[0].content).payload.canonicalContent;
      const people = content.includes('乙') ? [{ name: '乙', presence: 'present' }]
        : content.includes('丙') ? [{ name: '丙', presence: 'present' }] : [];
      return { jsonData: { summary: content, people }, taskMetadata: { source: 'test', sourceLabel: '测试 API', model: 'mock' } };
    },
    cse: options => {
      const request = JSON.parse(options.taskMessages[0].content);
      requests.push({ content: request.payload.canonicalContent, names: request.payload.trackedSubjects.map(item => item.name) });
      return { jsonData: reviewedCsePacket(options) };
    },
  });
  await h.runtime.start();
  let state;
  for (let index = 0; index < 5; index += 1) state = await h.runtime.extractNext();
  const third = state.floors.find(item => item.assistantSeq === 3);
  assert.ok(third);
  const initialThird = requests.find(item => item.content.includes('第三楼'));
  assert.deepEqual(initialThird.names.sort(), ['乙', '林岚'].sort(), '目标前一次加本楼一次应达到重复候选阈值');

  await h.runtime.retryStateAnalysis(third.floorId);
  const retriedThird = requests.at(-1);
  assert.match(retriedThird.content, /第三楼/);
  assert.deepEqual(retriedThird.names.sort(), ['乙', '林岚'].sort(), '目标后的丙即使出现两次也不得倒灌到第三楼候选');
});

test('每次显式重算都按当次整本排除构建新 CSE 请求；全排除、解除和旧 baseline 恢复均不改 baseline 指纹', async () => {
  let excluded = new Set();
  const h = runtimeHarness({
    chatWorldInfo: ['聊天书'],
    filterWorldInfoSources: sources => sources.filter(source => !excluded.has(source.sourceName)),
  });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  const floorId = state.floors[0].floorId;
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const baselineRecord = h.backend.records.get(`chat-${CHAT}/v3-baseline-${root.baselineId}`).data;
  const baselineBefore = structuredClone(baselineRecord);
  const cseRequests = () => h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).map(call => JSON.parse(call.taskMessages[0].content));
  assert.deepEqual(cseRequests().at(-1).payload.relevantBaseline.worldInfo.map(source => source.source), ['当前书', '聊天书']);

  excluded = new Set(['当前书']);
  state = await h.runtime.retryStateAnalysis(floorId);
  assert.deepEqual(cseRequests().at(-1).payload.relevantBaseline.worldInfo.map(source => source.source), ['聊天书']);

  excluded = new Set(['当前书', '聊天书']);
  state = await h.runtime.retryStateAnalysis(floorId);
  assert.deepEqual(cseRequests().at(-1).payload.relevantBaseline.worldInfo, []);

  excluded = new Set();
  state = await h.runtime.retryStateAnalysis(floorId);
  assert.deepEqual(cseRequests().at(-1).payload.relevantBaseline.worldInfo.map(source => source.source), ['当前书', '聊天书']);
  assert.equal(cseRequests().length, 4, '每次重算都真实发起一次新模型请求，不复用旧请求');
  assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-baseline-${root.baselineId}`).data, baselineBefore);
  assert.equal(state.cseReady, true);
});

test('createCseEnvelope 只替换本次请求的世界书视图，默认调用仍兼容 baseline 全量来源', () => {
  const filtered = baseline.worldInfoSources.slice(0, 0);
  const filteredEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '正文'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities, worldInfoSources: filtered });
  const defaultEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '正文'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities });
  assert.deepEqual(filteredEnvelope.request.payload.relevantBaseline.worldInfo, []);
  assert.deepEqual(defaultEnvelope.request.payload.relevantBaseline.worldInfo.map(source => source.source), ['世界']);
  assert.deepEqual(baseline.worldInfoSources.map(source => source.sourceName), ['世界']);
  const sources = ['甲习惯早起。', '乙不喜欢早起。'].map(content => ({ sourceName: '世界', activated: true, content }));
  const make = worldInfoSources => createCseEnvelope({ floor: floor(FLOOR1, '正文'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities, worldInfoSources });
  const same = make(sources);
  const sent = JSON.parse(serializeCseRequest(same)).payload.relevantBaseline;
  assert.deepEqual(sent.worldInfoDefaults, { source: '世界', activated: true });
  assert.deepEqual(sent.worldInfo.map(row => ({ ...sent.worldInfoDefaults, ...row })), same.request.payload.relevantBaseline.worldInfo);
  assert.deepEqual(sent.worldInfo.map(row => row.evidenceSource), ['worldbook:1', 'worldbook:2']);
  const mixed = make([sources[0], { ...sources[1], activated: false }]);
  assert.deepEqual(JSON.parse(serializeCseRequest(mixed)).payload.relevantBaseline.worldInfo, mixed.request.payload.relevantBaseline.worldInfo);
});

test('作者注释进入最新请求与证据目录，但不能单独作为 Core 新增依据', async () => {
  const requestSources = {
    userPersona: { ...baseline.userPersona, description: '最新用户设定' },
    characterCard: { ...baseline.characterCard, description: '最新角色设定' },
    worldInfoSources: [],
    authorNote: { content: '后续写作时让甲更加果断。' },
    fingerprint: 'sha256:source-snapshot',
  };
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲停在门前。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities, requestSources });
  assert.equal(envelope.request.payload.relevantBaseline.userPersona.description, '最新用户设定');
  assert.equal(envelope.request.payload.relevantBaseline.authorNote.content, requestSources.authorNote.content);
  assert.ok(envelope.request.payload.evidenceSourceCatalog.some(item => item.source === 'authorNote' && item.kind === 'authorialReference'));
  assert.equal(envelope.scope.sourceSnapshotFingerprint, requestSources.fingerprint);
  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '甲', additions: { core: [{ text: '性格果断', evidence: [{ source: 'authorNote', quote: '让甲更加果断' }] }] } }] },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '90909090-1111-4111-8111-909090909090',
  }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');

  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '甲', core: [{ text: '性格果断', evidence: [{ source: 'authorNote', quote: '让甲更加果断' }] }] }] },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '91919191-1111-4111-8111-919191919191',
  }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED', '旧 direct Core 也不得绕过 authorNote 证据边界');

  const groundedDirect = await compileCseResponse({
    response: { subjects: [{ subject: '甲', core: [{ text: '遵循最新角色设定', evidence: [{ source: 'characterCard', quote: '最新角色设定' }] }] }] },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '92929292-1111-4111-8111-929292929292',
  });
  assert.deepEqual(groundedDirect.delta.subjectSnapshots[0].core.map(item => item.text), ['遵循最新角色设定'], '作者注释存在时，有其他明确作者设定证据的旧 direct Core 仍可兼容');
});

test('多人角色卡只按其明确描述的人物归属提供 Core 与 Adaptive 证据', async () => {
  const cardText = '甲做事仔细。乙性格沉稳，遇事先核对。';
  const requestSources = {
    userPersona: { ...baseline.userPersona, description: '林岚本人重视核实事实。' },
    characterCard: { ...baseline.characterCard, name: '多人场景', description: cardText, personality: '', scenario: '' },
    worldInfoSources: [], authorNote: { content: '' }, fingerprint: 'sha256:multi-person-card',
  };
  const envelopeFor = (trackedSubjects, coreUserEditedSubjectEntityIds = []) => createCseEnvelope({
    floor: floor(FLOOR1, '乙正在检查资料。'), floorMemory: memory(MEMORY1), baseline, currentState: null,
    trackedSubjects, entities, requestSources, coreUserEditedSubjectEntityIds,
  });
  const multiEnvelope = envelopeFor([entities[2]]);
  assert.equal(multiEnvelope.scope.evidenceSources.filter(item => item.source === 'characterCard').length, 1, '同一张卡仍作为一个共享来源传入');
  const cardCatalog = multiEnvelope.request.payload.evidenceSourceCatalog.find(item => item.source === 'characterCard');
  assert.equal(cardCatalog.subject, undefined, '多人卡不能把整份作者材料固定归给卡名人物');
  assert.equal(cardCatalog.subjectScope, '按来源原文明确描述的人物');
  assert.match(CSE_SYSTEM_PROMPT, /characterCard 和 worldbook 是可能包含多个人物设定的作者材料.*按来源原文明确描述的人物判断归属/s);
  assert.match(CSE_SYSTEM_PROMPT, /userPersona 只支持用户本人/);

  const multi = await compileCseResponse({
    response: { subjects: [{ subject: '乙', additions: {
      core: [{ text: '性格沉稳', evidence: [{ source: 'characterCard', quote: '乙性格沉稳' }] }],
      adaptive: [{ text: '遇事会先核对', evidence: [{ source: 'characterCard', quote: '遇事先核对' }] }],
    } }] },
    envelope: multiEnvelope, previousCurrentState: null, now: NOW, deltaId: '82828282-1111-4111-8111-828282828282',
  });
  assert.deepEqual(multi.delta.subjectSnapshots[0].core.map(item => item.text), ['性格沉稳']);
  assert.deepEqual(multi.delta.subjectSnapshots[0].adaptive.map(item => item.text), ['遇事会先核对']);
  assert.equal(multi.delta.source.isolationSummary, undefined);
  assert.deepEqual(multi.delta.source.calibrationAudit.map(item => item.evidence[0].quote), ['乙性格沉稳', '遇事先核对']);

  const singleCardEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '甲正在观察。'), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: [entities[1]], entities,
    requestSources: { ...requestSources, characterCard: { ...requestSources.characterCard, name: '甲', description: '甲性格谨慎。' } } });
  const singleOwner = await compileCseResponse({ response: { subjects: [{ subject: '甲', additions: {
    core: [{ text: '性格谨慎', evidence: [{ source: 'characterCard', quote: '甲性格谨慎' }] }],
  } }] }, envelope: singleCardEnvelope, previousCurrentState: null, now: NOW, deltaId: '83838383-1111-4111-8111-838383838383' });
  assert.deepEqual(singleOwner.delta.subjectSnapshots[0].core.map(item => item.text), ['性格谨慎'], '单人卡仍按原有描述正常校准');

  const wrongPersonaEnvelope = envelopeFor([entities[1], entities[2]]);
  const wrongPersona = await compileCseResponse({ response: { subjects: [
    { subject: '乙', additions: {
      core: [{ text: '重视核实事实', evidence: [{ source: 'userPersona', quote: '林岚本人重视核实事实' }] }],
    } },
    { subject: '甲', situational: [{ text: '正在整理记录', visibility: 'observable' }] },
  ] }, envelope: wrongPersonaEnvelope, previousCurrentState: null, now: NOW, deltaId: '84848484-1111-4111-8111-848484848484' });
  assert.deepEqual(wrongPersona.delta.subjectSnapshots.find(subject => subject.subjectEntityId === B).core, [], 'User Persona 仍只属于用户本人');
  assert.ok(wrongPersona.isolated.some(item => item.code === 'V3_CSE_EVIDENCE_SUBJECT_MISMATCH'));

  const protectedEnvelope = envelopeFor([entities[2]], [entities[2].id]);
  const protectedCore = await compileCseResponse({ response: { subjects: [{ subject: '乙', additions: {
    core: [{ text: '性格沉稳', evidence: [{ source: 'characterCard', quote: '乙性格沉稳' }] }],
    adaptive: [{ text: '遇事会先核对', evidence: [{ source: 'characterCard', quote: '遇事先核对' }] }],
  } }] }, envelope: protectedEnvelope, previousCurrentState: null, now: NOW, deltaId: '85858585-1111-4111-8111-858585858585' });
  assert.deepEqual(protectedCore.delta.subjectSnapshots[0].core, [], '人工 Core 仍优先于共享作者材料');
  assert.deepEqual(protectedCore.delta.subjectSnapshots[0].adaptive.map(item => item.text), ['遇事会先核对']);
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '未登记人物', additions: {
    core: [{ text: '性格沉稳', evidence: [{ source: 'characterCard', quote: '乙性格沉稳' }] }],
  } }] }, envelope: multiEnvelope, previousCurrentState: null, now: NOW, deltaId: '86868686-1111-4111-8111-868686868686' }),
  error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED', '共享卡材料不绕过已知人物绑定');
});

test('用户核心特质提取同次 CSE 验证结果并在漏答时不额外请求', async () => {
  const check = { userEntityId: USER, personaLocator: 'persona-linlan', descriptionFingerprint: `sha256:${'a'.repeat(64)}`, hasDescription: true };
  const requestSources = { userPersona: { ...baseline.userPersona, description: '调查员林岚，重视查明事实。', personaLocator: check.personaLocator }, characterCard: baseline.characterCard, worldInfoSources: [], authorNote: { content: '' }, fingerprint: `sha256:${'b'.repeat(64)}` };
  const currentUserInput = { messages: [{ sourceSnapshotIndex: 0, messageIndex: 0, content: '我刚才表现得很谨慎。' }] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚继续调查。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities, requestSources, currentUserInput, userCoreExtraction: check });
  assert.equal(envelope.request.payload.userCoreExtraction.subject, '林岚');
  const dynamicCalls = [];
  const runDynamic = response => runCseRequest({
    generateAnalysisTask: async options => { dynamicCalls.push(options); return { jsonData: response }; },
    envelope, previousCurrentState: null, now: NOW, deltaId: `98989898-1111-4111-8111-${String(dynamicCalls.length + 1).padStart(12, '0')}`,
  });
  const dynamicTraits = await runDynamic({
    userCoreExtraction: { status: 'traits' },
    subjects: [{ subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] }] } }],
  });
  const assembled = dynamicCalls[0];
  const assembledRequest = JSON.parse(assembled.taskMessages[0].content);
  assert.match(assembled.systemPrompt, /若本次请求包含 userCoreExtraction.*不依赖本楼是否出现变化.*旧 Core 为空都不能作为跳过理由/s);
  assert.equal(Object.keys(assembledRequest.payload)[0], 'userCoreExtraction', '首次 Core 提取任务应在动态请求开头');
  assert.equal(assembledRequest.payload.userCoreExtraction.subject, '林岚');
  assert.match(assembledRequest.payload.userCoreExtraction.task, /不依赖本楼是否有变化.*旧 Core 为空.*逐字原句/s);
  assert.equal(dynamicTraits.delta.source.userCoreExtraction.status, 'traits');
  assert.deepEqual(dynamicTraits.delta.subjectSnapshots[0].core.map(item => item.text), ['重视查明事实']);

  const dynamicInsufficient = await runDynamic({ userCoreExtraction: { status: 'insufficient' }, ...reviewedCsePacket(envelope) });
  assert.equal(dynamicInsufficient.delta.source.userCoreExtraction.status, 'insufficient');
  assert.deepEqual(dynamicInsufficient.delta.subjectSnapshots[0].core, []);

  const sameTurnEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚和甲都继续调查。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0], entities[1]], entities, requestSources, currentUserInput, userCoreExtraction: check });
  const sameTurnOptions = [];
  const sameTurn = await runCseRequest({
    generateAnalysisTask: async options => {
      sameTurnOptions.push(options);
      return { jsonData: {
        userCoreExtraction: { status: 'traits' },
        subjects: [
          { subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] }] } },
          { subject: '甲', situational: [{ text: '仍在等候消息', visibility: 'observable' }] },
        ],
      } };
    },
    envelope: sameTurnEnvelope, previousCurrentState: null, now: NOW, deltaId: '98989898-1111-4111-8111-000000000003',
  });
  const sameTurnRequest = JSON.parse(sameTurnOptions[0].taskMessages[0].content);
  assert.match(sameTurnOptions[0].systemPrompt, /不得仅凭 Persona 改动其他人物或其他分类.*所有 trackedSubjects 的常规状态分析仍照常进行/s);
  assert.match(sameTurnRequest.payload.userCoreExtraction.task, /不得仅凭 Persona 改动其他人物或其他分类.*其他 trackedSubjects 的常规状态分析仍照常进行/s);
  assert.deepEqual(sameTurnRequest.payload.trackedSubjects.map(subject => subject.name), ['林岚', '甲']);
  assert.equal(sameTurn.delta.source.userCoreExtraction.status, 'traits');
  assert.deepEqual(sameTurn.delta.subjectSnapshots.find(subject => subject.subjectEntityId === USER).core.map(item => item.text), ['重视查明事实']);
  assert.deepEqual(sameTurn.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A).situational.map(item => item.text), ['仍在等候消息']);

  const good = await compileCseResponse({
    response: { userCoreExtraction: { status: 'traits' }, subjects: [{ subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] }] } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '98989898-1111-4111-8111-989898989898', userCoreExtraction: check,
  });
  assert.equal(good.delta.source.userCoreExtraction.status, 'traits');
  assert.deepEqual(good.delta.subjectSnapshots[0].core.map(item => item.text), ['重视查明事实']);

  const calls = [];
  const missingAnswer = await runCseRequest({
    generateAnalysisTask: async options => { calls.push(options); return { jsonData: { subjects: [{ subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] }] }, situational: [{ text: '正在调查', visibility: 'private' }] }] } }; },
    envelope, previousCurrentState: null, now: NOW, deltaId: '97979797-1111-4111-8111-979797979797',
  });
  assert.equal(calls.length, 1, '漏答写成待重试，不为此自动再调用 API');
  assert.equal(missingAnswer.delta.source.userCoreExtraction.status, 'failed');
  assert.deepEqual(missingAnswer.delta.subjectSnapshots[0].core, [], '即使新增项有来源证据，漏掉明确核对结论也不能保存 Core');
  assert.equal(missingAnswer.delta.source.calibrationAudit, undefined, '未接纳的混合来源 Core 不得留下审计，避免被误认成人工编辑');

  const mixedSource = await compileCseResponse({
    response: { userCoreExtraction: { status: 'traits' }, subjects: [{ subject: '林岚', additions: { core: [
      { text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] },
      { text: '遇事谨慎', evidence: [{ source: 'userPersona', quote: '重视查明事实' }, { source: 'currentUserInput', quote: '表现得很谨慎' }] },
    ] } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '95959595-1111-4111-8111-959595959596', userCoreExtraction: check,
  });
  assert.equal(mixedSource.delta.source.userCoreExtraction.status, 'traits');
  assert.deepEqual(mixedSource.delta.subjectSnapshots[0].core.map(item => item.text), ['重视查明事实'], '只接纳完全来自 persona 原文的 Core');
  assert.deepEqual(mixedSource.delta.source.calibrationAudit.map(item => [item.text, item.evidence.map(evidence => evidence.source)]), [['重视查明事实', ['userPersona']]]);

  const insufficient = await compileCseResponse({
    response: { userCoreExtraction: { status: 'insufficient' }, subjects: [{ subject: '林岚', situational: [] }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '96969696-1111-4111-8111-969696969696', userCoreExtraction: check,
  });
  assert.equal(insufficient.delta.source.userCoreExtraction.status, 'insufficient');
  assert.deepEqual(insufficient.delta.subjectSnapshots[0].core, []);
});

test('人工只改其他分类且 Core 原本为空时，不标记为人工清空 Core', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚正在观察。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: entities, entities });
  const anchor = await compileCseResponse({ response: reviewedCsePacket(envelope), envelope, previousCurrentState: null, now: NOW, deltaId: '89898989-1111-4111-8111-898989898989' });
  const current = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '林岚正在观察。')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }], stateDeltas: [anchor.delta], now: NOW });
  const user = current.subjects.find(subject => subject.subjectEntityId === USER);
  const correction = await createManualCseCorrection({
    anchorDelta: anchor.delta,
    currentState: current,
    subjectEntityId: USER,
    edits: { core: [], adaptive: [{ text: '会先确认线索', visibility: 'private' }], situational: [] },
    allowedTowardEntityIds: [A, B, USER],
    deltaId: '88888888-1111-4111-8111-888888888888',
    now: NOW,
  });
  assert.deepEqual(user.core, []);
  assert.equal(correction.delta.source.manualCoreSubjectEntityIds, undefined, '空 Core 与之前相同，改其他分类不构成人工清空操作');
});

test('失败的用户 Core 提取只在下一楼普通 CSE 重试，且每楼仍只发一次请求', async () => {
  let cseCalls = 0;
  const h = runtimeHarness({ cse: options => {
    cseCalls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    if (cseCalls === 1) {
      assert.ok(request.payload.userCoreExtraction);
      return { jsonData: { subjects: [{ subject: '林岚', situational: [{ text: '正在调查', visibility: 'private' }] }] } };
    }
    assert.ok(request.payload.userCoreExtraction, 'failed 状态不能阻止普通 CSE 在下一楼再试');
    return { jsonData: { userCoreExtraction: { status: 'traits' }, subjects: [{ subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] }] } }] } };
  } });
  h.context.powerUserSettings.persona_description = '调查员林岚，重视查明事实。';
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  assert.equal(cseCalls, 1);
  let graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas[0].source.userCoreExtraction.status, 'failed');
  h.context.chat.push(assistant('下一楼继续调查。'), assistant('下一楼已稳定。'));
  await h.runtime.refreshStatus();
  state = await h.runtime.extractNext();
  assert.equal(cseCalls, 2, '重试复用下一楼本来就会发生的 CSE 请求');
  graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas.length, 2);
  assert.equal(graph.stateDeltas[1].source.userCoreExtraction.status, 'traits');
  assert.deepEqual(state.cseSubjects.find(subject => subject.displayName === '林岚').core.map(item => item.text), ['重视查明事实']);
  h.context.chat.push(assistant('再下一楼。'), assistant('第三楼已稳定。'));
  await h.runtime.refreshStatus();
  await h.runtime.extractNext();
  assert.equal(cseCalls, 3);
  assert.equal(JSON.parse(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).at(-1).taskMessages[0].content).payload.userCoreExtraction, undefined,
    '已有明确 traits 结论后，不在后续 CSE 重复提取');
});

test('旧非空 Core 不重复提取，人工清空后也不自动补写', async () => {
  let calls = 0;
  const h = runtimeHarness({ cse: options => {
    calls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    assert.ok(request.payload.userCoreExtraction);
    return { jsonData: { userCoreExtraction: { status: 'traits' }, subjects: [{ subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '调查员林岚' }] }] } }] } };
  } });
  h.context.powerUserSettings.persona_description = '调查员林岚';
  const initial = await h.runtime.start().then(() => h.runtime.extractNext());
  const user = initial.cseSubjects.find(subject => subject.displayName === '林岚');
  const stored = await h.store.readReachable({ mode: 'runtime' });
  const oldDelta = structuredClone(stored.stateDeltas.at(-1));
  delete oldDelta.source.userCoreExtraction;
  h.backend.records.get(`chat-${CHAT}/${h.store.recordKey(oldDelta)}`).data = oldDelta;

  const resumed = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat, cse: options => {
    calls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    assert.equal(request.payload.userCoreExtraction, undefined, '旧档已有非空 Core 时跳过自动提取');
    return { jsonData: { subjects: [{ subject: '林岚', situational: [{ text: '继续观察', visibility: 'private' }] }] } };
  } });
  resumed.context.powerUserSettings.persona_description = '调查员林岚';
  let state = await resumed.runtime.start();
  resumed.context.chat.push(assistant('旧 Core 楼后的新楼。'), assistant('新楼已稳定。'));
  await resumed.runtime.refreshStatus();
  state = await resumed.runtime.extractNext();
  assert.equal(calls, 2);
  const currentUser = state.cseSubjects.find(subject => subject.subjectEntityId === user.subjectEntityId);
  assert.deepEqual(currentUser.core.map(item => item.text), ['重视查明事实']);
  await resumed.runtime.correctSubjectState(currentUser.subjectEntityId, {
    expectedCurrentStateId: state.currentStateId, expectedCurrentStateFingerprint: state.currentStateFingerprint,
    core: [], adaptive: currentUser.adaptive.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
    situational: currentUser.situational.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null })),
  });
  assert.ok((await resumed.store.readReachable({ mode: 'runtime' })).stateDeltas.at(-1).source.manualCoreSubjectEntityIds?.includes(user.subjectEntityId));
  resumed.context.chat.push(assistant('人工清空后的楼。'), assistant('楼层已稳定。'));
  await resumed.runtime.refreshStatus();
  await resumed.runtime.extractNext();
  assert.equal(calls, 3, '人工清空后普通 CSE 正常运行一次');
});

test('用户 Core 检查只在同一人设说明下复用，说明变化后首次既有 CSE 请求重新检查', async () => {
  let calls = 0;
  const extractionRequests = [];
  const h = runtimeHarness({ cse: options => {
    calls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    extractionRequests.push(request.payload.userCoreExtraction ?? null);
    if (request.payload.userCoreExtraction) assert.match(request.payload.userCoreExtraction.task, /稳定长期核心特质/);
    return { jsonData: { userCoreExtraction: { status: 'insufficient' }, subjects: [{ subject: '林岚', situational: [{ text: '正在调查', visibility: 'private' }] }] } };
  } });
  h.context.powerUserSettings.persona_description = '';
  await h.runtime.start().then(() => h.runtime.extractNext());
  let graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas[0]?.source.userCoreExtraction.status, 'sourceEmpty', JSON.stringify({ state: await h.runtime.getState(), calls }));
  assert.equal(calls, 1);
  h.context.powerUserSettings.persona_description = '调查员林岚，重视查明事实。';
  h.context.chat.push(assistant('用户补全人设后的新楼。'), assistant('下一楼已稳定。'));
  await h.runtime.refreshStatus();
  let state = await h.runtime.extractNext();
  assert.equal(calls, 2);
  graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas.at(-1)?.source.userCoreExtraction.status, 'insufficient', JSON.stringify({ floorIds: graph.stateDeltas.map(delta => delta.floorId), floors: graph.floors.map(floor => floor.id), status: state.cseFloors, calls }));
  assert.ok(state.cseSubjects.find(subject => subject.displayName === '林岚'));
  assert.ok(extractionRequests[1], '补入人设后在原有 CSE 请求中检查一次');

  h.context.chat.push(assistant('同一人设说明后的下一楼。'), assistant('下一楼已稳定。'));
  await h.runtime.refreshStatus();
  await h.runtime.extractNext();
  assert.equal(calls, 3);
  assert.equal(extractionRequests[2], null, '同一说明的 insufficient 结果继续有效');

  h.context.powerUserSettings.persona_description = '调查员林岚，重视事实，也会先观察。';
  h.context.chat.push(assistant('同一 Persona 修改描述后的楼。'), assistant('楼层已稳定。'));
  await h.runtime.refreshStatus();
  state = await h.runtime.extractNext();
  assert.equal(calls, 4);
  assert.ok(extractionRequests[3], '人设说明变化后，下一次已有 CSE 请求重新检查 Core');
  graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas.at(-1)?.source.userCoreExtraction.descriptionFingerprint,
    `sha256:${createHash('sha256').update(h.context.powerUserSettings.persona_description).digest('hex')}`);

  h.context.chat.push(assistant('新说明结论后的下一楼。'), assistant('下一楼已稳定。'));
  await h.runtime.refreshStatus();
  state = await h.runtime.extractNext();
  assert.equal(calls, 5);
  assert.equal(extractionRequests[4], null, '新说明的本轮结论随后复用');
  assert.ok(state.cseSubjects.find(subject => subject.displayName === '林岚'));
});

test('完整 CSE 重构重新检查空 Core 一次，并复用本轮前楼结论', async () => {
  const requests = [];
  const h = runtimeHarness({ chat: [user('开始'), assistant('第一楼继续核对。'), user('确认一'), assistant('第二楼补充观察。'), user('确认二')], cse: options => {
    const request = JSON.parse(options.taskMessages[0].content);
    requests.push({ content: request.payload.canonicalContent, extraction: request.payload.userCoreExtraction ?? null });
    return { jsonData: {
      ...(request.payload.userCoreExtraction ? { userCoreExtraction: { status: 'insufficient' } } : {}),
      ...reviewedCsePacket(options),
    } };
  } });
  h.context.powerUserSettings.persona_description = '林岚做事细致，遇到重要决定会先复核事实。';
  await h.runtime.start();
  await h.runtime.extractNext();
  await h.runtime.extractNext();
  assert.equal(requests.length, 2);
  assert.ok(requests[0].extraction);
  assert.equal(requests[1].extraction, null, '普通 CSE 对同一说明复用首楼检查');

  await h.runtime.rebuildCse(CHAT);
  assert.equal(h.runtime.getState().cseRebuildStatus, 'completed');
  assert.equal(requests.length, 4, '重构沿用每个目标楼原有的一次 CSE 请求');
  assert.ok(requests[2].extraction, '首个重构目标不沿用即将替换的旧 insufficient');
  assert.equal(requests[3].extraction, null, '后续目标复用同一重构已提交的前楼检查');
  const graph = await h.store.readReachable({ mode: 'runtime' });
  const rebuilt = graph.stateDeltas.slice(-2).map(delta => delta.source.userCoreExtraction);
  assert.deepEqual(rebuilt.map(item => item?.status ?? null), ['insufficient', null]);
});

test('任务捕获后Persona展示变化不撤销原任务已完成的提取', async () => {
  const h = runtimeHarness({ cse: options => {
    const request = JSON.parse(options.taskMessages[0].content);
    assert.ok(request.payload.userCoreExtraction);
    h.context.personaId = 'other-persona';
    return { jsonData: { userCoreExtraction: { status: 'insufficient' }, ...reviewedCsePacket(options) } };
  } });
  h.context.powerUserSettings.persona_description = '调查员林岚，重视查明事实。';
  const state = await h.runtime.start().then(() => h.runtime.extractNext());
  const graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas.length, 1);
  assert.ok(state.cseFloors[0].deltaId);
});

test('固定CSE任务提交不再读取全局Persona，结果保留捕获的目标身份', async () => {
  let livePersona = 'captured-persona', analysisCalls = 0;
  const h = runtimeHarness({ testPersonaIdentifierOverride: () => livePersona, cse: options => {
    analysisCalls++;
    assert.ok(JSON.parse(options.taskMessages[0].content).payload.userCoreExtraction);
    livePersona = 'later-live-persona';
    return { jsonData: { userCoreExtraction: { status: 'insufficient' }, ...reviewedCsePacket(options) } };
  } });
  await h.runtime.start();
  await h.runtime.extractNext();
  const graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(analysisCalls, 1);
  assert.equal(graph.stateDeltas.length, 1);
  assert.equal(graph.stateDeltas[0].source.userCoreExtraction.personaLocator, 'captured-persona');
  assert.equal(graph.root.chatId, CHAT);
});

test('入口Persona按需捕获，已固定任务在提交时继续使用原身份', async () => {
  let livePersona = 'persona-from-entry-a';
  let analysisCalls = 0;
  const h = runtimeHarness({ host: 'luker', personaIdentifierProvider: () => livePersona, cse: options => {
    analysisCalls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    if (analysisCalls === 1) {
      assert.ok(request.payload.userCoreExtraction);
      return { jsonData: { userCoreExtraction: { status: 'traits' }, subjects: [{ subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] }] } }] } };
    }
    assert.equal(request.payload.userCoreExtraction, undefined, '已有Core不额外提取');
    livePersona = 'persona-from-entry-c';
    return { jsonData: { userCoreExtraction: { status: 'insufficient' }, subjects: [{ subject: '林岚', situational: [{ text: '继续调查', visibility: 'private' }] }] } };
  } });
  delete h.context.personaId;
  delete h.context.userAvatar;
  h.context.powerUserSettings.persona_description = '调查员林岚，重视查明事实。';
  assert.equal(h.hostAdapter.snapshot().userIdentity.personaIdentifier, 'persona-from-entry-a');
  await h.runtime.start();
  const firstState = await h.runtime.extractNext();
  let graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas[0].source.userCoreExtraction.personaLocator, 'persona-from-entry-a');
  assert.equal(graph.stateDeltas[0].source.userCoreExtraction.status, 'traits');
  assert.deepEqual(firstState.cseSubjects.find(subject => subject.displayName === '林岚')?.core.map(item => item.text), ['重视查明事实']);

  livePersona = 'persona-from-entry-b';
  assert.equal(h.hostAdapter.snapshot().userIdentity.personaIdentifier, 'persona-from-entry-b');
  livePersona = 'persona-from-entry-a';
  h.context.chat.push(assistant('Persona 切换后的新楼。'), assistant('下一楼已稳定。'));
  await h.runtime.refreshStatus();
  const state = await h.runtime.extractNext();
  graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas.length, 2, '已固定任务不被后来全局Persona变化否决');
  assert.equal(state.cseFloors.filter(floor => floor.deltaId).length, 2);
});

test('缺少 Persona locator 时跳过用户 Core 辅助提取，普通 CSE 仍保存', async () => {
  let calls = 0;
  const h = runtimeHarness({ testPersonaIdentifierOverride: () => '', cse: options => {
    calls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    assert.equal(request.payload.userCoreExtraction, undefined);
    return { jsonData: { subjects: [{ subject: '主角', situational: [{ text: '本楼状态仍可记录', visibility: 'private' }] }] } };
  } });
  h.context.powerUserSettings.persona_description = '有内容但没有可用 Persona 身份';
  const state = await h.runtime.start().then(() => h.runtime.extractNext());
  const graph = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(calls, 1);
  assert.equal(graph.stateDeltas.length, 1);
  assert.equal(graph.stateDeltas[0].source.userCoreExtraction, undefined);
  assert.ok(state.cseFloors[0].deltaId);
});

test('CSE 按主体整理角色相关证据，不把提及、指令对象、计划或信息发送者冒充人物已知', () => {
  const instructionMemory = {
    ...memory(MEMORY1),
    participants: [{ entityId: B, presence: 'mentioned' }],
    commitments: [{ speakerEntityId: USER, targetEntityIds: [A], kind: 'command', content: '让甲转告乙明早运货', status: 'made' }],
  };
  const instructionEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚让甲转告乙明早运货。'), floorMemory: instructionMemory, baseline, currentState: null, trackedSubjects: entities, entities });
  const instructionPayload = instructionEnvelope.request.payload;
  const evidenceBySubject = new Map(instructionPayload.subjectRelevantEvidence.map(item => [item.subject, item]));
  assert.deepEqual(evidenceBySubject.get('乙').participants, [{ index: 0, relationToSubject: ['participant'] }]);
  assert.deepEqual(instructionPayload.floorMemory.participants[0], { person: '乙', presence: 'mentioned' }, '索引仍可取回完整角色证据');
  assert.equal(evidenceBySubject.get('乙').commitments, undefined, '正文字符串里的乙不会被正则猜成承诺对象或已知者');
  assert.equal(evidenceBySubject.get('乙').informationTransfers, undefined, '待转告没有伪造成实际送达');
  assert.deepEqual(evidenceBySubject.get('甲').commitments[0], { index: 0, relationToSubject: ['target'] });
  assert.deepEqual(instructionPayload.floorMemory.commitments[0], { speaker: '林岚', targets: ['甲'], kind: 'command', content: '让甲转告乙明早运货', status: 'made' });

  const deliveredMemory = {
    ...memory(MEMORY2),
    informationTransfers: [{ fromEntityId: A, toEntityIds: [B], claimText: '明早运货', channel: 'told' }],
  };
  const deliveredEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '甲随后当面告诉乙明早运货。'), floorMemory: deliveredMemory, baseline, currentState: null, trackedSubjects: entities.slice(1), entities });
  const deliveredPayload = deliveredEnvelope.request.payload;
  const deliveredBySubject = new Map(deliveredPayload.subjectRelevantEvidence.map(item => [item.subject, item]));
  assert.deepEqual(deliveredBySubject.get('甲').informationTransfers[0], { index: 0, relationToSubject: ['sender'] });
  assert.deepEqual(deliveredBySubject.get('乙').informationTransfers[0], { index: 0, relationToSubject: ['recipient'] });
  assert.deepEqual(deliveredPayload.floorMemory.informationTransfers[0], { from: '甲', to: ['乙'], claim: '明早运货', channel: 'told' });

  const ownedMemory = {
    ...memory(MEMORY1),
    participants: [{ entityId: USER, presence: 'mentioned' }, { entityId: B, presence: 'remote' }],
    actions: [{ actorEntityId: USER, targetEntityIds: [], action: '旁人动作', completion: 'completed', result: null }, { actorEntityId: A, targetEntityIds: [B, USER], action: '计划次日运货', completion: 'intended', result: null }],
    observations: [{ subjectEntityId: USER, kind: 'physical', description: '旁人观察' }, { subjectEntityId: A, kind: 'physical', description: '甲攥紧纸条' }],
    privateCognition: [{ ownerEntityId: USER, kind: 'suspicion', content: '旁人想法' }, { ownerEntityId: A, kind: 'suspicion', content: '怀疑消息有误' }],
    commitments: [{ speakerEntityId: USER, targetEntityIds: [], kind: 'plan', content: '旁人计划', status: 'made' }, { speakerEntityId: A, targetEntityIds: [], kind: 'plan', content: '次日再核对', status: 'made' }],
    cseSignals: [{ subjectEntityId: USER, objectEntityId: null, signalType: 'trust', description: '旁人信号' }, { subjectEntityId: A, objectEntityId: B, signalType: 'trust', description: '甲暂时相信乙' }],
  };
  const owned = createCseEnvelope({ floor: floor(FLOOR1, '甲心里存疑，打算明日核对。'), floorMemory: ownedMemory, baseline, currentState: null, trackedSubjects: entities.slice(1), entities }).request.payload.subjectRelevantEvidence;
  const ownedBySubject = new Map(owned.map(item => [item.subject, item]));
  assert.deepEqual(ownedBySubject.get('乙').participants[0], { index: 1, relationToSubject: ['participant'] }, '稀疏非零索引必须仍定位原数组条目');
  assert.deepEqual(ownedBySubject.get('甲').actions[0], { index: 1, relationToSubject: ['actor'] });
  assert.deepEqual(ownedBySubject.get('乙').actions[0], { index: 1, relationToSubject: ['target'] });
  assert.deepEqual(ownedBySubject.get('甲').privateCognition[0], { index: 1, relationToSubject: ['owner'] });
  assert.deepEqual(ownedBySubject.get('甲').commitments[0], { index: 1, relationToSubject: ['speaker'] });
  assert.deepEqual(ownedBySubject.get('乙').cseSignals[0], { index: 1, relationToSubject: ['object'] });
  const ownedPayload = createCseEnvelope({ floor: floor(FLOOR1, '甲心里存疑，打算明日核对。'), floorMemory: ownedMemory, baseline, currentState: null, trackedSubjects: entities.slice(1), entities }).request.payload;
  const fullActions = ownedPayload.floorMemory.actions;
  assert.deepEqual(fullActions[1], { actor: '甲', targets: ['乙', '林岚'], action: '计划次日运货', completion: 'intended', result: null }, '多个目标保持在共享完整条目上，按各主体索引读取不复制内容');
  assert.deepEqual(ownedPayload.floorMemory.participants[1], { person: '乙', presence: 'remote' });
  assert.deepEqual(ownedPayload.floorMemory.observations[1], { subject: '甲', kind: 'physical', description: '甲攥紧纸条' });
  assert.deepEqual(ownedPayload.floorMemory.privateCognition[1], { owner: '甲', kind: 'suspicion', content: '怀疑消息有误', visibility: 'private' });
  assert.deepEqual(ownedPayload.floorMemory.commitments[1], { speaker: '甲', targets: [], kind: 'plan', content: '次日再核对', status: 'made' });
  assert.deepEqual(ownedPayload.floorMemory.cseSignals[1], { subject: '甲', object: '乙', type: 'trust', description: '甲暂时相信乙' });
});

test('稀疏 FloorMemory 不削弱正文，明确正文状态可编译且提示词与编译器版本同步升级', async () => {
  const sparseMemory = { ...memory(MEMORY1), sourceLocationReference: ['东区公寓·卧室'] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲亲耳听见林岚说“明早出发”，并因时间仓促而担忧。'), floorMemory: sparseMemory, baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  assert.match(envelope.request.payload.canonicalContent, /亲耳听见/);
  assert.deepEqual(envelope.request.payload.sourceLocationReference, {
    label: '对应来源楼原消息地点标注（仅补充参照；正文和人工修订优先，不代表当前位置或人物在场）',
    values: ['东区公寓·卧室'],
  });
  assert.equal(envelope.request.payload.subjectRelevantEvidence.some(item => JSON.stringify(item).includes('东区公寓')), false,
    '来源地点参考只作辅助上下文，不进入正文证据索引');
  assert.deepEqual(envelope.request.payload.subjectRelevantEvidence, [{ subject: '甲' }]);
  const compiled = await compileCseResponse({
    response: { subjects: [{ subject: '甲', situational: [{ reason: '甲听到明早出发后因仓促而担忧', text: '对仓促出发感到担忧', visibility: 'private' }] }] },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '18181818-1818-4181-8181-181818181818',
  });
  assert.equal(compiled.delta.subjectSnapshots[0].situational[0].text, '对仓促出发感到担忧');
  assert.equal(compiled.delta.subjectSnapshots[0].situational[0].reason, '甲听到明早出发后因仓促而担忧');
  assert.equal(compiled.delta.source.promptVersion, CSE_PROMPT_VERSION);
  assert.equal(compiled.delta.source.compilerVersion, CSE_COMPILER_VERSION);
  assert.equal(CSE_PROMPT_VERSION, 'qqj-v3-cse-prompt-67');
  assert.equal(CSE_COMPILER_VERSION, 'qqj-v3-cse-prompt-2/calibration-compiler-31');
  assert.match(CSE_SYSTEM_PROMPT, /谁亲见谁、谁转告谁.*目击者当时所知/);
  assert.match(CSE_SYSTEM_PROMPT, /reviewKey.*quantification.*显式写 "toward":null/);
  assert.match(CSE_SYSTEM_PROMPT, /单次事件中的明确情绪、看法或态度，本楼结束时仍存在即可进入 Situational/);
  assert.match(CSE_SYSTEM_PROMPT, /人物被提及不等于本人在场/);
  assert.match(CSE_SYSTEM_PROMPT, /旧裸identityBrief只作身份对照，不是证据/);
  assert.match(CSE_SYSTEM_PROMPT, /活动过程、单次服务.*摘要、时间及千事/);
  assert.match(CSE_SYSTEM_PROMPT, /删去事件、传话和流程细节后，是否仍然留下有依据的独立人物判断、感受、态度、关系或应对结果/);
  assert.match(CSE_SYSTEM_PROMPT, /另一人只是背景、原因或事件参与者，还是这项态度或相处反应的明确对象/);
  assert.match(CSE_SYSTEM_PROMPT, /两条独立且分别有正文依据的信息，需要拆开表达，还是同一信息的重复描述/);
  assert.match(CSE_SYSTEM_PROMPT, /不能只因一个行为有受事者就自动判为关系态度，也不能把行为一律排除出关系反应/);
  assert.match(CSE_SYSTEM_PROMPT, /对各方使用同一判断标准/);
  assert.match(CSE_SYSTEM_PROMPT, /private 只表示可见性，明确的私密态度仍可填写 toward/);
  assert.match(CSE_SYSTEM_PROMPT, /previousState 中旧 toward 也必须按本楼证据审视，不得盲从/);
  assert.match(CSE_SYSTEM_PROMPT, /authorialOtherStateContext 不重复 previousState 已提供的人物/);
  assert.match(CSE_SYSTEM_PROMPT, /每项只给 floorMemory 同名数组中从 0 开始的 index 和 relationToSubject.*按 index 读取 floorMemory 中的完整条目/s);
  assert.match(CSE_SYSTEM_PROMPT, /Core\/Adaptive 前态不重复传输旧 reason.*旧状态仍不是本楼新 evidence.*Situational 前态保留原 reason/s);
  assert.match(CSE_SYSTEM_PROMPT, /仅针对填写了 toward 的 Adaptive，text 直接写具体长期倾向/);
  assert.match(CSE_SYSTEM_PROMPT, /同一含义应写成“更愿意主动解释误会”.*不要写成“在和人物乙相处过程中，更愿意主动解释误会”/s);
  assert.match(buildCseSystemPrompt('仅保留我的自定义指导'), /必要的适用条件、第三人，以及本身有实际语义的对象名称仍应保留/);
  assert.match(CSE_SYSTEM_PROMPT, /单方 A→B 不得自动镜像成 B→A/);
  assert.match(CSE_SYSTEM_PROMPT, /最新作者设定、明确用户纠正和本楼正文/);
  assert.match(CSE_SYSTEM_PROMPT, /根级 changeSummary\/summary 不会被当作人物状态/);
  assert.match(CSE_SYSTEM_PROMPT, /推荐用简短 reason 说明本次材料中支持判断的事实/);
  assert.match(CSE_SYSTEM_PROMPT, /reason 是可选的简短解释.*reason 也不能代替 evidence/s);
  assert.match(CSE_SYSTEM_PROMPT, /previousState 按 subject 分列各人的 ownState.*不代表其他人物已经知道这些状态/s);
  assert.match(CSE_SYSTEM_PROMPT, /private 是主体未向他人显露的内心或未公开认知/);
  assert.match(CSE_SYSTEM_PROMPT, /expressed 是主体通过言语或行为明确表达的想法、意图或态度/);
  assert.match(CSE_SYSTEM_PROMPT, /observable 是能从实际言行观察到的情感或关系变化/);
  assert.match(CSE_SYSTEM_PROMPT, /只写显露的部分，不把内心或判断当外在事实。另有依据的私下动机记为 private，相关动作可放 reason/);
  assert.match(CSE_SYSTEM_PROMPT, /shared 是正文已证实相关人物共同知情的内容，只限证据支持的共同范围/);
  assert.match(CSE_SYSTEM_PROMPT, /authorial 是作者设定或仅供塑造的参考/);
  assert.match(CSE_SYSTEM_PROMPT, /不强迫补全受众.*不确定时不扩大知情范围.*toward 只表示态度对象，不表示接收或知情/);
  assert.match(CSE_SYSTEM_PROMPT, /Core\/Adaptive 只用 review\/additions 输出/);
  assert.doesNotMatch(CSE_SYSTEM_PROMPT, /沿用旧的直接 after-state 数组/);
  assert.match(CSE_SYSTEM_PROMPT, /refine、remove 及每个新增项都必须给 evidence/);
  assert.match(CSE_SYSTEM_PROMPT, /situational 使用自身与关系两个完整分区/);
  assert.match(CSE_SYSTEM_PROMPT, /空数组只表示没有相应操作，不清空旧项/);
  assert.match(CSE_SYSTEM_PROMPT, /同一楼、同一连续事件链中的多个动作、台词或多个 quote 始终只算一次事件证据/);
  assert.match(CSE_SYSTEM_PROMPT, /单次事件中的明确情绪、看法或态度.*即可进入 Situational.*不得把它改写成“当 X 时总会\/会……”之类长期条件模式/s);
  assert.match(CSE_SYSTEM_PROMPT, /新增 Adaptive 只能由明确作者设定、明确作者纠正，或正文明确回顾并证实多个彼此独立的既往事件形成重复模式/);
  assert.doesNotMatch(CSE_SYSTEM_PROMPT, /"action":"keep"/);
  assert.doesNotMatch(CSE_SYSTEM_PROMPT, /"additions":\{"core":\[\],"adaptive":\[\]\}/);
  assert.match(CSE_SYSTEM_PROMPT, /不得拿 previousState、旧状态的 reason.*补足独立证据/s);
  assert.match(CSE_SYSTEM_PROMPT, /身体症状、衣着、位置、物品收放、待办、约定及行动流水由摘要、时间和千事承接/);
  assert.match(CSE_SYSTEM_PROMPT, /本楼结束时仍存在的短期情绪和看法，不必先证明长期成长或持续关系影响/);
  assert.match(CSE_SYSTEM_PROMPT, /每次输出 situational 使用完整分区对象/);
  assert.match(CSE_SYSTEM_PROMPT, /旧自动 Situational.*在本楼结束时已不再成立.*退出当前列表/);
  assert.match(CSE_SYSTEM_PROMPT, /逐项复核 previousState 的旧自动 Situational/);
  assert.match(CSE_SYSTEM_PROMPT, /两区都明确为 \[\] 才清空整类/);
  assert.match(CSE_SYSTEM_PROMPT, /结构不完整或省略分类沿用旧值/);
  assert.match(CSE_SYSTEM_PROMPT, /不能改放进 self/);
  assert.match(CSE_SYSTEM_PROMPT, /历史事实继续保在原剧情资料中/);
  assert.match(CSE_SYSTEM_PROMPT, /仍有效的旧情境应照原义回传/);
  assert.match(CSE_SYSTEM_PROMPT, /合并身份后同一个人的有效状态.*不要把合并前的旧名称或旧身份另算作另一人/s);
  assert.match(CSE_SYSTEM_PROMPT, /review 以 previousText（Adaptive 同名时再用 toward）精确指向旧项/);
  assert.match(CSE_SYSTEM_PROMPT, /有正常分析人物时必须提交复核后的当前状态，即使真实未变/);
  assert.match(CSE_SYSTEM_PROMPT, /变化说明由程序按实际前后状态生成，无需填写 changeSummary/);
  assert.doesNotMatch(CSE_SYSTEM_PROMPT, /"changeSummary":/);
  assert.match(CSE_SYSTEM_PROMPT, /evidence\.source 必须逐字使用证据引用键.*evidenceSourceCatalog.*relevantBaseline\.worldInfo.*worldbook:1/s);
  assert.equal(compiled.delta.source.calibrationVersion, CSE_CALIBRATION_VERSION);
  assert.throws(() => validateStateDeltaRecord({ ...compiled.delta, source: { ...compiled.delta.source, calibrationVersion: 2 } }, { expectedChatId: CHAT }), error => error.code === 'V3_STATEDELTA_INVALID');
  assert.match(CSE_SYSTEM_PROMPT, /未提供依据/);
  assert.doesNotMatch(CSE_SYSTEM_PROMPT, /"noMaterialChange"/);
});

test('CSE五类定义经默认与自定义runCseRequest保留并适用于所有主体', async () => {
  const content = '正文分别写出三位人物的所思、表达、表现、共知和作者设定。';
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, content), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: entities, entities });
  const visibilities = ['private', 'expressed', 'observable', 'shared', 'authorial'];
  const response = { subjects: entities.map(subject => ({ subject: subject.displayName,
    situational: visibilities.map(visibility => ({ text: `${subject.displayName}-${visibility}`, visibility, reason: '正文原文' })) })) };
  const routeCalls = [], results = [];
  for (const promptGuidance of ['', '只保留我的自定义指导']) {
    results.push(await runCseRequest({
      generateAnalysisTask: async options => { routeCalls.push(options); return { jsonData: response }; },
      envelope, previousCurrentState: null, now: NOW,
      deltaId: promptGuidance ? '80808080-1111-4111-8111-808080808080' : '81818181-1111-4111-8111-818181818181',
      promptGuidance,
    }));
  }
  const definitions = [
    /private 是主体未向他人显露的内心或未公开认知/,
    /expressed 是主体通过言语或行为明确表达的想法、意图或态度/,
    /observable 是能从实际言行观察到的情感或关系变化/,
    /shared 是正文已证实相关人物共同知情的内容，只限证据支持的共同范围/,
    /authorial 是作者设定或仅供塑造的参考/,
    /toward 只表示态度对象，不表示接收或知情/,
  ];
  assert.equal(routeCalls.length, 2);
  for (const call of routeCalls) {
    assert.match(call.systemPrompt, /【通用准入例】/u, '默认与原样自定义指导实际请求均含固定通用例子');
    for (const definition of definitions) assert.match(call.systemPrompt, definition);
  }
  assert.ok(routeCalls[1].systemPrompt.includes('只保留我的自定义指导'));
  for (const result of results) {
    const replayed = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id,
      floors: [floor(FLOOR1, content)],
      floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }],
      stateDeltas: [result.delta], now: NOW });
    assert.equal(replayed.subjects.length, entities.length);
    for (const person of entities) {
      const actual = replayed.subjects.find(subject => subject.subjectEntityId === person.id);
      assert.deepEqual(actual.situational.map(item => [item.text, item.visibility]),
        visibilities.map(visibility => [`${person.displayName}-${visibility}`, visibility]));
    }
  }
});

test('CSE 默认与自定义实际请求接纳本楼当前态度，不以持续成长作情境门槛', async () => {
  const body = '甲明确表示认可共同承担负担的方案，同时担心最终效果，需验证后再确认。';
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, body), floorMemory: memory(MEMORY1), baseline,
    currentState: null, trackedSubjects: [entities[1]], entities });
  for (const promptGuidance of ['', '只分析有据的人物当前态度。']) {
    let calls = 0;
    const result = await runCseRequest({ envelope, previousCurrentState: null, now: NOW, deltaId: MEMORY2, promptGuidance,
      generateAnalysisTask: async options => {
        calls += 1;
        assert.match(options.systemPrompt, /职业、协作、谈判.*明确态度.*当前情境/u);
        assert.match(options.systemPrompt, /删去事件、传话和流程细节后，是否仍然留下有依据的独立人物判断、感受、态度、关系或应对结果/u);
        assert.match(options.systemPrompt, /只有正文明确支持相应人物的认识、感受、态度或关系结果时/u);
        assert.match(options.systemPrompt, /参与事件或存在 toward 不足以证明状态变化/u);
        assert.match(options.systemPrompt, /本楼结束时仍存在的短期情绪和看法.*不必.*长期成长.*持续关系影响/u);
        assert.match(options.systemPrompt, /先.*本楼.*事实.*再逐人识别.*判断、误解、感受、认可、疑虑.*前态/u);
        assert.match(options.systemPrompt, /方案、机构.*self.*不.*人物.*toward/u);
        assert.doesNotMatch(options.systemPrompt, /即时情绪须有持续的人物或关系意义才进入|须形成有持续人物塑造意义.*才进入 Situational|当次反应只有持续意义才写 Situational|经历若沉淀为情感或关系变化/u);
        return { jsonData: { subjects: [{ subject: '甲', situational: { self: [{ text: '认可共同承担负担的方案，仍对验证结果保留顾虑',
          reason: body, visibility: 'expressed' }], relations: [] } }] } };
      } });
    assert.equal(calls, 1);
    assert.equal(result.delta.subjectSnapshots[0].situational[0].towardEntityId, null);
    assert.equal(result.delta.subjectSnapshots[0].situational[0].visibility, 'expressed');
  }
});

test('CSE 新响应不能以整楼空交、姓名空壳或离场复核替代正常人物状态', async t => {
  const previous = { id: MEMORY1, subjects: [{ subjectEntityId: B, core: [], adaptive: [], situational: [{
    id: MEMORY2, text: '对甲仍有顾虑', visibility: 'private', reason: '旧依据', origin: 'floor',
    towardEntityId: A, sourceFloorId: FLOOR1, sourceDeltaId: MEMORY1,
  }] }] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '甲整理资料。'), floorMemory: memory(MEMORY2), baseline,
    currentState: previous, trackedSubjects: [entities[1]], entities });
  assert.equal(envelope.scope.trackedBindings.find(binding => binding.entityId === B).reviewOnly, true);
  for (const [name, response] of [
    ['空 subjects', { subjects: [] }],
    ['仅无变化标志', { noMaterialChange: true }],
    ['姓名空壳', { subjects: [{ subject: '甲' }] }],
    ['字符串姓名', { subjects: ['甲'] }],
    ['未知字段', { subjects: [{ subject: '甲', stateReviewed: true }] }],
    ['空值分类', { subjects: [{ subject: '甲', core: null, adaptive: null, situational: null }] }],
    ['空值校准', { subjects: [{ subject: '甲', review: { core: null }, additions: { adaptive: null } }] }],
    ['空校准列表', { subjects: [{ subject: '甲', review: { core: [] }, additions: { adaptive: [] } }] }],
    ['仅空长期分类', { subjects: [{ subject: '甲', core: [], adaptive: [] }] }],
    ['错误类型分类', { subjects: [{ subject: '甲', situational: 42 }] }],
    ['仅离场复核', { subjects: [{ subject: '乙', situational: { self: [], relations: [] } }] }],
  ]) await t.test(name, async () => {
    await assert.rejects(compileCseResponse({ response, envelope, previousCurrentState: previous, now: NOW, deltaId: MEMORY2 }),
      error => ['V3_CSE_FORMAT_INVALID', 'V3_CSE_ALL_CANDIDATES_ISOLATED'].includes(error.code));
  });

  const reviewedEmpty = await compileCseResponse({ response: { subjects: [{ subject: 'A', situational: { self: [], relations: [] } }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: MEMORY2 });
  assert.deepEqual(reviewedEmpty.delta.subjectSnapshots.map(subject => [subject.subjectEntityId, subject.situational]), [[A, []]],
    '首次无有据心理可明确交空分类，不抄旧态或编造状态');
  const noSubjects = createCseEnvelope({ floor: floor(FLOOR2, '雨下了。'), floorMemory: memory(MEMORY2), baseline,
    currentState: null, trackedSubjects: [], entities });
  const emptyScene = await compileCseResponse({ response: { subjects: [] }, envelope: noSubjects, previousCurrentState: null, now: NOW, deltaId: MEMORY2 });
  assert.equal(emptyScene.delta.noMaterialChange, true);
  assert.deepEqual(emptyScene.delta.subjectSnapshots, []);
});

test('CSE 只接受可识别业务根，保留别名容器、顶层数组与逐条隔离', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲抬头确认门已锁好。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const options = { envelope, previousCurrentState: null, now: NOW, deltaId: '28252525-2525-4252-8252-252525252525' };
  const rejects = [
    null,
    'null',
    '{}',
    '{"error":"示例错误"}',
    { type: 'object', properties: { subjects: { type: 'array' } } },
    '42',
    '"普通 JSON 字符串"',
    { subjects: null },
    { subjects: '甲' },
  ];
  for (const response of rejects) {
    await assert.rejects(compileCseResponse({ response, ...options }), error => error.code === 'V3_CSE_FORMAT_INVALID');
  }

  for (const response of [
    { subjects: [] },
    { noMaterialChange: true },
    { people: [] },
    { characters: [] },
    { states: [] },
    { 人物: [] },
    { 角色: [] },
    { 状态: [] },
  ]) {
    await assert.rejects(compileCseResponse({ response, ...options }), error => error.code === 'V3_CSE_FORMAT_INVALID');
  }

  const topLevelArray = await compileCseResponse({
    response: [{ subject: '甲', situational: [{ text: '确认门已锁好' }] }],
    ...options,
  });
  assert.deepEqual(topLevelArray.delta.subjectSnapshots[0].situational.map(item => item.text), ['确认门已锁好']);

  const singleSubjectContainer = await compileCseResponse({
    response: { characters: { subject: '甲', situational: [{ text: '保持警觉' }] } },
    ...options,
  });
  assert.deepEqual(singleSubjectContainer.delta.subjectSnapshots[0].situational.map(item => item.text), ['保持警觉']);

  const aliased = await compileCseResponse({
    response: { subjects: [], people: [{ subject: '甲', situational: [{ text: '别名候选有效' }] }] },
    ...options,
  });
  assert.deepEqual(aliased.delta.subjectSnapshots[0].situational.map(item => item.text), ['别名候选有效']);
  const nullStandard = await compileCseResponse({
    response: { subjects: null, people: [{ subject: '甲', situational: [{ text: '标准字段为空时读别名' }] }] },
    ...options,
  });
  assert.deepEqual(nullStandard.delta.subjectSnapshots[0].situational.map(item => item.text), ['标准字段为空时读别名']);
  const duplicatedFields = await compileCseResponse({
    response: { subjects: [{ subject: '甲', situational: [{ text: '重复字段内容' }] }], people: [{ subject: '甲', situational: [{ text: '重复字段内容' }] }] },
    ...options,
  });
  assert.deepEqual(duplicatedFields.delta.subjectSnapshots[0].situational.map(item => item.text), ['重复字段内容']);
  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '甲', situational: [{ text: '标准候选' }] }], people: [{ subject: '甲', situational: [{ text: '冲突别名候选' }] }] },
    ...options,
  }), error => error.code === 'V3_CSE_SUBJECT_RESULT_AMBIGUOUS');

  const partiallyValid = await compileCseResponse({
    response: { subjects: [null, { subject: '甲', situational: [{ text: '再次检查门锁' }, {}] }, { error: true }] },
    ...options,
  });
  assert.deepEqual(partiallyValid.delta.subjectSnapshots[0].situational.map(item => item.text), ['再次检查门锁']);
  assert.equal(partiallyValid.isolated.filter(item => item.code === 'V3_CSE_SUBJECT_UNBOUND').length, 2);
  assert.ok(partiallyValid.isolated.some(item => item.code === 'V3_CSE_OPTIONAL_ITEM_INVALID'));
});

test('CSE 全候选隔离会重试并失败，合法 no-op 夹坏项仍能保存', async () => {
  const tracked = [entities[0]];
  const firstEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '第一楼保持警惕。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: tracked, entities });
  const initial = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', adaptive: [{ text: '仍会谨慎观察' }] }] },
    envelope: firstEnvelope, previousCurrentState: null, now: NOW, deltaId: '73737373-1111-4111-8111-737373737373',
  });
  const previous = { id: '72727272-1111-4111-8111-727272727272', subjects: initial.delta.subjectSnapshots };
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '第二楼没有状态变化。'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: tracked, entities });
  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '林岚', core: null, adaptive: [{}, { text: 'toward 无法绑定', toward: '不存在的人' }], situational: [{ text: '' }] }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '74747474-1111-4111-8111-747474747474',
  }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');

  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '林岚', review: { core: [], adaptive: [] }, additions: { core: [], adaptive: [] }, situational: [{ text: '担心', toward: '不存在的人' }] }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '76767676-1111-4111-8111-767676767676',
  }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');

  const emptyTemplate = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', review: { core: [], adaptive: [] }, additions: { core: [], adaptive: [] }, situational: { self: [], relations: [] } }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '77777777-1111-4111-8111-777777777777',
  });
  assert.equal(emptyTemplate.delta.noMaterialChange, true);
  assert.equal(emptyTemplate.isolated.length, 0);

  const keptWithBadItem = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', review: { adaptive: [{ previousText: '仍会谨慎观察', action: 'keep' }] }, situational: [{ text: '' }] }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '75757575-1111-4111-8111-757575757575',
  });
  assert.equal(keptWithBadItem.delta.noMaterialChange, true);
  assert.ok(keptWithBadItem.isolated.some(item => item.code === 'V3_CSE_OPTIONAL_ITEM_INVALID'));

  let calls = 0;
  const runtime = runtimeHarness({ cse: options => { calls += 1; return { jsonData: { subjects: [{ subject: '林岚', adaptive: [{ text: '', toward: '不存在的人' }] }] } }; } });
  const state = await runtime.runtime.start().then(() => runtime.runtime.extractNext());
  assert.equal(calls, 3);
  assert.equal(state.cseFloors[0].status, 'failed');
  assert.equal(state.cseFloors[0].deltaId, null);
  const graph = await runtime.store.readReachable({ mode: 'runtime' });
  assert.equal(graph.stateDeltas.length, 0);
});

test('导入前情作为 CSE 独立作者背景，不进入证据目录或编译证据', async () => {
  const relevantPriorContext = '【用户导入的过去经历资料】\n【前情片段 3】\n甲过去曾在雪山受伤。';
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲今天状态平稳。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities, relevantPriorContext });
  assert.equal(envelope.request.payload.relevantPriorContext, relevantPriorContext);
  assert.equal(envelope.request.payload.evidenceSourceCatalog.some(item => item.source === 'relevantPriorContext'), false);
  assert.equal(envelope.scope.evidenceSources.some(item => item.source === 'relevantPriorContext'), false);
  assert.match(CSE_SYSTEM_PROMPT, /relevantPriorContext.*不是本楼证据/s);
  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '甲', additions: { adaptive: [{ text: '长期虚弱', evidence: [{ source: 'relevantPriorContext', quote: '雪山受伤' }] }] } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '90909090-1111-4111-8111-909090909090',
  }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED', '前情伪证据沿原编译机制不应被接受');
});

test('生产 CSE 请求 seam 固定样例允许自身空区与明确关系对象，且自定义引导不覆盖固定边界合同', async () => {
  const sampleEntities = entities.map(entity => entity.id === A ? { ...entity, displayName: '主体甲' }
    : entity.id === B ? { ...entity, displayName: '对象乙' } : entity);
  const sampleBaseline = { ...baseline, characterCard: { ...baseline.characterCard, name: '主体甲' } };
  const envelope = createCseEnvelope({
    floor: floor(FLOOR1, '误会已经解释，主体甲对对象乙说“我此刻仍难以完全信任你，暂时无法完全依赖你”。'),
    floorMemory: memory(MEMORY1),
    baseline: sampleBaseline,
    currentState: null,
    trackedSubjects: [sampleEntities.find(entity => entity.id === A)],
    entities: sampleEntities,
  });
  let sentSystemPrompt = '';
  let customCalls = 0;
  const result = await runCseRequest({
    generateAnalysisTask: async options => {
      customCalls += 1;
      sentSystemPrompt = options.systemPrompt;
      const heading = '推荐结构（展示一名正常人物复核后的完整情境列表；Core/Adaptive 沿原合同）：';
      const start = options.systemPrompt.indexOf(heading);
      assert.notEqual(start, -1, '实际发送的 systemPrompt 必须包含推荐 JSON');
      const jsonStart = options.systemPrompt.indexOf('\n', start) + 1;
      const end = options.systemPrompt.indexOf('\nreviewOnly 人物沿仅复核旧自动情境的合同；', jsonStart);
      assert.ok(end > jsonStart, '推荐 JSON 必须能从实际发送内容中完整截取');
      const recommendation = JSON.parse(options.systemPrompt.slice(jsonStart, end).trim());
      return { jsonData: { subjects: recommendation.subjects.map(subject => ({ subject: subject.subject, situational: subject.situational })) } };
    },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '25252525-2525-4252-8252-252525252525',
    promptGuidance: '自定义人物状态分析要求',
  });
  assert.equal(customCalls, 1, '自定义路径仍仅使用原有一次任务调用');
  const heading = '推荐结构（展示一名正常人物复核后的完整情境列表；Core/Adaptive 沿原合同）：';
  const recommendationStart = sentSystemPrompt.indexOf(heading);
  const recommendationJsonStart = sentSystemPrompt.indexOf('\n', recommendationStart) + 1;
  const recommendationEnd = sentSystemPrompt.indexOf('\nreviewOnly 人物沿仅复核旧自动情境的合同；', recommendationJsonStart);
  const recommendation = JSON.parse(sentSystemPrompt.slice(recommendationJsonStart, recommendationEnd).trim());
  const sampleSituation = recommendation.subjects[0].situational;
  assert.equal(recommendation.subjects[0].subject, '主体甲');
  assert.deepEqual(Object.keys(sampleSituation).sort(), ['relations', 'self'], '推荐 JSON 必须给齐两类完整分区');
  assert.deepEqual(sampleSituation.self, [], '完整分区允许自身无独立结果');
  assert.equal(sampleSituation.relations.length, 1, '推荐 JSON 示范对人情境');
  assert.equal(sampleSituation.relations[0].toward, '对象乙', '明确关系反应填写唯一对象');
  assert.match(sampleSituation.relations[0].text, /此刻|仍/);
  assert.doesNotMatch(sampleSituation.relations[0].text, /一贯|习惯|总是|长期倾向/);
  assert.match(sentSystemPrompt, /自定义人物状态分析要求/);
  assert.doesNotMatch(sentSystemPrompt, /你是“千千结”的人物状态理解器/);
  assert.match(sentSystemPrompt, /【Adaptive 更新步骤】/);
  assert.match(sentSystemPrompt, /【每楼当前状态复核】/);
  assert.match(sentSystemPrompt, /【双丝网职责】.*【固定事实与隐私边界】.*【补充分析指引】.*自定义人物状态分析要求/s);
  assert.match(sentSystemPrompt, /删去事件、传话和流程细节后，是否仍然留下有依据的独立人物判断、感受、态度、关系或应对结果/);
  assert.match(sentSystemPrompt, /关系反应可以通过明确指向对方的言语和行为表现/);
  assert.match(sentSystemPrompt, /同一楼、同一连续事件链中的多个动作、台词或多个 quote 始终只算一次事件证据/);
  assert.match(sentSystemPrompt, /新增 Adaptive 只能由明确作者设定、明确作者纠正，或正文明确回顾并证实多个彼此独立的既往事件形成重复模式/);
  assert.match(sentSystemPrompt, /两项有限历史例外是用户自身的独立历史检查任务.*本楼确认其当前适用的原句/s);
  assert.match(sentSystemPrompt, /situational 使用完整分区对象/);
  assert.match(sentSystemPrompt, /两区都明确为 \[\] 才清空整类/);
  assert.match(sentSystemPrompt, /结构不完整或省略分类沿用旧值/);
  assert.deepEqual(result.delta.subjectSnapshots[0].situational.map(item => [item.text, item.towardEntityId, item.visibility]), [
    [sampleSituation.relations[0].text, B, sampleSituation.relations[0].visibility],
  ]);

  let defaultSystemPrompt = '';
  let defaultCalls = 0;
  await runCseRequest({
    generateAnalysisTask: async options => {
      defaultCalls += 1;
      defaultSystemPrompt = options.systemPrompt;
      return { jsonData: reviewedCsePacket(options) };
    },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '26252525-2525-4252-8252-252525252525',
  });
  assert.equal(defaultCalls, 1, '默认路径仍仅使用原有一次任务调用');
  const defaultRecommendationStart = defaultSystemPrompt.indexOf(heading);
  const defaultRecommendationJsonStart = defaultSystemPrompt.indexOf('\n', defaultRecommendationStart) + 1;
  const defaultRecommendationEnd = defaultSystemPrompt.indexOf('\nreviewOnly 人物沿仅复核旧自动情境的合同；', defaultRecommendationJsonStart);
  const defaultRecommendation = JSON.parse(defaultSystemPrompt.slice(defaultRecommendationJsonStart, defaultRecommendationEnd).trim());
  assert.deepEqual(defaultRecommendation.subjects[0].situational, sampleSituation, '默认与自定义 guidance 共用固定推荐结构');
  assert.match(defaultSystemPrompt, /Adaptive.*可复用的当前长期模式/);
  assert.match(defaultSystemPrompt, /【Adaptive 更新步骤】/);
  assert.match(defaultSystemPrompt, /【每楼当前状态复核】/);
  assert.doesNotMatch(defaultSystemPrompt, /自定义人物状态分析要求/);
});

test('分区情境仅双空数组清空，结构缺失或全坏条目保留前态', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚继续整理资料。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities });
  const old = { id: '74747474-1111-4111-8111-747474747474', text: '仍在等回复', visibility: 'private', reason: '旧依据', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: '75757575-1111-4111-8111-757575757575' };
  const previousCurrentState = { subjects: [{ subjectEntityId: USER, core: [], adaptive: [], situational: [old] }] };
  const compile = (situational, suffix) => compileCseResponse({
    response: { subjects: [{ subject: '林岚', adaptive: [{ text: '仍会先核实消息' }], situational }] },
    envelope, previousCurrentState, now: NOW, deltaId: `72727272-1111-4111-8111-${suffix}`,
  });

  const missingPartition = await compile({ self: [{ text: '状态未确认' }] }, '000000000001');
  assert.deepEqual(missingPartition.delta.subjectSnapshots[0].situational.map(item => item.id), ['74747474-1111-4111-8111-747474747474']);
  assert.ok(missingPartition.isolated.some(item => item.field === 'situational' && item.code === 'V3_CSE_OPTIONAL_ITEM_INVALID'));

  const allInvalid = await compile({ self: [{ text: '' }], relations: [{ text: '对甲仍有戒心' }] }, '000000000002');
  assert.deepEqual(allInvalid.delta.subjectSnapshots[0].situational.map(item => item.id), ['74747474-1111-4111-8111-747474747474'], '过滤后为空的非空分区不等于显式清空');
  assert.ok(allInvalid.isolated.some(item => item.field === 'situational'));

  const partiallyValid = await compile({ self: [{ text: '仍有些疲惫' }], relations: [{ text: '仍在等甲回应', toward: '不存在的人' }] }, '000000000003');
  assert.deepEqual(partiallyValid.delta.subjectSnapshots[0].situational.map(item => [item.text, item.towardEntityId]), [['仍有些疲惫', null]]);
  assert.ok(partiallyValid.isolated.some(item => item.code === 'V3_CSE_TOWARD_UNBOUND'));

  const conflictingSelf = await compile({ self: [{ text: '仍有些疲惫', toward: '甲' }], relations: [{ text: '仍希望先听甲解释', toward: '甲' }] }, '000000000005');
  assert.deepEqual(conflictingSelf.delta.subjectSnapshots[0].situational.map(item => [item.text, item.towardEntityId]), [['仍希望先听甲解释', A]]);
  assert.ok(conflictingSelf.isolated.some(item => item.code === 'V3_CSE_OPTIONAL_ITEM_INVALID'), 'self 中出现对象只隔离该项，不挪入关系分区');

  const cleared = await compile({ self: [], relations: [] }, '000000000004');
  assert.deepEqual(cleared.delta.subjectSnapshots[0].situational, [], '仅双方都明确为空时清除整类');
});

test('分区情境按自身后关系顺序编译且共享120项总上限', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚正在整理资料，也回应甲。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities });
  const self = Array.from({ length: 119 }, (_, index) => ({ text: `自身状态${index}`, visibility: 'private' }));
  const relations = [
    { text: '仍愿意先听甲解释', toward: '甲', visibility: 'expressed' },
    { text: '之后再讨论', toward: '甲', visibility: 'expressed' },
  ];
  const result = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', situational: { self, relations } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '73737373-1111-4111-8111-737373737373',
  });
  const items = result.delta.subjectSnapshots[0].situational;
  assert.equal(items.length, 120);
  assert.deepEqual(items.slice(0, 119).map(item => item.text), self.map(item => item.text));
  assert.deepEqual(items.slice(119).map(item => [item.text, item.towardEntityId]), [['仍愿意先听甲解释', A]]);
});

test('分区情境错组只承接唯一旧项，正确回抄优先且离场复核和冷读一致', async () => {
  const firstFloor = floor(FLOOR1, '甲和乙谈了上次的误会。');
  const secondFloor = floor(FLOOR2, '甲独自在场。');
  const createEnvelope = (target, floorMemory, currentState, trackedSubjects) => createCseEnvelope({
    floor: target, floorMemory, baseline, currentState, trackedSubjects, entities,
  });
  const self = { text: '准备重新考虑判断', visibility: 'private' };
  const retained = { text: '对乙被误会一事仍有愧疚', toward: '乙', visibility: 'private', reason: '旧根据', quantification: { expression: 18 } };
  const duplicate = { ...retained, text: '对乙仍有感谢', visibility: 'expressed' };
  const ambiguous = { ...retained, text: '听到乙的解释后仍在犹豫' };
  const ambiguousWithoutTarget = { ...self, text: '仍在怀疑之前的判断' };
  const absent = { text: '对甲仍有顾虑', toward: '甲', visibility: 'private' };
  const absentSelf = { text: '仍在等新的消息', visibility: 'observable' };
  const first = await compileCseResponse({
    response: { subjects: [
      { subject: '甲', situational: { self: [self, ambiguousWithoutTarget],
        relations: [retained, duplicate, ambiguous, ambiguous, { ...ambiguousWithoutTarget, toward: '乙' }] } },
      { subject: '乙', situational: { self: [absentSelf], relations: [absent] } },
    ] }, envelope: createEnvelope(firstFloor, memory(MEMORY1), null, entities.slice(1)), previousCurrentState: null,
    now: NOW, deltaId: 'a152a152-1111-4111-8111-111111111111',
  });
  const replay = stateDeltas => replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id,
    floors: [firstFloor, secondFloor], stateDeltas, now: NOW });
  const previous = await replay([first.delta]);
  const envelope = createEnvelope(secondFloor, memory(MEMORY2), previous, [entities[1]]);
  assert.equal(envelope.scope.trackedBindings.find(binding => binding.entityId === B).reviewOnly, true);
  const replacement = { text: '已接受林岚的说明', toward: '林岚', visibility: 'observable' };
  const next = await compileCseResponse({
    response: { subjects: [{ subject: '甲', situational: {
      self: [
        { ...retained, reason: '新说明', quantification: { expression: 99 } }, retained, duplicate, ambiguous,
        { ...retained, visibility: 'shared' }, { ...retained, visibility: undefined },
        { ...retained, toward: '林岚' }, { ...retained, target: '林岚' },
        { ...retained, text: '错组新情境' },
      ],
      relations: [self, ambiguousWithoutTarget, { ...duplicate, quantification: { expression: 41 } }, replacement],
    } }, { subject: '乙', situational: { self: [absentSelf, absent], relations: [] } }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: 'a152a152-2222-4222-8222-222222222222',
  });
  const [oldA, oldB] = previous.subjects.map(subject => subject.situational);
  const [oldSelf, , oldRetained, oldDuplicate] = oldA;
  const [newA, newB] = next.delta.subjectSnapshots.map(subject => subject.situational);
  assert.deepEqual(newA.slice(0, 2), [oldSelf, { ...oldDuplicate, quantification: { expression: 41 } }]);
  assert.deepEqual(newA.slice(2).map(item => item.text), [replacement.text, retained.text]);
  assert.deepEqual(newA[3], oldRetained);
  assert.deepEqual(newB, oldB);
  assert.equal(next.isolated.length, 7);
  assert.equal(next.delta.fixedChanges.some(subject => subject.items.some(change => change.before?.id === oldRetained.id)), false);
  const cold = await replay([first.delta, JSON.parse(JSON.stringify(next.delta))]);
  assert.deepEqual(cold.subjects.map(subject => subject.situational), [newA, newB]);

  const allMisplaced = { subject: '甲', situational: { self: [retained, { text: '错组新情境', toward: '乙' }], relations: [] } };
  const compile = subjects => compileCseResponse({ response: { subjects }, envelope,
    previousCurrentState: previous, now: NOW, deltaId: 'a152a152-3333-4333-8333-333333333333' });
  await assert.rejects(compile([allMisplaced]), { code: 'V3_CSE_ALL_CANDIDATES_ISOLATED' });
  const withAdaptive = await compile([{ ...allMisplaced, adaptive: [{ text: '习惯先核对来龙去脉' }] }]);
  assert.deepEqual(withAdaptive.delta.subjectSnapshots[0].situational, oldA);
});

test('CSE 真实 compact 路由在503与无业务 JSON 间共享总预算，第三次 HTTP 成功且输入不变', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲今天状态平稳。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const bodies = [];
  let fetches = 0;
  const router = analysisRouter(async (_path, options) => {
    bodies.push(JSON.parse(options.body));
    fetches += 1;
    if (fetches === 1) return compactResponse('', 503);
    if (fetches === 2) return compactResponse('{}');
    return compactResponse(JSON.stringify(reviewedCsePacket(envelope)));
  });
  const result = await runCseRequest({ generateAnalysisTask: router.generateAnalysisTask, envelope, previousCurrentState: null, now: NOW, deltaId: '26252525-2525-4252-8252-252525252525' });
  assert.equal(fetches, 3);
  assert.equal(result.attempts, 2);
  assert.equal(result.transportAttempts, 3);
  assert.equal(result.delta.noMaterialChange, true);
  assert.deepEqual(bodies.map(body => body.messages), [bodies[0].messages, bodies[0].messages, bodies[0].messages]);
});

test('CSE 三次无业务 JSON 只发三个 HTTP，并保留最后格式错误与3/3诊断', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲今天状态平稳。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  let fetches = 0;
  const replies = ['null', '{"error":"示例错误"}', '{"type":"object","properties":{"subjects":{"type":"array"}}}'];
  const router = analysisRouter(async () => { const reply = replies[fetches]; fetches += 1; return compactResponse(reply); });
  let failure;
  try { await runCseRequest({ generateAnalysisTask: router.generateAnalysisTask, envelope, previousCurrentState: null, now: NOW, deltaId: '27252525-2525-4252-8252-252525252525' }); }
  catch (error) { failure = error; }
  assert.equal(fetches, 3);
  assert.equal(failure.code, 'V3_CSE_FORMAT_INVALID');
  assert.match(failure.message, /^已尝试 3 次仍失败：/);
  assert.equal(failure.cseDiagnostics.attempts, 3);
  assert.equal(failure.cseDiagnostics.transportAttempts, 3);
});

test('CSE Phase A 并发写入保留记录，完成后仍按 run → checkpoint → root 屏障提交且同 root 不整图回读', async () => {
  const phaseTypes = new Set(['entity', 'stateDelta', 'currentState', 'index']);
  const expectedPhaseTypes = new Set(['stateDelta', 'currentState']);
  const observedPhaseTypes = new Set();
  let measuring = false;
  let activePuts = 0;
  let maximumPuts = 0;
  let phaseStarts = 0;
  let phaseCompletions = 0;
  let releasePhase;
  let firstWaveResolve;
  let readMarker = 0;
  let backendReadMarker = 0;
  const phaseGate = new Promise(resolve => { releasePhase = resolve; });
  const firstWave = new Promise(resolve => { firstWaveResolve = resolve; });
  const barriers = [];
  let h;
  h = runtimeHarness({
    cse: options => {
      measuring = true;
      readMarker = h.readModes.length;
      backendReadMarker = h.backend.getCalls.length;
      return { jsonData: reviewedCsePacket(options) };
    },
    backendOptions: {
      beforePut: async ({ data }) => {
        if (!measuring) return;
        if (phaseTypes.has(data.recordType)) {
          phaseStarts += 1;
          observedPhaseTypes.add(data.recordType);
          activePuts += 1;
          maximumPuts = Math.max(maximumPuts, activePuts);
          if ([...expectedPhaseTypes].every(type => observedPhaseTypes.has(type))) firstWaveResolve();
          await phaseGate;
          activePuts -= 1;
          phaseCompletions += 1;
          return;
        }
        barriers.push({ type: data.recordType, activePuts, phaseStarts, phaseCompletions });
      },
    },
  });

  const pending = h.runtime.start().then(() => h.runtime.extractNext());
  await firstWave;
  assert.equal(maximumPuts, expectedPhaseTypes.size);
  assert.equal(barriers.length, 0, '首批 Phase A 未完成前不得写 run/checkpoint/root');
  releasePhase();
  const state = await pending;

  assert.equal(state.cseReady, true);
  assert.deepEqual([...observedPhaseTypes].sort(), [...expectedPhaseTypes].sort());
  assert.equal(observedPhaseTypes.has('index'), false, '复用索引不得进入 Phase A 写入');
  assert.deepEqual(barriers.map(item => item.type), ['run', 'checkpoint', 'root']);
  assert.ok(barriers.every(item => item.activePuts === 0 && item.phaseCompletions === item.phaseStarts));
  assert.deepEqual(h.readModes.slice(readMarker), []);
  assert.equal(h.backend.getCalls.slice(backendReadMarker).filter(key => key === 'v3-root').length >= 1, true);
});

test('摘要与双丝网分批封存，新增楼和摘要复用重放一致的当前状态', async () => {
  const h = runtimeHarness();
  const batches = [];
  h.backend.client.putMany = async (collection, records, options) => {
    assert.equal(options.serialBudget, true);
    batches.push(records.map(item => item.data.recordType));
    return Promise.all(records.map(async item => ({ recordId: item.recordId, status: 200,
      envelope: await h.backend.client.put(collection, item.recordId, item.data, item.expectedRevision) })));
  };
  await h.runtime.start();
  await h.runtime.extractNext();
  assert.deepEqual(batches, [['run', 'checkpoint'], ['run', 'checkpoint']]);
  const initial = await h.store.readReachable();
  h.context.chat.push(assistant('新回复。'));
  await h.foundationRuntime.refreshStatus();
  await h.runtime.refreshStatus();
  const floorId = h.runtime.getState().floors.at(-1).floorId;
  await h.runtime.extractFloor(floorId, { analyzeState: false });
  const appended = await h.store.readReachable();
  assert.equal(appended.floorMemories.length, initial.floorMemories.length + 1);
  assert.deepEqual(appended.currentStates, initial.currentStates);
  assert.equal(batches.length, 3);
  assert.equal([...h.backend.records.keys()].filter(key => key.includes('/v3-current-state-')).length, 1);
});

test('CSE 等待模型期间只追加后楼及后楼摘要时按原前缀提交，并保留最新后缀图', async () => {
  let releaseCse;
  let markStarted;
  const cseStarted = new Promise(resolve => { markStarted = resolve; });
  const h = runtimeHarness({
    cse: options => new Promise(resolve => {
      releaseCse = () => resolve({ jsonData: reviewedCsePacket(options) });
      markStarted();
    }),
  });
  const firstPending = h.runtime.start().then(() => h.runtime.extractNext());
  await cseStarted;
  const targetFloorId = h.runtime.getState().floors[0].floorId;

  h.context.chat.push(assistant('追加回复使原尾楼成为稳定后缀。'));
  const suffixWriter = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat });
  await suffixWriter.runtime.start();
  await suffixWriter.foundationRuntime.refreshStatus();
  await suffixWriter.runtime.refreshStatus();
  const suffixFloor = suffixWriter.runtime.getState().floors.at(-1);
  assert.notEqual(suffixFloor.floorId, targetFloorId);
  await suffixWriter.runtime.extractFloor(suffixFloor.floorId, { analyzeState: false });
  const beforeRelease = await suffixWriter.store.readReachable({ mode: 'runtime' });
  const suffixMemory = beforeRelease.floorMemories.find(item => item.floorId === suffixFloor.floorId && item.recordStatus === 'active');
  assert.ok(suffixMemory);

  releaseCse();
  await firstPending;
  const after = await h.store.readReachable({ mode: 'runtime' });
  assert.deepEqual(after.floors.map(item => item.id), beforeRelease.floors.map(item => item.id));
  assert.ok(after.floorMemories.some(item => item.id === suffixMemory.id), 'CSE 提交不得丢失并发新增的后缀摘要');
  assert.equal(after.stateDeltas.length, 1);
  assert.equal(after.stateDeltas[0].floorId, targetFloorId);
  assert.equal(h.runtime.getState().lastCseError, null);
});

test('CSE 模型在途时固定本次来源，后续重算才读取更新的人设、角色卡和作者注释', async () => {
  let releaseFirst;
  let markStarted;
  let callCount = 0;
  const requests = [];
  const started = new Promise(resolve => { markStarted = resolve; });
  const h = runtimeHarness({
    cse: options => {
      requests.push(JSON.parse(options.taskMessages[0].content));
      callCount += 1;
      if (callCount === 1) return new Promise(resolve => { releaseFirst = () => resolve({ jsonData: reviewedCsePacket(options) }); markStarted(); });
      return { jsonData: reviewedCsePacket(options) };
    },
  });
  const pending = h.runtime.start().then(() => h.runtime.extractNext());
  await started;
  h.context.powerUserSettings.persona_description = '模型在途时更新的人设';
  h.context.characters[0].data.description = '模型在途时更新的角色描述';
  h.context.chatMetadata.note_prompt = '模型在途时更新的作者注释';
  releaseFirst();
  let state = await pending;
  assert.equal(state.cseReady, true, '来源在模型调用后变化不应使已冻结请求失效');
  assert.equal(requests[0].payload.relevantBaseline.userPersona.description, '调查员林岚');
  assert.equal(requests[0].payload.relevantBaseline.characterCard.description, '角色描述');
  assert.equal(requests[0].payload.relevantBaseline.authorNote, null);

  const floorId = state.floors[0].floorId;
  state = await h.runtime.extractFloor(floorId);
  assert.equal(requests.length, 1, '摘要重提不得自动再次分析已有 CSE');
  state = await h.runtime.retryStateAnalysis(floorId);
  assert.equal(state.cseFloors[0].status, 'noChange');
  assert.equal(state.cseReady, true);
  assert.equal(requests[1].payload.relevantBaseline.userPersona.description, '模型在途时更新的人设');
  assert.equal(requests[1].payload.relevantBaseline.characterCard.description, '模型在途时更新的角色描述');
  assert.equal(requests[1].payload.relevantBaseline.authorNote.content, '模型在途时更新的作者注释');
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const savedBaseline = h.backend.records.get(`chat-${CHAT}/v3-baseline-${root.baselineId}`).data;
  assert.equal(savedBaseline.userPersona.description, '调查员林岚', '请求来源更新不得回写 immutable baseline');
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  const run = h.backend.records.get(`chat-${CHAT}/v3-run-${checkpoint.runId}`).data;
  assert.ok(run.diagnostics.sourceSelection.sourceFingerprint.startsWith('sha256:'));
  assert.equal(JSON.stringify(run.diagnostics.sourceSelection).includes('模型在途时更新'), false, '提交诊断不得保存来源正文');
});

test('CSE 关联世界书读取失败时不调用分析 API，并保留不含正文的内部诊断', async () => {
  const h = runtimeHarness();
  h.context.characters[0].data.extensions.world = '缺失书';
  const state = await h.runtime.start().then(() => h.runtime.extractNext());
  assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, 0);
  assert.equal(state.cseFloors[0].status, 'failed');
  assert.equal(state.lastCseError.code, 'V3_CSE_SOURCE_READ_FAILED');
  assert.deepEqual(state.lastCseError.diagnostics.missingBooks, ['缺失书']);
  assert.equal(JSON.stringify(state.lastCseError.diagnostics).includes('启用作者设定'), false);
});

test('CSE retryable 失败提示按真实失败累计，成功提交只清本楼', async () => {
  const values = new Map();
  const failureStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  let fail = true;
  const h = runtimeHarness({
    failureStorage,
    cse: options => {
      if (fail) throw Object.assign(new Error('受控 CSE 失败'), { code: 'TEST_CSE_FAILED' });
      return { jsonData: reviewedCsePacket(options) };
    },
  });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  const floorId = state.floors[0].floorId;
  const key = [...values.keys()][0];
  assert.equal(JSON.parse(values.get(key)).cseFailures[floorId].count, 1);
  state = await h.runtime.retryStateAnalysis(floorId);
  assert.equal(JSON.parse(values.get(key)).cseFailures[floorId].count, 2);
  assert.equal(state.cseFloors[0].status, 'failed');

  fail = false;
  state = await h.runtime.retryStateAnalysis(floorId);
  assert.equal(state.cseFloors[0].status, 'noChange');
  assert.equal(state.cseFloors[0].error, null);
  assert.equal(values.has(key), false, '真实提交成功后应清对应楼提示');
});

test('CSE 等待模型期间目标活动摘要被替换时保持 stale，旧结果不写入新 root', async () => {
  let releaseCse;
  let markStarted;
  const cseStarted = new Promise(resolve => { markStarted = resolve; });
  const failureValues = new Map();
  const h = runtimeHarness({
    failureStorage: { getItem: key => failureValues.get(key) ?? null, setItem: (key, value) => failureValues.set(key, value), removeItem: key => failureValues.delete(key) },
    cse: options => new Promise(resolve => {
      releaseCse = () => resolve({ jsonData: reviewedCsePacket(options) });
      markStarted();
    }),
  });
  const firstPending = h.runtime.start().then(() => h.runtime.extractNext());
  await cseStarted;
  const targetFloorId = h.runtime.getState().floors[0].floorId;
  const competing = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat });
  await competing.runtime.start();
  await competing.runtime.editSummary(targetFloorId, '并发替换后的有效摘要');
  const changed = await competing.store.readReachable({ mode: 'runtime' });
  const changedMemoryId = changed.floorMemories.find(item => item.floorId === targetFloorId && item.recordStatus === 'active')?.id;

  releaseCse();
  await firstPending;
  const after = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(after.floorMemories.find(item => item.floorId === targetFloorId && item.recordStatus === 'active')?.id, changedMemoryId);
  assert.equal(after.stateDeltas.length, 0, '目标摘要改变后迟到 CSE 不得写入 delta');
  assert.equal(h.runtime.getState().lastCseError?.code, 'V3_CSE_STALE');
  assert.equal(failureValues.size, 0, 'stale/Abort 不能写持久失败提示');
});

test('CSE root 校验复用已确认内容，checkpoint 后真读run与保留index且全部读完才CAS', async () => {
  const expectedKinds = new Set(['index', 'run']);
  const seenKinds = new Set();
  const activeByKind = new Map();
  const maximumByKind = new Map();
  const measuredKeys = [];
  const rootBarriers = [];
  let measuring = false;
  let checkpointRead = false;
  let activeReads = 0;
  let maximumReads = 0;
  let startedReads = 0;
  let completedReads = 0;
  let releaseReads;
  let allKindsResolve;
  const readGate = new Promise(resolve => { releaseReads = resolve; });
  const allKindsStarted = new Promise(resolve => { allKindsResolve = resolve; });
  const kindOf = key => {
    if (key.startsWith('v3-floor-memory-')) return 'floorMemory';
    if (key.startsWith('v3-floor-')) return 'floor';
    if (key.startsWith('v3-index-')) return 'index';
    if (key.startsWith('v3-run-')) return 'run';
    if (key.startsWith('v3-entity-')) return 'entity';
    if (key.startsWith('v3-baseline-')) return 'baseline';
    if (key.startsWith('v3-state-delta-')) return 'stateDelta';
    if (key.startsWith('v3-current-state-')) return 'currentState';
    return null;
  };
  const longChat = [user('继续'), ...Array.from({ length: 36 }, (_, index) => assistant(index === 0 ? '裴晚生提醒你带伞。' : `稳定楼 ${index + 1}`))];
  const h = runtimeHarness({
    chat: longChat,
    backendOptions: {
      beforeGet: async ({ key }) => {
        if (!measuring) return;
        measuredKeys.push(key);
        if (!checkpointRead) {
          assert.match(key, /^v3-checkpoint-/);
          checkpointRead = true;
          return;
        }
        const kind = kindOf(key);
        assert.ok(kind, `未知校验记录：${key}`);
        seenKinds.add(kind);
        startedReads += 1;
        activeReads += 1;
        maximumReads = Math.max(maximumReads, activeReads);
        const kindActive = (activeByKind.get(kind) ?? 0) + 1;
        activeByKind.set(kind, kindActive);
        maximumByKind.set(kind, Math.max(maximumByKind.get(kind) ?? 0, kindActive));
        if ([...expectedKinds].every(value => seenKinds.has(value))) allKindsResolve();
        await readGate;
        activeByKind.set(kind, activeByKind.get(kind) - 1);
        activeReads -= 1;
        completedReads += 1;
      },
      beforePut: async ({ data }) => {
        if (data.recordType === 'checkpoint' && data.capabilities.cseReady) measuring = true;
        if (measuring && data.recordType === 'root') rootBarriers.push({ activeReads, startedReads, completedReads });
      },
    },
  });

  const pending = h.runtime.start().then(() => h.runtime.extractNext());
  let timeoutId;
  await Promise.race([
    allKindsStarted,
    new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error('提交校验未跨全部记录类别启动')), 3000); }),
  ]);
  clearTimeout(timeoutId);
  assert.ok(activeReads > 1, 'run 与保留index必须真实重叠');
  assert.ok(maximumReads <= 17, '真读校验结构上限不得超过 16 个 index 与一个 run');
  for (const kind of expectedKinds) assert.ok((maximumByKind.get(kind) ?? 0) <= 16, `${kind} 单类读取超过 16 路`);
  assert.deepEqual(rootBarriers, [], '读回校验仍在途时不得发 root CAS');
  releaseReads();
  const state = await pending;
  assert.equal(state.cseReady, true);
  assert.deepEqual(rootBarriers, [{ activeReads: 0, startedReads, completedReads: startedReads }]);

  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  const expectedKeys = [
    `v3-checkpoint-${checkpoint.id}`,
    ...Object.values(root.indexManifest).flat(),
    `v3-run-${checkpoint.runId}`,
  ];
  assert.deepEqual(measuredKeys.slice().sort(), expectedKeys.slice().sort(), '热表提交只真读可变/封口记录且无多余读取');
});

test('确认表 invalidate 后缺任一业务记录仍不能提交 root', async () => {
  const cases = [
    ['floorMemories', 'v3-floor-memory-', 'V3_STORE_FLOOR_MEMORY_MISSING'],
    ['entities', 'v3-entity-', 'V3_STORE_ENTITY_MISSING'],
    ['stateDeltas', 'v3-state-delta-', 'V3_STORE_STATE_DELTA_MISSING'],
    ['currentStates', 'v3-current-state-', 'V3_STORE_CURRENT_STATE_MISSING'],
  ];
  for (const [field, prefix, code] of cases) {
    const h = runtimeHarness();
    await h.runtime.start().then(() => h.runtime.extractNext());
    const rootKey = `chat-${CHAT}/v3-root`;
    const rootEnvelope = structuredClone(h.backend.records.get(rootKey));
    const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${rootEnvelope.data.headCheckpointId}`).data;
    const recordId = checkpoint.producedRefs[field][0];
    assert.ok(recordId, `${field} fixture 应包含业务记录`);
    h.backend.records.delete(`chat-${CHAT}/${prefix}${recordId}`);
    h.store.invalidate();
    const rootPutsBefore = h.backend.getRootPuts();
    await assert.rejects(h.store.commitRoot(rootEnvelope.data, rootEnvelope.revision), error => error?.code === code);
    assert.equal(h.backend.getRootPuts(), rootPutsBefore, `${field} 缺失时不得发 root PUT`);
    assert.deepEqual(h.backend.records.get(rootKey), rootEnvelope);
  }
});

test('CSE Phase A 首个 conflict 后停止领取新记录并等待在途写入，且不发布 run/checkpoint/root', async () => {
  const phaseTypes = new Set(['entity', 'stateDelta', 'currentState', 'index']);
  const expectedPhaseTypes = new Set(['stateDelta', 'currentState']);
  const observedPhaseTypes = new Set();
  let measuring = false;
  let phaseStarts = 0;
  let activePuts = 0;
  let releaseConflict;
  let releaseInflight;
  let firstWaveResolve;
  const conflictGate = new Promise(resolve => { releaseConflict = resolve; });
  const inflightGate = new Promise(resolve => { releaseInflight = resolve; });
  const firstWave = new Promise(resolve => { firstWaveResolve = resolve; });
  const barriers = [];
  const h = runtimeHarness({
    cse: options => { measuring = true; return { jsonData: reviewedCsePacket(options) }; },
    backendOptions: {
      beforePut: async ({ data }) => {
        if (!measuring) return;
        if (!phaseTypes.has(data.recordType)) { barriers.push(data.recordType); return; }
        phaseStarts += 1;
        observedPhaseTypes.add(data.recordType);
        activePuts += 1;
        const ordinal = phaseStarts;
        if ([...expectedPhaseTypes].every(type => observedPhaseTypes.has(type))) firstWaveResolve();
        if (ordinal === 1) {
          await conflictGate;
          activePuts -= 1;
          throw Object.assign(new Error('受控 Phase A conflict'), { status: 409 });
        }
        await inflightGate;
        activePuts -= 1;
      },
    },
  });

  let settled = false;
  const pending = h.runtime.start().then(() => h.runtime.extractNext()).finally(() => { settled = true; });
  await firstWave;
  const startedBeforeConflict = phaseStarts;
  assert.equal(startedBeforeConflict, expectedPhaseTypes.size);
  releaseConflict();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(phaseStarts, startedBeforeConflict, '发现首错后不得继续领取新的 Phase A 记录');
  assert.equal(settled, false, '仍有在途写入时不得提前结束操作');
  assert.equal(activePuts, startedBeforeConflict - 1);
  assert.deepEqual(barriers, []);

  releaseInflight();
  const state = await pending;
  assert.equal(activePuts, 0);
  assert.equal(state.cseFloors[0].status, 'failed');
  assert.equal(state.lastCseError.code, 'V3_CSE_PERSIST_FAILED');
  assert.deepEqual(barriers, [], 'Phase A 失败后不得写 run/checkpoint/root');
});

test('CSE Phase A 全批保留记录在途时失效会等待收拢且不发布新 root', async () => {
  const phaseTypes = new Set(['entity', 'stateDelta', 'currentState', 'index']);
  const expectedPhaseTypes = new Set(['stateDelta', 'currentState']);
  const observedPhaseTypes = new Set();
  let measuring = false;
  let phaseStarts = 0;
  let activePuts = 0;
  let releaseInflight;
  let firstWaveResolve;
  const inflightGate = new Promise(resolve => { releaseInflight = resolve; });
  const firstWave = new Promise(resolve => { firstWaveResolve = resolve; });
  const barriers = [];
  const h = runtimeHarness({
    cse: options => { measuring = true; return { jsonData: reviewedCsePacket(options) }; },
    backendOptions: {
      beforePut: async ({ data }) => {
        if (!measuring) return;
        if (!phaseTypes.has(data.recordType)) { barriers.push(data.recordType); return; }
        phaseStarts += 1;
        observedPhaseTypes.add(data.recordType);
        activePuts += 1;
        if ([...expectedPhaseTypes].every(type => observedPhaseTypes.has(type))) firstWaveResolve();
        await inflightGate;
        activePuts -= 1;
      },
    },
  });

  await h.runtime.start();
  let settled = false;
  const pending = h.runtime.extractNext().finally(() => { settled = true; });
  await firstWave;
  const startedBeforeInvalidation = phaseStarts;
  assert.equal(startedBeforeInvalidation, expectedPhaseTypes.size);
  const rootBeforeInvalidation = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-root`).data);
  h.runtime.invalidate();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(phaseStarts, startedBeforeInvalidation);
  assert.equal(activePuts, startedBeforeInvalidation);
  assert.equal(settled, false, '失效后仍须等待已在途的整批写入收拢');
  assert.deepEqual(barriers, []);

  releaseInflight();
  await pending;
  assert.equal(activePuts, 0);
  assert.equal(phaseStarts, startedBeforeInvalidation, '失效后不得领取新的 Phase A 记录');
  assert.deepEqual(barriers, [], '失效后不得写 run/checkpoint/root');
  assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-root`).data, rootBeforeInvalidation);
});

test('CSE 真实请求链只在 finish_reason=stop 且唯一缺人物右花括号时有限补齐', async () => {
  const trackedEntities = [...entities, ...Array.from({ length: 9 }, (_, index) => ({
    id: `${String(index + 4).padStart(8, '0')}-2222-4222-8222-${String(index + 4).padStart(12, '0')}`,
    entityType: 'person',
    displayName: `虚构人物-${index + 4}`,
    aliases: [],
    specialRole: 'none',
  }))];
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '虚构楼层正文'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: trackedEntities, entities: trackedEntities });
  const packet = {
    subjects: trackedEntities.map((entity, index) => ({
      subject: entity.displayName,
      situational: [{ text: `虚构状态-${index + 1}`, visibility: 'observable', reason: `虚构证据-${index + 1}`, origin: 'floor' }],
      changeSummary: [`虚构变化-${index + 1}`],
    })),
    noMaterialChange: false,
  };
  const complete = JSON.stringify(packet);
  const missingAt = complete.lastIndexOf('}],"noMaterialChange"');
  assert.ok(missingAt > 0);
  const uniquelyRepairable = `${complete.slice(0, missingAt)}${complete.slice(missingAt + 1)}`;
  const fenced = `以下为结果：\n\`\`\`json\n${uniquelyRepairable}\n\`\`\``;
  const run = finishReason => runCseRequest({
    generateAnalysisTask: async () => ({ textData: fenced, taskMetadata: finishReason === undefined ? {} : { finishReason } }),
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '16161616-1616-4161-8161-161616161616',
  });

  const recovered = await run('stop');
  assert.equal(recovered.delta.subjectSnapshots.length, 12);
  assert.deepEqual(recovered.delta.subjectSnapshots.map(subject => subject.situational[0].text), Array.from({ length: 12 }, (_, index) => `虚构状态-${index + 1}`));
  assert.deepEqual(recovered.delta.subjectSnapshots[11].changeSummary, ['新增情境状态：虚构状态-12（信息范围：可观察；来源：本楼）']);
  assert.equal(recovered.metadata.finishReason, 'stop');

  const symbolPacket = '{"subjects":[{"subject":"林岚",situational:[{"text":"保持警觉","visibility":"observable"}]}]}';
  const symbolRecovered = await runCseRequest({
    generateAnalysisTask: async () => ({ textData: symbolPacket, taskMetadata: { finishReason: 'stop' } }),
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '18181818-1818-4181-8181-181818181818',
  });
  assert.equal(symbolRecovered.delta.subjectSnapshots[0].situational[0].text, '保持警觉');
  const fencedSymbolRecovered = await compileCseResponse({
    response: `说明如下：\n\`\`\`json\n${symbolPacket}\n\`\`\`\n完毕。`,
    finishReason: 'stop',
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '20202020-2020-4202-8202-202020202020',
  });
  assert.equal(fencedSymbolRecovered.delta.subjectSnapshots[0].situational[0].text, '保持警觉');
  const legalWrapped = '说明：{"subjects":[{"subject":"林岚","situational":[{"text":"合法片段"}]}]} 完毕。';
  const legalWrappedResult = await compileCseResponse({ response: legalWrapped, finishReason: 'stop', envelope, previousCurrentState: null, now: NOW, deltaId: '21212121-2121-4212-8212-212121212121' });
  assert.equal(legalWrappedResult.delta.subjectSnapshots[0].situational[0].text, '合法片段');
  await assert.rejects(
    compileCseResponse({ response: symbolPacket, envelope, previousCurrentState: null, now: NOW, deltaId: '19191919-1919-4191-8191-191919191919' }),
    error => error.code === 'V3_CSE_FORMAT_INVALID',
  );
  await assert.rejects(
    compileCseResponse({ response: `说明：${symbolPacket} 完毕。`, finishReason: 'stop', envelope, previousCurrentState: null, now: NOW, deltaId: '22222222-2222-4222-8222-222222222222' }),
    error => error.code === 'V3_CSE_FORMAT_INVALID',
  );

  await assert.rejects(run(), error => error.code === 'V3_CSE_FORMAT_INVALID');
  await assert.rejects(run('length'), error => error.code === 'V3_CSE_FORMAT_INVALID');

  const rejects = async response => assert.rejects(
    compileCseResponse({ response, finishReason: 'stop', envelope, previousCurrentState: null, now: NOW, deltaId: '17171717-1717-4171-8171-171717171717' }),
    error => error.code === 'V3_CSE_FORMAT_INVALID',
  );
  await rejects('{"subjects":[{"subject":"林岚","situational":[{"text":"未写完');
  await rejects('{"subjects":[{"subject":"林岚"');
  const prior = await compileCseResponse({
    response: { subjects: [{ subject: trackedEntities[0].displayName, core: ['已有核心'], adaptive: [{ text: '已有倾向' }] }] },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '37373737-1111-4111-8111-373737373737',
  });
  const priorState = await replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: [floor(FLOOR1, '此前中性正文')],
    floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }],
    stateDeltas: [prior.delta],
    now: NOW,
  });
  const continuationFloor = floor(FLOOR2, '后续中性正文');
  const continuationMemory = { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' };
  const continuationEnvelope = createCseEnvelope({ floor: continuationFloor, floorMemory: continuationMemory, baseline, currentState: priorState, trackedSubjects: trackedEntities, entities: trackedEntities });
  const singletonRecovered = await compileCseResponse({
    response: `{"subjects":{"subject":"${trackedEntities[0].displayName}","situational":{"self":[],"relations":[]}}`,
    finishReason: 'stop',
    envelope: continuationEnvelope,
    previousCurrentState: priorState,
    now: NOW,
    deltaId: '38383838-1111-4111-8111-383838383838',
  });
  const recoveredSingleton = singletonRecovered.delta.subjectSnapshots.find(subject => subject.subjectEntityId === trackedEntities[0].id);
  assert.deepEqual(recoveredSingleton.core.map(item => item.text), ['已有核心']);
  assert.deepEqual(recoveredSingleton.adaptive.map(item => item.text), ['已有倾向']);
});

test('CSE 中段缺失人物右花括号时只归一同人物情境并保留已有状态', async () => {
  const firstFloor = floor(FLOOR1, '前一楼中性正文');
  const firstMemory = memory(MEMORY1);
  const seedEnvelope = createCseEnvelope({ floor: firstFloor, floorMemory: firstMemory, baseline, currentState: null, trackedSubjects: [entities[1], entities[2]], entities });
  const seed = await compileCseResponse({
    response: { subjects: [{ subject: '甲', core: ['重视边界'], adaptive: [{ text: '先观察再回应', toward: '乙', visibility: 'observable' }] }] },
    envelope: seedEnvelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '31313131-1111-4111-8111-313131313131',
  });
  const previous = await replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: [firstFloor],
    floorMemories: [firstMemory],
    stateDeltas: [seed.delta],
    now: NOW,
  });
  const quote = '正文中可定位的中性原句';
  const nextFloor = floor(FLOOR2, quote);
  const nextMemory = memory(MEMORY2);
  const envelope = createCseEnvelope({ floor: nextFloor, floorMemory: nextMemory, baseline, currentState: previous, trackedSubjects: [entities[1], entities[2]], entities });
  const packet = {
    subjects: [
      {
        subject: '甲',
        review: { situational: [{ text: '暂时保持警觉', toward: '乙', visibility: 'private', reason: '仍在核实情况', origin: 'floor' }] },
        additions: { adaptive: [{ text: '会逐字记录约定', toward: '乙', visibility: 'observable', reason: '正文中的明确做法', evidence: [{ source: 'canonicalContent', quote }] }] },
      },
      { subject: '乙', situational: [] },
    ],
    padding: '中性填充'.repeat(30),
  };
  const complete = JSON.stringify(packet);
  const boundary = complete.indexOf('},{"subject":"乙"');
  assert.ok(boundary > 0);
  const malformed = `${complete.slice(0, boundary)}${complete.slice(boundary + 1)}`;
  let calls = 0;
  const result = await runCseRequest({
    generateAnalysisTask: async options => { calls += 1; return { textData: malformed, taskMetadata: { finishReason: 'stop' } }; },
    envelope,
    previousCurrentState: previous,
    now: NOW,
    deltaId: '32323232-1111-4111-8111-323232323232',
  });
  assert.equal(calls, 1);
  const recovered = result.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A);
  assert.deepEqual(recovered.core.map(item => item.text), ['重视边界']);
  assert.deepEqual(recovered.adaptive.map(item => [item.text, item.towardEntityId]), [['先观察再回应', B], ['会逐字记录约定', B]]);
  assert.deepEqual(recovered.situational.map(item => [item.text, item.visibility, item.towardEntityId]), [['暂时保持警觉', 'private', B]]);
  assert.equal(result.delta.source.calibrationAudit.find(item => item.action === 'add')?.evidence?.[0]?.quote, quote);
  assert.deepEqual(result.delta.subjectSnapshots.find(subject => subject.subjectEntityId === B).situational, []);
  const replayed = await replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: [firstFloor, nextFloor],
    floorMemories: [firstMemory, nextMemory],
    stateDeltas: [seed.delta, result.delta],
    now: NOW,
  });
  const replayedA = replayed.subjects.find(subject => subject.subjectEntityId === A);
  assert.deepEqual(replayedA.core.map(item => item.text), ['重视边界']);
  assert.deepEqual(replayedA.adaptive.map(item => [item.text, item.towardEntityId]), [['先观察再回应', B], ['会逐字记录约定', B]]);
  assert.deepEqual(replayedA.situational.map(item => [item.text, item.visibility]), [['暂时保持警觉', 'private']]);

  const shortPacket = JSON.stringify({ subjects: [
    { subject: '甲', review: { situational: [{ text: '短回复情境', visibility: 'observable' }] } },
    { subject: '乙', situational: [] },
  ] });
  const shortBoundary = shortPacket.indexOf('},{"subject":"乙"');
  assert.ok(shortBoundary > 0);
  const shortMalformed = `${shortPacket.slice(0, shortBoundary)}${shortPacket.slice(shortBoundary + 1)}`;
  assert.ok(shortMalformed.length < 256, '短回放不依赖填充字段');
  let shortCalls = 0;
  const shortResult = await runCseRequest({
    generateAnalysisTask: async options => { shortCalls += 1; return { textData: shortMalformed, taskMetadata: { finishReason: 'stop' } }; },
    envelope: seedEnvelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '36363636-1111-4111-8111-363636363636',
  });
  assert.equal(shortCalls, 1);
  assert.deepEqual(shortResult.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A).situational.map(item => item.text), ['短回复情境']);

  const validNested = { subjects: [{ subject: '甲', review: { situational: [{ text: '合法嵌套情境', visibility: 'observable' }] } }] };
  const validNestedBefore = structuredClone(validNested);
  const nestedResult = await compileCseResponse({ response: validNested, envelope: seedEnvelope, previousCurrentState: null, now: NOW, deltaId: '33333333-1111-4111-8111-333333333333' });
  assert.deepEqual(nestedResult.delta.subjectSnapshots[0].situational.map(item => item.text), ['合法嵌套情境']);
  assert.deepEqual(validNested, validNestedBefore, '归一不得修改调用方对象');

  const topLevelWins = { subjects: [{ subject: '甲', situational: [], review: { situational: [{ text: '被顶层空列表覆盖' }] } }] };
  const topLevelBefore = structuredClone(topLevelWins);
  const topLevelResult = await compileCseResponse({ response: topLevelWins, envelope: seedEnvelope, previousCurrentState: null, now: NOW, deltaId: '34343434-1111-4111-8111-343434343434' });
  assert.deepEqual(topLevelResult.delta.subjectSnapshots[0].situational, [], '已存在的顶层空列表仍是规范值');
  assert.deepEqual(topLevelWins, topLevelBefore, '顶层优先时也不得修改调用方对象');

  const conflictPacket = JSON.stringify({ subjects: [{ subject: '甲', situational: [{ text: '顶层值' }], review: { situational: [{ text: '嵌套冲突值' }] } }, { subject: '乙' }], padding: '中性填充'.repeat(30) });
  const conflictBoundary = conflictPacket.indexOf('},{"subject":"乙"');
  const malformedConflict = `${conflictPacket.slice(0, conflictBoundary)}${conflictPacket.slice(conflictBoundary + 1)}`;
  await assert.rejects(
    compileCseResponse({ response: malformedConflict, finishReason: 'stop', envelope: seedEnvelope, previousCurrentState: null, now: NOW, deltaId: '35353535-1111-4111-8111-353535353535' }),
    error => error.code === 'V3_CSE_FORMAT_INVALID',
    '中段恢复遇到同人物顶层与嵌套情境冲突时继续拒绝猜选',
  );
});

test('CSE 最终机器合同明确 JSON 字符转义，合法引用解码后保持原文字面且歧义坏串仍拒绝', async () => {
  const canonicalContent = '甲写下："路径是 C:\\tmp\\note"\n随后换行。';
  const quote = '"路径是 C:\\tmp\\note"\n随后换行';
  const envelope = createCseEnvelope({
    floor: floor(FLOOR1, canonicalContent),
    floorMemory: memory(MEMORY1),
    baseline,
    currentState: null,
    trackedSubjects: [entities[1]],
    entities,
  });
  let sentSystemPrompt = '';
  const packet = JSON.stringify({
    subjects: [{
      subject: '甲',
      additions: { adaptive: [{ text: '会精确记录路径', evidence: [{ source: 'canonicalContent', quote }] }] },
    }],
  });
  const result = await runCseRequest({
    generateAnalysisTask: async options => { sentSystemPrompt = options.systemPrompt; return { textData: `\`\`\`json\n${packet}\n\`\`\``, taskMetadata: { finishReason: 'stop' } }; },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '23232323-2323-4232-8232-232323232323',
  });
  assert.ok(sentSystemPrompt.includes(String.raw`英文双引号写成 \"`));
  assert.ok(sentSystemPrompt.includes(String.raw`反斜杠写成 \\`));
  assert.ok(sentSystemPrompt.includes(String.raw`实际换行写成 \n`));
  assert.equal(result.isolated.length, 0);
  assert.equal(result.delta.source.calibrationAudit[0].evidence[0].quote, quote, 'JSON 解码后必须逐字恢复英文双引号、反斜杠和实际换行');

  const ambiguous = '{"subjects":[{"subject":"甲","additions":{"adaptive":[{"text":"会记录","evidence":[{"source":"canonicalContent","quote":"他说"路径":"另一个字段"}]}]}}]}';
  await assert.rejects(
    compileCseResponse({ response: ambiguous, finishReason: 'stop', envelope, previousCurrentState: null, now: NOW, deltaId: '24242424-2424-4242-8242-242424242424' }),
    error => error.code === 'V3_CSE_FORMAT_INVALID',
  );
});

test('CSE首次本楼来源人物都有检查资格，历史频次和角色不提供常驻席位', () => {
  const active = entities.map(entity => ({ ...entity, recordStatus: 'active', status: 'established' }));
  for (const presence of ['present', 'remote', 'mentioned', 'privateCognitionOnly']) {
    const current = { ...memory(MEMORY1), participants: [{ entityId: B, presence }] };
    assert.deepEqual(selectTrackedSubjects({ baseline, entities: active, floorMemories: [current], floorMemory: current }).map(item => item.id), [B], presence);
  }
  for (const field of [
    { observations: [{ subjectEntityId: B, kind: 'body', description: '乙仍在养伤' }] },
    { actions: [{ actorEntityId: A, targetEntityIds: [B], completion: 'intended' }] },
    { informationTransfers: [{ fromEntityId: A, toEntityIds: [B], channel: 'written' }] },
  ]) {
    const current = { ...memory(MEMORY1), ...field };
    const expected = field.observations ? [B] : [A, B];
    assert.deepEqual(selectTrackedSubjects({ baseline, entities: active, floorMemory: current }).map(item => item.id), expected);
  }
  const old = { ...memory(MEMORY1), participants: [{ entityId: A, presence: 'present' }] };
  assert.deepEqual(selectTrackedSubjects({ baseline, entities: active, floorMemories: [old, old], floorMemory: memory(MEMORY2) }), [], '离场人物保留旧状态，不凭角色或历史频次逐楼重算');
});

test('首次NPC双方关系通过同一次真实CSE装配保存，无user剧情不强行分析user', async () => {
  const h = runtimeHarness({ testPersonaIdentifierOverride: () => '',
    chat: [assistant('甲隔着电话向乙解释误会，乙明确回答仍愿相信甲。'), user('继续')],
    extractor: () => ({ jsonData: { summary: '甲向乙解释误会，乙仍愿相信甲。', people: [{ name: '甲', presence: 'remote' }, { name: '乙', presence: 'remote' }],
      actions: [{ actor: '甲', targets: ['乙'], action: '解释误会', completion: 'completed' }] } }),
    cse: options => {
      const payload = JSON.parse(options.taskMessages[0].content).payload;
      assert.deepEqual(payload.trackedSubjects.map(item => item.name).sort(), ['乙', '甲']);
      assert.match(options.systemPrompt, /检查机会不表示.*知情/);
      return { jsonData: { subjects: [
        { subject: '甲', situational: { self: [], relations: [{ text: '此刻愿意向乙解释误会', toward: '乙', visibility: 'expressed' }] } },
        { subject: '乙', situational: { self: [], relations: [{ text: '仍愿相信甲', toward: '甲', visibility: 'expressed' }] } },
      ] } };
    } });
  await h.runtime.start(); const result = await h.runtime.extractNext();
  assert.equal(result.cseReady, true, '首次NPC状态应正式保存');
  assert.equal(h.calls.filter(call => call.testRoute === 'analysis').length, 1);
  const saved = await h.baseStore.readReachable();
  const people = new Map(saved.entities.map(entity => [entity.id, entity.displayName]));
  const subjects = saved.currentStates.at(-1).subjects;
  assert.deepEqual(subjects.map(subject => people.get(subject.subjectEntityId)).sort(), ['乙', '甲']);
  for (const subject of subjects) assert.equal(people.get(subject.situational[0].towardEntityId), people.get(subject.subjectEntityId) === '甲' ? '乙' : '甲');
});

test('CSE 失败不回滚 FloorMemory，并保留单独重试入口', async () => {
  let fail = true;
  const h = runtimeHarness({ cse: options => { if (fail) throw Object.assign(new Error('模拟 CSE 失败'), { code: 'CSE_TEST_FAIL' }); return { jsonData: reviewedCsePacket(options) }; } });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  assert.equal(state.rememberedCount, 1);
  assert.equal(state.cseFloors[0].status, 'failed');
  assert.equal(state.cseReady, false);
  fail = false;
  state = await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  assert.equal(state.rememberedCount, 1);
  assert.equal(state.cseFloors[0].status, 'noChange');
  assert.equal(state.cseReady, true);
});

test('CHAT_CHANGED 后迟到 CSE 仍保存到开始时的原目标', async () => {
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const h = runtimeHarness({ cse: options => new Promise(resolve => { release = () => resolve({ jsonData: { subjects: [{ subject: '你', situational: ['迟到状态'] }] } }); started(); }) });
  await h.runtime.start();
  const pending = h.runtime.extractNext();
  await waiting;
  h.context.chatId = 'host-other-chat';
  h.context.chatMetadata.qianqianjie = { schemaVersion: 1, chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
  h.emit('CHAT_CHANGED');
  release();
  await pending;
  const records = [...h.backend.records.keys()];
  assert.equal(records.some(key => key.includes('/v3-floor-memory-')), true);
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.equal(checkpoint.producedRefs.stateDeltas.length, 1, '切聊不取消原目标的合法 CSE 结果');
});

test('摘要与人物状态逐楼独立，显式重分析只替换目标楼', async () => {
  const h = runtimeHarness();
  h.context.chat.push(assistant('第三楼用于确认第二楼稳定。'));
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  state = await h.runtime.extractNext();
  assert.equal(state.replayedCurrentState.appliedDeltaIds.length, 2);
  const firstFloorId = state.floors[0].floorId, secondFloorId = state.floors[1].floorId;
  const originalDeltaIds = state.cseFloors.map(item => item.deltaId);
  const cseCallsBefore = h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length;
  state = await h.runtime.extractFloor(firstFloorId);
  assert.deepEqual(state.cseFloors.map(item => item.deltaId), originalDeltaIds);
  assert.equal(state.replayedCurrentState.appliedDeltaIds.length, 2);
  let root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  let checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.deepEqual(checkpoint.producedRefs.stateDeltas, originalDeltaIds, '摘要重提不改任何楼的 CSE');
  state = await h.runtime.retryStateAnalysis(secondFloorId);
  assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, cseCallsBefore + 1);
  assert.equal(state.cseFloors[0].deltaId, originalDeltaIds[0]);
  assert.notEqual(state.cseFloors[1].deltaId, originalDeltaIds[1]);
  assert.equal(state.cseFloors[1].status, 'noChange');
  const secondRetryRequest = JSON.parse(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).at(-1).taskMessages[0].content);
  assert.ok(secondRetryRequest.payload.previousState.length > 0, '显式重分析仍可读取当时可用的前态上下文');
  assert.equal(state.cseReady, true);
  root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.equal(checkpoint.producedRefs.stateDeltas.length, 2);
  const laterDeltaId = state.cseFloors[1].deltaId;
  const laterDeltaBeforeEarlyRetry = structuredClone(h.backend.records.get(`chat-${CHAT}/v3-state-delta-${laterDeltaId}`).data);
  state = await h.runtime.retryStateAnalysis(firstFloorId);
  assert.equal(state.cseFloors[1].deltaId, laterDeltaId, '重分析早期楼不得替换后楼 delta');
  assert.deepEqual(h.backend.records.get(`chat-${CHAT}/v3-state-delta-${laterDeltaId}`).data, laterDeltaBeforeEarlyRetry, '重分析早期楼后，后楼固定记录必须逐字不变');
  const firstMemory = state.floors[0].memory;
  const beforeMemoryEditDeltaIds = state.cseFloors.map(item => item.deltaId);
  state = await h.runtime.editMemory(firstFloorId, { summary: '用户手工修订第一楼摘要', chronology: firstMemory.chronology.map(item => ({ itemId: item.itemId, sourceText: item.time.sourceText ?? '', description: item.description })), locations: firstMemory.locations.map(item => ({ itemId: item.itemId, name: item.name })), participantEntityIds: firstMemory.participants.map(item => item.entityId), participantPresence: Object.fromEntries(firstMemory.participants.map(item => [item.entityId, item.presence])), revisionNote: '校正事实' });
  assert.equal(state.replayedCurrentState.appliedDeltaIds.length, 2);
  root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.deepEqual(checkpoint.producedRefs.stateDeltas, beforeMemoryEditDeltaIds, '整包摘要修订也不改已落盘 CSE');
});

test('前置楼摘要失效不连坐已落盘 CSE，后楼可独立显式重分析', async () => {
  const h = runtimeHarness();
  h.context.chat.push(assistant('第三楼用于确认第二楼稳定。'));
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  state = await h.runtime.extractNext();
  assert.equal(state.cseReady, true);
  assert.equal(state.replayedCurrentState.appliedDeltaIds.length, 2);
  const firstFloorId = state.floors[0].floorId;
  const secondFloorId = state.floors[1].floorId;
  const cseCallsBefore = h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length;
  const oldDeltaIds = state.cseFloors.map(item => item.deltaId);
  state = await h.runtime.markError(firstFloorId);
  assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, cseCallsBefore, 'markError 只做本地断链');
  assert.equal(state.cseFloors[0].status, 'ready');
  assert.equal(state.cseFloors[1].status, 'noChange');
  assert.equal(state.replayedCurrentState.appliedDeltaIds.length, 2);
  let root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  let checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.deepEqual(checkpoint.producedRefs.stateDeltas, oldDeltaIds);
  h.calls.splice(0);
  await h.runtime.startHistoricalRebuild();
  await waitFor(() => ['caughtUp', 'waitingRealtime'].includes(h.runtime.getState().rebuildStatus) && !h.runtime.getState().memoryWorkBusy);
  state = h.runtime.getState();
  assert.equal(h.calls.filter(call => call.systemPrompt === EXTRACTOR_SYSTEM_PROMPT).length, 1, '补齐摘要缺口只调用摘要模型');
  assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, 0, '已有 delta 的楼不因摘要补齐而重跑 CSE');
  assert.deepEqual(state.cseFloors.map(item => item.deltaId), oldDeltaIds);
  assert.equal(state.rebuildCompletedCount, 2);
  state = await h.runtime.retryStateAnalysis(secondFloorId);
  assert.equal(h.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).length, 1, '后楼可独立显式重分析');
  assert.notEqual(state.cseFloors[1].deltaId, oldDeltaIds[1]);
  assert.equal(state.cseFloors[0].deltaId, oldDeltaIds[0]);
  root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  assert.deepEqual(checkpoint.producedRefs.stateDeltas.map(id => id === oldDeltaIds[0]), [true, false]);
});

test('冷启动发现 CurrentState 与 delta 重放不一致时，以重放为准并报告诊断', async () => {
  const h = runtimeHarness();
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  const root = h.backend.records.get(`chat-${CHAT}/v3-root`).data;
  const checkpoint = h.backend.records.get(`chat-${CHAT}/v3-checkpoint-${root.headCheckpointId}`).data;
  const stateKey = `chat-${CHAT}/v3-current-state-${checkpoint.producedRefs.currentStates[0]}`;
  const stored = h.backend.records.get(stateKey);
  stored.data.subjects = [];
  stored.data.fingerprint = await stateFingerprint([], stored.data.appliedDeltaIds, stored.data.headFloorId);
  h.foundationRuntime.invalidate();
  h.runtime.invalidate();
  await h.runtime.refreshStatus();
  await waitFor(() => h.runtime.getState().memorySyncStatus !== 'syncing', '冷启动 CSE 重放未完成');
  state = h.runtime.getState();
  assert.ok(state.cseSubjects.length > 0, '界面采用可信 delta 的重放结果');
  assert.equal(state.mainCharacterDisplayName, '裴晚生');
  assert.equal(state.mainCharacterEntityId, h.backend.records.get(`chat-${CHAT}/v3-baseline-${root.baselineId}`).data.characterCard.entityId, '主角色只读投影必须来自既有 baseline');
  assert.equal(state.cseReplayDiagnostic.code, 'V3_CSE_REPLAY_MISMATCH');
});

test('CurrentState 跨楼累计超过 160 人仍完整回放并经 store 写入读回', async () => {
  const id = value => `${(0x90000000 + value).toString(16)}-0000-4000-8000-${value.toString(16).padStart(12, '0')}`;
  const entries = Array.from({ length: 161 }, (_, index) => ({ index, subjectIndex: index, revision: '初始' }));
  entries.push({ index: 161, subjectIndex: 0, revision: '更新' });
  const records = entries.map(({ index, subjectIndex, revision }) => {
    const floorId = id(100000 + index);
    const deltaId = id(200000 + index);
    const subjectEntityId = id(300000 + subjectIndex);
    const stateItem = (categoryIndex, category) => ({
      id: id(400000 + index * 4 + categoryIndex),
      text: `${category}-${subjectIndex}-${revision}`,
      visibility: 'observable',
      reason: '跨楼累计回归状态',
      origin: 'floor',
      towardEntityId: null,
      sourceFloorId: floorId,
      sourceDeltaId: deltaId,
    });
    const delta = {
      schemaVersion: 3,
      recordType: 'stateDelta',
      id: deltaId,
      chatId: CHAT,
      narrativeGeneration: GEN,
      floorId,
      floorMemoryId: id(500000 + index),
      baselineId: baseline.id,
      previousCurrentStateId: null,
      subjectSnapshots: [{
        subjectEntityId,
        core: [stateItem(0, 'core')],
        adaptive: [stateItem(1, 'adaptive')],
        situational: [stateItem(2, 'situational')],
        changeSummary: [],
        coreChallenges: [],
      }],
      fixedChanges: [],
      noMaterialChange: true,
      fingerprint: `sha256:${'a'.repeat(64)}`,
      source: { promptVersion: 'test', compilerVersion: 'test', calibrationVersion: CSE_CALIBRATION_VERSION },
      createdAt: NOW,
      updatedAt: NOW,
      recordStatus: 'active',
      supersedes: null,
    };
    return { floor: { id: floorId }, delta: validateStateDeltaRecord(delta, { expectedChatId: CHAT }) };
  });
  const replay = async count => replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: records.slice(0, count).map(item => item.floor),
    floorMemories: [],
    stateDeltas: records.slice(0, count).map(item => item.delta),
    now: NOW,
  });

  assert.equal((await replay(80)).subjects.length, 80);
  assert.equal((await replay(81)).subjects.length, 81);
  const current = await replay(162);
  assert.equal(current.subjects.length, 161, '更新已有主体不增加人数');
  const firstSubject = current.subjects.find(subject => subject.subjectEntityId === id(300000));
  assert.deepEqual(firstSubject.core.map(item => item.text), ['core-0-更新']);
  assert.deepEqual(firstSubject.adaptive.map(item => item.text), ['adaptive-0-更新']);
  assert.deepEqual(firstSubject.situational.map(item => item.text), ['situational-0-更新']);
  const retainedSubject = current.subjects.find(subject => subject.subjectEntityId === id(300160));
  assert.deepEqual(retainedSubject.core.map(item => item.text), ['core-160-初始']);
  assert.deepEqual(retainedSubject.adaptive.map(item => item.text), ['adaptive-160-初始']);
  assert.deepEqual(retainedSubject.situational.map(item => item.text), ['situational-160-初始']);

  const invalidOwner = structuredClone(records[0].delta);
  invalidOwner.subjectSnapshots[0].subjectEntityId = 'not-a-uuid';
  assert.throws(() => validateStateDeltaRecord(invalidOwner, { expectedChatId: CHAT }), { code: 'V3_CSE_SUBJECT_INVALID' });
  const oversizedFloorDelta = structuredClone(records[0].delta);
  oversizedFloorDelta.subjectSnapshots = Array.from({ length: 81 }, (_, index) => ({
    ...structuredClone(records[0].delta.subjectSnapshots[0]), subjectEntityId: id(600000 + index),
  }));
  assert.throws(() => validateStateDeltaRecord(oversizedFloorDelta, { expectedChatId: CHAT }), { code: 'V3_STATEDELTA_INVALID' }, '单楼 delta 的 80 人边界保持不变');

  const h = runtimeHarness();
  assert.equal((await h.store.putRecord(current)).status, 'saved');
  const readBack = await h.store.readRecord('currentState', current.id);
  assert.equal(readBack.status, 'ready');
  assert.deepEqual(readBack.data.subjects, current.subjects, '正式 store 独立读回完整保留 161 人及所有状态');
});

test('浅层双语编译绑定唯一 user，A→B 分开，Core 后续冻结并记录 challenge', async () => {
  const tracked = entities.slice(0, 2);
  const envelope1 = createCseEnvelope({ floor: floor(FLOOR1, '第一楼'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: tracked, entities });
  assert.deepEqual(envelope1.request.payload.trackedSubjects.map(item => item.name), ['林岚', '甲']);
  assert.deepEqual(envelope1.request.payload.knownPeople.map(item => item.name), ['林岚', '甲', '乙']);
  const first = await compileCseResponse({ response: { 人物: [{ 主体: '主角', 核心: [{ 内容: '谨慎', 可见性: '作者设定', 原因: '初始表现' }], 长期适应: [{ 内容: '保持戒备', 对谁: '乙', 可见性: '可观察', 原因: '冲突' }], 情境: { 内容: '紧张', 可见性: '私密', 原因: '当前危险' } }, { 主体: '甲', 长期适应: [{ 内容: '保护', 对谁: '乙' }, { 错误: true }] }] }, envelope: envelope1, previousCurrentState: null, now: NOW, deltaId: '99999999-1111-4111-8111-111111111111' });
  const userSnapshot = first.delta.subjectSnapshots.find(item => item.subjectEntityId === USER);
  const aSnapshot = first.delta.subjectSnapshots.find(item => item.subjectEntityId === A);
  assert.equal(first.delta.subjectSnapshots.filter(item => item.subjectEntityId === USER).length, 1);
  assert.equal(first.delta.subjectSnapshots.some(item => item.subjectEntityId === B), false, '已知 toward 对象不会被当成本楼完整追踪主体');
  assert.equal(userSnapshot.core[0].visibility, 'authorial');
  assert.equal(userSnapshot.adaptive[0].towardEntityId, B);
  assert.equal(aSnapshot.adaptive[0].towardEntityId, B, '可以指向本楼未追踪的已知人物');
  assert.equal(aSnapshot.adaptive[0].visibility, 'private', '缺失 visibility 必须绝对防全知');
  assert.equal(aSnapshot.adaptive[0].reason, '未提供依据', '缺 reason 的有效状态继续接收，但不能冒充已有正文依据');
  assert.equal(userSnapshot.core[0].reason, '初始表现', '模型明确给出的 reason 必须原样保留');
  assert.ok(first.isolated.some(item => item.code === 'V3_CSE_OPTIONAL_ITEM_INVALID'));
  const previous = { id: 'aaaaaaaa-1111-4111-8111-111111111111', subjects: first.delta.subjectSnapshots.map(({ changeSummary, coreChallenges, ...subject }) => subject) };
  const envelope2 = createCseEnvelope({ floor: floor(FLOOR2, '第二楼'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: tracked, entities });
  const second = await compileCseResponse({ response: { subjects: [{ subject: '你', core: ['鲁莽'], adaptive: [{ text: '信任', toward: '甲' }, { text: '戒备', toward: '乙' }] }] }, envelope: envelope2, previousCurrentState: previous, now: NOW, deltaId: 'bbbbbbbb-1111-4111-8111-111111111111' });
  const frozen = second.delta.subjectSnapshots.find(item => item.subjectEntityId === USER);
  assert.equal(frozen.core[0].text, '谨慎');
  assert.match(frozen.coreChallenges.join('|'), /鲁莽/);
  assert.deepEqual(frozen.adaptive.map(item => item.towardEntityId), [A, B]);
});

test('情境对象只按已知人物与唯一别名绑定，方向独立且 core 不接受对象', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚警惕乙；甲等待林岚，乙只是被提到。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: entities.slice(0, 2), entities });
  const result = await compileCseResponse({
    response: { subjects: [
      { subject: '林岚', core: [{ text: '谨慎', toward: '乙' }], situational: [{ text: '此刻警惕乙', toward: '乙' }, { text: '仍然头痛' }, { text: '无法绑定', toward: '第三人' }] },
      { subject: '甲', situational: [{ text: '等待林岚回应', toward: '你' }] },
    ] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '91919191-1111-4111-8111-111111111111',
  });
  const userState = result.delta.subjectSnapshots.find(subject => subject.subjectEntityId === USER);
  const aState = result.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A);
  assert.equal(userState.core[0].towardEntityId, null, 'Core 必须保持无对象');
  assert.deepEqual(userState.situational.map(item => [item.text, item.towardEntityId]), [['此刻警惕乙', B], ['仍然头痛', null]]);
  assert.match(userState.changeSummary.join('|'), /情境状态.*此刻警惕乙.*对象：乙/, 'timeline 文字摘要须保留情境对象');
  assert.deepEqual(aState.situational.map(item => [item.text, item.towardEntityId]), [['等待林岚回应', USER]], 'A→用户不得生成用户→A镜像');
  assert.ok(result.isolated.some(item => item.field === 'situational' && item.code === 'V3_CSE_TOWARD_UNBOUND'));
});

test('旧单项情境字符串与对象格式继续沿用现有编译入口', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚仍然疲倦，也仍然警惕甲。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities });
  const stringResult = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', situational: '仍感到疲倦' }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '76767676-1111-4111-8111-767676767676',
  });
  assert.deepEqual(stringResult.delta.subjectSnapshots[0].situational.map(item => [item.text, item.towardEntityId]), [['仍感到疲倦', null]]);

  const objectResult = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', situational: { text: '仍然警惕甲', target: '甲' } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '77767676-1111-4111-8111-777676767676',
  });
  assert.deepEqual(objectResult.delta.subjectSnapshots[0].situational.map(item => [item.text, item.towardEntityId]), [['仍然警惕甲', A]]);
});

test('自身与对人情境分区在正式编译入口合回既有状态数组', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚仍感到疲倦，也仍希望先与甲保持距离。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities });
  const result = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', situational: {
      self: [{ text: '仍感到疲倦，想休息', visibility: 'private', reason: '本楼末仍疲倦' }],
      relations: [{ text: '此刻仍希望先与甲保持距离', toward: '甲', visibility: 'expressed', reason: '本楼明确表达' }],
    } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '71717171-1111-4111-8111-717171717171',
  });
  const userState = result.delta.subjectSnapshots.find(subject => subject.subjectEntityId === USER);
  assert.deepEqual(userState.situational.map(item => [item.text, item.towardEntityId, item.visibility]), [
    ['仍感到疲倦，想休息', null, 'private'],
    ['此刻仍希望先与甲保持距离', A, 'expressed'],
  ]);
});

test('noMaterialChange 只由编译前后状态差异决定，模型自报不能覆盖实际结果', async () => {
  const tracked = [entities[0]];
  const firstEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '第一楼'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: tracked, entities });
  const first = await compileCseResponse({
    response: { subjects: [{ subject: '你', situational: [{ text: '保持戒备', visibility: 'private', reason: '第一楼证据', origin: 'floor' }] }] },
    envelope: firstEnvelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '12121212-1212-4121-8121-121212121212',
  });
  const previous = { id: '13131313-1313-4131-8131-131313131313', subjects: first.delta.subjectSnapshots };
  const secondEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '第二楼'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: tracked, entities });
  const changed = await compileCseResponse({
    response: { noMaterialChange: true, subjects: [{ subject: '你', situational: [{ text: '已经放松', visibility: 'private', reason: '第二楼证据', origin: 'floor' }] }] },
    envelope: secondEnvelope,
    previousCurrentState: previous,
    now: NOW,
    deltaId: '14141414-1414-4141-8141-141414141414',
  });
  assert.equal(changed.delta.noMaterialChange, false, '实际快照有变化时不能接受模型自报的 true');
  const replay = await replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: [floor(FLOOR1, '第一楼'), floor(FLOOR2, '第二楼')],
    floorMemories: [
      { ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' },
      { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' },
    ],
    stateDeltas: [first.delta, changed.delta],
    now: NOW,
  });
  assert.deepEqual(replay.appliedDeltaIds, [first.delta.id, changed.delta.id]);
  assert.deepEqual(replay.subjects[0].situational.map(item => item.text), ['已经放松'], '变化快照仍照常进入重放结果');

  const unchanged = await compileCseResponse({
    response: { noMaterialChange: false, subjects: [{ subject: '你', situational: [{ text: '保持戒备', visibility: 'private', reason: '第一楼证据', origin: 'floor' }] }] },
    envelope: secondEnvelope,
    previousCurrentState: previous,
    now: NOW,
    deltaId: '15151515-1515-4151-8151-151515151515',
  });
  assert.equal(unchanged.delta.noMaterialChange, true, '实际快照无变化时仍由比较结果判为 true');
});

test('模型省略已有主体或分类时，compile 与 replay 都保留相应前态', async () => {
  const tracked = entities.slice(0, 2);
  const firstEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '第一楼'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: tracked, entities });
  const first = await compileCseResponse({
    response: { subjects: [
      { subject: '林岚', core: [{ reason: '第一楼', text: '谨慎', visibility: 'authorial' }], adaptive: [{ reason: '第一楼', text: '戒备甲', toward: '甲', visibility: 'private' }], situational: [{ reason: '第一楼', text: '紧张', visibility: 'private' }] },
      { subject: '甲', situational: [{ reason: '第一楼', text: '等候消息', visibility: 'private' }] },
    ] },
    envelope: firstEnvelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '19191919-1919-4191-8191-191919191919',
  });
  const previous = { id: '20202020-2020-4202-8202-202020202020', subjects: first.delta.subjectSnapshots };
  const firstUserSituational = previous.subjects.find(subject => subject.subjectEntityId === USER).situational;
  const unchangedEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '第二楼'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[0]], entities });
  assert.equal(unchangedEnvelope.request.payload.previousState[0].ownState.situational[0].reason, '第一楼', '完整 Situational 前态保留旧理由');
  const unchanged = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', situational: firstUserSituational.map(item => ({ text: item.text, reason: item.reason, visibility: item.visibility })) }] },
    envelope: unchangedEnvelope, previousCurrentState: previous, now: NOW, deltaId: '23232323-2323-4232-8232-232323232323',
  });
  assert.equal(unchanged.delta.noMaterialChange, true, '模型回传完整且未变化的 Situational 列表时不制造变化');
  assert.equal(unchanged.delta.subjectSnapshots.find(subject => subject.subjectEntityId === USER).situational[0].reason, '第一楼');
  const secondEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '第二楼'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: tracked, entities });
  const second = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', situational: [{ reason: '第二楼', text: '已经放松', visibility: 'private' }] }] },
    envelope: secondEnvelope,
    previousCurrentState: previous,
    now: NOW,
    deltaId: '21212121-2121-4212-8212-212121212121',
  });
  const userSnapshot = second.delta.subjectSnapshots.find(item => item.subjectEntityId === USER);
  assert.deepEqual(userSnapshot.core.map(item => item.text), ['谨慎'], '省略 core 时沿用前态');
  assert.deepEqual(userSnapshot.adaptive.map(item => item.text), ['戒备甲'], '省略 adaptive 时沿用前态');
  assert.equal(userSnapshot.core[0].reason, '第一楼', 'Core 前态未发送旧 reason 时，省略字段仍沿用原理由');
  assert.equal(userSnapshot.adaptive[0].reason, '第一楼', 'Adaptive 前态未发送旧 reason 时，省略字段仍沿用原理由');
  assert.equal(second.delta.subjectSnapshots.some(item => item.subjectEntityId === A), false, '省略已有主体时不生成空状态覆盖前态');

  const replay = await replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: [floor(FLOOR1, '第一楼'), floor(FLOOR2, '第二楼')],
    floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }],
    stateDeltas: [first.delta, second.delta],
    now: NOW,
  });
  assert.deepEqual(replay.subjects.find(item => item.subjectEntityId === USER).situational.map(item => item.text), ['已经放松']);
  assert.deepEqual(replay.subjects.find(item => item.subjectEntityId === A).situational.map(item => item.text), ['等候消息']);
});

test('非空分类全部无效时失败，只有显式空数组清空，好坏混合使用合法项', async () => {
  const tracked = [entities[0]];
  const initialEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '第一楼'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: tracked, entities });
  const initial = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', adaptive: [{ text: '仍会谨慎观察', toward: '甲' }], situational: [{ text: '感到疲惫' }] }] },
    envelope: initialEnvelope, previousCurrentState: null, now: NOW, deltaId: '71717171-1111-4111-8111-717171717171',
  });
  const previous = { id: '72727272-1111-4111-8111-727272727272', subjects: initial.delta.subjectSnapshots };
  const nextEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '第二楼'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: tracked, entities });

  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '林岚', core: null, adaptive: [{}, { text: '对象无法绑定', toward: '不存在的人' }], situational: {} }] },
    envelope: nextEnvelope, previousCurrentState: previous, now: NOW, deltaId: '73737373-1111-4111-8111-737373737373',
  }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');

  const explicitEmpty = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', adaptive: [], situational: [] }] },
    envelope: nextEnvelope, previousCurrentState: previous, now: NOW, deltaId: '74747474-1111-4111-8111-747474747474',
  });
  assert.deepEqual(explicitEmpty.delta.subjectSnapshots[0].adaptive, []);
  assert.deepEqual(explicitEmpty.delta.subjectSnapshots[0].situational, []);

  const mixed = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', adaptive: [{}, { text: '改为审慎合作', toward: '甲' }] }] },
    envelope: nextEnvelope, previousCurrentState: previous, now: NOW, deltaId: '75757575-1111-4111-8111-757575757575',
  });
  assert.deepEqual(mixed.delta.subjectSnapshots[0].adaptive.map(item => item.text), ['改为审慎合作']);
});

test('英文大小写与全角姓名统一绑定主体和 toward，歧义仍不猜', async () => {
  const alice = { id: '76767676-1111-4111-8111-767676767676', entityType: 'person', displayName: 'Alice', aliases: [], specialRole: 'none' };
  const bob = { id: '77767676-1111-4111-8111-777676767676', entityType: 'person', displayName: 'Bob', aliases: [], specialRole: 'none' };
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, 'Alice 正在关注 Bob。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [alice], entities: [alice, bob] });
  const compiled = await compileCseResponse({
    response: { subjects: [{ subject: 'ａｌｉｃｅ', adaptive: [{ text: '保持关注', toward: 'ＢＯＢ' }] }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '78787878-1111-4111-8111-787878787878',
  });
  assert.equal(compiled.delta.subjectSnapshots[0].subjectEntityId, alice.id);
  assert.equal(compiled.delta.subjectSnapshots[0].adaptive[0].towardEntityId, bob.id);

  const duplicateBob = { ...bob, id: '79797979-1111-4111-8111-797979797979', displayName: 'BOB' };
  const ambiguousEnvelope = createCseEnvelope({ floor: floor(FLOOR1, 'Alice 正在关注 Bob。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [alice], entities: [alice, bob, duplicateBob] });
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: 'alice', adaptive: [{ text: '保持关注', toward: 'bob' }] }] }, envelope: ambiguousEnvelope, previousCurrentState: null, now: NOW, deltaId: '80808080-1111-4111-8111-808080808080' }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');
});

test('已知 toward 同名仍按歧义失败隔离，不猜测绑定', async () => {
  const ambiguous = [...entities, { id: 'dddddddd-1111-4111-8111-111111111111', entityType: 'person', displayName: '丙', aliases: [{ name: '乙' }], specialRole: 'none' }];
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '歧义楼'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities: ambiguous });
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '你', adaptive: [{ text: '警惕', toward: '乙', visibility: 'observable' }] }] }, envelope, previousCurrentState: null, now: NOW, deltaId: 'eeeeeeee-1111-4111-8111-111111111111' }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');
});

test('模型输出 manual 来源仍按普通楼层编译，不能伪造人工纠正标记', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲做出决定。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const result = await compileCseResponse({
    response: { subjects: [{ subject: '甲', situational: [{ text: '已经决定', visibility: 'observable', reason: '正文', origin: 'manual' }] }] },
    envelope,
    previousCurrentState: null,
    now: NOW,
    deltaId: '15151515-1515-4151-8151-151515151515',
  });
  assert.equal(result.delta.subjectSnapshots[0].situational[0].origin, 'floor');
  assert.equal(result.delta.source.manualSubjectEntityIds, undefined);
});

test('CSE 只消费目标前缀内的有效 merged 别名并绑定回 canonical person，group 不参与', async () => {
  const scopedEntities = entities.map(entity => ({ ...entity, chatId: CHAT, narrativeGeneration: GEN, firstSeenFloorId: entity.id === USER ? null : FLOOR1, status: 'established', recordStatus: 'active' }));
  const mergedAlias = { ...scopedEntities[2], id: 'eeeeeeee-1111-4111-8111-111111111111', displayName: '小乙', aliases: [{ name: '乙先生' }], status: 'merged', mergedIntoEntityId: B };
  const group = { ...scopedEntities[2], id: 'ffffffff-1111-4111-8111-111111111111', displayName: '守卫们', entityType: 'group', aliases: [], status: 'established', mergedIntoEntityId: null };
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚开始信任小乙。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [scopedEntities[0]], entities: [...scopedEntities, mergedAlias, group] });
  assert.ok(envelope.request.payload.knownPeople.find(person => person.name === '乙').aliases.includes('小乙'));
  assert.equal(envelope.request.payload.knownPeople.some(person => person.name === '守卫们'), false);
  const result = await compileCseResponse({ response: { subjects: [{ subject: '林岚', adaptive: [{ text: '逐渐信任', toward: '乙先生', visibility: 'private', reason: '正文' }], situational: [{ text: '此刻留意', toward: '小乙', visibility: 'observable', reason: '正文' }] }] }, envelope, previousCurrentState: null, now: NOW, deltaId: 'abababab-1111-4111-8111-111111111111' });
  assert.equal(result.delta.subjectSnapshots[0].adaptive[0].towardEntityId, B);
  assert.equal(result.delta.subjectSnapshots[0].situational[0].towardEntityId, B, '情境对象沿用同一有效 merged 别名绑定');
});

test('合并身份编译以 canonical 并集判断变化，并用旧成员空快照完成接管而不制造旧成员变化', async () => {
  const seedEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '甲与乙分别留下状态。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: entities.slice(1), entities });
  const seed = await compileCseResponse({
    response: { subjects: [
      { subject: '甲', core: [{ text: '重视承诺', visibility: 'authorial', reason: '旧设定' }], adaptive: [{ text: '会先核实再合作', toward: '乙', visibility: 'private', reason: '旧经历' }] },
      { subject: '乙', situational: [{ text: '正在值守', visibility: 'observable', reason: '当前行动' }] },
    ] },
    envelope: seedEnvelope, previousCurrentState: null, now: NOW, deltaId: '67676767-1111-4111-8111-676767676767',
  });
  const rawBefore = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '甲与乙分别留下状态。')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }], stateDeltas: [seed.delta], now: NOW });
  const projection = { identityRedirectsByEntityId: { [A]: B }, deletedEntityIds: [] };
  const projectedBefore = projectCseStateIdentityReferences(rawBefore, projection);
  const canonicalBefore = projectedBefore.subjects.find(subject => subject.subjectEntityId === B);
  assert.deepEqual(canonicalBefore.core.map(item => item.text), ['重视承诺']);
  assert.deepEqual(canonicalBefore.adaptive.map(item => item.text), ['会先核实再合作']);
  assert.deepEqual(canonicalBefore.situational.map(item => item.text), ['正在值守']);

  const targetEnvelope = createCseEnvelope({
    floor: floor(FLOOR2, '乙发现旧判断过宽，只在风险出现时先核实。'), floorMemory: memory(MEMORY2), baseline,
    currentState: projectedBefore, trackedSubjects: [entities[2]], entities,
    identityMemberEntityIdsBySubject: { [B]: [B, A] },
  });
  assert.equal(JSON.stringify(targetEnvelope.request).includes(A), false, '合并成员 ID 只存在本地 scope，不进入模型 JSON');
  const refined = await compileCseResponse({
    response: { subjects: [{ subject: '乙', review: { adaptive: [{ previousText: '会先核实再合作', toward: '乙', action: 'refine', text: '风险出现时会先核实再合作', evidence: [{ source: 'canonicalContent', quote: '只在风险出现时先核实' }] }] } }] },
    envelope: targetEnvelope, previousCurrentState: projectedBefore, now: NOW, deltaId: '68686868-1111-4111-8111-686868686868',
  });
  assert.equal(refined.delta.noMaterialChange, false);
  assert.deepEqual(refined.delta.subjectSnapshots.map(subject => subject.subjectEntityId), [A, B]);
  assert.deepEqual(refined.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A).core, []);
  assert.deepEqual(refined.delta.fixedChanges.map(subject => subject.subjectEntityId), [B]);
  assert.ok(refined.delta.source.calibrationAudit.every(item => item.subjectEntityId === B));
  const replayed = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '甲与乙分别留下状态。'), floor(FLOOR2, '乙发现旧判断过宽，只在风险出现时先核实。')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }], stateDeltas: [seed.delta, refined.delta], now: NOW });
  assert.deepEqual(replayed.subjects.find(subject => subject.subjectEntityId === A).adaptive, []);
  assert.deepEqual(projectCseStateIdentityReferences(replayed, projection).subjects.find(subject => subject.subjectEntityId === B).adaptive.map(item => item.text), ['风险出现时会先核实再合作']);

  const removed = await compileCseResponse({
    response: { subjects: [{ subject: '乙', review: { adaptive: [{ previousText: '会先核实再合作', toward: '乙', action: 'remove', evidence: [{ source: 'canonicalContent', quote: '旧判断过宽' }] }] } }] },
    envelope: targetEnvelope, previousCurrentState: projectedBefore, now: NOW, deltaId: '69696969-1111-4111-8111-696969696969',
  });
  assert.deepEqual(removed.delta.subjectSnapshots.find(subject => subject.subjectEntityId === B).adaptive, []);
  assert.deepEqual(removed.delta.fixedChanges.map(subject => subject.subjectEntityId), [B]);

  const equivalent = await compileCseResponse({ response: reviewedCsePacket(targetEnvelope), envelope: targetEnvelope, previousCurrentState: projectedBefore, now: NOW, deltaId: '70707070-1111-4111-8111-707070707070' });
  assert.equal(equivalent.delta.noMaterialChange, true, '逻辑等价输出只做物理身份接管，不冒充状态变化');
  assert.deepEqual(equivalent.delta.subjectSnapshots.map(subject => subject.subjectEntityId), [A, B]);
  assert.deepEqual(equivalent.delta.fixedChanges, []);
  await assert.rejects(compileCseResponse({ response: { subjects: [] }, envelope: targetEnvelope, previousCurrentState: projectedBefore, now: NOW, deltaId: '71707070-1111-4111-8111-717070707070' }), error => error.code === 'V3_CSE_FORMAT_INVALID');

  const chainProjection = { identityRedirectsByEntityId: { [A]: B, [B]: USER }, deletedEntityIds: [] };
  const chainBefore = projectCseStateIdentityReferences(rawBefore, chainProjection);
  const chainEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '林岚接管旧身份。'), floorMemory: memory(MEMORY2), baseline, currentState: chainBefore, trackedSubjects: [entities[0]], entities, identityMemberEntityIdsBySubject: { [USER]: [USER, A, B] } });
  const chainTakeover = await compileCseResponse({ response: reviewedCsePacket(chainEnvelope), envelope: chainEnvelope, previousCurrentState: chainBefore, now: NOW, deltaId: '72707070-1111-4111-8111-727070707070' });
  assert.equal(chainTakeover.delta.noMaterialChange, true);
  assert.deepEqual(chainTakeover.delta.subjectSnapshots.map(subject => subject.subjectEntityId), [A, B, USER]);
  assert.deepEqual(chainTakeover.delta.subjectSnapshots.slice(0, 2).map(subject => [subject.core, subject.adaptive, subject.situational]), [[[], [], []], [[], [], []]]);

  const floor3 = '73707070-1111-4111-8111-737070707070';
  const memory3 = '74707070-1111-4111-8111-747070707070';
  const rawAfterTakeover = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '甲与乙分别留下状态。'), floor(FLOOR2, '林岚接管旧身份。')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }], stateDeltas: [seed.delta, chainTakeover.delta], now: NOW });
  const laterOldEnvelope = createCseEnvelope({ floor: floor(floor3, '较晚一楼仍以旧甲记录。'), floorMemory: memory(memory3), baseline, currentState: rawAfterTakeover, trackedSubjects: [entities[1]], entities });
  const laterOld = await compileCseResponse({ response: { subjects: [{ subject: '甲', situational: [{ text: '较晚旧名状态', visibility: 'observable', reason: '真实楼序' }] }] }, envelope: laterOldEnvelope, previousCurrentState: rawAfterTakeover, now: NOW, deltaId: '75707070-1111-4111-8111-757070707070' });
  const afterLaterOld = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '甲与乙分别留下状态。'), floor(FLOOR2, '林岚接管旧身份。'), floor(floor3, '较晚一楼仍以旧甲记录。')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }, { ...memory(memory3), floorId: floor3, recordStatus: 'active' }], stateDeltas: [seed.delta, chainTakeover.delta, laterOld.delta], now: NOW });
  assert.ok(projectCseStateIdentityReferences(afterLaterOld, chainProjection).subjects.find(subject => subject.subjectEntityId === USER).situational.some(item => item.text === '较晚旧名状态'), '较晚旧成员 delta 仍按真实楼序贡献状态');
  assert.deepEqual(projectCseStateIdentityReferences(afterLaterOld, { ...chainProjection, deletedEntityIds: [USER] }).subjects, [], '删除 canonical 的既有投影过滤保持不变');
});

test('作者态上下文按 entityId 排除 previousState 已提供人物，并保留其余人物公开状态', async () => {
  const sameNameId = '88888888-2222-4222-8222-222222222222';
  const sameNameEntity = { id: sameNameId, entityType: 'person', displayName: '甲', aliases: [{ name: '另一位甲' }], specialRole: 'none' };
  const allEntities = [...entities, sameNameEntity];
  const current = { subjects: [
    { subjectEntityId: USER, core: [], adaptive: [], situational: [{ text: '用户私心', visibility: 'private', reason: '私密', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }] },
    { subjectEntityId: A, core: [{ text: '作者设定', visibility: 'authorial', reason: '卡', origin: 'baseline', towardEntityId: null, sourceFloorId: null, sourceDeltaId: null }], adaptive: [{ text: '甲的私下判断', visibility: 'private', reason: '内心', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }], situational: [{ text: '甲的公开动作', visibility: 'observable', reason: '看见', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }] },
    { subjectEntityId: B, core: [{ text: '乙的作者设定', visibility: 'authorial', reason: '卡', origin: 'baseline', towardEntityId: null, sourceFloorId: null, sourceDeltaId: null }], adaptive: [{ text: '乙的私下判断', visibility: 'private', reason: '内心', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }], situational: [{ text: '乙的公开动作', visibility: 'observable', reason: '看见', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }] },
    { subjectEntityId: sameNameId, core: [{ text: '同名共享特质', visibility: 'shared', reason: '长期观察', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }], adaptive: [{ text: '同名公开适应', visibility: 'shared', reason: '多次相处', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }], situational: [{ text: '同名人物公开动作', visibility: 'observable', reason: '看见', origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: null }] },
  ] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '正文'), floorMemory: memory(MEMORY1), baseline, currentState: current, trackedSubjects: entities.slice(0, 2), entities: allEntities });
  const forUser = envelope.request.payload.previousState.find(item => item.subject === '林岚');
  assert.equal('publicStateOfOthers' in forUser, false);
  assert.deepEqual(Object.keys(forUser), ['subject', 'coreUserEdited', 'ownState']);
  assert.equal(forUser.coreUserEdited, false);
  const forA = envelope.request.payload.previousState.find(item => item.subject === '甲');
  assert.deepEqual(forA.ownState.core.map(item => item.text), ['作者设定']);
  assert.deepEqual(forA.ownState.adaptive.map(item => item.text), ['甲的私下判断']);
  assert.deepEqual(forA.ownState.situational.map(item => item.text), ['甲的公开动作']);
  assert.equal('reason' in forA.ownState.core[0], false, 'Core 前态只省旧解释');
  assert.equal('reason' in forA.ownState.adaptive[0], false, 'Adaptive 前态只省旧解释');
  assert.equal(forA.ownState.situational[0].reason, '看见', 'Situational 的旧理由必须完整保留供 full-list 对比');
  const sent = JSON.parse(serializeCseRequest(envelope)).payload;
  assert.deepEqual(sent.knownPeople, [{ name: '甲', aliases: ['甲', '另一位甲'] }], '同名的另一人不能随主体折叠');
  assert.equal(envelope.request.payload.knownPeople.length, 4);
  const authorial = envelope.request.payload.authorialOtherStateContext;
  assert.deepEqual(sent.authorialOtherStateContext, authorial);
  assert.equal(authorial.some(item => item.subject === '林岚'), false);
  assert.deepEqual(authorial.map(item => item.subject), ['甲'], '同名待核主体保留原公开参照，独立乙进入review-only后去重复');
  assert.deepEqual(authorial.flatMap(item => [...item.core, ...item.adaptive, ...item.situational].map(value => value.text)), ['同名共享特质', '同名公开适应', '同名人物公开动作']);
  assert.equal(authorial.some(item => [...item.core, ...item.adaptive, ...item.situational].some(value => ['乙的作者设定', '乙的私下判断'].includes(value.text))), false, '其他人物上下文保原隐私边界');
  assert.equal('reason' in authorial[0].core[0], false);
  assert.equal('reason' in authorial[0].adaptive[0], false);
  assert.equal(envelope.scope.trackedBindings.filter(binding => binding.labels.includes('甲')).length, 1, '新增离场主体不改变当前甲的唯一绑定');
  const reviewB = envelope.request.payload.previousState.find(item => item.subject === '乙');
  assert.equal(reviewB.reviewOnly, true);
  assert.deepEqual(Object.keys(reviewB.ownState), ['situational']);
  assert.equal(reviewB.ownState.situational[0].reason, '看见');

  const noPrevious = createCseEnvelope({ floor: floor(FLOOR1, '正文'), floorMemory: memory(MEMORY1), baseline, currentState: { subjects: [current.subjects[1]] }, trackedSubjects: [entities[2]], entities: allEntities });
  assert.equal(noPrevious.request.payload.previousState.some(subject => subject.subject === '乙'), false, 'tracked人物没有前态时不伪造previousState');
  assert.equal(noPrevious.request.payload.previousState.find(subject => subject.subject === '甲').reviewOnly, true);
  assert.deepEqual(noPrevious.request.payload.authorialOtherStateContext, [], '复核旧情境主体已在previousState提供');

  const empty = createCseEnvelope({ floor: floor(FLOOR1, '正文'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities: allEntities });
  assert.deepEqual(empty.request.payload.previousState, []);
  assert.deepEqual(empty.request.payload.authorialOtherStateContext, []);
  const hidden = createCseEnvelope({ floor: floor(FLOOR1, '正文'), floorMemory: memory(MEMORY1), baseline,
    currentState: { subjects: [{ ...current.subjects[1], situational: [] }] }, trackedSubjects: [entities[0]], entities });
  assert.equal(hidden.request.payload.authorialOtherStateContext.length, 1);
  assert.deepEqual(JSON.parse(serializeCseRequest(hidden)).payload.authorialOtherStateContext, []);

  const compiled = await compileCseResponse({ response: { subjects: [{ subject: '林岚', situational: { self: [], relations: [] } }, { subject: '甲', situational: { self: [], relations: [] } }] }, envelope, previousCurrentState: null, now: NOW, deltaId: 'cccccccc-1111-4111-8111-111111111111' });
  assert.equal(compiled.delta.noMaterialChange, true);
  const replay = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '正文')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }], stateDeltas: [compiled.delta], now: NOW });
  assert.deepEqual(replay.appliedDeltaIds, [compiled.delta.id]);
});

test('缺失或未知 visibility 都编译为 private，不进入他人作者态连续性上下文', async () => {
  const sourceEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '私密楼'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const compiled = await compileCseResponse({ response: { subjects: [{ subject: '甲', situational: [{ text: '没说出的念头' }, { text: '未知可见性', visibility: 'omniscient' }, { text: '确实可见', visibility: 'observable' }] }] }, envelope: sourceEnvelope, previousCurrentState: null, now: NOW, deltaId: 'ffffffff-1111-4111-8111-111111111111' });
  assert.deepEqual(compiled.delta.subjectSnapshots[0].situational.map(item => item.visibility), ['private', 'private', 'observable']);
  const currentState = { subjects: [
    { subjectEntityId: USER, core: [], adaptive: [], situational: [] },
    ...compiled.delta.subjectSnapshots.map(({ changeSummary, coreChallenges, ...subject }) => subject),
  ] };
  const observerEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '观察楼'), floorMemory: memory(MEMORY2), baseline, currentState, trackedSubjects: [entities[0]], entities });
  const contextualItems = observerEnvelope.request.payload.authorialOtherStateContext.flatMap(subject => subject.situational.map(item => item.text));
  assert.deepEqual(contextualItems, [], '复核主体从其它人物公开参照去重');
  const ownReview = observerEnvelope.request.payload.previousState.find(subject => subject.subject === '甲');
  assert.equal(ownReview.reviewOnly, true);
  assert.deepEqual(ownReview.ownState.situational.map(item => item.visibility), ['private', 'private', 'observable'], '自身复核沿原可见性，未扩为共享');
});

test('直接 baseline 捕获在 official 宿主缺少世界书 API 时安全降级', async () => {
  const ctx = { name1: '用户', name2: '角色', characterId: 0, characters: [{ name: '角色', data: {} }], chat: [] };
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => ctx } } });
  const result = await captureCseBaseline({ hostAdapter, chatId: CHAT, narrativeGeneration: GEN, now: NOW });
  assert.equal(result.baseline.userPersona.name, '用户');
  assert.deepEqual(result.baseline.worldInfoSources, []);
});

test('review/additions 连续校准会收窄错误 Adaptive，后续 keep 保留纠正后的 ID 与来源', async () => {
  const floor3 = '31313131-1111-4111-8111-313131313131';
  const memory3 = '32323232-1111-4111-8111-323232323232';
  const floor4 = '43434343-1111-4111-8111-434343434343';
  const memory4 = '44434343-1111-4111-8111-444343434343';
  const firstEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚这一次在压力下退让。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities });
  const first = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', additions: {
      core: [{ text: '重视独立判断', visibility: 'authorial', reason: '用户设定明确', evidence: [{ source: 'userPersona', quote: '用户设定' }] }],
      adaptive: [{ text: '遇到冲突便一味退让', visibility: 'private', reason: '本楼表现', evidence: [{ source: 'canonicalContent', quote: '这一次在压力下退让' }] }],
    } }] },
    envelope: firstEnvelope, previousCurrentState: null, now: NOW, deltaId: '33333333-1111-4111-8111-333333333333',
  });
  const initial = first.delta.subjectSnapshots[0];
  assert.deepEqual(initial.core.map(item => item.text), ['重视独立判断']);
  assert.match(initial.core[0].reason, /userPersona.*用户设定/);

  const previous = { id: '34343434-1111-4111-8111-343434343434', subjects: first.delta.subjectSnapshots };
  const secondEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '她拒绝签字并夺回文件，只在体力受制时暂时停手。'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[0]], entities });
  const second = await compileCseResponse({
    response: { subjects: [{ subject: '林岚', review: {
      core: [{ previousText: '重视独立判断', action: 'keep' }],
      adaptive: [{ previousText: '遇到冲突便一味退让', action: 'refine', text: '体力受制时可能暂时让步', visibility: 'private', reason: '反例限制了旧泛化', evidence: [{ source: 'canonicalContent', quote: '拒绝签字并夺回文件' }] }],
    } }] },
    envelope: secondEnvelope, previousCurrentState: previous, now: NOW, deltaId: '35353535-1111-4111-8111-353535353535',
  });
  const narrowed = second.delta.subjectSnapshots[0];
  assert.equal(narrowed.core[0].id, initial.core[0].id, 'keep 必须复用旧 Core 对象');
  assert.notEqual(narrowed.adaptive[0].id, initial.adaptive[0].id, 'refine 才创建新项');
  assert.equal(narrowed.adaptive[0].text, '体力受制时可能暂时让步');
  assert.deepEqual(narrowed.changeSummary, ['调整长期适应：遇到冲突便一味退让（信息范围：私密；来源：本楼） → 体力受制时可能暂时让步（信息范围：私密；来源：本楼）']);

  const replayed2 = await replayCurrentState({
    chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id,
    floors: [floor(FLOOR1, '林岚这一次在压力下退让。'), floor(FLOOR2, '她拒绝签字并夺回文件，只在体力受制时暂时停手。')],
    floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }],
    stateDeltas: [first.delta, second.delta], now: NOW,
  });
  const correctedItem = replayed2.subjects[0].adaptive[0];
  const thirdEnvelope = createCseEnvelope({ floor: floor(floor3, '此楼没有改变该长期模式的新事实。'), floorMemory: memory(memory3), baseline, currentState: replayed2, trackedSubjects: [entities[0]], entities });
  const third = await compileCseResponse({ response: { subjects: [{ subject: '林岚', review: { adaptive: [{ previousText: '体力受制时可能暂时让步', action: 'keep' }] } }] }, envelope: thirdEnvelope, previousCurrentState: replayed2, now: NOW, deltaId: '36363636-1111-4111-8111-363636363636' });
  assert.equal(third.delta.subjectSnapshots[0].adaptive[0].id, correctedItem.id);
  assert.equal(third.delta.subjectSnapshots[0].adaptive[0].sourceDeltaId, correctedItem.sourceDeltaId);
  assert.deepEqual(third.delta.subjectSnapshots[0].changeSummary, []);
  const thirdState = { id: '45454545-1111-4111-8111-454545454545', subjects: third.delta.subjectSnapshots };
  const fourthEnvelope = createCseEnvelope({ floor: floor(floor4, '她已摆脱外力限制，旧模式不再适用。'), floorMemory: memory(memory4), baseline, currentState: thirdState, trackedSubjects: [entities[0]], entities });
  const fourth = await compileCseResponse({ response: { subjects: [{ subject: '林岚', review: { adaptive: [{ previousText: '体力受制时可能暂时让步', action: 'remove', reason: '限制条件已结束', evidence: [{ source: 'canonicalContent', quote: '已摆脱外力限制' }] }] } }] }, envelope: fourthEnvelope, previousCurrentState: thirdState, now: NOW, deltaId: '46464646-1111-4111-8111-464646464646' });
  assert.deepEqual(fourth.delta.subjectSnapshots[0].adaptive, []);
  assert.deepEqual(fourth.delta.subjectSnapshots[0].changeSummary, ['移除长期适应：体力受制时可能暂时让步（信息范围：私密；来源：本楼）']);
  assert.deepEqual(fourth.delta.source.calibrationAudit[0], {
    subjectEntityId: USER, category: 'adaptive', action: 'remove', previousText: '体力受制时可能暂时让步', previousTowardEntityId: null,
    text: null, towardEntityId: null, reason: '限制条件已结束', evidence: [{ source: 'canonicalContent', quote: '已摆脱外力限制' }],
  });
});

test('校准证据必须能定位且符合 Core 来源边界，manual Core 只有 currentUserInput 可改', async () => {
  const initialEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '甲与林岚各自作出选择。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: entities.slice(0, 2), entities });
  const initial = await compileCseResponse({ response: { subjects: [
    { subject: '林岚', additions: { core: [{ text: '重视自主', evidence: [{ source: 'userPersona', quote: '用户设定' }] }] } },
    { subject: '甲', additions: { core: [{ text: '遵守作者事实', evidence: [{ source: 'worldbook:1', quote: '作者事实' }] }] } },
  ] }, envelope: initialEnvelope, previousCurrentState: null, now: NOW, deltaId: '37373737-1111-4111-8111-373737373737' });
  const initialState = { id: '38383838-1111-4111-8111-383838383838', subjects: initial.delta.subjectSnapshots };
  const manual = await createManualCseCorrection({
    anchorDelta: initial.delta,
    currentState: initialState,
    subjectEntityId: USER,
    edits: {
      core: [{ itemId: initialState.subjects[0].core[0].id, text: '人工确认的自主边界', visibility: 'private', towardEntityId: null }],
      adaptive: [], situational: [],
    },
    allowedTowardEntityIds: [USER, A], deltaId: '39393939-1111-4111-8111-393939393939', now: NOW,
  });
  assert.equal(manual.delta.source.calibrationVersion, 1, '人工替换必须继承新版完整快照标记');
  const replayed = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [floor(FLOOR1, '甲与林岚各自作出选择。')], floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }], stateDeltas: [manual.delta], now: NOW });
  assert.deepEqual(replayed.subjects.find(subject => subject.subjectEntityId === A).core.map(item => item.text), ['遵守作者事实'], '手改一人后，另一人物同楼新版 Core 仍须重放');

  const correctionInput = { messageIndex: 2, content: '作者说明：林岚并非回避冲突，而是会明确维护自己的决定。' };
  const protectedEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '林岚继续行动。'), floorMemory: memory(MEMORY2), baseline, currentState: replayed, trackedSubjects: [entities[0]], entities, currentUserInput: correctionInput, coreUserEditedSubjectEntityIds: [USER] });
  assert.equal(protectedEnvelope.request.payload.previousState[0].coreUserEdited, true);
  assert.equal(protectedEnvelope.request.payload.trackedSubjects[0].coreUserEdited, true);
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '林岚', review: { core: [{ previousText: '人工确认的自主边界', action: 'refine', text: '被旧设定覆盖', evidence: [{ source: 'userPersona', quote: '用户设定' }] }] } }] }, envelope: protectedEnvelope, previousCurrentState: replayed, now: NOW, deltaId: '40404040-1111-4111-8111-404040404040' }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');

  const userCorrected = await compileCseResponse({ response: { subjects: [{ subject: '林岚', review: { core: [{ previousText: '人工确认的自主边界', action: 'refine', text: '会明确维护自己的决定', evidence: [{ source: 'currentUserInput', quote: '会明确维护自己的决定' }] }] } }] }, envelope: protectedEnvelope, previousCurrentState: replayed, now: NOW, deltaId: '41414141-1111-4111-8111-414141414141' });
  assert.deepEqual(userCorrected.delta.subjectSnapshots[0].core.map(item => item.text), ['会明确维护自己的决定']);
  assert.match(userCorrected.delta.subjectSnapshots[0].core[0].reason, /currentUserInput/);

  const replayedCorrection = await replayCurrentState({
    chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id,
    floors: [floor(FLOOR1, '甲与林岚各自作出选择。'), floor(FLOOR2, '林岚继续行动。')],
    floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }],
    stateDeltas: [manual.delta, userCorrected.delta], now: NOW,
  });
  assert.deepEqual(replayedCorrection.subjects.find(subject => subject.subjectEntityId === USER).core.map(item => item.text), ['会明确维护自己的决定']);
  const nextFloorEnvelope = createCseEnvelope({ floor: floor('47474747-1111-4111-8111-474747474747', '下一楼没有新的作者纠正。'), floorMemory: memory('48484848-1111-4111-8111-484848484848'), baseline, currentState: replayedCorrection, trackedSubjects: [entities[0]], entities, coreUserEditedSubjectEntityIds: [USER] });
  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '林岚', review: { core: [{ previousText: '会明确维护自己的决定', action: 'refine', text: '被旧设定再次覆盖', evidence: [{ source: 'userPersona', quote: '用户设定' }] }] } }] }, envelope: nextFloorEnvelope, previousCurrentState: replayedCorrection, now: NOW, deltaId: '49494949-1111-4111-8111-494949494949' }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED', '已接受的 user Core 纠正不能在下一楼被旧 baseline 改回');

  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '林岚', additions: { adaptive: [{ text: '凭空新增', evidence: [{ source: 'canonicalContent', quote: '正文不存在的句子' }] }] } }] }, envelope: protectedEnvelope, previousCurrentState: replayed, now: NOW, deltaId: '42424242-1111-4111-8111-424242424242' }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');
});

test('校准证据只统一明确引号样式，并把审计引用保存为来源原句', async () => {
  const quotedBaseline = structuredClone(baseline);
  quotedBaseline.worldInfoSources = [{ sourceName: '世界', content: '设定写道：“我爱你”，这句话不得改写。', activated: true }];
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲保持沉默。'), floorMemory: memory(MEMORY1), baseline: quotedBaseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const compiled = await compileCseResponse({
    response: { subjects: [{ subject: '甲', additions: { adaptive: [
      { text: '会直接表达爱意', toward: '乙', evidence: [{ source: 'worldbook:1', quote: '"我爱你"' }] },
      { text: '会否定爱意', toward: '乙', evidence: [{ source: 'worldbook:1', quote: '"我不爱你"' }] },
      { text: '会向未知对象表达', toward: '不存在的人', evidence: [{ source: 'worldbook:1', quote: '"我爱你"' }] },
    ] } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '65656565-1111-4111-8111-656565656565',
  });
  assert.deepEqual(compiled.delta.subjectSnapshots[0].adaptive.map(item => item.text), ['会直接表达爱意']);
  assert.deepEqual(compiled.delta.source.calibrationAudit[0].evidence, [{ source: 'worldbook:1', quote: '“我爱你”' }]);
  assert.match(compiled.delta.subjectSnapshots[0].adaptive[0].reason, /worldbook:1「“我爱你”」/);
  assert.ok(compiled.isolated.some(item => item.code === 'V3_CSE_EVIDENCE_UNLOCATED'));
  assert.ok(compiled.isolated.some(item => item.code === 'V3_CSE_TOWARD_UNBOUND'));
  assert.equal(JSON.stringify(compiled.delta).includes('我不爱你'), false);
});

test('同一校准操作跳过坏证据并使用合法证据，独立操作与前20条上限不被连坐', async () => {
  const oldAdaptive = {
    id: '60606060-1111-4111-8111-606060606060',
    text: '会谨慎信任他人', visibility: 'private', reason: '旧依据', origin: 'floor', towardEntityId: null,
    sourceFloorId: FLOOR1, sourceDeltaId: '61616161-1111-4111-8111-616161616161',
  };
  const previous = { id: '62626262-1111-4111-8111-626262626262', subjects: [{ subjectEntityId: A, core: [], adaptive: [oldAdaptive], situational: [] }] };
  const content = '本楼明确只否定无条件服从。甲仍会先核对事实。';
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, content), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[1]], entities });
  const mixed = await compileCseResponse({
    response: { subjects: [{
      subject: '甲',
      review: { adaptive: [{ previousText: oldAdaptive.text, action: 'refine', text: '在风险中会核对后再信任', evidence: [
        { source: 'canonicalContent', quote: '只否定无条件服从' },
        { source: 'canonicalContent', quote: '正文不存在的多次正向证明' },
      ] }] },
      additions: { adaptive: [{ text: '遇到风险会先核对事实', evidence: [{ source: 'canonicalContent', quote: '仍会先核对事实' }] }] },
    }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '63636363-1111-4111-8111-636363636363',
  });
  assert.deepEqual(mixed.delta.subjectSnapshots[0].adaptive.map(item => item.text), ['在风险中会核对后再信任', '遇到风险会先核对事实']);
  assert.ok(mixed.isolated.some(item => item.code === 'V3_CSE_EVIDENCE_UNLOCATED'));
  assert.equal(mixed.isolated.some(item => item.code === 'V3_CSE_CALIBRATION_EVIDENCE_INSUFFICIENT'), false);
  assert.deepEqual(mixed.delta.source.calibrationAudit.map(item => [item.action, item.text]), [['refine', '在风险中会核对后再信任'], ['add', '遇到风险会先核对事实']]);

  const fullyGrounded = await compileCseResponse({
    response: { subjects: [{ subject: '甲', review: { adaptive: [{ previousText: oldAdaptive.text, action: 'refine', text: '在风险中会核对后再信任', evidence: [
      { source: 'canonicalContent', quote: '只否定无条件服从' },
      { source: 'canonicalContent', quote: '仍会先核对事实' },
    ] }] } }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '64646464-1111-4111-8111-646464646464',
  });
  assert.deepEqual(fullyGrounded.delta.subjectSnapshots[0].adaptive.map(item => item.text), ['在风险中会核对后再信任']);
  assert.equal(fullyGrounded.isolated.length, 0);
  assert.deepEqual(fullyGrounded.delta.subjectSnapshots[0].changeSummary, ['调整长期适应：会谨慎信任他人（信息范围：私密；来源：本楼） → 在风险中会核对后再信任（信息范围：私密；来源：本楼）']);

  const overLimit = await compileCseResponse({
    response: { subjects: [{ subject: '甲', review: { adaptive: [{ previousText: oldAdaptive.text, action: 'refine', text: '只采用上限内合法证据', evidence: [
      { source: 'canonicalContent', quote: '只否定无条件服从' },
      ...Array.from({ length: 20 }, () => ({ source: 'canonicalContent', quote: '正文不存在的引用' })),
    ] }] } }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: '81818181-1111-4111-8111-818181818181',
  });
  assert.deepEqual(overLimit.delta.subjectSnapshots[0].adaptive.map(item => item.text), ['只采用上限内合法证据']);
  assert.equal(overLimit.delta.source.calibrationAudit[0].evidence.length, 1);
});

test('动态编译可固定超过 360 条合法逐项变化且不截断', async () => {
  const nextId = uuidFactory();
  const sourceDeltaId = nextId();
  const makePrevious = (category, index) => ({
    id: nextId(), text: `旧${category}-${index}`, visibility: 'private', reason: '旧楼已保存', origin: 'floor',
    towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId,
  });
  const previous = {
    id: nextId(),
    subjects: [{
      subjectEntityId: A,
      core: [],
      adaptive: Array.from({ length: 120 }, (_, index) => makePrevious('长期', index)),
      situational: Array.from({ length: 120 }, (_, index) => makePrevious('情境', index)),
    }],
  };
  const envelope = createCseEnvelope({
    floor: floor(FLOOR2, '甲的长期与情境状态在本楼整体更新。'), floorMemory: memory(MEMORY2), baseline,
    currentState: previous, trackedSubjects: [entities[1]], entities,
  });
  const compiled = await compileCseResponse({
    response: { subjects: [{
      subject: '甲',
      adaptive: Array.from({ length: 120 }, (_, index) => `新长期-${index}`),
      situational: Array.from({ length: 120 }, (_, index) => `新情境-${index}`),
    }] },
    envelope, previousCurrentState: previous, now: NOW, deltaId: nextId(),
  });
  assert.equal(compiled.delta.fixedChanges[0].items.length, 480);
  assert.equal(validateStateDeltaRecord(compiled.delta, { expectedChatId: CHAT }).fixedChanges[0].items.length, 480);
});

test('逐楼 timeline 只报告编译后实际变化，覆盖拒绝摘要、Situational 增改删、历史截止与重建 ID', async () => {
  const firstEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '甲连续两次核对后仍保持警惕。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const first = await compileCseResponse({
    response: { changeSummary: '根级摘要不得参与', subjects: [{ subject: '甲', additions: { adaptive: [{ text: '遇事会反复核对', evidence: [{ source: 'canonicalContent', quote: '连续两次核对' }] }] }, situational: [{ text: '保持警惕', visibility: 'private', reason: '本楼结尾' }], changeSummary: ['模型声称建立长期习惯'] }] },
    envelope: firstEnvelope, previousCurrentState: null, now: NOW, deltaId: '50505050-1111-4111-8111-505050505050',
  });
  const firstWithoutRootSummary = await compileCseResponse({
    response: { subjects: [{ subject: '甲', additions: { adaptive: [{ text: '遇事会反复核对', evidence: [{ source: 'canonicalContent', quote: '连续两次核对' }] }] }, situational: [{ text: '保持警惕', visibility: 'private', reason: '本楼结尾' }], changeSummary: ['模型声称建立长期习惯'] }] },
    envelope: firstEnvelope, previousCurrentState: null, now: NOW, deltaId: '50505050-1111-4111-8111-505050505050',
  });
  assert.deepEqual(firstWithoutRootSummary.delta, first.delta, '根级摘要存在与否不能改变编译结果');
  const previous = { id: '51515151-1111-4111-8111-515151515151', subjects: first.delta.subjectSnapshots };
  const secondEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '甲松开握紧的手，暂时平静下来。'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[1]], entities });
  const second = await compileCseResponse({
    response: { changeSummary: '另一个根级摘要', subjects: [{ subject: '甲', review: { adaptive: [{ previousText: '遇事会反复核对', action: 'refine', text: '从不再核对', evidence: [{ source: 'canonicalContent', quote: '正文里没有这句话' }] }] }, situational: [{ text: '暂时平静', visibility: 'private', reason: '松开握紧的手' }], changeSummary: ['长期习惯已经成功反转'] }] },
    envelope: secondEnvelope, previousCurrentState: previous, now: NOW, deltaId: '52525252-1111-4111-8111-525252525252',
  });
  assert.equal(second.delta.source.isolationSummary.count, second.isolated.length);
  assert.deepEqual(second.delta.source.isolationSummary.codes, ['V3_CSE_EVIDENCE_UNLOCATED', 'V3_CSE_CALIBRATION_EVIDENCE_INSUFFICIENT']);
  const timeline = deriveCseTimeline([first.delta, second.delta]);
  assert.ok(timeline[0].changes[0].items.some(item => item.category === 'situational' && item.action === 'add'));
  assert.deepEqual(timeline[1].changes[0].items.map(item => [item.category, item.action, item.before?.text, item.after?.text]), [
    ['situational', 'update', '保持警惕', '暂时平静'],
  ]);
  assert.equal(JSON.stringify(timeline[1]).includes('长期习惯已经成功反转'), false, '被拒操作的模型摘要不能进入实际变化');
  assert.deepEqual(timeline[0].endStateSubjects[0].situational.map(item => item.text), ['保持警惕'], '旧楼结束态不能混入后楼');
  assert.deepEqual(timeline[1].endStateSubjects[0].situational.map(item => item.text), ['暂时平静']);

  const changedSummary = structuredClone(second.delta);
  changedSummary.subjectSnapshots[0].changeSummary = ['完全不同的模型说明'];
  assert.deepEqual(deriveCseTimeline([first.delta, changedSummary])[1].changes, timeline[1].changes, '人物或根级摘要差异不改变实际 timeline');

  const rebuiltIds = structuredClone(second.delta);
  const frozenRebuiltChanges = structuredClone(rebuiltIds.fixedChanges);
  rebuiltIds.id = '53535353-1111-4111-8111-535353535353'; rebuiltIds.floorId = '54545454-1111-4111-8111-545454545454';
  for (const category of ['core', 'adaptive', 'situational']) for (const item of rebuiltIds.subjectSnapshots[0][category]) {
    item.id = item.id === second.delta.subjectSnapshots[0][category][0]?.id ? '55535353-1111-4111-8111-555353535353' : item.id;
    item.sourceDeltaId = rebuiltIds.id; item.sourceFloorId = rebuiltIds.floorId;
  }
  rebuiltIds.fixedChanges = frozenRebuiltChanges;
  const idTimeline = deriveCseTimeline([first.delta, second.delta, rebuiltIds]);
  assert.deepEqual(idTimeline[2].changes, timeline[1].changes, '固定变化不因前序或快照 ID 改写而重新推导');

  const removed = structuredClone(rebuiltIds);
  removed.id = '56565656-1111-4111-8111-565656565656'; removed.floorId = '57575757-1111-4111-8111-575757575757'; removed.subjectSnapshots[0].situational = [];
  const removedTimeline = deriveCseTimeline([first.delta, second.delta, rebuiltIds, removed]);
  assert.deepEqual(removedTimeline[3].changes, timeline[1].changes, '快照被外部改动也不得反向改写已固定历史变化');
});

test('timeline 与 replay 共用 legacy Core 保护，manual override 可生效且旧 isolation 字段保持未知兼容', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲作出选择。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const compiled = await compileCseResponse({ response: { subjects: [{ subject: '甲', core: [{ text: '坚持己见', visibility: 'private', reason: '首次状态' }] }] }, envelope, previousCurrentState: null, now: NOW, deltaId: '58585858-1111-4111-8111-585858585858' });
  const legacyFirst = structuredClone(compiled.delta); delete legacyFirst.source.calibrationVersion; delete legacyFirst.fixedChanges;
  const legacyOverwrite = structuredClone(legacyFirst);
  legacyOverwrite.id = '59595959-1111-4111-8111-595959595959'; legacyOverwrite.floorId = FLOOR2; legacyOverwrite.floorMemoryId = MEMORY2;
  legacyOverwrite.subjectSnapshots[0].core[0] = { ...legacyOverwrite.subjectSnapshots[0].core[0], id: '60606060-1111-4111-8111-606060606060', text: '轻易动摇', sourceFloorId: FLOOR2, sourceDeltaId: legacyOverwrite.id };
  const protectedTimeline = deriveCseTimeline([legacyFirst, legacyOverwrite]);
  assert.equal(protectedTimeline[1].noMaterialChange, false, 'legacy 保留原记录的 noMaterialChange 语义');
  assert.deepEqual(protectedTimeline[1].endStateSubjects[0].core.map(item => item.text), ['轻易动摇'], '本楼结束态只展示该楼已保存快照');
  const protectedReplay = await replayCurrentState({
    chatId: CHAT,
    narrativeGeneration: GEN,
    baselineId: baseline.id,
    floors: [{ id: FLOOR1 }, { id: FLOOR2 }],
    floorMemories: [],
    stateDeltas: [legacyFirst, legacyOverwrite],
    now: NOW,
  });
  assert.deepEqual(protectedReplay.subjects[0].core.map(item => item.text), ['坚持己见'], '全局聚合仍保留 legacy Core 保护');
  const manualOverwrite = structuredClone(legacyOverwrite); manualOverwrite.id = '61616161-1111-4111-8111-616161616161'; manualOverwrite.source.manualSubjectEntityIds = [A];
  const manualTimeline = deriveCseTimeline([legacyFirst, manualOverwrite]);
  assert.deepEqual(manualTimeline[1].changes, [], 'legacy 缺固定字段时不借前楼伪造 before/remove');
  assert.deepEqual(manualTimeline[1].endStateSubjects[0].core.map(item => item.text), ['轻易动摇'], 'legacy 快照仍参与当前态汇总');

  const withIsolation = structuredClone(compiled.delta);
  withIsolation.source.isolationSummary = { count: 2, codes: ['V3_CSE_OPTIONAL_ITEM_INVALID'] };
  assert.equal(validateStateDeltaRecord(withIsolation, { expectedChatId: CHAT }).source.isolationSummary.count, 2);
  delete withIsolation.source.isolationSummary;
  assert.equal(validateStateDeltaRecord(withIsolation, { expectedChatId: CHAT }).source.isolationSummary, undefined, '旧 delta 缺字段表示未知');
  withIsolation.source.isolationSummary = { count: 1, codes: ['V3_CSE_NOT_CONTROLLED'] };
  assert.throws(() => validateStateDeltaRecord(withIsolation, { expectedChatId: CHAT }), error => error.code === 'V3_STATEDELTA_INVALID');

  await assert.rejects(compileCseResponse({ response: { subjects: [{ subject: '甲', adaptive: [{ text: '' }], changeSummary: ['模型声称已经写入'] }] }, envelope, previousCurrentState: null, now: NOW, deltaId: '62626262-1111-4111-8111-626262626262' }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');
});

test('CSE解析保留JSON字符串内围栏、跳过schema说明并拒绝不同正式候选', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚仍在门口等待。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities });
  const options = { envelope, previousCurrentState: null, now: NOW, deltaId: '71717171-2222-4222-8222-717171717171' };
  const packet = { subjects: [{ subject: '林岚', situational: [{ text: '引用代码样例 ```json {"ok":true} ```', visibility: 'observable', reason: '本楼正文' }] }] };
  const validJsonWithFenceText = await compileCseResponse({ response: JSON.stringify(packet), ...options });
  assert.equal(validJsonWithFenceText.delta.subjectSnapshots[0].situational[0].text, packet.subjects[0].situational[0].text);

  const outerFence = `\`\`\`json\n${JSON.stringify(packet)}\n\`\`\``;
  const validInsideFenceText = await compileCseResponse({ response: outerFence, ...options });
  assert.equal(validInsideFenceText.delta.subjectSnapshots[0].situational[0].text, packet.subjects[0].situational[0].text);

  const schema = { type: 'object', properties: { subjects: { type: 'array' } } };
  const wrapped = `格式说明：\n\`\`\`json\n${JSON.stringify(schema)}\n\`\`\`\n正式结果：\n\`\`\`json\n${JSON.stringify(packet)}\n\`\`\``;
  const wrappedResult = await compileCseResponse({ response: wrapped, ...options });
  assert.equal(wrappedResult.delta.subjectSnapshots[0].situational[0].text, packet.subjects[0].situational[0].text);

  const malformedSchema = `格式说明：\n\`\`\`json\n{"properties":{"subjects":{"type":"array"}},"description":}\n\`\`\`\n正式结果：\n\`\`\`json\n${JSON.stringify(packet)}\n\`\`\``;
  const malformedSchemaResult = await compileCseResponse({ response: malformedSchema, ...options });
  assert.equal(malformedSchemaResult.delta.subjectSnapshots[0].situational[0].text, packet.subjects[0].situational[0].text);

  const reordered = { subjects: [{ situational: [{ reason: '本楼正文', visibility: 'observable', text: packet.subjects[0].situational[0].text }], subject: '林岚' }] };
  const equivalent = await compileCseResponse({ response: `\`\`\`json\n${JSON.stringify(packet)}\n\`\`\`\n\`\`\`json\n${JSON.stringify(reordered)}\n\`\`\``, ...options });
  assert.equal(equivalent.delta.subjectSnapshots[0].situational[0].text, packet.subjects[0].situational[0].text);

  const conflict = structuredClone(packet); conflict.subjects[0].situational[0].text = '已经离开门口';
  await assert.rejects(compileCseResponse({ response: `\`\`\`json\n${JSON.stringify(packet)}\n\`\`\`\n\`\`\`json\n${JSON.stringify(conflict)}\n\`\`\``, ...options }), error =>
    error.code === 'V3_CSE_SUBJECT_RESULT_AMBIGUOUS' && error.message === '模型返回了多份不同的人物状态，无法确认；请重新分析本楼。');

  const check = { userEntityId: USER, personaLocator: 'persona-linlan', descriptionFingerprint: `sha256:${'a'.repeat(64)}`, hasDescription: true };
  const requestSources = { userPersona: { ...baseline.userPersona, description: '调查员林岚，重视查明事实。', personaLocator: check.personaLocator }, characterCard: baseline.characterCard, worldInfoSources: [], authorNote: { content: '' }, fingerprint: `sha256:${'b'.repeat(64)}` };
  const currentUserInput = { messages: [{ sourceSnapshotIndex: 0, messageIndex: 0, content: '我刚才表现得很谨慎。' }] };
  const extractionEnvelope = createCseEnvelope({ floor: floor(FLOOR1, '林岚继续调查。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[0]], entities, requestSources, currentUserInput, userCoreExtraction: check });
  const extractionSubject = { subject: '林岚', additions: { core: [{ text: '重视查明事实', evidence: [{ source: 'userPersona', quote: '重视查明事实' }] }] } };
  const extractionOptions = { envelope: extractionEnvelope, previousCurrentState: null, now: NOW, deltaId: '78787878-2222-4222-8222-787878787878', userCoreExtraction: check };
  await assert.rejects(compileCseResponse({ response: `\`\`\`json\n${JSON.stringify({ userCoreExtraction: { status: 'traits' }, subjects: [extractionSubject] })}\n\`\`\`\n\`\`\`json\n${JSON.stringify({ userCoreExtraction: { status: 'insufficient' }, subjects: [extractionSubject] })}\n\`\`\``, ...extractionOptions }), error =>
    error.code === 'V3_CSE_SUBJECT_RESULT_AMBIGUOUS', '不同 Core 提取结论会改变用户 Core 保存结果，不能视为等价候选');
});

test('用户历史缺少本楼确认时只隔离该Adaptive并保留同响应有效状态', async () => {
  const historicalContent = '过去遇事时先核对再行动。';
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲继续在门口等候。'), floorMemory: memory(MEMORY1), baseline, currentState: null,
    trackedSubjects: [entities[0], entities[1]], entities, userAdaptiveHistory: [{ floorId: FLOOR2, assistantSeq: 4, content: historicalContent }] });
  const compiled = await compileCseResponse({
    response: { subjects: [
      { subject: '林岚', additions: { adaptive: [{ text: '遇事会先核对', evidence: [{ source: `userAdaptiveHistory:${FLOOR2}`, quote: historicalContent }] }] } },
      { subject: '甲', situational: [{ text: '正在门口等候', visibility: 'observable', reason: '本楼结尾' }] },
    ] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '72727272-2222-4222-8222-727272727272',
  });
  assert.deepEqual(compiled.delta.subjectSnapshots.find(subject => subject.subjectEntityId === USER).adaptive, []);
  assert.deepEqual(compiled.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A).situational.map(item => item.text), ['正在门口等候']);
  assert.deepEqual(compiled.delta.source.isolationSummary, { count: 1, codes: ['V3_CSE_USER_HISTORY_CURRENT_CONFIRMATION_MISSING'] });
  assert.deepEqual(validateStateDeltaRecord(compiled.delta, { expectedChatId: CHAT }).source.isolationSummary, compiled.delta.source.isolationSummary);
  assert.deepEqual(deriveCseTimeline([compiled.delta])[0].isolationSummary, compiled.delta.source.isolationSummary, '时间线保留新增受控隔离码');

  await assert.rejects(compileCseResponse({
    response: { subjects: [{ subject: '林岚', additions: { adaptive: [{ text: '遇事会先核对', evidence: [{ source: `userAdaptiveHistory:${FLOOR2}`, quote: historicalContent }] }] } }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '73737373-2222-4222-8222-737373737373',
  }), error => error.code === 'V3_CSE_ALL_CANDIDATES_ISOLATED');
});

test('人工状态编辑按分类分别说明空内容、超长内容和无效信息范围', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲仍保持谨慎。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  const initial = await compileCseResponse({ response: { subjects: [{ subject: '甲', core: [{ text: '重视承诺', visibility: 'private', reason: '本楼' }] }] },
    envelope, previousCurrentState: null, now: NOW, deltaId: '74747474-2222-4222-8222-747474747474' });
  const subject = initial.delta.subjectSnapshots[0], original = subject.core[0];
  const correction = (fields, coreEdits = [{ itemId: original.id, ...fields }]) => createManualCseCorrection({ anchorDelta: initial.delta, currentState: { subjects: [subject] }, subjectEntityId: A,
    edits: { core: coreEdits, adaptive: [], situational: [] }, allowedTowardEntityIds: [A, B],
    deltaId: '75757575-2222-4222-8222-757575757575', now: NOW });
  const cases = [
    [{ text: '', visibility: 'private' }, '核心特质第1项内容为空，请填写或删除该项。'],
    [{ text: '长'.repeat(4001), visibility: 'private' }, '核心特质第1项内容超过4000字，请缩短后保存。'],
    [{ text: '重视承诺', visibility: 'unknown' }, '核心特质第1项信息范围无效，请重新选择。'],
  ];
  for (const [fields, message] of cases) await assert.rejects(correction(fields), error => error.code === 'V3_CSE_MANUAL_INPUT_INVALID' && error.message === message);
  await assert.rejects(correction({}, Array.from({ length: 121 }, (_, index) => ({ text: `项目${index}`, visibility: 'private' }))), error =>
    error.code === 'V3_CSE_MANUAL_INPUT_INVALID' && error.message === '核心特质最多120项，请删减后保存。');
  const boundary = await correction({ text: '长'.repeat(4000), visibility: 'private' });
  assert.equal(boundary.delta.subjectSnapshots[0].core[0].text.length, 4000);
});

test('真实 runtime 投影保留情境对象名称且只暴露有效变化与安全隔离摘要', async () => {
  const h = runtimeHarness({ cse: options => ({ jsonData: { changeSummary: '根级成功说明', subjects: [{ subject: '主角', adaptive: [{ text: '' }], situational: {
    self: [{ text: '记得带伞', visibility: 'private', reason: '收到提醒' }],
    relations: [{ text: '此刻仍想先等裴晚生回应', toward: '裴晚生', visibility: 'expressed', reason: '仍在等待' }],
  }, changeSummary: ['核心人格已经改变'] }] } }) });
  let state = await h.runtime.start().then(() => h.runtime.extractNext());
  state = await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  const record = state.cseFloors[0].record;
  assert.equal(state.cseFloors[0].status, 'ready');
  assert.deepEqual(record.subjects[0].changes.map(change => ({ category: change.category, action: change.action, beforeText: change.beforeText, afterText: change.afterText })), [
    { category: 'situational', action: 'add', beforeText: null, afterText: '记得带伞' },
    { category: 'situational', action: 'add', beforeText: null, afterText: '此刻仍想先等裴晚生回应' },
  ]);
  assert.equal(record.subjects[0].changes[0].after.reason, '收到提醒');
  assert.equal(record.subjects[0].changes[1].after.towardDisplayName, '裴晚生');
  assert.equal(JSON.stringify(record).includes('核心人格已经改变'), false);
  assert.deepEqual(record.isolationSummary, { count: 1, codes: ['V3_CSE_OPTIONAL_ITEM_INVALID'] });
  assert.deepEqual(record.endStateSubjects[0].situational.map(item => item.text), ['记得带伞', '此刻仍想先等裴晚生回应']);
  const graph = await h.store.readReachable({ mode: 'runtime' });
  const persisted = graph.stateDeltas.at(-1).subjectSnapshots.find(subject => subject.subjectEntityId === record.endStateSubjects[0].subjectEntityId);
  assert.deepEqual(persisted.situational.map(item => [item.text, item.towardEntityId]), [['记得带伞', null], ['此刻仍想先等裴晚生回应', record.endStateSubjects[0].situational[1].towardEntityId]], '存储继续使用旧数组记录格式');
  assert.equal(state.cseSubjects[0].situational[1].towardDisplayName, '裴晚生');
  const cold = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat });
  const coldState = await cold.runtime.start();
  const coldUser = coldState.cseSubjects.find(subject => subject.displayName === '林岚');
  assert.deepEqual(coldUser.situational.map(item => [item.text, item.towardDisplayName]), [['记得带伞', null], ['此刻仍想先等裴晚生回应', '裴晚生']], '新 runtime 冷读仍从旧数组持久记录恢复分区结果');
});

test('runtime 的 CSE 只读 FloorMemory 冻结 USER；宿主改动不影响在途提交，0 楼与非紧邻均不借更早输入', async () => {
  let releaseCse;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const h = runtimeHarness({ chat: [user('原始作者输入'), assistant('第一楼。'), assistant('确认第一楼。')], cse: options => new Promise(resolve => { releaseCse = () => resolve({ jsonData: reviewedCsePacket(options) }); markStarted(); }) });
  const pending = h.runtime.start().then(() => h.runtime.extractNext());
  await started;
  const request = JSON.parse(h.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT).taskMessages[0].content);
  assert.deepEqual(request.payload.currentUserInput, { source: 'currentUserInput', messages: [{ sourceSnapshotIndex: 0, messageIndex: 0, content: '原始作者输入' }] });
  h.context.chat.splice(0, 1);
  h.emit('MESSAGE_DELETED', 0);
  releaseCse();
  await pending;
  const reachable = await h.store.readReachable({ mode: 'runtime' });
  assert.equal(reachable.stateDeltas.length, 1);
  assert.equal(h.runtime.getState().lastCseError, null);

  const zero = runtimeHarness({ chat: [assistant('零号位置的 AI 楼。'), assistant('确认。')] });
  await zero.runtime.start().then(() => zero.runtime.extractNext());
  const zeroRequest = JSON.parse(zero.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT).taskMessages[0].content);
  assert.equal(zeroRequest.payload.currentUserInput, null);

  const notAdjacent = runtimeHarness({ chat: [user('更早输入'), assistant('第一楼。'), assistant('第二楼。'), assistant('确认第二楼。')] });
  await notAdjacent.runtime.start().then(() => notAdjacent.runtime.extractNext());
  await notAdjacent.runtime.extractNext();
  const cseRequests = notAdjacent.calls.filter(call => call.systemPrompt === CSE_SYSTEM_PROMPT).map(call => JSON.parse(call.taskMessages[0].content));
  assert.equal(cseRequests.at(-1).payload.currentUserInput, null, '上一条为 AI 时不能越过它借用更早 user');

  const multiple = runtimeHarness({ chat: [user('连续输入一'), user('连续输入二'), assistant('合并回应。'), assistant('确认合并回应。')] });
  await multiple.runtime.start().then(() => multiple.runtime.extractNext());
  const multipleRequest = JSON.parse(multiple.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT).taskMessages[0].content);
  assert.deepEqual(multipleRequest.payload.currentUserInput, { source: 'currentUserInput', messages: [
    { sourceSnapshotIndex: 0, messageIndex: 0, content: '连续输入一' },
    { sourceSnapshotIndex: 1, messageIndex: 1, content: '连续输入二' },
  ] });

  const autoHidden = runtimeHarness({ chat: [
    { is_user: true, is_system: true, extra: { qianqianjieAutoHide: { schemaVersion: 1, chatId: CHAT } }, mes: '自动隐藏但仍是作者输入' },
    assistant('读取隐藏作者输入。'),
    assistant('确认读取。'),
  ] });
  await autoHidden.runtime.start().then(() => autoHidden.runtime.extractNext());
  const autoHiddenRequest = JSON.parse(autoHidden.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT).taskMessages[0].content);
  assert.deepEqual(autoHiddenRequest.payload.currentUserInput, { source: 'currentUserInput', messages: [{ sourceSnapshotIndex: 0, messageIndex: 0, content: '自动隐藏但仍是作者输入' }] });

  const trueSystem = runtimeHarness({ chat: [
    { is_user: true, is_system: true, extra: { type: 'narrator' }, mes: '宿主 system 消息' },
    assistant('不把 system 当作者输入。'),
    assistant('确认排除。'),
  ] });
  await trueSystem.runtime.start().then(() => trueSystem.runtime.extractNext());
  const trueSystemRequest = JSON.parse(trueSystem.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT).taskMessages[0].content);
  assert.equal(trueSystemRequest.payload.currentUserInput, null, '带宿主 extra.type 的真实 system 不能成为作者输入');
});

test('CSE dependency snapshot 每次只克隆一次缺省 provenance，保存前重新读取来源', async () => {
  const cases = [
    { frozenCount: 8 },
    { frozenCount: 16 },
    { frozenCount: 1, emptyMemorySignature: true },
    { frozenCount: 1, changeSourceBeforeSave: true },
  ];
  for (const { frozenCount, emptyMemorySignature = false, changeSourceBeforeSave = false } of cases) {
    const chat = [];
    for (let index = 0; index < frozenCount + 1; index += 1) {
      chat.push(user(`用户发言 ${index + 1}`), assistant(`角色回应 ${index + 1}`));
    }
    chat.push(user('下一段对话'));
    const h = runtimeHarness({ chat, cse: options => ({ jsonData: reviewedCsePacket(options) }) });
    await h.runtime.start();
    for (let index = 0; index < frozenCount + 1; index += 1) await h.runtime.extractNext();
    const savedBefore = await h.store.readReachable({ mode: 'runtime' });
    assert.equal(savedBefore.floors.length, frozenCount + 1);
    assert.equal(savedBefore.floorMemories.filter(item => item.recordStatus === 'active').length, frozenCount + 1);
    const targetFloorId = savedBefore.floors.at(-1).id;
    const previousTargetDelta = savedBefore.stateDeltas.find(item => item.floorId === targetFloorId);
    assert.ok(previousTargetDelta, '目标楼已有可替换的 CSE delta');
    const frozenIds = new Set(savedBefore.floors.slice(0, frozenCount).map(floor => floor.id));
    const migrationDescriptor = createMigrationDescriptor({
      id: '99999999-2222-4222-8222-222222222222', chatId: CHAT,
      source: { chatId: '88888888-2222-4222-8222-222222222222', hostChatId: 'prior-host-chat', characterLocator: 'character.png', personaLocator: 'persona.png' },
      reachable: { ...savedBefore, floors: savedBefore.floors.slice(0, frozenCount) },
      createdAt: NOW,
    });
    assert.equal(migrationDescriptor.frozenFloorIds.length, frozenCount);
    const descriptor = { ...migrationDescriptor, sourceFloorProvenance: [], summarySources: [] };
    const provenance = {};
    for (let index = 0; index < 14; index += 1) {
      const floorId = savedBefore.floors[index]?.id ?? `77777777-${String(index + 1).padStart(4, '0')}-4222-8222-222222222222`;
      provenance[floorId] = { timeEdited: false, storyClockSignature: `synthetic-clock-${index + 1}` };
    }
    assert.equal(Object.keys(provenance).length, 14);

    const provenanceObjects = new WeakSet();
    let snapshotPhase = 'request', requestCount = 0;
    const cloneCounts = { request: 0, saveRecheck: 0, otherTracked: 0 };
    const originalStructuredClone = globalThis.structuredClone;
    const decoratedGraph = async options => {
      const graph = await h.store.readReachable(options);
      const floorMemories = graph.floorMemories.map(memory => {
        if (!frozenIds.has(memory.floorId)) return memory;
        const copy = { ...memory };
        if (emptyMemorySignature) copy.sourceStoryClockSignature = '';
        else delete copy.sourceStoryClockSignature;
        return copy;
      });
      const currentProvenance = { ...provenance };
      provenanceObjects.add(currentProvenance);
      return {
        ...graph,
        floorMemories,
        migrationDescriptor: descriptor,
        run: { ...graph.run, diagnostics: { ...graph.run.diagnostics, floorProvenance: currentProvenance } },
      };
    };
    const cseStore = {
      async readReachable(options) { return decoratedGraph(options); },
      putRecord: (...args) => h.store.putRecord(...args),
      commitRoot: (...args) => h.store.commitRoot(...args),
      recordKey: (...args) => h.store.recordKey(...args),
    };
    const cseRuntime = createCseRuntime({
      store: cseStore, hostAdapter: h.hostAdapter,
      generateAnalysisTask: async options => {
        requestCount += 1;
        snapshotPhase = 'saveRecheck';
        if (changeSourceBeforeSave) provenance[savedBefore.floors[0].id].storyClockSignature = 'latest-source-before-save';
        return { jsonData: reviewedCsePacket(options) };
      },
      now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} },
    });
    await cseRuntime.load(await decoratedGraph({ mode: 'runtime' }));
    globalThis.structuredClone = function countTrackedProvenance(value, ...args) {
      if (value && typeof value === 'object' && provenanceObjects.has(value)) {
        const stack = new Error().stack ?? '';
        if (stack.includes('floorProvenanceForReachable') && stack.includes('dependencySnapshot')) cloneCounts[snapshotPhase === 'request' ? 'request' : 'saveRecheck'] += 1;
        else cloneCounts.otherTracked += 1;
      }
      return originalStructuredClone(value, ...args);
    };
    let state;
    try {
      state = await cseRuntime.analyzeFloor(targetFloorId, { replaceExisting: true });
    } finally {
      globalThis.structuredClone = originalStructuredClone;
    }
    assert.equal(requestCount, 1);
    const expectedCloneCount = emptyMemorySignature ? 0 : 1;
    assert.deepEqual(cloneCounts, { request: expectedCloneCount, saveRecheck: expectedCloneCount, otherTracked: 0 },
      `冻结楼数 ${frozenCount}：每个快照只整理一次缺省来源字典，空字符串签名有效`);
    const coldRead = await h.store.readReachable({ mode: 'runtime' });
    assert.equal(coldRead.stateDeltas.length, frozenCount + 1, '分析结果经真实 FoundationStore 保存并冷读');
    const updatedTargetDelta = coldRead.stateDeltas.find(item => item.floorId === targetFloorId);
    assert.ok(updatedTargetDelta, '冷读包含更新后的目标楼 delta');
    if (changeSourceBeforeSave) {
      assert.equal(state.lastCseError?.phase, 'stale', '保存前来源变化仍使旧请求失效');
      assert.equal(updatedTargetDelta.id, previousTargetDelta.id, '来源变化后不得替换目标 delta');
      assert.equal(coldRead.rootRevision, savedBefore.rootRevision, '来源变化后不得提交新 root');
      assert.equal(coldRead.root.headCheckpointId, savedBefore.root.headCheckpointId, '来源变化后不得提交新 checkpoint');
    } else {
      assert.equal(state.cseFloors.find(item => item.floorId === targetFloorId).status, 'noChange');
      assert.notEqual(updatedTargetDelta.id, previousTargetDelta.id, 'replaceExisting 必须持久化一个新的目标楼 delta');
      assert.ok(coldRead.rootRevision > savedBefore.rootRevision, '目标楼替换必须推进 root revision');
      assert.notEqual(coldRead.root.headCheckpointId, savedBefore.root.headCheckpointId, '目标楼替换必须提交新的 checkpoint');
      assert.equal(state.cseFloors.find(item => item.floorId === targetFloorId).deltaId, updatedTargetDelta.id,
        '运行时状态与独立冷读的目标楼 delta 身份一致');
    }
  }
});


test('有效别名：实际CSE请求复用人工或已审AI目录而不回到原实体别名', async () => {
  for (const source of ['manual', 'reviewed']) {
  const requests = [];
  const h = runtimeHarness({
    extractor: () => ({ jsonData: { summary: '阿青抵达。', people: [{ name: '阿青', aliases: ['旧称', '旧号'], presence: 'present' }] } }),
    cse: options => { requests.push(JSON.parse(options.taskMessages[0].content)); return { jsonData: reviewedCsePacket(options) }; },
  });
  const state = await h.runtime.start().then(() => h.runtime.extractNext());
  const reachable = await h.store.readReachable({ mode: 'runtime' });
  const person = reachable.entities.find(e => e.displayName === '阿青'); assert.ok(person);
  h.runtime.setIdentityProjection({ profilesByEntityId: { [person.id]: { name: '青禾', aliases: '新称', manualFields: source === 'manual' ? ['aliases'] : [], ...(source === 'reviewed' ? { aliasesComplete: true } : {}) } } });
  await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  const payload = requests.at(-1).payload;
  const entry = payload.trackedSubjects.find(e => e.name === '青禾');
  assert.equal(payload.knownPeople.some(e => e.name === '青禾'), false);
  assert.ok(entry); assert.deepEqual(entry.aliases, ['青禾', '新称', '阿青']);
  assert.ok(!Object.hasOwn(entry, 'entity') && !Object.hasOwn(entry, 'profile'));
  assert.deepEqual((await h.store.readReachable({ mode: 'runtime' })).entities.find(e => e.id === person.id).aliases, person.aliases);
  }
});


test('空Persona没有独立校准材料时不占本楼NPC的分析席位', async () => {
  const h = runtimeHarness({ chat: [assistant('甲独自守住码头入口。'), user('继续')],
    extractor: () => ({ jsonData: { summary: '甲独自守住码头入口。', people: [{ name: '甲', presence: 'present' }] } }),
    cse: options => {
      assert.deepEqual(JSON.parse(options.taskMessages[0].content).payload.trackedSubjects.map(item => item.name), ['甲']);
      return { jsonData: { subjects: [{ subject: '甲', situational: { self: [{ text: '仍在码头守候', visibility: 'observable' }], relations: [] } }] } };
    } });
  h.context.powerUserSettings.persona_description = '';
  await h.runtime.start(); const state = await h.runtime.extractNext();
  assert.equal(state.cseReady, true); assert.equal(h.calls.filter(call => call.testRoute === 'analysis').length, 1);
});

test('关系历史：混合未知history引用不能靠本楼引文放行新增Adaptive', async () => {
  const content = '甲对乙说以后仍先共同核对。';
  const envelope = createCseEnvelope({floor:floor(FLOOR2,content),floorMemory:memory(MEMORY2),baseline,currentState:null,trackedSubjects:[entities[1]],entities});
  const result = await compileCseResponse({envelope,previousCurrentState:null,now:NOW,deltaId:'76767676-2222-4222-8222-767676767676',response:{subjects:[{subject:'甲',
    additions:{adaptive:[{text:'会先和乙核对',toward:'乙',evidence:[{source:'canonicalContent',quote:content},{source:'relationHistory:unknown',quote:'旧事'}]}]},
    situational:[{text:'站在门口',visibility:'observable'}]}]}});
  assert.deepEqual(result.delta.subjectSnapshots[0].adaptive,[]);
  assert.equal(result.delta.subjectSnapshots[0].situational[0].text,'站在门口');
});

function relationHistoryFixture() {
  const old = {...memory(MEMORY1),floorId:FLOOR1,recordStatus:'active',actions:[{itemId:'action-1',actorEntityId:A,targetEntityIds:[B],action:'甲与乙共同核对旧清单',completion:'completed',result:'清单已核对',evidenceRefs:[{floorId:FLOOR1,quotedText:'甲与乙共同核对旧清单。',evidenceMode:'explicit'}]}],privateCognition:[{ownerEntityId:A,content:'未说出口的怀疑'}]};
  const current = {...memory(MEMORY2),floorId:FLOOR2,recordStatus:'active',actions:[{actorEntityId:A,targetEntityIds:[B]}]};
  return {old,current,floors:[{...floor(FLOOR1,'旧楼'),assistantSeq:1},{...floor(FLOOR2,'甲对乙说以后仍先共同核对。'),assistantSeq:2}]};
}

async function relationEnvelope({currentState=null,historyMutate=items=>items}={}) {
  const {selectRelationHistory}=await import('../src/v3/cse-runtime.js');
  const f=relationHistoryFixture();
  const history=historyMutate(selectRelationHistory({floors:f.floors,floorMemories:[f.old,f.current],targetIndex:1,floorMemory:f.current,entities,trackedSubjectEntityIds:[A,B]}));
  const envelope=createCseEnvelope({floor:f.floors[1],floorMemory:f.current,baseline,currentState,trackedSubjects:[entities[1],entities[2]],entities,relationHistory:history});
  const historyRef={source:history[0]?.source,quote:'甲与乙共同核对旧清单。'}, currentRef={source:'canonicalContent',quote:f.floors[1].content.canonicalContent};
  return {envelope,historyRef,currentRef,history};
}

test('关系历史：有效人对只取已归属动作沟通承诺，聚合按实际来源且不越目标楼',async()=>{
  const {selectRelationHistory}=await import('../src/v3/cse-runtime.js'); const f=relationHistoryFixture();
  const aggregate={...f.old,id:'aggregate-memory',floorId:FLOOR2,actions:[...f.old.actions,{...f.old.actions[0],itemId:'future',evidenceRefs:[{floorId:'future',quotedText:'未来动作'}]}]};
  const target={id:'target',assistantSeq:3};
  const history=selectRelationHistory({floors:[...f.floors,target],floorMemories:[aggregate],targetIndex:2,floorMemory:f.current,entities,trackedSubjectEntityIds:[A,B]});
  assert.equal(history.length,1);assert.equal(history[0].floorId,FLOOR1);assert.equal(history[0].floorMemoryId,'aggregate-memory');
  assert.equal(JSON.stringify(history).includes('未说出口'),false);assert.equal(history[0].record.completion,'completed');
  assert.deepEqual(selectRelationHistory({floors:f.floors,floorMemories:[f.old],targetIndex:1,floorMemory:{participants:[{entityId:A},{entityId:B}]},entities,trackedSubjectEntityIds:[A,B]}),[],'同场不自动配对');
  assert.deepEqual(selectRelationHistory({floors:f.floors,floorMemories:[f.old],targetIndex:1,floorMemory:f.current,entities:entities.filter(item=>item.id!==B),trackedSubjectEntityIds:[A]}),[],'删除投影不得复活旧目标');
});

test('关系历史：合法有向Adaptive保存audit，不镜像或改写Core',async()=>{
  const {envelope,historyRef,currentRef}=await relationEnvelope();
  assert.ok(envelope.request.payload.relationHistory[0].record.actor==='甲');
  const result=await compileCseResponse({envelope,previousCurrentState:null,now:NOW,deltaId:'78787878-2222-4222-8222-787878787878',response:{subjects:[{subject:'甲',additions:{adaptive:[{text:'合作核对时主动说明差异',toward:'乙',evidence:[historyRef,currentRef]}]},situational:[]},{subject:'乙',situational:[]}]}});
  const subject=result.delta.subjectSnapshots.find(item=>item.subjectEntityId===A);
  assert.equal(subject.adaptive[0].towardEntityId,B);assert.equal(subject.adaptive[0].sourceFloorId,FLOOR2);assert.deepEqual(subject.core,[]);
  assert.deepEqual(result.delta.subjectSnapshots.find(item=>item.subjectEntityId===B).adaptive,[]);
  assert.equal(result.delta.source.calibrationAudit[0].evidence[0].source,historyRef.source);
  assert.deepEqual(validateStateDeltaRecord(result.delta,{expectedChatId:CHAT}).source.calibrationAudit,result.delta.source.calibrationAudit);
});

test('关系历史：坏来源/用途/截断均整条隔离，其它当楼更新保留',async()=>{
  const {envelope,historyRef,currentRef}=await relationEnvelope();
  const cases=[
    {refs:[historyRef]}, {refs:[historyRef,{source:'canonicalContent',quote:'不存在的当楼引文'}]},
    {refs:[historyRef,currentRef,{source:'not-provided',quote:'无'}]},
    {refs:[{...historyRef,source:'relationHistory:unknown'},currentRef]},
    {refs:[{...historyRef,source:'RelationHistory:unknown'},currentRef]},
    {refs:[...Array.from({length:20},()=>currentRef),historyRef]},
    {refs:[{...historyRef,quote:historyRef.quote+' '.repeat(2001)},currentRef]},
    {refs:[historyRef,currentRef],category:'core'}, {refs:[historyRef,currentRef],toward:null},
    {refs:[historyRef,currentRef],toward:'林岚'}, {refs:[{...historyRef,source:historyRef.source+' '.repeat(161)},currentRef]},
  ];
  for(const [index,item] of cases.entries()) {
    const category=item.category??'adaptive'; const addition={text:'不能写入的关系判断',toward:Object.hasOwn(item,'toward')?item.toward:'乙',evidence:item.refs};
    const result=await compileCseResponse({envelope,previousCurrentState:null,now:NOW,deltaId:`${String(79000000+index)}-2222-4222-8222-787878787878`,response:{subjects:[{subject:'甲',additions:{[category]:[addition]},situational:[{text:'仍在门口',visibility:'observable'}]}]}});
    assert.deepEqual(result.delta.subjectSnapshots[0][category],[],`case ${index}`);
    assert.equal(result.delta.subjectSnapshots[0].situational[0].text,'仍在门口');
  }
});

test('关系历史：refine/remove用旧toward核对，坏ref保旧项，direct入口拒新协议',async()=>{
  const initial=await relationEnvelope(); const first=await compileCseResponse({envelope:initial.envelope,previousCurrentState:null,now:NOW,deltaId:'80808080-2222-4222-8222-787878787878',response:{subjects:[{subject:'甲',additions:{adaptive:[{text:'合作时会先核对',toward:'乙',evidence:[initial.historyRef,initial.currentRef]}]}}]}});
  const previous={id:'81818181-2222-4222-8222-787878787878',subjects:first.delta.subjectSnapshots};
  const {envelope,historyRef,currentRef}=await relationEnvelope({currentState:previous});
  for(const action of ['keep','refine','remove']) {
    const base={previousText:'合作时会先核对',action,text:'合作时先解释再核对',evidence:[historyRef,currentRef]};
    const compile=review=>compileCseResponse({envelope,previousCurrentState:previous,now:NOW,deltaId:'82828282-2222-4222-8222-787878787878',response:{subjects:[{subject:'甲',review:{adaptive:[review]},situational:[]}]}});
    const good=await compile(base);assert.deepEqual(good.delta.subjectSnapshots[0].adaptive.map(item=>item.text),action==='remove'?[]:[action==='refine'?base.text:base.previousText]);
    const bad=await compile({...base,evidence:[currentRef,{source:'relationHistory:bad',quote:'坏引用'}]});assert.equal(bad.delta.subjectSnapshots[0].adaptive[0].text,base.previousText);
  }
  for(const category of ['core','adaptive','situational']) {
    const result=await compileCseResponse({envelope,previousCurrentState:previous,now:NOW,deltaId:'83838383-2222-4222-8222-787878787878',response:{subjects:[{subject:'甲',[category]:[{text:'直接新条',toward:'乙',evidence:[historyRef,currentRef]}]},{subject:'乙',situational:[]}]}});
    assert.equal(result.delta.subjectSnapshots.find(item=>item.subjectEntityId===A)[category].some(item=>item.text==='直接新条'),false);
  }
});

test('关系历史：正式别名中藏入新来源也整条隔离',async()=>{
  const {envelope,currentRef}=await relationEnvelope();
  const cases=[{evidence:[currentRef],证据:[{source:'relationHistory:unknown',quote:'旧事'}]},
    {evidence:[{...currentRef,来源:'relationHistory:unknown'}]},
    {evidence:[currentRef,{source:'relation_history:unknown',quote:'旧事'}]},
    {' Evidence ':[currentRef,{source:'relationHistory:bad',quote:'旧事'}]},
    {evidence:[currentRef,{' SOURCE ':'relationHistory:bad',quote:'旧事'}]}];
  for(const item of cases) {
    const result=await compileCseResponse({envelope,previousCurrentState:null,now:NOW,deltaId:'84848484-2222-4222-8222-787878787878',response:{subjects:[{subject:'甲',additions:{adaptive:[{text:'不应生效',toward:'乙',...item}]},situational:[]}]}});
    assert.deepEqual(result.delta.subjectSnapshots[0].adaptive,[]);
  }
});

test('关系历史：仅坏新kind不能整楼交卷，有完整情境时保旧且原一次请求',async()=>{
  const first=await relationEnvelope();
  const seeded=await compileCseResponse({envelope:first.envelope,previousCurrentState:null,now:NOW,deltaId:'85858585-2222-4222-8222-787878787878',response:{subjects:[{subject:'甲',additions:{adaptive:[{text:'合作时会先核对',toward:'乙',evidence:[first.historyRef,first.currentRef]}]}}]}});
  const previous={id:'86868686-2222-4222-8222-787878787878',subjects:seeded.delta.subjectSnapshots};
  const {envelope,currentRef}=await relationEnvelope({currentState:previous});
  for(const mode of ['add','keep','refine','remove','direct']) {
    const refs=[currentRef,{source:'relationHistory:unknown',quote:'坏历史'}], item={text:'不应覆盖的模式',toward:'乙',evidence:refs};
    const subject=mode==='add'?{subject:'甲',additions:{adaptive:[item]}}:mode==='direct'?{subject:'甲',adaptive:[item]}:{subject:'甲',review:{adaptive:[{...item,previousText:'合作时会先核对',action:mode}]}};
    let calls=0;
    await assert.rejects(compileCseResponse({envelope,previousCurrentState:previous,now:NOW,deltaId:'87878787-2222-4222-8222-787878787878',response:{subjects:[subject]}}), error => error.code === 'V3_CSE_FORMAT_INVALID');
    const result=await runCseRequest({envelope,previousCurrentState:previous,now:NOW,deltaId:'87878787-2222-4222-8222-787878787878',generateAnalysisTask:async()=>{calls++;return{jsonData:{subjects:[{...subject,situational:{self:[],relations:[]}}]}};}});
    assert.equal(calls,1,mode);assert.equal(result.delta.subjectSnapshots[0].adaptive[0].text,'合作时会先核对');assert.ok(result.delta.source.isolationSummary);
  }
});

test('关系历史：正常两楼仅原摘要/CSE调用，冷读audit与原C候选消费贯通',async()=>{
  const texts=['甲与乙共同核对旧清单。','甲对乙说以后仍先共同核对。'];
  let analysisCount=0,secondHistory;
  const h=runtimeHarness({chat:[user('开场'),assistant(texts[0]),user('继续'),assistant(texts[1]),user('稳定')],extractor:options=>{
    const payload=JSON.parse(options.taskMessages[0].content).payload;
    return{jsonData:{summary:payload.canonicalContent,people:[{name:'甲'},{name:'乙'}],actions:[{actor:'甲',targets:['乙'],action:payload.canonicalContent,completion:'completed',result:'共同核对完成'}]}};
  },cse:options=>{
    analysisCount++;const payload=JSON.parse(options.taskMessages[0].content).payload;
    if(analysisCount===1)return{jsonData:{subjects:[{subject:'甲',situational:[]},{subject:'乙',situational:[]}]}};
    secondHistory=payload.relationHistory;const history=secondHistory[0];
    return{jsonData:{subjects:[{subject:'甲',additions:{adaptive:[{text:'合作核对时主动说明差异',toward:'乙',evidence:[{source:history.source,quote:history.record.action},{source:'canonicalContent',quote:payload.canonicalContent}]}]}}]}};
  }});
  await h.runtime.start();await h.runtime.extractNext();await h.runtime.extractNext();
  assert.equal(analysisCount,2);assert.equal(h.calls.filter(item=>item.testRoute==='utility').length,2);
  assert.equal(secondHistory.length,1);assert.equal(secondHistory[0].assistantSeq,1);
  const graph=await h.store.readReachable({mode:'full'});assert.equal(graph.status,'ready');
  const delta=graph.stateDeltas.find(item=>item.source.calibrationAudit?.some(audit=>audit.evidence.some(ref=>ref.source.startsWith('relationHistory:'))));assert.ok(delta);
  const {readRecallSource}=await import('../src/v3/recall-source.js');const {buildRecallCseCandidatePool,selectRecall}=await import('../src/v3/recall-selector.js');
  const source=await readRecallSource({store:h.store,now:()=>new Date(NOW)});const queryContext={text:'甲乙合作核对',latestUserText:'甲乙合作核对',messageCount:1};
  const pool=buildRecallCseCandidatePool({source,queryContext});const candidate=pool.candidates.find(item=>item.value.text==='合作核对时主动说明差异');assert.ok(candidate);
  const selected=selectRecall({source,queryContext,selectedCseCandidates:[candidate],selectedHistoryCandidates:[],contextSize:12000});assert.match(selected.injectionText,/合作核对时主动说明差异/u);
  assert.equal(delta.floorId,graph.floors[1].id);assert.ok(delta.source.calibrationAudit[0].evidence[0].source.includes(graph.floors[0].id));
  const {createMemoryTransfer,parseMemoryPackage}=await import('../src/memory-transfer.js');
  const transfer=createMemoryTransfer({client:{...h.backend.client,list:async collection=>[...h.backend.records].filter(([key])=>key.startsWith(`${collection}/`)).map(([key,value])=>({recordId:key.slice(collection.length+1),data:value.data,revision:value.revision}))},
    session:{identity:()=>({chatId:CHAT,hostChatId:h.context.chatId,characterLocator:'character.png',personaLocator:'persona.png'}),suspend(){},resume(){}},hostAdapter:h.hostAdapter,fetchImpl:async()=>assert.fail('export must not issue HTTP')});
  const imported=await parseMemoryPackage((await transfer.exportCurrent()).text);
  assert.deepEqual(imported.graph.stateDeltas.find(item=>item.id===delta.id).source.calibrationAudit,delta.source.calibrationAudit,'正常导出及导入解析保新历史来源键/引文');

});

test('关系历史：多个人对共享三实际来源楼/6000字符，不读未来或无关人物',async()=>{
  const {selectRelationHistory}=await import('../src/v3/cse-runtime.js'); const f=relationHistoryFixture();
  const floors=Array.from({length:8},(_,index)=>({id:`history-${index}`,assistantSeq:index+1}));
  const floorMemories=floors.map((floor,index)=>({...f.old,id:`memory-${index}`,floorId:floor.id,actions:[{...f.old.actions[0],action:'核对'.repeat(60),evidenceRefs:[{floorId:floor.id,quotedText:`第${index}次独立合作`,evidenceMode:'explicit'}]}]}));
  const selected=selectRelationHistory({floors,floorMemories,targetIndex:7,floorMemory:f.current,entities,trackedSubjectEntityIds:[A,B]});
  assert.ok(selected.length>0);assert.ok(new Set(selected.flatMap(item=>item.sourceFloorIds)).size<=3);assert.ok(JSON.stringify(selected).length<=6000);assert.ok(selected.every(item=>item.assistantSeq<8));
  assert.ok(selected.every(item=>item.pairEntityIds.every(pair=>pair.includes(A)&&pair.includes(B))));
});


test('关系历史：玩家人对选取跨场景有向互动，旧情境、隐私和反向均不能作证', async () => {
  const historic = (id, assistantSeq, location, actor, toward, action, evidenceRefs = []) => ({
    floor: { ...floor(id, action), assistantSeq },
    memory: { ...memory(`m-${id}`), floorId: id, recordStatus: 'active', locations: [{ name: location, change: 'present' }],
      actions: [{ actorEntityId: actor, targetEntityIds: [toward], action, completion: 'completed', evidenceRefs }] },
  });
  const old = historic(FLOOR1, 1, '展厅', A, USER, '替林岚查找老电影的播放日期。');
  const privateRecord = historic('private', 2, '展厅', A, USER, '林岚不该知道的电影想法。', [{ floorId: 'private', evidenceMode: 'privateCognition', quotedText: '私密' }]);
  const ordinary = historic('other', 3, '码头', A, B, '帮乙核对出航时间。');
  const recent = historic('recent', 6, '家', A, USER, '替林岚打开窗户。');
  const currentFloor = { ...floor(FLOOR2, '甲再次主动同林岚约定去看老电影。'), assistantSeq: 7 };
  const currentMemory = { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active',
    commitments: [{ speakerEntityId: USER, targetEntityIds: [A], content: '约好一起去看老电影' }],
    actions: [{ actorEntityId: A, targetEntityIds: [B], action: '核对出航时间' }] };
  const prior = { id: '92878787-2222-4222-8222-787878787878', subjects: [{ subjectEntityId: A, core: [], adaptive: [],
    situational: [{ text: '当前觉得更愿意把老电影当成彼此的共同兴趣（只用于找证据）', towardEntityId: USER, sourceFloorId: recent.floor.id, origin: 'floor' }] }] };
  const priorRecords = [old, privateRecord, ordinary, recent];
  const relationHistory = selectRelationHistory({ floors: [...priorRecords.map(row => row.floor), currentFloor], floorMemories: priorRecords.map(row => row.memory),
    targetIndex: priorRecords.length, floorMemory: currentMemory, entities, trackedSubjectEntityIds: [A, B, USER], userEntityId: USER, previousState: prior });
  assert.ok(relationHistory.some(row => row.floorId === ordinary.floor.id));
  const historical = relationHistory.find(row => row.floorId === FLOOR1);
  assert.deepEqual(historical.directedPairs, [[A, USER]]);
  assert.ok(!JSON.stringify(relationHistory).includes('只用于找证据'));
  assert.ok(!relationHistory.some(row => row.floorId === privateRecord.floor.id));
  assert.ok(JSON.stringify(relationHistory).length <= 6000);
  const envelope = createCseEnvelope({ floor: currentFloor, floorMemory: currentMemory, baseline, currentState: null,
    trackedSubjects: entities, entities, relationHistory });
  const evidence = [{ source: historical.source, quote: historical.record.action }, { source: 'canonicalContent', quote: currentFloor.content.canonicalContent }];
  const addition = toward => ({ text: '会主动与对方商量老电影安排', toward, evidence });
  const result = await compileCseResponse({ envelope, previousCurrentState: null, now: NOW, deltaId: '78787878-2222-4222-8222-787878787878',
    response: { subjects: [{ subject: '甲', additions: { adaptive: [addition('林岚')] }, situational: [] },
      { subject: '林岚', additions: { adaptive: [addition('甲')] }, situational: [] }, { subject: '乙', situational: [] }] } });
  assert.equal(result.delta.subjectSnapshots.find(row => row.subjectEntityId === A).adaptive[0].towardEntityId, USER);
  assert.deepEqual(result.delta.subjectSnapshots.find(row => row.subjectEntityId === USER).adaptive, []);
  assert.equal(result.delta.source.calibrationAudit.length, 1);
  const canonicalRef = { source: 'canonicalContent', quote: currentFloor.content.canonicalContent };
  const currentOnly = { ...addition('林岚'), evidence: [canonicalRef, { ...canonicalRef, quote: '再次主动' }] };
  const supported = { subject: '甲', adaptive: { additions: [addition('林岚')], note: '补充说明' }, situational: [] };
  const compile = response => compileCseResponse({ envelope, previousCurrentState: null, now: NOW, deltaId: result.delta.id, response });
  const reverse = await compile({ result: { subjects: [
    supported, { subject: '林岚', adaptive: { additions: [addition('甲')] }, situational: [] }, { subject: '乙', situational: [] },
  ] } });
  assert.deepEqual(reverse.delta.subjectSnapshots, result.delta.subjectSnapshots);
  assert.deepEqual(validateStateDeltaRecord(reverse.delta).source.calibrationAudit, result.delta.source.calibrationAudit);
  assert.deepEqual(historical.quotes, []);
  const attributed = historical.record.actor + historical.record.action;
  const byRecord = quote => compile({ subjects:['甲','林岚'].map((subject,i) => ({
    subject, situational:[], additions:{ adaptive:[{ ...addition(i ? '甲':'林岚'), evidence:[{source:historical.source,quote},canonicalRef] }] },
  })) });
  const quoted = await byRecord(attributed);
  assert.equal(quoted.delta.source.calibrationAudit.length,1);
  assert.equal(quoted.delta.source.calibrationAudit[0].evidence[0].quote,attributed);
  assert.deepEqual(quoted.delta.subjectSnapshots.find(row=>row.subjectEntityId===USER).adaptive,[]);
  const invented = await byRecord(attributed+'另有约定');
  assert.deepEqual(invented.delta.subjectSnapshots.find(row=>row.subjectEntityId===A).adaptive,[]);
  const currentPacket = { subjects: [{ ...supported, adaptive: { additions: [currentOnly] } }] };
  const current = await compile(currentPacket);
  const noHistory = await compileCseResponse({ envelope:createCseEnvelope({ floor:currentFloor, floorMemory:currentMemory,
    baseline, currentState:null, trackedSubjects:entities, entities }), previousCurrentState:null, now:NOW, deltaId:result.delta.id, response:currentPacket });
  assert.equal(current.delta.subjectSnapshots.find(row => row.subjectEntityId === A).adaptive[0].towardEntityId, USER);
  assert.deepEqual(current.delta.subjectSnapshots,noHistory.delta.subjectSnapshots);
  assert.deepEqual(current.delta.source.calibrationAudit,noHistory.delta.source.calibrationAudit);
  const unsupported = await compile({subjects:[{...supported,adaptive:{additions:[{...currentOnly,evidence:[{...canonicalRef,quote:'正文中不存在的依据'}]}]}}]});
  assert.deepEqual(unsupported.delta.subjectSnapshots.find(row => row.subjectEntityId === A).adaptive, []);
  const correction = '作者纠正：甲一贯会主动跟林岚讨论老电影。';
  const correctionEnvelope = createCseEnvelope({ floor: currentFloor, floorMemory: currentMemory, baseline, currentState: null,
    trackedSubjects: entities, entities, relationHistory, currentUserInput: { messageIndex: 10, content: correction } });
  const corrected = await compileCseResponse({ envelope: correctionEnvelope, previousCurrentState: null, now: NOW, deltaId: result.delta.id,
    response: { subjects: [{ ...supported, adaptive: { additions: [{ ...currentOnly, evidence: [{ source: 'currentUserInput', quote: correction }] }] } }] } });
  assert.equal(corrected.delta.subjectSnapshots.find(row => row.subjectEntityId === A).adaptive.length, 1);
  assert.deepEqual(corrected.delta.source.calibrationAudit[0].evidence, [{ source: 'currentUserInput', quote: correction }]);
  const conflict = await compile({ subjects: [{ ...supported, additions: { adaptive: [] } }] });
  assert.deepEqual(conflict.delta.subjectSnapshots.find(row => row.subjectEntityId === A).adaptive, []);
  assert.ok(conflict.isolated.some(item => item.code === 'V3_CSE_CATEGORY_PROTOCOL_MIXED'));
  const previousCurrentState = { id: result.delta.id, subjects: result.delta.subjectSnapshots };
  const secondEnvelope = createCseEnvelope({ floor: currentFloor, floorMemory: currentMemory, baseline, currentState: previousCurrentState, trackedSubjects: entities, entities, relationHistory });
  const review = [{ previousText: addition('林岚').text, toward: '林岚', action: 'refine', text: '共同约定去看老电影', evidence }];
  const compileReview = response => compileCseResponse({ envelope: secondEnvelope, previousCurrentState, now: NOW, deltaId: '79787878-2222-4222-8222-787878787878', response: { subjects: [{ subject: '甲', situational: [], ...response }] } });
  const canonicalReview = await compileReview({ review: { adaptive: review } });
  const reverseReview = await compileReview({ adaptive: { review } });
  assert.deepEqual(reverseReview.delta.source.calibrationAudit, canonicalReview.delta.source.calibrationAudit);
  assert.ok(reverseReview.delta.source.calibrationAudit?.some(row => row.action === 'refine'));

});

test('关系历史：identity legacy正式依据及规范化别名不能遮住禁用来源',async()=>{
  const f=relationHistoryFixture();
  const envelope=createCseEnvelope({floor:f.floors[1],floorMemory:f.current,baseline,currentState:null,trackedSubjects:[entities[1]],entities,identityBriefTargets:[{entityId:B,name:'乙',labels:['乙']}]});
  const currentRef={source:'canonicalContent',quote:f.floors[1].content.canonicalContent};
  for(const extra of [{依据:[{source:'relationHistory:bad',quote:'旧事'}]},{' Evidence ':[{source:'relationHistory:bad',quote:'旧事'}]}]) {
    const result=await compileCseResponse({envelope,previousCurrentState:null,now:NOW,deltaId:'89898989-2222-4222-8222-787878787878',response:{subjects:[{subject:'甲',situational:[]}],identityBriefUpdates:[{targetKey:'npc-1',identityBrief:'乙是长期搭档',evidence:[currentRef],...extra}]}});
    assert.deepEqual(result.identityBriefUpdates,[]);assert.ok(result.isolated.some(item=>item.field==='identityBriefUpdates'));
  }
});


test('CSE业务格式重做沿连接零次及四次重试，共享真实HTTP预算', async () => {
  const envelope = createCseEnvelope({ floor: floor(FLOOR1, '甲今天状态平稳。'), floorMemory: memory(MEMORY1), baseline, currentState: null, trackedSubjects: [entities[1]], entities });
  for (const retryCount of [0, 1, 4]) {
    let calls = 0;
    const route = { kind: 'independent', config: { url: 'https://fixture.invalid', key: 'fixture', model: 'fixture', qqjRetryCount: retryCount } };
    const router = createTaskRouter({ resolver: { resolve: () => route }, compactClient: createCompactApiClient({ retryWait: async () => {}, fetchImpl: async () => { calls++; return compactResponse(calls <= retryCount ? '{}' : JSON.stringify(reviewedCsePacket(envelope))); } }) });
    const result = await runCseRequest({ generateAnalysisTask: router.generateAnalysisTask, envelope, previousCurrentState: null, now: NOW, deltaId: '26252525-2525-4252-8252-252525252525' });
    assert.equal(calls, retryCount + 1); assert.equal(result.transportAttempts, calls); assert.equal(result.delta.noMaterialChange, true);
  }
});

test('USER Adaptive历史带对应保存USER，并同步可引用证据且合计受原预算约束', async () => {
  const savedUser = '我把备用钥匙交给裴晚生，他当场接收。';
  const historical = { ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active', sourceFloorIds: [FLOOR1],
    sourceCanonicalContent: '两人走向门厅。', sourceUserInputSnapshot: { messages: [{ content: savedUser, messageIndex: 0, swipeId: null, selectedSwipeIndex: null }] },
    actions: [{ actorEntityId: USER }] };
  const history = selectUserAdaptiveHistory({ floors: [floor(FLOOR1), floor(FLOOR2)], floorMemories: [historical], targetIndex: 1, userEntityId: USER });
  assert.equal(history[0].precedingUserInput.messages[0].content, savedUser);
  const entities = [{ id: USER, displayName: '林岚', entityType: 'person', specialRole: 'user' }];
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '林岚仍会把物品当面交接。'), floorMemory: memory(MEMORY2), baseline,
    currentState: null, trackedSubjects: entities, entities, userAdaptiveHistory: history });
  assert.equal(envelope.request.payload.userAdaptiveHistory[0].precedingUserInput.messages[0].content, savedUser);
  const source = envelope.scope.evidenceSources.find(item => item.source === `userAdaptiveHistory:${FLOOR1}`);
  assert.ok(source.contents.includes(savedUser));
  const result = await compileCseResponse({ response: { subjects: [{ subject: '林岚', additions: { adaptive: [{ text: '习惯当面确认交接', evidence: [
    { source: `userAdaptiveHistory:${FLOOR1}`, quote: savedUser }, { source: 'canonicalContent', quote: '林岚仍会把物品当面交接。' },
  ] }] } }] }, envelope, previousCurrentState: null, now: NOW, deltaId: 'abababab-1111-4111-8111-abababababab' });
  assert.equal(result.delta.subjectSnapshots[0].adaptive[0].text, '习惯当面确认交接');

  const long = { ...historical, sourceUserInputSnapshot: { messages: [{ content: '长输入'.repeat(2500) }] } };
  assert.deepEqual(selectUserAdaptiveHistory({ floors: [floor(FLOOR1)], floorMemories: [long], targetIndex: 1, userEntityId: USER }), [], '不可只计AI长度再无限追加USER');
});


test('资料依赖解耦：CSE提交重读固定目标目录承接自动别名与人工改名', async () => {
  for (const change of ['自动别名', '人工改名']) {
    const text = '阿青留在大厅。';
    const h = runtimeHarness({ chat: [assistant(text), user('确认')],
      cse: options => ({ jsonData: reviewedCsePacket(options) }), extractor: () => ({ jsonData: { summary: text, people: [{ name: '阿青', presence: 'present' }] } }) });
    await h.runtime.start();
    await h.runtime.extractNext();
    const floorId = h.runtime.getState().floors[0].floorId;
    const graph = await h.store.readReachable({ mode: 'runtime' });
    const npc = graph.entities.find(entity => entity.displayName === '阿青');
    const identity = { chatId: CHAT, hostChatId: 'host-chat', characterLocator: 'character.png', personaLocator: 'persona.png' };
    let projection = {};
    const providerTargets = [];
    let markStarted, release;
    const started = new Promise(resolve => { markStarted = resolve; });
    const cse = createCseRuntime({ store: h.store, hostAdapter: h.hostAdapter, captureBusinessIdentity: () => identity,
      identityProjectionProvider: async target => { providerTargets.push(target); return projection; },
      generateAnalysisTask: () => new Promise(resolve => {
        release = () => resolve({ jsonData: { subjects: [{ subject: '阿青', situational: [{ text: '留在大厅', visibility: 'observable', reason: '本楼明确停留' }] }] } });
        markStarted();
      }), now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await cse.load(graph);
    const running = cse.analyzeFloor(floorId, { replaceExisting: true });
    await started;
    projection = change === '自动别名'
      ? { reviewedAliasesByEntityId: { [npc.id]: ['阿青', '青哥'] } }
      : { currentNamesByEntityId: { [npc.id]: '青禾' } };
    release();
    await running;
    assert.equal(providerTargets.length, 2, '提交时必须重读原捕获目标的最新身份投影');
    assert.ok(providerTargets.every(target => target === identity), '在途任务的provider读取沿固定目标');
    const after = await h.store.readReachable({ mode: 'runtime' });
    assert.equal(cse.getState().lastCseError, null);
    assert.equal(after.stateDeltas.length, 1, '稳定身份的自动别名增补和人工改名都不阻断CSE');
  }
});


test('资料依赖解耦：新人物同名与新增别名占用仍拒绝旧身份绑定', () => {
  const person = { id: A, entityType: 'person', displayName: '阿青', aliases: [{ name: '旧称' }], specialRole: 'none' };
  const beforeDirectory = buildEntityIdentityDirectory({ entities: [person] });
  const compatible = (entities, bindings = []) => compatibleIdentityDirectories({ beforeDirectory,
    afterDirectory: buildEntityIdentityDirectory({ entities }), beforeProjection: {}, afterProjection: {}, entityIds: [A], bindings });
  assert.equal(compatible([{ ...person, aliases: [...person.aliases, { name: '青哥' }] }]), true, '无冲突自动别名增补可兼容');
  assert.equal(compatible([person, { ...person, id: B, aliases: [] }]), false, '新人物占用原名称时旧结果不能擅自选人');
  assert.equal(compatible([person, { ...person, id: B, displayName: '青哥', aliases: [] }],
    [{ entityId: A, entityType: 'person', labels: ['青哥'] }]), false, '迟到结果新增别名已归别人时必须拒绝');
  assert.equal(compatible([{ ...person, aliases: [] }]), false, '原有别名被移除仍是实际绑定变化');
});

test('CSE冻结助手来源沿统一正文选择，异常swipes刷新后可继续', async t => {
  for (const shape of ['emptySwipes', 'outOfRange', 'blankSelected', 'noSwipes', 'selectedValid']) await t.test(shape, async () => {
    const message = assistant('本楼可见正文。');
    if (shape === 'emptySwipes') message.swipes = [];
    if (shape === 'outOfRange') { message.swipes = ['旧回复']; message.swipe_id = 9; }
    if (shape === 'blankSelected') message.swipes = [''];
    if (shape === 'noSwipes') delete message.swipes;
    if (shape === 'selectedValid') { message.swipes = ['明确选择的有效回复']; message.swipe_id = 0; }
    const requests = [];
    const h = runtimeHarness({ chat: [user('开始'), message, assistant('后楼确认稳定。')], cse: options => {
      requests.push(JSON.parse(options.taskMessages[0].content)); return { jsonData: reviewedCsePacket(options) };
    } });
    await h.foundationRuntime.reconcile('cse-source-probe'); await h.runtime.start();
    const floorId = h.runtime.getState().floors[0].floorId;
    await h.runtime.extractFloor(floorId, { analyzeState: false });
    const before = await h.store.readReachable({ mode: 'runtime' });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await h.runtime.refreshStatus({ allowCached: false }); await h.runtime.retryStateAnalysis(floorId);
      assert.equal(h.runtime.getState().lastCseError, null, shape);
      const graph = await h.store.readReachable({ mode: 'runtime' });
      assert.equal(graph.floorMemories[0].id, before.floorMemories[0].id);
      assert.equal(graph.stateDeltas.length, 1); assert.equal(requests.length, attempt + 1);
    }
    assert.equal(requests[0].payload.canonicalContent, shape === 'selectedValid' ? '明确选择的有效回复' : '本楼可见正文。');
  });
});


test('USER异常swipes统一冻结摘要快照与CSE关键词，明确空串不回退', async t => {
  for (const shape of ['emptySwipes', 'outOfRange', 'selectedBlank', 'selectedValid']) await t.test(shape, async () => {
    const message = user('激活词');
    if (shape === 'emptySwipes') message.swipes = [];
    if (shape === 'outOfRange') { message.swipes = ['旧候选']; message.swipe_id = 9; }
    if (shape === 'selectedBlank') { message.swipes = ['']; message.swipe_id = 0; }
    if (shape === 'selectedValid') { message.swipes = ['明确所选激活词']; message.swipe_id = 0; }
    const h = runtimeHarness({ chat: [message, assistant('正常回应。'), assistant('确认稳定。')],
      cse: options => ({ jsonData: reviewedCsePacket(options) }) });
    h.context.characters[0].data.extensions = {};
    h.context.characters[0].data.character_book = { name: '内置书', entries: [{ id: 1, keys: ['激活词'], enabled: true, content: '关键词作者资料' }] };
    await h.runtime.start(); await h.runtime.extractNext();
    const graph = await h.store.readReachable({ mode: 'runtime' });
    const expected = shape === 'selectedBlank' ? [] : [shape === 'selectedValid' ? '明确所选激活词' : '激活词'];
    assert.deepEqual(graph.floorMemories[0].sourceUserInputSnapshot?.messages.map(row => row.content) ?? [], expected);
    const request = JSON.parse(h.calls.find(call => call.systemPrompt === CSE_SYSTEM_PROMPT).taskMessages[0].content);
    assert.deepEqual(request.payload.currentUserInput?.messages.map(row => row.content) ?? [], expected);
    assert.deepEqual(request.payload.relevantBaseline.worldInfo.map(source => source.content), expected.length ? ['关键词作者资料'] : []);
    assert.equal(h.runtime.getState().lastCseError, null);
    assert.equal(graph.stateDeltas.length, 1);
  });
});


const cseEditItems = items => items.map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null, origin: item.origin }));
const cseManualDraft = (state, subject, edits) => ({ expectedChatId: state.chatId,
  anchorFloorId: state.replayedCurrentState.headFloorId, expectedCurrentStateId: state.currentStateId,
  expectedCurrentStateFingerprint: state.currentStateFingerprint,
  original: Object.fromEntries(['core', 'adaptive', 'situational'].map(field => [field, cseEditItems(subject[field])])), ...edits });

test('CSE人工合并：无关摘要和其他人物更新不阻保存，原时点仅改显式条目', async () => {
  const h = runtimeHarness({ cse: options => ({ jsonData: { subjects: [
    { subject: '林岚', situational: [{ text: '原用户状态', visibility: 'private', reason: '原依据' }] },
    { subject: '裴晚生', situational: [{ text: '原角色状态', visibility: 'observable', reason: '原依据' }] },
  ] } }) });
  await h.runtime.start(); await h.runtime.extractNext();
  const before = h.runtime.getState(), subject = before.cseSubjects.find(item => item.situational.some(value => value.text === '原用户状态'));
  const other = before.cseSubjects.find(item => item.subjectEntityId !== subject.subjectEntityId);
  const payload = cseManualDraft(before, subject, { situational: [{ ...cseEditItems(subject.situational)[0], text: '人工用户状态' }] });
  await h.runtime.editSummary(before.floors[0].floorId, '无关摘要更新');
  await h.runtime.correctSubjectState(other.subjectEntityId, cseManualDraft(before, other, { situational: [] }));
  await h.runtime.correctSubjectState(subject.subjectEntityId, payload);
  const state = h.runtime.getState();
  assert.deepEqual(state.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId).situational.map(item => item.text), ['人工用户状态']);
  assert.deepEqual(state.cseSubjects.find(item => item.subjectEntityId === other.subjectEntityId).situational, []);
});

test('CSE人工合并：同条目人工竞争和删除不复活旧稿，无改动不写root', async () => {
  const h = runtimeHarness(); await h.runtime.start(); await h.runtime.extractNext();
  const before = h.runtime.getState(), subject = before.cseSubjects.find(item => item.situational.length);
  const original = cseEditItems(subject.situational);
  const payload = cseManualDraft(before, subject, { situational: original.map(item => ({ ...item, text: '旧草稿修改' })) });
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(before, subject, { situational: [] }));
  await assert.rejects(h.runtime.correctSubjectState(subject.subjectEntityId, payload), error => error.code === 'V3_CSE_MANUAL_STALE');
  const current = h.runtime.getState(), currentSubject = current.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId);
  const puts = h.backend.getRootPuts();
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(current, currentSubject, {}));
  assert.equal(h.backend.getRootPuts(), puts);
});

test('CSE人工重放：来源变化只留明确操作和清空，隔离同人未改分类与他人自动快照', async () => {
  const { projectRecallSource } = await import('../src/v3/recall-source.js');
  const h = runtimeHarness({ cse: options => ({ jsonData: { subjects: [
    { subject: '林岚', situational: [{ text: '用户自动状态', visibility: 'private', reason: '依据' }] },
    { subject: '裴晚生', core: [{ text: '自动核心', visibility: 'authorial', reason: '依据' }], situational: [{ text: '角色自动状态', visibility: 'observable', reason: '依据' }] },
  ] } }) });
  await h.runtime.start(); await h.runtime.extractNext();
  const before = h.runtime.getState(), subject = before.cseSubjects.find(item => item.core.length);
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(before, subject, {
    situational: [{ ...cseEditItems(subject.situational)[0], text: '人工角色状态' }], core: [],
  }));
  const graph = await h.store.readReachable({ mode: 'runtime' });
  h.context.chat[1].mes = '来源正文后来变化'; h.context.chat[1].swipes = [h.context.chat[1].mes];
  const recalled = await projectRecallSource(graph, () => new Date(NOW), null, h.hostAdapter.snapshot());
  assert.deepEqual(recalled.currentState.flatMap(item => item.situational.map(value => value.text)), ['人工角色状态']);
  assert.deepEqual(recalled.currentState.flatMap(item => item.core), []);
  assert.equal(recalled.cseChanges.some(change => JSON.stringify(change).includes('用户自动状态')), false);
});


test('CSE人工合并：人工更新竞争拒旧修改和删除，不同类别纯重基仍可编辑', async () => {
  const h = runtimeHarness(); await h.runtime.start(); await h.runtime.extractNext();
  let state = h.runtime.getState(), subject = state.cseSubjects.find(item => item.situational.length);
  const staleUpdate = cseManualDraft(state, subject, { situational: cseEditItems(subject.situational).map(item => ({ ...item, text: '旧修改' })) });
  const staleDelete = cseManualDraft(state, subject, { situational: [] });
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(state, subject, { situational: cseEditItems(subject.situational).map(item => ({ ...item, text: '已保存人工状态' })) }));
  await assert.rejects(h.runtime.correctSubjectState(subject.subjectEntityId, staleUpdate), error => error.code === 'V3_CSE_MANUAL_STALE');
  await assert.rejects(h.runtime.correctSubjectState(subject.subjectEntityId, staleDelete), error => error.code === 'V3_CSE_MANUAL_STALE');
  state = h.runtime.getState(); subject = state.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId);
  const olderDraft = cseManualDraft(state, subject, { situational: cseEditItems(subject.situational).map(item => ({ ...item, text: '同人独立修改' })) });
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(state, subject, { adaptive: [{ text: '独立长期倾向', visibility: 'private', towardEntityId: null }] }));
  await h.runtime.correctSubjectState(subject.subjectEntityId, olderDraft);
  subject = h.runtime.getState().cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId);
  assert.deepEqual(subject.situational.map(item => item.text), ['同人独立修改']);
  assert.deepEqual(subject.adaptive.map(item => item.text), ['独立长期倾向']);
});

test('CSE人工合并：模型新增同类B时只改A，原人工内容经同楼重新分析保留', async () => {
  let content = ['状态A'];
  const h = runtimeHarness({ cse: options => ({ jsonData: { subjects: [{ subject: '裴晚生', situational: content.map(text => ({ text, visibility: 'observable', reason: '依据' })) }] } }) });
  await h.runtime.start(); await h.runtime.extractNext();
  const state = h.runtime.getState(), subject = state.cseSubjects.find(item => item.situational.some(value => value.text === '状态A'));
  const draft = cseManualDraft(state, subject, { situational: [{ ...cseEditItems(subject.situational)[0], text: '人工A' }] });
  content = ['状态A', '独立新增B']; await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  await h.runtime.correctSubjectState(subject.subjectEntityId, draft);
  const values = () => h.runtime.getState().cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId).situational.map(item => item.text).sort();
  assert.deepEqual(values(), ['人工A', '独立新增B'].sort());
  await h.runtime.retryStateAnalysis(state.floors[0].floorId);
  assert.equal(h.runtime.getState().lastCseError, null);
  assert.deepEqual(values(), ['人工A', '独立新增B'].sort());
});

test('CSE人工重放：连续清空和修改跨冷读保留，旧无fixedChanges仅保明确人工', async () => {
  const { projectRecallSource } = await import('../src/v3/recall-source.js');
  const { projectCseDeltasForSources } = await import('../src/v3/cse-engine.js');
  const h = runtimeHarness(); await h.runtime.start(); await h.runtime.extractNext();
  let state = h.runtime.getState(), subject = state.cseSubjects.find(item => item.situational.length);
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(state, subject, { situational: [] }));
  state = h.runtime.getState(); subject = state.cseSubjects.find(item => item.subjectEntityId === subject.subjectEntityId);
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(state, subject, { adaptive: [{ text: '人工倾向', visibility: 'private' }] }));
  const graph = await h.store.readReachable({ mode: 'runtime' });
  h.context.chat[1].mes = '正文变化'; h.context.chat[1].swipes = [h.context.chat[1].mes];
  const source = await projectRecallSource(graph, () => new Date(NOW), null, h.hostAdapter.snapshot());
  const target = source.currentState.find(item => item.subjectEntityId === subject.subjectEntityId);
  assert.deepEqual(target.situational, []); assert.deepEqual(target.adaptive.map(item => item.text), ['人工倾向']);
  assert.ok(source.cseChanges.some(item => item.layer === 'situational' && item.action === 'remove'));
  const legacy = structuredClone(graph.stateDeltas[0]); delete legacy.fixedChanges;
  const projected = projectCseDeltasForSources({ floors: graph.floors, stateDeltas: [legacy], confirmedFloorIds: new Set() });
  assert.deepEqual(projected[0].subjectSnapshots.find(item => item.subjectEntityId === subject.subjectEntityId).adaptive.map(item => item.text), ['人工倾向']);
  const oldFloor = { ...graph.floors[0], id: FLOOR2 };
  const oldDelta = structuredClone(legacy); oldDelta.id = 'cccccccc-1111-4111-8111-cccccccccccc'; oldDelta.floorId = oldFloor.id;
  const oldSubject = oldDelta.subjectSnapshots.find(item => item.subjectEntityId === subject.subjectEntityId);
  oldSubject.core = [{ ...oldSubject.adaptive[0], text: '早楼自动核心', origin: 'floor' }];
  legacy.source.manualCoreSubjectEntityIds = [subject.subjectEntityId];
  const withLegacyClear = projectCseDeltasForSources({ floors: [oldFloor, ...graph.floors], stateDeltas: [oldDelta, legacy], confirmedFloorIds: new Set([oldFloor.id]) });
  assert.deepEqual(withLegacyClear.at(-1).subjectSnapshots.find(item => item.subjectEntityId === subject.subjectEntityId).core, [], '旧manualCore标记保留明确清空');
});

test('CSE人工重放：旧楼清空按原时点生效，后楼有效剧情继续演进', async () => {
  const { projectRecallSource } = await import('../src/v3/recall-source.js');
  const h = runtimeHarness({ chat: [user('开始'), assistant('旧楼'), user('继续'), assistant('新楼'), user('确认')],
    cse: options => ({ jsonData: { subjects: [{ subject: '裴晚生', situational: [{
      text: JSON.parse(options.taskMessages[0].content).payload.canonicalContent === '新楼' ? '后续新状态' : '前楼旧状态', visibility: 'observable', reason: '剧情',
    }] }] } }) });
  await h.runtime.start(); await h.runtime.extractNext();
  const state = h.runtime.getState(), subject = state.cseSubjects.find(item => item.situational.length);
  await h.runtime.correctSubjectState(subject.subjectEntityId, cseManualDraft(state, subject, { situational: [] }));
  await h.runtime.extractNext();
  const graph = await h.store.readReachable({ mode: 'runtime' });
  h.context.chat[1].mes = '旧楼正文变化'; h.context.chat[1].swipes = [h.context.chat[1].mes];
  const recalled = await projectRecallSource(graph, () => new Date(NOW), null, h.hostAdapter.snapshot());
  assert.deepEqual(recalled.currentState.find(item => item.subjectEntityId === subject.subjectEntityId).situational.map(item => item.text), ['后续新状态']);
});

test('CSE时效连续情境保ID原来源，理由变化不重锚，清空重现和对象可见性变化另记', async () => {
  const firstFloor = floor(FLOOR1, '经历后仍对甲保持信任。');
  const secondFloor = floor(FLOOR2, '之后的剧情。');
  const makeEnvelope = (target, previous) => createCseEnvelope({ floor: target, floorMemory: memory(target.id === FLOOR1 ? MEMORY1 : MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[1]], entities });
  const response = item => ({ subjects: [{ subject: '甲', situational: { self: item ? [item] : [], relations: [] } }] });
  const old = await compileCseResponse({ response: response({ text: '对未来多了一分信任', visibility: 'private', reason: '经历中的理解' }), envelope: makeEnvelope(firstFloor, null), previousCurrentState: null, now: NOW, deltaId: '01010101-1313-4131-8131-131313131313' });
  const previous = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [firstFloor], stateDeltas: [old.delta], now: NOW });
  const original = previous.subjects[0].situational[0];
  const next = await compileCseResponse({ response: response({ text: original.text, visibility: original.visibility, reason: '另一种说明' }), envelope: makeEnvelope(secondFloor, previous), previousCurrentState: previous, now: NOW, deltaId: '02020202-1313-4131-8131-131313131313' });
  assert.deepEqual(next.delta.subjectSnapshots[0].situational[0], original);
  assert.equal(next.delta.noMaterialChange, true);
  assert.deepEqual(next.delta.fixedChanges, []);
  const changed = await compileCseResponse({ response: { subjects: [{ subject: '甲', situational: { self: [], relations: [{ text: original.text, toward: '乙', visibility: 'shared' }] } }] }, envelope: makeEnvelope(secondFloor, previous), previousCurrentState: previous, now: NOW, deltaId: '03030303-1313-4131-8131-131313131313' });
  assert.notEqual(changed.delta.subjectSnapshots[0].situational[0].id, original.id);
  assert.equal(changed.delta.subjectSnapshots[0].situational[0].sourceFloorId, FLOOR2);
  const empty = await compileCseResponse({ response: response(null), envelope: makeEnvelope(secondFloor, previous), previousCurrentState: previous, now: NOW, deltaId: '04040404-1313-4131-8131-131313131313' });
  const cleared = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [firstFloor, secondFloor], stateDeltas: [old.delta, empty.delta], now: NOW });
  const recur = await compileCseResponse({ response: response({ text: original.text, visibility: original.visibility }), envelope: makeEnvelope(secondFloor, cleared), previousCurrentState: cleared, now: NOW, deltaId: '05050505-1313-4131-8131-131313131313' });
  assert.notEqual(recur.delta.subjectSnapshots[0].situational[0].id, original.id);
});

test('正常复核按人物引用未变情境，旧格式漏填对象不刷新来源，明确变动仍生效', async () => {
  const floors = [floor(FLOOR1, '甲乙谈话。'), floor(FLOOR2, '甲乙继续谈话。')];
  const compile = (previous, situational) => {
    const envelope = createCseEnvelope({ floor: floors[Number(Boolean(previous))], floorMemory: memory(previous ? MEMORY2 : MEMORY1),
      baseline, currentState: previous, trackedSubjects: [entities[1]], entities });
    return compileCseResponse({ response: { subjects: [{ subject: '甲', situational }] }, envelope, previousCurrentState: previous,
      now: NOW, deltaId: previous ? '02020202-1313-4131-8131-131313131313' : '01010101-1313-4131-8131-131313131313' });
  };
  const replay = stateDeltas => replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors,
    stateDeltas: JSON.parse(JSON.stringify(stateDeltas)), now: NOW });
  const concern = { text: '仍不放心', visibility: 'private' };
  const relation = { ...concern, toward: '乙', reason: '旧依据', quantification: { expression: 12 } };
  const first = await compile(null, { self: [], relations: [relation, { ...relation, text: '对本楼的安排有些期待' }] });
  const previous = await replay([first.delta]);
  const old = previous.subjects[0].situational;
  for (const situational of [
    { self: [{ ...concern, reason: '复述' }], relations: [{ ...relation, text: old[1].text }] },
    { self: [], relations: [{ reviewKey: 'S2' }, { reviewKey: 'S1' }] },
    { self: [], relations: [concern, ' s 2 '] },
    { self: [], relations: [{ reviewKey: 'S1' }, { reviewKey: 'S1' }, { reviewKey: 'S2' }, relation] },
    [concern, { ...relation, text: old[1].text }],
  ]) {
    const { delta } = await compile(previous, situational);
    assert.equal(delta.noMaterialChange, true);
    assert.deepEqual(delta.fixedChanges, []);
    assert.deepEqual(deriveCseTimeline([first.delta, delta])[1].changes, []);
    assert.deepEqual((await replay([first.delta, delta])).subjects[0].situational, old);
  }
  const mixed = await compile(previous, { self: [{ text: '愿意尝试', visibility: 'expressed' }], relations: [
    { reviewKey: 'S1' }, { reviewKey: 'S1' }, { reviewKey: 'S404' },
  ] });
  assert.deepEqual(mixed.delta.subjectSnapshots[0].situational.slice(1), old);
  assert.equal(mixed.delta.fixedChanges[0].items.length, 1);
  const revised = await compile(previous, [{ ...concern, quantification: { expression: 38 } }]);
  assert.deepEqual(revised.delta.subjectSnapshots[0].situational, [{ ...old[0], quantification: { expression: 38 } }]);
  const changedText = { reviewKey: ' s1 ', text: '疑虑已经消除', visibility: 'private' };
  for (const update of [changedText, { ...changedText, toward: '乙' }]) {
    const partial = await compile(previous, { self: [], relations: [update, { reviewKey: 'S404' }] });
    const rows = partial.delta.subjectSnapshots[0].situational;
    assert.deepEqual(rows.map(item => item.text), [changedText.text, old[1].text]);
    assert.equal(rows[0].towardEntityId, B);
    assert.equal(rows[0].sourceFloorId, FLOOR2);
    assert.deepEqual(rows[1], old[1]);
  }
  const changed = await compile(previous, { self: [{ ...concern, toward: null }], relations: [
    { reviewKey: 'S2', quantification: { expression: 36 } }, { ...concern, toward: '林岚', visibility: 'expressed' },
  ] });
  const [self, kept, redirected] = changed.delta.subjectSnapshots[0].situational;
  assert.equal(self.towardEntityId, null);
  assert.equal(self.sourceFloorId, FLOOR2);
  assert.deepEqual(kept, { ...old[1], quantification: { expression: 36 } });
  assert.equal(redirected.towardEntityId, USER);
  const ambiguous = await compile(null, { self: [], relations: [relation, { ...relation, toward: '林岚' }] });
  const result = await compile(await replay([ambiguous.delta]), { self: [concern], relations: [] });
  assert.equal(result.delta.subjectSnapshots[0].situational[0].towardEntityId, null);
  const manual = { ...old[0], origin: 'manual' };
  const edited = { subjects: [{ ...previous.subjects[0], situational: [manual] }] };
  const protectedResult = await compile(edited, { self: [], relations: [{ reviewKey: 'S1', quantification: { expression: 90 } }] });
  assert.deepEqual(protectedResult.delta.subjectSnapshots[0].situational, [manual]);
});

test('CSE时效离场旧自动情境在原请求复核，保人工及其它分类并隔离新造项', async () => {
  const original = { id: '01010101-1414-4141-8141-141414141414', text: '旧自动情境', visibility: 'observable', reason: '旧观察', quantification: { expression: 30 }, origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: '02020202-1414-4141-8141-141414141414' };
  const manual = { ...original, id: '03030303-1414-4141-8141-141414141414', text: '人工确认的关系边界', origin: 'manual' };
  const previous = { subjects: [{ subjectEntityId: A, core: [], adaptive: [original], situational: [original, manual] }] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '只有乙在场。'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[2]], entities, reviewUserAdaptive: false });
  assert.equal(envelope.request.payload.trackedSubjects.find(subject => subject.name === '甲')?.reviewOnly, true);
  assert.equal(envelope.request.payload.authorialOtherStateContext.some(subject => subject.subject === '甲'), false);
  const reviewState = envelope.request.payload.previousState.find(subject => subject.subject === '甲').ownState;
  assert.equal(Object.hasOwn(reviewState, 'core'), false);
  assert.equal(Object.hasOwn(reviewState, 'adaptive'), false);
  assert.equal(reviewState.situational.some(item => item.origin === 'manual'), false);
  assert.equal(envelope.request.payload.userAdaptiveReview, undefined);
  const compiled = await compileCseResponse({ response: { subjects: [{ subject: '乙', situational: { self: [], relations: [] } }, { subject: '甲', adaptive: [], situational: { self: [{ text: '离场后凭空新增的情绪', visibility: 'private' }], relations: [] } }] }, envelope, previousCurrentState: previous, now: NOW, deltaId: '04040404-1414-4141-8141-141414141414' });
  const subject = compiled.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A);
  assert.deepEqual(subject.adaptive, [original]);
  assert.deepEqual(subject.situational, [original, manual]);
  assert.equal(reviewState.situational[0].reviewKey, 'S1');
  assert.equal(Object.hasOwn(reviewState.situational[0], 'quantification'), false);
  const review = async fields => {
    const result = await compileCseResponse({ response: { subjects: [{ subject: '乙', situational: { self: [], relations: [] } },
      { subject:'甲', ...fields }] }, envelope, previousCurrentState:previous, now:NOW, deltaId:'04040404-1414-4141-8141-141414141414' });
    return result.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A).situational;
  };
  assert.deepEqual(await review({situational:{self:[{text:'此前观察到的情绪依然存在',visibility:'observable'}],relations:[]}}), [original,manual]);
  assert.deepEqual(await review({keepKeys:['S1'],removeKeys:['S8']}), [original,manual]);
  assert.deepEqual(await review({removeKeys:['S1']}), [manual]);
  assert.deepEqual(await review({keepKeys:['S1'],removeKeys:['S1'],situational:{self:[],relations:[]}}), [original,manual]);
  assert.deepEqual(await review({removeKeys:['S2'],situational:{self:[],relations:[]}}), [original,manual]);
  assert.deepEqual(await review({situational:{self:[],relations:[]}}), [manual]);
  const sparse = await compileCseResponse({ response: reviewedCsePacket(envelope), envelope, previousCurrentState: previous, now: NOW, deltaId: '05050505-1414-4141-8141-141414141414' });
  assert.equal(sparse.delta.subjectSnapshots.some(subject => subject.subjectEntityId === A), false);
  assert.match(CSE_SYSTEM_PROMPT, /经历.*成长/u);
  assert.match(CSE_SYSTEM_PROMPT, /身体.*位置.*约定/u);
});

test('CSE时效真实逐楼入口离场复核只走原一次分析并冷读保退出结果', async () => {
  const packets = [];
  const h = runtimeHarness({ chat: [user('开始'), assistant('裴晚生经历误会后仍有所顾虑。'), user('继续'), assistant('乙独自离开现场。'), user('确认')],
    extractor: options => ({ jsonData: { summary: '本楼经过', people: [{ name: JSON.parse(options.taskMessages[0].content).payload.canonicalContent.includes('乙') ? '乙' : '裴晚生' }] } }),
    cse: options => {
      const packet = JSON.parse(options.taskMessages[0].content); packets.push(packet);
      return { jsonData: { subjects: [...(packets.length > 1 ? reviewedCsePacket(options).subjects : []), { subject: '裴晚生', situational: { self: packets.length === 1 ? [{ text: '暂未化解的顾虑', visibility: 'private', reason: '误会影响' }] : [], relations: [] } }] } };
    } });
  await h.runtime.start(); await h.runtime.extractNext(); await h.runtime.extractNext();
  assert.equal(h.calls.filter(call => call.testRoute === 'analysis').length, 2);
  assert.equal(h.calls.filter(call => call.testRoute === 'utility').length, 2);
  assert.equal(packets[1].payload.trackedSubjects.find(subject => subject.name === '裴晚生')?.reviewOnly, true);
  assert.equal(packets[1].payload.currentAssistantSeq, 2);
  assert.equal(packets[1].payload.previousState.find(subject => subject.subject === '裴晚生').ownState.situational[0].sourceAssistantSeq, 1);
  const graph = await h.store.readReachable({ mode: 'runtime' });
  assert.deepEqual(graph.currentStates.at(-1).subjects.find(subject => subject.situational)?.situational ?? [], []);
  const cold = runtimeHarness({ sharedBackend: h.backend, chat: h.context.chat }); await cold.runtime.start();
  assert.ok(cold.runtime.getState().cseSubjects.every(subject => subject.situational.length === 0));
});

test('CSE时效相同文本逐项承接且不串人物，坏分区与人工空类沿旧值', async () => {
  const item = (id, owner) => ({ id, text: '经历后愿意沟通', visibility: 'private', reason: owner, origin: 'floor', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: '06060606-1414-4141-8141-141414141414' });
  const first = item('01010101-1515-4151-8151-151515151515', '甲'), duplicate = item('02020202-1515-4151-8151-151515151515', '甲的另一条'), other = item('03030303-1515-4151-8151-151515151515', '乙');
  const previous = { subjects: [{ subjectEntityId: A, core: [], adaptive: [], situational: [first, duplicate] }, { subjectEntityId: B, core: [], adaptive: [], situational: [other] }] };
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '两人交流'), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: entities.slice(1), entities });
  const result = await compileCseResponse({ response: { subjects: [{ subject: '甲', situational: { self: [first, duplicate], relations: [] } }, { subject: '乙', situational: { self: [other], relations: [] } }] }, envelope, previousCurrentState: previous, now: NOW, deltaId: '04040404-1515-4151-8151-151515151515' });
  assert.deepEqual(result.delta.subjectSnapshots.map(subject => subject.situational.map(item => item.id)), [[first.id, duplicate.id], [other.id]]);
  assert.deepEqual(envelope.request.payload.previousState.map(row => row.ownState.situational.map(item => item.reviewKey)), [['S1', 'S2'], ['S1']]);
  const kept = await compileCseResponse({ response: { subjects: ['甲', '乙'].map((subject, index) => ({
    subject, situational: { self: [{ reviewKey: index ? 'S1' : 'S2' }], relations: [] },
  })) }, envelope, previousCurrentState: previous, now: NOW, deltaId: '04040404-1515-4151-8151-151515151515' });
  assert.deepEqual(kept.delta.subjectSnapshots.map(subject => subject.situational), [[duplicate], [other]]);
  const bad = await compileCseResponse({ response: { subjects: [{ subject: '甲', situational: { self: [] } }, { subject: '乙', situational: { self: [other], relations: [] } }] }, envelope, previousCurrentState: previous, now: NOW, deltaId: '05050505-1515-4151-8151-151515151515' });
  assert.deepEqual(bad.delta.subjectSnapshots[0].situational, previous.subjects[0].situational);
  const empty = { subjects: [{ subjectEntityId: A, core: [], adaptive: [], situational: [] }] };
  const emptyEnvelope = createCseEnvelope({ floor: floor(FLOOR2, '乙离开'), floorMemory: memory(MEMORY2), baseline, currentState: empty, trackedSubjects: [entities[2]], entities });
  assert.equal(emptyEnvelope.request.payload.trackedSubjects.some(subject => subject.name === '甲'), false, '旧人工空类没有自动情境清理资格');
});

test('双丝网职责收紧：通用自定义指引和旧自动事件经原一次请求保心理结果及人工原值', async t => {
  const guidance = '说明人物在本楼结束后处于什么状态以及原因。关注人物目前处境与后续变化。';
  const body = '法官宣称审讯归自己管辖，守卫接管钥匙并安排送食。Amver听到争夺后明确想：“他们只在争我归谁，我仍不愿把自己的决定交出去。”';
  const stateItem = (id, text, origin = 'floor') => ({ id, text, visibility: 'private', reason: '原有记录', origin, towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: '06060606-1616-4161-8161-161616161616' });
  const event = stateItem('01010101-1616-4161-8161-161616161616', '审讯由法官管辖，守卫保管钥匙并送食');
  const result = stateItem('02020202-1616-4161-8161-161616161616', '意识到被各方争夺后，仍希望保留自己的决定权');
  const manual = stateItem('03030303-1616-4161-8161-161616161616', '人工确认腕痛，正在休息', 'manual');
  const previous = { subjects: [{ subjectEntityId: A, core: [], adaptive: [], situational: [event, result, manual] }] };
  for (const reviewOnly of [false, true]) await t.test(reviewOnly ? '离场复核' : '本楼人物', async () => {
    const envelope = createCseEnvelope({ floor: floor(FLOOR2, body), floorMemory: memory(MEMORY2), baseline, currentState: previous, trackedSubjects: [entities[reviewOnly ? 2 : 1]], entities });
    let calls = 0;
    const compiled = await runCseRequest({ generateAnalysisTask: async options => {
      calls++;
      const prompt = options.systemPrompt;
      assert.ok(prompt.indexOf('【双丝网职责】') >= 0 && prompt.indexOf('【双丝网职责】') < prompt.indexOf(guidance), '实际任务职责先于原样自定义补充指导');
      assert.ok(prompt.includes(guidance), '自定义指导原文保留');
      assert.match(prompt, /Core、Adaptive、Situational.*人物本人及其与具体对象之间.*心理、认知取向、感受、态度.*信任/u);
      assert.match(prompt, /旧自动 Situational.*已结束、被替代.*事件.*退出.*无需.*事件.*结束/u);
      assert.match(prompt, /旧 Core\/Adaptive.*review.*evidence/u);
      assert.match(prompt, /证据不足时.*省略.*编造.*心理/u);
      assert.doesNotMatch(prompt, /这条主要回答人物现在怎样、处境如何/u);
      assert.doesNotMatch(prompt, /可以记录说话者作出该声称/u);
      assert.doesNotMatch(prompt, /仍想自己拿行李|暂不愿让对方接手行李/u);
      assert.equal(JSON.parse(options.taskMessages[0].content).payload.canonicalContent, body);
      return { jsonData: { subjects: [...(reviewOnly ? reviewedCsePacket(options).subjects : []), { subject: '甲', situational: { self: [result, ...(reviewOnly ? [] : [manual])], relations: [] } }] } };
    }, envelope, previousCurrentState: previous, now: NOW, deltaId: reviewOnly ? '04040404-1616-4161-8161-161616161616' : '05050505-1616-4161-8161-161616161616', promptGuidance: guidance });
    assert.equal(calls, 1);
    const after = compiled.delta.subjectSnapshots.find(subject => subject.subjectEntityId === A).situational;
    assert.equal(after.some(item => item.id === event.id), false);
    assert.deepEqual(new Set(after.map(item => item.id)), new Set([result.id, manual.id]));
    assert.equal(after.find(item => item.id === manual.id).origin, 'manual');
    assert.equal(compiled.delta.source.promptVersion, CSE_PROMPT_VERSION);
  });
});


async function localCseIsolationSeed(backendOptions = {}, firstPacket = null) {
 const h=runtimeHarness({backendOptions,chat:[user('开始'),assistant('顾砚和周宁保持谨慎。'),user('继续'),assistant('顾砚愿意求助，周宁愿意表达需要。'),user('稳定')],
  extractor:options=>({jsonData:{summary:JSON.parse(options.taskMessages[0].content).payload.canonicalContent,people:[{name:'顾砚',aliases:['顾先生']},{name:'周宁'}]}}),
  cse:()=>({jsonData:firstPacket??{subjects:[{subject:'顾砚',situational:[{text:'顾砚仍谨慎',visibility:'observable'}]},{subject:'周宁',situational:[{text:'周宁仍谨慎',visibility:'observable'}]}]}})});
 await h.runtime.start();await h.runtime.extractNext();const floors=h.runtime.getState().floors;await h.runtime.extractFloor(floors[1].floorId,{analyzeState:false});
 const graph=await h.store.readReachable({mode:'runtime'});
 return{h,graph,target:floors[1].floorId,a:graph.entities.find(item=>item.displayName==='顾砚'),b:graph.entities.find(item=>item.displayName==='周宁')};
}
const localCsePacket={subjects:[{subject:'顾砚',situational:{self:[{text:'开始愿意坦诚求助',visibility:'expressed'}],relations:[]}},
 {subject:'周宁',situational:{self:[{text:'愿意直接表达需要',visibility:'expressed'}],relations:[]}}]};

test('前楼人工情境由后楼正常推进，无关人物改名不改变结果或前楼历史', async () => {
  for (const rename of [false, true]) {
    const { h, target, a, b } = await localCseIsolationSeed();
    const prior = '仍对借款有顾虑';
    await h.runtime.correctSubjectState(a.id, { situational: [{ text: prior, visibility: 'private', towardEntityId: null }] });
    let projection = {};
    const cse = createCseRuntime({ store: h.store, hostAdapter: h.hostAdapter, identityProjectionProvider: () => projection,
      generateAnalysisTask: () => {
        if (rename) projection = { currentNamesByEntityId: { [b.id]: '周澄' } };
        return { jsonData: localCsePacket };
      }, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await cse.load(await h.store.readReachable({ mode: 'runtime' }));
    await cse.analyzeFloor(target);
    const saved = await h.store.readReachable({ mode: 'full' });
    const current = saved.currentStates.at(-1).subjects.find(row => row.subjectEntityId === a.id);
    assert.deepEqual(current.situational.map(row => row.text), ['开始愿意坦诚求助']);
    assert.ok(saved.stateDeltas.some(row => row.floorId !== target && JSON.stringify(row).includes(prior)));
  }
});

test('CSE人工局部变化保健康返回主体及前序人工分类和清空',async t=>{
 for(const change of ['none','rename','delete','merge','revoke','collision','manual-other','clear-other','manual-self','clear-self'])await t.test(change,async()=>{
  const {h,graph,target,a,b}=await localCseIsolationSeed();let projection={},entered,release,calls=0;
  const started=new Promise(resolve=>{entered=resolve;});
  const cse=createCseRuntime({store:h.store,hostAdapter:h.hostAdapter,identityProjectionProvider:()=>projection,
   generateAnalysisTask:()=>{calls++;entered();return new Promise(resolve=>{release=()=>resolve({jsonData:['manual-other','clear-other'].includes(change)?{subjects:[localCsePacket.subjects[0]]}:localCsePacket});});},now:()=>new Date(NOW),newUuid:uuidFactory(),logger:{warn(){}}});
  await cse.load(graph);const task=cse.analyzeFloor(target);await started;
  if(change==='rename')projection={currentNamesByEntityId:{[a.id]:'顾远'}};
  if(change==='delete')projection={deletedEntityIds:[a.id]};
  if(change==='merge')projection={identityRedirectsByEntityId:{[a.id]:b.id}};
  if(change==='revoke')projection={manualAliasesByEntityId:{[a.id]:[]}};
  if(change==='collision')projection={reviewedAliasesByEntityId:{[b.id]:['顾砚']}};
  const manual=change.includes('other')?b:a,clear=change.startsWith('clear');
  if(change.startsWith('manual')||clear)await h.runtime.correctSubjectState(manual.id,{situational:clear?[]:[{text:'人工确认的当前需要',visibility:'private',towardEntityId:null}]});
  release();await task;assert.equal(calls,1);assert.equal(cse.getState().lastCseError,null);
  const saved=await h.store.readReachable({mode:'full'}),delta=saved.stateDeltas.find(item=>item.floorId===target);
  assert.ok(delta);assert.equal(saved.floorMemories.length,2);
  const current=projectCseStateIdentityReferences(saved.currentStates.at(-1),projection);
  const healthy=change.includes('other')?a:b;
  assert.ok(current.subjects.find(item=>item.subjectEntityId===healthy.id)?.situational.some(item=>item.text===(['manual-other','clear-other'].includes(change)?'开始愿意坦诚求助':'愿意直接表达需要')));
  if(change.startsWith('manual')||clear)assert.deepEqual(current.subjects.find(item=>item.subjectEntityId===manual.id)?.situational.map(item=>item.text),clear?[]:['人工确认的当前需要']);
  if(['delete','merge','revoke','collision'].includes(change))assert.equal(delta.subjectSnapshots.some(item=>item.subjectEntityId===a.id),false);
  if(change==='delete')assert.equal(current.subjects.some(item=>item.subjectEntityId===a.id),false);
  const replay=await replayCurrentState({chatId:CHAT,narrativeGeneration:saved.root.narrativeGeneration,baselineId:saved.baseline.id,floors:saved.floors,floorMemories:saved.floorMemories,stateDeltas:saved.stateDeltas,now:NOW});
  assert.equal(replay.fingerprint,saved.currentStates.at(-1).fingerprint);
 });
});

test('CSE明确人工Core不读祖先，旧格式祖先故障局部保该主体',async t=>{
 for(const kind of ['modern','fixed','origin','legacy'])await t.test(kind,async()=>{
  let oldKey,oldReads=0;const {h,target,a}=await localCseIsolationSeed({beforeGet:({key})=>{if(key===oldKey){oldReads++;throw Object.assign(new Error('old unavailable'),{code:'BACKEND_NETWORK'});}}});
  await h.runtime.correctSubjectState(a.id,{core:[{text:'人工独立核心',visibility:'authorial',towardEntityId:null}]});
  let graph=await h.store.readReachable({mode:'runtime'}),manual=graph.stateDeltas[0];oldKey='v3-state-delta-'+manual.supersedes;
  if(kind!=='modern'){
   const row=h.backend.records.get(`chat-${CHAT}/v3-state-delta-${manual.id}`),data=structuredClone(row.data);
   delete data.source.manualCoreSubjectEntityIds;
   if(kind!=='fixed')delete data.fixedChanges;
   if(kind!=='origin')data.subjectSnapshots.find(item=>item.subjectEntityId===a.id).core.forEach(item=>{item.origin='floor';});
   row.data=data;graph=await h.store.readReachable({mode:'runtime'});
  }
  let calls=0;const cse=createCseRuntime({store:h.store,hostAdapter:h.hostAdapter,generateAnalysisTask:()=>{calls++;return{jsonData:localCsePacket};},now:()=>new Date(NOW),newUuid:uuidFactory(),logger:{warn(){}}});
  await cse.load(graph);await cse.analyzeFloor(target);assert.equal(calls,1);assert.equal(cse.getState().lastCseError,null);assert.equal(oldReads,kind==='legacy'?1:0);
  const saved=await h.store.readReachable({mode:'full'});assert.ok(saved.currentStates.at(-1).subjects.find(item=>item.subjectEntityId===a.id).core.some(item=>item.text==='人工独立核心'));assert.equal(saved.stateDeltas.length,2);
 });
});

test('CSE有效返回后保存失败回执保metadata次数和指纹，摘要与旧状态仍在',async()=>{
 let fail=false,target;const {h,graph,target:floorId}=await localCseIsolationSeed({beforePut:({data})=>{if(fail&&data.recordType==='stateDelta'&&data.floorId===target){fail=false;throw Object.assign(new Error('state storage failed'),{code:'BACKEND_NETWORK'});}}});target=floorId;
 let calls=0;const failures=[];const cse=createCseRuntime({store:h.store,hostAdapter:h.hostAdapter,generateAnalysisTask:()=>{calls++;return{jsonData:localCsePacket,taskMetadata:{source:'test-analysis',sourceLabel:'安全模型',model:'returned-cse-model',finishReason:'stop',transportAttempts:1}};},onFailureHint:(_graph,_floor,failure)=>failures.push(failure),now:()=>new Date(NOW),newUuid:uuidFactory(),logger:{warn(){}}});
 await cse.load(graph);fail=true;await cse.analyzeFloor(target);
 const failure=cse.getState().lastCseError;assert.equal(failure.code,'BACKEND_NETWORK');assert.equal(failure.diagnostics?.metadata.model,'returned-cse-model');assert.equal(failure.diagnostics.metadata.finishReason,'stop');assert.equal(failure.diagnostics.attempts,1);assert.equal(failure.diagnostics.transportAttempts,1);assert.match(failure.diagnostics.responseFingerprint,/^sha256:[a-f0-9]{64}$/);assert.deepEqual(failures[0].diagnostics,failure.diagnostics);assert.doesNotMatch(JSON.stringify(failure.diagnostics),/开始愿意坦诚求助/);
 const saved=await h.store.readReachable({mode:'full'});assert.equal(calls,1);assert.equal(saved.floorMemories.length,2);assert.equal(saved.stateDeltas.length,1);
});


test('CSE失效关系仅隔离对应自动项，全坏分类与健康替换前值保留', async t => {
  for (const kind of ['all-invalid', 'replacement', 'partly-valid']) await t.test(kind, async () => {
    const oldSelf = { text: '周宁仍谨慎', visibility: 'observable' };
    const oldRelation = { text: '愿意向林岚表达需要', toward: '林岚', visibility: 'expressed' };
    const { h, graph, target, a, b } = await localCseIsolationSeed({}, { subjects: [
      { subject: '顾砚', situational: [oldSelf] },
      { subject: '周宁', situational: { self: [oldSelf], relations: [oldRelation] } },
    ] });
    let projection = {}, entered, release, calls = 0;
    const started = new Promise(resolve => { entered = resolve; });
    const cse = createCseRuntime({ store: h.store, hostAdapter: h.hostAdapter, identityProjectionProvider: () => projection,
      generateAnalysisTask: () => { calls++; entered(); return new Promise(resolve => { release = () => resolve({ jsonData: { subjects: [
        { subject: '周宁', situational: { self: kind === 'all-invalid' ? [] : [kind === 'replacement' ? oldSelf : { text: '愿意直接表达需要', visibility: 'expressed' }],
          relations: [{ text: '愿意向顾砚表达需要', toward: '顾砚', visibility: 'expressed' }] } },
      ] } }); }); }, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
    await cse.load(graph); const task = cse.analyzeFloor(target); await started;
    projection = { deletedEntityIds: [a.id] }; release(); await task;
    assert.equal(calls, 1); assert.equal(cse.getState().lastCseError, null);
    const saved = await h.store.readReachable({ mode: 'full' });
    const subject = saved.currentStates.at(-1).subjects.find(item => item.subjectEntityId === b.id);
    assert.deepEqual(subject.situational.map(item => item.text), kind === 'partly-valid' ? ['愿意直接表达需要'] : [oldSelf.text, oldRelation.text]);
    assert.equal(subject.situational.some(item => item.towardEntityId === a.id), false);
    const delta = saved.stateDeltas.find(item => item.floorId === target);
    assert.equal(delta.fixedChanges.some(change => change.items.some(item => item.before?.text === oldRelation.text && item.action === 'remove')), kind === 'partly-valid');
    const replay = await replayCurrentState({ chatId: CHAT, narrativeGeneration: saved.root.narrativeGeneration, baselineId: saved.baseline.id,
      floors: saved.floors, floorMemories: saved.floorMemories, stateDeltas: saved.stateDeltas, now: NOW });
    assert.equal(replay.fingerprint, saved.currentStates.at(-1).fingerprint);
  });
});

test('原一次CSE发送完整前态与归拢合同，有据Core合并和情境替换冷读仍保独立含义及范围', async () => {
  const id = n => `${String(n).padStart(8, '0')}-1919-4191-8191-191919191919`;
  const item = (n, text, patch = {}) => ({ id: id(n), text, visibility: 'authorial', reason: '原依据', origin: 'baseline', towardEntityId: null, sourceFloorId: FLOOR1, sourceDeltaId: id(99), ...patch });
  const first = item(1, '愿意倾听他人表达'), duplicate = item(2, '耐心听完对方说话'), independent = item(3, '重视兑现承诺');
  const manual = item(4, '人工确认的原则', { origin: 'manual' });
  const old = item(5, '先递水，后来陪伴，再帮忙处理文件，因此愿意沟通', { visibility: 'private', origin: 'floor', towardEntityId: B });
  const hidden = item(6, '仍对乙的保证有所保留', { visibility: 'private', origin: 'floor', towardEntityId: B, quantification: { emotions: { 担忧: 40 }, expression: 0 } });
  const previous = { subjects: [{ subjectEntityId: A, core: [first, duplicate, independent], adaptive: [], situational: [old, hidden] }, { subjectEntityId: B, core: [manual], adaptive: [], situational: [] }] };
  const authorQuote = '甲愿耐心听完他人表达，也重视兑现承诺。乙以履约优先，不再遵循原原则。';
  const state = { text: '愿向乙求助，仍坚持自己决定', toward: '乙', visibility: 'expressed', reason: '甲明确表达了求助意愿与决定边界', quantification: { emotions: { 亲近: 60, 担忧: 20 }, expression: 35 } };
  const envelope = createCseEnvelope({ floor: floor(FLOOR2, '甲说愿向乙求助，但决定仍由自己作出。'), floorMemory: memory(MEMORY2), baseline: { ...baseline, characterCard: { ...baseline.characterCard, description: authorQuote } }, currentState: previous, trackedSubjects: entities.slice(1), entities });
  let calls = 0;
  const result = await runCseRequest({ envelope, previousCurrentState: previous, now: NOW, deltaId: id(100), promptGuidance: '保留这份自定义指引原文。', generateAnalysisTask: async options => {
    calls++;
    const payload = JSON.parse(options.taskMessages[0].content).payload;
    assert.deepEqual(payload.previousState.find(row => row.subject === '甲').ownState.core.map(row => row.text), [first.text, duplicate.text, independent.text]);
    assert.equal(payload.previousState.find(row => row.subject === '甲').ownState.situational[0].text, old.text);
    assert.match(options.systemPrompt, /新增 Core 前.*全部已有 Core/u);
    assert.match(options.systemPrompt, /归拢旧自动重复.*review\/refine\/remove/u);
    assert.match(options.systemPrompt, /旧重复或动作流水.*完整.*列表/u);
    assert.match(options.systemPrompt, /text.*当前结果.*reason.*支持动作/u);
    assert.ok(options.systemPrompt.includes('保留这份自定义指引原文。'));
    return { jsonData: { subjects: [{ subject: '甲', review: { core: [
      { previousText: first.text, action: 'refine', text: '愿耐心听完他人表达', evidence: [{ source: 'characterCard', quote: authorQuote }] },
      { previousText: duplicate.text, action: 'remove', evidence: [{ source: 'characterCard', quote: authorQuote }] },
    ] }, additions: { core: [{ text: '无依据新增', evidence: [{ source: 'characterCard', quote: '不存在的原文' }] }] }, situational: { self: [], relations: [state, { ...hidden, toward: '乙' }] } },
    { subject: '乙', review: { core: [{ previousText: manual.text, action: 'remove', evidence: [{ source: 'characterCard', quote: authorQuote }] }] } }] } };
  } });
  assert.equal(calls, 1);
  const after = result.delta.subjectSnapshots.find(row => row.subjectEntityId === A);
  assert.deepEqual(after.core.map(row => row.text), ['愿耐心听完他人表达', independent.text]);
  assert.deepEqual(result.delta.subjectSnapshots.find(row => row.subjectEntityId === B).core, [manual]);
  assert.deepEqual(after.situational.map(row => row.text), [state.text, hidden.text]);
  assert.deepEqual(after.situational[0].quantification, state.quantification);
  assert.equal(after.situational[0].towardEntityId, B); assert.equal(after.situational[0].visibility, 'expressed');
  assert.deepEqual(after.situational[1], hidden);
  const cold = await replayCurrentState({ chatId: CHAT, narrativeGeneration: GEN, baselineId: baseline.id, floors: [{ id: FLOOR2 }], floorMemories: [{ id: MEMORY2, floorId: FLOOR2, recordStatus: 'active' }], stateDeltas: [structuredClone(result.delta)], now: NOW });
  assert.deepEqual(cold.subjects.find(row => row.subjectEntityId === A).situational, after.situational);
  assert.equal(result.delta.source.compilerVersion, CSE_COMPILER_VERSION);
  const { projectRecallSource } = await import('../src/v3/recall-source.js');
  const { selectRecall } = await import('../src/v3/recall-selector.js');
  const recalledSource = await projectRecallSource({ status: 'ready', rootRevision: 1,
    root: { chatId: CHAT, narrativeGeneration: GEN, headCheckpointId: 'cold-cse' }, checkpoint: { id: 'cold-cse' }, baseline,
    floors: [{ id: FLOOR1, assistantSeq: 1 }, { id: FLOOR2, assistantSeq: 2 }],
    floorMemories: [{ ...memory(MEMORY1), floorId: FLOOR1, recordStatus: 'active' }, { ...memory(MEMORY2), floorId: FLOOR2, recordStatus: 'active' }],
    entities: entities.map(entity => ({ ...entity, recordStatus: 'active', status: 'established' })), stateDeltas: [structuredClone(result.delta)], currentStates: [] }, () => new Date(NOW));
  const recalled = selectRecall({ source: recalledSource, queryContext: { text: '甲对乙求助与保证的态度', latestUserText: '甲对乙求助与保证的态度' }, contextSize: 48000 });
  assert.match(recalled.injectionText, /愿向乙求助，仍坚持自己决定/u);
  assert.match(recalled.injectionText, /外露程度：35/u);
  const publicState = recalled.states.find(value => value.text === state.text);
  assert.equal(publicState.visibility, 'expressed'); assert.equal(publicState.towardEntityId, B);
  assert.equal(recalled.states.find(value => value.text === hidden.text).visibility, 'private');
});

test('CSE57冷读旧55与56已存整楼空结果，不把提示升级当作整档分析缺口', async t => {
 for (const promptVersion of ['qqj-v3-cse-prompt-55', 'qqj-v3-cse-prompt-56']) await t.test(promptVersion, async () => {
  const h = runtimeHarness({ cse: options => ({ jsonData: reviewedCsePacket(options) }) }); await h.runtime.start(); await h.runtime.extractNext();
  const deltas = [...h.backend.records.values()].filter(value => value.data?.recordType === 'stateDelta');
  assert.ok(deltas.length);
  for (const { data } of deltas) {
    data.source.promptVersion = promptVersion;
    data.source.compilerVersion = 'qqj-v3-cse-prompt-2/calibration-compiler-24';
    data.subjectSnapshots = [];
    data.fixedChanges = [];
    data.noMaterialChange = true;
    data.fingerprint = `sha256:${createHash('sha256').update(JSON.stringify([data.floorId, data.floorMemoryId, [], true, { fixedChanges: [] }])).digest('hex')}`;
  }
  for (const { data } of h.backend.records.values()) if (data?.recordType === 'currentState') {
    data.subjects = [];
    data.fingerprint = await stateFingerprint([], data.appliedDeltaIds, data.headFloorId);
  }
  const cold = runtimeHarness({ sharedBackend: h.backend, chat: structuredClone(h.context.chat), cse: () => assert.fail('旧已存空结果不得因升级自动重算') });
  await cold.runtime.start();
  assert.equal(cold.calls.filter(call => call.testRoute === 'analysis').length, 0);
  assert.equal(cold.runtime.getState().csePendingCount, 0);
  assert.equal(cold.runtime.getState().csePromptVersion, CSE_PROMPT_VERSION);
  assert.equal(cold.runtime.getState().cseFloors[0].status, 'noChange');
  assert.deepEqual(cold.runtime.getState().cseSubjects, []);
 });
});

test('双丝网真实任务在默认和自定义指引中分析收发事实，但仅保存楼末人物态度',async()=>{
 const previousItem=(id,text)=>({id,text,visibility:'private',reason:'上一楼依据',origin:'floor',towardEntityId:null,sourceFloorId:FLOOR1,sourceDeltaId:'99999994-1111-4111-8111-111111111111'});
 const previous={id:'99999993-1111-4111-8111-111111111111',subjects:[{subjectEntityId:A,core:[],adaptive:[],situational:[previousItem('99999995-1111-4111-8111-111111111111','已获悉会面地点'),previousItem('99999996-1111-4111-8111-111111111111','担心约定无法兑现')]}]};
 const envelope=createCseEnvelope({floor:floor(FLOOR2,'乙告诉甲货物到了。甲把消息记下，依然担心约定无法兑现。'),floorMemory:memory(MEMORY2),baseline,currentState:previous,trackedSubjects:[entities[1]],entities});
 for(const [i,guidance]of ['', '作者自定义指导'].entries()){
  let calls=0;const result=await runCseRequest({envelope,previousCurrentState:previous,now:NOW,deltaId:`${i?'99999991':'99999990'}-1111-4111-8111-111111111111`,promptGuidance:guidance,generateAnalysisTask:async options=>{calls++;assert.match(options.systemPrompt,/事实和人物结果分开/);assert.match(options.systemPrompt,/旧条目若只是事件、已知事实、消息、计划或同义历史流水/);assert.match(options.systemPrompt,/同一意义近义归纳/);assert.match(options.systemPrompt,/公开条目的 text 和 reason 都只使用已显露的依据/);if(guidance)assert.ok(options.systemPrompt.includes(guidance));assert.match(JSON.stringify(options.taskMessages),/货物到了/);return{jsonData:{subjects:[{subject:'甲',situational:{self:[{text:'担心约定无法兑现',reason:'上一楼依据',visibility:'private'}],relations:[]}}]}};}});
  assert.equal(calls,1);assert.deepEqual(result.delta.subjectSnapshots[0].situational.map(i=>i.text),['担心约定无法兑现']);assert.equal(result.delta.subjectSnapshots[0].situational[0].id,'99999996-1111-4111-8111-111111111111');
 }
});
