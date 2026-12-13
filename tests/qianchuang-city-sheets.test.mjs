import {projectQianchuangBrowse} from '../src/ui/qianchuang-browse.js';
import {CITY_MAPS,citySchematicLayout,createCityMapLoader} from '../src/ui/qianchuang-city-maps.js';
import test from 'node:test';import assert from 'node:assert/strict';
import {projectQianchuangSheets,snapshotForCitySheet,placeMapLevel} from '../src/ui/qianchuang-city-sheets.js';

test('196城市普通建筑与明确独立舰星共存，不以城市祖先吞独立范围',()=>{
 const s=snapshot([p('seoul','首尔特别市',null,{mapLevel:'city'}),p('home','城内宿舍','seoul',{mapLevel:null,mapRole:'site'}),p('ship','独立巨舰','seoul',{mapLevel:'scope'}),p('deck','甲板','ship',{mapRole:'area'}),p('planet','独立星球','seoul',{mapLevel:'scope'}),p('base','基地','planet',{mapRole:'site'})]),before=structuredClone(s),r=projectQianchuangSheets(s);
 assert.deepEqual(r.sheets.map(sheet=>sheet.id),['seoul','ship','planet']);assert.equal(r.sheets[0].assetId,'seoul');assert.equal(r.placeSheets.get('home'),'seoul');assert.equal(r.placeSheets.get('deck'),'ship');assert.equal(r.placeSheets.get('base'),'planet');assert.deepEqual(s,before);
});

test('scope独立范围最近边界分页，内容叶有页无点，空范围保目录且源树不变',()=>{
 const s=snapshot([p('realm','王国',null,{mapLevel:'country'}),p('city','首府','realm',{mapLevel:'city'}),p('city-site','馆','city',{mapRole:'site'}),p('north','北地','realm',{mapLevel:'scope',mapRole:'area'}),p('fort','堡垒','north',{mapRole:'site'}),p('coast','海岸','realm',{mapLevel:'scope',features:[{text:'海岸有绵延崖壁。'}]}),p('empty','未说明范围',null,{mapLevel:'scope'}),p('empty-city','空城',null,{mapLevel:'city'}),p('ship','移动设施',null,{mapLevel:'scope'}),p('deck','甲板','ship',{mapRole:'area'}),p('nested','内部独立城','deck',{mapLevel:'city'}),p('room','内城场地','nested',{mapRole:'site'})]);s.userPosition.placeEntityId='fort';const before=structuredClone(s),projection=projectQianchuangSheets(s);
 assert.deepEqual(projection.sheets.map(sheet=>sheet.id),['city','north','coast','ship','nested']);assert.equal(projection.defaultSheetId,'north');assert.equal(projection.placeSheets.get('room'),'nested');assert.equal(projection.placeSheets.get('empty'),null);
 const coast=snapshotForCitySheet(s,projection,'coast');assert.deepEqual(coast.places.map(node=>node.entityId),['coast']);assert.deepEqual(projectQianchuangBrowse(coast,'coast').pinIds,[]);assert.deepEqual(s,before);
});
const p=(id,name,parent=null,extra={})=>({entityId:id,displayName:name,aliases:[],parentEntityId:parent,childEntityIds:[],features:[],relations:[],...extra});
const snapshot=places=>{const by=new Map(places.map(n=>[n.entityId,n]));for(const n of places)if(by.has(n.parentEntityId))by.get(n.parentEntityId).childEntityIds.push(n.entityId);return{places,mapRootIds:places.filter(n=>!n.parentEntityId).map(n=>n.entityId),unassignedPlaceIds:[],userPosition:{placeEntityId:'sh-room'}}};
test('有上级的城市未单独分页时随最近地图目录展示，不造点，出现下级后独立分页',()=>{
 const s=snapshot([
  p('world','世界',null,{mapLevel:'scope',mapRole:'area'}),
  p('field','平原','world',{mapRole:'area'}),p('pass','山口','field',{mapRole:'site'}),
  p('edge','北地','field',{mapLevel:'scope',mapRole:'area'}),
  p('city','边城','edge',{mapLevel:'city',mapRole:'site',features:[{kind:'stable',text:'有城市描述。'}]}),
  p('other','港城','field',{mapLevel:'city'}),p('pier','码头','other',{mapRole:'site'}),p('loose','孤点')
 ]);
 s.userPosition={placeEntityId:'city',isCurrent:true};
 const before=structuredClone(s),projection=projectQianchuangSheets(s);
 assert.deepEqual(projection.sheets.map(x=>x.id),['world','other']);
 assert.equal(projection.placeSheets.get('city'),'world');
 const world=snapshotForCitySheet(s,projection,'world'),directory=snapshotForCitySheet(s,projection,null);
 assert.deepEqual(world.places.find(x=>x.entityId==='field').childEntityIds,['pass','edge']);
 assert.deepEqual(world.places.find(x=>x.entityId==='edge').childEntityIds,['city']);
 assert.deepEqual(projectQianchuangBrowse(world).pinIds,['pass']);
 assert.deepEqual(directory.unassignedPlaceIds,['loose']);
 assert.deepEqual(s,before);
 const next=snapshot([...s.places.map(n=>({...n,childEntityIds:[]})),p('gate','城门','city',{mapRole:'site'})]);
 const changed=projectQianchuangSheets(next);
 assert.equal(changed.placeSheets.get('city'),'city');
 assert.equal(snapshotForCitySheet(next,changed,'world').places.some(x=>x.entityId==='city'),false);
 assert.deepEqual(projectQianchuangBrowse(snapshotForCitySheet(next,changed,'city')).pinIds,['gate']);
});

