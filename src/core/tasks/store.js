// @ts-check
// Plan files on disk: where they are, writing a new plan, status changes, accepting a task, and
// the append-only rule for briefs. Everything is resolved in code from storeDir(cwd), which from a
// story folder (git worktree) is the main checkout's .carrycontext, so a task session never chooses
// where plan files go, and a task that isn't in a known plan is refused.
//
// Status lives in plan.json. Every change is mirrored into the README's table and the brief's
// header in the same locked write, and into the lineage graph (docs/LINEAGE.md).
//
// Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const { storeDir } = require('../config');
const { readJson, readText, writeFile, withLock } = require('../util');
const { gitAvailable, validBranchName, branchExists } = require('../git');
const { openGraph } = require('../graph/store');
const { importPlan } = require('../graph/backfill');
const { keys, tagOf, isTag } = require('../graph/tags');
const { PLAN_FORMAT, STATUSES, STARTED, TAG_SCHEME, renderReadme, renderBrief, renderPlanJson, updateLine, headerFields, unfenced } = require('./render');
const { slug } = require('./plan');

/** A problem with a task or plan reference, worded for whoever gave it. */
class TaskError extends Error {}

/** @typedef {import('./render').PlanJson} PlanJson */
/** @typedef {import('./render').PlanTask} PlanTask */
/** @typedef {{folder: string, dir: string, plan: PlanJson}} PlanEntry */

const today = (now = new Date()) => now.toISOString().slice(0, 10);

/** <store>/tasks: every plan of the project, whichever folder asks. */
const tasksRoot = (cwd) => path.join(storeDir(cwd), 'tasks');

/** @returns {{store: string, planDir: string}} */
const whereOf = (cwd, entry) => ({ store: storeDir(cwd), planDir: entry.dir });

/**
 * Every plan in the store, by folder name.
 * @param {string} cwd
 * @returns {PlanEntry[]}
 */
function listPlans(cwd) {
  const root = tasksRoot(cwd);
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
  return names
    .map((folder) => ({ folder, dir: path.join(root, folder), plan: readJson(path.join(root, folder, 'plan.json'), null) }))
    .filter((e) => e.plan?.format === PLAN_FORMAT && typeof e.plan.id === 'string' && Array.isArray(e.plan.tasks));
}

/**
 * A plan by its id, tag or folder.
 * @param {string} cwd
 * @param {string} ref
 */
function loadPlan(cwd, ref) {
  const found = listPlans(cwd).find((e) => e.folder === ref || e.plan.id === ref || e.plan.tag === ref);
  if (!found) throw new TaskError(`No plan "${ref}" in ${tasksRoot(cwd)}.`);
  return found;
}

/**
 * The plan and task a reference names: a task tag (cc-xxxxxx), "T5" (when one plan has it), or
 * "<plan id>:T5". Anything else is refused, so nothing is written for a task no plan knows.
 * @param {string} cwd
 * @param {string} ref
 * @returns {{entry: PlanEntry, task: PlanTask}}
 */
