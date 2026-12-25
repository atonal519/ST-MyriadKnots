import { sizeOf } from '../../src/tt-pages.js';

// TT-Sync 2.6.0 contract/{plan,dataset,manifest,sync}.rs, core/dataset/profile.rs.
// A complete synthetic default dataset request, not a captured user's LAN session.
const selection = { policy_version: 1, dataset_ids: [
  "agent.llm_connections",
  "agent.persistent_state",
  "agent.profiles",
  "agent.run_journal",
  "agent.skills",
  "character.avatars",
  "character.cards",
  "chat.character.history",
  "chat.group.history",
  "chat.group.metadata",
  "extensions.local",
  "extensions.sources",
  "extensions.store",
  "extensions.third_party",
  "media.assets",
  "media.backgrounds",
  "media.user_images",
  "preset.kobold",
  "preset.novelai",
  "preset.openai",
  "preset.textgen",
  "prompt.context",
  "prompt.instruct",
  "prompt.reasoning",
  "prompt.sysprompt",
  "quick.replies",
  "settings.appearance",
  "settings.core",
  "settings.layout",
  "settings.presets",
  "ui.moving",
  "ui.themes",
  "user.files",
  "user.workflows",
  "world.info"
] };
const prefix = '_tauritavern/extension-store/';
const utf = new TextEncoder();
export function snapshot(files, chats = [], mtime = 1797984000000) {
  const snap = new Map();
  const add = (path, value) => snap.set(path, { value, size_bytes: utf.encode(value).length, modified_ms: mtime });
  add('default-user/settings.json', '{}');
  add('default-user/characters/test.png', 'synthetic-character');
  for (const raw of chats) {
    const lines = [{ chat_metadata: raw.chatMetadata }, ...raw.chat].map(v => JSON.stringify(v));
    add('default-user/chats/test/' + raw.chatId + '.jsonl', lines.join('\n') + '\n');
  }
  for (const [k, v] of files) {
    const [ns, table, key] = k.split('/');
    add(prefix + ns + '/kv/' + table + '/' + key + '.json', JSON.stringify(v));
  }
  return snap;
}
export function storage(snap) {
  return new Map([...snap].filter(([k]) => k.startsWith(prefix)).map(([path, file]) =>
    [path.slice(prefix.length, -5).replace('/kv/', '/'), JSON.parse(file.value)]));
}
export function request(snap, side = 'pull', mode = 'Incremental', policy = 'exact') {
  const entries = [...snap].map(([path, { size_bytes, modified_ms }]) => ({ path, size_bytes, modified_ms }));
  return { mode, overwrite_policy: policy, selection, [side === 'pull' ? 'target_manifest' : 'source_manifest']: { entries } };
}
export function measure(files, chats) {
  const snap = snapshot(files, chats);
  const push = request(snap, 'push'), pull = request(snap);
  return { files: files.size, bytes: [...files.values()].reduce((s, v) => s + sizeOf(v), 0),
    manifestFiles: snap.size, pullBody: sizeOf(pull), pushBody: sizeOf(push) };
}
// Single-direction file plan. No simulated record merge, no magical conflict resolution.
export function replicate(source, target, mode = 'Incremental', policy = 'exact') {
  const result = new Map(target), removed = [], transferred = [];
  for (const [path, value] of source) {
    const prior = target.get(path);
    if (prior && (prior.size_bytes === value.size_bytes && prior.modified_ms === value.modified_ms ||
      policy === 'prefer-newer' && prior.modified_ms > value.modified_ms)) continue;
    result.set(path, value); transferred.push(path);
  }
  if (mode === 'Mirror') for (const key of target.keys()) if (!source.has(key)) {
    removed.push(key); result.delete(key);
  }
  return { result, removed, transferred };
}
