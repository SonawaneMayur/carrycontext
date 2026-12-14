// @ts-check
// Antigravity (Google's agent IDE). Transcripts live in
// ~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl and carry no
// folder, so conversations are tied to projects by an index the hooks keep
// (~/.carrycontext/antigravity-sessions.json), or else by the files their tool calls touched.
// Antigravity reads GEMINI.md and AGENTS.md, which the gemini provider's target already covers, so
// there is no target here. Reading only: this file never writes the index.
const os = require('os');
const path = require('path');
const fs = require('fs');
const { readJson, readJsonl, readHead, listFiles, walkFiles, mtime } = require('../core/util');

const brainRoot = () => process.env.ANTIGRAVITY_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const indexFile = () => process.env.CARRYCONTEXT_ANTIGRAVITY_INDEX || path.join(os.homedir(), '.carrycontext', 'antigravity-sessions.json');
// Conversation ids become folder names, so anything but a plain id (e.g. "../x" in a planted index) is refused.
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_INJECTED = 3;
const INJECTED_CHARS = 4000;

const transcriptFile = (id) => path.join(brainRoot(), id, '.system_generated', 'logs', 'transcript.jsonl');

/**
 * The session index the hooks write: conversationId -> {cwd, isGlobal, transcriptPath, updatedAt, rootConversationId?}.
 * @returns {Record<string, {cwd?: string, isGlobal?: boolean, transcriptPath?: string, updatedAt?: number, rootConversationId?: string}>}
 */
function readIndex() {
  const data = readJson(indexFile(), null);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

/** The conversation a conversation continues (its root), or undefined for a root / unknown one. */
function rootOf(id) {
  const root = readIndex()[id]?.rootConversationId;
  return typeof root === 'string' && root && root !== id ? root : undefined;
}

/**
 * The project folders Antigravity chats ran in during the last `days` days, from the index the hooks
 * keep (never the global store). The Antigravity MCP server may read these, as if allowed by hand.
 */
function recentProjects(days = 90, now = Date.now()) {
  const since = now - days * 86400000;
  const dirs = new Set();
  for (const e of Object.values(readIndex())) {
    if (e && !e.isGlobal && typeof e.cwd === 'string' && path.isAbsolute(e.cwd) && (Number(e.updatedAt) || 0) >= since) dirs.add(e.cwd);
  }
  return [...dirs];
}

const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

const sameDir = (a, b) => typeof a === 'string' && a !== '' && (path.resolve(a) === path.resolve(b) || realOr(a) === realOr(b));

function isInside(cwd, file) {
  if (typeof file !== 'string' || !file) return false;
  const abs = path.resolve(cwd, file);
  for (const base of new Set([cwd, realOr(cwd)])) {
    const r = path.relative(base, abs);
    if (r === '' || (!r.startsWith('..') && !path.isAbsolute(r))) return true;
  }
  return false;
}

/** Antigravity sometimes stores arg values as JSON text ("\"/abs/path\""); unwrap one level. */
function arg(v) {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (t.length > 1 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return v;
    }
  }
  return v;
}

const argsOf = (call) => (call && typeof call.args === 'object' && call.args ? call.args : {});
const FILE_TOOLS = /^(write_file|edit_file|read_file)$/;
const callPath = (call) => {
  const p = arg(argsOf(call).Path);
  return typeof p === 'string' ? p : undefined;
};

/** True when any file tool call in the transcript names a path inside cwd (parsed args, not text search). */
function touchesDir(entries, cwd) {
  return entries.some((e) => (Array.isArray(e.tool_calls) ? e.tool_calls : []).some((c) => FILE_TOOLS.test(String(c?.name)) && isInside(cwd, callPath(c))));
}

/** Strip the XML wrappers Antigravity puts around a prompt. */
function cleanUser(raw) {
  let text = String(raw || '');
  const req = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (req) text = req[1];
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '').trim();
}

/**
 * Normalized tool call. Only paths and commands are kept: never file bodies (Content, Edits), and
 * other tools keep no input at all.
 * @returns {import('./types').ToolCall}
 */
function toTool(call, status) {
  const name = String(call?.name || '');
  const a = argsOf(call);
  const ok = status === 'ERROR' ? false : status === 'DONE' ? true : undefined;
  if (name === 'run_command') return { name: 'run_shell_command', input: { command: String(arg(a.CommandLine) ?? '') }, ok };
  if (name === 'write_file' || name === 'edit_file') return { name, input: { path: String(arg(a.Path) ?? '') }, ok };
  if (name === 'read_file') return { name, input: { path: String(arg(a.Path) ?? '') }, ok };
  return { name, input: {}, ok };
}

function firstPrompt(file) {
  for (const line of readHead(file, 65536).split('\n')) {
    try {
      const e = JSON.parse(line);
      if (e.type !== 'USER_INPUT') continue;
      const text = cleanUser(e.content);
      if (text) return text.replace(/\s+/g, ' ').slice(0, 80);
    } catch {
      // cut-off last line
    }
  }
  return undefined;
}

