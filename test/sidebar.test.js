// The panel (src/sidebar.js), run against a stand-in for the VS Code API: which rows it shows,
// in what order and with what labels, and that hover text never shows your home folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const Module = require('module');
const { sandbox, hasGit, git } = require('./helpers/env');
const { writeClaude } = require('./helpers/sessions');

const env = sandbox();
// require('vscode') gets the stand-in, here and in src/. Each test file runs in its own process.
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'vscode' ? require.resolve('./helpers/fakeVscode') : resolve.call(this, request, ...rest);
};
const { TreeItemCollapsibleState: State } = require('vscode');
const { HandoffTree } = require('../src/sidebar');
const { DEFAULTS } = require('../src/core/config');
const h = require('../src/core/handoff');
const { getProvider } = require('../src/providers');
const { openGraph } = require('../src/core/graph/store');
test.after(() => env.cleanup());

const conversations = new Map();
/** Add a request to a Claude session and save a handoff from it. */
async function save(cwd, id, text, { title, branch } = {}) {
  const key = `${cwd}:${id}`;
  if (!conversations.has(key)) conversations.set(key, []);
  const usage = { input_tokens: 0, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  conversations.get(key).push({ role: 'user', text, branch }, { role: 'assistant', text: `Done: ${text}`, branch, usage });
  const file = writeClaude(cwd, id, conversations.get(key), { title });
  const ref = { provider: 'claude', id, path: file, updatedAt: Date.now() };
  return h.updateHandoff({ cwd, sessions: [{ adapter: getProvider('claude'), ref }], trigger: 'test', config: DEFAULTS, getApiKey: async () => undefined });
}
const panel = (cwd, { currentOnly = false } = {}) => new HandoffTree(() => cwd, () => DEFAULTS, () => currentOnly);
const labels = (rows) => rows.map((r) => r.label);
/** Every row, depth first, with everything expanded. */
async function walk(tree, parent) {
  const rows = [];
  for (const row of await tree.getChildren(parent)) rows.push(row, ...(row.collapsibleState ? await walk(tree, row) : []));
  return rows;
}

test('branches: the checked-out one first and open, idle ones under "Older branches", optional filter', { skip: !hasGit && 'git missing' }, async () => {
  const cwd = env.project({ git: true });
  await save(cwd, 'spike', 'Prototype the importer', { title: 'Importer', branch: 'spike/import' });
  const weeksAgo = (Date.now() - 20 * 86400000) / 1000;
  for (const { file } of h.listSavedHandoffs(cwd)) fs.utimesSync(file, weeksAgo, weeksAgo);
  await save(cwd, 'skeleton', 'Set up the project skeleton', { title: 'Skeleton', branch: 'main' });
  git(cwd, 'checkout', '-q', '-b', 'feature/pay');
  await save(cwd, 'pay', 'Build the payments page', { title: 'Payments', branch: 'feature/pay' });
  await save(cwd, 'tests', 'Write the payment tests', { title: 'Payment tests', branch: 'feature/pay' });
  git(cwd, 'checkout', '-q', 'main');

  const tree = panel(cwd);
  const root = await tree.getChildren();
  assert.deepEqual(labels(root), ['Latest handoff · main', 'main', 'feature/pay', 'Older branches (1)', 'Unplaced chats (4)', 'Usage', 'Recent conversations']);
  const [, main, pay, older, unplaced, usage] = root;
  assert.deepEqual([main.collapsibleState, main.description], [State.Expanded, 'current · 1 session']);
  // Chats nothing places in the lineage yet, each opening the placement picker.
  assert.equal(unplaced.contextValue, 'unplacedGroup');
  const loose = await tree.getChildren(unplaced);
  assert.equal(loose.length, 4);
  for (const row of loose) assert.deepEqual([row.contextValue, row.command.command, row.command.arguments], ['unplacedChat', 'carrycontext.placeSessions', [row.placeTag]]);
  assert.equal(pay.collapsibleState, State.Collapsed);
  assert.match(pay.description, /^2 sessions · just now$/);
  assert.equal((await tree.resolveTreeItem(pay)).tooltip, 'feature/pay\n2 sessions, last handoff just now\nUsage: 2.0k tokens · $0.04 at API prices · <1m active');
  assert.deepEqual(labels(await tree.getChildren(pay)), ['Payment tests', 'Payments']);
  assert.deepEqual(labels(await tree.getChildren(older)), ['spike/import']);
  assert.equal(usage.command.command, 'carrycontext.usageReport');

  // VS Code refuses a tree with two rows of the same id.
  const ids = (await walk(tree)).map((r) => r.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length);

  // A search result selects its row; its parents lead back up through "Older branches".
  const [spikeBranch] = await tree.getChildren(older);
  const [importer] = await tree.getChildren(spikeBranch);
  const found = await tree.findHandoff(importer.session.file);
  assert.equal(found.id, importer.id);
  const chain = [];
  for (let row = tree.getParent(found); row; row = tree.getParent(row)) chain.push(row.label);
  assert.deepEqual(chain, ['spike/import', 'Older branches (1)']);
  assert.equal(tree.getParent(root[1]), undefined, 'top-level rows have no parent');
  assert.equal(await tree.findHandoff('/nowhere/x.md'), undefined);
  assert.equal(await panel(cwd, { currentOnly: true }).findHandoff(importer.session.file), undefined, 'hidden by the branch filter');

  assert.deepEqual(labels(await panel(cwd, { currentOnly: true }).getChildren()), ['Latest handoff · main', 'main', 'Unplaced chats (4)', 'Usage', 'Recent conversations'], 'unplaced chats of every branch');
  git(cwd, 'checkout', '-q', '-b', 'feature/empty');
  assert.deepEqual(labels(await panel(cwd, { currentOnly: true }).getChildren()).slice(1, 2), ['No saved handoffs on feature/empty yet']);
});

test('one row per session opens its latest handoff; earlier versions are inside; hover shows the essentials', async () => {
  const cwd = env.project();
  await save(cwd, 'pay', 'Build the payments page', { title: 'Payments' });
  await save(cwd, 'pay', 'Add tests for checkout', { title: 'Payments' });

  const tree = panel(cwd);
  const root = await tree.getChildren();
  assert.deepEqual(labels(root), ['Latest handoff', 'Saved handoffs', 'Unplaced chats (1)', 'Usage', 'Recent conversations']);
  const [session] = await tree.getChildren(root[1]);
  assert.equal(session.label, 'Payments');
  assert.equal(session.description, 'Add tests for checkout · just now');
  assert.equal(session.contextValue, 'handoffFile resumable', 'copy, "use as latest" and resume work on it');
  assert.match(session.resumeRef.tag, /^cc-[0-9a-z]{6}$/);
  assert.equal(session.resumeRef.provider, 'claude');
  assert.equal(session.resumeRef.sessionId, 'pay');
  const chat = (await walk(tree)).find((r) => r.id === 'chat:claude:pay');
  assert.equal(chat.contextValue, 'session resumable');
  assert.deepEqual([chat.resumeRef.provider, chat.resumeRef.sessionId], ['claude', 'pay']);
  assert.match(chat.tooltip, new RegExp(`${chat.resumeRef.tag} · pay`));
  assert.equal(session.command.arguments[0].fsPath, session.resourceUri.fsPath);
  assert.equal(session.collapsibleState, State.Collapsed);
  const [earlier] = await tree.getChildren(session);
  assert.equal(earlier.description, 'Build the payments page');
  assert.equal(earlier.iconPath.id, 'history');
  assert.equal((await tree.findHandoff(earlier.resourceUri.fsPath)).id, session.id, 'an earlier version finds its session row');

  // Search matches are highlighted: the matched words in the label, or all of it, and a coloured icon.
  tree.setMatches({ keys: ['claude:pay'], files: [earlier.resourceUri.fsPath, root[0].resourceUri.fsPath], words: ['pay'] });
  const lit = await tree.matchingRows();
  assert.deepEqual(lit.map((r) => r.id), [root[0].id, session.id, earlier.id, 'chat:claude:pay'], 'latest, session, the matching earlier version, and the chat');
  assert.equal(tree.getParent(lit[3]).label, 'Recent conversations');
  assert.deepEqual(lit[1].label, { label: 'Payments', highlights: [[0, 3]] });
  assert.deepEqual(lit[2].label.highlights, [[0, lit[2].label.label.length]], 'no matched word in the label: all of it');
  assert.deepEqual([lit[1].iconPath.id, lit[1].iconPath.color.id], ['search', 'list.highlightForeground']);
  assert.deepEqual(tree.getParent(lit[2]).id, session.id, 'revealing it opens its session');
  tree.setMatches({ keys: ['claude:pay'], files: [], words: ['pay', 'payments', 'men'] });
  assert.deepEqual((await tree.getChildren(root[1]))[0].label.highlights, [[0, 8]], 'overlapping words are merged');
  tree.setMatches(null);
  assert.deepEqual(await tree.matchingRows(), []);
  assert.equal((await tree.getChildren(root[1]))[0].label, 'Payments', 'cleared');
  assert.equal(tree.getParent(session).label, 'Saved handoffs');

  assert.equal(session.tooltip, undefined, 'built when hovered');
  const hover = (await tree.resolveTreeItem(session)).tooltip.value.replace(/\\/g, '');
  assert.match(hover, /^\*\*Payments\*\*/);
  assert.ok(hover.includes(`**Tag:** ${session.resumeRef.tag} · **Session ID:** pay`), 'the hover shows the tag and the full session id');
  assert.match(hover, /\*\*Goal:\*\* Build the payments page/);
  assert.match(hover, /\*\*Working on:\*\* Add tests for checkout/);
  assert.match(hover, /\*\*Next steps:\*\*\n\n- Continue from the most recent request/);
  assert.match(hover, /\*\*Usage:\*\* 2\.0k tokens · \$0\.04 at API prices\n/);
  assert.match(hover, /\*\*Handoff:\*\* ~[\d.]+k? tokens/, "the handoff's size");
  assert.match(hover, /1 earlier version · ~\//);
  assert.ok(!hover.includes(env.home), 'no home folder path in the hover text');
});

test('empty states, and the newest conversations at the bottom', async () => {
  assert.deepEqual(await new HandoffTree(() => undefined, () => DEFAULTS, () => false).getChildren(), [], 'no folder open');
  const cwd = env.project();
  const tree = panel(cwd);
  const root = await tree.getChildren();
  assert.deepEqual(labels(root), ['No handoff yet: click to Compact All', 'Saved handoffs will appear here', 'Usage', 'Recent conversations']);
  assert.deepEqual(labels(await tree.getChildren(root[3])), ['No conversations from claude, codex, gemini, antigravity in this folder yet']);

  for (let i = 0; i < 7; i++) writeClaude(cwd, `c${i}`, [{ role: 'user', text: `Conversation ${i}` }]);
  const rows = await tree.getChildren(root[3]);
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => r.contextValue === 'session resumable' && r.command.command === 'carrycontext.compactThisSession'));
});

