// The documents in docs/ (see docs/README.md): each starts with front matter, current ones describe
// this minor version, every link between them resolves, public ones never link to the private
// folders, every source path the architecture names exists, and the ADR and design indexes are
// complete. The cheat sheet and the lineage spec keep their own format and are left out.
//
// A docs/ folder listed in .git/info/exclude is private: it exists only on the computer where it is
// listed, so its names come from that file and never from the repo. Every check works without them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const docs = path.join(root, 'docs');
const pkg = require('../package.json');
const KEPT = new Set(['CHEATSHEET.md', 'LINEAGE.md']);
const PRIVATE = privateFolders();

/** The docs/ folders this clone's .git/info/exclude lists (worktrees share the main one's). */
function privateFolders() {
  try {
    // Read instead of checking first: .git is a folder in a clone and a "gitdir:" file in a worktree.
    let gitDir = path.join(root, '.git');
    let pointer = null;
    try { pointer = fs.readFileSync(gitDir, 'utf8'); } catch (e) { if (e.code !== 'EISDIR') throw e; }
    if (pointer) {
      gitDir = path.resolve(root, pointer.match(/^gitdir:\s*(.+)$/m)[1].trim());
      try { gitDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return fs.readFileSync(path.join(gitDir, 'info', 'exclude'), 'utf8').split('\n')
      .map((line) => line.trim().match(/^\/?docs\/([^/*!#\s]+)\/?$/))
      .filter(Boolean)
      .map((m) => m[1]);
  } catch {
    return []; // no git folder (a source archive): nothing private here
  }
}

const posix = (rel) => rel.split(path.sep).join('/');
// Design documents keep their own opening note; their status is in architecture/design/README.md.
const isDesign = (rel) => /^architecture\/design\/(?!README\.md$)/.test(posix(rel));
const isAdr = (rel) => /^architecture\/adr\/\d{4}-/.test(posix(rel));
const isPrivate = (rel) => PRIVATE.includes(posix(rel).split('/')[0]);

/** Every .md under docs/, as paths relative to docs/, except the ones kept in their own format. */
function documents(dir = docs) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return documents(full);
    return e.name.endsWith('.md') && !KEPT.has(path.relative(docs, full)) ? [path.relative(docs, full)] : [];
  });
}
const read = (rel) => fs.readFileSync(path.join(docs, rel), 'utf8');
const withoutCode = (text) => text.replace(/```[\s\S]*?```/g, '');

/** The front matter's `key: value` lines, quotes removed; null when the file has none. */
function frontMatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  return Object.fromEntries(m[1].split('\n').map((l) => l.match(/^([a-z_]+):\s*(.*)$/)).filter(Boolean).map(([, k, v]) => [k, v.replace(/^"(.*)"$/, '$1')]));
}

/** GitHub's anchor for a heading. */
const slug = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const anchors = (text) => new Set(withoutCode(text).split('\n').filter((l) => /^#{1,6} /.test(l)).map((l) => slug(l.replace(/^#+ /, ''))));

test('every document starts with front matter: audience, owner, status, last reviewed, version', () => {
  const files = documents().filter((r) => !isDesign(r));
  assert.ok(files.filter((r) => !isPrivate(r)).length >= 10, 'the public documents are missing');
  for (const rel of files) {
    const fm = frontMatter(read(rel));
    assert.ok(fm, `${rel}: no front matter at the top`);
    if (isAdr(rel)) {
      assert.match(fm.status || '', /^(proposed|accepted|deprecated|superseded by \d{4})$/, `${rel}: ADR status`);
      assert.match(fm.date || '', /^\d{4}-\d{2}-\d{2}$/, `${rel}: ADR date`);
      continue;
    }
    for (const key of ['audience', 'owner', 'describes']) assert.ok(fm[key], `${rel}: front matter has no ${key}`);
    assert.match(fm.status || '', /^(draft|current|superseded)$/, `${rel}: status`);
    assert.match(fm.last_reviewed || '', /^\d{4}-\d{2}-\d{2}$/, `${rel}: last_reviewed`);
  }
});

test('documents that are current or draft describe this minor version', () => {
  const minor = pkg.version.split('.').slice(0, 2).join('.');
  for (const rel of documents().filter((r) => !isDesign(r) && !isAdr(r))) {
    const fm = frontMatter(read(rel)) || {};
    const version = fm.describes?.match(/CarryContext (\d+\.\d+)/)?.[1];
    if (fm.status === 'superseded' || !version) continue;
    assert.equal(version, minor, `${rel} describes ${fm.describes}, but this is ${pkg.version}: review it, then set describes and last_reviewed`);
  }
});

test('every link between documents resolves, anchors included, and public ones skip the private folders', () => {
  for (const rel of documents()) {
    for (const [, target] of withoutCode(read(rel)).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue; // https:, mailto:
      const [file, anchor] = target.split('#');
      const resolved = file ? path.resolve(path.dirname(path.join(docs, rel)), file) : path.join(docs, rel);
      const into = path.relative(docs, resolved);
      if (!isPrivate(rel)) assert.ok(into.startsWith('..') || !isPrivate(into), `${rel}: public document links to private ${target}`);
      assert.ok(fs.existsSync(resolved), `${rel}: broken link ${target}`);
      if (anchor && resolved.endsWith('.md')) assert.ok(anchors(fs.readFileSync(resolved, 'utf8')).has(anchor), `${rel}: no heading for #${anchor} in ${file || rel}`);
    }
  }
});

test('every source path the architecture documents name exists', () => {
  // Not design documents: a plan names files it will create, or that were renamed after it shipped.
  for (const rel of documents().filter((r) => r.startsWith('architecture') && !isDesign(r))) {
    for (const [, p] of read(rel).matchAll(/`((?:src|bin|test|evals|scripts)\/[^`\s<>*]*)`/g)) {
      assert.ok(fs.existsSync(path.join(root, p)), `${rel}: ${p} no longer exists`);
    }
  }
});

test('the ADR index lists every decision record', () => {
  const dir = path.join(docs, 'architecture', 'adr');
  const index = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
  const records = fs.readdirSync(dir).filter((f) => /^\d{4}-.+\.md$/.test(f));
  assert.ok(records.length, 'no decision records');
  for (const f of records) assert.ok(index.includes(`(${f})`), `the ADR index doesn't link ${f}`);
});

test('the design index lists every design document, with a status', () => {
  const dir = path.join(docs, 'architecture', 'design');
  const index = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md')) {
    const row = index.split('\n').find((l) => l.startsWith(`| [${f}](${f})`));
    assert.ok(row, `the design index doesn't list ${f}`);
    assert.match(row, /\| (Proposed|In progress|History|Dropped) \|/, `${f}: no status in the design index`);
  }
});
