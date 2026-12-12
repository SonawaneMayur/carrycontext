// @ts-check
// Keeps the store small and fast as a project grows, without losing a session's latest handoff or
// breaking lineage. The forms a handoff can be in, and how each is read, are in pack.js; this file
// decides when one changes form:
//
//   1. Earlier versions older than storage.compressAfterDays become .md.gz.
//   2. Earlier versions older than storage.keepVersionsDays, or beyond handoffLimit, are deleted.
//   3. A finished branch (merged into the base, or deleted) idle for 14 days has its handoffs moved
//      into one archive, handoffs/_archive/<branch>.jsonl.gz.
//   4. Over storage.maxMB, compressed versions, then archived ones, are deleted oldest first.
//
// What can never be removed, whatever the settings: a session's latest handoff (in any form), the
// graph, the decision log and the usage ledger. Deleting goes through one function that refuses a
// latest handoff, and nothing here deletes any other file of the store.
//
// Every handoff that is deleted or archived is marked removed in the lineage graph (a `tombstone`
// record with the reason), so the node and its edges stay and ancestors/descendants still connect.
// Handoffs removed some other way (the version limit when saving, an older CarryContext) are marked
// the same way the next time a cleanup runs.
//
// Ages come from file modification times, never from names. Cleanup runs after a handoff is saved,
// at most once an hour, and never alongside another cleanup (a lock file in the store). It is shared
// by the extension, the CLI and hooks, so nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const { storeDir, DEFAULTS, normalizeConfig } = require('./config');
const { readJson, writeFile, mtime, rel } = require('./util');
const { catalog, readMeta } = require('./catalog');
const pack = require('./pack');
const { openGraph } = require('./graph/store');
const { keys } = require('./graph/tags');
const { finishedBranches } = require('./git');
const { projectBackups } = require('./backup');

const DAY = 86400000;
const HOUR = 3600000;
/** A branch must have been idle this long before its handoffs are archived. */
const ARCHIVE_AFTER_DAYS = 14;
/** A lock older than this was left by a process that died. */
const LOCK_STALE_MS = 10 * 60000;
// Sizes after compression, for previews (a real run measures). Measured on saved handoffs: gzip of
// one handoff on its own is 2.7 times smaller; the handoffs of a branch together, in one archive, 4 to 5.5 times.
const COMPRESS_RATIO = 0.38;
const ARCHIVE_RATIO = 0.25;
const MAX_ROUNDS = 4;

/**
 * One saved handoff, as cleanup sees it.
 * @typedef {Object} Item
 * @property {string | null} slug     its branch folder, null outside git
 * @property {string} branch          the branch's name
 * @property {string} session         the session's key
 * @property {boolean} latest         the session's latest handoff on this branch
 * @property {number} rank            0 for the latest, 1 for the version before it, ...
 * @property {string} file            a path, or an archived handoff's address (pack.js)
 * @property {string} name            "<name>.md", whatever form it is in
 * @property {number} at              modification time, ms
 * @property {'md' | 'gz' | 'archived'} form
 * @property {number} size            bytes on disk (for an archived one, its share of the archive)
 *
 * @typedef {{kind: 'delete', item: Item, reason: string} | {kind: 'compress', item: Item} | {kind: 'archive', slug: string, branch: string, items: Item[]}} Action
 *
 * @typedef {Object} Report
 * @property {boolean} dryRun
 * @property {boolean} busy       another cleanup was running, so nothing was done
 * @property {{branches: number, handoffs: number, names: string[]}} archived
 * @property {{files: number, freed: number}} compressed
 * @property {{files: number, freed: number, expired: number, overLimit: number, overSize: number}} deleted
 * @property {number} tombstoned  deleted handoffs newly taken off their session's handoff node in the lineage graph
 * @property {number} freed       bytes: estimated for a dry run, measured otherwise
 * @property {number} sizeBefore
 * @property {number} sizeAfter
 * @property {number} limit       the size limit, bytes
 * @property {string} warning     set once when the limit can't be met
 * @property {string[]} errors
 */

