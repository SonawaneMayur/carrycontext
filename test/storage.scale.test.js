// How small the store gets at scale: the brief's worst case, 5,000 sessions with 10 versions each
// (about 450 MB as saved), after a year of use, run through the tiers. What it measures is printed,
// so the figure can be quoted; what it asserts is what must hold.
//
// Measured (this fixture, default settings): about 35 MB without the graph, 8% of what was saved. That
// is more than the brief's 15 MB: 16 MB of it is the archives (4,550 latest handoffs and 1,600 earlier
// versions, 3.6 times smaller as archived), 14 MB is the plain and compressed versions of the last
// week or two, and 4 MB is the latest handoffs of branches still open. The graph is another 70 MB.
// Settings that cut deepest (compress after a day, keep a week) still leave 22 MB.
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
const { DAY, rng, prose, handoffText } = require('./helpers/store');

const env = sandbox();
const { DEFAULTS, normalizeConfig, storeDir } = require('../src/core/config');
const storage = require('../src/core/storage');
const pack = require('../src/core/pack');
const { catalog } = require('../src/core/catalog');
const { openGraph } = require('../src/core/graph/store');
test.after(() => env.cleanup());

const SESSIONS = 5000;
const VERSIONS = 10;
const PER_BRANCH = 10;
const NOW = Date.now();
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

test('5,000 sessions x 10 versions after a year: the tiers shrink the store, keep every latest handoff, and tombstone every removal', { timeout: 600000 }, () => {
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

  const graph = openGraph(cwd); // imports all 50,000
  const tGraph = Date.now();
  const handoffNodes = graph.nodes({ kind: 'handoff' }).length;
  assert.equal(handoffNodes, SESSIONS * VERSIONS);
  const latestBefore = new Map(catalog(cwd).flatMap((b) => b.sessions.map((s) => [s.key, s.versions[0].at])));
  assert.equal(latestBefore.size, SESSIONS);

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

  // Every handoff that is gone (deleted or archived) is marked removed; every one that is still plain or compressed is not.
  const listed = catalog(cwd).flatMap((b) => b.sessions.flatMap((s) => s.versions.filter((v) => !v.archived)));
  const live = new Set(listed.map((v) => pack.logicalName(v.file)));
  const archivedVersions = catalog(cwd).flatMap((b) => b.sessions.flatMap((s) => s.versions.filter((v) => v.archived))).length;
  const nodes = graph.nodes({ kind: 'handoff', includeTombstoned: true });
  const tombstoned = nodes.filter((n) => n.tombstone);
  assert.equal(nodes.length, SESSIONS * VERSIONS, 'no node was lost');
  assert.equal(tombstoned.length, SESSIONS * VERSIONS - live.size, 'one tombstone for each handoff that is no longer a plain or compressed file');
  assert.ok(tombstoned.every((n) => /^(archived: handoffs\/_archive\/feature__b\d+\.jsonl\.gz|deleted: older than 30 days)$/.test(n.tombstone.reason)));
  assert.equal(graph.verify().ok, true);

  const total = storage.dirSize(store);
  const graphBytes = storage.dirSize(path.join(store, 'graph'));
  const use = storage.storageUse(cwd, config, { now: NOW, finished: () => true });
  const withoutGraph = total - graphBytes;
  const figures = {
    asSavedMB: +(built.bytes / MB).toFixed(1),
    handoffs: { archived: archivedVersions, plainOrCompressed: live.size, removed: tombstoned.length },
    afterMB: +(total / MB).toFixed(2),
    graphMB: +(graphBytes / MB).toFixed(2),
    withoutGraphMB: +(withoutGraph / MB).toFixed(2),
    breakdownMB: Object.fromEntries(Object.entries(use.bytes).map(([k, v]) => [k, +(v / MB).toFixed(2)])),
    archiveFilesMB: +(sumFiles(path.join(store, 'handoffs', '_archive'), (n) => n.endsWith('.jsonl.gz')) / MB).toFixed(2),
    archiveIndexesMB: +(sumFiles(path.join(store, 'handoffs', '_archive'), (n) => n.endsWith('.index.json.gz')) / MB).toFixed(2),
    graphLogMB: +(fs.statSync(path.join(store, 'graph', 'graph.jsonl')).size / MB).toFixed(2),
    graphSnapshotMB: +(fs.statSync(path.join(store, 'graph', 'graph.snapshot.json')).size / MB).toFixed(2),
    counts: use.counts,
    seconds: { build: (tBuilt - t0) / 1000, graphImport: (tGraph - tBuilt) / 1000, cleanup: (tClean - tGraph) / 1000 },
  };
  console.log(`# storage at scale: ${JSON.stringify(figures)}`);

  // A small fraction of what was saved (not as small as 15 MB; see above), and a second cleanup finds nothing to do.
  assert.ok(withoutGraph < built.bytes * 0.1, `${(withoutGraph / MB).toFixed(1)} MB of ${(built.bytes / MB).toFixed(0)} MB`);
  const again = storage.cleanup(cwd, config, { now: NOW, finished: (name) => !built.open.has(name) });
  assert.deepEqual([again.compressed.files, again.deleted.files, again.archived.branches, again.tombstoned], [0, 0, 0, 0]);
  const loadStart = Date.now();
  catalog(cwd);
  assert.ok(Date.now() - loadStart < 5000, 'and the catalog still loads quickly');
});
