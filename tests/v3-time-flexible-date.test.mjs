import { timeRecallProjection } from '../src/v3/time-recall-projection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTime, projectTimeSource, storyTimeBounds, timeHoursRange, storyTimeFields, formatStoryTimeFields, effectiveTime, timeDistance, timeHours, shiftTime, validTimeProjection, prepareTimeBatch, compileTimeResponse, timeFingerprint, timeBodyReads } from '../src/v3/time-engine.js';
import { readTimeBody, planTimeBody } from '../src/v3/time-body.js';
import { scanAssistantCandidates, createFloorRecord } from '../src/v3/foundation-domain.js';

const oldTime = raw => ({ raw, date:null, day:null, year:null, month:null, monthDay:null, minute:null, clock:null });

test('汉字/全角日期、初廿卅、省略日号和紧邻时钟，仍守公历有效性', () => {
  for (const value of ['七月十七10:30','７月１７日１０：３０','7月17号10:30']) {
    const time = projectTime(value);
    assert.equal(time.monthDay,17); assert.equal(time.clock,'10:30'); assert.equal(time.year,null); assert.equal(time.raw,value);
  }
  for (const value of ['二〇二六年七月十七','二千零二十六年七月十七日','２０２６年７月１７日']) assert.equal(projectTime(value).date,'2026-07-17');
  assert.equal(projectTime('七月初五').monthDay,5);
  assert.equal(projectTime('七月廿三').monthDay,23);
  assert.equal(projectTime('七月卅一').monthDay,31);
  for (const value of ['2026-02-30','二〇二六年二月三十','四月卅一','十三月初一','任意叙述','时间未知','木叶历七年霜月']) assert.equal(projectTime(value).date,null,value);
  assert.equal(projectTime('2024-02-29').date,null);
  assert.equal(projectTime('2024-02-29').raw,'2024-02-29');
  assert.equal(projectTimeSource('2024-02-29').date,'2024-02-29','旧来源键仍按既有取材口径读取');
  assert.equal(projectTime('公元2026年7月17日').date,'2026-07-17');
  const anchor=projectTime('2026-07-17 10:30');
  assert.equal(projectTime('三天后',anchor).date,'2026-07-20');
  assert.equal(projectTime('两星期前',anchor).date,'2026-07-03');
  assert.equal(projectTime('昨天',anchor).date,'2026-07-16');
});

test('未设历法的旧 UTC 日序与新日期使用同一个 365 天尺度', () => {
  const saved = projectTimeSource('2024-02-28 08:00'), current = projectTime('2024-03-01 08:00');
  const before = structuredClone(saved);
  assert.notEqual(saved.day,effectiveTime(saved).day);
  assert.equal(timeDistance(saved,current),1);
  assert.equal(timeHours(saved,current),24);
  assert.equal(shiftTime(saved,1).date,'2024-03-01');
  assert.equal(shiftTime(current,-1).date,'2024-02-28');
  assert.equal(projectTime('明天',projectTime('2月28日')).date,'3月1日（年份未明）');
  assert.equal(timeDistance(projectTime('2月28日'),projectTime('3月1日')),1);
  assert.equal(timeDistance(projectTimeSource('2024-02-29'),current),null);
  const item = {observationKey:'saved', projection:{observationKey:'saved',applicableTime:saved,text:'旧推测'},
    reviewAssessment:{observationKey:'saved',applicableTime:saved,reason:'近期观察不足'}};
  assert.equal(validTimeProjection(item,projectTime('2024-02-28 08:00')),false,'同一时点的旧复核继续遮住旧推测');
  assert.deepEqual(saved,before);
});

