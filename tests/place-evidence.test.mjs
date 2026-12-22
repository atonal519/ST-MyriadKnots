import test from 'node:test';
import assert from 'node:assert/strict';
import { locatePlaceQuote } from '../src/v3/place-evidence.js';
import { reviseMemoryPlaceEvidence } from '../src/v3/spatial-domain.js';
import { collectMissingPlaceSources, collectPlaceOrganizationSources, placeOrganizationChanges, placeOrganizationParentEvidence, placeOrganizationUnassignedEvidence } from '../src/v3/place-organization-sources.js';

test('194地点引用保原有省略号及空白匹配，恢复只保唯一正序短片段', () => {
  const content = '甲楼有客房。' + '中间剧情。'.repeat(500) + '客房里有书桌。';
  assert.deepEqual(locatePlaceQuote(content, '甲楼有客房。……客房里有书桌。', { allowOmission: true }).map(item => item.quote), ['甲楼有客房。', '客房里有书桌。']);
  for (const quote of ['甲楼……客房', '甲楼...客房']) assert.deepEqual(locatePlaceQuote(quote, quote, { allowOmission: true }).map(item => item.quote), [quote]);
  assert.deepEqual(locatePlaceQuote('甲楼\n\n有客房。', '甲楼 有客房。', { allowWhitespace: true, allowOmission: true }).map(item => item.quote), ['甲楼\n\n有客房。']);
});

test('整理来源覆盖已挂父地点的原始段落并吸收同源短句，角色和楼次不互吸收', async () => {
  assert.equal(typeof collectPlaceOrganizationSources,'function');
  const text='第一段铺垫。\n\n甲城北边的旅店有客房。\n\n门口亮着灯。\n\n下一段过渡。\n\n无关人物闲聊。\n\n更远的闲聊。';
  const floors=[{id:'f1',assistantSeq:1,content:{canonicalContent:text}},{id:'f2',assistantSeq:2,content:{canonicalContent:'门口亮着灯。'}}];
  const m1={id:'m1',floorId:'f1',sourceCanonicalContent:text,sourceUserInputSnapshot:{messages:[{content:'旅店这次在甲城北边。',messageIndex:0}]}};
  const m2={id:'m2',floorId:'f2',sourceCanonicalContent:floors[1].content.canonicalContent};
  const args={entities:[{id:'room',entityType:'place',firstSeenFloorId:'f1'}],entityKeys:new Map([['room','place-1']]),places:[{entityId:'room',displayName:'旅店',aliases:[],parentEntityId:'wrong-parent'}],
    bodySources:[{evidenceKey:'old-1',floorId:'f1',sourceType:'assistant',canonicalContent:'门口亮着灯。',placeKeys:['place-1']},{evidenceKey:'old-2',floorId:'f2',sourceType:'assistant',canonicalContent:'门口亮着灯。',placeKeys:['place-1']}],
    floors,memoriesByFloor:new Map([['f1',m1],['f2',m2]]),parentFacts:[]};
  const before=JSON.stringify(args.bodySources),rows=await collectPlaceOrganizationSources(args);
  const assistant=rows.filter(row=>row.floorId==='f1'&&row.sourceType==='assistant');assert.equal(assistant.length,1);assert.ok(assistant[0].canonicalContent.includes('甲城北边'));assert.ok(assistant[0].canonicalContent.includes('门口亮着灯。'));
  assert.ok(text.includes(assistant[0].canonicalContent),'只返回原连续文字');assert.ok(assistant[0].canonicalContent.length<text.length);assert.equal(assistant[0].requiresExactQuote,false);
  assert.equal(rows.filter(row=>row.floorId==='f1'&&row.canonicalContent==='门口亮着灯。').length,0,'同楼短quote被原连续上下文吸收');
  assert.ok(rows.some(row=>row.floorId==='f2'&&row.canonicalContent==='门口亮着灯。'),'跨楼同文仍保');
  const user=rows.find(row=>row.sourceType==='precedingUser');assert.equal(user.sourceSnapshotIndex,0);assert.equal(user.canonicalContent,'旅店这次在甲城北边。');assert.equal(JSON.stringify(args.bodySources),before);
  const finite=await collectPlaceOrganizationSources({...args,floors:[floors[1]],memoriesByFloor:new Map([['f2',m2]])});assert.equal(finite.some(row=>row.floorId==='f1'&&row.requiresExactQuote),false);
});

