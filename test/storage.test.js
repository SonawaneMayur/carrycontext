// The storage tiers: earlier versions compress and expire, finished branches are archived, a size
// limit prunes the oldest, and through all of it a session's latest handoff, the graph, the decision
// log and the usage ledger are never removed, every removed handoff leaves a tombstone, and readers
// see the same handoffs whatever form they are in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { sandbox, hasGit, git } = require('./helpers/env');
const { writeClaude } = require('./helpers/sessions');
const { DAY, rng, prose, addSession } = require('./helpers/store');

const env = sandbox();
const { DEFAULTS, normalizeConfig, loadConfig, storeDir } = require('../src/core/config');
const storage = require('../src/core/storage');
const pack = require('../src/core/pack');
const h = require('../src/core/handoff');
const { catalog, listSaved } = require('../src/core/catalog');
const { openGraph } = require('../src/core/graph/store');
const { keys } = require('../src/core/graph/tags');
const { buildIndex, searchIndex } = require('../src/core/search');
const { finishedBranches } = require('../src/core/git');
const { getProvider } = require('../src/providers');
test.after(() => env.cleanup());

const NOW = Math.floor(Date.now() / 1000) * 1000; // whole seconds: file times keep them exactly
const cfg = (storageSettings = {}, handoffLimit = 10) => normalizeConfig({ ...DEFAULTS, handoffLimit, storage: { ...DEFAULTS.storage, ...storageSettings } });
const handoffsDir = (cwd) => path.join(cwd, '.carrycontext', 'handoffs');
const inStore = (cwd, ...p) => path.join(cwd, '.carrycontext', ...p);
const run = (cwd, config, opts = {}) => storage.cleanup(cwd, config, { now: NOW, ...opts });
const never = () => false;
const names = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
/** Every version the graph's history took off a handoff node, with the reason its record gives: from the segments and the live log. */
function dropped(cwd) {
  const dir = inStore(cwd, 'graph');
  const seg = path.join(dir, 'segments');
  const parts = fs.existsSync(seg) ? fs.readdirSync(seg).filter((f) => /^\d+\.jsonl\.gz$/.test(f)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)) : [];
  const text = [...parts.map((f) => zlib.gunzipSync(fs.readFileSync(path.join(seg, f))).toString('utf8')), fs.readFileSync(path.join(dir, 'graph.jsonl'), 'utf8')].join('');
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .flatMap((r) => (r.op === 'node' ? (r.drop || []).map((key) => ({ key, reason: r.reason })) : []));
}
const reasonOf = (cwd, key) => dropped(cwd).find((d) => d.key === key)?.reason;

/** The catalog without file paths, for comparing before and after files change form. */
const outline = (cwd) =>
  JSON.stringify(
    catalog(cwd).map((b) => ({
      name: b.name,
      sessions: b.sessions.map((s) => ({ key: s.key, title: s.title, description: s.description, providers: s.providers, at: s.at, versions: s.versions.map((v) => ({ at: v.at, description: v.description })) })),
    })),
  );

test('compressing is lossless: same text, same catalog; the latest stays plain; dates are kept', () => {
  const cwd = env.project();
  // Newest first: 0.5 days old is the latest; 3 stays plain; 10 and 20 become .md.gz.
  const pay = addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [0.5, 3, 10, 20], now: NOW });
  const old = addSession(cwd, { slug: 'main', title: 'Old idea', id: 'bbbb2222', ages: [400], now: NOW });
  const before = outline(cwd);
  assert.equal(listSaved(cwd).length, 5);

  const report = run(cwd, cfg({ keepVersionsDays: 3650 }), { finished: never });
  assert.equal(report.compressed.files, 2);
  assert.ok(report.compressed.freed > 0);
  assert.deepEqual(report.errors, []);

  assert.deepEqual(names(path.join(handoffsDir(cwd), 'main')).map((n) => n.replace(/^claude-/, '')), [
    'old-idea--step-1.md', // a session's only (so latest) handoff stays plain however old
    'payments--step-1.md.gz', // steps count from the oldest: 20 and 10 days old
    'payments--step-2.md.gz',
    'payments--step-3.md', // 3 days old
    'payments--step-4.md', // the latest
  ]);
  assert.equal(outline(cwd), before, 'titles, keys, versions and dates read the same');
  for (const v of [...pay, ...old]) {
    const now = fs.existsSync(v.file) ? v.file : `${v.file}.gz`;
    assert.equal(pack.readHandoffText(now), v.text, `${v.name} reads back unchanged`);
    assert.ok(Math.abs(fs.statSync(now).mtimeMs - v.at) < 2, 'the modification time is kept');
    if (now.endsWith('.gz')) assert.ok(zlib.gunzipSync(fs.readFileSync(now)).equals(Buffer.from(v.text)), 'byte for byte');
  }
  // Nothing more to do the second time.
  const again = run(cwd, cfg({ keepVersionsDays: 3650 }), { finished: never });
  assert.deepEqual([again.compressed.files, again.deleted.files, again.archived.branches], [0, 0, 0]);
});

test('compressing a file that holds any bytes, and one that changes meanwhile', () => {
  const dir = env.project();
  const odd = path.join(dir, 'odd.md');
  const bytes = Buffer.concat([Buffer.from('# x\n'), Buffer.from([0xff, 0xfe, 0x00, 0x0a, 0xc3]), Buffer.alloc(100000, 7)]);
  fs.writeFileSync(odd, bytes);
  const done = pack.compressHandoff(odd);
  assert.ok(done && done.after < done.before);
  assert.ok(!fs.existsSync(odd));
  assert.ok(zlib.gunzipSync(fs.readFileSync(`${odd}.gz`)).equals(bytes));
  assert.equal(pack.readHandoffText('/nowhere/x.md.gz'), null);
  fs.writeFileSync(`${odd}.gz`, 'not gzip');
  assert.equal(pack.readHandoffText(`${odd}.gz`), null, 'a damaged file reads as missing, never throws');
  assert.equal(pack.readHandoffText({}), null);
});

