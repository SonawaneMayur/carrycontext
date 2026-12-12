<!-- carrycontext:task-result v1 -->
# Result: T1 Identity and graph store

- **Task:** cc-8583p0 (T1)
- **Plan:** cc-trn2vx
- **Session:** claude `329644ad-4657-4714-8f32-ddfa3a0fe05c` (tag cc-akg9df)
- **Model / effort used:** Opus 5.5 / xhigh
- **Branch:** feature/T1-identity-graph
- **Commits:** 6bc0ef1 Add session tags and the lineage graph (T1)
- **Status:** done

## Acceptance criteria

Test names are from `test/*.test.js`.

- ✅ The three tags under Scope 1 come out exactly as listed, and the tag regex accepts or rejects as specified. (evidence: tags.test.js "the tags plan lineage-2026-12 gave out come out exactly", "the tag pattern accepts 6 or 8 Crockford characters and nothing else")
- ✅ New handoffs have the Tag, Session IDs (full) and Topics lines, plus Parent and Task when they apply. The Sources line hasn't changed, and the catalog keys of existing fixture handoffs are identical before and after. (evidence:
  - handoff.test.js:
    - "a handoff names its session: Tag, full Session IDs and Topics; Sources and the catalog key stay as they were"
    - "a chat started from the resume prompt continues that session: Parent line, Lineage both ways"
    - "a session on a task branch belongs to that task: Task line and Lineage"
  - catalog.test.js: "reads the lineage lines; the key and everything else read as before they existed", and the unchanged "reads the header: sources, providers and verification counts")
