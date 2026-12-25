function jsonObjectCopy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const copy = JSON.parse(JSON.stringify(value));
    return copy && typeof copy === 'object' && !Array.isArray(copy) && Object.keys(copy).length
      ? copy
      : null;
  } catch {
    return null;
  }
}

export function copyFloorVariableReference(value) {
  return jsonObjectCopy(value);
}

export function captureFloorVariableReference(snapshot, floor) {
  const messageIndex = floor?.hostLocator?.messageIndex;
  if (!Number.isSafeInteger(messageIndex) || messageIndex < 0) return null;
  const message = snapshot?.chat?.[messageIndex];
  if (!message || typeof message !== 'object' || message.is_user !== false) return null;
  const selectedSwipeIndex = Number.isSafeInteger(message.swipe_id)
    ? message.swipe_id
    : (Number.isSafeInteger(floor?.hostLocator?.selectedSwipeIndex) ? floor.hostLocator.selectedSwipeIndex : 0);
  if (Number.isSafeInteger(floor?.hostLocator?.selectedSwipeIndex)
    && floor.hostLocator.selectedSwipeIndex !== selectedSwipeIndex) return null;
  const slots = message.variables;
  if (!slots || typeof slots !== 'object') return null;
  return jsonObjectCopy(slots[selectedSwipeIndex]);
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const child = (value, key) => record(value) && Object.hasOwn(value, key) ? value[key] : undefined;

// 只有同一路径的值全部已有时，才能整块省略显示副本。数组和空对象要整体相同。
function repeatedDisplay(display, stat, delta) {
  if (Array.isArray(display)) {
    const value = JSON.stringify(display);
    return Array.isArray(stat) && value === JSON.stringify(stat) || Array.isArray(delta) && value === JSON.stringify(delta);
  }
  if (!record(display)) return display === stat || display === delta;
  const keys = Object.keys(display);
  if (!keys.length) return record(stat) && !Object.keys(stat).length || record(delta) && !Object.keys(delta).length;
  return keys.every(key => repeatedDisplay(display[key], child(stat, key), child(delta, key)));
}

export function auxiliaryStateSnapshotForPrompt(snapshot) {
  if (!record(snapshot) || !record(snapshot.stat_data)) return snapshot;
  const { schema, display_data: display, stat_data: stat, delta_data: delta } = snapshot;
  const structuralSchema = record(schema) && schema.type === 'object' && record(schema.properties);
  const duplicateDisplay = record(display) && repeatedDisplay(display, stat, delta);
  if (!structuralSchema && !duplicateDisplay) return snapshot;
  const projected = { ...snapshot };
  if (structuralSchema) delete projected.schema;
  if (duplicateDisplay) delete projected.display_data;
  return projected;
}
