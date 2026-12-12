// Resuming an existing session (src/core/resume.js and the providers' `resume` field): which command is
// built, that nothing unchecked reaches a shell, when a session can't be reopened, link handling and the
// lines CodeLens sits on. The VS Code side (command, link, lenses) runs in test/vscode/suite.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox, hasGit, git } = require('./helpers/env');

const env = sandbox();
const { UUID, commandOnPath, parseResumeLink, lookup, planResume, handoffLenses, describePlan, handoffToCopy } = require('../src/core/resume');
const { shellQuoteFor } = require('../src/core/util');
const { openGraph } = require('../src/core/graph/store');
const { keys, tagOf } = require('../src/core/graph/tags');
const { getProvider } = require('../src/providers');
test.after(() => env.cleanup());

const ID = '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1';
const posix = shellQuoteFor('linux');
const windows = shellQuoteFor('win32');
const hostile = ["x'; rm -rf ~ #", 'a b', '$(touch pwned)', '`id`', `${ID}; id`, `${ID} --dangerously-skip-permissions`, '', '../../etc/passwd', ID.toUpperCase(), `${ID}\n`];

const sessionNode = (attrs) => ({ id: 'cc-aaaaaa', kind: 'session', attrs: { provider: 'claude', sessionId: ID, folder: '.', ...attrs } });
/** The Claude adapter with its CLI check and transcript check set to what the test needs. */
const adapter = (resume = {}) => ({ ...getProvider('claude'), resume: { ...getProvider('claude').resume, check: async () => ({ ok: true }), exists: () => true, ...resume } });
/** A graph with one session in a new folder. */
function withSession(attrs = {}, id = ID) {
  const cwd = env.project();
  const graph = openGraph(cwd, { backfill: false });
  const node = graph.addNode({ kind: 'session', key: keys.session('claude', id), attrs: { provider: 'claude', sessionId: id, folder: '.', ...attrs } });
  return { cwd, graph, node };
}

test('each provider builds its resume command; Gemini has none, on purpose', () => {
  assert.equal(getProvider('claude').resume.terminal(ID, posix), `claude --resume '${ID}'`);
  assert.equal(getProvider('codex').resume.terminal(ID, posix), `codex resume '${ID}'`);
  assert.equal(getProvider('claude').resume.terminal(ID, windows), `claude --resume "${ID}"`);
  assert.equal(getProvider('gemini').resume, undefined, 'resuming by number or "latest" could open another session');
  assert.equal(getProvider('copilot').resume, undefined);
  for (const id of ['claude', 'codex']) assert.equal(getProvider(id).resume.idPattern, UUID);
});

test('ids with quotes, semicolons, $(), backticks, spaces or newlines are rejected by the id pattern', () => {
  assert.ok(UUID.test(ID));
  for (const bad of hostile) assert.equal(UUID.test(bad), false, JSON.stringify(bad));
});

