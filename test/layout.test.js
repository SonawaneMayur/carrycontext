// The lineage layout (src/core/graph/layout.js): rows, lanes and edge paths for a chain, a fork, a
// merge, a plan with tasks, a cycle, chats across providers and unplaced sessions; how fast it
// is; and which nodes Focus mode shows, with its "+N earlier / +N later" stubs. Pure: no VS Code.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers/env');
const { within } = require('./helpers/timing');

const env = sandbox();
const { layout, fullSubgraph, focusSubgraph, UNPLACED } = require('../src/core/graph/layout');
const { openGraph } = require('../src/core/graph/store');
test.after(() => env.cleanup());

const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (n) => new Date(T0 + n * 3600000).toISOString();
/** A session node for the layout: n hours after the start, on a branch. */
const s = (id, n, branch = 'main', provider = 'claude') => ({ id, kind: 'session', attrs: { provider, branch, lastAt: at(n) } });
const cont = (from, to, type = 'continues') => ({ from, to, type });
const byId = (laid) => new Map(laid.rows.map((r) => [r.id, r]));
const order = (laid) => laid.rows.map((r) => r.id);
const lanesOf = (laid, ids) => ids.map((id) => byId(laid).get(id).lane);

/** What must hold for any layout: each edge goes down; rows are 0…n-1; no two nodes share a lane at one row. */
function assertSound(laid, nodes) {
  assert.deepEqual(laid.rows.map((r) => r.row), nodes.map((_, i) => i), 'one row per node, in order');
  const rows = byId(laid);
  for (const e of laid.edges) {
    const c = rows.get(e.child);
    const p = rows.get(e.parent);
    if (!e.back) assert.ok(c.row < p.row, `${e.child} is above its parent ${e.parent}`);
    assert.deepEqual(e.points[0], [c.lane, c.row]);
    assert.deepEqual(e.points[e.points.length - 1], [p.lane, p.row]);
    assert.equal(e.top, Math.min(c.row, p.row));
    assert.equal(e.bottom, Math.max(c.row, p.row));
  }
  const width = Math.max(0, ...laid.rows.map((r) => r.lane)) + 1;
  assert.equal(laid.width, width);
  for (const l of laid.lanes) assert.ok(l.index < laid.width);
}

test('a straight chain: newest on top, one lane, straight paths', () => {
  const nodes = [s('a', 1), s('b', 2), s('c', 3)];
  const laid = layout(nodes, [cont('b', 'a'), cont('c', 'b')]);
  assert.deepEqual(order(laid), ['c', 'b', 'a']);
  assert.deepEqual(lanesOf(laid, ['a', 'b', 'c']), [0, 0, 0]);
  assert.equal(laid.width, 1);
  assert.deepEqual(laid.edges.map((e) => [e.child, e.parent, e.kind, e.back, e.points]), [
    ['b', 'a', 'continue', false, [[0, 1], [0, 2]]],
    ['c', 'b', 'continue', false, [[0, 0], [0, 1]]],
  ]);
  assert.deepEqual(laid.lanes.map((l) => [l.key, l.label, l.kind, l.index, l.start, l.end]), [['branch:main', 'main', 'branch', 0, 0, 2]]);
  assertSound(laid, nodes);
});

test('input order does not matter: the same graph lays out the same', () => {
  const nodes = [s('a', 1), s('b', 2), s('c', 3), s('d', 3, 'x'), s('e', 4, 'x')];
  const edges = [cont('b', 'a'), cont('c', 'b'), cont('d', 'b', 'forks'), cont('e', 'd')];
  const one = layout(nodes, edges);
  const two = layout([...nodes].reverse(), [...edges].reverse());
  assert.deepEqual(one.rows, two.rows);
  assert.deepEqual(one.lanes, two.lanes);
  assert.deepEqual(one.edges.map((e) => [e.child, e.parent, e.points]).sort(), two.edges.map((e) => [e.child, e.parent, e.points]).sort());
});

