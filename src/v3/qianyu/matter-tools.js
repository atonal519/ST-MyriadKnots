// Synthetic single-event groups exist only in the graph's read projection.
export const isSyntheticMatterId = id => typeof id==='string'&&id.startsWith('legacy-singleton:');
export const isRealMatter = item => !!item&&!item.synthetic&&!isSyntheticMatterId(item.matterId);
export const invalidMatterDraft = item => ['matter_status','matter_following'].includes(item.kind)&&(isSyntheticMatterId(item.data?.matterId)||isSyntheticMatterId(item.ref?.slice(2)));

export function matterEditTarget(snapshot,ref){
  const row=snapshot.matters.find(item=>item.ref===ref);
  if(!row)throw Error('事项不存在，请重新查阅真实事项');
  if(!isRealMatter(row))throw Error('这是历史事件的临时分组，没有可编辑的整件事项。对应事件 E:'+row.origin.eventId+' 可通过 event_update 修订本条事件；如需结束整件事，先查询真实事项，不要直接改历史事件。');
  return row;
}

export function eventForTool(snapshot,event){
  const direct=snapshot.matters.find(matter=>isRealMatter(matter)&&matter.matterId===event.matterId);
  const associated=[...new Set(snapshot.events.filter(item=>item.narrativeEventId===event.id||item.id===event.narrativeEventId)
    .flatMap(item=>snapshot.matters.some(matter=>isRealMatter(matter)&&matter.matterId===item.matterId)?['T:'+item.matterId]:[]))];
  return {...event,recordScope:direct&&event.updatesMatter?'matterProgress':'historyEvent',matterRef:direct?.ref??null,
    ...(associated.length?{relatedMatterRefs:associated}:{})};
}

export function targetMatterAlreadySatisfied(snapshot,item){
  if(!['matter_status','matter_following'].includes(item.kind))return false;
  const matter=snapshot.matters?.find(row=>isRealMatter(row)&&row.matterId===item.data?.matterId);
  if(!matter)return false;
  const value=item.data.value;
  if(item.kind==='matter_following')return matter.following===value;
  const manual=matter.manualStatusOverride??null;
  return manual===value || value!==null&&matter.status===value&&!item.data.fixed;
}
