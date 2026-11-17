'use strict';
// noevia#2518: the version filter of searchProject runs after the SQL LIMIT (pool x 4), so a file whose delete or
// re-index has not finished can fill the whole window with chunks the filter then drops, and the search answers
// fewer hits than it has, or none. NOEVIA_SEARCH_VERSIONS_IN_SQL=1 moves the filter into the SQL. The oracle is the
// same search after the pending delete has finished: the fixed answer while it is pending must be exactly that.
// Synthetic QA data only.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

for (const k of Object.keys(process.env)) if (/^(RERANK_|RAG_|NOEVIA_FEATURE_RAG|EMBEDDING_|EMBED_|NOEVIA_SEARCH_VERSIONS)/.test(k)) delete process.env[k];

let depsOk = true;
try { require('better-sqlite3'); require('sqlite-vec'); } catch { depsOk = false; }
const dbTest = depsOk ? test : test.skip;

const USER = 'qa-user-2518';
const PROJECT = 'qa-proj-2518';
const VOCAB = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'];
const DIM = 9;
// A bag of the vocabulary words plus a per-text offset (the F2-F6 recorder's vectors).
function vectorFor(text) {
  const v = new Array(DIM).fill(0);
  for (const w of String(text).toLowerCase().match(/[a-z]+/g) || []) {
    const i = VOCAB.indexOf(w);
    if (i >= 0 && i < DIM - 1) v[i] += 1;
  }
  v[DIM - 1] += crypto.createHash('sha256').update(String(text)).digest()[0] / 2550;
  return v.map((x) => Math.fround(x));
}
function prose(sentences, seed, bias = null, biasEvery = 0) {
  const out = [];
  for (let s = 0; s < sentences; s++) {
    const n = 8 + ((s * 5 + seed) % 7);
    const ws = [];
    for (let i = 0; i < n; i++) ws.push(bias && biasEvery && (i + s) % biasEvery === 0 ? bias : VOCAB[(i * 3 + s * 7 + seed) % VOCAB.length]);
    out.push(ws.join(' ') + '.');
    if (s % 6 === 5) out.push('\n\n');
  }
  return out.join(' ').replace(/ \n\n /g, '\n\n');
}

function freshRag(dir, active) {
  delete require.cache[require.resolve('./rag.cjs')];
  const rag = require('./rag.cjs');
  rag._test.setRagFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    const data = body.input.map((t, index) => ({ index, embedding: vectorFor(t) }));
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const target = { model: 'qa-embed-2518', profile: 'embeddinggemma-2', baseUrl: 'http://127.0.0.1:9' };
  rag.init({
    dataDir: dir,
    inferenceUrl: 'http://127.0.0.1:9/v1',
    userDataDirFn: (u) => path.join(dir, 'users', u),
    userActive: (u) => active() && u === USER,
    embeddingConfig: { active: () => ({ ...target }) },
  });
  return rag;
}

// rag.cjs reads the switch once, when it loads (noevia#2891); `rag._test.latchVersionSwitch` is that read again.
async function withSwitch(rag, value, fn) {
  rag._test.latchVersionSwitch(value === undefined ? {} : { NOEVIA_SEARCH_VERSIONS_IN_SQL: value });
  try { return await fn(); } finally { rag._test.latchVersionSwitch({}); }
}

dbTest('#2518: a pending delete whose chunks fill the window hides every current hit unless the filter is in the SQL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-rag-2518-'));
  let active = true;
  const rag = freshRag(dir, () => active);
  const warn = console.warn;
  console.warn = () => {}; // the delete below fails on purpose (inactive account) and logs it
  try {
    // The F2-F6 S2 texts: many strong 'hotel' chunks in qa-stale.md, a few weaker ones elsewhere.
    const stale = Array.from({ length: 9 }, (_, k) => prose(60, k * 13 + 3, 'hotel', 2) + ' ' + VOCAB[k % 8] + ' qa marker ' + k + '.').join('\n\n');
    for (const [file, text] of [['qa-stale.md', stale], ['qa-fresh.md', prose(50, 6, 'hotel', 4)], ['qa-other.md', prose(60, 1)]]) {
      const r = await rag.indexProjectFile(PROJECT, file, text, USER);
      assert.notEqual(r?.ok, false, `indexing ${file}`);
    }
    const before = await withSwitch(rag, undefined, () => rag.searchProject(PROJECT, 'hotel', USER));
    assert.ok(before.length > 0 && before.every((h) => h.file === 'qa-stale.md'), 'qa-stale.md holds the strongest chunks');
    // A delete that cannot open the index (the account is briefly inactive): the rows stay, the null version stays.
    active = false;
    rag.deleteProjectFile(PROJECT, 'qa-stale.md', USER);
    active = true;
    assert.deepEqual(rag.wantedVersions(PROJECT, USER), Object.assign(Object.create(null), { 'qa-stale.md': null }));

    const today = await withSwitch(rag, undefined, () => rag.searchProject(PROJECT, 'hotel', USER));
    assert.deepEqual(today, [], 'the bug: 24 stale rows fill the window, the filter leaves nothing');
    for (const other of ['', '0', 'true', 'on', ' 1', '1 ']) {
      assert.deepEqual(await withSwitch(rag, other, () => rag.searchProject(PROJECT, 'hotel', USER)), [], `switch ${JSON.stringify(other)} is off`);
    }
    const fixed = await withSwitch(rag, '1', () => rag.searchProject(PROJECT, 'hotel', USER));
    assert.ok(fixed.length > 0 && fixed.length <= 6, 'current hits come back');
    assert.ok(fixed.every((h) => h.file !== 'qa-stale.md'), 'no chunk of the pending delete');
    assert.ok(fixed.some((h) => h.file === 'qa-fresh.md'));
    const withImages = await withSwitch(rag, '1', () => rag.searchProjectWithImages(PROJECT, 'hotel', USER));
    assert.deepEqual(withImages.text, fixed, 'the text half of the images search takes the same cut');

    // The oracle: finish the delete; the plain search over the index without the file is the fixed answer.
    rag.deleteProjectFile(PROJECT, 'qa-stale.md', USER);
    assert.deepEqual({ ...rag.wantedVersions(PROJECT, USER) }, {});
    const after = await withSwitch(rag, undefined, () => rag.searchProject(PROJECT, 'hotel', USER));
    assert.deepEqual(fixed, after);
    // Nothing pending: the switch changes nothing.
    assert.deepEqual(await withSwitch(rag, '1', () => rag.searchProject(PROJECT, 'hotel', USER)), after);
  } finally {
    console.warn = warn;
  }
});

