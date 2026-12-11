// @ts-check
// The lineage graph in memory: what the records of the log add up to, and every query over it.
// A storage engine (jsonl.js) reads and writes records; this file decides what they mean, so a new
// engine reuses all of it. The record format and its rules are in docs/LINEAGE.md.
//
// Records only accumulate. A node's attributes merge, and the newest `ts` wins for each attribute.
// An edge is stored once per id; an unlink hides it until a newer link; a tombstone hides a node
// until a newer write. Folding the same records in the same order always gives the same graph, so
// a snapshot of a fold plus the records after it is the same as folding everything.
//
// Nothing in here may import 'vscode'.
const crypto = require('crypto');

/** @typedef {'session'|'handoff'|'plan'|'task'|'thread'|'branch'|'file'|'commit'|'external'} NodeKind */
/** @typedef {'continues'|'forks'|'merges'|'part_of'|'related'|'touches'|'on_branch'|'handoff_of'|'result_of'|'root'} EdgeType */
/** @typedef {'auto'|'import'|'explicit'|'user'} By */
/**
 * A node as queries return it: a copy, so changing it changes nothing.
 * @typedef {Object} Node
 * @property {string} id                     a tag, or "<kind>:<name>" for branches, files and commits
 * @property {NodeKind} kind
 * @property {string[]} keys                 the keys its tag was made from ("claude:<id>", ...)
 * @property {Record<string, any>} attrs
 * @property {By} by                         who wrote its first record
 * @property {string} ts                     when its first record was written
 * @property {string} updated                when its newest record was written
 * @property {{reason: string, by: By, ts: string}} [tombstone]   set when it was removed (e.g. its handoff archived)
 *
 * @typedef {Object} Edge
 * @property {string} id                     "e-" and 12 hex characters of sha256("from|type|to")
 * @property {string} from
 * @property {string} to
 * @property {EdgeType} type
 * @property {By} by                         of its newest link record
 * @property {number} confidence             0 to 1
 * @property {string} ts                     of its newest link record
 * @property {boolean} [hidden]              unlinked (only returned when asked for)
 */

const KINDS = ['session', 'handoff', 'plan', 'task', 'thread', 'branch', 'file', 'commit', 'external'];
const EDGE_TYPES = ['continues', 'forks', 'merges', 'part_of', 'related', 'touches', 'on_branch', 'handoff_of', 'result_of', 'root'];
/** Who made a record, weakest first: a stronger one may replace a weaker link, never the reverse. */
const BY = ['auto', 'import', 'explicit', 'user'];
/** Kinds whose id is a tag. The others use their key as their id: "branch:main", "file:src/a.js", "commit:<sha>". */
const TAGGED = new Set(['session', 'handoff', 'plan', 'task', 'thread', 'external']);
/** The edges ancestors() and descendants() follow, and which end is the parent: from = child for these... */
const CHILD_TO_PARENT = new Set(['continues', 'forks', 'part_of']);
/** ...and to = child for merges ("from merges into to": `to` carries on from `from`). */
const LINEAGE = ['continues', 'forks', 'merges', 'part_of'];
/** Edges that place a session somewhere (see unplaced()). */
const PLACING = new Set(['continues', 'forks', 'merges', 'part_of', 'related', 'root']);
const FORMAT = 1;

/** The id of an edge; `related` goes either way, so its ends are put in order first. */
function edgeId(from, type, to) {
  const [a, b] = type === 'related' && from > to ? [to, from] : [from, to];
  return `e-${crypto.createHash('sha256').update(`${a}|${type}|${b}`).digest('hex').slice(0, 12)}`;
}

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 2048;
const rank = (by) => BY.indexOf(by);
const newest = (n) => n.attrs.lastAt || n.updated || '';

/**
 * Whether a parsed line is a record this version understands: 'ok', 'unsupported' (a newer format,
 * skipped so an older CarryContext never misreads it) or 'invalid' (skipped and counted).
 * @returns {'ok' | 'unsupported' | 'invalid'}
 */
