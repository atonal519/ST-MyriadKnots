// R12 only. Load the unchanged R11 prefix overlay, then splice probe hooks in memory.
// Line anchors are protected by the pinned input hashes. No extra await or yield.
import {build} from 'vite';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {transform11,sha} from './build11.mjs';
const old=JSON.parse(readFileSync('measurements-round10.json'));
const ref=JSON.parse(readFileSync('measurements-round11.json'));
const pinned={...old.sources,...ref.sources,'../../src/v3/memory-schema.js':'fd46c00ed79b29a4ff230e67d47145842326f41553ccf6a0ce003eFA836B41E8'.toLowerCase()};
export const targets=['foundation-domain','foundation-runtime','foundation-store','foundation-schema','memory-schema']
  .map(f=>'../../src/v3/'+f+'.js').concat('../../src/identity.js','trial10.mjs');
export function transform12(source,f,mode='test'){
  assert.equal(sha(source),pinned[f],f);
  const probe='globalThis.__m12?.';
  const src=transform11(source,f,mode);
  if(f==='trial10.mjs'){
    const anchor='const t=now();\n  globalThis.__bench11.begin'.replaceAll('\n',src.includes('\r\n')?'\r\n':'\n');
    assert.ok(src.includes(anchor));
    return "import {timeline12} from './timeline12.mjs';\n"+src.replace(anchor,
      "const timeline=timeline12();globalThis.__bench11.watch=timeline;timeline.start();globalThis.__m12.input('chat',raw.chat);"+anchor)
      .replace('globalThis.__bench11.end=t+ms;','globalThis.__bench11.end=t+ms;timeline.stop();');
  }
  const lines=src.split('\n'),offset=src.startsWith('import {scan11 as')?1:0;
  const pos=n=>n-1+offset;
  const at=(n,from,to)=>{
    assert.ok(lines[pos(n)].includes(from),f+':'+n+' '+from);
    lines[pos(n)]=lines[pos(n)].replace(from,to);
  };
  const insert=(n,s)=>{lines[pos(n)]=' '+s+' '+lines[pos(n)];};
  const before=(n,s)=>insert(n,probe+s+';');
  function step(table){for(const [n,phase,name] of table)before(n,"step("+phase+",'"+name+"')");}
  function block(a,b,name){
    before(a,"begin('"+name+"')");
    before(b,"end('"+name+"')");
  }
  function duration(a,b,name){
    insert(a,'const '+name+'12=globalThis.__m12?performance.now():0;');
    before(b,"total('"+name+"',performance.now()-"+name+"12)");
  }
  if(f.endsWith('foundation-runtime.js')){
    step([[1556,1,'initialScan'],[1559,1,'stable'],[1591,1,'initialFingerprint'],
      [1271,2,'alignment'],[1343,2,'floorBuild'],[1362,2,'projection'],[1374,2,'indexBuild'],[1380,2,'runSetup'],
      [1396,3,'openRun'],[1398,2,'state'],[1408,2,'preparedGraph'],[1409,2,'checkpoint'],
      [1413,3,'seal'],[1416,3,'floorWrite'],[1421,3,'otherWrites'],[1428,4,'beforeScan'],
      [1436,0,'preRoot'],[1447,0,'preGraph'],[1448,5,'commitOpen'],[1450,0,'confirm'],
      [1497,6,'afterScan'],[1510,0,'complete']]);
    before(886,'fingerprint()');
    block(154,177,'projectPrefix');
    block(185,189,'compareShard');
    at(201,'await add(','const shard12 = add(');
    block(200,205,'indexShard');
    insert(205,'await shard12;');
    block(361,366,'publish');
    block(361,362,'publicState');
    block(362,363,'notifyActivity');
    block(885,886,'rescanStable');
    block(1271,1330,'alignInputs');
    block(1275,1276,'binding');
    insert(1344,"let rebound12=true;"+probe+"begin('existingRebind');");
    insert(1348,"if(rebound12){"+probe+"end('existingRebind');rebound12=false;}");
    insert(1360,"if(rebound12)"+probe+"end('existingRebind');");
    block(1399,1408,'buildCheckpoint');
    block(1409,1413,'validateCheckpoint');
    block(1496,1497,'refreshViews');
    block(1513,1514,'projectCandidates');
    block(1516,1517,'review');
    block(1561,1562,'firstBinding');
    block(1590,1591,'firstStable');
  }
  if(f.endsWith('foundation-domain.js')){
    block(33,54,'snapshotInputs');
    before(208,'yieldAt(assistantSeq,false)');
    before(209,'yieldAt(assistantSeq,true)');
  }
  if(f.endsWith('foundation-store.js')){
    step([[589,5,'assemble'],[611,5,'inspect'],[622,5,'activeViews'],[623,5,'storeGraph'],[636,5,'afterGraph'],
      [660,5,'cas'],[668,5,'response'],[670,5,'reachable'],[677,5,'prune']]);
    at(221,'confirmedCopy(value)','observedCopy12(value,key)');
    insert(219,"function observedCopy12(value,key){const m=globalThis.__m12;if(!m)return confirmedCopy(value);const t=performance.now();const result=confirmedCopy(value);m.total(key.startsWith('v3-floor-memory-')?'copyMemory':key.startsWith('v3-floor-')?'copyFloor':'copyOther',performance.now()-t);return result;}");
    block(622,623,'activeFloorViews');
    insert(412,"if(validator===validateFoundationCheckpoint)"+probe+"begin('checkpointEnvelope');");
    insert(413,"if(validator===validateFoundationCheckpoint)"+probe+"end('checkpointEnvelope');");
    at(670,'const reachable = await annotateQianshiFollowingReviews(buildReachableResult({','const reachable12=buildReachableResult({');
    at(676,'}));','});'+probe+"end('buildReachable');const reachable=await annotateQianshiFollowingReviews(reachable12);");
    before(670,"begin('buildReachable')");
    block(677,688,'pruneAndStage');
  }
  if(f.endsWith('memory-schema.js')){
    duration(114,115,'memoryClone');
    before(478,"input(globalThis.__m12.part()+'.memories',floorMemories)");
    block(478,479,'mapMemories');
    block(482,553,'memoryReferences');
  }
  if(f.endsWith('foundation-schema.js')){
    before(169,"canonical()");before(181,"canonical()");
    duration(174,175,'validateFloor');
    for(const key of ['floors','checkpoint','indexes'])before(303,"input(globalThis.__m12.part()+'."+key+"',"+key+")");
    block(303,306,'headers');
    block(304,305,'checkpointSchema');
    at(306,'const safeFloors = await Promise.all','const pending12 = Promise.all');
    block(306,307,'floorDispatch');
    at(307,'const safeIndexes','const safeFloors=await pending12;'+probe+"begin('indexSchema'); const safeIndexes");
    before(308,"end('indexSchema')");
    block(317,346,'orderReferences');
  }
  if(f.endsWith('identity.js')){
    at(10,'const digest = await ',"const ticket12="+probe+"take(bytes.byteLength); const call12=");
    insert(11,"if(ticket12)globalThis.__m12.submit(ticket12);const digest=await call12;const hexStart12=ticket12?performance.now():0;");
    at(11,'return [...','const result12=[...');
    insert(12,"if(ticket12)globalThis.__m12.finish(ticket12,hexStart12);return result12;");
  }
  const helper="function json12(...args){const m=globalThis.__m12;if(!m)return JSON.stringify(...args);const t=performance.now(),s=JSON.stringify(...args);m.total('json',performance.now()-t);return s;}\n";
  // End child blocks before advancing, but begin them after setting their parent phase.
  return helper+lines.join('\n').replaceAll('JSON.stringify(','json12(')
    .replace(/(globalThis\.__m12\?\.begin\('[A-Za-z]+'\);) +(globalThis\.__m12\?\.step\(\d,'[A-Za-z]+'\);)/g,'$2 $1');
}
export async function bundle12(){
  const names=new Map(targets.map(f=>[resolve(f).replaceAll('\\','/'),f])),seen={};
  const built=await build({configFile:false,logLevel:'error',plugins:[{name:'lab12',enforce:'pre',transform(source,id){
    const f=names.get(id.replaceAll('\\','/'));if(!f)return;
    const code=transform12(source,f,'browser');seen[f]=sha(code);
    return {code,map:null};
  }}],build:{write:false,lib:{entry:resolve('trial10.mjs'),formats:['es'],fileName:()=>'lab.js'},rolldownOptions:{output:{codeSplitting:false}}}});
  assert.equal(Object.keys(seen).length,targets.length);
  const js=[built].flat()[0].output[0].code;
  return {js,seen,hash:sha(js)};
}
