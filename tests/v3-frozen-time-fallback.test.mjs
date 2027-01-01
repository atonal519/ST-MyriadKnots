import test from 'node:test';
import assert from 'node:assert/strict';
import { createTtTiming } from '../src/tt-timing.js';
import { describeTiming } from '../src/tt-first-send.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createV3MemoryRuntime } from '../src/v3/memory-runtime.js';
import { createMigrationDescriptor, MIGRATION_ALIAS_KEY } from '../src/v3/migration-prefix.js';
import { createV3FoundationView } from '../src/ui/v3-foundation-view.js';
import { projectInlineMemoryFloor } from '../src/ui/inline-projection.js';

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GENERATION = '22222222-2222-4222-8222-222222222222';
const OLD_TIME = '2026年8月3日 09:10';
const LIVE_TIME = '2026年10月15日 14:20';
const FROZEN_ID = '33333333-3333-4333-8333-333333333333';
const LIVE_ID = '44444444-4444-4444-8444-444444444444';

class ViewNode {
  constructor(tag, documentRef) {
    this.tag = tag; this.documentRef = documentRef; this.children = []; this.listeners = {}; this.textContent = '';
    this.className = ''; this.disabled = false; this.value = ''; this.open = false; this.attributes = {};
  }
  append(...nodes) { for (const node of nodes) { this.children.push(node); if (node instanceof ViewNode) node.parentNode = this; } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(name, handler) { (this.listeners[name] ??= []).push(handler); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  fire(name, event = {}) { let result; for (const handler of this.listeners[name] ?? []) result = handler({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {}, ...event }); return result; }
  click() { return this.fire('click'); }
  focus() { this.documentRef.activeElement = this; }
  closest(selector) { for (let node = this; node; node = node.parentNode) if (selector.startsWith('.') && node.className.split(' ').includes(selector.slice(1))) return node; return null; }
  getBoundingClientRect() { return { top: 0, bottom: 100, height: 100 }; }
  descendants() { return this.children.flatMap(child => child instanceof ViewNode ? [child, ...child.descendants()] : []); }
  querySelector(selector) {
    const nodes = this.descendants();
    if (selector.startsWith('.')) return nodes.find(node => node.className.split(' ').includes(selector.slice(1))) ?? null;
    const attribute = selector.match(/^\[([^=]+)="([^"]*)"\]$/);
    return attribute ? nodes.find(node => node.attributes[attribute[1]] === attribute[2]) ?? null : null;
  }
}

const flatten = node => [node, ...(node.children ?? []).flatMap(flatten)];
const documentHarness = () => ({ activeElement: null, createElement(tag) { return new ViewNode(tag, this); } });
const assistant = mes => ({ is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0 });
const user = mes => ({ is_user: true, is_system: false, mes });
const fingerprint = char => `sha256:${char.repeat(64)}`;

function fixture({ host = 'SillyTavern', storyCalendarProvider, ttTiming, frozenContent = `<StatusBar>当前状态：${OLD_TIME}</StatusBar>旧档正文`,
  frozenChronology = [], frozenTimeEdited = false, liveMessage = `<StatusBar>当前状态：${LIVE_TIME}</StatusBar>当前正文`, referenceTags = '', rebound = false,
  migration = true, factory = createV3MemoryRuntime, identityProjectionProvider = null,
  firstCurrentMessage = `<StatusBar>当前状态：${LIVE_TIME}</StatusBar>当前聊天首楼` } = {}) {
  const context = { chatId: 'host-chat', chatMetadata: { qianqianjie: { schemaVersion: 1, chatId: CHAT } },
    name1: '用户', personaId: 'persona', characters: [{ avatar: 'character.png' }], userAvatar: 'persona.png',
    chat: [user('开始'), assistant(firstCurrentMessage), user('继续'), assistant(liveMessage)] };
  if (rebound) context.chat[3].extra = { qianqianjie_floor: { schemaVersion: 1, chatId: CHAT, floorId: LIVE_ID } };
  const globalRef = host === 'Luker' ? { Luker: { getContext: () => context } } : { SillyTavern: { getContext: () => context } };
  const hostAdapter = createHostAdapter({ globalRef });
  const floors = [
    { id: FROZEN_ID, chatId: CHAT, narrativeGeneration: GENERATION, assistantSeq: 1, predecessorFloorId: null,
      hostLocator: { messageIndex: 1, swipeId: 0, selectedSwipeIndex: 0 },
      content: { canonicalContent: frozenContent, canonicalFingerprint: fingerprint('a'), rawFingerprint: fingerprint('b'), sanitizerFingerprint: fingerprint('c'), formatVersion: 1 },
      stability: { status: 'stable', stabilizedAt: '2026-10-15T00:00:00.000Z', stabilizedBy: 'manual' }, recordStatus: 'active' },
    { id: LIVE_ID, chatId: CHAT, narrativeGeneration: GENERATION, assistantSeq: 2, predecessorFloorId: FROZEN_ID,
      hostLocator: { messageIndex: rebound ? 2 : 3, swipeId: 0, selectedSwipeIndex: 0 },
      content: { canonicalContent: '当前正文', canonicalFingerprint: fingerprint('d'), rawFingerprint: fingerprint('e'), sanitizerFingerprint: fingerprint('f'), formatVersion: 1 },
      stability: { status: 'stable', stabilizedAt: '2026-10-15T00:00:00.000Z', stabilizedBy: 'manual' }, recordStatus: 'active' },
  ];
  const memories = floors.map((floor, index) => ({ id: `memory-${index}`, floorId: floor.id, chatId: CHAT,
    recordStatus: 'active', sourceFloorIds: [floor.id], summary: { effectiveSource: 'ai', aiText: '短摘要', userText: null },
    chronology: index === 0 ? frozenChronology : [], locations: [], participants: [], extractorVersion: 'offline' }));
  const reachable = { status: 'ready', rootRevision: 1,
    root: { chatId: CHAT, narrativeGeneration: GENERATION, headCheckpointId: '55555555-5555-4555-8555-555555555555',
      baselineId: null, sourceSnapshotFingerprint: fingerprint('7'), status: 'ready', capabilities: { cseReady: false },
      indexManifest: { floor: [], entity: [], event: [], claim: [], knowledge: [], episode: [], thread: [], state: [], anchor: [], reverseRef: [] },
      activeStateRefs: [], activeThreadRefs: [], stableBoundary: { assistantSeq: 2, floorId: LIVE_ID, canonicalFingerprint: floors[1].content.canonicalFingerprint } },
    checkpoint: { producedRefs: {} }, migrationDescriptor: null, floors, floorMemories: memories,
    run: frozenTimeEdited ? { diagnostics: { floorProvenance: { [FROZEN_ID]: { timeEdited: true } } } } : null,
    entities: [], stateDeltas: [], currentStates: [], baseline: null };
  const frozenPrefix = { ...reachable, floors: [floors[0]], floorMemories: [memories[0]] };
  reachable.migrationDescriptor = migration ? createMigrationDescriptor({ id: '66666666-6666-4666-8666-666666666666', chatId: CHAT,
    source: { chatId: '77777777-7777-4777-8777-777777777777', hostChatId: 'old-host-chat', characterLocator: 'old-character.png',
      personaLocator: 'old-persona.png', narrativeGeneration: GENERATION, headCheckpointId: '88888888-8888-4888-8888-888888888888',
      sourceSnapshotFingerprint: fingerprint('8'), rootRevision: 1 }, reachable: frozenPrefix,
    recordRefs: { floors: [FROZEN_ID], floorMemories: [memories[0].id], entities: [], baselineId: null, stateDeltas: [],
      currentStateIds: [], indexKeys: [], timeBatchIds: [], vectorShardIds: [], peopleWorkspaceId: null, peopleSnapshotIds: [] },
    createdAt: '2026-10-15T00:00:00.000Z' }) : null;
  if (migration) reachable.run = null;
  const foundationState = { status: 'ready', foundationStatus: 'ready', pluginEnabled: true, chatId: CHAT,
    pending: null, canInitialize: false, inspectedStableCount: 1, stableCount: 1, lastError: null };
  const foundationRuntime = { start() {}, setEnabled() {}, bind() {}, getState: () => foundationState, getReachable: () => reachable,
    inspect: async () => ({ ...foundationState, status: 'ready' }), refreshStatus: async () => foundationState, confirmLatest: async () => foundationState };
  const calls = { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 };
  const store = { readReachable: async () => reachable, readRecord: async () => null,
    async putRecord() { calls.putRecord++; throw new Error('unexpected record write'); },
    async commitRoot() { calls.commitRoot++; throw new Error('unexpected root write'); }, recordKey: () => 'probe', invalidate: async () => {} };
  const runtime = factory({ foundationRuntime, store, hostAdapter, storyCalendarProvider, ttTiming,
    identityProjectionProvider, placeWorkspaceStore: identityProjectionProvider ? {} : null,
    async generateAnalysisTask() { calls.generateAnalysisTask++; throw new Error('unexpected model request'); },
    async generateUtilityTask() { calls.generateUtilityTask++; throw new Error('unexpected model request'); },
    automationSettings: () => ({ enabled: false }), storyClockReferenceTags: () => typeof referenceTags === 'function' ? referenceTags() : referenceTags });
  return { runtime, hostAdapter, context, reachable, calls, foundationState, foundationRuntime };
}

async function project(h, floorId = FROZEN_ID) {
  await h.runtime.refreshStatus();
  assert.deepEqual(h.calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
  const state = h.runtime.getState();
  const floor = state.floors.find(item => item.floorId === floorId);
  // Inline projection represents the current chat only; frozen source floors are
  // shown by the management view and must not be projected at their old locator.
  const liveFloor = state.floors.find(item => item.floorId === LIVE_ID);
  const inline = projectInlineMemoryFloor(state, liveFloor.messageIndex);
  const documentRef = documentHarness(), container = documentRef.createElement('main');
  const view = createV3FoundationView({ runtime: h.runtime, documentRef, pluginVersion: 'frozen-time-test' });
  view.setPage('memories'); view.mount(container);
  const card = flatten(container).find(node => node.attributes?.['data-qqj-floor-id'] === floorId);
  const viewTime = flatten(card).find(node => node.className === 'qqj-floor-time')?.textContent;
  view.deactivate();
  return { floor, inline, viewTime };
}

test('冻结楼 locator 与当前聊天楼重合时，ST 和 Luker 都使用冻结正文自身时间', async () => {
  for (const host of ['SillyTavern', 'Luker']) {
    const h = fixture({ host });
    const { floor, inline, viewTime } = await project(h);
    assert.equal(floor.frozen, true);
    assert.equal(floor.timeFallback, OLD_TIME);
    assert.equal(inline.time, LIVE_TIME);
    assert.equal(viewTime, OLD_TIME);
  }
});

test('冻结正文没有可确认时间或有冲突时间时，不借当前聊天时间填充', async () => {
  const noTime = fixture({ frozenContent: '回忆里提到8月3日，但没有本楼当前时间。' });
  const missing = await project(noTime);
  assert.equal(missing.floor.frozen, true);
  assert.equal(missing.floor.timeFallback, '');
  assert.equal(missing.inline.time, LIVE_TIME);
  assert.equal(missing.viewTime, '时间未明确');

  const conflict = fixture({ frozenContent: '<StatusBar>当前状态：2026年8月3日 09:10</StatusBar><StatusBar>当前状态：2026年8月4日 10:20</StatusBar>' });
  const ambiguous = await project(conflict);
  assert.equal(ambiguous.floor.timeFallback, '');
  assert.equal(ambiguous.inline.time, LIVE_TIME);
  assert.equal(ambiguous.viewTime, '时间未明确');
});

test('冻结楼保留人工 chronology 优先级、清空和 date-only 精度', async () => {
  const manual = fixture({ frozenChronology: [{ time: { sourceText: '人工校准：次日清晨' } }], frozenTimeEdited: true });
  assert.deepEqual(manual.reachable.migrationDescriptor.sourceFloorProvenance, [{ floorId: FROZEN_ID, timeEdited: true, storyClockSignature: null }]);
  const manualResult = await project(manual);
  assert.equal(manualResult.floor.manualTime, true);
  assert.equal(manualResult.floor.timeFallback, '');
  assert.equal(manualResult.inline.time, LIVE_TIME);
  assert.equal(manualResult.viewTime, '人工校准：次日清晨');

  const automated = fixture({ frozenChronology: [{ time: { sourceText: 'AI估计：次日清晨' } }] });
  const automatedResult = await project(automated);
  assert.equal(automatedResult.floor.manualTime, false);
  assert.equal(automatedResult.viewTime, OLD_TIME);

  const cleared = fixture({ frozenChronology: [{ time: { sourceText: '时间未明确' } }], frozenTimeEdited: true });
  const clearedResult = await project(cleared);
  assert.equal(clearedResult.floor.manualTime, true);
  assert.equal(clearedResult.floor.timeFallback, '');
  assert.equal(clearedResult.inline.time, LIVE_TIME);
  assert.equal(clearedResult.viewTime, '时间未明确');

  const dateOnly = fixture({ frozenContent: '<StatusBar>当前状态：2026年8月3日</StatusBar>' });
  const dateResult = await project(dateOnly);
  assert.equal(dateResult.floor.timeFallback, '2026年8月3日');
  assert.equal(dateResult.inline.time, LIVE_TIME);
  assert.equal(dateResult.viewTime, '2026年8月3日');
});

test('当前楼仍读取 host clock、配置时间标签和 floor anchor 重绑', async () => {
  const direct = fixture();
  const directResult = await project(direct, LIVE_ID);
  assert.notEqual(directResult.floor.frozen, true);
  assert.equal(directResult.floor.timeFallback, LIVE_TIME);

  const referenced = fixture({ host: 'Luker', rebound: true, referenceTags: 'Ti',
    liveMessage: '<Ti>0081年10月20日·清晨·06:12</Ti><content>当前正文</content>' });
  const reboundResult = await project(referenced, LIVE_ID);
  assert.notEqual(reboundResult.floor.frozen, true);
  assert.equal(reboundResult.floor.timeFallback, '0081年10月20日·清晨·06:12');
  assert.equal(reboundResult.inline.time, '0081年10月20日·清晨·06:12');
  assert.equal(reboundResult.viewTime, '0081年10月20日·清晨·06:12');
});

test('普通聊天没有迁移前缀时仍读取 host clock，无 host 时间时沿用 canonical fallback', async () => {
  const hostClock = await project(fixture({ migration: false }));
  assert.notEqual(hostClock.floor.frozen, true);
  assert.equal(hostClock.floor.timeFallback, LIVE_TIME);
  assert.equal(hostClock.viewTime, LIVE_TIME);

  const canonicalFallback = await project(fixture({ migration: false, firstCurrentMessage: '普通当前聊天正文，没有时间信息。' }));
  assert.notEqual(canonicalFallback.floor.frozen, true);
  assert.equal(canonicalFallback.floor.timeFallback, OLD_TIME);
  assert.equal(canonicalFallback.viewTime, OLD_TIME);
});

import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';

async function displayRows(h, force = false) {
  await h.runtime.refreshStatus({ preferCached: !force, reconcileFoundation: force });
  const end = performance.now() + 3000;
  while (h.runtime.getState().memorySyncStatus === 'syncing' && performance.now() < end) await new Promise(r => setImmediate(r));
  const state = h.runtime.getState();
  assert.equal(state.memorySyncStatus, 'idle');
  return state.floors.map(({ floorId, timeFallback, manualTime, frozen, summary, sourceFloorIds }) =>
    ({ floorId, timeFallback, manualTime, frozen, summary, sourceFloorIds }));
}

for (const platform of ['Android', 'Windows']) {
  test(platform + ' TT 04 跨根逐楼对照强制重算，覆盖合并摘要、正文、时间标签和回滚', async t => {
    mockWindowsTt(t).navigator.userAgentData = { platform };
    let tags = '';
    const h = fixture({ migration: false, liveMessage: '正文未给时间。', referenceTags: () => tags });
    const g = h.reachable, live = g.floors[1], memory = g.floorMemories[1];
    live.content.canonicalContent = `<StatusBar>当前状态：${LIVE_TIME}</StatusBar>当前正文`;
    const check = async (expected, count = 2) => {
      const cached = await displayRows(h);
      assert.deepEqual(cached, await displayRows(h, true));
      assert.equal(cached.length, count);
      assert.equal(cached.find(row => row.floorId === LIVE_ID).timeFallback, expected);
      return cached;
    };
    await check(LIVE_TIME);
    const saved = structuredClone(g);
    const advance = () => {
      g.rootRevision++;
      g.root.headCheckpointId = '55555555-5555-4555-8555-' + String(g.rootRevision).padStart(12, '0');
    };
    advance();
    live.content.canonicalContent = '净化后也未给出时间。';
    memory.extractorVersion = 'qqj-v3-extractor-prompt-33';
    memory.chronology = [{ time: { kind: 'absolute', sourceText: OLD_TIME } }];
    await check(OLD_TIME);
    advance();
    memory.sourceFloorIds = [FROZEN_ID, LIVE_ID];
    g.floorMemories = [memory];
    memory.summary = { effectiveSource: 'user', aiText: '旧版本', userText: '两楼的合并摘要' };
    memory.chronology[0].time.sourceText = '傍晚';
    assert.equal((await check('傍晚', 1))[0].summary, '两楼的合并摘要');
    memory.summary.userText = '同楼更新的合并摘要';
    memory.chronology[0].time.sourceText = '清晨';
    assert.equal((await check('清晨', 1))[0].summary, '同楼更新的合并摘要');
    g.run = { diagnostics: { floorProvenance: { [LIVE_ID]: { timeEdited: true } } } };
    assert.equal((await check('', 1))[0].manualTime, true);
    g.run = null;
    h.context.chat[3].mes = h.context.chat[3].swipes[0] = '<Ti>次日中午</Ti>正文';
    tags = 'Ti';
    await check('次日中午', 1);
    tags = '';
    await check('清晨', 1);
    // Rolling back advances the root revision but restores the previous checkpoint.
    const revision = g.rootRevision;
    Object.assign(g, saved, { rootRevision: revision + 1 });
    await check(LIVE_TIME);
    assert.deepEqual(h.calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
  });

  test(platform + ' TT 04 迁移冻结不借用上一轮现聊时间，解除冻结后重新绑定', async t => {
    mockWindowsTt(t).navigator.userAgentData = { platform };
    const h = fixture();
    const descriptor = h.reachable.migrationDescriptor;
    for (const frozen of [false, true, false]) {
      h.reachable.migrationDescriptor = frozen ? descriptor : null;
      const rows = await displayRows(h);
      assert.equal(rows[0].timeFallback, frozen ? OLD_TIME : LIVE_TIME);
      assert.deepEqual(rows, await displayRows(h, true));
    }
    const live = h.context.chat[3];
    for (const body of ['没有时间', '回想上个月的事', '<StatusBar>当前状态：2026年10月15日 14:20</StatusBar>', '没有时间']) {
      live.mes = live.swipes[0] = h.reachable.floors[1].content.canonicalContent = body;
      assert.deepEqual(await displayRows(h), await displayRows(h, true));
    }
  });

  test(platform + ' TT 04 旧聊天的晚到读取不得覆盖新聊天时间或缓存', async t => {
    mockWindowsTt(t).navigator.userAgentData = { platform };
    const h = fixture({ migration: false });
    await displayRows(h);
    const started = Promise.withResolvers(), gate = Promise.withResolvers();
    const oldState = { ...h.foundationState };
    h.foundationRuntime.inspect = async () => { started.resolve(); await gate.promise; return oldState; };
    const pending = h.runtime.refreshStatus({ preferCached: false });
    await started.promise;
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    h.context.chatId = 'other';
    h.context.chatMetadata.qianqianjie.chatId = other;
    const b = structuredClone(h.reachable);
    b.root.chatId = h.foundationState.chatId = other;
    for (const item of [...b.floors, ...b.floorMemories]) item.chatId = other;
    h.foundationRuntime.getReachable = () => b;
    h.foundationRuntime.inspect = async () => ({ ...h.foundationState });
    h.context.chat[3].mes = h.context.chat[3].swipes[0] = '<StatusBar>当前状态：2026年8月5日 11:23</StatusBar>新档';
    const before = await displayRows(h);
    assert.equal(before.at(-1).timeFallback, '2026年8月5日 11:23');
    gate.resolve();
    await pending;
    assert.equal(h.runtime.getState().floors.at(-1).timeFallback, '2026年8月5日 11:23');
    assert.deepEqual(await displayRows(h), before);
    assert.deepEqual(await displayRows(h, true), before);
  });
}

test('TT 04 待核对聊天手动刷新也重新解析冻结楼的时间', async t => {
  mockWindowsTt(t);
  const h = fixture();
  const text = h.reachable.floors[0].content.canonicalContent;
  let parses = 0;
  // Count conversions of the frozen source, which never uses the current host clock.
  h.reachable.floors[0].content.canonicalContent = { toString() { parses++; return text; } };
  const refresh = async () => {
    parses = 0;
    await h.runtime.refreshStatus({ preferCached: false, recoverTailDeletion: true, reconcileFoundation: true });
    const state = h.runtime.getState();
    assert.equal(state.memorySyncStatus, 'needsReview');
    assert.equal(state.floors.find(row => row.floorId === FROZEN_ID).timeFallback, OLD_TIME);
    assert.ok(parses > 0);
  };
  h.foundationState.status = 'needsReview';
  await refresh();
  await refresh();
});

for (const platform of ['Android', 'Windows']) test(platform + ' TT 04 同一根版本切换回复与历法，切回仍以本轮时间为准', async t => {
  mockWindowsTt(t).navigator.userAgentData = { platform };
  const calendar = { months: 12, prefix: '' };
  const spring = '春20日 10:00 → 春20日 10:30';
  const h = fixture({ storyCalendarProvider: () => calendar });
  const message = h.context.chat[3];
  const locator = h.reachable.floors[1].hostLocator;
  const read = async index => {
    locator.swipeId = locator.selectedSwipeIndex = message.swipe_id = index;
    message.mes = message.swipes[index];
    await h.runtime.refreshStatus({ preferCached: true });
    const end = performance.now() + 2000;
    while (h.runtime.getState().memorySyncStatus === 'syncing' && performance.now() < end) await new Promise(r => setImmediate(r));
    assert.equal(h.runtime.getState().memorySyncStatus, 'idle');
    return h.runtime.getState().floors.find(row => row.floorId === LIVE_ID).timeFallback;
  };
  const pair = (name, date) => `<!-- ${name}-start | date=${date} | weekday=未知 | time=10:00 -->正文<!-- ${name}-end | date=${date} | weekday=未知 | time=10:30 -->`;
  message.swipes.push(pair('QQJ', '春20日') + pair('SDC', '1月20日'));
  assert.equal(await read(0), LIVE_TIME);
  calendar.months = 4;
  assert.equal(await read(1), spring);
  calendar.months = 12;
  assert.equal(await read(1), '10:00 → 10:30');
  calendar.months = 4;
  assert.equal(await read(1), spring);
  calendar.months = 12;
  assert.equal(await read(0), LIVE_TIME);
  assert.deepEqual(h.calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
});

for (const platform of ['Android','Win32']) test(platform+' TT 04 刷新重验迁移冻结、楼标重绑、同 swipe 改写及摘要人工时间', async t => {
  mockWindowsTt(t).navigator.platform=platform;
  const h=fixture({rebound:true});
  const read=async id=>{
    await h.runtime.refreshStatus({preferCached:false});
    const end=performance.now()+2000;
    while(h.runtime.getState().memorySyncStatus==='syncing' && performance.now()<end) await new Promise(r=>setImmediate(r));
    await new Promise(r=>setImmediate(r));
    return h.runtime.getState().floors.find(row=>row.floorId===id).timeFallback;
  };
  assert.equal(await read(FROZEN_ID),OLD_TIME);
  assert.equal(await read(LIVE_ID),LIVE_TIME);
  h.context.chat[3].swipes[0]=h.context.chat[3].mes='<StatusBar>当前状态：2026年8月5日 11:23</StatusBar>改写';
  assert.equal(await read(LIVE_ID),'2026年8月5日 11:23');
  h.context.chat[3].extra={};
  assert.notEqual(await read(LIVE_ID),'2026年8月5日 11:23');
  h.reachable.migrationDescriptor=null;
  assert.equal(await read(FROZEN_ID),LIVE_TIME);
  h.reachable.run={diagnostics:{floorProvenance:{[FROZEN_ID]:{timeEdited:true}}}};
  assert.equal(await read(FROZEN_ID),'');
  assert.deepEqual(h.calls,{putRecord:0,commitRoot:0,generateAnalysisTask:0,generateUtilityTask:0});
});

function expandDisplayChat(reachable, context, count = 513) {
  const asset = reachable.floors[1];
  for (let i = 2; i < count; i++) {
    const id = 'bbbbbbbb-1111-4222-8333-' + String(i).padStart(12, '0');
    context.chat.push(user('继续'), assistant(context.chat[3].mes));
    reachable.floors.push({ ...asset, id, assistantSeq: i+1, predecessorFloorId: reachable.floors.at(-1).id,
      hostLocator: { ...asset.hostLocator, messageIndex: i*2+1 } });
  }
}

for (const platform of ['Android', 'Windows']) {
  test(platform + ' TT 长档分片仅一次提交，发送等待完整楼层并丢弃变化中的投影', async t => {
    mockWindowsTt(t).navigator.userAgentData = { platform };
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'scheduler');
    t.after(() => previous ? Object.defineProperty(globalThis, 'scheduler', previous) : delete globalThis.scheduler);
    for (const mode of ['ready','invalidate','body','swipe','marker','exclude','chat','user','tags','calendar','sanitizer','studio','alias','revision','generation','checkpoint','source','pendingRoot']) {
      let tags = 'StatusBar', calendar = null, keepTags = 'content';
      const h = fixture({ migration: false, ttTiming: createTtTiming(),
        factory: options => createV3MemoryRuntime({ ...options, sanitizerOptions: () => ({ keepTags }) }), referenceTags: () => tags, storyCalendarProvider: () => calendar });
      const { runtime, reachable, context } = h;
      reachable.checkpoint.id = reachable.root.headCheckpointId;
      const rootResult = { status: 'ready', revision: reachable.rootRevision, data: { ...reachable.root } };
      const strictOptions = { allowRefresh: false, rootResult, reuseInFlight: true };
      expandDisplayChat(reachable, context);
      const ready = [], premature = [];
      const off = runtime.subscribe(s => {
        if (s.memorySnapshotStatus === 'ready') ready.push(s.floors);
        else if (!ready.length && s.floors.length) premature.push([s.memorySnapshotStatus, s.floors.length]);
      });
      let yields = 0, pending, strict, during, completed = false, early, beforeDone = false;
      Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: { async yield() {
        if (++yields !== 2) return;
        early = runtime.getState();
        pending = runtime.prepareCurrent().then(r => { completed = true; return r; });
        strict = runtime.prepareCurrent({ allowRefresh: false, rootResult });
        during = runtime.prepareCurrent(strictOptions);
        await new Promise(r=>setImmediate(r));
        if (completed || beforeDone) throw new Error('partial view released');
        const m = context.chat[3];
        if (mode === 'invalidate') runtime.invalidate();
        if (mode === 'body') m.swipes[0] = '已改写原文';
        if (mode === 'swipe') { m.swipes.push(m.swipes[0]); m.swipe_id = 1; }
        if (mode === 'marker') m.extra = { qianqianjie_floor: { chatId:CHAT, floorId:LIVE_ID, schemaVersion:1 } };
        if (mode === 'exclude') m.extra = { qianqianjie_memory_excluded:true };
        if (mode === 'chat') context.chatId = 'another';
        if (mode === 'user' || mode === 'pendingRoot') context.chat[0].mes = '改写用户消息';
        if (mode === 'tags') tags = 'NextBar';
        if (mode === 'sanitizer') keepTags = 'story';
        if (mode === 'alias') m.extra = { [MIGRATION_ALIAS_KEY]: 'moved' };
        if (mode === 'studio') context.chat[2].extra = { auto_rewrite_temporary: { kind:'studio-feedback', id:'rewrite-probe', sourceIndex:1 } };
        if (mode === 'calendar') calendar = { test: 1 };
        if (mode === 'revision') reachable.rootRevision++;
        if (mode === 'generation') reachable.root.narrativeGeneration = 'another';
        if (mode === 'checkpoint') reachable.root.headCheckpointId = 'another';
        if (mode === 'source') h.foundationRuntime.getReachable = () => ({ ...reachable });
      } } });
      const getGraph = h.foundationRuntime.getReachable;
      if (mode === 'pendingRoot') h.foundationRuntime.getReachable = () => null;
      const start = runtime.start();
      const immediate = runtime.prepareCurrent({ allowRefresh: false, rootResult });
      const before = runtime.prepareCurrent(strictOptions).then(r => { beforeDone = true; return r; });
      h.foundationRuntime.getReachable = getGraph;
      const state = await start;
      assert.ok(yields >= 2, mode);
      assert.equal((await immediate).status, 'unavailable', mode);
      for (const outcome of [await before, await during]) {
        assert.equal(outcome.status, mode === 'ready' ? 'ready' : 'unavailable', mode);
      }
      assert.equal(early.memorySnapshotStatus,'syncing', mode);
      assert.equal(early.floors.length,0,mode);
      assert.equal((await strict).status, 'unavailable',mode);
      const prepared = await pending;
      assert.deepEqual(premature, [], mode);
      assert.equal(prepared.status,mode === 'ready' ? 'ready' : 'unavailable', mode);
      if (mode === 'ready') {
        assert.equal(yields,4);
        assert.equal(ready[0].length,513);
        assert.ok(ready.every(rows => rows.length === 513 && rows.every(row => row.timeFallback === '当前状态：' + LIVE_TIME)));
        assert.equal(prepared.reachable.floors.length,513);
        assert.equal(state.memorySyncStatus,'idle');
      } else {
        assert.equal(ready.length,0,mode);
        assert.notEqual(state.memorySnapshotStatus,'ready',mode);
      }
      off();
      runtime.invalidate();
      assert.deepEqual(h.calls,{putRecord:0,commitRoot:0,generateAnalysisTask:0,generateUtilityTask:0});
    }
  });
}

// Interpose at the import boundary only. Exercise the real projection, CSE
// subscription and invalidation without adding a production hook or a timer.
async function withDisplayCse(wrap) {
  const { registerHooks } = await import('node:module');
  const { createCseRuntime } = await import('../src/v3/cse-runtime.js');
  const url = new URL('../src/v3/memory-runtime.js?display-commit', import.meta.url).href;
  const shim = 'data:text/javascript,' + encodeURIComponent(
    'export let createCseRuntime; export const install = factory => { createCseRuntime = factory; };');
  (await import(shim)).install(options => wrap(createCseRuntime(options)));
  const hook = registerHooks({ resolve(id, context, next) {
    if (id === './cse-runtime.js' && context.parentURL === url) return { url: shim, shortCircuit: true };
    return next(id, context);
  } });
  try { return (await import(url)).createV3MemoryRuntime; }
  finally { hook.deregister(); }
}

for (const platform of ['Windows', 'Android']) {
  for (const mode of ['same', 'rename', 'cseInvalidate', 'cseError', 'cseFirst', 'throw', 'snapshot', 'warmSnapshot', 'body', 'revision', 'switch', 'cancel']) {
    test(platform + ' TT 显示提交期间的身份通知与首次发送 ' + mode, async t => {
      mockWindowsTt(t).navigator.userAgentData = { platform };
      const id = '76767676-1111-4111-8111-767676767676';
      const events = [];
      let warming = mode === 'warmSnapshot';
      let h, raw, deliver, fault = null, injected = false, setterCalls = 0, atReturn, strict, failSnapshot = false;
      const factory = await withDisplayCse(cse => {
        raw = cse;
        const getState = () => {
          if (failSnapshot) {
            failSnapshot = false;
            throw new Error('synthetic ready snapshot failure');
          }
          return fault ? { ...cse.getState(), lastCseError: fault } : cse.getState();
        };
        return { ...cse, getState, subscribe(listener) {
          deliver = listener;
          return cse.subscribe(state => listener(fault ? getState() : state));
        }, setIdentityProjection(value) {
          setterCalls++;
          if (mode === 'cseFirst' && !injected) {
            deliver({ ...cse.getState(), lastCseError: { floorId: LIVE_ID, code: 'CLEARED' } });
          }
          const own = cse.setIdentityProjection(value);
          if (mode === 'same' || warming || injected) return own;
          injected = true;
          strict = h.runtime.prepareCurrent({ allowRefresh: false, rootResult });
          if (mode === 'cseInvalidate') cse.invalidate();
          if (['cseError', 'throw', 'snapshot', 'warmSnapshot', 'body'].includes(mode)) {
            fault = { floorId: LIVE_ID, code: 'TEST_CSE_ERROR', message: '模拟失效' };
            deliver(getState());
          }
          if (mode === 'body') h.context.chat[3].swipes[0] = '重入改写';
          if (mode === 'revision') h.reachable.rootRevision++;
          if (mode === 'switch') h.context.chatId = 'switched';
          if (mode === 'cancel') h.runtime.invalidate();
          queueMicrotask(() => { atReturn = events.slice(); });
          if (mode === 'snapshot' || mode === 'warmSnapshot') failSnapshot = true;
          if (mode === 'throw') throw new Error('synthetic display interruption');
          return own;
        } };
      });
      h = fixture({ migration: false, ttTiming: createTtTiming(), factory,
        identityProjectionProvider: async () => {
          if (mode === 'same' || mode === 'warmSnapshot') {
            events.length = 0; // Ignore refresh events for the already committed view.
            strict = h.runtime.prepareCurrent({ allowRefresh: false, rootResult });
          }
          return { currentNamesByEntityId: { [id]: warming ? '原显示名' : '青禾' } };
        } });
      const { runtime, reachable, context } = h;
      expandDisplayChat(reachable, context);
      reachable.entities.push({ id, entityType: 'person', displayName: '原名', aliases: [], recordStatus: 'active', specialRole: 'none' });
      reachable.checkpoint.id = reachable.root.headCheckpointId;
      const rootResult = { status: 'ready', revision: 1, data: { ...reachable.root } };
      if (mode === 'same' || warming) {
        assert.equal((await runtime.start()).memorySyncStatus, 'idle');
        if (warming) assert.equal(runtime.getState().memoryEntities[0]?.displayName, '原显示名');
        warming = false;
        setterCalls = 0;
      } else if (mode === 'cseInvalidate') {
        await raw.load({ ...reachable, root: { ...reachable.root, capabilities: { cseReady: true } } });
        assert.equal(runtime.getState().cseReady, true);
      }
      const off = runtime.subscribe(s => events.push(s));
      t.after(() => { off(); runtime.invalidate(); });
      const start = runtime.start();
      const send = runtime.prepareCurrent({ allowRefresh: false, rootResult, reuseInFlight: true });
      const state = await start;
      const success = ['same', 'rename', 'cseInvalidate', 'cseError', 'cseFirst'].includes(mode);
      assert.equal(injected, mode !== 'same');
      if (mode === 'same') assert.equal(setterCalls, 0);
      assert.equal((await strict).status, 'unavailable');
      const prepared = await send;
      assert.equal(prepared.status, success ? 'ready' : 'unavailable');
      const first = events.find(s => s.memorySnapshotStatus === 'ready');
      const final = runtime.getState();
      assert.equal(final.memorySnapshotStatus, state.memorySnapshotStatus);
      if (success) {
        assert.equal(prepared.reachable.floors.length, 513);
        assert.ok(first);
        if (mode === 'cseInvalidate') assert.equal(first.cseReady, false);
        assert.ok(events.every(s => s.lastCseError?.code !== 'CLEARED'));
        for (const s of [first, final]) {
          assert.equal(s.floors.length, 513);
          assert.equal(s.memoryEntities[0]?.displayName, '青禾');
          assert.equal(s.lastCseError?.code, fault?.code);
        }
        assert.equal(final.memorySyncStatus, 'idle');
        if (mode !== 'same') {
          assert.equal(atReturn.filter(s => s.floors.length).length, 1);
          assert.equal(atReturn.at(-1), first);
        }
      } else {
        assert.equal(first?.memorySnapshotStatus, undefined);
        assert.equal(prepared.reachable, null);
        assert.notEqual(final.memorySnapshotStatus, 'ready');
        if (mode === 'warmSnapshot') {
          assert.equal(final.memoryEntities[0]?.displayName, '原显示名');
          assert.ok(events.every(s => s.floors.length === 513 && s.memoryEntities[0]?.displayName === '原显示名'));
        } else assert.ok(events.every(s => !s.floors.length && !s.memoryEntities.length));
        assert.equal(final.lastCseError?.code, fault?.code);
        if (fault) assert.equal(atReturn.at(-1).lastCseError?.code, fault.code);
        if (['throw', 'snapshot', 'warmSnapshot'].includes(mode)) assert.equal(final.memorySnapshotStatus, 'error');
      }
      const count = events.length;
      fault = null;
      raw.invalidate();
      assert.equal(events.length, count + 1);
      assert.equal(events.at(-1).lastCseError, null);
      if (!success) {
        context.chatId = 'host-chat';
        context.chat[3].swipes[0] = context.chat[3].mes;
        events.length = 0;
        const retry = runtime.start();
        const nextSend = runtime.prepareCurrent({ allowRefresh: false, reuseInFlight: true,
          rootResult: { ...rootResult, revision: reachable.rootRevision } });
        assert.equal((await retry).memorySyncStatus, 'idle');
        assert.equal((await nextSend).status, 'ready');
        assert.equal(events.find(s => s.memorySnapshotStatus === 'ready')?.memoryEntities[0]?.displayName, '青禾');
        assert.equal(runtime.getState().floors.length, 513);
      }
      assert.deepEqual(h.calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
    });
  }
}

for (const platform of ['Android', 'Windows']) {
  for (const mode of ['early', 'during', 'revision', 'checkpoint', 'switch', 'manual', 'send', 'lateSend', 'consecutive', 'error']) {
    test(platform + ' TT CHAT_CHANGED 单次提交和发送等待 ' + mode, async t => {
      mockWindowsTt(t).navigator.userAgentData = { platform };
      const ttTiming = createTtTiming();
      const { runtime, reachable, context, foundationRuntime, foundationState, calls } = fixture({ migration: false, ttTiming });
      expandDisplayChat(reachable, context);
      reachable.checkpoint.id = reachable.root.headCheckpointId;
      if (mode === 'consecutive') context.chat.push(user('尾楼已是用户消息'));
      let graph = reachable, report, changed, sent, reads = 0, manual, yields = 0, first, initial;
      foundationRuntime.getReachable = () => graph;
      foundationRuntime.subscribe = f => { report = f; };
      const ready = () => report({ ...foundationState });
      foundationRuntime.inspect = async (_reason, options) => {
        if (options.ttOpen) reads++;
        await Promise.resolve();
        if (mode === 'error') {
          foundationState.status = 'error';
          ready();
          return { ...foundationState };
        }
        ready();
        ready();
        return { ...foundationState };
      };
      runtime.bind({ eventTypes: { CHAT_CHANGED: 'open', MESSAGE_SENT: 'send' }, eventSource: {
        on(name, f) { if (name === 'open') changed = f; if (name === 'send') sent = f; },
      } });
      const previous = Object.getOwnPropertyDescriptor(globalThis, 'scheduler');
      t.after(() => {
        runtime.invalidate();
        if (previous) Object.defineProperty(globalThis, 'scheduler', previous);
        else delete globalThis.scheduler;
      });
      Object.defineProperty(globalThis, 'scheduler', { configurable: true, value: { async yield() {
        if (++yields !== 1) return;
        assert.notEqual(runtime.getState().memorySnapshotStatus, 'ready');
        if (['send', 'lateSend', 'consecutive'].includes(mode)) {
          context.chat.push(user('本轮首发'));
          sent(context.chat.length - 1);
          if (mode === 'send') ready();
          if (mode === 'lateSend') setImmediate(ready);
        } else if (mode === 'switch') {
          context.chatId = 'different-host';
          changed();
        } else if (mode === 'manual') {
          manual = runtime.refreshStatus({ preferCached: false, reconcileFoundation: true, recoverTailDeletion: true });
        } else if (mode === 'revision' || mode === 'checkpoint') {
          graph = { ...graph, root: { ...graph.root }, checkpoint: { ...graph.checkpoint } };
          if (mode === 'revision') graph.rootRevision++;
          else graph.checkpoint.id = graph.root.headCheckpointId = 'edededed-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
          ready();
          ready();
        } else ready();
      } } });
      changed();
      if (mode === 'early') {
        ready();
        ready();
        await new Promise(r => setImmediate(r));
        assert.notEqual(runtime.getState().memorySnapshotStatus, 'ready');
        initial = runtime.prepareCurrent({ allowRefresh: true, reuseInFlight: true });
      }
      const starting = runtime.start();
      first = runtime.prepareCurrent({ allowRefresh: false, reuseInFlight: true,
        rootResult: { status: 'ready', revision: graph.rootRevision, data: { ...graph.root } } });
      await starting;
      const result = await first;
      const d = ttTiming.snapshot().open.display;
      assert.equal(d.source, 'chatChanged');
      assert.equal(reads, mode === 'early' ? 0 : 1);
      if (mode === 'error') {
        assert.equal(runtime.getState().memorySyncStatus, 'error');
        assert.notEqual(result.status, 'ready');
        assert.equal(d.commits, 0);
      } else if (mode === 'switch' || mode === 'manual') {
        assert.equal(d.commits, 0);
        assert.notEqual(result.status, 'ready');
        if (mode === 'manual') assert.equal((await manual).memorySnapshotStatus, 'ready');
        else assert.notEqual(runtime.getState().memorySnapshotStatus, 'ready');
      } else {
        const replaced = mode === 'revision' || mode === 'checkpoint';
        const retried = replaced || mode === 'send' || mode === 'lateSend';
        assert.equal(d.commits, 1);
        assert.equal(d.attempts, retried ? 2 : 1);
        assert.equal(d.retries, Number(retried));
        assert.equal(d.syncFloors, 0);
        assert.ok(d.releaseCheckMs >= d.notifyCheckMs && d.notifyCheckMs >= d.firstReadyMs);
        if (!replaced) {
          assert.equal(d.slicedFloors, 513);
          assert.equal(d.slices, 5);
          assert.equal(result.status, 'ready');
          assert.ok(ttTiming.snapshot().open.firstPrepareReadyMs >= d.releaseCheckMs);
        } else assert.notEqual(result.status, 'ready');
        if (initial) assert.equal((await initial).status, 'ready');
        assert.equal((await runtime.prepareCurrent()).reachable.root, graph.root);
        assert.equal(runtime.getState().floors.length, 513);
      }
      assert.deepEqual(calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
    });
  }
}

// Force changes *after* the synchronous identity setter, while the final
// snapshot is reading CSE. An earlier check at the end of a slice cannot see them.
for (const platform of ['Windows', 'Android']) {
  for (const mode of ['swipe', 'revision', 'checkpoint', 'generation', 'chat', 'identity', 'error', 'cancel',
    'warmRoot', 'warmSeparate', 'warmShared', 'warmChat', 'unchangedIdentity']) {
    test(platform + ' TT 快照构造末次核验 ' + mode, async t => {
      mockWindowsTt(t).navigator.userAgentData = { platform };
      const id = '76767676-1111-4111-8111-767676767676';
      const warm = ['warmRoot', 'warmSeparate', 'warmShared', 'warmChat', 'unchangedIdentity'].includes(mode);
      const events = [];
      let graph, firing = false, readyToInject = false, injected = 0, during, fault, atReturn, deliver;
      const factory = await withDisplayCse(cse => ({
        ...cse,
        subscribe(listener) {
          deliver = listener;
          return cse.subscribe(listener);
        },
        getState() {
          const value = cse.getState();
          if (!firing) return fault ? { ...value, lastCseError: fault } : value;
          firing = false;
          injected++;
          during = runtime.prepareCurrent({ allowRefresh: false, rootResult });
          if (mode === 'swipe' || mode === 'unchangedIdentity') context.chat[3].swipes[0] = '另选正文';
          if (mode === 'revision' || mode === 'warmSeparate') graph.rootRevision++;
          if (mode === 'warmShared') graph.checkpoint.id = 'changed-in-both-views';
          if (mode === 'checkpoint') graph.checkpoint.id = 'new-checkpoint';
          if (mode === 'generation') graph.root.narrativeGeneration = 'next-generation';
          if (mode === 'chat') context.chatId = 'different-host';
          if (mode === 'identity') cse.setIdentityProjection({ currentNamesByEntityId: { [id]: '后到的名字' } });
          if (mode === 'error') {
            fault = { code: 'LATE_CSE_ERROR', floorId: LIVE_ID, message: '合成错误' };
            deliver({ ...value, lastCseError: fault });
          }
          if (mode === 'cancel') runtime.invalidate();
          if (mode === 'warmRoot') graph.root.headCheckpointId = 'replaced';
          queueMicrotask(() => { atReturn = events.slice(); });
          if (mode === 'warmChat') {
            // These fields are copied after the candidate rows have been projected.
            return { ...value, get csePromptVersion() {
              context.chatId = 'switched-after-rows';
              return value.csePromptVersion;
            } };
          }
          return value; // deliberately older than the event injected above
        },
      }));
      const h = fixture({ migration: false, ttTiming: createTtTiming(), factory,
        identityProjectionProvider: async () => {
          if (readyToInject) {
            events.length = 0;
            firing = true;
          }
          return { currentNamesByEntityId: { [id]: !readyToInject || mode === 'unchangedIdentity' ? '旧名' : '新名' } };
        } });
      const { runtime, context, reachable } = h;
      graph = reachable;
      expandDisplayChat(graph, context);
      graph.checkpoint.id = graph.root.headCheckpointId;
      graph.entities.push({ id, entityType: 'person', displayName: '原名', recordStatus: 'active', aliases: [], specialRole: 'none' });
      h.foundationRuntime.getReachable = () => graph;
      const old = warm ? await runtime.start() : null;
      // Review annotation copies the graph wrapper but shares root/checkpoint.
      // A wrapper revision can leave the old view valid. A shared edit cannot.
      if (warm && !['warmSeparate', 'warmShared'].includes(mode)) {
        graph = structuredClone(graph);
        graph.rootRevision = 2;
        graph.checkpoint.id = graph.root.headCheckpointId = '55555555-5555-4555-8555-555555555556';
        context.chat[3].mes = context.chat[3].swipes[0] = '<StatusBar>当前状态：2026年10月16日 12:20</StatusBar>新正文';
      }
      const rootResult = { status: 'ready', revision: graph.rootRevision, data: { ...graph.root } };
      const off = runtime.subscribe(s => events.push(s));
      t.after(() => { off(); runtime.invalidate(); });
      readyToInject = true;
      const start = runtime.start();
      const send = runtime.prepareCurrent({ allowRefresh: false, reuseInFlight: true, rootResult });
      await start;
      assert.equal(injected, 1);
      assert.equal((await during).status, 'unavailable');
      assert.equal((await send).status, 'unavailable');
      assert.ok(events.every(s => s.memorySnapshotStatus !== 'ready'));
      const final = runtime.getState();
      assert.notEqual(final.memorySnapshotStatus, 'ready');
      if (warm && mode !== 'warmShared' && mode !== 'warmChat') {
        for (const s of [...events, final]) {
          assert.equal(s.rootRevision, old.rootRevision);
          assert.equal(s.floors[1].checkpointId, old.floors[1].checkpointId);
          assert.equal(s.floors[1].timeFallback, old.floors[1].timeFallback);
          assert.equal(s.memoryEntities[0].displayName, '旧名');
        }
      } else {
        assert.ok([...events, final].every(s => !s.floors.length && s.rootRevision === null));
      }
      if (fault) {
        assert.equal(atReturn.at(-1)?.lastCseError?.code, fault.code);
        assert.equal(final.lastCseError?.code, fault.code);
      }
      assert.deepEqual(h.calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
    });
  }
}

// A subscriber can synchronously edit the selected reply or signal CSE while
// first send is still waiting for the opening promise, including its last notice.
for (const platform of ['Windows', 'Android']) {
  for (const change of ['none', 'swipe', 'cse', 'release']) {
    test(platform + ' TT 就绪通知重入与首次发送 ' + change, async t => {
      mockWindowsTt(t).navigator.userAgentData = { platform };
      let cse;
      const factory = await withDisplayCse(value => { cse = value; return value; });
      const h = fixture({ migration: false, ttTiming: createTtTiming(), factory });
      const { runtime, context, reachable } = h;
      expandDisplayChat(reachable, context);
      reachable.checkpoint.id = reachable.root.headCheckpointId;
      const rootResult = { status: 'ready', revision: reachable.rootRevision, data: { ...reachable.root } };
      const request = { rootResult, allowRefresh: false, reuseInFlight: true };
      let ready = 0, nested, instant, triggered = false;
      const off = runtime.subscribe(s => {
        if (s.memorySnapshotStatus !== 'ready' || triggered) return;
        if (++ready !== (change === 'release' ? 2 : 1)) return;
        triggered = true;
        nested = runtime.prepareCurrent(request);
        if (change === 'cse') cse.invalidate();
        if (change === 'swipe' || change === 'release') context.chat[3].swipes[0] = '通知中重写';
        instant = runtime.prepareCurrent({ ...request, reuseInFlight: false });
      });
      t.after(() => { off(); runtime.invalidate(); });
      const start = runtime.start();
      const waiting = runtime.prepareCurrent(request);
      const ordinary = runtime.prepareCurrent();
      await start;
      assert.equal(triggered, true);
      const results = await Promise.all([waiting, ordinary, nested]);
      const ok = change === 'none';
      assert.deepEqual(results.map(r => r.status), Array(3).fill(ok ? 'ready' : 'unavailable'));
      for (const r of results) {
        if (ok) assert.equal(r.reachable.floors.length, 513);
        else assert.equal(r.reachable, null);
      }
      assert.equal((await instant).status, 'unavailable');
      if (!ok) {
        context.chat[3].swipes[0] = context.chat[3].mes;
        assert.notEqual(runtime.getState().memorySnapshotStatus, 'ready');
        const retry = runtime.start();
        assert.equal((await runtime.prepareCurrent(request)).status, 'ready');
        await retry;
      }
      assert.equal(runtime.getState().memorySyncStatus, 'idle');
      assert.deepEqual(h.calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
    });
  }
}

for (const platform of ['Windows', 'Android']) {
  test(platform + ' TT 基础读取期间宿主标识变化也解除同步，不接管另一次开档', async t => {
    mockWindowsTt(t).navigator.userAgentData = { platform };
    const ttTiming = createTtTiming();
    const { runtime, context, foundationRuntime, foundationState, reachable } = fixture({ migration: false, ttTiming });
    expandDisplayChat(reachable, context);
    let changed;
    runtime.bind({ eventTypes: { CHAT_CHANGED: 'open' }, eventSource: { on(name, fn) { if (name === 'open') changed = fn; } } });
    t.after(() => runtime.invalidate());
    foundationRuntime.inspect = async () => {
      context.userAvatar = 'changed-before-display.png';
      return { ...foundationState };
    };
    changed();
    await runtime.start();
    assert.equal(ttTiming.snapshot().open.display.invalidatedBy, 'persona');
    assert.equal(runtime.getState().memorySnapshotStatus, 'unavailable');
    assert.equal(runtime.getActivityState().busy, false);
    changed();
    assert.equal((await runtime.start()).memorySnapshotStatus, 'ready');
  });
}

// Release the independent identity read after the last yield, as on a cold TT open.
for (const platform of ['Windows', 'Android']) {
  for (const mode of ['identity', 'twice', 'avatar', 'binding', 'body', 'combined', 'revisionOnly', 'cold']) {
    test(platform + ' TT 开档末批后失效 ' + mode, async t => {
      mockWindowsTt(t).navigator.userAgentData = { platform };
      const timing = createTtTiming();
      const id = '76767676-1111-4111-8111-767676767676';
      const names = name => ({ currentNamesByEntityId: { [id]: name } });
      let finish, changed, report, reads = 0, inspections = 0;
      const ttTiming = { ...timing, begin() {
        const trace = timing.begin();
        return { ...trace, stage(key, ...args) {
          trace.stage(key, ...args);
          if (key === 'displayFloorsMs' && finish) {
            const release = finish;
            finish = null;
            if (['identity', 'twice', 'combined'].includes(mode)) runtime.setIdentityProjection(names('中途更新'));
            if (mode === 'avatar') context.userAvatar = 'other-avatar.png';
            if (mode === 'binding') context.chatMetadata.qianqianjie.chatId = 'changed';
            if (mode === 'revisionOnly') reachable.rootRevision++;
            if (['body','combined'].includes(mode)) context.chat[3].mes += '已变更';
            release(names('旧显示名'));
          }
        }};
      }};
      const { runtime, reachable, context, foundationRuntime, foundationState, calls } = fixture({
        migration: false, ttTiming, identityProjectionProvider: async () => {
          if (++reads === 1) return new Promise(resolve => { finish = resolve; });
          if (mode === 'twice' && reads === 2) runtime.setIdentityProjection(names('再次变化'));
          return names('新显示名');
        },
      });
      expandDisplayChat(reachable, context, mode === 'identity' ? 4702 : 513);
      reachable.entities.push({ id, entityType: 'person', displayName: '原名', aliases: [], recordStatus: 'active', specialRole: 'none' });
      reachable.checkpoint.id = reachable.root.headCheckpointId;
      foundationRuntime.subscribe = fn => { report = fn; };
      foundationRuntime.inspect = async () => { inspections++; report({ ...foundationState }); return { ...foundationState }; };
      runtime.bind({ eventTypes: { CHAT_CHANGED: 'open' }, eventSource: { on(name, fn) { if (name === 'open') changed = fn; } } });
      const states = [];
      const off = runtime.subscribe(state => states.push(state.memorySnapshotStatus));
      t.after(() => { off(); runtime.invalidate(); });
      changed();
      const starting = runtime.start();
      const firstSend = runtime.prepareCurrent({ allowRefresh: false, reuseInFlight: true,
        rootResult: { status: 'ready', revision: 1, data: { ...reachable.root } } });
      await starting;
      const send = await firstSend;
      const state = runtime.getState(), d = timing.snapshot().open.display;
      assert.equal(inspections, 1);
      const summary = describeTiming(timing.snapshot().open);
      if (mode === 'identity') assert.match(summary.显示校验, /重读一次.*已确认显示/);
      if (mode === 'avatar') assert.match(summary.显示校验, /未提交.*用户头像标识/);
      if (mode === 'cold') assert.equal(summary.显示校验, undefined);
      assert.equal(d.slices, mode === 'identity' ? 37 : 5);
      assert.equal(d.slicedFloors, reachable.floors.length);
      assert.notEqual(state.memorySnapshotStatus, 'syncing', JSON.stringify(d));
      assert.notEqual(state.memorySyncStatus, 'syncing');
      assert.equal(runtime.getActivityState().busy, false);
      if (mode === 'cold' || mode === 'identity') {
        assert.equal(d.commits, 1);
        assert.equal(d.retries, mode === 'cold' ? 0 : 1);
        assert.equal(reads, 1 + d.retries);
        assert.equal(state.memorySnapshotStatus, 'ready');
        assert.equal(state.memoryEntities[0].displayName, mode === 'cold' ? '旧显示名' : '新显示名');
        assert.equal(send.status, 'ready');
      } else {
        assert.equal(d.commits, 0);
        assert.ok(!states.includes('ready'));
        assert.notEqual(send.status, 'ready');
        assert.equal(state.memorySyncStatus, 'needsReview');
        assert.equal(state.memorySnapshotStatus, 'unavailable');
        assert.equal(reads, mode === 'twice' ? 2 : 1);
        assert.equal(d.invalidatedBy, ({ twice:'identity', avatar:'persona', binding:'binding', body:'hostView', combined:'hostView', revisionOnly:'graphVersion' })[mode]);
        context.chatMetadata.qianqianjie.chatId = CHAT;
        assert.equal((await runtime.refreshStatus({ preferCached: false })).memorySnapshotStatus, 'ready');
      }
      assert.deepEqual(calls, { putRecord: 0, commitRoot: 0, generateAnalysisTask: 0, generateUtilityTask: 0 });
    });
  }
}
