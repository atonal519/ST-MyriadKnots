import { createStorySources, createSourceIndex } from '../story-source.js';
import { evidenceProjection, receiptSources } from './evidence.js';
import { findEchoesCooperative } from './select.js';
import { createConfirmedEchoProjection } from './chains.js';

// Build on the already-loaded story view; the saved receipt for a target is read only when that target is queried.
export function createThreadEchoSession(sourceSnapshot, hostSnapshot, workspace = null) {
  const chat = hostSnapshot.chat;
  const source = createStorySources({ ...sourceSnapshot, chat });
  if (!source) return null;
  const evidence = evidenceProjection(source.reachable, source.memories, source.entityRecords, source.eligible, source.identityProjection);
  const records = source.rows.map(row => {
    let projected;
    return Object.create(row, { evidence: { get: () => projected ??= evidence(row.id,row.memory) } });
  });
  const index = createSourceIndex(records);
  const confirmed = createConfirmedEchoProjection(index,workspace);
  const receipts = new Map(), results = new Map();
  const chatId = source.reachable.root.chatId;
  async function linksAt(messageIndex, isCurrent = () => true) {
    const id = source.byMessageIndex.get(messageIndex), row = index.byId.get(id);
    if (!row?.isCurrent() || row.duplicateOf) return [];
    if (row.memory && !results.has(id)) {
      if (!receipts.has(id)) receipts.set(id, receiptSources(chat,messageIndex,chatId).catch(()=>[]));
      row.evidence.selectedFloors = await receipts.get(id);
      if (!row.isCurrent() || !isCurrent()) return [];
      const links = await findEchoesCooperative(index, id, isCurrent, confirmed);
      if (!links || !isCurrent()) return [];
      results.set(id, links);
    }
    const manual = confirmed.confirmedAt(row);
    const automatic = (results.get(id)??[]).flatMap(link => {
      const sources = link.sources.filter(witness=>index.byId.get(witness.sourceId)?.isCurrent());
      return sources.length ? [{...link,sources}] : [];
    });
    return [...manual,...confirmed.filterAutomatic(row,automatic,manual)].sort((a,b)=>a.start-b.start).map(link=>({
      ...link,beforeText:row.text.slice(Math.max(0,link.start-75),link.start),afterText:row.text.slice(link.end,link.end+75),
    }));
  }
  function sourceRows() {
    return index.documents.filter(row=>!row.duplicateOf&&row.isCurrent()).map(row=>({
      ref:`M${row.order}`,floorId:row.id,order:row.order,messageIndex:row.floor,archived:row.archived,
      text:row.text,fingerprint:row.fingerprint,summary:row.evidence.summary??'',matters:row.evidence.matters.map(matter=>matter.title),
    }));
  }
  function linksCurrent(messageIndex, links) {
    const row = index.byId.get(source.byMessageIndex.get(messageIndex));
    return row?.isCurrent() && links.every(link => link.sources.every(item => index.byId.get(item.sourceId)?.isCurrent()));
  }
  return { linksAt, linksCurrent, chatId, sourceRows };
}
