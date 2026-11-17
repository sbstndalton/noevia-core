'use strict';
// noevia#2798: one rule for every cleanup (prune) of a project's stored originals, here and in the Rust
// front (noevia-rs crates/server-projects/src/in_progress.rs, the same folder and names).
//
// A cleanup removes the files of project-uploads/<sha256 id>, project-documents/<sha256 id> and
// project-assets/<id> that the project's list does not name. An operation that writes such a file
// before it records it (the front's upload while the document processor runs, a sync, a text write)
// would lose it to a cleanup that ran in between, and neither process sees the other's source lock.
// So an operation that may write originals holds a marker from before its first write until its
// record is saved: an empty file <user dir>/project-operations/<sha256 id>/<by>-<boot>-<n>. A cleanup
//   1. lists the files it may remove,
//   2. skips the whole cleanup while busy(): a marker of ANOTHER operation of the project exists,
//   3. only then takes in the list it keeps against (from disk),
//   4. removes what that list does not name through removeUnlessBusy(): moved aside first, the markers
//      checked again, then deleted (or put back).
// A file listed in step 1 was written after its operation's marker; at step 2 that marker is still
// there (skip) or gone, which happens only once the record is on disk, and so in the list of step 3.
// Originals are content-addressed, so an operation may also take up a file of the same bytes that was
// already there without writing it: its marker came before it looked, so step 4's second check sees
// it, or it looked after the file was moved aside and wrote its own. A skipped cleanup is run by the
// holder at its end.
//
// Core's own operations are serialised by its own lock (projects.cjs withSourceLock), so core's
// markers of this start are never "another operation" for core's cleanup, which runs only when that
// lock is free. A core marker of an earlier start was left by a process that is gone: it is removed.
// A front marker counts for STALE_MS after it was written (the front removes its own stale ones).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DIR = 'project-operations';
const STALE_MS = 6 * 60 * 60 * 1000;
const BOOT = crypto.randomBytes(8).toString('hex');
let seq = 0;

const hash = (x) => crypto.createHash('sha256').update(x).digest('hex');
function folder(dir, projectId) { return path.join(dir, DIR, hash(String(projectId))); }

function mkdirIn(at) {
  try { fs.mkdirSync(at, { mode: 0o700 }); }
  catch (err) { if (!(err && err.code === 'EEXIST' && fs.statSync(at).isDirectory())) throw err; }
}

/** Writes this operation's marker for the project; returns its release (idempotent). The user folder
 *  `dir` must exist: it is never made here. A marker that cannot be written is logged and the
 *  operation goes on (its originals sit in the same user folder, which then cannot be written either). */
function hold(dir, projectId) {
  const at = folder(dir, projectId);
  const file = path.join(at, `core-${BOOT}-${seq++}`);
  // The front removes empty marker folders when its last marker goes (in_progress.rs tidy), so a folder
  // made a moment ago may be gone again: made again, a few times.
  for (let attempt = 0; ; attempt += 1) {
    try {
      if (!fs.statSync(dir).isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });
      mkdirIn(path.join(dir, DIR));
      mkdirIn(at);
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT' && attempt < 3 && fs.existsSync(dir)) continue;
      console.warn(`[projects] a project operation's marker could not be written: ${err && err.code || 'error'}`);
      return () => {};
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { fs.rmSync(file, { force: true }); }
    catch (err) { console.warn(`[projects] a project operation's marker could not be removed: ${err && err.code || 'error'}`); }
  };
}

/** Whether another operation of the project may hold originals it has not recorded yet (step 2 above).
 *  Unreadable means busy. */
function busy(dir, projectId, now = Date.now()) {
  const at = folder(dir, projectId);
  let names;
  try { names = fs.readdirSync(at); }
  catch (err) { return !(err && err.code === 'ENOENT'); }
  for (const name of names) {
    if (name.startsWith('.')) continue; // a cleanup's own folder
    const [by, boot] = name.split('-');
    if (by === 'core' && boot) {
      if (boot !== BOOT) { try { fs.rmSync(path.join(at, name), { force: true }); } catch { /* the next cleanup retries */ } }
      continue;
    }
    if (by === 'front' && boot) {
      let written;
      try { written = fs.statSync(path.join(at, name)).mtimeMs; } catch (err) { if (err && err.code === 'ENOENT') continue; return true; }
      if (!(now - written >= STALE_MS)) return true;
    }
  }
  return false;
}

/** What projects.json is on disk now (device, inode, size, modification time): every save replaces the
 *  file, so a cleanup that read its list without the front's lock can tell that a record landed since.
 *  Take it BEFORE reading the list. */
