import { compileTimeCreate, compileTimeEdits, effectiveTime, formatStoryTime } from '../time-engine.js';
import { manualChronologyTime } from '../history-replace.js';

export const MANUAL_KINDS = Object.freeze(['memory_metadata','people_selection','people_order','people_avatar_remove','place_attach_children','prequel_edit','time_create','time_update','time_delete']);
export const optionalModule = kind => kind === 'wrapper_update' ? 'wrappers' : kind === 'prequel_edit' ? 'prequel' : kind?.startsWith('time_') ? 'time' : kind?.startsWith('echo_') ? 'echo' : null;
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const fail = message => { throw Error(message); };
const own = (value,key) => Object.hasOwn(value??{},key);
const text = (value,max,allowEmpty=true) => {
  if(typeof value!=='string'||value.length>max||!allowEmpty&&!value.trim())fail('请填写有效文字并保留原字段长度限制');
  return value;
};
function fieldsOf(input,allowed) {
  const value=input.fields;
  if(!value||typeof value!=='object'||Array.isArray(value)||!Object.keys(value).length||Object.keys(value).some(key=>!allowed.includes(key)))fail('请提供有效的修改字段');
  return value;
}
const list = (value,max) => Array.isArray(value)&&value.length<=max?value:fail('字段需要有效数组');
const person = (snapshot,ref) => snapshot.people.find(p=>p.ref===ref)??fail('人物不存在，请先查询');
const personName = (snapshot,id) => snapshot.people.find(p=>p.entityId===id)?.name??snapshot.time?.items.find(p=>p.subjectEntityId===id)?.subjectName??id;
const showNames = (snapshot,ids) => ids.map(id=>personName(snapshot,id)).join('、')||'（空）';
const rowFor = (snapshot,ref) => {
  const row=snapshot.rows.find(r=>r.ref===ref);
  if(!row?.editable||!row.summary||!row.metadata)fail('该楼没有可编辑的有效记忆');
  return row;
};
const metadataLabels = {timeText:'时间',locations:'地点',participantNames:'参与者',exactAnchors:'关键原文',revisionNote:'修订说明'};
function formatMetadata(snapshot,key,value) {
  if(key==='locations')return value.map(item=>item.name).join('、')||'（空）';
  if(key==='participantNames')return value.join('、')||'（空）';
  if(key==='exactAnchors')return value.map(item=>`载体：${item.carrier||'原文片段'}\n${item.exactText}\n知情：${showNames(snapshot,item.knownEntityIds??[])}`).join('\n\n')||'（空）';
  return value||'（空）';
}
const displayMetadata = (snapshot,fields) => Object.entries(fields).map(([key,value])=>`${metadataLabels[key]}：${formatMetadata(snapshot,key,value)}`).join('\n');
function editList(current,changes,idKey,build,maximum) {
  const result=structuredClone(current), used=new Set();
  for(const change of list(changes,maximum)) {
    const id=change?.[idKey]??null, index=id===null?-1:result.findIndex(item=>item[idKey]===id);
    if(id!==null&&(index<0||used.has(id)))fail('条目引用已变化或重复，请重新读取该楼');
    if(id!==null)used.add(id);
    if(change?.remove===true){if(index<0)fail('请选择要删除的已有条目');result.splice(index,1);continue;}
    const value=build(change,index>=0?result[index]:null);
    if(index>=0)result[index]=value;else result.push(value);
  }
  return list(result,maximum);
}
function metadataProposal(snapshot,input) {
  const row=rowFor(snapshot,input.ref), current=row.metadata;
  const fields=fieldsOf(input,['timeText','locationChanges','participantNames','anchorChanges','revisionNote']);
  const next={};
  if(own(fields,'timeText'))next.timeText=text(fields.timeText,500).trim();
  if(own(fields,'locationChanges')) next.locations=editList(current.locations,fields.locationChanges,'itemId',(item,prior)=>({itemId:prior?.itemId??null,name:text(item.name??prior?.name,500,false).trim()}),80);
  if(own(fields,'participantNames'))next.participantNames=list(fields.participantNames,80).map(name=>text(name,500,false).trim());
  if(own(fields,'anchorChanges'))next.exactAnchors=editList(current.exactAnchors,fields.anchorChanges,'anchorId',(item,prior)=>{
    const carrier=text(item.carrier??prior?.carrier??'',500),exactText=text(item.exactText??prior?.exactText??'',2000,false);
    const knownEntityIds=own(item,'knownRefs')?[...new Set(list(item.knownRefs,80).map(ref=>person(snapshot,ref).entityId))].sort():prior?.knownEntityIds??[];
    const result={anchorId:prior?.anchorId??null,carrier,exactText,knownEntityIds};
    if(!carrier.trim()&&!same(result,prior))fail('新增或修订关键原文需要载体名称');
    return result;
  },60);
  if(own(fields,'revisionNote'))next.revisionNote=text(fields.revisionNote,1000,false).trim();
  const before=Object.fromEntries(Object.keys(next).map(key=>[key,current[key]]));
  if(same(before,next))fail('本楼记忆没有变化');
  const effects=[];
  if(own(next,'locations')||own(next,'participantNames'))effects.push('地点或参与者改变后，相关位置证据会依照现有人工编辑规则重新核对，历史原文保持。');
  if(own(next,'exactAnchors'))effects.push('仅修改指定关键原文；知情范围按所列人物，相关传话或认知记录可能随原文修订。');
  const displayBefore={...before},displayAfter={...next};
  if(own(fields,'anchorChanges')){
    const ids=new Set(fields.anchorChanges.map(item=>item.anchorId).filter(Boolean));
    displayBefore.exactAnchors=before.exactAnchors.filter(item=>ids.has(item.anchorId));
    displayAfter.exactAnchors=next.exactAnchors.filter(item=>ids.has(item.anchorId)||item.anchorId===null);
  }
  return {data:{floorId:row.memoryAnchorFloorId??row.floorId,fields:next},label:`酒馆${row.messageIndex}楼`,from:displayMetadata(snapshot,displayBefore),to:displayMetadata(snapshot,displayAfter),effects};
}
function peopleProposal(snapshot,input) {
  if(!snapshot.profileWritable||!snapshot.peopleWorkspace)fail('人物资料当前不可编辑');
  const workspace=snapshot.peopleWorkspace;
  if(input.kind==='people_avatar_remove'){
    const row=person(snapshot,input.ref);
    if(row.profileEditable===false||!row.hasAvatar)fail('该人物没有可移除的头像绑定');
    return {data:{entityId:row.entityId},label:row.name,from:'已有头像',to:'移除头像绑定',effects:['磁盘原图保留。']};
  }
  const editable=ref=>{const row=person(snapshot,ref);if(row.profileEditable===false)fail('该人物当前不可选');return row.entityId;};
  if(input.kind==='people_selection'){
    const fields=fieldsOf(input,['addRefs','removeRefs']);
    const adds=list(fields.addRefs??[],500).map(editable),removes=list(fields.removeRefs??[],500).map(editable);
    if(adds.some(id=>removes.includes(id)))fail('同一人物不能同时加入和移出');
    const before=workspace.selectedIds,after=[...new Set([...before.filter(id=>!removes.includes(id)),...adds])];
    if(same(before,after))fail('重要人物选择没有变化');
    const effects=adds.some(id=>!before.includes(id))?['首次加入重要人物后，缺少资料者可能按原有自动整理规则调用摘要 API。']:[];
    return {data:{ids:after,addedIds:adds,removedIds:removes},label:'重要人物',from:showNames(snapshot,before),to:showNames(snapshot,after),effects};
  }
  const fields=fieldsOf(input,['refs']);
  const requested=list(fields.refs,500).map(editable);
  if(new Set(requested).size!==requested.length)fail('人物顺序包含重复人物');
  const before=workspace.displayOrder??workspace.orderIds;
  const after=[...requested,...before.filter(id=>!requested.includes(id))];
  if(same(before,after))fail('人物顺序没有变化');
  return {data:{ids:after},label:'人物顺序',from:showNames(snapshot,before.filter(id=>requested.includes(id))),to:showNames(snapshot,requested),effects:['所列人物移到前面，其余人物的相对顺序保留。']};
}
function placeAttachProposal(snapshot,input) {
  if(!snapshot.placeWritable)fail('地点资料当前不可编辑');
  const target=snapshot.places.find(place=>place.ref===input.ref);
  if(!target)fail('目标地点不存在，请先查询');
  const fields=fieldsOf(input,['childRefs']), refs=list(fields.childRefs,500);
  const places=new Map(snapshot.places.map(place=>[place.entityId,place]));
  const ids=[...new Set(refs.map(ref=>snapshot.places.find(place=>place.ref===ref)?.entityId??fail('子地点已失效')))];
  const ancestors=id=>{const result=new Set();let parent=places.get(id)?.parentEntityId;while(parent&&!result.has(parent)){result.add(parent);parent=places.get(parent)?.parentEntityId;}return result;};
  if(ids.includes(target.entityId)||ids.some(id=>ancestors(target.entityId).has(id)))fail('不能把地点或其上级挂到自身下');
  const roots=ids.filter(id=>!ids.some(other=>id!==other&&ancestors(id).has(other))&&places.get(id).parentEntityId!==target.entityId);
  if(!roots.length)fail('所选地点已经属于目标或没有需要移动的子级');
  const path=id=>{const names=[];const seen=new Set();while(id&&!seen.has(id)){seen.add(id);names.unshift(places.get(id)?.displayName??id);id=places.get(id)?.parentEntityId;}return names.join(' / ')||'顶层';};
  return {data:{entityId:target.entityId,childIds:ids,roots},label:target.displayName,from:roots.map(id=>path(id)).join('\n'),to:roots.map(id=>`${path(target.entityId)} / ${places.get(id).displayName}`).join('\n'),effects:['只移动所选根地点，其原有下级关系随同保留。']};
}
function prequelProposal(snapshot,input) {
  if(!snapshot.prequel?.available)fail('前情暂不可读取或编辑');
  const fields=fieldsOf(input,['text','from','to']);
  const prior=snapshot.prequel.text;
  if(own(fields,'text')){
    if(Object.keys(fields).length!==1)fail('请只选完整前情或一处局部替换');
    const after=text(fields.text,Number.MAX_SAFE_INTEGER);
    if(same(prior,after))fail('前情没有变化');
    return {data:{text:after},label:'当前聊天前情',from:prior||'（空）',to:after||'清空前情',effects:['保存到当前聊天前情，后续召回按需选段。']};
  }
  const from=text(fields.from,Number.MAX_SAFE_INTEGER,false),to=text(fields.to,Number.MAX_SAFE_INTEGER),at=prior.indexOf(from);
  if(at<0||prior.indexOf(from,at+from.length)>=0||from===to)fail('旧前情片段不存在、重复或没有变化');
  return {data:{from,to,offset:at},label:'当前聊天前情',from,to:to||'删除片段',effects:['只替换前情中的这处文字。']};
}
const timeFields=['label','observation','observationTime','occurrenceTime','dueTime','periodDays','status','subjectRef','projectionText'];
const timeLabels={label:'名称',observation:'观察描述',observationTime:'观察时间',occurrenceTime:'发生时间',dueTime:'约定期限或预计周期日',periodDays:'周期天数',status:'状态',subjectEntityId:'人物',type:'类型',projectionText:'当前推测'};
const timeStatuses={active:'持续追踪',completed:'已完成',paused:'暂停',cancelled:'移除'};
const timeTypes={body:'身体状态',cycle:'周期',deadline:'约定期限'};
const timeValues=item=>({label:item.label,observation:item.observation,observationTime:effectiveTime(item.observationTime),occurrenceTime:effectiveTime(item.occurrenceTime),dueTime:effectiveTime(item.dueTime),periodDays:item.periodDays??null,status:item.status,subjectEntityId:item.subjectEntityId,type:item.type,projectionText:item.projection?.text??null,mergedInto:item.mergedInto??null,mergedItemIds:item.mergedItemIds??[]});
export function displayTime(snapshot,item,keys=Object.keys(timeLabels)) {
  const value=timeValues(item);
  return keys.map(key=>{
    const raw=value[key];
    const rendered=key.endsWith('Time')?formatStoryTime(raw):key==='status'?timeStatuses[raw]:key==='type'?timeTypes[raw]:key==='subjectEntityId'?personName(snapshot,raw):raw;
    return `${timeLabels[key]}：${rendered??'（空）'}`;
  }).join('\n');
}
function getTimeItem(snapshot,ref) {
  if(!snapshot.time?.available)fail('近期事项暂不可读取或编辑');
  return snapshot.time.items.find(item=>item.ref===ref)??fail('近期事项不存在，请先查询');
}
export async function previewTimeMutation(snapshot,input) {
  if(!snapshot.time?.available)fail('时间推演当前不可编辑');
  if(input.kind==='time_delete'){
    const item=getTimeItem(snapshot,input.ref);
    if(!snapshot.time.stoppedIds.includes(item.id))fail('永久删除只适用于已停止事项；需要停止跟进请先修改状态');
    if(snapshot.time.pendingDeletionCount)fail('已有永久删除待续清，请先在近期事项中完成清理');
    return null;
  }
  const creating=input.kind==='time_create',item=creating?null:getTimeItem(snapshot,input.ref);
  const fields=fieldsOf(input,creating?[...timeFields,'type']:timeFields);
  const native={...fields};
  if(own(fields,'subjectRef')){
    const subject=snapshot.people.find(p=>p.ref===fields.subjectRef);const stored=snapshot.time.items.find(p=>`R:${p.subjectEntityId}`===fields.subjectRef);native.subjectEntityId=subject?.entityId??stored?.subjectEntityId??fail('请选择有效的事项人物');delete native.subjectRef;
  }
  for(const key of ['label','observation','projectionText','observationTime','occurrenceTime','dueTime'])if(own(native,key)&&typeof native[key]!=='string')fail('事项文字或时间格式无效');
  if(creating){if(!native.subjectEntityId)fail('请选择新增事项的人物');if(own(native,'projectionText')||own(native,'status'))fail('新增事项默认持续追踪，仅已有有效推测可编辑');}
  else if(own(native,'type'))fail('已有事项类型不可修改');
  if(!creating&&native.status==='active'&&item.status==='active'&&snapshot.time.stoppedIds.includes(item.id))fail('关联千事已停止关注，请通过千事关注恢复跟进');
  const batch=creating?await compileTimeCreate(native,snapshot.time.source,'v3-time-batch-preview','time-preview',snapshot.time.items):await compileTimeEdits([{itemId:item.id,observationKey:item.observationKey,fields:native}],snapshot.time.source,'v3-time-batch-preview',snapshot.time.items);
  const changes=batch.changes.map(change=>({...change,ref:`U:${change.id}`}));
  return {fields:native,changes};
}
function timeProposal(snapshot,input,native) {
  if(input.kind==='time_delete'){
    const item=getTimeItem(snapshot,input.ref);
    if(!snapshot.time.stoppedIds.includes(item.id))fail('永久删除只适用于已停止事项');
    const affected=snapshot.time.items.filter(other=>other.id!==item.id&&(other.mergedInto===item.id||(other.mergedItemIds??[]).includes(item.id)));
    return {data:{itemId:item.id,affectedIds:affected.map(other=>other.id)},label:`${personName(snapshot,item.subjectEntityId)} · ${item.label}`,from:displayTime(snapshot,item),to:'永久删除停止事项',effects:['包含此事项全部时间历史，不可恢复。',...affected.map(other=>`关联事项「${other.label}」的归并及旧推测将同时清除。`)]};
  }
  if(!native?.changes?.length)fail('近期事项预览尚未就绪');
  const creating=input.kind==='time_create',old=creating?null:getTimeItem(snapshot,input.ref),after=native.changes[0];
  const keys=creating?Object.keys(timeLabels):[...new Set([...Object.keys(native.fields),...Object.keys(timeLabels).filter(k=>!same(timeValues(old)[k],timeValues(after)[k]))])].filter(k=>own(timeLabels,k));
  const effects=[];
  if(old?.projection?.text&&!after.projection?.text)effects.push('修改后旧推测清除。');
  if(native.changes.length>1)effects.push(...native.changes.slice(1).map(item=>`关联事项「${item.label}」的归并状态或推测也会更新。`));
  return {data:{itemId:old?.id??null,fields:native.fields,expected:native.changes.map(timeValues),affectedIds:native.changes.map(c=>c.id)},label:`${personName(snapshot,after.subjectEntityId)} · ${after.label}`,from:old?displayTime(snapshot,old,keys):'新增近期事项',to:displayTime(snapshot,after,keys),effects};
}
export function createManualProposal(snapshot,input,native) {
  if(input.kind==='memory_metadata')return metadataProposal(snapshot,input);
  if(input.kind.startsWith('people_'))return peopleProposal(snapshot,input);
  if(input.kind==='place_attach_children')return placeAttachProposal(snapshot,input);
  if(input.kind==='prequel_edit')return prequelProposal(snapshot,input);
  return timeProposal(snapshot,input,native);
}
export function manualWitness(snapshot,proposal) {
  const {kind,data}=proposal;
  if(kind==='memory_metadata'){
    const row=snapshot.rows.find(r=>r.floorId===data.floorId);
    if(!row?.editable||!row.metadata)fail('记忆楼已变化');
    return Object.fromEntries(Object.keys(data.fields).map(key=>[key,row.metadata[key]]));
  }
  if(kind==='place_attach_children')return [data.entityId,...data.childIds].map(id=>{const row=snapshot.places.find(p=>p.entityId===id);if(!row)fail('地点已变化');return {id,parent:row.parentEntityId,name:row.displayName};});
  if(kind==='prequel_edit'){if(!snapshot.prequel?.available)fail('前情暂不可读取');return {hostChatId:snapshot.prequel.hostChatId,fingerprint:snapshot.prequel.fingerprint};}
  if(kind==='people_selection'||kind==='people_order'){if(!snapshot.profileWritable||!snapshot.peopleWorkspace)fail('人物资料暂不可编辑');return kind==='people_selection'?snapshot.peopleWorkspace.selectedIds:{order:snapshot.peopleWorkspace.orderIds,available:[...snapshot.peopleWorkspace.displayOrder??[]].sort()};}
  if(kind==='people_avatar_remove'){const p=snapshot.people.find(p=>p.entityId===data.entityId);if(!p||snapshot.profileReadable===false)fail('人物头像已变化');return p.avatarBinding;}
  if(!snapshot.time?.available)fail('近期事项暂不可编辑');
  if(kind==='time_create')return snapshot.time.source.floors.at(-1)?.id??null;
  return snapshot.time.items.filter(item=>[data.itemId,...(data.affectedIds??[])].includes(item.id)).map(item=>({id:item.id,observationKey:item.observationKey,stopped:snapshot.time.stoppedIds.includes(item.id)}));
}
export function manualKeys(proposal) {
  const {kind,data}=proposal;
  if(kind==='memory_metadata')return Object.keys(data.fields).map(key=>`memory:${data.floorId}:${key}`);
  if(kind==='people_selection')return ['peopleSelection'];
  if(kind==='people_order')return ['peopleOrder'];
  if(kind==='people_avatar_remove')return [`people:${data.entityId}:avatar`];
  if(kind==='prequel_edit')return ['prequel'];
  if(kind==='place_attach_children')return [`place:${data.entityId}:children`,...data.childIds.map(id=>`place:${id}:parentEntityId`)];
  if(kind==='time_create')return [];
  return [...new Set([data.itemId,...(data.affectedIds??[])])].map(id=>`time:${id}`);
}
export function applyPrequel(text, data) {
  if(own(data,'text'))return data.text.trim()?data.text:'';
  if(text.slice(data.offset,data.offset+data.from.length)!==data.from)fail('前情原句已变化');
  return text.slice(0,data.offset)+data.to+text.slice(data.offset+data.from.length);
}
export function verifyManual(snapshot,entry,result) {
  const {kind,data}=entry;
  if(kind==='memory_metadata'){
    const row=snapshot.rows.find(r=>r.floorId===data.floorId),actual=row?.metadata;
    if(!actual)return false;
    return Object.entries(data.fields).every(([key,value])=>{
      if(key==='timeText')return actual.timeText===manualChronologyTime(value).sourceText;
      if(key==='locations')return actual.locations.length===value.length&&value.every((item,index)=>item.name===actual.locations[index].name&&(!item.itemId||item.itemId===actual.locations[index].itemId));
      if(key==='exactAnchors')return actual.exactAnchors.length===value.length&&value.every((item,index)=>{const saved=actual.exactAnchors[index];return same({...item,anchorId:null},{...saved,anchorId:null})&&(!item.anchorId||item.anchorId===saved.anchorId);});
      if(key==='participantNames')return same(actual.participantNames,result.participantNames??value);
      return same(actual[key],value);
    });
  }
  if(kind==='place_attach_children')return data.childIds.every(id=>snapshot.places.find(p=>p.entityId===id)?.parentEntityId===(data.roots.includes(id)?data.entityId:entry.base.find(p=>p.id===id)?.parent));
  if(kind==='prequel_edit')return snapshot.prequel?.available&&snapshot.prequel.text===result.expected;
  if(kind==='people_selection'||kind==='people_order')return snapshot.profileReadable!==false&&same(kind==='people_selection'?snapshot.peopleWorkspace?.selectedIds:snapshot.peopleWorkspace?.orderIds,data.ids);
  if(kind==='people_avatar_remove')return snapshot.profileReadable!==false&&snapshot.people.some(p=>p.entityId===data.entityId&&!p.hasAvatar)&&!snapshot.peopleWorkspace?.avatarIds.includes(data.entityId);
  if(!snapshot.time?.available)return false;
  if(kind==='time_delete')return !snapshot.time.items.some(item=>item.id===data.itemId)&&snapshot.time.pendingDeletionCount===0
    && data.affectedIds.every(id=>{
      const related=snapshot.time.items.find(item=>item.id===id);
      return result.deletedIds?.includes(id)||!!related&&related.mergedInto!==data.itemId&&!(related.mergedItemIds??[]).includes(data.itemId)&&!related.projection;
    });
  const ids=kind==='time_create'?[result.createdItemId]:data.affectedIds;
  return ids.every((id,index)=>{const actual=snapshot.time.items.find(item=>item.id===id);return !!actual&&same(timeValues(actual),data.expected[index]);});
}
