// @ts-check
// How a saved handoff is stored once it is no longer a plain .md file, and how to read it back.
// This is the format layer under storage.js (which decides *when* a handoff changes form); it has
// no policy, and imports nothing from catalog.js, which reads through it.
//
// A handoff is in one of three forms:
//
//   handoffs/<branch>/<name>.md          plain: the session's latest, and recent earlier versions
//   handoffs/<branch>/<name>.md.gz       compressed: the same bytes, gzip, with the same modification time
//   handoffs/_archive/<branch>.jsonl.gz  archived: every handoff of a finished branch, one JSON line each:
//                                        {file, at, meta, text}; plus <branch>.index.json.gz, the same
//                                        lines without `text`, so listing a branch never unpacks it
//
// An archived handoff is addressed as "<archive path>#<name>.md", a path that isn't a real file;
// readHandoffText() is the one way to read a handoff in any form.
//
// Every write is a temporary file renamed over the target, so a crash leaves the old file or the new
// one, never half of either. Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { ensureDir } = require('./util');

const GZ = '.md.gz';
const ARCHIVE_DIR = '_archive';
const ARCHIVE_EXT = '.jsonl.gz';
const INDEX_EXT = '.index.json.gz';
const SEP = '#';
const INDEX_FORMAT = 'carrycontext-archive-index/1';
/** Archives kept decoded in memory, so reading each handoff of one archive unpacks it once. */
const KEEP_DECODED = 3;

/**
 * @typedef {import('./catalog').Meta} Meta
 * @typedef {{file: string, at: number, meta: Meta}} ArchiveEntry   one archived handoff, without its text
 * @typedef {ArchiveEntry & {text: string}} ArchiveRecord
 * @typedef {{slug: string, archive: string, entries: ArchiveEntry[]}} ArchiveListing
 */

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A branch folder name that is safe to turn into a file name. */
const safeSlug = (slug) => /^[A-Za-z0-9._-]+$/.test(slug) && slug !== '.' && slug !== '..';

const archiveDir = (handoffsDir) => path.join(handoffsDir, ARCHIVE_DIR);
const archivePath = (handoffsDir, slug) => path.join(archiveDir(handoffsDir), `${slug}${ARCHIVE_EXT}`);
const indexPath = (archive) => `${archive.slice(0, -ARCHIVE_EXT.length)}${INDEX_EXT}`;

/** The archive and handoff name in an archived handoff's address, or null for any other path. */
function splitArchived(file) {
  const i = file.lastIndexOf(`${ARCHIVE_EXT}${SEP}`);
  return i < 0 ? null : { archive: file.slice(0, i + ARCHIVE_EXT.length), name: file.slice(i + ARCHIVE_EXT.length + 1) };
}

/** Whether `file` is a compressed or archived handoff rather than a plain .md file. */
const isPacked = (file) => typeof file === 'string' && (file.endsWith(GZ) || splitArchived(file) !== null);

/** The handoff's name as it was saved: "<name>.md", whatever form it is in now. */
function logicalName(file) {
  const archived = splitArchived(file);
  if (archived) return archived.name;
  const base = path.basename(file);
  return base.endsWith(GZ) ? base.slice(0, -3) : base;
}

/** "size:mtime" of a file, or '' when it is missing. */
function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return '';
  }
}

/**
 * Write a file as a whole or not at all, optionally giving it a modification time. Windows can
 * refuse to replace a file that something has open, so a failed rename is tried once more.
 * @param {string} file
 * @param {string | Buffer} data
 * @param {number} [mtimeMs]
 */
