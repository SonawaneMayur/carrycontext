// @ts-check
// The first time a project's lineage graph is opened, it starts from what CarryContext already has:
//
// - every plan in .carrycontext/tasks/*/plan.json: the plan, its tasks (part_of the plan), and the
//   session the plan was made in (the plan continues it), with the tags the plan already gave them;
// - every saved handoff: one handoff node per session, keyed by each of its version files, the
//   sessions it was made from (handoff_of), their branches, the files they edited, and what their
//   header says they continue or belong to.
//
// Handoffs saved before tags existed name each session by its first 8 characters only, so those
// sessions are imported as `partialId: true` nodes keyed "<provider>:<8 characters>". When such a
// session is saved again, its full id is filled in and it keeps its tag (lineage.js).
//
// Everything is written with fillOnly and every edge is stored once, so running this again (or
// after newer saves) adds nothing and changes nothing. openGraph runs it as one batch: the records
// are folded in memory and written at the end, so 50,000 saved handoffs import in a second or two.
//
// Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const { storeDir, loadConfig, DEFAULTS } = require('../config');
const { readJson, rel } = require('../util');
const { catalog, MOVED_SESSION } = require('../catalog');
const { parseSections } = require('../summarize');
const pack = require('../pack');
const { keys, isTag } = require('./tags');
const { linkBranch, linkFiles, fitVersions, BRANCH_TASK_CONFIDENCE } = require('./lineage');

/** @typedef {import('./store').GraphStore} GraphStore */
/** @typedef {import('../catalog').Session} Session */

const PLAN_FORMAT = 'carrycontext-plan/1';
const by = /** @type {const} */ ('import');

const tagOr = (v) => (isTag(v) ? v : undefined);
const text = (v) => (typeof v === 'string' && v ? v : undefined);
const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined);

/**
 * Import the project's plans and saved handoffs.
 * @param {GraphStore} graph
 * @param {string} cwd
 */
function backfill(graph, cwd) {
  importPlans(graph, cwd);
  importHandoffs(graph, cwd);
}

/** Every .carrycontext/tasks/<folder>/plan.json in the shared store. */
function importPlans(graph, cwd) {
  const root = path.join(storeDir(cwd), 'tasks');
  let folders = [];
  try {
    folders = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return; // no plans
  }
  for (const folder of folders) {
    const plan = readJson(path.join(root, folder, 'plan.json'), null);
    if (plan?.format === PLAN_FORMAT && text(plan.id)) importPlan(graph, plan, `tasks/${folder}`);
  }
}

/**
 * A plan, its tasks and the session it was made in, under the tags the plan gives them.
 * @param {GraphStore} graph
 * @param {any} plan     parsed plan.json
 * @param {string} folder  its folder, relative to the store
 */
function importPlan(graph, plan, folder) {
  const p = plan.parent;
  const parent =
    text(p?.provider) && text(p?.sessionId)
      ? graph.addNode({ kind: 'session', key: keys.session(p.provider, p.sessionId), id: tagOr(p.tag), attrs: { provider: p.provider, sessionId: p.sessionId, branch: text(p.branch) }, by, fillOnly: true })
      : null;
  const node = graph.addNode({
    kind: 'plan',
    key: keys.plan(plan.id),
    id: tagOr(plan.tag),
    attrs: { planId: plan.id, title: text(plan.title), status: text(plan.status), created: text(plan.created), folder },
    by,
    fillOnly: true,
  });
  if (parent) graph.addEdge({ from: node.id, to: parent.id, type: 'continues', by });
  for (const t of Array.isArray(plan.tasks) ? plan.tasks : []) {
    if (!text(t?.id)) continue;
    const task = graph.addNode({
      kind: 'task',
      key: keys.task(plan.id, t.id),
      id: tagOr(t.tag),
      attrs: {
        plan: node.id,
        taskId: t.id,
        title: text(t.title),
        status: text(t.status),
        folder: text(t.folder) && `${folder}/${t.folder}`,
        branch: text(t.branch),
        model: text(t.model),
        effort: text(t.effort),
        needs: Array.isArray(t.needs) ? t.needs.filter((n) => typeof n === 'string') : undefined,
      },
      by,
      fillOnly: true,
    });
    graph.addEdge({ from: task.id, to: node.id, type: 'part_of', by });
  }
}

/** The sessions a pre-tag handoff names, from its catalog key "claude:1a2b3c4d+codex:9f8e7d6c". */
const partialIds = (key) =>
  key
    .split('+')
    .map((k) => k.match(/^([a-z][\w-]*):(.+)$/))
    .filter(Boolean)
    .map((m) => ({ provider: /** @type {string[]} */ (m)[1], id: /** @type {string[]} */ (m)[2], partial: true }));

