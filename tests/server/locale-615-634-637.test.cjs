'use strict';
// #615 (round 9: the coding harness and the unavailable reasons), #634 (the Stopped placeholder is
// language-neutral), #635 (preferences are an external store), #636 (byte sizes in the locale's units)
// and #637 (the Diary in the phone-layout preview). Loads the real catalogues and the small pure modules
// from source, like locale-615-626-628.test.cjs. Everything read from disk is under the web client's src/ (src/shared and src/v2).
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
const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');

const core = load('shared/i18n/core');
const FILES = { 'de-DE': 'DE_DE', 'es-ES': 'ES_ES', 'fr-FR': 'FR_FR', 'it-IT': 'IT_IT', 'nb-NO': 'NB_NO', 'nl-NL': 'NL_NL', 'pt-BR': 'PT_BR', 'sv-SE': 'SV_SE' };
for (const [locale, name] of Object.entries(FILES)) core.registerCatalogue(locale, load(`shared/i18n/${locale}`)[name]);
const EN = load('shared/i18n/en-GB').EN_GB;
const LOCALES = ['en-GB', ...Object.keys(FILES)];
const tFor = (locale) => Object.assign((key, params) => core.translate(locale, key, params), { locale });
const plain = (s) => s.replace(/[  ]/g, ' ');

// ── #615: the coding harness and the reasons, worded by code ────────────────────────────────────────
const { toolboxCopy, isInAppBox, toolReasonText, toolDescriptionText, TOOL_REASON_CODES, CODE_TOOL_NAMES, TOOLBOX_LABEL_IDS, TOOLBOX_DESCRIPTION_IDS } = load('shared/toolbox-copy');

test('#615 the coding harness box is an in-app box, worded by id, even from a server that omits the flag', () => {
  assert.ok(TOOLBOX_LABEL_IDS.includes('code') && TOOLBOX_DESCRIPTION_IDS.includes('code'));
  assert.equal(isInAppBox({ source: 'code' }), true);
  assert.equal(isInAppBox({ source: 'code', inApp: false }), false, 'an explicit flag wins');
  const box = { id: 'code', label: 'Coding harness', description: 'Read, edit and run commands in a registered repository. Every edit and command asks first.', source: 'code', inApp: true };
  for (const locale of Object.keys(FILES)) {
    const copy = toolboxCopy(tFor(locale), box);
    assert.notEqual(copy.label, box.label, `${locale} label`);
    assert.notEqual(copy.description, box.description, `${locale} description`);
  }
});

test('#615 every reason the server sends has a code, and every code a catalogue string in every locale', () => {
  const { REASONS } = require('../../server/toolboxes-permitted.cjs');
  assert.deepEqual(Object.keys(REASONS).sort(), [...TOOL_REASON_CODES].sort(), 'the client knows exactly the codes the server sends');
  for (const code of TOOL_REASON_CODES) {
    // The web client dropped the old "Cowork" name from its English words (noevia-web cf3c005c, #2600); the server's fallback sentence may still
    // carry it until the server and the Rust front say "Task" too, so compare with the old name mapped. Anything else must match exactly.
    assert.equal(EN[`tools.reason.${code}`], REASONS[code].replace(/\ba Cowork task\b/g, 'a task').replace(/\bCowork\b/g, 'Task'), `English catalogue text matches the server fallback for ${code}`);
    for (const locale of Object.keys(FILES)) assert.notEqual(core.translate(locale, `tools.reason.${code}`), EN[`tools.reason.${code}`], `${locale} ${code}`);
  }
  for (const name of CODE_TOOL_NAMES) for (const locale of Object.keys(FILES)) assert.ok(core.translate(locale, `toolbox.tool.${name}`) && core.translate(locale, `toolbox.tool.${name}`) !== `toolbox.tool.${name}`, `${locale} ${name}`);
});

test('#615 a reason is worded from its code; an unknown code or none keeps the server text; only the harness tools are re-worded', () => {
  const de = tFor('de-DE');
  assert.equal(toolReasonText(de, 'codeNeedsCowork', 'Switch this session to Cowork to use the coding harness.'), core.translate('de-DE', 'tools.reason.codeNeedsCowork'));
  assert.equal(toolReasonText(de, 'a-future-code', 'Server words'), 'Server words');
  assert.equal(toolReasonText(de, null, 'Server words'), 'Server words');
  assert.equal(toolReasonText(de, null, null), null);
  assert.equal(toolDescriptionText(de, 'code', true, 'edit_file', 'Change files on a task branch.'), core.translate('de-DE', 'toolbox.tool.edit_file'));
  assert.equal(toolDescriptionText(de, 'diary', true, 'diary_read', 'Server words'), 'Server words', 'an MCP tool keeps its server wording');
  assert.equal(toolDescriptionText(de, 'code', false, 'edit_file', 'Theirs'), 'Theirs', 'a box that is not in-app is never re-worded');
});

