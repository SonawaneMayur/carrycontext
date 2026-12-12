// @ts-check
// Spotting new chats to place. A chat is new when nothing places it in the lineage yet (or only a
// guess below the auto threshold does) and nobody decided about it. It is offered once it has
// content: a request that says what the work is (isSubstantive), or a file it touched. "hi" isn't
// enough. Resuming a chat keeps its session id, so its node, and whatever was decided, is the same.
//
// The chat's session node is recorded as a saved handoff records it (recordSessions), so a tag in
// its first messages is linked right away (`explicit`) and the node exists to place.
//
// Nothing in here may import 'vscode'.
const { isSubstantive, extractFacts, shortText } = require('../summarize');
const { sanitize } = require('../sanitize');
const { topicTags, projectPath, isTag } = require('../graph/tags');
const { recordSessions } = require('../graph/lineage');
const { currentBranch } = require('../git');
const { needsPlacement, DEFAULT_THRESHOLD } = require('./record');

/** @typedef {import('../graph/store').GraphStore} GraphStore */
/** @typedef {import('../graph/model').Node} Node */
/** @typedef {import('../../providers/types').Message} Message */
/** @typedef {import('../../providers/types').SessionRef} SessionRef */
/** @typedef {import('../../providers/types').ProviderAdapter} ProviderAdapter */
/** @typedef {import('./score').Chat} Chat */

/** The requests that describe a chat for scoring. */
const FIRST_REQUESTS = 3;
const MAX_REQUEST = 1000;
/** Recent chats looked at per assistant, as the idle save does. */
const PER_PROVIDER = 5;
/** Notifications for chats found within this long are shown together. */
const BATCH_MS = 60000;

/**
 * What a chat has said so far: its first requests that say what the work is, and the files it
 * touched (in the project). `ready` once there is either.
 * @param {Message[]} messages
 * @param {string} cwd
 */
function content(messages, cwd) {
  const requests = messages
    .filter((m) => m.role === 'user' && typeof m.text === 'string' && isSubstantive(m.text))
    .slice(0, FIRST_REQUESTS)
    .map((m) => m.text.trim().slice(0, MAX_REQUEST));
  const facts = extractFacts(messages);
  const inProject = (list) => list.map((f) => projectPath(cwd, f)).filter(Boolean);
  const edited = inProject(facts.edited);
  const files = [...new Set([...edited, ...inProject(facts.read)])];
  return { ready: requests.length > 0 || files.length > 0, requests, files, edited, read: inProject(facts.read) };
}

/**
 * The session as recordSessions takes it, from its messages alone (no handoff needed).
 * @param {string} cwd
 * @param {import('../config').Config} config
 * @param {SessionRef} ref
 * @param {Message[]} messages
 * @param {string} [fallbackBranch]  for messages that record none (Gemini)
 * @returns {import('../graph/lineage').SessionEntry}
 */
function chatEntry(cwd, config, ref, messages, fallbackBranch) {
  const c = content(messages, cwd);
  const first = c.requests[0] || messages.find((m) => m.role === 'user' && m.text?.trim())?.text || '';
  const redact = config.redact;
  // An assistant's own title (Claude's ai-title), unless it is only the first message and that was small talk.
  const named = ref.title && isSubstantive(ref.title) ? ref.title : '';
  const title = sanitize(named || shortText(first, 8), { cwd, redact }).text.replace(/\s+/g, ' ').trim().slice(0, 120);
  const branches = [...new Set(messages.map((m) => m.branch).filter(Boolean))];
  return {
    ref,
    messages,
    title,
    branches: /** @type {string[]} */ (branches.length ? branches : fallbackBranch ? [fallbackBranch] : []),
    files: c.edited,
    topics: topicTags({ edited: c.edited, read: c.read, goal: first }, { cwd, redact }),
  };
}

/**
 * A chat as the scorer sees it.
 * @param {GraphStore} graph
 * @param {Node} node
 * @param {{messages?: Message[], injected?: SessionRef['injected'], cwd?: string}} [from]
 * @returns {Chat}
 */