test('earlier versions past the keep time or the version limit are deleted, and taken off the session\'s handoff node', () => {
  const cwd = env.project();
  const pay = addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 2, 3, 20, 45, 400], now: NOW });
  const graph = openGraph(cwd); // imports the six handoffs, as one node
  const key = (v) => keys.handoff(`handoffs/main/${v.name}`);
  const node = graph.handoffOf(graph.findBySession('claude', 'aaaa1111').id);
  assert.equal(graph.nodes({ kind: 'handoff' }).length, 1, 'one handoff node for the session');
  assert.deepEqual(node.attrs.versions.map((v) => v.file), pay.map((v) => `handoffs/main/${v.name}`), 'listing every version, newest first');
  assert.ok(pay.every((v) => graph.findByKey(key(v))?.id === node.id), 'and found by any of them');

  const report = run(cwd, cfg({}, 3), { finished: never });
  assert.deepEqual([report.deleted.expired, report.deleted.overLimit], [2, 1]);
  assert.deepEqual(
    names(path.join(handoffsDir(cwd), 'main')).map((n) => n.replace(/^claude-payments--/, '')),
    ['step-4.md', 'step-5.md', 'step-6.md'],
    'the three newest are kept',
  );
  assert.match(reasonOf(cwd, key(pay[3])), /^deleted: over the limit of 3 versions/);
  assert.match(reasonOf(cwd, key(pay[4])), /^deleted: older than 30 days/);
  assert.match(reasonOf(cwd, key(pay[5])), /^deleted: older than 30 days/);
  assert.equal(reasonOf(cwd, key(pay[0])), undefined, 'kept handoffs are not taken off');
  assert.equal(report.tombstoned, 3);
  const after = graph.getNode(node.id);
  assert.deepEqual(after.attrs.versions.map((v) => v.file), pay.slice(0, 3).map((v) => `handoffs/main/${v.name}`));
  assert.deepEqual(pay.map((v) => graph.findByKey(key(v))?.id), [node.id, node.id, node.id, undefined, undefined, undefined], 'deleted versions no longer resolve');
  assert.equal(after.tombstone, undefined, 'the node stays, with its latest');
  assert.equal(after.attrs.latest.file, `handoffs/main/${pay[0].name}`);
});

test('a finished branch idle for 14 days is archived; it stays listed, and every handoff opens with the same text', () => {
  const cwd = env.project();
  const done = [
    ...addSession(cwd, { slug: 'feature__done', title: 'Build importer', id: 'cccc3333', ages: [20, 25, 31, 60], now: NOW }),
    ...addSession(cwd, { slug: 'feature__done', title: 'Importer tests', id: 'dddd4444', ages: [22], now: NOW }),
  ];
  addSession(cwd, { slug: 'feature__open', title: 'Still going', id: 'eeee5555', ages: [20], now: NOW }); // not finished
  addSession(cwd, { slug: 'feature__fresh', title: 'Just merged', id: 'ffff6666', ages: [5, 20], now: NOW }); // finished but not idle
  const before = catalog(cwd);
  const config = cfg({ compressAfterDays: 3650 });
  const finished = (b) => b === 'feature/done' || b === 'feature/fresh';

  const report = run(cwd, config, { finished });
  assert.deepEqual([report.archived.branches, report.archived.handoffs], [1, 3], 'the 31 and 60 day old versions expired instead of being archived');
  assert.deepEqual(report.archived.names, ['feature/done']);
  assert.equal(report.deleted.expired, 2);
  assert.ok(!fs.existsSync(path.join(handoffsDir(cwd), 'feature__done')), 'its folder is gone');
  assert.deepEqual(names(path.join(handoffsDir(cwd), '_archive')), ['feature__done.index.json.gz', 'feature__done.jsonl.gz']);
  assert.ok(fs.existsSync(path.join(handoffsDir(cwd), 'feature__open')) && fs.existsSync(path.join(handoffsDir(cwd), 'feature__fresh')));

  const after = catalog(cwd);
  assert.deepEqual(after.map((b) => b.name).sort(), before.map((b) => b.name).sort(), 'the branch is still listed');
  const branch = after.find((b) => b.name === 'feature/done');
  assert.equal(branch.archived, true);
  assert.equal(branch.slug, 'feature__done');
  assert.deepEqual(branch.sessions.map((s) => [s.key, s.title, s.versions.length]).sort(), [['claude:cccc3333', 'Build importer', 2], ['claude:dddd4444', 'Importer tests', 1]]);
  assert.ok(Math.abs(branch.at - (NOW - 20 * DAY)) < 2, 'its date is the newest handoff');
  assert.equal(after.find((b) => b.name === 'feature/open').archived, undefined);
  for (const v of done.filter((x) => x.age <= 30)) {
    const version = branch.sessions.flatMap((s) => s.versions).find((x) => x.at === v.at);
    assert.ok(version?.archived, `${v.name} is in the archive`);
    assert.equal(pack.readHandoffText(version), v.text, 'the same text');
  }
  // Archiving twice changes nothing.
  const again = run(cwd, config, { finished });
  assert.deepEqual([again.archived.branches, again.deleted.files], [0, 0]);

  // The branch is used again: the new handoff is its session's latest, and the archived ones are earlier versions.
  const [fresh] = addSession(cwd, { slug: 'feature__done', title: 'Build importer', id: 'cccc3333', ages: [0], now: NOW });
  const revived = catalog(cwd).find((b) => b.name === 'feature/done');
  assert.equal(revived.archived, undefined);
  const session = revived.sessions.find((s) => s.key === 'claude:cccc3333');
  assert.equal(session.file, fresh.file);
  assert.deepEqual(session.versions.map((v) => !!v.archived), [false, true, true]);
});

