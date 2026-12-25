import { filterPlaceFoundationSources, placeWorkspaceDependency } from '../src/v3/place-foundation.js';
import { captureQianchuangCharacterSources } from '../src/place-worldbook-material.js';
import { createWorldInfoSourceCandidates } from '../src/world-info-scanner.js';
import { filterSourcesByPermission } from '../src/source-permission.js';
import test from 'node:test';
import { reviewedCsePacket } from './helpers/reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { readFile, access, mkdtemp, mkdir, writeFile, stat, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createContext, runInContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { dirname, resolve, basename, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { normalizeStoryCalendar, readAxisCalendar } from '../src/v3/calendar-rules.js';
import { captureCalendarYears, liveAxisCalendar, sameAxis, switchCalendar } from '../src/v3/calendar-history.js';
import { DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT } from '../src/story-clock.js';
import { ChatSessionError } from '../src/chat-session.js';
import { cloneHostJsonMetadata, readHostState } from '../src/host-context.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { RECALL_RECEIPT_SCHEMA_VERSION, RECALL_STRATEGY_VERSION, projectHistoricalRecallReceipt } from '../src/v3/recall-runtime.js';
import { createV3RecallRuntime } from '../src/v3/recall-runtime.js';
import { compileCseResponse } from '../src/v3/cse-engine.js';
import { estimateRecallTokens, formatRecallInjection, recallBudget, selectRecall } from '../src/v3/recall-selector.js';
import { selectPrequel } from '../src/v3/recall-prequel.js';
import { normalizeIdentityProjection } from '../src/v3/entity-identity.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { createPeopleWorkspaceStore, createPeopleWorkspaceRuntime } from '../src/v3/people-workspace.js';
import { createPluginUpdates } from '../src/plugin-updates.js';
import { readRecallSource } from '../src/v3/recall-source.js';
import { sanitizeMemoryContent } from '../src/memory-content-sanitizer.js';
import { createTauriBackendFetch } from '../src/tauri-backend.js';
import { localForageHarness } from './helpers/indexeddb-harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = resolve(process.env.QQJ_TEST_MANIFEST ?? resolve(root, 'manifest.json'));
async function readProductionModules(entryPath) {
  const modules = new Map(), directory = dirname(entryPath);
  async function visit(path) {
    if (modules.has(path)) return;
    const source = await readFile(path, 'utf8');
    const parsed = new SourceTextModule(source, { identifier: pathToFileURL(path).href });
    const imports = [...new Set([...(parsed.moduleRequests?.map(item => item.specifier) ?? parsed.dependencySpecifiers),
      ...[...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu)].map(match => match[1])])];
    modules.set(path, { source, imports, sha256: createHash('sha256').update(source).digest('hex') });
    for (const specifier of imports.filter(value => value.startsWith('.'))) {
      const target = resolve(dirname(path), specifier);
      assert.ok(target.startsWith(directory + sep), '产物相对导入必须位于同一dist目录');
      await visit(target);
    }
  }
  await visit(entryPath);
  return modules;
}
const publicMapCatalogUrls = ['https://st-myriadknots.pages.dev/maps-library/catalog.json', 'https://st-myriadknots.pages.dev/maps-real/catalog.json'];
const isPublicMapCatalogUrl = url => publicMapCatalogUrls.includes(String(url));
const nativeJson = value => Array.isArray(value) ? value.map(nativeJson) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, nativeJson(value[key])])) : value;
const fingerprintText = value => `sha256:${createHash('sha256').update(String(value ?? '')).digest('hex')}`;

async function readyFoundationRecords(hostGlobalName, host, manualAliases = false, { expectedFloors = 1, summaries = false, numericCse = null, temporaryPeople = false } = {}) {
  const records = new Map();
  const failed = status => Object.assign(new Error(`HTTP ${status}`), { status });
  const envelope = (data, revision) => ({ schemaVersion: 1, revision, generationId: '11111111-1111-4111-8111-111111111111',
    createdAt: '2026-09-13T00:00:00.000Z', updatedAt: '2026-09-13T00:00:00.000Z', data: structuredClone(data) });
  const client = {
    async get(collection, key) {
      const value = records.get(`${collection}/${key}`);
      if (!value) throw failed(404);
      return envelope(value.data, value.revision);
    },
    async put(collection, key, data, expectedRevision) {
      const recordKey = `${collection}/${key}`, previous = records.get(recordKey);
      if ((previous?.revision ?? 0) !== expectedRevision) throw failed(409);
      const record = { revision: expectedRevision + 1, data: structuredClone(data) };
      records.set(recordKey, record);
      return envelope(record.data, record.revision);
    },
  };
  const hostAdapter = createHostAdapter({ globalRef: { [hostGlobalName]: { getContext: () => host } } });
  const identity = { hostChatId: host.chatId, chatId: host.chatMetadata.qianqianjie.chatId, characterLocator: 'char.png', personaLocator: 'me.png' };
  const store = createFoundationStore({ client, contextProvider: () => identity });
  const runtime = createFoundationRuntime({ hostAdapter, store, contextProvider: () => host,
    now: () => new Date('2026-09-13T00:00:00.000Z'), logger: { warn() {} },
    fetchImpl: async url => {
      if (String(url) === '/api/chats/get') return { ok: true, status: 200, async json() { return [
        { chat_metadata: structuredClone(host.chatMetadata) }, ...structuredClone(host.chat),
      ]; } };
      if (String(url) === '/api/chats/save') return { ok: true, status: 200, async json() { return { ok: true }; } };
      throw new Error(`unexpected offline fixture request: ${String(url)}`);
    },
  });
  const state = await runtime.start();
  assert.equal(state.status, 'ready', '正式foundation runtime应生成可读的真实checkpoint fixture');
  const reachable = await store.readReachable({ mode: 'projection', allowRecallCseFallback: true });
  assert.equal(reachable.status, 'ready');
  assert.ok(reachable.checkpoint, '召回来源必须有经正式Store验证的checkpoint');
  assert.equal(reachable.floors.length, expectedFloors);
  let memory;
  if (manualAliases || summaries || numericCse || temporaryPeople) {
    let summaryCalls = 0, numericCseCalls = 0;
    memory = createV3MemoryRuntime({ foundationRuntime: runtime, store, hostAdapter, isEnabled: () => true,
      automationSettings: () => ({ enabled: false, batchSize: 1 }),
      sanitizerOptions: () => ({ keepTags: 'content' }),
      generateUtilityTask: async () => { summaryCalls++; return { jsonData: temporaryPeople ? { summary: '戴斗笠的人到场。', people: [{ name: '戴斗笠的人', nameKind: 'temporary', presence: 'present' }] } : numericCse ? { summary: '角色平安归来后继续交谈。', people: [{ name: '角色', presence: 'present' }, { name: '你', role: 'user', presence: 'present' }] } : summaries ? { summary: `源旧摘要${summaryCalls}` }
        : { summary: '合成人物到场。', people: [{ name: '合成人物', aliases: ['旧称'], presence: 'present' }] } }; },
      generateAnalysisTask: async options => {
        if (summaries) assert.fail('离线fixture不应请求CSE');
        if (!numericCse) return { jsonData: reviewedCsePacket(options) };
        numericCseCalls++;
        const quant = numericCse === 'valid' ? { emotions: { 满足: 65, 不满: 45 }, expression: 20 } : numericCse === 'expression' ? { emotions: { 满足: '坏值' }, expression: 0 } : numericCse === 'bad' ? { emotions: { 满足: '65', 不满: 101 }, expression: '20' } : undefined;
        const strength = ['valid', 'expression'].includes(numericCse) ? { strength: 70 } : numericCse === 'bad' ? { strength: '70' } : undefined;
        return { jsonData: { userCoreExtraction: { status: 'insufficient' }, subjects: [{ subject: '角色',
          situational: [{ text: '高兴于平安，仍不满冒险', visibility: 'expressed', reason: '本楼明确表达', ...(quant ? { quantification: quant } : {}) }],
          additions: { adaptive: [{ text: '愿求助仍自己决定', visibility: 'expressed', evidence: [{ source: 'canonicalContent', quote: '已有几次经历让角色愿求助仍自己决定' }], ...(strength ? { quantification: strength } : {}) }] },
        }] } };
      }, logger: { warn() {} } });
    await memory.start();
    for (const floor of summaries ? reachable.floors : reachable.floors.slice(0, 1)) await memory.extractFloor(floor.id, { analyzeState: Boolean(numericCse) });
    assert.equal(summaryCalls, summaries ? expectedFloors : 1);
    if (numericCse) { assert.equal(numericCseCalls, 1); records.numericCseCalls = numericCseCalls; }
    if (numericCse === 'legacy') for (const value of records.values()) if (value.data?.recordType === 'stateDelta') { value.data.source.promptVersion = 'qqj-v3-cse-prompt-50'; value.data.source.compilerVersion = 'qqj-v3-cse-prompt-2/calibration-compiler-22'; }
  }
  if (manualAliases) {
    const people = createPeopleWorkspaceRuntime({ store: createPeopleWorkspaceStore({ client }), session: { identity: () => identity },
      foundationRuntime: runtime, memoryRuntime: memory, generateUtilityTask: async () => ({ jsonData: { profiles: [] } }), sourcePermissions: { filterCandidates: ({ candidates }) => candidates }, contextProvider: () => host });
    await people.refresh();
    const person = people.getState().people.find(person => person.entityDisplayName === '合成人物'); assert.ok(person);
    await people.saveProfile(person.entityId, { name: '合成人物', aliases: '人工新称', notes: '合成资料' }, { manualFields: ['aliases'] });
  }
  return records;
}

