import { commitmentSpeakers } from './memory-schema.js';
import { manualRawCopy } from './exact-anchor.js';
import { cseQuantificationFields } from './cse-quantification.js';
import { identityBriefFields } from './identity-brief.js';
import { formatChronologyAnchor, projectRecallSource, readRecallSource } from './recall-source.js';
import { PEOPLE_PROFILE_FIELDS } from './people-profile-fields.js';
import { publicErrorMessage } from '../public-error.js';
import { buildPublicContext } from './public-context.js';

export const QQJ_PUBLIC_MEMORY_BRIDGE_KEY = 'qqj_v3_public_bridge_v1';

const clean = (value, maximum = 4000) => String(value ?? '')
  .replace(/[\u0000-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, maximum);

const frozen = value => Object.freeze(value);
const entityName = (id, entityById) => entityById.get(id)?.displayName || '未知人物';
const entityNames = (ids, entityById) => [...new Set((ids ?? []).filter(Boolean).map(id => entityName(id, entityById)))].join('、');

function actionText(value, entityById) {
  const completion = ({
    intended: '打算', attempted: '尝试', completed: '完成', interrupted: '中断', uncertain: '结果未定',
  })[value.completion] ?? '行动';
  const actor = entityName(value.actorEntityId, entityById);
  const targets = entityNames(value.targetEntityIds, entityById);
  return `${actor}${targets ? ` → ${targets}` : ''}：${completion}「${value.action}」${value.result ? `，结果：${value.result}` : ''}`;
}

function commitmentText(value, entityById) {
  const speakers = commitmentSpeakers(value);
  const speaker = entityNames(speakers, entityById);
  const targets = entityNames(value.coSpeakerEntityIds ? value.targetEntityIds.filter(id => !speakers.includes(id)) : value.targetEntityIds, entityById);
  const status = ({ accepted: '已接受', refused: '已拒绝', pending: '待定', uncertain: '是否成立未定' })[value.status] ?? clean(value.status, 100);
  const kind = value.coSpeakerEntityIds ? '共同约定' : value.kind === 'plan' ? '计划' : '承诺';
  return `${speaker}${targets ? ` → ${targets}` : ''}：${kind}「${value.content}」${status ? `（${status}；不代表已履行）` : '（不代表已履行）'}`;
}

function stateBoundary(value, subject) {
  if (value.visibility === 'private') return `仅 ${subject} 本人知情`;
  if (value.visibility === 'authorial') return '作者塑造参考，不代表任何人物知情';
  if (value.visibility === 'shared') return '已共享';
  if (value.visibility === 'expressed') return '已表达';
  return '可观察';
}

export function formatPublicMemoryProjection(source) {
  if (!source || source.status !== 'ready') return '';
  const entities = Array.isArray(source.entities) ? source.entities : [];
  const memories = Array.isArray(source.floorMemories) ? source.floorMemories : [];
  const states = Array.isArray(source.currentState) ? source.currentState : [];
  if (!memories.length && !states.length) return '';
  const entityById = new Map(entities.map(entity => [entity.entityId, entity]));
  const lines = [
    '<qqj_memory_context>',
    '以下是千千结已经正式保存的长期记忆与人物状态。人工校准为最高依据。自动资料结合其来源与当前剧情理解。',
  ];

  const people = entities.filter(entity => entity.entityType === 'person' && entity.displayName);
  if (people.length) {
    lines.push('', '[人物索引]');
    for (const person of people) {
      const aliases = [...new Set((person.aliases ?? []).map(alias => clean(alias, 500)).filter(alias => alias && alias !== person.displayName))];
      lines.push(`- ${person.displayName}${aliases.length ? `（别名：${aliases.join('、')}）` : ''}`);
    }
  }

  if (memories.length) {
    lines.push('', '[长期剧情记忆]');
    for (const memory of memories) {
      const details = [];
      for (const event of memory.events ?? []) details.push(`事件：${event.title}${event.description ? `——${event.description}` : ''}`);
      for (const action of memory.actions ?? []) details.push(`行动：${actionText(action, entityById)}`);
      for (const commitment of memory.commitments ?? []) if (!manualRawCopy(memory.exactAnchors, commitment.content, commitment.speakerEntityId, commitment)) details.push(`承诺/计划：${commitmentText(commitment, entityById)}`);
      for (const loop of memory.openLoops ?? []) {
        const owners = entityNames(loop.ownerEntityIds, entityById);
        details.push(`未结事项${owners ? `（相关人物：${owners}）` : ''}：${loop.description}`);
      }
      const summary = clean(memory.summary);
      if (!summary && !details.length) continue;
      const time = formatChronologyAnchor(memory.chronology);
      lines.push(`- AI #${memory.assistantSeq}${time ? `（${time}）` : ''}${summary ? `：${summary}` : ''}`);
      for (const detail of details) lines.push(`  - ${detail}`);
    }
  }

  if (states.length) {
    const coverage = source.coverage ?? {};
    const through = coverage.cseThroughAssistantSeq || 0;
    lines.push('', coverage.cseCurrent && through >= (coverage.stableThroughAssistantSeq ?? 0)
      ? `[已保存人物状态（截至 AI #${through}）]` : `[已保存人物状态（仅连续到 AI #${through}，不代表当前完整状态）]`);
    for (const subject of states) {
      const subjectName = entityName(subject.subjectEntityId, entityById);
      for (const [layer, values] of [['Core', subject.core], ['Adaptive', subject.adaptive], ['Situational', subject.situational]]) {
        for (const value of values ?? []) {
          const toward = value.towardEntityId ? `；对象：${entityName(value.towardEntityId, entityById)}` : '';
          const sourceFloor = value.sourceAssistantSeq ? `；来源 AI #${value.sourceAssistantSeq}` : '';
          const reason = value.reason ? `；依据：${value.reason}` : '';
          lines.push(`- ${subjectName} / ${layer} / ${stateBoundary(value, subjectName)}${toward}${sourceFloor}：${value.text}${reason}`);
        }
      }
    }
  }

  const coverage = source.coverage ?? {};
  if (coverage.memoryComplete === false || coverage.cseCurrent === false) {
    const missing = Array.isArray(coverage.missingAssistantSeq) && coverage.missingAssistantSeq.length
      ? coverage.missingAssistantSeq.join('、') : '无';
    lines.push('', `[覆盖说明] 已保存 ${coverage.rememberedAiFloors ?? memories.length}/${coverage.stableAiFloors ?? '?'} 个稳定 AI 楼；缺失 AI #${missing}。已有记忆仍可参考，未追平部分不可当作完整现状。`);
  }
  lines.push('</qqj_memory_context>');
  return lines.join('\n');
}

const publicIdentity = identity => frozen({
  hostChatId: identity.hostChatId,
  qqjChatId: identity.chatId,
  characterLocator: identity.characterLocator,
  personaLocator: identity.personaLocator,
});

const sameIdentity = (left, right) => left?.hostChatId === right?.hostChatId
  && left?.chatId === right?.chatId
  && left?.characterLocator === right?.characterLocator
  && left?.personaLocator === right?.personaLocator;

const completeFoundationSnapshot = foundationRuntime => {
  if (!foundationRuntime || typeof foundationRuntime.getState !== 'function' || typeof foundationRuntime.getReachable !== 'function') return null;
  try {
    if (foundationRuntime.getState()?.status !== 'ready') return null;
    const value = foundationRuntime.getReachable();
    if (!['ready', 'needsReseal'].includes(value?.status)
      || !value.root || !value.checkpoint
      || value.root.status !== 'ready'
      || value.checkpoint.id !== value.root.headCheckpointId
      || value.checkpoint.narrativeGeneration !== value.root.narrativeGeneration
      || value.checkpoint.sourceSnapshotFingerprint !== value.root.sourceSnapshotFingerprint
      || !Number.isSafeInteger(value.rootRevision)
      || !Array.isArray(value.floors) || !Array.isArray(value.floorMemories)
      || !Array.isArray(value.entities) || !Array.isArray(value.stateDeltas)
      || !Array.isArray(value.currentStates) || !value.run) return null;
    return value;
  } catch { return null; }
};

const sameReachableRoot = (value, rootResult) => rootResult?.status === 'ready'
  && rootResult.revision === value?.rootRevision
  && rootResult.data?.chatId === value?.root?.chatId
  && rootResult.data?.headCheckpointId === value?.root?.headCheckpointId
  && rootResult.data?.narrativeGeneration === value?.root?.narrativeGeneration
  && rootResult.data?.sourceSnapshotFingerprint === value?.root?.sourceSnapshotFingerprint;

const publicStateItem = (value, category) => ({
  id: value?.id ?? null,
  text: value?.text ?? '',
  visibility: value?.visibility ?? null,
  reason: value?.reason ?? '',
  origin: value?.origin ?? null,
  towardEntityId: value?.towardEntityId ?? null,
  towardDisplayName: value?.towardDisplayName ?? null,
  sourceFloorId: value?.sourceFloorId ?? null,
  sourceAssistantSeq: value?.sourceAssistantSeq ?? null,
  ...cseQuantificationFields(value, category),
});

const publicSubject = value => ({
  subjectEntityId: value?.subjectEntityId ?? null,
  displayName: value?.displayName ?? '未知人物',
  core: (value?.core ?? []).map(item => publicStateItem(item, 'core')),
  adaptive: (value?.adaptive ?? []).map(item => publicStateItem(item, 'adaptive')),
  situational: (value?.situational ?? []).map(item => publicStateItem(item, 'situational')),
});

const emptyMemorySnapshot = (status = 'not-ready', syncStatus = 'idle') => ({
  status,
  syncStatus,
  headCheckpointId: null,
  floors: [],
});

const emptyCseSnapshot = () => ({ ready: false, currentSubjects: [], floors: [] });
const emptyPeopleSnapshot = (status = 'not-ready') => ({ status, revision: null, items: [] });
const requestedAvatarIds = value => [...new Set((Array.isArray(value) ? value : [])
  .filter(entityId => typeof entityId === 'string' && entityId.length > 0))];
const emptyAvatarMap = ids => frozen(Object.fromEntries(ids.map(entityId => [entityId, null])));

function publicMemorySnapshot(value, chatId) {
  if (!value || value.chatId !== chatId) return emptyMemorySnapshot();
  const status = value.memorySnapshotStatus ?? 'not-ready';
  const syncStatus = value.memorySyncStatus ?? 'idle';
  if (status !== 'ready') return emptyMemorySnapshot(status, syncStatus);
  return {
    status,
    syncStatus,
    headCheckpointId: value.headCheckpointId ?? null,
    floors: (value.floors ?? []).filter(floor => floor?.memory?.recordStatus === 'active').map(floor => ({
      floorId: floor.floorId,
      messageIndex: floor.messageIndex,
      assistantSeq: floor.assistantSeq,
      summary: floor.summary,
      summarySource: floor.summarySource,
    })),
  };
}

function publicCseSnapshot(value, chatId) {
  if (!value || value.chatId !== chatId || value.memorySnapshotStatus !== 'ready') return emptyCseSnapshot();
  return {
    ready: value.cseReady === true,
    currentSubjects: (value.cseSubjects ?? []).map(publicSubject),
    floors: (value.floors ?? []).filter(floor => floor?.cse).map(floor => {
      const cse = floor.cse;
      const changesKnown = cse.record?.fixedChangesAvailable === true;
      return {
        floorId: floor.floorId,
        messageIndex: floor.messageIndex,
        assistantSeq: floor.assistantSeq,
        status: cse.status,
        deltaId: cse.deltaId ?? null,
        changesKnown,
        changes: changesKnown ? (cse.record?.subjects ?? []).map(subject => ({
          subjectEntityId: subject.subjectEntityId,
          displayName: subject.displayName,
          changes: (subject.changes ?? []).map(change => ({
            category: change.category,
            action: change.action,
            before: change.before ? publicStateItem(change.before, change.category) : null,
            after: change.after ? publicStateItem(change.after, change.category) : null,
          })),
        })) : null,
        savedSubjects: (cse.record?.endStateSubjects ?? []).map(publicSubject),
      };
    }),
  };
}

function publicPeopleSnapshot(value, chatId) {
  if (!value || value.chatId !== chatId) return emptyPeopleSnapshot();
  return {
    status: value.status ?? 'not-ready',
    revision: value.revision ?? null,
    items: (value.people ?? []).map(person => ({
      entityId: person.entityId,
      displayName: person.displayName,
      entityDisplayName: person.entityDisplayName,
      ...(['temporary', 'stable', 'named'].includes(person.nameKind) ? { nameKind: person.nameKind } : {}),
      ...(person.mainCharacter === true ? { mainCharacter: true } : {}),
      aliases: person.aliases ?? [],
      ...identityBriefFields(person),
      specialRole: person.specialRole ?? null,
      selected: person.selected === true,
      profiled: person.profiled === true,
      profile: person.profile ? {
        ...Object.fromEntries(PEOPLE_PROFILE_FIELDS.map(field => [field, field === 'aliases' ? (person.aliases ?? []).join('、') : person.profile[field] ?? ''])),
        manualFields: person.profile.manualFields ?? [],
        source: person.profile.source ?? null,
        createdAt: person.profile.createdAt ?? null,
        updatedAt: person.profile.updatedAt ?? null,
      } : null,
    })),
  };
}

export function createPublicMemoryBridge({ session, store, hostAdapter, foundationRuntime = null, memoryRuntime = null, peopleRuntime = null, recallRuntime = null, isEnabled = true, sanitizerOptions = () => ({}), identityProjectionProvider = null, readWorldInfoProvider = null, readSource = readRecallSource, studioRewriteBlocker = null, beginRewriteSave = null } = {}) {
  if (!session || typeof session.identity !== 'function' || typeof session.getState !== 'function') throw new TypeError('公共记忆桥 session 无效');
  if (!store || typeof store.readReachable !== 'function') throw new TypeError('公共记忆桥 store 无效');
  if (!hostAdapter || typeof hostAdapter.snapshot !== 'function') throw new TypeError('公共记忆桥 hostAdapter 无效');
  if (typeof readSource !== 'function') throw new TypeError('公共记忆桥 projection reader 无效');
  const enabled = () => {
    try { return (typeof isEnabled === 'function' ? isEnabled() : isEnabled) === true; }
    catch { return false; }
  };
  function getStudioRewriteBlocker(target) {
    if (!enabled()) return '';
    if (typeof studioRewriteBlocker !== 'function') return undefined;
    try { return studioRewriteBlocker(target); }
    catch { return '千千结暂时无法核对当前记忆任务，请稍候。'; }
  }
  function readStudioRewriteRecall(target) {
    if (localStatus().status !== 'ready') return null;
    return recallRuntime?.readStudioRewriteRecall?.(target) ?? null;
  }
  const localStatus = () => {
    if (!enabled()) return frozen({ status: 'disabled', message: '千千结当前已关闭。' });
    const state = session.getState();
    if (state?.status !== 'ready' || !state.identity) return frozen({ status: 'not-ready', message: '千千结尚未准备好当前聊天身份。' });
    return frozen({ status: 'ready', identity: publicIdentity(state.identity) });
  };
  const readinessListeners = new Set();
  let readinessMemory = null, stopReadiness = null;
  function projectReadiness(value, { afterMessageIndex = -1 } = {}) {
    const local = localStatus();
    if (local.status !== 'ready') return local;
    const waiting = (status = 'not-ready') => frozen({ status, identity: local.identity, readyThroughMessageIndex: null });
    if (!value || value.chatId !== local.identity.qqjChatId) return waiting();
    if (value.memorySnapshotStatus !== 'ready') return waiting(value.memorySnapshotStatus === 'error' ? 'error' : 'not-ready');
    if (hostAdapter.snapshot()?.chatId !== local.identity.hostChatId || !Array.isArray(value.floors)) return waiting();
    const after = Number.isSafeInteger(afterMessageIndex) && afterMessageIndex >= -1 ? afterMessageIndex : -1;
    const byIndex = new Map();
    for (const floor of value.floors) {
      const indexes = Array.isArray(floor.sourceMessageIndexes) && floor.sourceMessageIndexes.length
        ? floor.sourceMessageIndexes : [floor.messageIndex];
      if (indexes.some(index => !Number.isSafeInteger(index) || index < 0)) return waiting();
      const excluded = floor.memoryExcluded === true;
      const savedCse = ['ready', 'noChange'].includes(floor.cse?.status) && typeof floor.cse?.deltaId === 'string' && floor.cse.deltaId.length > 0;
      const archivedCse = floor.frozen === true && floor.cse?.status === 'archived';
      const ready = excluded || floor.sourceUnavailable !== true && floor.memory?.recordStatus === 'active' && (savedCse || archivedCse);
      for (const index of indexes) if (index > after) byIndex.set(index, (byIndex.get(index) ?? true) && ready);
    }
    let readyThroughMessageIndex = null, pendingMessageIndex = null;
    for (const [index, ready] of [...byIndex].sort(([a], [b]) => a - b)) {
      if (!ready) { pendingMessageIndex = index; break; }
      readyThroughMessageIndex = index;
    }
    return frozen({ status: 'ready', identity: local.identity, readyThroughMessageIndex, pendingMessageIndex });
  }
  function getReadiness(options) {
    try { return projectReadiness(stopReadiness ? readinessMemory : memoryRuntime?.getState?.(), options); }
    catch { return frozen({ status: 'error', readyThroughMessageIndex: null }); }
  }
  function subscribeReadiness(listener) {
    if (typeof listener !== 'function') throw new TypeError('就绪监听器须为函数');
    readinessListeners.add(listener);
    if (!stopReadiness && typeof memoryRuntime?.subscribe === 'function') {
      try { readinessMemory = memoryRuntime.getState(); } catch { readinessMemory = null; }
      stopReadiness = memoryRuntime.subscribe(value => {
        // Reuse the runtime notification: never reread or clone people, CSE or memory text.
        readinessMemory = value;
        let progress;
        try { progress = projectReadiness(value); } catch { progress = frozen({ status: 'error', readyThroughMessageIndex: null }); }
        for (const notify of readinessListeners) { try { notify(progress); } catch { /* Consumer isolation. */ } }
      }) ?? (() => {});
    }
    return () => {
      readinessListeners.delete(listener);
      if (!readinessListeners.size) { stopReadiness?.(); stopReadiness = null; readinessMemory = null; }
    };
  }
  async function readMemory() {
    const status = localStatus();
    if (status.status !== 'ready') return status;
    let before;
    try { before = session.identity(); }
    catch { return frozen({ status: 'not-ready', message: '千千结尚未准备好当前聊天身份。' }); }
    try {
      const hostSnapshot = hostAdapter.snapshot();
      const currentSanitizerOptions = typeof sanitizerOptions === 'function' ? sanitizerOptions() : sanitizerOptions;
      const identityProjectionValue = typeof identityProjectionProvider === 'function' ? await identityProjectionProvider(before, { allowUnavailable: true }) : null;
      const identityProjection = identityProjectionValue?.data ?? identityProjectionValue;
      const foundationSnapshot = completeFoundationSnapshot(foundationRuntime);
      let source = null;
      if (foundationSnapshot && typeof store.readRoot === 'function') {
        const rootResult = await store.readRoot();
        // Cached records are reused only when the backend root still matches the cached snapshot exactly.
        if (sameReachableRoot(foundationSnapshot, rootResult)) {
          source = await projectRecallSource(
            foundationSnapshot,
            () => new Date(),
            frozen({ reachableReads: 0, exitPoint: 'foundationCache' }),
            hostSnapshot,
            currentSanitizerOptions,
            false,
            identityProjection,
          );
        }
      }
      source ??= await readSource({ store, hostSnapshot, sanitizerOptions: currentSanitizerOptions, identityProjection });
      let after;
      try { after = session.identity(); }
      catch { return frozen({ status: 'stale', message: '读取期间当前聊天已变化。' }); }
      if (!sameIdentity(before, after) || hostAdapter.snapshot()?.chatId !== before.hostChatId) {
        return frozen({ status: 'stale', message: '读取期间当前聊天已变化。' });
      }
      if (source.status !== 'ready') return frozen({ status: source.status, message: '当前聊天暂无可读取的千千结正式记忆。', identity: publicIdentity(before) });
      if (source.chatId !== before.chatId) return frozen({ status: 'stale', message: '千千结记忆身份已变化。' });
      const text = formatPublicMemoryProjection(source);
      return frozen({
        status: text ? 'ready' : 'empty',
        text,
        message: text ? '' : '当前聊天还没有千千结正式记忆。',
        identity: publicIdentity(before),
        anchor: frozen({ narrativeGeneration: source.narrativeGeneration, headCheckpointId: source.headCheckpointId, rootRevision: source.rootRevision }),
        coverage: source.coverage,
      });
    } catch (error) {
      return frozen({ status: 'error', message: publicErrorMessage(error, { fallback: '千千结记忆读取失败。' }), identity: publicIdentity(before) });
    }
  }
  function getSnapshot() {
    const status = localStatus();
    if (status.status !== 'ready') return status;
    let memoryState = null, memoryFailed = false;
    try { memoryState = typeof memoryRuntime?.getState === 'function' ? memoryRuntime.getState() : null; }
    catch { memoryFailed = true; }
    const partition = (project, empty) => { try { return structuredClone(project()); } catch { return empty(); } };
    return frozen({
      status: 'ready', identity: status.identity,
      memory: partition(() => memoryFailed ? emptyMemorySnapshot('error') : publicMemorySnapshot(memoryState, status.identity.qqjChatId), () => emptyMemorySnapshot('error')),
      cse: partition(() => publicCseSnapshot(memoryState, status.identity.qqjChatId), emptyCseSnapshot),
      people: partition(() => publicPeopleSnapshot(typeof peopleRuntime?.getState === 'function' ? peopleRuntime.getState() : null, status.identity.qqjChatId), () => emptyPeopleSnapshot('error')),
    });
  }

  function getPromptSnapshot() {
    const status = localStatus();
    if (status.status !== 'ready') return status;
    const empty = message => frozen({ status: 'empty', scope: 'latest-prepared', message, identity: status.identity, recall: frozen({ text: '' }), prequel: frozen({ text: '' }) });
    try {
      const value = typeof recallRuntime?.getPromptSnapshot === 'function' ? recallRuntime.getPromptSnapshot() : null;
      if (!value) return empty('当前没有千千结已注册的记忆材料。');
      if (value.chatId !== status.identity.qqjChatId || value.hostChatId !== status.identity.hostChatId) {
        return empty('当前聊天没有千千结已注册的记忆材料。');
      }
      const recallText = typeof value.recall?.text === 'string' ? value.recall.text : '';
      const prequelText = typeof value.prequel?.text === 'string' ? value.prequel.text : '';
      if (!recallText && !prequelText) return empty('当前没有千千结已注册的记忆材料。');
      return structuredClone({ status: 'ready', scope: 'latest-prepared', identity: status.identity, recall: { text: recallText }, prequel: { text: prequelText } });
    } catch (error) {
      return frozen({ status: 'error', scope: 'latest-prepared', message: publicErrorMessage(error, { fallback: '千千结当前记忆材料读取失败。' }), identity: status.identity, recall: frozen({ text: '' }), prequel: frozen({ text: '' }) });
    }
  }
  function getPeopleSnapshot() {
    const status = localStatus();
    if (status.status !== 'ready') return frozen({ ...status, people: emptyPeopleSnapshot(status.status) });
    try {
      const value = typeof peopleRuntime?.getState === 'function' ? peopleRuntime.getState() : null;
      return structuredClone({ status: 'ready', identity: status.identity, people: publicPeopleSnapshot(value, status.identity.qqjChatId) });
    } catch (error) {
      return frozen({ status: 'error', message: publicErrorMessage(error, { fallback: '千千结人物资料读取失败。' }), identity: status.identity, people: emptyPeopleSnapshot('error') });
    }
  }
  function getPeopleAvatars(entityIds = []) {
    const ids = requestedAvatarIds(entityIds);
    const empty = emptyAvatarMap(ids);
    const status = localStatus();
    if (status.status !== 'ready') return frozen({ ...status, avatarsByEntityId: empty });
    try {
      const value = typeof peopleRuntime?.getPeopleAvatars === 'function'
        ? peopleRuntime.getPeopleAvatars(ids)
        : null;
      if (value?.status !== 'ready' || value.chatId !== status.identity.qqjChatId) {
        const runtimeStatus = ['disabled', 'not-ready'].includes(value?.status) ? value.status : 'not-ready';
        return frozen({ status: runtimeStatus, message: '当前人物头像尚未加载。', identity: status.identity, avatarsByEntityId: empty });
      }
      const avatarsByEntityId = frozen(Object.fromEntries(ids.map(entityId => {
        const avatar = value.avatarsByEntityId?.[entityId];
        return [entityId, typeof avatar === 'string' ? avatar : null];
      })));
      return frozen({ status: 'ready', identity: status.identity, avatarsByEntityId });
    } catch (error) {
      return frozen({ status: 'error', message: publicErrorMessage(error, { fallback: '千千结人物头像读取失败。' }), identity: status.identity, avatarsByEntityId: empty });
    }
  }
  async function readWorldInfo() {
    const status = localStatus();
    if (status.status !== 'ready') return status;
    if (typeof readWorldInfoProvider !== 'function') return frozen({ status: 'unavailable', message: '当前版本暂不支持读取千千结允许使用的世界书。', identity: status.identity, worldbook: [] });
    try {
      const before = session.identity();
      const value = await readWorldInfoProvider();
      const after = localStatus();
      if (after.status !== 'ready') return frozen({ ...after, worldbook: [] });
      if (!sameIdentity(before, session.identity())) return frozen({ status: 'stale', message: '读取期间当前聊天已变化。', identity: after.identity, worldbook: [] });
      if (value?.status && value.status !== 'ready') return frozen({ status: value.status, message: value.message ?? '千千结世界书尚未准备好。', identity: status.identity, worldbook: [] });
      const worldbook = (Array.isArray(value?.worldbook) ? value.worldbook : Array.isArray(value) ? value : []).map(entry => ({
        uid: String(entry?.uid ?? ''), comment: String(entry?.comment ?? ''), keys: Array.isArray(entry?.keys) ? entry.keys.map(String) : [],
        content: String(entry?.content ?? ''), constant: entry?.constant === true, position: entry?.position ?? null,
      })).filter(entry => entry.uid && entry.content);
      return structuredClone({ status: worldbook.length ? 'ready' : 'empty', identity: status.identity, worldbook });
    } catch (error) {
      return frozen({ status: 'error', message: publicErrorMessage(error, { fallback: '千千结世界书读取失败。' }), identity: status.identity, worldbook: [] });
    }
  }
  async function readContext({
    query = '', focusQuery = '', entityIds = [], participantNames = [],
    maxCharacters = 12000, maxSummaries = null, summaryCharacters = null, recentSummaries = 0,
  } = {}) {
    const empty = state => ({ ...state, anchor: null, routerText: '', actors: [], coverage: { partial: false, selectedCharacters: 0, maxCharacters: 0 } });
    const status = localStatus();
    if (status.status !== 'ready') return empty(status);
    try {
      const before = session.identity();
      let reachable = completeFoundationSnapshot(foundationRuntime);
      let inspected;
      if (!reachable && typeof foundationRuntime?.inspect === 'function') {
        inspected = await foundationRuntime.inspect('publicContext', { allowCached: true });
        const after = localStatus();
        if (after.status !== 'ready') return empty(after);
        if (!sameIdentity(before, session.identity())) return empty({ status: 'stale', message: '读取期间当前聊天身份已变化。', identity: after.identity });
        reachable = completeFoundationSnapshot(foundationRuntime);
      }
      if (!reachable) return empty(inspected?.status === 'error'
        ? { status: 'error', message: inspected.lastError || '千千结已存记忆读取失败。', identity: status.identity }
        : { status: 'not-ready', message: '千千结记忆尚未准备好。', identity: status.identity });
      if (reachable.root.chatId !== before.chatId) return empty({ status: 'stale', message: '已存记忆与当前聊天身份不匹配。', identity: status.identity });
      let peopleState;
      try { peopleState = typeof peopleRuntime?.getState === 'function' ? peopleRuntime.getState() : null; }
      catch { peopleState = { status: 'error', people: [] }; }
      let placeProjection = null;
      if (typeof identityProjectionProvider === 'function') {
        try { placeProjection = await identityProjectionProvider(before, { allowUnavailable: true }); }
        catch { placeProjection = { unavailableSources: ['places'] }; }
        const after = localStatus();
        if (after.status !== 'ready') return empty(after);
        if (!sameIdentity(before, session.identity())) return empty({ status: 'stale', message: '读取期间当前聊天身份已变化。', identity: after.identity });
      }
      const requested = Array.isArray(entityIds) ? entityIds.filter(id => typeof id === 'string').slice(0, 100) : [];
      const result = buildPublicContext({ reachable, peopleState, placeProjection, identity: status.identity,
        currentStateProvider: ids => typeof memoryRuntime?.getCurrentSubjectStates === 'function'
          ? memoryRuntime.getCurrentSubjectStates(ids) : { status: 'not-ready', subjects: [] },
        query: String(query ?? '').slice(0, 8000), focusQuery, entityIds: requested, participantNames,
        maxCharacters, maxSummaries, summaryCharacters, recentSummaries });
      return result;
    } catch (error) {
      return frozen({ status: 'error', message: publicErrorMessage(error, { fallback: '千千结人物记忆读取失败。' }), identity: status.identity, anchor: null, routerText: '', actors: [], coverage: { partial: false, selectedCharacters: 0, maxCharacters: 0 } });
    }
  }
  return frozen({ schemaVersion: 1, kind: 'qqj-public-memory-bridge', getStatus: localStatus, getReadiness, subscribeReadiness, getStudioRewriteBlocker,
    ...(typeof beginRewriteSave === 'function' ? { beginRewriteSave(target, signal) {
      if (localStatus().status === 'ready') return beginRewriteSave(target, signal);
    } } : {}), readStudioRewriteRecall, readMemory, getPromptSnapshot, getSnapshot, getPeopleSnapshot, getPeopleAvatars, readWorldInfo, readContext });
}

export function installPublicMemoryBridge({ globalRef = globalThis, ...options } = {}) {
  const bridge = createPublicMemoryBridge(options);
  globalRef[QQJ_PUBLIC_MEMORY_BRIDGE_KEY] = bridge;
  return frozen({
    bridge,
    cleanup() {
      if (globalRef[QQJ_PUBLIC_MEMORY_BRIDGE_KEY] === bridge) delete globalRef[QQJ_PUBLIC_MEMORY_BRIDGE_KEY];
    },
  });
}
