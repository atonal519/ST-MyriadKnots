import {projectQianchuangBrowse} from '../src/ui/qianchuang-browse.js';
import {CITY_MAPS,citySchematicLayout,createCityMapLoader} from '../src/ui/qianchuang-city-maps.js';
import test from 'node:test';import assert from 'node:assert/strict';
import {projectQianchuangSheets,snapshotForCitySheet,placeMapLevel,unassignedQianchuangPlaceIds} from '../src/ui/qianchuang-city-sheets.js';

test('196城市普通建筑与明确独立舰星共存，不以城市祖先吞独立范围',()=>{
 const s=snapshot([p('seoul','首尔特别市',null,{mapLevel:'city'}),p('home','城内宿舍','seoul',{mapLevel:null,mapRole:'site'}),p('ship','独立巨舰','seoul',{mapLevel:'scope'}),p('deck','甲板','ship',{mapRole:'area'}),p('planet','独立星球','seoul',{mapLevel:'scope'}),p('base','基地','planet',{mapRole:'site'})]),before=structuredClone(s),r=projectQianchuangSheets(s);
 assert.deepEqual(r.sheets.map(sheet=>sheet.id),['seoul','ship','planet']);assert.equal(r.sheets[0].assetId,'seoul');assert.equal(r.placeSheets.get('home'),'seoul');assert.equal(r.placeSheets.get('deck'),'ship');assert.equal(r.placeSheets.get('base'),'planet');assert.deepEqual(s,before);
});

test('国家和独立范围按父链分图，仅有说明的范围留在父图',()=>{
 const s=snapshot([p('realm','王国',null,{mapLevel:'country'}),p('city','首府','realm',{mapLevel:'city'}),p('city-site','馆','city',{mapRole:'site'}),p('north','北地','realm',{mapLevel:'scope',mapRole:'area'}),p('fort','堡垒','north',{mapRole:'site'}),p('coast','海岸','realm',{mapLevel:'scope',features:[{text:'海岸有绵延崖壁。'}]}),p('empty','未说明范围',null,{mapLevel:'scope'}),p('empty-city','空城',null,{mapLevel:'city'}),p('ship','移动设施',null,{mapLevel:'scope'}),p('deck','甲板','ship',{mapRole:'area'}),p('nested','内部独立城','deck',{mapLevel:'city'}),p('room','内城场地','nested',{mapRole:'site'})]);s.userPosition.placeEntityId='fort';const before=structuredClone(s),projection=projectQianchuangSheets(s);
 assert.deepEqual(projection.sheets.map(sheet=>sheet.id),['realm','city','north','ship','nested']);assert.equal(projection.defaultSheetId,'north');assert.equal(projection.placeSheets.get('room'),'nested');assert.equal(projection.placeSheets.get('empty'),null);
 const outside=snapshotForCitySheet(s,projection,null),realm=snapshotForCitySheet(s,projection,'realm');assert.ok(realm.places.some(node=>node.entityId==='coast'&&node.parentEntityId==='realm'&&node.features.length));assert.deepEqual(projectQianchuangBrowse(realm).pinIds,['city','north','coast']);assert.deepEqual(projectQianchuangBrowse(outside).pinIds,[]);assert.deepEqual(projection.sheets.find(page=>page.id==='ship').entryIds,['nested']);assert.deepEqual(s,before);
});
const p=(id,name,parent=null,extra={})=>({entityId:id,displayName:name,aliases:[],parentEntityId:parent,childEntityIds:[],features:[],relations:[],...extra});
const snapshot=places=>{const by=new Map(places.map(n=>[n.entityId,n]));for(const n of places)if(by.has(n.parentEntityId))by.get(n.parentEntityId).childEntityIds.push(n.entityId);return{places,mapRootIds:places.filter(n=>!n.parentEntityId).map(n=>n.entityId),unassignedPlaceIds:[],userPosition:{placeEntityId:'sh-room'}}};
test('空城市留在父地图，出现可定位场地后仍可从父图进入独立地图',()=>{
 const s=snapshot([
  p('world','世界',null,{mapLevel:'scope'}),p('field','平原','world',{mapRole:'area'}),p('pass','山口','field',{mapRole:'site'}),
  p('edge','北地','field',{mapLevel:'scope'}),p('city','边城','edge',{mapLevel:'city'}),
  p('other','港城','field',{mapLevel:'city'}),p('pier','码头','other',{mapRole:'site'}),p('loose','孤点'),
 ]);
 s.unassignedPlaceIds=['loose'];
 const before=structuredClone(s),projection=projectQianchuangSheets(s);
 assert.deepEqual(projection.sheets.map(x=>x.id),['world','edge','other']);
 assert.equal(projection.placeSheets.get('city'),'edge');
 const world=snapshotForCitySheet(s,projection,'world'),outside=snapshotForCitySheet(s,projection,null);
 assert.deepEqual(world.places.find(x=>x.entityId==='field').childEntityIds,['pass','edge','other']);
 assert.deepEqual(outside.outsideRootIds,['loose']);
 assert.deepEqual(projectQianchuangBrowse(world).pinIds,['pass','edge','other']);
 assert.deepEqual(projectQianchuangBrowse(snapshotForCitySheet(s,projection,'edge')).pinIds,['city']);
 assert.deepEqual(unassignedQianchuangPlaceIds(s),['loose']);
 assert.deepEqual(s,before);
 const next=snapshot([...s.places.map(n=>({...n,childEntityIds:[]})),p('gate','城门','city',{mapRole:'site'})]);
 const changed=projectQianchuangSheets(next);
 assert.equal(changed.placeSheets.get('city'),'city');
 assert.equal(next.places.find(x=>x.entityId==='city').parentEntityId,'edge');
 assert.deepEqual(projectQianchuangBrowse(snapshotForCitySheet(next,changed,'city')).pinIds,['gate']);
});

