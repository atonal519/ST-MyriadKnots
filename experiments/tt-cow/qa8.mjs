import {addMessage,countIO} from './series5.mjs';
import {check} from './operations.mjs';
import {selectChat,inheritChat} from '../../src/solo-target.js';
import {A,B,device,seed,branch,graph,runtime} from './fixture.mjs';
import {prepareImage} from './compact.mjs';
import {sha256} from '../../src/identity.js';

export async function qa(chats) {
  const results=[];
  for(const input of chats) {
    selectChat(null);selectChat(A);
    const messages=structuredClone(input);
    const n=messages.filter(m=>!m.is_user&&!m.is_system).length;
    const original=device(false),a=await seed(original,n,{messages});
    const image=(await prepareImage(original.files,a,'split')).files;
    const source=device('split',image,'runsHot'),child=await branch(source,a,B);
    check(inheritChat(A,B));
    let expected;
    for(const size of [0,8,16,32,64]) {
      const d=device('split',structuredClone(source.files),'runsHot'),take=countIO(d);
      d.batchSize=size;
      const b={...child,chat:structuredClone(child.chat),chatMetadata:structuredClone(child.chatMetadata)};
      const client=d.client,packets=[];
      let singles=0;
      d.client={...client,
        async putMany(coll,group,opts) {
          check(group.every(r=>r.data.recordType==='floor')&&group.length<=size,'floor package');
          packets.push(group.length);
          const response=await client.putMany(coll,group,opts);
          check(response?.every(row=>row.status===200),'batch response');
          return response;
        },
        put(coll,id,data,...args) {
          if(data.recordType==='floor')singles++;
          return client.put(coll,id,data,...args);
        }
      };
      const {foundation}=runtime(d,b,4000000);
      check((await foundation.start()).status==='ready');
      for(let i=1;i<=65;i++)addMessage(b,i);
      take();
      const t=performance.now();
      check((await foundation.reconcile('messageSent')).status==='ready','register');
      const elapsed=+(performance.now()-t).toFixed(2);
      const {bytes,writes}=take();
      check(packets.length===(size?Math.ceil(65/size):0)&&singles===(size?0:65),'plan');
      addMessage(b,66);
      check((await foundation.reconcile('messageSent')).status==='ready','single');
      check(packets.length===(size?Math.ceil(65/size):0)&&singles===(size?1:66),'single route');
      check(b.chat[12].extra.reasoning===input[12].extra.reasoning,'reasoning');
      check(JSON.stringify(b.chat[18].swipes)===JSON.stringify(input[18].swipes),'swipes');
      check(b.chat[18].swipes[b.chat[18].swipe_id]===b.chat[18].mes,'active swipe');
      let fingerprint;
      const cold=[];
      for(let i=0;i<10;i++){
        const reader=d.cold(),t=performance.now(),g=await graph(reader,i%2?a:b);
        if(i%2===0)cold.push(+(performance.now()-t).toFixed(2));
        check(g.status==='ready'&&g.root.chatId===(i%2?A:B)&&g.floors.length===(i%2?n:n+66),'switch');
        check(g.floorMemories.length===n&&reader.io.writes+reader.io.deletes===0,'read only');
        if(i%2===0){
          fingerprint=await sha256(JSON.stringify(g));
          expected??=fingerprint;
          check(fingerprint===expected,'cold graph differs from H');
        }
      }
      results.push({messages:input.length,size,packets,writes,bytes,elapsed,cold,fingerprint,switches:10});
    }
  }
  selectChat(null);
  return {results};
}
