import { readTimeBody } from '../src/v3/time-body.js';
import { projectQianchuangSnapshot } from '../src/v3/qianchuang-domain.js';
import { createPlaceWorkspaceStore } from '../src/v3/place-workspace.js';
import { processingTransport } from './fixtures/processing-transport.mjs';
import { describePrefixDifference } from '../src/v3/memory-prefix-diagnostic.js';
import { planAutoHide } from '../src/v3/auto-hide.js';
import { createPluginActivity } from '../src/plugin-activity.js';
import test from 'node:test';
import { reviewedCsePacket } from './helpers/reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { createIndexedDbCoreRecordCache } from '../src/v3/indexeddb-core-cache.js';
import { buildFoundationIndexes, createFoundationRuntime, projectFoundationPrefix } from '../src/v3/foundation-runtime.js';
import { createV3MemoryRuntime, projectMemoryPersonEntities, projectMemoryPlaceEntities } from '../src/v3/memory-runtime.js';
import { createPublicQianshiBridge } from '../src/v3/public-qianshi-bridge.js';
import { initializeMigrationGraph } from '../src/v3/memory-migration.js';
import { persistMessageFloorAnchors } from '../src/v3/message-floor-anchor.js';
import { isConfirmedGenerationPlaceholder, scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { capturePrecedingUserInputFromSnapshot } from '../src/v3/user-input-source.js';
import { createV3RecallRuntime } from '../src/v3/recall-runtime.js';
import { createV3FoundationView } from '../src/ui/v3-foundation-view.js';
import { createQianshiTimelineView } from '../src/ui/qianshi-timeline-view.js';
import { readRecallSource } from '../src/v3/recall-source.js';
import { cseSelectionContext, estimateRecallTokens, historySelectionContext, selectRecall } from '../src/v3/recall-selector.js';
import { selectRecallWithLlm } from '../src/v3/recall-llm-selector.js';
import { buildExtractorSystemPrompt, buildHighFloorExtractorSystemPrompt, createExtractorEnvelope, DEFAULT_EXTRACTOR_GUIDANCE, EXTRACTOR_FIXED_CONTRACT, EXTRACTOR_OUTPUT_CONTRACT, EXTRACTOR_PROMPT_VERSION, EXTRACTOR_RESPONSE_SCHEMA, EXTRACTOR_SYSTEM_PROMPT, EXTRACTOR_VERSION, inferCanonicalCurrentTime, normalizeExtractorResponse, runExtractorRequest, serializeExtractorRequest } from '../src/v3/extractor.js';
import { stateFingerprint } from '../src/v3/cse-schema.js';
import { buildCseSystemPrompt, CSE_FIXED_CONTRACT, CSE_SYSTEM_PROMPT, compileCseResponse, createCseEnvelope, DEFAULT_CSE_GUIDANCE, replayCurrentState } from '../src/v3/cse-engine.js';
import { BASE_PROCESSING_PROMPT } from '../src/internal-processing-prompt.js';
import { buildEntityIdentityDirectory, projectFloorMemoryIdentityReferences } from '../src/v3/entity-identity.js';
import { projectInlineMemoryFloor } from '../src/ui/inline-projection.js';
import { collectFloorMemoryEntityIds, collectStateDeltaEntityIds, validateEntityRecord, validateFloorMemory, validateMemoryGraph } from '../src/v3/memory-schema.js';
import { captureFloorVariableReference } from '../src/v3/floor-variable-reference.js';
import { readLocationReference } from '../src/v3/location-reference.js';
import { resolveStoryClock } from '../src/story-clock.js';
import { deterministicUuid } from '../src/v3/foundation-domain.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { createPublicMemoryBridge } from '../src/v3/public-memory-bridge.js';
import { readStudioRewriteBlocker } from '../src/v3/studio-rewrite-blocker.js';
import { createTaskRouter } from '../src/api-routing.js';
import { createChatIdentityCoordinator, CHAT_IDENTITY_COLLECTION } from '../src/chat-identity.js';
import { createChatSession } from '../src/chat-session.js';
import { createPluginLifecycle } from '../src/plugin-lifecycle.js';
import { applyPluginEnabledImmediately } from '../src/settings.js';
import { createTimeRuntime, createTimeStore } from '../src/v3/time-runtime.js';
import { projectTime } from '../src/v3/time-engine.js';
import { createPeopleWorkspaceStore, createPeopleWorkspaceRuntime, PEOPLE_WORKSPACE_RECORD_ID } from '../src/v3/people-workspace.js';
import { memorySourceFloorIds } from '../src/v3/memory-schema.js';
import { createQianshiCandidateIndex, prepareQianshiCandidates, prepareQianshiRecallCandidates, preserveQianshiFollowingReviews, projectQianshiGraph } from '../src/v3/qianshi-domain.js';
import { localForageHarness } from './helpers/indexeddb-harness.mjs';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GENERATION = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-09-02T00:00:00.000Z';
const storedEvidenceRows=payload=>{const {columns,rows}=payload.storedPlaceEvidence;return rows.map(row=>Object.fromEntries(columns.map((key,i)=>[key,row[i]])));};
const assistant = mes => ({ is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0 });
const user = mes => ({ is_user: true, is_system: false, mes, send_date: `test-user:${mes}` });
const rejudgeBatchResponse = (request, decide) => ({ jsonData: { floors: request.floors.map(floor => ({
  floorKey: floor.floorKey, qianshi: decide({ ...floor, floor: floor.floorKey,
    qianshiCandidates: request.qianshiCandidates.filter(candidate => floor.qianshiCandidateKeys.includes(candidate.key)) }),
})) } });
const assertSummaryGuidance = prompt => {
  assert.match(prompt, /summary、informationTransfers、privateThoughts、千事事件及各条 progress.*观察方向、消息来源/);
  assert.match(prompt, /summary 和千事 description（含 progress）.*最后一步就停.*是否继续跟进只填 following/u);
  assert.match(prompt, /sameAsEntityKey 沿用已知本人.*目击者认出/);
  assert.match(prompt, /甲问乙是否同行.*两人披衣准备出发.*沉默、拒绝、失约/u);
  assert.match(prompt, /删去后若只少了对下文空白的评论/u);
  assert.match(prompt, /自己设想.*整条省略.*openLoops.*千事/u);
  assert.match(prompt, /猜测.*来源.*甲怀疑信来自叛军/u);
  assert.doesNotMatch(prompt, /篇末尚未出发|时间未明确/u);
};
const assertQianshiLifecycleGuidance = prompt => {
  assert.match(prompt, /逐条写清归属.*本次消息的来源.*状态和跟进用字段表示.*明确否定、拒绝、落空及有据的推断/u);
  assert.doesNotMatch(prompt, /本楼实际进展及剩余目标/u);
  assert.match(prompt, /先看 origin.*latestProgress.*原目标/u);
  assert.match(prompt, /仅有意向用 planned/u);
  assert.match(prompt, /普通临时事项.*主动结束跟进.*following:false/u);
  assert.match(prompt, /新建 matter=true.*跨场景.*具体目标/u);
  assert.match(prompt, /逐项检查全部旧候选/u);
  assert.match(prompt, /保留原 status.*latestProgress.*storyTime.*scheduledTime/u);
  assert.match(prompt, /仅调整跟进也用 progress/u);
  assert.match(prompt, /债务、交付、长期承诺、关键伏笔.*未来约定/u);
  assert.match(prompt, /manualStatus=true.*tracking=following/u);
  assert.match(prompt, /局部动作结束也不关闭另一个剩余目标/u);
  assert.match(prompt, /重要事项同样按后文明确蕴含的结果判断完成/u);
};
const legacyScanner = async (chat, options) => {
  const candidates = await scanAssistantCandidates(chat, options);
  return Object.freeze(candidates.map((candidate, index) => index < candidates.length - 1 || candidate.stabilityProof
    ? Object.freeze({ ...candidate, stabilityProof: Object.freeze({ kind: 'nextUser', messageIndex: candidate.hostLocator.messageIndex + 1, fingerprint: `sha256:${createHash('sha256').update(`legacy-memory-test-${index}`).digest('hex')}` }) })
    : candidate));
};
const uuidFactory = () => { let value = 0; return () => `${(++value).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`; };
const compactResponse = (content, status = 200) => status >= 400
  ? { ok: false, status, text: async () => '' }
  : { ok: true, status, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content } }] }) };
