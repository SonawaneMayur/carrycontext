// @ts-check
// The dashboard's Lineage tab (MCP Apps), served only by `carrycontext mcp --antigravity`. Tools here
// are registered with app: 'app'. The tab is the VS Code lineage page itself (src/mcp/ui/views/lineage-graph.js);
// app_lineage runs the same message handling VS Code's panel does (src/core/graph/lineageData.js), and the
// placement tools do what the placement commands do (src/core/placement/record.js): link, unlink,
// confirm a guess, dismiss, keep as new, and add a chat that lives on the web.
// A call carries the page's whole state, so nothing is kept between calls. Only tags, titles and
// edge ids the graph holds are accepted or returned, never a path.
const { registerTool, ToolError } = require('../registry');
const { openGraph } = require('../../core/graph/store');
const { isTag } = require('../../core/graph/tags');
const { LineageModel } = require('../../core/graph/lineageData');
const { readHandoffText } = require('../../core/pack');
const { resumePrompt } = require('../../core/handoff');
const { listProviders, getProvider } = require('../../providers');
const { resolveChat, chatOf } = require('../../core/placement/detect');
const { scoreChat, candidateTexts, labelOf } = require('../../core/placement/score');
const rec = require('../../core/placement/record');

/** @typedef {import('../../core/graph/model').Node} Node */

const MESSAGES = ['ready', 'refresh', 'mode', 'select', 'expand', 'focus', 'open', 'resume', 'copy'];
const MAX_TARGETS = 200;
const TAG = { type: /** @type {'string'} */ ('string'), description: 'A CarryContext tag (cc-xxxxxx) from the lineage graph.', maxLength: 20 };

/** The graph, or a ToolError when something is wrong with it. */
function graphOf(/** @type {string} */ cwd) {
  try {
    return openGraph(cwd);
  } catch (e) {
    throw new ToolError(`The lineage graph could not be read: ${e.message}`);
  }
}

/** A tag that names a node in the graph, or a ToolError. */
function nodeOf(/** @type {import('../../core/graph/store').GraphStore} */ graph, /** @type {string} */ tag) {
  if (!isTag(tag)) throw new ToolError(`"${tag}" is not a CarryContext tag. Tags are "cc-" and 6 or 8 characters, like cc-8583p0.`);
  const node = graph.getNode(tag);
  if (!node) throw new ToolError(`No lineage node ${tag} in this project.`);
  return node;
}

/** A chat (session or external) the user may place, or a ToolError. */
function chatNode(graph, tag) {
  const node = nodeOf(graph, tag);
  if (!rec.CHAT_KINDS.includes(node.kind)) throw new ToolError(`${tag} is a ${node.kind}, not a chat: only sessions and external chats can be placed.`);
  if (node.tombstone) throw new ToolError(`${tag} was removed from the graph.`);
  return node;
}

const brief = (/** @type {Node} */ n) => {
  const a = n.attrs;
  const title = n.kind === 'task' ? [a.taskId, a.title].filter(Boolean).join(' ') : a.title || a.name || a.planId || (n.kind === 'session' ? `Session ${String(a.sessionId || n.id).slice(0, 8)}` : n.id);
  return { tag: n.id, kind: n.kind, title: String(title).replace(/\s+/g, ' ').slice(0, 120), provider: String(a.provider || ''), at: String(a.lastAt || a.created || n.updated || '') };
};

