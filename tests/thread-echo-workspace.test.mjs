import test from 'node:test';
import assert from 'node:assert/strict';
import { createQianyuAgent } from '../src/v3/qianyu/agent.js';
import { createEchoFixture, syntheticRows, uuid } from './helpers/thread-echo-fixture.mjs';
import { readEchoLinks } from '../src/v3/qianyu/echo-tools.js';
const call=(id,name,args)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
const node=row=>({ref:row.ref,term:'星燧',quote:row.text});

test('千语按需分批梳理，整批确认后保存链和配对，历史楼前缀没有未来节点',async()=>{
  const h=createEchoFixture(),rows=h.rows(),nodes=[rows[0],rows[5],rows[6]].map(node);let i=0,pairRef;
  const agent=createQianyuAgent({adapter:h.adapter,complete:async({messages})=>{
    i++;
    if(i===1)return {tool_calls:[call('1','echo_scan',{limit:3}),call('2','echo_scan',{cursor:3,limit:4}),call('3','echo_links',{refs:['M8']})]};
    if(i===2){const scan=JSON.parse(messages.find(m=>m.tool_call_id==='2').content);assert.equal(scan.covered,7);assert.equal(scan.next,null);
      const links=JSON.parse(messages.find(m=>m.tool_call_id==='3').content);pairRef=links.automatic[0].pairRef;assert.match(pairRef,/^A\d+$/u);
      return {tool_calls:[call('4','propose_change',{kind:'echo_chain',fields:{title:'星燧伏笔',nodes},reason:'原句由线索发展到兑现'}),call('5','propose_change',{kind:'echo_reject',fields:{pairRef},reason:'作者要求排除旧自动配对'})]};}
    return {content:'两项待确认。'};
  }});
  await agent.send('整理这份存档的回声线索。');assert.equal(h.writes(),0);let state=agent.state();assert.deepEqual(state.plan.ready,['P1','P2']);assert.match(state.messages.at(-1).content,/7\/7/);
  await agent.confirm(state.plan.token,state.plan.ready);state=agent.state();assert.equal(h.writes(),1);assert.ok(state.result.readback.every(item=>item.exact));
  const {data}=await h.store.read(h.identity,{fresh:true});assert.equal(data.chains.length,1);assert.equal(data.rejectedPairs.length,1);
  const current=(await h.session(data).linksAt(16)).find(link=>link.kind==='confirmed');assert.deepEqual(current.sources.map(source=>source.floor),[2,16]);
  const latest=(await h.session(data).linksAt(24)).find(link=>link.kind==='confirmed');assert.deepEqual(latest.sources.map(source=>source.floor),[2,16,24]);
  h.edit(1,'另一个故事。');assert.ok(!(await h.session(data).linksAt(16)).some(link=>link.kind==='confirmed'));
});

test('同一条误配对排除在刷新后仍生效，修改链移除旧配对，失效正文不能确认',async()=>{
  const h=createEchoFixture(),rows=h.rows();const before=await h.adapter.read();const links=await h.adapter.queryEcho(before,'echo_links',{refs:['M8']});const pairRef=links.automatic[0].pairRef;
  const {createProposalBook,executeConfirmed}=await import('../src/v3/qianyu/plans.js');
  const book=createProposalBook();book.addDomain(before,{kind:'echo_reject',fields:{pairRef},reason:'误配对'});const preview=book.makePreview(before);
  await executeConfirmed(h.adapter,book,preview.token,preview.selected);const saved=await h.store.read(h.identity,{fresh:true});assert.ok(!(await h.session(saved.data).linksAt(16)).some(link=>link.sources.some(source=>source.floor===2)));
  const exclusions=await h.adapter.queryEcho(await h.adapter.read(),'echo_links',{refs:['M8']});
  assert.deepEqual(exclusions.excluded.entries,[{targetRef:'M8',targetMessageIndex:16,term:'星燧',sourceRef:'M1',sourceMessageIndex:2,valid:true}]);
  const snap=await h.adapter.read(),next=createProposalBook();next.addDomain(snap,{kind:'echo_chain',fields:{title:'伏笔',nodes:[rows[0],rows[5],rows[6]].map(node)},reason:'确认'});let plan=next.makePreview(snap);await executeConfirmed(h.adapter,next,plan.token,plan.selected);
  assert.ok(plan.items[0].effects.some(effect=>effect.includes('此前排除')));
  const revised=await h.adapter.read();const edits=createProposalBook();edits.addDomain(revised,{kind:'echo_chain',ref:`C:${revised.echo.data.chains[0].id}`,fields:{title:'伏笔',nodes:[rows[0],rows[6]].map(node)},reason:'移除错误中间节点'});plan=edits.makePreview(revised);await executeConfirmed(h.adapter,edits,plan.token,plan.selected);
  const current=await h.store.read(h.identity,{fresh:true});assert.equal(current.data.chains[0].nodes.length,2);assert.equal(current.data.rejectedPairs.length,2);
  const stale=await h.adapter.read(),bad=createProposalBook();bad.addDomain(stale,{kind:'echo_chain',ref:`C:${current.data.chains[0].id}`,fields:{title:'重新连接',nodes:[rows[0],rows[5],rows[6]].map(node)},reason:'确认'});plan=bad.makePreview(stale);h.edit(8,'重抽后的正文。');const count=h.writes();const result=await executeConfirmed(h.adapter,bad,plan.token,plan.selected);assert.equal(h.writes(),count);assert.equal(result.completed.length,0);
  const deletion=await h.adapter.read(),remove=createProposalBook();remove.addDomain(deletion,{kind:'echo_chain',ref:`C:${current.data.chains[0].id}`,fields:{remove:true},reason:'移除整线'});plan=remove.makePreview(deletion);await executeConfirmed(h.adapter,remove,plan.token,plan.selected);
  const final=await h.store.read(h.identity,{fresh:true});assert.equal(final.data.chains.length,0);assert.equal(final.data.rejectedPairs.length,3);
});