class TimelineTestNode {
  constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.attributes = {}; this.dataset = {}; this.className = ''; this.textContent = ''; this.disabled = false; this.value = ''; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  fire(name, event = {}) { return this.listeners[name]?.(event); }
  querySelector() { return null; }
}
const flattenTimelineNode = node => [node, ...(node.children ?? []).flatMap(flattenTimelineNode)];
const taskRouter = fetchImpl => {
  const route = { kind: 'independent', source: 'test', sourceLabel: '测试 API', config: { url: 'https://api.example.test/v1', key: 'TEST_KEY', model: 'test-model', excludeParams: [], timeoutSec: 5, stream: false } };
  return createTaskRouter({ resolver: { resolve: () => route, resolveUtility: () => route }, compactClient: createCompactApiClient({ fetchImpl, retryWait: async () => {}, timeoutMs: () => 2 }) });
};

function backendHarness() {
  const records = new Map();
  const calls = [];
  let conflictRoot = false;
  let rootGate = null;
  let abortAfterPut = null;
  let beforePut = null;
  let afterPut = null;
  let beforeGet = null;
  const envelope = (data, revision) => ({ schemaVersion: 1, revision, generationId: '11111111-1111-4111-8111-111111111111', createdAt: NOW, updatedAt: NOW, data: structuredClone(data) });
  const error = status => Object.assign(new Error(`HTTP ${status}`), { status });
  return { records, calls, setConflictRoot(value) { conflictRoot = value; }, setBeforeGet(value) { beforeGet = value; }, setBeforePut(value) { beforePut = value; }, setAfterPut(value) { afterPut = value; }, abortAfterNextPut(predicate) { abortAfterPut = predicate; }, holdNextRootPut() {
    let release, markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    rootGate = { started: markStarted, wait };
    return { started, release };
  }, client: {
    async get(collection, key) { calls.push(['get', collection, key]); if (beforeGet) await beforeGet({ collection, key, records }); const found = records.get(`${collection}/${key}`); if (!found) throw error(404); return envelope(found.data, found.revision); },
    async put(collection, key, data, expectedRevision, options = {}) { calls.push(['put', collection, key, expectedRevision]); if (beforePut) await beforePut({ collection, key, data, expectedRevision }); const mapKey = `${collection}/${key}`; if (key === 'v3-root' && rootGate) { const gate = rootGate; rootGate = null; gate.started(); await gate.wait; if (options.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }); } if (key === 'v3-root' && conflictRoot) throw error(409); const previous = records.get(mapKey); if ((previous?.revision ?? 0) !== expectedRevision) throw error(409); const revision = (previous?.revision ?? 0) + 1; records.set(mapKey, { revision, data: structuredClone(data) }); if (afterPut) await afterPut({ collection, key, data, expectedRevision, revision, records }); if (abortAfterPut?.(key, data)) { abortAfterPut = null; throw Object.assign(new Error('aborted after durable write'), { name: 'AbortError' }); } return envelope(data, revision); },
  } };
}

function browserStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const calls = [];
  return {
    values,
    calls,
    getItem(key) { calls.push(['getItem', key]); return values.get(key) ?? null; },
    setItem(key, value) { calls.push(['setItem', key, value]); values.set(key, value); },
    removeItem(key) { calls.push(['removeItem', key]); values.delete(key); },
  };
}

function harness({ memoryRuntimeFactory = createV3MemoryRuntime, withPlaces = false, onPlaceChanged = () => {}, placeWorldInfoProvider = null, filterWorldInfoSources = sources => sources, text = '裴晚生提醒你带伞。', initialChat = null, utility, todoReview, host = 'official', automation = { enabled: false, batchSize: 2 }, notifyUser, isMainGenerationActive, readMainGenerationState, extractorPromptGuidance, csePromptGuidance, processingPrompt, storyClockReferenceTags = '', sanitizerOptions = () => ({}), foundationRefresh, foundationFetch = undefined, hasTimeFloorReference = null, eventTypes = null, sharedBackend = null, sharedContext = null, modernAnchors = false, persistAnchors = null, readOnlyLifecycle = false, deferMemoryBind = false, deferChatChangeRefreshUntilPrepared = false, storeIdentityProvider = null, identityProjectionProvider = null, captureBusinessIdentity = null, prepareSession = null, qianshiExternalReferenceProvider = () => [], qianshiCandidatePreparer = undefined, qianshiCandidateIndexFactory = undefined, qianshiGraphProjector = undefined, failureStorage = undefined, coreRecordCache = null, now = () => new Date(NOW), foundationNow = () => new Date(NOW) } = {}) {
  let enabled = true;
  const handlers = new Map();
  const warnings = [];
  const context = sharedContext ? { ...sharedContext } : {
    name1: '林岚', personaId: 'persona-linlan', characterId: 0, groupId: null, chatId: 'host-chat', characters: [{ avatar: 'character.png' }], userAvatar: 'persona.png',
    chatMetadata: { qianqianjie: { schemaVersion: 1, chatId: CHAT } }, chat: initialChat ?? [user('继续'), assistant(text), assistant('用于确认上一楼稳定。')],
  };
  context.eventTypes = eventTypes ?? context.eventTypes ?? Object.fromEntries(['GENERATION_STARTED', 'GENERATION_STOPPED', 'GENERATION_ENDED', 'STREAM_TOKEN_RECEIVED', 'CHAT_CHANGED', 'CHAT_RENAMED', 'MESSAGE_SENT', 'USER_MESSAGE_RENDERED', 'MESSAGE_RECEIVED', 'MESSAGE_UPDATED', 'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MORE_MESSAGES_LOADED'].map(name => [name, name]));
  context.eventSource = { on(name, listener) { const values = handlers.get(name) ?? []; values.push(listener); handlers.set(name, values); } };
  const globalRef = host === 'luker' ? { Luker: { getContext: () => context } } : { SillyTavern: { getContext: () => context } };
  const baseHostAdapter = createHostAdapter({ globalRef });
  let snapshotCalls = 0;
  const hostAdapter = Object.freeze({ ...baseHostAdapter, snapshot() { snapshotCalls += 1; return baseHostAdapter.snapshot(); } });
  const backend = sharedBackend ?? backendHarness();
  const identityProvider = storeIdentityProvider ?? (() => ({ hostChatId: context.chatId, chatId: context.chatMetadata.qianqianjie.chatId, characterLocator: 'character.png', personaLocator: 'persona.png' }));
  const baseStore = createFoundationStore({ client: backend.client, contextProvider: identityProvider, isEnabled: () => enabled, coreRecordCache });
  const readReachableModes = [];
  let readReachableGate = null;
  const store = Object.freeze({
    ...baseStore,
    async readReachable(options) {
      readReachableModes.push(options?.mode ?? 'full');
      await readReachableGate?.(options);
      return baseStore.readReachable(options);
    },
  });
  const currentSanitizerOptions = () => typeof sanitizerOptions === 'function' ? sanitizerOptions() : sanitizerOptions;
  const foundationBase = createFoundationRuntime({ hostAdapter, store, fetchImpl: foundationFetch, hasTimeFloorReference, contextProvider: () => context, prepareSession, deferChatChangeRefreshUntilPrepared, isEnabled: () => enabled, sanitizerOptions: currentSanitizerOptions, scanCandidates: modernAnchors ? scanAssistantCandidates : legacyScanner, newUuid: uuidFactory(), now: foundationNow, logger: { warn() {} } });
  const foundationRuntime = {
    ...foundationBase,
    ...(!readOnlyLifecycle ? { inspect: reason => foundationBase.reconcile(`testSetup:${reason}`) } : {}),
    ...(typeof foundationRefresh === 'function' ? { refreshStatus: () => foundationRefresh(foundationBase) } : {}),
  };
  const calls = [];
  const generateModelTask = async options => {
    const request = JSON.parse(options.taskMessages[0].content);
    if (request.task === 'qianshi-history-and-followup') {
      const historyOptions = { ...options, systemPrompt: options.systemPrompt.split('【历史整理】\n')[1].split('\n【末尾跟进】')[0],
        taskMessages: [{ role: 'user', content: JSON.stringify(request.history) }], combinedPreview: true };
      const history = await generateModelTask(historyOptions);
      let followup;
      try { followup = await generateModelTask({ ...options, systemPrompt: options.systemPrompt.split('【末尾跟进】\n')[1],
        taskMessages: [{ role: 'user', content: JSON.stringify(request.followup) }], combinedPreview: true }); }
      catch (error) { if (options.signal?.aborted) throw error; followup = { jsonData: { incomplete: true } }; }
      return { textData: '整理结果如下\n' + JSON.stringify({ history: history.jsonData ?? JSON.parse(history.textData), followup: followup.jsonData ?? JSON.parse(followup.textData) }), taskMetadata: history.taskMetadata ?? { finishReason: 'stop' } };
    }
    if (request.task === 'reviewQianshiFollowingV1') return todoReview ? todoReview(request, options)
      : { jsonData: { decisions: request.matters.map(matter => ({ key: matter.key, status: matter.status,
        following: matter.following, reason: '维持当前判断。', evidenceFloorKeys: [] })) } };
    if (utility) {
      const request = JSON.parse(options.taskMessages[0].content);
      return utility(options, calls.length);
    }
    if (request.task === 'understandCharacterStateAfterFloor') return { jsonData: reviewedCsePacket(options) };
    return { jsonData: { summary: '裴晚生提醒用户带伞。', people: [{ name: '裴晚生' }, { name: '你', role: 'user' }], events: [{ title: '带伞提醒', description: '裴晚生提醒用户带伞。' }] }, taskMetadata: { source: 'shared-utility', sourceLabel: '机械副 API', model: 'mock-model', finishReason: 'stop' } };
  };
  const generateUtilityTask = options => { calls.push(options); return generateModelTask(options); };
  const placeWorkspaceStore = withPlaces ? createPlaceWorkspaceStore({ client: backend.client }) : null;
  const placeProvider = identityProjectionProvider ?? (withPlaces ? async identity => { const value = await placeWorkspaceStore.read(identity ?? { chatId: CHAT }); return { placeWorkspace: value.data, placeWorkspaceRevision: value.revision }; } : null);
  const runtime = memoryRuntimeFactory({ foundationRuntime, store, hostAdapter, generateAnalysisTask: generateUtilityTask, generateUtilityTask, isEnabled: () => enabled, automationSettings: () => automation, notifyUser, isMainGenerationActive, readMainGenerationState, extractorPromptGuidance: () => typeof extractorPromptGuidance === 'function' ? extractorPromptGuidance() : '', csePromptGuidance: () => typeof csePromptGuidance === 'function' ? csePromptGuidance() : '', processingPrompt: () => typeof processingPrompt === 'function' ? processingPrompt() : (processingPrompt ?? ''), storyClockReferenceTags: () => typeof storyClockReferenceTags === 'function' ? storyClockReferenceTags() : storyClockReferenceTags, sanitizerOptions: currentSanitizerOptions, persistAnchors, identityProjectionProvider: placeProvider, placeWorkspaceStore, onPlaceChanged, placeWorldInfoProvider, filterWorldInfoSources, captureBusinessIdentity, qianshiExternalReferenceProvider, ...(qianshiCandidatePreparer ? { qianshiCandidatePreparer } : {}), ...(qianshiCandidateIndexFactory ? { qianshiCandidateIndexFactory } : {}), ...(qianshiGraphProjector ? { qianshiGraphProjector } : {}), failureStorage, now, newUuid: uuidFactory(), logger: { warn(...args) { warnings.push(args); } } });
  const bindMemory = () => runtime.bind({ eventSource: context.eventSource, eventTypes: context.eventTypes });
  if (!deferMemoryBind) bindMemory();
  const emit = (name, ...args) => (handlers.get(name) ?? []).forEach(listener => listener(...args));
  const emitSerial = async (name, ...args) => { for (const listener of handlers.get(name) ?? []) await listener(...args); };
  return { runtime, foundationRuntime, store, backend, context, hostAdapter, placeWorkspaceStore, calls, warnings, emit, emitSerial, bindMemory, readReachableModes, snapshotCount: () => snapshotCalls,
    setReadReachableGate(value) { readReachableGate = value; }, setEnabled(value) { enabled = value; }, setAutomation(value) { automation = value; } };
}

