import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompactApiClient, normalizeApiUrl, parseJsonOutput } from '../src/compact-api-client.js';
import { parseJsonWithSafeTrailingCommas, parseJsonWithSymbolRepair, repairJsonWithUniqueMissingObjectClose } from '../src/json-symbol-repair.js';
import { createApiTools, createTaskRouter } from '../src/api-routing.js';
import { readCombinedPacket } from '../src/v3/combined-task.js';
import { buildExtractorSystemPrompt } from '../src/v3/extractor.js';
import { BASE_PROCESSING_PROMPT, resolveProcessingPrompt, withBaseProcessingPrompt } from '../src/internal-processing-prompt.js';
import { publicErrorMessage } from '../src/public-error.js';

const config = overrides => ({ url: 'https://api.example.test', key: 'TEST_KEY', model: 'compact-model', excludeParams: [], timeoutSec: 5, stream: false, ...overrides });

test('等待诊断沿原budget记录fetch正文流阶段，取消保留等待处且不采请求材料', async t => {
  const cases = [['fetch', true], ['responseBody', true], ['sseBody', true], ['responseBody', false]];
  for (const [phase, knownNetworkWait] of cases) await t.test(knownNetworkWait ? phase : 'opaque JSON read', async () => {
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    const pending = () => { started(); return new Promise(() => {}); };
    const budget = { remaining: 3, used: 0, diagnostic: { startedAt: Date.now(), phase: 'preparing', outcome: 'running' } };
    const controller = new AbortController();
    const client = createCompactApiClient({ timeoutMs: () => 1000, fetchImpl: () => phase === 'fetch' ? pending()
      : phase === 'responseBody' ? { ok: true, [knownNetworkWait ? 'arrayBuffer' : 'json']: pending }
        : { ok: true, headers: { get: () => 'text/event-stream' }, body: { getReader: () => ({ read: pending, cancel() {}, releaseLock() {} }) } } });
    const settled = client.generateTask({ config: config({ stream: phase === 'sseBody' }), taskMessages: [{ role: 'user', content: 'PRIVATE_BODY' }], signal: controller.signal, transportBudget: budget }).catch(error => error);
    try {
      await ready;
      assert.equal(budget.diagnostic.phase, phase);
      assert.equal(budget.used, 1);
      assert.equal(budget.diagnostic.timeoutMs, 1000);
      assert.equal(client.isWaitingForReply(budget), knownNetworkWait);
      assert.equal(client.hasStudioBlockingActivity(new Set([budget])), !knownNetworkWait);
      assert.equal(client.hasStudioBlockingActivity(new Set()), true);
    } finally { controller.abort(); await settled; }
    assert.equal(client.isWaitingForReply(budget), false);
    assert.equal(client.hasStudioBlockingActivity(new Set()), false);
    assert.equal(budget.diagnostic.phase, phase);
    assert.equal(budget.diagnostic.outcome, 'cancelled');
    assert.doesNotMatch(JSON.stringify(budget.diagnostic), /PRIVATE_BODY|TEST_KEY|https:|compact-model/u);
  });
});

test('Studio 只放行已确认来源且独占预算的等待请求', async () => {
  const bodyRead = Promise.withResolvers();
  const body = Promise.withResolvers();
  const budget = { remaining: 3, used: 0 };
  const approved = new Set([budget]);
  const controller = new AbortController();
  const client = createCompactApiClient({ fetchImpl: async (_path, options) => {
    const label = JSON.parse(options.body).messages[1].content;
    if (label === 'earlier') {
      return { ok: true, arrayBuffer() { bodyRead.resolve(); return body.promise; } };
    }
    return jsonResponse({ choices: [{ message: { content: 'OK' } }] });
  } });
  const run = (content, transportBudget) => client.generateTask({ config: config(),
    taskMessages: [{ role: 'user', content }], transportBudget, signal: controller.signal, parseMode: 'semantic' });
  const earlier = run('earlier', budget);
  try {
    assert.equal(client.isWaitingForReply(budget), false, '准备阶段尚未等待网络');
    await bodyRead.promise;
    assert.equal(client.hasStudioBlockingActivity(approved), false);
    const foreign = run('connection check', null);
    assert.equal(client.isWaitingForReply(budget), true);
    assert.equal(client.hasStudioBlockingActivity(approved), true, '另一份预算的准备工作也须计入');
    await foreign;
    const duplicate = run('duplicate', budget);
    assert.equal(client.isWaitingForReply(budget), false);
    assert.equal(client.hasStudioBlockingActivity(approved), true, '同一份预算被多次使用时无法证明独占');
    await duplicate;
    assert.equal(client.hasStudioBlockingActivity(approved), false);
    body.resolve(new TextEncoder().encode('{"choices":[{"message":{"content":"完成"}}]}').buffer);
    assert.equal((await earlier).textData, '完成');
    assert.equal(client.hasStudioBlockingActivity(approved), false);
  } finally {
    controller.abort();
    await earlier.catch(() => {});
  }
});

test('附加参数走宿主自定义通道，保留独立凭证、材料与 schema；排除参数最后生效', async () => {
  const bodies = [];
  const client = createCompactApiClient({ fetchImpl: async (_path, options) => { bodies.push(JSON.parse(options.body)); return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }); } });
  const additional = '{"thinking":{"type":"disabled"},"seed":42,"temperature":0.1}';
  await client.generateTask({ config: config({ model: 'glm-5.2', qqjAdditionalParams: additional, excludeParams: ['seed', 'custom_include_headers', 'custom_url', 'custom_include_body'] }),
    taskMessages: [{ role: 'user', content: 'only supplied evidence' }], jsonSchema: { name: 'memory', value: { type: 'object' }, strict: true } });
  const body = bodies[0];
  assert.equal(body.chat_completion_source, 'custom');
  assert.equal(body.custom_url, 'https://api.example.test/v1');
  assert.deepEqual(JSON.parse(body.custom_include_headers), { Authorization: 'Bearer TEST_KEY' });
  assert.deepEqual(JSON.parse(body.custom_include_body), { thinking: { type: 'disabled' }, temperature: 0.1 });
  assert.equal(body.messages[1].content, 'only supplied evidence');
  assert.deepEqual(body.json_schema, { name: 'memory', value: { type: 'object' }, strict: true });
  assert.equal(body.model, 'glm-5.2');
  assert.equal(Object.hasOwn(body, 'proxy_password'), false);
  await client.generateTask({ config: config({ qqjAdditionalParams: '{"thinking":{"type":"disabled"}}', excludeParams: ['thinking'] }), taskMessages: [] });
  await client.generateTask({ config: config({ qqjAdditionalParams: ' {} ' }), taskMessages: [] });
  for (const unchanged of bodies.slice(1)) {
    assert.equal(unchanged.chat_completion_source, 'openai');
    assert.equal(unchanged.proxy_password, 'TEST_KEY');
    assert.equal(Object.hasOwn(unchanged, 'custom_include_body'), false);
  }
});

test('非法附加 JSON、危险对象键或试图改任务归属时在请求前拒绝，不调用模型', async () => {
  let calls = 0;
  const client = createCompactApiClient({ fetchImpl: async () => { calls++; throw new Error('must not send'); } });
  for (const qqjAdditionalParams of ['{bad}', '[]', 'false', 'null', '{"model":"another"}', '{"messages":[]}', '{"stream":true}', '{"response_format":{}}', '{"custom_url":"https://other.test"}', '{"thinking":{"__proto__":{}}}', '{"temperature":1e999}']) {
    await assert.rejects(client.generateTask({ config: config({ qqjAdditionalParams }), taskMessages: [] }), TypeError);
  }
  assert.equal(calls, 0);
});

test('GPT-6输出上限使用completion字段，避免原400且只发送一次', async () => {
  let calls = 0;
  const client = createCompactApiClient({ fetchImpl: async (_path, options) => {
    calls += 1;
    const body = JSON.parse(options.body);
    if (Object.hasOwn(body, 'max_tokens')) return jsonResponse({ error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } }, 400);
    if (Object.hasOwn(body, 'temperature')) return jsonResponse({ error: { message: "Unsupported parameter: 'temperature' is not supported with this reasoning mode." } }, 400);
    assert.equal(body.max_completion_tokens, 12000);
    return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
  } });
  assert.deepEqual((await client.generateTask({ config: config({ model: 'gpt-6-luna' }), taskMessages: [] })).jsonData, { ok: true });
  assert.equal(calls, 1);
});

test('输出上限按已知模型系列选择字段，旧模型与未知别名保留原字段', async t => {
  for (const [model, field] of [
    ['gpt-5', 'max_completion_tokens'], ['gpt-5.1-mini', 'max_completion_tokens'],
    ['gpt-6-luna', 'max_completion_tokens'], ['openai/gpt-6-luna', 'max_completion_tokens'],
    [' OPENAI/GPT-5.2-2026-10-01 ', 'max_completion_tokens'],
    ['o1', 'max_completion_tokens'], ['o1-preview', 'max_completion_tokens'],
    ['o3-mini', 'max_completion_tokens'], ['openai/o4-mini', 'max_completion_tokens'],
    ['gpt-4o-mini', 'max_tokens'], ['glm-5.2', 'max_tokens'], ['private-model', 'max_tokens'],
    ['gpt-50', 'max_tokens'], ['o10', 'max_tokens'],
  ]) await t.test(model, async () => {
    let calls = 0;
    const client = createCompactApiClient({ fetchImpl: async (_path, options) => {
      calls += 1;
      const body = JSON.parse(options.body);
      assert.equal(body.chat_completion_source, 'openai');
      assert.deepEqual(Object.keys(body).filter(key => ['max_tokens', 'max_completion_tokens'].includes(key)), [field]);
      assert.equal(body[field], 16000);
      return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
    } });
    await client.generateTask({ config: config({ model }), taskMessages: [], maxTokens: 16000 });
    assert.equal(calls, 1);
  });
});

