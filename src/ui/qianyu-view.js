import { publicErrorMessage } from '../public-error.js';

const labels = { echo_chain:'回声线索', echo_reject:'回声配对排除', summary: '千结摘要', evidence_text: '千结传话与内心', evidence_record: '千结事实', event_text: '千事文字', bound_name: '千事人物称呼', profile_name: '千人主名', unbound_name: '千事姓名', place_parent: '千窗地点归属', state_change: '双丝网', profile_update: '千人档案', people_merge: '千人人物合并', people_delete: '千人删除人物', place_create: '千窗新增地点', place_update: '千窗修改地点', place_merge: '千窗合并地点', place_delete: '千窗删除地点', place_attach_children: '千窗批量归属', todo_create: '千事新增待办', event_update: '千事修正事件', event_delete: '千事删除事件', matter_status: '千事状态', matter_following: '千事关注', memory_metadata: '千结记忆', people_selection: '千人重要人物', people_order: '千人人物顺序', people_avatar_remove: '千人移除头像', prequel_edit: '前情', time_create: '新增近期事项', time_update: '修改近期事项', time_delete: '永久删除近期事项', wrapper_update: '白鳥共享正文清洗规则' };
const describe = value => Array.isArray(value) ? value.map(person => person.name ?? String(person)).join('、') : String(value ?? '');

