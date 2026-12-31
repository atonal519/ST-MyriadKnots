import test from 'node:test';
import assert from 'node:assert/strict';
import { createFoundationRuntime } from '../src/v3/foundation-runtime.js';
import { createFoundationStore } from '../src/v3/foundation-store.js';
import { scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { createHostAdapter } from '../src/v3/host-adapter.js';

function fixture(t, { tt = true, hidden = false, scheduler = true, throws = false, cancel = false } = {}) {
  const calls = [], counts = [], batches = [], observed = [];
  const ctx = {
    chatId: 'test', userAvatar: 'tester.png', characterId: 0, characters: [{ avatar: 'actor.png', name: 'QA' }],
    chatMetadata: { qianqianjie: { schemaVersion: 2, chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } },
    chat: Array.from({ length: 200 }, (_, i) => [
      { is_user: false, is_system: false, mes: '合成回复 ' + i, swipe_id: 0 },
      { is_user: true, mes: '确认 ' + i, send_date: '合成' + i },
    ]).flat(),
  };
  const hostAdapter = createHostAdapter({ globalRef: { SillyTavern: { getContext: () => ctx } } });
  const base = createFoundationStore({ client: { get: assert.fail, put: assert.fail },
    contextProvider: () => ({}), isEnabled: () => true });
  let reads = 0;
  const runtime = createFoundationRuntime({ hostAdapter, contextProvider: () => ctx,
    store: { ...base, async readReachable() { reads++; return { status: 'uninitialized' }; } },
    async scanCandidates(chat, options) {
      observed.push(typeof options.yieldControl);
      const result = await scanAssistantCandidates(chat, options);
      batches.push(result);
      return result;
    },
  });
  const turn = async () => {
    calls.push('scheduler');
    if (cancel) runtime.invalidate();
    if (throws) throw Error('unsupported scheduler');
  };
  for (const [key, value] of Object.entries({
    __TAURITAVERN__: tt ? { api: { extension: { store: {} } } } : undefined,
    document: { hidden }, scheduler: scheduler ? { yield: turn } : undefined,
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  const ttOpen = { count(k) { counts.push(k); }, stage() {} };
  return { runtime, ctx, ttOpen, batches, calls, counts, observed, reads: () => reads };
}

for (const [name, options, expected] of [
  ['TT 前台', {}, 2], ['TT 隐藏', { hidden: true }, 0],
  ['TT 无调度 API', { scheduler: false }, 0], ['TT 调度拒绝', { throws: true }, 2],
  ['原生 ST', { tt: false }, 0],
]) test(name + ' 开档扫描保留每 50 楼让行与全部候选内容、归属和顺序', async t => {
  const h = fixture(t, options);
  const state = await h.runtime.inspect('memoryRefresh', { ttOpen: h.ttOpen });
  assert.equal(state.status, 'uninitialized');
  assert.equal(h.reads(), 1);
  assert.equal(h.calls.length, expected);
  assert.equal(h.counts.filter(k => k === 'scanYields').length, 4);
  assert.deepEqual(h.batches[0], await scanAssistantCandidates(h.ctx.chat,
    { chatId: h.ctx.chatMetadata.qianqianjie.chatId }));
  if (options.tt === false) assert.deepEqual(h.observed, ['undefined']);
});

test('TT 开档纯文本与共享清洗逐项一致，自定义标记、围栏、空正文与换页仍按完整规则处理', async t => {
  const { ctx, ttOpen } = fixture(t);
  const text = [
    '  一行\r\n\n\r\n\n  第二行 🎐\t ', ' \r\n\n \n\n\n  ', '正文[普通]没有标签',
    '\uFEFF杂项\u00A0\r\r\r末尾\u3000', '首段开始草稿结束尾段', '[NOTE]草稿[/NOTE]只留正文',
    '```html\n未带标签\n```', '~~~html\n另一段\n~~~', '```', '~~~',
    '<think>临时说明</think>', '<content>第一行<br>末尾</content>', '<!-- 注释 -->',
    '之前<draft>草案</draft>之后', '甲 < 乙', '空结尾...', '一段\n\n\n\n\n\n最后',
  ];
  const chat = text.flatMap((body, i) => [
    { is_user: false, mes: '未选的另一页', swipes: ['另一页', body], swipe_id: 1 },
    { is_user: true, send_date: i },
  ]);
  const chatId = ctx.chatMetadata.qianqianjie.chatId;
  for (const sanitizerOptions of [
    {}, { keepTags: '正文，content', extraTags: 'draft' },
    { keepTags: '开始...结束' }, { extraTags: '开始...结束' },
    { keepTags: '[note]...[/note]' }, { extraTags: '[note]...[/note]' },
    { keepTags: ['content'], extraTags: ['开始...结束'] },
  ]) {
    const collect = async opening => {
      const issues = [];
      const rows = await scanAssistantCandidates(chat, { chatId, sanitizerOptions, captureRawContent: true,
        ...(opening ? { ttOpen, coverageRoot: { chatId } } : {}), onContentIssue: e => issues.push(e) });
      return { rows, issues };
    };
    const expected = await collect(false);
    assert.ok(expected.issues.length > 0);
    assert.deepEqual(await collect(true), expected);
  }
});

test('非开档扫描继续走原路径', async t => {
  const h = fixture(t);
  await h.runtime.inspect('manual');
  assert.deepEqual(h.observed, ['undefined']);
  assert.equal(h.calls.length, 0);
  assert.equal(h.batches[0].length, 200);
});

test('TT 在让行中切档，旧扫描不完成、不读图、不发布错误', async t => {
  const h = fixture(t, { cancel: true });
  const result = await h.runtime.inspect('memoryRefresh', { ttOpen: h.ttOpen });
  assert.deepEqual(h.calls, ['scheduler']);
  assert.equal(h.batches.length, 0);
  assert.equal(h.reads(), 0);
  assert.equal(h.runtime.getReachable(), null);
  assert.notEqual(result.status, 'error');
  assert.equal(h.runtime.hasStudioBlockingActivity(), false);
});

for(const platform of ['Windows','Android']){
  test(platform+' TT #568 开档根读取与扫描重叠，图恢复等扫描结束，只读一次',async t=>{
    const h=fixture(t);
    const prior=Object.getOwnPropertyDescriptor(globalThis,'navigator');
    t.after(()=>prior?Object.defineProperty(globalThis,'navigator',prior):delete globalThis.navigator);
    Object.defineProperty(globalThis,'navigator',{configurable:true,value:{userAgentData:{platform}}});
    const events=[];
    const hostAdapter=createHostAdapter({globalRef:{SillyTavern:{getContext:()=>h.ctx}}});
    const id=h.ctx.chatMetadata.qianqianjie.chatId;
    const scanGate=Promise.withResolvers(), readStarted=Promise.withResolvers();
    const client={get:async(_,key)=>{
      events.push(key);readStarted.resolve();
      throw Object.assign(new Error('new'),{status:404});
    },put:assert.fail};
    const store=createFoundationStore({client,contextProvider:()=>({chatId:id})});
    let overlap=0;
    const runtime=createFoundationRuntime({hostAdapter,contextProvider:()=>h.ctx,store,
      async scanCandidates(chat,options){
        await scanGate.promise;
        const result=await scanAssistantCandidates(chat,options);
        events.push('scan');
        return result;
      }});
    const ttOpen={...h.ttOpen,addStage(k,ms){if(k==='scanRootOverlapMs')overlap+=ms;}};
    const open=runtime.inspect('memoryRefresh',{ttOpen,deferProjectionCache:assert.fail});
    await new Promise(resolve=>setImmediate(resolve));
    const first=[...events];
    scanGate.resolve();
    const state=await open;
    assert.deepEqual(first,['v3-root']);
    await readStarted.promise;
    assert.deepEqual(events,['v3-root','scan']);
    assert.equal(state.status,'uninitialized');
    assert.ok(overlap>0);
    assert.equal(runtime.hasStudioBlockingActivity(),false);
  });
}

for(const kind of ['invalidate','changedIdentity','reject','version','rootError']){
  test('TT 开档重叠安全边界 '+kind,async t=>{
    const h=fixture(t);
    const hostAdapter=createHostAdapter({globalRef:{SillyTavern:{getContext:()=>h.ctx}}});
    const id=h.ctx.chatMetadata.qianqianjie.chatId;
    let reads=0,version=0;
    const store=createFoundationStore({
      client:{async get(_,key){
        assert.equal(key,'v3-root');reads++;
        if(kind==='rootError')throw Error('root failed');
        throw Object.assign(Error('new'),{status:404});
      },put:assert.fail},
      coreRecordCache:{captureIdentityVersion:()=>({version})},contextProvider:()=>({chatId:id})
    });
    const runtime=createFoundationRuntime({hostAdapter,contextProvider:()=>h.ctx,store,
      async scanCandidates(chat,options){
        await new Promise(resolve=>setImmediate(resolve));
        if(kind==='reject')throw Error('scan failed');
        if(kind==='invalidate')runtime.invalidate();
        if(kind==='changedIdentity')h.ctx.chatMetadata.qianqianjie.chatId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        if(kind==='version')version++;
        return scanAssistantCandidates(chat,options);
      }});
    const state=await runtime.inspect('memoryRefresh',{ttOpen:h.ttOpen,deferProjectionCache:assert.fail});
    assert.equal(reads,kind==='version'?2:1);
    if(kind==='invalidate')assert.notEqual(state.status,'error');
    else assert.equal(state.status,kind==='version'?'uninitialized':'error');
    assert.equal(runtime.getReachable()?.root??null,null);
    assert.equal(runtime.hasStudioBlockingActivity(),false);
  });
}
