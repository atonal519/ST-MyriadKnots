import { ECHO_KINDS } from './echo-tools.js';
import { sanitizeSensitiveText } from '../safe-metadata.js';
import { publicErrorMessage } from '../../public-error.js';
import { localWrapperDiff } from './wrapper-plans.js';
import { optionalModule, applyPrequel } from './manual-plans.js';
import { newUuid } from '../../host-context.js';
import { DOMAIN_KINDS, createDomainProposal, witnessMatches, domainOverlap, combineDomainProposals, verifyDomain, verifyStateGroup, stateCorrections } from './domain-plans.js';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fields = new Set(['title', 'description', 'object']);
const textLimits = { summary: 4000, title: 500, description: 4000, object: 1000, claimText: 2000, content: 2000 };
const evidenceFields = {claimText:'transfers',content:'privateCognition'};
const evidenceItem = (row,field,itemId) => row?.evidence?.[evidenceFields[field]]?.find(item=>item.itemId===itemId);
const textKind = kind => ['summary','event_text','evidence_text'].includes(kind);
const cleanName = value => typeof value === 'string' ? value.trim() : '';
const personName = p => p.kind === 'bound_name' || p.kind === 'unbound_name';

function locate(text, from, offset) {
  if (typeof text !== 'string' || typeof from !== 'string' || !from) throw Error('请输入准确原文');
  if (Number.isInteger(offset)) {
    if (text.slice(offset, offset + from.length) !== from) throw Error('命中位置已变化');
    return offset;
  }
  const at = text.indexOf(from);
  if (at < 0 || text.indexOf(from, at + from.length) >= 0) throw Error('旧短语不存在或有多处，请扩大上下文或使用命中编号');
  return at;
}
function textPatch(text, proposal) {
  const { from, to, offset, field } = proposal;
  let at = locate(text, from, offset), length = from.length, replacement = to;
  if (typeof to !== 'string' || from === to || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(to)) throw Error('替换文字无效');
  // 删除尾句含有句号时，保留它与前一个分句之间的原句界。
  if (!to && at > 0 && '，；、'.includes(text[at - 1])) {
    const last = from.at(-1), right = text[at + length];
    if ('。！？；'.includes(last)) { at--; length++; replacement = last; }
    else if (right && '。！？；，'.includes(right)) { at--; length++; }
  }
  const after = text.slice(0, at) + replacement + text.slice(at + length);
  if (after.length > textLimits[field] || field !== 'object' && !after.trim()) throw Error('修改后文字为空或过长');
  return after;
}
function targetFor(snapshot, proposal) {
  if (proposal.kind === 'summary') {
    const row = snapshot.rows.find(r => r.floorId === proposal.floorId);
    if (!row?.summary || !row.editable) throw Error('该楼摘要已失效或不可编辑');
    return { row, value: row.summary.text, memoryId: row.memoryId };
  }
  if (proposal.kind === 'evidence_text') {
    const row = snapshot.rows.find(r => r.floorId === proposal.floorId);
    const item = evidenceItem(row,proposal.field,proposal.itemId);
    if (!row?.summary || !row.editable || !item) throw Error('该楼的传话或内心记录已失效或不可编辑');
    return { row, value: item[proposal.field], memoryId: row.memoryId };
  }
  if (proposal.kind === 'profile_name') {
    const person = snapshot.people.find(p => p.entityId === proposal.entityId);
    if (!person) throw Error('人物已失效');
    return { value: person.name, person };
  }
  if (proposal.kind === 'place_parent') {
    const place = snapshot.places.find(p => p.entityId === proposal.entityId);
    if (!place) throw Error('地点已失效');
    return { value: place.parentEntityId ?? null, place };
  }
  const event = snapshot.events.find(e => e.id === proposal.eventId);
  const row = snapshot.rows.find(r => r.floorId === event?.sourceFloorId);
  if (!row?.editable || !event) throw Error('事项已失效或不可编辑');
  return { row, event, value: personName(proposal) ? event.people : event[proposal.field], memoryId: row.memoryId };
}
function keyFor(p) {
  if (DOMAIN_KINDS.includes(p.kind)) return `domain:${p.kind}:${p.ref}`;
  if (p.kind === 'profile_name') return `profile:${p.entityId}`;
  if (p.kind === 'place_parent') return `place:${p.entityId}`;
  if (p.kind === 'summary') return `summary:${p.floorId}`;
  if (p.kind === 'evidence_text') return `evidence:${p.memoryId}:${p.field}:${p.itemId}`;
  return `event:${p.eventId}:${personName(p) ? 'people' : p.field}`;
}
function validateProfile(snapshot, entry) {
  if (!snapshot.profileWritable) throw Error('当前人物资料工作区不可写');
  const name = cleanName(entry.to);
  if (!name || name === entry.base || snapshot.people.some(p => p.entityId !== entry.entityId && [p.name, ...p.aliases].includes(name))) throw Error('目标姓名为空、相同或已属于另一人物');
}
function placeLabel(snapshot, id) {
  if (!id) return '顶层地点';
  const names = [], seen = new Set();
  let current = id;
  while (current && !seen.has(current)) {
    seen.add(current);
    const place = snapshot.places.find(p => p.entityId === current);
    if (!place) break;
    names.unshift(place.displayName);current = place.parentEntityId;
  }
  return names.join(' / ') || id;
}
function validateParent(snapshot, p) {
  if (!snapshot.placeWritable) throw Error('当前地点工作区不可写');
  if (p.base === p.parentId || p.entityId === p.parentId) throw Error('地点归属没有变化或指向自身');
  if (p.parentId && !snapshot.places.some(place => place.entityId === p.parentId)) throw Error('目标地点已失效');
  let parent = p.parentId;
  const seen = new Set();
  while (parent && !seen.has(parent)) {
    if (parent === p.entityId) throw Error('不能移动到自身下级');
    seen.add(parent);parent = snapshot.places.find(place => place.entityId === parent)?.parentEntityId;
  }
}

