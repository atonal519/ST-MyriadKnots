import { ECHO_KINDS, createEchoProposal, echoWitness, echoKeys, echoOverlap, verifyEcho } from './echo-tools.js';
import { createFactProposal, factProposalWitness, factProposalKeys, verifyFactProposal } from './fact-plans.js';
import { matterEditTarget, targetMatterAlreadySatisfied } from './matter-tools.js';
import { createWrapperProposal, wrapperWitness, verifyWrapper } from './wrapper-plans.js';
import { PEOPLE_PROFILE_FIELDS, PEOPLE_PROFILE_LABELS } from '../people-profile-fields.js';
import { CSE_VISIBILITIES } from '../cse-schema.js';
import { identityProjectionMembers } from '../entity-identity.js';
import { qianshiText } from '../qianshi-event-edit.js';
import { MANUAL_KINDS, createManualProposal, manualWitness, manualKeys, verifyManual } from './manual-plans.js';

export const DOMAIN_KINDS = Object.freeze(['evidence_record', 'state_change', 'profile_update', 'people_create', 'people_merge', 'people_delete', 'place_create', 'place_update', 'place_delete', 'place_merge', 'todo_create', 'event_update', 'event_delete', 'matter_status', 'matter_following', 'wrapper_update', ...MANUAL_KINDS, ...ECHO_KINDS]);
const categories = ['core', 'adaptive', 'situational'];
const categoryLabels = { core: '核心特质', adaptive: '长期倾向', situational: '当前情境' };
const visibilityLabels = { private: '内心', expressed: '已表达', observable: '可观察', shared: '共享', authorial: '作者设定' };
const statuses = ['planned', 'inProgress', 'completed', 'cancelled', 'occurred', 'unknown'];
const statusLabels = { planned: '计划中', inProgress: '进行中', completed: '已完成', cancelled: '已取消', occurred: '已发生', unknown: '未知' };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fail = message => { throw Error(message); };
const lookup = (list, ref, label) => list?.find(item => item.ref === ref) ?? fail(`${label}不存在，请重新查阅目录`);
const person = (snapshot, ref) => lookup(snapshot.people, ref, '人物');
const place = (snapshot, ref) => lookup(snapshot.places, ref, '地点');
const event = (snapshot, ref) => lookup(snapshot.events, ref, '事件');
const text = (value, max = 20000) => {
  if (typeof value !== 'string' || value.trim().length > max) fail('文字格式无效或超出字段长度');
  return value.trim();
};
const requireText = (value, max) => text(value, max) || fail('请填写非空文字');
const own = (value, field) => Object.hasOwn(value ?? {}, field);
const pick = (value, fields) => Object.fromEntries(fields.map(field => [field, value?.[field] ?? null]));
function checkedFields(value, allowed, allowEmpty = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)) || (!allowEmpty && !Object.keys(value).length)) fail('请提供有效的修改字段');
  return value;
}
const profileLabels = PEOPLE_PROFILE_LABELS;
const placeLabels = { name: '名称', description: '描述', relations: '方位说明', parentEntityId: '所属地点', mapLevel: '地图层级', mapRole: '地点类型' };
const eventLabels = { title: '名称', description: '说明', object: '物品', status: '状态', actionStatus: '本条状态', storyTime: '发生时间', scheduledTime: '约定时间', people: '涉及人物' };
function formatFields(fields, labels = {}) {
  return Object.entries(fields).map(([key, value]) => `${labels[key] ?? key}：${value === null || value === '' ? '（空）' : Array.isArray(value)?value.map(item=>item?.name??String(item)).join('、'): ['status', 'actionStatus'].includes(key) ? statusLabels[value] ?? value : String(value)}`).join('\n');
}
export function placePath(snapshot, id) {
  if (!id) return '顶层';
  const names = [], seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const row = snapshot.places.find(item => item.entityId === id);
    if (!row) break;
    names.unshift(row.displayName);id = row.parentEntityId;
  }
  return names.join(' / ') || '未登记地点';
}
function profileValues(row) {
  return row.specialRole === 'user' ? { aliases: row.manualUserAliases ?? row.aliases.join('、') } : row.profile ?? {};
}
function placeValues(row, fields) {
  return Object.fromEntries(fields.map(key => [key, own(row.manual, key) ? row.manual[key] : key === 'name' ? row.displayName : key === 'description' ? (row.features ?? []).map(item => item.text).join('\n') : key === 'relations' ? (row.relations ?? []).map(item => item.text).join('\n') : row[key] ?? null]));
}
const stateMeaning = item => ({ text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null, quantification: item.quantification ?? null });
const stateDraft = item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null, origin: item.origin });
function stateDisplay(snapshot, item) {
  const target = snapshot.people.find(p => p.entityId === item.towardEntityId)?.name;
  const quant = item.quantification;
  const values = quant ? [...Object.entries(quant.emotions??{}).map(([name,value])=>`${name} ${value}`), ...(quant.strength!=null?[`倾向 ${quant.strength}`]:[]), ...(quant.expression!=null?[`表达 ${quant.expression}`]:[])] : [];
  const strength = values.length ? ` · ${values.join('、')}` : '';
  return `${item.text}（${visibilityLabels[item.visibility] ?? item.visibility}${target ? ` · 对象 ${target}` : ''}${item.origin === 'manual' ? ' · 人工' : ''}${strength}）`;
}
function readState(snapshot, data) {
  const subject = snapshot.currentState.find(item => item.subjectEntityId === data.entityId);
  if (!snapshot.cseAnchorFloorId || !subject && !snapshot.people.some(item => item.entityId === data.entityId)) fail('人物状态尚无可编辑锚点');
  return subject?.[data.category] ?? [];
}
function makeState(snapshot, input) {
  const subject = person(snapshot, input.ref), category = input.category;
  if (!categories.includes(category)) fail('请选择人物状态分类');
  const data = { entityId: subject.entityId, category, stateIds: input.stateIds ?? [] };
  const current = readState(snapshot, data);
  const selected = data.stateIds.map(id => current.find(item => item.id === id) ?? fail('人物状态已变化，请重新读取'));
  if (new Set(data.stateIds).size !== data.stateIds.length) fail('状态编号重复');
  const fields = checkedFields(input.fields, ['text', 'visibility', 'towardRef', 'subjectRef'], true);
  const destination = own(fields, 'subjectRef') ? person(snapshot, fields.subjectRef) : null;
  if (destination) {
    if (selected.length !== 1 || destination.entityId === subject.entityId) fail('换主体时请选择一条状态和另一位人物');
    data.moveTo = destination.entityId;
  }
  const deleting = !Object.keys(fields).length;
  if (!selected.length && deleting) fail('请填写新增状态或选择删除条目');
  const prior = selected[0];
  if (selected.length > 1 && !own(fields, 'text') && !deleting) fail('合并多项状态时请提供归纳文字');
  const next = deleting ? null : {
    itemId: prior?.id ?? null,
    text: own(fields, 'text') ? requireText(fields.text, 4000) : prior?.text ?? fail('请填写状态内容'),
    visibility: fields.visibility ?? prior?.visibility ?? fail('请选择可见性'),
    towardEntityId: own(fields, 'towardRef') ? fields.towardRef ? person(snapshot, fields.towardRef).entityId : null : prior?.towardEntityId ?? null,
  };
  if (next && (!CSE_VISIBILITIES.includes(next.visibility) || category === 'core' && next.towardEntityId)) fail('状态可见性或对象无效');
  if (!destination && selected.length === 1 && next && same(stateMeaning(prior), { ...stateMeaning(next), quantification: prior.quantification ?? null })) fail('状态没有变化');
  const effects = [];
  if (selected.some(item => item.origin === 'manual')) effects.push('所选内容包含人工修订。');
  const kept = !destination && prior && next && same({...stateMeaning(prior),quantification:null},stateMeaning(next));
  const removedQuantified = selected.filter(item=>item.quantification && !(kept&&item.id===prior.id));
  const strengthEffects=[kept&&prior.quantification?'首条强度数值保留':null,removedQuantified.length?`${removedQuantified.length}条被改写或移除的状态数值撤下`:null].filter(Boolean);
  if(strengthEffects.length)effects.push(strengthEffects.join('，')+'。');
  if (selected.length > 1) effects.push(`${selected.length}条状态${deleting ? '移除' : '整理为1条'}，其他状态保留。`);
  return { data: { ...data, next }, label: `${subject.name}${destination ? ' → ' + destination.name : ''} · ${categoryLabels[category]}`, from: selected.map(item => stateDisplay(snapshot, item)).join('\n') || '新增', to: next ? stateDisplay(snapshot, {...next,quantification:kept?prior.quantification:null}) : '删除', effects };
}
function makePerson(snapshot, input) {
  if (snapshot.memoryAvailable === false || !snapshot.profileWritable) fail('人物目录暂不可写，请先打开本档记忆。');
  const fields = checkedFields(input.fields, ['name', 'followup']);
  const name = requireText(fields.name, 500);
  if (/[\p{Cc}]/u.test(name)) fail('姓名须写在一行内');
  const followup = own(fields, 'followup') ? text(fields.followup, 500) : '';
  const conflicts = nameConflicts(snapshot, name);
  if (conflicts.some(item => item.primary)) fail('同名人物已存在，请核对身份或给新人物填写可区分的主名。');
  const effects = ['建立独立人物编号，原人物、别名、出场楼、事件和人物状态保持原归属。'];
  if (conflicts.length) effects.push('同名旧别名属于' + conflicts.map(item => item.name).join('、') + '，需另行核对。');
  if (followup) effects.push('新建成功后，千语将继续调用模型核查：' + followup + '。其他改动另行确认。');
  return { data: { name, followup }, label: '新建人物 · ' + name, from: '尚未独立登记', to: name, effects };
}
function nameConflicts(snapshot, name) {
  const normalize = value => value.trim().normalize('NFKC').toLocaleLowerCase('zh-CN');
  const match = value => normalize(value) === normalize(name);
  return snapshot.people.filter(row => match(row.name) || (row.aliases ?? []).some(match))
    .map(row => ({ entityId: row.entityId, name: row.name, primary: match(row.name) }));
}
function makeProfile(snapshot, input) {
  const row = person(snapshot, input.ref);
  const user = row.specialRole === 'user';
  if (!snapshot.profileWritable || !user && row.profileEditable === false) fail('该人物资料当前不可编辑');
  const fields = checkedFields(input.fields, user ? ['aliases'] : PEOPLE_PROFILE_FIELDS);
  const changes = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, key === 'aliases' && Array.isArray(value) ? [...new Set(value.map(alias => text(alias, 500)).filter(Boolean))].join('、') : text(value)]));
  if (own(changes, 'name') && (!changes.name || snapshot.people.some(item => item.entityId !== row.entityId && [item.name, ...item.aliases].includes(changes.name)))) fail('姓名为空或已经属于其他人物');
  const before = Object.fromEntries(Object.keys(changes).map(key => [key, profileValues(row)[key] ?? (key === 'name' ? row.name : '')]));
  return { data: { entityId: row.entityId, fields: changes }, label: row.name, from: formatFields(before, profileLabels), to: formatFields(changes, profileLabels), effects: [user ? '替换当前聊天的用户别名，空清单会清除全部旧称。' : '所选字段保存为人工资料，其余字段保留。'] };
}
function makePeopleMerge(snapshot, input) {
  const source = person(snapshot, input.ref), target = person(snapshot, input.targetRef);
  const fields = checkedFields(input.fields, ['profileSource']);
  if (!snapshot.profileWritable || source.entityId === target.entityId || source.profileEditable === false || target.profileEditable === false || !['source', 'target'].includes(fields.profileSource)) fail('请选择两个有效人物及要保留的资料与头像');
  const chosen = fields.profileSource === 'source' ? source : target;
  const discarded = chosen === source ? target : source;
  const describe = row => `${row.name}（${row.profile ? '有档案' : '无档案'}，${row.hasAvatar ? '有头像' : '无头像'}）`;
  return { data: { entityId: source.entityId, targetId: target.entityId, profileSource: fields.profileSource }, label: `${source.name} → ${target.name}`, from: `${describe(source)}\n${describe(target)}`, to: `保留身份及姓名 ${target.name}\n保留 ${chosen.name} 的资料与头像`, effects: [`${discarded.name} 的独立档案与头像绑定移除。历史人物标识及人物状态统一指向保留人物。`, ...PEOPLE_PROFILE_FIELDS.filter(key=>key!=='name'&&discarded.profile?.[key]&&discarded.profile[key]!==chosen.profile?.[key]).map(key=>`${profileLabels[key]??key}：舍弃 ${discarded.profile[key]}，保留 ${chosen.profile?.[key]||'（空）'}`)] };
}
function makePeopleDelete(snapshot, input) {
  const row = person(snapshot, input.ref);
  if (!snapshot.profileWritable || row.profileEditable === false) fail('该人物当前不可删除');
  return {
    data: { entityId: row.entityId },
    label: row.name,
    from: `${row.name}（${row.profile ? '有档案' : '无档案'}，${row.hasAvatar ? '有头像' : '无头像'}${row.selected ? '，重要人物' : ''}）`,
    to: '删除人物',
    effects: ['移除档案、头像绑定和重要人物选择，并从当前人物列表及双丝网中隐藏。', '正文、摘要、历史人物状态与磁盘图片保留。后续剧情出现新的同名身份时，可能重新入列。'],
  };
}
function normalizePlaceFields(snapshot, value) {
  const fields = checkedFields(value, ['name', 'description', 'relations', 'parentRef', 'mapRole', 'mapLevel']);
  const changes = {};
  for (const [key, v] of Object.entries(fields)) {
    if (key === 'parentRef') changes.parentEntityId = v ? place(snapshot, v).entityId : null;
    else if (key === 'mapRole' || key === 'mapLevel') {
      const allowed = key === 'mapRole' ? ['area', 'site', 'interior', null] : ['city', 'country', 'scope', null];
      if (!allowed.includes(v)) fail('地点类型或地图层级无效');changes[key] = v;
    } else changes[key] = key === 'name' ? requireText(v, 500) : text(v);
  }
  return changes;
}
function placeValueLabel(snapshot,key,value) {
  if(key==='parentEntityId')return placePath(snapshot,value);
  if(key==='mapRole')return {area:'区域',site:'场地',interior:'室内'}[value]??'自动';
  if(key==='mapLevel')return {city:'城市',country:'国家',scope:'独立范围'}[value]??'自动';
  return value;
}
function formatPlace(snapshot, fields) {
  return formatFields(Object.fromEntries(Object.entries(fields).map(([key, value]) => [key,placeValueLabel(snapshot,key,value)])), placeLabels);
}
function makePlace(snapshot, input, native) {
  if (!snapshot.placeWritable) fail('地点资料当前不可编辑');
  const row = input.kind === 'place_create' ? null : place(snapshot, input.ref);
  if (input.kind === 'place_merge') {
    const target = place(snapshot, input.targetRef);
    if (!native || row.entityId === target.entityId) fail('请选择两个有效地点，并读取原生合并预览');
    const requested = input.fields ?? {}, resolutions = {};
    for (const conflict of native.conflicts) {
      const choice = requested.resolutions?.[`L:${conflict.source}`]?.[conflict.field] ?? (conflict.allowed.length===1?conflict.allowed[0]:null);
      if (!conflict.allowed.includes(choice)) fail('合并存在人工字段冲突，请先读取 place_merge_preview 并选择每项保留来源');
      (resolutions[conflict.source] ??= {})[conflict.field] = choice;
    }
    const effects = native.transfers.flatMap(transfer => transfer.childIds.map(id => `${placePath(snapshot, id)} → ${placePath(snapshot, transfer.targetId)}`));
    for (const c of native.conflicts) effects.push(`${placeLabels[c.field]}冲突：${placePath(snapshot, c.source)}「${placeValueLabel(snapshot,c.field,c.before)}」 / ${placePath(snapshot, c.target)}「${placeValueLabel(snapshot,c.field,c.after)}」，保留${resolutions[c.source][c.field] === 'source' ? '来源' : '目标'}。`);
    effects.push('下级地点与已有引用随合并迁移；资料冲突按上述选择处理。');
    return { data: { entityId: row.entityId, targetId: target.entityId, selectedIds: native.selectedIds, resolutions, native: native.witness }, label: row.displayName, from: placePath(snapshot, row.entityId), to: placePath(snapshot, target.entityId), effects };
  }
  if (input.kind === 'place_delete') {
    const kids = snapshot.places.filter(p => p.parentEntityId === row.entityId);
    return { data: { entityId: row.entityId }, label: row.displayName, from: placePath(snapshot, row.entityId), to: '删除地点', effects: ['删除后保留下级地点，解除其所属关系。', ...kids.map(p=>`${placePath(snapshot,p.entityId)} → 顶层`)] };
  }
  const fields = normalizePlaceFields(snapshot, input.fields);
  if (!row && !fields.name) fail('新增地点需要名称');
  if (row && fields.parentEntityId) {
    let parent = fields.parentEntityId;const seen=new Set();
    while (parent && !seen.has(parent)) { if(parent===row.entityId)fail('所属地点不能形成循环');seen.add(parent);parent=snapshot.places.find(p=>p.entityId===parent)?.parentEntityId; }
  }
  return { data: { entityId: row?.entityId ?? null, fields, ...(fields.parentEntityId?{parentPath:placePath(snapshot,fields.parentEntityId)}:{}) }, label: row?.displayName ?? fields.name, from: row ? formatPlace(snapshot, placeValues(row, Object.keys(fields))) : '新增地点', to: formatPlace(snapshot, fields), effects: own(fields,'description') ? ['旧描述的设施图标会清除，历史地点引用保留。'] : [] };
}
const timeValue = value => value === null ? null : text(value, 500).replace(/[\u0000-\u001f\u007f]/g,' ').trim() || null;
function makeEvent(snapshot, input) {
  const kind = input.kind;
  if (kind === 'todo_create') {
    const fields = checkedFields(input.fields, ['title','description','storyTime','scheduledTime','peopleRefs']);
    if (!snapshot.rows.some(row=>row.editable&&row.summary)) fail('请先完成当前聊天记忆初始化');
    const title = requireText(fields.title,500), description = requireText(fields.description,4000);
    if (!Array.isArray(fields.peopleRefs ?? [])) fail('人物需使用目录引用列表');
    const people = [...new Set(fields.peopleRefs ?? [])].map(ref=>{const p=person(snapshot,ref);return{entityId:p.entityId,name:p.name};});
    const next = { title:qianshiText(title,500), description:qianshiText(description,4000), storyTime:timeValue(fields.storyTime??null), scheduledTime:timeValue(fields.scheduledTime??null), people };
    return { data:{ fields:next }, label:title, from:'新增待办', to:formatFields({...pick(next,['title','description','storyTime','scheduledTime']),people:people.map(p=>p.name).join('、')},eventLabels),effects:['作为计划中事项登记到最新可编辑记忆楼。'] };
  }
  if (kind === 'matter_status' || kind === 'matter_following') {
    const row=matterEditTarget(snapshot,input.ref), origin=snapshot.events.find(e=>e.id===row.origin?.eventId);
    if(!origin||!snapshot.rows.some(r=>r.floorId===origin.sourceFloorId&&r.editable))fail('事项来源不可编辑');
    const fields=checkedFields(input.fields,kind==='matter_status'?['status','fixed']:['following']);
    const value=kind==='matter_status'?fields.status:fields.following;
    if(kind==='matter_status'?(value!==null&&!statuses.includes(value)):typeof value!=='boolean')fail('事项状态或关注值无效');
    const before=kind==='matter_status'?(row.manualStatusOverride??null):row.following;
    if(own(fields,'fixed')&&typeof fields.fixed!=='boolean')fail('fixed 必须为布尔值');
    if(same(before,value)||kind==='matter_status'&&value!==null&&row.status===value&&!fields.fixed)fail(kind==='matter_status'?'事项当前已经达到所需状态，无需修改；作者明确要求固定自动状态时才使用 fixed=true。':'当前关注状态已经符合要求，无需修改。');
    const show=v=>kind==='matter_status'?(v===null?'自动推导':statusLabels[v]):v?'持续关注':'停止关注';
    return {data:{matterId:row.matterId,value,...(kind==='matter_status'&&fields.fixed===true?{fixed:true}:{})},label:row.title??origin.title,from:kind==='matter_status'?`${statusLabels[row.status]??row.status}（${show(before)}）`:show(before),to:show(value),effects:[kind==='matter_status'?'修改整件事项的人工状态，保留事件历史。':'调整整件事项的持续关注，保留事件历史。']};
  }
  const row=event(snapshot,input.ref), floor=snapshot.rows.find(r=>r.floorId===row.sourceFloorId);
  if(!floor?.editable)fail('事件来源不可编辑');
  if(kind==='event_delete') {
    const related=snapshot.events.filter(e=>e.narrativeEventId===row.id);
    return {data:{eventId:row.id,effectIds:related.map(e=>e.id)},label:row.title,from:row.description,to:'删除该事件',effects:[`来源酒馆${floor.messageIndex}楼。相关事项可能退回此前进度，若无剩余记录，事项消失、关联期限停止提醒。`,...related.map(e=>`同时删除进展：${e.title}（${e.description}）`)]};
  }
  const fields=checkedFields(input.fields,['title','description','object','status','actionStatus','storyTime','scheduledTime','peopleRefs','retainOriginalNames']);
  const changes={};
  if(own(fields,'peopleRefs')||own(fields,'retainOriginalNames')){
    const directory=new Map(snapshot.people.map(p=>[p.entityId,p]));
    const original=(row.people??[]).filter(p=>!directory.has(p.entityId));
    const retained=own(fields,'retainOriginalNames')?fields.retainOriginalNames:original.map(p=>p.name);
    if(!Array.isArray(retained)||retained.some(name=>!original.some(p=>p.name===name)))fail('原记录人物只能从该事件已有原记录中选择');
    const wanted=own(fields,'peopleRefs')?fields.peopleRefs:row.people.filter(p=>directory.has(p.entityId)).map(p=>directory.get(p.entityId).ref);
    if(!Array.isArray(wanted))fail('请选择事件涉及人物');
    const ids=new Set(wanted.map(ref=>person(snapshot,ref).entityId));
    const participants=row.people.filter(p=>directory.has(p.entityId)?ids.has(p.entityId):retained.includes(p.name));
    for(const id of ids)if(!participants.some(p=>p.entityId===id))participants.push({entityId:id,name:directory.get(id).name});
    changes.people=participants;
  }
  for(const [key,value] of Object.entries(fields)) {
    if(['peopleRefs','retainOriginalNames'].includes(key))continue;
    if(key==='status'||key==='actionStatus'){if(!statuses.includes(value))fail('事件状态无效');changes[key]=value;}
    else if(key==='storyTime'||key==='scheduledTime')changes[key]=timeValue(value);
    else if(key==='object')changes[key]=value===null?null:qianshiText(text(value,1000),1000)||null;
    else changes[key]=qianshiText(requireText(value,key==='title'?500:4000),key==='title'?500:4000);
  }
  return {data:{eventId:row.id,fields:changes},label:row.title,from:formatFields(pick(row,Object.keys(changes)),eventLabels),to:formatFields(changes,eventLabels),effects:[`来源酒馆${floor.messageIndex}楼。${Object.hasOwn(changes,'status')||Object.hasOwn(changes,'actionStatus')?'事件状态修改可能改变所属事项的进度。':''}`]};
}

