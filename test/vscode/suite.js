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
  // The same file without the marker is not a handoff.
  fs.writeFileSync(file, '# notes\n\n- **Tag:** cc-mzatpq\n');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri), []);
});

check('Copy Tag and Copy Session ID put the values on the clipboard', async () => {
  const id = '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1';
  // Not awaited: each command ends with a notification, which stays open.
  vscode.commands.executeCommand('carrycontext.copyTag', { tag: 'cc-mzatpq' });
  await waitFor(async () => (await vscode.env.clipboard.readText()) === 'cc-mzatpq', 'the tag on the clipboard');
  vscode.commands.executeCommand('carrycontext.copySessionId', { provider: 'claude', sessionId: id, tag: 'cc-mzatpq' });
  await waitFor(async () => (await vscode.env.clipboard.readText()) === id, 'the session id on the clipboard');
});

async function run() {
  let failed = 0;
  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log(`✔ ${name}`);
    } catch (e) {
      failed++;
      console.error(`✖ ${name}\n  ${(e.stack || String(e)).replace(/\n/g, '\n  ')}`);
    }
  }
  console.log(`${checks.length - failed} passed, ${failed} failed`);
  if (failed) throw new Error(`${failed} of ${checks.length} VS Code checks failed`);
}

module.exports = { run };
