const normalize = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('zh-CN').trim();
const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const PAGE_SIZE = 24;

export function createPlacePickerIndex(places, { rootIds = [], unassignedIds = [] } = {}) {
  const byId = new Map(places.map(place => [place.entityId, place]));
  const children = new Map(), paths = new Map(), samePath = new Map(), sameShortPath = new Map();
  const entries = places.map(place => {
    const parent = byId.has(place.parentEntityId) ? place.parentEntityId : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(place.entityId); children.set(parent, siblings);
    const path = [], visited = new Set([place.entityId]);
    let id = parent;
    while (id && byId.has(id) && !visited.has(id)) {
      visited.add(id);
      const item = byId.get(id); path.push(item.displayName); id = item.parentEntityId;
    }
    path.reverse();
    const pathNames = path.map(normalize);
    const key = JSON.stringify([...pathNames, normalize(place.displayName)]);
    const identical = samePath.get(key) ?? [];
    identical.push(place.entityId); samePath.set(key, identical);
    const short = (path.length > 3 ? [path[0], '…', ...path.slice(-2)] : path).join(' / ');
    const shortKey = JSON.stringify([normalize(short), normalize(place.displayName)]);
    sameShortPath.set(shortKey, (sameShortPath.get(shortKey) ?? 0) + 1);
    const entry = { place, path, pathNames, short, shortKey, name: normalize(place.displayName),
      aliases: (place.aliases ?? []).map(normalize).filter(Boolean) };
    paths.set(place.entityId, entry);
    return entry;
  });
  const rootOrder = new Map(rootIds.map((id, position) => [id, position]));
  const unassignedOrder = new Map(unassignedIds.map((id, position) => [id, position]));
  const rank = id => rootOrder.get(id) ?? (unassignedOrder.has(id) ? rootIds.length + 1 + unassignedOrder.get(id) : rootIds.length);
  children.get(null)?.sort((a, b) => rank(a) - rank(b));
  const hints = new Map();
  for (const paths of samePath.values()) {
    if (paths.length < 2) continue;
    const equivalent = new Map();
    for (const id of paths) {
      const current = byId.get(id), kids = children.get(id) ?? [];
      const summary = current.features?.find(feature => clean(feature.text))?.text
        || (current.aliases ?? []).find(alias => normalize(alias) !== normalize(current.displayName))
        || kids.slice(0, 2).map(childId => byId.get(childId).displayName).join('、');
      const clue = [`${kids.length} 个下级`, clean(summary).slice(0, 28)].filter(Boolean).join(' · ');
      const identical = equivalent.get(clue) ?? [];
      identical.push(id); equivalent.set(clue, identical);
    }
    for (const [clue, identical] of equivalent) identical.forEach((id, offset) => {
      hints.set(id, identical.length === 1 ? clue : `${clue} · 同路径第 ${offset + 1} 处`);
    });
  }
  const label = id => {
    const row = paths.get(id);
    if (!row) return { name: '', path: '', short: '', hint: '' };
    const { place, path } = row;
    const full = path.join(' / ');
    const short = sameShortPath.get(row.shortKey) > 1 ? full : row.short;
    return { name: place.displayName, path: full, short, hint: hints.get(id) ?? '' };
  };
  const available = (entry, eligible) => eligible(entry.place.entityId);
  function search(query, eligible) {
    const words = normalize(query).split(/[\s/／·>›]+/u).filter(Boolean);
    if (!words.length) return [];
    const matches = [];
    for (const entry of entries) {
      if (!available(entry, eligible)) continue;
      let own = 0, exact = 0, alias = 0;
      const usable = words.every(word => {
        if (entry.name.includes(word)) { own++; if (entry.name === word) exact++; return true; }
        if (entry.aliases.some(name => name.includes(word))) { alias++; return true; }
        return entry.pathNames.some(name => name.includes(word));
      });
      if (usable) matches.push({ id: entry.place.entityId, own, exact, alias });
    }
    matches.sort((a, b) => b.exact - a.exact || b.own - a.own || b.alias - a.alias);
    return matches.map(match => match.id);
  }
  function suggest(sourceId, eligible) {
    const source = paths.get(sourceId);
    if (!source) return [];
    const names = [source.name, ...source.aliases];
    const scored = [];
    for (const entry of entries) {
      if (!available(entry, eligible)) continue;
      const exact = entry.name === source.name;
      const alias = names.includes(entry.name) || entry.aliases.some(name => names.includes(name));
      const near = Math.min(source.name.length, entry.name.length) >= 2
        && (source.name.includes(entry.name) || entry.name.includes(source.name));
      let suffix = 0;
      while (source.pathNames.at(-1 - suffix) && source.pathNames.at(-1 - suffix) === entry.pathNames.at(-1 - suffix)) suffix++;
      if (exact || alias || near || suffix && entry.name.slice(0, 2) === source.name.slice(0, 2)) {
        scored.push({ id: entry.place.entityId, similarity: exact ? 3 : alias ? 2 : 1, suffix });
      }
    }
    scored.sort((a, b) => b.similarity - a.similarity || b.suffix - a.suffix);
    return scored.slice(0, 5).map(row => row.id);
  }
  return { byId, children, label, search, suggest };
}