test('#615 the tool catalogue type carries the server\'s inApp flag, which toolboxCopy reads', () => {
  // The classic composer menu (ToolCatalogue.tsx) is gone; the v2 + menu is checked in locale-615-626-628.test.cjs.
  assert.match(read('src/shared/tool-catalogue.ts'), /inApp\?: boolean/);
});

// ── #634: the Stopped placeholder ────────────────────────────────────────────────────────────────
const { STOPPED_SENDER, LEGACY_STOPPED_BODIES, isStoppedPlaceholder, messageBodyText, senderLabelText } = load('shared/chat-labels');

test('#634 a stopped reply is stored as a token and worded when drawn, in the language active then', () => {
  const stopped = { role: 'assistant', senderLabel: STOPPED_SENDER, content: '' };
  assert.equal(STOPPED_SENDER, 'Stopped');
  assert.equal(isStoppedPlaceholder(stopped), true);
  for (const locale of LOCALES) assert.equal(messageBodyText(tFor(locale), stopped), core.translate(locale, 'chat.stopped.content'), locale);
  assert.equal(messageBodyText(tFor('en-GB'), stopped), 'Stopped before a reply was written.');
  // The same stored reply reads differently in each language, with nothing language-specific stored.
  assert.notEqual(messageBodyText(tFor('de-DE'), stopped), messageBodyText(tFor('en-GB'), stopped));
});

test('#634 a reply saved by the old build (the sentence itself as the body) is recognised in every locale', () => {
  for (const locale of LOCALES) {
    const saved = { role: 'assistant', senderLabel: STOPPED_SENDER, content: core.translate(locale, 'chat.stopped.content') };
    assert.equal(isStoppedPlaceholder(saved), true, `${locale} row`);
    assert.equal(messageBodyText(tFor('fr-FR'), saved), core.translate('fr-FR', 'chat.stopped.content'), `${locale} row drawn in French`);
    assert.ok(LEGACY_STOPPED_BODIES.includes(core.translate(locale, 'chat.stopped.content')), `${locale}: the list must hold the catalogue's sentence — keep the old one when the text changes`);
  }
});

test('#634 only a stopped assistant reply with no real content is a placeholder', () => {
  const t = tFor('de-DE');
  assert.equal(isStoppedPlaceholder({ role: 'assistant', senderLabel: 'Assistant · Stopped', content: '' }), true);
  assert.equal(isStoppedPlaceholder({ role: 'assistant', senderLabel: STOPPED_SENDER, content: 'A partial answer the model had written.' }), false);
  // #1447: Stop during the thinking phase. The Stop handler labels a thinking-only reply Stopped exactly
  // when the body draws it as the Stopped placeholder (its thinking is drawn on its own); a reply labelled
  // Stopped with an empty body, or a placeholder that never gets the label, is the #1447 bug.
  const app = read('src/v2/data/use-chat.ts');
  const labelsStopped = /patchReply\(replyId, \(m\) => \(m\.content \? \{ \.\.\.m, stopped: true \} : \{ \.\.\.m, senderLabel: STOPPED_SENDER \}\)\)/.test(app);
  assert.ok(labelsStopped, 'the v2 Stop handler labels a reply with no content Stopped');
  const thinkingOnly = { role: 'assistant', senderLabel: STOPPED_SENDER, content: '', reasoning: 'thought before Stop' };
  assert.equal(isStoppedPlaceholder(thinkingOnly), labelsStopped, 'a thinking-only reply is the placeholder exactly when Stop labels it');
  if (labelsStopped) assert.equal(messageBodyText(t, thinkingOnly), core.translate('de-DE', 'chat.stopped.content'));
  assert.equal(isStoppedPlaceholder({ role: 'assistant', senderLabel: STOPPED_SENDER, content: 'A partial answer.', reasoning: 'thought before Stop' }), false, 'an answer after thinking is kept');
  assert.equal(isStoppedPlaceholder({ role: 'assistant', senderLabel: 'Auto (fast)', content: '' }), false, 'an empty reply that was not stopped is not one');
  assert.equal(isStoppedPlaceholder({ role: 'user', senderLabel: STOPPED_SENDER, content: '' }), false);
  assert.equal(isStoppedPlaceholder({ role: 'assistant', senderLabel: STOPPED_SENDER, content: 'x', error: true }), false);
  assert.equal(messageBodyText(t, { role: 'assistant', senderLabel: 'Auto (fast)', content: 'Hello' }), 'Hello');
  assert.equal(senderLabelText(t, STOPPED_SENDER), core.translate('de-DE', 'chat.stopped.sender'), 'the sender label still maps through the catalogue');
});

