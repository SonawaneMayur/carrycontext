// @ts-check
// MCP tool that follows lineage: which sessions a session continued, split from or merged into,
// and which task and plan it belongs to. Reads the graph in <store>/graph (see docs/LINEAGE.md).
const { registerTool, ToolError } = require('../registry');
const { openGraph } = require('../../core/graph/store');
const { isTag, projectPath } = require('../../core/graph/tags');
const { lineageOf, renderLineage } = require('../../core/graph/lineage');

const MAX_LINES = 60;
const MAX_FILE_SESSIONS = 5;
const DIRECTIONS = ['up', 'down', 'both'];

/** @typedef {import('../../core/graph/model').Node} Node */

const day = (/** @type {string | undefined} */ iso) => (iso && !Number.isNaN(Date.parse(iso)) ? iso.slice(0, 10) : '');
const clip = (/** @type {string} */ text, /** @type {number} */ max) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/** "cc-8583p0 · T1 Identity graph (task, `feature/T1`, 2026-12-09)". */
function label(/** @type {Node} */ n) {
  const a = n.attrs;
  const title = n.kind === 'task' ? [a.taskId, a.title].filter(Boolean).join(' ') : a.title || a.name || a.planId || (n.kind === 'session' ? `session ${String(a.sessionId || '').slice(0, 8)}` : '');
  const where = [n.kind, a.provider, a.branch && `\`${a.branch}\``, day(a.lastAt || a.firstAt || a.created), a.status && `status ${a.status}`, n.tombstone && 'removed'].filter(Boolean);
  return `**${n.id}**${title ? ` · ${clip(String(title), 100)}` : ''} (${where.join(', ')})`;
}

/** How a node is joined to the one before it: the edge type, and how sure the link is when it is a guess. */
const via = (/** @type {import('../../core/graph/model').Edge} */ e) => `${e.type}${e.by === 'auto' ? `, linked automatically (${e.confidence})` : e.by === 'user' ? ', set by you' : ''}`;

/** @param {{node: Node, depth: number, edge: import('../../core/graph/model').Edge}[]} found @param {string} none */
function steps(found, none) {
  if (!found.length) return [none];
  const lines = found.slice(0, MAX_LINES).map((f) => `${'  '.repeat(f.depth - 1)}- ${f.depth === 1 ? 'step 1' : `step ${f.depth}`}: ${label(f.node)} · ${via(f.edge)}`);
  if (found.length > MAX_LINES) lines.push(`- … and ${found.length - MAX_LINES} more; ask for a smaller depth`);
  return lines;
}

/**
 * The lineage of one node as Markdown.
 * @param {import('../../core/graph/store').GraphStore} graph
 * @param {Node} node
 * @param {'up' | 'down' | 'both'} direction
 * @param {number} depth
 * @param {string} h  heading marks, "#" or "##"
 */
function render(graph, node, direction, depth, h) {
  const out = [`${h} ${label(node)}`];
  if (node.kind === 'session') {
    const around = renderLineage(lineageOf(graph, node.id));
    if (around) out.push('', around);
  }
  if (direction !== 'down') out.push('', `${h}# Came from (up to ${depth} step${depth === 1 ? '' : 's'}; nearest first)`, ...steps(graph.ancestors(node.id, { depth }), '_Nothing before it: it started here._'));
  if (direction !== 'up') out.push('', `${h}# Led to (up to ${depth} step${depth === 1 ? '' : 's'}; nearest first)`, ...steps(graph.descendants(node.id, { depth }), '_Nothing continues from it yet._'));
  return out;
}

/** The session a full or 8-character id names, in any provider. */
function findSession(/** @type {import('../../core/graph/store').GraphStore} */ graph, /** @type {string} */ id) {
  const lower = id.toLowerCase();
  const found = graph.nodes({ kind: 'session' }).filter((n) => {
    const sid = String(n.attrs.sessionId || '').toLowerCase();
    return sid === lower || (lower.length === 8 && sid.startsWith(lower));
  });
  if (found.length > 1) throw new ToolError(`"${id}" matches ${found.length} sessions (${found.map((n) => n.id).join(', ')}). Give a longer id, or one of those tags.`);
  if (!found.length) throw new ToolError(`No session with id "${id}" is in the lineage graph. Sessions are recorded when a handoff is saved.`);
  return found[0];
}

