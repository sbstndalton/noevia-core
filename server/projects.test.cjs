'use strict';
// The project store with a fake workspace: chat metas, history reads, the project folder and the
// per-project source lock. Projects and chats are created and deleted by the Rust front (no
// createProject/deleteProject/deleteChat here since R10a); a fixture project is added as the front
// stores it. The HTTP surface is routes/projects.test.cjs; the end-to-end paths stay in
// document-routes.test.cjs and friends.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectStore } = require('./projects.cjs');

function fixture({ browsable = false, folderError = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noevia-projects-'));
  const workspace = {
    dir, userId: 'u1', projects: [], freeChats: [],
    saved: 0, savedFree: 0,
    saveProjects() { this.saved += 1; }, saveFreeChats() { this.savedFree += 1; },
    historyPath: (id) => path.join(dir, `${id}.json`),
    assetDir: (id) => path.join(dir, 'assets', id),
  };
  const indexed = [], deleted = [];
  const store = createProjectStore({
    fs, path,
    rag: { indexProjectFile: async (...args) => { indexed.push(args); return { ok: true, stored: 1, embedded: 1 }; }, deleteProjectFile: (...args) => deleted.push(args) },
    storageClient: { isBrowsable: () => browsable, refusedLogin: require('./storage-client.cjs').refusedLogin, storageFailure: require('./storage-client.cjs').storageFailure },
    documentSources: { prune() {}, directory: () => path.join(dir, 'docs') },
    authService: { getStorage: () => ({ kind: browsable ? 'webdav' : 'local' }) },
    currentWorkspace: () => workspace,
    PROJECTS: workspace.projects, FREE_CHATS: workspace.freeChats,
    PROJECT_ROOT_FOLDER: 'noevia projects',
    createProjectFolder: async (_storage, _connection, root, project) => { if (folderError) throw folderError; return `${root}/${project.name}`; },
  });
  // A new project as the Rust front's create stores it (crates/server-projects lifecycle.rs).
  const addProject = (name) => {
    const project = { id: `proj-${workspace.projects.length + 1}`, name, sourceFolders: [], memories: [], files: [], chats: [], toolboxes: ['core'], routing: 'auto', modes: ['chat'] };
    workspace.projects.unshift(project);
    return project;
  };
  return { store, workspace, indexed, deleted, dir, addProject };
}

test('with browsable storage a project\'s folder is allocated by its first upload path (#589)', async () => {
  const f = fixture({ browsable: true });
  const project = f.addProject('Trip');
  assert.equal(f.store.getProject(project.id), project);
  assert.equal(f.store.getProject('missing'), null);
  // The folder is allocated by the first upload path, which shares one allocation per project.
  assert.equal(await f.store.ensureProjectFolder(project), 'noevia projects/Trip');
});

test('#849: ensureProjectFolderDetailed says when storage refused the login, and ensureProjectFolder still just returns null', async () => {
  const rejected = fixture({ browsable: true, folderError: Object.assign(new Error('could not create "noevia projects" (401)'), { status: 502, upstream: 401 }) });
  const project = rejected.addProject('Trip');
  assert.deepEqual(await rejected.store.ensureProjectFolderDetailed(project), { folder: null, loginRejected: true, failure: { kind: 'login' } });
  assert.equal(await rejected.store.ensureProjectFolder(project), null);
  const down = fixture({ browsable: true, folderError: Object.assign(new Error('could not create "noevia projects" (500)'), { status: 502, upstream: 500 }) });
  assert.deepEqual(await down.store.ensureProjectFolderDetailed(down.addProject('Trip')), { folder: null, loginRejected: false, failure: null });
  const none = fixture({ browsable: false });
  assert.deepEqual(await none.store.ensureProjectFolderDetailed(none.addProject('Trip')), { folder: null, loginRejected: false, failure: null });
  const ok = fixture({ browsable: true });
  assert.deepEqual(await ok.store.ensureProjectFolderDetailed(ok.addProject('Trip')), { folder: 'noevia projects/Trip', loginRejected: false, failure: null });
});

test('chat metas are sanitized on read; history reads what the store wrote (#1071 slice 4)', async () => {
  const f = fixture();
  const project = f.addProject('P');
  project.chats = [{ id: 'c1', title: 'one' }, 'orphan-id'];
  assert.deepEqual(f.store.loadChats(project.id).map((c) => c.id), ['c1']);
  assert.deepEqual(f.store.loadChats('missing'), []);
  // The transcript as the Rust store wrote it (#1071 slice 4: Node never writes it).
  fs.writeFileSync(f.workspace.historyPath('c1'), JSON.stringify({ history: [{ role: 'user', content: 'hi' }] }));
  assert.deepEqual(f.store.readHistory('c1'), [{ role: 'user', content: 'hi' }]);
  // #1071 slice 6, R10a: a chat's and a project's delete are the front's; this store has none.
  for (const gone of ['createProject', 'deleteProject', 'deleteChat', 'deleteFreeChat', 'purgeProjectChats', 'removeChatAttachments', 'ownsFile', 'sweepDeletedProject']) {
    assert.equal(f.store[gone], undefined, gone);
  }
});

test('history keys are sanitized', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.dir, 'f1x.json'), JSON.stringify({ history: ['qa'] }));
  assert.deepEqual(f.store.readHistory('f1/../x'), ['qa'], 'path characters are stripped from the history key');
  assert.equal(f.store.writeHistory, undefined, '#1071 slice 4: no local transcript writer');
});

