'use strict';
// noevia#2798: a project's cleanup (pruneDocumentsNow) never removes the originals of an operation the
// Rust front still has in progress, which it marks first (project-operations.cjs; noevia-rs
// crates/server-projects/src/in_progress.rs writes the same folder and names). Before the fix the
// first test fails: core's text write pruned the front upload's originals while it was being read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProjectStore } = require('./projects.cjs');
const operations = require('./project-operations.cjs');
const uploads = require('./uploads.cjs');
const documentSources = require('./document-sources.cjs');

const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const tick = () => new Promise((r) => setImmediate(r));

function world(t, { nativeTextWrite } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noevia-2798-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = {
    dir, userId: 'qa-user', projects: [], freeChats: [], pending: null,
    saveProjects() {}, saveFreeChats() {},
    pendingStoreWrites() { return this.pending; },
    historyPath: (id) => path.join(dir, `${id}.json`),
    assetDir: (id) => path.join(dir, 'project-assets', id),
  };
  const store = createProjectStore({
    fs, path,
    rag: { indexProjectFile: async () => ({ ok: true, stored: 1, embedded: 1 }), deleteProjectFile() {} },
    storageClient: { isBrowsable: () => false },
    documentSources,
    authService: { getStorage: () => ({ kind: 'local' }) },
    currentWorkspace: () => workspace,
    PROJECTS: workspace.projects, FREE_CHATS: workspace.freeChats,
    PROJECT_ROOT_FOLDER: 'noevia projects',
    createProjectFolder: async () => null,
    ...(nativeTextWrite ? { nativeTextWrite } : {}),
  });
  const project = { id: 'qa-prune-project', name: 'QA prune project', files: [], chats: [], sourceFolders: [] };
  workspace.projects.push(project);
  return { dir, workspace, store, project };
}

const markers = (w) => { try { return fs.readdirSync(operations.folder(w.dir, w.project.id)); } catch { return []; } };
function write(file, bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); }

// What the front's document upload has on disk while the document processor reads the PDF: its marker
// first, then both originals, and no record yet (in_progress.rs hold, uploads_ingest.rs save_original,
// document_ingest.rs write_once).
function frontUploadInProgress(w) {
  const pdf = Buffer.from('%PDF-1.4\n% QA synthetic scan\n');
  const id = sha(pdf);
  const marker = path.join(w.dir, 'project-operations', sha(w.project.id), 'front-qa0boot-0');
  write(marker, '');
  const upload = path.join(uploads.directory(w.workspace, w.project.id), id);
  const original = path.join(documentSources.directory(w.workspace, w.project.id), `${id}.pdf`);
  write(upload, pdf);
  write(original, pdf);
  const record = { name: 'qa-scan.pdf', content: '', attachment: { id, state: 'ready' }, document: { byteHash: id } };
  return { marker, upload, original, record };
}

test('a text write while the front still reads an upload leaves that upload\'s originals; later cleanups run as before', async (t) => {
  const w = world(t);
  const up = frontUploadInProgress(w);
  const file = await w.store.writeProjectTextFile(w.project, 'qa-notes.md', 'QA notes\n');
  await tick();
  assert.equal(file.name, 'qa-notes.md');
  assert.ok(fs.existsSync(up.upload), 'the upload\'s original is still there');
  assert.ok(fs.existsSync(up.original), 'the upload\'s PDF is still there');
  assert.ok(fs.existsSync(path.join(uploads.directory(w.workspace, w.project.id), file.attachment.id)), 'the text write\'s own original stays');
  assert.deepEqual(markers(w), ['front-qa0boot-0'], 'core\'s own marker went with its operation');

  // The front records the upload, then removes its marker; the next cleanup keeps what is listed and
  // removes what is not.
  w.project.files.push(up.record);
  fs.rmSync(up.marker);
  const junk = path.join(uploads.directory(w.workspace, w.project.id), sha('QA unlisted'));
  write(junk, 'QA unlisted');
  await w.store.withSourceLock(w.project, async () => {});
  await tick();
  assert.equal(fs.existsSync(junk), false, 'an unlisted original goes once no operation is in progress');
  assert.ok(fs.existsSync(up.upload) && fs.existsSync(up.original), 'the recorded upload stays');
});

test('a file written after the cleanup listed its folder is never removed by it', async (t) => {
  const w = world(t);
  const late = path.join(uploads.directory(w.workspace, w.project.id), sha('QA late'));
  // The cleanup lists the folder, then checks for markers: a front operation that starts in between
  // writes its marker before its original, so the original is not in the list the cleanup removes from.
  const realBusy = operations.busy;
  operations.busy = (...args) => { if (!fs.existsSync(late)) write(late, 'QA late'); return realBusy(...args); };
  t.after(() => { operations.busy = realBusy; });
  await w.store.withSourceLock(w.project, async () => {});
  await tick();
  assert.ok(fs.existsSync(late), 'not listed before the check, so not removed');
});