test('命名月、纪年与闰月独立身份，只算确认的同月日序', () => {
  const leap=projectTime('闰七月初五 08:00');
  assert.equal(timeDistance(leap,projectTime('闰七月初七')),null,'没有可确认年份的特殊月份不推测日差');
  assert.equal(timeDistance(leap,projectTime('七月初七')),null);
  assert.equal(timeDistance(projectTime('闰月初五'),projectTime('闰月初七')),null,'没有可确认年份的特殊月份不推测日差');
  assert.equal(timeDistance(projectTime('闰月初五'),leap),null);
  const a=projectTime('星际007年秋月三十五 10:30'), b=projectTime('星际007年秋月三十七 20:30');
  assert.equal(a.day,null); assert.equal(a.year,7); assert.equal(a.monthDay,35); assert.match(a.date,/星际/); assert.equal(a.raw,'星际007年秋月三十五 10:30');
  assert.equal(timeHours(a,b),58);
  for (const value of ['星际008年秋月三十七','星际007年霜月三十七','木叶历七年秋月三十七','秋月三十七','2007年7月17日']) assert.equal(timeDistance(a,projectTime(value)),null);
  assert.equal(projectTime('昨天',a).monthDay,34);
  assert.equal(shiftTime(a,3).date,null,'未知月长不能判定是否跨月');
  assert.equal(projectTime('昨天',projectTime('秋月初一')).date,null);
});

test('第N个星期保完整身份且不是第N日，同星期差7天、其他间隔未知', () => {
  const a=projectTime('星际007年秋月第二个星期三 10:30');
  assert.equal(a.monthDay,null); assert.equal(a.weekOrdinal,2); assert.equal(a.weekday,3); assert.match(a.date,/星期三/);
  assert.equal(timeDistance(a,projectTime('星际007年秋月第二个星期三')),0);
  assert.equal(timeHours(a,projectTime('星际007年秋月第三个星期三 20:30')),178);
  assert.equal(timeDistance(a,projectTime('星际007年秋月第三个星期四')),null);
  assert.equal(timeDistance(a,projectTime('星际007年霜月第二个星期三')),null);
  assert.equal(timeDistance(a,projectTime('星际007年秋月初二')),null);
});

test('旧date:null在计算/有效推测/模型DTO/编译/召回获得统一视图，存储和观察键不变', async () => {
  const observed=oldTime('七月十七10:30'), current=projectTime('7月19日20:30');
  const primary={id:'main',subjectEntityId:'person',subjectName:'甲',type:'body',label:'擦伤',status:'active',observation:'仍有不适',observationKey:'old-key',observationTime:observed,occurrenceTime:observed,dueTime:oldTime(''),sourceRefs:[{floorId:'floor',canonicalFingerprint:'body'}],stateRefs:[],mergedItemIds:['member']};
  const member={...primary,id:'member',mergedItemIds:[],status:'paused',mergedInto:'main'};
  const cycle={...primary,id:'cycle',type:'cycle',mergedItemIds:[],periodDays:28,dueTime:oldTime('8月14日10:30')};
  const reachable={root:{chatId:'chat'},floors:[{id:'floor',assistantSeq:1,canonicalFingerprint:'body'}],floorMemories:[],entities:[],bodyTimes:new Map([['floor',current]])};
  const batches=[{cutoffFloorId:'floor',cutoffAssistantSeq:1,dependencies:[],changes:[primary,member,cycle],sourceKeys:[]}];
  const before=structuredClone(batches);
  assert.equal(timeHours(observed,current),58);
  assert.equal(effectiveTime(observed).date,'7月17日（年份未明）');
  const structured=projectTime('2026-07-17'); assert.equal(effectiveTime(structured),structured);
  assert.equal(validTimeProjection({...primary,projection:{observationKey:'old-key',applicableTime:oldTime('7月19日20:30'),text:'仍可能不适'}},current),true);
  const prepared=await prepareTimeBatch(reachable,batches,{currentReview:true,allowInitialProjection:true});
  const dto=prepared.request.trackedItems.find(item=>item.id==='main');
  assert.equal(dto.observationTime.monthDay,17); assert.equal(dto.observationElapsedHours,58); assert.equal(dto.mergedObservations[0].observationTime.monthDay,17);
  const compiled=await compileTimeResponse({changes:prepared.request.trackedItems.map(item=>({itemId:item.id,progression:'可能逐步减轻，未确认恢复',assessmentReason:''}))},prepared,batches);
  assert.equal(compiled.changes.find(item=>item.id==='main').reviewAssessment,null);
  assert.deepEqual(compiled.changes.find(item=>item.id==='main').observationTime,observed);
  assert.deepEqual(compiled.changes.find(item=>item.id==='cycle').dueTime,cycle.dueTime);
  assert.equal(compiled.changes.find(item=>item.id==='main').observationKey,'old-key');
  const reminders=timeRecallProjection(compiled.changes,{entities:[],currentState:[],identityProjection:{}},current).reminders;
  assert.match(reminders.find(item=>item.itemId==='main').text,/距发生2天/);assert.doesNotMatch(reminders.find(item=>item.itemId==='main').text,/58小时/);
  assert.deepEqual(batches,before); assert.deepEqual(observed,oldTime('七月十七10:30'));
  reachable.bodyTimes.set('floor',projectTime('星际007年霜月初五'));
  const incomparable=await prepareTimeBatch(reachable,batches,{currentReview:true,allowInitialProjection:true});
  const unknown=await compileTimeResponse({changes:[{itemId:'main',progression:'可能减轻',assessmentReason:''}]},incomparable,batches);
  assert.match(unknown.changes[0].reviewAssessment.reason,/时间间隔无法确认/);
});