function check(r) {
  if (!isPlain(r)) return 'invalid';
  if (typeof r.v === 'number' && r.v > FORMAT) return 'unsupported';
  if (r.v !== FORMAT || typeof r.ts !== 'string' || !r.ts || typeof r.by !== 'string') return 'invalid';
  switch (r.op) {
    case 'node':
      return isId(r.id) && KINDS.includes(r.kind) && (r.attrs === undefined || isPlain(r.attrs)) && (r.key === undefined || isId(r.key)) ? 'ok' : 'invalid';
    case 'edge':
      return isId(r.from) && isId(r.to) && EDGE_TYPES.includes(r.type) && r.id === edgeId(r.from, r.type, r.to) ? 'ok' : 'invalid';
    case 'unlink':
      return isId(r.edge) ? 'ok' : 'invalid';
    case 'tombstone':
      return isId(r.id) ? 'ok' : 'invalid';
    default:
      return 'invalid';
  }
}

class Model {
  constructor() {
    /** @type {Map<string, {id: string, kind: NodeKind, keys: string[], attrs: Record<string, any>, attrTs: Record<string, string>, by: By, ts: string, updated: string}>} */
    this.nodes = new Map();
    /** @type {Map<string, {id: string, from: string, to: string, type: EdgeType, by: By, confidence: number, ts: string, user: boolean}>} */
    this.edges = new Map();
    /** Newest unlink of each edge. `user`: the user unlinked it at some point. @type {Map<string, {ts: string, by: By, user: boolean}>} */
    this.unlinks = new Map();
    /** Newest tombstone of each node. @type {Map<string, {reason: string, by: By, ts: string}>} */
    this.tombstones = new Map();
    /** key → id. @type {Map<string, string>} */
    this.byKey = new Map();
    /** Problems the records themselves have (a key naming two ids, a node written with two kinds). @type {{id: string, reason: string}[]} */
    this.conflicts = [];
    /** Lines folded in, and lines skipped. */
    this.counts = { records: 0, invalid: 0, unsupported: 0 };
    this.derive();
  }

  /** Indexes rebuilt from the state above, never stored. */
  derive() {
    /** @type {Map<string, Set<string>>} */
    this.out = new Map();
    /** @type {Map<string, Set<string>>} */
    this.in = new Map();
    /** "<provider>:<first 8 characters of the session id>" → session node ids. @type {Map<string, Set<string>>} */
    this.byPrefix = new Map();
    for (const e of this.edges.values()) this.indexEdge(e);
    for (const n of this.nodes.values()) this.indexSession(n);
  }

  indexEdge(e) {
    for (const [map, end] of [[this.out, e.from], [this.in, e.to]]) {
      let set = /** @type {Map<string, Set<string>>} */ (map).get(end);
      if (!set) /** @type {Map<string, Set<string>>} */ (map).set(end, (set = new Set()));
      set.add(e.id);
    }
  }

  indexSession(n) {
    const { provider, sessionId } = n.attrs;
    if (n.kind !== 'session' || typeof provider !== 'string' || typeof sessionId !== 'string') return;
    const prefix = `${provider}:${sessionId.slice(0, 8)}`;
    if (!this.byPrefix.has(prefix)) this.byPrefix.set(prefix, new Set());
    this.byPrefix.get(prefix)?.add(n.id);
  }

  /** A line that isn't JSON, or isn't a record. */
  skip(reason = 'invalid') {
    this.counts[reason === 'unsupported' ? 'unsupported' : 'invalid']++;
  }

  /**
   * Fold one parsed record in. Never throws: anything it can't use is counted and skipped.
   * @returns {'ok' | 'unsupported' | 'invalid'}
   */
  apply(r) {
    const status = check(r);
    if (status !== 'ok') {
      this.skip(status);
      return status;
    }
    this.counts.records++;
    if (r.op === 'node') this.applyNode(r);
    else if (r.op === 'edge') this.applyEdge(r);
    else if (r.op === 'unlink') {
      const u = this.unlinks.get(r.edge);
      if (!u || r.ts >= u.ts) this.unlinks.set(r.edge, { ts: r.ts, by: r.by, user: Boolean(u?.user) || r.by === 'user' });
      else if (r.by === 'user') u.user = true;
    } else {
      const t = this.tombstones.get(r.id);
      if (!t || r.ts >= t.ts) this.tombstones.set(r.id, { reason: String(r.reason || ''), by: r.by, ts: r.ts });
    }
    return 'ok';
  }

