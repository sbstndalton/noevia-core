'use strict';
// Rust port track R4: rag.cjs searchProject asks the paired front's native search (rust-retrieval.cjs) only when
// NOEVIA_RUST_RETRIEVAL says so: on, the front's answer unless it defers; shadow, this process's answer with the
// front asked beside it; off, never. Synthetic QA ids and text only; the front is a stub.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

delete process.env.RAG_DIR;
for (const k of ['EMBEDDING_BASE_URL', 'EMBEDDING_MODEL', 'EMBED_MODEL', 'EMBEDDING_PROFILE', 'EMBEDDING_NEXT_MODEL', 'EMBEDDING_NEXT_BASE_URL', 'EMBEDDING_NEXT_PROFILE', 'NOEVIA_FEATURE_RAG_RERANK', 'RERANK_BASE_URL', 'NOEVIA_RUST_RETRIEVAL']) delete process.env[k];
const { createEmbeddingConfig } = require('./embedding-config.cjs');
const retrieval = require('./rust-retrieval.cjs');

let depsOk = true;
try { require('better-sqlite3'); require('sqlite-vec'); } catch { depsOk = false; }
const dbTest = depsOk ? test : test.skip;

const USER = '44444444-4444-4444-8444-444444444444';
const TOKEN = 'qa-store-secret-0123456789abcdef0123';
const SECTION = 'alpha bravo charlie delta. '.repeat(120);

const OTHER = '55555555-5555-4555-8555-555555555555';
function freshRag(dir, active = () => true) {
  delete require.cache[require.resolve('./rag.cjs')];
  const rag = require('./rag.cjs');
  const config = createEmbeddingConfig({ env: { EMBEDDING_BASE_URL: 'http://127.0.0.1:9', EMBEDDING_MODEL: 'qa-embed', EMBEDDING_PROFILE: 'embeddinggemma-2' }, stateFile: path.join(dir, 'embedding-config.json') });
  rag.init({ dataDir: dir, inferenceUrl: 'http://engine.invalid', embeddingConfig: config,
    userDataDirFn: (id) => path.join(dir, 'users', id), listUserIds: () => [USER, OTHER], userActive: (u) => active(u) });
  // Every text gets the same 4-wide vector: every chunk scores 1. `rag.embeds` counts the requests.
  rag.embeds = 0;
  rag._test.setRagFetch(async (_url, init) => { rag.embeds += 1; return new Response(JSON.stringify({ data: JSON.parse(init.body).input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }), { status: 200 }); });
  return rag;
}

test('modes: off and unset never build a client; an unknown value is refused with a log line; a missing secret too', () => {
  const lines = [];
  const log = (l) => lines.push(l);
  assert.equal(retrieval.createClient({ env: {}, port: 9, token: TOKEN, log }), null);
  assert.equal(retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: ' off ' }, port: 9, token: TOKEN, log }), null);
  assert.equal(lines.length, 0);
  assert.equal(retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: '1' }, port: 9, token: TOKEN, log }), null);
  assert.equal(retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on' }, port: 9, token: 'short', log }), null);
  assert.equal(retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on' }, port: 0, token: TOKEN, log }), null);
  assert.equal(lines.length, 3);
  assert.equal(retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'shadow' }, port: 9, token: TOKEN, log }).mode, 'shadow');
  // Case does not count, as in the front.
  assert.equal(retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: ' On ' }, port: 9, token: TOKEN, log }).mode, 'on');
  assert.equal(retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'OFF' }, port: 9, token: TOKEN, log }), null);
  assert.equal(lines.length, 3);
});

test('a front that does not answer in time is a deferral; a refusal is logged once per status', async () => {
  const lines = [];
  const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const slow = retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on' }, port: 9, token: TOKEN, fetchImpl: hang, deadlineMs: 30, log: (l) => lines.push(l) });
  // AbortSignal.timeout does not keep the event loop alive by itself.
  const alive = setTimeout(() => {}, 5000);
  try { assert.equal(await slow.ask('qa-proj', 'q', USER, {}), null); } finally { clearTimeout(alive); }
  const refusing = retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on' }, port: 9, token: TOKEN, fetchImpl: async () => new Response('{}', { status: 404 }), log: (l) => lines.push(l) });
  for (let i = 0; i < 3; i++) assert.equal(await refusing.ask('qa-proj', 'q', USER, {}), null);
  assert.deepEqual(lines, ['[rag] the front refused the native search (HTTP 404); this process searches.']);
});

