// @ts-check
// The lineage panel: a git-graph of sessions, tasks and plans, as a locked-down webview. Its
// Content Security Policy allows no network, no remote content and only its own nonce'd script and
// style. Chat-derived text (titles, branches, topics) is rendered with textContent, never as HTML.
// The page only sends back node keys (tags) and its own scope; files and commands are decided
// here, from the graph, so a message can't name one. No 'vscode' import, so all of it, but the page
// itself, can be tested without VS Code (the page script is exercised in a real browser by hand).
const crypto = require('crypto');
const path = require('path');
const { openGraph } = require('./core/graph/store');
const { lineageOf } = require('./core/graph/lineage');
const { isTag } = require('./core/graph/tags');
const { layout, fullSubgraph, focusSubgraph, FOCUS_DEPTH } = require('./core/graph/layout');
const { storeDir } = require('./core/config');
const { findHandoff } = require('./core/pack');

/**
 * @typedef {import('./core/graph/store').GraphStore} GraphStore
 * @typedef {import('./core/graph/model').Node} Node
 * @typedef {Object} LineageDeps
 * @property {() => string | undefined} cwd
 * @property {(file: string) => any} openFile
 * @property {(tag: string) => any} [resume]       carrycontext.resumeSession, when it exists (T2)
 * @property {() => boolean | Promise<boolean>} [canResume]
 * @property {(text: string) => any} copy
 * @property {(cwd: string) => GraphStore} [graph]  the graph to read (default: the project's)
 * @property {(line: string) => void} [log]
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

/**
 * Whether a node passes the page's filters: kind, provider, branch and topic must equal, and the
 * text must be in the tag or title. This function's source is copied into the page, so it uses
 * nothing from this file.
 * @param {{k: string, t: string, tag: string, p: string, b: string, tp: string[]}} i
 * @param {{kind: string, provider: string, branch: string, topic: string, text: string}} f
 */
