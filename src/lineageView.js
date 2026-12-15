// @ts-check
// The lineage panel: a git-graph of sessions, tasks and plans, as a locked-down webview. Its
// Content Security Policy allows no network, no remote content and only its own nonce'd script and
// style. Chat-derived text (titles, branches, topics) is rendered with textContent, never as HTML.
// The page only sends back node keys (tags) and its own scope; files and commands are decided
// here, from the graph, so a message can't name one. No 'vscode' import, so all of it, but the page
// itself, can be tested without VS Code (the page script is exercised in a real browser by hand).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { openGraph } = require('./core/graph/store');
const { lineageOf } = require('./core/graph/lineage');
const { info, buildGraphData, handoffFor, resolveFocus, defaultFocus, LineageModel } = require('./core/graph/lineageData');

// The page itself is shared with the Antigravity dashboard: one script (and its style) for both.
const CLIENT_FILE = path.join(__dirname, 'mcp', 'ui', 'views', 'lineage-graph.js');
const client = require(CLIENT_FILE);
const { matchesFilter } = client;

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
    /** What the page asked for and shows now; the message handling is shared (core/graph/lineageData.js). */
    this.model = new LineageModel();
  }

  /** The page has loaded and asked for its data. */
  get ready() {
    return this.model.ready;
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
    this.model.reset();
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
    if (typeof tag === 'string' && cwd) {
      try {
        this.model.show(this.graph(cwd), tag);
      } catch (e) {
        this.deps.log?.(`[error] lineage: ${e.stack || e.message}`);
      }
    }
    if (this.ready) this.push();
  }

  graph(cwd) {
    return (this.deps.graph || openGraph)(cwd);
  }

  /** The host the shared message handling runs against. */
  host() {
    const cwd = this.deps.cwd();
    return { cwd, graph: () => this.graph(/** @type {string} */ (cwd)), canResumeAny: Boolean(this.deps.resume), canResume: () => this.deps.canResume?.() ?? false, log: this.deps.log };
  }

  /** Read the graph and send the page what to draw. */
  push() {
    for (const p of this.model.pushPosts(this.host())) this.post(p);
  }

  /** Run one message through the shared handling, send what it answers and do what it asks of the host. */
  async answer(/** @type {any} */ m) {
    const { posts, action } = await this.model.handle(m, this.host());
    for (const p of posts) this.post(p);
    if (!action) return;
    if (action.type === 'copy') return await this.deps.copy(action.key);
    if (action.type === 'open') return await this.deps.openFile(action.file);
    if (action.type === 'resume') return await this.deps.resume?.(action.key);
  }

  /** @param {any} m */
  async onMessage(m) {
    try {
      await this.answer(m);
    } catch (e) {
      this.deps.log?.(`[error] lineage: ${e.stack || e.message}`);
      this.post({ type: 'error', text: e.message });
    }
  }
}

/** Maps the page's --cc-* colours to the editor's theme. */
const VSCODE_THEME = `
  html, body { height: 100%; }
  body { margin: 0; padding: 0; }
  .cc-lineage {
    height: 100%;
    --cc-fg: var(--vscode-foreground); --cc-bg: var(--vscode-editor-background); --cc-font: var(--vscode-font-family); --cc-font-size: var(--vscode-font-size);
    --cc-border: var(--vscode-panel-border, transparent); --cc-border-strong: var(--vscode-panel-border, var(--vscode-descriptionForeground));
    --cc-muted: var(--vscode-descriptionForeground); --cc-error: var(--vscode-errorForeground); --cc-warn: var(--vscode-editorWarning-foreground, var(--vscode-errorForeground));
    --cc-input-fg: var(--vscode-input-foreground); --cc-input-bg: var(--vscode-input-background); --cc-input-border: var(--vscode-input-border, var(--vscode-panel-border, transparent));
    --cc-btn-fg: var(--vscode-button-foreground); --cc-btn-bg: var(--vscode-button-background); --cc-btn-hover: var(--vscode-button-hoverBackground);
    --cc-btn2-fg: var(--vscode-button-secondaryForeground); --cc-btn2-bg: var(--vscode-button-secondaryBackground); --cc-btn2-hover: var(--vscode-button-secondaryHoverBackground);
    --cc-focus: var(--vscode-focusBorder); --cc-sel-bg: var(--vscode-list-activeSelectionBackground); --cc-sel-fg: var(--vscode-list-activeSelectionForeground); --cc-hover-bg: var(--vscode-list-hoverBackground);
    --cc-tip-fg: var(--vscode-editorHoverWidget-foreground); --cc-tip-bg: var(--vscode-editorHoverWidget-background); --cc-tip-border: var(--vscode-editorHoverWidget-border, var(--vscode-panel-border, transparent));
    --cc-mono: var(--vscode-editor-font-family, monospace);
    --cc-orange: var(--vscode-charts-orange); --cc-green: var(--vscode-charts-green); --cc-blue: var(--vscode-charts-blue); --cc-yellow: var(--vscode-charts-yellow);
    --cc-purple: var(--vscode-charts-purple); --cc-red: var(--vscode-charts-red);
  }
`;

function renderHtml(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">${VSCODE_THEME}${client.css}
</style>
</head>
<body>
<script nonce="${nonce}">
${fs.readFileSync(CLIENT_FILE, 'utf8')}
(() => {
  const vscode = acquireVsCodeApi();
  // The SVG namespace, spelled in parts: this page has no network addresses in it at all.
  const page = CarryLineage.mount(document.body, { post: (m) => vscode.postMessage(m), getState: () => vscode.getState(), setState: (s) => vscode.setState(s), svg: ['http:', '', 'www.w3.org', '2000', 'svg'].join('/') });
  window.addEventListener('message', ({ data }) => page.receive(data));
})();
</script>
</body>
</html>`;
}

module.exports = { LineageView, renderHtml, buildGraphData, matchesFilter, handoffFor, sessionLinks, resolveFocus, defaultFocus };
