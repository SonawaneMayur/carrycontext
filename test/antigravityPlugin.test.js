// @ts-check
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { sandbox } = require('./helpers/env');

const env = sandbox();
const PLUGIN = path.join(env.home, '.gemini', 'config', 'plugins', 'carrycontext');
process.env.CARRYCONTEXT_ANTIGRAVITY_PLUGIN_DIR = PLUGIN;
const plugin = require('../src/core/antigravityPlugin');
const { paths } = require('../src/core/handoff');
test.after(() => env.cleanup());

const ROOT = path.join(__dirname, '..');
const NODE = fs.realpathSync(process.execPath);
const opts = { sourceRoot: ROOT, nodePath: NODE, version: '9.9.9' };
const read = (rel) => fs.readFileSync(path.join(PLUGIN, rel), 'utf8');
const clean = () => fs.rmSync(PLUGIN, { recursive: true, force: true });
const run = (cwd) => {
  const r = spawnSync('sh', [path.join(PLUGIN, 'scripts', 'run-hook.sh'), 'SessionStart'], {
    input: JSON.stringify({ conversationId: 'conv-x', workspacePaths: [cwd], hookEventName: 'SessionStart' }),
    encoding: 'utf8',
    env: process.env,
  });
  return r;
};

test('a fresh install writes every file, and the manifest hashes match', () => {
  clean();
  const res = plugin.install(opts);
  assert.equal(res.dir, PLUGIN);
  assert.equal(res.backup, undefined);
  for (const f of ['plugin.json', 'hooks.json', 'scripts/run-hook.sh', 'rules/AGENTS.md', 'skills/carrycontext/SKILL.md', 'runtime/bin/carrycontext.js', 'runtime/package.json', 'runtime/src/core/antigravityHooks.js']) {
    assert.ok(fs.existsSync(path.join(PLUGIN, f)), f);
  }
  assert.equal(JSON.parse(read('plugin.json')).version, '9.9.9');
  assert.equal(JSON.parse(read('plugin.json')).name, 'carrycontext');
  assert.deepEqual(JSON.parse(read('hooks.json')), {
    'carrycontext-session-lifecycle': {
      SessionStart: [{ type: 'command', command: './scripts/run-hook.sh SessionStart', timeout: 10 }],
      Stop: [{ type: 'command', command: './scripts/run-hook.sh Stop', timeout: 10 }],
    },
  });
  assert.ok(fs.statSync(path.join(PLUGIN, 'scripts', 'run-hook.sh')).mode & 0o100, 'executable');
  const m = JSON.parse(read('manifest.json'));
  assert.equal(m.generatedBy, 'carrycontext');
  assert.equal(res.files, Object.keys(m.files).length);
  assert.ok(!('manifest.json' in m.files));
  for (const [rel, hash] of Object.entries(m.files)) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(PLUGIN, rel))).digest('hex'), hash, rel);
  }
  assert.ok(!read('skills/carrycontext/SKILL.md').includes('list_tasks'));
  assert.deepEqual(plugin.verify().ok, true);
});

test('end to end: the copied runtime injects the handoff; a missing node gives {}', () => {
  clean();
  plugin.install(opts);
  const proj = env.project({ git: true });
  const file = paths(proj).handoff;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# Handoff\n\nPLUGIN-E2E-MARKER\n');
  const r = run(proj);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PLUGIN-E2E-MARKER/);
  assert.ok(JSON.parse(r.stdout).injectSteps);

  // A node that is gone: the hook still answers.
  plugin.install({ ...opts, nodePath: path.join(env.home, 'no-such-node') });
  const bad = run(proj);
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout.trim(), '{}');
  assert.equal(plugin.verify().nodeOk, false);
  assert.equal(plugin.needsRefresh('9.9.9'), true);
});

test('a tampered runtime file is reported, and a reinstall restores it', () => {
  clean();
  plugin.install(opts);
  assert.equal(plugin.needsRefresh('9.9.9'), false);
  assert.equal(plugin.needsRefresh('10.0.0'), true);
  fs.appendFileSync(path.join(PLUGIN, 'runtime', 'src', 'core', 'util.js'), '\n// tampered\n');
  const v = plugin.verify();
  assert.deepEqual(v.changed, ['runtime/src/core/util.js']);
  assert.equal(v.ok, false);
  assert.equal(plugin.needsRefresh('9.9.9'), true);
  plugin.install(opts);
  assert.equal(plugin.verify().ok, true);
  assert.ok(!read('runtime/src/core/util.js').includes('tampered'));
  assert.equal(plugin.verify().installed && plugin.needsRefresh('9.9.9'), false);
  fs.rmSync(path.join(PLUGIN, 'rules', 'AGENTS.md'));
  assert.deepEqual(plugin.verify().missing, ['rules/AGENTS.md']);
});

