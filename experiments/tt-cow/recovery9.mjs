import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {A,device,seed,graph,runtime,uuid} from './fixture.mjs';
import {prepareImage} from './compact.mjs';
import {edit} from './operations.mjs';
import {simulateSelection} from './measure.mjs';
import {EXPIRY} from '../../src/tt-pages.js';
import {lab,backup,coll,inspect,equivalent,instance,inventory,duplicate,hash,table,fence,serialize} from './vault9.mjs';

const [output]=process.argv.slice(2);
const root=process.env.TT_FIXTURE_ROOT;
const fixture='chat/TT-QA-024楼.jsonl',input=readFileSync(join(root,fixture));
assert.ok(readFileSync(join(root,'SHA256SUMS.txt'),'utf8').includes(hash(input)+'  '+fixture));
const [header,...messages]=input.toString('utf8').trim().split(/\r?\n/).map(JSON.parse);
assert.ok(header.character_name.startsWith('TT-QA-')&&messages.length===24);
mkdirSync(output);
const vault=lab(join(output,'outside-sync'));
const report={cases:[],guards:[],sides:{},firstPhysical:[],divergence:[]};
const done=()=>writeFileSync(join(output,'results.json'),JSON.stringify(report,null,2)+'\n');
const reject=async(name,fn,re)=>{
  await assert.rejects(async()=>fn(),re);
  report.guards.push(name);
};
simulateSelection('Windows');
const productionMock=device(false),raw=await seed(productionMock,12,{messages});
const common={kind:'old',raw,files:productionMock.files};
const initial=await graph(productionMock.cold(),raw);
const orphan={...initial.floors[0],id:uuid(991111)};
const id='v3-floor-'+orphan.id;
await productionMock.client.put(coll,id,orphan,0);
await productionMock.client.put(coll,id,orphan,1);
await productionMock.client.remove(coll,id,2);
const base=await backup(vault,'common',common);
const sources={},completed={};
async function stage(w){
  const temp=await prepareImage(w.files,w.raw,'split');
  const next={kind:'new',raw:w.raw,files:temp.files};
  const before=await inspect(w),after=await inspect(next);
  assert.notEqual(before.manifest,after.manifest);
  assert.ok([...next.files.keys()].some(k=>k.includes('/g-')));
  equivalent(before,after);
  return next;
}
async function update(w,seq,text){
  const next=duplicate(w),d=instance(next);
  await edit(d,next.raw,seq,text);
  const proof=await inspect(next);
  assert.equal(proof.texts[seq],text);
  assert.equal(proof.rootRevision,inventory(w).rootRevision+1);
  return next;
}
for(const [i,side] of ['Android','Windows'].entries()){
  simulateSelection(side);
  const w=await update(base.open(),i,side+' 离线独有修订');
  const pre=await backup(vault,side.toLowerCase()+'-before',w);
  sources[side]=pre;
  const next=await stage(w),newProof=await inspect(next);
  report.sides[side]={before:pre.proof,after:newProof};
  console.log(side,'preflight',pre.proof.records,newProof.records,pre.proof.files,newProof.files);
  // Also capture the first individual setJson of an edit, before root CAS.
  // This is a separate cut from a fully confirmed first new revision.
  const micro=lab(join(output,side.toLowerCase()+'-physical'));
  micro.point('initial',micro.save('source',pre.open()));
  await micro.publish(inventory(w),micro.save('candidate',next),pre.proof);
  const live=micro.open(),client=instance(live),save=client.native.setJson;
  let first;
  client.native.setJson=async o=>{
    await save(o);
    first??=micro.save('one-key',live);
  };
  await edit(client,live.raw,i+6,side+' 单键中断演练');
  micro.point('updated',first);
  const cut=await inspect(micro.open());
  assert.equal(cut.graph,newProof.graph);
  assert.equal(cut.rootRevision,newProof.rootRevision);
  assert.notEqual(cut.manifest,newProof.manifest);
  const partial=await micro.rollback(pre,world=>backup(vault,side.toLowerCase()+'-partial',world));
  assert.deepEqual(await inspect(partial.open()),cut);
  assert.deepEqual(await inspect(micro.open()),pre.proof);
  report.firstPhysical.push({side,root:cut.rootRevision,retained:partial.ref.hash,records:cut.records});
  for(const checkpoint of ['half','verified','switched','first-write']){
    const name=side.toLowerCase()+'-'+checkpoint;
    const dir=lab(join(output,name));
    const before=inventory(w);
    dir.point('initial',dir.save('source',pre.open()));
    let expected=pre.proof,post;
    if(checkpoint==='half'){
      const half=duplicate(next);
      half.files=new Map([...half.files].slice(0,Math.ceil(half.files.size/2)));
      const partial=dir.save('partial',half);
      assert.ok(dir.load(partial).files.size<next.files.size);
    }else{
      const candidate=dir.save('candidate',next);
      equivalent(pre.proof,await inspect(dir.load(candidate)));
      if(checkpoint!=='verified'){
        await dir.publish(before,candidate,pre.proof);
        expected=newProof;
      }
      if(checkpoint==='first-write'){
        post=await update(dir.open(),i+3,side+' 首次提交的新修订');
        const changed=dir.save('committed',post);
        dir.point('updated',changed);
        expected=await inspect(post);
      }
    }
    // Rehydrate a brand new device strictly through the on-disk marker.
    const active=dir.open(),opened=await inspect(active);
    assert.deepEqual(opened,expected);
    assert.equal(opened.texts[i],side+' 离线独有修订');
    const item={side,checkpoint,selected:active.kind,root:opened.rootRevision,graph:opened.graph};
    if(active.kind==='new'){
      if(post){
        await reject(name+'-backup-failure',()=>dir.rollback(pre,async()=>{throw Error('backup failed');}),/backup failed/);
        assert.deepEqual(await inspect(dir.open()),expected);
      }
      const archived=await dir.rollback(pre,live=>backup(vault,name+'-retained',live));
      assert.deepEqual(await inspect(dir.open()),pre.proof);
      assert.deepEqual(await inspect(archived.open()),expected);
      item.rollback=inventory(dir.open()).rootRevision;
      if(post){
        assert.equal((await inspect(archived.open())).texts[i+3],side+' 首次提交的新修订');
        completed[side]=archived;
        item.newRevisionPreserved=true;
      }
    }
    report.cases.push(item);done();
    console.log(side,checkpoint,item.selected,item.root,item.rollback??'-');
  }
}
for(const side of Object.keys(sources)){
  const before=await inspect(sources[side].open());
  const after=await inspect(completed[side].open());
  assert.equal(after.texts.filter(Boolean).length,2);
  assert.equal(before.texts.filter(Boolean).length,1);
  assert.equal(after.rootRevision,before.rootRevision+1);
}
assert.notEqual(completed.Android.proof.graph,completed.Windows.proof.graph);

