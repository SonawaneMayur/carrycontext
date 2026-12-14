// @ts-check
// The lineage page's data and message handling, without VS Code: what to draw for a graph, which
// handoff a node has, and what each message from the page (select, expand, focus, mode, open,
// resume, copy, refresh, ready) does. The VS Code panel (src/lineageView.js) and the Antigravity
// dashboard's app tools (src/mcp/tools/appLineage.js) both run it, so they behave the same. The
// page itself is one script for both: src/mcp/ui/views/lineage-graph.js.
//
// Nothing in here may import 'vscode'.
const path = require('path');
const { isTag } = require('./tags');
const { layout, fullSubgraph, focusSubgraph, FOCUS_DEPTH } = require('./layout');
const { storeDir } = require('../config');
const { findHandoff } = require('../pack');

/**
 * @typedef {import('./store').GraphStore} GraphStore
 * @typedef {import('./model').Node} Node
 */

/** What the page shows for a node, kept short because every node of a big graph is sent. */
function info(/** @type {Node} */ n) {
  const a = n.attrs;
  const title =
    n.kind === 'task' ? [a.taskId, a.title].filter(Boolean).join(' ') || n.id : n.kind === 'session' ? a.title || `Session ${String(a.sessionId || n.id).slice(0, 8)}` : a.title || a.name || a.planId || n.id;
  return {
    k: n.kind,
    t: String(title),
    tag: n.id,
    p: a.provider || '',
    b: a.branch || '',
    at: a.lastAt || a.firstAt || a.created || '',
    tp: Array.isArray(a.topics) ? a.topics : [],
    s: a.status || '',
    x: n.tombstone ? 1 : 0,
  };
}

/** The most recently active session, or the newest plan: what to show when nothing was asked for. */
function defaultFocus(/** @type {GraphStore} */ graph) {
  const at = (/** @type {Node} */ n) => n.attrs.lastAt || n.attrs.created || n.updated || '';
  for (const kind of /** @type {const} */ (['session', 'plan'])) {
    const newest = graph.nodes({ kind }).sort((a, b) => at(b).localeCompare(at(a)))[0];
    if (newest) return newest.id;
  }
  return '';
}

/** The graph a tag names: a handoff stands for the session it was made from; anything that isn't lineage is nothing. */
function resolveFocus(/** @type {GraphStore} */ graph, /** @type {string} */ tag) {
  let node = graph.getNode(tag);
  if (node?.kind === 'handoff') node = node.attrs.session ? graph.getNode(node.attrs.session) : undefined;
  return node && ['session', 'task', 'plan', 'thread', 'external'].includes(node.kind) ? node.id : '';
}

/**
 * The page's data: the nodes shown, their rows and lanes, and the edge paths.
 * @param {GraphStore} graph
 * @param {{mode: 'focus' | 'all', focus: string, expanded?: Iterable<string>}} opts
 */
