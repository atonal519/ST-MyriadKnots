// Offline browser entry. The harness injects the two SHA-checked TT-QA chats.
import {series,addMessage} from './series5.mjs';
import {check} from './operations.mjs';
import {selectChat,inheritChat} from '../../src/solo-target.js';
import {A,B,device,seed,branch,graph,runtime} from './fixture.mjs';
import {runPage} from './runs7.mjs';
import {encodedPage} from './encoded7.mjs';

export async function qa(chats) {
  const groups=['packed','runs','runs64','runsHot','encoded'], results=[];
  for(const input of chats) {
    const messages=structuredClone(input);
    const n=messages.filter(m=>!m.is_user&&!m.is_system).length;
    const rows=await series({n,messages,steps:2,groups,rounds:3});
    check(messages[12].extra.reasoning===input[12].extra.reasoning,'reasoning');
    check(JSON.stringify(messages[18].swipes)===JSON.stringify(input[18].swipes),'swipes');
    check(messages[18].swipes[messages[18].swipe_id]===messages[18].mes,'selected swipe');
    results.push(rows.map(({mode,append,branch})=>({n,mode,branch:branch.samples,cold:append.samples,
      writes:append.writes,bytes:append.written,files:append.files,plan:append.plan})));
  }
  // These TT-QA chats both stay below the threshold. Use an additional
  // disposable high-floor branch to actually exercise both new policies.
  selectChat(A);
  const original=device(false),a=await seed(original,270),switches=[];
  for(const mode of groups) {
    selectChat(null);check(selectChat(A));
    const d=device('split',structuredClone(original.files),mode),b=await branch(d,a,B);
    check(inheritChat(A,B));
    const {foundation}=runtime(d,b,4000000);
    check((await foundation.start()).status==='ready');
    addMessage(b,1);
    await foundation.reconcile('messageSent');
    const runPages=[...d.files.keys()].filter(k=>runPage(k.split('/')[2])).length;
    const promoted=[...d.files].filter(([k])=>encodedPage(k.split('/')[2]))
      .flatMap(([,v])=>v.rows).filter(([,v])=>v.inflated).length;
    check(Boolean(runPages)===mode.startsWith('runs'),'run path');
    check(Boolean(promoted)===(mode==='encoded'),'encoded path');
    for(let i=0;i<10;i++) {
      const reader=d.cold(), g=await graph(reader,i%2?a:b);
      check(g.status==='ready'&&g.root.chatId===(i%2?A:B)&&g.floors.length===(i%2?270:271));
      check(g.floorMemories.length===270&&reader.io.writes+reader.io.deletes===0,'switch');
    }
    switches.push({mode,runPages,promoted,alternations:10,writes:0});
  }
  selectChat(null);
  return {results,switches};
}
