// @ts-check
// CarryContext: Report an Issue. Builds a GitHub "new issue" link with the bug or feature form
// already filled in: versions, setup, and a count of .carrycontext/hook.log's routine lines plus its
// other lines (errors, warnings), with file names hidden. Nothing is sent from here. The link opens
// in the browser, where the user reads and edits everything and decides whether to submit it.
// Secrets and the user's paths and name are removed first. Doesn't import 'vscode'.
const fs = require('fs');
const { sanitize } = require('./sanitize');

const REPO = 'https://github.com/SonawaneMayur/carrycontext';
// GitHub refuses very long links (around 8 KB), so the log is cut from the start to fit.
const MAX_URL = 7500;
const LOG_LINES = 200;
const LOG_LINE_CHARS = 300;
const LOG_READ_BYTES = 64 * 1024;
const MAX_PROBLEMS = 10;
// Ends the line the problem lines follow; the link is shortened by dropping problem lines after it.
const PROBLEMS_MARK = '(file names hidden):';
// Lines a working hook writes. Their file names are made from the user's requests, so they are
// counted, never shown.
const ROUTINE = [/^\d{4}-\d\d-\d\dT[\d:.]+Z (?:[\w-]+: )?updated /, /^\d{4}-\d\d-\d\dT[\d:.]+Z ingest\([\w-]+\): \{"ok":true/];
const isRoutine = (line) => ROUTINE.some((re) => re.test(line));

/** The issue forms in .github/ISSUE_TEMPLATE and the ids of the fields filled in. */
const KINDS = {
  bug: { template: 'bug_report.yml', versions: 'versions', details: 'log' },
  feature: { template: 'feature_request.yml', versions: undefined, details: undefined },
};

/**
 * The last lines of a log file. Reads only the end of the file.
 * @param {string} file
 * @returns {string[]}
 */
function logTail(file, lines = LOG_LINES) {
  let text = '';
  // Open once and size the open file (fstat), so the file measured is the file read: checking the
  // path first and opening it after would leave a window to swap it for another file.
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, LOG_READ_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    text = buf.toString('utf8');
  } catch {
    return [];
  } finally {
    fs.closeSync(fd);
  }
  const all = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (all.length && text.length >= LOG_READ_BYTES) all.shift(); // the first line was probably cut in half
  return all.slice(-lines);
}

/** An ingest(...) line's JSON, cut to whether it worked and why not. */
function briefJson(json) {
  try {
    const o = JSON.parse(json);
    const keep = Object.fromEntries(['ok', 'error', 'reason', 'ignored', 'warning'].filter((k) => k in o).map((k) => [k, o[k]]));
    return JSON.stringify(keep);
  } catch {
    return '{…}';
  }
}

/**
 * One log line with the names that come from the user's chats hidden: handoff files (named after
 * requests) and transcripts (named after the project folder). Then cut to a readable length.
 * @param {string} line
 */
