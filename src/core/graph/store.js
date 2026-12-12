// @ts-check
// The lineage graph's only way in: `openGraph(cwd)` returns a GraphStore. Everything that reads or
// writes lineage goes through it, so the storage behind it (an engine, see jsonl.js) can change
// without touching any caller. The graph lives in the shared store, so every story folder (git
// worktree) of a project reads and writes the same one. Formats and rules: docs/LINEAGE.md.
//
// Every method is synchronous. Reads come from the in-memory copy, which the engine refreshes when
// the files change. Writes append one record, and only when it changes something, so saving the
// same session again adds nothing.
//
// Shared by the extension, the CLI, hooks and the MCP server, so nothing in here may import 'vscode'.
const path = require('path');
const { storeDir } = require('../config');
const { withLock } = require('../util');
const { createJsonlEngine, MAX_LINE_BYTES } = require('./jsonl');
const { KINDS, EDGE_TYPES, BY, TAGGED, edgeId, rank } = require('./model');
const { tagOf, isTag, keys: keyOf } = require('./tags');
const { backfill: importExisting } = require('./backfill');

/** @typedef {import('./model').Node} Node */
/** @typedef {import('./model').Edge} Edge */
/** @typedef {import('./model').NodeKind} NodeKind */
/** @typedef {import('./model').EdgeType} EdgeType */
/** @typedef {import('./model').By} By */
/**
 * What a storage engine provides. read() returns the folded graph (a Model) as the storage holds it
 * now; append() stores one record. See "Adding a storage engine" in docs/LINEAGE.md.
 * @typedef {Object} Engine
 * @property {string} name
 * @property {string} lockFile                               locked around one-time work, like the first backfill
 * @property {() => import('./model').Model} read
 * @property {(record: object) => void} append
 * @property {() => {written: boolean, lines: number, bytes: number}} snapshot
 * @property {(opts?: {deep?: boolean}) => any} verify
 * @property {<T>(fn: () => T) => T} [batch]               optional: run fn with appends written in one go
 * @property {<T>(fn: () => T) => T} [locked]              optional: run fn holding lockFile (re-entrant)
 * @property {() => boolean} exists                          whether the graph was ever created here
 * @property {() => void} create                             create it empty
 * @typedef {(dir: string) => Engine} EngineFactory
 */

/** @type {Map<string, EngineFactory>} */
const engines = new Map();

/**
 * Make a storage engine available to openGraph(cwd, {engine: name}).
 * @param {string} name
 * @param {EngineFactory} factory  called with the graph's folder, <store>/graph
 */
function registerEngine(name, factory) {
  engines.set(name, factory);
}
registerEngine('jsonl', (dir) => createJsonlEngine(dir));

const MAX_STRING = 1000;
const MAX_LIST = 50;

/** Attributes as they are stored: JSON values only, long strings and lists cut, undefined left out. */
function cleanAttrs(attrs) {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) throw new Error('Node attributes must be an object.');
  /** @type {Record<string, any>} */
  const out = {};
  const clip = (v) => (typeof v === 'string' && v.length > MAX_STRING ? `${v.slice(0, MAX_STRING - 1)}…` : v);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    out[k] = JSON.parse(JSON.stringify(Array.isArray(v) ? v.slice(0, MAX_LIST).map(clip) : clip(v)));
  }
  return out;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

class GraphStore {
  /** @param {Engine} engine */
  constructor(engine) {
    this.engine = engine;
    /** Problems met while opening the graph (a backfill that failed). @type {string[]} */
    this.warnings = [];
    this.lastTs = '';
  }

  /** The graph as stored now. */
  get model() {
    return this.engine.read();
  }

  /** A timestamp later than this process's previous one, so its own records always keep their order. */
  stamp() {
    let ts = new Date().toISOString();
    if (ts <= this.lastTs) ts = new Date(Date.parse(this.lastTs) + 1).toISOString();
    this.lastTs = ts;
    return ts;
  }

  /**
   * The id a node with this key has, or would get. Tagged kinds get the key's tag; when another
   * node already has that tag, the newer one gets the 8-character tag instead. Branches, files and
   * commits use their key as id.
   * @param {NodeKind} kind
   * @param {string} key
   */
  idFor(kind, key) {
    if (!TAGGED.has(kind)) return key;
    const m = this.model;
    const known = m.byKey.get(key);
    if (known) return known;
    const short = tagOf(key);
    const taken = m.nodes.get(m.resolve(short));
    return !taken || taken.keys.includes(key) ? short : tagOf(key, 8);
  }