test('输出上限尊重排除后的显式附加字段，普通与自定义上游合并后互斥', async t => {
  const cases = [
    { name: '旧模型显式completion', model: 'gpt-4o-mini', additional: { max_completion_tokens: 321 }, expected: { max_completion_tokens: 321 } },
    { name: '新模型显式legacy', additional: { max_tokens: 654 }, expected: { max_tokens: 654 } },
    { name: '两者显式以completion为准', additional: { max_tokens: 654, max_completion_tokens: 321 }, expected: { max_completion_tokens: 321 } },
    { name: '显式零值', additional: { max_completion_tokens: 0 }, expected: { max_completion_tokens: 0 } },
    { name: '显式null', additional: { max_tokens: null }, expected: { max_tokens: null } },
    { name: '先排除completion后采用显式legacy', additional: { max_tokens: 654, max_completion_tokens: 321 }, excluded: ['max_completion_tokens'], expected: { max_tokens: 654 } },
    { name: '先排除legacy后采用显式completion', additional: { max_tokens: 654, max_completion_tokens: 321 }, excluded: ['max_tokens'], expected: { max_completion_tokens: 321 } },
    { name: '排除新模型默认字段', excluded: [' max_completion_tokens '], expected: {} },
    { name: '排除旧模型默认字段', model: 'gpt-4o-mini', excluded: ['max_tokens'], expected: {} },
    { name: '排除旧字段不影响新默认', excluded: ['max_tokens'], expected: { max_completion_tokens: 12000 } },
    { name: '排除显式字段后使用未排除默认', additional: { max_tokens: 654 }, excluded: ['max_tokens'], expected: { max_completion_tokens: 12000 } },
    { name: '排除两个字段', additional: { max_tokens: 654, max_completion_tokens: 321 }, excluded: ['max_tokens', 'max_completion_tokens'], expected: {} },
  ];
  for (const item of cases) for (const extra of [false, true]) await t.test(`${item.name}/${extra ? 'custom' : 'token only'}`, async () => {
    let calls = 0;
    const additional = { ...(item.additional ?? {}), ...(extra ? { seed: 42 } : {}) };
    const client = createCompactApiClient({ fetchImpl: async (_path, options) => {
      calls += 1;
      const body = JSON.parse(options.body);
      const included = JSON.parse(body.custom_include_body ?? '{}');
      const upstream = { ...body, ...included };
      assert.deepEqual(Object.fromEntries(Object.entries(upstream).filter(([key]) => ['max_tokens', 'max_completion_tokens'].includes(key))), item.expected);
      for (const field of item.excluded ?? []) {
        assert.equal(Object.hasOwn(body, field.trim()), false);
        assert.equal(Object.hasOwn(included, field.trim()), false);
      }
      if (extra) { assert.equal(body.chat_completion_source, 'custom'); assert.equal(included.seed, 42); }
      return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
    } });
    await client.generateTask({ config: config({ model: item.model ?? 'gpt-6-luna', qqjAdditionalParams: JSON.stringify(additional), excludeParams: item.excluded ?? [] }), taskMessages: [] });
    assert.equal(calls, 1);
  });
});

test('推理系列省略程序默认温度，显式温度与none推理配置沿用当前参数', async t => {
  const cases = [
    { name: 'Luna服务默认推理', model: 'gpt-6-luna' },
    { name: 'GPT5服务默认推理', model: 'openai/gpt-5.2' },
    { name: 'o系列默认推理', model: 'o3-mini' },
    { name: '显式非none推理', additional: { reasoning_effort: 'medium' } },
    { name: 'none推理保留自动温度', additional: { reasoning_effort: 'none' }, expected: 0.2 },
    { name: '被排除的none无效', additional: { reasoning_effort: 'none' }, excluded: ['reasoning_effort'] },
    { name: '配置温度零值', temperature: 0, expected: 0 },
    { name: '配置显式温度', temperature: 0.63, expected: 0.63 },
    { name: '附加温度优先', temperature: 0.63, additional: { temperature: 0.4 }, expected: 0.4 },
    { name: '附加温度零值', additional: { temperature: 0 }, expected: 0 },
    { name: '附加温度null', additional: { temperature: null }, expected: null },
    { name: '清空配置温度', temperature: '' },
    { name: '无效配置温度', temperature: true },
    { name: '温度排除优先', temperature: 0.63, additional: { reasoning_effort: 'none', temperature: 0.4 }, excluded: ['temperature'] },
    { name: '旧模型保留自动温度', model: 'gpt-4o-mini', expected: 0.2 },
    { name: '未知模型保留自动温度', model: 'private-model', expected: 0.2 },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    let calls = 0;
    const client = createCompactApiClient({ fetchImpl: async (_path, options) => {
      calls += 1;
      const body = JSON.parse(options.body);
      const upstream = { ...body, ...JSON.parse(body.custom_include_body ?? '{}') };
      assert.equal(Object.hasOwn(upstream, 'temperature'), Object.hasOwn(item, 'expected'));
      assert.equal(upstream.temperature, item.expected);
      return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
    } });
    await client.generateTask({ config: config({ model: item.model ?? 'gpt-6-luna', qqjTemperature: item.temperature, qqjAdditionalParams: JSON.stringify(item.additional ?? {}), excludeParams: item.excluded ?? [] }), taskMessages: [] });
    assert.equal(calls, 1);
  });
});

test('分析副API召回与连接测试共享输出上限兼容且各发送一次', async () => {
  const requests = [];
  const client = createCompactApiClient({ fetchImpl: async (path, options) => {
    const body = JSON.parse(options.body);
    const upstream = { ...body, ...JSON.parse(body.custom_include_body ?? '{}') };
    requests.push({ path, upstream });
    assert.equal(Object.hasOwn(upstream, 'max_tokens'), false);
    return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
  } });
  const route = source => ({ kind: 'independent', source, sourceLabel: source, config: config({ model: 'gpt-6-luna', qqjAdditionalParams: source === 'recall' ? '{"max_completion_tokens":4321}' : '' }) });
  const router = createTaskRouter({ compactClient: client, resolver: { resolve: () => route('analysis'), resolveUtility: () => route('utility'), resolveRecall: () => route('recall') } });
  for (const method of ['generateAnalysisTask', 'generateUtilityTask', 'generateRecallTask']) {
    const result = await router[method]({ taskMessages: [], maxTokens: 16000 });
    assert.equal(result.taskMetadata.transportAttempts, 1);
  }
  await client.testConnection({ config: config({ model: 'gpt-6-luna' }) });
  assert.equal(requests.length, 4);
  assert.ok(requests.every(request => request.path === '/api/backends/chat-completions/generate'));
  assert.deepEqual(requests.map(request => request.upstream.max_completion_tokens), [16000, 16000, 4321, 12000]);
  assert.ok(requests.every(request => !Object.hasOwn(request.upstream, 'temperature')));
});
const jsonResponse = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const sseResponse = (chunks, contentType = 'text/event-stream') => {
  const encoder = new TextEncoder(); let index = 0;
  return { ok: true, status: 200, headers: { get: () => contentType }, body: { getReader: () => ({ read: async () => index < chunks.length ? { done: false, value: encoder.encode(chunks[index++]) } : { done: true } }) } };
};

test('HTTP200原生错误包按明确失败原因分类，不记录推断状态或新增请求', async t => {
  const cases = [
    [{ message: 'Unauthorized' }, 'QQJ_AUTH'],
    [{ message: 'Forbidden' }, 'QQJ_AUTH'],
    [{ message: 'Too Many Requests' }, 'QQJ_RATE_LIMIT'],
    [{ message: 'Bad Request' }, 'QQJ_REQUEST_FORMAT'],
    [{ message: 'Not Found' }, 'QQJ_NOT_FOUND'],
    [{ message: 'Service Unavailable' }, 'QQJ_SERVER'],
    [{ code: 'invalid_api_key', message: 'upstream rejected credential' }, 'QQJ_AUTH'],
    [{ status: 'RESOURCE_EXHAUSTED' }, 'QQJ_RATE_LIMIT'],
    [{ status: 'INVALID_ARGUMENT' }, 'QQJ_REQUEST_FORMAT'],
    [{ code: 'model_not_found' }, 'QQJ_NOT_FOUND'],
    [{ message: 'unrecognized upstream failure' }, 'QQJ_UPSTREAM'],
    ['unrecognized upstream failure', 'QQJ_UPSTREAM'],
  ];
  for (const stream of [false, true]) for (const [error, code] of cases) await t.test(`${stream ? 'stream JSON' : 'JSON'} ${JSON.stringify(error)}`, async () => {
    let calls = 0, waits = 0;
    const budget = { remaining: 3, used: 0, diagnostic: {} };
    const client = createCompactApiClient({ retryWait: async () => { waits++; }, fetchImpl: async () => { calls++; return { ...jsonResponse({ error, quota_error: false }), headers: { get: () => 'application/json; charset=utf-8' } }; } });
    await assert.rejects(client.generateTask({ config: config({ stream }), taskMessages: [], transportBudget: budget }), failure => {
      assert.equal(failure.code, code);
      assert.equal(Object.hasOwn(failure, 'status'), false);
      assert.equal(Object.hasOwn(failure, 'httpStatus'), false);
      assert.equal(budget.diagnostic.error.httpStatus, null);
      assert.notEqual(publicErrorMessage(failure), '模型没有返回可用结果，请重试。');
      if (code === 'QQJ_UPSTREAM') assert.equal(publicErrorMessage(failure), 'API 请求失败，上游返回了错误。');
      return true;
    });
    assert.equal(calls, 1); assert.equal(waits, 0); assert.equal(budget.used, 1);
  });
});

test('HTTP200原生错误包保留明确数字状态，真实HTTP非2xx映射和重试不变', async () => {
  for (const [error, status, code] of [[{ status: 401 }, 401, 'QQJ_AUTH'], [{ code: 422 }, 422, 'QQJ_REQUEST_FORMAT'], [{ status: '503' }, 503, 'QQJ_SERVER']]) {
    let calls = 0;
    const client = createCompactApiClient({ retryWait: async () => assert.fail('200错误包不重试'), fetchImpl: async () => { calls++; return jsonResponse({ error }); } });
    await assert.rejects(client.generateTask({ config: config(), taskMessages: [] }), failure => failure.code === code && failure.httpStatus === status && failure.status === status);
    assert.equal(calls, 1);
  }
  for (const [status, code, expectedCalls] of [[401, 'QQJ_AUTH', 1], [400, 'QQJ_REQUEST_FORMAT', 1], [429, 'QQJ_RATE_LIMIT', 3], [503, 'QQJ_SERVER', 3]]) {
    let calls = 0;
    const client = createCompactApiClient({ retryWait: async () => {}, fetchImpl: async () => { calls++; return jsonResponse({ error: { message: 'upstream failure' } }, status); } });
    await assert.rejects(client.generateTask({ config: config(), taskMessages: [] }), failure => failure.code === code && failure.httpStatus === status);
    assert.equal(calls, expectedCalls);
  }
});

