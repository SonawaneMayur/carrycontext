// The MCP server: protocol, tools, per-tool switches, the project allowlist, and that nothing a
// tool returns can carry a secret or reach a project the user didn't allow.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');
const { spawn } = require('child_process');
const { sandbox, hasGit, git } = require('./helpers/env');
const { writeClaude, standardConversation } = require('./helpers/sessions');
const { FAKE_SECRETS } = require('./helpers/fakeSecrets');

const env = sandbox();
const { DEFAULTS, normalizeConfig, saveConfig, userConfigPath } = require('../src/core/config');
const h = require('../src/core/handoff');
const d = require('../src/core/decisions');
const { PROTOCOL_VERSIONS, ERR, dispatch, serveStdio, negotiateVersion } = require('../src/mcp/protocol');
const { createServer } = require('../src/mcp/server');
const registry = require('../src/mcp/tools');
const { resolveProjects, pickProject } = require('../src/mcp/projects');
const clients = require('../src/mcp/clients');
const { getProvider } = require('../src/providers');
const { openGraph } = require('../src/core/graph/store');
test.after(() => env.cleanup());

const CLI = path.join(__dirname, '..', 'bin', 'carrycontext.js');
const BUILT_IN = ['get_handoff', 'list_handoffs', 'search_handoffs', 'search_decisions', 'get_lineage', 'suggest_placement', 'link_session', 'list_projects', 'report_task_result'];
/** Tools that write, only to CarryContext's store: a task's result, or a link in the lineage graph. */
const WRITES = ['suggest_placement', 'link_session', 'report_task_result'];
/** Of those, the ones where repeating a call adds nothing. */
const IDEMPOTENT_WRITES = ['suggest_placement', 'link_session'];
const config = (mcp = {}) => normalizeConfig({ ...DEFAULTS, mcp: { ...DEFAULTS.mcp, ...mcp } });
const noKey = async () => undefined;

/** A project with a saved handoff and one logged decision. */
async function projectWithHandoff(name) {
  const cwd = env.project({ name });
  const file = writeClaude(cwd, `s-${name || 'x'}`, [...standardConversation(cwd), { role: 'user', text: 'Always use pnpm instead of npm.' }], { title: `Work on ${name || 'it'}` });
  const ref = { provider: 'claude', id: path.basename(file, '.jsonl'), path: file, updatedAt: Date.now() };
  await h.updateHandoff({ cwd, sessions: [{ adapter: getProvider('claude'), ref }], trigger: 'test', config: DEFAULTS, getApiKey: noKey });
  return cwd;
}

/** A server whose settings the test controls, and a call helper. */
function server(cwd, cfg = () => config()) {
  const handlers = createServer({ cwd, version: '9.9.9', getConfig: cfg });
  let id = 0;
  const rpc = (method, params) => dispatch(handlers, { jsonrpc: '2.0', id: ++id, method, params });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  const text = async (name, args) => {
    const r = await call(name, args);
    assert.ok(!r.isError, `${name} failed: ${r.content[0].text}`);
    return r.content[0].text;
  };
  return { handlers, rpc, call, text };
}

