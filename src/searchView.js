// @ts-check
// The search box above the Handoffs list, as a webview view. Locked down: its Content Security
// Policy allows no network, no remote content and only its own nonce'd script and style.
// Results quote chat text, so the page renders them with textContent, never as HTML. The page
// only sends back a query or a result key; files are looked up here, so it can't name one to
// open. No 'vscode' import, so it can be tested without VS Code.
//
// Ask AI is a chat: each question is answered from the project's knowledge (src/core/chat) with
// the earlier questions of the thread as context, until New chat. The thread lives only in this
// object's memory; nothing about it is written to disk.
const crypto = require('crypto');
const { buildIndex, searchIndex } = require('./core/search');
const { chooseModel } = require('./core/chat/models');
const { ask, turnOf } = require('./core/chat/answer');
const { ago } = require('./core/util');

/** How long an index is reused before chats are checked for changes again. */
const INDEX_TTL_MS = 60000;
const MAX_QUERY = 200;

/**
 * @typedef {import('./core/search').Doc} Doc
 * @typedef {Object} SearchDeps
 * @property {() => string | undefined} cwd
 * @property {() => import('./core/config').Config} config
 * @property {(provider: string) => Promise<string | undefined>} getApiKey
 * @property {(file: string) => any} openFile
 * @property {(chat: NonNullable<Doc['chat']>) => Promise<{sessionFile?: string} | undefined>} createHandoff
 * @property {(file: string) => any} [reveal]   select a handoff's row in the Handoffs list
 * @property {(found: {keys: string[], files: string[], words: string[]} | null) => any} [highlight]
 *   highlight the matches in the Handoffs list and open up their parents; null clears it
 * @property {(line: string) => void} [log]
 * @property {Partial<import('./core/chat/models').ChooseOptions>} [models]   for tests: fake model clients
 */

/** What the Ask button says it asks, per carrycontext.chat.model. */
const ASK_LABELS = { auto: 'AI', 'vscode-lm': "VS Code's model", summarizer: 'the summarizer', apple: "Apple's on-device model", ollama: 'Ollama' };

class SearchView {
  /** @param {SearchDeps} deps */
  constructor(deps) {
    this.deps = deps;
    /** @type {any} */
    this.view = null;
    /** @type {Map<string, Doc>} result key -> session, for the latest results and answer */
    this.shown = new Map();
    /** @type {{index: import('./core/search').Index, at: number, cwd: string} | null} */
    this.cache = null;
    /** @type {Promise<import('./core/search').Index> | null} */
    this.building = null;
    this.seq = 0;
    /** @type {import('./core/chat/answer').Answer[]} the chat thread, oldest first; memory only */
    this.thread = [];
    /** @type {Map<string, import('./core/chat/context').Source>} citation key -> what it opens */
    this.cites = new Map();
    /** @type {import('./core/chat/models').LmAdapter | null} VS Code's language models, when it has them */
    this.lm = null;
    this.asking = false;
  }

  /** VS Code's language models for the chat (src/features/chat.js), or null without the API. */
  useLanguageModels(lm) {
    this.lm = lm;
  }

