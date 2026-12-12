// How small the store gets at scale: the brief's worst case, 5,000 sessions with 10 versions each
// (about 450 MB as saved), after a year of use, run through the tiers. What it measures is printed,
// so the figure can be quoted; what it asserts is what must hold.
//
// Measured (this fixture, default settings): about 35 MB without the graph, 8% of what was saved. That
// is more than the brief's 15 MB: 16 MB of it is the archives (4,550 latest handoffs and 1,600 earlier
// versions, 3.6 times smaller as archived), 14 MB is the plain and compressed versions of the last
// week or two, and 4 MB is the latest handoffs of branches still open. Settings that cut deepest
// (compress after a day, keep a week) still leave 22 MB.
//
// The graph (T9): 69.7 MB before, a node per handoff version and a log never shortened. With one
// handoff node per session, the log rotated into compressed segments and a lean snapshot, the live
// log and the snapshot are about 6 MB and load in about 30 ms; the segments, kept for audit, about
// 1.2 MB. The first import of the 50,000 handoffs takes about 2 s (it took about 9).
//
// The assumptions are the brief's: 20 sessions a day for a year (5,000 sessions over 250 working
// days), ten versions each (the handoffLimit), about 9 KB a version. On top of those: a session's
// versions are saved over its first five days; ten sessions to a branch; branches merged or deleted
// once they are idle, except one in twenty that stays open. The text compresses as this project's own
// handoffs do (see test/helpers/store.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { sandbox } = require('./helpers/env');
const { within } = require('./helpers/timing');
const { DAY, rng, prose, handoffText } = require('./helpers/store');

const env = sandbox();
const { DEFAULTS, normalizeConfig, storeDir } = require('../src/core/config');
const storage = require('../src/core/storage');
const pack = require('../src/core/pack');
const { catalog } = require('../src/core/catalog');
const { openGraph, graphDir } = require('../src/core/graph/store');
const { createJsonlEngine } = require('../src/core/graph/jsonl');
const { keys } = require('../src/core/graph/tags');
const { storePath } = require('../src/core/graph/backfill');
test.after(() => env.cleanup());

const SESSIONS = 5000;
const VERSIONS = 10;
const PER_BRANCH = 10;
const NOW = Math.floor(Date.now() / 1000) * 1000; // whole seconds: file times keep them exactly
const MB = 1048576;

const sumFiles = (dir, match) => fs.readdirSync(dir).filter(match).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);

/** Write the whole store: 50,000 handoffs with the modification times a year of use leaves. */
function build(cwd) {
  const r = rng(42);
  const bases = Array.from({ length: 500 }, (_, i) => prose(i + 1, 7000));
  const tails = Array.from({ length: 64 }, (_, i) => prose(9000 + i, 1600));
  const open = new Set();
  for (let b = 0; b < SESSIONS / PER_BRANCH; b++) if (r() < 0.05) open.add(`feature/b${b}`);
  let files = 0;
  let bytes = 0;
  for (let i = 0; i < SESSIONS; i++) {
    const b = Math.floor(i / PER_BRANCH);
    const branch = `feature/b${b}`;
    const dir = path.join(cwd, '.carrycontext', 'handoffs', branch.replace('/', '__'));
    if (i % PER_BRANCH === 0) fs.mkdirSync(dir, { recursive: true });
    const start = ((SESSIONS - 1 - i) / 20) * (365 / 250); // days ago: the first session is a year old
    const id = (0x10000000 + i).toString(16);
    const shared = bases[(i * 7919) % bases.length];
    for (let v = 0; v < VERSIONS; v++) {
      const age = Math.max(0.01, start - v * 0.5);
      const text = handoffText({ title: `Session ${i}`, id, branch, description: `step ${v + 1}`, shared, own: tails[(i * VERSIONS + v) % tails.length] });
      const file = path.join(dir, `claude-session-${i}--step-${v + 1}.md`);
      fs.writeFileSync(file, text);
      const at = (NOW - age * DAY) / 1000;
      fs.utimesSync(file, at, at);
      files++;
      bytes += Buffer.byteLength(text);
    }
  }
  return { files, bytes, open };
}