test('#634 Stop no longer writes a translated sentence into the message', () => {
  const app = read('src/v2/data/use-chat.ts');
  assert.match(app, /senderLabel: STOPPED_SENDER/);
  assert.doesNotMatch(app, /translateNow\('chat\.stopped\.content'\)/);
  // The saved history the server replays to the model drops an empty body, so a stopped reply is no longer replayed as a sentence.
  assert.match(read('server/chat.cjs'), /typeof h\.content === 'string' && h\.content\)/);
});

// ── #635: every component re-reads the preferences ──────────────────────────────────────────────
test('#635 useAccountPreferences reads an external store, so no component can miss the account\'s answer', () => {
  const src = read('src/shared/user-preferences.ts');
  assert.match(src, /useSyncExternalStore\(subscribePreferences, currentPreferences, currentPreferences\)/);
  assert.doesNotMatch(src, /useState\(/, 'a useState copy taken at render is what missed the update');
  assert.match(src, /export function currentPreferences\(\): AccountPreferences \{ return current; \}/, 'the snapshot is the stored object, stable until the preferences change');
});

// ── #636: byte sizes ────────────────────────────────────────────────────────────────────────────
const nf = load('shared/number-format');

test('#636 binary units have locale names: Kio/Mio/Gio/Tio in French, IEC symbols elsewhere', () => {
  for (const [locale, gib, kib] of [['fr-FR', 'Gio', 'Kio'], ['fr-CA', 'Gio', 'Kio'], ['de-DE', 'GiB', 'KiB'], ['en-GB', 'GiB', 'KiB'], ['es-ES', 'GiB', 'KiB'], [undefined, 'GiB', 'KiB']]) {
    assert.equal(nf.binaryUnitLabel('GiB', locale), gib, String(locale));
    assert.equal(nf.binaryUnitLabel('KiB', locale), kib, String(locale));
  }
  assert.equal(nf.binaryUnitLabel('B', 'fr-FR'), 'o');
  assert.equal(plain(nf.formatBinaryUnit(6.64, 'GiB', 'fr-FR')), '6,64 Gio');
  assert.equal(plain(nf.formatBinaryUnit(6.64, 'GiB', 'de-DE')), '6,64 GiB');
  assert.equal(nf.formatBinaryUnit(6.64, 'GiB', 'en-GB'), '6.64 GiB');
  assert.equal(plain(nf.formatBinaryUnit(32, 'KiB', 'fr-FR', 0)), '32 Kio');
  assert.equal(plain(nf.formatBinaryUnit(14, 'GiB', 'fr-FR', { max: 2 })), '14 Gio');
  assert.equal(plain(nf.formatBinaryBytes(1.5 * 1024 ** 3, 'fr-FR')), '1,5 Gio');
  assert.equal(plain(nf.formatBinaryBytes(2 * 1024, 'de-DE')), '2 KiB');
  assert.equal(plain(nf.formatBinaryBytes(0, 'en-GB')), '0 B');
});

test('#636 decimal sizes use the locale unit, and formatBytes reaches terabytes', () => {
  assert.equal(plain(nf.formatSizeUnit(3.3, 'GB', 'fr-FR', 1)), '3,3 Go');
  assert.equal(plain(nf.formatSizeUnit(3.3, 'GB', 'de-DE', 1)), '3,3 GB');
  assert.equal(plain(nf.formatSizeUnit(5.3, 'TB', 'fr-FR', 1)), '5,3 To');
  assert.equal(plain(nf.formatBytes(5.3 * 1024 ** 4, 'fr-FR')), '5,3 To');
  assert.equal(plain(nf.formatBytes(7.3 * 1024 ** 4, 'de-DE')), '7,3 TB');
  assert.equal(plain(nf.formatBytes(5.3 * 1024 ** 4, 'en-GB')), '5.3 TB');
});

test('#636 a size the server only sent as text is localised as a fallback: number and unit', () => {
  const s = (text, locale) => plain(nf.localizeSizeText(text, locale));
  assert.equal(s('5.3 TB', 'fr-FR'), '5,3 To');
  assert.equal(s('139.7 GB', 'fr-FR'), '139,7 Go');
  assert.equal(s('652 KB', 'fr-FR'), '652 ko');
  assert.equal(s('10.5 MB/s', 'fr-FR'), '10,5 Mo/s');
  assert.equal(s('14 GiB', 'fr-FR'), '14 Gio');
  assert.equal(s('512 B', 'fr-FR'), '512 o');
  assert.equal(s('5.3 TB', 'de-DE'), '5,3 TB');
  assert.equal(s('5.3 TB', 'en-GB'), '5.3 TB');
  assert.equal(s('1m', 'fr-FR'), '1m', 'a duration keeps going through the leading-number path');
  assert.equal(s('—', 'fr-FR'), '—');
  assert.equal(s('3 GBs', 'fr-FR'), '3 GBs', 'only a whole unit word counts');
});

test('#636 no models-segment string prints a byte unit after a placeholder: the code formats the whole size', () => {
  const models = ['en-GB', ...Object.keys(FILES)];
  for (const locale of models) {
    const src = read(`src/shared/i18n/models/${locale}.ts`);
    const bad = [...src.matchAll(/\{\w+\}[\s  ]*(?:GiB|GB|TB|MB|KiB)\b/g)].map((m) => m[0]);
    assert.deepEqual(bad, [], `${locale}: ${bad}`);
  }
  // The two static labels that name their unit in brackets follow the locale.
  assert.match(read('src/shared/i18n/models/fr-FR.ts'), /'mm\.filters\.size': "Taille du fichier \(Go\)"/);
  assert.match(read('src/shared/i18n/models/fr-FR.ts'), /'mm\.fit\.memory': "Mémoire disponible \(Gio\)"/);
  // The skill upload hint carries the limit as a parameter in every locale.
  for (const locale of LOCALES) assert.match(read(`src/shared/i18n/${locale}.ts`), /'projects\.skills\.addOptional': .*\{limit\}/, locale);
  assert.doesNotMatch(read('src/shared/i18n/fr-FR.ts'), /32 KiB/);
});

test('#636 the shared Models helpers format sizes through the locale helpers', () => {
  const mm = read('src/shared/models/mm.ts');
  assert.match(mm, /export const gib = .*formatBinaryUnit\(n, 'GiB', appLocale\(\), digits\)/);
  assert.match(mm, /export const human = \(text: string\) => localizeSizeText\(text, appLocale\(\)\)/);
});

test('#636 the skill limit the client shows is the server limit', () => {
  const server = read('server/instruction-skills.cjs').match(/const MAX_BODY = (\d+);/);
  assert.ok(server, 'server/instruction-skills.cjs no longer declares MAX_BODY');
  assert.equal(Number(server[1]), 32768);
  // The client half: v2 owns the limit text in skills-model.ts (SKILL_LIMIT) and the "How to add" hint passes it into the
  // projects.skill.toolboxes sentence ("The file can be up to {limit}"). The number shown must be the server's MAX_BODY.
  const client = read('src/v2/lib/skills-model.ts').match(/export const SKILL_LIMIT = '(\d+) (KB|KiB)';/);
  assert.ok(client, 'src/v2/lib/skills-model.ts no longer exports SKILL_LIMIT as "<n> KB"');
  assert.equal(Number(client[1]) * 1024, Number(server[1]), `the client says ${client[0]} but the server accepts ${server[1]} bytes`);
  assert.match(read('src/v2/surfaces/ProjectSkills.tsx'), /t\('projects\.skill\.toolboxes', \{ limit: SKILL_LIMIT \}\)/, 'the hint no longer passes SKILL_LIMIT');
  assert.match(read('src/v2/i18n/projects/en-GB.ts'), /"projects\.skill\.toolboxes": "[^"]*\{limit\}/, 'the hint sentence lost its {limit}');
});

// ── #637: the Diary in the phone preview ─────────────────────────────────────────────────────────
test('#637 the Layout note names the Diary in every locale', () => {
  const words = { 'en-GB': /Models and the Diary/, 'de-DE': /Modelle und Tagebuch/, 'es-ES': /el Diario/, 'fr-FR': /le Journal/, 'it-IT': /il Diario/, 'nb-NO': /og Dagbok/, 'nl-NL': /en Dagboek/, 'pt-BR': /o Diário/, 'sv-SE': /och Dagbok/ };
  for (const [locale, re] of Object.entries(words)) assert.match(read(`src/shared/i18n/settings/${locale}.ts`), new RegExp(`'appearance\\.layout\\.descDesktop': [^\\n]*${re.source}`), locale);
});