test('未归属只收孤点，目录保整枝和隐藏国家后的父边，定位默认真实页',()=>{
 const s=snapshot([p('a','独立空间甲',null,{mapLevel:'scope',mapRole:'area'}),p('as','甲场地','a',{mapRole:'site'}),p('b','独立空间乙',null,{mapLevel:'scope',mapRole:'area'}),p('bs','乙场地','b',{mapRole:'site'}),p('branch','未知上级',null,{mapRole:'area'}),p('hidden','隐藏国家','branch',{mapLevel:'country'}),p('child','未定场地','hidden',{mapRole:'site'}),p('loose','旧孤点'),p('empty','空城',null,{mapLevel:'city'})]);s.userPosition.placeEntityId='loose';const before=structuredClone(s),r=projectQianchuangSheets(s);
 assert.deepEqual(r.sheets.map(x=>x.id),['a','b']);assert.equal(r.placeSheets.get('loose'),null);assert.equal(r.defaultSheetId,'a');
 const active=snapshotForCitySheet(s,r,'a'),directory=snapshotForCitySheet(s,r,null);assert.deepEqual(projectQianchuangBrowse(active).pinIds,['as']);assert.deepEqual(directory.mapRootIds,[]);assert.deepEqual(directory.directoryRootIds,['branch']);assert.deepEqual(directory.unassignedPlaceIds,['loose','empty']);assert.deepEqual(directory.places.find(n=>n.entityId==='branch').childEntityIds,['child']);assert.equal(directory.places.find(n=>n.entityId==='child').parentEntityId,'branch');assert.deepEqual(projectQianchuangBrowse(directory).pinIds,[]);assert.deepEqual(snapshotForCitySheet(s,r,'other'),directory);assert.deepEqual(s,before);
});
test('183仅国家空城或全未归属只留目录，有正常旧根仍保legacy一图',()=>{
 for(const places of [[p('country','某国',null,{mapLevel:'country'})],[p('empty','空城',null,{mapLevel:'city'})],[p('orphan','孤点')]]){const s=snapshot(places);s.mapRootIds=[];s.unassignedPlaceIds=places.map(n=>n.entityId);const r=projectQianchuangSheets(s),d=snapshotForCitySheet(s,r,null);assert.deepEqual(r.sheets,[]);assert.equal(r.defaultSheetId,null);assert.deepEqual(d.mapRootIds,[]);assert.deepEqual(projectQianchuangBrowse(d).pinIds,[]);}
 const s=snapshot([p('root','旧共同父',null,{mapRole:'area'}),p('site','场地','root',{mapRole:'site'}),p('orphan','孤点')]);s.mapRootIds=['root'];s.unassignedPlaceIds=['orphan'];const r=projectQianchuangSheets(s);assert.deepEqual(r.sheets.map(x=>x.id),['legacy']);assert.equal(snapshotForCitySheet(s,r,'legacy'),s);
});
test('同国跨国与未知city分别成页，国家隐藏且原UUID父链不改',()=>{const s=snapshot([p('cn','中国'),p('bj','北京','cn'),p('bj-site','馆','bj',{mapRole:'site'}),p('sh','上海','cn'),p('sh-room','客房','sh',{mapRole:'interior'}),p('kr','韩国',null,{mapLevel:'country'}),p('su','首尔','kr'),p('su-site','首尔馆','su'),p('fx','云城',null,{mapLevel:'city'}),p('fx-site','云城馆','fx'),p('loose','散点')]);const before=structuredClone(s),r=projectQianchuangSheets(s);assert.deepEqual(r.sheets.map(x=>x.id),['bj','sh','su','fx']);assert.equal(r.defaultSheetId,'sh');assert.equal(r.placeSheets.get('sh-room'),'sh');assert.equal(r.sheets.find(x=>x.id==='fx').assetId,null);const v=snapshotForCitySheet(s,r,'bj');assert.deepEqual(v.places.map(x=>x.entityId),['bj','bj-site']);assert.equal(v.places[0].parentEntityId,null);assert.deepEqual(s,before);});
test('人工普通null压住旧名推断，室内同名不冒充城市；架空共同父保旧snapshot',()=>{const s=snapshot([p('a','上海',null,{mapLevel:null}),p('b','东京',null,{mapRole:'interior'}),p('c','牵星号',null,{mapRole:'area'}),p('d','长乐区','c',{mapRole:'area'})]);assert.equal(placeMapLevel(s.places[0]),null);assert.equal(placeMapLevel(s.places[1]),null);const r=projectQianchuangSheets(s);assert.equal(r.sheets.length,1);assert.equal(r.sheets[0].id,'legacy');assert.equal(snapshotForCitySheet(s,r,'legacy'),s);});

