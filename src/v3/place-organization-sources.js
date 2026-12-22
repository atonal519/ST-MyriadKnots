import { projectEffectiveText } from './effective-memory.js';
import { projectVectorSources } from './vector-source.js';
import { storedSourceUserInput } from './user-input-source.js';
import { memorySourceFloorIds } from './memory-schema.js';
import { isGenericPlaceAlias, placeSourceLocationReference } from './spatial-domain.js';
import { indexQianchuangWorldInfo, scenePlaceLabel, scenePlaceLabels } from '../place-worldbook-material.js';
import { cseWorldInfoKeyMatches, replaceCseSourceMacros } from '../cse-source-selection.js';


export async function collectMissingPlaceSources({ entities, entityKeys, bodySources, floors, memoriesByFloor }) {
  const covered = new Set(bodySources.flatMap(source => source.placeKeys ?? []));
  const places = entities.filter(entity => entity.entityType === 'place' && entityKeys.has(entity.id));
  const needed = new Set(places.filter(entity => !covered.has(entityKeys.get(entity.id)) && entity.firstSeenFloorId).map(entity => entity.firstSeenFloorId));
  if (!needed.size) return [];
  const memories = [...new Map([...needed].flatMap(floorId => { const memory = memoriesByFloor.get(floorId); return memory ? [[memory.id, memory]] : []; })).values()];
  const { rawSources } = await projectVectorSources(memories, floors, { includeSummaries: false });
  const seen = new Set();
  return rawSources.flatMap(source => {
    if (!needed.has(source.floorId) || seen.has(source.floorId)) return [];
    seen.add(source.floorId);
    return [{ floorId: source.floorId, memoryId: source.floorMemoryId, sourceType: 'assistant', rawFingerprint: source.floorMemoryId,
      canonicalContent: source.canonicalContent, requiresExactQuote: true,
      placeKeys: places.filter(entity => entity.firstSeenFloorId === source.floorId).map(entity => entityKeys.get(entity.id)) }];
  });
}

