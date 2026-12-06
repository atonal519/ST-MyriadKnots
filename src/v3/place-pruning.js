import { storedSourceUserInput } from './user-input-source.js';

export const PLACE_PRUNING_GUIDANCE = '本次手动整理还可用placePrunes:[{placeKey,reason,evidenceKeys:[来源键]}]清理明确已离场、没有后续用途的一次性临时地点。结合pruningContext、storedPlaceEvidence、现行目录判断；一次出现本身不是清理依据，同一趟车跨多楼仍可为一次性临时场景。只清材料明确支持离场且无独立意义、后续用途或未决后果的临时场所；有未完约定、失物、线索、后续拜访或其他独立用途的保留。已知当前位置、人工创建或修订（含清空）、已确认世界书设定及保留地点必需的父层保留。名字像出租车、旅馆、机场也不构成依据。pruningContext仅提供地点相关的有效摘要、事项及冻结USER片段，USER写作意图不冒充已发生事实；未再提到不等于离场或用途消失。结合篇末进展判断；材料不足、覆盖不完整或拿不准时不清。placeKey只用prunablePlaceKeys中的knownPlaces.entityKey，reason简述离场和无后续用途的依据，evidenceKeys引用相关storedPlaceEvidence.sourceKey或pruningContext.sourceKey；不输出未知键，不与本次placeMerges或placePaths同时修改同一地点。只从当前地点库移除，正文和旧楼摘要仍保留，未来新来源可以重新收录。无需清理时省略或返回placePrunes:[]。';

// Only related summaries and their immediate continuation enter this same request.
// A candidate whose full related material does not fit remains in the library.
export function buildPlacePruningContext({places,bindings,floors,memoriesByFloor,resolve=id=>id,protectedEntityIds=new Set(),maxCharacters=32000}) {
  const rows=[], byFloor=new Map(),completePlaceKeys=[];
  const ordered=floors.filter(floor=>memoriesByFloor.has(floor.id));
  const summary=memory=>memory.summary?.effectiveSource==='user'?memory.summary.userText:memory.summary?.aiText;
  const material=ordered.map(floor=>{
    const memory=memoriesByFloor.get(floor.id);
    return {floor,memory,text:[summary(memory),...(memory.qianshiDelta?.events??[]).map(event=>[event.title,event.description,event.status].filter(Boolean).join('：'))].filter(Boolean).join('\n')};
  });
  let used=0;
  for(const place of places){
    if(protectedEntityIds.has(place.entityId))continue;
    const key=bindings.find(binding=>binding.entityId===place.entityId)?.entityKey;if(!key)continue;
    const names=[place.displayName,...(place.aliases??[])].filter(name=>typeof name==='string'&&name.length>=2);
    const related=new Set();
    for(const [index,row]of material.entries()){
      const items=[...(row.memory.locations??[]),...Object.values(row.memory.spatialFacts??{}).filter(Array.isArray).flat()];
      const user=(storedSourceUserInput(row.memory,row.floor.id)?.messages??[]).map(message=>message.content).join('\n');
      if(items.some(item=>[item.entityId,item.placeEntityId,item.parentEntityId,...(item.referencePlaceEntityIds??[])].some(id=>resolve(id)===place.entityId))
        ||names.some(name=>row.text.includes(name)||user.includes(name)))for(let i=Math.max(0,index-1);i<=Math.min(material.length-1,index+1);i++)related.add(i);
    }
    if(!related.size)continue;
    if(material.length)related.add(material.length-1);
    const selected=[...related].sort((a,b)=>a-b).map(index=>{
      const row=material[index],userParts=(storedSourceUserInput(row.memory,row.floor.id)?.messages??[]).flatMap(message=>{
        const paragraphs=message.content.split(/\n[ \t]*\n/u),hits=new Set();
        for(const [i,text]of paragraphs.entries())if(names.some(name=>text.includes(name)))for(let j=Math.max(0,i-1);j<=Math.min(paragraphs.length-1,i+1);j++)hits.add(j);
        return [...hits].sort((a,b)=>a-b).map(i=>paragraphs[i]);
      });
      const existing=byFloor.get(row.floor.id),parts=[...new Set([...(existing?.userParts??[]),...userParts])];
      const content=[row.text,parts.length?`冻结USER相关片段：${parts.join('\n\n')}`:''].filter(Boolean).join('\n');
      return {row,existing,parts,content};
    }).filter(value=>value.content.trim());
    if(!selected.length)continue;
    const additional=selected.reduce((sum,value)=>sum+value.content.length-(value.existing?.content.length??0),0);
    if(used+additional>maxCharacters)continue;
    used+=additional;completePlaceKeys.push(key);
    for(const {row,existing,parts,content}of selected){
      if(existing){existing.value.placeKeys.push(key);existing.value.content=content;existing.content=content;existing.userParts=parts;}
      else{const value={sourceKey:`context-${rows.length+1}`,assistantSeq:row.floor.assistantSeq,content,placeKeys:[key],sourceType:'summary'};rows.push(value);byFloor.set(row.floor.id,{value,content,userParts:parts});}
    }
  }
  return {rows,completePlaceKeys};
}

