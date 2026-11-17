'use strict';
// Track R16 (R8 D19): the log-only count of what keeps chat turns from the front's native executor.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCounts, EVERY, INTERVAL_MS } = require('./chat-handoff-counts.cjs');

test('counts each turn by its first reason and every reason it had, and logs names and counts only', () => {
  const lines = [];
  const counts = createCounts({ log: (line) => lines.push(line), now: () => 0 });
  counts.note('native');
  counts.note('provenance', ['narrowed-tools', 'provenance']);
  counts.note('not-requested');
  counts.note('narrowed-tools');
  counts.note('aborted');
  assert.deepEqual(counts.snapshot(), { turns: 5, first: { native: 1, provenance: 1, 'not-requested': 1, 'narrowed-tools': 1, aborted: 1 },
    any: { provenance: 1, 'narrowed-tools': 2 } });
  assert.deepEqual(lines, ['[chat] native hand-off counts after 1 turns: first native=1; any none']);
});

test('logs after the first turn, every EVERY turns and at the first turn an hour after the last line', () => {
  const lines = [];
  let clock = 1000;
  const counts = createCounts({ log: (line) => lines.push(line), now: () => clock });
  for (let i = 0; i < EVERY; i++) counts.note('native');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], `[chat] native hand-off counts after ${EVERY} turns: first native=${EVERY}; any none`);
  clock += INTERVAL_MS - 1;
  counts.note('diary');
  assert.equal(lines.length, 2, 'not yet an hour');
  clock += 1;
  counts.note('images');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], `[chat] native hand-off counts after ${EVERY + 2} turns: first diary=1 images=1 native=${EVERY}; any diary=1 images=1`);
});

test('a name that is not a reason is counted as other, and a failing log never throws', () => {
  const lines = [];
  const counts = createCounts({ log: (line) => lines.push(line), now: () => 0 });
  counts.note('qa secret text', [42, 'Bad Name', 'x'.repeat(41), 'deleted']);
  assert.deepEqual(counts.snapshot(), { turns: 1, first: { other: 1 }, any: { other: 4, deleted: 1 } });
  assert.doesNotMatch(lines.join('\n'), /secret|Bad|xxx/);
  const broken = createCounts({ log: () => { throw Error('QA log down'); } });
  assert.doesNotThrow(() => broken.note('native', null));
  assert.equal(broken.snapshot().turns, 1);
});
