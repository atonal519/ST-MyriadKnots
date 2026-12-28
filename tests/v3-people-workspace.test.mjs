import { readStudioRewriteBlocker } from '../src/v3/studio-rewrite-blocker.js';
import test from 'node:test';
import { processingTransport } from './fixtures/processing-transport.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyLatestPeople } from '../src/v3/chat-branch-inheritance.js';
import { buildPeopleProfileSystemPrompt, createPeopleWorkspaceStore, createPeopleWorkspaceRuntime, DEFAULT_PROFILE_GUIDANCE, PEOPLE_PROFILE_INPUT_CHAR_BUDGET, PEOPLE_WORKSPACE_RECORD_ID, PROFILE_FIXED_CONTRACT, projectAnnualPeople, selectRelevantWorldInfoCandidates, validatePeopleWorkspace } from '../src/v3/people-workspace.js';
import { PEOPLE_PROFILE_DEFINITIONS, PEOPLE_PROFILE_FIELDS, PEOPLE_PROFILE_LABELS } from '../src/v3/people-profile-fields.js';
import { filterSourcesByPermission, filterWorldInfoSourcesByPermission } from '../src/source-permission.js';
import { BASE_PROCESSING_PROMPT } from '../src/internal-processing-prompt.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { buildEntityIdentityDirectory, deriveUserIdentityProjection, normalizeIdentityProjection, reuseIdentityProjection, storyIdentityKey } from '../src/v3/entity-identity.js';
import { projectMemoryPersonEntities } from '../src/v3/memory-runtime.js';
import { createAvatarGenerator, DEFAULT_AVATAR_PROMPT } from '../src/avatar-generation.js';
import { createAvatarImageStore } from '../src/avatar-image-store.js';
import { createSettingsStore } from '../src/settings.js';
import { createPluginActivity } from '../src/plugin-activity.js';
import { scanWorldInfo } from '../src/world-info-scanner.js';
import { replayCurrentState } from '../src/v3/cse-engine.js';
import { stateFingerprint, validateCurrentStateRecord, validateStateDeltaRecord } from '../src/v3/cse-schema.js';
import { createCseRuntime } from '../src/v3/cse-runtime.js';

const CHAT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHAT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ids = Array.from({ length: 32 }, (_, index) => `${String(index + 1).padStart(8, '0')}-1111-4111-8111-${String(index + 1).padStart(12, '0')}`);
const USER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SYNTHETIC_CHAR = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

function failure(status) { return Object.assign(new Error(`HTTP ${status}`), { status }); }
function backend() {
  const records = new Map(), calls = [], hooks = { beforeGet: null, beforePut: null };
  return {
    records, calls, hooks,
    client: {
      async get(collection, key) { calls.push(['get', collection, key]); await hooks.beforeGet?.(collection, key); const value = records.get(`${collection}/${key}`); if (!value) throw failure(404); return structuredClone(value); },
      async put(collection, key, data, expectedRevision, options = {}) {
        calls.push(['put', collection, key, expectedRevision]); await hooks.beforePut?.(collection, key); if (options.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const mapKey = `${collection}/${key}`, previous = records.get(mapKey); if ((previous?.revision ?? 0) !== expectedRevision) throw failure(409);
        const envelope = { revision: expectedRevision + 1, data: structuredClone(data) }; records.set(mapKey, envelope); return structuredClone(envelope);
      },
    },
  };
}
function entity(id, name, extra = {}) {
  return { id, entityType: 'person', displayName: name, aliases: [{ name: `${name}别名` }], specialRole: 'none', firstSeenFloorId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', lastSeenFloorId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', status: 'established', recordStatus: 'active', ...extra };
}
function harness({ generate = async () => ({ jsonData: { profiles: [] } }), many = false, permissionSettings = null, sourceCandidates = null, scanner = null, profilePromptGuidance = () => '', processingPrompt = () => '', avatarGenerator = null, avatarPrompt = () => '', avatarImageStore = null, prequel = '', foundationState = null, contextProvider = null } = {}) {
  const db = backend(), foundationRecords = new Map(); let hostChat = [], foundationReadHook = null, mainGenerationActive = true, identity = { chatId: CHAT_A, hostChatId: 'host-a', characterLocator: 'char.png', personaLocator: 'persona.png' }, currentPrequel = prequel;
  const peopleEntities = ids.slice(0, many ? 12 : 4).map((id, index) => entity(id, `人物${index + 1}`));
  let reachable = {
    entities: [...peopleEntities, entity(USER, '用户', { specialRole: 'user' }), entity(SYNTHETIC_CHAR, '剧情标题', { specialRole: 'char', firstSeenFloorId: null, lastSeenFloorId: null })],
    floorMemories: peopleEntities.map((person, index) => ({ recordStatus: 'active', summary: { effectiveSource: 'ai', aiText: `${person.displayName}在第${index + 1}楼出现。` }, participants: [{ entityId: person.id }] })),
    baseline: { characterCard: { entityId: SYNTHETIC_CHAR, name: '剧情标题', description: '角色卡描述', personality: '角色卡性格', scenario: '场景' } },
  };
  let memoryState = { baselineId: 'baseline-a', currentStateId: 'state-a', currentStateFingerprint: 'fingerprint-a',
    cseSubjects: peopleEntities.map((person, index) => ({ subjectEntityId: person.id, displayName: person.displayName, core: index === 0 ? [{ text: '谨慎', origin: 'delta', sourceFloorId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }] : [], adaptive: [], situational: [] })) };
  const targetGraphs = new Map([[CHAT_A, reachable]]), fixedGraphReads = [], releasedGraphViews = [];
  const listeners = new Set(), foundationListeners = new Set();
  let memoryRefreshes = 0, memoryStateReads = 0, foundationReads = 0;
  const memoryRuntime = { getState: () => { memoryStateReads += 1; return memoryState; }, refreshStatus: async () => { memoryRefreshes += 1; return memoryState; }, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const sourceTrace = [];
  const runtime = createPeopleWorkspaceRuntime({
    store: createPeopleWorkspaceStore({ client: db.client }), session: { identity: () => structuredClone(identity) },
    foundationRuntime: { getReachable: () => { foundationReads += 1; return reachable; }, getState: () => foundationState, subscribe(fn) { foundationListeners.add(fn); return () => foundationListeners.delete(fn); } }, memoryRuntime, generateUtilityTask: generate, profilePromptGuidance, processingPrompt, avatarGenerator, avatarPrompt, avatarImageStore,
    foundationStore: { async readRecord(type, id) { await foundationReadHook?.(type, id); const value = foundationRecords.get(`${type}/${id}`); return value ? { status: 'ready', data: structuredClone(value) } : { status: 'missing' }; },
      forIdentity(target) { return { async readRoot() { const graph = targetGraphs.get(target.chatId); return graph?.root ? { status: 'ready', revision: graph.rootRevision, data: graph.root } : { status: 'uninitialized' }; }, async readReachable() { fixedGraphReads.push(target.chatId); return targetGraphs.get(target.chatId); }, release() { releasedGraphViews.push(target.chatId); } }; } },
    hostAdapter: { snapshot: () => ({ chatId: identity.hostChatId, context: { chatMetadata: { qianqianjie: { chatId: identity.chatId } } }, chat: hostChat }) },
    sourcePermissions: {
      filterCandidates({ chatId, candidates }) { sourceTrace.push(['filter', chatId, candidates.map(item => item.id)]); return permissionSettings ? filterSourcesByPermission({ chatId, candidates, settings: permissionSettings }) : candidates.filter(item => item.id !== 'worldbook:excluded'); },
      filterWorldInfoSources(sources) { return filterWorldInfoSourcesByPermission({ sources, settings: permissionSettings ?? {} }); },
    },
    contextProvider: contextProvider ?? (() => ({ chat: [], marker: identity.chatId, chatMetadata: currentPrequel ? { qianqianjiePrequel: currentPrequel } : {} })),
    isMainGenerationActive: () => mainGenerationActive,
    scanner: scanner ?? (async (context, options) => { sourceTrace.push(['scan', context.marker, options]); return { entries: [{ content: '<secret>DROP</secret><content>ALLOWED</content>' }, { content: 'EXCLUDED' }] }; }),
    sourceCandidateFactory: async catalog => { sourceTrace.push(['candidates', catalog.entries.length]); return sourceCandidates ?? [{ id: 'worldbook:allowed', kind: 'worldbook', world: '允许书', label: '允许条目', content: catalog.entries[0].content }, { id: 'worldbook:excluded', kind: 'worldbook', world: '排除书', label: '排除条目', content: catalog.entries[1].content }]; },
    now: () => new Date('2026-09-06T00:00:00.000Z'),
    logger: { warn() {} },
  });
  return { db, runtime, memoryRuntime, peopleEntities, sourceTrace, foundationRecords, setTargetReachable: (targetChatId, value) => targetGraphs.set(targetChatId, value), memoryStateReads: () => memoryStateReads, foundationReads: () => foundationReads,
    emitMemory(value) { memoryState = value; for (const listener of listeners) listener(value); },
    setFoundationReadHook(value) { foundationReadHook = value; }, setHostChat(value) { hostChat = value; }, setMainGenerationActive(value) { mainGenerationActive = value; if (!value) runtime.wakeAutomaticMaintenance(); }, async seedSelectedWithoutProgress(entityIds) {
      const timestamp = '2026-09-06T00:00:00.000Z';
      db.records.set(`chat-${identity.chatId}/${PEOPLE_WORKSPACE_RECORD_ID}`, { revision: 1, data: {
        schemaVersion: 3, kind: 'qqj-v3-people-workspace', chatId: identity.chatId, selectedEntityIds: Array.isArray(entityIds) ? entityIds : [entityIds],
        personOrderEntityIds: [], profilesByEntityId: {}, avatarsByEntityId: {}, identityRedirectsByEntityId: {}, deletedEntityIds: [],
        profileMaterialProgressByEntityId: {}, createdAt: timestamp, updatedAt: timestamp,
      } });
      await runtime.refresh({ refreshMemory: false });
    }, async markProfileInitialized(entityIds, { material = true, profileExists = true } = {}) {
      const record = db.records.get(`chat-${identity.chatId}/${PEOPLE_WORKSPACE_RECORD_ID}`);
      for (const entityId of Array.isArray(entityIds) ? entityIds : [entityIds]) {
        record.data.profileMaterialProgressByEntityId[entityId] = {
          processedHistoryCount: 0, materialSignature: 'people-material-v1:2:0000000000000000',
          contextSignature: 'people-material-v1:2:0000000000000000', updatedAt: '2026-09-06T00:00:00.000Z',
        };
        if (!profileExists) { delete record.data.profilesByEntityId[entityId]; continue; }
        const previous = record.data.profilesByEntityId[entityId] ?? {};
        const profile = Object.fromEntries(PEOPLE_PROFILE_FIELDS.map(field => [field, previous[field] ?? '']));
        profile.entityId = entityId; profile.name ||= '仅有姓名'; profile.aliases ||= '仅有别名';
        if (material && !PEOPLE_PROFILE_FIELDS.slice(2).some(field => String(profile[field]).trim())) profile.notes = '已有基础资料';
        if (!material) for (const field of PEOPLE_PROFILE_FIELDS.slice(2)) profile[field] = '';
        record.data.profilesByEntityId[entityId] = { ...profile, manualFields: previous.manualFields ?? [], source: previous.source ?? 'generated',
          createdAt: previous.createdAt ?? '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z' };
      }
      record.revision += 1; runtime.invalidate(); await runtime.refresh({ refreshMemory: false });
    }, fixedGraphReads, releasedGraphViews, get identity() { return identity; }, setIdentity(value) { targetGraphs.set(identity.chatId, reachable); identity = value; }, get reachable() { return reachable; }, setReachable(value) { reachable = value; targetGraphs.set(identity.chatId, value); }, setFoundationState(value) { foundationState = value; },
    notifyFoundation() { for (const listener of foundationListeners) listener({ status: 'ready', chatId: identity.chatId }); },
    get memoryState() { return memoryState; }, setMemoryState(value, notify = true) { memoryState = value; if (notify) for (const listener of listeners) listener(memoryState); },
    notifyMemory() { for (const listener of listeners) listener(memoryState); }, setPrequel(value) { currentPrequel = value; }, get memoryRefreshes() { return memoryRefreshes; } };
}

async function waitFor(check, message = '等待后台人物整理超时') {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(typeof message === 'function' ? message() : message);
}

function profileHistory(request) {
  const person = request.people[0];
  if (person.history) return person.history;
  const sources = new Map();
  for (const part of person.sourceFragments.filter(item => item.kind === 'history')) {
    const parts = sources.get(part.sourceIndex) ?? []; parts.push(part); sources.set(part.sourceIndex, parts);
  }
  return [...sources.values()].map(parts => JSON.parse(parts.sort((a, b) => a.part - b.part).map(part => part.content).join('')));
}

test('人物取材：首次空档只发送已存事实和去重原句，保留不同引用含义与缺引用事实', async () => {
  let request, calls = 0;
  const h = harness({ generate: async options => {
    calls++; request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', occupation: '馆员' }] } };
  } });
  const [target, other] = h.peopleEntities, floorId = ids[8], quote = '人物1仔细核对了每一本馆藏。';
  const ref = { floorId, anchorId: null, quotedText: quote, occurrence: 1, evidenceMode: 'witnessed', supports: '核对馆藏', sourceEntityId: null };
  const memory = { floorId, recordStatus: 'active', sourceCanonicalContent: `${quote}不应再发送的整楼过场原文。`,
    summary: { effectiveSource: 'user', aiText: '旧摘要', userText: '用户确认的人物1整理馆藏。' },
    participants: [{ entityId: target.id, evidenceRefs: [ref] }],
    actions: [{ actorEntityId: target.id, targetEntityIds: [], action: '核对馆藏', completion: 'completed', result: null, evidenceRefs: [ref] }],
    observations: [{ subjectEntityId: target.id, kind: 'other', description: '做事细致', evidenceRefs: [{ ...ref, evidenceMode: 'interpretation', supports: '可能做事细致', sourceEntityId: other.id }] }],
    privateCognition: [{ ownerEntityId: other.id, kind: 'thought', content: '不应发给目标的他人内心', evidenceRefs: [ref] }],
    openLoops: [{ ownerEntityIds: [target.id], description: '下周归还目录', evidenceRefs: [] }],
    sourceVariableReference: { schema: { type: 'object', properties: {} }, stat_data: { 记录: 1 }, display_data: { 记录: 1 } } };
  h.setReachable({ ...h.reachable, floors: [{ id: floorId, assistantSeq: 1 }], floorMemories: [memory] });
  const original = JSON.stringify(memory);
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();
  assert.equal(calls, 1); const [entry] = profileHistory(request);
  assert.equal(Object.hasOwn(entry, 'storyContent'), false, '完整建档不再按参与记录发送整楼原文');
  assert.equal(entry.summary, '用户确认的人物1整理馆藏。');
  assert.equal(entry.summarySource, 'user');
  assert.deepEqual(entry.sources, [{ sourceFloor: 1, sourceType: 'assistant', quotedText: quote }]);
  assert.deepEqual(entry.facts.actions[0].evidence, [{ sourceIndex: 1, occurrence: 1, evidenceMode: 'witnessed', supports: '核对馆藏', sourceEntityId: null }]);
  assert.deepEqual(entry.facts.observations[0].evidence, [{ sourceIndex: 1, occurrence: 1, evidenceMode: 'interpretation', supports: '可能做事细致', sourceEntityId: other.id }]);
  assert.deepEqual(entry.participantEvidence, entry.facts.actions[0].evidence);
  assert.equal(request.people[0].entityId, target.id);
  assert.deepEqual(request.people[0].sourceEntityNames, { [other.id]: '人物2' }, '模型能把引用来源对到另一人物，不把推断归给目标');
  assert.deepEqual(entry.facts.openLoops, [{ description: '下周归还目录' }]);
  assert.deepEqual(entry.auxiliaryStateSnapshot, { stat_data: { 记录: 1 } });
  assert.equal(JSON.stringify(request).includes('不应发给目标的他人内心'), false);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].occupation, '馆员');
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].hair, '', '首次空档未知字段不编造');
  assert.equal(JSON.stringify(memory), original, '投影不改原记忆或变量');
});

test('人物取材：聚合原句保成员楼及user来源，人工载体依明确知情归属且抑制不吞人工接管', async () => {
  let request;
  const h = harness({ generate: async options => {
    request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', notes: '已核对的资料' }] } };
  } });
  const [target, other, author] = h.peopleEntities, first = ids[8], last = ids[9];
  const quote = '这只是来访者转述的职业。';
  h.setReachable({ ...h.reachable, floors: [{ id: first, assistantSeq: 1 }, { id: last, assistantSeq: 2 }], floorMemories: [{
    floorId: last, sourceFloorIds: [first, last], recordStatus: 'active', sourceCanonicalContent: '不发送聚合全文',
    summary: { effectiveSource: 'ai', aiText: '聚合两楼摘要' }, participants: [{ entityId: target.id }],
    informationTransfers: [{ fromEntityId: other.id, toEntityIds: [target.id], claimText: '转述某人的职业', channel: 'told',
      evidenceRefs: [{ floorId: first, anchorId: null, quotedText: quote, occurrence: 2, sourceType: 'precedingUser', sourceSnapshotIndex: 1,
        evidenceMode: 'reported', supports: '只是转述', sourceEntityId: other.id }] }],
    exactAnchors: [
      { anchorId: 'auto-deleted', speakerEntityId: target.id, exactText: '已抑制自动关键原文', occurrence: 1, kind: 'wording', whyPreserve: '旧自动', sourceFloorId: first },
      { anchorId: 'manual-replaced', manual: true, carrier: '手写信', knownEntityIds: [target.id], speakerEntityId: null,
        exactText: '信中明确谈的是另一位人物。', occurrence: 1, kind: 'other', whyPreserve: '用户保留', sourceFloorId: first },
      { anchorId: 'other-manual', manual: true, carrier: '他人便笺', knownEntityIds: [other.id], speakerEntityId: null,
        exactText: '没有目标知情归属的载体', occurrence: 1, kind: 'other', whyPreserve: '他人保留', sourceFloorId: last },
      { anchorId: 'known-author', manual: true, carrier: '署名便笺', knownEntityIds: [target.id], speakerEntityId: author.id,
        exactText: '署名者写下自己的职业。', occurrence: 1, kind: 'other', whyPreserve: '署名资料', sourceFloorId: first },
    ], suppressedExactAnchorIds: ['auto-deleted', 'manual-replaced'],
  }] });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.regenerateProfile(target.id);
  const [entry] = profileHistory(request);
  assert.ok(Array.isArray(entry.sources), '实际请求必须提供现成原句表');
  assert.deepEqual(entry.sources[0], { sourceFloor: 1, sourceType: 'precedingUser', sourceSnapshotIndex: 1, quotedText: quote });
  assert.deepEqual(entry.facts.informationTransfers[0].evidence, [{ sourceIndex: 1, occurrence: 2, evidenceMode: 'reported', supports: '只是转述', sourceEntityId: other.id }]);
  assert.deepEqual(entry.sources[1], { sourceFloor: 1, manual: true, carrier: '手写信', knownEntityIds: [target.id], quotedText: '信中明确谈的是另一位人物。' });
  assert.equal(entry.facts.exactAnchors[0].sourceIndex, 2);
  assert.equal(JSON.stringify(entry).includes('已抑制自动关键原文'), false);
  assert.equal(JSON.stringify(entry).includes('没有目标知情归属的载体'), false);
  assert.equal(Object.hasOwn(entry.sources[1], 'sourceType'), false, '人工修改原文不伪造为逐字assistant来源');
  assert.deepEqual(request.people[0].sourceEntityNames, { [other.id]: other.displayName, [target.id]: target.displayName, [author.id]: author.displayName });
});

test('人物取材：重整以旧AI作底稿，未覆盖字段保留、明确空值清除且在途人工空值优先', async () => {
  let request, release, markStarted, calls = 0;
  const started = new Promise(resolve => { markStarted = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  const h = harness({ generate: async options => {
    calls++; request = JSON.parse(options.taskMessages[0].content); markStarted(); return response;
  } });
  const target = h.peopleEntities[0];
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { name: '人物1', hair: '深棕短发', occupation: '旧职业', height: '171厘米', birthday: '旧生日', notes: '人工旧笔记' }, { manualFields: ['notes'] });
  const running = h.runtime.regenerateProfile(target.id); await started;
  await h.runtime.saveProfile(target.id, { notes: '', birthday: '人工确认生日' }, { manualFields: ['notes', 'birthday'] });
  release({ jsonData: { profiles: [{ personKey: 'person-1', occupation: '新职业', height: '', birthday: '模型生日', notes: '模型笔记' }] } });
  await running;
  assert.equal(calls, 1);
  assert.equal(request.people[0].existingProfile.hair, '深棕短发', '待核底稿保留原已知细节供模型纠错');
  const saved = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(saved.hair, '深棕短发'); assert.equal(saved.occupation, '新职业'); assert.equal(saved.height, '');
  assert.equal(saved.notes, ''); assert.equal(saved.birthday, '人工确认生日');
  assert.ok(saved.manualFields.includes('notes')); assert.ok(saved.manualFields.includes('birthday'));
});

test('别名审理：完整重整替代累计旧称且空全集保主名，普通编辑与复制合并保留来源标记', async () => {
  for (const aliases of [['稳定称谓'], []]) {
    const h = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'person-1', aliases, occupation: '馆员' }] } }) });
    const [target, other] = h.peopleEntities;
    const beforeReview = '2026-09-01T10:00:00Z';
    h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, entity(ids[8], '累计临时称呼', { status: 'merged', mergedIntoEntityId: target.id, createdAt: beforeReview })] });
    await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
    await h.runtime.saveProfile(target.id, { name: target.displayName, aliases: '旧AI杂称', notes: '旧资料' }, { manualFields: [] });
    await h.runtime.regenerateProfile(target.id);
    let state = h.runtime.getState(), profile = state.profilesByEntityId[target.id];
    assert.equal(profile.aliasesComplete, true, '只有模型合法完整清单成为已审别名');
    assert.equal(profile.aliasesReviewedThrough, Date.parse(beforeReview));
    assert.equal(profile.aliases, aliases.join('、'));
    assert.ok(!profile.manualFields.includes('aliases'), 'AI审理不得冒用人工字段');
    assert.deepEqual(state.people.find(person => person.entityId === target.id).aliases, aliases);
    const directory = buildEntityIdentityDirectory({ entities: h.reachable.entities, identityProjection: normalizeIdentityProjection(state) });
    assert.deepEqual(directory.find(person => person.entityId === target.id).labels, [target.displayName, ...aliases]);
    await h.runtime.saveProfile(target.id, { notes: '改了其它字段' }, { manualFields: ['notes'] });
    await h.runtime.refresh({ refreshMemory: false });
    state = h.runtime.getState(); assert.equal(state.profilesByEntityId[target.id].aliasesComplete, true);
    assert.deepEqual(state.people.find(person => person.entityId === target.id).aliases, aliases);
    const store = createPeopleWorkspaceStore({ client: h.db.client }), destination = { ...h.identity, chatId: CHAT_B };
    await copyLatestPeople({ peopleStore: store, sourceIdentity: h.identity, targetIdentity: destination, entities: h.peopleEntities, now: '2026-10-24T00:00:00.000Z' });
    assert.equal((await store.read(destination)).data.profilesByEntityId[target.id].aliasesComplete, true);
    assert.equal((await store.read(destination)).data.profilesByEntityId[target.id].aliasesReviewedThrough, Date.parse(beforeReview));
    const source = await store.read(h.identity);
    const snapshot = await store.putSnapshot(destination, { sourceChatId: h.identity.chatId, sourceRevision: source.revision, workspace: source.data });
    assert.equal((await store.readSnapshot(destination, snapshot.id)).data.workspace.profilesByEntityId[target.id].aliasesComplete, true);
    await h.runtime.mergePeople(target.id, other.id, 'source');
    state = h.runtime.getState();
    assert.equal(state.profilesByEntityId[other.id].aliasesComplete, true);
    assert.equal(state.profilesByEntityId[other.id].aliasesReviewedThrough, Date.parse(state.profilesByEntityId[other.id].updatedAt));
    assert.deepEqual(state.people.find(person => person.entityId === other.id).aliases, aliases);
  }
});

test('别名审理：遗漏或坏别名保旧而其它资料照常保存，旧档不自动升级', async () => {
  for (const returned of [{ notes: '本次可用资料' }, { notes: '本次可用资料', aliases: 42 }]) {
    const h = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'person-1', ...returned }] } }) });
    const target = h.peopleEntities[0]; await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
    await h.runtime.saveProfile(target.id, { aliases: '旧AI别名', notes: '旧资料' }, { manualFields: [] });
    const state = await h.runtime.regenerateProfile(target.id), profile = state.profilesByEntityId[target.id];
    assert.equal(profile.aliases, '旧AI别名'); assert.equal(profile.notes, '本次可用资料');
    assert.equal(profile.aliasesComplete, undefined);
    assert.equal(state.lastGenerationReport.saved, 1); assert.equal(state.lastGenerationReport.aliasesNotUpdated, 1);
    assert.deepEqual(state.people.find(person => person.entityId === target.id).aliases, [target.displayName + '别名']);
  }
});

test('别名审理：与旧档同值的合法全集仍确认权威，未改字段不再回灌实体杂称', async () => {
  const h = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'person-1', aliases: ['稳定称谓'] }] } }) });
  const target = h.peopleEntities[0];
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { aliases: '稳定称谓', notes: '已有资料' }, { manualFields: [] });
  const revision = h.runtime.getState().revision;
  await h.runtime.regenerateProfile(target.id);
  const state = h.runtime.getState();
  assert.ok(state.revision > revision);
  assert.equal(state.profilesByEntityId[target.id].aliasesComplete, true);
  assert.deepEqual(state.people.find(person => person.entityId === target.id).aliases, ['稳定称谓']);
});

test('别名审理：已审名单十楼只补稳定新增，空值无更新且人工空名单优先', async () => {
  let calls = 0;
  const h = harness({ generate: async options => {
    calls++; const request = JSON.parse(options.taskMessages[0].content);
    if (calls > 1) { assert.equal(request.recentFloors.length, 10); assert.ok(request.recentFloors.reduce((n, floor) => n + floor.content.length, 0) <= 19000); }
    return { jsonData: { profiles: [{ personKey: 'person-1', aliases: calls === 1 ? ['稳定旧称'] : calls === 2 ? ['新增稳定称'] : calls === 3 ? [] : ['不得覆盖人工'], occupation: '馆员' }] } };
  } });
  const target = h.peopleEntities[0]; await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.regenerateProfile(target.id);
  h.setMainGenerationActive(false);
  const publish = count => {
    h.setReachable({ ...h.reachable, floors: Array.from({ length: count }, (_, index) => ({ id: `${String(index + 1).padStart(8, '0')}-5555-4555-8555-${String(index + 1).padStart(12, '0')}`, assistantSeq: index + 1, content: { canonicalContent: `馆员归档第${index}页。` } })), floorMemories: [] });
    h.notifyFoundation();
  };
  publish(10); await waitFor(() => calls === 2 && h.runtime.getState().active === null);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].aliases, '稳定旧称、新增稳定称');
  assert.deepEqual(h.runtime.getState().people.find(person => person.entityId === target.id).aliases, ['稳定旧称', '新增稳定称']);
  publish(20); await waitFor(() => calls === 3 && h.runtime.getState().active === null);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].aliases, '稳定旧称、新增稳定称');
  await h.runtime.saveProfile(target.id, { aliases: '' }, { manualFields: ['aliases'] });
  publish(30); await waitFor(() => calls === 4 && h.runtime.getState().active === null);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].aliases, '');
  assert.deepEqual(h.runtime.getState().people.find(person => person.entityId === target.id).aliases, []);
});

test('别名审理：旧档按完整取材进度承接新称，尊重前缀、人工清空和合并选边', () => {
  const target = entity(ids[0], '林安', { firstSeenFloorId: ids[10] });
  const merged = (index, name, day, owner = target.id) => entity(ids[index], name, {
    firstSeenFloorId: ids[10 + day], status: 'merged', mergedIntoEntityId: owner, aliases: [],
    createdAt: `2026-09-0${day}T00:00:00Z`,
  });
  const entities = [target, merged(1, '旧称', 1), merged(2, '小林', 3), merged(3, '小林', 4),
    merged(4, '旧称', 4), merged(5, '林安别名', 4), merged(6, '另一人的称谓', 4, ids[7]), entity(ids[7], '另一人')];
  const profile = { aliases: '已审', aliasesComplete: true, manualFields: [], updatedAt: '2026-09-06T00:00:00Z' };
  const workspace = { profilesByEntityId: { [target.id]: profile }, identityRedirectsByEntityId: { [ids[7]]: target.id },
    profileMaterialProgressByEntityId: { [target.id]: { updatedAt: '2026-09-02T00:00:00Z' } } };
  const aliases = (identityProjection, floorIds) => buildEntityIdentityDirectory({ entities, identityProjection, floorIds })[0].aliases;
  const projection = normalizeIdentityProjection(workspace);
  assert.deepEqual(aliases(projection), ['已审', '小林']);
  assert.deepEqual(aliases(projection, new Set([ids[10], ids[11]])), ['已审']);
  assert.deepEqual(aliases({ ...workspace, profileMaterialProgressByEntityId: {} }), ['已审']);
  assert.deepEqual(aliases({ ...projection, manualAliasesByEntityId: { [target.id]: [] } }), []);
  const reviewed = normalizeIdentityProjection({ ...workspace, profilesByEntityId: { [target.id]: {
    ...profile, aliasesReviewedThrough: Date.parse('2026-09-03T00:00:00Z'),
  } } });
  assert.deepEqual(aliases(reviewed), ['已审']);
  assert.notEqual(reuseIdentityProjection(projection, reviewed), projection);
  assert.notEqual(storyIdentityKey(projection), storyIdentityKey(reviewed));
});

