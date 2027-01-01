import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { mockWindowsTt } from './windows-tt-solo.mjs';
import { createAutoHideController, ownsAutoHideMarker } from '../../src/v3/auto-hide.js';
import { createTimeRuntime, createTimeStore } from '../../src/v3/time-runtime.js';
import { TIME_HEAD_ID, projectTime } from '../../src/v3/time-engine.js';
import { createFloorRecord, scanAssistantCandidates } from '../../src/v3/foundation-domain.js';
import { createProjectionCheck, projectionDiagnostic } from '../../src/v3/recall-time-check.js';
import { selectRecall, buildRecallQueryContext } from '../../src/v3/recall-selector.js';
import { describeTiming } from '../../src/tt-first-send.js';
import { compileQianshiDelta, projectQianshiGraph } from '../../src/v3/qianshi-domain.js';

// Use real selection, receipt sealing, time replay and host interception. Only
// the host and the record transport are local doubles. No sleeps for races.
export function registerTimeRaceTests({ createRuntimeHarness, singleFloorReachable, latestPromptValue,
  flushReceiptSave, CHAT, GEN, PERSON, RECALL_PROMPT_SLOT, RECALL_RECEIPT_KEY }) {
  async function fixture(options = {}) {
    let onReturn, onAnnual, onRead, onBatch, onWrite, time, calendar=null, reads=0, batches=0;
    const native=options.native ? {
      manualMemorySnapshot:()=>raw,
      prepareMemory:async()=>({status:'ready',reachable:raw}),
      rootReader:async()=>({status:'ready',data:raw.root,revision:raw.rootRevision}),
      identityProjectionProvider:async()=>({identityRedirectsByEntityId:{},deletedEntityIds:[]}),
      recentBodyFloorLimit:()=>1,
      semanticProvider:async()=>({candidates:[]}),
      qianshiProgressProvider:async()=>null,
    } : {};
    const h = createRuntimeHarness({ ...native, ...options, timeProjectionProvider: async (source, options) => {
      const value = await time.recallProjection(source, options);
      await onReturn?.(options?.timeCheck?.phase ?? 'receipt', value);
      return value;
    } });
    h.chat.unshift({ is_user: true, mes: '前置用户约好今日在钟楼归还钟楼钥匙。' });
    h.chat[1].mes = '<!-- QQJ-start | date=2026-05-02 | weekday=周六 | time=09:00 -->钟楼已经安静。<!-- QQJ-end | date=2026-05-02 | weekday=周六 | time=09:00 -->';
    const raw = await singleFloorReachable({ text: '钟楼已经安静。', withMemory: !!options.native });
    const [candidate] = await scanAssistantCandidates(h.chat, { chatId: CHAT });
    const id = options.overdueProof ? '11111111-1111-4111-8111-111111111111' : raw.floors[0].id;
    raw.floors = [createFloorRecord({ candidate, id, chatId: CHAT, narrativeGeneration: GEN })];
    if(options.native)raw.floorMemories[0].floorId=id;
    const batch = { id: 'v3-time-batch-A', schemaVersion: 1, chatId: CHAT, cutoffFloorId: id,
      changes: [{ id: 'clock-appointment', subjectEntityId: PERSON, subjectName: '裴晚生', type: 'deadline',
        status: 'active', label: '归还钟楼钥匙', observation: '今天必须归还钟楼钥匙',
        observationTime: projectTime('2026-05-01'), dueTime: projectTime('2026-05-02') }] };
    if(options.overdueProof) Object.assign(batch.changes[0], {
      observationTime:projectTime('2026-04-01'),dueTime:projectTime('2026-04-10') });
    const records = [batch];
    if (options.pair) {
      const first = batch.changes[0];
      const second = structuredClone(batch);
      second.id = 'v3-time-batch-C';
      if (options.pair === 'split') {
        h.chat.splice(2,0,{is_user:true,mes:'前往河岸。'},{is_user:false,mes:h.chat[1].mes.replace('钟楼','河岸')});
        const [,other] = await scanAssistantCandidates(h.chat,{chatId:CHAT});
        second.cutoffFloorId = '22222222-2222-4222-8222-222222222222';
        raw.floors.push(createFloorRecord({candidate:other,id:second.cutoffFloorId,chatId:CHAT,narrativeGeneration:GEN}));
        if(options.native)raw.floorMemories.push({...structuredClone(raw.floorMemories[0]),id:'memory-other',
          floorId:second.cutoffFloorId,summary:{effectiveSource:'ai',aiText:'河岸收到包裹。'}});
      }
      first.observationKey='obs-A';
      const other=second.changes[0];
      Object.assign(other,{id:'river',label:'钟楼外接应',observation:'钟楼接应',observationKey:'obs-C',
        observationTime:projectTime('2026-05-01'),dueTime:projectTime('2026-05-02')});
      if(options.pair==='chain')Object.assign(other,{id:first.id,previousObservationKey:'obs-A'});
      for(const row of [batch,second]) {
        row.dependencies=[{floorId:row.cutoffFloorId,memoryId:'memory-'+row.cutoffFloorId}];
        row.changes[0].sourceRefs=[{...row.dependencies[0],sourceKey:row.id}];
      }
      records.push(second);
    }
    const head = { schemaVersion: 1, chatId: CHAT, batchIds: records.map(b=>b.id),
      ...(options.timeReply && {bodyStart:{floorId:id}}) };
    const record = (data, revision = 1) => ({ revision, generationId: GEN, data: structuredClone(data) });
    let current = record(head, options.initialHead ?? 2);
    const store = createTimeStore({ client: {
      async get(_, key) {
        reads++;
        assert.equal(key, TIME_HEAD_ID);
        return onRead ? onRead(structuredClone(current)) : structuredClone(current);
      },
      async getMany(_, ids) {
        batches++;
        const substitute = await onBatch?.();
        if (Array.isArray(substitute)) return substitute;
        return ids.map(recordId => ({ recordId, status: 200, envelope: record(records.find(b=>b.id===recordId) ?? batch) }));
      },
      async put(_, key, data, revision) {
        await onWrite?.();
        if (key !== TIME_HEAD_ID && options.timeReply) {
          assert.ok(!records.some(b=>b.id===key));
          records.push(structuredClone(data));
        }
        if (key !== TIME_HEAD_ID) return record(data);
        assert.equal(current.revision, revision);
        current = record(data, revision + 1);
        return structuredClone(current);
      },
    } });
    time = createTimeRuntime({ store, waitForRecall: options.coordinate ? (...args) => {
      const pending=h.runtime.waitForNormalRecall?.(...args);
      if (pending) options.coordinate();
      return pending;
    } : undefined,
      foundationStore: {readRoot:async()=>({data:raw.root})}, session: { identity: () => ({ chatId: CHAT }) },
      getReachable: () => raw, hostAdapter: { snapshot: () => ({ chat: h.chat, context: h.context }) },
      isEnabled: () => true, storyCalendarProvider:()=>calendar,
      annualSettingsProvider: async () => { await onAnnual?.(); return { ready: options.overdueProof===true }; },
      generateTimeTask: options.timeReply ?? (() => assert.fail('unexpected call')), logger: { warn() {} } });
    const run = async (type = 'normal', size = 12000) => {
      const result = await h.runtime.intercept(h.chat, size, v => stops.push(v), type);
      await flushReceiptSave();
      return result.lastRecall;
    };
    const stops = [];
    const probe = async (source = h.source) => {
      const check = createProjectionCheck('commit', null, 5000);
      const value = await time.recallProjection(source, { timeCheck: check });
      const sample = check.finish(value ? 'ready' : 'unavailable');
      return { value, sample };
    };
    return { h, time, store, run, probe, stops, raw, head,
      records,
      revise: () => store.putHead(CHAT,{...head,batchIds:records.map(b=>b.id)},current.revision),
      counts:()=>[reads,batches], setCalendar:()=>{calendar={months:4,prefix:'春'};},
      async replace(kind='title'){
        batch.id='v3-time-batch-B';
        const item=batch.changes[0];
        item.label='另一个提醒标题';
        if(kind==='manual'){batch.manualEdit=true;item.manualFields=['label'];}
        if(kind==='near')item.dueTime=projectTime('2026-05-03');
        if(kind==='binding')item.observationKey='changed-origin';
        if(kind==='calendar')calendar={months:4,prefix:'春'};
        if(kind==='pause'){
          const floor=raw.floors[0];
          const delta=await compileQianshiDelta({floor,packet:{qianshi:{events:[
            {key:'event-1',title:'交还钥匙',description:'在柜台交还钥匙。',status:'planned',
              matter:true,following:true,scheduledTime:'2026-04-10'}],order:[]}}});
          const event=delta.events[0];
          raw.floorMemories=[{id:'44444444-4444-4444-8444-444444444444',floorId:floor.id,recordStatus:'active',
            qianshiDelta:{...delta,events:[{...event,following:false}]}}];
          const graph=projectQianshiGraph(raw);
          assert.equal(graph.matters.length,1);
          assert.equal(graph.matters[0].following,false);
          item.qianshiRef={matterId:graph.matters[0].matterId,originEventId:graph.matters[0].origin.eventId};
        }
        await store.putHead(CHAT,{...head,batchIds:[batch.id]},current.revision);
      },
      remove: () => store.putHead(CHAT, { ...head, batchIds: [] }, current.revision),
      unrelated: () => store.putBatch(CHAT, { ...batch, id: 'v3-time-batch-B', changes: [] }),
      prompt: () => latestPromptValue(h.prompts, RECALL_PROMPT_SLOT) ?? '',
      returned: fn => { onReturn = fn; }, annual: fn => { onAnnual = fn; },
      read: fn => { onRead = fn; }, batch: fn => { onBatch = fn; }, write: fn => { onWrite = fn; } };
  }

  for (const platform of ['Windows','Android','ST']) {
    const device = t => { if (platform !== 'ST') mockWindowsTt(t).navigator.userAgentData = { platform }; };
    if (process.env.TT_FIXTURES_V1) for (const length of [24,360]) {
      test('perf40 TT-QA '+platform+' CHAT-01 GEN-01/02/03 STORE-01 PERF-01 '+length, async t=>{
        device(t);
        const read=name=>readFile(resolve(process.env.TT_FIXTURES_V1,name),'utf8');
        const [header,...rows]=(await read('chat/TT-QA-'+String(length).padStart(3,'0')+'楼.jsonl'))
          .trim().split(/\r?\n/u).map(line=>JSON.parse(line));
        assert.match(header.character_name,/^TT-QA-/u);
        assert.equal(rows.length,length);
        const {cases}=JSON.parse(await read('mock/stream-cases.json'));
        let calls=0;
        const f=await fixture({pair:'same',useDefaultSelector:true,
          generateUtilityTask:async()=>{calls++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};}});
        f.raw.root.headCheckpointId=f.raw.checkpoint.id=f.h.source.headCheckpointId;
        f.h.chat.unshift(...structuredClone(rows.slice(0,-3)));
        const emit=(name,...args)=>f.h.handlers.get(name)(...args);
        const start=performance.now();
        let original;
        for(const [type,stream] of [['normal','normal'],['swipe','details'],['regenerate','empty'],['regenerate','cancel']]){
          emit('generation-started',type);
          if(type==='regenerate' && !f.h.chat.at(-1).is_user){
            f.h.chat.pop();
            emit('message-deleted',f.h.chat.length);
          }
          const result=await f.run(type);
          if(type==='normal')original=f.prompt();
          assert.ok(original);
          assert.equal(f.prompt(),original);
          assert.deepEqual([result.status,result.reusedReceipt,calls,f.h.saves,f.stops.length],['ready',type!=='normal',1,1,0]);
          const {chunks}=cases.find(row=>row.id===stream);
          for(const chunk of chunks)emit('stream',chunk);
          const mes=chunks.join('');
          if(type==='normal')f.h.chat.push({is_user:false,mes,swipe_id:0,swipes:[mes]});
          if(type==='swipe'){
            const reply=f.h.chat.at(-1);
            reply.swipes.push(mes);
            Object.assign(reply,{mes,swipe_id:1});
          }
          if(stream==='cancel')emit('generation-stopped');
          emit('generation-ended');
        }
        assert.deepEqual(f.h.chat[18],rows[18]);
        t.diagnostic(JSON.stringify({platform,length,ms:Math.round(performance.now()-start),calls,stops:f.stops.length}));
      });
      test('perf37 TT-QA '+platform+' GEN-01/02 STORE-01 PERF-01 '+length, async t => {
        device(t);
        const read = name => readFile(resolve(process.env.TT_FIXTURES_V1,name),'utf8');
        const [header,...rows] = (await read('chat/TT-QA-'+String(length).padStart(3,'0')+'楼.jsonl'))
          .trim().split(/\r?\n/u).map(line=>JSON.parse(line));
        assert.match(header.character_name,/^TT-QA-/u);
        assert.equal(rows.length,length);
        const streams = JSON.parse(await read('mock/stream-cases.json')).cases;
        const samples = [];
        for (const kind of ['normal','details','cancel']) {
          let calls=0;
          const open = async version => {
            const f=await fixture({pair:'same',pluginVersion:'2.1.0-tt-perf.'+version,useDefaultSelector:true,
              generateUtilityTask:async()=>{calls++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};}});
            // Keep the clock witness and query in the final three synthetic slots.
            f.h.chat.unshift(...structuredClone(rows.slice(0,-3)));
            f.emit=(event,...args)=>f.h.handlers.get(event)(...args);
            return f;
          };
          const old=await open(35);
          old.emit('generation-started','normal');
          assert.equal((await old.run()).status,'ready');
          for (const text of streams.find(row=>row.id==='empty').chunks) old.emit('stream',text);
          old.emit('generation-ended');
          const f=await open(37);
          f.h.userMessage.extra=JSON.parse(JSON.stringify(old.h.userMessage.extra));
          const saved=f.h.userMessage.extra[RECALL_RECEIPT_KEY];
          const start=performance.now();
          f.emit('generation-started','regenerate');
          const reused=await f.run('regenerate');
          samples.push({ms:Math.round((performance.now()-start)*10)/10,reads:f.counts(),calls:calls-1,saves:f.h.saves});
          assert.deepEqual([reused.reusedReceipt,calls,f.h.saves,f.stops.length],[true,1,0,0]);
          const stream=streams.find(row=>row.id===kind);
          for (const text of stream.chunks) f.emit('stream',text);
          if (kind==='cancel') f.emit('generation-stopped');
          else f.h.chat.push({is_user:false,mes:stream.chunks.join('')});
          f.emit('generation-ended');
          f.records[1].id+='-changed';
          f.records[1].changes[0].observation='合成变更';
          await f.revise();
          f.emit('generation-started','regenerate');
          if (kind!=='cancel') f.h.chat.pop();
          assert.notEqual((await f.run('regenerate')).status,'ready');
          assert.deepEqual([calls,f.h.saves,f.prompt()],[1,0,'']);
          assert.equal(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
        }
        t.diagnostic(platform+' '+length+' '+JSON.stringify(samples));
      });
    }
    if(platform!=='ST') for(const mode of ['same','emptyBatch','rename','rebind','edit','added','late']) {
      test('perf38 '+platform+' 跨重载重试按实际人物核验 '+mode, async t=>{
        device(t);
        let requests=0, queries=0, name='裴先生';
        async function open(version) {
          const f=await fixture({native:true,pair:'split',pluginVersion:'2.1.0-tt-perf.'+version,
            identityProjectionProvider:async()=>({currentNamesByEntityId:{[PERSON]:name}}),
            semanticProvider:async()=>{ queries++; return {candidates:[],diagnostic:{status:'ready'}}; },
            useDefaultSelector:true,
            generateUtilityTask:async()=>{requests++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};}});
          f.raw.entities.push({id:PERSON,entityType:'person',displayName:'裴晚生',recordStatus:'active',aliases:[],specialRole:'none'});
          Object.assign(f.raw.floorMemories[0],{participants:[{entityId:PERSON,presence:'present'}],
            commitments:[{speakerEntityId:PERSON,targetEntityIds:[],kind:'promise',content:'在钟楼等到天亮',status:'made',exactAnchorId:null}]});
          for(let i=2;i<8;i++) f.h.chat.splice(-1,0,{is_user:true,mes:'继续'+i},{is_user:false,mes:f.h.chat[1].mes.replace('钟楼','河岸'+i)});
          const candidates=await scanAssistantCandidates(f.h.chat,{chatId:CHAT});
          for(const [i,candidate] of candidates.entries()){
            if(i<2)continue;
            const id='22222222-2222-4222-8222-22222222222'+(i+1);
            f.raw.floors.push(createFloorRecord({candidate,id,chatId:CHAT,narrativeGeneration:GEN}));
            f.raw.floorMemories.push({...structuredClone(f.raw.floorMemories[1]),id:'memory-'+i,floorId:id,summary:{effectiveSource:'ai',aiText:'河岸上的包裹'+i}});
          }
          f.h.context.chatId='host-a';
          f.emit=(event,...args)=>f.h.handlers.get(event)(...args);
          return f;
        }
        const old=await open(35);
        old.emit('generation-started','normal');
        const sent=await old.run();
        assert.equal(sent.status,'ready',JSON.stringify([sent.error,sent.skipReasons]));
        const original=old.prompt();
        assert.match(original,/裴先生/);
        assert.deepEqual([queries,requests],[1,1]);
        old.emit('generation-stopped');old.emit('generation-ended');
        const f=await open(38);
        f.h.userMessage.extra=JSON.parse(JSON.stringify(old.h.userMessage.extra));
        if(mode==='rename')name='裴老师';
        if(mode==='rebind')f.records[1].changes[0].sourceRefs[0].sourceKey='new';
        if(mode==='edit')f.records[1].changes[0].label='更新的约定';
        if(['emptyBatch','added'].includes(mode)){
          const b=structuredClone(f.records[1]);b.id='next';
          if(mode==='emptyBatch')b.changes=[];
          else Object.assign(b.changes[0],{id:'extra',observationKey:'extra',label:'新的约定'});
          f.records.push(b);
        }
        if(mode!=='same')await f.revise();
        if(mode==='late')f.returned(async phase=>{if(phase==='receipt')await f.unrelated();});
        f.emit('generation-started','regenerate');
        const r=await f.run('regenerate');
        const reuse=['same','emptyBatch'].includes(mode);
        if(mode==='late'){
          assert.notEqual(r.status,'ready');assert.equal(f.prompt(),'');
          assert.deepEqual([queries,requests,f.h.saves],[1,1,0]);return;
        }
        assert.equal(r.status,'ready',JSON.stringify([r.error,r.skipReasons,r.timings.timeOutcome]));
        assert.equal(r.reusedReceipt,reuse,JSON.stringify([r.timings.reselectionReason,r.timings.timeOutcome]));
        assert.deepEqual([queries,requests,f.h.saves],reuse?[1,1,0]:[2,2,1]);
        if(reuse)assert.equal(f.prompt(),original);
        if(mode==='rename')assert.match(f.prompt(),/裴老师/);
        const diag=projectionDiagnostic(r.timings);
        if(!reuse){
          assert.equal(diag.retryComparison?.cause,({rename:'text',edit:'text',rebind:'source',added:'count'})[mode]);
          assert.equal(diag.retryComparison?.oldInputs,2);
          assert.equal(diag.retryComparison?.newInputs,mode==='added'?3:2);
          const summary=describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{}}},null,diag);
          assert.match(summary.旧回执核对,/提醒候选 2 → [23]/);
          assert.doesNotMatch(JSON.stringify(diag),/裴先生|裴老师|归还|钟楼|obs-A|v3-time-batch/);
          f.emit('generation-ended');f.emit('generation-started','regenerate');
          assert.equal((await f.run('regenerate')).reusedReceipt,true);
          assert.deepEqual([queries,requests,f.h.saves],[2,2,1]);
        }
      });
    }
    for (const mode of ['reload','direct','same','empty','failed','liveFailed','missing','recovered','body','swipes',
      'stream','changedUser','edited','switched','hostChanged','replaced','late','concurrent','swipe','automatic','long','native']) {
      test('perf37 '+platform+' 跨重载正文重试 '+mode, async t => {
        device(t);
        let calls = 0;
        const open = async version => {
          const f = await fixture({ pair:mode==='native'?'split':'same', native:mode==='native',
            pluginVersion:'2.1.0-tt-perf.'+version, useDefaultSelector:mode!=='native',
            selector:input=>{calls++;return selectRecall(input);},
            generateUtilityTask:async()=>{
              calls++;
              if (calls===2 && ['failed','liveFailed'].includes(mode)) throw Error('offline');
              if (calls===2 && mode==='concurrent') { f.records.at(-1).id+='-new'; await f.revise(); }
              return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
            } });
          f.emit = (key,...args) => f.h.handlers.get(key)(...args);
          f.h.context.chatId = 'host-a';
          if (mode==='long') {
            for (let i=2;i<1019;i++) {
              const row = structuredClone(f.records[1]);
              row.id='batch-'+i;
              if (i<4) Object.assign(row.changes[0],{id:'extra-'+i,observationKey:'extra-'+i,label:'钟楼记录'+i,observation:'归还藏品'+i});
              else row.changes=[];
              f.records.push(row);
            }
            await f.revise();
            f.h.chat.unshift(...Array.from({length:602},(_,i)=>({is_user:i%2===1,mes:'合成前文'+i})));
          }
          return f;
        };
        const old = await open(35);
        old.emit('generation-started','normal');
        assert.equal((await old.run()).status,'ready');
        old.emit('generation-stopped');
        old.emit('generation-ended');
        const saved = JSON.parse(JSON.stringify(old.h.userMessage.extra[RECALL_RECEIPT_KEY]));
        if (mode==='long') {
          assert.equal(saved.userMessageIndex,604);
          assert.equal(saved.timeDependencies.reminders.length,4);
        }
        const live = mode==='liveFailed';
        const f = live ? old : await open(37);
        if (!live) f.h.userMessage.extra = { [RECALL_RECEIPT_KEY]: saved };
        if (!live && mode!=='direct') {
          assert.equal((await f.h.runtime.restorePersistedReceipt()).lastRecall?.restoredReceipt,true);
          assert.equal(f.prompt(),'');
        }
        if (mode!=='same') {
          const next=structuredClone(f.records[1]);
          next.id='v3-time-batch-third';
          Object.assign(next.changes[0],{id:'third',observationKey:'third-origin',label:'钟楼交接',observation:'钟楼核对相册'});
          f.records.push(next);
          await f.revise();
        }
        if (['body','swipes','empty'].includes(mode))
          f.h.chat.push({is_user:false,mes:mode==='body'?'部分正文':'',swipes:mode==='swipes'?['有字','']:['']});
        const type=mode==='swipe'?'swipe':'regenerate';
        f.emit('generation-started',type,{automatic_trigger:mode==='automatic'});
        if (['body','swipes','empty'].includes(mode)) {
          f.h.chat.pop();
          f.emit('message-deleted',f.h.chat.length);
        }
        if (['missing','recovered'].includes(mode)) f.read(()=>null);
        if (mode==='changedUser') f.h.chat[f.h.chat.length-1]=structuredClone(f.h.userMessage);
        if (mode==='hostChanged') f.h.context.chatId='host-b';
        if (mode==='stream') f.emit('stream','部分正文');
        if (mode==='edited') f.returned(phase=>{
          if (phase==='receipt') f.h.userMessage.mes+='改字';
        });
        if (mode==='switched') f.returned(phase=>{
          if (phase==='receipt') f.h.context.chatMetadata.qianqianjie.chatId='other';
        });
        if (mode==='late') f.returned(async phase=>{if(phase==='receipt')await f.unrelated();});
        if (mode==='replaced') f.returned(phase=>{
          if (phase==='receipt') f.h.userMessage.extra[RECALL_RECEIPT_KEY]=structuredClone(saved);
        });
        let result=await f.run(type);
        const tt=platform!=='ST';
        const failed=['failed','liveFailed'].includes(mode);
        const selects=tt && ['reload','direct','empty','failed','liveFailed','concurrent','long','native'].includes(mode);
        const detail=()=>JSON.stringify([result.status,result.timings?.timeOutcome?.reason,result.skipReasons,result.error?.code]);
        assert.equal(calls,1+Number(selects),detail());
        if (mode==='same') {
          assert.equal(result.reusedReceipt,true);
          assert.equal(f.h.saves,0);
          assert.ok(f.prompt());
          return;
        }
        if (!selects || failed || mode==='concurrent') {
          assert.notEqual(result.status,'ready',detail());
          assert.equal(f.prompt(),'');
          assert.equal(f.h.saves,Number(live));
          assert.deepEqual(JSON.parse(JSON.stringify(f.h.userMessage.extra[RECALL_RECEIPT_KEY])),saved);
          if (!tt || (!failed && mode!=='recovered')) return;
          f.read(null);
          f.emit('generation-ended');
          f.emit('generation-started','regenerate');
          result=await f.run('regenerate');
        }
        assert.equal(result.status,'ready',detail());
        assert.equal(result.reusedReceipt,false);
        assert.equal(result.timings.reselectionReason,'batchInputsChanged');
        assert.equal(calls,failed?3:2);
        assert.equal(f.h.saves,1+Number(live));
        assert.equal(f.stops.length,Number(failed || mode==='recovered'));
        const updated=f.h.userMessage.extra[RECALL_RECEIPT_KEY];
        assert.notEqual(updated.receiptFingerprint,saved.receiptFingerprint);
        assert.equal(updated.injectionText,f.prompt());
        f.emit('generation-ended');
        f.emit('generation-started','regenerate');
        assert.equal((await f.run('regenerate')).reusedReceipt,true);
        assert.equal(calls,failed?3:2);
        assert.equal(f.h.saves,1+Number(live));
        if (mode==='reload' || mode==='long') {
          const reopened=await open(37);
          reopened.records.push(structuredClone(f.records.at(-1)));
          await reopened.revise();
          reopened.h.userMessage.extra=JSON.parse(JSON.stringify(f.h.userMessage.extra));
          reopened.emit('generation-started','regenerate');
          assert.equal((await reopened.run('regenerate')).reusedReceipt,true);
          assert.deepEqual([calls,reopened.h.saves,reopened.stops.length],[2,0,0]);
          assert.equal(reopened.prompt(),updated.injectionText);
        }
      });
    }
    for (const mode of ['same','changed','emptyEnd','stream','reply','swipe','missing','late','failed','emptySlot','freshMissing','duringModel','duringCommit','native','stoppedOnly','long']) {
      test('perf36 '+platform+' 正文未生成后重试 '+mode, async t=>{
        device(t);
        let calls=0;
        const f=await fixture({pair:mode==='native'?'split':'same',native:mode==='native',useDefaultSelector:mode!=='native',
          selector:input=>{calls++;return selectRecall(input);},generateUtilityTask:async()=>{
          if (++calls>1 && mode==='failed') throw Error('offline');
          if (calls===2 && mode==='duringModel') {
            f.records[2].id+='-changed';
            await f.revise();
          }
          return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
        }});
        const emit=(name,...args)=>f.h.handlers.get(name)(...args);
        if(mode==='long'){
          for(let i=2;i<1019;i++) f.records.push({...f.records[1],id:'history-'+i,changes:[]});
          await f.revise();
        }
        emit('generation-started','normal');
        const first=await f.run();
        assert.equal(first.status,'ready');
        assert.equal(calls,1);
        if(mode==='stream') emit('stream','部分正文');
        if(mode==='reply'||mode==='emptySlot') f.h.chat.push({is_user:false,mes:mode==='reply'?'完整正文':''});
        if(mode!=='same'){
          const next=structuredClone(f.records[1]);
          next.id='v3-time-batch-third';
          Object.assign(next.changes[0],{id:'third',observationKey:'third-origin',label:'钟楼交接',observation:'钟楼核对相册'});
          f.records.push(next);
          await f.revise();
        }
        if(mode!=='emptyEnd'&&mode!=='reply') emit('generation-stopped');
        if(mode!=='stoppedOnly')emit('generation-ended');
        if(mode==='reply'||mode==='emptySlot') f.h.chat.pop();
        if(mode==='missing') f.read(()=>null);
        if(mode==='freshMissing') f.returned(async phase=>{if(phase==='receipt'){await f.unrelated();f.read(()=>null);}});
        if(mode==='duringCommit') f.returned(async phase=>{if(phase==='commit')await f.unrelated();});
        if(mode==='late') f.returned(async phase=>{if(phase==='receipt')await f.unrelated();});
        const type=mode==='swipe'?'swipe':'regenerate';
        emit('generation-started',type);
        const second=await f.run(type);
        const retry=platform!=='ST' && ['changed','emptyEnd','failed','emptySlot','native','stoppedOnly','long'].includes(mode);
        const rejectAfterSelection=platform!=='ST' && ['duringModel','duringCommit'].includes(mode);
        assert.equal(calls,retry||rejectAfterSelection?2:1, JSON.stringify([second.status,second.timings?.timeOutcome?.reason]));
        if(mode==='same'||(retry&&mode!=='failed')){
          assert.equal(second.status,'ready');
          assert.equal(second.reusedReceipt,mode==='same');
          assert.ok(f.prompt());
          if(retry){
            assert.equal(projectionDiagnostic(second.timings).reselectionReason,'batchInputsChanged');
            assert.match(describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{}}},null,projectionDiagnostic(second.timings)).正文重试,/重新选材/);
            assert.equal(f.h.saves,2);
            emit('generation-ended');
            emit('generation-started','regenerate');
            const third=await f.run('regenerate');
            assert.equal(third.reusedReceipt,true, JSON.stringify([calls,third.status,third.skipReasons,third.timings?.timeOutcome?.reason,third.timings?.reselectionReason,third.error?.code]));
            assert.equal(calls,2);
          }
        }else{
          assert.notEqual(second.status,'ready');
          assert.equal(f.prompt(),'');
          assert.equal(f.h.saves,1);
        }
      });
    }
    for (const mode of ['quiet','normal','timeout','inflight','cancel','changed','combined','abort','switch','coalesce']) test('perf26 '+platform+' first send '+mode,async t=>{
      device(t);
      let auto, requests=0, selections=0, queries=0, writes=0, request;
      const started=Promise.withResolvers(), resume=Promise.withResolvers();
      const blocked=Promise.withResolvers();
      const f=await fixture({pair:'same',coordinate:blocked.resolve,useDefaultSelector:true,
        timeReply:async()=>{
          requests++;
          if (mode==='inflight') { started.resolve(); await resume.promise; }
          return {changes:[]};
        },
        semanticProvider:async()=>{
          queries++;
          if(mode==='combined'){ f.raw.rootRevision++; f.h.source.rootRevision++; }
          return {candidates:[],diagnostic:{status:['combined','timeout'].includes(mode)?'VECTOR_INDEX_LOAD_TIMEOUT':'ready'}};
        },
        generateUtilityTask:async task=>{
          request=JSON.stringify([task.systemPrompt,task.taskMessages,task.temperature]);
          selections++;
          if (mode==='inflight') resume.resolve();
          else if(mode==='changed'){
            f.records[1].id+='-edited';
            f.records[1].changes[0].observation='地点已更改';
            await f.revise();
          } else if(mode!=='quiet') auto=f.time.runBatch();
          if(auto) await Promise.race([blocked.promise,auto]);
          if(mode==='cancel') { await f.time.stop(); await auto; }
          if(mode==='abort') f.h.runtime.invalidate('stopped');
          if(mode==='switch') { f.time.invalidate(); f.h.context.chatMetadata.qianqianjie.chatId='other'; f.h.runtime.invalidate('chatChanged'); }
          if(mode==='coalesce') for(let n=0;n<10;n++) void f.time.runBatch({chatId:CHAT,annualOnly:n%2===1});
          return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
        }});
      f.raw.root.headCheckpointId=f.h.source.headCheckpointId;
      for(let i=2;i<360;i++) {
        const row=structuredClone(f.records[1]);
        row.id='history-'+i;
        if(i<4)Object.assign(row.changes[0],{id:'extra-'+i,observationKey:'extra-'+i,label:'钟楼记录'+i,observation:'归还藏品'+i});
        else row.changes=[];
        f.records.push(row);
      }
      await f.revise();
      f.write(()=>{ if(f.h.runtime.getActivityState().busy) writes++; });
      if(mode==='inflight'){auto=f.time.runBatch();await started.promise;}
      const first=await f.run();
      await auto;
      // Stopping the queued background producer before it writes leaves the
      // intercepted input intact. It is not a cancellation of the user send.
      if(mode==='switch'||mode==='abort'){
        assert.equal(f.h.runtime.getActivityState().busy,false);
        assert.equal(f.prompt(),''); assert.equal(f.h.saves,0);
        if(mode==='switch')assert.equal(requests,0);
        return;
      }
      const safe=['quiet','normal','timeout','inflight','cancel','combined','coalesce'].includes(mode);
      assert.deepEqual([first.status,!!f.prompt(),f.h.saves,queries,selections],[safe?'ready':'stale',safe,+safe,1,1],JSON.stringify({reason:first.reason,time:first.timings?.timeOutcome}));
      if (safe) {
        assert.equal(writes,0);
        assert.equal(first.timings.timeOutcome.retained,4);
        assert.equal(f.stops.length,0);
        const receipt=f.h.userMessage.extra[RECALL_RECEIPT_KEY];
        assert.equal(receipt.injectionText,f.prompt());
        const control=await fixture({pair:'same',useDefaultSelector:true,
          semanticProvider:async()=>({candidates:[],diagnostic:{status:['combined','timeout'].includes(mode)?'VECTOR_INDEX_LOAD_TIMEOUT':'ready'}}),
          generateUtilityTask:async task=>{
            assert.equal(JSON.stringify([task.systemPrompt,task.taskMessages,task.temperature]),request);
            return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
          }});
        control.records.splice(0,2,...structuredClone(f.records.slice(0,360)));
        await control.revise();
        assert.equal((await control.run()).status,'ready');
        const reference=control.h.userMessage.extra[RECALL_RECEIPT_KEY];
        for(const key of ['selectedFloors','selectedStates','selectedCseChanges','storylines','injectionText'])
          assert.deepEqual(receipt[key],reference[key],key);
        assert.equal(f.prompt(),control.prompt());
        if(mode!=='quiet' && mode!=='cancel'){
          assert.equal(requests,1);
          assert.equal((await f.store.read(CHAT)).batches.length,361);
          await f.time.runBatch();
          assert.equal(requests,1);
          if(mode==='normal'){
            const mes=f.h.chat[1].mes.replaceAll('2026-05-02','2026-05-04').replace('安静','起风');
            const previous=f.prompt();
            f.h.chat.push({is_user:false,is_system:false,mes,swipe_id:0,swipes:[mes,'另一个答复']});
            const swipe=await f.run('swipe');
            assert.equal(swipe.status,'ready',JSON.stringify(swipe.timings.timeOutcome));
            assert.equal(f.prompt(),previous);
            assert.equal(selections,1);
          }
        }
      }
      if(mode==='cancel') assert.equal(requests,0);
    });
    test('perf32 '+platform+' automatic hide after save keeps frozen time on repeated swipes', async t => {
      device(t);
      let queries=0, calls=0;
      const f=await fixture({
        pair:'same', initialHead:601, manualMemorySnapshot:()=>f.raw, useDefaultSelector:true,
        semanticProvider:async()=>{ queries++; return {candidates:[],diagnostic:{status:'ready'}}; },
        generateUtilityTask:async()=>{ calls++; return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}}; },
      });
      const {chat,userMessage}=f.h;
      // The oldest pair supplies both selected reminders. The new reply pushes
      // just that pair outside the three history slots plus current reply.
      for(let i=0;i<3;i++)chat.splice(-1,0,{is_user:true,mes:'取件 '+i},
        {is_user:false,is_system:false,mes:chat[1].mes.replace('安静','安静'+i)});
      const commands=[];
      const controller=createAutoHideController({
        settings:{get:()=>({autoHideEnabled:true,autoHideKeepAiCount:3})},
        memoryRuntime:{getState:()=>({chatId:CHAT,memorySnapshotStatus:'ready',floors:[
          {floorId:f.raw.floors[0].id,assistantSeq:1,messageIndex:1,memoryId:'first',status:'ready',cse:{status:'ready'}},
        ]})},
        hostAdapter:{snapshot:()=>({chat,chatId:'host',context:{
          chatMetadata:{qianqianjie:{chatId:CHAT}},
          executeSlashCommandsWithOptions:async command=>{
            commands.push(command);
            assert.equal(command,'/hide 0-1');
            chat[0].is_system=chat[1].is_system=true;
          },
        }})},
      });
      t.after(()=>controller.dispose());
      assert.equal((await controller.reconcile()).status,'unchanged');
      f.raw.rootRevision=f.h.source.rootRevision=601;
      f.raw.root.headCheckpointId=f.raw.checkpoint.id=f.h.source.headCheckpointId;
      assert.equal((await f.run()).status,'ready');
      const receipt=structuredClone(userMessage.extra[RECALL_RECEIPT_KEY]), original=f.prompt();
      assert.equal(receipt.timeDependencies.reminders.length,2);
      const mes='收到回信。';
      chat.push({is_user:false,is_system:false,mes,swipe_id:0,swipes:[mes,'另一页']});
      f.raw.rootRevision=f.h.source.rootRevision=604;
      f.raw.root.headCheckpointId=f.raw.checkpoint.id=f.h.source.headCheckpointId='head-saved';
      await f.revise();
      f.time.invalidate();
      assert.equal((await controller.reconcile()).status,'applied');
      assert.deepEqual(commands,['/hide 0-1']);
      assert.ok(ownsAutoHideMarker(chat[1].extra,CHAT));
      for(const expected of ['exact','cached']){
        if(expected==='cached'){
          const target=chat.at(-1);
          target.swipe_id=1;
          target.mes=target.swipes[1];
        }
        const reads=f.counts();
        const swipe=await f.run('swipe');
        assert.equal(swipe.reusedReceipt,true);
        const check=swipe.timings.timeProjections[0];
        assert.equal(check.swipeCheck,expected);
        assert.equal(check.audit.verified.replayed,false);
        if(expected==='cached')assert.deepEqual(f.counts(),reads);
        assert.deepEqual([calls,queries],[1,1]);
        assert.deepEqual(userMessage.extra[RECALL_RECEIPT_KEY],receipt);
        assert.equal(f.prompt(),original);
      }
      chat[1].mes+='内容有变。';
      const edited=await f.run('swipe');
      assert.equal(edited.status,'stale');
      assert.equal(f.stops.length,1);
      assert.equal(f.prompt(),'');
      assert.deepEqual(userMessage.extra[RECALL_RECEIPT_KEY],receipt);
      assert.deepEqual([calls,queries],[1,1]);
    });
    for(const mode of ['autoBoundAnswered','autoBoundAnsweredReload','autoBoundAnsweredVisible','autoBoundAnsweredBlank',
      'autoBoundAnsweredMissing','autoBoundAnsweredLate','autoBoundAnsweredEdit','autoBoundAnsweredSwipe',
      'autoBoundRetry','autoBoundRetryReload','autoBoundRetryEdit','autoBoundRetryLate','autoBoundRetryMissing',
      'history','again','cold','editedValid','editedSwipe','editedRegen','changedInput',
      'missing','invalidTail','order','unrelatedOrder','changed','afterRead','switch','emptyQuery','unrelatedEdit',
      'editedLate','editedFailedRead','editedSwitch','newPage','editedFresh','noHead','newlyLost',
      'autoBound574','autoBound574Reload','autoBound574Edit','autoBound574Delete','autoBound574Due','autoBound574Multi','autoBound574Order','autoBound','autoBoundReload','autoBoundPage','autoBoundSummary','autoBoundSameCount','autoBoundEdit','autoBoundHistory','autoSaved','autoReload','autoPage','autoChanged','autoManual','autoBroken','autoMissing','autoSwitch','runCold','runCurrent','runRegen','runLate','runMissing','runReadFailure','runSwitch','runNoQuery','runEditDuring','runMaterial','runGraph','runChanged']){
      const large=mode.startsWith('autoBound574'), automatic=mode.startsWith('auto'), bound=mode.startsWith('autoBound'), sameCount=large||mode==='autoBoundSameCount';
      if(automatic && platform==='ST' && !large)continue;
      const retry=mode.startsWith('autoBoundRetry'), answered=mode.startsWith('autoBoundAnswered');
      // Replay the same races with the longer #604 witness as well. Keep
      // #572, its original positions and the smaller batch count covered.
      const suite = answered?'perf40 ':retry?'perf39 ':large?'perf32 ':bound?'perf31 ':automatic?'perf30 ':mode.startsWith('run')?'perf29 ':'perf28 ';
      const positions = answered || retry ? [572,604] : [large ? 574 : bound ? 572 : 568];
      const cases = positions.map(index => [index, null]);
      if (mode === 'autoBoundRetry') {
        for (const shape of ['gone','empty','pending','noPages','nextPage','nullPage','reply','reload','edit','missing','hidden','excluded','system',
          'regenGone','regenEmpty','regenPending','regenStream','regenVisible','regenAfterSwipe','swipeAfterRegen']) {
          cases.push([614, shape]);
        }
      }
      for (const [userIndex,shape] of cases) test((shape?'perf43 ':userIndex===604?'perf42 ':suite)+platform+' #'+userIndex+' '+(shape??mode),async t=>{
        const priorBatches = shape ? 1024 : userIndex === 604 ? 1020 : 1001;
        device(t);
        let queries=0, calls=0;
        let blank=false, rejectHead=false;
        const options={pair:'same',initialHead:601,manualMemorySnapshot:()=>f.raw,useDefaultSelector:true,
          queryBuilder:args=>{const query=buildRecallQueryContext(args);return blank?{...query,latestUserText:'',text:''}:query;},
          semanticProvider:async()=>{queries++;return {candidates:[],diagnostic:{status:'ready'}};},
          timeReply:async task=>{
            if(!automatic)return {changes:[]};
            const {observations}=JSON.parse(task.taskMessages[0].content);
            // A later batch records three completed tasks and one new one.
            if (shape) return {changes:['归还钟楼钥匙','钟楼外接应','钟楼2','取回包裹'].map((label,n)=>({
              itemId:['clock-appointment','river','extra-2',null][n],subjectEntityId:null,subjectName:'裴晚生',
              type:'deadline',label,observation:n<3?'已完成'+label:'约好明天'+label,occurrenceTime:'',dueTime:'明天',
              periodDays:null,status:n<3?'completed':'active',stateRefs:[],progression:'',sourceKeys:[observations.at(-1).sourceKey],
            }))};
            if(sameCount)return {changes:['左肩','右肩','左手','右手'].map(label=>({itemId:null,subjectEntityId:null,subjectName:'裴晚生',type:'body',
              label,observation:label+'擦伤',occurrenceTime:'',dueTime:'',periodDays:null,status:'active',
              stateRefs:[],progression:'',sourceKeys:[observations[0].sourceKey]}))};
            return {changes:['归还图册','取回包裹'].map(label=>({itemId:null,subjectEntityId:null,subjectName:'裴晚生',type:'deadline',
              label,observation:'约好明天'+label,occurrenceTime:'',dueTime:'明天',periodDays:null,status:'active',stateRefs:[],
              progression:'',sourceKeys:[observations[0].sourceKey]}))};
          },
          generateUtilityTask:async()=>{
            calls++;
            if(calls===2 && ['editedLate','runLate'].includes(mode))f.raw.rootRevision++;
            if(calls===2 && mode==='runEditDuring')f.h.handlers.get('message-edited')(569);
            if(calls===2 && mode==='editedSwitch')f.h.runtime.invalidate('chatChanged');
            return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
          }};
        let f=await fixture(options);
        const populate=async()=>{
          const turns=[];
          for(let i=1;i<userIndex/2;i++)turns.push({is_user:true,mes:'取件 '+i},
            {is_user:false,is_system:false,mes:f.h.chat[1].mes.replace('安静','安静'+i)});
          if(mode==='autoBoundSummary')turns.at(-1).mes='钟楼已经安静，刚刚归还了钥匙。';
          f.h.chat.splice(-1,0,...turns);
          f.raw.rootRevision=f.h.source.rootRevision=large?889:881;
          f.raw.root.headCheckpointId=f.raw.checkpoint.id=f.h.source.headCheckpointId;
        };
        await populate();
        // #614 starts with six reminders and 925 unreachable batches.
        const item=f.records[1].changes[0];
        for(let i=2;i<priorBatches;i++){
          const row={...f.records[1],id:'prior-'+i,changes:[]};
          if(i<(shape?6:4))row.changes=[{...item,id:'extra-'+i,observationKey:'extra-'+i,label:'钟楼'+i,observation:'归还藏品'+i}];
          if(i>=(shape?99:76)){
            row.cutoffFloorId='gone-'+i;
            if(i<882)for(let k=0;k<(i<667?4:3);k++)row.changes.push({id:'old-'+i+'-'+k});
            if(i<951)row.bodyReads=[{floorId:row.cutoffFloorId}];
          }
          f.records.push(row);
        }
        if(sameCount)for(const i of [1001,1002])f.records.push({...f.records[1],id:'recent-'+i,bodyReads:[...f.records[1].bodyReads??[]],
          changes:[{...item,id:'clock-'+i,observationKey:'new-'+i,label:'还书'+i,observation:'归还图书'+i}]});
        // An older observation becomes reachable when the preceding reply is bound.
        // It belongs to subsequent sends, not to this already selected turn.
        if(large)f.records.push({...f.records[1],id:'prior-1003',cutoffFloorId:'57100000-0000-4000-8000-000000000001',
          changes:[{...item,id:'late-clock',observationKey:'late',label:'领取包裹',observation:'领取包裹'}]});
        await f.revise();
        if(retry||answered)f.h.handlers.get('generation-started')('normal');
        const sent=await f.run(), original=f.prompt();
        assert.equal(sent.status,'ready',sent.reason);
        const receipt=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
        assert.equal(receipt.userMessageIndex,userIndex);
        if(userIndex===604)assert.deepEqual([f.records.length,receipt.timeDependencies.reminders.length],[1020,4]);
        if(mode==='autoBoundSummary')assert.equal(receipt.timeDependencies.reminders.length,0);
        else assert.equal(sent.timings.timeOutcome.retained,shape||sameCount?6:4);
        assert.deepEqual([calls,queries],[1,1]);
        const partial = shape==='regenStream' || shape==='regenVisible';
        if(shape){
          assert.deepEqual([f.records.length,receipt.timeDependencies.reminders.length],[1024,6]);
          if(partial){
            f.h.chat.push({is_user:false,mes:'手停前的半句',swipes:['手停前的半句'],swipe_id:0});
            f.h.handlers.get('stream')('手停前的半句');
          }
          f.h.handlers.get('generation-stopped')();
          f.h.handlers.get('generation-ended')();
        }
        const mes=f.h.chat[1].mes.replaceAll('2026-05-02','2026-05-04').replace('安静','起风');
        const reply={is_user:false,is_system:false,mes,swipe_id:0,swipes:[mes,'另一页']};
        if(!retry)f.h.chat.push(reply);
        if(answered){
          f.h.handlers.get('stream')(mes);
          f.h.handlers.get('generation-ended')();
        }
        f.raw.rootRevision=f.h.source.rootRevision=large?892:883;
        f.raw.root.headCheckpointId=f.raw.checkpoint.id=f.h.source.headCheckpointId='head-saved';
        const savePrevious=async()=>{
          const id='57100000-0000-4000-8000-000000000001';
          const candidate=(await scanAssistantCandidates(f.h.chat,{chatId:CHAT})).at(retry&&!partial?-1:-2);
          assert.equal(candidate.hostLocator.messageIndex,userIndex-1);
          const floor=createFloorRecord({candidate,id,chatId:CHAT,narrativeGeneration:GEN});
          f.raw.floors.push(floor);
          const memory={...structuredClone((await singleFloorReachable({text:'已记下上轮回复。',withMemory:true})).floorMemories[0]),
            id:'memory-'+id, floorId:id,sourceFloorIds:[id],
            sourceUserInputSnapshot:{messages:[{content:f.h.chat[userIndex-2].mes,messageIndex:userIndex-2,swipeId:null,selectedSwipeIndex:null}]}};
          if(large||mode==='autoBoundSummary')Object.assign(memory,{extractorVersion:'qqj-v3-extractor-prompt-99',
            chronology:[{time:{kind:'absolute',sourceText:'2026-05-03',precision:'exact',normalized:'2026-05-03'}}]});
          f.raw.floorMemories.push(memory);
        };
        if(bound)await savePrevious();
        const extraction=await f.time.runBatch();
        assert.equal(extraction.last.status,automatic?'completed':'empty',JSON.stringify(extraction.last));
        if(automatic)assert.equal(f.records.at(-1).changes.length,shape||sameCount?4:2);
        f.time.invalidate();
        if(retry&&!shape)f.h.handlers.get('generation-ended')();
        if(shape==='reload'||mode==='cold'||mode.startsWith('run')||mode==='autoBoundRetryReload'||mode==='autoBoundAnsweredReload'||(!retry && !answered && automatic && mode!=='autoSaved' && mode!=='autoBound' && mode!=='autoBound574')){
          const old=f, snapshot=await old.store.read(CHAT);
          f=await fixture(options);await populate();
          f.h.userMessage.extra=structuredClone(old.h.userMessage.extra);
          if(!retry)f.h.chat.push(structuredClone(reply));
          if(bound)await savePrevious();
          f.raw.rootRevision=f.h.source.rootRevision=large?892:883;
          f.raw.root.headCheckpointId=f.raw.checkpoint.id=f.h.source.headCheckpointId='head-saved';
          f.records.splice(0,2,...structuredClone(old.records));
          if(mode==='autoBound574Delete')snapshot.head.batchIds[1]='replacement-record';
          if(mode==='autoBound574Multi'){
            snapshot.head.batchIds.push('more-time');
            snapshot.revision+=2;
            snapshot.head.lastRun.status='empty';
          }
          if(mode==='autoChanged')f.records[1].changes[0].observation='改期到下周';
          if(mode==='autoManual')snapshot.head.lastRun.manual=true;
          if(mode==='autoBroken')f.records.at(-1).bodyReads[0].canonicalFingerprint='changed';
          if(mode==='autoMissing')f.batch(()=>[]);
          if(mode==='autoSwitch')f.returned(phase=>{if(phase==='receipt')f.h.runtime.invalidate('chatChanged');});
          if(mode.startsWith('run')){
            // A real saved receipt, reloaded without any MESSAGE_EDITED event.
            // Unknown lastRun fields must not authorize discarding the tail.
            snapshot.head.lastRun.status=mode==='runCurrent'?'partial':'completed';
            if(mode==='runGraph')f.records[1].changes[0].qianshiRef={matterId:'fake',originEventId:'missing'};
            if(mode==='runChanged')f.records[1].changes[0].observation='改期到下周';
            if(mode==='runMaterial')f.records.at(-1).changes.push({...structuredClone(f.records[1].changes[0]),id:'new-item',observationKey:'new',observation:'改在街口取件'});
            if(mode==='runRegen')f.h.chat.pop();
            if(mode==='runMissing')f.batch(()=>[]);
            if(mode==='runSwitch')f.returned(phase=>{if(phase==='receipt')f.h.runtime.invalidate('chatChanged');});
            if(mode==='runReadFailure')f.returned(phase=>{if(phase==='receipt')rejectHead=true;});
            if(mode==='runNoQuery')blank=true;
          }
          f.read(()=>rejectHead?null:({revision:snapshot.revision,generationId:GEN,data:structuredClone(snapshot.head)}));
        }
        assert.equal(f.records.length,large?1005:sameCount?1004:priorBatches+1);
        if(shape){
          const emit=(name,...args)=>f.h.handlers.get(name)(...args);
          const blank={is_user:false,mes:'',swipes:[''],swipe_id:1};
          const tail={empty:{...blank,swipe_id:0},pending:blank,noPages:{...blank,swipes:[],swipe_id:0},reply,
            nextPage:{...blank,swipes:['原页']},nullPage:{...blank,swipes:['原页',null]},
            regenEmpty:{...blank,swipe_id:0},regenPending:blank,
            hidden:{...blank,is_hidden:true},excluded:{...blank,extra:{qianqianjie_memory_excluded:true}},
            system:{...blank,is_system:true}}[shape];
          if(tail) f.h.chat.push(tail);
          const repeat=type=>{
            emit('generation-started',type);
            if(shape==='regenStream' && !f.h.chat.at(-1).is_user){
              f.h.chat.pop();
              emit('message-deleted',f.h.chat.length);
            }
            return f.run(type);
          };
          const originalText=f.records[1].changes[0].observation;
          if(shape==='edit')f.records[1].changes[0].observation='人工调整到下周';
          if(shape==='missing')f.batch(()=>[]);
          if(['missing','edit','hidden','excluded','system'].includes(shape)){
            const denied=await repeat('swipe');
            assert.notEqual(denied.status,'ready');
            assert.deepEqual([f.prompt(),calls,queries],['',1,1]);
            emit('generation-ended');
            if(tail)f.h.chat.pop();
            f.batch(null);
            f.records[1].changes[0].observation=originalText;
          }
          const stops=f.stops.length;
          for(let i=0;i<3;i++){
            const regen=shape==='regenAfterSwipe'?i>0:shape==='swipeAfterRegen'?i===0:shape.startsWith('regen');
            const next=await repeat(regen?'regenerate':'swipe');
            assert.deepEqual([next.status,next.reusedReceipt,calls,queries,f.stops.length],
              ['ready',true,1,1,stops],JSON.stringify(next.timings?.timeOutcome?.reason));
            assert.equal(f.prompt(),original);
            assert.equal(next.timings.timeProjections[0].bodyRows,undefined);
            if(i===0)emit('generation-stopped');
            emit('generation-ended');
          }
          assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
          assert.equal(f.h.saves,Number(shape!=='reload'));
          if(!f.h.chat.at(-1).is_user)f.h.chat.pop();
          assert.equal((await f.probe()).value.reminders.length,4);
          return;
        }
        if(answered){
          const emit=(name,...args)=>f.h.handlers.get(name)(...args);
          const run=async type=>{
            emit('generation-started',type);
            if(type==='regenerate' && mode!=='autoBoundAnsweredVisible' && !f.h.chat.at(-1).is_user){
              f.h.chat.pop();
              emit('message-deleted',f.h.chat.length);
              if(mode==='autoBoundAnsweredBlank')f.h.chat.push({is_user:false,mes:'',swipes:['']});
            }
            return f.run(type);
          };
          const publish=async id=>{
            const current=await f.store.readFailureHead(CHAT);
            current.head.batchIds[1]=id;
            await f.store.putHead(CHAT,current.head,current.revision);
          };
          if(mode.endsWith('Missing'))f.batch(()=>[]);
          if(mode.endsWith('Late'))f.returned(phase=>{if(phase==='receipt')f.raw.rootRevision++;});
          if(mode.endsWith('Edit')){
            const changed=structuredClone(f.records[1]);
            changed.id+='-edited';
            changed.changes[0].observation='改期到下周';
            await f.store.putBatch(CHAT,changed);
            await publish(changed.id);
          }
          if(/Missing|Late|Edit/u.test(mode)){
            assert.notEqual((await run('regenerate')).status,'ready');
            assert.deepEqual([f.prompt(),calls,queries],['',1,1]);
            emit('generation-ended');
            f.batch(null);f.returned(null);
            if(mode.endsWith('Edit'))await publish(f.records[1].id);
            f.h.source.rootRevision=f.raw.rootRevision;
          }
          const stops=f.stops.length;
          for(let n=0;n<3;n++){
            const result=await run(!n && mode.endsWith('Swipe')?'swipe':'regenerate');
            assert.deepEqual([result.status,result.reusedReceipt,calls,queries,f.stops.length],['ready',true,1,1,stops]);
            assert.equal(f.prompt(),original);
            assert.equal(result.timings.timeProjections[0].bodyRows,undefined);
            // Try again both after an empty generation and after another full reply.
            if(n===1 && f.h.chat.at(-1).is_user){
              f.h.chat.push(structuredClone(reply));
              emit('stream',mes);
            }
            emit('generation-ended');
          }
          assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
          assert.equal(f.h.saves,Number(!mode.endsWith('Reload')));
          assert.equal((await f.probe()).value.reminders.length,6);
          return;
        }
        if(retry){
          // No assistant slot was ever created. Saving the preceding floor
          // finished while the host was waiting for the new reply.
          if(mode==='autoBoundRetryEdit')f.records[1].changes[0].observation='改期到下周';
          if(mode==='autoBoundRetryMissing')f.batch(()=>[]);
          if(mode==='autoBoundRetryLate')f.returned(phase=>{if(phase==='receipt')f.raw.rootRevision++;});
          const retryOnce=async()=>{
            f.h.handlers.get('generation-started')('regenerate');
            return f.run('regenerate');
          };
          const second=await retryOnce();
          if(mode==='autoBoundRetryLate'||mode==='autoBoundRetryMissing'){
            assert.notEqual(second.status,'ready');
            assert.deepEqual([f.prompt(),calls,queries],['',1,1]);
            f.h.handlers.get('generation-ended')();
            f.batch(null);
            f.returned(null);
            f.h.source.rootRevision=f.raw.rootRevision;
            const recovered=await retryOnce();
            assert.deepEqual([recovered.status,recovered.reusedReceipt,calls,queries],['ready',true,1,1]);
            assert.equal(f.prompt(),original);
            return;
          }
          if(mode==='autoBoundRetryEdit'){
            assert.equal(second.reusedReceipt,false);
            assert.equal(calls,2);
            return;
          }
          assert.deepEqual([second.status,second.reusedReceipt,calls,queries],['ready',true,1,1]);
          assert.equal(f.prompt(),original);
          const trace=second.timings.timeProjections[0];
          assert.equal(trace.swipeCheck,'automatic');
          assert.equal(trace.bodyRows,undefined);
          f.h.handlers.get('generation-ended')();
          assert.equal((await retryOnce()).reusedReceipt,true);
          assert.equal(f.prompt(),original);
          assert.deepEqual([calls,queries,f.h.saves],[1,1,Number(mode!=='autoBoundRetryReload')]);
          assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
          assert.equal((await f.probe()).value.reminders.length,6);
          return;
        }
        if(mode==='autoBound574Delete'){
          const first=f.records[1];
          f.records[1]={...first,id:'replacement-record',changes:[]};
        }
        if(mode==='autoBound574Order'){
          const first=f.records[1];
          f.records[1]=Object.fromEntries(Object.entries(first).reverse());
        }
        if(mode==='autoBound574Multi'){
          const tail=f.records.at(-1);
          f.records.push({...tail,id:'more-time',changes:[],resolvedItemIds:[]});
        }
        if(mode==='autoBound574Due')f.records[1].changes[0].dueTime=projectTime('2026-05-08');
        if(mode==='autoBound574Edit')f.records[1].changes[0].observation='改期到下周';
        if(mode==='autoBoundHistory')f.h.chat[570].mes+='，前文已修改';
        if(mode==='autoBoundEdit'){
          f.h.chat[571].mes=f.h.chat[571].mes.replaceAll('2026-05-02','2026-05-01');
          f.h.handlers.get('message-edited')(571);
        }
        if(mode==='changedInput')f.h.userMessage.mes+='，请重新查找线索';
        if(mode.startsWith('edited') || ['missing','switch','afterRead','emptyQuery','noHead'].includes(mode)){
          reply.mes=reply.swipes[0]=mes.replace('起风','落雨');
          if(mode==='editedSwipe')reply.mes=reply.swipes[0]=reply.mes.replaceAll('2026-05-04','2026-05-02');
          f.h.handlers.get('message-edited')(569);
          if(mode==='editedRegen')f.h.chat.pop();
        }
        if(mode==='unrelatedEdit')f.h.handlers.get('message-edited')(0);
        if((mode.startsWith('edited') && mode!=='editedValid') || ['changed','switch','emptyQuery','unrelatedEdit'].includes(mode))
          f.records[1].changes[0].observation='改期到下周';
        if(mode==='missing')f.batch(()=>[]);
        if(mode==='invalidTail')f.records.at(-1).dependencies=[{floorId:'lost'}];
        if(mode==='newlyLost')f.records[1].cutoffFloorId='gone-new';
        if(mode==='noHead')f.read(()=>null);
        if(mode==='editedFailedRead'){
          f.read(row=>rejectHead?null:row);
          f.returned(phase=>{if(phase==='receipt')rejectHead=true;});
        }
        // Reorder actual references. Unrelated, unreachable history must not control this turn.
        if(mode==='unrelatedOrder')f.read(row=>{const a=row.data.batchIds;[a[90],a[91]]=[a[91],a[90]];return row;});
        if(mode==='order')f.read(row=>{const a=row.data.batchIds;[a[0],a[1]]=[a[1],a[0]];return row;});
        if(mode==='afterRead')f.returned(phase=>{if(phase==='receipt')f.raw.rootRevision++;});
        if(mode==='switch')f.returned(phase=>{if(phase==='receipt')f.h.runtime.invalidate('chatChanged');});
        if(mode==='emptyQuery'){blank=true;f.records[1].changes[0].observation='改期到下周';}
        const start=performance.now();
        const result=await f.run(['editedRegen','runRegen'].includes(mode)?'regenerate':'swipe');
        const ms=Math.round(performance.now()-start);
        // 2.1.0 also checks saved swipe evidence on native ST. Regenerate still has its own host path.
        const expectReuse=['autoBound574Order','autoBound574Multi','unrelatedOrder','autoBound574','autoBound574Reload','history','again','cold','editedValid','newPage','runRegen','autoBound','autoBoundReload','autoBoundPage','autoBoundSummary','autoBoundSameCount','autoSaved','autoReload','autoPage'].includes(mode);
        const fresh = mode === 'changedInput';
        if(mode==='history')t.diagnostic(JSON.stringify({platform,ms,calls,queries,reads:f.counts(),status:result?.status,trace:result?.timings?.timeProjections?.[0]?.swipeCheck}));
        if(mode==='runRegen' && platform==='ST'){
          assert.equal(result.status,'ready');
          assert.equal(result.reusedReceipt,true);
          assert.equal(f.prompt(),original);
        } else if(expectReuse){
          if(mode==='autoBoundSummary'){
            assert.equal(result.status,'ready');
            assert.equal(result.reusedReceipt,true);
            assert.equal(f.prompt(),original);
            assert.deepEqual([calls,queries],[1,1]);
            assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
            return;
          }
          if(mode.startsWith('autoBound'))t.diagnostic(JSON.stringify({calls,queries,check:result.timings.timeProjections[0].swipeCheck,scope:result.timings.timeProjections[0].swipeScope,reason:result.timings.timeOutcome?.reason}));
          assert.equal(result.status,'ready',JSON.stringify(result.timings?.timeOutcome));
          assert.equal(result.reusedReceipt,true);
          assert.equal(f.prompt(),original);
          const diag=projectionDiagnostic(result.timings);
          if(large){
            const check=diag.timeProjections[0];
            if (platform !== 'ST') {
              assert.equal(check.bodyRows,undefined);
              assert.equal(check.audit.verified.replayed,false);
              assert.equal(check.qianshiMs,undefined);
              assert.equal(check.bodyMs,undefined);
            }
            assert.deepEqual([calls,queries],[1,1]);
            assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
            t.diagnostic(JSON.stringify({platform,mode,ms,reads:f.counts(),calls,queries}));
            assert.equal((await f.run('swipe')).reusedReceipt,true);
            assert.equal(f.prompt(),original);
            assert.deepEqual([calls,queries],[1,1]);
            return;
          }
          if(mode!=='runRegen'){
            assert.equal(diag.timeProjections[0].audit.verified.replayed,false);
            assert.equal(diag.timeProjections[0].bodyRows,undefined);
          }
          if(automatic){
            assert.equal(diag.timeProjections[0].swipeCheck,'automatic');
            assert.equal(diag.timeProjections[0].swipeScope,'matched');
            assert.deepEqual([calls,queries],[1,1]);
            assert.equal((await f.run('swipe')).reusedReceipt,true);
            assert.equal(f.prompt(),original);
            if(mode==='autoReload'||mode==='autoBoundReload'||sameCount){
              const live=await f.probe();
              assert.equal(live.value.reminders.length,6);
              assert.equal(live.sample.cacheHit,false);
            }
            if(mode==='autoPage'||mode==='autoBoundPage'){
              const other=f.h.chat.at(-1);
              other.swipe_id=1;other.mes=other.swipes[1];
              assert.equal((await f.run('swipe')).reusedReceipt,true);
              assert.equal(f.prompt(),original);
            }
          }
          assert.equal(diag.timeOutcome.retained,sameCount?6:4);
          assert.equal(diag.timeProjections[0].audit.verified.headRevision,604);
          if(mode==='again'){
            const reads=f.counts();
            const began=performance.now();
            const again=await f.run('swipe');
            assert.equal(again.status,'ready');
            assert.equal(again.timings.timeProjections[0].swipeCheck,'cached');
            t.diagnostic(JSON.stringify({platform,phase:'repeat',ms,repeatMs:Math.round(performance.now()-began),readsBefore:reads,readsAfter:f.counts()}));
            assert.deepEqual(f.counts(),reads);
            assert.equal(f.prompt(),original);
          }
          if(mode==='newPage'){
            reply.swipe_id=1;reply.mes=reply.swipes[1];
            const next=await f.run('swipe');
            assert.equal(next.status,'ready');
            assert.equal(next.timings.timeProjections[0].swipeScope,'matched');
            assert.equal(f.prompt(),original);
          }
        } else if(fresh){
          assert.equal(result.status,'ready');
          assert.equal(result.reusedReceipt,false);
          assert.ok(f.prompt());
          assert.equal(f.prompt(),f.h.userMessage.extra[RECALL_RECEIPT_KEY].injectionText);
          assert.notEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY].receiptFingerprint,receipt.receiptFingerprint);
        } else {
          assert.notEqual(result?.status,'ready');
          assert.equal(f.prompt(),'');
        }
        if(!fresh)assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
        assert.deepEqual([calls,queries],fresh?[2,2]:[1,1]);
      });
    }
    for (const fault of ['saved','again','cold','rootOnly','exact','lateRoot','lateWrite','priorBody',
      'switch','manual','order','badRead','missing','oldRoot','narrative','material','budget','hidden','binding','calendar']) test('perf27 '+platform+' saved reply '+fault, async t=>{
      device(t);
      let selections=0, queries=0;
      const options={pair:'same',initialHead:597,manualMemorySnapshot:()=>f.raw,useDefaultSelector:true,
        timeReply:async()=>({changes:[]}),
        semanticProvider:async()=>{queries++;return {candidates:[],diagnostic:{status:'ready'}};},
        generateUtilityTask:async()=>{selections++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};}};
      let f=await fixture(options);
      if(fault==='saved'){
        // 282 prior assistant replies, then the actual swipe at user index 564.
        const turns=[];
        for(let i=1;i<282;i++)turns.push({is_user:true,mes:'合成问题 '+i},
          {is_user:false,is_system:false,mes:f.h.chat[1].mes.replace('安静','安静'+i)});
        f.h.chat.splice(-1,0,...turns);
      }
      f.raw.rootRevision=f.h.source.rootRevision=875;
      f.raw.root.headCheckpointId=f.raw.checkpoint.id=f.h.source.headCheckpointId;
      for(let i=2;i<999;i++){
        const row=structuredClone(f.records[1]);
        row.id='old-'+i;
        if(i<4)Object.assign(row.changes[0],{id:'extra-'+i,observationKey:'extra-'+i,label:'钟楼记录'+i,observation:'归还藏品'+i});
        else row.changes=[];
        f.records.push(row);
      }
      await f.revise();
      const sent=await f.run();
      assert.equal(sent.status,'ready',JSON.stringify([sent.reason,sent.timings?.timeOutcome]));
      const before=f.prompt(), receipt=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      assert.equal(sent.timings.timeOutcome.retained,4);
      assert.equal(receipt.rootRevision,875);
      if(fault==='saved')assert.equal(receipt.userMessageIndex,564);
      const mes=f.h.chat[1].mes.replaceAll('2026-05-02','2026-05-04').replace('安静','起风');
      f.h.chat.push({is_user:false,is_system:false,mes,swipe_id:0,swipes:[mes,'另一个答复']});
      f.raw.rootRevision+=2;
      if(fault!=='rootOnly')f.raw.root.headCheckpointId=f.raw.checkpoint.id='head-saved';
      if(fault!=='exact')assert.equal((await f.time.runBatch()).last.status,'empty');
      f.time.invalidate();
      const n=fault==='exact'?999:1000;
      assert.equal(f.records.length,n);
      if(fault==='cold'){
        const original=f, stored=await f.store.read(CHAT);
        f=await fixture(options);
        f.raw.rootRevision=877;
        f.raw.root.headCheckpointId=f.raw.checkpoint.id='head-saved';
        f.h.chat.push(structuredClone(original.h.chat.at(-1)));
        f.h.userMessage.extra=structuredClone(original.h.userMessage.extra);
        f.records.splice(0,f.records.length,...structuredClone(original.records));
        f.read(()=>({revision:stored.revision,generationId:GEN,data:structuredClone(stored.head)}));
      }
      const tail=f.records.at(-1);
      if(fault==='manual')tail.manualEdit=true;
      if(fault==='material')tail.changes.push({...f.records[1].changes[0],observation:'已改期'});
      if(fault==='binding')f.records[1].changes[0].observation='已改期';
      if(fault==='priorBody')f.h.chat[1].mes=f.h.chat[1].mes.replace('安静','安静了');
      if(fault==='badRead')tail.bodyReads[0].canonicalFingerprint='wrong';
      if(fault==='order')f.read(row=>{const a=row.data.batchIds;[a[1],a[2]]=[a[2],a[1]];return row;});
      if(fault==='missing')f.batch(()=>[]);
      if(fault==='hidden')f.h.chat.at(-1).is_hidden=true;
      if(fault==='oldRoot')f.raw.rootRevision=874;
      if(fault==='narrative')f.raw.root.narrativeGeneration='new';
      if(fault==='calendar')f.setCalendar();
      if(fault==='lateRoot')f.returned(phase=>{if(phase==='receipt')f.raw.rootRevision++;});
      if(fault==='lateWrite')f.returned(async phase=>{if(phase==='receipt')await f.unrelated();});
      if(fault==='switch')f.returned(phase=>{if(phase==='receipt')f.h.runtime.invalidate('chatChanged');});
      const swipe=await f.run('swipe',fault==='budget'?8192:12000);
      if(fault==='switch'){
        assert.equal(swipe,null);
        assert.equal(f.prompt(),'');
        assert.deepEqual([selections,queries],[1,1]);
        return;
      }
      // Hidden replies have always used the ordinary, visible-only projection.
      // They must never enter the replacement-specific proof.
      if(fault==='hidden'){
        assert.equal(swipe.status,'ready');
        assert.equal(f.prompt(),before);
        assert.equal(swipe.timings.timeProjections?.[0]?.swipeScope,undefined);
        assert.deepEqual([selections,queries],[1,1]);
        return;
      }
      const allow=['saved','again','cold','rootOnly','exact'].includes(fault);
      const status=swipe.timings.timeOutcome;
      assert.equal(swipe.status,allow?'ready':'stale',JSON.stringify([swipe.reason,status,swipe.timings.timeProjections?.[0]?.swipeScope]));
      assert.equal(f.prompt(),allow?before:'');
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
      if(platform!=='ST' && !allow){
        const trace=projectionDiagnostic(swipe.timings).timeProjections?.[0];
        if(fault==='oldRoot')assert.equal(trace.swipeGate,'root');
        if(fault==='narrative')assert.equal(trace.swipeGate,'identity');
        if(fault==='budget')assert.equal(trace.swipeGate,'budget');
        if(fault==='order')assert.equal(trace.swipeScope,'different');
        if(fault==='manual')assert.equal(trace.swipeCheck,'material');
        if(fault==='badRead')assert.ok(['body','invalid'].includes(trace.swipeCheck));
      }
      if(allow){
        assert.equal(swipe.reusedReceipt,true);
        const diagnostic=projectionDiagnostic(swipe.timings);
        const trace=diagnostic.timeProjections[0];
        if(fault==='saved'){
          assert.equal(trace.bodyRows,undefined);
          assert.equal(trace.audit.verified.rootRevision,877);
        }
        assert.equal(trace.swipeGate,'advanced');
        assert.equal(trace.swipeCheck,fault==='exact'?'exact':'append');
        assert.equal(trace.swipeScope,'matched');
        assert.equal(trace.audit.verified.headRevision,fault==='exact'?598:600);
        assert.equal(trace.audit.verified.replayed,false);
        assert.equal(trace.qianshiMs,undefined);
        assert.equal(trace.bodyMs,undefined);
        assert.doesNotMatch(JSON.stringify(diagnostic),/old-998|钟楼|head-saved/);
        if(fault==='again'){
          const target=f.h.chat.at(-1);target.swipe_id=1;target.mes=target.swipes[1];
          assert.equal((await f.run('swipe')).status,'ready');
          assert.equal(f.prompt(),before);
        }
      }
      assert.deepEqual([selections,queries],[1,1]);
    });
    for (const fault of ['cold','edit','manual','partial','missing','body','mixed','order','late']) {
      test('perf26 '+platform+' deferred append swipe '+fault,async t=>{
        device(t);
        let calls=0,write;
        const f=await fixture({pair:'same',useDefaultSelector:true,timeReply:async()=>({changes:[]}),
          generateUtilityTask:async()=>{calls++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};}});
        f.raw.root.headCheckpointId=f.h.source.headCheckpointId;
        assert.equal((await f.run()).status,'ready');
        const initial=f.prompt();
        assert.equal((await f.time.runBatch()).last.status,'empty');
        f.time.invalidate();
        const tail=f.records.at(-1);
        if(fault==='edit') tail.changes.push({...f.records[1].changes[0],observation:'已改期'});
        if(fault==='manual')tail.manualEdit=true;
        if(fault==='partial')tail.status='partial';
        if(fault==='missing')f.batch(()=>[]);
        if(fault==='body')tail.bodyReads[0].canonicalFingerprint='wrong';
        if(fault==='mixed')f.records[0].changes[0].observation='材料内容变化';
        if(fault==='order')f.read(row=>{row.data.batchIds=[row.data.batchIds[1],row.data.batchIds[0],tail.id];return row;});
        if(fault==='late')f.returned(async phase=>{if(phase==='receipt')await (write=f.unrelated());});
        const mes=f.h.chat[1].mes.replaceAll('2026-05-02','2026-05-04');
        f.h.chat.push({is_user:false,is_system:false,mes,swipe_id:0,swipes:[mes,'另一个答复']});
        const swipe=await f.run('swipe');
        if(write)await write;
        const allow=fault==='cold';
        assert.equal(swipe.status,allow?'ready':'stale',JSON.stringify(swipe.timings.timeOutcome));
        if(allow)assert.equal(swipe.reusedReceipt,true);
        assert.equal(f.prompt(),allow?initial:'');
        assert.equal(calls,1);
      });
    }
    for (const n of [3,360]) test('perf23 '+platform+' 自动记录阅读范围并保留发送核验 '+n,async t=>{
      device(t);
      let calls=0,queries=0,background=0;
      const f=await fixture({pair:'same',useDefaultSelector:true,
        recallSample:id=>({root:f.raw.rootRevision,epoch:f.store.readVersion(id),index:'resident',load:1}),
        semanticProvider:async()=>{queries++;return {candidates:[],diagnostic:{status:'ready'}}},
        timeReply:async task=>{background++;assert.equal(task.transportRetries,0);return {changes:[]}},
        generateUtilityTask:async()=>{
          if (++calls===1) assert.equal((await f.time.runBatch()).last.status,'empty');
          return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
        }});
      const third=structuredClone(f.records[1]);
      third.id='v3-time-batch-third';
      Object.assign(third.changes[0],{id:'third',observationKey:'third-origin',label:'钟楼交接',observation:'钟楼核对相册'});
      f.records.push(third);
      for(let i=3;i<n;i++) f.records.push({...third,id:'history-'+i,changes:[]});
      await f.revise();
      const original=f.records.map(b=>b.id), result=await f.run();
      const audit=projectionDiagnostic(result.timings).modelAudit, d=audit.difference;
      assert.deepEqual([result.status,result.timings.timeOutcome.reason,result.timings.timeOutcome.blocked],['stale','batchInputsChanged',3]);
      assert.deepEqual([calls,queries,background,f.h.saves,f.stops.length,!!f.prompt()],[1,1,1,0,1,false]);
      assert.equal(audit.query,'ready');
      assert.equal(audit.points.request.root,audit.points.commit.root);
      assert.equal(audit.points.request.load,audit.points.commit.load);
      assert.equal(audit.timeProjectionReuse,'miss');
      assert.equal(d.writer,'background');
      assert.equal(d.coverageChanged,n===3?true:undefined);
      assert.equal(d.dependenciesChanged,n===3?true:undefined);
      assert.deepEqual([d.kind,d.layout,d.appended,d.empty,d.body,d.after-d.before,d.records,d.fingerprint],
        [n>24?'unknown':'append','append',1,1,1,2,false,true]);
      assert.doesNotMatch(JSON.stringify(audit),/third-origin|钟楼|history-|v3-time|floorId/);
      assert.match(describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{}}},null,{modelAudit:audit}).模型选材核对,/目录追加 1 批.*1 批无事项变更.*正文阅读记录 1 批/);
      const saved=await f.store.read(CHAT);
      assert.deepEqual(saved.head.batchIds.slice(0,-1),original);
      assert.equal(saved.batches.at(-1).bodyReads.length,1);
      assert.deepEqual(saved.batches.at(-1).changes,[]);
      await f.time.runBatch();
      assert.equal(background,1,'已记下阅读范围，同一正文不再处理');
      assert.equal((await f.store.read(CHAT)).revision,saved.revision);
      // A separate normal send can start a fresh selection after publication.
      assert.equal((await f.run()).status,'ready');
      assert.deepEqual([calls,queries,background,f.h.saves,f.stops.length,!!f.prompt()],[2,2,1,1,1,true]);
    });
    for (const kind of ['same','directory','head','selected','unselected','binding','order','timeout','unreadable','late','host','oversize','observer','three','threeDirectory','threeStable','indexSwap']) {
      test('perf22 '+platform+' model timing '+kind, async t=>{
        device(t);
        let calls=0, queries=0, load=kind==='timeout'?0:3, hostWrite;
        const triple=kind.startsWith('three');
        const f=await fixture({pair:'same',overdueProof:!triple && kind!=='order',useDefaultSelector:true,
          recallSample:chatId=>{
            if (kind==='observer') throw Error('QA_PRIVATE');
            return {root:f.raw.rootRevision,head:'private-head',generation:GEN,epoch:f.store.readVersion(chatId),
              ...(load ? {index:'resident',load} : {index:'absent'})};
          },
          semanticProvider:async()=>{
            queries++;
            return {candidates:[],diagnostic:{status:kind==='timeout'?'VECTOR_INDEX_LOAD_TIMEOUT':'ready'}};
          },
          generateUtilityTask:async task=>{
            calls++;
            assert.equal(task.temperature,0);
            if (kind==='indexSwap') load++;
            else if (!['same','late','host','observer','threeStable'].includes(kind)) {
              const [a,b]=f.records, item=b.changes[0];
              if (kind!=='head') b.id+='-next';
              if (kind==='selected'||kind==='timeout'||kind==='oversize'||kind==='three') item.observation='改到下午接应';
              if (kind==='unselected') {a.id+='-next';a.changes[0].label='另一个过期约定';}
              if (kind==='binding') item.sourceRefs[0].sourceKey='changed-source';
              if (kind==='order') f.records.reverse();
              if (kind==='timeout') load=4;
              if (kind==='unreadable') f.batch(()=>[]);
              await f.revise();
            }
            return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]},taskMetadata:{model:'QA_PRIVATE'}};
          }});
        if (triple) {
          const third=structuredClone(f.records[1]);
          third.id='v3-time-batch-third';
          Object.assign(third.changes[0],{id:'third-reminder',observationKey:'third-origin',label:'钟楼交接',observation:'钟楼核对相册'});
          f.records.push(third);
          await f.revise();
        }
        if (kind==='oversize') {
          for(let i=0;i<23;i++) f.records.push({...f.records[1],id:'filler-'+i,changes:[]});
          await f.revise();
        }
        if (kind==='late') f.returned(async phase=>{if (phase==='commit') await f.unrelated();});
        if (kind==='host') {
          const setter=f.h.context.setExtensionPrompt;
          f.h.context.setExtensionPrompt=(...args)=>{setter(...args); if(args[1]) hostWrite??=f.unrelated();};
        }
        const result=await f.run();
        if (hostWrite) await hostWrite;
        const audit=projectionDiagnostic(result.timings).modelAudit;
        const detail=JSON.stringify({reason:result.reason,status:result.status,audit});
        assert.equal(calls,1,detail);
        assert.equal(queries,1,detail);
        assert.ok(audit,detail);
        assert.doesNotMatch(JSON.stringify(audit),/QA_PRIVATE|裴晚生|钟楼|private-head|clock-appointment|v3-time|changed-source|river|[0-9a-f]{13}/u);
        assert.equal(audit.query,kind==='timeout'?'indexTimeout':'ready',detail);
        const expected={head:'head',late:'same',host:'same',binding:'selected',timeout:'selected',oversize:'unknown',observer:'same',
          three:'selected',threeDirectory:'directory',threeStable:'same',indexSwap:'same'};
        assert.equal(audit.difference.kind,expected[kind]??kind,detail);
        assert.ok(audit.selection.modelInput && audit.selection.modelOutput && audit.selection.modelPool,detail);
        const allow=['same','head','observer','threeStable','indexSwap'].includes(kind);
        if (triple) {
          assert.equal(result.timings.timeOutcome.selected,3,detail);
          assert.equal(result.timings.timeOutcome.blocked,allow?0:3);
          assert.equal(f.counts()[0],allow?1:2);
          assert.equal(audit.points.request.load,audit.points.commit.load);
        }
        assert.equal(result.status,allow?'ready':'stale',detail);
        assert.equal(f.h.saves,allow?1:0,detail);
        assert.equal(f.stops.length,allow?0:1,detail);
        assert.equal(Boolean(f.prompt()),allow,detail);
        if (allow) {
          const saved=f.h.userMessage.extra[RECALL_RECEIPT_KEY];
          // Existing signed selector metadata includes the model. Only the
          // timing export and our new diagnostic must exclude that field.
          assert.doesNotMatch(JSON.stringify(saved),/modelAudit|private-head/);
          assert.doesNotMatch(JSON.stringify(projectionDiagnostic(result.timings)),/QA_PRIVATE|private-head/);
        }
        const points=audit.points;
        assert.ok(points.lookup && points.request && points.response && points.commit);
        assert.equal(Boolean(points.inject),allow || kind==='late' || kind==='host');
        assert.equal(Boolean(points.sealed),allow || kind==='host');
        if(kind==='binding')assert.equal(audit.difference.bindings,true);
        if(kind==='selected')assert.equal(audit.difference.rankInput,true);
        const label=describeTiming({vectorState:{},firstSend:{vectorAtIntercept:{}}},null,{modelAudit:audit}).模型选材核对;
        if(kind==='timeout')assert.match(label,/索引加载超时.*等待模型时有写入或失效.*索引状态或加载编号变化/);
        if(kind==='indexSwap')assert.match(label,/索引状态或加载编号变化/);
        if(kind==='directory'||kind==='threeDirectory') {
          assert.match(label,/仅批次编号变化/);
          assert.equal(audit.difference.fingerprint,true);
          assert.equal(result.timings.timeOutcome.reason,'batchInputsChanged');
        }
        if(kind==='head'){
          assert.match(label,/目录版本递增，投影指纹未变/);
          assert.equal(audit.difference.directory,false);
          assert.equal(audit.difference.fingerprint,false);
        }
        if(kind==='late'||kind==='host') {
          assert.match(label,/提交核验后有写入或失效/);
          assert.doesNotMatch(label,/返回后至提交核验有写入或失效/);
        }
      });
    }
    test('perf21 '+platform+' prepared memory and default selector',async t=>{
      device(t);
      let calls=0;
      const f=await fixture({pair:'split',overdueProof:true,native:true,useDefaultSelector:true,
        generateUtilityTask:async()=>{calls++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};}});
      const first=f.records[0];
      first.changes[0].label='ＡＢＣ！';
      const original=await f.run();
      assert.equal(original.status,'ready',original.reason);
      assert.equal(calls,0);
      const old=f.h.userMessage.extra[RECALL_RECEIPT_KEY];
      assert.equal(old.timeDependencies.selectionCertificate.unselectedCount,1);
      const reads=f.counts();
      const hot=await f.run('regenerate');
      assert.equal(hot.reusedReceipt,true);
      assert.deepEqual(f.counts(),[reads[0]+1,reads[1]]);
      const afterHot=f.counts();
      first.changes[0].label='abc!';
      first.id+='-new';await f.revise();
      const result=await f.run('swipe');
      const out=projectionDiagnostic(result.timings).timeOutcome;
      assert.equal(result.status,'ready',JSON.stringify(out));
      assert.equal(result.reusedReceipt,true);
      assert.equal(out.selectionProof,'bounded-replay');
      assert.equal(f.prompt(),original.injectionText);
      assert.deepEqual(f.counts(),afterHot.map(n=>n+1));
      assert.equal(calls,0);
    });
    for (const change of ['normalized','punctuation','unrelated','scored','remove','rebind','budget','cold','late','manual','pause','calendar','new','model','host','score','context']){
      test('perf21 '+platform+' pair '+change,async t=>{
        device(t);
        let calls=0,models=0;
        const f=await fixture({pair:'split',overdueProof:true,
          selector:input=>{
            calls++;
            if(change!=='score')return selectRecall(input);
            // Only perturb the ranking observed during the original selection.
            // The receipt and the final text on both sides are identical.
            return selectRecall({...input,selectionEvidence:{capture:frame=>input.selectionEvidence.capture({
              ...frame,timeRanked:frame.timeRanked.map(row=>({...row,score:row.score+0.01}))})}});
          },
          useDefaultSelector:change==='model',generateUtilityTask:async()=>{
            models++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
          }});
        const [a,b]=f.records, first=a.changes[0];
        first.label=change==='scored'?'归还钟楼钥匙':'ＡＢＣ！';
        const original=await f.run();
        assert.equal(original.status,'ready');
        const old=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
        assert.equal(old.timeDependencies.selectionCertificate.inputCount,2);
        assert.equal(old.timeDependencies.selectionCertificate.unselectedCount,1);
        assert.equal(old.timeDependencies.selectionCertificate.replayCount,0);
        assert.doesNotMatch(JSON.stringify(old),/pairSeed|selectionGate|pairRuns|pairBody/);
        const counts=f.counts();
        first.label=change==='punctuation'?'ＡＢＣ？':change==='unrelated'?'XYZ！':'abc!';
        a.id+='-revision';
        if(change==='remove')f.records.shift();
        if(change==='rebind')first.sourceRefs[0].sourceKey='x';
        if(change==='manual'){a.manualEdit=true;first.manualFields=['label'];}
        if(change==='pause') first.status='paused';
        if(change==='calendar') f.setCalendar();
        if(change==='new') f.records.push({...b,id:'new',changes:[{...b.changes[0],id:'third'}]});
        if(change==='cold') f.h.runtime.invalidate('cold-proof');
        await f.revise();
        let pending;
        if(change==='context') f.h.source.coverage={...f.h.source.coverage,scope:'changed'};
        if(change==='host'){
          const setter=f.h.context.setExtensionPrompt;
          f.h.context.setExtensionPrompt=(...args)=>{
            setter(...args);
            if(args[1])pending??=f.unrelated();
          };
        }
        if(change==='late') f.returned(async()=>{await f.unrelated();});
        const result=await f.run('swipe',change==='budget'?8192:12000);
        if(pending)await pending;
        const allowed=['normalized','punctuation'].includes(change);
        const out=projectionDiagnostic(result.timings).timeOutcome;
        assert.equal(result.status,allowed?'ready':'stale',change+' '+JSON.stringify(out));
        assert.equal(out.timeProjectionReuse,'miss');
        assert.equal(out.selectionReuse,allowed?'allowed':'blocked');
        assert.equal(out.receiptSourceReuse,allowed?'allowed':'blocked');
        assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],old);
        assert.equal(f.prompt(),allowed?original.injectionText:'');
        assert.equal(f.stops.length,allowed?0:1);
        assert.equal(calls+models,1);
        assert.equal(models,change==='model'?1:0);
        assert.equal(out.pairRuns??0,Number(allowed||['host','score'].includes(change)));
        if(allowed){
          assert.equal(out.selectionGate,'identical');
          assert.equal(out.selectionProof,'bounded-replay');
          assert.deepEqual(f.counts(),counts.map(n=>n+1));
          assert.equal(out.batchStats.notReselected,0);
          assert.doesNotMatch(JSON.stringify(out),/ＡＢＣ|abc!|clock-appointment|裴晚生|钟楼|obs-A|obs-C|v3-time-batch|river/);
        }else{
          assert.equal(out.selectionProof,undefined);
          if(['unrelated','scored','budget'].includes(change))assert.equal(out.selectionGate,'different',JSON.stringify(out));
        }
      });
    }
    for (const kind of ['title','delete','shared','rebind','order','chain','late','cut','neutral']) {
      test('perf20 '+platform+' two batches '+kind, async t=>{
        device(t);
        let calls=0;
        const f=await fixture({pair:['title','delete','neutral'].includes(kind)?'split':kind==='chain'?'chain':'same',
          overdueProof:['title','delete','shared','neutral'].includes(kind),selector:input=>{calls++;return selectRecall(input);}});
        if(kind==='neutral') f.records[0].changes[0].label='雨伞';
        const initial=await f.run();
        assert.equal(initial.status,'ready');
        const saved=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
        const deps=saved.timeDependencies;
        assert.equal(deps.reminders.length,['order','rebind','late','cut'].includes(kind)?2:1);
        assert.match(initial.injectionText,/钟楼外接应/);
        const before=f.h.prompts.length;
        const first=f.records[0],item=first.changes[0];
        if(kind==='late') f.returned(async()=>{await f.unrelated();});
        else {
          first.id='v3-time-batch-B';
          if(kind==='delete') f.records.shift();
          else if(kind==='rebind') item.sourceRefs[0].sourceKey='rebound';
          else if(kind==='order') item.dueTime=projectTime('2026-05-07');
          else if(kind==='cut') item.label='钟楼'.repeat(3500);
          else if(kind==='neutral') item.label='车票';
          else if(kind==='chain') item.observationKey='obs-changed';
          else item.label='另一个提醒标题';
          await f.revise();
        }
        const result=await f.run('swipe');
        assert.equal(result.status,'stale','unsafe reused='+result.reusedReceipt);
        const out=projectionDiagnostic(result.timings).timeOutcome;
        const stats=out.batchStats;
        assert.deepEqual([out.receiptSourceReuse,out.selectionReuse,out.timeProjectionReuse],['blocked','blocked','miss']);
        assert.equal(stats.multi,1);
        assert.equal(stats.before,2);
        assert.equal(stats.after,kind==='delete'?1:2);
        assert.equal(stats.accepted,0);
        assert.equal(stats.selectionBlocked,1);
        assert.equal(stats.sourceBlocked,1);
        assert.equal(stats.projectionMiss,1);
        assert.equal(stats.notReselected,1);
        assert.equal(stats.sharedFloor,['title','delete','neutral'].includes(kind)?0:1);
        assert.equal(stats.scored,kind==='chain'?1:2);
        assert.equal(stats.ranked,deps.reminders.length);
        assert.equal(stats.cut,0);
        assert.equal(stats.bindings,2);
        assert.equal(stats[{title:'titleOnly',delete:'deleted',shared:'titleOnly',rebind:'rebound',neutral:'titleOnly',cut:'titleOnly',
          order:'timeChanged',chain:'sharedItem',late:'lateWrite'}[kind]],1);
        if(['rebind','order','chain'].includes(kind))assert.equal(out.reason,'batchInputsChanged');
        if(kind==='chain')assert.equal(stats.incomplete,1);
        if(['title','delete','shared','order','rebind'].includes(kind))assert.equal(stats.stableRows,1);
        assert.doesNotMatch(JSON.stringify(out),/clock-appointment|obs-A|裴晚生|钟楼|river|v3-time-batch|obs-C|另一个提醒标题/);
        assert.doesNotMatch(JSON.stringify(saved),/batchStats|batchSelection|stableRows|projectionToken/);
        assert.equal(f.prompt(),'');
        assert.equal(f.h.prompts.slice(before).filter(p=>p[1]).length,0);
        assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
        assert.equal(f.stops.length,1);
        assert.equal(calls,1);
      });
    }
    for (const kind of ['rebind','incomplete','afterCheck']) test('perf20 '+platform+' two batches first send '+kind,async t=>{
      device(t);
      let count=0;
      const f=await fixture({pair:'same'});
      f.returned(async()=>{
        if(++count===1 && kind!=='afterCheck'){
          const first=f.records[0];
          first.id+='-new';
          first.changes[0].sourceRefs[0].sourceKey='changed';
          await f.revise();
          if(kind==='incomplete')f.batch(()=>[]);
        } else if(count===2 && kind==='afterCheck')await f.unrelated();
      });
      const result=await f.run();
      assert.equal(count,2);
      assert.equal(result.status,'stale',kind);
      if(kind==='incomplete')assert.equal(result.timings.timeOutcome.reason,'incompleteRead');
      assert.equal(f.prompt(),'');
      assert.equal(f.h.saves,0);
      assert.equal(f.stops.length,1);
      assert.ok(f.h.prompts.every(p=>!p[1]));
    });
    for (const kind of ['same','directory','manual','add','changedBody','pause','resume','metadata','budget','inWrite','host','cold','oversize']) {
      test('perf20 '+platform+' multi control '+kind,async t=>{
        device(t);
        const f=await fixture({pair:'same',overdueProof:false});
        const [first,second]=f.records;
        const item=first.changes[0];
        if(kind==='resume')item.status='paused';
        if(kind==='budget')item.label='钟楼'.repeat(500);
        if(kind==='oversize')for(let i=0;i<23;i++)f.records.push({...second,id:'filler-'+i,changes:[]});
        if(kind==='oversize')await f.revise();
        const initial=await f.run();
        assert.equal(initial.status,'ready');
        const saved=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
        const prior=f.counts();
        const prompts=f.h.prompts.length;
        let write;
        if(kind==='host'){
          const setter=f.h.context.setExtensionPrompt;
          f.h.context.setExtensionPrompt=(...args)=>{
            setter(...args);
            if(args[1])write??=f.unrelated();
          };
        } else if(kind==='inWrite'){
          f.batch(async()=>{await f.unrelated();});
          first.id+='-new';
          await f.revise();
        } else if(!['same','budget'].includes(kind)){
          first.id+='-new';
          if(kind==='cold') {f.h.runtime.invalidate('cold-proof');item.observationKey='new';}
          if(kind==='manual') {
            first.manualEdit=true;item.manualFields=['label'];item.label='人工修改的标题';item.observationKey='manual-key';
          }
          if(kind==='add')f.records.push({...second,id:'third',changes:[{...second.changes[0],id:'third',label:'新提醒'}]});
          if(kind==='changedBody')item.observation='已改正文';
          if(kind==='pause')item.status='paused';
          if(kind==='resume')item.status='active';
          if(kind==='metadata')item.sourceIdentity='changed';
          await f.revise();
        }
        const result=await f.run('regenerate',kind==='budget'?1200:12000);
        if(write)await write;
        const pass=['same','directory','manual','metadata','oversize'].includes(kind);
        const out=projectionDiagnostic(result.timings).timeOutcome;
        const stats=out?.batchStats;
        assert.equal(result.status,pass?'ready':'stale',kind+' '+JSON.stringify(out));
        if(pass){
          assert.equal(result.reusedReceipt,true);
          if(kind==='manual')assert.match(f.prompt(),/人工修改的标题/);
          else assert.equal(f.prompt(),initial.injectionText);
          assert.equal(out.selectionReuse,'allowed');
          assert.equal(stats.accepted,1);
          assert.equal(stats.multi,1);
          if(kind==='same')assert.deepEqual(f.counts(),prior);
        } else {
          assert.equal(f.prompt(),'');
          assert.equal(f.stops.length,1);
          assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
          if(kind!=='host')assert.ok(f.h.prompts.slice(prompts).every(p=>!p[1]));
          else assert.deepEqual(f.h.prompts.slice(prompts).map(p=>p[1]).filter(Boolean),[initial.injectionText]);
          assert.equal(out.selectionReuse,'blocked');
        }
        assert.equal(out.timeProjectionReuse,kind==='same'?'hit':'miss');
        const field={manual:'manual',add:'added',changedBody:'content',pause:'paused',resume:'resumed',
          metadata:'metadata',budget:'budgetChanged',host:'lateWrite',oversize:'unknown',cold:'unknown',inWrite:'unknown'}[kind];
        if(field)assert.equal(stats[field],1,kind+' '+JSON.stringify(out));
      });
    }
    for (const mode of ['normal','swipe']) test('perf16 ' + platform + ' late write before ' + mode + ' injection', async t => {
      device(t);
      const f = await fixture();
      if (mode === 'swipe') assert.match((await f.run()).injectionText, /归还钟楼钥匙/);
      const saves = f.h.saves, prompts = f.h.prompts.length;
      let writes = 0;
      f.returned(async (phase, projection) => {
        if (phase !== (mode === 'swipe' ? 'receipt' : 'commit')) return;
        assert.equal(projection.reminders.length, 1);
        await f.remove();
        writes++;
      });
      const result = await f.run(mode);
      assert.equal(writes, 1);
      assert.equal(result.status, 'stale');
      assert.equal(f.prompt(), '');
      assert.equal(f.h.prompts.slice(prompts).some(row => row[1]?.includes('归还钟楼钥匙')), false);
      assert.equal(f.h.saves, saves);
      assert.equal(f.stops.length, 1);
      const outcome = projectionDiagnostic(result.timings).timeOutcome;
      assert.equal(outcome.accepted, false);
      assert.equal(outcome.blocked, 1);
      assert.equal(outcome.removed, 0);
      assert.equal(outcome.reason, 'versionChanged');
    });
    test('perf16 ' + platform + ' confirmed head followed by old or missing head', async t => {
      device(t);
      const f = await fixture();
      assert.equal((await f.probe()).value.reminders.length, 1);
      for (const [reason, read] of [['olderHead', row => ({ ...row, revision: 1 })], ['emptyRead', () => ({ data: null, revision: 0 })],
        ['conflictingHead', row => ({ ...row, data: { ...row.data, batchIds: [] } })]]) {
        f.read(read);
        const bad = await f.probe({ ...f.h.source, rootRevision: 20 });
        assert.equal(bad.value?.reminders?.length ?? 0, 0);
        assert.equal(bad.value, null);
        assert.equal(bad.sample.exit, reason);
      }
      f.read(null);
      assert.equal((await f.probe({ ...f.h.source, rootRevision: 20 })).value.reminders.length, 1);
    });
    test('perf16 ' + platform + ' same receipt, single edit, swipe, revision, clear, new root', async t => {
      device(t);
      const f = await fixture();
      const initial = await f.probe();
      assert.equal(initial.sample.cacheMiss, 'cold');
      const hit = await f.probe();
      assert.equal(hit.value, initial.value);
      assert.equal(hit.sample.audit.verified.replayed, false);
      f.h.chat[1].mes += ' 更正';
      const edited = await f.probe();
      assert.equal(edited.sample.cacheMiss, 'body');
      assert.equal(edited.sample.audit.lookup.sameContext, true);
      const msg = f.h.chat[1];
      msg.swipes = [msg.mes, msg.mes];
      msg.swipe_id = 0;
      await f.probe();
      msg.swipe_id = 1;
      const swipe = await f.probe();
      assert.equal(swipe.sample.audit.lookup.sameHost, false);
      assert.equal(swipe.sample.audit.lookup.sameVersion, true);
      await f.unrelated();
      const next = await f.probe();
      assert.equal(next.sample.cacheMiss, 'version');
      assert.equal(next.sample.audit.lookup.sameBody, true);
      assert.equal(next.sample.audit.lookup.sameContext, true);
      assert.equal(next.sample.audit.lookup.sameVersion, false);
      assert.equal(next.value.fingerprint, swipe.value.fingerprint);
      f.time.invalidate();
      const clear = await f.probe();
      assert.equal(clear.sample.audit.lookup.clearedBy, 'reset');
      assert.equal(clear.sample.cacheMiss, 'cold');
      f.raw.root = { ...f.raw.root, headCheckpointId: 'new' };
      f.raw.rootRevision++;
      const root = await f.probe({ ...f.h.source, rootRevision: 2, headCheckpointId: 'new' });
      assert.equal(root.sample.audit.lookup.sameRoot, false);
      assert.equal(root.sample.cacheMiss, 'context');
      assert.equal(root.sample.audit.verified.matched, true);
    });
    for (const event of ['unrelated', 'remove']) test('perf16 ' + platform + ' writing during recompute ' + event, async t => {
      device(t);
      const f = await fixture();
      let n = 0;
      f.annual(async () => { if (++n === 2) await f[event](); });
      const first = await f.probe();
      assert.equal(first.value, null);
      assert.equal(first.sample.exit, 'versionChanged');
      const { lookup, computed, precommit, verified } = first.sample.audit;
      assert.equal(lookup.readEpoch, computed.readEpoch);
      assert.equal(precommit.readEpoch, lookup.readEpoch + 2);
      assert.equal(verified.matched, false);
      assert.equal(verified.entry, false);
      const retry = await f.probe();
      assert.equal(retry.value.reminders.length, event === 'remove' ? 0 : 1);
      assert.equal(retry.sample.cacheHit, false);
    });
    test('perf16 ' + platform + ' blocked publication and recovery', async t => {
      device(t);
      const f = await fixture();
      const held = Promise.withResolvers(), entered = Promise.withResolvers();
      f.write(async () => { entered.resolve(); await held.promise; });
      const write = f.unrelated();
      await entered.promise;
      const reading = f.probe();
      await new Promise(resolve => setImmediate(resolve));
      held.resolve();
      await write;
      const result = await reading;
      assert.equal(result.sample.cacheMiss, 'unreadable');
      assert.equal(result.sample.audit.lookup.readable, false);
      assert.equal(result.sample.exit, platform === 'ST' ? 'unreadable' : 'ready');
      assert.equal((await f.probe()).value.reminders.length, 1);
    });
    test('perf16 ' + platform + ' same epoch lock, batch timeout, recovery and empty first use', async t => {
      device(t);
      const f = await fixture();
      const gate = Promise.withResolvers(), entered = Promise.withResolvers();
      f.batch(async () => { entered.resolve(); await gate.promise; throw Object.assign(Error('hidden'), { code: 'BACKEND_TIMEOUT' }); });
      const pending = f.probe();
      await entered.promise;
      assert.equal(f.store.readVersion(CHAT), 0);
      gate.resolve();
      const failed = await pending;
      assert.equal(failed.value, null);
      assert.equal(failed.sample.exit, 'readTimeout');
      f.batch(null);
      const recovered = await f.probe();
      assert.equal(recovered.sample.cacheHit, false);
      assert.equal(recovered.sample.audit.verified.readEpoch, failed.sample.audit.lookup.readEpoch);
      assert.equal(recovered.value.reminders.length, 1);
      const fresh = await fixture();
      fresh.read(() => ({ data: null, revision: 0 }));
      assert.equal((await fresh.probe()).value.reminders.length, 0);
    });
    test('perf16 ' + platform + ' a write during sealing clears prompt and prevents receipt save', async t => {
      device(t);
      const f = await fixture();
      const setter = f.h.context.setExtensionPrompt;
      let write;
      f.h.context.setExtensionPrompt = (...args) => {
        setter(...args);
        if (args[1]?.includes('归还钟楼钥匙')) write ??= f.remove();
      };
      const result = await f.run();
      assert.ok(write);
      await write;
      assert.equal(result.status, 'stale');
      assert.equal(f.prompt(), '');
      assert.equal(f.h.saves, 0);
      assert.equal(f.h.userMessage.extra?.[RECALL_RECEIPT_KEY], undefined);
      assert.equal(result.timings.timeOutcome.accepted, false);
    });
    test('perf16 ' + platform + ' fresh removal strips only the selected reminder', async t => {
      device(t);
      const f = await fixture();
      f.returned(async phase => { if (phase === 'source') await f.remove(); });
      const result = await f.run();
      assert.equal(result.status, 'ready');
      assert.doesNotMatch(f.prompt(), /归还钟楼钥匙/);
      assert.match(f.prompt(), /裴晚生/);
      const diag = projectionDiagnostic(result.timings);
      assert.equal(diag.timeOutcome.removed, 1);
      assert.equal(diag.timeOutcome.retained, 0);
      assert.equal(diag.timeOutcome.accepted, true);
      assert.equal(diag.timeProjections.at(-1).audit.sealed.matched, true);
      assert.doesNotMatch(JSON.stringify(diag), /裴晚生|钟楼|aaaaaaaa-|v3-time-batch|clock-appointment/);
      assert.doesNotMatch(JSON.stringify(f.h.userMessage.extra[RECALL_RECEIPT_KEY]), /timeOutcome|sourceTag|timeTag|timeProof|readEpoch/);
    });
    test('perf17 ' + platform + ' same revision transient empty stops without changing the signed original, then recovers', async t => {
      device(t);
      const f = await fixture();
      const original = await f.run();
      const receipt = structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      assert.match(original.injectionText, /归还钟楼钥匙/);
      const saves = f.h.saves;
      f.raw.rootRevision++;
      f.read(() => ({ data: null, revision: 0 }));
      const temporary = await f.run('swipe');
      assert.equal(temporary.status, 'stale');
      assert.equal(temporary.reusedReceipt, false);
      assert.equal(f.prompt(), '');
      assert.equal(f.stops.length, 1);
      assert.equal(temporary.timings.timeOutcome.reason, 'emptyRead');
      assert.equal(temporary.timings.timeOutcome.blocked, 1);
      assert.equal(f.h.saves, saves);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY], receipt);
      f.read(null);
      assert.match((await f.run('swipe')).injectionText, /归还钟楼钥匙/);
    });
    for (const [label,reason,read] of [
      ['no directory on cold read','missingDirectory',()=>({data:null,revision:0})],
      ['old directory after reset','olderHead',row=>({...row,revision:1})],
      ['contradictory directory after reset','conflictingHead',row=>({...row,data:{...row.data,batchIds:[]}})],
      ['read failure','readFailed',()=>{throw new Error('not for copying');}],
      ['batch timeout','readTimeout',null],
      ['partial batch','incompleteRead','partial'],
    ]) test('perf17 ' + platform + ' frozen ' + label, async t => {
      device(t);
      const f = await fixture();
      await f.run();
      const receipt = structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      const saves = f.h.saves;
      f.time.invalidate();
      f.store.invalidate(CHAT);
      if (read === 'partial') f.batch(()=>[]);
      else if (read) f.read(read);
      else f.batch(()=>{throw Object.assign(new Error('not for copying'), {code:'BACKEND_TIMEOUT'});});
      const stale = await f.run('continue');
      assert.equal(stale.status, 'stale');
      assert.equal(f.prompt(), '');
      assert.equal(f.stops.length, 1);
      const out = projectionDiagnostic(stale.timings).timeOutcome;
      assert.equal(out.reason, reason);
      assert.equal(out.timeDependencyDisposition[0].action, 'blocked');
      assert.equal(out.blocked, 1);
      assert.doesNotMatch(JSON.stringify(out), /not for copying|钟楼|appointment/);
      assert.equal(f.h.saves,saves);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],receipt);
      f.read(null); f.batch(null);
      assert.match((await f.run('regenerate')).injectionText,/归还钟楼钥匙/);
    });
    for (const advance of [false,true]) test('perf17 ' + platform + ' confirmed absent, exact remaining text and new signature, write=' + advance, async t => {
      device(t);
      const f = await fixture();
      await f.run();
      const original = structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      const first = original.timeDependencies.reminders[0];
      const epoch = f.store.readVersion(CHAT);
      if (advance) await f.remove();
      else {
        f.raw.rootRevision++;
        f.read(row=>({...row,revision:row.revision+1,data:{...row.data,batchIds:[]}}));
      }
      const result = await f.run('swipe');
      if (!advance) assert.equal(f.store.readVersion(CHAT),epoch);
      assert.equal(result.status,'ready');
      assert.equal(f.stops.length,0);
      assert.equal(f.prompt(),original.injectionText.replace('\n[时间参考]\n- '+first.text,''));
      const saved = f.h.userMessage.extra[RECALL_RECEIPT_KEY];
      assert.notEqual(saved.receiptFingerprint,original.receiptFingerprint);
      for(const key of ['selectedFloors','selectedStates','selectedCseChanges','selectedLocationReferences']) assert.deepEqual(saved[key],original[key]);
      assert.equal(saved.timeDependencies.reminders.length,0);
      assert.ok(!saved.timeDependencies.renderPlan.manualTimeItems?.some(i=>i.itemId===first.itemId));
      const out = projectionDiagnostic(result.timings).timeOutcome;
      assert.equal(out.reason,'confirmedAbsent');
      assert.equal(out.timeDependencyDisposition[0].action,'removed-after-counterfactual');
      assert.equal(out.proof,'counterfactual');
      assert.match(out.evidenceTag,/^[a-f0-9]{12}$/);
      assert.doesNotMatch(JSON.stringify(saved),/timeDependencyDisposition|timeOutcome/);
      f.h.runtime.invalidate('cold-verified');
      const repeat=await f.run('continue');
      assert.equal(repeat.reusedReceipt,true);
      assert.equal(repeat.injectionText,result.injectionText);
    });
    test('perf17 ' + platform + ' a concurrent source change cannot be hidden by removing the reminder', async t => {
      device(t);
      const f = await fixture();
      await f.run();
      const before = structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      await f.remove();
      f.returned(phase=>{if(phase==='receipt') f.raw.rootRevision++;});
      const result=await f.run('regenerate');
      assert.equal(result.status,'stale');
      assert.equal(result.timings.timeOutcome.reason,'rootChanged');
      assert.equal(result.timings.timeOutcome.blocked,1);
      assert.equal(f.prompt(),'');
      assert.equal(f.stops.length,1);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],before);
    });
    for (const risk of ['ranking','budget','prequel']) test('perf17 ' + platform + ' uncertain reminder dependency blocks ' + risk, async t => {
      device(t);
      const f = await fixture(risk==='prequel'?{prequel:'钟楼往事'}:{selector:input=>{
        const selected=selectRecall(input);
        return risk==='ranking'?{...selected,selectorDiagnostic:{mode:'llm',durationMs:1}}:
          {...selected,stages:{...selected.stages,budgetDroppedCount:1}};
      }});
      assert.match((await f.run()).injectionText,/归还钟楼钥匙/);
      const signed=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      await f.remove();
      const result=await f.run('swipe');
      const out=projectionDiagnostic(result.timings).timeOutcome;
      assert.equal(result.status,'stale');
      assert.equal(f.prompt(),'');
      assert.equal(f.stops.length,1);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],signed);
      assert.equal(out.blocked,1);
      assert.equal(out.timeDependencyDisposition[0].scope,risk);
    });
    test('perf18 ' + platform + ' the local proof is signed, private and tied to actual ranking and budget', async t => {
      device(t);
      const f=await fixture();
      const normal=await f.run();
      const saved=f.h.userMessage.extra[RECALL_RECEIPT_KEY];
      const proof=saved.timeDependencies.selectionCertificate;
      assert.equal(proof.proof,'counterfactual');
      assert.equal(proof.inputCount,1);
      assert.equal(proof.selectedCount,1);
      assert.equal(proof.replayCount,1);
      assert.ok(proof.poolCount>0);
      for(const name of ['pool','ranking','boundary','references','injection','context','evidence'])
        assert.match(proof[name],/^[a-f0-9]{64}$/, name);
      assert.doesNotMatch(JSON.stringify(proof),/裴晚生|钟楼|赴约|street|手动|clock-appointment/);
      const summary=projectionDiagnostic(normal.timings).timeOutcome;
      assert.equal(summary.evidenceTag,proof.evidence.slice(0,12));
      assert.doesNotMatch(JSON.stringify(summary),/clock-appointment|裴晚生|钟楼|v3-time-batch/);
      assert.equal((await f.run('regenerate')).reusedReceipt,true);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
    });
    test('perf18 ' + platform + ' one model call is never a proof, including temperature zero', async t => {
      device(t);
      let calls=0;
      const f=await fixture({useDefaultSelector:true,generateUtilityTask:async task=>{
        calls++; assert.equal(task.temperature,0);
        return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]},taskMetadata:{model:'QA_PRIVATE_MODEL'}};
      }});
      const initial=await f.run();
      assert.equal(initial.status,'ready');
      const cert=f.h.userMessage.extra[RECALL_RECEIPT_KEY].timeDependencies.selectionCertificate;
      assert.equal(calls,1);
      assert.equal(cert.proof,'unproven');
      assert.equal(cert.reason,'model');
      assert.equal(cert.replayCount,0);
      assert.match(cert.modelInput,/^[a-f0-9]{64}$/);
      assert.match(cert.modelOutput,/^[a-f0-9]{64}$/);
      assert.match(cert.modelPool,/^[a-f0-9]{64}$/);
      assert.match(cert.modelContext,/^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(cert),/QA_PRIVATE|裴晚生|钟楼/);
      await f.remove();
      const result=await f.run('swipe');
      assert.equal(result.status,'stale');
      assert.equal(f.prompt(),'');
      assert.equal(calls,1);
      assert.equal(result.timings.timeOutcome.proof,'unproven');
    });
    test('perf18 ' + platform + ' missing observation cannot authorize stripping even with identical final text', async t=>{
      device(t);
      const f=await fixture({selector:({selectionEvidence,...input})=>selectRecall(input)});
      assert.match((await f.run()).injectionText,/归还钟楼钥匙/);
      await f.remove();
      const result=await f.run('continue');
      assert.equal(result.status,'stale');
      assert.equal(result.timings.timeOutcome.reason,'dependencyUnknown');
      assert.equal(f.prompt(),'');
    });
    test('perf18 ' + platform + ' an excluded input still guards a frozen choice', async t=>{
      device(t);
      let calls=0;
      const f=await fixture({selector:input=>{
        calls++;
        return selectRecall({...input,excludedDeadlineIds:['clock-appointment']});
      }});
      const normal=await f.run();
      assert.equal(normal.status,'ready');
      assert.doesNotMatch(normal.injectionText,/归还钟楼钥匙/);
      const saved=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      assert.equal(saved.timeDependencies.selectionCertificate.unselectedCount,1);
      assert.equal((await f.run('swipe')).reusedReceipt,true);
      await f.remove();
      const result=await f.run('continue');
      assert.equal(result.status,'stale');
      assert.equal(result.timings.timeOutcome.reason,'selectionInputChanged');
      assert.equal(calls,1);
      assert.equal(f.stops.length,1);
      assert.equal(f.prompt(),'');
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
    });
    test('perf19 ' + platform + ' excluded overdue title can reuse verified material but never the old projection', async t=>{
      device(t);
      let calls=0;
      const f=await fixture({overdueProof:true,selector:input=>{calls++;return selectRecall(input);}});
      const first=await f.run();
      assert.equal(first.status,'ready');
      const original=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      const cert=original.timeDependencies.selectionCertificate;
      assert.equal(cert.unselectedCount,1);
      assert.equal(cert.proof,'counterfactual');
      assert.match(cert.excludedScope,/^[0-9a-f]{64}$/);
      assert.doesNotMatch(JSON.stringify(cert),/裴晚生|钟楼|clock-appointment|v3-time-batch/);
      const hot=await f.run('swipe');
      assert.equal(hot.reusedReceipt,true);
      assert.equal(hot.timings.timeOutcome.timeProjectionReuse,'hit');
      const before=f.counts();
      await f.replace();
      const result=await f.run('regenerate');
      assert.equal(result.status,'ready');
      assert.equal(result.reusedReceipt,true);
      assert.equal(calls,1);
      assert.equal(result.injectionText,first.injectionText);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],original);
      assert.deepEqual(f.counts(),before.map(n=>n+1));
      assert.equal(f.stops.length,0);
      const out=projectionDiagnostic(result.timings).timeOutcome;
      assert.equal(out.receiptSourceReuse,'allowed');
      assert.equal(out.selectionReuse,'allowed');
      assert.equal(out.timeProjectionReuse,'miss');
      assert.equal(out.reason,'excludedInputVerified');
      assert.doesNotMatch(JSON.stringify(out),/裴晚生|钟楼|clock-appointment|v3-time-batch|另一个提醒标题|excludedScope/);
      if(platform!=='ST'){
        const step=result.timings.timeProjections.at(-1);
        assert.equal(step.cacheHit,false);
        assert.equal(step.audit.verified.replayed,true);
      }
    });
    test('perf19 '+platform+' a new projection in cache is distinct from the original receipt projection',async t=>{
      device(t);
      const f=await fixture({overdueProof:true});
      await f.run();
      await f.replace();
      const newer=await f.probe();
      assert.equal(newer.sample.cacheHit,false);
      const priorCounts=f.counts();
      const result=await f.run('swipe');
      assert.equal(result.reusedReceipt,true);
      assert.equal(result.timings.timeOutcome.timeProjectionReuse,'miss');
      assert.equal(result.timings.timeOutcome.selectionReuse,'allowed');
      if(platform!=='ST')assert.equal(result.timings.timeProjections.at(-1).cacheHit,true);
      assert.deepEqual(f.counts(),priorCounts);
    });
    test('perf19 '+platform+' identical output after a version change cannot revive a retired projection',async t=>{
      device(t);
      const f=await fixture({overdueProof:true});
      await f.run();
      const saved=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      await f.unrelated();
      const newer=await f.probe();
      assert.equal(newer.sample.cacheHit,false);
      assert.equal(newer.value.fingerprint,'sha256:'+saved.timeDependencies.selectionCertificate.projection);
      const result=await f.run('swipe');
      assert.equal(result.reusedReceipt,true);
      assert.equal(result.timings.timeOutcome.timeProjectionReuse,'miss');
      assert.equal(result.timings.timeOutcome.selectionReuse,'allowed');
      if(platform!=='ST')assert.equal(result.timings.timeProjections.at(-1).cacheHit,true);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
      assert.doesNotMatch(JSON.stringify(saved),/projectionToken|originalProjection/);
    });
    test('perf19 '+platform+' no local exemption for a model-filtered overdue deadline',async t=>{
      device(t);
      let calls=0;
      const f=await fixture({overdueProof:true,useDefaultSelector:true,generateUtilityTask:async()=>{
        calls++;return {jsonData:{history_exclude_keys:[],state_exclude_keys:[]}};
      }});
      assert.equal((await f.run()).status,'ready');
      const saved=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      const proof=saved.timeDependencies.selectionCertificate;
      assert.equal(proof.reason,'model');
      assert.equal(proof.unselectedCount,1);
      assert.equal(proof.excludedScope,undefined);
      assert.equal(proof.replayCount,0);
      await f.replace();
      const result=await f.run('swipe');
      assert.equal(result.status,'stale');
      assert.equal(result.timings.timeOutcome.selectionReuse,'blocked');
      assert.equal(calls,1);
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
    });
    test('perf19 '+platform+' projection key covers scoped source changes at the same root',async t=>{
      device(t);
      const f=await fixture({overdueProof:true});
      const first=await f.probe();
      assert.equal(first.sample.cacheHit,false);
      assert.equal((await f.probe()).sample.cacheHit,true);
      const next=await f.probe({...f.h.source,entities:f.h.source.entities.map(e=>({...e,displayName:'新称呼'}))});
      assert.equal(next.sample.cacheHit,false);
      assert.equal(next.sample.audit.verified.replayed,true);
      assert.notEqual(next.value.fingerprint,first.value.fingerprint);
    });
    for(const event of ['delete','pause','manual','calendar','near','binding','budget','cold','late','lateCalendar'])
      test('perf19 ' + platform + ' invalidate excluded input on '+event,async t=>{
        device(t);
        const f=await fixture({overdueProof:true});
        assert.equal((await f.run()).status,'ready');
        const saved=structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
        if(event==='delete')await f.remove();else await f.replace(event);
        if(event==='cold')f.h.runtime.invalidate('cold-proof');
        let projected;
        f.returned(async (phase,value)=>{
          projected=value;
          if(event==='late')await f.unrelated();
          if(event==='lateCalendar')f.setCalendar();
        });
        const after=await f.run('continue',event==='budget'?8192:12000);
        if(event==='pause'){
          assert.ok(projected,after.timings.timeOutcome?.reason);
          assert.deepEqual(projected.pausedQianshiReminderIds,['clock-appointment'],'active='+projected.reminders.length+' present='+projected.presentItemIds.length);
        }
        if(event==='manual')assert.ok(projected?.manualTimeItems?.['clock-appointment']);
        assert.equal(after.status,'stale',event);
        assert.equal(f.prompt(),'');
        assert.equal(f.stops.length,1);
        assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY],saved);
        const out=projectionDiagnostic(after.timings).timeOutcome;
        assert.equal(out.selectionReuse,'blocked');
        assert.equal(out.receiptSourceReuse,event==='budget'?'allowed':'blocked');
        if(event==='budget')assert.equal(out.reason,'selectionContextChanged');
        if(event==='lateCalendar')assert.equal(out.reason,'calendarChanged');
        assert.equal(out.timeProjectionReuse,'miss');
      });
    test('perf16 ' + platform + ' root advances between projection and host check', async t => {
      device(t);
      const f = await fixture();
      f.returned(phase => { if (phase === 'commit') f.raw.rootRevision++; });
      const result = await f.run();
      assert.equal(result.status, 'stale');
      assert.equal(result.timings.timeOutcome.reason, 'rootChanged');
      assert.equal(f.h.saves, 0);
      assert.equal(f.prompt(), '');
    });
    test('perf16 ' + platform + ' synchronous host callback changes time during frozen publication', async t => {
      device(t);
      const f = await fixture();
      const original = await f.run();
      const saves = f.h.saves;
      const setter = f.h.context.setExtensionPrompt;
      let write;
      f.h.context.setExtensionPrompt = (...args) => {
        setter(...args);
        if (args[1] === original.injectionText) write ??= f.remove();
      };
      const state = await f.run('swipe');
      assert.ok(write);
      await write;
      assert.equal(state.status, 'stale');
      assert.equal(f.prompt(), '');
      assert.equal(f.h.saves, saves);
    });
    test('perf16 ' + platform + ' stable replay retains material and diagnostics stay outside receipt', async t => {
      device(t);
      const f = await fixture();
      const normal = await f.run();
      const signed = structuredClone(f.h.userMessage.extra[RECALL_RECEIPT_KEY]);
      assert.equal(normal.timings.timeOutcome.retained, 1);
      assert.equal(normal.timings.timeOutcome.removed, 0);
      const diag = projectionDiagnostic(normal.timings);
      const before = diag.timeProjections[0].audit, final = diag.timeProjections[1].audit;
      assert.deepEqual(Object.keys(before), ['lookup','computed','precommit','verified']);
      assert.equal(final.lookup.matched, true);
      assert.equal(final.sealed.replayed, false);
      assert.equal(before.computed.timeTag, final.sealed.timeTag);
      assert.equal(before.verified.sourceTag, final.inject.sourceTag);
      assert.ok(final.sealed.atMs >= final.inject.atMs);
      if (platform !== 'ST') {
        const spans = diag.recallWork.intervals;
        for (const phase of ['sourceCheck','references','hostCheck','seal','projection']) {
          const span = spans.find(v => v.phase === phase);
          assert.ok(span && spans.some(p => p.phase === span.parent && p.fromMs <= span.fromMs && p.toMs >= span.toMs), phase);
        }
      }
      for (const mode of ['swipe','continue','regenerate']) {
        const result = await f.run(mode);
        assert.equal(result.reusedReceipt, true);
        assert.equal(result.injectionText, normal.injectionText);
        assert.equal(result.timings.timeOutcome.retained, 1);
        assert.equal(projectionDiagnostic(result.timings).timeOutcome.timeDependencyDisposition[0].action, 'kept');
      }
      assert.deepEqual(f.h.userMessage.extra[RECALL_RECEIPT_KEY], signed);
    });
  }
}
