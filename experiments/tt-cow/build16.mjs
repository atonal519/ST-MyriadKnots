// Preserve the pinned R15 timing overlay and edit only the in-memory runtime.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {build} from 'vite';
import {transform15,targets} from './build15.mjs';
import {sha} from './build11.mjs';
export {targets};
const reference=JSON.parse(readFileSync('measurements-round15.json'));
export function transform16(text,f,mode='test'){
  const src=transform15(text,f,mode);
  if(mode==='browser')assert.equal(sha(src),reference.archives.full.changed[f],f);
  if(!f.endsWith('foundation-runtime.js'))return src;
  const lines=src.split('\n');
  const before=(n,s)=>{lines[n+1]=s+' '+lines[n+1];};
  const after=(n,s)=>{lines[n+1]+=' '+s;};
  function edit(n,from,to){
    assert.equal(lines[n+1].split(from).length,2,n+' '+from);
    lines[n+1]=lines[n+1].replace(from,()=>to);
  }
  before(400,'remember16(host,captured.host);');
  // Retain call-specific results only until the post-timing comparison.
  after(1561,"globalThis.__lab15?.binding?.(loaded.floors,candidates,candidateBindings);");
  after(541,"globalThis.__lab15?.binding?.(floors,candidates,bindings);");
  after(1275,"globalThis.__lab15?.binding?.(existing,stableCandidates,bindings);");
  before(1343,`const gate16=guard16({operation,active:()=>activeOperation,epoch:()=>sessionEpoch,enabled,capture,cache:()=>cache,
    store,sameCachedRoot,statusError,snapshot,candidates,config:sanitizerOptions,total:usedFloorIds.size,targetRecoveryLeaf});
    let completed16=0;`);
  before(1344,"try { gate16?.before();");
  // Each path finishes its native push first. New records never enter the budget.
  const count='if(gate16&&++completed16<gate16.total&&completed16%gate16.limit===0)await gate16.pause(completed16,index+1);';
  for(const n of [1346,1355])edit(n,'floors.push(prior); continue;','floors.push(prior); '+count+' continue;');
  after(1358,count);
  edit(1360,"globalThis.__lab15?.edge('afterLoop');","globalThis.__lab15?.edge('afterLoop');if(gate16)await gate16.finish(completed16);}finally{gate16?.close();}");
  // R15's observer must be visible just after the guarded loop's finally block.
  edit(1360,'probe15?.keep(','globalThis.__lab15?.keep(');
  return "import {guard16,remember16} from '../../experiments/tt-cow/guard16.mjs';\n"+lines.join('\n');
}
export async function bundle16(){
  const names=new Map(targets.map(f=>[resolve(f).replaceAll('\\','/'),f])),seen={};
  const built=await build({configFile:false,logLevel:'error',plugins:[{name:'lab16',enforce:'pre',transform(src,id){
    const f=names.get(id.replaceAll('\\','/'));if(!f)return;
    const code=transform16(src,f,'browser');seen[f]=sha(code);return {code,map:null};
  }}],build:{write:false,lib:{entry:resolve('trial10.mjs'),formats:['es'],fileName:()=>'lab.js'},rolldownOptions:{output:{codeSplitting:false}}}});
  assert.equal(Object.keys(seen).length,targets.length);
  const js=[built].flat()[0].output[0].code;
  return {js,seen,hash:sha(js)};
}
