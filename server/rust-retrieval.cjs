'use strict';
// Rust port track R4: the project search of the paired Rust front (noevia-rs native_retrieval, `POST
// /v1/retrieval/search` on its private store listener, `--features rust-retrieval-v1`), asked by rag.cjs
// searchProject. One switch for both processes, NOEVIA_RUST_RETRIEVAL:
//   off (the default; unset or empty)  this process searches, as before; the front is never asked;
//   shadow                             this process searches and answers; the front is asked too, and one log
//                                      line says whether the two answers agree (counts and a position, no text);
//   on                                 the front answers, unless it defers (the reranker is on, the target embeds
//                                      on the shared engine, ...) or cannot be reached: then this process searches.
// Council p19: rag.cjs filesContext asks the same front's native filesContext (`POST /v1/retrieval/files-context`,
// token rust-files-context-v1) under a switch of its own, NOEVIA_RUST_FILES_CONTEXT (noevia#2844; unset, empty, off
// or anything unknown = off: rag.filesContext is this process's, and the front is never asked, whatever
// NOEVIA_RUST_RETRIEVAL says). It only counts while NOEVIA_RUST_RETRIEVAL is shadow or on, and never goes further
// than it (retrieval shadow + files context on = shadow): on, the front composes the files context (and searches
// natively when a file is large); shadow, this process answers and the front composes over this process's own
// excerpts beside it (no second embed), with one log line saying whether the two agree (no text). With images
// (#1726, a multimodal turn) the front runs searchProjectWithImages too and answers `images: { hits, indexed }` for
// onImages. The shared index (no account), a file that is not a plain record and a request past
// FILES_CONTEXT_MAX_BYTES stay this process's. A front without the route (404) is asked once, not again.
// The request carries this process's wanted versions for the project's files (rag.cjs fileVersions), so a file
// it is re-indexing is filtered there as here. Only the front's own loopback listener with the per-start secret; a
// front without the route answers 404, which is a deferral like any other.

const MODES = new Set(['off', 'shadow', 'on']);
const DEADLINE_MS = 30000;
const MAX_BYTES = 16 * 1024 * 1024;
// The largest files-context request sent: past it this process composes, without asking (the front reads up to 64 MiB).
const FILES_CONTEXT_MAX_BYTES = 8 * 1024 * 1024;

// Case does not count, as in the front (noevia-rs native_retrieval Mode::parse).
function mode(env = process.env) {
  const raw = String(env.NOEVIA_RUST_RETRIEVAL ?? '').trim().toLowerCase();
  if (raw === '') return 'off';
  return MODES.has(raw) ? raw : null;
}

// NOEVIA_RUST_FILES_CONTEXT under the retrieval mode `m` ('shadow' or 'on'): 'off', 'shadow' or 'on'; null = a value
// that is none of them (logged by createClient, and off).
function filesContextMode(env = process.env, m = mode(env)) {
  const raw = String(env.NOEVIA_RUST_FILES_CONTEXT ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'off') return 'off';
  if (!MODES.has(raw)) return null;
  if (m !== 'on' && m !== 'shadow') return 'off';
  return m === 'shadow' ? 'shadow' : raw;
}

// A hit as searchProject returns it: { file, body, score } with a string file and body and a finite score.
function hitsOf(value) {
  if (!value || !Array.isArray(value.hits)) return null;
  const out = [];
  for (const h of value.hits) {
    if (!h || typeof h.file !== 'string' || typeof h.body !== 'string' || typeof h.score !== 'number' || !Number.isFinite(h.score)) return null;
    out.push({ file: h.file, body: h.body, score: h.score });
  }
  return out;
}

// An image result as searchProjectWithImages returns it: { file, kind: 'image', meta, ... }, meta an object or array.
const isRow = (r) => !!r && typeof r.file === 'string' && r.kind === 'image' && !!r.meta && typeof r.meta === 'object';
const isImage = (r) => isRow(r) && typeof r.label === 'string' && typeof r.hash === 'string' && typeof r.score === 'number' && Number.isFinite(r.score);

/** `{ text, images, indexed }` of a well-formed image search answer, or null. */
function withImagesOf(value) {
  const text = value && hitsOf({ hits: value.text });
  if (!text || !Array.isArray(value.images) || !Array.isArray(value.indexed) || !value.images.every(isImage) || !value.indexed.every(isRow)) return null;
  return {
    text,
    images: value.images.map((r) => ({ file: r.file, kind: 'image', meta: r.meta, label: r.label, hash: r.hash, score: r.score })),
    indexed: value.indexed.map((r) => ({ file: r.file, kind: 'image', meta: r.meta })),
  };
}