test('HTTP200原生错误包优先于伪成功choices，错误详情经路由后仍不回显原始材料', async () => {
  const body = { error: { code: 'https://private.test/secret', status: 'TEST_KEY', message: 'Unauthorized; TEST_KEY; private story body; https://private.test', raw_response: 'RAW_RESPONSE_TOKEN', tokens: 'TOKEN_DUMP' }, choices: [{ message: { content: '{"ok":true}' } }] };
  for (const mode of ['json', 'stream-json', 'sse']) {
    const budget = { remaining: 3, used: 0, diagnostic: {} };
    const client = createCompactApiClient({ fetchImpl: async () => mode === 'sse' ? sseResponse(['data: '+JSON.stringify(body)+'\n\n']) : { ...jsonResponse(body), headers: { get: () => 'application/json' } } });
    const route = () => ({ kind: 'independent', source: 'test', sourceLabel: '主配置', config: config({ stream: mode !== 'json' }) });
    const router = createTaskRouter({ resolver: { resolve: route }, compactClient: client });
    await assert.rejects(router.generateAnalysisTask({ taskMessages: [{ role: 'user', content: 'PRIVATE_REQUEST' }], transportBudget: budget }), error => {
      assert.equal(error.code, 'QQJ_AUTH');
      assert.deepEqual(error.providerError, { code: '[REDACTED]', status: '[REDACTED]', message: '上游认证或权限检查失败' });
      assert.equal(publicErrorMessage(error), 'API 认证失败，请检查 Key 和模型权限。');
      assert.equal(Object.hasOwn(error.taskMetadata, 'httpStatus'), false);
      assert.doesNotMatch(JSON.stringify({ error, diagnostic: budget.diagnostic, message: error.message }), /TEST_KEY|private\.test|private story|PRIVATE_REQUEST|RAW_RESPONSE_TOKEN|TOKEN_DUMP/u);
      return true;
    });
  }
});

test('HTTP200原生错误包从测试连接和模型列表入口保留认证失败', async () => {
  for (const method of ['testConnection', 'fetchModels']) {
    let calls = 0;
    const client = createCompactApiClient({ fetchImpl: async () => { calls++; return jsonResponse({ error: { message: 'Unauthorized' }, quota_error: false }); } });
    await assert.rejects(client[method]({ config: config() }), error => error.code === 'QQJ_AUTH');
    assert.equal(calls, 1);
  }
});

test('HTTP200成功正文中的error属于任务内容，false/null不阻断；真实空答仍报EMPTY', async () => {
  for (const stream of [false, true]) {
    for (const error of [undefined, false, null, '']) {
      const client = createCompactApiClient({ fetchImpl: async () => ({ ...jsonResponse({ error, choices: [{ message: { content: '{"error":"story field","ok":true}' } }] }), headers: { get: () => 'application/json' } }) });
      assert.deepEqual((await client.generateTask({ config: config({ stream }), taskMessages: [] })).jsonData, { error: 'story field', ok: true });
    }
    for (const message of [{ content: ' ' }, { content: '', reasoning_content: 'private reasoning tokens' }]) {
      const client = createCompactApiClient({ fetchImpl: async () => ({ ...jsonResponse({ choices: [{ message }] }), headers: { get: () => 'application/json' } }) });
      await assert.rejects(client.generateTask({ config: config({ stream }), taskMessages: [] }), error => error.code === 'QQJ_EMPTY' && !JSON.stringify(error).includes('private reasoning'));
    }
  }
});

test('原生错误包在SSE事件中沿同一失败分类，部分正文也不能掩盖错误', async () => {
  for (const [error, code] of [[{ message: 'Unauthorized' }, 'QQJ_AUTH'], [{ message: 'Too Many Requests' }, 'QQJ_RATE_LIMIT'], [{ message: 'opaque failure' }, 'QQJ_UPSTREAM']]) {
    let calls = 0;
    const client = createCompactApiClient({ retryWait: async () => assert.fail('SSE错误不重试'), fetchImpl: async () => { calls++; return sseResponse(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', 'data: '+JSON.stringify({ error })+'\n\n']); } });
    await assert.rejects(client.generateTask({ config: config({ stream: true }), taskMessages: [], parseMode: 'semantic' }), failure => failure.code === code && failure.httpStatus === undefined);
    assert.equal(calls, 1);
  }
});
async function settlesSoon(promise) {
  let timer;
  try { return await Promise.race([promise.then(() => 'success', error => typeof error.code === 'string' ? error.code : error.name), new Promise(resolve => { timer = setTimeout(() => resolve('still-pending'), 150); })]); }
  finally { clearTimeout(timer); }
}

test('破限提示词仅用 trim 判断空白，自定义值逐字替换默认并保持拼接边界', () => {
  const custom = '  用户自定义破限\n';
  assert.equal(resolveProcessingPrompt(''), BASE_PROCESSING_PROMPT);
  assert.equal(resolveProcessingPrompt(' \n\t '), BASE_PROCESSING_PROMPT);
  assert.equal(resolveProcessingPrompt(custom), custom);
  assert.equal(withBaseProcessingPrompt('业务与机器合同', custom), '业务与机器合同');
  assert.equal(withBaseProcessingPrompt('业务与机器合同', ' \n '), '业务与机器合同');
});

test('未注入 fetch 时在请求发生时读取宿主最新实现，显式注入不受全局替换影响', async () => {
  const previousFetch = globalThis.fetch;
  let earlyCalls = 0, lateCalls = 0, injectedCalls = 0, globalCalls = 0;
  try {
    globalThis.fetch = async () => { earlyCalls += 1; throw new Error('不应调用提前存在的 fetch'); };
    const dynamic = createCompactApiClient();
    globalThis.fetch = async () => { lateCalls += 1; return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }); };
    assert.deepEqual((await dynamic.generateTask({ config: config(), taskMessages: [] })).jsonData, { ok: true });
    assert.deepEqual({ earlyCalls, lateCalls }, { earlyCalls: 0, lateCalls: 1 });

    const injected = createCompactApiClient({ fetchImpl: async () => { injectedCalls += 1; return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }); } });
    globalThis.fetch = async () => { globalCalls += 1; throw new Error('显式注入时不应调用全局 fetch'); };
    assert.deepEqual((await injected.generateTask({ config: config(), taskMessages: [] })).jsonData, { ok: true });
    assert.deepEqual({ injectedCalls, globalCalls }, { injectedCalls: 1, globalCalls: 0 });

    globalThis.fetch = undefined;
    const unavailable = createCompactApiClient();
    await assert.rejects(unavailable.generateTask({ config: config(), taskMessages: [] }), error => error.message === 'fetch 不可用');
  } finally { globalThis.fetch = previousFetch; }
});

test('Base URL 规范化且独立请求只含紧凑 system/user、schema 与代理字段', async () => {
  assert.equal(normalizeApiUrl('https://api.example.test/'), 'https://api.example.test/v1'); assert.equal(normalizeApiUrl('https://api.example.test/v1/chat/completions'), 'https://api.example.test/v1');
  let request;
  const client = createCompactApiClient({ headers: () => ({ 'X-Test': 'yes' }), fetchImpl: async (path, options) => { request = { path, options, body: JSON.parse(options.body) }; return jsonResponse({ choices: [{ message: { content: '{"confirmed":[],"candidate":[],"discarded":[]}' } }] }); } });
  const result = await client.generateTask({ config: config(), taskMessages: [{ role: 'user', content: '冻结来源：人物甲' }, { role: 'assistant', content: '后续聊天正文' }], jsonSchema: { name: 'people', value: { type: 'object' }, strict: true } });
  assert.deepEqual(result.jsonData, { confirmed: [], candidate: [], discarded: [] }); assert.equal(request.path, '/api/backends/chat-completions/generate');
  assert.equal(request.body.reverse_proxy, 'https://api.example.test/v1'); assert.equal(request.body.proxy_password, 'TEST_KEY'); assert.equal(request.body.model, 'compact-model');
  assert.deepEqual(request.body.messages.map(item => item.role), ['system', 'user']); assert.match(request.body.messages[1].content, /冻结来源/); assert.doesNotMatch(JSON.stringify(request.body.messages), /后续聊天正文|sanctuary|jailbreak/i);
  assert.deepEqual(request.body.json_schema, { name: 'people', value: { type: 'object' }, strict: true }); assert.equal(Object.hasOwn(request.body, 'response_format'), false); assert.equal(request.body.temperature, 0.2); assert.equal(request.body.max_tokens, 12000);
});

test('任务可注入独立 system 文案并显式传递 maxTokens，默认任务 system 保持中性', async () => {
  const bodies = []; const client = createCompactApiClient({ processingPrompt:()=>'', fetchImpl: async (_path, options) => { bodies.push(JSON.parse(options.body)); return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }); } });
  await client.generateTask({ config: config(), systemPrompt: 'RELATION SYSTEM {{user}} {{char}}', taskMessages: [{ role: 'user', content: 'x' }], maxTokens: 16000 });
  await client.generateTask({ config: config(), taskMessages: [{ role: 'user', content: 'x' }] });
  assert.equal(bodies[0].messages[0].content, BASE_PROCESSING_PROMPT+'\n\nRELATION SYSTEM {{user}} {{char}}'); assert.equal(bodies[0].max_tokens, 16000);
  assert.match(bodies[1].messages[0].content, /supplied task input/i);
});

