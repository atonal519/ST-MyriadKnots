// Synthetic TT only. No global host, real chat, browser storage or network access.
import { createBackendClient } from '../../src/backend-client.js';
import { createTauriBackendFetch } from '../../src/tauri-backend.js';
import { createChatBranchInitializer } from '../../src/v3/chat-branch-inheritance.js';
import { createFoundationRuntime } from '../../src/v3/foundation-runtime.js';
import { preparedFloorBatchSizes } from '../../src/v3/prepared-floor-batches.js';
import { createV3MemoryRuntime } from '../../src/v3/memory-runtime.js';
import { createFoundationStore } from '../../src/v3/foundation-store.js';
import { createHostAdapter } from '../../src/v3/host-adapter.js';
import { createExtractorEnvelope, normalizeExtractorResponse } from '../../src/v3/extractor.js';
import { createChatIdentityCoordinator } from '../../src/chat-identity.js';
import { createChatSession } from '../../src/chat-session.js';
import { createMemoryTransfer } from '../../src/memory-transfer.js';
import { reviewedCsePacket } from '../../tests/helpers/reviewed-cse-packet.mjs';
import { createHistoryLab, BLOCKS } from './adapter.mjs';
import { packedSegments } from './packs6.mjs';
import { checkpointStore } from './checkpoint5.mjs';
import { sizeOf, pagedStore } from '../../src/tt-pages.js';
import { isolateRuns, WIDE_RUN_BYTES } from './runs7.mjs';
import { admission, checkedPages } from './encoded7.mjs';

export const NOW = '2026-12-23T00:00:00.000Z';
const now = () => new Date(NOW);
export const uuid = n => n.toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000';
const seq = (i = 1000) => () => uuid(++i);
export const A = uuid(1), B = uuid(2), C = uuid(3), D = uuid(4);
const logger = { warn() {} };
const ensure = ok => { if (!ok) throw new Error('Synthetic host invariant failed'); };
export const fileKey = ({ namespace, table, key }) => [namespace, table, key].join('/');
const sorted = x => Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object'
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, sorted(x[k])])) : x;