test('the request goes to the loopback store listener with the secret; only a well-formed hits answer counts', async () => {
  const seen = [];
  let answer = { status: 200, body: { hits: [{ file: 'qa-a.md', body: 'qa text', score: 0.5 }] } };
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(answer.body), { status: answer.status }); };
  const client = retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on' }, port: 4567, token: TOKEN, fetchImpl });
  assert.deepEqual(await client.ask('qa-proj', 'qa question', USER, { 'qa-a.md': null }), [{ file: 'qa-a.md', body: 'qa text', score: 0.5 }]);
  assert.equal(seen[0].url, 'http://127.0.0.1:4567/v1/retrieval/search');
  assert.equal(seen[0].init.redirect, 'error');
  assert.equal(seen[0].init.headers['x-noevia-store-token'], TOKEN);
  assert.deepEqual(JSON.parse(seen[0].init.body), { user: USER, projectId: 'qa-proj', query: 'qa question', versions: { 'qa-a.md': null } });
  for (const [status, body] of [[200, { defer: 'reranker on' }], [404, { error: 'Not found' }], [401, {}], [200, { hits: [{ file: 'a', body: 'b', score: 'x' }] }], [200, { hits: [{ file: 'a', score: 1 }] }], [200, null]]) {
    answer = { status, body };
    assert.equal(await client.ask('qa-proj', 'q', USER, {}), null, JSON.stringify(body));
  }
  const failing = retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on' }, port: 4567, token: TOKEN, fetchImpl: async () => { throw new Error('refused'); } });
  assert.equal(await failing.ask('qa-proj', 'q', USER, {}), null);
});

test('the shadow line compares counts and the first differing hit, no text', () => {
  const a = { file: 'qa-a.md', body: 'x', score: 1 }, b = { file: 'qa-b.md', body: 'y', score: 0.5 };
  assert.equal(retrieval.compare([a, b], [a, b]), 'match (2 hits)');
  assert.equal(retrieval.compare([a, b], [b, a]), 'differs (node 2 hits, native 2 hits, first difference at 0)');
  assert.equal(retrieval.compare([a], [a, b]), 'differs (node 1 hits, native 2 hits, first difference at 1)');
  assert.equal(retrieval.compare([a], [{ ...a, score: 0.999 }]), 'differs (node 1 hits, native 1 hits, first difference at 0)');
});

dbTest('on: the front answers and this process does not search; a deferral falls back to this process', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r4-native-'));
  const rag = freshRag(dir);
  await rag.indexProjectFile('qa-proj', 'qa-long.md', SECTION, USER);
  const local = await rag.searchProject('qa-proj', 'alpha', USER);
  assert.ok(local.length > 0 && local.every((h) => h.file === 'qa-long.md'));
  const asked = [];
  const front = [{ file: 'qa-front.md', body: 'qa front text', score: 0.9 }];
  rag.configureNativeSearch({ mode: 'on', ask: async (...a) => { asked.push(a); return front; } });
  const before = rag.embeds;
  assert.deepEqual(await rag.searchProject('qa-proj', 'alpha', USER), front);
  assert.equal(rag.embeds, before, 'this process embedded nothing');
  assert.deepEqual([...asked[0].slice(0, 3), { ...asked[0][3] }], ['qa-proj', 'alpha', USER, {}]); // wantedVersions has no prototype (#2886)
  rag.configureNativeSearch({ mode: 'on', ask: async () => null });
  assert.deepEqual(await rag.searchProject('qa-proj', 'alpha', USER), local);
  assert.equal(rag.embeds, before + 1, 'a deferral searches here');
  // A project the front deleted (its outbox tombstone) and a removed account: no hits, nothing asked.
  asked.length = 0;
  rag.configureNativeSearch({ mode: 'on', ask: async (...a) => { asked.push(a); return front; } });
  rag.setLifecycleGuard({ generation: () => 0, deletedSince: (p) => p === 'qa-proj' });
  assert.deepEqual(await rag.searchProject('qa-proj', 'alpha', USER), []);
  rag.setLifecycleGuard(null);
  assert.equal(asked.length, 0);
  // No index file: nothing is asked and nothing is created (#1776).
  asked.length = 0;
  rag.configureNativeSearch({ mode: 'on', ask: async (...a) => { asked.push(a); return front; } });
  assert.deepEqual(await rag.searchProject('qa-proj-none', 'alpha', USER), []);
  assert.equal(asked.length, 0);
  rag.configureNativeSearch(null);
});