test('时间标签变动仍保留已落盘覆盖', async () => {
  const raws=['七月十七10:30','次日 11:30','2026-07-19 20:30','21:30','2026年5月10日至2026年5月12日'];
  const chat=raws.flatMap(raw=>[{is_user:false,mes:`<Ti>${raw}</Ti>甲仍有不适。`},{is_user:true,mes:'继续'}]);
  const candidates=await scanAssistantCandidates(chat,{chatId:'chat'});
  const reachable={root:{chatId:'chat'},floors:candidates.map((candidate,index)=>createFloorRecord({candidate,id:`floor${index}`,chatId:'chat',narrativeGeneration:'gen'})),floorMemories:[]};
  const source=await readTimeBody(reachable,{chat},{storyClockReferenceTags:'Ti'});
  const expected=[await timeFingerprint([null,null,raws[0]]),await timeFingerprint([null,'11:30',raws[1]]),await timeFingerprint(['2026-07-19','20:30',null]),await timeFingerprint(['2026-07-19','21:30',null])];
  expected.push('sha256:4a2da73f7bcb96dbc8db7981a915650497584d75ad6db4e2048503b34b2444ba');
  assert.deepEqual(source.bodyFloors.map(body=>body.timeSourceFingerprint),expected);
  assert.equal(source.bodyFloors[0].observationTime.monthDay,17); assert.equal(source.bodyFloors[1].observationTime.monthDay,18);
  assert.equal(projectTimeSource(raws[0]).clock,null,'来源指纹维持旧规则，不把紧邻日期数字的时钟并入旧哈希');
  const body=source.bodyFloors[0], batch={cutoffFloorId:body.floorId,dependencies:[],sourceKeys:[],changes:[],bodyReads:[{floorId:body.floorId,canonicalFingerprint:body.canonicalFingerprint,timeSourceFingerprint:expected[0],from:0,to:body.content.length,totalCharacters:body.content.length}]};
  assert.equal(timeBodyReads([batch],source).get(body.floorId).length,1);
  assert.equal(planTimeBody(source,[batch],{history:true}).groups.flat().some(row=>row.floorId===body.floorId),false,'旧完整读取覆盖不因哈希算法升级重读');
  const partial={...batch,bodyReads:[{...batch.bodyReads[0],to:Math.floor(body.content.length/2)}]};
  const partialPlan=planTimeBody(source,[partial],{history:true}).groups.flat().filter(row=>row.floorId===body.floorId);
  assert.equal(partialPlan.length,1); assert.equal(partialPlan[0].from,partial.bodyReads[0].to,'旧部分覆盖从原 to 续读');
  chat[0].mes=chat[0].mes.replace(raws[0],'七月十八10:30');
  const changed=await readTimeBody(reachable,{chat},{storyClockReferenceTags:'Ti'});
  assert.notEqual(changed.bodyFloors[0].timeSourceFingerprint,expected[0]);
  assert.deepEqual(timeBodyReads([batch],changed).get(body.floorId),[batch.bodyReads[0]],'时间标签变化不撤销保存时的已读区间');
  assert.equal(planTimeBody(changed,[batch],{history:true}).groups.flat().find(row=>row.floorId===body.floorId)?.from,0,'正文时间值真实变化后开启新正文版本');

  const rangeBody=source.bodyFloors[4], rangeBatch={cutoffFloorId:rangeBody.floorId,dependencies:[],sourceKeys:[],changes:[],bodyReads:[{floorId:rangeBody.floorId,canonicalFingerprint:rangeBody.canonicalFingerprint,timeSourceFingerprint:expected[4],from:0,to:rangeBody.content.length,totalCharacters:rangeBody.content.length}]};
  assert.equal(projectTimeSource(raws[4]).date,'2026-05-10','v0.5.7 来源视图仍取日期范围首日');
  assert.equal(planTimeBody(source,[rangeBatch],{history:true}).groups.flat().some(row=>row.floorId===rangeBody.floorId),false,'完整旧范围指纹视为已读');
  const rangePartial={...rangeBatch,bodyReads:[{...rangeBatch.bodyReads[0],to:Math.floor(rangeBody.content.length/2)}]};
  const rangePartialPlan=planTimeBody(source,[rangePartial],{history:true}).groups.flat().find(row=>row.floorId===rangeBody.floorId);
  assert.equal(rangePartialPlan?.from,rangePartial.bodyReads[0].to,'部分旧范围覆盖从原位置续读');

  const manualFloor=reachable.floors[2], manualReachable={...reachable,
    floorMemories:[{id:'manual-time',floorId:manualFloor.id,recordStatus:'active',chronology:[{time:{kind:'explicit',sourceText:'2026-07-19 20:30',normalized:null}}]}],
    run:{diagnostics:{floorProvenance:{[manualFloor.id]:{timeEdited:true}}}},
  };
  const manualSource=await readTimeBody(manualReachable,{chat},{storyClockReferenceTags:'Ti'}), manualBody=manualSource.bodyFloors[2];
  assert.equal(manualBody.timeSourceFingerprint,expected[2],'人工时间与原戳相同时沿用旧哈希视图');
  const manualBatch={cutoffFloorId:manualFloor.id,dependencies:[],sourceKeys:[],changes:[],bodyReads:[{floorId:manualFloor.id,canonicalFingerprint:manualBody.canonicalFingerprint,timeSourceFingerprint:expected[2],from:0,to:manualBody.content.length,totalCharacters:manualBody.content.length}]};
  assert.equal(planTimeBody(manualSource,[manualBatch],{history:true}).groups.flat().some(row=>row.floorId===manualFloor.id),false,'手动 history 识别旧完整覆盖');
  manualReachable.floorMemories[0].chronology[0].time.sourceText='2026-07-20 21:30';
  const manualChanged=await readTimeBody(manualReachable,{chat},{storyClockReferenceTags:'Ti'});
  assert.notEqual(manualChanged.bodyFloors[2].timeSourceFingerprint,expected[2],'只改人工时间值也开启新正文版本');
  assert.equal(planTimeBody(manualChanged,[manualBatch],{history:true}).groups.flat().find(row=>row.floorId===manualFloor.id)?.from,0);
  assert.equal(projectTimeSource(raws[0]).date,null);
});