test('archiving survives interruption: handoffs are removed only after the archive holds them', () => {
  const cwd = env.project();
  const written = addSession(cwd, { slug: 'feature__done', title: 'Build importer', id: 'cccc3333', ages: [20, 22], now: NOW });
  // A crash after the archive was written but before the originals were removed leaves both.
  pack.addToArchive(handoffsDir(cwd), 'feature__done', written.map((v) => ({ file: v.name, at: v.at, meta: { ...require('../src/core/catalog').readMeta(v.text, v.name.slice(0, -3)) }, text: v.text })));
  const report = run(cwd, cfg({ compressAfterDays: 3650 }), { finished: () => true });
  assert.deepEqual(report.errors, []);
  const branch = catalog(cwd).find((b) => b.name === 'feature/done');
  assert.deepEqual(branch.sessions[0].versions.map((v) => pack.readHandoffText(v)), written.map((v) => v.text));
  assert.equal(branch.sessions[0].versions.length, 2, 'one entry per handoff, not two');
  assert.ok(!fs.existsSync(path.join(handoffsDir(cwd), 'feature__done')));
  // A damaged archive line costs that handoff, never the rest.
  const archive = pack.archivePath(handoffsDir(cwd), 'feature__done');
  const lines = zlib.gunzipSync(fs.readFileSync(archive)).toString().split('\n').filter(Boolean);
  fs.writeFileSync(archive, zlib.gzipSync(`{"cut off\n${lines[0]}\n`));
  assert.equal(pack.archiveRecords(archive).size, 1);
});

test('an archive index that is missing, stale or damaged is rebuilt from the archive', () => {
  const cwd = env.project();
  addSession(cwd, { slug: 'feature__done', title: 'Build importer', id: 'cccc3333', ages: [20], now: NOW });
  run(cwd, cfg(), { finished: () => true });
  const index = pack.indexPath(pack.archivePath(handoffsDir(cwd), 'feature__done'));
  const expected = outline(cwd);
  for (const damage of [() => fs.rmSync(index), () => fs.writeFileSync(index, 'junk'), () => fs.writeFileSync(index, zlib.gzipSync('{"format":"carrycontext-archive-index/1","archive":"0:0","entries":[]}'))]) {
    damage();
    pack.forgetCaches(); // as in a new process
    assert.equal(outline(cwd), expected);
    assert.ok(fs.existsSync(index), 'written again');
  }
});

test('removed and archived handoffs keep their node and edges: ancestors and descendants still connect through them', () => {
  const cwd = env.project();
  const a = addSession(cwd, { slug: 'feature__done', title: 'Step one', id: 'a1a1a1a1', ages: [30], now: NOW });
  const b = addSession(cwd, { slug: 'feature__done', title: 'Step two', id: 'b2b2b2b2', ages: [26, 50], now: NOW });
  const c = addSession(cwd, { slug: 'feature__done', title: 'Step three', id: 'c3c3c3c3', ages: [22], now: NOW });
  const graph = openGraph(cwd);
  const [sa, sb, sc] = ['a1a1a1a1', 'b2b2b2b2', 'c3c3c3c3'].map((id) => graph.findBySession('claude', id));
  graph.addEdge({ from: sb.id, to: sa.id, type: 'continues' });
  graph.addEdge({ from: sc.id, to: sb.id, type: 'continues' });
  const chain = () => graph.ancestors(sc.id).map((x) => x.node.id);
  assert.deepEqual(chain(), [sb.id, sa.id]);

  const report = run(cwd, cfg(), { finished: () => true });
  assert.deepEqual([report.archived.handoffs, report.deleted.expired], [3, 1]);
  assert.equal(report.tombstoned, 1, 'only the deleted one is taken off; archived ones still exist');
  const key = (v) => keys.handoff(`handoffs/feature__done/${v.name}`);
  const found = [...a, ...b, ...c].map((v) => graph.findByKey(key(v))?.id);
  assert.deepEqual(found, [graph.handoffOf(sa.id).id, graph.handoffOf(sb.id).id, undefined, graph.handoffOf(sc.id).id]);
  assert.match(reasonOf(cwd, key(b[1])), /^deleted: older than 30 days$/);
  assert.ok([sa, sb, sc].every((s) => !graph.handoffOf(s.id).tombstone), 'no handoff node is removed');

  assert.deepEqual(chain(), [sb.id, sa.id], 'ancestors');
  assert.deepEqual(graph.descendants(sa.id).map((x) => x.node.id), [sb.id, sc.id], 'descendants');
  const node = graph.findByKey(keys.handoff(`handoffs/feature__done/${a[0].name}`));
  assert.deepEqual(graph.neighbors(node.id).map((n) => [n.edge.type, n.node.id]), [['handoff_of', sa.id]], 'the edge to its session stays');
  assert.equal(graph.verify().ok, true, 'and the graph is healthy');
});

