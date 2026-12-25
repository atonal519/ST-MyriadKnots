// Lab only. The operation owns one bounded prefix. The scan owns the Set
// created for this invocation, which lets us reuse the existing parser hooks
// without adding a public option or retaining host messages.
import {ttDaily} from '../../src/tt-daily.js';
import {inspectMessageFloorAnchor} from '../../src/v3/message-floor-anchor.js';
import {isMemoryExcludedMessage} from '../../src/v3/memory-exclusion.js';
import {isStudioFeedbackMessage} from '../../src/v3/studio-message.js';
import {matchFloorCandidates} from '../../src/v3/floor-binding.js';
import {selectUserStabilityAnchor,FOUNDATION_FORMAT_VERSION} from '../../src/v3/foundation-domain.js';

const history=new WeakMap(),passes=new WeakMap();
export const passFor=key=>passes.get(key);
export const release=operation=>history.delete(operation);
const maxRows=8192,maxUnits=4*1024*1024;
const now=()=>performance.now();

function bypass(chat,cache,o){
  if(!ttDaily())return 'nonTT';
  if(!Array.isArray(chat)||!o.chatId||o.coverageRoot||o.captureRawContent||o.includeExcludedEmpty)return 'scope';
  if(cache?.migrationDescriptor||cache?.root?.migrationDescriptorId)return 'migration';
  const cfg=o.sanitizerOptions??{};
  if(Object.keys(cfg).some(k=>!['keepTags','extraTags'].includes(k)||typeof cfg[k]!=='string'))return 'config';
  for(let i=0;i<chat.length;i++){
    const m=chat[i];
    if(m?.extra?.qianqianjie_migration_alias!==undefined)return 'alias';
    if(m?.is_user===true&&isStudioFeedbackMessage(chat,i))return 'studio';
  }
  return '';
}
function scope(o,cache,identity){
  return JSON.stringify([o.chatId,identity?.hostChatId,identity?.characterLocator,identity?.personaLocator,
    cache?.root?.narrativeGeneration,FOUNDATION_FORMAT_VERSION,o.sanitizerOptions?.keepTags??'content',o.sanitizerOptions?.extraTags??'']);
}
function witness(chat,i){
  const a=selectUserStabilityAnchor(chat,i+1);
  if(!a)return null;
  return a.sentAt ? JSON.stringify(['sendDate',a.sentAt]) : JSON.stringify(['position',i+1,a.name,a.isSystem]);
}
function mismatch(prev,cur){
  if(!prev)return 'end';
  if(prev.i!==cur.i||prev.seq!==cur.seq)return 'position';
  if(prev.sanitizer!==cur.sanitizer)return 'format';
  if(prev.swipe!==cur.swipe||prev.selectedIndex!==cur.selectedIndex)return 'swipe';
  if(prev.mes!==cur.mes||prev.raw!==cur.raw)return 'body';
  if(prev.excluded!==cur.excluded||prev.empty!==cur.empty)return 'exclusion';
  if(prev.floor!==cur.floor)return 'anchor';
  if(prev.next!==cur.next)return 'witness';
  return '';
}
function collector(chat,o,old,stat){
  const rows=[];
  let used=0,recording=true,pending=null,hit=false,prior=old?.rows;
  function stop(reason){
    if(!stat.reason)stat.reason=reason;
    prior=null;
  }
  function unsafe(reason){
    stat.fallback ||= reason;stop(reason);recording=false;
  }
  return {rows,
    get(i,raw,selected,seq,sanitizer){
      // An omitted or rejected candidate cannot be jumped over.
      if(pending)unsafe('skipped');
      hit=false;pending=null;
      if(!recording)return null;
      const m=chat[i],anchor=inspectMessageFloorAnchor(m,o.chatId);
      if(anchor.status!=='valid'&&anchor.status!=='none'){unsafe('marker');return null;}
      if((selected.swipeId!==null&&!['string','number'].includes(typeof selected.swipeId))||
        (m.mes!=null&&typeof m.mes!=='string')){unsafe('shape');return null;}
      pending={i,seq,raw,mes:m.mes,swipe:selected.swipeId,selectedIndex:selected.selectedSwipeIndex,sanitizer,
        floor:anchor.anchor?.floorId??null,excluded:isMemoryExcludedMessage(m),empty:o.excludedEmptyMessageIndexes.has(i),
        next:witness(chat,i)};
      if(!prior)return null;
      const row=prior[seq],reason=mismatch(row,pending);
      if(reason){stop(reason);return null;}
      hit=true;stat.hits++;
      return row;
    },
    save(i,raw,canonical,rawFingerprint,canonicalFingerprint,proofInput,proof){
      if(!recording||!pending)return;
      if(i!==pending.i||raw!==pending.raw||pending.seq!==rows.length){unsafe('position');return;}
      // The native scanner derives the proof again even on a cache hit.
      if(hit&&prior[pending.seq].proofInput!==proofInput){unsafe('stability');return;}
      const cost=raw.length+(raw===canonical?0:canonical.length)+(raw===pending.mes?0:(pending.mes?.length??0))+
        (pending.next?.length??0)+(typeof pending.swipe==='string'?pending.swipe.length:0);
      if(rows.length>=maxRows||used+cost>maxUnits){
        if(hit)stat.hits--;
        stop('limit');recording=false;pending=null;return;
      }
      used+=cost;
      rows.push({...pending,canonical,rawFingerprint,canonicalFingerprint,proofInput,proof});
      pending=null;
    },
    finish(){
      if(pending)unsafe('skipped');
      if(prior&&rows.length<prior.length)stop('truncated');
    }
  };
}
function uncertain(floors,items,hits){
  const binding=matchFloorCandidates(floors,items);
  if(binding.issue)return true;
  for(let i=0;i<Math.min(hits,floors.length);i++){
    const pair=binding.floorMatches.get(i);
    if(!pair||pair.candidateIndex!==i||!pair.locatorMatches||!pair.rawFingerprintMatches||
      !pair.canonicalFingerprintMatches||!pair.sanitizerFingerprintMatches)return true;
  }
  return false;
}