test('the prototype folder is backed up, then replaced, MCP server included', () => {
  clean();
  fs.mkdirSync(path.join(PLUGIN, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(PLUGIN, 'plugin.json'), JSON.stringify({ name: 'carrycontext' }));
  fs.writeFileSync(path.join(PLUGIN, 'mcp_config.json'), '{"mcpServers":{}}');
  fs.writeFileSync(path.join(PLUGIN, 'scripts', 'hook.js'), "const RUNTIME_DIR = '/x';");
  fs.writeFileSync(path.join(PLUGIN, 'scripts', 'run-mcp.sh'), '#!/bin/sh\n');
  const res = plugin.install(opts);
  assert.ok(res.backup && fs.existsSync(path.join(res.backup, 'scripts', 'hook.js')));
  assert.ok(!res.backup.includes(':'));
  assert.ok(!fs.existsSync(path.join(PLUGIN, 'scripts', 'hook.js')));
  assert.equal(fs.readFileSync(path.join(res.backup, 'mcp_config.json'), 'utf8'), '{"mcpServers":{}}');
  assert.deepEqual(JSON.parse(read('mcp_config.json')), { mcpServers: { carrycontext: { command: 'sh', args: ['${PLUGIN_ROOT}/scripts/run-mcp.sh'] } } });
  const mcp = read('scripts/run-mcp.sh');
  assert.ok(mcp.includes(`NODE='${NODE}'`) && mcp.includes('mcp --antigravity') && !/\bnpx?\b/.test(mcp));
  assert.equal(plugin.verify().ok, true);
});

test('a different plugin in the folder is refused and left alone', () => {
  clean();
  fs.mkdirSync(PLUGIN, { recursive: true });
  fs.writeFileSync(path.join(PLUGIN, 'plugin.json'), JSON.stringify({ name: 'other' }));
  assert.throws(() => plugin.install(opts), /different plugin/);
  assert.deepEqual(fs.readdirSync(PLUGIN).filter((f) => !f.endsWith('.lock')), ['plugin.json']);
  assert.throws(() => plugin.remove(), /not installed by CarryContext/);
});

test('remove deletes only what the manifest lists', () => {
  clean();
  plugin.install(opts);
  fs.writeFileSync(path.join(PLUGIN, 'notes.txt'), 'mine');
  const res = plugin.remove();
  assert.ok(res.removed > 5);
  assert.deepEqual(res.left, ['notes.txt']);
  assert.deepEqual(fs.readdirSync(PLUGIN), ['notes.txt']);
  assert.equal(plugin.verify().installed, false);
});

test('a manifest entry pointing outside the plugin folder is never deleted, and counts as tampering', () => {
  clean();
  plugin.install(opts);
  const victim = path.join(env.home, 'precious.txt');
  fs.writeFileSync(victim, 'keep me');
  const m = JSON.parse(read('manifest.json'));
  m.files['../../../../precious.txt'] = 'x';
  m.files[victim] = 'x';
  fs.writeFileSync(path.join(PLUGIN, 'manifest.json'), JSON.stringify(m));
  assert.ok(plugin.verify().changed.includes('../../../../precious.txt'));
  assert.equal(plugin.needsRefresh('9.9.9'), true);
  plugin.remove();
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me');
});

test('CLI install --node pins the path as given, and refuses one that is relative or not Node', () => {
  clean();
  const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'carrycontext.js'), 'antigravity', 'install', ...a], { encoding: 'utf8', env: process.env });
  // A link to Node, like /opt/homebrew/bin/node: the link is pinned, not its target.
  const link = path.join(env.home, 'bin', 'node');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(NODE, link);
  let r = cli('--node', link);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(read('manifest.json')).node, link);
  assert.ok(read('scripts/run-hook.sh').includes(`NODE='${link}'`));
  for (const bad of ['node', '/bin/sh-not-there', '/bin/echo']) {
    r = cli('--node', bad);
    assert.notEqual(r.status, 0, bad);
    assert.equal(JSON.parse(read('manifest.json')).node, link, `${bad} changed nothing`);
  }
});

test('a node path with a single quote is quoted safely in run-hook.sh', () => {
  clean();
  const tricky = path.join(env.home, "it's a dir", 'node');
  plugin.install({ ...opts, nodePath: tricky });
  assert.match(read('scripts/run-hook.sh'), /^NODE='.*it'\\''s a dir.*node'$/m);
  const r = spawnSync('sh', ['-n', path.join(PLUGIN, 'scripts', 'run-hook.sh')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run(env.home).stdout.trim(), '{}');
});

test('Windows: the install refuses before writing anything', () => {
  clean();
  assert.equal(plugin.supported('win32'), false);
  assert.equal(plugin.supported('darwin') && plugin.supported('linux'), true);
  assert.throws(() => plugin.install({ ...opts, platform: 'win32' }), /macOS and Linux only/);
  assert.equal(fs.existsSync(PLUGIN), false, 'nothing was written');
});
