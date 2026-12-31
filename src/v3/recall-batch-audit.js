// Diagnostics only. Never consult these lossy counters for reuse, identity,
// signing or prompt publication. The two weak keys are the original and live
// projection tokens. No extra read, selector call or persistent tracker.
const views = new WeakMap();
const maxBatches = 24, maxRows = 48, maxLinks = 96;
const fields = [
  'single','multi','before','after','unknown','incomplete','sharedFloor','sharedItem',
  'stableRows','titleOnly','metadata','content','added','deleted','manual','paused','resumed',
  'clockSettings','rebound','timeChanged','budgetChanged','lateWrite',
  'scored','ranked','cut','state','place','bindings','prequel','rankingUnknown','stateInputs',
  'oldChanged','oldRead','oldRows','oldInvalid','newChanged','newRead','newRows','newInvalid','detailLimit',
  'sourceBlocked','selectionBlocked','projectionMiss','accepted','notReselected','replayMs',
];
export function safeBatchStats(value) {
  if (!value || typeof value !== 'object') return;
  const clean = {};
  for (const key of fields) {
    const n = value[key];
    if (Number.isSafeInteger(n) && n >= 0 && n <= 1000000) clean[key] = n;
  }
  return clean;
}

// Compact equality hints for classification only. Limit work before touching
// long fields or large arrays. Partial observations never become a zero count.
export function indexBatches(token, replay, projection) {
  if (!replay) return;
  const {stored, settings, covered, validBatches} = replay;
  const count = stored.batches.length;
  const info = { count, totals:replay.totals, incomplete:!covered || validBatches.length !== count };
  views.set(token,info);
  if (!covered || count > maxBatches) return;
  let chars = 32768, rows = maxRows, links = maxLinks;
  const tag = (...parts) => {
    let n = 2166136261;
    for (const field of parts) {
      if (field != null && !['string','number','boolean'].includes(typeof field)) throw RangeError();
      const s = String(field ?? '');
      if ((chars -= s.length) < 0) throw RangeError();
      n = Math.imul(n ^ s.length,16777619);
      for (let i=0;i<s.length;i++) n = Math.imul(n ^ s.charCodeAt(i),16777619);
    }
    return n >>> 0;
  };
  try {
    if (projection.pausedQianshiReminderIds?.length > maxRows) return;
    const paused = new Set(projection.pausedQianshiReminderIds);
    const byItem = new Map(), floors = new Map(), sharedFloors = new Set(), sharedItems = new Set();
    let bindings=0;
    for (const [i,b] of stored.batches.entries()) {
      if (!Array.isArray(b.changes) || (rows -= b.changes.length) < 0) return;
      const refs = list => {
        if (!Array.isArray(list) || (links -= list.length) < 0) throw RangeError();
        let key = 0;
        for (const ref of list) {
          if (ref.floorId) {
            if (floors.has(ref.floorId) && floors.get(ref.floorId)!==i) sharedFloors.add(ref.floorId);
            floors.set(ref.floorId,i);
          }
          key = tag(key,ref.floorId,ref.memoryId,ref.sourceKey,ref.canonicalFingerprint,
            ref.timeSourceFingerprint,ref.userInputFingerprint,ref.sourceFloorId,ref.stateId,ref.sourceDeltaId);
        }
        return key;
      };
      const deps = refs(b.dependencies ?? []);
      for (const r of b.changes) {
        const id = tag(r.id);
        if (!r.id) return;
        const prior = byItem.get(id);
        if (prior && prior.batch !== i) sharedItems.add(id);
        bindings += r.sourceRefs?.length ?? 0;
        byItem.set(id,{batch:i, title:tag(r.label), content:tag(r.observation,r.projection?.text,r.mergeDescription),
          manual:!!(b.manualEdit || r.manualFields?.length), paused:r.status==='paused' || paused.has(r.id),
          binding:tag(b.cutoffFloorId,deps,r.subjectEntityId,r.observationKey,refs(r.sourceRefs ?? []),
            refs(r.stateRefs ?? []),r.qianshiRef?.matterId,r.qianshiRef?.originEventId),
          time:tag(r.type,r.status,r.dueTime?.raw,r.dueTime?.date,r.occurrenceTime?.raw,
            r.observationTime?.raw,r.periodDays,r.alwaysRemind),
          meta:tag(r.previousObservationKey,r.mergedInto,r.subjectName,r.sourceIdentity)});
      }
    }
    Object.assign(info,{settings:tag(settings),byItem,sharedFloor:sharedFloors.size,
      sharedItem:sharedItems.size,bindings});
  } catch { /* Over limit or unsupported shape. Only report unknown. */ }
}