class ReceiptUiNode {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.children = []; this.parentElement = null; this.attributes = {}; this.dataset = {};
    this.className = ''; this._textContent = ''; this.hidden = false; this.disabled = false; this.style = {};
    this.listeners = new Map(); this.shadowRoot = null;
  }
  get textContent() { return this._textContent + this.children.map(child => child.textContent ?? '').join(''); }
  set textContent(value) { this.replaceChildren(); this._textContent = String(value ?? ''); }
  get classList() { return { contains: value => this.className.split(/\s+/u).includes(value) }; }
  get isConnected() {
    let node = this;
    while (node) { if (node.__documentRoot) return true; node = node.parentElement ?? node.host ?? null; }
    return false;
  }
  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? Object.assign(new ReceiptUiNode('#text'), { textContent: node }) : node;
      child.remove?.(); child.parentElement = this; this.children.push(child);
    }
  }
  replaceChildren(...nodes) { for (const child of this.children) child.parentElement = null; this.children = []; this._textContent = ''; this.append(...nodes); }
  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }
  setAttribute(name, value) {
    const text = String(value); this.attributes[name] = text;
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase())] = text;
    if (name === 'id') this.id = text;
  }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; }
  addEventListener(name, handler) { const values = this.listeners.get(name) ?? []; values.push(handler); this.listeners.set(name, values); }
  emit(name, event = {}) { for (const handler of this.listeners.get(name) ?? []) handler({ currentTarget: this, target: this, ...event }); }
  click() { this.emit('click'); }
  focus() {}
  attachShadow() { const root = new ReceiptUiNode('shadow-root'); root.host = this; this.shadowRoot = root; return root; }
  matches(selector) {
    const tag = /^([a-z][a-z0-9-]*)/iu.exec(selector)?.[1];
    if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    const id = /#([\w-]+)/u.exec(selector)?.[1];
    if (id && this.id !== id) return false;
    for (const match of selector.matchAll(/\.([\w-]+)/gu)) if (!this.classList.contains(match[1])) return false;
    for (const match of selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/gu)) {
      const value = this.getAttribute(match[1]);
      if (value === null || (match[2] !== undefined && value !== match[2])) return false;
    }
    return true;
  }
  querySelectorAll(selector) {
    const result = [];
    const visit = node => { for (const child of node.children) { if (child.matches(selector)) result.push(child); visit(child); } };
    visit(this); return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

class ReceiptUiDocument {
  constructor(messages) {
    this.body = new ReceiptUiNode('body'); this.body.__documentRoot = true;
    this.head = new ReceiptUiNode('head'); this.defaultView = globalThis;
    this.chat = new ReceiptUiNode('main'); this.chat.id = 'chat'; this.chat.setAttribute('id', 'chat'); this.body.append(this.chat);
    for (let index = 0; index < messages.length; index += 1) {
      const source = messages[index];
      const message = new ReceiptUiNode('div'); message.className = `mes${index === messages.length - 1 ? ' last_mes' : ''}${source.is_user ? ' user_mes' : ''}`;
      message.setAttribute('mesid', String(index)); message.setAttribute('is_user', String(source.is_user === true));
      const block = new ReceiptUiNode('div'); block.className = 'mes_block';
      const text = new ReceiptUiNode('div'); text.className = 'mes_text'; text.textContent = source.mes;
      block.append(text); message.append(block); this.chat.append(message);
    }
    this.panel = { __qqjInstance: { show() {}, refresh() {}, setEnabled() {}, openMemory() {} } };
  }
  createElement(tag) { return new ReceiptUiNode(tag); }
  getElementById(id) { return id === 'qqj-panel-host' ? this.panel : this.body.querySelector(`#${id}`); }
  querySelector(selector) { return this.body.matches(selector) ? this.body : this.body.querySelector(selector); }
  querySelectorAll(selector) { return [...(this.body.matches(selector) ? [this.body] : []), ...this.body.querySelectorAll(selector)]; }
}

async function generatedLegacyReceipt10(userMessage) {
  const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const personId = '66666666-6666-4666-8666-666666666666';
  const empty = { chronology: [], locations: [], participants: [], actions: [], observations: [], informationTransfers: [], privateCognition: [], commitments: [], eventFragments: [], exactAnchors: [], openLoops: [], ambiguities: [], cseSignals: [] };
  const floorIds = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
  const memoryIds = ['44444444-4444-4444-8444-444444444441', '44444444-4444-4444-8444-444444444442', '44444444-4444-4444-8444-444444444443'];
  const deltaIds = ['55555555-5555-4555-8555-555555555551', '55555555-5555-4555-8555-555555555552', '55555555-5555-4555-8555-555555555553'];
  const floors = floorIds.map((id, index) => ({ id, assistantSeq: index + 1 }));
  const memories = floors.map((floor, index) => ({ id: memoryIds[index], floorId: floor.id, recordStatus: 'active', summary: { effectiveSource: 'ai', aiText: `旧楼摘要${floor.assistantSeq}` }, ...empty }));
  const privateState = { id: '77777777-7777-4777-8777-777777777771', text: '仍在钟楼等候', visibility: 'private', reason: '未公开的旧约', origin: 'floor', towardEntityId: null, sourceFloorId: floorIds[0], sourceDeltaId: deltaIds[0] };
  const headId = '88888888-8888-4888-8888-888888888888';
  const trackedBindings = [{ entityId: personId, labels: ['裴晚生', '阿裴'], specialRole: 'char' }];
  const compile = async (index, situational, previousCurrentState) => compileCseResponse({
    response: { subjects: [{ subject: '裴晚生', situational }] },
    envelope: { scope: { floorId: floorIds[index], floorMemoryId: memoryIds[index], chatId, narrativeGeneration: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', baselineId: '99999999-9999-4999-8999-999999999999', trackedBindings, knownBindings: trackedBindings, evidenceSources: [], coreUserEditedSubjectEntityIds: [] } },
    previousCurrentState, now: '2026-09-10T00:00:00.000Z', deltaId: deltaIds[index],
  });
  const first = await compile(0, [{ text: privateState.text, visibility: privateState.visibility, reason: privateState.reason },
    { text: '仍在钟楼保管赴约钥匙', visibility: 'private', reason: '为赴约留门' }], null);
  const second = await compile(1, [], { id: deltaIds[0], subjects: first.delta.subjectSnapshots });
  const third = await compile(2, [{ text: '已经回到钟楼准备赴约', visibility: 'private', reason: '重新履行旧约' }], { id: deltaIds[1], subjects: second.delta.subjectSnapshots });
  const reachable = { status: 'ready', rootRevision: 1,
    root: { chatId, narrativeGeneration: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', headCheckpointId: headId },
    checkpoint: { id: headId }, baseline: { id: '99999999-9999-4999-8999-999999999999' }, floors, floorMemories: memories,
    currentStates: [], entities: [{ id: personId, entityType: 'person', displayName: '裴晚生', aliases: [{ name: '阿裴' }], specialRole: 'char', recordStatus: 'active', status: 'established' }],
    stateDeltas: [first.delta, second.delta, third.delta] };
  const chat = [{ is_user: false, is_system: false, mes: '旧楼正文' }, userMessage];
  const context = { chatMetadata: { qianqianjie: { chatId } }, constants: { promptTypes: { IN_CHAT: 1 }, promptRoles: { SYSTEM: 0 } }, setExtensionPrompt() {}, async saveChat() {} };
  const runtime = createV3RecallRuntime({ store: { readReachable: async () => structuredClone(reachable) }, hostAdapter: { snapshot: () => ({ context, chat }) },
    sourceReader: ({ now }) => readRecallSource({ store: { readReachable: async () => structuredClone(reachable) }, now }),
    selector: selectRecall, pluginVersion: '0.1.8-test', now: () => new Date('2026-09-10T00:00:00.000Z'), logger: { warn() {} } });
  const generated = await runtime.intercept(chat, 12000, null, 'normal');
  assert.equal(generated.lastRecall.status, 'ready', '旧版签名材料应来自正式runtime封签');
  const receipt = structuredClone(userMessage.extra.qqj_v3_recall_receipt);
  receipt.schemaVersion = 10; receipt.strategyVersion = 'continuity-v5';
  receipt.selectedFloors = []; receipt.selectedStates = [];
  receipt.injectionText = '旧版召回原文：这段文本应按纯文本折叠展示。';
  receipt.selectedCseChanges = [{ deltaId: deltaIds[0], floorId: floorIds[0], assistantSeq: 1,
    subjectEntityId: personId, subject: '林岚', layer: 'situational', action: 'add', before: null,
    after: { text: '仍维持同一约定', visibility: 'private', reason: '持续状态', origin: 'floor', toward: '周宁',
      towardEntityId: '11111111-1111-4111-8111-111111111112', sourceAssistantSeq: null } }];
  for (const key of ['qianshiDeletionWitness', 'selectedLocationReferences', 'locationReferenceDependency', 'qianshiProgress', 'storylines', 'timeDependencies', 'stateProgressions']) delete receipt[key];
  receipt.userMessageIndex = 1;
  const digest = value => `sha256:${createHash('sha256').update(String(value ?? '')).digest('hex')}`;
  receipt.userContentFingerprint = digest(userMessage.mes);
  receipt.receiptFingerprint = digest(JSON.stringify([receipt.schemaVersion, receipt.pluginVersion, receipt.chatId, receipt.narrativeGeneration,
    receipt.headCheckpointId, receipt.rootRevision, receipt.userMessageIndex, receipt.userContentFingerprint, receipt.queryFingerprint,
    receipt.generationType, receipt.selectedFloors, receipt.selectedStates, receipt.coverage, receipt.injectionText, receipt.stages,
    receipt.skipReasons, receipt.completionStatus, receipt.createdAt, receipt.bodyMatchFingerprint, receipt.strategyVersion,
    receipt.selectedCseChanges, receipt.selectorDiagnostic, receipt.timings]));
  return receipt;
}

async function generatedCurrentReceipt18({ hostGlobalName, chat, userMessage, rootRecord, contextSize, rich = false }) {
  const chatId = rootRecord.data.chatId;
  const narrativeGeneration = rootRecord.data.narrativeGeneration;
  const headCheckpointId = rootRecord.data.headCheckpointId;
  const personId = '99999999-9999-4999-8999-999999999991';
  const stateId = '99999999-9999-4999-8999-999999999992';
  const archiveText = `Archive ledger: ${'This is a neutral archival note about records and context. '.repeat(70)}`.slice(0, 3900);
  const richHistoryText = '合成旧事：林岚在门口留下钥匙。';
  const richStorylines = rich ? Array.from({ length: 8 }, (_, index) => ({
    storylineId: `rich-line-${index + 1}`, title: `合成来源线 ${index + 1}`, basis: '离线回执展示合同样本。',
  })) : [];
  const richStates = rich ? Array.from({ length: 26 }, (_, index) => ({
    stateId: `rich-state-${index + 1}`, subjectEntityId: personId, subject: '林岚', layer: 'core',
    towardEntityId: null, toward: null, text: `合成当前状态 ${index + 1}`, reason: '本地展示合同样本',
    visibility: 'authorial', sourceFloorId: null, sourceDeltaId: null, sourceAssistantSeq: null,
    storylineId: richStorylines[index % richStorylines.length].storylineId,
  })) : [];
  const richFloors = rich ? [{
    floorId: 'rich-floor-history-1', floorMemoryId: 'rich-floor-memory-1', assistantSeq: 1,
    reasons: ['离线固定选择夹具'],
    chronology: [], items: [{ category: 'objective', kind: 'event', recallSection: 'distant',
      storylineId: 'rich-line-1', text: richHistoryText }],
  }] : [];
  const richChanges = [];
  const richLocations = rich ? Array.from({ length: 5 }, (_, index) => ({
    text: `合成地点参照 ${index + 1}`, sourceFloorId: null, assistantSeq: null, hostLocator: null,
  })) : [];
  const richProgress = rich ? { projectionVersion: 1, text: '本轮千事进度：离线合同样本。', eventIds: [], matterIds: [] } : null;
  // A narrow source DTO avoids projecting a full graph while preserving the selected floor's source identity.
  const source = {
    status: 'ready', rootRevision: rootRecord.revision,
    chatId, narrativeGeneration, headCheckpointId,
    coverage: { stableAiFloors: rich ? 70 : 0, stableThroughAssistantSeq: rich ? 70 : 0,
      rememberedAiFloors: rich ? 70 : 0, missingAssistantSeq: [], cseThroughAssistantSeq: rich ? 70 : 0, memoryComplete: true, cseCurrent: true },
    floors: [], floorMemories: rich ? [{ floorId: richFloors[0].floorId, floorMemoryId: richFloors[0].floorMemoryId,
      assistantSeq: richFloors[0].assistantSeq, summary: richHistoryText, chronology: [], items: richFloors[0].items }] : [],
    bodyMatchRefs: rich ? [{ floorId: richFloors[0].floorId, floorMemoryId: richFloors[0].floorMemoryId,
      assistantSeq: richFloors[0].assistantSeq, rawFingerprint: fingerprintText(richHistoryText),
      canonicalFingerprint: fingerprintText(sanitizeMemoryContent(richHistoryText, {})),
      hostLocator: { messageIndex: 0, swipeId: 0, selectedSwipeIndex: 0 } }] : [], cseChanges: richChanges,
    entities: [{ entityId: personId, entityType: 'person', displayName: '林岚', aliases: [], specialRole: 'char' }],
    currentState: [{ subjectEntityId: personId, core: [...(rich ? richStates.map(({ stateId, text, visibility, reason, sourceFloorId, sourceDeltaId, sourceAssistantSeq }) => ({
      stateId, text, visibility, reason, origin: 'baseline', towardEntityId: null, sourceFloorId, sourceDeltaId, sourceAssistantSeq,
    })) : []), {
      stateId, text: archiveText, visibility: 'authorial', reason: '持续设定', origin: 'baseline',
      towardEntityId: null, sourceFloorId: null, sourceDeltaId: null, sourceAssistantSeq: null,
    }], adaptive: [], situational: [] }],
    readiness: { status: 'caughtUp', hostConfirmed: true, summaryStatus: 'caughtUp', summaryMissingFloorIds: [], visibleSummaryFloorIds: [] },
    sourceReadAttempts: { reachableReads: 0, exitPoint: 'testSourceDto' },
  };
  const context = {
    // This producer exercises an existing archive, outside the fresh-chat exemption.
    chatId: 'host-chat', chatMetadata: { qianqianjie: { chatId }, qianqianjiePrequel: '用户明确导入的过去经历。' },
    constants: { promptTypes: { IN_CHAT: 1 }, promptRoles: { SYSTEM: 0 } },
    setExtensionPrompt() {}, async saveChat() { return true; },
  };
  const store = {
    async readReachable() { throw new Error('narrow DTO fixture should not read a graph'); },
    async readRoot() { return { status: 'ready', revision: rootRecord.revision, data: structuredClone(rootRecord.data) }; },
  };
  const runtimeWarnings = [];
  const richSelector = args => {
    const selected = selectRecall(args);
    if (!rich) return selected;
    const entityById = new Map([[personId, { entityId: personId, displayName: '林岚', specialRole: 'char' }]]);
    const injectionText = formatRecallInjection({ coverage: source.coverage, floors: richFloors, states: richStates,
      cseChanges: richChanges, entityById, storylines: richStorylines, locationReferences: richLocations });
    return { ...selected, floors: richFloors, states: richStates, cseChanges: richChanges, storylines: richStorylines,
      locationReferences: richLocations, qianshiProgress: richProgress, injectionText,
      stages: { ...selected.stages, selected: richFloors.length, recentSummaryCount: richFloors.length,
        stateCount: richStates.length, currentStateCount: richStates.length,
        cseChangeCount: richChanges.length, storylineCount: richStorylines.length,
        finalInjectionItemCount: richFloors.length + richStates.length + richChanges.length + richLocations.length } };
  };
  const runtime = createV3RecallRuntime({ store,
    hostAdapter: { snapshot: () => ({ context, chat }) },
    selector: richSelector,
    ...(rich ? { qianshiProgressProvider: async currentSource => ({
      anchor: { headCheckpointId: currentSource.headCheckpointId, narrativeGeneration: currentSource.narrativeGeneration },
      projectionVersion: 1, text: '本轮千事进度：离线合同样本。', eventIds: [], matterIds: [],
    }) } : {}),
    sourceReader: async () => source,
    pluginVersion: JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8')).version,
    now: () => new Date('2026-09-13T00:00:00.000Z'), logger: { warn(...args) { runtimeWarnings.push(args.map(value => value instanceof Error
      ? { name: value.name, code: value.code ?? null, message: value.message, stack: value.stack }
      : value)); } },
  });
  const result = await runtime.intercept(chat, contextSize, null, 'normal');
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(result.lastRecall.status, 'ready', `${hostGlobalName} 正式runtime应生成当前回执：${JSON.stringify({ status: result.lastRecall.status, skipReasons: result.lastRecall.skipReasons, stages: result.lastRecall.stages, coverage: result.lastRecall.coverage, error: result.lastRecall.error ?? null, warnings: runtimeWarnings })}`);
  const receipt = userMessage.extra?.qqj_v3_recall_receipt;
  assert.equal(receipt?.schemaVersion, RECALL_RECEIPT_SCHEMA_VERSION, `${hostGlobalName} 预算输入应来自当前receipt producer`);
  if (rich) {
    assert.equal(receipt.strategyVersion, RECALL_STRATEGY_VERSION, `${hostGlobalName} rich receipt 使用当前策略版本`);
  assert.ok(receipt.selectedStates.length > 24, `${hostGlobalName} 样本超过旧状态上限`);
    assert.ok(receipt.storylines.length > 4, `${hostGlobalName} 样本超过旧剧情线数量上限`);
    assert.equal(receipt.selectedLocationReferences.length, 5);
    assert.ok(receipt.qianshiProgress?.text);
  }
  assert.equal(receipt?.pluginVersion, JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8')).version);
  return { receipt, result };
}

async function isolateBundle(hostGlobalName, { enabled = false, manualAliases = false, temporaryPeople = false, wrapperSeed = null, coreCacheEnabled, withExistingPanel = false, legacyReceiptUi = false, legacyReceiptPrequelBudget = null, mainApi = 'openai', invokeTypes = [], invokeLocationReference = false, locationReferenceChat = false, initializeWithoutSubtle = false, allowIdentityWrites = false, unstableAi0 = false, withoutQqjIdentity = false, numericCse = null, recallInterrupt = false, recallOverlap = null, recallExcludedEdit = false, emptyCoreUser = null, verifyRecallAttributePrompt = false, fileOwnedIdentity = false, tauri = false, privateDiagnostics = false, startupBindFailure = false, metadataWithUncloneableField = false, metadataProxy = false, firstIdentityChat = null, nativeBranch = null, clockSetterFailure = false, messagesWithUncloneableField = false, probeTtTrashStudio = false } = {}) {
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  const bundlePath = process.env.QQJ_TEST_BUNDLE ? resolve(process.env.QQJ_TEST_BUNDLE) : resolve(root, manifest.js.split('?')[0]);
  const seededSettings = wrapperSeed ? structuredClone(wrapperSeed) : { qianqianjie: {}, 'schedule-planner': {} };
  if (numericCse) Object.assign(seededSettings.qianqianjie, { apiUrl: 'https://numeric-fixture.invalid/v1', apiKey: 'synthetic-only', apiModel: 'mock', ...(recallInterrupt ? { apiStream: true, apiQianqianjieRetryCount: 4 } : {}) });
  const selectionGates = [], selectionWaiters = new Map(), overlapNotices = [];
  const eventRegistrations = new Map();
  const eventHandlers = new Map();
  const startupWarnings = [];
  const fetchRequests = [];
  const testConsole = { ...console, warn(...args) { startupWarnings.push(args); } };
  const backendRecords = new Map();
  const ttRecords = new Map();
  const ttReadKeys = [];
  const ttRootChecks = [];
  let ttWritesInFlight = 0, ttMaxWritesInFlight = 0;
  let backendWriteCalls = 0, numericRecallCalls = 0;
  let saveMetadataCalls = 0;
  let chatSaveCalls = 0;
  const ttKey = ({ namespace, table = 'main', key }) => `${namespace}/${table}/${key}`;
  const ttMaintenance = new Map();
  const gcMayStart = Promise.withResolvers(), gcMayFinish = Promise.withResolvers();
  const gcPageStarted = Promise.withResolvers();
  let gcLockAcquired = false;
  const ttStore = {
    async tryGetJson(options) {
      const key = ttKey(options);
      const records = options.namespace === 'qqj-trash-gc-maintenance-v1' ? ttMaintenance : ttRecords;
      ttReadKeys.push(key);
      return records.has(key) ? { found: true, value: structuredClone(records.get(key)) } : { found: false };
    },
    async deleteJson(options) { ttRecords.delete(ttKey(options)); },
    async setJson(options) {
      if (options.namespace === 'qqj-trash-gc-maintenance-v1') { ttMaintenance.set(ttKey(options), nativeJson(options.value)); return; }
      if (!tauri || !nativeBranch) { ttRecords.set(ttKey(options), nativeJson(options.value)); return; }
      ttWritesInFlight++; ttMaxWritesInFlight = Math.max(ttMaxWritesInFlight, ttWritesInFlight);
      try {
        await new Promise(resolve => setImmediate(resolve));
        const slot = options.value.serialized ? JSON.parse(options.value.serialized) : null, data = slot?.current?.data;
        if (data?.recordType === 'root' && data.chatId !== branchSource?.chatId && data.headCheckpointId) {
          const saved = new Map([...ttRecords.values()].flatMap(value => value.rows?.map(([, row]) => row) ?? [value])
            .filter(value => value.serialized).map(value => JSON.parse(value.serialized))
            .filter(item => item.collection === slot.collection).map(item => [item.recordId, item.current?.data]));
          const checkpoint = saved.get(`v3-checkpoint-${data.headCheckpointId}`);
          assert.ok(checkpoint, 'TT root不能先于checkpoint保存');
          for (const [field, prefix] of [['floors', 'v3-floor-'], ['floorMemories', 'v3-floor-memory-'], ['entities', 'v3-entity-'], ['stateDeltas', 'v3-state-delta-'], ['currentStates', 'v3-current-state-']]) {
            for (const id of checkpoint.producedRefs[field]) assert.ok(saved.has(prefix + id), 'root发布前所有引用记录均已完成');
          }
          for (const key of checkpoint.producedRefs.indexes) assert.ok(saved.has(key));
          ttRootChecks.push(data.chatId);
        }
        ttRecords.set(ttKey(options), nativeJson(options.value));
      } finally { ttWritesInFlight--; }
    },
    async listKeys({ namespace, table = 'main' }) {
      // Startup may enumerate the page directory. Only hold the actual GC listing.
      if (probeTtTrashStudio && gcLockAcquired && namespace === 'qqj-bainiao-v1') { gcPageStarted.resolve(true); await gcMayFinish.promise; }
      const prefix = `${namespace}/${table}/`; return [...ttRecords.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)); },
    async listTables({ namespace }) { return [...new Set([...ttRecords.keys()].filter(key => key.startsWith(`${namespace}/`)).map(key => key.split('/')[1]))]; },
  };
  let hostShaCalls = 0;
  const hostShaInputs = [];
  let ai0BodyReads = 0;
  const ai0Text = '新聊天正在生成的 AI0 正文';
  const ai0Message = { is_user: false, is_system: false, get mes() { ai0BodyReads += 1; return ai0Text; }, swipes: [ai0Text], swipe_id: 0 };
  const hostChat = numericCse ? [
    { is_user: false, is_system: false, is_hidden: true, mes: '角色看到你平安归来，开心但不满冒险；已有几次经历让角色愿求助仍自己决定。' },
    { is_user: true, is_system: false, mes: '角色，继续讨论平安归来与求助。', send_date: '2026-09-13T00:00:00.000Z', extra: {} },
  ] : firstIdentityChat ? structuredClone(firstIdentityChat.live) : locationReferenceChat ? [
    { is_user: false, is_system: false, mes: '明天继续讨论住处。<location>东区公寓·卧室</location>', swipes: ['明天继续讨论住处。<location>东区公寓·卧室</location>'], swipe_id: 0 },
    { is_user: true, is_system: false, mes: '接着说下去', send_date: '2026-09-13T00:00:00.000Z', extra: {} },
  ] : legacyReceiptUi ? [
    { is_user: false, is_system: false,
      mes: legacyReceiptPrequelBudget?.richCurrent ? '合成旧事：林岚在门口留下钥匙。' : legacyReceiptPrequelBudget ? '旧楼正文' : '昨晚讨论了住处和约定。',
      swipes: [legacyReceiptPrequelBudget?.richCurrent ? '合成旧事：林岚在门口留下钥匙。' : legacyReceiptPrequelBudget ? '旧楼正文' : '昨晚讨论了住处和约定。'], swipe_id: 0 },
    { is_user: true, is_system: false, mes: legacyReceiptPrequelBudget ? '林岚，请继续 archive ledger 的归档说明。' : '继续刚才的话题。', send_date: '2026-09-13T00:00:00.000Z', extra: {} },
    ...(!legacyReceiptPrequelBudget ? [{ is_user: true, is_system: false, mes: '再接着说。', send_date: '2026-09-13T00:01:00.000Z', extra: {} }] : []),
  ] : unstableAi0 ? [ai0Message] : initializeWithoutSubtle || fileOwnedIdentity ? [
    { is_user: false, is_system: false, mes: '产物指纹🙂', swipes: ['产物指纹🙂'], swipe_id: 0 },
    { is_user: true, is_system: false, mes: '确认', send_date: '2026-09-13T00:00:00.000Z' },
  ] : [];
  const host = {
    characterId: 0, groupId: null, chatId: 'host-chat', characters: [{ avatar: 'char.png', name: '角色' }], userAvatar: 'me.png',
    chatMetadata: enabled ? {
      qianqianjie: withoutQqjIdentity ? { schemaVersion: 1 } : { schemaVersion: fileOwnedIdentity ? 2 : 1, chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        ...(fileOwnedIdentity ? { file: { characterLocator: 'char.png', hostChatId: 'host-chat' } } : {}) },
      ...(legacyReceiptPrequelBudget ? { qianqianjiePrequel: legacyReceiptPrequelBudget.text } : {}),
      ...(invokeLocationReference ? { qianqianjiePrequel: '用户明确导入的过去经历，继续核对已有地点参照。' } : {}),
      ...(metadataWithUncloneableField ? { otherPlugin: { label: '保留字段', transient: () => 'not stored' } } : {}),
    } : {},
    chat: hostChat,
    mainApi,
    uuidv4: () => '11111111-1111-4111-8111-111111111111',
    async saveMetadata() { saveMetadataCalls += 1; },
    ...(locationReferenceChat ? { async saveChat() { chatSaveCalls += 1; if (numericCse) hostFile = { header: { chat_metadata: structuredClone(host.chatMetadata) }, chat: structuredClone(host.chat) }; return true; } } : {}),
    getRequestHeaders: () => ({}), eventTypes: { APP_READY: 'app-ready', CHAT_CHANGED: 'chat', PERSONA_CHANGED: 'persona', MESSAGE_EDITED: 'edited', ...(recallOverlap ? { GENERATION_STARTED: 'started', GENERATION_AFTER_COMMANDS: 'after-commands', GENERATION_ENDED: 'ended', GENERATION_STOPPED: 'stopped' } : {}) },
    eventSource: { once(name, callback) { assert.equal(name, 'app-ready'); eventRegistrations.set(name, (eventRegistrations.get(name) ?? 0) + 1); assert.equal(callback(), undefined, '已就绪宿主回放不等待QQJ准备'); }, on(name, callback) { const handlers = eventHandlers.get(name) ?? []; handlers.push(callback); eventHandlers.set(name, handlers); if (startupBindFailure && name === 'chat') throw new TypeError('PRIVATE startup binding detail'); eventRegistrations.set(name, (eventRegistrations.get(name) ?? 0) + 1); } },
  };
  if (firstIdentityChat) host.chatMetadata = { otherPlugin: { header: '保留' } };
  let branchSource = null;
  let readyRecords = locationReferenceChat || legacyReceiptUi || fileOwnedIdentity ? await readyFoundationRecords(hostGlobalName, host, manualAliases, { numericCse, temporaryPeople }) : null;
  if (nativeBranch) {
    const sourceChatId = host.chatMetadata.qianqianjie.chatId;
    const sourceHost = { ...host, chatId: 'source-chat', chatMetadata: { qianqianjie: { schemaVersion: 2, chatId: sourceChatId,
      file: { characterLocator: 'char.png', hostChatId: 'source-chat' } } },
    chat: ['首楼主走入庭院。', '主说话。主回应。主离开。', '第三楼主留下末尾物件。'].flatMap((mes, index) => [
      { is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0, extra: { otherPlugin: { kept: index + 1 } } },
      { is_user: true, is_system: false, mes: `确认${index + 1}`, send_date: `2026-09-13T00:0${index}:00.000Z` },
    ]) };
    readyRecords = await readyFoundationRecords(hostGlobalName, sourceHost, false, { expectedFloors: 3, summaries: true });
    const floors = [...readyRecords.values()].map(record => record.data).filter(record => record.recordType === 'floor')
      .sort((left, right) => left.assistantSeq - right.assistantSeq);
    for (const floor of floors) sourceHost.chat[floor.hostLocator.messageIndex].extra.qianqianjie_floor = {
      schemaVersion: 1, chatId: sourceChatId, floorId: floor.id,
    };
    const copiedCount = nativeBranch === 'full3' ? 3 : nativeBranch === 'checkpoint1' ? 1 : 2;
    hostChat.push(...structuredClone(sourceHost.chat.slice(0, copiedCount * 2)));
    if (copiedCount > 1) hostChat[2].mes = hostChat[2].swipes[0] = '主君说话。主君回应。主君离开。';
    if (nativeBranch === 'copy2NewAi') hostChat.push({ is_user: false, is_system: false,
      mes: sourceHost.chat[4].mes, swipes: [sourceHost.chat[4].mes], swipe_id: 0, extra: { otherPlugin: { newAi: true } } });
    host.chatMetadata = structuredClone(sourceHost.chatMetadata);
    branchSource = { chatId: sourceChatId, floors: nativeJson(floors), recordsBefore: JSON.stringify([...readyRecords]) };
  }
  if (tauri && readyRecords) {
    const nativeFetch = createTauriBackendFetch({ globalRef: { __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store: ttStore } } }, crypto: globalThis.crypto } });
    for (const [key, record] of readyRecords) {
      const response = await nativeFetch(`/api/plugins/st-bainiaodata/v1/records/qianqianjie/${key}`, {
        method: 'PUT', body: JSON.stringify({ expectedRevision: 0, data: record.data }),
      });
      assert.equal(response.ok, true, '正式TT适配器应保存离线ready图');
    }
    ttReadKeys.length = 0;
  }
  if (legacyReceiptUi) {
    const receipt = legacyReceiptPrequelBudget
      ? (await generatedCurrentReceipt18({ hostGlobalName, chat: hostChat, userMessage: hostChat[1],
        rootRecord: readyRecords.get(`chat-${host.chatMetadata.qianqianjie.chatId}/v3-root`), contextSize: legacyReceiptPrequelBudget.contextSize,
        rich: legacyReceiptPrequelBudget.richCurrent === true })).receipt
      : await generatedLegacyReceipt10(hostChat[1]);
    hostChat[1].extra ??= {};
    hostChat[1].extra.qqj_v3_recall_receipt = receipt;
  }
  if (legacyReceiptUi) assert.equal(hostChat[1].extra.qqj_v3_recall_receipt?.schemaVersion, legacyReceiptPrequelBudget ? RECALL_RECEIPT_SCHEMA_VERSION : 10,
    'bundle启动前的回执必须由对应的正式当前/历史producer生成');
  const initialHistoricalReceiptSchemaVersion = legacyReceiptUi ? hostChat[1].extra.qqj_v3_recall_receipt.schemaVersion : null;
  const initialLegacyReceiptFingerprint = legacyReceiptUi ? hostChat[1].extra.qqj_v3_recall_receipt.receiptFingerprint : null;
  const initialBudgetReceipt = legacyReceiptPrequelBudget ? structuredClone(hostChat[1].extra.qqj_v3_recall_receipt) : null;
  const historicalReceiptCheck = legacyReceiptUi
    ? await projectHistoricalRecallReceipt(hostChat[1], { chatId: host.chatMetadata.qianqianjie.chatId, userMessageIndex: 1 }) : null;
  if (metadataProxy) host.chatMetadata = new Proxy(host.chatMetadata, {});
  let hostFile = { header: { chat_metadata: metadataWithUncloneableField ? JSON.parse(JSON.stringify(host.chatMetadata)) : structuredClone(host.chatMetadata) }, chat: structuredClone(firstIdentityChat?.saved ?? host.chat) };
  const background = nativeBranch === 'background';
  let click, observe, checkpointNotice;
  const local = new Map();
  if (background) {
    host.chatId = 'source-chat';
    local.set('qqj.local.single-chat.android.v1', branchSource.chatId);
  }
  if (messagesWithUncloneableField) { host.chat[0].extra ??= {}; host.chat[0].extra.transient = () => 'live only'; }
  const initialAi0BodyReads = ai0BodyReads;
  if ((initializeWithoutSubtle || locationReferenceChat || legacyReceiptUi) && !withoutQqjIdentity) backendRecords.set('/api/plugins/st-bainiaodata/v1/records/qianqianjie/chat-identity-bindings/binding-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', {
    revision: 1,
    data: {
      schemaVersion: 1, kind: 'qqj-chat-identity-binding', chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      owner: { hostChatId: 'host-chat', characterLocator: 'char.png', personaLocator: 'me.png' },
      state: 'ready', sourceChatId: null, createdAt: '2026-09-13T00:00:00.000Z', updatedAt: '2026-09-13T00:00:00.000Z',
    },
  });
  if (locationReferenceChat || legacyReceiptUi || fileOwnedIdentity || nativeBranch) {
    for (const [key, record] of readyRecords) backendRecords.set(`/api/plugins/st-bainiaodata/v1/records/qianqianjie/${key}`, record);
  }
  let backendCalls = 0;
  let backendHealthCalls = 0;
  let backendDataCalls = 0, chatReadCalls = 0;
  const backendDataRequestPaths = [];
  let backendTrashGcPostCalls = 0;
  let localForageCreateCalls = 0;
  const ttIdb = tauri ? localForageHarness() : null;
  let mesAppendCalls = 0;
  let styleAppendCalls = 0;
  let observerInstances = 0;
  let abortCalls = 0, mainDispatches = 0, streamReads = 0;
  const promptCalls = [];
  const unloads = [], privateRecords = new Map();
  host.constants = { promptTypes: { IN_CHAT: 17 }, promptRoles: { SYSTEM: 29 } };
  host.setExtensionPrompt = (...args) => { if (clockSetterFailure) throw new Error('optional clock setter failed'); promptCalls.push(args); };
  const message = {
    className: 'mes user-owned', dataset: { mesid: '0' }, children: [],
    getAttribute: name => name === 'mesid' ? '0' : null,
    querySelector: () => null,
    append(...nodes) { mesAppendCalls += nodes.length; this.children.push(...nodes); },
  };
  const existingPanel = { __qqjInstance: { show() {}, refresh() {}, setEnabled() {}, openMemory() {} } };
  const receiptDocument = legacyReceiptUi || numericCse ? new ReceiptUiDocument(hostChat) : null;
  const documentRef = receiptDocument ?? (withExistingPanel ? {
    body: { append() {} }, head: { append(...nodes) { styleAppendCalls += nodes.length; } },
    getElementById: id => id === 'qqj-panel-host' ? existingPanel : null,
    querySelectorAll: selector => selector === '.mes[mesid]' ? [message] : [],
    createElement: tag => ({ tag, dataset: {}, style: {}, children: [], append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = [...nodes]; }, addEventListener() {}, querySelector: () => null }),
  } : undefined);
  const context = createContext({
    ...(tauri ? { __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store: ttStore } } },
      location: { origin: 'tauri://localhost' }, indexedDB: ttIdb.indexedDB, IDBKeyRange: ttIdb.keyRange } : {}),
    ...(probeTtTrashStudio ? { navigator: { locks: { async request(name, optionsOrTask, task) {
      if (name === 'qqj-trash-gc-maintenance-v1') { await gcMayStart.promise; gcLockAcquired = true; }
      return (task ?? optionsOrTask)({ name });
    } } } } : {}),
    ...(recallOverlap ? { toastr: { warning(text) { overlapNotices.push(text); if (recallOverlap.notifyThrows) throw new Error('synthetic notification failure'); } } } : {}),
    console: testConsole, crypto: initializeWithoutSubtle ? {} : globalThis.crypto, TextEncoder, TextDecoder, URL, URLSearchParams, AbortController, DOMException, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval,
    ...(privateDiagnostics ? { location: { origin: 'https://tavern.invalid' }, addEventListener(name, callback) { if (name === 'beforeunload') unloads.push(callback); } } : {}),
    fetch: async (url, options = {}) => {
      fetchRequests.push({ url: String(url), method: options.method ?? 'GET' });
      if (String(url) === '/fixture/main-generation') { mainDispatches++; return { ok: true }; }
      if (numericCse && String(url) === '/api/backends/chat-completions/generate') {
        numericRecallCalls++;
        assert.equal(options.method, 'POST'); const request = JSON.parse(options.body);
        assert.match(request.reverse_proxy, /^https:\/\/numeric-fixture\.invalid\//u);
        assert.match(JSON.stringify(request.messages), /state_exclude_keys/u);
        if (verifyRecallAttributePrompt) {
          const system = request.messages.find(message => message.role === 'system').content;
          assert.match(system, /Q的跟进提醒不代替R.*金额.*执行条件/u);
          assert.match(system, /history_omit_spans/u);
          const payload = JSON.parse(request.messages.find(message => message.role === 'user').content);
          assert.ok(Array.isArray(payload.sourceEvidence), '实际API请求应携带同次选材来源证据');
          assert.ok(payload.candidates.filter(row => row.summarySource !== undefined).every(row => ['ai', 'user', null].includes(row.summarySource)));
        }
        if (recallExcludedEdit) {
          hostChat[0].mes += '<bbi_image>' + 'synthetic image prompt '.repeat(300) + '</bbi_image>';
          for (const handler of eventHandlers.get('edited') ?? []) await handler(0);
        }
        if (recallInterrupt) {
          assert.equal(request.stream, true);
          const reader = { async read() {
            if (streamReads++ === 0) return { done: false, value: new TextEncoder().encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '{"history_exclude_keys":[],"state_exclude_keys":[]}' } }] }) + '\n\n') };
            throw new DOMException('Stream interrupted', 'AbortError');
          }, cancel() {}, releaseLock() {} };
          return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body: { getReader: () => reader } };
        }
        let release; const gate = recallOverlap ? new Promise(resolve => { release = resolve; }) : null;
        if (recallOverlap) { selectionGates.push({ release, signal: options.signal, released: false }); selectionWaiters.get(selectionGates.length)?.(); }
        return { ok: true, status: 200, async json() { if (gate) await gate; return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ history_exclude_keys: [], state_exclude_keys: [] }) } }] }; } };
      }
      if (isPublicMapCatalogUrl(url)) {
        assert.equal(options.method ?? 'GET', 'GET'); assert.equal(options.credentials, 'omit');
        assert.equal(options.body, undefined); assert.equal(options.headers, undefined);
        return { ok: true, json: async () => String(url).includes('/maps-real/') ? { cities: [] } : [] };
      }
      if (nativeBranch && String(url) === '/api/characters/chats') return { ok: true, status: 200,
        async json() { return [{ file_id: 'source-chat' }, { file_id: 'host-chat' }]; } };
      if (background && String(url) === '/api/chats/get' && JSON.parse(options.body).file_name === 'source-chat')
        return { ok: true, async json() { return [{ chat_metadata: structuredClone(host.chatMetadata) }, ...structuredClone(host.chat)]; } };
      if (String(url) === '/api/chats/get') { chatReadCalls++; return hostFile
        ? { ok: true, status: 200, async json() { return [structuredClone(hostFile.header), ...structuredClone(hostFile.chat)]; } }
        : { ok: true, status: 200, async json() { return { new_chat: true }; } }; }
      if (String(url) === '/api/chats/save') {
        chatSaveCalls += 1;
        const body = JSON.parse(options.body), [header, ...chat] = body.chat;
        if (background) { assert.equal(body.file_name, 'host-chat'); assert.equal(body.force, false); }
        header.chat_metadata.integrity = 'host-integrity';
        hostFile = { header, chat };
        return { ok: true, status: 200, async json() { return { ok: true, integrity: 'host-integrity' }; } };
      }
      backendCalls += 1;
      if (options.method && options.method !== 'GET') backendWriteCalls += 1;
      const requestUrl = String(url);
      if (requestUrl.endsWith('/v1/health')) {
        backendHealthCalls += 1;
        if (backendRecords.size > 0) {
          return { ok: true, status: 200, async json() { return { ok: true, api: { current: 1, supported: [1] }, capabilities: { records: true, optimisticRevision: true, recordBatchRead: false, recordIdList: false } }; } };
        }
        return { ok: false, status: 404, async json() { return {}; } };
      }
      backendDataCalls += 1; backendDataRequestPaths.push(requestUrl);
      if (options.method === 'POST' && /\/v1\/trash\/[^/]+\/collect-expired(?:\?|$)/u.test(requestUrl)) backendTrashGcPostCalls += 1;
      if (privateDiagnostics && String(url).endsWith('/diagnostics.local.json')) return { ok: true, json: async () => ({ enabled: true }) };
      if (privateDiagnostics && String(url).includes('/private-diagnostics/')) {
        if (options.method === 'PUT') {
          const body = JSON.parse(options.body), previous = privateRecords.get(String(url));
          assert.equal(body.expectedRevision, previous?.revision ?? 0);
          privateRecords.set(String(url), { revision: body.expectedRevision + 1, data: body.data });
        }
        const value = privateRecords.get(String(url));
        return value ? { ok: true, json: async () => structuredClone(value) } : { ok: false, status: 404 };
      }
      if (initializeWithoutSubtle || locationReferenceChat || legacyReceiptUi || fileOwnedIdentity || nativeBranch) {
        if (options.method === 'PUT' && (nativeBranch || allowIdentityWrites && String(url).includes('/chat-identity-bindings/'))) {
          const body = JSON.parse(options.body), previous = backendRecords.get(String(url));
          assert.equal(body.expectedRevision, previous?.revision ?? 0, '实际dist写入遵守原目标记录CAS');
          const record = { revision: body.expectedRevision + 1, data: body.data };
          backendRecords.set(String(url), record);
          return { ok: true, status: 200, async json() { return nativeBranch ? vmJson(record) : structuredClone(record); } };
        }
        const record = backendRecords.get(String(url));
        return record
          ? { ok: true, status: 200, async json() { return locationReferenceChat || legacyReceiptUi || fileOwnedIdentity || nativeBranch ? vmJson(record) : structuredClone(record); } }
          : { ok: false, status: 404, async json() { return {}; } };
      }
      if (enabled) return { ok: false, status: 404, async json() { return {}; } };
      throw new Error('disabled isolation must not fetch');
    },
    ...(documentRef ? { document: documentRef, MutationObserver: class { constructor() { observerInstances += 1; } observe() {} disconnect() {} } } : {}),
    ...(background ? {
      navigator: { userAgentData: { platform: 'Android' } },
      localStorage: { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value) },
      document: { ...documentRef, addEventListener(type, handler, capture) { if (type === 'click' && capture) click = handler; } },
      MutationObserver: class {
        constructor(fn) { this.fn = fn; }
        observe(row, config) { if (config.attributeFilter?.[0] === 'bookmark_link') observe = this.fn; }
        disconnect() {}
      },
      toastr: { info(text) { if (text.startsWith('检查点记忆')) checkpointNotice = text; } },
    } : {}),
    [hostGlobalName]: {
      getContext: () => host,
      ...(initializeWithoutSubtle ? { libs: { sha256(bytes) { hostShaCalls += 1; hostShaInputs.push(new Uint8Array(bytes)); return createHash('sha256').update(bytes).digest('hex'); } } } : {}),
    },
  });
  const vmJson = value => runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(value))})`, context);
  // These persisted records are JSON-only; clone inside the browser realm as the
  // existing production-dist-branch fixture does, rather than Node's outer realm.
  if (nativeBranch) runInContext('globalThis.structuredClone = value => JSON.parse(JSON.stringify(value))', context);
  const cache = new Map();
  const synthetic = (identifier, exports) => new SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context, identifier });
  async function load(identifier) {
    if (cache.has(identifier)) return cache.get(identifier);
    const path = fileURLToPath(identifier);
    // Host imports use URL-root paths on Windows as well as POSIX.
    const hostPath = new URL(identifier).pathname.replace(new RegExp('^/[A-Za-z]:'), '');
    let module;
    if (hostPath === '/scripts/personas.js') module = synthetic(identifier, { user_avatar: 'me.png', getUserAvatar: name => '/User Avatars/' + name });
    else if (hostPath === '/scripts/utils.js') module = synthetic(identifier, { download: async () => assert.fail('启动不应下载记忆文件') });
    else if (hostPath === '/scripts/user.js') module = synthetic(identifier, { getCurrentUserHandle: () => tauri ? 'default-user' : 'isolated-test-user' });
    else if (hostPath === '/lib.js') module = synthetic(identifier, { showdown: {}, DOMPurify: {}, localforage: { INDEXEDDB: 'INDEXEDDB', createInstance: config => { localForageCreateCalls += 1; return ttIdb ? ttIdb.localForage.createInstance(config) : { async ready() {}, async getItem() { return null; }, async setItem() {}, async removeItem() {}, async keys() { return []; } }; } } });
    else if (hostPath === '/scripts/power-user.js') module = synthetic(identifier, { power_user: { persona_description: '' } });
    else if (hostPath === '/scripts/extensions.js') {
      const qqjSettings = seededSettings.qianqianjie; qqjSettings.pluginEnabled = enabled;
      if (coreCacheEnabled !== undefined) qqjSettings.coreCacheEnabled = coreCacheEnabled;
      module = synthetic(identifier, { extension_settings: seededSettings, extensionTypes: {}, extensionNames: [] });
    }
    else if (hostPath === '/script.js') module = synthetic(identifier, { is_send_press: false, saveSettingsDebounced() {}, getRequestHeaders: () => ({}) });
    else if (hostPath === '/scripts/group-chats.js') module = synthetic(identifier, { is_group_generating: false });
    else if (hostPath === '/scripts/world-info.js') module = synthetic(identifier, { loadWorldInfo: async () => null, selected_world_info: [], world_info: {}, world_info_case_sensitive: false, world_info_match_whole_words: false, world_names: [] });
    else module = new SourceTextModule(await readFile(path, 'utf8'), { context, identifier });
    cache.set(identifier, module);
    return module;
  }
  const entryPath = process.env.QQJ_TEST_BUNDLE ? resolve(process.env.QQJ_TEST_BUNDLE) : bundlePath;
  const entry = await load(pathToFileURL(entryPath).href);
  await entry.link((specifier, referencing) => load(new URL(specifier, referencing.identifier).href));
  await entry.evaluate();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  if (initializeWithoutSubtle) {
    for (let attempt = 0; attempt < 200 && hostShaCalls === 0; attempt += 1) {
      await new Promise(resolvePromise => setImmediate(resolvePromise));
    }
  }
  if (fileOwnedIdentity || nativeBranch) {
    // APP_READY starts the original asynchronous load without awaiting it.
    // Observe its real public terminal state without issuing another read.
    let snapshot;
    // A fixed number of immediate turns can finish before pending host IO
    // under concurrent test load. Keep the same terminal-state assertions.
    const deadline = performance.now() + 3000;
    do {
      snapshot = context.qqj_v3_public_bridge_v1?.getSnapshot?.();
      if (snapshot?.memory?.status === 'ready' && (nativeBranch ? snapshot.memory.syncStatus !== 'syncing' : snapshot.memory.syncStatus === 'idle')) break;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 5));
    } while (performance.now() < deadline);
    assert.equal(snapshot?.memory?.status, 'ready', JSON.stringify({ snapshot,
      startupWarnings: startupWarnings.map(args => args.map(value => value instanceof Error ? { message: value.message, code: value.code } : String(value))),
      backendDataRequestPaths }));
    assert.equal(snapshot?.identity?.qqjChatId, host.chatMetadata.qianqianjie.chatId);
    if (!nativeBranch) assert.equal(snapshot.memory.syncStatus, 'idle', JSON.stringify({ snapshot, startupWarnings: startupWarnings.map(args => args.map(value => value?.code ?? String(value))) }));
  }
  if (background) {
    const row = { getAttribute: name => name === 'mesid' ? '1' : 'host-chat' };
    const button = { classList: { contains: () => false }, closest: () => row };
    click({ target: { closest: () => button } });
    assert.equal(chatSaveCalls, 0);
    hostFile.chat = structuredClone(hostChat.slice(0, 2));
    Object.assign(hostFile.header.chat_metadata, { main_chat: 'source-chat', integrity: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' });
    hostChat[1].extra = { bookmark_link: 'host-chat' };
    observe();
    const until = performance.now() + 4000;
    while (!checkpointNotice && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(checkpointNotice, '检查点记忆已复制完成。');
    assert.equal(host.chatId, 'source-chat');
    assert.equal(host.chatMetadata.qianqianjie.chatId, branchSource.chatId);
    assert.equal(hostChat[0].extra.qianqianjie_floor.chatId, branchSource.chatId);
    const child = hostFile.header.chat_metadata.qianqianjie.chatId;
    assert.notEqual(child, branchSource.chatId);
    assert.equal(hostFile.chat[0].extra.qianqianjie_floor.chatId, child);
    assert.equal(hostFile.chat[0].extra.otherPlugin.kept, 1);
    assert.deepEqual(JSON.parse(local.get('qqj.local.single-chat.android.v1.branches')).ids, [child]);
    assert.deepEqual(ttRootChecks, [child]);
  }
  if (probeTtTrashStudio) {
    try {
      gcMayStart.resolve();
      // Wait for the native mock to enter the page, not a machine-dependent number of event loop turns.
      let timer;
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, 5000, false); });
        assert.equal(await Promise.race([gcPageStarted.promise, timeout]), true, 'the real native storage route is inside an active GC page');
      } finally { clearTimeout(timer); }
      const messageId = hostChat.findIndex(message => message.is_user === false && message.is_system !== true);
      assert.equal(context.qqj_v3_public_bridge_v1.getStudioRewriteBlocker({ chat: hostChat, messageId, message: hostChat[messageId] }), '');
    } finally { gcMayFinish.resolve(); }
  }
  if (recallExcludedEdit) hostChat[0].is_hidden = false;
  for (const type of invokeTypes) await context.qqj_v3_recall_interceptor([], 8192, () => { abortCalls += 1; }, type);
  let overlapResult = null;
  if (recallOverlap) {
    const emit = async (name, ...args) => { for (const handler of eventHandlers.get(name) ?? []) await handler(...args); };
    const waitSelection = async count => {
      if (selectionGates.length < count) await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('真实选材请求未进入冻结的响应体等待')), 3000);
        selectionWaiters.set(count, () => { clearTimeout(timer); resolve(); });
      });
      assert.equal(selectionGates.length, count);
    };
    const stopped = [], dispatched = [], returned = [];
    const runHost = (type, owner, end) => {
      let aborted = false;
      return context[manifest.generate_interceptor](hostChat.filter(message => message.is_user), 8192, immediate => {
        assert.equal(immediate, true);
        stopped.push({ owner, pending: !selectionGates[0].released }); aborted = true;
      }, type).then(async result => {
        returned.push(owner);
        if (!aborted) { dispatched.push(owner); await context.fetch('/fixture/main-generation', { method: 'POST' }); }
        if (end) await emit('ended', hostChat.length);
        return result;
      });
    };
    try {
      if (!recallOverlap.entryOnly) { await emit('started', 'normal', {}, false); await emit('after-commands', 'normal', {}, false); }
      const oldTurn = runHost('normal', 'old', !recallOverlap.entryOnly);
      await waitSelection(1);
      if (!recallOverlap.entryOnly) {
        await emit('started', recallOverlap.type, {}, true);
        await emit('after-commands', recallOverlap.type, {}, true);
        await emit('started', recallOverlap.type, {}, false);
        await emit('after-commands', recallOverlap.type, {}, false);
        assert.equal(selectionGates[0].signal.aborted, false, 'START/AFTER_COMMANDS本身不新增取消');
        assert.deepEqual(stopped, []);
      }
      const newTurn = runHost(recallOverlap.type, 'new', false);
      await oldTurn;
      if (recallOverlap.type !== 'quiet') {
        await waitSelection(2);
        selectionGates[1].released = true; selectionGates[1].release();
      }
      await newTurn;
      const receipt = nativeJson(hostChat[1]?.extra?.qqj_v3_recall_receipt ?? null);
      const slot = promptCalls.filter(call => call[0] === 'qqj_v3_recalled_context').at(-1)?.[1] ?? '';
      selectionGates[0].released = true; selectionGates[0].release();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(nativeJson(hostChat[1]?.extra?.qqj_v3_recall_receipt ?? null), receipt, '旧请求迟到不覆盖新回执');
      assert.equal(promptCalls.filter(call => call[0] === 'qqj_v3_recalled_context').at(-1)?.[1] ?? '', slot, '旧END和迟到结果不清新槽');
      overlapResult = { stopped, dispatched, returned, notices: overlapNotices, receipt, slot, requestCount: selectionGates.length };
      if (!recallOverlap.entryOnly) await emit('ended', hostChat.length);
    } finally { for (const gate of selectionGates) gate.release(); }
  }
  let locationReferenceResult = null;
  if (invokeLocationReference && emptyCoreUser !== 'missing') {
    // 数值场景的旧AI正文在本次宿主窗口外，由正式摘要召回承接。
    const generationWindow = numericCse ? hostChat.filter(message => message.is_user) : hostChat;
    const cleanedCore = generationWindow.map(message => ({ ...message, mes: message.mes.replace(/<location>[\s\S]*?<\/location>/giu, '').trim() }));
    let aborted = false;
    // 宿主等待拦截器，以abort(true)标记阻止后续正文派发。
    locationReferenceResult = await context[manifest.generate_interceptor](cleanedCore, 8192, value => { abortCalls += 1; if (value === true) aborted = true; }, 'normal');
    if (recallInterrupt && !aborted) await context.fetch('/fixture/main-generation', { method: 'POST' });
    await new Promise(resolvePromise => setImmediate(resolvePromise));
  }
  let emptyCoreUserResult = null;
  if (emptyCoreUser) {
    hostChat[1] = structuredClone(hostChat[1]);
    if (emptyCoreUser === 'corrupt') hostChat[1].extra.qqj_v3_recall_receipt.injectionText += 'broken signature';
    hostChat.push({ is_user: false, is_system: false, mes: '上一段合成AI已经结束。' });
    const core = hostChat.map((message, index) => ({ ...message,
      mes: message.is_user && hostChat.length - index - 1 >= 1 ? '' : message.mes }));
    assert.ok(hostChat[1].mes); assert.equal(core[1].mes, '', 'minDepth=1只清非尾USER');
    let aborted = false;
    emptyCoreUserResult = await context[manifest.generate_interceptor](core, 8192, value => { abortCalls++; if (value === true) aborted = true; }, 'normal');
    if (!aborted) await context.fetch('/fixture/main-generation', { method: 'POST' });
    await new Promise(resolvePromise => setImmediate(resolvePromise));
  }
  let legacyReceiptPrequelBudgetResult = null;
  if (legacyReceiptPrequelBudget && !legacyReceiptPrequelBudget.richCurrent) {
    const intercept = await context.qqj_v3_recall_interceptor(hostChat, legacyReceiptPrequelBudget.contextSize, () => { abortCalls += 1; }, 'regenerate');
    await new Promise(resolvePromise => setImmediate(resolvePromise));
    const lastSlot = name => promptCalls.filter(call => call[0] === name).at(-1)?.[1] ?? '';
    legacyReceiptPrequelBudgetResult = {
      intercept,
      recallSlot: lastSlot('qqj_v3_recalled_context'),
      prequelSlot: lastSlot('qqj_v3_prequel_context'),
      promptSnapshot: context.qqj_v3_public_bridge_v1?.getPromptSnapshot?.() ?? null,
      receipt: hostChat[1]?.extra?.qqj_v3_recall_receipt ?? null,
      initialReceiptFingerprint: initialLegacyReceiptFingerprint,
      initialReceipt: initialBudgetReceipt,
    };
  }
  if (privateDiagnostics) {
    try {
      for (let attempt = 0; attempt < 100 && privateRecords.size === 0; attempt++) await new Promise(resolvePromise => setTimeout(resolvePromise, 20));
      assert.ok(privateRecords.size > 0, '实际包必须自动留存未保存的本轮状态');
    } finally { for (const cleanup of unloads) cleanup(); }
  }
  let effectivePeople = null;
  if (manualAliases || temporaryPeople) {
    for (let attempt = 0; attempt < 100; attempt++) {
      effectivePeople = context.qqj_v3_public_bridge_v1.getPeopleSnapshot();
      if (effectivePeople.people?.items?.some(person => person.entityDisplayName === (temporaryPeople ? '戴斗笠的人' : '合成人物'))) break;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 10));
    }
  }
  const publicBridgeReadStatus = enabled ? null : (await context.qqj_v3_public_bridge_v1?.readMemory?.())?.status;
  const publicBridgeSnapshotType = typeof context.qqj_v3_public_bridge_v1?.getSnapshot;
  const publicBridgeSnapshotStatus = enabled ? null : context.qqj_v3_public_bridge_v1?.getSnapshot?.()?.status;
  const publicBridgePromptSnapshotType = typeof context.qqj_v3_public_bridge_v1?.getPromptSnapshot;
  const publicBridgePromptSnapshotStatus = enabled ? null : context.qqj_v3_public_bridge_v1?.getPromptSnapshot?.()?.status;
  const studioBlocker = context.qqj_v3_public_bridge_v1?.getStudioRewriteBlocker;
  return { status: entry.status, overlapResult, mainDispatches, streamReads, numericRecallCalls, seedCseCalls: readyRecords?.numericCseCalls ?? 0, ttRootChecks, ttMaxWritesInFlight, fetchRequests, branchSource, hostFile: nativeJson(hostFile), effectivePeople: nativeJson(effectivePeople), wrapperSettings: nativeJson(seededSettings['schedule-planner'].bodyWrappers), get backendCalls() { return backendCalls; }, backendHealthCalls, backendDataCalls, backendDataRequestPaths, chatReadCalls, backendTrashGcPostCalls, backendWriteCalls, saveMetadataCalls, chatSaveCalls, finalQqjMetadata: host.chatMetadata.qianqianjie ? { ...host.chatMetadata.qianqianjie } : null, hostChat, documentRef, receiptDocument, initialHistoricalReceiptSchemaVersion, historicalReceiptCheck, localForageCreateCalls, backendRecords, ttRecords, ttReadKeys, privateRecords, hostShaCalls, hostShaInputs, ai0BodyReadCount: ai0BodyReads - initialAi0BodyReads, eventRegistrations, startupWarnings, mesAppendCalls, message, styleAppendCalls, observerInstances, interceptorType: typeof context.qqj_v3_recall_interceptor, publicBridgeType: typeof context.qqj_v3_public_bridge_v1, studioBlocker, getPublicSnapshot: () => context.qqj_v3_public_bridge_v1?.getSnapshot?.() ?? null, publicBridgeReadStatus, publicBridgeSnapshotType, publicBridgeSnapshotStatus, publicBridgePromptSnapshotType, publicBridgePromptSnapshotStatus, promptCalls, locationReferenceResult, emptyCoreUserResult, legacyReceiptPrequelBudgetResult, abortCalls };
}

for (const host of ['SillyTavern', 'Luker']) {
  for (const [scenario, count] of [['full3', 3], ['checkpoint1', 1], ['copy2NewAi', 2]]) {
    test(`实际生产dist原生复制继承：${host} ${scenario}`, async () => {
      const result = await isolateBundle(host, { enabled: true, nativeBranch: scenario, coreCacheEnabled: false });
      assert.equal(result.status, 'evaluated');
      assert.equal(result.startupWarnings.length, 0, JSON.stringify(result.startupWarnings));
      const targetChatId = result.finalQqjMetadata.chatId;
      assert.notEqual(targetChatId, result.branchSource.chatId);
      const snapshot = JSON.parse(JSON.stringify(result.getPublicSnapshot()));
      assert.equal(snapshot.status, 'ready'); assert.equal(snapshot.memory.status, 'ready');
      assert.equal(snapshot.memory.syncStatus, 'idle');
      assert.equal(snapshot.identity.qqjChatId, targetChatId);
      assert.deepEqual(snapshot.memory.floors.map(floor => floor.summary), Array.from({ length: count }, (_, index) => `源旧摘要${index + 1}`));
      const prefix = `/api/plugins/st-bainiaodata/v1/records/qianqianjie/chat-${targetChatId}/`;
      const targetRecords = [...result.backendRecords].filter(([key]) => key.startsWith(prefix)).map(([, record]) => nativeJson(record.data));
      const rootRecord = targetRecords.find(record => record.recordType === 'root');
      const checkpoint = targetRecords.find(record => record.recordType === 'checkpoint' && record.id === rootRecord.headCheckpointId);
      const floors = checkpoint.floorRange.floorIds.map(id => targetRecords.find(record => record.recordType === 'floor' && record.id === id));
      const memories = checkpoint.producedRefs.floorMemories.map(id => targetRecords.find(record => record.recordType === 'floorMemory' && record.id === id));
      assert.deepEqual(floors.map(floor => floor.id), result.branchSource.floors.slice(0, count).map(floor => floor.id));
      assert.deepEqual(memories.map(memory => memory.summary.aiText), snapshot.memory.floors.map(floor => floor.summary));
      for (const [index, floor] of floors.entries()) {
        assert.equal(result.hostFile.chat[index * 2].extra.qianqianjie_floor.chatId, targetChatId);
        assert.equal(result.hostFile.chat[index * 2].extra.qianqianjie_floor.floorId, floor.id);
        assert.deepEqual(result.hostFile.chat[index * 2].extra.otherPlugin, { kept: index + 1 });
      }
      if (count > 1) {
        assert.equal(result.hostFile.chat[2].mes, '主君说话。主君回应。主君离开。');
        assert.equal(floors[1].content.canonicalContent, '主说话。主回应。主离开。');
      }
      if (scenario === 'copy2NewAi') {
        assert.equal(result.hostFile.chat[4].mes, result.branchSource.floors[2].content.canonicalContent);
        assert.equal(result.hostFile.chat[4].extra.qianqianjie_floor, undefined);
        assert.equal(floors.some(floor => floor.id === result.branchSource.floors[2].id), false);
      }
      const sourceAfter = [...result.backendRecords].filter(([key]) => key.startsWith(`/api/plugins/st-bainiaodata/v1/records/qianqianjie/chat-${result.branchSource.chatId}/`))
        .map(([key, record]) => [key.split('/qianqianjie/')[1], record]);
      assert.equal(JSON.stringify(sourceAfter), result.branchSource.recordsBefore, '源图未被复制任务改写');
      const modelRequests = result.fetchRequests.filter(request => /generate|completion|openai|embedding/iu.test(request.url));
      assert.deepEqual(modelRequests, []);
      console.log(JSON.stringify({ phase3Scenario: scenario, host, targetChatId,
        publicMemoryStatus: snapshot.memory.status, publicMemorySyncStatus: snapshot.memory.syncStatus, publicSummary: snapshot.memory.floors,
        persistedFloorIds: floors.map(floor => floor.id), persistedSummaries: memories.map(memory => memory.summary.aiText),
        copiedFloorMarkers: result.hostFile.chat.filter(message => message.extra?.qianqianjie_floor).map(message => message.extra.qianqianjie_floor),
        chatGets: result.chatReadCalls, chatSaves: result.chatSaveCalls, modelCalls: modelRequests.length, embeddingCalls: 0 }));
    });
  }
}

test('生产bundle首次合并旧包裹规则，已有共享空值不从旧配置回灌', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const seed = { qianqianjie: { sourceKeepTags: '', sourceExtraTags: 'think,开始...结束' }, 'schedule-planner': { extraTags: '[DRAFT]...[/DRAFT],think' } };
    const merged = await isolateBundle(host, { wrapperSeed: seed });
    assert.deepEqual(merged.wrapperSettings, { keepTags: '', extraTags: 'think,开始...结束,[draft]...[/draft]' });
    assert.equal(merged.backendWriteCalls, 0); assert.equal(merged.chatSaveCalls, 0);
    seed['schedule-planner'].bodyWrappers = { keepTags: '', extraTags: '' };
    const cleared = await isolateBundle(host, { wrapperSeed: seed });
    assert.deepEqual(cleared.wrapperSettings, { keepTags: '', extraTags: '' });
    assert.equal(cleared.backendWriteCalls, 0); assert.equal(cleared.chatSaveCalls, 0);
  }
});

test('实际生产启动入口捕获首次 host event bind 异常并继续完成模块求值', async () => {
  const result = await isolateBundle('SillyTavern', { startupBindFailure: true });
  assert.equal(result.status, 'evaluated');
  assert.equal(result.startupWarnings.length, 1, 'startup catch 应记录一次原始入口失败');
  assert.equal(result.startupWarnings[0][0], '[qianqianjie] 身份或后端数据准备失败');
  const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));
  const testedBundle = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, manifest.js.split('?')[0]));
  assert.ok((result.startupWarnings[0][1]?.stack ?? '').includes(pathToFileURL(testedBundle).href), '原始异常栈应指向本次实际加载的bundle');
});

test('实际生产包无需打开面板或保存聊天，私有通道自动记录本轮结果', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, privateDiagnostics: true, invokeTypes: ['normal'] });
  const records = [...result.privateRecords.values()];
  assert.equal(records.length, 1);
  const latest = records[0].data.events.at(-1).data;
  assert.equal(latest.status, 'skipped');
  assert.equal(latest.last.receiptPersistence, 'none');
  assert.deepEqual(latest.last.skipReasons, ['emptyUserInput']);
  assert.doesNotMatch(JSON.stringify(records), /host-chat|char\.png|injectionText|apiKey/u);
});

test('可选量化：真实CSE一次保存后最终bundle冷读重放并注入，坏数字和旧档保文字不补CSE', async () => {
  const counts = [];
  for (const numericCse of ['valid', 'expression', 'bad', 'legacy']) {
    const result = await isolateBundle('SillyTavern', { enabled: true, numericCse, coreCacheEnabled: false, fileOwnedIdentity: true, locationReferenceChat: true, invokeLocationReference: true });
    assert.equal(result.seedCseCalls, 1);
    assert.equal(result.numericRecallCalls, 1, JSON.stringify(result.fetchRequests));
    assert.equal(result.fetchRequests.filter(request => /generate|completion|embedding/iu.test(request.url)).length, 1, '仅既有召回选材的本地假响应');
    const prompt = result.promptCalls.filter(call => call[0] === 'qqj_v3_recalled_context').at(-1)?.[1] ?? '';
    assert.match(prompt, /高兴于平安，仍不满冒险/u, JSON.stringify(result.locationReferenceResult));
    assert.match(prompt, /愿求助仍自己决定/u);
    const receipt = result.hostChat[1].extra.qqj_v3_recall_receipt; assert.ok(receipt);
    if (['valid', 'expression'].includes(numericCse)) {
      if (numericCse === 'valid') assert.match(prompt, /情绪强度：满足65、不满45/u);
      else assert.doesNotMatch(prompt, /情绪强度/u);
      const expectedExpression = numericCse === 'valid' ? 20 : 0;
      assert.ok(prompt.includes(`外露程度：${expectedExpression}`)); assert.match(prompt, /倾向强度：70/u);
      const selected = receipt.selectedStates.find(item => item.quantification?.expression === expectedExpression);
      assert.ok(selected); assert.equal(selected.visibility, 'expressed');
      const publicSubject = result.getPublicSnapshot().cse.currentSubjects.find(subject => subject.situational.some(item => item.quantification?.expression === expectedExpression));
      assert.ok(publicSubject);
      const publicItem = publicSubject.situational.find(item => item.quantification?.expression === expectedExpression);
      assert.ok(publicItem); assert.equal(publicItem.visibility, 'expressed');
      assert.equal(selected.subjectEntityId, publicSubject.subjectEntityId);
      assert.equal(selected.towardEntityId ?? null, publicItem.towardEntityId ?? null);
      assert.ok(receipt.selectedStates.some(item => item.quantification?.strength === 70));
      assert.match(prompt, /0—100独立强度.*不是整个人格或合计比例/u);
      assert.ok(result.getPublicSnapshot().cse.currentSubjects.some(subject => subject.adaptive.some(item => item.quantification?.strength === 70)));
      const deltas = [...result.backendRecords.values()].filter(value => value.data?.recordType === 'stateDelta');
      assert.equal(deltas.length, 1);
      assert.equal(deltas[0].data.subjectSnapshots.flatMap(subject => subject.situational).find(item => item.text === '高兴于平安，仍不满冒险').quantification.expression, expectedExpression);
      assert.equal(deltas[0].data.subjectSnapshots.find(subject => subject.adaptive.length).adaptive[0].quantification.strength, 70);
    } else {
      assert.doesNotMatch(prompt, /情绪强度|倾向强度|外露程度：/u);
      assert.equal(receipt.selectedStates.some(item => item.quantification), false);
    }
    assert.ok(receipt.selectedFloors.length > 0, `${numericCse} 宿主窗口外摘要应入选`);
    let card;
    for (let attempt = 0; attempt < 100; attempt++) {
      const message = result.receiptDocument.chat.querySelectorAll('.mes')[1];
      card = message?.querySelector('.mes_text')?.querySelector('[data-qqj-inline-host="true"]')?.__qqjInlineCard;
      if (card?.projection?.historyItems?.length) break;
      await new Promise(resolvePromise => setImmediate(resolvePromise));
    }
    assert.ok(card); assert.equal(card.projection.protocolRecognized, true, numericCse);
    assert.ok(card.recallUi.eventEntries.length > 0, `${numericCse} 旧事栏应提供已选摘要`);
    for (const entry of card.recallUi.eventEntries) entry.trigger.click();
    const visibleHistory = card.recallUi.events.querySelectorAll('.event-copy').map(node => node.textContent).join('\n');
    assert.ok(visibleHistory.includes('角色平安归来后继续交谈。'), `${numericCse} 实际旧事栏可见已选摘要`);
    counts.push(result.backendDataCalls);
  }
  assert.equal(new Set(counts).size, 1, '同图数字有无不增加首次读取请求');
});

test('最终bundle原一次selector请求携带R关键属性、来源证据与自动摘要削句协议', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, numericCse: 'valid', verifyRecallAttributePrompt: true,
    coreCacheEnabled: false, fileOwnedIdentity: true, locationReferenceChat: true, invokeLocationReference: true });
  assert.equal(result.numericRecallCalls, 1);
  assert.equal(result.locationReferenceResult.recallStatus, 'ready');
  assert.equal(result.abortCalls, 0);
});

test('最终bundle深度正则清空旧USER后复用有效回执，无合法票时停止正文', async t => {
  for (const emptyCoreUser of ['saved', 'missing', 'corrupt']) await t.test(emptyCoreUser, async () => {
    const result = await isolateBundle('SillyTavern', { enabled: true, numericCse: 'valid', emptyCoreUser,
      coreCacheEnabled: false, fileOwnedIdentity: true, locationReferenceChat: true, invokeLocationReference: true });
    assert.equal(result.numericRecallCalls, emptyCoreUser === 'missing' ? 0 : 1);
    assert.equal(result.fetchRequests.filter(request => request.url === '/api/backends/chat-completions/generate').length, result.numericRecallCalls);
    if (emptyCoreUser === 'saved') {
      assert.equal(result.emptyCoreUserResult.lastRecall.reusedReceipt, true);
      assert.equal(result.emptyCoreUserResult.recallStatus, 'ready');
      assert.equal(result.mainDispatches, 1); assert.equal(result.abortCalls, 0);
      const prompt = result.promptCalls.filter(call => call[0] === 'qqj_v3_recalled_context').at(-1)?.[1] ?? '';
      assert.match(prompt, /高兴于平安，仍不满冒险/u);
      assert.equal(result.hostChat[1].extra.qqj_v3_recall_receipt.injectionText, prompt);
    } else {
      assert.equal(result.emptyCoreUserResult.recallStatus, 'error');
      assert.equal(result.emptyCoreUserResult.lastRecallError.code, 'V3_RECALL_QUERY_EMPTY');
      assert.equal(result.emptyCoreUserResult.lastRecall.attemptDiagnostics.length, 1);
      assert.equal(result.mainDispatches, 0); assert.equal(result.abortCalls, 1);
      for (const slot of ['qqj_v3_recalled_context', 'qqj_v3_prequel_context']) assert.equal(result.promptCalls.filter(call => call[0] === slot).at(-1)?.[1] ?? '', '');
    }
  });
});

test('最终bundle选材期间排除图块编辑继续原召回且只发一次选材请求', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, numericCse: 'valid', recallExcludedEdit: true,
    wrapperSeed: { qianqianjie: {}, 'schedule-planner': { bodyWrappers: { keepTags: 'content', extraTags: 'bbi_image' } } },
    coreCacheEnabled: false, fileOwnedIdentity: true, locationReferenceChat: true, invokeLocationReference: true });
  assert.equal(result.numericRecallCalls, 1);
  assert.equal(result.fetchRequests.filter(request => /generate|completion|embedding/iu.test(request.url)).length, 1);
  assert.equal(result.abortCalls, 0);
  assert.equal(result.locationReferenceResult.recallStatus, 'ready', JSON.stringify(result.locationReferenceResult));
  const prompt = result.promptCalls.filter(call => call[0] === 'qqj_v3_recalled_context').at(-1)?.[1] ?? '';
  assert.match(prompt, /高兴于平安，仍不满冒险/u);
  assert.equal(result.hostChat[1].extra.qqj_v3_recall_receipt.injectionText, prompt);
  assert.ok(result.hostChat[0].mes.includes('<bbi_image>'));
});


for (const type of ['quiet', 'normal', 'continue']) for (const entryOnly of [false, true]) test(`最终bundle重叠选材停止受害正文且保后继 ${type}/${entryOnly ? 'intercept' : 'lifecycle'}`, async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, tauri: true, numericCse: 'valid', coreCacheEnabled: false,
    fileOwnedIdentity: true, locationReferenceChat: true, recallOverlap: { type, entryOnly, notifyThrows: entryOnly } });
  assert.deepEqual(result.overlapResult.stopped, [{ owner: 'old', pending: true }], '仍在等待选材时同步且仅停止旧宿主一次');
  assert.deepEqual(result.overlapResult.dispatched, ['new']);
  assert.equal(result.mainDispatches, 1);
  assert.deepEqual(result.overlapResult.notices, ['本轮召回被另一笔生成打断，请重试']);
  assert.equal(result.overlapResult.requestCount, type !== 'quiet' ? 2 : 1);
  assert.equal(Boolean(result.overlapResult.receipt), type !== 'quiet');
  if (type !== 'quiet') {
    assert.deepEqual(result.overlapResult.returned, ['old', 'new']);
    assert.equal(result.overlapResult.receipt.generationType, type);
  }
  assert.equal(Boolean(result.overlapResult.slot), type !== 'quiet');
});

test('最终TT bundle召回SSE中断通过宿主abort阻止正文派发', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, tauri: true, numericCse: 'valid', recallInterrupt: true,
    coreCacheEnabled: false, fileOwnedIdentity: true, locationReferenceChat: true, invokeLocationReference: true });
  assert.equal(result.numericRecallCalls, 1, '四次重试配置下中断仍只发一次召回');
  assert.equal(result.streamReads, 2, '读完一段合法事件后在下一次read中断');
  assert.deepEqual({ aborts: result.abortCalls, mainDispatches: result.mainDispatches }, { aborts: 1, mainDispatches: 0 });
  assert.equal(result.fetchRequests.some(request => request.url === '/fixture/main-generation'), false);
  assert.equal(result.locationReferenceResult.lastRecall.status, 'error');
  assert.equal(result.locationReferenceResult.lastRecallError.code, 'AbortError');
  assert.equal(result.hostChat[1].extra.qqj_v3_recall_receipt, undefined);
  for (const slot of ['qqj_v3_recalled_context', 'qqj_v3_prequel_context']) {
    assert.equal(result.promptCalls.filter(call => call[0] === slot).at(-1)?.[1] ?? '', '');
  }
});

test('TT 创建检查点后留在原聊天，后台完成独立记忆、楼标记和本机加速继承', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, tauri: true, nativeBranch: 'background', coreCacheEnabled: false, withExistingPanel: true });
  assert.equal(result.chatSaveCalls, 1);
});

for (const nativeBranch of ['full3', 'checkpoint1']) test('TT 分支与检查点自动合并新记录 ' + nativeBranch, async t => {
  const result = await isolateBundle('SillyTavern', { enabled: true, tauri: true, nativeBranch, coreCacheEnabled: false });
  const target = result.finalQqjMetadata.chatId;
  const collection = 'chat-' + target;
  const table = 'r-' + createHash('sha256').update(JSON.stringify(['qianqianjie', collection])).digest('hex');
  const files = [...result.ttRecords].filter(([path]) => path.startsWith('qqj-bainiao-v1/' + table + '/'));
  const pages = files.filter(([path]) => path.includes('/w-'));
  const records = files.flatMap(([, value]) => value.rows?.map(([, raw]) => raw) ?? [value])
    .map(raw => JSON.parse(raw.serialized));
  assert.ok(records.every(slot => slot.collection === collection));
  assert.ok(pages.length > 0 && files.length < records.length);
  assert.ok(records.some(slot => slot.current?.data?.recordType === 'checkpoint'));
  assert.equal(records.filter(slot => slot.current?.data?.recordType === 'floorMemory').length, nativeBranch === 'full3' ? 3 : 1);
  assert.ok(result.ttRootChecks.includes(target));
  t.diagnostic(JSON.stringify({ nativeBranch, records: records.length, files: files.length, pages: pages.length }));
});

test('TT生产默认路由分支批写四路并在全部引用保存后才发布root', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, tauri: true, nativeBranch: 'full3', coreCacheEnabled: false });
  const snapshot = JSON.parse(JSON.stringify(result.getPublicSnapshot())), target = result.finalQqjMetadata.chatId;
  assert.equal(snapshot.status, 'ready'); assert.equal(snapshot.memory.syncStatus, 'idle');
  assert.equal(snapshot.identity.qqjChatId, target); assert.notEqual(target, result.branchSource.chatId);
  assert.deepEqual(snapshot.memory.floors.map(floor => floor.summary), ['源旧摘要1', '源旧摘要2', '源旧摘要3']);
  assert.ok(result.ttMaxWritesInFlight > 1 && result.ttMaxWritesInFlight <= 4);
  assert.ok([...result.ttRecords.keys()].some(key => key.includes('/w-')), 'TT production writes native pages');
  assert.ok(result.ttRootChecks.length > 0 && result.ttRootChecks.every(chatId => chatId === target));
  assert.equal(result.fetchRequests.some(request => request.url.includes('/api/plugins/st-bainiaodata')), false, '默认TT保存走真实装配的native适配器');
  assert.equal(result.fetchRequests.some(request => /generate|completion|openai|embedding/iu.test(request.url)), false);
});

test('TT production bridge allows Studio while an automatic trash page holds the native storage lock', async () => {
  await isolateBundle('SillyTavern', { enabled: true, tauri: true, fileOwnedIdentity: true, coreCacheEnabled: false, probeTtTrashStudio: true });
});

test('TT production bundle reads the file identity graph through native store without BaiNiao HTTP', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, tauri: true, fileOwnedIdentity: true });
  assert.equal(result.status, 'evaluated');
  assert.equal(result.startupWarnings.length, 0);
  const messageId = result.hostChat.findIndex(message => message.is_user === false && message.is_system !== true);
  const message = result.hostChat[messageId];
  assert.ok(message);
  const currentBlocker = result.studioBlocker({ chat: result.hostChat, messageId, message });
  assert.equal(typeof currentBlocker, 'string', 'the production bridge returns its current activity synchronously');
  const otherChatBlocker = result.studioBlocker({ chat: [...result.hostChat], messageId, message });
  assert.ok(otherChatBlocker);
  assert.notEqual(otherChatBlocker, currentBlocker);
  const rootSlot = [...result.ttRecords].find(([, value]) => {
    const slot = value.format === 'qqj-tt-json-v2' ? JSON.parse(value.serialized) : value;
    return slot.collection === `chat-${result.finalQqjMetadata.chatId}` && slot.recordId === 'v3-root';
  });
  assert.ok(rootSlot && result.ttReadKeys.includes(rootSlot[0]), 'TT启动必须实际读取当前文件ID的正式root');
  assert.equal(result.getPublicSnapshot().memory.status, 'ready');
  assert.equal(result.chatReadCalls, 0);
  assert.equal(result.chatSaveCalls, 0);
  assert.equal([...result.ttRecords.values()].some(value => (value.format === 'qqj-tt-json-v2' ? JSON.parse(value.serialized) : value).collection === 'chat-identity-bindings'), false);
  assert.equal(result.backendHealthCalls, 0);
  assert.deepEqual(result.fetchRequests.filter(request => isPublicMapCatalogUrl(request.url)).map(request => request.url).sort(), [...publicMapCatalogUrls].sort());
  // A real origin also enables the existing local diagnostics configuration check.
  assert.ok(result.fetchRequests.every(request => request.method === 'GET' && (request.url.endsWith('/diagnostics.local.json') || isPublicMapCatalogUrl(request.url))),
    'TT正式记忆不得走HTTP，公共静态图库与本地诊断配置可读');
  assert.equal(result.localForageCreateCalls, 1, 'TT生产入口在实际账户和origin作用域下启用同一IndexedDB派生cache');
  assert.equal(result.interceptorType, 'function');
});

test('实际生产 bundle 缺少 crypto.subtle 时经宿主 SHA 读取文件身份并完成地基指纹扫描', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, initializeWithoutSubtle: true });
  const bindings = [...result.backendRecords.values()].filter(record => record.data?.kind === 'qqj-chat-identity-binding');
  assert.equal(result.status, 'evaluated');
  assert.equal(result.hostShaCalls > 0, true, '实际 bundle 内部没有调用宿主 SHA 接口');
  assert.equal(bindings.length, 1, '读取沿用既有辅助记录，不新增认领');
  assert.equal(result.backendWriteCalls, 0);
  assert.equal(result.finalQqjMetadata.chatId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(result.hostShaInputs.some(bytes => new TextDecoder().decode(bytes) === '产物指纹🙂'), true, '实际地基扫描没有计算正文指纹');
});

test('实际生产入口把只有 AI0 正文的新聊天留在待记录状态，不报身份尚未建立错误', async () => {
  for (const hostName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostName, { enabled: true, initializeWithoutSubtle: true, unstableAi0: true, withoutQqjIdentity: true, allowIdentityWrites: true });
    const bindings = [...result.backendRecords.values()].filter(record => record.data?.kind === 'qqj-chat-identity-binding');
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0, `${hostName} 的正常待记录状态不能记为启动故障`);
    assert.equal(bindings.length, 0, `${hostName} 新文件身份无需ready目录认领`);
    assert.ok(result.finalQqjMetadata?.chatId); assert.equal(result.chatSaveCalls, 1);
    assert.deepEqual(result.finalQqjMetadata.file, { characterLocator: 'char.png', hostChatId: 'host-chat' });
    assert.ok(result.ai0BodyReadCount > 0, `${hostName} 生产入口应实际读取未稳定 AI0 正文`);
  }
});

test('实际生产入口为新卡正常准备身份，未稳定 AI0 仍不误报记忆读取失败', async () => {
  for (const hostName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostName, { enabled: true, initializeWithoutSubtle: true, allowIdentityWrites: true, unstableAi0: true, withoutQqjIdentity: true });
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0, `${hostName} 后端完成既有身份准备后不应留下读取错误`);
    assert.equal(result.backendWriteCalls, 0, `${hostName} 正常新卡身份直接保存到文件`);
    assert.ok(result.chatSaveCalls > 0, `${hostName} 正常新卡流程应通过宿主聊天保存入口写入身份`);
    assert.equal([...result.backendRecords.values()].filter(record => record.data?.kind === 'qqj-chat-identity-binding').length, 0);
    assert.ok(result.finalQqjMetadata?.chatId, `${hostName} 已有宿主聊天后应按既有合同准备 QQJ 身份`);
    assert.ok(result.ai0BodyReadCount > 0, `${hostName} 生产扫描会读取正文但不把未稳定 AI0 封存`);
  }
});

for (const hostName of ['SillyTavern', 'Luker']) {
  for (const [caseName, savedText, liveText] of [
    ['空开场', null, null],
    ['普通AI0', '相同开场白', '相同开场白'],
    ['宏开场', '你好，{{user}}。', '你好，测试用户。'],
  ]) test(`实际生产入口首次身份保留固定文件与页面正文：${hostName} ${caseName}`, async () => {
    const saved = savedText === null ? [] : [{ is_user: false, is_system: false, mes: savedText, extra: { otherPlugin: { message: '保留' } } }];
    const live = liveText === null ? [] : [{ is_user: false, is_system: false, mes: liveText, extra: { otherPlugin: { message: '保留' } } }];
    const result = await isolateBundle(hostName, { enabled: true, firstIdentityChat: { saved, live } });
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0);
    assert.equal(result.chatReadCalls, 2); assert.equal(result.chatSaveCalls, 1);
    assert.equal(result.backendWriteCalls, 0); assert.equal(result.saveMetadataCalls, 0);
    assert.deepEqual(result.hostFile.chat, saved, '首次编号保存保留文件原正文和其它插件字段');
    assert.deepEqual(result.hostChat, live, '编号投影保留宿主渲染后的页面消息');
    assert.deepEqual(result.hostFile.header.chat_metadata.otherPlugin, { header: '保留' });
    assert.match(result.finalQqjMetadata?.chatId ?? '', /^[0-9a-f-]{36}$/u);
    assert.deepEqual(result.finalQqjMetadata.file, { characterLocator: 'char.png', hostChatId: 'host-chat' });
    assert.deepEqual(result.hostFile.header.chat_metadata.qianqianjie, result.finalQqjMetadata);
    const snapshot = result.getPublicSnapshot();
    assert.equal(snapshot.identity.qqjChatId, result.finalQqjMetadata.chatId);
    assert.equal(snapshot.memory.floors.length, 0);
    assert.equal(result.fetchRequests.some(request => /generate|completion|openai/iu.test(request.url)), false);
    assert.equal(result.fetchRequests.some(request => request.url.includes('/chat-identity-bindings/')), false);
  });
}

test('实际生产 bundle 原生与 Luker 启动均能捕获含其他插件临时字段的宿主元数据', async () => {
  for (const hostGlobalName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostGlobalName, {
      enabled: true, initializeWithoutSubtle: true, metadataWithUncloneableField: true,
      metadataProxy: hostGlobalName === 'Luker',
    });
    assert.equal(result.status, 'evaluated');
    assert.equal(result.startupWarnings.length, 0, `${hostGlobalName} 的实际启动不能在 metadata snapshot 中 DataCloneError`);
    assert.ok(result.backendCalls > 0, `${hostGlobalName} 的生产启动必须越过 session 捕获进入真实身份协调流程`);
  }
});

test('manifest 唯一登记主入口，生产分包依赖完整、内容哈希匹配且可隔离加载', async () => {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const cacheMatch = /^dist\/qqj-app\.js\?v=(\d{4})(\d{2})(\d{2})\.([1-9]\d*)-([a-f0-9]{16})$/.exec(manifest.js);
  assert.ok(cacheMatch, '生产 bundle 必须使用日期、递增序号与内容哈希组成的 cache key');
  const [, year, month, day] = cacheMatch;
  const cacheDate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  assert.equal(cacheDate.toISOString().slice(0, 10), `${year}-${month}-${day}`, 'cache key 必须包含合法日期');
  assert.equal(manifest.generate_interceptor, 'qqj_v3_recall_interceptor');
  assert.equal(manifest.version, '1.3.10-tt-studio.32');
  const notice = await readFile(resolve(dirname(manifestPath), manifest.update_notice), 'utf8');
  assert.deepEqual([...notice.matchAll(/^## (\S+?)（\d{4}-\d{2}-\d{2}）$/gm)].map(m => m[1]), [manifest.version, '1.3.10-tt-studio.31']);
  assert.equal(typeof manifest.author, 'string', 'TT 2.2.0 installer requires author');
  assert.ok(manifest.author.length > 0);
  const bundlePath = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, manifest.js.split('?')[0]));
  const modules = await readProductionModules(bundlePath);
  assert.equal(modules.size, 2, '主程序与一个稳定素材文件必须完整交付');
  const staticPath = [...modules.keys()].find(path => path !== bundlePath);
  assert.match(basename(staticPath), /^qianchuang-static-[A-Za-z0-9_-]+\.js$/u);
  assert.deepEqual(modules.get(staticPath).imports, [], '独立素材不得反向依赖主程序或宿主');
  const bundleSource = modules.get(bundlePath).source;
  const allSources = [...modules.values()].map(module => module.source).join('\n');
  const bundleDigest = createHash('sha256').update(bundleSource).digest('hex');
  assert.equal(cacheMatch[5], bundleDigest.slice(0, 16), 'manifest cache key 必须随实际 bundle 内容变化，禁止漏 bump 假通过');
  for (const marker of [manifest.version, 'prepareStep', 'qianshiCandidates', 'Graphology 检测到重复图边。', 'DataCloneError']) {
    assert.equal(allSources.includes(marker), true, `生产 bundle 缺少候选版本或安全准备诊断字段：${marker}`);
  }
  for (const [id, sha] of Object.entries({
    'campus-compact': '9df73cb508142b44c7a4b707a705340f56e51eb952f9a2ac568fb29313a1269d',
    'campus-garden': '1822119617df62f4d3bb282ecec7762548d16f7e13f4e0e9e139d44a36744dd9',
    'campus-university': '39f454986fb30ba515e0ad1a617761e95b986ee46fd8b0ae758f80f0b3cbe2e0',
  })) {
    assert.ok(allSources.includes(id) && allSources.includes(sha), `校园内置注册未进入生产bundle：${id}`);
    assert.equal(createHash('sha256').update(await readFile(resolve(root, 'assets/maps-library/' + id + '.svg'))).digest('hex'), sha);
  }
  await assert.rejects(access(resolve(root, 'dist/index.js')));
  await assert.rejects(access(resolve(root, 'src/ui/v3-floor-cards.js')));
  await assert.rejects(access(resolve(root, 'src/v3/chat-fork-migrator.js')));
  assert.deepEqual(modules.get(bundlePath).imports.filter(value => value.startsWith('.')), ['./' + basename(staticPath)]);
  assert.equal(allSources.includes('createV3ChatForkMigrator'), false, '生产 bundle 不得残留跨聊天记忆搬运器');
  assert.equal(allSources.includes('qqj-v3-floor-card'), false, '生产 bundle 不得残留楼内卡片 DOM/CSS');
  for (const marker of ['qianqianjie-demo', 'identity-cards', 'identity-personas', 'chat-meta', 'initial-relation-generation', 'people-foundation']) {
    assert.equal(allSources.includes(marker), false, `bundle 残留 V1 标记：${marker}`);
  }

  const eventHandlers = new Map();
  let aiCalls = 0;
  let backendCalls = 0;
  let metadataWrites = 0;
  let registrations = 0;
  const host = {
    characterId: 0,
    groupId: null,
    chatId: 'host-chat',
    characters: [{ avatar: 'char.png', name: '角色' }],
    userAvatar: 'me.png',
    chatMetadata: {},
    chat: [],
    saveMetadata: async () => { metadataWrites += 1; },
    getRequestHeaders: () => ({}),
    constants: { promptTypes: { IN_CHAT: 1 }, promptRoles: { SYSTEM: 0 } },
    setExtensionPrompt() {},
    eventTypes: { CHAT_CHANGED: 'chat', PERSONA_CHANGED: 'persona', MESSAGE_SENT: 'sent', MESSAGE_RECEIVED: 'received' },
    eventSource: { on: (name, handler) => eventHandlers.set(name, handler) },
    registerExtensionApi: () => { registrations += 1; },
    generateTask: async () => { aiCalls += 1; throw new Error('isolation load must not call AI'); },
  };
  const context = createContext({
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    AbortController,
    DOMException,
    structuredClone,
    setTimeout,
    clearTimeout,
    fetch: async () => { backendCalls += 1; throw new Error('isolation load must not fetch'); },
    SillyTavern: { getContext: () => host },
  });
  const cache = new Map();
  const synthetic = (identifier, exports) => new SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context, identifier });
  async function load(identifier) {
    if (cache.has(identifier)) return cache.get(identifier);
    const path = fileURLToPath(identifier);
    const hostPath = new URL(identifier).pathname.replace(new RegExp('^/[A-Za-z]:'), '');
    let module;
    if (hostPath === '/scripts/personas.js') module = synthetic(identifier, { user_avatar: 'me.png', getUserAvatar: name => '/User Avatars/' + name });
    else if (hostPath === '/scripts/utils.js') module = synthetic(identifier, { download: async () => assert.fail('隔离加载不应下载文件') });
    else if (hostPath === '/scripts/user.js') module = synthetic(identifier, { getCurrentUserHandle: () => 'isolated-test-user' });
    else if (hostPath === '/lib.js') module = synthetic(identifier, { showdown: {}, DOMPurify: {}, localforage: { INDEXEDDB: 'INDEXEDDB', createInstance: () => ({ async ready() {}, async getItem() { return null; }, async setItem() {}, async removeItem() {}, async keys() { return []; } }) } });
    else if (hostPath === '/scripts/power-user.js') module = synthetic(identifier, { power_user: { persona_description: '' } });
    else if (hostPath === '/scripts/extensions.js') module = synthetic(identifier, { extension_settings: { qianqianjie: { pluginEnabled: false }, 'schedule-planner': {} }, extensionTypes: {}, extensionNames: [] });
    else if (hostPath === '/script.js') module = synthetic(identifier, { is_send_press: false, saveSettingsDebounced() {}, getRequestHeaders: () => ({}) });
    else if (hostPath === '/scripts/group-chats.js') module = synthetic(identifier, { is_group_generating: false });
    else if (hostPath === '/scripts/world-info.js') module = synthetic(identifier, { loadWorldInfo: async () => null, selected_world_info: [], world_info: {}, world_info_case_sensitive: false, world_info_match_whole_words: false, world_names: [] });
    else module = new SourceTextModule(await readFile(path, 'utf8'), { context, identifier });
    cache.set(identifier, module);
    return module;
  }
  const entryPath = process.env.QQJ_TEST_BUNDLE ? resolve(process.env.QQJ_TEST_BUNDLE) : bundlePath;
  const entry = await load(pathToFileURL(entryPath).href);
  await entry.link((specifier, referencing) => load(new URL(specifier, referencing.identifier).href));
  assert.deepEqual((entry.moduleRequests || []).map(item => item.specifier).filter(specifier => specifier.startsWith('/') && specifier !== '/scripts/power-user.js'), ['/scripts/personas.js', '/scripts/extensions.js', '/script.js', '/scripts/group-chats.js', '/scripts/world-info.js', '/lib.js', '/scripts/user.js', '/scripts/utils.js']);
  await entry.evaluate();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(entry.status, 'evaluated');
  for (const path of modules.keys()) assert.equal(cache.get(pathToFileURL(path).href)?.status, 'evaluated', '所有实际产物依赖均已求值');
  assert.equal(aiCalls, 0);
  assert.equal(backendCalls, 0);
  assert.equal(metadataWrites, 0);
  assert.equal(registrations, 0);
  assert.equal(typeof eventHandlers.get('chat'), 'function');
  assert.equal(typeof eventHandlers.get('persona'), 'function');
  assert.equal(typeof eventHandlers.get('sent'), 'function');
  assert.equal(typeof eventHandlers.get('received'), 'function');
  eventHandlers.get('chat')();
  eventHandlers.get('persona')();
  eventHandlers.get('sent')();
  eventHandlers.get('received')();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(aiCalls, 0);
  assert.equal(backendCalls, 0);
  assert.equal(metadataWrites, 0);
});

test('生产入口行为接线：V3 memory 区分分析与摘要 API，session/lifecycle 与 recall 保持装配', async () => {
  const unloadCallbacks = [];
  const context = createContext({ console, setTimeout, clearTimeout, addEventListener: (name, callback) => { if (name === 'beforeunload') unloadCallbacks.push(callback); } });
  const toastCalls = [];
  let openMemoryCalls = 0;
  let confirmationCalls = 0;
  context.toastr = { warning: (...args) => { toastCalls.push(args); } };
  const entrySource = await readFile(resolve(root, 'index.js'), 'utf8');
  const utilityTask = async () => ({ jsonData: 'utility' });
  const peopleUtilityTask = async () => ({ jsonData: 'people-utility' });
  const taskRouters = [];
  const analysisTask = async () => ({ jsonData: 'analysis' });
  const recallTask = async () => ({ jsonData: 'recall' });

  let vectorOptions, vectorClientOptions, vectorAutoOptions;
  const vectorRuntime = { getState: () => ({ status: 'idle' }), query: async value => value, abortAll() {}, subscribe: () => () => {} };
  const vectorApi = { embed: async () => [], abortAll() {} };
  let apiToolsOptions;
  let v3MemoryOptions;
  let v3MemoryRuntime;
  let v3RecallOptions;
  let v3RecallRuntime;
  let identityOptions;
  let hostChatListOptions;
  let sessionOptions;
  let lifecycleOptions;
  let peopleWorkspaceOptions;
  let peopleStoreOptions, placeStoreOptions;
  let placeReadError = null, peopleReadError = null;
  const placeStore = { read: async () => { if (placeReadError) throw placeReadError; return { data: null, revision: 0 }; }, put() {}, invalidate() {} };
  let publicMemoryBridgeOptions;
  let publicQianshiBridgeOptions;
  let autoHideOptions;
  let memoryManagementOptions, memoryMigrationOptions, memoryMigrationRuntime;
  let chatMemoryManagement;
  let storageManagementOptions;
  let storageManagement;
  let storageBusy = false, storageBlocksStudio = false;
  let identityPreparing = false, foundationInspecting = false, memoryWriting = false;
  const nativeGcProgressStore = {};
  let memoryTransferOptions, memoryTransferRuntime, transferActive = false;
  let inlineRendererOptions;
  let hostAdapterOptions;
  const inlineEnabled = [];
  const backgroundStarts = [];
  const runtimeEnables = [];
  const recallInvalidations = [];
  let bootstrapOptions;
  let mapCatalogOptions;
  const mapCatalogStarts = [], mapSanitizerCalls = [], genericMapAssets = {}, cityMapAssets = {};
  let compactOptions;
  let pluginActivitySources;
  const compactStub = {};
  let foundationOptions;
  let coreCacheOptions;
  let coreCacheFactoryCalls = 0;
  let historicalRebuildOptions;
  const foundationStoreOptions = [];
  let branchInitializerOptions;
  let v3MemoryBindOptions;
  const sessionState = { status: 'preparing' };
  let sessionIdentityError = null;
  const anchorCalls = [];
  const persistAnchors = async options => { anchorCalls.push(options); return { status: 'persisted' }; };
  const productionEventHandlers = new Map();
  const productionEventSource = {
    once(name, handler) { this.on(name, (...args) => { productionEventHandlers.delete(name); handler(...args); }); },
    on(name, handler) { const handlers = productionEventHandlers.get(name) ?? new Set(); handlers.add(handler); productionEventHandlers.set(name, handlers); },
    removeListener(name, handler) { productionEventHandlers.get(name)?.delete(handler); },
  };
  const productionEventTypes = { MESSAGE_RECEIVED:'calendar-received', APP_READY: 'app-ready', CHAT_CHANGED: 'chat', GENERATION_STARTED: 'generation-started', MESSAGE_SENT: 'sent', GENERATION_STOPPED: 'generation-stopped', GENERATION_ENDED: 'generation-ended', GROUP_WRAPPER_FINISHED: 'group-wrapper-finished' };
  const hostUuid = '123e4567-e89b-42d3-a456-426614174000';
  let hostUuidCalls = 0;
  const uuidv4 = () => { hostUuidCalls += 1; return hostUuid; };
  const productionListHostChats = async () => ['host-chat'];
  const modules = new Map();
  const define = (specifier, exports) => {
    const module = new SyntheticModule(Object.keys(exports), function initialize() {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context, identifier: `mock:${specifier}` });
    modules.set(specifier, module);
    return module;
  };
  define('/scripts/personas.js', { user_avatar: 'me.png', getUserAvatar: name => '/User Avatars/' + name });
  const hostDownload = async () => assert.fail('接线时不应发起文件下载');
  define('/scripts/utils.js', { download: hostDownload });
  define('/scripts/user.js', { getCurrentUserHandle: () => 'isolated-test-user' });
  const hostLocalForage = { INDEXEDDB: 'INDEXEDDB', createInstance: () => ({ async ready() {}, async getItem() { return null; }, async setItem() {}, async removeItem() {}, async keys() { return []; } }) };
  define('/lib.js', { showdown: {}, DOMPurify: { sanitize: (svg, options) => { mapSanitizerCalls.push({ svg, options }); return 'clean-svg'; } }, localforage: hostLocalForage });
  define('./src/qianchuang-map-assets.js', { QIANCHUANG_MAP_ASSETS: genericMapAssets });
  define('./src/ui/qianchuang-city-maps.js', { CITY_MAPS: cityMapAssets });
  define('./src/qianchuang-map-catalog.js', { startQianchuangMapCatalog: options => { mapCatalogOptions = options; mapCatalogStarts.push(options); return new Promise(() => {}); } });
  define('/scripts/power-user.js', { power_user: { persona_description: '' } });
  const peerExtensionSettings = { disabledExtensions: [], 'schedule-planner': {} };
  const peerExtensionNames = ['third-party/ST-SevenDaysCal'];
  define('/scripts/extensions.js', { extension_settings: peerExtensionSettings, extensionTypes: {}, extensionNames: peerExtensionNames });
  let liveGenerationState = false;
  const generationGetter = () => { if (liveGenerationState instanceof Error) throw liveGenerationState; return liveGenerationState; };
  const scriptModule = define('/script.js', { is_send_press: false, isGenerationInFlight: generationGetter, saveSettingsDebounced() {}, getRequestHeaders: () => ({}) });
  const groupModule = define('/scripts/group-chats.js', { is_group_generating: false });
  const nativeWorld = { entries: {} };
  const nativeWorldSettings = { charLore: [] };
  define('/scripts/world-info.js', { loadWorldInfo: async () => nativeWorld, selected_world_info: ['全局书'], world_info: nativeWorldSettings, world_info_case_sensitive: true, world_info_match_whole_words: true, world_names: ['全局书'] });
  define('./manifest.json', { version: '0.1.9-test', update_notice: 'docs/updates-0.8.0.md' });
  define('./src/plugin-updates.js', { createPluginUpdates });
  const backendSnapshot = { sinceClientCreatedRequestCounts: { get: 3, put: 1, delete: 0 }, latestRead: null, latestWrite: null, lastFailure: null };
  const backendClient = { getDiagnosticSnapshot: () => backendSnapshot };
  define('./src/tt-timing.js', { createTtTiming: () => assert.fail('非 TT 不应启用计时') });
  define('./src/backend-client.js', { createBackendClient: () => backendClient });
  define('./src/v3/place-workspace.js', { createPlaceWorkspaceStore: options => { placeStoreOptions = options; return placeStore; } });
  define('./src/plugin-activity.js', { createPluginActivity: sources => { pluginActivitySources = sources; return ({ getState: () => ({ busy: false }), subscribe: () => () => {} }); } });
  define('./src/plugin-updates.js', { createPluginUpdates: () => ({}) });
  define('./src/avatar-generation.js', { createAvatarGenerator: () => ({}) });
  define('./src/avatar-image-store.js', { createAvatarImageStore: () => ({}) });
  let nativeTauri = false;
  define('./src/tauri-backend.js', { isTauriTavern: () => nativeTauri });
  define('./src/private-recall-diagnostics.js', { createPrivateRecallDiagnostics: () => ({ start: async () => false, dispose() {} }) });
  define('./src/bootstrap.js', { bootstrap: options => { bootstrapOptions = options; return { refresh() {}, setEnabled() {}, openMemory() { openMemoryCalls += 1; } }; } });
  let enableCalendarUpdates = false;
  const productionSettings = { generalPrompt: '旧通用附加残留', processingPrompt: '  破限接线\n', summaryPrompt: '摘要指导', csePrompt: 'CSE 指导', profilePrompt: '人物资料指导', storyClockReferenceTags: 'Ti,时标', storyCalendars: {} };
  define('./src/settings.js', { createSettingsStore: () => ({ migrateLegacyApiSettings() {}, isEnabled: () => enableCalendarUpdates, processingPrompt: () => productionSettings.processingPrompt, wrappers: () => ({ keepTags: 'content', extraTags: '' }), get: () => productionSettings, update: patch => Object.assign(productionSettings, patch) }) });
  define('./src/v3/calendar-rules.js', { normalizeStoryCalendar, readAxisCalendar });
  define('./src/v3/calendar-history.js', { captureCalendarYears,liveAxisCalendar,sameAxis,switchCalendar });
  define('./src/api-routing.js', {
    createApiResolver: () => ({}),
    createApiTools: options => { apiToolsOptions = options; return { abortAll() {} }; },
    createTaskRouter: options => { const router = { generateAnalysisTask: analysisTask, generateUtilityTask: taskRouters.length ? peopleUtilityTask : utilityTask, generateRecallTask: recallTask, abortAll() {} }; taskRouters.push({ options, router }); return router; },
  });
  define('./src/compact-api-client.js', { createCompactApiClient: options => { compactOptions = options; return compactStub; } });
  define('./src/chat-session.js', { createChatSession: options => {
    sessionOptions = options;
    return { prepare: () => options.identityCoordinator.prepare(), getActivityState: () => ({ busy: identityPreparing }), identity: () => { if (sessionIdentityError) throw sessionIdentityError; return { chatId: 'test' }; }, invalidate() {}, getState: () => sessionState };
  } });
  define('./src/chat-identity.js', { createChatIdentityCoordinator: options => { identityOptions = options; return { prepare: () => options.freshUuid() }; } });
  define('./src/host-context.js', { cloneHostJsonMetadata, readHostState, createHostChatList: options => { hostChatListOptions = options; return productionListHostChats; } });
  define('./src/chat-memory-management.js', { createChatMemoryManagement: options => { memoryManagementOptions = options; chatMemoryManagement = { getState: () => ({ status: 'idle' }), deleteCurrent() {} }; return chatMemoryManagement; } });
  define('./src/chat-memory-migration.js', { createChatMemoryMigration: options => { memoryMigrationOptions = options; memoryMigrationRuntime = { getState: () => ({ status: 'idle' }) }; return memoryMigrationRuntime; } });
  define('./src/memory-transfer.js', { createMemoryTransfer: options => { memoryTransferOptions = options; memoryTransferRuntime = { getState: () => ({ active: transferActive }), getActivityState: () => ({ busy: transferActive }) }; return memoryTransferRuntime; } });
  define('./src/storage-management.js', { createTauriTrashGcProgressStore: () => nativeGcProgressStore, createStorageManagement: options => { storageManagementOptions = options; storageManagement = { getState: () => ({ status: 'idle' }), getActivityState: () => ({ busy: storageBusy }), hasStudioBlockingActivity: () => storageBlocksStudio, scan() {}, cleanup() {}, setAutoEnabled() {}, subscribe() {}, dispose() {} }; return storageManagement; } });
  define('./src/plugin-lifecycle.js', {
    createPluginLifecycle: options => {
      lifecycleOptions = options;
      return {
        bind() {},
        async start() { if (failStartupLifecycleStart) { failStartupLifecycleStart = false; throw startupBindingError; } },
        async setEnabled(value) {
          runtimeEnables.push(`lifecycle:${value}`);
          if (value === true) {
            await options.session.prepare();
            void Promise.resolve(options.onPrepared?.({ result: { status: 'ready', identity: { chatId: 'test' } }, isCurrent: () => true, explicitEnable: true }))
              .catch(error => options.onDiagnostic?.(error, 'pluginEnable'));
          }
        },
      };
    },
  });
  define('./src/vector-api.js', { createVectorApiClient: options => { vectorClientOptions = options; return vectorApi; }, resolveVectorConfig: () => null });
  define('./src/v3/vector-index.js', { createVectorIndex: options => { vectorOptions = options; return vectorRuntime; } });
  let vectorWakeCount = 0;
  define('./src/v3/vector-auto-update.js', { createVectorAutoUpdater: options => { vectorAutoOptions = options; return { dispose() {}, refresh() { vectorWakeCount += 1; } }; } });
  define('./src/v3/recall-source.js', { readRecallSource: async options => options });
  define('./src/v3/vector-source-reader.js', { readVectorSource: async options => options });
  let scannedWorldInfoSources = null;
  define('./src/source-permission.js', { createSourcePermissionController: () => ({
    filterWorldInfoSources(sources) { return sources.filter(source => source.sourceName !== 'blocked-book'); },
    filterCandidates({candidates}) { return filterSourcesByPermission({candidates,settings:{sourceWorldInfoExcludedBooks:['blocked-book']}}); },
  }) });
  let worldInfoEntries=[{key:'allowed-book::7',source:'allowed-book',uid:'7',label:'灯塔',entryLabel:'灯塔',comment:'灯塔',primaryKeys:['灯塔'],secondaryKeys:[],content:'世界书原文',constant:true}];
  define('./src/world-info-scanner.js', { createWorldInfoSourceCandidates, scanWorldInfo: async (_context, options) => {
    scannedWorldInfoSources = options.filterBookNames(['blocked-book', 'allowed-book']);
    return {entries:worldInfoEntries};
  } });
  const productionHostContext = { eventSource: productionEventSource, eventTypes: productionEventTypes, uuidv4, getRequestHeaders: () => ({ 'X-CSRF-Token': 'token' }), groupId: null, characterId: 0, characters: [{ avatar: 'char.png', name: '角色' }] };
  define('./src/place-worldbook-material.js',{captureQianchuangCharacterSources});
  define('./src/v3/host-adapter.js', {
    captureTargetChatCoordinates: (_snapshot, identity) => ({ hostChatId: identity.hostChatId, characterLocator: identity.characterLocator, characterName: '角色', avatarUrl: 'char.png', requestHeaders: {} }),
    createHostAdapter: options => { hostAdapterOptions = options; return { getContext: () => productionHostContext, getWorldInfoBindings: () => ({}), snapshot: () => ({}) }; },
  });
  define('./src/v3/foundation-store.js', { createFoundationStore: options => { foundationStoreOptions.push(options); return {}; } });
  define('./src/v3/historical-rebuild-task.js', { runHistoricalRebuildTask: async options => { historicalRebuildOptions = options; return { status: 'complete' }; } });
  define('./src/v3/historical-rebuild-sources.js', { captureHistoricalRebuildSources: async () => ({}) });
  let coreStats = { available: false };
  const coreRecordCache = { getStats: () => coreStats };
  define('./src/v3/indexeddb-core-cache.js', { createIndexedDbCoreRecordCache: options => { coreCacheFactoryCalls += 1; coreCacheOptions = options; return coreRecordCache; } });
  const productionReachable = { baseline: { userPersona: { entityId: 'user-id', name: '用户' } }, entities: [
    { id: 'awake-id', entityType: 'person', displayName: '在场人物' }, { id: 'sleep-id', entityType: 'person', displayName: '休眠人物' },
  ] };
  define('./src/v3/foundation-runtime.js', { createFoundationRuntime: options => { foundationOptions = options; return { getReachable: () => productionReachable, hasStudioBlockingActivity: () => foundationInspecting }; } });
  define('./src/v3/place-foundation.js', { filterPlaceFoundationSources, placeWorkspaceDependency });
  define('./src/v3/entity-identity.js', {
    normalizeIdentityProjection,
    resolveIdentityEntityId: (entityId, projection = {}) => projection.identityRedirectsByEntityId?.[entityId] ?? entityId,
    isIdentityDeleted: (entityId, projection = {}) => (projection.deletedEntityIds ?? []).includes(entityId),
  });
  const branchInitializer = async () => ({ status: 'inherited' });
  define('./src/tt-checkpoint.js', { createCheckpointWorker: () => assert.fail('非 TT 不绑定检查点监听') });
  define('./src/solo-target.js', { connectSoloPreference: () => undefined, inheritChat: () => false, isSoloChat: () => false, selectedChat: () => null });
  define('./src/v3/chat-branch-inheritance.js', { projectSavedBranchMetadata: () => {}, createChatBranchInitializer: options => { branchInitializerOptions = options; return branchInitializer; }, copyLatestPeople: async () => null });
  let timeOptions, timeBindOptions, currentStoryContextReads = 0;
  let failStartupLifecycleStart = true;
  const startupBindingError = new TypeError('PRIVATE source startup binding detail');
  const qianshiRecallInputs = [];
  const timeBatches = [];
  let peopleWorkspaceListener = null;
  let calendarInvalidations = 0, calendarRefreshes = 0;
  const timeRuntime = { runBatch: receipt => { timeBatches.push(receipt); }, getState: () => ({}), getActivityState: () => ({ active: false }), invalidate() { calendarInvalidations += 1; }, async refreshStatus() { calendarRefreshes += 1; }, completeStoredUpdate() { timeOptions.onInvalidate?.(); }, recallProjection: async () => null, currentStoryContext: async () => { currentStoryContextReads += 1; return { currentTime: { raw: '5月3日' } }; }, stop: async () => {}, bind(options) { timeBindOptions = options; } };
  define('./src/v3/time-runtime.js', { createTimeStore: () => ({}), createTimeRuntime: options => { timeOptions = options; return timeRuntime; } });
  const memoryStartOptions = [];
  let failMemoryStart = false;
  define('./src/v3/memory-runtime.js', { createV3MemoryRuntime: options => { v3MemoryOptions = options; v3MemoryRuntime = { bind(bindOptions) { v3MemoryBindOptions = bindOptions; }, async start(startOptions) { memoryStartOptions.push(startOptions); backgroundStarts.push('memory'); if (failMemoryStart) throw new TypeError('PRIVATE late memory failure'); }, async setEnabled(value) { runtimeEnables.push(`memory:${value}`); }, async confirmConsecutiveAssistants() { confirmationCalls += 1; }, getState: () => ({}), hasForegroundStorageActivity: () => memoryWriting, getActivityState: () => ({ memoryWorkBusy: false, activeExtraction: false, activeCse: false, qianshiHistoryActive: false }), getQianshiRecall: input => { qianshiRecallInputs.push(input); return { text: '' }; }, shouldBlockMainGeneration: () => false, allowsRealtimeTailFromEmpty: () => false }; return v3MemoryRuntime; } });
  define('./src/v3/preparation-diagnostic.js', { preparationFailureDiagnostic: error => ({ prepareStep: null, name: error?.name ?? null, code: error?.code ?? null, detail: null, location: null }) });
  define('./src/v3/message-floor-anchor.js', { persistMessageFloorAnchors: persistAnchors, persistTargetChatIdentity: async () => ({ status: 'persisted' }), readTargetChatFile: async () => ({ header: { chat_metadata: {} }, chat: [] }) });
  define('./src/v3/recall-runtime.js', { createV3RecallRuntime: options => { v3RecallOptions = options; v3RecallRuntime = { bind() {}, async setEnabled(value) { runtimeEnables.push(`recall:${value}`); }, async intercept() {}, invalidate(reason) { recallInvalidations.push(reason); }, getState: () => ({}), getPromptSnapshot: () => null }; return v3RecallRuntime; } });
  define('./src/v3/auto-hide.js', { createAutoHideController: options => { autoHideOptions = options; return { applySettings() {}, stop() {}, dispose() {} }; } });
  define('./src/ui/inline-renderer.js', { createInlineRenderer: options => { inlineRendererOptions = options; return { setEnabled(value) { inlineEnabled.push(value); }, destroy() {} }; } });
  let peopleWorkspaceState = { status: 'ready', chatId: 'test',
    profilesByEntityId: { 'awake-id': { name: '在场人物', birthday: '1月1日', aliases: '人工称呼', manualFields: ['aliases'] }, 'sleep-id': { name: '休眠人物', birthday: '2月2日' }, 'old-id': { name: '旧身份', birthday: '3月3日' }, 'deleted-id': { name: '已删除', birthday: '4月4日' } },
    identityRedirectsByEntityId: { 'old-id': 'awake-id' }, deletedEntityIds: ['deleted-id'], revision: 1, people: [{ entityId: 'awake-id' }] };
  const peopleWorkspaceRuntime = { async refresh(options) { backgroundStarts.push(['people', options]); }, async setEnabled(value) { runtimeEnables.push(`people:${value}`); }, invalidate() {}, getState: () => peopleWorkspaceState, getIdentityProjection: () => normalizeIdentityProjection(peopleWorkspaceState),
    subscribe(listener) { peopleWorkspaceListener = listener; return () => { peopleWorkspaceListener = null; }; } };
  define('./src/v3/people-workspace.js', {
    createPeopleWorkspaceStore: options => { peopleStoreOptions = options; return { read: async () => { if (peopleReadError) throw peopleReadError; return { data: peopleWorkspaceState }; }, put() {} }; },
    createPeopleWorkspaceRuntime: options => { peopleWorkspaceOptions = options; return peopleWorkspaceRuntime; },
    projectAnnualPeople: (reachable, workspace) => {
      const projection = { identityRedirectsByEntityId: workspace.identityRedirectsByEntityId, deletedEntityIds: workspace.deletedEntityIds };
      const valid = new Set(reachable.entities.filter(entity => entity.entityType === 'person' && entity.specialRole !== 'user')
        .map(entity => projection.identityRedirectsByEntityId[entity.id] ?? entity.id)
        .filter(entityId => !projection.deletedEntityIds.includes(entityId)));
      const result = new Map();
      for (const [sourceId, profile] of Object.entries(workspace.profilesByEntityId)) {
        const entityId = projection.identityRedirectsByEntityId[sourceId] ?? sourceId;
        if (!valid.has(entityId) || projection.deletedEntityIds.includes(entityId) || result.has(entityId) && sourceId !== entityId) continue;
        result.set(entityId, { entityId, displayName: profile.name, profile });
      }
      return [...result.values()];
    },
  });
  define('./src/v3/public-memory-bridge.js', { installPublicMemoryBridge: options => { publicMemoryBridgeOptions = options; return { bridge: {}, cleanup() {} }; } });
  define('./src/v3/studio-rewrite-blocker.js', { createTuiqiaoActivity: () => ({ probe: () => false }), readStudioRewriteBlocker: (_target, { otherActivity }) => otherActivity() ? 'busy' : '' });
  define('./src/v3/studio-message.js', { timeStudioKnotsStep: (_chat, _operation, task) => task() });
  define('./src/v3/public-qianshi-bridge.js', { installPublicQianshiBridge: options => { publicQianshiBridgeOptions = options; return { bridge: {}, cleanup() {} }; } });
  define('./src/story-clock.js', { createMyKnotsStoryClockController: () => ({ refresh: () => ({ status: 'closed' }), getState: () => ({ status: 'closed' }), clear() {} }), createStoryClockStatusProjection: ({ controller, labelFor }) => options => ({ ...controller.refresh(options), label: labelFor(controller.getState()) }), extensionStoryClockState: () => ({ active: false, custom: false }) });

  const entry = new SourceTextModule(entrySource, { context, identifier: pathToFileURL(resolve(root, 'index.js')).href });
  await entry.link(specifier => {
    const dependency = modules.get(specifier);
    assert.ok(dependency, `未声明的生产入口依赖：${specifier}`);
    return dependency;
  });
  await entry.evaluate();
  assert.equal(mapCatalogStarts.length, 0, '插件初始关闭时不启动外链目录');
  assert.equal(bootstrapOptions.pluginDiagnosticProvider(), null, 'APP_READY前不可先启动身份准备');
  assert.equal(failStartupLifecycleStart, true);
  assert.equal(productionEventHandlers.get('app-ready')?.size, 1);
  for (const handler of productionEventHandlers.get('app-ready')) assert.equal(handler(), undefined, '宿主就绪派发不等待QQJ工作Promise');
  await new Promise(resolvePromise => setImmediate(resolvePromise));

  const startupDiagnostic = nativeJson(bootstrapOptions.pluginDiagnosticProvider());
  assert.equal(startupDiagnostic.phase, 'startup');
  assert.equal(startupDiagnostic.failure.name, 'TypeError');
  assert.doesNotMatch(JSON.stringify(startupDiagnostic), /PRIVATE source startup binding detail/u, '真实 index startup provider 只给安全诊断字段');

  const vectorSourceOptions = await vectorOptions.sourceProvider({ targetIdentity: { hostChatId: 'host-chat', chatId: 'test', characterLocator: 'char.png', personaLocator: 'me.png' } });
  assert.equal(typeof vectorSourceOptions.getReachable, 'function');
  assert.equal(vectorSourceOptions.getReachable(), productionReachable);
  assert.equal(bootstrapOptions.memoryTransfer, memoryTransferRuntime);
  assert.equal(bootstrapOptions.hostDownload, hostDownload, 'ST/TT宿主保存工具透传给导出界面');
  assert.ok(pluginActivitySources.includes(memoryTransferRuntime), '导入导出使用现有活动状态显示');
  assert.equal(memoryTransferOptions.client, backendClient);
  assert.equal(memoryTransferOptions.pluginVersion, '0.1.9-test');
  assert.equal(memoryTransferOptions.captureCalendar('test'), null);
  const settledReads = [];
  const settleSession = memoryTransferOptions.session;
  const previousPrepare = settleSession.prepare, previousMemoryRefresh = v3MemoryRuntime.refreshStatus;
  const previousPeopleRefresh = peopleWorkspaceRuntime.refresh, previousTimeRefresh = timeRuntime.refreshStatus;
  try {
    settleSession.prepare = async options => { assert.equal(options.entryPoint, 'memoryTransfer'); settledReads.push('session'); return { status: 'ready' }; };
    v3MemoryRuntime.refreshStatus = async () => { settledReads.push('memory'); };
    peopleWorkspaceRuntime.refresh = async options => { assert.equal(options.refreshMemory, false); settledReads.push('people'); };
    timeRuntime.refreshStatus = async options => { assert.equal(options.force, true); settledReads.push('time'); };
    await memoryTransferOptions.onSettled({ streaming: true });
    assert.deepEqual(settledReads, ['session'], '分卷导入导出结束只准备身份，不立刻重读整份记忆与时间图');
    settledReads.length = 0;
    await memoryTransferOptions.onSettled();
    assert.deepEqual(settledReads, ['session', 'memory', 'people', 'time'], '普通旧包保留原有结束刷新流程');
  } finally {
    settleSession.prepare = previousPrepare;
    if (previousMemoryRefresh === undefined) delete v3MemoryRuntime.refreshStatus; else v3MemoryRuntime.refreshStatus = previousMemoryRefresh;
    peopleWorkspaceRuntime.refresh = previousPeopleRefresh; timeRuntime.refreshStatus = previousTimeRefresh;
  }
  assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  transferActive = true;
  assert.equal(v3MemoryOptions.isMainGenerationActive(), true, '导入导出期间阻止新的记忆任务');
  assert.equal(peopleWorkspaceOptions.isMainGenerationActive(), true);
  assert.equal(vectorAutoOptions.isMainGenerationActive(), true);
  assert.equal(memoryManagementOptions.isMainGenerationActive(), true);
  assert.equal(storageManagementOptions.isBusy(), true, '导入导出期间不清理存储');
  await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 4, prefix: '启航' } }), /当前记忆任务完成/);
  transferActive = false;
  assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  assert.equal(memoryManagementOptions.vectorRuntime, vectorRuntime);
  assert.equal(memoryManagementOptions.memoryMigration, memoryMigrationRuntime);
  assert.equal(typeof memoryMigrationOptions.captureStoryCalendar, 'function');
  assert.equal(typeof memoryMigrationOptions.persistStoryCalendar, 'function');
  assert.equal(coreCacheOptions.localForage, hostLocalForage);
  assert.equal(coreCacheFactoryCalls, 1, '旧设置缺少新字段时仍沿默认开启路径创建单个cache实例');
  assert.equal(coreCacheOptions.accountHandleProvider(), 'isolated-test-user');
  assert.equal(branchInitializerOptions.coreRecordCacheProvider(), coreRecordCache, '分支延迟取得正常读取使用的同一核心缓存');
  assert.equal(foundationStoreOptions[0].coreRecordCache, coreRecordCache);
  assert.equal(foundationStoreOptions[1].coreRecordCache, coreRecordCache, '生产向量读取复用同一派生缓存实例');
  assert.deepEqual(vectorClientOptions.headers(), { 'X-CSRF-Token': 'token' }, '向量客户端从当前宿主上下文读取 CSRF 头');
  assert.equal(vectorOptions.api, vectorApi);
  assert.equal(typeof vectorOptions.identityProvider, 'function');
  assert.equal(typeof vectorOptions.sourceProvider, 'function');
  assert.equal(vectorAutoOptions.vectorRuntime, vectorRuntime);
  scriptModule.setExport('is_send_press', true);
  for (const eventName of ['generation-stopped', 'generation-ended', 'group-wrapper-finished']) {
    assert.equal(productionEventHandlers.get(eventName)?.size, 1, `${eventName} 唤醒接线必须注册一次`);
    for (const handler of productionEventHandlers.get(eventName)) handler();
  }
  assert.equal(vectorWakeCount, 0, '终止事件同步回调仍不抢在宿主释放生成门控前唤醒');
  scriptModule.setExport('is_send_press', false);
  await new Promise(resolvePromise => setTimeout(resolvePromise, 0));
  assert.equal(vectorWakeCount, 1, '相邻停止、结束和群生成结束事件合并为一次稳定来源检查');
  for (const handler of productionEventHandlers.get('generation-stopped')) handler();
  for (const callback of unloadCallbacks) callback();
  await new Promise(resolvePromise => setTimeout(resolvePromise, 0));
  assert.equal(vectorWakeCount, 1, '卸载清除待执行唤醒，避免页面关闭后触碰运行时');
  assert.equal(['generation-stopped', 'generation-ended', 'group-wrapper-finished']
    .reduce((count, eventName) => count + (productionEventHandlers.get(eventName)?.size ?? 0), 0), 0, '卸载解除向量唤醒事件监听');
  assert.equal(bootstrapOptions.vectorApi, vectorApi);
  assert.equal(bootstrapOptions.vectorIndex, vectorRuntime);
  assert.ok(lifecycleOptions.aborters.includes(vectorRuntime));
  assert.ok(lifecycleOptions.aborters.includes(vectorApi));
  assert.equal(await v3RecallOptions.semanticProvider('vector-input'), 'vector-input');
  assert.equal(placeStoreOptions.client, backendClient);
  assert.equal(v3MemoryOptions.placeWorkspaceStore, placeStore);
  assert.equal(await v3RecallOptions.placeWorkspaceDependencyProvider(), 'test:0');
  const liveProjection = await v3RecallOptions.identityProjectionProvider({ chatId: 'test' });
  const storedProjection = await v3RecallOptions.identityProjectionProvider({ chatId: 'stored-chat' });
  assert.deepEqual(nativeJson(liveProjection), nativeJson(storedProjection));
  assert.deepEqual(nativeJson(liveProjection.manualAliasesByEntityId), { 'awake-id': ['人工称呼'] });
  placeReadError = new Error('place unavailable');
  await assert.rejects(v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }), /place unavailable/u);
  const optionalPlaces = await v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }, { allowUnavailablePlaces: true });
  assert.deepEqual(nativeJson(optionalPlaces.unavailableSources), ['places']);
  assert.deepEqual(nativeJson(optionalPlaces.manualAliasesByEntityId), { 'awake-id': ['人工称呼'] });
  assert.equal(Object.hasOwn(optionalPlaces, 'placeWorkspace'), false);
  peopleReadError = new Error('people unavailable');
  await assert.rejects(v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }, { allowUnavailablePlaces: true }), /people unavailable/u);
  const optionalPeople = await v3MemoryOptions.identityProjectionProvider({ chatId: 'stored-chat' }, { includePlaces: false, allowUnavailable: true });
  assert.deepEqual(nativeJson(optionalPeople.unavailableSources), ['people'], 'CSE目录辅助失败沿现有allowUnavailable合同返回');
  peopleReadError = null; placeReadError = null;
  assert.equal(v3MemoryOptions.generateAnalysisTask, analysisTask);
  assert.equal(timeOptions.generateTimeTask, recallTask);
  assert.equal(v3MemoryOptions.combineExtractorTask, undefined);
  assert.equal(v3MemoryOptions.onSummaryWorkSettled, undefined);
  v3MemoryRuntime.waitForCurrentSummary = async (floorId, options) => ({ floorId, signal: options.signal });
  const timeWaiting = new AbortController();
  const awaited = await timeOptions.waitForCurrentSummary('running-floor', { signal: timeWaiting.signal });
  assert.equal(awaited.floorId, 'running-floor');
  assert.equal(awaited.signal, timeWaiting.signal);
  assert.equal(Object.hasOwn(timeOptions, 'generateAnalysisTask'), false);
  assert.equal(timeOptions.sanitizerOptions, v3MemoryOptions.sanitizerOptions);
  assert.equal(timeOptions.storyClockReferenceTags(), 'Ti,时标');
  assert.equal(timeOptions.annualSettingsProvider().people.map(person => person.entityId).sort().join(','), 'awake-id,sleep-id', '年度来源保留不在当前人物展示候选中的有效资料，并应用合并/删除规则');
  assert.equal(typeof timeOptions.onInvalidate, 'function');
  timeOptions.onInvalidate('manualTimeEdited');
  timeOptions.onInvalidate('manualTimeDeleted');
  assert.deepEqual(recallInvalidations, ['timeManuallyEdited', 'timeManuallyEdited']);
  recallInvalidations.length = 0;
  timeRuntime.completeStoredUpdate();
  assert.deepEqual(recallInvalidations, [], '刻度正常落盘不得取消正在进行的召回');
  assert.ok(timeBindOptions.foundationRuntime);
  assert.equal(timeBindOptions.eventSource, productionEventSource);
  assert.equal(timeOptions.isEnabled(), false);
  assert.equal(Object.hasOwn(v3MemoryOptions, 'onMemoryBatchCommitted'), false, '时间从foundation生命周期读正文，不等摘要CSE完成回调');
  assert.equal(Object.hasOwn(v3MemoryOptions, 'onAutomaticSummaryCommitted'), false, '人物维护沿现有独立生命周期读取来源');
  assert.equal(timeBatches.length, 0);
  peopleWorkspaceListener({ ...peopleWorkspaceState });
  assert.equal(timeBatches.length, 0, '人物处理状态通知不重跑正文扫描与时间事项读取');
  const unchangedPeople = peopleWorkspaceState.people;
  peopleWorkspaceState = { ...peopleWorkspaceState, status: 'generating', people: unchangedPeople };
  peopleWorkspaceListener(peopleWorkspaceState);
  peopleWorkspaceState = { ...peopleWorkspaceState, status: 'ready', people: unchangedPeople };
  peopleWorkspaceListener(peopleWorkspaceState);
  assert.equal(timeBatches.length, 0, '同人物内容的忙碌/进度阶段结束不额外触发时间更新');
  peopleWorkspaceState = { ...peopleWorkspaceState, revision: 2,
    people: [{ entityId: 'awake-id', profile: { name: '在场人物', birthday: '2月2日' } }] };
  peopleWorkspaceListener(peopleWorkspaceState);
  assert.equal(timeBatches.length, 1, '人物资料/生日变化仍触发时间更新');
  assert.equal(timeBatches[0].chatId, 'test');
  timeBatches.length = 0;
  peopleWorkspaceState = { ...peopleWorkspaceState, revision: 3, identityRedirectsByEntityId: { 'former-id': 'awake-id' },
    people: [{ entityId: 'awake-id', profile: { name: '在场人物', birthday: '2月2日' } }] };
  peopleWorkspaceListener(peopleWorkspaceState);
  assert.equal(timeBatches.length, 1, '人物身份归并变化仍触发时间更新');
  timeBatches.length = 0;
  assert.equal(bootstrapOptions.calendarContextProvider().calendar, null);
  for (const code of ['CHAT_SESSION_DISABLED', 'CHAT_SESSION_NOT_READY', 'CHAT_SESSION_CONTEXT_INVALID', 'CHAT_SESSION_SUSPENDED']) {
    sessionIdentityError = new ChatSessionError('聊天身份暂不可用', code);
    assert.deepEqual(nativeJson(bootstrapOptions.calendarContextProvider()), { chatId: null, calendar: null }, `${code} 不得阻止设置页显示`);
    assert.equal(v3MemoryOptions.storyCalendarProvider(), null);
    assert.equal(timeOptions.storyCalendarProvider(), null);
    await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 4, prefix: '启航' } }), error => error.code === code);
    assert.deepEqual(nativeJson(productionSettings.storyCalendars), {}, '身份不可用时不得保存历法');
    assert.equal(calendarInvalidations, 0); assert.equal(calendarRefreshes, 0);
  }
  sessionIdentityError = null;
  await bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 4, prefix: '启航' } });
  assert.deepEqual(nativeJson(productionSettings.storyCalendars.test), { months: 4, prefix: '启航' });
  assert.equal(v3MemoryOptions.storyCalendarProvider().months, 4);
  productionSettings.storyCalendars.other = { months: 6, prefix: '远航' };
  assert.deepEqual(nativeJson(v3MemoryOptions.storyCalendarProvider('other')), { months: 6, prefix: '远航' }, '历史目标按其QQJ chatId读取已确认历法，不沿用当前可见聊天');
  assert.equal(v3MemoryOptions.storyCalendarProvider().months, 4, '无目标参数时仍沿用当前聊天历法');
  assert.equal(timeOptions.storyCalendarProvider().prefix, '启航');
  assert.equal(calendarInvalidations, 1); assert.equal(calendarRefreshes, 1);
  assert.equal(timeBatches.length, 0, '保存历法只刷新计算视图，不开启时间 API');
  await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'other', calendar: { months: 12, prefix: '' } }), /聊天已变化/u);
  await assert.rejects(bootstrapOptions.onCalendarChange({ chatId: 'test', calendar: { months: 6, prefix: '' } }), /特殊年/u);
  const originalCalendar = productionSettings.storyCalendars.test;
  productionHostContext.chatId = 'host-calendar';
  productionHostContext.chatMetadata = { qianqianjie:{chatId:'test'}, 'sp-store':{data:{'almanac-user':{items:[]}}} };
  const builtinMonths = [31,29,31,30,31,30,31,31,30,31,30,31].map((days,i)=>({name:(i+1)+'月',days}));
  let axisReads = 0;
  context.STSevenDaysCal = { getAxisCalendar({expectedChatId}) {
    axisReads++;
    return { chatId:expectedChatId, source:'default', calendar:{months:builtinMonths}, anchor:{eraLabel:'星海',year:2,month:10,day:18} };
  } };
  assert.equal(bootstrapOptions.calendarContextProvider().calendar.months,4);
  assert.equal(axisReads,0,'未跟随也未打开选择时不访问接口');
  const defaultAxis = bootstrapOptions.calendarContextProvider({includeAxis:true}).axisCalendar;
  assert.equal(defaultAxis?.prefix,'星海');
  assert.equal(defaultAxis.axis[1].days,29);
  assert.equal(axisReads,1);
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:defaultAxis});
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[1].days,29);
  context.STSevenDaysCal = { getAxisCalendar(){throw new Error('unavailable');} };
  assert.equal(bootstrapOptions.calendarContextProvider({includeAxis:true}).axisCalendar,null);
  assert.equal(timeOptions.storyCalendarProvider().prefix,'星海','接口暂时不可用时保留已确认的月表');
  assert.equal(timeBatches.length,0);
  delete context.STSevenDaysCal;
  delete productionHostContext.chatId;
  productionSettings.storyCalendars.test = originalCalendar;
  const axisMonths = ['无月','虹月','微月','焰月','祭月','朔月','芒月'].map(name => ({ name, days: 50 }));
  productionHostContext.chatMetadata = { qianqianjie: { chatId:'test' }, 'sp-store':{ data:{ 'caldesc-user': { kind:'custom', title:'星夜纪', months:axisMonths } } } };
  const axisRule = bootstrapOptions.calendarContextProvider({ includeAxis:true }).axisCalendar;
  assert.equal(axisRule.months, 7);
  assert.equal(v3MemoryOptions.storyCalendarProvider().months, 4, '未选择跟随，原设置不受影响');
  await bootstrapOptions.onCalendarChange({ chatId:'test',calendar:axisRule });
  // 从构画默认历法编辑而来的表保留公历标记，手动改过的月份仍应继续跟随。
  Object.assign(productionHostContext.chatMetadata['sp-store'].data['caldesc-user'], { kind:'gregorian', id:'default-gregorian' });
  axisMonths[5].days = 51;
  assert.equal(timeOptions.storyCalendarProvider().axis[5].days, 51, '时间推演实时使用轴月长');
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[5].days, 51, '千事与召回跟随新月长');
  assert.equal(memoryTransferOptions.captureCalendar('test').axis[5].days, 51, '迁出取得有效历法');
  assert.equal(productionSettings.storyCalendars.test.axis[5].days,50, '只读不改保存的副本');
  assert.equal(timeBatches.length,0);
  productionHostContext.chatMetadata.qianqianjie.chatId = 'other';
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[5].days,50, '切聊后的数据不污染原聊天');
  assert.equal(v3MemoryOptions.storyCalendarProvider('other').months,6);
  productionHostContext.chatMetadata.qianqianjie.chatId='test';
  enableCalendarUpdates=true;
  const receiveYear=year=>{
    productionHostContext.chat=[{is_user:false,mes:'<!-- SDC-end | date='+year+'年无月1日 | weekday=未知 | time=11:30 -->'}];
    for(const handler of productionEventHandlers.get('calendar-received') ?? [])handler(0);
  };
  receiveYear(255);
  assert.equal(productionSettings.storyCalendars.test.activeYear,255);
  axisMonths[5].days=50;
  receiveYear(256);
  assert.equal(timeOptions.storyCalendarProvider().yearTables[0].axis[5].days,51);
  assert.equal(v3MemoryOptions.storyCalendarProvider('test').axis[5].days,50);
  assert.equal(memoryTransferOptions.captureCalendar('test').yearTables[0].year,255);
  const realRule={months:12,prefix:''};
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:realRule});
  assert.equal(timeOptions.storyCalendarProvider().months,12);
  const tickYear=year=>{
    productionHostContext.chat=[{is_user:false,mes:'<!-- QQJ-end | date='+year+'年1月1日 | weekday=未知 | time=11:00 -->'}];
    for (const handler of productionEventHandlers.get('calendar-received') ?? [])handler(0);
  };
  tickYear(2024);tickYear(2025);
  assert.equal(timeOptions.storyCalendarProvider().activeYear,2025);
  assert.equal(timeOptions.storyCalendarProvider().yearTables.at(-1).days[1],28);
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:{months:4,prefix:''}});
  tickYear(2026);
  assert.equal(timeOptions.storyCalendarProvider().yearTables.at(-1).days.length,4);
  productionHostContext.chat=[];
  await bootstrapOptions.onCalendarChange({chatId:'test',calendar:axisRule});
  assert.equal(timeOptions.storyCalendarProvider().yearTables[0].axis[5].days,51);
  assert.equal(timeBatches.length,0);
  enableCalendarUpdates=false;
  delete productionHostContext.chat;
  delete productionHostContext.chatMetadata;
  productionSettings.storyCalendars.test = originalCalendar;
  assert.equal(memoryManagementOptions.timeRuntime, timeRuntime);
  const ledgerEnabled = bootstrapOptions.isSevenDaysLedgerInjectionEnabled;
  const peer = peerExtensionSettings['schedule-planner'];
  assert.equal(ledgerEnabled(), false, '共享预设对象不代表开启刻度注入');
  peer.ledgerCaptureEnabled = true; assert.equal(ledgerEnabled(), false, '仅自动标注不冲突');
  peer.ledgerInject = true; assert.equal(ledgerEnabled(), true, '点击时读取当前实际注入设置');
  for (const setting of ['pluginEnabled', 'injectEnabled']) { peer[setting] = false; assert.equal(ledgerEnabled(), false); delete peer[setting]; }
  peerExtensionSettings.disabledExtensions.push(peerExtensionNames[0]); assert.equal(ledgerEnabled(), false);
  peerExtensionSettings.disabledExtensions.length = 0;
  const installed = peerExtensionNames.pop(); assert.equal(ledgerEnabled(), false, '无安装不能仅按设置对象判冲突'); peerExtensionNames.push(installed);
  peer.characterExcludeAvatars = ['char.png']; assert.equal(ledgerEnabled(), false, '当前单聊角色排除生效');
  productionHostContext.groupId = 'group'; assert.equal(ledgerEnabled(), true, '群聊不套单人排除');
  productionHostContext.groupId = null; productionHostContext.characters[0].avatar = ''; peer.characterExcludeAvatars.push(''); assert.equal(ledgerEnabled(), true, '空avatar不作为角色排除');
  productionHostContext.characters[0].avatar = 'char.png'; peer.characterExcludeAvatars = 'prefix-char.png-suffix'; assert.equal(ledgerEnabled(), true, '非数组排除池不作字符串子串匹配'); peer.characterExcludeAvatars = [];
  peer.ledgerInject = false; assert.equal(ledgerEnabled(), false);
  assert.equal(typeof v3RecallOptions.timeProjectionProvider, 'function');
  assert.equal(v3MemoryOptions.generateUtilityTask, utilityTask);
  assert.notEqual(v3MemoryOptions.generateAnalysisTask, v3MemoryOptions.generateUtilityTask);
  assert.equal(await hostAdapterOptions.worldInfoBindings.loadWorldInfo('全局书'), nativeWorld);
  assert.deepEqual(hostAdapterOptions.worldInfoBindings.getSelectedWorldInfo(), ['全局书']);
  assert.equal(hostAdapterOptions.worldInfoBindings.getWorldInfoSettings(), nativeWorldSettings);
  assert.deepEqual(hostAdapterOptions.worldInfoBindings.getWorldInfoNames(), ['全局书']);
  assert.equal(hostAdapterOptions.worldInfoBindings.getDefaultCaseSensitive(), true);
  assert.equal(hostAdapterOptions.worldInfoBindings.getDefaultMatchWholeWords(), true);
  assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  scriptModule.setExport('is_send_press', true); assert.equal(v3MemoryOptions.isMainGenerationActive(), true, '单聊生成状态必须读取宿主实时导出');
  scriptModule.setExport('is_send_press', false); groupModule.setExport('is_group_generating', true); assert.equal(v3MemoryOptions.isMainGenerationActive(), true, '群聊生成状态必须参与同一 OR 判断');
  groupModule.setExport('is_group_generating', false); assert.equal(v3MemoryOptions.isMainGenerationActive(), false);
  assert.equal(v3MemoryOptions.readMainGenerationState(), false);
  scriptModule.setExport('is_send_press', true);
  assert.equal(v3MemoryOptions.readMainGenerationState(), false, '完整空闲不能再OR旧sendpress');
  scriptModule.setExport('is_send_press', false); liveGenerationState = true;
  assert.equal(v3MemoryOptions.readMainGenerationState(), true, '宿主入口计数覆盖START之前的生成');
  liveGenerationState = false; groupModule.setExport('is_group_generating', true);
  assert.equal(v3MemoryOptions.readMainGenerationState(), true, '群聊wrapper仍参与busy事实');
  groupModule.setExport('is_group_generating', false); transferActive = true;
  assert.equal(v3MemoryOptions.readMainGenerationState(), true, '记忆转移busy仍保留');
  transferActive = false;
  for (const unknown of [null, undefined, 'false', 0, new Error('synthetic unavailable')]) {
    liveGenerationState = unknown;
    assert.equal(v3MemoryOptions.readMainGenerationState(), null, '宿主完整接口不可用时保持unknown');
  }
  scriptModule.setExport('isGenerationInFlight', undefined);
  assert.equal(v3MemoryOptions.readMainGenerationState(), null, '旧宿主无可选函数仍可装配');
  scriptModule.setExport('isGenerationInFlight', generationGetter); liveGenerationState = false;

  assert.equal(Object.hasOwn(v3MemoryOptions, 'customGuidance'), false, '退役通用附加不得继续接入运行时');
  assert.equal(v3MemoryOptions.extractorPromptGuidance(), '摘要指导');
  assert.equal(v3MemoryOptions.csePromptGuidance(), 'CSE 指导');
  assert.equal(v3MemoryOptions.processingPrompt(), '  破限接线\n');
  assert.equal(v3MemoryOptions.storyClockReferenceTags(), 'Ti,时标');
  assert.equal(typeof v3MemoryOptions.sanitizerOptions, 'function');
  assert.equal(Object.hasOwn(v3MemoryOptions.sanitizerOptions(), 'storyClockReferenceTags'), false);
  assert.equal(v3MemoryOptions.persistAnchors, persistAnchors, '生产入口必须把真实消息挂标能力注入 memory runtime');
  assert.equal(Object.hasOwn(foundationOptions, 'persistAnchors'), false, 'foundation runtime 不得吞掉挂标能力');
  assert.equal(foundationOptions.deferChatChangeRefreshUntilPrepared, true, '生产切聊刷新必须等待 lifecycle 完成身份准备后再由 memory.start 读取');
  assert.deepEqual(await v3MemoryOptions.persistAnchors({ probe: true }), { status: 'persisted' });
  assert.deepEqual(anchorCalls, [{ probe: true }], '注入的挂标函数必须可由 memory runtime 实际调用');
  assert.equal(v3MemoryBindOptions.eventSource, productionEventSource);
  assert.equal(v3MemoryBindOptions.eventTypes.MESSAGE_SENT, 'sent', '生产 memory runtime 必须接到真实 user 消息事件');
  assert.equal(Object.hasOwn(identityOptions, 'sanitizerOptions'), false);
  assert.equal(Object.hasOwn(identityOptions, 'migrateFork'), false);
  assert.equal(identityOptions.listHostChats, productionListHostChats, '生产入口必须注入真实宿主聊天列表读取器');
  assert.equal(identityOptions.initializeBranch, branchInitializer, '生产入口必须把同角色副本初始化器注入身份准备链');
  assert.equal(branchInitializerOptions.client, backendClient);
  assert.equal(typeof branchInitializerOptions.hostAdapter.snapshot, 'function');
  assert.equal(Object.hasOwn(branchInitializerOptions, 'sanitizerOptions'), false, '原生复制继承只读自有楼对应，不接正文清洗器');
  assert.deepEqual(hostChatListOptions.headers(), { 'X-CSRF-Token': 'token' });
  assert.equal(context.crypto, undefined, '入口接线回归必须在浏览器 crypto.randomUUID 不可用时验证');
  assert.equal(identityOptions.freshUuid, foundationOptions.newUuid);
  assert.equal(identityOptions.freshUuid, v3MemoryOptions.newUuid, '身份、地基、记忆及其 CSE 必须共用宿主 UUID provider');
  assert.equal(foundationOptions.newUuid(), hostUuid);
  assert.equal(v3MemoryOptions.newUuid(), hostUuid);
  assert.equal(hostUuidCalls, 2);
  assert.equal(Object.hasOwn(v3MemoryOptions, 'generatePrimaryTask'), false);
  assert.equal(typeof sessionOptions.contextProvider, 'function');
  assert.ok(sessionOptions.identityCoordinator);
  assert.ok(lifecycleOptions.session);
  assert.equal(lifecycleOptions.aborters.length, 6);
  assert.equal(taskRouters.length, 2);
  assert.equal(taskRouters[0].options.resolver, taskRouters[1].options.resolver);
  assert.equal(taskRouters[0].options.compactClient, taskRouters[1].options.compactClient);
  assert.equal(taskRouters[0].options.isEnabled, taskRouters[1].options.isEnabled);
  assert.ok(lifecycleOptions.aborters.includes(taskRouters[1].router));
  assert.equal(lifecycleOptions.contextAborters.length, 4);
  assert.ok(lifecycleOptions.contextAborters.includes(taskRouters[0].router));
  assert.equal(lifecycleOptions.contextAborters.includes(taskRouters[1].router), false);
  assert.equal(lifecycleOptions.contextAborters.includes(peopleWorkspaceRuntime), false);
  assert.ok(lifecycleOptions.aborters.includes(peopleWorkspaceRuntime));
  assert.equal(typeof lifecycleOptions.onPrepared, 'function', '生产入口必须把身份成功后的后台续接注入 lifecycle');
  assert.deepEqual(backgroundStarts, [], '插件初始关闭时不得绕过 lifecycle 单独启动 memory/people');
  await bootstrapOptions.onPluginEnabledChange(true);
  assert.equal(mapCatalogStarts.length, 1, '正常启用启动公共静态目录，未完成的准备不能阻塞入口');
  assert.equal(mapCatalogOptions.genericAssets, genericMapAssets); assert.equal(mapCatalogOptions.cityAssets, cityMapAssets);
  assert.equal(mapCatalogOptions.sanitizeSvg('<svg/>'), 'clean-svg');
  assert.deepEqual(nativeJson(mapSanitizerCalls), [{ svg: '<svg/>', options: { USE_PROFILES: { svg: true, svgFilters: true } } }]);
  assert.equal(hostUuidCalls, 3, '关闭后打开插件的身份准备必须调用宿主 uuidv4 且不依赖浏览器 crypto.randomUUID');
  assert.equal(backgroundStarts[0], 'memory');
  assert.equal(memoryStartOptions[0].explicitEnable, true, '真实总开关路径必须把一次性初始化意图传到 memory.start');
  assert.equal(memoryStartOptions[0].targetIdentity.chatId, 'test', '首次启用必须沿准备时身份固定目标');
  assert.equal(backgroundStarts[1]?.[0], 'people');
  assert.equal(backgroundStarts[1]?.[1]?.refreshMemory, false, '人物 workspace 应复用刚完成的记忆快照');
  assert.equal(backgroundStarts.length, 2, '同一身份成功链只准备一次记忆和一次人物 workspace');
  await lifecycleOptions.onPrepared({ result: { status: 'ready', identity: { chatId: 'test' }, branchPrepared: true }, isCurrent: () => true, explicitEnable: false });
  assert.equal(memoryStartOptions.at(-1).reconcileFoundation, true, '198新分支成功才把正常登记意图传到memory.start');
  await lifecycleOptions.onPrepared({ result: { status: 'ready', identity: { chatId: 'test' } }, isCurrent: () => true, explicitEnable: false });
  assert.notEqual(memoryStartOptions.at(-1).reconcileFoundation, true, '普通准备保持只读');
  assert.deepEqual(runtimeEnables, ['lifecycle:true', 'recall:true'], '启用链不得在 lifecycle 回调后重复 setEnabled 读取 memory/people');
  assert.equal(peopleStoreOptions.client, backendClient);
  assert.equal(peopleWorkspaceOptions.generateUtilityTask, peopleUtilityTask);
  assert.equal(peopleWorkspaceOptions.profilePromptGuidance(), '人物资料指导');
  assert.equal(peopleWorkspaceOptions.processingPrompt(), '  破限接线\n');
  assert.equal(typeof peopleWorkspaceOptions.isMainGenerationActive, 'function', '首次人物整理需让过宿主主楼生成');
  assert.ok(peopleWorkspaceOptions.session); assert.ok(peopleWorkspaceOptions.foundationRuntime); assert.ok(peopleWorkspaceOptions.memoryRuntime);
  assert.equal(bootstrapOptions.peopleWorkspaceRuntime, peopleWorkspaceRuntime);
  assert.equal(bootstrapOptions.chatMemoryManagement, chatMemoryManagement);
  assert.equal(bootstrapOptions.storageManagement, storageManagement);
  assert.equal(storageManagementOptions.client, backendClient);
  assert.equal(storageManagementOptions.memoryRuntime, v3MemoryRuntime);
  assert.equal(storageManagementOptions.trashGcProgressStore, nativeGcProgressStore);
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), false);
  identityPreparing = true;
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), true);
  identityPreparing = false;
  foundationInspecting = true;
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), true);
  foundationInspecting = false;
  memoryWriting = true;
  assert.equal(storageManagementOptions.isTrashGcForegroundBusy(), true);
  memoryWriting = false;
  storageBusy = true;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), '');
  vectorRuntime.getActivityState = vectorApi.getActivityState = () => ({ busy: true });
  vectorRuntime.isIncrementalOnly = () => false;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), 'busy');
  vectorRuntime.isIncrementalOnly = () => true;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), '', '仅增量向量入库和向量请求不占正文写入权');
  storageBlocksStudio = true;
  assert.equal(publicMemoryBridgeOptions.studioRewriteBlocker({}), 'busy');
  delete vectorRuntime.getActivityState;
  delete vectorRuntime.isIncrementalOnly;
  delete vectorApi.getActivityState;
  storageBusy = false;
  storageBlocksStudio = false;
  assert.ok(storageManagementOptions.activitySources.includes(publicMemoryBridgeOptions.session));
  assert.deepEqual(bootstrapOptions.sessionStateProvider(), sessionState);
  const claimsBeforeUiWait = hostUuidCalls;
  assert.equal(await bootstrapOptions.prepareSession(), hostUuid);
  assert.equal(hostUuidCalls, claimsBeforeUiWait + 1, '人物页等待入口必须调用现有 session.prepare');
  assert.deepEqual(nativeJson(bootstrapOptions.backendDiagnosticProvider()), { ...backendSnapshot, coreCache: { available: false, enabled: true } });
  coreStats = { available: false, firstFailure: { phase: 'record-read', code: 'IDB_CACHE_TIMEOUT', name: 'Error', elapsedMs: 900, deadlineLatenessMs: 12, lateResult: 'pending', lateElapsedMs: null, lateAt: null, at: 123 } };
  assert.deepEqual(nativeJson(bootstrapOptions.backendDiagnosticProvider()).coreCache, { ...coreStats, enabled: true }, '复制诊断区分cache实例启用与当前不可用状态，并保留安全failure字段');
  assert.equal(bootstrapOptions.pluginVersion, '0.1.9-test');
  assert.equal(bootstrapOptions.enableFab, true);
  assert.equal(typeof bootstrapOptions.subscribeDialogContextChange, 'function');
  assert.equal(bootstrapOptions.isSevenDaysAvailable(), true);
  assert.ok(pluginActivitySources.includes(compactStub), '实际compact客户端沿统一活动源供悬浮球使用');
  assert.ok(publicMemoryBridgeOptions.session);
  assert.ok(publicMemoryBridgeOptions.store);
  assert.ok(publicMemoryBridgeOptions.hostAdapter);
  assert.equal(publicMemoryBridgeOptions.foundationRuntime, v3MemoryOptions.foundationRuntime, '公共记忆桥必须复用生产地基 runtime');
  assert.equal(publicMemoryBridgeOptions.memoryRuntime, v3MemoryRuntime, '结构化快照必须复用生产 memory runtime');
  assert.equal(publicMemoryBridgeOptions.peopleRuntime, peopleWorkspaceRuntime, '结构化快照必须复用生产 people runtime');
  assert.equal(publicMemoryBridgeOptions.recallRuntime, v3RecallRuntime, '轻量 prompt 快照必须接入生产 recall runtime');
  assert.equal(publicQianshiBridgeOptions.memoryRuntime, v3MemoryRuntime, '千事公共桥必须复用生产 memory runtime');
  assert.equal(typeof publicMemoryBridgeOptions.isEnabled, 'function');
  assert.equal(typeof publicMemoryBridgeOptions.sanitizerOptions, 'function');
  const worldInfo = await publicMemoryBridgeOptions.readWorldInfoProvider();
  assert.deepEqual(scannedWorldInfoSources, ['allowed-book'], '生产入口将整本排除权限映射到 scanner 的书名过滤契约');
  assert.deepEqual(worldInfo.worldbook.map(entry => [entry.uid, entry.content]), [['allowed-book::7', '世界书原文']]);
  worldInfoEntries.push({...worldInfoEntries[0],key:'allowed-book::8',uid:'8',hostEnabled:false});
  assert.equal(typeof bootstrapOptions.qianchuangWorldInfoProvider,'function');
  assert.equal(typeof v3MemoryOptions.placeWorldInfoProvider, 'function');
  const windowBook=await bootstrapOptions.qianchuangWorldInfoProvider({chatId:'test'});
  assert.deepEqual(nativeJson(await v3MemoryOptions.placeWorldInfoProvider({ chatId: 'test' })), nativeJson(windowBook), '普通摘要与地点入口共享获准世界书provider');
  productionHostContext.characters[0].data={description:'星舰地理设定',scenario:'边境基地',system_prompt:'角色指令不入材料'};
  const organizedMaterials=await v3MemoryOptions.placeWorldInfoProvider({chatId:'test',organize:true});
  assert.deepEqual(organizedMaterials.characterCardSources.map(row=>[row.kind,row.field,row.content]),[['characterCard','description','星舰地理设定'],['characterCard','scenario','边境基地']]);
  assert.equal(organizedMaterials.candidates.length,1,'整理仍过滤disabled和排除书');assert.equal(Object.hasOwn(windowBook,'characterCardSources'),false,'普通摘要不附整理角色全文');
  const invalidationsBeforeAuto = recallInvalidations.length;
  v3MemoryOptions.onPlaceChanged('test', { automatic: true });
  assert.equal(recallInvalidations.length, invalidationsBeforeAuto, '自动地点补充不清当轮召回槽');
  v3MemoryOptions.onPlaceChanged('test');
  assert.equal(recallInvalidations.at(-1), 'placeEdited');
  assert.equal(windowBook.chatId,'test');assert.equal(windowBook.candidates.length,1);assert.equal(windowBook.candidates[0].uid,'7','complete扫描的disabled条目仍须后过滤');
  assert.deepEqual(scannedWorldInfoSources,['allowed-book']);
  await assert.rejects(bootstrapOptions.qianchuangWorldInfoProvider({chatId:'different-chat'}),{code:'CHAT_SESSION_STALE'});

  assert.ok(v3RecallOptions.store);
  assert.ok(v3RecallOptions.hostAdapter);
  productionSettings.recallTokenLimit = 12000;
  assert.equal(v3RecallOptions.recallTokenLimit(), 12000, '生产入口读取已保存召回上限');
  productionSettings.recallTokenLimit = 800;
  assert.equal(v3RecallOptions.recallTokenLimit(), 800, '后续新计算可读取修改值');
  assert.equal(v3RecallOptions.manualMemorySnapshot(), productionReachable, '人工修订复用读取已载入图，不增加来源或模型请求');
  assert.equal(v3RecallOptions.generateUtilityTask, recallTask);
  assert.deepEqual(await v3RecallOptions.qianshiProgressProvider(), { text: '' }, '初始候选仍从同一 memory runtime 读取千事进度');
  assert.equal(currentStoryContextReads, 1, '普通候选召回应保留当前故事时刻提取');
  assert.deepEqual(qianshiRecallInputs[0].currentTime, { raw: '5月3日' });
  const selectedContext = { selectedEventIds: ['saved-event'], selectedMatterIds: [] };
  assert.deepEqual(await v3RecallOptions.qianshiProgressProvider({ status: 'ready' }, selectedContext), { text: '' }, 'selected-only回执沿原保存ID投影');
  assert.equal(currentStoryContextReads, 1, 'selected-only回执不读取其投影不会消费的当前故事时刻');
  assert.equal(qianshiRecallInputs[1].selectedEventIds[0], 'saved-event');
  assert.equal(qianshiRecallInputs[1].selectedMatterIds.length, 0);
  for (const options of [apiToolsOptions, timeOptions, v3RecallOptions, peopleWorkspaceOptions]) {
    assert.equal(options.processingPrompt, v3MemoryOptions.processingPrompt, '生产任务共用一个权威getter');
    assert.equal(options.processingPrompt(), '  破限接线\n');
  }
  productionSettings.processingPrompt = '下一请求的新破限';
  for (const options of [apiToolsOptions, timeOptions, v3RecallOptions, v3MemoryOptions, peopleWorkspaceOptions]) assert.equal(options.processingPrompt(), '下一请求的新破限');
  productionSettings.processingPrompt = '  破限接线\n';
  assert.equal(v3RecallOptions.pluginVersion, '0.1.9-test', '生产回执版本必须由 manifest.version 单一注入');
  assert.ok(autoHideOptions.hostAdapter); assert.equal(autoHideOptions.memoryRuntime, v3MemoryRuntime);
  assert.equal(inlineRendererOptions.memoryRuntime, v3MemoryRuntime); assert.equal(inlineRendererOptions.recallRuntime.getState() !== undefined, true); assert.ok(inlineRendererOptions.hostAdapter);
  assert.deepEqual(inlineEnabled, [false, true], '入口初始按关闭状态停用楼内渲染，启用链再同步开启');
  assert.equal(memoryManagementOptions.client, backendClient); assert.equal(memoryManagementOptions.session, lifecycleOptions.session); assert.equal(memoryManagementOptions.memoryRuntime, v3MemoryRuntime); assert.equal(typeof memoryManagementOptions.isMainGenerationActive, 'function');
  assert.equal(typeof v3RecallOptions.isEnabled, 'function');
  assert.equal(Object.hasOwn(v3RecallOptions, 'historicalMaintenance'), false);
  assert.equal(typeof v3RecallOptions.realtimeOrigin, 'function');
  assert.equal(typeof context.qqj_v3_recall_interceptor, 'function');
  v3MemoryOptions.notifyUser({ kind: 'warning', action: 'openMemory', text: '千千结：第 383 楼起等待确认。' });
  assert.equal(toastCalls.length, 1);
  assert.deepEqual(toastCalls[0].slice(0, 2), ['千千结：第 383 楼起等待确认。', undefined]);
  assert.deepEqual({ timeOut: toastCalls[0][2].timeOut, closeButton: toastCalls[0][2].closeButton }, { timeOut: 12000, closeButton: true });
  assert.equal(openMemoryCalls, 0);
  toastCalls[0][2].onclick();
  assert.equal(openMemoryCalls, 1, '提醒点击导航到既有千结入口');
  assert.equal(confirmationCalls, 0, '点击只导航，不直接确认连续 AI');
  failMemoryStart = true;
  await bootstrapOptions.onPluginEnabledChange(true);
  const asyncFailure = nativeJson(bootstrapOptions.pluginDiagnosticProvider());
  assert.equal(asyncFailure.phase, 'pluginEnable');
  assert.equal(asyncFailure.failure.name, 'TypeError', '后台 memory start 快速失败必须保留原异常类型');
  assert.doesNotMatch(JSON.stringify(asyncFailure), /PRIVATE late memory failure/u, '诊断不复制原始错误文本');
  await bootstrapOptions.onPluginEnabledChange(false);
  assert.equal(bootstrapOptions.pluginDiagnosticProvider(), null, '成功的后续总开关操作清除已知旧失败');

  nativeTauri = true;
  const ttEntry = new SourceTextModule(entrySource, { context, identifier: pathToFileURL(resolve(root, 'index.js')).href });
  await ttEntry.link(specifier => modules.get(specifier));
  await ttEntry.evaluate();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(coreCacheFactoryCalls, 2, 'TT也按同一开关创建既有core cache');
  assert.equal(foundationStoreOptions.at(-1).coreRecordCache, coreRecordCache);
  await vectorOptions.sourceProvider({ targetIdentity: { hostChatId: 'host-chat', chatId: 'test', characterLocator: 'char.png', personaLocator: 'me.png' } });
  assert.equal(foundationStoreOptions.at(-1).coreRecordCache, coreRecordCache, 'TT向量来源复用同一cache');

  productionSettings.coreCacheEnabled = false;
  const previousStoreCount = foundationStoreOptions.length;
  const disabledEntry = new SourceTextModule(entrySource, { context, identifier: pathToFileURL(resolve(root, 'index.js')).href });
  await disabledEntry.link(specifier => {
    const dependency = modules.get(specifier);
    assert.ok(dependency, `关闭cache的生产入口依赖未声明：${specifier}`);
    return dependency;
  });
  await disabledEntry.evaluate();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(coreCacheFactoryCalls, 2, 'TT设置关闭后生产入口不再创建cache实例');
  await vectorOptions.sourceProvider({ targetIdentity: { hostChatId: 'host-chat', chatId: 'test', characterLocator: 'char.png', personaLocator: 'me.png' } });
  assert.equal(foundationStoreOptions.length, previousStoreCount + 2);
  assert.equal(foundationStoreOptions.at(-2).coreRecordCache, null, '关闭后主要Store接收null');
  assert.equal(foundationStoreOptions.at(-1).coreRecordCache, null, '关闭后向量来源Store接收null');
  assert.equal(memoryManagementOptions.coreRecordCache, null, '关闭后记忆管理失效消费者接收null');
  const inheritedCalendar = { months: 4, prefix: '启航' }, rebuiltTargetId = 'rebuild-target-without-calendar';
  await memoryManagementOptions.createHistoricalRebuild({ storyCalendar: inheritedCalendar });
  assert.equal(historicalRebuildOptions.coreRecordCache, null, '关闭后历史重建消费者接收null');
  assert.equal(historicalRebuildOptions.generateTimeTask, recallTask, '独立历史时间复用召回配置，按原独立请求执行');
  assert.deepEqual(historicalRebuildOptions.storyCalendarForChat(rebuiltTargetId), inheritedCalendar, 'index生产入口为新身份继承开始时捕获的目标历法');
  assert.deepEqual(nativeJson(productionSettings.storyCalendars[rebuiltTargetId]), inheritedCalendar, '新身份历法经正式设置保存入口持久化');
  productionSettings.storyCalendars['preconfigured-rebuild-target'] = { months: 12, prefix: '远航' };
  assert.deepEqual(historicalRebuildOptions.storyCalendarForChat('preconfigured-rebuild-target'), { months: 12, prefix: '远航' }, '目标身份已有历法时保留该值');
  assert.deepEqual(nativeJson(bootstrapOptions.backendDiagnosticProvider()).coreCache, { available: false, enabled: false });
});

test('生产 bundle 在 Luker-only 兼容全局下也可隔离加载，关闭时零后端请求', async () => {
  const result = await isolateBundle('Luker');
  assert.equal(result.status, 'evaluated');
  assert.equal(result.publicBridgeType, 'object');
  assert.equal(result.publicBridgeReadStatus, 'disabled');
  assert.equal(result.publicBridgeSnapshotType, 'function');
  assert.equal(result.publicBridgeSnapshotStatus, 'disabled');
  assert.equal(result.publicBridgePromptSnapshotType, 'function');
  assert.equal(result.publicBridgePromptSnapshotStatus, 'disabled');
  assert.equal(result.backendCalls, 0);
  assert.equal(result.backendHealthCalls, 0);
  assert.equal(result.backendDataCalls, 0);
});

test('生产 bundle 在 Luker-only 且插件启用时按文件身份读取旧 V3 root', async () => {
  const result = await isolateBundle('Luker', { enabled: true, fileOwnedIdentity: true });
  assert.equal(result.status, 'evaluated');
  assert.ok(result.backendDataRequestPaths.some(path => path.endsWith('/v3-root')), '实际读取文件ID对应的V3 root');
  assert.equal(result.backendDataRequestPaths.some(path => path.includes('/chat-identity-bindings/')), false, '普通有归属文件不读目录');
  assert.equal(result.chatReadCalls, 0, '普通有归属文件不重读整聊天');
  assert.equal(result.startupWarnings.length, 0);
  assert.equal(result.backendHealthCalls, 1, '旧后端 capability 只核对一次');
  assert.equal(result.backendTrashGcPostCalls, 0, '旧后端不支持时不能提交回收站清理请求');
  assert.equal(result.backendWriteCalls, 0, '普通文件读取不认领新身份');
  console.log(JSON.stringify({ host: 'Luker', fileId: result.finalQqjMetadata.chatId, backendPaths: result.backendDataRequestPaths, chatGets: result.chatReadCalls, bindingWrites: result.backendWriteCalls }));
});

test('生产 bundle 在 official-only 且插件启用时按文件身份读取旧 V3 root', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, fileOwnedIdentity: true });
  assert.equal(result.status, 'evaluated');
  assert.ok(result.backendDataRequestPaths.some(path => path.endsWith('/v3-root')), '实际读取文件ID对应的V3 root');
  assert.equal(result.backendDataRequestPaths.some(path => path.includes('/chat-identity-bindings/')), false, '普通有归属文件不读目录');
  assert.equal(result.chatReadCalls, 0, '普通有归属文件不重读整聊天');
  assert.equal(result.startupWarnings.length, 0);
  assert.equal(result.backendHealthCalls, 1, '旧后端 capability 只核对一次');
  assert.equal(result.backendTrashGcPostCalls, 0, '旧后端不支持时不能提交回收站清理请求');
  assert.equal(result.backendWriteCalls, 0, '普通文件读取不认领新身份');
  console.log(JSON.stringify({ host: 'SillyTavern', fileId: result.finalQqjMetadata.chatId, backendPaths: result.backendDataRequestPaths, chatGets: result.chatReadCalls, bindingWrites: result.backendWriteCalls }));
  const clockCalls = result.promptCalls.filter(call => call[0] === 'myknots_story_clock');
  assert.deepEqual(clockCalls[0], ['myknots_story_clock', '']);
  assert.equal(clockCalls.length, 2);
  assert.match(clockCalls[1][1], /<!-- QQJ-start/);
  assert.match(clockCalls[1][1], /<!-- QQJ-end/);
  assert.deepEqual(clockCalls[1].slice(2), [17, 0, false, 29]);
  assert.equal(clockCalls[1][1], DEFAULT_MYKNOTS_STORY_CLOCK_PROMPT, '实际bundle注入当前默认合同');
  const custom = '  自定义故事时标\n保持原文  ';
  const customResult = await isolateBundle('SillyTavern', { enabled: true, fileOwnedIdentity: true,
    wrapperSeed: { qianqianjie: { storyClockPrompt: custom }, 'schedule-planner': {} } });
  const customCalls = customResult.promptCalls.filter(call => call[0] === 'myknots_story_clock');
  assert.equal(customCalls.at(-1)[1], custom, '自定义提示包括空白仍逐字注入');
  assert.deepEqual(customCalls.at(-1).slice(2), [17, 0, false, 29]);
});

test('生产dist在原生SillyTavern与Luker关闭缓存后不创建IndexedDB实例，仍读取文件ID对应的V3图', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, coreCacheEnabled: false, fileOwnedIdentity: true });
    assert.equal(result.status, 'evaluated', `${host}生产包应正常启动`);
    assert.equal(result.localForageCreateCalls, 0, `${host}关闭设置不得创建localForage实例`);
    assert.equal(result.startupWarnings.length, 0);
    assert.ok(result.backendDataRequestPaths.some(path => path.endsWith('/v3-root')));
    assert.equal(result.backendDataRequestPaths.some(path => path.includes('/chat-identity-bindings/')), false);
    assert.equal(result.chatReadCalls, 0);
    assert.equal(result.backendHealthCalls, 1, `${host}旧后端 capability 只核对一次`);
    assert.equal(result.backendTrashGcPostCalls, 0, `${host}旧后端不提交回收站清理请求`);
    assert.equal(result.backendWriteCalls, 0, `${host}读取文件身份无需目录CAS`);
  }
});

test('生产 bundle 不向现有消息楼插入节点、样式或楼卡专属订阅', async () => {
  const result = await isolateBundle('SillyTavern', { withExistingPanel: true });
  assert.equal(result.status, 'evaluated');
  assert.equal(result.mesAppendCalls, 0);
  assert.deepEqual(result.message.children, []);
  assert.equal(result.message.className, 'mes user-owned');
  assert.equal(result.styleAppendCalls, 0);
  assert.equal(result.observerInstances, 0);
  assert.equal(result.eventRegistrations.get('chat'), 6, '保留 lifecycle、V3 foundation、V3 memory、V3 recall、时间推演与时间戳协调六份结构订阅');
  assert.equal(result.eventRegistrations.get('persona'), 2, '人物身份变动除 lifecycle 外还需使年度提醒缓存失效');
});

test('生产 bundle 的原生/Luker × Text/Chat 入口动态调用同一 recall seam，禁用时只清槽且绝不 abort', async () => {
  for (const hostGlobalName of ['SillyTavern', 'Luker']) for (const mainApi of ['openai', 'textgenerationwebui']) {
    const result = await isolateBundle(hostGlobalName, { mainApi, invokeTypes: ['normal', 'regenerate', 'swipe', 'continue'] });
    assert.equal(result.interceptorType, 'function', `${hostGlobalName}/${mainApi}`);
    assert.equal(result.abortCalls, 0, `${hostGlobalName}/${mainApi}`);
    assert.equal(result.backendCalls, 0, `${hostGlobalName}/${mainApi}`);
    const recallCalls = result.promptCalls.filter(call => call[0] === 'qqj_v3_recalled_context');
    const clockCalls = result.promptCalls.filter(call => call[0] === 'myknots_story_clock');
    assert.equal(recallCalls.length, 4, `${hostGlobalName}/${mainApi}`);
    for (const call of recallCalls) assert.deepEqual(call, ['qqj_v3_recalled_context', '', 17, 2, false, 29]);
    assert.deepEqual(clockCalls, [['myknots_story_clock', '']], `${hostGlobalName}/${mainApi}`);
  }
});

test('生产 bundle 的 native 与 Luker 入口保地点检索依赖但不独立注入正文地点标注', async () => {
  for (const hostGlobalName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostGlobalName, {
      enabled: true, locationReferenceChat: true, invokeLocationReference: true,
    });
    assert.equal(result.status, 'evaluated', `${hostGlobalName} bundle 应正常启动`);
    const prompt = result.promptCalls.filter(call => call[0] === 'qqj_v3_recalled_context').at(-1);
    assert.ok(prompt, `${hostGlobalName} 实际入口应调用 QQJ 召回槽`);
    assert.doesNotMatch(prompt[1], /东区公寓·卧室|原消息地点标注/u, `${hostGlobalName} 真实提示不再另带正文地点标注`);
    const receipt = result.hostChat[1]?.extra?.qqj_v3_recall_receipt;
    assert.equal(receipt?.schemaVersion, 18, `${hostGlobalName} 应保存新版地点参考回执`);
    assert.equal(receipt.pluginVersion, JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8')).version, `${hostGlobalName} 运行包版本应与发布清单一致`);
    assert.ok(result.chatSaveCalls > 0, `${hostGlobalName} 应通过宿主保存入口持久化回执`);
    assert.equal(receipt.strategyVersion, 'continuity-v34', `${hostGlobalName} 应使用新的普通召回策略`);
    assert.deepEqual(receipt.selectedLocationReferences, [], `${hostGlobalName} 新回执没有独立地点参考`);
    assert.equal(receipt.stages.locationReferenceCount, 0, `${hostGlobalName} 独立标注不占条目名额`);
    assert.equal(receipt.injectionText, prompt[1], `${hostGlobalName} 已保存回执应与实际提示全文一致`);
    assert.match(receipt.locationReferenceDependency, /东区公寓·卧室/u, `${hostGlobalName} 当前设施检索仍使用真实宿主地点依赖`);
    assert.match(result.hostChat[0].mes, /<location>东区公寓·卧室<\/location>/u, `${hostGlobalName} 原消息地点数据不改写`);
  }
});

test('候选 bundle 的 native/Luker 旧回执复用让前情与普通召回共享预算并同步公开快照', async () => {
  const contextSize = 8192;
  const prequelText = Array.from({ length: 160 }, (_, index) =>
    `此前林岚在月台整理旧账，第${index + 1}段记录信件编号与后续约定。`
  ).join('\n');
  const standalonePrequel = selectPrequel({ text: prequelText, contextSize });
  assert.ok(standalonePrequel.injectionText.length > 0, '独立前情选择应产生可比较的格式化片段');
  for (const hostGlobalName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostGlobalName, {
      enabled: true,
      legacyReceiptUi: true,
      legacyReceiptPrequelBudget: { contextSize, text: prequelText },
    });
    assert.equal(result.status, 'evaluated', `${hostGlobalName} bundle应启动`);
    assert.ok(result.historicalReceiptCheck?.restoredReceipt, `${hostGlobalName} 输入应是有效旧签名回执`);
    const measured = result.legacyReceiptPrequelBudgetResult;
    assert.equal(measured?.intercept?.lastRecall?.reusedReceipt, true, `${hostGlobalName} 应复用同一USER的旧回执`);
    assert.equal(measured?.receipt?.schemaVersion, 18, `${hostGlobalName} 不应重写当前回执版本`);
    assert.equal(measured?.receipt?.receiptFingerprint, measured?.initialReceiptFingerprint, `${hostGlobalName} 原回执签名保持不变`);
    const ordinaryInjectionText = measured?.initialReceipt?.injectionText ?? '';
    const budget = recallBudget(contextSize);
    assert.ok(ordinaryInjectionText.length > 0 && ordinaryInjectionText.length <= budget.totalCharacters,
      `${hostGlobalName} 首轮正式普通召回应非空且处于单独额度内`);
    assert.ok(estimateRecallTokens(ordinaryInjectionText) <= budget.totalTokens,
      `${hostGlobalName} 首轮正式普通召回应处于单独token额度内`);
    assert.match(ordinaryInjectionText, /林岚/u, `${hostGlobalName} 正式选择应匹配具名人物`);
    assert.match(ordinaryInjectionText, /archive ledger/iu, `${hostGlobalName} 正式选择应匹配查询主题`);
    assert.ok(ordinaryInjectionText.length + standalonePrequel.injectionText.length > budget.totalCharacters
      || estimateRecallTokens(ordinaryInjectionText) + standalonePrequel.estimatedTokens > budget.totalTokens,
    `${hostGlobalName} 未收紧的正式普通召回与独立前情应至少超出一种共同预算`);
    assert.equal(measured?.receipt?.injectionText, ordinaryInjectionText, `${hostGlobalName} 普通回执原文保持不变`);
    assert.equal(measured?.recallSlot, ordinaryInjectionText, `${hostGlobalName} 实际普通注入槽保留正式回执全文`);
    assert.equal(typeof measured?.prequelSlot, 'string', `${hostGlobalName} 应记录实际前情槽，即使剩余额度不足以注入片段`);
    assert.ok(measured.recallSlot.length + measured.prequelSlot.length <= budget.totalCharacters, `${hostGlobalName} 两槽字符不超共同预算`);
    assert.ok(estimateRecallTokens(measured.recallSlot) + estimateRecallTokens(measured.prequelSlot) <= budget.totalTokens, `${hostGlobalName} 两槽token不超共同预算`);
    assert.equal(measured.promptSnapshot?.recall?.text, measured.recallSlot, `${hostGlobalName} 公开普通召回快照应与注入槽一致`);
    assert.equal(measured.promptSnapshot?.prequel?.text, measured.prequelSlot, `${hostGlobalName} 公开前情快照应与注入槽一致`);
    console.log(`[prequel-budget] ${JSON.stringify({ host: hostGlobalName, ordinaryCharacters: ordinaryInjectionText.length,
      ordinaryTokens: estimateRecallTokens(ordinaryInjectionText), prequelCharacters: measured.prequelSlot.length,
      prequelTokens: estimateRecallTokens(measured.prequelSlot), combinedBudgetCharacters: budget.totalCharacters,
      combinedBudgetTokens: budget.totalTokens, untrimmedPrequelCharacters: standalonePrequel.injectionText.length,
      untrimmedPrequelTokens: standalonePrequel.estimatedTokens, reused: measured.intercept?.lastRecall?.reusedReceipt === true })}`);
  }
});

test('生产 bundle 的 native/Luker 历史reader保留旧回执识别与人物详情但不展示完整原文', async () => {
  for (const hostGlobalName of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(hostGlobalName, { enabled: true, legacyReceiptUi: true });
    assert.equal(result.status, 'evaluated', `${hostGlobalName} bundle 应正常启动`);
    assert.equal(result.initialHistoricalReceiptSchemaVersion, 10, '生产bundle启动前应提供旧schema10原始回执');
    assert.ok(result.historicalReceiptCheck?.restoredReceipt, `${hostGlobalName} 测试夹具必须是默认历史reader可读的旧签名回执`);
    let card;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const message = result.receiptDocument.chat.querySelectorAll('.mes')[1];
      const inlineHost = message?.querySelector('.mes_text')?.querySelector('[data-qqj-inline-host="true"]');
      card = inlineHost?.__qqjInlineCard;
      if (card?.recallUi?.events && card.projection?.rawReceiptAvailable === true) break;
      await new Promise(resolvePromise => setImmediate(resolvePromise));
    }
    assert.ok(card, `${hostGlobalName} 应由实际inline renderer挂载用户楼卡`);
    let publicSnapshot = null;
    // As in isolateBundle, wait for host I/O without starting another read.
    const deadline = performance.now() + 3000;
    do {
      publicSnapshot = result.getPublicSnapshot();
      if (publicSnapshot?.memory?.status === 'ready' && publicSnapshot.memory.syncStatus === 'idle') break;
      await new Promise(resolvePromise => setTimeout(resolvePromise, 5));
    } while (performance.now() < deadline);
    assert.equal(publicSnapshot?.memory?.status, 'ready', `${hostGlobalName} 的已有记忆投影应完成准备`);
    assert.equal(publicSnapshot.memory.syncStatus, 'idle', `${hostGlobalName} 的既有记忆同步应处于空闲状态`);
    await new Promise(resolvePromise => setImmediate(resolvePromise));
    assert.ok(card.projection?.rawReceiptAvailable, `${hostGlobalName} 正式历史reader仍识别签名schema10回执`);
    assert.equal(card.recallUi.events.querySelector('.legacy-receipt'), null, `${hostGlobalName} 正文召回卡不展示完整回执原文`);
    assert.doesNotMatch(card.recallUi.events.textContent, /旧版召回原文：这段文本应按纯文本折叠展示/u);
    const backendCallsBeforeTab = result.backendCalls;
    card.recallUi.peopleTab.click();
    assert.equal(card.recallUi.people.querySelectorAll('.change-entry').length, 0, '人物目录默认不铺开正文');
    card.recallUi.personEntries[0].trigger.click();
    await new Promise(resolvePromise => setImmediate(resolvePromise));
    const changeRows = card.recallUi.people.querySelectorAll('.change-entry');
    assert.equal(changeRows.length, 1, `${hostGlobalName} 人物页应展示旧回执中的变化`);
    assert.match(changeRows[0].textContent, /→ 周宁：仍维持同一约定/u, `${hostGlobalName} 变化行应显示目标名称`);
    assert.doesNotMatch(changeRows[0].textContent, /11111111-1111-4111-8111-111111111112/u, '内部目标ID不展示');
    assert.equal(result.backendCalls, backendCallsBeforeTab, '正文卡页签切换不应发起额外后端请求');
  }
});

async function assertRichCurrentReceiptBundle(hostGlobalName) {
  const result = await isolateBundle(hostGlobalName, {
    enabled: true,
    legacyReceiptUi: true,
    legacyReceiptPrequelBudget: { contextSize: 8192, text: '', richCurrent: true },
  });
  const receipt = result.hostChat[1]?.extra?.qqj_v3_recall_receipt;
  assert.equal(result.status, 'evaluated');
  assert.equal(receipt?.schemaVersion, RECALL_RECEIPT_SCHEMA_VERSION);
  assert.equal(receipt?.strategyVersion, RECALL_STRATEGY_VERSION);
  assert.ok(result.historicalReceiptCheck?.restoredReceipt, '正式历史reader应接受当前runtime封签');
  assert.equal(result.historicalReceiptCheck.selectedStates.length, 26);
  assert.equal(result.historicalReceiptCheck.selectedCseChanges.length, 0);
  assert.equal(result.historicalReceiptCheck.storylines.length, 8);
  assert.equal(result.historicalReceiptCheck.injectionText, receipt.injectionText, '历史reader应恢复封签中的完整注入文本');
  assert.ok(receipt.injectionText.includes('当前状态 26'), '完整注入文本含末项状态内容');
  assert.equal(receipt.selectedLocationReferences.length, 5);
  assert.equal(typeof receipt.qianshiProgress?.text, 'string');

  let card;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const message = result.receiptDocument.chat.querySelectorAll('.mes')[1];
    const inlineHost = message?.querySelector('.mes_text')?.querySelector('[data-qqj-inline-host="true"]');
    card = inlineHost?.__qqjInlineCard;
    if (card?.recallUi?.peopleTab && card.projection?.stateItems?.length === 26) break;
    await new Promise(resolvePromise => setImmediate(resolvePromise));
  }
  assert.ok(card, '实际生产inline renderer应挂载回执楼卡');
  assert.match(receipt.injectionText, /本轮资料范围：已稳定到 AI #70。/u, `${hostGlobalName} 正式formatter应写入资料范围行`);
  assert.equal(card.projection?.protocolRecognized, true, `${hostGlobalName} 生产inline projector应接受范围行`);
  assert.equal(card.projection?.storylineGroups.length, 8, `${hostGlobalName} 生产inline projector应保留全部剧情线`);
  assert.equal(receipt.selectedFloors.length, 1, `${hostGlobalName} 生产封签应保留一个正式格式化的旧事来源楼`);
  assert.equal(card.projection?.historyGroups.length, 1, `${hostGlobalName} 生产inline projector应恢复旧事来源组`);
  assert.equal(card.recallUi.eventEntries.length, 1,
    `${hostGlobalName} 生产楼卡应为选中旧楼渲染可交互事件按钮`);
  card.recallUi.eventEntries[0].trigger.click();
  assert.equal(card.recallUi.events.querySelectorAll('.event-copy').length, 1,
    `${hostGlobalName} 点击旧楼后应展开其原文`);
  assert.equal(card.recallUi.events.querySelector('.event-copy').textContent, '合成旧事：林岚在门口留下钥匙。',
    `${hostGlobalName} 展开的旧事正文应来自正式formatter与签名回执`);
  card.recallUi.peopleTab.click();
  assert.ok(card.recallUi.personEntries.every(entry => entry.detail.hidden), '人物目录默认只显示摘录');
  const currentCopies = card.recallUi.personEntries.flatMap(entry => {
    entry.trigger.click();
    return [...entry.detail.querySelectorAll('.current-copy')].map(node => node.textContent);
  });
  assert.equal(currentCopies.length, 26, '逐人物原位展开可阅读签名回执的全部状态');
  assert.ok(currentCopies.some(text => text.includes('当前状态 26')), '末项状态原文完整');
  assert.equal(card.recallUi.people.querySelectorAll('.change-entry').length, 0,
    '本离线选材夹具没有CSE变化');
  assert.equal(card.projection.qianshiProgressText, '本轮千事进度：离线合同样本。',
    '千事进度仍由正式历史reader投影');
  assert.equal(card.recallUi.events.querySelector('.qianshi-progress'), null,
    '正文事页不显示独立千事进度');
  assert.equal(card.projection.timeReferenceItems.length, 0);
  assert.equal(card.recallUi.events.querySelector('.time-reference'), null,
    '正文事页不显示独立时间参考');
  assert.equal(receipt.selectedLocationReferences.length, 5,
    '地点参照仍保留在正式签名回执中');
  assert.equal(card.projection.locationReferenceItems.length, 5,
    '地点参照仍由正式历史reader投影');
  assert.equal(card.recallUi.objectsTab.textContent, '物');
  const backendCallsBeforeObjects = result.backendCalls;
  card.recallUi.objectsTab.click();
  const objectTexts = card.recallUi.objectEntries.map(entry => {
    entry.trigger.click();
    return entry.detail ? entry.detail.querySelector('.object-copy').textContent : entry.trigger.querySelector('.recall-entry-title').textContent;
  });
  assert.ok(objectTexts.includes(card.projection.qianshiProgressText), '正式封签千事正文可从物目录完整阅读');
  assert.ok(receipt.selectedLocationReferences.every(reference => objectTexts.includes(reference.text)), '五条当时原消息地点参照完整可读');
  assert.equal(card.projection.objectCount, objectTexts.length, '生产统计与实际可阅读条目一致');
  assert.equal(result.backendCalls, backendCallsBeforeObjects, '物目录点击不发额外后端请求');
  assert.doesNotMatch(card.recallUi.events.textContent, /本轮原消息地点参照|合成地点参照/u,
    '正文事页不显示地点参照抽屉或其原文');
  assert.equal(card.projection.qianshiProgressText, '本轮千事进度：离线合同样本。');
  assert.equal(card.recallUi.events.querySelector('.qianshi-progress'), null,
    '正文事页不显示独立千事进度');
  assert.equal(card.recallUi.events.querySelector('.time-reference'), null,
    '正文事页不显示时间参考抽屉');
}

for (const hostGlobalName of ['SillyTavern', 'Luker']) {
  test(`${hostGlobalName} 当前策略的丰富有效回执经正式封签和历史reader后进入生产楼卡页签`,
    () => assertRichCurrentReceiptBundle(hostGlobalName));
}


test('有效别名：实际bundle原生和Luker读取已存人工全集，不回灌自动旧称', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, locationReferenceChat: true, manualAliases: true });
    assert.equal(result.status, 'evaluated');
    const person = result.effectivePeople.people.items.find(person => person.entityDisplayName === '合成人物');
    assert.ok(person); assert.deepEqual(person.aliases, ['人工新称']);
    assert.equal(person.profile.aliases, '人工新称');
    assert.ok(person.profile.manualFields.includes('aliases'));
  }
});


test('消息JSON：index实际capture回调保宿主可保存消息且不清洗live字段', async () => {
  const source = await readFile(resolve(root, 'index.js'), 'utf8');
  const start = source.indexOf('captureTaskInputs: ({ raw, host, observeOnly');
  const callback = source.slice(start + 'captureTaskInputs: '.length, source.indexOf('\n} });', start) + 2);
  const capture = Function('cloneHostJsonMetadata', 'captureTargetChatCoordinates', `return (${callback});`)(cloneHostJsonMetadata, () => ({ hostChatId: 'captured' }));
  const transient = () => 'live';
  const raw = { chat: [{ mes: '正文', swipes: ['正文'], swipe_id: 0, extra: { transient, other: ['保留'], qianqianjie: { keep: true } } }], chatMetadata: {} };
  const result = capture({ raw, host: { hostChatId: 'captured' } });
  assert.deepEqual(result.chat, JSON.parse(JSON.stringify(raw.chat)));
  assert.equal(raw.chat[0].extra.transient, transient);
  raw.chat[0].extra.invalid = 1n;
  assert.throws(() => capture({ raw, host: { hostChatId: 'captured' } }), TypeError);
});

test('可选时间戳：实际refresh封装失败仍启动核心，所有停止先触发再各自结算', async t => {
  const source = await readFile(resolve(root, 'index.js'), 'utf8');
  const clock = source.slice(source.indexOf('const refreshStoryClock ='), source.indexOf('globalThis.addEventListener?.(STORY_CLOCK_COORDINATION_EVENT'));
  const toggle = source.slice(source.indexOf('const setAllEnabled ='), source.indexOf('const pluginUpdates ='));
  for (const failure of ['clock', 'sync-stop', 'pending-stop']) await t.test(failure, async () => {
    const calls = []; let release;
    const stop = name => () => { calls.push(name); if (name === 'time' && failure === 'sync-stop') throw new Error('stop failed'); if (name === 'time' && failure === 'pending-stop') return new Promise(resolve => { release = resolve; }); return name; };
    const ctx = createContext({ console: { warn() {} }, globalThis: {}, pluginLifecycleFailureRevision: 0,
      ttTiming: { bind(enabled) { assert.equal(enabled, false); } },
      projectStoryClockStatus() { calls.push('clock'); if (failure === 'clock') throw new Error('clock failed'); }, announceStoryClockChange() {},
      checkpoints: { dispose: stop('checkpoints') },
      inlineRenderer: { setEnabled: stop('inline') }, autoHideController: { stop: stop('hide') }, timeRuntime: { stop: stop('time') },
      peopleWorkspaceRuntime: { setEnabled: stop('people') }, v3RecallRuntime: { setEnabled: stop('recall') }, v3MemoryRuntime: { setEnabled: stop('memory') },
      lifecycle: { setEnabled: stop('lifecycle') }, clearPluginLifecycleFailureIfUnchanged() {},
    });
    runInContext(`${clock}\n${toggle}\nglobalThis.toggle = setAllEnabled;`, ctx);
    const task = ctx.globalThis.toggle(false);
    const observed = task.catch(() => null);
    await Promise.resolve();
    const beforeRelease = [...calls];
    if (failure === 'pending-stop') release?.();
    await observed;
    assert.deepEqual(beforeRelease.filter(name => name !== 'clock'), ['checkpoints', 'inline', 'hide', 'time', 'people', 'recall', 'memory', 'lifecycle']);
    assert.equal(await task, 'memory');
  });
});

test('可选时间戳：实际bundle setter失败仍注册APP_READY并读取核心身份', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, fileOwnedIdentity: true, clockSetterFailure: true });
    assert.equal(result.eventRegistrations.get('app-ready'), 1);
    assert.equal(result.getPublicSnapshot().status, 'ready');
  }
});


test('消息JSON：实际bundle原生与Luker临时函数字段不阻新卡身份，live字段保留', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const result = await isolateBundle(host, { enabled: true, initializeWithoutSubtle: true, withoutQqjIdentity: true,
      messagesWithUncloneableField: true, allowIdentityWrites: true });
    assert.equal(result.getPublicSnapshot().status, 'ready');
    assert.equal(typeof result.hostChat[0].extra.transient, 'function');
    assert.equal(result.hostFile.chat[0].extra?.transient, undefined);
    assert.equal(result.hostFile.chat[0].mes, result.hostChat[0].mes);
    assert.equal(result.fetchRequests.some(request => /generate|completion|embedding/iu.test(request.url)), false);
  }
});


test('分包构建逐文件保mtime、素材先于入口且失败不提前替换旧入口', async t => {
  const { writeBuildOutputs, resolveOutputDirectory } = await import('../tools/build.mjs');
  assert.equal(resolveOutputDirectory(), resolve(root, 'dist'));
  assert.throws(() => resolveOutputDirectory(root));
  assert.throws(() => resolveOutputDirectory(dirname(root)));
  assert.throws(() => resolveOutputDirectory(resolve(root, 'src')));
  const directory = await mkdtemp(resolve(tmpdir(), 'qqj-build-publish-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const material = { type: 'chunk', fileName: 'qianchuang-static-unchanged.js', code: 'static-original', isEntry: false };
  const entry = { type: 'chunk', fileName: 'qqj-app.js', code: 'entry-original', isEntry: true };
  await writeFile(resolve(directory, 'old-in-use.js'), 'old-page-resource');
  assert.deepEqual((await writeBuildOutputs([entry, material], directory)).written, [material.fileName, entry.fileName]);
  const oldTime = new Date('2020-01-02T03:04:05Z');
  for (const file of [entry, material]) await utimes(resolve(directory, file.fileName), oldTime, oldTime);
  const before = await stat(resolve(directory, material.fileName));
  assert.deepEqual((await writeBuildOutputs([entry, material], directory)).written, []);
  assert.equal((await stat(resolve(directory, entry.fileName))).mtimeMs, oldTime.getTime());
  const changed = await writeBuildOutputs([{ ...entry, code: 'entry-changed' }, material], directory);
  assert.deepEqual(changed.written, [entry.fileName]);
  const after = await stat(resolve(directory, material.fileName));
  assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(after.ino, before.ino);
  assert.equal(await readFile(resolve(directory, 'old-in-use.js'), 'utf8'), 'old-page-resource');
  await assert.rejects(writeBuildOutputs([{ ...entry, fileName: '../escape.js' }], directory));
  await mkdir(resolve(directory, 'qianchuang-static-blocked.js'));
  await assert.rejects(writeBuildOutputs([{ ...entry, code: 'must-not-publish' }, { ...material, fileName: 'qianchuang-static-blocked.js' }], directory));
  assert.equal(await readFile(resolve(directory, entry.fileName), 'utf8'), 'entry-changed');
  const nextMaterial = { ...material, fileName: 'qianchuang-static-new-content.js', code: 'static-changed' };
  assert.deepEqual((await writeBuildOutputs([{ ...entry, code: 'entry-next' }, nextMaterial], directory)).written, [nextMaterial.fileName, entry.fileName]);
  assert.equal(await readFile(resolve(directory, nextMaterial.fileName), 'utf8'), 'static-changed');
  assert.equal(await readFile(resolve(directory, material.fileName), 'utf8'), 'static-original');
});

test('分包原构建重复执行保素材属性，仅提示词变化只写核心且素材名和完整SHA稳定', async t => {
  const { buildPlugin, writeBuildOutputs } = await import('../tools/build.mjs');
  const entryPath = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, 'dist/qqj-app.js'));
  const modules = await readProductionModules(entryPath);
  assert.equal(modules.size, 2);
  const materialPath = [...modules.keys()].find(path => path !== entryPath);
  const directory = await mkdtemp(resolve(tmpdir(), 'qqj-build-stable-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  await writeBuildOutputs([...modules].map(([path, value]) => ({ type: 'chunk', fileName: basename(path), code: value.source, isEntry: path === entryPath })), directory);
  const oldTime = new Date('2020-02-03T04:05:06Z');
  for (const path of modules.keys()) await utimes(resolve(directory, basename(path)), oldTime, oldTime);
  const before = await stat(resolve(directory, basename(materialPath)));
  const repeated = await buildPlugin({ outDir: directory });
  assert.deepEqual(repeated.written, [], '相同输入的正常npm build底层必须不改文件');
  const changed = await buildPlugin({ outDir: directory, plugins: [{ name: 'offline-prompt-change', transform(code, id) {
    if (id.endsWith('/src/v3/cse-engine.js')) return code.replace('qqj-v3-cse-prompt-58', 'qqj-v3-cse-prompt-58-offline-cache-probe');
  } }] });
  assert.deepEqual(changed.written, ['qqj-app.js']);
  const after = await stat(resolve(directory, basename(materialPath)));
  assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(after.ino, before.ino);
  assert.equal(createHash('sha256').update(await readFile(resolve(directory, basename(materialPath)))).digest('hex'), modules.get(materialPath).sha256);
  assert.notEqual(createHash('sha256').update(await readFile(resolve(directory, 'qqj-app.js'))).digest('hex'), modules.get(entryPath).sha256);
});

test('分包主入口和稳定素材同层URL保持SVG按需相对读取', async () => {
  const { createGenericMapLoader } = await import('../src/ui/qianchuang-map-loader.js');
  const { createCityMapLoader } = await import('../src/ui/qianchuang-city-maps.js');
  const entryPath = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, 'dist/qqj-app.js'));
  const modules = await readProductionModules(entryPath);
  for (const file of modules.keys()) {
    const moduleUrl = 'https://offline.invalid/scripts/extensions/third-party/Renamed/dist/' + basename(file), calls = [];
    const options = { moduleUrl, fetchImpl: async url => { calls.push(String(url)); return { ok: true, text: async () => '<svg></svg>' }; } };
    const generic = createGenericMapLoader(options), city = createCityMapLoader(options);
    assert.equal(calls.length, 0, '创建loader不提前下载SVG');
    await generic('campus-compact'); await city('seoul');
    assert.ok(calls.some(url => url.startsWith('https://offline.invalid/scripts/extensions/third-party/Renamed/assets/maps-library/campus-compact.svg?v=')));
    assert.ok(calls.some(url => url.startsWith('https://offline.invalid/scripts/extensions/third-party/Renamed/assets/maps-real/seoul.svg?v=')));
  }
});


test('最终bundle原生和Luker冷读临时语义实体，公开人物仍完整可用且不补调摘要', async () => {
 for(const host of ['SillyTavern','Luker']){
  const result=await isolateBundle(host,{enabled:true,locationReferenceChat:true,temporaryPeople:true});
  assert.equal(result.status,'evaluated');
  const person=result.effectivePeople.people.items.find(p=>p.entityDisplayName==='戴斗笠的人');
  assert.ok(person,'显示收起不删除公共人物候选');assert.equal(person.selected,false);
  assert.equal(result.backendWriteCalls,0,'冷读新标记不重写图或补做摘要');
  assert.equal(result.numericRecallCalls,0);
 }
});
