// @ts-check
// CarryContext ships with zero npm runtime execution. These tests check the shipped source
// (src/, bin/, media/ -- everything .vscodeignore does not exclude) for npm dependencies, for
// require/import specifiers that would pull in an npm package, for npm commands written into
// shipped scripts, and for HTML that loads remote scripts or styles.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules, isBuiltin } = require('node:module');

const ROOT = path.join(__dirname, '..');

// The only shipped places allowed to write an npm command, matched by file + pattern (not line number).
const NPM_COMMAND_ALLOWLIST = [
  {
    file: 'src/core/tasks/collect.js',
    pattern: /npm (test|run \$\{s\})/,
    reason: 'Run checks: runs the user\'s own project scripts, only after a modal confirmation showing each script (src/features/tasks.js runChecks).',
  },
];
// Shipped per .vscodeignore (which excludes test, docs, evals, scripts, .github, ...) and package.json
// `main`/`bin`. package.json has no `files` field, so everything not ignored ships.
const SHIPPED_DIRS = ['src', 'bin', 'media'];
const SKIP_DIRS = new Set(['node_modules', '.vscode-test', '.git', 'test']);

/** Recursively list files under the shipped dirs whose names match `ext`. */
function walk(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), exts, out);
    } else if (entry.isFile() && exts.some((e) => entry.name.endsWith(e))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function shippedFiles(exts) {
  const files = [];
  for (const d of SHIPPED_DIRS) {
    const abs = path.join(ROOT, d);
    if (fs.existsSync(abs)) walk(abs, exts, files);
  }
  return files.sort();
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');

/** Each line of a file, 1-based, as [lineNumber, text]. */
function lines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').map((text, i) => [i + 1, text]);
}

const isEmptyField = (v) => v === undefined || (Array.isArray(v) ? v.length === 0 : typeof v === 'object' && v !== null && Object.keys(v).length === 0);

test('package.json declares no npm runtime dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    assert.ok(isEmptyField(pkg[field]), `package.json "${field}" must be absent or empty, found: ${JSON.stringify(pkg[field])}`);
  }
});

test('every shipped require/import resolves to a relative path, a built-in, or vscode', () => {
  const builtins = new Set(builtinModules);
  // require('x'), import('x') anywhere on a line; static `import ... from 'x'` / `export ... from 'x'` /
  // `import 'x'` only at the start of a line, so prose such as "text from "x"" in a comment is ignored.
  const specifiers = [
    /\brequire\s*\(\s*(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"]+)\1/g,
    /^\s*(?:import|export)\b[^'";]*?\bfrom\s*(['"])([^'"]+)\1/,
    /^\s*import\s*(['"])([^'"]+)\1/,
  ];
  const bad = [];
  for (const file of shippedFiles(['.js', '.mjs', '.cjs'])) {
    for (const [lineNo, text] of lines(file)) {
      const matches = specifiers.flatMap((re) => [...text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))]);
      for (const m of matches) {
        const spec = m[2];
        if (spec.startsWith('./') || spec.startsWith('../')) continue;
        if (spec === 'vscode') continue;
        if (spec.startsWith('node:')) {
          const bare = spec.slice('node:'.length);
          if (isBuiltin(spec) || builtins.has(bare) || builtins.has(bare.split('/')[0])) continue;
        } else if (builtins.has(spec) || builtins.has(spec.split('/')[0])) {
          continue;
        }
        bad.push(`${rel(file)}:${lineNo}: ${spec}`);
      }
    }
  }
  assert.deepEqual(bad, [], `non-built-in, non-relative specifiers in shipped code:\n  ${bad.join('\n  ')}`);
});

test('no shipped script runs or writes an npm/npx command', () => {
  // Comment lines are skipped; code and string/template literals are both checked.
  const npmCommand = /\bnpx\s|\bnpm\s+(?:install|i|exec|run|ci)(?:\s|$)/;
  const bad = [];
  for (const file of shippedFiles(['.js', '.mjs', '.cjs', '.sh'])) {
    for (const [lineNo, text] of lines(file)) {
      const t = text.trimStart();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('#')) continue;
      if (npmCommand.test(text) && !NPM_COMMAND_ALLOWLIST.some((a) => a.file === rel(file) && a.pattern.test(text))) bad.push(`${rel(file)}:${lineNo}: ${t.trim()}`);
    }
  }
  assert.deepEqual(bad, [], `npm/npx commands in shipped scripts:\n  ${bad.join('\n  ')}`);
});

test('shipped HTML loads no remote scripts or stylesheets', () => {
  const remoteScript = /<script\b[^>]*\bsrc\s*=\s*["']?(?:https?:|\/\/)/i;
  const remoteLink = /<link\b[^>]*\bhref\s*=\s*["']?(?:https?:|\/\/)/i;
  const bad = [];
  for (const file of shippedFiles(['.html'])) {
    for (const [lineNo, text] of lines(file)) {
      if (remoteScript.test(text) || remoteLink.test(text)) bad.push(`${rel(file)}:${lineNo}: ${text.trim()}`);
    }
  }
  assert.deepEqual(bad, [], `remote scripts or stylesheets in shipped HTML:\n  ${bad.join('\n  ')}`);
});
