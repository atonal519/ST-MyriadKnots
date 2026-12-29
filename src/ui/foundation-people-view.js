import { peoplePickerProjection } from './people-visibility.js';
import { bindHorizontalStrip } from './people-interactions.js';
import { errorMessage, cseReadingText, visibilityBadgeCopy, sourceFloorCopy, originCopy, visibilityCopy, workBusy, floorCopy, statusCopy, plainSearchIncludes, searchSnippet, messageIndexFor } from './foundation-view-support.js';

export function createFoundationPeopleView({ controls, actions, editors, peopleRuntime, getContainer, redrawPage, historyStatusKey }) {
  const { element, setDetailsState, searchControl, pageStatus, openDetails, replayErrorCopy } = controls;
  const { cseActionFor, changeSelection, operationMenus, showOrder } = actions;
  let showTemporaryCsePeople = false, csePeopleQuery = '';
  let peopleMode = 'current', selectedCsePersonId = null, showMoreCsePeople = false;
  let cseHistoryUi = null;
  let relationSwitcherNode = null, relationSwitcherSignature = null, relationSwitcherChatId = null, relationSwitcherScrollLeft = 0;
  const peopleScroll = new Map([['current', 0], ['history', 0]]);
  let cseSearchQuery = '', peopleState = null;
  const currentSituationLine = value => { const line = element('span', 'qqj-current-situation-line'); line.append(element('span', 'v3-cse-item-text', cseReadingText(value.text)), element('small', 'qqj-current-situation-visibility', visibilityBadgeCopy(value.visibility))); return line; };
  const appendSubjectGroups = (card, subject, state, { core = subject.core ?? [], adaptive = subject.adaptive ?? [], situational = subject.situational ?? [], empty = true, showMeta = true, groupAdaptiveByTarget = true, showSituationalVisibility = false } = {}) => {
    const item = (value, showVisibility = false) => { const node = element('li', 'v3-cse-item'); node.append(showVisibility ? currentSituationLine(value) : element('span', 'v3-cse-item-text', cseReadingText(value.text))); if (showMeta) { const source = value.sourceFloorId || value.sourceAssistantSeq ? sourceFloorCopy(state, value) : value.origin === 'baseline' ? '来源：聊天基线' : '来源：本地重放'; node.append(element('small', 'v3-cse-item-meta', [...new Set([value.reason, originCopy(value.origin), source, visibilityCopy(value.visibility)])].join(' · '))); } return node; };
    const addGroup = (label, values, groupByTarget = false, showVisibility = false) => {
      const block = element('div', 'v3-cse-group'); block.append(element('h5', '', label));
      if (!values.length) { if (empty) { block.append(element('p', 'settings-hint', '暂无')); card.append(block); } return; }
      if (groupByTarget) {
        const grouped = new Map(); for (const value of values) { const key = value.towardEntityId || null; grouped.set(key, [...(grouped.get(key) ?? []), value]); }
        for (const [target, targetItems] of grouped) { block.append(element('h6', '', target ? `对 ${targetItems[0].towardDisplayName || '未知人物'}` : '自身状态')); const ul = element('ul', 'v3-cse-items'); targetItems.forEach(value => ul.append(item(value, showVisibility))); block.append(ul); }
      } else { const ul = element('ul', 'v3-cse-items'); values.forEach(value => ul.append(item(value, showVisibility))); block.append(ul); }
      card.append(block);
    };
    addGroup('核心特质', core); addGroup('长期倾向', adaptive, groupAdaptiveByTarget); addGroup('当前情境', situational, false, showSituationalVisibility);
  };
  function renderSubject(subject, state, { person = null, defaultOpen = false, ownOnly = false, title = null, relationNote = false, actionsContainer = null } = {}) {
    const entityId = subject?.subjectEntityId ?? person?.entityId;
    const displayName = person?.displayName || subject?.displayName || '未知人物';
    const key = `${state.chatId ?? 'no-chat'}:${entityId}`;
    const card = relationNote ? element('section', 'qqj-relation-note') : setDetailsState(element('details', 'v3-cse-subject'), `subject:${entityId}`, defaultOpen);
    card.setAttribute('data-qqj-cse-entity-id', entityId);
    if (relationNote) card.setAttribute('aria-label', `${displayName}自身状态`);
    else { const summary = element('summary', 'qqj-person-summary'); summary.append(element('strong', '', title ?? displayName), element('span', 'v3-memory-status', subject ? '人物状态' : '暂无状态')); card.append(summary); }
    const body = element('div', relationNote ? 'qqj-relation-note-body' : 'qqj-person-body');
    const actions = actionsContainer ?? body;
    const draft = editors.cseDrafts.get(key);
    if (draft) card.className += ' qqj-manual-editor-host';
    if (subject) appendSubjectGroups(body, subject, state, ownOnly ? { adaptive: (subject.adaptive ?? []).filter(item => !item.towardEntityId), situational: (subject.situational ?? []).filter(item => !item.towardEntityId), showMeta: false, groupAdaptiveByTarget: false, showSituationalVisibility: true, empty: !relationNote } : { showSituationalVisibility: true });
    else body.append(element('p', 'settings-hint', '这个人物暂无已保存状态。'));
    if ((subject || person) && !draft) {
      const edit = element('button', actionsContainer ? 'qqj-memory-menu-action' : 'secondary-action', '编辑状态'); edit.type = 'button'; edit.disabled = workBusy(state) || !editors.canEditCse() || !state.currentStateId || !state.currentStateFingerprint;
      edit.addEventListener('click', () => {
        const copyItems = values => (values ?? []).map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null, origin: item.origin }));
        const original = { core: copyItems(subject?.core), adaptive: copyItems(subject?.adaptive), situational: copyItems(subject?.situational) };
        editors.openCseEditor(key, { chatId: state.chatId, subjectEntityId: entityId, anchorFloorId: state.replayedCurrentState?.headFloorId, original, expectedCurrentStateId: state.currentStateId, expectedCurrentStateFingerprint: state.currentStateFingerprint, core: copyItems(subject?.core), adaptive: copyItems(subject?.adaptive), situational: copyItems(subject?.situational), saving: false, saveError: '' }, state, `编辑人物状态 · ${displayName}`);
      });
      actions.append(edit);
    }
    if (!draft && peopleRuntime && person && person.specialRole !== 'user') {
      const actionClass = actionsContainer ? `qqj-memory-menu-action${person.selected ? ' danger' : ''}` : 'secondary-action';
      const selected = new Set(peopleState?.selectedEntityIds ?? []), action = element('button', actionClass, person.selected ? '移出重要' : '设为重要');
      action.type = 'button'; action.disabled = Boolean(peopleState?.active && peopleState.active.kind !== 'generating');
      action.addEventListener('click', () => {
        if (person.selected) selected.delete(person.entityId); else selected.add(person.entityId);
        changeSelection([...selected], person.selected);
      });
      actions.append(action);
    }
    card.append(body); return card;
  }
  function renderCseHistory(state) {
    const categoryCopy = { core: '核心特质', adaptive: '长期倾向', situational: '当前情境' };
    const changeCopy = change => {
      const category = categoryCopy[change.category] ?? '人物状态', before = change.before ?? { text: change.beforeText }, after = change.after ?? { text: change.afterText };
      let main;
      if (before?.text && before.text === after?.text) main = `${category}属性更新：${after.text}`;
      else if (change.action === 'refine') main = `${category}调整：${before?.text} → ${after?.text}`;
      else if (change.action === 'update') main = `${category}更新：${before?.text} → ${after?.text}`;
      else if (change.action === 'remove') main = `移除${category}：${before?.text}`;
      else main = `新增${category}：${after?.text}`;
      const details = [], changed = (field, copy, label) => {
        const left = copy(before?.[field]), right = copy(after?.[field]);
        if (change.action === 'add' && right) details.push(`${label}：${right}`);
        else if (change.action === 'remove' && left) details.push(`${label}：${left}`);
        else if (left !== right) details.push(`${label}：${left || '未指定'} → ${right || '未指定'}`);
      };
      changed('towardDisplayName', value => value ?? '', '对象');
      changed('visibility', value => value ? visibilityCopy(value) : '', '信息范围');
      changed('reason', value => value ?? '', '依据');
      changed('origin', value => value ? originCopy(value) : '', '来源');
      return { main, details };
    };
    const historyCountCopy = value => {
      const running = Math.max((value.floors ?? []).filter(floor => floor.cse?.status === 'running').length, value.activeCse ? 1 : 0);
      return `${value.csePendingCount ?? 0} 待分析 · ${running ? `${running} 处理中 · ` : ''}${value.cseFailedCount ?? 0} 待重试`;
    };
    const section = element('section', 'qqj-page qqj-cse-history-page');
    const pageStatusNode = pageStatus(state); section.append(pageStatusNode);
    const headingNode = element('header', 'qqj-cse-page-heading');
    const countStatusNode = element('span', 'v3-memory-status', historyCountCopy(state));
    headingNode.append(element('strong', '', '分析记录'), countStatusNode);
    let fillList = () => {};
    const cseSearch = searchControl({ value: cseSearchQuery, placeholder: '搜索全部分析记录', ariaLabel: '搜索当前聊天的全部人物状态历史', onInput: value => { cseSearchQuery = value; fillList(); }, onClear: () => { cseSearchQuery = ''; fillList(); } });
    const back = element('button', 'secondary-action qqj-cse-view-toggle', '返回当前状态'); back.type = 'button'; back.addEventListener('click', () => switchPeopleMode('current')); headingNode.append(cseSearch, back); section.append(headingNode);
    const list = element('div', 'qqj-cse-history-list');
    let currentState = state;
    let floors = [...(currentState.floors ?? [])].filter(floor => floor.memoryId).sort((left, right) => (right.messageIndex ?? 0) - (left.messageIndex ?? 0));
    const rowInfoByFloorId = new Map();
    const buildBody = info => {
      const { body } = info, floor = info.floor, record = floor.cse?.record;
      body.replaceChildren();
      if (record) {
        if (record.fixedChangesAvailable === false || record.noMaterialChange === true) {
          const resultNode = element('section', 'qqj-cse-floor-result'); resultNode.append(element('strong', 'qqj-cse-floor-result-title', '本楼已保存状态'));
          const resultBody = element('div', 'qqj-cse-floor-state-body'), subjects = record.endStateSubjects ?? [];
          for (const subject of subjects) {
            const subjectNode = element('section', 'qqj-cse-record-subject'); subjectNode.append(element('strong', '', subject.displayName));
            appendSubjectGroups(subjectNode, subject, currentState); resultBody.append(subjectNode);
          }
          if (!subjects.length) resultBody.append(element('p', 'settings-hint', '本楼没有已保存的人物状态快照。'));
          if (record.fixedChangesAvailable === false) resultBody.append(element('p', 'settings-hint', '旧记录未保存可核对的逐项变化；以上为本楼已保存状态快照。'));
          if (record.isolationSummary) resultBody.append(element('p', 'qqj-cse-isolation-hint', record.noMaterialChange
            ? `有内容未通过校验；本楼沿用前态（${record.isolationSummary.count} 项校验记录）。`
            : `部分内容未通过校验，已保留有效结果（${record.isolationSummary.count} 项校验记录）。`));
          resultNode.append(resultBody); body.append(resultNode);
        } else {
          const changes = (record.subjects ?? []).flatMap(subject => (subject.changes ?? []).map(change => ({ ...change, displayName: subject.displayName })));
          const visibleChanges = changes.filter(change => change.action !== 'remove');
          const resultNode = element('section', 'qqj-cse-floor-result'); resultNode.append(element('strong', 'qqj-cse-floor-result-title', '本楼新增与调整'));
          const resultBody = element('div', 'qqj-cse-floor-state-body');
          for (const subject of record.subjects ?? []) {
            const subjectChanges = (subject.changes ?? []).filter(change => change.action !== 'remove');
            if (!subjectChanges.length) continue;
            const subjectNode = element('section', 'qqj-cse-record-subject'), listNode = element('ul', 'v3-cse-items'); subjectNode.append(element('strong', '', subject.displayName));
            for (const change of subjectChanges) {
              const after = change.after ?? { text: change.afterText }, item = element('li', `v3-cse-item qqj-cse-change is-${change.action ?? 'add'}`);
              item.append(element('span', 'v3-cse-item-text', cseReadingText(`${categoryCopy[change.category] ?? '人物状态'}：${after?.text ?? '状态内容未提供'}`)));
              listNode.append(item);
            }
            subjectNode.append(listNode); resultBody.append(subjectNode);
          }
          if (!visibleChanges.length) resultBody.append(element('p', 'settings-hint', changes.some(change => change.action === 'remove') ? '本楼有状态移除，展开变更详情查看。' : '本楼没有新增或调整的人物状态。'));
          resultNode.append(resultBody); body.append(resultNode);

          const changesNode = setDetailsState(element('details', 'qqj-cse-floor-changes'), `cse-floor-changes:${floor.floorId}`, false);
          const changesSummary = element('summary', 'qqj-cse-floor-state-summary', `变更详情 · ${changes.length} 项`); changesNode.append(changesSummary);
          const changesBody = element('div', 'qqj-cse-floor-changes-body');
          for (const subject of record.subjects ?? []) {
            const subjectNode = element('section', 'qqj-cse-record-subject'); subjectNode.append(element('strong', '', subject.displayName));
            if (subject.changes?.length) {
              const listNode = element('ul', 'v3-cse-items');
              for (const value of subject.changes) { const copy = changeCopy(value), item = element('li', `v3-cse-item qqj-cse-change is-${value.action ?? 'add'}`); item.append(element('span', 'v3-cse-item-text', cseReadingText(copy.main))); if (copy.details.length) item.append(element('small', 'v3-cse-item-meta', copy.details.join(' · '))); listNode.append(item); }
              subjectNode.append(listNode);
            } else subjectNode.append(element('p', 'settings-hint', '这个人物本楼没有记录到变化。'));
            changesBody.append(subjectNode);
          }
          if (!changes.length) changesBody.append(element('p', 'settings-hint', '本楼没有记录到逐项变化。'));
          if (record.isolationSummary) changesBody.append(element('p', 'qqj-cse-isolation-hint', record.noMaterialChange
            ? `有内容未通过校验；本楼沿用前态（${record.isolationSummary.count} 项校验记录）。`
            : `部分内容未通过校验，已保留有效结果（${record.isolationSummary.count} 项校验记录）。`));
          changesNode.append(changesBody); body.append(changesNode);
          if (record.endStateSubjects) {
            const stateNode = setDetailsState(element('details', 'qqj-cse-floor-state'), `cse-floor-state:${floor.floorId}`, false);
            stateNode.append(element('summary', 'qqj-cse-floor-state-summary', '查看本楼已保存状态'));
            const stateBody = element('div', 'qqj-cse-floor-state-body');
            for (const subject of record.endStateSubjects) {
              const subjectNode = element('section', 'qqj-cse-record-subject'); subjectNode.append(element('strong', '', subject.displayName));
              appendSubjectGroups(subjectNode, subject, currentState); stateBody.append(subjectNode);
            }
            if (!record.endStateSubjects.length) stateBody.append(element('p', 'settings-hint', '本楼结束时没有已保存状态。'));
            stateNode.append(stateBody); body.append(stateNode);
          }
        }
      }
      if (!record && !floor.cse?.error) body.append(element('p', 'settings-hint', '本楼还没有已保存的状态分析记录。'));
      if (floor.cse?.status === 'running') body.append(element('p', 'settings-hint', '本次正在分析人物状态。'));
      if (floor.cse?.error) body.append(element('p', floor.cse.status === 'running' ? 'settings-hint' : 'v3-foundation-feedback error', `${floor.cse.status === 'running' ? '上次分析未完成：' : ''}${errorMessage(floor.cse.error)}`)); const action = cseActionFor(floor, currentState); if (action) body.append(action);
    };
    const ensureBody = info => {
      if (!info.body) { info.body = element('div', 'qqj-cse-floor-body'); info.rowNode.append(info.body); }
      if (!info.hasRenderedBody || info.renderedRecord !== info.floor.cse?.record) {
        buildBody(info); info.renderedRecord = info.floor.cse?.record; info.hasRenderedBody = true;
      }
      return info.body;
    };
    for (const floor of floors) {
      const rowNode = setDetailsState(element('details', 'qqj-cse-history-row'), `cse-floor:${floor.floorId}`, false);
      const rowSummary = element('summary', 'qqj-cse-floor-summary'), floorLabel = element('span', '', floorCopy(currentState, floor)), floorStatus = element('span', 'v3-memory-status', statusCopy(floor.cse?.status));
      rowSummary.append(floorLabel, floorStatus); rowNode.append(rowSummary);
      const info = { floor, rowNode, floorLabel, floorStatus, body: null, renderedRecord: null, hasRenderedBody: false };
      rowInfoByFloorId.set(floor.floorId, info);
      rowNode.addEventListener('toggle', () => { if (rowNode.open) ensureBody(info); });
      if (rowNode.open) ensureBody(info);
      list.append(rowNode);
    }
    if (!floors.length) list.append(element('p', 'settings-hint', '生成摘要后，这里会显示逐楼人物状态分析记录。'));
    const defaultRows = [...list.children];
    fillList = () => {
      const query = cseSearchQuery.trim();
      if (!query) { list.replaceChildren(...defaultRows); return; }
      const results = [];
      for (const floor of floors) {
        const seen = new Set(), record = floor.cse?.record;
        const add = (subject, category, value) => {
          if (!value?.text) return;
          const displayName = subject.displayName;
          const copy = [value.text, value.towardDisplayName ? `对象：${value.towardDisplayName}` : '', value.visibility ? `信息范围：${visibilityCopy(value.visibility)}` : '', value.reason ? `依据：${value.reason}` : '', value.origin ? `来源：${originCopy(value.origin)}` : ''].filter(Boolean).join(' · ');
          const searchable = `${displayName} ${category} ${copy}`;
          if (!plainSearchIncludes(searchable, query)) return;
          const key = JSON.stringify([subject.subjectEntityId ?? null, value.towardEntityId ?? null, displayName, category, copy]); if (seen.has(key)) return; seen.add(key);
          results.push({ floor, displayName, category, copy });
        };
        for (const subject of record?.subjects ?? []) {
          for (const change of subject.changes ?? []) {
            const category = categoryCopy[change.category] ?? '人物状态';
            add(subject, category, change.before?.text ? change.before : change.beforeText ? { ...change.before, text: change.beforeText } : null);
            add(subject, category, change.after?.text ? change.after : change.afterText ? { ...change.after, text: change.afterText } : null);
          }
        }
        for (const subject of record?.endStateSubjects ?? []) {
          for (const [key, category] of Object.entries(categoryCopy)) for (const value of subject[key] ?? []) add(subject, category, value);
        }
      }
      list.replaceChildren(element('p', 'qqj-search-count', `在全部人物状态历史中找到 ${results.length} 条结果`));
      for (const result of results) {
        const node = element('article', 'qqj-history-search-result'), title = element('div', 'qqj-history-search-title');
        title.append(element('strong', '', result.displayName), element('span', '', floorCopy(currentState, result.floor)), element('span', 'v3-memory-status', result.category));
        node.append(title, element('p', 'qqj-history-search-snippet', searchSnippet(result.copy, query)));
        node.setAttribute('role', 'button'); node.setAttribute('tabindex', '0'); node.setAttribute('aria-label', `打开${floorCopy(currentState, result.floor)}完整分析记录`);
        const openResult = () => {
          cseSearchQuery = ''; cseSearch.children[0].value = ''; cseSearch.children[1].hidden = true;
          for (const key of [`cse-floor:${result.floor.floorId}`, `cse-floor-changes:${result.floor.floorId}`, `cse-floor-state:${result.floor.floorId}`]) openDetails(key);
          const info = rowInfoByFloorId.get(result.floor.floorId), rowNode = info?.rowNode;
          if (info) ensureBody(info);
          const expandDetails = parent => { for (const child of parent?.children ?? []) { if (child.tag === 'details' || child.tagName === 'DETAILS') child.open = true; expandDetails(child); } };
          if (rowNode) { rowNode.open = true; expandDetails(rowNode); }
          fillList(); rowNode?.scrollIntoView?.({ block: 'nearest' });
        };
        node.addEventListener('click', openResult); node.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openResult(); } });
        list.append(node);
      }
      if (!results.length) list.append(element('div', 'qqj-inline-empty', '没有包含该文字的人物状态历史。'));
    };
    fillList();
    section.append(list); let diagnosticNode = null;
    if (replayErrorCopy(currentState)) { diagnosticNode = element('p', 'v3-foundation-feedback error', replayErrorCopy(currentState)); section.append(diagnosticNode); }
    let lastStatusKey = historyStatusKey(currentState), lastWorkBusy = workBusy(currentState);
    const update = nextState => {
      const nextFloors = [...(nextState.floors ?? [])].filter(floor => floor.memoryId).sort((left, right) => (right.messageIndex ?? 0) - (left.messageIndex ?? 0));
      if (nextFloors.length !== floors.length || nextFloors.some((floor, index) => floor.floorId !== floors[index]?.floorId || floor.memoryId !== floors[index]?.memoryId)) return false;
      const statusKey = historyStatusKey(nextState), globalStatusChanged = statusKey !== lastStatusKey;
      const busyChanged = workBusy(nextState) !== lastWorkBusy;
      currentState = nextState;
      let searchableContentChanged = false;
      for (const floor of nextFloors) {
        const info = rowInfoByFloorId.get(floor.floorId), previous = info.floor;
        const recordChanged = previous.cse?.record !== floor.cse?.record;
        const label = floorCopy(nextState, floor), status = statusCopy(floor.cse?.status);
        const rowStatusChanged = label !== info.floorLabel.textContent || status !== info.floorStatus.textContent
          || previous.cse?.error !== floor.cse?.error || previous.frozen !== floor.frozen;
        if (recordChanged || label !== info.floorLabel.textContent) searchableContentChanged = true;
        if (label !== info.floorLabel.textContent) info.floorLabel.textContent = label;
        if (status !== info.floorStatus.textContent) info.floorStatus.textContent = status;
        info.floor = floor;
        if (info.body && (recordChanged || rowStatusChanged || busyChanged)) {
          buildBody(info); info.renderedRecord = floor.cse?.record; info.hasRenderedBody = true;
        }
      }
      floors = nextFloors;
      if (globalStatusChanged) {
        const updated = pageStatus(nextState);
        pageStatusNode.className = updated.className;
        pageStatusNode.replaceChildren(...updated.children);
        lastStatusKey = statusKey;
      }
      const countCopy = historyCountCopy(nextState);
      if (countStatusNode.textContent !== countCopy) countStatusNode.textContent = countCopy;
      const diagnostic = replayErrorCopy(nextState);
      if (!diagnosticNode && diagnostic) { diagnosticNode = element('p', 'v3-foundation-feedback error', diagnostic); section.append(diagnosticNode); }
      else if (diagnosticNode) { diagnosticNode.textContent = diagnostic; diagnosticNode.hidden = !diagnostic; }
      lastWorkBusy = workBusy(nextState);
      if (cseSearchQuery.trim() && searchableContentChanged) fillList();
      return true;
    };
    cseHistoryUi = { section, update };
    return section;
  }
  function peopleScrollHost() { const container = getContainer(); return container?.parentElement ?? container; }
  function switchPeopleMode(next) {
    if (!['current', 'history'].includes(next) || next === peopleMode) return;
    const scrollHost = peopleScrollHost(); peopleScroll.set(peopleMode, scrollHost?.scrollTop || 0); peopleMode = next; redrawPage(); if (scrollHost) scrollHost.scrollTop = peopleScroll.get(next) || 0;
  }
  const relationItem = (value, state, { showMeta = false, showVisibility = false } = {}) => {
    const item = element('li', 'qqj-relation-item');
    item.append(showVisibility ? currentSituationLine(value) : element('span', 'v3-cse-item-text', cseReadingText(value.text)));
    if (showMeta) { const source = value.sourceFloorId || value.sourceAssistantSeq ? sourceFloorCopy(state, value) : value.origin === 'baseline' ? '来源：聊天基线' : '来源：本地重放'; item.append(element('small', 'v3-cse-item-meta', [...new Set([value.reason, originCopy(value.origin), source, visibilityCopy(value.visibility)])].join(' · '))); } return item;
  };
  function appendRelationLayers(container, { situational = [], adaptive = [] }, state, { situationalLabel = '当前态度', showSituationalVisibility = true } = {}) {
    let count = 0;
    for (const [label, values] of [[situationalLabel, situational], ['长期相处方式', adaptive]]) {
      if (!values.length) continue;
      const group = element('div', 'qqj-relation-layer'); group.append(element('strong', 'qqj-relation-layer-title', label));
      const list = element('ul', 'qqj-relation-items'); for (const value of values) list.append(relationItem(value, state, { showVisibility: label === situationalLabel && showSituationalVisibility })); group.append(list); container.append(group); count += values.length;
    }
    return count;
  }
  function lastHistoricalRelation(state, subjectEntityId, towardEntityId) {
    if (!subjectEntityId || !towardEntityId) return null;
    const floors = [...(state.floors ?? [])]
      .filter(floor => Array.isArray(floor.cse?.record?.endStateSubjects))
      .sort((left, right) => (messageIndexFor(state, right) ?? -1) - (messageIndexFor(state, left) ?? -1)
        || (right.assistantSeq ?? 0) - (left.assistantSeq ?? 0));
    for (const floor of floors) {
      const subject = floor.cse.record.endStateSubjects.find(value => value.subjectEntityId === subjectEntityId);
      const values = {
        situational: (subject?.situational ?? []).filter(item => item.towardEntityId === towardEntityId),
        adaptive: (subject?.adaptive ?? []).filter(item => item.towardEntityId === towardEntityId),
      };
      if (values.situational.length || values.adaptive.length) return { floor, values };
    }
    return null;
  }
  function renderRelationLane(label, values, state, side, historical = null) {
    const lane = element('section', `qqj-relation-lane ${side}`); lane.append(element('strong', 'qqj-relation-lane-title', label));
    if (!appendRelationLayers(lane, values, state)) {
      if (historical) {
        lane.append(element('span', 'v3-memory-status', `最后关系记录 · ${floorCopy(state, historical.floor)}`));
        appendRelationLayers(lane, historical.values, state, { situationalLabel: '当时态度', showSituationalVisibility: false });
      } else lane.append(element('p', 'settings-hint', '暂无已保存的关系状态。'));
    }
    return lane;
  }
  function renderUserAnchor(userSubject, userEntity, state) {
    const anchor = element('section', 'qqj-user-anchor');
    const title = element('div', 'qqj-user-anchor-title'); title.append(element('strong', '', userEntity?.displayName || userSubject?.displayName || '你')); anchor.append(title);
    if (!userSubject) { anchor.append(element('p', 'settings-hint', '还没有已保存的人物状态。')); return anchor; }
    const key = `${state.chatId ?? 'no-chat'}:${userSubject.subjectEntityId}`, draft = editors.cseDrafts.get(key);
    anchor.setAttribute('data-qqj-cse-entity-id', userSubject.subjectEntityId); if (draft) anchor.className += ' qqj-manual-editor-host';
    {
      appendSubjectGroups(anchor, userSubject, state, { situational: (userSubject.situational ?? []).filter(item => !item.towardEntityId), showMeta: false, groupAdaptiveByTarget: true, showSituationalVisibility: true });
      const editLabel = userEntity?.specialRole === 'user' ? '编辑我的状态' : '编辑人物状态';
      const edit = element('button', 'secondary-action qqj-cse-edit-action', editLabel); edit.type = 'button'; edit.disabled = workBusy(state) || !editors.canEditCse() || !state.currentStateId || !state.currentStateFingerprint;
      edit.addEventListener('click', () => { const copyItems = values => (values ?? []).map(item => ({ itemId: item.id, text: item.text, visibility: item.visibility, towardEntityId: item.towardEntityId ?? null, origin: item.origin })); editors.openCseEditor(key, { chatId: state.chatId, subjectEntityId: userSubject.subjectEntityId, expectedCurrentStateId: state.currentStateId, expectedCurrentStateFingerprint: state.currentStateFingerprint, core: copyItems(userSubject.core), adaptive: copyItems(userSubject.adaptive), situational: copyItems(userSubject.situational), saving: false, saveError: '' }, state, `${editLabel} · ${userEntity?.displayName || userSubject.displayName}`); });
      title.append(edit);
    }
    return anchor;
  }
  function renderPeople(state, nextPeopleState) {
    peopleState = nextPeopleState;
    if (peopleMode === 'history') return renderCseHistory(state);
    const pageNode = element('section', 'qqj-page qqj-people-page');
    pageNode.append(pageStatus(state));
    const subjects = state.cseSubjects ?? [], subjectById = new Map(subjects.map(subject => [subject.subjectEntityId, subject]));
    const userEntity = (state.memoryEntities ?? []).find(entity => entity.specialRole === 'user'), userSubject = userEntity ? subjectById.get(userEntity.entityId) : null;
    const candidates = (peopleState?.people ?? []).filter(person => person.entityId !== userEntity?.entityId), important = candidates.filter(person => person.selected), more = candidates.filter(person => !person.selected);
    if (!selectedCsePersonId || !important.some(person => person.entityId === selectedCsePersonId)) selectedCsePersonId = important[0]?.entityId ?? null;
    pageNode.append(renderUserAnchor(userSubject, userEntity, state));
    const sectionHeading = element('header', 'qqj-cse-page-heading'); sectionHeading.append(element('strong', '', '关系往来'));
    const history = element('button', 'secondary-action qqj-cse-view-toggle', '分析记录'); history.type = 'button'; history.addEventListener('click', () => switchPeopleMode('history')); sectionHeading.append(history); pageNode.append(sectionHeading);
    const switchRow = element('div', 'qqj-relation-switch-row'), switcher = bindHorizontalStrip(element('div', 'qqj-relation-switcher')); relationSwitcherNode = switcher;
    for (const person of important) { const button = element('button', `qqj-relation-person${person.entityId === selectedCsePersonId ? ' active' : ''}`, person.displayName); button.type = 'button'; button.setAttribute('aria-pressed', String(person.entityId === selectedCsePersonId)); button.addEventListener('click', () => { selectedCsePersonId = person.entityId; showMoreCsePeople = false; redrawPage(); }); switcher.append(button); }
    if (!important.length) switcher.append(element('span', 'qqj-profile-switch-empty', peopleRuntime ? '尚未选择重要人物' : '暂无人物状态'));
    const moreToggle = element('button', `secondary-action qqj-relation-more-toggle${showMoreCsePeople ? ' active' : ''}`, showMoreCsePeople ? '返回关系' : `更多人物（${more.length}）`); moreToggle.type = 'button'; moreToggle.setAttribute('aria-pressed', String(showMoreCsePeople)); moreToggle.addEventListener('click', () => { showMoreCsePeople = !showMoreCsePeople; redrawPage(); });
    switchRow.append(switcher, moreToggle); pageNode.append(switchRow);
    const selectedPerson = important.find(person => person.entityId === selectedCsePersonId), selectedSubject = selectedPerson ? subjectById.get(selectedPerson.entityId) : null;
    if (showMoreCsePeople) {
      const picker = element('section', 'qqj-profile-picker qqj-cse-more'), pickerHeading = element('header', 'qqj-profile-picker-heading');
      const order = element('button', 'secondary-action qqj-people-order-open', '排序'); order.type = 'button'; order.disabled = Boolean(peopleState?.active) || candidates.length < 2; order.addEventListener('click', () => {
        showOrder(candidates, peopleState?.chatId);
      });
      const search = element('input', 'settings-input qqj-profile-picker-search');
      const temporaryToggle = element('button', 'secondary-action qqj-temporary-people-toggle');
      search.type = 'search';
      search.placeholder = '搜索人物';
      search.value = csePeopleQuery;
      search.setAttribute('aria-label', '搜索更多人物');
      temporaryToggle.type = 'button';
      picker.setAttribute('aria-label', '更多人物');
      pickerHeading.append(search, order, temporaryToggle);
      picker.append(pickerHeading);
      const moreList = element('div', 'qqj-more-people-list'), rows = [];
      moreList.setAttribute('role', 'group');
      for (const person of more) {
        const node = renderSubject(subjectById.get(person.entityId), state, { person, ownOnly: true });
        moreList.append(node);
        rows.push({ person, node });
      }
      const empty = element('p', 'settings-hint');
      moreList.append(empty);
      const paint = () => {
        const projection = peoplePickerProjection(more, { query: csePeopleQuery, showTemporary: showTemporaryCsePeople });
        const visibleIds = new Set(projection.visible.map(person => person.entityId));
        for (const row of rows) row.node.hidden = !visibleIds.has(row.person.entityId);
        moreList.setAttribute('aria-label', `显示 ${projection.visible.length} 位人物，共 ${more.length} 位`);
        temporaryToggle.hidden = Boolean(csePeopleQuery.trim()) || !projection.collapsedCount;
        temporaryToggle.textContent = showTemporaryCsePeople ? '收起临时人物' : `临时人物（${projection.collapsedCount}）`;
        temporaryToggle.setAttribute('aria-label', `${showTemporaryCsePeople ? '收起' : '显示'}临时人物（${projection.collapsedCount}）`);
        temporaryToggle.setAttribute('aria-pressed', String(showTemporaryCsePeople));
        empty.hidden = projection.visible.length > 0;
        empty.textContent = !more.length ? '当前没有其他已识别人物。' : csePeopleQuery.trim() ? '没有匹配的人物。'
          : '临时人物已收起，可点击“临时人物”或搜索姓名、称呼。';
      };
      let composing = false;
      search.addEventListener('compositionstart', () => { composing = true; });
      search.addEventListener('compositionend', () => {
        composing = false;
        csePeopleQuery = search.value;
        paint();
      });
      const update = () => {
        csePeopleQuery = search.value;
        if (!composing) paint();
      };
      search.addEventListener('input', update);
      search.addEventListener('search', update);
      temporaryToggle.addEventListener('click', () => {
        showTemporaryCsePeople = !showTemporaryCsePeople;
        paint();
      });
      paint();
      picker.append(moreList); pageNode.append(picker);
    } else if (selectedPerson && !userEntity) {
      pageNode.append(renderSubject(selectedSubject, state, { person: selectedPerson, ownOnly: true }));
    } else if (selectedPerson) {
      const pair = element('section', 'qqj-relation-card');
      const pairHead = element('header', 'qqj-relation-head'), pairMenu = element('details', 'qqj-memory-menu qqj-relation-menu');
      const pairMenuToggle = element('summary', 'qqj-memory-menu-toggle', '⋮'); pairMenuToggle.setAttribute('aria-label', '关系操作'); pairMenuToggle.setAttribute('title', '关系操作');
      const pairActions = element('div', 'qqj-memory-menu-pop'); pairHead.append(element('strong', '', selectedPerson.displayName), element('span', '', '⇄ 你')); pair.append(pairHead);
      const dual = element('div', 'qqj-relation-dual');
      const userToward = { situational: (userSubject?.situational ?? []).filter(item => item.towardEntityId === selectedPerson.entityId), adaptive: (userSubject?.adaptive ?? []).filter(item => item.towardEntityId === selectedPerson.entityId) };
      const personToward = { situational: (selectedSubject?.situational ?? []).filter(item => item.towardEntityId === userEntity?.entityId), adaptive: (selectedSubject?.adaptive ?? []).filter(item => item.towardEntityId === userEntity?.entityId) };
      const userTowardHistory = userToward.situational.length || userToward.adaptive.length ? null : lastHistoricalRelation(state, userEntity?.entityId, selectedPerson.entityId);
      const personTowardHistory = personToward.situational.length || personToward.adaptive.length ? null : lastHistoricalRelation(state, selectedPerson.entityId, userEntity?.entityId);
      const relationNote = renderSubject(selectedSubject, state, { person: selectedPerson, ownOnly: true, relationNote: true, actionsContainer: pairActions });
      if (pairActions.children.length) { pairMenu.append(pairMenuToggle, pairActions); pairHead.append(operationMenus.register(pairMenu)); }
      dual.append(renderRelationLane(`你 → ${selectedPerson.displayName}`, userToward, state, 'from-user', userTowardHistory), element('span', 'qqj-relation-divider'), renderRelationLane(`${selectedPerson.displayName} → 你`, personToward, state, 'toward-user', personTowardHistory)); pair.append(dual, relationNote); pageNode.append(pair);
      const otherRelations = ['situational', 'adaptive'].flatMap(category => (selectedSubject?.[category] ?? []).filter(item => item.towardEntityId && item.towardEntityId !== userEntity?.entityId && item.towardEntityId !== selectedPerson.entityId).map(item => ({ category, item })));
      if (otherRelations.length) {
        const others = setDetailsState(element('details', 'qqj-other-relations'), `other-relations:${selectedPerson.entityId}`, false);
        const otherSummary = element('summary', 'qqj-section-summary'); otherSummary.append(element('strong', '', `${selectedPerson.displayName}与其他人物`), element('span', 'v3-memory-status', `${otherRelations.length} 条`)); others.append(otherSummary);
        const otherBody = element('div', 'qqj-other-relations-body'), entityNames = new Map((state.memoryEntities ?? []).map(entity => [entity.entityId, entity.displayName]));
        const grouped = new Map();
        for (const { category, item } of otherRelations) { const group = grouped.get(item.towardEntityId) ?? { situational: [], adaptive: [], displayName: entityNames.get(item.towardEntityId) ?? item.towardDisplayName ?? '未知人物' }; group[category].push(item); grouped.set(item.towardEntityId, group); }
        for (const group of grouped.values()) { const rowNode = element('section', 'qqj-other-relation'); rowNode.append(element('strong', '', `${selectedPerson.displayName} → ${group.displayName}`)); appendRelationLayers(rowNode, group, state); otherBody.append(rowNode); }
        others.append(otherBody); pageNode.append(others);
      }
    }
    if (replayErrorCopy(state)) pageNode.append(element('p', 'v3-foundation-feedback error', replayErrorCopy(state))); return pageNode;
  }

  function beforeRender(page) {
    if (page !== 'people' || peopleMode !== 'history') cseHistoryUi = null;
    if (relationSwitcherNode) relationSwitcherScrollLeft = Number(relationSwitcherNode.scrollLeft) || 0;
    relationSwitcherNode = null;
  }
  function restoreScroll(state) {
    const previousSignature = relationSwitcherSignature, previousChatId = relationSwitcherChatId;
    if (relationSwitcherNode) {
      const userEntityId = (state.memoryEntities ?? []).find(entity => entity.specialRole === 'user')?.entityId ?? null;
      const nextSignature = JSON.stringify((peopleState?.people ?? []).filter(person => person.entityId !== userEntityId && person.selected).map(person => person.entityId).sort());
      const preserveScroll = previousChatId === (state.chatId ?? null) && previousSignature === nextSignature;
      relationSwitcherNode.scrollLeft = preserveScroll ? relationSwitcherScrollLeft : 0;
      relationSwitcherSignature = nextSignature; relationSwitcherChatId = state.chatId ?? null; relationSwitcherScrollLeft = relationSwitcherNode.scrollLeft;
    }
  }

  return {
    get mode() { return peopleMode; },
    render: renderPeople,
    beforeRender,
    restoreScroll,
    updateHistory: state => peopleMode === 'history' && cseHistoryUi?.update(state),
    forgetHistory: () => { cseHistoryUi = null; },
    reset(nextChatId) {
      cseHistoryUi = null; cseSearchQuery = ''; peopleMode = 'current'; selectedCsePersonId = null; showMoreCsePeople = false; showTemporaryCsePeople = false; csePeopleQuery = '';
      peopleScroll.set('current', 0); peopleScroll.set('history', 0);
      relationSwitcherNode = null; relationSwitcherSignature = null; relationSwitcherChatId = nextChatId; relationSwitcherScrollLeft = 0;
    },
  };
}