test('别名审理：整理只覆盖取材时已见的别名，编辑和漏返保留原范围', async () => {
  let h, complete = true;
  h = harness({ generate: async () => {
    if (complete) h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, entity(ids[8], '林先生', {
      aliases: [], status: 'merged', mergedIntoEntityId: ids[0], createdAt: '2026-09-05T00:00:00Z',
    })] });
    return { jsonData: { profiles: [{ personKey: 'person-1', ...(complete ? { aliases: [] } : {}), occupation: '馆员' }] } };
  } });
  const id = ids[0];
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]);
  await h.runtime.regenerateProfile(id);
  const check = () => {
    assert.equal(h.runtime.getState().profilesByEntityId[id].aliasesReviewedThrough, 0);
    assert.deepEqual(h.runtime.getState().people.find(person => person.entityId === id).aliases, ['林先生']);
  };
  check();
  await h.runtime.saveProfile(id, { notes: '人工补记' }, { manualFields: ['notes'] });
  check();
  complete = false;
  await h.runtime.regenerateProfile(id);
  check();
});

test('别名审理：共用投影区分人工和AI全集并正确复用，主名同名人物保持独立', () => {
  const [a, b] = [entity(ids[0], '同名'), entity(ids[1], '同名')];
  const projection = normalizeIdentityProjection({ profilesByEntityId: { [a.id]: { aliases: '', aliasesComplete: true, manualFields: [] } } });
  assert.deepEqual(projection.reviewedAliasesByEntityId, { [a.id]: [] });
  const directory = buildEntityIdentityDirectory({ entities: [a, b], identityProjection: projection });
  assert.equal(directory.length, 2); assert.deepEqual(directory[0].aliases, []); assert.deepEqual(directory[1].aliases, ['同名别名']);
  const changed = normalizeIdentityProjection({ reviewedAliasesByEntityId: { [a.id]: ['稳定新称'] } });
  assert.notEqual(reuseIdentityProjection(projection, changed), projection);
  assert.equal(reuseIdentityProjection(changed, { reviewedAliasesByEntityId: { [a.id]: ['稳定新称'] } }), changed);
  const manual = normalizeIdentityProjection({ ...changed, manualAliasesByEntityId: { [a.id]: [] } });
  assert.deepEqual(buildEntityIdentityDirectory({ entities: [a], identityProjection: manual })[0].aliases, []);
});

test('人物姓名：人工宏姓名用于标题、整理与世界书，历史主名只作标签并仍匹配旧头像库', async () => {
  let request;
  const generator = createAvatarGenerator({ apiProvider: () => ({ apiVersion: 1, getBackendStatus: () => ({ configured: true }),
    getCharacters: () => ({ characters: [{ name: '人物1', tag: 'neutral appearance' }] }), generate: async () => { throw new Error('本例不生图'); } }) });
  const h = harness({ avatarGenerator: generator, sourceCandidates: [
    { id: 'current-name', kind: 'worldbook', world: '资料', label: '阿澄新名', entryLabel: '阿澄新名', primaryKeys: ['阿澄新名'], content: '阿澄新名担任馆员。' },
    { id: 'original-name', kind: 'worldbook', world: '资料', label: '人物1', entryLabel: '人物1', primaryKeys: ['人物1'], content: '原正式名对应的经历。' },
    { id: 'old-alias', kind: 'worldbook', world: '资料', label: '临时杂称', entryLabel: '临时杂称', primaryKeys: ['临时杂称'], content: '已清掉旧称的条目。' },
    { id: 'unrelated', kind: 'worldbook', world: '资料', label: '另一人', entryLabel: '另一人', primaryKeys: ['另一人'], content: '另一人负责修船。' },
  ], generate: async options => { request = JSON.parse(options.taskMessages[0].content); return { jsonData: { profiles: [{ personKey: 'person-1', aliases: [], occupation: '馆员' }] } }; } });
  const target = h.peopleEntities[0];
  target.aliases.push({ name: '临时杂称' });
  h.setReachable({ ...h.reachable, baseline: { ...h.reachable.baseline, userPersona: { name: '阿澄' } } });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { name: '{{user}}新名', aliases: '', notes: '已有资料' }, { manualFields: ['name', 'aliases'] });
  await h.runtime.regenerateProfile(target.id);
  assert.equal(request.people[0].currentName, '阿澄新名');
  const person = h.runtime.getState().people.find(item => item.entityId === target.id);
  assert.equal(person.displayName, '阿澄新名'); assert.equal(person.entityDisplayName, '人物1'); assert.deepEqual(person.aliases, []);
  const world = request.people[0].sourceFragments.filter(item => item.kind === 'allowedWorldInfo').map(item => item.content).join('');
  assert.equal(world, '阿澄新名担任馆员。原正式名对应的经历。');
  const projection = deriveUserIdentityProjection({ ...h.reachable, identityProjection: h.runtime.getState() });
  const directory = buildEntityIdentityDirectory({ entities: h.reachable.entities, identityProjection: projection });
  const entry = directory.find(item => item.entityId === target.id);
  assert.equal(entry.displayName, '阿澄新名'); assert.equal(entry.entity.displayName, '阿澄新名');
  assert.deepEqual(entry.labels, ['阿澄新名', '人物1']); assert.deepEqual(entry.aliases, []);
  assert.equal(h.runtime.prepareAvatarGeneration(target.id).selectedIndex, 0);
  assert.equal(h.reachable.entities.find(item => item.id === target.id).displayName, '人物1');
  const changed = normalizeIdentityProjection({ currentNamesByEntityId: { [target.id]: '下一名' } });
  assert.notEqual(reuseIdentityProjection(projection, changed), projection);
});

test('人物来源：人工Core保人工身份和真实楼层，不自动当成作者静态设定', async () => {
  let request;
  const h = harness({ generate: async options => { request = JSON.parse(options.taskMessages[0].content); return { jsonData: { profiles: [{ personKey: 'person-1', aliases: [], notes: '核对完成' }] } }; } });
  const target = h.peopleEntities[0], floorId = ids[8];
  h.setReachable({ ...h.reachable, floors: [{ id: floorId, assistantSeq: 1 }] });
  h.setMemoryState({ ...h.memoryState, cseSubjects: [{ subjectEntityId: target.id, core: [{ text: '人工纠正的边界', origin: 'manual', sourceFloorId: floorId }], adaptive: [], situational: [] }] });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();
  assert.deepEqual(request.people[0].cseCoreTraits, [{ text: '人工纠正的边界', source: 'manual', sourceFloor: 1 }]);
});

test('人物资料业务指导可替换且准备期仅保留固定任务合同', () => {
  const builtIn = buildPeopleProfileSystemPrompt();
  assert.match(builtIn, new RegExp(DEFAULT_PROFILE_GUIDANCE.slice(0, 20)));
  assert.match(builtIn, /人物卡和世界书属于明确设定/);
  assert.match(builtIn, /appearance 只填写无法归入细分外貌字段/); assert.match(builtIn, /不写来源说明、整理过程、核验过程/);
  assert.equal(builtIn.split(BASE_PROCESSING_PROMPT).length - 1, 0);
  const custom = buildPeopleProfileSystemPrompt('用户自定人物整理风格');
  assert.match(custom, /用户自定人物整理风格/);
  assert.doesNotMatch(custom, /人物卡和世界书属于明确设定/);
  assert.match(custom, new RegExp(PROFILE_FIXED_CONTRACT.slice(0, 16)));
  assert.match(custom, /personKey 必须逐字使用/);
  assert.match(custom, /根对象必须包含 profiles 数组/);
  assert.match(custom, /\{"profiles":\[\{"personKey":"person-1","name":"示例姓名"\}\]\}/);
  assert.match(custom, /recentFloors 是自动粗扫的清洗原文/);
  assert.match(custom, /自动粗扫每约十个新增稳定AI楼/);
  assert.match(custom, /history 提供已记录的有效 summary/);
  assert.match(custom, /不猜未提供的原文/);
  assert.match(custom, /未覆盖字段省略并保留/);
  assert.match(custom, /空字符串或空数组表示无更新/);
  assert.match(custom, /当前批可能只包含该来源的一部分/);
  assert.match(custom, /明确应删除且没有替代值/);
  assert.match(custom, /build（体型）：身体骨架、体态、比例/);
  assert.match(custom, /occupation（职业）：人物从事的职业/);
  assert.match(custom, /personality（核心性格）：跨情境较稳定/);
  assert.equal(new Set(PEOPLE_PROFILE_FIELDS).size, PEOPLE_PROFILE_FIELDS.length);
  assert.deepEqual(Object.keys(PEOPLE_PROFILE_DEFINITIONS), PEOPLE_PROFILE_FIELDS);
  assert.ok(PEOPLE_PROFILE_FIELDS.every(field => PEOPLE_PROFILE_LABELS[field] && PEOPLE_PROFILE_DEFINITIONS[field]));
  assert.equal(custom.split(BASE_PROCESSING_PROMPT).length - 1, 0);
});

test('v1/v2 人工资料与头像无损归一到 v3，只有旧人工六字段获得保护', () => {
  const profile = source => ({ entityId: ids[0], name: '旧名', aliases: '旧别名', background: '旧背景', appearance: '旧外貌', personality: '旧性格', notes: '旧补充', source, createdAt: '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z' });
  const workspace = source => ({ schemaVersion: 1, kind: 'qqj-v3-people-workspace', chatId: CHAT_A, selectedEntityIds: [ids[0]], profilesByEntityId: { [ids[0]]: profile(source) }, createdAt: '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z' });
  const manual = validatePeopleWorkspace(workspace('manual'), CHAT_A), generated = validatePeopleWorkspace(workspace('generated'), CHAT_A);
  assert.equal(manual.schemaVersion, 3); assert.equal(manual.profilesByEntityId[ids[0]].notes, '旧补充'); assert.equal(manual.profilesByEntityId[ids[0]].gender, '');
  assert.deepEqual(manual.profilesByEntityId[ids[0]].manualFields, ['name', 'aliases', 'background', 'appearance', 'personality', 'notes']);
  assert.deepEqual(generated.profilesByEntityId[ids[0]].manualFields, []); assert.deepEqual(manual.avatarsByEntityId, {});
  const avatar = 'data:image/png;base64,AAAA';
  const v2 = validatePeopleWorkspace({ ...workspace('manual'), schemaVersion: 2, profilesByEntityId: { [ids[0]]: { ...profile('manual'), manualFields: ['notes'] } }, avatarsByEntityId: { [ids[0]]: avatar } }, CHAT_A);
  assert.equal(v2.avatarsByEntityId[ids[0]], avatar); assert.deepEqual(v2.profilesByEntityId[ids[0]].manualFields, ['notes']);
  assert.deepEqual(v2.identityRedirectsByEntityId, {}); assert.deepEqual(v2.deletedEntityIds, []); assert.deepEqual(v2.personOrderEntityIds, []);
});

test('身份成功续接可复用已准备的记忆，只读加载一次人物 workspace', async () => {
  const h = harness();
  await h.runtime.refresh({ refreshMemory: false });
  assert.equal(h.memoryRefreshes, 0, '人物续接不得重复刷新刚准备完成的记忆');
  assert.equal(h.db.calls.filter(call => call[0] === 'get' && call[2] === PEOPLE_WORKSPACE_RECORD_ID).length, 1);
  assert.equal(h.runtime.getState().status, 'ready');
});

test('人物工作区复用 memory 通知携带的同次状态，不在订阅回调重复读取完整状态', async () => {
  const h = harness();
  await h.runtime.refresh({ refreshMemory: false });
  const beforeReads = h.memoryStateReads();
  h.emitMemory({ baselineId: 'baseline-a', currentStateId: 'state-notification', currentStateFingerprint: 'fingerprint-notification',
    cseSubjects: [{ subjectEntityId: ids[0], core: [{ text: '通知中的新状态', origin: 'delta', sourceFloorId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }], adaptive: [], situational: [] }] });
  assert.equal(h.memoryStateReads(), beforeReads, 'subscriber 直接消费 memoryRuntime 提供的 snapshot');
  assert.equal(h.runtime.getState().people.find(person => person.entityId === ids[0]).cse.core[0].text, '通知中的新状态');
});

test('记忆纯处理阶段通知不重扫3901条人物参与记录，处理完成仍更新CSE人物资料', async () => {
  const h = harness();
  const personId = h.peopleEntities[0].id;
  let visits = 0;
  const floorMemories = new Proxy(Array.from({ length: 3901 }, (_, index) => ({
    recordStatus: 'active', floorId: `floor-${index}`, participants: [{ entityId: personId }],
  })), {
    get(target, property, receiver) {
      if (property !== Symbol.iterator) return Reflect.get(target, property, receiver);
      return function* () { for (const item of target) { visits += 1; yield item; } };
    },
  });
  h.setMemoryState({ baselineId: 'baseline-1', currentStateId: 'state-1', currentStateFingerprint: 'fingerprint-1', cseSubjects: h.memoryState.cseSubjects }, false);
  h.setReachable({ ...h.reachable, floorMemories });
  await h.runtime.refresh({ refreshMemory: false });
  assert.equal(h.runtime.getState().people.find(person => person.entityId === personId).appearanceCount, 3901);
  const afterProjection = visits;
  h.setMemoryState({ baselineId: 'baseline-1', currentStateId: 'state-1', currentStateFingerprint: 'fingerprint-1',
    memoryWorkBusy: true, activeExtraction: { floorId: 'floor-3901', phase: 'extracting' }, cseSubjects: h.memoryState.cseSubjects });
  assert.equal(visits, afterProjection, '提取阶段只改变处理状态，不重复计算参与次数');
  const changedCse = [
    { subjectEntityId: personId, core: [{ text: '新CSE事实', origin: 'delta', sourceFloorId: 'floor-3901' }], adaptive: [], situational: [] },
  ];
  h.setMemoryState({ baselineId: 'baseline-1', currentStateId: 'state-2', currentStateFingerprint: 'fingerprint-2',
    memoryWorkBusy: true, activeExtraction: { floorId: 'floor-3901', phase: 'committing' }, cseSubjects: changedCse });
  assert.equal(visits, afterProjection + 3901, '最终业务数据通知按一次完整候选投影更新');
  assert.equal(h.runtime.getState().people.find(person => person.entityId === personId).cse.core[0].text, '新CSE事实');
  const afterChangedCse = visits;
  h.setMemoryState({ baselineId: 'baseline-1', currentStateId: 'state-2', currentStateFingerprint: 'fingerprint-2',
    memoryWorkBusy: false, activeExtraction: null, cseSubjects: changedCse });
  assert.equal(visits, afterChangedCse, '相同稳定CSE指纹的结束通知不重复投影');
});

test('ready checkpoint 刷新只移出失联旧 ID，保留同名新人物选择与旧档案', async () => {
  const oldId = ids[0], newId = ids[1], otherId = ids[2];
  const h = harness();
  const oldPerson = entity(oldId, '同名人物'), newPerson = entity(newId, '同名人物'), otherPerson = entity(otherId, '未选人物');
  h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, oldPerson, newPerson, otherPerson] });
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([oldId, newId]);
  await h.runtime.saveProfile(oldId, { name: '旧档生日：旧日期' });
  await h.runtime.saveProfile(newId, { name: '新档生日：新日期' });
  await h.runtime.saveProfile(otherId, { name: '未选人物生日：有效日期' });
  const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: 'checkpoint-2', narrativeGeneration: 'generation-1' };
  h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), root,
    checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
  h.setFoundationState({ status: 'ready', foundationStatus: 'ready', chatId: CHAT_A, activeRun: null, pending: null });
  const refreshed = await h.runtime.refresh({ refreshMemory: false });
  assert.deepEqual(refreshed.selectedEntityIds, [newId]);
  assert.equal(refreshed.profilesByEntityId[oldId].name, '旧档生日：旧日期', '失联人物资料仍保留供用户处理');
  assert.equal(refreshed.profilesByEntityId[newId].name, '新档生日：新日期');
  const annual = projectAnnualPeople(h.reachable, refreshed);
  assert.deepEqual(annual.map(person => person.entityId).sort(), [newId, otherId].sort(), '年度来源包括当前有效但未选人物，排除旧 ID');
});

test('pending 尾楼期间只清除来源楼已被确认替换的失联选择', async () => {
  const oldId = ids[0], newId = ids[1], oldFloorId = ids[4], replacementFloorId = ids[5], pendingFloorId = ids[6];
  const anchor = (floorId, chatId = CHAT_A) => ({ is_user: false, mes: '合成测试消息', extra: { qianqianjie_floor: { schemaVersion: 1, chatId, floorId } } });
  for (const { label, sourceAvailable, oldAnchorInPending, replacementAnchorValid, shouldPrune } of [
    { label: '确认前缀同位置已有新楼锚且全聊天无旧锚', sourceAvailable: true, oldAnchorInPending: false, replacementAnchorValid: true, shouldPrune: true },
    { label: '旧来源楼移到待处理尾部', sourceAvailable: true, oldAnchorInPending: true, replacementAnchorValid: true, shouldPrune: false },
    { label: '旧人物或来源楼记录缺失', sourceAvailable: false, oldAnchorInPending: false, replacementAnchorValid: true, shouldPrune: false },
    { label: '替换位置没有可靠有效锚', sourceAvailable: true, oldAnchorInPending: false, replacementAnchorValid: false, shouldPrune: false },
  ]) {
    const h = harness();
    const oldPerson = entity(oldId, '旧人物', { firstSeenFloorId: oldFloorId });
    const newPerson = entity(newId, '新人物', { firstSeenFloorId: replacementFloorId });
    h.setReachable({ ...h.reachable, entities: [...h.reachable.entities.filter(item => ![oldId, newId].includes(item.id)), oldPerson, newPerson] });
    await h.runtime.refresh({ refreshMemory: false });
    await h.runtime.setSelectedEntityIds([oldId, newId]);
    await h.runtime.saveProfile(oldId, { name: '仍保留的旧档生日' });
    const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: `pending-${label}`, narrativeGeneration: 'generation-1' };
    const replacement = { id: replacementFloorId, hostLocator: { messageIndex: 4 }, assistantSeq: 5 };
    h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), floors: [replacement],
      root, checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
    h.setFoundationState({ status: 'ready', foundationStatus: 'ready', activeRun: null, pending: { floorId: pendingFloorId }, chatId: CHAT_A });
    const currentReplacement = replacementAnchorValid ? anchor(replacementFloorId) : { is_user: false, mes: '无效锚', extra: { qianqianjie_floor: { schemaVersion: 9, chatId: CHAT_A, floorId: replacementFloorId } } };
    h.setHostChat([{}, {}, {}, {}, currentReplacement, {}, oldAnchorInPending ? anchor(oldFloorId) : { is_user: false, mes: '待处理尾楼' }]);
    if (sourceAvailable) {
      h.foundationRecords.set(`entity/${oldId}`, { id: oldId, chatId: CHAT_A, entityType: 'person', firstSeenFloorId: oldFloorId, recordStatus: 'active' });
      h.foundationRecords.set(`floor/${oldFloorId}`, { id: oldFloorId, chatId: CHAT_A, hostLocator: { messageIndex: 4 } });
    }
    const state = await h.runtime.refresh({ refreshMemory: false });
    assert.deepEqual(state.selectedEntityIds, shouldPrune ? [newId] : [oldId, newId], label);
    assert.equal(state.profilesByEntityId[oldId].name, '仍保留的旧档生日', '清选择不删除旧人物资料');
  }
});

test('pending 楼层来源读取期间 root/head 改变时不清旧人物选择', async () => {
  const oldId = ids[0], newId = ids[1], oldFloorId = ids[4], replacementFloorId = ids[5], h = harness();
  const anchor = floorId => ({ is_user: false, mes: '合成测试消息', extra: { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT_A, floorId } } });
  const oldPerson = entity(oldId, '旧人物', { firstSeenFloorId: oldFloorId });
  const newPerson = entity(newId, '新人物', { firstSeenFloorId: replacementFloorId });
  h.setReachable({ ...h.reachable, entities: [...h.reachable.entities.filter(item => ![oldId, newId].includes(item.id)), oldPerson, newPerson] });
  await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([oldId, newId]);
  const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: 'pending-before-read', narrativeGeneration: 'generation-1' };
  h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), floors: [{ id: replacementFloorId, hostLocator: { messageIndex: 4 } }],
    root, checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
  h.setFoundationState({ status: 'ready', foundationStatus: 'ready', activeRun: null, pending: { floorId: ids[6] }, chatId: CHAT_A });
  h.setHostChat([{}, {}, {}, {}, anchor(replacementFloorId), {}, { is_user: false, mes: '待处理尾楼' }]);
  h.foundationRecords.set(`entity/${oldId}`, { id: oldId, chatId: CHAT_A, entityType: 'person', firstSeenFloorId: oldFloorId, recordStatus: 'active' });
  h.foundationRecords.set(`floor/${oldFloorId}`, { id: oldFloorId, chatId: CHAT_A, hostLocator: { messageIndex: 4 } });
  h.setFoundationReadHook(async type => {
    if (type !== 'floor') return;
    const changedRoot = { ...root, headCheckpointId: 'pending-after-read' };
    h.setReachable({ ...h.reachable, root: changedRoot, checkpoint: { id: changedRoot.headCheckpointId, capabilities: { foundationReady: true } } });
  });
  const state = await h.runtime.refresh({ refreshMemory: false });
  assert.deepEqual(state.selectedEntityIds, [oldId, newId], '根或 head 变化后应放弃旧证据');
});

test('workspace CAS 重读期间出现 pending 且 root/head 不变时不按无 pending 路径清选择', async () => {
  const oldId = ids[0], newId = ids[1], h = harness();
  h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.map(item => item.id === oldId
    ? entity(oldId, '待处理尾楼人物') : item), root: { status: 'ready', chatId: CHAT_A, headCheckpointId: 'same-head', narrativeGeneration: 'generation-1' },
    checkpoint: { id: 'same-head', capabilities: { foundationReady: true } } });
  h.setFoundationState({ status: 'ready', foundationStatus: 'ready', activeRun: null, pending: null, chatId: CHAT_A });
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([oldId, newId]);
  h.setReachable({ ...h.reachable, entities: h.reachable.entities.filter(item => item.id !== oldId) });
  let reads = 0;
  h.db.hooks.beforeGet = async (collection, key) => {
    if (key !== PEOPLE_WORKSPACE_RECORD_ID || ++reads !== 2) return;
    h.setFoundationState({ status: 'ready', foundationStatus: 'ready', activeRun: null, pending: { floorId: ids[7] }, chatId: CHAT_A });
  };
  const state = await h.runtime.refresh({ refreshMemory: false });
  assert.equal(h.reachable.root.headCheckpointId, 'same-head');
  assert.ok(h.runtime.getState().selectedEntityIds.includes(oldId), 'pending 在异步 workspace 重读期间出现，旧清理必须放弃');
  assert.deepEqual(state.selectedEntityIds, [oldId, newId]);
});

test('foundation 非 ready、运行中、待确认或 root/head 不一致时不清理人物选择', async () => {
  const unsafeStates = [
    { label: '运行中', state: { status: 'running', foundationStatus: 'ready', activeRun: { id: 'run' }, pending: null, chatId: CHAT_A } },
    { label: '状态过期', state: { status: 'stale', foundationStatus: 'ready', activeRun: null, pending: null, chatId: CHAT_A } },
    { label: '待人工核对', state: { status: 'needsReview', foundationStatus: 'ready', activeRun: null, pending: null, chatId: CHAT_A } },
    { label: '有待确认楼层', state: { status: 'ready', foundationStatus: 'ready', activeRun: null, pending: { floorId: ids[3] }, chatId: CHAT_A } },
    { label: '读取错误', state: { status: 'ready', foundationStatus: 'error', activeRun: null, pending: null, chatId: CHAT_A } },
    { label: 'foundation 属于另一聊天', state: { status: 'ready', foundationStatus: 'ready', activeRun: null, pending: null, chatId: CHAT_B } },
  ];
  for (const { label, state } of unsafeStates) {
    const oldId = ids[0], newId = ids[1];
    const h = harness();
    h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, entity(oldId, '同名人物'), entity(newId, '同名人物')] });
    await h.runtime.refresh({ refreshMemory: false });
    await h.runtime.setSelectedEntityIds([oldId, newId]);
    const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: 'checkpoint-2', narrativeGeneration: 'generation-1' };
    h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), root,
      checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
    h.setFoundationState(state);
    const result = await h.runtime.refresh({ refreshMemory: false });
    assert.deepEqual(result.selectedEntityIds, [oldId, newId], `${label} 时应保留选择`);
  }
});

test('workspace CAS 冲突期间保留并发加入的有效人物选择，再移除失联旧 ID', async () => {
  const oldId = ids[0], newId = ids[1], concurrentId = ids[2], h = harness();
  h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, entity(oldId, '同名人物'), entity(newId, '同名人物'), entity(concurrentId, '并发新选')] });
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([oldId, newId]);
  const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: 'checkpoint-2', narrativeGeneration: 'generation-1' };
  h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), root,
    checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
  h.setFoundationState({ status: 'ready', foundationStatus: 'ready', chatId: CHAT_A, activeRun: null, pending: null });
  let injectConflict = true;
  h.db.hooks.beforePut = async (collection, key) => {
    if (!injectConflict || key !== PEOPLE_WORKSPACE_RECORD_ID) return;
    injectConflict = false;
    const stored = h.db.records.get(`${collection}/${key}`);
    stored.revision += 1;
    stored.data.selectedEntityIds = [oldId, newId, concurrentId];
  };
  const result = await h.runtime.refresh({ refreshMemory: false });
  assert.deepEqual(result.selectedEntityIds, [newId, concurrentId]);
});

test('CAS 读取期间 root/head 改变时保留原选择', async () => {
  const oldId = ids[0], newId = ids[1], h = harness();
  h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, entity(oldId, '同名人物'), entity(newId, '同名人物')] });
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([oldId, newId]);
  const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: 'checkpoint-2', narrativeGeneration: 'generation-1' };
  h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), root,
    checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
  h.setFoundationState({ status: 'ready', foundationStatus: 'ready', chatId: CHAT_A, activeRun: null, pending: null });
  let workspaceReads = 0;
  h.db.hooks.beforeGet = async (collection, key) => {
    if (key !== PEOPLE_WORKSPACE_RECORD_ID || ++workspaceReads !== 2) return;
    const changedRoot = { ...root, headCheckpointId: 'checkpoint-3' };
    h.setReachable({ ...h.reachable, root: changedRoot, checkpoint: { id: changedRoot.headCheckpointId, capabilities: { foundationReady: true } } });
  };
  const result = await h.runtime.refresh({ refreshMemory: false });
  assert.deepEqual(result.selectedEntityIds, [oldId, newId]);
});

test('刷新读取 workspace 时切聊天，不触发旧聊天的失联清理', async () => {
  const oldId = ids[0], newId = ids[1], h = harness();
  h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, entity(oldId, '同名人物'), entity(newId, '同名人物')] });
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([oldId, newId]);
  const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: 'checkpoint-2', narrativeGeneration: 'generation-1' };
  h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), root,
    checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
  h.setFoundationState({ status: 'ready', foundationStatus: 'ready', chatId: CHAT_A, activeRun: null, pending: null });
  h.db.hooks.beforeGet = async (collection, key) => {
    if (key === PEOPLE_WORKSPACE_RECORD_ID) h.setIdentity({ chatId: CHAT_B, hostChatId: 'host-b', characterLocator: 'char.png', personaLocator: 'persona.png' });
  };
  const result = await h.runtime.refresh({ refreshMemory: false });
  assert.equal(result.chatId, CHAT_A, '已开始的读取仍返回原目标结果，过期展示不做失联清理');
  assert.equal(h.runtime.getState().chatId, CHAT_B);
  assert.deepEqual(h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.selectedEntityIds, [oldId, newId]);
});

test('redirect 到当前有效 canonical 人物时保留重要人物选择', async () => {
  const oldId = ids[0], newId = ids[1], h = harness();
  h.setReachable({ ...h.reachable, entities: [...h.reachable.entities, entity(oldId, '旧称'), entity(newId, '新称')] });
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([oldId]);
  const stored = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`);
  const redirected = structuredClone(stored);
  redirected.revision += 1;
  redirected.data.identityRedirectsByEntityId = { [oldId]: newId };
  h.db.records.set(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`, redirected);
  const root = { status: 'ready', chatId: CHAT_A, headCheckpointId: 'checkpoint-3', narrativeGeneration: 'generation-1' };
  h.setReachable({ ...h.reachable, status: 'ready', entities: h.reachable.entities.filter(item => item.id !== oldId), root,
    checkpoint: { id: root.headCheckpointId, capabilities: { foundationReady: true } } });
  h.setFoundationState({ status: 'ready', foundationStatus: 'ready', chatId: CHAT_A, activeRun: null, pending: null });
  const result = await h.runtime.refresh({ refreshMemory: false });
  assert.deepEqual(result.selectedEntityIds, [oldId], 'redirect 解析到有效新 ID 后，原选择仍有效');
});

test('年度人物资料只投影当前有效人物，不读取失联旧人物档案', () => {
  const oldId = ids[0], currentId = ids[1], unselectedId = ids[2], invalidatedId = ids[3], inactiveId = ids[4];
  const workspace = { selectedEntityIds: [currentId], profilesByEntityId: {
    [oldId]: { entityId: oldId, name: '旧同名生日', birthday: '旧日期' },
    [currentId]: { entityId: currentId, name: '新同名生日', birthday: '新日期' },
    [unselectedId]: { entityId: unselectedId, name: '未选生日', birthday: '有效日期' },
    [invalidatedId]: { entityId: invalidatedId, name: '失效生日', birthday: '失效日期' },
    [inactiveId]: { entityId: inactiveId, name: '非活动生日', birthday: '非活动日期' },
  }, identityRedirectsByEntityId: {}, deletedEntityIds: [] };
  const reachable = { entities: [
    entity(oldId, '旧同名人物', { status: 'merged', mergedIntoEntityId: currentId }),
    entity(currentId, '新同名人物'), entity(unselectedId, '未选人物'),
    entity(invalidatedId, '已失效人物', { status: 'invalidated' }), entity(inactiveId, '非活动人物', { recordStatus: 'superseded' }),
  ] };
  assert.deepEqual(projectAnnualPeople(reachable, workspace).map(person => person.entityId).sort(), [currentId, unselectedId].sort());
});

