// @ts-check
// Reopening an existing session: which command, in which folder, and when it can't be done.
// Pure logic, so the extension, tests and later the CLI share it; nothing in here may import 'vscode'.
// Spec: .carrycontext/tasks/lineage-2026-12/T2-resume/brief.md and docs/LINEAGE.md.
const fs = require('fs');
const path = require('path');
const { TAG_RE, isTag } = require('./graph/tags');
const { mainFolder } = require('./git');
const { readHandoffText } = require('./pack');

/** Claude Code and Codex session ids. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether `bin` is an executable on PATH. Looks at the files, so nothing is run.
 * @param {string} bin
 * @param {{PATH?: string, PATHEXT?: string}} [env]
 * @param {string} [platform]
 */
function commandOnPath(bin, env = process.env, platform = process.platform) {
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const dir of (env.PATH || '').split(platform === 'win32' ? ';' : ':').filter(Boolean)) {
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, bin + ext)).isFile()) return true;
      } catch {
        // not here
      }
    }
  }
  return false;
}

/**
 * The `resume.check` of a provider whose CLI is called `bin`.
 * @param {string} bin
 * @param {string} label
 */
const cliCheck = (bin, label) => async () => (commandOnPath(bin) ? { ok: true } : { ok: false, reason: `the ${label} command (${bin}) isn't installed or isn't on PATH` });

/**
 * The only thing a resume link may carry is a tag. Anything else (a session id, a path, a command,
 * a second parameter) makes the whole link invalid.
 * @param {{path: string, query: string}} uri  a vscode.Uri's path and query
 * @returns {{ok: true, tag: string} | {ok: false, reason: string}}
 */
function parseResumeLink(uri) {
  if (uri.path !== '/resume') return { ok: false, reason: `unknown link target "${uri.path}"` };
  const params = [...new URLSearchParams(uri.query).entries()];
  if (params.length !== 1 || params[0][0] !== 'tag') return { ok: false, reason: 'a resume link takes exactly one parameter, tag' };
  const tag = params[0][1];
  if (!TAG_RE.test(tag)) return { ok: false, reason: `"${tag.slice(0, 40)}" isn't a CarryContext tag` };
  return { ok: true, tag };
}

/**
 * Find the session node for a tag, or for a provider and session id.
 * @param {import('./graph/store').GraphStore} graph
 * @param {{tag?: string, provider?: string, sessionId?: string}} ref
 */
function lookup(graph, ref) {
  if (ref.tag) {
    const node = graph.getNode(ref.tag);
    if (!node) return { error: `No session with tag ${ref.tag} is known on this computer.` };
    if (node.kind !== 'session') return { error: `${ref.tag} is a ${node.kind}, not a session, so there is nothing to resume.` };
    return { node };
  }
  const node = ref.provider && ref.sessionId ? graph.findBySession(ref.provider, ref.sessionId) : undefined;
  return node ? { node } : { error: `No session ${ref.provider || ''} ${ref.sessionId || ''} is known on this computer.`.replace(/\s+/g, ' ') };
}

/**
 * Where the session ran: its folder in the graph is relative to the project's main folder, and a
 * story folder (git worktree) sits next to it, so it may start with "..".
 * @param {string} cwd
 * @param {string} folder
 */
const sessionFolder = (cwd, folder) => path.resolve(mainFolder(cwd), folder || '.');

/** Whether two folders are the same, following links (a story folder may be reached through one). */
const samePath = (a, b) => {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return path.resolve(a) === path.resolve(b) || real(a) === real(b);
};

/**
 * What resuming a session would do: open it in the provider's chat panel, or run a command in a
 * terminal. When it can't be resumed, says why, so the caller can offer the handoff instead.
 * The chat panel is used only when `chat` is given (the user's setting allows it), the provider has
 * a chat link, its extension is installed, and the session ran in this window's own folder: the
 * extension looks sessions up by the window's folder, and an id it doesn't find starts an empty chat.
 * @param {{
 *   node: import('./graph/model').Node,
 *   cwd: string,
 *   adapter: import('../providers/types').ProviderAdapter | undefined,
 *   quote: (s: string) => string,
 *   chat?: {scheme: string, installed: (extensionId: string) => boolean},
 * }} args
 * @returns {Promise<{ok: true, command: string, folder: string, label: string, sessionId: string} | {ok: true, chat: string, folder: string, label: string, sessionId: string} | {ok: false, reason: string}>}
 */