dbTest('on: a removed account is not asked; the shared index (no account) is this process\'s', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r4-removed-'));
  let active = true;
  const rag = freshRag(dir, () => active);
  await rag.indexProjectFile('qa-proj', 'qa-long.md', SECTION, USER);
  await rag.indexProjectFile('qa-shared', 'qa-long.md', SECTION, null);
  const asked = [];
  rag.configureNativeSearch({ mode: 'on', ask: async (...a) => { asked.push(a); return [{ file: 'x', body: 'y', score: 1 }]; } });
  try {
    active = false;
    assert.deepEqual(await rag.searchProject('qa-proj', 'alpha', USER), []);
    active = true;
    const shared = await rag.searchProject('qa-shared', 'alpha', null);
    assert.ok(shared.length > 0 && shared.every((h) => h.file === 'qa-long.md'));
    assert.equal(asked.length, 0);
  } finally { rag.configureNativeSearch(null); }
});

dbTest('shadow: this process answers, the front is asked with the wanted versions of the project\'s files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r4-shadow-'));
  const rag = freshRag(dir);
  await rag.indexProjectFile('qa-proj', 'qa-long.md', SECTION, USER);
  await rag.indexProjectFile('qa-other', 'qa-long.md', SECTION, USER);
  const local = await rag.searchProject('qa-proj', 'alpha', USER);
  const asked = [];
  const lines = [];
  const warn = console.warn;
  console.warn = (l) => lines.push(String(l));
  try {
    rag.configureNativeSearch({ mode: 'shadow', ask: async (...a) => { asked.push(a); return []; } });
    const hits = await rag.searchProject('qa-proj', 'alpha', USER);
    assert.deepEqual(hits, local, 'shadow returns this process\'s hits');
    await new Promise((r) => setImmediate(r));
    assert.equal(asked.length, 1);
    assert.deepEqual({ ...asked[0][3] }, {}, 'nothing is pending for this project'); // a null-prototype map (#2886)
    assert.ok(lines.some((l) => l === `[rag] native search shadow: differs (node ${local.length} hits, native 0 hits, first difference at 0)`), lines.join('\n'));
    rag.configureNativeSearch({ mode: 'shadow', ask: async () => null });
    await rag.searchProject('qa-proj', 'alpha', USER);
    await new Promise((r) => setImmediate(r));
    assert.ok(lines.includes('[rag] native search shadow: native deferred'));
    // A front that never answers does not hold the answer back.
    rag.configureNativeSearch({ mode: 'shadow', ask: () => new Promise(() => {}) });
    const started = Date.now();
    assert.deepEqual(await rag.searchProject('qa-proj', 'alpha', USER), local);
    assert.ok(Date.now() - started < 2000);
  } finally { console.warn = warn; rag.configureNativeSearch(null); }
});

dbTest('the wanted versions are this account\'s and this project\'s only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r4-versions-'));
  const rag = freshRag(dir);
  await rag.indexProjectFile('qa-proj', 'qa-long.md', SECTION, USER);
  // A re-index this process has requested but not run yet: the file's wanted version is the new text's.
  let release;
  const gate = new Promise((r) => { release = r; });
  rag._test.setRagFetch(async (_url, init) => { await gate; return new Response(JSON.stringify({ data: JSON.parse(init.body).input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }), { status: 200 }); });
  const pending = rag.indexProjectFile('qa-proj', 'qa-long.md', SECTION + ' foxtrot.', USER);
  const other = rag.indexProjectFile('qa-other', 'qa-x.md', SECTION + ' golf.', USER);
  // The same project id and file name of another account: not this account's wanted version.
  const otherAccount = rag.indexProjectFile('qa-proj', 'qa-long.md', SECTION + ' hotel.', OTHER);
  const asked = [];
  rag.configureNativeSearch({ mode: 'on', ask: async (...a) => { asked.push(a); return []; } });
  try {
    await rag.searchProject('qa-proj', 'alpha', USER);
    const want = require('node:crypto').createHash('sha256').update(SECTION + ' foxtrot.').digest('hex');
    assert.deepEqual({ ...asked[0][3] }, { 'qa-long.md': want }); // a null-prototype map (#2886)
  } finally {
    release();
    await Promise.all([pending, other, otherAccount]);
    rag.configureNativeSearch(null);
  }
});

