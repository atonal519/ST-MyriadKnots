import { visibleAnchorBounds } from './operation-menu-controller.js';
import { storyCoverageKey } from '../v3/story-source.js';
import { createThreadEchoSession } from '../v3/thread-echo/session.js';
import { sharedUiCss } from './shared-ui-style.js';

const MARK = '[data-qqj-echo-word]';
const OMIT = 'script,style,button,input,textarea,select,a,code,pre,[hidden],[aria-hidden="true"],.qqj-inline-host,[data-qqj-inline-host],[data-qqj-echo-host]';
const WORD_STYLE = `[data-qqj-echo-word]{font:inherit;color:inherit;text-decoration-line:underline;text-decoration-style:solid;text-decoration-thickness:1px;text-underline-offset:3px;text-decoration-color:color-mix(in srgb,var(--qqj-echo-knot,currentColor) 72%,currentColor);cursor:pointer;background:none;border:0;padding:0;box-shadow:none}[data-qqj-echo-word][aria-expanded="true"]{text-decoration-color:var(--qqj-echo-knot,currentColor);text-decoration-thickness:1.5px}[data-qqj-echo-word][data-removed="true"]{text-decoration-style:dotted;opacity:.85}[data-qqj-echo-word]:focus-visible{outline:1px solid var(--qqj-echo-knot,currentColor);outline-offset:2px}`;
const CARD_STYLE = `${sharedUiCss}
:host{display:block;position:fixed;top:0;left:0;z-index:3990;box-sizing:border-box;color:inherit;font:inherit;text-shadow:none;visibility:hidden;pointer-events:auto;--qqj-echo-anchor-x:10px}
*,*::before,*::after{box-sizing:border-box}.pointer{position:absolute;top:-4px;left:var(--qqj-echo-anchor-x);width:8px;height:8px;transform:translateX(-50%) rotate(45deg);background:var(--qqj-color-surface);border-top:1px solid var(--qqj-color-line);border-left:1px solid var(--qqj-color-line);pointer-events:none}:host([data-up]) .pointer{top:auto;bottom:-4px;border:0;border-right:1px solid var(--qqj-color-line);border-bottom:1px solid var(--qqj-color-line)}
.card{border:1px solid var(--qqj-color-line);border-left:2px solid var(--qqj-color-accent);border-radius:var(--qqj-radius-card);padding:5px 9px 4px;background:var(--qqj-color-surface);color:inherit;box-shadow:0 5px 18px rgba(20,28,40,.15);max-height:inherit;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}.head{display:flex;align-items:center;gap:5px;color:var(--qqj-color-muted);font-size:max(10px,.73em);line-height:1.45;min-width:0}.kind{color:var(--qqj-color-accent);font-weight:600}.head .spacer{flex:1}.quote{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.9em;line-height:1.65;margin:3px 0 5px;color:inherit}.context{color:var(--qqj-color-muted);font-size:max(11px,.8em);white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55;margin:4px 0}.context[hidden]{display:none}
.actions{display:flex;align-items:center;flex-wrap:wrap;gap:0 12px;border-top:1px solid var(--qqj-color-line);min-width:0}.action,.close{appearance:none;border:0;background:transparent;box-shadow:none;color:var(--qqj-color-muted);font:inherit;font-size:max(11px,.75em);font-weight:400;padding:2px 0;min-height:28px;cursor:pointer;display:inline-flex;align-items:center;gap:3px}.action.primary{color:var(--qqj-color-accent);font-weight:500}.close{width:26px;min-height:26px;justify-content:center;flex:none;padding:0;font-size:16px;line-height:1}.action:focus-visible,.close:focus-visible{outline:2px solid var(--qqj-color-accent);outline-offset:1px;border-radius:var(--qqj-radius-control)}.action:hover,.close:hover{color:var(--qqj-color-accent)}.action[hidden]{display:none}.actions .spacer{flex:1}
@media(pointer:coarse){.action{min-height:36px}.close{width:36px;min-height:36px}.card{padding-top:2px}.actions{gap:0 7px}}
`;