test('a native text write holds no core marker and runs no core cleanup: the front cleans up under its own lock', async (t) => {
  let during = null;
  const w = world(t, { nativeTextWrite: async (_u, _p, name) => { during = markers(w); return { name }; } });
  const junk = path.join(uploads.directory(w.workspace, w.project.id), sha('QA unlisted'));
  write(junk, 'QA unlisted');
  await w.store.writeProjectTextFile(w.project, 'qa-notes.md', 'QA notes\n');
  await tick();
  assert.deepEqual(during, [], 'no core marker while the front writes');
  assert.ok(fs.existsSync(junk), 'core did not clean up after the front\'s write');
});

test('core\'s marker lasts until its saves landed, in the folder and with the names the front reads', async (t) => {
  const w = world(t);
  let landed;
  const op = w.store.withSourceLock(w.project, async () => {
    w.workspace.pending = new Promise((r) => { landed = () => { w.workspace.pending = null; r(); }; });
    const names = markers(w);
    assert.equal(names.length, 1);
    assert.match(names[0], /^core-[0-9a-f]{16}-\d+$/);
  });
  await op;
  await tick();
  assert.equal(markers(w).length, 1, 'still there while the save is queued');
  landed();
  await tick();
  await tick();
  assert.deepEqual(markers(w), [], 'gone once the save landed');
  assert.equal(operations.folder(w.dir, w.project.id), path.join(w.dir, 'project-operations', sha(w.project.id)));
});

test('busy(): front markers count until stale, core markers of an earlier start are removed, of this start ignored', (t) => {
  const w = world(t);
  const at = operations.folder(w.dir, w.project.id);
  assert.equal(operations.busy(w.dir, w.project.id), false, 'no folder: not busy');
  write(path.join(at, 'core-0000000000000000-3'), '');
  assert.equal(operations.busy(w.dir, w.project.id), false);
  assert.deepEqual(fs.readdirSync(at), [], 'a core marker of an earlier start is removed');
  const release = operations.hold(w.dir, w.project.id);
  assert.equal(operations.busy(w.dir, w.project.id), false, 'core\'s own markers are its lock\'s business');
  release();
  release();
  assert.deepEqual(fs.readdirSync(at), []);
  const front = path.join(at, 'front-abc-1');
  write(front, '');
  assert.equal(operations.busy(w.dir, w.project.id), true);
  const old = (Date.now() - operations.STALE_MS - 60_000) / 1000;
  fs.utimesSync(front, old, old);
  assert.equal(operations.busy(w.dir, w.project.id), false, 'a front marker counts for STALE_MS only');
  write(path.join(at, 'notes.txt'), '');
  assert.equal(operations.busy(w.dir, w.project.id), false, 'other names are not markers');
  // A marker is never written into a missing user folder.
  const gone = path.join(w.dir, 'users', 'gone');
  operations.hold(gone, w.project.id)();
  assert.equal(fs.existsSync(gone), false);
});

test('removeUnlessBusy(): removes when nothing began, puts back when an operation began, never overwrites a newer file', (t) => {
  const w = world(t);
  const docs = documentSources.directory(w.workspace, w.project.id);
  const a = path.join(docs, `${sha('QA a')}.pdf`);
  write(a, 'QA a');
  operations.removeUnlessBusy(w.dir, w.project.id, [a, path.join(docs, 'gone.pdf')]);
  assert.equal(fs.existsSync(a), false, 'nothing in progress: removed');
  // A front operation begins while the cleanup holds the file aside (it takes up the same bytes).
  write(a, 'QA a');
  const marker = path.join(operations.folder(w.dir, w.project.id), 'front-qa1boot-0');
  const realBusy = operations.busy;
  t.after(() => { operations.busy = realBusy; });
  operations.busy = (...args) => { write(marker, ''); return realBusy(...args); };
  operations.removeUnlessBusy(w.dir, w.project.id, [a]);
  assert.equal(fs.readFileSync(a, 'utf8'), 'QA a', 'put back');
  // An operation wrote that name meanwhile: its file stays as it wrote it.
  operations.busy = (...args) => { write(a, 'QA newer'); return realBusy(...args); };
  operations.removeUnlessBusy(w.dir, w.project.id, [a]);
  assert.equal(fs.readFileSync(a, 'utf8'), 'QA newer');
  assert.deepEqual(fs.readdirSync(operations.folder(w.dir, w.project.id)), ['front-qa1boot-0'], 'no cleanup folder is left');
});

