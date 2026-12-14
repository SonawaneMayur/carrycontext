// @ts-check
// The dashboard's Lineage tab: one page script shared with VS Code, the app_lineage tool that runs
// the same message handling as the VS Code panel, and the placement tools (link, unlink, confirm,
// dismiss, new thread, a chat from the web). No path leaves the server, and ids are checked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { sandbox } = require('./helpers/env');

const env = sandbox();
const { createServer, appHtml } = require('../src/mcp/server');
const { openGraph } = require('../src/core/graph/store');
test.after(() => env.cleanup());

const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (n) => new Date(T0 + n * 3600000).toISOString();
const ID = (i) => `0000000${i}-0000-4000-8000-000000000000`;

/** Eight chained sessions (the 4th continues the 3rd only by a guess), a plan with a task, a lone session and a saved handoff. */
function project() {
  const cwd = env.project();
  const graph = openGraph(cwd, { backfill: false });
  const list = Array.from({ length: 8 }, (_, i) => graph.addNode({ kind: 'session', key: `claude:${ID(i)}`, attrs: { provider: 'claude', sessionId: ID(i), title: `Session ${i}`, branch: 'main', lastAt: at(i) } }));
  const ids = list.map((n) => n.id);
  for (let i = 1; i < ids.length; i++) graph.addEdge({ from: ids[i], to: ids[i - 1], type: 'continues', by: i === 3 ? 'auto' : 'explicit', confidence: i === 3 ? 0.7 : 1 });
  const plan = graph.addNode({ kind: 'plan', key: 'plan:p', attrs: { planId: 'p', title: 'The plan', created: '2026-12-09' } });
  const task = graph.addNode({ kind: 'task', key: 'task:p:T1', attrs: { plan: plan.id, taskId: 'T1', title: 'First task', status: 'ready' } });
  graph.addEdge({ from: task.id, to: plan.id, type: 'part_of', by: 'import' });
  const lone = graph.addNode({ kind: 'session', key: `claude:${ID(9)}`, attrs: { provider: 'gemini', sessionId: ID(9), title: 'Lone chat', branch: 'main', lastAt: at(20) } });
  const file = path.join(cwd, '.carrycontext', 'handoffs', 'claude-session-2--x.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# Handoff of session two\n');
  const handoff = graph.addNode({ kind: 'handoff', key: 'handoff:handoffs/claude-session-2--x.md', attrs: { file: 'handoffs/claude-session-2--x.md', at: at(5), session: ids[2] } });
  graph.addEdge({ from: handoff.id, to: ids[2], type: 'handoff_of' });
  return { cwd, graph, ids, plan, task, lone };
}

const call = (srv, name, args) => srv['tools/call']({ name, arguments: args });
const server = (cwd) => createServer({ cwd, version: 't', app: true });
const ok = async (srv, name, args) => {
  const r = await call(srv, name, args);
  assert.ok(!r.isError, JSON.stringify(r));
  return r.structuredContent;
};
const fails = async (srv, name, args) => assert.equal((await call(srv, name, args)).isError, true, `${name} ${JSON.stringify(args)}`);

test('lineage tab: the tools are dashboard-only, and only the dashboard server has them', () => {
  const { cwd } = project();
  const names = ['app_lineage', 'app_lineage_placement', 'app_lineage_edit'];
  const tools = Object.fromEntries(server(cwd)['tools/list']({}).tools.map((t) => [t.name, t]));
  for (const n of names) assert.deepEqual(tools[n]._meta.ui.visibility, ['app'], n);
  assert.equal(tools.app_lineage_edit.annotations.readOnlyHint, false);
  assert.equal(tools.app_lineage.annotations.readOnlyHint, true);
  const plain = createServer({ cwd, version: 't' })['tools/list']({}).tools.map((t) => t.name);
  for (const n of names) assert.ok(!plain.includes(n), n);
});

