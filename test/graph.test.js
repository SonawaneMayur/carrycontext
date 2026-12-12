// The lineage graph: the GraphStore API, the JSONL log and its snapshot, and the first-open import
// of saved handoffs and plans. Formats and rules: docs/LINEAGE.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const { spawn } = require('child_process');
const { sandbox } = require('./helpers/env');
const { within } = require('./helpers/timing');

const env = sandbox();
const { openGraph, registerEngine, graphDir } = require('../src/core/graph/store');
const { createJsonlEngine, MAX_LINE_BYTES } = require('../src/core/graph/jsonl');
const { Model, edgeId } = require('../src/core/graph/model');
const { tagOf, keys } = require('../src/core/graph/tags');
const { recordSessions, recordHandoff, lineageOf, renderLineage, linkTo } = require('../src/core/graph/lineage');
const { backfill } = require('../src/core/graph/backfill');
test.after(() => env.cleanup());

registerEngine('jsonl-small', (dir) => createJsonlEngine(dir, { snapshotLines: 10 }));

const logOf = (cwd) => path.join(graphDir(cwd), 'graph.jsonl');
const lines = (cwd) => fs.readFileSync(logOf(cwd), 'utf8').split('\n').filter(Boolean);
/** An empty graph in a new project, without the first-open import. */
const fresh = (opts = {}) => {
  const cwd = env.project();
  return { cwd, graph: openGraph(cwd, { backfill: false, ...opts }) };
};
const session = (graph, id, attrs = {}) =>
  graph.addNode({ kind: 'session', key: keys.session('claude', id), attrs: { provider: 'claude', sessionId: id, ...attrs } });
/** Fold every line ever written (the rotated segments, then the live log), as a reader with no snapshot and no cache would. */
function replay(cwd) {
  const m = new Model();
  const seg = path.join(graphDir(cwd), 'segments');
  const parts = fs.existsSync(seg) ? fs.readdirSync(seg).filter((f) => /^\d+\.jsonl\.gz$/.test(f)).sort((x, y) => parseInt(x, 10) - parseInt(y, 10)) : [];
  const text = [...parts.map((f) => zlib.gunzipSync(fs.readFileSync(path.join(seg, f))).toString('utf8')), fs.readFileSync(logOf(cwd), 'utf8')].join('');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      m.skip();
      continue;
    }
    if (!(r.v === 2 && r.op === 'base')) m.apply(r);
  }
  return m;
}

test('the same node or edge added twice is stored once; attributes merge, newest first', () => {
  const { cwd, graph } = fresh();
  const a = session(graph, 'aaaa0000-0000-4000-8000-000000000001', { title: 'First' });
  assert.equal(a.id, tagOf('claude:aaaa0000-0000-4000-8000-000000000001'));
  assert.deepEqual(a.keys, ['claude:aaaa0000-0000-4000-8000-000000000001']);
  assert.equal(session(graph, 'aaaa0000-0000-4000-8000-000000000001', { title: 'First' }).id, a.id);
  assert.equal(lines(cwd).length, 1, 'nothing new, nothing written');

  const b = session(graph, 'bbbb0000-0000-4000-8000-000000000002');
  const e1 = graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'auto', confidence: 0.7 });
  const e2 = graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'auto', confidence: 0.7 });
  assert.deepEqual(e2, e1);
  assert.equal(e1.id, edgeId(b.id, 'continues', a.id));
  assert.match(e1.id, /^e-[0-9a-f]{12}$/);
  assert.equal(lines(cwd).length, 3);

  // A stronger "by" confirms it (one more line), a weaker one changes nothing.
  assert.equal(graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'explicit' }).by, 'explicit');
  assert.equal(graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'auto', confidence: 0.2 }).by, 'explicit');
  assert.equal(graph.neighbors(b.id, { types: ['continues'] }).length, 1);
  assert.equal(lines(cwd).length, 4);

  // Attributes: a new value replaces the old, others stay; fillOnly only fills gaps.
  graph.addNode({ kind: 'session', key: 'claude:aaaa0000-0000-4000-8000-000000000001', attrs: { title: 'Renamed', branch: 'main' } });
  graph.addNode({ kind: 'session', key: 'claude:aaaa0000-0000-4000-8000-000000000001', attrs: { title: 'Imported', folder: '.' }, by: 'import', fillOnly: true });
  const merged = graph.getNode(a.id);
  assert.deepEqual([merged.attrs.title, merged.attrs.branch, merged.attrs.folder, merged.attrs.provider], ['Renamed', 'main', '.', 'claude']);
  assert.equal(merged.by, 'auto', 'by says who wrote the first record');

  // related edges have no direction: the same edge either way round.
  const r1 = graph.addEdge({ from: a.id, to: b.id, type: 'related' });
  assert.equal(graph.addEdge({ from: b.id, to: a.id, type: 'related' }).id, r1.id);
  assert.equal(graph.neighbors(a.id, { types: ['related'], direction: 'out' }).length, 1);
  assert.equal(graph.neighbors(b.id, { types: ['related'], direction: 'out' }).length, 1);
});

