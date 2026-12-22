import { FACT_TYPES, factWitness } from '../fact-provenance.js';

const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fail=message=>{throw Error(message);};
export const FACT_RECORDS=Object.freeze({
  informationTransfers:{key:'transfers',label:'传话',fields:{fromRef:'fromEntityId',toRefs:'toEntityIds',claimText:'claimText',channel:'channel'}},
  privateCognition:{key:'privateCognition',label:'内心',fields:{ownerRef:'ownerEntityId',content:'content',kind:'kind'}},
  observations:{key:'observations',label:'观察',fields:{subjectRef:'subjectEntityId',description:'description',kind:'kind'}},
  actions:{key:'actions',label:'动作',fields:{actorRef:'actorEntityId',targetRefs:'targetEntityIds',action:'action',completion:'completion',result:'result'}},
  commitments:{key:'commitments',label:'承诺',fields:{speakerRef:'speakerEntityId',coSpeakerRefs:'coSpeakerEntityIds',targetRefs:'targetEntityIds',content:'content',kind:'kind',status:'status'}},
});
const enums={
  informationTransfers:{channel:['told','shown','written','overheard','discovered']},
  privateCognition:{kind:['thought','emotion','intention','dream','privateDecision','suspicion']},
  observations:{kind:['physical','injury','object','environment','situational','other']},
  actions:{completion:['intended','attempted','completed','interrupted','uncertain']},
  commitments:{kind:['promise','agreement','command','codePhrase','plan','boundary'],status:['made','accepted','refused','uncertain']},
};
const labels={fromEntityId:'来源',toEntityIds:'实际接收者',ownerEntityId:'内心归属',subjectEntityId:'观察对象',actorEntityId:'行动者',targetEntityIds:'对象',speakerEntityId:'承诺者',coSpeakerEntityIds:'共同承诺者',claimText:'传达内容',content:'内容',description:'描述',action:'动作',result:'结果',completion:'完成程度',kind:'类型',channel:'渠道',status:'状态'};
const valueLabels={told:'告知',shown:'展示',written:'书面',overheard:'旁听',discovered:'亲见/发现',privateDecision:'私下决定',thought:'想法',emotion:'情绪',intention:'意图',dream:'梦',suspicion:'怀疑',physical:'身体',injury:'伤势',object:'物品',environment:'环境',situational:'情境',other:'其他',intended:'打算',attempted:'尝试',completed:'完成',interrupted:'中断',uncertain:'未确定',promise:'承诺',agreement:'共同约定',command:'要求',codePhrase:'暗语',plan:'计划',boundary:'边界',made:'提出',accepted:'接受',refused:'拒绝'};
const nullable=new Set(['fromEntityId','subjectEntityId','result']);
const personFields=new Set(['fromEntityId','toEntityIds','ownerEntityId','actorEntityId','speakerEntityId','coSpeakerEntityIds']);
const refValue=(item,field)=>field==='coSpeakerEntityIds'?item[field]??[]:item[field];
function directory(snapshot){
  return snapshot.factEntities??(snapshot.people??[]).map(p=>({...p,displayName:p.name,entityType:'person',selectable:true}));
}
function refForEntity(snapshot,id){
  if(!id)return null;
  const entity=directory(snapshot).find(e=>e.entityId===id);
  return entity?{ref:entity.ref,name:entity.displayName,entityType:entity.entityType,...(entity.canonicalRef?{canonicalRef:entity.canonicalRef}:{}),...(!entity.selectable?{historicalOnly:true}:{})}:{ref:'X:'+id,name:'未知身份'};
}
function resolveRef(snapshot,ref,prior,field){
  if(ref===null&&nullable.has(field))return null;
  const entity=directory(snapshot).find(e=>e.ref===ref);
  const originals=Array.isArray(prior)?prior:[prior];
  if(!entity||!entity.selectable&&!originals.includes(entity.entityId))fail('请使用该记录已有身份或当前有效身份引用');
  if(personFields.has(field)&&!originals.includes(entity.entityId)&&!['person','group'].includes(entity.entityType))fail('该角色字段需要人物或群体引用');
  return entity.entityId;
}
export function factRecordAt(snapshot,data){
  const row=snapshot.rows.find(r=>r.floorId===data.floorId);
  const config=FACT_RECORDS[data.recordType],item=config&&row?.evidence?.[config.key]?.find(i=>i.itemId===data.itemId);
  if(!row?.summary||!row.editable||!item)fail('该楼的结构化记录已失效或不可编辑');
  return {row,item};
}
const fieldValues=(item,fields)=>Object.fromEntries(fields.map(field=>[field,refValue(item,field)]));
function display(snapshot,fields){
  return Object.entries(fields).map(([field,value])=>{
    const rendered=field.endsWith('EntityIds')?(value??[]).map(id=>refForEntity(snapshot,id)?.name??id).join('、')
      :field.endsWith('EntityId')?refForEntity(snapshot,value)?.name??'':(['kind','channel','status','completion'].includes(field)?valueLabels[value]??value:value);
    return labels[field]+'：'+(rendered||'（空）');
  }).join('\n');
}
function applyInputField(snapshot,type,item,field,value){
  if(field.endsWith('EntityIds')){
    if(!Array.isArray(value)||value.length>(field==='coSpeakerEntityIds'?39:40))fail('人物或对象字段需要数组');
    return [...new Set(value.map(ref=>resolveRef(snapshot,ref,refValue(item,field),field)))];
  }
  if(field.endsWith('EntityId'))return resolveRef(snapshot,value,item[field],field);
  const choices=enums[type][field];
  if(choices){if(!choices.includes(value))fail('记录状态或类型无效');return value;}
  if(value===null&&nullable.has(field))return null;
  if(typeof value!=='string'||!value.trim()||value.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))fail('请提供有效的记录文字');
  return value;
}
export function validateFactChanges(recordType,item,fields,entityIds=null){
  const config=FACT_RECORDS[recordType];
  if(!config||!fields||Object.keys(fields).some(field=>!Object.values(config.fields).includes(field))||!Object.keys(fields).length)fail('结构化记忆修改字段无效');
  for(const [field,value] of Object.entries(fields)){
    if(field.endsWith('EntityIds')){
      if(!Array.isArray(value)||value.length>(field==='coSpeakerEntityIds'?39:40)||value.some(id=>typeof id!=='string'||entityIds&&!entityIds.has(id)))fail('对象引用已失效');
    }else if(field.endsWith('EntityId')){
      if(value===null&&nullable.has(field))continue;
      if(typeof value!=='string'||entityIds&&!entityIds.has(value))fail('身份引用已失效');
    }else if(enums[recordType][field]){
      if(!enums[recordType][field].includes(value))fail('记录状态或类型无效');
    }else if(!(value===null&&nullable.has(field))&&(typeof value!=='string'||!value.trim()||value.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)))fail('记录文字无效');
  }
  const next={...item,...fields};
  if(recordType==='commitments'&&next.coSpeakerEntityIds?.length&&(next.kind!=='agreement'||next.coSpeakerEntityIds.includes(next.speakerEntityId)||next.coSpeakerEntityIds.length>39))fail('共同承诺者只用于共同约定，且不得重复主承诺者');
  return next;
}
export function createFactProposal(snapshot,input){
  const row=snapshot.rows.find(r=>r.ref===input.ref),data={floorId:row?.floorId,recordType:input.recordType,itemId:input.itemId};
  const {item}=factRecordAt(snapshot,data),config=FACT_RECORDS[data.recordType];
  const requested=input.fields;
  if(requested?.remove===true&&Object.keys(requested).length===1){
    return {data:{...data,fields:{},remove:true},label:config.label+' · 酒馆'+row.messageIndex+'楼',
      from:display(snapshot,fieldValues(item,Object.values(config.fields))),to:'移除该条误记',effects:['来源正文和其他事实保留。']};
  }
  if(!requested||typeof requested!=='object'||Array.isArray(requested)||!Object.keys(requested).length||Object.keys(requested).some(key=>!Object.hasOwn(config.fields,key)))fail('请填写该类记录可编辑字段');
  const fields={};
  for(const [key,value] of Object.entries(requested)){
    const field=config.fields[key],next=applyInputField(snapshot,data.recordType,item,field,value);
    const confirmsDelivery=field==='toEntityIds'&&!item.deliverySourceInvalid&&item.effectiveToEntityIds!==undefined&&!equal(item.effectiveToEntityIds,next);
    if(!equal(refValue(item,field),next)||confirmsDelivery)fields[field]=next;
  }
  validateFactChanges(data.recordType,item,fields);
  const before=fieldValues(item,Object.keys(fields)),effects=['所选字段用于后续记忆及人物资料，原文证据保留。'];
  let from=display(snapshot,before),to=display(snapshot,fields);
  if(Object.hasOwn(fields,'toEntityIds')){
    if(item.effectiveToEntityIds!==undefined||item.deliverySourceInvalid){
      const names=ids=>ids.map(id=>refForEntity(snapshot,id)?.name??id).join('、')||'（空）';
      from+='\n生效接收者：'+names(item.effectiveToEntityIds??item.toEntityIds);
      to+='\n生效接收者：'+names(item.deliverySourceInvalid?[]:fields.toEntityIds);
    }
    if(item.deliverySourceInvalid)effects.push('来源引文当前无效，保存记录字段后暂不能作为有效收件证据。');
  }
  return {data:{...data,fields},label:config.label+' · 酒馆'+row.messageIndex+'楼',from,to,effects};
}
export function factProposalWitness(snapshot,proposal){
  const {item}=factRecordAt(snapshot,proposal.data);
  for(const [field,value] of Object.entries(proposal.data.fields)){
    if(!field.endsWith('EntityId')&&!field.endsWith('EntityIds'))continue;
    const prior=Array.isArray(item[field])?item[field]:[item[field]];
    for(const id of Array.isArray(value)?value:[value]){
      if(id&&!prior.includes(id)&&!directory(snapshot).some(e=>e.entityId===id&&e.selectable))fail('目标身份已变化，请重新核对');
    }
  }
  return {fields:proposal.data.remove?fieldValues(item,Object.values(FACT_RECORDS[proposal.data.recordType].fields)):fieldValues(item,Object.keys(proposal.data.fields)),evidenceRefs:item.evidenceRefs,
    ...(Object.hasOwn(proposal.data.fields,'toEntityIds')?{effectiveToEntityIds:item.effectiveToEntityIds??item.toEntityIds,deliverySourceInvalid:!!item.deliverySourceInvalid}:{})};
}
export function factProposalKeys({data}){return (data.remove?['*']:Object.keys(data.fields)).map(field=>'fact:'+data.itemId+':'+field);}
export function verifyFactProposal(snapshot,entry){
  try{
    if(entry.data.remove){
      const row=snapshot.rows.find(r=>r.floorId===entry.data.floorId);
      return !!row?.summary&&!!row.evidence&&!row.evidence[FACT_RECORDS[entry.data.recordType].key].some(item=>item.itemId===entry.data.itemId);
    }
    const {item}=factRecordAt(snapshot,entry.data);
    const delivery=Object.hasOwn(entry.data.fields,'toEntityIds')?equal(item.effectiveToEntityIds??item.toEntityIds,entry.base.deliverySourceInvalid?[]:entry.data.fields.toEntityIds):true;
    return delivery&&equal(fieldValues(item,Object.keys(entry.data.fields)),entry.data.fields)&&equal(item.evidenceRefs,entry.base.evidenceRefs);
  }catch{return false;}
}
export function applyFactProposal(memory,entry,entityIds){
  const {recordType,itemId,fields,remove}=entry.data,config=FACT_RECORDS[recordType];
  const item=config&&memory[recordType]?.find(value=>value.itemId===itemId);
  const keys=remove?Object.values(config?.fields??{}):Object.keys(fields);
  if(!item||!equal(fieldValues(item,keys),entry.base.fields)||!equal(item.evidenceRefs,entry.base.evidenceRefs))fail('原记录或字段已变化');
  const original=factWitness(item);
  if(remove){
    memory[recordType]=memory[recordType].filter(value=>value.itemId!==itemId);
    return {fields:[],original,recordType,deleted:true};
  }
  const next=validateFactChanges(recordType,item,fields,entityIds);
  if(recordType==='commitments'&&!next.coSpeakerEntityIds?.length)delete next.coSpeakerEntityIds;
  memory[recordType]=memory[recordType].map(value=>value.itemId===itemId?next:value);
  return {fields:Object.keys(fields),original,recordType};
}
export function recordWithNames(snapshot,type,item){
  const fields=Object.values(FACT_RECORDS[type].fields);
  const roles=Object.fromEntries(fields.filter(field=>field.endsWith('EntityId')||field.endsWith('EntityIds')).map(field=>[
    field,field.endsWith('EntityIds')?(item[field]??[]).map(id=>refForEntity(snapshot,id)):refForEntity(snapshot,item[field]),
  ]));
  if(type==='informationTransfers'&&item.effectiveToEntityIds!==undefined)roles.effectiveToEntityIds=item.effectiveToEntityIds.map(id=>refForEntity(snapshot,id));
  return {...item,roles};
}
export function namedFloorEvidence(snapshot,row){
  if(!row.evidence)return row;
  return {...row,evidence:{...row.evidence,...Object.fromEntries(FACT_TYPES.map(type=>{
    const key=FACT_RECORDS[type].key;
    return [key,(row.evidence[key]??[]).map(item=>recordWithNames(snapshot,type,item))];
  }))}};
}
export function searchableFacts(snapshot,row,types=FACT_TYPES){
  return types.flatMap(type=>{
    const config=FACT_RECORDS[type];
    if(!config)return [];
    return (row.evidence?.[config.key]??[]).map(item=>({field:type,itemId:item.itemId,text:[display(snapshot,fieldValues(item,Object.values(config.fields))),...(item.evidenceRefs??[]).map(ref=>ref.quotedText)].filter(Boolean).join('\n')}));
  });
}
