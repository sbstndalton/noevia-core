'use strict';
// #742 under NOEVIA_RUST_CHAT_BRAIN=1: the facts the Rust front's brain builder reads from this process. Synthetic
// QA data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { FACTS_PATH, DECISIONS_PATH, selected, createBrainFactsBridge } = require('./rust-chat-brain-facts.cjs');

const SECRET = 'synthetic-store-secret-0123456789abcdef';
const ON = { NOEVIA_RUST_CHAT_BRAIN: '1' };
const json = (res, status, body) => { res.status = status; res.body = body; };
const request = (url, { method = 'POST', body, headers = { 'x-noevia-store-token': SECRET }, remote = '127.0.0.1' } = {}) => {
  const { Readable } = require('node:stream');
  const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
  Object.assign(req, { url, method, headers, socket: { remoteAddress: remote } });
  return req;
};
const readJson = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); return JSON.parse(Buffer.concat(chunks).toString('utf8')); };

function bridge(over = {}, env = ON) {
  const calls = [];
  const handle = createBrainFactsBridge({
    secret: SECRET, json, readJson, env, log: (m) => calls.push(['log', m]),
    enabled: (user) => { calls.push(['enabled', user]); return over.enabled ?? true; },
    builderEnabled: () => over.builderEnabled ?? true,
    model: () => over.model ?? 'qa-reasoner',
    loadedModel: () => over.loadedModel ?? 'qa-answer',
    keep: async () => { if (over.keepThrows) throw Error('qa keep failed'); return over.keep ?? ['qa-reasoner']; },
    loadRefusal: 'loadRefusal' in over ? over.loadRefusal : async (m) => { calls.push(['loadRefusal', m]); return false; },
    engine: () => ('engine' in over ? over.engine : { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'qa-key', capabilities: { jsonSchemaParam: true } }),
    headers: (row, extra) => { const h = { 'Content-Type': 'application/json', ...extra }; if (row.apiKey && row.apiKey !== 'local') h.Authorization = `Bearer ${row.apiKey}`; return h; },
    jsonSchema: (row) => row?.capabilities?.jsonSchemaParam === true,
    record: (entry) => { if (over.recordThrows) throw Error('disk full'); calls.push(['record', entry]); },
  });
  return { calls, call: async (req) => { const res = {}; const handled = await handle(req, res); return { handled, ...res }; } };
}

test('the switch is exactly 1', () => {
  assert.equal(selected({ NOEVIA_RUST_CHAT_BRAIN: '1' }), true);
  for (const v of [undefined, '', '0', 'true', ' 1']) assert.equal(selected({ NOEVIA_RUST_CHAT_BRAIN: v }), false);
});

test('other paths are not handled; off, untrusted or not POST is an unknown path', async () => {
  const { call } = bridge();
  assert.equal((await call(request('/internal/chat-mirror/brain'))).handled, false);
  const off = bridge({}, {});
  for (const path of [FACTS_PATH, DECISIONS_PATH]) {
    assert.deepEqual(await off.call(request(path, { body: { user: 'u1', chatId: 'c1', phase: 'build' } })), { handled: true, status: 404, body: { error: 'Not found' } });
    assert.equal((await call(request(path, { headers: {} }))).status, 404);
    assert.equal((await call(request(path, { remote: '10.0.0.9' }))).status, 404);
    assert.equal((await call(request(path, { method: 'GET' }))).status, 404);
  }
});

test('the build phase reads the gate and every builder fact', async () => {
  const { calls, call } = bridge();
  const r = await call(request(`${FACTS_PATH}?x=1`, { body: { user: 'u1', chatId: 'c1', phase: 'build' } }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, {
    enabled: true,
    builder: {
      enabled: true, model: 'qa-reasoner', loadedModel: 'qa-answer', keep: ['qa-reasoner'], loadRefusal: false,
      engine: { baseUrl: 'http://127.0.0.1:9/v1', jsonSchemaParam: true, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer qa-key' } },
    },
  });
  assert.deepEqual(calls, [['enabled', 'u1'], ['loadRefusal', 'qa-reasoner']]);
});

test('the recheck phase reads the gate only', async () => {
  const { calls, call } = bridge({ enabled: false });
  const r = await call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'recheck' } }));
  assert.deepEqual([r.status, r.body], [200, { enabled: false }]);
  assert.deepEqual(calls, [['enabled', 'u1']]);
});

test('a keep-list throw, no guard, a guard throw, no reasoner and no engine row', async () => {
  let r = await bridge({ keepThrows: true }).call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'build' } }));
  assert.equal(r.body.builder.keepError, 'qa keep failed');
  assert.equal('keep' in r.body.builder, false);
  r = await bridge({ loadRefusal: null }).call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'build' } }));
  assert.equal(r.body.builder.loadRefusal, null);
  r = await bridge({ loadRefusal: async () => { throw Error('x'); } }).call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'build' } }));
  assert.equal(r.body.builder.loadRefusal, true, 'a throw refuses');
  r = await bridge({ model: '  ' }).call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'build' } }));
  assert.deepEqual([r.body.builder.model, r.body.builder.loadRefusal], ['  ', false]);
  r = await bridge({ engine: null, loadedModel: '' }).call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'build' } }));
  assert.deepEqual([r.body.builder.engine, r.body.builder.loadedModel], [null, null]);
  r = await bridge({ engine: { baseUrl: 'http://127.0.0.1:9', apiKey: 'local' } }).call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'build' } }));
  assert.deepEqual(r.body.builder.engine, { baseUrl: 'http://127.0.0.1:9', jsonSchemaParam: false, headers: { 'Content-Type': 'application/json' } });
});

