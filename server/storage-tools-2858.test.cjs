'use strict';
// noevia#2858: the in-app storage file tools are listed by noevia's own MCP server and boxed by the
// manifest only when the deployment offers them (NOEVIA_RUST_STORAGE_TOOLS with NOEVIA_RUST_MCP_CALLS);
// the Rust front answers them, this process refuses them. tests/fixtures/storage-tools.v1.json is the
// same file noevia-rs pins its crates/storage-tools tool table and box line to.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createInternalTools } = require('./mcp-internal-tools.cjs');
const { catalogueOf, writeToolNames } = require('./mcp-internal.cjs');
const { buildToolboxManifest } = require('./mcp-toolbox-manifest.cjs');

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tests', 'fixtures', 'storage-tools.v1.json'), 'utf8'));
const NAMES = FIXTURE.tools.map((t) => t.name);
const isStorage = (name) => name.startsWith('storage_');

test('off (today): no storage tool is listed and no storage box is built', () => {
  for (const ports of [{}, { storageTools: false }, { storageTools: 'true' }, { storageTools: 1 }]) {
    assert.deepEqual(Object.keys(createInternalTools(ports)).filter(isStorage), [], JSON.stringify(ports));
  }
  for (const diaryMcpWrite of [false, true]) {
    assert.equal(buildToolboxManifest({ diaryMcpWrite }).some((b) => b.id === 'storage-files'), false);
    assert.deepEqual(buildToolboxManifest({ diaryMcpWrite, storageTools: false }), buildToolboxManifest({ diaryMcpWrite }));
  }
  assert.throws(() => buildToolboxManifest({ diaryMcpWrite: false, storageTools: 'yes' }), TypeError);
});

test('on: the server lists exactly the crate\'s six tools, and the three writes are writes', () => {
  const definitions = createInternalTools({ storageTools: true });
  const listed = catalogueOf(definitions).filter((t) => isStorage(t.name));
  assert.deepEqual(listed, FIXTURE.tools);
  const writes = [...writeToolNames(definitions)].filter(isStorage).sort();
  assert.deepEqual(writes, FIXTURE.tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort());
  // The other tools are unchanged.
  const others = (d) => catalogueOf(d).filter((t) => !isStorage(t.name));
  assert.deepEqual(others(definitions), others(createInternalTools({})));
});

test('on: this process never runs a storage tool', async () => {
  const definitions = createInternalTools({ storageTools: true });
  for (const name of NAMES) {
    await assert.rejects(definitions[name].handler({ path: 'QA/a.md' }, { userId: 'qa-user' }), /not available on this server right now/);
  }
});

test('on: the storage box follows the project documents box, its writes outside reads', () => {
  for (const diaryMcpWrite of [false, true]) {
    const off = buildToolboxManifest({ diaryMcpWrite });
    const on = buildToolboxManifest({ diaryMcpWrite, storageTools: true });
    const docs = off.findIndex((b) => b.id === 'project-docs');
    assert.ok(docs >= 0);
    assert.deepEqual(on.filter((b) => b.id !== 'storage-files'), off);
    assert.deepEqual(on[docs + 1], FIXTURE.box);
    for (const t of FIXTURE.tools) assert.equal(FIXTURE.box.reads.includes(t.name), t.annotations.readOnlyHint, t.name);
  }
});