const stateFile = (cwd) => path.join(storeDir(cwd), 'storage.json');
const lockFile = (cwd) => path.join(storeDir(cwd), 'storage.lock');
const handoffsOf = (cwd) => path.join(storeDir(cwd), 'handoffs');
/** The storage settings, clamped to safe ranges whoever built the config. */
const storageConfig = (config) => normalizeConfig({ storage: config?.storage }).storage;
const mb = (bytes) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`;

/** What survives between runs: when the last one started, and whether the size limit was already warned about. */
const readState = (cwd) => readJson(stateFile(cwd), {});

// ---- the lock ---------------------------------------------------------------------------------

/**
 * Take the cleanup lock, or null when another cleanup holds it. A lock left by a process that died
 * is taken over once it is old enough.
 * @returns {(() => void) | null}  releases it
 */
function tryLock(cwd) {
  const file = lockFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - mtime(file) <= LOCK_STALE_MS) return null;
      fs.rmSync(file, { force: true }); // left by a process that died
    }
  }
  return null;
}

// ---- what is there ----------------------------------------------------------------------------

/** Bytes of every file under `dir`; symbolic links are not followed. */
function dirSize(dir) {
  let total = 0;
  const visit = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // removed meanwhile
        }
      }
    }
  };
  visit(dir);
  return total;
}

/**
 * Every saved handoff of the project, from the catalog: plain, compressed and archived.
 * @returns {Item[]}
 */
function inventory(cwd) {
  /** @type {Item[]} */
  const items = [];
  /** @type {Map<string, number>} */
  const archiveShare = new Map();
  const branches = catalog(cwd);
  for (const branch of branches) {
    for (const session of branch.sessions) {
      session.versions.forEach((v, rank) => {
        const archived = pack.splitArchived(v.file);
        let size = 0;
        if (archived) {
          if (!archiveShare.has(archived.archive)) {
            const entries = pack.archiveEntries(archived.archive)?.length || 1;
            archiveShare.set(archived.archive, Math.round(fileSize(archived.archive) / entries));
          }
          size = /** @type {number} */ (archiveShare.get(archived.archive));
        } else {
          size = fileSize(v.file);
        }
        items.push({
          slug: branch.slug,
          branch: branch.name,
          session: session.key,
          latest: rank === 0,
          rank,
          file: v.file,
          name: pack.logicalName(v.file),
          at: v.at,
          form: archived ? 'archived' : v.file.endsWith(pack.GZ) ? 'gz' : 'md',
          size,
        });
      });
    }
  }
  return items;
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** A handoff's key in the lineage graph: its path in the store, as recordHandoff() wrote it. */
const graphKey = (item) => keys.handoff(item.slug ? `handoffs/${item.slug}/${item.name}` : `handoffs/${item.name}`);

// ---- planning ---------------------------------------------------------------------------------

/**
 * What the age rules do to these handoffs, as a list of actions. Pure: it changes nothing.
 * @param {Item[]} items
 * @param {{now: number, cfg: import('./config').StorageConfig, handoffLimit: number, finished: Set<string>, archiveAfterDays: number}} ctx
 * @returns {Action[]}
 */
function planTiers(items, { now, cfg, handoffLimit, finished, archiveAfterDays }) {
  /** @type {Action[]} */
  const actions = [];
  /** @type {Map<Item, string>} */
  const doomed = new Map();
  for (const it of items) {
    if (it.latest) continue;
    if (now - it.at > cfg.keepVersionsDays * DAY) doomed.set(it, `older than ${cfg.keepVersionsDays} days`);
    else if (it.rank >= handoffLimit) doomed.set(it, `over the limit of ${handoffLimit} versions`);
  }
  for (const [item, reason] of doomed) actions.push({ kind: 'delete', item, reason });

  /** @type {Set<Item>} */
  const moving = new Set();
  /** @type {Map<string, Item[]>} */
  const bySlug = new Map();
  for (const it of items) if (it.slug) bySlug.set(it.slug, [...(bySlug.get(it.slug) || []), it]);
  for (const [slug, list] of bySlug) {
    const live = list.filter((i) => i.form !== 'archived');
    if (!live.length || !finished.has(list[0].branch)) continue;
    if (live.some((i) => now - i.at <= archiveAfterDays * DAY)) continue; // still in use
    const keep = live.filter((i) => !doomed.has(i));
    if (!keep.length) continue;
    keep.forEach((i) => moving.add(i));
    actions.push({ kind: 'archive', slug, branch: list[0].branch, items: keep });
  }

  for (const it of items) {
    if (it.form === 'md' && !it.latest && !doomed.has(it) && !moving.has(it) && now - it.at > cfg.compressAfterDays * DAY) actions.push({ kind: 'compress', item: it });
  }
  return actions;
}

/**
 * Which handoffs to delete to get from `total` bytes down to `maxBytes`: compressed versions first,
 * then archived ones, the oldest of each first. A latest handoff is never a candidate.
 * @param {Item[]} items
 * @returns {Action[]}
 */
function planLimit(items, total, maxBytes, label) {
  /** @type {Action[]} */
  const actions = [];
  if (total <= maxBytes) return actions;
  const oldest = (form) => items.filter((i) => i.form === form && !i.latest).sort((a, b) => a.at - b.at || (a.file < b.file ? -1 : 1));
  let over = total - maxBytes;
  for (const item of [...oldest('gz'), ...oldest('archived')]) {
    if (over <= 0) break;
    actions.push({ kind: 'delete', item, reason: `over the storage limit of ${label}` });
    over -= item.size;
  }
  return actions;
}

/** What the items would look like after the actions, with sizes estimated. For previews. */
function simulate(items, actions) {
  const gone = new Set();
  const changed = new Map();
  for (const a of actions) {
    if (a.kind === 'delete') gone.add(a.item);
    else if (a.kind === 'compress') changed.set(a.item, { form: 'gz', size: Math.round(a.item.size * COMPRESS_RATIO) });
    else for (const i of a.items) changed.set(i, { form: 'archived', size: Math.round(i.size * (i.form === 'md' ? ARCHIVE_RATIO : 1)) });
  }
  return items.filter((i) => !gone.has(i)).map((i) => ({ ...i, ...(changed.get(i) || {}) }));
}

const emptyReport = (dryRun, limit) => ({
  dryRun,
  busy: false,
  archived: { branches: 0, handoffs: 0, names: [] },
  compressed: { files: 0, freed: 0 },
  deleted: { files: 0, freed: 0, expired: 0, overLimit: 0, overSize: 0 },
  tombstoned: 0,
  freed: 0,
  sizeBefore: 0,
  sizeAfter: 0,
  limit,
  warning: '',
  errors: [],
});

/** Add what an action does to a report. `freed` is estimated unless the action has been carried out. */
function tally(report, action, freed) {
  if (action.kind === 'delete') {
    report.deleted.files++;
    report.deleted.freed += freed;
    const r = action.reason;
    if (r.startsWith('older')) report.deleted.expired++;
    else if (r.startsWith('over the limit')) report.deleted.overLimit++;
    else report.deleted.overSize++;
  } else if (action.kind === 'compress') {
    report.compressed.files++;
    report.compressed.freed += freed;
  } else {
    report.archived.branches++;
    report.archived.handoffs += action.items.length;
    report.archived.names.push(action.branch || action.slug);
  }
}

// ---- carrying out -----------------------------------------------------------------------------

/**
 * Take deleted handoffs off their session's handoff node in the lineage graph (its `versions` and
 * keys; see GraphStore.removeVersions), in one batch, one record per node and reason. A handoff the
 * graph never recorded has nothing to take off. Archived handoffs still exist, so they stay listed.
 * @param {import('./graph/store').GraphStore} graph
 * @param {{key: string, reason: string}[]} removed  each handoff's `handoff:<file>` key
 * @returns {number} how many were taken off
 */
function forget(graph, removed) {
  if (!removed.length) return 0;
  /** @type {Map<string, {id: string, reason: string, files: string[]}>} */
  const groups = new Map();
  for (const { key, reason } of removed) {
    const node = graph.findByKey(key);
    if (!node || node.kind !== 'handoff') continue;
    const g = groups.get(`${node.id}\n${reason}`) || { id: node.id, reason, files: [] };
    g.files.push(key.slice('handoff:'.length));
    groups.set(`${node.id}\n${reason}`, g);
  }
  let n = 0;
  graph.batch(() => {
    for (const g of groups.values()) n += graph.removeVersions(g.id, g.files, { reason: g.reason, by: 'auto' });
  });
  return n;
}

/**
 * Delete one plain or compressed version. With the batch delete from archives in apply(), the only
 * places cleanup removes a handoff, so the rule that a session's latest is never removed is kept in both.
 */
function deleteVersion(item) {
  if (item.latest) throw new Error(`Refusing to delete a session's latest handoff: ${item.name}`);
  if (pack.splitArchived(item.file)) throw new Error('An archived version is removed through its archive.');
  fs.rmSync(item.file, { force: true });
}