test('a session row shows what it continues, what continues it, its task and related sessions, each opening in the lineage panel', { skip: !hasGit && 'git missing' }, async () => {
  const cwd = env.project({ git: true });
  for (const [id, text, title] of [['one', 'Plan the importer', 'Importer plan'], ['two', 'Build the importer', 'Importer build'], ['three', 'Write importer tests', 'Importer tests'], ['four', 'Fix the importer', 'Importer fix'], ['alone', 'Unrelated chat', 'Alone']]) {
    await save(cwd, id, text, { title, branch: id === 'alone' ? 'other' : 'main' });
  }
  const tree = panel(cwd);
  const find = async () => {
    const branch = (await tree.getChildren()).find((r) => r.kind === 'branch' && r.branch.name === 'main');
    return Object.fromEntries((await tree.getChildren(branch)).map((r) => [r.session.title, r]));
  };
  const rows = await find();
  const tag = (title) => rows[title].session.tag;
  assert.ok(tag('Importer plan'), 'the saved handoffs carry their tags');
  const graph = openGraph(cwd);
  const link = (child, parent, type = 'continues') => graph.addEdge({ from: tag(child), to: tag(parent), type, by: 'explicit' });
  link('Importer build', 'Importer plan');
  link('Importer tests', 'Importer plan');
  link('Importer fix', 'Importer build', 'forks');
  const task = graph.addNode({ kind: 'task', key: 'task:p:T1', attrs: { taskId: 'T1', title: 'Importer core', plan: 'cc-zzzzzz', status: 'ready' } });
  graph.addEdge({ from: tag('Importer build'), to: task.id, type: 'part_of', by: 'auto', confidence: 0.9 });

  const after = await find();
  assert.equal(after['Importer plan'].collapsibleState, State.Collapsed, 'a session with lineage can be opened up');
  const other = (await tree.getChildren()).find((r) => r.kind === 'branch' && r.branch.name === 'other');
  assert.equal((await tree.getChildren(other))[0].collapsibleState, State.None, 'a session with none cannot (the other branch is not related)');

  const plan = await tree.getChildren(after['Importer plan']);
  assert.deepEqual(labels(plan), ['Continued in (2)', 'Related (1)'], 'two chats continue it; the fourth shares only its branch');
  const [kids, related] = plan;
  assert.equal(kids.collapsibleState, State.Collapsed);
  const kidRows = await tree.getChildren(kids);
  assert.deepEqual(labels(kidRows), ['Importer tests', 'Importer build'], 'newest first');
  assert.deepEqual(kidRows[1].command, { command: 'carrycontext.showLineage', title: 'Show Lineage', arguments: [tag('Importer build')] });
  assert.match(kidRows[1].description, /^claude · main · /);
  assert.deepEqual(labels(await tree.getChildren(related)), ['Importer fix']);

  const build = await tree.getChildren(after['Importer build']);
  assert.deepEqual(labels(build), ['Continued from', 'Continued in (1)', 'Task: T1 Importer core', 'Related (1)']);
  assert.deepEqual([build[0].description, build[0].command.arguments], ['Importer plan', [tag('Importer plan')]]);
  assert.deepEqual(build[2].command.arguments, [task.id], 'the task opens in the panel too');
  assert.match(build[0].tooltip, new RegExp(`^${tag('Importer plan')}\\nImporter plan\\nClick to show it in the lineage panel$`));
  assert.deepEqual(build.map((r) => r.id).filter((id, i, all) => all.indexOf(id) === i).length, 4, 'every row has its own id');

  const fix = await tree.getChildren(after['Importer fix']);
  assert.equal(fix[0].label, 'Forked from');

  // A session that also has earlier versions lists its lineage first, then the versions.
  await save(cwd, 'two', 'More work on the importer', { title: 'Importer build', branch: 'main' });
  const again = await find();
  const mixed = await tree.getChildren(again['Importer build']);
  assert.deepEqual(labels(mixed).slice(0, 4), ['Continued from', 'Continued in (1)', 'Task: T1 Importer core', 'Related (1)']);
  assert.equal(mixed.length, 5);
  assert.equal(mixed[4].kind, 'version');
});