test('bad requests and a throwing gate', async () => {
  const { call } = bridge();
  for (const body of [{}, { user: '' }, { user: 'u1' }, { user: 'u1', chatId: '' }, { user: 'u1', chatId: 'c1' }, { user: 'u1', chatId: 'c1', phase: 'x' }, { user: 'x'.repeat(1025), chatId: 'c1', phase: 'build' }]) {
    assert.equal((await call(request(FACTS_PATH, { body }))).status, 400, JSON.stringify(body).slice(0, 60));
  }
  const thrower = createBrainFactsBridge({ secret: SECRET, json, readJson, env: ON, log: () => {},
    enabled: () => { throw Object.assign(Error('context'), { code: 'FEATURE_RUNTIME_CONTEXT_UNAVAILABLE' }); } });
  const res = {};
  await thrower(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'recheck' } }), res);
  assert.deepEqual([res.status, res.body], [500, { error: 'facts failed' }]);
});

test('decision lines are recorded one by one; a failing write never fails the call', async () => {
  const { calls, call } = bridge();
  const lines = [{ event: 'brain.built', ms: 5 }, null, [1], 'x', { event: 'brain.fallback', reason: 'budget', ms: 1 }];
  const r = await call(request(DECISIONS_PATH, { body: { lines } }));
  assert.deepEqual([r.status, r.body], [200, { recorded: 2 }]);
  assert.deepEqual(calls.filter((c) => c[0] === 'record').map((c) => c[1].event), ['brain.built', 'brain.fallback']);
  assert.deepEqual((await bridge({ recordThrows: true }).call(request(DECISIONS_PATH, { body: { lines: [{ event: 'brain.built' }] } }))).body, { recorded: 0 });
  assert.equal((await call(request(DECISIONS_PATH, { body: { lines: 'x' } }))).status, 400);
  assert.equal((await call(request(DECISIONS_PATH, { body: { lines: Array(65).fill({}) } }))).status, 400);
});

test('facts the front names native are left out; unknown names are ignored; a bad list is refused', async () => {
  let engineReads = 0;
  const { call } = bridge({ get engine() { engineReads += 1; return { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'qa-key' }; } });
  const build = (native) => call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'build', native } }));
  let r = await build(['engine']);
  assert.equal(r.status, 200);
  assert.equal('engine' in r.body.builder, false, 'the front answers the engine row itself');
  assert.equal(engineReads, 0, 'and getProvider is not read');
  assert.deepEqual([r.body.builder.model, r.body.builder.loadedModel, r.body.builder.loadRefusal], ['qa-reasoner', 'qa-answer', false]);
  r = await build(['engine', 'qa-later-fact']);
  assert.equal('engine' in r.body.builder, false);
  r = await build(['qa-later-fact']);
  assert.equal(r.body.builder.engine.baseUrl, 'http://127.0.0.1:9/v1', 'an unknown name changes nothing');
  r = await build([]);
  assert.equal(r.body.builder.engine.baseUrl, 'http://127.0.0.1:9/v1');
  // The re-check has no builder facts either way.
  r = await call(request(FACTS_PATH, { body: { user: 'u1', chatId: 'c1', phase: 'recheck', native: ['engine'] } }));
  assert.deepEqual(r.body, { enabled: true });
  for (const native of ['engine', { engine: true }, [1], [null], Array(17).fill('engine')]) {
    assert.equal((await build(native)).status, 400, JSON.stringify(native).slice(0, 40));
  }
});

test('noevia#2899: the default row is read without a request workspace (index.cjs wiring)', () => {
  // index.cjs cannot be loaded in a unit test; its wiring is checked as text: both brain paths read the default
  // row through the registry over [DEFAULT_PROVIDER_ROW], never through the workspace-bound getProvider.
  const text = require('node:fs').readFileSync(require('node:path').join(__dirname, 'index.cjs'), 'utf8');
  assert.match(text, /const defaultProviderRegistry = require\('\.\/providers\.cjs'\)\.createProviderRegistry\(\{ PROVIDERS: \[DEFAULT_PROVIDER_ROW\], DEFAULT_PROVIDER_ID \}\);/);
  assert.match(text, /createWorkspaceStore\(DATA_DIR, DEFAULT_PROVIDER_ROW, secretStore,/);
  assert.match(text, /engine: \(\) => defaultProviderRegistry\.getProvider\(DEFAULT_PROVIDER_ID\), headers: providerHeaders,/);
  // And the registry answers the default row, with its capabilities, from a list that holds only it.
  const { createProviderRegistry } = require('./providers.cjs');
  const row = { id: 'default', label: 'Local inference', baseUrl: 'http://127.0.0.1:9', apiKey: 'qa-key', shared: true, capabilities: { jsonSchemaParam: true } };
  const { getProvider, providerHeaders } = createProviderRegistry({ PROVIDERS: [row], DEFAULT_PROVIDER_ID: 'default' });
  assert.deepEqual(getProvider('default'), { ...row, capabilities: { jsonSchemaParam: true } });
  assert.deepEqual(providerHeaders(getProvider('default'), {}), { 'Content-Type': 'application/json', Authorization: 'Bearer qa-key' });
});
