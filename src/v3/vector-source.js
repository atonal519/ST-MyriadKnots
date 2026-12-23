import { sha256 } from '../identity.js';
import { memorySourceFloorIds } from './memory-schema.js';

// 调度和向量读取使用相同的原文资格、聚合成员与正文来源。
export function collectRawVectorSources(memories, floorById, currentCandidates = null) {
  const sources = [];
  for (const memory of memories) {
    const anchor = floorById.get(memory.floorId);
    if (!anchor || currentCandidates?.get(anchor.id)?.memoryExcluded) continue;
    const sourceFloorIds = memorySourceFloorIds(memory);
    for (const floorId of sourceFloorIds) {
      const floor = floorById.get(floorId);
      // 只使用宿主已唯一对位的当前候选。迁移的冻结楼仍沿用归档，聚合记忆逐个成员取正文。
      const candidate = currentCandidates?.get(floorId);
      if (!floor || currentCandidates && (!candidate || candidate.memoryExcluded)) continue;
      const witness = { floorId, assistantSeq: floor.assistantSeq, floorMemoryId: memory.id,
        memoryFloorId: anchor.id, memoryAssistantSeq: anchor.assistantSeq };
      if (candidate && !candidate.archiveCandidate) {
        if (candidate.canonicalContent?.trim()) sources.push({ ...witness,
          canonicalContent: candidate.canonicalContent, fingerprint: candidate.canonicalFingerprint });
        continue;
      }
      const snapshot = memory.sourceFloorSnapshots?.find(value => value.floorId === floorId);
      const singleFloor = sourceFloorIds.length === 1 && floorId === memory.floorId;
      // 旧单楼可用同楼已保存原文补缺；聚合楼仍只信各成员的专用快照。
      const canonicalContent = snapshot?.canonicalContent ?? (singleFloor ? memory.sourceCanonicalContent ?? floor.content?.canonicalContent : null);
      const rawFingerprint = snapshot?.rawFingerprint ?? (singleFloor ? memory.sourceRawFingerprint : null);
      const sameRaw = /^sha256:[a-f0-9]{64}$/u.test(rawFingerprint ?? '') && rawFingerprint === floor.content?.rawFingerprint;
      if (typeof canonicalContent !== 'string' || !canonicalContent.trim()
        || typeof floor.content?.canonicalContent === 'string' && canonicalContent !== floor.content.canonicalContent && !sameRaw) continue;
      // Store-validated floor fingerprints may be reused only for the exact canonical text.
      const fingerprint = floor.content?.canonicalContent === canonicalContent
        && /^sha256:[a-f0-9]{64}$/u.test(floor.content?.canonicalFingerprint ?? '') ? floor.content.canonicalFingerprint : null;
      sources.push({ ...witness, canonicalContent, fingerprint });
    }
  }
  return sources;
}