  /**
   * Add a node, or add to one. Attributes merge: each one given replaces the stored value, unless
   * `fillOnly`, which only fills in attributes the node doesn't have yet (for imports, which must
   * never undo newer facts). Writes nothing when nothing would change.
   * @param {{kind: NodeKind, key: string, id?: string, attrs?: Record<string, any>, by?: By, fillOnly?: boolean, keys?: string[]}} node
   *   key: what the node is ("claude:<full id>", "plan:<id>", "branch:main", "file:src/a.js"...).
   *   id: a tag already given to this key elsewhere (in plan.json, or a handoff's Tag line). A key
   *   the graph already knows always keeps its id: tags never change.
   *   keys: more keys for the same node (a handoff's other versions), written with it.
   * @returns {Node}
   */
  addNode({ kind, key, id, attrs = {}, by = 'auto', fillOnly = false, keys = [] }) {
    if (!KINDS.includes(kind)) throw new Error(`Unknown node kind "${kind}".`);
    if (typeof key !== 'string' || !key) throw new Error('A node needs a key.');
    if (!TAGGED.has(kind) && !key.startsWith(`${kind}:`)) throw new Error(`A ${kind} node's key starts with "${kind}:".`);
    if (!BY.includes(by)) throw new Error(`Unknown "by": ${by}.`);
    const m = this.model;
    const nodeId = m.resolve(m.byKey.get(key) || (TAGGED.has(kind) && id) || this.idFor(kind, key));
    if (TAGGED.has(kind) && !isTag(nodeId)) throw new Error(`"${nodeId}" is not a tag.`);
    const existing = m.nodes.get(nodeId);
    if (existing && existing.kind !== kind) throw new Error(`${nodeId} is a ${existing.kind}, not a ${kind}.`);
    /** @type {Record<string, any>} */
    const changed = {};
    for (const [k, v] of Object.entries(cleanAttrs(attrs))) {
      if (existing && k in existing.attrs && (fillOnly || same(existing.attrs[k], v))) continue;
      changed[k] = v;
    }
    const newKey = TAGGED.has(kind) && !existing?.keys.includes(key);
    const more = TAGGED.has(kind) ? [...new Set(keys)].filter((k) => k && k !== key && !existing?.keys.includes(k) && (!m.byKey.has(k) || m.resolve(/** @type {string} */ (m.byKey.get(k))) === nodeId)) : [];
    const revive = Boolean(existing && !fillOnly && m.tombstoneOf(nodeId));
    if (existing && !newKey && !more.length && !revive && !Object.keys(changed).length) return /** @type {Node} */ (m.getNode(nodeId));
    const ts = this.stamp();
    const first = { v: 1, op: 'node', id: nodeId, kind, ...(newKey ? { key } : {}), attrs: changed, by, ts };
    this.appendChunked(first, 'keys', more, (rest) => ({ v: 1, op: 'node', id: nodeId, kind, keys: rest, attrs: {}, by, ts: this.stamp() }));
    return /** @type {Node} */ (this.model.getNode(nodeId));
  }

  /**
   * Append `record` with `list` as its `field`, as many items as keep the line under the limit, and
   * the rest in more records made by `next(items)`.
   */
  appendChunked(record, field, list, next) {
    const items = [...list];
    let rec = record;
    for (let first = true; ; first = false) {
      const take = [];
      let bytes = Buffer.byteLength(JSON.stringify(rec)) + field.length + 8;
      while (items.length) {
        const size = Buffer.byteLength(JSON.stringify(items[0])) + 1;
        if (bytes + size >= MAX_LINE_BYTES - 64) break;
        bytes += size;
        take.push(items.shift());
      }
      if (!take.length && items.length && !first) throw new Error(`A lineage record must stay under ${MAX_LINE_BYTES} bytes.`);
      this.engine.append(take.length ? { ...rec, [field]: take } : rec);
      if (!items.length) return;
      rec = next([]);
    }
  }

  /**
   * A session's handoff node: the one node that stands for all its saved handoffs.
   * @param {string} session  the session's tag
   * @returns {Node | undefined}
   */
  handoffOf(session) {
    return this.model.handoffOf(session);
  }

