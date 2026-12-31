import { projectionWitness } from './recall-time-audit.js';
import { coverageAudit, itemOrigins, safeCoverage } from './recall-coverage-audit.js';

// Only compare inputs already read by this send. Nothing here is evidence for
// reusing a selection or an old projection. Never reconstruct the prompt.
const stages = ['lookup','request','response','commit','inject','sealed'];
const queryStates = ['ready','indexTimeout','apiTimeout','disabled','unavailable','unknown'];
const indexStates = ['resident','loading','absent','unknown'];
const kinds = ['same','head','directory','append','selected','unselected','order','other','unreadable','unknown'];
const layouts = ['append','replace','reorder','shorter','mixed'];
const writers = ['background','supplement','retry','review'];
const directoryLimit = 512, tailLimit = 24;
const digests = ['modelInput','modelPool','modelContext','modelOutput','ranking','boundary','injection','references','time'];
const integer = n => Number.isSafeInteger(n) && n >= 0;
const numbers = (obj, keys) => Object.fromEntries(keys.filter(k=>integer(obj?.[k])).map(k=>[k,obj[k]]));
const flags = (obj, keys) => Object.fromEntries(keys.filter(k=>typeof obj?.[k]==='boolean').map(k=>[k,obj[k]]));
const tags = obj => Object.fromEntries(digests.filter(k=>typeof obj?.[k]==='string' && /^[a-f0-9]{12}$/u.test(obj[k])).map(k=>[k,obj[k]]));

export function safeModelAudit(value) {
  const out = {query:queryStates.includes(value?.query) ? value.query : 'unknown', points:{}};
  if (['hit','miss'].includes(value?.timeProjectionReuse)) out.timeProjectionReuse=value.timeProjectionReuse;
  for (const stage of stages) {
    const p = value?.points?.[stage];
    if (!p) continue;
    out.points[stage] = {...numbers(p,['root','epoch','load','verifiedEpoch']), ...flags(p,['writing','sameHead','sameGeneration']),
      index:indexStates.includes(p.index) ? p.index : 'unknown'};
  }
  if (value?.selection) out.selection = tags(value.selection);
  const coverage=safeCoverage(value?.coverage);
  if (coverage) out.coverage=coverage;
  const d = value?.difference;
  if (d) out.difference = {
    kind:kinds.includes(d.kind) ? d.kind : 'unknown',
    ...(layouts.includes(d.layout) && {layout:d.layout}),
    ...(d.layout==='append' && writers.includes(d.writer) && {writer:d.writer}),
    ...flags(d,['coverageChanged','floorsChanged','dependenciesChanged','sameAttempt','priorFailure']),
    ...(d.layout==='append' && numbers(d,['appended','empty','body','edits','manual','partial'])),
    ...numbers(d,['selected','unselected','added','removed','before','after']),
    ...flags(d,['bindings','order','rankInput','other','directory','fingerprint','records','annual']),
  };
  return out;
}

// Compare sets of exact source versions and read ranges, independent of
// batch order and duplicates. Only whitelisted coordinates are retained in
// memory. There is no serialized body, extra read or hash of user text.
function sourceScope(batches,readSequences) {
  const floors=new Set(), ranges=new Map(), readFloors=new Map(), dependencies=new Set();
  const raw=[];
  let witnessed=true;
  let remaining=64, chars=16384;
  for (const [batch,b] of batches.entries()) {
    if (typeof b.cutoffFloorId!=='string' || !b.cutoffFloorId || b.cutoffFloorId.length>128) return null;
    floors.add(b.cutoffFloorId);
    const keys=b.sourceKeys??[], clocks=b.clockWitnesses??[];
    if (!Array.isArray(keys) || !Array.isArray(clocks) || (remaining-=keys.length+clocks.length)<0) return null;
    for (const key of keys) {
      if (typeof key!=='string' || !key || key.length>256 || (chars-=key.length)<0) return null;
      dependencies.add('source:'+key);
    }
    for (const clock of clocks) {
      const id=clock?.floorId, tag=clock?.clockContentFingerprint;
      if (typeof id!=='string' || !id || id.length>128 || typeof tag!=='string' || !tag || tag.length>256
        || (chars-=id.length+tag.length)<0) return null;
      floors.add(id);
      dependencies.add('clock:'+JSON.stringify([id,tag]));
    }
    for (const read of [false,true]) {
      const refs=(read?b.bodyReads:b.dependencies)??[];
      if (!Array.isArray(refs) || (remaining-=refs.length)<0) return null;
      for (const ref of refs) {
        if (!ref?.floorId) return null;
        const {floorId,memoryId,canonicalFingerprint,timeSourceFingerprint,userInputFingerprint,from,to,totalCharacters}=ref;
        const key=[floorId,memoryId,canonicalFingerprint,timeSourceFingerprint,userInputFingerprint];
        if (key.some(v=>v!=null && (typeof v!=='string' || !v || v.length>256 || (chars-=v.length)<0))) return null;
        if (read) {
          if (!canonicalFingerprint || ![from,to,totalCharacters].every(integer) || from>=to || to>totalCharacters) return null;
          const ordinal=readSequences?.get(floorId);
          key.push(from,to,totalCharacters,ordinal);
          readFloors.set(floorId,ordinal);
          const encoded=JSON.stringify(key);
          ranges.set(encoded,floorId);
          raw.push(batch+'|'+encoded);
          if (!timeSourceFingerprint || !integer(ordinal) || ordinal===0) witnessed=false;
        } else {
          dependencies.add(JSON.stringify(key));
        }
        floors.add(floorId);
      }
    }
  }
  return {floors,ranges,readFloors,dependencies,raw,witnessed};
}