/**
 * Carry out actions: deletes, then archives, then compression. Each one that fails is reported and
 * skipped. Deleting and archiving need the graph to mark the removals; without it only compression
 * runs.
 * @param {string} cwd
 * @param {Action[]} actions
 * @param {Report} report
 * @param {import('./graph/store').GraphStore | null} graph
 */
function apply(cwd, actions, report, graph) {
  const handoffs = handoffsOf(cwd);
  /** Deleted handoffs, for the graph once everything else is done. @type {{key: string, reason: string}[]} */
  const removed = [];
  const destructive = actions.some((a) => a.kind !== 'compress');
  if (!graph && destructive) report.errors.push('The lineage graph could not be opened, so nothing was deleted or archived. Compression still ran.');
  /** Versions to delete from archives, grouped so each archive is rewritten once. @type {Map<string, Extract<Action, {kind: 'delete'}>[]>} */
  const fromArchives = new Map();
  const attempt = (label, fn) => {
    try {
      fn();
    } catch (e) {
      report.errors.push(`${label}: ${e.message}`);
    }
  };
  for (const action of actions) {
    if (action.kind === 'compress') {
      attempt(action.item.name, () => {
        const done = pack.compressHandoff(action.item.file);
        if (done) tally(report, action, done.before - done.after);
      });
    } else if (!graph) {
      continue;
    } else if (action.kind === 'delete') {
      const archived = pack.splitArchived(action.item.file);
      if (archived) fromArchives.set(archived.archive, [...(fromArchives.get(archived.archive) || []), action]);
      else
        attempt(action.item.name, () => {
          deleteVersion(action.item);
          removed.push({ key: graphKey(action.item), reason: `deleted: ${action.reason}` });
          tally(report, action, action.item.size);
        });
    } else {
      attempt(action.slug, () => {
        const done = archive(handoffs, action);
        if (!done.items.length) return;
        tally(report, { ...action, items: done.items }, 0);
      });
    }
  }
  if (!graph) return;
  for (const [file, list] of fromArchives) {
    attempt(path.basename(file), () => {
      for (const a of list) if (a.item.latest) throw new Error(`Refusing to delete a session's latest handoff: ${a.item.name}`);
      pack.removeFromArchive(file, new Set(list.map((a) => /** @type {{name: string}} */ (pack.splitArchived(a.item.file)).name)));
      for (const a of list) {
        removed.push({ key: graphKey(a.item), reason: `deleted: ${a.reason}` });
        tally(report, a, a.item.size);
      }
    });
  }
  // If this fails, the files are gone but still listed: the next cleanup's forgetMissing takes them off.
  attempt('lineage graph', () => {
    report.tombstoned += forget(graph, removed);
  });
}

