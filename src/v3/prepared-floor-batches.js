// Private experiment. Only an explicitly registered synthetic store participates.
export const preparedFloorBatchSizes = new WeakMap();

export async function persistFloorBatches(store, floors, limit, signal, check) {
  if (!Number.isSafeInteger(limit) || limit < 2 || limit > 64) throw new RangeError('Invalid floor batch size');
  for (let i = 0; i < floors.length; i += limit) {
    check();
    const batch = floors.slice(i, i + limit);
    // The store enforces the 1 MiB envelope and confirms partial successes.
    // Check freshness at each internal packet boundary, including fallbacks.
    const results = await store.putRecords(batch, { signal, onProgress: check });
    if (Array.isArray(results) && results.some(item => item?.status === 'conflict')) {
      throw Object.assign(new Error('聊天记忆记录发生冲突，无法完成保存。'), { code: 'V3_STAGED_CONFLICT' });
    }
    if (!Array.isArray(results) || results.length !== batch.length || !batch.every((row, index) =>
      results[index]?.recordId === store.recordKey(row) && ['saved', 'reused'].includes(results[index]?.status))) {
      throw Object.assign(new Error('楼层批量保存结果不完整。'), { code: 'V3_STORE_BATCH_RESPONSE_INVALID' });
    }
    check();
  }
}
