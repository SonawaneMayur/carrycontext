// @ts-check
// Lineage as handoffs use it: what saving a session records in the graph (the session, its branches
// and edited files, and what it continues or belongs to), how a new chat's parent is found, and
// what a handoff shows of it (header lines and the "Lineage" section). The graph is store.js.
//
// Links CarryContext only infers carry by: 'auto' and a confidence below 1, so later features can
// tell them from the ones the user made. A link the user removed is never made again (store.js).
//
// Nothing in here may import 'vscode'.
const path = require('path');
const { mainFolder } = require('../git');
const { storeDir, DEFAULTS } = require('../config');
const { rel } = require('../util');
const { TAG_SOURCE, headerTag, keys } = require('./tags');
const { rank } = require('./model');

/** @typedef {import('./store').GraphStore} GraphStore */
/** @typedef {import('./model').Node} Node */
/** @typedef {import('./model').Edge} Edge */
/** @typedef {import('../../providers/types').Message} Message */
/** @typedef {import('../../providers/types').SessionRef} SessionRef */
/**
 * A session being saved, as handoff.js prepares it.
 * @typedef {Object} SessionEntry
 * @property {SessionRef} ref
 * @property {Message[]} messages
 * @property {string} title        sanitized
 * @property {string[]} branches   the branches its messages were filed under, oldest first
 * @property {string[]} files      edited files, relative to the project
 * @property {string[]} topics
 */

/** A chat that started from a handoff a SessionStart hook injected probably continues it, but nobody said so. */
const SESSION_START_CONFIDENCE = 0.7;
/** A session on a task's branch is almost always work on that task. */
const BRANCH_TASK_CONFIDENCE = 0.9;
const MAX_FILES = 50;
const MAX_PATH = 500;
const MAX_CHILDREN = 3;
const MAX_RELATED = 5;
/** A handoff node's `versions` list stays this small, so its record stays well under 4 KB. */
const MAX_VERSIONS_BYTES = 2000;

const RESUME_TAG = new RegExp(`\\bCarryContext tag: (${TAG_SOURCE})(?![0-9a-z])`);

/** The sentence resumePrompt() ends with, so the new chat can be linked to the session it continues. */
const resumeLine = (tag) => `CarryContext tag: ${tag} (continue from this session).`;

/**
 * What a new chat was started from, from its first two prompts: the resume prompt's "CarryContext
 * tag:" sentence, or a pasted handoff's (or plan's, or brief's) "- **Tag:**" line. Both are the
 * user's own doing, so `explicit`. Failing that, the handoff Claude Code's SessionStart hook put
 * into a new chat (`injected`, from the provider's readSession), which is `auto`: the chat started
 * with that context, but may be about something else.
 * @param {Message[]} messages
 * @param {{injected?: {source: string, text: string, ts?: string}[]}} [opts]
 * @returns {{tag: string, by: 'explicit' | 'auto', via: 'resume-prompt' | 'pasted-handoff' | 'session-start'} | null}
 */
function detectParent(messages, { injected = [] } = {}) {
  const prompts = messages.filter((m) => m.role === 'user' && m.text.trim()).slice(0, 2);
  for (const m of prompts) {
    const resume = m.text.match(RESUME_TAG);
    if (resume) return { tag: resume[1], by: 'explicit', via: 'resume-prompt' };
    const pasted = headerTag(m.text);
    if (pasted) return { tag: pasted, by: 'explicit', via: 'pasted-handoff' };
  }
  // Injected on startup and after /clear, both new chats. After a compaction it is the same chat
  // going on, so that one doesn't count, nor does anything injected after the first prompt.
  const first = Date.parse(prompts[0]?.ts || '');
  const start = injected.find((i) => (i.source === 'startup' || i.source === 'clear') && !(Date.parse(i.ts || '') > first));
  const tag = start ? headerTag(start.text) : '';
  return tag ? { tag, by: 'auto', via: 'session-start' } : null;
}

/**
 * Link a session to what a tag names: a session it continues; a task, plan or thread it is part of;
 * for a handoff, the session it was made from. Nothing for an unknown tag (a handoff from another
 * project), for itself, or for anything that already descends from it, so lineage has no cycles.
 * @param {GraphStore} graph
 * @returns {Edge | null}
 */