/**
 * Move a branch's handoffs into its archive. The originals are removed only after the archive is
 * written and checked to hold the same text.
 * @returns {{items: Item[]}}  the ones that were moved
 */
function archive(handoffs, { slug, items }) {
  /** @type {{item: Item, record: import('./pack').ArchiveRecord}[]} */
  const records = [];
  for (const item of items) {
    const text = pack.readHandoffText(item.file);
    if (text === null) continue; // unreadable: left where it is
    records.push({ item, record: { file: item.name, at: item.at, meta: readMeta(text, item.name.slice(0, -'.md'.length)), text } });
  }
  if (!records.length) return { items: [] };
  const { archive: file } = pack.addToArchive(handoffs, slug, records.map((r) => r.record));
  const stored = pack.archiveRecords(file);
  const moved = records.filter(({ record }) => stored?.get(record.file)?.text === record.text);
  for (const { item } of moved) fs.rmSync(item.file, { force: true });
  try {
    fs.rmdirSync(path.join(handoffs, slug)); // only succeeds when it is empty
  } catch {
    // other files remain
  }
  return { items: moved.map((m) => m.item) };
}

/**
 * Take handoffs the graph still lists off their node when their file is gone in every form:
 * deleted by the version limit when saving, by an older CarryContext, or by a cleanup that stopped
 * before it reached the graph. A node whose latest handoff is gone is removed (tombstoned).
 * @returns {number}
 */