test('整理父边来源使用聚合成员的专属AI与USER快照，不借锚楼或当前宿主补历史',async()=>{
  assert.equal(typeof collectPlaceOrganizationSources,'function');
  const floors=[{id:'f1',assistantSeq:1,content:{canonicalContent:'甲城旅店旧址。'}},{id:'f2',assistantSeq:2,content:{canonicalContent:'甲城旅店迁入新楼。'}}];
  const memory={id:'aggregate',floorId:'f2',sourceFloorIds:['f1','f2'],sourceCanonicalContent:'不作为成员使用的全文',sourceUserInputSnapshot:{messages:[{content:'不能倒灌的锚USER'}]},sourceFloorSnapshots:[{floorId:'f1',canonicalContent:floors[0].content.canonicalContent},{floorId:'f2',canonicalContent:floors[1].content.canonicalContent,sourceUserInputSnapshot:{messages:[{content:'甲城旅店搬家了。'}]}}]};
  const args={entities:[{id:'room',entityType:'place',firstSeenFloorId:'f1'}],entityKeys:new Map([['room','place-1']]),places:[{entityId:'room',displayName:'旅店',aliases:[],parentEntityId:'building'}],bodySources:[],floors,memoriesByFloor:new Map([['f1',memory],['f2',memory]]),parentFacts:[{placeEntityId:'room',evidenceRefs:[{floorId:'f2',quotedText:'甲城旅店迁入新楼。'}]}]};
  const rows=await collectPlaceOrganizationSources(args);assert.ok(rows.some(row=>row.floorId==='f2'&&row.sourceType==='assistant'));assert.ok(rows.some(row=>row.floorId==='f2'&&row.sourceType==='precedingUser'));
  assert.equal(rows.some(row=>row.floorId==='f1'&&row.sourceType==='precedingUser'),false);assert.equal(rows.some(row=>row.canonicalContent.includes('不能倒灌')),false);
  const missing={...memory,sourceFloorSnapshots:memory.sourceFloorSnapshots.slice(1)};
  const result=await collectPlaceOrganizationSources({...args,memoriesByFloor:new Map([['f1',missing],['f2',missing]])});assert.equal(result.some(row=>row.floorId==='f1'),false);
});

test('整理上下文只由本来源关联地点与引文定位，保相邻新上级及无命中首见全文', async () => {
  const text = '甲楼门厅。\n\n这座楼位于新增城区，二层有尚未登记的资料室。\n\n过渡一。\n\n过渡二。\n\n乙城的无关旧人物闲聊。\n\n过渡三。\n\n过渡四。\n\n甲楼内室有投影仪。';
  const unknown = '只有尚未命名的建筑及地下室描述。\n\n入口在楼后，尚无已存名称。';
  const floors = [{ id: 'f1', assistantSeq: 1, content: { canonicalContent: text } }, { id: 'f2', assistantSeq: 2, content: { canonicalContent: '乙城有旅店。' } }, { id: 'f3', assistantSeq: 3, content: { canonicalContent: unknown } }];
  const places = [{ entityId: 'a', displayName: '甲楼', aliases: [] }, { entityId: 'b', displayName: '乙城', aliases: [] }, { entityId: 'c', displayName: '甲楼内室', aliases: [] }, { entityId: 'd', displayName: '旧名', aliases: [] }];
  const args = { entities: places.map((place, index) => ({ id: place.entityId, entityType: 'place', firstSeenFloorId: index === 1 ? 'f2' : index === 3 ? 'f3' : 'f1' })),
    entityKeys: new Map(places.map((place, index) => [place.entityId, `place-${index + 1}`])), places, bodySources: [], floors,
    memoriesByFloor: new Map(floors.map(floor => [floor.id, { id: `m-${floor.id}`, floorId: floor.id, sourceCanonicalContent: floor.content.canonicalContent }])), parentFacts: [] };
  const rows = await collectPlaceOrganizationSources(args);
  const first = rows.filter(row => row.floorId === 'f1');
  assert.ok(first.some(row => row.canonicalContent.includes('新增城区，二层')));
  assert.ok(first.some(row => row.canonicalContent.includes('甲楼内室有投影仪')));
  assert.ok(first.every(row => !row.canonicalContent.includes('乙城的无关旧人物闲聊')));
  for (const row of rows) assert.equal(args.memoriesByFloor.get(row.floorId).sourceCanonicalContent.slice(row.sourceOffset, row.sourceOffset + row.canonicalContent.length), row.canonicalContent);
  assert.equal(rows.find(row => row.floorId === 'f3').canonicalContent, unknown);
});

