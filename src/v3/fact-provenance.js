import { FLOOR_MEMORY_ITEM_LIMIT, memorySourceFloorIds } from './memory-schema.js';
import { sha256 } from '../identity.js';

export const FACT_TYPES = Object.freeze(['informationTransfers','privateCognition','observations','actions','commitments']);
const equal=(left,right)=>JSON.stringify(left)===JSON.stringify(right);
const textOf = item => item.claimText ?? item.content ?? item.action ?? item.description;
const sorted=values=>[...(values??[])].sort();
export function factWitness(item) {
  const quotes=(item.evidenceRefs??[]).map(ref=>JSON.stringify([ref.floorId,ref.sourceType??'assistant',ref.sourceSnapshotIndex??null,ref.quotedText,ref.occurrence])).sort();
  const roles=[item.fromEntityId,sorted(item.toEntityIds),item.channel,item.ownerEntityId,item.kind,
    item.subjectEntityId,item.actorEntityId,sorted(item.targetEntityIds),item.speakerEntityId,sorted(item.coSpeakerEntityIds)];
  return {quotes:quotes.length?JSON.stringify(quotes):null,text:textOf(item),roles:JSON.stringify(roles)};
}
export async function compactFactWitness(witness) {
  const [quotes,text,roles]=await Promise.all([witness.quotes?sha256(witness.quotes):null,sha256(witness.text),sha256(witness.roles)]);
  return {quotes,text,roles};
}
export function mergeManualFactFields(before={},after={}) {
  const result={...before};
  for(const [id,item] of Object.entries(after)){
    const prior=result[id];
    result[id]={fields:[...new Set([...(prior?.fields??[]),...item.fields])],recordType:item.recordType,original:prior?.original??item.original,...(item.deleted?{deleted:true,current:item.original}:{})};
  }
  return result;
}
export function manualFactLookup(source) {
  // Only the current run owns these edit flags; migrated source provenance
  // contains time ownership, not a second set of editable fact records.
  const provenance=source?.run?.diagnostics?.floorProvenance??{};
  return (memory,item)=>{
    const entry=provenance[memory.floorId];
    return [...new Set([...(entry?.manualFactFields?.[item.itemId]?.fields??[]),
      ...(entry?.manualEvidenceTextIds?.includes(item.itemId)?[Object.hasOwn(item,'claimText')?'claimText':'content']:[])])];
  };
}

export async function preserveManualFacts(memory,previous,ownership={}) {
  const records=ownership.manualFactFields??{},legacy=ownership.manualEvidenceTextIds??[];
  if ((!Object.keys(records).length&&!legacy.length) || !equal(memorySourceFloorIds(memory),memorySourceFloorIds(previous))
    || memory.sourceCanonicalContent!==previous.sourceCanonicalContent
    || !equal(memory.sourceUserInputSnapshot??null,previous.sourceUserInputSnapshot??null)
    || !equal(memory.sourceFloorSnapshots??null,previous.sourceFloorSnapshots??null))return {memory,fields:{},legacyIds:[]};

  const result={...memory},fields={},legacyIds=[];
  for(const type of FACT_TYPES){
    const old=previous[type],prior=old.filter(item=>Object.hasOwn(records,item.itemId)||legacy.includes(item.itemId));
    const deletions=Object.entries(records).filter(([,record])=>record.deleted&&record.recordType===type);
    if(!prior.length&&!deletions.length)continue;
    const fresh=[...memory[type]],retained=[];
    const oldWitness=new Map(await Promise.all(old.map(async item=>[item.itemId,await compactFactWitness(factWitness(item))])));
    const freshWitness=new Map(await Promise.all(fresh.map(async item=>[item.itemId,await compactFactWitness(factWitness(item))])));
    const find=(itemId,candidates,oldItem=null)=>{
      const compatible=(witness,strict)=>candidates.some(value=>{
        const sameSource=value.quotes?value.quotes===witness.quotes:value.text===witness.text;
        return sameSource&&(!strict||value.roles===witness.roles);
      });
      let hit=fresh.find(candidate=>candidate.itemId===itemId);
      for(const strict of [false,true]){
        if(hit)break;
        const matches=fresh.filter(candidate=>compatible(freshWitness.get(candidate.itemId),strict));
        const otherOld=old.filter(candidate=>candidate!==oldItem&&compatible(oldWitness.get(candidate.itemId),strict));
        if(matches.length===1&&!otherOld.length)hit=matches[0];
      }
      return hit;
    };
    for(const item of prior){
      const current=oldWitness.get(item.itemId),origin=records[item.itemId]?.original??current;
      const hit=find(item.itemId,[current,origin],item);
      const edited=new Set([...(records[item.itemId]?.fields??[]),...(legacy.includes(item.itemId)?[Object.hasOwn(item,'claimText')?'claimText':'content']:[])]);
      if(hit)fresh.splice(fresh.indexOf(hit),1);
      const preserved=hit?{...hit,itemId:item.itemId,...(item.evidenceRefs?.length?{evidenceRefs:item.evidenceRefs}:{})}:structuredClone(item);
      if(hit)for(const field of edited){
        if(Object.hasOwn(item,field))preserved[field]=item[field];
        else delete preserved[field];
      }
      if(type==='commitments'){
        // Both the joint speaker list and the primary speaker/kind must
        // remain coherent when a fresh unedited field changes.
        if(preserved.coSpeakerEntityIds?.length&&preserved.kind!=='agreement'){
          if(edited.has('coSpeakerEntityIds'))preserved.kind=item.kind;
          else delete preserved.coSpeakerEntityIds;
        }
        if(preserved.coSpeakerEntityIds?.includes(preserved.speakerEntityId)){
          if(edited.has('coSpeakerEntityIds'))preserved.speakerEntityId=item.speakerEntityId;
          else{
            preserved.coSpeakerEntityIds=preserved.coSpeakerEntityIds.filter(id=>id!==preserved.speakerEntityId);
            if(!preserved.coSpeakerEntityIds.length)delete preserved.coSpeakerEntityIds;
          }
        }
        if(preserved.exactAnchorId&&!memory.exactAnchors.some(anchor=>anchor.anchorId===preserved.exactAnchorId))preserved.exactAnchorId=null;
      }
      retained.push(preserved);
      if(records[item.itemId])fields[item.itemId]=records[item.itemId];
      if(legacy.includes(item.itemId))legacyIds.push(item.itemId);
    }
    for(const [id,record] of deletions){
      const hit=find(id,[record.original,record.current].filter(Boolean));
      if(hit)fresh.splice(fresh.indexOf(hit),1);
      fields[id]=record;
    }
    result[type]=[...fresh.slice(0,FLOOR_MEMORY_ITEM_LIMIT-retained.length),...retained];
  }
  return {memory:result,fields,legacyIds};
}
