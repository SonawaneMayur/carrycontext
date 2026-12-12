// The release load test (T6): a synthetic store of 5,000 sessions with 10 versions each, about
// 25,000 edges and 2 plans, after a year of use and a clean-up. test/storage.scale.test.js measures
// how small the store gets; this one measures whether the things people wait for stay quick, and
// whether the lineage stays whole. What it measures is printed, so the figures can be quoted.
//
// The limits are the brief's (catalog and graph under 500 ms, search after a change under 300 ms)
// with room for a slow CI machine running other tests at the same time: each time is the best of
// three runs, and the asserted bound is the brief's number, which the measured figures are well under.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers/env');
const { within } = require('./helpers/timing');
const { DAY, rng, prose, handoffText } = require('./helpers/store');

const env = sandbox();
const { DEFAULTS, normalizeConfig, storeDir } = require('../src/core/config');
const storage = require('../src/core/storage');
const { catalog } = require('../src/core/catalog');
const { buildIndex, searchIndex } = require('../src/core/search');
const { openGraph } = require('../src/core/graph/store');
test.after(() => env.cleanup());

const SESSIONS = 5000;
const VERSIONS = 10;
const PER_BRANCH = 10;
const NOW = Date.now();
const MB = 1048576;
/** The T7 budget: about 35 MB without the graph, and the graph's own 10 MB (T9). */
const STORE_BUDGET = 40 * MB; // "about 35 MB" (T7), with room
const GRAPH_BUDGET = 10 * MB;

const ms = (fn) => {
  const start = process.hrtime.bigint();
  const value = fn();
  return { value, ms: Number(process.hrtime.bigint() - start) / 1e6 };
};
const best = (n, fn) => Math.min(...Array.from({ length: n }, () => ms(fn).ms));

function build(cwd) {
  const r = rng(11);
  const bases = Array.from({ length: 200 }, (_, i) => prose(i + 1, 7000));
  const tails = Array.from({ length: 40 }, (_, i) => prose(9000 + i, 1600));
  const open = new Set();
  for (let b = 0; b < SESSIONS / PER_BRANCH; b++) if (r() < 0.05) open.add(`feature/b${b}`);
  for (let i = 0; i < SESSIONS; i++) {
    const branch = `feature/b${Math.floor(i / PER_BRANCH)}`;
    const dir = path.join(cwd, '.carrycontext', 'handoffs', branch.replace('/', '__'));
    if (i % PER_BRANCH === 0) fs.mkdirSync(dir, { recursive: true });
    const start = ((SESSIONS - 1 - i) / 20) * (365 / 250);
    const id = (0x20000000 + i).toString(16);
    for (let v = 0; v < VERSIONS; v++) {
      const age = Math.max(0.01, start - v * 0.5);
      // The newest version of session 4242 carries a word nothing else has, for the search below.
      const own = v === VERSIONS - 1 && i === 4242 ? `${tails[v]} zebracrossing` : tails[(i * VERSIONS + v) % tails.length];
      const text = handoffText({ title: `Session ${i}`, id, branch, description: `step ${v + 1}`, shared: bases[(i * 7919) % bases.length], own });
      const file = path.join(dir, `claude-session-${i}--step-${v + 1}.md`);
      fs.writeFileSync(file, text);
      const at = (NOW - age * DAY) / 1000;
      fs.utimesSync(file, at, at);
    }
  }
  return open;
}

