// Graph compaction (T9): one handoff node per session, the fold of graphs T1's code wrote (a node per
// version), log rotation into compressed segments, the lean snapshot, and verify({deep}).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { sandbox } = require('./helpers/env');

const env = sandbox();
const { storeDir } = require('../src/core/config');
const { openGraph, graphDir, registerEngine } = require('../src/core/graph/store');
const { createJsonlEngine, SNAPSHOT_FORMAT } = require('../src/core/graph/jsonl');
const { Model, edgeId } = require('../src/core/graph/model');
const { keys, tagOf } = require('../src/core/graph/tags');
const { recordHandoff } = require('../src/core/graph/lineage');
test.after(() => env.cleanup());

const FIXTURE = path.join(__dirname, 'fixtures', 'graph-t1');
const expected = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'expected.json'), 'utf8'));
registerEngine('jsonl-tiny', (dir) => createJsonlEngine(dir, { snapshotLines: 8 }));

/** A project whose graph is the one T1's code wrote (fixtures/graph-t1). */
function oldGraph() {
  const cwd = env.project();
  const dir = graphDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['graph.jsonl', 'graph.snapshot.json']) fs.copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  return { cwd, dir };
}

const fresh = (engine = 'jsonl') => {
  const cwd = env.project();
  return { cwd, dir: graphDir(cwd), graph: openGraph(cwd, { backfill: false, engine }) };
};
const session = (graph, id, attrs = {}) => graph.addNode({ kind: 'session', key: keys.session('claude', id), attrs: { provider: 'claude', sessionId: id, ...attrs } });
const lineageOf = (m, id) => ({ ancestors: m.walk(id, 'up', { depth: 50 }).map((x) => x.node.id), descendants: m.walk(id, 'down', { depth: 50 }).map((x) => x.node.id) });
const segmentsOf = (dir) => (fs.existsSync(path.join(dir, 'segments')) ? fs.readdirSync(path.join(dir, 'segments')).filter((f) => /^\d+\.jsonl\.gz$/.test(f)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)) : []);
/** Every line ever written: the segments, in order, then the live log. */
function allLines(dir) {
  const parts = segmentsOf(dir).map((f) => zlib.gunzipSync(fs.readFileSync(path.join(dir, 'segments', f))).toString('utf8'));
  return [...parts, fs.readFileSync(path.join(dir, 'graph.jsonl'), 'utf8')].join('').split('\n').filter(Boolean);
}
const isBase = (r) => r.v === 2 && r.op === 'base';

test('a graph T1\'s code wrote (a node per handoff version) loads as one handoff node per session, the same every time', () => {
  const { dir } = oldGraph();
  const fromSnapshot = createJsonlEngine(dir, { snapshotLines: Infinity });
  const m = fromSnapshot.read();
  assert.equal(fromSnapshot.info().fromSnapshot, true, 'T1\'s snapshot (format 1) is read');
  const again = createJsonlEngine(dir, { snapshotLines: Infinity }).read();
  assert.deepEqual(again.toJSON(), m.toJSON(), 'loading it twice gives the same state');
  // Replaying the log alone, with no snapshot, folds to the same graph.
  const replayed = new Model();
  for (const line of fs.readFileSync(path.join(dir, 'graph.jsonl'), 'utf8').split('\n').filter(Boolean)) replayed.apply(JSON.parse(line));
  assert.deepEqual(replayed.toJSON(), m.toJSON(), 'the snapshot path and the replay path agree');

  const handoffs = m.nodeList({ kind: 'handoff', includeTombstoned: true });
  const sessionsWithHandoffs = [...new Set(expected.handoffs.map((h) => h.session))].sort();
  assert.deepEqual(handoffs.map((h) => h.attrs.session).sort(), sessionsWithHandoffs, 'one handoff node per session');
  assert.ok(handoffs.every((h) => !h.tombstone), 'none is removed: archived handoffs still exist, and every latest does');

  for (const h of expected.handoffs) {
    const home = m.handoffOf(h.session);
    assert.equal(m.getNode(h.id).id, home.id, `${h.id}, a version's own tag, still finds its session's handoff node`);
    const found = m.findByKey(keys.handoff(h.file));
    const listed = home.attrs.versions.some((v) => v.file === h.file);
    if (h.exists) {
      assert.equal(found?.id, home.id, `findByKey resolves ${h.file}`);
      assert.ok(listed, `${h.file} is listed`);
    } else {
      assert.ok(!listed, `${h.file} was deleted, so it is no longer listed`);
    }
  }
  for (const home of handoffs) {
    const dates = home.attrs.versions.map((v) => v.at);
    assert.deepEqual(dates, [...dates].sort().reverse(), 'versions are newest first');
    assert.deepEqual(home.attrs.latest, home.attrs.versions[0]);
    assert.equal(home.attrs.file, home.attrs.latest.file);
    const of = m.neighbors(home.id, { types: ['handoff_of'] }).map((x) => x.node.id);
    assert.equal(new Set(of).size, of.length, 'duplicate handoff_of edges collapsed');
    const expectedOf = [...new Set(expected.handoffs.filter((h) => h.session === home.attrs.session).flatMap((h) => h.sessions))].sort();
    assert.deepEqual(of.sort(), expectedOf);
  }
  for (const [id, want] of Object.entries(expected.sessions)) {
    const got = lineageOf(m, id);
    assert.deepEqual(got.ancestors, want.ancestors, `ancestors of ${id}`);
    assert.deepEqual(got.descendants, want.descendants, `descendants of ${id}`);
  }
  assert.ok(m.health().edges < expected.verify.edges, 'fewer edges than T1 stored');
  assert.equal(m.health().dangling.length, 0);
});

