// The append-only decision log: written on every handoff save, never rewritten, and any later
// change to it shows up when it is verified.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sandbox, hasGit, git, read, readBackup } = require('./helpers/env');
const { writeClaude } = require('./helpers/sessions');
const { FAKE_SECRETS } = require('./helpers/fakeSecrets');

const env = sandbox();
const { DEFAULTS } = require('../src/core/config');
const h = require('../src/core/handoff');
const d = require('../src/core/decisions');
const { backup } = require('../src/core/backup');
const { getProvider } = require('../src/providers');
test.after(() => env.cleanup());

const config = (over = {}) => ({ ...DEFAULTS, ...over });
const noKey = async () => undefined;
const claudeSession = (file) => ({ adapter: getProvider('claude'), ref: { provider: 'claude', id: path.basename(file, '.jsonl'), path: file, updatedAt: Date.now() } });
const CLI = path.join(__dirname, '..', 'bin', 'carrycontext.js');
const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });

const lines = (file) => read(file).trim().split('\n');
const rewrite = (file, fn) => fs.writeFileSync(file, fn(lines(file)).join('\n') + '\n');

test('entries chain: each one carries the hash of the one before, and verifies', () => {
  const cwd = env.project();
  const written = d.appendDecisions(cwd, config(), null, [{ text: 'Use pnpm instead of npm', source: 'user request' }, { text: 'Keep handoffs out of git', source: 'llm' }], { session: 'claude:abc', trigger: 't' });
  assert.equal(written.length, 2);
  assert.equal(written[0].seq, 1);
  assert.equal(written[0].prev, '0'.repeat(64));
  assert.equal(written[1].prev, written[0].hash);
  assert.match(written[1].hash, /^[0-9a-f]{64}$/);
  const file = d.logFile(cwd, null);
  assert.equal(file, path.join(cwd, '.carrycontext', 'decisions.jsonl'));
  assert.deepEqual(d.verifyLog(file), { count: 2, intact: true });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0, 'only you can read it');
});

test('a decision already in the log (same words) is not added again, and empty text never is', () => {
  const cwd = env.project();
  d.appendDecisions(cwd, config(), null, [{ text: 'Use pnpm instead of npm.', source: 'a' }]);
  const again = d.appendDecisions(cwd, config(), null, [{ text: 'use PNPM instead of npm', source: 'b' }, { text: '   ', source: 'c' }, { text: 'Ship on Fridays', source: 'd' }]);
  assert.deepEqual(again.map((e) => e.text), ['Ship on Fridays']);
  assert.equal(again[0].seq, 2);
});

test('text is sanitized before it is logged: no secrets, no home path, long text cut', () => {
  const cwd = env.project();
  const [e] = d.appendDecisions(cwd, config(), null, [{ text: `Use ${FAKE_SECRETS['github-token']} from ${env.home}/keys ${'x'.repeat(2000)}`, source: 's' }]);
  assert.ok(!read(d.logFile(cwd, null)).includes(FAKE_SECRETS['github-token']));
  assert.ok(!read(d.logFile(cwd, null)).includes(env.home));
  assert.match(e.text, /\[REDACTED:github-token\] from ~\/keys/);
  assert.ok(e.text.length <= 1000);
});

