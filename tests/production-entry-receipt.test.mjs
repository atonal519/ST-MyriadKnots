import test from 'node:test';
import assert from 'node:assert/strict';
import { RECALL_RECEIPT_SCHEMA_VERSION, RECALL_STRATEGY_VERSION } from '../src/v3/recall-runtime.js';
import { estimateRecallTokens, recallBudget } from '../src/v3/recall-selector.js';
import { selectPrequel } from '../src/v3/recall-prequel.js';
import { isolateBundle } from './helpers/production-entry-fixture.mjs';

test('生产入口在宿主缩窗时展示单次重选按钮，点按本身不请求选材', async t => {
  for (const [host, tauri] of [['SillyTavern', false], ['Luker', false], ['SillyTavern', true]]) {
    await t.test(tauri ? 'TT' : host, async () => {
      const result = await isolateBundle(host, { enabled: true, tauri, legacyReceiptUi: true,
        legacyReceiptPrequelBudget: { contextSize: 8192, liveContextSize: 2048, text: '先前一起归档旧账。' } });
      const { intercept, warning, recallSlot, initialReceipt, receipt } = result.legacyReceiptPrequelBudgetResult;
      assert.equal(intercept.lastRecall.status, 'stale', JSON.stringify([intercept.lastRecall.skipReasons, intercept.lastRecall.timings?.timeOutcome, initialReceipt.injectionText.length]));
      assert.equal(recallSlot, '');
      assert.equal(receipt.receiptFingerprint, initialReceipt.receiptFingerprint);
      assert.match(warning.textContent, /可能产生选材和向量查询费用/);
      const button = warning.children.find(node => node.tagName === 'BUTTON');
      assert.equal(button?.textContent, '下次重新召回一次');
      const before = result.fetchRequests.length;
      button.emit('click', { stopPropagation() {} });
      assert.match(warning.textContent, /重新生成/);
      assert.equal(result.fetchRequests.length, before);
      assert.equal(result.numericRecallCalls, 0);
    });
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
      if (card?.projection?.rawReceiptAvailable === true) break;
      await new Promise(resolvePromise => setImmediate(resolvePromise));
    }
    assert.ok(card, `${hostGlobalName} 应由实际inline renderer挂载用户楼卡`);
    let publicSnapshot = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      publicSnapshot = result.getPublicSnapshot();
      if (publicSnapshot?.memory?.status === 'ready' && publicSnapshot.memory.syncStatus === 'idle') break;
      await new Promise(resolvePromise => setImmediate(resolvePromise));
    }
    assert.equal(publicSnapshot?.memory?.status, 'ready', `${hostGlobalName} 的已有记忆投影应完成准备`);
    assert.equal(publicSnapshot.memory.syncStatus, 'idle', `${hostGlobalName} 的既有记忆同步应处于空闲状态`);
    await new Promise(resolvePromise => setImmediate(resolvePromise));
    assert.ok(card.projection?.rawReceiptAvailable, `${hostGlobalName} 正式历史reader仍识别签名schema10回执`);
    assert.equal(card.recallUi, undefined); card.toggle.click();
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
    if (card?.projection?.stateItems?.length === 26) break;
    await new Promise(resolvePromise => setImmediate(resolvePromise));
  }
  assert.ok(card, '实际生产inline renderer应挂载回执楼卡');
  assert.match(receipt.injectionText, /本轮资料范围：已稳定到 AI #70。/u, `${hostGlobalName} 正式formatter应写入资料范围行`);
  assert.equal(card.projection?.protocolRecognized, true, `${hostGlobalName} 生产inline projector应接受范围行`);
  assert.equal(card.projection?.storylineGroups.length, 8, `${hostGlobalName} 生产inline projector应保留全部剧情线`);
  assert.equal(receipt.selectedFloors.length, 1, `${hostGlobalName} 生产封签应保留一个正式格式化的旧事来源楼`);
  assert.equal(card.projection?.historyGroups.length, 1, `${hostGlobalName} 生产inline projector应恢复旧事来源组`);
  assert.equal(card.recallUi, undefined); card.toggle.click();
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