dbTest('#2518: file names that need JSON escapes match as names in the SQL filter', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-rag-2518-names-'));
  let active = true;
  const rag = freshRag(dir, () => active);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const odd = 'qa-"odd"\\ü $.x.md';
    for (const [file, text] of [[odd, prose(60, 2, 'echo', 2)], ['__proto__', prose(60, 5, 'echo', 3)], ['qa-plain.md', prose(60, 7, 'echo', 4)]]) {
      assert.ok(text.length > 2400, `${file} is indexed, not injected whole (DIRECT_INJECT_MAX)`);
      await rag.indexProjectFile(PROJECT, file, text, USER);
    }
    active = false;
    rag.deleteProjectFile(PROJECT, odd, USER);
    rag.deleteProjectFile(PROJECT, '__proto__', USER);
    active = true;
    const pending = rag.wantedVersions(PROJECT, USER);
    // The two pending deletes are the null ones (a file still tracked for another reason has its version).
    assert.deepEqual(Object.keys(pending).filter((k) => pending[k] === null).sort(), [odd, '__proto__'].sort());
    const fixed = await withSwitch(rag, '1', () => rag.searchProject(PROJECT, 'echo', USER));
    assert.ok(fixed.length > 0 && fixed.every((h) => h.file === 'qa-plain.md'), JSON.stringify(fixed.map((h) => h.file)));
    const today = await withSwitch(rag, undefined, () => rag.searchProject(PROJECT, 'echo', USER));
    assert.ok(today.every((h) => h.file === 'qa-plain.md'), 'the filter after the LIMIT agrees on which files are current');
  } finally {
    console.warn = warn;
  }
});

// noevia#2891: the front reads the switch once at its start; so does this process, when rag.cjs loads. A value
// that appears in (or leaves) process.env later changes nothing, so the two processes cannot drift apart mid-life.
dbTest('#2891: the switch is read once, when rag.cjs loads; a later change of the environment does nothing', async () => {
  // The texts of the first test: qa-stale.md holds the strongest 'hotel' chunks and fills the window.
  const stale = Array.from({ length: 9 }, (_, k) => prose(60, k * 13 + 3, 'hotel', 2) + ' ' + VOCAB[k % 8] + ' qa marker ' + k + '.').join('\n\n');
  const texts = { 'qa-stale.md': stale, 'qa-fresh.md': prose(50, 6, 'hotel', 4), 'qa-other.md': prose(60, 1) };
  const run = async (atLoad, later) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-rag-2891-'));
    let active = true;
    if (atLoad === undefined) delete process.env.NOEVIA_SEARCH_VERSIONS_IN_SQL; else process.env.NOEVIA_SEARCH_VERSIONS_IN_SQL = atLoad;
    try {
      const rag = freshRag(dir, () => active);
      for (const [file, text] of Object.entries(texts)) await rag.indexProjectFile(PROJECT, file, text, USER);
      active = false;
      rag.deleteProjectFile(PROJECT, 'qa-stale.md', USER);
      active = true;
      if (later === undefined) delete process.env.NOEVIA_SEARCH_VERSIONS_IN_SQL; else process.env.NOEVIA_SEARCH_VERSIONS_IN_SQL = later;
      return (await rag.searchProject(PROJECT, 'hotel', USER)).map((h) => h.file);
    } finally { delete process.env.NOEVIA_SEARCH_VERSIONS_IN_SQL; }
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const unset = await run(undefined, undefined);
    const set = await run('1', '1');
    assert.deepEqual(unset, [], 'the #2518 case: the stale file fills the window');
    assert.ok(set.length > 0 && set.every((f) => f !== 'qa-stale.md'), JSON.stringify(set));
    assert.deepEqual(await run(undefined, '1'), unset, 'set after the load: still the filter after the LIMIT');
    assert.deepEqual(await run('1', undefined), set, 'removed after the load: still the filter in the SQL');
    assert.deepEqual(await run('1', '0'), set);
  } finally { console.warn = warn; }
});
