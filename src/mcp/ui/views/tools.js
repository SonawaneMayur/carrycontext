// Decisions & tools tab: decision log, PR description, secret audit and storage.
// DOM built with C.el only; everything from the server is shown as text.
(() => {
  const C = window.CarryContext;
  const { el } = C;
  const MB = (n) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  const BADGE = { verified: 'verified', changed: 'changed', unverified: 'unverified' };

  C.addView({
    id: 'tools',
    label: 'Decisions & tools',
    render(box) {
      const section = (title, ...kids) => { const s = el('div', { class: 'panel' }, el('h2', null, title), ...kids); box.append(s); return s; };
      const args = () => C.projectArgs();

      // Decisions
      const decisions = el('div');
      const loadDecisions = () => C.run('Loading decisions', async () => {
        const r = await C.callTool('app_decisions', args());
        const parts = (r.logs || []).map((l) => el('p', null, el('strong', null, l.branch || '(no branch)'), ' ', el('span', { class: 'badge', title: l.reason || '' }, BADGE[l.status] || 'unverified'), ' ', el('span', { class: 'muted' }, `${l.count} entries${l.reason ? ` · ${l.reason}` : ''}`)));
        const list = (r.entries || []).map((e) => el('li', null, e.text, ' ', el('span', { class: 'muted' }, [e.branch, `#${e.seq}`, (e.ts || '').slice(0, 10), e.source].filter(Boolean).join(' · '))));
        decisions.replaceChildren(...(parts.length ? parts : [el('p', { class: 'muted' }, 'No decisions logged yet.')]), el('ul', null, list));
      });
      section('Decisions', el('div', { class: 'row' }, el('button', { onclick: loadDecisions }, 'Refresh')), decisions);

      // PR description
      const prOut = el('div');
      section('PR description', el('div', { class: 'row' }, el('button', { onclick: () => C.run('Building', async () => {
        const r = await C.callTool('app_pr_description', args());
        const copyArea = el('div');
        prOut.replaceChildren(el('div', { class: 'row' }, el('button', { onclick: () => C.copyText(r.text, copyArea) }, 'Copy'), el('span', { class: 'muted' }, r.branch ? `branch ${r.branch}` : '')), copyArea, C.renderMarkdown(r.text));
      }) }, 'Generate for the current branch')), prOut);

      // Secret audit
      const auditOut = el('div');
      section('Secret audit', el('div', { class: 'row' }, el('button', { onclick: () => C.run('Auditing', async () => {
        const r = await C.callTool('app_secret_audit', args());
        const head = r.distinct ? `${r.distinct} distinct secrets in ${r.occurrences} places (${r.filesScanned} files checked). Rotate them first.` : `No secrets found (${r.filesScanned} files checked).`;
        auditOut.replaceChildren(el('p', null, head), ...(r.secrets || []).map((s) => el('details', null,
          el('summary', null, `${s.id} ${s.type} `, el('code', null, s.masked), ` ${s.count}x`),
          el('ul', null, (s.locations || []).map((l) => el('li', null, `${l.source}: ${l.file} line ${l.line}`))))));
      }) }, 'Run audit')), auditOut);

      // Storage
      const storageOut = el('div');
      const showUse = () => C.run('Measuring', async () => {
        const r = await C.callTool('app_storage', args());
        const b = r.bytes || {};
        storageOut.replaceChildren(
          el('p', null, `The store holds ${MB(r.total)} (limit ${MB(r.limit)}).`),
          el('ul', null, [['Latest handoffs', b.latest], ['Earlier versions', b.versions], ['Compressed versions', b.compressed], ['Archives', b.archives], ['Lineage graph', b.graph], ['Decision logs', b.decisions], ['Backups', b.backups]].map(([n, v]) => el('li', null, `${n}: ${MB(v || 0)}`))),
          el('p', { class: 'muted' }, "A session's latest handoff, the graph, the decision logs and the usage ledger are never removed."),
          el('div', { class: 'row' }, el('button', { onclick: dryRun }, 'Clean up…')),
        );
      });
      const dryRun = () => C.run('Checking what a cleanup would do', async () => {
        const r = await C.callTool('app_storage_cleanup', { confirm: false, ...args() });
        storageOut.append(el('div', { class: 'panel' }, el('h2', null, 'A cleanup would'), el('ul', null, (r.lines || []).map((l) => el('li', null, l))),
          el('div', { class: 'row' },
            el('button', { onclick: () => C.run('Cleaning up', async () => { const d = await C.callTool('app_storage_cleanup', { confirm: true, plan: r.plan, ...args() }); C.setStatus((d.lines || []).slice(-1)[0] || 'Done.'); await showUse(); }) }, 'Confirm clean up'),
            el('button', { onclick: showUse }, 'Cancel'))));
      });
      section('Storage', el('div', { class: 'row' }, el('button', { onclick: showUse }, 'Show storage use')), storageOut);

      loadDecisions();
    },
  });
})();
