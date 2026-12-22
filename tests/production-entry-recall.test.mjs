import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root, isolateBundle } from './helpers/production-entry-fixture.mjs';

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
    assert.equal(card.recallUi, undefined); card.toggle.click();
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
