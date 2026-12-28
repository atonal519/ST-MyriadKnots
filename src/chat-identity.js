import { snapshotChatQqjData } from './v3/message-floor-anchor.js';
import { isUuid, newUuid, persistChatId, persistChatFile } from './host-context.js';
import { deterministicUuid } from './v3/foundation-domain.js';

export const CHAT_IDENTITY_COLLECTION = 'chat-identity-bindings';
const BINDING_PREFIX = 'binding-';

function errorWith(code, message) { return Object.assign(new Error(message), { code }); }
function ownerFrom(host) {
  return Object.freeze({
    hostChatId: String(host.hostChatId ?? ''),
    characterLocator: String(host.characterAvatar ?? ''),
    personaLocator: String(host.personaAvatar ?? ''),
  });
}
function sameOwner(left, right) {
  return left?.hostChatId === right?.hostChatId
    && left?.characterLocator === right?.characterLocator;
}
function bindingRecord({ chatId, owner, state = 'ready', sourceChatId = null, createdAt }) {
  return Object.freeze({
    schemaVersion: 1,
    kind: 'qqj-chat-identity-binding',
    chatId,
    owner: { ...owner },
    state,
    sourceChatId,
    createdAt,
    updatedAt: createdAt,
  });
}
function validateBindingEnvelope(envelope, expectedChatId) {
  const value = envelope?.data;
  if (!Number.isSafeInteger(envelope?.revision) || envelope.revision < 1
    || !value || value.schemaVersion !== 1 || value.kind !== 'qqj-chat-identity-binding'
    || value.chatId !== expectedChatId || !isUuid(value.chatId)
    || !value.owner || typeof value.owner !== 'object'
    || !String(value.owner.hostChatId ?? '') || !String(value.owner.characterLocator ?? '') || !String(value.owner.personaLocator ?? '')
    || !['preparing', 'ready'].includes(value.state)
    || (value.sourceChatId !== null && !isUuid(value.sourceChatId))) {
    throw errorWith('QQJ_CHAT_BINDING_INVALID', '聊天身份认领记录损坏，请复制状态诊断反馈。');
  }
  return Object.freeze({ data: value, revision: envelope.revision });
}