test('verification catches a changed, removed, reordered or unreadable entry', () => {
  const cwd = env.project();
  const file = d.logFile(cwd, null);
  const fresh = () => {
    fs.rmSync(file, { force: true });
    d.appendDecisions(cwd, config(), null, ['one', 'two', 'three'].map((text) => ({ text: `Decision ${text}`, source: 's' })));
  };

  fresh();
  rewrite(file, (l) => l.map((x, i) => (i === 1 ? x.replace('Decision two', 'Decision 2') : x)));
  assert.deepEqual(d.verifyLog(file), { count: 3, intact: false, problem: { at: 2, reason: 'entry 2 was changed after it was written' } });

  fresh();
  rewrite(file, (l) => [l[0], l[2]]);
  assert.match(d.verifyLog(file).problem.reason, /before entry 2 was removed, added or moved/);

  fresh();
  rewrite(file, (l) => [l[1], l[0], l[2]]);
  assert.equal(d.verifyLog(file).intact, false);

  fresh();
  rewrite(file, (l) => [...l, '{not json']);
  assert.match(d.verifyLog(file).problem.reason, /line 4 is not a valid entry/);

  fresh();
  rewrite(file, (l) => l.map((x, i) => (i === 0 ? JSON.stringify({ ...JSON.parse(x), source: 'someone else' }) : x)));
  assert.equal(d.verifyLog(file).problem.at, 1, 'every field is covered by the hash, not only the text');
});

test('appending after a crash mid-write starts on a new line, and the lock is released', () => {
  const cwd = env.project();
  const file = d.logFile(cwd, null);
  d.appendDecisions(cwd, config(), null, [{ text: 'First decision here', source: 's' }]);
  fs.appendFileSync(file, '{"v":1,"seq":2,"tex'); // cut short
  d.appendDecisions(cwd, config(), null, [{ text: 'Second decision here', source: 's' }]);
  assert.equal(lines(file).length, 3);
  assert.match(lines(file)[2], /Second decision here/);
  assert.ok(!fs.existsSync(`${file}.lock`));
});