// Keep only bounded, in-memory directory metadata. An empty change list can
// still advance body coverage. Never drop that batch or infer model safety.
export function modelTimeParts(stored, annual, corrections, publication, readSequences, currentFloor) {
  const ids=stored.head.batchIds, records=stored.batchRecords, n=ids.length;
  if (n>directoryLimit || !Array.isArray(records) || records.length!==n) return null;
  const revisions=[], tail=[];
  for (let i=0;i<n;i++) {
    const r=records[i], id=ids[i];
    if (typeof id!=='string' || !id || id.length>128 || r?.id!==id || !integer(r.revision) || !r.revision) return null;
    revisions.push(r.revision);
    if (i<n-tailLimit) continue;
    const b=stored.batches[i];
    tail.push(!Array.isArray(b.changes) || (b.bodyReads!=null && !Array.isArray(b.bodyReads)) ? 'unknown'
      : b.status==='partial' || b.itemErrors?.length ? 'partial'
      : b.manualEdit ? 'manual' : b.status!=null ? 'unknown' : b.changes.length ? 'changes'
      : b.bodyReads?.length ? 'body' : 'empty');
  }
  const recent=publication && publication.revision===stored.revision && publication.id===ids.at(-1)
    && publication.chatId===stored.head.chatId ? publication : null;
  return {ids:ids.slice(), revisions, annual, tail, directoryOnly:n>tailLimit || corrections>tailLimit,
    scope:n<=tailLimit ? sourceScope(stored.batches,readSequences) : null,
    origins:n<=tailLimit ? itemOrigins(stored.batches) : null, currentFloor, recent};
}

// Compare revisions by ID. A new record at the end does not revise earlier
// records. A mixed edit must never be described as a simple append.
function compareDirectory(left,right) {
  const a=left.ids, b=right.ids;
  if (a.length>directoryLimit || b.length>directoryLimit) return null;
  const previous=new Map(), seen=new Set();
  for (const [i,id] of a.entries()) {
    if (previous.has(id) || !integer(left.revisions?.[i]) || !left.revisions[i]) return null;
    previous.set(id,left.revisions[i]);
  }
  let prefix=true, records=false, fresh=0;
  for (const [i,id] of b.entries()) {
    if (seen.has(id) || !integer(right.revisions?.[i]) || !right.revisions[i]) return null;
    seen.add(id);
    if (i<a.length && id!==a[i]) prefix=false;
    if (!previous.has(id)) fresh++;
    else if (previous.get(id)!==right.revisions[i]) records=true;
  }
  if (b.length===a.length) return prefix ? {directory:false,records}
    : {directory:true,records,layout:fresh?'replace':'reorder'};
  if (b.length<a.length) return {directory:true,records,layout:'shorter'};
  if (!prefix) return {directory:true,records,layout:'mixed'};
  const appended=b.length-a.length;
  const result={directory:true,records,layout:'append',appended};
  if (appended===1 && right.recent) {
    const {writer,sameAttempt,priorFailure}=right.recent;
    result.writer=writer;
    Object.assign(result,flags({sameAttempt,priorFailure},['sameAttempt','priorFailure']));
  }
  if (appended>tailLimit || !(right.tail?.length>=appended)) return result;
  const suffix=right.tail.slice(-appended);
  if (suffix.includes('unknown')) return result;
  const count=type=>suffix.filter(t=>t===type).length;
  const body=count('body');
  return {...result,empty:body+count('empty'),body,edits:count('changes'),manual:count('manual'),partial:count('partial')};
}