  /**
   * Take versions off a handoff node, when their files were deleted: they leave its `versions` list
   * and their `handoff:<file>` keys. When the latest one is among them, the whole node is removed
   * (tombstoned) instead, since nothing of the session's handoffs is left to open.
   * @param {string} id  the handoff node
   * @param {string[]} files  versions, relative to the store as recorded ("handoffs/<branch>/<name>.md")
   * @param {{reason: string, by?: By}} opts
   * @returns {number} how many of the files the node still listed or answered to
   */
  removeVersions(id, files, { reason, by = 'auto' }) {
    if (!BY.includes(by)) throw new Error(`Unknown "by": ${by}.`);
    const n = this.model.getNode(id);
    if (!n || n.kind !== 'handoff' || !files.length) return 0;
    const gone = new Set(files);
    const listed = Array.isArray(n.attrs.versions) ? n.attrs.versions : [];
    const versions = listed.filter((v) => !gone.has(v?.file));
    const drop = files.map((f) => keyOf.handoff(f)).filter((k) => n.keys.includes(k));
    const count = files.filter((f) => listed.some((v) => v?.file === f) || n.keys.includes(keyOf.handoff(f))).length;
    const latest = n.attrs.latest?.file ?? n.attrs.file;
    if (versions.length !== listed.length || drop.length) {
      const record = { v: 1, op: 'node', id: n.id, kind: 'handoff', attrs: versions.length === listed.length ? {} : { versions }, reason: String(reason || ''), by, ts: this.stamp() };
      this.appendChunked(record, 'drop', drop, () => ({ v: 1, op: 'node', id: n.id, kind: 'handoff', attrs: {}, reason: String(reason || ''), by, ts: this.stamp() }));
    }
    // After the record above, which would otherwise count as a newer write that brings the node back.
    if (gone.has(latest) && !n.tombstone) {
      this.engine.append({ v: 1, op: 'tombstone', id: n.id, file: latest, reason: String(reason || ''), by, ts: this.stamp() });
      return Math.max(count, 1);
    }
    return count;
  }

  /**
   * Run fn with every write it makes folded in memory and appended in one go at the end (the first
   * import writes tens of thousands of records). Reads inside fn see the writes already.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  batch(fn) {
    return this.engine.batch ? this.engine.batch(fn) : fn();
  }

  /**
   * Link two nodes. An edge is stored once: adding it again writes nothing, unless a stronger
   * `by` (auto < import < explicit < user) confirms it. An edge the user unlinked comes back only
   * when the user links it again: then this returns null.
   * @param {{from: string, to: string, type: EdgeType, by?: By, confidence?: number}} edge
   * @returns {Edge | null}
   */
  addEdge({ from, to, type, by = 'auto', confidence = 1 }) {
    if (!EDGE_TYPES.includes(type)) throw new Error(`Unknown edge type "${type}".`);
    if (!BY.includes(by)) throw new Error(`Unknown "by": ${by}.`);
    if (typeof confidence !== 'number' || !(confidence >= 0 && confidence <= 1)) throw new Error('confidence is a number from 0 to 1.');
    if (type === 'root' ? from !== to : from === to) throw new Error(type === 'root' ? 'A root edge goes from a session to itself.' : 'An edge joins two different nodes.');
    const m = this.model;
    [from, to] = [m.resolve(from), m.resolve(to)];
    if (type !== 'root' && from === to) throw new Error('An edge joins two different nodes.');
    const [a, b] = type === 'related' && from > to ? [to, from] : [from, to];
    for (const end of [a, b]) if (!m.nodes.has(end)) throw new Error(`No node ${end} in the lineage graph.`);
    const id = edgeId(a, type, b);
    const e = m.edges.get(id);
    if (e) {
      if (m.isHidden(id)) {
        if (m.unlinks.get(id)?.by === 'user' && by !== 'user') return null;
      } else if (rank(by) <= rank(e.by)) {
        return m.edgeView(e);
      }
    }
    this.engine.append({ v: 1, op: 'edge', id, from: a, to: b, type, by, confidence, ts: this.stamp() });
    const added = this.model.edges.get(id);
    return added ? this.model.edgeView(added) : null;
  }

  /**
   * Hide an edge. Its line stays in the log; linking it again later shows it again.
   * @param {string} id  the edge's id
   * @param {{by?: By}} [opts]
   * @returns {boolean} false when there is no such visible edge
   */
  unlink(id, { by = 'user' } = {}) {
    if (!BY.includes(by)) throw new Error(`Unknown "by": ${by}.`);
    const m = this.model;
    if (!m.edges.has(id) || m.isHidden(id)) return false;
    this.engine.append({ v: 1, op: 'unlink', edge: id, by, ts: this.stamp() });
    return true;
  }

  /**
   * Mark a node removed (for example when its handoff is archived). It stays in the graph so
   * lineage through it still connects, with `tombstone` set; a newer write brings it back.
   * @param {string} id
   * @param {{reason: string, by?: By}} opts
   * @returns {boolean} false when there is no such node, or it is removed already
   */
  tombstone(id, { reason, by = 'auto' }) {
    if (!BY.includes(by)) throw new Error(`Unknown "by": ${by}.`);
    const m = this.model;
    id = m.resolve(id);
    const n = m.nodes.get(id);
    if (!n || m.tombstoneOf(id)) return false;
    // On a handoff node, a tombstone without `file` would mean one version (see Model.applyTombstone): name the latest.
    const file = n.kind === 'handoff' && typeof n.attrs.latest?.file === 'string' ? { file: n.attrs.latest.file } : {};
    this.engine.append({ v: 1, op: 'tombstone', id, ...file, reason: String(reason || ''), by, ts: this.stamp() });
    return true;
  }

