import { ECHO_KINDS, recheckEchoInput } from './echo-tools.js';
// Recreate a draft from its original edit intent. Legacy drafts store the
// target IDs and normalized edit, which are sufficient for these operations.
export function recheckInput(snapshot, old) {
  const {kind,data,reason}=old;
  if(ECHO_KINDS.includes(kind))return recheckEchoInput(snapshot,old);
  const input={kind,reason,ref:old.ref};
  const refOf=(rows,key,value)=>rows.find(row=>row[key]===value)?.ref ?? missing();
  const person=id=>refOf(snapshot.people,'entityId',id);
  const place=id=>refOf(snapshot.places,'entityId',id);
  function missing(){throw Error('原修改对象已不存在');}
  if(old.intent) {
    const next=structuredClone(old.intent);
    delete next.revise;
    // Floor references are presentation numbers. Resolve the actual same floor.
    if(kind==='memory_metadata'||kind==='evidence_record')next.ref=refOf(snapshot.rows,'floorId',data.floorId);
    return next;
  }
  switch(kind) {
    case 'people_delete': case 'people_avatar_remove':
      return {...input,ref:person(data.entityId)};
    case 'people_merge':
      return {...input,ref:person(data.entityId),targetRef:person(data.targetId),fields:{profileSource:data.profileSource}};
    case 'people_create': return { kind, fields: { name:data.name, followup:data.followup }, reason };
    case 'profile_update':
      return {...input,ref:person(data.entityId),fields:data.fields};
    case 'place_delete':
      return {...input,ref:place(data.entityId)};
    case 'place_update': case 'place_create': {
      const fields={...data.fields};
      if(Object.hasOwn(fields,'parentEntityId')) {
        fields.parentRef=fields.parentEntityId?place(fields.parentEntityId):null;
        delete fields.parentEntityId;
      }
      return {...input,ref:data.entityId?place(data.entityId):undefined,fields};
    }
    case 'place_merge': {
      const resolutions=Object.fromEntries(Object.entries(data.resolutions).map(([id,value])=>[place(id),value]));
      return {...input,ref:place(data.entityId),targetRef:place(data.targetId),fields:{childRefs:data.selectedIds.map(place),resolutions}};
    }
    case 'place_attach_children':
      return {...input,ref:place(data.entityId),fields:{childRefs:data.childIds.map(place)}};
    case 'memory_metadata': {
      const row=snapshot.rows.find(item=>item.floorId===data.floorId);
      if(!row?.metadata)missing();
      const fields={...data.fields};
      // The older proposal stored complete lists. Rebuild just the former
      // changed entries; unrelated current entries remain in their lists.
      const listDelta=(key,idKey,convert)=>{
        if(!Object.hasOwn(fields,key))return;
        const before=old.base[key],after=fields[key],byId=new Map(before.map(item=>[item[idKey],item]));
        const removed=before.filter(item=>!after.some(next=>next[idKey]===item[idKey])).map(item=>({[idKey]:item[idKey],remove:true}));
        const changed=after.filter(item=>!item[idKey]||JSON.stringify(item)!==JSON.stringify(byId.get(item[idKey]))).map(convert);
        delete fields[key];
        return [...removed,...changed];
      };
      const locations=listDelta('locations','itemId',item=>({itemId:item.itemId??undefined,name:item.name}));
      const anchors=listDelta('exactAnchors','anchorId',item=>({anchorId:item.anchorId??undefined,carrier:item.carrier,exactText:item.exactText,knownRefs:item.knownEntityIds.map(person)}));
      if(locations?.length)fields.locationChanges=locations;
      if(anchors?.length)fields.anchorChanges=anchors;
      return {...input,ref:row.ref,fields};
    }
    case 'people_selection':
      return {...input,fields:{addRefs:data.addedIds.map(person),removeRefs:data.removedIds.map(person)}};
    case 'people_order':
      return {...input,fields:{refs:data.ids.map(person)}};
    case 'state_change': {
      const next=data.next;
      return {...input,ref:person(data.entityId),category:data.category,stateIds:data.stateIds,
        fields:next?{...(data.moveTo ? {subjectRef:person(data.moveTo)} : {}),text:next.text,visibility:next.visibility,towardRef:next.towardEntityId?person(next.towardEntityId):null}:{}};
    }
    case 'event_delete':
      return {...input,ref:refOf(snapshot.events,'id',data.eventId)};
    case 'event_update': case 'todo_create': {
      const fields={...data.fields};
      if(Object.hasOwn(fields,'people')){
        fields.peopleRefs=fields.people.filter(p=>p.entityId).map(p=>person(p.entityId));
        if(kind==='event_update')fields.retainOriginalNames=fields.people.filter(p=>!p.entityId).map(p=>p.name);
        delete fields.people;
      }
      return {...input,ref:kind==='event_update'?refOf(snapshot.events,'id',data.eventId):undefined,fields};
    }
    case 'matter_status': case 'matter_following':
      return {...input,ref:refOf(snapshot.matters,'matterId',data.matterId),fields:kind==='matter_status'?{status:data.value,...(data.fixed?{fixed:true}:{})}:{following:data.value}};
    case 'prequel_edit':
      return {...input,fields:Object.hasOwn(data,'text')?{text:data.text}:{from:data.from,to:data.to}};
    case 'time_delete':
      return {...input,ref:refOf(snapshot.time?.items??[],'id',data.itemId)};
    case 'time_create': case 'time_update': {
      const fields={...data.fields};
      if(Object.hasOwn(fields,'subjectEntityId')){
        fields.subjectRef=person(fields.subjectEntityId);delete fields.subjectEntityId;
      }
      return {...input,ref:data.itemId?refOf(snapshot.time?.items??[],'id',data.itemId):undefined,fields};
    }
    default:
      throw Error('这版旧草案缺少原始修改范围，请在对话中重新核查该项');
  }
}

export function sameTarget(old,fresh) {
  if(ECHO_KINDS.includes(old.kind))return old.data.chainId===fresh.data.chainId && JSON.stringify(old.data.pair)===JSON.stringify(fresh.data.pair);
  // Never redirect a stale proposal to another identity or another floor.
  return ['entityId','targetId','floorId','eventId','matterId','itemId','category','recordType'].every(key=>old.data[key]===fresh.data[key]);
}