test('人物资料固定本次业务指导，实际transport读取最新共享破限且留空回默认', async () => {
  let guidance = '第一版人物资料要求';
  let processing = '  第一版破限\n';
  let processingReads = 0;
  const prompts = [];
  const transport=processingTransport({processingPrompt:()=>processing,respond:async options=>{
    prompts.push(transport.bodies.at(-1).messages[0].content);
    if(prompts.length===1){guidance='第二版人物资料要求';processing='第二版破限';}
    const request=JSON.parse(options.taskMessages[0].content);return{jsonData:{profiles:request.people.map(person=>({personKey:person.personKey,name:person.currentName,aliases:[],background:'',appearance:'',personality:'',notes:''}))}};
  }});
  const h = harness({
    profilePromptGuidance: () => guidance,
    processingPrompt: () => { processingReads += 1; return processing; },
    generate: options=>transport.generate(options),
  });
  await h.runtime.refresh();
  await h.runtime.setSelectedEntityIds([h.peopleEntities[0].id]);
  await h.runtime.generateMissingProfiles();
  await h.runtime.setSelectedEntityIds([h.peopleEntities[0].id, h.peopleEntities[1].id]);
  await h.runtime.generateMissingProfiles();
  processing = ' \n\t ';
  await h.runtime.setSelectedEntityIds([h.peopleEntities[0].id, h.peopleEntities[1].id, h.peopleEntities[2].id]);
  await h.runtime.generateMissingProfiles();
  assert.match(prompts[0], /第一版人物资料要求/); assert.doesNotMatch(prompts[0], /第二版人物资料要求/);
  assert.match(prompts[1], /第二版人物资料要求/); assert.doesNotMatch(prompts[1], /第一版人物资料要求/);
  assert.ok(prompts[0].startsWith('  第一版破限\n\n\n')); assert.equal(prompts[0].includes(BASE_PROCESSING_PROMPT), false);
  assert.ok(prompts[1].startsWith('第二版破限\n\n')); assert.equal(prompts[1].includes(BASE_PROCESSING_PROMPT), false);
  assert.equal(prompts[2].split(BASE_PROCESSING_PROMPT).length - 1, 1);
  assert.ok(prompts.every(prompt => prompt.includes(PROFILE_FIXED_CONTRACT)));
  assert.ok(prompts.every(prompt => /未执行的条件原文/u.test(prompt)));
  assert.equal(processingReads, 3);assert.equal(transport.prefixReads(),3);
  assert.equal(Object.keys(h.runtime.getState().profilesByEntityId).length, 3, '设置变化不得使已保存人物资料撤销或自动重算');
});

test('人物资料真实 strict 生成链使用共享符号修复后仍校验 personKey 绑定', async () => {
  const client = createCompactApiClient({
    fetchImpl: async (_url, options) => {
      const requestBody = JSON.parse(options.body);
      const envelope = JSON.parse(requestBody.messages.at(-1).content);
      const person = envelope.people[0];
      const malformed = `{"profiles":[{"personKey":${JSON.stringify(person.personKey)},name:${JSON.stringify(person.currentName)},"aliases":[],"background":"","appearance":"","personality":"","notes":""}]}`;
      return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: malformed } }] }) };
    },
  });
  const h = harness({
    generate: options => client.generateTask({
      ...options,
      config: { url: 'https://api.example.test/v1', key: 'TEST_KEY', model: 'mock-model', excludeParams: [], timeoutSec: 5, stream: false },
    }),
  });
  await h.runtime.refresh();
  const person = h.peopleEntities[0];
  await h.runtime.setSelectedEntityIds([person.id]);
  await h.runtime.generateMissingProfiles();
  assert.equal(h.runtime.getState().profilesByEntityId[person.id].name, person.displayName);
});

test('重要人物允许 0、多个和超过常见小上限，持久重载与聊天隔离且不改变 CSE 候选', async () => {
  const h = harness({ many: true });
  const refreshed = await h.runtime.refresh(); assert.equal(refreshed.status, 'ready'); assert.equal(refreshed.active, null, 'refresh Promise 必须返回 finally 清忙后的最终状态');
  assert.equal(h.runtime.getState().people.length, 12, '用户与无剧情证据的合成卡名不得进入候选');
  const cseBefore = structuredClone(h.memoryState.cseSubjects);
  const selected = h.peopleEntities.map(item => item.id);
  const selectedState = await h.runtime.setSelectedEntityIds(selected); assert.equal(selectedState.status, 'ready'); assert.equal(selectedState.active, null);
  assert.equal(h.runtime.getState().selectedEntityIds.length, 12, '不得设置业务人数上限');
  assert.deepEqual(h.memoryState.cseSubjects, cseBefore, '选择不得反向过滤 CSE');
  const stored = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`);
  assert.deepEqual(stored.data.selectedEntityIds, selected);
  assert.deepEqual(stored.data.profilesByEntityId, {}, '只点选姓名不得提前创建 profile');
  await h.runtime.setSelectedEntityIds([]);
  assert.deepEqual(h.runtime.getState().selectedEntityIds, [], '零选择合法且不得自动补主角');
  await h.runtime.setSelectedEntityIds(selected.slice(0, 2));
  h.runtime.invalidate(); await h.runtime.refresh();
  assert.deepEqual(h.runtime.getState().selectedEntityIds, selected.slice(0, 2), '刷新后恢复同一聊天选择');
  h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' }); h.runtime.invalidate(); await h.runtime.refresh();
  assert.deepEqual(h.runtime.getState().selectedEntityIds, [], '新聊天不得串入旧聊天选择');
  h.setIdentity({ ...h.identity, chatId: CHAT_A, hostChatId: 'host-a' }); h.runtime.invalidate(); await h.runtime.refresh();
  assert.deepEqual(h.runtime.getState().selectedEntityIds, selected.slice(0, 2));
});

test('旧人物暂时不可见时保留既有关注、允许显式移除但不允许重新添加', async () => {
  const h = harness(); await h.runtime.refresh({ refreshMemory: false });
  const [first, hidden, third] = h.peopleEntities;
  await h.runtime.setSelectedEntityIds([first.id, hidden.id]);
  await h.runtime.saveProfile(hidden.id, { name: '隐藏人物旧档', notes: '保留的资料' }, { manualFields: [] });
  h.setReachable({ ...h.reachable,
    entities: h.reachable.entities.filter(item => item.id !== hidden.id),
    floorMemories: h.reachable.floorMemories.filter(memory => !memory.participants?.some(item => item.entityId === hidden.id)),
  });
  await h.runtime.refresh({ refreshMemory: false });
  assert.deepEqual(h.runtime.getState().selectedEntityIds, [first.id, hidden.id]);
  assert.equal(h.runtime.getState().people.some(person => person.entityId === hidden.id), false);

  await h.runtime.setSelectedEntityIds([first.id, hidden.id, third.id]);
  assert.deepEqual(h.runtime.getState().selectedEntityIds, [first.id, hidden.id, third.id]);
  assert.equal(h.runtime.getState().profilesByEntityId[hidden.id].name, '隐藏人物旧档');
  await assert.rejects(h.runtime.setSelectedEntityIds([first.id, hidden.id, third.id, ids[10]]), error => error.code === 'QQJ_PEOPLE_SELECTION_INVALID');

  await h.runtime.setSelectedEntityIds([first.id, third.id]);
  assert.deepEqual(h.runtime.getState().selectedEntityIds, [first.id, third.id]);
  assert.equal(h.runtime.getState().profilesByEntityId[hidden.id].name, '隐藏人物旧档', '移除关注不删除人物旧档');
  await assert.rejects(h.runtime.setSelectedEntityIds([first.id, hidden.id, third.id]), error => error.code === 'QQJ_PEOPLE_SELECTION_INVALID');
  assert.deepEqual(h.runtime.getState().selectedEntityIds, [first.id, third.id]);
});

test('人物显示顺序独立持久化，新人物按原序追加且合并删除同步收敛', async () => {
  let modelCalls = 0;
  const h = harness({ generate: async () => { modelCalls += 1; return { jsonData: { profiles: [] } }; } });
  await h.runtime.refresh();
  const [a, b, c, d] = h.peopleEntities;
  const selectedBefore = h.runtime.getState().selectedEntityIds;
  await h.runtime.setPersonOrderEntityIds([c.id, a.id]);
  let state = h.runtime.getState();
  assert.deepEqual(state.people.map(person => person.entityId), [c.id, a.id, b.id, d.id], '未列入显式顺序的人物按原候选顺序追加');
  assert.deepEqual(state.selectedEntityIds, selectedBefore, '排序不得改变关注状态');
  assert.deepEqual(h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.personOrderEntityIds, [c.id, a.id]);
  h.runtime.invalidate(); await h.runtime.refresh();
  assert.deepEqual(h.runtime.getState().people.map(person => person.entityId), [c.id, a.id, b.id, d.id], '刷新后从同一 workspace 读回顺序');
  await h.runtime.mergePeople(a.id, b.id, 'target');
  state = h.runtime.getState(); assert.deepEqual(state.personOrderEntityIds, [c.id, b.id]);
  await h.runtime.deletePerson(c.id);
  state = h.runtime.getState(); assert.deepEqual(state.personOrderEntityIds, [b.id]);
  assert.equal(modelCalls, 0, '纯排序、合并和删除不得额外调用人物整理模型');
});

test('人工合并以目标身份汇集历史，整档头像二选一并支持链式收敛与删除隐藏成员', async () => {
  let modelCalls = 0, generatedRequest = null;
  const h = harness({ generate: async options => {
    modelCalls += 1; generatedRequest = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', notes: '整理后' }] } };
  } });
  await h.runtime.refresh();
  const [a, b, c] = h.peopleEntities;
  await h.runtime.setSelectedEntityIds([a.id, b.id]);
  await h.runtime.saveProfile(a.id, { name: '甲档姓名', aliases: '旧称甲', notes: '采用甲档' });
  await h.runtime.saveProfile(b.id, { name: '乙档姓名', aliases: '旧称乙', notes: '乙档' });
  await h.runtime.saveAvatar(a.id, 'data:image/png;base64,AAAA', { originalRef: { path: '/user/images/qqj-avatars/qqj-avatar-merge-a.png', mimeType: 'image/png' }, crop: { aspectRatio: 1, zoom: 2, offsetX: 5, offsetY: 0 } });
  await h.runtime.mergePeople(a.id, b.id, 'source');
  let state = h.runtime.getState();
  assert.equal(modelCalls, 0); assert.equal(state.people.some(person => person.entityId === a.id), false);
  assert.equal(state.profilesByEntityId[b.id].name, '乙档姓名', '采用来源档案时仍保持用户选择的目标人物名');
  assert.equal(state.profilesByEntityId[b.id].notes, '采用甲档'); assert.equal(state.avatarsByEntityId[b.id], 'data:image/png;base64,AAAA');
  assert.equal(state.people.find(p => p.entityId === b.id).avatarSource.path, '/user/images/qqj-avatars/qqj-avatar-merge-a.png');
  assert.deepEqual(state.selectedEntityIds, [b.id]); assert.equal(state.identityRedirectsByEntityId[a.id], b.id);
  assert.deepEqual(state.people.find(person => person.entityId === b.id).aliases, ['旧称甲'], '采用的人工别名全集不自动拼回被合并旧主名');
  await h.runtime.regenerateProfile(b.id);
  assert.equal(generatedRequest.people[0].sourceFragments.filter(item => item.kind === 'history').length, 2, '来源与目标的不同历史楼均归目标且不丢失');
  assert.ok(h.runtime.getState().profileMaterialProgressByEntityId[b.id], '整理成功后目标人物保存材料进度');
  await h.runtime.saveProfile(c.id, { name: '丙档姓名', aliases: '旧称丙', notes: '采用丙档' });
  await h.runtime.saveAvatar(c.id, 'data:image/png;base64,CCCC', { originalRef: { path: '/user/images/qqj-avatars/qqj-avatar-merge-c.png', mimeType: 'image/png' } });
  await h.runtime.mergePeople(b.id, c.id, 'target');
  state = h.runtime.getState(); assert.equal(state.identityRedirectsByEntityId[a.id], c.id); assert.equal(state.identityRedirectsByEntityId[b.id], c.id);
  assert.equal(state.profilesByEntityId[c.id].notes, '采用丙档'); assert.equal(state.avatarsByEntityId[c.id], 'data:image/png;base64,CCCC');
  assert.equal(state.people.find(p => p.entityId === c.id).avatarSource.path, '/user/images/qqj-avatars/qqj-avatar-merge-c.png');
  assert.equal(state.profileMaterialProgressByEntityId[b.id], undefined); assert.equal(state.profileMaterialProgressByEntityId[c.id], undefined, '合并不复用任一人的旧材料覆盖进度');
  await h.runtime.deletePerson(c.id);
  state = h.runtime.getState(); assert.equal(state.people.some(person => [a.id, b.id, c.id].includes(person.entityId)), false);
  h.runtime.invalidate(); await h.runtime.refresh();
  assert.equal(h.runtime.getState().people.some(person => [a.id, b.id, c.id].includes(person.entityId)), false, '刷新后已吸收成员不得复活');
});

test('删除只排除既有实体ID，同名新ID仍可再次成为人物候选', async () => {
  const h = harness(); await h.runtime.refresh(); const removed = h.peopleEntities[0];
  await h.runtime.deletePerson(removed.id);
  const replacement = entity('99999999-1111-4111-8111-999999999999', removed.displayName);
  h.setReachable({ ...h.runtime.getState(), entities: [...h.peopleEntities, replacement], floorMemories: [{ recordStatus: 'active', summary: { effectiveSource: 'ai', aiText: '同名新人出现。' }, participants: [{ entityId: replacement.id }] }], baseline: null });
  h.runtime.invalidate(); await h.runtime.refresh();
  assert.equal(h.runtime.getState().people.some(person => person.entityId === removed.id), false);
  assert.equal(h.runtime.getState().people.some(person => person.entityId === replacement.id), true);
});

test('首次人工保存包括全空资料才建档，已有资料无改动零写且资料名不改实体', async () => {
  const h = harness(); await h.runtime.refresh(); const id = h.peopleEntities[0].id;
  await h.runtime.setSelectedEntityIds([id]);
  const empty = { name: '', aliases: '', background: '', appearance: '', personality: '', notes: '' };
  await h.runtime.saveProfile(id, empty);
  let state = h.runtime.getState(), profile = state.profilesByEntityId[id];
  assert.equal(profile.source, 'manual'); assert.equal(profile.name, ''); assert.equal(state.people.find(item => item.entityId === id).profiled, true);
  const puts = h.db.calls.filter(call => call[0] === 'put').length;
  await h.runtime.saveProfile(id, empty);
  assert.equal(h.db.calls.filter(call => call[0] === 'put').length, puts, '已有空资料再次保存是语义 no-op');
  await h.runtime.saveProfile(id, { ...empty, name: '用户自定姓名', aliases: '别称', notes: '人工说明' });
  state = h.runtime.getState(); profile = state.profilesByEntityId[id];
  assert.equal(profile.name, '用户自定姓名'); assert.equal(profile.notes, '人工说明');
  assert.equal(h.peopleEntities[0].displayName, '人物1', 'profile 展示名不得反写实体身份');
});

test('缺档整理只覆盖未建档人物，原文保留并使用本次 personKey 绑定', async () => {
  let request, systemPrompt;
  const h = harness({ generate: async options => {
    systemPrompt = options.systemPrompt;
    request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物2资料名', aliases: ['小二'], background: '背景', appearance: '', personality: '沉稳', notes: '' }] } };
  } });
  await h.runtime.refresh(); const [first, second] = h.peopleEntities;
  await h.runtime.setSelectedEntityIds([first.id, second.id]);
  await h.runtime.saveProfile(first.id, { name: '', aliases: '', background: '', appearance: '', personality: '', notes: '' });
  await h.runtime.generateMissingProfiles();
  assert.deepEqual(request.people.map(item => item.currentName), ['人物2'], '已有资料包括人工清空都不得再交给模型补空');
  assert.equal(request.allowedWorldInfo.length, 1); assert.equal(request.allowedWorldInfo[0].source, '允许书');
  assert.equal(JSON.stringify(request).includes('EXCLUDED'), false); assert.equal(JSON.stringify(request).includes('DROP'), true); assert.equal(JSON.stringify(request).includes('ALLOWED'), true);
  assert.deepEqual(h.sourceTrace.map(item => item[0]), ['scan', 'candidates', 'filter']);
  assert.equal(h.sourceTrace[0][2].complete, true); assert.equal(h.sourceTrace[0][2].strict, true);
  assert.equal(systemPrompt.split(BASE_PROCESSING_PROMPT).length - 1, 0, '准备期只保留任务合同，基础层由最终transport单次注入');
  assert.match(systemPrompt, /personKey 必须逐字使用/); assert.doesNotMatch(systemPrompt, /sanctuary_override_directive/);
  const state = h.runtime.getState(); assert.equal(state.profilesByEntityId[first.id].source, 'manual'); assert.equal(state.profilesByEntityId[second.id].source, 'generated');
  assert.deepEqual(state.selectedEntityIds, [first.id, second.id], '生成与选择保存必须分离');
});

test('第 50 楼才建档仍读取第 1 楼目标事实与近期变化，逐楼归属不混入他人私密资料', async () => {
  let request, calls = 0;
  const h = harness({ generate: async options => {
    calls += 1; request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1', notes: '综合历史资料' }] } };
  } });
  const [target, other] = h.peopleEntities;
  const floorId = seq => `f${String(seq).padStart(7, '0')}-1111-4111-8111-${String(seq).padStart(12, '0')}`;
  const floors = Array.from({ length: 50 }, (_, index) => ({ id: floorId(index + 1), assistantSeq: index + 1 }));
  const floorMemories = floors.map(floor => ({
    floorId: floor.id, recordStatus: 'active',
    summary: { effectiveSource: 'ai', aiText: `无关人物第${floor.assistantSeq}楼资料。` },
    participants: [{ entityId: other.id }],
    actions: [{ actorEntityId: other.id, targetEntityIds: [], action: `他人动作${floor.assistantSeq}`, completion: 'completed', result: null }],
    observations: [], informationTransfers: [], commitments: [], locations: [], openLoops: [], cseSignals: [], exactAnchors: [],
    privateCognition: [{ ownerEntityId: other.id, kind: 'thought', content: `他人的秘密${floor.assistantSeq}` }],
  }));
  floorMemories[0].summary.aiText = '{{user}}在第1楼发现人物1左眉有一道旧疤。';
  floorMemories[0].observations.push({ subjectEntityId: target.id, kind: 'physical', description: '人物1左眉有一道旧疤' });
  floorMemories[49].summary.aiText = '人物1在第50楼换下礼服，恢复常穿的黑色长外套。';
  floorMemories[49].participants = [{ entityId: target.id }];
  floorMemories[49].actions.push({ actorEntityId: target.id, targetEntityIds: [], action: '恢复常穿的黑色长外套', completion: 'completed', result: '穿着风格得到再次印证' });
  floorMemories[49].privateCognition.push({ ownerEntityId: target.id, kind: 'privateDecision', content: '以后仍以低调耐用为先' });
  h.setReachable({
    entities: [...h.peopleEntities, entity(USER, '用户', { specialRole: 'user' }), entity(SYNTHETIC_CHAR, '剧情标题', { specialRole: 'char', firstSeenFloorId: null, lastSeenFloorId: null })],
    floors, floorMemories,
    baseline: { userPersona: { name: '辛夷' }, characterCard: { entityId: SYNTHETIC_CHAR, name: '剧情标题', description: '角色卡描述', personality: '角色卡性格', scenario: '场景' } },
  });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();
  assert.equal(calls, 1, '扩大历史输入不得增加人物整理请求次数');
  assert.deepEqual(request.people[0].history.map(item => item.sourceFloor), [1, 50]);
  assert.match(request.people[0].history[0].summary, /辛夷在第1楼/);
  assert.deepEqual(request.people[0].history[0].facts.observations, [{ kind: 'physical', description: '人物1左眉有一道旧疤' }]);
  assert.equal(request.people[0].history[1].facts.actions[0].role, 'actor');
  assert.equal(request.people[0].history[1].facts.privateCognition[0].content, '以后仍以低调耐用为先');
  assert.equal(JSON.stringify(request.people[0].history).includes('他人的秘密'), false);
  assert.equal(JSON.stringify(request.people[0].history).includes('无关人物第25楼'), false);
});

test('人物输入保留有效摘要，不再回读当前、空快照或旧记录的整楼正文', async () => {
  let request;
  const h = harness({ generate: async options => {
    request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1' }] } };
  } });
  const target = h.peopleEntities[0];
  const freshFloor = ids[8], emptyFloor = ids[9], legacyFloor = ids[10];
  h.setReachable({
    ...h.reachable,
    floors: [
      { id: freshFloor, assistantSeq: 1, content: { canonicalContent: '人物1仍是蓝发。' } },
      { id: emptyFloor, assistantSeq: 2, content: { canonicalContent: '这段旧正文不得回退。' } },
      { id: legacyFloor, assistantSeq: 3, content: { canonicalContent: '人物1穿着绿色旧外套。' } },
    ],
    floorMemories: [
      { floorId: freshFloor, recordStatus: 'active', sourceCanonicalContent: '人物1已经改为红发。', summary: { effectiveSource: 'ai', aiText: '人物1现在是红发。' }, participants: [{ entityId: target.id }] },
      { floorId: emptyFloor, recordStatus: 'active', sourceCanonicalContent: '', summary: { effectiveSource: 'ai', aiText: '本楼清洗后正文为空。' }, participants: [{ entityId: target.id }] },
      { floorId: legacyFloor, recordStatus: 'active', summary: { effectiveSource: 'ai', aiText: '旧记录仍保留绿色外套。' }, participants: [{ entityId: target.id }] },
    ],
  });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();
  assert.equal(Object.hasOwn(request.people[0].history[0], 'storyContent'), false);
  assert.equal(request.people[0].history[0].summary, '人物1现在是红发。');
  assert.equal(Object.hasOwn(request.people[0].history[1], 'storyContent'), false);
  assert.equal(Object.hasOwn(request.people[0].history[2], 'storyContent'), false);
  assert.equal(JSON.stringify(request).includes('人物1仍是蓝发'), false);
  assert.equal(JSON.stringify(request).includes('这段旧正文不得回退'), false);
});

test('聚合与普通人物历史均省正文，保用户摘要、目标事实和原句引用', async () => {
  let request;
  const h = harness({ generate: async options => {
    request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1' }] } };
  } });
  const [target, other] = h.peopleEntities;
  const aggregateFloorIds = Array.from({ length: 10 }, (_, index) => `a${String(index + 1).padStart(7, '0')}-1111-4111-8111-${String(index + 1).padStart(12, '0')}`);
  const aggregateFloorId = aggregateFloorIds.at(-1), singletonFloorId = ids[12];
  h.setReachable({
    ...h.reachable,
    floors: [
      ...aggregateFloorIds.map((id, index) => ({ id, assistantSeq: index + 1, content: { canonicalContent: `聚合成员正文${index + 1}` } })),
      { id: singletonFloorId, assistantSeq: 11, content: { canonicalContent: '普通单楼正文保留。' } },
    ],
    floorMemories: [
      {
        floorId: aggregateFloorId, sourceFloorIds: aggregateFloorIds, recordStatus: 'active',
        sourceCanonicalContent: `聚合十楼全文${'甲'.repeat(6000)}`,
        summary: { effectiveSource: 'user', aiText: '旧AI摘要', userText: '用户修订后的聚合摘要。' },
        participants: [{ entityId: target.id }],
        actions: [
          { actorEntityId: target.id, targetEntityIds: [], action: '目标人物作出决定', completion: 'completed', result: null },
          { actorEntityId: other.id, targetEntityIds: [], action: '他人动作不应归入', completion: 'completed', result: null },
        ],
        exactAnchors: [{ speakerEntityId: target.id, kind: 'dialogue', exactText: '我会亲自处理。', whyPreserve: '关键承诺' }],
      },
      {
        floorId: singletonFloorId, recordStatus: 'active', sourceCanonicalContent: '普通单楼正文保留。',
        summary: { effectiveSource: 'ai', aiText: '普通单楼摘要。' }, participants: [{ entityId: target.id }],
      },
    ],
  });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();
  const [aggregate, singleton] = request.people[0].history;
  assert.equal(Object.hasOwn(aggregate, 'storyContent'), false, '聚合记忆不再重复携带十楼全文');
  assert.equal(aggregate.summary, '用户修订后的聚合摘要。');
  assert.deepEqual(aggregate.facts.actions, [{ role: 'actor', action: '目标人物作出决定', completion: 'completed' }]);
  assert.deepEqual(aggregate.facts.exactAnchors, [{ kind: 'dialogue', sourceIndex: 1, speakerEntityId: target.id, whyPreserve: '关键承诺' }]);
  assert.equal(aggregate.sources[0].quotedText, '我会亲自处理。');
  assert.equal(JSON.stringify(aggregate).includes('他人动作不应归入'), false, '目标事实归属边界不变');
  assert.equal(Object.hasOwn(singleton, 'storyContent'), false);
  assert.equal(singleton.summary, '普通单楼摘要。');
});

test('固定混合历史与普通楼使用相同已记事实范围，整楼正文不增加整理批数', async () => {
  let calls = 0; const requests = [];
  const h = harness({ generate: async options => {
    calls += 1; requests.push(JSON.parse(options.taskMessages[0].content));
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1' }] } };
  } });
  const target = h.peopleEntities[0];
  const floorMemories = Array.from({ length: 67 }, (_, index) => {
    const floorId = `b${String(index + 1).padStart(7, '0')}-1111-4111-8111-${String(index + 1).padStart(12, '0')}`;
    const aggregate = index < 33;
    return {
      floorId, ...(aggregate ? { sourceFloorIds: [ids[14], floorId] } : {}), recordStatus: 'active',
      sourceCanonicalContent: `${aggregate ? '聚合正文不得进入' : '普通正文必须进入'}-${index}-${'文'.repeat(aggregate ? 20000 : 2000)}`,
      summary: { effectiveSource: 'ai', aiText: `人物1历史摘要-${index}-${'摘'.repeat(3000)}` },
      participants: [{ entityId: target.id }],
    };
  });
  h.setReachable({
    ...h.reachable,
    floors: floorMemories.map((memory, index) => ({ id: memory.floorId, assistantSeq: index + 1, content: { canonicalContent: memory.sourceCanonicalContent } })),
    floorMemories,
  });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();
  const serialized = requests.map(request => JSON.stringify(request)).join('');
  assert.ok(calls > 1, '已记录摘要仍按原24k规则分批，不硬截尾楼');
  assert.equal(serialized.includes('聚合正文不得进入'), false);
  assert.equal(serialized.includes('普通正文必须进入'), false);
  assert.equal(requests.every(request => JSON.stringify(request).length <= PEOPLE_PROFILE_INPUT_CHAR_BUDGET + 1000), true);

  let fullTextCalls = 0;
  const fullText = harness({ generate: async options => {
    fullTextCalls += 1; const request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: request.people[0].personKey, name: '人物1' }] } };
  } });
  fullText.setReachable({
    ...fullText.reachable,
    floors: floorMemories.map((memory, index) => ({ id: memory.floorId, assistantSeq: index + 1, content: { canonicalContent: memory.sourceCanonicalContent } })),
    floorMemories: floorMemories.map(memory => { const copy = structuredClone(memory); delete copy.sourceFloorIds; return copy; }),
  });
  await fullText.runtime.refresh(); await fullText.runtime.setSelectedEntityIds([fullText.peopleEntities[0].id]); await fullText.runtime.generateMissingProfiles();
  assert.equal(fullTextCalls, calls, '相同摘要与事实不因普通楼保留的全文更长而增加调用');
});

test('长历史按楼序连续分批，前批档案进入后批且覆盖首尾', async () => {
  let calls = 0; const requests = [];
  const h = harness({ generate: async options => {
    calls += 1; const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    return { jsonData: { profiles: [{ personKey: 'person-1', ...(calls === 1 ? { name: '人物1' } : {}), ...(request.batch.index === request.batch.total ? { notes: '末批完成' } : {}) }] } };
  } });
  const target = h.peopleEntities[0];
  const floorMemories = Array.from({ length: 80 }, (_, index) => ({
    floorId: `e${String(index + 1).padStart(7, '0')}-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
    recordStatus: 'active', sourceCanonicalContent: `第${index + 1}楼最新正文${'乙'.repeat(3990)}`,
    summary: { effectiveSource: 'ai', aiText: `人物1${'甲'.repeat(3997)}` }, participants: [{ entityId: target.id }],
  }));
  h.setReachable({
    entities: [...h.peopleEntities, entity(USER, '用户', { specialRole: 'user' })],
    floors: floorMemories.map((memory, index) => ({ id: memory.floorId, assistantSeq: index + 1,
      content: { canonicalContent: `第${index + 1}楼旧正文${'丙'.repeat(3990)}` } })),
    floorMemories,
    baseline: { characterCard: { entityId: SYNTHETIC_CHAR, name: '剧情标题', description: '', personality: '', scenario: '' } },
  });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.generateMissingProfiles();
  assert.ok(calls > 1); assert.ok(requests.every(request => JSON.stringify(request).length <= PEOPLE_PROFILE_INPUT_CHAR_BUDGET + 1000));
  assert.deepEqual(requests.flatMap(request => request.people[0].sourceFragments).filter(item => item.kind === 'history' && item.part === 1).map(item => item.sourceFloor), Array.from({ length: 80 }, (_, index) => index + 1));
  const firstHistory = requests.flatMap(request => request.people[0].sourceFragments).filter(item => item.kind === 'history' && item.sourceFloor === 1)
    .sort((left, right) => left.part - right.part).map(item => item.content).join('');
  assert.equal(Object.hasOwn(JSON.parse(firstHistory), 'storyContent'), false);
  assert.equal(JSON.parse(firstHistory).summary, `人物1${'甲'.repeat(3997)}`, '已记摘要跨片后完整保留');
  assert.equal(firstHistory.includes('第1楼旧正文'), false);
  assert.equal(requests[1].people[0].existingProfile.name, '人物1', '前批已保存档案必须成为后批起点');
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].notes, '末批完成');
  assert.equal(h.runtime.getState().lastGenerationReport.completedBatches, calls);
});