export function device(cow = true, files = new Map(), checkpoint = null, decorate = x => x) {
  const io = { reads: 0, writes: 0, bytes: 0, deletes: 0 };
  const native = {
    async listTables({ namespace }) {
      return [...new Set([...files.keys()].filter(k => k.startsWith(namespace + '/')).map(k => k.split('/')[1]))];
    },
    async listKeys(o) {
      const prefix = fileKey({ ...o, key: '' });
      return [...files.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    },
    async tryGetJson(o) {
      io.reads++;
      const v = files.get(fileKey(o));
      return v === undefined ? { found: false } : { found: true, value: structuredClone(v) };
    },
    async setJson(o) {
      const name = fileKey(o);
      if (o.namespace === BLOCKS) ensure(!files.has(name));
      io.writes++; io.bytes += sizeOf(o.value);
      files.set(name, sorted(o.value));
    },
    async deleteJson(o) {
      ensure(o.namespace !== BLOCKS);
      io.deletes++; files.delete(fileKey(o));
    },
  };
  const globalRef = { crypto: globalThis.crypto, __TAURITAVERN__: { api: { extension: { store: native } } } };
  const retry=checkpoint==='runsHotRetry';
  const wide=checkpoint==='runs64'||checkpoint==='runsHot'||retry;
  const lab = cow ? createHistoryLab(cow,wide?WIDE_RUN_BYTES:undefined) : null;
  const events=[];
  let decorated;
  const create=(paged,native)=>{
    const isolate=checkpoint==='runs'||wide;
    const packed=isolate||checkpoint==='packed'||checkpoint==='encoded';
    const budget=checkpoint==='encoded';
    const base=lab.adapter(budget?checkedPages(native):paged,native);
    return decorate(checkpointStore(isolate?isolateRuns(base,checkpoint==='runsHot'||retry,retry):base,
      packed?packedSegments(native):native,packed?'segments':checkpoint,events,budget?admission:null));
  };
  const labAdapter=checkpoint ? Object.assign((paged,native)=>decorated??=create(paged,native),{keyFor:lab.adapter.keyFor}) : lab?.adapter;
  const transport = createTauriBackendFetch({ globalRef, labAdapter });
  const client = createBackendClient({ fetchImpl: transport });
  const adapter=()=>labAdapter(pagedStore(native),native);
  return { lab, client, io, files, native, transport, events, adapter, globalRef, cold: () => device(cow, files, checkpoint) };
}
const character = { name: '角色', avatar: 'test.png', data: { description: '合成角色' } };
const identity = (id, name) => ({ hostChatId: name, chatId: id, characterLocator: character.avatar, personaLocator: 'test-user.png' });
export function context(id, name, chat) {
  return { characterId: 0, groupId: null, characters: [character], userAvatar: 'test-user.png', name1: '用户', name2: character.name,
    chatId: name, chat, chatMetadata: { integrity: uuid(999), qianqianjie: {
      schemaVersion: 2, chatId: id, file: { hostChatId: name, characterLocator: character.avatar } } },
    async saveChat() { return true; }, async saveMetadata() {}, getRequestHeaders() { return {}; },
    getWorldInfoNames() { return []; }, async loadWorldInfoBatch() { return new Map(); } };
}
const host = raw => createHostAdapter({ globalRef: { SillyTavern: { getContext: () => raw } } });
function chatApi(raw) {
  let file = structuredClone([{ chat_metadata: raw.chatMetadata }, ...raw.chat]);
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    ensure(body.file_name === raw.chatId && body.avatar_url === character.avatar);
    if (url === '/api/chats/get') return Response.json(file);
    ensure(url === '/api/chats/save' && body.force === false);
    file = body.chat;
    return Response.json({ ok: true, integrity: file[0].chat_metadata.integrity });
  };
}
const storeFor = (device, id, name) => createFoundationStore({ client: device.client, contextProvider: () => identity(id, name) });
export async function graph(dev, raw) {
  return storeFor(dev, raw.chatMetadata.qianqianjie.chatId, raw.chatId).readReachable({ mode: 'full' });
}
export const runtime = (dev, raw, start = 1000) => {
  const store = storeFor(dev, raw.chatMetadata.qianqianjie.chatId, raw.chatId);
  if (dev.batchSize) preparedFloorBatchSizes.set(store, dev.batchSize);
  const hostAdapter = host(raw);
  const foundation = createFoundationRuntime({ store, hostAdapter, contextProvider: () => raw, now, newUuid: seq(start), logger });
  return { store, hostAdapter, foundation };
};
export async function editor(dev, raw, aggregate = false) {
  const { store, hostAdapter, foundation } = runtime(dev, raw);
  ensure((await foundation.start()).status === 'ready');
  const memory = createV3MemoryRuntime({ foundationRuntime: foundation, store, hostAdapter,
    automationSettings: () => ({ enabled: false, batchSize: 1 }), newUuid: seq(100000), logger,
    generateAnalysisTask: async options => ({ jsonData: reviewedCsePacket(options) }),
    generateUtilityTask: async () => ({ jsonData: { summary: '多楼合并摘要：后续情节。' } }) });
  await memory.start();
  if (aggregate) await memory.startHistoricalRebuild({ aggregate: true });
  return memory;
}
export async function seed(dev, count = 12, { aggregate = false, repeat = 1, messages = null, missing = -1 } = {}) {
  const chat = [{ is_user: true, mes: '开场', send_date: 'start' }];
  for (let i = 1; i <= count; i++) {
    const mes = ('第' + i + '层合成正文。').repeat(repeat);
    chat.push({ is_user: false, is_system: false, mes, swipes: [mes], swipe_id: 0 },
      { is_user: true, is_system: false, mes: '继续' + i, send_date: 'user-' + i });
  }
  const raw = context(A, '原聊天', messages ?? chat);
  const { store, foundation } = runtime(dev, raw);
  ensure((await foundation.start()).status === 'ready');
  const g = await store.readReachable();
  ensure(g.floors.length === count);
  for (const f of g.floors) raw.chat[f.hostLocator.messageIndex].extra = { ...raw.chat[f.hostLocator.messageIndex].extra,
    qianqianjie_floor: { schemaVersion: 1, chatId: A, floorId: f.id } };
  if (aggregate) {
    await editor(dev, raw, true);
    return raw;
  }
  // Same producer and checkpoint linkage as tests/v3-chat-fork.test.mjs.
  const ids = [], coll = 'chat-' + A;
  for (let i = 0; i < count; i += 64) {
    const batch = [];
    for (const floor of g.floors.slice(i, i + 64)) {
      const envelope = await createExtractorEnvelope({ batchId: floor.id, chatId: A, narrativeGeneration: g.root.narrativeGeneration,
        checkpointId: g.checkpoint.id, floor });
      const { memory } = await normalizeExtractorResponse({ envelope, floor, response: { summary: '摘要' + floor.assistantSeq },
        existingEntities: [], now: NOW, expectedScope: envelope.scope });
      if(floor.assistantSeq===missing)continue;
      ids.push(memory.id);
      batch.push({ recordId: 'v3-floor-memory-' + memory.id, data: memory, expectedRevision: 0 });
    }
    const result = await dev.client.putMany(coll, batch);
    ensure(result.every(row => row.status === 200));
  }
  for (const key of ['v3-checkpoint-' + g.checkpoint.id, 'v3-root']) {
    const { data, revision } = await dev.client.get(coll, key);
    if (key !== 'v3-root') data.producedRefs.floorMemories = ids;
    data.capabilities.memoryReady = true;
    await dev.client.put(coll, key, data, revision);
  }
  return raw;
}
export async function branch(dev, parent, id, { cut = Infinity, omit = [], name = 'branch-' + id.slice(0, 8) } = {}) {
  const raw = context(id, name, structuredClone(parent.chat.filter((_, i) => i <= cut * 2 && !omit.includes(Math.ceil(i / 2)))));
  raw.chatMetadata = structuredClone(parent.chatMetadata);
  raw.chatMetadata.main_chat = parent.chatId;
  const sourceChatId = raw.chatMetadata.qianqianjie.chatId;
  const initialize = createChatBranchInitializer({ client: dev.client, hostAdapter: host(raw), fetchImpl: chatApi(raw), coreRecordCacheProvider: () => dev.coreCache ?? null, now });
  const run = () => initialize({ raw, sourceChatId, targetChatId: id, createdAt: NOW,
    host: { hostChatId: name, characterAvatar: character.avatar, personaAvatar: raw.userAvatar } });
  const result = dev.lab ? await dev.lab.fork(sourceChatId, id, run) : await run();
  ensure(result.persistedIdentity === id && raw.chatMetadata.qianqianjie.chatId === id);
  return raw;
}
export async function transfer(dev, raw, newId = D) {
  const identityCoordinator = createChatIdentityCoordinator({ client: dev.client });
  const session = createChatSession({ contextProvider: () => raw, identityCoordinator });
  await session.prepare();
  return createMemoryTransfer({ client: dev.client, session, hostAdapter: host(raw),
    sanitizerOptions: () => ({}), fetchImpl: chatApi(raw), freshUuid: () => newId,
    onSettled: async () => { session.invalidate(); await session.prepare(); } });
}