test('opening it rotates it: T1\'s log becomes segment 0 as it was, and the lean snapshot keeps every lineage edge', () => {
  const { cwd, dir } = oldGraph();
  const original = fs.readFileSync(path.join(dir, 'graph.jsonl'));
  const graph = openGraph(cwd);
  void graph.model; // an older format is snapshotted again on the first read
  assert.deepEqual(segmentsOf(dir), ['0.jsonl.gz']);
  assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'segments', '0.jsonl.gz'))).equals(original), 'the segment holds the old log byte for byte');
  const live = fs.readFileSync(path.join(dir, 'graph.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.equal(live.length, 1);
  assert.deepEqual({ ...JSON.parse(live[0]), ts: 0 }, { v: 2, op: 'base', ts: 0, seg: 1, at: original.length });
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'graph.snapshot.json'), 'utf8'));
  assert.equal(snap.format, SNAPSHOT_FORMAT);
  assert.ok(fs.statSync(path.join(dir, 'graph.snapshot.json')).size < fs.statSync(path.join(FIXTURE, 'graph.snapshot.json')).size / 2, 'and it is much smaller');

  const reader = createJsonlEngine(dir);
  const m = reader.read();
  assert.equal(reader.info().fromSnapshot, true);
  for (const [id, want] of Object.entries(expected.sessions)) assert.deepEqual(lineageOf(m, id), { ancestors: want.ancestors, descendants: want.descendants }, id);
  // The removed session (cc-j9qeq4, "Spike") keeps its id, keys, tombstone and lineage, not its details.
  const spike = Object.keys(expected.sessions).find((id) => expected.sessions[id].sessionId === 'cccc3333');
  const node = m.getNode(spike);
  assert.ok(node.tombstone && node.keys.length);
  assert.deepEqual(node.attrs, {});
  assert.deepEqual(
    m.neighbors(spike).map((x) => x.edge.type),
    ['continues', 'handoff_of'],
    'its continues edge stays; its touches and on_branch edges go',
  );
  const report = graph.verify({ deep: true });
  assert.deepEqual([report.ok, report.snapshot.matches, report.segments.gaps, report.segments.damaged], [true, true, [], []]);
});

