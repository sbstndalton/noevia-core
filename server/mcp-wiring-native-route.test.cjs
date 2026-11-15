'use strict';
// Council p26: with NOEVIA_RUST_MCP_ROUTE and NOEVIA_RUST_MCP_CALLS on, the Rust front also chooses the server
// (POST /v1/mcp/call-routed, noevia-rs mcp_route.rs). This process sends the scope's facts and the server the
// box named, sends the Nextcloud pass-through only when the front asks for it, rethrows a fixed caller's
// refusal, and routes itself again when the front says it does not route (404). Fakes only; no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createMcpWiring, createCredentialOriginCheck } = require('./mcp-wiring.cjs');

const SERVERS = [
  { id: 'nextcloud', url: 'http://nc.lan:8000/mcp', auth: 'nextcloud' },
  { id: 'open', url: 'http://open.lan:9/mcp', auth: 'none' },
  { id: 'search', url: 'http://search.lan:9/mcp', auth: 'none' },
];
const TOOLS = { nextcloud: ['nc_notes_search_notes'], open: ['open_tool', 'shared'], search: ['tavily_search', 'shared'] };

function snapshot() {
  const offers = [];
  for (const s of SERVERS) for (const name of TOOLS[s.id]) offers.push({ name, server: s.id, readOnly: null, tool: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {}, required: [] } } } });
  return { version: 1, incarnation: 'qa', generation: 1, enabled: true, error: null, discoveredAt: 1, failedAt: 0, remoteFailStreak: 0,
    servers: SERVERS.map((s) => ({ id: s.id, url: s.url, auth: s.auth, error: null, discoveredAt: 1, toolCount: TOOLS[s.id].length })), offers, boxes: [] };
}

async function build({ route = true, calls = true, answer = () => ({ status: 200, body: { text: 'routed qa text' } }), callsAnswer = () => ({ status: 200, body: { text: 'qa text', reduce: false } }) } = {}) {
  const scope = new AsyncLocalStorage();
  const routed = [];
  const native = [];
  const transport = [];
  const mcp = {
    resultToText: (r) => r.content.map((c) => c.text).join(''),
    async connect(url, headers) { transport.push({ url, headers }); return { session: {} }; },
    async callTool(url, _s, name) { return { content: [{ type: 'text', text: `node ran ${name}` }] }; },
    async disconnect() {},
  };
  const wiring = createMcpWiring({
    servers: SERVERS.map((s) => ({ ...s })), mcp,
    discovery: { discover: async () => snapshot() },
    directoryMcp: { asServers: () => [], boxFor: () => null, headersFor: () => ({}), signal: () => 's' },
    mcpOAuth: { connected: () => true, tokenFor: async () => null, session: async () => null },
    directoryUrlAllowed: async () => true,
    credentialOriginAllowed: createCredentialOriginCheck('https://cloud.example.test'),
    scope,
    storageFor: () => ({ kind: 'nextcloud', baseUrl: 'https://cloud.example.test', username: 'qa-user', secret: 'qa-pass' }),
    isWriteTool: (name) => name === 'nc_notes_create_note',
    internal: { mintToken: () => 'node-minted' }, internalKey: 'k',
    reduceToolResult: (text, { maxChars }) => ({ text: `[${maxChars}] ${text}`, reduced: false }),
    resultCap: 8000,
    logger: { log() {}, warn() {} },
    directoryCheckMs: 0,
    nativeCalls: { enabled: () => calls, async call(payload) { native.push(payload); return callsAnswer(payload); } },
    nativeRoute: { enabled: () => route, async call(payload, opts) { routed.push({ payload, signal: opts.signal }); return answer(payload); } },
  });
  await wiring.discoverMcpTools(true);
  const run = (store, name, serverId, args = { q: 'qa' }, signal) => scope.run(store, () => wiring.executeMcpToolCall(name, args, signal, serverId));
  const operator = (store, name) => scope.run(store, () => wiring.executeOperatorToolCall(name, { query: 'qa' }, undefined));
  return { routed, native, transport, run, operator };
}

const signedIn = (extra = {}) => ({ workspace: { userId: 'user-1' }, authn: { user: { id: 'user-1' } }, internalCallProject: { id: 'proj-1' }, internalEditTarget: null, ...extra });