// One entry of filesContext's onSources lists: `{ file, body, score, kind: 'excerpt' }` or `{ file, body, kind: 'file' }`.
const isEntry = (e) => !!e && typeof e.file === 'string' && typeof e.body === 'string'
  && (e.kind === 'excerpt' ? typeof e.score === 'number' && Number.isFinite(e.score) : e.kind === 'file' && !('score' in e));
const entryKey = (e) => JSON.stringify([e.file, e.body, e.score ?? null, e.kind]);

/**
 * `{ text, placed, injected, images? }` of a well-formed files-context answer, or null (a deferral, `threw`, anything
 * else). As in rag.cjs, an entry that is both placed and injected is one object in both lists. `images` (`{ hits,
 * indexed }`, rows as withImagesOf takes them) is there only when the front ran the image search; without it a
 * multimodal turn's onImages is not called, as rag.cjs does not call it when no index can run.
 */
function filesContextOf(value) {
  if (!value || typeof value.text !== 'string' || !Array.isArray(value.placed) || !Array.isArray(value.injected)) return null;
  if (!value.placed.every(isEntry) || !value.injected.every(isEntry)) return null;
  let images;
  if (value.images !== undefined) {
    const found = withImagesOf({ text: [], images: value.images?.hits, indexed: value.images?.indexed });
    if (!found) return null;
    images = { hits: found.images, indexed: found.indexed };
  }
  const copy = (e) => (e.kind === 'excerpt' ? { file: e.file, body: e.body, score: e.score, kind: 'excerpt' } : { file: e.file, body: e.body, kind: 'file' });
  const injected = value.injected.map(copy);
  const used = new Set();
  const placed = [];
  for (const e of value.placed) {
    const at = injected.findIndex((x, i) => !used.has(i) && entryKey(x) === entryKey(e));
    if (at < 0) return null; // rag.cjs places nothing it does not inject
    used.add(at);
    placed.push(injected[at]);
  }
  return images ? { text: value.text, placed, injected, images } : { text: value.text, placed, injected };
}

/**
 * The files-context request's JSON text, or null when this process composes without asking: a query or project id
 * that is not a string, a file that is not a plain record (rag.cjs answers, or throws, as before), a content getter
 * that throws, or a request past FILES_CONTEXT_MAX_BYTES. `external`: lengthOf's accessor test (source-text.cjs keeps
 * an external source's text behind a `content` getter, which the spread reads). `hits`: compose only.
 */
function filesContextRequest({ projectId, files, query, userId, attached = false, images = false, versions = {}, hits = null }) {
  if (typeof projectId !== 'string' || typeof query !== 'string' || !Array.isArray(files) || files.length === 0) return null;
  try {
    const out = [];
    const external = [];
    for (const f of files) {
      if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
      const d = Object.getOwnPropertyDescriptor(f, 'content');
      external.push(!!d && typeof d.get === 'function');
      out.push({ ...f });
    }
    // Compose only never asks the image half (this process's own image search ran and was compared already).
    const body = { user: userId || null, projectId, query, files: out, external, attached: attached === true, images: images === true && !hits, versions };
    if (hits) body.hits = hits.map((h) => ({ file: h.file, body: h.body, score: h.score }));
    const text = JSON.stringify(body);
    return Buffer.byteLength(text) <= FILES_CONTEXT_MAX_BYTES ? text : null;
  } catch { return null; }
}

/** The files-context shadow line: whether text, placed and injected agree, with counts (no text). */
function compareFilesContext(local, native) {
  const same = (a, b) => a.length === b.length && a.every((e, i) => entryKey(e) === entryKey(b[i]));
  const parts = [];
  if (local.text !== native.text) parts.push(`text (node ${local.text.length} chars, native ${native.text.length} chars)`);
  if (!same(local.placed, native.placed)) parts.push(`placed (${local.placed.length}/${native.placed.length})`);
  if (!same(local.injected, native.injected)) parts.push(`injected (${local.injected.length}/${native.injected.length})`);
  return parts.length ? `differs: ${parts.join(', ')}` : `match (${local.injected.length} injected, ${local.placed.length} placed)`;
}

