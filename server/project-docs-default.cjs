'use strict';
// #659: the Project documents toolbox id. A project that holds uploaded files gets this box once,
// when uploads first appear in it; that default is applied by the Rust front, which creates projects
// and takes their uploads (crates/server-projects lifecycle.rs). Node only reads the id: the chat's
// Automatic head (chat.cjs) and the permitted view (toolboxes-permitted.cjs).
const BOX = 'project-docs';

module.exports = { BOX };