function differences(a,b,out) {
  if (!a?.byItem || !b?.byItem) { out.unknown=1; return; }
  out.sharedFloor = Math.max(a.sharedFloor,b.sharedFloor);
  out.sharedItem = Math.max(a.sharedItem,b.sharedItem);
  out.bindings = a.bindings;
  out.incomplete = Number(a.incomplete || b.incomplete);
  out.clockSettings = Number(a.settings !== b.settings);
  const inc = k => { out[k]=(out[k] ?? 0)+1; };
  for (const [id,row] of a.byItem) {
    const next = b.byItem.get(id);
    if (!next) { inc('deleted'); continue; }
    const content = row.content !== next.content;
    const binding = row.binding !== next.binding;
    const time = row.time !== next.time;
    const manual = row.manual !== next.manual;
    const pause = row.paused !== next.paused;
    const title = row.title !== next.title;
    const meta = row.meta !== next.meta;
    if (content) inc('content');
    if (binding) inc('rebound');
    if (time) inc('timeChanged');
    if (pause) inc(next.paused?'paused':'resumed');
    if (!content && !binding && !time && !pause && !manual && !title && !meta) {
      if (!out.incomplete && !out.sharedItem) inc('stableRows');
      continue;
    }
    if (manual || next.manual) inc('manual');
    if (!content && !binding && !time && !pause && !manual && !next.manual) inc(meta?'metadata':'titleOnly');
  }
  for (const id of b.byItem.keys()) if (!a.byItem.has(id)) inc('added');
}

export function batchStats(op, reuse, accepted, reason, scope) {
  const a=views.get(op.originalProjection), b=views.get(op.projectionToken);
  if (!a && !b) return;
  const before=a?.count, after=b?.count;
  const multi = before > 1 || after > 1;
  const selection=op.batchSelection;
  const info = {before,after,multi:Number(multi),single:Number(!multi && before===1 && after!=null),
    scored:selection?.scored, ranked:selection?.ranked, cut:selection?.cut, stateInputs:selection?.stateInputs,
    state:selection?.state, place:selection?.place,
    rankingUnknown:Number(!selection),prequel:Number(!!op.prequelSourceText?.trim()),
    budgetChanged:Number(!!op.batchBudgetChanged || reason==='selectionContextChanged' || reason==='budgetExceeded'),
    lateWrite:Number(scope==='commit' && ['versionChanged','invalidated','unreadable','conflictingHead'].includes(reason)),
    sourceBlocked:Number(reuse.receiptSourceReuse==='blocked'),selectionBlocked:Number(reuse.selectionReuse==='blocked'),
    projectionMiss:Number(reuse.timeProjectionReuse==='miss'),accepted:Number(accepted),notReselected:Number(!op.pairRuns)};
  for (const [prefix,view] of [['old',a],['new',b]]) {
    const totals=view?.totals;
    if (!totals) continue;
    info[prefix+'Changed']=totals.changedBatches;
    info[prefix+'Read']=totals.readBatches;
    info[prefix+'Rows']=totals.changeRows;
    info[prefix+'Invalid']=totals.invalidBatches;
  }
  if (before>maxBatches || after>maxBatches) info.detailLimit=1;
  differences(a,b,info);
  if (reason==='calendarChanged') info.clockSettings=1;
  const trace=op.timings?.timeProjections?.at(-1);
  if (trace?.audit?.verified?.replayed && Number.isFinite(trace.totalMs)) info.replayMs=Math.round(trace.totalMs);
  return safeBatchStats(info);
}