function forgetMissing(cwd, graph) {
  const store = storeDir(cwd);
  const m = graph.model;
  /** @type {{key: string, reason: string}[]} */
  const removed = [];
  for (const node of m.nodes.values()) {
    if (node.kind !== 'handoff' || m.tombstoneOf(node.id)) continue;
    const files = new Set([...(Array.isArray(node.attrs.versions) ? node.attrs.versions.map((v) => v?.file) : []), node.attrs.file]);
    for (const file of files) {
      if (typeof file === 'string' && file.startsWith('handoffs/') && !exists(store, file)) removed.push({ key: keys.handoff(file), reason: 'deleted: removed before the storage tiers (version limit)' });
    }
  }
  return forget(graph, removed);
}

/** Whether a handoff (a path relative to the store) exists in any form. */
function exists(store, file) {
  const full = path.join(store, ...file.split('/'));
  if (fs.existsSync(full) || fs.existsSync(`${full}.gz`)) return true;
  const parts = file.split('/'); // handoffs/<branch>/<name>.md, or handoffs/<name>.md outside git
  if (parts.length !== 3) return false;
  const archive = pack.archivePath(path.join(store, 'handoffs'), parts[1]);
  return Boolean(pack.archiveEntries(archive)?.some((e) => e.file === parts[2]));
}

/** Leftovers of interrupted work: a .md.gz next to its .md, and temporary files older than an hour. */
function sweepStray(cwd, now) {
  const root = handoffsOf(cwd);
  const dirs = [root];
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory()) dirs.push(path.join(root, e.name));
  } catch {
    return;
  }
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      const full = path.join(dir, n);
      if (n.endsWith(pack.GZ) && names.includes(n.slice(0, -3))) fs.rmSync(full, { force: true });
      else if (n.endsWith('.tmp') && now - mtime(full) > HOUR) fs.rmSync(full, { force: true });
    }
  }
}

// ---- running it -------------------------------------------------------------------------------