test('整理旧位置quote保原句，只有当前事实来源quote扩相邻段落', async () => {
  const oldQuote = '她站在此前的位置。', currentQuote = '投影仪固定在天花板。';
  const text = ['甲楼门厅。', '入口相邻段。', '过渡一。', '过渡二。', '旧位置外围人物闲聊。', oldQuote, '旧位置另一段人物闲聊。', '过渡三。', '过渡四。', '新上级建筑的二层设有资料室。', currentQuote, '设备旁有控制台。'].join('\n\n');
  const old = { floorId: 'f1', sourceType: 'assistant', canonicalContent: oldQuote, placeKeys: ['place-1'] };
  const current = { floorId: 'f1', sourceType: 'assistant', canonicalContent: currentQuote, placeKeys: ['place-1'] };
  const rows = await collectPlaceOrganizationSources({ entities: [{ id: 'a', entityType: 'place', firstSeenFloorId: 'f1' }], entityKeys: new Map([['a', 'place-1']]),
    places: [{ entityId: 'a', displayName: '甲楼', aliases: [] }], floors: [{ id: 'f1', assistantSeq: 1, content: { canonicalContent: text } }],
    memoriesByFloor: new Map([['f1', { id: 'm1', floorId: 'f1', sourceCanonicalContent: text }]]), bodySources: [old, current], contextSources: [current] });
  assert.ok(rows.some(row => row.canonicalContent === oldQuote && row.requiresExactQuote !== true));
  assert.ok(rows.every(row => !row.canonicalContent.includes('旧位置外围人物闲聊')));
  assert.ok(rows.some(row => !row.requiresExactQuote && row.canonicalContent.includes('新上级建筑的二层') && row.canonicalContent.includes(currentQuote)));
  for (const original of [old, current]) assert.ok(rows.some(row => row.sourceType === original.sourceType && row.canonicalContent.includes(original.canonicalContent)));
});

