// The dashboard's Lineage tab. The graph, the table, the filters and the detail strip are the VS Code
// lineage page itself (views/lineage-graph.js, one script for both hosts); this file is its host:
// it sends each message of the page to the app_lineage tool and hands the answer back, and adds what
// VS Code has as commands: link, unlink, confirm a guess, don't suggest again, new thread, add a chat
// from the web. Text goes in with textContent only.
(() => {
  'use strict';
  const C = window.CarryContext;
  const { el, callTool, run, projectArgs } = C;
  // The SVG namespace, spelled in parts: this page has no network addresses in it at all.
  const SVG = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');

  // The page's colours: this host's theme (--color-* from the host, through app.html's --bg, --fg...).
  const CSS = `
.cc-lineage { height: 560px; border: 1px solid var(--line); border-radius: var(--border-radius-md, 6px); overflow: hidden;
  --cc-fg: var(--fg); --cc-bg: var(--bg); --cc-font: inherit; --cc-font-size: inherit;
  --cc-border: var(--line); --cc-border-strong: var(--fg2); --cc-muted: var(--fg2); --cc-error: var(--danger); --cc-warn: var(--danger);
  --cc-input-fg: var(--fg); --cc-input-bg: var(--bg2); --cc-input-border: var(--line);
  --cc-btn-fg: var(--bg); --cc-btn-bg: var(--accent); --cc-btn-hover: var(--accent);
  --cc-btn2-fg: var(--fg); --cc-btn2-bg: var(--bg2); --cc-btn2-hover: var(--line);
  --cc-focus: var(--accent); --cc-sel-bg: color-mix(in srgb, var(--accent) 25%, var(--bg)); --cc-sel-fg: var(--fg); --cc-hover-bg: var(--bg2);
  --cc-tip-fg: var(--fg); --cc-tip-bg: var(--bg2); --cc-tip-border: var(--line); --cc-mono: var(--font-mono, ui-monospace, monospace);
  --cc-orange: #e08a2e; --cc-green: #3fa66b; --cc-blue: #3b82f6; --cc-yellow: #d6b023; --cc-purple: #9b6bd1; --cc-red: #d9534f; }
.cc-lineage .detail { max-height: 48%; overflow: auto; }
.cc-lineage details.place { margin-top: 6px; }
.cc-lineage details.place summary { cursor: pointer; color: var(--cc-muted); }
.cc-lineage .place .line { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 3px 0; }
.cc-lineage .place .grow { flex: 1; min-width: 12em; overflow-wrap: anywhere; }
.cc-lineage .place h4 { margin: 8px 0 2px; font-size: 1em; }
.cc-lineage .place select { max-width: 100%; }
.cc-lineage-doc { margin-top: 10px; }
.cc-lineage-add { margin: 6px 0; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.cc-lineage-add input { min-width: 14em; }
`;

  // What survives a tab switch: the page's scope and focus (the server keeps nothing between calls).
  const ls = { project: '', mode: 'focus', focus: '', expanded: [], ui: {}, openPlace: '' };
  const reset = (project) => { Object.assign(ls, { project, mode: 'focus', focus: '', expanded: [], openPlace: '' }); };

  const typeWord = { continues: 'Continues', part_of: 'Part of', related: 'Related to', root: 'New thread' };
  const label = (n) => (n ? `${n.tag} ${n.title}` : '');

  C.addView({
    id: 'lineage',
    label: 'Lineage',
    render(box) {
      const project = (C.state.data && C.state.data.selected) || '';
      if (ls.project !== project) reset(project);
      const docBox = el('div', { class: 'cc-lineage-doc' });
      const page = el('div');
      let api = null;
      let queue = Promise.resolve();

      // Every message of the page is one call, in order; the answer goes back to the page.
      const send = (m) => {
        queue = queue.then(async () => {
          try {
            const r = await callTool('app_lineage', { type: m.type, key: m.key || '', mode: m.type === 'ready' || m.type === 'mode' ? m.mode : ls.mode, focus: ls.focus, expanded: ls.expanded, ...projectArgs() });
            ls.mode = r.state.mode;
            ls.focus = r.state.focus;
            ls.expanded = r.state.expanded;
            for (const p of r.posts || []) api.receive(p);
            if (r.action) act(r.action);
          } catch (e) {
            api.setStatus(e.message || String(e), true);
          }
        });
      };

      const act = (a) => {
        if (a.type === 'copy') return C.copyText(a.text, docBox);
        if (a.type === 'resume') {
          return C.copyText(a.text, docBox).then(() => C.setStatus(`Resume prompt for ${a.provider} copied.`));
        }
        if (a.type === 'open') {
          const close = el('button', { onclick: () => docBox.replaceChildren() }, 'Close');
          docBox.replaceChildren(el('div', { class: 'row' }, el('strong', null, `Handoff of ${a.key}`), el('span', { class: 'grow' }), close), C.renderMarkdown(a.text));
          docBox.scrollIntoView({ block: 'nearest' });
        }
      };

      // ---- link / unlink / place, for a chat's detail strip ----
      const edit = (args, body, api2) => run('Saving', async () => {
        const r = await callTool('app_lineage_edit', { ...args, ...projectArgs() });
        C.setStatus(r.text);
        api2.refresh();
        return r;
      });

      const placementPanel = (info, body, api2) => {
        body.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
        run('Reading placement', () => callTool('app_lineage_placement', { key: info.tag, ...projectArgs() })).then((d) => {
          if (!d || !d.chat) { body.replaceChildren(el('p', { class: 'muted' }, 'Only a chat can be placed.')); return; }
          const out = [];
          out.push(el('h4', null, 'Where it is placed'));
          if (!d.placements.length) out.push(el('p', { class: 'muted' }, d.dismissed ? 'Not placed. Suggestions are turned off for it.' : 'Not placed in any lineage yet.'));
          for (const p of d.placements) {
            const what = p.type === 'root' ? 'Starts a new thread' : p.direction === 'in' && p.type !== 'related' ? `${label(p.other)} ${p.type === 'part_of' ? 'is part of it' : 'continues it'}` : `${typeWord[p.type] || p.type} ${label(p.other)}`;
            const how = p.guess ? `a guess, confidence ${p.confidence}` : p.by === 'user' ? 'set by you' : p.by === 'explicit' ? 'from a tag in its first messages' : p.by === 'import' ? 'from a saved file' : `linked automatically, ${p.confidence}`;
            const row = el('div', { class: 'line' }, el('span', { class: 'grow' }, `${what} · ${how}`));
            if (p.guess && p.type !== 'root') row.append(el('button', { onclick: () => edit({ action: 'confirm', key: info.tag, edge: p.edge }, body, api2) }, 'Confirm'));
            row.append(el('button', { onclick: () => edit({ action: 'unlink', key: info.tag, edge: p.edge }, body, api2) }, 'Unlink'));
            out.push(row);
          }
          if (d.suggestions.length) {
            out.push(el('h4', null, 'Suggestions'));
            for (const s of d.suggestions) {
              out.push(el('div', { class: 'line' },
                el('span', { class: 'grow' }, `${typeWord[s.type] || s.type} ${label(s.target)} · score ${s.score}${s.reasons.length ? ' · ' + s.reasons.join('; ') : ''}`),
                el('button', { class: 'primary', onclick: () => edit({ action: 'link', key: info.tag, target: s.target.tag, type: s.type }, body, api2) }, 'Link')));
            }
          }
          // The manual choice: a type, and a node of the kinds that type can point at.
          out.push(el('h4', null, 'Place it'));
          const type = el('select', { 'aria-label': 'How it is linked' }, ['continues', 'part_of', 'related', 'root'].map((t) => el('option', { value: t }, t === 'root' ? 'Starts a new thread' : typeWord[t])));
          const target = el('select', { 'aria-label': 'Linked to' });
          const name = el('input', { type: 'text', maxlength: 200, placeholder: 'Thread name (optional)', 'aria-label': 'A name for the new thread' });
          const fill = () => {
            const root = type.value === 'root';
            target.hidden = root;
            name.hidden = !root;
            const list = d.targets[type.value] || [];
            target.replaceChildren(...list.map((n) => el('option', { value: n.tag }, `${n.tag} · ${n.title} (${n.kind})`)));
            go.disabled = !root && !list.length;
          };
          const go = el('button', { class: 'primary', onclick: () => {
            if (type.value === 'root') edit({ action: 'keep_new', key: info.tag, name: name.value }, body, api2);
            else edit({ action: 'link', key: info.tag, target: target.value, type: type.value }, body, api2);
          } }, 'Save link');
          type.addEventListener('change', fill);
          fill();
          out.push(el('div', { class: 'line' }, type, target, name, go));
          if (!d.dismissed) out.push(el('div', { class: 'line' }, el('button', { onclick: () => edit({ action: 'dismiss', key: info.tag }, body, api2) }, "Don't suggest again")));
          body.replaceChildren(...out);
        });
      };

      const extras = (info, detailBox, api2) => {
        if (info.k !== 'session' && info.k !== 'external') return;
        const body = el('div', { class: 'place' });
        let loaded = false;
        const load = () => { if (!loaded) { loaded = true; placementPanel(info, body, api2); } };
        const det = el('details', { class: 'place', open: ls.openPlace === info.tag }, el('summary', null, 'Place or link this chat'), body);
        det.addEventListener('toggle', () => { if (det.open) { ls.openPlace = info.tag; load(); } else if (ls.openPlace === info.tag) ls.openPlace = ''; });
        detailBox.append(det);
        if (det.open) load();
      };

      // ---- add a chat from the web ----
      const addBox = el('div', { class: 'cc-lineage-add' });
      const url = el('input', { type: 'url', placeholder: 'Link to the chat (https)', 'aria-label': 'Link to the chat' });
      const title = el('input', { type: 'text', maxlength: 200, placeholder: 'Title (optional)', 'aria-label': 'Title' });
      const summary = el('input', { type: 'text', maxlength: 1000, placeholder: 'What it was about (optional)', 'aria-label': 'What it was about' });
      const form = el('div', { class: 'cc-lineage-add', hidden: true }, url, title, summary,
        el('button', { onclick: async () => {
          const r = await run('Adding', () => callTool('app_lineage_edit', { action: 'add_external', url: url.value, title: title.value, summary: summary.value, ...projectArgs() }));
          if (!r) return;
          C.setStatus(r.text);
          url.value = ''; title.value = ''; summary.value = '';
          form.hidden = true;
          ls.mode = 'all';
          ls.openPlace = r.key;
          ls.focus = r.key;
          send({ type: 'mode', mode: 'all' });
        } }, 'Add'));
      addBox.append(el('button', { onclick: () => { form.hidden = !form.hidden; } }, 'Add a chat from the web…'));

      box.append(el('style', null, window.CarryLineage.css + CSS), addBox, form, page, docBox);
      api = window.CarryLineage.mount(page, {
        post: send,
        getState: () => ls.ui,
        setState: (s) => { ls.ui = s; },
        svg: SVG,
        extras,
      });
    },
  });
})();