test('剔除参数不允许删除代理与 schema 必需字段，且不发送上游 response_format', async () => {
  let body; const client = createCompactApiClient({ fetchImpl: async (path, options) => { body = JSON.parse(options.body); return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }); } });
  await client.generateTask({ config: config({ excludeParams: ['model', 'messages', 'proxy_password', 'chat_completion_source', 'reverse_proxy', 'json_schema', 'temperature', 'response_format'] }), taskMessages: [{ role: 'user', content: 'x' }], jsonSchema: { name: 'x', value: { type: 'object' } } });
  for (const key of ['model', 'messages', 'proxy_password', 'chat_completion_source', 'reverse_proxy', 'json_schema']) assert.equal(Object.hasOwn(body, key), true);
  assert.equal(Object.hasOwn(body, 'temperature'), false); assert.equal(Object.hasOwn(body, 'response_format'), false);
});

test('流式 SSE 与非流式 JSON 都经生产解析 seam，空输出/坏 JSON 安全失败', async () => {
  const streaming = createCompactApiClient({ fetchImpl: async () => sseResponse(['data: {"choices":[{"delta":{"content":"{\\"ok\\":"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"true}"}}]}\n\ndata: [DONE]\n\n']) });
  assert.deepEqual((await streaming.generateTask({ config: config({ stream: true }), taskMessages: [] })).jsonData, { ok: true });
  for (const content of ['', '```json\nnot-json\n```']) {
    const client = createCompactApiClient({ fetchImpl: async () => jsonResponse({ choices: [{ message: { content } }] }) });
    await assert.rejects(client.generateTask({ config: config(), taskMessages: [] }), error => /^QQJ_(EMPTY|COMPLETION_JSON)$/.test(error.code) && !error.message.includes('TEST_KEY'));
  }
});

test('流式 JSON 响应走普通 Chat Completions 解析，标称 SSE 却无 data 行时报协议错误', async () => {
  const jsonClient = createCompactApiClient({ fetchImpl: async () => ({
    ...jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }),
    headers: { get: () => 'application/vnd.example+json; charset=utf-8' },
  }) });
  assert.deepEqual((await jsonClient.generateTask({ config: config({ stream: true }), taskMessages: [] })).jsonData, { ok: true });

  const badSse = createCompactApiClient({ fetchImpl: async () => sseResponse(['{"choices":[{"message":{"content":"{\\"ok\\":true}"}}]}'], 'text/event-stream') });
  await assert.rejects(badSse.generateTask({ config: config({ stream: true }), taskMessages: [] }), error => error.code === 'QQJ_STREAM_PROTOCOL');
});

test('SSE [DONE] 后代理不关闭连接时仍结束请求并释放忙碌状态', async () => {
  const busy = []; let reads = 0, cancelled = 0;
  const client = createCompactApiClient({ onBusyChange: value => busy.push(value), timeoutMs: () => 15,
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body: { getReader: () => ({
      read: async () => reads++ === 0 ? { done: false, value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n') } : new Promise(() => {}),
      cancel: async () => { cancelled += 1; }, releaseLock() {},
    }) } }),
  });
  assert.equal(await settlesSoon(client.generateTask({ config: config({ stream: true }), taskMessages: [] })), 'success');
  assert.deepEqual(busy, [true, false]); assert.equal(reads, 1); assert.equal(cancelled, 1);
});

test('零次重试时超时会退出不响应 abort 的 fetch、JSON body 和 SSE reader', async () => {
  for (const stage of ['fetch', 'json', 'sse']) {
    const busy = []; let calls = 0;
    const client = createCompactApiClient({ onBusyChange: value => busy.push(value), timeoutMs: () => 10,
      fetchImpl: async () => { calls += 1;
        if (stage === 'fetch') return new Promise(() => {});
        if (stage === 'json') return { ok: true, status: 200, json: () => new Promise(() => {}) };
        return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: () => new Promise(() => {}), releaseLock() {} }) } };
      },
    });
    assert.equal(await settlesSoon(client.generateTask({ config: config({ stream: stage === 'sse', qqjRetryCount: 0 }), taskMessages: [] })), 'QQJ_TIMEOUT', stage);
    assert.deepEqual(busy, [true, false], stage); assert.equal(calls, 1, 'timeout must not automatically resend');
  }
});

test('手动取消会结束不响应 abort 的响应体等待，迟到响应不重复改变忙碌状态', async () => {
  let releaseBody, startBody; const started = new Promise(resolve => { startBody = resolve; });
  const busy = [], controller = new AbortController();
  const client = createCompactApiClient({ onBusyChange: value => busy.push(value), timeoutMs: () => 500,
    fetchImpl: async () => ({ ok: true, status: 200, json: () => { startBody(); return new Promise(resolve => { releaseBody = resolve; }); } }),
  });
  const pending = client.generateTask({ config: config(), taskMessages: [], signal: controller.signal });
  await started; controller.abort();
  assert.equal(await settlesSoon(pending), 'AbortError'); assert.deepEqual(busy, [true, false]);
  releaseBody({ choices: [{ message: { content: '{"late":true}' } }] });
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(busy, [true, false]);
});

test('semantic parseMode 把模型原文交给业务 normalizer，不被通用严格 JSON 解析提前拦截', async () => {
  const content = '说明\n```json\n[{"summary":"有效摘要",}]\n```\n完毕';
  const client = createCompactApiClient({ fetchImpl: async () => jsonResponse({ choices: [{ message: { content } }] }) });
  const result = await client.generateTask({ config: config(), taskMessages: [], parseMode: 'semantic' });
  assert.equal(result.textData, content);
  assert.equal(Object.hasOwn(result, 'jsonData'), false);
  const router = createTaskRouter({
    resolver: { resolve: () => ({ kind: 'independent', source: 'main', sourceLabel: '主配置', config: config() }), resolveUtility: () => ({ kind: 'independent', source: 'utility', sourceLabel: '副配置', config: config() }) },
    compactClient: client,
  });
  const routed = await router.generateUtilityTask({ taskMessages: [], parseMode: 'semantic' });
  assert.equal(routed.textData, content);
  assert.equal(routed.taskMetadata.source, 'utility');
});

test('completion JSON 兼容纯对象、完整围栏、单个说明围栏与唯一平衡对象', () => {
  const expected = { schemaVersion: 1, patches: [] };
  for (const value of [
    JSON.stringify(expected),
    '```json\n{"schemaVersion":1,"patches":[]}\n```',
    '以下是结果：\n```json\n{"schemaVersion":1,"patches":[]}\n```\n请查收。',
    '以下是唯一结果： {"schemaVersion":1,"patches":[]} 请查收。',
  ]) assert.deepEqual(parseJsonOutput(value), expected);
});

test('完整前置思考包装与嵌套引文唯一缺结束引号：恢复原字符串且不重发', async () => {
  const broken = String.raw`{"placePaths":[{"path":[{"name":"地下车库"}],"evidence":[{"source":"worldbook","sourceKey":"worldbook-2","exactQuote":"\"地址\": \"首尔特别市龙山区汉南洞\"}]}]}`;
  const expected = { placePaths: [{ path: [{ name: '地下车库' }], evidence: [{ source: 'worldbook', sourceKey: 'worldbook-2', exactQuote: '"地址": "首尔特别市龙山区汉南洞"' }] }] };
  const repaired = parseJsonWithSymbolRepair(broken, { finishReason: 'stop' });
  assert.deepEqual(repaired?.value, expected);
  assert.deepEqual(repaired.operations.map(operation => operation.type), ['insert-string-closing-quote']);
  assert.equal(repaired.text.length, broken.length + 1);
  for (const raw of [broken, '<think>比较示例 {"placePaths":[]} 和 {"example":true}。</think>\n' + broken, '<reasoning>示例 {"ok":false}</reasoning>\n<THINK>另一示例 {"ok":true}</THINK>\n' + '```json\n' + broken + '\n```']) {
    let calls = 0;
    const client = createCompactApiClient({ fetchImpl: async () => { calls++; return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: raw } }] }); } });
    assert.deepEqual((await client.generateTask({ config: config(), taskMessages: [] })).jsonData, expected);
    assert.equal(calls, 1);
  }
  const literal = { text: '保留<think>{"示例":true}</think>与</reasoning>字样' };
  assert.deepEqual(parseJsonOutput(JSON.stringify(literal)), literal);
  assert.throws(() => parseJsonOutput('<think>前置</think>{"a":1}{"b":2}', { finishReason: 'stop' }), error => error.code === 'QQJ_COMPLETION_JSON');
  for (const finishReason of [undefined, 'length', 'max_tokens', 'other']) assert.equal(parseJsonWithSymbolRepair(broken, { finishReason }), null);
  assert.equal(parseJsonWithSymbolRepair(String.raw`{"a":"甲\","b":"乙\"}`, { finishReason: 'stop' }), null, '两处缺结束引号不猜');
});

test('正常结束别名：共享解析逐字恢复句中、句末及英文逗号旁的成对台词引号', () => {
  for (const summary of ['他自我安慰"忍一忍"，随后继续前行。', '他自我安慰"忍一忍"', '他自我安慰"忍一忍",随后继续前行。', '他提醒"note: wait",随后继续前行。', '他提醒"name: 张三"']) {
    const raw = '{"summary":"' + summary + '","facts":[]}';
    for (const finishReason of ['stop', 'end_turn']) for (const fenced of [false, true]) {
      const text = fenced ? '```json\n' + raw + '\n```' : raw;
      assert.deepEqual(parseJsonOutput(text, { finishReason }), { summary, facts: [] });
      const repaired = parseJsonWithSymbolRepair(raw, { finishReason });
      assert.equal(repaired.value.summary, summary);
      assert.deepEqual(repaired.operations.map(item => item.type), ['escape-string-quote', 'escape-string-quote']);
    }
    assert.deepEqual(parseJsonOutput('```json\n' + JSON.stringify({ summary }) + '\n```', { finishReason: 'end_turn' }), { summary });
  }
  const escaped = String.raw`{"summary":"他自我安慰"忍\"一\"忍",然后读到路径 C:\\tmp。😀"}`;
  assert.equal(parseJsonOutput(escaped, { finishReason: 'end_turn' }).summary, '他自我安慰"忍"一"忍",然后读到路径 C:\\tmp。😀');
});

