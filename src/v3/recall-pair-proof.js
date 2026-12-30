import {sha256} from '../identity.js';
import {BM25_DEFAULTS,tokenizeRecallText} from './recall-ranking.js';
import {replayLocalSelection} from './recall-selector.js';
import {projectionWitness} from './recall-time-audit.js';

// The session owns one certificate of digests, never an old source or model
// payload. No proof is rebuilt from a persisted receipt or a diagnostic hint.
const clock=()=>globalThis.performance.now();
const MAX_CHARS=65536;
const MAX_MS=16;
const exact=value=>{
  const s=JSON.stringify(value,(_,v)=>{
    if (typeof v==='function' || typeof v==='symbol' || typeof v==='number' && !Number.isFinite(v))
      throw TypeError();
    if (v && typeof v==='object' && !Array.isArray(v)) {
      if (v instanceof Map || v instanceof Set) {
        if (v.size>96) throw RangeError();
        return {__pairCollection:v instanceof Map?'map':'set',entries:[...v]};
      }
      if (Object.hasOwn(v,'__pairCollection')) throw TypeError();
      const proto=Object.getPrototypeOf(v);
      if (proto!==Object.prototype && proto!==null) throw TypeError();
    }
    return v;
  });
  if (!s || s.length>MAX_CHARS) throw RangeError();
  return s;
};
const frequencies=list=>{
  const counts=new Map();
  for (const word of list) counts.set(word,(counts.get(word)??0)+1);
  return [...counts];
};

// Exact document tokens in order imply identical term frequencies, raw
// scores, branch maxima and normalization, with the same ranker and queries.
// Include the whole corpus BEFORE the overdue filter, even non-query terms.
export function scoringInputs(projection,query,index) {
  const rows=projection.reminders;
  if (rows.length!==2 || !(index===0 || index===1) || rows.some(r=>typeof r.rankText!=='string'
    || r.rankText.length>2048)) throw RangeError();
  const docs=rows.map(r=>tokenizeRecallText(r.rankText));
  const total=docs.reduce((n,d)=>n+d.length,0);
  const groups=[query.text,query.latestUserText,query.recentAssistantText,query.previousUserText].map(raw=>{
    if (raw!=null && (typeof raw!=='string'||raw.length>4096)) throw RangeError();
    const tokens=tokenizeRecallText(raw);
    return [tokens,frequencies(tokens)];
  });
  return exact([BM25_DEFAULTS,groups,docs,docs.length,total,total/docs.length||1,
    frequencies(docs.flatMap(d=>[...new Set(d)])),rows.map(r=>[r.itemId,r.subjectEntityId]),rows[1-index].itemId]);
}

function context(source,op) {
  const {timeProjection,qianshiProgress,qianshiCandidates,sourceReadAttempts,qianshiCurrentStoryTime,
    qianshiDeletedEvents,qianshiVerificationRows,qianshiBackgroundLines,...base}=source;
  if (qianshiProgress || qianshiCandidates?.length || qianshiBackgroundLines?.length
    || base.degradedReasons?.length || base.status!=='ready' || !base.coverage
    || base.floorMemories.length>8 || base.entities.length>24 || base.currentState.length>8
    || base.cseChanges?.length>24 || op.prequelSourceText?.trim() || !op.queryContext
    || !Number.isFinite(op.contextSize) || !Number.isFinite(op.recallTokenLimit)) throw RangeError();
  // The full non-time inputs cover the entity names, identity map, all other
  // corpora, visibility, local options, query branches and budget parameters.
  return exact([base,op.queryContext,op.contextSize,op.recallTokenLimit,op.locationReferenceSnapshot]);
}
function receiptKey(r) {
  return exact([r.selectedFloors,r.selectedStates,r.selectedCseChanges,r.selectedPlaces,r.selectedLocationReferences,
    r.storylines,r.timeDependencies.renderPlan,r.timeDependencies.reminders,r.timeDependencies.corrections,r.injectionText]);
}

export function pairCapture(frame,op,first) {
  try {
    const o=frame.replayOptions, v=frame.result, row=v.timeDependencies.reminders[0];
    const proof=projectionWitness(frame.source.timeProjection);
    if (!op || !proof?.pair || !proof.headRevision || !first || !o || !row || frame.overdueOverride
      || o.queryContext!==op.queryContext || o.contextSize!==op.contextSize || (o.recallTokenLimit??8000)!==op.recallTokenLimit
      || o.maxFloors!=null || o.maxItems!=null || frame.reservedCharacters || frame.reservedTokens
      || o.excludedHistoryCandidates?.length || o.excludedCseCandidates?.length || o.priorityCandidates?.length
      || o.preferSummaryOverUnprioritizedRaw || o.changeRank || frame.historyContext.semantic?.length
      || frame.timeRanked.length!==1 || first.poolCount>48 || v.timeDependencies.reminders.length!==1
      || v.timeDependencies.corrections.length || v.stages.budgetDroppedCount || v.stages.timeBudgetDropped
      || v.manualPlaces?.length || v.locationReferences?.length || !v.injectionText || v.injectionText.length>8192) return;
    const explicit = [o.selectedHistoryCandidates,o.selectedCseCandidates,o.selectedAnnualReminderIds];
    if (o.plainLocal ? !explicit.every(x=>Array.isArray(x)&&!x.length)
      : o.historyContext || o.cseContext || explicit.some(x=>x!=null)) return;
    const projection=frame.source.timeProjection, {index,scope}=proof.pair;
    if (row.itemId!==projection.reminders[1-index].itemId || frame.timeRanked[0].itemId!==row.itemId) return;
    return {scope,index,revision:proof.headRevision,local:!!o.plainLocal,
      context:context(frame.source,op),stats:scoringInputs(projection,op.queryContext,index),
      output:exact([first,v]),label:projection.reminders[index].label};
  } catch { return; }
}