test('5,000 sessions x 10 versions, 25,000 edges, 2 plans: loading, search and placement stay quick, the store stays in budget, and every session is placed or listed as unplaced', { timeout: 600000 }, async () => {
  const cwd = env.project();
  const open = build(cwd);
  const store = storeDir(cwd);
  const graph = openGraph(cwd); // imports all 50,000 handoffs

  const sessions = Array.from({ length: SESSIONS }, (_, i) => graph.findBySession('claude', (0x20000000 + i).toString(16)).id);
  assert.equal(new Set(sessions).size, SESSIONS);

  // The lineage: each session continues the one before it on its branch (the first of a branch
  // doesn't), every 7th forks from one 30 back, every 50th merges into one 5 back, every 4th is part
  // of a task of one of 2 plans, and some are related to others. Every edge here places a session,
  // so a session is unplaced exactly when none of them touches it.
  const touched = new Set();
  const left = new Set(sessions.filter((_, i) => i % 20 === 0)); // chats nothing has placed yet
  let edges = 0;
  graph.batch(() => {
    const plans = ['one', 'two'].map((p) => graph.addNode({ kind: 'plan', key: `plan:${p}`, attrs: { planId: p, title: `Plan ${p}` } }));
    const tasks = plans.flatMap((plan, pi) =>
      Array.from({ length: 10 }, (_, t) => {
        const task = graph.addNode({ kind: 'task', key: `task:${pi}:T${t}`, attrs: { taskId: `T${t}`, plan: plan.id } });
        graph.addEdge({ from: task.id, to: plan.id, type: 'part_of' });
        edges++;
        return task;
      }),
    );
    const add = (from, to, type) => {
      if (from === to || left.has(from) || left.has(to)) return;
      graph.addEdge({ from, to, type, confidence: 0.7 });
      edges++;
      touched.add(from).add(to);
    };
    sessions.forEach((id, i) => {
      if (i % PER_BRANCH) add(id, sessions[i - 1], 'continues');
      if (i % 7 === 0 && i >= 30) add(id, sessions[i - 30], 'forks');
      if (i % 50 === 0 && i >= 5) add(sessions[i - 5], id, 'merges');
      if (i % 4 === 0) add(id, tasks[i % tasks.length].id, 'part_of');
      if (i % PER_BRANCH) for (const k of [31, 17, 53, 97]) add(id, sessions[(i * k) % SESSIONS], 'related');
    });
  });
  assert.ok(edges > 23000 && edges < 28000, `${edges} edges`);

  const config = normalizeConfig(DEFAULTS);
  const report = storage.cleanup(cwd, config, { now: NOW, finished: (name) => !open.has(name) });
  assert.deepEqual(report.errors, []);
  graph.snapshot();

  // Every session is either placed or listed by unplaced(), and none is both.
  const loose = new Set(graph.unplaced().map((n) => n.id));
  assert.equal(graph.nodes({ kind: 'session' }).length, SESSIONS);
  assert.ok(loose.size > 0 && loose.size < SESSIONS, `${loose.size} unplaced`);
  for (const id of sessions) assert.equal(loose.has(id), !touched.has(id), 'a session is unplaced exactly when no edge places it');

  // Loading: the catalog and a new reader of the graph, best of three.
  const loadMs = best(3, () => {
    catalog(cwd);
    openGraph(cwd);
  });
  const catalogMs = best(3, () => catalog(cwd));

  // Search: the whole index once, then after one handoff changes (the others are cached).
  const t0 = process.hrtime.bigint();
  let index = await buildIndex(cwd, []);
  const coldMs = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(searchIndex(index, 'zebracrossing')[0]?.doc.title, 'Session 4242');
  const target = catalog(cwd).flatMap((b) => b.sessions).find((s) => s.title === 'Session 4995').file; // a recent one, still a plain file
  assert.ok(target.endsWith('.md'), target);
  const changedMs = [];
  for (let n = 0; n < 3; n++) {
    fs.appendFileSync(target, `\nquokka${n}\n`);
    const later = new Date(Date.now() + (n + 1) * 2000);
    fs.utimesSync(target, later, later);
    const s = process.hrtime.bigint();
    index = await buildIndex(cwd, []);
    const found = searchIndex(index, `quokka${n}`);
    changedMs.push(Number(process.hrtime.bigint() - s) / 1e6);
    assert.equal(found[0]?.doc.title, 'Session 4995', 'the change is found');
  }
  const searchMs = Math.min(...changedMs);

  const graphBytes = storage.dirSize(path.join(store, 'graph'));
  const withoutGraph = storage.dirSize(store) - graphBytes;
  const figures = {
    sessions: SESSIONS,
    versions: SESSIONS * VERSIONS,
    nodes: graph.nodes().length,
    edges,
    unplaced: loose.size,
    catalogMs: +catalogMs.toFixed(1),
    catalogAndGraphMs: +loadMs.toFixed(1),
    searchColdMs: +coldMs.toFixed(0),
    searchAfterChangeMs: +searchMs.toFixed(0),
    storeMB: +(withoutGraph / MB).toFixed(1),
    graphMB: +(graphBytes / MB).toFixed(2),
  };
  console.log(`# scale: ${JSON.stringify(figures)}`);

  assert.ok(loadMs < within(500), `catalog and graph took ${loadMs} ms`);
  assert.ok(searchMs < within(300), `search after a change took ${searchMs} ms`);
  assert.ok(withoutGraph < STORE_BUDGET, `the store is ${(withoutGraph / MB).toFixed(1)} MB`);
  assert.ok(graphBytes < GRAPH_BUDGET, `the graph is ${(graphBytes / MB).toFixed(1)} MB`);
});
