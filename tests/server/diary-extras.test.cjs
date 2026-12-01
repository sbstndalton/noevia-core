'use strict';
// The server half of the Diary assistant's optional extras (server/diary-extras.cjs): extras off never adds context, the
// reference block is framed and bounded, internal projects are never listed. The classic client half (src/diary-extras.ts,
// prepareDiaryExtras) was removed with the classic UI (noevia-web #157); the v2 Diary extras tab (src/v2/surfaces/DiaryExtras.tsx)
// has no optional-inference exchange, and noevia-web's own tests/client/v2-diary*.test.cjs cover that screen.
const test = require('node:test'), assert = require('node:assert/strict');
const server = require('../../server/diary-extras.cjs');
test('extras off never adds optional context', () => {
  for (const enabled of [undefined, false, 'true', 1]) assert.equal(server.reference({ extrasEnabled: enabled, extraContext: 'untrusted' }), '');
});
test('optional context is framed as untrusted and bounded', () => {
  const framed=server.reference({extrasEnabled:true,extraContext:'x'.repeat(20000)});assert.equal(framed.length,12000);assert.match(framed,/^<untrusted kind="Diary attachment excerpts">[\s\S]*<\/untrusted>$/);
});
test('internal contexts have no optional tools by default and free chats remain distinct', () => {
  assert.equal('newProject' in server, false, 'the Rust front makes the project (#2206)');
  assert.notEqual(server.chatProjectId('c-one'),server.chatProjectId('c-two'));
  assert.equal(server.chatProjectId('../other'),null);
  assert.equal(server.internalProject({id:server.PROJECT_ID}),true);
  assert.equal(server.internalProject({id:'normal-project'}),false);
  assert.equal(server.internalProject({id:'specialist-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}),true, 'a coworker\'s backing project is never listed (#2446)');
  assert.equal(server.internalProject({id:'my-specialist-notes'}),false);
});
