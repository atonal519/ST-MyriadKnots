import { parseJsonOutput } from '../compact-api-client.js';
import { modelOutputFinishReason, modelOutputValue, normalizeModelFields } from './model-output.js';

// Both consumers receive the same complete outer packet; each still validates its own domain.
export function readCombinedPacket(result, branches = []) {
  try {
    const candidate = modelOutputValue(result);
    const finishReason = modelOutputFinishReason(result);
    const value = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
    const packet = parseJsonOutput(value, { finishReason, allowRepair: false });
    if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw Object.assign(new Error('组合回复格式无效。'), { code: 'QQJ_COMBINED_INVALID' });
    return normalizeModelFields(packet, branches, ['result', 'data']);
  } catch (error) {
    error.retryableRecognitionFormat = true;
    error.taskMetadata ??= result?.taskMetadata;
    throw error;
  }
}
