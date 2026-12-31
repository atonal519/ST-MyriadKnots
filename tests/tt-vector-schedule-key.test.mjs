import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/identity.js';
import { assessMemoryCoverageFromHost, memoryCoverageHostBindings } from '../src/v3/memory-coverage.js';
import { vectorScheduleSourceKey } from '../src/v3/vector-source-reader.js';
import { createVectorAutoUpdater } from '../src/v3/vector-auto-update.js';
import { selectRecallMemories } from '../src/v3/memory-snapshot.js';
import { collectRawVectorSources, rawSourceKey } from '../src/v3/vector-source.js';
import { memorySourceFloorIds } from '../src/v3/memory-schema.js';

function reference(graph, coverage) {
  const { activeMemories, floorById } = selectRecallMemories(graph);
  const keys = candidates => collectRawVectorSources(activeMemories, floorById, candidates)
    .map(raw => [rawSourceKey(raw), raw.fingerprint ? null : raw.canonicalContent]);
  const candidates = memoryCoverageHostBindings(coverage)?.candidateByFloorId;
  const host = candidates && activeMemories.every(memory => memorySourceFloorIds(memory).every(id => candidates.has(id)))
    ? keys(candidates) : null;
  return JSON.stringify([graph.root.narrativeGeneration, keys(null), host]);
}

test('长档调度逐字保留本机和宿主两列，正文、空缺、排除、冻结与无指纹仍独立核验', async () => {
  const chatId = 'tt-synthetic', floors = [], floorMemories = [], chat = [];
  const graph = { root:{chatId,narrativeGeneration:'gen\\"\\n'}, status:'ready', floors, floorMemories, stateDeltas:[] };
  for(let i=0;i<514;i++){
    const id='floor-'+i, text='阅览室归还钥匙 '+i, fingerprint='sha256:'+await sha256(text);
    floors.push({id,assistantSeq:i+1,hostLocator:{messageIndex:i*2,swipeId:null,selectedSwipeIndex:null},
      content:{canonicalContent:text,rawFingerprint:fingerprint,canonicalFingerprint:fingerprint}});
    floorMemories.push({id:'memory-'+i, floorId:id,recordStatus:'active',sourceCanonicalContent:text});
    chat.push({is_user:false,mes:text},{is_user:true,mes:'下一楼'});
  }
  const coverage = await assessMemoryCoverageFromHost({reachable:graph,snapshot:{chat,context:{chatMetadata:{qianqianjie:{chatId}}}}});
  const candidates = memoryCoverageHostBindings(coverage).candidateByFloorId;
  assert.equal(candidates.size,514);
  function check() {
    const result=vectorScheduleSourceKey(graph,coverage);
    assert.ok(result===reference(graph,coverage),'ordered source identity changed');
    return result;
  }
  const original=check(), id='floor-13', prior=candidates.get(id);
  assert.deepEqual(...JSON.parse(original).slice(1));
  assert.ok(vectorScheduleSourceKey(graph,null)===reference(graph,null));
  candidates.set(id,{...prior,canonicalContent:'改写的正文',canonicalFingerprint:'sha256:'+await sha256('改写的正文')});
  assert.notEqual(check(),original);
  candidates.set(id,{...prior,memoryExcluded:true});
  assert.notEqual(check(),original);
  candidates.delete(id);
  assert.equal(JSON.parse(check())[2],null);
  candidates.set(id,{...prior,archiveCandidate:true});
  assert.equal(check(),original);
  floors[13].content.canonicalFingerprint=null;
  const fallback=check();
  assert.notEqual(fallback,original);
  candidates.set(id,{...prior,canonicalContent:'另一页\n"\\]',canonicalFingerprint:null});
  assert.notEqual(check(),fallback);
  candidates.set(id,prior);
  floors[13].content.canonicalFingerprint=prior.canonicalFingerprint;
  assert.equal(check(),original);
  floorMemories[13].sourceFloorIds=['floor-12','floor-13'];
  floorMemories[13].sourceFloorSnapshots=[12,13].map(i=>({floorId:floors[i].id,canonicalContent:floors[i].content.canonicalContent}));
  floorMemories[12].recordStatus='invalidated';
  assert.notEqual(check(),original);
});

test('大来源调度去重覆盖账号、目标、配置、来源末字和手动接管，不合并不同任务', async t => {
  const source='["键]\\n"\\\\'.repeat(9000);
  let key=source, account='A', target='B', model='C', onVector;
  const calls=[];
  const state=()=>({status:'ready',memorySnapshotStatus:'ready',memorySyncStatus:'idle',chatId:target});
  const auto=createVectorAutoUpdater({
    memoryRuntime:{getState:state,subscribe:()=>()=>{},getVectorScheduleKey:()=>key},
    vectorRuntime:{subscribe:fn=>{onVector=fn;return ()=>{};},getState:()=>({}),
      async updateIncrementally(task){calls.push([task.account,task.targetIdentity.chatId,task.config.model,task.sourceKey]);return {status:'unchanged'};}},
    accountHandleProvider:()=>account,configProvider:()=>({model})});
  t.after(()=>auto.dispose());
  const verify=async n=>{
    await Promise.resolve();auto.refresh();await Promise.resolve();
    assert.equal(calls.length,n);
    if(n>0)assert.deepEqual(calls.at(-1),[account,target,model,key]);
  };
  await verify(1);
  key+='!';await verify(2);
  model+=']"';await verify(3);
  target+='"]';await verify(4);
  account+='::';await verify(5);
  key='short';await verify(6);
  key=source;onVector({manualBuildStarted:true});auto.refresh();await Promise.resolve();
  assert.equal(calls.length,6);
  key+='next';await verify(7);
});
