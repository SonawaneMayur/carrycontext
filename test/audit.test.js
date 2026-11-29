// The secret audit: finds what redaction would remove, in every assistant's logs and in
// CarryContext's own files, for one project or all of them; reports masked values only; never
// changes a file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sandbox, allFiles, read } = require('./helpers/env');
const { writeClaude, writeCodex, writeGemini, SESSION_WRITERS } = require('./helpers/sessions');
const { FAKE_SECRETS } = require('./helpers/fakeSecrets');

const env = sandbox();
const { DEFAULTS, normalizeConfig } = require('../src/core/config');
const { backup } = require('../src/core/backup');
const { listProviders } = require('../src/providers');
const { auditTargets, runAudit, renderAuditReport, auditJson } = require('../src/security/audit');
test.after(() => env.cleanup());

const CLI = path.join(__dirname, '..', 'bin', 'carrycontext.js');
const audit = (over = {}) => normalizeConfig({ ...DEFAULTS, ...over, audit: { ...DEFAULTS.audit, ...(over.audit || {}) } });
const secrets = Object.values(FAKE_SECRETS);
const types = (r) => r.secrets.map((s) => s.type).sort();

/** Snapshot of every file's content under the sandbox, to prove the audit changed nothing. */
const snapshot = () => Object.fromEntries(allFiles(env.root).filter((f) => !f.includes(`${path.sep}.git${path.sep}`)).map((f) => [f, read(f)]));

function assertMasked(text, where) {
  for (const s of secrets) assert.ok(!text.includes(s), `a raw secret is in the ${where}`);
  assert.ok(!text.includes('hunter2hunter2'), `a raw password is in the ${where}`);
}

test('every provider that reads sessions also tells the audit where its logs are', () => {
  for (const p of listProviders().filter((x) => x.readSession)) assert.equal(typeof p.auditFiles, 'function', `${p.id} has no auditFiles()`);
  for (const id of Object.keys(SESSION_WRITERS)) assert.ok(DEFAULTS.audit.sources.includes(id), `${id} is audited by default`);
});

test('finds each kind of secret in Claude Code, Codex and Gemini logs of this project, with file and line', async () => {
  const cwd = env.project();
  writeClaude(cwd, 'c1', [{ role: 'user', text: `use ${FAKE_SECRETS['anthropic-key']} and ${FAKE_SECRETS['github-token']}` }]);
  writeCodex(cwd, 'x1', [{ role: 'assistant', text: `exported AWS ${FAKE_SECRETS['aws-access-key']}` }]);
  writeGemini(cwd, 'g1', [{ role: 'user', text: `DB_PASSWORD="hunter2hunter2" and ${FAKE_SECRETS.jwt}` }]);
  const r = await runAudit(cwd, audit());
  assert.deepEqual(types(r), ['anthropic-key', 'aws-access-key', 'github-token', 'jwt', 'secret-assignment']);
  assert.deepEqual(Object.keys(r.bySource).sort(), ['claude', 'codex', 'gemini']);
  const gh = r.secrets.find((s) => s.type === 'github-token');
  assert.equal(gh.masked, 'ghp_…(40 chars)');
  assert.equal(gh.locations[0].line, 1);
  assert.match(gh.locations[0].file, /^~\/\.claude\/projects\/.*\/c1\.jsonl$/);
  assert.equal(r.secrets.find((s) => s.type === 'secret-assignment').masked, '••••(14 chars)', 'nothing of a password is shown');
  assert.equal(r.scope, 'project');
  assert.equal(r.cancelled, false);
});

test('the same secret in several places counts once, with every place listed', async () => {
  const cwd = env.project();
  writeClaude(cwd, 'a', [{ role: 'user', text: `key ${FAKE_SECRETS['openai-key']}` }, { role: 'user', text: `again ${FAKE_SECRETS['openai-key']}` }]);
  writeClaude(cwd, 'b', [{ role: 'user', text: `key ${FAKE_SECRETS['openai-key']}` }]);
  const r = await runAudit(cwd, audit());
  assert.equal(r.secrets.length, 1);
  assert.equal(r.secrets[0].count, 3);
  assert.equal(r.secrets[0].id, 'S1');
  assert.equal(new Set(r.secrets[0].locations.map((l) => l.file)).size, 2);
  assert.equal(r.occurrences, 3);
});

