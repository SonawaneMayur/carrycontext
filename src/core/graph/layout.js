// @ts-check
// Lineage as a git-graph: which row and which lane each node sits in, and the path each edge takes.
// The panel (src/lineageView.js) draws what this returns; nothing here knows about VS Code, the
// DOM or the disk, so it is tested on its own.
//
// Rows run newest first (row 0 is the newest), and a child is always above its parents. Lanes are
// columns: one per branch, one per plan, and one per task that has no branch of its own (a task
// with a branch shares that branch's lane, so its sessions continue the task's line). A lane is
// taken from its first node down to the row where its last edge lands in another lane, and is then
// free for the next branch, as in git graph. A cycle can't be drawn top to bottom, so one edge of
// it is marked `back` and drawn dashed; nothing ever follows it.
//
// Nothing in here may import 'vscode'.

/** The edges that make lineage: the ones GraphStore.ancestors() and descendants() follow. */
const LINEAGE_EDGES = ['continues', 'forks', 'merges', 'part_of'];
/** What the lineage view shows. Branches, files, commits and handoffs are details of these. */
const SHOWN_KINDS = ['session', 'task', 'plan', 'thread', 'external'];
const EDGE_KIND = { continues: 'continue', forks: 'fork', merges: 'merge', part_of: 'part_of' };
const FOCUS_DEPTH = 2;
const UNPLACED = 'unplaced';

/**
 * @typedef {import('./model').Node} Node
 * @typedef {import('./model').Edge} Edge
 * @typedef {{id: string, kind: string, attrs?: Record<string, any>, ts?: string, updated?: string}} LayoutNode
 *   the part of a Node the layout reads; a "stub" (kind 'stub', attrs.anchor and attrs.direction) stands for hidden nodes
 * @typedef {{id?: string, from: string, to: string, type: string}} LayoutEdge
 *
 * @typedef {Object} Row
 * @property {string} id
 * @property {string} kind
 * @property {number} row     0 is the newest
 * @property {number} lane    the column
 * @property {string} laneKey
 * @property {number} time    ms since the epoch, 0 when the node has no time
 * @property {boolean} [unplaced]
 *
 * @typedef {Object} Lane
 * @property {string} key
 * @property {string} label
 * @property {'branch' | 'plan' | 'task' | 'unplaced' | string} kind
 * @property {number} index   the column
 * @property {number} start   first row
 * @property {number} end     last row (including the line down to where it joins another lane)
 *
 * @typedef {Object} Path
 * @property {string} id
 * @property {string} type
 * @property {'continue' | 'fork' | 'merge' | 'part_of'} kind
 * @property {string} child
 * @property {string} parent
 * @property {boolean} back          part of a cycle: drawn dashed, never followed
 * @property {[number, number][]} points   [column, row] pairs from the child to the parent
 * @property {number} top            the first row it touches
 * @property {number} bottom         the last row it touches
 */

/** The row-order time of a node: when the session last ran, or the plan was made, or it was written. */
function timeOf(/** @type {LayoutNode} */ n) {
  const a = n.attrs || {};
  for (const v of [a.lastAt, a.firstAt, a.created, n.ts, n.updated]) {
    const t = Date.parse(v || '');
    if (!Number.isNaN(t)) return t;
  }
  return 0;
}

const branchLane = (/** @type {string | undefined} */ b) => ({ key: `branch:${b || ''}`, label: b || '(no branch)', kind: 'branch' });

/** The lane a node belongs to: its branch, its plan, or its own for a task without a branch. */
function laneOf(/** @type {LayoutNode} */ n, /** @type {Map<string, LayoutNode>} */ byId) {
  const a = n.attrs || {};
  if (n.kind === 'plan') return { key: `plan:${n.id}`, label: String(a.title || a.planId || n.id), kind: 'plan' };
  if (n.kind === 'task') return a.branch ? branchLane(a.branch) : { key: `task:${n.id}`, label: [a.taskId, a.title].filter(Boolean).join(' ') || n.id, kind: 'task' };
  if (n.kind === 'session') return branchLane(a.branch);
  if (n.kind === 'stub') {
    const anchor = byId.get(a.anchor);
    return anchor ? laneOf(anchor, byId) : branchLane(undefined);
  }
  return { key: `${n.kind}:${n.id}`, label: String(a.title || a.name || n.id), kind: n.kind };
}