  /** Called by VS Code when the view is first shown. */
  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = renderHtml(crypto.randomBytes(16).toString('base64'));
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
  }

  post(message) {
    this.view?.webview.postMessage(message);
  }

  /** Who the Ask button asks. The chat always has a way to answer or to say how to get one. */
  aiLabel() {
    return ASK_LABELS[this.deps.config().chat?.model || 'auto'] || 'AI';
  }

  /** Handoffs or settings changed: rebuild the index on the next search. */
  invalidate() {
    this.cache = null;
    this.post({ type: 'state', ai: this.aiLabel() });
  }

  async index() {
    const cwd = this.deps.cwd();
    if (!cwd) throw new Error('Open a folder to search its sessions.');
    if (this.cache && this.cache.cwd === cwd && Date.now() - this.cache.at < INDEX_TTL_MS) return this.cache.index;
    if (!this.building) {
      this.post({ type: 'status', text: 'Reading chats…' });
      this.building = buildIndex(cwd, this.deps.config().sources)
        .then((index) => {
          this.cache = { index, at: Date.now(), cwd };
          return index;
        })
        .finally(() => (this.building = null));
    }
    return this.building;
  }

  /** @param {any} m */
  async onMessage(m) {
    try {
      if (!m || typeof m.type !== 'string') return;
      if (m.type === 'ready') {
        this.post({ type: 'state', ai: this.aiLabel() });
        return this.post({ type: 'thread', turns: this.threadView() });
      }
      if (m.type === 'search') return await this.search(query(m.q));
      if (m.type === 'ask') return await this.ask(query(m.q));
      if (m.type === 'newChat') {
        this.thread = [];
        this.cites = new Map();
        return this.post({ type: 'thread', turns: [] });
      }
      if (m.type === 'cite') return await this.openCite(m.key);
      const doc = typeof m.key === 'string' ? this.shown.get(m.key) : undefined;
      if (!doc) return;
      return await this.openDoc(m.type, doc);
    } catch (e) {
      this.deps.log?.(`[error] search: ${e.message}`);
      this.post({ type: 'error', text: e.message });
    }
  }

  /** Open a result: its handoff, or (from a chat without one) a new handoff. */
  async openDoc(type, doc) {
    if (type === 'open' && doc.handoffFile) {
      await this.deps.openFile(doc.handoffFile);
      return await this.deps.reveal?.(doc.handoffFile);
    }
    if ((type === 'open' || type === 'create') && doc.chat) {
      const saved = await this.deps.createHandoff(doc.chat);
      this.cache = null;
      if (saved?.sessionFile) await this.deps.reveal?.(saved.sessionFile);
    }
  }

  /** A citation in the chat: what the answer was given under that tag, never a path from the page. */
  async openCite(key) {
    const source = typeof key === 'string' ? this.cites.get(key) : undefined;
    if (!source) return;
    if (source.doc) return await this.openDoc('open', source.doc);
    if (source.file) await this.deps.openFile(source.file);
  }

  /** The thread as the page shows it: text, and citations by key. */
  threadView() {
    this.cites = new Map();
    return this.thread.map((a, i) => ({
      q: a.question,
      model: a.model,
      parts: a.parts.map((p, j) => {
        if (p.type === 'text') return { text: p.text };
        const key = `c${i}-${j}`;
        this.cites.set(key, p.source);
        return { cite: key, tag: p.tag, title: p.source.title };
      }),
    }));
  }

  async search(q) {
    const seq = ++this.seq;
    if (!q) {
      this.shown = new Map();
      this.post({ type: 'results', q, items: [] });
      return await this.deps.highlight?.(null);
    }
    const index = await this.index();
    if (seq !== this.seq) return; // a newer search started while the index was built
    const results = searchIndex(index, q);
    this.shown = new Map(results.map((r, i) => [`r${i}`, r.doc]));
    this.post({ type: 'results', q, items: results.map((r, i) => item(`r${i}`, r.doc, r.snippet, r.partial)) });
    await this.highlight(results);
  }

  /** @param {import('./core/search').Result[]} results */
  async highlight(results) {
    if (!this.deps.highlight) return;
    const found = {
      keys: results.map((r) => r.doc.id),
      files: [...new Set(results.flatMap((r) => r.files))],
      words: [...new Set(results.flatMap((r) => r.words))],
    };
    await this.deps.highlight(results.length ? found : null);
  }

  /** One question in the chat thread; the earlier ones are its context. */
  async ask(q) {
    if (!q) return;
    if (this.asking) return this.post({ type: 'status', text: 'Still answering the last question…' });
    const cwd = this.deps.cwd();
    if (!cwd) throw new Error('Open a folder to ask about its sessions.');
    this.asking = true;
    try {
      const seq = ++this.seq;
      const config = this.deps.config();
      this.post({ type: 'thinking', ai: this.aiLabel() });
      const { model } = await chooseModel({ ...this.deps.models, setting: config.chat?.model, lm: this.lm, config, getApiKey: this.deps.getApiKey });
      this.post({ type: 'thinking', ai: model.label });
      const index = await this.index();
      const answer = await ask({ cwd, config, index, question: q, history: this.thread.map(turnOf), model });
      this.thread.push(answer);
      const results = seq === this.seq ? searchIndex(index, q) : null;
      if (results) this.shown = new Map(results.map((r, i) => [`r${i}`, r.doc]));
      this.post({ type: 'answer', q, turns: this.threadView(), items: results?.map((r, i) => item(`r${i}`, r.doc, r.snippet, r.partial)) });
      if (results) await this.highlight(results);
    } finally {
      this.asking = false;
    }
  }
}

