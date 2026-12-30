import test from 'node:test';
import assert from 'node:assert/strict';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { coveragePass, seedOpeningCoverage } from '../src/tt-daily.js';
import { scanAssistantCandidates } from '../src/v3/foundation-domain.js';
import { sameFoundationRecordContent } from '../src/v3/foundation-schema.js';
import { displayWitness } from '../src/v3/tt-display-pass.js';

const chatId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
for(const platform of ['Windows','Android']) {
  test(platform+' TT 开档跨阶段只复用同文计算，逐次重读楼标、时间、排除和选中回复',async t=>{
    mockWindowsTt(t).navigator.userAgentData={platform};
    const text='开头<content>合成正文</content>';
    const row={is_user:false,mes:text,swipes:[text,text,'改写后'],swipe_id:0,extra:{}};
    const user={is_user:true,is_system:false,send_date:'第一次'};
    const chat=[row,user], calls=[];
    const digest=crypto.subtle.digest.bind(crypto.subtle);
    t.mock.method(crypto.subtle,'digest',(alg,data)=>{
      calls.push(new TextDecoder().decode(data));return digest(alg,data);
    });
    for(const mode of ['same','settings','rewrite','deletedUser','newUser','marker','exclude','wrongChat']){
      row.swipe_id=0;row.extra={};chat[1]=user;user.send_date='第一次';
      const start={chatId},root={chatId};
      await scanAssistantCandidates(chat,{chatId,coverageRoot:start});
      seedOpeningCoverage(start,mode==='wrongChat'?{chatId:'other'}:root);
      row.swipe_id=mode==='rewrite'?2:1;
      if(mode==='deletedUser')chat.pop();
      if(mode==='newUser')user.send_date='第二次';
      if(mode==='marker')row.extra.qianqianjie_floor={schemaVersion:1,chatId,floorId:'aaaaaaaa-aaaa-4aaa-8aaa-000000000001'};
      if(mode==='exclude')row.extra.qianqianjie_memory_excluded=true;
      const opts={chatId,captureRawContent:true,sanitizerOptions:mode==='settings'?{keepTags:'text'}:{}};
      const expected=await scanAssistantCandidates(chat,opts);
      calls.length=0;
      const result=await scanAssistantCandidates(chat,{...opts,coverageRoot:root});
      assert.deepEqual(result,expected,mode);
      if(mode==='settings') assert.equal(result[0].canonicalContent,'开头');
      assert.equal(calls.includes(row.swipes[row.swipe_id]),['settings','rewrite','wrongChat'].includes(mode),mode);
    }
  });
}
test('已核对的根不受晚到扫描覆盖，临时数据只移交一次',()=>{
  const save=(root,value)=>{const pass=coveragePass(root,chatId,{});pass.save(1,'一致',value,'x','x');pass.finish();};
  const scan={chatId},root={chatId},other={chatId};
  save(scan,'首次');save(root,'新一轮');
  seedOpeningCoverage(scan,root);
  assert.equal(coveragePass(root,chatId,{}).get(1,'一致').canonical,'新一轮');
  seedOpeningCoverage(scan,other);
  assert.equal(coveragePass(other,chatId,{}).get(1,'一致').canonical,'首次');
  assert.equal(coveragePass(scan,chatId,{}).get(1,'一致'),null);
});
test('逐字段检查保留 JSON 数据边界，不调用访问器',()=>{
  const ref={id:'abc',row:[0,1,true,{data:'测试'}]};
  assert.equal(sameFoundationRecordContent(ref,structuredClone(ref)),true);
  let reads=0;
  const getter={};Object.defineProperty(getter,'x',{enumerable:true,get(){reads++;return 1;}});
  const cycle={};cycle.row=cycle;
  const hidden=Object.defineProperty({},'x',{value:1});
  for(const x of [getter,hidden,cycle,[1,,2],{n:Infinity},{n:undefined},{[Symbol()]:1},new Date()]){
    assert.equal(sameFoundationRecordContent(x,x),false);
  }
  assert.equal(reads,0);
});
test('TT 反复显示核对仍检测原地变更及用户追加',()=>{
  const chat=[{mes:'第一条',is_user:false,is_system:false,send_date:'初始',extra:{type:''},swipe_id:0}];
  const snapshot={chat,chatId:'host',context:{chatMetadata:{qianqianjie:{chatId}}}};
  const graph={root:{chatId},rootRevision:1,floors:[],floorMemories:[]};
  let selection=0;
  const valid=displayWitness(snapshot,graph,[],{},(items,id,index)=>[items[index],selection],()=>({}));
  const check=()=>valid(snapshot,[],{});
  assert.ok(check());
  for(const [key,value] of Object.entries({mes:'改写',send_date:'变更',is_user:true,is_system:true,swipe_id:1})){
    const prev=chat[0][key];chat[0][key]=value;assert.equal(check(),false,key);chat[0][key]=prev;assert.ok(check());
  }
  chat[0].extra.type='other';assert.equal(check(),false);chat[0].extra.type='';
  selection=1;assert.equal(check(),false);selection=0;
  chat.push({is_user:true,is_system:false,mes:'下一条'});assert.ok(check());
  graph.rootRevision++;assert.equal(check(),false);
});
