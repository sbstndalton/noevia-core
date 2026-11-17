'use strict';
// sbstndalton/noevia#2751 (track S1): on a space address (…/dav/spaces/<id>) the server's WebDAV layer
// ignores If-None-Match: * on PUT and If-Match on DELETE, so a create-only write and a discard check
// first there; every other address sends the single conditional request. A synthetic server plays
// that dialect (raw quotes in getetag, or numeric references) at a space address and at its legacy
// files address. Synthetic names only.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { checksFirst, writeFile, discardWritten, fileVersion } = require('./storage-client.cjs');

const SPACE = '/dav/spaces/qa-storage$qa-space';
const LEGACY = '/remote.php/dav/files/qa';

function startDav(t, { numeric = false } = {}) {
  const files = new Map();
  const seen = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    const raw = req.url.replace(/%24/g, '$');
    const home = raw.startsWith(SPACE + '/') ? SPACE : raw.startsWith(LEGACY + '/') ? LEGACY : null;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (!home) { res.writeHead(404); return res.end(); }
      const p = decodeURIComponent(raw.slice(home.length + 1)).replace(/\/+$/, '');
      seen.push({ method: req.method, path: p, ifMatch: req.headers['if-match'], ifNoneMatch: req.headers['if-none-match'] });
      const f = files.get(p);
      if (req.method === 'PROPFIND') {
        if (!f) { res.writeHead(404); return res.end(); }
        const etag = numeric ? f.etag.replace(/"/g, '&#34;') : f.etag;
        res.writeHead(207);
        return res.end(`<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:response><d:href>${home}/${p}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>${etag}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      }
      if (req.method === 'PUT') {
        // If-Match is honoured; If-None-Match is not (it overwrites).
        if (req.headers['if-match'] && (!f || f.etag !== req.headers['if-match'])) { res.writeHead(412); return res.end(); }
        n += 1;
        const etag = `"qa${n}"`;
        files.set(p, { body, etag });
        res.writeHead(f ? 204 : 201, { ETag: etag, 'OC-ETag': etag });
        return res.end();
      }
      if (req.method === 'DELETE') {
        // If-Match is ignored.
        if (!f) { res.writeHead(404); return res.end(); }
        files.delete(p);
        res.writeHead(204); return res.end();
      }
      res.writeHead(405); res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise((r) => server.close(r)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const conn = (path) => ({ kind: 'webdav', baseUrl: origin + path, username: 'qa', secret: 'qa-token' });
    resolve({ space: conn(SPACE), legacy: conn(LEGACY), files, seen });
  }));
}

test('only a DAV connection at a space address checks first', () => {
  assert.equal(checksFirst({ kind: 'webdav', baseUrl: 'https://c.test/dav/spaces/a$b' }), true);
  assert.equal(checksFirst({ kind: 'nextcloud', baseUrl: 'https://c.test/cloud/dav/spaces/a$b/x' }), true);
  assert.equal(checksFirst({ kind: 'webdav', baseUrl: 'https://c.test/remote.php/dav/files/qa' }), false);
  assert.equal(checksFirst({ kind: 's3', baseUrl: 'https://c.test/dav/spaces/a$b' }), false);
  assert.equal(checksFirst({ kind: 'webdav', baseUrl: 'not a url' }), false);
});

test('a space address: a create-only write over an existing file is refused before any PUT', async (t) => {
  const { space, files, seen } = await startDav(t);
  const w = await writeFile(space, 'qa.md', Buffer.from('QA one'), { ifNoneMatch: '*' });
  assert.equal(w.created, true);
  assert.deepEqual(seen.map((r) => r.method), ['PROPFIND', 'PUT']);
  seen.length = 0;
  await assert.rejects(() => writeFile(space, 'qa.md', Buffer.from('QA two'), { ifNoneMatch: '*' }), (e) => e.status === 409 && e.code === 'changed');
  assert.deepEqual(seen.map((r) => r.method), ['PROPFIND']);
  assert.equal(files.get('qa.md').body, 'QA one');
  // A replace and an unconditional write send one PUT, as everywhere.
  seen.length = 0;
  await writeFile(space, 'qa.md', Buffer.from('QA three'), { ifMatch: w.etag });
  await writeFile(space, 'qa-b.md', Buffer.from('QA'));
  assert.deepEqual(seen.map((r) => r.method), ['PUT', 'PUT']);
});

test('a space address: a stale discard keeps the file, the current one removes it', async (t) => {
  const { space, files } = await startDav(t);
  const first = await writeFile(space, 'qa.md', Buffer.from('QA one'));
  const second = await writeFile(space, 'qa.md', Buffer.from('QA two'), { ifMatch: first.etag });
  assert.deepEqual(await discardWritten(space, 'qa.md', first.etag), { deleted: false, reason: 'changed' });
  assert.equal(files.get('qa.md').body, 'QA two');
  assert.deepEqual(await discardWritten(space, 'qa.md', second.etag.replace(/"/g, '')), { deleted: true });
  assert.deepEqual(await discardWritten(space, 'qa.md', second.etag), { deleted: false, reason: 'missing' });
});

test('the same server at its legacy files address keeps neither guard (connect by the space address)', async (t) => {
  const { legacy, files } = await startDav(t);
  assert.equal(checksFirst(legacy), false);
  const first = await writeFile(legacy, 'qa.md', Buffer.from('QA one'), { ifNoneMatch: '*' });
  const over = await writeFile(legacy, 'qa.md', Buffer.from('QA two'), { ifNoneMatch: '*' });
  assert.equal(over.created, false, 'the server answered 204: it overwrote');
  assert.equal(files.get('qa.md').body, 'QA two');
  assert.deepEqual(await discardWritten(legacy, 'qa.md', first.etag), { deleted: true });
  assert.equal(files.has('qa.md'), false);
});

test('fileVersion reads a getetag written with raw quotes or numeric references', async (t) => {
  for (const numeric of [false, true]) {
    const { space } = await startDav(t, { numeric });
    const w = await writeFile(space, 'qa.md', Buffer.from('QA'));
    assert.deepEqual(await fileVersion(space, 'qa.md'), { exists: true, etag: w.etag }, `numeric=${numeric}`);
  }
});