export function createPlacePicker({ index, documentRef, eligible, value, selected = null, allowTop = false,
  suggestions = null, collapsed = false, label = '选择地点', onChange = () => {} }) {
  const el = (tag, classes = '', copy = '') => {
    const node = documentRef.createElement(tag); node.className = classes; node.textContent = copy; return node;
  };
  const button = (classes, copy, click) => {
    const node = el('button', classes, copy); node.type = 'button'; node.addEventListener('click', click); return node;
  };
  const node = el('div', 'qqj-place-picker'), panel = el('div', 'qqj-place-picker-panel');
  const input = el('input', 'sp-dialog-input qqj-inline-select-search-input');
  input.type = 'search'; input.placeholder = '搜索名称、别名或路径'; input.setAttribute('aria-label', input.placeholder);
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault?.(); event.stopPropagation?.();
    }
  });
  const controls = el('div', 'qqj-place-picker-tools'), list = el('div', 'qqj-place-picker-list'), pages = el('div', 'qqj-place-picker-tools');
  const searchRow = el('div', 'qqj-inline-select-search-row'), clear = button('secondary-action compact qqj-inline-select-search-clear', '清空', () => {
    input.value = ''; page = 0; render(); input.focus?.({ preventScroll: true });
  });
  searchRow.append(input, clear); panel.append(searchRow, controls, list, pages);
  let scope = null, page = 0, suggested = suggestions !== null;
  const branches = new Set();
  for (const [id, place] of index.byId) if (eligible(id)) {
    const seen = new Set([id]);
    let parent = place.parentEntityId;
    while (index.byId.has(parent) && !seen.has(parent) && !branches.has(parent)) {
      seen.add(parent); branches.add(parent); parent = index.byId.get(parent).parentEntityId;
    }
  }
  const description = id => {
    if (id === '') return '无（顶层地点）';
    const item = index.label(id);
    return item.name ? [item.name, item.short, item.hint].filter(Boolean).join(' · ') : label;
  };
  const trigger = collapsed ? button('secondary-action qqj-place-picker-trigger', description(value), () => {
    panel.hidden = !panel.hidden;
    trigger.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) input.focus?.({ preventScroll: true });
  }) : null;
  if (trigger) {
    trigger.setAttribute('aria-label', label); trigger.setAttribute('aria-expanded', 'false');
    panel.hidden = true; node.append(trigger);
  }
  node.append(panel);
  const pick = id => {
    if (id !== '' && !eligible(id)) return;
    if (selected) {
      if (selected.has(id)) selected.delete(id); else selected.add(id);
    } else {
      value = id;
      if (trigger) {
        trigger.textContent = description(id); panel.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
      }
    }
    onChange(id); render();
  };
  function render() {
    controls.replaceChildren(); list.replaceChildren(); pages.replaceChildren();
    const searching = Boolean(normalize(input.value));
    const showingSuggestions = suggested && !searching;
    if (showingSuggestions) {
      controls.append(button('secondary-action compact', '浏览全部地点', () => { suggested = false; page = 0; render(); }));
    } else if (!searching && scope) {
      controls.append(button('secondary-action compact', '上一级', () => {
        const parent = index.byId.get(scope)?.parentEntityId;
        scope = index.byId.has(parent) ? parent : null; page = 0; render();
      }), el('span', '', index.label(scope).name));
    }
    if (selected?.size) controls.append(el('span', '', `已选 ${selected.size} 处`));
    if (allowTop && !searching && !scope) {
      const top = button('secondary-action qqj-place-picker-option', '无（顶层地点）', () => pick(''));
      top.setAttribute('data-value', ''); top.setAttribute('aria-pressed', String(value === '')); list.append(top);
    }
    const ids = searching ? index.search(input.value, eligible) : showingSuggestions ? suggestions
      : (index.children.get(scope) ?? []).filter(id => eligible(id) || branches.has(id));
    const first = page * PAGE_SIZE;
    for (const id of ids.slice(first, first + PAGE_SIZE)) {
      const row = el('div', 'qqj-place-picker-row'), info = index.label(id), valid = eligible(id);
      const details = el('span', 'qqj-place-picker-label');
      details.append(el('strong', '', info.name));
      const hint = info.hint || (showingSuggestions ? `${index.children.get(id)?.length ?? 0} 个下级` : '');
      if (info.short || hint) details.append(el('small', '', [info.short, hint].filter(Boolean).join(' · ')));
      if (info.path) details.title = [info.path, info.name].join(' / ');
      if (selected && valid) {
        const choice = el('label', 'qqj-qianshi-person-choice'), check = el('input');
        check.type = 'checkbox'; check.checked = selected.has(id); check.setAttribute('data-child-place', id);
        check.addEventListener('change', () => pick(id)); choice.append(check, details); row.append(choice);
      } else if (!selected && valid) {
        const option = button('secondary-action qqj-place-picker-option', '', () => pick(id));
        option.setAttribute('data-value', id); option.setAttribute('aria-pressed', String(value === id));
        option.append(details); row.append(option);
      } else row.append(details);
      if (!searching && !showingSuggestions && branches.has(id)) {
        const expand = button('secondary-action compact qqj-place-picker-open', '›', () => { scope = id; page = 0; render(); });
        expand.setAttribute('aria-label', `浏览${info.name}的下级`); row.append(expand);
      }
      list.append(row);
    }
    if (!ids.length) list.append(el('p', 'qqj-qianshi-people-empty', showingSuggestions ? '暂无相似地点，可搜索或浏览。' : '没有匹配的地点。'));
    if (ids.length > PAGE_SIZE) {
      const previous = button('secondary-action compact', '上一页', () => { page--; render(); list.scrollTop = 0; });
      const next = button('secondary-action compact', '下一页', () => { page++; render(); list.scrollTop = 0; });
      previous.disabled = page === 0; next.disabled = first + PAGE_SIZE >= ids.length;
      pages.append(previous, el('span', '', `${first + 1}–${Math.min(first + PAGE_SIZE, ids.length)} / ${ids.length}`), next);
    }
  }
  input.addEventListener('input', () => { page = 0; render(); list.scrollTop = 0; });
  render();
  return { node, search: input };
}