test('末尾星期注记保汉字日期/纪年/闰月身份，失败时不退成普通numeric日期', () => {
  for (const suffix of [' 周三',' 星期三','，周三','(星期三)','（周三）','周三']) {
    const raw=`星际007年3月5日${suffix}`;
    const time=projectTime(raw);
    assert.match(time.date,/星际/); assert.equal(time.year,7); assert.equal(time.monthDay,5); assert.equal(time.day,null); assert.equal(time.raw,raw);
    assert.equal(timeDistance(time,projectTime(`木叶历7年3月6日${suffix.replaceAll('三','四')}`)),null);
    assert.equal(projectTime(`二〇二六年七月十七日${suffix}`).date,'2026-07-17');
    const leap=projectTime(`闰3月5日${suffix}`);
    assert.match(leap.date,/闰/); assert.equal(timeDistance(leap,projectTime('3月6日')),null);
  }
  assert.equal(projectTime('星际007年秋月第二个星期三').weekOrdinal,2);
  assert.equal(projectTime('星际007年秋月第二个星期三（周三）').weekOrdinal,2);
  assert.equal(projectTime('星际007年3月5日 原因未知').date,null);
  assert.equal(projectTime('闰3月5日 原因未知').date,null);
  assert.equal(projectTimeSource('星际007年3月5日 周三').date,'3月5日（年份未明）','来源专用旧算法不修改');
});

