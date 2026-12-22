import {startQianchuangMapCatalog,subscribeQianchuangMapCatalog,qianchuangMapCatalogRevision} from '../qianchuang-map-catalog.js';
import {projectQianchuangSheets,snapshotForCitySheet,placeMapLevel,unassignedQianchuangPlaceIds} from './qianchuang-city-sheets.js';
import {CITY_MAPS,createCityMapLoader,citySchematicLayout} from './qianchuang-city-maps.js';
import { projectQianchuangBrowse } from './qianchuang-browse.js';
import { createOperationMenuController } from './operation-menu-controller.js';
import { qianchuangIcon } from './qianchuang-icons.js';
import { createInlineSelect } from './inline-select.js';
import { createPlacePicker, createPlacePickerIndex } from './qianchuang-place-picker.js';
import { QIANCHUANG_BASEMAPS } from './qianchuang-basemaps.js';
import { qianchuangMapLayout } from './qianchuang-map-layout.js';
import { publicErrorMessage } from '../public-error.js';
import {QIANCHUANG_MAP_ASSETS,qianchuangMapCandidates,selectQianchuangMapAsset} from '../qianchuang-map-assets.js';
import {createGenericMapLoader} from './qianchuang-map-loader.js';

import {qianchuangFacilityTags} from './qianchuang-facilities.js';
export {qianchuangFacilityTags};
// Existing saved preferences select the corresponding registered template.
const legacyBasemapAssets=Object.freeze({modern:'modern-inland',town:'old-town-inland',palace:'palace-axial','modern-town':'modern-town-plain','old-town':'old-town-plain','sci-fi':'sci-fi-linear'});
const osmMapAssetIds=new Set(['modern-inland','modern-coast','modern-radial','modern-town-plain','modern-town-river','modern-town-coast','old-town-inland','old-town-river','old-town-coast','old-town-plain','terrain-forest','terrain-coast','terrain-mountain','terrain-coast-relief','terrain-desert','terrain-snow','palace-axial','palace-courtyard-garden','palace-courtyard-honmaru','campus-compact','campus-garden','campus-university']);
const displayText = value => String(value ?? '').replace(/\s+/gu,' ').trim();
function placeRelationDisplayRows(rows = []) {
  const byMeaning = new Map();
  for (const row of rows) {
    const text = displayText(row.text).replace(/[。.]$/u, '').trimEnd();
    if (!text) continue;
    const key = JSON.stringify([row.kind ?? null, row.referencePlaceEntityIds ?? [], text]);
    const prior = byMeaning.get(key);
    if (!prior || (row.sourceAssistantSeq ?? 0) > (prior.sourceAssistantSeq ?? 0)) byMeaning.set(key, row);
  }
  return [...byMeaning.values()];
}
const defaultPlaceMapRole = ({mapLevel=null,parentRole=null}={}) =>
 ['city','country','scope'].includes(mapLevel)?'area':['site','interior'].includes(parentRole)?'interior':'site';