test('普通范围、独立场地和城市共存，房间锚最近场地且真实归属保持',()=>{
 const s=snapshot([
  p('cn','中国'),p('sh','上海','cn'),p('hall','大厅','sh',{mapRole:'site'}),
  p('village','A村'),p('store','店','village'),p('room','内室','store'),
  p('hotel','酒店',null,{mapRole:'site'}),p('hotel-room','内室','hotel',{mapRole:'interior'}),
  p('cafe','咖啡公社',null,{mapRootEntityId:'cafe',mapRole:'site'}),
  p('loose','孤点'),p('empty','空城',null,{mapLevel:'city'}),
 ]),before=structuredClone(s);
 s.userPosition={placeEntityId:'room',isCurrent:true};
 const projection=projectQianchuangSheets(s);
 assert.deepEqual(projection.sheets.map(page=>page.id),['village','cn','sh','local-sites']);
 for(const [id,expected]of [['room','village'],['hotel-room','local-sites'],['cafe','local-sites'],['loose',null],['empty',null]])assert.equal(projection.placeSheets.get(id),expected);
 assert.deepEqual(projectQianchuangBrowse(snapshotForCitySheet(s,projection,'village')).pinIds,['store']);
 assert.deepEqual(projectQianchuangBrowse(snapshotForCitySheet(s,projection,'local-sites')).pinIds,['hotel','cafe']);
 assert.deepEqual(snapshotForCitySheet(s,projection,null).outsideRootIds,['loose','empty']);
 assert.deepEqual(s.places,before.places);
 const withoutCity=snapshot(s.places.filter(node=>!['cn','sh','hall'].includes(node.entityId)).map(node=>({...node,childEntityIds:[]})));
 assert.equal(projectQianchuangSheets(withoutCity).placeSheets.get('room'),'village');
});

