import { reviewedCsePacket } from './reviewed-cse-packet.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createHostAdapter } from '../../src/v3/host-adapter.js';
import { createFoundationStore } from '../../src/v3/foundation-store.js';
import { createFoundationRuntime } from '../../src/v3/foundation-runtime.js';
import { RECALL_RECEIPT_SCHEMA_VERSION, RECALL_STRATEGY_VERSION, projectHistoricalRecallReceipt } from '../../src/v3/recall-runtime.js';
import { createV3RecallRuntime } from '../../src/v3/recall-runtime.js';
import { compileCseResponse } from '../../src/v3/cse-engine.js';
import { formatRecallInjection, selectRecall } from '../../src/v3/recall-selector.js';
import { createV3MemoryRuntime } from '../../src/v3/memory-runtime.js';
import { createPeopleWorkspaceStore, createPeopleWorkspaceRuntime } from '../../src/v3/people-workspace.js';
import { readRecallSource } from '../../src/v3/recall-source.js';
import { sanitizeMemoryContent } from '../../src/memory-content-sanitizer.js';
import { createTauriBackendFetch } from '../../src/tauri-backend.js';
import { localForageHarness } from './indexeddb-harness.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = resolve(process.env.QQJ_TEST_MANIFEST ?? resolve(root, 'manifest.json'));
async function readProductionModules(entryPath) {
  const modules = new Map(), directory = dirname(entryPath);
  async function visit(path) {
    if (modules.has(path)) return;
    const source = await readFile(path, 'utf8');
    const parsed = new SourceTextModule(source, { identifier: pathToFileURL(path).href });
    const staticImports = parsed.moduleRequests?.map(item => item.specifier) ?? parsed.dependencySpecifiers;
    const dynamicImports = [...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu)].map(match => match[1]);
    const imports = [...new Set([...staticImports, ...dynamicImports])];
    modules.set(path, { source, imports, staticImports, dynamicImports, sha256: createHash('sha256').update(source).digest('hex') });
    for (const specifier of imports.filter(value => value.startsWith('.'))) {
      const target = resolve(dirname(path), specifier.split(/[?#]/u, 1)[0]);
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

async function isolateBundle(hostGlobalName, { enabled = false, manualAliases = false, temporaryPeople = false, wrapperSeed = null, coreCacheEnabled, withExistingPanel = false, legacyReceiptUi = false, legacyReceiptPrequelBudget = null, mainApi = 'openai', invokeTypes = [], invokeLocationReference = false, locationReferenceChat = false, initializeWithoutSubtle = false, allowIdentityWrites = false, unstableAi0 = false, withoutQqjIdentity = false, numericCse = null, recallInterrupt = false, recallOverlap = null, recallExcludedEdit = false, emptyCoreUser = null, verifyRecallAttributePrompt = false, fileOwnedIdentity = false, tauri = false, tauriManaged = false, omitUserAvatar = false, privateDiagnostics = false, startupBindFailure = false, metadataWithUncloneableField = false, metadataProxy = false, firstIdentityChat = null, realtimeIdentityRecovery = false, nativeBranch = null, clockSetterFailure = false, messagesWithUncloneableField = false, probeTtTrashStudio = false } = {}) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const bundlePath = process.env.QQJ_TEST_BUNDLE ? resolve(process.env.QQJ_TEST_BUNDLE) : resolve(root, manifest.js.split('?')[0]);
  const seededSettings = wrapperSeed ? structuredClone(wrapperSeed) : { qianqianjie: {}, 'schedule-planner': {} };
  if (realtimeIdentityRecovery) Object.assign(seededSettings.qianqianjie, { apiUrl: 'https://realtime-fixture.invalid/v1', apiKey: 'synthetic-only', apiModel: 'mock', storageAutoCleanupEnabled: false });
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
  let chatSaveCalls = 0, identityConflict = realtimeIdentityRecovery, realtimeSummaryCalls = 0;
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
    characterId: 0, groupId: null, chatId: realtimeIdentityRecovery ? '' : 'host-chat', characters: [{ avatar: 'char.png', name: '角色' }], userAvatar: 'me.png',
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
    getRequestHeaders: () => ({}), eventTypes: { APP_READY: 'app-ready', CHAT_CHANGED: 'chat', PERSONA_CHANGED: 'persona', MESSAGE_EDITED: 'edited', ...(realtimeIdentityRecovery ? { MESSAGE_SENT: 'sent', MESSAGE_RECEIVED: 'received', MESSAGE_SWIPED: 'swiped' } : {}), ...(recallOverlap ? { GENERATION_STARTED: 'started', GENERATION_AFTER_COMMANDS: 'after-commands', GENERATION_ENDED: 'ended', GENERATION_STOPPED: 'stopped' } : {}) },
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
  const receiptDocument = legacyReceiptUi || numericCse || tauriManaged ? new ReceiptUiDocument(hostChat) : null;
  const documentRef = receiptDocument ?? (withExistingPanel ? {
    body: { append() {} }, head: { append(...nodes) { styleAppendCalls += nodes.length; } },
    getElementById: id => id === 'qqj-panel-host' ? existingPanel : null,
    querySelectorAll: selector => selector === '.mes[mesid]' ? [message] : [],
    createElement: tag => ({ tag, dataset: {}, style: {}, children: [], append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = [...nodes]; }, addEventListener() {}, querySelector: () => null }),
  } : undefined);
  if (omitUserAvatar) {
    delete host.userAvatar;
    host.personaId = 'semantic-persona-id';
  }
  let managedParticipant, managedUnregister;
  const mountedDisposers = [];
  const chatSurface = tauriManaged ? {
    isManagedOwnershipRequired: () => true,
    registerParticipant(participant) {
      assert.equal(participant.protocolVersion, 1);
      managedParticipant = participant;
      return { dispose: () => { managedParticipant = null; } };
    },
  } : null;
  const context = createContext({
    ...(tauri ? { __TAURITAVERN__: { ready: Promise.resolve(), api: { extension: { store: ttStore }, ...(chatSurface ? { chatSurface } : {}) } },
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
      if (realtimeIdentityRecovery && String(url) === '/api/backends/chat-completions/generate') {
        const request = JSON.parse(options.body);
        const taskMessage = request.messages.find(message => message.role === 'user');
        const task = JSON.parse(taskMessage.content).task;
        let packet;
        if (task === 'understandCharacterStateAfterFloor') packet = reviewedCsePacket({ taskMessages: [taskMessage] });
        else {
          assert.equal(task, 'extractFloorSemantics');
          realtimeSummaryCalls++;
          packet = { summary: '实际入口模拟新楼摘要。' };
        }
        return { ok: true, status: 200, async json() { return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(packet) } }] }; } };
      }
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
        if (realtimeIdentityRecovery) {
          assert.equal(body.force, false);
          if (identityConflict) return { ok: false, status: 409, async json() { return { error: 'integrity' }; } };
        }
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
        if (backendRecords.size > 0 || realtimeIdentityRecovery) {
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
      if (initializeWithoutSubtle || locationReferenceChat || legacyReceiptUi || fileOwnedIdentity || nativeBranch || realtimeIdentityRecovery) {
        if (options.method === 'PUT' && (nativeBranch || realtimeIdentityRecovery || allowIdentityWrites && String(url).includes('/chat-identity-bindings/'))) {
          const body = JSON.parse(options.body), previous = backendRecords.get(String(url));
          assert.equal(body.expectedRevision, previous?.revision ?? 0, '实际dist写入遵守原目标记录CAS');
          const record = { revision: body.expectedRevision + 1, data: body.data };
          backendRecords.set(String(url), record);
          return { ok: true, status: 200, async json() { return nativeBranch || realtimeIdentityRecovery ? vmJson(record) : structuredClone(record); } };
        }
        const record = backendRecords.get(String(url));
        return record
          ? { ok: true, status: 200, async json() { return locationReferenceChat || legacyReceiptUi || fileOwnedIdentity || nativeBranch || realtimeIdentityRecovery ? vmJson(record) : structuredClone(record); } }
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
  if (nativeBranch || realtimeIdentityRecovery) runInContext('globalThis.structuredClone = value => JSON.parse(JSON.stringify(value))', context);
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
    else module = new SourceTextModule(await readFile(path, 'utf8'), { context, identifier,
      initializeImportMeta(meta) { meta.url = 'https://offline.invalid/scripts/extensions/third-party/' + (privateDiagnostics ? 'ST-QianQianJie' : 'ST-MyriadKnots') + '/dist/' + basename(path); },
    });
    cache.set(identifier, module);
    return module;
  }
  const entryPath = process.env.QQJ_TEST_BUNDLE ? resolve(process.env.QQJ_TEST_BUNDLE) : bundlePath;
  const entry = await load(pathToFileURL(entryPath).href);
  await entry.link((specifier, referencing) => load(new URL(specifier, referencing.identifier).href));
  await entry.evaluate();
  if (tauriManaged) {
    managedUnregister = entry.namespace[manifest.hooks.chatSurface]();
    assert.equal(typeof managedUnregister, 'function');
    assert.ok(managedParticipant);
    for (const [mesid, element] of receiptDocument.chat.querySelectorAll('.mes').entries()) {
      const content = element.querySelector('.mes_text');
      mountedDisposers.push(managedParticipant.didMount({ mesid, element }));
      mountedDisposers.push(managedParticipant.didCommitContent({ mesid, element, content }));
    }
  }
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  if (realtimeIdentityRecovery) {
    const emit = async (name, ...args) => { for (const listener of eventHandlers.get(name) ?? []) await listener(...args); };
    const wait = async (predicate, message) => {
      for (let attempt = 0; attempt < 1000 && !predicate(); attempt++) await new Promise(resolve => setTimeout(resolve, 2));
      assert.ok(predicate(), `${message} ${JSON.stringify({ status: context.qqj_v3_public_bridge_v1?.getSnapshot?.(), realtimeSummaryCalls, chatSaveCalls, startupWarnings: startupWarnings.map(args => args.map(value => value?.code ?? value?.message ?? String(value))), backendDataRequestPaths, backendRecords: [...backendRecords.values()].map(record => ({ type: record.data?.recordType, diagnostics: record.data?.diagnostics, phase: record.data?.phase })) })}`);
    };
    host.chatId = 'host-chat';
    await emit('chat', host.chatId);
    await wait(() => startupWarnings.some(args => args[1]?.code === 'V3_TARGET_CHAT_CHANGED'), '首次固定文件保存冲突');
    const opening = host.chat[0]; opening.swipes = [opening.mes, '另一个开场']; opening.swipe_id = 1; opening.mes = opening.swipes[1];
    hostFile.chat = structuredClone(host.chat); await emit('swiped', 0);
    await emit('received', 0, 'first_message');
    assert.equal(chatSaveCalls, 1, '空开场事件不消耗恢复机会');
    identityConflict = false;
    for (let i = 0; i < 2; i++) {
      host.chat.push({ is_user: true, is_system: false, mes: `确认${i}`, send_date: `confirm-${i}` });
      hostFile.chat = structuredClone(host.chat); await emit('sent', host.chat.length - 1);
      host.chat.push({ is_user: false, is_system: false, mes: `回复${i}` });
      hostFile.chat = structuredClone(host.chat); await emit('received', host.chat.length - 1);
    }
    await wait(() => realtimeSummaryCalls === 2 && [...backendRecords.values()].filter(record => record.data?.recordType === 'floorMemory').length === 2,
      '实际 bundle 应自动摘要已观察的两楼');
    await wait(() => {
      const root = [...backendRecords.values()].find(record => record.data?.recordType === 'root')?.data;
      return Boolean(root && [...backendRecords.values()].some(record => record.data?.id === root.headCheckpointId && record.data.producedRefs?.floorMemories?.length === 2));
    }, '实际 bundle 应将两楼写入正式根');
  }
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
    const message = documentRef.createElement('div');
    if (legacyReceiptPrequelBudget.liveContextSize) {
      context.toastr = { warning(text) {
        message.textContent = text;
        return [{ querySelector: selector => selector === '.toast-message' ? message : null }];
      } };
    }
    const intercept = await context.qqj_v3_recall_interceptor(hostChat, legacyReceiptPrequelBudget.liveContextSize ?? legacyReceiptPrequelBudget.contextSize, () => { abortCalls += 1; }, 'regenerate');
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
      warning: message,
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
  return { status: entry.status,
    releaseManaged() { for (const dispose of mountedDisposers.reverse()) dispose?.(); managedUnregister?.(); },
    realtimeSummaryCalls, overlapResult, mainDispatches, streamReads, numericRecallCalls, seedCseCalls: readyRecords?.numericCseCalls ?? 0, ttRootChecks, ttMaxWritesInFlight, fetchRequests, branchSource, hostFile: nativeJson(hostFile), effectivePeople: nativeJson(effectivePeople), wrapperSettings: nativeJson(seededSettings['schedule-planner'].bodyWrappers), get backendCalls() { return backendCalls; }, backendHealthCalls, backendDataCalls, backendDataRequestPaths, chatReadCalls, backendTrashGcPostCalls, backendWriteCalls, saveMetadataCalls, chatSaveCalls, finalQqjMetadata: host.chatMetadata.qianqianjie ? { ...host.chatMetadata.qianqianjie } : null, hostChat, documentRef, receiptDocument, initialHistoricalReceiptSchemaVersion, historicalReceiptCheck, localForageCreateCalls, backendRecords, ttRecords, ttReadKeys, privateRecords, hostShaCalls, hostShaInputs, ai0BodyReadCount: ai0BodyReads - initialAi0BodyReads, eventRegistrations, startupWarnings, mesAppendCalls, message, styleAppendCalls, observerInstances, interceptorType: typeof context.qqj_v3_recall_interceptor, publicBridgeType: typeof context.qqj_v3_public_bridge_v1, studioBlocker, getPublicSnapshot: () => context.qqj_v3_public_bridge_v1?.getSnapshot?.() ?? null, publicBridgeReadStatus, publicBridgeSnapshotType, publicBridgeSnapshotStatus, publicBridgePromptSnapshotType, publicBridgePromptSnapshotStatus, promptCalls, locationReferenceResult, emptyCoreUserResult, legacyReceiptPrequelBudgetResult, abortCalls };
}

export { root, manifestPath, readProductionModules, readyFoundationRecords, publicMapCatalogUrls, isPublicMapCatalogUrl, nativeJson, isolateBundle };
