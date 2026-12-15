// @ts-check
// The dashboard (MCP Apps) side of the MCP server: served only with --antigravity, a self-contained
// page, app-only tools, sanitized structured data, and only catalogued handoffs readable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { sandbox } = require('./helpers/env');

const env = sandbox();
delete process.env.ANTIGRAVITY_BRAIN_DIR;
delete process.env.CARRYCONTEXT_ANTIGRAVITY_INDEX;
const { createServer, APP_URI, appHtml } = require('../src/mcp/server');
const ag = require('../src/core/antigravityHooks');
const { loadConfig } = require('../src/core/config');
const { paths } = require('../src/core/handoff');
test.after(() => env.cleanup());

/** The page as served: app.html with every views/*.js inlined. */
const HTML = appHtml();
const FIX = path.join(__dirname, 'fixtures', 'antigravity');
const SECRET = `sk-ant-api03-${'B'.repeat(40)}`;

/** A git project with one saved handoff, written through the Antigravity Stop path. */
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

test('mcp app: an ordinary server offers no dashboard, its tools or resources', async () => {
  const srv = createServer({ cwd: env.project(), version: 't' });
  const names = srv['tools/list']({}).tools.map((t) => t.name);
  assert.ok(!names.some((n) => n === 'open_carrycontext' || n.startsWith('app_')), names.join(','));
  assert.equal(srv['resources/list'], undefined);
  assert.equal(srv.initialize({ protocolVersion: '2025-06-18' }).capabilities.resources, undefined);
  await assert.rejects(() => call(srv, 'app_get_dashboard', {}), /Unknown tool/);
});

test('mcp app: the --antigravity server serves the page and marks its tools', async () => {
  const srv = createServer({ cwd: ag.globalStoreRoot(), version: 't', app: true });
  assert.deepEqual(srv.initialize({ protocolVersion: '2025-06-18' }).capabilities.resources, { subscribe: false, listChanged: false });
  const [res] = srv['resources/list']({}).resources;
  assert.equal(res.uri, APP_URI);
  assert.equal(res.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(res._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  const read = srv['resources/read']({ uri: APP_URI });
  assert.equal(read.contents[0].text, HTML);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'mcp', 'ui', 'app.html')));
  assert.throws(() => srv['resources/read']({ uri: 'ui://carrycontext/../secret' }), /Unknown resource/);

  const tools = Object.fromEntries(srv['tools/list']({}).tools.map((t) => [t.name, t]));
  assert.equal(tools.open_carrycontext._meta.ui.resourceUri, APP_URI);
  assert.deepEqual(tools.open_carrycontext._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type), ['global', 'aux_pane']);
  assert.equal(tools.open_carrycontext._meta.ui.visibility, undefined, 'the model can open the dashboard');
  for (const n of ['app_get_dashboard', 'app_read_handoff', 'app_compact_now', 'app_sync_targets', 'app_resume_prompt']) assert.deepEqual(tools[n]._meta.ui.visibility, ['app'], n);
  assert.equal(tools.app_compact_now.annotations.readOnlyHint, false);
  assert.equal(tools.get_handoff._meta, undefined, 'the assistant tools are unchanged');
});

test('mcp app: the dashboard lists Antigravity projects by name, reads catalogued handoffs only, and redacts', async () => {
  const proj = await projectWithHandoff('webshop');
  fs.appendFileSync(paths(proj).handoff, `\nkey ${SECRET}\n`);
  const srv = createServer({ cwd: ag.globalStoreRoot(), version: 't', app: true, extraProjects: () => [proj] });
  const home = await call(srv, 'app_get_dashboard', {});
  assert.deepEqual(home.structuredContent.projects.map((p) => p.name), ['global', 'webshop']);
  assert.ok(!JSON.stringify(home).includes(proj), 'no project paths leave the server');

  const d = (await call(srv, 'app_get_dashboard', { project: 'webshop' })).structuredContent;
  assert.equal(d.selected, 'webshop');
  assert.equal(d.branch, 'main');
  assert.ok(d.handoff.includes('Handoff') && !d.handoff.includes(SECRET), 'redacted');
  const file = d.branches[0].sessions[0].file;
  const r = await call(srv, 'app_read_handoff', { project: 'webshop', file });
  assert.ok(!r.isError && r.structuredContent.text.length > 50);
  for (const bad of ['../../../../etc/passwd', '.carrycontext/handoff.md', `${file}x`]) {
    const e = await call(srv, 'app_read_handoff', { project: 'webshop', file: bad });
    assert.equal(e.isError, true, bad);
  }
  const p = await call(srv, 'app_resume_prompt', { project: 'webshop', provider: 'antigravity' });
  assert.match(p.structuredContent.text, /handoff/);
  assert.equal((await call(srv, 'app_resume_prompt', { project: 'webshop', provider: 'nope' })).isError, true);
  const s = await call(srv, 'app_sync_targets', { project: 'webshop' });
  assert.ok(s.structuredContent.files.length && s.structuredContent.files.every((f) => f.endsWith('handoff.md') && !path.isAbsolute(f)), s.structuredContent.files.join(','));
});

test('mcp app: SessionStart names the project for the shared MCP server', async () => {
  const proj = await projectWithHandoff('billing');
  const reply = ag.sessionStart({ conversationId: 'conv-billing', workspacePaths: [proj] }, loadConfig);
  assert.match(reply.injectSteps[0].systemMessage.systemMessage, /pass `project: "billing"`/);
});

test('mcp app: the page is self-contained and never turns text into HTML', () => {
  assert.doesNotMatch(HTML, /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  assert.doesNotMatch(HTML, /<(script|link|img|iframe)[^>]+(src|href)=/i, 'no outside files');
  assert.doesNotMatch(HTML, /https?:\/\//, 'no network addresses');
  assert.match(HTML, /default-src 'none'/);
  assert.ok(!HTML.includes('carrycontext:views'), 'the view scripts were inlined at the marker');
  const scripts = [...HTML.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)].map((m) => m[1]);
  assert.equal((HTML.match(/<script\b/gi) || []).length, scripts.length, 'every script tag, in any case, is a plain inline one');
  assert.doesNotMatch(HTML, /<script\b[^>]+>/i, 'no script tag has attributes (src, type, ...)');
  assert.ok(scripts.length >= 2, 'the page script and the start call');
  assert.match(scripts[scripts.length - 1], /^window\.CarryContext\.start\(\);$/, 'tabs start after every view has added itself');
  scripts.forEach((s, i) => assert.doesNotThrow(() => new vm.Script(s), `script ${i} compiles`));
  for (const m of ['ui/initialize', 'ui/notifications/initialized', 'tools/call', 'ui/notifications/size-changed', 'ui/resource-teardown', 'ui/notifications/tool-result']) assert.ok(HTML.includes(`'${m}'`), m);
});
