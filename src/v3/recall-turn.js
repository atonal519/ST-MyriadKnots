// A swipe asks about the selected turn, never the state after its reply.
// Persist only positions, eligibility bits and a digest in the signed receipt.
import { sha256 } from '../identity.js';
import { stableJson } from '../memory-transfer-json.js';
import { isMemoryExcludedMessage } from './memory-exclusion.js';
import { AUTO_HIDE_MARKER_KEY, ownsAutoHideMarker } from './auto-hide.js';

function ordinaryMessage(m) {
  return typeof m?.is_user==='boolean' && !m.extra?.type && !m.is_hidden && !m.hidden;
}

function inputAt(m, index, autoHidden=false) {
  return m && [index,!!m.is_user,!!m.is_system && !autoHidden,!!m.is_hidden,!!m.hidden,
    isMemoryExcludedMessage(m),m.mes,m.swipe_id,m.swipes?.[m.swipe_id ?? 0]];
}

function material(rows, inputs, settings, annual, context, limit) {
  return sha256(stableJson([rows,inputs,settings,annual,context,limit]));
}

export function turnRecorder(stored, acceptedSlots, projection, reachable, settings, annual) {
  // Retain only potential time references, not the body or a cloned archive.
  const refs=new Map(), floors=new Map();
  const wanted=new Set([...projection.reminders,...Object.values(projection.corrections)].map(row=>row.itemId));
  if(!wanted.size) return;
  // Follow the actual replay decision, including partially accepted groups.
  for(const id of wanted){
    const index=acceptedSlots.get(id);
    if(index===undefined)continue;
    const batch=stored.batches[index];
    refs.set(id,{index,batch});
    floors.set(batch.cutoffFloorId,null);
    for(const d of batch.dependencies??[])floors.set(d.floorId,null);
  }
  if(!refs.size)return;
  for(const body of reachable.bodyFloors)if(floors.has(body.floorId))floors.set(body.floorId,body.hostLocator.messageIndex);
  const count=stored.head.batchIds.length;
  return async (receipt,host,context,limit)=>{
    const {reminders,corrections}=receipt.timeDependencies, index=receipt.userMessageIndex;
    const selected=new Map(), positions=new Set();
    for(const row of [...reminders,...corrections]){
      if(row.itemId.startsWith('annual:'))continue;
      const ref=refs.get(row.itemId);
      if(!ref)return;
      selected.set(ref.index,ref.batch);
      for(const id of [ref.batch.cutoffFloorId,...(ref.batch.dependencies??[]).map(d=>d.floorId)]){
        const pos=floors.get(id);
        if(Number.isSafeInteger(pos)&&pos>=0&&pos<index)positions.add(pos);
      }
    }
    if(!selected.size||selected.size>128)return;
    if(index>0)positions.add(index-1);
    for(const i of [...positions])if(host.chat[i-1]?.is_user)positions.add(i-1);
    if(positions.size>512)return;
    const messages=[...positions], slots=[...selected.keys()];
    // One bit per referenced position. Never infer original visibility from
    // a later marker, which can also survive an earlier hide/unhide cycle.
    let visible='';
    const inputs=messages.map(i=>{
      const m=host.chat[i];
      visible+=ordinaryMessage(m) && !m.is_system && !Object.hasOwn(m.extra??{},AUTO_HIDE_MARKER_KEY) ? '1':'0';
      return inputAt(m,i);
    });
    const digest=await material([...selected.values()],inputs,settings,annual,context,limit);
    return {count,slots,messages,visible,digest};
  };
}


function automatic(batch,run,head){
  if(batch.manualEdit || batch.currentReview || batch.status || batch.itemErrors
    || batch.changes?.some(c=>c.manualFields?.length))return 'material';
  if(run){
    if(run.manual||run.currentReview)return 'review';
    if(!['empty','completed'].includes(run.status))return 'partial';
    if(batch.signature!==head.lastAttemptSignature || batch.cutoffFloorId!==run.cutoffFloorId
      || batch.cutoffAssistantSeq!==run.cutoffAssistantSeq)return 'signature';
    if((run.status==='completed')!==!!batch.changes?.length)return 'completed';
  }
  if(!batch.signature || !Array.isArray(batch.changes) || batch.resolvedItemIds?.length!==batch.changes.length)return 'completed';
  const changed=new Set(batch.resolvedItemIds);
  if(batch.changes.some(c=>!c?.id || !changed.delete(c.id)))return 'completed';
  const key=d=>JSON.stringify([d.floorId,d.canonicalFingerprint,d.timeSourceFingerprint,d.userInputFingerprint]);
  const dependencies=new Set(batch.dependencies?.map(key));
  if(!batch.bodyReads?.length || batch.bodyReads.some(b=>!dependencies.has(key(b))))return 'body';
  return null;
}

export async function checkTurn(store, chatId, turn, host, settings, annual, check, previous){
  const {saved,context,limit,index,revision}=turn;
  // A previous match can predict addresses only. Resolve actual slots and
  // the entire tail from the fresh directory below, even at equal revisions.
  const head=await store.readFailureHead(chatId,turn.signal,previous?.referenceIds);
  if(!head || check.cancelled() || head.revision<revision)return null;
  const {batchIds:ids,lastRun}=head.head;
  const finish=(matched,why)=>({matched,why,revision:head.revision,ids});
  if(!saved || !/^[a-f0-9]{64}$/.test(saved.digest) || !Number.isSafeInteger(saved.count) || saved.count<1
    || !Array.isArray(saved.slots)||!saved.slots.length||saved.slots.length>128
    || !Array.isArray(saved.messages)||saved.messages.length>512
    || !saved.messages.every(i=>Number.isSafeInteger(i)&&i>=0&&i<index)
    || !saved.slots.every(i=>Number.isSafeInteger(i)&&i>=0&&i<saved.count)
    || ids.length<saved.count || head.head.pendingDeletionRecords?.length)return finish(false,'directory');
  const added=ids.length-saved.count;
  if(added && (!lastRun||head.revision===revision))return finish(false,'noRun');
  const keys=saved.slots.map(slot=>({slot,id:ids[slot]})).concat(ids.slice(saved.count).map((id,i)=>({slot:saved.count+i,id})));
  const rows=await store.readReferences(chatId,head,keys,check);
  if(!rows||check.cancelled())return null;
  for(let i=saved.slots.length;i<rows.length;i++){
    const issue=automatic(rows[i],i===rows.length-1?lastRun:null,head.head);
    if(issue)return finish(false,issue);
  }
  // Only undo our own visible -> hidden transition in this comparison.
  // Leave the host and the live commit guard untouched. Legacy receipts
  // have no visibility evidence and retain the original exact comparison.
  const visible=saved.visible;
  const canRestore=typeof visible==='string' && visible.length===saved.messages.length && /^[01]+$/.test(visible);
  const inputs=saved.messages.map((i,slot)=>{
    const m=host.chat[i];
    const autoHidden=canRestore && visible[slot]==='1' && m?.is_system===true
      && ordinaryMessage(m) && ownsAutoHideMarker(m.extra,chatId);
    return inputAt(m,i,autoHidden);
  });
  const digest=await material(rows.slice(0,saved.slots.length),inputs,settings,annual,context,limit);
  const result=finish(digest===saved.digest,digest!==saved.digest?'material':!added?'exact':lastRun.status==='completed'?'automatic':'append');
  if(result.matched && keys.length<8)result.referenceIds=keys.map(row=>row.id);
  return result;
}