test('隐藏国家的直属叶子保留在地点目录可编辑，不改真实parent',()=>{const s=snapshot([p('c','中国',null,{mapLevel:'country'}),p('site','车站','c',{mapRole:'site'})]),r=projectQianchuangSheets(s),v=snapshotForCitySheet(s,r,'other');assert.deepEqual(v.mapRootIds,[]);assert.deepEqual(v.directoryRootIds,['site']);assert.deepEqual(v.unassignedPlaceIds,[]);assert.equal(v.places[0].parentEntityId,null);assert.equal(s.places[1].parentEntityId,'c');});

test('跨隐藏国家统一最近可见父边，不重复叶；显式city覆盖旧site容器显示',()=>{let s=snapshot([p('world','世界',null,{mapRole:'area'}),p('country','中国','world',{mapLevel:'country'}),p('site','车站','country',{mapRole:'site'})]),r=projectQianchuangSheets(s),v=snapshotForCitySheet(s,r,'other');assert.deepEqual(v.mapRootIds,[]);assert.deepEqual(v.directoryRootIds,['world']);assert.deepEqual(v.unassignedPlaceIds,[]);assert.equal(v.places.find(p=>p.entityId==='site').parentEntityId,'world');assert.deepEqual(v.places.find(p=>p.entityId==='world').childEntityIds,['site']);s=snapshot([p('city','未知城',null,{mapRole:'site',mapLevel:'city'}),p('site','车站','city',{mapRole:'site'})]);r=projectQianchuangSheets(s);v=snapshotForCitySheet(s,r,'city');assert.deepEqual(projectQianchuangBrowse(v,'city').pinIds,['site']);assert.equal(s.places[0].mapRole,'site');});
test('十城常见5区11点示意中心窄屏可点且无随机区域轮廓，超过组数不重复区名框',()=>{for(const [id,city]of Object.entries(CITY_MAPS)){const groups=[3,2,2,1,1,2].map((n,i)=>({entityId:i===5?null:'area'+i,siteIds:Array.from({length:n},(_,j)=>i+'-'+j)})),layout=citySchematicLayout(id,groups),points=layout.flatMap(r=>r.points);assert.equal(new Set(points.map(p=>p.x+','+p.y)).size,11);for(let i=0;i<points.length;i++)for(let j=0;j<i;j++)assert.ok(Math.max(Math.abs(points[i].x-points[j].x)*2.53,Math.abs(points[i].y-points[j].y)*2.53*city.height/city.width)>22,id);assert.ok(layout.every(r=>r.contours.length===0));const many=citySchematicLayout(id,Array.from({length:12},(_,i)=>({entityId:'a'+i,siteIds:[]})));assert.ok(many.slice(city.groups.length).every(r=>r.labelBox===null));}});
test('可信城市loader以实际模块位置解析本地资源并复用一次Promise',async()=>{let calls=[];const load=createCityMapLoader({moduleUrl:'https://local.test/scripts/extensions/third-party/Renamed/dist/qqj-app.js',fetchImpl:async url=>{calls.push(url);return{ok:true,text:async()=>'<svg></svg>'}}});const a=load('seoul'),b=load('seoul');assert.equal(a,b);assert.equal(await a,'<svg></svg>');assert.equal(calls.length,1);assert.ok(calls[0].startsWith('https://local.test/scripts/extensions/third-party/Renamed/assets/maps-real/seoul.svg?v='));});
test('隐藏国家后的同branch兄弟顺序沿原childEntityIds，不按实体出现顺序重排',()=>{const s=snapshot([p('world','世界',null,{mapRole:'area'}),p('country','中国','world',{mapLevel:'country'}),p('second','后出现乙','country',{mapRole:'site'}),p('first','先显示甲','country',{mapRole:'site'})]);s.places.find(p=>p.entityId==='country').childEntityIds=['first','second'];const r=projectQianchuangSheets(s),v=snapshotForCitySheet(s,r,'other');assert.deepEqual(v.places.find(p=>p.entityId==='world').childEntityIds,['first','second']);assert.deepEqual(v.mapRootIds,[]);assert.deepEqual(v.directoryRootIds,['world']);assert.deepEqual(v.unassignedPlaceIds,[]);});