/** 草案只存在当前对话，模型没有能保存它的工具。 */
export function createProposalBook(restored = [], tokenFactory = newUuid) {
  let proposals = structuredClone(restored), hits = new Map(), next = Math.max(0,...proposals.map(p=>Number(p.id?.slice(1))||0))+1, hitNext = 1, revision = 0, preview = null;
  const excludedInBatch=new Set();
  const active = () => proposals.filter(p => ['active', 'stale'].includes(p.status));
  function add(snapshot, input) {
    const kind = input.kind, base = { kind, reason: String(input.reason ?? ''), status: 'active' };
    let p;
    if (kind === 'summary') {
      const row = snapshot.rows.find(r => r.ref === input.ref);
      if (!row) throw Error('楼层引用无效。请用 read_floor 的 messageIndexes 查询酒馆楼号，照用返回的 M 编号，不能自行拼接。');
      if (row.excluded) throw Error('该楼已排除，无法编辑摘要');
      if (row.frozen) throw Error('该楼已归档，摘要只读');
      if (row.sourceUnavailable) throw Error('该楼来源无法核验，暂不可编辑，摘要是否缺失请按酒馆楼号核查');
      if (!row.summary) throw Error('该楼没有摘要');
      if (!row.editable) throw Error('该楼摘要只读');
      if (!['preserve', 'rederive'].includes(input.locationEffect)) throw Error('请说明修订是否改变该楼地点事实：preserve 或 rederive');
      p = { ...base, field: 'summary', floorId: row.floorId, memoryId: row.memoryId, ref: row.ref, base: row.summary.text,
        from: input.from, to: input.to, locationEffect: input.locationEffect };
    } else if (kind === 'evidence_text') {
      const row=snapshot.rows.find(r=>r.ref===input.ref);
      const item=evidenceItem(row,input.field,input.itemId);
      if(!row?.summary||!row.editable||!item||!Object.hasOwn(evidenceFields,input.field))throw Error('请选择该楼有效的传话或内心记录及文字字段');
      p={...base,field:input.field,itemId:item.itemId,floorId:row.floorId,memoryId:row.memoryId,ref:row.ref,
        base:item[input.field],from:input.from,to:input.to,label:input.field==='claimText'?'传话':'内心'};
    } else if (kind === 'event_text') {
      const event = snapshot.events.find(e => e.ref === input.ref), row = snapshot.rows.find(r => r.floorId === event?.sourceFloorId);
      if (!event || !row?.editable || !fields.has(input.field)) throw Error('事项或可改字段不存在');
      p = { ...base, field: input.field, eventId: event.id, ref: event.ref, base: event[input.field], from: input.from, to: input.to, floorId: row.floorId };
    } else if (kind === 'bound_name' || kind === 'unbound_name') {
      const event = snapshot.events.find(e => e.ref === input.ref), row = snapshot.rows.find(r => r.floorId === event?.sourceFloorId);
      const person = kind === 'bound_name' ? snapshot.people.find(p => p.ref === input.personRef) : null;
      const entityId = person?.entityId ?? null;
      if (!event || !row?.editable || kind === 'bound_name' && !person || !event.people.some(p => (p.entityId ?? null) === entityId && p.name === input.from)) throw Error('事项人物不存在');
      const to = cleanName(input.to);
      if (!to || to === input.from) throw Error('新称呼无效');
      p = { ...base, eventId: event.id, ref: event.ref, entityId, base: event.people, from: input.from, to };
    } else if (kind === 'profile_name') {
      const person = snapshot.people.find(p => p.ref === input.ref);
      if (!person) throw Error('人物不存在');
      p = { ...base, entityId: person.entityId, ref: person.ref, base: person.name, from: person.name, to: cleanName(input.to) };
      validateProfile(snapshot, p);
    } else if (kind === 'place_parent') {
      const place = snapshot.places.find(p => p.ref === input.ref), parent = snapshot.places.find(p => p.ref === input.to);
      if (!place || input.to && !parent) throw Error('地点或目标归属不存在');
      p = { ...base, entityId: place.entityId, ref: place.ref, base: place.parentEntityId ?? null, parentId: parent?.entityId ?? null,
        from: placeLabel(snapshot, place.parentEntityId), to: placeLabel(snapshot, parent?.entityId), label: place.displayName };
      validateParent(snapshot, p);
    } else throw Error('未知提案类型');
    if (Number.isInteger(input.offset)) p.offset = input.offset;
    const text = textKind(kind);
    if (text) textPatch(p.base, p);
    for (const at of proposals.filter(x => excludedInBatch.has(x.id) && x.status === 'excluded' && keyFor(x) === keyFor(p))) {
      if (text) {
        const a = locate(p.base,p.from,p.offset);
        let b;
        try {b=locate(p.base,at.from,same(p.base,at.base)?at.offset:undefined);} catch {}
        if(p.from===at.from||b!==undefined&&a<b+at.from.length&&b<a+p.from.length)throw Error('这段文字已被用户排除');
      } else if (at.from === p.from) throw Error('这项改动已被用户排除');
    }
    const previous = proposals.find(x => x.id === input.revise);
    if (input.revise && !['active','stale','deferred'].includes(previous?.status)) throw Error('只能修改还未确认的提案');
    if (previous) {
      p.id = previous.id;proposals = proposals.map(x => x.id === previous.id ? p : x);
    } else {
      const existing = active().find(x => keyFor(x) === keyFor(p) && x.status === 'active' && x.kind === p.kind && x.from === p.from && x.to === p.to && x.offset === p.offset);
      if (existing) return existing;
      p.id = `P${next++}`;proposals.push(p);
    }
    revision++;preview = null;
    return p;
  }
  function addDomain(snapshot, input, native) {
    const p=createDomainProposal(snapshot,input,native);
    const previous=proposals.find(x=>x.id===input.revise);
    if(input.revise&&!['active','stale','deferred'].includes(previous?.status))throw Error('只能修订未确认草案');
    if(proposals.some(x=>excludedInBatch.has(x.id)&&x.status==='excluded'&&DOMAIN_KINDS.includes(x.kind)&&(domainOverlap(x,p)||x.kind===p.kind&&same(x.data,p.data))))throw Error('这项改动已被用户排除');
    if(previous){p.id=previous.id;proposals=proposals.map(x=>x.id===p.id?p:x);}
    else{
      const identical=active().find(x=>x.status==='active'&&x.kind===p.kind&&same(x.data,p.data));
      if(identical)return identical;
      p.id=`P${next++}`;proposals.push(p);
    }
    revision++;preview=null;return p;
  }
  function renameCandidates(snapshot, { from, to, cursor = 0, limit = 80 }) {
    if (!cleanName(from) || !cleanName(to) || from === to) throw Error('请输入原名和新名');
    const result = [];
    function collect(text, target) {
      if (typeof text !== 'string') return;
      let offset = 0;
      while (offset < text.length) {
        const at = text.indexOf(from, offset);
        if (at < 0) break;
        const id = `H${hitNext++}`, hit = { id, target, from, to, offset: at, context: text.slice(Math.max(0, at - 22), Math.min(text.length, at + from.length + 22)) };
        hits.set(id, hit);result.push(hit);offset = at + from.length;
      }
    }
    const memories = new Set();
    for (const row of snapshot.rows) {
      if (row.summary && row.editable && !memories.has(row.memoryId)) {
        memories.add(row.memoryId);collect(row.summary.text, { kind: 'summary', ref: row.ref, source: row.summary.source });
      }
    }
    for (const event of snapshot.events) {
      if (!snapshot.rows.some(row => row.floorId === event.sourceFloorId && row.editable)) continue;
      for (const field of fields) collect(event[field], { kind: 'event_text', ref: event.ref, field });
      for (const person of event.people ?? []) collect(person.name, { kind: person.entityId ? 'bound_name' : 'unbound_name', ref: event.ref,
        personRef: person.entityId ? `R:${person.entityId}` : null, fullName: person.name });
    }
    const start = Math.max(0, Number(cursor) || 0), size = Math.max(1, Math.min(100, Number(limit) || 80));
    return { from, to, matched: result.length, hits: result.slice(start, start + size), next: start + size < result.length ? start + size : null,
      people: snapshot.people.filter(p => [p.name, ...p.aliases].some(n => n.includes(from) || n === to)).map(({ref,entityId,name,aliases})=>({ref,entityId,name,aliases})) };
  }
  function chooseRename(snapshot, { ids, reason }) {
    if (!Array.isArray(ids) || !ids.length) throw Error('请选择命中位置');
    const baseline = [...proposals], oldRevision = revision, added = [];
    try {
      for (const id of new Set(ids)) {
        const hit = hits.get(id);
        if (!hit) throw Error('命中编号已失效');
        const target = hit.target;
        if (personName(target) && target.fullName !== hit.from) throw Error('事项人物需要选择完整姓名');
        if (target.kind === 'bound_name') {
          const person = snapshot.people.find(p => p.ref === target.personRef), owners = snapshot.people.filter(p => [p.name, ...p.aliases].includes(hit.to));
          if (!person) throw Error('人物已失效');
          if (owners.length !== 1 || owners[0].entityId !== person.entityId) {
            if (owners.length || person.name !== hit.from) throw Error('目标名归属冲突或不是当前人物主名');
            if (!active().some(p => p.kind === 'profile_name' && p.entityId === person.entityId && p.to === hit.to)) {
              added.push(add(snapshot, { kind: 'profile_name', ref: person.ref, to: hit.to, reason: '新名未登记，绑定姓名调整需要同时确认千人主名' }));
            }
          }
        }
        added.push(add(snapshot, { ...target, from: hit.from, to: hit.to, offset: hit.offset, locationEffect: 'preserve', reason }));
      }
      return added;
    } catch (error) { proposals = baseline;revision = oldRevision;preview = null;throw error; }
  }
  function remove(ids, status = 'withdrawn') {
    const selected = ids.map(id => proposals.find(p => p.id === id && (['active','stale','deferred'].includes(p.status))));
    if (selected.some(p => !p)) throw Error('提案已失效或已排除');
    for(const p of selected){p.status=status;if(status==='excluded')excludedInBatch.add(p.id);}
    revision++;preview = null;
  }
  function compile(snapshot, ids = active().map(p => p.id), prechecked = false) {
    const wanted = ids.map(id => active().find(p => p.id === id));
    if (wanted.some(p => !p) || new Set(ids).size !== ids.length) throw Error('请确认当前选中的修改');
    if(!prechecked)for(const item of wanted)checkProposal(snapshot,item);
    const entries = combineDomainProposals(wanted.filter(p=>DOMAIN_KINDS.includes(p.kind))), profiles = new Map(), groups = new Map();
    for (const p of wanted.filter(p=>!DOMAIN_KINDS.includes(p.kind))) {
      const target = targetFor(snapshot, p);
      if (!same(target.value, p.base)) throw Error(`${p.ref} 已变化，请重新核对`);
      if (p.kind === 'profile_name') {
        validateProfile(snapshot, p);profiles.set(p.entityId, p);
        entries.push({ kind: p.kind, ids: [p.id], entityId: p.entityId, ref: p.ref, before: p.base, after: p.to, reason: p.reason });
      } else if (p.kind === 'place_parent') {
        validateParent(snapshot, p);
        entries.push({ kind: p.kind, ids: [p.id], entityId: p.entityId, ref: p.ref, beforeId: p.base, afterId: p.parentId, before: p.from, after: p.to, label: p.label, reason: p.reason });
      } else {
        const key = keyFor(p);
        if (!groups.has(key)) groups.set(key, { target, proposals: [] });
        groups.get(key).proposals.push(p);
      }
    }
    for (const { target, proposals: ps } of groups.values()) {
      const first = ps[0];
      let after = target.value;
      const shared = { ids: ps.map(p => p.id), ref: first.ref, memoryId: target.memoryId, eventId: first.eventId,
        floorId: target.row.floorId, messageIndex: target.row.messageIndex, before: target.value, reason: ps.map(p => p.reason).join('；') };
      if (personName(first)) {
        const bindings = [];
        for (const p of ps) {
          if (p.kind === 'bound_name') {
            const owners = snapshot.people.filter(person => [person.name, ...person.aliases].includes(p.to)), dependency = profiles.get(p.entityId);
            if ((owners.length !== 1 || owners[0].entityId !== p.entityId) && dependency?.to !== p.to) throw Error('需同时确认对应千人主名');
            bindings.push({ entityId: p.entityId, name: p.to });
          }
          after = after.map(person => (person.entityId ?? null) === p.entityId && person.name === p.from ? { ...person, name: p.to } : person);
        }
        entries.push({ ...shared, kind: bindings.length ? 'bound_name' : 'unbound_name', bindings, after });
        continue;
      }
      const ordered = [...ps].sort((a, b) => locate(target.value, b.from, b.offset) - locate(target.value, a.from, a.offset));
      let previous = target.value.length;
      for (const p of ordered) {
        const at = locate(target.value, p.from, p.offset);
        if (at + p.from.length > previous) throw Error('所选差异存在重叠');
        previous = at;after = textPatch(after, { ...p, offset: at });
      }
      const rederive = ps.some(p => p.locationEffect === 'rederive');
      entries.push({ ...shared, kind: first.kind, field: first.field, after, ...(first.kind==='evidence_text'?{itemId:first.itemId,label:first.label}:{}), ...(first.kind === 'summary' ? {
        locationEffect: rederive ? 'rederive' : 'preserve', positionCount: target.row.positionCount, locationSource: target.row.sourceLocationReference,
      } : {}) });
    }
    for(const entry of entries.filter(e=>DOMAIN_KINDS.includes(e.kind))) {
      for(const legacy of entries.filter(e=>!DOMAIN_KINDS.includes(e.kind))) {
        const d=entry.data;
        if(entry.kind==='evidence_record'&&legacy.kind==='evidence_text'&&d.itemId===legacy.itemId&&(d.remove||Object.hasOwn(d.fields,legacy.field)))throw Error('同一事实文字存在重叠修改，请修订草案');
        if(entry.kind==='memory_metadata'&&legacy.kind==='summary'&&d.floorId===(snapshot.rows.find(row=>row.floorId===legacy.floorId)?.memoryAnchorFloorId??legacy.floorId)&&Object.hasOwn(d.fields,'revisionNote'))throw Error('摘要修改的修订说明请填写在 summary.reason；memory_metadata.fields.revisionNote 用于独立说明');
        if(legacy.kind==='profile_name'&&((entry.kind==='profile_update'&&d.entityId===legacy.entityId&&Object.hasOwn(d.fields,'name'))||(['people_merge','people_delete'].includes(entry.kind)&&[d.entityId,d.targetId].includes(legacy.entityId))))throw Error('人物主名与模块草案有重叠');
        if(entry.kind==='people_delete'&&legacy.kind==='bound_name'&&legacy.bindings?.some(binding=>binding.entityId===d.entityId))throw Error('人物删除与绑定姓名修改有重叠');
        if(legacy.kind==='place_parent'&&entry.kind==='place_attach_children'&&d.childIds.includes(legacy.entityId))throw Error('地点归属与批量挂入下级重叠');
        if(legacy.kind==='place_parent'&&d.entityId===legacy.entityId&&(entry.kind==='place_delete'||entry.kind==='place_merge'||entry.kind==='place_update'&&Object.hasOwn(d.fields,'parentEntityId')))throw Error('地点归属与模块草案有重叠');
        if(legacy.eventId&&(entry.kind==='event_delete'&&[d.eventId,...d.effectIds].includes(legacy.eventId)||entry.kind==='event_update'&&d.eventId===legacy.eventId&&Object.hasOwn(d.fields,personName(legacy)?'people':legacy.field)))throw Error('事件修改有重叠或将随选中事件删除');
      }
    }
    return entries;
  }
  function confirmationIdentity(snapshot,ids) {
    const identity={...snapshot.identity};
    const modules=new Set(active().filter(p=>ids.includes(p.id)).map(p=>optionalModule(p.kind)));
    if(modules.has('prequel'))identity.prequelFingerprint=snapshot.prequel?.fingerprint??null;
    if(modules.has('wrappers'))identity.wrappers=snapshot.wrappers?.rules??null;
    if(modules.has('time'))Object.assign(identity,{timeRevision:snapshot.time?.revision??null,timeEpoch:snapshot.time?.epoch??null});
    return identity;
  }
  function makePreview(snapshot,ids=active().map(p=>p.id),prechecked=false) {
    const items=active(),entries=compile(snapshot,ids,prechecked),token=tokenFactory();
    for(const entry of entries.filter(e=>e.kind==='wrapper_update'))entry.localSamples=localWrapperDiff(snapshot,entry);
    preview = { token, revision, identity: confirmationIdentity(snapshot,ids), ids: [...ids], entries };
    return { token, items: items.map(p => ({ ...p })), selected: [...ids], entries };
  }
  function assertConfirmationToken(token,ids){
    if(!preview||preview.token!==token||preview.revision!==revision||!ids.length||new Set(ids).size!==ids.length
      ||ids.length!==preview.ids.length||ids.some(id=>!preview.ids.includes(id))){
      throw Error('方案或聊天已变化，请在对话中重新核对后确认');
    }
  }
  function confirmSelection(snapshot,token,ids) {
    const identity=snapshot.identity;
    assertConfirmationToken(token,ids);
    if(preview.identity.chatId!==identity.chatId||preview.identity.narrativeGeneration!==identity.narrativeGeneration){
      throw Error('方案或聊天已变化，请在对话中重新核对后确认');
    }
    // Root/workspace revisions are only CAS coordinates. The actual selected
    // dependency and effective before/after are checked against fresh data.
    const items=active(),changed={};
    for(const item of items.filter(p=>ids.includes(p.id))){
      try{checkProposal(snapshot,item);}
      catch(error){changed[item.id]=error.message;}
    }
    addBindingBlocks(snapshot,items,ids,changed);
    let ready=ids.filter(id=>!changed[id]);
    let entries=compile(snapshot,ready);
    for(const entry of entries.filter(e=>e.kind==='summary')){
      const prior=preview.entries.find(e=>e.kind==='summary'&&e.ids.some(id=>entry.ids.includes(id)));
      if(!prior||prior.positionCount!==entry.positionCount||!same(prior.locationSource,entry.locationSource)){
        for(const id of entry.ids)changed[id]='该楼地点证据已变化，请再次确认新影响';
      }
    }
    if(Object.keys(changed).length){
      ready=ids.filter(id=>!changed[id]);entries=compile(snapshot,ready);
    }
    return {entries,changed};
  }
  function confirmPlan(snapshot,token,ids){
    const result=confirmSelection(snapshot,token,ids);
    if(Object.keys(result.changed).length)throw Error(Object.values(result.changed)[0]);
    return result.entries;
  }
  function addBindingBlocks(snapshot,items,ids,blocked){
    for(const item of items.filter(p=>p.kind==='bound_name'&&!blocked[p.id]&&ids.includes(p.id))){
      const owner=snapshot.people.filter(p=>[p.name,...p.aliases].includes(item.to));
      const dependency=items.some(p=>p.kind==='profile_name'&&ids.includes(p.id)&&!blocked[p.id]&&p.entityId===item.entityId&&p.to===item.to);
      if((owner.length!==1||owner[0].entityId!==item.entityId)&&!dependency)blocked[item.id]='需先确认对应千人主名';
    }
  }
  function checkProposal(snapshot, p) {
    if (p.status === 'stale') throw Error(p.reviewError || '资料已变化，请重新核对');
    if (DOMAIN_KINDS.includes(p.kind)) {
      if (!witnessMatches(snapshot,p)) throw Error(`${p.label} 的资料已变化，请重新核对`);
    } else {
      const value=targetFor(snapshot,p).value;
      if(!same(value,p.base))throw Error(`${p.ref} 已变化，请重新核对`);
      if(p.kind==='profile_name')validateProfile(snapshot,p);
      if(p.kind==='place_parent'){
        validateParent(snapshot,p);
        if(placeLabel(snapshot,value)!==p.from||placeLabel(snapshot,p.parentId)!==p.to)throw Error('地点路径已变化，请重新核对');
      }
    }
  }
  function reviewPreview(snapshot,ids) {
    const items=active(),blocked={},failures=Object.fromEntries(items.filter(p=>p.failure).map(p=>[p.id,p.failure]));
    for(const item of items){
      try{checkProposal(snapshot,item);}
      catch(error){blocked[item.id]=error.message;}
    }
    const selected=items.filter(item=>ids.includes(item.id)).map(item=>item.id);
    addBindingBlocks(snapshot,items,selected,blocked);
    const ready=selected.filter(id=>!blocked[id]);
    try{
      const result=makePreview(snapshot,ready,true);
      return {...result,selected,ready,blocked,failures,error:Object.values(blocked)[0]};
    }catch(error){
      preview=null;
      return {items,entries:[],selected,ready:[],blocked,failures,error:error.message};
    }
  }
  function invalidatePreview(){preview=null;}
  function markReview(changed){
    for(const item of active().filter(p=>Object.hasOwn(changed,p.id))){
      item.status='stale';item.reviewError=changed[item.id];item.failure=changed[item.id];
    }
    if(Object.keys(changed).length){revision++;invalidatePreview();}
  }
  function failed(ids,message){
    for(const item of active().filter(p=>ids.includes(p.id)))item.failure=message;
  }
  function uncertain(ids,message) {
    for(const item of active().filter(p=>ids.includes(p.id))){
      item.status='stale';item.reviewError=message;item.uncertain=true;
    }
    revision++;preview=null;
  }
  function defer(ids,message) {
    for(const item of active().filter(p=>ids.includes(p.id))){
      item.status='deferred';item.failure??=message;item.reviewNote=message;
    }
    revision++;preview=null;
  }
  function saved(ids) {
    for (const proposal of proposals.filter(p => ids.includes(p.id))) proposal.status = 'saved';
    revision++;preview = null;
  }
  // A local explicit review replaces only drafts that can be reconstructed.
  async function recheck(snapshot, rebuild, {clearFailure=true}={}) {
    for (const old of active()) {
      try {
        if(old.uncertain)throw Error('新增结果尚未确认，请先查询当前记录再调整草案');
        if (old.status !== 'stale') { try { checkProposal(snapshot,old);if(clearFailure)delete old.failure;continue; } catch {} }
        let fresh;
        if (DOMAIN_KINDS.includes(old.kind)) fresh=await rebuild(old);
        else {
          const target=targetFor(snapshot,old);
          fresh={...old,base:target.value,memoryId:target.memoryId??old.memoryId};
          if (textKind(old.kind)) {
            fresh.offset=locate(target.value,old.from,same(old.base,target.value)?old.offset:undefined);
            textPatch(target.value,fresh);
          } else if (old.kind==='profile_name') {validateProfile(snapshot,fresh);fresh.from=target.value;}
          else if (old.kind==='place_parent') {validateParent(snapshot,fresh);fresh.from=placeLabel(snapshot,target.value);fresh.to=placeLabel(snapshot,fresh.parentId);}
          else if (!target.value.some(person=>(person.entityId??null)===old.entityId&&person.name===old.from))throw Error('原绑定姓名已不存在');
        }
        Object.assign(old,fresh,{id:old.id,status:'active',reviewNotice:'资料更新，已按当前内容重新核对。'});delete old.reviewError;delete old.failure;
      } catch (e) {old.status='stale';old.reviewError=`无法直接恢复：${e.message}`;}
    }
    revision++;preview=null;
  }

  return { beginRequest:()=>excludedInBatch.clear(),add, addDomain, renameCandidates, chooseRename, withdraw: ids => remove(ids), exclude: ids => remove(ids, 'excluded'), makePreview, reviewPreview, invalidatePreview, recheck, confirmPlan, assertConfirmationToken, confirmSelection, markReview, saved, failed, uncertain, defer, list: () => structuredClone(proposals), active };
}

