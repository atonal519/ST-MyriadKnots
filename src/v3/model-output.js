import { parseJsonOutput } from '../compact-api-client.js';

export const MODEL_FIELD_CONFLICT = Symbol('modelFieldConflict');
export const isModelObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function modelOutputValue(result) {
  for (const key of ['jsonData', 'textData', 'responseText']) {
    const value = result?.[key];
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.trim())) return value;
  }
  // data is also a business wrapper. Treat it as a transport field only on an otherwise transport-only result.
  if (isModelObject(result) && Object.hasOwn(result, 'data')
    && Object.keys(result).every(key => ['data', 'jsonData', 'textData', 'responseText', 'taskMetadata', 'finishReason'].includes(key))) return result.data;
  return result;
}

export function modelOutputFinishReason(result) {
  return result?.taskMetadata?.finishReason ?? result?.finishReason;
}

export function stableModelValue(value) {
  if (Array.isArray(value)) return `[${value.map(stableModelValue).join(',')}]`;
  if (isModelObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableModelValue(value[key])}`).join(',')}}`;
  return value === MODEL_FIELD_CONFLICT ? '<conflicting-field>' : JSON.stringify(value);
}

// Only each caller's named fields and immediate known wrappers are considered.
export function normalizeModelFields(packet, fields, wrappers = []) {
  if (!isModelObject(packet)) return packet;
  const scopes = [packet, ...wrappers.map(key => packet[key]).filter(isModelObject)];
  const normalized = { ...packet };
  for (const [canonical, ...aliases] of fields) {
    const values = scopes.flatMap(scope => [canonical, ...aliases].filter(key => Object.hasOwn(scope, key)).map(key => scope[key]));
    if (!values.length) continue;
    const signature = stableModelValue(values[0]);
    normalized[canonical] = values.every(value => stableModelValue(value) === signature) ? values[0] : MODEL_FIELD_CONFLICT;
  }
  return normalized;
}

export function readModelTaskPacket(result, fields, wrappers = ['result', 'data']) {
  const output = modelOutputValue(result);
  const packet = parseJsonOutput(output, { finishReason: modelOutputFinishReason(result) });
  return normalizeModelFields(packet, fields, wrappers);
}