export async function sealPair(seed,receipt,cert) {
  if (!seed || cert.inputCount!==2 || cert.selectedCount!==1 || cert.unselectedCount!==1 || cert.replayCount
    || !cert.projection || !cert.evidence || receipt.qianshiProgress || receipt.timeDependencies.renderPlan?.knowledgeLimits
    || receipt.selectorDiagnostic?.mode && receipt.selectorDiagnostic.mode!=='local') return;
  try {
    const {scope,index,revision,local}=seed;
    const [context,stats,output,label,bindings]=await Promise.all(
      [seed.context,seed.stats,seed.output,seed.label,receiptKey(receipt)].map(v=>sha256(v)));
    return Object.freeze({scope,index,revision,local,context,stats,output,label,bindings,evidence:cert.evidence});
  } catch { return; }
}

// The time limit is checked at each existing yield and again after hashing.
// A slow step can overrun the wall time, but its result can never be used.
export function boundedSelection(steps,signal,now=clock) {
  const start=now();
  for(let i=0;i<512;i++){
    if (signal?.aborted || now()-start>=MAX_MS) return;
    const item=steps.next();
    if (item.done) return !signal?.aborted && now()-start<MAX_MS ? item.value : undefined;
  }
}

export async function replayPair(receipt,projection,source,op,snapshot) {
  const seed=op.pairSeed, proof=projectionWitness(projection), cert=receipt.timeDependencies.selectionCertificate;
  if (!seed || !op.liveReceipt || !op.originalProjection || op.readOnly || !cert?.projection
    || cert.evidence!==seed.evidence || projection?.fingerprint==='sha256:'+cert.projection
    || !proof?.pair || proof.pair.scope!==seed.scope || proof.pair.index!==seed.index
    || !(proof.headRevision>seed.revision) || op.pairAttempted) return false;
  op.pairAttempted=true;
  const signal=op.controller?.signal;
  const ready=()=>!signal?.aborted && proof.inspect(op.projectionStart)?.matched===true;
  try {
    op.selectionGate='unavailable';
    if (!ready() || op.prequelSourceText?.trim()) return false;
    op.selectionGate='different';
    if (op.batchBudgetChanged) return false;
    const stats=scoringInputs(projection,op.queryContext,seed.index);
    if (await sha256(stats)!==seed.stats || !ready()) return false;
    const label=projection.reminders[seed.index].label;
    if (await sha256(label)===seed.label || !ready()) return false;
    op.selectionGate='unavailable';
    const live=op.pairBody ? await op.pairBody(source) : source;
    if (!live || !ready()) return false;
    const input={...live,timeProjection:projection};
    const before=context(input,op);
    const [checked,bindings]=await Promise.all([sha256(before),sha256(receiptKey(receipt))]);
    if (!ready()) return false;
    if (checked!==seed.context || bindings!==seed.bindings) { op.selectionGate='different'; return false; }
    op.selectionGate='identical';
    let output;
    const selectionEvidence={capture(frame){
      const next=snapshot(frame);
      if (next) output=exact([next,frame.result]);
    }};
    const started=clock();
    op.pairRuns=1;
    const result=boundedSelection(replayLocalSelection({source:input,queryContext:op.queryContext,
      contextSize:op.contextSize,recallTokenLimit:op.recallTokenLimit,selectionEvidence,
      ...(seed.local && {selectedHistoryCandidates:[],selectedCseCandidates:[],selectedAnnualReminderIds:[]})}),signal);
    const matches=!!result && !!output && result.injectionText===receipt.injectionText
      && await sha256(output)===seed.output && context(input,op)===before && ready();
    op.pairMs=Math.max(0,clock()-started);
    if (signal?.aborted) { op.selectionGate='unavailable'; return false; }
    if (!result || op.pairMs>=MAX_MS) { op.selectionGate='limit'; return false; }
    return matches;
  } catch { op.selectionGate='unavailable'; return false; }
}

export async function pairedReceiptMatches(op,receipt) {
  try { return !receipt.qianshiProgress && await sha256(receiptKey(receipt))===op.pairSeed.bindings; }
  catch { return false; }
}