test('handoffs an older version already deleted are taken off their node on the next cleanup', () => {
  const cwd = env.project();
  const w = addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 2, 3], now: NOW });
  const graph = openGraph(cwd);
  fs.rmSync(w[2].file); // what pruneHistory did before handoffs were tombstoned
  fs.rmSync(w[1].file);
  fs.writeFileSync(`${w[1].file}.gz`, zlib.gzipSync(w[1].text)); // …but one is only compressed, not gone
  fs.utimesSync(`${w[1].file}.gz`, w[1].at / 1000, w[1].at / 1000);
  const report = run(cwd, cfg(), { finished: never });
  assert.equal(report.tombstoned, 1);
  const key = (v) => keys.handoff(`handoffs/main/${v.name}`);
  assert.match(reasonOf(cwd, key(w[2])), /removed before the storage tiers/);
  assert.equal(graph.findByKey(key(w[2])), undefined);
  assert.equal(reasonOf(cwd, key(w[1])), undefined, 'a handoff that exists in another form is not removed');
  assert.ok(graph.findByKey(key(w[1])) && graph.findByKey(key(w[0])));
  assert.deepEqual(graph.findByKey(key(w[0])).attrs.versions.map((v) => v.file), [w[0], w[1]].map((v) => `handoffs/main/${v.name}`));
  assert.equal(run(cwd, cfg(), { finished: never }).tombstoned, 0, 'once');
});

/** Add a request to a Claude session and save a handoff from it, as a compaction does. */
const conversations = new Map();
async function save(cwd, id, text, config) {
  const key = `${cwd}:${id}`;
  if (!conversations.has(key)) conversations.set(key, []);
  conversations.get(key).push({ role: 'user', text }, { role: 'assistant', text: `Done: ${text}` });
  const file = writeClaude(cwd, id, conversations.get(key), { title: 'Payments' });
  const ref = { provider: 'claude', id, path: file, updatedAt: Date.now() };
  return h.updateHandoff({ cwd, sessions: [{ adapter: getProvider('claude'), ref }], trigger: 'test', config, getApiKey: async () => undefined });
}

test('saving a handoff: versions beyond handoffLimit are taken off its node, and the storage tiers run after it, once an hour', async () => {
  const cwd = env.project();
  const config = cfg({}, 3);
  const first = await save(cwd, 'pay', 'Build the payments page', config);
  assert.ok(first.storage && !first.storage.busy, 'the first save runs the tiers');
  const graph = openGraph(cwd);
  const stamp = readState(cwd).lastRun;
  assert.ok(stamp > 0);

  await save(cwd, 'pay', 'Add tests for checkout', config);
  await save(cwd, 'pay', 'Wire the webhook', config);
  assert.equal(catalog(cwd)[0].sessions[0].versions.length, 3);
  const fourth = await save(cwd, 'pay', 'Handle refunds', config);
  assert.equal(fourth.storage, null, 'not again within the hour');
  assert.equal(readState(cwd).lastRun, stamp);
  let versions = catalog(cwd)[0].sessions[0].versions;
  assert.equal(versions.length, 3, 'the limit holds');
  const removed = () => dropped(cwd);
  assert.equal(removed().length, 1);
  assert.match(removed()[0].reason, /^deleted: over the limit of 3 versions$/);
  const nodes = graph.nodes({ kind: 'handoff', includeTombstoned: true });
  assert.equal(nodes.length, 1, 'one handoff node for the session');
  assert.deepEqual(nodes[0].attrs.versions.map((v) => v.file), versions.map((v) => path.relative(storeDir(cwd), v.file).split(path.sep).join('/')), 'listing the three kept, newest first');

  // Twelve days pass (the three versions age together, keeping their order), and an hour later the tiers run after the next save.
  versions.forEach((v, i) => {
    const t = (Date.now() - (12 + i) * DAY) / 1000;
    fs.utimesSync(v.file, t, t);
  });
  fs.writeFileSync(inStore(cwd, 'storage.json'), JSON.stringify({ ...readState(cwd), lastRun: Date.now() - 61 * 60000 }));
  const later = await save(cwd, 'pay', 'Write the docs', config);
  assert.equal(later.storage.compressed.files, 2, JSON.stringify(later.storage));
  versions = catalog(cwd)[0].sessions[0].versions;
  assert.deepEqual(versions.map((v) => path.extname(v.file) === '.gz'), [false, true, true]);
  assert.equal(removed().length, 2, 'the oldest went with the limit, and was taken off');
  assert.ok(readState(cwd).lastRun > stamp);
});

const readState = (cwd) => JSON.parse(fs.readFileSync(inStore(cwd, 'storage.json'), 'utf8'));