function paragraphContext(content, names, quotes, surroundings = 88) {
  const paragraphs=[];let start=0;
  for(const match of content.matchAll(/\n[ \t]*\n/gu)){
    if(match.index>start)paragraphs.push({start,end:match.index});
    start=match.index+match[0].length;
  }
  if(start<content.length)paragraphs.push({start,end:content.length});
  // 展开定位词或已存原句附近的连续文字；同一地点名的后续命中只取邻近句。
  // 各条已存证据仍保留，长段落按原文句界截取。
  const occurrences=[...names.flatMap(name=>{
    const matches=content.matchAll(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&'),'giu'));
    return [...matches].slice(0, 2).map((match,index)=>({start:match.index,end:match.index+match[0].length,repeat:index>0}));
  }),...quotes.flatMap(quote=>{
    const at=content.indexOf(quote);
    return at<0?[]:[{start:at,end:at+quote.length}];
  })];
  const selected=occurrences.flatMap(range=>{
    const first=paragraphs.findIndex(paragraph=>range.start<paragraph.end);
    const last=paragraphs.findLastIndex(paragraph=>paragraph.start<range.end);
    if(first<0||last<0)return [];
    const distance=range.repeat?surroundings/2:surroundings;
    const start=Math.max(paragraphs[Math.max(0,first-1)].start,range.start-distance);
    const end=Math.min(paragraphs[Math.min(paragraphs.length-1,last+1)].end,range.end+distance);
    const left=content.slice(start,range.start),right=content.slice(range.end,end);
    const nextBoundary=left.search(/[。！？!?；;\n]/u),previousBoundary=right.search(/[。！？!?；;\n][^。！？!?；;\n]*$/u);
    return [{start:start>paragraphs[Math.max(0,first-1)].start&&nextBoundary>=0?start+nextBoundary+1
      :/[\uDC00-\uDFFF]/u.test(content[start]??'')?start-1:start,
      end:end<paragraphs[Math.min(paragraphs.length-1,last+1)].end&&previousBoundary>=0?range.end+previousBoundary+1
        :/[\uDC00-\uDFFF]/u.test(content[end]??'')?end+1:end}];
  }).sort((a,b)=>a.start-b.start);
  const ranges=[];
  for(const range of selected){
    const previous=ranges.at(-1);
    if(previous&&range.start<=previous.end)previous.end=Math.max(previous.end,range.end);
    else ranges.push(range);
  }
  return ranges.map(({start,end})=>({content:content.slice(start,end),offset:start}));
}

export function supplementPlaceWorldbookSources(sources, places, saved) {
  const result = [], seen = new Set();
  const names = place => [place.displayName, ...(place.aliases ?? [])]
    .filter(name => typeof name === 'string' && name.length >= 2 && !isGenericPlaceAlias(name));
  let remaining = 12000;
  // Give each unresolved identity a chance to contribute a few local passages.
  // A source entry can describe many locations, so only send the matching context.
  for (const place of places) {
    const labels = names(place), matches = [];
    if (!labels.length) continue;
    for (const source of sources) {
      if (!labels.some(name => source.content.toLocaleLowerCase().includes(name.toLocaleLowerCase()))) continue;
      for (const range of paragraphContext(source.content, labels, [])) {
        if (range.content.length > 700 || !labels.some(name => range.content.toLocaleLowerCase().includes(name.toLocaleLowerCase()))) continue;
        const key = JSON.stringify([source.locator, source.fingerprint, range.content]);
        if (seen.has(key) || saved.some(row => row.locator === source.locator && row.fingerprint === source.fingerprint && row.content.includes(range.content))) continue;
        matches.push({ source, content: range.content, key });
      }
    }
    // Different entries can supply different parent chains. Prefer diversity of
    // entry before secondary mentions from the same one.
    const firstBySource = new Map();
    for (const match of matches) if (!firstBySource.has(match.source.locator)) firstBySource.set(match.source.locator, match);
    for (const { source, content, key } of [...new Set([...firstBySource.values(), ...matches])].slice(0, 4)) {
      if (content.length > remaining) continue;
      seen.add(key); remaining -= content.length;
      result.push({ ...source, content });
    }
  }
  return [...saved, ...result].map((source, index) => ({ ...source, sourceKey: `worldbook-${index + 1}` }));
}

function placePlainTextParts(content) {
  const parts = [];
  const script = /<[%％][\s\S]*?(?:[%％]>|$)|<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/giu;
  let start = 0;
  for (const match of content.matchAll(script)) {
    if (match.index > start) parts.push(content.slice(start, match.index));
    start = match.index + match[0].length;
  }
  if (start < content.length) parts.push(content.slice(start));
  return parts;
}

// The active floor needs address and physical evidence, not every constant entry.
// Keep the original excerpt and source fingerprint together for later citation.
export function selectScenePlaceWorldbookSources({ candidates = [], sources = [], macros = {}, texts = [], locationReferences = [], places = [], priorityPlaceIds = [] }) {
  const tags = scenePlaceLabels(locationReferences);
  const tagText = tags.map(scenePlaceLabel);
  const tagComponents = locationReferences.map(value => String(value).split(/[·・:：/／]/u).map(part => part.trim()).filter(Boolean));
  const weakTagLabels = new Set(tagComponents.flatMap(parts => parts.slice(1, -1)).map(scenePlaceLabel));
  const strongTagLabels = new Set(tags.map(scenePlaceLabel).filter(name => !weakTagLabels.has(name)));
  const body = texts.join('\n'), bodyFolded = scenePlaceLabel(body);
  const placeNames = place => [place.displayName, ...(place.aliases ?? [])].filter(name => typeof name === 'string' && name.length >= 2);
  const byId = new Map(places.map(place => [place.entityId, place]));
  const active = new Set(priorityPlaceIds);
  const selectedLabels = new Set(tags);
  for (const place of places) {
    const labels = placeNames(place);
    if (labels.some(name => tagText.includes(scenePlaceLabel(name)) || !isGenericPlaceAlias(name) && bodyFolded.includes(scenePlaceLabel(name)))) active.add(place.entityId);
  }
  // Related labels, their actual parents and all homonymous branches remain available.
  const activeNames = new Set([...active].flatMap(id => placeNames(byId.get(id) ?? {})));
  for (const place of places) if (placeNames(place).some(name => activeNames.has(name))) active.add(place.entityId);
  for (const id of active) {
    const place = byId.get(id);
    if (!place) continue;
    placeNames(place).forEach(name => selectedLabels.add(name));
    if (place.parentEntityId) active.add(place.parentEntityId);
    for (const parentId of place.parentEntityIds ?? []) active.add(parentId);
  }
  const names = [...selectedLabels].filter(name => name.length >= 2);
  const labels = new Set(names.map(scenePlaceLabel));
  const scanText = [body, ...names].join('\n');
  const movement = [...body.matchAll(/(?:走进|进入|来到|抵达|回到|前往|经过|走出|离开|身处|到达|住进|返回|去往)([^。！？!?；;\n]{1,32})/gu)];
  const sourceByLocator = new Map(sources.map(source => [source.locator, source]));
  const ranked = [];
  const placeMetadata = /地图|地点|场所|区域|建筑|住所|location|map|scene|place|地理|城镇|宫殿|宫廷/iu;
  const physical = /地址|位置|坐落|位于|处于|毗邻|内有|设有|属于|隶属|包含|相邻|楼层|建筑|区域|场所|设施|布局|房间|客房|宫殿|寝室|街道|城门|地理|住所|港口|港镇|河岸|河口|客栈|学校|教室|城市|城镇|村庄|森林|山脉|国家|浴室|书桌|柜|院落|生活舱|仓库|address|location|layout|facilit|building|district|room|town|city|palace|forest|campus|house/iu;
  const personMetadata = /人物[|｜]|人物档案|角色档案|人物设定|character profile|persona/iu;
  for (const candidate of candidates) {
    const source = sourceByLocator.get(candidate.locator ?? candidate.id);
    if (!source || !source.content.trim()) continue;
    const content = source.content, metadata = [candidate.entryLabel, candidate.comment, candidate.title].filter(Boolean).join(' ');
    const plainParts = placePlainTextParts(content);
    if (!plainParts.some(part => part.trim())) continue;
    const placeEntry = placeMetadata.test(metadata);
    let keys = [];
    try { const value = JSON.parse(content); if (value && typeof value === 'object' && !Array.isArray(value)) keys = Object.keys(value); } catch {}
    const personEntry = !placeEntry && (personMetadata.test(metadata) || keys.some(key => /character_meta|basic_information|physical_appearance|psychological_profile|profiles?$|protocol|^rules?$|人物|角色|企业概况|核心领导层/iu.test(key)));
    const records = indexQianchuangWorldInfo({ candidates: [candidate], macros });
    const keyHits = (candidate.primaryKeys ?? []).filter(key => cseWorldInfoKeyMatches(scanText, key, { macros }));
    const matched = names.filter(name => plainParts.some(part => part.toLocaleLowerCase().includes(name.toLocaleLowerCase())));
    const recordHits = records.flatMap((record, index) => {
      const hits = record.names.filter(name => name.length >= 2 && (labels.has(scenePlaceLabel(name))
        || !isGenericPlaceAlias(name) && bodyFolded.includes(scenePlaceLabel(name))));
      return hits.length ? [{ record, index, hits }] : [];
    });
    const focusedKey = keyHits.some(key => labels.has(scenePlaceLabel(replaceCseSourceMacros(key, macros))));
    const sceneKey = keyHits.some(key => movement.some(match => cseWorldInfoKeyMatches(match[1], key, { macros }))
      && plainParts.some(part => cseWorldInfoKeyMatches(part, key, { macros })));
    const direct = matched.length || keyHits.length || recordHits.length;
    // A new scene without a matching catalog identity can still discover a small
    // constant location map or a structured record named in the current body.
    const discovery = candidate.constant === true && !personEntry && (placeEntry || records.some(record => record.texts.length && record.names.length));
    if (!direct && (!discovery || active.size && locationReferences.length)) continue;
    if (personEntry && !matched.length && !recordHits.length) continue;
    const anchors = new Set([...matched, ...keyHits.map(key => replaceCseSourceMacros(key, macros)).filter(key => !key.startsWith('/') && key.length >= 2)]);
    for (const { record, hits } of recordHits) {
      let current = record;
      while (current) {
        for (const name of [...current.names, ...(current.rawPath?.slice(-1) ?? [])]) if (name.length >= 2) anchors.add(name);
        // Values identify the relevant physical field even in large structured objects.
        if (current === record) for (const value of current.texts) if (value.length <= 180) anchors.add(value);
        current = current.parent === null ? null : records[current.parent];
      }
      hits.forEach(name => anchors.add(name));
    }
    if (!anchors.size && discovery) {
      for (const record of records.filter(record => record.texts.length).slice(0, 3)) {
        for (const name of [...record.names, ...(record.rawPath?.slice(-1) ?? [])]) if (name.length >= 2) anchors.add(name);
      }
    }
    const structuralNames = recordHits.flatMap(({ hits }) => hits);
    const matchingLabels = [...matched, ...structuralNames, ...keyHits.map(key => replaceCseSourceMacros(key, macros))].map(scenePlaceLabel);
    const strongTag = matchingLabels.some(name => strongTagLabels.has(name)) || [...strongTagLabels].some(name => name && scenePlaceLabel(metadata).includes(name));
    const weakTagOnly = matchingLabels.length > 0 && matchingLabels.every(name => weakTagLabels.has(name));
    const score = (strongTag ? 7 : weakTagOnly ? 0 : matched.some(name => tags.includes(name)) ? 4 : 0) + (recordHits.length ? 3 : 0) + (direct ? 2 : 0) + (placeEntry ? 1 : 0);
    const short = content.length <= 700 && !personEntry && plainParts.length === 1 && plainParts[0] === content
      && (placeEntry || recordHits.length > 0 || keyHits.length > 0 && !records.length && (focusedKey || sceneKey || physical.test(content)) || discovery);
    const ranges = short ? [{ content }] : plainParts.flatMap(part => [...anchors].flatMap(name => paragraphContext(part, [name], [], 160)));
    const pieces = [];
    for (const range of ranges) {
      const quote = range.content;
      if (!quote.trim() || quote.length > 700 || /<%|<\/?script\b/iu.test(quote) || personEntry && !physical.test(quote)) continue;
      if (!placeEntry && !recordHits.length && !physical.test(quote) && !focusedKey && !sceneKey) continue;
      if (pieces.some(piece => piece.includes(quote))) continue;
      for (let index = pieces.length - 1; index >= 0; index--) if (quote.includes(pieces[index])) pieces.splice(index, 1);
      pieces.push(quote);
    }
    if (pieces.length) ranked.push({ source, pieces, score, strongTag, weakTagOnly });
  }
  const hasSpecificTagSource = ranked.some(row => row.strongTag);
  const relevant = ranked.filter(row => !hasSpecificTagSource || !row.weakTagOnly).sort((a, b) => b.score - a.score);
  const selected = [], budget = 12000;
  let characters = 0;
  // Address diversity comes first; then retain extra independently useful evidence.
  for (let index = 0; relevant.some(row => index < row.pieces.length); index++) {
    for (const row of relevant) {
      const content = row.pieces[index];
      if (!content || characters + content.length > budget) continue;
      selected.push({ ...row.source, content }); characters += content.length;
    }
  }
  return selected.map((source, index) => ({ ...source, sourceKey: `worldbook-${index + 1}` }));
}

export async function collectPlaceOrganizationSources({entities,entityKeys,places,bodySources,contextSources=bodySources,savedSources=[],floors,memoriesByFloor,parentFacts=[],sourceFacts=parentFacts,contextPlaceKeys=null,priorityPlaceKeys=contextPlaceKeys,resolveEntityId=id=>id,effectiveMemory=null}) {
  const keysByFloor=new Map(),available=new Set(floors.map(floor=>floor.id));
  const add=(floorId,ids)=>{
    if(!available.has(floorId))return;
    const keys=keysByFloor.get(floorId)??new Set();
    for(const id of ids)if(entityKeys.has(id))keys.add(entityKeys.get(id));
    if(keys.size)keysByFloor.set(floorId,keys);
  };
  for(const entity of entities)if(entity.entityType==='place')add(entity.firstSeenFloorId,[entity.id]);
  for(const fact of sourceFacts){
    const ids=[fact.placeEntityId,fact.parentEntityId];
    for(const ref of fact.evidenceRefs??[])add(ref.floorId,ids);
    for(const ref of fact.source?[fact.source,...(fact.source.references??[])]:[])if(['body','locationReference'].includes(ref.kind))add(ref.floorId,ids);
  }
  const quoteFloorsByPlace = new Map();
  const idByKey = new Map([...entityKeys].map(([id, key]) => [key, id]));
  for (const row of bodySources) for (const key of row.placeKeys) {
    const floorIds = quoteFloorsByPlace.get(key) ?? new Set();
    floorIds.add(row.floorId); quoteFloorsByPlace.set(key, floorIds);
  }
  for (const [key, ids] of quoteFloorsByPlace) {
    const members = [...ids];
    for (const floorId of new Set([members[0], members.at(-1)])) add(floorId, [idByKey.get(key)]);
  }
  const coveredKeys=new Set([...keysByFloor.values()].flatMap(keys=>[...keys]));
  // Library identities can lack a first-seen floor. Their saved mentions still
  // locate the missing context without expanding places already covered above.
  for(const memory of new Set(memoriesByFloor.values())){
    const sourceIds=memorySourceFloorIds(memory);
    for(const item of [...(memory.locations??[]),...Object.values(memory.spatialFacts??{}).filter(Array.isArray).flat()]){
      const ids=[item.entityId,item.placeEntityId,item.parentEntityId,...(item.referencePlaceEntityIds??[])].map(resolveEntityId)
        .filter(id=>entityKeys.has(id)&&!coveredKeys.has(entityKeys.get(id)));
      if(!ids.length)continue;
      const sourceFloorIds=item.evidenceRefs?.length?item.evidenceRefs.map(ref=>ref.floorId).filter(id=>sourceIds.includes(id))
        :sourceIds.length===1?sourceIds:[];
      for(const floorId of sourceFloorIds)add(floorId,ids);
    }
  }
  const memories=[...new Map([...keysByFloor.keys()].flatMap(floorId=>{
    const memory=memoriesByFloor.get(floorId);return memory?[[memory.id,memory]]:[];
  })).values()];
  const {rawSources}=await projectVectorSources(memories,floors,{includeSummaries:false});
  const placesByKey=new Map(places.map(place=>[entityKeys.get(place.entityId),place]));
  const namesByKey=new Map([...placesByKey].map(([key,place])=>[key,[place.displayName,...(place.aliases??[])]
    .filter(name=>typeof name==='string'&&name.length>=2).map(name=>name.toLocaleLowerCase())]));
  const sourceKey = source => JSON.stringify([source.floorId, source.sourceType ?? 'assistant', source.sourceSnapshotIndex]);
  const indexSources = rows => {
    const bySource = new Map();
    for (const row of rows) {
      const key = sourceKey(row), group = bySource.get(key) ?? [];
      group.push(row);
      bySource.set(key, group);
    }
    return bySource;
  };
  const originals = indexSources([...bodySources, ...savedSources]);
  const contextBySource = indexSources(contextSources);
  const resultsByFloor = new Map();
  // A frozen tag belongs to the floor. Historical aliases and observations
  // can have been attributed to the wrong scene, so do not make them tag identities.
  const tagLabel = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase().replace(/[\s·・.:：/／-]+/gu, '');
  const placesByTagName = new Map();
  for (const [key, place] of placesByKey) {
    const name = tagLabel(place.displayName);
    if (name.length < 2) continue;
    const owners = placesByTagName.get(name) ?? [];
    owners.push(key); placesByTagName.set(name, owners);
  }
  const labelOwners = new Map();
  for (const [key,names] of namesByKey) for (const name of names) {
    const owners = labelOwners.get(name) ?? new Set();
    owners.add(key); labelOwners.set(name, owners);
  }
  const uniqueLabels = [...labelOwners].filter(([, owners]) => owners.size === 1)
    .map(([name, owners]) => [name, owners.values().next().value]);
  const seen = new Set();
  for (const raw of rawSources) {
    if (!keysByFloor.has(raw.floorId) || seen.has(raw.floorId)) continue;
    seen.add(raw.floorId);
    const memory = memoriesByFloor.get(raw.floorId);
    const nearby = [...keysByFloor.get(raw.floorId)];
    const contextKeys = nearby.filter(key => !contextPlaceKeys || contextPlaceKeys.has(key));
    const names = [...new Set(contextKeys.flatMap(key => namesByKey.get(key) ?? []))];
    const base = { floorId: raw.floorId, memoryId: raw.floorMemoryId, rawFingerprint: raw.floorMemoryId };
    const sources = [{ ...base, sourceType: 'assistant', canonicalContent: raw.canonicalContent },
      ...placeSourceLocationReference(memory, raw.floorId).map((content, sourceSnapshotIndex) => ({ ...base, sourceType: 'locationReference', sourceSnapshotIndex, canonicalContent: content })),
      ...(storedSourceUserInput(memory, raw.floorId)?.messages ?? []).map((message, sourceSnapshotIndex) => ({ ...base, sourceType: 'precedingUser', sourceSnapshotIndex, canonicalContent: message.content }))];
    const rows = [];
    for (const original of sources) {
      const key = sourceKey(original);
      const projected = effectiveMemory ? projectEffectiveText(effectiveMemory, original) : null;
      const pieces = projected ? projected.ranges : [{ start: 0, end: original.canonicalContent.length }];
      for (const piece of pieces) {
        const content = original.canonicalContent.slice(piece.start, piece.end);
        if (!content.trim()) continue;
        const saved = (originals.get(key) ?? []).filter(row => content.includes(row.canonicalContent));
        if (original.sourceType === 'locationReference') {
          const text = tagLabel(content);
          const parts = content.split(/[·・:：/／]/u).map(tagLabel);
          const placeKeys = [...placesByTagName].filter(([name, owners]) => owners.length === 1
            && (parts.includes(name) || name.length >= 4 && text.includes(name) || parts.some(part => part.startsWith(name) && /^(?:第)?[0-9一二两三四五六七八九十百]+[楼层]/u.test(part.slice(name.length))))).flatMap(([, owners]) => owners);
          if (placeKeys.length || contextKeys.length) rows.push({ ...original, canonicalContent: content, placeKeys, nearbyPlaceKeys: contextKeys.filter(key => !placeKeys.includes(key)), requiresExactQuote: false });
          continue;
        }
        const anchors = (contextBySource.get(key) ?? []).filter(row => row.placeKeys?.some(key => contextKeys.includes(key)));
        const ranges = paragraphContext(content, names, anchors.map(row => row.canonicalContent));
        if (!ranges.length && contextKeys.length && original.sourceType === 'assistant' && content.length <= 240)
          ranges.push({ content, offset: 0 });
        for (const range of ranges) {
          const text = range.content.toLocaleLowerCase();
          const placeKeys = new Set([
            ...nearby.filter(key => namesByKey.get(key)?.some(name => text.includes(name))),
            ...uniqueLabels.filter(([name]) => name.length >= 3 && text.includes(name)).map(([, key]) => key),
            ...saved.filter(row => range.content.includes(row.canonicalContent)).flatMap(row => row.placeKeys),
          ]);
          const namedParents = [...placeKeys].map(key=>placesByKey.get(key)?.displayName?.toLocaleLowerCase()).filter(Boolean);
          for (const key of contextKeys) {
            const name = placesByKey.get(key)?.displayName?.toLocaleLowerCase();
            if (!name || placeKeys.has(key)) continue;
            for (const parent of namedParents) {
              if (!name.startsWith(parent)) continue;
              const localName = name.slice(parent.length).replace(/^[的\s·・:：/／-]+/u, '');
              if (localName.length >= 2 && text.includes(parent) && text.includes(localName)) { placeKeys.add(key); break; }
            }
          }
          // Keep each numbered excerpt short enough to cite as-is.
          if (range.content.length <= 700) rows.push({ ...original, canonicalContent: range.content, placeKeys:[...placeKeys], sourceOffset:piece.start+range.offset,
            nearbyPlaceKeys: contextKeys.filter(key => !placeKeys.has(key)), requiresExactQuote: false });
        }
        for (const row of saved) if (!rows.some(context => context.sourceType === original.sourceType
          && context.sourceSnapshotIndex === original.sourceSnapshotIndex && context.canonicalContent.includes(row.canonicalContent)))
          rows.push({ ...original, ...row, sourceOffset:piece.start+content.indexOf(row.canonicalContent), requiresExactQuote: row.canonicalContent.length > 2000 });
      }
    }
    resultsByFloor.set(raw.floorId, rows);
  }

  // Keep the earliest and latest focused material for each place before adding
  // incidental repeats. A quote shared by several places is sent only once.
  const byPlace = new Map([...entityKeys.values()].map(key => [key, []]));
  for (const floor of floors) for (const row of resultsByFloor.get(floor.id) ?? []) {
    for (const key of new Set([...row.placeKeys, ...(row.nearbyPlaceKeys ?? [])])) byPlace.get(key)?.push(row);
  }
  const selected = new Set();
  for (const [key, rows] of byPlace) {
    const direct = rows.filter(row => row.placeKeys.includes(key) && row.sourceType !== 'locationReference');
    const priority = !priorityPlaceKeys || priorityPlaceKeys.has(key);
    if (!priority) {
      const source = direct.at(-1) ?? rows.find(row => row.placeKeys.includes(key));
      if (source) selected.add(source);
      continue;
    }
    const latestByType = [...new Map(direct.map(row => [row.sourceType, row])).values()];
    const related = rows.filter(row => !direct.includes(row));
    for (const row of new Set([...direct.slice(0, 2), ...latestByType, ...direct.slice(-3), ...related.slice(0, 2), ...related.slice(-2)])) selected.add(row);
  }
  const witnesses = indexSources(contextSources);
  for (const rows of resultsByFloor.values()) for (const row of rows) {
    if ((witnesses.get(sourceKey(row)) ?? []).some(witness => witness.parentWitness && row.canonicalContent.includes(witness.canonicalContent))) selected.add(row);
  }
  const unique = new Map();
  for (const row of selected) {
    const key = JSON.stringify([sourceKey(row), row.canonicalContent]);
    const existing = unique.get(key);
    if (!existing) unique.set(key, row);
    else unique.set(key, { ...existing, placeKeys: [...new Set([...existing.placeKeys, ...row.placeKeys])] });
  }
  return [...unique.values()];
}

export function placeOrganizationParentEvidence({places,entityKeys,originalParents,bodySources,floors}) {
  const floorOrder=new Map(floors.map(floor=>[floor.id,floor.assistantSeq]));
  const current=new Map(places.map(place=>[place.entityId,place.parentEntityId??null]));
  const sourceRows=new Map();
  const identity=ref=>JSON.stringify([ref.floorId,ref.sourceType??'assistant',ref.sourceSnapshotIndex]);
  for(const row of bodySources){
    const key=identity(row),rows=sourceRows.get(key)??[];
    rows.push(row);sourceRows.set(key,rows);
  }
  const edges=new Map(),witnesses=[];
  for(const edge of originalParents){
    const child=entityKeys.get(edge.placeEntityId);
    const parent=edge.parentEntityId?entityKeys.get(edge.parentEntityId):null;
    if(!child||parent===undefined||child===parent)continue;
    const key=JSON.stringify([child,parent]);
    const group=edges.get(key)??{child,parent,conflicts:current.get(edge.placeEntityId)!==(edge.parentEntityId??null),floorSources:new Map(),assertions:0};
    let hasEvidence=false;
    for(const ref of edge.evidenceRefs??[]){
      const assistantSeq=floorOrder.get(ref.floorId);
      const row=ref.quotedText&&(sourceRows.get(identity(ref))??[]).find(row=>row.canonicalContent.includes(ref.quotedText));
      if(!assistantSeq||!row)continue;
      hasEvidence=true;
      witnesses.push({childId:edge.placeEntityId,parentId:edge.parentEntityId,key:row.evidenceKey,quote:ref.quotedText});
      const keys=group.floorSources.get(assistantSeq)??new Set();
      keys.add(row.evidenceKey);group.floorSources.set(assistantSeq,keys);
    }
    if(hasEvidence){group.assertions++;edges.set(key,group);}
  }
  return {witnesses,columns:['placeKey','originalParentKey','differsFromCurrent','floorsAndEvidence','assertions'],
    rows:[...edges.values()].sort((a,b)=>Number(b.conflicts)-Number(a.conflicts))
      .map(({child,parent,conflicts,floorSources,assertions})=>[child,parent,conflicts,[...floorSources].sort(([a],[b])=>a-b).map(([seq,keys])=>[seq,...keys]),assertions])};
}

export function placeOrganizationUnassignedEvidence({unassignedIds,places,entityKeys,bodySources,floors,workspace}) {
  const names=new Map(places.map(place=>[place.entityId,place.displayName]));
  const seqByFloor=new Map(floors.map(floor=>[floor.id,floor.assistantSeq]));
  const targets=new Map(unassignedIds.map(id=>[entityKeys.get(id),new Map()]));
  for(const row of bodySources){
    const seq=seqByFloor.get(row.floorId);
    if(!seq)continue;
    for(const key of new Set([...(row.placeKeys??[]),...(row.nearbyPlaceKeys??[])])){
      const byFloor=targets.get(key);
      if(!byFloor)continue;
      const group=byFloor.get(seq)??{sources:new Set(),clues:new Set(),nearby:new Set()};
      (row.placeKeys?.includes(key) ? group.sources : group.clues).add(row.evidenceKey);
      for(const other of [...(row.placeKeys??[]),...(row.nearbyPlaceKeys??[])])if(other!==key)group.nearby.add(other);
      byFloor.set(seq,group);
    }
  }
  return {columns:['placeKey','displayName','manualParent','floorsAndEvidence'],
    floorColumns:['assistantSeq','directSourceKeys','sameFloorClueKeys','otherPlaceKeys'],
    rows:unassignedIds.map(id=>{
      const placeKey=entityKeys.get(id);
      return [placeKey,names.get(id),Object.hasOwn(workspace?.placesByEntityId?.[id]??{},'parentEntityId'),
        [...targets.get(placeKey)].sort(([a],[b])=>a-b).map(([seq,{sources,clues,nearby}])=>[seq,[...sources],[...clues],[...nearby]])];
    })};
}

export function placeOrganizationChanges(before,after,{resolvePlace,prunedIds,unassignedIds,remainingUnassignedIds}) {
  const prior=new Map(before.places.map(place=>[place.entityId,place]));
  const next=new Map(after.places.map(place=>[place.entityId,place]));
  const ordered=values=>[...new Set(values)].sort();
  const details=place=>JSON.stringify([
    place.displayName,place.mapRole,place.mapLevel,place.mapStyle,place.mapLayout,place.mapAssetId,
    ordered(place.features.map(item=>item.text)),ordered(place.relations.map(item=>item.text)),
    ordered((place.facilities??[]).map(item=>JSON.stringify([item.icon,item.label]))),
  ]);
  const mergedCount=[...prior.keys()].filter(id=>!next.has(id)&&resolvePlace(id)!==id&&next.has(resolvePlace(id))).length;
  const prunedCount=prunedIds.filter(id=>prior.has(id)&&!next.has(id)).length;
  let hierarchyCount=0,updatedCount=0,addedCount=0;
  for(const [id,place]of next){
    const previous=prior.get(id);
    if(!previous){addedCount++;continue;}
    if((resolvePlace(previous.parentEntityId)??null)!==(place.parentEntityId??null))hierarchyCount++;
    if(details(previous)!==details(place))updatedCount++;
  }
  const unassigned=new Set(remainingUnassignedIds);
  const placedCount=unassignedIds.filter(id=>next.get(id)?.parentEntityId&&!unassigned.has(id)).length;
  return {mergedCount,prunedCount,hierarchyCount,updatedCount,addedCount,placedCount,unassignedCount:unassigned.size,mapChanged:before.mapStyle!==after.mapStyle};
}
