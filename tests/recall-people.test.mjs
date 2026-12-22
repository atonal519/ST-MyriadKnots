import test from 'node:test';
import assert from 'node:assert/strict';
import { recallPeopleDirectory } from '../src/v3/recall-people.js';

const entity = (entityId, displayName, aliases = [], labels = [displayName, ...aliases]) => ({ entityId, displayName, aliases, labels, entityType: 'person' });

test('人物称呼按有效目录解析单名、嵌套姓名、共享别名、英文名和人工覆盖', () => {
  const directory = recallPeopleDirectory([entity('kai', '凯·沃克', ['凯']), entity('other', '凯文'), entity('elwyn', 'Elwyn'), entity('zhou', '周策', ['周哥']), entity('a', '许嵩', ['老板']), entity('b', '许明', ['老板']), entity('edited', '新称呼', [], ['新称呼', '已删称呼']), entity('big', '陈老板')]);
  const match = text => [...directory.mentions(text)].sort();
  assert.deepEqual(match('凯旋而归。凯文受勋。'), ['other']);
  assert.deepEqual(match('凯，你和 Elwyn、周哥都来。'), ['elwyn', 'kai', 'zhou']);
  assert.deepEqual(match('凯·沃克看向凯文。'), ['kai', 'other']);
  assert.deepEqual(match('Selwynton 和老板、已删称呼。'), []);
  assert.deepEqual(match('Elwyn向周策点头。'), ['elwyn', 'zhou']);
  assert.equal(directory.person('老板'), null);
  assert.equal(directory.contextualMentions('老板，来一下。', new Set(['big'])).size, 0);
});
