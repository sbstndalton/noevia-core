'use strict';
// Council p6: the client of the paired front's native index writes (rust-index-writes.cjs), built only when
// NOEVIA_RUST_INDEX_WRITES says so. Nothing in rag.cjs calls it yet. Synthetic QA ids and text only; the front is a
// fetch stub.
const test = require('node:test');
const assert = require('node:assert/strict');
const writes = require('./rust-index-writes.cjs');

const TOKEN = 'qa-store-secret-0123456789abcdef0123';
const USER = '44444444-4444-4444-8444-444444444444';

function stub(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const { status = 200, body } = typeof answer === 'function' ? answer(url, init) : answer;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

test('modes: off and unset never build a client; an unknown value is refused with a log line; a missing secret too', () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(writes.createClient({ env: {}, port: 9, token: TOKEN, log }), null);
  assert.equal(writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: ' OFF ' }, port: 9, token: TOKEN, log }), null);
  assert.deepEqual(lines, []);
  assert.equal(writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: '1' }, port: 9, token: TOKEN, log }), null);
  assert.match(lines.pop(), /must be off, shadow or on/);
  assert.equal(writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'on' }, port: 9, token: 'short', log }), null);
  assert.match(lines.pop(), /not configured/);
  assert.equal(writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'on' }, port: 0, token: TOKEN, log }), null);
  assert.equal(writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'Shadow' }, port: 9, token: TOKEN, log }).mode, 'shadow');
  assert.equal(writes.mode({ NOEVIA_RUST_INDEX_WRITES: 'ON' }), 'on');
});

test('a write posts the route body to the loopback listener with the secret and answers the outcome', async () => {
  const outcome = { ok: true, stored: 3, embedded: 3 };
  const s = stub({ body: outcome });
  const client = writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'on' }, port: 19021, token: TOKEN, fetchImpl: s.fetchImpl, log: () => {} });
  const body = { projectId: 'qa-proj', fileName: 'qa.md', userId: USER, text: 'QA text' };
  assert.deepEqual(await client.write('file', body), outcome);
  assert.equal(s.calls.length, 1);
  const [{ url, init }] = s.calls;
  assert.equal(url, 'http://127.0.0.1:19021/v1/index/file');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['x-noevia-store-token'], TOKEN);
  assert.deepEqual(JSON.parse(init.body), body);
  // `{ ok: false, reason: 'deadline' }` is an outcome: this process must not write the file again.
  const late = stub({ body: { ok: false, reason: 'deadline' } });
  const c2 = writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'on' }, port: 19021, token: TOKEN, fetchImpl: late.fetchImpl, log: () => {} });
  assert.deepEqual(await c2.write('delete', { projectId: 'qa-proj', fileName: 'qa.md', userId: USER }), { ok: false, reason: 'deadline' });
});

test('a deferral, a refusal, a malformed answer, an unknown op or a dead front all mean this process writes', async () => {
  const lines = [];
  for (const answer of [
    { body: { defer: 'off' } },
    { body: { defer: 'shared index', ok: true } },
    { body: [] },
    { body: { ok: 'yes' } },
    { body: 'not json' },
    { status: 404, body: { error: 'not found' } },
    { status: 404, body: { error: 'not found' } },
    { status: 401, body: { error: 'unauthorized' } },
  ]) {
    const s = stub(answer);
    const client = writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'on' }, port: 9, token: TOKEN, fetchImpl: s.fetchImpl, log: (l) => lines.push(l) });
    assert.equal(await client.write('tail', { projectId: 'qa-proj', fileName: 'qa.md', userId: USER, headText: 'h', tail: [] }), null, JSON.stringify(answer));
  }
  // Logged once per status and client (each loop turn builds a new client).
  assert.equal(lines.filter((l) => /HTTP 404/.test(l)).length, 2);
  assert.equal(lines.filter((l) => /HTTP 401/.test(l)).length, 1);
  const s = stub({ body: { ok: true } });
  const client = writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'on' }, port: 9, token: TOKEN, fetchImpl: s.fetchImpl, log: () => {} });
  assert.equal(await client.write('drop-everything', {}), null);
  assert.equal(s.calls.length, 0);
  const dead = writes.createClient({ env: { NOEVIA_RUST_INDEX_WRITES: 'on' }, port: 9, token: TOKEN, fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, log: () => {} });
  assert.equal(await dead.write('file', {}), null);
});

test('the client waits longer than the front route (600 s), so a running native write is never doubled here', () => {
  assert.ok(writes.DEADLINE_MS > 600000);
});

test('shadow comparison names the differing fields only, never text', () => {
  assert.equal(writes.compare({ ok: true, stored: 3, embedded: 3 }, { ok: true, stored: 3, embedded: 3 }), 'match');
  assert.equal(writes.compare({ ok: true, stored: 3, embedded: 3, direct: undefined }, { ok: true, stored: 3, embedded: 3, direct: null }), 'match');
  assert.equal(writes.compare({ ok: true, stored: 3, embedded: 3 }, { ok: true, stored: 4, embedded: 2, error: 'secret text' }), 'differs (stored, embedded)');
  assert.equal(writes.compare({ ok: false, reason: 'rag-unavailable' }, null), 'differs (ok, reason)');
});