test('长资料后批失败时保留前批已保存档案，且大世界书片段按原顺序进入各批', async () => {
  let calls = 0; const requests = [];
  const hugeWorld = `世界书开头${'设'.repeat(PEOPLE_PROFILE_INPUT_CHAR_BUDGET * 2)}世界书结尾`;
  const h = harness({
    sourceCandidates: [{ id: 'worldbook:huge', kind: 'worldbook', world: '长设定', label: '人物条目', content: hugeWorld }],
    generate: async options => {
      calls += 1; const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
      if (calls === 2) throw new Error('第二批失败');
      return { jsonData: { profiles: [{ personKey: 'person-1', name: '前批已存' }] } };
    },
  });
  const target = h.peopleEntities[0]; await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
  await assert.rejects(h.runtime.generateMissingProfiles(), /第二批失败/);
  assert.equal(calls, 2); assert.equal(h.runtime.getState().profilesByEntityId[target.id].name, '前批已存');
  assert.equal(h.runtime.getState().profileMaterialProgressByEntityId[target.id], undefined, '后批失败时不得把整轮材料误记为已覆盖');
  assert.equal(requests[1].people[0].existingProfile.name, '前批已存');
  const fragments = requests.flatMap(request => request.people[0].sourceFragments).filter(item => item.kind === 'allowedWorldInfo');
  assert.ok(fragments.length > 1); assert.equal(fragments[0].part, 1); assert.equal(fragments[0].total, fragments.at(-1).total);
});

test('人物前情按目标匹配，首次长资料复用分批且已有档案只取小量', async () => {
  const imported = Array.from({ length: 100 }, (_, index) => `人物1旧名 archive-${index} ${'A'.repeat(360)}。`).join('\n');
  const requests = [];
  const h = harness({ prequel: imported, generate: async options => {
    const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, name: person.currentName || '人物1' })) } };
  } });
  const target = h.peopleEntities[0];
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();
  assert.ok(requests.length > 1, '首次相关长前情应复用既有人物长资料分批');
  assert.ok(requests.every(request => !Object.hasOwn(request.people[0], 'priorContext')), '分批公共 base 不得重复整份前情');
  const priorFragments = requests.flatMap(request => request.people[0].sourceFragments).filter(item => item.kind === 'priorContext');
  assert.ok(priorFragments.length > 1);
  assert.deepEqual(priorFragments.map(item => item.part), Array.from({ length: priorFragments[0].total }, (_, index) => index + 1));
  const firstImported = priorFragments.map(item => item.content).join('');
  assert.match(firstImported, /用户导入的过去经历资料/); assert.match(firstImported, /人物1旧名/);
  assert.equal(requests[1].people[0].existingProfile.name, '人物1', '后批继续读取前批已保存档案');

  requests.length = 0;
  await h.runtime.regenerateProfile(target.id);
  const laterPrior = requests.flatMap(request => request.people.flatMap(person => person.priorContext ? [person.priorContext] : (person.sourceFragments ?? []).filter(item => item.kind === 'priorContext').map(item => item.content))).join('');
  assert.ok(laterPrior.length > 0 && laterPrior.length <= 2400, '已有档案只附小量相关前情');

  const before = requests.length;
  h.setPrequel(`${imported}\n人物1新增但未触发的手工前情`); h.notifyMemory();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.length, before, '只编辑前情不进入人物 freshness/signature，不自动发请求');
});

test('批量整理按 personKey 独立接受合法项并准确报告遗漏、未知与冲突', async () => {
  for (const scenario of ['missing', 'mixed']) {
    const h = harness({ generate: async () => {
      const profiles = scenario === 'missing'
        ? [{ personKey: 'person-1', name: '唯一返回', aliases: [], background: '', appearance: '', personality: '', notes: '' }]
        : [
        { personKey: 'person-1', name: '合法甲', aliases: [], background: '', appearance: '', personality: '', notes: '' },
        { personKey: `unknown-${'x'.repeat(500)}`, name: '未知目标' },
        { personKey: 'person-2', name: '冲突乙一' },
        { personKey: 'person-2', name: '冲突乙二' },
        ];
      return { jsonData: { profiles } };
    } });
    await h.runtime.refresh();
    const targets = h.peopleEntities.slice(0, scenario === 'missing' ? 2 : 3);
    await h.runtime.setSelectedEntityIds(targets.map(person => person.id));
    const putsBefore = h.db.calls.filter(call => call[0] === 'put').length;
    const state = await h.runtime.generateMissingProfiles();
    assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBefore + 1, `${scenario}：档案与成功材料进度同批 CAS 保存`);
    assert.equal(state.profilesByEntityId[targets[0].id].name, scenario === 'missing' ? '唯一返回' : '合法甲');
    assert.equal(state.profilesByEntityId[targets[1].id], undefined);
    if (targets[2]) assert.equal(state.profilesByEntityId[targets[2].id], undefined);
    assert.deepEqual(state.lastGenerationReport, scenario === 'missing'
      ? { requested: 2, saved: 1, worldInfoMatched: 1, missing: 1, conflicts: 0, invalid: 0, unknown: 0, skipped: 0 }
      : { requested: 3, saved: 1, worldInfoMatched: 1, missing: 1, conflicts: 1, invalid: 0, unknown: 1, skipped: 0 });
  }

  const invalid = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'unknown', name: '未知' }, { personKey: 'person-1', aliases: ['x'.repeat(501)] }] } }) });
  await invalid.runtime.refresh();
  await invalid.runtime.setSelectedEntityIds(invalid.peopleEntities.slice(0, 2).map(person => person.id));
  const putsBefore = invalid.db.calls.filter(call => call[0] === 'put').length;
  await assert.rejects(invalid.runtime.generateMissingProfiles(), error => error.code === 'QQJ_PEOPLE_GENERATION_BINDING_INVALID');
  assert.equal(invalid.db.calls.filter(call => call[0] === 'put').length, putsBefore, '零合法条目不得写入');
  assert.deepEqual(invalid.runtime.getState().profilesByEntityId, {});
});

test('当前人物重新整理仅请求一次且带待核旧AI资料，最新人工字段与人工清空不会被覆盖', async () => {
  let calls = 0, request;
  const h = harness({ generate: async options => {
    calls += 1; request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '模型新名', aliases: ['模型别名'], gender: '女', background: '模型新背景', notes: '模型试图覆盖', appearance: '', personality: '' }] } };
  } });
  await h.runtime.refresh(); const [first, second] = h.peopleEntities; await h.runtime.setSelectedEntityIds([first.id, second.id]);
  await h.runtime.saveProfile(first.id, { name: '原名', aliases: '', background: '原背景', appearance: '', personality: '', notes: '人工旧补充' }, { manualFields: ['name', 'notes'] });
  await h.runtime.saveProfile(first.id, { name: '原名', aliases: '', background: '原背景', appearance: '', personality: '', notes: '' }, { manualFields: ['notes'] });
  await h.runtime.regenerateProfile(first.id);
  const profile = h.runtime.getState().profilesByEntityId[first.id];
  assert.equal(calls, 1); assert.deepEqual(request.people.map(item => item.personKey), ['person-1']);
  assert.deepEqual(request.people[0].existingProfile, { background: '原背景' }); assert.deepEqual(request.people[0].manualProfile, { name: '原名', notes: '' }); assert.deepEqual(request.people[0].manualFields, ['name', 'notes']);
  assert.equal(Object.hasOwn(request.people[0].existingProfile, 'name'), false, '人工字段只走 manualProfile，不伪装成旧 AI 字段');
  assert.equal(Object.hasOwn(request.people[0].manualProfile, 'background'), false, '旧 AI 字段不混入人工资料');
  assert.equal(profile.name, '原名'); assert.equal(profile.notes, ''); assert.equal(profile.background, '模型新背景'); assert.equal(profile.gender, '女');
  assert.equal(h.runtime.getState().profilesByEntityId[second.id], undefined, '未授权的另一人物保持不变');
});

test('主动重整核对旧AI：缺省及错误字段保旧，合法字段和明确空值按本轮保存', async () => {
  let mode = 'initial', calls = 0, patchRequest;
  const h = harness({ generate: async options => {
    calls += 1;
    const request = JSON.parse(options.taskMessages[0].content);
    if (mode === 'failure') throw new Error('模型暂时失败');
    if (mode === 'initial') return { jsonData: { profiles: [{ personKey: 'person-1', name: '旧名', aliases: ['旧别名'], background: '旧背景', appearance: '旧外貌', personality: '旧性格', notes: '旧补充' }] } };
    patchRequest = request;
    if (mode === 'partial') return { jsonData: { profiles: [{ personKey: 'person-1', name: '新名', aliases: ['合法别名', 7], background: null, appearance: { text: '错误对象' }, personality: '', likes: '热茶', notes: null }] } };
    if (mode === 'clear') return { jsonData: { profiles: [{ personKey: 'person-1', aliases: [] }] } };
    return { jsonData: { profiles: [{ personKey: 'person-1', aliases: '小一、小幺' }] } };
  } });
  const id = h.peopleEntities[0].id;
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]); await h.runtime.generateMissingProfiles();
  mode = 'partial'; await h.runtime.regenerateProfile(id);
  let profile = h.runtime.getState().profilesByEntityId[id];
  assert.equal(profile.name, '新名'); assert.equal(profile.aliases, '旧别名', '坏别名不冒充清空全集');
  assert.equal(profile.background, '旧背景'); assert.equal(profile.appearance, '旧外貌'); assert.equal(profile.notes, '旧补充');
  assert.equal(profile.personality, '', '合法空字符串表示明确清除'); assert.equal(profile.likes, '热茶');
  assert.deepEqual(patchRequest.people[0].existingProfile, { name: '旧名', aliases: '旧别名', background: '旧背景', appearance: '旧外貌', personality: '旧性格', notes: '旧补充' });
  mode = 'clear'; await h.runtime.regenerateProfile(id);
  assert.equal(h.runtime.getState().profilesByEntityId[id].aliases, '', '合法空数组表示明确清除 aliases');
  mode = 'string'; await h.runtime.regenerateProfile(id);
  assert.equal(h.runtime.getState().profilesByEntityId[id].aliases, '小一、小幺', '兼容 aliases 字符串形式');
  const beforeFailure = structuredClone(h.runtime.getState().profilesByEntityId[id]);
  mode = 'failure'; await assert.rejects(h.runtime.regenerateProfile(id), /模型暂时失败/);
  assert.deepEqual(h.runtime.getState().profilesByEntityId[id], beforeFailure, '请求失败不得清除旧档案');
  assert.equal(calls, 5, '每次主动整理仍只调用一次人物模型');
});

test('模型 aliases 字符串沿用既有 20000 字符上限且保留同项其他合法字段', async () => {
  const aliases = '别'.repeat(501);
  const h = harness({ generate: async () => ({ jsonData: { profiles: [{
    personKey: 'person-1', name: '合法姓名', aliases, background: '合法背景',
  }] } }) });
  const id = h.peopleEntities[0].id;
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]); await h.runtime.generateMissingProfiles();
  const profile = h.runtime.getState().profilesByEntityId[id];
  assert.equal(profile.aliases, aliases);
  assert.equal(profile.name, '合法姓名'); assert.equal(profile.background, '合法背景');
});

test('模型 aliases 数组拼接超过 20000 字符时仅忽略别名字段并应用其他合法 patch', async () => {
  let mode = 'initial';
  const oversizedAliases = Array.from({ length: 45 }, (_, index) => `${String(index).padStart(2, '0')}${'别'.repeat(498)}`);
  const h = harness({ generate: async () => ({ jsonData: { profiles: [mode === 'initial'
    ? { personKey: 'person-1', name: '旧名', aliases: ['旧别名'], background: '旧背景' }
    : { personKey: 'person-1', name: '新名', aliases: oversizedAliases, background: '新背景' }] } }) });
  const id = h.peopleEntities[0].id;
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]); await h.runtime.generateMissingProfiles();
  mode = 'patch'; await h.runtime.regenerateProfile(id);
  const profile = h.runtime.getState().profilesByEntityId[id];
  assert.equal(profile.aliases, '旧别名');
  assert.equal(profile.name, '新名'); assert.equal(profile.background, '新背景');
});

test('人物卡与历史按现行合同解析宏，选中世界书原文则保留宏且其他资料不受影响', async () => {
  let request;
  const h = harness({
    sourceCandidates: [{ id: 'worldbook:allowed', kind: 'worldbook', world: '设定书', label: '设定书 · 人物1相关', entryLabel: '人物1相关', primaryKeys: ['人物1'], content: '{{user}}信任{{char}}，普通 user char。' }],
    generate: async options => {
      request = JSON.parse(options.taskMessages[0].content);
      return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1', aliases: [], background: '{{user}}与{{char}}，普通 user char。', appearance: '', personality: '', notes: '' }] } };
    },
  });
  const [target] = h.peopleEntities;
  h.setReachable({
    entities: [...h.peopleEntities, entity(USER, '用户', { specialRole: 'user' }), entity(SYNTHETIC_CHAR, '主角', { specialRole: 'char', firstSeenFloorId: null, lastSeenFloorId: null })],
    floorMemories: [{ recordStatus: 'active', summary: { effectiveSource: 'ai', aiText: '{{user}}遇见{{char}}，普通 user char。' }, participants: [{ entityId: target.id }],
      sourceVariableReference: { stat_data: { 人物1: { 发色: '黑色' }, 另一人物: { 发色: '银色' } }, ejsSaved: { season: '秋' } } }],
    baseline: { userPersona: { name: '辛夷' }, characterCard: { entityId: SYNTHETIC_CHAR, name: '主角', description: '', personality: '', scenario: '' } },
  });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { name: '人物1', aliases: '', background: '', appearance: '', personality: '', notes: '{{user}}认识{{char}}，普通 user char。' }, { manualFields: [] });
  assert.equal(h.runtime.getState().people.find(item => item.entityId === target.id).profile.notes, '辛夷认识主角，普通 user char。');
  const raw = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.profilesByEntityId[target.id];
  assert.equal(raw.notes, '{{user}}认识{{char}}，普通 user char。', '旧记录只做展示投影，不迁移回写');
  await h.runtime.regenerateProfile(target.id);
  const history = JSON.parse(request.people[0].sourceFragments.find(item => item.kind === 'history').content);
  assert.equal(history.summary, '辛夷遇见主角，普通 user char。');
  assert.equal(history.sourceFloor, 1);
  assert.deepEqual(history.auxiliaryStateSnapshot, { stat_data: { 人物1: { 发色: '黑色' }, 另一人物: { 发色: '银色' } }, ejsSaved: { season: '秋' } });
  assert.equal(request.people[0].sourceFragments.find(item => item.kind === 'allowedWorldInfo').content, '{{user}}信任{{char}}，普通 user char。');
  assert.deepEqual(request.people[0].manualProfile, {});
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].background, '辛夷与主角，普通 user char。');
});

test('完整重整按人物标题与主次关键词选材，原样保留条件脚本、标签及40k尾段', async () => {
  const raw = `<unknown>开头<inner>${'设'.repeat(41000)}尾端</inner></unknown><think>排除块</think>`;
  let request;
  const make = (id, entryLabel, primaryKeys, content, extra = {}) => ({ id: `worldbook:${id}`, kind: 'worldbook', world: '角色设定', uid: id,
    permissionKey: `角色设定::${id}`, label: `角色设定 · ${entryLabel}`, entryLabel, primaryKeys, secondaryKeys: [], content, hostEnabled: true, ...extra });
  const candidates = [
    make('title', '人物1的人物小传', [], '<profile>标题命中</profile>'),
    make('primary', '无归属小标题', ['人物1'], '<setting>主键命中</setting>'),
    make('secondary', '另一个条目', [], '<setting>次键命中</setting>', { secondaryKeys: ['人物1别名'] }),
    make('profile', '娃娃', [], '```yaml\nchar_name:"人物1"\n```'),
    make('hobbies', '生活', [], '<% if (condition) { %>\n<人物1的兴趣爱好＞\n喜爱文学\n</人物1的兴趣爱好>\n<% } %>'),
    make('mention', '另一人物', [], '<人物10的朋友>\n姓名:"人物10"\n曾见过人物1\n</人物10的朋友>'),
    make('other', '人物10的资料', ['人物10'], '不应进入'),
    make('dynamic', '人物1条件资料', ['人物1'], '<% if (condition) { %>条件资料不可直接当成事实<% } %>'),
    make('disabled', '人物1禁用资料', ['人物1'], '禁用不应进入', { hostEnabled: false, availability: 'disabled' }),
    { ...make('excluded', '人物1排除书资料', ['人物1'], '排除书不应进入'), world: '排除书', permissionKey: '排除书::excluded' },
    make('long', '人物1完整资料', ['人物1'], raw),
  ];
  let scanOptions, prefilteredBooks;
  const h = harness({ permissionSettings: { sourceWorldInfoExcludedBooks: ['排除书'] }, sourceCandidates: candidates,
    scanner: async (_context, options) => { scanOptions = options; prefilteredBooks = options.filterBookNames(['角色设定', '排除书']); return { entries: [] }; },
    generate: async options => { request = JSON.parse(options.taskMessages[0].content); return { jsonData: { profiles: [{ personKey: 'person-1', name: '完整资料' }] } }; } });
  const id = h.peopleEntities[0].id;
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]); await h.runtime.regenerateProfile(id);
  assert.equal(scanOptions.complete, true); assert.equal(scanOptions.strict, true); assert.deepEqual(prefilteredBooks, ['角色设定']);
  const fragments = request.people[0].sourceFragments.filter(item => item.kind === 'allowedWorldInfo');
  const content = fragments.map(item => item.content).join('');
  assert.equal(request.allowedWorldInfo.length, 0);
  const expected = candidates.filter(candidate => !['mention', 'other', 'disabled', 'excluded'].includes(candidate.uid)).map(candidate => candidate.content).join('');
  assert.equal(content, expected);
  assert.doesNotMatch(content, /禁用不应进入|排除书不应进入|不应进入/u);
  assert.equal(h.runtime.getState().lastGenerationReport.worldInfoMatched, 7);
  assert.equal('worldInfoSkippedDynamic' in h.runtime.getState().lastGenerationReport, false);
});

test('缺档整理完整读取并逐字符发送许可世界书，不按人物关键词缩小原有范围', async () => {
  const raw = `  <mvu>保留 {{user}} 与 {{char}} </mvu>\n<% if (truthy) { %>条件原文<% } %>${'尾'.repeat(40005)}  `;
  const requests = []; let scanOptions;
  const h = harness({ many: false,
    scanner: async (_context, options) => { scanOptions = options; return { entries: [{ content: raw }] }; },
    sourceCandidates: [{ id: 'worldbook:unrelated', kind: 'worldbook', world: '无关设定书', uid: 'one', label: '与人物无关键词关系', content: raw }],
    generate: async options => { requests.push(JSON.parse(options.taskMessages[0].content)); return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1' }] } }; },
  });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([h.peopleEntities[0].id]); await h.runtime.generateMissingProfiles();
  const selected = requests.flatMap(request => request.people[0].sourceFragments.filter(item => item.kind === 'allowedWorldInfo')).map(item => item.content).join('');
  assert.equal(selected.length, raw.length);
  assert.equal(createHash('sha256').update(selected).digest('hex'), createHash('sha256').update(raw).digest('hex'));
  assert.equal(scanOptions.complete, true); assert.equal(scanOptions.strict, true);
  assert.match(requests[0].people[0].sourceFragments.find(item => item.kind === 'allowedWorldInfo').label, /无关设定书/u,
    '缺档入口继续发送许可范围内的全部条目，不按人物关键词筛选');
  assert.equal(h.runtime.getState().lastGenerationReport.worldInfoMatched, 1);
});

test('完整重整世界书读取不完整时零写档，且相关关键词避免单字与相邻数字误命中', async () => {
  const selected = selectRelevantWorldInfoCandidates([
    { entryLabel: '人物1个人设' }, { entryLabel: '人物10个人设' }, { entryLabel: '人物性格' },
  ], [{ currentName: '人物1', aliases: ['甲'] }]);
  assert.deepEqual(selected.map(item => item.entryLabel), ['人物1个人设']);
  const h = harness({ scanner: async () => { throw Object.assign(new Error('不完整'), { code: 'QQJ_PEOPLE_WORLDBOOK_INCOMPLETE' }); },
    generate: async () => assert.fail('世界书读取失败不得调用模型') });
  const id = h.peopleEntities[0].id;
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]);
  await h.runtime.saveProfile(id, { name: '原档' }, { manualFields: [] });
  const before = structuredClone(h.runtime.getState().profilesByEntityId[id]);
  const putsBefore = h.db.calls.filter(call => call[0] === 'put').length;
  await assert.rejects(h.runtime.regenerateProfile(id), /读取不完整/);
  assert.deepEqual(h.runtime.getState().profilesByEntityId[id], before);
  assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBefore);
});

test('头像独立保存于当前聊天，不把未建档人物误算为已整理且文字保存不会覆盖头像', async () => {
  const h = harness(); await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]);
  const avatar = 'data:image/png;base64,AAAA'; await h.runtime.saveAvatar(id, avatar);
  let state = h.runtime.getState(); assert.equal(state.people.find(item => item.entityId === id).avatar, avatar); assert.equal(state.profilesByEntityId[id], undefined); assert.equal(state.unprofiledSelectedCount, 1);
  await h.runtime.saveProfile(id, { name: '人工名', notes: '文字', aliases: '', background: '', appearance: '', personality: '' }, { manualFields: ['name', 'notes'] });
  assert.equal(h.runtime.getState().avatarsByEntityId[id], avatar);
  h.runtime.invalidate(); await h.runtime.refresh(); assert.equal(h.runtime.getState().avatarsByEntityId[id], avatar);
  await h.runtime.saveAvatar(id, null); assert.equal(h.runtime.getState().avatarsByEntityId[id], undefined);
});

test('已加载人物运行时按规范 entityId 批量读取头像，不读档、不查记忆投影', async () => {
  const h = harness(); await h.runtime.refresh();
  const [withAvatar, withoutAvatar] = h.peopleEntities;
  const avatar = `data:image/png;base64,${'A'.repeat(64 * 1024)}`;
  await h.runtime.saveAvatar(withAvatar.id, avatar);
  const readsBefore = h.memoryStateReads(), graphReadsBefore = h.foundationReads(), callsBefore = h.db.calls.length;

  assert.equal(typeof h.runtime.getPeopleAvatars, 'function', '人物运行时应提供窄头像 getter');
  const result = h.runtime.getPeopleAvatars([withAvatar.id, withoutAvatar.id, 'unknown-entity', withAvatar.id]);
  assert.deepEqual(result, { status: 'ready', chatId: CHAT_A, avatarsByEntityId: {
    [withAvatar.id]: avatar, [withoutAvatar.id]: null, 'unknown-entity': null,
  } });
  assert.equal(h.memoryStateReads(), readsBefore, '头像读取不调用通用 getState');
  assert.equal(h.foundationReads(), graphReadsBefore, '头像读取不查完整记忆图');
  assert.equal(h.db.calls.length, callsBefore, '头像读取不读写人物工作区后端');
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.avatarsByEntityId), true);
  assert.throws(() => { result.avatarsByEntityId[withAvatar.id] = 'tampered'; }, TypeError);
  assert.equal(h.runtime.getPeopleAvatars([withAvatar.id]).avatarsByEntityId[withAvatar.id], avatar,
    '只读返回不能改动已加载头像');

  h.runtime.invalidate();
  const unloadedGraphReads = h.foundationReads();
  const unloaded = h.runtime.getPeopleAvatars([withAvatar.id]);
  assert.equal(unloaded.status, 'not-ready');
  assert.deepEqual(unloaded.avatarsByEntityId, { [withAvatar.id]: null });
  assert.equal(h.memoryStateReads(), readsBefore, '未加载查询也不准备或读取记忆');
  assert.equal(h.foundationReads(), unloadedGraphReads, '未加载查询也不查完整记忆图');
  assert.equal(h.db.calls.length, callsBefore, '未加载查询不访问后端');
});

test('千人整理沿用现行来源边界，忽略退役逐条设置并守住宿主禁用与整本排除', async () => {
  let request;
  const worldbook = (id, world, content, hostEnabled = true) => ({
    id: `worldbook:${id}`, kind: 'worldbook', world, uid: id, permissionKey: `${world}::${id}`,
    label: `${world}条目`, content, hostEnabled, availability: hostEnabled ? 'enabled' : 'disabled',
  });
  const candidates = [
    worldbook('normal', '保留书', '普通启用'),
    worldbook('legacy-disabled', '保留书', '旧 disabled 仍应进入'),
    worldbook('legacy-false', '保留书', '旧 false 仍应进入'),
    worldbook('host-disabled', '保留书', '宿主禁用不得进入', false),
    worldbook('excluded', '排除书', '整本排除不得进入'),
  ];
  const permissionSettings = {
    sourceWorldInfoDisabledByChat: { [CHAT_A]: ['保留书::legacy-disabled'] },
    sourceWorldInfoOverridesByChat: { [CHAT_A]: {
      '保留书::legacy-false': false,
      '保留书::host-disabled': true,
      '排除书::excluded': true,
    } },
    sourceWorldInfoExcludedBooks: ['排除书'],
  };
  const h = harness({
    permissionSettings,
    sourceCandidates: candidates,
    generate: async options => {
      request = JSON.parse(options.taskMessages[0].content);
      return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1', aliases: [], background: '', appearance: '', personality: '', notes: '' }] } };
    },
  });
  await h.runtime.refresh();
  await h.runtime.setSelectedEntityIds([h.peopleEntities[0].id]);
  await h.runtime.generateMissingProfiles();
  assert.deepEqual(request.allowedWorldInfo.map(item => item.content), ['普通启用', '旧 disabled 仍应进入', '旧 false 仍应进入']);
  assert.deepEqual(h.sourceTrace.map(item => item[0]), ['scan', 'candidates', 'filter']);
});

test('坏回复不串人物且可重试，API 失败保留选择', async () => {
  let mode = 'bad';
  const h = harness({ generate: async () => {
    if (mode === 'api') throw new Error('上游失败');
    if (mode === 'bad') return { jsonData: { profiles: [{ personKey: 'unknown', name: '串档' }] } };
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '正确', aliases: [], background: '', appearance: '', personality: '', notes: '' }] } };
  } });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]);
  await assert.rejects(h.runtime.generateMissingProfiles(), error => error.code === 'QQJ_PEOPLE_GENERATION_BINDING_INVALID');
  assert.equal(h.runtime.getState().profilesByEntityId[id], undefined); assert.deepEqual(h.runtime.getState().selectedEntityIds, [id]);
  mode = 'api'; await assert.rejects(h.runtime.generateMissingProfiles(), /上游失败/); assert.deepEqual(h.runtime.getState().selectedEntityIds, [id]);
  mode = 'ok'; await h.runtime.generateMissingProfiles(); assert.equal(h.runtime.getState().profilesByEntityId[id].name, '正确');
});

test('生成在途时人工保存优先，结束重读 CAS 不覆盖人工资料', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ generate: async () => { await gate; return { jsonData: { profiles: [{ personKey: 'person-1', name: '模型名', aliases: [], background: '模型背景', appearance: '', personality: '', notes: '' }] } }; } });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]);
  const pending = h.runtime.generateMissingProfiles();
  await new Promise(resolve => setImmediate(resolve));
  await h.runtime.saveProfile(id, { name: '人工名', aliases: '', background: '', appearance: '', personality: '', notes: '人工保存' });
  release(); await pending;
  const profile = h.runtime.getState().profilesByEntityId[id]; assert.equal(profile.name, '人工名'); assert.equal(profile.source, 'manual'); assert.equal(profile.notes, '人工保存');
  assert.deepEqual(h.runtime.getState().lastGenerationReport, { requested: 1, saved: 0, worldInfoMatched: 1, missing: 0, conflicts: 0, invalid: 0, unknown: 0, skipped: 1 }, 'CAS 重读后跳过的人工资料不能算作本次保存');
});

test('重新整理在途时新增的人工修改与人工清空仍以最新 CAS 档案为准', async () => {
  let mode = 'initial', release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ generate: async () => {
    if (mode === 'initial') return { jsonData: { profiles: [{ personKey: 'person-1', name: '旧名', background: '旧背景', notes: '旧补充' }] } };
    await gate;
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '模型新名', background: '模型新背景', notes: '模型新补充', likes: '雨天' }] } };
  } });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]); await h.runtime.generateMissingProfiles();
  mode = 'regenerate';
  const pending = h.runtime.regenerateProfile(id); await new Promise(resolve => setImmediate(resolve));
  await h.runtime.saveProfile(id, { background: '人工新背景', notes: '' }, { manualFields: ['background', 'notes'] });
  release(); await pending;
  const profile = h.runtime.getState().profilesByEntityId[id];
  assert.equal(profile.name, '模型新名'); assert.equal(profile.likes, '雨天');
  assert.equal(profile.background, '人工新背景'); assert.equal(profile.notes, '');
  assert.deepEqual(profile.manualFields, ['background', 'notes']);
});

