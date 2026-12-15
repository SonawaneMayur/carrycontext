// Report an Issue: the form's text never carries secrets, home paths or the project path, and the
// link always fits within what GitHub accepts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers/env');
const { FAKE_SECRETS } = require('./helpers/fakeSecrets');

const env = sandbox();
const { buildReport, issueUrl, logTail, logSection, maskLine, REPO, MAX_URL } = require('../src/core/issueReport');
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
  for (const line of ['Sources: claude, codex', 'Summarizer: none', 'Claude Code hooks: installed', 'MCP connected: Claude Code', 'Antigravity plugin: not installed', 'No .carrycontext/hook.log entries.']) {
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

test('a long log is cut from the oldest problem line until the link fits', () => {
  // '%' takes three characters in a link, so ten of these lines can't all fit.
  const log = Array.from({ length: 10 }, (_, i) => `Error ${i} ${'%'.repeat(280)}`);
  const url = issueUrl('bug', buildReport(info({ log })));
  assert.ok(url.length <= MAX_URL, `${url.length} > ${MAX_URL}`);
  const details = field(url, 'log');
  assert.ok(details.includes('Error 9'), 'the newest line must be kept');
  assert.ok(!details.includes('Error 0'), 'the oldest line should have been dropped');
  assert.ok(details.includes('Sources: claude, codex'), 'the setup lines are never dropped');
  assert.match(details, /are errors or other messages/, 'the count line is never dropped');
});

test('routine hook.log lines are counted, never shown: their file names come from requests', () => {
  const log = [
    '2026-12-12T19:02:39.056Z updated ./.carrycontext/handoffs/main/claude-acme--who-are-the-users-of-specstory.md',
    '2026-12-14T04:52:13.967Z ingest(antigravity): {"ok":true,"file":"./.carrycontext/handoff.md","sessionFile":"./.carrycontext/handoffs/main/antigravity-hi--my-private-plan.md"}',
    '2026-12-15T05:28:09.624Z antigravity: updated ./.carrycontext/handoffs/main/antigravity-hi--salary-negotiation.md',
  ];
  assert.deepEqual(logSection(log), ['Of the last 3 lines of .carrycontext/hook.log, 3 are handoff updates (2026-12-12 to 2026-12-15). No errors or other messages.']);
  const details = buildReport(info({ log })).details;
  for (const word of ['specstory', 'private-plan', 'salary', 'claude-acme']) assert.ok(!details.includes(word), `leaked "${word}"`);
});

test('error lines are shown with handoff and transcript names hidden', () => {
  const lines = logSection([
    '2026-12-15T10:00:01.000Z updated ./.carrycontext/handoffs/main/claude-b--topic.md',
    '2026-12-15T10:00:00.000Z ingest(antigravity): {"ok":false,"error":"lock busy","sessionFile":"./.carrycontext/handoffs/main/claude-x--secret-topic.md"}',
    "Error: ENOENT: open '/tmp/a/.carrycontext/branches/main/handoff.md'",
    'ignored: transcript ~/.claude/projects/-Users-x-projects-acme/abc.jsonl is not in this project',
  ]);
  assert.equal(lines[0], 'Of the last 4 lines of .carrycontext/hook.log, 1 is a handoff update (2026-12-15), and 3 are errors or other messages (file names hidden):');
  assert.deepEqual(lines.slice(1), [
    '2026-12-15T10:00:00.000Z ingest(antigravity): {"ok":false,"error":"lock busy"}',
    "Error: ENOENT: open '<handoff file>'",
    'ignored: transcript <transcript> is not in this project',
  ]);
});

test('only the last 10 problem lines are shown, each cut to a readable length', () => {
  const lines = logSection(Array.from({ length: 12 }, (_, i) => `Error ${i}`));
  assert.match(lines[0], /12 are errors or other messages, the last 10 shown/);
  assert.equal(lines[1], 'Error 2');
  const long = maskLine(`Error ${'y'.repeat(500)}`);
  assert.equal(long.length, 301);
  assert.ok(long.endsWith('…'));
});

test('details are left out entirely rather than produce a link GitHub refuses', () => {
  const url = issueUrl('bug', buildReport(info({ sources: ['s'.repeat(9000)] })));
  assert.ok(url.length <= MAX_URL);
  assert.equal(field(url, 'log'), null);
  assert.ok(field(url, 'versions'));
});

test('logTail reads only the last lines', () => {
  const file = path.join(env.root, 'hook.log');
  assert.deepEqual(logTail(file), [], 'a missing log is empty');
  fs.writeFileSync(file, Array.from({ length: 50 }, (_, i) => `entry ${i}`).join('\n') + `\n\n${'y'.repeat(500)}\n`);
  const tail = logTail(file, 5);
  assert.equal(tail.length, 5);
  assert.equal(tail[0], 'entry 46');
  assert.equal(tail[4].length, 500, 'lines are cut later, after names are hidden');
});

test('logTail drops the first, likely cut, line of a big log', () => {
  const file = path.join(env.root, 'big.log');
  fs.writeFileSync(file, 'z'.repeat(70 * 1024) + '\nlast entry\n');
  assert.deepEqual(logTail(file), ['last entry']);
});
