// Patch only pinned lab sources in memory. No changes to the installed store.
import assert from 'node:assert/strict';
import {build} from 'vite';
import {resolve} from 'node:path';
import {sha} from './build11.mjs';
import {targets as previous,transform13} from './build13.mjs';
export const targets=[...previous,'schedule13.mjs'];
export function transform14(text,file,mode='test'){
  if(file==='schedule13.mjs'){
    assert.equal(sha(text),'8932f1e6ce91a6868c69fc87998e78991cdc58b42bbb46630709c0f5a7b640b8');
    return text+'\nexport {taskQueue as queue14};\n';
  }
  let src=transform13(text,file,mode);
  if(!file.endsWith('foundation-store.js'))return src;
  function replace(a,b){
    assert.equal(src.split(a).length,2,a);
    src=src.replace(a,()=>b);
  }
  replace('validateCommitGraph(current, root, operation, onProgress, guard13) {',
          'validateCommitGraph(current, root, operation, onProgress, guard13, signal14, revision14) {');
  replace('validateCommitGraph(current, safe, operation, onProgress, guard13);',
          'validateCommitGraph(current, safe, operation, onProgress, guard13, signal, expectedRevision);');
  replace('async function readGroup(values, loader) {',`async function readGroup(values, loader) {
      const kind=values===checkpoint.producedRefs.floors?'floors':values===checkpoint.producedRefs.floorMemories?'memories':null;
      if(kind&&gate14)return gate14.read(kind,values,loader,readConcurrency);`);
  // Baseline and treatment both record only completed positions. The extra
  // data in the timing harness is measured for bytes after reconcile returns.
  replace('try { results[index] = await loader(values[index]); }',
          'try { results[index] = await loader(values[index]); if(kind)meter14?.placed(kind,results[index]); }');
  replace('const settledGroups = await Promise.allSettled([',`
    const meter14=globalThis.__lab13?.assembly;
    const gate14=assembly14(guard13,operation,operationState,current,root,checkpoint,signal14,revision14);
    let settledGroups;
    try {
      settledGroups = await Promise.allSettled([`);
  const end="globalThis.__lab13?.mark?.('assembled');";
  replace(end,` } finally {gate14?.close();} `+end);
  const active='const activeFloors = activeFloorViews(floorResults.map(result => result.data), indexResults.map(result => result.data));';
  replace(active,'gate14?.verify(); '+active);
  return "import {assembly14} from '../../experiments/tt-cow/assembly14.mjs';\n"+src;
}
export async function bundle14(){
  const names=new Map(targets.map(f=>[resolve(f).replaceAll('\\','/'),f])),seen={};
  const built=await build({configFile:false,logLevel:'error',plugins:[{name:'lab14',enforce:'pre',transform(src,id){
    const f=names.get(id.replaceAll('\\','/'));if(!f)return;
    const code=transform14(src,f,'browser');seen[f]=sha(code);
    return {code,map:null};
  }}],build:{write:false,lib:{entry:resolve('trial10.mjs'),formats:['es'],fileName:()=>'lab.js'},rolldownOptions:{output:{codeSplitting:false}}}});
  assert.equal(Object.keys(seen).length,targets.length);
  const js=[built].flat()[0].output[0].code;return {js,seen,hash:sha(js)};
}
