import { normalizeWrapperRules } from '../../shared-body-wrappers.js';
import { readMemoryTagBlocks, sanitizeMemoryContent } from '../../memory-content-sanitizer.js';
import { selectAssistantMessage } from '../foundation-domain.js';
import { readHostState } from '../../host-context.js';
import { sha256 } from '../../identity.js';

const ruleFields=['keepTags','extraTags'];
const changes={keepAdd:'keepTags',keepRemove:'keepTags',extraAdd:'extraTags',extraRemove:'extraTags'};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hiddenName=/think|reasoning|analysis|thought|scratchpad|chain.of.thought|思考|推理|思维链|内心分析/iu;
const clip=(value,limit=180)=>value.length<=limit?value:`${value.slice(0,limit/2)}…${value.slice(-limit/2)}`;

export async function readWrapperSource(settings,hostSnapshot,indexes=[],expectedIdentity=null) {
  if(!settings?.wrappers||!settings?.updateWrappers||typeof hostSnapshot!=='function')throw Error('共享正文清洗规则暂不可用');
  const current=settings.wrappers();
  const rules=Object.fromEntries(ruleFields.map(key=>[key,String(current[key]??'')]));
  const host=hostSnapshot();
  if(expectedIdentity?.hostChatId&&host.chatId!==expectedIdentity.hostChatId)throw Error('宿主聊天已变化');
  if(expectedIdentity&&host.context){
    const actual=readHostState(host.context);
    if(!actual.ok||actual.chatId!==expectedIdentity.chatId
      ||actual.characterAvatar!==expectedIdentity.characterLocator||actual.personaAvatar!==expectedIdentity.personaLocator)throw Error('宿主聊天身份已变化');
  }
  const samples=host.chat.flatMap((message,messageIndex)=>{
    const selected=selectAssistantMessage(message);
    return selected?[{messageIndex,swipeId:selected.swipeId,raw:selected.rawContent}]:[];
  });
  const source={available:true,rules,samples};
  await prepareWrapperSamples(source,indexes);
  return source;
}

function sourceOf(snapshot) {
  if(!snapshot.wrappers?.available)throw Error('共享正文清洗规则暂不可用');
  return snapshot.wrappers;
}
function selectSamples(source,indexes) {
  if(!Array.isArray(indexes)||!indexes.length||indexes.length>8||new Set(indexes).size!==indexes.length)throw Error('请选择1至8个原始AI楼号进行试跑');
  return indexes.map(index=>{
    const row=source.samples.find(item=>item.messageIndex===index);
    if(!row)throw Error(`酒馆${index}楼没有当前选中AI原文`);
    return row;
  });
}
export async function prepareWrapperSamples(source,indexes=[]) {
  await Promise.all(source.samples.filter(sample=>indexes.includes(sample.messageIndex)&&!sample.fingerprint)
    .map(async sample=>{sample.fingerprint=await sha256(sample.raw);}));
}