test('image search: the request says images; only a well-formed {text, images, indexed} counts', async () => {
  const seen = [];
  const good = {
    text: [{ file: 'qa-a.md', body: 'qa text', score: 0.5 }],
    images: [{ file: 'qa-fig.png', kind: 'image', meta: { source: 'qa-fig.png' }, label: 'qa figure', hash: 'img:' + 'a'.repeat(64), score: 0.9 }],
    indexed: [{ file: 'qa-fig.png', kind: 'image', meta: { source: 'qa-fig.png' } }],
  };
  let answer = good;
  const client = retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on' }, port: 4567, token: TOKEN, fetchImpl: async (url, init) => { seen.push(JSON.parse(init.body)); return new Response(JSON.stringify(answer), { status: 200 }); } });
  assert.deepEqual(await client.askImages('qa-proj', 'qa q', USER, {}), good);
  assert.equal(seen[0].images, true);
  for (const bad of [{ hits: [] }, { ...good, images: [{ ...good.images[0], kind: 'text' }] }, { ...good, images: [{ ...good.images[0], meta: 'x' }] }, { ...good, indexed: null }, { ...good, text: [{ file: 1 }] }, { defer: 'reranker on' }]) {
    answer = bad;
    assert.equal(await client.askImages('qa-proj', 'qa q', USER, {}), null, JSON.stringify(bad));
  }
  assert.equal(retrieval.compareImages(good, good), 'text match (1 hits); images match (1/1); indexed match (1/1)');
  assert.equal(retrieval.compareImages(good, { ...good, images: [] }), 'text match (1 hits); images differ (1/0); indexed match (1/1)');
});

dbTest('image search: on answers from the front, a deferral searches here, shadow answers here', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r4-images-'));
  const rag = freshRag(dir);
  await rag.indexProjectFile('qa-proj', 'qa-long.md', SECTION, USER);
  const local = await rag.searchProjectWithImages('qa-proj', 'alpha', USER);
  assert.ok(local.text.length > 0);
  const front = { text: [{ file: 'qa-front.md', body: 'qa', score: 1 }], images: [], indexed: [] };
  const asked = [];
  rag.configureNativeSearch({ mode: 'on', ask: async () => null, askImages: async (...a) => { asked.push(a); return front; } });
  try {
    const before = rag.embeds;
    assert.deepEqual(await rag.searchProjectWithImages('qa-proj', 'alpha', USER), front);
    assert.equal(rag.embeds, before);
    assert.deepEqual([...asked[0].slice(0, 3), { ...asked[0][3] }], ['qa-proj', 'alpha', USER, {}]); // wantedVersions has no prototype (#2886)
    rag.configureNativeSearch({ mode: 'on', ask: async () => null, askImages: async () => null });
    assert.deepEqual(await rag.searchProjectWithImages('qa-proj', 'alpha', USER), local);
    const lines = [];
    const warn = console.warn;
    console.warn = (l) => lines.push(String(l));
    try {
      rag.configureNativeSearch({ mode: 'shadow', ask: async () => null, askImages: async () => front });
      assert.deepEqual(await rag.searchProjectWithImages('qa-proj', 'alpha', USER), local);
      await new Promise((r) => setImmediate(r));
      assert.ok(lines.some((l) => l.startsWith('[rag] native image search shadow: text differs')), lines.join('\n'));
    } finally { console.warn = warn; }
    // A project the front deleted: nothing asked, nothing found.
    asked.length = 0;
    rag.configureNativeSearch({ mode: 'on', ask: async () => null, askImages: async (...a) => { asked.push(a); return front; } });
    rag.setLifecycleGuard({ generation: () => 0, deletedSince: () => true });
    assert.deepEqual(await rag.searchProjectWithImages('qa-proj', 'alpha', USER), { text: [], images: [], indexed: [] });
    assert.equal(asked.length, 0);
  } finally { rag.setLifecycleGuard(null); rag.configureNativeSearch(null); }
});

