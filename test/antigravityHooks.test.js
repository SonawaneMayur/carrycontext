// @ts-check
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sandbox } = require('./helpers/env');

const env = sandbox();
delete process.env.ANTIGRAVITY_BRAIN_DIR;
delete process.env.CARRYCONTEXT_ANTIGRAVITY_INDEX;
const ag = require('../src/core/antigravityHooks');
const { loadConfig } = require('../src/core/config');
const { paths } = require('../src/core/handoff');
test.after(() => env.cleanup());

const CLI = path.join(__dirname, '..', 'bin', 'carrycontext.js');
const FIX = path.join(__dirname, 'fixtures', 'antigravity');
const home = () => /** @type {string} */ (process.env.HOME);
const indexPath = () => path.join(home(), '.carrycontext', 'antigravity-sessions.json');
const index = () => JSON.parse(fs.readFileSync(indexPath(), 'utf8'));
const SECRET_INPUT = 'USER-MESSAGE-CANARY-7f3a';

function install(id, cwd) {
  const file = path.join(home(), '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, fs.readFileSync(path.join(FIX, 'transcript.jsonl'), 'utf8').replaceAll('__CWD__', cwd));
  return file;
}
const payload = (over = {}) => ({ conversationId: 'conv-1', rootConversationId: 'conv-1', hookEventName: 'Stop', lastUserInput: SECRET_INPUT, modelName: 'm', transcriptPath: '/elsewhere/t.jsonl', ...over });
const deps = { loadConfig, getApiKey: async () => undefined };

test('antigravity hooks: a workspace folder is the project; home, / and CarryContext data fall back to the global store', () => {
  const proj = env.project();
  assert.deepEqual(ag.resolveProject({ workspacePaths: [proj], cwd: '/' }), { cwd: proj, isGlobal: false });
  assert.deepEqual(ag.resolveProject({ cwd: proj }), { cwd: proj, isGlobal: false });
  const g = { cwd: ag.globalStoreRoot(), isGlobal: true };
  assert.deepEqual(ag.resolveProject({ cwd: home() }), g);
  assert.deepEqual(ag.resolveProject({ workspacePaths: ['/'] }), g);
  assert.deepEqual(ag.resolveProject({ cwd: 'relative/dir' }), g);
  assert.deepEqual(ag.resolveProject({ cwd: path.join(home(), 'missing') }), g);
  // The bug the prototype had: the global store itself was taken for a project.
  assert.deepEqual(ag.resolveProject({ cwd: ag.globalStoreRoot() }), g);
  assert.deepEqual(ag.resolveProject({}), g);
});

test('antigravity hooks: the session index keeps folder and fork root, refuses unsafe ids, and never the user message', () => {
  const proj = env.project();
  ag.recordSession(payload({ conversationId: 'conv-2', rootConversationId: 'conv-0' }), { cwd: proj, isGlobal: false });
  ag.recordSession(payload({ conversationId: '../evil' }), { cwd: proj, isGlobal: false });
  const idx = index();
  assert.equal(idx['conv-2'].cwd, proj);
  assert.equal(idx['conv-2'].rootConversationId, 'conv-0');
  assert.equal(idx['../evil'], undefined);
  assert.ok(!fs.readFileSync(indexPath(), 'utf8').includes(SECRET_INPUT));
});

test('antigravity hooks: SessionStart injects the sanitized handoff, and nothing when there is none', () => {
  const proj = env.project({ git: true });
  assert.deepEqual(ag.sessionStart(payload({ workspacePaths: [proj] }), loadConfig), {});
  fs.mkdirSync(paths(proj).dir, { recursive: true });
  fs.writeFileSync(paths(proj).handoff, `# Handoff: demo\n\n- **Tag:** cc-abc123\n\nkey sk-ant-api03-${'A'.repeat(40)}\n${'x'.repeat(8000)}`);
  const reply = ag.sessionStart(payload({ workspacePaths: [proj] }), loadConfig);
  const text = reply.injectSteps[0].systemMessage.systemMessage;
  assert.match(text, /cc-abc123/);
  assert.ok(!text.includes('sk-ant-api03-AAAA'), 'secrets are redacted');
  assert.match(text, /truncated: call the CarryContext MCP tool get_handoff/);
  assert.ok(text.length < 7000);
});

test('antigravity hooks: the Stop spool keeps only the needed fields, and skips mid-task turns', () => {
  const proj = env.project();
  // A cliPath that exits at once: the spawned worker must not consume the spool during the test.
  const noop = path.join(proj, 'noop.js');
  fs.writeFileSync(noop, '');
  assert.equal(ag.spoolStop(payload({ cwd: proj, continuationActive: true }), noop), null);
  assert.equal(ag.spoolStop(payload({ conversationId: 'a/b', cwd: proj }), noop), null);
  const file = /** @type {string} */ (ag.spoolStop(payload({ cwd: proj }), noop));
  const spooled = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(spooled).sort(), ['conversationId', 'cwd', 'hookEventName', 'rootConversationId']);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(SECRET_INPUT));
  assert.deepEqual(ag.pendingStops(proj), [file]);
});