async function waitFor(predicate, message = '等待异步状态超时') {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail(typeof message === 'function' ? message() : message);
}
for(const mode of ['ST','PC','Android','review','wrong','changed','during','missing','conflict','revision','invalidate',
  'unverified','session','generation','source','rewrite','failed','switch','otherMarker','changedDuring','busy']) test('sync12 '+mode,async t=>{
  const before=globalThis.__TAURITAVERN__;
  if(mode!=='ST')globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
  t.after(()=>{if(before)globalThis.__TAURITAVERN__=before;else delete globalThis.__TAURITAVERN__});
  let reads=0,activeGraph,manual=0,waiting=mode==='rewrite',busy=mode==='busy',onDone,onFree;
  const checks=[];
  const seed = harness({modernAnchors:true,initialChat:[user('继续'),assistant('合成访客交接。'),user('继续')]});
  let seeded = await seed.runtime.start();
  seeded = await seed.runtime.extractFloor(seeded.floors[0].floorId, { analyzeState: false });
  const expectedSummary = seeded.floors[0].summary;
  const graph = await seed.store.readReachable({ mode: 'projection' });
  if(mode!=='missing')for(const f of graph.floors) {
    const msg=seed.context.chat[f.hostLocator.messageIndex];
    (msg.extra??={}).qianqianjie_floor={schemaVersion:1,chatId:CHAT,floorId:f.id};
  }
  const storedMessage=seed.context.chat[graph.floors[0].hostLocator.messageIndex];
  if(mode==='missing' && storedMessage.extra)delete storedMessage.extra.qianqianjie_floor;
  if(mode==='otherMarker')storedMessage.extra.qianqianjie_floor.floorId=GENERATION;
  const listeners = new Set();
  let foundationState = { ...seed.foundationRuntime.getState(), status: 'needsReview', foundationStatus: 'ready', chatId: CHAT, reviewReason: { code: 'fingerprintMismatch', assistantSeq: 1, expectedCount: 1, actualCount: 1 }, lastError: null };
  const foundationRuntime = {
    start: async () => foundationState,
    inspect: async (reason, options) => {
   reads++;
   if(reason==='memoryReview'){
     checks.push([reason,options]);
     for(const listener of listeners)listener(foundationState);
     if(mode==='failed')throw Error('read failure');
     if(mode==='session')foundationState={...foundationState,sessionEpoch:(foundationState.sessionEpoch??0)+1};
     if(mode==='switch')seed.context.chatMetadata.qianqianjie.chatId=GENERATION;
     if(mode==='generation')activeGraph={...graph,root:{...graph.root,narrativeGeneration:'new'}};
     if(mode==='source')activeGraph={...graph,root:{...graph.root,sourceSnapshotFingerprint:'changed'}};
     if(mode==='changedDuring')storedMessage.swipes[0]=storedMessage.mes='复查中改写。';
   }
   if(reads>1&&mode==='invalidate')runtime.invalidate();
   if(reads>1&&mode==='revision')activeGraph={...graph,rootRevision:graph.rootRevision+1};
   if(reads>1&&mode==='conflict')foundationState={...foundationState,status:'needsReview'};
   return mode==='unverified'&&reads>1?{...foundationState,status:'needsReview'}:foundationState;
  },
    refreshStatus: async () => { manual++;return foundationState; },
    getActivityState:()=>({busy}),
    subscribeActivity(fn){onFree=fn;},
    confirmLatest: async () => foundationState,
    setEnabled: async () => foundationState,
    bind: () => true,
    getState: () => foundationState,
    getReachable: () => activeGraph??graph,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  let anchorWrites = 0;
  const task = async () => { throw new Error('只读加载不得调用模型'); };
  const runtime = createV3MemoryRuntime({ foundationRuntime,
    rewriteActivity:{probeMemory:()=>waiting,subscribeActivity(fn){onDone=fn;}},store: seed.store, hostAdapter: seed.hostAdapter, generateAnalysisTask: task, generateUtilityTask: task, persistAnchors: async () => { anchorWrites += 1; }, now: () => new Date(NOW), newUuid: uuidFactory(), logger: { warn() {} } });
  runtime.bind({ eventSource: seed.context.eventSource, eventTypes: seed.context.eventTypes });
  await runtime.start(); await waitFor(()=>runtime.getState().memorySyncStatus!=='syncing');const reviewed =runtime.getState();
  assert.equal(reviewed.status, 'needsReview');
  assert.equal(reviewed.memorySnapshotStatus, 'ready');
  assert.equal(reviewed.memorySyncStatus, 'needsReview');
  assert.equal(reviewed.floors[0].summary, expectedSummary);
  assert.equal(reviewed.reviewReason.code, 'fingerprintMismatch');
  assert.equal(anchorWrites, 0, 'needsReview 只读采纳不得写消息挂标');

  foundationState = { ...foundationState, status: 'ready', reviewReason: null };

  if(mode==='wrong')foundationState={...foundationState,chatId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};
  if(mode==='review')foundationState={...foundationState,status:'needsReview'};
  if(mode==='changed')activeGraph={...graph,rootRevision:graph.rootRevision+1};
  if(mode==='during')foundationState={...foundationState,status:'running'};
  const prior=reads;
  const burst=()=>{for(let i=0;i<4;i++)for(const listener of listeners)listener(foundationState);};
  burst();
  const tick=()=>new Promise(resolve=>setTimeout(resolve,16));
  if(waiting||busy){
    await tick();
    assert.equal(reads,prior);
    assert.equal(runtime.getState().memorySyncStatus,'needsReview');
    if(waiting){waiting=false;onDone();}else{busy=false;onFree({busy});}
  }
  const checked=!['wrong','review','changed','during'].includes(mode);
  const confirmed=['PC','Android','ST','rewrite','busy'].includes(mode);
  if(checked) await waitFor(()=>reads>prior);
  await tick();
  burst();
  await tick();
  const state=runtime.getState();
  assert.equal(reads,prior+Number(checked),'同一轮重复通知只复核一次');
  assert.deepEqual(checks,checked?[['memoryReview',{allowCached:false}]]:[]);
  assert.equal(manual,0);
  assert.equal(anchorWrites,0);
  if(mode==='invalidate'){assert.notEqual(state.memorySnapshotStatus,'ready');return;}
  assert.equal(state.syncReviewOrigin,confirmed?undefined:'readOnlyView');
  assert.equal(state.memorySyncStatus,confirmed?'idle':'needsReview');
  assert.equal(state.floors[0].summary,expectedSummary);
  if(checked)assert.equal(state.memoryReview.result,confirmed?'confirmed':'unverified');
});

for (const device of ['PC', 'Android', 'ST']) test('sync12 实际基础层只读复查 ' + device, async t => {
  const original = globalThis.__TAURITAVERN__;
  if (device !== 'ST') globalThis.__TAURITAVERN__ = { api: { extension: { store: {} } } };
  t.after(() => { if (original) globalThis.__TAURITAVERN__ = original; else delete globalThis.__TAURITAVERN__; });
  const chat = [user('继续'), assistant('验收档访客交接。'), user('继续')];
  const seed = harness({ modernAnchors: true, initialChat: chat });
  const first = await seed.runtime.start();
  const floorId = first.floors[0].floorId;
  const saved = await seed.runtime.extractFloor(floorId, { analyzeState: false });
  (chat[1].extra ??= {}).qianqianjie_floor = { schemaVersion: 1, chatId: CHAT, floorId };
  const originalChat = structuredClone(chat);
  let anchors = 0, reviews = 0;
  const initialChat = [...structuredClone(chat), assistant('待核验内容。'), user('继续')];
  const site = harness({ modernAnchors: true, readOnlyLifecycle: true, sharedBackend: seed.backend, initialChat,
    persistAnchors: async () => { anchors++; },
    memoryRuntimeFactory(options) {
      const inspect = options.foundationRuntime.inspect;
      options.foundationRuntime.inspect = (reason, opts) => {
        if (reason === 'memoryReview') { assert.equal(opts.allowCached, false); reviews++; }
        return inspect(reason, opts);
      };
      return createV3MemoryRuntime(options);
    },
  });
  const start = site.backend.calls.length;
  await site.runtime.start();
  assert.equal(site.runtime.getState().syncReviewOrigin, 'readOnlyView');
  initialChat.splice(3);
  const restored = await site.foundationRuntime.inspect('externalReady', { allowCached: false });
  assert.equal(restored.status, 'ready');
  await waitFor(() => Boolean(site.runtime.getState().memoryReview?.result));
  await new Promise(resolve => setTimeout(resolve, 26));
  const state = site.runtime.getState();
  assert.equal(state.memoryReview.result, 'confirmed');
  assert.equal(state.memorySyncStatus, 'idle');
  assert.equal(state.floors[0].summary, saved.floors[0].summary);
  assert.equal(reviews, 1);
  assert.equal(anchors, 0);
  assert.deepEqual(initialChat, originalChat);
  assert.equal(site.backend.calls.slice(start).filter(([op]) => op !== 'get').length, 0);
  assert.equal(site.calls.length, 0);
});
