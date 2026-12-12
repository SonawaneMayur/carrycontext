// The lineage panel (src/lineageView.js), without VS Code: that its page is locked down, what data
// it sends, what Focus mode shows, what a message can and cannot make it do, and the rows the
// sidebar builds from it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers/env');

const env = sandbox();
const { LineageView, renderHtml, buildGraphData, matchesFilter, handoffFor, sessionLinks, resolveFocus, defaultFocus } = require('../src/lineageView');
const { openGraph } = require('../src/core/graph/store');
const pack = require('../src/core/pack');
const { recordHandoff } = require('../src/core/graph/lineage');
test.after(() => env.cleanup());

const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (n) => new Date(T0 + n * 3600000).toISOString();
const ID = (i) => `0000000${i}-0000-4000-8000-000000000000`;

/** A chain of 8 sessions (each continues the one before), a task and plan, a lone session, and a saved handoff for session 4. */
function project({ title = (i) => `Session ${i}` } = {}) {
  const cwd = env.project();
  const graph = openGraph(cwd, { backfill: false });
  const list = Array.from({ length: 8 }, (_, i) =>
    graph.addNode({
      kind: 'session',
      key: `claude:${ID(i)}`,
      attrs: { provider: i % 2 ? 'codex' : 'claude', sessionId: ID(i), title: title(i), branch: i < 4 ? 'main' : 'feature/x', lastAt: at(i), topics: i === 4 ? ['graph', 'view'] : [] },
    }),
  );
  const ids = list.map((n) => n.id);
  for (const [i, n] of list.entries()) {
    const branch = graph.addNode({ kind: 'branch', key: `branch:${i < 4 ? 'main' : 'feature/x'}`, attrs: { name: i < 4 ? 'main' : 'feature/x' } });
    graph.addEdge({ from: n.id, to: branch.id, type: 'on_branch' });
  }
  for (let i = 1; i < ids.length; i++) graph.addEdge({ from: ids[i], to: ids[i - 1], type: 'continues', by: i === 3 ? 'auto' : 'explicit', confidence: i === 3 ? 0.7 : 1 });
  const plan = graph.addNode({ kind: 'plan', key: 'plan:p', attrs: { planId: 'p', title: 'The plan', status: 'active', created: '2026-12-09' } });
  const task = graph.addNode({ kind: 'task', key: 'task:p:T1', attrs: { plan: plan.id, taskId: 'T1', title: 'First task', status: 'ready' } });
  graph.addEdge({ from: task.id, to: plan.id, type: 'part_of', by: 'import' });
  graph.addEdge({ from: ids[4], to: task.id, type: 'part_of', by: 'auto', confidence: 0.9 });
  const lone = graph.addNode({ kind: 'session', key: `claude:${ID(9)}`, attrs: { provider: 'gemini', sessionId: ID(9), title: 'Lone chat', branch: 'main', lastAt: at(20) } });
  const file = path.join(cwd, '.carrycontext', 'handoffs', 'claude-session-4--x.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# Handoff\n');
  const handoff = graph.addNode({ kind: 'handoff', key: 'handoff:handoffs/claude-session-4--x.md', attrs: { file: 'handoffs/claude-session-4--x.md', at: at(5), session: ids[4] } });
  graph.addEdge({ from: handoff.id, to: ids[4], type: 'handoff_of' });
  return { cwd, graph, ids, plan, task, lone, file, handoff };
}

/** A view on a fake webview, with the calls its dependencies got. */
function view(cwd, deps = {}) {
  const calls = { opened: [], copied: [], resumed: [], logged: [] };
  const posted = [];
  const v = new LineageView({
    cwd: () => cwd,
    openFile: (f) => calls.opened.push(f),
    copy: (t) => calls.copied.push(t),
    resume: (t) => calls.resumed.push(t),
    canResume: () => false,
    log: (l) => calls.logged.push(l),
    ...deps,
  });
  let handler;
  const webview = { options: null, html: '', postMessage: (m) => posted.push(m), onDidReceiveMessage: (fn) => (handler = fn) };
  v.attach(webview);
  return { v, webview, posted, calls, send: (m) => handler(m), last: (type) => posted.filter((m) => m.type === type).pop() };
}