// Drop the full body of recognized hidden reasoning blocks, including any
// nested tags that the normal cleaner may rescue. Unclosed blocks stay hidden.
function withoutPrivateBlocks(raw) {
  const tokenRx=/<(\/?)([\p{L}][\p{L}\p{M}\p{N}_~-]*)(?:\s[^<>]*)?\/?>|\[(\/?)([\p{L}][\p{L}\p{M}\p{N}_~-]*)\]/gu;
  let text='',cursor=0,hidden=[];
  for(const match of raw.matchAll(tokenRx)){
    const name=(match[2]??match[4]).toLowerCase(),closing=!!(match[1]??match[3]);
    if(!hidden.length)text+=raw.slice(cursor,match.index);
    if(hiddenName.test(name)){
      if(closing){const index=hidden.lastIndexOf(name);if(index>=0)hidden.length=index;}
      else if(!match[0].endsWith('/>'))hidden.push(name);
    }else if(!hidden.length)text+=match[0];
    cursor=match.index+match[0].length;
  }
  if(!hidden.length)text+=raw.slice(cursor);
  return text;
}
function excerptSource(sample,rules) {
  // If an unrecognized private-looking literal marker is present, omit the
  // excerpt entirely. Named XML and bracket blocks are removed as a unit.
  if(/(?:【|〖|\[\[)[^\r\n]{0,30}(?:思考|推理|reasoning|analysis|think)/iu.test(sample.raw))return null;
  if(normalizeWrapperRules(rules.keepTags).some(rule=>hiddenName.test(rule)&&rule.includes('...')&&!/^\[[\p{L}\p{N}_-]+\]\.\.\.\[\/[\p{L}\p{N}_-]+\]$/u.test(rule)))return null;
  return sanitizeMemoryContent(withoutPrivateBlocks(sample.raw),rules);
}
// Return structure only for discarded blocks. Attributes, comments and the
// contents of unknown/discarded wrappers never enter the model tool result.
function structure(raw) {
  const xml=readMemoryTagBlocks(raw).map(block=>({name:block.name,closed:block.closed,ancestors:block.ancestors,characters:block.text.length}));
  const named=new Map();
  for(const match of raw.matchAll(/\[(\/?)([\p{L}][\p{L}\p{M}\p{N}_-]{0,60})\]/gu)){
    const name=match[2].toLowerCase(),row=named.get(name)??{rule:`[${name}]...[/${name}]`,opened:0,closed:0};
    row[match[1]?'closed':'opened']++;named.set(name,row);
  }
  // Short, standalone bracket/fence markers also reveal non-XML formats.
  const markers=[...new Set(raw.split(/\r?\n/u).map(line=>line.trim()).filter(line=>/^(?:`{3,}|~{3,})(?:html|xml|text)?$/iu.test(line)||/^(?:【[\p{L}\p{N}_/-]{1,24}】|\[\[[\p{L}\p{N}_/-]{1,24}\]\])$/u.test(line)))];
  const punctuation=[...new Set(raw.match(/\[\[|\]\]|【|】|〖|〗|<<<|>>>|«|»/gu)??[])];
  return {xml:xml.slice(0,80),xmlTotal:xml.length,named:[...named.values()].slice(0,30),markers:[...new Set([...markers,...punctuation])].slice(0,20)};
}
function sampleSummary(sample,rules,{excerpt=false}={}) {
  const clean=sanitizeMemoryContent(sample.raw,rules),format=structure(sample.raw);
  const summary={messageIndex:sample.messageIndex,selectedSwipe:sample.swipeId,originalCharacters:sample.raw.length,retainedCharacters:clean.length,empty:!clean,...format};
  if(excerpt){
    const safe=excerptSource(sample,rules);
    if(safe!==null)summary.retainedExcerpt=clip(safe);
  }
  return summary;
}
export function wrapperSamples(snapshot,{messageIndexes,cursor=0,limit=6,excerpt=false}={}) {
  const source=sourceOf(snapshot),size=Math.max(1,Math.min(8,limit)),start=Math.max(0,cursor);
  const rows=messageIndexes?selectSamples(source,messageIndexes):[...source.samples].reverse().slice(start,start+size);
  return {rules:source.rules,scope:'白鳥系列共享规则，所有聊天共同使用',total:source.samples.length,
    next:!messageIndexes&&start+size<source.samples.length?start+size:null,
    samples:rows.map(sample=>sampleSummary(sample,source.rules,{excerpt}))};
}

function normalizeDelta(fields) {
  if(!fields||typeof fields!=='object'||Array.isArray(fields)||Object.keys(fields).some(key=>!Object.hasOwn(changes,key)&&key!=='messageIndexes'))throw Error('请只填写规则增删和需要试跑的楼号');
  const result={};
  for(const key of Object.keys(changes)) {
    if(!Object.hasOwn(fields,key))continue;
    if(!Array.isArray(fields[key])||fields[key].length>30)throw Error('包裹符增删需要规则数组');
    const values=fields[key].map(value=>{
      if(typeof value!=='string'||value.length>200)throw Error('包裹符规则无效');
      const rules=normalizeWrapperRules(value);
      if(rules.length!==1)throw Error('每项请填写一个现有语法支持的包裹符');
      return rules[0];
    });
    result[key]=[...new Set(values)];
  }
  if(!Object.values(result).some(list=>list.length))throw Error('请提供需要增删的规则');
  return {...result,messageIndexes:fields.messageIndexes};
}
function applyDelta(rules,delta) {
  const result={};
  for(const [field,add,remove] of [['keepTags','keepAdd','keepRemove'],['extraTags','extraAdd','extraRemove']]){
    const removed=new Set(delta[remove]??[]);
    if((delta[add]??[]).some(rule=>removed.has(rule)))throw Error('同一规则不能同时添加和移除');
    result[field]=[...new Set([...normalizeWrapperRules(rules[field]).filter(rule=>!removed.has(rule)),...(delta[add]??[])])].join(',');
  }
  return result;
}
function compareSamples(source,indexes,after,includeLocal=false) {
  return selectSamples(source,indexes).map(sample=>{
    const beforeText=sanitizeMemoryContent(sample.raw,source.rules),afterText=sanitizeMemoryContent(sample.raw,after);
    const result={messageIndex:sample.messageIndex,beforeCharacters:beforeText.length,afterCharacters:afterText.length,changed:beforeText!==afterText,emptyBefore:!beforeText,emptyAfter:!afterText};
    // Content differences are rendered locally as plain text, never passed to
    // the model or stored in the draft. A bounded window around the change
    // avoids dumping a long unrelated story onto the plan.
    if(includeLocal){
      let start=0;
      while(start<Math.min(beforeText.length,afterText.length)&&beforeText[start]===afterText[start])start++;
      const left=Math.max(0,start-60),end=start+300;
      result.before=beforeText?(left?'…':'')+beforeText.slice(left,end)+(beforeText.length>end?'…':''):'（空）';
      result.after=afterText?(left?'…':'')+afterText.slice(left,end)+(afterText.length>end?'…':''):'（空）';
    }
    return result;
  });
}
export function previewWrapperChange(snapshot,fields,{excerpt=false}={}) {
  const source=sourceOf(snapshot),delta=normalizeDelta(fields),after=applyDelta(source.rules,delta);
  const samples=compareSamples(source,delta.messageIndexes,after);
  if(excerpt)for(const result of samples){
    const sample=source.samples.find(row=>row.messageIndex===result.messageIndex);
    const before=excerptSource(sample,source.rules),next=excerptSource(sample,after);
    if(before!==null&&next!==null){
      let offset=0;
      while(offset<Math.min(before.length,next.length)&&before[offset]===next[offset])offset++;
      const start=Math.max(0,offset-40),end=offset+140;
      result.beforeExcerpt=before.slice(start,end);result.afterExcerpt=next.slice(start,end);
    }
  }
  return {rulesBefore:source.rules,rulesAfter:after,samples,scope:'所有白鳥系列插件共享，试跑当前聊天选中楼'};
}
export function createWrapperProposal(snapshot,input) {
  const source=sourceOf(snapshot),delta=normalizeDelta(input.fields),after=applyDelta(source.rules,delta);
  if(same(after,source.rules))throw Error('共享清洗规则没有变化');
  const samples=compareSamples(source,delta.messageIndexes,after);
  const show=rules=>`保留包裹符：${rules.keepTags||'（空）'}\n清洗包裹符：${rules.extraTags||'（空）'}`;
  return {data:{delta,after},label:'白鳥共享规则',from:show(source.rules),to:show(after),
    effects:['所有聊天及白鳥系列插件共享；确认后影响后续正文清洗，现存摘要与历史记录不会被批量重写。',...samples.map(sample=>`酒馆${sample.messageIndex}楼：${sample.beforeCharacters} → ${sample.afterCharacters} 字符${sample.changed?'（有变化）':'（正文相同）'}${sample.emptyAfter?'，试跑结果为空':''}。`)]};
}
export function wrapperWitness(snapshot,proposal) {
  const source=sourceOf(snapshot);
  return {rules:source.rules,samples:selectSamples(source,proposal.data.delta.messageIndexes).map(({messageIndex,swipeId,fingerprint})=>{if(!fingerprint)throw Error('所选楼原文尚未核对');return {messageIndex,swipeId,fingerprint};})};
}
export function localWrapperDiff(snapshot,proposal) {
  return compareSamples(sourceOf(snapshot),proposal.data.delta.messageIndexes,proposal.data.after,true);
}
export function verifyWrapper(snapshot,proposal) {
  return snapshot.wrappers?.available&&same(snapshot.wrappers.rules,proposal.data.after);
}