test('placeholders, env references and redacted markers are not secrets', async () => {
  const cwd = env.project();
  writeClaude(cwd, 'p', [{ role: 'user', text: 'password: ${DB_PASSWORD} api_key=<your-key> token = xxxxxxxx [REDACTED:openai-key] postgres://u:changeme@db/x' }]);
  const r = await runAudit(cwd, audit());
  assert.deepEqual(r.secrets, []);
  assert.match(renderAuditReport(r), /✅ \*\*No secrets found\.\*\*/);
});

test("CarryContext's own files and backups are checked too, including a private key over several lines", async () => {
  const cwd = env.project();
  const store = path.join(cwd, '.carrycontext');
  fs.mkdirSync(path.join(store, 'handoffs'), { recursive: true });
  fs.writeFileSync(path.join(store, 'handoffs', 'old.md'), `# Old handoff\n\n${FAKE_SECRETS['private-key']}\n`);
  fs.mkdirSync(path.join(store, 'branches', 'main'), { recursive: true });
  fs.writeFileSync(path.join(store, 'branches', 'main', 'handoff.md'), `token ${FAKE_SECRETS['slack-token']}\n`);
  backup(cwd, DEFAULTS, { force: true });
  const r = await runAudit(cwd, audit());
  assert.deepEqual(types(r), ['private-key', 'slack-token']);
  const key = r.secrets.find((s) => s.type === 'private-key');
  assert.equal(key.masked.startsWith('-----BEGIN RSA PRIVATE KEY-----…('), true);
  assert.deepEqual(key.locations.map((l) => l.kind).sort(), ['backup', 'store']);
  assert.deepEqual(Object.keys(r.bySource).sort(), ['carrycontext', 'carrycontext-backup']);

  const without = await runAudit(cwd, audit({ audit: { includeStore: false, includeBackups: false } }));
  assert.deepEqual(without.secrets, []);
});

test('this project only by default; --all covers every project, prompt histories and all backups', async () => {
  const cwd = env.project();
  const other = env.project();
  writeClaude(cwd, 'mine', [{ role: 'user', text: `mine ${FAKE_SECRETS['stripe-key']}` }]);
  writeClaude(other, 'theirs', [{ role: 'user', text: `theirs ${FAKE_SECRETS['google-api-key']}` }]);
  writeCodex(other, 'theirs', [{ role: 'user', text: `theirs ${FAKE_SECRETS['aws-access-key']}` }]);
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'history.jsonl'), JSON.stringify({ display: `paste ${FAKE_SECRETS['github-token']}` }) + '\n');
  const mine = await runAudit(cwd, audit());
  assert.ok(mine.secrets.some((s) => s.type === 'stripe-key'));
  assert.ok(!mine.secrets.some((s) => ['google-api-key', 'github-token'].includes(s.type)), "another project's logs are not read");
  const all = await runAudit(cwd, audit(), { all: true });
  assert.equal(all.scope, 'all');
  for (const t of ['stripe-key', 'google-api-key', 'aws-access-key', 'github-token']) assert.ok(all.secrets.some((s) => s.type === t), t);
  assert.match(renderAuditReport(all), /from every project on this computer/);
});

test('which assistants are audited is configurable', async () => {
  const cwd = env.project();
  writeClaude(cwd, 'c', [{ role: 'user', text: FAKE_SECRETS['anthropic-key'] }]);
  writeCodex(cwd, 'x', [{ role: 'user', text: FAKE_SECRETS['openai-key'] }]);
  const r = await runAudit(cwd, audit({ audit: { sources: ['codex'], includeStore: false, includeBackups: false } }));
  assert.deepEqual(types(r), ['openai-key']);
  assert.ok(auditTargets(cwd, audit({ audit: { sources: [] } })).every((t) => t.kind !== 'transcript'));
});

