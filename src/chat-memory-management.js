import { errorFields } from './v3/error-diagnostic.js';
import { CHAT_IDENTITY_COLLECTION } from './chat-identity.js';
import { isUuid, readHostSnapshotState } from './host-context.js';
import { V3_ROOT_RECORD_ID } from './v3/foundation-store.js';
import { captureTargetChatDescriptor } from './v3/host-adapter.js';
import { readTargetChat, sameChatQqjData, snapshotChatQqjData, sameQqjChatMetadata } from './v3/message-floor-anchor.js';
import { MESSAGE_FLOOR_ANCHOR_KEY } from './v3/message-floor-anchor.js';
import { publicErrorMessage } from './public-error.js';

const RECEIPT_KEY = 'qqj_v3_recall_receipt';
const AUTO_HIDE_KEY = 'qianqianjieAutoHide';
const MEMORY_MESSAGE_KEYS = Object.freeze([RECEIPT_KEY, MESSAGE_FLOOR_ANCHOR_KEY, AUTO_HIDE_KEY]);
const errorWith = (code, message) => Object.assign(new Error(message), { code });
const clone = value => structuredClone(value);
const ownedChatMetadata = metadata => Object.fromEntries(['qianqianjie', 'qianqianjiePrequel']
  .filter(key => Object.hasOwn(metadata ?? {}, key)).map(key => [key, clone(metadata[key])]));
const sameChatMetadataOwnership = (left, right, clearPrequel) => sameQqjChatMetadata(left, right, { includePrequel: clearPrequel });

function publicError(error) {
  return publicErrorMessage(error, { fallback: '删除未完成，请重试。' });
}