// ── the page ───────────────────────────────────────────────────────────────────────────────────

test('the page is locked down: nonce\'d script and style only, no network, no inline handlers', () => {
  const html = renderHtml('abc123');
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  assert.equal(csp, "default-src 'none'; style-src 'nonce-abc123'; script-src 'nonce-abc123';");
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}\//i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handlers');
  assert.doesNotMatch(html, /<(link|img|iframe|object|embed|base|form)\b|\b(src|href|srcset|action|style)\s*=/i, 'nothing loaded from anywhere, no inline style attributes');
  assert.equal((html.match(/<script/g) || []).length, 1);
  assert.equal((html.match(/<style/g) || []).length, 1);
  assert.ok(html.split('nonce="abc123"').length === 3, 'both the script and the style carry the nonce');
  assert.doesNotMatch(html, /\$\{/, 'no template left unfilled');
});

test('chat-derived text only ever goes in with textContent: the page never builds HTML', () => {
  const script = renderHtml('n').split('<script')[1];
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|createContextualFragment|setAttribute\(\s*['"]style|srcdoc|DOMParser|\.href\s*=|location\s*=|fetch\s*\(|XMLHttpRequest|WebSocket|importScripts/);
  assert.match(script, /textContent/);
  // Every value that came from a chat goes through el(…, text) or textContent: check the three shapes used.
  for (const use of ['el(\'div\', \'head\', i.t)', 't.textContent = clip(i.t', 'tip.textContent = tipText(']) assert.ok(script.includes(use), use);
});

test('a hostile title travels as data and never reaches the page source', () => {
  const evil = '<img src=x onerror=alert(1)></script><script>alert(2)</script>';
  const { cwd } = project({ title: (i) => (i === 4 ? evil : `Session ${i}`) });
  const { webview, send, last } = view(cwd);
  return send({ type: 'ready', mode: 'all' }).then(() => {
    const data = last('graph');
    assert.ok(Object.values(data.nodes).some((n) => n.t === evil), 'the text is carried as data');
    assert.ok(!webview.html.includes('onerror'), 'the page itself has none of it');
    assert.equal(webview.html, renderHtml(webview.html.match(/nonce-([^']+)'/)[1]), 'the page does not depend on the data at all');
  });
});

test('the page is attached with scripts on and no local resources', () => {
  const { webview } = view(env.project());
  assert.deepEqual(webview.options, { enableScripts: true, localResourceRoots: [] });
  assert.match(webview.html, /^<!doctype html>/);
});

test('the filter the page runs is this file\'s matchesFilter, copied in', () => {
  assert.ok(renderHtml('n').includes(matchesFilter.toString()));
  const i = { k: 'session', t: 'Fix the Login bug', tag: 'cc-abc123', p: 'claude', b: 'feature/x', tp: ['auth', 'login'] };
  const none = { kind: '', provider: '', branch: '', topic: '', text: '' };
  assert.equal(matchesFilter(i, none), true);
  assert.equal(matchesFilter(i, { ...none, kind: 'session' }), true);
  assert.equal(matchesFilter(i, { ...none, kind: 'task' }), false);
  assert.equal(matchesFilter(i, { ...none, provider: 'codex' }), false);
  assert.equal(matchesFilter(i, { ...none, branch: 'feature/x' }), true);
  assert.equal(matchesFilter(i, { ...none, topic: 'auth' }), true);
  assert.equal(matchesFilter(i, { ...none, topic: 'pay' }), false);
  assert.equal(matchesFilter(i, { ...none, text: 'LOGIN' }), true, 'a title word, any case');
  assert.equal(matchesFilter(i, { ...none, text: 'cc-abc' }), true, 'part of a tag');
  assert.equal(matchesFilter(i, { ...none, text: 'zzz' }), false);
  assert.equal(matchesFilter(i, { kind: 'session', provider: 'claude', branch: 'feature/x', topic: 'login', text: 'fix' }), true, 'all of them together');
  assert.equal(matchesFilter(i, { kind: 'session', provider: 'claude', branch: 'main', topic: 'login', text: 'fix' }), false);
  assert.equal(matchesFilter({ k: 'stub', t: '+2 earlier', tag: '', p: '', b: '', tp: [] }, { ...none, provider: 'codex' }), true, 'a stub is never filtered out');
});

// ── the data ───────────────────────────────────────────────────────────────────────────────────

test('Focus mode shows the node and 2 steps each way, with "+N earlier" and "+N later" stubs', () => {
  const { graph, ids } = project();
  const { data, shown, stubs } = buildGraphData(graph, { mode: 'focus', focus: ids[4] });
  assert.equal(shown, 'focus');
  assert.equal(data.depth, 2);
  const real = Object.keys(data.nodes).filter((id) => !id.startsWith('stub:'));
  assert.ok(ids.slice(2, 7).every((id) => real.includes(id)), 'two steps each way');
  assert.ok(!real.includes(ids[1]) && !real.includes(ids[7]), 'nothing further');
  assert.deepEqual(stubs.map((s) => [s.direction, s.anchor, s.count]).sort(), [['earlier', ids[2], 2], ['later', ids[6], 1]].sort());
  assert.equal(data.nodes[stubs.find((s) => s.direction === 'earlier').id].t, '+2 earlier');
  assert.equal(data.focus, ids[4]);
  assert.deepEqual(data.nodes[ids[4]], { k: 'session', t: 'Session 4', tag: ids[4], p: 'claude', b: 'feature/x', at: at(4), tp: ['graph', 'view'], s: '', x: 0 });
});

test('the whole graph, the filter choices, the unplaced lane, and an empty graph', () => {
  const { graph, ids, lone } = project();
  const { data } = buildGraphData(graph, { mode: 'all', focus: ids[4] });
  assert.equal(data.mode, 'all');
  assert.equal(data.focus, '', 'no focus ring in the whole graph');
  assert.equal(data.rows.length, 8 + 2 + 1, 'sessions, task and plan, and the lone session');
  assert.deepEqual(data.filters, { branches: ['feature/x', 'main'], providers: ['claude', 'codex', 'gemini'], kinds: ['plan', 'session', 'task'], topics: ['graph', 'view'] });
  const row = data.rows.find((r) => r[0] === lone.id);
  assert.deepEqual(row.slice(2), [1], 'flagged unplaced');
  assert.equal(data.rows[data.rows.length - 1][0], lone.id, 'at the bottom');
  assert.ok(data.lanes.some((l) => l.label === 'Unplaced'));
  assert.equal(data.empty, '');
  assert.ok(data.edges.every((e) => data.nodes[e.c] && data.nodes[e.p] && e.pts.length >= 2));

  const empty = buildGraphData(openGraph(env.project(), { backfill: false }), { mode: 'focus', focus: '' });
  assert.equal(empty.shown, 'all');
  assert.match(empty.data.empty, /No lineage recorded yet/);
  assert.deepEqual(empty.data.rows, []);
});

test('with nothing asked for, the newest session is shown (or the newest plan when there are no sessions)', () => {
  const { graph, lone } = project();
  assert.equal(defaultFocus(graph), lone.id);
  const onlyPlan = openGraph(env.project(), { backfill: false });
  const plan = onlyPlan.addNode({ kind: 'plan', key: 'plan:q', attrs: { planId: 'q', title: 'Q', created: '2026-12-09' } });
  assert.equal(defaultFocus(onlyPlan), plan.id);
  assert.equal(defaultFocus(openGraph(env.project(), { backfill: false })), '');
});

test('a tag names a node to show: a handoff stands for its session, and things that are not lineage are nothing', () => {
  const { graph, ids, handoff, plan } = project();
  assert.equal(resolveFocus(graph, ids[2]), ids[2]);
  assert.equal(resolveFocus(graph, handoff.id), ids[4]);
  assert.equal(resolveFocus(graph, plan.id), plan.id);
  assert.equal(resolveFocus(graph, 'cc-zzzzzz'), '');
  assert.equal(resolveFocus(graph, 'branch:main'), '');
});

// ── messages ───────────────────────────────────────────────────────────────────────────────────

test('the page asks for its data, then Focus here, stubs and the scope toggle change what it gets', async () => {
  const { cwd, ids } = project();
  const { v, posted, send, last } = view(cwd);
  v.show(ids[4]);
  assert.equal(posted.length, 0, 'nothing is sent before the page is ready');
  await send({ type: 'ready' });
  let g = last('graph');
  assert.deepEqual([g.mode, g.focus], ['focus', ids[4]]);

  const earlier = Object.keys(g.nodes).find((id) => id.startsWith('stub:earlier:'));
  await send({ type: 'expand', key: earlier });
  g = last('graph');
  assert.ok(Object.keys(g.nodes).includes(ids[0]) && Object.keys(g.nodes).includes(ids[1]), 'two more steps back');
  assert.ok(!Object.keys(g.nodes).some((id) => id.startsWith('stub:earlier:')), 'the stub is gone');

  await send({ type: 'focus', key: ids[1] });
  g = last('graph');
  assert.equal(g.focus, ids[1]);
  assert.deepEqual(Object.keys(g.nodes).filter((id) => !id.startsWith('stub:')).sort(), ids.slice(0, 4).sort(), 'two steps each way from the new node, and the expansion was reset');

  await send({ type: 'mode', mode: 'all' });
  assert.equal(last('graph').mode, 'all');
  await send({ type: 'mode', mode: 'banana' });
  assert.equal(last('graph').mode, 'all', 'an unknown scope is ignored');
  await send({ type: 'focus', key: ids[6] });
  assert.equal(last('graph').mode, 'focus', 'Focus here leaves the whole-graph view');
  await send({ type: 'refresh' });
  assert.equal(last('graph').focus, ids[6]);
});

test('show(tag): a tag, a handoff tag or a row from the sidebar; anything else is ignored', async () => {
  const { cwd, ids, handoff } = project();
  const { v, send, last } = view(cwd);
  await send({ type: 'ready', mode: 'all' });
  assert.equal(last('graph').mode, 'all', 'the page may bring back the scope it had');
  v.show(ids[2]);
  assert.deepEqual([last('graph').mode, last('graph').focus], ['focus', ids[2]], 'showing a node means Focus on it');
  v.show(handoff.id);
  assert.equal(last('graph').focus, ids[4]);
  for (const bad of ['cc-zzzzzz', 'not a tag', '../../etc/passwd', undefined, null, 5, {}, ['cc-abc123']]) {
    v.show(bad);
    assert.equal(last('graph').focus, ids[4], `ignored: ${JSON.stringify(bad)}`);
  }
});

test('a made-up key, file path or command in a message is ignored', async () => {
  const { cwd, ids, file } = project();
  const { v, send, calls, posted } = view(cwd, { canResume: () => true });
  await send({ type: 'ready' });
  v.show(ids[4]);
  await send({ type: 'select', key: ids[4] });
  const before = posted.length;
  const hostile = [
    { type: 'open', key: file },
    { type: 'open', key: '/etc/passwd' },
    { type: 'open', file: '/etc/passwd' },
    { type: 'open', path: file, key: 'cc-zzzzzz' },
    { type: 'open', key: ids[0] + '/../../x' },
    { type: 'open', key: ['cc-abc123'] },
    { type: 'open', key: ids[7] }, // a real node, but not on the page in Focus mode
    { type: 'resume', key: ids[7] },
    { type: 'copy', key: 'rm -rf /' },
    { type: 'copy', key: ids[7] },
    { type: 'run', command: 'workbench.action.quit' },
    { type: 'command', command: 'workbench.action.quit', key: ids[4] },
    { type: 'expand', key: 'stub:earlier:cc-zzzzzz' },
    { type: 'expand', key: ids[4] },
    { type: 'focus', key: 'cc-zzzzzz' },
    { type: 'mode', mode: '../../x' },
    { type: 5 },
    { key: ids[4] },
    {},
    null,
    undefined,
    'open',
    7,
  ];
  for (const m of hostile) await send(m);
  assert.deepEqual(calls.opened, []);
  assert.deepEqual(calls.copied, []);
  assert.deepEqual(calls.resumed, []);
  assert.deepEqual(calls.logged, []);
  assert.equal(posted.length, before, 'no reply, no error, no new data');
});

test('Open handoff opens the newest saved file that is still there, only from inside the store', async () => {
  const { cwd, graph, ids, file } = project();
  const { v, send, calls, last } = view(cwd);
  await send({ type: 'ready' });
  v.show(ids[4]);
  await send({ type: 'select', key: ids[4] });
  assert.deepEqual(last('detail'), { type: 'detail', key: ids[4], hasHandoff: true, missing: false, canResume: false });
  await send({ type: 'open', key: ids[4] });
  assert.deepEqual(calls.opened, [file]);

  // A session with none: said so, nothing opened.
  await send({ type: 'select', key: ids[3] });
  assert.equal(last('detail').hasHandoff, false);
  await send({ type: 'open', key: ids[3] });
  assert.equal(last('error').text, 'No handoff was saved for this one.');

  // The file was pruned: the graph still names it. An older version is used if there is one.
  const old = path.join(cwd, '.carrycontext', 'handoffs', 'claude-session-4--old.md');
  fs.writeFileSync(old, '# old');
  const oldNode = graph.addNode({ kind: 'handoff', key: 'handoff:handoffs/claude-session-4--old.md', attrs: { file: 'handoffs/claude-session-4--old.md', at: at(1), session: ids[4] } });
  graph.addEdge({ from: oldNode.id, to: ids[4], type: 'handoff_of' });
  fs.rmSync(file);
  await send({ type: 'open', key: ids[4] });
  assert.deepEqual(calls.opened, [file, old], 'the older one that still exists');
  fs.rmSync(old);
  await send({ type: 'select', key: ids[4] });
  assert.deepEqual([last('detail').hasHandoff, last('detail').missing], [false, true], 'saved once, gone now');
  await send({ type: 'open', key: ids[4] });
  assert.equal(last('error').text, 'That handoff file is no longer saved.');
  assert.equal(calls.opened.length, 2);
});

test('Open handoff finds a handoff the storage tiers compressed or archived, and nothing outside the store', async () => {
  const { cwd, graph, ids, file } = project();
  const { v, send, calls, last } = view(cwd);
  await send({ type: 'ready' });
  const store = path.join(cwd, '.carrycontext');

  // Compressed in place: the graph still names the .md, the .md.gz is opened.
  pack.compressHandoff(file);
  v.show(ids[4]);
  await send({ type: 'select', key: ids[4] });
  assert.deepEqual([last('detail').hasHandoff, last('detail').missing], [true, false]);
  await send({ type: 'open', key: ids[4] });
  assert.deepEqual(calls.opened, [`${file}.gz`]);

  // Archived with the rest of a finished branch: opened by its archive address, with its text.
  const name = 'claude-session-5--y.md';
  const handoffs = path.join(store, 'handoffs');
  const branchFile = path.join(handoffs, 'feature__x', name);
  fs.mkdirSync(path.dirname(branchFile), { recursive: true });
  fs.writeFileSync(branchFile, '# Handoff\n\nArchived pelicans.\n');
  const node = graph.addNode({ kind: 'handoff', key: `handoff:handoffs/feature__x/${name}`, attrs: { file: `handoffs/feature__x/${name}`, at: at(6), session: ids[5] } });
  graph.addEdge({ from: node.id, to: ids[5], type: 'handoff_of' });
  pack.addToArchive(handoffs, 'feature__x', [{ file: name, at: Date.now(), meta: {}, text: fs.readFileSync(branchFile, 'utf8') }]);
  fs.rmSync(branchFile);
  v.show(ids[5]);
  await send({ type: 'open', key: ids[5] });
  const address = calls.opened[1];
  assert.equal(address, `${pack.archivePath(handoffs, 'feature__x')}#${name}`);
  assert.match(pack.readHandoffText(address), /Archived pelicans/);

  // The same lookup, directly: every form, and never a path outside the store's handoffs folder.
  assert.equal(pack.findHandoff(store, 'handoffs/claude-session-4--x.md'), `${file}.gz`);
  assert.equal(pack.findHandoff(store, `handoffs/feature__x/${name}`), address);
  for (const bad of ['handoffs/feature__x/not-there.md', 'handoffs/../../README.md', '../outside.md', '/etc/passwd.md', 'handoffs/x.txt', '', undefined]) {
    assert.equal(pack.findHandoff(store, bad), null, String(bad));
  }
});

test('Open handoff walks a session\'s versions newest first, to the newest one still saved in any form', () => {
  const { cwd, graph, ids } = project();
  const dir = path.join(cwd, '.carrycontext', 'handoffs', 'main');
  fs.mkdirSync(dir, { recursive: true });
  const files = [1, 2, 3].map((n) => path.join(dir, `claude-walk--v${n}.md`));
  for (const f of files) {
    fs.writeFileSync(f, '# v');
    recordHandoff(graph, { cwd, file: f, sessions: [ids[1]] });
  }
  const node = graph.handoffOf(ids[1]);
  assert.deepEqual(node.attrs.versions.map((v) => path.basename(v.file)), ['claude-walk--v3.md', 'claude-walk--v2.md', 'claude-walk--v1.md'], 'one node, its versions newest first');
  assert.equal(handoffFor(graph, cwd, ids[1]).file, files[2]);
  fs.rmSync(files[2]);
  assert.equal(handoffFor(graph, cwd, ids[1]).file, files[1], 'the latest is gone: the version before it');
  pack.compressHandoff(files[1]);
  assert.equal(handoffFor(graph, cwd, ids[1]).file, `${files[1]}.gz`, 'compressed');
  fs.rmSync(`${files[1]}.gz`);
  fs.rmSync(files[0]);
  assert.deepEqual(handoffFor(graph, cwd, ids[1]), { file: '', missing: true });
});

test('a handoff node that names a file outside the store is never opened', async () => {
  const { cwd, graph, ids } = project();
  const outside = path.join(cwd, 'secret.txt');
  fs.writeFileSync(outside, 'x');
  for (const [i, bad] of ['../secret.txt', '../../secret.txt', outside, 'handoffs/../../secret.txt'].entries()) {
    const n = graph.addNode({ kind: 'handoff', key: `handoff:evil-${i}`, attrs: { file: bad, at: at(50 + i), session: ids[2] } });
    graph.addEdge({ from: n.id, to: ids[2], type: 'handoff_of' });
  }
  assert.deepEqual(handoffFor(graph, cwd, ids[2]), { file: '', missing: true });
  const { v, send, calls } = view(cwd);
  await send({ type: 'ready' });
  v.show(ids[2]);
  await send({ type: 'open', key: ids[2] });
  assert.deepEqual(calls.opened, []);
});

test('Resume only exists when T2\'s command does, and only for a session; Copy tag copies the key', async () => {
  const { cwd, ids, task } = project();
  let can = false;
  const { v, send, calls, last } = view(cwd, { canResume: () => can });
  await send({ type: 'ready' });
  v.show(ids[4]);
  await send({ type: 'select', key: ids[4] });
  assert.equal(last('detail').canResume, false);
  await send({ type: 'resume', key: ids[4] });
  assert.deepEqual(calls.resumed, [], 'no command, no resume, even if asked');

  can = true;
  await send({ type: 'select', key: ids[4] });
  assert.equal(last('detail').canResume, true);
  await send({ type: 'resume', key: ids[4] });
  assert.deepEqual(calls.resumed, [ids[4]]);
  await send({ type: 'select', key: task.id });
  assert.equal(last('detail').canResume, false, 'a task is not resumed');
  await send({ type: 'resume', key: task.id });
  assert.deepEqual(calls.resumed, [ids[4]]);

  await send({ type: 'copy', key: ids[4] });
  assert.deepEqual(calls.copied, [ids[4]]);

  const noResume = view(cwd, { resume: undefined, canResume: () => true });
  await noResume.send({ type: 'ready' });
  noResume.v.show(ids[4]);
  await noResume.send({ type: 'select', key: ids[4] });
  assert.equal(noResume.last('detail').canResume, false);
});

test('errors reach the page, not the extension host', async () => {
  const { cwd, ids } = project();
  const boom = view(cwd, { graph: () => { throw new Error('graph is unreadable'); } });
  await boom.send({ type: 'ready' });
  assert.deepEqual(boom.last('error'), { type: 'error', text: 'graph is unreadable' });
  assert.match(boom.calls.logged[0], /\[error\] lineage: Error: graph is unreadable/);
  const none = view(undefined);
  await none.send({ type: 'ready' });
  assert.match(none.last('error').text, /Open a folder/);
  const { v, send, last } = view(cwd);
  await send({ type: 'ready' });
  v.detach();
  assert.equal(v.ready, false);
  v.show(ids[1]); // after the panel closed: nothing to post to, nothing thrown
  assert.ok(last('graph'));
});

// ── the sidebar's rows ─────────────────────────────────────────────────────────────────────────

test('sessionLinks: continued from, continued in, task and related, as plain data', () => {
  const { graph, ids, task } = project();
  const mid = sessionLinks(graph, ids[2]);
  assert.deepEqual([mid.parent.tag, mid.parent.title, mid.parent.fork], [ids[1], 'Session 1', false]);
  assert.deepEqual(mid.children.map((c) => c.tag), [ids[3]]);
  assert.equal(mid.task, null);
  assert.ok(mid.related.length > 0, 'same branch');
  assert.deepEqual(mid.related[0].reasons, ['same branch']);

  const withTask = sessionLinks(graph, ids[4]);
  assert.deepEqual([withTask.task.tag, withTask.task.taskId, withTask.task.title, withTask.task.plan], [task.id, 'T1', 'First task', 'The plan']);

  graph.addNode({ kind: 'session', key: `claude:${ID(8)}`, attrs: { provider: 'claude', sessionId: ID(8), title: 'Side branch', branch: 'spike', lastAt: at(9) } });
  const side = graph.findBySession('claude', ID(8)).id;
  graph.addEdge({ from: side, to: ids[2], type: 'forks' });
  const forked = sessionLinks(graph, ids[2]);
  assert.deepEqual(forked.children.map((c) => c.tag), [side, ids[3]], 'newest first, forks too');
  assert.equal(sessionLinks(graph, side).parent.fork, true);

  const lone = sessionLinks(graph, graph.findBySession('claude', ID(9)).id);
  assert.deepEqual([lone.parent, lone.children, lone.task], [null, [], null]);
});