test('large files are skipped and listed; symbolic links are never followed', { skip: process.platform === 'win32' }, async () => {
  const cwd = env.project();
  const file = writeClaude(cwd, 'big', [{ role: 'user', text: `${FAKE_SECRETS['anthropic-key']} ${'x'.repeat(1.2 * 1024 * 1024)}` }]);
  const outside = path.join(env.root, 'outside.jsonl');
  fs.writeFileSync(outside, `${FAKE_SECRETS['github-token']}\n`);
  fs.symlinkSync(outside, path.join(path.dirname(file), 'linked.jsonl'));
  const r = await runAudit(cwd, audit({ audit: { maxFileMB: 1 } }));
  assert.deepEqual(r.secrets, []);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /larger than 1 MB \(carrycontext\.audit\.maxFileMB\)/);
  assert.match(renderAuditReport(r), /## Skipped\n\n- `~\/\.claude\/projects\/.*big\.jsonl`: larger than 1 MB/);
});

test('progress is reported, and cancelling stops early and says the report is incomplete', async () => {
  const cwd = env.project();
  for (let i = 0; i < 3; i++) writeClaude(cwd, `p${i}`, [{ role: 'user', text: FAKE_SECRETS['openai-key'] }]);
  const seen = [];
  await runAudit(cwd, audit(), { onProgress: (done, total) => seen.push([done, total]) });
  assert.deepEqual(seen.at(-1), [seen.at(-1)[1], seen.at(-1)[1]]);
  let calls = 0;
  const r = await runAudit(cwd, audit(), { isCancelled: () => ++calls > 1 });
  assert.equal(r.cancelled, true);
  assert.equal(r.filesScanned, 1);
  assert.match(renderAuditReport(r), /\*\*Stopped before the end, so this is incomplete\.\*\*/);
});

test('report and JSON hold masked values only, say what to do, and the audit changes no file', async () => {
  const cwd = env.project();
  writeClaude(cwd, 'all', [{ role: 'user', text: `${secrets.join(' ')} DB_PASSWORD="hunter2hunter2"` }]);
  const before = snapshot();
  const r = await runAudit(cwd, audit());
  assert.deepEqual(snapshot(), before, 'nothing was written, changed or deleted');
  const md = renderAuditReport(r);
  const json = auditJson(r);
  assertMasked(md, 'report');
  assertMasked(json, 'JSON');
  assert.match(md, /⚠️ \*\*10 distinct secrets found in 10 places\.\*\*/);
  assert.match(md, /1\. \*\*Rotate each secret below first\*\*/);
  assert.match(md, /\| S1 \| [a-z-]+ \| `[^`]+` \| 1× \|/);
  assert.match(md, /\*\*S1\*\* \([a-z-]+\):\n- Claude Code: `~\/\.claude\/projects\/[^`]+` line 1/);
  assert.match(md, /\| Claude Code \| 1 \| 10 \|/);
  const parsed = JSON.parse(json);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.distinctSecrets, 10);
  assert.ok(!md.includes(env.home), 'paths are shown with ~');
});

test('a secret in more than 20 places lists 20 and counts the rest', async () => {
  const cwd = env.project();
  writeClaude(cwd, 'many', Array.from({ length: 25 }, () => ({ role: 'user', text: FAKE_SECRETS['openai-key'] })));
  const r = await runAudit(cwd, audit());
  assert.equal(r.secrets[0].count, 25);
  assert.equal(r.secrets[0].locations.length, 20);
  assert.match(renderAuditReport(r), /- …and 5 more/);
});

test('your own redaction patterns are audited too', async () => {
  const cwd = env.project();
  writeClaude(cwd, 'custom', [{ role: 'user', text: 'internal token ACME-0123456789abcdef' }]);
  const r = await runAudit(cwd, normalizeConfig({ ...DEFAULTS, redact: { enabled: true, extraPatterns: ['ACME-[0-9a-f]{16}'] } }));
  assert.deepEqual(r.secrets.map((s) => [s.type, s.masked]), [['custom-1', '••••(21 chars)']]);
});

test('CLI: audit prints the report (or --json) and exits 1 when secrets are found, 0 when none', () => {
  const clean = env.project();
  const run = (...args) => execFileSync(process.execPath, [CLI, 'audit', ...args], { encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(run('--cwd', clean), /No secrets found/);
  const dirty = env.project();
  writeClaude(dirty, 'leak', [{ role: 'user', text: FAKE_SECRETS['anthropic-key'] }]);
  assert.throws(() => run('--cwd', dirty), (e) => e.status === 1 && /1 distinct secret found in 1 place/.test(e.stdout));
  assert.throws(() => run('--json', '--cwd', dirty), (e) => e.status === 1 && JSON.parse(e.stdout).distinctSecrets === 1);
});