test('over the size limit: compressed versions go first, then archived ones, oldest first; latest handoffs stay', () => {
  const cwd = env.project();
  // Live: one session with three old versions (will be compressed). Archived: a branch with two sessions, each with an earlier version.
  const live = addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 8, 12, 16], now: NOW });
  const done1 = addSession(cwd, { slug: 'feature__done', title: 'Importer', id: 'cccc3333', ages: [20, 24], now: NOW });
  const done2 = addSession(cwd, { slug: 'feature__done', title: 'Exporter', id: 'dddd4444', ages: [21, 28], now: NOW });
  const finished = (b) => b === 'feature/done';
  run(cwd, cfg(), { finished }); // tiers only: compress the three, archive the branch
  const latestTexts = [live[0], done1[0], done2[0]].map((v) => v.text);
  const gz = () => names(path.join(handoffsDir(cwd), 'main')).filter((n) => n.endsWith('.gz'));
  assert.equal(gz().length, 3);
  catalog(cwd); // settles the catalog's own index file, which shrinks when entries leave
  const size = () => storage.dirSize(storeDir(cwd));
  const total = size();
  const graphSize = storage.dirSize(inStore(cwd, 'graph'));
  assert.ok(graphSize > 0);

  // Just over by one compressed version: the oldest one goes.
  let r = run(cwd, cfg(), { finished, maxBytes: total - 1 });
  assert.equal(r.deleted.overSize >= 1, true);
  assert.deepEqual(gz().map((n) => n.replace(/^claude-payments--/, '')), ['step-2.md.gz', 'step-3.md.gz'], 'the oldest (16 days) was deleted first');

  // Far over: every compressed version, then archived earlier versions, but never a latest.
  r = run(cwd, cfg(), { finished, maxBytes: 1 });
  assert.deepEqual(gz(), []);
  assert.ok(r.warning && /over the .* limit/.test(r.warning), 'one warning: what is left cannot be removed');
  const left = catalog(cwd).flatMap((b) => b.sessions.map((s) => [s.title, s.versions.length]));
  assert.deepEqual(left.sort(), [['Exporter', 1], ['Importer', 1], ['Payments', 1]]);
  assert.deepEqual(catalog(cwd).flatMap((b) => b.sessions.map((s) => pack.readHandoffText(s))).sort(), [...latestTexts].sort());
  assert.deepEqual(readState(cwd).warnedOverLimit, true);
  assert.equal(run(cwd, cfg(), { finished, maxBytes: 1 }).warning, '', 'the warning is given once');
  assert.equal(run(cwd, cfg(), { finished, maxBytes: 1e9 }).warning, '');
  assert.equal(readState(cwd).warnedOverLimit, false, 'and again if it happens again');
  assert.ok(storage.dirSize(inStore(cwd, 'graph')) >= graphSize, 'the graph only grew (tombstones)');
});

test('a cleanup that would delete a latest handoff refuses, whatever the settings or the limit', () => {
  const cwd = env.project();
  addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [500, 600], now: NOW });
  addSession(cwd, { slug: 'main', title: 'Other', id: 'bbbb2222', ages: [900], now: NOW });
  for (const settings of [{ keepVersionsDays: 1, compressAfterDays: 0, maxMB: 1 }, { keepVersionsDays: -5, compressAfterDays: -1, maxMB: -3 }, { keepVersionsDays: NaN, compressAfterDays: 'x', maxMB: 0 }]) {
    run(cwd, cfg(settings), { finished: () => true, maxBytes: 0 });
    assert.deepEqual(catalog(cwd).flatMap((b) => b.sessions.map((s) => s.title)).sort(), ['Other', 'Payments']);
  }
  // Even handed a latest handoff that looks deletable (compressed), the size-limit plan never offers it.
  const items = storage.inventory(cwd).map((i) => ({ ...i, form: 'gz' }));
  assert.ok(items.some((i) => i.latest));
  assert.deepEqual(storage.planLimit(items, 1e9, 0, '0 MB').filter((a) => a.item.latest), []);
  assert.deepEqual(storage.planTiers(items, { now: NOW, cfg: cfg({ keepVersionsDays: 1 }).storage, handoffLimit: 1, finished: new Set(['main']), archiveAfterDays: 0 }).filter((a) => a.kind === 'delete' && a.item.latest), []);
});

/** Everything under a folder as path → hash, for "nothing changed" checks. */
function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(dir, f)] = sha(fs.readFileSync(f));
    }
  };
  walk(dir);
  return out;
}