function matchesFilter(i, f) {
  if (i.k === 'stub') return true;
  if (f.kind && i.k !== f.kind) return false;
  if (f.provider && i.p !== f.provider) return false;
  if (f.branch && i.b !== f.branch) return false;
  if (f.topic && !(i.tp || []).includes(f.topic)) return false;
  if (f.text) {
    const q = f.text.toLowerCase();
    if (!String(i.tag).toLowerCase().includes(q) && !String(i.t).toLowerCase().includes(q)) return false;
  }
  return true;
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
 * What a session's sidebar rows show: the session it continues, the ones that continue it, its
 * task and a few related sessions. Each is a plain object, so the sidebar needs no graph code.
 * @param {GraphStore} graph
 * @param {string} id   the session's tag
 */
function sessionLinks(graph, id) {
  const brief = (/** @type {Node} */ n) => ({ tag: n.id, title: String(info(n).t), provider: String(n.attrs.provider || ''), branch: String(n.attrs.branch || ''), at: String(n.attrs.lastAt || n.attrs.created || '') });
  const { parent, task, plan, related } = lineageOf(graph, id);
  const children = graph
    .neighbors(id, { types: ['continues', 'forks'], direction: 'in' })
    .filter((n) => n.node.kind === 'session')
    .sort((a, b) => String(b.node.attrs.lastAt || '').localeCompare(String(a.node.attrs.lastAt || '')))
    .map((n) => brief(n.node));
  return {
    parent: parent ? { ...brief(parent.node), fork: parent.edge.type === 'forks' } : null,
    children,
    task: task ? { ...brief(task), title: String(task.attrs.title || ''), taskId: String(task.attrs.taskId || ''), plan: plan ? String(plan.attrs.title || plan.id) : '' } : null,
    related: related.map((r) => ({ ...brief(r.node), reasons: r.reasons })),
  };
}

class LineageView {
  /** @param {LineageDeps} deps */
  constructor(deps) {
    this.deps = deps;
    /** @type {any} */
    this.webview = null;
    /** @type {'focus' | 'all'} */
    this.mode = 'focus';
    this.focus = '';
    /** @type {Set<string>} the stubs the user opened, in order */
    this.expanded = new Set();
    /** @type {Set<string>} the node keys on the page now: the only keys a message may name */
    this.shown = new Set();
    /** @type {Map<string, import('./core/graph/layout').Stub>} */
    this.stubs = new Map();
    /** The page has loaded and asked for its data. */
    this.ready = false;
  }

  /** Attach to a webview (a panel's, or any object shaped like one). */
  attach(webview) {
    this.webview = webview;
    webview.options = { enableScripts: true, localResourceRoots: [] };
    webview.html = renderHtml(crypto.randomBytes(16).toString('base64'));
    webview.onDidReceiveMessage((/** @type {any} */ m) => this.onMessage(m));
  }

  /** The panel was closed. */
  detach() {
    this.webview = null;
    this.ready = false;
    this.shown = new Set();
    this.stubs = new Map();
  }

  post(message) {
    this.webview?.postMessage(message);
  }

  /**
   * Show a node in Focus mode. A tag that names nothing in the graph is ignored. Before the page
   * has loaded this only chooses the node: the page asks for its data when it is ready.
   */
  show(tag) {
    const cwd = this.deps.cwd();
    if (typeof tag === 'string' && cwd && isTag(tag)) {
      try {
        const id = resolveFocus(this.graph(cwd), tag);
        if (id) {
          this.focus = id;
          this.mode = 'focus';
          this.expanded.clear();
        }
      } catch (e) {
        this.deps.log?.(`[error] lineage: ${e.stack || e.message}`);
      }
    }
    if (this.ready) this.push();
  }

  graph(cwd) {
    return (this.deps.graph || openGraph)(cwd);
  }

  /** Read the graph and send the page what to draw. */
  push() {
    try {
      const cwd = this.deps.cwd();
      if (!cwd) return this.post({ type: 'error', text: 'Open a folder to see its lineage.' });
      const graph = this.graph(cwd);
      if (!this.focus || !graph.getNode(this.focus)) this.focus = defaultFocus(graph);
      const { data, shown, stubs } = buildGraphData(graph, { mode: this.mode, focus: this.focus, expanded: this.expanded });
      this.stubs = new Map(stubs.map((s) => [s.id, s]));
      this.shown = new Set(Object.keys(data.nodes).filter((id) => !this.stubs.has(id)));
      this.post(data);
    } catch (e) {
      this.deps.log?.(`[error] lineage: ${e.stack || e.message}`);
      this.post({ type: 'error', text: e.message });
    }
  }

  /** @param {any} m */
  async onMessage(m) {
    try {
      if (!m || typeof m.type !== 'string') return;
      if (m.type === 'ready' || m.type === 'refresh') {
        if (m.type === 'ready') {
          this.ready = true;
          // The page remembers its last scope across reloads, unless a node was just asked for.
          if ((m.mode === 'focus' || m.mode === 'all') && !this.focus) this.mode = m.mode;
        }
        return this.push();
      }
      if (m.type === 'mode') {
        if (m.mode !== 'focus' && m.mode !== 'all') return;
        this.mode = m.mode;
        return this.push();
      }
      const key = typeof m.key === 'string' ? m.key : '';
      const stub = this.stubs.get(key);
      if (stub && m.type === 'expand') {
        this.expanded.add(stub.key);
        return this.push();
      }
      if (!this.shown.has(key)) return; // only keys the page was given
      const cwd = this.deps.cwd();
      if (!cwd) return;
      const graph = this.graph(cwd);
      if (m.type === 'focus') {
        this.focus = key;
        this.mode = 'focus';
        this.expanded.clear();
        return this.push();
      }
      if (m.type === 'copy') return await this.deps.copy(key);
      if (m.type === 'open') {
        const { file, missing } = handoffFor(graph, cwd, key);
        if (file) return await this.deps.openFile(file);
        return this.post({ type: 'error', text: missing ? 'That handoff file is no longer saved.' : 'No handoff was saved for this one.' });
      }
      if (m.type === 'resume' || m.type === 'select') {
        const resumable = graph.getNode(key)?.kind === 'session' && Boolean(this.deps.resume) && Boolean(await this.deps.canResume?.());
        if (m.type === 'resume') return resumable ? await this.deps.resume?.(key) : undefined;
        const { file, missing } = handoffFor(graph, cwd, key);
        this.post({ type: 'detail', key, hasHandoff: Boolean(file), missing, canResume: resumable });
      }
    } catch (e) {
      this.deps.log?.(`[error] lineage: ${e.stack || e.message}`);
      this.post({ type: 'error', text: e.message });
    }
  }
}

function renderHtml(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
  html, body { height: 100%; }
  body { margin: 0; padding: 0; display: flex; flex-direction: column; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  .bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border, transparent); }
  select, input, button { font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, transparent)); border-radius: 2px; padding: 2px 6px; }
  input { min-width: 12em; }
  button { cursor: pointer; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: none; padding: 3px 10px; }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button[aria-pressed="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:disabled { opacity: 0.5; cursor: default; }
  select:focus, input:focus, button:focus-visible, #scroller:focus-visible, tr:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .seg { display: inline-flex; gap: 1px; }
  .legend { display: flex; flex-wrap: wrap; gap: 10px; padding: 4px 10px; color: var(--vscode-descriptionForeground); font-size: 0.9em; }
  .swatch { display: inline-block; width: 9px; height: 9px; margin-right: 4px; border-radius: 50%; background: var(--c); }
  #status { padding: 2px 10px; color: var(--vscode-descriptionForeground); font-size: 0.92em; min-height: 1.2em; }
  #status.error { color: var(--vscode-errorForeground); }
  #scroller { flex: 1; min-height: 120px; overflow-y: auto; overflow-x: hidden; position: relative; }
  #spacer { position: relative; }
  #chart { position: sticky; top: 0; display: block; }
  #list { flex: 1; min-height: 120px; overflow: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { padding: 3px 8px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--vscode-panel-border, transparent); }
  th { position: sticky; top: 0; background: var(--vscode-editor-background); color: var(--vscode-descriptionForeground); font-weight: 600; }
  tr[aria-selected="true"] { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  tbody tr { cursor: pointer; }
  tbody tr:hover:not([aria-selected="true"]) { background: var(--vscode-list-hoverBackground); }
  #detail { padding: 6px 10px; border-top: 1px solid var(--vscode-panel-border, transparent); min-height: 3.2em; }
  #detail .head { font-weight: 600; overflow-wrap: anywhere; }
  #detail .meta { color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
  #detail .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
  #tip { position: fixed; z-index: 5; max-width: 34em; padding: 4px 8px; white-space: pre-line; overflow-wrap: anywhere; pointer-events: none; color: var(--vscode-editorHoverWidget-foreground); background: var(--vscode-editorHoverWidget-background); border: 1px solid var(--vscode-editorHoverWidget-border, var(--vscode-panel-border, transparent)); }
  [hidden] { display: none !important; }
  .p-claude { --c: var(--vscode-charts-orange); }
  .p-codex { --c: var(--vscode-charts-green); }
  .p-gemini { --c: var(--vscode-charts-blue); }
  .p-antigravity { --c: var(--vscode-charts-yellow); }
  .p-other { --c: var(--vscode-charts-purple); }
  .p-none { --c: var(--vscode-charts-foreground, var(--vscode-foreground)); }
  .l0 { --l: var(--vscode-charts-blue); } .l1 { --l: var(--vscode-charts-green); } .l2 { --l: var(--vscode-charts-orange); }
  .l3 { --l: var(--vscode-charts-purple); } .l4 { --l: var(--vscode-charts-red); } .l5 { --l: var(--vscode-charts-yellow); }
  .edge { fill: none; stroke: var(--l); stroke-width: 2; }
  .edge.k-part_of { stroke-dasharray: 2 3; }
  .edge.back { stroke-dasharray: 6 4; stroke: var(--vscode-editorWarning-foreground, var(--vscode-errorForeground)); }
  .dot { fill: var(--c); stroke: var(--vscode-editor-background); stroke-width: 1.5; }
  .unplaced .dot { fill: none; stroke: var(--c); stroke-dasharray: 2 2; }
  .stub .dot { fill: var(--vscode-editor-background); stroke: var(--vscode-descriptionForeground); stroke-dasharray: 3 2; }
  .node { cursor: pointer; }
  .node.dim { opacity: 0.25; }
  .node.gone .t-title { text-decoration: line-through; }
  .sel-bg { fill: var(--vscode-list-activeSelectionBackground); opacity: 0.55; }
  .focus-ring { fill: none; stroke: var(--vscode-focusBorder); stroke-width: 2; }
  .t-tag { fill: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); font-size: 0.9em; }
  .t-title { fill: var(--vscode-foreground); }
  .t-meta, .t-lane { fill: var(--vscode-descriptionForeground); font-size: 0.9em; }
  .divider { stroke: var(--vscode-panel-border, var(--vscode-descriptionForeground)); stroke-dasharray: 4 3; }
</style>
</head>
<body>
<div class="bar" role="toolbar" aria-label="Lineage filters">
  <span class="seg" role="group" aria-label="Scope">
    <button id="m-focus" type="button" aria-pressed="true" title="The selected node with two steps of ancestors and descendants">Focus</button>
    <button id="m-all" type="button" aria-pressed="false" title="Every session, task and plan">All</button>
  </span>
  <select id="f-branch" aria-label="Branch"></select>
  <select id="f-provider" aria-label="Provider"></select>
  <select id="f-kind" aria-label="Kind"></select>
  <select id="f-topic" aria-label="Topic"></select>
  <input id="f-text" type="search" maxlength="100" placeholder="Tag or title" aria-label="Find a tag or title">
  <button id="v-list" type="button" aria-pressed="false" title="The same data as a table">List</button>
  <button id="refresh" type="button" title="Read the graph again">Refresh</button>
</div>
<div id="legend" class="legend" aria-hidden="true"></div>
<div id="status" role="status"></div>
<div id="scroller" role="listbox" tabindex="0" aria-label="Lineage graph. Up and down move between nodes, left and right follow a line to its parent or child, Enter opens the handoff.">
  <div id="spacer"><svg id="chart" role="presentation"></svg></div>
</div>
<div id="list" hidden>
  <table aria-label="Lineage as a table">
    <thead><tr><th scope="col">Tag</th><th scope="col">Title</th><th scope="col">Kind</th><th scope="col">Provider</th><th scope="col">Branch</th><th scope="col">When</th><th scope="col">Topics</th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
</div>
<div id="detail" aria-live="polite"></div>
<div id="tip" role="tooltip" hidden></div>
<script nonce="${nonce}">
(() => {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const chart = $('chart'), scroller = $('scroller'), spacer = $('spacer'), listBox = $('list'), tbody = $('rows');
  const detailBox = $('detail'), tip = $('tip'), statusBox = $('status');
  const NS = chart.namespaceURI;
  const ROW_H = 28, LANE_W = 14, PAD = 16, BUFFER = 6, BUCKET = 64, MAX_LIST = 2000;
  const PROVIDERS = { claude: 'p-claude', codex: 'p-codex', gemini: 'p-gemini', antigravity: 'p-antigravity' };
  const saved = vscode.getState() || {};
  const filter = { branch: '', provider: '', kind: '', topic: '', text: '' };
  const selects = { branch: $('f-branch'), provider: $('f-provider'), kind: $('f-kind'), topic: $('f-topic') };
  const ALL = { branch: 'All branches', provider: 'All providers', kind: 'All kinds', topic: 'All topics' };
  let data = null, rowOf = new Map(), parents = new Map(), kids = new Map(), buckets = [];
  let selected = '', detail = null, listMode = Boolean(saved.list), mode = saved.mode === 'all' ? 'all' : 'focus';
  let labelX = 0, firstLoose = -1;

  ${matchesFilter.toString()}

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const svgEl = (name, attrs, cls) => {
    const e = document.createElementNS(NS, name);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (cls) e.setAttribute('class', cls);
    return e;
  };
  const clip = (s, n) => (s.length > n ? s.slice(0, Math.max(1, n - 1)) + '…' : s);
  const when = (at) => {
    if (at.length === 10 && at[4] === '-') { const day = new Date(at + 'T12:00:00'); return isNaN(day) ? at : day.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
    const d = new Date(at);
    return at && !isNaN(d) ? d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  };
  const providerClass = (i) => (i.p ? PROVIDERS[i.p] || 'p-other' : 'p-none');
  const setStatus = (text, error) => { statusBox.textContent = text || ''; statusBox.classList.toggle('error', Boolean(error)); };
  const x = (col) => PAD + col * LANE_W;
  // The unplaced rows start one row lower, which leaves room for their caption.
  const top = (row) => row * ROW_H + (firstLoose >= 0 && row >= firstLoose ? ROW_H : 0);
  const y = (row) => top(row) + ROW_H / 2 - scroller.scrollTop;
  const filtering = () => Boolean(filter.branch || filter.provider || filter.kind || filter.topic || filter.text);
  const passes = (id) => matchesFilter(data.nodes[id], filter);
  const save = () => vscode.setState({ mode, list: listMode });

  function metaOf(i) {
    return [i.p, i.b, when(i.at)].filter(Boolean).join(' · ');
  }

  function tipText(i) {
    if (i.k === 'stub') return i.n + ' more ' + i.d + ' (click to show)';
    return [i.t, i.tag + ' · ' + i.k, i.p && 'Provider: ' + i.p, i.b && 'Branch: ' + i.b, i.at && 'When: ' + when(i.at), i.tp.length && 'Topics: ' + i.tp.join(' '), i.s && 'Status: ' + i.s, i.x ? 'Removed from the graph' : ''].filter(Boolean).join('\\n');
  }

  // ── drawing: only the rows in view, so thousands of nodes stay smooth ──────────────────────

  function shape(i, cx, cy) {
    const cls = 'dot ' + providerClass(i);
    if (i.k === 'task') return svgEl('rect', { x: cx - 4.5, y: cy - 4.5, width: 9, height: 9, rx: 1 }, cls);
    if (i.k === 'plan') return svgEl('polygon', { points: [cx, cy - 7, cx + 7, cy, cx, cy + 7, cx - 7, cy].join(' ') }, cls);
    if (i.k === 'external') return svgEl('polygon', { points: [cx, cy - 6, cx + 6, cy + 5, cx - 6, cy + 5].join(' ') }, cls);
    if (i.k === 'thread') return svgEl('polygon', { points: [cx - 3, cy - 5, cx + 3, cy - 5, cx + 6, cy, cx + 3, cy + 5, cx - 3, cy + 5, cx - 6, cy].join(' ') }, cls);
    return svgEl('circle', { cx, cy, r: i.k === 'stub' ? 6 : 5 }, cls);
  }

  function edgePath(e) {
    const p = e.pts.map((q) => [x(q[0]), y(q[1])]);
    let d = 'M' + p[0][0] + ' ' + p[0][1];
    if (p.length === 3) {
      d += ' L' + p[1][0] + ' ' + p[1][1] + ' C' + p[1][0] + ' ' + (p[1][1] + ROW_H / 2) + ' ' + p[2][0] + ' ' + (p[2][1] - ROW_H / 2) + ' ' + p[2][0] + ' ' + p[2][1];
    } else if (p[0][0] !== p[1][0]) {
      const dy = (p[1][1] - p[0][1]) / 2;
      d += ' C' + p[0][0] + ' ' + (p[0][1] + dy) + ' ' + p[1][0] + ' ' + (p[1][1] - dy) + ' ' + p[1][0] + ' ' + p[1][1];
    } else d += ' L' + p[1][0] + ' ' + p[1][1];
    return svgEl('path', { d }, 'edge k-' + e.k + ' l' + (e.lane % 6) + (e.b ? ' back' : ''));
  }

  function rowGroup(r, width) {
    const [id, lane, unplaced] = data.rows[r];
    const i = data.nodes[id];
    const cx = x(lane), cy = y(r);
    const g = svgEl('g', { 'data-id': id, id: 'n-' + id, role: 'option', 'aria-selected': id === selected ? 'true' : 'false', 'aria-label': i.k === 'stub' ? tipText(i) : i.t + ', ' + i.k + (i.p ? ', ' + i.p : '') + (i.b ? ', ' + i.b : '') }, 'node' + (unplaced ? ' unplaced' : '') + (i.k === 'stub' ? ' stub' : '') + (filtering() && !passes(id) ? ' dim' : '') + (i.x ? ' gone' : ''));
    if (id === selected) g.append(svgEl('rect', { x: 0, y: cy - ROW_H / 2, width, height: ROW_H }, 'sel-bg'));
    if (id === data.focus) g.append(svgEl('circle', { cx, cy, r: 9 }, 'focus-ring'));
    g.append(shape(i, cx, cy));
    const room = Math.max(10, Math.floor((width - labelX - PAD) / 6.6));
    if (i.k === 'stub') {
      const t = svgEl('text', { x: labelX, y: cy + 4 }, 't-title');
      t.textContent = clip(i.t + ' (click to show)', room);
      g.append(t);
      return g;
    }
    const meta = clip(metaOf(i), Math.floor(room * 0.4));
    const tag = svgEl('text', { x: labelX, y: cy + 4 }, 't-tag');
    tag.textContent = i.tag;
    const title = svgEl('text', { x: labelX + 70, y: cy + 4 }, 't-title');
    title.textContent = clip(i.t, room - 10 - meta.length);
    const m = svgEl('text', { x: width - PAD, y: cy + 4, 'text-anchor': 'end' }, 't-meta');
    m.textContent = meta;
    g.append(tag, title, m);
    return g;
  }

  function draw() {
    if (!data || listMode) return;
    const w = Math.max(200, scroller.clientWidth), h = Math.max(100, scroller.clientHeight);
    chart.setAttribute('width', w);
    chart.setAttribute('height', h);
    const first = Math.max(0, Math.floor(scroller.scrollTop / ROW_H) - BUFFER);
    const last = Math.min(data.rows.length - 1, Math.ceil((scroller.scrollTop + h) / ROW_H) + BUFFER);
    const frag = document.createDocumentFragment();
    const done = new Set();
    for (let b = Math.floor(first / BUCKET); b <= Math.floor(last / BUCKET); b++) {
      for (const n of buckets[b] || []) {
        if (done.has(n)) continue;
        done.add(n);
        const e = data.edges[n];
        if (e.bottom >= first && e.top <= last) frag.append(edgePath(e));
      }
    }
    if (firstLoose >= first && firstLoose <= last) {
      const gap = y(firstLoose) - ROW_H / 2 - ROW_H; // the empty row above the first unplaced one
      frag.append(svgEl('line', { x1: PAD, x2: w - PAD, y1: gap + 6, y2: gap + 6 }, 'divider'));
      const cap = svgEl('text', { x: PAD, y: gap + ROW_H - 6 }, 't-lane');
      cap.textContent = 'Unplaced: sessions not placed in any lineage yet';
      frag.append(cap);
    }
    for (let r = first; r <= last; r++) frag.append(rowGroup(r, w));
    chart.replaceChildren(frag);
    if (selected) scroller.setAttribute('aria-activedescendant', 'n-' + selected);
  }

  let queued = false;
  const redraw = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; draw(); }); } };

  // ── data ────────────────────────────────────────────────────────────────────────────────────

  function fillSelect(name, values) {
    const sel = selects[name];
    sel.replaceChildren(new Option(ALL[name], ''), ...values.map((v) => new Option(v, v)));
    if (!values.includes(filter[name])) filter[name] = '';
    sel.value = filter[name];
  }

  function setData(m) {
    data = m;
    mode = m.mode;
    rowOf = new Map(m.rows.map((r, n) => [r[0], n]));
    parents = new Map();
    kids = new Map();
    buckets = [];
    m.edges.forEach((e, n) => {
      if (!parents.has(e.c)) parents.set(e.c, []);
      parents.get(e.c).push(e.p);
      if (!kids.has(e.p)) kids.set(e.p, []);
      kids.get(e.p).push(e.c);
      for (let b = Math.floor(e.top / BUCKET); b <= Math.floor(e.bottom / BUCKET); b++) (buckets[b] = buckets[b] || []).push(n);
    });
    labelX = PAD + Math.max(1, m.width) * LANE_W + 12;
    firstLoose = m.rows.findIndex((r) => r[2]);
    spacer.style.height = m.rows.length * ROW_H + (firstLoose >= 0 ? ROW_H : 0) + ROW_H + 'px';
    for (const [name, key] of [['branch', 'branches'], ['provider', 'providers'], ['kind', 'kinds'], ['topic', 'topics']]) fillSelect(name, m.filters[key]);
    const legend = $('legend');
    legend.replaceChildren(...m.filters.providers.map((p) => { const s = el('span'); const dot = el('span', 'swatch ' + (PROVIDERS[p] || 'p-other')); s.append(dot, document.createTextNode(p)); return s; }));
    $('m-focus').setAttribute('aria-pressed', String(mode === 'focus'));
    $('m-all').setAttribute('aria-pressed', String(mode === 'all'));
    if (!rowOf.has(selected)) selected = rowOf.has(m.focus) ? m.focus : m.rows.length ? m.rows[0][0] : '';
    setStatus(m.empty || summary());
    render();
    if (selected) { showDetail(); reveal(selected); }
    save();
  }

  function summary() {
    const count = data.rows.length - Object.values(data.nodes).filter((n) => n.k === 'stub').length;
    const match = filtering() ? ' · ' + data.rows.filter((r) => passes(r[0]) && data.nodes[r[0]].k !== 'stub').length + ' match' : '';
    const scope = data.mode === 'focus' ? 'Focus: ' + (data.nodes[data.focus] ? data.nodes[data.focus].tag : '') + ', ' + data.depth + ' steps each way' : 'All';
    return scope + ' · ' + count + ' node' + (count === 1 ? '' : 's') + match;
  }

  function render() {
    if (!data) return;
    listBox.hidden = !listMode;
    scroller.hidden = listMode;
    $('v-list').setAttribute('aria-pressed', String(listMode));
    if (listMode) renderList(); else redraw();
  }

  function renderList() {
    const rows = [];
    for (const r of data.rows) {
      const i = data.nodes[r[0]];
      if (i.k !== 'stub' && passes(r[0])) rows.push([r[0], i]);
    }
    tbody.replaceChildren();
    for (const [id, i] of rows.slice(0, MAX_LIST)) {
      const tr = el('tr');
      tr.tabIndex = 0;
      tr.dataset.id = id;
      tr.setAttribute('aria-selected', String(id === selected));
      for (const text of [i.tag, i.t, i.k, i.p, i.b, when(i.at), i.tp.join(' ')]) tr.append(el('td', '', text));
      tbody.append(tr);
    }
    if (rows.length > MAX_LIST) setStatus('Showing the first ' + MAX_LIST + ' of ' + rows.length + '. Narrow it with the filters.');
  }

  function reveal(id) {
    const row = rowOf.get(id);
    if (row === undefined || listMode) return;
    const at = top(row), h = scroller.clientHeight;
    if (at < scroller.scrollTop + ROW_H || at > scroller.scrollTop + h - 2 * ROW_H) scroller.scrollTop = Math.max(0, at - h / 2);
  }

  // ── selection and the detail strip ─────────────────────────────────────────────────────────

  function select(id, send) {
    if (!data.nodes[id]) return;
    selected = id;
    detail = null;
    showDetail();
    if (send !== false && data.nodes[id].k !== 'stub') vscode.postMessage({ type: 'select', key: id });
    if (listMode) renderList(); else { reveal(id); redraw(); }
  }

  function button(label, cls, onClick, disabled) {
    const b = el('button', cls, label);
    b.type = 'button';
    b.disabled = Boolean(disabled);
    b.addEventListener('click', onClick);
    return b;
  }

  function showDetail() {
    detailBox.replaceChildren();
    const i = data && data.nodes[selected];
    if (!i) { detailBox.append(el('div', 'meta', 'Select a node to see its details.')); return; }
    if (i.k === 'stub') {
      detailBox.append(el('div', 'head', i.n + ' more ' + i.d));
      const row = el('div', 'actions');
      row.append(button('Show them', 'primary', () => vscode.postMessage({ type: 'expand', key: selected })));
      detailBox.append(row);
      return;
    }
    detailBox.append(el('div', 'head', i.t));
    detailBox.append(el('div', 'meta', [i.tag, i.k, i.p, i.b, when(i.at), i.s && 'status ' + i.s, i.x ? 'removed' : ''].filter(Boolean).join(' · ')));
    if (i.tp.length) detailBox.append(el('div', 'meta', i.tp.join(' ')));
    const row = el('div', 'actions');
    const gotDetail = detail && detail.key === selected;
    const open = button('Open handoff', 'primary', () => vscode.postMessage({ type: 'open', key: selected }), !(gotDetail && detail.hasHandoff));
    if (gotDetail && !detail.hasHandoff) open.title = detail.missing ? 'The saved file is gone' : 'No handoff for this one';
    row.append(open);
    if (gotDetail && detail.canResume) row.append(button('Resume', '', () => vscode.postMessage({ type: 'resume', key: selected })));
    row.append(button('Copy tag', '', () => vscode.postMessage({ type: 'copy', key: selected })));
    row.append(button('Focus here', '', () => vscode.postMessage({ type: 'focus', key: selected })));
    detailBox.append(row);
  }

  // ── events ──────────────────────────────────────────────────────────────────────────────────

  chart.addEventListener('click', (ev) => {
    const g = ev.target.closest('[data-id]');
    if (!g) return;
    const id = g.dataset.id;
    if (data.nodes[id].k === 'stub') vscode.postMessage({ type: 'expand', key: id });
    else select(id);
    scroller.focus();
  });
  chart.addEventListener('dblclick', (ev) => {
    const g = ev.target.closest('[data-id]');
    if (g && data.nodes[g.dataset.id].k !== 'stub') vscode.postMessage({ type: 'focus', key: g.dataset.id });
  });
  chart.addEventListener('mouseover', (ev) => {
    const g = ev.target.closest('[data-id]');
    if (!g) { tip.hidden = true; return; }
    tip.textContent = tipText(data.nodes[g.dataset.id]);
    tip.hidden = false;
  });
  chart.addEventListener('mousemove', (ev) => {
    tip.style.left = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8) + 'px';
    tip.style.top = Math.min(ev.clientY + 14, window.innerHeight - tip.offsetHeight - 8) + 'px';
  });
  chart.addEventListener('mouseleave', () => { tip.hidden = true; });
  scroller.addEventListener('scroll', redraw);
  window.addEventListener('resize', redraw);

  scroller.addEventListener('keydown', (ev) => {
    if (!data || !data.rows.length) return;
    const at = rowOf.has(selected) ? rowOf.get(selected) : 0;
    let to = -1;
    if (ev.key === 'ArrowDown') to = Math.min(data.rows.length - 1, at + 1);
    else if (ev.key === 'ArrowUp') to = Math.max(0, at - 1);
    else if (ev.key === 'Home') to = 0;
    else if (ev.key === 'End') to = data.rows.length - 1;
    else if (ev.key === 'ArrowRight' && parents.has(selected)) to = rowOf.get(parents.get(selected)[0]);
    else if (ev.key === 'ArrowLeft' && kids.has(selected)) to = rowOf.get(kids.get(selected)[0]);
    else if (ev.key === 'Enter' && data.nodes[selected]) {
      ev.preventDefault();
      vscode.postMessage({ type: data.nodes[selected].k === 'stub' ? 'expand' : 'open', key: selected });
      return;
    } else return;
    ev.preventDefault();
    if (to >= 0) select(data.rows[to][0]);
  });

  tbody.addEventListener('click', (ev) => { const tr = ev.target.closest('tr'); if (tr) select(tr.dataset.id); });
  tbody.addEventListener('keydown', (ev) => {
    const tr = ev.target.closest('tr');
    if (!tr) return;
    if (ev.key === 'Enter') { select(tr.dataset.id, false); vscode.postMessage({ type: 'open', key: tr.dataset.id }); }
    else if (ev.key === 'ArrowDown' && tr.nextElementSibling) { ev.preventDefault(); tr.nextElementSibling.focus(); select(tr.nextElementSibling.dataset.id); tr.nextElementSibling.focus(); }
    else if (ev.key === 'ArrowUp' && tr.previousElementSibling) { ev.preventDefault(); select(tr.previousElementSibling.dataset.id); tbody.querySelector('[data-id="' + selected + '"]').focus(); }
  });

  for (const name of Object.keys(selects)) selects[name].addEventListener('change', () => { filter[name] = selects[name].value; setStatus(summary()); render(); });
  $('f-text').addEventListener('input', (ev) => {
    filter.text = ev.target.value.trim();
    if (data) { setStatus(summary()); render(); }
  });
  $('f-text').addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || !data) return;
    const hit = data.rows.find((r) => data.nodes[r[0]].k !== 'stub' && passes(r[0]));
    if (hit) select(hit[0]);
  });
  const setMode = (m) => { if (m !== mode) { mode = m; vscode.postMessage({ type: 'mode', mode: m }); } };
  $('m-focus').addEventListener('click', () => setMode('focus'));
  $('m-all').addEventListener('click', () => setMode('all'));
  $('v-list').addEventListener('click', () => { listMode = !listMode; save(); render(); });
  $('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));

  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'graph') setData(m);
    else if (m.type === 'detail') { if (m.key === selected) { detail = m; showDetail(); } }
    else if (m.type === 'error') setStatus(m.text, true);
  });

  showDetail();
  vscode.postMessage({ type: 'ready', mode });
})();
</script>
</body>
</html>`;
}

module.exports = { LineageView, renderHtml, buildGraphData, matchesFilter, handoffFor, sessionLinks, resolveFocus, defaultFocus };
