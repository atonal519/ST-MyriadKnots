import test from 'node:test';
import assert from 'node:assert/strict';
import { cseSelectionContext, historySelectionContext, scheduledHistorySelection } from '../src/v3/recall-selector.js';
import { selectRecallWithLlm } from '../src/v3/recall-llm-selector.js';
import { makeSource, queryContext } from './tt-recall-work-fixture.js';
import { rankRecallDocuments, tokenizeRecallText } from '../src/v3/recall-ranking.js';

test('TT 分片沿用整组评分和顺序，实体改名与人物变化重新参与选材', async t => {
  const key = '__TAURITAVERN__';
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  Object.defineProperty(globalThis, key, { configurable: true, value: { api: { extension: { store: {} } } } });
  const source = makeSource(540);
  const prompts = [];
  for (const edited of [false, true]) {
    if (edited) {
      source.entities[0].displayName = '月湾副馆长';
      source.entities[0].aliases.push('月湾档案员');
      source.cseChanges[1].after.text = '归还钥匙后仍有疑虑';
    }
    const sync = historySelectionContext(source, queryContext);
    assert.ok(sync.facts.some(value => value._entityText.includes(source.entities[0].displayName)));
    assert.deepEqual(await scheduledHistorySelection(source, queryContext), sync);
    const { changes } = cseSelectionContext(source, queryContext);
    assert.equal(changes.length, 18);
    const result = await selectRecallWithLlm({
      source, queryContext, contextSize: 32000,
      generateUtilityTask: async ({ taskMessages }) => {
        prompts.push(taskMessages[0].content);
        return { jsonData: { history_exclude_keys: [], state_exclude_keys: [] } };
      },
    });
    assert.equal(result.cseChanges.length, 18);
    assert.ok(result.injectionText.includes(source.entities[0].displayName));
  }
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], prompts[1]);
});

test('分片期间手停，下一段不再执行，接口返回后也不重发', async t => {
  for (const key of ['__TAURITAVERN__', 'scheduler', 'performance']) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  const install = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, value });
  install('__TAURITAVERN__', { api: { extension: { store: {} } } });
  const source = makeSource(540);
  for (const stage of ['history', 'characters', 'candidates', 'selection', 'background']) {
    let phase, time = 0, calls = 0, turns = 0;
    const controller = new AbortController();
    install('performance', { now: () => time += 7 });
    install('scheduler', { async yield() {
      if (phase === stage && ++turns === (stage === 'history' || stage === 'background' ? 2 : 1)) controller.abort();
    } });
    await assert.rejects(selectRecallWithLlm({ source, queryContext, contextSize: 32000, signal: controller.signal,
      onWorkPhase: value => { phase = value; },
      generateUtilityTask: async () => {
        calls++;
        return { jsonData: { history_exclude_keys: Array.from({ length: 46 }, (_, i) => 'R' + (i + 1)), state_exclude_keys: [] } };
      },
    }), { name: 'AbortError' }, stage);
    assert.equal(phase, stage);
    assert.equal(calls, ['selection', 'background'].includes(stage) ? 1 : 0);
  }
});

test('倒排评分保持空文档、重复词和多分支的原有 BM25 公式及累加顺序', () => {
  const documents = ['', 'ａｂ AB ab', '月湾访客归还馆藏钥匙', '访客访客', '完全无关', '钥匙归还 1234'].map((text, id) => ({ id, text }));
  const queries = [{ key: 'a', text: '归还 钥匙 访客 访客', weight: 3 }, { key: 'b', text: 'ab 1234 ab', weight: 2 }];
  const tokens = documents.map(row => tokenizeRecallText(row.text));
  const average = tokens.reduce((n, row) => n + row.length, 0) / documents.length;
  const ranked = rankRecallDocuments({ documents, queries });
  for (const query of queries) {
    const reference = tokens.map(row => {
      let score = 0, count = 0;
      for (const term of new Set(tokenizeRecallText(query.text))) {
        const frequency = row.filter(word => word === term).length;
        if (!frequency) continue;
        count++;
        const df = tokens.filter(words => words.includes(term)).length;
        const idf = Math.log(1 + (tokens.length - df + 0.5) / (df + 0.5));
        score += idf * ((frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * (row.length / average))));
      }
      return { score, count };
    });
    const divisor = Math.max(1, ...reference.map(item => item.score));
    for (const [i, entry] of ranked.entries()) {
      assert.equal(entry.documentLength, tokens[i].length);
      assert.equal(entry.branchRawScores[query.key], reference[i].score);
      assert.equal(entry.branchScores[query.key], reference[i].score / divisor);
      assert.equal(entry.branchMatchCounts[query.key], reference[i].count);
    }
  }
});
