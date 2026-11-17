'use strict';
// sbstndalton/noevia#2190: the Rust front answers POST /api/integrations/storage/folder, /test and
// /nextcloud/{start,poll,cancel} (noevia-rs bins/noevia-server storage_integration_routes.rs). It
// owns the pending Nextcloud sign-ins (UI_DATA_DIR/nextcloud-login-flows.json, which Node no longer
// opens) and saves a completed sign-in's storage_connections row. Node answered only POST on these
// paths (other methods fell through), so only POST is refused here, before authentication: a stale
// route table cannot make two processes answer.
//
// Node keeps PUT /api/integrations/storage and reads the row on every use (auth.cjs getStorage). The
// storage latch (UI_DATA_DIR/storage-latch.db) and the login proofs that end a hold
// (storage-login-proofs.json) are the front's alone: server_projects::storage_latch with its callers (the
// source sync, the Diary backup worker, the storage status). Node's copy, built and never read, is gone (R10a).
const OWNED_PATHS = Object.freeze([
  '/api/integrations/storage/folder',
  '/api/integrations/storage/test',
  '/api/integrations/storage/nextcloud/start',
  '/api/integrations/storage/nextcloud/poll',
  '/api/integrations/storage/nextcloud/cancel',
]);
const ROUTE_REFUSAL = Object.freeze({ error: 'Storage integrations are owned by the Rust front.', code: 'RUST_STORAGE_INTEGRATIONS_OWNED' });

/** The exact pathnames (core compared them exactly). */
const owned = (pathname) => OWNED_PATHS.includes(pathname);

function refuseOwned(req, res, { parseRequestUrl, json }) {
  if (req.method !== 'POST') return false;
  const url = parseRequestUrl(req, `http://${req.headers.host || 'localhost'}`) || parseRequestUrl(req);
  if (!url || !owned(url.pathname)) return false;
  json(res, 503, ROUTE_REFUSAL);
  return true;
}

module.exports = { OWNED_PATHS, ROUTE_REFUSAL, owned, refuseOwned };