function replaceFile(file, data, mtimeMs) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    if (mtimeMs !== undefined) fs.utimesSync(tmp, mtimeMs / 1000, mtimeMs / 1000);
    try {
      fs.renameSync(tmp, file);
    } catch {
      sleepSync(50);
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// ---- compressed versions ----------------------------------------------------------------------

/**
 * Compress a plain handoff to <file>.gz, with the same modification time, and remove the original
 * once the copy is checked to unpack to the same bytes. Nothing changes if the file changed while
 * it was being compressed.
 * @param {string} file  a .md file
 * @returns {{gz: string, before: number, after: number} | null}  null when it changed meanwhile
 */
function compressHandoff(file) {
  const gz = `${file}.gz`;
  const before = fs.statSync(file);
  const bytes = fs.readFileSync(file);
  const packed = zlib.gzipSync(bytes, { level: 9 });
  replaceFile(gz, packed, before.mtimeMs);
  const now = fs.statSync(file);
  if (now.mtimeMs !== before.mtimeMs || now.size !== before.size || !zlib.gunzipSync(fs.readFileSync(gz)).equals(bytes)) {
    fs.rmSync(gz, { force: true });
    return null;
  }
  fs.rmSync(file);
  return { gz, before: before.size, after: packed.length };
}

// ---- archives ---------------------------------------------------------------------------------

/** @type {Map<string, {stamp: string, records: Map<string, ArchiveRecord>}>} */
const decoded = new Map();
/** @type {Map<string, {stamp: string, entries: ArchiveEntry[]}>} */
const indexed = new Map();

/**
 * Every handoff in an archive, by name, unpacked. Lines that don't parse are skipped.
 * @param {string} archive
 * @returns {Map<string, ArchiveRecord> | null}  null when the archive can't be read
 */
function archiveRecords(archive) {
  const stamp = stampOf(archive);
  if (!stamp) return null;
  const hit = decoded.get(archive);
  if (hit && hit.stamp === stamp) return hit.records;
  /** @type {Map<string, ArchiveRecord>} */
  const records = new Map();
  try {
    for (const line of zlib.gunzipSync(fs.readFileSync(archive)).toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (typeof r?.file === 'string' && typeof r.text === 'string' && Number.isFinite(r.at)) records.set(r.file, r);
      } catch {
        // a damaged line costs that handoff, not the archive
      }
    }
  } catch {
    return null;
  }
  decoded.delete(archive);
  decoded.set(archive, { stamp, records });
  while (decoded.size > KEEP_DECODED) decoded.delete(/** @type {string} */ (decoded.keys().next().value));
  return records;
}

/** Write an archive and its index. The index records which archive it describes, by size and time. */
function saveArchive(archive, records) {
  const list = [...records.values()].sort((a, b) => a.at - b.at || (a.file < b.file ? -1 : 1));
  replaceFile(archive, zlib.gzipSync(list.map((r) => JSON.stringify({ file: r.file, at: r.at, meta: r.meta, text: r.text })).join('\n') + '\n', { level: 9 }));
  writeIndex(archive, list);
  decoded.delete(archive);
}

function writeIndex(archive, list) {
  const entries = list.map(({ file, at, meta }) => ({ file, at, meta }));
  replaceFile(indexPath(archive), zlib.gzipSync(JSON.stringify({ format: INDEX_FORMAT, archive: stampOf(archive), entries }), { level: 9 }));
  indexed.delete(archive);
}

/**
 * What an archive holds, without its text. From the index when it still describes this archive;
 * otherwise rebuilt from the archive (and written back).
 * @param {string} archive
 * @returns {ArchiveEntry[] | null}
 */
function archiveEntries(archive) {
  const stamp = stampOf(archive);
  if (!stamp) return null;
  const hit = indexed.get(archive);
  if (hit && hit.stamp === stamp) return hit.entries;
  let entries = null;
  try {
    const idx = JSON.parse(zlib.gunzipSync(fs.readFileSync(indexPath(archive))).toString('utf8'));
    if (idx?.format === INDEX_FORMAT && idx.archive === stamp && Array.isArray(idx.entries)) entries = idx.entries;
  } catch {
    // missing or damaged: rebuilt below
  }
  if (!entries) {
    const records = archiveRecords(archive);
    if (!records) return null;
    const list = [...records.values()];
    try {
      writeIndex(archive, list);
    } catch {
      // only a cache: the next read rebuilds it
    }
    entries = list.map(({ file, at, meta }) => ({ file, at, meta }));
  }
  indexed.set(archive, { stamp: stampOf(archive), entries });
  return entries;
}

/**
 * The archived branches: one listing per archive, from its index.
 * @param {string} handoffsDir
 * @returns {ArchiveListing[]}
 */
function listArchives(handoffsDir) {
  const dir = archiveDir(handoffsDir);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  /** @type {ArchiveListing[]} */
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith(ARCHIVE_EXT)) continue;
    const archive = path.join(dir, name);
    const entries = archiveEntries(archive);
    if (entries?.length) out.push({ slug: name.slice(0, -ARCHIVE_EXT.length), archive, entries });
  }
  return out;
}

