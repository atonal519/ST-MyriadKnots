import test from 'node:test';
import assert from 'node:assert/strict';
import { bindTimeProof } from '../src/v3/recall-time-audit.js';
import { compareModelTime, createModelAudit, safeModelAudit } from '../src/v3/recall-model-audit.js';

test('perf22 仅复制白名单内的数值、标签及固定分类',()=>{
  const secret='QA_PRIVATE';
  const unsafe={query:secret,points:{request:{epoch:-1,index:secret,head:secret,load:Infinity,root:1,sameHead:secret},
    extra:{index:'resident',epoch:2}},selection:{modelInput:'abc123abc123',ranking:secret,temperature:secret},
    difference:{kind:secret,selected:-1,unselected:secret,bindings:1,rankInput:true,raw:secret}};
  assert.deepEqual(safeModelAudit(unsafe),{query:'unknown',points:{request:{index:'unknown',root:1}},
    selection:{modelInput:'abc123abc123'},difference:{kind:'unknown',rankInput:true}});
});

test('perf22 无模型调用时不新增记录；查询超时与索引加载超时分开',()=>{
  const timings={}, probe=createModelAudit({},()=>null,timings);
  probe.phase('selection');
  assert.deepEqual(timings,{});
  probe.vector({status:'VECTOR_TIMEOUT'});
  probe.phase('model');
  assert.equal(timings.modelAudit.query,'apiTimeout');
  assert.deepEqual(timings.modelAudit.points.request,{index:'unknown'});
});

test('perf22 目录号变化不能掩盖其他投影字段，资料不完整不推断等价',()=>{
  function make(revision,extra={},annual='one',reminders=[{itemId:'a',text:'A'}]) {
    const projection={reminders,corrections:{},...extra};
    const data={...projection,fingerprint:'test-'+revision};
    bindTimeProof(data,()=>{},revision,()=>{},null,{stored:{batches:[]},covered:false,
      parts:{annual,ids:['batch'+revision],revisions:[1]}});
    return data;
  }
  const base=make(2);
  const diff=b=>compareModelTime(base,b,{reminders:base.reminders});
  assert.equal(diff(make(3)).kind,'directory');
  assert.equal(diff(make(3,{corrections:{k:'other'}})).kind,'other');
  assert.equal(diff(make(3,{},'two')).kind,'other');
  assert.equal(diff(make(1)).kind,'unknown');
  assert.equal(diff(make(3,{},'one',[{itemId:'a'},{itemId:'a'}])).kind,'unknown');
  assert.equal(diff(make(3,{},'one',[{itemId:'a',text:'b'.repeat(35000)}])).kind,'unknown');
  assert.equal(diff(make(3,{},'one',[])).removed,1);
  assert.equal(diff(null).kind,'unreadable');
});
