// Fresh-process recovery audit. Only reads the explicitly named synthetic run.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {hash,inspect,reopen} from './vault9.mjs';
import {simulateSelection} from './measure.mjs';
const [path]=process.argv.slice(2);
const read=(dir,file)=>readFileSync(join(path,dir,file+'.json'),'utf8');
const report=JSON.parse(read('','results'));
assert.ok(report.complete&&report.cases.length===8&&report.firstPhysical.length===2);
const results=[];
async function verify(dir,ref,side,stage){
  assert.match(ref.name,/^[a-z0-9-]+$/);
  const text=read(dir,ref.name);
  assert.equal(hash(text),ref.hash,'archive checksum');
  const w=reopen(text),proof=await inspect(w);
  assert.equal(proof.manifest,ref.hash);
  results.push({dir,name:ref.name,side,stage,kind:w.kind,hash:proof.manifest,graph:proof.graph,
    root:proof.rootRevision,records:proof.records,files:proof.files});
  return proof;
}
async function pointer(dir,step,side){
  const point=JSON.parse(read(dir,step));
  assert.equal(point.check,hash(JSON.stringify(point.item)));
  return verify(dir,point.item,side,step);
}
for(const [i,side] of ['Android','Windows'].entries()){
  simulateSelection(side);
  const p=side.toLowerCase(),{before,after}=report.sides[side];
  const old=await verify('outside-sync',{name:p+'-before',hash:before.manifest},side,'backup');
  assert.deepEqual(old,before);
  assert.equal(old.texts[i],side+' 离线独有修订');
  for(const cut of report.cases.filter(r=>r.side===side)){
    const dir=p+'-'+cut.checkpoint;
    const active=cut.checkpoint==='first-write'?'updated':cut.selected==='new'?'switch':'initial';
    const candidate=await pointer(dir,active,side);
    assert.equal(candidate.graph,cut.graph);
    assert.equal(candidate.rootRevision,cut.root);
    if(active==='initial')assert.deepEqual(candidate,before);
    else{
      assert.deepEqual(await pointer(dir,'rollback',side),before);
      assert.deepEqual(await verify('outside-sync',{name:dir+'-retained',hash:candidate.manifest},side,'retained'),candidate);
      if(active==='updated')assert.equal(candidate.texts[i+3],side+' 首次提交的新修订');
      else assert.deepEqual(candidate,after);
    }
  }
  const cut=report.firstPhysical.find(x=>x.side===side);
  const saved=await verify('outside-sync',{name:p+'-partial',hash:cut.retained},side,'partial');
  assert.equal(saved.graph,after.graph);
  assert.deepEqual(await pointer(p+'-physical','rollback',side),before);
  for(const conflict of report.divergence){
    const key=i===0?'left':'right';
    const recovered=await verify('outside-sync',{name:conflict.layout+(i===0?'-a':'-b'),hash:conflict[key]},side,'diverged');
    assert.equal(recovered.texts[i+1],i===0?'甲的修订':'乙的修订');
    assert.equal(recovered.rootRevision,conflict.sameRevision);
  }
}
console.log(JSON.stringify({verified:results.length,results}));