test('whatever the store and settings: latest handoffs, the graph, decisions and usage survive; nothing is left half done', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const r = rng(seed);
    const cwd = env.project();
    const sessions = [];
    for (let b = 0; b < 1 + Math.floor(r() * 4); b++) {
      const slug = r() < 0.15 ? null : `feature__b${seed}-${b}`;
      for (let s = 0; s < 1 + Math.floor(r() * 4); s++) {
        const n = 1 + Math.floor(r() * 6);
        const ages = Array.from({ length: n }, () => r() * 120).sort((x, y) => x - y);
        sessions.push(...[addSession(cwd, { slug, title: `Task ${b}-${s}`, id: `${seed.toString(16).padStart(2, '0')}${b}${s}`.padEnd(8, 'f'), ages, now: NOW, bytes: 400 })]);
      }
    }
    openGraph(cwd);
    fs.writeFileSync(inStore(cwd, 'usage.json'), `{"seed":${seed}}\n`);
    fs.mkdirSync(inStore(cwd, 'branches', 'main'), { recursive: true });
    fs.writeFileSync(inStore(cwd, 'branches', 'main', 'decisions.jsonl'), `{"text":"keep ${seed}"}\n`);
    const latest = sessions.map((v) => ({ title: v[0].name, text: v[0].text, at: v[0].at }));
    const graphBefore = fs.readFileSync(inStore(cwd, 'graph', 'graph.jsonl'));
    const usage = fs.readFileSync(inStore(cwd, 'usage.json'));
    const decisions = fs.readFileSync(inStore(cwd, 'branches', 'main', 'decisions.jsonl'));

    const config = cfg({ compressAfterDays: Math.floor(r() * 5), keepVersionsDays: 1 + Math.floor(r() * 40) }, 1 + Math.floor(r() * 4));
    const finishedNames = (name) => crypto.createHash('sha256').update(`${seed}:${name}`).digest()[0] < 180;
    const opts = { finished: finishedNames, archiveAfterDays: Math.floor(r() * 30), maxBytes: Math.floor(r() * 20000) };
    const before = tree(path.join(cwd, '.carrycontext'));
    const dry = storage.cleanup(cwd, config, { ...opts, now: NOW, dryRun: true });
    assert.equal(dry.dryRun, true);
    for (const [file, hash] of Object.entries(before)) if (!/^handoffs[\\/]index\.json$/.test(file)) assert.equal(tree(path.join(cwd, '.carrycontext'))[file], hash, `a dry run changed ${file}`);

    for (let pass = 0; pass < 2; pass++) {
      const report = storage.cleanup(cwd, config, { ...opts, now: NOW });
      assert.deepEqual(report.errors, [], `seed ${seed}`);
      const found = new Map(catalog(cwd).flatMap((b) => b.sessions.map((s) => [s.file && pack.logicalName(s.file), s])));
      for (const l of latest) {
        const s = found.get(l.title);
        assert.ok(s, `seed ${seed}: ${l.title} is still listed`);
        assert.equal(pack.readHandoffText(s), l.text, `seed ${seed}: its latest handoff reads back unchanged`);
        assert.ok(!s.versions[0].archived || s.versions[0].file, 'latest');
      }
    }
    assert.ok(fs.readFileSync(inStore(cwd, 'graph', 'graph.jsonl')).subarray(0, graphBefore.length).equals(graphBefore), 'the graph only grows');
    assert.ok(fs.readFileSync(inStore(cwd, 'usage.json')).equals(usage));
    assert.ok(fs.readFileSync(inStore(cwd, 'branches', 'main', 'decisions.jsonl')).equals(decisions));
    assert.equal(openGraph(cwd).verify().ok, true, `seed ${seed}: the graph is healthy`);
    const stray = Object.keys(tree(path.join(cwd, '.carrycontext'))).filter((f) => /\.tmp$|\.lock$/.test(f));
    assert.deepEqual(stray, [], 'no temporary files or locks left');
    const third = storage.cleanup(cwd, config, { ...opts, now: NOW });
    assert.deepEqual([third.compressed.files, third.deleted.files, third.archived.branches], [0, 0, 0], `seed ${seed}: settled after two passes`);
  }
});

test('two cleanups at once: the second finds the lock held, does nothing, and says so', () => {
  const cwd = env.project();
  addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 20], now: NOW });
  let inner;
  const outer = run(cwd, cfg(), {
    finished: never,
    whileLocked: () => {
      assert.ok(fs.existsSync(inStore(cwd, 'storage.lock')));
      inner = run(cwd, cfg(), { finished: never });
    },
  });
  assert.equal(inner.busy, true);
  assert.deepEqual([inner.compressed.files, inner.deleted.files], [0, 0]);
  assert.equal(outer.busy, false);
  assert.equal(outer.compressed.files, 1, 'the first carried on');
  assert.ok(!fs.existsSync(inStore(cwd, 'storage.lock')), 'and let go');
  assert.match(storage.describeCleanup(inner).join(' '), /Another cleanup is running/);
});

test('the lock holds across processes, is let go when the cleanup ends or fails, and a dead one is taken over', () => {
  const cwd = env.project();
  addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 20], now: NOW });
  const script = `const s = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'core', 'storage.js'))}); const { normalizeConfig, DEFAULTS } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'core', 'config.js'))});
    process.stdout.write(JSON.stringify(s.cleanup(${JSON.stringify(cwd)}, normalizeConfig(DEFAULTS), { finished: () => false }).busy));`;
  const child = () => spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, HOME: env.home } }).stdout;

  const release = storage.tryLock(cwd);
  assert.equal(child(), 'true', 'another process cannot clean up while this one holds the lock');
  assert.equal(storage.tryLock(cwd), null);
  release();
  assert.equal(child(), 'false', 'and can once it is released');
  assert.ok(!fs.existsSync(inStore(cwd, 'storage.lock')));

  assert.throws(() => run(cwd, cfg(), { finished: never, whileLocked: () => { throw new Error('boom'); } }), /boom/);
  assert.ok(!fs.existsSync(inStore(cwd, 'storage.lock')), 'a failing cleanup lets go');

  fs.writeFileSync(inStore(cwd, 'storage.lock'), '99999\n');
  assert.equal(run(cwd, cfg(), { finished: never }).busy, true, 'a recent lock holds');
  const old = (Date.now() - 11 * 60000) / 1000;
  fs.utimesSync(inStore(cwd, 'storage.lock'), old, old);
  assert.equal(run(cwd, cfg(), { finished: never }).busy, false, 'one left by a process that died is taken over');
});

