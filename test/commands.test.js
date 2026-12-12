// Every command in package.json is registered by the extension, and every registered command is in
// package.json. A command that's only in one place is a palette entry that does nothing, or a handler
// nobody can reach. Registrations are found in the source, so this runs without VS Code.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { registeredCommands } = require('./helpers/commands');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

// Commands that take arguments and are only run by a link, a button or a tree item, so the palette doesn't list them.
const INTERNAL = new Set(['carrycontext.openPacked', 'carrycontext.placeChatAs']);

test('every command in package.json is registered, and every registered command is in package.json', () => {
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  const have = registeredCommands(root);
  assert.ok(have.size > 30, `found only ${have.size} registrations: the scan needs updating`);
  for (const id of INTERNAL) assert.ok(have.has(id) && !declared.has(id), `${id} is listed as internal but isn't`);
  assert.deepEqual([...declared].filter((id) => !have.has(id)).sort(), [], 'in package.json but never registered');
  assert.deepEqual([...have].filter((id) => !declared.has(id) && !INTERNAL.has(id)).sort(), [], 'registered but missing from package.json');
});

test('package.json menus and keybindings name only declared commands', () => {
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  const named = new Set();
  for (const list of Object.values(pkg.contributes.menus || {})) for (const m of list) if (m.command) named.add(m.command);
  for (const k of pkg.contributes.keybindings || []) named.add(k.command);
  assert.deepEqual([...named].filter((id) => id.startsWith('carrycontext.') && !declared.has(id)).sort(), []);
});
