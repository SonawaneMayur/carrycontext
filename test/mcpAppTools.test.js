// @ts-check
// The dashboard's Search & Ask and Decisions & tools tools: app-only, no absolute paths, no keys
// unless asked, and a cleanup that only runs once confirmed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers/env');

const env = sandbox();
delete process.env.ANTIGRAVITY_BRAIN_DIR;
delete process.env.CARRYCONTEXT_ANTIGRAVITY_INDEX;
const { createServer, appHtml } = require('../src/mcp/server');
const ag = require('../src/core/antigravityHooks');
const { loadConfig } = require('../src/core/config');
const { appendDecisions, listLogs } = require('../src/core/decisions');
test.after(() => env.cleanup());

const FIX = path.join(__dirname, 'fixtures', 'antigravity');
const SECRET = `sk-ant-api03-${'C'.repeat(40)}`;

async function projectWithHandoff(name) {
  const proj = env.project({ git: true, name });
  const id = `conv-${name}`;
  const t = path.join(process.env.HOME || '', '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(t), { recursive: true });
  fs.writeFileSync(t, fs.readFileSync(path.join(FIX, 'transcript.jsonl'), 'utf8').replaceAll('__CWD__', proj));
  const spool = path.join(proj, 'spool.json');
  fs.writeFileSync(spool, JSON.stringify({ conversationId: id, workspacePaths: [proj] }));
  await ag.processStop(spool, { loadConfig, getApiKey: async () => undefined });
  return proj;
}

const call = (srv, name, args) => srv['tools/call']({ name, arguments: args });
const NAMES = ['app_search', 'app_ask', 'app_decisions', 'app_pr_description', 'app_secret_audit', 'app_storage', 'app_storage_cleanup'];

test('app tools: only the dashboard server lists them, and only to the dashboard', () => {
  const plain = createServer({ cwd: env.project(), version: 't' });
  const listed = plain['tools/list']({}).tools.map((t) => t.name);
  for (const n of NAMES) assert.ok(!listed.includes(n), n);
  const srv = createServer({ cwd: ag.globalStoreRoot(), version: 't', app: true });
  const tools = Object.fromEntries(srv['tools/list']({}).tools.map((t) => [t.name, t]));
  for (const n of NAMES) assert.deepEqual(tools[n]._meta.ui.visibility, ['app'], n);
  assert.equal(tools.app_storage_cleanup.annotations.readOnlyHint, false);
});

test('app tools: search finds the saved handoff, ask explains when no local model answers', async () => {
  const proj = await projectWithHandoff('shop');
  const srv = createServer({ cwd: ag.globalStoreRoot(), version: 't', app: true, extraProjects: () => [proj] });
  const d = (await call(srv, 'app_get_dashboard', { project: 'shop' })).structuredContent;
  const word = (d.branches[0].sessions[0].title.match(/[A-Za-z]{5,}/) || ['handoff'])[0];
  const r = await call(srv, 'app_search', { project: 'shop', query: word });
  assert.ok(!r.isError, JSON.stringify(r));
  assert.ok(!JSON.stringify(r).includes(proj), 'no project paths');
  for (const x of r.structuredContent.results) assert.ok(!x.file || !path.isAbsolute(x.file));

  const a = await call(srv, 'app_ask', { project: 'shop', question: 'What was decided?' });
  if (a.structuredContent.answered === false) {
    assert.match(a.structuredContent.text, /Use API keys from the environment/);
    assert.ok(!a.isError);
  }
  const bad = await call(srv, 'app_ask', { project: 'shop', question: 'x', useApiKeys: 'yes' });
  assert.equal(bad.isError, true, 'arguments are validated');
});

test('app tools: decisions with integrity, PR description, and a secret audit that masks values', async () => {
  const proj = await projectWithHandoff('blog');
  appendDecisions(proj, loadConfig(proj), 'main', [{ text: 'Use plain files, no database.', source: 'user request' }]);
  const srv = createServer({ cwd: ag.globalStoreRoot(), version: 't', app: true, extraProjects: () => [proj] });
  const dec = (await call(srv, 'app_decisions', { project: 'blog' })).structuredContent;
  assert.equal(dec.logs.find((l) => l.branch === 'main').status, 'verified');
  assert.ok(dec.entries.some((e) => /plain files/.test(e.text)));

  const log = listLogs(proj).find((l) => l.branch === 'main').file;
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace('plain files', 'a database'));
  assert.equal((await call(srv, 'app_decisions', { project: 'blog' })).structuredContent.logs.find((l) => l.branch === 'main').status, 'changed');

  const pr = await call(srv, 'app_pr_description', { project: 'blog' });
  assert.ok(!pr.isError && /Why these changes/.test(pr.structuredContent.text), JSON.stringify(pr));

});

test('app tools: the audit shows masked values and relative paths only', async () => {
  const proj = await projectWithHandoff('vault');
  const { storeDir } = require('../src/core/config');
  fs.mkdirSync(storeDir(proj), { recursive: true });
  fs.writeFileSync(path.join(storeDir(proj), 'notes.md'), `leaked ${SECRET}\n`);
  const srv = createServer({ cwd: ag.globalStoreRoot(), version: 't', app: true, extraProjects: () => [proj] });
  const r = await call(srv, 'app_secret_audit', { project: 'vault' });
  assert.ok(!r.isError, JSON.stringify(r));
  const text = JSON.stringify(r);
  assert.ok(!text.includes(SECRET) && !text.includes('C'.repeat(40)), 'no secret values');
  assert.ok(!text.includes(proj) && !text.includes(env.home), 'no absolute paths');
  assert.ok(r.structuredContent.distinct >= 1);
});

test('app tools: storage cleanup is a dry run unless confirmed, and keeps the latest handoff', async () => {
  const proj = await projectWithHandoff('store');
  const srv = createServer({ cwd: ag.globalStoreRoot(), version: 't', app: true, extraProjects: () => [proj] });
  const use = await call(srv, 'app_storage', { project: 'store' });
  assert.ok(!use.isError && use.structuredContent.total >= 0, JSON.stringify(use));
  const before = (await call(srv, 'app_get_dashboard', { project: 'store' })).structuredContent.branches[0].sessions.length;
  const dry = await call(srv, 'app_storage_cleanup', { project: 'store' });
  assert.equal(dry.structuredContent.dryRun, true);
  assert.equal(dry.structuredContent.done, false);
  assert.match(dry.structuredContent.plan, /^[0-9a-f]{32}$/);
  for (const plan of [undefined, '', '0'.repeat(32)]) {
    const refused = await call(srv, 'app_storage_cleanup', { project: 'store', confirm: true, plan });
    assert.equal(refused.isError, true, `confirm without the listed plan is refused (${plan})`);
  }
  const real = await call(srv, 'app_storage_cleanup', { project: 'store', confirm: true, plan: dry.structuredContent.plan });
  assert.equal(real.structuredContent.dryRun, false);
  assert.ok(!JSON.stringify(real).includes(proj));
  const after = (await call(srv, 'app_get_dashboard', { project: 'store' })).structuredContent.branches[0].sessions.length;
  assert.equal(after, before, 'the latest handoff stays');
});

test('app tools: the views build DOM only through C.el', () => {
  for (const f of ['search.js', 'tools.js']) {
    const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'ui', 'views', f), 'utf8');
    assert.doesNotMatch(code, /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, f);
    assert.doesNotMatch(code, /https?:\/\//, f);
  }
  const html = appHtml();
  assert.ok(html.includes('views/search.js') && html.includes('views/tools.js'));
});