test('unlink hides an edge and keeps its line; only the user brings back what the user removed', () => {
  const { cwd, graph } = fresh();
  const a = session(graph, 'aaaa0000-0000-4000-8000-00000000000a');
  const b = session(graph, 'bbbb0000-0000-4000-8000-00000000000b');
  const edge = graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'auto', confidence: 0.7 });
  const before = lines(cwd).length;
  assert.equal(graph.unlink(edge.id), true);
  assert.equal(graph.unlink(edge.id), false, 'already hidden');
  assert.equal(graph.unlink('e-000000000000'), false, 'no such edge');
  assert.equal(lines(cwd).length, before + 1);
  assert.ok(lines(cwd).some((l) => JSON.parse(l).op === 'edge' && JSON.parse(l).id === edge.id), 'the link line is still there');
  assert.deepEqual(graph.neighbors(b.id), []);
  assert.deepEqual(graph.neighbors(b.id, { includeHidden: true }).map((n) => [n.edge.id, n.edge.hidden]), [[edge.id, true]]);
  assert.deepEqual(graph.ancestors(b.id), []);

  assert.equal(graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'auto' }), null, 'never re-added automatically');
  assert.equal(graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'explicit' }), null, 'nor by a prompt');
  const back = graph.addEdge({ from: b.id, to: a.id, type: 'continues', by: 'user' });
  assert.equal(back.by, 'user');
  assert.equal(graph.ancestors(b.id)[0].node.id, a.id);

  // An edge CarryContext itself unlinked may come back by any means.
  const c = session(graph, 'cccc0000-0000-4000-8000-00000000000c');
  const auto = graph.addEdge({ from: c.id, to: a.id, type: 'related' });
  graph.unlink(auto.id, { by: 'auto' });
  assert.ok(graph.addEdge({ from: c.id, to: a.id, type: 'related' }));
});

test('tombstones hide a node from lists but keep its lineage; a newer write brings it back', () => {
  const { graph } = fresh();
  const a = session(graph, 'aaaa0000-0000-4000-8000-0000000000a1');
  const b = session(graph, 'bbbb0000-0000-4000-8000-0000000000b1');
  graph.addEdge({ from: b.id, to: a.id, type: 'continues' });
  assert.equal(graph.tombstone(a.id, { reason: 'handoff archived' }), true);
  assert.equal(graph.tombstone(a.id, { reason: 'again' }), false);
  assert.equal(graph.tombstone('cc-000000', { reason: 'x' }), false);
  assert.deepEqual(graph.nodes({ kind: 'session' }).map((n) => n.id), [b.id]);
  assert.equal(graph.nodes({ kind: 'session', includeTombstoned: true }).length, 2);
  assert.equal(graph.getNode(a.id).tombstone.reason, 'handoff archived');
  assert.equal(graph.ancestors(b.id)[0].node.id, a.id, 'lineage still connects through it');
  graph.addNode({ kind: 'session', key: keys.session('claude', 'aaaa0000-0000-4000-8000-0000000000a1') });
  assert.equal(graph.getNode(a.id).tombstone, undefined);
});

test('bad input is refused before anything is written', () => {
  const { cwd, graph } = fresh();
  const a = session(graph, 'aaaa0000-0000-4000-8000-0000000000f1');
  assert.throws(() => graph.addNode({ kind: 'nope', key: 'x' }), /Unknown node kind/);
  assert.throws(() => graph.addNode({ kind: 'branch', key: 'main' }), /starts with "branch:"/);
  assert.throws(() => graph.addNode({ kind: 'session', key: '' }), /needs a key/);
  assert.throws(() => graph.addNode({ kind: 'plan', key: 'plan:x', id: 'not-a-tag' }), /not a tag/);
  assert.throws(() => graph.addNode({ kind: 'plan', key: keys.session('claude', 'aaaa0000-0000-4000-8000-0000000000f1') }), /is a session, not a plan/);
  assert.throws(() => graph.addNode({ kind: 'session', key: 'claude:z', by: 'someone' }), /Unknown "by"/);
  assert.throws(() => graph.addNode({ kind: 'session', key: 'claude:z', attrs: [] }), /must be an object/);
  assert.throws(() => graph.addEdge({ from: a.id, to: 'cc-000000', type: 'continues' }), /No node cc-000000/);
  assert.throws(() => graph.addEdge({ from: a.id, to: a.id, type: 'continues' }), /two different nodes/);
  assert.throws(() => graph.addEdge({ from: a.id, to: 'cc-000000', type: 'root' }), /to itself/);
  assert.throws(() => graph.addEdge({ from: a.id, to: a.id, type: 'parent_of' }), /Unknown edge type/);
  assert.throws(() => graph.addEdge({ from: a.id, to: a.id, type: 'root', confidence: 2 }), /confidence/);
  assert.throws(() => graph.unlink('e-x', { by: 'robot' }), /Unknown "by"/);
  // Lines stay under 4 KB: long strings and lists are cut, and a record still too big is refused.
  const long = graph.addNode({ kind: 'session', key: 'claude:long', attrs: { title: 'x'.repeat(5000), topics: Array.from({ length: 80 }, (_, i) => `t${i}`) } });
  assert.equal(long.attrs.title.length, 1000);
  assert.equal(long.attrs.topics.length, 50);
  const count = lines(cwd).length;
  assert.throws(() => graph.addNode({ kind: 'session', key: 'claude:huge', attrs: { a: 'x'.repeat(999), b: 'x'.repeat(999), c: 'x'.repeat(999), d: 'x'.repeat(999), e: 'x'.repeat(999) } }), new RegExp(`under ${MAX_LINE_BYTES} bytes`));
  assert.equal(lines(cwd).length, count);
  assert.ok(lines(cwd).every((l) => Buffer.byteLength(l) + 1 < MAX_LINE_BYTES));
  // A root edge marks a session as a starting point, from itself to itself.
  assert.equal(graph.addEdge({ from: a.id, to: a.id, type: 'root' }).to, a.id);
  assert.throws(() => openGraph(cwd, { engine: 'nope' }), /No lineage storage engine "nope"/);
});

