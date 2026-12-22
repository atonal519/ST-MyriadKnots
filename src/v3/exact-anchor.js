import { commitmentSpeakers } from './memory-schema.js';
import { deterministicUuid } from './foundation-domain.js';

// The source occurrence, including the speaker, survives a change in classification.
export function sourceAnchorId(source, text, occurrence, speaker) {
  return deterministicUuid(['v3-anchor-source', source.floorId, source.sourceType, source.sourceSnapshotIndex, text, occurrence, speaker]);
}

export function manualRawCopy(anchors, text, owner, item = {}, { resolve = id => id, actorId = null } = {}) {
  // Public and selector DTOs fold whitespace in ordinary fact fields.
  const matches = (anchors ?? []).filter(anchor => {
    if (item.exactAnchorId && anchor.anchorId !== item.exactAnchorId) return false;
    if (anchor.speakerEntityId ? resolve(anchor.speakerEntityId) !== owner
      && !item.coSpeakerEntityIds?.some(id => resolve(id) === resolve(anchor.speakerEntityId)) : !item.exactAnchorId) return false;
    if (!item.exactAnchorId && anchor.sourceFloorId && item.evidenceRefs?.length
      && !item.evidenceRefs.some(ref => ref.floorId === anchor.sourceFloorId)) return false;
    return anchor.exactText === text || anchor.exactText?.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim() === text;
  });
  // Unbound copies of several manual originals may only be read within their shared audience.
  return matches.length > 0 && matches.every(anchor => anchor.manual)
    && (!actorId || matches.some(anchor => !(anchor.knownEntityIds ?? []).some(id => resolve(id) === actorId)));
}

export function editedAnchorRelations(memory, exactAnchors, aliases = new Map(), removed = null) {
  const active = new Map(exactAnchors.map(anchor => [anchor.anchorId, anchor]));
  const previous = new Map(memory.exactAnchors.map(anchor => [anchor.anchorId, anchor]));
  const revise = (rows, textField, ownerField) => rows.flatMap(value => {
    const owner = value[ownerField], text = value[textField];
    const owns = id => owner === id || value.coSpeakerEntityIds?.includes(id);
    const linked = previous.get(value.exactAnchorId);
    const matches = linked ? [linked] : memory.exactAnchors.filter(anchor => owner && owns(anchor.speakerEntityId) && anchor.exactText === text
      && (!value.evidenceRefs?.length || value.evidenceRefs.some(ref => ref.floorId === (anchor.sourceFloorId ?? memory.floorId)
        && (anchor.manual || ((ref.sourceType ?? 'assistant') === (anchor.sourceType ?? 'assistant')
          && (ref.sourceSnapshotIndex ?? null) === (anchor.sourceSnapshotIndex ?? null) && (ref.quotedText !== text || ref.occurrence === anchor.occurrence))))));
    const before = matches.length === 1 ? matches[0] : null;
    if (!before) return [value];
    const next = active.get(aliases.get(before.anchorId) ?? before.anchorId);
    const copy = text === before.exactText && (!before.speakerEntityId || owns(before.speakerEntityId));
    if (copy && !next && (!removed || removed.has(before.anchorId))) return [];
    return [{ ...value, ...(linked ? { exactAnchorId: next?.anchorId ?? null } : {}),
      ...(copy && next ? { [textField]: next.exactText } : {}) }];
  });
  return {
    commitments: revise(memory.commitments, 'content', 'speakerEntityId'),
    informationTransfers: revise(memory.informationTransfers, 'claimText', 'fromEntityId'),
    privateCognition: revise(memory.privateCognition, 'content', 'ownerEntityId'),
  };
}