test('国家与共同上级各图保留原始顺序，孤点和无所属室内树收录地图外',()=>{
 const s=snapshot([
  p('world','世界'),p('country','中国','world',{mapLevel:'country'}),p('second','后出现乙','country',{mapRole:'site'}),p('first','先显示甲','country',{mapRole:'site'}),
  p('empty','北京','country'),p('interior','二楼',null,{mapRole:'interior'}),p('room','卧室','interior',{mapRole:'interior'}),p('loose','孤点'),
 ]);
 s.places.find(p=>p.entityId==='country').childEntityIds=['first','second','empty'];
 s.unassignedPlaceIds=['loose'];
 const projection=projectQianchuangSheets(s),outside=snapshotForCitySheet(s,projection,null);
 assert.deepEqual(projection.sheets.map(page=>page.id),['world','country']);
 assert.deepEqual(outside.outsideRootIds,['interior','loose']);
 const world=snapshotForCitySheet(s,projection,'world'),country=snapshotForCitySheet(s,projection,'country');
 assert.deepEqual(world.places.find(p=>p.entityId==='world').childEntityIds,['country']);
 assert.deepEqual(country.places.find(p=>p.entityId==='country').childEntityIds,['first','second','empty']);
 assert.deepEqual(projectQianchuangBrowse(country).pinIds,['first','second','empty']);
 assert.deepEqual(outside.places.find(p=>p.entityId==='room').parentEntityId,'interior');
 assert.deepEqual(projectQianchuangBrowse(outside).pinIds,[]);
 assert.deepEqual(unassignedQianchuangPlaceIds(s),['loose']);
});

test('人工普通null压住旧名推断，室内同名不冒充城市；真实共同父单独成页',()=>{
 const s=snapshot([p('a','上海',null,{mapLevel:null}),p('b','东京',null,{mapRole:'interior'}),p('c','牵星号',null,{mapRole:'area'}),p('d','长乐区','c',{mapRole:'area'})]);
 assert.equal(placeMapLevel(s.places[0]),null);assert.equal(placeMapLevel(s.places[1]),null);
 const r=projectQianchuangSheets(s);assert.deepEqual(r.sheets.map(page=>page.id),['c']);assert.deepEqual(snapshotForCitySheet(s,r,null).outsideRootIds,['a','b']);
});