export function protectedPlacePruningIds({workspace,currentPlaceIds=new Set(),facts=[],places=[],pendingTexts=[]}) {
  const protectedIds=new Set(currentPlaceIds);
  for(const place of places)if([place.displayName,...(place.aliases??[])].some(name=>typeof name==='string'&&name.length>=2&&pendingTexts.some(text=>text.includes(name))))protectedIds.add(place.entityId);
  for(const [id,row]of Object.entries(workspace?.placesByEntityId??{}))if(row.createdEntity&&!workspace?.deletionsByEntityId?.[id]||['name','description','relations','parentEntityId','mapLevel','mapRole'].some(field=>Object.hasOwn(row,field)))protectedIds.add(id);
  for(const fact of facts)if([fact.source,...(fact.source?.references??[])].some(ref=>ref?.kind==='worldbook'))for(const id of [fact.placeEntityId,fact.parentEntityId,...(fact.referencePlaceEntityIds??[])])if(id)protectedIds.add(id);
  return protectedIds;
}

export function compilePlacePruning(proposals,{bindings,places,workspace,currentPlaceIds,facts,bodySources,paths=[],merges=[],complete=true,completePlaceKeys=null,patchFacts=[]}) {
  const isolated=[],entityIds=new Set(),byKey=new Map(bindings.map(binding=>[binding.entityKey,binding.entityId]));
  const protectedIds=protectedPlacePruningIds({workspace,currentPlaceIds,facts});
  for(const merge of merges)for(const key of [merge?.sourceKey,merge?.targetKey])protectedIds.add(byKey.get(key));
  for(const path of paths)for(const node of Array.isArray(path?.path)?path.path:[])if(node?.sameAsPlaceKey)protectedIds.add(byKey.get(node.sameAsPlaceKey));
  const rows=Array.isArray(proposals)?proposals:[],counts=new Map();
  for(const row of rows)counts.set(row?.placeKey,(counts.get(row?.placeKey)??0)+1);
  for(const [index,row]of rows.entries()){
    const id=byKey.get(row?.placeKey),refs=Array.isArray(row?.evidenceKeys)?row.evidenceKeys:[];
    const valid=complete&&id&&!protectedIds.has(id)&&(!completePlaceKeys||completePlaceKeys.includes(row.placeKey))&&counts.get(row.placeKey)===1
      &&typeof row.reason==='string'&&row.reason.trim()&&refs.length&&refs.every(key=>bodySources.some(source=>(source.evidenceKey??source.sourceKey)===key&&source.sourceType!=='locationReference'&&source.placeKeys?.includes(row.placeKey)));
    if(valid)entityIds.add(id);else isolated.push({field:'placePrunes',index,code:'QQJ_PLACE_PRUNE_PROTECTED',path:`placePrunes[${index}]`});
  }
  const parents=[...places.map(place=>({placeEntityId:place.entityId,parentEntityId:place.parentEntityId})),...patchFacts.filter(fact=>fact.kind==='containment')];
  let changed=true;
  while(changed){changed=false;for(const row of parents)if(entityIds.has(row.parentEntityId)&&!entityIds.has(row.placeEntityId)){entityIds.delete(row.parentEntityId);changed=true;}}
  return {entityIds:[...entityIds],isolated};
}