const query = (q) => (typeof q === 'string' ? q.trim().slice(0, MAX_QUERY) : '');

/** What the page shows for one session. */
function item(key, doc, snippet, partial) {
  return {
    key,
    title: doc.title,
    meta: [doc.providers.join(' + '), doc.branch, ago(doc.at)].filter(Boolean).join(' · '),
    snippet,
    partial,
    hasHandoff: Boolean(doc.handoffFile),
    canCreate: Boolean(doc.chat),
  };
}

function renderHtml(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
  body { padding: 6px 8px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  .bar { display: flex; gap: 4px; }
  input { flex: 1; min-width: 0; padding: 4px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; }
  input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  button { font: inherit; cursor: pointer; }
  .ask { padding: 3px 8px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: none; border-radius: 2px; white-space: nowrap; }
  .ask:hover { background: var(--vscode-button-hoverBackground); }
  .status { margin: 6px 0 2px; color: var(--vscode-descriptionForeground); font-size: 0.92em; }
  .status.error { color: var(--vscode-errorForeground); }
  .chat { margin: 6px 0; }
  .chathead { display: flex; justify-content: space-between; align-items: center; color: var(--vscode-descriptionForeground); font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.04em; }
  .newchat { padding: 0; color: var(--vscode-textLink-foreground); background: none; border: none; text-transform: none; letter-spacing: 0; }
  .q { margin-top: 8px; font-weight: 600; white-space: pre-wrap; overflow-wrap: anywhere; }
  .answer { margin: 4px 0 0; padding: 6px 8px; border-left: 2px solid var(--vscode-textLink-foreground); background: var(--vscode-textBlockQuote-background); white-space: pre-wrap; overflow-wrap: anywhere; }
  .model { margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 0.85em; }
  .cite { padding: 0 2px; color: var(--vscode-textLink-foreground); background: none; border: none; text-decoration: underline; }
  ul { list-style: none; margin: 4px 0 0; padding: 0; }
  li { padding: 5px 4px; border-radius: 3px; }
  li:hover { background: var(--vscode-list-hoverBackground); }
  .sep { margin-top: 8px; padding: 2px 4px; color: var(--vscode-descriptionForeground); font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.04em; }
  .title { display: block; width: 100%; padding: 0; text-align: left; color: var(--vscode-foreground); background: none; border: none; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta, .snippet { color: var(--vscode-descriptionForeground); font-size: 0.9em; overflow-wrap: anywhere; }
  .create { margin-top: 3px; padding: 1px 6px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: none; border-radius: 2px; font-size: 0.9em; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div class="bar">
  <input id="q" type="search" maxlength="${MAX_QUERY}" placeholder="Search sessions, or ask (Ctrl/Cmd+Enter)" aria-label="Search sessions or ask a question">
  <button id="ask" class="ask" hidden>Ask AI</button>
</div>
<div id="chat" class="chat" hidden>
  <div class="chathead"><span>Chat</span><button id="newchat" class="newchat" title="Forget this conversation and start a new one">New chat</button></div>
  <div id="turns" aria-live="polite"></div>
</div>
<div id="status" class="status" role="status"></div>
<ul id="results"></ul>
<script nonce="${nonce}">
(() => {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const q = $('q'), ask = $('ask'), status = $('status'), chat = $('chat'), turns = $('turns'), list = $('results');
  let ai = '';
  let timer;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const setStatus = (text, error) => { status.textContent = text || ''; status.classList.toggle('error', Boolean(error)); };
  const send = (type) => vscode.postMessage({ type, q: q.value });

  function row(it) {
    const li = el('li');
    const title = el('button', 'title', it.title);
    title.title = it.hasHandoff ? 'Open its handoff' : 'Create a handoff from this chat';
    title.addEventListener('click', () => vscode.postMessage({ type: 'open', key: it.key }));
    li.append(title, el('div', 'meta', it.meta + (it.hasHandoff ? '' : ' · no handoff yet')));
    if (it.snippet) li.append(el('div', 'snippet', it.snippet));
    if (it.hasHandoff && it.canCreate) {
      const again = el('button', 'create', 'Refresh handoff from chat');
      again.addEventListener('click', () => vscode.postMessage({ type: 'create', key: it.key }));
      li.append(again);
    }
    return li;
  }

  function showResults(items) {
    list.replaceChildren();
    let partial = false;
    for (const it of items) {
      if (it.partial && !partial) { partial = true; list.append(el('li', 'sep', 'Partly matching')); }
      list.append(row(it));
    }
  }

  // The thread, as text: citations are buttons that send back only their key.
  function showThread(list) {
    turns.replaceChildren();
    for (const t of list) {
      const a = el('div', 'answer');
      for (const p of t.parts) {
        if (!p.cite) { a.append(document.createTextNode(p.text)); continue; }
        const cite = el('button', 'cite', p.tag);
        cite.title = p.title;
        cite.addEventListener('click', () => vscode.postMessage({ type: 'cite', key: p.cite }));
        a.append(cite);
      }
      turns.append(el('div', 'q', t.q), a, el('div', 'model', 'Answered by ' + t.model));
    }
    chat.hidden = !list.length;
  }

  q.addEventListener('input', () => {
    clearTimeout(timer);
    vscode.setState({ q: q.value });
    timer = setTimeout(() => send('search'), 200);
  });
  // Asking moves the question into the thread, so the box is free for the next one.
  const askNow = () => {
    if (!q.value.trim()) return q.focus();
    send('ask');
    q.value = '';
    vscode.setState({ q: '' });
  };
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ai) askNow();
  });
  ask.addEventListener('click', askNow);
  $('newchat').addEventListener('click', () => vscode.postMessage({ type: 'newChat' }));

  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'state') {
      ai = m.ai;
      ask.hidden = !ai;
      ask.title = ai ? 'Ask ' + ai + ' about this project, from its handoffs, decisions and lineage (Cmd/Ctrl+Enter)' : '';
    } else if (m.type === 'status') setStatus(m.text);
    else if (m.type === 'error') setStatus(m.text, true);
    else if (m.type === 'thinking') setStatus('Asking ' + m.ai + '…');
    else if (m.type === 'thread') showThread(m.turns);
    else if (m.type === 'results' && m.q === q.value.trim()) {
      setStatus(m.q ? (m.items.length ? '' : 'No matching sessions.' + (ai ? ' Try Ask AI.' : '')) : '');
      showResults(m.items);
    } else if (m.type === 'answer') {
      setStatus('');
      showThread(m.turns);
      if (m.items) showResults(m.items);
    }
  });

  const saved = vscode.getState();
  if (saved && saved.q) { q.value = saved.q; send('search'); }
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}

module.exports = { SearchView, renderHtml };
