import {cityMapForPlace,cityMapsForPlaceAddresses} from './qianchuang-city-maps.js';
const key=value=>String(value??'').normalize('NFKC').trim().toLocaleLowerCase();
const countries=new Set(['中国','中國','中华人民共和国','China','美国','美國','US','USA','United States','United States of America','韩国','韓國','대한민국','Korea','South Korea','日本','Japan'].map(key));
const otherCities=new Set(['香港','Hong Kong'].map(key));
export function placeMapLevel(place){
 if(Object.hasOwn(place,'mapLevel')&&[null,'city','country','scope'].includes(place.mapLevel))return place.mapLevel;
 if(['site','interior'].includes(place.mapRole))return null;
 const labels=[place.displayName,...(place.aliases??[])].map(key);
 return cityMapForPlace(place)||labels.some(label=>otherCities.has(label))?'city':labels.some(label=>countries.has(label))?'country':null;
}
// 每次投影只沿同一条父链查找一次。在两轮查找之间，不改变原始所属关系。
function nearestRoot(byId,roots){
 const owners=new Map();
 for(const id of roots)owners.set(id,id);
 return place=>{
  if(owners.has(place.entityId))return owners.get(place.entityId);
  const path=new Set();
  while(place&&!owners.has(place.entityId)&&!path.has(place.entityId)){
   path.add(place.entityId);
   place=byId.get(place.parentEntityId);
  }
  const root=owners.get(place?.entityId)??null;
  for(const id of path)owners.set(id,root);
  return root;
 };
}

export function projectQianchuangSheets(snapshot){
 const places=snapshot.places??[],byId=new Map(places.map(p=>[p.entityId,p])),order=[],seen=new Set(),visit=id=>{if(seen.has(id)||!byId.has(id))return;seen.add(id);order.push(byId.get(id));for(const child of byId.get(id).childEntityIds??[])visit(child);};
 for(const id of snapshot.mapRootIds??[])visit(id);for(const id of snapshot.unassignedPlaceIds??[])visit(id);for(const p of places)visit(p.entityId);
 const levels=new Map(),countryIds=new Set(),boundaryIds=new Set(),placeSheets=new Map();
 for(const p of order){
  const level=placeMapLevel(p);
  levels.set(p.entityId,level);
  if(level==='country')countryIds.add(p.entityId);
  if(level==='city'||level==='scope')boundaryIds.add(p.entityId);
 }
 if(!boundaryIds.size&&!countryIds.size&&(snapshot.mapRootIds??[]).some(id=>byId.has(id))){
  const addressCities=new Set(places.flatMap(cityMapsForPlaceAddresses).map(city=>city.id)),assetId=addressCities.size===1?[...addressCities][0]:null;
  return{sheets:[{id:'legacy',label:'地点',cityId:null,assetId,placeIds:places.map(p=>p.entityId)}],placeSheets:new Map(places.map(p=>[p.entityId,'legacy'])),countryIds,defaultSheetId:'legacy'};
 }
 // 先按原规则决定哪些范围独立成页，不把下属城市当成本页场地。
 const boundaryFor=nearestRoot(byId,boundaryIds),populated=new Set();
 for(const p of places)if(!levels.get(p.entityId))populated.add(boundaryFor(p));
 const pages=new Map(),directoryOnlyIds=new Set();
 const hasText=item=>typeof item.text==='string'&&item.text.trim();
 for(const id of boundaryIds){
  const p=byId.get(id),city=levels.get(id)==='city';
  const hasContent=!city&&((p.features??[]).some(item=>(item.kind===undefined||item.kind==='stable')&&hasText(item))
   ||(p.relations??[]).some(hasText)||p.facilities?.length);
  if(!populated.has(id)&&!hasContent){directoryOnlyIds.add(id);continue;}
  pages.set(id,{id,rootPlaceId:id,cityId:city?id:null,label:p.displayName,assetId:city?cityMapForPlace(p)?.id??null:null,mapAssetId:p.mapAssetId??null,placeIds:[]});
 }
 // 再按真实父链归入最近的已建地图。没有单独成页的城市只进目录，不新增地图点。
 const sheetFor=directoryOnlyIds.size?nearestRoot(byId,pages.keys()):boundaryFor,sharedIds=[];
 for(const p of places){
  if(countryIds.has(p.entityId))continue;
  const id=sheetFor(p);
  placeSheets.set(p.entityId,id);
  (pages.get(id)?.placeIds??sharedIds).push(p.entityId);
 }
 const sheets=[...pages.values()];
 const defaultSheetId=placeSheets.get(snapshot.userPosition?.placeEntityId)??sheets[0]?.id??null;
 const currentSheetIndex=snapshot.userPosition?.isCurrent===true?sheets.findIndex(sheet=>sheet.id===placeSheets.get(snapshot.userPosition.placeEntityId)):-1;
 if(currentSheetIndex>0)sheets.unshift(...sheets.splice(currentSheetIndex,1));
 return{sheets,placeSheets,countryIds,directoryOnlyIds,sharedIds,byId,placeOrder:order.map(p=>p.entityId),defaultSheetId};
}
export function snapshotForCitySheet(snapshot,projection,id){
 if(id==='legacy')return snapshot;
 if(projection.sheets.some(sheet=>sheet.id==='legacy'))return{...snapshot,mapRootIds:[]};
 const sheet=projection.sheets.find(s=>s.id===id),ids=new Set(sheet?.placeIds??projection.sharedIds),byId=projection.byId;
 const places=Array.from(ids,id=>{
  const p=byId.get(id);
  let parent=byId.get(p.parentEntityId);
  while(parent&&projection.countryIds.has(parent.entityId))parent=byId.get(parent.parentEntityId);
  return{...p,parentEntityId:parent&&ids.has(parent.entityId)?parent.entityId:null,childEntityIds:[],
   ...(projection.directoryOnlyIds.has(p.entityId)?{directoryOnly:true}:{})};
 }),visible=new Map(places.map(p=>[p.entityId,p]));
 const children=id=>(byId.get(id)?.childEntityIds??[]).flatMap(child=>projection.countryIds.has(child)?children(child):visible.has(child)?[child]:[]);
 for(const p of places)p.childEntityIds=children(p.entityId);
 const rootPlaceId=sheet?.rootPlaceId??sheet?.cityId;
 if(rootPlaceId){const root=visible.get(rootPlaceId);root.parentEntityId=null;root.mapRole=placeMapLevel(root)==='scope'||places.some(p=>!p.directoryOnly&&p.entityId!==root.entityId&&['area','site'].includes(p.mapRole))?'area':undefined;}
 const roots=rootPlaceId?[rootPlaceId]:[];
 // 国家隐藏或父链没有对应地图时，目录仍以原始所属关系为准。
 const directoryRootIds=[],unassignedPlaceIds=[];
 if(!sheet)for(const placeId of projection.placeOrder){
  const node=visible.get(placeId);
  if(!node||node.parentEntityId)continue;
  const source=byId.get(placeId);
  const linked=byId.has(source.parentEntityId)||source.childEntityIds?.length||source.mapRootEntityId===placeId;
  (linked?directoryRootIds:unassignedPlaceIds).push(placeId);
 }
 return{...snapshot,places,mapRootIds:roots,directoryRootIds,unassignedPlaceIds};
}
