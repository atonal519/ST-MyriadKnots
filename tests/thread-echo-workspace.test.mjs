import test from 'node:test';
import assert from 'node:assert/strict';
import { createQianyuAgent } from '../src/v3/qianyu/agent.js';
import { createEchoFixture } from './helpers/thread-echo-fixture.mjs';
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

test('目录已查完但工具轮数耗尽时如实报告未形成草案',async()=>{
  const h=createEchoFixture(),agent=createQianyuAgent({adapter:h.adapter,maxModelTurns:1,complete:async()=>({tool_calls:[call('limit','echo_scan',{limit:40})]})});
  await agent.send('梳理全档');assert.equal(h.writes(),0);assert.match(agent.state().messages.at(-1).content,/尚未形成待确认草案.*7\/7/s);
});
