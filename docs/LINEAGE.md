# Lineage: tags and the session graph

CarryContext records where each AI session came from and what it belongs to. That covers the session it continues, the task and plan it works on, the branches it ran on and the files it edited. The record is a small graph, kept on your computer, that every assistant and every story folder of a project shares.

This page is the contract for that graph: tags, record format, storage, API, handoff header lines, parent detection and the first-open import. Code: [src/core/graph/](../src/core/graph/). Nothing in that folder may import `vscode`: the extension, the CLI, the hooks and the MCP server all use it.

## Where it lives

`<store>/graph/` holds `graph.jsonl` (the live log), `graph.snapshot.json` (the folded graph up to a point in it), `segments/<n>.jsonl.gz` (the older parts of the log, compressed and kept for audit) and, while a process writes, `graph.jsonl.lock`. `<store>` is the main folder's `.carrycontext`, so story folders (git worktrees) share one graph. `graph/` is listed in `.carrycontext/.gitignore`, because the graph holds session titles and file names. Backups include it (`PARTS` in [backup.js](../src/core/backup.js)). Search skips it.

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

- **`key`** (node records) is the key the node's id was made from. It is written the first time a node gets that key, and left out after that. A node can have more than one key: a session imported by 8 characters gets its full id later (see [First open](#first-open-importing-what-exists)), and a handoff node gets every version's key.
- **`keys`** (node records, optional): more keys for the same node, written in one record (the first import writes a handoff node with all its versions this way). Records stay under 4 KB, so a long list is split over several records.
- **`drop`** (node records, optional): keys the node no longer answers to (a deleted handoff version's). The record's `reason` says why; nothing reads it but people auditing the log.
- **`file`** (tombstone records, optional): which version of a handoff node the tombstone is about. See [Handoff nodes](#handoff-nodes).
- **Edge `id`** is `e-` followed by the first 12 hex characters of `sha256("<from>|<type>|<to>")`. For `related` the two ends are put in order first, so the same pair gives the same edge either way round.
- **`confidence`** is a number from 0 to 1. Links the user or a prompt made are 1.
- **`v`:** a record with a higher `v` is skipped and counted as unsupported, so an older CarryContext never misreads a newer format. A line that isn't JSON, or isn't a valid record, is skipped and counted as damaged.

### Node kinds and attributes

| Kind | Attributes |
|---|---|
| `session` | `provider`, `sessionId` (full, as the adapter's `ref.id`), `partialId?` (true while only 8 characters are known), `title`, `branch` (the last one it ran on), `folder` (relative to the main folder, `.` for the main folder itself), `firstAt`, `lastAt`, `topics[]`, `placementDismissed?` (when the user closed its placement suggestion: never suggested again) |
| `handoff` | One per session. `session` (tag of the session it was made from), `latest` (`{file, at}` of the newest version), `versions` (`[{file, at}]`, newest first, at most `handoffLimit` and about 2 KB), and `file` and `at`, the same as `latest`. Files are relative to the store. Its keys are every saved version's `handoff:<file>`. |
| `plan` | `planId`, `title`, `status`, `created`, `folder` (`tasks/<folder>`) |
| `task` | `plan` (tag), `taskId` (`T1`), `title`, `status`, `folder`, `branch`, `model`, `effort`, `needs[]` |
| `thread` | `name`, `title` (the same; a thread is made by **Start new thread…**) |
| `external` | `url?` (https only), `title`, `summary?`, `placementDismissed?` |
| `branch` | `name` |
| `file` | `path` |
| `commit` | (none yet) |

Strings are cut at 1,000 characters and lists at 50 items. `undefined` values aren't stored.

### Edge types

| Edge | Direction | Written by (as of T1) |
|---|---|---|
| `continues` | child → parent | a resume prompt or pasted handoff (`explicit`), a SessionStart-injected handoff (`auto`, 0.7), a plan → the session it was made in (`import`), a handoff's Parent line (`import`), a placement the user chose (`user`, with the suggestion's score) or that `auto` mode made (`auto`, its score) |
| `forks` | child → parent | (later tasks) |
| `merges` | from → into: `into` carries on from `from` | (later tasks) |
| `part_of` | → task, plan or thread | task → plan (`import`); session → task on the task's branch (`auto`, 0.9) or from a Task line (`import`); a pasted plan or brief tag (`explicit`); a placement (`user` or `auto`) |
| `related` | either way, stored once | the user (**Related to…**, `link_session`) |
| `touches` | session → file | saving a handoff (the session's edited files, at most 50) |
| `on_branch` | session → branch | saving a handoff |
| `handoff_of` | handoff → session | saving a handoff |
| `result_of` | result → task | a task's result.md, from `report_task_result` or written by hand (`explicit`): the result is a `handoff` node keyed `handoff:tasks/<plan>/<task folder>/result.md`, also `handoff_of` the session that reported it when the graph knows it, named in `reportedBy` (not `session`: a handoff record with `session` is folded into that session's one handoff node) |
| `root` | a chat → itself | the user keeping a chat as new (**Keep as New**, **Start new thread…**): a self-loop |

`ancestors()` and `descendants()` follow `continues`, `forks`, `merges` and `part_of`.

### `by`

From weakest to strongest: `auto` (inferred), `import` (read from a file that already existed), `explicit` (the tag was in the prompt or pasted text), `user` (chosen in the UI).

### How records add up

Replaying the same records in the same order always gives the same graph:

- **Nodes:** attributes merge, and for each attribute the record with the newest `ts` wins (on a tie, the later line). The node's `by` and `ts` are those of its first record. `updated` is its newest record's time.
- **Edges:** stored once per id. Its `by`, `confidence` and `ts` come from its newest link record.
- **Unlink:** hides an edge while the newest unlink is at least as new as the newest link. The lines stay in the log. Linking it again shows it again.
- **Tombstone:** hides a node from `nodes()` and `related()` while it is at least as new as the node's newest record. The node stays reachable, so lineage through it still connects (`getNode()` returns it with `tombstone` set). A newer write to it brings it back. On a handoff node, see below.

### Handoff nodes

A session has **one** handoff node, whatever number of handoffs it saved. Each save (`recordHandoff`) adds the new file's `handoff:<file>` key to it, makes it `latest` (and `file` and `at`), and puts it first in `versions`. The node's id is the tag of the first version saved, so `findByKey("handoff:<any version's file>")` finds it, and so does `getNode()` with the tag of any version a graph from before T9 gave its own node. A compact-all handoff of several sessions belongs to the first session's node and has a `handoff_of` edge to each.

Removing versions (`removeVersions`, used by the storage tiers): the versions leave `versions` and their keys are dropped. When the **latest** is among them, the whole node is tombstoned (with `file` naming the latest), since nothing is left to open. The next save brings it back. The tiers never delete a latest, so in practice this only happens when a latest file was deleted by hand.

**Graphs from before T9** had a handoff node per version. They are folded as they load, from the log or from a T1 snapshot (format 1), so both give the same graph:

- A handoff node record whose `session` already has a handoff node becomes an **alias** of that node: its key, its version (`file`, `at`) and its `handoff_of` edges move to it (duplicate edges collapse, since an edge's id is made from its ends), and its own tag still resolves to it.
- A tombstone on such a node, without `file`, is about the version its id was made from: that version leaves the list (the node is tombstoned only if it was the latest). T7's `archived:` tombstones change nothing, since an archived handoff still exists.
- Folding the same records always gives the same result, so loading twice gives the same graph. Older CarryContext versions reading records written now never fail: they ignore `keys`, `drop` and `file`, skip the base line as a newer format, and so show fewer versions. A tombstone they write for a version folds as above.

The store adds rules for writing, so saving the same thing twice adds nothing:

- `addNode` writes nothing when no attribute would change. With `fillOnly` (imports), it only fills attributes the node doesn't have yet.
- `addEdge` writes nothing when the edge is visible, unless a stronger `by` confirms it.
- An edge the **user** unlinked comes back only when the user links it again: `addEdge` returns `null` for anything else. An edge CarryContext unlinked may come back.
- `unplaced()` lists every chat nothing visibly places, including one whose only link the user removed. Whether to *suggest* a placement is a separate question (see [Placing new chats](#placing-new-chats)): a chat the user decided about is never suggested again.
- The store's timestamps only go up within a process, so an unlink followed by a re-link keeps its order even within one millisecond.

## Storage: the `jsonl` engine

[jsonl.js](../src/core/graph/jsonl.js).

- **Writing:** one record per line, appended (`O_APPEND`) while holding `graph.jsonl.lock` (`withLock`: it waits up to 5 s, and a lock older than 30 s was left by a process that died). Lines written at the same time by the hook, the extension and the MCP server don't split or lose each other, even while another process rotates the log: tests run two processes appending at once, and two processes appending while a third rotates. If the log ends in a line without its newline (a crash during a write), the next record starts with a newline, so the cut-off line can't swallow it. That line is then skipped as damaged.
- **Batches:** `batch(fn)` folds every record `fn` writes in memory (reads inside `fn` see them) and appends them in one write at the end, all under the lock. The first import is one batch.
- **Reading:** the snapshot, if it still belongs to the live log, plus the lines after the point it covers. The result stays in memory, keyed on both files' size, modification time and inode. When only the log has grown, just the new lines are read. A log that was replaced (by a rotation or a restore) is read again. A last line still without its newline waits until it is whole.
- **Snapshot:** `graph.snapshot.json` is `{format: "carrycontext-graph-snapshot/2", at, offset, lines, check, base: {seg, at}, state}`.
  - `state` is the folded graph, compact (nodes and edges as arrays; an attribute's time only where it differs from the node's newest; `byKey`, aliases and indexes rebuilt on reading) and **lean**: a tombstoned node keeps its id, kind, keys, tombstone and every lineage edge (`continues`, `forks`, `merges`, `part_of`, `related`, `root`, `result_of`, and `handoff_of`), but not its attributes (a handoff node keeps `session`) or its `touches` and `on_branch` edges. Tombstones a newer write undid are left out. Ancestors and descendants never change. The process that writes a snapshot drops the same things from memory, so it holds what a new reader gets. A node brought back after that has only the attributes written since.
  - `offset` and `lines` are where in the live log it stops; `check` is the hex of the 64 log bytes before `offset`; `base` is the live log's base line (below). A snapshot whose `check` or `base` doesn't match the log is ignored.
  - T1's snapshots (format 1, full objects) are still read, folded into the new shape, and replaced by the next snapshot.
- **Rotation:** once 5,000 lines or 2 MB have been added since the last snapshot (or when `snapshot()` is called), the process that gets the lock (others skip it this time) writes a snapshot and moves the part of the log it covers into the next segment, `segments/<n>.jsonl.gz` (built-in `zlib`). The live log then starts with a **base line**, `{"v":2,"op":"base","ts":…,"seg":<n+1>,"at":<bytes in segments 0…n>}`, and holds only the records after the snapshot. In order, so a crash at any point loses nothing:
  1. the segment: written to a temporary file, flushed to disk, renamed;
  2. the snapshot of the log as it will be;
  3. the new live log (base line and the lines after the snapshot): written, flushed, renamed over the old one. Until then the old log and the segments hold everything.
  4. Anything an older CarryContext (which appends without the lock) added to the old file meanwhile is appended to the new one.

  On Windows, a log another process holds open can't be replaced: the rename is tried twice, then this rotation is skipped (with a snapshot that fits the log as it is); the segment it wrote is replaced next time.
- **Segments** are kept for audit and never read when loading normally. They are read only by `verify({deep: true})`, and when the snapshot is missing, damaged or doesn't fit (a rotation stopped between steps 2 and 3): then they hold the only copy of the history, so loading replays segments `0…seg-1` and the live log, and snapshots again. A segment `n` starts with its own base line (except segment 0), so each says where it belongs.
- **Speed and size** (T7's scale store: 5,000 sessions × 10 versions, after the tiers, an M-series Mac): the live log and snapshot are 6.5 MB and load in about 25 ms; the segments are 1.3 MB; the first import takes about 2 s. Before T9 the graph was 69.7 MB and the import took about 9 s. 5,000 sessions with about 25,000 edges (33,000 lines, 6.8 MB) replay in under 200 ms and load from the snapshot in about 25 ms. Tests allow 300 ms (the best of three runs, so a busy machine doesn't fail them).

`verify()` checks the live log (starting from the snapshot once the log has been rotated, since the history before it is in the segments) and returns:

```js
{
  ok,                 // no damaged lines, conflicts or dangling edges, a usable snapshot (if any) that matches, and with deep, whole segments
  lines, records,     // non-empty lines of the live log, and records folded in
  corrupt,            // [{line, reason, segment?}] (the first 100), 1-based line numbers
  corruptCount, unsupported, partialTail,
  conflicts,          // [{id, reason}]: a key naming two ids, a node written with two kinds
  dangling,           // edge ids whose ends don't exist
  nodes, edges, hidden, tombstoned,
  snapshot: { present, usable, matches, lines },  // matches is undefined when there's nothing to compare it with (a rotated log, without deep)
  rotated: { segments, from },                    // segments before the live log, and the bytes they hold
  segments,           // with deep only: { count, list: [{n, bytes, rawBytes, lines, records}], damaged: [{n, reason}], gaps, stray }
  warnings,           // from opening the graph, e.g. a failed import
}
```

`verify({deep: true})` replays every segment and then the live log, compares the snapshot with that full replay, and reports a segment that is missing or can't be read (`damaged`), one that doesn't start where the one before it ended or a live log that doesn't start where the last segment ended (`gaps`), and segment files left by a rotation that was cut short (`stray`, harmless). A damaged segment never affects normal loading.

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
graph.addNode({ kind, key, id?, attrs = {}, by = 'auto', fillOnly = false, keys? }): Node   // keys: more keys for the node
graph.addEdge({ from, to, type, by = 'auto', confidence = 1 }): Edge | null    // null: the user removed it
graph.unlink(edgeId, { by = 'user' } = {}): boolean        // false: no such visible edge
graph.tombstone(id, { reason, by = 'auto' }): boolean      // false: no such node, or already removed
graph.removeVersions(id, files, { reason, by = 'auto' }): number   // a handoff node's deleted versions; see Handoff nodes
graph.batch(fn): T                                         // fn's writes folded in memory, appended at once

// Reading
graph.getNode(id): Node | undefined                        // tombstoned nodes too, with `tombstone` set
graph.findByKey(key): Node | undefined                     // "claude:<id>", "plan:<id>", "branch:main", "handoff:<file>", ...
graph.handoffOf(sessionTag): Node | undefined              // the session's handoff node
graph.findBySession(provider, id): Node | undefined        // a full id, or the 8 characters old handoffs show
graph.neighbors(id, { types?, direction = 'both', includeHidden = false } = {}): { edge, node, direction: 'out' | 'in' }[]
graph.ancestors(id, { depth = 10, types? } = {}): { node, depth, edge }[]     // nearest first, each node once
graph.descendants(id, { depth = 10, types? } = {}): { node, depth, edge }[]
graph.related(id, { limit = 5 } = {}): { node, score, reasons: string[] }[]
graph.unplaced(): Node[]                                   // chats (sessions, external) nothing places; newest first
graph.nodes({ kind?, includeTombstoned = false } = {}): Node[]

// Maintenance
graph.verify({ deep = false } = {}): VerifyReport          // deep: replay and check the segments too
graph.snapshot(): { written, rotated, segment?, lines, bytes }   // snapshot now, and rotate the log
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
- **`unplaced`:** sessions and external chats that no visible `continues`, `forks`, `merges`, `part_of`, `related` or `root` edge places (in either direction). A branch or a file doesn't place a chat. Every chat is therefore either placed or in this list (T8). Until T8 it also left out chats the user had linked or unlinked; that is now `needsPlacement()`'s job.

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
- **Parent:** the session it continues (the most certain `continues` or `forks` link), only when there is one. A link made automatically (`by: auto`) is followed by ` (automatic)`; readers take only the tag.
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
  - one handoff node for the session, tagged by its oldest saved version, with every version's key, `handoff_of` its sessions. A compressed or archived version is recorded by its `.md` path (`handoffs/<branch folder>/<name>.md`).

  The import is one batch: 50,000 saved handoffs (5,000 sessions) import in about 2 s, including reading the catalog, and the result is snapshotted at once.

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
- **Open handoff** walks the session's handoff versions newest first (`attrs.versions`) and opens the newest that still exists in any form. When none does, that is reported ("no longer saved"), not an error.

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

**Unplaced chats (n)**, after the branches, lists `unplaced()` (at most 50 rows; the panel's Unplaced lane is the same list). A row opens the placement picker for that chat; the group's inline button is **Place Unplaced Chats…**, which places several at once.

### The MCP tool `get_lineage`

[tools/lineage.js](../src/mcp/tools/lineage.js), switched by `carrycontext.mcp.tools.get_lineage` (on by default).

| Argument | |
|---|---|
| `tag` / `session` / `file` | exactly one: a tag (a handoff's tag stands for its session), a full or 8-character session id of any provider, or a file the sessions edited (their lineage, newest first, at most 5) |
| `direction` | `up`, `down` or `both` (default) |
| `depth` | steps to follow, 1 to 5 (default 3) |

It answers in Markdown: the node (tag, title, kind, provider, branch, date), for a session its parent, children, task and related sessions as a handoff's Lineage section shows them, then **Came from** and **Led to**, each node with how it is joined (`continues`, `forks`, `merges`, `part_of`; guesses say *linked automatically* with their confidence). Nothing is followed twice, so a cycle ends the walk. An unknown or malformed tag, an ambiguous 8-character id, a path outside the project, or the wrong combination of arguments gives an error that says what to give.

## Placing new chats

Code: [src/core/placement/](../src/core/placement/) (`detect.js`, `score.js`, `record.js`; no `vscode`), [src/features/placement.js](../src/features/placement.js) (VS Code) and [src/mcp/tools/placement.js](../src/mcp/tools/placement.js).

### When a chat is new

Every 30 seconds the extension looks at the 5 newest chats of each assistant in `carrycontext.sources`, within `lookbackHours` (`findNewChats`). A chat is offered a placement when `needsPlacement()` holds:

- nobody decided about it: it has no `placementDismissed`, and no link *from* it was made or removed by the user;
- and either nothing places it, or what places it is only a guess: an `auto` edge below `carrycontext.lineage.placementAutoThreshold` (T1's SessionStart link, 0.7). T1's task link (`auto`, 0.9) is sure enough at the default threshold.

It waits for content: a request `isSubstantive()` accepts, or a file it touched. "hi" isn't enough. A resumed chat keeps its session id, so it is the same node, with whatever was decided about it. A chat not in the graph yet is recorded as saving its handoff would (`recordSessions`), so a tag in its first messages links it at once.

### Scoring

`scoreChat(graph, chat, {texts, threshold})` returns the top 3 candidates, each with a score from 0 to 1 and its reasons in plain words. Only this store's graph is read, so another project's chats are never candidates. Only chats that began before this one are candidates (and never the chat itself, anything that descends from it, or a target it is already surely linked to).

| Signal | Value on its own | Type |
|---|---|---|
| A tag in the first two prompts: the resume prompt, or a pasted `- **Tag:**` line (`detectParent`) | linked at once, `explicit`, 1; nothing is asked | `continues`, or `part_of` a task, plan or thread |
| The chat's branch is a task's branch (it runs in the task's worktree) | 0.95 | `part_of` the task |
| Its first message names the task's brief (`<plan folder>/<task folder>/brief.md`) | 0.95 | `part_of` the task |
| The SessionStart hook loaded that session's handoff into it | 0.7 | `continues` |
| Same branch and folder; the session ended at most 2 hours before the chat began (a session still writing a minute after the chat started ran beside it, so doesn't count) | 0.55 to 0.7, newer higher | `continues` |
| Files both touched: Jaccard *j* | 0.45 × min(1, 2*j*) | `continues` |
| Similar words: TF-IDF cosine *c* of the chat's first requests against titles, topics, handoff goals and descriptions, and logged decisions | 0.4 × min(1, *c* / 0.5), ignored under *c* = 0.12; **at most 0.3 when it is the only reason** | |
| Same branch, longer ago | 0.1, only alongside another signal | |
| A model's second opinion on the top 5 (`carrycontext.lineage.placementRerank`, off by default; the model is `carrycontext.chat.model`'s, chosen as T4's chat chooses it) | +0.05 to `score`, never to `base`; below the threshold it stays below | |

Values combine as independent evidence, 1 − Π(1 − *v*). Each candidate has a `score` (with the second opinion) and a `base` (without). The second opinion is asked with secrets and paths removed, the request wrapped as data, and only a tag from the candidates it was shown counts.

**Automatic links** (`carrycontext.lineage.placement: auto`): only when exactly one candidate's `base` reaches the threshold (default 0.9). Two strong candidates mean a person should choose. A model's opinion is never part of `base`, so it can never cause an automatic link.

### Asking

With `ask` (the default), and in `auto` for everything below the threshold, one notification you can ignore:

> CarryContext: the new claude chat “…” probably continues cc-xxxxxx “…”: same branch and folder; it ended 10 minutes before this chat began.
> **[Continue It] [Part of T4] [Choose…] [Keep as New]**

- **Choose…** lists the 3 candidates with their reasons, **Related to…** (several can be picked) and **Start new thread…** (a name is optional; with one, a `thread` node the chat is `part_of`).
- Chats found within 60 seconds share one notification (**Place Them…**, **Keep All as New**).
- Closing it dismisses the suggestion for good (`placementDismissed`). The chat stays under **Unplaced chats** in the sidebar.
- After each choice: "placed. …" with **Undo**. **CarryContext: Undo Placement** undoes the last one in the window.
- `off`: no scanning and no notifications. Chats can still be placed from the sidebar.

### Recording

Every choice is one edge: `by: user` with the suggestion's score as its confidence (1 when picked by hand), `auto` with its score, or `explicit` (a tag). **Keep as New** is a `root` self-loop. **Undo** is an `unlink` by the user, so the log keeps both. Choosing a placement unlinks any guess below the threshold that it doesn't confirm; confirming a guess writes it again as `by: user`. A user's unlink is never undone automatically.

### Chats that aren't on this computer

**CarryContext: Place a Chat…** takes a link (https only; a link with a user name or password is refused), an optional title and an optional summary. It creates an `external` node (`external:<url>`), scores it on its title and summary, and opens the picker. Until placed, it is listed under **Unplaced chats**.

### In the chat, and for assistants

- `@carrycontext /place [tag or session id]` shows the suggestions for that chat (default: the newest in this folder), with a button for each. A button records the user's choice.
- MCP `suggest_placement {session?}` returns the same suggestions, with the `link_session` call for each. `link_session {session?, target, type, user_confirmed}` records `continues`, `part_of`, `related` or `root` as `by: user`, and refuses unless `user_confirmed` is `true`, the target is a known tag of the right kind, and the link makes no loop. Both are switched by `carrycontext.mcp.tools.*` and are marked as writing (`readOnlyHint: false`): they write the lineage graph in `.carrycontext`, never a project file.
- The managed instruction block (AGENTS.md, GEMINI.md, Copilot's instructions) and the MCP server's instructions get one line, while placement isn't `off` and both tools are on: *"At the start of a new chat, call `suggest_placement`. If it returns a match, offer it to the user and call `link_session` only after they agree."*

### Settings (user settings only)

| Setting | Default | |
|---|---|---|
| `carrycontext.lineage.placement` | `ask` | `ask`, `auto` or `off` |
| `carrycontext.lineage.placementAutoThreshold` | 0.9 | 0.5 to 1 |
| `carrycontext.lineage.placementRerank` | false | the model's second opinion |

### Evals

`npm run eval:placement` backtests the scorer on made-up stores with known parents (`evals/placement/cases/`; cases from real sessions go in the git-ignored `evals/cases.local/placement/`). Each chat's own links are hidden, then precision@1, recall@3 and auto-link precision are measured. Targets: precision@1 ≥ 0.8, auto-link precision ≥ 0.95. See [evals/README.md](../evals/README.md).

## Removed handoffs: the storage tiers

Saved handoffs are compressed, deleted and archived as they age ([src/core/storage.js](../src/core/storage.js)). Handoffs are details of a session, so lineage never depends on them, and the graph only has to say which versions still exist:

- **Deleted** versions are taken off their session's handoff node (`removeVersions`): out of `versions`, their keys dropped. One record per node and reason, written in one batch at the end of a cleanup, gives the reason below. `report.tombstoned` counts them.
- **Archived** and **compressed** versions still exist, so nothing changes in the graph: they stay listed and their keys still resolve.
- A session's **latest** handoff is never removed by the tiers, so its handoff node is never tombstoned by storage. If a latest file is found missing, its node is tombstoned and stays, with its `handoff_of` edges.

A version's key is `handoff:<file relative to the store>`, always the `.md` name as first saved (`handoffs/<branch folder>/<name>.md`, or `handoffs/<name>.md` outside git), whatever form the file has now. Versions in `versions` are named the same way.

| Reason (in the record's `reason`) | When |
|---|---|
| `deleted: older than <n> days` | an earlier version past `carrycontext.storage.keepVersionsDays` |
| `deleted: over the limit of <n> versions` | an earlier version past `carrycontext.handoffLimit`, when saving or at cleanup |
| `deleted: over the storage limit of <n> MB` | compressed or archived earlier versions deleted to get under `carrycontext.storage.maxMB` |
| `deleted: removed before the storage tiers (version limit)` | a listed version whose file is in no form any more, found at cleanup: deleted by an older CarryContext, or by a cleanup stopped before it reached the graph |

Before T9, each deleted or archived version's own node got a tombstone with these reasons (and `archived: handoffs/_archive/<branch folder>.jsonl.gz`); graphs that have them fold as described in [Handoff nodes](#handoff-nodes). Sessions are never tombstoned by storage.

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
  verify,       // ({deep}) => the report above (without warnings)
  exists,       // () => boolean: whether this graph was ever created
  create,       // () => void: create it empty
  batch,        // optional: (fn) => fn(), with its appends written at once
  locked,       // optional: (fn) => fn(), holding lockFile (the holder may take it again)
}));
openGraph(cwd, { engine: 'sqlite' });
```

`read()` must give the same `Model` as replaying every record ever appended, in order, with `new Model().apply(record)` (up to what a lean snapshot leaves out of removed nodes). `Model.toJSON()` / `Model.fromJSON()` save and restore a fold, `Model.compact()` drops from memory what `toJSON()` leaves out, and the snapshot test in [graph.test.js](../test/graph.test.js) shows how to check an engine.

## Resuming a session

Code: [core/resume.js](../src/core/resume.js) (what to run, with no `vscode` import) and [features/resume.js](../src/features/resume.js) (the VS Code side). Every way in goes through one function, so each asks the same questions and falls back the same way.

- **Ways in:** the ▶ on a session row in the panel and in the lineage panel's detail strip; a CodeLens above a handoff's `Tag` and `Session IDs` lines; **Resume Session…** (asks for a tag); and the link `vscode://sonawanemayur.carrycontext/resume?tag=cc-xxxxxx`. **Copy Tag** and **Copy Session ID** copy what a resume needs.
- **Claude Code's chat panel first:** a Claude session that ran in this window's folder opens in the Claude Code extension's chat panel, through its link `vscode://anthropic.claude-code/open?session=<id>`, when that extension is installed and the transcript exists. The extension looks a session up by the window's folder and starts an empty chat for an id it doesn't find, so a session from another folder (a story folder, for one) uses the terminal instead. `carrycontext.resume.openIn: "terminal"` turns this off.
- **What runs otherwise:** the provider's own `resume` entry (`claude --resume <id>`, `codex resume <id>`), typed into a new terminal whose folder is the one the session ran in (a story folder is found through the main checkout). The id must look like a session id. Nothing runs through a shell, and nothing runs unseen.
- **A link asks first,** showing the exact command and folder (or that the session opens in the chat panel). The link may carry only a tag: any other parameter makes it invalid.
- **When it can't:** no tag in the graph, the CLI isn't on `PATH`, the folder is gone, or the provider deleted the transcript (`resume.exists`). The reason is shown and a new chat from the session's handoff is offered instead.
- **Provider contract:** `resume: { terminal, idPattern, check, exists?, chat? }`; `chat: { extension, uri(scheme, id) }` is the extension's link that opens a session in its chat panel. Claude checks `~/.claude/projects/<folder>/<id>.jsonl`; Codex looks for a `rollout-*-<id>.jsonl` under `sessions/`. A provider without a `resume` entry has no ▶.

## The CarryContext chat

Code: [core/chat/](../src/core/chat/) (retrieval, prompt, model choice, citations: no `vscode` import), [features/chat.js](../src/features/chat.js) (the `@carrycontext` participant) and [searchView.js](../src/searchView.js) (the panel thread, **Ask AI**). Both surfaces call `ask()`.

- **What it answers from:** excerpts of handoffs, the decision log, lineage (which chat continued which) and task briefs and results. Excerpts are cut where the question's words meet, redacted, and fitted to the model's budget (8,000 characters for Apple's on-device model, 30,000 at most for any other).
- **Which model** (`carrycontext.chat.model`, user setting): `auto` takes the first that works: the chat request's own model, a model from VS Code's language-model API, the configured summarizer (with its key), Apple on-device, then Ollama on localhost (a 500 ms check). The other values allow only that one. Every answer says which model wrote it; with no match it says so and names no model.
- **Safety:** the model has no tools and its reply is only text. A citation becomes a link only when its tag belongs to an excerpt this answer was given, and the link's target comes from that excerpt. A made-up tag stays text; Markdown links in a reply are turned into plain text; an excerpt that gives orders is quoted data, not instructions. Prompts and answers are never logged.
- **Commands in the participant:** `/ask` (the default), `/lineage <tag>` (reads the graph, no model), `/plan <goal>`, `/collect [plan]` and `/place [tag]`. Those three are registered by their features through `registerChatCommand`.
- **Older VS Code:** the chat and language-model APIs arrived in 1.91. Each is checked at run time; without them the participant isn't registered and the panel thread still answers with another model. The minimum stays `^1.85.0` (decision of 2026-12-11).
- **Known limit:** a question quoted in a task brief can outrank the handoff that answers it. Ask in other words, or cite the tag.

## Task plans, the advisor and results

Code: [core/tasks/](../src/core/tasks/), [core/advisor.js](../src/core/advisor.js), [features/tasks.js](../src/features/tasks.js) and the MCP tool [tools/tasks.js](../src/mcp/tools/tasks.js). A plan is files in `<store>/tasks/<plan-id>/`: `plan.json` (the data, which wins), `README.md`, a folder per task with its `brief.md` and, once it reports, `result.md`, and the plan's `report.md`. The plan, its tasks and the sessions that work on them are graph nodes (`plan`, `task`), joined by `part_of`.

- **Plan Tasks…** (or `/plan <goal>`) asks the chat's model to split a goal into tasks (checked against a schema, retried once), adds the advisor's recommendation to each, and shows the proposal before anything is written.
- **The advisor** gives each task a tier by rules, never by a model: files and modules touched, data formats and contracts changed, security, how many tasks depend on it, open questions. Light is 0 to 1 points, standard 2 to 3, deep 4 or more; documentation-only work is light unless it changes a contract or touches security. `carrycontext.advisor.tiers` maps tiers to a model and effort per provider. Only Claude has defaults: other providers' model names are never guessed, and the reason is shown with each recommendation.
- **Start Task…** makes the task's branch and folder (as stories do, but the folder also names the plan, `<project>-T1-<plan id>`, since every plan has a T1), seeds the new branch's handoff with the task's brief and opens it. With `carrycontext.tasks.passModel` it starts `claude --model … --effort …` with the recommendation.
- **A task finishes** by writing `result.md` (the MCP tool `report_task_result` writes it into the store, never into the task's folder). **Collect Task Results** (or `/collect`) reads git and the plan files, runs no project code, and writes `report.md`: for each task whether the result exists, its commits are on the branch, its changed files match git, every acceptance criterion is met with evidence that exists, contract changes are flagged for the tasks that depend on them, the order was respected, and no plan files were left in the task's folder or branch. An unmet criterion counts as met only when `plan.json` records a decision that names it: `{ "criterion": "<part of the criterion's text, 12 characters or more>", "note": "…" }` in the task's `decisions`. A plain-text decision is shown in the report but excuses nothing. **Run checks** (a button, never automatic) types the checks into a visible terminal in each folder (`carrycontext.tasks.checkCommands`).
- **Accept Task** (for a `done` task) sets it to `accepted` in plan.json, the README table and its brief together, and marks the tasks whose needs are now all accepted `ready`; merging stays yours. **Remove Task Folder…** removes a finished task's worktree after the same stray-file search, and after you confirm.
- **In the graph:** reporting a result links it to its task, and a result never folds into its session's handoff node.

## Scale

`test/scale.test.js` builds a store of 5,000 sessions with 10 versions each, about 24,000 edges and 2 plans, runs the storage tiers, and checks what people wait for. Measured on an M-series Mac (the test's limits are the brief's, and the figures are printed):

| | Measured | Limit |
|---|---|---|
| Catalog and graph load (best of 3) | about 15 ms | 500 ms |
| Search index after one handoff changes | about 95 ms (the first build, 1.1 s) | 300 ms |
| Store without the graph | 35.3 MB (450 MB as saved) | 40 MB |
| Graph (live log and snapshot) | 9.7 MB | 10 MB |
| Sessions neither placed nor in `unplaced()` | 0 | 0 |

Search keeps each session's finished document while its files are unchanged (`sessionDocs` in [core/search.js](../src/core/search.js)), so one change tokenizes one session instead of all of them. Before that it took about 830 ms. [Storage](#removed-handoffs-the-storage-tiers) measures size on its own.
