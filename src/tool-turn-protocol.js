// OpenAI-compatible assistant/tool turn serialization used by 千语. No host agent dependency.
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const extraFields = ['signature', 'extra_content', 'thoughtSignature'];
const reasoningFields = ['reasoning', 'reasoning_content', 'reasoning_details', 'reasoning_blocks'];
function extras(value, fields) {
  return Object.fromEntries(fields.filter(key => value?.[key] !== undefined && value[key] !== null).map(key => [key, structuredClone(value[key])]));
}
function argumentsText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try { return JSON.stringify(value); } catch { return ''; }
}
export function replayArguments(value) {
  const text = argumentsText(value);
  try { return object(JSON.parse(text)) ? text : '{}'; } catch { return '{}'; }
}
function toolCall(call, index, replay = false) {
  const name = String(call?.function?.name ?? '').trim();
  if (!name) return null;
  return { id: String(call.id ?? '').trim() || `call_${index + 1}`, type: 'function',
    function: { name, arguments: replay ? replayArguments(call.function?.arguments) : argumentsText(call.function?.arguments) }, ...extras(call, extraFields) };
}
export function assistantTurn(message) {
  const content = typeof message?.content === 'string' ? message.content : Array.isArray(message?.content) ? message.content.filter(part=>part?.type==='text'&&typeof part.text==='string').map(part=>part.text).join('') : '';
  const calls = (Array.isArray(message?.tool_calls) ? message.tool_calls : []).map((call, index) => toolCall(call,index)).filter(Boolean);
  return { role:'assistant', content, ...(calls.length ? {tool_calls:calls} : {}), ...extras(message,reasoningFields) };
}
export function protocolMessages(messages) {
  return (Array.isArray(messages) ? messages : []).flatMap(message => {
    if (['system','user'].includes(message?.role) && typeof message.content === 'string') return [{role:message.role,content:message.content}];
    if (message?.role==='assistant') {
      const result=assistantTurn(message);
      if(result.tool_calls)result.tool_calls=result.tool_calls.map((call,index)=>toolCall(call,index,true));
      return [result];
    }
    if (message?.role==='tool' && typeof message.tool_call_id==='string' && message.tool_call_id && typeof message.content==='string') {
      return [{role:'tool',tool_call_id:message.tool_call_id,content:message.content}];
    }
    return [];
  });
}

/** Assemble independent parallel tool_calls by provider index. Arguments are opaque fragments until the turn ends. */
export function createToolTurnAccumulator() {
  let content = '', reasoning = {};
  const calls = new Map();
  function add(delta) {
    if (typeof delta?.content==='string') content+=delta.content;
    for(const field of reasoningFields){
      const value=delta?.[field];if(typeof value==='string')reasoning[field]=(reasoning[field]??'')+value;
      else if(Array.isArray(value))reasoning[field]=[...(reasoning[field]??[]),...structuredClone(value)];
      else if(value!==undefined&&value!==null)reasoning[field]=structuredClone(value);
    }
    for(const [position, fragment] of (Array.isArray(delta?.tool_calls)?delta.tool_calls:[]).entries()){
      const index=Number.isInteger(fragment.index)?fragment.index:position;
      const part=calls.get(index)??{id:'',type:'function',function:{name:'',arguments:''}};
      // OpenAI sends the id in the first chunk; compatible providers may repeat the same id.
      if(typeof fragment.id==='string'&&fragment.id)part.id=fragment.id;
      if(typeof fragment.function?.name==='string'&&fragment.function.name){
        const name=fragment.function.name;
        if(name.startsWith(part.function.name))part.function.name=name;else if(name!==part.function.name)part.function.name+=name;
      }
      if(fragment.function?.arguments!==undefined)part.function.arguments+=argumentsText(fragment.function.arguments);
      Object.assign(part,extras(fragment,extraFields));calls.set(index,part);
    }
  }
  return { add, finish(){return assistantTurn({content,tool_calls:[...calls].sort(([a],[b])=>a-b).map(([,value])=>value),...reasoning});} };
}