test('旧在场引文增加时保留短参考样本，当前事实和父链上下文不随外围剧情增长', async () => {
  const currentQuote = '设备固定在墙上。';
  const oldQuotes = Array.from({length:20}, (_, index) => `她停在旧位置${index + 1}旁。`);
  const text = ['甲楼入口。','当前父链相邻段。',currentQuote,'当前设施相邻段。','过渡一。','过渡二。',
    ...oldQuotes.flatMap((quote, index) => [`旧人物外围剧情${index + 1}。`, quote, `旧人物后续闲聊${index + 1}。`, '过渡。', '继续过渡。'])].join('\n\n');
  const source = quote => ({floorId:'f1',sourceType:'assistant',canonicalContent:quote,placeKeys:['place-1']});
  const args = {entities:[{id:'a',entityType:'place',firstSeenFloorId:'f1'}],entityKeys:new Map([['a','place-1']]),places:[{entityId:'a',displayName:'甲楼',aliases:[]}],
    floors:[{id:'f1',assistantSeq:1,content:{canonicalContent:text}}],memoriesByFloor:new Map([['f1',{id:'m1',floorId:'f1',sourceCanonicalContent:text}]]),
    parentFacts:[{placeEntityId:'a',parentEntityId:null,evidenceRefs:[{floorId:'f1'}]}],contextSources:[source(currentQuote)]};
  let baseline;
  for (const count of [0, 3, 20]) {
    const original = [source(currentQuote), ...oldQuotes.slice(0,count).map(source)];
    const rows = await collectPlaceOrganizationSources({...args,bodySources:original});
    const contexts = rows.filter(row=>row.canonicalContent.includes(currentQuote)).map(row=>row.canonicalContent);
    baseline ??= contexts;
    assert.deepEqual(contexts,baseline);
    assert.ok(rows.every(row=>!row.canonicalContent.includes('旧人物外围剧情')&&!row.requiresExactQuote));
    assert.ok(rows.length<=5,'重复在场引文不随旧楼记载数线性增长');
    if(count)assert.ok(rows.some(row=>row.canonicalContent===oldQuotes[count-1]));

  }
});

test('194地点省略引用不接受重复、倒序、重叠、空片段、缺字或超出原预算', () => {
  for (const [content, quote] of [
    ['甲。甲。乙。', '甲。……乙。'], ['甲。乙。', '乙。……甲。'], ['甲乙丙', '甲乙……乙丙'],
    ['甲。乙。', '……甲。……乙。'], ['甲。乙。', '甲。……乙。……'], ['甲。乙。', '甲。……丙。'],
    ['甲。乙。', '甲。..乙。'], ['甲。乙。', '甲。……'],
    [Array.from({length:9},(_,i)=>`段${i}。`).join(''), Array.from({length:9},(_,i)=>`段${i}。`).join('……')],
    ['甲'.repeat(2001)+'乙。', '甲'.repeat(2001)+'……乙。'],
  ]) assert.equal(locatePlaceQuote(content, quote, { allowOmission: true }), null, quote.slice(0,40));
  assert.equal(locatePlaceQuote('甲。中间。乙。', '甲。……乙。'), null, '普通引用通道不默认恢复省略');
});

test('原始归属按楼和来源引用，与已存自动父级冲突时排在前面', () => {
  const source=(floorId,sourceType,canonicalContent,evidenceKey,sourceSnapshotIndex)=>({floorId,sourceType,canonicalContent,evidenceKey,sourceSnapshotIndex});
  const quote='书房属于北楼。',other='何处的书房？';
  const child=(parentEntityId,evidenceRefs)=>({placeEntityId:'room',parentEntityId,evidenceRefs});
  const {rows}=placeOrganizationParentEvidence({
    places:[{entityId:'room',parentEntityId:'garage'}],
    entityKeys:new Map([['room','place-1'],['garage','place-2'],['house','place-3']]),
    floors:[{id:'f1',assistantSeq:1},{id:'f2',assistantSeq:2}],
    bodySources:[source('f1','assistant',quote,'evidence-1'),source('f1','precedingUser',quote,'evidence-2',0),
      source('f2','assistant',other,'evidence-3'),source('foreign','assistant',quote,'evidence-4')],
    originalParents:[child('garage',[{floorId:'f2',quotedText:other}]),child('house',[{floorId:'f1',quotedText:quote},{floorId:'foreign',quotedText:quote}]),
      child('house',[{floorId:'f1',quotedText:quote,sourceType:'precedingUser',sourceSnapshotIndex:0}])],
  });
  assert.deepEqual(rows,[['place-1','place-3',true,[[1,'evidence-1','evidence-2']],2],['place-1','place-2',false,[[2,'evidence-3']],1]]);
});