test('one handoff node per session: each save adds its key and leads its versions; deleted versions leave; it is removed only with its latest', () => {
  const { cwd, graph } = fresh();
  const store = storeDir(cwd);
  const s = session(graph, 'aaaa0000-0000-4000-8000-000000000001').id;
  const other = session(graph, 'bbbb0000-0000-4000-8000-000000000002').id;
  const file = (n) => path.join(store, 'handoffs', 'main', `claude-pay--v${n}.md`);
  const rel = (n) => `handoffs/main/claude-pay--v${n}.md`;
  const ids = [1, 2, 3, 4, 5].map((n) => recordHandoff(graph, { cwd, file: file(n), sessions: [s], limit: 3 }));
  assert.equal(new Set(ids).size, 1, 'every save goes to the same node');
  const node = graph.getNode(ids[0]);
  assert.equal(node.id, tagOf(keys.handoff(rel(1))), 'tagged by the first version saved');
  assert.deepEqual(node.attrs.versions.map((v) => v.file), [rel(5), rel(4), rel(3)], 'the newest, at most handoffLimit');
  assert.deepEqual(node.attrs.latest.file, rel(5));
  assert.ok([1, 2, 3, 4, 5].every((n) => graph.findByKey(keys.handoff(rel(n)))?.id === node.id), 'every version\'s key finds it');
  assert.deepEqual(graph.neighbors(node.id).map((x) => [x.edge.type, x.node.id]), [['handoff_of', s]]);

  assert.equal(graph.removeVersions(node.id, [rel(1), rel(3)], { reason: 'deleted: test' }), 2);
  const after = graph.getNode(node.id);
  assert.deepEqual(after.attrs.versions.map((v) => v.file), [rel(5), rel(4)]);
  assert.equal(graph.findByKey(keys.handoff(rel(1))), undefined);
  assert.equal(graph.findByKey(keys.handoff(rel(2)))?.id, node.id, 'a version only off the list keeps its key');
  assert.equal(after.tombstone, undefined);
  assert.equal(graph.removeVersions(node.id, [rel(1)], { reason: 'again' }), 0, 'nothing left to remove');

  assert.equal(graph.removeVersions(node.id, [rel(5)], { reason: 'deleted: the latest' }), 1);
  assert.match(graph.getNode(node.id).tombstone.reason, /the latest/, 'without its latest, the node is removed');
  assert.equal(graph.nodes({ kind: 'handoff' }).length, 0);
  recordHandoff(graph, { cwd, file: file(6), sessions: [s], limit: 3 });
  assert.equal(graph.getNode(node.id).tombstone, undefined, 'the next save brings it back');
  assert.equal(graph.getNode(node.id).attrs.latest.file, rel(6));

  // A compact-all handoff belongs to its first session's node and points at both.
  const both = recordHandoff(graph, { cwd, file: path.join(store, 'handoffs', 'main', 'both.md'), sessions: [s, other] });
  assert.equal(both, node.id);
  assert.deepEqual(graph.neighbors(node.id, { types: ['handoff_of'] }).map((x) => x.node.id).sort(), [s, other].sort());
  assert.equal(graph.handoffOf(other), undefined, 'the second session has no handoff node of its own');
  assert.equal(graph.verify().ok, true);
});