test('two processes appending 500 records each at the same time leave 1,000 whole lines', async () => {
  const cwd = env.project();
  const store = path.join(__dirname, '..', 'src', 'core', 'graph', 'store');
  const script = `
    const { openGraph } = require(${JSON.stringify(store)});
    const [cwd, who, startAt] = process.argv.slice(1);
    const graph = openGraph(cwd, { backfill: false });
    while (Date.now() < Number(startAt)) {} // start together
    for (let i = 0; i < 500; i++) graph.addNode({ kind: 'thread', key: 'thread:' + who + '-' + i, attrs: { title: who + ' thread ' + i + ' '.padEnd(200, '.') } });
  `;
  const startAt = Date.now() + 400;
  const run = (who) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, cwd, who, String(startAt)], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    });
  await Promise.all([run('a'), run('b')]);
  const all = lines(cwd);
  assert.equal(all.length, 1000);
  for (const line of all) assert.doesNotThrow(() => JSON.parse(line), line.slice(0, 80));
  const graph = openGraph(cwd, { backfill: false });
  assert.equal(graph.nodes({ kind: 'thread' }).length, 1000);
  const report = graph.verify();
  assert.equal(report.ok, true);
  assert.equal(report.records, 1000);
});

test('a damaged line is skipped and reported by line; a cut-off last line waits, and never swallows the next', () => {
  const { cwd, graph } = fresh();
  const a = session(graph, 'aaaa0000-0000-4000-8000-0000000000d1');
  fs.appendFileSync(logOf(cwd), '{"v":1,"op":"node","id":"cc-broke\n');
  fs.appendFileSync(logOf(cwd), JSON.stringify({ v: 1, op: 'edge', id: 'e-000000000000', from: a.id, to: a.id, type: 'root', by: 'auto', ts: '2026-01-01T00:00:00Z' }) + '\n');
  fs.appendFileSync(logOf(cwd), JSON.stringify({ v: 2, op: 'whatever', ts: '2026-01-01T00:00:00Z' }) + '\n');
  const b = session(graph, 'bbbb0000-0000-4000-8000-0000000000d2');
  fs.appendFileSync(logOf(cwd), '{"v":1,"op":"node","id":"cc-cut'); // a write cut short, no newline
  assert.equal(graph.getNode(b.id).id, b.id, 'the records around it load');
  assert.equal(graph.nodes().length, 2);

  let report = graph.verify();
  assert.equal(report.ok, false);
  assert.deepEqual(report.corrupt, [
    { line: 2, reason: 'not JSON (cut short or damaged)' },
    { line: 3, reason: 'not a valid record' },
  ]);
  assert.equal(report.corruptCount, 2);
  assert.equal(report.unsupported, 1, 'a newer format is skipped, not counted as damage');
  assert.equal(report.partialTail, true);
  assert.equal(report.nodes, 2);

  // The next write starts on a line of its own: the cut-off line becomes one more damaged line.
  const c = session(graph, 'cccc0000-0000-4000-8000-0000000000d3');
  assert.ok(graph.getNode(c.id));
  report = graph.verify();
  assert.equal(report.partialTail, false);
  assert.deepEqual(report.corrupt.map((x) => x.line), [2, 3, 6]);
  assert.equal(createJsonlEngine(graphDir(cwd)).read().nodes.size, 3, 'a new reader agrees');
});