// Council p19: rag.cjs filesContext through the front's native filesContext (POST /v1/retrieval/files-context).
const small = (name, content) => ({ name, content });

test('files context answers: only a well-formed {text, placed, injected} counts; a placed entry is its injected object', () => {
  const file = { file: 'qa-a.md', body: 'zebra', kind: 'file' };
  const excerpt = { file: 'qa-b.md', body: 'walrus', score: 0.5, kind: 'excerpt' };
  const got = retrieval.filesContextOf({ text: 'T', placed: [excerpt], injected: [excerpt, file] });
  assert.deepEqual(got, { text: 'T', placed: [excerpt], injected: [excerpt, file] });
  assert.equal(got.placed[0], got.injected[0], 'one object in both lists, as rag.cjs pushes it');
  for (const bad of [null, { defer: 'off' }, { threw: true }, { text: null }, { text: 'T' }, { text: 'T', placed: [], injected: {} },
    { text: 'T', placed: [], injected: [{ file: 'a', body: 'b', kind: 'excerpt' }] },
    { text: 'T', placed: [], injected: [{ file: 'a', body: 'b', score: 1, kind: 'file' }] },
    { text: 'T', placed: [file], injected: [] },
    { text: 'T', placed: [], injected: [], images: null },
    { text: 'T', placed: [], injected: [], images: { hits: [{ file: 'a', kind: 'image', meta: {}, label: null, hash: 'h', score: 1 }], indexed: [] } },
    { text: 'T', placed: [], injected: [], images: { hits: [], indexed: [{ file: 'a', kind: 'text', meta: {} }] } }]) {
    assert.equal(retrieval.filesContextOf(bad), null, JSON.stringify(bad));
  }
  const image = { file: 'qa-a.png', kind: 'image', meta: { source: 'qa-a.png' }, label: 'qa', hash: 'h1', score: 0.5, extra: 1 };
  assert.deepEqual(retrieval.filesContextOf({ text: 'T', placed: [], injected: [], images: { hits: [image], indexed: [{ file: 'qa-a.png', kind: 'image', meta: [] }] } }).images,
    { hits: [{ file: 'qa-a.png', kind: 'image', meta: { source: 'qa-a.png' }, label: 'qa', hash: 'h1', score: 0.5 }], indexed: [{ file: 'qa-a.png', kind: 'image', meta: [] }] });
  assert.equal('images' in retrieval.filesContextOf({ text: 'T', placed: [], injected: [] }), false);
});

test('the files context request: plain records with their content read, the accessor flag, hits trimmed, null past the cap', () => {
  const ref = 'a'.repeat(64);
  const external = { name: 'qa-ext.md', textRef: ref, chars: 5 };
  Object.defineProperty(external, 'content', { enumerable: true, configurable: true, get: () => 'qa ex' });
  Object.defineProperty(external, 'toJSON', { enumerable: false, value: () => ({ name: 'qa-ext.md', textRef: ref, chars: 5 }) });
  const text = retrieval.filesContextRequest({ projectId: 'qa-proj', files: [small('qa-a.md', 'zebra'), external], query: 'q', userId: USER, attached: true, versions: { 'qa-a.md': null } });
  assert.deepEqual(JSON.parse(text), {
    user: USER, projectId: 'qa-proj', query: 'q',
    files: [{ name: 'qa-a.md', content: 'zebra' }, { name: 'qa-ext.md', textRef: ref, chars: 5, content: 'qa ex' }],
    external: [false, true], attached: true, images: false, versions: { 'qa-a.md': null },
  });
  const withHits = JSON.parse(retrieval.filesContextRequest({ projectId: 'p', files: [small('a', 'b')], query: 'q', userId: null, images: true, hits: [{ file: 'a', body: 'b', score: 1, kind: 'excerpt' }] }));
  assert.equal(withHits.user, null);
  assert.equal(withHits.images, false, 'compose only never asks the image half');
  assert.equal(JSON.parse(retrieval.filesContextRequest({ projectId: 'p', files: [small('a', 'b')], query: 'q', images: true })).images, true);
  assert.deepEqual(withHits.hits, [{ file: 'a', body: 'b', score: 1 }]);
  const throwing = { name: 'qa-gone.md' };
  Object.defineProperty(throwing, 'content', { enumerable: true, get: () => { throw new Error('gone'); } });
  for (const args of [{ projectId: 1, files: [small('a', 'b')], query: 'q' }, { projectId: 'p', files: [small('a', 'b')], query: null },
    { projectId: 'p', files: [], query: 'q' }, { projectId: 'p', files: [null], query: 'q' }, { projectId: 'p', files: [['a']], query: 'q' },
    { projectId: 'p', files: [throwing], query: 'q' },
    { projectId: 'p', files: [small('big', 'x'.repeat(retrieval.FILES_CONTEXT_MAX_BYTES))], query: 'q' }]) {
    // A static label: JSON.stringify(args) would run the throwing getter.
    assert.equal(retrieval.filesContextRequest(args), null, Object.keys(args).join(','));
  }
});

