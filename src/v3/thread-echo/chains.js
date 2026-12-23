import { exactSpans } from '../story-source.js';
import { nodeKey, pairKey } from './workspace.js';

export function currentNode(row,node) {
  return row && !row.duplicateOf && row.isCurrent?.()!==false && row.fingerprint===node.fingerprint
    && row.text.slice(node.start,node.start+node.term.length)===node.term
    && row.text.slice(node.quoteStart,node.quoteStart+node.quote.length)===node.quote;
}

export function anchoredNode(row,input) {
  if(!row||!input||typeof input.term!=='string'||!input.term.trim()||typeof input.quote!=='string'||!input.quote.trim())throw Error('每个回声节点需要有效楼号、标记词与准确原句。');
  const quotes=exactSpans(row.text,input.quote), words=exactSpans(input.quote,input.term);
  const occurrence=input.occurrence??(quotes.length===1?1:null),termOccurrence=input.termOccurrence??(words.length===1?1:null);
  if(!Number.isInteger(occurrence)||!quotes[occurrence-1]||!Number.isInteger(termOccurrence)||!words[termOccurrence-1])throw Error(`${row.ref} 的原句或标记词不存在或出现多次，请用准确原句和出现次序核对。`);
  const quoteStart=quotes[occurrence-1].start;
  return {floorId:row.floorId,fingerprint:row.fingerprint,start:quoteStart+words[termOccurrence-1].start,term:input.term,quoteStart,quote:input.quote};
}

export function occurrencePair(row,link,sourceRow) {
  return {target:{floorId:row.id,fingerprint:row.fingerprint,start:link.start,term:link.term},source:{floorId:sourceRow.id,fingerprint:sourceRow.fingerprint}};
}

export function chainPairs(chain) {
  return chain?.nodes.flatMap((target,index)=>chain.nodes.slice(0,index).map(source=>({
    target:{floorId:target.floorId,fingerprint:target.fingerprint,start:target.start,term:target.term},
    source:{floorId:source.floorId,fingerprint:source.fingerprint},
  })))??[];
}

function quoteFor(row,node) {
  const units=row.units, end=node.quoteStart+node.quote.length;
  return {sourceId:row.id,sourceOrder:row.order,floor:row.floor,archived:row.archived,quote:node.quote,start:node.quoteStart,end,
    before:units.findLast(unit=>unit.end<=node.quoteStart)?.quote??'',after:units.find(unit=>unit.start>=end)?.quote??'',
    term:node.term,id:JSON.stringify(['confirmed',nodeKey(node)])};
}

// Every confirmed node is independently checked against the active source view.
// Only the prefix ending at the clicked node reaches the reading surface.
export function createConfirmedEchoProjection(index,workspace) {
  const byFloor=new Map(), byTerm=new Map(), rejected=new Set((workspace?.rejectedPairs??[]).map(pairKey));
  for(const chain of workspace?.chains??[])for(const node of chain.nodes){
    if(!byFloor.has(node.floorId))byFloor.set(node.floorId,[]);
    byFloor.get(node.floorId).push({chain,node});
    if(!byTerm.has(node.term))byTerm.set(node.term,new Set());
    byTerm.get(node.term).add(chain);
  }
  // Only valid earlier nodes may inform an automatic match. A shared label
  // cannot identify which of several independent lines the reader meant.
  function earlierLine(row,term) {
    let found;
    for(const chain of byTerm.get(term)??[]) {
      if(chain.nodes.some(node=>node.floorId===row.id))continue;
      const nodes=chain.nodes.map(item=>({item,document:index.byId.get(item.floorId)}))
        .filter(({item,document})=>document?.order<row.order&&currentNode(document,item));
      if(nodes.length<2||!nodes.some(({item})=>item.term===term))continue;
      if(found)return null;
      found=nodes.sort((a,b)=>b.document.order-a.document.order);
    }
    return found;
  }
  function anchoredDetail(document,paragraph,words) {
    return byFloor.get(document.id)?.some(({chain,node})=>node.start>=paragraph.start&&node.start<paragraph.end
      &&words.some(word=>node.quote.includes(word))&&currentNode(document,node)
      &&chain.nodes.some(item=>{
        const previous=index.byId.get(item.floorId);
        return previous?.order<document.order&&currentNode(previous,item);
      }));
  }
  function confirmedAt(row) {
    const links=[];
    for(const {chain,node} of byFloor.get(row.id)??[]) {
      if(!currentNode(row,node))continue;
      const prefix=chain.nodes.map(item=>({item,document:index.byId.get(item.floorId)}))
        .filter(({item,document})=>document?.order<=row.order&&currentNode(document,item)).sort((a,b)=>a.document.order-b.document.order);
      if(!prefix.some(({document})=>document.order<row.order))continue;
      const start=node.start,end=start+node.term.length;
      links.push({id:JSON.stringify(['confirmed',chain.id,nodeKey(node)]),start,end,term:node.term,kind:'confirmed',
        sources:prefix.map(({item,document})=>quoteFor(document,item))});
    }
    return links;
  }
  function filterAutomatic(row,links,confirmed) {
    return links.flatMap(link=>{
      if(confirmed.some(item=>item.start<link.end&&item.end>link.start
        ||link.kind==='clue'&&item.sources.some(source=>link.term.includes(source.term)||source.sourceId===link.sources[0]?.sourceId&&link.term.length<4)))return [];
      const sources=link.sources.filter(witness=>{
        const source=index.byId.get(witness.sourceId);
        return source&&!rejected.has(pairKey(occurrencePair(row,link,source)));
      });
      return sources.length?[{...link,sources}]:[];
    });
  }
  function olderQuotes(line,order) {
    return line.filter(item=>item.document.order<order).map(({document,item})=>quoteFor(document,item));
  }
  return {confirmedAt,filterAutomatic,earlierLine,anchoredDetail,olderQuotes};
}
