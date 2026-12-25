// Isolated experiment. Use existing scan witnesses only within their owning operation.
import {ttDaily} from '../../src/tt-daily.js';
import {witness13} from './prefix11.mjs';
import {queue14} from './schedule13.mjs';

const chats=new WeakMap();
export function remember16(copy,source){
  if(!globalThis.__lab16?.limit)return;
  chats.set(copy,{chat:source.chat,id:source.chatId,source:source.source,mode:source.mode,
    complete:source.capabilities?.chatComplete});
}
const identityFields=['chatId','hostChatId','characterLocator','personaLocator'];
export function guard16({operation:op,active,epoch,enabled,capture,cache,store,sameCachedRoot,
  statusError,snapshot,candidates,config,total,targetRecoveryLeaf}){
  const lab=globalThis.__lab16,limit=lab?.limit,probe=globalThis.__lab15;
  const skip=why=>{lab?.skip?.(why);return null;};
  if(!Number.isSafeInteger(limit)||limit<1||total<=limit)return skip('single');
  if(targetRecoveryLeaf||!ttDaily())return skip('scope');
  const parent=cache(),original=chats.get(op.recoveryTarget?.host);
  if(!parent?.root||!original||typeof store.readRoot!=='function')return skip('host');
  const id=Object.fromEntries(identityFields.map(k=>[k,op.identity[k]]));
  const witness=witness13(op,parent,id,original.chat,candidates,config);
  if(!witness)return skip('witness');
  const run=op.id,token=op.controller.signal,generation=op.epoch,rev=parent.rootRevision;
  const head=parent.root.headCheckpointId,input=snapshot.fingerprint,queue=queue14(lab);
  let turns=0;
  const stale=()=>{throw statusError('stale');};
  const live=()=>{
    if(active()!==op||op.controller.signal!==token||op.id!==run||token.aborted||!enabled())stale();
  };
  const version=()=>{if(op.epoch!==generation||epoch()!==generation)stale();};
  const host=()=>{
    let now;try{now=capture();}catch{stale();}
    if(!ttDaily()||op.chatId!==id.chatId||identityFields.some(k=>id[k]!==now.identity[k]||id[k]!==op.identity[k])||
       now.host.chat!==original.chat||now.host.chatId!==original.id||now.host.source!==original.source||
       now.host.mode!==original.mode||now.host.capabilities?.chatComplete!==original.complete)stale();
  };
  const root=()=>{if(cache()!==parent||parent.rootRevision!==rev||parent.root?.headCheckpointId!==head)stale();};
  const mark=k=>probe?.edge(k);
  function check(prefix){
    mark(prefix+'op');live();
    mark(prefix+'epoch');version();
    mark(prefix+'host');host();
  }
  async function verify(prefix){
    check(prefix);
    mark(prefix+'root');root();
    const actual=await store.readRoot();
    if(actual.revision!==rev||!sameCachedRoot(actual))stale();
    // No actor, identity or host change is allowed across the async read.
    check(prefix+'post');root();
    mark(prefix+'input');
    if(snapshot.fingerprint!==input||!witness())stale();
    mark(prefix+'ok');
  }
  return {limit,total,
    before(){
      lab.node?.('beforeFirst',0);
      live();version();root();
    },
    async pause(completed,index){
      const i=turns++,p='b'+i+'.';
      mark(p+'request');
      const pending=queue.pause(turns);
      lab.node?.('pending',turns);
      const via=await pending;
      mark(p+'resume');
      lab.turn?.(index,completed,via);
      await verify(p);
      lab.node?.('verified',turns);
      live();version();root();
      mark(p+'work');
    },
    async finish(count){
      if(count!==total)stale();
      lab.node?.('tail',turns);
      await verify('tail.');
      live();version();root();
      mark('tail.done');
    },
    close(){queue.close();lab.closed?.(turns);}
  };
}
