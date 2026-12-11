// @ts-check
// Plan files written in the wrong place. A task's folder (a git worktree) has its own small,
// git-ignored .carrycontext/ with no tasks/ folder: a result.md written there is invisible to
// Collect Results and is deleted, without warning, with the folder. So Collect Results looks in
// each task's folder and on its branch, offers Move to store for what it finds, and removing a
// task's folder from CarryContext refuses while anything is still only there.
//
// Nothing in here may import 'vscode'.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { storeDir } = require('../config');
const { readText, readHead, writeFile, walkFiles, ensureDir } = require('../util');
const { git, mainFolder, branchExists } = require('../git');
const { MARKERS, PLAN_FORMAT } = require('./render');
const { TaskError, findTask, changeStatuses } = require('./store');

/** Folders never searched. `fixtures`: copies of plans kept as test data are not strays. */
const SKIP = new Set(['.git', 'node_modules', '.vscode-test', 'dist', 'out', 'build', 'coverage', 'vendor', '.next', 'fixtures']);
const PLAN_FILES = new Set(['result.md', 'brief.md', 'report.md', 'plan.json', 'README.md']);
const MAX_BYTES = 2 * 1024 * 1024;

/**
 * @typedef {Object} Stray
 * @property {'folder' | 'branch'} where   in the task's folder (on disk), or committed on its branch
 * @property {string} file    absolute path (folder), or the path in the branch
 * @property {string} shown   how to show it: relative to the task's folder, or "<branch>:<path>"
 * @property {string} why
 * @property {string} dest    where Move to store puts it
 * @property {boolean} saved  a copy with the same bytes is already in the store
 */

/** The folder a branch is checked out in, from `git worktree list`. */
function worktreeOf(cwd, branch) {
  const out = git(cwd, ['worktree', 'list', '--porcelain']);
  if (!out) return null;
  for (const block of out.split(/\n\s*\n/)) {
    const dir = block.match(/^worktree (.+)$/m)?.[1];
    if (dir && block.includes(`\nbranch refs/heads/${branch}`)) return dir;
  }
  return null;
}

/** The task's folder: where its branch is checked out, else the folder plan.json names, if it exists. Never the main folder. */
function taskFolder(cwd, task) {
  const main = path.resolve(mainFolder(cwd));
  const named = typeof task.worktree === 'string' ? task.worktree.replace(/^~(?=\/|\\|$)/, os.homedir()) : '';
  for (const dir of [task.branch && worktreeOf(cwd, task.branch), named]) {
    if (dir && fs.existsSync(dir) && path.resolve(dir) !== main) return path.resolve(dir);
  }
  return null;
}

/** What kind of plan file some text is, if any. */
function planKind(name, text) {
  const first = text.slice(0, 200);
  if (first.startsWith(MARKERS.result)) return 'result';
  if (first.startsWith(MARKERS.task)) return 'brief';
  if (first.startsWith(MARKERS.plan)) return 'readme';
  if (first.startsWith(MARKERS.report)) return 'report';
  if (name === 'plan.json' && text.includes(`"${PLAN_FORMAT}"`)) return 'plan';
  return '';
}

const tagIn = (text) => text.match(/- \*\*(?:Task|Tag):\*\* (cc-[0-9a-z]{6,8})/)?.[1] || '';
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');

/**
 * Where a stray belongs in the store: a result to its task's folder, a file from a
 * .carrycontext/tasks/ copy to the same place in the store, anything else beside the task's brief.
 */
function destFor(entry, task, rel, text) {
  const tag = tagIn(text);
  const owner = (tag && entry.plan.tasks.find((t) => t.tag === tag)) || task;
  const inTasks = rel.match(/(?:^|\/)\.carrycontext\/tasks\/([^/]+)\/(.+)$/);
  if (inTasks && inTasks[1] === entry.folder) return path.join(entry.dir, ...inTasks[2].split('/'));
  if (planKind(path.basename(rel), text) === 'result') return path.join(entry.dir, owner.folder, 'result.md');
  return path.join(entry.dir, owner.folder, 'moved', path.basename(rel));
}

/** The same bytes are already at `dest`, or in the task's moved/ folder. */
function alreadySaved(dest, text) {
  if (readText(dest) === text) return true;
  const moved = path.join(path.dirname(dest), 'moved');
  try {
    return fs.readdirSync(moved).some((n) => n.endsWith(path.basename(dest)) && readText(path.join(moved, n)) === text);
  } catch {
    return false;
  }
}

/**
 * Plan files in a task's folder or on its branch.
 * @param {string} cwd
 * @param {import('./store').PlanEntry} entry
 * @param {import('./render').PlanTask} task
 * @param {{folder?: string | null, base?: string}} [opts]
 * @returns {Stray[]}
 */
