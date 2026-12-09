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
const { createJsonlEngine } = require('./jsonl');
const { KINDS, EDGE_TYPES, BY, TAGGED, edgeId, rank } = require('./model');
const { tagOf, isTag } = require('./tags');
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
 * @property {() => any} verify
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
    const taken = m.nodes.get(short);
    return !taken || taken.keys.includes(key) ? short : tagOf(key, 8);
  }

  /**
   * Add a node, or add to one. Attributes merge: each one given replaces the stored value, unless
   * `fillOnly`, which only fills in attributes the node doesn't have yet (for imports, which must
   * never undo newer facts). Writes nothing when nothing would change.
   * @param {{kind: NodeKind, key: string, id?: string, attrs?: Record<string, any>, by?: By, fillOnly?: boolean}} node
   *   key: what the node is ("claude:<full id>", "plan:<id>", "branch:main", "file:src/a.js"...).
   *   id: a tag already given to this key elsewhere (in plan.json, or a handoff's Tag line). A key
   *   the graph already knows always keeps its id: tags never change.
   * @returns {Node}
   */
  addNode({ kind, key, id, attrs = {}, by = 'auto', fillOnly = false }) {
    if (!KINDS.includes(kind)) throw new Error(`Unknown node kind "${kind}".`);
    if (typeof key !== 'string' || !key) throw new Error('A node needs a key.');
    if (!TAGGED.has(kind) && !key.startsWith(`${kind}:`)) throw new Error(`A ${kind} node's key starts with "${kind}:".`);
    if (!BY.includes(by)) throw new Error(`Unknown "by": ${by}.`);
    const m = this.model;
    const nodeId = m.byKey.get(key) || (TAGGED.has(kind) && id) || this.idFor(kind, key);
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
    const revive = Boolean(existing && !fillOnly && m.tombstoneOf(nodeId));
    if (existing && !newKey && !revive && !Object.keys(changed).length) return /** @type {Node} */ (m.getNode(nodeId));
    this.engine.append({ v: 1, op: 'node', id: nodeId, kind, ...(newKey ? { key } : {}), attrs: changed, by, ts: this.stamp() });
    return /** @type {Node} */ (this.model.getNode(nodeId));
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
    const [a, b] = type === 'related' && from > to ? [to, from] : [from, to];
    const m = this.model;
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
    if (!m.nodes.has(id) || m.tombstoneOf(id)) return false;
    this.engine.append({ v: 1, op: 'tombstone', id, reason: String(reason || ''), by, ts: this.stamp() });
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

  /** What loading skips or can't trust, by line; see jsonl.js. */
  verify() {
    return { ...this.engine.verify(), warnings: [...this.warnings] };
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
  withLock(graph.engine.lockFile, () => {
    if (graph.engine.exists()) return; // another process did it while this one waited
    try {
      importExisting(graph, cwd);
    } catch (e) {
      graph.warnings.push(`Importing saved handoffs and plans failed: ${e.message}`);
    } finally {
      graph.engine.create();
    }
  });
}

module.exports = { openGraph, registerEngine, graphDir, GraphStore };
