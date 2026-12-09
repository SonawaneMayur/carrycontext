// @ts-check
// Storage engine "jsonl": the lineage graph as an append-only JSON Lines log, <store>/graph/graph.jsonl,
// plus a snapshot of the folded log, graph.snapshot.json, so loading stays fast as the log grows.
//
// Writing: one record per fs.appendFileSync call, as one line under 4 KB. The log is opened for
// appending (O_APPEND), so lines written at the same time by the hook, the extension and the MCP
// server never split each other. Lines are never changed or removed.
//
// Reading: the snapshot, when it still belongs to this log, plus the lines after the point it
// covers. The result stays in memory, keyed on both files' size and modification time; when only
// the log has grown, just the new lines are read. A line that isn't a valid record is skipped and
// counted, and a last line without its newline (a write in progress, or a crash) waits until it is
// whole, so loading never fails because of either. verify() reports them.
//
// The snapshot is only a cache: when it is missing, damaged or from another log, the whole log is
// replayed. It is rewritten once 5,000 lines or 2 MB have been added since the last one.
//
// Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const { Model } = require('./model');
const { writeFile, readText, readJson, ensureDir } = require('../util');

const LOG = 'graph.jsonl';
const SNAPSHOT = 'graph.snapshot.json';
const SNAPSHOT_FORMAT = 'carrycontext-graph-snapshot/1';
/** A record's line, newline included, stays under this many bytes. */
const MAX_LINE_BYTES = 4096;
/** Bytes before its offset a snapshot (and the cache) remembers, to tell it still belongs to the log. */
const CHECK_BYTES = 64;
const MAX_LISTED = 100;