- ✅ Appending the same node or edge twice leaves one node or edge. `unlink` hides an edge, and the line is still in the file. (evidence: graph.test.js "the same node or edge added twice is stored once; attributes merge, newest first", "unlink hides an edge and keeps its line; only the user brings back what the user removed")
- ✅ Two child processes appending 500 records each at the same time leave 1,000 lines that all parse. (evidence: graph.test.js "two processes appending 500 records each at the same time leave 1,000 whole lines")
- ✅ A corrupt line in the middle is skipped and reported by `verify()`. The other records load. (evidence: graph.test.js "a damaged line is skipped and reported by line; a cut-off last line waits, and never swallows the next")
- ✅ Snapshot plus remaining log equals replaying the whole log, checked by a test. (evidence: graph.test.js "snapshot plus the rest of the log is exactly a full replay", which compares `Model.toJSON()` deeply; also "a snapshot that no longer fits the log, or is damaged, is ignored")
- ✅ Ancestors and descendants stop at cycles and respect `depth`. (evidence: graph.test.js "ancestors and descendants: nearest first, each once, cycle-safe, never deeper than asked")
- ✅ Backfill on a fixture store with 8-character IDs creates `partialId` nodes. Backfilling a plan.json gives the plan, task, `part_of` and `continues` records from this plan. Running backfill twice adds nothing. (evidence: graph.test.js "first open imports saved handoffs and plans, once; importing again adds nothing", which uses this plan's real tags; "findBySession: a full id, the 8 characters old handoffs show, and an imported partial id" covers the partial → full upgrade)
- ✅ `resumePrompt` includes the tag line, and `detectParent` finds it, both from the resume prompt and from a pasted handoff. (evidence: handoff.test.js "a chat started from the resume prompt continues that session: Parent line, Lineage both ways"; the SessionStart case is in "a new Claude chat the SessionStart hook gave a handoff probably continues it; after /compact it's the same chat")
- ✅ A synthetic graph of 5,000 sessions and about 25,000 edges loads in under 300 ms. (evidence: graph.test.js "5,000 sessions and about 25,000 edges load in well under 300 ms". The graph has 8,100 nodes, 24,999 edges and 33,099 lines, 6.8 MB. On an M-series Mac it replays fully in ~40 ms and loads from the snapshot in ~25 ms.)
- ✅ `src/core/graph/*` doesn't import `vscode`, and `package.json` still has no `dependencies`. (evidence: graph.test.js "nothing in src/core/graph imports vscode, and the package has no runtime dependencies")
- ✅ docs/LINEAGE.md describes everything under Contracts. (evidence: docs/LINEAGE.md has sections on tags and keys, the record format, node kinds and attributes, edge types, `by`, merge rules, storage and the snapshot, the API with signatures, header lines, the Lineage section, parent detection, the first-open import and adding a storage engine)

## Validation

- `npm run check`: exit 0 ("all files pass the syntax check; package.json and the citation are valid").
- `npm run test:coverage`: exit 0. 305 tests: 304 pass, 0 fail, 1 skipped. The skip is an existing Apple-helper test that is skipped on this machine. Coverage of all files: lines 98.61%, functions 97.19%, branches 88.57%. Lines are ≥ 99.66% for every file in `src/core/graph/`.
- `npm run test:vscode`: exit 0, 6 passed, 0 failed. It ran with `NODE_PATH` set to the main checkout's `node_modules`, and with the main checkout's VS Code builds linked inside the worktree's (gitignored) `.vscode-test/`.
- `npm run eval`: no regressions. All 10 checks are level with the baseline, 28/33 (85%). The 5 failing checks fail in the baseline too (codex-tools, decision-noise, release-stale-goal). The new header lines don't affect the size check (8/8). No baseline was saved.
- No TypeScript run: the project has no tsconfig and TypeScript isn't installed. The new files are `// @ts-check` for the editor.

## Changed files

**New**
- `src/core/graph/tags.js`: tags (`tagOf`, `TAG_RE`, `keys`), `headerTag`, topic tags, `projectPath`.
- `src/core/graph/model.js`: record checks and the fold (merge, unlink, tombstone), the snapshot state (`toJSON`/`fromJSON`), and every query. It doesn't depend on any engine.
- `src/core/graph/jsonl.js`: the `jsonl` engine: append-only log, snapshot, cache, incremental tail reads, `verify()`.
- `src/core/graph/store.js`: `openGraph`, `GraphStore`, `registerEngine`, `graphDir`. Write rules: idempotent, `fillOnly`, `by` ranking, user unlinks.
- `src/core/graph/lineage.js`: `resumeLine`, `detectParent`, `linkTo`, `recordSessions`, `recordHandoff`, `lineageOf`, `renderLineage`.
- `src/core/graph/backfill.js`: the first-open import of plans and saved handoffs.
- `docs/LINEAGE.md`: the contract.
- `test/graph.test.js`, `test/tags.test.js`: new tests.

**Changed**
- `src/core/handoff.js`:
  - The header lines and the `Lineage` section, after "Other recent sessions".
  - `recordLineage()` writes sessions before the handoffs are written, and `recordHandoff()` runs after each save.
  - `updateHandoff` also returns `tag` and `lineageError`.
  - `resumePrompt` adds the tag.
  - `graph/` is added to `.carrycontext/.gitignore`.
- `src/core/catalog.js`:
  - `readMeta` reads Tag, Parent, Task (with its id), Topics and Session IDs; `Session` carries them.
  - `INDEX_VERSION` is 2.
  - It exports `MOVED_SESSION`.
- `src/providers/claude.js`: collects SessionStart hook output into `ref.injected`, not as messages.
- `src/providers/types.js`: `SessionRef.injected`.
- `src/core/backup.js`: `graph` is added to `PARTS`.
- `src/core/search.js`: the store's `graph/` folder isn't indexed.
- `test/handoff.test.js`:
  - Five lineage tests.
  - The compact-all test now checks the Sources line itself.
  - A moved question carries no lineage lines.
  - `resumePrompt` adds no tag without a handoff.
- `test/catalog.test.js`: tests for the lineage fields and for re-reading a version-1 index.
- `test/hooks.test.js`: `processPayload` records the session once, by its full id.

`src/core/claudeHooks.js` didn't need a change: the SessionStart hook already prints the handoff, which now includes its Tag.

## Contract changes

1. **Node records carry `key`**: the key the id was made from, written when a node first gets that key. A reader needs it to resolve a key after reloading, to handle tag collisions, and to give a session imported by 8 characters its full key without changing its tag. A node can have two keys.
2. **Handoff key**: `handoff:<file relative to the store>`. The plan's tag scheme had no key for handoffs.
3. **Branch, file and commit ids are readable, not tags**: `branch:<name>`, `file:<path relative to the project, with />`, `commit:<sha>`. Each is also the node's key. This avoids collisions and keeps the log readable.
4. **More attributes:**
   - `plan`: `planId`, `title`, `status`, `created`, `folder` (the brief listed none).
   - `task`: also `model`, `effort`, `needs[]`.
   - `branch`: `name`. `file`: `path`.
   - Strings are cut at 1,000 characters and lists at 50.
5. **`Meta` / `Session` also have `taskId`** ("T1"), read from `- **Task:** cc-… (T1)`.
6. **Two more files than the brief listed**: `model.js` (the fold and queries, so a new engine reuses them) and `lineage.js` (what handoffs record and show).
7. **Providers can set `ref.injected: [{source, text, ts}]`** on a `SessionRef` while reading a session. Claude does this. It is how a SessionStart-injected handoff is detected.
8. **The resume tag goes at the end of the same line**, as `… "Next steps". CarryContext tag: cc-xxxxxx (continue from this session).`, not on a new line. A line break inside a quoted argument breaks terminal launches on Windows `cmd`.
9. **The header `Tag` is the session's tag, not the handoff's.** For a merged compact-all handoff, it is the most recently active session's tag, which `Session IDs` lists first. Handoff files get their own nodes, tagged from the `handoff:` key.
10. **`root` is a self-loop** (session → itself). `addEdge` refuses a self-loop of any other type.
11. **`unplaced()`** treats `continues`, `forks`, `merges`, `part_of`, `related` and `root` (either direction) as placing a session. It also leaves out any session the user linked or unlinked.
12. **`findBySession` matches 8-character prefixes only for ids that start with 8 hex digits.** Gemini's `session-…` ids share their first 8 characters.
13. **Moved questions get no session node.** They are not sessions.
14. **API additions**:
    - `openGraph(cwd, {engine, backfill})`, `registerEngine`, `graphDir`.
    - `GraphStore.findByKey`, `idFor`, `model`, `warnings`.
    - `addEdge` returns `null` when the user had removed the edge.
    - `verify()` reports `snapshot.matches` only for a snapshot that fits the log.

## Open issues

- **Plans are imported only on the graph's first open.**
  - A plan.json written later is not picked up by itself, so whatever creates plans (T5) must add them, for example with `importPlan(graph, plan, folder)` from backfill.js.
  - Plan and task statuses that change after import aren't synced either: `fillOnly` never overwrites. Update them with `addNode` without `fillOnly`.
  - When this branch reaches main, the first open there imports lineage-2026-12 as plan.json is at that moment.
- **The SessionStart link is the one guess** (`auto`, 0.7). Every new hooked Claude chat (startup or /clear) is linked to the session whose handoff its branch had, even if the chat is about something else. The Lineage section marks it *(linked automatically)*, and a user unlink is final. T8 may want to review these.
- **SessionStart sources `clear` and `resume` weren't seen in local transcripts.** Only `startup` and `compact` were, so the handling of `clear` follows the naming pattern.
- **A rare tag race:** two processes adding different keys with the same 6-character tag at the same moment could both take the short tag. `verify()` reports it as a conflict. The odds are about 1 in 2 billion per pair of keys.
- **Nothing tombstones yet.** Handoff nodes for versions that `pruneHistory` deleted stay in the graph, pointing at missing files.
- **CHANGELOG and version are untouched**, left to T6.
- The worktree has a gitignored `.vscode-test/` with links to the main checkout's VS Code builds. It can be deleted.

## Notes for dependent tasks

**GraphStore**

`const { openGraph } = require('./core/graph/store')` (from `src/`). Every method is synchronous; reads are in memory and refreshed when the files change.

```ts
openGraph(cwd, { engine = 'jsonl', backfill = true } = {}): GraphStore   // one per graph folder and engine per process
registerEngine(name, factory: (dir) => Engine): void
graphDir(cwd): string                                                    // <store>/graph

addNode({ kind, key, id?, attrs = {}, by = 'auto', fillOnly = false }): Node
addEdge({ from, to, type, by = 'auto', confidence = 1 }): Edge | null     // null: the user removed it
unlink(edgeId, { by = 'user' } = {}): boolean
tombstone(id, { reason, by = 'auto' }): boolean
getNode(id): Node | undefined
findByKey(key): Node | undefined
findBySession(provider, id): Node | undefined                           // full id or 8-character prefix
neighbors(id, { types?, direction = 'both', includeHidden = false } = {}): { edge, node, direction }[]
ancestors(id, { depth = 10, types? } = {}): { node, depth, edge }[]
descendants(id, { depth = 10, types? } = {}): { node, depth, edge }[]
related(id, { limit = 5 } = {}): { node, score, reasons }[]
unplaced(): Node[]
nodes({ kind?, includeTombstoned = false } = {}): Node[]
verify(): { ok, lines, records, corrupt, corruptCount, unsupported, partialTail, conflicts, dangling, nodes, edges, hidden, tombstoned, snapshot, warnings }
snapshot(): { written, lines, bytes }
idFor(kind, key): string

Node = { id, kind, keys, attrs, by, ts, updated, tombstone? }
Edge = { id, from, to, type, by, confidence, ts, hidden? }
```

**Lineage helpers** (`core/graph/lineage.js`):
- `resumeLine(tag)`
- `detectParent(messages, { injected })` → `{ tag, by, via } | null`
- `linkTo(graph, from, tag, by, confidence)`, which refuses self-links and cycles
- `recordSessions`, `recordHandoff`
- `lineageOf(graph, id)` → `{ parent, task, plan, children, related }`
- `renderLineage(info)`

**Tags** (`core/graph/tags.js`): `tagOf(key, 6 | 8)`, `keys.*`, `isTag`, `headerTag(text)`, `topicTags`.

**How SessionStart-injected handoffs appear in Claude transcripts.** Claude Code never writes hook output as a user or assistant message. It writes an entry just before the first prompt, with its own earlier timestamp:

```json
{"type":"attachment","timestamp":"…","attachment":{"type":"hook_success","hookEvent":"SessionStart","hookName":"SessionStart:startup","content":"<stdout>","stdout":"<stdout>","stderr":"","exitCode":0,"command":"…","toolUseID":"…"}}
```

- This was checked in local transcripts from Claude Code 2.1.304 to 2.1.340. Newer versions add `hookKinds`.
- `hookName` ends in the source: `startup`, `compact`, and presumably `clear` and `resume`.
- The adapter keeps at most 3 of these, each cut to 4,000 characters, in `ref.injected`.
- `detectParent` counts only `startup` and `clear`, injected no later than the first prompt.
- Codex and Gemini have no such hook today. If one gets it, its adapter can fill `ref.injected` the same way.

**Per task**

- **T2 (resume):**
  - `resumePrompt` already appends the tag, and `updateHandoff` returns `tag`.
  - Find a session from a handoff's Tag, or from the 8 characters a Sources line shows, with `findBySession`.
  - `readMeta` gives `sessionIds` (full ids) to reopen sessions.
- **T3 (lineage view, MCP):**
  - Use `ancestors`/`descendants`/`neighbors`/`related`, and `lineageOf` + `renderLineage` for text.
  - Hidden edges are left out unless you ask for `includeHidden`.
  - Tombstoned nodes are still returned by `getNode`, with `tombstone` set.
- **T4 (chat):**
  - Threads use `keys.thread(uuid)`.
  - Pasting a thread's, plan's or task's `- **Tag:**` line into a prompt makes the session `part_of` it (`explicit`).
- **T5 (planner):**
  - Add plans and tasks to the graph when you write plan.json, because backfill won't. Keep the tags plan.json gives (`addNode({id})`).
  - Sessions on a task's `branch` become `part_of` it automatically (`auto`, 0.9), unless its status is `superseded`.
- **T7 (storage):**
  - Implement the `Engine` typedef in store.js and register it with `registerEngine`.
  - `read()` must equal folding every record with `new Model().apply()`. The snapshot test in graph.test.js shows how to check it.
- **T8 (placement):**
  - `unplaced()` lists candidates.
  - Write user decisions with `by: 'user'`; a user unlink is never undone automatically.
  - Use a self-loop `root` edge for "keep as new".
  - `SESSION_START_CONFIDENCE` (0.7) and `BRANCH_TASK_CONFIDENCE` (0.9) are exported from lineage.js.
