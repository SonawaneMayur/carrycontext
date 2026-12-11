# Lineage: tags and the session graph

CarryContext records where each AI session came from and what it belongs to. That covers the session it continues, the task and plan it works on, the branches it ran on and the files it edited. The record is a small graph, kept on your computer, that every assistant and every story folder of a project shares.

This page is the contract for that graph: tags, record format, storage, API, handoff header lines, parent detection and the first-open import. Code: [src/core/graph/](../src/core/graph/). Nothing in that folder may import `vscode`: the extension, the CLI, the hooks and the MCP server all use it.

## Where it lives

`<store>/graph/` holds `graph.jsonl` (the log) and `graph.snapshot.json` (a cache). `<store>` is the main folder's `.carrycontext`, so story folders (git worktrees) share one graph. `graph/` is listed in `.carrycontext/.gitignore`, because the graph holds session titles and file names. Backups include it (`PARTS` in [backup.js](../src/core/backup.js)). Search skips it.

## Tags

A tag names a session, handoff, plan, task, thread or external item permanently: `cc-` followed by 6 characters.

- **Alphabet:** Crockford base32, lowercase, without `i`, `l`, `o` and `u`: `0123456789abcdefghjkmnpqrstvwxyz`.
- **Characters:** character *i* is `ALPHABET[sha256(key)[i] % 32]`, for *i* = 0…5.
- **Pattern:** `/^cc-[0-9a-hjkmnp-tv-z]{6}([0-9a-hjkmnp-tv-z]{2})?$/` (`TAG_RE` in [tags.js](../src/core/graph/tags.js)).

The same key gives the same tag on any computer. A tag written in a handoff, a plan or a prompt therefore always finds its node again.

| Kind | Key | Example |
|---|---|---|
| `session` | `<provider>:<full session id>` | `claude:8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1` → `cc-mzatpq` |
| `plan` | `plan:<plan id>` | `plan:lineage-2026-12` → `cc-trn2vx` |
| `task` | `task:<plan id>:<task id>` | `task:lineage-2026-12:T1` → `cc-8583p0` |
| `thread` | `thread:<uuid>` | |
| `external` | `external:<url or uuid>` | |
| `handoff` | `handoff:<file relative to the store>` | `handoff:handoffs/main/claude-x--y.md` |

**Collisions.** If the 6-character tag is already taken by a node with another key, the newer node gets the 8-character tag (the same rule with *i* = 0…7, so it starts with the 6-character one). The node that had the tag first keeps it.

**Tags never change.** A key the graph already knows keeps its id. A tag given elsewhere first, such as a plan's or a handoff's Tag line, is used as is (`addNode({id})`).

Branches, files and commits aren't tagged. Their id is their key: `branch:<name>`, `file:<path relative to the project, with />`, `commit:<sha>`.

**Topic tags** are a different thing: up to 5 `#words` for what a session was about. They come from the module names and top folders of the files it edited (read files count half) and the words of its goal, minus stop words and generic names like `src`, `index` or `utils`. Paths and the goal go through `sanitize()` (secrets, personal paths, the user name) first. No LLM is involved: see `topicTags()` in [tags.js](../src/core/graph/tags.js).

## Records

One JSON object per line, under 4 KB with the newline (`MAX_LINE_BYTES`; longer records are refused). `ts` is an ISO time.

```json
{"v":1,"op":"node","id":"cc-8583p0","kind":"task","key":"task:lineage-2026-12:T1","attrs":{"title":"Identity graph","plan":"cc-trn2vx","status":"ready"},"by":"import","ts":"2026-12-09T00:00:00.000Z"}
{"v":1,"op":"edge","id":"e-f0ba0d676853","from":"cc-8583p0","to":"cc-trn2vx","type":"part_of","by":"import","confidence":1,"ts":"2026-12-09T00:00:00.001Z"}
{"v":1,"op":"unlink","edge":"e-f0ba0d676853","by":"user","ts":"2026-12-09T10:00:00.000Z"}
{"v":1,"op":"tombstone","id":"cc-8583p0","reason":"handoff archived","by":"auto","ts":"2026-12-09T11:00:00.000Z"}
```