function findStrays(cwd, entry, task, { folder = taskFolder(cwd, task), base = entry.plan.base || 'main' } = {}) {
  /** @type {Stray[]} */
  const out = [];
  const store = path.resolve(storeDir(cwd));
  if (folder && path.resolve(folder, '.carrycontext') !== store) {
    const tracked = new Set((git(folder, ['ls-files']) || '').split('\n').filter(Boolean));
    const local = path.join(folder, '.carrycontext');
    const candidates = [
      // Everything under the folder's own .carrycontext/tasks, and plan-named files anywhere in its .carrycontext.
      ...walkFiles(path.join(local, 'tasks'), { maxDepth: 6 }),
      ...walkFiles(local, { match: (n) => PLAN_FILES.has(n), maxDepth: 4, skipDirs: new Set(['tasks', 'handoffs', 'branches', 'graph']) }),
      ...walkFiles(folder, { match: (n) => PLAN_FILES.has(n), maxDepth: 6, skipDirs: new Set([...SKIP, '.carrycontext']) }),
    ];
    for (const file of [...new Set(candidates)]) {
      const rel = path.relative(folder, file).split(path.sep).join('/');
      if (tracked.has(rel)) continue; // committed: the branch check covers it
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        continue;
      }
      if (size > MAX_BYTES) continue;
      const inLocal = rel.startsWith('.carrycontext/');
      const head = readHead(file, 400) || '';
      const kind = planKind(path.basename(file), head);
      if (!inLocal && !kind) continue; // a README.md or brief.md that isn't a plan file
      if (!inLocal && kind === 'result' && !entry.plan.tasks.some((t) => t.tag === tagIn(head))) continue; // another plan's result
      const text = readText(file) || '';
      const dest = destFor(entry, task, rel, text);
      out.push({ where: 'folder', file, shown: rel, why: inLocal ? "in the task folder's own .carrycontext, which is git-ignored and deleted with the folder" : 'not in the store, so Collect Results and the main session never see it', dest, saved: alreadySaved(dest, text) });
    }
  }
  if (task.branch && branchExists(cwd, task.branch)) {
    const changed = (git(cwd, ['diff', '--name-only', `${base}...${task.branch}`]) || '').split('\n').filter(Boolean);
    for (const rel of changed) {
      const name = path.posix.basename(rel);
      const committedStore = rel.startsWith('.carrycontext/');
      if (!committedStore && (name !== 'result.md' || rel.split('/').some((p) => SKIP.has(p)))) continue;
      const text = git(cwd, ['show', `${task.branch}:${rel}`]);
      if (text === null) continue; // deleted on the branch
      if (!committedStore && !(planKind(name, text) === 'result' && tagIn(text) === task.tag)) continue;
      const dest = destFor(entry, task, rel, text);
      out.push({ where: 'branch', file: rel, shown: `${task.branch}:${rel}`, why: 'committed on the branch: plan files belong in the store, not in git', dest, saved: alreadySaved(dest, `${text}\n`) || alreadySaved(dest, text) });
    }
  }
  return out;
}

/**
 * Move a stray into the store. A file in the folder is moved; one on a branch is copied (taking it
 * out of the branch is a git action, left to the user). Nothing is overwritten: when the store
 * already has a different file there, this one goes into the task's moved/ folder, with the time.
 * @param {string} cwd
 * @param {string} ref    the task
 * @param {Stray} stray
 * @param {{by?: string}} [opts]
 * @returns {{to: string, note: string}}
 */
function moveStray(cwd, ref, stray, { by = 'user' } = {}) {
  const { entry, task } = findTask(cwd, ref);
  const text = stray.where === 'folder' ? readText(stray.file) : git(cwd, ['show', `${task.branch}:${stray.file}`]);
  if (text === undefined || text === null) throw new TaskError(`${stray.shown} is gone.`);
  const body = stray.where === 'branch' && !text.endsWith('\n') ? `${text}\n` : text;
  let to = stray.dest;
  if (!path.resolve(to).startsWith(path.resolve(entry.dir) + path.sep)) throw new TaskError(`Refusing to write outside ${entry.dir}.`);
  if (!alreadySaved(to, body)) {
    if (fs.existsSync(to)) to = path.join(path.dirname(to), 'moved', `${stamp()}-${path.basename(to)}`);
    ensureDir(path.dirname(to));
    writeFile(to, body);
  }
  if (stray.where === 'folder') fs.rmSync(stray.file, { force: true });
  const rel = path.relative(entry.dir, to).split(path.sep).join('/');
  const note = stray.where === 'branch' ? `Copied ${stray.shown} to ${rel}; it is still committed on ${task.branch}: remove it there with git when you're ready.` : `Moved ${stray.shown} from ${task.id}'s folder to ${rel}.`;
  changeStatuses(cwd, entry, [], { by, text: note });
  return { to, note };
}

/**
 * Remove a task's folder (its git worktree) once nothing in it would be lost: refuses while any
 * stray in the folder, or one on the branch that isn't in the store yet, remains. Runs
 * `git worktree remove` without --force, so git also refuses a folder with uncommitted changes.
 * @param {string} cwd
 * @param {string} ref
 * @returns {{folder: string}}
 */
function removeTaskFolder(cwd, ref) {
  const { entry, task } = findTask(cwd, ref);
  const folder = taskFolder(cwd, task);
  if (!folder) throw new TaskError(`${task.id} has no folder on this computer.`);
  const left = findStrays(cwd, entry, task, { folder }).filter((s) => s.where === 'folder' || !s.saved);
  if (left.length) throw new TaskError(`${task.id}'s folder wasn't removed: move these plan files to the store first (Collect Task Results → Move to store):\n- ${left.map((s) => s.shown).join('\n- ')}`);
  try {
    execFileSync('git', ['worktree', 'remove', folder], { cwd: mainFolder(cwd), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  } catch (e) {
    throw new TaskError(`git couldn't remove ${folder}: ${String(e.stderr || e.message).trim()}`);
  }
  return { folder };
}

module.exports = { findStrays, moveStray, removeTaskFolder, taskFolder, worktreeOf, planKind };
