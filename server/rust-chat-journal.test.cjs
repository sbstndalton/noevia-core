'use strict';
// Track R16: the Diary extras preparation journals core holds for a handed-off turn (rust-chat-journal.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createJournals, MAX } = require('./rust-chat-journal.cjs');

const fakeJournal = () => {
  const seen = [];
  return { seen, event: (e) => seen.push(['event', e]), finish: () => seen.push(['finish']) };
};
const timers = () => {
  const armed = [];
  return { armed, setTimer: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; armed.push(t); return t; }, clearTimer: (t) => { t.cleared = true; } };
};

test('a held journal is fed in order for its own user only, then finished once', () => {
  const clock = timers();
  const journals = createJournals({ setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const j = fakeJournal();
  const handle = journals.hold(j, 'qa-user');
  assert.match(handle, /^[0-9a-f]{32}$/);
  assert.equal(journals.feed(handle, 'qa-other', [{ type: 'delta' }], true), false, 'another user');
  assert.equal(journals.feed('not-a-handle', 'qa-user', [], false), false);
  assert.equal(journals.feed(handle, 'qa-user', [{ type: 'delta', text: 'QA ' }, { type: 'status', text: 'QA' }], false), true);
  assert.equal(journals.feed(handle, 'qa-user', [{ type: 'done' }], true), true);
  assert.deepEqual(j.seen, [['event', { type: 'delta', text: 'QA ' }], ['event', { type: 'status', text: 'QA' }], ['event', { type: 'done' }], ['finish']]);
  assert.equal(journals.feed(handle, 'qa-user', [], true), false, 'finished');
  assert.equal(journals.size(), 0);
  assert.ok(clock.armed.every((t) => t.cleared), 'no idle timer is left armed');
});

test('a journal the front stops feeding is finished after the idle time; a released one is not finished here', () => {
  const clock = timers();
  const journals = createJournals({ idleMs: 1000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const idle = fakeJournal();
  const handle = journals.hold(idle, 'qa-user');
  assert.equal(clock.armed.length, 0, 'held for the turn: no idle clock before the hand-over');
  assert.equal(journals.handedOver('0123456789abcdef0123456789abcdef'), false);
  assert.equal(journals.handedOver(handle), true);
  journals.feed(handle, 'qa-user', [{ type: 'delta', text: 'x' }], false);
  const live = clock.armed.filter((t) => !t.cleared);
  assert.equal(live.length, 1, 'each feed re-arms the one timer');
  assert.equal(live[0].ms, 1000);
  live[0].fn();
  assert.deepEqual(idle.seen.at(-1), ['finish']);
  assert.equal(journals.feed(handle, 'qa-user', [], false), false, 'gone once idle');
  const kept = fakeJournal();
  const other = journals.hold(kept, 'qa-user');
  journals.release(other);
  assert.deepEqual(kept.seen, [], 'released: its finish is the caller\'s');
  assert.equal(journals.feed(other, 'qa-user', [], true), false);
  for (const t of clock.armed) if (!t.cleared) t.fn();
  assert.deepEqual(kept.seen, []);
});

test('room: at most MAX journals at once; a bad journal or user is not held', () => {
  const journals = createJournals({ max: 2, setTimer: () => null, clearTimer: () => {} });
  assert.equal(journals.hold({ event() {} }, 'qa-user'), null);
  assert.equal(journals.hold(fakeJournal(), ''), null);
  assert.equal(journals.hold(fakeJournal(), 'qa-user', () => 'not hex'), null);
  const minted = journals.hold(fakeJournal(), 'qa-user', () => '0123456789abcdef0123456789abcdef');
  assert.equal(minted, '0123456789abcdef0123456789abcdef');
  assert.equal(journals.hold(fakeJournal(), 'qa-user', () => minted), null, 'a handle in use');
  journals.release(minted);
  const a = journals.hold(fakeJournal(), 'qa-user');
  assert.ok(journals.room());
  journals.hold(fakeJournal(), 'qa-user');
  assert.equal(journals.room(), false);
  assert.equal(journals.hold(fakeJournal(), 'qa-user'), null);
  journals.feed(a, 'qa-user', [], true);
  assert.ok(journals.room());
  assert.equal(MAX, 64);
});

test('a journal whose event fails is still finished when the call finishes it', () => {
  const journals = createJournals({ setTimer: () => null, clearTimer: () => {} });
  const seen = [];
  const handle = journals.hold({ event: () => { throw Error('QA disk full'); }, finish: () => seen.push('finish') }, 'qa-user');
  assert.throws(() => journals.feed(handle, 'qa-user', [{ type: 'done' }], true), /QA disk full/);
  assert.deepEqual(seen, ['finish']);
  assert.equal(journals.size(), 0);
});
