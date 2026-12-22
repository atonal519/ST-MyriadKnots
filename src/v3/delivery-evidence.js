import { memorySourceSnapshot } from './memory-snapshot.js';
import { memorySourceFloorIds, validateEvidenceRef } from './memory-schema.js';

// 引文缺失和引文已被证伪的意义不同。旧档只在有冲突时撤下无依据的收件身份。
export function deliveryWitness(memory, item, floorById, { assistantOnly = false } = {}) {
  const refs = item.evidenceRefs ?? [];
  if (!refs.length) return null;
  const members = memorySourceFloorIds(memory);
  let available = true;
  for (const ref of refs) {
    try { validateEvidenceRef(ref, { floorIds: members }); } catch {
      if (assistantOnly) return false;
      available = false;
      continue;
    }
    if (assistantOnly) {
      const fromClaim = !ref.sourceEntityId || ref.sourceEntityId === item.fromEntityId
        || ref.evidenceMode === 'witnessed' && item.toEntityIds?.includes(ref.sourceEntityId);
      if (ref.floorId !== refs[0].floorId || ref.sourceType !== 'assistant' || ref.anchorId !== null
        || !['explicit', 'witnessed'].includes(ref.evidenceMode) || !fromClaim) return false;
    }
    if (ref.sourceType !== 'assistant' || !['explicit', 'witnessed'].includes(ref.evidenceMode)) {
      available = false;
      continue;
    }
    const snapshot = memorySourceSnapshot(memory,ref.floorId);
    const text = floorById?.get(ref.floorId)?.content?.canonicalContent
      ?? snapshot?.canonicalContent ?? null;
    if (typeof text !== 'string') { available = false; continue; }
    if (!ref.quotedText.trim()) return false;
    let offset = -1;
    for (let index = 0; index < ref.occurrence; index++) {
      offset = text.indexOf(ref.quotedText, offset + 1);
      if (offset === -1) return false;
    }
  }
  return available ? true : null;
}

export function deliveryRecipients(memory, item, { floorById, resolve = id => id, evidenceItem = item,
  manualFacts = () => [], witness = deliveryWitness(memory, evidenceItem, floorById) } = {}) {
  const recipients = item.toEntityIds ?? [];
  if (witness === false) return [];
  if (manualFacts(memory,evidenceItem).includes('toEntityIds') || item.channel !== 'told' || !recipients.length) return recipients;

  // 仅提及与收件字段矛盾时，不把声称的接收写成亲耳听见。缺席本身不作判断。
  const roles = new Map();
  for (const participant of memory.participants ?? []) {
    const id = resolve(participant.entityId);
    if (participant.presence === 'present' || participant.presence === 'remote') roles.set(id, true);
    else if ((participant.presence === 'mentioned' || participant.presence === 'privateCognitionOnly') && !roles.has(id)) roles.set(id, false);
  }
  const witnesses = new Set(witness === true ? (evidenceItem.evidenceRefs ?? [])
    .filter(ref => ref.evidenceMode === 'witnessed' && ref.sourceEntityId && ref.sourceEntityId !== evidenceItem.fromEntityId)
    .map(ref => resolve(ref.sourceEntityId)) : []);
  return recipients.filter(id => roles.get(resolve(id)) !== false || witnesses.has(resolve(id)));
}