test('snapshot plus the rest of the log is exactly a full replay', () => {
  const { cwd, graph } = fresh({ engine: 'jsonl-small' });
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(session(graph, `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, { title: `s${i}` }).id);
  const branch = graph.addNode({ kind: 'branch', key: 'branch:main', attrs: { name: 'main' } });
  for (let i = 1; i < 12; i++) graph.addEdge({ from: ids[i], to: ids[i - 1], type: 'continues', confidence: 0.7 });
  for (const id of ids) graph.addEdge({ from: id, to: branch.id, type: 'on_branch' });
  const e = graph.addEdge({ from: ids[3], to: ids[7], type: 'related' });
  graph.unlink(e.id);
  graph.addEdge({ from: ids[3], to: ids[7], type: 'related', by: 'user' });
  graph.unlink(edgeId(ids[5], 'continues', ids[4]));
  graph.tombstone(ids[2], { reason: 'archived' });
  graph.tombstone(ids[9], { reason: 'archived' });
  session(graph, `${String(9).padStart(8, '0')}-0000-4000-8000-000000000000`, { title: 'back' });
  fs.appendFileSync(logOf(cwd), 'garbage\n');
  for (let i = 0; i < 3; i++) session(graph, `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, { title: `renamed ${i}` });

  assert.ok(fs.existsSync(path.join(graphDir(cwd), 'graph.snapshot.json')), 'written once 10 lines were added');
  const full = replay(cwd).toJSON();
  assert.deepEqual(graph.model.toJSON(), full, 'the store, folding as it went');
  const reader = createJsonlEngine(graphDir(cwd), { snapshotLines: Infinity });
  assert.deepEqual(reader.read().toJSON(), full, 'a new reader: snapshot, then the rest');
  assert.equal(reader.info().fromSnapshot, true);
  assert.ok(reader.info().offset > 0);
  assert.ok(reader.info().segments > 0, 'the log was rotated as it grew');
  const report = graph.verify({ deep: true });
  assert.equal(report.snapshot.usable, true);
  assert.equal(report.snapshot.matches, true, 'the snapshot is what replaying every segment and the live log gives');
  assert.deepEqual([report.segments.gaps, report.segments.damaged], [[], []]);
  assert.equal(report.corruptCount, 1, 'the garbage line, wherever it is now');
  const plain = graph.verify();
  assert.equal(plain.snapshot.matches, undefined, 'without the segments there is nothing to compare it with');

  // snapshot() folds everything in now; a reader then has nothing left to replay.
  assert.equal(graph.snapshot().written, true);
  const after = createJsonlEngine(graphDir(cwd), { snapshotLines: Infinity });
  assert.deepEqual(after.read().toJSON(), full);
  assert.equal(after.info().tailLines, 0);
});

test('a snapshot that no longer fits the log, or is damaged, is ignored', () => {
  const { cwd, graph } = fresh();
  session(graph, 'aaaa0000-0000-4000-8000-0000000000e1');
  session(graph, 'bbbb0000-0000-4000-8000-0000000000e2');
  graph.snapshot();
  // The log replaced by another one (say, an old backup): the snapshot belongs to the old one.
  const other = fresh();
  session(other.graph, 'cccc0000-0000-4000-8000-0000000000e3');
  session(other.graph, 'dddd0000-0000-4000-8000-0000000000e4');
  session(other.graph, 'eeee0000-0000-4000-8000-0000000000e5');
  fs.copyFileSync(logOf(other.cwd), logOf(cwd));
  const reader = createJsonlEngine(graphDir(cwd), { snapshotLines: Infinity });
  assert.deepEqual(reader.read().nodeList().map((n) => n.attrs.sessionId.slice(0, 4)).sort(), ['cccc', 'dddd', 'eeee']);
  assert.equal(reader.info().fromSnapshot, false);
  const report = createJsonlEngine(graphDir(cwd)).verify();
  assert.deepEqual([report.ok, report.snapshot.present, report.snapshot.usable, report.snapshot.matches], [true, true, false, undefined]);

  fs.writeFileSync(path.join(graphDir(cwd), 'graph.snapshot.json'), '{"format":"carrycontext-graph-snapshot/1","offset":0,"lines":0,"check":"","state":{"v":1,"nodes":"nope"}}');
  const damaged = createJsonlEngine(graphDir(cwd), { snapshotLines: Infinity });
  assert.equal(damaged.read().nodes.size, 3);
  assert.equal(damaged.info().fromSnapshot, false);
});

test('a write by another process is picked up; the copy in memory is reused while nothing changed', () => {
  const { cwd, graph } = fresh();
  const a = session(graph, 'aaaa0000-0000-4000-8000-0000000000c1');
  const first = graph.model;
  assert.equal(graph.model, first, 'nothing changed: the same copy');
  const otherProcess = createJsonlEngine(graphDir(cwd));
  otherProcess.append({ v: 1, op: 'node', id: 'branch:dev', kind: 'branch', key: 'branch:dev', attrs: { name: 'dev' }, by: 'auto', ts: new Date().toISOString() });
  assert.equal(graph.getNode('branch:dev').attrs.name, 'dev');
  assert.ok(graph.getNode(a.id));
  assert.equal(graph.findByKey('branch:dev').id, 'branch:dev');
  // A log that was replaced rather than grown is read again from the start.
  fs.writeFileSync(logOf(cwd), lines(cwd)[1] + '\n');
  assert.equal(graph.getNode(a.id), undefined);
  assert.ok(graph.getNode('branch:dev'));
});

test('a tag taken by another key: the newer node gets 8 characters, and every tag stays as it is', () => {
  const { cwd } = fresh();
  // These two keys share their 6-character tag.
  const [k1, k2] = [keys.thread('c-15009'), keys.thread('c-53369')];
  assert.equal(tagOf(k1), tagOf(k2));
  const graph = openGraph(cwd, { backfill: false });
  const first = graph.addNode({ kind: 'thread', key: k1 });
  const second = graph.addNode({ kind: 'thread', key: k2 });
  assert.equal(first.id, tagOf(k1));
  assert.equal(second.id, tagOf(k2, 8));
  assert.equal(graph.addNode({ kind: 'thread', key: k2, attrs: { title: 'again' } }).id, second.id);
  assert.equal(graph.idFor('thread', k2), second.id);
  assert.equal(createJsonlEngine(graphDir(cwd)).read().findByKey(k2).id, second.id, 'a new reader resolves it the same');
  // A tag given elsewhere (plan.json) is used as is; a key already known keeps its id regardless.
  assert.equal(graph.addNode({ kind: 'plan', key: 'plan:p', id: 'cc-trn2vx' }).id, 'cc-trn2vx');
  assert.equal(graph.addNode({ kind: 'plan', key: 'plan:p', id: 'cc-000000' }).id, 'cc-trn2vx');
});

test('findBySession: a full id, the 8 characters old handoffs show, and an imported partial id', () => {
  const { cwd, graph } = fresh();
  const full = '1a2b3c4d-1111-4222-8333-444455556666';
  const partial = graph.addNode({ kind: 'session', key: keys.session('claude', '1a2b3c4d'), attrs: { provider: 'claude', sessionId: '1a2b3c4d', partialId: true }, by: 'import' });
  assert.equal(graph.findBySession('claude', full).id, partial.id, 'a full id finds its partial import');
  assert.equal(graph.findBySession('claude', '1a2b3c4d').id, partial.id);
  assert.equal(graph.findBySession('codex', full), undefined);
  assert.equal(graph.findBySession('claude', '1a2b3c4e-1111-4222-8333-444455556666'), undefined);

  // Saving that session with its full id fills it in, under the same tag.
  const [tag] = recordSessions(graph, { cwd, entries: [entry(full, { title: 'Payments' })] });
  assert.equal(tag, partial.id);
  const node = graph.getNode(tag);
  assert.deepEqual([node.attrs.sessionId, node.attrs.partialId, node.attrs.title], [full, false, 'Payments']);
  assert.deepEqual(node.keys, ['claude:1a2b3c4d', `claude:${full}`]);
  assert.equal(graph.findBySession('claude', full).id, tag);
  assert.equal(graph.findBySession('claude', '1a2b3c4d').id, tag);

  // An 8-character id finds the newest full session it begins.
  const older = session(graph, '9f8e7d6c-0000-4000-8000-000000000001', { lastAt: '2026-01-01T00:00:00Z' });
  const newer = session(graph, '9f8e7d6c-0000-4000-8000-000000000002', { lastAt: '2026-02-01T00:00:00Z' });
  assert.equal(graph.findBySession('claude', '9f8e7d6c').id, newer.id);
  assert.notEqual(older.id, newer.id);
  // Gemini ids share their first 8 characters ("session-"), so they only match in full.
  graph.addNode({ kind: 'session', key: keys.session('gemini', 'session-abc'), attrs: { provider: 'gemini', sessionId: 'session-abc' } });
  assert.equal(graph.findBySession('gemini', 'session-'), undefined);
  assert.equal(graph.findBySession('gemini', 'session-abc').attrs.sessionId, 'session-abc');
});

test('ancestors and descendants: nearest first, each once, cycle-safe, never deeper than asked', () => {
  const { graph } = fresh();
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => session(graph, `${x.repeat(8)}-0000-4000-8000-000000000000`).id);
  graph.addEdge({ from: b, to: a, type: 'continues' });
  graph.addEdge({ from: c, to: b, type: 'continues' });
  graph.addEdge({ from: a, to: c, type: 'continues' }); // a cycle a ← b ← c ← a
  graph.addEdge({ from: d, to: c, type: 'forks' });
  assert.deepEqual(graph.ancestors(c).map((x) => [x.node.id, x.depth]), [[b, 1], [a, 2]]);
  assert.deepEqual(graph.ancestors(c, { depth: 1 }).map((x) => x.node.id), [b]);
  assert.deepEqual(graph.ancestors(c, { depth: 0 }), []);
  assert.deepEqual(graph.descendants(c).map((x) => [x.node.id, x.depth]).sort(), [[a, 1], [b, 2], [d, 1]].sort());
  assert.deepEqual(graph.descendants(c, { types: ['continues'] }).map((x) => x.node.id), [a, b]);

  // merges: `from` merges into `to`, so `to` carries on from it.
  const [m1, m2] = ['e', 'f'].map((x) => session(graph, `${x.repeat(8)}-0000-4000-8000-000000000000`).id);
  graph.addEdge({ from: m1, to: m2, type: 'merges' });
  assert.deepEqual(graph.ancestors(m2).map((x) => x.node.id), [m1]);
  assert.deepEqual(graph.descendants(m1).map((x) => x.node.id), [m2]);

  // linkTo never makes a cycle, nor links a session to itself.
  assert.equal(linkTo(graph, m1, m2, 'explicit', 1), null);
  assert.equal(linkTo(graph, m1, m1, 'explicit', 1), null);
  assert.equal(linkTo(graph, m1, 'cc-000000', 'explicit', 1), null, 'a tag from another project');
});