function maskLine(line) {
  const masked = line
    .replace(/(ingest\([\w-]+\): )(\{.*)$/, (_, head, json) => head + briefJson(json))
    .replace(/[^\s"']*\.carrycontext\/[^\s"']*?\.md(?:\.gz)?(?=[\s"',)]|$)/g, '<handoff file>')
    .replace(/[^\s"']+\.jsonl(?=[\s"',)]|$)/g, '<transcript>');
  return masked.length > LOG_LINE_CHARS ? `${masked.slice(0, LOG_LINE_CHARS)}…` : masked;
}

/**
 * What the report says about hook.log: routine lines only counted, other lines shown, masked.
 * @param {string[]} lines
 * @returns {string[]}
 */
function logSection(lines) {
  if (!lines.length) return ['No .carrycontext/hook.log entries.'];
  const routine = lines.filter(isRoutine);
  const other = lines.filter((l) => !isRoutine(l));
  const days = routine.map((l) => l.slice(0, 10)).sort();
  const span = !days.length ? '' : days[0] === days[days.length - 1] ? ` (${days[0]})` : ` (${days[0]} to ${days[days.length - 1]})`;
  const are = (n, one, many) => `${n} ${n === 1 ? `is ${one}` : `are ${many}`}`;
  const head = `Of the last ${lines.length === 1 ? 'line' : `${lines.length} lines`} of .carrycontext/hook.log, ${are(routine.length, 'a handoff update', 'handoff updates')}${span}`;
  if (!other.length) return [`${head}. No errors or other messages.`];
  const shown = other.slice(-MAX_PROBLEMS);
  const which = shown.length < other.length ? `, the last ${shown.length} shown` : '';
  return [`${head}, and ${are(other.length, 'an error or other message', 'errors or other messages')}${which} ${PROBLEMS_MARK}`, ...shown.map(maskLine)];
}

/**
 * @typedef {Object} ReportInfo
 * @property {string} version            CarryContext's version
 * @property {string} appName            e.g. "Visual Studio Code", "Cursor", "Antigravity"
 * @property {string} appVersion         the editor's VS Code version
 * @property {string} platform           e.g. "darwin 25.6.0 (arm64)"
 * @property {string} [remote]           remote name (ssh-remote, wsl, ...) when not local
 * @property {string[]} sources
 * @property {string} summarizer         summarizer provider id, "none" for the heuristic
 * @property {boolean} folderOpen
 * @property {boolean} [claudeHooks]
 * @property {string[]} [mcpClients]     assistants connected to the MCP server
 * @property {string} [antigravityPlugin] "installed", "changed", "not installed" or "unsupported"
 * @property {string[]} [log]            last lines of hook.log, as read (logSection hides names)
 */

/**
 * The text that goes into the form, cleaned. `cwd` is used only to shorten paths inside it.
 * @param {ReportInfo} info
 * @param {{cwd?: string, redact?: {enabled?: boolean, extraPatterns?: string[]}}} [ctx]
 */
function buildReport(info, ctx = {}) {
  const versions = `CarryContext ${info.version}, ${info.appName} ${info.appVersion}, ${info.platform}${info.remote ? `, remote: ${info.remote}` : ''}`;
  const setup = [
    `Sources: ${info.sources.join(', ') || 'none'}`,
    `Summarizer: ${info.summarizer || 'none'}`,
    `Folder open: ${info.folderOpen ? 'yes' : 'no'}`,
    ...(info.claudeHooks === undefined ? [] : [`Claude Code hooks: ${info.claudeHooks ? 'installed' : 'not installed'}`]),
    ...(info.mcpClients === undefined ? [] : [`MCP connected: ${info.mcpClients.join(', ') || 'none'}`]),
    ...(info.antigravityPlugin === undefined ? [] : [`Antigravity plugin: ${info.antigravityPlugin}`]),
  ];
  const log = ['', ...logSection(info.log || [])];
  // Redaction never turns off here, whatever the settings say: this text is meant to be made public.
  const clean = (text) => sanitize(text, { cwd: ctx.cwd || '\0', redact: { enabled: true, extraPatterns: ctx.redact?.extraPatterns || [] } }).text;
  return { versions: clean(versions), details: clean([...setup, ...log].join('\n')) };
}

/**
 * The link to GitHub's new-issue page with the form filled in. Lines are dropped from the start of
 * the log section until the link fits.
 * @param {'bug' | 'feature'} kind
 * @param {{versions: string, details: string}} report
 * @param {{repo?: string, maxLength?: number}} [opts]
 */
function issueUrl(kind, report, { repo = REPO, maxLength = MAX_URL } = {}) {
  const k = KINDS[kind] || KINDS.bug;
  const build = (details) => {
    const q = new URLSearchParams({ template: k.template });
    if (k.versions) q.set(k.versions, report.versions);
    if (k.details && details) q.set(k.details, details);
    return `${repo}/issues/new?${q.toString()}`;
  };
  let lines = report.details.split('\n');
  let url = build(lines.join('\n'));
  const logStart = lines.findIndex((l) => l.endsWith(PROBLEMS_MARK)) + 1;
  while (url.length > maxLength && logStart > 0 && lines.length > logStart) {
    lines = [...lines.slice(0, logStart), ...lines.slice(logStart + 1)];
    url = build(lines.join('\n'));
  }
  if (url.length > maxLength) url = build(''); // still too long: leave the details out rather than fail
  return url;
}

module.exports = { buildReport, issueUrl, logTail, logSection, maskLine, REPO, MAX_URL };