/** The shadow log line: agreement by count and the first differing position (file, body and score). */
function compare(local, native) {
  const same = (a, b) => a.file === b.file && a.body === b.body && a.score === b.score;
  const n = Math.min(local.length, native.length);
  let i = 0;
  while (i < n && same(local[i], native[i])) i++;
  if (i === n && local.length === native.length) return `match (${local.length} hits)`;
  return `differs (node ${local.length} hits, native ${native.length} hits, first difference at ${i})`;
}

/** The image search's shadow line: the text as `compare`, then images and indexed by file, hash and score. */
function compareImages(local, native) {
  const key = (r) => JSON.stringify([r.file, r.hash ?? null, r.score ?? null, r.meta]);
  const same = (a, b) => a.length === b.length && a.every((r, i) => key(r) === key(b[i]));
  return `text ${compare(local.text, native.text)}; images ${same(local.images, native.images) ? 'match' : 'differ'} (${local.images.length}/${native.images.length}); indexed ${same(local.indexed, native.indexed) ? 'match' : 'differ'} (${local.indexed.length}/${native.indexed.length})`;
}

/**
 * `{ mode, ask(projectId, query, userId, versions), askImages(...) }`, or null when the switch is off or invalid, or the front's
 * listener or secret is missing. With NOEVIA_RUST_FILES_CONTEXT shadow or on also `filesContext` (that mode) and
 * `askFilesContext(request)`; without it neither is there, and rag.filesContext never asks the front. `ask` resolves to the hits, or null: the front deferred, failed or lacks the
 * route, so this process searches.
 */
function createClient({ env = process.env, port = Number(env.NOEVIA_PROJECT_STORE_PORT), token = '', fetchImpl = globalThis.fetch, log = (line) => console.warn(line), deadlineMs = DEADLINE_MS } = {}) {
  const m = mode(env);
  if (m === null) { log('[rag] NOEVIA_RUST_RETRIEVAL must be off, shadow or on; the native search stays off.'); return null; }
  if (m === 'off') return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || token.length < 32) {
    log('[rag] NOEVIA_RUST_RETRIEVAL is set but the paired front is not configured; this process searches.');
    return null;
  }
  // A refusal by the front (401: a wrong secret; 404: a front without the route) is logged once per status: the pair
  // then falls back on every search, which should not go unnoticed.
  const refused = new Set();
  // A files-context route the front does not have (404, an older front) is not asked again by this process.
  const absent = new Set();
  async function post(body, read, route = 'search') {
    if (absent.has(route)) return null;
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/v1/retrieval/${route}`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-noevia-store-token': token },
        body: typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(deadlineMs),
      });
      if (!response.ok) {
        require('./http.cjs').discardBody(response);
        const key = `${route} ${response.status}`;
        if (!refused.has(key)) {
          refused.add(key);
          log(route === 'search'
            ? `[rag] the front refused the native search (HTTP ${response.status}); this process searches.`
            : `[rag] the front refused the native files context (HTTP ${response.status}); this process composes it.`);
        }
        if (response.status === 404 && route !== 'search') absent.add(route);
        return null;
      }
      const value = await require('./http.cjs').readCappedJson(response, MAX_BYTES);
      return read(value);
    } catch { return null; }
  }
  const ask = (projectId, query, userId, versions) => post({ user: userId || null, projectId, query, versions }, hitsOf);
  // searchProjectWithImages: `{ text, images, indexed }`, or null.
  const askImages = (projectId, query, userId, versions) => post({ user: userId || null, projectId, query, versions, images: true }, withImagesOf);
  // filesContext: `{ text, placed, injected }`, or null (this process composes). `request` is filesContextRequest's text.
  const askFilesContext = (request) => (typeof request === 'string' ? post(request, filesContextOf, 'files-context') : Promise.resolve(null));
  const fc = filesContextMode(env, m);
  if (fc === null) log('[rag] NOEVIA_RUST_FILES_CONTEXT must be off, shadow or on; the native files context stays off.');
  if (fc !== 'on' && fc !== 'shadow') return { mode: m, ask, askImages };
  return { mode: m, ask, askImages, filesContext: fc, askFilesContext };
}

module.exports = { createClient, mode, filesContextMode, compare, compareImages, hitsOf, withImagesOf, filesContextOf, filesContextRequest, compareFilesContext, FILES_CONTEXT_MAX_BYTES };