test('related: same task, same branch and shared files, best first; unplaced: sessions nothing places', () => {
  const { graph } = fresh();
  const s = ['1', '2', '3', '4', '5', '6'].map((x) => session(graph, `${x.repeat(8)}-0000-4000-8000-000000000000`, { lastAt: `2026-01-0${x}T00:00:00Z` }).id);
  const task = graph.addNode({ kind: 'task', key: keys.task('p', 'T1'), attrs: { taskId: 'T1' } }).id;
  const main = graph.addNode({ kind: 'branch', key: 'branch:main' }).id;
  const file = graph.addNode({ kind: 'file', key: 'file:src/a.js' }).id;
  for (const x of [s[0], s[1]]) graph.addEdge({ from: x, to: task, type: 'part_of', confidence: 0.9 });
  for (const x of [s[0], s[2]]) graph.addEdge({ from: x, to: main, type: 'on_branch' });
  for (const x of [s[0], s[1]]) graph.addEdge({ from: x, to: file, type: 'touches' });
  const related = graph.related(s[0]);
  assert.deepEqual(related.map((r) => [r.node.id, r.score, r.reasons]), [
    [s[1], 2.631, ['same task', '1 shared file']],
    [s[2], 1, ['same branch']],
  ]);
  assert.equal(graph.related(s[0], { limit: 1 }).length, 1);
  assert.deepEqual(graph.related('cc-000000'), []);

  graph.addEdge({ from: s[3], to: s[2], type: 'continues', confidence: 0.7 });
  graph.addEdge({ from: s[4], to: s[4], type: 'root', by: 'user' });
  const removed = graph.addEdge({ from: s[5], to: s[2], type: 'continues', confidence: 0.7 });
  graph.unlink(removed.id, { by: 'user' });
  // s[0], s[1]: part_of; s[3]: continues (and s[2] through it); s[4]: root. s[5]: the user removed its
  // only link, so it is unplaced again (T8: every chat is placed or listed; it is never suggested again).
  assert.deepEqual(graph.unplaced().map((n) => n.id), [s[5]]);
  graph.addEdge({ from: s[5], to: s[5], type: 'root', by: 'user' });
  assert.deepEqual(graph.unplaced().map((n) => n.id), []);
  const loose = session(graph, '77777777-0000-4000-8000-000000000000', { lastAt: '2026-03-01T00:00:00Z' });
  const looser = session(graph, '88888888-0000-4000-8000-000000000000', { lastAt: '2026-02-01T00:00:00Z' });
  graph.addEdge({ from: loose.id, to: main, type: 'on_branch' });
  assert.deepEqual(graph.unplaced().map((n) => n.id), [loose.id, looser.id], 'a branch or a file does not place a session');
});

