// Offline simulation of one chat in an isolated extension store. The selector
// is a storage-generation pointer, never a replacement for the V3 root.
// A complete second table deliberately models the expensive coexistence case.
import { sha256 } from '../../src/identity.js';
import { DATA, sizeOf } from '../../src/tt-pages.js';
import { NAMESPACE } from '../../src/constants.js';
import { device, graph } from './fixture.mjs';
import { prepareImage } from './compact.mjs';
import { check } from './operations.mjs';
async function imageId(files) {
  const sums=[];
  for(const [key,value] of files) sums.push([key,await sha256(JSON.stringify(value))]);
  sums.sort(([a],[b])=>a<b?-1:a>b?1:0);
  return sha256(JSON.stringify(sums));
}
import { request, snapshot } from './sync.mjs';

export async function tablePrefix(id) {
  return DATA + '/r-' + await sha256(JSON.stringify([NAMESPACE, 'chat-' + id])) + '/';
}
export async function migrate(original,raw) {
  const id=raw.chatMetadata.qianqianjie.chatId;
  const prefix=await tablePrefix(id);
  const other=DATA+'/r-'+await sha256('stage/'+id)+'/';
  const selector=DATA+'/switch/r-'+await sha256(id);
  const old=new Map([...original].filter(([key])=>key.startsWith(prefix)));
  check(old.size===original.size,'expected a single synthetic table');
  const baseline=await imageId(old);
  const converted=(await prepareImage(old,raw,'split')).files;
  const digest=await imageId(converted);
  const disk=new Map(old);
  const beforeMarker=new Map();
  const current=()=>new Map([...disk].filter(([key])=>key.startsWith(prefix)));
  const candidate=()=>new Map([...disk].filter(([key])=>key.startsWith(other))
    .map(([key,value])=>[prefix+key.slice(other.length),value]));
  for(const [key,value] of converted) {
    check(key.startsWith(prefix));
    disk.set(other+key.slice(prefix.length),value);
    if(beforeMarker.size===0)for(const pair of disk)beforeMarker.set(...pair);
  }
  const staged=new Map(disk);
  check(await imageId(current())===baseline && await imageId(candidate())===digest);
  const readback=await graph(device('split',candidate()),raw);
  check(readback.status==='ready');
  disk.set(selector,{id,baseline,digest});
  const published=new Map(disk);
  for(const key of old.keys())disk.delete(key);
  disk.set(selector,{id,baseline,digest,retired:true});
  return {prefix,other,selector,old,converted,beforeMarker,staged,published,clean:disk};
}

// Cold start of the migration fixture. Reject changed pages; never repair by
// copying stale files or creating an empty graph. Active editing is suspended.
export async function restart(files,raw) {
  const id=raw.chatMetadata.qianqianjie.chatId;
  const prefix=await tablePrefix(id);
  const other=DATA+'/r-'+await sha256('stage/'+id)+'/';
  const selector=DATA+'/switch/r-'+await sha256(id);
  const select=files.get(selector);
  const old=new Map([...files].filter(([key])=>key.startsWith(prefix)));
  let active=old;
  if(files.has(selector)) {
    check(select?.id===id,'bad selector');
    if(old.size)check(!select.retired && await imageId(old)===select.baseline,'old peer conflict');
    active=new Map([...files].filter(([key])=>key.startsWith(other))
      .map(([key,value])=>[prefix+key.slice(other.length),value]));
    check(await imageId(active)===select.digest,'restore required');
  }
  const result=await graph(device(Boolean(select) && 'split',active),raw);
  check(result.status==='ready','restore required');
  return {version:select?'new':'old',result};
}

export function threshold(images,raw) {
  const limit=32*1024*1024;
  const plan=(files,side)=>request(snapshot(files,[raw]),side);
  const entry={path:'_tauritavern/extension-store/other/kv/r-'+'a'.repeat(64)+'/r-'+'0'.repeat(64)+'.json',
    size_bytes:256,modified_ms:1797984000000};
  const cost=sizeOf(entry)+1;
  const count=Math.floor((limit-sizeOf(plan(images.old,'pull')))/cost);
  // All filler entries have the same byte length and different paths. Verify
  // actual JSON encoding rather than extrapolating only from a path count.
  const out=[];
  for(const extra of [0,1,Math.ceil(1.8*1024*1024/cost)]) {
    const sizes={};
    for(const key of ['old','published','clean']) {
      const pull=plan(images[key],'pull'),push=plan(images[key],'push');
      const entries=pull.target_manifest.entries;
      for(let i=0;i<count+extra;i++)entries.push({...entry,path:entry.path.slice(0,-69)+i.toString(16).padStart(64,'0')+'.json'});
      push.source_manifest.entries=entries;
      sizes[key]=sizeOf(pull);
      check(sizeOf(push)===sizes[key]);
    }
    check((sizes.old>limit)===Boolean(extra) && sizes.published>limit && (extra>1 ? sizes.clean>limit : sizes.clean<limit),'threshold');
    out.push({filler:count+extra,limit,...sizes});
  }
  return out;
}