export function createChatIdentityCoordinator({ client, persist = persistChatId, persistFile = persistChatFile, readTargetFile = null,
  branchHooks = null, projectRecovered = null,
  freshUuid = newUuid, listHostChats = null, initializeBranch = null, now = () => new Date() } = {}) {
  if (!client?.get || !client?.put || typeof persist !== 'function' || typeof freshUuid !== 'function') throw new TypeError('聊天身份协调器参数无效');
  const key = id => `${BINDING_PREFIX}${id}`;
  const nowIso = () => now().toISOString();
  const assertCurrent = signal => { if (signal?.aborted) throw Object.assign(new Error('聊天身份准备已停止。'), { name: 'AbortError' }); };
  // A host write can land even when the response never arrives. Keep only its
  // expected ID and the plugin markers needed to project a confirmed copy.
  const unconfirmed = new WeakMap();
  let sequence = Promise.resolve();
  const serialized = (task, signal) => { const result = sequence.then(() => { assertCurrent(signal); return task(); }); sequence = result.catch(() => {}); return result; };
  async function read(id) {
    try { return validateBindingEnvelope(await client.get(CHAT_IDENTITY_COLLECTION, key(id)), id); }
    catch (error) { if (error?.status === 404) return null; throw error; }
  }
  async function auxiliaryRead(id) { try { return await read(id); } catch { return null; } }
  async function publishAuxiliary(record, previous = null) {
    try { return validateBindingEnvelope(await client.put(CHAT_IDENTITY_COLLECTION, key(record.chatId), record, previous?.revision ?? 0), record.chatId); }
    catch { return null; }
  }
  async function prepareNow(raw, host, { signal, getTaskInputs, taskInputs, onProgress, onBranchPrepared, joined } = {}) {
    const owner = ownerFrom(host);
    const uncertain = unconfirmed.get(raw.chatMetadata);
    const pending = sameOwner(uncertain?.owner, owner) ? uncertain : null;
    if (pending && (host.chatId ?? null) !== pending.previousId && host.chatId !== pending.id) {
      throw errorWith('QQJ_HOST_SAVE_UNCONFIRMED', '当前聊天身份已变化，请重新打开聊天核对。');
    }
    let initialTargetFile;
    let qqj = raw.chatMetadata?.qianqianjie;
    // A missing or legacy page capture is derived input; the fixed file header
    // decides the identity before any new identity or binding can be written.
    if (readTargetFile && (pending || !isUuid(host.chatId) || qqj?.schemaVersion !== 2)) {
      try { initialTargetFile = await readTargetFile(raw, host, { signal }); }
      catch (error) {
        if (pending?.existing || !(error?.missing === true || error?.status === 404) || isUuid(host.chatId)) throw error;
        initialTargetFile = null;
      }
      assertCurrent(signal);
      if (initialTargetFile) {
        qqj = initialTargetFile.header.chat_metadata.qianqianjie;
        if (pending && qqj?.chatId === pending.id && sameOwner(qqj.file, owner)) {
          if (pending.captured && projectRecovered) {
            projectRecovered(raw, host, pending.captured, initialTargetFile, pending.id);
          }
          const metadata = initialTargetFile.header.chat_metadata;
          if (Object.hasOwn(metadata, 'integrity')) raw.chatMetadata.integrity = metadata.integrity;
          else delete raw.chatMetadata.integrity;
          if (pending.branch) {
            raw.chatMetadata.qianqianjie = { ...qqj };
            await finishBranch(owner, pending.branch, onBranchPrepared);
            return pending.id;
          }
        } else if (pending && (qqj?.chatId ?? null) !== pending.previousId) {
          throw errorWith('QQJ_HOST_SAVE_UNCONFIRMED', '酒馆存档中的聊天身份已变化，请重新打开聊天核对。');
        }
        raw.chatMetadata ??= {};
        if (qqj === undefined) delete raw.chatMetadata.qianqianjie;
        else raw.chatMetadata.qianqianjie = { ...qqj };
      }
    }
    const inputs = () => {
      const value = taskInputs ?? getTaskInputs?.() ?? null;
      if (value && initialTargetFile !== undefined) value.initialTargetFile = initialTargetFile;
      return value;
    };
    let storedId = isUuid(qqj?.chatId) && [1, 2].includes(qqj.schemaVersion) ? qqj.chatId : null;
    if (!storedId) {
      const id = pending?.id ?? freshUuid();
      await persist(raw, id, inputs(), signal);
      return id;
    }
    const binding = qqj.file?.hostChatId ? null : await auxiliaryRead(storedId);
    const hint = qqj.file ?? binding?.data?.owner;
    // A renamed card can retain the old locator. Only a surviving original with
    // this exact identity proves that the new card holds an independent copy.
    if (hint?.characterLocator && hint.characterLocator !== owner.characterLocator && hint.hostChatId && listHostChats && readTargetFile) {
      const originals = await listHostChats(hint.characterLocator, { signal });
      assertCurrent(signal);
      if (originals.includes(hint.hostChatId)) {
        const original = await readTargetFile(raw, { ...host, hostChatId: hint.hostChatId, characterAvatar: hint.characterLocator }, { signal });
        assertCurrent(signal);
        if (original.header.chat_metadata.qianqianjie?.chatId === storedId) {
          const id = pending?.id ?? freshUuid();
          await persist(raw, id, { ...inputs(), independentFrom: storedId }, signal);
          return id;
        }
      }
    }
    if (qqj.file?.hostChatId === owner.hostChatId) {
      await persistFile(raw, host, signal);
      if (branchHooks?.needsParent(storedId)) {
        const parent = (await auxiliaryRead(storedId))?.data;
        assertCurrent(signal);
        if (parent?.state === 'ready' && sameOwner(parent.owner, owner)) branchHooks.inherit(parent.sourceChatId, storedId);
      }
      return storedId;
    }
    const resume = binding?.data?.state === 'preparing' && sameOwner(binding.data.owner, owner)
      && isUuid(binding.data.sourceChatId) && storedId === await deterministicUuid(['qqj-chat-independent-v2', binding.data.sourceChatId, owner.hostChatId, owner.characterLocator]);
    let branching = false, names;
    if (hint?.hostChatId && hint.hostChatId !== owner.hostChatId && listHostChats) {
      names = await listHostChats(owner.characterLocator, { signal });
      assertCurrent(signal);
      branching = Array.isArray(names) && names.includes(owner.hostChatId) && names.includes(hint.hostChatId);
    }
    if (branching && readTargetFile && initialTargetFile === undefined) {
      initialTargetFile = await readTargetFile(raw, host, { signal });
      assertCurrent(signal);
      const priorId = storedId;
      const previousToken = raw.chatMetadata?.integrity;
      qqj = initialTargetFile.header.chat_metadata.qianqianjie;
      raw.chatMetadata ??= {};
      if (qqj === undefined) delete raw.chatMetadata.qianqianjie;
      else raw.chatMetadata.qianqianjie = { ...qqj };
      storedId = isUuid(qqj?.chatId) && [1, 2].includes(qqj.schemaVersion) ? qqj.chatId : null;
      if (joined?.id === storedId && storedId && storedId !== priorId && sameOwner(qqj.file, owner)
        && previousToken === joined.file.header.chat_metadata.integrity) {
        branchHooks.project(raw, host, joined.file.chat, initialTargetFile, storedId);
      }
      if (!storedId) {
        const id = pending?.id ?? freshUuid(); await persist(raw, id, inputs(), signal); return id;
      }
      // A file already carrying its own identity is an ordinary read, even if
      // the page still carried a parent's identity before this fixed read.
      const sourceFile = qqj.file?.hostChatId ?? (storedId === priorId ? hint?.hostChatId : null);
      branching = Boolean(sourceFile && sourceFile !== owner.hostChatId && names.includes(sourceFile));
    }
    if (!branching && !resume) {
      await persistFile(raw, host, signal);
      return storedId;
    }
    if (!initializeBranch) throw errorWith('QQJ_CHAT_BRANCH_INITIALIZER_UNAVAILABLE', '聊天分支记忆继承尚未接入。');
    const sourceId = resume ? binding.data.sourceChatId : storedId;
    return copyBranch(raw, host, sourceId, { signal, inputs, resume, binding, onProgress, onBranchPrepared });
  }
  async function copyBranch(raw, host, sourceId, { signal, inputs, resume, binding, onProgress, onBranchPrepared, checkCheckpoint }) {
    const owner = ownerFrom(host);
    const parts = ['qqj-chat-independent-v2', sourceId, owner.hostChatId, owner.characterLocator];
    // TT gives a replacement checkpoint its own integrity token, even at the same filename.
    const metadata = raw.chatMetadata;
    if (branchHooks && metadata?.main_chat && isUuid(metadata.integrity)) parts.push(metadata.integrity);
    let targetId = resume ? binding.data.chatId : await deterministicUuid(parts);
    let prepared = resume ? binding : await auxiliaryRead(targetId);
    if (!resume && prepared?.data.state === 'ready') { targetId = freshUuid(); prepared = null; }
    if (!prepared) prepared = await publishAuxiliary(bindingRecord({ chatId: targetId, owner, state: 'preparing', sourceChatId: sourceId, createdAt: nowIso() }));
    const branch = { sourceId, targetId, prepared };
    let initialized;
    try {
      initialized = await initializeBranch({ raw, host, sourceChatId: sourceId, targetChatId: targetId,
        createdAt: prepared?.data.createdAt ?? nowIso(), signal, taskInputs: inputs(), onProgress, checkCheckpoint });
      assertCurrent(signal);
      if (checkCheckpoint && initialized?.persistedIdentity !== targetId) throw errorWith('QQJ_CHECKPOINT_UNSAVED', '检查点身份尚未写入。');
      if (initialized?.persistedIdentity !== targetId) await persist(raw, targetId, inputs(), signal);
    } catch (error) {
      if (error?.pendingIdentity === targetId) error.pendingBranch = branch;
      throw error;
    }
    await finishBranch(owner, branch, initialized?.status === 'inherited' ? onBranchPrepared : null);
    return targetId;
  }
  async function finishBranch(owner, { sourceId, targetId, prepared }, onBranchPrepared) {
    await publishAuxiliary(bindingRecord({ chatId: targetId, owner, sourceChatId: sourceId, createdAt: prepared?.data.createdAt ?? nowIso() }), prepared);
    branchHooks?.inherit(sourceId, targetId);
    onBranchPrepared?.();
  }
  let checkpoint;
  function prepare(raw, host, options = {}) {
    const open = joined => serialized(async () => {
      let captured = options.taskInputs;
      const getTaskInputs = () => captured ??= options.getTaskInputs?.();
      try {
        const result = await prepareNow(raw, host, { ...options, joined, getTaskInputs });
        unconfirmed.delete(raw.chatMetadata);
        return result;
      } catch (error) {
        if (error?.pendingIdentity && raw.chatMetadata) {
          const previousId = captured?.chatMetadata?.qianqianjie?.chatId ?? host.chatId ?? null;
          unconfirmed.set(raw.chatMetadata, { id: error.pendingIdentity, previousId, owner: ownerFrom(host), branch: error.pendingBranch,
            existing: captured?.initialTargetFile !== null || Boolean(previousId),
            captured: previousId && previousId !== error.pendingIdentity ? snapshotChatQqjData(captured?.chat) : null });
        }
        throw error;
      }
    }, options.signal);
    // Wait outside the foreground queue. Opening another chat never waits for this copy.
    if (!checkpoint || !sameOwner(ownerFrom(host), checkpoint.owner)) return open();
    const { promise, file } = checkpoint;
    return promise.then(id => open({ id, file }), () => open());
  }
  function prepareCheckpoint({ host, taskInputs, checkCheckpoint, signal }) {
    if (!branchHooks || checkpoint || !checkCheckpoint) return Promise.resolve(false);
    const owner = ownerFrom(host);
    const promise = (async () => {
      const names = await listHostChats(owner.characterLocator, { signal });
      assertCurrent(signal);
      const file = taskInputs.initialTargetFile;
      checkCheckpoint(file);
      const raw = { chat: file.chat, chatMetadata: file.header.chat_metadata };
      if (!names.includes(owner.hostChatId) || !names.includes(raw.chatMetadata.main_chat)) return false;
      return copyBranch(raw, host, host.chatId, { signal, inputs: () => taskInputs, checkCheckpoint });
    })().finally(() => { checkpoint = null; });
    checkpoint = { owner, promise, file: taskInputs.initialTargetFile };
    return promise;
  }
  async function renameCharacterNow(oldValue, newValue, signal) {
    const oldLocator = String(oldValue ?? '');
    const newLocator = String(newValue ?? '');
    if (!oldLocator || !newLocator || oldLocator === newLocator) {
      throw errorWith('QQJ_CHARACTER_RENAME_EVIDENCE_INVALID', '角色改名证据无效，未修改聊天身份。');
    }
    if (typeof client.list !== 'function') throw errorWith('QQJ_CHARACTER_RENAME_UNAVAILABLE', '聊天身份后端不支持角色改名迁移。');
    const listed = await client.list(CHAT_IDENTITY_COLLECTION, { signal });
    assertCurrent(signal);
    if (!Array.isArray(listed)) throw errorWith('QQJ_CHARACTER_RENAME_LIST_INVALID', '角色改名时无法读取聊天身份列表。');
    let migratedCount = 0;
    let skippedCount = 0;
    for (const envelope of listed) {
      if (envelope?.data?.owner?.characterLocator !== oldLocator) continue;
      const chatId = envelope?.data?.chatId;
      const binding = validateBindingEnvelope(envelope, chatId);
      if (envelope.recordId !== undefined && envelope.recordId !== key(chatId)) {
        throw errorWith('QQJ_CHAT_BINDING_INVALID', '聊天身份认领记录损坏，已停止读写以避免串档。');
      }
      const write = current => {
        const next = Object.freeze({
          ...current.data,
          owner: { ...current.data.owner, characterLocator: newLocator },
          updatedAt: nowIso(),
        });
        return client.put(CHAT_IDENTITY_COLLECTION, key(chatId), next, current.revision, { signal });
      };
      try {
        validateBindingEnvelope(await write(binding), chatId);
        migratedCount += 1;
        continue;
      } catch (error) {
        if (error?.status !== 409) throw error;
      }
      let winner = await read(chatId);
      assertCurrent(signal);
      if (!winner) throw errorWith('QQJ_CHARACTER_RENAME_CONFLICT', '角色改名迁移冲突且无法读取胜出记录。');
      if (winner.data.owner.characterLocator === newLocator) continue;
      if (winner.data.owner.characterLocator !== oldLocator) {
        skippedCount += 1;
        continue;
      }
      try {
        validateBindingEnvelope(await write(winner), chatId);
        migratedCount += 1;
        continue;
      } catch (error) {
        if (error?.status !== 409) throw error;
      }
      winner = await read(chatId);
      assertCurrent(signal);
      if (winner?.data.owner.characterLocator === newLocator) continue;
      if (winner && winner.data.owner.characterLocator !== oldLocator) {
        skippedCount += 1;
        continue;
      }
      throw errorWith('QQJ_CHARACTER_RENAME_CONFLICT', '角色改名迁移持续冲突，未覆盖胜出记录。');
    }
    return Object.freeze({ status: 'migrated', migratedCount, skippedCount });
  }
  function renameCharacter(oldLocator, newLocator, { signal } = {}) {
    return serialized(() => renameCharacterNow(oldLocator, newLocator, signal), signal);
  }

  function rename(raw, host, options = {}) { return prepare(raw, host, options); }
  return Object.freeze({ prepare, prepareCheckpoint, rename, renameCharacter, read });
}