export function createQianchuangView({ runtime, settings, sessionStateProvider = null, prepareSession = null, dialog = null, userAvatarProvider = () => null, moduleUrl, sanitizeMapSvg, loadCityMap = createCityMapLoader({moduleUrl}), loadGenericMap=createGenericMapLoader({moduleUrl}), documentRef = globalThis.document } = {}) {
  if (!runtime || ['getQianchuangSnapshot','prepareCurrent','subscribe'].some(key => typeof runtime[key] !== 'function')) throw new TypeError('千窗 runtime 无效');
  const operationMenus = createOperationMenuController(documentRef);
  const visitMenus = (node, action) => { if (String(node?.className ?? '').split(/\s+/u).includes('qqj-window-operation-menu')) operationMenus[action](node); for (const child of node?.children ?? []) visitMenus(child, action); };
  let container = null, active = false, unsubscribe = null, unsubscribeCatalog = null, epoch = 0, chatId = null, selectedPlaceId = null, renderedRevision = null;
  let page, health, toolbar, search, searchClear, searchResults, navigation, mapGroup, map, regions, areas, points, copyright, contents, position, rootRegion, drawer, drawerHead, directory, basemap = 'modern', preparing = false, failure = null;
  let snapshot = runtime.getQianchuangSnapshot(), byId = new Map(), openIds = new Set(), outsideOpen = false, rootEntries = new Map(), outsideEntries = new Map(), markers = new Map();
  let markerKey=null,positionKey=null,browseScopeId=undefined,browse=null,mapBrowse=null,query='';
  let organizationController=null,organizationMode=null,organizeAction=null,initializeAction=null;
  let organizationNotice='',organizationNoticeTimer=null;
  let sheets=null,activeSheetId=null,sheetSnapshot=null,displayById=new Map(),sheetRow=null,assetDrawKey=null;
  let outsideSnapshot=null;
  let sheetSwitcher=null,sheetScrollLeft=0,lastCurrentSheetId=null;
  let sheetProjectionSource=null,sheetProjection=null,basemapGeometry=null,catalogRevision=qianchuangMapCatalogRevision();
  let placePickerSource = null, placePickerIndex = null;
  const currentSheet=()=>sheets?.sheets.find(sheet=>sheet.id===activeSheetId);
  const browseFor=id=>{
    const source=sheetSnapshot??snapshot,root=currentSheet()?.rootPlaceId??currentSheet()?.cityId;
    const legacyBoundary=root&&!source.places.some(place=>['area','site'].includes(place.mapRole));
    const browse=projectQianchuangBrowse(source,id===undefined&&legacyBoundary?root:id);
    return id===undefined&&root&&!browse.groups.some(group=>group.entityId||group.siteIds.length)
      ?projectQianchuangBrowse(source,root):browse;
  };
  const el = (tag, cls = '', text = '') => { const node = documentRef.createElement(tag); node.className = cls; if (text) node.textContent = text; return node; };
  const button = (cls, text, action) => { const node = el('button', cls, text); node.type = 'button'; node.addEventListener('click', action); return node; };
  let userAvatar=null;
  const svgNode=(tag,attributes={})=>{const node=documentRef.createElementNS('http://www.w3.org/2000/svg',tag);for(const[key,value]of Object.entries(attributes))node.setAttribute(key,String(value));return node;};
  function paintUserAvatar(state,progress){
    state.progress=progress;
    const d=state.small.map((point,i)=>(i?'L':'M')+point.map((n,k)=>(n+(state.large[i][k]-n)*progress).toFixed(3)).join(',')).join('')+'Z';state.outline.setAttribute('d',d);state.clipShape.setAttribute('d',d);
    state.outline.style.fill=`color-mix(in srgb,var(--panel) ${Math.min(100,progress*140)}%,var(--knot))`;
    state.outline.style.stroke=`color-mix(in srgb,var(--knot) ${progress*100}%,var(--panel))`;
    const fade=Math.max(0,Math.min(1,(progress-.35)/.6));
    state.image.style.opacity=String(state.ready?fade:0);state.fallback.style.opacity=String(state.ready?0:fade);state.hole.style.opacity=String(Math.max(0,1-progress*3));
    state.layer.hidden=progress===0&&!state.open;state.symbol.style.visibility=state.layer.hidden?'':'hidden';
  }
  function animateUserAvatar(state,open,immediate=false){
    const win=documentRef.defaultView;state.open=open;state.marker.setAttribute('aria-expanded',String(open));state.marker.setAttribute('data-avatar-open',String(open));
    state.marker.setAttribute('aria-label',`${userPositionLabel()}，${open?'收起':'展开'}用户头像`);
    if(state.frame)win?.cancelAnimationFrame(state.frame);state.frame=0;paintUserAvatar(state,state.progress);
    if(immediate||!win?.requestAnimationFrame||win.matchMedia?.('(prefers-reduced-motion:reduce)').matches){paintUserAvatar(state,open?1:0);return;}
    const start=state.progress,end=open?1:0,duration=open?260:240,began=win.performance.now();
    const tick=now=>{const t=Math.min(1,(now-began)/duration);paintUserAvatar(state,start+(end-start)*(1-Math.pow(1-t,3)));state.frame=t<1?win.requestAnimationFrame(tick):0;};
    state.frame=win.requestAnimationFrame(tick);
  }
  function closeUserAvatar(immediate=false,returnFocus=false){
    if(!userAvatar)return;animateUserAvatar(userAvatar,false,immediate);if(returnFocus)userAvatar.marker.focus?.({preventScroll:true});
  }
  function toggleUserAvatar(marker){
    if(userAvatar?.marker===marker&&userAvatar.open){closeUserAvatar();return;}
    if(userAvatar?.marker!==marker)closeUserAvatar(true);
    const symbol=marker.children[0],pin=symbol.getBoundingClientRect(),frame=map.getBoundingClientRect(),host=marker.getBoundingClientRect(),size=pin.width,anchorX=pin.left+pin.width/2-frame.left,anchorY=pin.top+pin.height*22/24-frame.top;
    if(userAvatar?.marker!==marker){
      const layer=el('span','qqj-window-user-avatar'),svg=svgNode('svg',{'aria-hidden':'true'}),outline=svgNode('path',{'class':'qqj-window-user-avatar-outline'}),image=svgNode('image',{'class':'qqj-window-user-avatar-image',width:80,height:80,preserveAspectRatio:'xMidYMid slice'}),fallback=svgNode('svg',{'class':'qqj-window-user-avatar-fallback',width:36,height:36,viewBox:'0 0 24 24'}),hole=svgNode('circle',{cx:0,cy:-12*size/24,r:3*size/24});
      const defs=svgNode('defs'),clip=svgNode('clipPath',{id:'qqj-window-user-avatar-clip',clipPathUnits:'userSpaceOnUse'}),clipShape=svgNode('path'),portrait=svgNode('g',{'clip-path':'url(#qqj-window-user-avatar-clip)'});clip.append(clipShape);defs.append(clip);
      fallback.innerHTML=qianchuangIcon('place');portrait.append(image,fallback);svg.append(defs,outline,portrait,hole);layer.append(svg);marker.append(layer);
      userAvatar={marker,symbol,layer,svg,outline,clipShape,image,fallback,hole,small:[],large:[],open:false,progress:0,frame:0,ready:false,url:null,failed:false};
      const state=userAvatar;image.addEventListener('load',()=>{state.ready=true;state.failed=false;paintUserAvatar(state,state.progress);});image.addEventListener('error',()=>{state.ready=false;state.failed=true;paintUserAvatar(state,state.progress);});
    }
    // 框半宽48、圆角14、尾巴底边半宽9，尾巴中心只可偏至48-14-9=25。
    const state=userAvatar,direction=anchorY>=114?'up':frame.height-anchorY>=114?'down':anchorX<frame.width/2?'right':'left',horizontal=direction==='right'||direction==='left',offset=horizontal?Math.max(52,Math.min(frame.height-52,anchorY))-anchorY:Math.max(52,Math.min(frame.width-52,anchorX))-anchorX,dx=direction==='left'?-offset:offset,tail=Math.max(dx-25,Math.min(dx+25,0));
    const orient=(x,y)=>direction==='up'?[x,y]:direction==='down'?[x,-y]:direction==='right'?[-y,x]:[y,-x];
    state.layer.style.left=`${pin.left+pin.width/2-host.left}px`;state.layer.style.top=`${pin.top+pin.height*22/24-host.top}px`;
    const raw=svgNode('path',{d:'M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0Z'}),large=svgNode('path',{d:`M${dx+48} -62 L${dx+48} -28 Q${dx+48} -14 ${dx+34} -14 L${tail+9} -14 L0 0 L${tail-9} -14 L${dx-34} -14 Q${dx-48} -14 ${dx-48} -28 L${dx-48} -96 Q${dx-48} -110 ${dx-34} -110 L${dx+34} -110 Q${dx+48} -110 ${dx+48} -96 Z`});
    // 两形沿同向轮廓插值，头像尾尖始终留在原图钉尖端。
    const sample=(path,convert)=>{const length=path.getTotalLength();return Array.from({length:120},(_,i)=>convert(path.getPointAtLength(length*i/120)));};
    const align=points=>{let start=0;for(let i=1;i<points.length;i++)if(points[i][0]**2+points[i][1]**2<points[start][0]**2+points[start][1]**2)start=i;const aligned=points.slice(start).concat(points.slice(0,start));aligned[0]=[0,0];return aligned;};
    state.small=align(sample(raw,p=>[(p.x-12)*size/24,(p.y-22)*size/24]));state.large=align(sample(large,p=>orient(p.x,p.y)));
    const area=points=>points.reduce((sum,p,i)=>{const q=points[(i+1)%points.length];return sum+p[0]*q[1]-p[1]*q[0];},0);if(Math.sign(area(state.small))!==Math.sign(area(state.large)))state.large=[state.large[0],...state.large.slice(1).reverse()];
    const bounds=[...state.small,...state.large],left=Math.min(...bounds.map(p=>p[0]))-4,top=Math.min(...bounds.map(p=>p[1]))-4,width=Math.max(...bounds.map(p=>p[0]))-left+4,height=Math.max(...bounds.map(p=>p[1]))-top+4;
    state.svg.setAttribute('viewBox',`${left} ${top} ${width} ${height}`);for(const[key,value]of Object.entries({left,top,width,height}))state.svg.style[key]=`${value}px`;state.hole.setAttribute('cy',String(-12*size/24));
    const center=orient(dx,-62);state.image.setAttribute('x',String(center[0]-40));state.image.setAttribute('y',String(center[1]-40));state.fallback.setAttribute('x',String(center[0]-18));state.fallback.setAttribute('y',String(center[1]-18));
    let url=null;try{url=userAvatarProvider();}catch{}url=typeof url==='string'?url.trim():'';
    if(url!==state.url||state.failed){state.url=url;state.ready=false;state.failed=false;if(url)state.image.setAttribute('href',url);}
    animateUserAvatar(state,true);
  }
  function drawBasemap() {
    if(!currentSheet()||!mapBrowse?.groups.some(group=>group.entityId||group.siteIds.length)){assetDrawKey=null;mapGroup.hidden=true;map.replaceChildren(regions,areas,points);copyright.replaceChildren();copyright.hidden=true;return;}
    mapGroup.hidden=false;
    const real=CITY_MAPS[currentSheet()?.assetId],generic=QIANCHUANG_MAP_ASSETS[basemap],asset=real??generic??QIANCHUANG_BASEMAPS[basemap],key=chatId+':'+activeSheetId+':'+(real?.id??basemap);
    if(assetDrawKey===key)return;assetDrawKey=key;
    const reusedGeometry=basemapGeometry?.key===key;
    const geometry=reusedGeometry?basemapGeometry.node:el('div','qqj-window-geometry');
    map.style.setProperty('--qqj-window-map-aspect','1');map.style.setProperty('--qqj-window-map-width','100%');map.setAttribute('data-basemap',real?.id??basemap);map.setAttribute('data-map-mode',real?'real':'generic');
    map.setAttribute('data-map-library',String(!real&&!!generic));
    map.replaceChildren(geometry,regions,areas,points);copyright.replaceChildren();copyright.hidden=!real&&basemap!=='modern'&&!osmMapAssetIds.has(generic?.id);if(!copyright.hidden)copyright.textContent='© OpenStreetMap contributors · ODbL';
    if(reusedGeometry)return;
    if(real||generic){
      geometry.setAttribute('aria-busy','true');
      void (real?loadCityMap(real.id):loadGenericMap(generic.id)).then(svg=>{if(assetDrawKey!==key||map.children[0]!==geometry)return;geometry.innerHTML=svg;geometry.querySelector('svg')?.setAttribute('preserveAspectRatio','xMidYMid meet');geometry.setAttribute('aria-busy','false');basemapGeometry={key,node:geometry};},()=>{if(assetDrawKey!==key||map.children[0]!==geometry)return;geometry.textContent=real?'城市底图暂时无法读取，可继续浏览地点资料。':'底图暂时无法读取，可继续浏览地点资料。';geometry.setAttribute('aria-busy','false');});
    }else {geometry.innerHTML=`<svg viewBox="0 0 ${asset.width} ${asset.height}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${asset.markup}</svg>`;basemapGeometry={key,node:geometry};}
  }
  function selectSheet(id){
    if(!sheets?.sheets.some(sheet=>sheet.id===id))return;
    closeUserAvatar(true);
    activeSheetId=id;browseScopeId=undefined;query='';search.value='';selectedPlaceId=null;openIds.clear();outsideOpen=false;markerKey=null;renderedRevision=null;update();
  }
  function renderSheets(){
    if(sheetSwitcher?.parentNode===sheetRow)sheetScrollLeft=Number(sheetSwitcher.scrollLeft)||0;
    const topSheet=id=>{let sheet=sheets.sheets.find(sheet=>sheet.id===id);while(sheet?.parentSheetId)sheet=sheets.sheets.find(candidate=>candidate.id===sheet.parentSheetId);return sheet?.id;};
    const currentSheetId=snapshot.userPosition?.isCurrent===true?topSheet(sheets.placeSheets.get(snapshot.userPosition.placeEntityId)):null;
    const topSheets=sheets.sheets.filter(sheet=>!sheet.parentSheetId),activeTopId=topSheet(activeSheetId);
    if(currentSheetId){const index=topSheets.findIndex(sheet=>sheet.id===currentSheetId);if(index>0)topSheets.unshift(...topSheets.splice(index,1));}
    if(currentSheetId&&currentSheetId!==lastCurrentSheetId){sheetScrollLeft=0;lastCurrentSheetId=currentSheetId;}
    sheetSwitcher=null;
    sheetRow.replaceChildren();sheetRow.hidden=topSheets.length<2;page.setAttribute('data-city-sheet',activeSheetId??'');
    if(sheetRow.hidden)return;
    const labels=new Map();
    for(const sheet of topSheets)labels.set(sheet.label,(labels.get(sheet.label)??0)+1);
    const bar=el('nav','qqj-profile-switcher qqj-window-city-switcher');bar.setAttribute('aria-label','地图');
    for(const sheet of topSheets){
      const root=byId.get(sheet.rootPlaceId),label=root&&labels.get(sheet.label)>1?placePath(root):sheet.label;
      const tab=button('qqj-profile-tab qqj-window-city-tab'+(sheet.id===activeTopId?' active':''),label,()=>selectSheet(sheet.id));
      tab.setAttribute('data-city-sheet-target',sheet.id);tab.setAttribute('aria-pressed',String(sheet.id===activeTopId));bar.append(tab);
    }
    sheetRow.append(bar);bar.scrollLeft=sheetScrollLeft;sheetScrollLeft=Number(bar.scrollLeft)||0;sheetSwitcher=bar;
    bar.addEventListener('scroll',()=>{if(sheetSwitcher===bar)sheetScrollLeft=Number(bar.scrollLeft)||0;});
  }
  function resetChat(next) {
    if (chatId === next) return;
    if(active && !(preparing && chatId===null && next!==null)) { epoch++; preparing=false; failure=null; }
    clearOrganizationNotice();organizationController?.abort();closeUserAvatar(true);userAvatar=null;
    sheetProjectionSource=null;sheetProjection=null;outsideSnapshot=null;basemapGeometry=null;
    placePickerSource = null; placePickerIndex = null;
    chatId = next;sheets=null;activeSheetId=null;sheetSnapshot=null;displayById=new Map();assetDrawKey=null;sheetSwitcher=null;sheetScrollLeft=0;lastCurrentSheetId=null; selectedPlaceId = null; renderedRevision = null; openIds = new Set(); outsideOpen=false;query='';if(search)search.value='';browseScopeId=undefined;browse=null;mapBrowse=null;markerKey=null;positionKey=null;byId = new Map();
    const savedBasemap=settings?.get?.()?.qianchuangBasemaps?.[chatId];basemap=legacyBasemapAssets[QIANCHUANG_BASEMAPS[savedBasemap]?savedBasemap:'modern'];
    drawBasemap();
  }
  function clearOrganizationNotice() {
    clearTimeout(organizationNoticeTimer);organizationNoticeTimer=null;organizationNotice='';
  }
  function showOrganizationNotice(result) {
    clearOrganizationNotice();
    const placed=result.placedCount??0;
    const otherParents=Math.max(0,(result.hierarchyCount??0)-placed);
    const changes=[
      result.mergedCount&&`合并 ${result.mergedCount} 处`,
      otherParents&&`调整 ${otherParents} 处归属`,
      (result.updatedCount||result.addedCount||result.mapChanged)&&'更新资料',
      result.prunedCount&&`清理 ${result.prunedCount} 处`,
    ].filter(Boolean);
    const placement=(placed||result.unassignedCount)?`归位 ${placed} 处${result.unassignedCount?`，余 ${result.unassignedCount} 处未归属`:''}`:'';
    organizationNotice=[placement||'整理完成',changes.join('、')||(!placement?'无变化':'')].filter(Boolean).join(' · ');
    update();
    organizationNoticeTimer=setTimeout(()=>{clearOrganizationNotice();if(active)update();},8000);
  }
  function textFor(node, target) {
    const supplements=node.manualDescription?[]:node.worldInfoDescriptions??[],tags=node.facilities?.map(({icon,label})=>({key:icon,label}))??qianchuangFacilityTags(node.features,supplements),seen=new Set();
    if(tags.length){const row=el('div','qqj-window-tags');for(const tag of tags){const pill=el('span','qqj-window-tag'),icon=el('span','qqj-window-tag-icon');icon.innerHTML=qianchuangIcon(tag.key);pill.append(icon,el('span','',tag.label));row.append(pill);}target.append(row);}
    for(const items of [node.features,supplements])for(const item of items){const text=displayText(item.text);if(text&&!seen.has(text)){seen.add(text);target.append(el('p','qqj-window-copy',item.text));}}
    for (const item of placeRelationDisplayRows(node.relations)) {
      if (!item.referencePlaceEntityIds?.length && seen.has(displayText(item.text))) continue;
      target.append(el('p', 'qqj-window-copy', item.text));
    }
  }
  function placeOperationMenu(node) {
    const menu = operationMenus.register(el('details', 'qqj-profile-menu qqj-window-operation-menu'));
    menu.setAttribute('data-place-menu', node.entityId); menu.addEventListener('click', event => event.stopPropagation?.());
    const trigger = el('summary', 'qqj-profile-menu-toggle', '⋮'); trigger.setAttribute('aria-label', `${node.displayName}操作`);
    const body = el('div', 'qqj-profile-menu-pop');
    const edit = button('qqj-profile-menu-action qqj-window-edit', '编辑', event => {
      event?.preventDefault?.(); event?.stopPropagation?.(); menu.open = false; openPlaceEditor(node);
    });
    edit.setAttribute('data-edit-place', node.entityId);
    const remove = button('qqj-profile-menu-action danger qqj-window-remove', '删除', async event => {
      event?.preventDefault?.(); event?.stopPropagation?.(); menu.open = false;
      const context = runtime.getPlaceEditContext(node.entityId);
      if (!await dialog.confirm({ title: '删除地点', body: `删除“${node.displayName}”已有资料？下级地点会保留为顶层地点。`, confirmText: '删除', danger: true })) return;
      try { await runtime.deletePlace(node.entityId, context); }
      catch (error) { await dialog.info?.({ title: '删除失败', body: publicErrorMessage(error, { fallback: '地点删除失败，请重试。' }) }); }
    });
    remove.setAttribute('data-place-delete', node.entityId); remove.disabled = !runtime.deletePlace || !dialog?.confirm;
    const top=button('qqj-profile-menu-action qqj-window-set-top-level','设为顶层地点',async event=>{
      event?.preventDefault?.();event?.stopPropagation?.();menu.open=false;
      try{await runtime.savePlace(node.entityId,{parentEntityId:null},runtime.getPlaceEditContext(node.entityId));}
      catch(error){await dialog.info?.({title:'设置失败',body:publicErrorMessage(error,{fallback:'地点保存失败，请重试。'})});}
    });top.setAttribute('data-place-top-level',node.entityId);
    body.append(edit);
    for (const [mode, copy, enabled] of [['move', '移动到', runtime.movePlace], ['merge', '合并到', runtime.mergePlaces && runtime.previewPlaceMerge]]) {
      if (!enabled) continue;
      const action = button('qqj-profile-menu-action', copy, event => {
        event?.preventDefault?.(); event?.stopPropagation?.(); menu.open = false; openPlaceChange(node, mode);
      });
      action.disabled = snapshot.status !== 'ready';
      action.setAttribute(`data-place-${mode}`, node.entityId); body.append(action);
    }
    body.append(top, remove); menu.append(trigger, body); return menu;
  }
  function pickerIndex() {
    if (placePickerSource !== snapshot.places) {
      placePickerSource = snapshot.places;
      placePickerIndex = createPlacePickerIndex(snapshot.places, { rootIds: snapshot.mapRootIds, unassignedIds: snapshot.unassignedPlaceIds });
    }
    return placePickerIndex;
  }
  function descendants(index, id) {
    const result = new Set(id ? [id] : []);
    for (const item of result) for (const child of index.children.get(item) ?? []) result.add(child);
    return result;
  }
  function placeAncestors(id) {
    const path=[],seen=new Set([id]);
    for(let node=byId.get(byId.get(id)?.parentEntityId);node&&!seen.has(node.entityId);node=byId.get(node.parentEntityId)){
      seen.add(node.entityId);path.unshift(node);
    }
    return path;
  }
  const placePath=place=>[...placeAncestors(place.entityId),place].map(node=>node.displayName).join(' / ');
  function placeLink(id, label=byId.get(id).displayName) {
    const link=button('qqj-window-scope-link',label,()=>locate(id));
    link.setAttribute('data-place-link',id);return link;
  }
  function childMapLinks(id) {
    const owner=sheets.placeSheets.get(id);
    return (byId.get(id)?.childEntityIds??[]).filter(child=>{
      const page=sheets.placeSheets.get(child);return page&&page!==owner&&!displayById.has(child);
    }).map(child=>placeLink(child));
  }
  function placeCaption(index, id) {
    if (!id) return '顶层';
    const item = index.label(id);
    return [item.path, item.name, item.hint].filter(Boolean).join(' / ');
  }
  function openPlaceChange(node, mode) {
    const merging = mode === 'merge', context = runtime.getPlaceEditContext(node.entityId);
    const isUnassigned = snapshot.unassignedPlaceIds?.includes(node.entityId);
    const index = pickerIndex(), subtree = descendants(index, node.entityId), owner = epoch;
    const eligible = id => !subtree.has(id);
    const form = el('form', 'qqj-editor-dialog qqj-profile-form qqj-place-editor');
    const preview = el('section', 'qqj-place-change-preview');
    preview.setAttribute('aria-live', 'polite');
    let target, plan, resolutions = {}, suggestionPage = 0, transferPage = 0;
    const rechoose = button('secondary-action compact qqj-place-change-choose', '重新选择', () => {
      target = undefined; plan = null; resolutions = {}; suggestionPage = 0; transferPage = 0;
      preview.replaceChildren(); rechoose.hidden = true; picker.node.hidden = false;
      picker.search.focus?.({ preventScroll: true });
    });
    rechoose.hidden = true;
    const appendPage = (rows, page, renderRow, changePage) => {
      const size = 24, currentPage = Math.min(page, Math.max(0, Math.ceil(rows.length / size) - 1));
      const section = el('div', 'qqj-place-merge-part');
      for (const row of rows.slice(currentPage * size, (currentPage + 1) * size)) section.append(renderRow(row));
      if (rows.length > size) {
        const navigation = el('div', 'qqj-place-picker-tools');
        const previous = button('secondary-action compact', '上一页', () => changePage(currentPage - 1));
        const next = button('secondary-action compact', '下一页', () => changePage(currentPage + 1));
        previous.disabled = currentPage === 0; next.disabled = (currentPage + 1) * size >= rows.length;
        navigation.append(previous, el('span', '', `${currentPage * size + 1}–${Math.min(rows.length, (currentPage + 1) * size)} / ${rows.length}`), next);
        section.append(navigation);
      }
      preview.append(section);
    };
    const refreshPreview = (id, selectedIds = null) => {
      if (selectedIds === null) { resolutions = {}; suggestionPage = 0; transferPage = 0; }
      target = id; plan = null;
      picker.node.hidden = true; rechoose.hidden = false;
      preview.replaceChildren(el('p', 'qqj-place-change-summary', `${merging ? '保留' : '移入'}：${placeCaption(index, id)}`));
      if (!merging) {
        if (subtree.size > 1) preview.append(el('p', 'settings-hint', `${subtree.size - 1} 个下级随地点一起移动。`));
        return;
      }
      try { plan = runtime.previewPlaceMerge(node.entityId, id, context, selectedIds ?? []); }
      catch (error) {
        preview.append(el('p', 'settings-hint', publicErrorMessage(error, { fallback: '无法合并这两个地点。' })));
        return;
      }
      const selected = new Set(plan.selectedIds), enabledParents = new Set([node.entityId, ...selected]);
      const suggestions = plan.suggestions.filter(item => enabledParents.has(item.parentSourceId));
      if (suggestions.length) {
        preview.append(el('p', 'qqj-place-change-summary', '可一并合并的同名下级'));
        appendPage(suggestions, suggestionPage, item => {
          const label = el('label', 'qqj-qianshi-person-choice'), checkbox = el('input');
          checkbox.type = 'checkbox'; checkbox.checked = selected.has(item.sourceId);
          checkbox.setAttribute('data-place-merge-child', item.sourceId);
          checkbox.addEventListener('change', () => {
            if (checkbox.checked) selected.add(item.sourceId);
            else {
              selected.delete(item.sourceId);
              for (const child of plan.suggestions) if (child.parentSourceId !== node.entityId && !selected.has(child.parentSourceId)) {
                selected.delete(child.sourceId); delete resolutions[child.sourceId];
              }
              delete resolutions[item.sourceId];
            }
            refreshPreview(id, [...selected]);
          });
          label.append(checkbox, el('span', '', `${placeCaption(index, item.sourceId)} → ${placeCaption(index, item.targetId)}`));
          return label;
        }, page => { suggestionPage = page; refreshPreview(id, [...selected]); });
      }
      const transfers = plan.transfers.filter(item => item.childIds.length);
      if (transfers.length) {
        preview.append(el('p', 'qqj-place-change-summary', '其余下级随原层级移入'));
        appendPage(transfers, transferPage, item => {
          const labels = item.childIds.slice(0, 3).map(id => index.label(id).name);
          return el('p', 'settings-hint', `${labels.join('、')}${item.childIds.length > labels.length ? `等 ${item.childIds.length} 处` : ''} → ${placeCaption(index, item.targetId)}`);
        }, page => { transferPage = page; refreshPreview(id, [...selected]); });
      }
      const labels = { name: '名称', description: '描述', relations: '方位说明', parentEntityId: '所属地点', mapLevel: '地图层级', mapRole: '地点类型' };
      const values = { city:'城市',country:'国家',scope:'独立地图',area:'区域',site:'场地',interior:'室内' };
      for (const item of plan.conflicts) {
        const group = el('div', 'qqj-place-change-conflict');
        const renderValue = value => item.field === 'parentEntityId' ? placeCaption(index, value)
          : ['mapLevel', 'mapRole'].includes(item.field) && Object.hasOwn(values, value) ? values[value]
            : value === null || value === '' ? '已清空' : value;
        const title = `${labels[item.field]} · ${placeCaption(index, item.source)}`;
        group.append(el('strong', '', title),
          el('p', '', `来源：${renderValue(item.before)}`), el('p', '', `保留方：${renderValue(item.after)}`));
        if (item.allowed.length === 1) {
          (resolutions[item.source] ??= {})[item.field] = item.allowed[0];
          group.append(el('p', '', `合并后保留原归属：${renderValue(item.after)}`));
          preview.append(group);
          continue;
        }
        const options = [{ value: '', label: '选择如何处理' }, ...item.allowed.map(value => ({
          value, label: value === 'source' ? '采用来源资料' : item.field === 'parentEntityId' ? '保留目标归属' : '保留目标资料',
        }))];
        const picker = createInlineSelect({ documentRef, options, value: resolutions[item.source]?.[item.field] ?? '', ariaLabel: `处理${title}冲突`,
          onChange: value => { (resolutions[item.source] ??= {})[item.field] = value; } });
        group.append(picker.node); preview.append(group);
      }
    };
    const picker = createPlacePicker({ index, documentRef, eligible, allowTop: !merging,
      suggestions: merging ? index.suggest(node.entityId, eligible) : null, onChange: refreshPreview });
    form.append(el('p', 'qqj-place-change-summary', `来源：${placeCaption(index, node.entityId)}`), picker.node, preview, rechoose);
    void dialog.custom({ title: merging ? '合并地点' : '移动地点', content: form, confirmText: merging ? '确认合并' : '确认移动', submit: async () => {
      if (!active || epoch !== owner) throw new Error('地点所在聊天已变化，请重新打开。');
      if (target === undefined) throw new Error('请先选择地点。');
      if (merging) {
        if (!plan) throw new Error('请重新选择可合并的地点。');
        await runtime.mergePlaces(plan, resolutions);
      } else if ((target || null) !== node.parentEntityId || !target && isUnassigned) {
        await runtime.movePlace(node.entityId, target || null, context);
      }
      if (active && epoch === owner) { update(); locate(merging ? target : node.entityId); }
      return true;
    } });
  }
  function openPlaceEditor(node = null) {
    if (!dialog?.custom || !runtime.getPlaceEditContext) return;
    const context = runtime.getPlaceEditContext(node?.entityId ?? null);
    const original = { name: node?.displayName ?? '', parentEntityId: node?.parentEntityId ?? null,
      description: [...new Set([...(node?.features ?? []), ...(node?.worldInfoDescriptions ?? [])].map(item => item.text))].join('\n'),
      relations: placeRelationDisplayRows(node?.relations).map(item => item.text).join('\n'),mapLevel:node?placeMapLevel(node):null,mapRole:node?.manualMapRole?node.mapRole:null };
    const draft = { ...original,...(!node?{mapRole:defaultPlaceMapRole()}: {}) }, childIds = new Set(), form = el('form', 'qqj-editor-dialog qqj-profile-form qqj-place-editor');
    const isUnassigned = snapshot.unassignedPlaceIds?.includes(node?.entityId);
    let roleTouched=false,rolePicker,parentTouched=false;
    const syncDefaultRole=()=>{if(!node&&!roleTouched){draft.mapRole=defaultPlaceMapRole({mapLevel:draft.mapLevel,parentRole:byId.get(draft.parentEntityId)?.mapRole});rolePicker?.setValue(draft.mapRole);}};
    const field = (key, labelText, tag) => {
      const label = el('label', 'qqj-profile-field'), input = el(tag, 'settings-input');
      label.append(el('span', '', labelText)); input.value = draft[key]; input.setAttribute('data-place-field', key);
      if (key === 'name') input.maxLength = 500;
      if (tag === 'textarea') input.rows = key === 'description' ? 5 : 3;
      input.addEventListener('input', () => { draft[key] = input.value; }); label.append(input); form.append(label); return input;
    };
    field('name', '名称', 'input');
    const parentField = el('div', 'qqj-profile-field'); parentField.append(el('span', '', '所属地点'));
    const index = pickerIndex(), excluded = descendants(index, node?.entityId);
    const parent = createPlacePicker({ index, documentRef, eligible: id => !excluded.has(id), value: original.parentEntityId ?? '',
      label: '所属地点', allowTop: true, collapsed: true, onChange: value => {
        parentTouched = true; draft.parentEntityId = value || null; syncDefaultRole();
      } });
    parent.node.setAttribute('data-place-field', 'parentEntityId'); parentField.append(parent.node); form.append(parentField);
    {
      const levelField=el('div','qqj-profile-field qqj-place-level-field');levelField.append(el('span','','地图层级'));
      const level=createInlineSelect({documentRef,options:[{value:'',label:'普通地点'},{value:'city',label:'城市'},{value:'country',label:'国家'},{value:'scope',label:'独立地图'}],value:original.mapLevel??'',ariaLabel:'地图层级',showChevron:false,onChange:value=>{draft.mapLevel=value||null;syncDefaultRole();}});level.node.setAttribute('data-place-field','mapLevel');levelField.append(level.node);form.append(levelField);
    }
    {
      const roleField=el('div','qqj-profile-field');roleField.append(el('span','','地点类型'));
      const labels={area:'区域',site:'场地',interior:'室内'},automatic=node&&!node.manualMapRole&&labels[node.mapRole]?`自动（当前：${labels[node.mapRole]}）`:'自动';
      rolePicker=createInlineSelect({documentRef,options:[{value:'',label:automatic},...Object.entries(labels).map(([value,label])=>({value,label}))],value:draft.mapRole??'',ariaLabel:'地点类型',showChevron:false,onSelect:value=>{draft.mapRole=value||null;roleTouched=true;}});
      rolePicker.node.setAttribute('data-place-field','mapRole');roleField.append(rolePicker.node);form.append(roleField);
    }
    if(node){
      const ancestors = new Set([node.entityId]);
      let ancestor = node.parentEntityId;
      while (index.byId.has(ancestor) && !ancestors.has(ancestor)) {
        ancestors.add(ancestor); ancestor = index.byId.get(ancestor).parentEntityId;
      }
      const field = el('div', 'qqj-profile-field qqj-place-children-field');
      const picker = createPlacePicker({ index, documentRef, eligible: id => !ancestors.has(id) && index.byId.get(id).parentEntityId !== node.entityId, selected: childIds });
      picker.node.className += ' qqj-window-child-picker';
      const add=button('secondary-action compact qqj-window-add-children','添加子地点',()=>{picker.node.hidden=!picker.node.hidden;add.setAttribute('aria-expanded',String(!picker.node.hidden));if(!picker.node.hidden)picker.search.focus?.({preventScroll:true});});
      add.setAttribute('data-place-add-children',node.entityId);add.setAttribute('aria-expanded','false');picker.node.hidden=true;field.append(add,picker.node);form.append(field);
    }
    field('description', '地点描述', 'textarea'); field('relations', '方位说明', 'textarea');
    let saving = false;
    void dialog.custom({ title: node ? `编辑地点 · ${node.displayName}` : '新增地点', content: form, confirmText: '保存', cancelText: '取消', submit: async () => {
      if (saving) throw new Error('正在保存地点资料。');
      const changed = Object.fromEntries(Object.entries(draft).filter(([key,value]) => (node || key !== 'mapLevel' || value !== null)
        && (!node || value !== original[key] || key === 'parentEntityId' && value === null && parentTouched && isUnassigned)));
      if (!Object.keys(changed).length&&!childIds.size) return true;
      saving = true;
      try { if (node) await runtime.savePlace(node.entityId, changed, context,...(childIds.size?[{childIds:[...childIds]}]:[])); else await runtime.createPlace(changed, context); return true; }
      finally { saving = false; }
    } });
  }
  function mapAnchor(id) {
    if(!activeSheetId)return null;
    let node=byId.get(id);while(node){if(mapBrowse?.pinIds.includes(node.entityId))return node.entityId;node=byId.get(node.parentEntityId);}return null;
  }
  function userMapAnchor() {
    const user=snapshot.userPosition;
    return ['confirmed','lastSeen'].includes(user?.status) && byId.has(user.placeEntityId) ? mapAnchor(user.placeEntityId) : null;
  }
  const userPositionLabel = () => `${snapshot.userPosition?.isCurrent?'当前位置':'上次位置'} · ${byId.get(snapshot.userPosition?.placeEntityId)?.displayName??'未知地点'}`;
  function chooseChild(id) {if(!byId.has(id))return;selectedPlaceId=id;syncSelection();}
  function syncSelection() {
    // 一次只选中一个地点。搜索时不必为目录中每个地点回溯父链、遍历地图点。
    const highlightedMapRootId=selectedPlaceId?mapAnchor(selectedPlaceId):null;
    for(const[id,node]of markers)node.setAttribute('aria-pressed',String(id===highlightedMapRootId));
    for(const node of areas?.children??[])node.setAttribute('aria-pressed',String([browse?.scopeId,highlightedMapRootId?null:selectedPlaceId].includes(node.getAttribute('data-scope-id'))));
    for(const entries of [rootEntries,outsideEntries])for(const[id,{group,summary}]of entries){
      const selected=String(id===selectedPlaceId);
      if(group.getAttribute('data-selected')===selected)continue;
      summary.setAttribute('aria-current',selected);group.setAttribute('data-selected',selected);
    }
  }
  function expandTo(id) {
    const outside=!sheets.placeSheets.get(id),entries=outside?outsideEntries:rootEntries;
    for(const node of [...placeAncestors(id),byId.get(id)])if(entries.has(node.entityId))openIds.add(node.entityId);
    if(outside){outsideOpen=true;drawer.open=true;}
    filterTree();chooseChild(id);
  }
  function selectRoot(id) {
    closeUserAvatar();
    if(!byId.has(id))return;
    const sheetId=sheets.placeSheets.get(id);
    if(!sheetId&&!outsideEntries.has(id))return;
    if(sheetId&&sheetId!==activeSheetId)selectSheet(sheetId);
    openIds.clear();outsideOpen=false;query='';search.value='';
    if(sheetId&&!rootEntries.has(id)){
      const path=new Set([id,...placeAncestors(id).map(node=>node.entityId)]);
      browseScopeId=browseFor(undefined).treeRootIds.some(root=>path.has(root))?undefined:null;
      renderData();update();
    }
    expandTo(id);
  }
  function selectScope(id) {
    closeUserAvatar();
    browseScopeId=id;query='';search.value='';selectedPlaceId=null;openIds.clear();outsideOpen=false;
    if(browse?.scopeId===browseFor(id).scopeId)filterTree();else renderData();update();
  }
  function clearOnBlank(event) {
    for(let node=event.target;node&&node!==page;node=node.parentNode){
      const tag=String(node.tagName??node.tag??'').toLowerCase(),classes=String(node.className??'').split(/\s+/u);
      if(['button','summary','a','input','textarea','select','label','p','h3','small'].includes(tag)
        ||classes.some(name=>['qqj-inline-select','qqj-profile-menu','qqj-window-tags'].includes(name)))return;
    }
    selectScope(undefined);
  }
  function locate(id) {
    const place=byId.get(id);if(!place)return;
    selectRoot(id);
    const entry=(sheets.placeSheets.get(id)?rootEntries:outsideEntries).get(id);entry?.summary?.scrollIntoView?.({block:'nearest'});
  }
  function treeNode(id,registry,treeById) {
    const node=byId.get(id),childIds=treeById.get(id).childEntityIds,context=registry===outsideEntries&&Boolean(sheets.placeSheets.get(id));
    const childMap=registry===rootEntries&&sheets.placeSheets.get(id)!==activeSheetId;
    const links=context||childMap?[placeLink(id,'进入地图')]:childMapLinks(id);
    const hasContent=childIds.length||links.length||node.features.length||(node.worldInfoDescriptions??[]).length||(node.relations??[]).length;
    const group=el('details',`qqj-window-entry${childIds.length?' qqj-window-parent':' qqj-window-leaf'}${hasContent?' qqj-window-has-content':''}`),summary=el('summary','qqj-window-summary');
    const icon=el('span','qqj-window-title-icon');icon.innerHTML=qianchuangIcon(registry===outsideEntries?(childIds.length?'Folder':'FileText'):'place');summary.append(icon,el('span','qqj-window-entry-name',currentSheet()?.kind==='sites'&&registry===rootEntries&&!treeById.get(id).parentEntityId?placePath(node):node.displayName));
    if(!context&&dialog?.custom&&runtime.savePlace)summary.append(placeOperationMenu(node));
    group.setAttribute('data-place-id',id);summary.setAttribute('data-place-id',id);group.open=openIds.has(id);
    summary.addEventListener('click',()=>{if(!query.trim()){if(group.open)openIds.delete(id);else openIds.add(id);}if(!context)chooseChild(id);});group.addEventListener('toggle',()=>{if(!query.trim()){if(group.open)openIds.add(id);else openIds.delete(id);}});
    const detail=el('div','qqj-window-inline-detail');
    if(!context)textFor(node,detail);
    if(links.length){const nav=el('div','qqj-window-place-links');nav.append(...links);detail.append(nav);}
    group.append(summary,detail);registry.set(id,{group,summary});
    if(childIds.length){const children=el('div','qqj-window-children');for(const child of childIds)children.append(treeNode(child,registry,treeById));group.append(children);}return group;
  }
  function filterTree() {
    const words=query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean),visibleMap=new Set(),visibleOutside=new Set(),otherMatches=[];
    if(words.length)for(const node of byId.values()){
      const path=[...placeAncestors(node.entityId),node],names=path.flatMap(place=>[place.displayName,...(place.aliases??[])]);
      const haystack=[...names,...node.features.map(item=>item.text),...(node.worldInfoDescriptions??[]).map(item=>item.text)].join(' ').toLocaleLowerCase();
      if(!words.every(word=>haystack.includes(word)))continue;
      const id=node.entityId,insideMap=Boolean(sheets.placeSheets.get(id)),entries=insideMap?rootEntries:outsideEntries;
      if(entries.has(id)){for(const place of path)(insideMap?visibleMap:visibleOutside).add(place.entityId);}
      else if(sheets.placeSheets.get(id))otherMatches.push(placeLink(id,placePath(node)));
    }
    for(const [entries,visible]of [[rootEntries,visibleMap],[outsideEntries,visibleOutside]])for(const [id,{group}]of entries){group.hidden=Boolean(words.length)&&!visible.has(id);group.open=words.length?visible.has(id):openIds.has(id);}
    drawer.open=words.length?visibleOutside.size>0:outsideOpen;
    searchResults.hidden=!otherMatches.length;searchResults.replaceChildren(...otherMatches);
    searchClear.hidden=!query;syncSelection();
  }
  function renderTree() {
    visitMenus(rootRegion,'unregister');rootEntries=new Map();
    const nodes=browse.treeRootIds.map(id=>{const node=treeNode(id,rootEntries,displayById);node.className+=' qqj-window-top-level';return node;});
    rootRegion.hidden=!nodes.length;rootRegion.replaceChildren(...nodes);visitMenus(rootRegion,'register');
  }
  function renderNavigation() {
    const trail=el('div','qqj-window-breadcrumbs'),root=currentSheet()?.rootPlaceId;
    for(const node of placeAncestors(root))trail.append(sheets.placeSheets.get(node.entityId)||outsideEntries.has(node.entityId)
      ?placeLink(node.entityId):el('span','qqj-window-scope-text',node.displayName));
    for(const id of browse.trail)trail.append(button('qqj-window-scope-link',byId.get(id).displayName,()=>selectScope(id)));
    const actions=el('div','qqj-window-navigation-actions');
    if(browse.scopeId){
      if(dialog?.custom&&runtime.savePlace)actions.append(placeOperationMenu(byId.get(browse.scopeId)));
      actions.append(...childMapLinks(browse.scopeId));
    }
    visitMenus(navigation,'unregister');navigation.replaceChildren(trail,actions);navigation.hidden=!trail.children.length&&!actions.children.length;visitMenus(navigation,'register');
  }
  function renderData() {
    if(sheets!==sheetProjection){
      sheets=sheetProjection;
      byId=sheets.byId??new Map((snapshot.places??[]).map(node=>[node.entityId,node]));
      outsideSnapshot=snapshotForCitySheet(snapshot,sheets,null);
    }
    if(!sheets.sheets.some(sheet=>sheet.id===activeSheetId)){activeSheetId=sheets.defaultSheetId;browseScopeId=undefined;}
    sheetSnapshot=activeSheetId?snapshotForCitySheet(snapshot,sheets,activeSheetId):outsideSnapshot;
    const drawerIds=outsideSnapshot.outsideRootIds;
    displayById=new Map(sheetSnapshot.places.map(node=>[node.entityId,node]));
    mapBrowse=browseFor(undefined);browse=browseScopeId===undefined?mapBrowse:browseFor(browseScopeId);
    if(currentSheet()?.rootPlaceId&&!browse.treeRootIds.length)browse={...browse,treeRootIds:[currentSheet().rootPlaceId]};
    renderSheets();drawBasemap();
    const user=snapshot.userPosition,userAnchor=userMapAnchor();
    const nextMarkerKey=JSON.stringify([activeSheetId,currentSheet()?.assetId??basemap,mapBrowse.groups.map(group=>[group.entityId,byId.get(group.entityId)?.displayName,group.siteIds.map(id=>[id,byId.get(id)?.displayName])]),[userAnchor,Boolean(userAnchor&&user?.isCurrent)]]);
    if(nextMarkerKey!==markerKey){
      closeUserAvatar(true);userAvatar=null;
      markerKey=nextMarkerKey;markers=new Map();visitMenus(areas,'unregister');areas.replaceChildren();points.replaceChildren();
      const real=CITY_MAPS[currentSheet()?.assetId],layout=real?citySchematicLayout(real.id,mapBrowse.groups):qianchuangMapLayout(basemap,mapBrowse.groups,byId);
      regions.innerHTML=`<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${layout.filter(region=>region.contour).map(region=>`<path class="qqj-window-region-outline" d="${region.contours.map(ring=>`M${ring.map(point=>point.join(',')).join('L')}Z`).join('')}" fill-rule="evenodd"/>`).join('')}</svg>`;
      for(const region of layout){
        if(region.entityId&&region.labelBox){
          const node=byId.get(region.entityId),label=button('qqj-window-area-open',node.displayName,()=>selectScope(region.entityId)),safe=region.labelBox;
          const x=safe.x+safe.w/2,y=safe.y+safe.h/2,align=x<30?'start':x>70?'end':'center';
          const available=align==='start'?100-x:align==='end'?x:2*Math.min(x,100-x);
          label.setAttribute('data-scope-id',region.entityId);label.setAttribute('data-label-align',align);label.setAttribute('title',node.displayName);
          label.style.left=`${x}%`;label.style.top=`clamp(calc(.7em + 3px),${y}%,calc(100% - .7em - 3px))`;
          label.style.setProperty('--qqj-window-area-width',`${available}cqw`);areas.append(label);
        }
        for(const {id,x,y} of region.points){
          const marker=button('qqj-window-marker','',()=>{const current=snapshot.userPosition;if(sheets.placeSheets.get(id)!==activeSheetId){selectRoot(id);return;}if(userMapAnchor()===id){const sheetBefore=activeSheetId;if(userAvatar?.marker!==marker||!userAvatar.open)selectRoot(current.placeEntityId);if(activeSheetId===sheetBefore)toggleUserAvatar(marker);}else selectRoot(id);});
          marker.setAttribute('aria-label',byId.get(id).displayName);marker.setAttribute('data-place-id',id);marker.setAttribute('data-label-align',x<30?'start':x>70?'end':'center');marker.setAttribute('data-label-above',String(y>70));marker.style.left=`${x}%`;marker.style.top=`${y}%`;const isUser=userAnchor===id,symbol=el('span',isUser?'qqj-window-current-pin':'qqj-window-dot');if(isUser){const label=userPositionLabel();marker.setAttribute('data-user-position',user.isCurrent?'current':'last');marker.setAttribute('aria-expanded','false');marker.setAttribute('aria-label',`${label}，展开用户头像`);marker.style.setProperty('--qqj-window-user-label-width',`${x<30?100-x:x>70?x:2*Math.min(x,100-x)}cqw`);symbol.innerHTML=qianchuangIcon('place');symbol.setAttribute('role','img');symbol.setAttribute('aria-label',label);symbol.setAttribute('title',label);}marker.append(symbol,el('span','qqj-window-marker-label',isUser?userPositionLabel():byId.get(id).displayName));points.append(marker);markers.set(id,marker);
        }
      }
      map.classList?.toggle?.('empty',!mapBrowse.pinIds.length);if(!mapBrowse.pinIds.length)points.append(el('p','qqj-window-map-empty',snapshot.places.length?'暂无场地点位，可浏览下方地点资料。':'尚无已记录地点。'));
    }
    if(userAnchor){
      const marker=markers.get(userAnchor),label=userPositionLabel();
      // A new room in the same visible site reuses its marker and open avatar.
      if(marker){marker.children[1].textContent=label;marker.children[0].setAttribute('aria-label',label);marker.children[0].setAttribute('title',label);marker.setAttribute('aria-label',`${label}，${marker.getAttribute('data-avatar-open')==='true'?'收起':'展开'}用户头像`);}
    }
    const nextPositionKey=JSON.stringify([user,byId.get(user?.placeEntityId)?.displayName]);
    if(nextPositionKey!==positionKey){positionKey=nextPositionKey;position.replaceChildren();
      if(user?.placeEntityId&&byId.has(user.placeEntityId)&&user.status!=='leftUnknown')position.append(button('qqj-window-position',userPositionLabel(),()=>locate(snapshot.userPosition?.placeEntityId)));
      if(user?.status==='leftUnknown')position.append(el('p','settings-hint','已离开，去向未知。'));position.hidden=!position.children.length;
    }
    renderTree();outsideEntries=new Map();
    drawer.hidden=!drawerIds.length;drawerHead.textContent=`地图外地点（${sheets.outside.size}）`;
    const outsideById=new Map(outsideSnapshot.places.map(node=>[node.entityId,node]));
    visitMenus(directory,'unregister');directory.replaceChildren(...drawerIds.map(id=>treeNode(id,outsideEntries,outsideById)));renderNavigation();filterTree();
  }
  function update() {
    if(!container)return;
    const base=runtime.getQianchuangSnapshot();resetChat(base.chatId ?? null);
    const nextCatalogRevision=qianchuangMapCatalogRevision();
    if(catalogRevision!==nextCatalogRevision){
      catalogRevision=nextCatalogRevision;sheetProjectionSource=null;basemapGeometry=null;assetDrawKey=null;markerKey=null;renderedRevision=null;
    }
    if(!sheetProjectionSource||sheetProjectionSource.chatId!==base.chatId||sheetProjectionSource.projectionRevision!==base.projectionRevision
      ||sheetProjectionSource.places!==base.places||sheetProjectionSource.mapRootIds!==base.mapRootIds
      ||sheetProjectionSource.unassignedPlaceIds!==base.unassignedPlaceIds||sheetProjectionSource.userPosition!==base.userPosition){
      sheetProjectionSource=base;sheetProjection=projectQianchuangSheets(base);
    }
    const chosen=settings?.get?.()?.qianchuangBasemaps?.[chatId],projection=sheetProjection,sheet=projection.sheets.find(sheet=>sheet.id===activeSheetId)??projection.sheets.find(sheet=>sheet.id===projection.defaultSheetId),hint=base.places.find(place=>place.entityId===sheet?.rootPlaceId),automatic=hint?.mapStyle?selectQianchuangMapAsset({entityId:hint.entityId,style:hint.mapStyle,layout:hint.mapLayout,previousAssetId:sheet?.mapAssetId}):QIANCHUANG_MAP_ASSETS[sheet?.mapAssetId]?.id;
    const selectedBasemap=QIANCHUANG_BASEMAPS[chosen]||QIANCHUANG_MAP_ASSETS[chosen]?chosen:(QIANCHUANG_MAP_ASSETS[automatic]?automatic:null)??(QIANCHUANG_BASEMAPS[base.mapStyle]?base.mapStyle:qianchuangMapCandidates(hint?.mapStyle??base.mapStyle)[0]?.id??'modern');
    const nextBasemap=legacyBasemapAssets[selectedBasemap]??selectedBasemap;
    const styleChanged=basemap!==nextBasemap;basemap=nextBasemap;
    const needsRender=styleChanged||renderedRevision!==base.projectionRevision;
    snapshot=base;
    if(needsRender){renderedRevision=base.projectionRevision;renderData();}
    const status=failure?'error':preparing?'loading':snapshot.status;
    health.className=`qqj-page-health ${['error','needsReview'].includes(status)?'error':status==='ready'||status==='empty'?'healthy':'checking'}`;
    const copy=failure ?? snapshot.error ?? (status==='disabled'?'千千结已关闭':status==='loading'?'正在读取地点资料':status==='ready'?
      (!snapshot.syncing&&organizationNotice||`${snapshot.places.length} 处地点 · 当前范围 ${browse?.pinIds.length??0} 处场地`)
      :status==='empty'?'尚无地点，可点“初始化”补入世界书地点，或继续对话记录。':'当前聊天尚无地点资料。');
    health.textContent=copy;
  }
  function mount(target) {
    if(typeof sanitizeMapSvg==='function')startQianchuangMapCatalog({genericAssets:QIANCHUANG_MAP_ASSETS,cityAssets:CITY_MAPS,sanitizeSvg:sanitizeMapSvg});
    closeUserAvatar(true);userAvatar=null;operationMenus.deactivate();container=target;page=el('section','qqj-window-page');health=el('div','qqj-page-health');toolbar=el('div','qqj-window-toolbar');navigation=el('div','qqj-window-navigation');
    const searchRow=el('div','qqj-history-search');search=el('input','settings-input qqj-history-search-input');search.type='search';search.value=query;search.placeholder='搜索地点、描述或层级';search.setAttribute('aria-label',search.placeholder);
    searchClear=button('secondary-action qqj-history-search-clear','清除',()=>{selectScope(undefined);search.focus?.({preventScroll:true});});searchClear.hidden=!query;
    search.addEventListener('input',()=>{query=search.value;selectedPlaceId=null;openIds.clear();const scope=mapBrowse?.scopeId;if(browse?.scopeId!==scope){browseScopeId=undefined;renderData();update();}else filterTree();});searchRow.append(search,searchClear);
    position=el('div','qqj-window-user-position');const actions=el('div','qqj-window-toolbar-actions');toolbar.append(position,actions);page.addEventListener('click',clearOnBlank);page.addEventListener('keydown',event=>{if(event.key==='Escape'&&userAvatar?.open){event.preventDefault?.();event.stopPropagation?.();closeUserAvatar(false,true);}});
    if(runtime.organizePlaces&&dialog?.confirm){
      const syncActions=()=>{for(const [mode,node]of [['initialize',initializeAction],['organize',organizeAction]])if(node){const label=mode==='initialize'?'初始化':'整理';node.textContent=organizationController&&organizationMode===mode?`取消${label}`:label;node.disabled=Boolean(organizationController&&organizationMode!==mode);}};
      const action=mode=>async()=>{
        if(organizationController){if(organizationMode===mode)organizationController.abort();return;}
        clearOrganizationNotice();update();
        const owner=chatId,startedEpoch=epoch;
        const label=mode==='initialize'?'初始化':'整理',controller=new AbortController();organizationController=controller;organizationMode=mode;syncActions();
        try{
          const body=mode==='initialize'?'通读当前允许读取的世界书，补入尚未登记的地点与明确层级。有可处理材料时调用摘要模型，保留已有剧情变化、人工修订和删除。可重复使用。':'根据已有地点及其已保存来源，先核对未归属地点，再校对归属、简介、设施与底图，合并同一地点的别名和重复资料。可补明确缺失上级，清理明确已离场且无后续用途的一次性临时地点。沿同一次摘要模型调用，保留人工修订。';
          if(!await dialog.confirm({title:`${label}地点`,body,confirmText:label,cancelText:'取消'})||controller.signal.aborted)return;
          const result=await runtime.organizePlaces({mode,signal:controller.signal,...(mode==='organize'?{unassignedPlaceIdsFor:unassignedQianchuangPlaceIds}:{})});
          if(mode==='organize'&&['saved','unchanged'].includes(result?.status)&&active&&epoch===startedEpoch
            &&!controller.signal.aborted&&runtime.getQianchuangSnapshot().chatId===owner)showOrganizationNotice(result);
          if(result?.status==='skipped')await dialog.info?.({title:`${label}地点`,body:result.reason==='no-worldbook'?'当前允许读取的世界书没有可用条目。':result.reason==='no-places'?'当前没有可整理的地点。可先初始化或继续对话记录。':'地点资料已变化，本次结果未保存，请重新操作。'});
        }catch(error){if(error?.name!=='AbortError')await dialog.info?.({title:`${label}失败`,body:publicErrorMessage(error,{fallback:`地点${label}失败，原资料已保留。`})});}
        finally{if(organizationController===controller){organizationController=null;organizationMode=null;}syncActions();}
      };
      initializeAction=button('secondary-action compact qqj-window-initialize','初始化',action('initialize'));initializeAction.setAttribute('data-place-initialize','');initializeAction.setAttribute('title','从允许的世界书补充尚未登记地点，保留现有资料');
      organizeAction=button('secondary-action compact qqj-window-organize','整理',action('organize'));organizeAction.setAttribute('data-place-organize','');organizeAction.setAttribute('title','整理已有地点及其已保存来源，补齐明确缺失上级');
      actions.append(initializeAction,organizeAction);syncActions();
    }
    if(dialog?.custom&&runtime.createPlace){const add=button('secondary-action compact qqj-window-add','新增',()=>openPlaceEditor());add.setAttribute('data-place-create','');actions.append(add);}
    map=el('div','qqj-window-map');regions=el('div','qqj-window-regions');areas=el('div','qqj-window-areas');points=el('div','qqj-window-points');copyright=el('small','qqj-window-copyright');contents=el('div','qqj-window-contents');
    markerKey=null;positionKey=null;assetDrawKey=null;rootRegion=el('section','qqj-window-active-place');drawer=el('details','qqj-window-unassigned');drawerHead=el('summary','qqj-window-unassigned-summary');directory=el('div','qqj-window-directory');drawerHead.addEventListener('click',()=>{outsideOpen=!drawer.open;});drawer.addEventListener('toggle',()=>{outsideOpen=drawer.open;});drawer.append(drawerHead,directory);contents.append(rootRegion,drawer);
    mapGroup=el('div','qqj-window-map-group');const viewport=el('div','qqj-window-map-viewport');viewport.append(map);mapGroup.append(viewport,copyright);
    searchResults=el('section','qqj-window-search-results');searchResults.setAttribute('aria-label','按路径定位搜索结果');searchResults.hidden=true;
    sheetRow=el('div','qqj-window-sheet-row');page.append(health,searchRow,searchResults,toolbar,sheetRow,mapGroup,navigation,contents);container.replaceChildren(page);renderedRevision=null;update();
  }
  async function activate() {
    if(active){update();return {status:snapshot.status};}active=true;visitMenus(page,'register');operationMenus.activate();const mine=++epoch;
    unsubscribe=runtime.subscribe(()=>{if(active)update();});
    unsubscribeCatalog=subscribeQianchuangMapCatalog(()=>{if(active){renderedRevision=null;sheetProjectionSource=null;basemapGeometry=null;assetDrawKey=null;markerKey=null;update();}});preparing=true;failure=null;update();
    try{
      const session=sessionStateProvider?.();
      if(session?.status==='error')throw session.error;
      if(['idle','preparing'].includes(session?.status)&&prepareSession){const result=await prepareSession();if(!active||mine!==epoch)return {status:'stale'};if(result?.status!=='ready')return result;}
      if(!active||mine!==epoch)return {status:'stale'};
      if(!snapshot.chatId&&!sessionStateProvider)return {status:'empty'};
      const result=await runtime.prepareCurrent({preferCached:true});if(!active||mine!==epoch)return {status:'stale'};update();return result;
    }catch(error){if(active&&mine===epoch)failure=publicErrorMessage(error,{fallback:'地点资料暂时无法读取，请重试。'});return {status:'error'};}
    finally{if(active&&mine===epoch){preparing=false;update();}}
  }
  function deactivate(){clearOrganizationNotice();closeUserAvatar(true);if(sheetSwitcher)sheetScrollLeft=Number(sheetSwitcher.scrollLeft)||0;sheetSwitcher=null;operationMenus.deactivate();active=false;epoch++;unsubscribe?.();unsubscribe=null;unsubscribeCatalog?.();unsubscribeCatalog=null;}
  return Object.freeze({mount,activate,deactivate,locate});
}