test('side by side with T1\'s code: its records fold into the new shape, and every line new code writes is one T1 reads or skips', () => {
  const { cwd, dir, graph } = fresh();
  const store = storeDir(cwd);
  const s = session(graph, 'cccc0000-0000-4000-8000-000000000003').id;
  const id = recordHandoff(graph, { cwd, file: path.join(store, 'handoffs', 'main', 'new-1.md'), sessions: [s] });
  // What T1's recordHandoff writes for the next version: a node of its own, and its handoff_of edge.
  const oldFile = 'handoffs/main/old-2.md';
  const oldId = tagOf(keys.handoff(oldFile));
  const ts = new Date(Date.now() + 1000).toISOString();
  graph.engine.append({ v: 1, op: 'node', id: oldId, kind: 'handoff', key: keys.handoff(oldFile), attrs: { file: oldFile, at: ts, session: s }, by: 'auto', ts });
  graph.engine.append({ v: 1, op: 'edge', id: edgeId(oldId, 'handoff_of', s), from: oldId, to: s, type: 'handoff_of', by: 'auto', confidence: 1, ts });
  const node = graph.getNode(id);
  assert.equal(graph.findByKey(keys.handoff(oldFile)).id, id, 'T1\'s version node folds into the session\'s');
  assert.equal(graph.getNode(oldId).id, id);
  assert.deepEqual(node.attrs.latest.file, oldFile);
  assert.equal(graph.neighbors(id, { types: ['handoff_of'] }).length, 1);
  // A tombstone T1's storage code would write for that version takes it off the list, not the node.
  graph.engine.append({ v: 1, op: 'tombstone', id: graph.findByKey(keys.handoff('handoffs/main/new-1.md')).id, reason: 'deleted: over the limit', by: 'auto', ts: new Date(Date.now() + 2000).toISOString() });
  assert.deepEqual(graph.getNode(id).attrs.versions.map((v) => v.file), [oldFile]);
  assert.equal(graph.getNode(id).tombstone, undefined);
  assert.equal(graph.removeVersions(id, ['handoffs/main/never-listed.md'], { reason: 'x' }), 0);
  recordHandoff(graph, { cwd, file: path.join(store, 'handoffs', 'main', 'new-3.md'), sessions: [s] });
  assert.equal(graph.removeVersions(id, [oldFile], { reason: 'deleted: over the limit' }), 1);
  graph.tombstone(session(graph, 'dddd0000-0000-4000-8000-000000000004').id, { reason: 'x' });
  graph.snapshot();

  // T1's check(), as it was: a line it calls invalid would be counted as damage there.
  const t1check = (r) => {
    const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
    const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 2048;
    if (!isPlain(r)) return 'invalid';
    if (typeof r.v === 'number' && r.v > 1) return 'unsupported';
    if (r.v !== 1 || typeof r.ts !== 'string' || !r.ts || typeof r.by !== 'string') return 'invalid';
    if (r.op === 'node') return isId(r.id) && typeof r.kind === 'string' && (r.attrs === undefined || isPlain(r.attrs)) && (r.key === undefined || isId(r.key)) ? 'ok' : 'invalid';
    if (r.op === 'edge') return isId(r.from) && isId(r.to) && r.id === edgeId(r.from, r.type, r.to) ? 'ok' : 'invalid';
    if (r.op === 'unlink') return isId(r.edge) ? 'ok' : 'invalid';
    if (r.op === 'tombstone') return isId(r.id) ? 'ok' : 'invalid';
    return 'invalid';
  };
  const lines = allLines(dir).map((l) => JSON.parse(l));
  assert.ok(lines.some(isBase) && lines.some((r) => r.drop) && lines.some((r) => r.op === 'tombstone' && r.file === undefined));
  for (const r of lines) assert.equal(t1check(r), isBase(r) ? 'unsupported' : 'ok', JSON.stringify(r));
});

