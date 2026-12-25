export const RECORD_BATCH_SIZE = 128;
export const LONG_LIST_SIZE = 512;

export function yieldToHost() {
  if (typeof globalThis.scheduler?.yield === 'function') return globalThis.scheduler.yield();
  if (typeof globalThis.MessageChannel === 'function') return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
    port2.postMessage(null);
  });
  return new Promise(resolve => setTimeout(resolve, 0));
}

// 每轮验图独立校验，先保持输入顺序收齐本批，再把主线程还给宿主。
export async function validateRecordBatches(records, validate) {
  if (records.length < LONG_LIST_SIZE) return validate(records);
  const results = [];
  for (let start = 0; start < records.length; start += RECORD_BATCH_SIZE) {
    if (start) await yieldToHost();
    results.push(...await validate(records.slice(start, start + RECORD_BATCH_SIZE)));
  }
  return results;
}
