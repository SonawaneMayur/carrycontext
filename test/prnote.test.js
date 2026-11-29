// "Why these changes" for pull requests: built from the handoff and decision log, configurable
// section by section, capped, sanitized, and saved as a git note only when asked (never pushed).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sandbox, hasGit, git } = require('./helpers/env');
const { writeClaude } = require('./helpers/sessions');
const { FAKE_SECRETS } = require('./helpers/fakeSecrets');

const env = sandbox();
// git notes makes a commit, which needs an identity.
Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });
const { DEFAULTS, normalizeConfig } = require('../src/core/config');
const h = require('../src/core/handoff');
const d = require('../src/core/decisions');
const { buildPrBody, writeGitNote } = require('../src/core/prnote');
const { getProvider } = require('../src/providers');
test.after(() => env.cleanup());

const CLI = path.join(__dirname, '..', 'bin', 'carrycontext.js');
const noKey = async () => undefined;
const prNotes = (over = {}) => normalizeConfig({ ...DEFAULTS, prNotes: { ...DEFAULTS.prNotes, ...over, sections: { ...DEFAULTS.prNotes.sections, ...(over.sections || {}) } } });

/** A git project on `feature/cache` whose session decided things, ran a failing test, and claimed success. */
async function branchWithWork() {
  const cwd = env.project({ git: true, branch: 'main' });
  git(cwd, 'checkout', '-q', '-b', 'feature/cache');
  const turns = [
    { role: 'user', text: 'Add a response cache to the API.', branch: 'feature/cache' },
    { role: 'assistant', text: 'Added the cache.', edits: [path.join(cwd, 'src', 'cache.js')], branch: 'feature/cache' },
    { role: 'user', text: 'Always invalidate the cache on writes. Never cache error responses.', branch: 'feature/cache' },
    { role: 'assistant', text: 'All tests pass.', commands: [{ cmd: 'npm test', exit: 1 }], branch: 'feature/cache' },
  ];
  const file = writeClaude(cwd, 'pr', turns, { title: 'API cache' });
  await h.updateHandoff({ cwd, sessions: [{ adapter: getProvider('claude'), ref: { provider: 'claude', id: 'pr', path: file, updatedAt: Date.now() } }], trigger: 't', config: DEFAULTS, getApiKey: noKey });
  return cwd;
}