/** The ends of a lineage edge: `merges` runs from the branch that is merged to the one that carries on. */
const ends = (/** @type {LayoutEdge} */ e) => (e.type === 'merges' ? { child: e.to, parent: e.from } : { child: e.from, parent: e.to });

/**
 * Mark the edges that close a cycle (found by depth-first search from the child up), so the
 * rest can be ordered. Deterministic: nodes are started in id order.
 * @param {string[]} ids
 * @param {{child: string, parent: string, back: boolean}[]} list
 */
function markBackEdges(ids, list) {
  /** @type {Map<string, typeof list>} */
  const up = new Map();
  for (const e of list) (up.get(e.child) || up.set(e.child, []).get(e.child) || []).push(e);
  /** @type {Map<string, 1 | 2>} 1: on the current path, 2: finished */
  const state = new Map();
  for (const start of [...ids].sort()) {
    if (state.has(start)) continue;
    const stack = [{ id: start, i: 0 }];
    state.set(start, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const edges = up.get(top.id) || [];
      if (top.i >= edges.length) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const e = edges[top.i++];
      const s = state.get(e.parent);
      if (s === 1) e.back = true;
      else if (!s) {
        state.set(e.parent, 1);
        stack.push({ id: e.parent, i: 0 });
      }
    }
  }
}

/** A binary heap of ids, best first by `before`. */
class Heap {
  constructor(/** @type {(a: string, b: string) => boolean} */ before) {
    this.before = before;
    /** @type {string[]} */
    this.items = [];
  }
  get size() {
    return this.items.length;
  }
  push(/** @type {string} */ id) {
    const a = this.items;
    a.push(id);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.before(a[i], a[p])) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }
  pop() {
    const a = this.items;
    const top = a[0];
    const last = /** @type {string} */ (a.pop());
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let best = i;
        if (l < a.length && this.before(a[l], a[best])) best = l;
        if (r < a.length && this.before(a[r], a[best])) best = r;
        if (best === i) break;
        [a[i], a[best]] = [a[best], a[i]];
        i = best;
      }
    }
    return top;
  }
}

/**
 * Lay a subgraph out.
 *
 * `unplaced` names sessions nothing places yet (GraphStore.unplaced()); those that have no lineage
 * edge in this subgraph go in their own lane at the bottom, after every other row.
 *
 * @param {LayoutNode[]} nodes
 * @param {LayoutEdge[]} edges   other edge types (touches, on_branch, ...) are ignored
 * @param {{unplaced?: Iterable<string>}} [opts]
 * @returns {{rows: Row[], lanes: Lane[], edges: Path[], width: number}}
 */