test('the files context shadow line names what differs, with counts and no text', () => {
  const e = { file: 'qa-a.md', body: 'x', kind: 'file' };
  assert.equal(retrieval.compareFilesContext({ text: 'T', placed: [], injected: [e] }, { text: 'T', placed: [], injected: [e] }), 'match (1 injected, 0 placed)');
  assert.equal(retrieval.compareFilesContext({ text: 'T', placed: [e], injected: [e] }, { text: 'TT', placed: [], injected: [e] }),
    'differs: text (node 1 chars, native 2 chars), placed (1/0)');
});

test('askFilesContext posts the request text to the files-context route; refusals are logged once per route and status', async () => {
  const seen = [];
  const lines = [];
  let answer = { status: 200, body: { text: 'T', placed: [], injected: [] } };
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(answer.body), { status: answer.status }); };
  const client = retrieval.createClient({ env: { NOEVIA_RUST_RETRIEVAL: 'on', NOEVIA_RUST_FILES_CONTEXT: 'on' }, port: 4567, token: TOKEN, fetchImpl, log: (l) => lines.push(l) });
  assert.equal(client.filesContext, 'on');
  const request = retrieval.filesContextRequest({ projectId: 'qa-proj', files: [small('qa-a.md', 'zebra')], query: 'q', userId: USER });
  assert.deepEqual(await client.askFilesContext(request), { text: 'T', placed: [], injected: [] });
  assert.equal(seen[0].url, 'http://127.0.0.1:4567/v1/retrieval/files-context');
  assert.equal(seen[0].init.body, request);
  assert.equal(seen[0].init.headers['x-noevia-store-token'], TOKEN);
  assert.equal(await client.askFilesContext(null), null);
  assert.equal(seen.length, 1, 'no request is sent for a request the builder refused');
  answer = { status: 404, body: {} };
  for (let i = 0; i < 3; i++) assert.equal(await client.askFilesContext(request), null);
  assert.equal(seen.length, 2, 'a front without the route (404) is asked once, not again (noevia#2844)');
  for (let i = 0; i < 2; i++) assert.equal(await client.ask('qa-proj', 'q', USER, {}), null);
  assert.equal(seen.length, 4, 'the search route is asked every time, as before');
  assert.deepEqual(lines, [
    '[rag] the front refused the native files context (HTTP 404); this process composes it.',
    '[rag] the front refused the native search (HTTP 404); this process searches.',
  ]);
});

