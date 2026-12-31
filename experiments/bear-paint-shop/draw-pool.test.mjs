import assert from 'node:assert/strict';
import test from 'node:test';
import { inRandomPool, participates, randomStyle, recordPainting } from './draw-pool.mjs';

const style = (id, extra = {}) => ({ id, title: id, prompt: 'Redraw', subjectType: 'both', cover: '/sample.png', ...extra });
const start = () => ({ lastStyle: '', usedStyles: new Set() });
const first = (pool, session) => randomStyle(pool, session, () => 0);

test('only enabled draw-card styles weighing more than 100 enter the pool, regardless of subject or cover', () => {
  const items = [style('default'), style('exactly-100', { drawCardWeight: 100 }), style('no-cover', { cover: null, drawCardWeight: 101 }),
    style('pet', { subjectType: 'pet', drawCardWeight: '200' }), style('person', { subjectType: 'person', drawCardWeight: 500 }),
    style('disabled', { enabled: false, drawCardWeight: 300 }), style('excluded', { drawCardEnabled: 'NO', drawCardWeight: 300 }),
    style('weight-zero', { drawCardWeight: 0.2 }), style('no-prompt', { prompt: ' ' })];
  assert.deepEqual(items.filter(participates).map(({ id }) => id), ['default', 'exactly-100', 'no-cover', 'pet', 'person']);
  assert(participates(style('positive', { drawCardWeight: '0.5' })));
  for (const drawCardWeight of [null, '', '0', -2]) assert(!participates(style('zero', { drawCardWeight })));
  assert.deepEqual(items.filter(inRandomPool).map(({ id }) => id), ['no-cover', 'pet', 'person']);
});

test('random draws exhaust a round and never repeat the displayed style across rounds', () => {
  const pool = ['a', 'b', 'c'].map((id) => style(id));
  const session = start();
  for (let round = 0; round < 3; round++) {
    const visited = new Set();
    for (let index = 0; index < pool.length; index++) {
      const draw = first(pool, session);
      assert.notEqual(draw.style.id, session.lastStyle);
      assert.equal(draw.newCycle, round > 0 && index === 0);
      visited.add(draw.style.id);
      recordPainting(session, draw.style.id, draw.newCycle);
    }
    assert.deepEqual(visited, new Set(['a', 'b', 'c']));
  }
  assert.equal(first([style(session.lastStyle)], session), null);
});

test('manual selections enter the history; failed selections do not mutate it', () => {
  const pool = ['a', 'b', 'c'].map((id) => style(id));
  const session = start();
  recordPainting(session, 'b');
  recordPainting(session, 'outside-pool');
  assert.equal(first(pool, session).style.id, 'a');
  assert.equal(first(pool, session).style.id, 'a');
  assert.deepEqual(session.usedStyles, new Set(['b', 'outside-pool']));
  recordPainting(session, 'a');
  assert.equal(first(pool, session).style.id, 'c');
});
