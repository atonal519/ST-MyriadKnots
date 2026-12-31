// Ephemeral evidence for timing diagnostics only. Never use a short tag,
// a missing path or a negative intersection to authorize reuse.
const id = v => typeof v==='string' && v.length>0 && v.length<=256;
const seq = n => Number.isSafeInteger(n) && n>0;
const count = n => Number.isSafeInteger(n) && n>=0 && n<=64;
const states = ['unchanged','touch','possible-background','no-overlap','unknown'];

// Small inputs only. Preserve all previous versions of each time item and
// their floor edges. A merged or graph-backed item may have indirect edges.
export function itemOrigins(batches) {
  const byItem=new Map();
  let rows=48, links=96;
  for (const batch of batches) {
    if (!Array.isArray(batch.changes) || (rows-=batch.changes.length)<0) return null;
    for (const item of batch.changes) {
      if (!id(item?.id)) return null;
      const row=byItem.get(item.id)??{floors:new Set(),incomplete:false};
      byItem.set(item.id,row);
      row.floors.add(batch.cutoffFloorId);
      if (batch.mergeGroups?.length || item.qianshiRef || item.mergedInto || !item.sourceRefs?.length) row.incomplete=true;
      for (const refs of [batch.dependencies??[],item.sourceRefs??[],item.stateRefs??[]]) {
        if (!Array.isArray(refs) || (links-=refs.length)<0) return null;
        for (const ref of refs) {
          const floor=ref?.floorId??ref?.sourceFloorId;
          if (id(floor)) row.floors.add(floor);
          else row.incomplete=true;
        }
      }
    }
  }
  return byItem;
}

function tagFor(keys) {
  let tag=2166136261;
  for (const key of keys) {
    tag=Math.imul(tag^key.length,16777619);
    for (let i=0;i<key.length;i++) tag=Math.imul(tag^key.charCodeAt(i),16777619);
  }
  return (tag>>>0).toString(16).padStart(8,'0');
}

// At most 64 ranges. Preserve version, source mapping, total length and
// ordinal in every group. Never union across a gap or across versions.
function normalized(scope) {
  const groups=new Map(), union=[];
  for (const encoded of scope.ranges.keys()) {
    const [floor,memory,body,time,user,from,to,size,ordinal]=JSON.parse(encoded);
    const version=JSON.stringify([floor,memory,body,time,user,size,ordinal]);
    if (!groups.has(version)) groups.set(version,[]);
    groups.get(version).push([from,to]);
  }
  for (const [version,rows] of groups) {
    let end=-1,start;
    for (const [a,b] of rows.sort((x,y)=>x[0]-y[0])) {
      if (a>end) {
        if (end>=0) union.push(JSON.stringify([version,start,end]));
        start=a;
      }
      end=Math.max(end,b);
    }
    union.push(JSON.stringify([version,start,end]));
  }
  return union.sort();
}
function describe(scope) {
  if (scope.summary) return scope.summary;
  const span=[...scope.readFloors.values()];
  const summary={coverageFingerprint:tagFor([...scope.ranges.keys()].sort()),
    records:scope.ranges.size,floors:span.length};
  if (scope.witnessed && scope.raw.length) {
    scope.union=normalized(scope);
    summary.rawReadRangesFingerprint=tagFor(scope.raw);
    summary.canonicalCoverageFingerprint=tagFor(scope.union);
    summary.readBatches=new Set(scope.raw.map(key=>key.slice(0,key.indexOf('|')))).size;
  }
  if (span.length && span.every(seq)) {
    summary.coverageStart=Math.min(...span);
    summary.coverageEnd=Math.max(...span);
  }
  scope.summary=summary;
  return summary;
}

function intersection(touched,parts,deps,receipt,source,live) {
  let unknown=!receipt || deps?.mode!=='selected', hit=false, reachable=false;
  let budget=192;
  const selected=new Set();
  const visit=floor=>{
    if (!id(floor)) { unknown=true; return; }
    selected.add(floor);
    if (touched.has(floor)) hit=true;
  };
  function walk(rows,fn) {
    if (!Array.isArray(rows) || (budget-=rows.length)<0) { unknown=true;return; }
    for (const row of rows) fn(row);
  }
  for (const rows of [deps?.reminders,deps?.corrections]) walk(rows,item=>{
    if (item?.qianshiRef || item?.linkedSchedule || item?.linkedDeadline) unknown=true;
    for (const part of parts) {
      const record=part.origins?.get(item?.itemId);
      if (!record || record.incomplete) unknown=true;
      if (record) {
        if ((budget-=record.floors.size)<0) {unknown=true;return}
        for (const floor of record.floors) visit(floor);
      }
    }
  });
  // Storyline headings group already selected records. An unexpanded
  // background reference, unlike a heading, has an unresolved source.
  if (receipt?.qianshiProgress || (receipt?.storylines?.length && !deps?.renderPlan?.floors)) unknown=true;
  for (const part of parts) if (touched.has(part.currentFloor)) unknown=true;
  walk(receipt?.selectedFloors,row=>{
    visit(row.floorId);
    if (row.backgroundRefs?.length) unknown=true;
    walk(row.rawWitnesses??[],r=>{visit(r.floorId);if(r.memoryFloorId)visit(r.memoryFloorId)});
  });
  for(const rows of [receipt?.selectedStates,receipt?.selectedLocationReferences]) walk(rows,r=>visit(r.sourceFloorId));
  walk(receipt?.selectedCseChanges,row=>{
    visit(row.floorId);
    if (row.before) visit(row.before.sourceFloorId);
    if (row.after) visit(row.after.sourceFloorId);
  });
  walk(deps?.renderPlan?.floors??[],row=>{
    visit(row.floorId);
    walk(row.items??[],item=>{
      if (item.backgroundLineId || item.qianshiRef) unknown=true;
      if (item.sourceFloorId) visit(item.sourceFloorId);
      walk(item.sourceFloorIds??[],visit);
    });
  });
  if (hit) return 'touch';
  // An existing, even unselected, memory can be a background candidate.
  // An incomplete model of that path is never reported as disjoint.
  for (const list of new Set([source?.floorMemories,live?.floorMemories])) {
    walk(list,memory=>{
      if (!id(memory.floorId)) unknown=true;
      const direct=selected.has(memory.floorId);
      if (touched.has(memory.floorId)) reachable=true;
      walk(memory.sourceFloorIds??[],floor=>{
        if (!id(floor)) unknown=true;
        if (direct) visit(floor);
        if (touched.has(floor)) reachable=true;
      });
    });
  }
  return hit?'touch':reachable?'possible-background':unknown?'unknown':'no-overlap';
}