test('whatever slips past the pattern is quoted into a single word on both platforms', () => {
  // The pattern is the gate; quoting is the second lock. POSIX single quotes close and reopen around a quote.
  assert.equal(posix("a'b"), `'a'\\''b'`);
  assert.equal(posix('$(id);`id`'), "'$(id);`id`'");
  assert.equal(windows('a"b c'), '"a\\"b c"');
  assert.equal(shellQuoteFor('darwin'), shellQuoteFor('linux'));
  for (const s of hostile) {
    const cmd = getProvider('claude').resume.terminal(s, posix);
    assert.ok(cmd.startsWith("claude --resume '") && cmd.endsWith("'"), cmd);
    const word = cmd.slice('claude --resume '.length).replace(/'\\''/g, '');
    assert.equal(word.split("'").length, 3, `one quoted word: ${cmd}`);
  }
});

test('planResume: the command, run in the session folder', async () => {
  const { cwd, node } = withSession();
  const plan = await planResume({ node, cwd, adapter: adapter(), quote: posix });
  assert.deepEqual(plan, { ok: true, command: `claude --resume '${ID}'`, folder: cwd, label: 'Claude Code', sessionId: ID });
  assert.equal(describePlan(plan), `claude --resume '${ID}'\n\nin ${cwd}`);
});

test('planResume: a Claude session of this folder opens in the Claude Code chat panel when its extension is installed', async () => {
  const { cwd, node } = withSession();
  const installed = [];
  const chat = { scheme: 'vscode', installed: (id) => (installed.push(id), true) };
  // The CLI isn't needed for the chat panel: a failing check doesn't matter.
  const plan = await planResume({ node, cwd, adapter: adapter({ check: async () => ({ ok: false, reason: 'no claude on PATH' }) }), quote: posix, chat });
  assert.deepEqual(plan, { ok: true, chat: `vscode://anthropic.claude-code/open?session=${ID}`, folder: cwd, label: 'Claude Code', sessionId: ID });
  assert.deepEqual(installed, ['anthropic.claude-code']);
  assert.equal(describePlan(plan), `open session ${ID} in Claude Code's chat panel\n\nin ${cwd}`);
  const insiders = await planResume({ node, cwd, adapter: adapter(), quote: posix, chat: { scheme: 'vscode-insiders', installed: () => true } });
  assert.equal(insiders.ok && 'chat' in insiders && insiders.chat, `vscode-insiders://anthropic.claude-code/open?session=${ID}`);
});

test('planResume: the terminal is used when the setting says so, the extension is missing, or the session ran in another folder', async () => {
  const { cwd, node } = withSession();
  const terminal = { ok: true, command: `claude --resume '${ID}'`, folder: cwd, label: 'Claude Code', sessionId: ID };
  assert.deepEqual(await planResume({ node, cwd, adapter: adapter(), quote: posix }), terminal, 'no chat option: the setting is "terminal"');
  assert.deepEqual(await planResume({ node, cwd, adapter: adapter(), quote: posix, chat: { scheme: 'vscode', installed: () => false } }), terminal, 'Claude Code extension not installed');
  // A session of another folder: the extension would look it up in this window's folder and open an empty chat.
  const other = path.join(cwd, 'story');
  fs.mkdirSync(other);
  const elsewhere = sessionNode({ folder: 'story' });
  const plan = await planResume({ node: elsewhere, cwd, adapter: adapter(), quote: posix, chat: { scheme: 'vscode', installed: () => true } });
  assert.equal(plan.ok && 'command' in plan && plan.command, `claude --resume '${ID}'`);
  assert.equal(plan.ok && plan.folder, other);
  // A missing transcript is caught before the chat panel opens (it would start an empty chat).
  const gone = await planResume({ node, cwd, adapter: adapter({ exists: () => false }), quote: posix, chat: { scheme: 'vscode', installed: () => true } });
  assert.deepEqual(gone, { ok: false, reason: 'Claude Code no longer has the transcript of this session' });
  // A provider with no chat link (Codex) always uses its terminal.
  const codex = { ...getProvider('codex'), resume: { ...getProvider('codex').resume, check: async () => ({ ok: true }), exists: () => true } };
  const codexPlan = await planResume({ node: sessionNode({ provider: 'codex', sessionId: ID }), cwd, adapter: codex, quote: posix, chat: { scheme: 'vscode', installed: () => true } });
  assert.equal(codexPlan.ok && 'command' in codexPlan, true);
});

test("planResume: a provider that can open sessions only in its chat panel explains when it can't", async () => {
  const { cwd } = withSession();
  const chatOnly = adapter({ terminal: undefined });
  const elsewhere = sessionNode({ folder: 'story' });
  fs.mkdirSync(path.join(cwd, 'story'));
  const plan = await planResume({ node: elsewhere, cwd, adapter: chatOnly, quote: posix, chat: { scheme: 'vscode', installed: () => true } });
  assert.equal(plan.ok, false);
  assert.match(plan.ok ? '' : plan.reason, /only in its chat panel, from this session's own folder/);
});

test('planResume: a session from a worktree runs in that worktree', { skip: !hasGit && 'git missing' }, async () => {
  const main = env.project({ git: true, name: 'app' });
  const story = path.join(path.dirname(main), 'app-T2');
  git(main, 'worktree', 'add', '-q', '-b', 'feature/T2', story);
  const graph = openGraph(main, { backfill: false });
  // The graph keeps the folder relative to the main folder, so a worktree beside it starts with "..".
  const node = graph.addNode({ kind: 'session', key: keys.session('claude', ID), attrs: { provider: 'claude', sessionId: ID, folder: '../app-T2' } });
  // Whether the panel is open on the main folder or on the worktree, the terminal opens in the worktree.
  for (const cwd of [main, story]) {
    const plan = await planResume({ node, cwd, adapter: adapter(), quote: posix });
    assert.equal(plan.ok && plan.folder, story);
  }
});

test('planResume: every way a session can be un-resumable gives a reason, so the caller can offer the handoff', async () => {
  const { cwd, node } = withSession();
  const why = async (n, a) => {
    const plan = await planResume({ node: n, cwd, adapter: a, quote: posix });
    assert.equal(plan.ok, false);
    return plan.reason;
  };
  assert.match(await why(sessionNode({ partialId: true, sessionId: '8f01aa46' }), adapter()), /first 8 characters/);
  assert.match(await why(sessionNode({ sessionId: undefined }), adapter()), /first 8 characters/);
  assert.match(await why(sessionNode({ sessionId: "x'; id" }), adapter()), /isn't a Claude Code session id/);
  assert.match(await why(node, getProvider('gemini')), /Gemini CLI has no way to reopen a session by its id/);
  assert.match(await why(node, undefined), /claude has no way/);
  assert.match(await why(sessionNode({ folder: 'gone' }), adapter()), /folder it ran in no longer exists/);
  assert.match(await why(node, adapter({ check: async () => ({ ok: false, reason: "the Claude Code command (claude) isn't installed or isn't on PATH" }) })), /isn't installed/);
  assert.match(await why(node, adapter({ exists: () => false })), /no longer has the transcript/);
});

test("the transcript check follows each provider's own storage", () => {
  const cwd = env.project();
  const claude = getProvider('claude').resume;
  assert.equal(claude.exists(cwd, ID), false);
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${ID}.jsonl`), '{}\n');
  assert.equal(claude.exists(cwd, ID), true);

  const codex = getProvider('codex').resume;
  assert.equal(codex.exists(cwd, ID), false);
  const day = path.join(process.env.CODEX_HOME, 'sessions', '2025', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2025-01-02T03-04-05-${ID}.jsonl`), '{}\n');
  assert.equal(codex.exists(cwd, ID), true, 'rollouts of any age count');
});

test('commandOnPath looks at the files on PATH, with PATHEXT on Windows', () => {
  const bin = path.join(env.root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), '');
  fs.writeFileSync(path.join(bin, 'codex.CMD'), '');
  fs.mkdirSync(path.join(bin, 'gemini'));
  assert.equal(commandOnPath('claude', { PATH: bin }, 'linux'), true);
  assert.equal(commandOnPath('codex', { PATH: bin }, 'linux'), false);
  assert.equal(commandOnPath('codex', { PATH: bin, PATHEXT: '.EXE;.CMD' }, 'win32'), true);
  assert.equal(commandOnPath('gemini', { PATH: bin }, 'linux'), false, 'a folder is not a command');
  assert.equal(commandOnPath('claude', { PATH: '' }, 'linux'), false);
});

test('the Claude and Codex checks report a missing CLI with the reason', async () => {
  const saved = process.env.PATH;
  process.env.PATH = path.join(env.root, 'empty');
  try {
    assert.deepEqual(await getProvider('claude').resume.check(), { ok: false, reason: "the Claude Code command (claude) isn't installed or isn't on PATH" });
    assert.equal((await getProvider('codex').resume.check()).ok, false);
  } finally {
    process.env.PATH = saved;
  }
});

test('links: only a valid tag is accepted', () => {
  const link = (query, p = '/resume') => parseResumeLink({ path: p, query });
  const tag = tagOf(`claude:${ID}`);
  assert.deepEqual(link(`tag=${tag}`), { ok: true, tag });
  assert.equal(link(`tag=${tagOf(`claude:${ID}`, 8)}`).ok, true, '8-character tags are tags too');
  const rejected = [
    'tag=cc-abc', // short
    'tag=CC-ABCDEF', // wrong case
    'tag=cc-ilou12', // letters outside the alphabet
    `tag=${tag}&sessionId=${ID}`, // extra parameter
    `tag=${tag}&tag=${tag}`, // repeated
    `sessionId=${ID}`,
    `path=/etc&tag=${tag}`,
    `command=rm&tag=${tag}`,
    `tag=${tag};id`,
    `tag=${tag}%0A`,
    `tag=${encodeURIComponent("cc-abcdef' ; id")}`,
    'tag=',
    '',
    `Tag=${tag}`,
  ];
  for (const q of rejected) assert.equal(link(q).ok, false, q);
  assert.equal(link(`tag=${tag}`, '/other').ok, false);
  assert.equal(link(`tag=${tag}`, '/resume/extra').ok, false);
});

test('links: an unknown tag, or one that is not a session, is an error with nothing to run', () => {
  const { graph, node } = withSession();
  assert.equal(lookup(graph, { tag: node.id }).node.id, node.id);
  assert.match(lookup(graph, { tag: 'cc-zzzzzz' }).error, /No session with tag cc-zzzzzz/);
  const task = graph.addNode({ kind: 'task', key: keys.task('p', 'T1') });
  assert.match(lookup(graph, { tag: task.id }).error, /is a task, not a session/);
  assert.equal(lookup(graph, { provider: 'claude', sessionId: ID }).node.id, node.id);
  assert.equal(lookup(graph, { provider: 'claude', sessionId: ID.slice(0, 8) }).node.id, node.id, 'the 8 characters a Sources line shows');
  assert.match(lookup(graph, { provider: 'codex', sessionId: ID }).error, /No session codex/);
});

test('CodeLens sits on the Tag and Session IDs lines of a handoff, and nowhere in other files', () => {
  const other = '73ba6f10-8a1f-4a43-9b6e-1c2d3e4f5a6b';
  const doc = ['<!-- carrycontext:handoff v1 -->', '# Handoff', '', '- **Session:** x', '- **Tag:** cc-akg9df', '- **Parent:** cc-mzatpq', `- **Session IDs:** claude \`${ID}\`, codex \`${other}\``, '- **Topics:** #a'].join('\n');
  assert.deepEqual(handoffLenses(doc), [
    { line: 4, kind: 'tag', tag: 'cc-akg9df' },
    { line: 6, kind: 'sessions', sessions: [{ provider: 'claude', id: ID }, { provider: 'codex', id: other }] },
  ]);
  assert.deepEqual(handoffLenses(doc.replace('cc-akg9df', 'cc-nope')).map((l) => l.kind), ['sessions'], 'an invalid tag gets no lens');
  assert.deepEqual(handoffLenses(doc.replace('<!-- carrycontext:handoff v1 -->', '')), [], 'only CarryContext handoffs');
  assert.deepEqual(handoffLenses('# notes\n- **Tag:** cc-akg9df'), []);
  // A Cursor rule file keeps the marker after its frontmatter.
  assert.equal(handoffLenses(`---\nalwaysApply: true\n---\n${doc}`).length, 2);
});

test("Copy handoff copies the session's own handoff, even compressed or archived; else the current one", () => {
  const pack = require('../src/core/pack');
  const dir = env.project();
  const handoffs = path.join(dir, '.carrycontext', 'handoffs');
  const current = path.join(dir, '.carrycontext', 'handoff.md');
  fs.mkdirSync(path.join(handoffs, 'feature__x'), { recursive: true });
  fs.writeFileSync(current, '# Current handoff\n');

  const plain = path.join(handoffs, 'feature__x', 'claude-a--1.md');
  fs.writeFileSync(plain, '# Session A\n');
  assert.equal(handoffToCopy(plain, current), '# Session A\n');
  const { gz } = pack.compressHandoff(plain);
  assert.equal(handoffToCopy(gz, current), '# Session A\n', 'compressed');
  const { archive } = pack.addToArchive(handoffs, 'feature__x', [{ file: 'claude-b--1.md', at: Date.now(), meta: {}, text: '# Session B\n' }]);
  assert.equal(handoffToCopy(`${archive}#claude-b--1.md`, current), '# Session B\n', 'archived: not the current handoff');

  assert.equal(handoffToCopy(path.join(handoffs, 'gone.md'), current), '# Current handoff\n', 'a session file that is gone');
  assert.equal(handoffToCopy(undefined, current), '# Current handoff\n', 'no session file');
  fs.rmSync(current);
  assert.equal(handoffToCopy(undefined, current), null, 'nothing to copy');
});