test('抽屉目标逐项列出同楼短证据，无来源和已人工选定父级也如实标明', () => {
  const places=[{entityId:'loose',displayName:'码头仓库'},{entityId:'locked',displayName:'小岛'},{entityId:'unknown',displayName:'小站'}];
  const {rows}=placeOrganizationUnassignedEvidence({unassignedIds:places.map(row=>row.entityId),places,
    entityKeys:new Map([['loose','place-1'],['locked','place-2'],['unknown','place-3'],['near','place-4']]),
    workspace:{placesByEntityId:{locked:{parentEntityId:null}}}, floors:[{id:'f1',assistantSeq:12}],
    bodySources:[{floorId:'f1',evidenceKey:'evidence-1',placeKeys:['place-1','place-4']},{floorId:'away',evidenceKey:'evidence-2',placeKeys:['place-3']}],
  });
  assert.deepEqual(rows,[['place-1','码头仓库',false,[[12,['evidence-1'],[],['place-4']]]],['place-2','小岛',true,[]],['place-3','小站',false,[]]]);
});

test('归位只计离开抽屉且真实得到上级的既有地点', () => {
  const place=(entityId,parentEntityId=null)=>({entityId,parentEntityId,features:[],relations:[]});
  const before={places:['placed','pruned','merged','scope','stay','root'].map(id=>place(id))};
  const after={places:[place('placed','root'),{...place('scope'),mapLevel:'scope'},place('stay'),place('root')]};
  const result=placeOrganizationChanges(before,after,{unassignedIds:['placed','pruned','merged','scope','stay'],
    remainingUnassignedIds:['stay'],resolvePlace:id=>id==='merged'?'root':id,prunedIds:['pruned']});
  assert.equal(result.placedCount,1);assert.equal(result.unassignedCount,1);
  assert.equal(result.mergedCount,1);assert.equal(result.prunedCount,1);
});

test('有名长段只保连续证据邻句，无定位的长首见不扩成整楼', async () => {
  const quote='甲楼内有公共书房。', text='甲'.repeat(1800)+quote+'😀'.repeat(1800);
  const contents=[text,'无关对白。'.repeat(700)];
  const floors=contents.map((canonicalContent,i)=>({id:`f${i}`,assistantSeq:i+1,content:{canonicalContent}}));
  const places=[{entityId:'a',displayName:'甲楼',aliases:[]},{entityId:'b',displayName:'旧称',aliases:[]}];
  const rows=await collectPlaceOrganizationSources({entities:places.map((place,i)=>({id:place.entityId,entityType:'place',firstSeenFloorId:floors[i].id})),
    entityKeys:new Map([['a','place-1'],['b','place-2']]),places,bodySources:[],floors,
    memoriesByFloor:new Map(floors.map(floor=>[floor.id,{id:`m-${floor.id}`,floorId:floor.id,sourceCanonicalContent:floor.content.canonicalContent}]))});
  assert.equal(rows.length,1);
  assert.ok(rows[0].canonicalContent.includes(quote));
  assert.ok(text.includes(rows[0].canonicalContent));
  assert.ok(rows[0].canonicalContent.length<text.length/5);
  assert.ok(rows[0].canonicalContent.isWellFormed());
});