function placeWitness(row) {
  const {entityId,displayName,aliases,parentEntityId,childEntityIds,manual,mapRole,mapLevel,features=[],relations=[]}=row;
  return {entityId,displayName,aliases,parentEntityId,childEntityIds,manual,mapRole,mapLevel,
    features:features.map(({itemId,text,manual})=>({itemId,text,manual})),
    relations:relations.map(({itemId,text,manual,referencePlaceEntityIds})=>({itemId,text,manual,referencePlaceEntityIds}))};
}
// Earlier removals shift display order without changing the selected identity.
function stateWitness({sourceAssistantSeq,towardDisplayName,...item}) { return item; }
function personWitness(row) {
  const {orderIndex, ...person} = row;
  return person;
}
export function witnessMatches(snapshot, proposal) {
  const actual = domainWitness(snapshot, proposal);
  let base = proposal.base;
  // Older persisted drafts included the incidental list position.
  if (proposal.kind === 'state_change') base = {...base,items:base.items.map(stateWitness)};
  if (proposal.kind === 'people_merge') base = base.map(personWitness);
  if (proposal.kind === 'people_delete') base = {...base, person: personWitness(base.person)};
  if (proposal.kind === 'place_create' && base) base = pick(base,['entityId','displayName','parentEntityId']);
  if (proposal.data?.parentPath && placePath(snapshot,proposal.data.fields.parentEntityId)!==proposal.data.parentPath) return false;
  return same(actual, base);
}
export function domainWitness(snapshot, proposal) {
  const {kind,data}=proposal;
  if(ECHO_KINDS.includes(kind))return echoWitness(snapshot,proposal);
  if(kind==='evidence_record')return factProposalWitness(snapshot,proposal);
  if(kind==='wrapper_update')return wrapperWitness(snapshot,proposal);
  if(MANUAL_KINDS.includes(kind))return manualWitness(snapshot,proposal);
  const personRow=id=>snapshot.people.find(p=>p.entityId===id)??fail('人物已变化');
  const placeRow=id=>snapshot.places.find(p=>p.entityId===id)??fail('地点已变化');
  const eventRow=id=>snapshot.events.find(e=>e.id===id)??fail('事件已变化');
  if(kind==='state_change')return {anchor:snapshot.cseAnchorFloorId,...(data.moveTo ? {destination:personRow(data.moveTo).name, targetItems:readState(snapshot,{...data,entityId:data.moveTo}).map(stateWitness)} : {}),items:readState(snapshot,data).filter(item=>data.stateIds.includes(item.id)).map(stateWitness)};
  if(kind==='people_create')return nameConflicts(snapshot,data.name);
  if(kind==='profile_update')return Object.fromEntries(Object.keys(data.fields).map(key=>[key,profileValues(personRow(data.entityId))[key]??'']));
  if(kind==='people_merge')return [personRow(data.entityId),personRow(data.targetId)].map(personWitness);
  if(kind==='people_delete'){
    if(snapshot.profileReadable===false)fail('人物档案暂时无法读取');
    const subject=snapshot.currentState.find(s=>s.subjectEntityId===data.entityId);
    return {person:personWitness(personRow(data.entityId)),members:identityProjectionMembers(data.entityId,snapshot.peopleWorkspace),stateIds:categories.flatMap(category=>(subject?.[category]??[]).map(item=>item.id))};
  }
  if(kind==='place_create')return data.fields.parentEntityId?pick(placeRow(data.fields.parentEntityId),['entityId','displayName','parentEntityId']):null;
  if(kind==='place_update')return placeValues(placeRow(data.entityId),Object.keys(data.fields));
  if(kind==='place_delete'||kind==='place_merge')return [placeRow(data.entityId),...(data.targetId?[placeRow(data.targetId)]:[]),...snapshot.places.filter(p=>[data.entityId,data.targetId].includes(p.parentEntityId))].map(placeWitness);
  if(kind==='todo_create'){const row=snapshot.rows.filter(r=>r.editable&&r.summary).at(-1);return row?.memoryAnchorFloorId??row?.floorId??null;}
  if(kind==='matter_status'||kind==='matter_following'){const m=matterEditTarget(snapshot,'T:'+data.matterId);if(targetMatterAlreadySatisfied(snapshot,proposal))fail('事项已达到要求，无需重复保存。');return {origin:m.origin?.eventId,value:kind==='matter_status'?m.manualStatusOverride??null:m.following,...(kind==='matter_status'?{status:m.status}:{})};}
  const row=eventRow(data.eventId);
  if(kind==='event_delete')return [row,...snapshot.events.filter(e=>e.narrativeEventId===row.id)].map(({sourceFloorMemoryId,...event})=>event);
  return pick(row,Object.keys(data.fields));
}

