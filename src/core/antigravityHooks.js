// @ts-check
// Antigravity integration. Its plugin's SessionStart and Stop hooks run
// `carrycontext hook antigravity <event>` with Antigravity's payload on stdin:
//  - SessionStart puts the active handoff into the new chat (injectSteps) and records which project
//    the conversation belongs to (transcripts carry no folder);
//  - Stop spools a trimmed copy of the payload and hands it to a detached worker, which updates the
//    handoff under the project's state lock. The hook itself returns at once.
// Every reply is valid for Antigravity, so a failure never blocks a chat turn. The payload's
// lastUserInput (the user's message) is never stored or logged: only the fields in KEEP are.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { paths, updateHandoff, activateBranch } = require('./handoff');
const { readJson, readText, writeFile, withLock, withLockAsync, mtime, ensureDir, listFiles } = require('./util');
const { sanitize } = require('./sanitize');
const { openGraph } = require('./graph/store');
const antigravity = require('../providers/antigravity');

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PAYLOAD_BYTES = 256 * 1024; // real payloads are about a kilobyte
const MAX_INJECT_CHARS = 6000;
const MAX_INDEX_ENTRIES = 2000;
/** The payload fields the worker needs. Everything else, lastUserInput above all, is dropped. */
const KEEP = ['conversationId', 'rootConversationId', 'cwd', 'workspacePaths', 'continuationActive', 'terminationReason', 'hookEventName'];

/** Where chats with no project folder keep their handoffs: the same .carrycontext/ layout. */
const globalStoreRoot = () => path.join(os.homedir(), '.carrycontext', 'global');

const isInside = (parent, child) => {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

/**
 * The project a conversation works in: the first workspace folder (else cwd) that is a real folder
 * and not /, the home folder, or CarryContext's and Antigravity's own data. Otherwise the global
 * store. isGlobal is decided here only, so the two can never disagree.
 * @returns {{cwd: string, isGlobal: boolean}}
 */
function resolveProject(payload) {
  const home = os.homedir();
  const notProjects = [path.join(home, '.carrycontext'), path.join(home, '.gemini', 'antigravity', 'brain'), path.join(home, '.gemini', 'config')];
  const candidates = [...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []), payload?.cwd];
  for (const c of candidates) {
    if (typeof c !== 'string' || !path.isAbsolute(c)) continue;
    const dir = path.resolve(c);
    if (dir === path.parse(dir).root || dir === home || notProjects.some((x) => isInside(x, dir))) continue;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    return { cwd: dir, isGlobal: false };
  }
  const root = globalStoreRoot();
  ensureDir(root);
  return { cwd: root, isGlobal: true };
}

const validId = (v) => (typeof v === 'string' && SAFE_ID.test(v) ? v : undefined);

/** Remember which project a conversation belongs to, and the conversation it was forked from. */
function recordSession(payload, project) {
  const id = validId(payload?.conversationId);
  if (!id) return;
  const root = validId(payload.rootConversationId);
  const file = antigravity.indexFile();
  withLock(file, () => {
    const data = readJson(file, {});
    const index = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    index[id] = { cwd: project.cwd, isGlobal: project.isGlobal, updatedAt: Date.now(), ...(root && root !== id ? { rootConversationId: root } : {}) };
    const ids = Object.keys(index);
    if (ids.length > MAX_INDEX_ENTRIES) {
      ids.sort((a, b) => (index[b]?.updatedAt || 0) - (index[a]?.updatedAt || 0)).slice(MAX_INDEX_ENTRIES).forEach((k) => delete index[k]);
    }
    writeFile(file, JSON.stringify(index, null, 2) + '\n');
  });
}