function findTask(cwd, ref) {
  const r = String(ref || '').trim();
  const plans = listPlans(cwd);
  if (!plans.length) throw new TaskError(`There are no plans in ${tasksRoot(cwd)}, so there is no task "${r}".`);
  const m = r.match(/^(.+?)[:/](\w+)$/);
  const hits = [];
  for (const entry of plans) {
    for (const task of entry.plan.tasks) {
      const match = isTag(r) ? task.tag === r : m ? (entry.plan.id === m[1] || entry.folder === m[1] || entry.plan.tag === m[1]) && task.id.toLowerCase() === m[2].toLowerCase() : task.id.toLowerCase() === r.toLowerCase();
      if (match) hits.push({ entry, task });
    }
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new TaskError(`"${r}" is in more than one plan (${hits.map((h) => h.entry.plan.id).join(', ')}). Give its tag (${hits.map((h) => h.task.tag).join(', ')}) or "<plan id>:${r}".`);
  const known = plans.flatMap((e) => e.plan.tasks.map((t) => `${t.tag} (${e.plan.id}:${t.id})`));
  throw new TaskError(`No task "${r}" in this project's plans. Known tasks: ${known.slice(0, 20).join(', ')}${known.length > 20 ? ', …' : ''}.`);
}

/** The graph, or null when it can't be opened: plan files are written either way. */
function graphOf(cwd, warnings) {
  try {
    return openGraph(cwd);
  } catch (e) {
    warnings.push(`The lineage graph couldn't be opened: ${e.message}`);
    return null;
  }
}

/**
 * A plan id that's free in the store: "<title>-<yyyy>-<mm>", then -2, -3…
 * @param {string} cwd
 * @param {string} title
 * @param {Date} now
 */
function freePlanId(cwd, title, now) {
  const base = `${slug(title, 30)}-${now.toISOString().slice(0, 7)}`;
  let id = base;
  for (let n = 2; fs.existsSync(path.join(tasksRoot(cwd), id)); n++) id = `${base}-${n}`;
  return id;
}

/** A branch name for a task: feature/<id>-<title>, valid for git, and not one that exists already. */
function freeBranch(cwd, id, title, taken) {
  const base = `feature/${id.replace(/[^A-Za-z0-9]/g, '')}-${slug(title, 30)}`.replace(/-untitled$/, '');
  const git = gitAvailable();
  let name = base;
  for (let n = 2; taken.has(name) || (git && branchExists(cwd, name)); n++) name = `${base}-${n}`;
  if (git && !validBranchName(cwd, name)) throw new TaskError(`"${name}" isn't a valid branch name. Rename task ${id}.`);
  taken.add(name);
  return name;
}

/**
 * Write a reviewed plan: <store>/tasks/<plan id>/ with README.md, plan.json and T*\/brief.md, in
 * format v1, and the plan in the lineage graph. Refuses to touch a folder that exists.
 * @param {string} cwd
 * @param {ReturnType<typeof import('./plan').preparePlan>} prepared
 * @param {Object} [opts]
 * @param {{tag: string, provider: string, sessionId: string, branch?: string, by?: 'auto' | 'explicit' | 'user', confidence?: number}} [opts.parent]   the session that asked
 * @param {string} [opts.base]   the branch tasks start from
 * @param {Date} [opts.now]
 * @param {string} [opts.by]     who wrote it, for Updates ("user" or a session tag)
 * @returns {PlanEntry & {warnings: string[]}}
 */
function writePlan(cwd, prepared, { parent, base = 'main', now = new Date(), by } = {}) {
  /** @type {string[]} */
  const warnings = [];
  const graph = graphOf(cwd, warnings);
  const id = freePlanId(cwd, prepared.title, now);
  const dir = path.join(tasksRoot(cwd), id);
  const idOf = (kind, key) => (graph ? graph.idFor(kind, key) : tagOf(key));
  const taken = new Set();
  const author = by || parent?.tag || 'user';
  /** @type {PlanJson} */
  const plan = {
    format: PLAN_FORMAT,
    id,
    tag: idOf('plan', keys.plan(id)),
    title: prepared.title,
    goal: prepared.goal || undefined,
    created: today(now),
    status: 'active',
    base,
    ...(parent ? { parent: { tag: parent.tag, kind: 'session', provider: parent.provider, sessionId: parent.sessionId, branch: parent.branch } } : {}),
    tagScheme: TAG_SCHEME,
    tasks: prepared.tasks.map((t) => ({
      id: t.id,
      tag: idOf('task', keys.task(id, t.id)),
      title: t.title,
      folder: `${t.id.replace(/[^A-Za-z0-9]/g, '')}-${slug(t.title, 30)}`,
      branch: freeBranch(cwd, t.id, t.title, taken),
      model: t.advice.model,
      effort: t.advice.effort,
      cliModel: t.advice.cliModel,
      tier: t.advice.tier,
      reason: t.advice.reason,
      needs: t.needs,
      status: t.needs.length ? 'blocked' : 'ready',
    })),
    updates: [{ date: today(now), by: author, text: 'Plan created.' }],
  };
  const where = { store: storeDir(cwd), planDir: dir };
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try {
    fs.mkdirSync(dir); // not recursive: fails if another write made it meanwhile
  } catch (e) {
    throw new TaskError(`${dir} already exists, so nothing was written (${e.code}).`);
  }
  prepared.tasks.forEach((t, i) => writeFile(path.join(dir, plan.tasks[i].folder, 'brief.md'), renderBrief(plan, plan.tasks[i], t.detail, where, { date: today(now), by: author })));
  writeFile(path.join(dir, 'plan.json'), renderPlanJson(plan));
  writeFile(path.join(dir, 'README.md'), renderReadme(plan, where));
  if (graph) {
    try {
      // Plans written after the graph's first open aren't imported by it, so add this one now.
      importPlan(graph, { ...plan, parent: undefined }, `tasks/${id}`);
      const node = graph.findByKey(keys.plan(id));
      const from = parent && graph.findBySession(parent.provider, parent.sessionId);
      if (node && from) graph.addEdge({ from: node.id, to: from.id, type: 'continues', by: parent?.by || 'auto', confidence: parent?.confidence ?? 0.7 });
    } catch (e) {
      warnings.push(`The plan was written, but not added to the lineage graph: ${e.message}`);
    }
  }
  return { folder: id, dir, plan, warnings };
}

// ---------------------------------------------------------------------------------------------
// Changing statuses

/** Put a line at the end of a section (outside code fences); add the section if it's missing. */
function appendToSection(text, name, line) {
  const lines = text.replace(/\s+$/, '').split('\n');
  const heads = unfenced(text).filter(({ line: l }) => /^## /.test(l));
  const at = heads.findIndex((h) => h.line.replace(/^## /, '').replace(/\s*\(.*\)\s*$/, '').trim() === name);
  if (at < 0) return `${lines.join('\n')}\n\n## ${name}\n\n${line}\n`;
  let end = at + 1 < heads.length ? heads[at + 1].i : lines.length;
  while (end > heads[at].i + 1 && !lines[end - 1].trim()) end--;
  const gap = end === heads[at].i + 1 ? [''] : [];
  lines.splice(end, 0, ...gap, line);
  return `${lines.join('\n')}\n`;
}

/** The brief's header with a new Status line; only the header's line changes. */
function setBriefStatus(text, status) {
  const lines = text.split('\n');
  const header = headerFields(text);
  if (!header.some((f) => f.label === 'Status')) throw new TaskError('The brief has no "- **Status:**" line in its header.');
  const i = lines.findIndex((l) => /^- \*\*Status:\*\*/.test(l));
  lines[i] = `- **Status:** ${status}`;
  return lines.join('\n');
}

/** The README with a task's row showing its new status. */
function setReadmeStatus(text, task, status) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith('|') && l.includes(`| ${task.tag} |`));
  if (i < 0) throw new TaskError(`README.md has no row for ${task.id} (${task.tag}) in its Tasks table.`);
  lines[i] = lines[i].replace(/\|[^|]*\|\s*$/, `| ${status} |`);
  return lines.join('\n');
}

/**
 * Change task statuses, all in one locked write: plan.json, the README table and each brief's
 * header, plus a line under Updates in plan.json and the README. Every new text is made before
 * any file is written, so a problem (a missing table row) leaves every file as it was.
 * @param {string} cwd
 * @param {PlanEntry} entry
 * @param {{id: string, status: string, note?: string, set?: Record<string, string>}[]} changes   set: other plan.json fields of the task (worktree, startedFrom)
 * @param {{by: string, text: string, now?: Date}} update   the line for Updates
 * @returns {{plan: PlanJson, warnings: string[]}}
 */
function changeStatuses(cwd, entry, changes, { by, text, now = new Date() }) {
  for (const c of changes) if (!STATUSES.includes(/** @type {any} */ (c.status))) throw new TaskError(`"${c.status}" isn't a status (${STATUSES.join(', ')}).`);
  const planFile = path.join(entry.dir, 'plan.json');
  /** @type {string[]} */
  const warnings = [];
  const plan = withLock(planFile, () => {
    /** @type {PlanJson} */
    const fresh = readJson(planFile, null);
    if (fresh?.format !== PLAN_FORMAT) throw new TaskError(`${planFile} is missing or not a plan.`);
    const readmeFile = path.join(entry.dir, 'README.md');
    let readme = readText(readmeFile);
    /** @type {{file: string, text: string}[]} */
    const writes = [];
    for (const c of changes) {
      const task = fresh.tasks.find((t) => t.id === c.id);
      if (!task) throw new TaskError(`${fresh.id} has no task ${c.id}.`);
      const shown = c.note ? `${c.status} (${c.note})` : c.status;
      task.status = c.status;
      for (const [k, v] of Object.entries(c.set || {})) if (!['id', 'tag', 'folder', 'status', 'needs'].includes(k)) /** @type {any} */ (task)[k] = v;
      if (readme !== null) readme = setReadmeStatus(readme, task, c.status);
      const briefFile = path.join(entry.dir, task.folder, 'brief.md');
      const brief = readText(briefFile);
      if (brief !== null) writes.push({ file: briefFile, text: setBriefStatus(brief, shown) });
      else warnings.push(`${task.id} has no brief.md to update.`);
    }
    const line = { date: today(now), by, text };
    fresh.updates = [...(Array.isArray(fresh.updates) ? fresh.updates : []), line];
    if (readme !== null) writes.push({ file: readmeFile, text: appendToSection(readme, 'Updates', updateLine(line)) });
    else warnings.push('The plan has no README.md to update.');
    writes.push({ file: planFile, text: renderPlanJson(fresh) });
    for (const w of writes) writeFile(w.file, w.text);
    return fresh;
  });
  syncStatuses(cwd, plan, changes.map((c) => c.id), warnings);
  entry.plan = plan;
  return { plan, warnings };
}

/** Task statuses into the graph: without fillOnly, or the graph keeps the old one. */
function syncStatuses(cwd, plan, ids, warnings) {
  const graph = graphOf(cwd, warnings);
  if (!graph) return;
  try {
    for (const t of plan.tasks.filter((x) => ids.includes(x.id))) graph.addNode({ kind: 'task', key: keys.task(plan.id, t.id), id: t.tag, attrs: { status: t.status }, by: 'import' });
  } catch (e) {
    warnings.push(`The new status isn't in the lineage graph: ${e.message}`);
  }
}

/**
 * Accept a done task, then set tasks whose needs are now all accepted to ready. The merge stays with the user.
 * @param {string} cwd
 * @param {string} ref
 * @param {{by?: string, now?: Date, note?: string}} [opts]
 */
function acceptTask(cwd, ref, { by = 'user', now, note } = {}) {
  const { entry, task } = findTask(cwd, ref);
  if (task.status === 'accepted') throw new TaskError(`${task.id} is already accepted.`);
  if (task.status !== 'done') throw new TaskError(`${task.id} is ${task.status}. Only a done task (its result.md written) can be accepted.`);
  const accepted = new Set(entry.plan.tasks.filter((t) => t.status === 'accepted').map((t) => t.id).concat(task.id));
  const unblocked = entry.plan.tasks.filter((t) => t.status === 'blocked' && t.needs.length && t.needs.every((n) => accepted.has(n))).map((t) => t.id);
  const text = `${task.id} accepted${note ? `: ${note}` : ''}.${unblocked.length ? ` ${unblocked.join(', ')} ${unblocked.length === 1 ? 'is' : 'are'} ready.` : ''}`;
  const res = changeStatuses(cwd, entry, [{ id: task.id, status: 'accepted' }, ...unblocked.map((id) => ({ id, status: 'ready' }))], { by, text, now });
  return { entry, task: res.plan.tasks.find((t) => t.id === task.id), unblocked, warnings: res.warnings };
}

// ---------------------------------------------------------------------------------------------
// Briefs are append-only once their task starts

/** What a rewrite would change, in a line: added and removed lines. */
function describeEdit(before, after) {
  const norm = (t) => t.split('\n').map((l) => l.trim()).filter(Boolean);
  const old = new Set(norm(before));
  const now = new Set(norm(after));
  const added = [...now].filter((l) => !old.has(l));
  const removed = [...old].filter((l) => !now.has(l));
  const cut = (s) => (s.length > 600 ? `${s.slice(0, 600)}…` : s);
  return cut([added.length ? `adds "${added.join(' / ')}"` : '', removed.length ? `would remove "${removed.join(' / ')}"` : ''].filter(Boolean).join('; ') || 'no change');
}

/**
 * Change a brief. Before its task starts the brief may be rewritten (its tag must stay). Once the
 * task has started it can't be: the change goes into `## Updates` instead, dated and signed.
 * @param {string} cwd
 * @param {string} ref
 * @param {{text?: string, update?: string, by: string, now?: Date}} change
 *   text: the whole new brief; update: a line for Updates
 * @returns {{mode: 'rewritten' | 'appended', line?: string}}
 */
function reviseBrief(cwd, ref, { text, update, by, now = new Date() }) {
  const { entry, task } = findTask(cwd, ref);
  const file = path.join(entry.dir, task.folder, 'brief.md');
  const current = readText(file);
  if (current === null) throw new TaskError(`${task.id} has no brief.md.`);
  if (text !== undefined && !STARTED.includes(task.status) && !update) {
    if (headerFields(text).find((f) => f.label === 'Tag')?.value !== task.tag) throw new TaskError(`A brief must keep its tag (${task.tag}): tags never change.`);
    writeFile(file, text.endsWith('\n') ? text : `${text}\n`);
    return { mode: 'rewritten' };
  }
  if (text === undefined && !update) throw new TaskError('Give the new brief or a line for its Updates.');
  const why = update || `Edit after the task started (briefs are append-only): ${describeEdit(current, /** @type {string} */ (text))}`;
  const line = updateLine({ date: today(now), by, text: why.replace(/\s*\n\s*/g, ' ') });
  writeFile(file, appendToSection(current, 'Updates', line));
  return { mode: 'appended', line };
}

/**
 * The most recent session on a branch, active within `withinMs`: the likely asker of a plan made
 * from VS Code. A guess, so it's shown before the plan is written and linked as `auto`.
 * @param {string} cwd
 * @param {string | null} branch
 */
function recentSession(cwd, branch, withinMs = 2 * 3600000, now = Date.now()) {
  if (!branch) return null;
  try {
    const graph = openGraph(cwd);
    const best = graph
      .nodes({ kind: 'session' })
      .filter((n) => n.attrs.branch === branch && n.attrs.provider && n.attrs.sessionId && !n.attrs.partialId && now - Date.parse(n.attrs.lastAt || n.updated) <= withinMs)
      .sort((a, b) => Date.parse(b.attrs.lastAt || b.updated) - Date.parse(a.attrs.lastAt || a.updated))[0];
    return best ? { tag: best.id, provider: best.attrs.provider, sessionId: best.attrs.sessionId, branch, title: best.attrs.title } : null;
  } catch {
    return null;
  }
}

module.exports = { TaskError, tasksRoot, whereOf, listPlans, loadPlan, findTask, writePlan, changeStatuses, acceptTask, reviseBrief, appendToSection, setBriefStatus, setReadmeStatus, recentSession, today, freePlanId };
