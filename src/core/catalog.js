// @ts-check
// Saved handoffs as the panel and search show them: grouped by branch, one entry per session,
// with that session's earlier versions as its history.
//
// Each file's header (session, branch, sources, ...) is cached in .carrycontext/handoffs/index.json
// so the panel doesn't re-read every file. It is only a cache: every read checks it against the
// files' names and modification times and re-reads whatever changed, so it can't go stale, and it
// lives in handoffs/, which is already git-ignored. Shared by the extension and the CLI/hooks, so
// nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const { storeDir } = require('./config');
const { readJson, writeFile, listFiles, mtime } = require('./util');
const { parseSections, isSubstantive } = require('./summarize');
const { isTag } = require('./graph/tags');
const { readHandoffText, logicalName, listArchives, ARCHIVE_DIR, GZ } = require('./pack');

// 2: Meta gained tag, parent, task, taskId, topics and sessionIds (lineage, see docs/LINEAGE.md).
const INDEX_VERSION = 2;
/** The session name of a question moved out of its chat ("Move a Question…"): not a session of its own. */
const MOVED_SESSION = 'Moved question';
const handoffsDir = (cwd) => path.join(storeDir(cwd), 'handoffs');
const indexFile = (cwd) => path.join(handoffsDir(cwd), 'index.json');

/**
 * @typedef {Object} Meta
 * @property {string} session       session title
 * @property {string} description   what was being worked on when it was saved
 * @property {string} goal
 * @property {string} branch        branch name as written in the handoff ('' outside git)
 * @property {string} key           the session(s) it was made from, e.g. "claude:1a2b3c4d"
 * @property {string[]} providers
 * @property {{verified: number, unverified: number, contradicted: number} | null} verification
 * @property {string} tag           the session's lineage tag ("cc-xxxxxx"), '' in handoffs saved before tags
 * @property {string} parent        tag of the session it continues, or ''
 * @property {string} task          tag of the task it belongs to, or ''
 * @property {string} taskId        that task's id in its plan ("T1"), or ''
 * @property {string[]} topics      topic words, without '#'
 * @property {{provider: string, id: string}[]} sessionIds   full session ids, the tagged session first
 *
 * @typedef {{file: string, at: number, description: string, archived?: true}} Version   file: a .md or .md.gz path, or "<archive>#<name>.md" for an archived one (see pack.js)
 * @typedef {{key: string, title: string, description: string, goal: string, providers: string[], at: number, file: string, verification: Meta['verification'], versions: Version[],
 *   tag: string, parent: string, task: string, taskId: string, topics: string[], sessionIds: Meta['sessionIds']}} Session
 * @typedef {{slug: string | null, name: string, at: number, sessions: Session[], archived?: true}} Branch   archived: every handoff of it is in an archive
 */

/**
 * The handoff files in one folder: plain (.md) and compressed (.md.gz). When a handoff is in both
 * (a compression that stopped half way) the plain one counts.
 */
function handoffFiles(dir) {
  const names = listFiles(dir, (n) => n.endsWith('.md') || n.endsWith(GZ));
  const plain = new Set(names.filter((f) => f.endsWith('.md')));
  return names.filter((f) => !f.endsWith(GZ) || !plain.has(f.slice(0, -3)));
}

/**
 * Every saved handoff, newest first, whatever form it is stored in: plain, compressed, or in the
 * archive of a finished branch (listed from the archive's index, without unpacking it). `branch` is
 * the folder name (slug) or null for handoffs saved outside git or before branch support. An
 * archived handoff comes with its `meta`, and its `file` is an address, not a path (see pack.js).
 * @returns {{file: string, branch: string | null, at: number, archived?: true, meta?: Meta}[]}
 */
function listSaved(cwd) {
  const root = handoffsDir(cwd);
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      if (e.name === ARCHIVE_DIR) continue;
      for (const f of handoffFiles(full)) out.push({ file: f, branch: e.name, at: mtime(f) });
    } else if (e.name.endsWith('.md') || e.name.endsWith(GZ)) {
      if (!(e.name.endsWith(GZ) && entries.some((x) => x.name === e.name.slice(0, -3)))) out.push({ file: full, branch: null, at: mtime(full) });
    }
  }
  for (const { slug, archive, entries: archived } of listArchives(root)) {
    for (const x of archived) out.push({ file: `${archive}#${x.file}`, branch: slug, at: x.at, archived: true, meta: x.meta });
  }
  return out.sort((a, b) => b.at - a.at);
}

/**
 * A saved handoff's header fields and goal. Handoffs from older versions may lack fields; the
 * file name ("<provider>-<session>--<description>") fills in for them.
 * @returns {Meta}
 */
