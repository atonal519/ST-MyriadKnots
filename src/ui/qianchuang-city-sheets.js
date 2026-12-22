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
// 最近边界决定页面归属，国家和未成图的范围也能隔开两棵树。
function nearestRoot(byId,roots){
 const owners=new Map(Array.from(roots,id=>[id,id]));
 return place=>{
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
 const places=snapshot.places??[],byId=new Map(places.map(p=>[p.entityId,p]));
 const roots=new Set(snapshot.mapRootIds??[]),levels=new Map(places.map(p=>[p.entityId,placeMapLevel(p)]));
 const order=[],seen=new Set();
 function visit(id){
  if(seen.has(id)||!byId.has(id))return;
  seen.add(id);order.push(id);
  for(const child of byId.get(id).childEntityIds??[])visit(child);
 }
 for(const id of roots)visit(id);
 for(const p of places)if(!byId.has(p.parentEntityId))visit(p.entityId);
 for(const p of places)visit(p.entityId);

 const pages=new Map(),sharedSites=new Set();
 const addPage=(p,kind,rootMapRole)=>pages.set(p.entityId,{
  id:p.entityId,rootPlaceId:p.entityId,cityId:kind==='city'?p.entityId:null,label:p.displayName,
  assetId:kind==='city'?cityMapForPlace(p)?.id??null:null,mapAssetId:p.mapAssetId??null,
  kind,rootMapRole,placeIds:[],entryIds:[],parentSheetId:null,
 });
 for(const id of order){
  const p=byId.get(id),level=levels.get(id),children=(p.childEntityIds??[]).map(child=>byId.get(child)).filter(Boolean);
  const root=!byId.has(p.parentEntityId),outdoor=children.some(child=>child.mapRole!=='interior'),
   hasPlaceChildren=children.some(child=>levels.get(child.entityId)||['area','site'].includes(child.mapRole)||!child.mapRole&&child.childEntityIds?.length);
  if(level&&children.length) addPage(p,level,outdoor?'area':'site');
  else if(!level&&p.mapRole!=='interior'){
   if(children.length&&(root&&outdoor&&(p.mapRole==='area'||!p.mapRole&&hasPlaceChildren)
      || !root&&p.mapLevel!==null&&outdoor&&(p.mapStyle||children.some(child=>levels.get(child.entityId)==='country')))) addPage(p,'tree',outdoor?'area':'site');
   else if(root&&(children.length||p.mapRole!=='area'&&roots.has(id)&&p.mapRootEntityId===id))sharedSites.add(id);
  }
 }
 const shared=sharedSites.size?{id:'local-sites',label:'独立场地',kind:'sites',rootIds:[...sharedSites],placeIds:[],entryIds:[],parentSheetId:null}:null;
 if(shared)pages.set(shared.id,shared);
 // Ownership selects the most specific map for navigation. A nested map root
 // is also a visible destination in its parent's map, with the same identity.
 const placeSheets=new Map(),outside=new Set(),sheetFor=nearestRoot(byId,[...pages.keys(),...sharedSites]);
 for(const id of order){
  const owner=sheetFor(byId.get(id)),page=sharedSites.has(owner)?shared:pages.get(owner);
  placeSheets.set(id,page?.id??null);
  if(page)page.placeIds.push(id);else outside.add(id);
 }
 for(const page of pages.values())if(page.rootPlaceId){
  const parentId=placeSheets.get(byId.get(page.rootPlaceId).parentEntityId);
  if(parentId&&parentId!==page.id){page.parentSheetId=parentId;pages.get(parentId).entryIds.push(page.rootPlaceId);}
 }
 if(shared){
  const addressCities=new Set(shared.placeIds.flatMap(id=>cityMapsForPlaceAddresses(byId.get(id))).map(city=>city.id));
  if(sharedSites.size===1&&addressCities.size===1)shared.assetId=[...addressCities][0];
 }
 for(const page of pages.values())if(page.kind==='tree'){
  const addressCities=new Set(page.placeIds.flatMap(id=>cityMapsForPlaceAddresses(byId.get(id))).map(city=>city.id));
  if(addressCities.size===1)page.assetId=[...addressCities][0];
 }
 const location=snapshot.userPosition,positionPage=placeSheets.get(location?.placeEntityId);
 const sheets=[...pages.values()];
 const firstPageId=sheets[0]?.id??null;
 if(location?.isCurrent===true&&positionPage){
  const index=sheets.findIndex(sheet=>sheet.id===positionPage);
  if(index>0)sheets.unshift(...sheets.splice(index,1));
 }
 return{sheets,placeSheets,outside,byId,order,defaultSheetId:positionPage??firstPageId};
}

export function snapshotForCitySheet(snapshot,projection,id){
 const {sheets,byId,outside,order}=projection,sheet=sheets.find(page=>page.id===id);
 const entries=new Set(sheet?.entryIds??[]),ids=new Set(sheet?[...sheet.placeIds,...entries]:outside);
 const places=order.filter(placeId=>ids.has(placeId)).map(placeId=>{
  const p=byId.get(placeId),entry=entries.has(placeId);
  return{...p,parentEntityId:ids.has(p.parentEntityId)?p.parentEntityId:null,
   childEntityIds:(p.childEntityIds??[]).filter(child=>ids.has(child)),
   ...(entry||(placeMapLevel(p)||p.mapRole==='area')&&!p.childEntityIds?.length?{mapRole:'site'}:{})};
 });
 const mapRootIds=sheet?.rootIds??(sheet?[sheet.rootPlaceId]:[]);
 if(sheet?.kind==='sites'){
  for(const p of places)if(!p.parentEntityId)p.mapRole='site';
 }else if(sheet){
  const root=places.find(p=>p.entityId===sheet.rootPlaceId);
  root.mapRole=sheet.rootMapRole;
 }
 return{...snapshot,places,mapRootIds,mapEntryIds:[...entries],
  outsideRootIds:sheet?[]:places.filter(p=>!p.parentEntityId).map(p=>p.entityId)};
}

export function unassignedQianchuangPlaceIds(snapshot) {
 const places=snapshot.places??[],byId=new Map(places.map(p=>[p.entityId,p]));
 return (snapshot.unassignedPlaceIds??[]).filter(id=>{
  const p=byId.get(id);
  return p&&!byId.has(p.parentEntityId)&&!p.childEntityIds?.length&&p.mapRootEntityId!==id
   &&!['city','scope'].includes(p.mapLevel)&&placeMapLevel(p)!=='country';
 });
}