test('单人重整没有有效字段时不清空旧AI档案', async () => {
  let mode = 'initial';
  const h = harness({ generate: async () => ({ jsonData: { profiles: [mode === 'initial'
    ? { personKey: 'person-1', name: '旧AI姓名', background: '旧AI背景' }
    : { personKey: 'person-1' }] } }) });
  const id = h.peopleEntities[0].id; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([id]);
  await h.runtime.generateMissingProfiles(); const before = structuredClone(h.runtime.getState().profilesByEntityId[id]);
  mode = 'empty'; await h.runtime.regenerateProfile(id);
  assert.deepEqual(h.runtime.getState().profilesByEntityId[id], before);
});

test('删除目标后到达的生成人物结果不复活档案', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ generate: async () => { await gate; return { jsonData: { profiles: [{ personKey: 'person-1', name: '迟到档案' }] } }; } });
  const id = h.peopleEntities[0].id; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([id]);
  const pending = h.runtime.generateMissingProfiles(); await new Promise(resolve => setImmediate(resolve));
  const key = `chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`;
  const latest = structuredClone(h.db.records.get(key)); latest.revision += 1; latest.data.selectedEntityIds = [];
  latest.data.deletedEntityIds = [id]; delete latest.data.profilesByEntityId[id]; h.db.records.set(key, latest);
  release(); await pending;
  assert.equal(h.db.records.get(key).data.profilesByEntityId[id], undefined);
  assert.deepEqual(h.runtime.getState().deletedEntityIds, [id]);
});

test('切聊天会取消在途整理，迟到结果不写旧聊天也不串入新聊天', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ generate: async () => { await gate; return { jsonData: { profiles: [{ personKey: 'person-1', name: '迟到', aliases: [], background: '', appearance: '', personality: '', notes: '' }] } }; } });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]);
  const pending = h.runtime.generateMissingProfiles(); await new Promise(resolve => setImmediate(resolve));
  h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' }); h.runtime.invalidate(); release();
  await assert.rejects(pending, error => ['QQJ_PEOPLE_STALE', 'AbortError'].includes(error.code || error.name));
  assert.equal(h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.profilesByEntityId[id], undefined);
  assert.equal(h.db.records.has(`chat-${CHAT_B}/${PEOPLE_WORKSPACE_RECORD_ID}`), false);
});

test('外部页面改过同一选择或同一人物资料时拒绝静默覆盖', async () => {
  const h = harness(); await h.runtime.refresh(); const [first, second] = h.peopleEntities;
  await h.runtime.setSelectedEntityIds([first.id]);
  const key = `chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`;
  let envelope = h.db.records.get(key); envelope = structuredClone(envelope); envelope.revision += 1; envelope.data.selectedEntityIds = [second.id]; envelope.data.updatedAt = '2026-09-06T00:00:01.000Z'; h.db.records.set(key, envelope);
  await assert.rejects(h.runtime.setSelectedEntityIds([first.id, second.id]), error => error.code === 'QQJ_PEOPLE_SELECTION_CONFLICT');
  h.runtime.invalidate(); await h.runtime.refresh();
  await h.runtime.saveProfile(second.id, { name: '原资料', aliases: '', background: '', appearance: '', personality: '', notes: '' });
  envelope = structuredClone(h.db.records.get(key)); envelope.revision += 1; envelope.data.profilesByEntityId[second.id].name = '其他页面资料'; envelope.data.profilesByEntityId[second.id].updatedAt = '2026-09-06T00:00:02.000Z'; envelope.data.updatedAt = '2026-09-06T00:00:02.000Z'; h.db.records.set(key, envelope);
  await assert.rejects(h.runtime.saveProfile(second.id, { name: '本页迟到资料', aliases: '', background: '', appearance: '', personality: '', notes: '' }), error => error.code === 'QQJ_PEOPLE_PROFILE_CONFLICT');
  assert.equal(h.db.records.get(key).data.profilesByEntityId[second.id].name, '其他页面资料');
});

test('切聊天期间迟到的关注保存仍被身份守卫拦截', async () => {
  let releasePut, markPut;
  const putGate = new Promise(resolve => { releasePut = resolve; });
  const putStarted = new Promise(resolve => { markPut = resolve; });
  const h = harness(); await h.runtime.refresh({ refreshMemory: false });
  h.db.hooks.beforePut = async () => { markPut(); await putGate; };
  const pending = h.runtime.setSelectedEntityIds([h.peopleEntities[0].id]);
  await putStarted;
  h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' }); h.runtime.invalidate(); releasePut();
  await assert.rejects(pending, error => ['AbortError', 'QQJ_PEOPLE_STALE'].includes(error.name === 'AbortError' ? error.name : error.code));
  assert.equal(h.db.records.has(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`), false);
  assert.equal(h.db.records.has(`chat-${CHAT_B}/${PEOPLE_WORKSPACE_RECORD_ID}`), false);
});

test('每十个稳定AI楼触发一次共享原文粗扫，摘要不参与筛楼', async () => {
  const requests = [];
  const h = harness({ generate: async options => { const request = JSON.parse(options.taskMessages[0].content); requests.push(request); return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, appearance: '有明确新事实' })) } }; } });
  await h.runtime.refresh({ refreshMemory: false });
  const [first, second] = h.peopleEntities;
  await h.runtime.setSelectedEntityIds([first.id, second.id]);
  await h.markProfileInitialized([first.id, second.id]); h.setMainGenerationActive(false);
  for (const target of [first, second]) await h.runtime.saveProfile(target.id, { name: target.displayName, aliases: '', background: '既有基础资料', appearance: '', personality: '', notes: '' });
  const floors = Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `第${index + 1}楼正文外貌` } }));
  const checkpoint = { inputFingerprints: floors.map((floor, index) => ({ floorId: floor.id, ...(index === 0 ? { memoryExcluded: true } : {}) })) };
  h.setReachable({ ...h.reachable, floors, checkpoint, floorMemories: [] });
  h.notifyFoundation(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.length, 0, '九个有效楼加一个排除楼仍不到十楼');
  h.setReachable({ ...h.reachable, floors: [...floors, { id: ids[10], assistantSeq: 11, content: { canonicalContent: '第十一楼正文，摘要失败也有外貌' } }], checkpoint: { inputFingerprints: [...checkpoint.inputFingerprints, { floorId: ids[10] }] }, floorMemories: [] });
  h.notifyFoundation(); h.notifyFoundation();
  await waitFor(() => requests.length === 1 && h.runtime.getState().active === null);
  assert.equal(requests.length, 1); assert.equal(requests[0].people.length, 2, '多个选中人物共用一次请求');
  assert.equal(requests[0].recentFloors.length, 10);
  assert.match(JSON.stringify(requests[0].recentFloors), /第十一楼正文，摘要失败也有外貌/);
  assert.equal(JSON.stringify(requests[0].recentFloors).includes('第1楼正文外貌'), false, '排除楼不进入身份资料输入');
  assert.match(JSON.stringify(requests[0].recentFloors), /第2楼正文外貌/);
  assert.equal(Object.hasOwn(requests[0], 'summaryUpdates'), false);
  assert.equal(Object.hasOwn(requests[0], 'allowedWorldInfo'), false);
  assert.equal(Object.hasOwn(requests[0], 'characterCard'), false, '十楼粗扫不附加完整角色卡');
  assert.ok(requests[0].people.every(person => !Object.hasOwn(person, 'characterCard') && !Object.hasOwn(person, 'sourceFragments')));
});

test('自动原文粗扫只在可用图建立计数基线，旧楼恢复不当成新增楼', async t => {
  for (const baseline of [null, 0]) await t.test(baseline === null ? '未知基线恢复旧20楼' : '真实空档从0楼开始', async t => {
    const requests = [];
    const h = harness({ generate: async options => {
      const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
      return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey })) } };
    } });
    t.after(() => h.runtime.destroy());
    const target = h.peopleEntities[0];
    await h.runtime.refresh({ refreshMemory: false });
    await h.runtime.setSelectedEntityIds([target.id]); await h.markProfileInitialized(target.id);
    const base = h.reachable;
    const floors = Array.from({ length: 30 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1,
      content: { canonicalContent: `第${index + 1}楼原文` } }));
    const graph = count => ({ ...base, floors: floors.slice(0, count),
      checkpoint: { inputFingerprints: floors.slice(0, count).map(floor => ({ floorId: floor.id })) } });
    const quiet = () => new Promise(resolve => setTimeout(resolve, 25));
    h.setReachable(baseline === null ? null : graph(0)); h.runtime.invalidate();
    await h.runtime.refresh({ refreshMemory: false });
    h.setMainGenerationActive(false);
    const knownCount = baseline === null ? 20 : 0;
    h.setReachable(graph(knownCount)); h.notifyFoundation(); h.notifyFoundation(); await quiet();
    assert.equal(requests.length, 0, '首次可用图只建立基线，恢复旧楼不派发');
    await h.runtime.refresh({ refreshMemory: false }); h.notifyFoundation(); await quiet();
    assert.equal(requests.length, 0, '同聊天重复ready和刷新不派发');
    h.setReachable(graph(knownCount + 9)); h.notifyFoundation(); await quiet();
    await h.runtime.refresh({ refreshMemory: false });
    assert.equal(requests.length, 0, '实际新增九楼仍不派发，刷新也不重置已知基线');
    h.setReachable(graph(knownCount + 10)); h.notifyFoundation(); h.notifyFoundation();
    await waitFor(() => requests.length === 1 && h.runtime.getState().active === null);
    assert.match(requests[0].task, /最近稳定AI楼及其冻结前置USER原文粗扫/);
    assert.deepEqual(requests[0].recentFloors.map(floor => floor.sourceFloor),
      Array.from({ length: 10 }, (_, index) => knownCount + index + 1));
    await h.runtime.refresh({ refreshMemory: false }); h.notifyFoundation(); h.notifyFoundation(); await quiet();
    assert.equal(requests.length, 1, '十楼窗口只派发一次，同ID重复ready不重派');
  });
});

test('十楼粗扫每个请求准备与CAS保存阶段只投影一次3901规模人物楼层', async () => {
  let request, passesAtRequest = 0, visitsAtRequest = 0;
  let projectionPasses = 0, memoryVisits = 0;
  const h = harness({ generate: async options => {
    request = JSON.parse(options.taskMessages[0].content);
    passesAtRequest = projectionPasses; visitsAtRequest = memoryVisits;
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, appearance: '有明确新事实' })) } };
  } });
  const [first, second] = h.peopleEntities;
  const floorRecord = index => ({ id: `floor-${String(index + 1).padStart(4, '0')}`, assistantSeq: index + 1,
    content: { canonicalContent: `楼${index + 1}短正文` } });
  const memoryRecord = (floor, index) => ({ floorId: floor.id, assistantSeq: index + 1, recordStatus: 'active',
    summary: { effectiveSource: 'ai', aiText: '' }, participants: [{ entityId: first.id }, { entityId: second.id }] });
  const initialFloors = Array.from({ length: 3891 }, (_, index) => floorRecord(index));
  h.setReachable({ ...h.reachable, floors: initialFloors, floorMemories: initialFloors.map(memoryRecord) });
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([first.id, second.id]);
  await h.markProfileInitialized([first.id, second.id]);
  h.setMainGenerationActive(false);

  const floors = Array.from({ length: 3901 }, (_, index) => floorRecord(index));
  const memories = floors.map(memoryRecord);
  const countedMemories = new Proxy(memories, {
    get(target, property, receiver) {
      if (property !== Symbol.iterator) return Reflect.get(target, property, receiver);
      const stack = new Error().stack ?? '';
      if (!stack.includes('candidateProjection')) return target[Symbol.iterator].bind(target);
      projectionPasses += 1;
      const iterate = target[Symbol.iterator].bind(target);
      return function* () {
        for (const memory of iterate()) { memoryVisits += 1; yield memory; }
      };
    },
  });
  h.setReachable({ ...h.reachable, floors, floorMemories: countedMemories });
  h.notifyFoundation();
  const deadline = Date.now() + 5000;
  while ((!request || h.runtime.getState().active !== null) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(request && h.runtime.getState().active === null, `未完成粗扫：${JSON.stringify({ active: h.runtime.getState().active, error: h.runtime.getState().lastError?.message,
    selected: h.runtime.getState().selectedEntityIds, profiled: h.runtime.getState().people.filter(person => person.selected).map(person => ({ id: person.entityId, profiled: person.profiled, material: person.profile?.notes })) })}`);

  assert.equal(initialFloors.length, 3891); assert.equal(floors.length, 3901);
  assert.equal(memories.length, floors.length);
  assert.ok(memories.every((memory, index) => memory.floorId === floors[index].id && memory.assistantSeq === floors[index].assistantSeq));
  assert.equal(request.people.length, 2); assert.equal(h.runtime.getState().profilesByEntityId[first.id].appearance, '有明确新事实');
  assert.equal(h.runtime.getState().profilesByEntityId[second.id].appearance, '有明确新事实');
  assert.equal(passesAtRequest, 2, '目标选择与同批请求资料各投影一次');
  assert.equal(visitsAtRequest, 2 * floors.length);
  assert.equal(projectionPasses, 5, '请求及CAS各复用单次候选投影，之后固定任务目标与当前页面各更新一次');
  assert.equal(memoryVisits, 5 * floors.length);
});

test('新增选择只为真实空档自动首次整理，并排除宿主关闭世界书条目', async () => {
  const requests = [];
  const h = harness({ generate: async options => {
    const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    return { jsonData: { profiles: [{ personKey: 'person-1' }] } };
  }, sourceCandidates: [
    { id: 'worldbook:open', kind: 'worldbook', world: '人物设定', label: '人物1经历', primaryKeys: ['人物1'], hostEnabled: true, availability: 'enabled', content: '允许的设定片段' },
    { id: 'worldbook:profile', kind: 'worldbook', world: '人物设定', label: '主设', hostEnabled: true, availability: 'enabled', content: 'char_name:"人物1"\n仅正文归属' },
    { id: 'worldbook:closed', kind: 'worldbook', world: '人物设定', label: '未启用', hostEnabled: false, availability: 'disabled', content: 'char_name:"人物1"\n宿主已关闭的秘密' },
  ], permissionSettings: {} });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([target.id]); h.setMainGenerationActive(false);
  await waitFor(() => Boolean(h.runtime.getState().profileMaterialProgressByEntityId[target.id]) && h.runtime.getState().active === null);
  assert.equal(requests.length, 1); assert.match(JSON.stringify(requests[0]), /允许的设定片段/);
  assert.match(JSON.stringify(requests[0]), /仅正文归属/u);
  assert.doesNotMatch(JSON.stringify(requests[0]), /宿主已关闭的秘密/);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id], undefined, '合法空结果只留下完成见证，不创建空壳档案');
  await h.runtime.setSelectedEntityIds([]); await h.runtime.setSelectedEntityIds([target.id]);
  h.runtime.invalidate(); await h.runtime.refresh({ refreshMemory: false });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.length, 1, '取消再选与普通重载不重复首次整理');
});

test('新增选择遇到非空档案时不自动首次整理，即使没有完成见证', async () => {
  let calls = 0;
  const h = harness({ generate: async () => { calls++; return { jsonData: { profiles: [{ personKey: 'person-1', notes: '不应覆盖' }] } }; } });
  const [alreadyNonempty, filledWhileQueued] = h.peopleEntities; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.saveProfile(alreadyNonempty.id, { notes: '已有基础资料' });
  h.setMainGenerationActive(true); await h.runtime.setSelectedEntityIds([alreadyNonempty.id, filledWhileQueued.id]);
  await h.runtime.saveProfile(filledWhileQueued.id, { notes: '排队期间人工建档' });
  h.setMainGenerationActive(false); await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls, 0);
  assert.equal(h.runtime.getState().profilesByEntityId[alreadyNonempty.id].notes, '已有基础资料');
  assert.equal(h.runtime.getState().profilesByEntityId[filledWhileQueued.id].notes, '排队期间人工建档');
  assert.equal(h.runtime.getState().profileMaterialProgressByEntityId[alreadyNonempty.id], undefined);
  assert.equal(h.runtime.getState().profileMaterialProgressByEntityId[filledWhileQueued.id], undefined);
});

test('首次自动请求等待期间人工建成非空档时，跳过迟到 patch 和完成见证', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }); let calls = 0;
  const h = harness({ generate: async () => {
    calls++; await gate;
    return { jsonData: { profiles: [{ personKey: 'person-1', notes: '迟到自动资料' }] } };
  } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([target.id]); h.setMainGenerationActive(false);
  await waitFor(() => h.runtime.getState().active?.kind === 'generating');
  await h.runtime.saveProfile(target.id, { notes: '请求期间人工建档' }, { manualFields: ['notes'] });
  release(); await waitFor(() => h.runtime.getState().active === null);
  assert.equal(calls, 1);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].notes, '请求期间人工建档');
  assert.equal(h.runtime.getState().profileMaterialProgressByEntityId[target.id], undefined);
});

test('十楼粗扫跳过无档、全空和仅姓名别名头像档，空档窗口不重试也不写入', async () => {
  let calls = 0;
  const h = harness({ generate: async () => { calls++; return { jsonData: { profiles: [{ personKey: 'person-1', notes: '不应收到请求' }] } }; } });
  const [missing, empty, avatarOnly] = h.peopleEntities; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([missing.id, empty.id, avatarOnly.id]);
  await h.markProfileInitialized(missing.id, { profileExists: false });
  await h.markProfileInitialized(empty.id, { material: false });
  await h.markProfileInitialized(avatarOnly.id, { material: false });
  await h.runtime.saveAvatar(avatarOnly.id, 'data:image/png;base64,AAAA');
  h.setMainGenerationActive(false);
  const floors = Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` } }));
  h.setReachable({ ...h.reachable, floors, floorMemories: [] });
  const putsBefore = h.db.calls.filter(call => call[0] === 'put').length;
  h.notifyFoundation(); h.notifyFoundation(); await new Promise(resolve => setTimeout(resolve, 25));
  h.notifyFoundation(); h.notifyFoundation(); await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls, 0, '无基础资料目标不得发起粗扫');
  assert.equal(h.runtime.getState().profilesByEntityId[missing.id], undefined, '只有完成进度但无档案仍为空档');
  for (const person of [empty, avatarOnly]) {
    const profile = h.runtime.getState().profilesByEntityId[person.id];
    assert.ok(profile.name.trim() && profile.aliases.trim());
    assert.ok(PEOPLE_PROFILE_FIELDS.slice(2).every(field => !profile[field].trim()), '姓名和别名不能代替基础资料');
  }
  assert.ok(h.runtime.getState().avatarsByEntityId[avatarOnly.id]);
  assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBefore, '空档粗扫不做存档写入');
});

test('十楼粗扫混合池只发送有实际基础资料的人物', async () => {
  let request, calls = 0;
  const h = harness({ generate: async options => {
    calls++; request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', notes: '补充现有资料' }] } };
  } });
  const [hasMaterial, identityOnly, missing] = h.peopleEntities; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([hasMaterial.id, identityOnly.id, missing.id]);
  await h.markProfileInitialized(hasMaterial.id);
  await h.markProfileInitialized(identityOnly.id, { material: false });
  await h.markProfileInitialized(missing.id, { profileExists: false });
  h.setMainGenerationActive(false);
  h.setReachable({ ...h.reachable, floors: Array.from({ length: 10 }, (_, index) => ({
    id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` },
  })), floorMemories: [] });
  h.notifyFoundation(); h.notifyFoundation(); await waitFor(() => calls === 1 && h.runtime.getState().active === null);
  assert.equal(request.people.length, 1);
  assert.equal(request.people[0].currentName, h.runtime.getState().profilesByEntityId[hasMaterial.id].name);
  assert.equal(calls, 1);
  assert.equal(h.runtime.getState().profilesByEntityId[identityOnly.id].notes, '');
  assert.equal(h.runtime.getState().profilesByEntityId[missing.id], undefined);
  assert.equal(h.runtime.getState().profilesByEntityId[hasMaterial.id].notes, '补充现有资料');
});

test('粗扫等待期间基础资料被人工清空时，迟到回复不得重新建档', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }); let calls = 0;
  const h = harness({ generate: async () => {
    calls++; await gate;
    return { jsonData: { profiles: [{ personKey: 'person-1', background: '迟到补建' }] } };
  } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([target.id]); await h.markProfileInitialized(target.id); h.setMainGenerationActive(false);
  h.setReachable({ ...h.reachable, floors: Array.from({ length: 10 }, (_, index) => ({
    id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` },
  })), floorMemories: [] });
  h.notifyFoundation(); h.notifyFoundation(); await waitFor(() => h.runtime.getState().active?.kind === 'generating');
  await h.runtime.saveProfile(target.id, { notes: '' }, { manualFields: ['notes'] });
  release(); await waitFor(() => h.runtime.getState().active === null);
  const profile = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(calls, 1); assert.equal(profile.notes, ''); assert.equal(profile.background, '');
  assert.equal(h.runtime.getState().lastGenerationReport.saved, 0);
});

test('首次自动和手动完整整理仍能从空档建立人物资料', async () => {
  const automatic = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'person-1', notes: '首次完整整理' }] } }) });
  const target = automatic.peopleEntities[0]; await automatic.runtime.refresh({ refreshMemory: false });
  await automatic.runtime.setSelectedEntityIds([target.id]); automatic.setMainGenerationActive(false);
  await waitFor(() => automatic.runtime.getState().active === null && Boolean(automatic.runtime.getState().profileMaterialProgressByEntityId[target.id]));
  assert.equal(automatic.runtime.getState().profilesByEntityId[target.id].notes, '首次完整整理');

  const manual = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'person-1', notes: '手动完整整理' }] } }) });
  const manualTarget = manual.peopleEntities[0]; await manual.runtime.refresh({ refreshMemory: false });
  await manual.runtime.setSelectedEntityIds([manualTarget.id]); await manual.markProfileInitialized(manualTarget.id, { material: false });
  await manual.runtime.regenerateProfile(manualTarget.id);
  assert.equal(manual.runtime.getState().profilesByEntityId[manualTarget.id].notes, '手动完整整理');
});

test('多人首次整理在 memoryWorkBusy 解除时合为一笔', async () => {
  let releaseFirst, active = 0, maximumActive = 0;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const requests = [];
  const h = harness({ generate: async options => {
    active++; maximumActive = Math.max(maximumActive, active);
    const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    if (requests.length === 1) await firstGate;
    active--;
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, notes: '首档完成' })) } };
  } });
  const [first, second] = h.peopleEntities;
  h.setMemoryState({ memoryWorkBusy: true }, false); await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([first.id, second.id]); h.setMainGenerationActive(false);
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(requests.length, 0, '记忆整理忙时保持待办');
  h.setMemoryState({ memoryWorkBusy: false });
  await waitFor(() => requests.length === 1);
  assert.equal(requests[0].people.length, 2);
  releaseFirst();
  await waitFor(() => h.runtime.getState().active === null);
  assert.equal(requests.length, 1);
  assert.equal(maximumActive, 1);
  assert.deepEqual(new Set(requests[0].people.map(person => person.currentName)), new Set([first.displayName, second.displayName]));
  assert.ok(h.runtime.getState().profileMaterialProgressByEntityId[first.id]);
  assert.ok(h.runtime.getState().profileMaterialProgressByEntityId[second.id]);
});

test('首次多人回复局部字段类型错保有效文字，失败目标不记为完整且可单人重整', async () => {
  let calls = 0;
  const h = harness({ generate: async options => {
    calls++; const request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: request.people.map((person, index) => ({ personKey: person.personKey, notes: '有效文字', ...(calls === 1 && index === 0 ? { aliases: {} } : { aliases: [] }) })) } };
  } });
  const [first, second] = h.peopleEntities; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([first.id, second.id]); h.setMainGenerationActive(false);
  await waitFor(() => calls === 1 && h.runtime.getState().active === null);
  let state = h.runtime.getState();
  assert.equal(state.profilesByEntityId[first.id].notes, '有效文字');
  assert.equal(state.profileMaterialProgressByEntityId[first.id], undefined);
  assert.ok(state.profileMaterialProgressByEntityId[second.id]);
  assert.equal(state.lastGenerationReport.invalid, 1);
  await h.runtime.regenerateProfile(first.id);
  assert.equal(calls, 2); assert.equal(h.runtime.getState().lastGenerationReport.requested, 1);
});

test('旧聊天已有选择但没有首次整理见证时，刷新与空闲都不补扫', async () => {
  let calls = 0;
  const h = harness({ generate: async () => { calls++; return { jsonData: { profiles: [{ personKey: 'person-1' }] } }; } });
  const target = h.peopleEntities[0]; await h.seedSelectedWithoutProgress(target.id); h.setMainGenerationActive(false);
  await new Promise(resolve => setTimeout(resolve, 25));
  await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.refresh({ refreshMemory: false });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls, 0, '仅新增选择触发首次自动整理，旧选择不后台补扫');
});

test('同批首次人物逐人接卷，漏答可单补，取消关注和在途人工档不被覆盖', async () => {
  let release, request;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ generate: async options => {
    request = JSON.parse(options.taskMessages[0].content); await gate;
    return { jsonData: { profiles: request.people.slice(0, 3).map(person => ({ personKey: person.personKey, notes: '模型首档' })) } };
  } });
  const targets = h.peopleEntities.slice(0, 4);
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds(targets.map(person => person.id)); h.setMainGenerationActive(false);
  await waitFor(() => Boolean(request));
  assert.equal(request.people.length, 4);
  await h.runtime.setSelectedEntityIds(targets.filter((_, index) => index !== 1).map(person => person.id));
  await h.runtime.saveProfile(targets[2].id, { notes: '在途人工资料' });
  release(); await waitFor(() => h.runtime.getState().active === null);
  const state = h.runtime.getState();
  assert.equal(state.profilesByEntityId[targets[0].id].notes, '模型首档');
  assert.equal(state.profilesByEntityId[targets[1].id], undefined);
  assert.equal(state.profilesByEntityId[targets[2].id].notes, '在途人工资料');
  assert.equal(state.profilesByEntityId[targets[3].id], undefined);
  assert.equal(state.profileMaterialProgressByEntityId[targets[3].id], undefined);
  assert.equal(state.lastGenerationReport.missing, 1);
});

test('首次整理期间正文增长仍保存本次成功见证，取消再选不重复请求', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }); let calls = 0;
  const h = harness({ generate: async options => {
    calls++; await gate;
    return { jsonData: { profiles: [{ personKey: 'person-1', background: '首次整理结果' }] } };
  } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([target.id]); h.setMainGenerationActive(false);
  await waitFor(() => h.runtime.getState().active?.kind === 'generating');
  h.setReachable({ ...h.reachable, floors: [{ id: ids[10], assistantSeq: 11, content: { canonicalContent: '首次请求开始后新增正文' } }] });
  release(); await waitFor(() => h.runtime.getState().active === null && Boolean(h.runtime.getState().profileMaterialProgressByEntityId[target.id]));
  await h.runtime.setSelectedEntityIds([]); await h.runtime.setSelectedEntityIds([target.id]);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls, 1); assert.equal(h.runtime.getState().profilesByEntityId[target.id].background, '首次整理结果');
});

test('取消选择会阻止首次整理迟到结果与完成进度落档', async () => {
  let release, announceRequest; const gate = new Promise(resolve => { release = resolve; }); let calls = 0;
  const requestStarted = new Promise(resolve => { announceRequest = resolve; });
  const h = harness({ generate: async () => { calls++; announceRequest(); await gate; return { jsonData: { profiles: [{ personKey: 'person-1', name: '迟到结果' }] } }; } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([target.id]); h.setMainGenerationActive(false);
  await requestStarted;
  await h.runtime.setSelectedEntityIds([]); release(); await waitFor(() => h.runtime.getState().active === null);
  assert.equal(calls, 1); assert.equal(h.runtime.getState().profilesByEntityId[target.id], undefined);
  assert.equal(h.runtime.getState().profileMaterialProgressByEntityId[target.id], undefined);
});

test('首次整理切聊天或关闭时丢弃迟到结果与完成进度', async () => {
  for (const lifecycle of ['chat-change', 'disable']) {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const h = harness({ generate: async () => { await gate; return { jsonData: { profiles: [{ personKey: 'person-1', name: '迟到资料' }] } }; } });
    const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
    await h.runtime.setSelectedEntityIds([target.id]); h.setMainGenerationActive(false);
    await waitFor(() => h.runtime.getState().active?.kind === 'generating');
    if (lifecycle === 'chat-change') {
      h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' }); h.runtime.invalidate();
    } else await h.runtime.setEnabled(false);
    release(); await new Promise(resolve => setImmediate(resolve));
    const record = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`);
    assert.equal(record.data.profilesByEntityId[target.id], undefined, `${lifecycle} 后不保存迟到资料`);
    assert.equal(record.data.profileMaterialProgressByEntityId[target.id], undefined, `${lifecycle} 后不记录完成见证`);
  }
});

test('排队中的首次整理随合并或删除取消', async () => {
  const requests = [];
  const h = harness({ generate: async options => { requests.push(options); return { jsonData: { profiles: [{ personKey: 'person-1', name: '不应保存' }] } }; } });
  await h.runtime.refresh({ refreshMemory: false }); const [source, target, removed] = h.peopleEntities;
  await h.runtime.setSelectedEntityIds([source.id, target.id, removed.id]);
  await h.runtime.mergePeople(source.id, target.id, 'target');
  await h.runtime.deletePerson(removed.id);
  h.setMainGenerationActive(false); await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(requests.length, 0, '合并双方与删除人物的待办都被清除');
  assert.equal(h.runtime.getState().profilesByEntityId[target.id], undefined);
});

test('首次整理失败只提示一次，用户仍可手动重整恢复', async () => {
  let calls = 0;
  const h = harness({ generate: async () => {
    calls++;
    if (calls === 1) throw new Error('模拟首次整理失败');
    return { jsonData: { profiles: [{ personKey: 'person-1', background: '手动恢复成功' }] } };
  } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([target.id]); h.setMainGenerationActive(false);
  await waitFor(() => calls === 1 && h.runtime.getState().active === null);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls, 1); assert.match(h.runtime.getState().lastError?.message ?? '', /模拟首次整理失败/);
  await h.runtime.regenerateProfile(target.id);
  assert.equal(calls, 2); assert.equal(h.runtime.getState().profilesByEntityId[target.id].background, '手动恢复成功');
  assert.ok(h.runtime.getState().profileMaterialProgressByEntityId[target.id]);
});

test('轻量原文预算优先保留最新楼，单楼超限时明确标记截取', async () => {
  let request;
  const h = harness({ generate: async options => { request = JSON.parse(options.taskMessages[0].content); return { jsonData: { profiles: [{ personKey: 'person-1' }] } }; } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([target.id]);
  await h.markProfileInitialized(target.id); h.setMainGenerationActive(false);
  const before = structuredClone(h.runtime.getState().profilesByEntityId[target.id]);
  const floors = Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `${index === 9 ? '最新楼' : '旧楼'}${'甲'.repeat(index === 9 ? 25000 : 100)}` } }));
  h.setReachable({ ...h.reachable, floors, floorMemories: [] }); h.notifyFoundation(); h.notifyFoundation();
  await waitFor(() => Boolean(request) && h.runtime.getState().active === null, () => JSON.stringify(h.runtime.getState()));
  assert.equal(request.recentFloors.length, 1); assert.equal(request.recentFloors[0].sourceFloor, 10);
  assert.match(request.recentFloors[0].excerpt, /后文省略/); assert.ok(request.recentFloors[0].content.length <= 19000);
});

test('自动原文请求失败不因同一通知重试，新增十楼后再尝试', async () => {
  let calls = 0;
  const h = harness({ generate: async () => { calls++; if (calls === 1) throw new Error('模拟失败'); return { jsonData: { profiles: [{ personKey: 'person-1' }] } }; } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([target.id]);
  await h.markProfileInitialized(target.id); h.setMainGenerationActive(false);
  const publish = count => { h.setReachable({ ...h.reachable, floors: Array.from({ length: count }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` } })), floorMemories: [] }); h.notifyFoundation(); h.notifyFoundation(); };
  publish(10); await waitFor(() => calls === 1 && h.runtime.getState().active === null);
  h.notifyFoundation(); h.notifyFoundation(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls, 1);
  publish(20); await waitFor(() => calls === 2 && h.runtime.getState().active === null);
});