const peopleBatchKinds=new Set(['profile_name','profile_update','people_merge','people_delete','people_avatar_remove','people_selection','people_order']);
export function isPeopleOnly(items){
  return items.length>0&&items.every(item=>peopleBatchKinds.has(item.kind));
}

// Each native transaction is a unit. A rejected independent unit does not
// invalidate the others, and an acknowledged transaction is never reapplied.
export async function executeConfirmed(adapter, book, token, ids, onProgress = () => {}) {
  const selected=book.active().filter(p=>ids.includes(p.id));
  const read=(items=selected)=>adapter.read({
    modules:[...new Set(items.map(p=>optionalModule(p.kind)).filter(Boolean))],
    wrapperIndexes:items.filter(p=>p.kind==='wrapper_update').flatMap(p=>p.data.delta.messageIndexes),
    peopleOnly:isPeopleOnly(items),edits:items,
  });
  book.assertConfirmationToken(token,ids);
  let snapshot=await read();
  const {entries,changed}=book.confirmSelection(snapshot,token,ids);
  const completed=[],details=[],domainResults=new Map(),failures=Object.entries(changed).map(([id,message])=>({ids:[id],message,outcome:'failed',actionable:true})),units=[];
  book.markReview(changed);
  const initial=snapshot;
  function acknowledge(group,result,receiptWarning=null,perEntry=null){
    const savedIds=group.flatMap(e=>e.ids);
    completed.push(...savedIds);book.saved(savedIds);
    for(const entry of group)domainResults.set(entry.ids[0],perEntry?.get(entry.ids[0])??result);
    details.push({kind:group[0].kind,ids:savedIds,result,receiptWarning});
    onProgress(completed.length,ids.length);
  }
  function assertSameConversation(current){
    if(current.identity.chatId!==initial.identity.chatId||current.identity.narrativeGeneration!==initial.identity.narrativeGeneration
      ||initial.memoryAvailable!==false&&current.memoryAvailable===false)throw Error('当前聊天或记忆工作区已变化');
  }
  const groupBy=(kind,key,write)=>{
    const groups=new Map();
    for(const entry of entries.filter(e=>e.kind===kind)){
      const id=key(entry);if(!groups.has(id))groups.set(id,[]);groups.get(id).push(entry);
    }
    for(const group of groups.values())units.push({group,write});
  };
  const batchedPeople=typeof adapter.writePeopleBatch==='function'?entries.filter(e=>peopleBatchKinds.has(e.kind)):[];
  const batchUnit=(group,write,retryCodes=[])=>({group,batch:true,write,retryCodes});
  const peopleUnit=group=>batchUnit(group,items=>adapter.writePeopleBatch(snapshot,items),['QQJ_PEOPLE_CAS_CONFLICT','QQJ_PEOPLE_SOURCE_CHANGED']);
  const coreKinds=new Set(['summary','evidence_text','evidence_record','event_text','bound_name','unbound_name','memory_metadata','event_update','event_delete','todo_create','matter_status','matter_following']);
  const core=typeof adapter.writeCoreBatch==='function'?entries.filter(entry=>coreKinds.has(entry.kind)):[];
  const places=typeof adapter.writePlaceBatch==='function'?entries.filter(entry=>entry.kind.startsWith('place_')):[];
  const states=typeof adapter.writeStateBatch==='function'?entries.filter(entry=>entry.kind==='state_change'):[];
  const time=typeof adapter.writeTimeBatch==='function'?entries.filter(entry=>['time_create','time_update'].includes(entry.kind)):[];
  const echo=entries.filter(entry=>ECHO_KINDS.includes(entry.kind));
  const batched=new Set([...core,...places,...states,...time,...echo]);
  // Only a bound event name needs an earlier committed person name. Otherwise
  // all independent manual person changes share one workspace commit.
  const earlyPeople=entries.some(e=>e.kind==='bound_name')?batchedPeople.filter(e=>e.kind==='profile_name'):[];
  if(earlyPeople.length)units.push(peopleUnit(earlyPeople));
  if(!batchedPeople.length)for(const entry of entries.filter(e=>e.kind==='profile_name'))units.push({group:[entry],write:()=>adapter.writeProfile(entry)});
  if(core.length)units.push(batchUnit(core,items=>adapter.writeCoreBatch(snapshot,items),['V3_MEMORY_REPLACEMENT_STALE']));
  if(echo.length)units.push(batchUnit(echo,items=>adapter.writeEchoBatch(snapshot,items)));
  for (const [scope,kinds] of [['memories',['summary','evidence_text']],['qianshi',['event_text','bound_name','unbound_name']]]) {
    // Keep all changes on a shared memory record together. Distinct sources
    // can still proceed if another source or dependent binding has failed.
    const groups=new Map();
    for(const entry of entries.filter(e=>kinds.includes(e.kind)&&!batched.has(e))){
      if(!groups.has(entry.memoryId))groups.set(entry.memoryId,[]);
      groups.get(entry.memoryId).push(entry);
    }
    if(groups.size)units.push({group:[...groups.values()].flat(),legacyGroups:groups,write:async group=>{
      for(const entry of group){
        const row=snapshot.rows.find(r=>r.floorId===entry.floorId);
        if(!row?.memoryId)throw Error('来源已不在当前有效记录');
        entry.memoryId=row.memoryId;
      }
      const plan=await adapter.previewSelected(scope,group);
      if(plan.status!=='ready')throw Error(plan.message??'原生预览未就绪');
      return adapter.applySelected(plan);
    }});
  }
  for(const entry of entries.filter(e=>e.kind==='place_parent'&&!batched.has(e)))units.push({group:[entry],write:()=>adapter.writePlace(entry)});
  if(states.length)units.push(batchUnit(states,items=>adapter.writeStateBatch(snapshot,items),['V3_CSE_MANUAL_STALE','V3_CSE_CAS_CONFLICT']));
  else groupBy('state_change',entry=>entry.data.entityId,group=>adapter.writeState(snapshot,group));
  if(places.length)units.push(batchUnit(places,items=>adapter.writePlaceBatch(snapshot,items),['QQJ_PLACE_STALE']));
  if(!core.length)groupBy('memory_metadata',entry=>entry.data.floorId,group=>adapter.writeMemoryMetadata(snapshot,group));
  const timeDeletions=entries.filter(e=>e.kind==='time_delete');
  if(timeDeletions.length)units.push({group:timeDeletions,write:group=>adapter.writeTimeDeletions(snapshot,group)});
  const remainingPeople=batchedPeople.filter(entry=>!earlyPeople.includes(entry));
  if(remainingPeople.length)units.push(peopleUnit(remainingPeople));
  const timeUpdates=!time.length&&typeof adapter.writeTimeUpdates==='function'?entries.filter(e=>e.kind==='time_update'):[];
  if(time.length)units.push(batchUnit(time,items=>adapter.writeTimeBatch(snapshot,items),['QQJ_TIME_MANUAL_STALE']));
  if(timeUpdates.length)units.push({group:timeUpdates,independentBatch:true,write:group=>adapter.writeTimeUpdates(snapshot,group)});
  for(const entry of entries.filter(e=>DOMAIN_KINDS.includes(e.kind)&&!['state_change','memory_metadata','time_delete'].includes(e.kind)
    &&!batchedPeople.includes(e)&&!timeUpdates.includes(e)&&!batched.has(e))){
    units.push({group:[entry],write:()=>adapter.writeDomain(snapshot,entry)});
  }
  let globalFailure=null,infrastructureBlocked=false;
  function failureInfo(error,knownRejected=false){
    const rawCode=String(error?.code??''),code=/^[A-Z][A-Z0-9_]{1,100}$/u.test(rawCode)?rawCode:null;
    const message=publicErrorMessage({message:sanitizeSensitiveText(error?.message??error),code:error?.code,name:error?.name,status:error?.status,httpStatus:error?.httpStatus},{fallback:'此项保存未完成，请在对话中核对。'});
    const status=Number(error?.status??error?.httpStatus??0);
    const infrastructure=/(?:NETWORK|TIMEOUT|LOAD_FAILED|PERSIST_FAILED|COMMIT_FAILED|FOUNDATION_NOT_READY|DISABLED|BUSY|AUTH|RATE_LIMIT|HTTP|TRANSPORT|ABORT|CANCELLED)/u.test(code??'')
      || ['AbortError','TimeoutError'].includes(error?.name)||status===408||status===429||status>=500
      || /网络|超时|无法连接|暂时无法读取|尚未就绪|已取消|服务暂时|认证失败|权限|后台任务正在|等待当前任务/u.test(message);
    const localValidation=!!code&&/(?:INVALID|STALE|CHANGED|CONFLICT|UNAVAILABLE|MISMATCH|LIMIT|TOO_LONG)/u.test(code)&&!infrastructure;
    const detail=typeof error?.detail==='string'&&/^[a-zA-Z0-9_.\[\]-]{1,160}$/u.test(error.detail)?error.detail:null;
    if(infrastructure)infrastructureBlocked=true;
    return {message,...(code?{code}:{}),...(detail?{detail}:{}),
      outcome:knownRejected||localValidation?'failed':'unknown',actionable:(knownRejected||localValidation)&&!infrastructure};
  }
  const reject=(group,error,knownRejected=false)=>{
    const failure={ids:group.flatMap(e=>e.ids),...failureInfo(error,knownRejected)};
    failures.push(failure);book.failed(failure.ids,failure.message);
  };
  function validate(entry) {
    if(DOMAIN_KINDS.includes(entry.kind)){
      if(!witnessMatches(snapshot,entry))throw Error(`${entry.label} 的资料已变化，请重新核对`);
      if(entry.kind==='profile_update'&&entry.data.fields.name&&entry.data.fields.name!==entry.base.name)validateProfile(snapshot,{entityId:entry.data.entityId,base:entry.base.name,to:entry.data.fields.name});
      return;
    }
    if(entry.kind==='profile_name'){
      if(snapshot.people.find(p=>p.entityId===entry.entityId)?.name!==entry.before)throw Error('人物主名已变化，请重新核对');
      validateProfile(snapshot,{entityId:entry.entityId,base:entry.before,to:entry.after});
      return;
    }
    if(entry.kind==='place_parent'){
      const place=snapshot.places.find(p=>p.entityId===entry.entityId);
      if(!place||(place.parentEntityId??null)!==entry.beforeId||placeLabel(snapshot,entry.beforeId)!==entry.before||placeLabel(snapshot,entry.afterId)!==entry.after)throw Error('地点归属已变化，请重新核对');
      validateParent(snapshot,{entityId:entry.entityId,base:entry.beforeId,parentId:entry.afterId});
      return;
    }
    const row=snapshot.rows.find(r=>r.floorId===entry.floorId);
    if(!row?.editable||!row.memoryId)throw Error('来源已不在当前有效记录');
    const event=snapshot.events.find(e=>e.id===entry.eventId);
    const actual=entry.kind==='summary'?row.summary?.text:entry.kind==='evidence_text'?evidenceItem(row,entry.field,entry.itemId)?.[entry.field]:personName(entry)?event?.people:event?.[entry.field];
    if(!same(actual,entry.before))throw Error('原文字段已变化，请重新核对');
    if(entry.bindings?.some(binding=>!snapshot.people.some(p=>p.entityId===binding.entityId&&[p.name,...p.aliases].includes(binding.name))))throw Error('绑定姓名依赖的主名尚未保存');
  }
  function independentEntries(group,{reviewChanged=false}={}){
    return group.filter(entry=>{
      try{validate(entry);return true;}
      catch(error){
        reject([entry],error,true);
        if(reviewChanged){
          const affected=Object.fromEntries(entry.ids.map(id=>[id,error.message]));
          Object.assign(changed,affected);book.markReview(affected);
        }
        return false;
      }
    });
  }
  for(const [index,unit] of units.entries()){
    if(index>0){
      try {snapshot=await read(unit.group);assertSameConversation(snapshot);}
      catch(error){globalFailure=publicErrorMessage(error,{fallback:'当前资料暂时无法读取。'});break;}
    }
    let group=unit.group;
    if(unit.batch||unit.independentBatch){
      group=independentEntries(group,{reviewChanged:true});
      if(!group.length)continue;
    }
    if(unit.legacyGroups){
      group=[];
      for(const record of unit.legacyGroups.values()){
        try{for(const entry of record)validate(entry);group.push(...record);}
        catch(error){reject(record,error,true);}
      }
      if(!group.length)continue;
    }
    let attempted=false,previewResult={};
    const expectedResults=new Map();
    const prepareExpected=()=>{
      expectedResults.clear();
      const states = group.filter(entry => entry.kind === 'state_change');
      const targets = stateCorrections(snapshot, states).map(({entityId, expected}) => ({entityId, expected}));
      for (const entry of states) {
        const relevant = targets.filter(item => [entry.data.entityId, entry.data.moveTo].includes(item.entityId));
        expectedResults.set(entry.ids[0], {targets:relevant});
      }
    };
    try{
      for(const entry of group.filter(e=>DOMAIN_KINDS.includes(e.kind)))validate(entry);
      prepareExpected();
      if(group[0].kind==='state_change'&&!unit.batch){
        previewResult=expectedResults.get(group[0].ids[0]);
      }else if(group[0].kind==='prequel_edit'){
        previewResult.expected=applyPrequel(snapshot.prequel.text,group[0].data);
      }else if(group[0].kind==='time_delete'){
        previewResult.deletedIds=group.map(entry=>entry.data.itemId);
      }
      attempted=true;
      let result;
      if(unit.batch){
        try{result=await unit.write(group);}
        catch(error){
          if(!unit.retryCodes.includes(error.code))throw error;
          snapshot=await read(group);assertSameConversation(snapshot);
          group=independentEntries(group,{reviewChanged:true});
          if(!group.length)continue;
          prepareExpected();
          result=await unit.write(group);
        }
        const applied=new Map(result.applied.map(value=>typeof value==='string'?[value,{revision:result.revision}]:[value.id,value]));
        const saved=group.filter(entry=>applied.has(entry.ids[0]));
        for(const entry of group.filter(item=>!applied.has(item.ids[0]))){
          const failure=result.failed.find(item=>item.id===entry.ids[0]);
          reject([entry],failure??Error('此项保存结果尚未确认'),!!failure);
        }
        if(saved.length)acknowledge(saved,{},null,applied);
        continue;
      }
      result=await unit.write(group);
      if(result?.status&&!['saved','unchanged'].includes(result.status)){
        reject(group,result,true);continue;
      }
      acknowledge(group,result);
    }catch(error){
      if(!attempted){reject(group,error,true);continue;}
      // A native write can fail after committing. Observe the actual target
      // before treating an interrupted receipt as a write failure.
      const creationKinds=new Set(['todo_create','place_create','time_create','people_create']);
      try{
        const current=await read(group);assertSameConversation(current);
        snapshot=current;
        if(unit.batch){
          const receipts=new Map(group.map(entry=>[entry.ids[0],{
            ...expectedResults.get(entry.ids[0]),...entry.readbackResult,
            entityId:entry.createdEntityId??expectedResults.get(entry.ids[0])?.entityId,
            eventId:entry.createdEventId,createdItemId:entry.createdItemId,
          }]));
          const saved=group.filter(entry=>readbackEntry(current,entry,receipts.get(entry.ids[0])).exact);
          if(saved.length)acknowledge(saved,{},error.message,receipts);
          group=group.filter(entry=>!saved.includes(entry));
          if(!group.length)continue;
        }else if(!group.some(e=>creationKinds.has(e.kind))&&group.every(entry=>readbackEntry(current,entry,previewResult).exact)){
          acknowledge(group,previewResult,error.message);continue;
        }
      }catch(readError){globalFailure=publicErrorMessage(readError,{fallback:'当前资料暂时无法读取。'});infrastructureBlocked=true;}
      reject(group,error);
      if(['BACKEND_NETWORK','BACKEND_TIMEOUT','V3_MEMORY_FOUNDATION_NOT_READY','V3_MEMORY_LOAD_FAILED'].includes(error.code))globalFailure=publicErrorMessage(error);
      const unknownCreates=group.filter(e=>creationKinds.has(e.kind));
      if(unknownCreates.length)book.uncertain(unknownCreates.flatMap(e=>e.ids),'新增保存结果尚未确认，请先查询当前记录');
      if(globalFailure)break;
    }
  }
  const failure=globalFailure??failures[0]?.message??null;
  let after;
  const pending=ids.filter(id=>!completed.includes(id));
  try {after=await read();assertSameConversation(after);}
  catch (error) {return {status:'partial',error:failure??publicErrorMessage(error,{fallback:'保存后暂时无法读取。'}),completed,pending,readback:[],details,failures,changed,canContinue:false,readbackComplete:false};}
  let readbackComplete=true;
  const readback=entries.filter(entry=>entry.ids.every(id=>completed.includes(id))).map(entry=>{
    try{return readbackEntry(after,entry,domainResults.get(entry.ids[0]));}
    catch(error){readbackComplete=false;return {kind:entry.kind,ids:entry.ids,ref:entry.ref,label:entry.label,exact:false};}
  });
  const canContinue=!globalFailure&&!infrastructureBlocked&&readbackComplete&&readback.every(row=>row.exact)&&failures.some(item=>item.actionable)&&failures.every(item=>item.outcome!=='unknown');
  return {pending,status:failure||readback.some(r=>!r.exact)?'partial':'saved',error:failure,completed,readback,details,failures,changed,canContinue,readbackComplete};
}

