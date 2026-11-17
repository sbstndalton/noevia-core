const test = require('node:test');
const { createStubStore } = require('../tests/server/project-store-stub.cjs');
const assert = require('node:assert/strict');
// A project's icon and colour are normalised by the Rust front's create and config routes
// (crates/server-projects lifecycle.rs appearance); the workspace keeps what it stored.
test('identity persists across workspace reloads and stays private to its owner', async t => {
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
 const {createWorkspaceStore}=require('./workspace.cjs');
 const {createSecretStore}=require('./secrets.cjs');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'cowork-identity-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const provider={id:'default',label:'Default',baseUrl:'http://localhost',apiKey:''};
 const store=createWorkspaceStore(root,provider,createSecretStore(root), { projectStore: createStubStore(root) });
 const owner='aaaaaaaa-1111-4111-8111-111111111111';
 const ws=store.get(owner);
 ws.projects.push({id:'project',name:'Test',icon:'terminal',color:'#579fe5'});
 await ws.saveProjects();
 const reloaded=createWorkspaceStore(root,provider,createSecretStore(root), { projectStore: createStubStore(root) });
 assert.equal(reloaded.get(owner).projects[0].icon,'terminal');
 assert.equal(reloaded.get(owner).projects[0].color,'#579fe5');
 assert.equal(reloaded.get('bbbbbbbb-2222-4222-8222-222222222222').projects.length,0);
});