- **`key`** (node records) is the key the node's id was made from. It is written the first time a node gets that key, and left out after that. A node can have two keys: a session imported by 8 characters gets its full id later (see [First open](#first-open-importing-what-exists)).
- **Edge `id`** is `e-` followed by the first 12 hex characters of `sha256("<from>|<type>|<to>")`. For `related` the two ends are put in order first, so the same pair gives the same edge either way round.
- **`confidence`** is a number from 0 to 1. Links the user or a prompt made are 1.
- **`v`:** a record with a higher `v` is skipped and counted as unsupported, so an older CarryContext never misreads a newer format. A line that isn't JSON, or isn't a valid record, is skipped and counted as damaged.

### Node kinds and attributes

| Kind | Attributes |
|---|---|
| `session` | `provider`, `sessionId` (full, as the adapter's `ref.id`), `partialId?` (true while only 8 characters are known), `title`, `branch` (the last one it ran on), `folder` (relative to the main folder, `.` for the main folder itself), `firstAt`, `lastAt`, `topics[]` |
| `handoff` | `file` (relative to the store), `at`, `session` (tag of the session it was made from) |
| `plan` | `planId`, `title`, `status`, `created`, `folder` (`tasks/<folder>`) |
| `task` | `plan` (tag), `taskId` (`T1`), `title`, `status`, `folder`, `branch`, `model`, `effort`, `needs[]` |
| `thread` | `name` |
| `external` | `url?`, `title`, `summary?` |
| `branch` | `name` |
| `file` | `path` |
| `commit` | (none yet) |

Strings are cut at 1,000 characters and lists at 50 items. `undefined` values aren't stored.

### Edge types

| Edge | Direction | Written by (as of T1) |
|---|---|---|
| `continues` | child → parent | a resume prompt or pasted handoff (`explicit`), a SessionStart-injected handoff (`auto`, 0.7), a plan → the session it was made in (`import`), a handoff's Parent line (`import`) |
| `forks` | child → parent | (later tasks) |
| `merges` | from → into: `into` carries on from `from` | (later tasks) |
| `part_of` | → task, plan or thread | task → plan (`import`); session → task on the task's branch (`auto`, 0.9) or from a Task line (`import`); a pasted plan or brief tag (`explicit`) |
| `related` | either way, stored once | (later tasks; the user) |
| `touches` | session → file | saving a handoff (the session's edited files, at most 50) |
| `on_branch` | session → branch | saving a handoff |
| `handoff_of` | handoff → session | saving a handoff |
| `result_of` | result → task | a task's result.md, from `report_task_result` or written by hand (`explicit`): the result is a `handoff` node keyed `handoff:tasks/<plan>/<task folder>/result.md`, also `handoff_of` the session that reported it when the graph knows it |
| `root` | a session → itself | the user keeping a session as new (a self-loop) |

`ancestors()` and `descendants()` follow `continues`, `forks`, `merges` and `part_of`.

### `by`

From weakest to strongest: `auto` (inferred), `import` (read from a file that already existed), `explicit` (the tag was in the prompt or pasted text), `user` (chosen in the UI).

### How records add up

Replaying the same records in the same order always gives the same graph:

- **Nodes:** attributes merge, and for each attribute the record with the newest `ts` wins (on a tie, the later line). The node's `by` and `ts` are those of its first record. `updated` is its newest record's time.
- **Edges:** stored once per id. Its `by`, `confidence` and `ts` come from its newest link record.
- **Unlink:** hides an edge while the newest unlink is at least as new as the newest link. The lines stay in the log. Linking it again shows it again.
- **Tombstone:** hides a node from `nodes()` and `related()` while it is at least as new as the node's newest record. The node stays reachable, so lineage through it still connects (`getNode()` returns it with `tombstone` set). A newer write to it brings it back.

The store adds rules for writing, so saving the same thing twice adds nothing:

- `addNode` writes nothing when no attribute would change. With `fillOnly` (imports), it only fills attributes the node doesn't have yet.
- `addEdge` writes nothing when the edge is visible, unless a stronger `by` confirms it.
- An edge the **user** unlinked comes back only when the user links it again: `addEdge` returns `null` for anything else. An edge CarryContext unlinked may come back.
- `unplaced()` never offers a session the user already decided about.
- The store's timestamps only go up within a process, so an unlink followed by a re-link keeps its order even within one millisecond.

## Storage: the `jsonl` engine

[jsonl.js](../src/core/graph/jsonl.js).

- **Writing:** one record per `fs.appendFileSync` call, as one line opened for appending (`O_APPEND`). Lines written at the same time by the hook, the extension and the MCP server don't split each other: a test runs two processes appending 500 records each and gets 1,000 whole lines. If the log ends in a line without its newline (a crash during a write), the next record starts with a newline, so the cut-off line can't swallow it. That line is then skipped as damaged.
- **Reading:** the snapshot, if it still belongs to this log, plus the lines after the point it covers. The result stays in memory, keyed on both files' size, modification time and inode. When only the log has grown, just the new lines are read. A log that was replaced (by a restore, say) is read again from the start. A last line still without its newline waits until it is whole.
- **Snapshot:** `graph.snapshot.json` is `{format: "carrycontext-graph-snapshot/1", at, offset, lines, check, state}`.
  - `state` is the whole folded state, including unlinks, tombstones and counts, so the snapshot plus the lines after `offset` give exactly what replaying the whole log gives. A test checks this.
  - `check` is the hex of the 64 log bytes before `offset`. A snapshot whose `check` doesn't match the log is ignored.
  - The snapshot is rewritten once 5,000 lines or 2 MB have been added since the last one, or when `snapshot()` is called. It is only a cache: when it is missing or damaged, the log is replayed.
- **Speed:** 5,000 sessions with about 25,000 edges (33,000 lines, 6.8 MB) replay in about 40 ms and load from the snapshot in about 25 ms on an M-series Mac. The test allows 300 ms.

`verify()` replays the whole log and returns:

```js
{
  ok,                 // no damaged lines, conflicts or dangling edges, and a usable snapshot (if any) that matches
  lines, records,     // non-empty lines, and records folded in
  corrupt,            // [{line, reason}] (the first 100), 1-based line numbers
  corruptCount, unsupported, partialTail,
  conflicts,          // [{id, reason}]: a key naming two ids, a node written with two kinds
  dangling,           // edge ids whose ends don't exist
  nodes, edges, hidden, tombstoned,
  snapshot: { present, usable, matches, lines },  // matches is undefined when there's nothing usable to compare
  warnings,           // from opening the graph, e.g. a failed import
}
```

## API

```js
const { openGraph } = require('./core/graph/store');
const graph = openGraph(cwd);   // one GraphStore per graph folder and engine in a process
```

Every method is synchronous. Reads come from the in-memory copy, which is refreshed when the files change.

```ts
openGraph(cwd: string, opts?: { engine?: string = 'jsonl', backfill?: boolean = true }): GraphStore
registerEngine(name: string, factory: (dir: string) => Engine): void
graphDir(cwd: string): string                              // <store>/graph

// Writing
graph.addNode({ kind, key, id?, attrs = {}, by = 'auto', fillOnly = false }): Node
graph.addEdge({ from, to, type, by = 'auto', confidence = 1 }): Edge | null    // null: the user removed it
graph.unlink(edgeId, { by = 'user' } = {}): boolean        // false: no such visible edge
graph.tombstone(id, { reason, by = 'auto' }): boolean      // false: no such node, or already removed

// Reading
graph.getNode(id): Node | undefined                        // tombstoned nodes too, with `tombstone` set
graph.findByKey(key): Node | undefined                     // "claude:<id>", "plan:<id>", "branch:main", ...
graph.findBySession(provider, id): Node | undefined        // a full id, or the 8 characters old handoffs show
graph.neighbors(id, { types?, direction = 'both', includeHidden = false } = {}): { edge, node, direction: 'out' | 'in' }[]
graph.ancestors(id, { depth = 10, types? } = {}): { node, depth, edge }[]     // nearest first, each node once
graph.descendants(id, { depth = 10, types? } = {}): { node, depth, edge }[]
graph.related(id, { limit = 5 } = {}): { node, score, reasons: string[] }[]
graph.unplaced(): Node[]                                   // newest first
graph.nodes({ kind?, includeTombstoned = false } = {}): Node[]

// Maintenance
graph.verify(): VerifyReport
graph.snapshot(): { written, lines, bytes }
graph.idFor(kind, key): string                             // the id a key has, or would get
graph.model                                                // the folded Model (read-only use)
graph.warnings: string[]

Node = { id, kind, keys: string[], attrs, by, ts, updated, tombstone?: { reason, by, ts } }
Edge = { id, from, to, type, by, confidence, ts, hidden? }  // hidden only with includeHidden
```

- **`addNode`:** the id is the one the key already has; else, for tagged kinds, the `id` given (it must be a tag); else `idFor()`. Branches, files and commits need a key that starts with their kind (`branch:main`). It throws on an unknown kind or `by`, a key naming a node of another kind, or a record over 4 KB.
- **`addEdge`:** both ends must exist. A `root` edge goes from a node to itself; every other edge joins two different nodes. It throws on an unknown type or `by`, or a confidence outside 0–1.
- **`findBySession`:**
  - A full id also finds a session that was imported with only its first 8 characters.
  - An 8-character id finds the most recently active full session that starts with it.
  - Prefixes are only matched for ids that start with 8 hex digits (Claude Code and Codex UUIDs). Gemini's `session-…` ids share their first 8 characters, so they are only found in full.
- **`related`:** scores other sessions by the same task (2 points), the same branch (1) and shared files (each shared file adds 1/log2(2 + n), where n is how many other sessions touch it; at most 3 in all). It returns them best first, each with its reasons (`same task`, `same branch`, `2 shared files`).
- **`unplaced`:** sessions that no visible `continues`, `forks`, `merges`, `part_of`, `related` or `root` edge places (in either direction), and that the user never linked or unlinked. A branch or a file doesn't place a session.

## Handoff header

A handoff saved from sessions has these lines. Handoffs that aren't a session's own (a moved question, a new story or branch) don't.

```markdown
- **Session:** Lineage-2026-12 T1 identity graph
- **Tag:** cc-akg9df
- **Parent:** cc-mzatpq
- **Task:** cc-8583p0 (T1)
- **Description:** …
- **Branch:** feature/T1-identity-graph
- **Updated:** …
- **Trigger:** …
- **Sources:** claude `329644ad` (84 msgs)
- **Session IDs:** claude `329644ad-4657-4714-8f32-ddfa3a0fe05c`
- **Topics:** #graph #lineage #store
- **Summarizer:** heuristic
```

- **Tag:** the session's tag. For a handoff merged from several sessions (compact-all), it is the tag of the most recently active one, which `Session IDs` lists first.
- **Parent:** the session it continues (the most certain `continues` or `forks` link), only when there is one.
- **Task:** the task it belongs to and that task's id in its plan, only when there is one.
- **Sources:** unchanged, so catalog keys (`claude:329644ad`) and file names stay as they were.
- **Session IDs:** each session's full id, the tagged one first.
- **Topics:** topic tags, after `Sources`.

`readMeta()` in [catalog.js](../src/core/catalog.js) reads them into `tag`, `parent`, `task`, `taskId`, `topics` and `sessionIds` (empty in older handoffs). The catalog's `Session` carries them too. `INDEX_VERSION` is 2, so indexes cached without them are read again.

If the graph can't be opened or written, the handoff is still saved. It then has no `Tag`, `Parent` or `Task` line (`Session IDs` and `Topics` don't need the graph), and `updateHandoff` returns `lineageError`.

### The Lineage section

After **Other recent sessions**, and only when there is something to show:

```markdown
## Lineage

- **Continues:** cc-mzatpq · Plan the lineage work (claude, `main`)
- **Continued by:** cc-9xk2pd · Resume and open sessions (codex, `feature/T2-resume`)
- **Task:** cc-8583p0 · T1 Identity graph · plan cc-trn2vx · Lineage, resume, chat and task handoffs
- **Related:** cc-7d0hf3 · Catalog cleanup (claude, `main`) · same branch, 2 shared files
```

- `Continues` becomes `Forked from` for a fork, and ends with *(linked automatically)* when CarryContext guessed it (`by: auto`).
- At most 3 `Continued by` lines (newest first) and 5 `Related` lines, leaving out sessions already shown.
- It is built from the graph every time, never copied from an earlier handoff.

## Parent detection

When a handoff is saved, each session is linked to what it was started from ([lineage.js](../src/core/graph/lineage.js) `detectParent`). The first two prompts are checked, then injected context:

1. **The resume prompt.** `resumePrompt()` ends with `CarryContext tag: cc-xxxxxx (continue from this session).` on the same line. A line break inside a quoted argument breaks terminal launches on Windows `cmd`. Gives `by: explicit`, confidence 1.
2. **A pasted handoff, plan or brief:** its header's `- **Tag:** cc-…` line. `explicit`, confidence 1.
3. **A handoff Claude Code's SessionStart hook put into a new chat.** `auto`, confidence 0.7: the chat started with that context but may be about something else.

What the tag names decides the link:

- A session: `continues`.
- A handoff: `continues` to the session it was made from.
- A task, plan or thread: `part_of`.

Nothing is linked for an unknown tag (say, from another project), for the session itself, or for anything that already descends from it, so lineage has no cycles.

Separately, a session on a task's branch is `part_of` that task (`auto`, 0.9), unless the task is `superseded`.

### How SessionStart output appears in Claude Code transcripts

Claude Code never records a hook's output as a user or assistant message. It writes an `attachment` entry, just before the first prompt and with its own earlier timestamp:

```json
{"type":"attachment","timestamp":"2026-12-04T17:06:30.234Z","sessionId":"…",
 "attachment":{"type":"hook_success","hookEvent":"SessionStart","hookName":"SessionStart:startup",
               "content":"<the hook's stdout>","stdout":"<the same>","stderr":"","exitCode":0,"command":"…","toolUseID":"…"}}
```

This was checked in local transcripts from Claude Code 2.1.304 to 2.1.340. Newer versions add `hookKinds`. `hookName` ends in the SessionStart source: `startup` and `compact` were seen, and `clear` and `resume` follow the same pattern.

The Claude adapter collects these as `ref.injected: [{source, text, ts}]`: at most 3, each cut to 4,000 characters, never as messages. Only `startup` and `clear` count, because they start a new chat. `compact` and `resume` continue the same chat. Anything injected after the first prompt doesn't count either. Other providers' adapters can fill in `ref.injected` the same way.

## First open: importing what exists

The first time a project's graph is opened and no log exists yet, one process (under a lock) imports what the project already has ([backfill.js](../src/core/graph/backfill.js)). It then creates the log, even if empty, so the import doesn't run again. All records use `by: import` and `fillOnly`, and every edge is stored once, so importing again adds nothing.

- **Plans:** each `<store>/tasks/*/plan.json` with `format: "carrycontext-plan/1"` gives:
  - the plan node (under its own `tag`);
  - its tasks (under theirs), each `part_of` the plan;
  - the session the plan was made in (`parent`), which the plan `continues`.

  Plans created later are not imported: whatever writes them adds them to the graph itself. CarryContext's planner (src/core/tasks/store.js) does, with `importPlan`, plus a `continues` link (`auto`, 0.7) to the chat most recently active on the branch, if it was active in the last 2 hours. Status changes are written with `addNode` without `fillOnly`.
- **Saved handoffs:** for every session in the catalog, across branches:
  - a session node:
    - Handoffs with a `Session IDs` line give full ids, the first under the handoff's `Tag`.
    - Older handoffs give only 8 characters: such a session gets `partialId: true` and the key `<provider>:<8 characters>`. When it is saved again with its full id, it keeps its tag, gets the full key as well, and `partialId` becomes false.
  - its branches, and the task on any of them;
  - the files under **Edited** (only for single-session handoffs, and only paths inside the project);
  - `continues` and `part_of` from the `Parent` and `Task` lines;
  - a handoff node per saved version, `handoff_of` its sessions.

  Moved questions are not sessions and get no session node.

## Seeing lineage: the panel, the sidebar and the MCP tool

Three views read the graph. None of them writes to it.

### The layout

[layout.js](../src/core/graph/layout.js) turns a subgraph into what the panel draws. Pure: no `vscode`, no disk.

```js
layout(nodes, edges, { unplaced? }): { rows: Row[], lanes: Lane[], edges: Path[], width }
fullSubgraph(graph): { nodes, edges }                          // every session, task, plan, thread and external node
focusSubgraph(graph, id, { depth = 2, expanded? }): { nodes, edges, stubs } | null
```

- **Rows** run newest first (row 0), by the node's time (a session's `lastAt`, a plan's `created`, else when it was written). A child is always above its parents, whatever the clocks say.
- **Lanes** are columns. A session's lane is its branch. A plan has its own lane. A task shares the lane of its `branch`, so the sessions working on it continue its line; a task without one gets a lane of its own. A lane is taken from its first node down to the row where its last edge lands in another lane, then it is free for the next branch, as in git graph.
- **Paths** go from the child, down its own lane to the row above the parent, then across into the parent's lane: `points` are `[column, row]` pairs. `kind` is `continue`, `fork`, `merge` or `part_of`. Only these four edge types are laid out; `merges` runs from the branch merged *in* to the one that carries on, so there the `from` node is the parent.
- **Cycles** can't run top to bottom. One edge of each is marked `back`, drawn dashed and straight, and never followed.
- **Unplaced:** sessions named in `unplaced` that have no lineage edge in the subgraph go in a lane of their own after every other row.
- Input order never changes the result. 1,000 nodes lay out in a few milliseconds and 5,000 in about 15 (tests allow 100 ms and 500 ms).

**Focus mode** (the panel's default) is `focusSubgraph`: the node with `depth` (2) steps of ancestors and descendants. Wherever a shown node has a hidden neighbour, a **stub** (`+N earlier`, `+N later`) hangs off it, with `N` the hidden nodes reachable beyond. A stub is named `earlier:<id>` or `later:<id>`. Passing that name in `expanded` shows `depth` more steps beyond that node.

### The panel

**CarryContext: Show Lineage** (`carrycontext.showLineage`, optional argument: a tag, or a sidebar row for a session that has one) opens one panel and focuses the node. Code: [lineageView.js](../src/lineageView.js) (everything but the VS Code panel, so it is tested) and [features/lineage.js](../src/features/lineage.js).

- Dots are coloured by provider and shaped by kind: circle session, square task, diamond plan, triangle external, hexagon thread. Colours are VS Code's `--vscode-charts-*` variables, so every theme works.
- Hover shows the title, tag, provider, branch, time and topics. A click opens a detail strip: **Open handoff**, **Resume**, **Copy tag**, **Focus here**.
- **Resume** appears only when the command `carrycontext.resumeSession` exists (T2), and only for a session. The panel calls it with the session's tag.
- Filters (branch, provider, kind, topic, and text for a tag or title) dim what doesn't match and narrow the **List** view; `matchesFilter()` is the one function both use. **List** is the same data as an accessible table.
- Only the rows in view are drawn, so a graph of thousands scrolls smoothly. Arrow keys move between nodes (left and right follow a line to a child or a parent), Enter opens.
- Handoff nodes whose file was pruned are reported ("no longer saved"), not an error.

**What the page may send.** The page has no network and no way to name a file or command: its Content Security Policy is `default-src 'none'` plus its own nonce'd script and style, `localResourceRoots` is empty and chat text is only ever put in with `textContent`. Every message carries a **node key** (a tag the page was given) and nothing else; the extension looks the rest up in the graph. A key that isn't on the page, or any other field, is ignored.

| Message | Key | Does |
|---|---|---|
| `ready` (with the scope it remembers), `refresh` | | send the data again |
| `mode` (`focus` or `all`) | | change scope |
| `select` | a node | reply with whether it has a handoff on disk and whether it can be resumed |
| `focus` | a node | Focus mode on it |
| `expand` | a stub | show 2 more steps beyond it |
| `open` | a session | open its newest saved handoff that still exists, plain, compressed or archived (`findHandoff` in pack.js), from inside the store's handoffs folder only; a packed one opens read-only |
| `resume` | a session | run `carrycontext.resumeSession`, if it exists |
| `copy` | a node | copy its tag |

### The sidebar

Under a session row in the Handoffs list, when the graph knows the session: **Continued from** (or **Forked from**), **Continued in (n)**, **Task** and **Related (n)**. They are built when the row is opened. Each opens its node in the panel; the two with several sessions open into one row per session. A session the graph doesn't know, or a graph that can't be read, gets no such rows and no error.

### The MCP tool `get_lineage`

[tools/lineage.js](../src/mcp/tools/lineage.js), switched by `carrycontext.mcp.tools.get_lineage` (on by default).

| Argument | |
|---|---|
| `tag` / `session` / `file` | exactly one: a tag (a handoff's tag stands for its session), a full or 8-character session id of any provider, or a file the sessions edited (their lineage, newest first, at most 5) |
| `direction` | `up`, `down` or `both` (default) |
| `depth` | steps to follow, 1 to 5 (default 3) |

It answers in Markdown: the node (tag, title, kind, provider, branch, date), for a session its parent, children, task and related sessions as a handoff's Lineage section shows them, then **Came from** and **Led to**, each node with how it is joined (`continues`, `forks`, `merges`, `part_of`; guesses say *linked automatically* with their confidence). Nothing is followed twice, so a cycle ends the walk. An unknown or malformed tag, an ambiguous 8-character id, a path outside the project, or the wrong combination of arguments gives an error that says what to give.

## Removed handoffs: the storage tiers

Saved handoffs are compressed, deleted and archived as they age ([src/core/storage.js](../src/core/storage.js)). The graph is what keeps lineage intact through that: **every handoff that is deleted or archived gets a `tombstone` record** (reason below), and its node and edges stay. `ancestors`, `descendants` and `neighbors` still go through it; `getNode` returns it with `tombstone` set; `nodes()` leaves it out unless `includeTombstoned`. A handoff that is only compressed is not removed and gets no tombstone.

A handoff node's key is `handoff:<file relative to the store>`, always the `.md` name as first saved (`handoffs/<branch folder>/<name>.md`, or `handoffs/<name>.md` outside git), whatever form the file has now. Its `file` attribute is the same path.

| Reason | When |
|---|---|
| `deleted: older than <n> days` | an earlier version past `carrycontext.storage.keepVersionsDays` |
| `deleted: over the limit of <n> versions` | an earlier version past `carrycontext.handoffLimit`, when saving or at cleanup |
| `deleted: over the storage limit of <n> MB` | compressed or archived earlier versions deleted to get under `carrycontext.storage.maxMB` |
| `archived: handoffs/_archive/<branch folder>.jsonl.gz` | moved with the rest of a finished branch's handoffs |
| `deleted: removed before the storage tiers (version limit)` | a node whose file is in no form any more, found at cleanup: versions deleted by an older CarryContext |

Writing the same handoff again brings the node back (a newer write undoes a tombstone, as for any node). A session's **latest** handoff is never removed, so a session's own node is never tombstoned by storage.

**Where a handoff can be.** Plain `handoffs/<branch>/<name>.md`; compressed `<name>.md.gz` (the same bytes, the same modification time); or archived, in `handoffs/_archive/<branch>.jsonl.gz` (one `{file, at, meta, text}` line per handoff) with `<branch>.index.json.gz` beside it (the same lines without `text`, so listing never unpacks the archive). An archived handoff is addressed as `<archive path>#<name>.md`. [src/core/pack.js](../src/core/pack.js) reads and writes these; `readHandoffText(entry)` is the one way to read a handoff in any form.

## Adding a storage engine

An engine stores records and returns the folded graph. [model.js](../src/core/graph/model.js) does the folding and every query, so an engine only moves records:

```js
registerEngine('sqlite', (dir) => ({
  name: 'sqlite',
  lockFile,     // a file to lock around one-time work, like the first import
  read,         // () => Model: the graph as stored now (cache it; it is called on every API call)
  append,       // (record) => void: store one record, atomically, safe with other processes appending
  snapshot,     // () => {written, lines, bytes}
  verify,       // () => the report above (without warnings)
  exists,       // () => boolean: whether this graph was ever created
  create,       // () => void: create it empty
}));
openGraph(cwd, { engine: 'sqlite' });
```

`read()` must give the same `Model` as replaying every record ever appended, in order, with `new Model().apply(record)`. `Model.toJSON()` / `Model.fromJSON()` save and restore a fold, and the snapshot test in [graph.test.js](../test/graph.test.js) shows how to check an engine.
