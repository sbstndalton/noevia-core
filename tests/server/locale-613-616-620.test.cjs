'use strict';
// #613 #614 #615 #616 #620 (live tester round 7): the words the interface printed in English on a
// German or French page, the French "1 définis" plural, and the label cut that lost a space.
// Loads the catalogues and the small pure modules from source, the way i18n.test.cjs does.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');

const SRC = path.join(__dirname, '../../src');
const cache = {};
function load(file) {
  file = path.posix.normalize(file);
  if (cache[file]) return cache[file];
  const exports_ = {}; cache[file] = exports_;
  const code = ts.transpileModule(fs.readFileSync(path.join(SRC, file + '.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const here = path.posix.dirname(file);
  vm.runInNewContext(code, { exports: exports_, Intl, Map, Number, Object, console, Promise,
    require: (m) => { if (!/^\.\.?\//.test(m)) throw Error('unexpected import ' + m); return load(path.posix.join(here, m)); } });
  return exports_;
}

const core = load('shared/i18n/core');
load('shared/i18n/models/index');
core.registerCatalogue('de-DE', load('shared/i18n/de-DE').DE_DE);
core.registerCatalogue('fr-FR', load('shared/i18n/fr-FR').FR_FR);
core.registerSegment('models', 'de-DE', load('shared/i18n/models/de-DE').DE_DE_MODELS);
core.registerSegment('models', 'fr-FR', load('shared/i18n/models/fr-FR').FR_FR_MODELS);
const EN = load('shared/i18n/en-GB').EN_GB;
const EN_MODELS = load('shared/i18n/models/en-GB').EN_GB_MODELS;
const tFor = (locale) => (key, params) => core.translate(locale, key, params);
const { toolboxCopy, TOOLBOX_DESCRIPTION_IDS, TOOLBOX_LABEL_IDS } = load('shared/toolbox-copy');
const { formatNumber } = load('shared/number-format');

test('#613 French and other singular forms of the Advanced group counter', () => {
  assert.equal(core.translatePlural('fr-FR', 'mm.editor.set', 1), '1 défini');
  assert.equal(core.translatePlural('fr-FR', 'mm.editor.set', 0), '0 défini', 'French treats 0 as singular');
  assert.equal(core.translatePlural('fr-FR', 'mm.editor.set', 2), '2 définis');
  assert.equal(core.translatePlural('de-DE', 'mm.editor.set', 1), '1 gesetzt');
  assert.equal(core.translatePlural('en-GB', 'mm.editor.set', 1), '1 set');
  assert.ok(!('mm.editor.set' in EN_MODELS), 'the old single form is gone');
});

test('#616 route descriptions are catalogue strings by role id, the server sends those ids, and scores use the locale decimal separator', () => {
  const de = tFor('de-DE'), fr = tFor('fr-FR');
  const ids = Object.keys(EN).filter((k) => k.startsWith('chat.route.desc.')).map((k) => k.slice('chat.route.desc.'.length));
  assert.ok(ids.length >= 3, ids.join());
  for (const id of ids) {
    assert.notEqual(de(`chat.route.desc.${id}`), EN[`chat.route.desc.${id}`], `${id} is not English in German`);
    assert.notEqual(fr(`chat.route.desc.${id}`), EN[`chat.route.desc.${id}`], `${id} is not English in French`);
  }
  assert.equal(de('chat.route.desc.fast'), 'Begrüßungen, Dank oder eine einzeilige sachliche Antwort');
  assert.equal(formatNumber(0.5894, 'de-DE', { max: 4 }), '0,5894');
  assert.equal(formatNumber(0.1361, 'fr-FR', { max: 4 }), '0,1361');
  assert.equal(formatNumber(0.5894, 'en-GB', { max: 4 }), '0.5894');
  // The server sends these ids with English descriptions; the ids are what the client keys on.
  const router = fs.readFileSync(path.join(__dirname, '../../server/system-one-router.cjs'), 'utf8');
  for (const id of ids) assert.match(router, new RegExp(`id: '${id}'`));
});

test('#615 built-in toolsets are worded from the catalogue by box id; third-party boxes keep the server text', () => {
  const fr = tFor('fr-FR'), de = tFor('de-DE');
  const core_ = { id: 'core', source: 'builtin', label: 'Core', description: "Always-safe built-ins: the server clock, and full reads of this project's knowledge files." };
  assert.equal(toolboxCopy(de, core_).label, 'Kern');
  assert.match(toolboxCopy(fr, core_).description, /horloge du serveur/);
  assert.equal(toolboxCopy(tFor('en-GB'), core_).description, core_.description, 'English is the server text');
  const mcp = { id: 'core', source: 'mcp', label: 'Core', description: 'A third-party server described it this way.' };
  assert.deepEqual({ ...toolboxCopy(de, mcp) }, { label: mcp.label, description: mcp.description });
  const unknown = { id: 'brand-new-box', source: 'builtin', label: 'Brand new', description: 'Not in the catalogue yet.' };
  assert.deepEqual({ ...toolboxCopy(de, unknown) }, { label: 'Brand new', description: 'Not in the catalogue yet.' });
  const nc = { id: 'nextcloud-notes', source: 'builtin', label: 'Nextcloud Notes', description: 'Search, read, create and edit notes.' };
  assert.equal(toolboxCopy(de, nc).label, 'Nextcloud Notes', 'a product name is not translated');
  assert.equal(toolboxCopy(de, nc).description, 'Notizen durchsuchen, lesen, erstellen und bearbeiten.');
  for (const id of TOOLBOX_DESCRIPTION_IDS) assert.ok(`toolbox.desc.${id}` in EN, `toolbox.desc.${id}`);
  for (const id of TOOLBOX_LABEL_IDS) assert.ok(`toolbox.label.${id}` in EN, `toolbox.label.${id}`);
});

test('#615 every built-in toolbox the server defines has a translated description, and English matches the server text', () => {
  const manifest = fs.readFileSync(path.join(__dirname, '../../server/mcp-toolbox-manifest.cjs'), 'utf8');
  const toolboxes = fs.readFileSync(path.join(__dirname, '../../server/toolboxes.cjs'), 'utf8');
  const ids = [...manifest.matchAll(/^ {4}id: '([\w-]+)',/gm)].map((m) => m[1]);
  assert.ok(ids.length >= 20, `found ${ids.length} manifest boxes`);
  for (const id of [...ids, 'core']) assert.ok(TOOLBOX_DESCRIPTION_IDS.includes(id), `${id} has no description key`);
  for (const [id, label] of [...manifest.matchAll(/^ {4}id: '([\w-]+)',[\s\S]*?^ {4}label: '([^']*)',[\s\S]*?^ {4}description: (?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"),/gm)].map((m) => [m[1], m[3] ?? m[4]])) {
    assert.equal(EN[`toolbox.desc.${id}`], label.replace(/\\'/g, "'"), `English toolbox.desc.${id} matches the server description`);
  }
  assert.match(toolboxes, /description: 'Always-safe built-ins: the server clock, and full reads of this project\\'s knowledge files\.'/);
  assert.equal(EN['toolbox.desc.core'], "Always-safe built-ins: the server clock, and full reads of this project's knowledge files.");
});

test('#615 the offline banner and the Auto pill are catalogue strings, and the v2 tools menu words toolsets from the catalogue', () => {
  // The offline sentence keeps the Settings link where the language puts it.
  for (const locale of ['de-DE', 'fr-FR', 'en-GB']) assert.match(core.translate(locale, 'chat.offline.check', { settings: '@@' }), /@@/);
  assert.equal(core.translate('de-DE', 'composer.autoFastSmart'), 'Auto (Schnell/Smart)');
  // The + menu of the v2 composer words in-app toolsets through toolboxCopy (the classic ComposerActions and ToolCatalogue are gone).
  assert.match(fs.readFileSync(path.join(SRC, 'v2/components/ToolsMenu.tsx'), 'utf8'), /toolboxCopy\(sharedT, /);
});

test('#614 the Instruction Skills strings are in the English catalogue and translated', () => {
  // The classic InstructionSkills.tsx block is gone with the classic UI; its catalogue strings remain for the shared modules.
  const de = tFor('de-DE');
  assert.ok(Object.keys(EN).filter((k) => k.startsWith('projects.skills.')).length >= 25);
  assert.equal(de('projects.skills.heading', { count: 1 }), 'Anweisungs-Skills (1)');
  assert.equal(de('projects.skills.status.review'), 'Prüfung erforderlich');
  assert.equal(de('projects.skills.origin.publishedOn', { publisher: 'X', path: ' (a/b)', date: '2026-09-01' }), 'Veröffentlicht von X (a/b), am 2026-09-01 kopiert');
  assert.equal(tFor('fr-FR')('projects.skills.disable'), 'Désactiver');
});
