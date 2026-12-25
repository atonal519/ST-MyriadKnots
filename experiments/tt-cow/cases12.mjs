// Exercise validation between the two real runtime validators. No substituted SHA
// function, generated collisions, altered storage envelopes or actual host data.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {A,B,context,device,graph,uuid} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {validatePreparedFoundation} from '../../src/v3/foundation-runtime.js';
import {validateFoundationFloorContent} from '../../src/v3/foundation-schema.js';
import {validateCseGraph} from '../../src/v3/cse-schema.js';
import {sha256} from '../../src/identity.js';
import {timeline12,attribute} from './timeline12.mjs';
const [path,out]=process.argv.slice(2);
const seed=JSON.parse(readFileSync(join(path,'base-12.json')));
const results=[];
for(const platform of ['Android','Windows']){
  simulateSelection(platform);assert.ok(inheritChat(A,B));
  const device12=device('split',new Map(seed.files),'runsHot');
  const raw=context(B,seed.chatId,structuredClone(seed.chat));raw.chatMetadata=structuredClone(seed.meta);
  const g=await graph(device12,raw);assert.equal(g.status,'ready');
  assert.equal(await sha256(JSON.stringify(g)),seed.base);
  const source={...g,indexKeys:Object.values(g.root.indexManifest).flat()};
  const first=records=>validatePreparedFoundation({...records,root:null});
  const second=records=>validateCseGraph(records);
  const record=(kind,outcome)=>results.push({platform,kind,outcome});
  // Count both real validators without changing the object passed to the second one.
  const timeline=timeline12();timeline.start();
  for(const [name,validate] of [['preparedGraph',first],['preGraph',second]]){
    globalThis.__m12.step(2,name);
    assert.ok((await validate(source)).referencesValid);
  }
  timeline.stop();
  const t=timeline.summarize([]);
  for(const k of ['preparedGraph','preGraph']){
    assert.equal(t.hash[k].count,source.floors.length);
    assert.equal(t.hash[k].bytes,source.floors.reduce((n,f)=>n+Buffer.byteLength(f.content.canonicalContent),0));
  }
  record('unchanged double validation',t.hash.preGraph.count);
  const badBody='V3_GRAPH_FLOOR_CANONICAL_FINGERPRINT_INVALID';
  for(const [kind,mutate,code] of [
    ['invalid locator',x=>{x.floors[1].hostLocator.messageIndex=-1;},'V3_FLOOR_INVALID'],
    ['wrong predecessor',x=>{x.floors[1].predecessorFloorId=x.floors[2].id;},'V3_GRAPH_FLOOR_ORDER_INVALID'],
    ['changed memory reference',x=>{x.checkpoint.producedRefs.floorMemories[0]=uuid(829631);},'V3_MEMORY_GRAPH_MEMORY_LIST_INVALID'],
    ['wrong owner',x=>{x.floors[1].chatId=A;},'V3_FLOOR_INVALID'],
    ['invalid format version',x=>{x.floors[1].content.formatVersion=0;},'V3_FLOOR_INVALID'],
    ['changed body between calls',x=>{x.floors[1].content.canonicalContent+='修改';},badBody],
    ['different body with copied declared digest',x=>{
      const [a,b]=x.floors;assert.notEqual(a.content.canonicalContent,b.content.canonicalContent);
      b.content.canonicalFingerprint=a.content.canonicalFingerprint;
    },badBody]
  ]){
    const x=structuredClone(source);
    assert.ok((await first(x)).schemaValid);
    mutate(x);
    await assert.rejects(second(x),{code},kind);
    record(kind,code);
  }
  // A valid locator change is allowed. A floor-level verdict or stale object
  // would silently return the old locator, even with unchanged canonical text.
  const changed=structuredClone(source.floors[1]);
  const original=await validateFoundationFloorContent(changed,{expectedChatId:B});
  changed.hostLocator.messageIndex+=70;
  const fresh=await validateFoundationFloorContent(changed,{expectedChatId:B});
  assert.notEqual(original.hostLocator.messageIndex,fresh.hostLocator.messageIndex);
  assert.equal(fresh.hostLocator.messageIndex,changed.hostLocator.messageIndex);
  record('valid locator reread','fresh');
  assert.equal(device12.io.writes+device12.io.deletes,0);
  assert.equal(await sha256(JSON.stringify(await graph(device12.cold(),raw))),seed.base);
  record('cold read after mutations','unchanged');
}
// Parent intervals are exclusive. Children may overlap. Handle both task boundaries.
const task=attribute({duration:80,parts:[{key:'a',a:0,b:20},{key:'b',a:20,b:80}],
  spans:[{key:'child',in:'b',a:25,b:45}],yields:[[12,'a',50,0],[21,'b',50,1]]},-10,100);
assert.deepEqual(task.parts,[['b',60],['a',20]]);
assert.equal(task.inside,80);assert.equal(task.spans[0][2],20);assert.equal(task.yieldCount,2);
writeFileSync(out,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
console.log(results.length,'directed checks, two simulated platforms plus boundary attribution');