/**
 * Run the storage tiers now, or work out what they would do.
 *
 * A dry run changes nothing and takes no lock: its report holds estimates. A real run takes the
 * store's cleanup lock and returns `busy` when another cleanup holds it.
 * @param {string} cwd
 * @param {import('./config').Config} config
 * @param {{dryRun?: boolean, now?: number, maxBytes?: number, archiveAfterDays?: number, finished?: (branch: string) => boolean, whileLocked?: () => void}} [opts]
 *   maxBytes overrides storage.maxMB; finished replaces the git check of whether a branch is finished; whileLocked is called once the lock is held (tests).
 * @returns {Report}
 */
function cleanup(cwd, config, opts = {}) {
  const cfg = storageConfig(config);
  const now = opts.now ?? Date.now();
  const limit = opts.maxBytes ?? cfg.maxMB * 1048576;
  const handoffLimit = normalizeConfig({ handoffLimit: config?.handoffLimit }).handoffLimit;
  const archiveAfterDays = opts.archiveAfterDays ?? ARCHIVE_AFTER_DAYS;
  const store = storeDir(cwd);
  const report = emptyReport(Boolean(opts.dryRun), limit);
  const finishedSet = (items) => {
    const names = [...new Set(items.map((i) => i.branch).filter(Boolean))];
    return opts.finished ? new Set(names.filter(opts.finished)) : finishedBranches(cwd, names);
  };
  const ctx = (items) => ({ now, cfg, handoffLimit, finished: finishedSet(items), archiveAfterDays });

  if (opts.dryRun) {
    const items = inventory(cwd);
    const actions = planTiers(items, ctx(items));
    report.sizeBefore = dirSize(store);
    let freed = 0;
    for (const a of actions) {
      const f = a.kind === 'delete' ? a.item.size : a.kind === 'compress' ? Math.round(a.item.size * (1 - COMPRESS_RATIO)) : a.items.reduce((n, i) => n + (i.form === 'md' ? Math.round(i.size * (1 - ARCHIVE_RATIO)) : 0), 0);
      tally(report, a, f);
      freed += f;
    }
    const after = simulate(items, actions);
    const more = planLimit(after, report.sizeBefore - freed, limit, mb(limit));
    for (const a of more) {
      tally(report, a, a.kind === 'delete' ? a.item.size : 0);
      freed += a.kind === 'delete' ? a.item.size : 0;
    }
    report.freed = Math.min(freed, report.sizeBefore);
    report.sizeAfter = report.sizeBefore - report.freed;
    return report;
  }

  if (!fs.existsSync(handoffsOf(cwd))) return report; // nothing saved yet: nothing to do, nothing to create
  const unlock = tryLock(cwd);
  if (!unlock) return { ...report, busy: true };
  try {
    // Recorded first, so a run that dies half way isn't started again by every save.
    const state = readState(cwd);
    writeFile(stateFile(cwd), JSON.stringify({ ...state, lastRun: now }) + '\n');
    opts.whileLocked?.();
    report.sizeBefore = dirSize(store);

    // The graph is opened before anything is removed, so the first open still sees every handoff.
    /** @type {import('./graph/store').GraphStore | null} */
    let graph = null;
    try {
      graph = openGraph(cwd);
    } catch (e) {
      report.errors.push(`The lineage graph could not be opened: ${e.message}`);
    }

    let items = inventory(cwd);
    apply(cwd, planTiers(items, ctx(items)), report, graph);
    sweepStray(cwd, now);

    // The size limit, measured after the age rules. Archived versions' sizes are estimates, so look again.
    let total = dirSize(store);
    for (let round = 0; round < MAX_ROUNDS && total > limit; round++) {
      items = inventory(cwd);
      const actions = planLimit(items, total, limit, mb(limit));
      if (!actions.length) break;
      apply(cwd, actions, report, graph);
      const next = dirSize(store);
      if (next >= total) break;
      total = next;
    }
    if (graph) report.tombstoned += forgetMissing(cwd, graph);

    report.sizeAfter = dirSize(store);
    report.freed = Math.max(0, report.sizeBefore - report.sizeAfter);
    const over = report.sizeAfter > limit;
    const latest = readState(cwd);
    if (over && !latest.warnedOverLimit) report.warning = `CarryContext's store is ${mb(report.sizeAfter)}, over the ${mb(limit)} limit (carrycontext.storage.maxMB), and what is left can't be removed: each session's latest handoff, the lineage graph, the decision log and the usage ledger.`;
    writeFile(stateFile(cwd), JSON.stringify({ ...latest, lastRun: now, warnedOverLimit: over }) + '\n');
  } finally {
    unlock();
  }
  return report;
}

