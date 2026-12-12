// @ts-check
// The lineage graph in memory: what the records of the log add up to, and every query over it.
// A storage engine (jsonl.js) reads and writes records; this file decides what they mean, so a new
// engine reuses all of it. The record format and its rules are in docs/LINEAGE.md.
//
// Records only accumulate. A node's attributes merge, and the newest `ts` wins for each attribute.
// An edge is stored once per id; an unlink hides it until a newer link; a tombstone hides a node
// until a newer write. Folding the same records in the same order always gives the same graph, so
// a snapshot of a fold plus the records after it is the same as folding everything (except what a
// lean snapshot leaves out of removed nodes, see toJSON).
//
// Handoffs: one node per session, whose keys are every saved version's `handoff:<file>` and whose
// `versions` lists them. Graphs written before that (one node per version) are folded into this
// shape as they load: a handoff node for a session that already has one becomes an alias of it,
// and its key, version, edges and tombstone are carried over (see applyNode).
//
// Nothing in here may import 'vscode'.
const crypto = require('crypto');
const { tagOf } = require('./tags');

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
/** Edges a lean snapshot leaves out when either end is removed: details, not lineage. */
const DETAIL = new Set(['touches', 'on_branch']);
/** The record format. */
const FORMAT = 1;
/** The format of a folded state (toJSON): 1 is T1's full objects, 2 the compact, lean one. */
const STATE_FORMAT = 2;
/** At most this many versions a handoff node lists when the fold builds the list itself. */
const MAX_VERSIONS = 50;

/** The id of an edge; `related` goes either way, so its ends are put in order first. */
function edgeId(from, type, to) {
  const [a, b] = type === 'related' && from > to ? [to, from] : [from, to];
  return `e-${crypto.createHash('sha256').update(`${a}|${type}|${b}`).digest('hex').slice(0, 12)}`;
}

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 2048;
const isIdList = (v) => v === undefined || (Array.isArray(v) && v.every(isId));
const later = (a, b) => (a === undefined || b > a ? b : a);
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
      return isId(r.id) && KINDS.includes(r.kind) && (r.attrs === undefined || isPlain(r.attrs)) && (r.key === undefined || isId(r.key)) && isIdList(r.keys) && isIdList(r.drop) ? 'ok' : 'invalid';
    case 'edge':
      return isId(r.from) && isId(r.to) && EDGE_TYPES.includes(r.type) && r.id === edgeId(r.from, r.type, r.to) ? 'ok' : 'invalid';
    case 'unlink':
      return isId(r.edge) ? 'ok' : 'invalid';
    case 'tombstone':
      return isId(r.id) && (r.file === undefined || isId(r.file)) ? 'ok' : 'invalid';
    default:
      return 'invalid';
  }
}

class Model {
  constructor() {
    /** @type {Map<string, {id: string, kind: NodeKind, keys: string[], attrs: Record<string, any>, attrTs: Record<string, string>, by: By, ts: string, updated: string, aliases?: string[]}>} */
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
    /** The version file each handoff id was first written for, while this fold read its records (never stored). @type {Map<string, string>} */
    this.origin = new Map();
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
    /** The id of a handoff node folded into another → that node's id. @type {Map<string, string>} */
    this.alias = new Map();
    /** A session's tag → its handoff node. @type {Map<string, string>} */
    this.handoffs = new Map();
    for (const e of this.edges.values()) this.indexEdge(e);
    for (const n of this.nodes.values()) {
      this.indexSession(n);
      this.indexHandoff(n);
      for (const a of n.aliases || []) this.alias.set(a, n.id);
    }
  }

  /** The id a node goes by now: a handoff version's own id (from an older graph) is its session's handoff node. */
  resolve(id) {
    return this.alias.get(id) || id;
  }

