// @ts-check
// Recording where a chat belongs: every choice is one graph edge with who made it (`user`, `auto`
// or `explicit`) and its confidence. "Keep as new" is a `root` self-loop; Undo is an `unlink`
// record, so the log keeps the whole history. A dismissed suggestion is remembered on the chat's
// node (`placementDismissed`), so it is never offered again.
//
// Links CarryContext guessed below the auto threshold (the SessionStart link, 0.7) are only
// suggestions until the user answers: confirming one writes it again as `by: user`; choosing
// anything else unlinks it. A user's choice is never undone automatically (store.js).
//
// Nothing in here may import 'vscode'.
const crypto = require('crypto');
const { keys, isTag } = require('../graph/tags');

/** @typedef {import('../graph/store').GraphStore} GraphStore */
/** @typedef {import('../graph/model').Node} Node */
/** @typedef {import('../graph/model').Edge} Edge */

/** Placements a person can choose. */
const PLACE_TYPES = /** @type {const} */ (['continues', 'part_of', 'related', 'root']);
/** @typedef {typeof PLACE_TYPES[number]} PlaceType */
/** What each placement may point at. */
const TARGET_KINDS = { continues: ['session', 'external'], part_of: ['task', 'plan', 'thread'], related: ['session', 'external'], root: ['session', 'external'] };
/** Nodes that are chats: sessions on disk, and chats pasted in with Place a Chat… */
const CHAT_KINDS = ['session', 'external'];
/** Edges that place a chat (the same as GraphStore.unplaced()). */
const PLACING = ['continues', 'forks', 'merges', 'part_of', 'related', 'root'];
const DEFAULT_THRESHOLD = 0.9;

/** The line that asks assistants to place a new chat: in the MCP server's instructions and the managed instruction block. */
const PLACEMENT_LINE = 'At the start of a new chat, call `suggest_placement`. If it returns a match, offer it to the user and call `link_session` only after they agree.';

/**
 * Whether assistants are asked to place new chats: placement isn't off, and the MCP server and both
 * placement tools are on (carrycontext.mcp.tools; a tool not listed is on).
 * @param {import('../config').Config} config
 */
const placementAsked = (config) =>
  config.lineage?.placement !== 'off' && config.mcp?.enabled !== false && ['suggest_placement', 'link_session'].every((t) => config.mcp?.tools?.[t] !== false);
const MAX_TITLE = 200;
const MAX_SUMMARY = 1000;

/** The placing edges at a chat: what it continues or is part of, and related links either way. */
function placements(graph, id) {
  return graph.neighbors(id, { types: /** @type {any} */ (PLACING) }).filter(({ edge }) => edge.type === 'related' || edge.type === 'root' || edge.from === id);
}

/**
 * Links CarryContext guessed with less confidence than the auto threshold: suggestions the user
 * hasn't confirmed. They place the chat in the graph, but the user is still asked about them.
 * @param {GraphStore} graph
 * @param {string} id
 * @param {number} [threshold]
 * @returns {Edge[]}
 */
function unconfirmed(graph, id, threshold = DEFAULT_THRESHOLD) {
  return placements(graph, id)
    .map((p) => p.edge)
    .filter((e) => e.by === 'auto' && e.confidence < threshold);
}

/**
 * Whether the user decided where this chat goes: dismissed its suggestion, or made or removed a link
 * from it (a link another chat made to it is that chat's decision, not this one's).
 */
function decided(graph, id) {
  const node = graph.getNode(id);
  if (!node) return false;
  if (node.attrs.placementDismissed) return true;
  const m = graph.model;
  return graph
    .neighbors(id, { types: /** @type {any} */ (PLACING), includeHidden: true })
    .some(({ edge }) => (edge.from === id || edge.type === 'related') && (m.edges.get(edge.id)?.user || m.unlinks.get(edge.id)?.user));
}

/**
 * Whether a chat should be offered a placement: nobody decided about it, and either nothing places
 * it yet or what places it is only a guess below the threshold.
 * @param {GraphStore} graph
 * @param {string} id
 * @param {{threshold?: number}} [opts]
 */