/** A session being saved, as handoff.js prepares it. */
function entry(id, { provider = 'claude', title = '', branches = [], files = [], topics = [], messages = [], injected } = {}) {
  return { ref: { provider, id, path: '', updatedAt: Date.now(), ...(injected ? { injected } : {}) }, messages, title, branches, files, topics };
}

test("recording a save: the session, its branches and files, the task on its branch, and a handoff's lineage", () => {
  const { cwd, graph } = fresh();
  const task = graph.addNode({ kind: 'task', key: keys.task('lineage-2026-12', 'T1'), id: 'cc-8583p0', attrs: { taskId: 'T1', title: 'Identity graph', branch: 'feature/T1', status: 'in-progress' } });
  const plan = graph.addNode({ kind: 'plan', key: keys.plan('lineage-2026-12'), id: 'cc-trn2vx', attrs: { title: 'Lineage' } });
  graph.addEdge({ from: task.id, to: plan.id, type: 'part_of', by: 'import' });
  const [parent] = recordSessions(graph, { cwd, entries: [entry('aaaa1111-0000-4000-8000-000000000000', { title: 'Plan it', branches: ['main'] })] });
  const resume = { role: 'user', text: `Read .codex/handoff.md. ... continue from its "Next steps". CarryContext tag: ${parent} (continue from this session).`, ts: '2026-12-09T10:00:00Z' };
  const files = Array.from({ length: 60 }, (_, i) => `src/f${i}.js`).concat('x'.repeat(600));
  const [child] = recordSessions(graph, {
    cwd,
    entries: [entry('bbbb2222-0000-4000-8000-000000000000', { provider: 'codex', title: 'Build it', branches: ['main', 'feature/T1'], files, topics: ['graph'], messages: [resume] })],
  });
  const node = graph.getNode(child);
  assert.deepEqual([node.attrs.provider, node.attrs.branch, node.attrs.folder, node.attrs.firstAt, node.attrs.topics], ['codex', 'feature/T1', '.', '2026-12-09T10:00:00.000Z'.replace('.000', ''), ['graph']]);
  assert.deepEqual(graph.neighbors(child, { types: ['on_branch'] }).map((n) => n.node.id).sort(), ['branch:feature/T1', 'branch:main']);
  const touched = graph.neighbors(child, { types: ['touches'] }).map((n) => n.node.attrs.path);
  assert.equal(touched.length, 50, 'at most 50 files');
  assert.ok(touched.includes('src/f59.js') && !touched.includes('src/f0.js'), 'the last ones');
  const up = graph.neighbors(child, { direction: 'out', types: ['continues', 'part_of'] }).map((n) => [n.node.id, n.edge.type, n.edge.by, n.edge.confidence]);
  assert.deepEqual(up.sort(), [[parent, 'continues', 'explicit', 1], [task.id, 'part_of', 'auto', 0.9]].sort());

  const handoffFile = path.join(cwd, '.carrycontext', 'branches', 'main', 'handoffs', 'codex-build-it.md');
  const h = recordHandoff(graph, { cwd, file: handoffFile, sessions: [child] });
  assert.equal(graph.getNode(h).attrs.file, 'branches/main/handoffs/codex-build-it.md');
  assert.equal(h, tagOf('handoff:branches/main/handoffs/codex-build-it.md'));
  assert.deepEqual(graph.neighbors(h, { types: ['handoff_of'] }).map((n) => n.node.id), [child]);
  // Pasting a handoff's Tag links to the session it was made from.
  const [third] = recordSessions(graph, { cwd, entries: [entry('cccc3333-0000-4000-8000-000000000000', { messages: [{ role: 'user', text: `- **Tag:** ${h}\n\n## Goal\n` }] })] });
  assert.equal(graph.ancestors(third, { depth: 1 })[0].node.id, child);

  const info = lineageOf(graph, child);
  assert.equal(info.parent.node.id, parent);
  assert.equal(info.task.id, task.id);
  assert.equal(info.plan.id, plan.id);
  assert.deepEqual(info.children.map((c) => c.node.id), [third]);
  const text = renderLineage(info);
  assert.match(text, new RegExp(`^- \\*\\*Continues:\\*\\* ${parent} · Plan it \\(claude, \`main\`\\)$`, 'm'));
  assert.match(text, new RegExp(`^- \\*\\*Continued by:\\*\\* ${third}`, 'm'));
  assert.match(text, /^- \*\*Task:\*\* cc-8583p0 · T1 Identity graph · plan cc-trn2vx · Lineage$/m);
  assert.doesNotMatch(text, /Related:\*\* .*cc-8583p0/);
  assert.equal(renderLineage({ children: [], related: [] }), '');
});

