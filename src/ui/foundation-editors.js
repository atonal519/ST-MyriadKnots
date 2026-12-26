import { parseMemoryParticipantNames } from '../v3/memory-participants.js';
import { createInlineSelect } from './inline-select.js';
import { publicErrorMessage } from '../public-error.js';
import { floorCopy, unchangedDraft, sameList, comparableLocations, workBusy, CSE_VISIBILITY_OPTIONS } from './foundation-view-support.js';

export function createFoundationEditors({ documentRef, element, runtime, customImpl, openDetails, run, readState, redrawPage, isActive, reportFeedback }) {
  const drafts = new Map();
  const cseDrafts = new Map();
  function openMemoryEditor(floor, state, key, draft) {
    if (typeof customImpl !== 'function') { reportFeedback('当前环境无法打开记忆编辑窗口。', state); return; }
    drafts.set(key, draft);
    const editor = element('div', 'qqj-editor-dialog qqj-memory-edit');
    const draw = (keepLocationsOpen = false, keepAnchorGroupOpen = false) => {
      const controls = [];
      const priorLocationGroup = Array.from(editor.children).find(node => (node.tag === 'details' || node.tagName?.toLowerCase() === 'details') && node.children[0]?.textContent === '地点');
      const priorAnchorGroup = Array.from(editor.children).find(node => (node.tag === 'details' || node.tagName?.toLowerCase() === 'details') && String(node.children[0]?.textContent ?? '').startsWith('关键原文'));
      keepLocationsOpen ||= priorLocationGroup?.open === true;
      keepAnchorGroupOpen ||= priorAnchorGroup?.open === true;
      editor.replaceChildren(element('p', 'qqj-editor-intro', '只修改本楼摘要与已有元信息；保存会保留原来的楼层对应关系。'));
      const label = (copy, control) => { const node = element('label', 'qqj-memory-edit-field'); node.append(element('span', '', copy), control); controls.push(control); return node; };
      const summary = element('textarea', 'settings-input'); summary.value = draft.summary; summary.placeholder = '输入用户修订摘要'; summary.rows = 8; summary.addEventListener('input', () => { draft.summary = summary.value; });
      const summaryGroup = element('section', 'qqj-editor-group'); summaryGroup.append(element('h3', '', '摘要'), label('摘要正文', summary)); editor.append(summaryGroup);
      const time = element('input', 'settings-input'); time.value = draft.timeText; time.placeholder = '日期、时间范围或相对时间'; time.addEventListener('input', () => { draft.timeText = time.value; });
      const timeGroup = element('details', 'qqj-editor-group'); timeGroup.append(element('summary', 'qqj-editor-group-summary', '时间'), label('时间', time)); editor.append(timeGroup);
      const locations = element('details', 'qqj-editor-group'); locations.open = keepLocationsOpen; locations.append(element('summary', 'qqj-editor-group-summary', '地点'));
      draft.locations.forEach((item, index) => {
        const row = element('div', 'qqj-memory-edit-row'), input = element('input', 'settings-input'); input.value = item.name ?? ''; input.placeholder = '地点名称'; input.addEventListener('input', () => { item.name = input.value; }); controls.push(input);
        const remove = element('button', 'secondary-action', '删除地点'); remove.type = 'button'; remove.addEventListener('click', () => { draft.locations.splice(index, 1); draw(true); }); controls.push(remove); row.append(input, remove); locations.append(row);
      });
      const add = element('button', 'secondary-action', '添加地点'); add.type = 'button'; add.addEventListener('click', () => { draft.locations.push({ itemId: null, name: '' }); draw(true); }); controls.push(add); locations.append(add); editor.append(locations);
      const people = element('textarea', 'settings-input'); people.value = draft.peopleText; people.placeholder = '张三、李四、路人甲'; people.addEventListener('input', () => { draft.peopleText = people.value; });
      const peopleGroup = element('details', 'qqj-editor-group'); peopleGroup.append(element('summary', 'qqj-editor-group-summary', '人物'), label('人物名称', people)); editor.append(peopleGroup);
      const anchors = element('details', 'qqj-editor-group'); anchors.open = keepAnchorGroupOpen; anchors.append(element('summary', 'qqj-editor-group-summary', `关键原文（${draft.exactAnchors.length}）`));
      const peopleOptions = (state.memoryEntities ?? []).filter(entity => entity?.entityId && entity.displayName).slice().sort((a, b) => String(a.displayName).localeCompare(String(b.displayName), 'zh-Hans-CN') || a.entityId.localeCompare(b.entityId));
      draft.exactAnchors.forEach((item, index) => {
        const row = element('div', 'qqj-memory-edit-anchor');
        const carrier = element('input', 'settings-input'); carrier.value = item.carrier ?? ''; carrier.placeholder = '载体名称'; carrier.addEventListener('input', () => { item.carrier = carrier.value; }); controls.push(carrier);
        const content = element('textarea', 'settings-input'); content.value = item.exactText ?? ''; content.placeholder = '关键原文，最多 2000 字；保留换行与标点'; content.rows = 4; content.addEventListener('input', () => { item.exactText = content.value; }); controls.push(content);
        item.knownEntityIds = [...(item.knownEntityIds ?? [])];
        const knowledge = element('details', 'qqj-editor-group qqj-exact-anchor-knowledge'); knowledge.append(element('summary', 'qqj-editor-group-summary', `知情人物（${item.knownEntityIds.length}）`));
        knowledge.addEventListener('toggle', () => {
          if (!knowledge.open || knowledge.datasetBuilt) return;
          knowledge.datasetBuilt = true;
          const hint = element('p', 'qqj-exact-anchor-knowledge-hint', '仅勾选者知道这条原文；未选者均未知，user也不会默认知情。');
          const search = element('input', 'settings-input'); search.type = 'search'; search.placeholder = '搜索人物名称或别名'; search.setAttribute('aria-label', '搜索人物名称或别名');
          const clear = element('button', 'secondary-action', '清空选择'); clear.type = 'button';
          const list = element('div', 'qqj-exact-anchor-knowledge-list');
          const empty = element('p', 'qqj-exact-anchor-knowledge-empty', '没有匹配的人物。'); empty.hidden = true;
          const groups = new Map();
          for (const person of peopleOptions) {
            if (!groups.has(person.displayName)) groups.set(person.displayName, []);
            groups.get(person.displayName).push(person);
          }
          const labels = new Map();
          for (const [name, group] of groups) {
            if (group.length < 2) continue;
            const counts = new Map();
            for (const person of group) for (const alias of person.aliases ?? []) counts.set(alias, (counts.get(alias) ?? 0) + 1);
            group.forEach((person, index) => {
              const role = person.specialRole === 'user' ? '自己' : person.specialRole === 'char' ? '卡主' : '';
              const alias = person.aliases?.find(value => counts.get(value) === 1 && value !== '你' && !/\{\{user\}\}/iu.test(value) && value.length <= 12);
              labels.set(person.entityId, name + '（' + (role || alias || index + 1) + '）');
            });
          }
          const options = peopleOptions.map(person => {
            const choice = element('label', 'qqj-exact-anchor-knowledge-choice');
            const checkbox = element('input', ''); checkbox.type = 'checkbox'; checkbox.checked = item.knownEntityIds.includes(person.entityId); checkbox.setAttribute('data-entity-id', person.entityId);
            checkbox.addEventListener('change', () => {
              item.knownEntityIds = checkbox.checked ? [...new Set([...item.knownEntityIds, person.entityId])] : item.knownEntityIds.filter(id => id !== person.entityId);
              knowledge.children[0].textContent = `知情人物（${item.knownEntityIds.length}）`;
            });
            const label = labels.get(person.entityId) ?? person.displayName;
            choice.append(checkbox, element('span', '', label)); list.append(choice); controls.push(checkbox);
            return { choice, person, checkbox };
          });
          search.addEventListener('input', () => {
            const query = String(search.value ?? '').trim().toLocaleLowerCase();
            for (const { choice, person } of options) choice.hidden = !!query && ![person.displayName, ...(person.aliases ?? [])].some(value => String(value).toLocaleLowerCase().includes(query));
            empty.hidden = options.some(({ choice }) => !choice.hidden);
          });
          search.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
          clear.addEventListener('click', () => {
            item.knownEntityIds = [];
            for (const { checkbox } of options) checkbox.checked = false;
            knowledge.children[0].textContent = '知情人物（0）';
          });
          knowledge.append(hint, search, clear, list, empty); controls.push(search, clear);
        });
        const remove = element('button', 'secondary-action', '删除原文'); remove.type = 'button'; remove.addEventListener('click', () => { draft.exactAnchors.splice(index, 1); draw(false, true); }); controls.push(remove);
        row.append(label('载体', carrier), label('内容', content), knowledge, remove); anchors.append(row);
      });
      const addAnchor = element('button', 'secondary-action', '添加原文'); addAnchor.type = 'button'; addAnchor.addEventListener('click', () => { draft.exactAnchors.push({ anchorId: null, carrier: '', exactText: '', knownEntityIds: [] }); draw(false, true); }); controls.push(addAnchor); anchors.append(addAnchor); editor.append(anchors);
      const note = element('input', 'settings-input'); note.value = draft.note; note.placeholder = '修订说明（可选）'; note.addEventListener('input', () => { draft.note = note.value; });
      const noteGroup = element('details', 'qqj-editor-group'); noteGroup.append(element('summary', 'qqj-editor-group-summary', '修订说明'), note); editor.append(noteGroup);
      controls.push(note); draft.controls = controls;
    };
    draw();
    let saved = false;
    void Promise.resolve(customImpl({ title: `编辑摘要 · ${floorCopy(state, floor)}`, content: editor, confirmText: '保存', cancelText: '取消', submit: async () => {
      const payload = { summary: draft.summary, timeText: draft.timeText, originalTimeText: draft.originalTimeText, timeChanged: String(draft.timeText ?? '').trim() !== String(draft.originalTimeText ?? '').trim(), locations: draft.locations,
        ...(draft.peopleText !== draft.originalParticipantNames.join('、') ? { participantNames: parseMemoryParticipantNames(draft.peopleText, draft.originalParticipantNames) } : {}),
        exactAnchors: draft.exactAnchors, revisionNote: draft.note };
      if (unchangedDraft(draft, payload)) { saved = true; drafts.delete(key); return true; }
      const changes = {
        ...(String(payload.summary ?? '').trim() !== String(draft.originalSummary ?? '').trim() ? { summary: payload.summary } : {}),
        ...(payload.timeChanged ? { timeText: payload.timeText, originalTimeText: payload.originalTimeText, timeChanged: true } : {}),
        ...(!sameList(comparableLocations(payload.locations), comparableLocations(draft.originalLocations)) ? { locations: payload.locations } : {}),
        ...(Object.hasOwn(payload, 'participantNames') ? { participantNames: payload.participantNames } : {}),
        ...(!sameList(payload.exactAnchors, draft.originalExactAnchors) ? { exactAnchors: payload.exactAnchors } : {}),
        ...(payload.revisionNote ? { revisionNote: payload.revisionNote } : {}),
      };
      const task = typeof runtime.editMemory === 'function' ? () => runtime.editMemory(floor.floorId, changes) : () => runtime.editSummary(floor.floorId, payload.summary, payload.revisionNote);
      let failure = null;
      await run('保存本楼记忆', task, { after: () => { drafts.delete(key); saved = true; return true; }, failed: error => { draft.saveError = `保存失败：${publicErrorMessage(error, { fallback: '本楼记忆没有保存，请重试。' })}`; failure = error; return true; } });
      if (failure) { draw(); throw failure; }
      return true;
    }, onClose: () => { if (!saved && drafts.get(key) === draft) { drafts.delete(key); if (isActive()) redrawPage(); } } })).catch(() => {});
  }

  function renderCseEditor(body, draft, state, redraw, expandedField = null) {
    const editor = element('div', 'qqj-editor-dialog qqj-cse-edit');
    const controls = [], disabled = draft.saving === true || workBusy(state);
    editor.append(element('p', 'qqj-editor-intro', '修改保存到对应楼层。其他楼层的重算不会改写本楼记录。'));
    const scopeHeading = element('div', 'qqj-cse-scope-heading');
    const scopeHelp = element('button', 'secondary-action qqj-cse-help', '信息范围说明'); scopeHelp.type = 'button'; scopeHelp.disabled = disabled;
    const scopeCopy = element('div', 'qqj-editor-intro qqj-cse-scope-copy'); scopeCopy.hidden = true;
    scopeCopy.append(element('p', '', '说明剧情中谁能知道这项状态，与上传权限无关。'), element('p', '', '私密：本人内心；已表达：说出或表现，未必人人收到；可观察：外表或动作，不能读心；共享：相关人已知，不代表全员；作者设定：塑造人物的参考，角色未必知道。'));
    scopeHelp.addEventListener('click', () => { scopeCopy.hidden = !scopeCopy.hidden; });
    scopeHeading.append(scopeHelp, scopeCopy); editor.append(scopeHeading); controls.push(scopeHelp);
    const category = (field, label, { toward = false } = {}) => {
      const group = element(toward ? 'details' : 'section', 'qqj-editor-group qqj-cse-edit-group');
      if (toward) { group.qqjCategory = field; group.open = field === expandedField; group.append(element('summary', 'qqj-editor-group-summary', label)); }
      else group.append(element('h3', '', label));
      draft[field].forEach((item, index) => {
        const rowNode = element('div', `qqj-cse-edit-row${toward ? ' has-toward' : ''}`);
        const input = element('textarea', 'settings-input'); input.value = item.text; input.placeholder = `${label}内容`; input.disabled = disabled; input.addEventListener('input', () => { item.text = input.value; }); controls.push(input);
        const visibility = createInlineSelect({ documentRef, options: CSE_VISIBILITY_OPTIONS.map(([value, optionLabel]) => ({ value, label: optionLabel })), value: item.visibility, ariaLabel: `${label}信息范围`, onChange: value => { item.visibility = value; } }).node;
        visibility.disabled = disabled; controls.push(visibility);
        const meta = element('div', 'qqj-cse-edit-meta'); meta.append(visibility);
        rowNode.append(input, meta);
        if (toward) {
          const target = createInlineSelect({ documentRef, options: [{ value: '', label: '自身状态' }, ...(state.cseTowardCandidates ?? []).map(candidate => ({ value: candidate.entityId, label: candidate.displayName }))], value: item.towardEntityId ?? '', ariaLabel: `${label}对象`, onChange: value => { item.towardEntityId = value || null; } }).node;
          target.disabled = disabled; controls.push(target); meta.append(target);
        }
        const remove = element('button', 'secondary-action', '删除'); remove.type = 'button'; remove.disabled = disabled; remove.addEventListener('click', () => { draft[field].splice(index, 1); redraw(field); }); controls.push(remove); meta.append(remove); group.append(rowNode);
      });
      const add = element('button', 'secondary-action', `添加${label}`); add.type = 'button'; add.disabled = disabled; add.addEventListener('click', () => { draft[field].push({ itemId: null, text: '', visibility: field === 'core' ? 'authorial' : 'private', towardEntityId: null }); redraw(field); }); controls.push(add); group.append(add); return group;
    };
    for (const [field,label,options] of [['core','核心特质',{}],['adaptive','长期倾向',{toward:true}],['situational','当前情境',{toward:true}]]) editor.append(category(field,label,options));
    body.append(editor);
    return controls;
  }
  function openCseEditor(key, draft, state, title) {
    if (typeof customImpl !== 'function') return;
    draft.original ??= Object.fromEntries(['core', 'adaptive', 'situational'].map(field => [field, draft[field].map(item => ({ ...item }))]));
    draft.anchorFloorId ??= state.replayedCurrentState?.headFloorId;
    cseDrafts.set(key, draft);
    const content = element('div');
    const redraw = (expandedField = null) => { const previous = Array.from(content.children[0]?.children ?? []).find(node => (node.tag === 'details' || node.tagName?.toLowerCase() === 'details') && node.open); content.replaceChildren(); renderCseEditor(content, draft, readState() ?? state, redraw, expandedField ?? previous?.qqjCategory ?? null); };
    redraw();
    let saved = false;
    void Promise.resolve(customImpl({ title, content, confirmText: '保存', cancelText: '取消', submit: async () => {
      if (draft.saving) return false;
      if (workBusy(readState() ?? state)) throw new Error('后台记忆仍在整理，请稍后再保存人物状态。');
      const cloneItems = items => items.map(item => ({ ...item }));
      const payload = { expectedChatId: draft.chatId, anchorFloorId: draft.anchorFloorId,
        expectedCurrentStateId: draft.expectedCurrentStateId, expectedCurrentStateFingerprint: draft.expectedCurrentStateFingerprint, original: draft.original };
      const meaning = items => items.map(item => [item.itemId, item.text, item.visibility, item.towardEntityId ?? null]);
      for (const field of ['core', 'adaptive', 'situational']) {
        if (JSON.stringify(meaning(draft[field])) !== JSON.stringify(meaning(draft.original[field]))) payload[field] = cloneItems(draft[field]);
      }
      const currentDraft = () => cseDrafts.get(key) === draft && (runtime.getState?.() ?? readState())?.chatId === draft.chatId;
      draft.saving = true; draft.saveError = ''; redraw();
      let failure = null;
      await run('保存人物状态', () => runtime.correctSubjectState(draft.subjectEntityId, payload), {
        after: () => { if (!currentDraft()) return false; cseDrafts.delete(key); openDetails(`subject:${draft.subjectEntityId}`); saved = true; return true; },
        failed: error => { if (!currentDraft()) return false; draft.saving = false; draft.saveError = `保存失败：${publicErrorMessage(error, { fallback: '人物状态没有保存，请重试。' })}`; failure = error; return true; },
      });
      if (failure) { redraw(); throw failure; }
      return saved;
    }, onClose: () => { if (!saved && cseDrafts.get(key) === draft) { cseDrafts.delete(key); redrawPage(); } } }));
  }

  return { drafts, cseDrafts, openMemoryEditor, openCseEditor, canEditCse: () => typeof runtime.correctSubjectState === 'function' };
}