registerTool({
  name: 'app_lineage',
  title: 'Lineage page',
  description:
    "The dashboard's lineage page: answers one message of the VS Code lineage view (ready, refresh, mode, select, expand, focus, open, resume, copy) with the graph to draw, node details, and what the page should do next (show a handoff, copy a tag or a resume prompt). Send back the state it returned.",
  properties: {
    type: { type: 'string', description: `The message: ${MESSAGES.join(', ')}.`, enum: MESSAGES },
    key: { type: 'string', description: 'The tag of the node (or the id of the stub) the message is about.', maxLength: 100 },
    mode: { type: 'string', description: 'The scope: "focus" or "all".', enum: ['focus', 'all'] },
    focus: { type: 'string', description: 'The focused node, as the last reply said.', maxLength: 20 },
    expanded: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 100, description: 'The stubs opened so far, as the last reply said.' },
  },
  required: ['type'],
  crossProject: true,
  app: 'app',
  async run({ project }, { type, key = '', mode = 'focus', focus = '', expanded = [] }) {
    const cwd = project.cwd;
    const graph = graphOf(cwd);
    const model = new LineageModel({ mode, focus, expanded });
    const host = { cwd, graph: () => graph, canResumeAny: true, canResume: () => true };
    // The page's keys are only valid for the graph it was shown: rebuild what it was shown first.
    if (!['ready', 'refresh', 'mode'].includes(type)) {
      const first = model.pushPosts(host)[0];
      if (first.type === 'error') throw new ToolError(first.text);
    }
    const { posts, action } = await model.handle({ type, key, mode }, host);
    let out = null;
    if (action?.type === 'copy') out = { type: 'copy', text: action.key };
    else if (action?.type === 'open') {
      const text = readHandoffText(action.file);
      if (text == null) throw new ToolError('That handoff could not be read.');
      out = { type: 'open', key, text };
    } else if (action?.type === 'resume') {
      const provider = String(graph.getNode(action.key)?.attrs.provider || '');
      const id = listProviders().some((p) => p.id === provider && (p.target || p.launch)) ? provider : 'antigravity';
      out = { type: 'resume', key, provider: id, text: resumePrompt(cwd, id) };
    }
    const text = posts.find((p) => p.type === 'error')?.text || (posts.find((p) => p.type === 'graph') ? `Lineage: ${Object.keys(posts.find((p) => p.type === 'graph').nodes).length} nodes.` : 'Done.');
    return { text, structured: { posts, action: out, state: { mode: model.mode, focus: model.focus, expanded: [...model.expanded] } } };
  },
});

registerTool({
  name: 'app_lineage_placement',
  title: 'Where a chat belongs',
  description: 'For one chat: the links that place it (with who made each and how sure), the guesses waiting for the user, up to 3 scored suggestions, and the nodes it can be linked to.',
  properties: { key: TAG },
  required: ['key'],
  crossProject: true,
  app: 'app',
  async run({ project, config }, { key }) {
    const cwd = project.cwd;
    const graph = graphOf(cwd);
    const node = nodeOf(graph, key);
    const isChat = rec.CHAT_KINDS.includes(node.kind) && !node.tombstone;
    if (!isChat) return { text: `${key} is not a chat.`, structured: { key, chat: false } };
    const threshold = config.lineage?.placementAutoThreshold ?? rec.DEFAULT_THRESHOLD;
    const edges = rec.placements(graph, key).map(({ edge }) => {
      const otherId = edge.from === key ? edge.to : edge.from;
      const other = graph.getNode(otherId);
      return {
        edge: edge.id,
        type: edge.type,
        direction: edge.type === 'root' ? 'self' : edge.from === key ? 'out' : 'in',
        other: other ? brief(other) : null,
        by: edge.by,
        confidence: edge.confidence,
        guess: edge.by === 'auto' && edge.confidence < threshold,
      };
    });
    let suggestions = [];
    try {
      const found = await resolveChat({ cwd, config, graph, getProvider, session: key });
      const chat = 'error' in found ? chatOf(graph, node) : found.chat;
      const s = scoreChat(graph, chat, { texts: candidateTexts(cwd, graph), threshold });
      suggestions = s.candidates.map((c) => ({ target: brief(c.target), type: c.type, score: Math.round(c.score * 100) / 100, reasons: c.reasons.slice(0, 4).map((r) => String(r).slice(0, 200)), label: labelOf(c.target) }));
    } catch {
      suggestions = []; // suggestions are a help; the manual choices below still work
    }
    const recent = (/** @type {Node[]} */ list) =>
      list
        .filter((n) => n.id !== key && !n.tombstone)
        .sort((a, b) => String(b.attrs.lastAt || b.attrs.created || b.updated || '').localeCompare(String(a.attrs.lastAt || a.attrs.created || a.updated || '')))
        .slice(0, MAX_TARGETS)
        .map(brief);
    const chats = recent([...graph.nodes({ kind: 'session' }), ...graph.nodes({ kind: 'external' })]);
    const groups = recent([...graph.nodes({ kind: 'task' }), ...graph.nodes({ kind: 'plan' }), ...graph.nodes({ kind: 'thread' })]);
    return {
      text: `${key}: ${edges.length} link${edges.length === 1 ? '' : 's'}, ${suggestions.length} suggestion${suggestions.length === 1 ? '' : 's'}.`,
      structured: {
        key,
        chat: true,
        dismissed: Boolean(node.attrs.placementDismissed),
        needsPlacement: rec.needsPlacement(graph, key, { threshold }),
        placements: edges,
        suggestions,
        targets: { continues: chats, related: chats, part_of: groups },
      },
    };
  },
});

