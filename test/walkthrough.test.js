// The Getting Started walkthrough: every button runs a command that exists, every step has its
// page, and the pages ship in the extension. Fails when a command is renamed or a page is missing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const [walkthrough] = pkg.contributes.walkthroughs;
const contributed = new Set(pkg.contributes.commands.map((c) => c.command));
// Commands VS Code provides: the panel's focus command and workbench commands.
const builtIn = (id) => id === 'carrycontext.handoffs.focus' || id.startsWith('workbench.');
const extensionJs = fs.readFileSync(path.join(root, 'src', 'extension.js'), 'utf8');
// The features register their own commands, so a button may name one registered anywhere in src/.
const registered = require('./helpers/commands').registeredCommands(root);

test('the walkthrough has an id the Getting Started command opens', () => {
  assert.equal(walkthrough.id, 'carrycontext.gettingStarted');
  assert.ok(contributed.has('carrycontext.gettingStarted'));
  assert.match(extensionJs, /'carrycontext\.gettingStarted': \(\) =>[\s\S]*?#carrycontext\.gettingStarted/);
  assert.ok(walkthrough.steps.length <= 10, 'a walkthrough with more steps than this is too long to follow');
});

for (const step of walkthrough.steps) {
  test(`step "${step.title}": its buttons and completion events name real commands, and its page ships`, () => {
    const links = [...step.description.matchAll(/\]\(command:([\w.-]+)/g)].map((m) => m[1]);
    assert.ok(links.length, 'a step needs at least one button');
    for (const id of links) assert.ok(contributed.has(id) || builtIn(id), `unknown command ${id}`);
    for (const id of links.filter((l) => l.startsWith('carrycontext.') && !builtIn(l))) {
      assert.ok(registered.has(id), `${id} is contributed but nothing in src/ registers it`);
    }
    for (const event of step.completionEvents) {
      const cmd = event.match(/^onCommand:(.+)$/)?.[1];
      if (cmd) assert.ok(links.includes(cmd), `${event} doesn't match a button`);
      else assert.match(event, /^onSettingChanged:carrycontext/);
    }
    const page = path.join(root, step.media.markdown);
    assert.ok(fs.existsSync(page), `missing ${step.media.markdown}`);
    assert.match(fs.readFileSync(page, 'utf8'), /^# /, 'a page starts with its title');
  });
}

test('walkthrough pages are packaged (media/ is not in .vscodeignore)', () => {
  const ignored = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8').split('\n').map((l) => l.trim());
  assert.ok(!ignored.some((l) => l.startsWith('media')), 'media/ must ship in the .vsix');
});

test('the cheat sheet covers every command', () => {
  const sheet = fs.readFileSync(path.join(root, 'docs', 'CHEATSHEET.md'), 'utf8');
  for (const c of pkg.contributes.commands) {
    // "Compact All: Create Handoff…" is listed as "Compact All"; "(auto-handoff …)" is a hint.
    const title = c.title.replace(/:.*$/, '').replace(/\s*\(.*\)$/, '').trim();
    assert.ok(sheet.includes(title), `the cheat sheet doesn't mention "${title}" (${c.command})`);
  }
});

test('the .vsix leaves out the assistants\' local folders, which hold this machine\'s hooks and handoff copies', () => {
  const ignored = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8').split('\n').map((l) => l.trim());
  for (const dir of ['.claude/**', '.codex/**', '.gemini/**', '.carrycontext/**']) assert.ok(ignored.includes(dir), `${dir} must be in .vscodeignore`);
});