export function createDomainProposal(snapshot,input,native=null) {
  if(!DOMAIN_KINDS.includes(input.kind))fail('未知模块修改类型');
  const builder=ECHO_KINDS.includes(input.kind)?createEchoProposal:input.kind==='evidence_record'?createFactProposal:input.kind==='wrapper_update'?createWrapperProposal:MANUAL_KINDS.includes(input.kind)?createManualProposal:input.kind==='state_change'?makeState:input.kind==='people_create'?makePerson:input.kind==='profile_update'?makeProfile:input.kind==='people_merge'?makePeopleMerge:input.kind==='people_delete'?makePeopleDelete:input.kind.startsWith('place_')?makePlace:makeEvent;
  const proposal={kind:input.kind,ref:input.ref??'',reason:String(input.reason??''),status:'active',intent:structuredClone(input),...builder(snapshot,input,native)};
  proposal.base=domainWitness(snapshot,proposal);
  return proposal;
}

export function domainKeys(proposal) {
  const {kind,data}=proposal;
  if(ECHO_KINDS.includes(kind))return echoKeys(proposal);
  if(kind==='evidence_record')return factProposalKeys(proposal);
  if(kind==='wrapper_update')return ['wrappers'];
  if(MANUAL_KINDS.includes(kind))return manualKeys(proposal);
  if(kind==='state_change')return data.stateIds.map(id=>`state:${data.entityId}:${data.category}:${id}`);
  if(kind==='people_create')return ['new-person:'+data.name.normalize('NFKC').toLowerCase()];
  if(kind==='profile_update')return Object.keys(data.fields).map(field=>`people:${data.entityId}:${field}`);
  if(kind==='people_merge')return [data.entityId,data.targetId].map(id=>`people:${id}:*`);
  if(kind==='people_delete')return [`people:${data.entityId}:*`];
  if(kind==='place_create'||kind==='todo_create')return [];
  if(kind==='place_update')return Object.keys(data.fields).map(field=>`place:${data.entityId}:${field}`);
  if(kind==='place_delete'||kind==='place_merge')return [...[data.entityId,data.targetId,...(data.selectedIds??[])].filter(Boolean).map(id=>`place:${id}:*`),...(data.native?.transfers??[]).flatMap(t=>t.childIds.map(id=>`place:${id}:parentEntityId`))];
  if(kind==='matter_status'||kind==='matter_following')return [`matter:${data.matterId}:${kind}`];
  if(kind==='event_delete')return [data.eventId,...data.effectIds].map(id=>`event:${id}:*`);
  return Object.keys(data.fields).map(field=>`event:${data.eventId}:${field}`);
}
const keyOverlap=(a,b)=>a===b||a.endsWith(':*')&&b.startsWith(a.slice(0,-1))||b.endsWith(':*')&&a.startsWith(b.slice(0,-1));
function identityChangeOverlaps(change, other) {
  if (!['people_merge', 'people_delete'].includes(change.kind)) return false;
  const ids = [change.data.entityId, change.data.targetId].filter(Boolean);
  if (other.kind === 'state_change') return ids.includes(other.data.entityId) || ids.includes(other.data.moveTo) || ids.includes(other.data.next?.towardEntityId);
  if (change.kind === 'people_delete' && ['todo_create','event_update'].includes(other.kind)) return (other.data.fields.people??[]).some(person=>ids.includes(person.entityId));
  if (['people_selection','people_order'].includes(other.kind)) return [...other.data.ids,...(other.data.addedIds??[]),...(other.data.removedIds??[])].some(id=>ids.includes(id));
  if (change.kind==='people_delete'&&other.kind.startsWith('time_'))return ids.includes(other.data.fields?.subjectEntityId);
  return false;
}
export function domainOverlap(a,b) {
  if(echoOverlap(a,b))return true;
  if(a.kind==='time_delete'&&b.kind==='time_delete')return a.data.itemId===b.data.itemId;
  return domainKeys(a).some(x=>domainKeys(b).some(y=>keyOverlap(x,y))) || identityChangeOverlaps(a,b) || identityChangeOverlaps(b,a);
}
export function combineDomainProposals(proposals) {
  const entries=[];
  for(const proposal of proposals){
    if(entries.some(other=>domainOverlap(proposal,other)))fail('所选模块修改存在重叠，请修订草案');
    entries.push({...proposal,ids:[proposal.id],before:proposal.from,after:proposal.to});
  }
  return entries;
}

