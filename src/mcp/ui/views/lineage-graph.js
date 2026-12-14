// The lineage page: a git-graph of sessions, tasks and plans, with a table mode, filters and a detail
// strip. One script for both hosts: the VS Code lineage panel (src/lineageView.js inlines this file
// into its locked-down webview) and the Antigravity dashboard (appHtml() inlines it as a view script,
// and views/lineage.js mounts it). It knows nothing about either: mount(box, host) draws into `box`
// and talks through the host:
//   host.post(message)       a message for the extension side: ready, refresh, mode, select, expand,
//                            focus, open, resume, copy (answered with api.receive(message))
//   host.getState() / host.setState(state)   the page's own memory ({mode, list})
//   host.svg                 the SVG namespace (the host knows it; this file never spells an address)
//   host.extras(info, box, api)   optional: more detail-strip content for a chat node
// Chat-derived text (titles, branches, topics) only ever goes in with textContent, never as HTML.
// It also runs under Node (require), where it only gives back matchesFilter and css.
'use strict';
(function (global) {
  /**
   * Whether a node passes the page's filters: kind, provider, branch and topic must equal, and the
   * text must be in the tag or title. Its source is read by tests, so it uses nothing from this file.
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

  // Colours come from --cc-* variables: each host maps them to its own theme.
  const CSS = [
    '.cc-lineage { display: flex; flex-direction: column; box-sizing: border-box; color: var(--cc-fg); background: var(--cc-bg); font-family: var(--cc-font); font-size: var(--cc-font-size, 13px); }',
    '.cc-lineage .bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--cc-border); }',
    '.cc-lineage select, .cc-lineage input, .cc-lineage button { font: inherit; color: var(--cc-input-fg); background: var(--cc-input-bg); border: 1px solid var(--cc-input-border); border-radius: 2px; padding: 2px 6px; }',
    '.cc-lineage input { min-width: 12em; }',
    '.cc-lineage button { cursor: pointer; color: var(--cc-btn2-fg); background: var(--cc-btn2-bg); border: none; padding: 3px 10px; }',
    '.cc-lineage button:hover:not(:disabled) { background: var(--cc-btn2-hover); }',
    '.cc-lineage button.primary { color: var(--cc-btn-fg); background: var(--cc-btn-bg); }',
    '.cc-lineage button.primary:hover:not(:disabled) { background: var(--cc-btn-hover); }',
    '.cc-lineage button[aria-pressed="true"] { color: var(--cc-btn-fg); background: var(--cc-btn-bg); }',
    '.cc-lineage button:disabled { opacity: 0.5; cursor: default; }',
    '.cc-lineage select:focus, .cc-lineage input:focus, .cc-lineage button:focus-visible, .cc-lineage .scroller:focus-visible, .cc-lineage tr:focus-visible { outline: 1px solid var(--cc-focus); outline-offset: -1px; }',
    '.cc-lineage .seg { display: inline-flex; gap: 1px; }',
    '.cc-lineage .legend { display: flex; flex-wrap: wrap; gap: 10px; padding: 4px 10px; color: var(--cc-muted); font-size: 0.9em; }',
    '.cc-lineage .swatch { display: inline-block; width: 9px; height: 9px; margin-right: 4px; border-radius: 50%; background: var(--c); }',
    '.cc-lineage .lstatus { padding: 2px 10px; color: var(--cc-muted); font-size: 0.92em; min-height: 1.2em; }',
    '.cc-lineage .lstatus.error { color: var(--cc-error); }',
    '.cc-lineage .scroller { flex: 1; min-height: 120px; overflow-y: auto; overflow-x: hidden; position: relative; }',
    '.cc-lineage .spacer { position: relative; }',
    '.cc-lineage .chart { position: sticky; top: 0; display: block; }',
    '.cc-lineage .list { flex: 1; min-height: 120px; overflow: auto; }',
    '.cc-lineage table { border-collapse: collapse; width: 100%; }',
    '.cc-lineage th, .cc-lineage td { padding: 3px 8px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--cc-border); }',
    '.cc-lineage th { position: sticky; top: 0; background: var(--cc-bg); color: var(--cc-muted); font-weight: 600; }',
    '.cc-lineage tr[aria-selected="true"] { background: var(--cc-sel-bg); color: var(--cc-sel-fg); }',
    '.cc-lineage tbody tr { cursor: pointer; }',
    '.cc-lineage tbody tr:hover:not([aria-selected="true"]) { background: var(--cc-hover-bg); }',
    '.cc-lineage .detail { padding: 6px 10px; border-top: 1px solid var(--cc-border); min-height: 3.2em; }',
    '.cc-lineage .detail .head { font-weight: 600; overflow-wrap: anywhere; }',
    '.cc-lineage .detail .meta { color: var(--cc-muted); overflow-wrap: anywhere; }',
    '.cc-lineage .detail .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }',
    '.cc-lineage .tip { position: fixed; z-index: 5; max-width: 34em; padding: 4px 8px; white-space: pre-line; overflow-wrap: anywhere; pointer-events: none; color: var(--cc-tip-fg); background: var(--cc-tip-bg); border: 1px solid var(--cc-tip-border); }',
    '.cc-lineage [hidden] { display: none !important; }',
    '.cc-lineage .p-claude { --c: var(--cc-orange); }',
    '.cc-lineage .p-codex { --c: var(--cc-green); }',
    '.cc-lineage .p-gemini { --c: var(--cc-blue); }',
    '.cc-lineage .p-antigravity { --c: var(--cc-yellow); }',
    '.cc-lineage .p-other { --c: var(--cc-purple); }',
    '.cc-lineage .p-none { --c: var(--cc-fg); }',
    '.cc-lineage .l0 { --l: var(--cc-blue); } .cc-lineage .l1 { --l: var(--cc-green); } .cc-lineage .l2 { --l: var(--cc-orange); }',
    '.cc-lineage .l3 { --l: var(--cc-purple); } .cc-lineage .l4 { --l: var(--cc-red); } .cc-lineage .l5 { --l: var(--cc-yellow); }',
    '.cc-lineage .edge { fill: none; stroke: var(--l); stroke-width: 2; }',
    '.cc-lineage .edge.k-part_of { stroke-dasharray: 2 3; }',
    '.cc-lineage .edge.back { stroke-dasharray: 6 4; stroke: var(--cc-warn); }',
    '.cc-lineage .dot { fill: var(--c); stroke: var(--cc-bg); stroke-width: 1.5; }',
    '.cc-lineage .unplaced .dot { fill: none; stroke: var(--c); stroke-dasharray: 2 2; }',
    '.cc-lineage .stub .dot { fill: var(--cc-bg); stroke: var(--cc-muted); stroke-dasharray: 3 2; }',
    '.cc-lineage .node { cursor: pointer; }',
    '.cc-lineage .node.dim { opacity: 0.25; }',
    '.cc-lineage .node.gone .t-title { text-decoration: line-through; }',
    '.cc-lineage .sel-bg { fill: var(--cc-sel-bg); opacity: 0.55; }',
    '.cc-lineage .focus-ring { fill: none; stroke: var(--cc-focus); stroke-width: 2; }',
    '.cc-lineage .t-tag { fill: var(--cc-muted); font-family: var(--cc-mono, monospace); font-size: 0.9em; }',
    '.cc-lineage .t-title { fill: var(--cc-fg); }',
    '.cc-lineage .t-meta, .cc-lineage .t-lane { fill: var(--cc-muted); font-size: 0.9em; }',
    '.cc-lineage .divider { stroke: var(--cc-border-strong); stroke-dasharray: 4 3; }',
  ].join('\n');

  /**
   * Draw the page into `box`.
   * @param {HTMLElement} box
   * @param {{post: (m: any) => void, getState?: () => any, setState?: (s: any) => void, svg: string, extras?: (i: any, box: HTMLElement, api: any) => void}} host
   */
  function mount(box, host) {
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    const svgEl = (name, attrs, cls) => {
      const e = document.createElementNS(host.svg, name);
      for (const k in attrs) e.setAttribute(k, attrs[k]);
      if (cls) e.setAttribute('class', cls);
      return e;
    };
    const labelled = (e, label) => { e.setAttribute('aria-label', label); return e; };
    const tool = (label, title, pressed) => {
      const b = el('button', '', label);
      b.type = 'button';
      if (title) b.title = title;
      if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
      return b;
    };

    // ── the page's own skeleton, built here so both hosts get the same one ─────────────────────
    box.classList.add('cc-lineage');
    const mFocus = tool('Focus', 'The selected node with two steps of ancestors and descendants', true);
    const mAll = tool('All', 'Every session, task and plan', false);
    const seg = labelled(el('span', 'seg'), 'Scope');
    seg.setAttribute('role', 'group');
    seg.append(mFocus, mAll);
    const selects = { branch: labelled(el('select'), 'Branch'), provider: labelled(el('select'), 'Provider'), kind: labelled(el('select'), 'Kind'), topic: labelled(el('select'), 'Topic') };
    const fText = labelled(el('input'), 'Find a tag or title');
    fText.type = 'search';
    fText.maxLength = 100;
    fText.placeholder = 'Tag or title';
    const vList = tool('List', 'The same data as a table', false);
    const refresh = tool('Refresh', 'Read the graph again');
    const bar = labelled(el('div', 'bar'), 'Lineage filters');
    bar.setAttribute('role', 'toolbar');
    bar.append(seg, selects.branch, selects.provider, selects.kind, selects.topic, fText, vList, refresh);
    const legend = el('div', 'legend');
    legend.setAttribute('aria-hidden', 'true');
    const statusBox = el('div', 'lstatus');
    statusBox.setAttribute('role', 'status');
    const chart = svgEl('svg', {}, 'chart');
    chart.setAttribute('role', 'presentation');
    const spacer = el('div', 'spacer');
    spacer.append(chart);
    const scroller = labelled(el('div', 'scroller'), 'Lineage graph. Up and down move between nodes, left and right follow a line to its parent or child, Enter opens the handoff.');
    scroller.setAttribute('role', 'listbox');
    scroller.tabIndex = 0;
    scroller.append(spacer);
    const tbody = el('tbody');
    const head = el('tr');
    for (const h of ['Tag', 'Title', 'Kind', 'Provider', 'Branch', 'When', 'Topics']) { const th = el('th', '', h); th.setAttribute('scope', 'col'); head.append(th); }
    const thead = el('thead');
    thead.append(head);
    const table = labelled(el('table'), 'Lineage as a table');
    table.append(thead, tbody);
    const listBox = el('div', 'list');
    listBox.hidden = true;
    listBox.append(table);
    const detailBox = el('div', 'detail');
    detailBox.setAttribute('aria-live', 'polite');
    const tip = el('div', 'tip');
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    box.replaceChildren(bar, legend, statusBox, scroller, listBox, detailBox, tip);

    const NODE_PREFIX = 'cc-n-';
    const ROW_H = 28, LANE_W = 14, PAD = 16, BUFFER = 6, BUCKET = 64, MAX_LIST = 2000;
    const PROVIDERS = { claude: 'p-claude', codex: 'p-codex', gemini: 'p-gemini', antigravity: 'p-antigravity' };
    const saved = (host.getState && host.getState()) || {};
    const filter = { branch: '', provider: '', kind: '', topic: '', text: '' };
    const ALL = { branch: 'All branches', provider: 'All providers', kind: 'All kinds', topic: 'All topics' };
    let data = null, rowOf = new Map(), parents = new Map(), kids = new Map(), buckets = [];
    let selected = '', detail = null, listMode = Boolean(saved.list), mode = saved.mode === 'all' ? 'all' : 'focus';
    let labelX = 0, firstLoose = -1;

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
    const save = () => { if (host.setState) host.setState({ mode, list: listMode }); };
    const post = (m) => host.post(m);

    function metaOf(i) {
      return [i.p, i.b, when(i.at)].filter(Boolean).join(' · ');
    }

    function tipText(i) {
      if (i.k === 'stub') return i.n + ' more ' + i.d + ' (click to show)';
      return [i.t, i.tag + ' · ' + i.k, i.p && 'Provider: ' + i.p, i.b && 'Branch: ' + i.b, i.at && 'When: ' + when(i.at), i.tp.length && 'Topics: ' + i.tp.join(' '), i.s && 'Status: ' + i.s, i.x ? 'Removed from the graph' : ''].filter(Boolean).join('\n');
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
      const g = svgEl('g', { 'data-id': id, id: NODE_PREFIX + id, role: 'option', 'aria-selected': id === selected ? 'true' : 'false', 'aria-label': i.k === 'stub' ? tipText(i) : i.t + ', ' + i.k + (i.p ? ', ' + i.p : '') + (i.b ? ', ' + i.b : '') }, 'node' + (unplaced ? ' unplaced' : '') + (i.k === 'stub' ? ' stub' : '') + (filtering() && !passes(id) ? ' dim' : '') + (i.x ? ' gone' : ''));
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
      if (selected) scroller.setAttribute('aria-activedescendant', NODE_PREFIX + selected);
    }

    let queued = false;
    const redraw = () => {
      if (!box.isConnected) { window.removeEventListener('resize', redraw); return; } // the host replaced this page
      if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; draw(); }); }
    };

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
      legend.replaceChildren(...m.filters.providers.map((p) => { const s = el('span'); const dot = el('span', 'swatch ' + (PROVIDERS[p] || 'p-other')); s.append(dot, document.createTextNode(p)); return s; }));
      mFocus.setAttribute('aria-pressed', String(mode === 'focus'));
      mAll.setAttribute('aria-pressed', String(mode === 'all'));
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
      vList.setAttribute('aria-pressed', String(listMode));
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
      if (send !== false && data.nodes[id].k !== 'stub') post({ type: 'select', key: id });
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
        row.append(button('Show them', 'primary', () => post({ type: 'expand', key: selected })));
        detailBox.append(row);
        return;
      }
      detailBox.append(el('div', 'head', i.t));
      detailBox.append(el('div', 'meta', [i.tag, i.k, i.p, i.b, when(i.at), i.s && 'status ' + i.s, i.x ? 'removed' : ''].filter(Boolean).join(' · ')));
      if (i.tp.length) detailBox.append(el('div', 'meta', i.tp.join(' ')));
      const row = el('div', 'actions');
      const gotDetail = detail && detail.key === selected;
      const open = button('Open handoff', 'primary', () => post({ type: 'open', key: selected }), !(gotDetail && detail.hasHandoff));
      if (gotDetail && !detail.hasHandoff) open.title = detail.missing ? 'The saved file is gone' : 'No handoff for this one';
      row.append(open);
      if (gotDetail && detail.canResume) row.append(button('Resume', '', () => post({ type: 'resume', key: selected })));
      row.append(button('Copy tag', '', () => post({ type: 'copy', key: selected })));
      row.append(button('Focus here', '', () => post({ type: 'focus', key: selected })));
      detailBox.append(row);
      if (host.extras) host.extras(i, detailBox, api);
    }

    // ── events ──────────────────────────────────────────────────────────────────────────────────

    chart.addEventListener('click', (ev) => {
      const g = ev.target.closest('[data-id]');
      if (!g) return;
      const id = g.dataset.id;
      if (data.nodes[id].k === 'stub') post({ type: 'expand', key: id });
      else select(id);
      scroller.focus();
    });
    chart.addEventListener('dblclick', (ev) => {
      const g = ev.target.closest('[data-id]');
      if (g && data.nodes[g.dataset.id].k !== 'stub') post({ type: 'focus', key: g.dataset.id });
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
        post({ type: data.nodes[selected].k === 'stub' ? 'expand' : 'open', key: selected });
        return;
      } else return;
      ev.preventDefault();
      if (to >= 0) select(data.rows[to][0]);
    });

    tbody.addEventListener('click', (ev) => { const tr = ev.target.closest('tr'); if (tr) select(tr.dataset.id); });
    tbody.addEventListener('keydown', (ev) => {
      const tr = ev.target.closest('tr');
      if (!tr) return;
      if (ev.key === 'Enter') { select(tr.dataset.id, false); post({ type: 'open', key: tr.dataset.id }); }
      else if (ev.key === 'ArrowDown' && tr.nextElementSibling) { ev.preventDefault(); tr.nextElementSibling.focus(); select(tr.nextElementSibling.dataset.id); tr.nextElementSibling.focus(); }
      else if (ev.key === 'ArrowUp' && tr.previousElementSibling) { ev.preventDefault(); select(tr.previousElementSibling.dataset.id); tbody.querySelector('[data-id="' + selected + '"]').focus(); }
    });

    for (const name of Object.keys(selects)) selects[name].addEventListener('change', () => { filter[name] = selects[name].value; setStatus(summary()); render(); });
    fText.addEventListener('input', (ev) => {
      filter.text = ev.target.value.trim();
      if (data) { setStatus(summary()); render(); }
    });
    fText.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || !data) return;
      const hit = data.rows.find((r) => data.nodes[r[0]].k !== 'stub' && passes(r[0]));
      if (hit) select(hit[0]);
    });
    const setMode = (m) => { if (m !== mode) { mode = m; post({ type: 'mode', mode: m }); } };
    mFocus.addEventListener('click', () => setMode('focus'));
    mAll.addEventListener('click', () => setMode('all'));
    vList.addEventListener('click', () => { listMode = !listMode; save(); render(); });
    refresh.addEventListener('click', () => post({ type: 'refresh' }));

    /** What the page does with a message from the extension side. */
    function receive(m) {
      if (!m) return;
      if (m.type === 'graph') setData(m);
      else if (m.type === 'detail') { if (m.key === selected) { detail = m; showDetail(); } }
      else if (m.type === 'error') setStatus(m.text, true);
    }

    const api = { receive, setStatus, selected: () => selected, refresh: () => post({ type: 'refresh' }) };
    showDetail();
    post({ type: 'ready', mode });
    return api;
  }

  const exported = { mount, matchesFilter, css: CSS };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else global.CarryLineage = exported;
})(typeof window !== 'undefined' ? window : globalThis);