const OLD = (sources, extra = '', files = '') =>
  `<!-- carrycontext:handoff v1 -->\n# Handoff: app\n\n- **Session:** Old work\n- **Description:** pay page\n- **Updated:** 2026-11-01T10:00:00Z\n- **Trigger:** test\n- **Sources:** ${sources}${extra}\n- **Summarizer:** heuristic\n\n## Goal\n\nShip it\n${files ? `\n## Files & code\n\n**Edited**\n${files}\n\n**Read**\n- \`src/read.js\`\n` : ''}`;

function writePlan(cwd) {
  const dir = path.join(cwd, '.carrycontext', 'tasks', 'lineage-2026-12');
  fs.mkdirSync(dir, { recursive: true });
  const plan = {
    format: 'carrycontext-plan/1',
    id: 'lineage-2026-12',
    tag: 'cc-trn2vx',
    title: 'Lineage, resume, chat and task handoffs',
    status: 'active',
    created: '2026-12-09',
    parent: { tag: 'cc-mzatpq', kind: 'session', provider: 'claude', sessionId: '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1', branch: 'main' },
    tasks: [
      { id: 'T1', tag: 'cc-8583p0', title: 'Identity graph', folder: 'T1-identity-graph', branch: 'feature/T1-identity-graph', model: 'Opus 5.5', effort: 'xhigh', needs: [], status: 'in-progress' },
      { id: 'T2', tag: 'cc-9wdz10', title: 'Resume and open sessions', folder: 'T2-resume', branch: 'feature/T2-resume', model: 'Sonnet 5.5', effort: 'medium', needs: ['T1'], status: 'blocked' },
    ],
  };
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(plan, null, 2));
  fs.mkdirSync(path.join(cwd, '.carrycontext', 'tasks', 'not-a-plan'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.carrycontext', 'tasks', 'not-a-plan', 'plan.json'), '{"format":"other"}');
}

test('first open imports saved handoffs and plans, once; importing again adds nothing', () => {
  const cwd = env.project();
  const dir = path.join(cwd, '.carrycontext', 'handoffs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude-old-work--pay-page.md'), OLD('claude `1a2b3c4d` (3 msgs)', '', '- `./src/pay.js`\n- `~/notes.txt`\n- `../other/x.js`'));
  fs.writeFileSync(path.join(dir, 'claude-codex-compact-all--both.md'), OLD('claude `aaaa1111` (3 msgs), codex `bbbb2222` (2 msgs)', '', '- `src/both.js`'));
  fs.writeFileSync(path.join(dir, 'claude-moved--q.md'), OLD('claude `cccc3333` (1 msgs)').replace('Old work', 'Moved question'));
  // Saved with tags: the plan's own parent session, and a session that continues it.
  const tagged = '\n- **Tag:** cc-mzatpq\n- **Session IDs:** claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`\n- **Topics:** #lineage #plan';
  fs.writeFileSync(path.join(dir, 'claude-plan--made.md'), OLD('claude `8f01aa46` (40 msgs)', tagged).replace('Old work', 'Plan the lineage work'));
  const childId = 'dddd4444-0000-4000-8000-000000000000';
  const childTag = tagOf(`claude:${childId}`);
  fs.writeFileSync(path.join(dir, 'claude-child--go.md'), OLD('claude `dddd4444` (4 msgs)', `\n- **Tag:** ${childTag}\n- **Parent:** cc-mzatpq\n- **Task:** cc-8583p0 (T1)\n- **Session IDs:** claude \`${childId}\``));
  writePlan(cwd);

  const graph = openGraph(cwd);
  const count = lines(cwd).length;
  assert.ok(count > 0);
  assert.equal(graph.verify().ok, true);

  // Old handoffs: sessions by their 8 characters.
  const old = graph.findBySession('claude', '1a2b3c4d');
  assert.deepEqual([old.attrs.partialId, old.keys[0], old.by, old.attrs.title, old.id], [true, 'claude:1a2b3c4d', 'import', 'Old work', tagOf('claude:1a2b3c4d')]);
  assert.deepEqual(graph.neighbors(old.id, { types: ['touches'] }).map((n) => n.node.id), ['file:src/pay.js'], 'only files inside the project');
  const merged = ['aaaa1111', 'bbbb2222'].map((id, i) => graph.findBySession(['claude', 'codex'][i], id));
  assert.ok(merged.every((n) => n.attrs.partialId));
  assert.ok(merged.every((n) => !graph.neighbors(n.id, { types: ['touches'] }).length), "a merged handoff's files can't be told apart");
  assert.equal(graph.findBySession('claude', 'cccc3333'), undefined, 'a moved question is no session');
  assert.equal(graph.nodes({ kind: 'handoff' }).length, 5);

  // The plan: its parent session, its tasks, and how they link.
  const p = graph.getNode('cc-trn2vx');
  assert.deepEqual([p.kind, p.attrs.planId, p.attrs.folder, p.by], ['plan', 'lineage-2026-12', 'tasks/lineage-2026-12', 'import']);
  assert.deepEqual(graph.ancestors('cc-trn2vx').map((a) => [a.node.id, a.edge.type]), [['cc-mzatpq', 'continues']]);
  const t1 = graph.getNode('cc-8583p0');
  assert.deepEqual([t1.kind, t1.attrs.taskId, t1.attrs.branch, t1.attrs.folder, t1.attrs.model, t1.attrs.plan], ['task', 'T1', 'feature/T1-identity-graph', 'tasks/lineage-2026-12/T1-identity-graph', 'Opus 5.5', 'cc-trn2vx']);
  assert.deepEqual(graph.getNode('cc-9wdz10').attrs.needs, ['T1']);
  assert.deepEqual(graph.neighbors('cc-trn2vx', { types: ['part_of'], direction: 'in' }).map((n) => n.node.id).sort(), ['cc-8583p0', 'cc-9wdz10']);
  assert.equal(graph.nodes({ kind: 'plan' }).length, 1, 'a folder without a plan of this format is skipped');

  // The plan's parent and the tagged handoff are the same session: one node, filled in by both.
  const parent = graph.getNode('cc-mzatpq');
  assert.deepEqual([parent.attrs.sessionId, parent.attrs.title, parent.attrs.partialId, parent.attrs.topics], ['8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1', 'Plan the lineage work', undefined, ['lineage', 'plan']]);
  assert.deepEqual(graph.neighbors(childTag, { types: ['continues'], direction: 'out' }).map((n) => [n.node.id, n.edge.by]), [['cc-mzatpq', 'import']], 'from its Parent line');
  assert.deepEqual(graph.neighbors(childTag, { types: ['part_of'], direction: 'out' }).map((n) => [n.node.id, n.edge.by]), [['cc-8583p0', 'import']], 'from its Task line');

  // Again: by hand, and by opening it again.
  backfill(graph, cwd);
  openGraph(cwd);
  assert.equal(lines(cwd).length, count);
});