export async function projectVectorSources(memories, floors, { includeSummaries = true, currentCandidates = null } = {}) {
  const floorById = new Map(floors.map(floor => [floor.id, floor]));
  const rawSources = collectRawVectorSources(memories, floorById, currentCandidates);
  for (const raw of rawSources) {
    raw.fingerprint ??= `sha256:${await sha256(raw.canonicalContent)}`;
    Object.freeze(raw);
  }
  // 历史摘要见证只供旧回执核验。
  const summarySources = [];
  if (includeSummaries) for (const memory of memories) {
    const anchor = floorById.get(memory.floorId);
    if (!anchor || currentCandidates?.get(anchor.id)?.memoryExcluded || memory.summary?.effectiveSource !== 'user') continue;
    const userText = String(memory.summary.userText ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
    const canonicalContent = summaryCandidateText(userText);
    if (canonicalContent) summarySources.push(Object.freeze({
      sourceKind: 'userSummary', floorId: anchor.id, assistantSeq: anchor.assistantSeq, floorMemoryId: memory.id,
      memoryFloorId: anchor.id, memoryAssistantSeq: anchor.assistantSeq, canonicalContent,
      fingerprint: `sha256:${await sha256(canonicalContent)}`,
    }));
  }
  return Object.freeze({ rawSources: Object.freeze(rawSources), summarySources: Object.freeze(summarySources) });
}

export function rawSourceChunks(source) {
  return (source.rawSources ?? []).flatMap(raw => {
    const chunks = [];
    const content = raw.canonicalContent;
    for (let offset = 0; offset < content.length; offset += 320) {
      let start = offset;
      const first = content.charCodeAt(start), previous = content.charCodeAt(start - 1);
      if (start > 0 && first >= 0xdc00 && first <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) start -= 1;
      let end = Math.min(content.length, start + 400);
      const last = content.charCodeAt(end - 1), next = content.charCodeAt(end);
      if (end < content.length && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
      const text = content.slice(start, end);
      if (text.trim()) chunks.push({ text, witness: {
        floorId: raw.floorId, assistantSeq: raw.assistantSeq, floorMemoryId: raw.floorMemoryId,
        memoryFloorId: raw.memoryFloorId, memoryAssistantSeq: raw.memoryAssistantSeq,
        fingerprint: raw.fingerprint, offset: start, length: text.length,
      } });
      if (end >= content.length) break;
    }
    return chunks;
  });
}

export function summaryCandidateText(value) {
  const fullText = String(value ?? '').normalize('NFKC').replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 12000);
  return fullText.length > 2000 ? `${fullText.slice(0, 1988)}…（摘要已截断）` : fullText;
}

export function rawWitnessShape(value) {
  return Boolean(value && value.sourceKind === undefined
    && ['floorId', 'floorMemoryId', 'memoryFloorId'].every(key => typeof value[key] === 'string' && value[key].length > 0 && value[key].length <= 500)
    && Number.isSafeInteger(value.assistantSeq) && value.assistantSeq > 0
    && Number.isSafeInteger(value.memoryAssistantSeq) && value.memoryAssistantSeq > 0
    && Number.isSafeInteger(value.offset) && value.offset >= 0
    && Number.isSafeInteger(value.length) && value.length > 0 && value.length <= 400
    && /^sha256:[a-f0-9]{64}$/u.test(value.fingerprint ?? '') && /^sha256:[a-f0-9]{64}$/u.test(value.textFingerprint ?? ''));
}

export function summaryWitnessShape(value) {
  return Boolean(value && value.sourceKind === 'userSummary'
    && ['floorId', 'floorMemoryId', 'memoryFloorId'].every(key => typeof value[key] === 'string' && value[key].length > 0 && value[key].length <= 500)
    && Number.isSafeInteger(value.assistantSeq) && value.assistantSeq > 0
    && Number.isSafeInteger(value.memoryAssistantSeq) && value.memoryAssistantSeq > 0
    && Number.isSafeInteger(value.offset) && value.offset >= 0
    && Number.isSafeInteger(value.length) && value.length > 0 && value.length <= 400
    && /^sha256:[a-f0-9]{64}$/u.test(value.fingerprint ?? '') && /^sha256:[a-f0-9]{64}$/u.test(value.textFingerprint ?? ''));
}

export const vectorWitnessShape = value => rawWitnessShape(value) || summaryWitnessShape(value);

// 摘要修订可更换 memory ID；原文来源仍由楼、锚点及正文指纹共同确定。
export const rawSourceKey = value => JSON.stringify([value.floorId, value.assistantSeq, value.memoryFloorId, value.memoryAssistantSeq, value.fingerprint]);

export function createRawSourceLookup(source) {
  const lookup = new Map();
  for (const raw of source?.rawSources ?? []) {
    const key = rawSourceKey(raw);
    if (!lookup.has(key)) lookup.set(key, raw);
  }
  return lookup;
}

export async function rawWitnessValid(value, source, lookup = null) {
  if (!rawWitnessShape(value)) return false;
  const raw = lookup ? lookup.get(rawSourceKey(value)) : (source?.rawSources ?? []).find(raw => raw.floorId === value.floorId && raw.assistantSeq === value.assistantSeq
    && raw.memoryFloorId === value.memoryFloorId && raw.memoryAssistantSeq === value.memoryAssistantSeq && raw.fingerprint === value.fingerprint);
  // 摘要修订会替换归档记录 ID；同一源楼与原文指纹仍能验证旧冻结回执。
  if (!raw || value.offset + value.length > raw.canonicalContent.length) return false;
  return value.textFingerprint === `sha256:${await sha256(raw.canonicalContent.slice(value.offset, value.offset + value.length))}`;
}

export async function summaryWitnessValid(value, source) {
  if (!summaryWitnessShape(value)) return false;
  const summary = (source?.summarySources ?? []).find(item => item.sourceKind === value.sourceKind && item.floorId === value.floorId
    && item.assistantSeq === value.assistantSeq && item.floorMemoryId === value.floorMemoryId && item.memoryFloorId === value.memoryFloorId
    && item.memoryAssistantSeq === value.memoryAssistantSeq && item.fingerprint === value.fingerprint);
  if (!summary || value.offset + value.length > summary.canonicalContent.length) return false;
  return value.textFingerprint === `sha256:${await sha256(summary.canonicalContent.slice(value.offset, value.offset + value.length))}`;
}