registerTool({
  name: 'app_lineage_edit',
  title: 'Link or unlink a chat',
  description:
    'The placement commands for one chat, as the user chose them in the dashboard: link it ("continues", "part_of", "related" or start a new thread with "root"), unlink one of its links, confirm a guess, dismiss the suggestions, or add a chat that lives on the web (https link). Writes the lineage graph only.',
  properties: {
    action: { type: 'string', description: 'link, unlink, confirm, dismiss, keep_new or add_external.', enum: ['link', 'unlink', 'confirm', 'dismiss', 'keep_new', 'add_external'] },
    key: { type: 'string', description: 'The chat\'s tag. Not used by add_external.', maxLength: 20 },
    target: { type: 'string', description: 'For link: the tag it continues, is part of or is related to.', maxLength: 20 },
    type: { type: 'string', description: `For link: one of ${rec.PLACE_TYPES.join(', ')}.`, enum: [...rec.PLACE_TYPES] },
    edge: { type: 'string', description: 'For unlink and confirm: the edge id app_lineage_placement listed for this chat.', maxLength: 100 },
    name: { type: 'string', description: 'For keep_new: a name for the new thread (optional).', maxLength: 200 },
    url: { type: 'string', description: 'For add_external: the chat\'s https address.', maxLength: 2000 },
    title: { type: 'string', description: 'For add_external: a title (optional).', maxLength: 200 },
    summary: { type: 'string', description: 'For add_external: what it was about, in a sentence (optional).', maxLength: 1000 },
  },
  required: ['action'],
  crossProject: true,
  app: 'app',
  writes: true,
  async run({ project, config }, a) {
    const graph = graphOf(project.cwd);
    const threshold = config.lineage?.placementAutoThreshold ?? rec.DEFAULT_THRESHOLD;
    const need = (/** @type {string} */ name) => {
      if (!a[name]) throw new ToolError(`"${name}" is required for ${a.action}.`);
      return a[name];
    };
    try {
      if (a.action === 'add_external') {
        const node = rec.addExternal(graph, { url: need('url'), title: a.title, summary: a.summary });
        return { text: `Added ${node.id}.`, structured: { key: node.id, text: `Added ${labelOf(node)}. Choose where it belongs.` } };
      }
      const node = chatNode(graph, need('key'));
      const mine = rec.placements(graph, node.id).map((p) => p.edge);
      if (a.action === 'link') {
        const type = need('type');
        const target = need('target');
        if (type === 'root') {
          if (target !== node.id) throw new ToolError(`A "root" link keeps the chat as a new thread: give its own tag, ${node.id}, as the target.`);
          rec.keepAsNew(graph, node.id, { threshold });
          return { text: 'Done.', structured: { key: node.id, text: `${node.id} starts a new thread.` } };
        }
        const { removed } = rec.place(graph, { session: node.id, target, type, threshold });
        const to = /** @type {Node} */ (graph.getNode(target));
        return { text: 'Done.', structured: { key: node.id, text: `${node.id} ${type === 'part_of' ? 'is part of' : type} ${labelOf(to)}.${removed.length ? ` The guess it replaces was removed.` : ''}` } };
      }
      if (a.action === 'keep_new') {
        const { thread } = rec.keepAsNew(graph, node.id, { name: a.name || '', threshold });
        return { text: 'Done.', structured: { key: node.id, text: `${node.id} starts a new thread${thread ? ` (${thread.attrs.name})` : ''}.` } };
      }
      if (a.action === 'dismiss') {
        rec.dismiss(graph, node.id);
        return { text: 'Done.', structured: { key: node.id, text: 'It will not be suggested again. It stays under Unplaced until placed.' } };
      }
      // unlink and confirm: only an edge that places this chat
      const edge = mine.find((e) => e.id === need('edge'));
      if (!edge) throw new ToolError(`That link does not place ${node.id}.`);
      if (a.action === 'unlink') {
        rec.undo(graph, [edge.id]);
        return { text: 'Done.', structured: { key: node.id, text: `Unlinked ${edge.type === 'root' ? 'the new-thread mark' : edge.type} from ${node.id}.` } };
      }
      if (a.action === 'confirm') {
        if (edge.type === 'root') throw new ToolError('Nothing to confirm: it is already the new-thread mark.');
        rec.confirm(graph, edge);
        return { text: 'Done.', structured: { key: node.id, text: `Confirmed: ${edge.type} link is now yours.` } };
      }
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError(e.message);
    }
    throw new ToolError(`Unknown action "${a.action}".`);
  },
});

module.exports = {};
