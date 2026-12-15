// @ts-check
// CarryContext: Report an Issue. Builds a GitHub "new issue" link with the bug or feature form
// already filled in: versions, setup and the end of .carrycontext/hook.log. Nothing is sent from
// here. The link opens in the browser, where the user reads and edits everything and decides
// whether to submit it. Secrets and the user's paths and name are removed first. Doesn't import 'vscode'.
const fs = require('fs');
const { sanitize } = require('./sanitize');

const REPO = 'https://github.com/SonawaneMayur/carrycontext';
// GitHub refuses very long links (around 8 KB), so the log is cut from the start to fit.
const MAX_URL = 7500;
const LOG_LINES = 20;
const LOG_LINE_CHARS = 300;
const LOG_READ_BYTES = 64 * 1024;
const LOG_HEADER = 'Latest lines of .carrycontext/hook.log:';

/** The issue forms in .github/ISSUE_TEMPLATE and the ids of the fields filled in. */
const KINDS = {
  bug: { template: 'bug_report.yml', versions: 'versions', details: 'log' },
  feature: { template: 'feature_request.yml', versions: undefined, details: undefined },
};

/**
 * The last lines of a log file, each cut to a readable length. Reads only the end of the file.
 * @param {string} file
 * @returns {string[]}
 */
function logTail(file, lines = LOG_LINES) {
  let text = '';
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(size, LOG_READ_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const all = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (all.length && text.length >= LOG_READ_BYTES) all.shift(); // the first line was probably cut in half
  return all.slice(-lines).map((l) => (l.length > LOG_LINE_CHARS ? `${l.slice(0, LOG_LINE_CHARS)}…` : l));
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
 * @property {string[]} [log]            last lines of hook.log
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
  const log = info.log?.length ? ['', LOG_HEADER, ...info.log] : ['', 'No hook.log entries.'];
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
  const logStart = lines.indexOf(LOG_HEADER) + 1;
  while (url.length > maxLength && logStart > 0 && lines.length > logStart) {
    lines = [...lines.slice(0, logStart), ...lines.slice(logStart + 1)];
    url = build(lines.join('\n'));
  }
  if (url.length > maxLength) url = build(''); // still too long: leave the details out rather than fail
  return url;
}

module.exports = { buildReport, issueUrl, logTail, REPO, MAX_URL };
