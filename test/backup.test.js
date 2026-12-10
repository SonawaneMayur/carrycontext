// Daily backups of a project's shared store: one compressed file a day, readable only by you, the
// newest kept, never to a synced folder unwarned, and a restore that can itself be undone. Backups
// made as folders by older versions still list and restore.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox, read, readBackup } = require('./helpers/env');

const env = sandbox();
const { DEFAULTS, normalizeConfig } = require('../src/core/config');
const b = require('../src/core/backup');
const { readBundle, writeBundle, isSafeName } = require('../src/core/bundle');
const zlib = require('zlib');
test.after(() => env.cleanup());

const config = (backup = {}) => normalizeConfig({ ...DEFAULTS, backup: { ...DEFAULTS.backup, ...backup } });

/** A project whose store has a handoff and a ledger, plus per-folder state that isn't backed up. */
function project() {
  const cwd = env.project();
  const store = path.join(cwd, '.carrycontext');
  fs.mkdirSync(path.join(store, 'branches', 'main'), { recursive: true });
  fs.writeFileSync(path.join(store, 'branches', 'main', 'handoff.md'), '# v1\n');
  fs.writeFileSync(path.join(store, 'usage.json'), '{"sessions":{}}\n');
  fs.writeFileSync(path.join(store, 'state.json'), '{}\n');
  return { cwd, store };
}

test('a backup a day of the shared data, readable only by you, named after the project and never its path', () => {
  const { cwd } = project();
  const first = b.backup(cwd, config());
  assert.equal(first.made, true);
  assert.equal(path.basename(first.dir), `${b.today()}.tar.gz`, 'one file, named after the day');
  assert.equal(readBackup(first.dir, 'branches/main/handoff.md'), '# v1\n');
  const inside = readBundle(first.dir).map((e) => e.name);
  assert.ok(inside.includes('usage.json'));
  assert.ok(!inside.includes('state.json'), "this folder's own state isn't part of it");
  const root = path.dirname(first.dir);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.match(path.basename(root), new RegExp(`^${path.basename(cwd)}-[0-9a-f]{8}$`));
  assert.equal(path.dirname(root), path.join(env.home, '.carrycontext', 'backups'));
  assert.equal(b.backup(cwd, config()).made, false, 'once a day');
  assert.equal(b.backup(cwd, config(), { force: true }).made, true, 'Back Up Now');
});

test('the newest backups are kept; keep 0 turns them off', () => {
  const { cwd } = project();
  const root = path.dirname(b.backup(cwd, config()).dir);
  for (let d = 1; d <= 9; d++) fs.mkdirSync(path.join(root, `2026-10-0${d}`)); // folders, as older versions made them
  b.backup(cwd, config({ keep: 3 }), { force: true });
  assert.deepEqual(b.listBackups(cwd, config()).map((x) => x.name), [b.today(), '2026-10-09', '2026-10-08']);
  const other = project();
  assert.equal(b.backup(other.cwd, config({ keep: 0 })).made, false);
});

test('a folder that syncs to the cloud gets a warning', () => {
  const { cwd } = project();
  assert.match(b.backup(cwd, config({ folder: path.join(env.home, 'Dropbox', 'backups') })).warning, /syncs to the cloud/);
  assert.match(b.syncedWarning(config({ folder: path.join(env.home, 'Library', 'Mobile Documents', 'x') })), /syncs to the cloud/);
  assert.equal(b.syncedWarning(config()), '', 'the default folder is local');
});

test('restore puts a backup back, after backing up what is there now', () => {
  const { cwd, store } = project();
  const day = b.backup(cwd, config());
  fs.writeFileSync(path.join(store, 'branches', 'main', 'handoff.md'), '# v2\n');
  const res = b.restore(cwd, config(), b.listBackups(cwd, config())[0].name);
  assert.equal(read(path.join(store, 'branches', 'main', 'handoff.md')), '# v1\n');
  assert.equal(readBackup(res.safety, 'branches/main/handoff.md'), '# v2\n', 'the state before, kept, so the restore can be undone');
  assert.throws(() => b.restore(cwd, config(), '../../etc'), /Not a backup name/);
  assert.throws(() => b.restore(cwd, config(), '2020-01-01'), /No backup named/);
});

test('the graph and compressed handoffs are in a backup, and a restore gives files the times they had', () => {
  const { cwd, store } = project();
  fs.mkdirSync(path.join(store, 'graph'), { recursive: true });
  fs.writeFileSync(path.join(store, 'graph', 'graph.jsonl'), '{"v":1}\n');
  const old = path.join(store, 'handoffs', 'main');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'a.md.gz'), zlib.gzipSync('# a\n'));
  const when = new Date('2026-01-02T03:04:05Z');
  fs.utimesSync(path.join(old, 'a.md.gz'), when, when);
  const day = b.backup(cwd, config(), { force: true });
  assert.equal(readBackup(day.dir, 'graph/graph.jsonl'), '{"v":1}\n');
  fs.rmSync(path.join(store, 'handoffs'), { recursive: true });
  b.restore(cwd, config(), b.listBackups(cwd, config())[0].name);
  assert.equal(zlib.gunzipSync(fs.readFileSync(path.join(old, 'a.md.gz'))).toString(), '# a\n');
  assert.equal(Math.floor(fs.statSync(path.join(old, 'a.md.gz')).mtimeMs / 1000), Math.floor(when.getTime() / 1000));
});