// The runtime still partitions the current candidates, rebinds, recomputes
// stability and hashes its fresh snapshot on every path, including fallback.
export async function scan11(scanner,chat,options,op,cache,identity,enabled,report){
  if(!op)return scanner(chat,options);
  const t=now(),startHash=globalThis.__bench11?.sha,stat={hits:0,reason:'',fallback:'',chunk:0};
  const metrics=options.metrics??{},o={...options,metrics};
  const prior=history.get(op);
  release(op);
  const key=o.excludedEmptyMessageIndexes;
  const skip=enabled?bypass(chat,cache,o):'control';
  const scopeKey=skip?null:scope(o,cache,identity);
  stat.reason=skip||(!prior?'initial':prior.scope!==scopeKey?'scope':'');
  const pass=skip?null:collector(chat,o,stat.reason?null:prior,stat);
  const issues=[];
  let result;
  if(pass)passes.set(key,pass);
  try{
    result=await scanner(chat,{...o,onContentIssue:v=>issues.push(v)});
  }finally{if(pass)passes.delete(key);}
  stat.chunk=metrics.maximumChunkMs??0;
  if(pass&&!stat.fallback){
    stat.fallback=bypass(chat,cache,o);
    if(!stat.fallback&&stat.hits&&uncertain(cache?.floors??[],result,stat.hits))stat.fallback='binding';
  }
  if(stat.fallback){
    if(stat.hits){
      issues.length=0;
      result=await scanner(chat,{...o,onContentIssue:v=>issues.push(v)});
      stat.chunk=Math.max(stat.chunk,metrics.maximumChunkMs??0);
    }
    stat.hits=0;stat.reason=stat.fallback;
  }else if(pass&&!op.controller?.signal.aborted){
    history.set(op,{scope:scopeKey,rows:pass.rows});
  }
  for(const issue of issues)options.onContentIssue?.(issue);
  stat.reason||='same';
  stat.start=stat.hits===result.length?null:stat.hits+1;
  stat.total=result.length;stat.begin=t;stat.ms=now()-t;
  if(startHash!==undefined)stat.sha=globalThis.__bench11.sha-startHash;
  report?.(stat);
  return result;
}