test('withSourceLock serializes operations on one project and prunes when the last one ends', async () => {
  const f = fixture();
  const project = f.addProject('P');
  const order = [];
  const first = f.store.withSourceLock(project, async () => { await new Promise((r) => setTimeout(r, 20)); order.push('first'); return 1; });
  const second = f.store.withSourceLock(project, async () => { order.push('second'); return 2; });
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(order, ['first', 'second']);
  await assert.rejects(f.store.withSourceLock(project, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await f.store.withSourceLock(project, async () => 'after a failure'), 'after a failure');
});

test('a concurrent upload and prune on the same project do not lose the in-flight file', async () => {
  // Regression for the theoretical race in uploads.cjs prune(): an ingest that
  // writes its temp file and renames it to <hash> before project.files is
  // updated, racing a prune() from another request that has not yet seen the
  // new file in project.files and so would delete it. withSourceLock() must
  // serialize the two so prune only ever runs once ingest has landed (or not
  // at all yet), never in between.
  const uploads = require('./uploads.cjs');
  const f = fixture();
  const project = f.addProject('P');
  const workspace = f.workspace;
  const bytes = Buffer.from('synthetic upload contents, not a real Diary prompt');

  const uploadOp = f.store.withSourceLock(project, async () => {
    // Simulate the route: ingest writes the original to disk, then the route
    // commits it into project.files, all inside the lock.
    await new Promise((r) => setTimeout(r, 10));
    const file = await uploads.ingest(workspace, project, 'note.txt', bytes, {});
    project.files = [...(project.files || []), file];
    return file;
  });
  // A second request's delete-triggered prune, queued behind the upload via the same lock.
  const pruneOp = f.store.withSourceLock(project, async () => {
    uploads.prune(workspace, project);
  });

  const file = await uploadOp;
  await pruneOp;

  const dir = uploads.directory(workspace, project.id);
  assert.ok(fs.existsSync(path.join(dir, file.attachment.id)), 'the freshly ingested original survives a queued concurrent prune');
  assert.equal(project.files.some((x) => x.name === 'note.txt'), true);
});

test('getProject self-heals a pre-#352 standalone chat context stuck on manual, but never a real choice', () => {
  const f = fixture();
  // Simulates a project persisted before #352 was fixed: diaryExtras.newProject() forced
  // routing:'manual' on every standalone chat's shadow context object, and nobody ever chose it
  // (no routingChosen — that flag is new, set only by the routing PATCH).
  const stale = { id: 'cowork-chat-context-abc', name: 'Chat attachments abc', routing: 'manual', toolboxes: ['core'] };
  f.workspace.projects.push(stale);
  assert.equal(f.store.getProject('cowork-chat-context-abc').routing, 'auto', 'inherited default is healed to Auto');
  assert.equal(f.workspace.saved > 0, true, 'the heal is persisted so it does not have to rerun forever');

  // A real explicit choice (routingChosen set, however it got there) must never be reverted.
  const chosen = { id: 'cowork-chat-context-xyz', name: 'Chat attachments xyz', routing: 'manual', routingChosen: true, toolboxes: ['core'] };
  f.workspace.projects.push(chosen);
  assert.equal(f.store.getProject('cowork-chat-context-xyz').routing, 'manual', 'an explicit Manual choice stays Manual');

  // The Diary project's own manual default (unrelated id shape) is never touched by this heal.
  const diary = { id: 'cowork-diary-extras', name: 'Diary attachments', routing: 'manual', toolboxes: ['core'] };
  f.workspace.projects.push(diary);
  assert.equal(f.store.getProject('cowork-diary-extras').routing, 'manual');

  // Once healed, a second read must not need to heal again (idempotent, and routingChosen is not
  // required to stay Auto — only Manual needs the explicit-choice guard).
  const savedBefore = f.workspace.saved;
  f.store.getProject('cowork-chat-context-abc');
  assert.equal(f.workspace.saved, savedBefore, 'already-Auto reads do not trigger a re-save');
});

test('withSourceLock is keyed by project id, so a rebuilt project object still waits for the lock (#217)', async () => {
  const f = fixture();
  const project = f.addProject('P');
  const rebuilt = { ...project }; // what a reload of the project list hands the next request
  f.workspace.projects.splice(0, 1, rebuilt);
  const order = [];
  const first = f.store.withSourceLock(project, async () => { await new Promise((r) => setTimeout(r, 20)); order.push('old-object'); });
  const second = f.store.withSourceLock(rebuilt, async () => { order.push('new-object'); });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['old-object', 'new-object'], 'the second operation queued behind the first');
});