test('显式城市覆盖旧场地展示类型，保留源地点和真实父关系',()=>{
 const s=snapshot([p('country','中国'),p('city','未知城','country',{mapRole:'site',mapLevel:'city'}),p('site','车站','city',{mapRole:'site'})]),r=projectQianchuangSheets(s),v=snapshotForCitySheet(s,r,'city');
 assert.deepEqual(projectQianchuangBrowse(v,'city').pinIds,['site']);assert.equal(s.places[1].mapRole,'site');assert.equal(s.places[1].parentEntityId,'country');
});
test('十城常见5区11点示意中心窄屏可点且无随机区域轮廓，超过组数不重复区名框',()=>{for(const [id,city]of Object.entries(CITY_MAPS)){const groups=[3,2,2,1,1,2].map((n,i)=>({entityId:i===5?null:'area'+i,siteIds:Array.from({length:n},(_,j)=>i+'-'+j)})),layout=citySchematicLayout(id,groups),points=layout.flatMap(r=>r.points);assert.equal(new Set(points.map(p=>p.x+','+p.y)).size,11);for(let i=0;i<points.length;i++)for(let j=0;j<i;j++)assert.ok(Math.max(Math.abs(points[i].x-points[j].x)*2.53,Math.abs(points[i].y-points[j].y)*2.53*city.height/city.width)>22,id);assert.ok(layout.every(r=>r.contours.length===0));const many=citySchematicLayout(id,Array.from({length:12},(_,i)=>({entityId:'a'+i,siteIds:[]})));assert.ok(many.slice(city.groups.length).every(r=>r.labelBox===null));}});
test('可信城市loader以实际模块位置解析本地资源并复用一次Promise',async()=>{let calls=[];const load=createCityMapLoader({moduleUrl:'https://local.test/scripts/extensions/third-party/Renamed/dist/qqj-app.js',fetchImpl:async url=>{calls.push(url);return{ok:true,text:async()=>'<svg></svg>'}}});const a=load('seoul'),b=load('seoul');assert.equal(a,b);assert.equal(await a,'<svg></svg>');assert.equal(calls.length,1);assert.ok(calls[0].startsWith('https://local.test/scripts/extensions/third-party/Renamed/assets/maps-real/seoul.svg?v='));});
test('城市常用规范全称沿现有七城目录识别，不把长名称任意截成城市',()=>{
 for(const [name,want] of [['首尔特别市','seoul'],['首爾特別市','seoul'],['北京市','beijing'],['上海市','shanghai'],['廣州市','guangzhou'],['东京都','tokyo'],['纽约市','new-york'],['洛杉矶市','los-angeles']]){
  const r=projectQianchuangSheets(snapshot([p('city',name,null,{mapRole:'area'}),p('site','场地','city',{mapRole:'site'})]));assert.equal(r.sheets[0].assetId,want,name);
 }
 assert.equal(placeMapLevel(p('shop','首尔特别市纪念品店',null,{mapRole:'site'})),null);
});
test('旧树绑定地点的source.references直接地址只补背景，保原sheet与共同父',()=>{
 const source={quote:'本区资料',references:[{quote:'本区资料'},{quote:'首尔特别市龙山区汉南洞'}]},s=snapshot([p('district','汉南洞',null,{mapRole:'area',features:[{text:'已有设施',source}]}),p('site','场地','district',{mapRole:'site'}),p('loose','独立场地',null,{mapRole:'site'})]),before=structuredClone(s),r=projectQianchuangSheets(s);
 assert.deepEqual(r.sheets.map(page=>[page.id,page.assetId,page.placeIds]),[['district','seoul',['district','site']]]);assert.deepEqual([...r.placeSheets],[['district','district'],['site','district'],['loose',null]]);assert.deepEqual(s,before);assert.deepEqual(projectQianchuangBrowse(s),projectQianchuangBrowse(before));
 const district=s.places[0];district.features[0].source={quote:'首尔特别市龙山区汉南洞'+('联合大道支线路段'.repeat(20))+'路123号3栋15层1502室'};assert.equal(projectQianchuangSheets(s).sheets[0].assetId,'seoul','完整长地址仍可选背景');
});
test('普通城市提及、别处地址、人工普通与多个城市不替旧树选背景',()=>{
 const make=quote=>snapshot([p('district','汉南洞',null,{mapRole:'area',features:[{text:'首尔特别市龙山区汉南洞',source:{quote}}]}),p('site','场地','district',{mapRole:'site'})]);
 for(const quote of [undefined,'首尔艺人前往汉南洞','我在首尔见到汉南洞','首尔特别市龙山区清潭洞'])assert.equal(projectQianchuangSheets(make(quote)).sheets[0].assetId,null,String(quote));
 const manual=make('首尔特别市龙山区汉南洞');manual.places[0].mapLevel=null;assert.equal(projectQianchuangSheets(manual).sheets[0].assetId,null);
 const conflict=make('首尔特别市龙山区汉南洞');conflict.places[0].features[0].source.references=[{quote:'首尔特别市龙山区汉南洞'},{quote:'上海市浦东新区汉南洞'}];assert.equal(projectQianchuangSheets(conflict).sheets[0].assetId,null);
 const explicit=snapshot([p('sh','上海',null,{mapRole:'area'}),p('hall','大厅','sh',{mapRole:'site'}),...make('首尔特别市龙山区汉南洞').places]);const r=projectQianchuangSheets(explicit);assert.equal(r.sheets.find(sheet=>sheet.id==='sh').assetId,'shanghai');assert.equal(r.sheets.some(sheet=>sheet.id==='other'),false);assert.equal(r.placeSheets.get('district'),'district');assert.equal(r.sheets.find(sheet=>sheet.id==='district').assetId,'seoul');
});