export function createQianyuView({ runtime, renderAssistantMarkdown, confirmImpl = null, documentRef = globalThis.document } = {}) {
  let root, transcript, composer, input, sendButton, clearButton, status, actions, confirmButton, cancelButton;
  let unsubscribe, active=false,lastMessages=0,lastChatKey=null,lastPlanKey=null,lastContentKey=null,currentState=null;
  const node = (tag, className = '', text = '') => { const item = documentRef.createElement(tag);if (className) item.className = className;if (text) item.textContent = text;return item; };
  const button = (text, className, handler) => { const item = node('button', className, text);item.type = 'button';item.addEventListener('click', handler);return item; };
  const showError = error => { if (status) { status.textContent = publicErrorMessage(error, {fallback:'千语操作失败，请重试。'});status.classList.add('error'); } };
  const locked=state=>state.busy||state.saving||state.loading;
  const groupLabels={
    echo_chain:n=>`整理${n}条回声线索`,echo_reject:n=>`排除${n}组错误配对`,
    summary:n=>`修订${n}处摘要`,evidence_text:n=>`修订${n}处传话或内心记录`,evidence_record:n=>`修订${n}项楼层事实`,event_text:n=>`修订${n}处事项文字`,
    bound_name:n=>`更正${n}处事项人物称呼`,unbound_name:n=>`更正${n}处事项姓名`,
    profile_name:n=>`修改${n}个人物主名`,profile_update:n=>`修订${n}项人物档案`,
    people_merge:n=>`合并${n}组人物`,people_delete:n=>`删除${n}个人物`,
    people_selection:n=>`调整${n}项重要人物选择`,people_order:n=>`调整${n}项人物顺序`,
    people_avatar_remove:n=>`移除${n}个头像绑定`,state_change:n=>`整理${n}项人物状态`,
    place_create:n=>`新增${n}处地点`,place_update:n=>`修订${n}项地点资料`,
    place_parent:n=>`调整${n}处地点归属`,place_attach_children:n=>`调整${n}组下级地点归属`,
    place_merge:n=>`合并${n}组地点`,place_delete:n=>`删除${n}处地点`,
    todo_create:n=>`新增${n}项待办`,event_update:n=>`修订${n}项事件`,event_delete:n=>`删除${n}项事件`,
    matter_status:n=>`调整${n}项事项状态`,matter_following:n=>`调整${n}项持续关注`,
    memory_metadata:n=>`修订${n}处楼层记忆`,prequel_edit:n=>`调整${n}处前情提要`,
    time_create:n=>`新增${n}项近期事项`,time_update:n=>`调整${n}项近期事项`,
    time_delete:n=>`永久删除${n}项已停止事项`,wrapper_update:()=> '调整白鳥共享正文清洗规则',
  };
  const groupImpacts={
    people_merge:'合并人物身份及历史引用，按每组方案保留指定档案与头像。',
    people_delete:'移除人物档案、头像和重要人物选择，保留剧情正文、摘要、历史状态与磁盘图片。',
    place_merge:'迁移下级地点和历史引用，按各组合并方案处理人工资料冲突。',
    event_delete:'所选事件及其关联进展移除，可能改变事项进度与期限提醒。',
    place_delete:'删除所选地点，其下级地点保留并解除归属。',
    time_delete:'包含所选停止事项的完整时间历史，不可恢复。',
    state_change:'按各项方案整理人物状态，受修改的旧数值依原有人工编辑规则处理。',
    wrapper_update:'白鳥系列所有聊天共享；影响后续正文清洗，现存摘要与历史记录不批量重写。',
  };
  function rowEntry(plan,item){
    return plan.entries?.find(entry=>entry.ids.includes(item.id));
  }
  function makeItem(item,plan){
    const entry=rowEntry(plan,item),row=node('div','qqj-qianyu-item');
    const title=`${labels[item.kind]??'修改'}${item.label&&item.kind!=='wrapper_update'?` · ${item.label}`:''}${entry?.messageIndex!=null?` · 酒馆${entry.messageIndex}楼`:item.kind!=='memory_metadata'&&item.ref?.startsWith('M')?` · ${item.ref}`:''}`;
    row.append(node('h4','qqj-qianyu-item-title',title));
    const issue=plan.blocked?.[item.id]??plan.failures?.[item.id];
    if(issue||item.reviewNotice)row.append(node('p',issue?'qqj-qianyu-error':'qqj-qianyu-note',issue??item.reviewNotice));
    row.append(node('div','qqj-qianyu-before',`改前  ${describe(item.from)}`),node('div','qqj-qianyu-after',`改后  ${describe(item.to)||'删除'}`));
    if(item.reason)row.append(node('p','qqj-qianyu-note',item.reason));
    for(const effect of item.effects??[])row.append(node('p','qqj-qianyu-note',effect));
    for(const sample of entry?.localSamples??[]){
      const detail=node('details','qqj-qianyu-full');
      detail.append(node('summary','',`酒馆${sample.messageIndex}楼 · 净正文试跑（${sample.beforeCharacters} → ${sample.afterCharacters}字符）`));
      detail.append(node('div','qqj-qianyu-before',`改前
${sample.before}`),node('div','qqj-qianyu-after',`改后
${sample.after}`));
      detail.open=!!item.reviewNotice;row.append(detail);
    }
    if(item.kind==='summary'&&entry&&(entry.locationEffect==='rederive'||entry.positionCount)){
      row.append(node('p','qqj-qianyu-note',entry.locationEffect==='rederive'?`重新核查地点，现有${entry.positionCount}条历史位置会撤销。`:`保留原有地点与${entry.positionCount}条历史位置。`));
    }
    if(entry&&entry.ids[0]===item.id&&['summary','evidence_text','event_text','bound_name','unbound_name'].includes(item.kind)){
      const detail=node('details','qqj-qianyu-full');
      detail.append(node('summary','',`${entry.messageIndex!=null?`酒馆${entry.messageIndex}楼 · `:''}${labels[entry.kind]??'修改'}完整改前与改后`));
      detail.append(node('div','qqj-qianyu-before',`改前
${describe(entry.before)}`),node('div','qqj-qianyu-after',`改后
${describe(entry.after)}`));
      detail.open=!!item.reviewNotice;row.append(detail);
    }
    return row;
  }
  function makeGroup(kind,items,plan,openKinds){
    const section=node('section','qqj-qianyu-group'),details=node('details','qqj-qianyu-group-details');
    details.dataset.kind=kind;
    const summary=groupLabels[kind]?.(items.length)??`${labels[kind]??'修改'}（${items.length}项）`;
    details.append(node('summary','',summary));
    function populate(){
      if(details.open&&details.children.length===1){
        const content=node('div','qqj-qianyu-group-items');
        for(const item of items)content.append(makeItem(item,plan));
        details.append(content);
      }
    }
    details.addEventListener('toggle',populate);
    if(openKinds.has(kind)){details.open=true;populate();}
    section.append(details);
    const common=(items[0].effects??[]).filter(effect=>items.every(item=>(item.effects??[]).includes(effect)));
    const impact=groupImpacts[kind]?[groupImpacts[kind]]:common.slice(0,2);
    for(const text of [...new Set(impact)])section.append(node('p','qqj-qianyu-note',text));
    const ready=new Set(plan.ready??[]),waiting=items.filter(item=>!ready.has(item.id)).length;
    if(waiting)section.append(node('p','qqj-qianyu-error',`${waiting}项暂待核对`));
    if(items.some(item=>item.reviewNotice))section.append(node('p','qqj-qianyu-note','已按当前资料重新核对，展开可查看新差异。'));
    return section;
  }
  function makePlan(plan,openKinds){
    const section=node('section','qqj-qianyu-plan');
    section.append(node('h3','',`待确认修改（${plan.items.length}项）`));
    if(plan.carried)section.append(node('p','qqj-qianyu-note','沿用上一版修改方案。'));
    if(plan.items.length===1)section.append(makeItem(plan.items[0],plan));
    else{
      const groups=new Map();
      for(const item of plan.items){
        if(!groups.has(item.kind))groups.set(item.kind,[]);
        groups.get(item.kind).push(item);
      }
      for(const [kind,items] of groups)section.append(makeGroup(kind,items,plan,openKinds));
    }
    return section;
  }
  function updateActions(state){
    const plan=state.plan,items=plan?.items??[],ready=plan?.ready??[];
    actions.hidden=!items.length;
    confirmButton.textContent=state.saving?'处理中…':`确认保存（${ready.length}项）`;
    confirmButton.disabled=locked(state)||!ready.length||!plan?.token;
    cancelButton.disabled=locked(state);
  }
  function render(state = runtime?.getState?.()) {
    if (!active || !root || !state) return;
    currentState=state;
    if(lastChatKey!==state.chatKey){
      input.value='';resizeInput();lastMessages=0;lastPlanKey=null;lastContentKey=null;lastChatKey=state.chatKey;
    }
    const plan=state.plan;
    // Saving progress alone does not rebuild an open group of details.
    const planKey=plan?.items?.map(p=>`${p.id}:${p.from}:${p.to}`).join('|')??null;
    const contentKey=JSON.stringify([state.messages,plan?.items?.map(({id,kind,ref,label,from,to,reason,effects,reviewNotice})=>({id,kind,ref,label,from,to,reason,effects,reviewNotice})),plan?.entries,plan?.blocked,plan?.failures,plan?.ready,plan?.carried]);
    if(contentKey!==lastContentKey){
      const scroll=transcript.scrollTop,nearBottom=transcript.scrollHeight-transcript.clientHeight-scroll<56,fragment=documentRef.createDocumentFragment();
      const openKinds=lastPlanKey?new Set([...transcript.querySelectorAll('.qqj-qianyu-group-details[open]')].map(detail=>detail.dataset.kind)):new Set();
      let planStart=null;
      if(!state.messages.length)fragment.append(node('p','qqj-qianyu-welcome','查一件旧事，核对一段摘要，或让千语整理已有记忆。'));
      for(const message of state.messages){
        const isUser=message.role==='user',item=node('article',`qqj-qianyu-message ${isUser?'user':'assistant'}`),content=node('div','qqj-qianyu-text',message.content);
        if(!isUser&&typeof renderAssistantMarkdown==='function'){
          try{content.classList.add('qqj-qianyu-markdown');content.replaceChildren(renderAssistantMarkdown(message.content));}
          catch { /* 渲染失败时保留原始答复。 */ }
        }
        item.append(node('span','qqj-qianyu-speaker',isUser?'你':'千语'),content);fragment.append(item);
      }
      if(plan?.items?.length){
        planStart=makePlan(plan,openKinds);fragment.append(planStart);
      }
      transcript.replaceChildren(fragment);
      updateActions(state);
      if(planStart&&planKey!==lastPlanKey)transcript.scrollTop=planStart.offsetTop-transcript.offsetTop;
      else if(!planStart&&(nearBottom||state.messages.length!==lastMessages))transcript.scrollTop=transcript.scrollHeight;
      else transcript.scrollTop=scroll;
      lastContentKey=contentKey;lastPlanKey=planKey;
    }else updateActions(state);
    lastMessages=state.messages.length;sendButton.textContent=state.busy?'停止':'发送';sendButton.disabled=state.saving||state.loading;
    clearButton.hidden=!state.messages.length&&!plan;clearButton.disabled=locked(state);
    status.textContent=state.error||state.progress||(state.loading?'读取历史…':state.saving?'保存中…':plan?.error??'');
    status.classList.toggle('error',!!(state.error||!state.saving&&!state.busy&&plan?.error));
  }
  async function submit() {
    const state=runtime.getState();if(state.busy){runtime.stop();return;}
    const text=input.value.trim();if(!text||state.saving)return;input.value='';resizeInput();
    try { await runtime.send(text); } catch(error){input.value=text;resizeInput();showError(error);}
  }
  function resizeInput() {
    if (!input) return;
    input.style.height = '';
    const minimum = input.getBoundingClientRect().height, border = input.offsetHeight - input.clientHeight;
    const wanted = Math.max(minimum, input.scrollHeight + border);
    if (wanted > minimum + 1) input.style.height = `${Math.min(120, wanted)}px`;
    input.style.overflowY = wanted > 120 ? 'auto' : 'hidden';
  }
  function mount(view) {
    // 切回千语时是新建的对话节点，需要重新渲染已保留的历史。
    lastContentKey=null;lastPlanKey=null;lastMessages=0;
    root=node('section','qqj-qianyu-page');transcript=node('div','qqj-qianyu-transcript');transcript.setAttribute('role','log');transcript.setAttribute('aria-live','polite');
    composer=node('div','qqj-qianyu-composer');status=node('div','qqj-qianyu-status');status.setAttribute('role','status');
    actions=node('div','qqj-history-search qqj-qianyu-actions');
    confirmButton=button('确认保存','secondary-action qqj-replace-apply',()=>{
      const plan=currentState?.plan;
      if(plan?.token&&plan.ready?.length)Promise.resolve(runtime.confirm(plan.token,plan.ready)).catch(showError);
    });
    cancelButton=button('取消','secondary-action qqj-replace-toggle',()=>runtime.cancel());
    actions.append(confirmButton,cancelButton);actions.hidden=true;
    const form=node('form','qqj-history-search qqj-qianyu-input-row');input=node('textarea','settings-input qqj-history-search-input qqj-qianyu-input');input.rows=1;input.placeholder='问千语…';input.setAttribute('aria-label','输入你想查或改的记忆');
    sendButton=button('发送','secondary-action qqj-replace-toggle',submit);input.addEventListener('input',resizeInput);form.addEventListener('submit',event=>{event.preventDefault();void submit();});
    const browser = documentRef.defaultView;
    const nav = browser?.navigator;
    const mobile = nav?.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(nav?.userAgent)
      || (!/Windows/i.test(nav?.userAgent) && browser?.matchMedia?.('(pointer: coarse)')?.matches);
    if (mobile) {
      input.setAttribute('enterkeyhint', 'enter');
    } else {
      input.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        void submit();
      });
    }
    clearButton=button('清空','secondary-action qqj-replace-toggle qqj-qianyu-clear',async()=>{try{const key=runtime.getState().chatKey;const confirmed=await confirmImpl?.({title:'清空千语对话',body:'清空当前聊天的千语历史和未确认草案？',confirmText:'清空',cancelText:'取消'});if(confirmed&&runtime.getState().chatKey===key)await runtime.clear();}catch(error){showError(error);}});
    clearButton.setAttribute('aria-label','清空对话');
    form.append(clearButton,input,sendButton);composer.append(actions,status,form);root.append(transcript,composer);view.replaceChildren(root);
  }
  function activate() {active=true;unsubscribe??=runtime?.subscribe?.(render);runtime?.refresh?.();render();return { status: 'ready' };}
  function deactivate() {active=false;unsubscribe?.();unsubscribe=null;}
  return {mount,activate,deactivate};
}
