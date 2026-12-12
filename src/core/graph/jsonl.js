// @ts-check
// Storage engine "jsonl": the lineage graph as an append-only JSON Lines log, <store>/graph/graph.jsonl,
// plus a snapshot of the folded log, graph.snapshot.json, so loading stays fast as the log grows.
//
// Writing: one record per line, under 4 KB, appended (O_APPEND) while holding graph.jsonl.lock, so
// writes from the hook, the extension and the MCP server never split or lose each other, even while
// another process rotates the log. A batch (the first import) is folded in memory and appended at once.
//
// Reading: the snapshot, when it still belongs to this log, plus the lines after the point it
// covers. The result stays in memory, keyed on both files' size, modification time and inode; when
// only the log has grown, just the new lines are read. A line that isn't a valid record is skipped and
// counted, and a last line without its newline (a write in progress, or a crash) waits until it is
// whole, so loading never fails because of either. verify() reports them.
//
// Rotation: once 5,000 lines or 2 MB have been added since the last snapshot, the process that gets
// the lock writes a new snapshot and moves the part of the log it covers into a compressed segment,
// graph/segments/<n>.jsonl.gz. The live log then starts with a "base" line ({"v":2,"op":"base",…,
// "seg":n+1,"at":<bytes before it>}) and holds only the records after the snapshot. Segments are
// kept for audit: normal loading never reads them. verify({deep: true}) replays them, and so does
// loading when the snapshot is missing or damaged, since then they hold the only copy of the history.
//
// Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Model, check } = require('./model');
const { readText, readJson, ensureDir, withLock } = require('../util');

const LOG = 'graph.jsonl';
const SNAPSHOT = 'graph.snapshot.json';
const SEGMENTS = 'segments';
const SNAPSHOT_FORMAT = 'carrycontext-graph-snapshot/2';
/** T1's snapshots: read, never written. */
const OLD_SNAPSHOT_FORMAT = 'carrycontext-graph-snapshot/1';
/** A record's line, newline included, stays under this many bytes. */
const MAX_LINE_BYTES = 4096;
/** Bytes before its offset a snapshot (and the cache) remembers, to tell it still belongs to the log. */
const CHECK_BYTES = 64;
const MAX_LISTED = 100;
/** A lock older than this was left by a process that died (as in util.withLock). */
const STALE_LOCK_MS = 30000;

/**
 * @typedef {{size: number, mtimeMs: number, ino: number}} Stamp
 * @typedef {{seg: number, at: number, bytes: number}} Base   segments before the live log, the bytes they hold, and the base line's length
 * @typedef {Object} Cache
 * @property {Model} model
 * @property {number} offset       bytes of the live log folded in (always just after a newline)
 * @property {number} lines        lines of the live log folded in
 * @property {number} tailLines    lines folded in since the last snapshot
 * @property {number} tailBytes
 * @property {string} check        hex of the CHECK_BYTES bytes before `offset`
 * @property {boolean} partial     the log ends in a line without its newline
 * @property {boolean} fromSnapshot
 * @property {boolean} stale       loaded from an older format or rebuilt from segments: snapshot it soon
 * @property {{segments: number, damaged: {n: number, reason: string}[]} | null} recovered
 * @property {Base} base
 * @property {Stamp | null} log
 * @property {Stamp | null} snap
 */

/** @returns {Stamp | null} */
function stampOf(file) {
  try {
    const s = fs.statSync(file);
    return { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino };
  } catch {
    return null;
  }
}