function needsPlacement(graph, id, { threshold = DEFAULT_THRESHOLD } = {}) {
  const node = graph.getNode(id);
  if (!node || !CHAT_KINDS.includes(node.kind) || node.tombstone || decided(graph, id)) return false;
  // Placed either way round, as unplaced() counts it: a chat another one continues is in the lineage.
  const placed = graph.neighbors(id, { types: /** @type {any} */ (PLACING) }).length > 0;
  return !placed || unconfirmed(graph, id, threshold).length > 0;
}

/**
 * Why a placement can't be made, or '' when it can.
 * @param {GraphStore} graph
 * @param {{session: string, target: string, type: string}} p
 */
function problem(graph, { session, target, type }) {
  if (!PLACE_TYPES.includes(/** @type {any} */ (type))) return `"${type}" is not a placement. Use one of: ${PLACE_TYPES.join(', ')}.`;
  const from = graph.getNode(session);
  if (!from || !CHAT_KINDS.includes(from.kind)) return `${session} is not a chat in this project's lineage.`;
  if (type === 'root') return target === session ? '' : 'A "root" placement keeps the chat as a new thread: its target is the chat itself.';
  if (!isTag(target)) return `"${target}" is not a CarryContext tag.`;
  const to = graph.getNode(target);
  if (!to) return `No lineage node ${target} in this project.`;
  if (to.id === session) return 'A chat cannot be placed under itself; use "root" to keep it as a new thread.';
  const kinds = TARGET_KINDS[/** @type {PlaceType} */ (type)];
  if (!kinds.includes(to.kind)) return `"${type}" needs ${kinds.map((k) => `a ${k}`).join(' or ')}; ${target} is a ${to.kind}.`;
  if (to.tombstone) return `${target} was removed (${to.tombstone.reason}).`;
  if (type !== 'related' && graph.ancestors(target, { depth: 50 }).some((a) => a.node.id === session)) return `${target} already comes after ${session}, so linking them would make a loop.`;
  return '';
}

/**
 * Place a chat. Guesses below the threshold that this choice doesn't confirm are unlinked by the
 * same person, since the choice answers them.
 * @param {GraphStore} graph
 * @param {{session: string, target: string, type: PlaceType, by?: 'user' | 'auto' | 'explicit', confidence?: number, threshold?: number}} p
 * @returns {{edge: Edge, removed: string[]}}
 */
function place(graph, { session, target, type, by = 'user', confidence = 1, threshold = DEFAULT_THRESHOLD }) {
  const why = problem(graph, { session, target, type });
  if (why) throw new Error(why);
  const edge = graph.addEdge({ from: session, to: type === 'root' ? session : target, type, by, confidence });
  if (!edge) throw new Error('You removed that link earlier; only you can add it again.');
  const removed = [];
  if (by === 'user') {
    for (const guess of unconfirmed(graph, session, threshold)) if (guess.id !== edge.id && graph.unlink(guess.id, { by: 'user' })) removed.push(guess.id);
  }
  return { edge, removed };
}

/**
 * Keep a chat as the start of a new thread: a `root` self-loop. With a name, a `thread` node of that
 * name too, which the chat is part of, so later chats can join it.
 * @param {GraphStore} graph
 * @param {string} session
 * @param {{name?: string, threshold?: number}} [opts]
 * @returns {{edges: Edge[], removed: string[], thread?: Node}}
 */
function keepAsNew(graph, session, { name = '', threshold = DEFAULT_THRESHOLD } = {}) {
  const root = place(graph, { session, target: session, type: 'root', threshold });
  const clean = String(name).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
  if (!clean) return { edges: [root.edge], removed: root.removed };
  const thread = graph.addNode({ kind: 'thread', key: keys.thread(crypto.randomUUID()), attrs: { name: clean, title: clean }, by: 'user' });
  const joined = place(graph, { session, target: thread.id, type: 'part_of', threshold });
  return { edges: [root.edge, joined.edge], removed: root.removed, thread };
}

