import { publicErrorMessage } from '../public-error.js';

const countCopy = (scope, plan) => scope === 'memories'
  ? [plan.memories && `${plan.memories} 条记忆`, plan.recent && `${plan.recent} 条近期事项`].filter(Boolean).join('、')
  : `${plan.events} 条事件`;

// 复用当前搜索词，输入和保存状态跟着所属页签及聊天走。
export function createHistoryReplace({ scope, runtime, element, confirm }) {
  const memories = scope === 'memories', name = memories ? '千结' : '千事';
  const hint = memories ? '替换本聊天的摘要、时间地点、关键原文及近期事项，区分大小写。'
    : '替换本聊天的千事，含待办、关联进展和跟进复核，区分大小写。已绑定的人物称呼只接受该人物的已登记别名。';
  const fresh = () => ({ open: false, value: '', message: '', busy: false });
  let state = fresh(), sync = null;
  function attach(search, { query, current, blocked, saved }) {
    if (typeof runtime.previewTextReplacement !== 'function' || typeof runtime.applyTextReplacement !== 'function' || !confirm) return;
    const owner = state;
    const toggle = element('button', 'secondary-action qqj-replace-toggle', '替换');
    toggle.type = 'button';
    const row = element('div', 'qqj-replace-row');
    const input = element('input', 'settings-input qqj-history-search-input qqj-replace-input');
    input.type = 'text'; input.value = owner.value; input.placeholder = '替换为（留空则删除匹配文字）';
    input.setAttribute('aria-label', `${name}替换为`);
    const apply = element('button', 'secondary-action qqj-replace-apply', '全部替换');
    apply.type = 'button';
    const note = element('p', 'settings-hint qqj-replace-note');
    note.setAttribute('role', 'status');
    search.setAttribute('data-replace', scope);
    row.append(input, apply); search.append(toggle, row, note);
    sync = () => {
      row.hidden = !owner.open;
      toggle.textContent = owner.open ? '收起' : '替换';
      toggle.setAttribute('aria-expanded', String(owner.open));
      input.disabled = toggle.disabled = owner.busy;
      apply.disabled = owner.busy || !query().trim();
      note.textContent = owner.message || (owner.open ? hint : '');
      note.hidden = !note.textContent;
    };
    sync();
    toggle.addEventListener('click', () => {
      owner.open = !owner.open; owner.message = ''; sync();
      if (owner.open) (query().trim() ? input : search.children[0]).focus?.();
    });
    input.addEventListener('input', () => { owner.value = input.value; owner.message = ''; sync(); });
    apply.addEventListener('click', async () => {
      if (owner !== state || !current() || !owner.open || owner.busy || !query().trim()) return;
      if (blocked()) { owner.message = '请先结束当前任务或保存编辑中的内容。'; sync(); return; }
      const find = query().trim(), replace = owner.value;
      const valid = () => owner === state && current() && query().trim() === find && owner.value === replace;
      owner.busy = true; owner.message = ''; sync();
      try {
        const plan = await runtime.previewTextReplacement({ scope, find, replace });
        if (!valid()) return;
        if (plan.status !== 'ready') { owner.message = plan.message; return; }
        const counts = `${countCopy(scope, plan)}，共 ${plan.occurrences} 处`;
        const skipped = plan.skippedBoundNames ? ` 已保留 ${plan.skippedBoundNames} 处人物称呼。更换人物可编辑单条事件。` : '';
        const action = replace.trim() ? `把“${find}”替换为“${replace}”` : `删除所有“${find}”`;
        const accepted = await confirm({ title: `全部替换 · ${name}`, body: `${action}？\n本聊天的${name}中有 ${counts}。`,
          note: memories ? '含所有分页。改过的关键原文会保存为人工修订，并同步明确对应的约定、传话或私密认知。'
            : `含所有分页的关联事件、人物称呼、物品和时间。${skipped}`,
          confirmText: '全部替换', cancelText: '取消' });
        if (!accepted || !valid()) return;
        if (blocked()) { owner.message = '当前任务已变化，请稍后重新查找。'; return; }
        owner.message = '正在保存…'; sync();
        const result = await runtime.applyTextReplacement(plan);
        if (owner !== state || !current()) return;
        if (result.status !== 'saved') { owner.message = result.message; return; }
        owner.message = `已替换 ${counts}。${skipped}`;
        owner.value = ''; owner.open = false;
        saved(replace.trim());
      } catch (error) {
        owner.message = error?.code === 'V3_MEMORY_REPLACEMENT_STALE' ? '聊天或记录已变化，请刷新后重新查找。'
          : publicErrorMessage(error, { fallback: '替换未完成，请刷新后核对。' });
      } finally {
        owner.busy = false;
        if (owner === state) {
          if (!current()) owner.message = '';
          sync?.();
        }
      }
    });
  }
  return { attach, reset() { state = fresh(); sync = null; }, queryChanged() { if (!state.busy) state.message = ''; sync?.(); } };
}
