// Simulated offline preflight for one isolated chat. Not a TT sync callback.
// Keep independently restorable, immutable serialized snapshots for both sides.
// A deletion is an explicit absence. A leftover page is not proof of resurrection.
import {snapshot} from './sync.mjs';
import {imageId} from './reconcile.mjs';
import {context,device,graph} from './fixture.mjs';
import {check} from './operations.mjs';
import {sha256} from '../../src/identity.js';

async function freeze(world) {
  if(!world)return null;
  const {files,raw}=world;
  const serialized=JSON.stringify({files:[...files],id:raw.chatMetadata.qianqianjie.chatId,
    name:raw.chatId,chat:raw.chat,meta:raw.chatMetadata});
  return {serialized,hash:await sha256(serialized),state:await imageId(snapshot(files,[raw]))};
}
export async function restoreCopy(copy,mode) {
  check(copy && await sha256(copy.serialized)===copy.hash,'invalid recovery copy');
  const {files,id,name,chat,meta}=JSON.parse(copy.serialized);
  const raw=context(id,name,chat);
  raw.chatMetadata=meta;
  const d=device('split',new Map(files),mode);
  check(await imageId(snapshot(d.files,[raw]))===copy.state,'changed recovery data');
  const g=await graph(d,raw);
  check(g.status==='ready'&&g.root.chatId===id,'incomplete recovery');
  return {raw,files:d.files,g};
}
export async function review(base,left,right,mode) {
  const versions=await Promise.all([base,left,right].map(freeze));
  const [b,l,r]=versions.map(v=>v?.state);
  const reason=!b||!l||!r?'deletion':l!==r&&l!==b&&r!==b?'diverged':'unchanged-or-one-sided';
  for(const copy of versions)if(copy)await restoreCopy(copy,mode);
  return {reason,versions};
}