test('a cleanup whose list was saved meanwhile (an operation started and ended in between) puts its files back', async (t) => {
  const w = world(t);
  const orphan = path.join(documentSources.directory(w.workspace, w.project.id), `${sha('QA orphan')}.pdf`);
  write(orphan, 'QA orphan');
  write(path.join(w.dir, 'projects.json'), '{"projects":[]}');
  const realBusy = operations.busy;
  t.after(() => { operations.busy = realBusy; });
  let calls = 0;
  operations.busy = (...args) => {
    calls += 1;
    // Between the cleanup's list and its second check, a front upload of the same bytes took up the
    // orphan and saved its record (the store replaces projects.json).
    if (calls === 2) {
      const tmp = path.join(w.dir, 'projects.json.qa-tmp');
      fs.writeFileSync(tmp, '{"projects":[{"id":"qa-prune-project"}]}');
      fs.renameSync(tmp, path.join(w.dir, 'projects.json'));
    }
    return realBusy(...args);
  };
  await w.store.withSourceLock(w.project, async () => {});
  await tick();
  assert.equal(calls, 2, 'listed, checked, moved aside, checked again');
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'QA orphan', 'put back');
  // A core cleanup that stopped half-way (set aside, not yet deleted) is put back by the next one.
  const left = path.join(operations.folder(w.dir, w.project.id), '.pruning-core-0000000000000000-0');
  write(path.join(left, `0.d.${sha('QA left')}.pdf`), 'QA left');
  operations.busy = realBusy;
  operations.removeUnlessBusy(w.dir, w.project.id, [orphan]);
  assert.equal(fs.readFileSync(path.join(documentSources.directory(w.workspace, w.project.id), `${sha('QA left')}.pdf`), 'utf8'), 'QA left');
  assert.equal(fs.existsSync(left), false);
  assert.equal(fs.existsSync(orphan), false, 'and the cleanup itself ran');
});

test('the stamp is taken before the list is read: a record saved while it is read puts the files back', async (t) => {
  const w = world(t);
  const orphan = path.join(documentSources.directory(w.workspace, w.project.id), `${sha('QA orphan')}.pdf`);
  write(orphan, 'QA orphan');
  write(path.join(w.dir, 'projects.json'), '{"projects":[]}');
  // The first take-in of the list from disk races a front save of a record naming the orphan; later
  // ones (uploads.prune takes it in again) find the file as it is.
  let calls = 0;
  w.workspace.projectsFile = { refresh() {
    if (calls++ === 0) {
      const tmp = path.join(w.dir, 'projects.json.qa-tmp');
      fs.writeFileSync(tmp, '{"projects":[{"id":"qa-prune-project"}]}');
      fs.renameSync(tmp, path.join(w.dir, 'projects.json'));
    }
    return false;
  } };
  await w.store.withSourceLock(w.project, async () => {});
  await tick();
  assert.ok(calls >= 1, 'the cleanup ran');
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'QA orphan', 'put back');
  // Control: nothing saved while it reads, so the orphan goes.
  await w.store.withSourceLock(w.project, async () => {});
  await tick();
  assert.equal(fs.existsSync(orphan), false, 'removed when the list stayed');
});

test('recover() never follows a link and leaves what it cannot place', (t) => {
  const w = world(t);
  const at = operations.folder(w.dir, w.project.id);
  const outside = path.join(w.dir, 'outside');
  write(path.join(outside, `0.d.${sha('QA keep')}.pdf`), 'QA keep');
  fs.mkdirSync(at, { recursive: true });
  fs.symlinkSync(outside, path.join(at, '.pruning-core-0000000000000000-2'));
  const left = path.join(at, '.pruning-core-0000000000000000-3');
  write(path.join(left, '1.zz.c.pdf'), 'QA c');
  write(path.join(left, '2.constructor.d.pdf'), 'QA d');
  const victim = path.join(documentSources.directory(w.workspace, w.project.id), `${sha('QA v')}.pdf`);
  write(victim, 'QA v');
  operations.removeUnlessBusy(w.dir, w.project.id, [victim]);
  assert.ok(fs.existsSync(path.join(outside, `0.d.${sha('QA keep')}.pdf`)), 'nothing taken through the link');
  assert.equal(fs.existsSync(path.join(documentSources.directory(w.workspace, w.project.id), `${sha('QA keep')}.pdf`)), false);
  assert.ok(fs.existsSync(path.join(left, '1.zz.c.pdf')) && fs.existsSync(path.join(left, '2.constructor.d.pdf')), 'unplaceable entries stay');
  assert.equal(fs.existsSync(victim), false, 'the cleanup itself ran');
});