// The engine hashes [ordered batch IDs, annual digest, projection]. Compare
// those components without serializing long bodies or re-running selection.
// An oversized or ambiguous observation yields no partial "unchanged" claim.
export function compareModelTime(before, after, deps) {
  if (!after) return {kind:'unreadable'};
  const a = projectionWitness(before), b = projectionWitness(after);
  const unknown = {kind:'unknown'};
  if (!a?.parts || !b?.parts || !a.headRevision || !b.headRevision || b.headRevision < a.headRevision) return unknown;
  const revisions = {before:a.headRevision, after:b.headRevision};
  if (before === after) return a.parts.directoryOnly ? unknown : {kind:'same', ...revisions, fingerprint:false};
  let chars = 32768, steps = 1536;
  function equal(x,y,depth=0) {
    if (--steps < 0 || depth > 10) throw RangeError();
    if ((chars-=Math.max(typeof x==='string'?x.length:0,typeof y==='string'?y.length:0))<0) throw RangeError();
    if (x === y) return true;
    if (!x || !y || typeof x!=='object' || typeof y!=='object' || Array.isArray(x)!==Array.isArray(y)) return false;
    if (Array.isArray(x) && x.length!==y.length) return false;
    for (const k in x) if (Object.hasOwn(x,k) && (!Object.hasOwn(y,k) || !equal(x[k],y[k],depth+1))) return false;
    for (const k in y) if (Object.hasOwn(y,k) && !Object.hasOwn(x,k)) return false;
    return true;
  }
  try {
    const left = a.parts, right = b.parts;
    const layout=compareDirectory(left,right);
    if (!layout || (layout.directory || layout.records) && b.headRevision===a.headRevision) return unknown;
    const {directory,records}=layout;
    const annual = left.annual!==right.annual;
    const fingerprint = before.fingerprint!==after.fingerprint;
    const observation={...revisions,...layout,annual,fingerprint};
    if (left.scope && right.scope) {
      const changed=(a,b)=>{
        if (a.size!==b.size) return true;
        for (const key of a.keys()) if (!b.has(key)) return true;
        return false;
      };
      observation.coverageChanged=changed(left.scope.ranges,right.scope.ranges);
      observation.floorsChanged=changed(left.scope.floors,right.scope.floors);
      observation.dependenciesChanged=changed(left.scope.dependencies,right.scope.dependencies);
    }
    // An oversized reminder or body does not invalidate independent facts
    // about the directory. Leave the projection comparison inconclusive.
    Object.assign(unknown,observation);
    if (left.directoryOnly || right.directoryOnly) return unknown;
    const rows = data => {
      if (!Array.isArray(data) || data.length>24) throw RangeError();
      const map = new Map();
      for (const row of data) {
        if (typeof row.itemId!=='string' || !row.itemId || row.itemId.length>256 || map.has(row.itemId)) throw RangeError();
        map.set(row.itemId,row);
      }
      return map;
    };
    const old = rows(before.reminders), live = rows(after.reminders), chosen = rows(deps.reminders);
    for (const id of chosen.keys()) if (!old.has(id)) return unknown;
    // These three metadata fields were added after hashing. Reminders are
    // compared by ID below so a pure reorder is distinguishable from an edit.
    const remaining = ({fingerprint,manualTimeItems,presentItemIds,reminders,...rest})=>rest;
    const other = !equal(remaining(before),remaining(after));
    const order = !equal([...old.keys()].filter(k=>live.has(k)),[...live.keys()].filter(k=>old.has(k)));
    let selected=0, unselected=0, added=0, removed=0, bindings=false, rankInput=false;
    for (const [id,row] of old) {
      const now = live.get(id);
      if (!now) removed++;
      else {
        if (equal(row,now)) continue;
        if (!equal(row.sourceSignature,now.sourceSignature) || !equal(row.subjectEntityId,now.subjectEntityId)) bindings=true;
        if (!equal(row.rankText,now.rankText) || row.distance!==now.distance) rankInput=true;
      }
      if (chosen.has(id)) selected++; else unselected++;
    }
    for (const id of live.keys()) if (!old.has(id)) added++;
    let kind='unknown';
    if (selected) kind='selected';
    else if (added || other || annual || records) kind='other';
    else if (layout.layout!=='append' && (observation.coverageChanged || observation.floorsChanged || observation.dependenciesChanged)) kind='other';
    else if (order) kind='order';
    else if (unselected) kind='unselected';
    else if (directory && fingerprint) kind=layout.layout==='append' ? 'append' : 'directory';
    else if (!directory && !fingerprint) kind=b.headRevision>a.headRevision ? 'head' : 'same';
    return {kind,...observation,selected,unselected,added,removed,bindings,order,rankInput,other};
  } catch { return unknown; }
}