test('196只补缺证据地点精确firstSeen已存成员来源，同楼去重且不借聚合锚楼或失效原文',async()=>{
 const floors=[{id:'f1',assistantSeq:1,content:{canonicalContent:'第一楼地点原文。'}},{id:'f2',assistantSeq:2,content:{canonicalContent:'第二楼地点原文。'}}],memory={id:'memory-aggregate',floorId:'f2',sourceFloorIds:['f1','f2'],sourceCanonicalContent:'不可借用的聚合全文',sourceFloorSnapshots:[{floorId:'f1',canonicalContent:floors[0].content.canonicalContent},{floorId:'f2',canonicalContent:floors[1].content.canonicalContent}]};
 const entities=[{id:'e1',entityType:'place',firstSeenFloorId:'f1'},{id:'e2',entityType:'place',firstSeenFloorId:'f2'},{id:'e3',entityType:'place',firstSeenFloorId:'f1'}],entityKeys=new Map([['e1','place-1'],['e2','place-2'],['e3','place-3']]),bodySources=[{placeKeys:['place-2','place-3']}],memoriesByFloor=new Map([['f1',memory],['f2',memory]]);
 const result=await collectMissingPlaceSources({entities,entityKeys,bodySources,floors,memoriesByFloor});assert.equal(result.length,1);assert.equal(result[0].floorId,'f1');assert.equal(result[0].canonicalContent,'第一楼地点原文。');assert.deepEqual(result[0].placeKeys,['place-1','place-3']);assert.equal(result[0].requiresExactQuote,true);
 const unavailable=await collectMissingPlaceSources({entities,entityKeys,bodySources,floors:[{...floors[0],content:{canonicalContent:'已编辑的新正文'}},floors[1]],memoriesByFloor});assert.deepEqual(unavailable,[]);
 const missingMember={...memory,sourceFloorSnapshots:memory.sourceFloorSnapshots.slice(1)};assert.deepEqual(await collectMissingPlaceSources({entities,entityKeys,bodySources,floors,memoriesByFloor:new Map([['f1',missingMember]])}),[]);
 assert.deepEqual(await collectMissingPlaceSources({entities,entityKeys,bodySources,floors:[floors[1]],memoriesByFloor}),[]);
});

test('无首见楼地点按已存location、position和containment引用补相邻上下文', async t => {
  const text = ['开头闲谈。', '远处闲谈。', '楼层入口。', '甲楼二层设有借阅室。', '门边有导览牌。', '后续过渡。', '更远的无关人物闲聊。'].join('\n\n');
  for (const field of ['location', 'position', 'containment']) await t.test(field, async () => {
    const item = field === 'location' ? { entityId: 'room' } : { placeEntityId: 'room', ...(field === 'containment' ? { parentEntityId: 'building' } : {}) };
    const memory = { id: 'memory', floorId: 'f1', sourceCanonicalContent: text, sourceUserInputSnapshot: { messages: [{ content: '借阅室位于甲楼二层。' }] },
      ...(field === 'location' ? { locations: [item] } : { spatialFacts: { [field === 'position' ? 'positions' : 'containments']: [item] } }) };
    const args = { entities: [{ id: 'room', entityType: 'place', firstSeenFloorId: null }], entityKeys: new Map([['room', 'place-1']]),
      places: [{ entityId: 'room', displayName: '借阅室', aliases: [] }], bodySources: [], floors: [{ id: 'f1', assistantSeq: 1, content: { canonicalContent: text } }], memoriesByFloor: new Map([['f1', memory]]) };
    const before = JSON.stringify(memory), rows = await collectPlaceOrganizationSources(args);
    assert.ok(rows.some(row => !row.requiresExactQuote && row.sourceType === 'assistant' && row.canonicalContent.includes('甲楼二层设有借阅室')));
    assert.ok(rows.some(row => row.sourceType === 'precedingUser' && row.canonicalContent === '借阅室位于甲楼二层。'));
    assert.ok(rows.every(row => !row.canonicalContent.includes('更远的无关人物闲聊')));
    assert.equal(rows.filter(row => row.sourceType === 'assistant').length, 1);
    assert.equal(JSON.stringify(memory), before);
  });
});

