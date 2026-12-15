// Report an Issue: the form's text never carries secrets, home paths or the project path, and the
// link always fits within what GitHub accepts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers/env');
const { FAKE_SECRETS } = require('./helpers/fakeSecrets');

const env = sandbox();
const { buildReport, issueUrl, logTail, REPO, MAX_URL } = require('../src/core/issueReport');
test.after(() => env.cleanup());

const info = (over = {}) => ({
  version: '0.14.0',
  appName: 'Visual Studio Code',
  appVersion: '1.108.0',
  platform: 'darwin 25.6.0 (arm64)',
  sources: ['claude', 'codex'],
  summarizer: 'none',
  folderOpen: true,
  claudeHooks: true,
  mcpClients: ['Claude Code'],
  antigravityPlugin: 'not installed',
  log: [],
  ...over,
});

/** The value of one form field in a link. */
const field = (url, id) => new URL(url).searchParams.get(id);

test('the bug form gets versions and setup, in the fields the template defines', () => {
  const url = issueUrl('bug', buildReport(info({ remote: 'ssh-remote' })));
  assert.ok(url.startsWith(`${REPO}/issues/new?`));
  assert.equal(field(url, 'template'), 'bug_report.yml');
  assert.equal(field(url, 'versions'), 'CarryContext 0.14.0, Visual Studio Code 1.108.0, darwin 25.6.0 (arm64), remote: ssh-remote');
  const details = field(url, 'log');
  for (const line of ['Sources: claude, codex', 'Summarizer: none', 'Claude Code hooks: installed', 'MCP connected: Claude Code', 'Antigravity plugin: not installed', 'No hook.log entries.']) {
    assert.ok(details.includes(line), `missing "${line}" in:\n${details}`);
  }
});

test('the field ids match the issue templates', () => {
  const dir = path.join(__dirname, '..', '.github', 'ISSUE_TEMPLATE');
  const bug = fs.readFileSync(path.join(dir, 'bug_report.yml'), 'utf8');
  assert.match(bug, /^\s+id: versions$/m);
  assert.match(bug, /^\s+id: log$/m);
  assert.ok(fs.existsSync(path.join(dir, 'feature_request.yml')));
});

test('the idea form is opened without any details from this computer', () => {
  const url = issueUrl('feature', buildReport(info({ log: ['something private'] })));
  assert.equal(field(url, 'template'), 'feature_request.yml');
  assert.deepEqual([...new URL(url).searchParams.keys()], ['template']);
});

test('secrets, the project path, the home folder and the user name are removed', () => {
  const cwd = env.project({ name: 'secret-project' });
  const secrets = Object.values(FAKE_SECRETS);
  const log = [...secrets.map((s) => `failed with ${s}`), `error in ${path.join(cwd, 'src', 'a.js')}`, `config at ${path.join(env.home, '.claude', 'x.json')}`];
  // Redaction is forced on, even with it turned off in settings.
  const report = buildReport(info({ log }), { cwd, redact: { enabled: false } });
  const text = `${report.versions}\n${report.details}`;
  for (const s of secrets) assert.ok(!text.includes(s), `leaked ${s}`);
  assert.ok(!text.includes(cwd), 'leaked the project path');
  assert.ok(!text.includes(env.home), 'leaked the home folder');
  assert.ok(text.includes('./src/a.js'));
  assert.ok(text.includes('~/.claude/x.json'));
});

test('a long log is cut from the oldest line until the link fits', () => {
  const log = Array.from({ length: 40 }, (_, i) => `line ${String(i).padStart(2, '0')} ${'x'.repeat(290)}`);
  const url = issueUrl('bug', buildReport(info({ log })));
  assert.ok(url.length <= MAX_URL, `${url.length} > ${MAX_URL}`);
  const details = field(url, 'log');
  assert.ok(details.includes('line 39'), 'the newest line must be kept');
  assert.ok(!details.includes('line 00'), 'the oldest line should have been dropped');
  assert.ok(details.includes('Sources: claude, codex'), 'the setup lines are never dropped');
});

test('details are left out entirely rather than produce a link GitHub refuses', () => {
  const url = issueUrl('bug', buildReport(info({ sources: ['s'.repeat(9000)] })));
  assert.ok(url.length <= MAX_URL);
  assert.equal(field(url, 'log'), null);
  assert.ok(field(url, 'versions'));
});

test('logTail reads only the last lines and shortens long ones', () => {
  const file = path.join(env.root, 'hook.log');
  assert.deepEqual(logTail(file), [], 'a missing log is empty');
  fs.writeFileSync(file, Array.from({ length: 50 }, (_, i) => `entry ${i}`).join('\n') + `\n\n${'y'.repeat(500)}\n`);
  const tail = logTail(file, 5);
  assert.equal(tail.length, 5);
  assert.equal(tail[0], 'entry 46');
  assert.equal(tail[4].length, 301);
  assert.ok(tail[4].endsWith('…'));
});

test('logTail drops the first, likely cut, line of a big log', () => {
  const file = path.join(env.root, 'big.log');
  fs.writeFileSync(file, 'z'.repeat(70 * 1024) + '\nlast entry\n');
  assert.deepEqual(logTail(file), ['last entry']);
});