test('first open of a project with nothing saved creates an empty graph, so it is not tried again', () => {
  const cwd = env.project();
  const graph = openGraph(cwd);
  assert.ok(fs.existsSync(logOf(cwd)));
  assert.equal(fs.readFileSync(logOf(cwd), 'utf8'), '');
  assert.deepEqual(graph.nodes(), []);
  assert.deepEqual(graph.verify().warnings, []);
  assert.equal(graph.verify().ok, true);
});

test('5,000 sessions and about 25,000 edges load in well under 300 ms', () => {
  const cwd = env.project();
  const dir = graphDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  let t = Date.parse('2026-01-01T00:00:00Z');
  const ts = () => new Date((t += 1000)).toISOString();
  const node = (id, kind, key, attrs) => out.push(JSON.stringify({ v: 1, op: 'node', id, kind, key, attrs, by: 'auto', ts: ts() }));
  const edge = (from, type, to) => out.push(JSON.stringify({ v: 1, op: 'edge', id: edgeId(from, type, to), from, to, type, by: 'auto', confidence: 1, ts: ts() }));
  for (let b = 0; b < 100; b++) node(`branch:b${b}`, 'branch', `branch:b${b}`, { name: `b${b}` });
  for (let f = 0; f < 3000; f++) node(`file:src/m${f % 40}/f${f}.js`, 'file', `file:src/m${f % 40}/f${f}.js`, { path: `src/m${f % 40}/f${f}.js` });
  const ids = [];
  for (let i = 0; i < 5000; i++) {
    const sid = `${(0x10000000 + i * 7919).toString(16)}-1111-4222-8333-${String(i).padStart(12, '0')}`;
    const id = tagOf(`claude:${sid}`, 8);
    ids.push(id);
    node(id, 'session', `claude:${sid}`, { provider: 'claude', sessionId: sid, title: `Session ${i} about module ${i % 40}`, branch: `b${i % 100}`, folder: '.', firstAt: ts(), lastAt: ts(), topics: ['graph', `m${i % 40}`] });
    edge(id, 'on_branch', `branch:b${i % 100}`);
    if (i) edge(id, 'continues', ids[i - 1]);
    for (let k = 0; k < 3; k++) edge(id, 'touches', `file:src/m${(i + k) % 40}/f${(i * 3 + k) % 3000}.js`);
  }
  fs.writeFileSync(path.join(dir, 'graph.jsonl'), out.join('\n') + '\n');

  // The best of three runs: other test files running at the same time (npm test runs them in
  // parallel) or a slow CI machine can stall one run, but not all three; a real slowdown slows each.
  const time = (fn) => {
    let best = { result: undefined, ms: Infinity };
    for (let i = 0; i < 3; i++) {
      const start = process.hrtime.bigint();
      const result = fn();
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      if (ms < best.ms) best = { result, ms };
    }
    return best;
  };
  const replayed = time(() => createJsonlEngine(dir, { snapshotLines: Infinity }).read());
  assert.equal(replayed.result.nodes.size, 8100);
  assert.equal(replayed.result.edges.size, 24999);
  createJsonlEngine(dir).read(); // writes the snapshot (and rotates the log)
  let reader = createJsonlEngine(dir);
  const snapped = time(() => (reader = createJsonlEngine(dir)).read());
  assert.equal(reader.info().fromSnapshot, true);
  assert.equal(snapped.result.edges.size, 24999);
  const walked = time(() => snapped.result.walk(ids[4999], 'up', { depth: 100 }));
  assert.equal(walked.result.length, 100);
  test.diagnostic?.(`full replay ${replayed.ms.toFixed(0)} ms, from snapshot ${snapped.ms.toFixed(0)} ms`);
  assert.ok(replayed.ms < within(300), `full replay took ${replayed.ms} ms`);
  assert.ok(snapped.ms < within(300), `loading from the snapshot took ${snapped.ms} ms`);
});

test('nothing in src/core/graph imports vscode, and the package has no runtime dependencies', () => {
  const dir = path.join(__dirname, '..', 'src', 'core', 'graph');
  for (const f of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /require\(\s*['"]vscode['"]\s*\)|from\s+['"]vscode['"]/, f);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
});