test('initialize: negotiates the protocol version and describes the server', async () => {
  const { rpc } = server(env.project());
  const res = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(res.result.protocolVersion, '2025-06-18');
  assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(res.result.serverInfo, { name: 'carrycontext', title: 'CarryContext', version: '9.9.9' });
  assert.match(res.result.instructions, /call get_handoff first/);
  assert.equal((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, PROTOCOL_VERSIONS[0]);
  assert.equal(negotiateVersion(undefined), PROTOCOL_VERSIONS[0]);
  assert.deepEqual((await rpc('ping')).result, {});
});

test('JSON-RPC: errors for unknown methods and bad requests; notifications and stray responses get no reply', async () => {
  const { handlers } = server(env.project());
  assert.equal((await dispatch(handlers, { jsonrpc: '2.0', id: 1, method: 'resources/list' })).error.code, ERR.METHOD_NOT_FOUND);
  assert.equal((await dispatch(handlers, { jsonrpc: '2.0', id: 1, method: 'toString' })).error.code, ERR.METHOD_NOT_FOUND, 'no prototype methods');
  assert.equal((await dispatch(handlers, { id: 1, method: 'ping' })).error.code, ERR.INVALID_REQUEST);
  assert.equal((await dispatch(handlers, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).error.code, ERR.INVALID_REQUEST);
  assert.equal((await dispatch(handlers, { jsonrpc: '2.0', id: { x: 1 }, method: 'ping' })).error.code, ERR.INVALID_REQUEST);
  assert.equal(await dispatch(handlers, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await dispatch(handlers, { jsonrpc: '2.0', method: 'unknown/notification' }), null);
  assert.equal(await dispatch(handlers, { jsonrpc: '2.0', id: 5, result: {} }), null);
  // An unexpected failure is reported without its details, which are logged instead.
  const logged = [];
  const res = await dispatch({ boom: () => { throw new Error(`secret detail ${env.home}`); } }, { jsonrpc: '2.0', id: 9, method: 'boom' }, (l) => logged.push(l));
  assert.deepEqual(res.error, { code: ERR.INTERNAL, message: 'Internal error' });
  assert.match(logged[0], /secret detail/);
  assert.equal(await dispatch({ boom: () => { throw new Error('x'); } }, { jsonrpc: '2.0', method: 'boom' }), null);
});

test('tools/list: every built-in tool, read-only unless it writes to the store, with closed input schemas', async () => {
  const { rpc } = server(env.project());
  const { tools } = (await rpc('tools/list')).result;
  assert.deepEqual(tools.map((t) => t.name), BUILT_IN);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.inputSchema.additionalProperties, false);
    const reads = !WRITES.includes(t.name);
    assert.deepEqual(t.annotations, { title: t.title, readOnlyHint: reads, destructiveHint: false, idempotentHint: reads || IDEMPOTENT_WRITES.includes(t.name), openWorldHint: false });
    assert.ok(!('project' in t.inputSchema.properties), 'no project argument unless other projects are allowed');
  }
  assert.deepEqual(tools.find((t) => t.name === 'search_handoffs').inputSchema.required, ['query']);
});

test('each tool can be switched off, and the whole server too; settings apply on the next call', async () => {
  let cfg = config();
  const s = server(await projectWithHandoff('switches'), () => cfg);
  cfg = config({ tools: { search_handoffs: false, get_handoff: false } });
  assert.deepEqual((await s.rpc('tools/list')).result.tools.map((t) => t.name), ['list_handoffs', 'search_decisions', 'get_lineage', 'suggest_placement', 'link_session', 'list_projects', 'report_task_result']);
  const off = await s.call('get_handoff', {});
  assert.equal(off.isError, true);
  assert.match(off.content[0].text, /turned off .*carrycontext\.mcp\.tools\.get_handoff is false/);
  cfg = config({ enabled: false });
  assert.deepEqual((await s.rpc('tools/list')).result.tools, []);
  assert.match((await s.call('list_projects', {})).content[0].text, /carrycontext\.mcp\.enabled is false/);
  cfg = config();
  assert.match(await s.text('get_handoff', {}), /^<!-- carrycontext:handoff v1 -->/);
});

test('arguments are checked against the schema before a tool runs', async () => {
  const s = server(await projectWithHandoff('args'));
  const err = async (name, args) => {
    const r = await s.call(name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} should fail`);
    return r.content[0].text;
  };
  assert.match(await err('search_handoffs', {}), /Missing argument "query"/);
  assert.match(await err('search_handoffs', { query: 5 }), /"query" must be a string/);
  assert.match(await err('search_handoffs', { query: 'x'.repeat(301) }), /longer than 300/);
  assert.match(await err('list_handoffs', { limit: 0 }), /at least 1/);
  assert.match(await err('list_handoffs', { limit: 1000 }), /at most 200/);
  assert.match(await err('list_handoffs', { limit: 1.5 }), /whole number/);
  assert.match(await err('get_handoff', { path: '/etc/passwd' }), /Unknown argument "path"/);
  assert.match(await err('get_handoff', []), /must be an object/);
  assert.match(await err('search_handoffs', { query: '   ' }), /"query" is empty/);
  assert.equal((await s.rpc('tools/call', { name: 'rm_rf', arguments: {} })).error.code, ERR.INVALID_PARAMS);
  assert.equal((await s.rpc('tools/call', { arguments: {} })).error.code, ERR.INVALID_PARAMS);
  assert.ok(await s.text('list_projects', undefined), 'missing arguments mean none');
});

test('get_handoff, list_handoffs, search_handoffs and search_decisions read this project', async () => {
  const cwd = await projectWithHandoff('reader');
  const s = server(cwd);
  assert.match(await s.text('get_handoff', {}), /## Goal\n\nBuild the payments page/);
  assert.match(await s.text('list_handoffs', {}), /# Saved handoffs · reader\n\n## \(no branch\)\n- \*\*Work on reader\*\*: .* _\(\d{4}-\d\d-\d\d · claude · ✅ \d+ ⚠️ \d+ ❌ \d+ · \.carrycontext\/handoffs\/claude-work-on-reader--[\w-]+\.md\)_$/);
  assert.match(await s.text('search_handoffs', { query: 'payments page' }), /\*\*Work on reader\*\* on \(no branch\)/);
  assert.match(await s.text('search_handoffs', { query: 'zebra' }), /No saved handoff in reader contains every word of "zebra"/);
  const found = await s.text('search_decisions', { query: 'pnmp' });
  assert.match(found, /- Always use pnpm instead of npm\. _\(\(no branch\) · #1 · \d{4}-\d\d-\d\d · user request\)_/);
  assert.match(found, /\*\*Log integrity:\*\*\n- \(no branch\): ✅ 1 entry, none changed since written/);
  assert.match(await s.text('search_decisions', {}), /# Newest decisions/);
  assert.match(await s.text('search_decisions', { query: 'kubernetes' }), /No decision matches "kubernetes"/);
  assert.match(await s.text('search_decisions', { branch: 'nope' }), /No decisions logged in reader for branch "nope"/);

  const empty = server(env.project({ name: 'empty' }), () => normalizeConfig({ ...DEFAULTS, decisions: { log: false } }));
  assert.match(await empty.text('get_handoff', {}), /No handoff yet in empty/);
  assert.match(await empty.text('list_handoffs', {}), /No saved handoffs in empty yet/);
  assert.match(await empty.text('list_handoffs', { branch: 'x' }), /No saved handoffs for branch "x"/);
  assert.match(await empty.text('search_decisions', {}), /turned off \(carrycontext\.decisions\.log\)/);
  assert.match(await empty.text('list_projects', {}), /\*\*empty\*\* \(this project\) · no handoff yet\n\nOnly this project is available/);
});

test('get_handoff by branch, with the branches that have one when it is unknown', { skip: !hasGit }, async () => {
  const cwd = env.project({ git: true, branch: 'main', name: 'branches' });
  const file = writeClaude(cwd, 'b', [{ role: 'user', text: 'Build the cache layer', branch: 'main' }, { role: 'assistant', text: 'Done', branch: 'main' }]);
  await h.updateHandoff({ cwd, sessions: [{ adapter: getProvider('claude'), ref: { provider: 'claude', id: 'b', path: file, updatedAt: Date.now() } }], trigger: 't', config: DEFAULTS, getApiKey: noKey });
  const s = server(cwd);
  assert.match(await s.text('get_handoff', { branch: 'main' }), /Build the cache layer/);
  const r = await s.call('get_handoff', { branch: '../../etc' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /No handoff for branch "\.\.\/\.\.\/etc" in branches\. Branches with handoffs: main\./);
  assert.match(await s.text('list_projects', {}), /· branch main ·/);
  git(cwd, 'status');
});

test('other projects: only allowed ones, only by name, never by path; results say which project', async () => {
  const home = await projectWithHandoff('home');
  const allowed = await projectWithHandoff('client-a');
  const secret = await projectWithHandoff('client-b'); // not allowed
  const s = server(home, () => config({ allowedProjects: [allowed, '~/does-not-exist', 'relative/path', home] }));

  const { tools } = (await s.rpc('tools/list')).result;
  assert.ok(tools.find((t) => t.name === 'get_handoff').inputSchema.properties.project, 'project is offered once others are allowed');
  assert.ok(!tools.find((t) => t.name === 'list_projects').inputSchema.properties.project);

  const list = await s.text('list_projects', {});
  assert.match(list, /\*\*home\*\* \(this project\)/);
  assert.match(list, /\*\*client-a\*\*/);
  assert.doesNotMatch(list, /client-b|does-not-exist|relative/);
  assert.ok(!list.includes(env.home), 'no paths');

  assert.match(await s.text('get_handoff', { project: 'client-a' }), /# Handoff: client-a/);
  assert.match(await s.text('search_decisions', { project: 'client-a' }), /client-a/);
  for (const name of ['client-b', secret, '../client-b', 'home/../client-b']) {
    const r = await s.call('get_handoff', { project: name });
    assert.equal(r.isError, true, name);
    assert.match(r.content[0].text, /No project named .* is available\. Call list_projects/);
    assert.ok(!r.content[0].text.includes(env.home), 'the error never echoes a path back');
  }

  // Without an allowlist the argument is refused outright.
  const solo = await server(home).call('get_handoff', { project: 'client-a' });
  assert.match(solo.content[0].text, /Only this project is available/);
});

test('project names stay unique when folders share a name, and ~ is expanded', () => {
  const a = path.join(env.home, 'work', 'api');
  const b = path.join(env.home, 'personal', 'api');
  for (const dir of [a, b]) fs.mkdirSync(dir, { recursive: true });
  const projects = resolveProjects(env.project({ name: 'main-app' }), ['~/work/api', b, b]);
  assert.deepEqual(projects.map((p) => p.name), ['main-app', 'work/api', 'personal/api']);
  assert.deepEqual(projects.map((p) => p.home), [true, false, false]);
  assert.equal(pickProject(projects, undefined).name, 'main-app');
  assert.equal(pickProject(projects, '').name, 'main-app');
  assert.equal(pickProject(projects, 'personal/api').cwd, fs.realpathSync(b));
  const file = path.join(env.home, 'a-file');
  fs.writeFileSync(file, '');
  assert.equal(resolveProjects(env.project(), [file]).length, 1, 'a file is not a project');
});

test('every result is sanitized again and capped in length', async () => {
  const cwd = await projectWithHandoff('sanitized');
  // A log edited by hand could hold anything; the server still never returns a secret or a home path.
  const file = d.logFile(cwd, null);
  fs.appendFileSync(file, JSON.stringify({ v: 1, seq: 2, ts: new Date().toISOString(), branch: '', text: `key ${FAKE_SECRETS['anthropic-key']} in ${env.home}/x`, source: 'hand', session: '', trigger: '', prev: '', hash: '' }) + '\n');
  const s = server(cwd, () => config({ maxResultChars: 1000 }));
  const out = await s.text('search_decisions', { query: 'key' });
  assert.ok(!out.includes(FAKE_SECRETS['anthropic-key']));
  assert.ok(!out.includes(env.home));
  assert.match(out, /\[REDACTED:anthropic-key\] in ~\/x/);
  assert.match(out, /⚠️ an entry before entry 2 was removed, added or moved; treat its entries with care/);
  const long = await s.text('get_handoff', {});
  assert.ok(long.length < 1100);
  assert.match(long, /… \[truncated \d+ chars\]$/);
});

test('registry: names must be snake_case and unique; a tool can default to off', async () => {
  assert.throws(() => registry.registerTool({ name: 'Bad-Name', title: '', description: '', properties: {}, run: () => '' }), /snake_case/);
  assert.throws(() => registry.registerTool({ name: 'get_handoff', title: '', description: '', properties: {}, run: () => '' }), /already registered/);
  registry.registerTool({ name: 'test_optin', title: 'Opt-in', description: 'off unless switched on', properties: { flag: { type: 'boolean', description: 'x' } }, defaultEnabled: false, run: (ctx, a) => `flag=${a.flag}` });
  const off = server(env.project());
  assert.ok(!(await off.rpc('tools/list')).result.tools.some((t) => t.name === 'test_optin'));
  const on = server(env.project(), () => config({ tools: { test_optin: true } }));
  assert.equal(await on.text('test_optin', { flag: true }), 'flag=true');
  assert.match((await on.call('test_optin', { flag: 'yes' })).content[0].text, /must be true or false/);
});

test('stdio transport: one message per line, in order, across chunk boundaries; ends with the input', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (c) => (out += c));
  const done = serveStdio(server(env.project()).handlers, { input, output, log: () => {}, maxLineBytes: 5000 });
  const msg = (id, method) => JSON.stringify({ jsonrpc: '2.0', id, method });
  const all = `${msg(1, 'ping')}\n${msg(2, 'tools/list')}\nnot json\n\n${'x'.repeat(6000)}`;
  input.write(all.slice(0, 7));
  input.write(all.slice(7, 40));
  input.write(all.slice(40));
  input.end(`\n${msg(3, 'ping')}`); // last line without a newline
  await done;
  const replies = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(replies.map((r) => r.id), [1, 2, null, null, 3]);
  assert.equal(replies[2].error.code, ERR.PARSE);
  assert.match(replies[3].error.message, /too large/);
});

/** Run the real server process: send messages, return the replies once it exits. */
function runServer(command, args, messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, err, replies: out.trim() ? out.trim().split('\n').map((l) => JSON.parse(l)) : [] }));
    child.stdin.end(messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
  });
}

const SESSION = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_handoff', arguments: {} } },
];

test('the CLI serves MCP on stdio, prints nothing else on stdout, and reads allowed projects from the user config only', async () => {
  const cwd = await projectWithHandoff('cli');
  const other = await projectWithHandoff('other');
  // A project config can't allow other projects: mcp is a user-only setting.
  fs.writeFileSync(path.join(cwd, '.carrycontext', 'config.json'), JSON.stringify({ mcp: { allowedProjects: [other] } }));
  const before = await runServer(process.execPath, [CLI, 'mcp', '--cwd', cwd], [...SESSION, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_handoff', arguments: { project: 'other' } } }]);
  assert.equal(before.code, 0);
  assert.equal(before.replies[0].result.protocolVersion, '2025-03-26');
  assert.match(before.replies[1].result.content[0].text, /# Handoff: cli/);
  assert.equal(before.replies[2].result.isError, true);
  assert.match(before.err, /ignored mcp in \.carrycontext\/config\.json/);

  saveConfig(cwd, { ...DEFAULTS, mcp: { ...DEFAULTS.mcp, allowedProjects: [other] } });
  const after = await runServer(process.execPath, [CLI, 'mcp', '--cwd', cwd], [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_handoff', arguments: { project: 'other' } } }]);
  assert.match(after.replies[0].result.content[0].text, /# Handoff: other/);

  saveConfig(cwd, { ...DEFAULTS, mcp: { ...DEFAULTS.mcp, enabled: false } });
  const off = await runServer(process.execPath, [CLI, 'mcp', '--cwd', cwd], SESSION);
  assert.equal(off.code, 1);
  assert.deepEqual(off.replies, []);
  assert.match(off.err, /MCP server is turned off/);
  fs.rmSync(userConfigPath());
});

test('the launcher starts the server for the project it sits in, whatever the working folder', { skip: process.platform === 'win32' }, async () => {
  const cwd = await projectWithHandoff('launched');
  const launcher = clients.writeLauncher(cwd, CLI, process.execPath);
  assert.equal(launcher, path.join(cwd, '.carrycontext', 'hooks', 'mcp.sh'));
  assert.equal(fs.statSync(launcher).mode & 0o111, 0o111, 'executable');
  const res = await runServer('sh', [launcher], SESSION);
  assert.equal(res.code, 0, res.err);
  assert.match(res.replies[1].result.content[0].text, /# Handoff: launched/);
});

// ── get_lineage ──────────────────────────────────────────────────────────────────────────────

/**
 * A project whose graph holds: a ← b ← c (each continues the one before), d forked from b, b part
 * of task T1 of a plan, and b and c touching src/a.js.
 */
function lineageProject() {
  const cwd = env.project({ name: `lineage-${Math.random().toString(36).slice(2, 8)}` });
  const graph = openGraph(cwd, { backfill: false });
  const session = (id, title, branch, lastAt) => graph.addNode({ kind: 'session', key: `claude:${id}`, attrs: { provider: 'claude', sessionId: id, title, branch, lastAt } });
  const a = session('aaaa1111-0000-4000-8000-000000000001', 'Plan the importer', 'main', '2026-12-01T10:00:00.000Z');
  const b = session('bbbb2222-0000-4000-8000-000000000002', 'Build the importer', 'feature/import', '2026-12-02T10:00:00.000Z');
  const c = session('cccc3333-0000-4000-8000-000000000003', 'Test the importer', 'feature/import', '2026-12-03T10:00:00.000Z');
  const d = session('bbbb2222-ffff-4000-8000-000000000004', 'Try another importer', 'spike/import', '2026-12-02T12:00:00.000Z');
  const plan = graph.addNode({ kind: 'plan', key: 'plan:imports', attrs: { planId: 'imports', title: 'Importers', status: 'active' } });
  const task = graph.addNode({ kind: 'task', key: 'task:imports:T1', attrs: { plan: plan.id, taskId: 'T1', title: 'Importer core', status: 'ready' } });
  graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'explicit' });
  graph.addEdge({ from: c.id, to: b.id, type: 'continues', by: 'auto', confidence: 0.7 });
  graph.addEdge({ from: d.id, to: b.id, type: 'forks', by: 'explicit' });
  graph.addEdge({ from: task.id, to: plan.id, type: 'part_of', by: 'import' });
  graph.addEdge({ from: b.id, to: task.id, type: 'part_of', by: 'auto', confidence: 0.9 });
  const file = graph.addNode({ kind: 'file', key: 'file:src/a.js', attrs: { path: 'src/a.js' } });
  for (const x of [b, c]) graph.addEdge({ from: x.id, to: file.id, type: 'touches', by: 'auto' });
  return { cwd, graph, a, b, c, d, plan, task };
}

test('get_lineage: a tag gives what it came from and what came after, nearest first, with how each link was made', async () => {
  const { cwd, a, b, c, d, task, plan } = lineageProject();
  const s = server(cwd);
  const out = await s.text('get_lineage', { tag: c.id });
  assert.match(out, new RegExp(`## \\*\\*${c.id}\\*\\* · Test the importer \\(session, claude, \`feature/import\`, 2026-12-03\\)`));
  const up = out.split('# Came from')[1].split('# Led to')[0];
  assert.match(up, new RegExp(`step 1: \\*\\*${b.id}\\*\\* · Build the importer .*· continues, linked automatically \\(0\\.7\\)`));
  assert.match(up, new RegExp(`step 2: \\*\\*${a.id}\\*\\* · Plan the importer .*· continues`));
  assert.match(up, new RegExp(`${task.id}`), 'the task c is part of through b comes up too');
  assert.match(out, /Nothing continues from it yet/);

  const mid = await s.text('get_lineage', { tag: b.id, direction: 'down' });
  assert.ok(!mid.includes('Came from'));
  assert.match(mid, new RegExp(`step 1: \\*\\*${c.id}\\*\\*`));
  assert.match(mid, new RegExp(`step 1: \\*\\*${d.id}\\*\\* · Try another importer .*· forks`));
  assert.match(mid, /- \*\*Task:\*\* /, 'a session shows its task and plan');

  const root = await s.text('get_lineage', { tag: a.id, direction: 'up' });
  assert.match(root, /Nothing before it: it started here/);
  const shallow = await s.text('get_lineage', { tag: c.id, direction: 'up', depth: 1 });
  assert.ok(!shallow.includes(a.id) || shallow.split('# Came from')[1].indexOf(a.id) === -1, 'depth 1 stops at the parent');

  const planOut = await s.text('get_lineage', { tag: plan.id, direction: 'down' });
  assert.match(planOut, new RegExp(`step 1: \\*\\*${task.id}\\*\\* · T1 Importer core \\(task`));
  assert.match(planOut, new RegExp(`step 2: \\*\\*${b.id}\\*\\*`));
});

test('get_lineage: a session id (full or 8 characters) or a file finds the same lineage; a handoff tag stands for its session', async () => {
  const { cwd, graph, b, c } = lineageProject();
  const s = server(cwd);
  assert.match(await s.text('get_lineage', { session: 'cccc3333-0000-4000-8000-000000000003' }), new RegExp(c.id));
  assert.match(await s.text('get_lineage', { session: 'cccc3333' }), new RegExp(c.id));
  assert.match(await s.text('get_lineage', { session: 'CCCC3333' }), new RegExp(c.id), '8-character ids are case-insensitive');
  const two = await s.call('get_lineage', { session: 'bbbb2222' });
  assert.equal(two.isError, true, 'two sessions begin with these characters');
  assert.match(two.content[0].text, /matches 2 sessions/);
  assert.match((await s.call('get_lineage', { session: 'ffffffff' })).content[0].text, /No session with id "ffffffff"/);
  assert.match((await s.call('get_lineage', { session: '../etc/passwd' })).content[0].text, /not a session id/);

  const byFile = await s.text('get_lineage', { file: 'src/a.js', direction: 'up', depth: 1 });
  assert.match(byFile, /Sessions that edited `src\/a\.js`/);
  assert.ok(byFile.indexOf(c.id) < byFile.indexOf(b.id), 'newest session first');
  assert.match(await s.text('get_lineage', { file: path.join(cwd, 'src', 'a.js') }), /Sessions that edited/, 'an absolute path inside the project works');
  assert.match(await s.text('get_lineage', { file: 'src/none.js' }), /No recorded session edited src\/none\.js/);
  assert.match((await s.call('get_lineage', { file: '../outside.js' })).content[0].text, /not a file inside/);

  const handoff = graph.addNode({ kind: 'handoff', key: 'handoff:branches/x/handoffs/h.md', attrs: { file: 'branches/x/handoffs/h.md', session: b.id } });
  assert.match(await s.text('get_lineage', { tag: handoff.id }), new RegExp(`## \\*\\*${b.id}\\*\\*`));
});

test('get_lineage: bad input is refused with a message that says what to give', async () => {
  const { cwd, graph, c } = lineageProject();
  const s = server(cwd);
  const msg = async (args) => {
    const r = await s.call('get_lineage', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    return r.content[0].text;
  };
  assert.match(await msg({ tag: 'cc-12' }), /not a CarryContext tag/);
  assert.match(await msg({ tag: 'CC-ZZZZZZ' }), /not a CarryContext tag/);
  assert.match(await msg({ tag: 'cc-zzzzzz' }), /No lineage node cc-zzzzzz/);
  assert.match(await msg({ tag: graph.idFor('branch', 'branch:main') }), /not a CarryContext tag|No lineage node/, 'a branch is not lineage');
  assert.match(await msg({}), /exactly one of "tag", "session" or "file"/);
  assert.match(await msg({ tag: c.id, session: 'cccc3333' }), /exactly one/);
  assert.match(await msg({ tag: c.id, direction: 'left' }), /"direction" must be one of: up, down, both/);
  assert.match(await msg({ tag: c.id, depth: 6 }), /at most 5/);
  assert.match(await msg({ tag: c.id, depth: 0 }), /at least 1/);
  assert.match(await msg({ tag: c.id, command: 'rm -rf /' }), /Unknown argument "command"/);
});

test('get_lineage: a cycle in the graph ends the walk', async () => {
  const { cwd, graph, a, c } = lineageProject();
  graph.addEdge({ from: a.id, to: c.id, type: 'continues', by: 'user' }); // a ← b ← c ← a
  const out = await server(cwd).text('get_lineage', { tag: c.id, depth: 5 });
  for (const list of [out.split('# Came from')[1].split('# Led to')[0], out.split('# Led to')[1]]) {
    assert.equal(list.match(new RegExp(`step \\d: \\*\\*${a.id}\\*\\*`, 'g')).length, 1, 'each node once in each direction');
  }
});

test('get_lineage: its on/off setting, like every tool', async () => {
  const { cwd, c } = lineageProject();
  let cfg = config({ tools: { get_lineage: false } });
  const s = server(cwd, () => cfg);
  assert.ok(!(await s.rpc('tools/list')).result.tools.some((t) => t.name === 'get_lineage'));
  const off = await s.call('get_lineage', { tag: c.id });
  assert.equal(off.isError, true);
  assert.match(off.content[0].text, /turned off .*carrycontext\.mcp\.tools\.get_lineage is false/);
  cfg = config();
  assert.match(await s.text('get_lineage', { tag: c.id }), /Test the importer/);
});
