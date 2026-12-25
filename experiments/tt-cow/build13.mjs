// Private Vite + Node overlay. Validate exact inputs before inserting test wiring.
import {readFileSync} from 'node:fs';
import {build} from 'vite';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {sha,transform11} from './build11.mjs';
const source=JSON.parse(readFileSync('measurements-round12.json')).sources;
const pins={...source,'../../src/v3/cse-schema.js':'8b269e9f7146dcd4a3c1830ec0705f720f8e9c06f6a040b8937d22bb4f257f54'};
export const targets=['../../src/v3/foundation-runtime.js','../../src/v3/foundation-domain.js',
  '../../src/v3/foundation-store.js','../../src/v3/foundation-schema.js','../../src/v3/cse-schema.js',
  '../../src/v3/memory-schema.js','../../src/identity.js','prefix11.mjs','trial10.mjs'];
// This helper is appended to the lab prefix module only. Reuse its bounded input
// witnesses, never its validation results. No new retained chat or second prefix.
const witnessCode=String.raw`
import {selectAssistantMessage as select13} from '../../src/v3/foundation-domain.js';
import {isStudioPendingOutput as pending13} from '../../src/v3/studio-message.js';
export function witness13(op,cache,id,chat,candidates,config){
  const count=chat?.length;
  if(!history.has(op)||!Number.isSafeInteger(count)||history.get(op).rows.length!==candidates.length)return null;
  return ()=>{
    const pass=history.get(op),o={chatId:id.chatId,sanitizerOptions:config()};
    if(chat.length!==count||!pass||pass.rows.length!==candidates.length||
       bypass(chat,cache,o)||pass.scope!==scope(o,cache,id))return false;
    let seq=0;
    for(let i=0;i<count;i++){
      const m=chat[i],selected=select13(m);
      if(!selected)continue;
      const row=pass.rows[seq],c=candidates[seq++];
      if(!row||!c||row.i!==i||row.raw!==selected.rawContent||row.mes!==m.mes||
         row.swipe!==selected.swipeId||row.selectedIndex!==selected.selectedSwipeIndex||
         row.excluded!==isMemoryExcludedMessage(m)||row.next!==witness(chat,i)||
         row.rawFingerprint!==c.rawFingerprint||row.canonicalFingerprint!==c.canonicalFingerprint||
         row.sanitizer!==c.sanitizerFingerprint||row.proof?.fingerprint!==c.stabilityProof?.fingerprint)return false;
      const marker=inspectMessageFloorAnchor(m,id.chatId);
      if(!['none','valid'].includes(marker.status)||row.floor!==(marker.anchor?.floorId??null))return false;
      const text=selected.rawContent.trim();
      const stable=!!row.next&&(text?text!=='...':row.excluded)&&!pending13(chat,i);
      if(stable!==!!row.proof)return false;
    }
    return seq===candidates.length;
  };
}
`;
export function transform13(text,f,mode='test'){
  assert.equal(sha(text),pins[f],f);
  if(f==='prefix11.mjs')return text+witnessCode;
  const src=transform11(text,f,mode);
  if(f.endsWith('foundation-domain.js')||f.endsWith('identity.js')||f==='trial10.mjs')return src;
  const lines=src.split('\n'),pos=n=>n-1+(src.startsWith('import {scan11 as')?1:0);
  function at(n,from,to){
    assert.ok(lines[pos(n)].includes(from),f+' '+n+' '+from);
    lines[pos(n)]=lines[pos(n)].replace(from,to);
  }
  function inject(n,s){lines[pos(n)]=s+' '+lines[pos(n)];}
  function child(n,validator){
    at(n,validator+'({',validator+'(bind13({');
    at(n,'});','},slice13));');
  }
  function map(n,kind,name,values,validator){
    const original=lines[pos(n)].trim();
    const call=values+'.map(';
    assert.ok(original.startsWith('const '+name+' = '+call)&&original.endsWith(');')&&original.includes(validator));
    const cb=original.slice(original.indexOf(call)+call.length,-2);
    at(n,'= '+call,"= slice13 ? await slices13(slice13,'"+kind+"',"+values+","+cb+") : "+call);
  }
  if(f.endsWith('foundation-runtime.js')){
    inject(1408,'const guard13=targetRecoveryLeaf?null:pin13({operation,current,active:()=>activeOperation,capture,snapshot,checkpoint:checkpointCandidate,cache:()=>cache,config:sanitizerOptions,statusError,candidates});');
    at(1408,'await validatePreparedFoundation({',"await validate13('prepare',guard13,validatePreparedFoundation,{");
    inject(1447,'const guardCommit13=guard13?.afterRescan(beforeCommit.candidates)??null;');
    at(1447,'await validateCseGraph({',"await validate13('pre',guardCommit13,validateCseGraph,{");
    at(1448,'?? 0, { signal:', '?? 0, bind13({ signal:');
    at(1449,'} });','} },guardCommit13));');
    inject(1343,"globalThis.__lab13?.mark?.('rebind');");
    inject(1360,"globalThis.__lab13?.mark?.('rebound');");
    inject(1497,"globalThis.__lab13?.mark?.('afterScan');");
  }else if(f.endsWith('foundation-store.js')){
    at(560,'operation, onProgress) {','operation, onProgress, guard13) {');
    inject(650,'const guard13=take13(arguments[2]);');
    at(655,'current, safe, operation, onProgress);','current, safe, operation, onProgress, guard13);');
    inject(589,"globalThis.__lab13?.mark?.('assemble');");
    inject(611,"globalThis.__lab13?.mark?.('assembled');");
    at(623,'await validateCseGraph({',"await validate13('store',guard13,validateCseGraph,{");
    inject(660,"beforeRoot13(guard13,operationState,operation,signal,safe,expectedRevision);globalThis.__lab13?.mark?.('cas');");
  }else if(f.endsWith('memory-schema.js')){
    inject(477,'const slice13=take13(arguments[0]);');
    map(478,'memories','safeMemories','floorMemories','validateFloorMemory');
    map(479,'entities','safeEntities','entities','validateEntityRecord');
    child(481,'validateFoundationGraph');
  }else if(f.endsWith('cse-schema.js')){
    inject(231,'const slice13=take13(arguments[0]);');
    child(231,'validateMemoryGraph');
    map(234,'deltas','deltas','stateDeltas','validateStateDeltaRecord');
    map(235,'states','states','currentStates','validateCurrentStateRecord');
  }else if(f.endsWith('foundation-schema.js')){
    inject(302,'const slice13=take13(arguments[0]);');
    at(306,'= await Promise.all(', "= slice13 ? await slices13(slice13,'floors',floors,floor=>validateFoundationFloorContent(floor,{expectedChatId:chatId})) : await Promise.all(");
    map(307,'indexes','safeIndexes','indexes','validateFoundationIndex');
  }
  return "import {pin13,bind13,take13,validate13,slices13,beforeRoot13} from '../../experiments/tt-cow/schedule13.mjs';\n"+lines.join('\n');
}
export async function bundle13(){
  const names=new Map(targets.map(f=>[resolve(f).replaceAll('\\','/'),f])),seen={};
  const built=await build({configFile:false,logLevel:'error',plugins:[{name:'lab13',enforce:'pre',transform(src,id){
    const f=names.get(id.replaceAll('\\','/'));if(!f)return;
    const code=transform13(src,f,'browser');seen[f]=sha(code);
    return {code,map:null};
  }}],build:{write:false,lib:{entry:resolve('trial10.mjs'),formats:['es'],fileName:()=>'lab.js'},rolldownOptions:{output:{codeSplitting:false}}}});
  assert.equal(Object.keys(seen).length,targets.length);
  const js=[built].flat()[0].output[0].code;return {js,seen,hash:sha(js)};
}