function listStamp(dir) {
  try { const st = fs.lstatSync(path.join(dir, 'projects.json'), { bigint: true }); return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`; }
  catch (err) { return err && err.code === 'ENOENT' ? 'none' : `error:${Date.now()}:${Math.random()}`; }
}

// The project's three original folders, by the tag a set-aside name keeps (uploads.cjs directory,
// document-sources.cjs directory, workspace.cjs assetDir; the front's in_progress.rs the same).
function originFolders(dir, projectId) {
  return {
    d: path.join(dir, 'project-documents', hash(String(projectId))),
    u: path.join(dir, 'project-uploads', hash(String(projectId))),
    a: path.join(dir, 'project-assets', String(projectId).replace(/[^a-zA-Z0-9_-]/g, '')),
  };
}

/** Back at `from` unless something was written there meanwhile (never overwritten); false when it
 *  could not be put back (it then stays set aside, to be put back after a restart). */
function putBack(aside, from) {
  try { fs.linkSync(aside, from); return true; }
  catch (err) {
    if (err && err.code === 'EEXIST') return true;
    console.warn(`[documents] a file of a cleanup could not be put back: ${err && err.code || 'error'}`);
    return false;
  }
}

/** Puts back what a cleanup of an earlier start of core left set aside (it stopped between its move
 *  and its end): .pruning-core-<boot>-<n>/<i>.<tag>.<name>. */
function recover(dir, projectId, origins) {
  const at = folder(dir, projectId);
  let names;
  try { names = fs.readdirSync(at); } catch { return; }
  for (const name of names) {
    if (!name.startsWith('.pruning-core-')) continue;
    if (name.slice('.pruning-core-'.length).split('-')[0] === BOOT) continue; // still running
    const left = path.join(at, name);
    // Only a real folder of a cleanup (never one reached through a link).
    try { if (!fs.lstatSync(left).isDirectory()) continue; } catch { continue; }
    let files = [];
    try { files = fs.readdirSync(left); } catch { continue; }
    for (const file of files) {
      const [, tag, ...rest] = file.split('.');
      const original = rest.join('.');
      // An entry that cannot be placed is left where it is (this code makes none).
      if (typeof origins[tag] !== 'string' || !original || original.includes('/')) continue;
      if (!putBack(path.join(left, file), path.join(origins[tag], original))) continue;
      try { fs.rmSync(path.join(left, file), { force: true }); } catch { /* the next cleanup retries */ }
    }
    try { fs.rmdirSync(left); } catch { /* not empty: the next cleanup retries */ }
  }
}

/** Step 4: removes `victims` (paths in the project's original folders a cleanup listed and found
 *  unnamed) unless an operation of the project began meanwhile. Each is moved into this cleanup's own
 *  folder below the marker folder, the markers are checked again, and `readAt` (the listStamp() taken
 *  before the list was read) must still be the file's: an operation may have started and ended in
 *  between. Then the moved files are deleted, or linked back where nothing took their place (a file
 *  written there meanwhile is never overwritten). `origins` ({ d, u, a }): the project's documents,
 *  uploads and images folders as the caller names them (default: core's own paths). */
function removeUnlessBusy(dir, projectId, victims, readAt, origins = originFolders(dir, projectId)) {
  if (!victims || !victims.length) return;
  const at = folder(dir, projectId);
  try {
    if (!fs.statSync(dir).isDirectory()) return;
  } catch { return; }
  recover(dir, projectId, origins);
  const aside = path.join(at, `.pruning-core-${BOOT}-${seq++}`);
  for (let attempt = 0; ; attempt += 1) {
    try {
      mkdirIn(path.join(dir, DIR));
      mkdirIn(at);
      mkdirIn(aside);
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT' && attempt < 3) continue; // tidied by the front meanwhile
      console.warn(`[documents] cleanup skipped: ${err && err.code || 'error'}`);
      return;
    }
  }
  const tagged = Object.entries(origins).filter(([, f]) => typeof f === 'string');
  const moved = [];
  victims.forEach((from, n) => {
    const origin = tagged.find(([, f]) => f === path.dirname(from));
    if (!origin) return; // not one of the project's original folders: never removed here
    const to = path.join(aside, `${n}.${origin[0]}.${path.basename(from)}`);
    try { fs.renameSync(from, to); moved.push([from, to]); }
    catch (err) { if (!(err && err.code === 'ENOENT')) console.warn(`[documents] cleanup failed: ${err && err.code || 'error'}`); }
  });
  // Through the exports, so a test can step in between the move and the check.
  const keep = module.exports.busy(dir, projectId) || (readAt !== undefined && readAt !== listStamp(dir));
  for (const [from, to] of moved) {
    if (keep && !putBack(to, from)) continue;
    try { fs.rmSync(to, { force: true }); } catch (err) { console.warn(`[documents] cleanup failed: ${err && err.code || 'error'}`); }
  }
  try { fs.rmdirSync(aside); } catch { /* not empty: put back after a restart */ }
}

/** Step 1: the files a cleanup may remove from `at` (regular files only; none when it does not exist). */
function present(at) {
  try { return new Set(fs.readdirSync(at, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name)); }
  catch (err) { if (err && err.code === 'ENOENT') return new Set(); throw err; }
}

module.exports = { DIR, STALE_MS, folder, hold, busy, present, listStamp, removeUnlessBusy };