test('补地点来源沿canonical引用，已有首见或父边上下文不被旧位置引用扩大', async () => {
  const text = '甲楼二层有借阅室。', other = '旧位置只有人物闲谈。';
  const m1 = { id: 'm1', floorId: 'f1', sourceCanonicalContent: text };
  const m2 = { id: 'm2', floorId: 'f2', sourceCanonicalContent: other, locations: [{ entityId: 'old-room' }] };
  const args = { entities: [{ id: 'room', entityType: 'place', firstSeenFloorId: 'f1' }], entityKeys: new Map([['room', 'place-1']]), places: [{ entityId: 'room', displayName: '借阅室', aliases: [] }], bodySources: [],
    floors: [{ id: 'f1', assistantSeq: 1, content: { canonicalContent: text } }, { id: 'f2', assistantSeq: 2, content: { canonicalContent: other } }],
    memoriesByFloor: new Map([['f1', m1], ['f2', m2]]), resolveEntityId: id => id === 'old-room' ? 'room' : id };
  const first = await collectPlaceOrganizationSources(args);
  assert.ok(first.every(row => row.floorId === 'f1'));
  const parent = await collectPlaceOrganizationSources({ ...args, entities: [], parentFacts: [{ placeEntityId: 'room', evidenceRefs: [{ floorId: 'f1' }] }] });
  assert.deepEqual(parent, first);
  const missing = await collectPlaceOrganizationSources({ ...args, entities: [], memoriesByFloor: new Map([['f1', { ...m1, locations: [{ entityId: 'old-room' }] }]]) });
  assert.ok(missing.some(row => row.floorId === 'f1' && !row.requiresExactQuote));
  assert.equal(missing.filter(row => row.sourceType === 'assistant').length, 1);
});

test('缺首见地点的聚合引用只展开有证据的成员，不借锚楼、外楼或缺失快照', async () => {
  const first = '甲楼二层有借阅室。', second = '乙楼里有展厅。';
  const memory = { id: 'aggregate', floorId: 'f2', sourceFloorIds: ['f1', 'f2'], sourceCanonicalContent: '不可借用的聚合全文', sourceUserInputSnapshot: { messages: [{ content: '不可借用的锚楼USER。' }] },
    locations: [{ entityId: 'room', evidenceRefs: [{ floorId: 'f1' }] }, { entityId: 'unknown' }], spatialFacts: { positions: [{ placeEntityId: 'room', evidenceRefs: [{ floorId: 'foreign' }] }] },
    sourceFloorSnapshots: [{ floorId: 'f1', canonicalContent: first, sourceUserInputSnapshot: { messages: [{ content: '借阅室在甲楼。' }] } }, { floorId: 'f2', canonicalContent: second, sourceUserInputSnapshot: { messages: [{ content: '展厅在乙楼。' }] } }] };
  const args = { entities: [], entityKeys: new Map([['room', 'place-1'], ['unknown', 'place-2']]), places: [{ entityId: 'room', displayName: '借阅室', aliases: [] }, { entityId: 'unknown', displayName: '未定位地点', aliases: [] }], bodySources: [],
    floors: [{ id: 'f1', assistantSeq: 1, content: { canonicalContent: first } }, { id: 'f2', assistantSeq: 2, content: { canonicalContent: second } }, { id: 'foreign', assistantSeq: 3, content: { canonicalContent: '异源借阅室。' } }], memoriesByFloor: new Map([['f1', memory], ['f2', memory]]) };
  const rows = await collectPlaceOrganizationSources(args);
  assert.ok(rows.some(row => !row.requiresExactQuote && row.sourceType === 'assistant' && row.floorId === 'f1'));
  assert.ok(rows.some(row => row.sourceType === 'precedingUser' && row.canonicalContent === '借阅室在甲楼。'));
  assert.ok(rows.every(row => row.floorId === 'f1' && !row.placeKeys.includes('place-2')));
  for (const changed of [{ ...memory, sourceFloorSnapshots: memory.sourceFloorSnapshots.slice(1) }, { ...memory, sourceFloorSnapshots: [{ ...memory.sourceFloorSnapshots[0], canonicalContent: '被替换的旧原文。' }, memory.sourceFloorSnapshots[1]] }]) {
    assert.deepEqual(await collectPlaceOrganizationSources({ ...args, memoriesByFloor: new Map([['f1', changed], ['f2', changed]]) }), []);
  }
});


