// Vite in-memory instrumentation for this exact revision only. No source file output.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {build} from 'vite';
export const hash=x=>createHash('sha256').update(x).digest('hex');
const prefix='globalThis.__r10?.';
const runtime=[
  [886,'const snapshot = await inputSnapshotForCandidates','fingerprint()'],
  [1271,'const existing = cache.floors',2,'alignment'],
  [1343,'const floors = [], newFloors',2,'floorBuild'],
  [1362,'await projectFoundationPrefix',2,'projection'],
  [1374,'const existingIndexes',2,'indexBuild'],
  [1380,'const floorIds',2,'runSetup'],
  [1396,'let run = await persistRunPhase',3,'openRun'],
  [1398,'const stateFingerprint',2,'state'],
  [1408,'await validatePreparedFoundation',2,'preparedGraph'],
  [1409,'const checkpoint = validate',2,'checkpoint'],
  [1413,"'sealing'",3,'seal'],
  [1416,'await persistFloorBatches',3,'floorWrite'],
  [1421,'await persistPreparedRecords',3,'otherWrites'],
  [1428,'const beforeCommit',4,'beforeScan'],
  [1436,'const boundaryFloor',0,'preRoot'],
  [1447,'await validateCseGraph',0,'preGraph'],
  [1448,'await store.commitRoot',5,'commitOpen'],
  [1450,'if (committed.status',0,'confirm'],
  [1497,'const afterCommit',6,'afterScan'],
  [1510,'const completedRun',0,'complete'],
  [1556,'const started',1,'initialScan'],
  [1559,'current(operation)',1,'stable'],
  [1591,'const sourceSnapshot',1,'initialFingerprint']
];
const store=[
  [221,'return value ? Promise.resolve(confirmedCopy(value))','lookup(key,value)'],
  [572,'const results = new Array','group(values,checkpoint.producedRefs,true)'],
  [586,'return results','group(values,checkpoint.producedRefs,false)'],
  [589,'const settledGroups',5,'assemble'],
  [592,'checkingIndexes','start("indexes")'],
  [611,'const rejected',5,'activeViews'],
  [623,'await validateCseGraph',5,'storeGraph'],
  [636,'return {',5,'afterGraph'],
  [660,'try { envelope = await client.put',5,'cas'],
  [668,'const saved = validateEnvelope',5,'response'],
  [670,'const reachable = await',5,'reachable'],
  [677,'pruneConfirmed',5,'prune']
];
const schema=[
  [169,'await sha256(canonicalContent)','body(canonicalContent)'],
  [181,'await sha256(floor.content.canonicalContent)','body(floor.content.canonicalContent)'],
  [306,'const safeFloors = await Promise.all','start("content")'],
  [307,'const safeIndexes = indexes.map','end("content")']
];
const files={
  'v3/foundation-runtime.js':runtime,'v3/foundation-store.js':store,
  'v3/foundation-schema.js':schema,'identity.js':[[9,'if (globalThis.crypto?.subtle)','digest(bytes.byteLength)']]
};
const sourcePath=f=>resolve('../../src',f).replaceAll('\\','/');
export async function bundle(traced){
  const seen={},targets=new Map(Object.keys(files).map(f=>[sourcePath(f),f]));
  const plugin={name:'round10-observe',enforce:'pre',transform(source,id){
    const f=targets.get(id.replaceAll('\\','/'));
    if(!f)return;
    assert.ok(!seen[f]);seen[f]=hash(readFileSync(id));
    if(!traced)return;
    const lines=source.split('\n'),before=new Map();
    const put=(n,s)=>before.set(n,(before.get(n)??'')+s+'\n');
    for(const [n,guard,stage,part] of files[f]){
      assert.ok(lines[n-1].includes(guard),f+' line '+n+' drifted: '+lines[n-1]);
      put(n,prefix+(part?'step('+stage+',"'+part+'")':stage)+';');
    }
    if(files[f]===store){
      // Pass through the unmodified result. Keep the original Promise and await order.
      put(213,'const observeCopy10 = x => { globalThis.__r10?.copied(); return x; };');
      lines[220]=lines[220].replace('confirmedCopy(value)','observeCopy10(confirmedCopy(value))');
      assert.ok(lines[220].includes('observeCopy10('));
      put(592,'try {');
      assert.ok(lines[602].includes('})(),'));
      put(603,'} finally { globalThis.__r10?.end("indexes"); }');
    }
    assert.equal(lines.join('\n').replace('observeCopy10(confirmedCopy(value))','confirmedCopy(value)'),source);
    return {code:lines.map((v,i)=>(before.get(i+1)??'')+v).join('\n'),map:null};
  }};
  const out=await build({configFile:false,logLevel:'error',plugins:[plugin],
    build:{write:false,lib:{entry:resolve('trial10.mjs'),formats:['es'],fileName:()=>'app.js'},rolldownOptions:{output:{codeSplitting:false}}}});
  assert.deepEqual(Object.keys(seen).sort(),Object.keys(files).sort());
  const js=[out].flat()[0].output[0].code;
  return {js,sha:hash(js),seen};
}