test('5,000 sessions x 10 versions after a year: the tiers shrink the store, keep every latest handoff, and the graph stays small with its lineage intact', { timeout: 600000 }, () => {
  const cwd = env.project();
  const t0 = Date.now();
  const built = build(cwd);
  const store = storeDir(cwd);
  const tBuilt = Date.now();
  assert.equal(built.files, SESSIONS * VERSIONS);
  assert.ok(built.bytes / MB > 400 && built.bytes / MB < 500, `as saved: ${(built.bytes / MB).toFixed(0)} MB`);

  // The compression ratios of this fixture are those of real handoffs (this project's: 2.7x one at a time).
  const sample = fs.readFileSync(path.join(store, 'handoffs', 'feature__b3', 'claude-session-31--step-2.md'));
  const ratio = sample.length / zlib.gzipSync(sample, { level: 9 }).length;
  assert.ok(ratio > 2.2 && ratio < 3.4, `one handoff compresses ${ratio.toFixed(2)}x`);

  const graph = openGraph(cwd); // imports all 50,000, in one batch
  const tGraph = Date.now();
  const importSeconds = (tGraph - tBuilt) / 1000;
  assert.equal(graph.nodes({ kind: 'handoff' }).length, SESSIONS, 'one handoff node per session');
  const fileKey = (v) => keys.handoff(storePath(store, v.file)); // plain, compressed or archived, as the graph records it
  const allVersions = catalog(cwd).flatMap((b) => b.sessions.flatMap((s) => s.versions));
  assert.equal(allVersions.length, SESSIONS * VERSIONS);
  assert.ok(allVersions.every((v) => graph.findByKey(fileKey(v))?.kind === 'handoff'), 'findByKey resolves every version file');
  const latestBefore = new Map(catalog(cwd).flatMap((b) => b.sessions.map((s) => [s.key, s.versions[0].at])));
  assert.equal(latestBefore.size, SESSIONS);

  // Lineage across the whole store: each session continues the one before it on its branch, every
  // 7th forks from a session 30 back, every 50th merges into one 5 back, ten tasks of a plan have
  // sessions, and every 250th session is removed (so the lean snapshot has something to leave out).
  const sessions = Array.from({ length: SESSIONS }, (_, i) => graph.findBySession('claude', (0x10000000 + i).toString(16)).id);
  graph.batch(() => {
    const plan = graph.addNode({ kind: 'plan', key: 'plan:scale', attrs: { planId: 'scale', title: 'Scale' } });
    const tasks = Array.from({ length: 10 }, (_, t) => graph.addNode({ kind: 'task', key: `task:scale:T${t}`, attrs: { taskId: `T${t}`, plan: plan.id } }));
    for (const task of tasks) graph.addEdge({ from: task.id, to: plan.id, type: 'part_of' });
    sessions.forEach((id, i) => {
      if (i % PER_BRANCH) graph.addEdge({ from: id, to: sessions[i - 1], type: 'continues', confidence: 0.7 });
      if (i % 7 === 0 && i >= 30) graph.addEdge({ from: id, to: sessions[i - 30], type: 'forks' });
      if (i % 50 === 0 && i >= 5) graph.addEdge({ from: sessions[i - 5], to: id, type: 'merges' });
      if (i % 13 === 0) graph.addEdge({ from: id, to: tasks[i % 10].id, type: 'part_of' });
    });
  });
  sessions.filter((_, i) => i % 250 === 0).forEach((id) => graph.tombstone(id, { reason: 'scale test' }));

  const config = normalizeConfig(DEFAULTS);
  const report = storage.cleanup(cwd, config, { now: NOW, finished: (name) => !built.open.has(name) });
  const tClean = Date.now();
  assert.deepEqual(report.errors, []);

  // Every session's latest handoff is there, unchanged in time, and reads back.
  const after = catalog(cwd);
  const latestAfter = new Map(after.flatMap((b) => b.sessions.map((s) => [s.key, s])));
  assert.equal(latestAfter.size, SESSIONS);
  for (const [key, at] of latestBefore) {
    const s = latestAfter.get(key);
    assert.ok(Math.abs(s.versions[0].at - at) < 2, `${key}: latest is the same handoff`);
  }
  for (const s of [...latestAfter.values()].filter((_, i) => i % 97 === 0)) assert.match(pack.readHandoffText(s) || '', /^<!-- carrycontext:handoff v1 -->/);

  // Every version still saved (plain, compressed or archived) resolves to its session's handoff node,
  // and every deleted one is off it.
  const remaining = after.flatMap((b) => b.sessions.flatMap((s) => s.versions));
  const live = remaining.filter((v) => !v.archived).length;
  const archivedVersions = remaining.length - live;
  const kept = new Set(remaining.map(fileKey));
  assert.ok(remaining.every((v) => graph.findByKey(fileKey(v))?.kind === 'handoff'), 'every remaining version resolves');
  const gone = allVersions.filter((v) => !kept.has(fileKey(v)));
  assert.equal(gone.length, SESSIONS * VERSIONS - remaining.length);
  assert.ok(gone.every((v) => !graph.findByKey(fileKey(v))), 'every deleted version is off its node');
  assert.equal(report.tombstoned, gone.length);
  assert.equal(graph.nodes({ kind: 'handoff' }).length, SESSIONS, 'no handoff node is removed');

  // Ancestors and descendants of every session: from every record ever written (no snapshot, no
  // compaction), and from a new reader of the compacted graph (lean snapshot, rotated log).
  const walks = (m) => sessions.map((id) => JSON.stringify([m.walk(id, 'up', { depth: 100 }).map((x) => x.node.id), m.walk(id, 'down', { depth: 100 }).map((x) => x.node.id)]));
  const beforeCompaction = walks(graph.engine.replayAll());
  graph.snapshot();
  const dir = graphDir(cwd);
  const readers = [];
  const loadMs = Math.min(
    ...[0, 1, 2].map(() => {
      const start = process.hrtime.bigint();
      const reader = createJsonlEngine(dir);
      reader.read();
      readers.push(reader);
      return Number(process.hrtime.bigint() - start) / 1e6;
    }),
  );
  const fresh = readers[0].read();
  assert.equal(readers[0].info().fromSnapshot, true);
  assert.deepEqual(walks(fresh), beforeCompaction, 'ancestors and descendants are identical for every session');
  assert.ok(beforeCompaction.some((w) => JSON.parse(w)[0].length > 5), 'and there is real lineage to compare');
  const deep = graph.verify({ deep: true });
  assert.deepEqual([deep.ok, deep.snapshot.matches, deep.segments.gaps, deep.segments.damaged], [true, true, [], []]);

  const total = storage.dirSize(store);
  const graphBytes = storage.dirSize(dir);
  const logBytes = fs.statSync(path.join(dir, 'graph.jsonl')).size;
  const snapshotBytes = fs.statSync(path.join(dir, 'graph.snapshot.json')).size;
  const segmentFiles = fs.readdirSync(path.join(dir, 'segments')).filter((f) => f.endsWith('.jsonl.gz'));
  const segmentBytes = segmentFiles.reduce((n, f) => n + fs.statSync(path.join(dir, 'segments', f)).size, 0);
  const use = storage.storageUse(cwd, config, { now: NOW, finished: () => true });
  const withoutGraph = total - graphBytes;
  const figures = {
    asSavedMB: +(built.bytes / MB).toFixed(1),
    handoffs: { archived: archivedVersions, plainOrCompressed: live, removed: gone.length },
    afterMB: +(total / MB).toFixed(2),
    graphMB: +(graphBytes / MB).toFixed(2),
    withoutGraphMB: +(withoutGraph / MB).toFixed(2),
    breakdownMB: Object.fromEntries(Object.entries(use.bytes).map(([k, v]) => [k, +(v / MB).toFixed(2)])),
    archiveFilesMB: +(sumFiles(path.join(store, 'handoffs', '_archive'), (n) => n.endsWith('.jsonl.gz')) / MB).toFixed(2),
    archiveIndexesMB: +(sumFiles(path.join(store, 'handoffs', '_archive'), (n) => n.endsWith('.index.json.gz')) / MB).toFixed(2),
    graphLogMB: +(logBytes / MB).toFixed(2),
    graphSnapshotMB: +(snapshotBytes / MB).toFixed(2),
    graphLiveMB: +((logBytes + snapshotBytes) / MB).toFixed(2),
    graphSegments: { files: segmentFiles.length, MB: +(segmentBytes / MB).toFixed(2), records: deep.records },
    graphNodes: deep.nodes,
    graphEdges: deep.edges,
    graphLoadMs: +loadMs.toFixed(1),
    counts: use.counts,
    seconds: { build: (tBuilt - t0) / 1000, graphImport: importSeconds, cleanup: (tClean - tGraph) / 1000 },
  };
  console.log(`# storage at scale: ${JSON.stringify(figures)}`);

  // The graph: at most 10 MB for the live log and the snapshot, loading in under 300 ms (best of
  // three, see graph.test.js), and imported in well under the 9 s it took (about 2 s measured; the
  // bound leaves room for a slower machine running other tests at the same time).
  assert.ok(logBytes + snapshotBytes <= 10 * MB, `graph ${((logBytes + snapshotBytes) / MB).toFixed(2)} MB`);
  assert.ok(loadMs < within(300), `loading took ${loadMs} ms`);
  assert.ok(importSeconds < within(6), `the first import took ${importSeconds} s`);

  // A small fraction of what was saved (not as small as 15 MB; see above), and a second cleanup finds nothing to do.
  assert.ok(withoutGraph < built.bytes * 0.1, `${(withoutGraph / MB).toFixed(1)} MB of ${(built.bytes / MB).toFixed(0)} MB`);
  const again = storage.cleanup(cwd, config, { now: NOW, finished: (name) => !built.open.has(name) });
  assert.deepEqual([again.compressed.files, again.deleted.files, again.archived.branches, again.tombstoned], [0, 0, 0, 0]);
  const loadStart = Date.now();
  catalog(cwd);
  assert.ok(Date.now() - loadStart < within(5000), 'and the catalog still loads quickly');
});