test('国家根隐藏后其直属叶沿原根分支先后排列',()=>{const s=snapshot([p('c1','中国',null,{mapLevel:'country'}),p('c2','美国',null,{mapLevel:'country'}),p('camp','营地',null,{mapRole:'site'}),p('a','甲站','c1',{mapRole:'site'}),p('b','乙站','c2',{mapRole:'site'})]),r=projectQianchuangSheets(s),v=snapshotForCitySheet(s,r,'other');assert.deepEqual(v.mapRootIds,[]);assert.deepEqual(v.directoryRootIds,['a','b']);assert.deepEqual(v.unassignedPlaceIds,['camp']);});

test('城市常用规范全称沿现有七城目录识别，不把长名称任意截成城市',()=>{
 for(const [name,want] of [['首尔特别市','seoul'],['首爾特別市','seoul'],['北京市','beijing'],['上海市','shanghai'],['廣州市','guangzhou'],['东京都','tokyo'],['纽约市','new-york'],['洛杉矶市','los-angeles']]){
  const r=projectQianchuangSheets(snapshot([p('city',name,null,{mapRole:'area'}),p('site','场地','city',{mapRole:'site'})]));assert.equal(r.sheets[0].assetId,want,name);
 }
 assert.equal(placeMapLevel(p('shop','首尔特别市纪念品店',null,{mapRole:'site'})),null);
});
test('旧树绑定地点的source.references直接地址只补背景，保原sheet与共同父',()=>{
 const source={quote:'本区资料',references:[{quote:'本区资料'},{quote:'首尔特别市龙山区汉南洞'}]},s=snapshot([p('district','汉南洞',null,{mapRole:'area',features:[{text:'已有设施',source}]}),p('site','场地','district',{mapRole:'site'}),p('loose','独立场地',null,{mapRole:'site'})]),before=structuredClone(s),r=projectQianchuangSheets(s);
 assert.deepEqual(r.sheets,[{id:'legacy',label:'地点',cityId:null,assetId:'seoul',placeIds:['district','site','loose']}]);assert.equal(snapshotForCitySheet(s,r,'legacy'),s);assert.deepEqual([...r.placeSheets],[['district','legacy'],['site','legacy'],['loose','legacy']]);assert.deepEqual(s,before);assert.deepEqual(projectQianchuangBrowse(s),projectQianchuangBrowse(before));
 const district=s.places[0];district.features[0].source={quote:'首尔特别市龙山区汉南洞'+('联合大道支线路段'.repeat(20))+'路123号3栋15层1502室'};assert.equal(projectQianchuangSheets(s).sheets[0].assetId,'seoul','完整长地址仍可选背景');
});
test('普通城市提及、别处地址、人工普通与多个城市不替旧树选背景',()=>{
 const make=quote=>snapshot([p('district','汉南洞',null,{mapRole:'area',features:[{text:'首尔特别市龙山区汉南洞',source:{quote}}]}),p('site','场地','district',{mapRole:'site'})]);
 for(const quote of [undefined,'首尔艺人前往汉南洞','我在首尔见到汉南洞','首尔特别市龙山区清潭洞'])assert.equal(projectQianchuangSheets(make(quote)).sheets[0].assetId,null,String(quote));
 const manual=make('首尔特别市龙山区汉南洞');manual.places[0].mapLevel=null;assert.equal(projectQianchuangSheets(manual).sheets[0].assetId,null);
 const conflict=make('首尔特别市龙山区汉南洞');conflict.places[0].features[0].source.references=[{quote:'首尔特别市龙山区汉南洞'},{quote:'上海市浦东新区汉南洞'}];assert.equal(projectQianchuangSheets(conflict).sheets[0].assetId,null);
 const explicit=snapshot([p('sh','上海',null,{mapRole:'area'}),p('hall','大厅','sh',{mapRole:'site'}),...make('首尔特别市龙山区汉南洞').places]);const r=projectQianchuangSheets(explicit);assert.equal(r.sheets.find(sheet=>sheet.id==='sh').assetId,'shanghai');assert.equal(r.sheets.some(sheet=>sheet.id==='other'),false);assert.equal(r.placeSheets.get('district'),null);
});

test('空城市不生成地图页或点位，有上级的进入地点目录，独立孤点才未归属',()=>{
 const s=snapshot([p('cn','中国'),p('bj','北京','cn'),p('gz','广州',null,{mapLevel:'city',mapRole:'area'}),p('sh','上海','cn'),p('hall','旧档场地','sh'),p('fx','云城',null,{mapLevel:'city'}),p('room','直接房间','fx',{mapRole:'interior'})]);s.mapRootIds.push('gz');s.userPosition.placeEntityId='bj';const before=structuredClone(s),r=projectQianchuangSheets(s);
 assert.deepEqual(r.sheets.map(sheet=>sheet.id),['sh','fx']);assert.equal(r.placeSheets.get('bj'),null);assert.equal(r.placeSheets.get('gz'),null);assert.equal(r.defaultSheetId,'sh');
 const v=snapshotForCitySheet(s,r,'other');assert.deepEqual(v.places.map(p=>p.entityId),['bj','gz']);assert.deepEqual(v.directoryRootIds,['bj']);assert.deepEqual(v.unassignedPlaceIds,['gz']);assert.deepEqual(projectQianchuangBrowse(v).pinIds,[]);assert.deepEqual(s,before);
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