test('rotation is safe with two processes: one appends while the other rotates, and every record ends up exactly once', async () => {
  const { dir } = fresh();
  const engine = createJsonlEngine(dir, { snapshotLines: Infinity });
  engine.create();
  const PER = 1500;
  const writer = (name) =>
    spawn(process.execPath, [
      '-e',
      `const { createJsonlEngine } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'core', 'graph', 'jsonl.js'))});
       const e = createJsonlEngine(${JSON.stringify(dir)}, { snapshotLines: Infinity });
       const pause = new Int32Array(new SharedArrayBuffer(4));
       for (let i = 0; i < ${PER}; i++) if ((i % 50 || Atomics.wait(pause, 0, 0, 1)) !== null) e.append({ v: 1, op: 'node', id: 'file:${name}/' + i, kind: 'file', key: 'file:${name}/' + i, attrs: { path: '${name}/' + i }, by: 'auto', ts: new Date().toISOString() });`,
    ]);
  const children = [writer('a'), writer('b')];
  const errors = children.map((c) => {
    let text = '';
    c.stderr.on('data', (d) => (text += d));
    return () => text;
  });
  const exits = children.map((c) => new Promise((resolve) => c.on('exit', resolve)));
  let running = children.length;
  for (const e of exits) e.then(() => running--);
  const logFile = path.join(dir, 'graph.jsonl');
  while (running && !fs.statSync(logFile).size) await new Promise((resolve) => setTimeout(resolve, 1)); // they have started
  let rotations = 0;
  while (running) {
    if (engine.snapshot().rotated) rotations++;
    await new Promise((resolve) => setTimeout(resolve, 3)); // far more often than the 5,000 lines that trigger it for real
  }
  assert.deepEqual(await Promise.all(exits), [0, 0], errors.map((e) => e()).join('\n'));
  engine.snapshot();
  // Their records are spread over several segments: the rotations really happened in the middle of their writing.
  const spread = segmentsOf(dir).filter((f) => /"file:[ab]\//.test(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'segments', f))).toString('utf8')));
  assert.ok(rotations >= 2 && spread.length >= 3, `rotated ${rotations} times while they wrote; their records are in ${spread.length} segments`);

  const records = allLines(dir).map((l) => JSON.parse(l)).filter((r) => !isBase(r));
  const ids = records.map((r) => r.id);
  assert.equal(ids.length, 2 * PER, 'no record lost');
  assert.equal(new Set(ids).size, 2 * PER, 'none written twice');
  const report = engine.verify({ deep: true });
  assert.deepEqual([report.ok, report.segments.gaps, report.segments.damaged, report.corruptCount, report.snapshot.matches], [true, [], [], 0, true]);
  assert.equal(report.records, 2 * PER);
  const reader = createJsonlEngine(dir);
  assert.equal(reader.read().nodes.size, 2 * PER, 'a new reader has every node');
  assert.equal(reader.info().fromSnapshot, true);
});

test('a damaged or missing segment is reported by verify({deep}) and never affects normal loading', () => {
  const { dir, graph } = fresh('jsonl-tiny');
  for (let i = 0; i < 30; i++) session(graph, `${String(i).padStart(8, '0')}-0000-4000-8000-0000000000aa`, { title: `s${i}` });
  graph.snapshot();
  const segments = segmentsOf(dir);
  assert.ok(segments.length >= 3, segments.join());
  const before = createJsonlEngine(dir).read().toJSON();
  assert.equal(graph.verify({ deep: true }).ok, true);

  const first = path.join(dir, 'segments', segments[0]);
  const bytes = fs.readFileSync(first);
  bytes.fill(0x41, 12, 40); // inside the compressed data
  fs.writeFileSync(first, bytes);
  fs.rmSync(path.join(dir, 'segments', segments[1]));
  const reader = createJsonlEngine(dir);
  assert.deepEqual(reader.read().toJSON(), before, 'loading reads the snapshot and the live log, never a segment');
  assert.equal(reader.info().fromSnapshot, true);
  assert.equal(graph.verify().ok, true, 'a plain verify doesn\'t read segments either');
  const deep = graph.verify({ deep: true });
  assert.equal(deep.ok, false);
  assert.deepEqual(deep.segments.damaged.map((d) => d.n), [0, 1]);
  assert.match(deep.segments.damaged[0].reason, /can't be read/);
  assert.equal(deep.segments.damaged[1].reason, 'missing');
});

test('a rotation cut short at any step loses nothing: the next reader rebuilds from the segments', () => {
  const { dir, graph } = fresh('jsonl-tiny');
  for (let i = 0; i < 20; i++) session(graph, `${String(i).padStart(8, '0')}-0000-4000-8000-0000000000bb`, { title: `s${i}` });
  const want = createJsonlEngine(dir, { snapshotLines: Infinity }).read().toJSON();
  const logFile = path.join(dir, 'graph.jsonl');
  const snapFile = path.join(dir, 'graph.snapshot.json');
  const oldLog = fs.readFileSync(logFile);

  // 1. Stopped after the segment was written: the old log and snapshot still fit; the segment is a stray.
  const seg = createJsonlEngine(dir).verify().rotated.segments;
  fs.writeFileSync(path.join(dir, 'segments', `${seg}.jsonl.gz`), zlib.gzipSync('half a rotation\n'));
  let reader = createJsonlEngine(dir, { snapshotLines: Infinity });
  assert.deepEqual(reader.read().toJSON(), want);
  assert.deepEqual(graph.verify({ deep: true }).segments.stray, [seg]);

  // 2. Stopped after the new snapshot, before the log was replaced (or the snapshot is lost): rebuilt from the segments.
  graph.snapshot();
  fs.writeFileSync(logFile, oldLog);
  reader = createJsonlEngine(dir, { snapshotLines: Infinity });
  assert.deepEqual(reader.read().toJSON(), want, 'the snapshot doesn\'t fit the old log, so the segments and the log are replayed');
  assert.ok(reader.info().recovered || !reader.info().fromSnapshot);
  fs.rmSync(snapFile);
  reader = createJsonlEngine(dir, { snapshotLines: Infinity });
  assert.deepEqual(reader.read().toJSON(), want, 'no snapshot at all: the same');

  // The next reader that may write snapshots again and rotates; everything is still there, once.
  const healed = createJsonlEngine(dir);
  assert.deepEqual(healed.read().toJSON(), want);
  assert.equal(healed.verify({ deep: true }).ok, true);
  assert.deepEqual(createJsonlEngine(dir).read().toJSON(), want);
});

test('a lean snapshot: a removed node keeps its id, keys, tombstone and lineage, not its attributes or its touches and on_branch edges', () => {
  const { dir, graph } = fresh();
  const [a, b, c] = ['a', 'b', 'c'].map((x, i) => session(graph, `${x.repeat(8)}-0000-4000-8000-00000000000${i}`, { title: x }).id);
  const file = graph.addNode({ kind: 'file', key: 'file:src/x.js', attrs: { path: 'src/x.js' } }).id;
  const branch = graph.addNode({ kind: 'branch', key: 'branch:main', attrs: { name: 'main' } }).id;
  graph.addEdge({ from: b, to: a, type: 'continues' });
  graph.addEdge({ from: c, to: b, type: 'forks' });
  graph.addEdge({ from: b, to: file, type: 'touches' });
  graph.addEdge({ from: b, to: branch, type: 'on_branch' });
  graph.addEdge({ from: a, to: c, type: 'related' });
  const before = [a, b, c].map((id) => lineageOf(graph.model, id));
  graph.tombstone(b, { reason: 'gone' });
  graph.snapshot();
  for (const m of [graph.model, createJsonlEngine(dir).read()]) {
    const node = m.getNode(b);
    assert.deepEqual([node.attrs, node.keys.length, node.tombstone.reason], [{}, 1, 'gone']);
    assert.deepEqual(m.neighbors(b).map((x) => x.edge.type).sort(), ['continues', 'forks']);
    assert.deepEqual([a, b, c].map((id) => lineageOf(m, id)), before, 'ancestors and descendants are the same');
    assert.equal(m.neighbors(a, { types: ['related'] }).length, 1);
    assert.equal(m.getNode(a).attrs.title, 'a', 'nodes still in use keep everything');
  }
});

test('a batch is folded in memory and written at once; what it wrote before it failed is kept', () => {
  const { dir, graph } = fresh();
  const n = graph.batch(() => {
    for (let i = 0; i < 50; i++) session(graph, `${String(i).padStart(8, '0')}-0000-4000-8000-0000000000cc`);
    return graph.nodes().length;
  });
  assert.equal(n, 50, 'reads inside the batch see its writes');
  assert.equal(fs.readFileSync(path.join(dir, 'graph.jsonl'), 'utf8').split('\n').filter(Boolean).length, 50);
  assert.throws(() =>
    graph.batch(() => {
      session(graph, 'ffff0000-0000-4000-8000-0000000000cc');
      throw new Error('stop');
    }),
  /stop/);
  assert.equal(createJsonlEngine(dir).read().nodes.size, 51);
  assert.equal(graph.model.nodes.size, 51);
});

test('Windows: when the log can\'t be replaced (held open elsewhere), rotation is retried once, then skipped, losing nothing', () => {
  const { dir, graph } = fresh();
  for (let i = 0; i < 5; i++) session(graph, `${String(i).padStart(8, '0')}-0000-4000-8000-0000000000dd`);
  const logFile = path.join(dir, 'graph.jsonl');
  const before = fs.readFileSync(logFile);
  const rename = fs.renameSync;
  let tries = 0;
  fs.renameSync = (from, to) => {
    if (to === logFile) {
      tries++;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return rename(from, to);
  };
  try {
    assert.deepEqual([graph.snapshot().rotated, tries], [false, 2]);
  } finally {
    fs.renameSync = rename;
  }
  assert.ok(fs.readFileSync(logFile).equals(before), 'the log is as it was');
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), 'no temporary file left');
  const reader = createJsonlEngine(dir);
  assert.equal(reader.read().nodes.size, 5);
  assert.equal(reader.info().fromSnapshot, true, 'with a snapshot that fits it');
  assert.deepEqual(graph.verify({ deep: true }).segments.stray, [0], 'the segment written first is left over, and harmless');
  assert.equal(graph.snapshot().rotated, true, 'the next time it works');
  assert.deepEqual([graph.verify({ deep: true }).ok, graph.verify({ deep: true }).segments.stray], [true, []]);
});

test('a record an older CarryContext appends (without the lock) during a rotation is carried into the new log', () => {
  const { dir, graph } = fresh();
  for (let i = 0; i < 3; i++) session(graph, `${String(i).padStart(8, '0')}-0000-4000-8000-0000000000ee`);
  const logFile = path.join(dir, 'graph.jsonl');
  const late = { v: 1, op: 'node', id: 'branch:late', kind: 'branch', key: 'branch:late', attrs: { name: 'late' }, by: 'auto', ts: new Date().toISOString() };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === logFile) fs.appendFileSync(logFile, `${JSON.stringify(late)}\n`); // lands in the old file, after its tail was copied
    return rename(from, to);
  };
  try {
    assert.equal(graph.snapshot().rotated, true);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(graph.getNode('branch:late')?.attrs.name, 'late');
  assert.equal(createJsonlEngine(dir).read().nodes.size, 4);
  const ids = allLines(dir).map((l) => JSON.parse(l)).filter((r) => !isBase(r)).map((r) => r.id);
  assert.equal(ids.filter((id) => id === 'branch:late').length, 1, 'once');
  assert.equal(graph.verify({ deep: true }).ok, true);
});