test('lineage tab: the page messages of the VS Code view work, statelessly', async () => {
  const { cwd, ids, lone } = project();
  const srv = server(cwd);
  const ready = await ok(srv, 'app_lineage', { type: 'ready', mode: 'all' });
  const graph = ready.posts.find((p) => p.type === 'graph');
  assert.equal(graph.mode, 'all');
  assert.ok(Object.keys(graph.nodes).includes(ids[0]) && Object.keys(graph.nodes).includes(lone.id));
  assert.ok(!JSON.stringify(ready).includes(cwd), 'no project path in the data');

  const focus = await ok(srv, 'app_lineage', { type: 'focus', key: ids[3], mode: 'all', focus: '', expanded: [] });
  assert.equal(focus.state.focus, ids[3]);
  assert.equal(focus.state.mode, 'focus');
  assert.equal(focus.posts[0].mode, 'focus');
  assert.ok(Object.values(focus.posts[0].nodes).some((n) => n.k === 'stub'), 'the chain is longer than two steps');

  const stub = Object.entries(focus.posts[0].nodes).find(([, n]) => n.k === 'stub')[0];
  const expanded = await ok(srv, 'app_lineage', { type: 'expand', key: stub, mode: 'focus', focus: ids[3], expanded: [] });
  assert.equal(expanded.state.expanded.length, 1);
  assert.ok(Object.keys(expanded.posts[0].nodes).length > Object.keys(focus.posts[0].nodes).length - 1);

  const sel = await ok(srv, 'app_lineage', { type: 'select', key: ids[2], mode: 'focus', focus: ids[3] });
  assert.deepEqual(sel.posts[0], { type: 'detail', key: ids[2], hasHandoff: true, missing: false, canResume: true });
  const open = await ok(srv, 'app_lineage', { type: 'open', key: ids[2], mode: 'focus', focus: ids[3] });
  assert.equal(open.action.type, 'open');
  assert.match(open.action.text, /Handoff of session two/);
  const none = await ok(srv, 'app_lineage', { type: 'open', key: ids[3], mode: 'focus', focus: ids[3] });
  assert.equal(none.action, null);
  assert.match(none.posts[0].text, /No handoff|no longer/);
  assert.deepEqual((await ok(srv, 'app_lineage', { type: 'copy', key: ids[2], focus: ids[3] })).action, { type: 'copy', text: ids[2] });
  const resume = await ok(srv, 'app_lineage', { type: 'resume', key: ids[2], focus: ids[3] });
  assert.equal(resume.action.type, 'resume');
  assert.ok(resume.action.provider && resume.action.text.length > 10);

  // A key the page was not given does nothing; bad arguments are refused.
  assert.equal((await ok(srv, 'app_lineage', { type: 'open', key: 'cc-zzzzzz', focus: ids[3] })).action, null);
  await fails(srv, 'app_lineage', { type: 'delete', key: ids[0] });
  assert.equal((await ok(srv, 'app_lineage', { type: 'open', key: '../../etc/passwd', focus: ids[3] })).action, null);
  await fails(srv, 'app_lineage', { type: 'open', key: '../../etc/passwd'.repeat(8) });
  await fails(srv, 'app_lineage', { type: 'ready', mode: 'sideways' });
});

