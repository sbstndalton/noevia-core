'use strict';
// Council p6: the project index writes of the paired Rust front (noevia-rs native_index_writes, `POST
// /v1/index/{file,tail,delete}` on its private store listener, `--features rust-index-writes-v1`), for rag.cjs
// indexProjectFile, appendFileTail and deleteProjectFile. One switch for both processes, NOEVIA_RUST_INDEX_WRITES:
//   off (the default; unset or empty)  this process writes, as before; the front is never asked;
//   shadow                             this process writes the live index and answers; the front writes the same
//                                      file into a side copy (rag-shadow/, never the live file) and one log line
//                                      says whether the two outcomes agree (fields only, no text);
//   on                                 the front writes the live index, unless it defers (no account, the target
//                                      embeds on the shared engine, ...) or cannot be reached: then this process does.
// Nothing calls this module yet: rag.cjs's hooks are the next step (council/p6/opus-4.md CONTINUE). Only the front's
// own loopback listener with the per-start secret; a front without the route answers 404, which is a deferral.
//
// The deadline is longer than the front's route deadline (600 s): a write the front is still running must never also
// be written here because the client stopped waiting first. A front that ran out of time answers
// `{ ok: false, reason: 'deadline' }`, which is an outcome (this process does not write it again), not a deferral.

const MODES = new Set(['off', 'shadow', 'on']);
const OPS = new Set(['file', 'tail', 'delete']);
const DEADLINE_MS = 620000;
const MAX_BYTES = 1024 * 1024;

// Case does not count, as in the front (noevia-rs native_index_writes Mode::parse).
function mode(env = process.env) {
  const raw = String(env.NOEVIA_RUST_INDEX_WRITES ?? '').trim().toLowerCase();
  if (raw === '') return 'off';
  return MODES.has(raw) ? raw : null;
}

/** A write's outcome as rag.cjs returns it (an object with a boolean `ok`), or null for a deferral or anything else. */
function outcomeOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.prototype.hasOwnProperty.call(value, 'defer')) return null;
  if (typeof value.ok !== 'boolean') return null;
  return value;
}

// The fields compared in shadow: the counts and flags of indexProjectFile, appendFileTail and deleteProjectFile.
const FIELDS = ['ok', 'reason', 'stored', 'embedded', 'direct', 'superseded', 'yielded', 'inserted', 'attempted', 'pending', 'searchableTo', 'windowDone', 'complete'];

/** The shadow log line: agreement field by field (values of counts and flags only; no text, no error message). */
function compare(local, native) {
  const differs = [];
  for (const k of FIELDS) {
    const a = local?.[k] ?? null;
    const b = native?.[k] ?? null;
    if (a !== b) differs.push(k);
  }
  return differs.length ? `differs (${differs.join(', ')})` : 'match';
}

/**
 * `{ mode, write(op, body) }`, or null when the switch is off or invalid, or the front's listener or secret is missing.
 * `write` resolves to the front's outcome, or null: the front deferred, failed or lacks the route, so this process
 * writes. `body` is the route's: `{ projectId, fileName, userId, text }` (file), `{ projectId, fileName, userId,
 * headText, tail, limit, fromPage, toPage, final }` (tail), `{ projectId, fileName, userId, keepMedia }` (delete).
 */
function createClient({ env = process.env, port = Number(env.NOEVIA_PROJECT_STORE_PORT), token = '', fetchImpl = globalThis.fetch, log = (line) => console.warn(line), deadlineMs = DEADLINE_MS } = {}) {
  const m = mode(env);
  if (m === null) { log('[rag] NOEVIA_RUST_INDEX_WRITES must be off, shadow or on; the native index writes stay off.'); return null; }
  if (m === 'off') return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || token.length < 32) {
    log('[rag] NOEVIA_RUST_INDEX_WRITES is set but the paired front is not configured; this process writes.');
    return null;
  }
  // A refusal by the front (401: a wrong secret; 404: a front without the route) is logged once per status.
  const refused = new Set();
  async function write(op, body) {
    if (!OPS.has(op)) return null;
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/v1/index/${op}`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', 'x-noevia-store-token': token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(deadlineMs),
      });
      if (!response.ok) {
        require('./http.cjs').discardBody(response);
        if (!refused.has(response.status)) { refused.add(response.status); log(`[rag] the front refused the native index write (HTTP ${response.status}); this process writes.`); }
        return null;
      }
      return outcomeOf(await require('./http.cjs').readCappedJson(response, MAX_BYTES));
    } catch { return null; }
  }
  return { mode: m, write };
}

module.exports = { createClient, mode, compare, outcomeOf, DEADLINE_MS };