test('a fork, 1 → 3: each child gets its own lane and runs down to the parent', () => {
  const nodes = [s('p', 1, 'main'), s('x', 2, 'b1'), s('y', 3, 'b2'), s('z', 4, 'b3')];
  const laid = layout(nodes, [cont('x', 'p', 'forks'), cont('y', 'p', 'forks'), cont('z', 'p', 'forks')]);
  assert.deepEqual(order(laid), ['z', 'y', 'x', 'p']);
  assert.equal(new Set(lanesOf(laid, ['x', 'y', 'z', 'p'])).size, 4, 'four lanes: all three branches are open until the fork point');
  assert.ok(laid.edges.every((e) => e.kind === 'fork' && e.parent === 'p'));
  const z = laid.edges.find((e) => e.child === 'z');
  assert.equal(z.points.length, 3, 'down its own lane, then across into the parent');
  assert.deepEqual(z.points[1], [byId(laid).get('z').lane, 2], 'down to the row above the parent');
  assertSound(laid, nodes);
});

test('a merge, 3 → 1: the merged-into node is above the three it carries on from', () => {
  const nodes = [s('s1', 1, 'b1'), s('s2', 2, 'b2'), s('s3', 3, 'b3'), s('t', 4, 'main')];
  const laid = layout(nodes, [cont('s1', 't', 'merges'), cont('s2', 't', 'merges'), cont('s3', 't', 'merges')]);
  assert.deepEqual(order(laid), ['t', 's3', 's2', 's1']);
  assert.deepEqual(laid.edges.map((e) => [e.kind, e.child]), [['merge', 't'], ['merge', 't'], ['merge', 't']]);
  assert.deepEqual(laid.edges.map((e) => e.parent).sort(), ['s1', 's2', 's3']);
  assertSound(laid, nodes);
});

test('a plan with 8 tasks: the plan has its own lane and every task one too, all part_of the plan', () => {
  const plan = { id: 'plan', kind: 'plan', attrs: { title: 'The plan', created: '2026-12-09' }, ts: at(0) };
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `t${i + 1}`, kind: 'task', attrs: { taskId: `T${i + 1}`, title: `Task ${i + 1}` }, ts: at(10 + i) }));
  const nodes = [plan, ...tasks];
  const laid = layout(nodes, tasks.map((t) => cont(t.id, 'plan', 'part_of')));
  const rows = byId(laid);
  assert.equal(rows.get('plan').row, 8, 'the plan is the oldest, so it is last');
  assert.deepEqual(order(laid).slice(0, 8), ['t8', 't7', 't6', 't5', 't4', 't3', 't2', 't1']);
  const taskLanes = tasks.map((t) => rows.get(t.id).lane);
  assert.equal(new Set(taskLanes).size, 8, 'a lane each: they all stay open down to the plan');
  assert.ok(!taskLanes.includes(rows.get('plan').lane), "no task shares the plan's lane");
  assert.equal(laid.width, 9);
  assert.ok(laid.edges.every((e) => e.kind === 'part_of' && e.parent === 'plan'));
  assert.equal(laid.lanes.find((l) => l.kind === 'plan').label, 'The plan');
  assert.equal(laid.lanes.filter((l) => l.kind === 'task').length, 8);
  assertSound(laid, nodes);
});

test('a task with a branch shares that branch\'s lane with the sessions that worked on it', () => {
  const task = { id: 'tk', kind: 'task', attrs: { taskId: 'T1', title: 'Graph', branch: 'feature/T1' }, ts: at(1) };
  const nodes = [task, s('w1', 2, 'feature/T1'), s('w2', 3, 'feature/T1')];
  const laid = layout(nodes, [cont('w1', 'tk', 'part_of'), cont('w2', 'w1')]);
  assert.deepEqual(lanesOf(laid, ['tk', 'w1', 'w2']), [0, 0, 0]);
  assert.equal(laid.lanes[0].label, 'feature/T1');
});