/** @type {import('./types').ProviderAdapter & {brainRoot: () => string, indexFile: () => string, readIndex: typeof readIndex, rootOf: typeof rootOf, transcriptFile: typeof transcriptFile, recentProjects: typeof recentProjects}} */
module.exports = {
  id: 'antigravity',
  label: 'Antigravity',
  brainRoot,
  indexFile,
  readIndex,
  recentProjects,
  rootOf,
  transcriptFile,

  // No documented link opens an Antigravity chat with a prompt (or an old conversation), so the app
  // opens on the folder and the resume prompt waits in the clipboard. macOS only; elsewhere the
  // prompt is copied as for any assistant without a launcher. Arguments, not a shell line.
  launch: {
    app: (cwd, platform = process.platform) => (platform === 'darwin' ? { command: 'open', args: ['-a', 'Antigravity', cwd] } : undefined),
  },

  // Every conversation's transcripts (the index only says which project they belong to).
  auditFiles(cwd, { all = false } = {}) {
    const match = (n) => n === 'transcript.jsonl' || n === 'transcript_full.jsonl';
    const files = walkFiles(brainRoot(), { match, maxDepth: 4 });
    if (all) return files;
    const index = readIndex();
    return files.filter((f) => {
      const id = path.basename(path.dirname(path.dirname(path.dirname(f))));
      return index[id] && !index[id].isGlobal ? sameDir(index[id].cwd, cwd) : touchesDir(readJsonl(f), cwd);
    });
  },

  async listSessions(cwd, { limit = Infinity } = {}) {
    const index = readIndex();
    const candidates = listFiles(brainRoot(), (id) => SAFE_ID.test(id))
      .map((dir) => ({ id: path.basename(dir), path: transcriptFile(path.basename(dir)) }))
      .map((c) => ({ ...c, updatedAt: mtime(c.path) }))
      .filter((c) => c.updatedAt > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    /** @type {import('./types').SessionRef[]} */
    const out = [];
    for (const c of candidates) {
      if (out.length >= limit) break;
      const known = index[c.id];
      const mine = known && !known.isGlobal && known.cwd ? sameDir(known.cwd, cwd) : touchesDir(readJsonl(c.path), cwd);
      if (mine) out.push({ provider: 'antigravity', id: c.id, path: c.path, updatedAt: c.updatedAt, title: firstPrompt(c.path) });
    }
    return out;
  },

  async readSession(ref) {
    /** @type {import('./types').Message[]} */
    const out = [];
    /** @type {NonNullable<import('./types').SessionRef['injected']>} */
    const injected = [];
    for (const e of readJsonl(ref.path)) {
      if (!e || typeof e !== 'object') continue;
      const ts = e.created_at;
      if (e.type === 'SYSTEM_MESSAGE') {
        // Kept apart from the conversation, and only what a hook wrote.
        const text = String(e.content || '');
        if (injected.length < MAX_INJECTED && /carrycontext|handoff/i.test(text)) injected.push({ source: 'startup', text: text.slice(0, INJECTED_CHARS), ts });
        continue;
      }
      const tools = (Array.isArray(e.tool_calls) ? e.tool_calls : []).filter((c) => c && typeof c === 'object').map((c) => toTool(c, e.status));
      if (e.type === 'USER_INPUT') {
        const text = cleanUser(e.content);
        if (text) out.push({ role: 'user', text, tools: [], ts, provider: 'antigravity' });
      } else if (e.type === 'ERROR_MESSAGE') {
        const text = String(e.content || e.error || '').trim();
        if (text) out.push({ role: 'system', text: `[Antigravity error] ${text.slice(0, 500)}`, tools: [], ts, provider: 'antigravity' });
      } else {
        // PLANNER_RESPONSE carries the reply text; GENERIC steps are tool steps. `thinking` is never read.
        const text = e.type === 'PLANNER_RESPONSE' && typeof e.content === 'string' ? e.content.trim() : '';
        if (text || tools.length) out.push({ role: 'assistant', text, tools, ts, provider: 'antigravity' });
      }
    }
    if (injected.length) ref.injected = injected;
    return out;
  },

  readUsage(ref) {
    /** @type {import('./types').UsageRecord[]} */
    const records = [];
    let question = '';
    for (const e of readJsonl(ref.path)) {
      if (e?.type === 'USER_INPUT') question = cleanUser(e.content).slice(0, 200) || question;
      const input = Number(e?.input_tokens) || 0;
      const output = Number(e?.output_tokens) || 0;
      const cacheRead = Number(e?.cache_read_tokens) || 0;
      if (!e?.model || !(input || output || cacheRead)) continue;
      records.push({ model: String(e.model), ts: e.created_at, question, input, output, cacheRead, cacheWrite5m: 0, cacheWrite1h: 0 });
    }
    return { title: ref.title, records };
  },
};