/** The project files listed under "Edited" in a handoff's "Files & code" section. */
function editedFiles(doc) {
  const body = parseSections(doc || '')['Files & code'] || '';
  const block = body.split(/\n\s*\n/).find((p) => p.startsWith('**Edited**')) || '';
  return block
    .split('\n')
    .slice(1)
    .map((l) => l.match(/^- `([^`]+)`$/)?.[1] || '')
    .map((f) => f.replace(/^\.\//, ''))
    .filter((f) => f && !/^[~/\\]/.test(f) && !/^[A-Za-z]:/.test(f) && !f.split('/').includes('..') && !f.includes('[REDACTED'));
}

/**
 * A handoff's path in the store as the graph records it ("handoffs/<branch folder>/<name>.md"),
 * whatever form it has now: plain, compressed (.md.gz) or in its branch's archive.
 */
function storePath(store, file) {
  const archived = pack.splitArchived(file);
  if (archived) return `handoffs/${path.basename(archived.archive).slice(0, -pack.ARCHIVE_EXT.length)}/${archived.name}`;
  const name = rel(store, file);
  return name.endsWith('.md.gz') ? name.slice(0, -3) : name;
}

/** Every saved handoff, grouped by session across branches. */
function importHandoffs(graph, cwd) {
  const store = storeDir(cwd);
  let limit = DEFAULTS.handoffLimit;
  try {
    limit = Number(loadConfig(cwd).handoffLimit) || limit;
  } catch {
    // the default
  }
  // Tasks by branch, looked up once rather than once per session.
  const tasks = graph.nodes({ kind: 'task' }).filter((t) => t.attrs.status !== 'superseded');
  const tasksOn = (branches) => tasks.filter((t) => branches.includes(t.attrs.branch));
  /** @type {Map<string, {s: Session, branch: string, branches: string[], first: number, last: number, versions: {file: string, at: number}[]}>} */
  const sessions = new Map();
  for (const branch of catalog(cwd)) {
    for (const s of branch.sessions) {
      let agg = sessions.get(s.key);
      if (!agg) sessions.set(s.key, (agg = { s, branch: branch.name, branches: [], first: Infinity, last: 0, versions: [] }));
      if (branch.name && !agg.branches.includes(branch.name)) agg.branches.push(branch.name);
      if (s.at > agg.s.at) Object.assign(agg, { s, branch: branch.name }); // the newest save says most
      for (const v of s.versions) {
        agg.first = Math.min(agg.first, v.at);
        agg.last = Math.max(agg.last, v.at);
        agg.versions.push(v);
      }
    }
  }
  /** Links to nodes that may only exist once everything is imported. @type {{from: string, to: string, kind: string, type: 'continues' | 'part_of'}[]} */
  const later = [];
  for (const { s, branch, branches, first, last, versions } of sessions.values()) {
    const ids = s.title === MOVED_SESSION ? [] : s.sessionIds.length ? s.sessionIds.map((x) => ({ ...x, partial: false })) : partialIds(s.key);
    const nodes = ids.map((x, i) =>
      graph.addNode({
        kind: 'session',
        key: keys.session(x.provider, x.id),
        // The Tag line names the first session of Session IDs.
        id: i === 0 ? tagOr(s.tag) : undefined,
        attrs: {
          provider: x.provider,
          sessionId: x.id,
          ...(x.partial ? { partialId: true } : {}),
          title: text(s.title),
          branch: text(branch),
          firstAt: iso(first),
          lastAt: iso(last),
          topics: s.topics.length ? s.topics : undefined,
        },
        by,
        fillOnly: true,
      }),
    );
    for (const node of nodes) {
      for (const b of branches) linkBranch(graph, node.id, b, by);
      for (const task of tasksOn(branches)) graph.addEdge({ from: node.id, to: task.id, type: 'part_of', by: 'auto', confidence: BRANCH_TASK_CONFIDENCE });
    }
    // Which of several merged sessions edited a file can't be told, so files are only linked for one.
    if (nodes.length === 1) linkFiles(graph, nodes[0].id, editedFiles(pack.readHandoffText(s) || ''), by);
    if (nodes[0] && s.parent) later.push({ from: nodes[0].id, to: s.parent, kind: 'session', type: 'continues' });
    if (nodes[0] && s.task) later.push({ from: nodes[0].id, to: s.task, kind: 'task', type: 'part_of' });
    if (!versions.length) continue;
    // One handoff node for the session, under the tag of its oldest version (the first one saved),
    // answering to every version's key, listing the newest.
    const saved = [...new Map(versions.map((v) => [storePath(store, v.file), v.at])).entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const list = saved.map(([file, at]) => ({ file, at: iso(at) || '' }));
    const known = nodes[0] ? graph.handoffOf(nodes[0].id) : undefined;
    const handoff = graph.addNode({
      kind: 'handoff',
      key: keys.handoff(saved[saved.length - 1][0]),
      keys: saved.map(([file]) => keys.handoff(file)),
      id: known?.id,
      attrs: { file: list[0].file, at: list[0].at || undefined, session: nodes[0]?.id, latest: list[0], versions: fitVersions(list, limit) },
      by,
      fillOnly: true,
    });
    for (const node of nodes) graph.addEdge({ from: handoff.id, to: node.id, type: 'handoff_of', by });
  }
  for (const { from, to, kind, type } of later) {
    if (graph.getNode(to)?.kind === kind && from !== to) graph.addEdge({ from, to, type, by });
  }
}

module.exports = { backfill, importPlans, importPlan, importHandoffs, editedFiles, storePath };
