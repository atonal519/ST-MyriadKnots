import { sha256 } from '../identity.js';

export function scopedSourceKey(source) {
  if (source.floorMemories.length > 32 || source.entities.length > 96 || source.currentState.length > 32) return null;
  try {
    const value = JSON.stringify([source.narrativeGeneration,source.entities,source.currentState,source.floorMemories]);
    return value.length <= 131072 ? value : null;
  } catch { return null; }
}

// This identifies non-time material that might be reusable AFTER replay. It
// never stands in for a projection key, a batch read or a time-slice proof.
// Only a replacement of one automatic, already overdue deadline's title is
// eligible. Every other field, including the current clock, stays in scope.
export function excludedDeadlineScope({ projection, stored, items, covered, edits, annual,
    reachable, source, key, bodyKey, root }) {
  const [row] = projection.reminders;
  if (!covered || !annual.ready || !annual.fingerprint || stored.batches.length !== 1
    || !Number.isSafeInteger(stored.revision) || stored.revision < 1 || edits.size
    || items.length !== 1 || projection.reminders.length !== 1 || row.type !== 'deadline'
    || row.reviewOverdue !== true || !Number.isFinite(row.distance) || row.distance >= -7
    || row.alwaysRemind || row.qianshiRef || row.linkedDeadline || row.linkedSchedule
    || projection.pausedQianshiReminderIds?.length || projection.qianshiSchedules
    || Object.keys(projection.corrections).length || !projection.currentTime || !reachable.bodySignature
    || source.floorMemories.length > 32 || source.entities.length > 96 || source.currentState.length > 32
    || reachable.bodyFloors.length > 96 || bodyKey.length > 131072 || key.length > 131072) return null;
  const { id, changes, ...batch } = stored.batches[0];
  if (changes?.length !== 1 || batch.manualEdit || !id || !stored.head || stored.head.batchIds[0] !== id) return null;
  const item = changes[0];
  if (item.id !== row.itemId || item.type !== 'deadline' || item.status !== 'active'
    || item.qianshiRef || item.manualFields?.length || !item.label || item.label !== row.label
    || items[0].qianshiRef || items[0].id !== row.itemId) return null;
  const { batchIds, ...head } = stored.head;
  const { label, ...record } = item;
  const { text, rankText, label: title, ...deadline } = row;
  const { reminders, ...rest } = projection;
  const material = scopedSourceKey(source);
  if (!material) return null;
  const input = JSON.stringify([key,bodyKey,root,reachable.bodySignature,reachable.calendar,head,batch,record,
    rest,deadline,material]);
  return input.length <= 131072 ? {material,digest:sha256(input)} : null;
}

// Two distinct automatic records. Only the excluded record's batch ID and
// title may vary. Keep the entire other batch, both bindings, directory
// order, clock, raw body witness and non-title fields in the comparison.
export function pairedDeadlineScope({projection,stored,items,covered,edits,annual,
  reachable,source,key,bodyKey,root,validBatches}) {
  if (stored.batches.length !== 2 || !covered || validBatches.length !== 2 || !annual.ready
    || !annual.fingerprint || !Number.isSafeInteger(stored.revision) || stored.revision < 1
    || !stored.head || stored.head.batchIds[0] === stored.head.batchIds[1] || edits.size
    || items.length !== 2 || projection.reminders.length !== 2 || !projection.currentTime
    || Object.keys(projection.corrections).length || projection.qianshiSchedules
    || projection.pausedQianshiReminderIds?.length || !reachable.bodySignature
    || source.floorMemories.length > 8 || source.entities.length > 24 || source.currentState.length > 8
    || reachable.bodyFloors.length > 16 || bodyKey.length > 32768 || key.length > 8192) return null;
  const {reminders,...rest}=projection;
  const hidden = reminders.findIndex(r=>r.reviewOverdue===true && Number.isFinite(r.distance) && r.distance < -7);
  if (hidden < 0 || reminders[0].itemId===reminders[1].itemId || reminders[1-hidden].reviewOverdue
    || reminders.some(r=>r.type!=='deadline' || r.alwaysRemind || r.qianshiRef || r.linkedDeadline || r.linkedSchedule
      || !Number.isFinite(r.distance) || !r.rankText || r.rankText.length>2048)) return null;
  const {batchIds,...head}=stored.head;
  const batches=[];
  for (const batch of stored.batches) {
    const {id,changes,...fields}=batch;
    if (!id || changes?.length!==1 || batch.manualEdit || batch.mergeGroups?.length) return null;
    const {label,...record}=changes[0];
    const index=reminders.findIndex(r=>r.itemId===record.id);
    if (index<0 || !label || label!==reminders[index].label || record.status!=='active'
      || record.type!=='deadline' || record.manualFields?.length || record.qianshiRef
      || record.previousObservationKey || record.mergedInto || record.stateRefs?.length) return null;
    batches.push(index===hidden ? [fields,record] : batch);
  }
  const {label,text,rankText,...row}=reminders[hidden];
  const material=scopedSourceKey(source);
  if (!material || material.length>32768) return null;
  // Frozen time reads can use the host's partial memory view. The separate
  // selection gate must compare the complete projected memory, never this
  // partial view. Keep material bound to this individual cache entry.
  const input=JSON.stringify([key,bodyKey,root,reachable.bodySignature,reachable.calendar,head,batches,
    rest,hidden,row,reminders[1-hidden]]);
  return input.length<=65536 ? {material,hidden,digest:sha256(input)} : null;
}
