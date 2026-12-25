// Only insert observation points in the private Round 14 overlay.
// The source hashes, including the intervening transforms, are required.
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {build} from 'vite';
import assert from 'node:assert/strict';
import {sha} from './build11.mjs';
import {targets,transform14} from './build14.mjs';
export {targets};
const previous=JSON.parse(readFileSync('measurements-round14.json'));
const call=name=>"globalThis.__lab15?.edge('"+name+"');";
export function transform15(text,f,mode='test'){
  const src=transform14(text,f,mode);
  if(mode==='browser')assert.equal(sha(src),previous.archives.full.changed[f],f);
  if(f==='schedule13.mjs'){
    const original='const via=await queue.pause(step);';
    assert.equal(src.split(original).length,2);
    const test="if(job.phase==='prepare'&&step===1)";
    return src.replace(original,test+call('preparePause')+original+test+call('resumed'));
  }
  if(f.endsWith('foundation-domain.js')){
    const original='await yieldControl();';
    assert.equal(src.split(original).length,2);
    const wire='return Object.freeze({ payload: Object.freeze(payload), fingerprint: await prefixedHash(JSON.stringify(stablePrefix)) });';
    assert.equal(src.split(wire).length,2);
    return src.replace(original,"globalThis.__lab15?.scanTurn(assistantSeq,false);"+original+
      "globalThis.__lab15?.scanTurn(assistantSeq,true);").replace(wire,call('snapshotEncodeHash')+wire);
  }
  if(!f.endsWith('foundation-runtime.js'))return src;
  const lines=src.split('\n');
  const at=n=>n+1; // R11 and R13 each prepend one import.
  function before(n,code){const k=at(n);lines[k]=code+' '+lines[k];}
  function edit(n,find,value){
    const k=at(n);assert.equal(lines[k].split(find).length,2,n+' '+find);
    lines[k]=lines[k].replace(find,()=>value);
  }
  for(const [n,label] of [
    [1557,'initialScan'],[313,'partition'],[1558,'scanMetrics'],[1561,'entryMatch'],[1562,'orphanCheck'],
    [1564,'review'],[1590,'stableCount'],[1591,'inputSnapshot'],[1592,'dispatch'],
    [1270,'seal'],[1271,'stableSlice'],[1274,'memoryIds'],[1275,'sealMatch'],[1276,'unmatched'],
    [1280,'excluded'],[1285,'reviewTail'],[1291,'aligned'],[1294,'usedIds'],[1295,'checkExcluded'],
    [1300,'deletion'],[1319,'identity'],[1330,'generation'],[1334,'runId'],[1335,'checkpointId'],
    [1336,'runSetup'],[1341,'recover'],[1342,'clock'],[1343,'loop'],
    [1360,'afterLoop'],[1362,'projectCall'],
    [154,'prefixMaps'],[156,'aggregateBoundary'],[160,'memoryFilter'],[162,'deltaFilter'],
    [164,'deltaReachable'],[165,'entityReferences'],[169,'entityBounds'],[171,'baseline'],
    [174,'capabilities'],[177,'replay'],[178,'prefixReturn'],
    [1374,'indexSetup'],[1375,'indexes'],[1376,'indexKeys'],[1380,'floorIds'],[1389,'newDeltas'],
    [1390,'runBase'],[1396,'capturing'],[1397,'validating'],[1398,'stateFingerprint'],
    [1399,'checkpoint'],[1408,'guard']
  ])before(n,call(label));
  before(541,'globalThis.__lab15?.stable(true);');
  before(542,'globalThis.__lab15?.stable(false);');
  before(579,call('orphanTail'));
  // Observe only transitions between contiguous runs. Do not time 4,000
  // invocations with separate marks or split an existing await into two.
  before(1344,'let path15=0;const probe15=globalThis.__lab15;');
  const enter=(k,kind)=>"if(path15!=="+k+"){path15="+k+";probe15?.path('"+kind+"',index);}";
  edit(1346,'floors.push(prior);',enter(1,'reviewKeep')+'floors.push(prior);');
  before(1348,enter(2,'created'));
  edit(1355,'floors.push(prior);',enter(3,'frozen')+'floors.push(prior);');
  before(1356,enter(4,'validated'));
  edit(1360,call('afterLoop'),call('afterLoop')+'probe15?.keep(aligned,floors,sameLocator);');
  before(178,'globalThis.__lab15?.projection(floorMemories.length,stateDeltas.length,entities.length,!!baseline,!!currentState);');
  before(1376,'globalThis.__lab15?.indexStats(indexes,existingIndexes);');
  edit(1403,'inputFingerprints: createCheckpointInputFingerprints','inputFingerprints: (globalThis.__lab15?.edge("fingerprints"),createCheckpointInputFingerprints');
  edit(1403,' }),',' })),');
  edit(1404,'producedRefs: {','producedRefs: (globalThis.__lab15?.edge("refs"),{');
  edit(1404,' },',' }),');
  edit(1408,'const actualValidation =',call('prepare')+'const actualValidation =');
  return lines.join('\n');
}
export async function bundle15(){
  const names=new Map(targets.map(f=>[resolve(f).replaceAll('\\','/'),f])),seen={};
  const built=await build({configFile:false,logLevel:'error',plugins:[{name:'lab15',enforce:'pre',transform(src,id){
    const f=names.get(id.replaceAll('\\','/'));if(!f)return;
    const code=transform15(src,f,'browser');seen[f]=sha(code);return {code,map:null};
  }}],build:{write:false,lib:{entry:resolve('trial10.mjs'),formats:['es'],fileName:()=>'lab.js'},rolldownOptions:{output:{codeSplitting:false}}}});
  assert.equal(Object.keys(seen).length,targets.length);
  const js=[built].flat()[0].output[0].code;
  return {js,seen,hash:sha(js)};
}