/**
 * @typedef {{size: number, mtimeMs: number, ino: number}} Stamp
 * @typedef {Object} Cache
 * @property {Model} model
 * @property {number} offset       bytes of the log folded in (always just after a newline)
 * @property {number} lines        lines of the log folded in
 * @property {number} tailLines    lines folded in since the last snapshot
 * @property {number} tailBytes
 * @property {string} check        hex of the CHECK_BYTES bytes before `offset`
 * @property {boolean} partial     the log ends in a line without its newline
 * @property {boolean} fromSnapshot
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

/** Hex of the bytes of `file` just before `end` ('' at its start, null when it can't be read). */
function bytesBefore(file, end) {
  if (end <= 0) return '';
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const start = Math.max(0, end - CHECK_BYTES);
    const buf = Buffer.alloc(end - start);
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    return n === buf.length ? buf.toString('hex') : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * @param {string} dir  the graph's folder, <store>/graph
 * @param {{snapshotLines?: number, snapshotBytes?: number}} [opts]  when to rewrite the snapshot
 */
function createJsonlEngine(dir, { snapshotLines = 5000, snapshotBytes = 2 * 1024 * 1024 } = {}) {
  const logFile = path.join(dir, LOG);
  const snapshotFile = path.join(dir, SNAPSHOT);
  /** @type {Cache | null} */
  let cache = null;

  /** Fold in the whole lines of the log after `c.offset`. */
  function readTail(c, log) {
    const length = log.size - c.offset;
    if (length <= 0) return;
    const buf = Buffer.alloc(length);
    let n = 0;
    const fd = fs.openSync(logFile, 'r');
    try {
      while (n < length) {
        const got = fs.readSync(fd, buf, n, length - n, c.offset + n);
        if (!got) break;
        n += got;
      }
    } finally {
      fs.closeSync(fd);
    }
    const end = n ? buf.lastIndexOf(0x0a, n - 1) : -1;
    c.partial = end + 1 < n;
    if (end < 0) return;
    const lines = buf.toString('utf8', 0, end + 1).split('\n');
    lines.pop(); // what follows the last newline
    for (const line of lines) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        c.model.skip();
        continue;
      }
      c.model.apply(record);
    }
    c.offset += end + 1;
    c.lines += lines.length;
    c.tailLines += lines.length;
    c.tailBytes += end + 1;
    c.check = end + 1 >= CHECK_BYTES ? buf.subarray(end + 1 - CHECK_BYTES, end + 1).toString('hex') : bytesBefore(logFile, c.offset) || '';
  }

  /** The snapshot, when it is one this version can use. */
  function readSnapshot() {
    const s = readJson(snapshotFile, null);
    const ok = s && s.format === SNAPSHOT_FORMAT && Number.isInteger(s.offset) && s.offset >= 0 && Number.isInteger(s.lines) && typeof s.check === 'string' && s.state;
    return ok ? s : null;
  }

  /** Whether a snapshot covers the start of the log as it is now. */
  const fitsLog = (s, log) => Boolean(s && log && log.size >= s.offset && bytesBefore(logFile, s.offset) === s.check);

  /** @returns {Cache} */
  function load(log, snap) {
    /** @type {Cache} */
    const c = { model: new Model(), offset: 0, lines: 0, tailLines: 0, tailBytes: 0, check: '', partial: false, fromSnapshot: false, log, snap };
    const s = snap && log ? readSnapshot() : null;
    if (s && fitsLog(s, log)) {
      try {
        c.model = Model.fromJSON(s.state);
        Object.assign(c, { offset: s.offset, lines: s.lines, check: s.check, fromSnapshot: true });
      } catch {
        c.model = new Model(); // a damaged snapshot: replay the log instead
      }
    }
    if (log) readTail(c, log);
    return c;
  }

  function writeSnapshot(c) {
    writeFile(snapshotFile, JSON.stringify({ format: SNAPSHOT_FORMAT, at: new Date().toISOString(), offset: c.offset, lines: c.lines, check: c.check, state: c.model.toJSON() }));
    c.snap = stampOf(snapshotFile);
    c.tailLines = 0;
    c.tailBytes = 0;
  }

  /** The graph as the files hold it now. */
  function read() {
    const log = stampOf(logFile);
    const snap = stampOf(snapshotFile);
    if (cache && sameStamp(log, cache.log) && sameStamp(snap, cache.snap)) return cache.model;
    const grew = cache && log && cache.log && sameStamp(snap, cache.snap) && log.ino === cache.log.ino && log.size >= cache.offset && bytesBefore(logFile, cache.offset) === cache.check;
    if (cache && grew) {
      readTail(cache, log);
      cache.log = log;
    } else {
      cache = load(log, snap);
    }
    if (cache.tailLines >= snapshotLines || cache.tailBytes >= snapshotBytes) {
      try {
        writeSnapshot(cache);
      } catch {
        // only a cache: the next read tries again
      }
    }
    return cache.model;
  }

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

  /** Append one record as one line. */
  function append(record) {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes >= MAX_LINE_BYTES) throw new Error(`A lineage record must stay under ${MAX_LINE_BYTES} bytes; this one has ${bytes}.`);
    ensureDir(dir);
    // A line cut short by a crash must not swallow this one: it becomes a line of its own, skipped as invalid.
    fs.appendFileSync(logFile, endsWithNewline() ? line : `\n${line}`, { mode: 0o600 });
  }

  /** Fold everything in the log into the snapshot now. */
  function snapshot() {
    read();
    if (!cache?.log) return { written: false, lines: 0, bytes: 0 };
    writeSnapshot(cache);
    return { written: true, lines: cache.lines, bytes: cache.offset };
  }

  /**
   * Replay the whole log and report what loading skips or can't trust: lines that aren't valid
   * records (by line number), records from a newer format, a last line still without its newline,
   * edges to nodes that don't exist, conflicting records, and whether the snapshot matches the log.
   */
  function verify() {
    const lines = (readText(logFile) || '').split('\n');
    const partialTail = Boolean(lines.pop()); // the text after the last newline
    const model = new Model();
    const snap = readSnapshot();
    const snapshot = { present: fs.existsSync(snapshotFile), usable: false, matches: /** @type {boolean | undefined} */ (undefined), lines: snap?.lines };
    // A snapshot that doesn't fit the log is ignored when loading, so only one that fits is compared.
    const compare = () => {
      snapshot.usable = fitsLog(snap, stampOf(logFile));
      if (snapshot.usable) snapshot.matches = JSON.stringify(model.toJSON()) === JSON.stringify(snap.state);
    };
    /** @type {{line: number, reason: string}[]} */
    const corrupt = [];
    let corruptCount = 0;
    let nonEmpty = 0;
    if (snap?.lines === 0) compare();
    lines.forEach((line, i) => {
      if (line.trim()) {
        nonEmpty++;
        let reason = '';
        try {
          if (model.apply(JSON.parse(line)) === 'invalid') reason = 'not a valid record';
        } catch {
          model.skip();
          reason = 'not JSON (cut short or damaged)';
        }
        if (reason && ++corruptCount <= MAX_LISTED) corrupt.push({ line: i + 1, reason });
      }
      if (snap && i + 1 === snap.lines) compare();
    });
    const health = model.health();
    return {
      ok: !corruptCount && !model.conflicts.length && !health.dangling.length && snapshot.matches !== false,
      lines: nonEmpty,
      records: model.counts.records,
      corrupt,
      corruptCount,
      unsupported: model.counts.unsupported,
      partialTail,
      conflicts: model.conflicts.slice(0, MAX_LISTED),
      dangling: health.dangling.slice(0, MAX_LISTED),
      nodes: health.nodes,
      edges: health.edges,
      hidden: health.hidden,
      tombstoned: health.tombstoned,
      snapshot,
    };
  }

  return {
    name: 'jsonl',
    dir,
    logFile,
    snapshotFile,
    /** The file to lock for one-time work on this graph, like its first backfill. */
    lockFile: logFile,
    read,
    append,
    snapshot,
    verify,
    /** Whether this graph was ever created. */
    exists: () => fs.existsSync(logFile) || fs.existsSync(snapshotFile),
    /** Create it empty, so a backfill that found nothing isn't run again. */
    create() {
      ensureDir(dir);
      if (!fs.existsSync(logFile)) fs.appendFileSync(logFile, '', { mode: 0o600 });
    },
    /** Where the last read came from, for tests and diagnostics. */
    info: () => (cache ? { fromSnapshot: cache.fromSnapshot, offset: cache.offset, lines: cache.lines, tailLines: cache.tailLines, partial: cache.partial } : null),
  };
}

module.exports = { createJsonlEngine, LOG, SNAPSHOT, SNAPSHOT_FORMAT, MAX_LINE_BYTES };