test('正常结束别名：非流式与SSE的end_turn共享修复且一次返回完整原文', async () => {
  const summary = '他自我安慰"忍一忍",随后继续前行。', content = '{"summary":"' + summary + '"}';
  for (const stream of [false, true]) {
    let calls = 0;
    const client = createCompactApiClient({ fetchImpl: async () => {
      calls++;
      return stream ? sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: content.slice(0, 17) } }] }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [{ delta: { content: content.slice(17) }, finish_reason: 'end_turn' }] }) + '\n\ndata: [DONE]\n\n',
      ]) : jsonResponse({ choices: [{ finish_reason: 'end_turn', message: { content } }] });
    } });
    const result = await client.generateTask({ config: config({ stream }), taskMessages: [] });
    assert.deepEqual(result.jsonData, { summary });
    assert.equal(result.taskMetadata.finishReason, 'stop');
    assert.equal(calls, 1);
  }
});

test('字面引号兼容：英寸单枚引号保基线文本，对象与数组的真实闭引号不被吞掉', () => {
  const summary = '这根棒长6"。';
  for (const finishReason of ['stop', 'end_turn']) {
    assert.deepEqual(parseJsonOutput('{"summary":"这根棒长6"。","people":[]}', { finishReason }), { summary, people: [] });
    assert.deepEqual(parseJsonOutput('{"notes":["这根棒长6"。","下一项"]}', { finishReason }), { notes: [summary, '下一项'] });
    assert.deepEqual(parseJsonOutput('{"summary":"这根棒长6"。"}', { finishReason }), { summary });
    assert.deepEqual(parseJsonOutput('{"summary":"这根棒长6"。",}', { finishReason }), { summary });
    assert.deepEqual(parseJsonOutput('{"notes":["这根棒长6"。",]}', { finishReason }), { notes: [summary] });
    assert.deepEqual(parseJsonOutput('{"notes":["这根棒长6"。",true,"这根棒长6"。",-12.5e-2,"这根棒长6"。"]}', { finishReason }), { notes: [summary, true, summary, -0.125, summary] });
    assert.deepEqual(parseJsonOutput('{"notes":["他说"好",then leaves。","下一项"]}', { finishReason }), { notes: ['他说"好",then leaves。', '下一项'] });
  }
});

test('正常结束别名：缺结束证据和结构歧义不启动台词修复，真正截断仍拒收', () => {
  const raw = '{"summary":"他自我安慰"忍一忍""}';
  for (const finishReason of [undefined, '', 'other', 'unknown', 'content_filter', 'refusal', 'tool_calls', 'function_call', 'length', 'max_tokens']) {
    assert.equal(parseJsonWithSymbolRepair(raw, { finishReason }), null);
    assert.throws(() => parseJsonOutput(raw, { finishReason }), error => /^QQJ_(?:COMPLETION_JSON|OUTPUT_TRUNCATED)$/u.test(error.code));
  }
  for (const value of ['{"summary":"一段" "facts":[]}', '{"summary":"一段""facts":[]}', '{"summary":"一段"facts:[],"next":"尾"}', '["a""b"]', '{"summary":"他说"忍一忍"', '{"summary":"一段","summary":"另一段",}']) {
    assert.equal(parseJsonWithSymbolRepair(value, { finishReason: 'end_turn' }), null, value);
    assert.throws(() => parseJsonOutput(value, { finishReason: 'end_turn' }), error => /^QQJ_(?:COMPLETION_JSON|OUTPUT_TRUNCATED)$/u.test(error.code), value);
  }
  assert.throws(() => parseJsonOutput('{"summary":"甲"}\n{"summary":"乙"}', { finishReason: 'end_turn' }), error => error.code === 'QQJ_COMPLETION_JSON');
  assert.throws(() => parseJsonOutput('```json\n{"summary":"甲"}', { finishReason: 'end_turn' }), error => error.code === 'QQJ_OUTPUT_TRUNCATED');
  assert.equal(parseJsonWithSymbolRepair('{"summary":"' + '说"话"。'.repeat(33) + '"}', { finishReason: 'end_turn' }), null, '保留64次修复上限');
});

test('completion JSON 拒绝多对象、顶层数组和普通乱码；未闭合对象/围栏判截断', () => {
  for (const value of ['{"a":1} 和 {"b":2}', '[{"a":1}]', '普通乱码']) {
    assert.throws(() => parseJsonOutput(value), error => error.code === 'QQJ_COMPLETION_JSON' && error.formatStage === 'completion_json');
  }
  for (const value of ['说明 {"a":1', '```json\n{"a":1}']) {
    assert.throws(() => parseJsonOutput(value), error => error.code === 'QQJ_OUTPUT_TRUNCATED' && error.formatStage === 'output_truncated');
  }
});

test('finish_reason=stop 时只纠正结构尾部唯一缺失的对象右花括号', async () => {
  const recovered = parseJsonOutput('{"people":[{"person":"P1"}]', { finishReason: 'stop' });
  assert.deepEqual(recovered, { people: [{ person: 'P1' }] });
  assert.deepEqual(
    parseJsonOutput('{"people":[{"person":"P1"]}', { finishReason: 'stop' }),
    { people: [{ person: 'P1' }] },
  );
  for (const value of ['{"people":[{"person":"P1"}', '{"people":[{"person":"P1}]}']) {
    assert.throws(
      () => parseJsonOutput(value, { finishReason: 'stop' }),
      error => error.code === 'QQJ_OUTPUT_TRUNCATED',
    );
  }
  const client = createCompactApiClient({ fetchImpl: async () => jsonResponse({
    choices: [{ finish_reason: 'stop', message: { content: '{"people":[{"person":"P1"}]' } }],
  }) });
  assert.deepEqual((await client.generateTask({ config: config(), taskMessages: [] })).jsonData, { people: [{ person: 'P1' }] });
});

test('共享 JSON 符号修复只在真实 stop 后确定性补键、冒号、明确逗号和尾逗号', () => {
  const actual = '{"summary":"有效摘要","actions":[{"targets":[],action":"继续"}],"meta" {trace_id:"虚构-一号",},}';
  const repaired = parseJsonWithSymbolRepair(actual, { finishReason: 'stop' });
  assert.deepEqual(repaired.value, {
    summary: '有效摘要',
    actions: [{ targets: [], action: '继续' }],
    meta: { trace_id: '虚构-一号' },
  });
  assert.equal(repaired.repaired, true);
  assert.deepEqual(repaired.operations.map(item => item.type), [
    'insert-key-opening-quote', 'insert-colon', 'quote-bare-key', 'remove-trailing-comma', 'remove-trailing-comma',
  ]);
  assert.deepEqual(parseJsonOutput(actual, { finishReason: 'stop' }), repaired.value);
  assert.deepEqual(parseJsonOutput(`\`\`\`json\n${actual}\n\`\`\``, { finishReason: 'stop' }), repaired.value);
  assert.throws(() => parseJsonOutput(`说明：${actual} 完毕。`, { finishReason: 'stop' }), error => /^QQJ_(?:COMPLETION_JSON|OUTPUT_TRUNCATED)$/u.test(error.code));
  for (const finishReason of [undefined, '', 'other', 'length', 'max_tokens', 'content_filter']) {
    assert.equal(parseJsonWithSymbolRepair(actual, { finishReason }), null);
  }

  const valid = '{"a":1,"a":2,"text":"逗号, 冒号: 与 \\"action\\\": {x:1}"}';
  const unchanged = parseJsonWithSymbolRepair(valid);
  assert.equal(unchanged.repaired, false);
  assert.equal(unchanged.text, valid);
  assert.deepEqual(unchanged.operations, []);
  assert.equal(unchanged.value.text, '逗号, 冒号: 与 "action": {x:1}');

  const missingCommas = parseJsonWithSymbolRepair('{"a":1 "b":true "c":[]}', { finishReason: 'stop' });
  assert.deepEqual(missingCommas?.value, { a: 1, b: true, c: [] });
  assert.deepEqual(missingCommas?.operations.map(item => item.type), ['insert-comma', 'insert-comma']);

  const safeTrailing = parseJsonWithSafeTrailingCommas('{"summary":"保留 ,} 与 ,] 片段","items":[{"value":",}",},],}');
  assert.deepEqual(safeTrailing?.value, { summary: '保留 ,} 与 ,] 片段', items: [{ value: ',}' }] });
  assert.equal(safeTrailing?.operations.every(item => item.type === 'remove-trailing-comma'), true);
});

test('共享 JSON 符号修复拒绝内容猜测、截断、重复键和多 JSON', () => {
  const rejected = [
    '{a:1,"\\u0061":2}',
    '{"a" 1,"\\u0061":2}',
    '{"text":"未转义 "action":"不能误判"}',
    '{"text":"未转义 " "action":"不能误判"}',
    '{"text":"未写完}',
    '{"text":"坏转义\\x"}',
    '{"a":}',
    '{"a""b"}',
    '{"a":null "b":}',
    '{"a":1e}',
    '{"a":1.}',
    '{"a":-}',
    '{"a":01}',
    '{"a":tru}',
    '{"a":None}',
    '{"a":True}',
    '{"a":undefined}',
    '{"a":NaN}',
    '{"a":1,,"b":2}',
    '[1 2]',
    '[true false]',
    '["a""b"]',
    '{"a":1}{"b":2}',
    '{"a":1 // 注释\n}',
    '{"a":1,...}',
    '[{"a":1}',
    '{"a":1,"a":2',
  ];
  for (const value of rejected) {
    assert.equal(parseJsonWithSymbolRepair(value, { finishReason: 'stop' }), null, value);
    if (value === '{"a":1,"a":2') assert.throws(() => parseJsonOutput(value, { finishReason: 'stop' }), error => error.code === 'QQJ_OUTPUT_TRUNCATED');
  }

  const nested = parseJsonWithSymbolRepair('{outer:{a:1},other:{a:2},list:[{"甲":1}{"乙":2}]}', { finishReason: 'stop' });
  assert.deepEqual(nested?.value, { outer: { a: 1 }, other: { a: 2 }, list: [{ 甲: 1 }, { 乙: 2 }] });

  const duplicateMissingClose = '{"selected_keys":["R1"],"selected_keys":["R2"]';
  assert.equal(repairJsonWithUniqueMissingObjectClose(duplicateMissingClose, { finishReason: 'stop' }), null);
  assert.throws(() => parseJsonOutput(duplicateMissingClose, { finishReason: 'stop' }), error => error.code === 'QQJ_OUTPUT_TRUNCATED');
});