test('goal, decisions from the log, verification with contradicted claims, and open next steps', { skip: !hasGit }, async () => {
  const cwd = await branchWithWork();
  const { text, branch, cut } = buildPrBody(cwd, prNotes());
  assert.equal(branch, 'feature/cache');
  assert.equal(cut, false);
  assert.match(text, /^## Why these changes\n\n_From the CarryContext handoff for `feature\/cache`: what was decided and checked while the work was done\._/);
  assert.match(text, /\*\*Goal:\*\* Add a response cache to the API\./);
  assert.match(text, /### Decisions\n\n- Always invalidate the cache on writes\. _\(\d{4}-\d\d-\d\d · user request\)_\n- Never cache error responses\. _\(/);
  assert.match(text, /_Decision log: 2 entries, none changed since written\._/);
  assert.match(text, /### Verification\n\n\d+ verified, \d+ unverified, [1-9]\d* contradicted \(claims checked against git and recorded command results\)\n- ❌/);
  assert.match(text, /### Still open\n\n- ❌/);
  assert.doesNotMatch(text, /All tests pass\./, 'no transcript text, only what was recorded about it');
});

test('every section can be switched off, and a long body is cut at a line break', { skip: !hasGit }, async () => {
  const cwd = await branchWithWork();
  const only = buildPrBody(cwd, prNotes({ sections: { goal: false, verification: false, nextSteps: false } })).text;
  assert.match(only, /### Decisions/);
  assert.doesNotMatch(only, /Goal:|### Verification|### Still open/);
  const none = buildPrBody(cwd, prNotes({ sections: { goal: false, decisions: false, verification: false, nextSteps: false } })).text;
  assert.equal(none.split('\n\n').length, 2, 'just the heading and the note');

  const short = buildPrBody(cwd, prNotes({ maxChars: 500 }));
  assert.equal(short.cut, true);
  assert.ok(short.text.length <= 501);
  assert.match(short.text, /\n\n_…shortened; the full list is in the handoff\._\n$/);
});

test('a changed decision log is flagged, and without a log the handoff\'s decisions are used', { skip: !hasGit }, async () => {
  const cwd = await branchWithWork();
  const log = d.logFile(cwd, 'feature/cache');
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace('error responses', 'anything'));
  assert.match(buildPrBody(cwd, prNotes()).text, /_⚠️ Decision log: entry 2 was changed after it was written\._/);
  fs.rmSync(log);
  const fallback = buildPrBody(cwd, prNotes()).text;
  assert.match(fallback, /### Decisions\n\n- Always invalidate the cache on writes\. _\(\d{4}-\d\d-\d\d · feature\/cache · user request\)_/);
  assert.doesNotMatch(fallback, /Decision log:/);
});

test('secrets and home paths never reach a PR body', { skip: !hasGit }, async () => {
  const cwd = await branchWithWork();
  d.appendDecisions(cwd, DEFAULTS, 'feature/cache', [{ text: 'temp', source: 's' }]);
  // Even when a log entry was written by hand, bypassing sanitizing.
  const file = d.logFile(cwd, 'feature/cache');
  fs.appendFileSync(file, JSON.stringify({ v: 1, seq: 99, ts: new Date().toISOString(), branch: 'feature/cache', text: `Deploy with ${FAKE_SECRETS['aws-access-key']} from ${env.home}/deploy`, source: 'x' }) + '\n');
  const { text } = buildPrBody(cwd, prNotes());
  assert.ok(!text.includes(FAKE_SECRETS['aws-access-key']));
  assert.ok(!text.includes(env.home));
  assert.match(text, /\[REDACTED:aws-access-key\] from ~\/deploy/);
});

test('no handoff yet: a clear error', () => {
  assert.throws(() => buildPrBody(env.project(), prNotes()), /No handoff yet\. Save a session first/);
});

test('git note: saved on HEAD in its own ref, replaced on the next save, never pushed', { skip: !hasGit }, async () => {
  const cwd = await branchWithWork();
  const res = writeGitNote(cwd, 'first', 'carrycontext');
  assert.equal(res.ref, 'refs/notes/carrycontext');
  assert.equal(res.push, 'git push origin refs/notes/carrycontext');
  assert.match(res.commit, /^[0-9a-f]{12}$/);
  writeGitNote(cwd, 'second version', 'carrycontext');
  assert.equal(git(cwd, 'notes', '--ref=carrycontext', 'show', 'HEAD'), 'second version');
  assert.equal(git(cwd, 'notes', 'list'), '', 'the default notes ref is untouched');
  assert.equal(git(cwd, 'remote'), '');
  assert.throws(() => writeGitNote(cwd, 'x', '../../evil'), /Not a usable notes ref name/);
  assert.throws(() => writeGitNote(cwd, 'x', '--exec=sh'), /Not a usable notes ref name/);
  assert.throws(() => writeGitNote(cwd, 'x', 'carrycontext', 'no-such-commit'), /No commit "no-such-commit"/);
  assert.throws(() => writeGitNote(env.project(), 'x', 'carrycontext'), /No commit "HEAD"/);
});

test('an invalid notes ref in the settings falls back to the default', () => {
  assert.equal(prNotes({ notesRef: '../x' }).prNotes.notesRef, 'carrycontext');
  assert.equal(prNotes({ notesRef: 'team.why' }).prNotes.notesRef, 'team.why');
});

test('CLI: pr-body prints the section; --git-note also saves it and says how to push', { skip: !hasGit }, async () => {
  const cwd = await branchWithWork();
  const run = (...args) => execFileSync(process.execPath, [CLI, ...args, '--cwd', cwd], { encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(run('pr-body'), /^## Why these changes/);
  assert.match(run('pr-body', '--branch', 'feature/cache'), /feature\/cache/);
  const out = execFileSync(process.execPath, [CLI, 'pr-body', '--git-note', '--cwd', cwd], { encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /^## Why these changes/);
  assert.match(git(cwd, 'notes', '--ref=carrycontext', 'show', 'HEAD'), /^## Why these changes/);
});
