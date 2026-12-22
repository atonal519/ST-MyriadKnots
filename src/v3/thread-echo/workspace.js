import { isUuid } from '../../identity.js';
import { stableJson } from '../../memory-transfer-json.js';

export const ECHO_WORKSPACE_RECORD_ID = 'v3-thread-echo-workspace';
export const emptyEchoWorkspace = chatId => ({ schemaVersion:1, kind:'qqj-v3-thread-echo-workspace', chatId, chains:[], rejectedPairs:[] });
const validText = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
const validOffset = value => Number.isSafeInteger(value) && value >= 0;
const validIdentity = node => isUuid(node?.floorId) && validText(node.fingerprint,256);
const validMark = node => validIdentity(node) && validText(node.term,120) && validOffset(node.start);
export const nodeKey = node => JSON.stringify([node.floorId,node.fingerprint,node.start,node.term]);
export const pairKey = pair => JSON.stringify([nodeKey(pair.target),pair.source.floorId,pair.source.fingerprint]);
export const chainIdFor = node => `${node.floorId}.${node.start}`;

function validNode(node) {
  return validMark(node) && validText(node.quote,12000) && validOffset(node.quoteStart)
    && node.start >= node.quoteStart && node.quote.slice(node.start-node.quoteStart,node.start-node.quoteStart+node.term.length)===node.term;
}
function fail(message) { return Object.assign(new Error(message),{code:'QQJ_ECHO_WORKSPACE_INVALID'}); }

export function validateEchoWorkspace(value,chatId) {
  if (!isUuid(chatId) || value?.chatId!==chatId || value.schemaVersion!==1 || value.kind!=='qqj-v3-thread-echo-workspace'
    || !Array.isArray(value.chains) || !Array.isArray(value.rejectedPairs)) throw fail('回声工作区归属或格式无效。');
  const ids=new Set(), marksByFloor=new Map();
  for(const chain of value.chains) {
    if(!validText(chain?.id,160)||ids.has(chain.id)||!validText(chain.title,200)||!Array.isArray(chain.nodes)||chain.nodes.length<2||!chain.nodes.every(validNode)) throw fail('回声线索格式无效。');
    ids.add(chain.id);
    const floors=new Set();
    for(const node of chain.nodes) {
      const floorKey=JSON.stringify([node.floorId,node.fingerprint]), marks=marksByFloor.get(floorKey)??[];
      if(floors.has(node.floorId)||marks.some(mark=>mark.start<node.start+node.term.length&&mark.start+mark.term.length>node.start)) throw fail('回声线索包含重叠锚点。');
      floors.add(node.floorId);marks.push(node);marksByFloor.set(floorKey,marks);
    }
  }
  const pairs=new Set();
  for(const pair of value.rejectedPairs) {
    if(!validMark(pair?.target)||!validIdentity(pair.source)||pair.target.floorId===pair.source.floorId||pairs.has(pairKey(pair))) throw fail('回声排除配对格式无效。');
    pairs.add(pairKey(pair));
  }
  return structuredClone(value);
}

// A chat-scoped auxiliary record, independent of summaries and the Qianyu conversation.
export function createEchoWorkspaceStore({client}) {
  const cache=new Map(), listeners=new Set();
  const notify=chatId=>{for(const listener of listeners)try{listener(chatId);}catch{/* UI subscriber */}};
  async function read(identity,{fresh=false}={}) {
    const chatId=identity?.chatId;
    if(!isUuid(chatId))throw fail('当前聊天身份不可用。');
    if(!fresh&&cache.has(chatId))return cache.get(chatId);
    const job=(async()=>{
      try {
        const envelope=await client.get(`chat-${chatId}`,ECHO_WORKSPACE_RECORD_ID);
        if(!Number.isSafeInteger(envelope.revision)||envelope.revision<1)throw fail('回声工作区版本无效。');
        return {data:validateEchoWorkspace(envelope.data,chatId),revision:envelope.revision};
      } catch(error) {
        if(error?.status===404)return {data:emptyEchoWorkspace(chatId),revision:0};
        throw error;
      }
    })();
    cache.set(chatId,job);
    try{return await job;}catch(error){if(cache.get(chatId)===job)cache.delete(chatId);throw error;}
  }
  async function put(identity,data,expectedRevision) {
    const chatId=identity?.chatId,safe=validateEchoWorkspace(data,chatId);
    if(!validOffset(expectedRevision))throw fail('回声工作区版本无效。');
    let saved;
    try {
      const envelope=await client.put(`chat-${chatId}`,ECHO_WORKSPACE_RECORD_ID,safe,expectedRevision);
      if(envelope.revision!==expectedRevision+1||stableJson(envelope.data)!==stableJson(safe))throw fail('回声保存结果无效。');
      saved={data:validateEchoWorkspace(envelope.data,chatId),revision:envelope.revision};
    } catch(error) {
      cache.delete(chatId);
      const actual=await read(identity,{fresh:true}).catch(()=>null);
      if(actual?.revision!==expectedRevision+1||stableJson(actual.data)!==stableJson(safe))throw error;
      saved=actual;
    }
    cache.set(chatId,Promise.resolve(saved));notify(chatId);return saved;
  }
  return {read,put,subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},invalidate(chatId){if(chatId)cache.delete(chatId);else cache.clear();notify(chatId);}};
}