test('a cycle is drawn with one dashed back edge, and the rest is ordered as normal', () => {
  const nodes = [s('a', 1), s('b', 2), s('c', 3)];
  const laid = layout(nodes, [cont('b', 'a'), cont('c', 'b'), cont('a', 'c')]);
  const back = laid.edges.filter((e) => e.back);
  assert.equal(back.length, 1);
  assert.equal(laid.edges.length, 3, 'nothing is dropped');
  assert.equal(laid.rows.length, 3);
  assertSound(laid, nodes);
  assert.equal(back[0].points.length, 2, 'a back edge is a straight line, not a lane');
  // A node that continues itself, and the same edge listed twice, are not cycles.
  const odd = layout([s('a', 1), s('b', 2)], [cont('a', 'a'), cont('b', 'a'), cont('b', 'a'), { from: 'b', to: 'a', type: 'touches' }, cont('b', 'gone')]);
  assert.deepEqual(odd.edges.map((e) => [e.child, e.parent, e.back]), [['b', 'a', false]]);
});

test('a cycle through a merge and a part_of still ends', () => {
  const nodes = [s('a', 1), s('b', 2, 'x'), { id: 'p', kind: 'plan', attrs: { title: 'P' }, ts: at(3) }];
  const laid = layout(nodes, [cont('b', 'a', 'merges'), cont('b', 'p', 'part_of'), cont('p', 'a', 'continues')]);
  assert.equal(laid.edges.filter((e) => e.back).length, 1);
  assertSound(laid, nodes);
});

test('chats of different providers continue each other, in the lane of their branch', () => {
  const nodes = [s('a', 1, 'main', 'claude'), s('b', 2, 'main', 'codex'), s('c', 3, 'feature', 'gemini'), s('d', 4, 'main', 'claude')];
  const laid = layout(nodes, [cont('b', 'a'), cont('c', 'b'), cont('d', 'c')]);
  assert.deepEqual(order(laid), ['d', 'c', 'b', 'a']);
  assert.deepEqual(laid.lanes.map((l) => l.label).sort(), ['feature', 'main'], 'lanes follow branches, not providers');
  assert.equal(laid.edges.length, 3);
  assertSound(laid, nodes);
});

test('sessions that are placed nowhere go in their own lane after everything else, labelled', () => {
  const nodes = [s('a', 1), s('b', 2), s('u1', 8, 'main'), s('u2', 6, 'other'), s('u3', 7)];
  const laid = layout(nodes, [cont('b', 'a')], { unplaced: ['u1', 'u2', 'u3', 'b', 'missing'] });
  assert.deepEqual(order(laid), ['b', 'a', 'u1', 'u3', 'u2'], 'the unplaced ones last, newest first; b has an edge so it is placed');
  const rows = byId(laid);
  for (const id of ['u1', 'u2', 'u3']) assert.deepEqual([rows.get(id).unplaced, rows.get(id).laneKey], [true, UNPLACED]);
  assert.equal(rows.get('b').unplaced, undefined);
  const lane = laid.lanes.find((l) => l.key === UNPLACED);
  assert.deepEqual([lane.label, lane.kind, lane.start, lane.end], ['Unplaced', 'unplaced', 2, 4]);
  assert.equal(lane.index, rows.get('a').lane + 1, 'a column of its own');
  assert.equal(new Set(lanesOf(laid, ['u1', 'u2', 'u3'])).size, 1);
  assertSound(laid, nodes);
  assert.equal(layout(nodes, [cont('b', 'a')]).lanes.some((l) => l.key === UNPLACED), false, 'without the list, they are ordinary lone nodes');
});