test('HTTP JSON、SSE event 与 finish_reason 截断使用独立安全阶段', async () => {
  const http = createCompactApiClient({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('SECRET body'); } }) });
  await assert.rejects(http.generateTask({ config: config(), taskMessages: [] }), error => error.code === 'QQJ_HTTP_RESPONSE_JSON' && error.formatStage === 'http_response_json' && !String(error.message).includes('SECRET'));
  const sse = createCompactApiClient({ fetchImpl: async () => sseResponse(['data: {bad event}\n\n']) });
  await assert.rejects(sse.generateTask({ config: config({ stream: true }), taskMessages: [] }), error => error.code === 'QQJ_STREAM_EVENT_JSON' && error.formatStage === 'stream_event_json');
  const truncated = createCompactApiClient({ fetchImpl: async () => jsonResponse({ choices: [{ finish_reason: 'length', message: { content: '{"ok":true}' } }] }) });
  await assert.rejects(truncated.generateTask({ config: config(), taskMessages: [] }), error => error.code === 'QQJ_OUTPUT_TRUNCATED' && error.formatStage === 'output_truncated' && error.finishReason === 'length');
});

test('timeout、主动 abort、401/404/429/5xx 均映射为有限脱敏错误', async () => {
  const hanging = createCompactApiClient({ timeoutMs: () => 5, fetchImpl: async (path, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })) });
  await assert.rejects(hanging.generateTask({ config: config(), taskMessages: [] }), error => error.code === 'QQJ_TIMEOUT');
  const controller = new AbortController(); controller.abort(); await assert.rejects(hanging.generateTask({ config: config(), taskMessages: [], signal: controller.signal }), error => error.name === 'AbortError');
  for (const [status, code] of [[401, 'QQJ_AUTH'], [403, 'QQJ_AUTH'], [404, 'QQJ_NOT_FOUND'], [429, 'QQJ_RATE_LIMIT'], [503, 'QQJ_SERVER']]) {
    let calls = 0; const client = createCompactApiClient({ retryWait: async () => {}, fetchImpl: async () => { calls += 1; return jsonResponse({}, status); } });
    await assert.rejects(client.generateTask({ config: config(), taskMessages: [] }), error => error.code === code && !error.message.includes('TEST_KEY'));
    assert.equal(calls, status === 429 || status >= 500 ? 3 : 1);
  }
  for (const [kind, expectedCode] of [['rate', 'QQJ_RATE_LIMIT'], ['network', 'QQJ_NETWORK']]) {
    let calls = 0, waits = 0;
    const budget = { remaining: 1, used: 0 };
    const client = createCompactApiClient({ retryWait: async () => { waits += 1; }, fetchImpl: async () => { calls += 1; if (kind === 'network') throw new TypeError('network failed'); return jsonResponse({}, 429); } });
    await assert.rejects(client.generateTask({ config: config(), taskMessages: [], transportBudget: budget }), error => error.code === expectedCode && error.transportAttempts === 1);
    assert.deepEqual({ calls, waits, budget }, { calls: 1, waits: 0, budget: { remaining: 0, used: 1 } }, `${kind} 最后一次运输失败不得再等无效重试`);
  }
});

test('同一任务的运输重试复用启动时提示词快照', async () => {
  let selected = '摘要指导第一版';
  const bodies = [];
  const client = createCompactApiClient({
    retryWait: async () => { selected = '摘要指导第二版'; },
    fetchImpl: async (path, options) => {
      bodies.push(JSON.parse(options.body));
      return bodies.length === 1
        ? jsonResponse({}, 503)
        : jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
    },
  });
  const promptSnapshot = buildExtractorSystemPrompt(selected);
  await client.generateTask({ config: config(), systemPrompt: promptSnapshot, taskMessages: [{ role: 'user', content: '{}' }] });
  assert.equal(selected, '摘要指导第二版');
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies.map(body => body.messages[0].content), [BASE_PROCESSING_PROMPT+'\n\n'+promptSnapshot, BASE_PROCESSING_PROMPT+'\n\n'+promptSnapshot]);
  assert.deepEqual(bodies.map(body => body.messages[0].content.split(BASE_PROCESSING_PROMPT).length - 1), [1, 1]);
  assert.doesNotMatch(bodies[1].messages[0].content, /摘要指导第二版/);
});

test('统一 request 忙灯覆盖并发、运输重试、失败和取消，最后一个请求结束才熄灭', async () => {
  const busy = [], resolvers = new Map();let startedResolve;const started=new Promise(resolve=>{startedResolve=resolve;});
  const concurrent = createCompactApiClient({
    onBusyChange: value => busy.push(value),
    fetchImpl: async (_path,options) => new Promise(resolve => {resolvers.set(JSON.parse(options.body).messages[1].content,resolve);if(resolvers.size===2)startedResolve();}),
  });
  const first = concurrent.generateTask({ config: config(), taskMessages: [{role:'user',content:'first'}] });
  const second = concurrent.generateTask({ config: config(), taskMessages: [{role:'user',content:'second'}] });
  await started; assert.deepEqual(busy, [true]);
  resolvers.get('first')(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] })); await first; assert.deepEqual(busy, [true]);
  resolvers.get('second')(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] })); await second; assert.deepEqual(busy, [true, false]);

  const streamBusy = []; let readingResolve;const reading=new Promise(resolve=>{readingResolve=resolve;});let releaseStream, reads = 0; const encoder = new TextEncoder();
  const streaming = createCompactApiClient({
    onBusyChange: value => streamBusy.push(value),
    fetchImpl: async () => ({ ok: true, status: 200, body: { getReader: () => ({ read: async () => {
      if (reads++ === 0) await new Promise(resolve => { releaseStream = resolve;readingResolve(); });
      return reads === 1 ? { done: false, value: encoder.encode('data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"},"finish_reason":"stop"}]}\n\n') } : { done: true };
    } }) } }),
  });
  const streamResult = streaming.generateTask({ config: config({ stream: true }), taskMessages: [] });
  await reading; assert.deepEqual(streamBusy, [true], '收到响应头但 SSE 正文未完成时仍须保持忙灯');
  releaseStream(); assert.deepEqual((await streamResult).jsonData, { ok: true }); assert.deepEqual(streamBusy, [true, false]);

  const retryBusy = [], retryBudget = { remaining: 3, used: 0 }; let attempts = 0;
  const retrying = createCompactApiClient({
    onBusyChange: value => retryBusy.push(value),
    retryWait: async () => {
      assert.deepEqual(retryBusy, [true]);
      assert.equal(retrying.isWaitingForReply(retryBudget), false);
      assert.equal(retrying.hasStudioBlockingActivity(new Set([retryBudget])), true);
    },
    fetchImpl: async () => ++attempts === 1 ? jsonResponse({}, 503) : jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }),
  });
  await retrying.generateTask({ config: config(), taskMessages: [], transportBudget: retryBudget }); assert.deepEqual(retryBusy, [true, false]); assert.equal(attempts, 2);

  const failedBusy = [];
  const failing = createCompactApiClient({ onBusyChange: value => failedBusy.push(value), fetchImpl: async () => jsonResponse({}, 401) });
  await assert.rejects(failing.generateTask({ config: config(), taskMessages: [] }), error => error.code === 'QQJ_AUTH'); assert.deepEqual(failedBusy, [true, false]);
  const cancelledBusy = [], controller = new AbortController(); controller.abort();
  const cancelled = createCompactApiClient({ onBusyChange: value => cancelledBusy.push(value), fetchImpl: async () => jsonResponse({}) });
  await assert.rejects(cancelled.generateTask({ config: config(), taskMessages: [], signal: controller.signal }), error => error.name === 'AbortError'); assert.deepEqual(cancelledBusy, [true, false]);
});

test('HTTP 400/422 只保留标识符与模板化摘要，不泄露正文、Key、URL 或请求体', async () => {
  let calls = 0;
  const storyEcho = '明确叙事，林岑伸手取走钥匙。';
  const badRequest = createCompactApiClient({ fetchImpl: async () => {
    calls += 1;
    return jsonResponse({ error: { code: 400, status: 'INVALID_ARGUMENT', message: `Request contains an invalid argument. canonicalContent=${storyEcho}; credential=TEST_KEY; url=https://api.example.test; requestBody=DO_NOT_COPY_BODY` }, requestBody: 'DO_NOT_COPY_BODY' }, 400);
  } });
  await assert.rejects(badRequest.generateTask({ config: config(), taskMessages: [] }), error => {
    assert.equal(error.code, 'QQJ_REQUEST_FORMAT');
    assert.equal(error.status, 400); assert.equal(error.httpStatus, 400);
    assert.deepEqual(error.providerError, { code: '400', status: 'INVALID_ARGUMENT', message: '上游拒绝了请求参数' });
    assert.doesNotMatch(JSON.stringify(error.providerError), /林岑|钥匙|canonicalContent|DO_NOT_COPY_BODY|TEST_KEY|api\.example\.test|requestBody/);
    return true;
  });
  assert.equal(calls, 1, '400 参数错误不应盲目重试');

  const unsafeText = `Authorization: Bearer TEST_KEY at https://api.example.test ${'request payload '.repeat(600)}`;
  const unprocessable = createCompactApiClient({ fetchImpl: async () => ({ ok: false, status: 422, text: async () => unsafeText }) });
  await assert.rejects(unprocessable.generateTask({ config: config(), taskMessages: [] }), error => {
    assert.equal(error.code, 'QQJ_REQUEST_FORMAT'); assert.equal(error.httpStatus, 422);
    assert.deepEqual(error.providerError, { message: '上游认证或权限检查失败' });
    assert.doesNotMatch(JSON.stringify(error), /TEST_KEY|api\.example\.test|request payload/);
    return true;
  });

  const exactSecret = createCompactApiClient({ fetchImpl: async () => jsonResponse({ error: { message: 'credential TEST_KEY failed' } }, 400) });
  await assert.rejects(exactSecret.generateTask({ config: config(), taskMessages: [] }), error => error.providerError.message === '上游认证或权限检查失败' && !JSON.stringify(error).includes('TEST_KEY'));

  const longText = 'invalid field '.repeat(100);
  const encoder = new TextEncoder(); let reads = 0, cancelled = false;
  const bounded = createCompactApiClient({ fetchImpl: async () => ({ ok: false, status: 422, body: { getReader: () => ({ read: async () => { reads += 1; return { done: false, value: encoder.encode(longText.repeat(10)) }; }, cancel: async () => { cancelled = true; } }) } }) });
  await assert.rejects(bounded.generateTask({ config: config(), taskMessages: [] }), error => error.providerError.message === '上游拒绝了请求参数');
  assert.equal(reads, 1); assert.equal(cancelled, true, '错误体达到上限后应停止继续读取');

  const malformed = createCompactApiClient({ fetchImpl: async () => ({ ok: false, status: 400, text: async () => '{"error":{"message":"partial request body DO_NOT_COPY_BODY"' }) });
  await assert.rejects(malformed.generateTask({ config: config(), taskMessages: [] }), error => error.providerError.message === '上游返回了无法安全解析的错误 JSON' && !JSON.stringify(error).includes('DO_NOT_COPY_BODY'));
});