/** The payload, or {} when stdin is empty, too large or not JSON. */
function readPayload(fd = 0) {
  try {
    const raw = fs.readFileSync(fd);
    if (raw.length > MAX_PAYLOAD_BYTES) return {};
    const data = JSON.parse(raw.toString('utf8') || '{}');
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

const trimmed = (payload) => Object.fromEntries(KEEP.filter((k) => payload[k] !== undefined).map((k) => [k, payload[k]]));

/**
 * SessionStart: switch to the checked-out branch's handoff and return it for injection.
 * @param {object} payload
 * @param {(cwd: string) => import('./config').Config} loadConfig
 */
function sessionStart(payload, loadConfig) {
  const project = resolveProject(payload);
  recordSession(payload, project);
  const config = loadConfig(project.cwd);
  try {
    activateBranch(project.cwd, config);
  } catch {
    // no branch handoff yet: the shared one is used
  }
  const doc = readText(paths(project.cwd).handoff);
  if (!doc || !doc.trim()) return {};
  const body = doc.length > MAX_INJECT_CHARS ? `${doc.slice(0, MAX_INJECT_CHARS)}\n\n… [truncated: call the CarryContext MCP tool get_handoff for the rest]` : doc;
  const text = sanitize(body, { cwd: project.cwd, redact: config.redact }).text + mcpProjectLine(project);
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

/**
 * Antigravity runs one CarryContext MCP server for every project, so the model has to name this
 * one: the same name the server gives it (see `carrycontext mcp --antigravity`).
 */
function mcpProjectLine(project) {
  if (project.isGlobal) return '';
  try {
    const { resolveProjects } = require('../mcp/projects');
    const root = globalStoreRoot();
    const projects = resolveProjects(root, [...require('./config').loadConfig(root).mcp.allowedProjects, ...antigravity.recentProjects(90)]);
    const real = fs.realpathSync(project.cwd);
    const found = projects.find((p) => !p.home && (p.cwd === project.cwd || p.cwd === real));
    return found ? `\n\n_CarryContext MCP tools: pass \`project: "${found.name}"\` for this folder._` : '';
  } catch {
    return '';
  }
}

const spoolDir = (cwd) => path.join(paths(cwd).inbox, 'antigravity'); // apart from Claude's inbox files

/**
 * Stop: write the trimmed payload to the project's inbox and start a detached worker on it.
 * @param {object} payload
 * @param {string} cliPath  bin/carrycontext.js
 * @returns {string | null} the spooled file
 */
function spoolStop(payload, cliPath) {
  if (!validId(payload?.conversationId) || payload.continuationActive === true) return null;
  const project = resolveProject(payload);
  const file = path.join(spoolDir(project.cwd), `${Date.now()}-${process.pid}.json`);
  writeFile(file, JSON.stringify(trimmed(payload)) + '\n');
  const log = fs.openSync(path.join(paths(project.cwd).dir, 'hook.log'), 'a');
  try {
    spawn(process.execPath, [cliPath, 'hook', 'antigravity', 'Stop', '--payload', file], { detached: true, stdio: ['ignore', log, log], env: process.env }).unref();
  } finally {
    fs.closeSync(log);
  }
  return file;
}

/** Link a forked conversation to the one it came from: an automatic edge the user can unlink. */
function linkFork(cwd, id, rootId) {
  if (!rootId || rootId === id) return;
  try {
    const graph = openGraph(cwd);
    const child = graph.findBySession('antigravity', id);
    const parent = graph.findBySession('antigravity', rootId);
    if (child && parent && child.id !== parent.id) graph.addEdge({ from: child.id, to: parent.id, type: 'continues', by: 'auto', confidence: 0.7 });
  } catch {
    // lineage is best-effort; the handoff is already written
  }
}

/**
 * The worker: claim a spooled payload and update that project's handoff from the conversation.
 * The transcript path is built from the conversation id; the payload's transcriptPath is not used.
 * @param {string} spooled
 * @param {{loadConfig: (cwd: string) => import('./config').Config, getApiKey: (provider: string) => Promise<string | undefined>}} deps
 */
async function processStop(spooled, { loadConfig, getApiKey }) {
  const claimed = `${spooled}.working`;
  try {
    fs.renameSync(spooled, claimed);
  } catch {
    return null; // another worker took it
  }
  try {
    const payload = readJson(claimed, {});
    const id = validId(payload.conversationId);
    if (!id) return { ignored: 'no valid conversation id' };
    const project = resolveProject(payload);
    recordSession(payload, project);
    const transcript = antigravity.transcriptFile(id);
    if (!fs.existsSync(transcript)) return { ignored: 'transcript not found' };
    const config = loadConfig(project.cwd);
    const reason = typeof payload.terminationReason === 'string' ? payload.terminationReason.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) : '';
    const ref = { provider: 'antigravity', id, path: transcript, updatedAt: mtime(transcript) };
    const res = await withLockAsync(paths(project.cwd).state, () =>
      updateHandoff({ cwd: project.cwd, sessions: [{ adapter: antigravity, ref }], trigger: `antigravity:Stop${reason ? ':' + reason : ''}`, config, getApiKey }),
    );
    linkFork(project.cwd, id, validId(payload.rootConversationId));
    return { ...res, cwd: project.cwd, isGlobal: project.isGlobal };
  } finally {
    fs.rmSync(claimed, { force: true });
  }
}

/** Spooled payloads a worker never got to (no Node runtime, machine asleep). */
const pendingStops = (cwd) => listFiles(spoolDir(cwd), (f) => f.endsWith('.json'));

module.exports = { resolveProject, recordSession, readPayload, sessionStart, spoolStop, processStop, pendingStops, globalStoreRoot, KEEP };