test('lineage tab: link, unlink, confirm, dismiss, new thread, and a chat from the web', async () => {
  const { cwd, ids, lone, task, plan, graph } = project();
  const srv = server(cwd);

  const before = await ok(srv, 'app_lineage_placement', { key: lone.id });
  assert.equal(before.chat, true);
  assert.deepEqual(before.placements, []);
  assert.ok(before.targets.continues.some((n) => n.tag === ids[0]) && before.targets.part_of.some((n) => n.tag === task.id));
  assert.ok(!JSON.stringify(before).includes(cwd));

  // A link it can't make is refused, with the reason from the graph.
  await fails(srv, 'app_lineage_edit', { action: 'link', key: lone.id, target: 'cc-zzzzzz', type: 'continues' });
  await fails(srv, 'app_lineage_edit', { action: 'link', key: lone.id, target: ids[0], type: 'part_of' });
  await fails(srv, 'app_lineage_edit', { action: 'link', key: lone.id, target: lone.id, type: 'continues' });
  await fails(srv, 'app_lineage_edit', { action: 'link', key: task.id, target: ids[0], type: 'continues' });
  await fails(srv, 'app_lineage_edit', { action: 'link', key: lone.id, type: 'continues' });
  await fails(srv, 'app_lineage_edit', { action: 'link', key: lone.id, target: ids[0], type: 'owns' });

  await ok(srv, 'app_lineage_edit', { action: 'link', key: lone.id, target: ids[4], type: 'continues' });
  assert.equal(graph.neighbors(lone.id, { types: ['continues'], direction: 'out' }).length, 1);
  const placed = await ok(srv, 'app_lineage_placement', { key: lone.id });
  assert.equal(placed.placements[0].type, 'continues');
  assert.equal(placed.placements[0].other.tag, ids[4]);

  // Unlink: only an edge that places this chat.
  await fails(srv, 'app_lineage_edit', { action: 'unlink', key: ids[0], edge: placed.placements[0].edge });
  await fails(srv, 'app_lineage_edit', { action: 'unlink', key: lone.id, edge: 'nope' });
  await ok(srv, 'app_lineage_edit', { action: 'unlink', key: lone.id, edge: placed.placements[0].edge });
  assert.equal(graph.neighbors(lone.id, { types: ['continues'], direction: 'out' }).length, 0);

  // A guess is listed as one, and confirming it makes it the user's.
  const guessed = await ok(srv, 'app_lineage_placement', { key: ids[3] });
  const guess = guessed.placements.find((p) => p.guess);
  assert.ok(guess, JSON.stringify(guessed.placements));
  await ok(srv, 'app_lineage_edit', { action: 'confirm', key: ids[3], edge: guess.edge });
  assert.ok((await ok(srv, 'app_lineage_placement', { key: ids[3] })).placements.every((p) => !p.guess));

  await ok(srv, 'app_lineage_edit', { action: 'link', key: lone.id, target: plan.id, type: 'part_of' });
  await ok(srv, 'app_lineage_edit', { action: 'unlink', key: lone.id, edge: (await ok(srv, 'app_lineage_placement', { key: lone.id })).placements[0].edge });
  await ok(srv, 'app_lineage_edit', { action: 'keep_new', key: lone.id, name: 'Payments rework' });
  assert.ok(graph.nodes({ kind: 'thread' }).some((n) => n.attrs.name === 'Payments rework'));
  await ok(srv, 'app_lineage_edit', { action: 'dismiss', key: lone.id });
  assert.equal((await ok(srv, 'app_lineage_placement', { key: lone.id })).dismissed, true);

  // A chat from the web: https only, no credentials; the same link is the same node.
  await fails(srv, 'app_lineage_edit', { action: 'add_external', url: 'http://example.com/c/1' });
  await fails(srv, 'app_lineage_edit', { action: 'add_external', url: 'https://user:pw@example.com/c/1' });
  await fails(srv, 'app_lineage_edit', { action: 'add_external', url: 'not a link' });
  const web = await ok(srv, 'app_lineage_edit', { action: 'add_external', url: 'https://example.com/c/1', title: 'A web chat' });
  assert.equal(graph.getNode(web.key).kind, 'external');
  assert.equal((await ok(srv, 'app_lineage_edit', { action: 'add_external', url: 'https://example.com/c/1' })).key, web.key);
  await ok(srv, 'app_lineage_edit', { action: 'link', key: web.key, target: ids[1], type: 'related' });

  // Not chats: nothing to place.
  assert.equal((await ok(srv, 'app_lineage_placement', { key: task.id })).chat, false);
  await fails(srv, 'app_lineage_edit', { action: 'dismiss', key: plan.id });
  await fails(srv, 'app_lineage_placement', { key: 'cc-zzzzzz' });
});

