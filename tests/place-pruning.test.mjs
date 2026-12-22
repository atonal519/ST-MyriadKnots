import test from 'node:test';
import assert from 'node:assert/strict';
import { compilePlacePruning, buildPlacePruningContext } from '../src/v3/place-pruning.js';

const fixture = () => {
  const places = Array.from({length: 35}, (_, i) => ({entityId:`id-${i}`,parentEntityId:null}));
  return {places, bindings:places.map((p,i)=>({entityId:p.entityId,entityKey:`place-${i}`})),
    workspace:{placesByEntityId:{'id-30':{description:''},'id-31':{createdEntity:{}}}},
    currentPlaceIds:new Set(['id-32']), facts:[{placeEntityId:'id-33',source:{kind:'worldbook'}}],
    bodySources:places.map((p,i)=>({evidenceKey:`e-${i}`,placeKeys:[`place-${i}`],sourceType:'assistant'})),
    paths:[],merges:[],complete:true};
};
const proposal = i => ({placeKey:`place-${i}`,reason:'同一趟临时车程已经结束且无后续用途',evidenceKeys:[`e-${i}`]});

test('批量临时地点清理保人工空值、人工创建、当前位置和世界书设定',()=>{
  const result=compilePlacePruning(Array.from({length:35},(_,i)=>proposal(i)),fixture());
  assert.equal(result.entityIds.length,31);
  for(const i of [30,31,32,33])assert.equal(result.entityIds.includes(`id-${i}`),false);
});
test('必要父层、同包合并和路径引用保留，未知键/来源与重复冲突不删',()=>{
  const f=fixture();f.places[34].parentEntityId='id-0';
  f.paths=[{path:[{sameAsPlaceKey:'place-1'}]}];f.merges=[{sourceKey:'place-2',targetKey:'place-3'}];
  const result=compilePlacePruning([0,1,2,3,4,5,6].map(proposal).concat(proposal(4),{...proposal(5),placeKey:'unknown'},{...proposal(6),evidenceKeys:['unknown']}),f);
  assert.deepEqual(result.entityIds,['id-5']);
});
test('材料不完整、未提供语义理由或仅地点标签时保留',()=>{
  assert.deepEqual(compilePlacePruning([proposal(0)],{...fixture(),complete:false}).entityIds,[]);
  assert.deepEqual(compilePlacePruning([{...proposal(0),reason:''}],fixture()).entityIds,[]);
  const f=fixture();f.bodySources[0].sourceType='locationReference';
  assert.deepEqual(compilePlacePruning([proposal(0)],f).entityIds,[]);
});

test('同楼多地点上下文按真实新增片段计预算，摘要仅一次且空行不作为材料',()=>{
  const places=[{entityId:'a',displayName:'甲地'},{entityId:'b',displayName:'乙地'}],bindings=[{entityId:'a',entityKey:'place-a'},{entityId:'b',entityKey:'place-b'}];
  const summary='甲地与乙地均已离开。',user='甲地以后没有行程。\n\n间隔一\n\n间隔二\n\n乙地仍待赴约。';
  const memory={id:'memory',floorId:'floor',summary:{aiText:summary},sourceUserInputSnapshot:{messages:[{role:'user',content:user}]}};
  const input={places,bindings,floors:[{id:'floor',assistantSeq:1}],memoriesByFloor:new Map([['floor',memory]])};
  const result=buildPlacePruningContext({...input,maxCharacters:90});
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].content.split(summary).length-1,1);
  assert.deepEqual(result.completePlaceKeys,['place-a','place-b']);assert.ok(result.rows[0].content.includes('乙地仍待赴约'));
  assert.ok(result.rows.reduce((sum,row)=>sum+row.content.length,0)<=90);
  assert.deepEqual(buildPlacePruningContext({...input,memoriesByFloor:new Map([['floor',{summary:{aiText:''},locations:[{entityId:'a'}]}]])}).completePlaceKeys,[]);
});

test('后续用途USER片段和相邻离场摘要沿原来源进入，超预算候选留库',()=>{
  const places=[{entityId:'a',displayName:'车厢'}],bindings=[{entityId:'a',entityKey:'place-a'}],floors=[1,2,3].map(i=>({id:`f${i}`,assistantSeq:i}));
  const memoriesByFloor=new Map(floors.map((floor,i)=>[floor.id,{id:`m${i}`,floorId:floor.id,summary:{aiText:['你乘车厢出发。','你下车回家。','次日有新的安排。'][i]},...(i===2?{sourceUserInputSnapshot:{messages:[{content:'车厢里还有失物要取回。'}]}}:{})}]));
  const result=buildPlacePruningContext({places,bindings,floors,memoriesByFloor});
  assert.equal(result.rows.length,3);assert.ok(result.rows.at(-1).content.includes('失物要取回'));
  assert.deepEqual(buildPlacePruningContext({places,bindings,floors,memoriesByFloor,maxCharacters:10}).completePlaceKeys,[]);
});

test('有效待办直接提及地点原名或别名时保留',async()=>{
  const {protectedPlacePruningIds}=await import('../src/v3/place-pruning.js');
  const places=[{entityId:'road',displayName:'临时路口',aliases:[]},{entityId:'taxi',displayName:'返程出租车',aliases:['蓝色出租车']}];
  assert.deepEqual([...protectedPlacePruningIds({places,pendingTexts:['周五去临时路口会合','联系蓝色出租车取回失物']})],['road','taxi']);
});

test('受保护地点的各层祖先不占用清理候选上下文',async()=>{
  const {protectedPlacePruningIds}=await import('../src/v3/place-pruning.js');
  const places=[{entityId:'building'},{entityId:'floor',parentEntityId:'building'},{entityId:'room',parentEntityId:'floor'},
    {entityId:'taxi'}];
  const protectedEntityIds=protectedPlacePruningIds({places,currentPlaceIds:new Set(['room'])});
  assert.deepEqual([...protectedEntityIds],['room','floor','building']);
  const floors=[{id:'story',assistantSeq:1}];
  const memoriesByFloor=new Map([['story',{summary:{aiText:'人物下车后回到住处。'},locations:[{entityId:'floor'},{entityId:'taxi'}]}]]);
  const bindings=places.map(place=>({entityId:place.entityId,entityKey:`place-${place.entityId}`}));
  assert.deepEqual(buildPlacePruningContext({places,bindings,floors,memoriesByFloor,protectedEntityIds}).completePlaceKeys,['place-taxi']);
  const incomplete=buildPlacePruningContext({places,bindings,floors,memoriesByFloor});
  assert.deepEqual(incomplete.completePlaceKeys,['place-taxi'],'没有完整材料的房间同样阻止清理它的父级');
  assert.ok(incomplete.rows.every(row=>row.placeKeys.every(key=>key==='place-taxi')));
});

test('删除投影留下的纯身份种子允许未来新来源再次清理，人工新字段仍保护',()=>{
 const f=fixture();f.workspace.deletionsByEntityId={'id-31':{coveredFloorIds:['old']}};
 assert.deepEqual(compilePlacePruning([proposal(31)],f).entityIds,['id-31']);
 f.workspace.placesByEntityId['id-31'].description='';assert.deepEqual(compilePlacePruning([proposal(31)],f).entityIds,[]);
});
