const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers/env');

const env = sandbox();
delete process.env.ANTIGRAVITY_BRAIN_DIR;
delete process.env.CARRYCONTEXT_ANTIGRAVITY_INDEX;
const { getProvider } = require('../src/providers');
test.after(() => env.cleanup());

const FIX = path.join(__dirname, 'fixtures', 'antigravity');
const ag = getProvider('antigravity');
const brain = () => path.join(process.env.HOME, '.gemini', 'antigravity', 'brain');
const indexPath = () => path.join(process.env.HOME, '.carrycontext', 'antigravity-sessions.json');

/** Install the fixture transcript as conversation `id`, with __CWD__ replaced. */
function install(id, cwd, { body } = {}) {
  const file = path.join(brain(), id, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body ?? fs.readFileSync(path.join(FIX, 'transcript.jsonl'), 'utf8').replaceAll('__CWD__', cwd));
  return file;
}
function writeIndex(cwd) {
  fs.mkdirSync(path.dirname(indexPath()), { recursive: true });
  fs.writeFileSync(indexPath(), fs.readFileSync(path.join(FIX, 'sessions.json'), 'utf8').replaceAll('__CWD__', cwd));
}
const reset = () => {
  fs.rmSync(brain(), { recursive: true, force: true });
  fs.rmSync(indexPath(), { force: true });
};

test('antigravity: missing brain folder and index give no sessions', async () => {
  reset();
  assert.deepEqual(await ag.listSessions(env.project()), []);
  assert.deepEqual(ag.auditFiles(env.project(), { all: true }), []);
});

test('antigravity: the index maps a conversation to its folder', async () => {
  reset();
  const cwd = env.project();
  // No path in this transcript is inside cwd, so only the index can place it.
  install('conv-aaa', '/elsewhere');
  writeIndex(cwd);
  const [ref, ...rest] = await ag.listSessions(cwd);
  assert.equal(rest.length, 0);
  assert.equal(ref.id, 'conv-aaa');
  assert.equal(ref.provider, 'antigravity');
  assert.match(ref.path, /transcript\.jsonl$/);
  assert.equal(ref.title, 'Add a greeting module');
  assert.equal(ag.rootOf('conv-aaa'), 'conv-root');
  assert.deepEqual(await ag.listSessions(env.project()), [], 'another folder does not see it');
});

test('antigravity: an index entry for another folder wins over file paths', async () => {
  reset();
  const cwd = env.project();
  install('conv-other', cwd); // touches cwd, but the index says it belongs elsewhere
  writeIndex(cwd);
  assert.deepEqual(await ag.listSessions(cwd), []);
});

test('antigravity: unindexed conversations are placed by the files their tool calls name', async () => {
  reset();
  const cwd = env.project();
  const other = env.project();
  install('conv-new', cwd);
  install('conv-lookalike', other, {
    // A path that only starts with cwd's name is not inside cwd; neither is text outside a Path arg.
    body: JSON.stringify({ type: 'GENERIC', status: 'DONE', content: `see ${cwd}/x.js`, tool_calls: [{ name: 'read_file', args: { Path: cwd + '-sibling/x.js' } }, { name: 'run_command', args: { CommandLine: `cat ${cwd}/a` } }] }) + '\n',
  });
  assert.deepEqual((await ag.listSessions(cwd)).map((s) => s.id), ['conv-new']);
  assert.deepEqual((await ag.listSessions(other)).map((s) => s.id), []);
});