test('a stale lock left by a crashed process is taken over', () => {
  const cwd = env.project();
  const file = d.logFile(cwd, null);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.lock`, '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(d.appendDecisions(cwd, config(), null, [{ text: 'After a crash', source: 's' }]).length, 1);
});

test('every handoff save logs its new decisions, and the handoff says the log is intact', async () => {
  const cwd = env.project();
  const file = writeClaude(cwd, 'dl', [{ role: 'user', text: "Don't commit secrets ever." }]);
  await h.updateHandoff({ cwd, sessions: [claudeSession(file)], trigger: 'claude:precompact', config: config(), getApiKey: noKey });
  fs.appendFileSync(file, JSON.stringify({ type: 'user', timestamp: 't2', message: { role: 'user', content: 'Always use pnpm instead of npm.' } }) + '\n');
  const res = await h.updateHandoff({ cwd, sessions: [claudeSession(file)], trigger: 'claude:sessionend', config: config(), getApiKey: noKey });
  await h.updateHandoff({ cwd, sessions: [claudeSession(file)], trigger: 'again', config: config(), getApiKey: noKey });

  const { entries } = d.readLog(d.logFile(cwd, null));
  assert.deepEqual(entries.map((e) => e.text), ["Don't commit secrets ever.", 'Always use pnpm instead of npm.']);
  assert.deepEqual(entries.map((e) => e.source), ['user request', 'user request']);
  assert.deepEqual(entries.map((e) => e.trigger), ['claude:precompact', 'claude:sessionend']);
  assert.equal(entries[0].session, 'claude:dl');
  assert.match(res.doc, /_Decision log: 2 entries in `\.carrycontext\/decisions\.jsonl`, none changed since written\._/);

  rewrite(d.logFile(cwd, null), (l) => l.map((x, i) => (i === 0 ? x.replace('secrets', 'keys') : x)));
  const after = await h.updateHandoff({ cwd, sessions: [claudeSession(file)], trigger: 't', config: config(), getApiKey: noKey });
  assert.match(after.doc, /_⚠️ Decision log `\.carrycontext\/decisions\.jsonl`: entry 1 was changed after it was written\. Check it with `carrycontext decisions --verify`\._/);
  assert.match(read(path.join(cwd, '.carrycontext', '.gitignore')), /^decisions\.jsonl$/m);
});

test('decisions already in a handoff are imported once when the log starts', async () => {
  const cwd = env.project();
  const file = writeClaude(cwd, 'imp', [{ role: 'user', text: 'Never push to main directly.' }]);
  await h.updateHandoff({ cwd, sessions: [claudeSession(file)], trigger: 't', config: config({ decisions: { log: false } }), getApiKey: noKey });
  assert.ok(!fs.existsSync(d.logFile(cwd, null)), 'off: no log');
  await h.updateHandoff({ cwd, sessions: [claudeSession(file)], trigger: 't', config: config(), getApiKey: noKey });
  const { entries } = d.readLog(d.logFile(cwd, null));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, 'Never push to main directly.');
  assert.match(entries[0].source, /^imported: \d{4}-\d\d-\d\d · user request$/);
  assert.equal(entries[0].trigger, 'import');
});

test('each branch has its own log; search covers every branch, typo-tolerant, newest first without a query', { skip: !hasGit }, async () => {
  const cwd = env.project({ git: true, branch: 'main' });
  d.appendDecisions(cwd, config(), 'main', [{ text: 'Use Postgres for storage', source: 'llm' }]);
  d.appendDecisions(cwd, config(), 'feature/cache', [{ text: 'Cache responses in Redis for an hour', source: 'user request' }]);
  assert.equal(d.logFile(cwd, 'feature/cache'), path.join(cwd, '.carrycontext', 'branches', 'feature__cache', 'decisions.jsonl'));
  assert.deepEqual(d.listLogs(cwd).map((l) => l.branch), ['feature/cache', 'main']);

  assert.deepEqual(d.searchDecisions(cwd, { query: 'postgress' }).map((r) => r.entry.text), ['Use Postgres for storage']);
  assert.deepEqual(d.searchDecisions(cwd, { query: 'redis', branch: 'main' }), []);
  assert.equal(d.searchDecisions(cwd, { query: 'user request' })[0].branch, 'feature/cache', 'the source is searchable too, and an exact match ranks first');
  assert.equal(d.searchDecisions(cwd).length, 2);
  assert.equal(d.searchDecisions(cwd, { limit: 1 }).length, 1);

  const md = d.renderLogs(cwd);
  assert.match(md, /## feature\/cache\n\n✅ 1 entry, none changed since written\.\n\n1\. Cache responses in Redis/);
  assert.match(d.renderLogs(cwd, { branch: 'main' }), /Use Postgres/);
  assert.doesNotMatch(d.renderLogs(cwd, { branch: 'main' }), /Redis/);
  assert.match(d.renderLogs(env.project()), /No decisions logged yet/);
  git(cwd, 'status'); // still a healthy repo
});

test('backups include the log kept outside git', () => {
  const cwd = env.project();
  d.appendDecisions(cwd, config(), null, [{ text: 'Back me up please', source: 's' }]);
  const res = backup(cwd, config(), { force: true });
  assert.match(readBackup(res.dir, 'decisions.jsonl'), /Back me up please/);
});

test('CLI: decisions prints the log, --json the entries, --verify exits 1 when it was changed', () => {
  const cwd = env.project();
  d.appendDecisions(cwd, config(), null, [{ text: 'Prefer small pull requests', source: 'llm' }]);
  assert.match(cli('decisions', '--cwd', cwd), /1\. Prefer small pull requests _\(\d{4}-\d\d-\d\d · llm\)_/);
  assert.equal(JSON.parse(cli('decisions', '--json', '--cwd', cwd))[0].entry.text, 'Prefer small pull requests');
  assert.match(cli('decisions', '--verify', '--cwd', cwd), /^ok +\(no branch\): 1 entry, none changed since written$/m);
  rewrite(d.logFile(cwd, null), (l) => l.map((x) => x.replace('small', 'big')));
  assert.throws(() => cli('decisions', '--verify', '--cwd', cwd), (e) => e.status === 1 && /CHANGED \(no branch\): entry 1 was changed/.test(e.stdout));
  assert.match(cli('decisions', '--verify', '--cwd', env.project()), /No decision log yet/);
});