const clean = value => String(value ?? '').replace(/[\s*_`#~<>\[\]{}“”‘’"「」]/gu, '');
function adjacentScore(context, left, right) {
  const before = clean(context.beforeText), after = clean(context.afterText), a = clean(left), b = clean(right);
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(before.length,a.length) && before[before.length-1-prefix]===a[a.length-1-prefix]) prefix++;
  while (suffix < Math.min(after.length,b.length) && after[suffix]===b[suffix]) suffix++;
  return prefix + suffix;
}

// Locate a literal word in rendered Markdown, allowing repeated names when the surrounding rendered text identifies the occurrence.
export function locateEchoWord(body, link) {
  const document = body.ownerDocument;
  const walker = document.createTreeWalker(body, 4);
  const nodes = []; let text = '';
  for (let node=walker.nextNode();node;node=walker.nextNode()) {
    if (!node.nodeValue || node.parentElement?.closest(OMIT)) continue;
    nodes.push({node,start:text.length}); text+=node.nodeValue;
  }
  const candidates=[];
  for (const {node,start} of nodes) {
    if (node.parentElement?.closest(MARK)) continue;
    const value=node.nodeValue;
    for (let offset=value.indexOf(link.term);offset>=0;offset=value.indexOf(link.term,offset+link.term.length)) {
      const absolute=start+offset;
      candidates.push({node,offset,score:adjacentScore(link,text.slice(Math.max(0,absolute-90),absolute),text.slice(absolute+link.term.length,absolute+link.term.length+90))});
    }
  }
  candidates.sort((a,b)=>b.score-a.score);
  if (!candidates.length || candidates.length>1 && candidates[0].score===candidates[1].score) return null;
  const chosen=candidates[0];
  const range=document.createRange(); range.setStart(chosen.node,chosen.offset); range.setEnd(chosen.node,chosen.offset+link.term.length);
  if (!range.getClientRects().length) return null;
  return range;
}

function element(document,tag,className,text='') {
  const node=document.createElement(tag); node.className=className; if (text) node.textContent=text; return node;
}

export function createThreadEchoRenderer({memoryRuntime,echoStore,documentRef,windowRef,accountHandleProvider,applyPalette}) {
  let session = null, sourceKey = null, hostSnapshot = null, workspaceRead = null;
  let observer = null, scrollRoot = null, idle = null, style = null, activeStep = null;
  let open = null, palette = {}, removed = new Set(), preferenceKey = null;
  let epoch = 0;
  const entries = new Map(), queue = new Set();
  const doc = documentRef, win = windowRef;
  const storage=()=>{try{return win.localStorage;}catch{return null;}};
  const preferences=chatId=>{
    let account=''; try{account=String(accountHandleProvider?.()??'');}catch{/* local preference unavailable */}
    const key=`qqj.echo.removed.${account}.${chatId}`;
    if(key===preferenceKey)return;
    preferenceKey=key; removed=new Set();
    try{const list=JSON.parse(storage()?.getItem(key)??'[]');if(Array.isArray(list))removed=new Set(list.filter(id=>typeof id==='string'));}catch{/* optional local preference */}
  };
  const save=()=>{try{storage()?.setItem(preferenceKey,JSON.stringify([...removed]));}catch{/* current page remains editable */}};
  const isNear=anchor=>{const r=anchor.getBoundingClientRect();return r.bottom>=-100&&r.top<=(win.innerHeight??768)+100&&r.width>0;};
  const cancelIdle = () => {
    if (idle === null) return;
    if (win.cancelIdleCallback) win.cancelIdleCallback(idle);
    else win.clearTimeout(idle);
    idle = null;
  };
  function onOutsidePointer(event) {
    if (!open) return;
    const path = event.composedPath?.() ?? [];
    if (!path.includes(open.host) && !path.includes(open.mark)) close();
  }
  function onOutsideKey(event) {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
  }
  function onViewportScroll(event) {
    if (open && !(event.composedPath?.() ?? []).includes(open.host)) close();
  }
  function onViewportResize() { if (open) positionPopup(); }
  function popupListeners(add) {
    const method = add ? 'addEventListener' : 'removeEventListener';
    doc[method]('pointerdown',onOutsidePointer,true);
    doc[method]('keydown',onOutsideKey,true);
    doc[method]('scroll',onViewportScroll,true);
    win[method]?.('resize',onViewportResize);
    win.visualViewport?.[method]?.('resize',onViewportResize);
    win.visualViewport?.[method]?.('scroll',onViewportScroll);
  }
  function positionPopup() {
    if (!open) return;
    const { host, mark, entry, point } = open;
    if (!mark.isConnected) { close(); return; }
    const rects = [...mark.getClientRects()];
    const rect = rects.find(value => point && point.y >= value.top && point.y <= value.bottom && point.x >= value.left && point.x <= value.right) ?? rects.at(-1);
    if (!rect) { close(); return; }
    const anchorBounds = visibleAnchorBounds(mark,win);
    if (rect.bottom <= anchorBounds.top || rect.top >= anchorBounds.bottom) { close(); return; }
    // The portal is outside the message. Its available space is the visible chat, not the clipping of a single bubble.
    const chat = doc.querySelector('#chat');
    const bounds = visibleAnchorBounds(chat ?? mark,win);
    const chatRect = chat?.getBoundingClientRect();
    if (chatRect?.height > 0) { bounds.top = Math.max(bounds.top,chatRect.top); bounds.bottom = Math.min(bounds.bottom,chatRect.bottom); }
    const input = doc.querySelector('#send_form')?.getBoundingClientRect();
    if (input?.height > 0 && input.top > bounds.top) bounds.bottom = Math.min(bounds.bottom,input.top);
    if (rect.bottom <= bounds.top || rect.top >= bounds.bottom || rect.right <= bounds.left || rect.left >= bounds.right) { close(); return; }
    // Keep every visible line of a wrapped word clear; the clicked fragment still locates the pointer horizontally.
    const wordTop = Math.max(bounds.top, anchorBounds.top, Math.min(...rects.map(value => value.top)));
    const wordBottom = Math.min(bounds.bottom, anchorBounds.bottom, Math.max(...rects.map(value => value.bottom)));
    const margin = 8, gap = 8;
    const width = Math.min(330,Math.max(0,bounds.right-bounds.left-margin*2));
    const center = rect.left + rect.width/2;
    const x = Math.min(bounds.right-width-margin,Math.max(bounds.left+margin,center-width/2));
    Object.assign(host.style,{ left:'0px',top:'0px',width:`${width}px`,maxHeight:'none',visibility:'hidden',fontSize:win.getComputedStyle(entry.body).fontSize });
    const natural = host.getBoundingClientRect();
    const below = bounds.bottom-wordBottom-gap-margin, above = wordTop-bounds.top-gap-margin;
    const up = natural.height > below && above > below;
    const available = up ? above : below;
    if (width < 120 || available < 55) { close(); return; }
    host.style.maxHeight = `${available}px`;
    const height = Math.min(natural.height,available);
    const y = up ? wordTop-gap-height : wordBottom+gap;
    // The transformed html of some host themes changes the origin of fixed descendants.
    host.style.left = `${x-natural.left}px`;
    host.style.top = `${y-natural.top}px`;
    host.style.setProperty('--qqj-echo-anchor-x',`${Math.max(8,Math.min(width-8,center-x))}px`);
    if (up) host.setAttribute('data-up',''); else host.removeAttribute('data-up');
    host.style.visibility = 'visible';
  }
  function close(refocus=false){
    if(!open)return;
    const previous = open;
    open = null;
    previous.mark.setAttribute('aria-expanded','false');
    previous.resizeObserver?.disconnect();
    popupListeners(false);
    previous.host.remove();
    if(refocus)previous.mark.focus({preventScroll:true});
  }
  function clearEntry(entry){
    queue.delete(entry);
    if (open?.entry === entry) close();
    const parents = new Set();
    for (const marker of entry.markers) {
      if (!marker.parentNode) continue;
      parents.add(marker.parentNode);
      marker.replaceWith(...marker.childNodes);
    }
    for (const parent of parents) parent.normalize?.();
    entry.markers = [];
    entry.state = 'idle';
  }
  function release(messageIndex,body=null){
    const entry=entries.get(messageIndex);
    if(!entry||(body&&entry.body!==body))return;
    observer?.unobserve(entry.body);
    clearEntry(entry);
    entries.delete(messageIndex);
  }
  function clear(){
    epoch++;
    activeStep = null;
    cancelIdle();
    observer?.disconnect();
    observer = null;
    scrollRoot?.removeEventListener('scroll', onScroll);
    scrollRoot = null;
    for (const entry of entries.values()) clearEntry(entry);
    entries.clear();
    queue.clear();
    session = null;
    sourceKey = null;
    hostSnapshot = null;
    workspaceRead = null;
    style?.remove();
    style = null;
  }
  function invalidate(messageIndex = null) {
    // During streaming, an unregistered tail cannot be a historical source or an echo target.
    if (Number.isSafeInteger(messageIndex) && sourceKey && !sourceKey.snapshot.reachable.floors.some(floor => floor.hostLocator.messageIndex === messageIndex)) return;
    clear();
  }
  function ensureStyle() {
    if (style) return;
    style = element(doc,'style','');
    style.textContent = WORD_STYLE;
    (doc.head ?? doc.documentElement).append(style);
  }
  function setPalette(value) {
    palette = value ?? {};
    for (const entry of entries.values()) for (const mark of entry.markers) mark.style.setProperty('--qqj-echo-knot',palette.knot ?? 'currentColor');
    if (open) { applyPalette(open.host); open.host.style.color=palette.ink??win.getComputedStyle(open.entry.body).color; positionPopup(); }
  }
  function button(label,cmd,primary=false){const b=element(doc,'button',`action${primary?' primary':''}`,label);b.type='button';b.dataset.action=cmd;return b;}
  function updateCard(){
    if(!open)return;
    const {link,index,root,mark}=open, witness=link.sources[index];
    const content=root.querySelector('.content'), actions=root.querySelector('.actions');
    const isRemoved=removed.has(witness.id);
    content.replaceChildren();actions.replaceChildren();
    const confirmed=link.kind==='confirmed';
    const head=element(doc,'div','head');head.append(element(doc,'span','kind','回声'),element(doc,'span','',confirmed?'完整脉络':`${witness.archived?'原档':'第 '}${witness.floor} 楼`),element(doc,'span','spacer'));
    const closeButton=element(doc,'button','close','×');closeButton.type='button';closeButton.setAttribute('aria-label','收起回声');closeButton.dataset.action='close';head.append(closeButton);
    content.append(head);
    if(confirmed){
      for(const source of link.sources){
        content.append(element(doc,'div','head',`${source.archived?'原档':'第 '}${source.floor} 楼${source===link.sources.at(-1)?' · 本楼':''}`));
        if(open.context&&source.before)content.append(element(doc,'div','context',source.before));
        content.append(element(doc,'div','quote',source.quote));
        if(open.context&&source.after)content.append(element(doc,'div','context',source.after));
      }
      actions.append(element(doc,'span','spacer'),button(open.context?'收起上下文':'看上下文','context'));
      mark.dataset.removed='false';
      return;
    }
    if(open.context&&!isRemoved&&witness.before)content.append(element(doc,'div','context',witness.before));
    content.append(element(doc,'div','quote',isRemoved?'此条回声已解除。':witness.quote));
    if(open.context&&!isRemoved&&witness.after)content.append(element(doc,'div','context',witness.after));
    if(index>0)actions.append(button(`回到 #${link.sources[index-1].floor}`,'forward',true));
    if(index+1<link.sources.length)actions.append(button(`更早 #${link.sources[index+1].floor}`,'older',true));
    actions.append(element(doc,'span','spacer'));
    if(isRemoved)actions.append(button('恢复','restore'));
    else actions.append(button(open.context?'收起上下文':'看上下文','context'));
    mark.dataset.removed=String(link.sources.every(item=>removed.has(item.id)));
  }
  function display(entry,mark,link,point=null,keyboard=false){
    if(open?.mark===mark){close();return;}
    close();
    const host=element(doc,'div','qqj-echo-host');host.setAttribute('data-qqj-echo-host','true');
    const root=host.attachShadow({mode:'open'});const css=element(doc,'style','');css.textContent=CARD_STYLE;
    const pointer=element(doc,'div','pointer'), card=element(doc,'section','card');card.setAttribute('aria-label','回声原文');
    card.setAttribute('role','dialog'); card.setAttribute('aria-modal','false');
    card.append(element(doc,'div','content'),element(doc,'div','actions'));root.append(css,pointer,card);
    Object.assign(host.style,{position:'fixed',zIndex:'3990'});
    (doc.documentElement ?? doc.body).append(host);
    applyPalette(host); host.style.color=palette.ink??win.getComputedStyle(entry.body).color;
    const firstActive=link.sources.findIndex(item=>!removed.has(item.id));
    open={entry,mark,link,host,root,index:Math.max(0,firstActive),context:false,point};
    popupListeners(true);
    mark.setAttribute('aria-expanded','true');
    root.addEventListener('click',event=>{
      const action=event.target.closest?.('button')?.dataset.action;if(!action||!open||open.root!==root)return;
      event.stopPropagation();
      if(action==='close'){close(true);return;}
      if(action==='older'||action==='forward'){open.index+=action==='older'?1:-1;open.context=false;}
      else if(action==='context')open.context=!open.context;
      else if(action==='restore'){
        if (removed.delete(open.link.sources[open.index].id)) save();
        open.context=false;
      }
      updateCard();
      positionPopup();
      if(event.detail===0)(root.querySelector(`[data-action="${action}"]`)??root.querySelector('.actions button')??root.querySelector('.close'))?.focus();
    });
    root.addEventListener('keydown',event=>{if(event.key==='Escape'){event.stopPropagation();close(true);}});
    updateCard();
    positionPopup();
    if (open && win.ResizeObserver) {
      open.resizeObserver = new win.ResizeObserver(() => { if(open?.host===host)positionPopup(); });
      open.resizeObserver.observe(entry.body);
    }
    if (keyboard && open) root.querySelector('.actions button')?.focus({preventScroll:true});
  }
  function markWord(entry,link){
    const range=locateEchoWord(entry.body,link); if(!range)return;
    const mark=element(doc,'span','');mark.setAttribute('data-qqj-echo-word','true');mark.setAttribute('role','button');mark.tabIndex=0;
    mark.setAttribute('aria-label',`回声：${link.term}`);mark.setAttribute('aria-expanded','false');
    mark.dataset.removed=String(link.sources.every(item=>removed.has(item.id)));
    mark.style.setProperty('--qqj-echo-knot',palette.knot??'currentColor');
    range.surroundContents(mark); entry.markers.push(mark);
    let down;
    mark.addEventListener('pointerdown',event=>{down=[event.clientX,event.clientY];});
    mark.addEventListener('click',event=>{
      if(event.detail>1||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||win.getSelection?.()?.isCollapsed===false
        ||down&&Math.hypot(event.clientX-down[0],event.clientY-down[1])>10){down=null;return;}
      down=null; event.stopPropagation();display(entry,mark,link,{x:event.clientX,y:event.clientY});
    });
    mark.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();display(entry,mark,link,null,true);}else if(event.key==='Escape'&&open?.mark===mark){event.stopPropagation();close(true);}});
  }
  function enqueue(entry) {
    if (entry.state !== 'idle' || !sourceKey || !isNear(entry.body)) return;
    queue.add(entry);
    schedule();
  }
  function schedule(){
    if(idle!==null||activeStep||!queue.size)return;
    const run = () => {
      idle = null;
      void step();
    };
    idle=win.requestIdleCallback?win.requestIdleCallback(run,{timeout:500}):win.setTimeout(run,0);
  }
  async function step(){
    const entry = queue.values().next().value;
    if (!entry) return;
    queue.delete(entry);
    if (!entry.body.isConnected || !isNear(entry.body) || entry.state !== 'idle') { schedule(); return; }
    const stamp = epoch;
    const stepToken = {};
    activeStep = stepToken;
    const current = () => stamp === epoch && entries.get(entry.messageIndex) === entry && entry.body.isConnected;
    entry.state = 'pending';
    try{
      if(!session){
        workspaceRead??=echoStore?echoStore.read(sourceKey.snapshot.reachable.root).catch(()=>null):Promise.resolve(null);
        const workspace=await workspaceRead;
        if(stamp!==epoch)return;
        session=createThreadEchoSession(sourceKey.snapshot,hostSnapshot,workspace?.data);
      }
      const links=await session?.linksAt(entry.messageIndex, current)??[];
      if(stamp!==epoch||entries.get(entry.messageIndex)!==entry||!entry.body.isConnected)return;
      if(win.getSelection?.()?.isCollapsed===false){entry.state='idle';return;}
      for(const link of links)markWord(entry,link);
      entry.state='ready';
    }catch{if(stamp===epoch)entry.state='ready';}
    finally {
      if (activeStep === stepToken) activeStep = null;
      schedule();
    }
  }
  function onScroll(){for(const entry of entries.values())enqueue(entry);}
  function reconcile(snapshot,chosen){
    const input = memoryRuntime.getStorySourceSnapshot?.();
    if (!input) { clear(); return; }
    const chat = snapshot.chat;
    const revision = input.reachable.root?.headCheckpointId ?? input.reachable;
    const key = [revision,input.reachable.rootRevision,storyCoverageKey(input.coverage),input.identityProjection,chat,JSON.stringify(input.sanitizerOptions ?? {})];
    if (!sourceKey || key.some((value,i)=>value!==sourceKey.parts[i])) {
      clear();
      sourceKey = {parts:key,snapshot:input};
      hostSnapshot = snapshot;
      preferences(input.reachable.root.chatId);
      ensureStyle();
    }
    const chatRoot=doc.querySelector('#chat');
    if(!observer&&!scrollRoot&&chatRoot){
      const Observer=win.IntersectionObserver;
      if(Observer)observer=new Observer(items=>{for(const item of items)if(item.isIntersecting){const entry=[...entries.values()].find(value=>value.body===item.target);if(entry)enqueue(entry);}},{root:chatRoot,rootMargin:'100px'});
      else{scrollRoot=chatRoot;scrollRoot.addEventListener('scroll',onScroll,{passive:true});}
    }
    const kept=new Set();
    for(const [messageIndex,candidate] of chosen){
      const body=candidate.element.querySelector('.mes_text');if(!body)continue;kept.add(messageIndex);
      let entry=entries.get(messageIndex);
      if(entry&&(entry.body!==body||entry.markers.some(mark=>!body.contains(mark)))){observer?.unobserve(entry.body);clearEntry(entry);entries.delete(messageIndex);entry=null;}
      if(!entry){entry={messageIndex,body,markers:[],state:'idle'};entries.set(messageIndex,entry);observer?.observe(body);}
      enqueue(entry);
    }
    for(const id of entries.keys())if(!kept.has(id))release(id);
  }
  return { reconcile, clear, release, invalidate, destroy:clear, setPalette };
}
