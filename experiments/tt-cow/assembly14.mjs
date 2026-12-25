// One invocation per validation of a root. The gate is shared only by the
// two confirmation groups, never by the three graph checks or other commits.
import {queue14} from './schedule13.mjs';

export function assembly14(scope,operation,state,current,root,checkpoint,signal,expectedRevision){
  const lab=scope?.lab,budget=lab?.budget;
  if(!scope||!Number.isSafeInteger(budget)||budget<1)return null;
  const identity=operation.identity,storeSignal=operation.signal,rev=scope.rev;
  const owner=current.chatId,head=root.headCheckpointId,witness=root.sourceSnapshotFingerprint;
  const id=checkpoint.id,chat=checkpoint.chatId,source=checkpoint.sourceSnapshotFingerprint;
  const verify=()=>{
    scope.check();
    // Check against the values actually read. Pre-existing malformed inputs
    // retain the storage and graph validators' own diagnostics.
    if(state(operation)!=='current'||operation.identity!==identity||identity!==current||
       operation.signal!==storeSignal||signal!==scope.signal||signal.aborted||
       expectedRevision!==rev||scope.rev!==rev||owner!==scope.chatId||current.chatId!==owner||
       root.chatId!==owner||root.headCheckpointId!==head||root.sourceSnapshotFingerprint!==witness||
       checkpoint.id!==id||checkpoint.chatId!==chat||checkpoint.sourceSnapshotFingerprint!==source)
      throw Object.assign(new Error('V3_STALE'),{code:'V3_STALE',operationStatus:'stale'});
  };
  verify();
  const queue=queue14(lab),meter=lab.assembly;
  let step=0,count=0,pending=null,fault=null,closed=false;
  async function resume(turn){
    try{
      const via=await queue.pause(turn);
      meter?.resumed(via);
      lab.afterYield?.({phase:'assembly',kind:'pair',step:turn,via,count,signal});
      verify();
      count=0;
    }catch(error){
      fault=error;
      throw error;
    }finally{
      pending=null;
    }
  }
  function placed(kind,result){
    if(fault)throw fault;
    meter?.placed(kind,result);
    count++;
    if(pending){
      meter?.join();
      return pending;
    }
    if(count<budget)return null;
    meter?.request();
    pending=resume(++step);
    return pending;
  }
  // Stop dispatch on a failed read, but drain the earlier in-flight indices
  // before selecting an error. The parent's allSettled keeps group precedence.
  async function read(kind,values,loader,concurrency){
    const rows=new Array(values.length);
    let cursor=0,failed=null;
    async function worker(){
      while(!failed&&!fault&&cursor<values.length){
        const i=cursor++;
        try{
          rows[i]=await loader(values[i]);
          const barrier=placed(kind,rows[i]);
          if(barrier)await barrier;
        }catch(error){
          if(!failed||i<failed.i)failed={i,error};
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(concurrency,values.length)},worker));
    if(failed)throw failed.error;
    if(fault)throw fault;
    return rows;
  }
  lab.opened?.('assembly');
  return {read,verify,close(){
    if(closed)return;
    closed=true;
    queue.close();
    lab.closed?.('assembly');
  }};
}
