import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { root, isPublicMapCatalogUrl, nativeJson, isolateBundle } from './helpers/production-entry-fixture.mjs';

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
  assert.ok([...result.ttRecords.keys()].some(key => key.includes('/w-')), 'TT production writes native pages');
  assert.ok(result.ttMaxWritesInFlight > 1 && result.ttMaxWritesInFlight <= 4);
  assert.ok(result.ttRootChecks.length > 0 && result.ttRootChecks.every(chatId => chatId === target));
  assert.equal(result.fetchRequests.some(request => request.url.includes('/api/plugins/st-bainiaodata')), false, '默认TT保存走真实装配的native适配器');
  assert.equal(result.fetchRequests.some(request => /generate|completion|openai|embedding/iu.test(request.url)), false);
});

test('TT production bridge allows Studio while an automatic trash page holds the native storage lock', async () => {
  await isolateBundle('SillyTavern', { enabled: true, tauri: true, fileOwnedIdentity: true, coreCacheEnabled: false, probeTtTrashStudio: true });
});

test('TT production bundle reads the file identity graph through native store without BaiNiao HTTP', async () => {
  const result = await isolateBundle('SillyTavern', { enabled: true, tauri: true, fileOwnedIdentity: true, omitUserAvatar: true });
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
  assert.deepEqual(result.fetchRequests.filter(request => isPublicMapCatalogUrl(request.url)), [], 'TT启动不读取地图目录');
  assert.equal(result.fetchRequests.length, 0, 'TT首屏不探测地图目录或本机私有诊断');
  assert.equal(result.localForageCreateCalls, 1, 'TT生产入口在实际账户和origin作用域下启用同一IndexedDB派生cache');
  assert.equal(result.interceptorType, 'function');
});

test('TT 2.4 managed hook registers in the production bundle and releases projected cards', async () => {
  const result=await isolateBundle('SillyTavern',{enabled:true,tauri:true,tauriManaged:true,fileOwnedIdentity:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(result.status,'evaluated');
  const selector='[data-qqj-inline-host="true"]';
  assert.ok(result.receiptDocument.chat.querySelectorAll(selector).length>0);
  assert.equal(result.observerInstances,0);
  assert.equal(result.fetchRequests.length,0);
  result.releaseManaged();
  assert.equal(result.receiptDocument.chat.querySelectorAll(selector).length,0);
});