function layout(nodes, edges, { unplaced = [] } = {}) {
  /** @type {Map<string, LayoutNode>} */
  const byId = new Map();
  for (const n of nodes) byId.set(n.id, n);

  /** @type {{id: string, type: string, child: string, parent: string, back: boolean}[]} */
  const list = [];
  const seen = new Set();
  for (const e of edges) {
    if (!LINEAGE_EDGES.includes(e.type)) continue;
    const { child, parent } = ends(e);
    const key = `${child}|${parent}|${e.type}`;
    if (child === parent || !byId.has(child) || !byId.has(parent) || seen.has(key)) continue;
    seen.add(key);
    list.push({ id: e.id || key, type: e.type, child, parent, back: false });
  }
  markBackEdges([...byId.keys()], list);

  const joined = new Set(list.flatMap((e) => [e.child, e.parent]));
  const loose = new Set([...unplaced].filter((id) => byId.has(id) && !joined.has(id)));

  // Time of each node. A stub sits just beside the node it hangs off.
  /** @type {Map<string, number>} */
  const time = new Map();
  for (const n of nodes) {
    const anchor = n.kind === 'stub' ? byId.get(n.attrs?.anchor) : undefined;
    time.set(n.id, anchor ? timeOf(anchor) + (n.attrs?.direction === 'later' ? 1 : -1) : timeOf(n));
  }

  // Newest first, but a node only once all of its children are placed: so children are above parents.
  /** @type {Map<string, Set<string>>} */
  const childrenOf = new Map();
  /** @type {Map<string, string[]>} */
  const parentsOf = new Map();
  for (const e of list) {
    if (e.back) continue;
    (childrenOf.get(e.parent) || childrenOf.set(e.parent, new Set()).get(e.parent))?.add(e.child);
  }
  for (const e of list) {
    if (e.back || !childrenOf.get(e.parent)?.has(e.child)) continue;
    (parentsOf.get(e.child) || parentsOf.set(e.child, []).get(e.child))?.push(e.parent);
  }
  /** @type {Map<string, number>} */
  const waiting = new Map();
  /** Newest first; the id decides a tie, so the order never depends on the order of the input. */
  const newer = (/** @type {string} */ a, /** @type {string} */ b) => {
    const d = (time.get(a) || 0) - (time.get(b) || 0);
    return d ? d > 0 : a < b;
  };
  const heap = new Heap(newer);
  for (const n of nodes) {
    if (loose.has(n.id)) continue;
    const count = childrenOf.get(n.id)?.size || 0;
    waiting.set(n.id, count);
    if (!count) heap.push(n.id);
  }
  /** @type {string[]} */
  const order = [];
  while (heap.size) {
    const id = heap.pop();
    order.push(id);
    for (const p of new Set(parentsOf.get(id) || [])) {
      const left = (waiting.get(p) || 0) - 1;
      waiting.set(p, left);
      if (!left) heap.push(p);
    }
  }
  const lowest = [...loose].sort((a, b) => (newer(a, b) ? -1 : 1));
  const rowOf = new Map([...order, ...lowest].map((id, i) => [id, i]));

  // Lanes: from a lane's first node down to its last node or last edge into another lane.
  /** @type {Map<string, {key: string, label: string, kind: string, start: number, end: number}>} */
  const laneByKey = new Map();
  /** @type {Map<string, string>} */
  const keyOf = new Map();
  for (const id of order) {
    const row = /** @type {number} */ (rowOf.get(id));
    const l = laneOf(/** @type {LayoutNode} */ (byId.get(id)), byId);
    keyOf.set(id, l.key);
    const lane = laneByKey.get(l.key) || laneByKey.set(l.key, { ...l, start: row, end: row }).get(l.key);
    if (lane) {
      lane.start = Math.min(lane.start, row);
      lane.end = Math.max(lane.end, row);
    }
  }
  for (const e of list) {
    if (e.back) continue;
    const lane = laneByKey.get(/** @type {string} */ (keyOf.get(e.child)));
    if (lane && keyOf.get(e.child) !== keyOf.get(e.parent)) lane.end = Math.max(lane.end, /** @type {number} */ (rowOf.get(e.parent)));
  }
  /** @type {number[]} the last row each column is taken until */
  const takenUntil = [];
  /** @type {Map<string, number>} */
  const column = new Map();
  for (const lane of [...laneByKey.values()].sort((a, b) => a.start - b.start || (a.key < b.key ? -1 : 1))) {
    let c = takenUntil.findIndex((end) => end < lane.start);
    if (c < 0) c = takenUntil.length;
    takenUntil[c] = lane.end;
    column.set(lane.key, c);
  }
  const lanes = [...laneByKey.values()].map((l) => ({ ...l, index: /** @type {number} */ (column.get(l.key)) }));
  if (lowest.length) {
    const index = takenUntil.length;
    lanes.push({ key: UNPLACED, label: 'Unplaced', kind: UNPLACED, index, start: order.length, end: order.length + lowest.length - 1 });
    column.set(UNPLACED, index);
  }
  lanes.sort((a, b) => a.index - b.index || a.start - b.start);

  /** @type {Row[]} */
  const rows = [...order, ...lowest].map((id) => {
    const n = /** @type {LayoutNode} */ (byId.get(id));
    const isLoose = loose.has(id);
    const laneKey = isLoose ? UNPLACED : /** @type {string} */ (keyOf.get(id));
    return { id, kind: n.kind, row: /** @type {number} */ (rowOf.get(id)), lane: /** @type {number} */ (column.get(laneKey)), laneKey, time: time.get(id) || 0, ...(isLoose ? { unplaced: true } : {}) };
  });

  // Paths: down the child's own lane to just above the parent, then across into the parent's lane.
  /** @type {Path[]} */
  const paths = list.map((e) => {
    const c = /** @type {Row} */ (rows[/** @type {number} */ (rowOf.get(e.child))]);
    const p = /** @type {Row} */ (rows[/** @type {number} */ (rowOf.get(e.parent))]);
    /** @type {[number, number][]} */
    const points = e.back || c.lane === p.lane || p.row - 1 <= c.row ? [[c.lane, c.row], [p.lane, p.row]] : [[c.lane, c.row], [c.lane, p.row - 1], [p.lane, p.row]];
    return {
      id: e.id,
      type: e.type,
      kind: /** @type {Path['kind']} */ (EDGE_KIND[/** @type {keyof typeof EDGE_KIND} */ (e.type)]),
      child: e.child,
      parent: e.parent,
      back: e.back,
      points,
      top: Math.min(c.row, p.row),
      bottom: Math.max(c.row, p.row),
    };
  });

  return { rows, lanes, edges: paths, width: lanes.length ? Math.max(...lanes.map((l) => l.index)) + 1 : 0 };
}