dbTest('filesContext: on, the front composes, onImages then onSources get its halves; a deferral or no account stay here', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-p19-files-'));
  const rag = freshRag(dir);
  const files = [small('qa-a.md', 'zebra note'), small('qa-b.md', 'walrus note')];
  let placedLocal = null;
  const local = await rag.filesContext('qa-proj', files, 'what is in qa-a.md?', USER, (p, i) => { placedLocal = { p, i }; });
  assert.equal(typeof local, 'string');
  assert.equal(placedLocal.i.length, 2);
  assert.equal(placedLocal.p.length, 1);
  const entry = { file: 'qa-front.md', body: 'qa', kind: 'file' };
  const asked = [];
  const front = { text: 'QA FRONT', placed: [entry], injected: [entry] };
  rag.configureNativeSearch({ mode: 'on', filesContext: 'on', ask: async () => null, askFilesContext: async (r) => { asked.push(JSON.parse(r)); return front; } });
  try {
    let got = null;
    assert.equal(await rag.filesContext('qa-proj', files, 'what is in qa-a.md?', USER, (p, i) => { got = { p, i }; }, { attached: true }), 'QA FRONT');
    assert.deepEqual(got, { p: [entry], i: [entry] });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].user, USER);
    assert.equal(asked[0].attached, true);
    assert.deepEqual(asked[0].versions, {});
    assert.equal('hits' in asked[0], false, 'on: the front searches itself');
    // No account (the shared index), no files: never asked.
    assert.equal(await rag.filesContext('qa-proj', files, 'q', null, null), await (async () => { rag.configureNativeSearch(null); return rag.filesContext('qa-proj', files, 'q', null, null); })());
    const image = { file: 'qa-a.md', kind: 'image', meta: { figure: 1 }, label: 'qa label', hash: 'qa-hash', score: 0.25 };
    const frontImages = { ...front, images: { hits: [image], indexed: [{ file: 'qa-a.md', kind: 'image', meta: { figure: 1 } }] } };
    rag.configureNativeSearch({ mode: 'on', filesContext: 'on', ask: async () => null, askFilesContext: async (r) => { asked.push(JSON.parse(r)); return frontImages; } });
    assert.equal(await rag.filesContext('qa-proj', [], 'q', USER, null), null);
    assert.equal(asked.length, 1);
    // A multimodal turn: images asked, onImages before onSources, with the front's image half.
    const calls = [];
    assert.equal(await rag.filesContext('qa-proj', files, 'q', USER, () => calls.push('sources'), { images: true, onImages: (found) => calls.push(found) }), 'QA FRONT');
    assert.equal(asked[1].images, true);
    assert.deepEqual(calls, [frontImages.images, 'sources']);
    // The front answered no image half (no index can run there): onImages is not called, as rag.cjs does not.
    calls.length = 0;
    rag.configureNativeSearch({ mode: 'on', filesContext: 'on', ask: async () => null, askFilesContext: async () => front });
    assert.equal(await rag.filesContext('qa-proj', files, 'q', USER, () => calls.push('sources'), { images: true, onImages: (found) => calls.push(found) }), 'QA FRONT');
    assert.deepEqual(calls, ['sources']);
    // A deferral (null) is this process's own answer, byte for byte.
    rag.configureNativeSearch({ mode: 'on', filesContext: 'on', ask: async () => null, askFilesContext: async () => null });
    assert.equal(await rag.filesContext('qa-proj', files, 'what is in qa-a.md?', USER, null), local);
  } finally { rag.configureNativeSearch(null); }
});

dbTest('filesContext shadow: this process answers; the front composes over the excerpts placed here; one line, no text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-p19-files-shadow-'));
  const rag = freshRag(dir);
  const files = [small('qa-a.md', 'zebra note')];
  const local = await rag.filesContext('qa-proj', files, 'q', USER, null);
  const lines = [];
  const warn = console.warn;
  console.warn = (l) => lines.push(String(l));
  const asked = [];
  try {
    const entry = { file: 'qa-a.md', body: 'zebra note', kind: 'file' };
    rag.configureNativeSearch({ mode: 'shadow', filesContext: 'shadow', ask: async () => null, askFilesContext: async (r) => { asked.push(JSON.parse(r)); return { text: local, placed: [], injected: [entry] }; } });
    let reported = null;
    assert.equal(await rag.filesContext('qa-proj', files, 'q', USER, (p, i) => { reported = { p, i }; }), local);
    assert.deepEqual(reported, { p: [], i: [entry] });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(asked[0].hits, [], 'compose only, over this process\'s (no) excerpts');
    assert.deepEqual(lines.filter((l) => l.includes('files context')), ['[rag] native files context shadow: match (1 injected, 0 placed)']);
    lines.length = 0;
    rag.configureNativeSearch({ mode: 'shadow', filesContext: 'shadow', ask: async () => null, askFilesContext: async () => null });
    assert.equal(await rag.filesContext('qa-proj', files, 'q', USER, null), local);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(lines.filter((l) => l.includes('files context')), ['[rag] native files context shadow: native deferred']);
  } finally { console.warn = warn; rag.configureNativeSearch(null); }
});

