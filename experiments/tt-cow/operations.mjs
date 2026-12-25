import { runtime, editor, graph, fileKey } from './fixture.mjs';
import { sizeOf } from '../../src/tt-pages.js';
export function check(value,msg='Unexpected lab state') {if(!value) throw Error(msg);}
export async function edit(dev, raw, index, text='第四轮中段修订') {
  const before=await graph(dev,raw);
  const mem=await editor(dev,raw);
  await mem.editSummary(before.floors[index].id,text,'人工修订');
  const after=await graph(dev.cold(),raw);
  check(after.status==='ready' && after.floorMemories[index]?.summary.userText===text,'edit missing');
}
export async function append(dev,raw) {
  const {foundation}=runtime(dev,raw,3000000);
  check((await foundation.start()).status==='ready');
  const count=foundation.getReachable().floors.length;
  const mes='追加一楼的合成正文。';
  raw.chat.push({is_user:false,is_system:false,mes,swipes:[mes],swipe_id:0},{is_user:true,is_system:false,mes:'继续',send_date:'next'});
  const result=await foundation.reconcile('messageSent');
  const after=await graph(dev.cold(),raw);
  check(after.status==='ready' && after.floors.length===count+1,'append '+result.status+' '+after.status+' '+after.floors?.length);
}
export function track(dev) {
  const touched=new Set();
  const start=new Map(dev.files);
  const write=dev.native.setJson;
  dev.native.setJson=async o=>{await write(o);touched.add(fileKey(o));};
  return ()=>({written:touched.size,rewritten:[...touched].filter(k=>start.has(k)).length,
    finalBytes:[...touched].reduce((s,k)=>s+sizeOf(dev.files.get(k)),0),...dev.io});
}