  applyNode(r) {
    let n = this.nodes.get(r.id);
    if (!n) {
      n = { id: r.id, kind: r.kind, keys: [], attrs: {}, attrTs: {}, by: r.by, ts: r.ts, updated: r.ts };
      this.nodes.set(r.id, n);
    } else if (n.kind !== r.kind) {
      this.conflicts.push({ id: r.id, reason: `written as a ${n.kind} and as a ${r.kind}` });
      return;
    }
    if (r.key && !n.keys.includes(r.key)) {
      const owner = this.byKey.get(r.key);
      if (owner && owner !== r.id) this.conflicts.push({ id: r.id, reason: `key ${r.key} already names ${owner}` });
      else {
        n.keys.push(r.key);
        this.byKey.set(r.key, r.id);
      }
    }
    for (const [k, v] of Object.entries(r.attrs || {})) {
      if (n.attrTs[k] === undefined || r.ts >= n.attrTs[k]) {
        n.attrs[k] = v;
        n.attrTs[k] = r.ts;
      }
    }
    if (r.ts > n.updated) n.updated = r.ts;
    this.indexSession(n);
  }

  applyEdge(r) {
    const e = this.edges.get(r.id);
    const confidence = typeof r.confidence === 'number' && r.confidence >= 0 && r.confidence <= 1 ? r.confidence : 1;
    if (!e) {
      const edge = { id: r.id, from: r.from, to: r.to, type: r.type, by: r.by, confidence, ts: r.ts, user: r.by === 'user' };
      this.edges.set(r.id, edge);
      this.indexEdge(edge);
      return;
    }
    if (r.ts >= e.ts) Object.assign(e, { by: r.by, confidence, ts: r.ts });
    if (r.by === 'user') e.user = true;
  }

  // ── state ────────────────────────────────────────────────────────────────────────────────────

  /** Whether an edge is unlinked: its newest unlink is at least as new as its newest link. */
  isHidden(id) {
    const e = this.edges.get(id);
    const u = this.unlinks.get(id);
    return Boolean(e && u && u.ts >= e.ts);
  }

  /** The node's tombstone when no newer record brought it back. */
  tombstoneOf(id) {
    const t = this.tombstones.get(id);
    const n = this.nodes.get(id);
    return t && (!n || t.ts >= n.updated) ? t : undefined;
  }

  /** @returns {Node | undefined} */
  view(n) {
    if (!n) return undefined;
    const t = this.tombstoneOf(n.id);
    return { id: n.id, kind: n.kind, keys: [...n.keys], attrs: structuredClone(n.attrs), by: n.by, ts: n.ts, updated: n.updated, ...(t ? { tombstone: { ...t } } : {}) };
  }

  /** @returns {Edge} */
  edgeView(e, withHidden = false) {
    const out = { id: e.id, from: e.from, to: e.to, type: e.type, by: e.by, confidence: e.confidence, ts: e.ts };
    return withHidden ? { ...out, hidden: this.isHidden(e.id) } : out;
  }

  /** Everything a snapshot needs to carry on folding exactly where the log left off. */
  toJSON() {
    return {
      v: FORMAT,
      nodes: [...this.nodes.values()],
      edges: [...this.edges.values()],
      unlinks: [...this.unlinks],
      tombstones: [...this.tombstones],
      byKey: [...this.byKey],
      conflicts: this.conflicts,
      counts: this.counts,
    };
  }

  /** @returns {Model} */
  static fromJSON(json) {
    if (!isPlain(json) || json.v !== FORMAT) throw new Error('not a graph state this version can read');
    const m = new Model();
    m.nodes = new Map(json.nodes.map((n) => [n.id, n]));
    m.edges = new Map(json.edges.map((e) => [e.id, e]));
    m.unlinks = new Map(json.unlinks);
    m.tombstones = new Map(json.tombstones);
    m.byKey = new Map(json.byKey);
    m.conflicts = json.conflicts;
    m.counts = json.counts;
    m.derive();
    return m;
  }

  // ── queries ──────────────────────────────────────────────────────────────────────────────────

  /** @returns {Node | undefined} */
  getNode(id) {
    return this.view(this.nodes.get(id));
  }

  /** The node a key names: "claude:<id>", "plan:<id>", "branch:main", ... */
  findByKey(key) {
    return this.view(this.nodes.get(this.byKey.get(key) || key));
  }

