// @ts-check
// Daily backups of the data a project's CarryContext keeps: handoffs per branch, their versions
// (compressed and archived ones included), the lineage graph, the decision log and the usage
// ledger. Local only: copies go to a folder on this computer that only you can read, named after
// the project and a hash of its path (never the path itself).
//
// A backup is one file, <day>.tar.gz (see bundle.js). Backups made before that are folders; they
// are listed, restored and pruned like the new ones.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { storeDir } = require('./config');
const { mainFolder } = require('./git');
const { EXT, writeBundle, extractBundle } = require('./bundle');

/** What a backup holds, inside a store. */
const PARTS = ['branches', 'handoffs', 'usage.json', 'decisions.jsonl', 'graph'];
// Folders that sync to the cloud: a backup there would upload conversation summaries.
const SYNCED = /[\\/](Library[\\/]Mobile Documents|Library[\\/]CloudStorage|Dropbox|OneDrive[^\\/]*|Google ?Drive|iCloud Drive)([\\/]|$)/i;
const NAME = /^\d{4}-\d\d-\d\d[\w-]*$/;
/** A backup's name in the backup folder: a bundle (new) or a folder (older). */
const bundleOf = (root, name) => path.join(root, `${name}${EXT}`);
const existing = (root, name) => [bundleOf(root, name), path.join(root, name)].find((p) => fs.existsSync(p));
/** @returns {string[]} */
const removeBackup = (root, name) => [bundleOf(root, name), path.join(root, name)].forEach((p) => fs.rmSync(p, { recursive: true, force: true }));

const backupRoot = (config) => config.backup?.folder || path.join(os.homedir(), '.carrycontext', 'backups');

/** This project's backups: "<project>-<hash of its path>" inside the backup folder. */
function projectBackups(cwd, config) {
  const main = mainFolder(cwd);
  return path.join(backupRoot(config), `${path.basename(main)}-${crypto.createHash('sha256').update(main).digest('hex').slice(0, 8)}`);
}

const pad = (n) => String(n).padStart(2, '0');
/** "2026-11-10" in local time, the name of the day's backup. */
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const now = (d = new Date()) => `${today(d)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** A warning when the backup folder syncs to the cloud, or ''. */
const syncedWarning = (config) =>
  SYNCED.test(backupRoot(config)) ? 'CarryContext backups go to a folder that syncs to the cloud, so conversation summaries would be uploaded. Choose another carrycontext.backup.folder.' : '';

/**
 * Back up `from` (the shared store unless given): today's, made once a day, or a named one. Keeps
 * the newest `keep` (backup.keep; 0 turns daily backups off, named ones are still made).
 * @param {string} cwd
 * @param {import('./config').Config} config
 * @param {{force?: boolean, name?: string, from?: string}} [opts]
 * @returns {{dir: string | null, made: boolean, warning: string}}  dir: the backup file
 */
function backup(cwd, config, { force = false, name, from = storeDir(cwd) } = {}) {
  const keep = config.backup?.keep ?? 7;
  const warning = syncedWarning(config);
  if (keep <= 0 && !name) return { dir: null, made: false, warning };
  const parts = PARTS.filter((p) => fs.existsSync(path.join(from, p)));
  if (!parts.length) return { dir: null, made: false, warning };
  const root = projectBackups(cwd, config);
  const label = name || today();
  const found = existing(root, label);
  if (found && !force) return { dir: found, made: false, warning };
  fs.mkdirSync(root, { recursive: true });
  fs.chmodSync(root, 0o700); // only you can read your backups
  // writeBundle makes the file whole or not at all, so a half-made backup never takes a good one's name.
  const file = bundleOf(root, label);
  writeBundle(file, from, parts);
  // An older backup of the same name (a folder) is replaced.
  fs.rmSync(path.join(root, label), { recursive: true, force: true });
  prune(root, Math.max(keep, 1));
  return { dir: file, made: true, warning };
}

/** The backup names in a backup folder, newest first. */
function names(root) {
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = entries
    .map((e) => (e.isDirectory() ? e.name : e.isFile() && e.name.endsWith(EXT) ? e.name.slice(0, -EXT.length) : ''))
    .filter((n) => NAME.test(n));
  return [...new Set(found)].sort().reverse();
}

/** Remove all but the newest `keep` backups. */
function prune(root, keep) {
  for (const n of names(root).slice(keep)) removeBackup(root, n);
}

/** This project's backups, newest first. `dir` is the backup's file, or its folder for an older one. */
function listBackups(cwd, config) {
  const root = projectBackups(cwd, config);
  return names(root).map((name) => ({ name, dir: /** @type {string} */ (existing(root, name)) }));
}

/**
 * Put a backup back into the shared store. What's there now is backed up first, so a restore
 * can itself be undone. A backup that can't be read is found out before anything is replaced, and
 * files get the modification times they had (the order of a session's versions depends on them).
 * @returns {{safety: string | null}}  the backup made just before
 */
function restore(cwd, config, name) {
  if (!NAME.test(name)) throw new Error(`Not a backup name: ${name}`);
  const root = projectBackups(cwd, config);
  const source = existing(root, name);
  if (!source) throw new Error(`No backup named ${name}`);
  const store = storeDir(cwd);
  // A bundle is unpacked beside the store first, so a damaged one fails before anything is touched.
  const staged = fs.statSync(source).isDirectory() ? null : path.join(root, `.restore-${process.pid}`);
  let dir = source;
  if (staged) {
    fs.rmSync(staged, { recursive: true, force: true });
    try {
      extractBundle(source, staged);
    } catch (e) {
      fs.rmSync(staged, { recursive: true, force: true });
      throw e;
    }
    dir = staged;
  }
  try {
    const safety = backup(cwd, config, { force: true, name: `${now()}-before-restore` }).dir;
    for (const p of PARTS) {
      if (!fs.existsSync(path.join(dir, p))) continue;
      fs.rmSync(path.join(store, p), { recursive: true, force: true });
      fs.cpSync(path.join(dir, p), path.join(store, p), { recursive: true, preserveTimestamps: true });
    }
    return { safety };
  } finally {
    if (staged) fs.rmSync(staged, { recursive: true, force: true });
  }
}

module.exports = { backup, listBackups, restore, projectBackups, backupRoot, syncedWarning, today, now, PARTS };