test('a lane is free again once its branch has no more nodes', () => {
  // Two separate lines of work, one after the other: they can share a column.
  const nodes = [s('n1', 5, 'new'), s('n2', 6, 'new'), s('o1', 1, 'old'), s('o2', 2, 'old')];
  const laid = layout(nodes, [cont('n2', 'n1'), cont('o2', 'o1')]);
  assert.equal(laid.width, 1);
  // A branch that is still open to the fork point keeps its column until it gets there.
  const forked = [s('m1', 1, 'main'), s('f1', 2, 'feat'), s('m2', 3, 'main'), s('f2', 4, 'feat')];
  const two = layout(forked, [cont('f1', 'm1', 'forks'), cont('f2', 'f1'), cont('m2', 'm1')]);
  assert.equal(two.width, 2);
  assert.deepEqual(two.lanes.find((l) => l.label === 'feat').end, 3, 'down to the row where it joins main');
  // After that, a later (older) branch reuses the column.
  const more = [...forked, s('x1', 0.2, 'late')];
  const three = layout(more, [cont('f1', 'm1', 'forks'), cont('f2', 'f1'), cont('m2', 'm1')]);
  assert.equal(three.width, 2);
  assert.equal(byId(three).get('x1').lane, 0, 'x1 is below everything, so it takes the first free column');
});

test('stubs sit beside the node they hang off, in its lane', () => {
  const nodes = [s('a', 1), s('b', 2), { id: 'stub:earlier:a', kind: 'stub', attrs: { anchor: 'a', direction: 'earlier', count: 3 } }, { id: 'stub:later:b', kind: 'stub', attrs: { anchor: 'b', direction: 'later', count: 2 } }];
  const laid = layout(nodes, [cont('b', 'a'), cont('a', 'stub:earlier:a'), cont('stub:later:b', 'b')]);
  assert.deepEqual(order(laid), ['stub:later:b', 'b', 'a', 'stub:earlier:a']);
  assert.equal(laid.width, 1);
  assertSound(laid, nodes);
});

test('empty and single-node graphs', () => {
  assert.deepEqual(layout([], []), { rows: [], lanes: [], edges: [], width: 0 });
  const one = layout([s('a', 1)], []);
  assert.deepEqual([one.rows.length, one.width, one.edges.length], [1, 1, 0]);
});

// ── speed ─────────────────────────────────────────────────────────────────────────────────

/** A graph that looks like a busy project: chains on 12 branches, forks, merges and a few tasks. */
function big(count) {
  const nodes = [];
  const edges = [];
  for (let i = 0; i < count; i++) {
    nodes.push(i % 250 === 0 ? { id: `n${i}`, kind: 'task', attrs: { taskId: `T${i}`, title: 't' }, ts: at(i) } : s(`n${i}`, i, `branch-${i % 12}`, ['claude', 'codex', 'gemini'][i % 3]));
    if (i > 0) edges.push(cont(`n${i}`, `n${i - 1 - (i % 5 === 0 ? i % 17 : 0)}`, i % 5 === 0 ? 'forks' : i % 250 === 1 ? 'part_of' : 'continues'));
    if (i > 40 && i % 9 === 0) edges.push(cont(`n${i - 30}`, `n${i}`, 'merges'));
  }
  return { nodes, edges };
}

for (const [count, limit] of [[1000, 100], [5000, 500]]) {
  test(`${count} nodes lay out in under ${limit} ms`, () => {
    const { nodes, edges } = big(count);
    layout(nodes.slice(0, 50), edges.filter((e) => Number(e.from.slice(1)) < 50 && Number(e.to.slice(1)) < 50)); // warm up
    const started = process.hrtime.bigint();
    const laid = layout(nodes, edges);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < within(limit), `${count} nodes took ${ms.toFixed(1)} ms`);
    assert.equal(laid.rows.length, count);
    const rows = byId(laid);
    for (const e of laid.edges) if (!e.back) assert.ok(rows.get(e.child).row < rows.get(e.parent).row);
  });
}

// ── which nodes to lay out: Focus mode, stubs and the whole graph ──────────────────────────────

const sessions = (graph, ids) =>
  ids.map((id, i) => graph.addNode({ kind: 'session', key: `claude:${id}`, attrs: { provider: 'claude', sessionId: id, title: `Session ${i}`, branch: 'main', lastAt: at(i) } }));