test('模型列表与测试连接走安全代理；短测试不含聊天、人物或档案数据', async () => {
  const requests = []; const client = createCompactApiClient({ fetchImpl: async (path, options) => { const body = JSON.parse(options.body); requests.push({ path, body }); return path.endsWith('/status') ? jsonResponse({ data: [{ id: 'z-model' }, { id: 'a-model' }] }) : jsonResponse({ choices: [{ message: { content: 'Connection ready' } }] }); } });
  assert.deepEqual(await client.fetchModels({ config: config() }), ['a-model', 'z-model']); assert.deepEqual(await client.testConnection({ config: config() }), { ok: true, model: 'compact-model' });
  assert.equal(requests[0].path, '/api/backends/chat-completions/status'); const testBody = requests[1].body; assert.equal(testBody.max_tokens, 12000); assert.equal(testBody.temperature, 0); assert.equal(testBody.stream, false);
  assert.doesNotMatch(JSON.stringify(testBody.messages), /人物甲|档案|worldbook|greeting|聊天正文/i); assert.equal(testBody.messages.length, 2); assert.equal(Object.hasOwn(testBody, 'json_schema'), false);
  assert.match(testBody.messages[0].content, /plain-text connection check/); assert.equal(testBody.messages[1].content, 'Reply with OK.');
  assert.equal(testBody.messages[0].content.split(BASE_PROCESSING_PROMPT).length - 1, 1, '连接测试同样使用全局默认处理层一次');
  await client.testConnection({ config: config({ excludeParams: ['temperature'] }) });
  assert.equal(Object.hasOwn(requests[2].body, 'temperature'), false, '连接测试仍须沿用现有排除参数合同');
  await client.testConnection({ config: config({ qqjTemperature: 0.63 }) });
  assert.equal(requests[3].body.temperature, 0.63, '连接测试跟随当前配置温度');
});

test('每套千千结配置温度覆盖任务默认值，清空回退且排除参数最后生效', async () => {
  const bodies = [];
  const client = createCompactApiClient({ fetchImpl: async (_path, options) => {
    bodies.push(JSON.parse(options.body));
    return jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] });
  } });
  await client.generateTask({ config: config(), taskMessages: [], temperature: 0 });
  await client.generateTask({ config: config(), taskMessages: [] });
  await client.generateTask({ config: config({ qqjTemperature: 0 }), taskMessages: [], temperature: 0.2 });
  await client.generateTask({ config: config({ qqjTemperature: 1.37 }), taskMessages: [], temperature: 0 });
  await client.generateTask({ config: config({ qqjTemperature: '' }), taskMessages: [], temperature: 0 });
  await client.generateTask({ config: config({ qqjTemperature: 2.01 }), taskMessages: [], temperature: 0.2 });
  await client.generateTask({ config: config({ qqjTemperature: 0.8, excludeParams: ['temperature'] }), taskMessages: [], temperature: 0 });
  await client.generateTask({ config: config({ qqjTemperature: true }), taskMessages: [], temperature: 0.2 });
  await client.generateTask({ config: config({ qqjTemperature: false }), taskMessages: [], temperature: 0 });
  await client.generateTask({ config: config({ qqjTemperature: [] }), taskMessages: [], temperature: 0.2 });
  await client.generateTask({ config: config({ qqjTemperature: [1] }), taskMessages: [], temperature: 0.2 });
  await client.generateTask({ config: config({ qqjTemperature: '0.63' }), taskMessages: [], temperature: 0 });
  assert.deepEqual(bodies.slice(0, 6).map(body => body.temperature), [0, 0.2, 0, 1.37, 0, 0.2]);
  assert.deepEqual(bodies.slice(7, 11).map(body => body.temperature), [0.2, 0, 0.2, 0.2], '遗留布尔和数组值回退到该任务温度');
  assert.equal(bodies[11].temperature, 0.63, '数字字符串仍是有效配置');
  assert.equal(Object.hasOwn(bodies[6], 'temperature'), false, '排除参数须在温度覆盖后删除参数');
});

test('测试连接沿用流式配置并拼接纯文本，空回、截断和认证失败仍报错', async () => {
  const streaming = createCompactApiClient({ fetchImpl: async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"O"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"K"}}]}\n\ndata: [DONE]\n\n',
  ]) });
  assert.deepEqual(await streaming.testConnection({ config: config({ stream: true }) }), { ok: true, model: 'compact-model' });
  for (const content of ['', '   \n']) {
    const empty = createCompactApiClient({ fetchImpl: async () => jsonResponse({ choices: [{ message: { content } }] }) });
    await assert.rejects(empty.testConnection({ config: config() }), error => error.code === 'QQJ_EMPTY');
  }
  const truncated = createCompactApiClient({ fetchImpl: async () => jsonResponse({ choices: [{ finish_reason: 'length', message: { content: 'OK' } }] }) });
  await assert.rejects(truncated.testConnection({ config: config() }), error => error.code === 'QQJ_OUTPUT_TRUNCATED' && error.finishReason === 'length');
  const unauthorized = createCompactApiClient({ fetchImpl: async () => jsonResponse({}, 401) });
  await assert.rejects(unauthorized.testConnection({ config: config() }), error => error.code === 'QQJ_AUTH');
});


test('全局破限文本连接测试取最新值且保留纯文本确认，不影响模型列表', async () => {
  let processing = '连接共用第一版';
  const sent = [];
  const client = createCompactApiClient({ processingPrompt:()=>processing, fetchImpl: async (_path, options) => {
    const body = JSON.parse(options.body); sent.push(body);
    return _path.endsWith('/status') ? jsonResponse({ data: [{ id: 'test-model' }] }) : jsonResponse({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] });
  } });
  const tools = createApiTools({ resolver: { resolve: () => ({ kind: 'independent', config: config() }) }, compactClient: client, processingPrompt: () => processing });
  for (const value of ['连接共用第一版', '连接共用第二版', '  \n ']) {
    processing = value;
    assert.equal((await tools.testConnection()).ok, true);
    const messages = sent.at(-1).messages;
    const prefix = resolveProcessingPrompt(value).trim();
    assert.equal(messages[0].content.split(prefix).length - 1, 1);
    assert.ok(messages[0].content.startsWith(prefix));
    assert.match(messages[0].content, /plain-text connection check/);
    assert.deepEqual(messages.slice(1), [{ role: 'user', content: 'Reply with OK.' }]);
  }
  assert.deepEqual(await tools.fetchModels(), ['test-model']);
  assert.equal(Object.hasOwn(sent.at(-1), 'messages'), false);
});


test('每连接额外重试次数覆盖网络、超时、空输出和客户端格式，共同限制真实请求', async () => {
  for (const retryCount of [0, 1, 4]) for (const kind of ['network', 'timeout', 'empty', 'format']) {
    let calls = 0;
    const client = createCompactApiClient({ retryWait: async () => {}, timeoutMs: () => 2, fetchImpl: async (_path, options) => {
      calls++;
      if (kind === 'network') throw new TypeError('offline');
      if (kind === 'timeout') return await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }));
      return jsonResponse({ choices: [{ message: { content: kind === 'empty' ? '' : '不是JSON' } }] });
    } });
    await assert.rejects(client.generateTask({ config: config({ qqjRetryCount: retryCount }), taskMessages: [] }));
    assert.equal(calls, retryCount + 1, `${retryCount}/${kind}`);
  }
});

test('网络与客户端格式失败共享次数，成功后下一次正常请求另起预算', async () => {
  let calls = 0;
  const client = createCompactApiClient({ retryWait: async () => {}, fetchImpl: async () => {
    calls++;
    if (calls === 1) return jsonResponse({}, 503);
    return jsonResponse({ choices: [{ message: { content: calls === 2 ? '不是JSON' : calls === 3 ? '' : '{"ok":true}' } }] });
  } });
  const request = { config: config({ qqjRetryCount: 3 }), taskMessages: [] };
  const result = await client.generateTask(request);
  assert.deepEqual(result.jsonData, { ok: true }); assert.equal(calls, 4); assert.equal(result.taskMetadata.transportAttempts, 4);
  await client.generateTask(request); assert.equal(calls, 5);
});

test('不可重试HTTP与主动取消不因高重试次数重复请求，工具也尊重零次', async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    let calls = 0; const client = createCompactApiClient({ retryWait: async () => {}, fetchImpl: async () => { calls++; return jsonResponse({}, status); } });
    await assert.rejects(client.generateTask({ config: config({ qqjRetryCount: 4 }), taskMessages: [] })); assert.equal(calls, 1);
  }
  const controller = new AbortController(); let calls = 0;
  const client = createCompactApiClient({ retryWait: async () => controller.abort(), fetchImpl: async () => { calls++; throw new TypeError('offline'); } });
  await assert.rejects(client.generateTask({ config: config({ qqjRetryCount: 4 }), taskMessages: [], signal: controller.signal }), { name: 'AbortError' }); assert.equal(calls, 1);
  const check = createCompactApiClient({ retryWait: async () => {}, fetchImpl: async () => { calls++; return jsonResponse({}, 503); } });
  const before = calls; await assert.rejects(check.testConnection({ config: config({ qqjRetryCount: 0 }) })); assert.equal(calls - before, 1);
});

