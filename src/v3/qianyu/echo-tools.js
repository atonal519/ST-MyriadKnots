import { exactSpans } from '../story-source.js';
import { anchoredNode, chainPairs, currentNode } from '../thread-echo/chains.js';
import { chainIdFor, nodeKey, pairKey, validateEchoWorkspace } from '../thread-echo/workspace.js';

export const ECHO_KINDS=['echo_chain','echo_reject'];
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fail=message=>{throw Error(message);};
const echoFor=snapshot=>snapshot.echo?.available?snapshot.echo:fail('当前回声资料尚未就绪，请重新查阅。');
const rowById=(echo,id)=>echo.rows.find(row=>row.floorId===id);
const rowByRef=(echo,ref)=>echo.rows.find(row=>row.ref===ref)??fail('该楼未有有效原文，请重新查阅回声目录。');
const findChain=(echo,id)=>echo.data.chains.find(chain=>chain.id===id)??null;
const checkedNode=(echo,node)=>currentNode(rowById(echo,node.floorId),node)?node:fail('该节点原文或楼身份已变化，请重新查证。');
const pairIn=(echo,pair)=>echo.data.rejectedPairs.some(item=>pairKey(item)===pairKey(pair));
const describe=(echo,chain)=>chain?`${chain.title}\n${chain.nodes.map(node=>`${rowById(echo,node.floorId)?`酒馆${rowById(echo,node.floorId).messageIndex}楼`:'旧记录'}\n${node.quote}`).join('\n')}`:'（无）';
const page=(rows,args,max=40)=>{const cursor=Math.max(0,args.cursor??0),limit=Math.max(1,Math.min(max,args.limit??20));return {entries:rows.slice(cursor,cursor+limit),total:rows.length,next:cursor+limit<rows.length?cursor+limit:null};};

function normalizePair(echo,raw) {
  const target=rowById(echo,raw?.target?.floorId),source=rowById(echo,raw?.source?.floorId),mark=raw?.target;
  if(!target||!source||target.fingerprint!==mark.fingerprint||source.fingerprint!==raw.source.fingerprint||source.order>=target.order
    ||typeof mark.term!=='string'||!mark.term.trim()||!Number.isSafeInteger(mark.start)||mark.start<0||target.text.slice(mark.start,mark.start+mark.term.length)!==mark.term)fail('该配对的有效正文已变化，请重新查阅。');
  return {target:{floorId:target.floorId,fingerprint:target.fingerprint,start:mark.start,term:mark.term},source:{floorId:source.floorId,fingerprint:source.fingerprint}};
}
function removedPairs(before,after) {
  const retained=new Set(chainPairs(after).map(pairKey));
  return chainPairs(before).filter(pair=>!retained.has(pairKey(pair)));
}