test('末尾成对括注只作为计算视图，钟点不从括注借入且冲突日期不盲取', () => {
  const samples = [
    ['1年夏1日 周一 18:00(匿名说明)', '1年夏1日', 18 * 60],
    ['1年夏1日 周一 18:00（匿名说明）', '1年夏1日', 18 * 60],
    ['1年夏1日 周一 (18:00)', '1年夏1日', null],
    ['1年夏1日 周一（约18:00）', '1年夏1日', null],
    ['1年夏1日 周一（18:00-18:10）', '1年夏1日', null],
    ['2026年7月17日 周五 18:00（补充说明）', '2026-07-17', 18 * 60],
    ['2026年7月17日 周五（2026年7月18日）', null, null],
  ];
  for (const [raw, date, minute] of samples) {
    const time = projectTime(raw);
    assert.equal(time.raw, raw, '完整原文保留');
    assert.equal(time.date, date, raw);
    assert.equal(time.minute, minute, raw);
  }
  assert.equal(projectTime('2026年7月17日 18:00').date, '2026-07-17', '无括注公历仍可解析');
  assert.equal(projectTime('1年夏1日 周一').monthDay, 1, '无括注中文日号仍可解析');
  assert.equal(projectTimeSource('2026年7月17日 18:00(匿名说明)').minute, null, '旧来源投影合同不变');
});

test('约略词只修饰紧邻钟点，日期本身约略时不保留精确日期或分钟', () => {
  const special = projectTime('1年夏1日 周一 约18:00');
  assert.equal(special.date, '1年夏1日');
  assert.equal(special.minute, null);
  assert.equal(special.clock, null);
  for (const raw of ['2026年5月10日左右 18:00', '2026年5月10日左右 18:00左右']) {
    const time = projectTime(raw);
    assert.equal(time.date, null, raw);
    assert.equal(time.minute, null, raw);
    assert.equal(time.raw, raw, '原始时间保留');
  }
  assert.equal(projectTime('2026年5月10日 18:00左右').date, '2026-05-10', '仅钟点约略时保留明确日期');
  assert.equal(projectTime('2026年5月10日 18:00左右').minute, null);
});

test('日期前后约略词不被误读成纪年或钟点修饰', () => {
  const approximateDates = [
    '约2026年5月10日 18:00', '大约2026年5月10日 18:00', '大約2026年5月10日 18:00',
    '大概2026年5月10日 18:00', '约莫2026年5月10日 18:00', '約2026年5月10日 18:00',
    '约 二〇二六年5月10日 18:00', '約公历2026年5月10日 18:00',
    '大约1年夏1日 周一 18:00', '1年夏1日 周一左右 18:00',
  ];
  for (const raw of approximateDates) {
    const time = projectTime(raw);
    assert.equal(time.date, null, raw);
    assert.equal(time.minute, null, raw);
    assert.equal(time.clock, null, raw);
    assert.equal(time.raw, raw, '保留原文');
  }
  for (const raw of ['约翰历1年夏1日 18:00', '约克历1年夏1日 18:00', '大约历1年夏1日 18:00']) {
    const time = projectTime(raw);
    assert.ok(time.date, raw);
    assert.equal(time.minute, 18 * 60, raw);
  }
  for (const raw of ['2026年5月10日 约18:00', '2026年5月10日左右 18:00']) {
    const time = projectTime(raw);
    assert.equal(time.date, raw.includes('左右') ? null : '2026-05-10', raw);
    assert.equal(time.minute, null, raw);
    assert.equal(time.clock, null, raw);
  }
  for (const raw of ['2026年5月10日（左右）', '2026年5月10日（左右） 18:00', '2026年5月10日 (左右) 18:00', '1年夏1日 周一（左右）']) {
    const time = projectTime(raw);
    assert.equal(time.date, null, raw);
    assert.equal(time.minute, null, raw);
    assert.equal(time.clock, null, raw);
  }
  for (const raw of ['2026年5月10日 18:00（左右）', '2026年5月10日 18:00 (around)']) {
    const time = projectTime(raw);
    assert.equal(time.date, '2026-05-10', raw);
    assert.equal(time.minute, raw.includes('左右') ? null : 18 * 60, raw);
  }
  assert.equal(projectTime('2026年5月10日 18:00（补充说明）').minute, 18 * 60, '普通括注仍按原钟点解析');
});


