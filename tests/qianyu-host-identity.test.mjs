import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatMemoryManagement } from '../src/chat-memory-management.js';
import { createChatSession } from '../src/chat-session.js';
import { readCurrentHost, readHostSnapshotState } from '../src/host-context.js';
import { createSettingsStore } from '../src/settings.js';
import { createApiResolver, createTaskRouter } from '../src/api-routing.js';
import { createCompactApiClient } from '../src/compact-api-client.js';
import { createQianyuRuntime } from '../src/v3/qianyu/runtime.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { assessMemoryCoverageFromHost } from '../src/v3/memory-coverage.js';
import { deriveUserIdentityProjection } from '../src/v3/entity-identity.js';
import { createMemoryAdapter } from '../src/v3/qianyu/memory-adapter.js';
import { readWrapperSource, wrapperSamples } from '../src/v3/qianyu/wrapper-plans.js';
import { createEchoWorkspaceStore } from '../src/v3/thread-echo/workspace.js';
import { captureHistoricalRebuildSources } from '../src/v3/historical-rebuild-sources.js';
import { readyFoundationRecords } from './helpers/production-entry-fixture.mjs';

const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

async function checkRuntimeTools({ session, store, memoryRuntime, settings, echoStore, hostSnapshot, sanitizerOptions, recent }) {
  const requests = [];
  const results = new Map();
  const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const answer = message => Response.json({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] });
  const compactClient = createCompactApiClient({ processingPrompt: () => '', async fetchImpl(url, options) {
    assert.equal(url, '/api/backends/chat-completions/generate');
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    requests.push(body);
    assert.equal(body.tool_choice, 'auto');
    for (const name of ['echo_scan', 'read_floor']) assert.ok(body.tools.some(tool => tool.function.name === name));
    for (const message of body.messages.filter(item => item.role === 'tool')) results.set(message.tool_call_id, JSON.parse(message.content));
    if (requests.length === 1) return answer({ content: null, tool_calls: [toolCall('scan-1', 'echo_scan', { limit: 3 })] });
    if (requests.length === 2) {
      const first = results.get('scan-1');
      assert.deepEqual(first.entries.map(row => row.messageIndex), [0, 2, 4]);
      assert.equal(first.covered, 3);
      assert.equal(first.total, 5);
      assert.equal(first.next, 3);
      return answer({ content: null, tool_calls: [toolCall('scan-2', 'echo_scan', { cursor: first.next, limit: 3 })] });
    }
    if (requests.length === 3) {
      const second = results.get('scan-2');
      assert.deepEqual(second.entries.map(row => row.messageIndex), [6, 8]);
      assert.equal(second.covered, 5);
      assert.equal(second.next, null);
      return answer({ content: null, tool_calls: [toolCall('floor-8', 'read_floor', { messageIndexes: [8] })] });
    }
    assert.equal(requests.length, 4);
    assert.ok(JSON.stringify(results.get('floor-8')).includes(recent));
    return answer({ content: '守门人已经归还缺角铜钥匙。' });
  } });
  const router = createTaskRouter({ resolver: createApiResolver({ settings }), compactClient });
  const runtime = createQianyuRuntime({ identity: session.identity, store, memoryRuntime, settings, echoStore, hostSnapshot, sanitizerOptions, generateQianyuTask: router.generateQianyuTask });
  const state = await runtime.send('查完所有回声目录，核对最后一楼的原文。');
  assert.equal(state.error, '', JSON.stringify([...results]));
  assert.equal(requests.length, 4);
  assert.equal(results.size, 3);
  assert.match(state.messages.at(-1).content, /守门人已经归还缺角铜钥匙。.*5\/5/su);
  assert.equal(state.proposals.length, 0);
}