test('a session the graph knows nothing of gets no lineage rows, whatever the reason', async () => {
  const cwd = env.project();
  await save(cwd, 'solo', 'Do the thing', { title: 'Solo', branch: 'main' });
  const tree = panel(cwd);
  const session = (await tree.getChildren((await tree.getChildren()).find((r) => r.kind === 'branch')))[0];
  assert.equal(session.label, 'Solo');
  assert.equal(session.collapsibleState, State.None);
  assert.equal(tree.links({ ...session.session, tag: '' }), null, 'a handoff from before tags');
  assert.equal(tree.links({ ...session.session, tag: 'cc-zzzzzz' }), null, 'a tag the graph does not know');
  const noFolder = new HandoffTree(() => undefined, () => DEFAULTS, () => false);
  assert.equal(noFolder.links(session.session), null);
});

test('an archived branch is still listed under "Older branches"; its handoffs open as read-only documents', { skip: !hasGit && 'git missing' }, async () => {
  const cwd = env.project({ git: true });
  await save(cwd, 'spike', 'Prototype the importer', { title: 'Importer', branch: 'spike/import' });
  await save(cwd, 'spike', 'Cover the importer with tests', { title: 'Importer', branch: 'spike/import' });
  await save(cwd, 'main-work', 'Set up the skeleton', { title: 'Skeleton', branch: 'main' });
  const old = (Date.now() - 20 * 86400000) / 1000;
  for (const { file, branch } of h.listSavedHandoffs(cwd)) if (branch === 'spike__import') fs.utimesSync(file, old, old);
  const storage = require('../src/core/storage');
  const report = storage.cleanup(cwd, DEFAULTS, { finished: (b) => b === 'spike/import' });
  assert.equal(report.archived.branches, 1);
  assert.ok(!fs.existsSync(`${cwd}/.carrycontext/handoffs/spike__import`));

  const tree = panel(cwd);
  const root = await tree.getChildren();
  assert.deepEqual(labels(root).filter((l) => l !== 'Usage' && l !== 'Recent conversations' && !l.startsWith('Unplaced chats')), ['Latest handoff · main', 'main', 'Older branches (1)']);
  const older = root.find((r) => /^Older branches/.test(r.label));
  const [branch] = await tree.getChildren(older);
  assert.equal(branch.label, 'spike/import');
  const [session] = await tree.getChildren(branch);
  assert.equal(session.label, 'Importer');
  assert.equal(session.command.command, 'carrycontext.openPacked', 'not a file an editor can open');
  const [address] = session.command.arguments;
  assert.match(require('../src/core/storage').readHandoffText(address), /Cover the importer with tests/);
  // The menus match /^handoffFile\b/; a session with a tag or a session id is also 'resumable' (T2).
  assert.match(session.contextValue, /^handoffFile\b/, 'copy and "use as latest" still work on it');
  const [earlier] = await tree.getChildren(session);
  assert.equal(earlier.command.command, 'carrycontext.openPacked');
  assert.match(require('../src/core/storage').readHandoffText(earlier.command.arguments[0]), /Prototype the importer/);
  // Hover text reads the archived handoff too, and a search result can still be found in the list.
  assert.match((await tree.resolveTreeItem(session)).tooltip.value, /Importer/);
  assert.equal((await tree.findHandoff(address)).id, session.id);
});
