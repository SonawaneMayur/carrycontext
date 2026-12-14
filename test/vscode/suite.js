// Runs inside VS Code's extension host, started by test/vscode/run.js. VS Code calls run();
// if it rejects, the run fails. No test framework: each check is an async function using node:assert.
// Not named *.test.js, so `npm test` (which has no VS Code) skips it.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const EXTENSION_ID = 'sonawanemayur.carrycontext';
const project = process.env.CARRYCONTEXT_TEST_PROJECT;
const home = process.env.CARRYCONTEXT_TEST_HOME;

/** Poll until fn() is truthy, or fail after `ms`. */
async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out after ${ms} ms waiting for ${what}`);
}

const checks = [];
const check = (name, fn) => checks.push({ name, fn });

check('runs in the sandbox HOME and opens the sample project', () => {
  assert.ok(home && project, 'start this suite with npm run test:vscode');
  assert.equal(os.homedir(), home);
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(folder, 'no folder is open');
  assert.equal(fs.realpathSync(folder), project);
});

check('the extension activates without throwing', async () => {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(ext, `${EXTENSION_ID} is not loaded`);
  await ext.activate();
  assert.equal(ext.isActive, true);
});

check('every command in package.json is registered', async () => {
  const contributed = vscode.extensions.getExtension(EXTENSION_ID).packageJSON.contributes.commands.map((c) => c.command);
  const registered = new Set(await vscode.commands.getCommands(true));
  assert.deepEqual(contributed.filter((id) => !registered.has(id)), [], 'contributed in package.json but not registered');
});

check('the Search and Handoffs panels open', async () => {
  await vscode.commands.executeCommand('carrycontext.search.focus');
  await vscode.commands.executeCommand('carrycontext.handoffs.focus');
});

check('Show Lineage opens the lineage panel', async () => {
  await vscode.commands.executeCommand('carrycontext.showLineage');
  const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label));
  await waitFor(() => tabs().includes('CarryContext Lineage'), `the lineage tab (open: ${tabs().join(', ')})`);
});

check('Getting Started opens the walkthrough', async () => {
  await vscode.commands.executeCommand('carrycontext.gettingStarted');
  const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label));
  await waitFor(() => tabs().some((label) => /welcome|walkthrough|getting started/i.test(label)), `the walkthrough tab (open: ${tabs().join(', ')})`);
});

check('Install Claude Code Hooks writes the hooks into the open project', async () => {
  const settings = path.join(project, '.claude', 'settings.local.json');
  // Not awaited: the command returns its "hooks installed" notification, which stays open.
  vscode.commands.executeCommand('carrycontext.installClaudeHooks');
  await waitFor(() => fs.existsSync(settings), '.claude/settings.local.json');
  const { hooks } = JSON.parse(fs.readFileSync(settings, 'utf8'));
  for (const event of ['PreCompact', 'SessionEnd', 'SessionStart']) assert.ok(hooks?.[event]?.length, `no ${event} hook`);
  assert.ok(fs.existsSync(path.join(project, '.carrycontext', 'hooks', 'claude-hook.sh')), 'no hook script');
});

/** The extension's own copy of a source module, so these checks use what it runs. */
const own = (rel) => require(path.join(vscode.extensions.getExtension(EXTENSION_ID).extensionPath, 'src', ...rel.split('/')));

check('chat: this VS Code has the chat and language-model APIs; the participant handler runs in the real extension host', async () => {
  const chat = own('features/chat.js');
  assert.deepEqual(chat.chatFeatures(vscode), { participant: true, lm: true });
  assert.equal(vscode.extensions.getExtension(EXTENSION_ID).packageJSON.contributes.chatParticipants[0].id, chat.PARTICIPANT_ID);
  // VS Code accepts only participants declared in package.json, and the extension already holds
  // carrycontext.chat, so a second registration is caught here, not sent to VS Code. Everything
  // else is the real API: Uri, the language models, the command list.
  const made = [];
  const real = { ...vscode, chat: { createChatParticipant: (id, handler) => (made.push({ id, handler }), { dispose() {} }) } };
  const subscriptions = [];
  const used = [];
  const res = chat.register(
    { subscriptions, extensionUri: vscode.extensions.getExtension(EXTENSION_ID).extensionUri },
    { vscode: real, cwd: () => project, config: () => ({ chat: { model: 'auto' } }), getApiKey: async () => undefined, index: async () => ({ docs: [] }), searchView: { useLanguageModels: (lm) => used.push(lm) } },
  );
  assert.equal(res.participant, true);
  assert.equal(made[0].id, chat.PARTICIPANT_ID);
  // With --disable-extensions nothing provides a model: the list is empty, not an error.
  assert.deepEqual(await used[0].select(), []);
  const said = [];
  const stream = { markdown: (t) => said.push(t), progress() {}, anchor() {}, reference() {}, button() {} };
  await made[0].handler({ command: 'place', prompt: '' }, { history: [] }, stream, new vscode.CancellationTokenSource().token);
  // T8 replaced the placeholder: the sandbox project has no chats yet, and /place says so.
  assert.equal(said.join(''), 'No chats in this folder yet.');
  said.length = 0;
  await made[0].handler({ command: 'lineage', prompt: 'not-a-tag' }, { history: [] }, stream, new vscode.CancellationTokenSource().token);
  assert.match(said.join(''), /Give a tag/);
});

check('chat: without the chat or language-model APIs, or with ones that refuse, the panel chat still answers with another model', async () => {
  const chat = own('features/chat.js');
  const { SearchView } = own('searchView.js');
  const refuse = () => {
    throw new Error('proposed API, not enabled');
  };
  // A chat the panel can find: a Claude transcript for the sample project in the sandbox HOME.
  const dir = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const id = '5a5a5a5a-1111-4111-8111-5a5a5a5a5a5a';
  const line = (role, text) => JSON.stringify({ type: role, sessionId: id, cwd: project, timestamp: new Date().toISOString(), message: { role, content: [{ type: 'text', text }] } });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${line('user', 'Pick a storage format for the pelican cache')}\n${line('assistant', 'We chose JSONL for the pelican cache.')}\n`);

  for (const [name, stripped] of [
    ['no APIs (VS Code before 1.91)', { ...vscode, chat: undefined, lm: undefined, LanguageModelChatMessage: undefined }],
    ['APIs that refuse', { ...vscode, chat: { createChatParticipant: refuse }, lm: { selectChatModels: refuse } }],
  ]) {
    const subscriptions = [];
    let lm;
    const res = chat.register({ subscriptions }, { vscode: stripped, cwd: () => project, config: () => ({}), getApiKey: async () => undefined, index: async () => ({ docs: [] }), log: () => {}, searchView: { useLanguageModels: (x) => (lm = x) } });
    assert.equal(res.participant, false, name);
    assert.equal(subscriptions.length, 0, name);

    const posted = [];
    let handler;
    const prompts = [];
    const view = new SearchView({
      cwd: () => project,
      config: () => ({ sources: ['claude'], redact: { enabled: true, extraPatterns: [] }, summarizer: { provider: 'fake', model: '', baseUrl: '' }, chat: { model: 'auto' } }),
      getApiKey: async () => undefined,
      openFile: () => {},
      createHandoff: async () => undefined,
      models: { llms: (p) => (p === 'fake' ? { label: 'Fake summarizer', defaultModel: 'f', complete: async (a) => (prompts.push(a.prompt), 'JSONL.') } : undefined), probeOllama: async () => null },
    });
    view.resolveWebviewView({ webview: { options: null, html: '', postMessage: (m) => posted.push(m), onDidReceiveMessage: (fn) => (handler = fn) } });
    view.useLanguageModels(lm);
    await handler({ type: 'ask', q: 'which format for the pelican cache?' });
    const answer = posted.find((m) => m.type === 'answer');
    assert.ok(answer, `${name}: ${JSON.stringify(posted.filter((m) => m.type === 'error'))}`);
    assert.equal(answer.turns[0].model, 'Fake summarizer · f', name);
    assert.match(prompts[0], /pelican cache/, `${name}: the chat was found and sent`);
  }
});