/** A chain s0 ← s1 ← … ← s7 (each continues the one before). */
function chain() {
  const cwd = env.project();
  const graph = openGraph(cwd, { backfill: false });
  const list = sessions(graph, Array.from({ length: 8 }, (_, i) => `0000000${i}-0000-4000-8000-000000000000`));
  for (let i = 1; i < list.length; i++) graph.addEdge({ from: list[i].id, to: list[i - 1].id, type: 'continues' });
  return { cwd, graph, ids: list.map((n) => n.id) };
}

test('Focus mode shows the node with 2 steps each way, and a stub for what is beyond', () => {
  const { graph, ids } = chain();
  const sub = focusSubgraph(graph, ids[4]);
  assert.deepEqual(sub.nodes.filter((n) => n.kind !== 'stub').map((n) => n.id).sort(), ids.slice(2, 7).sort());
  assert.deepEqual(sub.stubs.map((x) => [x.key, x.direction, x.count]).sort(), [[`earlier:${ids[2]}`, 'earlier', 2], [`later:${ids[6]}`, 'later', 1]].sort());
  assert.equal(sub.edges.length, 4 + 2, 'four real links and one per stub');
  const laid = layout(sub.nodes, sub.edges);
  assert.deepEqual(order(laid), [`stub:later:${ids[6]}`, ids[6], ids[5], ids[4], ids[3], ids[2], `stub:earlier:${ids[2]}`]);
  assert.equal(focusSubgraph(graph, 'cc-zzzzzz'), null, 'an unknown node');
  const first = focusSubgraph(graph, ids[0]);
  assert.deepEqual(first.stubs.map((x) => x.direction), ['later'], 'nothing earlier than the first one, so no earlier stub');
});

test('clicking a stub shows 2 more steps beyond its node, and the stub moves on or goes', () => {
  const { graph, ids } = chain();
  const open = focusSubgraph(graph, ids[4], { expanded: [`earlier:${ids[2]}`] });
  assert.deepEqual(open.nodes.filter((n) => n.kind !== 'stub').map((n) => n.id).sort(), ids.slice(0, 7).sort());
  assert.deepEqual(open.stubs.map((x) => x.direction), ['later'], 'the earlier stub is gone: there was nothing more');
  const both = focusSubgraph(graph, ids[4], { expanded: [`earlier:${ids[2]}`, `later:${ids[6]}`] });
  assert.equal(both.nodes.length, 8);
  assert.deepEqual(both.stubs, []);
  const wide = focusSubgraph(graph, ids[4], { depth: 1 });
  assert.deepEqual(wide.nodes.filter((n) => n.kind !== 'stub').map((n) => n.id).sort(), ids.slice(3, 6).sort());
  assert.equal(focusSubgraph(graph, ids[4], { expanded: ['earlier:cc-unknown', 'nonsense', `earlier:${ids[7]}`] }).nodes.length, 7, 'keys that are not stubs on the page are ignored');
});

test('a fork is followed both ways, a cycle ends, and the whole graph has every lineage node once', () => {
  const { graph, ids } = chain();
  graph.addEdge({ from: ids[0], to: ids[7], type: 'continues', by: 'user' }); // closes a cycle
  const sub = focusSubgraph(graph, ids[3], { depth: 50 });
  assert.equal(sub.nodes.length, 8);
  assert.deepEqual(sub.stubs, []);
  const all = fullSubgraph(graph);
  assert.equal(all.nodes.length, 8);
  assert.equal(all.edges.length, 8);
  const laid = layout(all.nodes, all.edges);
  assert.equal(laid.edges.filter((e) => e.back).length, 1);
  assertSound(laid, all.nodes);
});

