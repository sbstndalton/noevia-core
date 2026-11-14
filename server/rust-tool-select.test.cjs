'use strict';
// council p18-4: the pickers ask the Rust front only with NOEVIA_RUST_TOOL_SELECT=1, take only a well-formed
// 200, and otherwise pick themselves (rust-tool-select.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { frontOwnsSelect, withFrontToolSelect, withFrontSkillSelect } = require('./rust-tool-select.cjs');

const ON = { NOEVIA_RUST_TOOL_SELECT: '1' };
const quiet = { warn: () => {} };
function localTools() {
  const calls = [];
  return { calls, select: async (ids, message) => { calls.push([ids, message]); return { ids, routed: false, reason: 'local' }; } };
}
function client(reply) {
  const asked = [];
  const answer = async (op, payload) => { asked.push([op, payload]); if (reply instanceof Error) throw reply; return typeof reply === 'function' ? reply(op, payload) : reply; };
  return { asked, toolSelect: (p) => answer('tool', p), skillSelect: (p) => answer('skill', p) };
}

test('only the exact value 1 turns the switch on, and off returns the routers unchanged', () => {
  assert.equal(frontOwnsSelect(ON), true);
  for (const v of [undefined, '', '0', 'true', ' 1']) assert.equal(frontOwnsSelect({ NOEVIA_RUST_TOOL_SELECT: v }), false);
  const local = localTools();
  assert.equal(withFrontToolSelect(local, { client: client({}), env: {} }), local);
  assert.equal(withFrontSkillSelect(local, { client: client({}), env: {} }), local);
  // No client (or one without the operation): unchanged too.
  assert.equal(withFrontToolSelect(local, { client: null, env: ON }), local);
  assert.equal(withFrontToolSelect(local, { client: {}, env: ON }), local);
});

test("the front's selection is used as it came, with the message as a string", async () => {
  const local = localTools();
  const c = client({ status: 200, body: { ids: ['b'], routed: true, narrowed: true, reasons: { b: 'matched this task (0.90)' } } });
  const r = withFrontToolSelect(local, { client: c, env: ON, logger: quiet });
  assert.deepEqual(await r.select(['a', 'b'], 'find the file'), { ids: ['b'], routed: true, narrowed: true, reasons: { b: 'matched this task (0.90)' } });
  assert.deepEqual(c.asked, [['tool', { selected: ['a', 'b'], message: 'find the file' }]]);
  assert.equal(local.calls.length, 0);
  await r.select(['a', 'b'], null);
  assert.equal(c.asked[1][1].message, '');
});

test('anything but a well-formed 200 falls back to the local router, warning once', async () => {
  for (const reply of [
    { status: 404, body: { error: 'not found', status: 404 } },
    { status: 503, body: { error: 'unavailable', status: 503 } },
    { status: 200, body: null },
    { status: 200, body: { ids: 'b', routed: true } },
    { status: 200, body: { ids: [1], routed: true } },
    { status: 200, body: { ids: ['b'] } },
    // An id the selection did not hold: the front only narrows, so this is malformed.
    { status: 200, body: { ids: ['z'], routed: true, narrowed: true, reasons: {} } },
    Object.assign(new Error('busy'), { code: 'PROJECTS_BUSY' }),
  ]) {
    const local = localTools();
    const warnings = [];
    const r = withFrontToolSelect(local, { client: client(reply), env: ON, logger: { warn: (m) => warnings.push(m) } });
    assert.deepEqual(await r.select(['a', 'b'], 'x'), { ids: ['a', 'b'], routed: false, reason: 'local' });
    await r.select(['a', 'b'], 'y');
    assert.equal(local.calls.length, 2);
    assert.equal(warnings.length, 1, JSON.stringify(reply));
  }
});

test('a selection the front cannot read is picked locally without asking', async () => {
  const local = localTools();
  const c = client({ status: 200, body: { ids: [], routed: false, reason: 'off' } });
  const r = withFrontToolSelect(local, { client: c, env: ON, logger: quiet });
  await r.select(null, 'x');
  await r.select(['a', 2], 'x');
  assert.equal(c.asked.length, 0);
  assert.equal(local.calls.length, 2);
});

test("the front's skills come back as the caller's own objects", async () => {
  const skills = [null, { file: 'cal.md', name: 'cal', description: 'calendar', content: 'Use it.', extra: 1 }, { file: 'w.md', name: 'w', description: 'wiki', content: 'Search.' }];
  const local = { select: async () => ({ loaded: [], reason: 'local' }) };
  const c = client({ status: 200, body: { loaded: [{ file: 'cal.md', name: 'cal', description: 'calendar', content: 'Use it.', extra: 1 }], reason: 'matched', scores: [['cal.md', 0.9], ['w.md', 0.1]] } });
  const r = withFrontSkillSelect(local, { client: c, env: ON, logger: quiet });
  const out = await r.select(skills, 'what is on my calendar');
  assert.equal(out.loaded[0], skills[1]);
  assert.equal(out.reason, 'matched');
  assert.deepEqual(out.scores, [['cal.md', 0.9], ['w.md', 0.1]]);
  assert.deepEqual(c.asked[0][1], { skills, message: 'what is on my calendar' });
});

test('a skill the caller did not send, or any failure, is picked locally', async () => {
  const skills = [{ file: 'a.md', name: 'a', description: 'd', content: 'c' }];
  for (const reply of [
    { status: 200, body: { loaded: [{ file: 'other.md', name: 'o', content: 'c' }], reason: 'matched' } },
    { status: 200, body: { loaded: 'x', reason: 'matched' } },
    { status: 404, body: null },
    new Error('down'),
  ]) {
    let localCalls = 0;
    const local = { select: async () => { localCalls++; return { loaded: [], reason: 'local' }; } };
    const r = withFrontSkillSelect(local, { client: client(reply), env: ON, logger: quiet });
    assert.deepEqual(await r.select(skills, 'm'), { loaded: [], reason: 'local' });
    assert.equal(localCalls, 1, JSON.stringify(reply));
  }
});