// A reassignment is one selectable proposal. Apply both sides to the same anchor.
export function stateCorrections(snapshot, entries) {
  const groups = new Map();
  function append(data) {
    if (!groups.has(data.entityId)) groups.set(data.entityId, []);
    groups.get(data.entityId).push({data});
  }
  for (const {data} of entries) {
    if (data.moveTo) {
      append({...data, next:null});
      append({...data, entityId:data.moveTo, stateIds:[], next:{...data.next, itemId:null}});
    } else append(data);
  }
  return [...groups].map(([entityId, group]) => ({entityId, ...stateGroup(snapshot, group)}));
}

export function stateGroup(snapshot, entries) {
  const subject=snapshot.currentState.find(s=>s.subjectEntityId===entries[0].data.entityId), edits={},original={},expected={};
  for(const category of categories){
    const group=entries.filter(e=>e.data.category===category);
    if(!group.length)continue;
    const current=subject?.[category] ?? [];original[category]=current.map(stateDraft);
    const removed=new Set(group.flatMap(e=>e.data.stateIds));
    const retained=current.filter(item=>!removed.has(item.id));
    const replacements=group.flatMap(e=>e.data.next?[e.data.next]:[]);
    edits[category]=[...retained.map(stateDraft),...replacements];
    expected[category]=[...retained.map(stateMeaning),...replacements.map(item=>{const prior=current.find(p=>p.id===item.itemId);const meaning=stateMeaning(item);return prior&&same({...stateMeaning(prior),quantification:null},meaning)?stateMeaning(prior):meaning;})];
  }
  return {original,edits,expected};
}
export function verifyStateGroup(snapshot,entityId,expected) {
  const subject=snapshot.currentState.find(s=>s.subjectEntityId===entityId);
  const canonical=items=>items.map(item=>JSON.stringify(stateMeaning(item))).sort();
  return Object.entries(expected).every(([category,items])=>same(canonical(subject?.[category] ?? []),canonical(items)));
}

