import { parseJsonOutput, stripLeadingJsonThought } from '../compact-api-client.js';

// Both consumers receive the same complete outer packet; each still validates its own domain.
export function readCombinedPacket(result) {
  try {
    const candidate = result?.jsonData ?? result?.textData ?? result?.responseText ?? result?.data ?? result;
    const finishReason = result?.taskMetadata?.finishReason ?? result?.finishReason;
    const value = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
    const packet = parseJsonOutput(value, { finishReason });
    if (typeof candidate === 'string') {
      const unwrapped = stripLeadingJsonThought(candidate).replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim();
      // Do not turn an unfinished outer envelope into two completed tasks by repairing its closing symbol.
      try { JSON.parse(unwrapped); }
      catch { throw Object.assign(new Error('组合回复不是完整的单个 JSON 对象。'), { code: 'QQJ_COMBINED_INVALID' }); }
    }
    if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw Object.assign(new Error('组合回复格式无效。'), { code: 'QQJ_COMBINED_INVALID' });
    return packet;
  } catch (error) {
    error.retryableRecognitionFormat = true;
    error.taskMetadata ??= result?.taskMetadata;
    throw error;
  }
}