function readMeta(text, name) {
  /** @type {Record<string, string>} */
  const fields = {};
  for (const [, key, value] of text.split(/\n## /)[0].matchAll(/^- \*\*([A-Za-z ]+):\*\* (.*)$/gm)) fields[key] ??= value.trim();
  const [prefix, rest = ''] = name.split('--');
  const sources = [...(fields.Sources || '').matchAll(/([a-z][\w-]*) `([^`]+)`/g)];
  const counts = (fields.Verification || '').match(/(\d+) verified, (\d+) unverified, (\d+) contradicted/);
  const goal = (parseSections(text).Goal || '').split('\n').map((l) => l.replace(/^>\s?/, '').trim()).find(Boolean) || '';
  const tagIn = (value) => (value || '').match(/^\S+/)?.[0] || '';
  const task = tagIn(fields.Task);
  return {
    session: fields.Session || prefix.replace(/-/g, ' '),
    description: fields.Description || rest.replace(/-/g, ' '),
    goal: goal.length > 300 ? `${goal.slice(0, 300)}…` : goal,
    branch: fields.Branch || '',
    key: sources.map(([, provider, id]) => `${provider}:${id}`).join('+') || prefix,
    providers: [...new Set(sources.map(([, provider]) => provider))],
    verification: counts ? { verified: Number(counts[1]), unverified: Number(counts[2]), contradicted: Number(counts[3]) } : null,
    tag: isTag(tagIn(fields.Tag)) ? tagIn(fields.Tag) : '',
    parent: isTag(tagIn(fields.Parent)) ? tagIn(fields.Parent) : '',
    task: isTag(task) ? task : '',
    taskId: isTag(task) ? (fields.Task.match(/\(([^)]+)\)/)?.[1] || '') : '',
    topics: (fields.Topics || '').split(/\s+/).filter((w) => /^#[a-z0-9-]+$/.test(w)).map((w) => w.slice(1)),
    sessionIds: [...(fields['Session IDs'] || '').matchAll(/([a-z][\w-]*) `([^`]+)`/g)].map(([, provider, id]) => ({ provider, id })),
  };
}

/**
 * Every saved handoff with its metadata, newest first: from the index where it is current,
 * from the file where it isn't. The index is written back when anything changed.
 */
function load(cwd) {
  const index = readJson(indexFile(cwd), null);
  const current = index?.version === INDEX_VERSION;
  /** @type {Record<string, {at: number, meta: Meta}>} */
  const cached = (current && index.files) || {};
  /** @type {Record<string, {at: number, meta: Meta}>} */
  const files = {};
  let changed = !current;
  const out = listSaved(cwd).map(({ file, branch, at, archived, meta: known }) => {
    // An archive's index already holds the header fields, so those aren't cached again here.
    if (archived && known) return { file, branch, at, meta: known, archived: true };
    const name = logicalName(file);
    const id = branch ? `${branch}/${name}` : name;
    let entry = cached[id];
    // Compressing keeps a file's modification time, up to the last fraction of a millisecond.
    if (!entry || Math.abs(entry.at - at) >= 1) {
      entry = { at, meta: readMeta(readHandoffText(file) || '', name.slice(0, -'.md'.length)) };
      changed = true;
    }
    files[id] = entry;
    return { file, branch, at, meta: entry.meta, archived: false };
  });
  if (Object.keys(cached).length !== Object.keys(files).length) changed = true; // files were removed
  if (changed && out.length) writeFile(indexFile(cwd), JSON.stringify({ version: INDEX_VERSION, files }) + '\n');
  return out;
}

/**
 * Saved handoffs grouped by branch, then by session, both newest first. A session's first
 * version is its latest handoff.
 * @returns {Branch[]}
 */
function catalog(cwd) {
  /** @type {Map<string | null, Branch>} */
  const branches = new Map();
  for (const { file, branch: slug, at, meta, archived } of load(cwd)) {
    let branch = branches.get(slug);
    if (!branch) {
      branch = { slug, name: meta.branch || (slug ? slug.replace(/__/g, '/') : ''), at, sessions: [] };
      branches.set(slug, branch);
    }
    let session = branch.sessions.find((s) => s.key === meta.key);
    if (!session) {
      // Older handoffs were named after replies like "sure"; show the goal for those instead.
      const description = isSubstantive(meta.description) || !meta.goal ? meta.description : meta.goal;
      const { tag, parent, task, taskId, topics, sessionIds } = meta;
      session = { key: meta.key, title: meta.session, description, goal: meta.goal, providers: meta.providers, at, file, verification: meta.verification, versions: [], tag, parent, task, taskId, topics, sessionIds };
      branch.sessions.push(session);
    }
    session.versions.push({ file, at, description: meta.description, ...(archived ? { archived: true } : {}) });
  }
  for (const branch of branches.values()) {
    if (branch.sessions.every((s) => s.versions.every((v) => v.archived))) branch.archived = true;
  }
  return [...branches.values()];
}

/**
 * Keep the newest `keep` versions of each session's handoff on one branch (slug, or null
 * outside git). Every session keeps its latest, so a busy session can't push out the others.
 * Archived versions are left to the storage tiers (storage.js).
 * @returns {string[]}  the files removed, so their lineage nodes can be marked removed too
 */
function pruneHistory(cwd, slug, keep) {
  const branch = catalog(cwd).find((b) => b.slug === slug);
  /** @type {string[]} */
  const removed = [];
  for (const session of branch?.sessions || []) {
    for (const version of session.versions.slice(Math.max(1, keep))) {
      if (version.archived) continue;
      fs.rmSync(version.file, { force: true });
      removed.push(version.file);
    }
  }
  return removed;
}

/**
 * Saved handoffs that contain every word of `query`, in any case, newest first: for each
 * session, the newest version that matches, with the text around the first word.
 * @returns {{branch: Branch, session: Session, file: string, at: number, snippet: string}[]}
 */
function search(cwd, query, limit = 50) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = [];
  if (!words.length) return hits;
  for (const branch of catalog(cwd)) {
    for (const session of branch.sessions) {
      for (const version of session.versions) {
        const text = readHandoffText(version) || '';
        const lower = text.toLowerCase();
        if (!words.every((w) => lower.includes(w))) continue;
        hits.push({ branch, session, file: version.file, at: version.at, snippet: around(text, lower.indexOf(words[0]), words[0].length) });
        break;
      }
    }
  }
  return hits.sort((a, b) => b.at - a.at).slice(0, limit);
}

/** About a line of text around a match, on one line. */
function around(text, i, length) {
  const start = Math.max(0, i - 40);
  const end = Math.min(text.length, i + length + 80);
  return `${start ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

module.exports = { listSaved, readMeta, catalog, pruneHistory, search, MOVED_SESSION };
