// Logical TT store with deterministic contention, in batches of eight.
// The split below reproduces aggregate waits, not the actual order of callers.
export function queuedTimeFixture({ createTimeStore, headId, clock, size = 47 }) {
  const chatId = 'synthetic';
  const ids = Array.from({ length: size }, (_, i) => 'v3-time-batch-' + i);
  const head = { chatId, schemaVersion: 1, batchIds: ids.slice() };
  const batch = id => ({ id, chatId, schemaVersion: 1, label: 'checked-' + id });
  const envelope = data => ({ revision: 1, generationId: 'g1', data });
  const records = new Map(ids.map(id => [id, envelope(batch(id))]));
  records.set(headId, envelope(head));
  const calls = { heads: 0, reads: [], windows: 0, writes: 0 };
  const client = {
    async get(collection, id) {
      if (collection !== 'chat-' + chatId || id !== headId) throw Error('unexpected head');
      calls.heads++;
      return structuredClone(records.get(id));
    },
    async put(collection, id, data, expected) {
      if (collection !== 'chat-' + chatId || expected !== (records.get(id)?.revision ?? 0)) throw Error('conflict');
      calls.writes++;
      const saved = { ...envelope(structuredClone(data)), revision: expected + 1 };
      records.set(id, saved);
      return structuredClone(saved);
    },
    async getMany(collection, keys, { ttBatch }) {
      if (collection !== 'chat-' + chatId) throw Error('wrong collection');
      calls.reads.push(...keys);
      for (let i = 0; i < keys.length; i += 8) {
        const meter = ttBatch.window();
        meter.mark('queued');
        if (clock.busy) clock.now += 2068;
        meter.mark('entered');
        for (const key of keys.slice(i, i + 8)) meter.issue(key);
        if (clock.busy) clock.now += calls.windows === 5 ? 452 : 451;
        calls.windows++;
        meter.returned();
        meter.mark('leaving');
      }
      return keys.map(recordId => records.has(recordId)
        ? { recordId, status: 200, envelope: structuredClone(records.get(recordId)) }
        : { recordId, status: 404 });
    },
  };
  const store = createTimeStore({ client });
  const reset = () => { calls.heads = 0; calls.reads = []; calls.windows = 0; calls.writes = 0; };
  const append = async () => {
    const old = records.get(headId);
    const id = 'v3-time-batch-' + old.data.batchIds.length;
    await store.putBatch(chatId, batch(id));
    await store.putHead(chatId, { ...old.data, batchIds: [...old.data.batchIds, id] }, old.revision);
    return id;
  };
  return { store, client, calls, records, append, reset, chatId, head, ids, batch };
}
