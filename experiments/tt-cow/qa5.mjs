import {series} from './series5.mjs';
import {check} from './operations.mjs';
import {selectChat} from '../../src/solo-target.js';
import {A,device,seed,branch,B,graph} from './fixture.mjs';
export async function qa(chats,packed=false) {
  const groups=packed?['gzip','segments','packed']:undefined;
  const results=[];
  for(const data of chats) {
    const messages=structuredClone(data);
    check(messages[18].swipes.length===3&&messages[18].swipes[messages[18].swipe_id]===messages[18].mes,'swipe input');
    const n=messages.filter(m=>!m.is_user&&!m.is_system).length;
    const rows=await series({n,messages,steps:2,groups,rounds:packed?3:1});
    check(messages[12].extra.reasoning===data[12].extra.reasoning,'reasoning changed');
    check(JSON.stringify(messages[18].swipes)===JSON.stringify(data[18].swipes),'swipes changed');
    results.push(rows.map(r=>({n:r.n,mode:r.mode,coldMs:r.branch.coldMs,plan:r.branch.plan,after:r.append.plan,cp:r.append.cp})));
  }
  // Ten alternating fresh adapters. Neither scope may pick up the other's segments.
  const d=device('split',new Map(),packed?'packed':'segments');
  selectChat(A);
  const a=await seed(d,packed?131:128),b=await branch(d,a,B,{cut:packed?129:127});
  for(let i=0;i<10;i++) {
    const reader=d.cold(),g=await graph(reader,i%2?a:b);
    check(g.status==='ready'&&g.root.chatId===(i%2?A:B)&&g.floors.length===(packed?(i%2?131:129):(i%2?128:127))&&reader.io.writes===0,'switch or cold writes');
  }
  return {results,alternations:10};
}