check('a handoff shows Resume and Copy tag lenses on its Tag line, and no Show lineage lens until T3 adds it', async () => {
  const file = path.join(project, 'lens-fixture.md');
  const id = '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1';
  fs.writeFileSync(file, `<!-- carrycontext:handoff v1 -->\n# Handoff\n\n- **Tag:** cc-mzatpq\n- **Session IDs:** claude \`${id}\`\n`);
  const uri = vscode.Uri.file(file);
  await vscode.window.showTextDocument(uri);
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri);
  const titles = lenses.map((l) => `${l.range.start.line}:${l.command.title}`);
  assert.ok(titles.some((t) => /^3:▶ Resume/.test(t)), titles.join(' | '));
  assert.ok(titles.includes('3:Copy tag'), titles.join(' | '));
  assert.ok(titles.includes('4:▶ Resume in Claude Code'), titles.join(' | '));
  const registered = (await vscode.commands.getCommands(true)).includes('carrycontext.showLineage');
  assert.equal(titles.includes('3:Show lineage'), registered);
  // A file without the marker is not a handoff. A separate file, written before it is opened: rewriting
  // the open one raced VS Code's reload from disk (over 300 ms on a busy CI runner).
  const plain = path.join(project, 'lens-plain.md');
  fs.writeFileSync(plain, '# notes\n\n- **Tag:** cc-mzatpq\n');
  const plainUri = vscode.Uri.file(plain);
  await vscode.window.showTextDocument(plainUri);
  const none = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', plainUri)) || [];
  assert.deepEqual(none.map((l) => l.command?.title), []);
});