test('新增三城仅完整别名选图，人工普通和源树保原',()=>{
 for(const[name,want]of[['重庆','chongqing'],['重慶市','chongqing'],['Chongqing','chongqing'],['香港特別行政區','hong-kong'],['Hong Kong','hong-kong'],['名古屋市','nagoya'],['Nagoya','nagoya']]){const source=snapshot([p('city',name),p('site','场地','city',{mapRole:'site'})]),before=structuredClone(source),r=projectQianchuangSheets(source);assert.equal(r.sheets[0].assetId,want,name);assert.deepEqual(source,before);assert.equal(placeMapLevel(p('manual',name,null,{mapLevel:null})),null);}
 for(const name of ['渝','香港路商店','名古屋纪念馆'])assert.equal(placeMapLevel(p('site',name,null,{mapRole:'site'})),null);
});

test('城市常用别名沿完整名称命中，室内名称与人工普通仍保原',()=>{
 const aliases=[["北平","beijing"],["北平市","beijing"],["燕京","beijing"],["Beiping","beijing"],["Peiping","beijing"],["魔都","shanghai"],["申城","shanghai"],["Shanghai City","shanghai"],["羊城","guangzhou"],["穗城","guangzhou"],["Guangzhou City","guangzhou"],["山城","chongqing"],["渝都","chongqing"],["港城","hong-kong"],["香江","hong-kong"],["HK","hong-kong"],["H.K.","hong-kong"],["Hong Kong SAR","hong-kong"],["Hong Kong Special Administrative Region","hong-kong"],["汉城","seoul"],["漢城","seoul"],["汉城市","seoul"],["漢城市","seoul"],["서울시","seoul"],["Hanseong","seoul"],["Seoul City","seoul"],["江户","tokyo"],["江戶","tokyo"],["江戸","tokyo"],["Edo","tokyo"],["Tokio","tokyo"],["Tokyo Metropolis","tokyo"],["とうきょう","tokyo"],["トウキョウ","tokyo"],["大苹果","new-york"],["大蘋果","new-york"],["Big Apple","new-york"],["The Big Apple","new-york"],["N.Y.C.","new-york"],["纽约城","new-york"],["紐約城","new-york"],["NewYork","new-york"],["洛城","los-angeles"],["罗省","los-angeles"],["羅省","los-angeles"],["L.A.","los-angeles"],["City of Los Angeles","los-angeles"],["Nagoya City","nagoya"],["なごや","nagoya"],["ナゴヤ","nagoya"]];
 for(const[name,want]of aliases){
  const source=snapshot([p('city',name),p('site','场地','city',{mapRole:'site'})]),before=structuredClone(source),result=projectQianchuangSheets(source);
  assert.equal(result.sheets[0].assetId,want,name);assert.deepEqual(source,before);
  assert.equal(placeMapLevel(p('room',name,null,{mapRole:'interior'})),null,name);
  assert.equal(placeMapLevel(p('manual',name,null,{mapLevel:null})),null,name);
  assert.equal(placeMapLevel(p('shop',name+'纪念馆',null,{mapRole:'site'})),null,name);
 }
});

test('父图保留独立布局入口，人工普通分类后沿父图浏览，普通室内不分图',()=>{
 const s=snapshot([p('city','主城',null,{mapLevel:'city'}),p('district','北区','city'),p('campus','校园','district',{mapRole:'area',mapStyle:'campus'}),p('library','图书馆','campus',{mapRole:'site'}),p('room','阅览室','library',{mapRole:'interior'})]);
 let projection=projectQianchuangSheets(s),city=snapshotForCitySheet(s,projection,'city');
 assert.deepEqual(projection.sheets.map(page=>page.id),['city','campus']);
 assert.ok(projectQianchuangBrowse(city).pinIds.includes('campus'));
 assert.equal(projection.placeSheets.get('room'),'campus');
 assert.ok(projectQianchuangBrowse(snapshotForCitySheet(s,projection,'campus')).pinIds.includes('library'));
 s.places.find(place=>place.entityId==='campus').mapLevel=null;
 projection=projectQianchuangSheets(s);assert.deepEqual(projection.sheets.map(page=>page.id),['city']);assert.equal(projection.placeSheets.get('room'),'city');
});
