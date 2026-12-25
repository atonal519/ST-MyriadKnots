// Control for the 500-floor fixture: chat[4] is a user anchor, not an assistant record.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {A,B,context,device,graph,runtime} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
import {inheritChat} from '../../src/solo-target.js';
import {selectUserStabilityAnchor} from '../../src/v3/foundation-domain.js';
import {addMessage} from './series5.mjs';
const [folder,out,baseline]=process.argv.slice(2);
const n=500,source=JSON.parse(readFileSync(join(folder,'base-500.json')));
const original=baseline?JSON.parse(readFileSync(baseline)):null;
const expected=JSON.parse(readFileSync('measurements-round11.json')).checks.find(c=>c.n===n&&c.add===5);
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const rows=[];
for(const platform of ['Windows','Android']){
  simulateSelection(platform);assert.ok(inheritChat(A,B));
  const d=device('split',new Map(source.files),'runsHot');d.batchSize=16;
  const raw=context(B,source.chatId,structuredClone(source.chat));raw.chatMetadata=structuredClone(source.meta);
  const {foundation:f}=runtime(d,raw,4000000);
  assert.equal((await f.start()).status,'ready');
  const i=4,assistant=f.getReachable().floors[2].hostLocator.messageIndex;
  assert.equal(raw.chat[i].is_user,true);assert.equal(raw.chat[assistant].is_user,false);
  const witness=selectUserStabilityAnchor(raw.chat,i);
  assert.ok(witness);
  for(let j=1;j<=5;j++)addMessage(raw,n+j);
  let changes=0;
  function userTextOnly(){
    raw.chat[i].mes+='edited';changes++;
    assert.deepEqual(selectUserStabilityAnchor(raw.chat,i),witness);
  }
  globalThis.__lab13={limit:128,budget:128};
  if(original)globalThis.__lab16={limit:64,node(k,step){if(k==='verified'&&step===1)userTextOnly();}};
  globalThis.__lab15={
    edge(k){if(!original&&k==='loop')userTextOnly();},
    scanTurn(){},stable(){},path(){},keep(){},projection(){},indexStats(){}
  };
  try{
    const status=(await f.reconcile('messageSent')).status;
    assert.equal(changes,1);assert.equal(status,'ready');
    const cold=d.cold(),g=await graph(cold,raw);
    assert.equal(cold.io.writes+cold.io.deletes,0);assert.equal(g.status,'ready');
    const result={platform,userIndex:i,assistantIndex:assistant,witnessUnchanged:true,status,
      root:digest(g.root),checkpoint:digest(g.checkpoint),cold:digest(g)};
    assert.deepEqual([result.root,result.checkpoint,result.cold],[expected.root,expected.checkpoint,expected.graph]);
    if(original)assert.deepEqual(result,original.find(r=>r.platform===platform));
    rows.push(result);console.log(platform,i,assistant,status,result.cold);
  }finally{delete globalThis.__lab13;delete globalThis.__lab15;delete globalThis.__lab16;}
}
writeFileSync(out,JSON.stringify(rows,null,2)+'\n',{flag:'wx'});