/**
 * Where a handoff saved as `rel` (relative to the store, as the graph records it:
 * "handoffs/<branch folder>/<name>.md" or "handoffs/<name>.md") is now: the plain file, its
 * compressed copy, or its address in the branch's archive. Null when it is in none of them, or when
 * `rel` points outside the store's handoffs folder.
 * @param {string} storeRoot
 * @param {string} rel
 * @returns {string | null}
 */
function findHandoff(storeRoot, rel) {
  if (typeof rel !== 'string' || !rel.endsWith('.md')) return null;
  const handoffsDir = path.resolve(storeRoot, 'handoffs');
  const plain = path.resolve(storeRoot, rel);
  if (!plain.startsWith(handoffsDir + path.sep)) return null;
  if (fs.existsSync(plain)) return plain;
  if (fs.existsSync(`${plain}.gz`)) return `${plain}.gz`;
  const folder = path.dirname(plain);
  const slug = path.basename(folder);
  // Handoffs outside git (no branch folder) are never archived.
  if (path.dirname(folder) !== handoffsDir || !safeSlug(slug)) return null;
  const archive = archivePath(handoffsDir, slug);
  const name = path.basename(plain);
  return archiveEntries(archive)?.some((e) => e.file === name) ? `${archive}${SEP}${name}` : null;
}

/**
 * Add handoffs to a branch's archive. One already there under the same name is replaced by a newer
 * copy, so archiving the same handoff twice changes nothing.
 * @param {string} handoffsDir
 * @param {string} slug
 * @param {ArchiveRecord[]} incoming
 * @returns {{archive: string, bytes: number}}
 */
function addToArchive(handoffsDir, slug, incoming) {
  if (!safeSlug(slug)) throw new Error(`Not a branch folder name: ${slug}`);
  const archive = archivePath(handoffsDir, slug);
  const records = new Map(archiveRecords(archive) || []);
  for (const r of incoming) {
    const old = records.get(r.file);
    if (!old || r.at >= old.at) records.set(r.file, r);
  }
  saveArchive(archive, records);
  return { archive, bytes: fs.statSync(archive).size };
}

/**
 * Remove handoffs from an archive; an archive left empty is removed with its index.
 * @param {string} archive
 * @param {Set<string>} names
 * @returns {number} how many were removed
 */
function removeFromArchive(archive, names) {
  const records = archiveRecords(archive);
  if (!records) return 0;
  const kept = new Map([...records].filter(([name]) => !names.has(name)));
  const removed = records.size - kept.size;
  if (!removed) return 0;
  if (kept.size) {
    saveArchive(archive, kept);
  } else {
    fs.rmSync(archive, { force: true });
    fs.rmSync(indexPath(archive), { force: true });
    decoded.delete(archive);
    indexed.delete(archive);
  }
  return removed;
}

/** Forget what was unpacked and indexed in memory, so the next read goes to the files (for tests and after a restore). */
function forgetCaches() {
  decoded.clear();
  indexed.clear();
}

// ---- reading ----------------------------------------------------------------------------------

/**
 * The text of a saved handoff, in whatever form it is stored: plain, compressed or archived. This
 * is the one way to read a handoff; the catalog, search, the MCP tools and the panel all use it.
 * @param {string | {file: string}} entry  a handoff's path, or a catalog version or session
 * @returns {string | null}  null when it isn't there or can't be unpacked
 */
function readHandoffText(entry) {
  const file = typeof entry === 'string' ? entry : entry?.file;
  if (!file) return null;
  const archived = splitArchived(file);
  if (archived) return archiveRecords(archived.archive)?.get(archived.name)?.text ?? null;
  try {
    const bytes = fs.readFileSync(file);
    return (file.endsWith('.gz') ? zlib.gunzipSync(bytes) : bytes).toString('utf8');
  } catch {
    return null;
  }
}

/** A stamp that changes when the handoff's bytes may have, for caches: the archive's stamp for an archived one. */
function handoffStamp(file) {
  const archived = splitArchived(file);
  return stampOf(archived ? archived.archive : file);
}

module.exports = {
  GZ,
  ARCHIVE_DIR,
  ARCHIVE_EXT,
  INDEX_EXT,
  isPacked,
  logicalName,
  splitArchived,
  safeSlug,
  archivePath,
  indexPath,
  stampOf,
  handoffStamp,
  replaceFile,
  compressHandoff,
  listArchives,
  archiveEntries,
  archiveRecords,
  addToArchive,
  removeFromArchive,
  forgetCaches,
  readHandoffText,
  findHandoff,
};