test('古法时辰剥离后保具名纪年和中文日期，纯钟点只沿现有锚定', () => {
  const value = projectTime('星际七年秋月初五 卯時');
  assert.equal(value.year, 7); assert.equal(value.monthDay, 5);
  assert.equal(value.minute, null); assert.match(value.date, /星际7年秋月5日/u);
  assert.equal(projectTime('辰', projectTime('2026-10-23')).date, '2026-10-23');
  assert.equal(projectTime('卯时').date, null);
});


test('十二时辰与初正刻保范围，单字只在钟点边界且子时不擅自换日', () => {
  const mapping = [['子',null,null],['丑',60,180],['寅',180,300],['卯',300,420],['辰',420,540],['巳',540,660],['午',660,780],['未',780,900],['申',900,1020],['酉',1020,1140],['戌',1140,1260],['亥',1260,1380]];
  for (const [branch, min, max] of mapping) {
    for (const suffix of ['', '时', '時']) {
      const value = projectTime(`2026年10月23日 ${branch}${suffix}`);
      assert.equal(value.date, '2026-10-23'); assert.equal(value.minute, null);
      assert.deepEqual(storyTimeBounds(value), min === null ? null : { min, max, kind: 'range' });
    }
  }
  for (const [raw, min, max] of [['卯初',300,360],['卯正',360,420],['卯初一刻',315,330],['卯正3刻',405,420],['子初',1380,1440],['子正',0,60]]) {
    const value = projectTime(`2026年10月23日 ${raw}`); assert.equal(value.date,'2026-10-23'); assert.equal(value.minute,null);
    assert.deepEqual(storyTimeBounds(value),{min,max,kind:'range'});
  }
  for (const raw of ['辰时左右','辰时（左右）','（辰时）','卯时三刻','卯初四刻','甲辰年','卯月','星辰']) assert.equal(storyTimeBounds({raw}), null, raw);
  const a = projectTime('卯时', projectTime('1年夏1日', null, {calendar:{months:4,prefix:''}}));
  const b = projectTime('酉时', a);
  assert.equal(effectiveTime(a).date,'1年2月1日'); assert.equal(timeHours(a,b),null);
  assert.deepEqual(timeHoursRange(a,b),{min:10,max:14});
  const nextDay=shiftTime(a,1); assert.equal(nextDay.clock,'卯时'); assert.deepEqual(timeHoursRange(a,nextDay),{min:22,max:26});
  assert.equal(timeHours(a,nextDay),null);
  assert.deepEqual(storyTimeBounds(projectTime('次日 卯时',a)),{min:300,max:420,kind:'range'});
});

test('人工五格时辰范围不丢端点，括注与约略不被升级成精确钟点', () => {
  for (const raw of ['约卯时至酉时','卯时至酉时左右','卯时至酉时（左右）','卯时至约酉时','卯时左右至酉时']) {
    const fields=storyTimeFields(`2026年10月23日 ${raw}`); assert.equal(fields.day,'23'); assert.equal(fields.clock,raw.normalize('NFKC'));
    assert.equal(formatStoryTimeFields({...fields,day:'24'}),`2026年10月24日 ${raw.normalize('NFKC').replace('至','~')}`);
  }
  const fields = storyTimeFields('嘉靖三年正月初五 卯时至酉时');
  assert.equal(fields.clock,'卯时至酉时');
  assert.equal(formatStoryTimeFields({...fields,day:'六'}),'嘉靖3年1月6日 卯时~酉时');
  assert.equal(storyTimeFields('2026年10月23日（18:00）').clock,'');
  assert.equal(storyTimeFields('2026年10月23日 18:00左右').clock,'');
  assert.equal(storyTimeFields('2026年10月23日（卯时）').clock,'');
  for (const raw of ['卯时左右','约辰时','大约辰时','辰时（左右）']) {
    const fields=storyTimeFields(`2026年10月23日 ${raw}`); assert.equal(fields.clock,raw.normalize('NFKC'));
    assert.equal(formatStoryTimeFields({...fields,day:'24'}),`2026年10月24日 ${raw.normalize('NFKC')}`);
    assert.equal(storyTimeBounds(projectTime(formatStoryTimeFields({...fields,day:'24'}))),null);
  }
  assert.equal(storyTimeBounds(projectTime('2026年10月23日 卯时（左右）')),null);
});