async function planResume({ node, cwd, adapter, quote, chat }) {
  const { provider, sessionId, partialId, folder } = node.attrs;
  const link = adapter?.resume?.chat;
  if (!adapter?.resume?.terminal && !link) {
    return { ok: false, reason: `${adapter ? adapter.label : provider} has no way to reopen a session by its id` };
  }
  const { resume, label } = adapter;
  if (partialId || typeof sessionId !== 'string' || !sessionId) return { ok: false, reason: 'only the first 8 characters of the session id were recorded' };
  if (!resume.idPattern?.test(sessionId)) return { ok: false, reason: `"${String(sessionId).slice(0, 40)}" isn't a ${label} session id` };
  const dir = sessionFolder(cwd, folder);
  if (!isDirectory(dir)) return { ok: false, reason: `the folder it ran in no longer exists (${dir})` };
  if (link && chat && chat.installed(link.extension) && samePath(dir, cwd)) {
    if (resume.exists && !resume.exists(dir, sessionId)) return { ok: false, reason: `${label} no longer has the transcript of this session` };
    return { ok: true, chat: link.uri(chat.scheme, sessionId), folder: dir, label, sessionId };
  }
  if (!resume.terminal) return { ok: false, reason: `${label} can open a session only in its chat panel, from this session's own folder (${dir})` };
  const found = await resume.check?.();
  if (found && !found.ok) return { ok: false, reason: found.reason || `${label} isn't available` };
  if (resume.exists && !resume.exists(dir, sessionId)) return { ok: false, reason: `${label} no longer has the transcript of this session` };
  return { ok: true, command: resume.terminal(sessionId, quote), folder: dir, label, sessionId };
}

const isDirectory = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const TAG_LINE = /^- \*\*Tag:\*\* (\S+)\s*$/;
const IDS_LINE = /^- \*\*Session IDs:\*\* (.+)$/;

/**
 * Where a handoff names its sessions: the lines the lenses sit on.
 * @param {string} text
 * @returns {{line: number, kind: 'tag', tag: string} | {line: number, kind: 'sessions', sessions: {provider: string, id: string}[]}}[]
 */
function handoffLenses(text) {
  const head = text.slice(0, 2000);
  if (!head.includes('carrycontext:handoff')) return [];
  /** @type {ReturnType<typeof handoffLenses>} */
  const out = [];
  text.split('\n').forEach((raw, line) => {
    const tag = raw.match(TAG_LINE)?.[1];
    if (tag && isTag(tag)) return void out.push({ line, kind: 'tag', tag });
    const ids = raw.match(IDS_LINE)?.[1];
    if (!ids) return;
    const sessions = [...ids.matchAll(/([a-z][\w-]*) `([^`]+)`/g)].map(([, provider, id]) => ({ provider, id }));
    if (sessions.length) out.push({ line, kind: 'sessions', sessions });
  });
  return out;
}

/** What a plan will do, shown in the confirm dialog: the terminal command and its folder, or the chat panel. */
const describePlan = (plan) => (plan.chat ? `open session ${plan.sessionId} in ${plan.label}'s chat panel\n\nin ${plan.folder}` : `${plan.command}\n\nin ${plan.folder}`);

/**
 * What "Copy handoff" puts on the clipboard: the session's own handoff in whatever form it is
 * stored (plain, compressed or archived), else the project's current handoff, else null.
 * @param {string | undefined} file     the session's handoff, as the sidebar or a lens gave it
 * @param {string} current              the project's current handoff.md
 * @returns {string | null}
 */
function handoffToCopy(file, current) {
  return (file && readHandoffText(file)) || readHandoffText(current) || null;
}

module.exports = { UUID, handoffToCopy, commandOnPath, cliCheck, parseResumeLink, lookup, sessionFolder, planResume, handoffLenses, describePlan };