test('Show Storage Use: a breakdown that adds up, and what the next cleanup would free; a dry run changes nothing', () => {
  const cwd = env.project();
  addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 3, 12, 40], now: NOW });
  addSession(cwd, { slug: 'feature__done', title: 'Importer', id: 'cccc3333', ages: [20, 24], now: NOW });
  openGraph(cwd);
  fs.writeFileSync(inStore(cwd, 'usage.json'), '{"sessions":{}}\n');
  fs.mkdirSync(inStore(cwd, 'branches', 'main'), { recursive: true });
  fs.writeFileSync(inStore(cwd, 'branches', 'main', 'decisions.jsonl'), '{"text":"a decision"}\n');
  const before = tree(inStore(cwd));
  const use = storage.storageUse(cwd, cfg(), { now: NOW, finished: (b) => b === 'feature/done' });
  const afterTree = tree(inStore(cwd));
  for (const [file, hash] of Object.entries(before)) if (file !== path.join('handoffs', 'index.json')) assert.equal(afterTree[file], hash, `${file} unchanged`);

  const b = use.bytes;
  assert.equal(b.usage, fs.statSync(inStore(cwd, 'usage.json')).size);
  assert.equal(b.decisions, fs.statSync(inStore(cwd, 'branches', 'main', 'decisions.jsonl')).size);
  assert.ok(b.graph > 0 && b.latest > 0 && b.versions > 0);
  assert.equal(b.compressed + b.archives, 0, 'nothing is compressed yet');
  assert.equal(b.latest + b.versions + b.compressed + b.archives + b.graph + b.decisions + b.usage + b.other, use.total, 'the parts add up to the whole');
  assert.deepEqual([use.counts.sessions, use.counts.latest, use.counts.versions], [2, 2, 4]);
  // Would: compress the 12-day version, delete the 40-day one, archive the finished branch.
  assert.deepEqual([use.next.compressed.files, use.next.deleted.expired, use.next.archived.branches], [1, 1, 1]);
  assert.ok(use.next.freed > 0 && use.next.freed < use.total && use.next.dryRun);
  const text = storage.renderUse(use);
  assert.match(text, /\| Latest handoffs \| [\d.]+ MB \| 2 files \|/);
  assert.match(text, /Archive 1 finished branch \(2 handoffs\): feature\/done/);
  assert.match(text, /never removed/);

  const real = run(cwd, cfg(), { finished: (b) => b === 'feature/done' });
  assert.deepEqual([real.compressed.files, real.deleted.expired, real.archived.branches], [1, 1, 1], 'what the preview said');
  assert.ok(real.freed > 0 && real.sizeAfter < real.sizeBefore);
  assert.match(storage.describeCleanup(real).join('\n'), /Archived 1 finished branch/);
  assert.equal(storage.cleanup(env.project(), cfg(), { dryRun: true }).freed, 0, 'an empty project: nothing');
});

test('search reads only what changed: a changed handoff, a changed archive, nothing else', async () => {
  const cwd = env.project();
  const live = addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 12], now: NOW });
  addSession(cwd, { slug: 'main', title: 'Notes', id: 'bbbb2222', ages: [2], now: NOW });
  addSession(cwd, { slug: 'feature__done', title: 'Importer', id: 'cccc3333', ages: [20, 21], now: NOW });
  addSession(cwd, { slug: 'feature__old', title: 'Exporter', id: 'dddd4444', ages: [30], now: NOW });
  run(cwd, cfg(), { finished: (b) => b.startsWith('feature/') });
  assert.equal(listSaved(cwd).filter((x) => x.archived).length, 3);

  const first = await buildIndex(cwd, []);
  assert.match(searchIndex(first, 'payments')[0].doc.title, /Payments/);
  assert.equal(searchIndex(first, 'importer').length > 0, true, 'archived text is searched');

  const reads = [];
  const real = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    if (typeof file === 'string' && file.startsWith(handoffsDir(cwd)) && !file.endsWith('index.json')) reads.push(path.relative(handoffsDir(cwd), file));
    return real.call(this, file, ...rest);
  };
  try {
    await buildIndex(cwd, []);
    assert.deepEqual(reads, [], 'nothing changed: nothing is read');

    // A live handoff changes.
    fs.writeFileSync(live[0].file, `${live[0].text}\nA new line about webhooks.\n`);
    const t = (NOW - 0.2 * DAY) / 1000;
    fs.utimesSync(live[0].file, t, t);
    const second = await buildIndex(cwd, []);
    assert.deepEqual([...new Set(reads)], [path.join('main', path.basename(live[0].file))], 'only the changed file');
    assert.equal(searchIndex(second, 'webhooks').length, 1);

    // One archive changes (a version is added to it).
    reads.length = 0;
    const archive = pack.archivePath(handoffsDir(cwd), 'feature__done');
    const records = [...pack.archiveRecords(archive).values()];
    reads.length = 0;
    pack.addToArchive(handoffsDir(cwd), 'feature__done', [{ ...records[0], file: 'claude-importer--step-9.md', at: records[0].at - 1000, text: `${records[0].text}\nMentions zebras.\n` }]);
    reads.length = 0;
    const third = await buildIndex(cwd, []);
    assert.deepEqual([...new Set(reads)].map((r) => r.split(path.sep).join('/')).filter((r) => !r.endsWith('.index.json.gz')), ['_archive/feature__done.jsonl.gz'], 'only that archive, not the other, not the live files');
    assert.ok(reads.filter((r) => r.endsWith('feature__done.jsonl.gz')).length <= 2, 'unpacked once, however many handoffs it holds');
    assert.equal(searchIndex(third, 'zebras').length, 1);
  } finally {
    fs.readFileSync = real;
  }
});

test('a handoff in two forms is listed once (the plain one counts) and the leftover is swept', () => {
  const cwd = env.project();
  const [v] = addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 3], now: NOW });
  fs.writeFileSync(`${v.file}.gz`, zlib.gzipSync(v.text)); // a compression that stopped before removing the original
  fs.writeFileSync(path.join(handoffsDir(cwd), 'main', 'x.md.123.tmp'), 'half');
  fs.utimesSync(path.join(handoffsDir(cwd), 'main', 'x.md.123.tmp'), (NOW - DAY) / 1000, (NOW - DAY) / 1000);
  assert.equal(listSaved(cwd).length, 2);
  run(cwd, cfg(), { finished: never });
  assert.deepEqual(names(path.join(handoffsDir(cwd), 'main')).filter((n) => n.endsWith('.gz') || n.endsWith('.tmp')), []);
});

