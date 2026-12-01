'use strict';
// Which paths are the web client's own places (#359), so the static fallback answers them with
// index.html and a shared link, a reload or Back/Forward to one of them opens the app there.
// The client's half is src/v2/lib/entry-routes.ts (it maps each of these addresses to a v2 screen); tests/server/routes.test.cjs
// checks every address the client was ever written at is accepted here.
//
// Deliberately narrow: an unknown path still gets the JSON 404 it always did, /api/* is never a
// client route (an unmatched API call must not come back as a 200 HTML page), neither is a file
// under /assets/ that the build does not have. The page itself decides access: index.html carries
// no data, and a signed-out browser gets the sign-in screen, then the app at the same path.
// WebDAV is a separate listener (COWORK_DAV_PORT) and never reaches this.
//
// #1469: a browser *navigation* to an unknown page gets the shell with a 404 status, so the app
// can show its own not-found page (with a way back into the app) instead of a raw JSON body. Only
// navigations get it: a script's fetch, curl, or any /api/ path keeps the JSON 404.

const ID = '[A-Za-z0-9_-]{1,120}';
const SEG = '[^/]{1,600}';
const CLIENT_ROUTES = [
  /^\/$/,
  new RegExp(`^/(chat|projects|diary|archived|code|models|settings|customise|customize|plugins)/?$`),
  // #406: /c and /p with no id (and their trailing-slash forms) are a truncated or
  // stripped-id chat/project link, not an arbitrary unknown route — the client's own
  // routes.ts already reads a bare /c or /p as a new chat (matchPath returns null,
  // parsePath falls back to { kind: 'new' }); this only has to get it past the static
  // fallback to the SPA shell so that fallback can run instead of a raw JSON 404.
  new RegExp(`^/c(/${ID})?/?$`),
  new RegExp(`^/p(/${ID}(/(new|chats|sources|research|code|browser))?)?/?$`),
  /^\/settings\/[a-z][a-z0-9-]{0,39}\/?$/,
  /^\/(customise|customize|plugins)\/(skills|connectors|plugins|mcp|connected)\/?$/,
  new RegExp(`^/models/${SEG}$`),
  // #2446: Spaces (/spaces, /spaces/<id>, /spaces/<id>/<pageId>) and Coworkers (/coworkers,
  // /coworkers/<id>), the web client's pages for the specialists and spaces API.
  new RegExp(`^/spaces(/${ID}(/${ID})?)?/?$`),
  new RegExp(`^/coworkers(/${ID})?/?$`),
  // #555: the native-app approval page. routes/device-auth.cjs answers 404 first while the
  // nativeClientAuth feature is off.
  /^\/device\/?$/,
];

function isClientRoute(pathname) {
  if (typeof pathname !== 'string' || pathname.length > 700) return false;
  if (pathname.startsWith('/api/') || pathname === '/api' || pathname.startsWith('/assets/')) return false;
  if (pathname.includes('\\') || pathname.startsWith('//')) return false;
  return CLIENT_ROUTES.some((re) => re.test(pathname));
}

// Paths that are protocol endpoints, never a page a person could navigate to: they keep JSON 404s.
function isProtocolPath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/assets/')
    || pathname.startsWith('/remote.php') || pathname.startsWith('/dav') || pathname.startsWith('/.well-known');
}

/** A top-level page load (typed address, link, reload), as opposed to a script's fetch or a tool's
 *  request. Sec-Fetch-Dest is authoritative where the browser sends it; otherwise the Accept header
 *  is the only signal left. */
function isBrowserNavigation(req) {
  const dest = req.headers && req.headers['sec-fetch-dest'];
  if (dest) return dest === 'document';
  return /text\/html/.test(String((req.headers && req.headers.accept) || ''));
}

/** The last mount in index.cjs: a file from the build if there is one, index.html for a client
 *  place, the shell with a 404 for a browser navigation to an unknown page (#1469), a JSON 404 for
 *  anything else. `staticFiles` is static-files.cjs; `json` is http.cjs's. */
function createStaticFallback({ staticFiles, indexFile, json }) {
  return function serveStatic(req, res, pathname) {
    const found = staticFiles.resolve(pathname);
    if (found && found.forbidden) return json(res, 403, { error: 'forbidden' });
    if (!found && !isClientRoute(pathname)) {
      if (!isProtocolPath(pathname) && isBrowserNavigation(req)) {
        try { return staticFiles.send(req, res, indexFile, '/', 404); } catch { /* fall through to JSON */ }
      }
      return json(res, 404, { error: 'not found' });
    }
    try {
      return staticFiles.send(req, res, found ? found.filePath : indexFile, found ? pathname : '/');
    } catch {
      if (!res.headersSent) return json(res, 500, { error: 'read error' });
      return res.end();
    }
  };
}

module.exports = { isClientRoute, createStaticFallback };