test('lineage tab: one page script for both hosts, built without HTML or network addresses', () => {
  const html = appHtml();
  assert.ok(html.includes('views/lineage-graph.js') && html.includes('views/lineage.js'));
  assert.ok(html.indexOf('views/lineage-graph.js') < html.indexOf('views/lineage.js'), 'the page script comes before its host');
  const dir = path.join(__dirname, '..', 'src', 'mcp', 'ui', 'views');
  for (const f of ['lineage-graph.js', 'lineage.js']) {
    const code = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(code, /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|https?:\/\//, f);
    assert.doesNotThrow(() => new vm.Script(code), f);
  }
  const shared = require('../src/mcp/ui/views/lineage-graph.js');
  assert.equal(typeof shared.mount, 'function');
  assert.equal(require('../src/lineageView').matchesFilter, shared.matchesFilter, 'VS Code runs the same filter');
  assert.ok(require('../src/lineageView').renderHtml('n').includes(fs.readFileSync(path.join(dir, 'lineage-graph.js'), 'utf8')), 'and the same page script');
});

/** Just enough of a DOM to run the page script: elements with children, attributes, classes and listeners. */
function fakeDom() {
  class El {
    constructor(name) { this.tagName = name; this.children = []; this.attrs = {}; this.listeners = {}; this.style = {}; this.dataset = {}; this._text = ''; this.hidden = false; this.isConnected = true; this.className = ''; this.value = ''; this.scrollTop = 0; this.clientWidth = 600; this.clientHeight = 300; this.offsetWidth = 10; this.offsetHeight = 10; }
    get classList() { const self = this; return { add: (c) => { self.className = `${self.className} ${c}`.trim(); }, toggle: () => {} }; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    append(...n) { for (const c of n) this.children.push(typeof c === 'string' ? Object.assign(new El('#text'), { _text: c }) : c); }
    replaceChildren(...n) { this.children = []; this._text = ''; this.append(...n); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
    closest() { return null; }
    querySelector() { return null; }
    focus() {}
    all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  }
  const document = { createElement: (n) => new El(n), createElementNS: (ns, n) => new El(`${ns}:${n}`), createTextNode: (t) => Object.assign(new El('#text'), { _text: t }), createDocumentFragment: () => new El('#frag') };
  class Option extends El { constructor(text, value) { super('option'); this._text = text; this.value = value; } }
  return { document, Option, El };
}

test('lineage tab: the shared page draws a graph and its detail strip from the data the tool sends', async () => {
  const { cwd, ids } = project();
  const srv = server(cwd);
  const { posts } = await ok(srv, 'app_lineage', { type: 'ready', mode: 'all' });
  const { document, Option } = fakeDom();
  const sent = [];
  const win = { addEventListener() {}, removeEventListener() {}, innerWidth: 800, innerHeight: 600 };
  const ctx = vm.createContext({ document, Option, window: win, requestAnimationFrame: (f) => f(), globalThis: undefined, console });
  ctx.globalThis = ctx;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'ui', 'views', 'lineage-graph.js'), 'utf8'), ctx);
  const box = document.createElement('div');
  const api = win.CarryLineage.mount(box, { post: (m) => sent.push(m), svg: ['http:', '', 'www.w3.org', '2000', 'svg'].join('/'), extras: (i, b) => b.append(`extras for ${i.tag}`) });
  assert.equal(JSON.stringify(sent), JSON.stringify([{ type: 'ready', mode: 'focus' }]));
  api.receive(posts.find((p) => p.type === 'graph'));
  const text = box.textContent;
  assert.ok(text.includes('Session 3') && text.includes('Lone chat'), 'the nodes are drawn');
  assert.ok(text.includes('extras for'), 'the host adds to the detail strip');
  assert.ok(box.all().some((e) => e.tagName.endsWith(':circle')), 'with SVG shapes');
  api.receive({ type: 'error', text: 'Something broke' });
  assert.ok(box.textContent.includes('Something broke'));
  assert.equal(api.selected().startsWith('cc-'), true);
  assert.ok(ids.length);
});
