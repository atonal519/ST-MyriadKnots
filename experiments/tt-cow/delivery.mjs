// Dry run only. Exercise TT's incremental file selection against BOTH targets.
// A transfer to a stale/partial destination must not be published just because
// the conflict copy was readable in the staging area.
import { snapshot, storage, replicate } from './sync.mjs';
import { recover, imageId } from './reconcile.mjs';
import { context } from './fixture.mjs';

export async function simulateDelivery(candidate, targets) {
  const latest = targets.reduce((time, target) => {
    for (const file of target.values()) time = Math.max(time, file.modified_ms);
    return time;
  },0);
  if (!Number.isSafeInteger(latest + 1)) throw Error('Invalid staging timestamp');
  const proposed = snapshot(candidate.files, candidate.chats, latest + 1);
  if (await imageId(proposed) !== candidate.outgoing) throw Error('Unreviewed candidate');
  const displaced = new Set(candidate.backups.flatMap(b => b.displaced)
    .map(key => '_tauritavern/extension-store/' + key.replace('/', '/kv/') + '.json'));
  const results = [];
  for (const target of targets) {
    const source = new Map(), quarantined = new Map(), staging = new Map(target);
    // Only previously reviewed conflict-table files can leave the staging copy.
    // Return the exact original bytes separately, outside the sync candidate.
    for (const [key, file] of target) if (!proposed.has(key)) {
      if (!displaced.has(key)) throw Error('Target has extra files, no automatic deletion');
      quarantined.set(key, file);
      staging.delete(key);
    }
    const current = await imageId(target);
    if (current !== candidate.outgoing && !candidate.inputs.includes(current)) throw Error('Stale target');
    for (const [path, file] of proposed) {
      const old = target.get(path);
      // Equal length is inconclusive. Unchanged content keeps its old stamp.
      source.set(path, old?.value === file.value ? old : file);
    }
    const { result, transferred } = replicate(source,staging,'Incremental','exact');
    if (result.size !== proposed.size) throw Error('Target has extra files, no automatic deletion');
    for (const [key,file] of proposed) {
      if (result.get(key)?.value !== file.value) throw Error('Delivery incomplete');
    }
    const chats = candidate.chats.map(({ chatId }) => {
      const path = 'default-user/chats/test/' + chatId + '.jsonl';
      const [head,...chat] = result.get(path).value.trimEnd().split('\n').map(JSON.parse);
      const raw = context(head.chat_metadata.qianqianjie.chatId, chatId, chat);
      raw.chatMetadata = head.chat_metadata;
      return raw;
    });
    const checked = await recover({ files:storage(result), chats },[]);
    results.push({ ...checked, transferred, quarantined, result });
  }
  return results;
}
