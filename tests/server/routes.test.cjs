'use strict';
// #359, #432: the server (server/spa-routes.cjs) serves index.html for every address the web client can be opened at, and the web
// client's entry mapper (noevia-web src/v2/lib/entry-routes.ts, which replaced the classic src/routes.ts) lands each of those addresses on a
// v2 screen. The path <-> place mapping, return-to validation and history rules of the classic client are gone with it; noevia-web's own
// tests/client/v2-entry-routes.test.cjs cover the mapper itself (the removal plan's table, junk and hostile paths, the hash commands).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWebModule } = require('./web-src.cjs');
const { isClientRoute } = require('../../server/spa-routes.cjs');

const { entryAction } = loadWebModule('v2/lib/entry-routes.ts');

// The canonical address of every place the classic client wrote into the address bar: old links, bookmarks and reloads must still open the app.
const OLD_ADDRESSES = [
  '/', '/p/proj-1727000000000-ab12cd/new', '/c/c-1727000000000-x1y2z3', '/p/proj-1', '/p/proj-1/sources', '/p/proj-1/research', '/p/proj-1/code',
  '/p/proj-1/browser', '/projects', '/settings/appearance', '/settings/models', '/settings/status', '/customise/skills', '/customise/connectors',
  '/customise/plugins', '/models', '/models/Qwen3-30B-A3B-Q4_K_M.gguf', '/models/org%2Fmodel%3AQ4%20K', '/diary', '/archived', '/code',
  // Spaces, Coworkers and the native-app approval page (#2446, #555).
  '/spaces', '/spaces/space-1', '/spaces/space-1/page-1', '/coworkers', '/coworkers/specialist-1', '/device',
];
// Alternative spellings classic accepted, so an older link still loads.
const OLD_SPELLINGS = ['/chat', '/settings', '/settings/general', '/customise', '/customize/skills', '/customise/mcp', '/plugins', '/p/proj-1/chats', '/c/abc/'];

test('the server serves index.html for every address the classic client wrote, and the v2 entry mapper accepts each one', () => {
  for (const p of [...OLD_ADDRESSES, ...OLD_SPELLINGS]) {
    assert.ok(isClientRoute(p), `server does not accept ${p}`);
    const action = entryAction({ pathname: p, search: '', hash: '' });
    assert.ok(['keep', 'device', 'replace'].includes(action.kind), `${p}: ${JSON.stringify(action)}`);
    // Whatever the mapper does, it stays on this site (a same-origin path, never another host).
    if (action.kind === 'replace') assert.match(action.url, /^\/(?!\/)/, `${p} -> ${action.url}`);
  }
});

test('#406: a truncated or stripped-id chat or project link is served the shell, and v2 reads it as the chat home', () => {
  for (const p of ['/c', '/c/', '/p', '/p/']) {
    assert.ok(isClientRoute(p), p);
    assert.equal(entryAction({ pathname: p, search: '', hash: '' }).url, '/', p);
  }
});

test('the server does not serve what is not an address of the app: API calls, build assets, hostile paths', () => {
  for (const p of ['/api/workspace', '/api/auth/session', '/assets/index.js', '//evil.example/c/abc', '/\\evil.example', '/nope', '/c/a/b', `/${'a'.repeat(800)}`]) {
    assert.equal(isClientRoute(p), false, p);
  }
});
