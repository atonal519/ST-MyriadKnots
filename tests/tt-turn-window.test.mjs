import test from 'node:test';
import assert from 'node:assert/strict';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { createBackendClient } from '../src/backend-client.js';
import { createTimeStore, createTimeRuntime } from '../src/v3/time-runtime.js';
import { TIME_HEAD_ID } from '../src/v3/time-engine.js';
import { turnRecorder } from '../src/v3/recall-turn.js';
import { createProjectionCheck } from '../src/v3/recall-time-check.js';
import { projectionWitness } from '../src/v3/recall-time-audit.js';

const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', collection = 'chat-' + chatId;

async function fixture(t, platform, n = 7) {
  const host = mockWindowsTt(t), slots = new Map(), windows = [];
  host.navigator.userAgentData = { platform };
  let onRead;
  host.navigator.locks = { async request(name, run) { windows.push([]); return run(); } };
  Object.assign(host.__TAURITAVERN__.api.extension.store, {
    async tryGetJson({ key }) {
      windows.at(-1).push(key);
      const value = slots.get(key);
      onRead?.();
      return value ? { found: true, value: structuredClone(value) } : { found: false };
    },
    async setJson({ key, value }) { slots.set(key, structuredClone(value)); },
    async deleteJson({ key }) { slots.delete(key); },
    async listKeys() { return [...slots.keys()]; },
    async listTables() { return []; },
  });
  const client = createBackendClient();
  await client.health();
  const put = (id, data, revision = 0) => client.put(collection, id, data, revision);
  const batches = Array.from({ length: n }, (_, i) => ({ id: 'ref-' + i, chatId, schemaVersion: 1,
    cutoffFloorId: 'floor', changes: [{ id: 'item-' + i, label: '归还钥匙' }] }));
  const head = { chatId, schemaVersion: 1, batchIds: batches.map(b => b.id) };
  await put(TIME_HEAD_ID, head);
  for (const b of batches) await put(b.id, b);
  const chat = [{ is_user: true, mes: '约定' }, { is_user: false, mes: '明天', swipes: ['明天','今天'], swipe_id: 0 },
    { is_user: true, mes: '去哪里' }];
  const root = { chatId, narrativeGeneration: 'story', headCheckpointId: 'checkpoint' };
  const live = { root, rootRevision: 952 };
  const store = createTimeStore({ client });
  let owner = chatId, calendar = null;
  const runtime = createTimeRuntime({ store, isEnabled: () => true, getReachable: () => live,
    session: { identity: () => ({ chatId: owner }) }, hostAdapter: { snapshot: () => ({ chat }) },
    storyCalendarProvider: () => calendar });
  const deps = { reminders: batches.map(b => ({ itemId: b.changes[0].id })), corrections: [] };
  const record = turnRecorder({ head, batches }, new Map(deps.reminders.map((r,i) => [r.itemId,i])), deps,
    { bodyFloors: [{ floorId: 'floor', hostLocator: { messageIndex: 1 } }] }, JSON.stringify([null,'',{}]), null);
  const saved = await record({ timeDependencies: deps, userMessageIndex: 2 }, { chat }, 32000, 8000);
  async function run({ signal, limit = 8000 } = {}) {
    windows.length = 0;
    const check = createProjectionCheck('receipt', signal, 5000);
    try {
      return await runtime.recallProjection({ ...root, status: 'ready', rootRevision: live.rootRevision },
        { turn: { index: 2, revision: 1, saved, context: 32000, limit, signal }, timeCheck: check });
    } finally { check.finish('done'); }
  }
  const widths = () => windows.map(rows => rows.length);
  assert.equal((await run()).turnMatched, true);
  assert.deepEqual(widths(), [1,n]);
  live.rootRevision++;
  return { put, run, head, batches, chat, live, widths, store, runtime, client,
    move: () => { owner = 'other'; }, changeCalendar: () => { calendar = { months: 5 }; },
    during: fn => { onRead = fn; } };
}

