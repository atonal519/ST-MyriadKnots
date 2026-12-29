import { recallPeopleDirectory } from './recall-people.js';

// 被校准过的对象和可见性均取有效投影。主题只能关联历史证据，不能给现态补目标。
export function cseContinuity(context) {
  const lanes = new Map(), terms = new WeakMap();
  const people = recallPeopleDirectory(context.entityById.values());
  const names = [...people.byName.keys()].filter(name => name.length > 1).sort((a, b) => b.length - a.length);
  const lane = value => JSON.stringify([value.subjectEntityId, value.layer]);
  for (const state of context.states) {
    const key = lane(state);
    if (!lanes.has(key)) lanes.set(key, []);
    lanes.get(key).push(state);
  }
  // 同一话题须跨过转折前后两侧，并且能够单独在后来保存的状态正文中定位。
  function phrases(side) {
    if (terms.has(side)) return terms.get(side);
    const result = new Set();
    let body = side.text.normalize('NFKC').toLocaleLowerCase('zh-CN');
    for (const name of names) {
      if (body.includes(name)) body = body.replaceAll(name, ' ');
    }
    for (const run of body.match(/[\p{Script=Han}]+|[\p{Script=Latin}\p{N}_]+/gu) ?? []) {
      const units = [...run];
      const width = /\p{Script=Han}/u.test(run) ? 3 : units.length;
      for (let i = 0; i <= units.length - width; i++) {
        const term = units.slice(i, i + width).join('');
        if (term.length >= 3) result.add(term);
      }
    }
    terms.set(side, result);
    return result;
  }
  const results = new WeakMap();
  return change => {
    if (results.has(change)) return results.get(change);
    const { before, after, assistantSeq } = change;
    if (!before || !after || !Number.isSafeInteger(assistantSeq) || (before.towardEntityId ?? null) !== (after.towardEntityId ?? null)) return null;
    const current = lanes.get(lane(change));
    if (!current?.length) return null;
    const shared = [...phrases(after)].filter(term => phrases(before).has(term));
    const matches = [];
    for (const state of current) {
      if (!Number.isSafeInteger(state.sourceAssistantSeq) || state.sourceAssistantSeq <= assistantSeq) continue;
      const sameId = state.stateId && state.stateId === after.stateId;
      if (state.towardEntityId !== after.towardEntityId) {
        if (state.towardEntityId || !after.towardEntityId || !people.mentions(state.text).has(after.towardEntityId)) continue;
      }
      if (!sameId && !shared.length) continue;
      const overlap = shared.filter(term => phrases(state).has(term)).length;
      if (sameId || overlap) matches.push({ state, sameId, overlap });
    }
    matches.sort((a, b) => Number(b.sameId) - Number(a.sameId)
      || b.overlap - a.overlap || b.state.sourceAssistantSeq - a.state.sourceAssistantSeq);
    const latest = matches[0]?.state ?? null;
    results.set(change, latest);
    return latest;
  };
}