test('运行保存解耦：已知HTTP失败正文挂起保原分类且不重派，主动取消仍AbortError', async t => {
  for (const status of [400, 401, 403]) for (const stage of ['read', 'cancel']) await t.test(`${status}/${stage}`, async () => {
    let calls = 0, cancelled = 0, released = 0;
    const busy = [];
    const client = createCompactApiClient({ timeoutMs: () => 8, retryWait: async () => {}, onBusyChange: value => busy.push(value), fetchImpl: async () => {
      calls++;
      return { ok: false, status, body: { getReader: () => ({
        read: () => stage === 'read' ? new Promise(() => {}) : Promise.resolve({ done: false, value: new TextEncoder().encode('x'.repeat(5000)) }),
        cancel: () => { cancelled++; return new Promise(() => {}); }, releaseLock: () => { released++; },
      }) } };
    } });
    await assert.rejects(client.generateTask({ config: config({ qqjRetryCount: 2 }), taskMessages: [] }), error => error.code === (status === 400 ? 'QQJ_REQUEST_FORMAT' : 'QQJ_AUTH') && error.httpStatus === status);
    assert.equal(calls, 1); assert.equal(cancelled, 1); assert.equal(released, 1); assert.deepEqual(busy, [true, false]);
  });
  const controller = new AbortController(); let start; const started = new Promise(resolve => { start = resolve; });
  const client = createCompactApiClient({ fetchImpl: async () => ({ ok: false, status: 401, body: { getReader: () => ({ read: () => { start(); return new Promise(() => {}); }, cancel() {}, releaseLock() {} }) } }) });
  const pending = client.generateTask({ config: config(), taskMessages: [], signal: controller.signal }); await started; controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('运行保存解耦：重试释放弃用HTTP正文，默认backoff结束清abort监听', async () => {
  const controller = new AbortController(), listeners = new Set();
  const add = controller.signal.addEventListener.bind(controller.signal), remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (type, listener, options) => { if (type === 'abort') listeners.add(listener); return add(type, listener, options); };
  controller.signal.removeEventListener = (type, listener, options) => { if (type === 'abort') listeners.delete(listener); return remove(type, listener, options); };
  let calls = 0, cancelled = 0;
  const client = createCompactApiClient({ timeoutMs: () => 100, fetchImpl: async () => ++calls === 1
    ? { ok: false, status: 503, body: { cancel: () => { cancelled++; return new Promise(() => {}); } } }
    : jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }) });
  assert.deepEqual((await client.generateTask({ config: config({ qqjRetryCount: 1 }), taskMessages: [], signal: controller.signal })).jsonData, { ok: true });
  assert.equal(calls, 2); assert.equal(cancelled, 1); assert.equal(listeners.size, 0);
});

test('合并整理沿用单对象解析，前言和代码围栏可用，竞争对象和未闭合外壳整体拒绝', () => {
  const packet = { history: {}, followup: {} }, raw = JSON.stringify(packet);
  for (const textData of [raw, '整理结果如下' + raw, '```json\n' + raw + '\n```']) {
    assert.deepEqual(readCombinedPacket({ textData }), packet);
  }
  for (const textData of [raw + raw, raw.slice(0, -1), '[' + raw, raw + ' [', '{"data":' + raw]) {
    assert.throws(() => readCombinedPacket({ textData }), error => error.retryableRecognitionFormat);
  }
  assert.throws(() => readCombinedPacket({ textData: raw, taskMetadata: { finishReason: 'length' } }), { code: 'QQJ_OUTPUT_TRUNCATED' });
});

test('千语原生工具入口保留 assistant/tool 历史，工具-only 与普通中文无需 JSON',async()=>{
  const tools=[{type:'function',function:{name:'lookup',description:'查资料',parameters:{type:'object',properties:{ref:{type:'string'}},required:['ref']}}}];
  const bodies=[], responses=[{choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'lookup',arguments:'{"ref":"M1"}'}}]}}]}, {choices:[{finish_reason:'stop',message:{role:'assistant',content:'已查证，原话在这一楼。'}}]}];
  const client=createCompactApiClient({fetchImpl:async(path,options)=>{assert.equal(path,'/api/backends/chat-completions/generate');bodies.push(JSON.parse(options.body));return jsonResponse(responses.shift());}});
  const cfg=config({qqjRetryCount:0,qqjAdditionalParams:'{"temperature":0.7,"tools":[],"tool_choice":"none"}',excludeParams:['tools','tool_choice']});
  const first=await client.generateToolTask({config:cfg,systemPrompt:'读工具再答',taskMessages:[{role:'user',content:'查一下'}],tools});
  assert.equal(first.message.tool_calls[0].id,'call_1');assert.equal(first.message.content,'');
  const second=await client.generateToolTask({config:cfg,systemPrompt:'读工具再答',taskMessages:[{role:'user',content:'查一下'},first.message,{role:'tool',tool_call_id:'call_1',content:'证据'}],tools});
  assert.equal(second.message.content,'已查证，原话在这一楼。');assert.deepEqual(bodies[0].tools,tools);assert.equal(bodies[0].tool_choice,'auto');assert.equal(JSON.parse(bodies[0].custom_include_body).tools,undefined);assert.equal(bodies[0].json_schema,undefined);
  assert.equal(bodies[1].messages[2].tool_calls[0].function.arguments,'{"ref":"M1"}');assert.deepEqual(bodies[1].messages[3],{role:'tool',tool_call_id:'call_1',content:'证据'});
});

test('千语流式并行 tool_calls 碎片按 index 合并，普通流式答复及 JSON 回退正常',async()=>{
  const tools=[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}];const chunks=[{choices:[{delta:{content:'先查。',tool_calls:[{index:0,id:'a',function:{name:'look',arguments:'{"ref":'}},{index:1,id:'b',function:{name:'lookup',arguments:'{"ref":"M'}}]}}]},
    {choices:[{delta:{tool_calls:[{index:0,function:{name:'up',arguments:'"M1"}'}},{index:1,function:{arguments:'2"}'}}]}}]}, {choices:[{finish_reason:'tool_calls',delta:{}}]}];
  const events=chunks.map(x=>`data: ${JSON.stringify(x)}\n\n`).join('')+'data: [DONE]\n\n';const stream=()=>new Response(new ReadableStream({start(c){const bytes=new TextEncoder().encode(events);for(let i=0;i<bytes.length;i+=7)c.enqueue(bytes.slice(i,i+7));c.close();}}),{headers:{'Content-Type':'text/event-stream'}});
  let response=stream();const client=createCompactApiClient({fetchImpl:async()=>response});const options={config:config({stream:true,qqjRetryCount:0}),systemPrompt:'工具',taskMessages:[{role:'user',content:'查证'}],tools};
  const result=await client.generateToolTask(options);assert.equal(result.message.content,'先查。');assert.deepEqual(result.message.tool_calls.map(c=>[c.id,c.function.name,JSON.parse(c.function.arguments).ref]),[['a','lookup','M1'],['b','lookup','M2']]);
  response=new Response('data: {"choices":[{"delta":{"content":"已核对。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});assert.equal((await client.generateToolTask(options)).message.content,'已核对。');
  response=new Response(JSON.stringify({choices:[{message:{content:'JSON HTTP 包装中的普通答复'},finish_reason:'stop'}]}),{headers:{'Content-Type':'application/json'}});assert.equal((await client.generateToolTask(options)).message.content,'JSON HTTP 包装中的普通答复');
});

test('千语历史非法 arguments 按有效对象重放，原工具错误仍与调用ID相连',async()=>{
 let body;const client=createCompactApiClient({fetchImpl:async(_url,options)=>{body=JSON.parse(options.body);return jsonResponse({choices:[{message:{content:'我会修正参数。'}}]});}});
 const result=await client.generateToolTask({config:config({qqjRetryCount:0}),systemPrompt:'使用工具',tools:[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}],taskMessages:[{role:'user',content:'查资料'},{role:'assistant',content:'',tool_calls:[{id:'bad',type:'function',function:{name:'lookup',arguments:'{"ref":'}}]},{role:'tool',tool_call_id:'bad',content:'参数 JSON 不完整，请修正'}]});
 assert.equal(body.messages[2].tool_calls[0].function.arguments,'{}');assert.deepEqual(body.messages[3],{role:'tool',tool_call_id:'bad',content:'参数 JSON 不完整，请修正'});assert.equal(result.message.content,'我会修正参数。');
});

test('Studio 并发测试连接、模型列表与千语读取不拦截，未知任务仍拦截且插件忙信号不变', async () => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers(), other = Promise.withResolvers();
  let count = 0;
  const client = createCompactApiClient({ fetchImpl: async (url, options) => {
    if (++count === 3) entered.resolve();
    if (JSON.parse(options.body).messages?.at(-1).content === '普通') await other.promise;
    else await gate.promise;
    return url.endsWith('status') ? Response.json({ data:[{id:'fixture'}] }) : Response.json({choices:[{message:{content:'OK'}}]});
  } });
  const pending = [client.fetchModels({ config: config() }), client.testConnection({ config: config() }),
    client.generateToolTask({ config: config(), taskMessages:[{role:'user',content:'查资料'}], tools:[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}] })];
  try {
    await entered.promise;
    assert.equal(client.hasStudioBlockingActivity(new Set()), false);
    assert.equal(client.getActivityState().busy, true);
    const ordinary = client.generateTask({config: config(), taskMessages:[{role:'user',content:'普通'}], parseMode:'semantic'});
    assert.equal(client.hasStudioBlockingActivity(new Set()), true);
    other.resolve();
    await ordinary;
    assert.equal(client.hasStudioBlockingActivity(new Set()), false);
  } finally { gate.resolve(); other.resolve(); await Promise.all(pending); }
  assert.equal(client.getActivityState().busy, false);
});