export function createEchoProposal(snapshot,input) {
  const echo=echoFor(snapshot),fields=input.fields??{};
  if(input.kind==='echo_reject') {
    const pair=normalizePair(echo,echo.pairRefs?.[fields.pairRef]);
    if(pairIn(echo,pair))fail('该配对已经排除。');
    const target=rowById(echo,pair.target.floorId),source=rowById(echo,pair.source.floorId);
    const label=`酒馆${target.messageIndex}楼 ${pair.target.term} → 酒馆${source.messageIndex}楼`;
    return {data:{pair},label,from:label,to:'排除此处自动关联',effects:['此处两楼配对不再由自动回声重复提示。']};
  }
  const previous=input.ref?findChain(echo,input.ref.replace(/^C:/u,'')):null;
  if(input.ref&&!previous)fail('确认线索已经变化，请重新查阅。');
  let next=null;
  if(fields.remove===true){if(!previous)fail('请选择要移除的已确认线索。');}
  else {
    if(typeof fields.title!=='string'||!fields.title.trim()||fields.title.length>200||!Array.isArray(fields.nodes)||fields.nodes.length<2)fail('一条线索需要标题及至少两处原文节点。');
    const nodes=fields.nodes.map(value=>anchoredNode(rowByRef(echo,value.ref),value));
    const orders=nodes.map(node=>rowById(echo,node.floorId).order);
    if(orders.some((order,index)=>index>0&&order<=orders[index-1]))fail('请按剧情楼序提交不同楼的线索节点。');
    next={id:previous?.id??chainIdFor(nodes[0]),title:fields.title.trim(),nodes};
    if(!previous&&findChain(echo,next.id))fail('该起点已存在确认线索，请修订原线索。');
    if(same(previous,next))fail('线索没有变化。');
  }
  const chainId=previous?.id??next.id,pairs=removedPairs(previous,next);
  const restored=chainPairs(next).filter(pair=>pairIn(echo,pair));
  // Validate this single proposed replacement against the other already confirmed lines.
  validateEchoWorkspace({...echo.data,chains:[...echo.data.chains.filter(chain=>chain.id!==chainId),...(next?[next]:[])]},snapshot.identity.chatId);
  return {data:{chainId,next,pairs},label:next?.title??previous.title,from:describe(echo,previous),to:next?describe(echo,next):'移除该线索',
    effects:['确认后保存完整原文脉络，原记忆不改。',...(pairs.length?['撤除的原配对将不再由自动回声重复提示。']:[]),...(restored.length?[`本次人工确认会恢复 ${restored.length} 个此前排除的关联：${restored.map(pair=>`酒馆${rowById(echo,pair.target.floorId)?.messageIndex}楼 → ${rowById(echo,pair.source.floorId)?.messageIndex}楼`).join('、')}。`]:[])]};
}

export function echoWitness(snapshot,proposal) {
  const echo=echoFor(snapshot),{data}=proposal;
  if(proposal.kind==='echo_reject') {
    normalizePair(echo,data.pair);return pairIn(echo,data.pair);
  }
  for(const node of data.next?.nodes??[])checkedNode(echo,node);
  return findChain(echo,data.chainId);
}
export function echoKeys(proposal) {
  return proposal.kind==='echo_reject'?[`echo-pair:${pairKey(proposal.data.pair)}`]:[
    `echo-chain:${proposal.data.chainId}`,...(proposal.data.next?.nodes??[]).map(node=>`echo-node:${nodeKey(node)}`),
  ];
}
export function applyEchoChanges(snapshot,entries) {
  const echo=echoFor(snapshot),chains=new Map(echo.data.chains.map(chain=>[chain.id,chain])),pairs=new Map(echo.data.rejectedPairs.map(pair=>[pairKey(pair),pair]));
  for(const entry of entries){
    if(!same(echoWitness(snapshot,entry),entry.base))fail('回声确认范围已变化，请重新核对。');
    const {data}=entry;
    if(entry.kind==='echo_reject'){pairs.set(pairKey(data.pair),data.pair);continue;}
    if(data.next)chains.set(data.chainId,data.next);else chains.delete(data.chainId);
    for(const pair of data.pairs)pairs.set(pairKey(pair),pair);
  }
  return validateEchoWorkspace({...echo.data,chains:[...chains.values()],rejectedPairs:[...pairs.values()]},snapshot.identity.chatId);
}
export function verifyEcho(snapshot,entry) {
  const echo=echoFor(snapshot),{data}=entry;
  return entry.kind==='echo_reject'?pairIn(echo,data.pair):same(findChain(echo,data.chainId),data.next)&&data.pairs.every(pair=>pairIn(echo,pair));
}
export function recheckEchoInput(snapshot,old) {
  const echo=echoFor(snapshot),{data,kind,reason}=old;
  if(kind==='echo_reject')return {kind,reason,fields:{pairRef:registerPair(echo,normalizePair(echo,data.pair))}};
  const ref=old.intent?.ref??'';
  if(!data.next)return {kind,reason,ref,fields:{remove:true}};
  const nodes=data.next.nodes.map(node=>{
    checkedNode(echo,node);
    const row=rowById(echo,node.floorId);
    return {ref:row.ref,term:node.term,quote:node.quote,occurrence:exactSpans(row.text,node.quote).findIndex(span=>span.start===node.quoteStart)+1,
      termOccurrence:exactSpans(node.quote,node.term).findIndex(span=>span.start===node.start-node.quoteStart)+1};
  });
  return {kind,reason,ref,fields:{title:data.next.title,nodes}};
}