export async function preserveEditedAnchors(memory, previous) {
  const suppressed = new Set(previous.suppressedExactAnchorIds ?? []);
  const manual = previous.exactAnchors.filter(anchor => anchor.manual);
  if (!manual.length && !suppressed.size) return memory;
  const byId = new Map(manual.map(anchor => [anchor.anchorId, anchor]));
  const aliases = new Map(), removed = new Set(), retained = [];
  const originals = [...memory.exactAnchors];
  // A fresh extraction may return a literal commitment without re-listing
  // its quote. Recover only source occurrences proved by a saved ID.
  if (suppressed.size) {
    const sources = memory.sourceFloorSnapshots ?? [{ floorId: memory.floorId, canonicalContent: memory.sourceCanonicalContent,
      sourceUserInputSnapshot: memory.sourceUserInputSnapshot }];
    const candidates = new Map();
    const facts = [...memory.commitments, ...memory.privateCognition, ...memory.informationTransfers];
    const speakers = value => value.speakerEntityId ? commitmentSpeakers(value) : [value.ownerEntityId ?? value.fromEntityId];
    for (const value of facts) for (const speaker of speakers(value)) {
      const text = value.content ?? value.claimText;
      if (!speaker || !text || originals.some(anchor => anchor.exactText === text && anchor.speakerEntityId === speaker)) continue;
      for (const floor of sources) {
        const texts = [floor.canonicalContent, ...(floor.sourceUserInputSnapshot?.messages ?? []).map(message => message.content)];
        for (const [index, content] of texts.entries()) {
          if (!content?.includes(text)) continue;
          const source = { floorId: floor.floorId, sourceType: index ? 'precedingUser' : 'assistant', sourceSnapshotIndex: index ? index - 1 : null };
          const refs = value.evidenceRefs ?? [];
          const evidence = refs.find(ref => ref.floorId === source.floorId && (ref.sourceType ?? 'assistant') === source.sourceType
            && (ref.sourceSnapshotIndex ?? null) === source.sourceSnapshotIndex);
          if (refs.length && !evidence) continue;
          const occurrence = evidence?.quotedText === text ? evidence.occurrence : 1;
          if (evidence?.quotedText !== text && content.indexOf(text, content.indexOf(text) + 1) >= 0) continue;
          candidates.set(JSON.stringify([source, text, occurrence, speaker]), { source, text, occurrence, speaker });
        }
      }
    }
    for (const { source, text, occurrence, speaker } of candidates.values()) {
      originals.push({ anchorId: await sourceAnchorId(source, text, occurrence, speaker), exactText: text, speakerEntityId: speaker,
        sourceFloorId: source.floorId, occurrence, ...(source.sourceSnapshotIndex !== null ? { sourceType: source.sourceType, sourceSnapshotIndex: source.sourceSnapshotIndex } : {}) });
    }
  }
  const confirmed = [];
  for (const anchor of originals) {
    let id = anchor.anchorId;
    // Existing saves used a category-dependent ID. Only compare IDs generated
    // from this exact occurrence, never the wording alone.
    if (suppressed.size && !suppressed.has(id)) {
      for (const kind of ['wording', 'promise', 'codePhrase', 'number', 'date', 'riddle', 'title', 'other']) {
        const legacy = await deterministicUuid(['v3-anchor', anchor.sourceFloorId ?? memory.floorId, anchor.sourceType ?? 'assistant',
          anchor.sourceSnapshotIndex ?? null, kind, anchor.exactText, anchor.occurrence]);
        if (suppressed.has(legacy) && (!byId.has(legacy) || byId.get(legacy).speakerEntityId === anchor.speakerEntityId)) { id = legacy; break; }
      }
    }
    if (byId.has(id)) aliases.set(anchor.anchorId, id);
    else if (suppressed.has(id)) removed.add(anchor.anchorId);
    else if (memory.exactAnchors.includes(anchor)) retained.push(anchor);
    else continue;
    confirmed.push(anchor);
  }
  const exactAnchors = [...retained.slice(0, 60 - manual.length), ...manual];
  return { ...memory, exactAnchors, ...editedAnchorRelations({ ...memory, exactAnchors: confirmed }, exactAnchors, aliases, removed),
    ...(suppressed.size ? { suppressedExactAnchorIds: [...suppressed] } : {}) };
}
