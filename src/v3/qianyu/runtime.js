import { createMemoryAdapter } from './memory-adapter.js';
import { createQianyuAgent, createQianyuToolModel } from './agent.js';
import { replaceCseSourceMacros } from '../../cse-source-selection.js';

const empty = () => ({ messages: [], proposals: [], plan: null, busy: false, saving: false, error: '', result: null });
const keyOf = value => value?.chatId ? [value.chatId, value.hostChatId, value.characterLocator, value.personaLocator].map(v=>String(v??'')).join('\u0000') : null;
const validConversation = value => value?.version===1 && Array.isArray(value.messages) && value.messages.every(m=>['user','assistant'].includes(m.role)&&typeof m.content==='string') && Array.isArray(value.proposals) && Array.isArray(value.selected);

/** One conversation per account and chat. Loading and restoring a draft never invokes the model. */
export function createQianyuRuntime({ identity, prepareSession, isEnabled = () => true, store, memoryRuntime, peopleRuntime, peopleStore, placeStore, timeRuntime, recallRuntime, settings, contextProvider, echoStore, hostSnapshot, sanitizerOptions, generateQianyuTask, complete = null, conversationStore = null, accountHandle = ()=>'local', adapterFactory = createMemoryAdapter, tokenFactory = undefined } = {}) {
  const model = complete ?? createQianyuToolModel(generateQianyuTask);
  const personaPrompt = () => {
    const persona = settings?.qianyuPersona?.().trim();
    if (!persona) return '';
    const context = contextProvider?.() ?? {};
    return replaceCseSourceMacros(persona, { user: context.name1 || '用户', char: context.name2 || '角色' });
  };
  let confirmations = 0;
  const conversations = new Map(), pending = new Map(), writes = new Map(), queuedWrites=new Map(), lastSaved = new Map(), storageErrors = new Map(), clearing = new Set(), listeners = new Set();
  const currentIdentity = () => { try { return isEnabled() ? identity() : null; } catch { return null; } };
  const currentKey=()=>{const key=keyOf(currentIdentity());return key?JSON.stringify([String(accountHandle()??''),key]):null;};
  const notify = () => { for (const listener of listeners) { try { listener(getState()); } catch { /* 视图监听不影响其他订阅。 */ } } };
  let lastKey = null;
  function getAgent() {
    const key=currentKey();
    if(lastKey&&lastKey!==key)conversations.get(lastKey)?.stop();
    lastKey=key;return conversations.get(key)??null;
  }
  function persist(key,agent) {
    if(!conversationStore||clearing.has(key)||conversations.get(key)!==agent)return;
    const data=agent.exportConversation(), signature=JSON.stringify(data);
    if(lastSaved.get(key)===signature)return;
    lastSaved.set(key,signature);
    // A burst of conversation updates needs only the latest pending value, while
    // an in-flight IndexedDB write must finish before the newer one starts.
    queuedWrites.set(key,{data,signature});
    drainWrites(key);
  }
  function drainWrites(key){
    if(writes.has(key))return;
    const job=(async()=>{
      while(queuedWrites.has(key)){
        const next=queuedWrites.get(key);
        queuedWrites.delete(key);
        try{
          await conversationStore.setItem(key,next.data);
          storageErrors.delete(key);
        }catch{
          if(lastSaved.get(key)===next.signature)lastSaved.delete(key);
          storageErrors.set(key,'千语历史保存失败。');notify();
        }
      }
    })();
    writes.set(key,job);
    void job.finally(()=>{
      if(writes.get(key)!==job)return;
      writes.delete(key);
      if(queuedWrites.has(key))drainWrites(key);
    });
  }
  async function ensureAgent() {
    const target=currentIdentity(), key=currentKey();
    if(!key||clearing.has(key))return null;
    if(pending.has(key))return pending.get(key);
    if(conversations.has(key))return conversations.get(key);
    const job=(async()=>{
      let restored=null;
      if(conversationStore){
        try{const saved=await conversationStore.getItem(key);if(validConversation(saved)){restored=saved;lastSaved.set(key,JSON.stringify(saved));}}
        catch{storageErrors.set(key,'千语历史读取失败。');}
      }
      if(currentKey()!==key)return null;
      const adapter=adapterFactory({store,memoryRuntime,peopleRuntime,peopleStore,placeStore,timeRuntime,recallRuntime,settings,echoStore,hostSnapshot,identity:()=>target,sanitizerOptions,isCurrent:()=>currentKey()===key});
      const agent=createQianyuAgent({adapter,complete:model,onConfirming:delta=>{confirmations+=delta;},personaPrompt,isCurrent:()=>currentKey()===key,restored,tokenFactory});
      conversations.set(key,agent);
      agent.subscribe(()=>{persist(key,agent);notify();});
      if(restored?.proposals.some(p=>['active','stale'].includes(p.status)))await agent.restorePreview();
      return agent;
    })();
    pending.set(key,job);notify();
    try{return await job;}finally{pending.delete(key);notify();}
  }
  function getState(){
    const key=currentKey(), agent=getAgent(), state={...empty(),...agent?.state(),chatReady:!!key,chatKey:key,loading:pending.has(key)||clearing.has(key)};
    if(storageErrors.has(key)&&!state.error)state.error=storageErrors.get(key);
    return state;
  }
  async function send(text){
    if(!isEnabled())throw Error('千千结当前已关闭');
    if(!currentIdentity()?.chatId)await prepareSession?.();
    const agent=await ensureAgent();if(!agent)throw Error('当前聊天尚未就绪');return agent.send(text);
  }
  async function clear(){
    const key=currentKey(),agent=getAgent();
    if(!key||pending.has(key)||clearing.has(key)||agent?.state().busy||agent?.state().saving)return false;
    clearing.add(key);notify();
    try {
      while(writes.has(key))await writes.get(key);
      if(conversationStore)await conversationStore.removeItem(key);
      conversations.delete(key);lastSaved.delete(key);storageErrors.delete(key);writes.delete(key);
      return true;
    } finally {clearing.delete(key);notify();}
  }
  return {hasStudioBlockingActivity:()=>confirmations>0,getState,send,clear,stop:()=>getAgent()?.stop(),confirm:(token,ids)=>getAgent()?.confirm(token,ids),cancel:()=>getAgent()?.cancel(),recheck:()=>getAgent()?.recheck(),
    refresh(){void ensureAgent().catch(()=>{storageErrors.set(currentKey(),'千语历史暂时无法读取。');notify();});notify();return getState();},
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},invalidate(){getAgent()?.stop();notify();},};
}