function buildGraphData(graph, { mode, focus, expanded = [] }) {
  const sub = mode === 'focus' && focus ? focusSubgraph(graph, focus, { expanded }) : null;
  const { nodes, edges, stubs } = sub || fullSubgraph(graph);
  const shown = mode === 'focus' && focus && sub ? 'focus' : 'all';
  const laid = layout(nodes, edges, { unplaced: graph.unplaced().map((n) => n.id) });
  /** @type {Record<string, any>} */
  const out = {};
  for (const n of nodes) {
    out[n.id] = n.kind === 'stub' ? { k: 'stub', t: `+${n.attrs?.count} ${n.attrs?.direction}`, tag: '', n: n.attrs?.count, d: n.attrs?.direction } : info(/** @type {Node} */ (n));
  }
  const real = Object.values(out).filter((i) => i.k !== 'stub');
  const uniq = (/** @type {string[]} */ list) => [...new Set(list.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const rowOf = new Map(laid.rows.map((r) => [r.id, r]));
  return {
    shown,
    stubs,
    data: {
      type: 'graph',
      mode: shown,
      focus: shown === 'focus' ? focus : '',
      depth: FOCUS_DEPTH,
      nodes: out,
      rows: laid.rows.map((r) => (r.unplaced ? [r.id, r.lane, 1] : [r.id, r.lane])),
      lanes: laid.lanes.map((l) => ({ key: l.key, label: l.label, index: l.index, kind: l.kind })),
      edges: laid.edges.map((e) => ({ c: e.child, p: e.parent, k: e.kind, b: e.back ? 1 : 0, pts: e.points, top: e.top, bottom: e.bottom, lane: rowOf.get(e.child)?.lane ?? 0 })),
      width: laid.width,
      filters: {
        branches: uniq(real.map((i) => i.b)),
        providers: uniq(real.map((i) => i.p)),
        kinds: uniq(real.map((i) => i.k)),
        topics: uniq(real.flatMap((i) => i.tp)),
      },
      empty: nodes.length ? '' : 'No lineage recorded yet. Save a handoff (CarryContext: Compact All) and its sessions appear here.',
    },
  };
}

/**
 * The newest saved handoff of a session that still exists, in whatever form it is stored: a plain
 * file, a compressed one or an archive address (see pack.js). Handoffs whose versions were pruned
 * stay in the graph, so a missing one is reported, not an error. It is resolved under the store's
 * handoffs folder and never outside it.
 * @param {GraphStore} graph
 * @param {string} cwd
 * @param {string} id
 * @returns {{file: string, missing: boolean}}
 */
function handoffFor(graph, cwd, id) {
  const root = path.resolve(storeDir(cwd));
  // A session's handoff node lists its versions (newest first); its `file` is the latest. Every
  // version of every handoff node made from the session is a candidate, the newest first.
  const found = graph
    .neighbors(id, { types: ['handoff_of'], direction: 'in' })
    .map((n) => n.node)
    .filter((n) => n.kind === 'handoff')
    .flatMap((n) => [...(Array.isArray(n.attrs.versions) ? n.attrs.versions : []), { file: n.attrs.file, at: n.attrs.at }])
    .filter((v) => v && typeof v.file === 'string')
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const tried = new Set();
  for (const v of found) {
    if (tried.has(v.file)) continue;
    tried.add(v.file);
    const file = findHandoff(root, v.file);
    if (file) return { file, missing: false };
  }
  return { file: '', missing: found.length > 0 };
}


/**
 * What the page asked for and what it shows now: the scope, the focused node, the stubs it opened,
 * and the node keys on the page (the only keys a message may name). handle() answers one message
 * with the messages to send back and, when the host has to do something (open a file, copy, resume),
 * an action. The VS Code panel keeps one of these for its lifetime; the dashboard makes a fresh one
 * for each call from the state the page sends back.
 */
class LineageModel {
  /** @param {{mode?: string, focus?: string, expanded?: Iterable<string>}} [init] */
  constructor({ mode = 'focus', focus = '', expanded = [] } = {}) {
    /** @type {'focus' | 'all'} */
    this.mode = mode === 'all' ? 'all' : 'focus';
    this.focus = focus;
    /** @type {Set<string>} the stubs the user opened, in order */
    this.expanded = new Set(expanded);
    /** @type {Set<string>} */
    this.shown = new Set();
    /** @type {Map<string, import('./layout').Stub>} */
    this.stubs = new Map();
    /** The page has loaded and asked for its data. */
    this.ready = false;
  }

  /** The page is gone: forget what it was shown. */
  reset() {
    this.ready = false;
    this.shown = new Set();
    this.stubs = new Map();
  }

  /**
   * Choose a node to show in Focus mode. A tag that names nothing in the graph is ignored.
   * @param {GraphStore} graph
   * @param {string} tag
   */
  show(graph, tag) {
    if (typeof tag !== 'string' || !isTag(tag)) return;
    const id = resolveFocus(graph, tag);
    if (!id) return;
    this.focus = id;
    this.mode = 'focus';
    this.expanded.clear();
  }

  /**
   * The data message for the page.
   * @param {GraphStore} graph
   */
  push(graph) {
    if (!this.focus || !graph.getNode(this.focus)) this.focus = defaultFocus(graph);
    const { data, stubs } = buildGraphData(graph, { mode: this.mode, focus: this.focus, expanded: this.expanded });
    this.stubs = new Map(stubs.map((s) => [s.id, s]));
    this.shown = new Set(Object.keys(data.nodes).filter((id) => !this.stubs.has(id)));
    return data;
  }

  /**
   * The messages that send the page its data: one graph, or an error saying why not. Never throws.
   * @param {{cwd: string | undefined, graph: () => GraphStore, log?: (line: string) => void}} host
   */
  pushPosts(host) {
    try {
      if (!host.cwd) return [{ type: 'error', text: 'Open a folder to see its lineage.' }];
      return [this.push(host.graph())];
    } catch (e) {
      host.log?.(`[error] lineage: ${e.stack || e.message}`);
      return [{ type: 'error', text: e.message }];
    }
  }

  /**
   * Answer one message from the page.
   * @param {any} m
   * @param {Object} host
   * @param {string | undefined} host.cwd
   * @param {() => GraphStore} host.graph
   * @param {boolean} [host.canResumeAny]   the host can resume sessions at all
   * @param {() => boolean | Promise<boolean>} [host.canResume]
   * @param {(line: string) => void} [host.log]
   * @returns {Promise<{posts: any[], action: null | {type: 'copy', key: string} | {type: 'open', file: string} | {type: 'resume', key: string}}>}
   */
  async handle(m, host) {
    /** @type {any[]} */
    const posts = [];
    const done = (/** @type {any} */ action = null) => ({ posts, action });
    const push = () => {
      posts.push(...this.pushPosts(host));
      return done();
    };
    if (!m || typeof m.type !== 'string') return done();
    if (m.type === 'ready' || m.type === 'refresh') {
      if (m.type === 'ready') {
        this.ready = true;
        // The page remembers its last scope across reloads, unless a node was just asked for.
        if ((m.mode === 'focus' || m.mode === 'all') && !this.focus) this.mode = m.mode;
      }
      return push();
    }
    if (m.type === 'mode') {
      if (m.mode !== 'focus' && m.mode !== 'all') return done();
      this.mode = m.mode;
      return push();
    }
    const key = typeof m.key === 'string' ? m.key : '';
    const stub = this.stubs.get(key);
    if (stub && m.type === 'expand') {
      this.expanded.add(stub.key);
      return push();
    }
    if (!this.shown.has(key)) return done(); // only keys the page was given
    const cwd = host.cwd;
    if (!cwd) return done();
    const graph = host.graph();
    if (m.type === 'focus') {
      this.focus = key;
      this.mode = 'focus';
      this.expanded.clear();
      return push();
    }
    if (m.type === 'copy') return done({ type: 'copy', key });
    if (m.type === 'open') {
      const { file, missing } = handoffFor(graph, cwd, key);
      if (file) return done({ type: 'open', file });
      posts.push({ type: 'error', text: missing ? 'That handoff file is no longer saved.' : 'No handoff was saved for this one.' });
      return done();
    }
    if (m.type === 'resume' || m.type === 'select') {
      const resumable = graph.getNode(key)?.kind === 'session' && Boolean(host.canResumeAny) && Boolean(await host.canResume?.());
      if (m.type === 'resume') return resumable ? done({ type: 'resume', key }) : done();
      const { file, missing } = handoffFor(graph, cwd, key);
      posts.push({ type: 'detail', key, hasHandoff: Boolean(file), missing, canResume: resumable });
    }
    return done();
  }
}

module.exports = { info, buildGraphData, handoffFor, resolveFocus, defaultFocus, LineageModel };