test('the front is asked before any routing here, with the facts and the box server', async () => {
  const b = await build();
  assert.equal(await b.run(signedIn(), 'shared', 'search'), 'routed qa text');
  // A name two servers offer, with no server: the front decides (it refuses), nothing is routed here.
  assert.equal(await b.run(signedIn(), 'shared', undefined), 'routed qa text');
  assert.equal(await b.run(signedIn(), 'gone', null), 'routed qa text');
  assert.deepEqual(b.routed.map((r) => r.payload), [
    { name: 'shared', serverId: 'search', operator: false, arguments: { q: 'qa' }, user: 'user-1', workspaceUser: 'user-1', project: 'proj-1', editTarget: null, write: false },
    { name: 'shared', operator: false, arguments: { q: 'qa' }, user: 'user-1', workspaceUser: 'user-1', project: 'proj-1', editTarget: null, write: false },
    { name: 'gone', operator: false, arguments: { q: 'qa' }, user: 'user-1', workspaceUser: 'user-1', project: 'proj-1', editTarget: null, write: false },
  ]);
  assert.equal(b.native.length, 0);
  assert.equal(b.transport.length, 0);
  // No Nextcloud credential was sent on any of them.
  assert.ok(b.routed.every((r) => !('nextcloud' in r.payload)));
});

test('the Nextcloud pass-through goes only when the front asks for it', async () => {
  const answers = [{ status: 200, body: { nextcloud: 'needed', server: 'nextcloud' } }, { status: 200, body: { text: 'notes' } }];
  const b = await build({ answer: () => answers.shift() });
  assert.equal(await b.run(signedIn(), 'nc_notes_search_notes', undefined), 'notes');
  assert.equal(b.routed.length, 2);
  assert.equal('nextcloud' in b.routed[0].payload, false);
  assert.deepEqual(b.routed[1].payload.nextcloud, { Authorization: `Basic ${Buffer.from('qa-user:qa-pass').toString('base64')}`, 'X-Cowork-User-ID': 'user-1' });
  // No workspace: the pass-through is null, said explicitly.
  const again = [{ status: 200, body: { nextcloud: 'needed', server: 'nextcloud' } }, { status: 200, body: { text: 'needs nextcloud' } }];
  const c = await build({ answer: () => again.shift() });
  assert.equal(await c.run({ authn: { user: { id: 'user-1' } } }, 'nc_notes_search_notes', undefined), 'needs nextcloud');
  assert.equal(c.routed[1].payload.nextcloud, null);
});

test('a fixed caller is routed by the front and its refusal is thrown as core throws it', async () => {
  const b = await build({ answer: (p) => (p.name === 'tavily_search' ? { status: 200, body: { text: 'results' } } : { status: 200, body: { thrown: 'Web search is not configured on this server.' } }) });
  assert.equal(await b.operator(signedIn(), 'tavily_search'), 'results');
  assert.equal(b.routed[0].payload.operator, true);
  assert.equal('serverId' in b.routed[0].payload, false);
  await assert.rejects(b.operator(signedIn(), 'tavily_extract'), (err) => err.publicMessage === 'Web search is not configured on this server.');
});

test('a front that does not route (404) leaves routing here for a minute, through R5 calls', async () => {
  const b = await build({ answer: () => ({ status: 404, body: { error: 'not found' } }) });
  assert.equal(await b.run(signedIn(), 'open_tool', undefined), 'qa text');
  assert.equal(await b.run(signedIn(), 'open_tool', undefined), 'qa text');
  assert.equal(b.routed.length, 1, 'asked once, then not for a minute');
  assert.deepEqual(b.native.map((p) => p.server), ['open', 'open']);
});

test('refusals and failures keep R5 texts; switches off ask nothing', async () => {
  for (const [status, want] of [[400, 'refused before it ran'], [503, 'unavailable right now'], [500, 'did not report back']]) {
    const b = await build({ answer: () => ({ status, body: { error: 'x' } }) });
    const text = await b.run(signedIn(), 'open_tool', undefined);
    assert.ok(text.startsWith('ERROR calling open_tool: ') && text.includes(want), `${status}: ${text}`);
  }
  const refused = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const down = await build({ answer: () => { throw refused; } });
  assert.match(await down.run(signedIn(), 'open_tool', undefined), /unavailable right now/);
  for (const [route, calls] of [[false, true], [true, false], [false, false]]) {
    const b = await build({ route, calls });
    await b.run(signedIn(), 'open_tool', undefined);
    assert.equal(b.routed.length, 0, `route ${route} calls ${calls}`);
  }
});