registerTool({
  name: 'get_lineage',
  title: 'Get lineage',
  description:
    'Where a chat came from and where it went: the sessions it continued, split from or merged into, and its task and plan, with tags, titles, branches, dates and how each link was made. Give a CarryContext `tag` (cc-xxxxxx, from a handoff\'s Tag line), a `session` id (full or first 8 characters) or a `file` the sessions edited.',
  properties: {
    tag: { type: 'string', description: 'A CarryContext tag such as cc-8583p0: a session, task, plan or handoff.', maxLength: 20 },
    session: { type: 'string', description: 'A session id from Claude Code, Codex or Gemini: the full id or its first 8 characters.', maxLength: 200 },
    file: { type: 'string', description: 'A file in the project (relative path): shows the sessions that edited it, with their lineage.', maxLength: 500 },
    direction: { type: 'string', description: '"up" (what it came from), "down" (what came after) or "both" (default).', maxLength: 4 },
    depth: { type: 'integer', description: 'How many steps to follow (default 3, at most 5).', minimum: 1, maximum: 5 },
  },
  crossProject: true,
  run({ project }, { tag, session, file, direction = 'both', depth = 3 }) {
    const given = [tag, session, file].filter((v) => v !== undefined && v !== '');
    if (given.length !== 1) throw new ToolError('Give exactly one of "tag", "session" or "file".');
    if (!DIRECTIONS.includes(direction)) throw new ToolError(`"direction" must be one of: ${DIRECTIONS.join(', ')}.`);
    const graph = openGraph(project.cwd);

    if (tag !== undefined && tag !== '') {
      if (!isTag(tag)) throw new ToolError(`"${tag}" is not a CarryContext tag. Tags are "cc-" and 6 or 8 characters, like cc-8583p0.`);
      let node = graph.getNode(tag);
      if (node?.kind === 'handoff') node = node.attrs.session ? graph.getNode(node.attrs.session) : undefined; // a handoff stands for its session
      if (!node || ['branch', 'file', 'commit'].includes(node.kind)) throw new ToolError(`No lineage node ${tag} in ${project.name}.`);
      return [`# Lineage · ${project.name}`, '', ...render(graph, node, direction, depth, '##')].join('\n');
    }

    if (session !== undefined && session !== '') {
      if (!/^[0-9A-Za-z._-]{8,200}$/.test(session)) throw new ToolError(`"${session}" is not a session id: give the full id or its first 8 characters.`);
      return [`# Lineage · ${project.name}`, '', ...render(graph, findSession(graph, session), direction, depth, '##')].join('\n');
    }

    const path = projectPath(project.cwd, /** @type {string} */ (file));
    if (!path) throw new ToolError(`"${file}" is not a file inside ${project.name}. Give a path relative to the project.`);
    const touched = graph.findByKey(`file:${path}`);
    const sessions = touched
      ? graph
          .neighbors(touched.id, { types: ['touches'], direction: 'in' })
          .map((n) => n.node)
          .filter((n) => n.kind === 'session')
          .sort((a, b) => String(b.attrs.lastAt || '').localeCompare(String(a.attrs.lastAt || '')))
      : [];
    if (!sessions.length) return `No recorded session edited ${path} in ${project.name}.`;
    const lines = [`# Sessions that edited \`${path}\` · ${project.name}`, `${sessions.length} found, newest first${sessions.length > MAX_FILE_SESSIONS ? `; the lineage of the first ${MAX_FILE_SESSIONS} follows` : ''}.`];
    for (const s of sessions.slice(0, MAX_FILE_SESSIONS)) lines.push('', ...render(graph, s, direction, depth, '##'));
    return lines.join('\n');
  },
});

module.exports = {};
