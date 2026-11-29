// @ts-check
// The append-only decision log: one JSON line per decision, next to each branch's handoff
// (.carrycontext/branches/<branch>/decisions.jsonl, or .carrycontext/decisions.jsonl outside git).
//
// The handoff's "Key decisions" section is rewritten on every save and anyone can edit it. The log
// is only ever appended to, and each entry carries the SHA-256 of the one before, so an entry that
// was changed, removed or reordered afterwards shows up when the log is verified. This makes edits
// detectable, not impossible: someone who rewrites the whole chain can make it verify again.
//
// Shared by the extension, the CLI, hooks and the MCP server, so nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { storeDir } = require('./config');
const { branchSlug } = require('./git');
const { readText, withLock, ensureDir } = require('./util');
const { sanitize } = require('./sanitize');
const { decisionEntries, normalizeDecision, DECISION_TAG } = require('./summarize');
const { wordScore, queryWords, tokenize } = require('./search');

const LOG_NAME = 'decisions.jsonl';
const FORMAT = 1;
const GENESIS = '0'.repeat(64);
const MAX_TEXT = 1000;

/**
 * @typedef {Object} Entry
 * @property {number} v         format version
 * @property {number} seq       1, 2, 3, ... in the order written
 * @property {string} ts        ISO time it was written
 * @property {string} branch    '' outside git
 * @property {string} text      the decision, sanitized
 * @property {string} source    where it came from: "user request", the summarizer, "imported", ...
 * @property {string} session   source session(s), e.g. "claude:4f73b98c"
 * @property {string} trigger   what saved the handoff, e.g. "claude:precompact"
 * @property {string} prev      hash of the entry before (GENESIS for the first)
 * @property {string} hash      SHA-256 of this entry's fields and prev
 *
 * @typedef {{count: number, intact: boolean, problem?: {at: number, reason: string}}} Integrity
 * @typedef {{branch: string, slug: string | null, file: string}} LogRef
 * @typedef {{text: string, source: string}} NewDecision
 */

/** Where one branch's log lives (no branch = not a git repo). */
const logFile = (cwd, branch) => (branch ? path.join(storeDir(cwd), 'branches', branchSlug(branch), LOG_NAME) : path.join(storeDir(cwd), LOG_NAME));

const hashOf = (e) => crypto.createHash('sha256').update(JSON.stringify([e.v, e.seq, e.ts, e.branch, e.text, e.source, e.session, e.trigger, e.prev])).digest('hex');

/** Every decision log of the project: outside git first, then one per branch. */
function listLogs(cwd) {
  /** @type {LogRef[]} */
  const out = [];
  const root = logFile(cwd, null);
  if (fs.existsSync(root)) out.push({ branch: '', slug: null, file: root });
  const branches = path.join(storeDir(cwd), 'branches');
  let slugs = [];
  try {
    slugs = fs.readdirSync(branches, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    // no branches yet
  }
  for (const slug of slugs) {
    const file = path.join(branches, slug, LOG_NAME);
    if (!fs.existsSync(file)) continue;
    const first = readLog(file).entries[0];
    out.push({ branch: first?.branch || slug.replace(/__/g, '/'), slug, file });
  }
  return out;
}

/**
 * Entries of a log, and the line numbers that aren't valid entries.
 * @returns {{entries: Entry[], unreadable: number[]}}
 */
function readLog(file) {
  /** @type {Entry[]} */
  const entries = [];
  const unreadable = [];
  (readText(file) || '').split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === 'object' && typeof e.text === 'string') entries.push(e);
      else unreadable.push(i + 1);
    } catch {
      unreadable.push(i + 1);
    }
  });
  return { entries, unreadable };
}

/**
 * Check the chain: every entry unchanged, none removed, inserted or moved.
 * @param {{entries: Entry[], unreadable: number[]}} log
 * @returns {Integrity}
 */
function verifyEntries({ entries, unreadable }) {
  const count = entries.length;
  if (unreadable.length) return { count, intact: false, problem: { at: unreadable[0], reason: `line ${unreadable[0]} is not a valid entry` } };
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const prev = i ? entries[i - 1].hash : GENESIS;
    if (e.seq !== i + 1 || e.prev !== prev) return { count, intact: false, problem: { at: i + 1, reason: `an entry before entry ${i + 1} was removed, added or moved` } };
    if (e.v !== FORMAT || e.hash !== hashOf(e)) return { count, intact: false, problem: { at: i + 1, reason: `entry ${i + 1} was changed after it was written` } };
  }
  return { count, intact: true };
}

const verifyLog = (file) => verifyEntries(readLog(file));

/**
 * Append decisions to a branch's log. Text is sanitized (secrets, paths) and cut to a sane
 * length; one already in the log (same words) is skipped, so re-saving a handoff adds nothing.
 * @param {string} cwd
 * @param {import('./config').Config} config
 * @param {string | null} branch
 * @param {NewDecision[]} items
 * @param {{session?: string, trigger?: string}} [meta]
 * @returns {Entry[]} the entries written
 */