/**
 * Called after a handoff is saved: runs the cleanup unless one ran in the last hour, and never
 * throws, because saving a handoff must not fail because of housekeeping.
 * @returns {Report | {error: string} | null}  null when it is too soon
 */
function afterSave(cwd, config, opts = {}) {
  try {
    const now = opts.now ?? Date.now();
    if (now - (readState(cwd).lastRun || 0) < HOUR) return null;
    return cleanup(cwd, config, { ...opts, now });
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * Take handoff files that were deleted (by the version limit when saving) off their session's
 * handoff node in the graph. Nothing is tombstoned: the session's node and its latest stay.
 * @param {string} cwd
 * @param {string[]} files  absolute paths of .md files
 * @param {string} reason
 */
function forgetHandoffs(cwd, files, reason) {
  if (!files.length) return 0;
  try {
    const graph = openGraph(cwd);
    const store = storeDir(cwd);
    return forget(
      graph,
      files.map((file) => ({ key: keys.handoff(rel(store, file.endsWith('.gz') ? file.slice(0, -3) : file)), reason: `deleted: ${reason}` })),
    );
  } catch {
    return 0; // the next cleanup takes them off (forgetMissing)
  }
}

// ---- usage ------------------------------------------------------------------------------------

/**
 * Where the store's bytes are, and what the next cleanup would do about it.
 * @param {string} cwd
 * @param {import('./config').Config} config
 * @param {{now?: number, maxBytes?: number, finished?: (branch: string) => boolean}} [opts]
 */
function storageUse(cwd, config, opts = {}) {
  const store = storeDir(cwd);
  const items = inventory(cwd);
  const sum = (list) => list.reduce((n, i) => n + i.size, 0);
  const archiveBytes = dirSize(path.join(handoffsOf(cwd), pack.ARCHIVE_DIR));
  const latest = items.filter((i) => i.latest && i.form !== 'archived');
  const versions = items.filter((i) => !i.latest && i.form === 'md');
  const compressed = items.filter((i) => !i.latest && i.form === 'gz');
  const graph = dirSize(path.join(store, 'graph'));
  let decisions = 0;
  let usage = 0;
  for (const e of walk(store)) {
    if (path.basename(e.file) === 'decisions.jsonl') decisions += e.size;
    else if (path.basename(e.file) === 'usage.json' && path.dirname(e.file) === store) usage += e.size;
  }
  const backups = dirSize(projectBackups(cwd, config));
  const total = dirSize(store);
  const known = sum(latest) + sum(versions) + sum(compressed) + archiveBytes + graph + decisions + usage;
  const limit = opts.maxBytes ?? storageConfig(config).maxMB * 1048576;
  return {
    bytes: { latest: sum(latest), versions: sum(versions), compressed: sum(compressed), archives: archiveBytes, graph, decisions, usage, other: Math.max(0, total - known), backups },
    counts: {
      sessions: items.filter((i) => i.latest).length,
      latest: latest.length,
      versions: versions.length,
      compressed: compressed.length,
      archived: items.filter((i) => i.form === 'archived').length,
      archivedBranches: new Set(items.filter((i) => i.form === 'archived').map((i) => i.slug)).size,
    },
    total,
    limit,
    next: cleanup(cwd, config, { ...opts, dryRun: true, maxBytes: opts.maxBytes }),
  };
}

/** Every file under a folder, with its size. */
function walk(dir) {
  /** @type {{file: string, size: number}[]} */
  const out = [];
  const visit = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) out.push({ file: full, size: fileSize(full) });
    }
  };
  visit(dir);
  return out;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What a cleanup does (or did), as lines of text. */
