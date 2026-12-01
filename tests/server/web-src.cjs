'use strict';
// Loads a module of the web client (noevia-web src/, laid out beside server/ and tests/ in the assembled tree) from source: transpiled,
// then run in a fresh vm context. Relative imports (./x, ../y) are loaded the same way from the same tree; a package import must be
// named in `stubs`. Not a test file (the runner only picks *.test.cjs).
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const SRC = path.join(__dirname, '../../src');
const OPTIONS = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX };

function resolveFile(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`web-src: cannot resolve ${spec} from ${path.relative(SRC, from)}`);
}

/** The module at src/<rel> (e.g. 'shared/source-status.ts'). `stubs` answers package imports by name; `globals` are extra sandbox globals. */
function loadWebModule(rel, { stubs = {}, globals = {} } = {}) {
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const module_ = { exports: {} };
    cache.set(file, module_);
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: OPTIONS, fileName: file }).outputText;
    const require_ = (spec) => {
      if (/^\.\.?\//.test(spec)) return load(resolveFile(file, spec));
      if (spec in stubs) return stubs[spec];
      throw new Error(`web-src: unexpected import ${spec} in ${path.relative(SRC, file)}`);
    };
    vm.runInNewContext(code, { exports: module_.exports, module: module_, require: require_, Intl, URL, URLSearchParams, console, ...globals });
    return module_.exports;
  };
  return load(path.join(SRC, rel));
}

module.exports = { loadWebModule, SRC };
