import { createSourceIndex } from '../../src/v3/story-source.js';
import { findEchoes } from '../../src/v3/thread-echo/select.js';
import { createConfirmedEchoProjection } from '../../src/v3/thread-echo/chains.js';
import { createEchoWorkspaceStore } from '../../src/v3/thread-echo/workspace.js';
import { applyEchoChanges, readEchoLinks, scanEchoStory } from '../../src/v3/qianyu/echo-tools.js';

export const uuid=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const story=[
  [1,'旧祭司说，先祖受赐的星燧并非石头，排列古怪的紫晶球体上带有冷香。','旧祭司记录紫晶球体和冷香。','旧祭仪的线索'],
  [2,'茶馆的伙计把一壶热茶放在桌上。','旅人喝茶。',''],
  [3,'巡夜者问明天是否会下雨。','两人商量天气。',''],
  [4,'船夫擦了擦手，推开木门。','船夫出发。',''],
  [5,'商人把酒瓶放在货架上，酒名也叫星燧，但里面只是普通果酒。','商人出售星燧果酒。','出售果酒'],
  [8,'如今终于知道，先祖受赐的星燧不是石头，它是排列古怪、带着冷香的紫晶球体。','星燧的真形终于查明。','揭示星燧真形'],
  [12,'星燧嵌入祭台的槽口，紫晶球体发出冷香，古门应声打开。','星燧打开了古门。','星燧开启古门'],
];
export const syntheticRows=()=>story.map(([order,text,summary,title])=>({
  id:uuid(order),floorId:uuid(order),order,ref:`M${order}`,floor:order*2,messageIndex:order*2,fingerprint:`body-${order}`,text,summary,
  matters:title?[title]:[],entities:[],evidence:{summary,signals:[],matters:title?[{id:`event-${order}`,title,text:title,previous:[]}]:[]},
}));
export function createEchoFixture(initialRows=syntheticRows()) {
  const identity={chatId:uuid(100),narrativeGeneration:uuid(101),rootRevision:1};
  let rows=initialRows,record=null,writes=0;
  const client={
    async get(){if(!record)throw Object.assign(Error('不存在'),{status:404});return structuredClone(record);},
    async put(collection,key,data,expected){if((record?.revision??0)!==expected)throw Object.assign(Error('版本冲突'),{code:'QQJ_ECHO_CONFLICT'});writes++;record={data:structuredClone(data),revision:expected+1};return structuredClone(record);},
  };
  const store=createEchoWorkspaceStore({client});
  function session(data) {
    const index=createSourceIndex(rows),projection=createConfirmedEchoProjection(index,data);
    return {async linksAt(messageIndex){const row=index.documents.find(item=>item.floor===messageIndex);if(!row)return [];
      const manual=projection.confirmedAt(row);
      return [...manual,...projection.filterAutomatic(row,findEchoes(index,row.id,projection),manual)].map(link=>({...link,beforeText:row.text.slice(0,link.start),afterText:row.text.slice(link.end)}));
    }};
  }
  const coverage=new WeakMap();
  const adapter={
    async read(){const workspace=await store.read(identity,{fresh:true});return {
      identity:{...identity},memoryAvailable:true,rows:rows.map(row=>({ref:row.ref,floorId:row.floorId,seq:row.order,messageIndex:row.messageIndex,memoryId:`mem-${row.order}`,editable:true,summary:{text:row.summary,source:'ai'},raw:[{role:'AI',messageIndex:row.messageIndex,text:row.text}],events:[]})),
      people:[],events:[],matters:[],places:[],stateHistory:[],currentState:[],echo:{available:true,...workspace,rows:structuredClone(rows)},
    };},
    async queryEcho(snapshot,name,args){if(!coverage.has(snapshot))coverage.set(snapshot,new Set());return name==='echo_scan'?scanEchoStory(snapshot,args,coverage.get(snapshot)):readEchoLinks(snapshot,args,session(snapshot.echo.data));},
    async writeEchoBatch(snapshot,entries){const saved=await store.put(identity,applyEchoChanges(snapshot,entries),snapshot.echo.revision);return {applied:entries.map(entry=>({id:entry.ids[0],revision:saved.revision})),failed:[]};},
  };
  return {identity,adapter,store,rows:()=>rows,session,writes:()=>writes,edit(order,text){rows=rows.map(row=>row.order===order?{...row,text,fingerprint:`edit-${order}`}:row);}};
}