for (const platform of ['Windows', 'Android']) {
  const prefix = 'perf44 ' + platform + ' TT 同轮翻页 ';
  test(prefix + '根推进只排一次队，原根直接命中，完整缓存只读目录', async t => {
    const f = await fixture(t, platform);
    const first = await f.run();
    assert.equal(first.turnMatched, true);
    assert.deepEqual(f.widths(), [8]);
    assert.equal((await f.run()).turnMatched, true);
    assert.deepEqual(f.widths(), []);
    f.live.rootRevision++;
    assert.equal(projectionWitness(first).inspect(0).reason, 'rootChanged');
    await f.store.read(chatId);
    assert.equal((await f.run()).turnMatched, true);
    assert.deepEqual(f.widths(), [1]);
    f.runtime.invalidate();
    assert.equal((await f.run()).turnMatched, true);
    assert.deepEqual(f.widths(), [1,7]);
  });
  test(prefix + '八条引用仍按原窗口读，不扩并发', async t => {
    const f = await fixture(t, platform, 8);
    assert.equal((await f.run()).turnMatched, true);
    assert.deepEqual(f.widths(), [1,8]);
  });
  test(prefix + '批读中发布删除，旧结果中止，下次按新目录处理', async t => {
    const f = await fixture(t, platform);
    let write;
    f.during(() => {
      f.during(null);
      write = f.store.putHead(chatId, { ...f.head, pendingDeletionRecords: ['ref-2'] }, 1);
    });
    assert.equal(await f.run(), null);
    assert.equal((await write).revision, 2);
    assert.equal((await f.run()).turnMatched, false);
    assert.deepEqual(f.widths(), [1]);
  });
  test(prefix + '中断批读后队列可继续，下一次读到新正文', async t => {
    const f = await fixture(t, platform);
    const controller = new AbortController();
    f.during(() => { f.during(null); controller.abort(); });
    await assert.rejects(f.run({signal: controller.signal}), {name: 'AbortError'});
    const row = f.batches[0];
    row.changes[0].label = '取消后修改';
    await f.put(row.id, row, 1);
    assert.equal((await f.run()).turnMatched, false);
  });
  for (const change of ['edit','binding','missing','swap','replace','delete','tail','manual','partial']) {
    test(prefix + change + ' 以本次目录、引用和尾批为准', async t => {
      const f = await fixture(t, platform);
      const {head, batches, put} = f;
      const b = batches[2];
      if (change === 'edit' || change === 'binding') {
        if (change === 'edit') b.changes[0].label = '归还包裹';
        else b.changes[0].observationKey = 'other';
        await put(b.id, b, 1); // Same directory, same batch ID, different payload.
      } else if (change === 'missing') {
        await f.client.remove(collection,b.id,1);
      } else {
        if (change === 'swap') [head.batchIds[1],head.batchIds[2]] = [head.batchIds[2],head.batchIds[1]];
        if (change === 'replace') {
          head.batchIds[2] = 'new-id';
          await put('new-id',{...b,id:'new-id'});
        }
        if (change === 'delete') head.pendingDeletionRecords = ['ref-1'];
        if (['tail','manual','partial'].includes(change)) {
          const d = { floorId:'floor' };
          await put('extra',{...b,id:'extra',cutoffAssistantSeq:1,signature:'appended',dependencies:[d],
            bodyReads:[d],resolvedItemIds:[b.changes[0].id],manualEdit:change==='manual'});
          head.batchIds.push('extra');
          head.lastRun={status:change==='partial'?'partial':'completed',cutoffFloorId:'floor',cutoffAssistantSeq:1};
          head.lastAttemptSignature='appended';
        }
        await put(TIME_HEAD_ID,head,1);
      }
      const value=await f.run();
      if(change==='missing')assert.equal(value,null);
      else assert.equal(value.turnMatched,change==='tail');
      assert.deepEqual(f.widths(),['replace','tail','manual','partial'].includes(change)?[8,1]:[8]);
    });
  }
  for (const change of ['body','swipe','exclude','calendar','budget','switch','newRoot','stop','late','invalidate']) {
    test(prefix + change + ' 不能放行旧结果',async t=>{
      const f=await fixture(t,platform), controller=new AbortController();
      const edit=()=>{ f.chat[1].mes='今天'; };
      if(change==='swipe')f.chat[1].swipe_id=1;
      if(change==='exclude')f.chat[1].extra={qianqianjie_memory_excluded:true};
      if(change==='calendar')f.changeCalendar();
      f.during(()=>{
        if(change==='body')edit();
        if(change==='switch')f.move();
        if(change==='newRoot')f.live.rootRevision++;
        if(change==='stop')controller.abort();
        if(change==='invalidate')f.store.invalidate(chatId);
      });
      const run=f.run({signal:controller.signal,limit:change==='budget'?7999:8000});
      if(change==='stop')return assert.rejects(run,{name:'AbortError'});
      const result=await run;
      if(change==='late'){
        assert.equal(result.turnMatched,true);
        edit();
        assert.equal(projectionWitness(result).inspect(0).reason,'sourceChanged');
      }else assert.ok(!result?.turnMatched);
    });
  }
}