// Fail closed on source changes, misplaced addresses and incomplete backups.
const original=sources.Windows.open(),before=inventory(original);
const candidate=await stage(original);
const writer=instance(duplicate(original)),current=await writer.client.get(coll,'v3-root');
await writer.client.put(coll,'v3-root',current.data,current.revision);
const advanced={...original,files:writer.files};
await reject('source-version',()=>fence(before,inventory(advanced)),/revision changed/);
const extra=duplicate(original);
await instance(extra).client.put(coll,'v3-floor-'+uuid(991112),{...orphan,id:uuid(991112)},0);
await reject('source-manifest',()=>fence(before,inventory(extra)),/manifest changed/);
const misplaced=duplicate(candidate);
const path=[...misplaced.files.keys()].find(k=>k.includes('/g-'));
const body=misplaced.files.get(path);
misplaced.files.delete(path);
misplaced.files.set(path.replace(table,'r-'+'0'.repeat(64)),body);
await reject('table-renamed',()=>inspect(misplaced),/./);
const expired=duplicate(candidate);
const idx=[...expired.files.keys()].find(k=>k.startsWith(EXPIRY+'/'));
assert.ok(idx);
expired.files.delete(idx);
await reject('expiry-index-missing',()=>inspect(expired),/expiry coverage/);
const damaged={...sources.Android.ref,hash:'0'.repeat(64)};
await reject('snapshot-digest',()=>vault.load(damaged),/snapshot checksum/);
const denied=lab(join(output,'denied'));
denied.point('initial',denied.save('source',original));
const broken=denied.save('broken',expired);
await reject('corrupt-candidate',()=>denied.publish(before,broken,sources.Windows.proof),/expiry coverage/);
assert.deepEqual(inventory(denied.open()),before);
// Exercise concurrent edits issued against a common ancestor. Both end
// points retain the same record IDs even when the page addresses diverge.
const shared=await stage(base.open());
async function diverge(source,seq,text,stamp){
  const w=duplicate(source),d=instance(w);
  const g=await graph(d.cold(),w.raw);
  const id='v3-floor-memory-'+g.floorMemories[seq].id;
  const {data,revision}=await d.client.get(coll,id);
  data.summary.userText=text;
  await d.client.put(coll,id,data,revision);
  const touched=[...w.files].filter(([k,v])=>JSON.stringify(v)!==JSON.stringify(source.files.get(k)));
  assert.equal(touched.length,1);
  const {store}=runtime(d,w.raw);
  const result=await store.commitRoot({...g.root,updatedAt:stamp},g.rootRevision);
  assert.equal(result.status,'saved');
  assert.equal((await inspect(w)).texts[seq],text);
  return {world:w,page:touched[0][0]};
}
for(const layout of ['same-page','one-switched']){
  simulateSelection('Android');
  const a=await diverge(shared,1,'甲的修订','2026-12-24T10:00:00.000Z');
  simulateSelection('Windows');
  const b=await diverge(layout==='same-page'?shared:base.open(),2,'乙的修订','2026-12-24T11:00:00.000Z');
  assert.equal(a.page===b.page,layout==='same-page');
  const pa=await backup(vault,layout+'-a',a.world),pb=await backup(vault,layout+'-b',b.world);
  assert.notEqual(pa.proof.graph,pb.proof.graph);
  assert.equal(pa.proof.rootRevision,pb.proof.rootRevision);
  const left=await inspect(pa.open()),right=await inspect(pb.open());
  assert.equal(left.texts[1],'甲的修订');assert.equal(right.texts[2],'乙的修订');
  assert.notEqual(left.texts[2],'乙的修订');assert.notEqual(right.texts[1],'甲的修订');
  if(layout==='same-page'){
    const blind=pa.open();
    blind.files.set(a.page,pb.open().files.get(b.page));
    const lost=await inspect(blind);
    assert.notEqual(lost.texts[1],'甲的修订');
    assert.equal(lost.texts[2],'乙的修订');
  }
  report.divergence.push({layout,decision:'preserve-both',left:pa.ref.hash,right:pb.ref.hash,
    sameRevision:left.rootRevision,blindLostFirst:layout==='same-page'?true:null});
}
assert.equal(hash(serialize(base.open())),base.ref.hash);
report.complete=true;done();
console.log('verified',report.cases.length,'interruptions',report.guards.length,'guards');