function linkTo(graph, from, tag, by, confidence) {
  let target = graph.getNode(tag);
  if (target?.kind === 'handoff') target = target.attrs.session ? graph.getNode(target.attrs.session) : undefined;
  if (!target || target.id === from) return null;
  const type = target.kind === 'session' ? 'continues' : ['task', 'plan', 'thread'].includes(target.kind) ? 'part_of' : null;
  if (!type) return null;
  if (graph.ancestors(target.id, { depth: 50 }).some((a) => a.node.id === from)) return null;
  return graph.addEdge({ from, to: target.id, type, by, confidence });
}

/** @param {GraphStore} graph @param {string} from @param {string} branch @param {import('./model').By} by */
function linkBranch(graph, from, branch, by) {
  const node = graph.addNode({ kind: 'branch', key: `branch:${branch}`, attrs: { name: branch }, by });
  graph.addEdge({ from, to: node.id, type: 'on_branch', by });
}

/** At most the last 50 files, each as a `file:<path>` node. @param {GraphStore} graph */
function linkFiles(graph, from, files, by) {
  for (const file of files.filter((f) => f && f.length <= MAX_PATH).slice(-MAX_FILES)) {
    const node = graph.addNode({ kind: 'file', key: `file:${file}`, attrs: { path: file }, by });
    graph.addEdge({ from, to: node.id, type: 'touches', by });
  }
}

/** Tasks worked on on any of these branches (not superseded ones). @param {GraphStore} graph @returns {Node[]} */
function tasksOn(graph, branches) {
  if (!branches.length) return [];
  return graph.nodes({ kind: 'task' }).filter((t) => branches.includes(t.attrs.branch) && t.attrs.status !== 'superseded');
}

/**
 * Record the sessions a handoff is being saved from: each one's node (by its full id; a session
 * imported with only 8 characters keeps its tag and gets the full id), its branches, edited files,
 * what it continues, and the task whose branch it is on.
 * @param {GraphStore} graph
 * @param {{cwd: string, entries: SessionEntry[]}} opts
 * @returns {string[]} each session's tag, in the order given
 */
function recordSessions(graph, { cwd, entries }) {
  const folder = path.relative(mainFolder(cwd), cwd).split(path.sep).join('/') || '.';
  return entries.map(({ ref, messages, title, branches, files, topics }) => {
    const known = graph.findBySession(ref.provider, ref.id);
    const times = messages.map((m) => m.ts || '').filter((t) => !Number.isNaN(Date.parse(t))).sort();
    const node = graph.addNode({
      kind: 'session',
      key: keys.session(ref.provider, ref.id),
      id: known?.id,
      attrs: {
        provider: ref.provider,
        sessionId: ref.id,
        ...(known?.attrs.partialId ? { partialId: false } : {}),
        title: title || undefined,
        branch: branches[branches.length - 1],
        folder,
        firstAt: times[0],
        lastAt: times[times.length - 1] || (ref.updatedAt ? new Date(ref.updatedAt).toISOString() : undefined),
        topics,
      },
      by: 'auto',
    });
    for (const branch of branches) linkBranch(graph, node.id, branch, 'auto');
    linkFiles(graph, node.id, files, 'auto');
    const parent = detectParent(messages, { injected: ref.injected });
    if (parent) linkTo(graph, node.id, parent.tag, parent.by, parent.by === 'explicit' ? 1 : SESSION_START_CONFIDENCE);
    for (const task of tasksOn(graph, branches)) graph.addEdge({ from: node.id, to: task.id, type: 'part_of', by: 'auto', confidence: BRANCH_TASK_CONFIDENCE });
    return node.id;
  });
}

/**
 * A handoff node's version list: newest first, at most `limit` long (the handoffLimit) and at most
 * MAX_VERSIONS_BYTES of JSON, the newest always kept.
 * @param {{file: string, at: string}[]} list
 * @param {number} limit
 */
function fitVersions(list, limit) {
  const out = list.slice(0, Math.max(1, Math.floor(limit) || 1));
  while (out.length > 1 && Buffer.byteLength(JSON.stringify(out)) > MAX_VERSIONS_BYTES) out.pop();
  return out;
}

/**
 * Record a saved handoff file and the sessions it was made from (the tagged one first). A session
 * has one handoff node: each saved version adds its `handoff:<file>` key to it, becomes its
 * `latest` (and `file` and `at`), and goes first in its `versions`.
 * @param {GraphStore} graph
 * @param {{cwd: string, file: string, sessions: string[], limit?: number}} opts  limit: the handoffLimit
 */