test('antigravity: readSession maps steps, never thinking or file bodies', async () => {
  reset();
  const cwd = env.project();
  install('conv-aaa', cwd);
  writeIndex(cwd);
  const [ref] = await ag.listSessions(cwd);
  const messages = await ag.readSession(ref);
  assert.deepEqual(messages.filter((m) => m.role === 'user').map((m) => m.text), ['Add a greeting module']);
  assert.ok(messages.some((m) => m.role === 'assistant' && m.text === 'Done, the module exists.'));
  assert.ok(messages.some((m) => m.role === 'system' && /Quota hiccup/.test(m.text)));
  assert.ok(messages.every((m) => m.provider === 'antigravity'));
  const tools = messages.flatMap((m) => m.tools || []);
  const by = (n) => tools.filter((t) => t.name === n);
  assert.equal(by('write_file')[0].input.path, path.join(cwd, 'src', 'hello.js'));
  assert.equal(by('edit_file')[0].input.path, path.join(cwd, 'src', 'index.js'));
  assert.equal(by('read_file')[0].input.path, path.join(cwd, 'README.md'));
  assert.equal(by('run_shell_command')[0].input.command, 'npm test');
  assert.equal(by('run_shell_command')[0].ok, true);
  for (const n of ['update_focus', 'update_steps', 'manage_task', 'search_web']) assert.deepEqual(by(n)[0].input, {});
  const dump = JSON.stringify(messages);
  for (const secret of ['SECRET-THINKING-TEXT', 'more secret', 'SECRET-FILE-BODY', 'SECRET-OLD', 'SECRET-NEW', 'cursor at line 3']) {
    assert.ok(!dump.includes(secret), `${secret} must not be returned`);
  }
  assert.equal(ref.injected?.length, 1, 'a hook-written system message is kept apart');
});

test('antigravity: facts come out as edited, read and commands', async () => {
  reset();
  const cwd = env.project();
  install('conv-aaa', cwd);
  writeIndex(cwd);
  const [ref] = await ag.listSessions(cwd);
  const facts = require('../src/core/summarize').extractFacts(await ag.readSession(ref));
  assert.deepEqual(facts.edited.sort(), [path.join(cwd, 'src', 'hello.js'), path.join(cwd, 'src', 'index.js')].sort());
  assert.deepEqual(facts.read, [path.join(cwd, 'README.md')]);
  assert.deepEqual(facts.commands, ['npm test']);
});

test('antigravity: usage sums tokens per reply', async () => {
  reset();
  const cwd = env.project();
  install('conv-aaa', cwd);
  writeIndex(cwd);
  const [ref] = await ag.listSessions(cwd);
  const { records } = ag.readUsage(ref);
  assert.equal(records.length, 2);
  assert.ok(records.every((r) => r.model === 'synthetic-model-1'));
  const sum = (k) => records.reduce((n, r) => n + r[k], 0);
  assert.deepEqual([sum('input'), sum('output'), sum('cacheRead')], [300, 50, 120]);
  assert.equal(records[0].question, 'Add a greeting module');
});

test('antigravity: malformed lines and a corrupt index are skipped', async () => {
  reset();
  const cwd = env.project();
  install('conv-x', cwd); // fixture ends with a broken line
  fs.mkdirSync(path.dirname(indexPath()), { recursive: true });
  fs.writeFileSync(indexPath(), '{broken');
  const sessions = await ag.listSessions(cwd);
  assert.equal(sessions.length, 1);
  assert.equal((await ag.readSession(sessions[0])).length > 0, true);
  assert.equal(ag.rootOf('conv-x'), undefined);
});

test('antigravity: ids from a planted index cannot leave the brain folder', async () => {
  reset();
  const cwd = env.project();
  fs.mkdirSync(path.dirname(indexPath()), { recursive: true });
  fs.writeFileSync(indexPath(), JSON.stringify({ '../../evil': { cwd } }));
  assert.deepEqual(await ag.listSessions(cwd), []);
});

test('antigravity: Resume opens the app on the folder (macOS, no shell); elsewhere there is no launcher', () => {
  const dir = "/tmp/a folder with 'quotes'; rm -rf ~";
  assert.deepEqual(ag.launch.app(dir, 'darwin'), { command: 'open', args: ['-a', 'Antigravity', dir] });
  assert.equal(ag.launch.app(dir, 'linux'), undefined);
  assert.equal(ag.launch.app(dir, 'win32'), undefined);
});