const sameStamp = (a, b) => (!a && !b) || Boolean(a && b && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const NO_BASE = Object.freeze({ seg: 0, at: 0, bytes: 0 });

/** The line a rotated log starts with. Older CarryContext versions skip it as a newer format (v 2). */
const baseLine = (seg, at) => `${JSON.stringify({ v: 2, op: 'base', ts: new Date().toISOString(), seg, at })}\n`;

/** A parsed line that is a base line. */
const isBase = (r) => Boolean(r) && r.v === 2 && r.op === 'base' && Number.isInteger(r.seg) && r.seg >= 0 && Number.isInteger(r.at) && r.at >= 0;

/** Bytes `start` to `end` of a file (or an open fd), fewer if it is shorter. */
function readRange(fileOrFd, start, end) {
  const length = Math.max(0, end - start);
  const buf = Buffer.alloc(length);
  if (!length) return buf;
  const fd = typeof fileOrFd === 'number' ? fileOrFd : fs.openSync(fileOrFd, 'r');
  let n = 0;
  try {
    while (n < length) {
      const got = fs.readSync(fd, buf, n, length - n, start + n);
      if (!got) break;
      n += got;
    }
  } finally {
    if (typeof fileOrFd !== 'number') fs.closeSync(fd);
  }
  return buf.subarray(0, n);
}

/** Hex of the bytes of `file` just before `end` ('' at its start, null when it can't be read). */
function bytesBefore(file, end) {
  if (end <= 0) return '';
  try {
    const start = Math.max(0, end - CHECK_BYTES);
    const buf = readRange(file, start, end);
    return buf.length === end - start ? buf.toString('hex') : null;
  } catch {
    return null;
  }
}

/** The base line a log starts with, if any. @returns {Base} */
function baseOf(file) {
  let head;
  try {
    head = readRange(file, 0, 512);
  } catch {
    return NO_BASE;
  }
  const nl = head.indexOf(0x0a);
  if (nl < 0) return NO_BASE;
  try {
    const r = JSON.parse(head.toString('utf8', 0, nl));
    return isBase(r) ? { seg: r.seg, at: r.at, bytes: nl + 1 } : NO_BASE;
  } catch {
    return NO_BASE;
  }
}

/**
 * Write a file so that it is either whole or absent, even after a crash: a temporary file, flushed
 * to disk, then renamed. The folder is flushed too where the system allows it.
 */
function writeDurable(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!renameRetry(tmp, file)) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`Could not replace ${path.basename(file)}: it is in use.`);
  }
  syncDir(path.dirname(file));
}

function syncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // not possible on Windows; the rename is what matters
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Rename, retrying once: on Windows a file another process holds open can't be replaced. */
function renameRetry(from, to) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.renameSync(from, to);
      return true;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(/** @type {any} */ (e).code)) throw e;
      if (!attempt) sleepSync(50);
    }
  }
  return false;
}

/** Fold the lines of a buffer into a model; base lines are skipped. Returns how many lines it held. */
function foldLines(model, text, onLine) {
  const lines = text.split('\n');
  lines.pop(); // what follows the last newline
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      model.skip();
      onLine?.(i, 'not JSON (cut short or damaged)');
      return;
    }
    if (isBase(record)) return;
    if (model.apply(record) === 'invalid') onLine?.(i, 'not a valid record');
  });
  return lines.length;
}

/**
 * @param {string} dir  the graph's folder, <store>/graph
 * @param {{snapshotLines?: number, snapshotBytes?: number}} [opts]  when to snapshot and rotate
 */