  /** @param {string} id  @returns {Node | undefined} */
  getNode(id) {
    return this.model.getNode(id);
  }

  /** @param {string} key  @returns {Node | undefined} */
  findByKey(key) {
    return this.model.findByKey(key);
  }

  /**
   * A session by provider and id: a full id, or the 8-character prefix saved handoffs show.
   * @param {string} provider @param {string} id @returns {Node | undefined}
   */
  findBySession(provider, id) {
    return this.model.findBySession(provider, id);
  }

  /**
   * @param {string} id
   * @param {{types?: EdgeType[], direction?: 'out' | 'in' | 'both', includeHidden?: boolean}} [opts]
   * @returns {{edge: Edge, node: Node, direction: 'out' | 'in'}[]}
   */
  neighbors(id, opts) {
    return this.model.neighbors(id, opts);
  }

  /**
   * Parents, grandparents and so on, nearest first, along continues, forks, merges and part_of.
   * @param {string} id
   * @param {{depth?: number, types?: EdgeType[]}} [opts]  depth defaults to 10
   * @returns {{node: Node, depth: number, edge: Edge}[]}
   */
  ancestors(id, opts = {}) {
    return this.model.walk(id, 'up', opts);
  }

  /**
   * Children, grandchildren and so on, nearest first.
   * @param {string} id
   * @param {{depth?: number, types?: EdgeType[]}} [opts]
   * @returns {{node: Node, depth: number, edge: Edge}[]}
   */
  descendants(id, opts = {}) {
    return this.model.walk(id, 'down', opts);
  }

  /**
   * @param {string} id
   * @param {{limit?: number}} [opts]
   * @returns {{node: Node, score: number, reasons: string[]}[]}
   */
  related(id, opts) {
    return this.model.related(id, opts);
  }

  /** @returns {Node[]} */
  unplaced() {
    return this.model.unplaced();
  }

  /**
   * @param {{kind?: NodeKind, includeTombstoned?: boolean}} [opts]
   * @returns {Node[]}
   */
  nodes(opts) {
    return this.model.nodeList(opts);
  }

  /**
   * What loading skips or can't trust, by line; see jsonl.js. `deep` also replays the log's
   * compressed segments and checks that none is missing, damaged or out of place.
   * @param {{deep?: boolean}} [opts]
   */
  verify(opts) {
    return { ...this.engine.verify(opts), warnings: [...this.warnings] };
  }

  /** Fold the log into the snapshot now (it also happens by itself as the log grows). */
  snapshot() {
    return this.engine.snapshot();
  }
}

/** One store per graph folder and engine, shared by every caller in the process. */
/** @type {Map<string, GraphStore>} */
const opened = new Map();

/** Where a project's graph lives: <store>/graph, in the main folder's .carrycontext. */
const graphDir = (cwd) => path.join(storeDir(cwd), 'graph');

/**
 * The project's lineage graph. The first time it is opened, saved handoffs and plans are imported
 * (see backfill.js), once, by one process.
 * @param {string} cwd
 * @param {{engine?: string, backfill?: boolean}} [opts]
 * @returns {GraphStore}
 */
function openGraph(cwd, { engine = 'jsonl', backfill = true } = {}) {
  const dir = graphDir(cwd);
  const id = `${engine}:${dir}`;
  let graph = opened.get(id);
  if (!graph) {
    const make = engines.get(engine);
    if (!make) throw new Error(`No lineage storage engine "${engine}".`);
    graph = new GraphStore(make(dir));
    opened.set(id, graph);
  }
  if (backfill && !graph.engine.exists()) firstOpen(graph, cwd);
  return graph;
}

/** Import what the project already has, then create the graph, so this happens only once. */
function firstOpen(graph, cwd) {
  const locked = graph.engine.locked || ((fn) => withLock(graph.engine.lockFile, fn));
  locked(() => {
    if (graph.engine.exists()) return; // another process did it while this one waited
    try {
      graph.batch(() => importExisting(graph, cwd));
    } catch (e) {
      graph.warnings.push(`Importing saved handoffs and plans failed: ${e.message}`);
    } finally {
      graph.engine.create();
    }
    void graph.model; // a big import is snapshotted (and the log rotated) now, while the lock is held
  });
}

module.exports = { openGraph, registerEngine, graphDir, GraphStore };
