import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTO_HIDE_MARKER_KEY } from '../src/v3/auto-hide.js';
import { MESSAGE_MEMORY_EXCLUSION_KEY } from '../src/v3/memory-exclusion.js';
import { checkTurn, turnRecorder } from '../src/v3/recall-turn.js';

const chatId = 'synthetic-chat';
const marker = () => ({ schemaVersion: 1, chatId });
const hide = message => {
  message.is_system = true;
  message.extra[AUTO_HIDE_MARKER_KEY] = marker();
};

// The first pair is already hidden. Only the second pair can newly cross
// the hide boundary. A valid transition must not mask a second difference.
async function fixture(prepare = () => {}) {
  const chat = Array.from({length: 4}, (_, i) => ({
    is_user: i % 2 === 0, is_system: false, mes: 'line '+i, extra: {},
  }));
  hide(chat[0]);
  hide(chat[1]);
  prepare(chat[3]);
  const batch = {id:'batch', cutoffFloorId:'first', dependencies:[{floorId:'second'}]};
  const stored = {head:{batchIds:[batch.id]}, batches:[batch]};
  const reminds = [{itemId:'clock'}];
  const bodyFloors = ['first','second'].map((floorId,i) => ({floorId,hostLocator:{messageIndex:2*i+1}}));
  const record = turnRecorder(stored, new Map([['clock',0]]), {reminders:reminds,corrections:{}},
    {bodyFloors}, 'settings', 'annual');
  const saved = await record({userMessageIndex:4,timeDependencies:{reminders:reminds,corrections:[]}},
    {chat}, 12000, 8000);
  const store = {
    readFailureHead:async()=>({revision:1, head:stored.head}),
    readReferences:async()=>[batch],
  };
  const verify = async () => (await checkTurn(store, chatId,
    {saved,index:4,revision:1,context:12000,limit:8000}, {chat}, 'settings', 'annual',
    {cancelled:()=>false})).matched;
  return {chat, saved, verify};
}

test('only an owned automatic hide can relax the original system bit', async () => {
  const {chat,verify} = await fixture();
  hide(chat[2]);
  hide(chat[3]);
  assert.equal(await verify(), true);
  chat[1].is_system = false;
  assert.equal(await verify(), false);
});

test('legacy receipts still match unchanged messages and reject later hides', async () => {
  const {chat,saved,verify} = await fixture();
  delete saved.visible;
  assert.equal(await verify(), true);
  hide(chat[3]);
  assert.equal(await verify(), false);
});

test('a marker already present before the send cannot authorize a new hide', async () => {
  const {chat,verify} = await fixture(m => { m.extra[AUTO_HIDE_MARKER_KEY] = marker(); });
  hide(chat[3]);
  assert.equal(await verify(), false);
});

for (const [name,change] of Object.entries({
  manual: m => { delete m.extra[AUTO_HIDE_MARKER_KEY]; },
  foreign: m => { m.extra[AUTO_HIDE_MARKER_KEY].chatId = 'other'; },
  schema: m => { m.extra[AUTO_HIDE_MARKER_KEY].schemaVersion = 2; },
  narrator: m => { m.extra.type = 'narrator'; },
  exclusion: m => { m.extra[MESSAGE_MEMORY_EXCLUSION_KEY] = true; },
  hidden: m => { m.hidden = true; },
  is_hidden: m => { m.is_hidden = true; },
  swipe: m => { m.swipe_id = 1; },
  body: m => { m.mes += ' edited'; },
  invalidMask: (_, saved) => { saved.visible = '1111x'; },
})) test('automatic hide stays strict for '+name, async () => {
  const {chat,saved,verify} = await fixture();
  hide(chat[2]);
  hide(chat[3]);
  change(chat[3],saved);
  assert.equal(await verify(), false);
});