test('antigravity hooks: the worker writes the project handoff from the transcript it finds by id', async () => {
  const proj = env.project({ git: true });
  install('conv-w', proj);
  const spool = path.join(paths(proj).inbox, 'antigravity', 'x.json');
  fs.mkdirSync(path.dirname(spool), { recursive: true });
  fs.writeFileSync(spool, JSON.stringify({ conversationId: 'conv-w', workspacePaths: [proj], terminationReason: 'done;rm -rf' }));
  const res = await ag.processStop(spool, deps);
  assert.ok(res && !('ignored' in res), JSON.stringify(res));
  assert.equal(res.cwd, proj);
  assert.equal(res.isGlobal, false);
  assert.ok(fs.existsSync(paths(proj).handoff));
  assert.match(fs.readFileSync(paths(proj).handoff, 'utf8'), /antigravity:Stop:donerm-rf/);
  assert.ok(!fs.existsSync(spool) && !fs.existsSync(`${spool}.working`), 'the spool is consumed');
  assert.equal(await ag.processStop(spool, deps), null, 'a payload is processed once');
});

test('antigravity hooks: a forked conversation continues the one it was forked from', async () => {
  const proj = env.project({ git: true });
  const stop = async (conversationId, rootConversationId) => {
    install(conversationId, proj);
    const spool = path.join(proj, `${conversationId}.json`);
    fs.writeFileSync(spool, JSON.stringify({ conversationId, rootConversationId, workspacePaths: [proj] }));
    return ag.processStop(spool, deps);
  };
  await stop('conv-root', 'conv-root');
  await stop('conv-fork', 'conv-root');
  const { openGraph } = require('../src/core/graph/store');
  const graph = openGraph(proj);
  const fork = graph.findBySession('antigravity', 'conv-fork');
  const root = graph.findBySession('antigravity', 'conv-root');
  assert.ok(fork && root && fork.id !== root.id);
  const up = graph.ancestors(fork.id).find((a) => a.node.id === root.id);
  assert.ok(up, 'the fork continues its root');
  assert.equal(up.edge.type, 'continues');
  assert.equal(up.edge.by, 'auto');
});

test('antigravity hooks: a missing transcript is ignored, not written', async () => {
  const proj = env.project();
  const spool = path.join(proj, 'p.json');
  fs.writeFileSync(spool, JSON.stringify({ conversationId: 'conv-none', cwd: proj }));
  assert.deepEqual(await ag.processStop(spool, deps), { ignored: 'transcript not found' });
  assert.ok(!fs.existsSync(paths(proj).handoff));
});

test('antigravity hooks: the CLI always replies with JSON, even to garbage', () => {
  const run = (event, input) => spawnSync(process.execPath, [CLI, 'hook', 'antigravity', event], { input, env: process.env, encoding: 'utf8' });
  for (const input of ['', 'not json', '[1,2]', JSON.stringify({ conversationId: '../x' })]) {
    for (const event of ['SessionStart', 'Stop', 'Unknown']) {
      const r = run(event, input);
      assert.equal(r.status, 0, `${event} ${input}: ${r.stderr}`);
      assert.doesNotThrow(() => JSON.parse(r.stdout), `${event} ${input}: ${r.stdout}`);
    }
  }
  const proj = env.project({ git: true });
  fs.mkdirSync(paths(proj).dir, { recursive: true });
  fs.writeFileSync(paths(proj).handoff, '# Handoff: demo\n\n- **Tag:** cc-zzz999\n');
  const r = run('SessionStart', JSON.stringify(payload({ workspacePaths: [proj] })));
  assert.match(JSON.parse(r.stdout).injectSteps[0].systemMessage.systemMessage, /cc-zzz999/);
});