function appendDecisions(cwd, config, branch, items, { session = '', trigger = '' } = {}) {
  if (!items.length) return [];
  const file = logFile(cwd, branch);
  ensureDir(path.dirname(file));
  return withLock(file, () => {
    const { entries } = readLog(file);
    const seen = new Set(entries.map((e) => normalizeDecision(e.text)));
    let last = entries[entries.length - 1];
    /** @type {Entry[]} */
    const written = [];
    for (const item of items) {
      const text = clip(sanitize(item.text, { cwd, redact: config.redact }).text.replace(/\s+/g, ' ').trim());
      const key = normalizeDecision(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      /** @type {Entry} */
      const entry = { v: FORMAT, seq: (last?.seq || 0) + 1, ts: new Date().toISOString(), branch: branch || '', text, source: item.source || '', session, trigger, prev: last?.hash || GENESIS, hash: '' };
      entry.hash = hashOf(entry);
      written.push(entry);
      last = entry;
    }
    if (written.length) {
      // A line cut short (a crash mid-write) must not swallow the next entry.
      const existing = readText(file) || '';
      const lead = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(file, lead + written.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
    }
    return written;
  });
}

/** "1 entry", "3 entries". */
const countEntries = (n) => `${n} ${n === 1 ? 'entry' : 'entries'}`;

const clip = (text) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text);

/**
 * Log the decisions a handoff save added, and return the status line for the handoff's
 * "Key decisions" section. The first save with the log on imports the decisions the handoff
 * already had, marked "imported".
 * @param {Object} opts
 * @param {string} opts.cwd
 * @param {import('./config').Config} opts.config
 * @param {string | null} opts.branch
 * @param {string} opts.before   the section before this save
 * @param {string} opts.after    the merged section (mergeDecisions)
 * @param {string} opts.session
 * @param {string} opts.trigger
 * @param {string} opts.summarizer
 */
function recordDecisions({ cwd, config, branch, before, after, session, trigger, summarizer }) {
  if (config.decisions?.log === false) return '';
  const file = logFile(cwd, branch);
  if (!fs.existsSync(file)) {
    const imported = decisionEntries(before).map((e) => ({ text: e.replace(DECISION_TAG, ''), source: `imported${tagOf(e) ? `: ${tagOf(e)}` : ''}` }));
    appendDecisions(cwd, config, branch, imported, { session: '', trigger: 'import' });
  }
  const old = new Set(decisionEntries(before).map(normalizeDecision));
  const added = decisionEntries(after)
    .filter((e) => !old.has(normalizeDecision(e)))
    .map((e) => ({ text: e.replace(DECISION_TAG, ''), source: sourceOf(tagOf(e), branch) || summarizer }));
  appendDecisions(cwd, config, branch, added, { session, trigger });
  return statusLine(verifyLog(file), file, cwd);
}

/** "2026-11-29 · main · user request" from "text _(2026-11-29 · main · user request)_". */
const tagOf = (entry) => entry.match(DECISION_TAG)?.[0].trim().slice(2, -2) || '';

/** The tag without its date and branch: what the decision came from. */
const sourceOf = (tag, branch) =>
  tag
    .split(' · ')
    .filter((p) => !/^\d{4}-\d\d-\d\d$/.test(p) && p !== branch)
    .join(' · ');

/** One italic line for the handoff (italic, so it is never read back as a decision). */
function statusLine(integrity, file, cwd) {
  const where = path.relative(cwd, file).split(path.sep).join('/');
  if (!integrity.count) return '';
  if (integrity.intact) return `_Decision log: ${countEntries(integrity.count)} in \`${where}\`, none changed since written._`;
  return `_⚠️ Decision log \`${where}\`: ${integrity.problem?.reason}. Check it with \`carrycontext decisions --verify\`._`;
}

/**
 * Decisions matching `query` (typo-tolerant, like the search box), best first; the newest
 * first when there is no query. `branch` limits it to one branch's log.
 * @param {string} cwd
 * @param {{query?: string, branch?: string, limit?: number}} [opts]
 * @returns {{branch: string, entry: Entry, score: number}[]}
 */
function searchDecisions(cwd, { query = '', branch, limit = 20 } = {}) {
  const words = queryWords(query);
  const out = [];
  for (const log of listLogs(cwd)) {
    if (branch !== undefined && branch !== null && log.branch !== branch) continue;
    for (const entry of readLog(log.file).entries) {
      if (!words.length) {
        out.push({ branch: log.branch, entry, score: 0 });
        continue;
      }
      const textWords = tokenize(`${entry.text} ${entry.source}`);
      const scores = words.map((q) => Math.max(0, ...textWords.map((w) => wordScore(q, w))));
      const hits = scores.filter(Boolean).length;
      if (hits * 2 < words.length || !hits) continue;
      out.push({ branch: log.branch, entry, score: scores.reduce((a, b) => a + b, 0) / words.length });
    }
  }
  return out.sort((a, b) => b.score - a.score || b.entry.ts.localeCompare(a.entry.ts)).slice(0, limit);
}

/**
 * The project's logs as Markdown: each branch's decisions in order, with its integrity.
 * @param {string} cwd
 * @param {{branch?: string}} [opts]
 */
function renderLogs(cwd, { branch } = {}) {
  const logs = listLogs(cwd).filter((l) => branch === undefined || l.branch === branch);
  if (!logs.length) return `# Decision log · ${path.basename(cwd)}\n\nNo decisions logged yet. They are added each time a handoff is saved.\n`;
  const parts = [`# Decision log · ${path.basename(cwd)}`];
  for (const log of logs) {
    const parsed = readLog(log.file);
    const integrity = verifyEntries(parsed);
    parts.push(
      `## ${log.branch || '(no branch)'}`,
      integrity.intact ? `✅ ${countEntries(integrity.count)}, none changed since written.` : `⚠️ ${integrity.problem?.reason}.`,
      parsed.entries.map((e) => `${e.seq}. ${e.text} _(${[e.ts.slice(0, 10), e.source, e.session].filter(Boolean).join(' · ')})_`).join('\n'),
    );
  }
  return `${parts.filter(Boolean).join('\n\n')}\n`;
}

module.exports = { countEntries, LOG_NAME, logFile, listLogs, readLog, verifyEntries, verifyLog, appendDecisions, recordDecisions, searchDecisions, renderLogs, statusLine };
