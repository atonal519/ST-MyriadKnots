import { createThreadEchoSession } from '../thread-echo/session.js';
import { applyEchoChanges, scanEchoStory, readEchoLinks } from './echo-tools.js';
import { isRealMatter, isSyntheticMatterId, eventForTool } from './matter-tools.js';
import { readWrapperSource, prepareWrapperSamples, wrapperWitness } from './wrapper-plans.js';
import { effectiveSummary, memorySourceSnapshot } from '../memory-snapshot.js';
import { memorySourceFloorIds } from '../memory-schema.js';
import { migrationPartition } from '../migration-prefix.js';
import { isMemoryExcludedFloor } from '../memory-exclusion.js';
import { sanitizeMemoryContent } from '../../memory-content-sanitizer.js';
import { stateGroup, stateCorrections, witnessMatches, placePath } from './domain-plans.js';
import { selectMemoryParticipants, memoryParticipantsForDisplay, memoryParticipantDisplayIndex } from '../memory-participants.js';
import { mainlineTimeText } from '../time-engine.js';
import { sha256, newIdentityUuid } from '../../identity.js';
import { FACT_TYPES, manualFactLookup } from '../fact-provenance.js';
import { deliveryRecipients, deliveryWitness } from '../delivery-evidence.js';
import { searchableFacts } from './fact-plans.js';
import { applyPrequel, displayTime } from './manual-plans.js';
import { floorEvidence, readHistoricalRecall, verifiedRows } from './evidence.js';
import { readCurrentHost } from '../../host-context.js';

const floorRef = seq => `M${seq}`;
const pickMemory = (m,delivery) => m ? {
  chronology: m.chronology, locations: m.locations, participants: m.participants,
  actions: m.actions, observations: m.observations, transfers: m.informationTransfers.map(item=>({...item,...delivery(m,item)})),
  privateCognition: m.privateCognition, commitments: m.commitments, openLoops: m.openLoops,
  exactAnchors: m.exactAnchors, spatialFacts: m.spatialFacts,
} : null;

function rawFor(floor, memory, sanitizerOptions) {
  const snapshot = memorySourceSnapshot(memory,floor.id);
  const user = (snapshot?.sourceUserInputSnapshot?.messages ?? []).flatMap(message => {
    try {
      return [{ role: 'USER', messageIndex: message.messageIndex, text: sanitizeMemoryContent(message.content, sanitizerOptions) }];
    } catch { return []; }
  });
  const text = snapshot?.canonicalContent ?? floor.content?.canonicalContent ?? null;
  return [...user, ...(text ? [{ role: 'AI', messageIndex: floor.hostLocator.messageIndex, text }] : [])];
}

