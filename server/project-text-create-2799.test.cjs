'use strict';
// noevia#2799: project_create_file (writeProjectTextFile without expectName) with storage connected is
// create-only: a file of that name already in storage that no sync has listed yet is refused, never
// overwritten. The Rust front's write (NOEVIA_RUST_PROJECT_WRITE) refuses with the same words
// (noevia-rs crates/server-projects/src/text_write.rs exists_in_storage).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectStore } = require('./projects.cjs');

const ROOT = 'noevia projects';

function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noevia-2799-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = {
    dir, userId: 'qa-user', projects: [], freeChats: [],
    saveProjects() {}, saveFreeChats() {},
    historyPath: (id) => path.join(dir, `${id}.json`),
    assetDir: (id) => path.join(dir, 'project-assets', id),
  };
  // Storage as a server that honours If-None-Match answers it (storage-client.cjs writeFile: 412 → 'changed').
  const objects = new Map();
  const writes = [];
  const storageClient = {
    isBrowsable: () => true,
    createFolder: async () => {},
    writeFile: async (_conn, p, bytes, opts = {}) => {
      writes.push({ path: p, opts });
      if (opts.ifNoneMatch === '*' && objects.has(p)) throw Object.assign(new Error(`"${p}" changed in storage before it could be written (412)`), { status: 409, code: 'changed' });
      objects.set(p, Buffer.from(bytes).toString('utf8'));
      return { etag: `"qa-etag-${writes.length}"`, created: true };
    },
  };
  const store = createProjectStore({
    fs, path,
    rag: { indexProjectFile: async () => ({ ok: true, stored: 1, embedded: 1 }), deleteProjectFile() {} },
    storageClient,
    documentSources: { prune() {}, directory: () => path.join(dir, 'project-documents', 'qa') },
    authService: { getStorage: () => ({ kind: 'webdav', url: 'http://storage.invalid/' }) },
    currentWorkspace: () => workspace,
    PROJECTS: workspace.projects, FREE_CHATS: workspace.freeChats,
    PROJECT_ROOT_FOLDER: ROOT,
    createProjectFolder: async (_s, _c, root, project) => `${root}/${project.name}`,
  });
  const folder = `${ROOT}/QA Create`;
  const project = { id: 'qa-create-project', name: 'QA Create', projectFolder: folder, sourceFolders: [folder], files: [], chats: [] };
  workspace.projects.push(project);
  return { store, project, objects, writes, folder };
}

test('a create over a file of its name already in storage is refused and leaves that file', async (t) => {
  const w = world(t);
  const theirs = `${w.folder}/Text/qa-notes.md`;
  w.objects.set(theirs, 'QA the user\'s own file');
  await assert.rejects(w.store.writeProjectTextFile(w.project, 'qa-notes.md', 'QA model text'),
    (err) => err.message === `"${theirs}" already exists in this project's storage and noevia has not read it, so it was not overwritten. Nothing was saved. Sync this project's Sources, then try again.`);
  assert.equal(w.objects.get(theirs), 'QA the user\'s own file');
  assert.deepEqual(w.writes, [{ path: theirs, opts: { ifNoneMatch: '*' } }]);
  assert.deepEqual(w.project.files, [], 'nothing listed');
});

test('a create of a new name is written create-only and listed', async (t) => {
  const w = world(t);
  const file = await w.store.writeProjectTextFile(w.project, 'qa-other.md', 'QA text');
  assert.equal(file.name, `${w.folder}/Text/qa-other.md`);
  assert.deepEqual(w.writes, [{ path: `${w.folder}/Text/qa-other.md`, opts: { ifNoneMatch: '*' } }]);
  assert.equal(w.objects.get(`${w.folder}/Text/qa-other.md`), 'QA text');
  assert.deepEqual(w.project.files.map((f) => f.name), [`${w.folder}/Text/qa-other.md`]);
});