export function createChatMemoryManagement({
  client,
  session,
  hostAdapter,
  contextProvider = () => hostAdapter.snapshot().context,
  foundationRuntime,
  memoryRuntime,
  recallRuntime,
  peopleRuntime,
  vectorRuntime,
  timeRuntime,
  memoryMigration = null,
  autoHideController,
  coreRecordCache,
  captureHistoricalRebuildSources = snapshot => ({ context: snapshot.context, userIdentity: snapshot.userIdentity, worldInfo: {} }),
  createHistoricalRebuild = null,
  freshUuid = () => globalThis.crypto?.randomUUID?.(),
  isMainGenerationActive = () => false,
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  if (!client?.list || !client?.get || !client?.remove || !session?.identity || !session?.suspend || !session?.resume || !hostAdapter?.snapshot || !autoHideController?.stop || typeof fetchImpl !== 'function') {
    throw new TypeError('当前聊天记忆删除依赖无效');
  }
  let active = null;
  let rebuilding = null;
  let rebuildFailure = null;
  let pending = null;
  let lastResult = null;
  const subscribers = new Set();

  const inCurrentHost = (identity, requireMetadata = true) => {
    try {
      const snapshot = hostAdapter.snapshot();
      return snapshot.chatId === identity?.hostChatId && (!requireMetadata || snapshot.context?.chatMetadata?.qianqianjie?.chatId === identity?.chatId);
    } catch { return false; }
  };
  const getState = () => {
    refreshHistoricalRebuildState();
    const scopedActive = active && inCurrentHost(active.identity) ? active : null;
    const scopedPending = pending && inCurrentHost(pending.identity) ? pending : null;
    const scopedResult = lastResult && inCurrentHost({ hostChatId: lastResult.hostChatId, chatId: lastResult.chatId }, false);
    let scopedRebuild = null;
    if (rebuilding) {
      try {
        const snapshot = hostAdapter.snapshot(), visibleChatId = snapshot.context?.chatMetadata?.qianqianjie?.chatId;
        const taskChatId = rebuilding.taskState?.chatId;
        if (snapshot.chatId === rebuilding.identity.hostChatId
          && (!visibleChatId || visibleChatId === rebuilding.chatId || visibleChatId === taskChatId)) scopedRebuild = rebuilding;
      } catch { /* task remains scoped to its captured target */ }
    }
    return Object.freeze({
      status: scopedActive ? 'deleting' : scopedPending ? 'failed' : scopedResult ? lastResult.status : 'idle',
      targetChatId: scopedActive?.identity.chatId ?? scopedPending?.identity.chatId ?? (scopedResult ? lastResult.chatId : null),
      phase: scopedActive?.phase ?? null,
      error: scopedPending?.error ?? null,
      errorDiagnostic: scopedPending?.errorDiagnostic ?? null,
      deletedCount: scopedPending?.deletedCount ?? (scopedResult ? lastResult.deletedCount : 0),
      workBusy: busy() || Boolean(scopedRebuild?.promise) || memoryMigration?.getState?.().status === 'migrating',
      migrationState: memoryMigration?.getState?.() ?? Object.freeze({ status: 'idle' }),
      rebuildState: scopedRebuild?.taskState ?? null,
      ...(rebuildFailure && inCurrentHost(rebuildFailure.identity) ? { rebuildFailure: rebuildFailure.failure } : {}),
      pauseHistoricalRebuild: scopedRebuild?.taskControl?.pause ?? null,
    });
  };
  const notify = () => { const state = getState(); for (const listener of subscribers) { try { listener(state); } catch { /* UI listener isolation */ } } return state; };
  const currentHost = identity => {
    const snapshot = hostAdapter.snapshot();
    if (snapshot.chatId !== identity.hostChatId || snapshot.context?.chatMetadata?.qianqianjie?.chatId !== identity.chatId) {
      throw errorWith('QQJ_DELETE_CHAT_CHANGED', '当前聊天已经变化，未删除其他聊天的数据。');
    }
    return snapshot;
  };
  function busy() {
    const memory = memoryRuntime?.getActivityState?.() ?? {};
    const foundation = foundationRuntime?.getState?.() ?? {};
    const recall = recallRuntime?.getState?.() ?? {};
    const people = peopleRuntime?.getState?.() ?? {};
    const mainGenerationActive = typeof memory.mainGenerationActive === 'boolean' ? memory.mainGenerationActive : isMainGenerationActive?.();
    return Boolean(mainGenerationActive || memory.memoryWorkBusy || memory.activeAutoMemory || memory.activeExtraction || memory.activeCse
      || foundation.activeRun || recall.activeRecall || people.active || vectorRuntime?.getState?.().active);
  }
  const invalidateRuntimes = deletedChatId => {
    // 一个投影清理失败仍继续清理其余投影，避免删除后保留旧材料。
    try { memoryRuntime?.invalidate?.(deletedChatId ? { deletedChatId } : undefined); } catch {}
    try { foundationRuntime?.invalidate?.(); } catch {}
    try { recallRuntime?.invalidate?.('memoryDeleted'); } catch {}
    try { recallRuntime?.clearCurrent?.(); } catch {}
    try { peopleRuntime?.invalidate?.(); } catch {}
    // 整档删除同时撤销派生向量任务，避免删除后的页面继续使用旧索引。
    try { vectorRuntime?.abortAll?.(); } catch {}
  };

  async function persistTargetCleanup(identity, target, initial, clearPrequel, allowMissingIdentity = false, operation = null) {
    const latest = await readTargetChat(target, { fetchImpl, allowMissingIdentity: allowMissingIdentity || Boolean(operation?.cleanup) });
    const resumedCleanup = operation?.cleanup && latest.header.chat_metadata?.qianqianjie === undefined ? operation.cleanup : null;
    if (!resumedCleanup && !sameChatMetadataOwnership(initial.header.chat_metadata, latest.header.chat_metadata, clearPrequel)) {
      throw errorWith('QQJ_DELETE_HOST_CONFLICT', '原聊天千千结归属已改变，未覆盖自有元数据。');
    }
    const header = clone(latest.header), messages = clone(latest.chat);
    initial = resumedCleanup?.initial ?? initial;
    const metadata = header.chat_metadata;
    delete metadata.qianqianjie;
    if (clearPrequel) delete metadata.qianqianjiePrequel;
    const restoredIndexes = new Set(resumedCleanup?.restoredIndexes ?? []);
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
      const message = messages[messageIndex];
      if (hasValidAutoHideMarker(message?.extra)) { message.is_system = false; restoredIndexes.add(messageIndex); }
      const extra = clearMemoryKeys(message?.extra);
      if (extra) message.extra = extra;
      if (Array.isArray(message?.swipe_info)) message.swipe_info = message.swipe_info.map(swipe => {
        const swipeExtra = clearMemoryKeys(swipe?.extra);
        return swipeExtra ? { ...swipe, extra: swipeExtra } : swipe;
      });
    }
    const expected = [header, ...messages];
    // Retain only this deletion's expected QQJ cleanup for its existing retry.
    // A missing identity is accepted only after this exact file save was attempted.
    if (operation && !resumedCleanup) operation.cleanup = {
      initial: { header: { chat_metadata: ownedChatMetadata(initial.header.chat_metadata) }, chat: snapshotChatQqjData(initial.chat) },
      header: { chat_metadata: ownedChatMetadata(header.chat_metadata) }, messages: snapshotChatQqjData(messages), restoredIndexes: [...restoredIndexes],
    };
    let persisted = latest;
    if (!resumedCleanup) {
      const response = await fetchImpl('/api/chats/save', {
        method: 'POST', cache: 'no-cache', headers: target.requestHeaders ?? {},
        body: JSON.stringify({ ch_name: target.characterName, file_name: target.hostChatId, avatar_url: target.avatarUrl, chat: expected, force: false }),
      });
      if (!response?.ok) throw errorWith([400, 409].includes(response?.status) ? 'QQJ_DELETE_HOST_CONFLICT' : 'QQJ_DELETE_HOST_SAVE_FAILED', '原聊天清理未能保存。');
      persisted = await readTargetChat(target, { fetchImpl, allowMissingIdentity: true });
    }
    if (!sameChatQqjData(persisted.chat, resumedCleanup?.messages ?? messages)
      || persisted.header.chat_metadata?.qianqianjie !== undefined
      || (clearPrequel && persisted.header.chat_metadata?.qianqianjiePrequel !== undefined)
      || !sameChatMetadataOwnership(resumedCleanup?.header.chat_metadata ?? header.chat_metadata, persisted.header.chat_metadata, clearPrequel)
      || persisted.chat.some(hasMemoryKeys)
      || [...restoredIndexes].some(index => {
        const message = persisted.chat[index];
        return !message || (Object.hasOwn(message, 'is_system') && message.is_system !== false);
      })) {
      throw errorWith('QQJ_DELETE_HOST_VERIFY_FAILED', '原聊天清理没有通过读回核验，可重试。');
    }
    if (inCurrentHost(identity)) {
      const current = hostAdapter.snapshot();
      if (sameChatQqjData(current.chat, initial.chat)
        && sameChatMetadataOwnership(initial.header.chat_metadata, current.context.chatMetadata, clearPrequel)) {
        current.chat.forEach((message, index) => {
          if (restoredIndexes.has(index)) message.is_system = false;
          const extra = clearMemoryKeys(message?.extra);
          if (extra) message.extra = extra;
          if (Array.isArray(message?.swipe_info)) message.swipe_info = message.swipe_info.map(swipe => {
            const swipeExtra = clearMemoryKeys(swipe?.extra);
            return swipeExtra ? { ...swipe, extra: swipeExtra } : swipe;
          });
        });
        delete current.context.chatMetadata.qianqianjie;
        if (clearPrequel) delete current.context.chatMetadata.qianqianjiePrequel;
        try {
          if (globalThis.document) for (const node of globalThis.document.querySelectorAll('#chat .mes[mesid]')) {
            if (restoredIndexes.has(Number(node.getAttribute('mesid')))) node.setAttribute('is_system', 'false');
          }
          current.context.swipe?.refresh?.();
        } catch { /* saved data is authoritative */ }
      }
    }
    return messages.length;
  }

  async function adoptRebuiltTarget(identity, target, cleaned, rebuilt, chatBaseline = cleaned.chat, onAdopted = null) {
    if (!isUuid(rebuilt?.chatId)) return false;
    try {
      const rebuiltTarget = { ...target, chatId: rebuilt.chatId };
      const persisted = await readTargetChat(rebuiltTarget, { fetchImpl });
      const current = hostAdapter.snapshot();
      const currentMetadata = { ...(current.context.chatMetadata ?? {}) };
      if (currentMetadata.qianqianjie?.schemaVersion === 2 && currentMetadata.qianqianjie.chatId === rebuilt.chatId) delete currentMetadata.qianqianjie;
      if (current.chatId !== identity.hostChatId || !sameChatQqjData(current.chat, chatBaseline)
        || !sameQqjChatMetadata(currentMetadata, cleaned.header.chat_metadata ?? {})) return false;
      current.chat.forEach((message, index) => {
        syncOwnedMessageKeys(message, persisted.chat[index]);
      });
      const persistedQqj = persisted.header.chat_metadata?.qianqianjie;
      if (persistedQqj === undefined) delete current.context.chatMetadata.qianqianjie;
      else current.context.chatMetadata.qianqianjie = clone(persistedQqj);
      onAdopted?.(captureChatAdoptionBaseline(current.chat));
      const prepared = await session.prepare();
      if (prepared?.status !== 'ready' || prepared.identity?.chatId !== rebuilt.chatId) return false;
      await foundationRuntime?.refreshStatus?.();
      await memoryRuntime?.refreshStatus?.();
      return true;
    } catch { /* the target job remains complete; the visible view can refresh through its normal lifecycle */ }
    return false;
  }

  const captureChatAdoptionBaseline = snapshotChatQqjData;

  function syncOwnedMessageKeys(target, source) {
    const syncExtra = (owner, sourceExtra) => {
      let targetExtra = owner?.extra;
      if (!targetExtra || typeof targetExtra !== 'object') {
        if (!MEMORY_MESSAGE_KEYS.some(key => sourceExtra && Object.hasOwn(sourceExtra, key))) return;
        targetExtra = owner.extra = {};
      }
      for (const key of MEMORY_MESSAGE_KEYS) {
        if (sourceExtra && Object.hasOwn(sourceExtra, key)) targetExtra[key] = clone(sourceExtra[key]);
        else delete targetExtra[key];
      }
    };
    syncExtra(target, source?.extra);
    if (Array.isArray(target?.swipe_info) && Array.isArray(source?.swipe_info)) {
      target.swipe_info.forEach((swipe, index) => syncExtra(swipe, source.swipe_info[index]?.extra));
    }
  }

  const clearMemoryKeys = extra => {
    if (!extra || typeof extra !== 'object' || Array.isArray(extra) || !MEMORY_MESSAGE_KEYS.some(key => Object.hasOwn(extra, key))) return null;
    const next = { ...extra };
    for (const key of MEMORY_MESSAGE_KEYS) delete next[key];
    return next;
  };
  const hasMemoryKeys = message => MEMORY_MESSAGE_KEYS.some(key => Object.hasOwn(message?.extra ?? {}, key))
    || (Array.isArray(message?.swipe_info) && message.swipe_info.some(swipe => MEMORY_MESSAGE_KEYS.some(key => Object.hasOwn(swipe?.extra ?? {}, key))));
  // Only a valid marker from this plugin grants permission to restore a message's visibility.
  const hasValidAutoHideMarker = extra => extra?.[AUTO_HIDE_KEY]?.schemaVersion === 1 && isUuid(extra[AUTO_HIDE_KEY].chatId);

  async function removeEnvelope(collection, envelope, signal) {
    if (!envelope || typeof envelope.recordId !== 'string' || !Number.isSafeInteger(envelope.revision) || envelope.revision < 1) {
      throw errorWith('QQJ_DELETE_RECORD_INVALID', '后端返回了无法安全删除的记录版本。');
    }
    try { await client.remove(collection, envelope.recordId, envelope.revision, { signal }); }
    catch (error) { if (error?.status !== 404) throw error; }
  }

  async function perform(operation) {
    const { identity, controller } = operation;
    const collection = `chat-${identity.chatId}`;
    const assertCurrent = () => { operation.assertOwner?.(); };
    invalidateRuntimes(identity.chatId);
    const stopTime = timeRuntime?.stop?.();
    const stopAutoHide = autoHideController.stop();
    await Promise.all([stopTime, stopAutoHide]);
    const initialTargetChat = await readTargetChat(operation.target, { fetchImpl, allowMissingIdentity: operation.skipSessionResume || Boolean(operation.cleanup) });

    operation.phase = 'deletingRecords'; notify();
    const listed = await client.list(collection, { signal: controller.signal });
    assertCurrent();
    if (!Array.isArray(listed)) throw errorWith('QQJ_DELETE_LIST_INVALID', '后端没有返回可核对的记录清单。');
    const records = [...listed];
    const roots = records.filter(item => item?.recordId === V3_ROOT_RECORD_ID);
    const regular = records.filter(item => item?.recordId !== V3_ROOT_RECORD_ID);
    for (const envelope of roots) {
      assertCurrent();
      await removeEnvelope(collection, envelope, controller.signal);
      operation.deletedCount += 1;
      await coreRecordCache?.invalidateIdentity?.(identity);
      assertCurrent();
    }
    let cursor = 0, firstError = null;
    await Promise.all(Array.from({ length: Math.min(4, regular.length) }, async () => {
      while (!firstError && cursor < regular.length) {
        const envelope = regular[cursor++];
        try {
          assertCurrent();
          await removeEnvelope(collection, envelope, controller.signal);
          operation.deletedCount += 1;
          assertCurrent();
        } catch (error) { firstError ??= error; }
      }
    }));
    if (firstError) throw firstError;
    try { await vectorRuntime?.invalidateLocalCache?.(identity); } catch { /* 本地派生缓存不阻断聊天清理。 */ }
    assertCurrent();

    operation.phase = 'deletingBinding'; notify();
    let binding;
    try { binding = await client.get(CHAT_IDENTITY_COLLECTION, `binding-${identity.chatId}`); }
    catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) throw error;
      // Auxiliary directory cleanup does not block the saved file cleanup.
    }
    assertCurrent();
    if (binding) {
      try {
        await removeEnvelope(CHAT_IDENTITY_COLLECTION, { ...binding, recordId: `binding-${identity.chatId}` }, controller.signal);
        operation.deletedCount += 1;
      } catch (error) {
        if (error?.name === 'AbortError' || controller.signal.aborted) throw error;
        // The directory is auxiliary to the graph and file.
      }
    }
    assertCurrent();

    operation.phase = 'clearingHost'; notify();
    await persistTargetCleanup(identity, operation.target, operation.cleanup?.initial ?? initialTargetChat, operation.clearPrequel, operation.skipSessionResume, operation);
    if (!operation.skipSessionResume) session.resume(identity.chatId);
    return Object.freeze({ status: 'completed', hostChatId: identity.hostChatId, chatId: identity.chatId, deletedCount: operation.deletedCount });
  }

  function deleteCurrent({ clearPrequel = false, assertOwner = null, identityOverride = null, targetOverride = null, skipSuspend = false } = {}) {
    if (active) {
      if (inCurrentHost(active.identity)) return active.promise;
      return Promise.reject(errorWith('QQJ_DELETE_BUSY', '另一聊天记忆清理仍在执行，请等待完成后再操作。'));
    }
    let identity;
    let target;
    try {
      if (identityOverride) {
        identity = identityOverride;
        target = targetOverride ?? pending?.target ?? captureTargetChatDescriptor(currentHost(identity), identity);
      } else if (pending && inCurrentHost(pending.identity)) {
        identity = pending.identity;
        target = pending.target;
      } else {
        if (pending) throw errorWith('QQJ_DELETE_BUSY', '另一聊天记忆清理尚未完成，请等待后再操作。');
        identity = session.identity();
        target = captureTargetChatDescriptor(currentHost(identity), identity);
      }
      if (!pending && busy()) throw errorWith('QQJ_DELETE_BUSY', '当前正在生成或处理记忆，请等待完成后再删除。');
      if (!pending && !skipSuspend) session.suspend(identity.chatId);
    } catch (error) { return Promise.reject(error); }
    const operation = { identity, target, assertOwner: assertOwner ?? pending?.assertOwner, clearPrequel: clearPrequel || pending?.clearPrequel === true, skipSessionResume: skipSuspend, cleanup: pending?.cleanup ?? null, controller: new AbortController(), phase: 'starting', deletedCount: pending?.deletedCount ?? 0, promise: null };
    active = operation; rebuildFailure = null; pending = null; lastResult = null; notify();
    operation.promise = perform(operation).then(result => {
      lastResult = result;
      return result;
    }).catch(error => {
      pending = Object.freeze({ identity, target, assertOwner: operation.assertOwner, clearPrequel: operation.clearPrequel, cleanup: operation.cleanup, error: publicError(error), errorDiagnostic: errorFields(error), deletedCount: operation.deletedCount });
      logger?.warn?.('[qianqianjie] current chat memory deletion incomplete', { code: error?.code ?? error?.name ?? 'QQJ_DELETE_FAILED' });
      throw error;
    }).finally(() => { if (active === operation) active = null; notify(); });
    return operation.promise;
  }

  function fullRebuild(expectedChatId, options = {}) {
    if (typeof createHistoricalRebuild !== 'function') return Promise.reject(errorWith('QQJ_REBUILD_UNAVAILABLE', '目标聊天重构任务尚未接入。'));
    refreshHistoricalRebuildState();
    if (rebuilding) {
      let sameTarget = false;
      try {
        const snapshot = hostAdapter.snapshot(), visibleChatId = snapshot.context?.chatMetadata?.qianqianjie?.chatId;
        sameTarget = snapshot.chatId === rebuilding.identity.hostChatId
          && (!visibleChatId || visibleChatId === rebuilding.chatId || visibleChatId === rebuilding.taskState?.chatId);
      } catch { /* another active target is busy */ }
      if (!sameTarget) return Promise.reject(errorWith('QQJ_REBUILD_BUSY', '另一聊天的完全重构仍在执行。'));
      if (rebuilding.promise) return rebuilding.promise;
      if (!rebuilding.taskControl || !['paused', 'failed', 'partial'].includes(rebuilding.taskState?.rebuildStatus)) return Promise.resolve(rebuilding.taskState);
      if (busy()) return Promise.reject(errorWith('QQJ_REBUILD_BUSY', '当前记忆管理或生成任务仍在执行，请稍候再重构。'));
      return continueHistoricalRebuild(rebuilding);
    }
    let identity, target, sources, initialSnapshot, provisionalIdentity = false, preserveMigrationPrefix = false;
    try {
      initialSnapshot = hostAdapter.snapshot();
      if (pending && inCurrentHost(pending.identity)) identity = pending.identity;
      else {
        try { identity = session.identity(); }
        catch (error) {
          const metadataChatId = initialSnapshot.context?.chatMetadata?.qianqianjie?.chatId;
          const host = readHostSnapshotState(initialSnapshot);
          if (error?.code !== 'CHAT_SESSION_NOT_READY' || isUuid(metadataChatId) || !host.ok || typeof freshUuid !== 'function') throw error;
          identity = Object.freeze({ hostChatId: host.hostChatId, chatId: freshUuid(), characterLocator: host.characterAvatar,
            personaLocator: host.personaAvatar });
          provisionalIdentity = true;
        }
      }
      if (expectedChatId && identity.chatId !== expectedChatId) throw errorWith('QQJ_REBUILD_TARGET_INVALID', '重构目标身份与当前请求不一致。');
      target = pending?.identity?.chatId === identity.chatId ? pending.target : captureTargetChatDescriptor(initialSnapshot, identity);
      sources = captureHistoricalRebuildSources(initialSnapshot, { chatId: identity.chatId });
      const reachable = foundationRuntime?.getReachable?.();
      preserveMigrationPrefix = reachable?.root?.chatId === identity.chatId && Boolean(reachable.migrationDescriptor);
      if (busy()) throw errorWith('QQJ_REBUILD_BUSY', '当前记忆管理或生成任务仍在执行，请稍候再重构。');
    } catch (error) { return Promise.reject(error); }
    const operation = { identity, hostChatId: identity.hostChatId, chatId: identity.chatId, taskControl: null, taskState: null, unsubscribeTask: null, promise: null };
    rebuildFailure = null;
    rebuilding = operation;
    operation.promise = (async () => {
      let cleaned;
      if (preserveMigrationPrefix) {
        // Historical maintenance runs against the existing migration-aware graph; deleting its root would erase the archive.
        cleaned = await readTargetChat(target, { fetchImpl });
      } else {
        await deleteCurrent({ clearPrequel: true, identityOverride: identity, targetOverride: target, skipSuspend: provisionalIdentity });
        lastResult = null; notify();
        cleaned = await readTargetChat(target, { fetchImpl, allowMissingIdentity: true });
      }
      operation.chatBaseline = captureChatAdoptionBaseline(cleaned.chat);
      operation.target = target; operation.cleaned = cleaned; operation.aggregate = options?.aggregate === true;
      const result = await createHistoricalRebuild({ identity, target, cleanedChat: cleaned, sourceContext: sources.context,
        sourceUserIdentity: sources.userIdentity, sourceWorldInfo: sources.worldInfo,
        storyCalendar: sources.storyCalendar,
        provisionalIdentity, aggregate: options?.aggregate === true, forceMigrationRebuild: preserveMigrationPrefix,
        onTaskControl: control => attachTaskControl(operation, control) });
      return finishHistoricalRebuild(operation, identity, target, cleaned, result);
    })().catch(error => {
      rebuildFailure = { identity: operation.identity, failure: errorFields(error) };
      operation.taskState = operation.taskControl?.getState?.() ?? Object.freeze({ rebuildStatus: 'failed' });
      operation.promise = null;
      if (!operation.taskControl && rebuilding === operation) rebuilding = null;
      notify(); throw error;
    });
    notify();
    return operation.promise;
  }

  function migrateCurrent() {
    if (typeof memoryMigration?.migrateCurrent !== 'function') return Promise.reject(errorWith('QQJ_MIGRATION_UNAVAILABLE', '当前版本尚未接入一键记忆搬家。'));
    if (busy() || rebuilding || active) return Promise.reject(errorWith('QQJ_MIGRATION_BUSY', '当前记忆任务完成后再搬家。'));
    let task;
    try { task = memoryMigration.migrateCurrent(); }
    catch (error) { notify(); return Promise.reject(error); }
    notify();
    return Promise.resolve(task).finally(notify);
  }

  function attachTaskControl(operation, control) {
    operation.taskControl = control;
    operation.taskState = control?.getState?.() ?? null;
    operation.unsubscribeTask?.();
    operation.unsubscribeTask = control?.subscribe?.(state => { operation.taskState = state; notify(); }) ?? null;
    notify();
  }

  function readHistoricalRebuildState(operation, result = null) {
    const state = operation.taskControl?.getState?.() ?? operation.taskState ?? result;
    return state?.rebuildStatus ? state : state?.state?.rebuildStatus ? state.state : state;
  }

  function readCompletedVisibleRebuildState(operation, state) {
    if (state?.rebuildAnchorError) return state;
    if (state?.timeRebuild && ['partial', 'paused', 'failed'].includes(state.rebuildStatus)) return state;
    if (state?.rebuildStatus !== 'partial' || !isUuid(state.chatId) || !inCurrentHost({ hostChatId: operation.identity.hostChatId, chatId: state.chatId })) return state;
    const current = memoryRuntime?.getState?.();
    const sameGeneration = state.narrativeGeneration == null || current?.narrativeGeneration === state.narrativeGeneration;
    const memoryWorkActive = current?.memoryWorkBusy || current?.activeMemoryWork || current?.activeAutoMemory || current?.activeExtraction || current?.activeCse;
    return current?.chatId === state.chatId && sameGeneration && current.status === 'ready' && !memoryWorkActive
      && current.foundationStatus === 'ready'
      && current.memorySnapshotStatus === 'ready' && current.memorySyncStatus === 'idle'
      && ['caughtUp', 'waitingRealtime'].includes(current.rebuildStatus) && current.rebuildHasActionableWork === false
      ? current : state;
  }

  function refreshHistoricalRebuildState() {
    if (!rebuilding) return;
    rebuilding.taskState = readHistoricalRebuildState(rebuilding);
    if (rebuilding.promise) return;
    rebuilding.taskState = readCompletedVisibleRebuildState(rebuilding, rebuilding.taskState);
    if (['caughtUp', 'waitingRealtime'].includes(rebuilding.taskState?.rebuildStatus)) {
      rebuilding.unsubscribeTask?.();
      rebuilding.unsubscribeTask = null;
      rebuilding = null;
    }
  }

  async function finishHistoricalRebuild(operation, identity, target, cleaned, result) {
    let rebuilt = readHistoricalRebuildState(operation, result);
    // 标识尚未写回时，主页面的刷新也可能保存聊天，须由原任务先核对并完成写入。
    if (!rebuilt?.rebuildAnchorError) await adoptRebuiltTarget(identity, target, cleaned, rebuilt, operation.chatBaseline, baseline => { operation.chatBaseline = baseline; });
    // Adoption can await host refreshes while the original task publishes its final state.
    rebuilt = readCompletedVisibleRebuildState(operation, readHistoricalRebuildState(operation, rebuilt));
    operation.taskState = rebuilt;
    if (['paused', 'failed', 'partial'].includes(rebuilt?.rebuildStatus)) {
      operation.promise = null; notify(); return rebuilt;
    }
    operation.unsubscribeTask?.();
    operation.unsubscribeTask = null;
    if (rebuilding === operation) rebuilding = null;
    notify();
    return rebuilt;
  }

  function continueHistoricalRebuild(operation) {
    rebuildFailure = null;
    operation.promise = Promise.resolve().then(() => operation.taskControl.start({ aggregate: operation.aggregate === true }))
      .then(result => finishHistoricalRebuild(operation, operation.identity, operation.target, operation.cleaned, result))
      .catch(error => {
        rebuildFailure = { identity: operation.identity, failure: errorFields(error) };
        operation.taskState = operation.taskControl?.getState?.() ?? Object.freeze({ rebuildStatus: 'failed' });
        operation.promise = null;
        notify();
        throw error;
      });
    return operation.promise;
  }

  return Object.freeze({ getActivityState: () => { const migrating = memoryMigration?.getState?.().status === 'migrating'; return { busy: Boolean(active || rebuilding?.promise || migrating), phase: active ? 'deleting' : rebuilding?.promise ? rebuilding.taskState?.phase ?? 'preparing' : migrating ? 'migrating' : null }; },
    deleteCurrent,
    fullRebuild,
    migrateCurrent,
    getState,
    subscribe(listener) { if (typeof listener !== 'function') throw new TypeError('删除状态 listener 无效'); subscribers.add(listener); return () => subscribers.delete(listener); },
  });
}

export const CHAT_RECALL_RECEIPT_KEY = RECEIPT_KEY;
