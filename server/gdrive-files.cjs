'use strict';
// File operations on one Google Drive connection (gdrive.cjs), for the chat's Drive tools.
// The connection's scope is drive.file, so every call here only ever sees files noevia created
// in that Drive; Google enforces that, not this module. Text only: binary files are described,
// not dumped into the model's context.
const crypto = require('node:crypto');

const fail = (message, status = 400) => Object.assign(Error(message), { status, publicMessage: message });
// `version` (#659): Drive's per-file counter, raised by every change to the file. An update is
// made only against the version the chat read, so a change made elsewhere is never overwritten.
const FIELDS = 'id,name,mimeType,size,modifiedTime,createdTime,webViewLink,trashed,version';
const MAX_READ = 64 * 1024; // bytes pulled from Drive per read; the tool layer caps again for context
const EXPORTS = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
};
const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|csv|x-sh|sql|toml|markdown))/;
const TEXTUAL_EXT = /\.(?:md|markdown|txt|csv|json|ya?ml|log|html?)$/i;
const isOctetOrEmpty = (mime) => !mime || mime === 'application/octet-stream';
const isTextualFile = (meta) => TEXTUAL.test(meta?.mimeType || '') || (isOctetOrEmpty(meta?.mimeType) && TEXTUAL_EXT.test(meta?.name || ''));
function decodeOctetStreamText(bytes, truncated, meta) {
  if (truncated || (meta?.size && Number(meta.size) > MAX_READ)) {
    throw fail(`${meta.name} exceeds the ${MAX_READ}-byte text verification cap.`);
  }
  if (bytes.includes(0)) throw fail(`${meta.name} is binary data and cannot be read as text.`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw fail(`${meta.name} is binary data and cannot be read as text.`);
  }
}

const clean = (v, name, max = 1000) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw fail(`${name} is required`);
  if (s.length > max) throw fail(`${name} is too long`);
  return s;
};
// Drive query strings quote with single quotes; a stray quote must not end the literal.
const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const fileId = (v) => { const id = clean(v, 'fileId', 200); if (!/^[\w-]+$/.test(id)) throw fail('fileId is not a Drive file id'); return id; };

// Reads at most `max` bytes from a fetch Response, cancelling the underlying stream as soon as
// the cap is hit so a multi-GB Drive file never gets buffered whole in process memory. Falls
// back to arrayBuffer() for responses without a streaming body (e.g. simple test doubles).
async function readCapped(r, max) {
  if (typeof r.body?.getReader !== 'function') {
    const buf = Buffer.from(await r.arrayBuffer());
    return { bytes: buf.subarray(0, max), truncated: buf.length > max };
  }
  const reader = r.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        const keep = value.length - (total - max);
        if (keep > 0) chunks.push(Buffer.from(value.subarray(0, keep)));
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

function driveFiles(drive) {
  const { call, request, api, upload } = drive;
  const list = async (q, { limit = 10, orderBy = 'modifiedTime desc' } = {}) => {
    const n = Math.min(25, Math.max(1, Number(limit) || 10));
    const r = await call(`${api}/files?q=${encodeURIComponent(q)}&orderBy=${encodeURIComponent(orderBy)}&pageSize=${n}&fields=${encodeURIComponent(`files(${FIELDS})`)}`);
    return r.files || [];
  };
  const metadata = (id) => call(`${api}/files/${encodeURIComponent(fileId(id))}?fields=${encodeURIComponent(FIELDS)}`);

  return {
    search: ({ query, limit }) => list(`trashed=false and (name contains ${quote(clean(query, 'query', 200))} or fullText contains ${quote(query.trim())})`, { limit }),
    recent: ({ limit } = {}) => list('trashed=false', { limit }),
    metadata: ({ fileId: id }) => metadata(id),
    async read({ fileId: id }) {
      const meta = await metadata(id);
      const exportAs = EXPORTS[meta.mimeType];
      if (!exportAs && !isTextualFile(meta)) throw fail(`${meta.name} is ${meta.mimeType || 'a binary file'}; only text files and Google Docs, Sheets and Slides can be read.`);
      const url = exportAs
        ? `${api}/files/${encodeURIComponent(meta.id)}/export?mimeType=${encodeURIComponent(exportAs)}`
        : `${api}/files/${encodeURIComponent(meta.id)}?alt=media`;
      // alt=media reads ask Drive to only send the first MAX_READ+1 bytes; export links (Docs,
      // Sheets, Slides) don't reliably honor Range, so readCapped() below is the real backstop.
      const r = await request(url, exportAs ? {} : { headers: { Range: `bytes=0-${MAX_READ}` } });
      if (!r.ok && r.status !== 206) throw fail(`Google Drive answered ${r.status}.`, 502);
      const { bytes, truncated } = await readCapped(r, MAX_READ);
      const text = !exportAs && isOctetOrEmpty(meta.mimeType) ? decodeOctetStreamText(bytes, truncated, meta) : bytes.toString('utf8');
      return { meta, text, truncated };
    },
    async create({ name, content, mimeType }) {
      const type = typeof mimeType === 'string' && /^text\/[\w.+-]+$|^application\/json$/.test(mimeType) ? mimeType : 'text/plain';
      const body = typeof content === 'string' ? content : '';
      const boundary = `noevia${crypto.randomBytes(8).toString('hex')}`;
      const multipart = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: clean(name, 'name', 255), mimeType: type })}\r\n--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\n\r\n`),
        Buffer.from(body, 'utf8'), Buffer.from(`\r\n--${boundary}--`),
      ]);
      return call(`${upload}/files?uploadType=multipart&fields=${encodeURIComponent(FIELDS)}`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart });
    },
    // `expectVersion` (#659): the version the caller read. Drive's v3 files.update has no
    // If-Match precondition, so the version is checked immediately before the write instead; a
    // mismatch refuses with nothing written. (A change landing between that check and the PATCH
    // is not detectable through this API; the window is one request long.)
    async update({ fileId: id, content }, { expectVersion } = {}) {
      const meta = await metadata(id);
      if (EXPORTS[meta.mimeType] || !isTextualFile(meta)) throw fail(`${meta.name} is not a plain text file, so noevia will not overwrite it.`);
      if (expectVersion !== undefined && (meta.version === undefined || String(meta.version) !== String(expectVersion))) {
        throw Object.assign(fail(`${meta.name} changed in Google Drive after it was read in this chat, so it was not overwritten. Nothing was changed. Read it again and make the edit on the current text.`, 409), { code: 'changed' });
      }
      return call(`${upload}/files/${encodeURIComponent(meta.id)}?uploadType=media&fields=${encodeURIComponent(FIELDS)}`, { method: 'PATCH', headers: { 'Content-Type': `${TEXTUAL.test(meta.mimeType || '') ? meta.mimeType : 'text/plain'}; charset=UTF-8` }, body: typeof content === 'string' ? content : '' });
    },
    trash: ({ fileId: id }) => call(`${api}/files/${encodeURIComponent(fileId(id))}?fields=${encodeURIComponent(FIELDS)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }),
  };
}

module.exports = { driveFiles, quote };
