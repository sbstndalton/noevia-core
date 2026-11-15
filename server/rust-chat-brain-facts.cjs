'use strict';
// The chat brain build answered by the Rust front (noevia-rs bins/noevia-server chat_brain_front.rs, crate
// chat-brain-run; sbstndalton/noevia#742) under NOEVIA_RUST_CHAT_BRAIN=1. The front reads the account's chats,
// transcript, tombstones and brain records itself, runs the builder and calls the engine. What only this
// process knows it reads here, on loopback with the per-start secret (trusted-front.cjs):
//
//   POST /internal/chat-mirror/brain-facts {user, chatId, phase: 'build'|'recheck', native?: ['engine']}
//     -> 200 {enabled, builder?: {enabled, model, loadedModel, keep | keepError, loadRefusal, engine}}
//   POST /internal/chat-mirror/brain-decisions {lines: [entry...]}  -> 200 {recorded}
//
// `enabled` is the runner's gate (framingReasoner, vaultMirrorAvailable, the account's mirror opt-in), read
// for both phases; `builder` (phase 'build' only) is what createBrainBuilder reads in index.cjs: the two
// flags, the reasoner model, the loaded model, keepAlongside() under the rerank settings (or its throw's
// message), loadRefusal(model) for the reasoner (null when the manager has none), and the default provider
// row (baseUrl, jsonSchemaParam = supportsJsonSchema(row), providerHeaders(row, {})). The headers stay on
// loopback; nothing here logs them. `native` names the facts the front answers itself (council p28-3: 'engine',
// the deployment's default row from the same environment); they are left out of the reply, and unknown names
// are ignored so a newer front works against this process. The decision lines are recordDecision('chat-brain', entry) for each.
//
// Without NOEVIA_RUST_CHAT_BRAIN=1 both paths answer the 404 of an unknown path (as an untrusted caller
// gets), so the release keeps today's /internal/chat-mirror/brain executor unchanged.
const { trustedFront } = require('./trusted-front.cjs');

const FACTS_PATH = '/internal/chat-mirror/brain-facts';
const DECISIONS_PATH = '/internal/chat-mirror/brain-decisions';
const SWITCH = 'NOEVIA_RUST_CHAT_BRAIN';
const USER_CAP = 1024;
const LINES_CAP = 64;
const NATIVE_CAP = 16;
const BODY_CAP = 256 * 1024;

const selected = (env = process.env) => env[SWITCH] === '1';
const message = (error) => String(error?.message || error || 'error').slice(0, 200);

/**
 * @param {object} deps
 * @param {string} deps.secret
 * @param {(userId: string) => boolean} deps.enabled          the runner's gate (index.cjs createBrainRunner `enabled`)
 * @param {() => boolean} deps.builderEnabled                 framingReasoner && chatFraming
 * @param {() => string} deps.model                           framingSettings.get().framingReasonerModel
 * @param {() => string|null} deps.loadedModel                lastLoadedModel()
 * @param {() => Promise<string[]>} deps.keep                 keepAlongside() under the rerank settings
 * @param {((model: string) => Promise<boolean>|boolean)|null} deps.loadRefusal
 * @param {() => object|null} deps.engine                     getProvider(DEFAULT_PROVIDER_ID)
 * @param {(row: object, extra: object) => object} deps.headers  providerHeaders
 * @param {(row: object) => boolean} deps.jsonSchema          supportsJsonSchema
 * @param {(entry: object) => void} deps.record               recordDecision('chat-brain', entry)
 */
function createBrainFactsBridge({ secret, json, readJson, env = process.env, log = (m) => console.warn(m), ...deps }) {
  async function builderFacts(native) {
    const model = deps.model();
    const out = {
      enabled: deps.builderEnabled() === true,
      model: typeof model === 'string' ? model : '',
      loadedModel: deps.loadedModel() || null,
    };
    try {
      const keep = await deps.keep();
      out.keep = Array.isArray(keep) ? keep.filter((m) => typeof m === 'string') : [];
    } catch (error) {
      out.keepError = message(error);
    }
    const reasoner = out.model.trim();
    if (typeof deps.loadRefusal !== 'function') out.loadRefusal = null;
    else if (!reasoner) out.loadRefusal = false;
    else {
      // A refusal or a throw both refuse (admitReasoner).
      try { out.loadRefusal = Boolean(await deps.loadRefusal(reasoner)); } catch { out.loadRefusal = true; }
    }
    if (native.includes('engine')) return out;
    const row = deps.engine();
    out.engine = row && typeof row === 'object' ? {
      baseUrl: typeof row.baseUrl === 'string' ? row.baseUrl : null,
      jsonSchemaParam: deps.jsonSchema(row) === true,
      headers: Object.fromEntries(Object.entries(deps.headers(row, {}) || {}).filter(([, v]) => typeof v === 'string')),
    } : null;
    return out;
  }

  return async function handle(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (path !== FACTS_PATH && path !== DECISIONS_PATH) return false;
    if (!selected(env) || !trustedFront(req, secret) || req.method !== 'POST') { json(res, 404, { error: 'Not found' }); return true; }
    let body;
    try { body = await readJson(req, BODY_CAP); } catch { json(res, 400, { error: 'invalid JSON' }); return true; }
    try {
      if (path === DECISIONS_PATH) {
        const lines = body?.lines;
        if (!Array.isArray(lines) || lines.length > LINES_CAP) { json(res, 400, { error: 'lines must be a list.' }); return true; }
        let recorded = 0;
        for (const entry of lines) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          try { deps.record(entry); recorded += 1; } catch { /* safeLog: a log failure never fails the build */ }
        }
        json(res, 200, { recorded });
        return true;
      }
      const user = body?.user;
      if (typeof user !== 'string' || !user || user.length > USER_CAP) { json(res, 400, { error: 'A user is required.' }); return true; }
      if (typeof body.chatId !== 'string' || !body.chatId) { json(res, 400, { error: 'A chat id is required.' }); return true; }
      const phase = body.phase;
      if (phase !== 'build' && phase !== 'recheck') { json(res, 400, { error: 'phase must be build or recheck.' }); return true; }
      const native = body.native === undefined ? [] : body.native;
      if (!Array.isArray(native) || native.length > NATIVE_CAP || native.some((n) => typeof n !== 'string')) {
        json(res, 400, { error: 'native must be a list of names.' }); return true;
      }
      const reply = { enabled: deps.enabled(user) === true };
      if (phase === 'build') reply.builder = await builderFacts(native);
      json(res, 200, reply);
    } catch (error) {
      // The gate's own throw (feature runtime unavailable, a removed account): the front's build reports `error`.
      log(`[chat-brain] facts failed: ${error?.code || error?.name || 'error'}`);
      json(res, 500, { error: 'facts failed' });
    }
    return true;
  };
}

module.exports = { FACTS_PATH, DECISIONS_PATH, SWITCH, selected, createBrainFactsBridge };