// ── what to lay out ──────────────────────────────────────────────────────────────────────────

/** The lineage edges inside a set of nodes, each once. @param {import('./store').GraphStore} graph @param {Set<string>} ids */
function edgesWithin(graph, ids) {
  /** @type {Edge[]} */
  const out = [];
  for (const id of ids) {
    for (const { edge } of graph.neighbors(id, { types: /** @type {any} */ (LINEAGE_EDGES), direction: 'out' })) {
      if (ids.has(edge.to)) out.push(edge);
    }
  }
  return out;
}

/**
 * The whole lineage: every session, task, plan, thread and external node (removed ones too, so
 * a chain through them stays joined) and the edges between them.
 * @param {import('./store').GraphStore} graph
 */
function fullSubgraph(graph) {
  const nodes = graph.nodes({ includeTombstoned: true }).filter((n) => SHOWN_KINDS.includes(n.kind));
  return { nodes, edges: edgesWithin(graph, new Set(nodes.map((n) => n.id))), stubs: /** @type {Stub[]} */ ([]) };
}

/**
 * @typedef {Object} Stub
 * @property {string} key        "earlier:<id>" or "later:<id>", what expanding it is called
 * @property {string} id         the stub node's id in the layout
 * @property {'earlier' | 'later'} direction
 * @property {string} anchor     the node it hangs off
 * @property {number} count      how many nodes it hides
 */

/**
 * The node with `depth` steps of ancestors and descendants, and a stub ("+N earlier", "+N later")
 * wherever more is hidden. `expanded` lists stub keys the user opened: each shows `depth` more
 * steps beyond its node.
 * @param {import('./store').GraphStore} graph
 * @param {string} id
 * @param {{depth?: number, expanded?: Iterable<string>}} [opts]
 * @returns {{nodes: (Node | LayoutNode)[], edges: LayoutEdge[], stubs: Stub[]} | null}  null when the node is unknown
 */
function focusSubgraph(graph, id, { depth = FOCUS_DEPTH, expanded = [] } = {}) {
  if (!graph.getNode(id)) return null;
  const include = new Set([id]);
  const grow = (/** @type {string} */ from, /** @type {'earlier' | 'later'} */ way) => {
    for (const { node } of way === 'earlier' ? graph.ancestors(from, { depth }) : graph.descendants(from, { depth })) include.add(node.id);
  };
  grow(id, 'earlier');
  grow(id, 'later');
  for (const key of expanded) {
    const m = /^(earlier|later):(.+)$/.exec(key);
    if (m && include.has(m[2])) grow(m[2], /** @type {'earlier' | 'later'} */ (m[1]));
  }
  /** @type {(Node | LayoutNode)[]} */
  const nodes = [...include].map((i) => /** @type {Node} */ (graph.getNode(i)));
  /** @type {LayoutEdge[]} */
  const edges = edgesWithin(graph, include);
  /** @type {Stub[]} */
  const stubs = [];
  for (const anchor of include) {
    for (const direction of /** @type {const} */ (['earlier', 'later'])) {
      const reach = (/** @type {number} */ depth) => (direction === 'earlier' ? graph.ancestors(anchor, { depth }) : graph.descendants(anchor, { depth })).filter((x) => !include.has(x.node.id));
      if (!reach(1).length) continue; // nothing hidden right next to it
      const beyond = reach(50);
      const stub = { key: `${direction}:${anchor}`, id: `stub:${direction}:${anchor}`, direction, anchor, count: beyond.length };
      stubs.push(stub);
      nodes.push({ id: stub.id, kind: 'stub', attrs: { anchor, direction, count: stub.count } });
      edges.push(direction === 'earlier' ? { from: anchor, to: stub.id, type: 'continues' } : { from: stub.id, to: anchor, type: 'continues' });
    }
  }
  return { nodes, edges, stubs };
}

module.exports = { LINEAGE_EDGES, SHOWN_KINDS, FOCUS_DEPTH, UNPLACED, layout, fullSubgraph, focusSubgraph, timeOf };
