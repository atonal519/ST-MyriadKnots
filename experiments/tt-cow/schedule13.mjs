// Experimental scheduler. Only the isolated build wires these helpers into
// registration. No additional public parameters, stored fields or global cache.
import {ttDaily} from '../../src/tt-daily.js';
import {witness13} from './prefix11.mjs';
const jobs=new WeakMap();
export function bind13(key,job){
  if(job)jobs.set(key,job);
  return key;
}
export function take13(key){
  const value=jobs.get(key);
  if(value)jobs.delete(key);
  return value;
}
const sameId=(a,b)=>a&&b&&['chatId','hostChatId','characterLocator','personaLocator'].every(k=>a[k]===b[k]);
export function pin13({operation,current,active,capture,snapshot,checkpoint,cache,config,statusError,candidates}){
  const lab=globalThis.__lab13,limit=lab?.limit;
  if(!Number.isSafeInteger(limit)||limit<1||!ttDaily()||candidates.length<=limit)return null;
  const op=operation,epoch=op.epoch,signal=op.controller.signal,opId=op.id,id=op.identity;
  const parent=cache(),rev=parent?.rootRevision??0,head=parent?.root?.headCheckpointId??null;
  const wanted=snapshot.fingerprint,checkpointId=checkpoint.id;
  const stale=()=>{throw statusError('stale');};
  const captured=capture(),host=captured.host.chat;
  // A bounded, complete scan witness is required to open new task boundaries.
  // Fall back to the original path for custom scanners, migration or partial passes.
  let verify=witness13(op,parent,id,host,candidates,config);
  if(!verify)return null;
  const check=(final=false)=>{
    const state=current(op);
    if(state!=='current')throw statusError(state);
    if(signal.aborted||op.controller.signal!==signal||op.epoch!==epoch||op.id!==opId||active()!==op||
       cache()!==parent||(cache()?.rootRevision??0)!==rev||(cache()?.root?.headCheckpointId??null)!==head||
       checkpoint.id!==checkpointId||checkpoint.sourceSnapshotFingerprint!==wanted||snapshot.fingerprint!==wanted)stale();
    let now;
    try{now=capture();}catch{stale();}
    if(!sameId(id,now.identity)||now.host.chat!==host||!ttDaily())stale();
    if(final&&!verify())stale();
  };
  check();
  return {limit,check,signal,rev,wanted,checkpointId,chatId:id.chatId,lab,
    afterRescan(fresh){
      // Executed only after the original full input fingerprint comparison.
      // If the rescan declined to retain a prefix (e.g. a changed binding),
      // do not add new yields in either remaining validator.
      check();
      verify=witness13(op,parent,id,host,fresh,config);
      return verify?this:null;
    }
  };
}
function taskQueue(lab){
  let channel,pending;
  const timer=()=>new Promise(done=>setTimeout(done,0));
  return {
    async pause(index){
      if(index%8===0||lab.timerOnly||typeof MessageChannel!=='function'){
        await timer();return 'timer';
      }
      if(!channel){
        channel=new MessageChannel();
        channel.port1.onmessage=()=>{const done=pending;pending=null;done();};
      }
      await new Promise(done=>{pending=done;channel.port2.postMessage(0);});
      return 'port';
    },
    close(){
      if(channel){channel.port1.onmessage=null;channel.port1.close();channel.port2.close();}
      pending=null;channel=null;
    }
  };
}
export async function slices13(job,kind,records,validate){
  const {scope,queue,measure}=job;
  const length=records.length,slots=new Array(length);
  const isFloor=kind==='floors',limit=scope.limit;
  measure?.input(kind,records);
  for(let start=0;start<length;start+=limit){
    job.check();
    const end=Math.min(start+limit,length);
    measure?.batch(kind,start,end);
    if(isFloor){
      // All digests in this slice finish before returning to the task queue.
      // Report errors by source index, even if a later digest finished first.
      const batch=[];
      for(let i=start;i<end;i++){
        try{batch.push(validate(records[i]));}catch(e){batch.push(Promise.reject(e));}
      }
      const completed=await Promise.allSettled(batch);
      for(let i=0;i<completed.length;i++){
        const v=completed[i];
        if(v.status==='rejected')throw v.reason;
        slots[start+i]=v.value;
      }
    }else{
      for(let i=start;i<end;i++)slots[i]=validate(records[i]);
    }
    job.check();
    measure?.done();
    // Include the final partial slice in the barrier before reference checks.
    // Small graphs stay on the original path in validate13.
    const step=++job.turns;
    const via=await queue.pause(step);
    measure?.resumed(via);
    scope.lab.afterYield?.({phase:job.phase,kind,start,end,step,via,signal:scope.signal});
    job.check();
  }
  return slots;
}
export function validate13(phase,scope,validator,records){
  const lab=globalThis.__lab13;
  const measure=lab?.meter?.(phase,records);
  if(!scope||Math.max(records.floors?.length??0,records.floorMemories?.length??0,records.entities?.length??0)<=scope.limit){
    if(!measure)return validator(records);
    return validator(records).finally(()=>measure.finish(0));
  }
  return execute13(phase,scope,validator,records,measure);
}
async function execute13(phase,scope,validator,records,measure){
  // A mismatch already present in the assembled storage copy is a graph
  // validation error, not a host switch. Check stability against this call's
  // initial values, then keep the operation gate after normal schema errors.
  const checkpoint=records.checkpoint,root=records.root;
  const id=checkpoint?.id,owner=checkpoint?.chatId,witness=checkpoint?.sourceSnapshotFingerprint;
  const head=root?.headCheckpointId,rootOwner=root?.chatId,rootWitness=root?.sourceSnapshotFingerprint;
  const stale=()=>{throw Object.assign(new Error('V3_STALE'),{operationStatus:'stale',code:'V3_STALE'});};
  const job={phase,scope,queue:taskQueue(scope.lab),measure,turns:0,check(final=false){
    scope.check(final);
    if(records.checkpoint!==checkpoint||records.root!==root||checkpoint?.id!==id||
       checkpoint?.chatId!==owner||checkpoint?.sourceSnapshotFingerprint!==witness||
       root?.headCheckpointId!==head||root?.chatId!==rootOwner||root?.sourceSnapshotFingerprint!==rootWitness)stale();
  }};
  try{
    job.check();scope.lab.opened?.(phase);
    const result=await validator(bind13(records,job));
    job.check(phase!=='store');
    if(id!==scope.checkpointId||owner!==scope.chatId||witness!==scope.wanted||
       (root&&(head!==scope.checkpointId||rootOwner!==scope.chatId||rootWitness!==scope.wanted)))stale();
    return result;
  }finally{
    jobs.delete(records);job.queue.close();
    measure?.finish(job.turns);scope.lab.closed?.(phase);
  }
}
export function beforeRoot13(scope,operationState,operation,signal,root,revision){
  if(!scope)return;
  scope.check(true);
  if(operationState(operation)!=='current'||signal!==scope.signal||revision!==scope.rev||
     root.chatId!==scope.chatId||root.headCheckpointId!==scope.checkpointId||
     root.sourceSnapshotFingerprint!==scope.wanted)
    throw Object.assign(new Error('V3_STALE'),{operationStatus:'stale',code:'V3_STALE'});
}