test('三宿主千语复用主会话的当前头像，回声、原文和包裹符按实际宿主身份查证', async () => {
  const old = '使者把那枚缺角铜钥匙交给守门人，约好来年归还。';
  const recent = '来年到了，守门人将那枚缺角铜钥匙交给使者，履行归还约定。';
  const body = [old, '窗外下了雨。', '船夫正在喝茶。', '庭院里有鸽子。', recent];
  const chat = body.flatMap((mes, index) => [
    { is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0 },
    { is_user: true, mes: `继续${index}`, send_date: '2026-09-13T00:00:00.000Z' },
  ]);
  const seedHost = {
    characterId: 0, characters: [{ avatar: 'char.png', name: '角色' }], userAvatar: 'me.png',
    chatId: 'host-chat', chatMetadata: { qianqianjie: { schemaVersion: 2, chatId } },
    chat, getRequestHeaders: () => ({}),
  };
  const records = await readyFoundationRecords('Luker', seedHost, false, { expectedFloors: 5, summaries: true });
  const client = {
    async get(collection, key) {
      const record = records.get(`${collection}/${key}`);
      if (!record) throw Object.assign(Error('missing fixture record'), { status: 404 });
      return { schemaVersion: 1, revision: record.revision, generationId: '11111111-1111-4111-8111-111111111111',
        createdAt: '2026-09-13T00:00:00.000Z', updatedAt: '2026-09-13T00:00:00.000Z', data: structuredClone(record.data) };
    },
    async put() { assert.fail('只读调查不能写记录'); },
  };
  for (const hostName of ['Luker', 'SillyTavern', 'TauriTavern']) {
    const context = structuredClone({ ...seedHost, getRequestHeaders: undefined });
    delete context.userAvatar;
    context.personaId = 'semantic-persona-id';
    let currentAvatar = 'me.png';
    const globalRef = hostName === 'Luker' ? { Luker: { getContext: () => context } } :
      { SillyTavern: { getContext: () => context }, ...(hostName === 'TauriTavern' ? { __TAURITAVERN__: { api: {} } } : {}) };
    const hostAdapter = createHostAdapter({ globalRef, personaAvatarProvider: () => currentAvatar });
    const session = createChatSession({ contextProvider: hostAdapter.getIdentityContext });
    const identity = session.identity();
    assert.equal(identity.personaLocator, 'me.png');
    assert.equal(hostAdapter.snapshot().context, context);
    assert.equal(hostAdapter.getUserIdentity().personaIdentifier, 'semantic-persona-id');
    assert.equal(readHostSnapshotState(hostAdapter.snapshot()).personaAvatar, identity.personaLocator);
    assert.equal(captureHistoricalRebuildSources(hostAdapter.snapshot()).context.userAvatar, 'me.png');
    const store = createFoundationStore({ client, contextProvider: () => identity });
    const reachable = await store.readReachable({ mode: 'runtime' });
    assert.equal(reachable.status, 'ready');
    const sanitizerOptions = () => ({ keepTags: 'content' });
    const coverage = await assessMemoryCoverageFromHost({ reachable, snapshot: hostAdapter.snapshot(), sanitizerOptions: sanitizerOptions() });
    const identityProjection = deriveUserIdentityProjection(reachable);
    const memoryRuntime = { getQianshiSnapshot: () => ({}), getState: () => ({ rootRevision: reachable.rootRevision }),
      getManualReachable: () => reachable,
      getStorySourceSnapshot: () => ({ reachable, coverage, identityProjection, sanitizerOptions: sanitizerOptions() }) };
    const settings = createSettingsStore({ extensionSettings: { qianqianjie: { apiUrl: 'https://offline.invalid/v1', apiKey: 'fixture-key', apiModel: 'fixture-model', apiStream: false, apiQianqianjieRetryCount: 0 }, 'schedule-planner': { bodyWrappers: { keepTags: 'content', extraTags: 'sidebar' } } }, save() {} });
    const echoStore = createEchoWorkspaceStore({ client });
    const adapter = createMemoryAdapter({ store, memoryRuntime, settings, echoStore, identity, hostSnapshot: hostAdapter.snapshot, sanitizerOptions });
    const snapshot = await adapter.read();
    const first = await adapter.queryEcho(snapshot, 'echo_scan', { limit: 3 });
    const second = await adapter.queryEcho(snapshot, 'echo_scan', { cursor: first.next, limit: 3 });
    assert.equal(first.covered, 3, hostName);
    assert.equal(second.covered, 5, hostName);
    assert.equal(second.next, null);
    const links = await adapter.queryEcho(snapshot, 'echo_links', { messageIndexes: [8] });
    assert.ok(links.automatic.some(link => link.term === '缺角铜钥匙' && link.sourceMessageIndex === 0), hostName);
    const floor = await adapter.queryEvidence(snapshot, 'read_floor', { messageIndexes: [8] });
    assert.ok(JSON.stringify(floor).includes(recent), hostName);
    const wrappers = await readWrapperSource(settings, hostAdapter.snapshot, [8], identity);
    assert.equal(wrappers.samples.find(item => item.messageIndex === 8).raw, recent);
    await adapter.loadOptional(snapshot, 'wrappers', [8]);
    assert.equal(snapshot.wrappers.available, true);
    assert.ok(JSON.stringify(wrapperSamples(snapshot, { messageIndexes: [8], excerpt: true })).includes(recent));

    await checkRuntimeTools({ session, store, memoryRuntime, settings, echoStore, hostSnapshot: hostAdapter.snapshot, sanitizerOptions, recent });

    // Real changes to file, UUID, character or current avatar must still reject
    // the previously captured target, even when the semantic persona ID differs.
    const expectRejected = async () => {
      assert.throws(() => readCurrentHost(hostAdapter.snapshot, identity), /宿主聊天.*变化/);
      await assert.rejects(adapter.queryEvidence(snapshot, 'read_floor', { messageIndexes: [8] }), /宿主聊天.*变化/);
      await assert.rejects(readWrapperSource(settings, hostAdapter.snapshot, [8], identity), /宿主聊天.*变化/);
      await assert.rejects(adapter.queryEcho(await adapter.read(), 'echo_scan', {}), /宿主聊天.*变化/);
    };
    context.chatId = 'other-file';
    await expectRejected();
    context.chatId = 'host-chat';
    context.chatMetadata.qianqianjie.chatId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await expectRejected();
    context.chatMetadata.qianqianjie.chatId = chatId;
    context.characters[0].avatar = 'other.png';
    await expectRejected();
    context.characters[0].avatar = 'char.png';
    currentAvatar = 'another-persona.png';
    assert.equal(session.identity().personaLocator, currentAvatar);
    await expectRejected();
    currentAvatar = '';
    await expectRejected();
    currentAvatar = 'me.png';
    assert.equal(readCurrentHost(hostAdapter.snapshot, identity).chat, context.chat);
  }
});