function createJsonlEngine(dir, { snapshotLines = 5000, snapshotBytes = 2 * 1024 * 1024 } = {}) {
  const logFile = path.join(dir, LOG);
  const snapshotFile = path.join(dir, SNAPSHOT);
  const segmentDir = path.join(dir, SEGMENTS);
  const lockPath = `${logFile}.lock`;
  const segmentFile = (n) => path.join(segmentDir, `${n}.jsonl.gz`);
  /** @type {Cache | null} */
  let cache = null;
  /** How deep this process is inside the lock (it may be taken again by the holder). */
  let held = 0;
  /** Lines appended during a batch, written when it ends. @type {string[] | null} */
  let batched = null;

  // ── the lock ─────────────────────────────────────────────────────────────────────────────────

  /** Run fn holding the log's lock, waiting for it (util.withLock). The holder may take it again. */
  function locked(fn) {
    if (held) return fn();
    return withLock(logFile, () => {
      held++;
      try {
        return fn();
      } finally {
        held--;
      }
    });
  }

  /** Run fn holding the lock if it is free now; undefined when another process has it. */
  function ifFree(fn) {
    if (held) return fn();
    ensureDir(dir);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.closeSync(fs.openSync(lockPath, 'wx'));
      } catch (e) {
        if (/** @type {any} */ (e).code !== 'EEXIST') throw e;
        const age = Date.now() - (stampOf(lockPath)?.mtimeMs ?? Date.now());
        if (age > STALE_LOCK_MS && !attempt) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
        return undefined;
      }
      held++;
      try {
        return fn();
      } finally {
        held--;
        fs.rmSync(lockPath, { force: true });
      }
    }
    return undefined;
  }

  // ── reading ──────────────────────────────────────────────────────────────────────────────────

  /** Fold in the whole lines of the log after `c.offset`. */
  function readTail(c, log) {
    if (log.size - c.offset <= 0) return;
    const buf = readRange(logFile, c.offset, log.size);
    const n = buf.length;
    const end = n ? buf.lastIndexOf(0x0a, n - 1) : -1;
    c.partial = end + 1 < n;
    if (end < 0) return;
    const count = foldLines(c.model, buf.toString('utf8', 0, end + 1));
    c.offset += end + 1;
    c.lines += count;
    c.tailLines += count;
    c.tailBytes += end + 1;
    c.check = end + 1 >= CHECK_BYTES ? buf.subarray(end + 1 - CHECK_BYTES, end + 1).toString('hex') : bytesBefore(logFile, c.offset) || '';
  }

  /** The snapshot, when it is one this version can use. */
  function readSnapshot() {
    const s = readJson(snapshotFile, null);
    const ok = s && (s.format === SNAPSHOT_FORMAT || s.format === OLD_SNAPSHOT_FORMAT) && Number.isInteger(s.offset) && s.offset >= 0 && Number.isInteger(s.lines) && typeof s.check === 'string' && s.state;
    return ok ? s : null;
  }

  const baseOfSnapshot = (s) => (s.format === SNAPSHOT_FORMAT && s.base ? s.base : NO_BASE);

  /** Whether a snapshot covers the start of the live log as it is now (the same base, the same bytes before its offset). */
  function fitsLog(s, log, base = baseOf(logFile)) {
    if (!s || !log || log.size < s.offset || bytesBefore(logFile, s.offset) !== s.check) return false;
    const b = baseOfSnapshot(s);
    return b.seg === base.seg && b.at === base.at;
  }

  /**
   * Replay segments 0 to count-1 into a model, checking that each one starts where the one before
   * it ended. Used by verify({deep}) and to rebuild the graph when the snapshot is lost.
   */
  function replaySegments(model, count, onLine) {
    /** @type {{n: number, reason: string}[]} */
    const damaged = [];
    const list = [];
    /** Where the next segment should start; unknown after a damaged or missing one. @type {number | undefined} */
    let at = 0;
    for (let n = 0; n < count; n++) {
      const file = segmentFile(n);
      let text;
      let packed = 0;
      try {
        const gz = fs.readFileSync(file);
        packed = gz.length;
        text = zlib.gunzipSync(gz);
      } catch (e) {
        damaged.push({ n, reason: /** @type {any} */ (e).code === 'ENOENT' ? 'missing' : `can't be read: ${/** @type {any} */ (e).message}` });
        at = undefined;
        continue;
      }
      const nl = text.indexOf(0x0a);
      const head = nl > 0 ? text.toString('utf8', 0, nl) : '';
      let starts = 0;
      try {
        const r = JSON.parse(head);
        if (isBase(r)) starts = r.at;
      } catch {
        // the first segment has no base line
      }
      if (n > 0 && starts === 0) damaged.push({ n, reason: 'has no base line' });
      else if (at !== undefined && starts !== at) damaged.push({ n, reason: `starts at byte ${starts}, but the segments before it end at ${at}` });
      const records = model.counts.records;
      const lines = foldLines(model, text.toString('utf8'), onLine && ((i, reason) => onLine(n, i, reason)));
      list.push({ n, bytes: packed, rawBytes: text.length, lines, records: model.counts.records - records });
      at = starts + text.length;
    }
    return { list, damaged, end: at ?? -1 };
  }

  /** @returns {Cache} */
  function load(log, snap) {
    const base = log ? baseOf(logFile) : NO_BASE;
    /** @type {Cache} */
    const c = { model: new Model(), offset: 0, lines: 0, tailLines: 0, tailBytes: 0, check: '', partial: false, fromSnapshot: false, stale: false, recovered: null, base, log, snap };
    const s = snap && log ? readSnapshot() : null;
    if (s && fitsLog(s, log, base)) {
      try {
        c.model = Model.fromJSON(s.state);
        Object.assign(c, { offset: s.offset, lines: s.lines, check: s.check, fromSnapshot: true, stale: s.format !== SNAPSHOT_FORMAT });
      } catch {
        c.model = new Model(); // a damaged snapshot: replay the log instead
      }
    }
    if (!c.fromSnapshot && base.seg > 0) {
      // The history before the live log is only in the segments now.
      const { damaged } = replaySegments(c.model, base.seg);
      c.recovered = { segments: base.seg, damaged };
      c.stale = true;
    }
    if (log) readTail(c, log);
    return c;
  }

  /** The graph as the files hold it now. */
  function read() {
    if (batched && cache) return cache.model;
    const log = stampOf(logFile);
    const snap = stampOf(snapshotFile);
    const same = cache && sameStamp(log, cache.log) && sameStamp(snap, cache.snap);
    const grew = !same && cache && log && cache.log && sameStamp(snap, cache.snap) && log.ino === cache.log.ino && log.size >= cache.offset && bytesBefore(logFile, cache.offset) === cache.check;
    if (same) {
      // nothing changed on disk
    } else if (cache && grew) {
      readTail(cache, log);
      cache.log = log;
    } else {
      // Another process may be between writing the snapshot and replacing the log: wait for it.
      const s = log && snap && fs.existsSync(lockPath) && !held ? readSnapshot() : null;
      if (s && !fitsLog(s, log)) waitForLock();
      cache = load(stampOf(logFile), stampOf(snapshotFile));
    }
    if (!cache) return new Model();
    // snapshotLines: Infinity is a reader that never writes (tests, diagnostics).
    if ((cache.stale && Number.isFinite(snapshotLines)) || cache.tailLines >= snapshotLines || cache.tailBytes >= snapshotBytes) {
      try {
        ifFree(rotate);
      } catch {
        // only a cache and an optimisation: the next read tries again
      }
    }
    return cache.model;
  }

  function waitForLock() {
    const deadline = Date.now() + 2000;
    while (fs.existsSync(lockPath) && Date.now() < deadline) sleepSync(10);
  }

  // ── writing ──────────────────────────────────────────────────────────────────────────────────

  /** Whether the log ends with a newline (or is empty or missing). */
  function endsWithNewline() {
    let fd;
    try {
      fd = fs.openSync(logFile, 'r');
      const { size } = fs.fstatSync(fd);
      if (!size) return true;
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      return b[0] === 0x0a;
    } catch {
      return true;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function lineOf(record) {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes >= MAX_LINE_BYTES) throw new Error(`A lineage record must stay under ${MAX_LINE_BYTES} bytes; this one has ${bytes}.`);
    return line;
  }

  /** Append one record as one line (during a batch: fold it now, write it when the batch ends). */
  function append(record) {
    const line = lineOf(record);
    if (batched && cache) {
      batched.push(line);
      cache.model.apply(record);
      return;
    }
    locked(() => {
      ensureDir(dir);
      // A line cut short by a crash must not swallow this one: it becomes a line of its own, skipped as invalid.
      fs.appendFileSync(logFile, endsWithNewline() ? line : `\n${line}`, { mode: 0o600 });
    });
  }

  /**
   * Run fn with appends folded in memory and written in one go at the end, all under the lock: for
   * an import of thousands of records. What fn appended before it threw is still written.
   */
  function batch(fn) {
    if (batched) return fn();
    return locked(() => {
      read();
      if (!cache) cache = load(stampOf(logFile), stampOf(snapshotFile));
      batched = [];
      try {
        return fn();
      } finally {
        const lines = batched;
        batched = null;
        if (lines.length) flush(lines);
      }
    });
  }

  function flush(lines) {
    ensureDir(dir);
    const c = /** @type {Cache} */ (cache);
    const before = stampOf(logFile);
    const inStep = Boolean(before && c.log && before.ino === c.log.ino && before.size === c.offset && !c.partial) || (!before && !c.log && c.offset === 0);
    const data = Buffer.from((endsWithNewline() ? '' : '\n') + lines.join(''));
    fs.appendFileSync(logFile, data, { mode: 0o600 });
    if (!inStep) {
      cache = null; // someone else wrote too: read everything again
      return;
    }
    c.offset += data.length;
    c.lines += lines.length;
    c.tailLines += lines.length;
    c.tailBytes += data.length;
    c.check = data.length >= CHECK_BYTES ? data.subarray(data.length - CHECK_BYTES).toString('hex') : bytesBefore(logFile, c.offset) || '';
    c.log = stampOf(logFile);
  }

  /** Write the snapshot of `c` as the live log is now, and leave out of memory what it leaves out. */
  function writeSnapshot(c, { offset = c.offset, lines = c.lines, check = c.check, base = c.base } = {}) {
    const state = c.model.toJSON();
    writeDurable(snapshotFile, JSON.stringify({ format: SNAPSHOT_FORMAT, at: new Date().toISOString(), offset, lines, check, base: { seg: base.seg, at: base.at }, state }));
    c.model.compact();
    c.snap = stampOf(snapshotFile);
    c.tailLines = 0;
    c.tailBytes = 0;
    c.stale = false;
  }

  /**
   * Snapshot the graph and move the part of the log the snapshot covers into the next segment.
   * Called holding the lock. Order, so that a crash at any point loses no record: the segment is
   * written whole (temporary file, flushed, renamed); then the snapshot of the log as it will be;
   * then the new live log (its base line and the records after the snapshot) replaces the old one.
   * Until that last step, the old log and its segments still hold everything.
   * @returns {{written: boolean, rotated: boolean, segment?: number, lines: number, bytes: number}}
   */
  function rotate() {
    const log = stampOf(logFile);
    if (!log) return { written: false, rotated: false, lines: 0, bytes: 0 };
    if (!cache || !sameStamp(log, cache.log) || !sameStamp(stampOf(snapshotFile), cache.snap)) {
      const grew = cache && cache.log && log.ino === cache.log.ino && log.size >= cache.offset && bytesBefore(logFile, cache.offset) === cache.check && sameStamp(stampOf(snapshotFile), cache.snap);
      if (cache && grew) {
        readTail(cache, log);
        cache.log = log;
      } else cache = load(log, stampOf(snapshotFile));
    }
    const c = cache;
    const cut = c.offset;
    const folded = { lines: c.lines, bytes: c.offset };
    if (cut <= c.base.bytes) {
      writeSnapshot(c);
      return { written: true, rotated: false, ...folded };
    }
    writeDurable(segmentFile(c.base.seg), zlib.gzipSync(readRange(logFile, 0, cut)));
    const next = { seg: c.base.seg + 1, at: c.base.at + cut };
    const head = Buffer.from(baseLine(next.seg, next.at));
    const fd = fs.openSync(logFile, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const tmp = `${logFile}.${process.pid}.tmp`;
      const wfd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeSync(wfd, head);
        fs.writeSync(wfd, readRange(fd, cut, size));
        fs.fsyncSync(wfd);
      } finally {
        fs.closeSync(wfd);
      }
      writeSnapshot(c, { offset: head.length, lines: 1, check: head.subarray(Math.max(0, head.length - CHECK_BYTES)).toString('hex'), base: { ...next, bytes: head.length } });
      if (!renameRetry(tmp, logFile)) {
        // Windows, the log held open elsewhere: keep it as it is, with a snapshot that fits it.
        fs.rmSync(tmp, { force: true });
        writeSnapshot(c);
        return { written: true, rotated: false, ...folded };
      }
      syncDir(dir);
      // Older CarryContext versions append without the lock: whatever reached the old file since is carried over.
      const late = readRange(fd, size, fs.fstatSync(fd).size);
      if (late.length) fs.appendFileSync(logFile, late);
    } finally {
      fs.closeSync(fd);
    }
    Object.assign(c, { base: { ...next, bytes: head.length }, offset: head.length, lines: 1, check: head.subarray(Math.max(0, head.length - CHECK_BYTES)).toString('hex'), partial: false, tailLines: 0, tailBytes: 0 });
    const now = /** @type {Stamp} */ (stampOf(logFile));
    readTail(c, now);
    c.tailLines = 0;
    c.tailBytes = 0;
    c.log = now;
    c.snap = stampOf(snapshotFile);
    return { written: true, rotated: true, segment: next.seg - 1, ...folded };
  }

  /** Fold everything in the log into the snapshot now, and rotate the log (waits for the lock). */
  function snapshot() {
    if (!fs.existsSync(logFile)) return { written: false, rotated: false, lines: 0, bytes: 0 };
    return locked(rotate);
  }

  // ── checking ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Replay the log and report what loading skips or can't trust: lines that aren't valid records (by
   * line number), records from a newer format, a last line still without its newline, edges to nodes
   * that don't exist, conflicting records, and whether the snapshot matches the log.
   *
   * Once the log has been rotated, its history is in the segments: a plain verify starts from the
   * snapshot (and can't compare it with anything); verify({deep: true}) replays every segment, checks
   * that each starts where the one before it ended and the live log where the last one ended, and
   * compares the snapshot with that full replay.
   * @param {{deep?: boolean}} [opts]
   */
  function verify({ deep = false } = {}) {
    const base = baseOf(logFile);
    const lines = (readText(logFile) || '').split('\n');
    const partialTail = Boolean(lines.pop()); // the text after the last newline
    const snap = readSnapshot();
    const fits = fitsLog(snap, stampOf(logFile), base);
    const snapshot = { present: fs.existsSync(snapshotFile), usable: fits, matches: /** @type {boolean | undefined} */ (undefined), lines: snap?.lines };
    /** @type {{line: number, reason: string, segment?: number}[]} */
    const corrupt = [];
    let corruptCount = 0;
    const note = (entry) => {
      if (++corruptCount <= MAX_LISTED) corrupt.push(entry);
    };
    let model = new Model();
    let segments = null;
    const history = base.seg > 0;
    if (history && deep) {
      const done = replaySegments(model, base.seg, (n, i, reason) => note({ segment: n, line: i + 1, reason }));
      const gaps = [...done.damaged];
      if (!done.damaged.length && done.end !== base.at) gaps.push({ n: base.seg, reason: `the live log starts at byte ${base.at}, but the segments end at ${done.end}` });
      segments = { count: base.seg, list: done.list, damaged: done.damaged, gaps, stray: strays(base.seg) };
    } else if (history && fits) {
      try {
        model = Model.fromJSON(snap.state);
      } catch {
        // unusable after all: counted from the live log alone
      }
    } else if (deep) {
      segments = { count: 0, list: [], damaged: [], gaps: [], stray: strays(0) };
    }
    const comparable = !history || deep;
    const normal = (state) => JSON.stringify(Model.fromJSON(state).toJSON());
    const compare = () => {
      if (!comparable || !fits) return;
      try {
        snapshot.matches = normal(snap.state) === JSON.stringify(model.toJSON());
      } catch {
        snapshot.matches = false;
      }
    };
    const startAt = history && !deep && fits ? snap.lines : 0;
    let nonEmpty = 0;
    if (snap?.lines === 0) compare();
    lines.forEach((line, i) => {
      if (line.trim()) {
        nonEmpty++;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          if (i >= startAt) model.skip();
          note({ line: i + 1, reason: 'not JSON (cut short or damaged)' });
          record = undefined;
        }
        if (record !== undefined && !isBase(record)) {
          if (i >= startAt) {
            if (model.apply(record) === 'invalid') note({ line: i + 1, reason: 'not a valid record' });
          } else if (check(record) === 'invalid') note({ line: i + 1, reason: 'not a valid record' });
        }
      }
      if (snap && i + 1 === snap.lines) compare();
    });
    const health = model.health();
    // Without the segments, edges to nodes recorded before the live log can't be told from dangling ones.
    const dangling = history && !deep && !fits ? [] : health.dangling;
    const segmentsOk = !segments || (!segments.damaged.length && !segments.gaps.length);
    return {
      ok: !corruptCount && !model.conflicts.length && !dangling.length && snapshot.matches !== false && segmentsOk && (!history || deep || fits),
      lines: nonEmpty,
      records: model.counts.records,
      corrupt,
      corruptCount,
      unsupported: model.counts.unsupported,
      partialTail,
      conflicts: model.conflicts.slice(0, MAX_LISTED),
      dangling: dangling.slice(0, MAX_LISTED),
      nodes: health.nodes,
      edges: health.edges,
      hidden: health.hidden,
      tombstoned: health.tombstoned,
      snapshot,
      rotated: { segments: base.seg, from: base.at },
      ...(segments ? { segments } : {}),
    };
  }

  /** Segment files beyond the ones the live log follows: left by a rotation that was interrupted. */
  function strays(count) {
    try {
      return fs
        .readdirSync(segmentDir)
        .map((f) => f.match(/^(\d+)\.jsonl\.gz$/))
        .filter((m) => m && Number(m[1]) >= count)
        .map((m) => Number(/** @type {string[]} */ (m)[1]))
        .sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  /** Every record ever written, folded in order: the segments and then the live log, as verify({deep}) reads them. */
  function replayAll() {
    const model = new Model();
    const base = baseOf(logFile);
    if (base.seg > 0) replaySegments(model, base.seg);
    const text = readText(logFile) || '';
    foldLines(model, text.slice(0, text.lastIndexOf('\n') + 1));
    return model;
  }

  return {
    name: 'jsonl',
    dir,
    logFile,
    snapshotFile,
    segmentDir,
    /** The file to lock for one-time work on this graph, like its first backfill. */
    lockFile: logFile,
    read,
    append,
    batch,
    locked,
    snapshot,
    verify,
    replayAll,
    /** Whether this graph was ever created. */
    exists: () => fs.existsSync(logFile) || fs.existsSync(snapshotFile),
    /** Create it empty, so a backfill that found nothing isn't run again. */
    create() {
      ensureDir(dir);
      if (!fs.existsSync(logFile)) fs.appendFileSync(logFile, '', { mode: 0o600 });
    },
    /** Where the last read came from, for tests and diagnostics. */
    info: () =>
      cache
        ? { fromSnapshot: cache.fromSnapshot, offset: cache.offset, lines: cache.lines, tailLines: cache.tailLines, partial: cache.partial, segments: cache.base.seg, recovered: cache.recovered }
        : null,
  };
}

module.exports = { createJsonlEngine, LOG, SNAPSHOT, SEGMENTS, SNAPSHOT_FORMAT, OLD_SNAPSHOT_FORMAT, MAX_LINE_BYTES };