test('the MCP tools list and search compressed and archived handoffs like the others', async () => {
  const cwd = env.project();
  addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 12], now: NOW });
  addSession(cwd, { slug: 'feature__done', title: 'Importer', id: 'cccc3333', ages: [20], now: NOW });
  run(cwd, cfg(), { finished: (b) => b === 'feature/done' });
  const { createServer } = require('../src/mcp/server');
  const { dispatch } = require('../src/mcp/protocol');
  const handlers = createServer({ cwd, version: '1', getConfig: () => normalizeConfig(DEFAULTS) });
  const call = async (name, args) => (await dispatch(handlers, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text;
  const list = await call('list_handoffs', {});
  assert.match(list, /## feature\/done\n- \*\*Importer\*\*.*, archived\)_/);
  assert.match(list, /\*\*Payments\*\*.*2 versions/);
  assert.match(await call('search_handoffs', { query: 'importer' }), /\*\*Importer\*\* on feature\/done.*archived\)/);
  assert.match(await call('search_handoffs', { query: 'step 2 payments' }), /\*\*Payments\*\* on main/);
});

test('the settings are the user\'s: clamped to safe ranges, and not taken from a project\'s own config file', () => {
  assert.deepEqual(normalizeConfig({}).storage, { compressAfterDays: 7, keepVersionsDays: 30, maxMB: 200 });
  assert.deepEqual(normalizeConfig({ storage: { compressAfterDays: -4, keepVersionsDays: 0, maxMB: 'big' } }).storage, { compressAfterDays: 0, keepVersionsDays: 1, maxMB: 200 });
  const cwd = env.project();
  fs.mkdirSync(inStore(cwd), { recursive: true });
  fs.writeFileSync(inStore(cwd, 'config.json'), JSON.stringify({ storage: { keepVersionsDays: 1, maxMB: 1 }, handoffLimit: 3 }));
  const loaded = loadConfig(cwd);
  assert.equal(loaded.handoffLimit, 3, 'project settings still apply');
  assert.deepEqual(loaded.storage, { compressAfterDays: 7, keepVersionsDays: 30, maxMB: 200 }, "a repo can't make your handoffs expire sooner");
});

test('finished branches: merged into the base or deleted, never the base, the checked-out branch or one in a worktree', { skip: !hasGit && 'git missing' }, () => {
  const cwd = env.project({ git: true });
  git(cwd, 'branch', 'feature/merged');
  git(cwd, 'checkout', '-q', '-b', 'feature/open');
  fs.writeFileSync(path.join(cwd, 'open.txt'), 'x');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', 'work in progress');
  git(cwd, 'checkout', '-q', 'main');
  git(cwd, 'branch', 'feature/in-worktree');
  git(cwd, 'worktree', 'add', '-q', path.join(env.home, 'wt'), 'feature/in-worktree');
  const done = finishedBranches(cwd, ['main', 'feature/merged', 'feature/open', 'feature/in-worktree', 'feature/deleted', '']);
  assert.deepEqual([...done].sort(), ['feature/deleted', 'feature/merged']);
  assert.deepEqual([...finishedBranches(env.project(), ['feature/x'])], [], 'outside git nothing is finished');
  // Through the whole path: git decides which branch is archived.
  addSession(cwd, { slug: 'feature__merged', title: 'Merged work', id: 'cccc3333', ages: [20], now: NOW });
  addSession(cwd, { slug: 'feature__open', title: 'Open work', id: 'dddd4444', ages: [20], now: NOW });
  addSession(cwd, { slug: 'main', title: 'Main work', id: 'eeee5555', ages: [20], now: NOW });
  const report = run(cwd, cfg());
  assert.deepEqual(report.archived.names, ['feature/merged']);
});

test('handoffs outside git (no branch folder) are compressed and expire, and are never archived', () => {
  const cwd = env.project();
  addSession(cwd, { slug: null, title: 'No git', id: 'aaaa1111', ages: [40, 50, 60], now: NOW });
  const report = run(cwd, cfg(), { finished: () => true });
  assert.deepEqual([report.archived.branches, report.deleted.expired], [0, 2]);
  assert.deepEqual(names(handoffsDir(cwd)).filter((n) => n.endsWith('.md')), ['claude-no-git--step-3.md']);
  assert.deepEqual(names(handoffsDir(cwd)).includes('_archive'), false);
});

test('nothing saved yet: nothing created', () => {
  const cwd = env.project();
  assert.equal(run(cwd, cfg()).busy, false);
  assert.equal(storage.afterSave(cwd, cfg()).busy, false);
  assert.ok(!fs.existsSync(inStore(cwd)), 'no folders or lock files made for nothing');
});

test('a graph that can\'t be opened: compression still runs, nothing is deleted or archived', () => {
  const cwd = env.project();
  const v = addSession(cwd, { slug: 'main', title: 'Payments', id: 'aaaa1111', ages: [1, 12, 50], now: NOW });
  const dir = path.join(inStore(cwd), 'graph');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, 'a file where the graph folder should be'); // opening it fails
  const report = run(cwd, cfg(), { finished: never });
  assert.ok(report.errors.some((e) => /lineage graph could not be opened/.test(e)), JSON.stringify(report.errors));
  assert.equal(report.compressed.files, 1);
  assert.equal(report.deleted.files, 0);
  assert.ok(fs.existsSync(v[2].file), 'the 50-day-old version is still there');
  fs.rmSync(dir);
});