  /**
   * A session by its provider and id. A full id also finds a session that was imported with only
   * its first 8 characters (partialId), and an 8-character id finds the newest full session it
   * begins. Prefixes are matched only for ids that start with 8 hex digits (Claude Code and Codex
   * UUIDs): other ids, like Gemini's "session-…", share their first 8 characters.
   * @returns {Node | undefined}
   */
  findBySession(provider, id) {
    const exact = this.byKey.get(`${provider}:${id}`);
    if (exact) return this.getNode(exact);
    if (!/^[0-9a-f]{8}/i.test(id)) return undefined;
    const prefix = id.slice(0, 8);
    if (id.length > 8) {
      const partial = this.nodes.get(this.byKey.get(`${provider}:${prefix}`) || '');
      return partial?.attrs.partialId && partial.attrs.sessionId === prefix ? this.view(partial) : undefined;
    }
    const full = [...(this.byPrefix.get(`${provider}:${prefix}`) || [])]
      .map((nid) => this.nodes.get(nid))
      .filter((n) => n && !n.attrs.partialId && n.attrs.sessionId.startsWith(prefix) && n.attrs.sessionId !== prefix);
    return this.view(full.sort((a, b) => newest(b).localeCompare(newest(a)))[0]);
  }

  /**
   * Nodes of one kind (or all), without removed ones unless asked.
   * @param {{kind?: NodeKind, includeTombstoned?: boolean}} [opts]
   * @returns {Node[]}
   */
  nodeList({ kind, includeTombstoned = false } = {}) {
    const out = [];
    for (const n of this.nodes.values()) {
      if (kind && n.kind !== kind) continue;
      if (!includeTombstoned && this.tombstoneOf(n.id)) continue;
      out.push(/** @type {Node} */ (this.view(n)));
    }
    return out;
  }

  /**
   * The edges at a node.
   * @param {string} id
   * @param {{types?: EdgeType[], direction?: 'out' | 'in' | 'both', includeHidden?: boolean}} [opts]
   * @returns {{edge: Edge, direction: 'out' | 'in'}[]}
   */
  edgesAt(id, { types, direction = 'both', includeHidden = false } = {}) {
    const out = [];
    const seen = new Set();
    for (const dir of /** @type {('out' | 'in')[]} */ (['out', 'in'])) {
      for (const eid of (dir === 'out' ? this.out : this.in).get(id) || []) {
        const e = this.edges.get(eid);
        if (!e || seen.has(eid) || (types && !types.includes(e.type)) || (!includeHidden && this.isHidden(eid))) continue;
        // A related edge has no direction: it is found from both ends whichever way it was stored.
        if (direction !== 'both' && dir !== direction && e.type !== 'related') continue;
        seen.add(eid);
        out.push({ edge: this.edgeView(e, includeHidden), direction: dir });
      }
    }
    return out;
  }

  /**
   * The nodes joined to a node, with the edge that joins them. Edges to a node that doesn't exist
   * (only possible in a damaged log) are left out.
   * @param {string} id
   * @param {{types?: EdgeType[], direction?: 'out' | 'in' | 'both', includeHidden?: boolean}} [opts]
   * @returns {{edge: Edge, node: Node, direction: 'out' | 'in'}[]}
   */
  neighbors(id, opts = {}) {
    const out = [];
    for (const { edge, direction } of this.edgesAt(id, opts)) {
      const node = this.getNode(edge.from === id ? edge.to : edge.from); // a root edge leads back to the node itself
      if (node) out.push({ edge, node, direction });
    }
    return out;
  }

  /**
   * Walk the lineage up (parents) or down (children), breadth-first: nearest first, each node
   * once, so a cycle ends the walk instead of looping, and never deeper than `depth`.
   * @param {string} id
   * @param {'up' | 'down'} way
   * @param {{depth?: number, types?: EdgeType[]}} opts
   * @returns {{node: Node, depth: number, edge: Edge}[]}
   */
  walk(id, way, { depth = 10, types = /** @type {EdgeType[]} */ (LINEAGE) } = {}) {
    const out = [];
    const seen = new Set([id]);
    let level = [id];
    for (let d = 1; d <= depth && level.length; d++) {
      const next = [];
      for (const at of level) {
        for (const { edge, direction } of this.edgesAt(at, { types })) {
          if (!LINEAGE.includes(edge.type)) continue;
          // Which end is the parent depends on the edge type (see CHILD_TO_PARENT).
          const upward = CHILD_TO_PARENT.has(edge.type) ? direction === 'out' : direction === 'in';
          if (upward !== (way === 'up')) continue;
          const other = direction === 'out' ? edge.to : edge.from;
          if (seen.has(other)) continue;
          seen.add(other);
          const node = this.getNode(other);
          if (!node) continue;
          out.push({ node, depth: d, edge });
          next.push(other);
        }
      }
      level = next;
    }
    return out;
  }