test('粗扫请求期间原文变化时丢弃迟到结果', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ generate: async () => { await gate; return { jsonData: { profiles: [{ personKey: 'person-1', name: '基于旧正文的迟到名' }] } }; } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([target.id]);
  await h.markProfileInitialized(target.id); h.setMainGenerationActive(false);
  const before = structuredClone(h.runtime.getState().profilesByEntityId[target.id]);
  const floors = Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` } }));
  h.setReachable({ ...h.reachable, floors, floorMemories: [] }); h.notifyFoundation();
  await waitFor(() => h.runtime.getState().active?.kind === 'generating');
  h.setReachable({ ...h.reachable, floors: floors.map((floor, index) => index === 9
    ? { ...floor, content: { canonicalContent: '请求期间被用户修改的新正文' } } : floor), floorMemories: [] });
  release(); await waitFor(() => h.runtime.getState().active === null);
  assert.deepEqual(h.runtime.getState().profilesByEntityId[target.id], before, '资料档案保持原样，迟到姓名未写入');
});

test('未选择人物不自动建档，已选人物的人工填写与人工清空优先', async () => {
  let calls = 0;
  const h = harness({ generate: async options => {
    calls++;
    const request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, name: `模型名${calls}`, notes: `模型笔记${calls}` })) } };
  } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false });
  const publish = count => { h.setReachable({ ...h.reachable, floors: Array.from({ length: count }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` } })), floorMemories: [] }); h.notifyFoundation(); };
  publish(10); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls, 0, '未选人物不请求');
  await h.runtime.saveProfile(target.id, { background: '稳定基础资料' });
  await h.runtime.saveProfile(target.id, { name: '旧AI名', notes: '人工笔记' }, { manualFields: ['notes'] });
  await h.runtime.setSelectedEntityIds([target.id]); h.setMainGenerationActive(false);
  publish(20); await waitFor(() => calls === 1 && h.runtime.getState().active === null);
  let profile = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(profile.name, '模型名1'); assert.equal(profile.notes, '人工笔记'); assert.equal(profile.background, '稳定基础资料'); assert.deepEqual(profile.manualFields, ['background', 'notes']);
  await h.runtime.saveProfile(target.id, { notes: '' }, { manualFields: ['notes'] });
  publish(30); await waitFor(() => calls === 2 && h.runtime.getState().active === null);
  profile = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(profile.name, '模型名2'); assert.equal(profile.notes, ''); assert.equal(profile.background, '稳定基础资料'); assert.deepEqual(profile.manualFields, ['background', 'notes']);
});

test('自动粗扫把空字符串和空 aliases 当作无更新，且纯空结果不写存档', async () => {
  let calls = 0;
  const h = harness({ generate: async options => {
    calls++;
    const request = JSON.parse(options.taskMessages[0].content);
    const values = calls === 1 ? { name: '稳定姓名', aliases: ['稳定别名'] }
      : calls === 2 ? { name: '', aliases: [], background: '新背景' }
        : { name: '', aliases: [], background: '' };
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, ...values })) } };
  } });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([target.id]);
  await h.markProfileInitialized(target.id); h.setMainGenerationActive(false);
  await h.runtime.saveProfile(target.id, { name: '旧姓名', aliases: '旧别名', background: '旧背景' }, { manualFields: [] });
  const publish = count => {
    h.setReachable({ ...h.reachable, floors: Array.from({ length: count }, (_, index) => ({
      id: `${String(index + 1).padStart(8, '0')}-5555-4555-8555-${String(index + 1).padStart(12, '0')}`,
      assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` },
    })), floorMemories: [] });
    h.notifyFoundation(); h.notifyFoundation();
  };
  publish(10); await waitFor(() => calls === 1 && h.runtime.getState().active === null);
  publish(20); await waitFor(() => calls === 2 && h.runtime.getState().active === null);
  let profile = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(profile.name, '稳定姓名'); assert.equal(profile.aliases, '稳定别名'); assert.equal(profile.background, '新背景');
  const putsBeforeEmptyRound = h.db.calls.filter(call => call[0] === 'put').length;
  publish(30); await waitFor(() => calls === 3 && h.runtime.getState().active === null);
  profile = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(profile.name, '稳定姓名'); assert.equal(profile.aliases, '稳定别名'); assert.equal(profile.background, '新背景');
  assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBeforeEmptyRound, '没有非空变更时零写入');
});

test('原文在人物存档 read 等待期间变化时，CAS updater 拒绝迟到 patch', async () => {
  let releaseRead, markRead;
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const readStarted = new Promise(resolve => { markRead = resolve; });
  const h = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'person-1', name: '迟到旧名' }] } }) });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { name: '保留旧名' }, { manualFields: [] });
  await h.markProfileInitialized(target.id); h.setMainGenerationActive(false);
  const floors = Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` } }));
  h.setReachable({ ...h.reachable, floors, floorMemories: [] });
  let waitForRead = true;
  h.db.hooks.beforeGet = async () => { if (!waitForRead) return; waitForRead = false; markRead(); await readGate; };
  h.notifyFoundation(); await readStarted;
  h.setReachable({ ...h.reachable, floors: floors.map((floor, index) => index === 9
    ? { ...floor, content: { canonicalContent: 'read等待时的新正文' } } : floor), floorMemories: [] });
  releaseRead(); await waitFor(() => h.runtime.getState().active === null);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].name, '保留旧名');
  assert.equal(h.db.calls.filter(call => call[0] === 'put').length, 2, '自动迟到 patch 未进入 CAS put');
});

test('人物选择在 CAS 冲突期间变化后，重试 updater 不写已取消人物', async () => {
  let releasePut, markPut;
  const putGate = new Promise(resolve => { releasePut = resolve; });
  const putStarted = new Promise(resolve => { markPut = resolve; });
  const h = harness({ generate: async () => ({ jsonData: { profiles: [{ personKey: 'person-1', name: '取消后的迟到名' }] } }) });
  const target = h.peopleEntities[0]; await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { name: '保留旧名' }, { manualFields: [] });
  await h.markProfileInitialized(target.id); h.setMainGenerationActive(false);
  const floors = Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `稳定原文${index}` } }));
  h.setReachable({ ...h.reachable, floors, floorMemories: [] });
  let waitForPut = true;
  h.db.hooks.beforePut = async () => { if (!waitForPut) return; waitForPut = false; markPut(); await putGate; };
  h.notifyFoundation(); await putStarted;
  const key = `chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`;
  const latest = structuredClone(h.db.records.get(key)); latest.revision += 1; latest.data.selectedEntityIds = [];
  h.db.records.set(key, latest);
  releasePut(); await waitFor(() => h.runtime.getState().active === null);
  await h.runtime.refresh({ refreshMemory: false });
  assert.equal(h.db.records.get(key).data.profilesByEntityId[target.id].name, '保留旧名');
  assert.deepEqual(h.runtime.getState().selectedEntityIds, []);
});

test('长于24k的单人主动重整一次发送全部已选片段并只保存一次', async () => {
  const selectedSource = `开头${'设'.repeat(PEOPLE_PROFILE_INPUT_CHAR_BUDGET * 2)}结尾`;
  let calls = 0, request;
  const h = harness({ sourceCandidates: [{ id: 'worldbook:long', kind: 'worldbook', world: '长资料', label: '长资料 · 人物1', entryLabel: '人物1', primaryKeys: ['人物1'], content: selectedSource }],
    generate: async options => {
      calls += 1; request = JSON.parse(options.taskMessages[0].content);
      return { jsonData: { profiles: [{ personKey: 'person-1', name: '本轮新名', likes: '本轮喜好' }] }, taskMetadata: { finishReason: 'stop' } };
    } });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id;
  await h.runtime.setSelectedEntityIds([id]); await h.runtime.setPersonOrderEntityIds([id]);
  await h.runtime.saveProfile(id, { name: '上次AI名', gender: '上次AI性别', background: '上次AI背景', notes: '人工保留' }, { manualFields: ['notes'] });
  await h.runtime.saveAvatar(id, 'data:image/png;base64,AAAA');
  const putsBefore = h.db.calls.filter(call => call[0] === 'put').length;
  await h.runtime.regenerateProfile(id);
  const fragments = request.people[0].sourceFragments.filter(item => item.kind === 'allowedWorldInfo');
  assert.equal(calls, 1); assert.equal(request.people.length, 1); assert.equal(Object.hasOwn(request, 'batch'), false);
  assert.ok(JSON.stringify(request).length > PEOPLE_PROFILE_INPUT_CHAR_BUDGET);
  assert.deepEqual(request.people[0].existingProfile, { name: '上次AI名', gender: '上次AI性别', background: '上次AI背景' }); assert.equal(request.people[0].manualProfile.notes, '人工保留');
  assert.equal(fragments.map(item => item.content).join(''), selectedSource, '首尾和中间已选材料完整保留');
  assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBefore + 1, '档案与材料进度同一次原子保存');
  const state = h.runtime.getState(), profile = state.profilesByEntityId[id];
  assert.equal(profile.name, '本轮新名'); assert.equal(profile.likes, '本轮喜好'); assert.equal(profile.gender, '上次AI性别'); assert.equal(profile.background, '上次AI背景');
  assert.equal(profile.notes, '人工保留'); assert.deepEqual(profile.manualFields, ['notes']);
  assert.equal(state.avatarsByEntityId[id], 'data:image/png;base64,AAAA');
  assert.deepEqual(state.selectedEntityIds, [id]); assert.deepEqual(state.personOrderEntityIds, [id]);
  assert.ok(state.profileMaterialProgressByEntityId[id]);
});

test('单人主动重整超窗、其他参数错误、输出截断或拒绝时零写入', async () => {
  let mode = 'ok';
  const h = harness({ generate: async () => {
    if (mode === 'inputLimit') throw Object.assign(new Error('HTTP 400'), { code: 'QQJ_REQUEST_FORMAT', status: 400,
      providerError: { code: 'context_length_exceeded', message: '上游认为请求内容超过限制' } });
    if (mode === 'other400') throw Object.assign(new Error('参数不兼容'), { code: 'QQJ_REQUEST_FORMAT', status: 400,
      providerError: { code: 'invalid_request', message: '上游拒绝了请求参数' } });
    if (mode === 'truncated') return { jsonData: { profiles: [{ personKey: 'person-1', name: '不应写入' }] }, taskMetadata: { finishReason: 'length' } };
    if (mode === 'refusal') return { jsonData: { profiles: [{ personKey: 'person-1', name: '不应写入' }] }, taskMetadata: { finishReason: 'content_filter' } };
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '成功新名' }] }, taskMetadata: { finishReason: 'stop' } };
  } });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]);
  await h.runtime.saveProfile(id, { name: '旧AI姓名', background: '旧AI背景', notes: '人工资料' }, { manualFields: ['notes'] });
  const original = structuredClone(h.runtime.getState().profilesByEntityId[id]);
  for (const [scenario, expected] of [['inputLimit', '本次材料超过所选模型可接收范围，未保存。'], ['other400', '参数不兼容'], ['truncated', '模型输出疑似被截断'], ['refusal', '模型未能完成']]) {
    mode = scenario; const putsBefore = h.db.calls.filter(call => call[0] === 'put').length;
    await assert.rejects(h.runtime.regenerateProfile(id), message => String(message.message).includes(expected));
    assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBefore, `${scenario} 不写档案或材料进度`);
    assert.deepEqual(h.runtime.getState().profilesByEntityId[id], original);
  }
  mode = 'ok'; await h.runtime.regenerateProfile(id);
  assert.equal(h.runtime.getState().profilesByEntityId[id].name, '成功新名');
  assert.equal(h.runtime.getState().profilesByEntityId[id].notes, '人工资料');
});

test('单人重整返回空结果、无效字段或无法绑定人物时明确报告本次未保存', async () => {
  let mode = 'empty';
  const h = harness({ generate: async () => ({ jsonData: { profiles: mode === 'empty' ? [] : mode === 'invalid-fields'
    ? [{ personKey: 'person-1', name: { unsupported: true } }] : [{ personKey: 'unknown-person', name: '不应写入' }] } }) });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]);
  await h.runtime.saveProfile(id, { name: '旧 AI 姓名', notes: '人工资料' }, { manualFields: ['notes'] });
  const original = structuredClone(h.runtime.getState().profilesByEntityId[id]);
  for (const scenario of ['empty', 'invalid-fields', 'unbound']) {
    mode = scenario; const putsBefore = h.db.calls.filter(call => call[0] === 'put').length;
    await assert.rejects(h.runtime.regenerateProfile(id), error => error.code === 'QQJ_PEOPLE_GENERATION_BINDING_INVALID'
      && /这次回复没有可保存的人物资料/u.test(error.message) && /本次没有保存资料/u.test(error.message));
    assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBefore, `${scenario} 不产生档案或进度写入`);
    assert.deepEqual(h.runtime.getState().profilesByEntityId[id], original);
  }
});

test('单人主动重整等待期间取消人物选择时拒绝迟到结果', async () => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const requestStarted = new Promise(resolve => { started = resolve; });
  const h = harness({ generate: async () => {
    started(); await gate;
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '迟到姓名' }] }, taskMetadata: { finishReason: 'stop' } };
  } });
  await h.runtime.refresh(); const id = h.peopleEntities[0].id; await h.runtime.setSelectedEntityIds([id]);
  await h.runtime.saveProfile(id, { name: '保留姓名', notes: '人工资料' }, { manualFields: ['notes'] });
  const original = structuredClone(h.runtime.getState().profilesByEntityId[id]);
  const pending = h.runtime.regenerateProfile(id); await requestStarted;
  await h.runtime.setSelectedEntityIds([]);
  const putsBeforeResult = h.db.calls.filter(call => call[0] === 'put').length;
  release(); await assert.rejects(pending, error => error.code === 'QQJ_PEOPLE_STALE');
  assert.equal(h.db.calls.filter(call => call[0] === 'put').length, putsBeforeResult, '迟到的模型结果没有额外落盘');
  assert.deepEqual(h.runtime.getState().profilesByEntityId[id], original);
  assert.deepEqual(h.runtime.getState().selectedEntityIds, []);
});

test('迁移人物旧资料按人物展开读取不可变snapshot且不扫描同scope其他档案', async () => {
  const h = harness(); await h.runtime.refresh();
  const sourceEntityId = h.peopleEntities[0].id;
  const sourceWorkspace = { schemaVersion: 3, kind: 'qqj-v3-people-workspace', chatId: CHAT_B,
    selectedEntityIds: [sourceEntityId], personOrderEntityIds: [], profilesByEntityId: {}, avatarsByEntityId: {},
    identityRedirectsByEntityId: {}, deletedEntityIds: [], profileMaterialProgressByEntityId: {},
    createdAt: '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z' };
  sourceWorkspace.chatId = CHAT_B;
  sourceWorkspace.profilesByEntityId[sourceEntityId] = { entityId: sourceEntityId, name: '源人物资料', notes: '冻结内容', manualFields: ['notes'], source: 'manual', createdAt: '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z' };
  const snapshotId = 'v3-people-snapshot-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await createPeopleWorkspaceStore({ client: h.db.client }).putSnapshot({ chatId: CHAT_B }, { id: snapshotId, sourceChatId: CHAT_A, sourceRevision: 4, workspace: sourceWorkspace });
  h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' });
  h.setReachable({ ...h.reachable, root: { chatId: CHAT_B }, migrationDescriptor: { recordRefs: { peopleSnapshotIds: [snapshotId] } } });
  const before = h.db.calls.filter(call => call[0] === 'get').length;
  const history = await h.runtime.readArchivedProfileHistory(sourceEntityId);
  assert.deepEqual(history.map(value => [value.sourceChatId, value.sourceRevision, value.profile.name, value.profile.notes]), [[CHAT_A, 4, '源人物资料', '冻结内容']]);
  const reads = h.db.calls.slice().filter(call => call[0] === 'get').slice(before);
  assert.deepEqual(reads.map(call => call[2]), [snapshotId], '仅按需读取descriptor列出的旧快照，不遍历人物/楼记录');
});

test('多人卡首次建档将完整角色卡作为单份公共来源并按personKey保存NSFW', async () => {
  let calls = 0, request;
  const h = harness({ generate: async options => {
    calls += 1; request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, name: person.currentName, nsfw: `成人向资料:${person.currentName}` })) } };
  } });
  const description = '人物1是守塔人，{{user}}曾与{{char}}在港口相遇。人物2是记录员，人物3负责修船。NSFW设定：三位人物均为成年人，亲密互动须双方明确自愿。';
  const card = { entityId: SYNTHETIC_CHAR, name: '港湾多人卡', description, personality: '人物1谨慎；人物2细致；人物3直率。', scenario: '三人共同经营港湾。' };
  h.setReachable({ ...h.reachable, baseline: { userPersona: { name: '阿檀' }, characterCard: card } });
  await h.runtime.refresh();
  await h.runtime.setSelectedEntityIds(h.peopleEntities.slice(0, 3).map(person => person.id));
  await h.runtime.generateMissingProfiles();

  assert.equal(calls, 1, '多个人物共用一次首次建档请求');
  assert.deepEqual(request.characterCard, { name: '港湾多人卡', description: description.replaceAll('{{user}}', '阿檀').replaceAll('{{char}}', '港湾多人卡'), personality: '人物1谨慎；人物2细致；人物3直率。', scenario: '三人共同经营港湾。' });
  assert.equal(request.people.length, 3);
  assert.ok(request.people.every(person => !Object.hasOwn(person, 'characterCard')));
  const serialized = JSON.stringify(request);
  for (const marker of ['人物1是守塔人', '人物2是记录员', '人物3负责修船', 'NSFW设定：三位人物均为成年人，亲密互动须双方明确自愿。']) assert.equal(serialized.split(marker).length - 1, 1, `${marker}只随共享角色卡发送一次`);
  for (let index = 0; index < 3; index += 1) {
    const person = h.peopleEntities[index];
    assert.equal(h.runtime.getState().profilesByEntityId[person.id].name, person.displayName);
    assert.equal(h.runtime.getState().profilesByEntityId[person.id].nsfw, `成人向资料:${person.displayName}`);
  }
});

test('单人完整重整把公共卡长片段完整提供一次并继续保护人工NSFW', async () => {
  let calls = 0, request;
  const h = harness({ generate: async options => {
    calls += 1; request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '模型姓名', nsfw: '模型不应覆盖人工值' }] } };
  } });
  const description = `人物1明确归属的完整设定：${'长卡资料'.repeat(4200)}：尾段仍应送达。`;
  const card = { entityId: SYNTHETIC_CHAR, name: '剧情标题', description, personality: '目标人物谨慎。', scenario: '港口设定。' };
  h.setReachable({ ...h.reachable, baseline: { characterCard: card } });
  const target = h.peopleEntities[0];
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { name: '旧档姓名', nsfw: '人工保留的成人向资料' }, { manualFields: ['nsfw'] });
  await h.runtime.regenerateProfile(target.id);

  assert.equal(calls, 1, '单人主动完整重整仍是一次完整请求');
  const cardFragments = request.people[0].sourceFragments.filter(item => item.kind === 'characterCard');
  assert.equal(cardFragments.filter(item => item.label === 'description').map(item => item.content).join(''), description);
  assert.equal(cardFragments.filter(item => item.label === 'personality').map(item => item.content).join(''), '目标人物谨慎。');
  assert.equal(cardFragments.filter(item => item.label === 'scenario').map(item => item.content).join(''), '港口设定。');
  assert.equal(cardFragments.map(item => item.content).join('').split('尾段仍应送达').length - 1, 1);
  assert.equal(request.people[0].manualProfile.nsfw, '人工保留的成人向资料');
  const saved = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(saved.name, '模型姓名'); assert.equal(saved.nsfw, '人工保留的成人向资料');
  assert.deepEqual(saved.manualFields, ['nsfw']);
});

test('首次长材料分批仍连续覆盖共享卡全文且每个请求只出现一次', async () => {
  let calls = 0; const requests = [];
  const h = harness({ generate: async options => {
    calls += 1; const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    return { jsonData: { profiles: [{ personKey: 'person-1', ...(calls === 1 ? { name: '人物1' } : {}), ...((request.batch?.index ?? 1) === (request.batch?.total ?? 1) ? { notes: '长材料完成' } : {}) }] } };
  } });
  const description = `多人卡长段开始${'完整设定'.repeat(7000)}多人卡长段末尾`;
  h.setReachable({ ...h.reachable, baseline: { characterCard: { entityId: SYNTHETIC_CHAR, name: '剧情标题', description, personality: '', scenario: '' } } });
  const target = h.peopleEntities[0];
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([target.id]); await h.runtime.generateMissingProfiles();

  assert.ok(calls > 1, '超出单次输入预算时沿用既有长资料分批');
  const fragments = requests.flatMap(request => request.people.flatMap(person => person.sourceFragments.filter(item => item.kind === 'characterCard' && item.label === 'description')))
    .sort((left, right) => left.part - right.part);
  assert.equal(fragments.map(item => item.content).join(''), description, '所有连续卡片片段完整且顺序不变');
  assert.equal(fragments.length, fragments.filter((item, index) => fragments.findIndex(other => other.part === item.part) === index).length,
    '每个公共卡分片只发送一次');
  assert.ok(requests.every(request => !Object.hasOwn(request, 'characterCard')));
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].notes, '长材料完成');
});

test('真实首次建档队列把多人卡公共设定送达目标并保存对应NSFW资料', async () => {
  let request;
  const h = harness({ generate: async options => {
    request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: [{ personKey: 'person-1', name: '人物1', nsfw: '明确归属人物1的成人向资料' }] } };
  } });
  const card = { entityId: SYNTHETIC_CHAR, name: '群像卡标题', description: '人物1是酒馆调酒师。人物2负责信使工作。', personality: '人物1做事稳妥，人物2喜欢冒险。', scenario: '两人都生活在海湾城。' };
  h.setReachable({ ...h.reachable, baseline: { characterCard: card } });
  const target = h.peopleEntities[0];
  await h.runtime.refresh({ refreshMemory: false });
  await h.runtime.setSelectedEntityIds([target.id]);
  h.setMainGenerationActive(false);
  await waitFor(() => Boolean(request) && h.runtime.getState().active === null && Boolean(h.runtime.getState().profileMaterialProgressByEntityId[target.id]));
  assert.equal(request.task, '整理选中人物的静态基础资料');
  assert.equal(request.people.length, 1);
  const cardFragments = request.people[0].sourceFragments.filter(item => item.kind === 'characterCard');
  assert.equal(cardFragments.filter(item => item.label === 'description').map(item => item.content).join(''), card.description);
  assert.ok(request.people.every(person => !Object.hasOwn(person, 'characterCard')));
  assert.equal(JSON.stringify(request).split('人物2负责信使工作').length - 1, 1);
  assert.equal(h.runtime.getState().profilesByEntityId[target.id].nsfw, '明确归属人物1的成人向资料');
});


test('有效别名：删回旧档案同值仍确认人工全集，空值与重读不回灌', async () => {
  const h = harness(), id = ids[0], initial = ['简称一', '简称二', '简称三'];
  h.peopleEntities[0].aliases = Array.from({ length: 50 }, (_, i) => ({ name: `累计别名${i + 1}` }));
  await h.runtime.refresh();
  await h.runtime.saveProfile(id, { name: '人物1', aliases: initial.join('、'), notes: '自动资料' }, { manualFields: [] });
  assert.equal(h.runtime.getState().people.find(p => p.entityId === id).aliases.length, 50);
  await h.runtime.saveProfile(id, { notes: '仅改说明' }, { manualFields: ['notes'] });
  assert.ok(!h.runtime.getState().profilesByEntityId[id].manualFields.includes('aliases'));
  await h.runtime.saveProfile(id, { aliases: initial.join('、') }, { manualFields: ['aliases'] });
  assert.ok(h.runtime.getState().profilesByEntityId[id].manualFields.includes('aliases'));
  assert.deepEqual(h.runtime.getState().people.find(p => p.entityId === id).aliases, initial);
  await h.runtime.saveProfile(id, { aliases: '' }, { manualFields: ['aliases'] });
  await h.runtime.refresh();
  assert.deepEqual(h.runtime.getState().people.find(p => p.entityId === id).aliases, []);
  assert.equal(h.peopleEntities[0].aliases.length, 50, '旧自动记录与原实体不改写');
  await h.runtime.saveProfile(id, { aliases: '新称' }, { manualFields: ['aliases'] });
  assert.deepEqual(h.runtime.getState().people.find(p => p.entityId === id).aliases, ['新称']);
});


test('有效别名：目录和记忆人物保主名、允许删合并旧名，投影只随有效变化替换', async () => {
  let request;
  const h = harness({ generate: async options => { request = JSON.parse(options.taskMessages[0].content); return { jsonData: { profiles: [{ personKey: 'person-1', aliases: ['模型回灌'], notes: '整理说明' }] } }; } }); await h.runtime.refresh();
  const [a, b] = h.peopleEntities;
  await h.runtime.saveProfile(a.id, { aliases: '人工旧称', notes: '源资料' }, { manualFields: ['aliases'] });
  await h.runtime.saveProfile(b.id, { aliases: '自动资料别名', notes: '目标资料' }, { manualFields: [] });
  await h.runtime.mergePeople(a.id, b.id, 'source');
  let projection = h.runtime.getIdentityProjection();
  let entry = buildEntityIdentityDirectory({ entities: h.peopleEntities, identityProjection: projection }).find(e => e.entityId === b.id);
  assert.deepEqual(entry.labels, [b.displayName, '人工旧称']);
  assert.ok(!entry.labels.includes(a.displayName), '被合并旧主名可删');
  assert.deepEqual(projectMemoryPersonEntities(h.peopleEntities, projection).find(e => e.entityId === b.id), {
    entityId: b.id, memberEntityIds: [a.id, b.id].sort(), displayName: b.displayName, aliases: ['人工旧称'], specialRole: 'none',
  });
  assert.equal(reuseIdentityProjection(projection, h.runtime.getState()), projection);
  assert.deepEqual(Object.keys(projection).sort(), ['automaticNameEntityIds', 'currentNamesByEntityId', 'deletedEntityIds', 'identityRedirectsByEntityId', 'manualAliasesByEntityId']);
  assert.deepEqual(projection.manualAliasesByEntityId, { [b.id]: ['人工旧称'] });
  await h.runtime.setSelectedEntityIds([b.id]);
  await h.runtime.regenerateProfile(b.id);
  assert.deepEqual(request.people[0].aliases, ['人工旧称']);
  assert.equal(h.runtime.getState().profilesByEntityId[b.id].aliases, '人工旧称');
  await h.runtime.saveProfile(b.id, { aliases: '' }, { manualFields: ['aliases'] });
  await h.runtime.regenerateProfile(b.id);
  assert.deepEqual(request.people[0].aliases, []);
  assert.equal(h.runtime.getState().profilesByEntityId[b.id].aliases, '');
  const empty = normalizeIdentityProjection({ ...projection, manualAliasesByEntityId: { [b.id]: [] } });
  assert.notEqual(reuseIdentityProjection(projection, empty), projection);
  assert.deepEqual(buildEntityIdentityDirectory({ entities: h.peopleEntities, identityProjection: empty }).find(e => e.entityId === b.id).labels, [b.displayName]);
  const target = harness(); await target.runtime.refresh();
  await target.runtime.saveProfile(a.id, { aliases: '人工不采用' }, { manualFields: ['aliases'] });
  await target.runtime.saveProfile(b.id, { aliases: '自动目标' }, { manualFields: [] });
  await target.runtime.mergePeople(a.id, b.id, 'target');
  entry = buildEntityIdentityDirectory({ entities: target.peopleEntities, identityProjection: target.runtime.getIdentityProjection() }).find(e => e.entityId === b.id);
  assert.ok(entry.labels.includes(a.displayName) && entry.labels.includes(a.aliases[0].name));
  assert.ok(!entry.labels.includes('人工不采用'));
});