test('withSourceLock is re-entrant for the same project and never deadlocks (#217)', async () => {
  const f = fixture();
  const project = f.addProject('P');
  const result = await Promise.race([
    f.store.withSourceLock(project, () => f.store.withSourceLock({ ...project }, async () => 'inner ran')),
    new Promise((resolve) => setTimeout(() => resolve('deadlocked'), 500)),
  ]);
  assert.equal(result, 'inner ran');
  // A sibling (not nested) operation still waits for the outer one.
  const order = [];
  const outer = f.store.withSourceLock(project, async () => { await f.store.withSourceLock(project, async () => order.push('nested')); await new Promise((r) => setTimeout(r, 10)); order.push('outer-done'); });
  const sibling = f.store.withSourceLock(project, async () => order.push('sibling'));
  await Promise.all([outer, sibling]);
  assert.deepEqual(order, ['nested', 'outer-done', 'sibling']);
  await assert.rejects(f.store.withSourceLock({}, async () => 1), /needs a project with an id/);
});

test('withSourceLock keys differ per tenant: the same project id in another workspace does not wait (#217)', async () => {
  const f = fixture();
  const project = f.addProject('P');
  const order = [];
  let release;
  const held = f.store.withSourceLock(project, () => new Promise((r) => { release = r; }));
  const originalUser = f.workspace.userId;
  f.workspace.userId = 'u2';
  const other = f.store.withSourceLock({ id: project.id }, async () => order.push('other tenant'));
  f.workspace.userId = originalUser;
  await other;
  assert.deepEqual(order, ['other tenant']);
  release(); await held;
});

test('saveChats skips ids held by another list of the workspace (#755)', async () => {
  const f = fixture();
  const a = f.addProject('A'), b = f.addProject('B');
  b.chats = [{ id: 'in-b', updatedAt: 1 }];
  f.workspace.freeChats.push({ id: 'free-1', updatedAt: 1 });
  const skipped = f.store.saveChats(a.id, [{ id: 'in-b' }, { id: 'free-1' }, { id: 'new-a' }]);
  assert.deepEqual(a.chats.map((c) => c.id), ['new-a']);
  assert.deepEqual(skipped.sort(), ['free-1', 'in-b'], 'the dropped ids are reported (#765)');
  assert.deepEqual(f.store.saveChats(a.id, [{ id: 'new-a' }]), [], 'nothing skipped, nothing reported');
  assert.deepEqual([...f.store.chatIdsElsewhere(null)].sort(), ['in-b', 'new-a']);
});

// Public moves and wrapper retired; Rust owns metadata/transaction tests.
test('Node project store exports no duplicate move writer or delegate',()=>{
 const f=fixture();assert.equal(f.store.moveChat,undefined);
});