/**
 * Confirm a guess: the same link, now the user's. Rejecting one is undo().
 * @param {GraphStore} graph
 * @param {Edge} edge
 */
function confirm(graph, edge) {
  return place(graph, { session: edge.from, target: edge.to, type: /** @type {PlaceType} */ (edge.type), confidence: edge.confidence });
}

/**
 * Never suggest a placement for this chat again. It stays listed under Unplaced until placed.
 * @param {GraphStore} graph
 * @param {string} id
 */
function dismiss(graph, id) {
  const node = graph.getNode(id);
  if (!node || !CHAT_KINDS.includes(node.kind)) return false;
  if (node.attrs.placementDismissed) return true;
  graph.addNode({ kind: node.kind, key: node.keys[0], id: node.id, attrs: { placementDismissed: new Date().toISOString() }, by: 'user' });
  return true;
}

/**
 * Undo placements: each edge is unlinked by the user. The lines stay in the log.
 * @param {GraphStore} graph
 * @param {string[]} edgeIds
 * @returns {number} how many were unlinked
 */
function undo(graph, edgeIds) {
  return edgeIds.filter((id) => graph.unlink(id, { by: 'user' })).length;
}

/**
 * A chat that isn't on this computer (a web chat, say) as an `external` node: an https link, with
 * an optional title and summary. The same link gives the same node.
 * @param {GraphStore} graph
 * @param {{url: string, title?: string, summary?: string}} chat
 * @returns {Node}
 */
function addExternal(graph, { url, title = '', summary = '' }) {
  const link = parseLink(url);
  const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const name = clean(title, MAX_TITLE) || `${link.hostname} chat`;
  return graph.addNode({ kind: 'external', key: keys.external(link.href), attrs: { url: link.href, title: name, summary: clean(summary, MAX_SUMMARY) || undefined }, by: 'user' });
}

/**
 * An https link, or an error that says why not. Links with a user name or password are refused:
 * they would put a credential in the graph.
 * @param {string} url
 * @returns {URL}
 */
function parseLink(url) {
  let link;
  try {
    link = new URL(String(url || '').trim());
  } catch {
    throw new Error('That is not a link. Paste the chat\'s https:// address.');
  }
  if (link.protocol !== 'https:') throw new Error(`Only https links can be placed, not ${link.protocol.replace(/:$/, '')}.`);
  if (link.username || link.password) throw new Error('Links with a user name or password are not stored. Paste the address without them.');
  return link;
}

/**
 * The chats nothing places yet, newest first (GraphStore.unplaced(): sessions and external chats).
 * @param {GraphStore} graph
 */
/**
 * The chats Place Unplaced Chats… offers, newest first: those nothing places, and those placed only
 * by a guess below the threshold that nobody confirmed (T1's SessionStart link, 0.7). Both still
 * wait for a person, so both are listed.
 * @param {GraphStore} graph
 * @param {{threshold?: number}} [opts]
 */
const unplacedChats = (graph, { threshold = DEFAULT_THRESHOLD } = {}) => {
  const loose = graph.unplaced();
  const ids = new Set(loose.map((n) => n.id));
  const guessed = graph.nodes().filter((n) => !ids.has(n.id) && needsPlacement(graph, n.id, { threshold }));
  const when = (n) => String(n.attrs.firstAt || n.attrs.lastAt || '');
  return [...loose, ...guessed].sort((a, b) => when(b).localeCompare(when(a)));
};

module.exports = {
  PLACE_TYPES,
  TARGET_KINDS,
  CHAT_KINDS,
  DEFAULT_THRESHOLD,
  PLACEMENT_LINE,
  placementAsked,
  placements,
  unconfirmed,
  decided,
  needsPlacement,
  problem,
  place,
  keepAsNew,
  confirm,
  dismiss,
  undo,
  addExternal,
  parseLink,
  unplacedChats,
};
