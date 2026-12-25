// Offline synthetic generations only. No host paths, TT sync or live store.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {API_BASE,NAMESPACE} from '../../src/constants.js';
import {DATA,EXPIRY,pagedStore,entriesOf,isPage} from '../../src/tt-pages.js';
import {A,context,device,graph} from './fixture.mjs';
export const coll='chat-'+A;
const json=JSON.stringify;
export const hash=x=>createHash('sha256').update(x).digest('hex');
const key=s=>'r-'+hash(s);
export const table=key(json([NAMESPACE,coll]));
const trashURL=API_BASE+'/v1/trash/'+NAMESPACE;
const byKey=([a],[b])=>a.localeCompare(b);
export const serialize=w=>json({v:9,kind:w.kind,chat:w.raw.chat,meta:w.raw.chatMetadata,name:w.raw.chatId,
  files:[...w.files].sort(byKey)});
export function reopen(payload){
  const {v,kind,chat,meta,name,files}=JSON.parse(payload);
  assert.ok(v===9&&['old','new'].includes(kind)&&meta.qianqianjie.chatId===A);
  const raw=context(A,name,chat);raw.chatMetadata=meta;
  const world={kind,raw,files:new Map(files)};
  assert.equal(world.files.size,files.length,'duplicate paths');
  return world;
}
export const instance=w=>w.kind==='old'?device(false,w.files):device('split',w.files,'runsHot');
export const duplicate=w=>reopen(serialize(w));
function marker(file){
  const value=JSON.parse(readFileSync(file,'utf8'));
  assert.equal(hash(json(value.item)),value.check,'damaged switch marker');
  return value.item;
}
function write(file,data){writeFileSync(file,data,{flag:'wx',flush:true});}
function mark(file,item){write(file,json({item,check:hash(json(item))}));}
export function inventory(w){
  const head=w.files.get([DATA,table,key('v3-root')].join('/'));
  const root=JSON.parse(head.serialized).current;
  return {rootRevision:root.revision,generation:root.generationId,manifest:hash(serialize(w))};
}
export function fence(base,current){
  assert.ok(base.rootRevision===current.rootRevision&&base.generation===current.generation,'source revision changed');
  assert.equal(current.manifest,base.manifest,'source manifest changed');
}
export async function inspect(w){
  const {raw,files}=w,d=instance(w);
  const before=inventory(w);
  const g=await graph(d,raw);
  assert.equal(g.status,'ready');
  assert.equal(g.root.chatId,A);
  assert.equal(g.rootRevision,before.rootRevision);
  const records=new Map();
  for await(const row of d.client.iterRecords(coll)){
    assert.ok(!records.has(row.recordId)&&row.revision>=1&&row.generationId,'invalid record revision');
    records.set(row.recordId,row);
  }
  const r=await d.transport(trashURL,{method:'GET'});
  assert.ok(r.ok,'trash listing failed');
  const trash=await r.json();
  assert.equal(trash.length,1,'expected synthetic trash entry');
  const expiry=pagedStore(d.native), loc={namespace:EXPIRY,table:key(NAMESPACE)};
  const index=await expiry.listKeys(loc);
  assert.equal(index.length,trash.length,'expiry coverage');
  for(const [p,v] of files){
    const [namespace,t,k]=p.split('/');
    if(namespace===DATA)assert.equal(t,table,'incorrect final table');
    if(namespace===EXPIRY)assert.equal(t,loc.table,'incorrect expiry table');
    if(isPage(k))entriesOf({namespace,table:t,key:k},v);
  }
  for(const t of trash){
    const target=key(t.recordId),expiryKey=String(Date.parse(t.expiresAt)).padStart(16,'0')+'-'+key(table+':'+target);
    assert.equal(t.collection,coll);
    assert.ok(index.includes(expiryKey),'incorrect expiry lookup');
    assert.deepEqual(await expiry.tryGetJson({...loc,key:expiryKey}),{found:true,value:{table,key:target}});
    const copy=instance(duplicate(w));
    const restored=await copy.transport(trashURL+'/'+t.trashId+'/restore',{method:'POST'});
    assert.ok(restored.ok,'trash restore failed');
    const row=await copy.client.get(coll,t.recordId);
    assert.equal(row.generationId,t.generationId);
    assert.equal(row.revision,t.deletedRevision);
    assert.equal(row.data.id,t.recordId.slice('v3-floor-'.length));
    assert.deepEqual(await graph(copy.cold(),raw),g);
  }
  assert.equal(d.io.writes+d.io.deletes,0,'cold open modified data');
  assert.deepEqual(inventory(w),before);
  return {...before,files:files.size,records:records.size,graph:hash(json(g)),
    all:hash(json([...records].sort(byKey))),trash:hash(json(trash)),expiry:hash(json(index.sort())),
    texts:g.floorMemories.map(x=>x.summary.userText??null)};
}
export function equivalent(a,b){
  for(const k of ['rootRevision','generation','records','graph','all','trash','expiry','texts'])
    assert.deepEqual(a[k],b[k],k);
}
// Each immutable file captures an entire virtual directory. Store the real
// logical addresses in it. Renaming a table or splicing two images is invalid.
export function lab(path){
  mkdirSync(path);
  const file=name=>{
    assert.match(name,/^[a-z0-9-]+$/);
    return join(path,name+'.json');
  };
  const save=(name,w)=>{
    const data=serialize(w);
    write(file(name),data);
    return {name,hash:hash(data)};
  };
  const load=ref=>{
    const data=readFileSync(file(ref.name),'utf8');
    assert.equal(hash(data),ref.hash,'snapshot checksum');
    return reopen(data);
  };
  const selected=()=>{
    for(const m of ['rollback','updated','switch','initial']){
      if(existsSync(file(m)))return marker(file(m));
    }
    throw Error('no valid initial generation');
  };
  const open=()=>load(selected());
  const point=(name,ref)=>mark(file(name),ref);
  const publish=async(base,ref,expected)=>{
    const staged=load(ref);
    const inspected=await inspect(staged);
    equivalent(expected,inspected);
    fence(base,inventory(open()));
    point('switch',ref);
  };
  const rollback=async(old,saveNew)=>{
    const live=open(),active=inventory(live);
    assert.equal(live.kind,'new');
    const archived=await saveNew(live);
    const restored=old.open();
    assert.equal(restored.kind,'old');
    const original=await inspect(restored);
    const target=save('restored',restored);
    assert.deepEqual(await inspect(load(target)),original);
    fence(active,inventory(open()));
    point('rollback',target);
    return archived;
  };
  return {save,load,point,open,publish,rollback};
}
export async function backup(vault,name,w){
  const ref=vault.save(name,w);
  const proof=await inspect(w);
  const open=()=>vault.load(ref);
  assert.deepEqual(await inspect(open()),proof);
  return {ref,proof,open};
}