function describeCleanup(report) {
  const verb = report.dryRun ? ['Archive', 'Compress', 'Delete'] : ['Archived', 'Compressed', 'Deleted'];
  const lines = [];
  if (report.busy) return ['Another cleanup is running. Nothing was changed.'];
  const { archived, compressed, deleted } = report;
  if (archived.branches) lines.push(`${verb[0]} ${plural(archived.branches, 'finished branch')} (${plural(archived.handoffs, 'handoff')}): ${archived.names.slice(0, 5).join(', ')}${archived.names.length > 5 ? ', …' : ''}`);
  if (compressed.files) lines.push(`${verb[1]} ${plural(compressed.files, 'earlier version')}, freeing ${report.dryRun ? 'about ' : ''}${mb(compressed.freed)}`);
  if (deleted.expired) lines.push(`${verb[2]} ${plural(deleted.expired, 'version')} older than the keep time`);
  if (deleted.overLimit) lines.push(`${verb[2]} ${plural(deleted.overLimit, 'version')} beyond the version limit`);
  if (deleted.overSize) lines.push(`${verb[2]} ${plural(deleted.overSize, 'old compressed or archived version')} to get under the size limit`);
  if (!lines.length) lines.push('Nothing to clean up.');
  lines.push(`${report.dryRun ? 'Would free about' : 'Freed'} ${mb(report.freed)} (${mb(report.sizeBefore)} → ${mb(report.sizeAfter)}, limit ${mb(report.limit)}).`);
  for (const e of report.errors) lines.push(`⚠ ${e}`);
  return lines;
}

/** The storage breakdown as Markdown. */
function renderUse(use) {
  const b = use.bytes;
  const c = use.counts;
  const rows = [
    ['Latest handoffs', b.latest, plural(c.latest, 'file')],
    ['Earlier versions', b.versions, plural(c.versions, 'file')],
    ['Compressed versions', b.compressed, plural(c.compressed, 'file')],
    ['Archives', b.archives, `${plural(c.archivedBranches, 'branch')}, ${plural(c.archived, 'handoff')}`],
    ['Lineage graph', b.graph, ''],
    ['Decision logs', b.decisions, ''],
    ['Usage ledger', b.usage, ''],
    ['Other (indexes, plans, state)', b.other, ''],
  ];
  return [
    '# CarryContext storage',
    '',
    `The store holds **${mb(use.total)}** for ${plural(c.sessions, 'session')}; the limit is ${mb(use.limit)} (\`carrycontext.storage.maxMB\`).`,
    '',
    '| | Size | |',
    '|---|---:|---|',
    ...rows.map(([name, bytes, note]) => `| ${name} | ${mb(/** @type {number} */ (bytes))} | ${note} |`),
    `| **Store total** | **${mb(use.total)}** | |`,
    `| Backups (outside the store) | ${mb(b.backups)} | |`,
    '',
    '## The next cleanup',
    '',
    ...describeCleanup(use.next).map((l) => `- ${l}`),
    '',
    'A session\'s latest handoff, the graph, the decision logs and the usage ledger are never removed.',
    '',
  ].join('\n');
}

module.exports = {
  cleanup,
  afterSave,
  forgetHandoffs,
  storageUse,
  describeCleanup,
  renderUse,
  inventory,
  planTiers,
  planLimit,
  tryLock,
  dirSize,
  readHandoffText: pack.readHandoffText,
  isPacked: pack.isPacked,
  ARCHIVE_AFTER_DAYS,
};