const identical=(x,y)=>x.length===y.length && x.every((key,i)=>key===y[i]);
function sameRoot(start,source,live) {
  return countRoot(start?.rootRevision) && ['chatId','headCheckpointId','narrativeGeneration'].every(k=>id(start[k]))
    && ['chatId','headCheckpointId','narrativeGeneration','rootRevision'].every(k=>start[k]===source?.[k] && start[k]===live?.[k]);
}
const countRoot=value=>Number.isSafeInteger(value) && value>=0;
export function coverageAudit(before,after,deps,receipt,source,difference,live,start=source) {
  const a=before?.scope, b=after?.scope;
  if (!a || !b || difference?.directory===undefined) return;
  const touched=new Set();
  function delta(x,y) {
    let n=0;
    for (const [key,floor] of x.ranges) if (!y.ranges.has(key)) {n++;touched.add(floor)}
    return n;
  }
  const addedRecords=delta(b,a),removedRecords=delta(a,b);
  const missing=(x,y)=>[...x.readFloors.keys()].filter(f=>!y.readFloors.has(f)).length;
  const changed=!!(addedRecords || removedRecords);
  const result={before:describe(a),after:describe(b),addedRecords,removedRecords,
    addedFloors:missing(b,a),removedFloors:missing(a,b),status:changed?'coverage-change':'unchanged',
    selectedDependency:changed?'unknown':'unchanged'};
  // Compare full keys. Display fingerprints are never equality witnesses.
  const d=difference;
  if (a.union && b.union && !identical(a.raw,b.raw) && identical(a.union,b.union)
    && sameRoot(start,source,live) && before.currentFloor===after.currentFloor
    && d.kind!=='unknown' && !d.dependenciesChanged && !d.floorsChanged && !d.partial && !d.manual
    && !d.priorFailure && !d.bindings && !d.order && !d.other && !d.records && !d.annual
    && !d.selected && !d.unselected && !d.added && !d.removed && !d.edits) {
    result.status='read-index-representation-only';
    result.selectedDependency='unchanged';
    return result;
  }
  if (changed) {
    try {result.selectedDependency=intersection(touched,[before,after],deps,receipt,source,live)}
    catch { /* Missing references do not establish disjointness. */ }
    if (result.selectedDependency==='no-overlap' && (difference.kind==='unknown' || difference.bindings ||
      difference.selected || difference.unselected || difference.partial || difference.annual || difference.records ||
      difference.priorFailure || difference.manual || difference.edits || difference.writer==='retry' ||
      difference.order || difference.other || difference.added || difference.removed ||
      [...touched].some(f=>![a,b].every(s=>!s.readFloors.has(f)||seq(s.readFloors.get(f)))))) result.selectedDependency='unknown';
  }
  return result;
}

export function safeCoverage(value) {
  if (!['coverage-change','unchanged','read-index-representation-only'].includes(value?.status)) return;
  const result={status:value.status,selectedDependency:states.includes(value.selectedDependency)?value.selectedDependency:'unknown'};
  for (const key of ['addedRecords','removedRecords','addedFloors','removedFloors']) {
    if (!count(value[key])) return;
    result[key]=value[key];
  }
  for (const key of ['before','after']) {
    const row=value[key];
    if (!count(row?.records) || !count(row.floors) || typeof row.coverageFingerprint!=='string' ||
      !/^[a-f0-9]{8}$/u.test(row.coverageFingerprint)) return;
    const {records,floors,coverageFingerprint,coverageStart,coverageEnd}=row;
    result[key]={records,floors,coverageFingerprint};
    for (const field of ['rawReadRangesFingerprint','canonicalCoverageFingerprint']) {
      if (typeof row[field]==='string' && /^[a-f0-9]{8}$/u.test(row[field])) result[key][field]=row[field];
    }
    if (count(row.readBatches) && row.readBatches<=24) result[key].readBatches=row.readBatches;
    if (floors && seq(coverageStart) && seq(coverageEnd) && coverageEnd>=coverageStart)
      Object.assign(result[key],{coverageStart,coverageEnd});
  }
  return result;
}