function chatOf(graph, node, { messages, injected, cwd } = {}) {
  const a = node.attrs;
  if (node.kind === 'external') return { id: node.id, text: [a.title, a.summary].filter(Boolean).join('\n') };
  const c = messages && cwd ? content(messages, cwd) : null;
  const touched = graph.neighbors(node.id, { types: ['touches'], direction: 'out' }).map((n) => String(n.node.attrs.path || ''));
  return {
    id: node.id,
    branch: a.branch,
    folder: a.folder,
    firstAt: a.firstAt,
    files: [...new Set([...(c?.files || []), ...touched])].filter(Boolean),
    text: c?.requests.length ? c.requests.join('\n') : String(a.title || ''),
    messages,
    injected,
  };
}

/**
 * @typedef {Object} Found
 * @property {SessionRef} ref
 * @property {Node} node
 * @property {Message[]} messages
 * @property {Chat} chat
 *
 * @typedef {Object} Scan
 * @property {Found[]} fresh                       new chats to offer a placement for
 * @property {SessionRef[]} waiting                no content yet
 * @property {{ref: SessionRef, node: Node}[]} linked   placed as they were recorded (a tag in the first messages)
 */

/**
 * Look through the newest chats of each assistant for ones to place.
 * @param {Object} opts
 * @param {string} opts.cwd
 * @param {import('../config').Config} opts.config
 * @param {GraphStore} opts.graph
 * @param {(id: string) => ProviderAdapter | undefined} opts.getProvider
 * @param {number} [opts.threshold]
 * @param {(ref: SessionRef) => boolean} [opts.skip]   e.g. chats already being asked about
 * @param {number} [opts.now]
 * @returns {Promise<Scan>}
 */
async function findNewChats({ cwd, config, graph, getProvider, threshold = DEFAULT_THRESHOLD, skip = () => false, now = Date.now() }) {
  const since = now - config.lookbackHours * 3600000;
  /** @type {Scan} */
  const scan = { fresh: [], waiting: [], linked: [] };
  let branch;
  for (const id of config.sources) {
    const adapter = getProvider(id);
    if (!adapter?.listSessions || !adapter.readSession) continue;
    let refs = [];
    try {
      refs = await adapter.listSessions(cwd, { limit: PER_PROVIDER });
    } catch {
      continue; // an assistant whose files can't be listed has nothing to offer
    }
    for (const ref of refs) {
      if (ref.updatedAt < since || skip(ref)) continue;
      const known = graph.findBySession(ref.provider, ref.id);
      // Placed, decided or dismissed: a resumed chat has the same id, so it is never new again.
      if (known && !needsPlacement(graph, known.id, { threshold })) continue;
      let messages;
      try {
        messages = await adapter.readSession(ref);
      } catch {
        continue; // half-written: next time
      }
      if (!content(messages, cwd).ready) {
        scan.waiting.push(ref);
        continue;
      }
      let node = known;
      if (!node) {
        if (branch === undefined) branch = currentBranch(cwd) || '';
        const [tag] = recordSessions(graph, { cwd, entries: [chatEntry(cwd, config, ref, messages, branch)] });
        node = /** @type {Node} */ (graph.getNode(tag));
      }
      if (!needsPlacement(graph, node.id, { threshold })) {
        scan.linked.push({ ref, node });
        continue;
      }
      scan.fresh.push({ ref, node, messages, chat: chatOf(graph, node, { messages, injected: ref.injected, cwd }) });
    }
  }
  return scan;
}

/** How far back resolveChat looks for a session id in each assistant's chats. */
const LOOKUP = 50;

/**
 * The chat a tag or session id names, or with neither, the newest chat in this folder (in an MCP
 * call, the caller's own). A chat not in the graph yet is recorded, once it has content.
 * @param {Object} opts
 * @param {string} opts.cwd
 * @param {import('../config').Config} opts.config
 * @param {GraphStore} opts.graph
 * @param {(id: string) => ProviderAdapter | undefined} opts.getProvider
 * @param {string} [opts.session]   a tag, or a session id (full or its first 8 characters)
 * @returns {Promise<{node: Node, ref?: SessionRef, messages?: Message[], chat: Chat} | {error: string}>}
 */
