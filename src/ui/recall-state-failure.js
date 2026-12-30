// Only known categories, ordinal positions and version numbers may reach the UI.
const mismatchText = Object.freeze({
  subject: '当前记忆中找不到对应人物',
  missing: '当前记忆中找不到对应状态',
  scope: '状态的可见范围、对象或来源类型有变化',
  content: '状态内容或依据有变化',
  quantity: '状态量化值有变化',
  source: '状态的来源楼有变化',
  ambiguous: '存在多个可能的状态引用',
  migration: '迁移档中的状态引用无法确认',
  reference: '状态引用已变，无法确认可安全替换',
});

export function stateMismatchCode(failure) {
  if (failure?.step !== 'selectedReference' || failure.reason !== 'changed' || failure.reference?.kind !== 'state') return null;
  const code = failure.stateMismatch;
  return typeof code === 'string' && Object.hasOwn(mismatchText, code) ? code : null;
}

export function stateMismatchText(code) {
  return typeof code === 'string' && Object.hasOwn(mismatchText, code) ? mismatchText[code] : '';
}

export function stateFailureDetail(record) {
  const failure = record?.finalVerification?.failure;
  if (record?.status !== 'stale' || failure?.step !== 'selectedReference'
    || failure.reason !== 'changed' || failure.reference?.kind !== 'state') return null;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const source = record.sourceVerification, from = source?.selectedSource?.revision, to = source?.checkedRoot?.revision;
  const version = count(from) && count(to) && from !== to ? `记忆版本 ${from} → ${to}。` : '';
  const index = failure.reference.index;
  const which = count(index) ? `已选的第 ${index + 1} 条人物状态` : '已选人物状态';
  const problem = stateMismatchText(stateMismatchCode(failure));
  const retry = record.hostStop === 'requested' ? '请等记忆和人物状态更新完成后再重试。'
    : ['failed', 'unavailable'].includes(record.hostStop) ? '请先手动停止正文，等记忆和人物状态更新完成后再重试。' : '';
  return `${version}${which}未通过复核${problem ? '，' + problem : ''}。本轮未注入记忆。${retry}`;
}