test('真实人物runtime生成头像使用最新保存提示词且不写头像，工作与保存分别收口并保旧头像读取',async()=>{
  const settings=createSettingsStore({extensionSettings:{},save(){}}),requests=[];let release;
  let api={apiVersion:1,getBackendStatus:()=>({configured:true,supportsCharacters:true}),getCharacters:()=>({characters:[{name:'人物1别名',tag:'appearance',nl:'外貌'}]}),generate:async request=>{requests.push(request);await new Promise(resolve=>{release=resolve;});return {dataUrl:'data:image/png;base64,AAAA'};}};
  let textRequests=0;
  const h=harness({generate:async()=>{textRequests++;throw new Error('不应调用文字模型');},avatarGenerator:createAvatarGenerator({apiProvider:()=>api}),avatarPrompt:()=>settings.get().avatarPrompt});
  await h.seedSelectedWithoutProgress([]);await h.runtime.saveAvatar(ids[0],'data:image/webp;base64,T0xE');
  const activity=createPluginActivity([h.runtime]), phases=[];activity.subscribe(state=>phases.push({...state}));
  const choice=h.runtime.prepareAvatarGeneration(ids[0]);assert.equal(choice.selectedIndex,0);
  const before=h.db.calls.length,first=h.runtime.generateAvatar(ids[0],{character:choice.characters[0]});
  assert.deepEqual(h.runtime.getStudioRewriteWaits(), [], '仅生成预览仍显示忙碌，但不占用正文');
  assert.equal(activity.getState().phase,'generatingAvatar');assert.equal(activity.getState().copy,'正在生成头像');
  assert.equal(h.runtime.getPeopleAvatars([ids[0]]).avatarsByEntityId[ids[0]],'data:image/webp;base64,T0xE');
  assert.equal(requests[0].prompt,DEFAULT_AVATAR_PROMPT);assert.equal(h.db.calls.length,before,'生成本身不写存储');
  await h.runtime.saveProfile(ids[0],{notes:'生成中仍可手动编辑'});assert.equal(activity.getState().busy,true);
  const manualBatch=await h.runtime.applyManualChanges([{id:'a',kind:'profile_update',entityId:ids[0],fields:{notes:'生成中批量编辑'}},{id:'b',kind:'profile_update',entityId:ids[1],fields:{occupation:'绘图员'}}],{expectedRevision:h.runtime.getState().revision});
  assert.deepEqual(manualBatch.applied,['a','b']);assert.equal(activity.getState().busy,true);
  release();assert.equal((await first).dataUrl,'data:image/png;base64,AAAA');assert.equal(activity.getState().busy,false);
  await h.runtime.saveProfile(ids[0],{clothingStyle:'青色长衫'},{manualFields:['clothingStyle']});
  settings.update({avatarPrompt:'new composition'});const second=h.runtime.generateAvatar(ids[0],{character:choice.characters[0]});assert.equal(requests[1].prompt,'new composition');assert.ok(requests[1].characters[0].nl.startsWith('Outfit for this image:'));assert.ok(requests[1].characters[0].nl.endsWith('Clothing reference (verbatim): 青色长衫. 外貌'));release();await second;
  await h.runtime.saveProfile(ids[0],{clothingStyle:''},{manualFields:['clothingStyle']});
  settings.update({avatarPrompt:''});const third=h.runtime.generateAvatar(ids[0],{character:choice.characters[0]});assert.equal(requests[2].prompt,DEFAULT_AVATAR_PROMPT);assert.equal(requests[2].characters[0].nl,'外貌');release();await third;
  let saved;h.db.hooks.beforePut=async()=>{await new Promise(resolve=>{saved=resolve;});};
  const saving=h.runtime.saveAvatar(ids[0],'data:image/webp;base64,Q1JPUA==');await waitFor(()=>Boolean(saved));assert.equal(activity.getState().phase,'savingAvatar');saved();await saving;h.db.hooks.beforePut=null;
  api.generate=async()=>{throw new Error('渠道拒绝');};await assert.rejects(h.runtime.generateAvatar(ids[0],{character:choice.characters[0]}),/渠道拒绝/);assert.equal(activity.getState().busy,false);
  assert.equal(h.runtime.getPeopleAvatars([ids[0],ids[1]]).avatarsByEntityId[ids[0]],'data:image/webp;base64,Q1JPUA==');assert.equal(textRequests,0);assert.ok(phases.some(state=>!state.busy));
  activity.dispose();h.runtime.destroy();
});

test('生成头像按发起卡名保存，生成期间改卡名不按NPC或新卡名归组',async()=>{
  let cardName='卡A',release;
  const uploads=[],imageStore=createAvatarImageStore({uuid:()=> 'card-snapshot',fetchImpl:async(_url,options)=>{
    const body=JSON.parse(options.body);uploads.push(body);return {ok:true,json:async()=>({path:`/user/images/${body.ch_name}/${body.filename}`})};
  }});
  const h=harness({contextProvider:()=>({name2:cardName}),avatarImageStore:imageStore,
    avatarGenerator:{prepare:()=>({}),generate:async()=>{await new Promise(resolve=>{release=resolve;});return {dataUrl:'data:image/png;base64,AAAA'};}}});
  await h.seedSelectedWithoutProgress([]);
  const resultPromise=h.runtime.generateAvatar(ids[0],{character:{name:'NPC B',tag:'appearance'}});
  cardName='卡C';release();const result=await resultPromise;
  assert.equal(result.galleryCharacterName,'卡A');assert.equal(uploads.length,0,'预览前生成不上传');
  await h.runtime.saveAvatar(ids[0],'data:image/webp;base64,AAAA',{generated:true,galleryCharacterName:result.galleryCharacterName,originalFile:new Blob(['original'],{type:'image/png'})});
  assert.equal(uploads.length,1);assert.equal(uploads[0].ch_name,'柏宝绘_卡A');
  assert.equal(h.runtime.getState().people.find(p=>p.entityId===ids[0]).avatarSource.path,'/user/images/'+encodeURIComponent('柏宝绘_卡A')+'/qqj-avatar-card-snapshot.png');
  h.runtime.destroy();
});

test('完整头像原图上传贯穿savingAvatar并随小图取景保存，公开头像仍为同步小图',async()=>{
  let finishUpload;const uploads=[],source={path:'/user/images/柏宝绘_千千结头像/qqj-avatar-first.png',mimeType:'image/png'};
  const h=harness({avatarImageStore:{upload:async(file,options)=>{uploads.push([file,options]);await new Promise(resolve=>{finishUpload=resolve;});return source;}}});
  await h.seedSelectedWithoutProgress([]);const activity=createPluginActivity([h.runtime]);let cached=null;
  const original=new Blob([new Uint8Array([1,2,3])],{type:'image/png'}),crop={aspectRatio:0.75,zoom:2,offsetX:10,offsetY:-5};
  const saving=h.runtime.saveAvatar(ids[0],'data:image/webp;base64,QUFB',{originalFile:original,crop,generated:true,onOriginalUploaded:value=>{cached=value;}});
  assert.equal(uploads.length,1);assert.equal(uploads[0][0],original);assert.equal(uploads[0][1].generated,true);assert.equal(activity.getState().phase,'savingAvatar');
  finishUpload();await saving;assert.equal(activity.getState().busy,false);assert.deepEqual(cached,source);
  assert.deepEqual(h.runtime.getState().people.find(p=>p.entityId===ids[0]).avatarSource,{...source,crop});
  assert.equal(h.runtime.getPeopleAvatars([ids[0]]).avatarsByEntityId[ids[0]],'data:image/webp;base64,QUFB');
  await h.runtime.saveAvatar(ids[0],'data:image/webp;base64,QUFB',{originalRef:{...source,path:'/user/images/柏宝绘_千千结头像/qqj-avatar-next.png'},crop:null});
  assert.equal(h.runtime.getState().people.find(p=>p.entityId===ids[0]).avatarSource.path,'/user/images/柏宝绘_千千结头像/qqj-avatar-next.png','相同小图也必须替换完整源');
  h.runtime.invalidate();await h.runtime.refresh();assert.equal(h.runtime.getState().people.find(p=>p.entityId===ids[0]).avatarSource.crop,null);
  await h.runtime.saveAvatar(ids[0],null);assert.equal(h.runtime.getState().people.find(p=>p.entityId===ids[0]).avatarSource,undefined);activity.dispose();h.runtime.destroy();
});

test('完整原图上传成功但工作区失败时保旧头像，同预览重试复用已上传引用',async()=>{
  let uploads=0,cached;const source={path:'/user/images/柏宝绘_千千结头像/qqj-avatar-retry.png',mimeType:'image/png'};
  const images={upload:async()=>{uploads++;return source;}},h=harness({avatarImageStore:images});await h.seedSelectedWithoutProgress([]);await h.runtime.saveAvatar(ids[0],'data:image/webp;base64,T0xE');
  h.db.hooks.beforePut=async()=>{throw new Error('工作区写入失败');};
  await assert.rejects(h.runtime.saveAvatar(ids[0],'data:image/webp;base64,TkVX',{originalFile:new Blob(['original'],{type:'image/png'}),onOriginalUploaded:value=>{cached=value;}}),/工作区写入失败/);
  assert.equal(uploads,1);assert.deepEqual(cached,source);assert.equal(h.runtime.getPeopleAvatars([ids[0]]).avatarsByEntityId[ids[0]],'data:image/webp;base64,T0xE');
  h.db.hooks.beforePut=null;await h.runtime.saveAvatar(ids[0],'data:image/webp;base64,TkVX',{originalRef:cached});assert.equal(uploads,1);
  assert.equal(h.runtime.getState().people.find(p=>p.entityId===ids[0]).avatarSource.path,source.path);
  const activity=createPluginActivity([h.runtime]);images.upload=async()=>{throw new Error('原图上传失败');};
  await assert.rejects(h.runtime.saveAvatar(ids[0],'data:image/webp;base64,QkFE',{originalFile:new Blob(['next'],{type:'image/png'})}),/原图上传失败/);
  assert.equal(h.runtime.getPeopleAvatars([ids[0]]).avatarsByEntityId[ids[0]],'data:image/webp;base64,TkVX');assert.equal(activity.getState().busy,false);activity.dispose();h.runtime.destroy();
});

test('原图小描述随真实people复制与冻结快照保留，不读取或删除图片资产',async()=>{
  const h=harness();await h.seedSelectedWithoutProgress([]);const source={path:'/user/images/'+encodeURIComponent('柏宝绘_卡名 # %20')+'/qqj-avatar-shared.png',mimeType:'image/png'};
  const crop={aspectRatio:0.8,zoom:1.5,offsetX:12,offsetY:-3};await h.runtime.saveAvatar(ids[0],'data:image/webp;base64,QUFB',{originalRef:source,crop});
  const store=createPeopleWorkspaceStore({client:h.db.client}),sourceIdentity={chatId:CHAT_A},targetIdentity={chatId:CHAT_B},current=await store.read(sourceIdentity);
  const archived=await store.putSnapshot(sourceIdentity,{sourceChatId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',sourceRevision:current.revision,workspace:current.data});
  await copyLatestPeople({peopleStore:store,sourceIdentity,targetIdentity,entities:h.peopleEntities,now:'2026-10-23T00:00:00.000Z',snapshotSourceIds:[archived.id]});
  const copied=await store.read(targetIdentity),coldSnapshot=await store.readSnapshot(targetIdentity,archived.id);
  assert.deepEqual(copied.data.avatarSourcesByEntityId[ids[0]],{...source,crop});assert.deepEqual(coldSnapshot.data.workspace.avatarSourcesByEntityId[ids[0]],{...source,crop});
  await h.runtime.saveAvatar(ids[0],null);const cleared=await store.read(sourceIdentity);assert.equal(cleared.data.avatarSourcesByEntityId,undefined);
  assert.equal((await store.read(targetIdentity)).data.avatarSourcesByEntityId[ids[0]].path,source.path,'其他分支共享原图描述不随当前头像移除');
  h.runtime.destroy();
});


test('单人完整重整变量以首份与逐路径变化表达，300楼已记事实保全且不发送全文', async () => {
  let request, calls = 0, scheduled = false, scheduledBeforeRequest = false;
  const h = harness({ generate: async options => { calls++; request = JSON.parse(options.taskMessages[0].content); scheduledBeforeRequest = scheduled; return { jsonData: { profiles: [{ personKey: 'person-1', notes: '新资料' }] } }; } });
  const id = h.peopleEntities[0].id;
  const schema = { type: 'object', properties: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`field${i}`, { type: 'string', description: '这是变量的结构说明。'.repeat(20) }])) };
  const snapshots = [], memories = [], floors = [];
  for (let i = 0; i < 300; i++) {
    const floorId = `synthetic-floor-${i}`;
    const variables = i === 1 ? null : { schema, stat_data: { fixed: '固定实际值'.repeat(300), count: Math.floor(i / 3), flag: i % 5 === 0, nullable: i % 7 === 0 ? null : '', list: [i % 2, '😀'], nested: i < 100 ? { old: 0, schema: { business: true } } : { next: false } }, display_data: { fixed: '显示字段保留' } };
    if (variables) snapshots.push({ sourceFloor: i + 1, value: variables });
    floors.push({ id: floorId, assistantSeq: i + 1, content: { canonicalContent: `楼${i}完整正文` + '😀原文'.repeat(250) } });
    memories.push({ recordStatus: 'active', floorId, assistantSeq: i + 1, participants: [{ entityId: id }], summary: { effectiveSource: 'ai', aiText: `摘要${i}` },
      actions: [{ actorEntityId: id, targetEntityIds: [], action: `完整事实${i}`, completion: 'completed' }], ...(variables ? { sourceVariableReference: variables } : {}) });
  }
  h.setReachable({ ...h.reachable, floors, floorMemories: memories });
  await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]);
  const before = JSON.stringify(snapshots);
  setTimeout(() => { scheduled = true; }, 0);
  await h.runtime.regenerateProfile(id);
  assert.equal(calls, 1);
  const grouped = new Map();
  for (const fragment of request.people[0].sourceFragments.filter(item => item.kind === 'history')) {
    const value = grouped.get(fragment.sourceIndex) ?? []; value.push(fragment); grouped.set(fragment.sourceIndex, value);
  }
  const history = [...grouped.values()].map(parts => JSON.parse(parts.map(part => part.content).join('')));
  assert.equal(history.length, 300);
  assert.equal(Object.hasOwn(history[0].auxiliaryStateSnapshot, 'schema'), false, '只省识别出的顶层MVU结构定义');
  assert.equal(Object.hasOwn(history[1], 'auxiliaryStateChanges'), false, '缺快照楼不冒充删除或空值');
  let current;
  for (let i = 0; i < history.length; i++) {
    const item = history[i];
    assert.equal(item.sourceFloor, i + 1); assert.equal(Object.hasOwn(item, 'storyContent'), false);
    assert.equal(item.summary, `摘要${i}`); assert.equal(item.facts.actions[0].action, `完整事实${i}`);
    if (Object.hasOwn(item, 'auxiliaryStateSnapshot')) current = structuredClone(item.auxiliaryStateSnapshot);
    else if (item.auxiliaryStateChanges) {
      assert.equal(item.auxiliaryStateChanges.fromSourceFloor, i === 2 ? 1 : i);
      for (const change of item.auxiliaryStateChanges.changes) {
        if (!change.path.length) { current = structuredClone(change.value); continue; }
        let parent = current; for (const key of change.path.slice(0, -1)) parent = parent[key];
        if (change.delete === true) delete parent[change.path.at(-1)]; else Object.defineProperty(parent, change.path.at(-1), { value: structuredClone(change.value), enumerable: true, configurable: true, writable: true });
      }
    }
    if (memories[i].sourceVariableReference) {
      const { schema: _schema, ...actual } = memories[i].sourceVariableReference;
      assert.deepEqual(current, actual, `第${i + 1}个实际快照精确还原`);
    }
  }
  assert.equal(scheduledBeforeRequest, true, '准备期间主线程已有正常调度机会');
  assert.equal(JSON.stringify(snapshots), before, '原始已保存快照未修改');
  assert.ok(request.people[0].sourceFragments.length > 300, '保留全部原文连续片段而不硬截历史');
});

test('固定人物任务跨yield仍取A材料，B可加载操作且A结果报告不回画B', async () => {
  let release, request;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ prequel: '人物1的过去：A专属前情。', generate: async options => {
    request = JSON.parse(options.taskMessages[0].content); await gate;
    return { jsonData: { profiles: [{ personKey: 'person-1', background: 'A已整理', aliases: [] }] } };
  } });
  await h.runtime.refresh({ refreshMemory: false });
  const id = h.peopleEntities[0].id;
  await h.runtime.setSelectedEntityIds([id]); await h.markProfileInitialized(id);
  const pending = h.runtime.regenerateProfile(id).then(value => ({ value }), error => ({ error }));
  h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' });
  h.setReachable({ entities: [entity(ids[31], 'B人物')], floorMemories: [], baseline: { characterCard: { name: 'B卡', description: 'B禁止串入' } } });
  h.setMemoryState({ cseSubjects: [{ subjectEntityId: ids[31], core: [{ text: 'B状态', origin: 'manual' }] }] });
  h.setPrequel('B禁止串入的前情。');
  const b = await h.runtime.refresh({ refreshMemory: false });
  release(); const completed = await pending;
  assert.equal(b.chatId, CHAT_B); assert.equal(b.active, null);
  assert.equal(completed.error, undefined, completed.error?.stack);
  assert.equal(completed.value.chatId, CHAT_A);
  assert.equal(completed.value.lastGenerationReport.saved, 1);
  assert.match(JSON.stringify(request), /角色卡描述|A专属前情|谨慎/u);
  assert.doesNotMatch(JSON.stringify(request), /B禁止串入|B状态|B人物/u);
  assert.equal(h.sourceTrace.find(item => item[0] === 'scan')[1], CHAT_A);
  assert.equal(h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.profilesByEntityId[id].background, 'A已整理');
  const visible = h.runtime.getState();
  assert.equal(visible.chatId, CHAT_B); assert.equal(visible.lastGenerationReport, null); assert.equal(visible.lastError, null);
  assert.equal(visible.people[0].entityId, ids[31]);
  assert.deepEqual(h.fixedGraphReads, h.releasedGraphViews);
  h.runtime.destroy();
});

test('固定人物手动写入在B页面继续成功，原目标返回值与B操作互不覆盖', async t => {
  for (const kind of ['profile', 'avatar', 'selection', 'order', 'merge', 'delete']) await t.test(kind, async () => {
    const h = harness(); await h.runtime.refresh({ refreshMemory: false });
    const [first, second] = h.peopleEntities;
    await h.runtime.setSelectedEntityIds([first.id, second.id]);
    let release, started;
    const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    h.db.hooks.beforePut = async collection => { if (collection === `chat-${CHAT_A}`) { started(); await gate; } };
    const call = { profile: () => h.runtime.saveProfile(first.id, { name: 'A手动资料' }),
      avatar: () => h.runtime.saveAvatar(first.id, 'data:image/png;base64,AAAA'),
      selection: () => h.runtime.setSelectedEntityIds([second.id]), order: () => h.runtime.setPersonOrderEntityIds([second.id, first.id]),
      merge: () => h.runtime.mergePeople(first.id, second.id), delete: () => h.runtime.deletePerson(first.id) }[kind];
    const pending = call().then(value => ({ value }), error => ({ error })); await began;
    h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' });
    h.setReachable({ entities: [entity(ids[31], 'B人物')], floorMemories: [], baseline: {} }); h.setMemoryState({ cseSubjects: [] });
    const b = await h.runtime.refresh({ refreshMemory: false });
    let bSaved;
    try { bSaved = await h.runtime.saveProfile(ids[31], { name: 'B自己的资料' }); } catch (error) { bSaved = { error }; }
    release(); const completed = await pending;
    assert.equal(b.chatId, CHAT_B); assert.equal(bSaved.error, undefined, bSaved.error?.stack);
    assert.equal(completed.error, undefined, completed.error?.stack); assert.equal(completed.value.chatId, CHAT_A);
    assert.equal(h.runtime.getState().chatId, CHAT_B);
    assert.equal(h.runtime.getState().profilesByEntityId[ids[31]].name, 'B自己的资料');
    assert.equal(h.runtime.getState().profilesByEntityId[first.id], undefined);
    assert.equal(h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.chatId, CHAT_A);
    h.runtime.destroy();
  });
});

test('固定已开工初建与十楼任务守A目标，未派发旧ID不由B消费且关闭真正取消两目标', async t => {
  for (const kind of ['initial', 'automatic']) await t.test(kind, async () => {
    let release, started, calls = 0;
    const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    const h = harness({ generate: async options => { calls++; started(); await gate;
      return { jsonData: { profiles: JSON.parse(options.taskMessages[0].content).people.map(person => ({ personKey: person.personKey, appearance: 'A固定结果' })) } }; } });
    const [first, second] = h.peopleEntities;
    await h.runtime.refresh({ refreshMemory: false }); await h.runtime.setSelectedEntityIds([first.id, second.id]);
    if (kind === 'automatic') {
      await h.markProfileInitialized([first.id, second.id]);
      h.setReachable({ ...h.reachable, floors: Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `A原文${index}` } })) });
    }
    h.setMainGenerationActive(false); if (kind === 'automatic') h.notifyFoundation(); await began;
    h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' });
    h.setReachable({ entities: [entity(ids[31], 'B人物')], floorMemories: [], baseline: {} }); h.setMemoryState({ cseSubjects: [] });
    await h.runtime.refresh({ refreshMemory: false }); release(); await waitFor(() => !h.runtime.getActivityState().busy);
    const a = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data;
    assert.equal(a.profilesByEntityId[first.id].appearance, 'A固定结果');
    if (kind === 'initial') { assert.ok(a.profileMaterialProgressByEntityId[first.id]); assert.equal(a.profilesByEntityId[second.id].appearance, 'A固定结果'); }
    assert.equal(calls, 1); assert.equal(h.runtime.getState().chatId, CHAT_B);
    assert.equal(h.runtime.getState().lastGenerationReport, null); assert.equal(h.runtime.getState().lastError, null);
    assert.equal(h.db.records.has(`chat-${CHAT_B}/${PEOPLE_WORKSPACE_RECORD_ID}`), false);
    h.runtime.destroy();
  });
  await t.test('destroyCancelsBoth', async () => {
    const signals = []; let release;
    const gate = new Promise(resolve => { release = resolve; });
    const h = harness({ generate: async options => { signals.push(options.signal); await gate; return { jsonData: { profiles: [{ personKey: 'person-1', notes: '不得落盘' }] } }; } });
    await h.seedSelectedWithoutProgress(ids[0]);
    const a = h.runtime.generateMissingProfiles().then(value => ({ value }), error => ({ error })); await waitFor(() => signals.length === 1);
    h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' });
    await h.seedSelectedWithoutProgress(ids[1]);
    const b = h.runtime.generateMissingProfiles().then(value => ({ value }), error => ({ error })); await waitFor(() => signals.length === 2);
    h.runtime.destroy(); assert.ok(signals.every(signal => signal.aborted)); release();
    assert.equal((await a).error.code, 'QQJ_PEOPLE_STALE'); assert.equal((await b).error.code, 'QQJ_PEOPLE_STALE');
    assert.equal(Object.keys(h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.profilesByEntityId).length, 0);
    assert.equal(Object.keys(h.db.records.get(`chat-${CHAT_B}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.profilesByEntityId).length, 0);
  });
});

test('固定原目标最新图与workspace在B页仍保护人工空值删除归并和真实粗扫来源变化', async t => {
  for (const change of ['manualEmpty', 'delete', 'merge', 'automaticSource']) await t.test(change, async () => {
    let release, started;
    const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    const h = harness({ generate: async options => { started(); await gate; return { jsonData: { profiles: [{ personKey: 'person-1', appearance: '迟到AI资料', aliases: [] }] } }; } });
    const first = h.peopleEntities[0]; await h.seedSelectedWithoutProgress(first.id); await h.markProfileInitialized(first.id);
    let pending;
    if (change === 'automaticSource') {
      h.setReachable({ ...h.reachable, floors: Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `A固定原文${index}` } })) });
      h.setMainGenerationActive(false); h.notifyFoundation();
    } else pending = h.runtime.regenerateProfile(first.id).then(value => ({ value }), error => ({ error }));
    await began; const graphA = h.reachable;
    h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' });
    h.setReachable({ entities: [entity(ids[31], 'B人物')], floorMemories: [], baseline: {} }); h.setMemoryState({ cseSubjects: [] });
    const projections = []; h.memoryRuntime.setIdentityProjection = value => { projections.push(value); };
    await h.runtime.refresh({ refreshMemory: false }); const projectionCount = projections.length;
    const a = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`);
    if (change === 'manualEmpty') { a.data.profilesByEntityId[first.id].appearance = ''; a.data.profilesByEntityId[first.id].manualFields = ['appearance']; a.revision++; }
    if (change === 'delete') { delete a.data.profilesByEntityId[first.id]; a.data.deletedEntityIds = [first.id]; a.data.selectedEntityIds = []; a.revision++; }
    if (change === 'merge') { delete a.data.profilesByEntityId[first.id]; a.data.identityRedirectsByEntityId[first.id] = ids[1]; a.data.selectedEntityIds = [ids[1]]; a.revision++; }
    if (change === 'automaticSource') h.setTargetReachable(CHAT_A, { ...graphA, floors: graphA.floors.map((floor, index) => index === 9 ? { ...floor, content: { canonicalContent: 'A自身原文真实变化' } } : floor) });
    release(); const result = pending ? await pending : null; await waitFor(() => !h.runtime.getActivityState().busy);
    const saved = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data;
    if (change === 'manualEmpty') { assert.equal(result.error, undefined); assert.equal(saved.profilesByEntityId[first.id].appearance, ''); assert.ok(saved.profilesByEntityId[first.id].manualFields.includes('appearance')); }
    else if (change === 'automaticSource') assert.equal(saved.profilesByEntityId[first.id].appearance, '');
    else { assert.equal(result.error.code, 'QQJ_PEOPLE_STALE'); assert.equal(saved.profilesByEntityId[first.id], undefined); }
    assert.ok(h.fixedGraphReads.includes(CHAT_A)); assert.deepEqual(h.fixedGraphReads, h.releasedGraphViews);
    assert.equal(projections.length, projectionCount, 'A迟到任务不向B发身份投影');
    assert.equal(h.runtime.getState().lastError, null); assert.equal(h.runtime.getState().lastGenerationReport, null); assert.equal(h.runtime.getState().chatId, CHAT_B);
    h.runtime.destroy();
  });
});