test('a backup made as a folder by an older version still lists and restores', () => {
  const { cwd, store } = project();
  const root = b.projectBackups(cwd, config());
  const older = path.join(root, '2026-09-01');
  fs.mkdirSync(path.join(older, 'branches', 'main'), { recursive: true });
  fs.writeFileSync(path.join(older, 'branches', 'main', 'handoff.md'), '# from september\n');
  assert.deepEqual(b.listBackups(cwd, config()).map((x) => x.name), ['2026-09-01']);
  assert.equal(b.listBackups(cwd, config())[0].dir, older);
  const res = b.restore(cwd, config(), '2026-09-01');
  assert.equal(read(path.join(store, 'branches', 'main', 'handoff.md')), '# from september\n');
  assert.equal(readBackup(res.safety, 'branches/main/handoff.md'), '# v1\n', 'what was there is kept');
  // A new backup with an old one's name replaces it; both forms are pruned together.
  b.backup(cwd, config({ keep: 5 }), { force: true, name: '2026-09-01' });
  assert.deepEqual(fs.readdirSync(root).filter((n) => /^2026-09-01/.test(n)), ['2026-09-01.tar.gz']);
});

test('a damaged backup is found out before the store is touched', () => {
  const { cwd, store } = project();
  const day = b.backup(cwd, config());
  const bytes = fs.readFileSync(day.dir);
  fs.writeFileSync(day.dir, bytes.subarray(0, bytes.length - 40));
  fs.writeFileSync(path.join(store, 'branches', 'main', 'handoff.md'), '# v2\n');
  assert.throws(() => b.restore(cwd, config(), b.listBackups(cwd, config())[0].name));
  assert.equal(read(path.join(store, 'branches', 'main', 'handoff.md')), '# v2\n', 'nothing was replaced');
  assert.ok(!fs.readdirSync(path.dirname(day.dir)).some((n) => n.startsWith('.restore')), 'no leftovers');
});

test('a bundle can only be extracted inside the folder it is extracted to', () => {
  for (const bad of ['../x', '/etc/passwd', 'a/../../x', 'C:/x', 'a\\b', 'a//b', '']) assert.equal(isSafeName(bad), false, bad);
  assert.equal(isSafeName('handoffs/main/a.md'), true);
  // A bundle holding such a name is refused when read.
  const dir = env.project();
  fs.mkdirSync(path.join(dir, 'p'));
  fs.writeFileSync(path.join(dir, 'p', 'f'), 'x');
  const file = path.join(dir, 'ok.tar.gz');
  writeBundle(file, dir, ['p']);
  const forged = Buffer.from(zlib.gunzipSync(fs.readFileSync(file)));
  forged.fill(0, 0, 100);
  forged.write('../escape', 0); // the first header's name
  forged.fill(0x20, 148, 156);
  let sum = 0;
  for (const x of forged.subarray(0, 512)) sum += x;
  forged.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  fs.writeFileSync(path.join(dir, 'bad.tar.gz'), zlib.gzipSync(forged));
  assert.throws(() => readBundle(path.join(dir, 'bad.tar.gz')), /isn't safe to extract/);
});

test('long names and big and empty files go through a bundle and come back byte for byte', () => {
  const dir = env.project();
  const deep = path.join('handoffs', 'feature__' + 'x'.repeat(120), 'claude-' + 'y'.repeat(60) + '--' + 'z'.repeat(60) + '.md');
  fs.mkdirSync(path.join(dir, path.dirname(deep)), { recursive: true });
  const big = Buffer.alloc(300000, 'abc\u00e9\n');
  fs.writeFileSync(path.join(dir, deep), big);
  fs.writeFileSync(path.join(dir, 'empty'), '');
  fs.writeFileSync(path.join(dir, 'odd.bin'), Buffer.from([0, 255, 254, 10, 0]));
  const file = path.join(dir, 'out.tar.gz');
  const made = writeBundle(file, dir, ['handoffs', 'empty', 'odd.bin', 'missing']);
  assert.equal(made.files, 3);
  const got = Object.fromEntries(readBundle(file).map((e) => [e.name, e.data]));
  assert.ok(got[deep.split(path.sep).join('/')].equals(big));
  assert.equal(got.empty.length, 0);
  assert.ok(got['odd.bin'].equals(Buffer.from([0, 255, 254, 10, 0])));
});