/** The adapter receives the initialized 千千结 store and runtime from the plugin. */
export function createMemoryAdapter({ store, memoryRuntime, peopleRuntime = null, peopleStore = null, placeStore = null, timeRuntime = null, recallRuntime = null, settings = null, echoStore = null, hostSnapshot = null, identity = null, sanitizerOptions = () => ({}), isCurrent = () => true }) {
  if (typeof store?.readReachable !== 'function' || typeof memoryRuntime?.getQianshiSnapshot !== 'function') throw Error('缺少记忆运行时依赖');
  const check = () => { if (!isCurrent()) throw Error('当前聊天已变化'); };
  const echoSessions = new WeakMap(), echoCoverage = new WeakMap();
  const targetIdentity=()=>typeof identity==='function'?identity():identity;
  function currentPeopleState(peopleRead){
    let state=peopleRuntime?.getState?.();
    if(peopleRead.status==='fulfilled'&&peopleRead.value&&state?.revision!==peopleRead.value.revision){
      if(peopleRuntime?.syncReadWorkspace?.(targetIdentity(),peopleRead.value))state=peopleRuntime.getState();
    }
    return state;
  }
  async function projectPeople(peopleRead,peopleState=currentPeopleState(peopleRead)) {
    const workspace=peopleRead.status==='fulfilled'?peopleRead.value:null;
    const data=workspace?.data,displayOrder=(peopleState?.people??[]).map(person=>person.entityId);
    const order=new Map(displayOrder.map((id,index)=>[id,index])),selected=new Set(data?.selectedEntityIds??[]);
    const people=await Promise.all((memoryRuntime.getQianshiEditPeople?.()??[]).map(async person=>({
      ref:`R:${person.entityId}`,entityId:person.entityId,name:person.name,aliases:person.aliases??[],
      ...(person.specialRole === 'user' ? { specialRole: 'user', aliasesEditable: true, manualUserAliases: data?.userAliasesByEntityId?.[person.entityId] ?? null } : {}),
      profile:data?.profilesByEntityId?.[person.entityId]??null,profileEditable:order.has(person.entityId),
      hasAvatar:!!data?.avatarsByEntityId?.[person.entityId],
      avatarBinding:data?.avatarsByEntityId?.[person.entityId]?await sha256(data.avatarsByEntityId[person.entityId]):null,
      selected:selected.has(person.entityId),orderIndex:order.get(person.entityId)??-1,
    })));
    return {
      people,peopleWorkspace:workspace?{
        deletedEntityIds:data?.deletedEntityIds??[],identityRedirectsByEntityId:data?.identityRedirectsByEntityId??{},
        profileIds:Object.keys(data?.profilesByEntityId??{}),avatarIds:Object.keys(data?.avatarsByEntityId??{}),
        selectedIds:data?.selectedEntityIds??[],orderIds:data?.personOrderEntityIds??[],displayOrder,
      }:null,
      peopleRevision:peopleRead.status==='fulfilled'?(workspace?.revision??peopleState?.revision??null):null,
      profileReadable:peopleRead.status==='fulfilled',
      profileWritable:!!peopleRuntime&&!!peopleStore&&!!identity&&peopleRead.status==='fulfilled',
    };
  }
  async function readPeopleOnly(){
    const target=targetIdentity();
    if(!target?.chatId||!store.readRoot||!peopleStore||!peopleRuntime)return null;
    const [root,peopleRead]=await Promise.allSettled([store.readRoot(),peopleStore.read(target)]);
    check();
    if(root.status!=='fulfilled'||root.value?.status!=='ready'||peopleRead.status!=='fulfilled')return null;
    const {data,revision}=root.value;
    const state=memoryRuntime.getState();
    if(data?.chatId!==target.chatId||state.chatId!==target.chatId||state.rootRevision!==revision
      ||state.narrativeGeneration!==data.narrativeGeneration)return null;
    const peopleState=currentPeopleState(peopleRead);
    if(peopleState?.chatId!==target.chatId||peopleState.revision!==peopleRead.value.revision)return null;
    const projected=await projectPeople(peopleRead,peopleState);
    const currentState=memoryRuntime.getState();
    check();
    if(currentState.rootRevision!==revision||currentState.narrativeGeneration!==data.narrativeGeneration)return null;
    return structuredClone({
      identity:{chatId:data.chatId,narrativeGeneration:data.narrativeGeneration,rootRevision:revision,peopleRevision:projected.peopleRevision},
      memoryAvailable:true,rows:[],places:[],events:[],matters:[],stateHistory:[],placeWritable:false,
      ...projected,currentState:currentState.cseSubjects??[],cseAnchorFloorId:currentState.replayedCurrentState?.headFloorId??null,
    });
  }
  async function readSource(){
    const cached=memoryRuntime.getManualReachable?.();
    if(cached?.root&&typeof store.readRoot==='function'){
      const root=await store.readRoot();
      if(root?.status==='ready'&&root.revision===cached.rootRevision&&root.data?.chatId===cached.root.chatId
        &&root.data.narrativeGeneration===cached.root.narrativeGeneration&&root.data.headCheckpointId===cached.root.headCheckpointId
        &&root.data.sourceSnapshotFingerprint===cached.root.sourceSnapshotFingerprint)return cached;
    }
    const source=await store.readReachable({mode:'runtime'});
    if(source?.status==='ready'&&cached?.root&&source.rootRevision!==cached.rootRevision) {
      await memoryRuntime.syncManualReachable?.(source);
    }
    return source;
  }
  function projectPlaces(places,workspace){
    return places.map(place=>{
      const manual=workspace?.placesByEntityId?.[place.entityId];
      return {...place,ref:`L:${place.entityId??place.id}`,manual:manual?Object.fromEntries(['name','description','relations','parentEntityId','mapRole','mapLevel'].filter(key=>Object.hasOwn(manual,key)).map(key=>[key,manual[key]])):{}};
    });
  }
  async function read({modules=[],wrapperIndexes=[],peopleOnly=false,edits=null} = {}) {
    check();
    if(peopleOnly&&!modules.length){const quick=await readPeopleOnly();if(quick)return quick;}
    let source;
    try{source=await readSource();}catch{source=null;}
    if(source?.status!=='ready'){
      const target=typeof identity==='function'?identity():identity;
      if(!target?.chatId)throw Error('当前记忆尚未就绪');
      const snapshot={identity:{chatId:target.chatId,rootRevision:null},memoryAvailable:false,rows:[],people:[],places:[],events:[],matters:[],currentState:[],stateHistory:[],profileWritable:false,placeWritable:false};
      for(const module of modules)await loadOptional(snapshot,module,wrapperIndexes);
      check();return snapshot;
    }
    const kinds = new Set(edits?.map(edit => edit.kind));
    const hasKind = test => !edits || [...kinds].some(test);
    const needRows = hasKind(kind => ['summary','evidence_text','evidence_record','memory_metadata','event_text','event_update','event_delete','bound_name','unbound_name','todo_create','matter_status','matter_following'].includes(kind));
    const needEvents = hasKind(kind => ['event_text','event_update','event_delete','bound_name','unbound_name','todo_create','matter_status','matter_following'].includes(kind));
    const needProfiles = hasKind(kind => kind.startsWith('people_') || kind.startsWith('profile_'));
    const needPeople = needProfiles || hasKind(kind => ['state_change','bound_name','unbound_name','event_delete'].includes(kind) || kind.startsWith('time_'))
      || edits?.some(edit => {
        const fields=edit.data?.fields;
        return ['event_update','todo_create'].includes(edit.kind)&&Object.hasOwn(fields??{},'people')
          ||edit.kind==='memory_metadata'&&['participantNames','exactAnchors','locations'].some(key=>Object.hasOwn(fields??{},key));
      });
    const needPlaces = hasKind(kind => kind.startsWith('place_'));
    const stateIds = edits?.filter(edit => ['state_change','people_delete'].includes(edit.kind)).flatMap(edit => edit.data.moveTo ? [edit.data.entityId, edit.data.moveTo] : [edit.data.entityId]) ?? [];
    const metadataFloors = new Set(edits?.filter(edit => edit.kind==='memory_metadata').map(edit => edit.data.floorId));
    const evidenceFloors = new Set(edits?.filter(edit => ['evidence_text','evidence_record'].includes(edit.kind)).map(edit => edit.floorId??edit.data?.floorId));
    const needMetadata = !edits || metadataFloors.size>0;
    const needState = !edits || stateIds.length>0;
    const partition = needRows ? migrationPartition(source) : null;
    const active = needRows ? source.floorMemories.filter(m => m.recordStatus === 'active' && m.narrativeGeneration === source.root.narrativeGeneration) : [];
    const floorIds = new Map();
    for (const memory of active) for (const id of memorySourceFloorIds(memory)) floorIds.set(id, memory);
    const target = typeof identity === 'function' ? identity() : identity;
    const [peopleRead,placeRead] = await Promise.allSettled([
      needPeople&&peopleStore&&target ? peopleStore.read(target) : null,
      needPlaces&&placeStore&&target ? placeStore.read(target,{fresh:true}) : null,
    ]);
    const peopleState=needPeople?currentPeopleState(peopleRead):null;
    let ps=needPlaces?memoryRuntime.getQianchuangSnapshot?.()??{}:{};
    if(placeRead.status==='fulfilled'&&placeRead.value&&ps.placeWorkspaceRevision!==placeRead.value.revision
      &&memoryRuntime.syncReadPlaceWorkspace?.(target,placeRead.value))ps=memoryRuntime.getQianchuangSnapshot();
    const qs=needEvents?memoryRuntime.getQianshiSnapshot():{};
    const minimalState=!!edits&&!needMetadata&&typeof memoryRuntime.getManualReachable==='function'&&(!needState||typeof memoryRuntime.getManualStateAnchor==='function');
    const state=minimalState?{}:memoryRuntime.getState();
    const currentRootRevision=()=>minimalState?memoryRuntime.getManualReachable()?.rootRevision:memoryRuntime.getState().rootRevision;
    if ((minimalState?currentRootRevision():state.rootRevision) !== source.rootRevision && (minimalState||state.rootRevision!=null)) throw Error('记忆正在更新，请重新查阅当前资料。');
    const events = (qs.events ?? []).map(e => ({ ...e, ref: `E:${e.id}` }));
    const eventsByFloor=new Map();
    for(const event of events){
      if(!eventsByFloor.has(event.sourceFloorId))eventsByFloor.set(event.sourceFloorId,[]);
      eventsByFloor.get(event.sourceFloorId).push(event);
    }
    const participantDirectory=needMetadata?[...(state.memoryEntities??[]),...(state.memoryGroupEntities??[])]:[];
    const participantIndex=needMetadata?memoryParticipantDisplayIndex(state):null, floorViews=new Map((needMetadata?state.floors??[]:[]).map(floor=>[floor.floorId,floor]));
    const metadataByMemory=new Map();
    const canonicalByMember=new Map((needMetadata?state.memoryEntities??[]:[]).flatMap(entity=>(entity.memberEntityIds??[entity.entityId]).map(id=>[id,entity.entityId])));
    const metadataFor=(memory,floor)=>{
      if(!memory)return null;
      if(metadataByMemory.has(memory.id))return metadataByMemory.get(memory.id);
      const view=floorViews.get(memory.floorId)??floorViews.get(floor.id);
      const chronology=memory.chronology??[];
      const saved=[...new Set(chronology.map(item=>item.time?.sourceText||item.time?.normalized||item.description).map(value=>String(value??'').trim()).filter(Boolean))].join('；');
      const metadata={
        timeText:view?.manualTime?saved:String(view?.timeFallback??'').trim()||mainlineTimeText(memory),
        locations:(memory.locations??[]).map(item=>({itemId:item.itemId,name:item.name??''})),
        participantNames:memoryParticipantsForDisplay(state,memory,view,participantIndex).map(entry=>entry.displayName),
        exactAnchors:(memory.exactAnchors??[]).map(item=>({anchorId:item.anchorId,carrier:item.carrier??'',exactText:item.exactText,knownEntityIds:[...new Set((item.knownEntityIds??[]).map(id=>canonicalByMember.get(id)??id))].sort()})),
        revisionNote:memory.summary.revisionNote??'',
      };
      metadataByMemory.set(memory.id,metadata);return metadata;
    };
    const factEntities=needRows&&(!edits||evidenceFloors.size)?factDirectory(source,memoryRuntime):[];
    const factById=new Map(factEntities.map(entity=>[entity.entityId,entity]));
    const floorById=new Map((needRows?source.floors:[]).map(floor=>[floor.id,floor]));
    const manualFacts=needRows?manualFactLookup(source):()=>[];
    const delivery=(memory,item)=>{
      const witness=deliveryWitness(memory,item,floorById);
      const effectiveToEntityIds=deliveryRecipients(memory,item,{floorById,manualFacts,witness,resolve:id=>factById.get(id)?.canonicalEntityId??id});
      return {...(!equal(item.toEntityIds,effectiveToEntityIds)?{effectiveToEntityIds}:{}),...(witness===false?{deliverySourceInvalid:true}:{})};
    };
    const summaryTargets = new Set(edits?.filter(edit => edit.kind === 'summary').map(edit => edit.floorId));
    const rows = (needRows?source.floors:[]).filter(floor => floor.narrativeGeneration === source.root.narrativeGeneration)
      .sort((a, b) => a.assistantSeq - b.assistantSeq).map(floor => {
        const memory = floorIds.get(floor.id), frozen = partition.isFrozenFloor(floor.id);
        const excluded = isMemoryExcludedFloor(floor, null, source.checkpoint, { frozen });
        const view = floorViews.get(floor.id), sourceUnavailable = view?.sourceUnavailable === true;
        const origin = frozen ? partition.originForFloor(floor.id) : null;
        return {
          ref: floorRef(floor.assistantSeq), floorId: floor.id, seq: floor.assistantSeq, messageIndex: floor.hostLocator.messageIndex,
          memoryId: memory?.id ?? null, memoryAnchorFloorId: memory?.floorId ?? null,
          summary: memory && !excluded ? { text: effectiveSummary(memory), source: memory.summary.effectiveSource, sourceFloorIds: memorySourceFloorIds(memory) } : null,
          excluded, frozen, sourceUnavailable, ...(origin ? { archivedSourceMessageIndex: origin.sourceMessageIndex } : {}),
          editable: !frozen && !excluded && !sourceUnavailable,
          metadata:excluded||edits&&!metadataFloors.has(memory?.floorId)?null:metadataFor(memory,floor),
          raw: excluded || (edits && !summaryTargets.has(floor.id)) ? [] : rawFor(floor,memory,sanitizerOptions()),evidence:excluded||edits&&!evidenceFloors.has(floor.id)?null:pickMemory(memory,delivery),
          positionCount: memory?.spatialFacts?.positions?.length ?? 0, sourceLocationReference: memory?.sourceLocationReference ?? (memory?.sourceFloorSnapshots?.some(s=>s.locationReference) ? memory.sourceFloorSnapshots.map(s=>({floorId:s.floorId,locationReference:s.locationReference??null})) : null),
          events: excluded ? [] : eventsByFloor.get(floor.id)??[],
        };
      });
    const peopleProjection=needProfiles?await projectPeople(peopleRead,peopleState):{
      people:needPeople?(memoryRuntime.getQianshiEditPeople?.()??[]).map(person=>({...person,ref:`R:${person.entityId}`})):[],
      peopleRevision:peopleRead.value?.revision??null,profileReadable:false,profileWritable:false,
    };
    const latestState=minimalState?{}:memoryRuntime.getState();
    const latestRevision=minimalState?currentRootRevision():latestState.rootRevision;
    if((minimalState||latestRevision!=null)&&latestRevision!==source.rootRevision)throw Error('记忆正在更新，请重新查阅当前资料。');
    const subjects=needState?(minimalState?memoryRuntime.getCurrentSubjectStates(stateIds).subjects:latestState.cseSubjects??[]):[];
    const anchor=needState?(minimalState?memoryRuntime.getManualStateAnchor():latestState.replayedCurrentState?.headFloorId??null):null;
    const placeWorkspace=placeRead.status==='fulfilled'?placeRead.value:null;
    const places=projectPlaces(ps.places??[],placeWorkspace?.data);
    check();
    const snapshot=structuredClone({
      identity: { chatId: source.root.chatId, narrativeGeneration: source.root.narrativeGeneration, rootRevision: source.rootRevision,
        peopleRevision:peopleProjection.peopleRevision,placeRevision:placeRead.status==='fulfilled'?(placeWorkspace?.revision??ps.placeWorkspaceRevision??null):null },
      ...peopleProjection,
      hostLocators: new Map(rows.map(row => [row.floorId, floorById.get(row.floorId).hostLocator])),
      rows, factEntities, participantDirectory:participantDirectory.map(({entityId,displayName,aliases})=>({entityId,displayName,aliases})), events, matters: (qs.matters ?? []).map(matter=>({...matter,ref:`T:${matter.matterId}`})), places, containments: ps.containments ?? [], userPosition: ps.userPosition ?? null,
      currentState: subjects, cseAnchorFloorId: anchor, stateHistory: edits?[]:source.stateDeltas??[], placeReadable:needPlaces&&placeRead.status==='fulfilled'&&ps.status!=='error', placeWritable: needPlaces&&typeof memoryRuntime.movePlace === 'function'&&placeRead.status==='fulfilled'&&ps.status!=='error',
    });
    for(const module of modules)await loadOptional(snapshot,module,wrapperIndexes);
    if (summaryTargets.size && hostSnapshot) {
      const targets = snapshot.rows.filter(row => summaryTargets.has(row.floorId));
      const host = readCurrentHost(hostSnapshot, targetIdentity());
      if (host) {
        const current = verifiedRows({ ...snapshot, rows: targets }, host, sanitizerOptions());
        for (const [index, row] of targets.entries()) row.editable = current[index].editable;
      }
    }
    return snapshot;
  }
  async function loadOptional(snapshot,module,wrapperIndexes=[]) {
    check();
    if(module==='echo'&&!snapshot.echo){
      if(!echoStore)throw Error('回声工作区未配置。');
      const source=memoryRuntime.getStorySourceSnapshot?.();
      if(!source||source.reachable.rootRevision!==snapshot.identity.rootRevision||source.reachable.root.chatId!==snapshot.identity.chatId)throw Error('回声来源暂时不可用，请重新查阅。');
      const workspace=await echoStore.read(targetIdentity(),{fresh:true});
      check();
      const current=memoryRuntime.getStorySourceSnapshot?.(),host=readCurrentHost(hostSnapshot,targetIdentity());
      if(!host||current?.reachable.rootRevision!==source.reachable.rootRevision||current?.reachable.root.chatId!==source.reachable.root.chatId)throw Error('回声来源已变化，请重新查阅。');
      const session=createThreadEchoSession(current,host,workspace.data);
      if(!session)throw Error('回声来源尚未就绪。');
      snapshot.echo={available:true,...workspace,rows:session.sourceRows()};
      echoSessions.set(snapshot,session);echoCoverage.set(snapshot,new Set());
    }
    if(module==='wrappers'){
      try{
        snapshot.wrappers??=await readWrapperSource(settings,hostSnapshot,[],targetIdentity());
        if(snapshot.wrappers.available)await prepareWrapperSamples(snapshot.wrappers,wrapperIndexes);
      }catch{snapshot.wrappers={available:false};}
    }
    if(module==='prequel'&&!snapshot.prequel){
      try{
        if(!recallRuntime?.getPrequel||!recallRuntime?.savePrequel)throw Error('前情接口不可用');
        const current=recallRuntime.getPrequel();
        if(!current.hostChatId)throw Error('当前聊天不可用');
        snapshot.prequel={...current,available:true,fingerprint:await sha256(current.text)};
      } catch {snapshot.prequel={available:false};}
    }
    if(module==='time'&&!snapshot.time){
      try{
        const current=await timeRuntime?.readManualItems?.();
        if(!current||current.chatId!==snapshot.identity.chatId)throw Error('近期事项接口不可用');
        snapshot.time={...current,available:true,items:current.items.map(item=>({...item,ref:`U:${item.id}`}))};
      } catch {snapshot.time={available:false};}
    }
    check();return snapshot;
  }
  async function queryEcho(snapshot,name,args,signal) {
    await loadOptional(snapshot,'echo');check();
    if(signal?.aborted)throw signal.reason;
    if(name==='echo_scan')return scanEchoStory(snapshot,args,echoCoverage.get(snapshot));
    return readEchoLinks(snapshot,args,echoSessions.get(snapshot),()=>isCurrent()&&!signal?.aborted);
  }
  async function writeEchoBatch(snapshot,entries) {
    check();
    const source=memoryRuntime.getStorySourceSnapshot?.();
    if(!source||source.reachable.rootRevision!==snapshot.identity.rootRevision||source.reachable.root.chatId!==snapshot.identity.chatId)throw Error('回声来源已变化，请重新查阅。');
    const host=readCurrentHost(hostSnapshot,targetIdentity());
    if(!host)throw Error('宿主聊天已变化。');
    const session=createThreadEchoSession(source,host,snapshot.echo.data);
    if(!session)throw Error('回声来源尚未就绪。');
    const fresh={...snapshot,echo:{...snapshot.echo,rows:session.sourceRows()}};
    const data=applyEchoChanges(fresh,entries);
    const saved=await echoStore.put(targetIdentity(),data,snapshot.echo.revision);
    return {applied:entries.map(entry=>({id:entry.ids[0],revision:saved.revision})),failed:[]};
  }
  async function queryEvidence(snapshot,name,args) {
    check();
    const host = readCurrentHost(hostSnapshot, targetIdentity());
    const options = sanitizerOptions();
    if (name === 'search') {
      const rows = verifiedRows(snapshot, host, options).filter(row => !row.excluded && !row.sourceUnavailable);
      return search({ ...snapshot, rows }, args);
    }
    const result = name === 'recall_receipt' ? await readHistoricalRecall(snapshot, host, args, options)
      : floorEvidence(snapshot, host, name, args, options);
    if(name==='recall_receipt'&&host)readCurrentHost(hostSnapshot,targetIdentity());
    check();
    return result;
  }
  async function previewSelected(scope, entries) {
    check();
    return memoryRuntime.previewTextReplacement({ scope, find: '千语选择', replace: '已复核的局部修改', selection: entries });
  }
  async function applySelected(plan) {
    check();
    return memoryRuntime.applyTextReplacement(plan);
  }
  async function writeProfile(entry) {
    check();
    if (!peopleRuntime || !peopleStore || !identity) throw Error('人物资料写入未配置');
    const target = typeof identity === 'function' ? identity() : identity;
    const current = await peopleStore.read(target), before = memoryRuntime.getQianshiEditPeople().find(person => person.entityId === entry.entityId);
    if (before?.name !== entry.before) throw Error('人物姓名已变化');
    const original = current.data?.profilesByEntityId?.[entry.entityId] ?? null;
    check();
    await peopleRuntime.saveProfile(entry.entityId, { name: entry.after }, { manualFields: ['name'], original });
    const saved = await peopleStore.read(target);
    if (saved.data?.profilesByEntityId?.[entry.entityId]?.name !== entry.after) throw Error('人物新主名未保存');
    await memoryRuntime.refreshStatus();
    for (let attempt = 0; memoryRuntime.getActivityState?.().busy && attempt < 30; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    return { status: 'saved', revision: [current.revision, saved.revision] };
  }
  async function writePlace(entry) {
    check();
    const before = memoryRuntime.getQianchuangSnapshot().places.find(p=>p.entityId===entry.entityId);
    if (!before || (before.parentEntityId??null)!==entry.beforeId) throw Error('地点归属已变化');
    await memoryRuntime.movePlace(entry.entityId,entry.afterId,memoryRuntime.getPlaceEditContext(entry.entityId));
    return {status:'saved'};
  }
  const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  function previewPlaceMerge(snapshot, input) {
    check();
    const source = snapshot.places.find(p=>p.ref===input.ref), target = snapshot.places.find(p=>p.ref===input.targetRef);
    if (!source || !target || typeof memoryRuntime.previewPlaceMerge !== 'function') throw Error('请选择有效的地点合并双方');
    const selectedIds = (input.fields?.childRefs ?? []).map(ref=>snapshot.places.find(p=>p.ref===ref)?.entityId);
    if (selectedIds.some(id=>!id)) throw Error('所选子地点不可用');
    const plan = memoryRuntime.previewPlaceMerge(source.entityId,target.entityId,memoryRuntime.getPlaceEditContext(source.entityId),selectedIds);
    const witness = { conflicts:plan.conflicts, transfers:plan.transfers, selectedIds:plan.selectedIds };
    return { ...witness, suggestions:plan.suggestions, witness };
  }
  async function writeState(snapshot, entries) {
    check();
    const entityId=entries[0].data.entityId, {original,edits,expected}=stateGroup(snapshot,entries);
    await memoryRuntime.correctSubjectState(entityId,{expectedChatId:snapshot.identity.chatId,expectedRootRevision:snapshot.identity.rootRevision,anchorFloorId:snapshot.cseAnchorFloorId,original,...edits});
    return {entityId,expected};
  }
  function memoryMetadataPayload(snapshot,entries) {
    const row=snapshot.rows.find(row=>row.floorId===entries[0].data.floorId);
    if(!row?.memoryId)throw Error('所选楼记忆已失效');
    const fields=Object.assign({},...entries.map(entry=>entry.data.fields));
    const payload={...fields,expectedMemoryId:row.memoryId};
    if(Object.hasOwn(fields,'timeText'))Object.assign(payload,{originalTimeText:row.metadata.timeText,timeChanged:fields.timeText!==row.metadata.timeText});
    const directory = [...(snapshot.participantDirectory ?? [])];
    const local = directory.filter(person => row.metadata.participantNames.includes(person.displayName));
    const participantNames = fields.participantNames && selectMemoryParticipants(fields.participantNames, local, directory,
      name => ({entityId:Symbol(),displayName:name})).map(person => person.displayName);
    return { row, payload, participantNames };
  }
  async function writeMemoryMetadata(snapshot,entries) {
    check();
    const {row,payload,participantNames}=memoryMetadataPayload(snapshot,entries);
    await memoryRuntime.editMemory(row.floorId,payload);
    return {status:'saved',participantNames};
  }

  function groupEntries(entries, key) {
    const groups = new Map();
    for (const entry of entries) {
      const id = key(entry);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(entry);
    }
    return [...groups.values()];
  }
  function distributeBatchResult(groups, result, resultFor) {
    const applied = new Map(result.applied.map(item => [item.id, item]));
    const failures = new Map(result.failed.map(item => [item.id, item]));
    return {
      applied: groups.flatMap(group => applied.has(group[0].ids[0]) ? group.map(entry => ({id:entry.ids[0], ...resultFor(group,applied.get(group[0].ids[0]))})) : []),
      failed: groups.flatMap(group => failures.has(group[0].ids[0]) ? group.map(entry => ({...failures.get(group[0].ids[0]),id:entry.ids[0]})) : []),
    };
  }
  async function writeCoreBatch(snapshot, entries) {
    check();
    const groups = [...entries.filter(entry => entry.kind !== 'memory_metadata').map(entry => [entry]),
      ...groupEntries(entries.filter(entry => entry.kind === 'memory_metadata'),entry => entry.data.floorId)];
    const results = new Map();
    const changes = groups.map(group => {
      const entry = group[0], id = entry.ids[0];
      if(entry.kind === 'memory_metadata'){
        const {payload, participantNames}=memoryMetadataPayload(snapshot,group);
        results.set(id,{participantNames});
        for(const item of group)item.readbackResult={participantNames};
        return {...entry,id,metadata:payload};
      }
      if(entry.kind==='todo_create')entry.createdEventId??=newIdentityUuid();
      const floorId=entry.floorId??(entry.kind==='evidence_record'?entry.data.floorId:null);
      const memoryId=floorId?snapshot.rows.find(row=>row.floorId===floorId)?.memoryId:entry.memoryId;
      return {...entry,id,memoryId};
    });
    const result = await memoryRuntime.applyCoreChanges(changes, {expectedRootRevision:snapshot.identity.rootRevision});
    return distributeBatchResult(groups,result,(group,item)=>{
      const {id,...details}=item;
      return {...details,...results.get(group[0].ids[0])};
    });
  }
  async function writeStateBatch(snapshot, entries) {
    check();
    if (entries.some(entry => entry.data.moveTo)) {
      const groups = stateCorrections(snapshot, entries);
      const changes = groups.map(({entityId, original, edits}) => ({id:entityId, subjectEntityId:entityId, original, ...edits}));
      const result = await memoryRuntime.correctSubjectStates(changes, {atomic:true, expectedChatId:snapshot.identity.chatId,
        expectedRootRevision:snapshot.identity.rootRevision, anchorFloorId:snapshot.cseAnchorFloorId});
      if (result.failed.length || result.applied.length !== groups.length) throw Error('状态归属变更未完整保存');
      const targets = groups.map(({entityId, expected}) => ({entityId, expected}));
      return {applied:entries.map(entry => ({id:entry.ids[0], targets})), failed:[]};
    }
    const groups=groupEntries(entries,entry=>entry.data.entityId), results=new Map();
    const changes=groups.map(group=>{
      const first=group[0],entityId=first.data.entityId,{original,edits,expected}=stateGroup(snapshot,group);
      results.set(first.ids[0],{entityId,expected});
      return {id:first.ids[0],subjectEntityId:entityId,original,...edits};
    });
    const result=await memoryRuntime.correctSubjectStates(changes,{expectedChatId:snapshot.identity.chatId,expectedRootRevision:snapshot.identity.rootRevision,anchorFloorId:snapshot.cseAnchorFloorId});
    return distributeBatchResult(groups,result,group=>results.get(group[0].ids[0]));
  }
  async function writeTimeBatch(snapshot,entries){
    check();
    const time=snapshot.time;
    const changes=entries.map(entry=>{
      const id=entry.ids[0];
      if(entry.kind==='time_create'){
        entry.createdItemId??=`time-${newIdentityUuid()}`;
        return {id,itemId:entry.createdItemId,fields:entry.data.fields};
      }
      const item=time.items.find(item=>item.id===entry.data.itemId);
      return {id,edit:{itemId:item.id,fields:entry.data.fields,observationKey:item.observationKey}};
    });
    return timeRuntime.applyManualChanges(changes,{chatId:time.chatId,epoch:time.epoch,revision:time.revision,rootRevision:snapshot.identity.rootRevision});
  }

  async function writeTimeDeletions(snapshot,entries) {
    check();
    const time=snapshot.time;
    const items=entries.map(entry=>{
      const item=time.items.find(item=>item.id===entry.data.itemId);
      return {itemId:item.id,observationKey:item.observationKey};
    });
    await timeRuntime.deleteItems(items,{chatId:time.chatId,epoch:time.epoch,revision:time.revision});
    return {status:'saved',deletedIds:items.map(item=>item.itemId)};
  }
  async function writePeopleBatch(snapshot,entries){
    check();
    const changes=[],failed=[];
    for(const entry of entries){
      const id=entry.ids[0];
      try{
        if(entry.kind==='profile_name'){
          if(snapshot.people.find(p=>p.entityId===entry.entityId)?.name!==entry.before)throw Error('人物主名已变化');
          changes.push({id,kind:entry.kind,entityId:entry.entityId,fields:{name:entry.after}});
        }else{
          if(!witnessMatches(snapshot,entry))throw Error(`${entry.label} 的资料已变化，请重新核对`);
          changes.push({id,kind:entry.kind,...entry.data});
        }
      }catch(error){failed.push({id,message:error.message});}
    }
    if(!changes.length)return {applied:[],failed};
    const result=await peopleRuntime.applyManualChanges(changes,{
      expectedRevision:snapshot.identity.peopleRevision,expectedRootRevision:snapshot.identity.rootRevision,
    });
    check();
    return {...result,failed:[...failed,...result.failed]};
  }
  async function writePlaceBatch(snapshot,entries){
    check();
    const byId=new Map(entries.map(entry=>[entry.ids[0],entry]));
    const changes=entries.map(entry=>{
      const id=entry.ids[0];
      if(entry.kind==='place_create')entry.createdEntityId??=newIdentityUuid();
      return entry.kind==='place_parent'?{id,kind:entry.kind,entityId:entry.entityId,fields:{parentEntityId:entry.afterId}}
        :{id,kind:entry.kind,...entry.data,...(entry.createdEntityId?{createdEntityId:entry.createdEntityId}:{})};
    });
    return memoryRuntime.applyPlaceChanges(changes,{expectedRevision:snapshot.identity.placeRevision,expectedRootRevision:snapshot.identity.rootRevision,
      validateChange(change,places,workspace){
        const entry=byId.get(change.id),current={places:projectPlaces(places,workspace)};
        if(entry.kind==='place_parent'){
          const row=current.places.find(place=>place.entityId===entry.entityId);
          if(!row||(row.parentEntityId??null)!==entry.beforeId||entry.afterId&&!current.places.some(place=>place.entityId===entry.afterId)
            ||entry.beforeId&&placePath(current,entry.beforeId)!==entry.before||entry.afterId&&placePath(current,entry.afterId)!==entry.after)throw Error('地点归属已变化，请重新核对');
        }else if(!witnessMatches(current,entry))throw Error(`${entry.label} 的资料已变化，请重新核对`);
      }});
  }
  async function writeTimeUpdates(snapshot,entries){
    check();
    const time=snapshot.time;
    const edits=entries.map(entry=>{
      const item=time.items.find(item=>item.id===entry.data.itemId);
      return {itemId:item.id,fields:entry.data.fields,observationKey:item.observationKey};
    });
    await timeRuntime.replaceItems(edits,{chatId:time.chatId,epoch:time.epoch,revision:time.revision});
    return {status:'saved'};
  }
  async function writeDomain(snapshot, entry) {
    check();
    const {kind,data}=entry;
    if (!witnessMatches(snapshot,entry)) throw Error(`${entry.label} 的资料已变化，请重新核对`);
    const target = typeof identity==='function'?identity():identity;
    const fields=data.fields;
    if(kind==='wrapper_update'){
      const fresh=await readWrapperSource(settings,hostSnapshot,data.delta.messageIndexes,targetIdentity());
      check();
      if(!equal(wrapperWitness({wrappers:fresh},entry),entry.base))throw Error('共享规则或所选原文已变化，请重新核对');
      await settings.updateWrappers(data.after,{expected:entry.base.rules,observeSaveFailure:true});
      return {status:'saved'};
    }
    if(kind==='people_selection'||kind==='people_order'||kind==='people_avatar_remove'){
      const expected={expectedRevision:snapshot.identity.peopleRevision};
      if(kind==='people_selection')await peopleRuntime.setSelectedEntityIds(data.ids,expected);
      else if(kind==='people_order')await peopleRuntime.setPersonOrderEntityIds(data.ids,expected);
      else await peopleRuntime.saveAvatar(data.entityId,null,expected);
      return {status:'saved'};
    }
    if(kind==='place_attach_children'){await memoryRuntime.savePlace(data.entityId,{},memoryRuntime.getPlaceEditContext(data.entityId),{childIds:data.childIds,requireCurrent:true});return {status:'saved'};}
    if(kind==='prequel_edit'){
      const previous=snapshot.prequel;
      const value=applyPrequel(previous.text,data),expected=value.trim()?value:'';
      await recallRuntime.savePrequel(expected,{expectedHostChatId:previous.hostChatId,expectedText:previous.text});
      return {status:'saved',expected};
    }
    if(kind.startsWith('time_')){
      const time=snapshot.time, expected={chatId:time.chatId,epoch:time.epoch,revision:time.revision};
      if(kind==='time_create'){
        const result=await timeRuntime.createItem(fields,expected);
        return {status:'saved',createdItemId:result.createdItemId};
      }
      const item=time.items.find(item=>item.id===data.itemId);
      if(kind==='time_delete')await timeRuntime.deleteItems([{itemId:item.id,observationKey:item.observationKey}],expected);
      else await timeRuntime.replaceItems([{itemId:item.id,fields,observationKey:item.observationKey}],expected);
      return {status:'saved'};
    }
    if(kind==='people_create'){
      return peopleRuntime.createPerson(data.name, { expectedChatId:snapshot.identity.chatId,
        expectedRevision:snapshot.identity.peopleRevision, expectedRootRevision:snapshot.identity.rootRevision });
    }
    if(kind==='profile_update'){
      if (snapshot.people.find(row => row.entityId === data.entityId)?.specialRole === 'user') {
        const result = await writePeopleBatch(snapshot, [entry]);
        if (result.failed.length) throw Error(result.failed[0].message);
        return { status: 'saved' };
      }
      const original=(await peopleStore.read(target)).data?.profilesByEntityId?.[data.entityId]??null;
      check();await peopleRuntime.saveProfile(data.entityId,fields,{manualFields:Object.keys(fields),original,expectedRevision:snapshot.identity.peopleRevision});
      return {status:'saved'};
    }
    if(kind==='people_merge'){
      await peopleRuntime.mergePeople(data.entityId,data.targetId,data.profileSource,{expectedRevision:snapshot.identity.peopleRevision});
      return {status:'saved'};
    }
    if(kind==='people_delete'){
      await peopleRuntime.deletePerson(data.entityId,{expectedRevision:snapshot.identity.peopleRevision});
      return {status:'saved'};
    }
    if(kind==='place_create'){
      return memoryRuntime.createPlace(fields,memoryRuntime.getPlaceEditContext(null),{requireCurrent:true});
    }
    if(kind==='place_update'){
      await memoryRuntime.savePlace(data.entityId,fields,memoryRuntime.getPlaceEditContext(data.entityId),{requireCurrent:true});return {status:'saved'};
    }
    if(kind==='place_delete'){
      await memoryRuntime.savePlace(data.entityId,{},memoryRuntime.getPlaceEditContext(data.entityId),{remove:true,requireCurrent:true});return {status:'saved'};
    }
    if(kind==='place_merge'){
      const preview=memoryRuntime.previewPlaceMerge(data.entityId,data.targetId,memoryRuntime.getPlaceEditContext(data.entityId),data.selectedIds);
      if(!equal({conflicts:preview.conflicts,transfers:preview.transfers,selectedIds:preview.selectedIds},data.native))throw Error('地点合并影响已变化，请重新预览');
      await memoryRuntime.mergePlaces(preview,data.resolutions);return {status:'saved'};
    }
    if(kind==='todo_create')return memoryRuntime.createQianshiTodo(fields,{expectedRootRevision:snapshot.identity.rootRevision,expectedFloorId:entry.base});
    if(kind==='matter_status'||kind==='matter_following'){
      const current=snapshot.matters.find(m=>m.matterId===data.matterId);
      return kind==='matter_status'?memoryRuntime.setQianshiMatterStatus({matterId:data.matterId,status:data.value,expectedStatus:current.status,expectedManualStatus:current.manualStatusOverride??null}):memoryRuntime.setQianshiMatterFollowing({matterId:data.matterId,following:data.value,expectedFollowing:current.following});
    }
    const current=snapshot.events.find(e=>e.id===data.eventId);
    const expected={memoryId:current.sourceFloorMemoryId,title:current.title,description:current.description,object:current.object,status:current.status,actionStatus:current.actionStatus??current.status,storyTime:current.storyTime??null,scheduledTime:current.scheduledTime??null,people:current.people};
    if(kind==='event_delete')return memoryRuntime.deleteQianshiEvent({eventId:data.eventId,expected});
    if(kind==='event_update')return memoryRuntime.editQianshiEventText({eventId:data.eventId,expected,title:current.title,description:current.description,object:current.object,...fields});
    throw Error('未知模块保存操作');
  }
  return { read, queryEvidence, queryEcho, writeEchoBatch, previewSelected, applySelected, writeProfile, writePlace, previewPlaceMerge, writeDomain, writeState, writeMemoryMetadata, writeTimeDeletions, ...(typeof peopleRuntime?.applyManualChanges==='function'?{writePeopleBatch}:{}), ...(typeof timeRuntime?.replaceItems==='function'?{writeTimeUpdates}:{}), ...(typeof memoryRuntime.applyPlaceChanges==='function'?{writePlaceBatch}:{}), ...(typeof memoryRuntime.applyCoreChanges==='function'?{writeCoreBatch}:{}), ...(typeof memoryRuntime.correctSubjectStates==='function'?{writeStateBatch}:{}), ...(typeof timeRuntime?.applyManualChanges==='function'?{writeTimeBatch}:{}), loadOptional };

}

function factDirectory(source,runtime){
  const authoritative=typeof runtime.getFactEditEntities==='function',canonical=runtime.getFactEditEntities?.()??[];
  const memberMap=new Map(canonical.flatMap(entity=>(entity.memberEntityIds??[entity.entityId]).map(id=>[id,entity])));
  const prefix=type=>['person','group'].includes(type)?'R:':type==='place'?'L:':'X:';
  const entities=source.entities??[],ids=new Set(entities.map(entity=>entity.id));
  return [...new Map([...entities.map(entity=>{
    const current=memberMap.get(entity.id), type=entity.entityType;
    return [entity.id,{entityId:entity.id,ref:prefix(type)+entity.id,displayName:current?.displayName??entity.displayName,
      aliases:current?.aliases??(entity.aliases??[]).map(alias=>alias.name),entityType:type,...(current&&current.entityId!==entity.id?{canonicalRef:prefix(type)+current.entityId,canonicalEntityId:current.entityId}:{}),selectable:authoritative?current?.entityId===entity.id:entity.recordStatus==='active'&&entity.status!=='merged'&&entity.status!=='invalidated'}];
  }),...canonical.filter(entity=>ids.has(entity.entityId)).map(entity=>[entity.entityId,{entityId:entity.entityId,ref:prefix(entity.entityType)+entity.entityId,
    displayName:entity.displayName,aliases:entity.aliases,entityType:entity.entityType,selectable:true}])]).values()];
}
const wordMatch = (text, terms) => terms.some(word => String(text ?? '').toLowerCase().includes(word.toLowerCase()));
function page(rows, cursor = 0, limit = 12) {
  const start = Math.max(0, Number(cursor) || 0), size = Math.max(1, Math.min(40, Number(limit) || 12));
  return { entries: rows.slice(start, start + size), total: rows.length, next: start + size < rows.length ? start + size : null };
}
function excerpt(text, terms) {
  if (typeof text !== 'string') return null;
  const positions = terms.map(term => text.toLowerCase().indexOf(term.toLowerCase())).filter(i => i >= 0);
  if (!positions.length) return null;
  const position = Math.min(...positions);
  return text.slice(Math.max(0, position - 80), Math.min(text.length, position + 160));
}
function search(snapshot, args) {
  const terms = (args.terms ?? []).filter(term => typeof term === 'string' && term.trim());
  if (!terms.length) throw Error('请提供搜索词');
  const rows = snapshot.rows.flatMap(row => {
    const facts = searchableFacts(snapshot,row,args.recordTypes??FACT_TYPES);
    const sources = args.recordTypes?.length ? facts : [
      { field: 'summary', text: row.summary?.text }, ...row.raw.map(x => ({ field: x.role, text: x.text })),
      ...row.events.flatMap(event => ['title', 'description', 'object'].map(field => ({ field: `${event.ref}.${field}`, text: event[field] }))),
      ...facts,
    ];
    const matches = sources.map(x => ({ field: x.field, ...(x.itemId?{itemId:x.itemId}:{}), excerpt: excerpt(x.text, terms) })).filter(x => x.excerpt);
    return matches.length ? [{ ref: row.ref, messageIndex: row.messageIndex, matches }] : [];
  });
  return page(rows, args.cursor, args.limit);
}
function personState(snapshot, args) {
  const ids = snapshot.people.filter(person => (args.refs ?? []).includes(person.ref)).map(person => person.entityId);
  if (!ids.length) throw Error('请先定位人物');
  const involves = value => ids.some(id => JSON.stringify(value).includes(id));
  const current = snapshot.currentState.filter(state => ids.includes(state.subjectEntityId)).map(subject=>({ ...subject, editable:!!snapshot.cseAnchorFloorId, ...Object.fromEntries(['core','adaptive','situational'].map(category=>[category,(subject[category]??[]).map(item=>({...item,sourceMessageIndex:snapshot.rows.find(row=>row.floorId===item.sourceFloorId)?.messageIndex??null}))])) }));
  const changes = snapshot.stateHistory.flatMap(delta => {
    const subjects = (delta.subjectSnapshots ?? []).filter(subject => ids.includes(subject.subjectEntityId));
    if (!subjects.length) return [];
    const row = snapshot.rows.find(r => r.floorId === delta.floorId);
    return [{ ref: row?.ref, messageIndex: row?.messageIndex, subjects: args.details ? subjects : subjects.map(({ subjectEntityId, changeSummary }) => ({ subjectEntityId, changeSummary })),
      ...(args.details ? { fixedChanges: (delta.fixedChanges ?? []).filter(involves) } : {}) }];
  });
  const related = snapshot.rows.flatMap(row => {
    const transfers = (row.evidence?.transfers ?? []).filter(involves), privateCognition = (row.evidence?.privateCognition ?? []).filter(involves);
    if (!transfers.length && !privateCognition.length) return [];
    return [{ ref: row.ref, messageIndex: row.messageIndex, ...(args.details ? { transfers, privateCognition } : { transferCount: transfers.length, cognitionCount: privateCognition.length }) }];
  });
  const limit = args.details ? Math.min(4, Number(args.limit) || 4) : args.limit;
  return { current, anchorMessageIndex:snapshot.rows.find(row=>row.floorId===snapshot.cseAnchorFloorId)?.messageIndex??null, history: page(changes, args.cursor, limit), information: page(related, args.cursor, limit) };
}
function places(snapshot, args) {
  const terms = args.terms ?? [];
  const result = page(snapshot.places.filter(place => !terms.length || wordMatch(JSON.stringify(place), terms)), args.cursor, args.limit);
  const ids = new Set(result.entries.map(place => place.entityId ?? place.id));
  for (const id of ids) {
    const parent = snapshot.places.find(place => place.entityId === id)?.parentEntityId;
    if (parent) ids.add(parent);
  }
  const compact = result.entries.map(({features,relations,...place})=>({...place,path:placePath(snapshot,place.entityId),features:(features??[]).map(({text,manual})=>({text,manual:!!manual})),relations:(relations??[]).map(({text,manual})=>({text,manual:!!manual}))}));
  return { places: {...result,entries:compact}, containments: snapshot.containments.filter(c => ids.has(c.placeEntityId)),
    parents: snapshot.places.filter(place => ids.has(place.entityId)).map(({ entityId, displayName, parentEntityId }) => ({ entityId, displayName, parentEntityId })), userPosition: snapshot.userPosition };
}
export function readTools(snapshot, name, args = {}) {
  const terms = args.terms ?? [];
  switch (name) {
    case 'list_floors':
    case 'read_floor': return floorEvidence(snapshot, null, name, args);
    case 'search': return search(snapshot, args);
    case 'people': return page(snapshot.people.filter(person => !terms.length || wordMatch([person.name, ...person.aliases].join(' '), terms)).map(({profile,avatarBinding,...person})=>({...person,hasProfile:!!profile})), args.cursor, args.limit);
    case 'prequel': {
      if(!snapshot.prequel?.available)throw Error('前情暂不可读取');
      const start=Math.max(0,args.cursor??0),size=Math.max(500,Math.min(8000,args.limit??4000)),text=snapshot.prequel.text;
      return {text:text.slice(start,start+size),total:text.length,next:start+size<text.length?start+size:null};
    }
    case 'time_items': {
      if(!snapshot.time?.available)throw Error('时间推演未开启或近期事项暂不可读取');
      return page(snapshot.time.items.filter(item=>!terms.length||wordMatch([item.label,item.observation,item.subjectName].join(' '),terms)).map(item=>({ref:item.ref,subjectRef:`R:${item.subjectEntityId}`,type:item.type,status:item.status,stopped:snapshot.time.stoppedIds.includes(item.id),label:item.label,detail:displayTime(snapshot,{...item,projection:item.projectionCurrent?item.projection:null}),projectionCurrent:item.projectionCurrent,linkedMatterRef:item.qianshiRef?.matterId&&!isSyntheticMatterId(item.qianshiRef.matterId)&&(snapshot.matters??[]).some(matter=>isRealMatter(matter)&&matter.matterId===item.qianshiRef.matterId)?`T:${item.qianshiRef.matterId}`:null})),args.cursor,args.limit);
    }
    case 'person_profile': if(snapshot.profileReadable===false)throw Error('人物档案暂时无法读取');return page(snapshot.people.filter(person => (args.refs??[]).includes(person.ref)).map(({avatarBinding,...person})=>person),args.cursor,args.limit);
    case 'person_state': return personState(snapshot, args);
    case 'events': {
      const events=page(snapshot.events.filter(event=>!terms.length||wordMatch(JSON.stringify(event),terms)),args.cursor,args.limit);
      return {events:{...events,entries:events.entries.map(event=>eventForTool(snapshot,event))},
        matters:page(snapshot.matters.filter(isRealMatter).filter(matter=>!terms.length||wordMatch(JSON.stringify(matter),terms)),args.cursor,args.limit)};
    }
    case 'places': if(snapshot.placeReadable===false)throw Error('地点资料暂时无法读取');return places(snapshot, args);
    case 'place_detail': {
      if(snapshot.placeReadable===false)throw Error('地点资料暂时无法读取');
      const wanted = snapshot.places.filter(place => (args.refs ?? []).includes(place.ref)), ids = wanted.map(place => place.entityId ?? place.id);
      return { places: wanted, containments: snapshot.containments.filter(c => ids.some(id => JSON.stringify(c).includes(id))),
        sources: page(snapshot.rows.filter(row => ids.some(id => JSON.stringify({ locations: row.evidence?.locations, spatialFacts: row.evidence?.spatialFacts }).includes(id)))
          .map(row => ({ ref: row.ref, messageIndex: row.messageIndex, summary: row.summary, locations: row.evidence?.locations, spatialFacts: row.evidence?.spatialFacts })), args.cursor, args.limit) };
    }
    default: throw Error('未知调查工具');
  }
}