test('古法范围真实prepare编译结果立即显示当下推测，推进倒退不复用旧推测', async () => {
  const observed = projectTime('2026年10月23日 卯时');
  const item = {id:'main',subjectEntityId:'person',subjectName:'甲',type:'body',label:'擦伤',status:'active',observation:'仍有不适',observationKey:'key',observationTime:observed,occurrenceTime:observed,dueTime:projectTime(''),sourceRefs:[{floorId:'floor',canonicalFingerprint:'body'}],stateRefs:[]};
  const batches = [{cutoffFloorId:'floor',cutoffAssistantSeq:1,dependencies:[],changes:[item],sourceKeys:[]}], before=structuredClone(batches);
  const reachable={root:{chatId:'chat'},floors:[{id:'floor',assistantSeq:1,canonicalFingerprint:'body'}],floorMemories:[],entities:[],bodyTimes:new Map([['floor',observed]])};
  const prepared=await prepareTimeBatch(reachable,batches,{currentReview:true,allowInitialProjection:true});
  assert.equal(prepared.request.trackedItems[0].observationElapsedHours,null);
  assert.deepEqual(prepared.request.trackedItems[0].observationElapsedHoursRange,{min:-2,max:2});
  const compiled=await compileTimeResponse({changes:[{itemId:'main',progression:'当前观察仍不适，恢复未确认',assessmentReason:''}]},prepared,batches);
  assert.equal(validTimeProjection(compiled.changes[0],observed),true);
  const source={entities:[],currentState:[],identityProjection:{}};
  const immediate=timeRecallProjection(compiled.changes,source,observed).reminders;
  assert.equal(immediate.length,1); assert.doesNotMatch(immediate[0].text,/距发生0天|0小时/);
  const later=projectTime('2026年10月23日 酉时');
  assert.equal(validTimeProjection(compiled.changes[0],later),false);
  assert.deepEqual(timeHoursRange(observed,later),{min:10,max:14});
  assert.equal(validTimeProjection(compiled.changes[0],projectTime('2026年10月23日 寅时')),false);
  assert.equal(Object.hasOwn(compiled.currentTime,'min'),false);
  assert.equal(Object.hasOwn(compiled.changes[0].observationTime,'max'),false);
  assert.deepEqual(batches,before);
});

test('古法正文读取保旧来源指纹和已读覆盖，实际钟点变动仍有独立文字见证', async () => {
  const stamp=clock=>`<!-- QQJ-start | date=2026年10月23日 | weekday=周五 | time=${clock} -->甲仍有不适。<!-- QQJ-end | date=2026年10月23日 | weekday=周五 | time=${clock} -->`;
  const chat=[{is_user:false,mes:stamp('卯时')},{is_user:true,mes:'继续'},{is_user:false,mes:stamp('酉时')},{is_user:true,mes:'继续'}];
  const candidates=await scanAssistantCandidates(chat,{chatId:'chat'});
  const reachable={root:{chatId:'chat'},floors:candidates.map((candidate,index)=>createFloorRecord({candidate,id:`floor${index}`,chatId:'chat',narrativeGeneration:'gen'})),floorMemories:[]};
  const source=await readTimeBody(reachable,{chat});
  assert.deepEqual(timeHoursRange(source.bodyFloors[0].observationTime,source.bodyFloors[1].observationTime),{min:10,max:14});
  assert.equal(source.bodyFloors[0].timeSourceFingerprint,await timeFingerprint(['2026-10-23',null,null]));
  assert.notEqual(source.bodyFloors[0].clockContentFingerprint,source.bodyFloors[1].clockContentFingerprint);
  const body=source.bodyFloors[0], batch={cutoffFloorId:body.floorId,dependencies:[],sourceKeys:[],changes:[],bodyReads:[{floorId:body.floorId,canonicalFingerprint:body.canonicalFingerprint,timeSourceFingerprint:body.timeSourceFingerprint,from:0,to:body.content.length,totalCharacters:body.content.length}]};
  assert.equal(planTimeBody(source,[batch]).groups.flat().some(row=>row.floorId===body.floorId),false);
  chat[0].mes=stamp('辰时'); const changed=await readTimeBody(reachable,{chat});
  assert.notEqual(changed.bodyFloors[0].clockContentFingerprint,body.clockContentFingerprint);
});

