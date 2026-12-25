import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mockWindowsTt } from './helpers/windows-tt-solo.mjs';
import { connectSoloPreference, selectChat, selectedChats, inheritChat, soloSyncStatus } from '../src/solo-target.js';

const a = randomUUID(), b = randomUUID(), c = randomUUID();
function setup(t) {
  const globals = mockWindowsTt(t), doc = new EventTarget();
  const store = globals.__TAURITAVERN__.api.extension.store;
  const files = new Map();
  let writes=0,reads=0;
  const key = o=>[o.namespace,o.table,o.key].join('/');
  store.tryGetJson=async o=>{
    reads++;
    return files.has(key(o)) ? {found:true,value:structuredClone(files.get(key(o)))} : {found:false};
  };
  store.setJson=async o=>{ writes++; files.set(key(o),structuredClone(o.value)); };
  function open(platform){
    globals.navigator.platform=platform;
    const p=connectSoloPreference({documentRef:doc});
    t.after(()=>p.dispose());
    return p;
  }
  return {store,files,doc,open,counts:()=>({writes,reads})};
}
test('旧版 PC 首次迁移一份选择，手机拉取后工作，继承和关闭能回传且无回写循环',async t=>{
  const {open,files,counts}=setup(t);
  assert.ok(selectChat(a));assert.ok(inheritChat(a,b));
  const pc=open('Win32');
  await pc.refresh();
  assert.equal(files.size,1);
  assert.deepEqual([...files.values()],[{version:1,root:a,ids:[b]}]);
  const phone=open('Android');
  assert.deepEqual(selectedChats(),[]);
  await Promise.all(Array.from({length:30},()=>phone.refresh()));
  assert.deepEqual(selectedChats(),[a,b]);
  assert.deepEqual(counts(),{writes:1,reads:2});
  assert.ok(inheritChat(b,c));
  await phone.refresh();
  const back=open('Win32'); await back.refresh();
  assert.deepEqual(selectedChats(),[a,b,c]);
  assert.ok(selectChat(null)); await back.refresh();
  await open('Android').refresh();
  assert.deepEqual(selectedChats(),[]);
  assert.equal(files.size,1);
  assert.equal(counts().writes,3);
});
test('启动、后台切换和卸载不发起扫描，不从手机旧值复活空偏好',async t=>{
  const {open,doc,counts}=setup(t);
  const p=open('Android');
  await p.refresh();
  doc.hidden=true;doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(counts(),{writes:0,reads:1});
  doc.hidden=false;doc.dispatchEvent(new Event('visibilitychange'));
  await p.refresh();
  p.dispose();
  doc.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  assert.deepEqual(counts(),{writes:0,reads:2});
});
test('过期读取不能覆盖新选择，损坏数据和写入失败保留本机选择',async t=>{
  const {open,store}=setup(t);
  const p=open('Android');
  let release;
  store.tryGetJson=()=>new Promise(resolve=>{release=resolve;});
  const old=p.refresh();await Promise.resolve();
  assert.ok(selectChat(b));
  release({found:true,value:{version:1,root:a,ids:[]}});
  await old;
  assert.deepEqual(selectedChats(),[b]);
  store.tryGetJson=async()=>({found:true,value:{version:1,root:a,ids:['bad']}});
  await p.refresh();
  assert.deepEqual(selectedChats(),[b]);
  assert.equal(soloSyncStatus(),'error');
  store.setJson=async()=>{throw Error('offline');};
  assert.ok(selectChat(c));await p.refresh();
  assert.deepEqual(selectedChats(),[c]);
  assert.equal(soloSyncStatus(),'error');
});
test('没有 TT 接口时不向同步存储写入',()=>{
  assert.equal(connectSoloPreference(),undefined);
});