function readbackEntry(after,entry,result={}) {
    if(DOMAIN_KINDS.includes(entry.kind)){
      const exact = entry.kind === 'state_change'
        ? (result.targets ?? [result]).every(target => verifyStateGroup(after, target.entityId, target.expected ?? {}))
        : verifyDomain(after,entry,result);
      return {kind:entry.kind,ids:entry.ids,ref:entry.ref,exact,label:entry.label,effects:entry.effects,...(result?.alreadySatisfied?{alreadySatisfied:true}:{})};
    }
    let actual, expected = entry.after;
    if (entry.kind === 'profile_name') actual = after.people.find(p => p.entityId === entry.entityId)?.name;
    else if (entry.kind === 'place_parent') { const place=after.places.find(p=>p.entityId===entry.entityId);actual=place?(place.parentEntityId??null):undefined;expected=entry.afterId; }
    else if (entry.kind === 'summary') actual = after.rows.find(r => r.floorId === entry.floorId)?.summary?.text;
    else if (entry.kind === 'evidence_text') actual = evidenceItem(after.rows.find(r => r.floorId === entry.floorId),entry.field,entry.itemId)?.[entry.field];
    else { const event = after.events.find(e => e.id === entry.eventId);actual = personName(entry) ? event?.people : event?.[entry.field]; }
    const row = after.rows.find(r => r.floorId === entry.floorId);
    return { kind: entry.kind, ids: entry.ids, ref: entry.ref, messageIndex: entry.messageIndex, expected, actual, exact: same(actual, expected),
      ...(entry.kind === 'summary' ? { locations: { effect: entry.locationEffect, before: entry.positionCount, after: row?.positionCount, sourcePreserved: same(entry.locationSource??null,row?.sourceLocationReference??null) } } : {}) };
}