test('同范围与未分初正子时只允许同楼当下观察，隔楼不假定先后或经过时长', async () => {
  for (const clock of ['子时','卯时']) {
  const observed=projectTime(`2026年10月23日 ${clock}`);
  const item={id:'midnight',subjectEntityId:'person',subjectName:'甲',type:'body',label:'伤情',status:'active',observation:'仍有不适',observationKey:'key',observationTime:observed,occurrenceTime:observed,dueTime:projectTime(''),sourceRefs:[{floorId:'floor',canonicalFingerprint:'body'}],stateRefs:[]};
  const batches=[{cutoffFloorId:'floor',cutoffAssistantSeq:1,dependencies:[],changes:[item],sourceKeys:[]}];
  const reachable={root:{chatId:'chat'},floors:[{id:'floor',assistantSeq:1,canonicalFingerprint:'body'}],floorMemories:[],entities:[],bodyTimes:new Map([['floor',observed]])};
  const prepare=()=>prepareTimeBatch(reachable,batches,{currentReview:true,allowInitialProjection:true});
  let prepared=await prepare(), compiled=await compileTimeResponse({changes:[{itemId:'midnight',progression:'当下仍不适',assessmentReason:''}]},prepared,batches);
  assert.equal(compiled.changes[0].reviewAssessment,null); assert.equal(validTimeProjection(compiled.changes[0],observed),true);
  assert.equal(prepared.request.trackedItems[0].elapsedHours,null); assert.deepEqual(timeHoursRange(observed,observed),clock==='子时'?null:{min:-2,max:2});
  reachable.floors.push({id:'later',assistantSeq:2,canonicalFingerprint:'new'}); reachable.bodyTimes.set('later',observed);
  prepared=await prepare(); compiled=await compileTimeResponse({changes:[{itemId:'midnight',progression:'当下仍不适',assessmentReason:''}]},prepared,batches);
  assert.match(compiled.changes[0].reviewAssessment.reason,/范围先后未明/); assert.equal(compiled.changes[0].projection,null);
  }
});

test('初刻正刻末刻完整消费，明确纪年日期保留且不提高钟点精度', () => {
  for (const [suffix, bounds] of [['初刻', { min: 1140, max: 1200, kind: 'range' }], ['正刻', { min: 1200, max: 1260, kind: 'range' }], ['末刻', null]]) {
    const raw = `大梁二十九年十二月十四戌时${suffix}`;
    const time = projectTime(raw);
    assert.equal(time.year, 29, raw); assert.equal(time.month, 12, raw); assert.equal(time.monthDay, 14, raw);
    assert.equal(time.minute, null); assert.deepEqual(storyTimeBounds(time), bounds);
    const fields = storyTimeFields(raw); assert.equal(fields.day, '14'); assert.equal(fields.clock, `戌时${suffix}`);
    assert.equal(formatStoryTimeFields(fields), '大梁29年12月14日 戌时' + suffix);
    assert.equal(projectTime(`戌时${suffix}`).date, null, '纯时辰不创建日期');
    const range = raw + '至亥时', rangeFields = storyTimeFields(range);
    assert.equal(rangeFields.year, '29'); assert.equal(rangeFields.day, '14'); assert.equal(rangeFields.clock, `戌时${suffix}至亥时`);
    assert.equal(projectTime(range).date, null, '时间范围仍沿原合同保未知单点');
    assert.equal(formatStoryTimeFields(rangeFields), `大梁29年12月14日 戌时${suffix}~亥时`);
  }
  for (const half of ['初', '正']) for (const quarter of ['一', '二', '三']) {
    const time = projectTime(`昭元二年六月廿三卯时${half}${quarter}刻`);
    assert.equal(time.year, 2); assert.equal(time.monthDay, 23); assert.ok(storyTimeBounds(time));
  }
  assert.equal(projectTime('大梁二十九年十二月二十一未时二刻').monthDay, 21);
});
