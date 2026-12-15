// @ts-check
const fs = require('fs');
const os = require('os');
const path = require('path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeFile(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJson(file, fallback) {
  const text = readText(file);
  if (text == null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** Parse a JSONL file, skipping malformed lines. */
function readJsonl(file) {
  const text = readText(file) || '';
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // partial line while the CLI is still writing
    }
  }
  return out;
}

/** Read only the first maxBytes of a (possibly large) file. */
function readHead(file, maxBytes = 65536) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const readFirstLine = (file, maxBytes) => readHead(file, maxBytes).split('\n')[0];

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function listFiles(dir, predicate = () => true) {
  try {
    return fs
      .readdirSync(dir)
      .filter(predicate)
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/**
 * Every file under `dir` that `match` accepts, depth-first, at most `maxDepth` folders down.
 * Symbolic links are never followed, so a planted link can't point a walk at other folders.
 * @param {string} dir
 * @param {{match?: (name: string) => boolean, maxDepth?: number, skipDirs?: Set<string>}} [opts]
 * @returns {string[]}
 */
function walkFiles(dir, { match = () => true, maxDepth = 8, skipDirs = new Set() } = {}) {
  const out = [];
  const visit = (d, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !skipDirs.has(e.name)) visit(full, depth + 1);
      } else if (e.isFile() && match(e.name)) out.push(full);
    }
  };
  visit(dir, 0);
  return out;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Run fn while holding `<file>.lock`, so two processes (a hook and the extension) can't
 * interleave read-then-append updates of the same file. A lock older than `staleMs` is left
 * from a process that died and is taken over.
 * @template T
 * @param {string} file
 * @param {() => T} fn
 * @returns {T}
 */
function withLock(file, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  const lock = `${file}.lock`;
  ensureDir(path.dirname(file));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - mtime(lock) > staleMs) fs.rmSync(lock, { force: true });
      else if (Date.now() > deadline) throw new Error(`${path.basename(file)} is locked by another CarryContext process`);
      else sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * withLock for async work (a handoff update that may wait on an LLM summary). Same `<file>.lock`
 * file, so it also excludes withLock holders; the stale limit is longer because the work is.
 * @template T
 * @param {string} file
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withLockAsync(file, fn, { timeoutMs = 60000, staleMs = 180000 } = {}) {
  const lock = `${file}.lock`;
  ensureDir(path.dirname(file));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - mtime(lock) > staleMs) fs.rmSync(lock, { force: true });
      else if (Date.now() > deadline) throw new Error(`${path.basename(file)} is locked by another CarryContext process`);
      else await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function truncate(text, max) {
  if (!text || text.length <= max) return text || '';
  return `${text.slice(0, max)}… [truncated ${text.length - max} chars]`;
}

/**
 * Insert or replace a marked block inside a file the user also edits
 * (AGENTS.md, GEMINI.md, copilot-instructions.md). Content outside the
 * markers is never touched.
 */
function upsertManagedBlock(file, content) {
  const start = '<!-- carrycontext:start -->';
  const end = '<!-- carrycontext:end -->';
  const block = `${start}\n${content.trim()}\n${end}`;
  const existing = readText(file) || '';
  const re = new RegExp(`${start}[\\s\\S]*?${end}`);
  const next = re.test(existing)
    ? existing.replace(re, () => block)
    : `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${existing ? '\n' : ''}${block}\n`;
  if (next !== existing) writeFile(file, next);
}

/**
 * Strip personal absolute paths from text that may be shared or recorded:
 * the project root becomes "." and the home folder "~". Also covers the
 * dash-encoded form Claude Code uses for its project folders.
 */
function shortenPaths(text, cwd) {
  const home = os.homedir();
  const enc = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
  return [
    [cwd + path.sep, './'],
    [cwd, '.'],
    [home + path.sep, '~/'],
    [home, '~'],
    [enc(home), '-~'],
  ].reduce((t, [from, to]) => (from && from.length > 1 ? t.split(from).join(to) : t), text)
    .replace(USERNAME_RE || /$^/, '<user>');
}

// The bare username, as a whole word; skipped for short names that could be ordinary words.
const USERNAME = (() => {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
})();
const USERNAME_RE = USERNAME.length >= 6 ? new RegExp(`\\b${USERNAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g') : null;

const tildify = (p) => shortenPaths(p, '\0');

/** Quote a string for POSIX sh so it is always one literal word. */
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The quoting a terminal on `platform` needs: cmd and PowerShell on Windows, a POSIX shell elsewhere. */
const shellQuoteFor = (platform) => (platform === 'win32' ? (s) => `"${String(s).replace(/"/g, '\\"')}"` : shellQuote);

function rel(cwd, file) {
  return path.relative(cwd, file).split(path.sep).join('/');
}

function ago(when) {
  const s = Math.round((Date.now() - new Date(when).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

module.exports = {
  ago,
  ensureDir,
  writeFile,
  readText,
  readJson,
  readJsonl,
  readHead,
  readFirstLine,
  mtime,
  listFiles,
  walkFiles,
  withLock,
  withLockAsync,
  truncate,
  upsertManagedBlock,
  shortenPaths,
  shellQuote,
  shellQuoteFor,
  tildify,
  rel,
};
