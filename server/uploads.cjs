'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const documents = require('./documents.cjs');
const docx = require('./docx.cjs');
const sources = require('./document-sources.cjs');
const storage = require('./storage-client.cjs');
const uploadSniff = require('./upload-sniff.cjs');
const { CAP, classify, validate, decodeText } = uploadSniff;
const GROUPS = ['Documents', 'Images', 'Text', 'Other'];
const images = { '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.gif':'image/gif' };
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
function directory(workspace, id) { return path.join(workspace.dir, 'project-uploads', hash(String(id))); }
function original(workspace, id, file) {
  if (!/^[a-f0-9]{64}$/.test(file.attachment?.id || '')) throw new Error('Original not available');
  return path.join(directory(workspace, id), file.attachment.id);
}
/** The name ingest stores an upload under: its storage path with a connection, else the plain name.
 *  Exported so an in-place edit can check, before writing, that this is the file it means (#648). */
/** #1805: `folderPath` is the folder a folder import found the file in (`docs/api`), kept inside the
 *  type group so two same-named files in different subfolders never meet. Canonical (folder-import.cjs). */
function destinationFor(project, name, { connection, remotePath, folderPath } = {}) {
  const rel = folderPath ? `${folderPath}/${name}` : name;
  return remotePath || (connection ? `${project.projectFolder}/${classify(name)}/${rel}` : rel);
}
async function ingest(workspace, project, name, bytes, { connection, source, remotePath, folderPath, progress = () => {}, storageImpl = storage, extractDocx = docx.extract, ifMatch, ifNoneMatch, created, ocrBudget } = {}) {
  workspace.assertActive?.();
  // #1864: a PDF synced from storage (remotePath) is not an upload: its size is bounded by
  // PROJECT_DOCUMENT_READ_BYTES when it is read, and it is extracted in page ranges. The upload checks
  // (name, type, content) still run, on its first 25 MB; everything else keeps the upload cap.
  const syncedPdf = !!remotePath && /\.pdf$/i.test(name) && bytes.length > CAP
    && bytes.length <= require('./source-limits.cjs').documentLimits().readBytes;
  validate(name, syncedPdf ? bytes.subarray(0, CAP) : bytes);
  const group = classify(name), mime = bytes.length <= 8 * 1024 * 1024 ? images[path.extname(name).toLowerCase()] : undefined;
  const fullName = destinationFor(project, name, { connection, remotePath, folderPath });
  const previous = (project.files || []).find(f => f.name === fullName);
  // #1805: one place for the project limits (source-limits.cjs, env-configurable).
  const full = !previous && require('./source-limits.cjs').refusal(project.files, name, { imagesHeld: mime ? (project.assets || []).length : 0 });
  if (full) throw Object.assign(new Error(full.message), { status: 400, code: full.code });
  workspace.assertActive?.();
  progress('Saving original');
  const id = hash(bytes), dir = directory(workspace, project.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, id + '.' + crypto.randomUUID());
  fs.writeFileSync(temp, bytes, { mode: 0o600 }); fs.renameSync(temp, path.join(dir, id));
  let file = { name: fullName, content: '' };
  let state = 'stored', reason, reasonId, reasonParams, readerVersion;
  if (documents.isDocument(name)) {
    progress('Extracting PDF text / OCR');
    file = await sources.ingest(workspace, project.id, fullName, bytes, previous, ocrBudget ? { ocrBudget } : undefined);
    state = file.document.state;
  } else if (/\.docx$/i.test(name)) {
    progress('Reading DOCX body text and tables');
    if (previous?.attachment?.id === id && previous.attachment.readerVersion === docx.VERSION && previous.content) {
      file.content = previous.content; state = previous.attachment.state;
      reason = previous.attachment.reason; reasonId = previous.attachment.reasonId; readerVersion = docx.VERSION;
    } else try {
      const result = await extractDocx(bytes);
      if (!result.text.trim()) throw Object.assign(Error('No body text was recovered from this DOCX. The original is kept.'), { reasonId: 'docxEmpty' });
      reasonId = 'docxPartial';
      reason = 'DOCX body text and tables only; layout, images, headers, footers, comments and footnotes are not interpreted.';
      file.content = (`[${reason}]\n\n` + result.text).slice(0,200000);
      state = 'partial'; readerVersion = docx.VERSION;
      if (result.truncated || result.text.length + reason.length + 4 > 200000) { reason += ' Text extraction limit reached.'; reasonId = 'docxPartialLimit'; }
    } catch (err) { reason = String(err.message || 'DOCX reader unavailable').slice(0,300); reasonId = err.reasonId; }
  } else if (group === 'Text') {
    const decoded = decodeText(bytes);
    if (decoded) {
      file.content = decoded.text.slice(0, 200000);
      state = bytes.length > 200000 ? 'partial' : decoded.encoding === 'utf-8' ? 'ready' : 'partial';
      if (decoded.encoding !== 'utf-8') { reasonId = 'encoding'; reasonParams = { encoding: decoded.encoding }; }
      if (decoded.encoding !== 'utf-8') reason = `Not valid UTF-8; read as ${decoded.encoding}. Characters outside that encoding may be wrong — re-save the file as UTF-8 if anything looks mangled.`;
    } else {
      state = 'stored';
      reasonId = 'binaryText';
      reason = 'This file is not readable as text — it looks like binary data despite its extension. The original is kept.';
    }
  } else if (mime) state = 'vision';
  // The remote write comes LAST among the steps that can fail (#1653). Extraction (PDF text/OCR, DOCX) only
  // reads `bytes`, so running it first means a failure there leaves nothing in storage: before, the file was
  // written first and a throw while reading it left an unrecorded remote file that a retry then met as a 409.
  // The If-None-Match / If-Match guarantee is untouched: the PUT is still conditional and still the only write.
  // The extraction result is cached by content, so a retry or a lost 409 race does not redo the OCR.
  // Limit: a server that ignores If-None-Match (a generic WebDAV such as nginx dav; Nextcloud honours it) would
  // overwrite a file that is in storage but not yet synced. There is no safe client-side fix: a PROPFIND
  // before the PUT only narrows the window, and noevia does not hold a lock on someone else's storage.
  if (connection && !remotePath) {
    progress('Saving to Nextcloud / storage');
    await storageImpl.createFolder(connection, `${project.projectFolder}/${group}`);
    // #1805: each level of a folder import's subfolder, outermost first (MKCOL needs the parent).
    if (folderPath && connection.kind !== 's3') {
      let at = `${project.projectFolder}/${group}`;
      for (const segment of folderPath.split('/')) { at += `/${segment}`; await storageImpl.createFolder(connection, at); }
    }
    workspace.assertActive?.();
    const written = await (ifMatch !== undefined ? storageImpl.writeFile(connection, fullName, bytes, { ifMatch })
      : ifNoneMatch !== undefined ? storageImpl.writeFile(connection, fullName, bytes, { ifNoneMatch })
      : storageImpl.writeFile(connection, fullName, bytes));
    // #1664: only a create-only write made a file that nothing else owns yet; an edit or replace
    // (If-Match / plain PUT) overwrote a recorded file, which a later failure must never delete.
    if (ifNoneMatch === '*' && written && written.created === true && written.etag) {
      const record = { connection, path: fullName, etag: written.etag, storageImpl };
      if (created && typeof created === 'object') Object.assign(created, record);
      try { return finish(); }
      catch (err) { await discardCreated(record); if (created) delete created.etag; throw err; }
    }
  }
  return finish();
  function finish() {
  workspace.assertActive?.();
  file.attachment = { id, bytes: bytes.length, group, state, ...(reason ? {reason} : {}), ...(reasonId ? {reasonId} : {}), ...(reasonParams ? {reasonParams} : {}), ...(readerVersion ? {readerVersion} : {}), ...(group === 'Images' && bytes.length > 8 * 1024 * 1024 ? { reason: 'Original stored; resize below 8 MB for model image input.', reasonId: 'imageTooLarge', reasonParams: undefined } : {}) };
  if (source || connection) file.source = source || project.projectFolder;
  // Replacing a vision image with a stored-only original must also retire its
  // old model input. Otherwise chat silently describes the previous bytes.
  // The replaced asset is retired, not forgotten: prune() keeps its bytes while a chat still
  // references its id (#218).
  refreshShared(workspace);
  retire(project, (project.assets || []).filter(a => a.sourceName === fullName));
  project.assets = (project.assets || []).filter(a => a.sourceName !== fullName);
  if (mime) {
    const assetId = 'img-' + hash(fullName + ':' + id).slice(0,40);
    fs.mkdirSync(workspace.assetDir(project.id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(workspace.assetDir(project.id), assetId), bytes, { mode: 0o600 });
    file.attachment.assetId = assetId;
    project.assets.push({ id: assetId, name, mime, bytes: bytes.length, sourceName: fullName, storagePath: file.source ? fullName : undefined });
  }
  return file;
  }
}
/** #1664: remove a file a create-only write just made, after a later step failed, so the retry
 *  does not meet a 409 and save a "(2)" copy. Conditional on the write's ETag (If-Match), so a file
 *  edited since, or written by someone else, is kept. Best effort: never throws, so the caller's
 *  original error is what surfaces. Takes the record ingest fills in through `created`. */
async function discardCreated(record) {
  if (!record || !record.connection || !record.path || !record.etag) return { deleted: false, reason: 'no-etag' };
  const impl = record.storageImpl || storage;
  if (typeof impl.discardWritten !== 'function') return { deleted: false, reason: 'unsupported' };
  try {
    const result = await impl.discardWritten(record.connection, record.path, record.etag);
    if (!result || !result.deleted) console.warn(`[uploads] could not remove unrecorded upload "${record.path}" (${result?.reason || 'unknown'})`);
    return result || { deleted: false };
  } catch (err) {
    console.warn(`[uploads] could not remove unrecorded upload "${record.path}": ${err?.message || err}`);
    return { deleted: false, reason: 'error' };
  }
}
// Image assets that left project.assets (replaced or their source removed). They are no longer
// model input, but a chat transcript may still name one; such an asset keeps its bytes and stays
// readable until no chat of the project mentions it (#218).
function retire(project, assets) {
  if (!assets.length) return;
  const known = new Set((project.retiredAssets || []).map(a => a.id));
  project.retiredAssets = [...(project.retiredAssets || []), ...assets.filter(a => a && a.id && !known.has(a.id)).map(a => ({ ...a, retiredAt: Date.now() }))];
}
// Asset ids named anywhere in this project's chat transcripts. Only called when an image is
// about to be deleted, and reads each transcript once.
function referencedAssets(workspace, project, candidates) {
  const found = new Set();
  if (!candidates.length || typeof workspace.historyPath !== 'function') return found;
  for (const chat of project.chats || []) {
    const chatId = chat && typeof chat === 'object' ? chat.id : chat;
    if (typeof chatId !== 'string' || !chatId) continue;
    let text;
    try { text = fs.readFileSync(workspace.historyPath(chatId), 'utf8'); } catch { continue; }
    for (const id of candidates) if (!found.has(id) && text.includes(id)) found.add(id);
    if (found.size === candidates.length) break;
  }
  return found;
}
// M4 (rust-projects.cjs): while projects.json is shared with the Rust front, re-read it before
// filtering a project's image lists, so a writer that awaited (ingest) filters the current lists.
// Refreshes the held project object in place; the save after still merges under the lock.
function refreshShared(workspace) {
  if (workspace && workspace.projectsFile && Array.isArray(workspace.projects)) workspace.projectsFile.refresh(workspace.projects);
}
// noevia#2798: `present` ({ uploads: Set, assets: Set, victims: [] }, when given) is what the caller
// listed before its marker check (project-operations.cjs): only those names may go, and they are handed
// back in `victims` for the caller to remove (removeUnlessBusy) instead of removed here.
function prune(workspace, project, present) {
  refreshShared(workspace);
  const dir = directory(workspace, project.id);
  if (fs.existsSync(dir)) {
    const keep = new Set((project.files || []).map(f => f.attachment?.id).filter(Boolean));
    for (const name of fs.readdirSync(dir)) {
      if (keep.has(name)) continue;
      if (!present) fs.rmSync(path.join(dir, name), { force: true });
      else if (present.uploads.has(name)) present.victims.push(path.join(dir, name));
    }
  }
  const live = new Set((project.files || []).map(f => f.name));
  retire(project, (project.assets || []).filter(a => a.sourceName && !live.has(a.sourceName)));
  project.assets = (project.assets || []).filter(a => !a.sourceName || live.has(a.sourceName));
  if (workspace.assetDir) {
    const assetDir = workspace.assetDir(project.id);
    const current = new Set(project.assets.map(a => a.id));
    const names = fs.existsSync(assetDir) ? fs.readdirSync(assetDir).filter(n => !current.has(n) && (!present || present.assets.has(n))) : [];
    const referenced = referencedAssets(workspace, project, names);
    project.retiredAssets = (project.retiredAssets || []).filter(a => referenced.has(a.id));
    if (!project.retiredAssets.length) delete project.retiredAssets;
    for (const name of names) {
      if (referenced.has(name)) continue;
      if (present) present.victims.push(path.join(assetDir, name));
      else fs.rmSync(path.join(assetDir, name), { force: true });
    }
  } else delete project.retiredAssets;
}
module.exports = { CAP, GROUPS, directory, classify, validate, destinationFor, ingest, discardCreated, original, prune };