test('缺少千千结UUID时完全重构可用当前头像准备目标', async () => {
  const context = {
    chatId: 'new-file', characterId: 0, characters: [{ avatar: 'char.png', name: '角色' }],
    personaId: 'semantic-persona-id', chatMetadata: {}, chat: [],
  };
  const hostAdapter = createHostAdapter({ globalRef: { Luker: { getContext: () => context } }, personaAvatarProvider: () => 'me.png' });
  const session = createChatSession({ contextProvider: hostAdapter.getIdentityContext });
  const stopAtCapture = Error('测试停止于目标材料准备');
  let captures = 0;
  const forbidden = () => assert.fail('准备测试不能访问文件或写记录');
  const manager = createChatMemoryManagement({
    client: { get: forbidden, list: forbidden, remove: forbidden }, session, hostAdapter,
    autoHideController: { stop: forbidden }, fetchImpl: forbidden, freshUuid: () => chatId,
    createHistoricalRebuild: forbidden,
    captureHistoricalRebuildSources(snapshot, options) {
      captures++;
      assert.equal(options.chatId, chatId);
      assert.equal(captureHistoricalRebuildSources(snapshot, options).context.userAvatar, 'me.png');
      throw stopAtCapture;
    },
  });
  await assert.rejects(manager.fullRebuild(null), error => error === stopAtCapture);
  assert.equal(captures, 1);
  assert.deepEqual(context.chatMetadata, {});
});