test('the whole graph leaves out branches, files and handoffs, and keeps removed nodes so chains stay joined', () => {
  const { graph, ids } = chain();
  graph.addNode({ kind: 'branch', key: 'branch:main', attrs: { name: 'main' } });
  graph.addEdge({ from: ids[1], to: 'branch:main', type: 'on_branch' });
  graph.tombstone(ids[3], { reason: 'handoff archived' });
  const all = fullSubgraph(graph);
  assert.deepEqual(all.nodes.map((n) => n.kind), Array(8).fill('session'));
  assert.ok(all.nodes.some((n) => n.id === ids[3]));
  assert.equal(layout(all.nodes, all.edges).edges.length, 7);
});

// ── this plan, as T1's import brings it in ─────────────────────────────────────────────────────

const TASKS = [
  ['T1', 'cc-8583p0', 'Identity and graph store', 'feature/T1-identity-graph', []],
  ['T2', 'cc-9wdz10', 'Resume and open sessions', 'feature/T2-resume', ['T1']],
  ['T3', 'cc-y2nkcv', 'Lineage view and MCP tool', 'feature/T3-lineage-view', ['T1']],
  ['T4', 'cc-eaybt6', 'CarryContext chat', 'feature/T4-chat', ['T1']],
  ['T5', 'cc-67wt72', 'Planner, advisor, results', 'feature/T5-planner', ['T1', 'T2', 'T4']],
  ['T6', 'cc-qs501m', 'Integration and release', 'feature/T6-integration', ['T1', 'T2', 'T3', 'T4', 'T5', 'T7', 'T8']],
  ['T7', 'cc-q5a65x', 'Storage tiers', 'feature/T7-storage', ['T1']],
  ['T8', 'cc-j7smw9', 'Placing new chats', 'feature/T8-placement', ['T1', 'T4']],
];

test('plan lineage-2026-12 imported by the backfill shows the plan under cc-mzatpq with its 8 tasks', () => {
  const cwd = env.project();
  const dir = path.join(cwd, '.carrycontext', 'tasks', 'lineage-2026-12');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plan.json'),
    JSON.stringify({
      format: 'carrycontext-plan/1',
      id: 'lineage-2026-12',
      tag: 'cc-trn2vx',
      title: 'Lineage, resume, chat and task handoffs',
      created: '2026-12-09',
      status: 'active',
      parent: { tag: 'cc-mzatpq', kind: 'session', provider: 'claude', sessionId: '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1', branch: 'main' },
      tasks: TASKS.map(([id, tag, title, branch, needs]) => ({ id, tag, title, folder: `${id}-x`, branch, needs, status: 'ready' })),
    }),
  );
  const graph = openGraph(cwd); // the first open imports it

  const sub = focusSubgraph(graph, 'cc-trn2vx');
  const kinds = Object.fromEntries(['session', 'plan', 'task'].map((k) => [k, sub.nodes.filter((n) => n.kind === k).map((n) => n.id)]));
  assert.deepEqual(kinds.session, ['cc-mzatpq'], 'the planning session');
  assert.deepEqual(kinds.plan, ['cc-trn2vx']);
  assert.deepEqual(kinds.task.sort(), TASKS.map((t) => t[1]).sort(), 'all 8 tasks');
  assert.deepEqual(sub.stubs, [], 'two steps reach everything');

  const laid = layout(sub.nodes, sub.edges);
  const rows = byId(laid);
  assert.ok(Math.max(...kinds.task.map((t) => rows.get(t).row)) < rows.get('cc-trn2vx').row, 'the tasks are above their plan');
  assert.ok(rows.get('cc-trn2vx').row < rows.get('cc-mzatpq').row, 'the plan is above the session it was made in');
  assert.equal(new Set(kinds.task.map((t) => rows.get(t).lane)).size, 8, 'a lane per task');
  assert.deepEqual(laid.edges.map((e) => e.kind).sort(), [...Array(8).fill('part_of'), 'continue'].sort());
  assertSound(laid, sub.nodes);

  const ui = fullSubgraph(graph);
  assert.equal(ui.nodes.length, 10, 'the whole graph: the session, the plan and the 8 tasks');
});
