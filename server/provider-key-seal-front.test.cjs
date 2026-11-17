'use strict';
// The seal-on-load migration done by the Rust front (noevia-rs provider_key_seal_host.rs, cargo
// feature and capability `rust-provider-key-seal`): with frontKeySeal (NOEVIA_RUST_PROVIDER_KEY_SEAL=1)
// the workspace asks the front to seal the file under its lock and never writes providers.json
// itself; a front without the op (404) leaves the migration as it was. Synthetic keys only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createWorkspaceStore } = require('./workspace.cjs');
const { createClient } = require('./project-store-client.cjs');
const { createStubStore } = require('../tests/server/project-store-stub.cjs');
const { createSecretStore } = require('./secrets.cjs');

const USER_B_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
const DEFAULT = { id: 'default', label: 'Default', baseUrl: 'http://localhost', apiKey: '' };
const TOKEN = 'synthetic-store-token-0123456789abcdef';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'noevia-front-key-seal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const secrets = createSecretStore(root);
  const inner = createStubStore(root);
  const file = path.join(root, 'users', USER_B_ID, 'providers.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ providers: [
    { id: 'plain', label: 'Plain', baseUrl: 'https://p.test/v1', apiKey: 'synthetic-plain-key', shared: false },
    { id: 'none', label: 'None', baseUrl: 'https://n.test/v1', apiKey: '', shared: false },
  ] }, null, 2));
  return { root, secrets, inner, file };
}

/** What the front's op does to the file (under its lock there): every plaintext key sealed. */
function frontSeal(f) {
  const doc = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  let sealed = 0;
  for (const row of doc.providers) if (row && typeof row.apiKey === 'string' && row.apiKey && !/^enc:v\d+:/.test(row.apiKey)) { row.apiKey = f.secrets.encrypt(row.apiKey); sealed++; }
  fs.writeFileSync(`${f.file}.tmp`, JSON.stringify({ providers: doc.providers }, null, 2));
  fs.renameSync(`${f.file}.tmp`, f.file);
  return { sealed };
}

test('with frontKeySeal the front seals the file and Node writes nothing through the store', async (t) => {
  const f = fixture(t);
  const calls = [];
  const projectStore = { ...f.inner, read: f.inner.read, write: f.inner.write, providersSealLegacy: async (user) => { calls.push(user); return frontSeal(f); } };
  const store = createWorkspaceStore(f.root, DEFAULT, f.secrets, { projectStore, frontKeySeal: true });
  const ws = store.get(USER_B_ID);
  assert.equal(ws.needsKeySeal(), true);
  assert.equal(ws.providers.find((p) => p.id === 'plain').apiKey, 'synthetic-plain-key', 'usable at once');
  await ws.sealLegacyProviders();
  assert.deepEqual(calls, [USER_B_ID]);
  assert.deepEqual(f.inner.writes, [], 'no write through the store');
  const rows = JSON.parse(fs.readFileSync(f.file, 'utf8')).providers;
  assert.match(rows[0].apiKey, /^enc:v1:/);
  assert.equal(f.secrets.decrypt(rows[0].apiKey), 'synthetic-plain-key');
  assert.equal(rows[1].apiKey, '');
  assert.equal(store.get(USER_B_ID).needsKeySeal(), false, 'the re-read sees the sealed file');
  assert.equal(store.get(USER_B_ID).providers.find((p) => p.id === 'plain').apiKey, 'synthetic-plain-key');
});

test('a front without the op (404) leaves the migration as it was: sealed through the store', async (t) => {
  const f = fixture(t);
  let asked = 0;
  const projectStore = { ...f.inner, read: f.inner.read, write: f.inner.write, providersSealLegacy: async () => {
    asked++;
    throw Object.assign(new Error('the Rust front has no provider key seal'), { code: 'SEAL_LEGACY_UNAVAILABLE' });
  } };
  const store = createWorkspaceStore(f.root, DEFAULT, f.secrets, { projectStore, frontKeySeal: true });
  await store.get(USER_B_ID).sealLegacyProviders();
  assert.equal(asked, 1);
  assert.deepEqual(f.inner.writes, ['providers.json']);
  assert.match(JSON.parse(fs.readFileSync(f.file, 'utf8')).providers[0].apiKey, /^enc:v1:/);
});