check('Copy Tag and Copy Session ID put the values on the clipboard', async () => {
  const id = '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1';
  // Not awaited: each command ends with a notification, which stays open.
  vscode.commands.executeCommand('carrycontext.copyTag', { tag: 'cc-mzatpq' });
  await waitFor(async () => (await vscode.env.clipboard.readText()) === 'cc-mzatpq', 'the tag on the clipboard');
  vscode.commands.executeCommand('carrycontext.copySessionId', { provider: 'claude', sessionId: id, tag: 'cc-mzatpq' });
  await waitFor(async () => (await vscode.env.clipboard.readText()) === id, 'the session id on the clipboard');
});

check('placement: its commands run in the real extension host; a made-up /place button does nothing', async () => {
  const registered = new Set(await vscode.commands.getCommands(true));
  for (const id of ['carrycontext.placeChat', 'carrycontext.placeSessions', 'carrycontext.undoPlacement', 'carrycontext.placeChatAs']) assert.ok(registered.has(id), `${id} is not registered`);
  assert.equal(await vscode.commands.executeCommand('carrycontext.placeChatAs', 'not-a-tag', 'cc-zzzzzz', 'continues'), undefined);
  assert.equal(await vscode.commands.executeCommand('carrycontext.placeChatAs', 'cc-zzzzzz', 'cc-zzzzzz', 'merges'), undefined);
  // Nothing placed in this window yet: Undo says so in a notification and changes nothing.
  await vscode.commands.executeCommand('carrycontext.undoPlacement');
});

check('Show Storage Use opens the breakdown', async () => {
  // Not awaited: with something to clean up it also offers a button, which stays open.
  vscode.commands.executeCommand('carrycontext.storageUse');
  await waitFor(() => vscode.window.activeTextEditor?.document.getText().startsWith('# CarryContext storage'), 'the storage report');
  const text = vscode.window.activeTextEditor.document.getText();
  for (const row of ['Latest handoffs', 'Compressed versions', 'Archives', 'Lineage graph', 'Backups']) assert.ok(text.includes(row), `no "${row}" row`);
});

check('a compressed handoff opens as a read-only document with its text', async () => {
  const zlib = require('zlib');
  const file = path.join(project, '.carrycontext', 'handoffs', 'older.md.gz');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zlib.gzipSync('# An earlier version\n\nCompressed on disk.\n'));
  await vscode.commands.executeCommand('carrycontext.openPacked', file);
  const doc = vscode.window.activeTextEditor.document;
  assert.equal(doc.uri.scheme, 'carrycontext-packed');
  assert.match(doc.getText(), /Compressed on disk\./);
  await vscode.commands.executeCommand('carrycontext.openPacked', '/etc/passwd'); // not a packed handoff: ignored
  assert.equal(vscode.window.activeTextEditor.document.uri.scheme, 'carrycontext-packed');
  fs.rmSync(file, { force: true });
});

check('Collect Task Results writes report.md and starts no terminal; nothing runs until Run checks', async () => {
  const dir = path.join(project, '.carrycontext', 'tasks', 'lineage-2026-12');
  fs.cpSync(path.join(__dirname, '..', 'fixtures', 'tasks', 'lineage-2026-12'), dir, { recursive: true });
  const terminals = vscode.window.terminals.length;
  // The notification after collecting waits for a click; the report is written before it.
  vscode.commands.executeCommand('carrycontext.collectTaskResults', 'lineage-2026-12');
  await waitFor(() => fs.existsSync(path.join(dir, 'report.md')), 'report.md');
  assert.match(fs.readFileSync(path.join(dir, 'report.md'), 'utf8'), /^<!-- carrycontext:task-report v1 -->\n# Report: Lineage, resume, chat and task handoffs/);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(vscode.window.terminals.length, terminals, 'no terminal was created');
  const chat = vscode.extensions.getExtension(EXTENSION_ID).packageJSON.contributes.chatParticipants[0].commands.map((c) => c.name);
  assert.ok(chat.includes('plan') && chat.includes('collect'));
  fs.rmSync(dir, { recursive: true, force: true });
});

async function run() {
  /** @type {string[]} */
  const failures = [];
  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log(`✔ ${name}`);
    } catch (e) {
      const why = (e && e.message) || String(e);
      failures.push(`✖ ${name}: ${why.split('\n')[0].slice(0, 300)}`);
      console.error(`✖ ${name}\n  ${(e.stack || String(e)).replace(/\n/g, '\n  ')}`);
    }
  }
  console.log(`${checks.length - failures.length} passed, ${failures.length} failed`);
  // Repeated at the end, so the failing checks are found at the bottom of a long CI log.
  if (failures.length) throw new Error(`${failures.length} of ${checks.length} VS Code checks failed:\n${failures.join('\n')}`);
}

module.exports = { run };