// Capture only live in-memory revisions. Do not call host APIs, query the
// index, or let an unavailable observer interrupt a send. IDs stay local.
export function createModelAudit({chatId, headCheckpointId, narrativeGeneration, rootRevision}, sample, timings) {
  const trace = {query:'unknown',points:{}};
  function mark(stage) {
    const point = trace.points[stage] = {index:'unknown'};
    try {
      const state = sample?.(chatId);
      if (!state) return;
      if (integer(state.epoch)) point.epoch=state.epoch;
      if (state.epoch===null) point.writing=true;
      if (integer(state.load)) point.load=state.load;
      if (indexStates.includes(state.index)) point.index=state.index;
      if (integer(state.root)) point.root=state.root;
      if (state.head!=null && headCheckpointId!=null) point.sameHead=state.head===headCheckpointId;
      if (state.generation!=null && narrativeGeneration!=null) point.sameGeneration=state.generation===narrativeGeneration;
    } catch { /* Missing samples are not proof of stability. */ }
  }
  mark('lookup');
  return {
    vector(value) {
      const s=value?.status;
      trace.query = s==='VECTOR_INDEX_LOAD_TIMEOUT' ? 'indexTimeout' : s==='VECTOR_TIMEOUT' ? 'apiTimeout'
        : ['ready','disabled','unavailable'].includes(s) ? s : 'unknown';
    },
    phase(name) {
      if (name==='model') { timings.modelAudit=trace; mark('request'); }
      if (name==='parse' && timings.modelAudit===trace) mark('response');
    },
    commit(before, after, deps, receipt, source, live) {
      if (timings.modelAudit!==trace) return;
      delete trace.points.inject;
      delete trace.points.sealed;
      mark('commit');
      // A writer can run after projection verification but before the
      // provider's promise resumes here. Keep both clocks distinct.
      const check=timings.timeProjections?.at(-1);
      const verified=check?.audit?.verified;
      delete trace.timeProjectionReuse;
      if (check?.phase==='commit' && verified?.matched && after && typeof check.cacheHit==='boolean') {
        trace.timeProjectionReuse=check.cacheHit ? 'hit' : 'miss';
      }
      if (check?.phase==='commit' && verified?.matched && integer(verified.readEpoch)) {
        trace.points.commit.verifiedEpoch=verified.readEpoch;
      }
      trace.difference=compareModelTime(before,after,deps);
      delete trace.coverage;
      if (before!==after && after) {
        try {
          const coverage=coverageAudit(projectionWitness(before)?.parts,projectionWitness(after)?.parts,
            deps,receipt,source,trace.difference,live,{chatId,headCheckpointId,narrativeGeneration,rootRevision});
          if (coverage?.status==='read-index-representation-only') trace.difference.coverageChanged=false;
          const {request,commit}=trace.points;
          if (coverage?.selectedDependency==='no-overlap' && (trace.query!=='ready' ||
            request?.index!=='resident' || commit?.index!=='resident' || request.load!==commit.load ||
            !integer(request.root) || request.root!==commit.root || commit.sameHead===false ||
            commit.sameGeneration===false || commit.writing || check?.phase!=='commit' || !verified?.matched))
            coverage.selectedDependency='unknown';
          if (coverage) trace.coverage=coverage;
        } catch { /* Optional timing detail cannot interfere with commit. */ }
      }
      const cert=deps?.selectionCertificate;
      if (cert) trace.selection=tags(Object.fromEntries(digests.map(k=>[k,cert[k]?.slice?.(0,12)])));
    },
    boundary(stage) { if (timings.modelAudit===trace) mark(stage); },
  };
}