test('the lock: a busy one makes a reader skip rotating this time; a stale one is taken over', () => {
  const { dir } = fresh();
  const engine = createJsonlEngine(dir, { snapshotLines: 3 });
  const lock = path.join(dir, 'graph.jsonl.lock');
  for (let i = 0; i < 2; i++) engine.append({ v: 1, op: 'node', id: `branch:b${i}`, kind: 'branch', key: `branch:b${i}`, attrs: {}, by: 'auto', ts: new Date().toISOString() });
  fs.writeFileSync(lock, ''); // another process holds it
  fs.appendFileSync(path.join(dir, 'graph.jsonl'), `${JSON.stringify({ v: 1, op: 'node', id: 'branch:b2', kind: 'branch', key: 'branch:b2', attrs: {}, by: 'auto', ts: new Date().toISOString() })}\n`);
  assert.equal(engine.read().nodes.size, 3, 'reading never waits for a rotation');
  assert.ok(!fs.existsSync(path.join(dir, 'graph.snapshot.json')), 'busy: not rotated');
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(lock, old, old); // its holder died a minute ago
  fs.appendFileSync(path.join(dir, 'graph.jsonl'), `${JSON.stringify({ v: 1, op: 'node', id: 'branch:b3', kind: 'branch', key: 'branch:b3', attrs: {}, by: 'auto', ts: new Date().toISOString() })}\n`);
  assert.equal(engine.read().nodes.size, 4);
  assert.deepEqual(segmentsOf(dir), ['0.jsonl.gz'], 'rotated once the stale lock was taken over');
  assert.ok(!fs.existsSync(lock));
});

test('a batch that another writer interleaves with is read again from the files', () => {
  const { dir, graph } = fresh();
  graph.batch(() => {
    session(graph, 'aaaa0000-0000-4000-8000-0000000000ff');
    // An older CarryContext appends without the lock while the batch is open.
    fs.appendFileSync(path.join(dir, 'graph.jsonl'), `${JSON.stringify({ v: 1, op: 'node', id: 'branch:x', kind: 'branch', key: 'branch:x', attrs: {}, by: 'auto', ts: new Date().toISOString() })}\n`);
  });
  assert.deepEqual(graph.nodes().map((n) => n.kind).sort(), ['branch', 'session']);
  assert.equal(graph.verify().ok, true);
});