test('固定头像生成材料随原目标完成，显式停止仍取消operation信号', async t => {
  for (const mode of ['background', 'stop']) await t.test(mode, async () => {
    let release, started, signal, clothing;
    const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    const h = harness({ avatarGenerator: { prepare: () => ({}), generate: async options => { signal = options.signal; clothing = options.clothingStyle; started(); await gate; return { dataUrl: 'data:image/png;base64,AAAA' }; } } });
    await h.runtime.refresh({ refreshMemory: false }); await h.runtime.saveProfile(ids[0], { clothingStyle: 'A固定衣装' });
    const pending = h.runtime.generateAvatar(ids[0]).then(value => ({ value }), error => ({ error })); await began;
    if (mode === 'stop') await h.runtime.setEnabled(false);
    else { h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' }); h.setReachable({ entities: [entity(ids[31], 'B人物')], floorMemories: [] }); h.setMemoryState({ cseSubjects: [] }); await h.runtime.refresh({ refreshMemory: false }); }
    release(); const result = await pending;
    assert.equal(clothing, 'A固定衣装');
    if (mode === 'stop') { assert.equal(signal.aborted, true); assert.equal(result.error.code, 'QQJ_PEOPLE_STALE'); }
    else { assert.equal(result.error, undefined); assert.equal(result.value.dataUrl, 'data:image/png;base64,AAAA'); assert.equal(signal.aborted, false); assert.equal(h.runtime.getState().chatId, CHAT_B); }
    assert.equal(h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`).data.avatarsByEntityId[ids[0]], undefined, '生图仍须确认才保存'); h.runtime.destroy();
  });
});

async function replayedPeopleFixture(h, version = 1) {
  const now = '2026-09-06T00:00:00.000Z', floorId = ids[10], deltaId = ids[11], duplicateUser = ids[30];
  const baseline = { ...h.reachable.baseline, id: ids[20], userPersona: { entityId: USER, name: '用户' } };
  const delta = validateStateDeltaRecord({ schemaVersion: 3, recordType: 'stateDelta', id: deltaId, chatId: CHAT_A, narrativeGeneration: ids[25],
    floorId, floorMemoryId: ids[12], baselineId: baseline.id, previousCurrentStateId: null,
    subjectSnapshots: [{ subjectEntityId: ids[0], core: [{ id: ids[13], text: version === 1 ? '可信原Core' : 'A最新人工Core',
      visibility: 'observable', reason: '合法delta状态', origin: 'manual', towardEntityId: duplicateUser, sourceFloorId: floorId, sourceDeltaId: deltaId }],
      adaptive: [], situational: [], changeSummary: [], coreChallenges: [] }], fixedChanges: [], noMaterialChange: false,
    fingerprint: `sha256:${'a'.repeat(64)}`, source: { promptVersion: 'test', compilerVersion: 'test' }, createdAt: now, updatedAt: now, recordStatus: 'active', supersedes: null }, { expectedChatId: CHAT_A });
  const graph = { ...h.reachable, status: 'ready', rootRevision: version,
    root: { status: 'ready', chatId: CHAT_A, narrativeGeneration: ids[25], headCheckpointId: ids[20 + version], sourceSnapshotFingerprint: `sha256:${'a'.repeat(64)}` },
    baseline, floors: [{ id: floorId, assistantSeq: 1, content: { canonicalContent: 'A真实楼材料' } }], stateDeltas: [delta],
    entities: [...h.reachable.entities, entity(duplicateUser, '旧用户', { specialRole: 'user' })] };
  const replay = await replayCurrentState({ chatId: CHAT_A, narrativeGeneration: ids[25], baselineId: baseline.id,
    floors: graph.floors, floorMemories: graph.floorMemories, stateDeltas: graph.stateDeltas, now });
  graph.currentStates = [validateCurrentStateRecord({ ...replay, subjects: [], fingerprint: await stateFingerprint([], replay.appliedDeltaIds, replay.headFloorId) }, { expectedChatId: CHAT_A })];
  const cse = createCseRuntime({ store: { readReachable: async () => graph, putRecord() { assert.fail('只读CSE夹具不得写'); }, commitRoot() { assert.fail('只读CSE夹具不得提交'); }, recordKey: () => '' },
    generateAnalysisTask: async () => { assert.fail('只读CSE夹具不得请求模型'); }, now: () => new Date(now) });
  const trusted = await cse.load(graph);
  assert.equal(trusted.cseReplayDiagnostic.code, 'V3_CSE_REPLAY_MISMATCH');
  assert.equal(trusted.cseSubjects[0].core[0].towardEntityId, USER, '原runtime把旧user归并到baseline用户');
  return { graph, trusted, cse };
}

test('人物同root复用可信CSE窄视图，合法空stored state不丢完成见证或空结果防重派', async () => {
  let calls = 0;
  const h = harness({ generate: async () => { calls++; return { jsonData: { profiles: [{ personKey: 'person-1' }] } }; } });
  const { graph, trusted } = await replayedPeopleFixture(h);
  h.setReachable(graph); h.setMemoryState(trusted); await h.seedSelectedWithoutProgress(ids[0]);
  const result = await h.runtime.generateMissingProfiles();
  assert.ok(result.profileMaterialProgressByEntityId[ids[0]], '空资料结果仍保存真实完成见证');
  assert.deepEqual(result.people.find(person => person.entityId === ids[0]).cse.core.map(item => [item.text, item.towardEntityId]), trusted.cseSubjects[0].core.map(item => [item.text, item.towardEntityId]));
  await h.runtime.setSelectedEntityIds([]); await h.runtime.setSelectedEntityIds([ids[0]]); h.setMainGenerationActive(false);
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(calls, 1, '空结果有见证，取消再选不重派初建'); h.runtime.destroy();
});

test('人物原目标root变化在B页可信重放最新人工Core并按最新workspace映射返回', async () => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
  const h = harness({ generate: async () => { started(); await gate; return { jsonData: { profiles: [{ personKey: 'person-1', notes: 'A结果', aliases: [] }] } }; } });
  const first = await replayedPeopleFixture(h);
  h.setReachable(first.graph); h.setMemoryState(first.trusted); await h.seedSelectedWithoutProgress(ids[0]);
  const pending = h.runtime.generateMissingProfiles(); await began;
  const latest = await replayedPeopleFixture(h, 2);
  h.setIdentity({ ...h.identity, chatId: CHAT_B, hostChatId: 'host-b' }); h.setReachable({ entities: [entity(ids[31], 'B人物')], floorMemories: [] }); h.setMemoryState({ cseSubjects: [] });
  await h.runtime.refresh({ refreshMemory: false }); h.setTargetReachable(CHAT_A, latest.graph);
  const a = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`); a.data.identityRedirectsByEntityId[ids[30]] = ids[1]; a.revision++;
  const expected = latest.cse.setIdentityProjection(normalizeIdentityProjection(a.data));
  release(); const result = await pending;
  const core = result.people.find(person => person.entityId === ids[0]).cse.core;
  assert.deepEqual(core.map(item => [item.text, item.origin, item.towardEntityId]), [['A最新人工Core', 'manual', ids[1]]]);
  assert.deepEqual(core.map(item => [item.text, item.origin, item.towardEntityId]), expected.cseSubjects[0].core.map(item => [item.text, item.origin, item.towardEntityId]));
  assert.equal(result.chatId, CHAT_A); assert.equal(h.runtime.getState().chatId, CHAT_B); assert.equal(h.runtime.getState().lastGenerationReport, null);
  assert.ok(h.fixedGraphReads.includes(CHAT_A)); h.runtime.destroy();
});

test('人物同QQJ聊天改native坐标仍互斥，只有不同chatId可并行', async t => {
  for (const field of ['hostChatId', 'characterLocator', 'personaLocator']) await t.test(field, async () => {
    let release, started, calls = 0;
    const gate = new Promise(resolve => { release = resolve; }), began = new Promise(resolve => { started = resolve; });
    const h = harness({ generate: async () => { calls++; started(); await gate; return { jsonData: { profiles: [{ personKey: 'person-1', notes: '原任务完成', aliases: [] }] } }; } });
    await h.seedSelectedWithoutProgress(ids[0]); await h.markProfileInitialized(ids[0]);
    const pending = h.runtime.regenerateProfile(ids[0]); await began;
    h.setIdentity({ ...h.identity, [field]: `changed-${field}` });
    const refreshed = await h.runtime.refresh({ refreshMemory: false });
    let secondOutcome;
    const second = h.runtime.regenerateProfile(ids[0]).then(value => { secondOutcome = { value }; }, error => { secondOutcome = { error }; });
    await waitFor(() => Boolean(secondOutcome) || calls === 2);
    release(); const result = await pending; await second;
    assert.equal(refreshed.active?.kind, 'generating');
    assert.equal(secondOutcome.error?.code, 'QQJ_PEOPLE_BUSY'); assert.equal(calls, 1);
    assert.equal(result.profilesByEntityId[ids[0]].notes, '原任务完成'); assert.equal(h.runtime.getActivityState().busy, false);
    h.runtime.destroy();
  });
});

const expandedProfileValues = {
  bloodType: 'AB型', zodiac: '天秤座', weight: '61公斤', nationality: '架空国籍：北境联邦', birthplace: '临川', residence: '常住松风镇',
  languages: '通用语；北境语（日常交流）', skills: '修理钟表；熟悉9毫米口径武器的保养', mbti: 'INFJ', enneagram: '5w4', alignment: '中立善良',
};

test('扩展资料字段在同次原请求接收保存读回，手工新字段及空值继续优先', async () => {
  let calls = 0, request;
  const h = harness({ profilePromptGuidance: () => '使用简短人物档案文风', generate: async options => {
    calls++; request = JSON.parse(options.taskMessages[0].content);
    for (const field of Object.keys(expandedProfileValues)) assert.match(options.systemPrompt, new RegExp(`${field}（`, 'u'), `${field}定义应进入自定义指导之后的固定合同`);
    return { jsonData: { profiles: [{ personKey: 'person-1', ...expandedProfileValues, bloodType: 'O型', mbti: 'ENTP', birthday: '10月25日', personality: '回避冲突，偏好协商', notes: '模型试改人工备注' }] } };
  } });
  const id = h.peopleEntities[0].id; await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]);
  await h.runtime.saveProfile(id, { name: '人物1', bloodType: 'A型', mbti: 'INFJ', notes: '手工保留的独立事实' }, { manualFields: [] });
  await h.runtime.saveProfile(id, { bloodType: '', mbti: 'INTJ', notes: '人工备注含空字段保护' }, { manualFields: ['bloodType', 'mbti', 'notes'] });
  await h.runtime.regenerateProfile(id);
  let profile = h.runtime.getState().profilesByEntityId[id];
  for (const [field, value] of Object.entries(expandedProfileValues)) if (!['bloodType', 'mbti'].includes(field)) assert.equal(profile[field], value, field);
  assert.equal(profile.bloodType, ''); assert.equal(profile.mbti, 'INTJ'); assert.equal(profile.notes, '人工备注含空字段保护');
  assert.equal(profile.personality, '回避冲突，偏好协商'); assert.match(profile.skills, /9毫米口径/);
  assert.equal(request.people[0].manualProfile.bloodType, ''); assert.equal(request.people[0].manualProfile.mbti, 'INTJ');
  h.runtime.invalidate(); await h.runtime.refresh(); profile = h.runtime.getState().profilesByEntityId[id];
  assert.equal(profile.nationality, expandedProfileValues.nationality); assert.equal(profile.bloodType, ''); assert.equal(calls, 1);
});

test('资料事实合同在默认及自定义指导中生效，旧混排资料在原一次重整中拆项并保独立事实', async () => {
  let calls = 0, request;
  const h = harness({ profilePromptGuidance: () => '沿用我的排版习惯', generate: async options => {
    calls++; request = JSON.parse(options.taskMessages[0].content);
    assert.ok(/所有字段只写人物事实/u.test(options.systemPrompt), '自定义指导后仍缺全字段事实合同');
    assert.ok(/不能仅用年份相减/u.test(options.systemPrompt), '缺故事时点与生日边界合同');
    assert.ok(/同一次整理/u.test(options.systemPrompt), '缺原同次整理拆分旧字段合同');
    return { jsonData: { profiles: [{ personKey: 'person-1', birthday: '2011年10月25日', age: '24岁（2036年3月）',
      bloodType: 'AB型', zodiac: '天秤座', mbti: 'INFJ', notes: '随身保管家传铜哨', personality: '回避冲突，遇分歧先协商', hair: '现在留及肩卷发；服役时剃平头' }] } };
  } });
  h.setReachable({ ...h.reachable, baseline: { ...h.reachable.baseline, characterCard: { ...h.reachable.baseline.characterCard,
    description: '人物1出生于2011年10月25日，2036年3月为24岁。明确设定血型AB型、星座天秤座、MBTI INFJ。随身保管家传铜哨。现在留及肩卷发，服役时剃平头。' } } });
  const id = h.peopleEntities[0].id; await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]);
  const notes = '人物卡记载2011-10-25出生；2036年节点记为24岁，年龄推算存在来源差异。血型AB型；星座天秤座。随身保管家传铜哨';
  await h.runtime.saveProfile(id, { name: '人物1', notes, personality: 'MBTI INFJ；回避冲突，遇分歧先协商', hair: '人物卡记载及肩卷发；另一条目记载服役时剃平头' }, { manualFields: [] });
  await h.runtime.regenerateProfile(id);
  const profile = h.runtime.getState().profilesByEntityId[id];
  assert.equal(request.people[0].existingProfile.notes, notes); assert.match(request.people[0].existingProfile.personality, /INFJ/);
  assert.equal(profile.bloodType, 'AB型'); assert.equal(profile.mbti, 'INFJ'); assert.equal(profile.notes, '随身保管家传铜哨');
  assert.equal(profile.hair, '现在留及肩卷发；服役时剃平头'); assert.equal(profile.personality, '回避冲突，遇分歧先协商'); assert.equal(calls, 1);
});

test('旧1/2/3资料读取将新字段补为空且不写盘，旧人工六字段不扩锁', async () => {
  for (const schemaVersion of [1, 2, 3]) {
    const h = harness(); const id = h.peopleEntities[0].id; await h.runtime.refresh(); await h.runtime.setSelectedEntityIds([id]);
    const record = h.db.records.get(`chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`);
    record.data.schemaVersion = schemaVersion;
    record.data.profilesByEntityId[id] = { entityId: id, name: '旧名', aliases: '', background: '旧背景', appearance: '', personality: '旧性格', notes: '独立旧事实',
      ...(schemaVersion === 1 ? {} : { manualFields: ['notes'] }), source: 'manual', createdAt: '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z' };
    const before = JSON.stringify(record), puts = h.db.calls.filter(call => call[0] === 'put').length;
    h.runtime.invalidate(); await h.runtime.refresh();
    const profile = h.runtime.getState().profilesByEntityId[id];
    for (const field of Object.keys(expandedProfileValues)) assert.equal(profile[field], '', `${schemaVersion}/${field}`);
    assert.equal(profile.notes, '独立旧事实'); assert.equal(JSON.stringify(record), before); assert.equal(h.db.calls.filter(call => call[0] === 'put').length, puts);
    assert.deepEqual(profile.manualFields, schemaVersion === 1 ? ['name', 'aliases', 'background', 'appearance', 'personality', 'notes'] : ['notes']);
  }
});

test('人物手动资料与自动粗扫读取同楼冻结USER，不将最新输入补入旧来源', async () => {
  const requests = [];
  const h = harness({ generate: async options => {
    const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey, appearance: '褐色眼睛' })) } };
  } });
  await h.runtime.refresh({ refreshMemory: false });
  const person = h.peopleEntities[0];
  await h.runtime.setSelectedEntityIds([person.id]);
  const saved = { messages: [{ content: '裴晚生有褐色眼睛。', messageIndex: 0, swipeId: null, selectedSwipeIndex: null }] };
  const floors = Array.from({ length: 10 }, (_, index) => ({ id: ids[index], assistantSeq: index + 1, content: { canonicalContent: `第${index + 1}楼：他进入院子。` } }));
  const memories = floors.map((floor, index) => ({ id: `memory-${index}`, floorId: floor.id, recordStatus: 'active',
    summary: { effectiveSource: 'ai', aiText: '他进入院子。' }, participants: [{ entityId: person.id }],
    sourceCanonicalContent: floor.content.canonicalContent, ...(index === 9 ? { sourceUserInputSnapshot: saved } : {}) }));
  h.setReachable({ ...h.reachable, floors, floorMemories: memories });
  await h.runtime.regenerateProfile(person.id);
  const manual = requests.at(-1).people[0];
  const history = manual.history ?? (manual.sourceFragments ?? []).filter(item => item.kind === 'history').map(item => JSON.parse(item.content));
  assert.equal(history.at(-1).precedingUserInput.messages[0].content, saved.messages[0].content);
  const auto = harness({ generate: async options => { const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey })) } }; } });
  await auto.runtime.refresh({ refreshMemory: false });
  await auto.runtime.setSelectedEntityIds([person.id]); await auto.markProfileInitialized([person.id]); auto.setMainGenerationActive(false);
  auto.setReachable({ ...auto.reachable, floors, floorMemories: memories }); auto.notifyFoundation();
  await waitFor(() => requests.some(item => item.recentFloors));
  const automatic = requests.find(item => item.recentFloors);
  assert.equal(automatic.recentFloors.at(-1).precedingUserInput.messages[0].content, saved.messages[0].content);
  assert.equal(automatic.recentFloors[0].precedingUserInput, undefined, 'legacy缺快照保持缺失');
});

test('人物自动粗扫在新楼未提取时按AI locator冻结前置USER，后置输入不挂回前楼', async () => {
  const requests = [], h = harness({ generate: async options => { const request = JSON.parse(options.taskMessages[0].content); requests.push(request);
    return { jsonData: { profiles: request.people.map(person => ({ personKey: person.personKey })) } }; } });
  await h.runtime.refresh({ refreshMemory: false }); const person = h.peopleEntities[0];
  await h.runtime.setSelectedEntityIds([person.id]); await h.markProfileInitialized([person.id]); h.setMainGenerationActive(false);
  const chat = [], floors = [];
  for (let i = 0; i < 10; i += 1) {
    chat.push({ is_user: true, mes: `第${i + 1}次USER说明，裴晚生留着短发。` }, { is_user: false, mes: '他走进房间。' });
    floors.push({ id: ids[i], chatId: CHAT_A, assistantSeq: i + 1, hostLocator: { messageIndex: i * 2 + 1 }, content: { canonicalContent: '他走进房间。' } });
  }
  chat.push({ is_user: true, mes: '新输入不得挂回上一AI。' }); h.setHostChat(chat);
  h.setReachable({ ...h.reachable, floors, floorMemories: [] }); h.notifyFoundation();
  await waitFor(() => requests.some(request => request.recentFloors));
  const recent = requests.find(request => request.recentFloors).recentFloors;
  assert.equal(recent.length, 10);
  assert.equal(recent[0].precedingUserInput.messages[0].content, chat[0].mes);
  assert.equal(recent.at(-1).precedingUserInput.messages[0].content, chat[18].mes);
  assert.equal(JSON.stringify(recent).includes('新输入不得'), false);
});


test('人工人物按实际字段保存，职业并发不挡备注，人工同字段竞争与清空准确', async () => {
  const h = harness(); await h.runtime.refresh(); const id = h.peopleEntities[0].id;
  await h.runtime.saveProfile(id, { name: '人物1', notes: '旧备注', occupation: '旧职业' }, { manualFields: ['notes'] });
  const key = `chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`;
  const original = structuredClone(h.runtime.getState().people.find(person => person.entityId === id).profile);
  const update = (field, value, manual) => {
    const envelope = structuredClone(h.db.records.get(key)); envelope.revision++;
    envelope.data.profilesByEntityId[id][field] = value;
    if (manual) envelope.data.profilesByEntityId[id].manualFields.push(field);
    h.db.records.set(key, envelope);
  };
  update('occupation', '并发职业', false);
  await h.runtime.saveProfile(id, { notes: '人工新备注' }, { manualFields: ['notes'], original });
  let saved = h.db.records.get(key).data.profilesByEntityId[id];
  assert.equal(saved.notes, '人工新备注'); assert.equal(saved.occupation, '并发职业');
  await assert.rejects(h.runtime.saveProfile(id, { notes: '旧窗迟到修改' }, { manualFields: ['notes'], original }), error => error.code === 'QQJ_PEOPLE_PROFILE_CONFLICT');
  await h.runtime.saveProfile(id, { notes: '' }, { manualFields: ['notes'] });
  saved = h.db.records.get(key).data.profilesByEntityId[id]; assert.equal(saved.notes, '');
  assert.ok(saved.manualFields.includes('notes'));
});


test('第二批人物保存CAS重基保并发职业，人工可覆盖自动新值且删除目标拒绝', async () => {
  const h = harness(); await h.runtime.refresh(); const [first, second] = h.peopleEntities;
  await h.runtime.saveProfile(first.id, { name: '人物1', notes: '原备注', occupation: '旧职业' }, { manualFields: ['notes'] });
  const key = `chat-${CHAT_A}/${PEOPLE_WORKSPACE_RECORD_ID}`;
  let race = true;
  h.db.hooks.beforePut = async () => {
    if (!race) return;
    race = false;
    const value = structuredClone(h.db.records.get(key)); value.revision++;
    value.data.profilesByEntityId[first.id].occupation = '保存期间新职业'; h.db.records.set(key, value);
  };
  await h.runtime.saveProfile(first.id, { notes: '本次人工备注' }, { manualFields: ['notes'] });
  assert.equal(h.db.records.get(key).data.profilesByEntityId[first.id].occupation, '保存期间新职业');
  assert.equal(h.db.records.get(key).data.profilesByEntityId[first.id].notes, '本次人工备注');
  await h.runtime.saveProfile(second.id, { name: '人物2', notes: '自动旧值' }, { manualFields: [] });
  const original = structuredClone(h.runtime.getState().profilesByEntityId[second.id]);
  const value = structuredClone(h.db.records.get(key)); value.revision++;
  value.data.profilesByEntityId[second.id].notes = '后台自动新值'; h.db.records.set(key, value);
  await h.runtime.saveProfile(second.id, { notes: '人工最高校准' }, { manualFields: ['notes'], original });
  assert.equal(h.db.records.get(key).data.profilesByEntityId[second.id].notes, '人工最高校准');
  await h.runtime.deletePerson(second.id);
  await assert.rejects(h.runtime.saveProfile(second.id, { notes: '已删旧窗' }, { manualFields: ['notes'], original }), error => error.code === 'QQJ_PEOPLE_PROFILE_ENTITY_INVALID');
});

test('人物出场按自身来源去重，聚合不借别人的楼，基线CHAR保持主角身份', async () => {
 const h=harness(),first=h.peopleEntities[0],second=h.peopleEntities[1];
 h.setReachable({...h.reachable,entities:h.reachable.entities.map(e=>[first.id,second.id].includes(e.id)?{...e,nameKind:'temporary',aliases:[]}:e),baseline:{characterCard:{entityId:first.id}},floorMemories:[
  {recordStatus:'active',floorId:'aggregate',sourceFloorIds:['f1','f2'],participants:[{entityId:first.id,evidenceRefs:[{floorId:'f1'},{floorId:'f1'}]},{entityId:second.id,evidenceRefs:[{floorId:'f1'},{floorId:'f2'}]}]},
  {recordStatus:'active',floorId:'f1',participants:[{entityId:first.id,evidenceRefs:[]}]}
 ]});
 h.setMemoryState({cseSubjects:[]},false);await h.runtime.refresh({refreshMemory:false});
 const people=h.runtime.getState().people,a=people.find(p=>p.entityId===first.id),b=people.find(p=>p.entityId===second.id);
 assert.equal(a.appearanceCount,1);assert.equal(a.mainCharacter,true);assert.equal(a.nameKind,'temporary');assert.equal(b.appearanceCount,2);
});

test('获证真名同步自动旧称呼资料的只读姓名投影，人工及独立资料名保持', async () => {
 for(const [name,manualFields,expected] of [['师父',[],'青禾'],['师父',['name'],'师父'],['药铺青先生',[],'药铺青先生']]){
  const h=harness(),original={...h.peopleEntities[0],displayName:'师父',nameKind:'stable',aliases:[]};
  h.setReachable({...h.reachable,entities:h.reachable.entities.map(e=>e.id===original.id?original:e)});
  await h.runtime.refresh({refreshMemory:false});await h.runtime.saveProfile(original.id,{name,occupation:'药师'},{manualFields});
  h.setReachable({...h.reachable,entities:[...h.reachable.entities,{...original,id:ids[10],displayName:'青禾',nameKind:'named',status:'merged',mergedIntoEntityId:original.id}]});
  await h.runtime.refresh({refreshMemory:false});
  const state=h.runtime.getState(),person=state.people.find(p=>p.entityId===original.id);
  assert.equal(person.displayName,expected);assert.equal(person.profile.name,expected);assert.equal(person.profile.occupation,'药师');
  assert.equal(state.profilesByEntityId[original.id].name,name,'展示投影不重写存档姓名');
 }
});

test('人物整理只接受外部绑定的人物键，字段包装保留旧值和人工优先', async () => {
  let calls = 0;
  const h = harness({ generate: async () => {
    calls++;
    return { responseText: JSON.stringify({ result: { profiles: [
      { person_key: 'person-1', occupation: '', fields: { occupation: '新职业', hair: '深棕短发', notes: '覆盖人工' } },
      { fields: { personKey: 'person-1', notes: '错误归属' } },
    ] } }) };
  } });
  const target = h.peopleEntities[0];
  await h.runtime.refresh();
  await h.runtime.setSelectedEntityIds([target.id]);
  await h.runtime.saveProfile(target.id, { name: '人物1', occupation: '旧职业', notes: '人工笔记' }, { manualFields: ['notes'] });
  await h.runtime.regenerateProfile(target.id);
  const profile = h.runtime.getState().profilesByEntityId[target.id];
  assert.equal(calls, 1);
  assert.equal(profile.occupation, '旧职业');
  assert.equal(profile.hair, '深棕短发');
  assert.equal(profile.notes, '人工笔记');
});

test('整理按原始身份隔离别人的整稿，重整能脱离旧错档并保留人工', async () => {
  let reply, request;
  const h = harness({ generate: async options => {
    request = JSON.parse(options.taskMessages[0].content);
    return { jsonData: { profiles: reply } };
  } });
  const [father, other] = h.peopleEntities;
  father.aliases.push({ name: '剧情标题' });
  await h.runtime.refresh();
  await h.runtime.setSelectedEntityIds([father.id, other.id]);
  reply = [
    { personKey: 'person-1', name: '剧情标题', aliases: ['人物1'], occupation: '错稿' },
    { personKey: 'person-2', name: '新真名', aliases: ['剧情标题', '二哥'], occupation: '医生' },
  ];
  await h.runtime.generateMissingProfiles();
  let state = h.runtime.getState();
  assert.equal(state.profilesByEntityId[father.id], undefined);
  assert.equal(state.profilesByEntityId[other.id].aliases, '二哥');
  assert.equal(state.profilesByEntityId[other.id].name, '新真名');
  assert.equal(state.lastGenerationReport.conflicts, 1);
  await h.runtime.saveProfile(father.id, { name: '剧情标题', occupation: '错稿', notes: '人工备注' }, { manualFields: ['notes'] });
  reply = [{ personKey: 'person-1', name: '剧情标题', aliases: ['卡主'], hair: '错发色' }];
  await assert.rejects(h.runtime.regenerateProfile(father.id), /没有可保存/);
  assert.equal(request.people[0].currentName, father.displayName);
  assert.ok(!request.people[0].aliases.includes('剧情标题'));
  assert.deepEqual(request.people[0].existingProfile, {});
  assert.equal(h.runtime.getState().profilesByEntityId[father.id].hair, '');
  reply = [{ personKey: 'person-1', name: '本名', aliases: ['家父'], notes: '尝试替代' }];
  await h.runtime.regenerateProfile(father.id);
  state = h.runtime.getState();
  assert.equal(state.profilesByEntityId[father.id].name, '本名');
  assert.equal(state.profilesByEntityId[father.id].occupation, '');
  assert.equal(state.profilesByEntityId[father.id].notes, '人工备注');
});

test('千语通过本档人物批量确认编辑及清空 user 别名，回读不产生千人档案', async () => {
  const { createMemoryAdapter } = await import('../src/v3/qianyu/memory-adapter.js');
  const { createProposalBook } = await import('../src/v3/qianyu/plans.js');
  const { verifyDomain } = await import('../src/v3/qianyu/domain-plans.js');
  const h = harness();
  await h.runtime.refresh();
  const identity = { chatId: CHAT_A };
  h.reachable.rootRevision = 1;
  const peopleStore = createPeopleWorkspaceStore({ client: h.db.client });
  const user = entity(USER, '用户', { specialRole: 'user', aliases: [{ name: '旧称' }] });
  const adapter = createMemoryAdapter({
    store: { readReachable: async () => null, readRoot: async () => ({ status: 'ready', revision: 1, data: { chatId: CHAT_A, narrativeGeneration: 1 } }) },
    memoryRuntime: {
      getQianshiSnapshot: () => ({}),
      getState: () => ({ chatId: CHAT_A, rootRevision: 1, narrativeGeneration: 1 }),
      getQianshiEditPeople: () => buildEntityIdentityDirectory({ entities: [user], identityProjection: h.runtime.getIdentityProjection() })
        .map(row => ({ entityId: row.entityId, name: row.displayName, aliases: row.aliases, specialRole: row.specialRole })),
    },
    identity: () => identity, peopleStore, peopleRuntime: h.runtime,
  });
  const read = () => adapter.read({ peopleOnly: true });
  for (const aliases of [['阿青'], []]) {
    const snapshot = await read();
    const book = createProposalBook();
    const add = fields => book.addDomain(snapshot, { kind: 'profile_update', ref: 'R:' + USER, fields, reason: '修正用户别名' });
    assert.throws(() => add({ name: '改名' }));
    add({ aliases });
    const preview = book.makePreview(snapshot);
    const result = await adapter.writePeopleBatch(snapshot, preview.entries);
    assert.deepEqual(result.failed, []);
    const after = await read();
    assert.equal(verifyDomain(after, preview.entries[0]), true);
    assert.deepEqual(after.people[0].aliases, aliases);
    const record = (await peopleStore.read(identity)).data;
    assert.equal(record.profilesByEntityId[USER], undefined);
    assert.deepEqual(normalizeIdentityProjection(record).manualAliasesByEntityId[USER], aliases);
  }
});

test('Studio 人物整理只在旧楼网络等待期放行，跨聊天、准备、回读和同楼见证拦截', { timeout: 8000 }, async () => {
  const entered = Promise.withResolvers(), reply = Promise.withResolvers();
  const checking = Promise.withResolvers(), finishCheck = Promise.withResolvers();
  const compactClient = createCompactApiClient({ fetchImpl: () => { entered.resolve(); return reply.promise; } });
  const h = harness({ generate: async task => {
    const response = await compactClient.generateTask({ ...task, config: { url: 'https://fixture.invalid', key: 'test', model: 'test', timeoutSec: 5, stream: false } });
    checking.resolve();
    await finishCheck.promise;
    return response;
  } });
  const chat = [{ is_user: false, mes: '人物1在场。' }, {is_user: true, mes: '继续'}, {is_user:false, mes:'待改写'}];
  const old = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', chatId: CHAT_A, assistantSeq: 1, hostLocator: { messageIndex: 0 },
    stability: { status: 'stable', proof: {messageIndex: 1} } };
  h.setHostChat(chat);
  h.setReachable({ ...h.reachable, root: { chatId: CHAT_A }, floors: [old] });
  await h.runtime.refresh();
  await h.runtime.setSelectedEntityIds([h.peopleEntities[0].id]);
  const run = h.runtime.regenerateProfile(h.peopleEntities[0].id);
  const probe = (messageId=2, hostChatId='host-a') => readStudioRewriteBlocker({ chat, messageId, message: chat[messageId] }, {
    currentHost: { chat, chatId: hostChatId, context: {chatMetadata:{qianqianjie:{chatId:CHAT_A}}} },
    compactClient, memoryRuntime: { getStudioRewriteWaits: () => [] },
    otherActivity(waits) {
      const people = h.runtime.getStudioRewriteWaits();
      if (!people) return 'people';
      waits.push(...people);
    },
  });
  try {
    assert.notEqual(probe(), '');
    await entered.promise;
    assert.equal(probe(), '');
    assert.notEqual(probe(0), '');
    assert.notEqual(probe(2, 'other-chat'), '');
    const saving = h.runtime.saveProfile(h.peopleEntities[0].id, { notes: '本次人工' }, { manualFields: ['notes'] });
    assert.notEqual(probe(), '');
    await saving;
    assert.equal(probe(), '');
    reply.resolve(Response.json({ choices: [{ message: { content: '{"profiles":[{"personKey":"person-1","occupation":"老师"}]}' } }] }));
    await checking.promise;
    assert.notEqual(probe(), '');
    finishCheck.resolve();
    await run;
    assert.equal(probe(), '');
    assert.equal(h.runtime.getState().profilesByEntityId[h.peopleEntities[0].id].notes, '本次人工');
  } finally {
    finishCheck.resolve();
    reply.resolve(Response.error());
    await run.catch(() => {});
  }
});
