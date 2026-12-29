import { visibleAnchorBounds } from './operation-menu-controller.js';
import { memoryCoverageHostBindings } from '../v3/memory-coverage.js';
import { storyCoverageKey } from '../v3/story-source.js';
import { createThreadEchoSession } from '../v3/thread-echo/session.js';
import { sharedUiCss } from './shared-ui-style.js';

const MARK = '[data-qqj-echo-word]';
const OMIT = 'script,style,button,input,textarea,select,a,code,pre,[hidden],[aria-hidden="true"],.qqj-inline-host,[data-qqj-inline-host],[data-qqj-echo-host]';
const WORD_STYLE = `[data-qqj-echo-word]{font:inherit;color:inherit;text-decoration-line:underline;text-decoration-style:solid;text-decoration-thickness:1px;text-underline-offset:3px;text-decoration-color:color-mix(in srgb,var(--qqj-echo-knot,currentColor) 72%,currentColor);cursor:pointer;background:none;border:0;padding:0;box-shadow:none}[data-qqj-echo-word][aria-expanded="true"]{text-decoration-color:var(--qqj-echo-knot,currentColor);text-decoration-thickness:1.5px}[data-qqj-echo-word][data-removed="true"]{text-decoration-style:dotted;opacity:.85}[data-qqj-echo-word]:focus-visible{outline:1px solid var(--qqj-echo-knot,currentColor);outline-offset:2px}`;
const CARD_STYLE = `${sharedUiCss}
:host{display:block;position:fixed;top:0;left:0;z-index:3990;color:inherit;font:inherit;visibility:hidden;pointer-events:auto}
*,*::before,*::after{box-sizing:border-box}
.pointer{position:absolute;top:-5px;left:var(--qqj-echo-anchor-x);width:10px;height:10px;transform:translateX(-50%) rotate(45deg);background:var(--qqj-color-surface);border:1px solid var(--qqj-color-line);border-width:1px 0 0 1px;pointer-events:none}
:host([data-up]){translate:0 -100%}
:host([data-up]) .pointer{top:auto;bottom:-5px;border-width:0 1px 1px 0}
.card{
  --accent:var(--qqj-color-accent);--muted:var(--qqj-color-muted);--small:max(12px,.79em,var(--qqj-font-caption));
  display:flex;flex-direction:column;max-height:inherit;
  background:var(--qqj-color-surface);border:1px solid var(--qqj-color-line);border-radius:var(--qqj-radius-panel);
  box-shadow:0 2px 5px rgba(20,28,40,.06),0 10px 28px rgba(20,28,40,.14);
  font-family:var(--qqj-custom-font,inherit);line-height:1.5;text-shadow:none;text-align:left;
}
.head,.actions{display:flex;flex:none;align-items:center;gap:8px;padding:5px 5px 1px 16px}
.term{font-size:max(14px,min(.92em,19px),var(--qqj-font-body));font-weight:600;color:var(--accent);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.floor{color:var(--muted);font-size:var(--small);white-space:nowrap;font-variant-numeric:tabular-nums}
.heading{display:flex;flex:1;min-width:0;align-items:center;flex-wrap:wrap;gap:0 8px}
.heading .floor{overflow:hidden;text-overflow:ellipsis}
.content{min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:2px 16px 14px;overflow-wrap:anywhere}
.content:focus-visible{outline:1px solid var(--accent);outline-offset:-2px}
.quote,.context{font-size:max(14px,.96em,var(--qqj-font-subheading));white-space:pre-wrap;line-height:1.8}
.context{color:var(--muted);font-size:max(13px,.88em,var(--qqj-font-body))}
.quote+.context,.context+.quote{margin-top:4px}
.match{color:var(--accent);font-weight:500;word-break:keep-all}
.node .match{color:color-mix(in srgb,var(--accent) 38%,currentColor)}
.node{position:relative;padding-left:22px}
.node:not(:last-child){padding-bottom:14px}
.node:not(:last-child)::before{content:"";position:absolute;left:7px;top:.75em;height:100%;width:1px;background:color-mix(in srgb,var(--accent) 25%,var(--qqj-color-surface))}
.node .floor{display:flex;align-items:center;min-height:1.5em;margin-bottom:3px}
.node .floor::before{content:"";position:absolute;left:3px;width:9px;height:9px;border:1.5px solid var(--accent);border-radius:50%;background:var(--qqj-color-surface)}
.node:last-child .floor{color:var(--accent);font-weight:500}
.node:last-child .floor::before{background:currentColor}
.actions{padding:0 12px 5px;flex-wrap:wrap;gap:0 8px}
.actions:empty{display:none}
.content:has(+.actions:not(:empty)){padding-bottom:3px}
button{appearance:none;border:0;background:none;border-radius:var(--qqj-radius-control);font:inherit;font-size:var(--small);font-weight:500;cursor:pointer;color:var(--muted);display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:36px;padding:0 4px;flex:none}
.actions button+button{margin-left:auto}
[data-action=older],[data-action=forward],[data-action=restore],button[aria-expanded=true]{color:var(--accent)}
[data-action=context]::after,[data-action=forward]::after,[data-action=older]::before{content:"";width:7px;height:7px;border-right:1.5px solid;border-bottom:1.5px solid;transform:translateY(-2px) rotate(45deg)}
[aria-expanded=true]::after{transform:translateY(2px) rotate(225deg)}
[data-action=forward]::after{transform:rotate(-45deg)}
[data-action=older]::before{transform:rotate(135deg)}
.close{width:36px;position:relative}
.close::before,.close::after{content:"";position:absolute;width:16px;height:1.2px;border-radius:1px;background:currentColor;transform:rotate(45deg)}
.close::after{transform:rotate(-45deg)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
@media(hover:hover){button:hover{color:var(--accent);background:var(--qqj-hover-background)}}
@media(pointer:coarse){button{min-height:40px}.close{width:40px}}
:host([data-short]) .card{display:block;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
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

export function createThreadEchoRenderer({memoryRuntime,echoStore,resolveInlineMessageIndex,documentRef,windowRef,accountHandleProvider,applyPalette}) {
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
    const margin = 8, inset = 16, gap = 10;
    const width = Math.min(390,Math.max(0,bounds.right-bounds.left-inset*2));
    const center = rect.left + rect.width/2;
    const x = Math.min(bounds.right-width-inset,Math.max(bounds.left+inset,center-width/2));
    Object.assign(host.style,{ left:'0px',top:'0px',width:`${width}px`,maxHeight:'none',visibility:'hidden',fontSize:win.getComputedStyle(entry.body).fontSize });
    host.removeAttribute('data-up');
    const natural = host.getBoundingClientRect();
    const below = bounds.bottom-wordBottom-gap-margin, above = wordTop-bounds.top-gap-margin;
    const up = natural.height > below && above > below;
    const available = up ? above : below;
    if (width < 120 || available < 55) { close(); return; }
    host.toggleAttribute('data-short',available<170);
    host.style.maxHeight = `${available}px`;
    // Align the bottom edge via CSS so late font loads cannot push the card over the word.
    const y = up ? wordTop-gap : wordBottom+gap;
    // The transformed html of some host themes changes the origin of fixed descendants.
    host.style.left = `${x-natural.left}px`;
    host.style.top = `${y-natural.top}px`;
    host.style.setProperty('--qqj-echo-anchor-x',`${Math.max(18,Math.min(width-18,center-x))}px`);
    if (up) host.setAttribute('data-up','');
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
    entry.pendingBody?.disconnect();
    entry.pendingBody = null;
    if (open?.entry === entry) close();
    const parents = new Set();
    for (const marker of entry.markers) {
      if (!marker.parentNode) continue;
      parents.add(marker.parentNode);
      marker.replaceWith(...marker.childNodes);
    }
    for (const parent of parents) parent.normalize?.();
    entry.markers = [];
    entry.links = null;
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
  function invalidate(messageIndex = null, chatId = null) {
    if (chatId && sourceKey?.snapshot.reachable.root.chatId !== chatId) return;
    // During streaming, an unregistered tail cannot be a historical source or an echo target.
    if (Number.isSafeInteger(messageIndex) && sourceKey && !sourceKey.history.has(messageIndex)) return;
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
  function button(label,cmd){
    const b=element(doc,'button',cmd==='close'?'close':'action',label);
    b.type='button';
    b.dataset.action=cmd;
    return b;
  }
  function appendExcerpt(parent,source){
    const {before,quote,after,term}=source;
    if(open.context&&before)parent.append(element(doc,'div','context',before));
    const passage=element(doc,'div','quote');
    const start=term?quote.indexOf(term):-1;
    if(start<0||start!==quote.lastIndexOf(term))passage.textContent=quote;
    else passage.append(quote.slice(0,start),element(doc,'span','match',term),quote.slice(start+term.length));
    parent.append(passage);
    if(open.context&&after)parent.append(element(doc,'div','context',after));
  }
  // Keep the first visible floor in place when the preceding excerpts grow or shrink.
  function readingPosition(content){
    if(!content.scrollTop)return null;
    const top=content.getBoundingClientRect().top;
    const nodes=[...content.querySelectorAll('.node')];
    const index=nodes.findIndex(node=>node.getBoundingClientRect().bottom>top);
    if(index<0)return null;
    const offset=nodes[index].getBoundingClientRect().top-top;
    return {index,offset};
  }
  function updateCard(keepPosition=false){
    const {link,index,root,mark,context}=open, witness=link.sources[index];
    const head=root.querySelector('.head'),content=root.querySelector('.content'),actions=root.querySelector('.actions');
    const position=keepPosition&&readingPosition(content);
    const heading=element(doc,'div','heading');
    heading.append(element(doc,'span','term',link.term));
    head.replaceChildren(heading);
    content.replaceChildren();
    actions.replaceChildren();
    const confirmed=link.kind==='confirmed';
    const isRemoved=!confirmed&&removed.has(witness.id);
    const floorLabel=source=>`${source.archived?'原档 ':'第 '}${source.floor} 楼`;
    if(confirmed){
      for(const source of link.sources){
        const node=element(doc,'div','node');
        node.append(element(doc,'div','floor',floorLabel(source)+(source===link.sources.at(-1)?' · 本楼':'')));
        appendExcerpt(node,source);
        content.append(node);
      }
    }else{
      heading.append(element(doc,'span','floor',floorLabel(witness)));
      if(isRemoved)content.append(element(doc,'div','quote','此条回声已解除。'));
      else appendExcerpt(content,witness);
      if(index+1<link.sources.length)actions.append(button(`更早 #${link.sources[index+1].floor}`,'older'));
      if(index>0)actions.append(button(`回到 #${link.sources[index-1].floor}`,'forward'));
    }
    const controls=actions.childElementCount?actions:head;
    if(isRemoved)controls.append(button('恢复','restore'));
    else if((confirmed?link.sources:[witness]).some(source=>source.before||source.after)){
      const toggle=button('上下文','context');
      toggle.setAttribute('aria-label',context?'收起上下文':'看上下文');
      toggle.setAttribute('aria-expanded',String(context));
      controls.append(toggle);
    }
    const closeButton=button('','close');
    closeButton.setAttribute('aria-label','收起回声');
    head.append(closeButton);
    mark.dataset.removed=String(!confirmed&&link.sources.every(item=>removed.has(item.id)));
    positionPopup();
    if(position){
      const node=content.children[position.index];
      content.scrollTop=node.getBoundingClientRect().top-content.getBoundingClientRect().top-position.offset;
    }
  }
  function display(entry,mark,link,point=null,keyboard=false){
    if(open?.mark===mark){close();return;}
    close();
    const host=element(doc,'div','qqj-echo-host');host.setAttribute('data-qqj-echo-host','true');
    const root=host.attachShadow({mode:'open'});const css=element(doc,'style','');css.textContent=CARD_STYLE;
    const pointer=element(doc,'div','pointer'), card=element(doc,'section','card');card.setAttribute('aria-label','回声原文');
    card.setAttribute('role','dialog'); card.setAttribute('aria-modal','false');
    card.append(element(doc,'div','head'),element(doc,'div','content'),element(doc,'div','actions'));root.append(css,pointer,card);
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
      updateCard(action==='context');
      if(event.detail===0)(root.querySelector(`[data-action="${action}"]`)??root.querySelector('.action')??root.querySelector('.close'))?.focus();
    });
    root.addEventListener('keydown',event=>{if(event.key==='Escape'){event.stopPropagation();close(true);}});
    updateCard();
    if (open && win.ResizeObserver) {
      open.resizeObserver = new win.ResizeObserver(() => { if(open?.host===host)positionPopup(); });
      open.resizeObserver.observe(entry.body);
    }
    if (keyboard && open) (root.querySelector('.action')??root.querySelector('.close')).focus({preventScroll:true});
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
  // A virtualized host may mount a placeholder and fill this same body later.
  // Watch only unmatched bodies and disconnect before touching our own marks.
  function waitForBody(entry) {
    if (!win.MutationObserver) return;
    const body = entry.body, parent = body.parentElement, message = body.closest('.mes');
    entry.pendingBody = new win.MutationObserver(changes => {
      if (entries.get(entry.messageIndex) !== entry) return;
      if (message && resolveInlineMessageIndex && resolveInlineMessageIndex(message) !== entry.messageIndex) return;
      if (!body.isConnected) {
        const replacement = parent?.querySelector(':scope > .mes_text');
        if (!replacement?.isConnected || replacement.closest('.mes') !== message) return;
        observer?.unobserve(body);
        clearEntry(entry);
        entry.body = replacement;
        observer?.observe(replacement);
      } else {
        if (changes.every(change => change.target === parent)) return;
        clearEntry(entry);
      }
      enqueue(entry);
    });
    entry.pendingBody.observe(body,{ childList:true, characterData:true, subtree:true });
    if (parent && message && resolveInlineMessageIndex) entry.pendingBody.observe(parent,{ childList:true });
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
      if(!workspaceRead){
        workspaceRead=echoStore?echoStore.read(sourceKey.snapshot.reachable.root).catch(()=>null):Promise.resolve(null);
        const workspace=await workspaceRead;
        if(stamp!==epoch)return;
        session=createThreadEchoSession(sourceKey.snapshot,hostSnapshot,workspace?.data);
      }
      const links=await session?.linksAt(entry.messageIndex, current)??[];
      if(stamp!==epoch||entries.get(entry.messageIndex)!==entry||!entry.body.isConnected)return;
      if(win.getSelection?.()?.isCollapsed===false){entry.state='idle';return;}
      // Revalidate against the new graph without detaching an unchanged active word or its dialog.
      if (entry.markers.length && entry.markers.length === links.length && JSON.stringify(entry.links) === JSON.stringify(links)) {
        entry.state='ready';
        return;
      }
      clearEntry(entry);
      entry.links = links;
      for(const link of links)markWord(entry,link);
      entry.state='ready';
      if (entry.markers.length < links.length) waitForBody(entry);
    }catch{if(stamp===epoch)entry.state='ready';}
    finally {
      if (activeStep === stepToken) activeStep = null;
      schedule();
    }
  }
  function onScroll(){for(const entry of entries.values())enqueue(entry);}
  function mountedLinksCurrent() {
    for (const entry of entries.values()) {
      if (entry.markers.length && !session?.linksCurrent(entry.messageIndex, entry.links)) return false;
    }
    return true;
  }
  function reconcile(snapshot,chosen){
    const input = memoryRuntime.getStorySourceSnapshot?.();
    const chat = snapshot.chat;
    const chatId = snapshot.context?.chatMetadata?.qianqianjie?.chatId;
    if (!input) {
      if (!sourceKey || sourceKey.snapshot.reachable.root.chatId !== chatId || !memoryRuntime.isEchoSourceSyncing?.(chatId)
        || hostSnapshot.chat !== chat) { clear(); return; }
      if (!sourceKey.syncing && !mountedLinksCurrent()) { clear(); return; }
      sourceKey.syncing = true;
    } else {
      if (input.reachable.root.chatId !== chatId) { clear(); return; }
      const revision = input.reachable.root.headCheckpointId ?? input.reachable;
      const key = [revision,input.reachable.rootRevision,storyCoverageKey(input.coverage),input.identityProjection,chat,JSON.stringify(input.sanitizerOptions ?? {})];
      const changed = !sourceKey || key.some((value,i)=>value!==sourceKey.parts[i]);
      if (sourceKey && sourceKey.snapshot.reachable.root.chatId !== chatId) clear();
      if (sourceKey && (changed || sourceKey.syncing) && !mountedLinksCurrent()) clear();
      if (!sourceKey || changed) {
        epoch++;
        workspaceRead = null;
        activeStep = null;
        for (const entry of entries.values()) entry.state = 'idle';
        const bindings = memoryCoverageHostBindings(input.coverage);
        const history = new Set(Array.from(bindings?.candidateByFloorId.values() ?? [], row => row.hostLocator.messageIndex));
        sourceKey = {parts:key,snapshot:input,history};
        hostSnapshot = snapshot;
        preferences(chatId);
        ensureStyle();
      }
      sourceKey.syncing = false;
    }
    const chatRoot=doc.querySelector('#chat');
    if(!observer&&!scrollRoot&&chatRoot){
      const Observer=win.IntersectionObserver;
      if(Observer)observer=new Observer(items=>{for(const item of items)if(item.isIntersecting){const entry=[...entries.values()].find(value=>value.body===item.target);if(entry)enqueue(entry);}},{root:chatRoot,rootMargin:'100px'});
      else{scrollRoot=chatRoot;scrollRoot.addEventListener('scroll',onScroll,{passive:true});}
    }
    const kept=new Set();
    for(const [messageIndex,candidate] of chosen){
      if (!sourceKey.history.has(messageIndex)) continue;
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