export function scanEchoStory(snapshot,args,coverage) {
  const echo=echoFor(snapshot),result=page(echo.rows,{...args,limit:args.limit??40});
  for(const row of result.entries)coverage.add(row.floorId);
  return {...result,entries:result.entries.map(row=>({ref:row.ref,messageIndex:row.messageIndex,summary:row.summary,matters:[...row.matters]})),covered:coverage.size};
}

function registerPair(echo,pair) {
  echo.pairRefs??={};
  const existing=Object.entries(echo.pairRefs).find(([,item])=>pairKey(item)===pairKey(pair));
  if(existing)return existing[0];
  const ref=`A${Object.keys(echo.pairRefs).length+1}`;
  echo.pairRefs[ref]=pair;
  return ref;
}

export function echoOverlap(left,right) {
  if(left.kind!=='echo_chain'||right.kind!=='echo_chain')return false;
  return (left.data.next?.nodes??[]).some(a=>(right.data.next?.nodes??[]).some(b=>a.floorId===b.floorId&&a.fingerprint===b.fingerprint&&a.start<b.start+b.term.length&&b.start<a.start+a.term.length));
}

export async function readEchoLinks(snapshot,args,session,isCurrent=()=>true) {
  const echo=echoFor(snapshot),requested=[...(args.refs?.map(ref=>rowByRef(echo,ref))??[]),...(args.messageIndexes??[]).map(index=>echo.rows.find(row=>row.messageIndex===index)??fail('酒馆楼没有有效回声来源。'))];
  const selected=new Map(requested.map(row=>[row.floorId,row]));
  const chains=echo.data.chains.filter(chain=>!selected.size||chain.nodes.some(node=>selected.has(node.floorId)));
  const result=page(chains,args,20),automatic=[];
  const excluded=page(echo.data.rejectedPairs.filter(pair=>!selected.size||selected.has(pair.target.floorId)||selected.has(pair.source.floorId)),args,40);
  const rejected=excluded.entries.map(pair=>{
    const target=rowById(echo,pair.target.floorId),source=rowById(echo,pair.source.floorId);
    return {targetRef:target?.ref??null,targetMessageIndex:target?.messageIndex??null,term:pair.target.term,sourceRef:source?.ref??null,sourceMessageIndex:source?.messageIndex??null,valid:target?.fingerprint===pair.target.fingerprint&&source?.fingerprint===pair.source.fingerprint};
  });
  for(const row of selected.values()) {
    if(!isCurrent())throw new DOMException('已停止','AbortError');
    const links=await session.linksAt(row.messageIndex,isCurrent);
    if(!isCurrent())throw new DOMException('已停止','AbortError');
    for(const link of links)if(link.kind!=='confirmed')for(const witness of link.sources){
      const source=rowById(echo,witness.sourceId);if(!source)continue;
      const pair={target:{floorId:row.floorId,fingerprint:row.fingerprint,start:link.start,term:link.term},source:{floorId:source.floorId,fingerprint:source.fingerprint}};
      automatic.push({ref:row.ref,messageIndex:row.messageIndex,term:link.term,context:`${link.beforeText}${link.term}${link.afterText}`,sourceRef:source.ref,sourceMessageIndex:source.messageIndex,quote:witness.quote,pairRef:registerPair(echo,pair)});
    }
  }
  return {automatic,confirmed:{...result,entries:result.entries.map(chain=>({ref:`C:${chain.id}`,title:chain.title,nodes:chain.nodes.map(node=>{
    const row=rowById(echo,node.floorId);const valid=!!currentNode(row,node);
    return {ref:row?.ref??null,messageIndex:row?.messageIndex??null,valid,term:node.term,...(valid?{quote:node.quote}:{})};
  })}))},excluded:{...excluded,entries:rejected}};
}