test('a failing front op is logged once, quiets the migration and never falls back to a Node write', async (t) => {
  const f = fixture(t);
  let asked = 0;
  const projectStore = { ...f.inner, read: f.inner.read, write: f.inner.write, providersSealLegacy: async () => {
    asked++;
    throw Object.assign(new Error('project store answered 503: busy'), { status: 500, code: 'PROJECT_STORE_FAILED' });
  } };
  const warned = [];
  t.mock.method(console, 'warn', (...args) => { warned.push(args.map(String).join(' ')); });
  const store = createWorkspaceStore(f.root, DEFAULT, f.secrets, { projectStore, frontKeySeal: true });
  const ws = store.get(USER_B_ID);
  await ws.sealLegacyProviders();
  await ws.sealLegacyProviders();
  assert.equal(asked, 1, 'quiet for half a minute after a failure');
  assert.deepEqual(f.inner.writes, []);
  const sealWarnings = warned.filter((w) => w.includes('could not seal legacy provider keys'));
  assert.equal(sealWarnings.length, 1);
  assert.ok(!warned.some((w) => w.includes('synthetic-plain-key')), 'never a key in the log');
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).providers[0].apiKey, 'synthetic-plain-key');
  assert.equal(ws.providers.find((p) => p.id === 'plain').apiKey, 'synthetic-plain-key', 'the workspace still works');
});

test('off by default: the op is never asked, even when the client has it', async (t) => {
  const f = fixture(t);
  let asked = 0;
  const projectStore = { ...f.inner, read: f.inner.read, write: f.inner.write, providersSealLegacy: async () => { asked++; return { sealed: 0 }; } };
  const store = createWorkspaceStore(f.root, DEFAULT, f.secrets, { projectStore });
  await store.get(USER_B_ID).sealLegacyProviders();
  assert.equal(asked, 0);
  assert.deepEqual(f.inner.writes, ['providers.json']);
});

test('the client reads the op\'s answers as the front writes them', async () => {
  const seen = [];
  const answer = (status, body) => async (url, init) => {
    seen.push({ url, init });
    return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  const client = (fetchImpl) => createClient({ port: 5999, token: TOKEN, fetchImpl });

  assert.deepEqual(await client(answer(200, { ok: true, sealed: 2 })).providersSealLegacy(USER_B_ID), { sealed: 2 });
  assert.equal(seen[0].url, 'http://127.0.0.1:5999/v1/providers/seal-legacy');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers['x-noevia-store-token'], TOKEN);
  assert.deepEqual(JSON.parse(seen[0].init.body), { user: USER_B_ID });
  assert.deepEqual(await client(answer(200, { ok: true, sealed: 0 })).providersSealLegacy(USER_B_ID), { sealed: 0 });

  await assert.rejects(client(answer(404, { error: 'not found' })).providersSealLegacy(USER_B_ID), { code: 'SEAL_LEGACY_UNAVAILABLE' });
  await assert.rejects(client(answer(410, { error: 'account removed' })).providersSealLegacy(USER_B_ID), { status: 410 });
  for (const [status, body] of [
    [503, { error: 'credential store unavailable' }],
    [503, { error: 'busy' }],
    [500, { error: 'seal_failed' }],
    [400, { error: 'invalid user' }],
    [200, { ok: true, sealed: -1 }],
    [200, { ok: true, sealed: 1.5 }],
    [200, { ok: true }],
    [200, { sealed: 1 }],
    [200, undefined],
  ]) {
    await assert.rejects(client(answer(status, body)).providersSealLegacy(USER_B_ID), { code: 'PROJECT_STORE_FAILED' }, `${status} ${JSON.stringify(body)}`);
  }
});

test('#2814 item 2: without secrets the migration reads and writes nothing, on any request', async (t) => {
  const f = fixture(t);
  let reads = 0, asked = 0;
  const projectStore = { ...f.inner, read: async (...a) => { reads++; return f.inner.read(...a); }, write: f.inner.write,
    providersSealLegacy: async () => { asked++; return { sealed: 0 }; } };
  for (const frontKeySeal of [false, true]) {
    const store = createWorkspaceStore(f.root, DEFAULT, null, { projectStore, frontKeySeal });
    for (let i = 0; i < 3; i++) await store.get(USER_B_ID).sealLegacyProviders();
  }
  assert.deepEqual([reads, asked], [0, 0]);
  assert.deepEqual(f.inner.writes, []);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).providers[0].apiKey, 'synthetic-plain-key');
});