  indexHandoff(n) {
    const s = n.attrs.session;
    if (n.kind === 'handoff' && typeof s === 'string' && !this.handoffs.has(s)) this.handoffs.set(s, n.id);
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
    } else this.applyTombstone(r);
    return 'ok';
  }

  applyNode(r) {
    let id = this.resolve(r.id);
    let n = this.nodes.get(id);
    // An older graph's handoff version, for a session whose handoff node exists: fold it into that node.
    const home = !n && r.kind === 'handoff' && typeof r.attrs?.session === 'string' ? this.nodes.get(this.handoffs.get(r.attrs.session) || '') : undefined;
    const folded = home?.kind === 'handoff';
    if (folded) {
      n = /** @type {NonNullable<typeof home>} */ (home);
      id = n.id;
      this.alias.set(r.id, id);
      (n.aliases ||= []).push(r.id);
    }
    if (!n) {
      n = { id, kind: r.kind, keys: [], attrs: {}, attrTs: {}, by: r.by, ts: r.ts, updated: r.ts };
      this.nodes.set(id, n);
    } else if (n.kind !== r.kind) {
      this.conflicts.push({ id, reason: `written as a ${n.kind} and as a ${r.kind}` });
      return;
    }
    for (const key of [r.key, ...(r.keys || [])]) {
      if (!key || n.keys.includes(key)) continue;
      const owner = this.byKey.get(key);
      if (owner && owner !== id) this.conflicts.push({ id, reason: `key ${key} already names ${owner}` });
      else {
        n.keys.push(key);
        this.byKey.set(key, id);
      }
    }
    for (const key of r.drop || []) {
      const at = n.keys.indexOf(key);
      if (at < 0 || this.byKey.get(key) !== id) continue;
      n.keys.splice(at, 1);
      this.byKey.delete(key);
    }
    if (!folded) {
      for (const [k, v] of Object.entries(r.attrs || {})) {
        if (n.attrTs[k] === undefined || r.ts >= n.attrTs[k]) {
          n.attrs[k] = v;
          n.attrTs[k] = r.ts;
        }
      }
    }
    if (r.ts > n.updated) n.updated = r.ts;
    if (n.kind === 'handoff') {
      const file = r.attrs?.file;
      // A record in the older shape names one version: add it to the list (newer records carry the list).
      if (typeof file === 'string' && !Array.isArray(r.attrs?.versions)) {
        if (!this.origin.has(r.id)) this.origin.set(r.id, file);
        this.addVersion(n, file, typeof r.attrs?.at === 'string' ? r.attrs.at : '', r.ts);
      }
      this.indexHandoff(n);
    }
    this.indexSession(n);
  }

  /** Add a version to a handoff node's list, newest first, and make the newest its latest. */
  addVersion(n, file, at, ts) {
    const list = (Array.isArray(n.attrs.versions) ? n.attrs.versions : []).filter((v) => v?.file !== file);
    list.push({ file, at });
    list.sort((a, b) => String(b.at).localeCompare(String(a.at)) || String(a.file).localeCompare(String(b.file)));
    const latest = list[0];
    this.setDerived(n, { versions: list.slice(0, MAX_VERSIONS), latest: { ...latest }, file: latest.file, at: latest.at }, ts);
  }

  setDerived(n, attrs, ts) {
    for (const [k, v] of Object.entries(attrs)) {
      n.attrs[k] = v;
      n.attrTs[k] = later(n.attrTs[k], ts);
    }
  }

  /**
   * A tombstone. On a handoff node that lists versions, one naming a version other than the latest
   * (by `file`, or for an older graph's record by the version the id was made for) only takes that
   * version off the list; T7's "archived:" ones change nothing, since an archived handoff still exists.
   */
  applyTombstone(r) {
    const id = this.resolve(r.id);
    const n = this.nodes.get(id);
    if (n?.kind === 'handoff' && Array.isArray(n.attrs.versions) && n.attrs.versions.length) {
      if (r.file === undefined && String(r.reason || '').startsWith('archived:')) return;
      const file = typeof r.file === 'string' ? r.file : this.originOf(r.id, n);
      if (!file) return; // a version no longer listed or known
      if (file !== n.attrs.latest?.file) {
        const list = n.attrs.versions.filter((v) => v?.file !== file);
        if (list.length !== n.attrs.versions.length) this.setDerived(n, { versions: list }, r.ts);
        return;
      }
    }
    const t = this.tombstones.get(id);
    if (!t || r.ts >= t.ts) this.tombstones.set(id, { reason: String(r.reason || ''), by: r.by, ts: r.ts });
  }

  /** The version file a handoff id was made from: its key is "handoff:<file>" and the id that key's tag. */
  originOf(rawId, n) {
    const known = this.origin.get(rawId);
    if (known) return known;
    const key = n.keys.find((k) => k.startsWith('handoff:') && (tagOf(k) === rawId || tagOf(k, 8) === rawId));
    return key ? key.slice('handoff:'.length) : '';
  }

  applyEdge(r) {
    const from = this.resolve(r.from);
    const to = this.resolve(r.to);
    let id = r.id;
    if (from !== r.from || to !== r.to) {
      if (from === to && r.type !== 'root') return; // both ends folded into one node
      id = edgeId(from, r.type, to);
    }
    const e = this.edges.get(id);
    const confidence = typeof r.confidence === 'number' && r.confidence >= 0 && r.confidence <= 1 ? r.confidence : 1;
    if (!e) {
      const [a, b] = r.type === 'related' && from > to ? [to, from] : [from, to];
      const edge = { id, from: a, to: b, type: r.type, by: r.by, confidence, ts: r.ts, user: r.by === 'user' };
      this.edges.set(id, edge);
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
    id = this.resolve(id);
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

  /**
   * Everything a snapshot needs to carry on folding where the log left off, compact (arrays, and an
   * attribute's time only where it differs from the node's newest) and lean: a removed node keeps
   * its id, kind, keys and tombstone (and a handoff node its `session`), but not its other attributes
   * or its `touches` and `on_branch` edges. Every lineage edge stays, so ancestors and descendants
   * never change. byKey, aliases and the indexes are rebuilt from the nodes when it is read.
   */
  toJSON() {
    const removed = (id) => Boolean(this.tombstoneOf(id));
    const nodes = [];
    for (const n of this.nodes.values()) {
      const gone = removed(n.id);
      const attrs = gone ? (n.kind === 'handoff' && n.attrs.session !== undefined ? { session: n.attrs.session } : {}) : n.attrs;
      /** @type {Record<string, string>} */
      const ats = {};
      for (const k of Object.keys(attrs)) if (n.attrTs[k] !== undefined && n.attrTs[k] !== n.updated) ats[k] = n.attrTs[k];
      const row = [n.id, n.kind, n.keys, attrs, ats, n.by, n.ts, n.updated];
      if (n.aliases?.length) row.push(n.aliases);
      nodes.push(row);
    }
    const edges = [];
    const left = new Set();
    for (const e of this.edges.values()) {
      if (DETAIL.has(e.type) && (removed(e.from) || removed(e.to))) {
        left.add(e.id);
        continue;
      }
      edges.push([e.id, e.from, e.to, e.type, e.by, e.confidence, e.ts, e.user ? 1 : 0]);
    }
    const unlinks = [...this.unlinks].filter(([id]) => !left.has(id)).map(([id, u]) => [id, u.ts, u.by, u.user ? 1 : 0]);
    // A tombstone a newer write undid can never count again (a node's newest time only grows).
    const tombstones = [...this.tombstones].filter(([id, t]) => !this.nodes.has(id) || t.ts >= /** @type {any} */ (this.nodes.get(id)).updated).map(([id, t]) => [id, t.reason, t.by, t.ts]);
    return { v: STATE_FORMAT, nodes, edges, unlinks, tombstones, conflicts: this.conflicts, counts: this.counts };
  }

  /**
   * Leave out of this model what toJSON() leaves out of a snapshot, so a process that wrote one
   * holds exactly what a new reader of it gets.
   */
  compact() {
    for (const n of this.nodes.values()) {
      if (!this.tombstoneOf(n.id)) continue;
      const keep = n.kind === 'handoff' && n.attrs.session !== undefined ? ['session'] : [];
      n.attrs = Object.fromEntries(keep.map((k) => [k, n.attrs[k]]));
      n.attrTs = Object.fromEntries(keep.filter((k) => n.attrTs[k] !== undefined).map((k) => [k, n.attrTs[k]]));
    }
    for (const e of [...this.edges.values()]) {
      if (!DETAIL.has(e.type) || !(this.tombstoneOf(e.from) || this.tombstoneOf(e.to))) continue;
      this.edges.delete(e.id);
      this.unlinks.delete(e.id);
    }
    for (const [id, t] of [...this.tombstones]) {
      const n = this.nodes.get(id);
      if (n && t.ts < n.updated) this.tombstones.delete(id);
    }
    this.derive(); // the indexes, as a reader of the snapshot builds them
  }

  /**
   * A state toJSON() wrote, or T1's (format 1: full objects, one handoff node per version), which
   * is turned back into records and folded, so it gets the same shape a replay of its log would.
   * @returns {Model}
   */
  static fromJSON(json) {
    if (isPlain(json) && json.v === 1) return Model.fromLegacy(json);
    if (!isPlain(json) || json.v !== STATE_FORMAT) throw new Error('not a graph state this version can read');
    const m = new Model();
    for (const [id, kind, keys, attrs, ats, by, ts, updated, aliases] of json.nodes) {
      /** @type {Record<string, string>} */
      const attrTs = {};
      for (const k of Object.keys(attrs)) attrTs[k] = ats[k] ?? updated;
      m.nodes.set(id, { id, kind, keys, attrs, attrTs, by, ts, updated, ...(aliases ? { aliases } : {}) });
      for (const key of keys) m.byKey.set(key, id);
    }
    for (const [id, from, to, type, by, confidence, ts, user] of json.edges) m.edges.set(id, { id, from, to, type, by, confidence, ts, user: Boolean(user) });
    m.unlinks = new Map(json.unlinks.map(([id, ts, by, user]) => [id, { ts, by, user: Boolean(user) }]));
    m.tombstones = new Map(json.tombstones.map(([id, reason, by, ts]) => [id, { reason, by, ts }]));
    m.conflicts = json.conflicts;
    m.counts = json.counts;
    m.derive();
    return m;
  }

  /** T1's state: each node, edge, unlink and tombstone as the records that make it, folded in order. */
  static fromLegacy(json) {
    const m = new Model();
    for (const n of json.nodes) {
      const attrTs = n.attrTs || {};
      // One record per distinct time its attributes were written, the first with its first key.
      const times = [...new Set([n.ts, ...Object.keys(n.attrs).map((k) => attrTs[k] || n.updated)])].sort();
      times.forEach((ts, i) => {
        const attrs = Object.fromEntries(Object.entries(n.attrs).filter(([k]) => (attrTs[k] || n.updated) === ts));
        m.apply({ v: FORMAT, op: 'node', id: n.id, kind: n.kind, ...(i === 0 && n.keys[0] ? { key: n.keys[0] } : {}), ...(i === 0 && n.keys.length > 1 ? { keys: n.keys.slice(1) } : {}), attrs, by: i === 0 ? n.by : 'auto', ts });
      });
      if (n.updated > times[times.length - 1]) m.apply({ v: FORMAT, op: 'node', id: n.id, kind: n.kind, attrs: {}, by: 'auto', ts: n.updated });
    }
    for (const e of json.edges) {
      if (e.user && e.by !== 'user') m.apply({ v: FORMAT, op: 'edge', id: e.id, from: e.from, to: e.to, type: e.type, by: 'user', confidence: e.confidence, ts: e.ts });
      m.apply({ v: FORMAT, op: 'edge', id: e.id, from: e.from, to: e.to, type: e.type, by: e.by, confidence: e.confidence, ts: e.ts });
    }
    for (const [edge, u] of json.unlinks) {
      if (u.user && u.by !== 'user') m.apply({ v: FORMAT, op: 'unlink', edge, by: 'user', ts: u.ts });
      m.apply({ v: FORMAT, op: 'unlink', edge, by: u.by, ts: u.ts });
    }
    // Only tombstones still in force: in the log, a newer write that undid one came after it, but
    // here every node is written first, so an undone one would take a version off for good.
    const updated = new Map(json.nodes.map((n) => [n.id, n.updated]));
    for (const [id, t] of json.tombstones) {
      if (updated.has(id) && t.ts < updated.get(id)) continue;
      m.apply({ v: FORMAT, op: 'tombstone', id, reason: t.reason, by: t.by, ts: t.ts });
    }
    m.conflicts = [...(json.conflicts || []), ...m.conflicts.filter((c) => !(json.conflicts || []).some((d) => d.id === c.id && d.reason === c.reason))];
    m.counts = { ...json.counts };
    return m;
  }

  // ── queries ──────────────────────────────────────────────────────────────────────────────────

  /** @returns {Node | undefined} */
  getNode(id) {
    return this.view(this.nodes.get(this.resolve(id)));
  }

  /** The node a key names: "claude:<id>", "plan:<id>", "branch:main", "handoff:<any version's file>"... */
  findByKey(key) {
    return this.view(this.nodes.get(this.resolve(this.byKey.get(key) || key)));
  }

  /** A session's handoff node (by the session's tag). @returns {Node | undefined} */
  handoffOf(session) {
    const id = this.handoffs.get(this.resolve(session));
    return id ? this.view(this.nodes.get(id)) : undefined;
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
      .filter((n) => n && !n.attrs.partialId && typeof n.attrs.sessionId === 'string' && n.attrs.sessionId.startsWith(prefix) && n.attrs.sessionId !== prefix);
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
    id = this.resolve(id);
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
    id = this.resolve(id);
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
    id = this.resolve(id);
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
    id = this.resolve(id);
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

module.exports = { Model, KINDS, EDGE_TYPES, BY, TAGGED, LINEAGE, FORMAT, STATE_FORMAT, MAX_VERSIONS, edgeId, rank, check };