// noevia#2844: the files-context hand-over has its own switch. With only NOEVIA_RUST_RETRIEVAL set (production's
// state when this landed) nothing about rag.filesContext changes: no request, no log line, the same text and lists.
test('NOEVIA_RUST_FILES_CONTEXT: unset, off and unknown are off; it never goes further than the retrieval switch', () => {
  const m = (r, f) => retrieval.filesContextMode({ NOEVIA_RUST_RETRIEVAL: r, NOEVIA_RUST_FILES_CONTEXT: f });
  for (const r of [undefined, '', 'off', 'shadow', 'on']) for (const f of [undefined, '', 'off', ' OFF ']) assert.equal(m(r, f), 'off', `${r}/${f}`);
  for (const f of ['shadow', 'on', ' On ']) { assert.equal(m(undefined, f), 'off'); assert.equal(m('off', f), 'off'); assert.equal(m('nonsense', f), 'off'); }
  assert.equal(m('on', 'on'), 'on');
  assert.equal(m('on', ' Shadow '), 'shadow');
  assert.equal(m('shadow', 'on'), 'shadow');
  assert.equal(m('shadow', 'shadow'), 'shadow');
  for (const f of ['1', 'true', 'yes', 'native']) assert.equal(m('on', f), null, f);
  const lines = [];
  const make = (env) => retrieval.createClient({ env, port: 4567, token: TOKEN, fetchImpl: async () => { throw new Error('not asked'); }, log: (l) => lines.push(l) });
  for (const f of [undefined, '', 'off']) {
    const client = make({ NOEVIA_RUST_RETRIEVAL: 'on', NOEVIA_RUST_FILES_CONTEXT: f });
    assert.deepEqual(Object.keys(client).sort(), ['ask', 'askImages', 'mode'], 'the client of today, nothing added');
  }
  assert.deepEqual(lines, []);
  assert.deepEqual(Object.keys(make({ NOEVIA_RUST_RETRIEVAL: 'on', NOEVIA_RUST_FILES_CONTEXT: '1' })).sort(), ['ask', 'askImages', 'mode']);
  assert.deepEqual(lines, ['[rag] NOEVIA_RUST_FILES_CONTEXT must be off, shadow or on; the native files context stays off.']);
  assert.equal(make({ NOEVIA_RUST_FILES_CONTEXT: 'on' }), null, 'without the retrieval switch there is no client at all');
  assert.equal(make({ NOEVIA_RUST_RETRIEVAL: 'shadow', NOEVIA_RUST_FILES_CONTEXT: 'on' }).filesContext, 'shadow');
});

dbTest('filesContext with only NOEVIA_RUST_RETRIEVAL on or shadow: the front is never asked and nothing is logged (noevia#2844)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-2844-files-'));
  const rag = freshRag(dir);
  const files = [small('qa-a.md', 'zebra note'), small('qa-b.md', 'walrus note')];
  let want = null;
  const local = await rag.filesContext('qa-proj', files, 'what is in qa-a.md?', USER, (p, i) => { want = { p, i }; });
  const lines = [];
  const warn = console.warn;
  console.warn = (l) => lines.push(String(l));
  let asked = 0;
  const front = { text: 'QA FRONT', placed: [], injected: [] };
  try {
    for (const mode of ['on', 'shadow']) {
      // What createClient builds without the files-context switch, and a client that carries the function anyway.
      for (const client of [
        { mode, ask: async () => null, askImages: async () => null },
        { mode, ask: async () => null, askFilesContext: async () => { asked += 1; return front; } },
        { mode, filesContext: 'off', ask: async () => null, askFilesContext: async () => { asked += 1; return front; } },
      ]) {
        rag.configureNativeSearch(client);
        let got = null;
        assert.equal(await rag.filesContext('qa-proj', files, 'what is in qa-a.md?', USER, (p, i) => { got = { p, i }; }), local);
        assert.deepEqual(got, want);
        await new Promise((r) => setImmediate(r));
      }
    }
    assert.equal(asked, 0);
    assert.deepEqual(lines.filter((l) => l.includes('files context')), []);
  } finally { console.warn = warn; rag.configureNativeSearch(null); }
});