function recordHandoff(graph, { cwd, file, sessions, limit = DEFAULTS.handoffLimit }) {
  const name = rel(storeDir(cwd), file);
  const at = new Date().toISOString();
  const key = keys.handoff(name);
  const session = sessions[0];
  const known = session ? graph.handoffOf(session) : graph.findByKey(key);
  const latest = { file: name, at };
  const versions = fitVersions([latest, ...(Array.isArray(known?.attrs.versions) ? known.attrs.versions : []).filter((v) => v?.file !== name)], limit);
  const node = graph.addNode({ kind: 'handoff', key, id: known?.id, attrs: { file: name, at, session, latest, versions }, by: 'auto' });
  for (const s of sessions) graph.addEdge({ from: node.id, to: s, type: 'handoff_of', by: 'auto' });
  return node.id;
}

const strongest = (list) => list.sort((a, b) => rank(b.edge.by) - rank(a.edge.by) || b.edge.confidence - a.edge.confidence || b.edge.ts.localeCompare(a.edge.ts))[0];
const lastAt = (n) => n.attrs.lastAt || n.updated;

/**
 * What a handoff shows of a session's lineage: the session it continues (the most certain link),
 * the sessions that continue it, its task and that task's plan, and related sessions.
 * @param {GraphStore} graph
 * @param {string} id
 * @returns {{parent?: {node: Node, edge: Edge}, task?: Node, plan?: Node, children: {node: Node, edge: Edge}[], related: {node: Node, score: number, reasons: string[]}[]}}
 */
function lineageOf(graph, id) {
  const sessions = (list) => list.filter((n) => n.node.kind === 'session');
  const parent = strongest(sessions(graph.neighbors(id, { types: ['continues', 'forks'], direction: 'out' })));
  const task = strongest(graph.neighbors(id, { types: ['part_of'], direction: 'out' }).filter((n) => n.node.kind === 'task'))?.node;
  const plan = task && graph.neighbors(task.id, { types: ['part_of'], direction: 'out' }).find((n) => n.node.kind === 'plan')?.node;
  const children = sessions(graph.neighbors(id, { types: ['continues', 'forks'], direction: 'in' }))
    .sort((a, b) => lastAt(b.node).localeCompare(lastAt(a.node)))
    .slice(0, MAX_CHILDREN);
  const shown = new Set([id, parent?.node.id, ...children.map((c) => c.node.id)]);
  const related = graph
    .related(id, { limit: MAX_RELATED + shown.size })
    .filter((r) => !shown.has(r.node.id))
    .slice(0, MAX_RELATED);
  return { parent, task, plan, children, related };
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/** The "Lineage" section's body ('' when there is nothing to show). */
function renderLineage({ parent, task, plan, children, related }) {
  const label = (n) => [n.id, clip(String(n.attrs.title || ''), 80)].filter(Boolean).join(' · ');
  const session = (n) => {
    const where = [n.attrs.provider, n.attrs.branch && `\`${n.attrs.branch}\``].filter(Boolean).join(', ');
    return `${label(n)}${where ? ` (${where})` : ''}`;
  };
  const lines = [];
  if (parent) lines.push(`- **${parent.edge.type === 'forks' ? 'Forked from' : 'Continues'}:** ${session(parent.node)}${parent.edge.by === 'auto' ? ' _(linked automatically)_' : ''}`);
  for (const c of children) lines.push(`- **Continued by:** ${session(c.node)}`);
  if (task) lines.push(`- **Task:** ${task.id} · ${[task.attrs.taskId, task.attrs.title].filter(Boolean).join(' ')}${plan ? ` · plan ${label(plan)}` : ''}`);
  for (const r of related) lines.push(`- **Related:** ${session(r.node)} · ${r.reasons.join(', ')}`);
  return lines.join('\n');
}

module.exports = {
  SESSION_START_CONFIDENCE,
  BRANCH_TASK_CONFIDENCE,
  resumeLine,
  detectParent,
  linkTo,
  linkBranch,
  linkFiles,
  tasksOn,
  recordSessions,
  recordHandoff,
  fitVersions,
  lineageOf,
  renderLineage,
};