export function verifyDomain(snapshot, entry, result) {
  const {kind,data}=entry;
  if(ECHO_KINDS.includes(kind))return verifyEcho(snapshot,entry);
  if(kind==='evidence_record')return verifyFactProposal(snapshot,entry);
  if(kind==='wrapper_update')return verifyWrapper(snapshot,entry);
  if(MANUAL_KINDS.includes(kind))return verifyManual(snapshot,entry,result);
  const personRow=id=>snapshot.people.find(p=>p.entityId===id),placeRow=id=>snapshot.places.find(p=>p.entityId===id),eventRow=id=>snapshot.events.find(e=>e.id===id);
  const matches=(actual,expected)=>!!actual&&Object.entries(expected).every(([key,value])=>same(actual[key]??null,value));
  if(kind==='people_create')return personRow(result?.entityId)?.name===data.name;
  if(kind==='profile_update'){
    const row = personRow(data.entityId);
    return row?.specialRole === 'user' ? matches({ aliases: row.manualUserAliases }, data.fields) : matches(row?.profile,data.fields);
  }
  if(kind==='people_delete') {
    const workspace = snapshot.peopleWorkspace;
    if (snapshot.profileReadable === false || !workspace?.deletedEntityIds.includes(data.entityId)) return false;
    return !personRow(data.entityId) && !snapshot.currentState.some(subject=>subject.subjectEntityId===data.entityId)
      && entry.base.members.every(id=>!workspace.profileIds.includes(id)&&!workspace.avatarIds.includes(id)&&!workspace.selectedIds.includes(id));
  }
  if(kind==='people_merge'){
    const target=personRow(data.targetId), chosen=entry.base[data.profileSource==='source'?0:1];
    const expected=chosen.profile?Object.fromEntries(PEOPLE_PROFILE_FIELDS.filter(key=>key!=='name').map(key=>[key,chosen.profile[key]??''])):null;
    return !personRow(data.entityId)&&!!target&&target.name===entry.base[1].name&&(expected?matches(target.profile,expected):!target.profile)&&target.hasAvatar===chosen.hasAvatar&&target.avatarBinding===chosen.avatarBinding;
  }
  if(kind==='place_create'||kind==='place_update')return matches(placeRow(kind==='place_create'?result?.entityId:data.entityId)?.manual,data.fields);
  if(kind==='place_delete')return !placeRow(data.entityId)&&entry.base.filter(p=>p.parentEntityId===data.entityId).every(p=>placeRow(p.entityId)?.parentEntityId===null);
  if(kind==='place_merge'){
    const conflictsExact=data.native.conflicts.every(conflict=>{
      const target=placeRow(conflict.target);
      const expected=data.resolutions[conflict.source][conflict.field]==='source'?conflict.before:conflict.after;
      const actual=conflict.field==='parentEntityId'?target?.parentEntityId:conflict.field==='name'?target?.displayName:target?.manual?.[conflict.field];
      return same(actual,expected);
    });
    return !placeRow(data.entityId)&&!!placeRow(data.targetId)&&data.selectedIds.every(id=>!placeRow(id))&&data.native.transfers.every(t=>t.childIds.every(id=>placeRow(id)?.parentEntityId===t.targetId))&&conflictsExact;
  }
  if(kind==='todo_create'){
    const row=eventRow(result?.eventId);return !!row&&matches(row,pick(data.fields,['title','description','storyTime','scheduledTime']))&&row.status==='planned'&&same(row.people,data.fields.people);
  }
  if(kind==='event_delete')return !eventRow(data.eventId)&&data.effectIds.every(id=>!eventRow(id));
  if(kind==='event_update')return matches(eventRow(data.eventId),data.fields);
  const row=snapshot.matters.find(m=>m.matterId===data.matterId);
  return !!row&&(kind==='matter_status'?(result?.alreadySatisfied?targetMatterAlreadySatisfied(snapshot,entry):(row.manualStatusOverride??null)===data.value):row.following===data.value);
}