test('旧地点整理承接每楼已存标签独立来源，聚合缺成员及显式清空不借锚楼',async()=>{
 const first='你在房里。',second='你在舱里。';
 const floors=[{id:'f1',assistantSeq:1,content:{canonicalContent:first}},{id:'f2',assistantSeq:2,content:{canonicalContent:second}}];
 const memory={id:'aggregate',floorId:'f2',sourceFloorIds:['f1','f2'],sourceLocationReference:['不能借的锚标签'],sourceFloorSnapshots:[{floorId:'f1',canonicalContent:first,locationReference:['河湾镇·临江客栈·东厢房']},{floorId:'f2',canonicalContent:second,locationReference:['驳船·舱底']} ]};
 const args={entities:[{id:'room',entityType:'place',firstSeenFloorId:'f1'},{id:'cabin',entityType:'place',firstSeenFloorId:'f2'}],entityKeys:new Map([['room','place-1'],['cabin','place-2']]),places:[{entityId:'room',displayName:'房里',aliases:[]},{entityId:'cabin',displayName:'舱里',aliases:[]}],bodySources:[],floors,memoriesByFloor:new Map([['f1',memory],['f2',memory]])};
 const rows=await collectPlaceOrganizationSources(args),tags=rows.filter(row=>row.sourceType==='locationReference');
 assert.equal(tags.length,2);
 assert.deepEqual(tags.map(row=>[row.floorId,row.canonicalContent,row.placeKeys,row.nearbyPlaceKeys]),[
  ['f1','河湾镇·临江客栈·东厢房',[],['place-1']],['f2','驳船·舱底',[],['place-2']],
 ]);
 assert.ok(tags.every(row=>row.sourceSnapshotIndex===0&&!row.requiresExactQuote));
 for(const snapshots of [[{...memory.sourceFloorSnapshots[0],locationReference:null},memory.sourceFloorSnapshots[1]],memory.sourceFloorSnapshots.slice(1)]){
  const changed={...memory,sourceFloorSnapshots:snapshots};const next=await collectPlaceOrganizationSources({...args,memoriesByFloor:new Map([['f1',changed],['f2',changed]])});assert.equal(next.some(row=>row.sourceType==='locationReference'&&row.floorId==='f1'),false);
 }
});


test('摘要修订仅保同来源已核原文支持的空间项，地点标签、推断与依赖混合来源不继承', () => {
  const ref = { floorId: 'member', sourceType: 'assistant', quotedText: '窗户朝北', evidenceMode: 'explicit', sourceEntityId: null };
  const body = { kind: 'body', floorId: ref.floorId, sourceType: ref.sourceType, quote: ref.quotedText };
  const direct = { itemId: 'direct', kind: 'stable', source: body, evidenceRefs: [ref] };
  const tag = { kind: 'locationReference', floorId: ref.floorId, sourceSnapshotIndex: 0, quote: '甲地' };
  const old = { floorId: 'anchor', participants: [], sourceFloorSnapshots: [{ floorId: 'member', canonicalContent: '窗户朝北', locationReference: ['甲地'] }],
    spatialFacts: { schemaVersion: 1, containments: [{ itemId: 'inferred', evidenceRefs: [{ ...ref, evidenceMode: 'interpretation' }] }], positions: [], features: [
      direct, { ...direct, itemId: 'tag', source: tag }, { ...direct, itemId: 'mixed', source: { ...body, references: [body, tag] } },
      { ...direct, itemId: 'different-member', source: { ...body, floorId: 'anchor' } },
    ] } };
  const revised = { ...old };
  reviseMemoryPlaceEvidence(old, revised, { summaryChanged: true });
  assert.deepEqual(revised.spatialFacts, { schemaVersion: 1, containments: [], positions: [], features: [direct] });
  assert.deepEqual(revised.sourceFloorSnapshots, [{ floorId: 'member', canonicalContent: '窗户朝北', locationReference: null }]);
  assert.equal(old.spatialFacts.features.length, 4);
});