test('目录已查完后继续交给模型判断，模型明确答复无草案才结束',async()=>{
  const h=createEchoFixture();let calls=0;
  const agent=createQianyuAgent({adapter:h.adapter,complete:async({messages})=>{
    calls++;
    if(calls===1)return{tool_calls:[call('scan','echo_scan',{limit:40})]};
    assert.equal(JSON.parse(messages.find(message=>message.tool_call_id==='scan').content).covered,7);
    return{content:'已查完目录，尚未发现值得确认的伏笔线。'};
  }});
  await agent.send('梳理全档');
  assert.equal(calls,2);assert.equal(h.writes(),0);assert.equal(agent.state().plan,null);
  assert.match(agent.state().messages.at(-1).content,/尚未发现值得确认的伏笔线。.*7\/7/s);
});

test('回声目录保留长摘要和九项完整标题，显式九楼全部查询且重复楼仅查一次',async()=>{
  const original=syntheticRows(),[source,...others]=original;
  const longSummary='旧记录。'.repeat(180)+'末尾的关键线索。';
  const matters=Array.from({length:9},(_,index)=>`第${index+1}项：`+'长事件标题'.repeat(35)+'。完整尾部');
  const filler=(order,text)=>({id:uuid(order),floorId:uuid(order),order,ref:`M${order}`,floor:order*2,messageIndex:order*2,
    fingerprint:`body-${order}`,text,summary:text,matters:[],entities:[],evidence:{summary:text,signals:[],matters:[]}});
  const clue={...others[4],id:uuid(9),floorId:uuid(9),order:9,ref:'M9',floor:18,messageIndex:18,fingerprint:'body-9'};
  const rows=[{...source,summary:longSummary,matters},...others.slice(0,4),filler(6,'看见河畔盛开的花。'),filler(7,'他们正商量下一程。'),filler(8,'旅人向路边摊贩问路。'),clue];
  const h=createEchoFixture(rows),snapshot=await h.adapter.read();
  const first=await h.adapter.queryEcho(snapshot,'echo_scan',{limit:5});
  const second=await h.adapter.queryEcho(snapshot,'echo_scan',{cursor:first.next,limit:5});
  assert.equal(first.entries[0].summary,longSummary);
  assert.deepEqual(first.entries[0].matters,matters);
  assert.equal(second.covered,9);assert.equal(second.next,null);

  const visited=[],session=h.session(snapshot.echo.data),stopAfter=4;
  const tracked={async linksAt(index,isCurrent){
    visited.push(index);
    return session.linksAt(index,isCurrent);
  }};
  const result=await readEchoLinks(snapshot,{refs:rows.map(row=>row.ref),messageIndexes:[rows[0].messageIndex]},tracked);
  assert.deepEqual(visited,rows.map(row=>row.messageIndex));
  assert.ok(result.automatic.some(link=>link.messageIndex===rows.at(-1).messageIndex&&link.term==='星燧'),JSON.stringify(result.automatic));

  visited.length=0;
  await assert.rejects(readEchoLinks(snapshot,{messageIndexes:rows.map(row=>row.messageIndex)},tracked,()=>visited.length<stopAfter),{name:'AbortError'});
  assert.deepEqual(visited,rows.slice(0,stopAfter).map(row=>row.messageIndex));
  assert.equal(h.writes(),0);
});