async function resolveChat({ cwd, config, graph, getProvider, session = '' }) {
  const wanted = String(session || '').trim();
  /** @type {Node | undefined} */
  let node;
  if (wanted && isTag(wanted)) {
    node = graph.getNode(wanted);
    if (node?.kind === 'handoff') node = node.attrs.session ? graph.getNode(node.attrs.session) : undefined;
    if (!node || (node.kind !== 'session' && node.kind !== 'external')) return { error: `${wanted} is not a chat in this project's lineage.` };
    if (node.kind === 'external') return { node, chat: chatOf(graph, node) };
  }
  // The transcript, for its first messages: by the node's id, the id given, or the newest of all.
  const lower = wanted.toLowerCase();
  const matches = (ref) => (node ? ref.provider === node.attrs.provider && ref.id === node.attrs.sessionId : !wanted || ref.id.toLowerCase() === lower || (lower.length === 8 && ref.id.toLowerCase().startsWith(lower)));
  /** @type {{adapter: ProviderAdapter, ref: SessionRef}[]} */
  const found = [];
  for (const id of node ? [node.attrs.provider] : config.sources) {
    const adapter = getProvider(id);
    if (!adapter?.listSessions || !adapter.readSession) continue;
    try {
      for (const ref of await adapter.listSessions(cwd, { limit: wanted ? LOOKUP : 1 })) if (matches(ref)) found.push({ adapter, ref });
    } catch {
      // this assistant's chats can't be listed here
    }
  }
  found.sort((a, b) => b.ref.updatedAt - a.ref.updatedAt);
  if (!node && wanted && found.length > 1 && !found.every((f) => f.ref.id === found[0].ref.id)) return { error: `"${wanted}" matches ${found.length} chats. Give the full id or the tag.` };
  const hit = found[0];
  if (!node && !hit) {
    const known = wanted ? graph.nodes({ kind: 'session' }).find((n) => String(n.attrs.sessionId || '').toLowerCase() === lower) : undefined;
    if (known) return { node: known, chat: chatOf(graph, known) };
    return { error: wanted ? `No chat "${wanted}" in this folder's Claude Code, Codex or Gemini chats.` : 'No chats in this folder yet.' };
  }
  if (!hit) return { node: /** @type {Node} */ (node), chat: chatOf(graph, /** @type {Node} */ (node)) };
  let messages;
  try {
    messages = await hit.adapter.readSession(hit.ref);
  } catch (e) {
    return { error: `That chat can't be read yet (${e.message}).` };
  }
  if (!node) node = graph.findBySession(hit.ref.provider, hit.ref.id);
  if (!node) {
    if (!content(messages, cwd).ready) return { error: 'This chat has no request yet that says what it is about. Ask again after the first real request.' };
    const [tag] = recordSessions(graph, { cwd, entries: [chatEntry(cwd, config, hit.ref, messages, currentBranch(cwd) || '')] });
    node = /** @type {Node} */ (graph.getNode(tag));
  }
  return { node, ref: hit.ref, messages, chat: chatOf(graph, node, { messages, injected: hit.ref.injected, cwd }) };
}

/**
 * Collects chats found within `windowMs` of the first one and hands them over together, so ten new
 * chats make one notification. A chat already in the batch isn't added twice.
 * @template {{id: string}} T
 */
class Batcher {
  /**
   * @param {{onFlush: (items: T[]) => void, windowMs?: number, schedule?: (fn: () => void, ms: number) => any, cancel?: (timer: any) => void}} opts
   */
  constructor({ onFlush, windowMs = BATCH_MS, schedule = setTimeout, cancel = clearTimeout }) {
    this.onFlush = onFlush;
    this.windowMs = windowMs;
    this.schedule = schedule;
    this.cancel = cancel;
    /** @type {T[]} */
    this.items = [];
    this.timer = null;
  }

  /** @param {T} item @returns {boolean} whether it was added */
  add(item) {
    if (this.items.some((i) => i.id === item.id)) return false;
    this.items.push(item);
    if (!this.timer) this.timer = this.schedule(() => this.flush(), this.windowMs);
    return true;
  }

  /** Hand over what is waiting now. */
  flush() {
    if (this.timer) this.cancel(this.timer);
    this.timer = null;
    const items = this.items;
    this.items = [];
    if (items.length) this.onFlush(items);
  }

  dispose() {
    if (this.timer) this.cancel(this.timer);
    this.timer = null;
    this.items = [];
  }
}

module.exports = { FIRST_REQUESTS, PER_PROVIDER, BATCH_MS, content, chatEntry, chatOf, findNewChats, resolveChat, Batcher };