  /**
   * Sessions related to a session, best first: the same task (2 points), the same branch (1) and
   * shared edited files (up to 3; a file few sessions touch counts more than one every session does).
   * @param {string} id
   * @param {{limit?: number}} [opts]
   * @returns {{node: Node, score: number, reasons: string[]}[]}
   */
  related(id, { limit = 5 } = {}) {
    if (!this.nodes.has(id)) return [];
    /** @type {Map<string, {task: boolean, branch: boolean, files: number, fileScore: number}>} */
    const found = new Map();
    const entry = (sid) => {
      let f = found.get(sid);
      if (!f) found.set(sid, (f = { task: false, branch: false, files: 0, fileScore: 0 }));
      return f;
    };
    const sessionsAt = (target, type) => this.edgesAt(target, { types: [type], direction: 'in' }).map(({ edge }) => edge.from).filter((sid) => sid !== id && this.nodes.get(sid)?.kind === 'session');
    for (const { edge } of this.edgesAt(id, { types: ['part_of'], direction: 'out' })) {
      if (this.nodes.get(edge.to)?.kind === 'task') for (const sid of sessionsAt(edge.to, 'part_of')) entry(sid).task = true;
    }
    for (const { edge } of this.edgesAt(id, { types: ['on_branch'], direction: 'out' })) {
      for (const sid of sessionsAt(edge.to, 'on_branch')) entry(sid).branch = true;
    }
    for (const { edge } of this.edgesAt(id, { types: ['touches'], direction: 'out' })) {
      const others = sessionsAt(edge.to, 'touches');
      const weight = 1 / Math.log2(2 + others.length); // 0.63 when two sessions share it, less the more do
      for (const sid of others) {
        const f = entry(sid);
        f.files++;
        f.fileScore += weight;
      }
    }
    const out = [];
    for (const [sid, f] of found) {
      if (this.tombstoneOf(sid)) continue;
      const node = /** @type {Node} */ (this.getNode(sid));
      const reasons = [f.task && 'same task', f.branch && 'same branch', f.files && `${f.files} shared file${f.files === 1 ? '' : 's'}`].filter(Boolean);
      out.push({ node, score: Math.round(((f.task ? 2 : 0) + (f.branch ? 1 : 0) + Math.min(3, f.fileScore)) * 1000) / 1000, reasons: /** @type {string[]} */ (reasons) });
    }
    return out.sort((a, b) => b.score - a.score || newest(b.node).localeCompare(newest(a.node))).slice(0, limit);
  }

  /**
   * Chats not placed anywhere yet, newest first: sessions, and external chats added by hand (T8),
   * with no visible continues, forks, merges, part_of, related or root edge (either way). A chat
   * whose only link the user removed (an Undo, a rejected guess) is listed again, so every chat is
   * either placed or here; whether to *suggest* a placement for it is placement/record.js's
   * needsPlacement, which never asks about a chat the user decided about.
   * @returns {Node[]}
   */
  unplaced() {
    const out = [];
    for (const n of this.nodes.values()) {
      if ((n.kind !== 'session' && n.kind !== 'external') || this.tombstoneOf(n.id)) continue;
      if (!this.edgesAt(n.id).some(({ edge }) => PLACING.has(edge.type))) out.push(/** @type {Node} */ (this.view(n)));
    }
    return out.sort((a, b) => newest(b).localeCompare(newest(a)));
  }

  /** Edges whose ends don't exist, and how much is in the graph. */
  health() {
    const dangling = [...this.edges.values()].filter((e) => !this.nodes.has(e.from) || !this.nodes.has(e.to)).map((e) => e.id);
    const hidden = [...this.edges.keys()].filter((id) => this.isHidden(id)).length;
    const tombstoned = [...this.nodes.keys()].filter((id) => this.tombstoneOf(id)).length;
    return { nodes: this.nodes.size, edges: this.edges.size, hidden, tombstoned, dangling };
  }
}

module.exports = { Model, KINDS, EDGE_TYPES, BY, TAGGED, LINEAGE, FORMAT, edgeId, rank, check };
