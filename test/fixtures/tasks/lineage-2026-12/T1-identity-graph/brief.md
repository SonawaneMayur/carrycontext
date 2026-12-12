<!-- carrycontext:task v1 -->
# Task T1: Identity and graph store

- **Tag:** cc-8583p0
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** none (only P0 in the README)
- **Unblocks:** T2, T3, T4, T7, T8, and through them T5 and T6
- **Branch:** feature/T1-identity-graph (from `main`)
- **Model / effort:** Opus 5.5 / xhigh. Every other task builds on the formats this task sets, so mistakes here spread.
- **Status:** accepted

## Goal

Give every session, handoff, task and plan a permanent tag, and keep every session's full ID. Record how they relate in an append-only lineage graph. Put all graph access behind one `GraphStore` interface, so the storage behind it can change later without touching anything that uses it.

## Background

- Session IDs are cut to 8 characters everywhere, so no session can be resumed from what's stored. See `src/core/handoff.js` (`renderDoc`, `- **Sources:**`, about line 698), `src/core/catalog.js` (`readMeta`, session `key`), `src/core/search.js:76` and `src/sidebar.js:219`.
- The user chose a **graph data model in append-only plain files** over a graph database. Their reasons:
  - CarryContext has no runtime dependencies (`scripts/check.js` fails if any are added).
  - VS Code `^1.85` ships Node 18, which has no `node:sqlite`.
  - Handoffs must stay plain files that any assistant can read.
  - At 5,000 sessions the whole graph is only a few MB.
- Model it on the decision log, `src/core/decisions.js`: append-only, its integrity is checked, and the MCP server reads it too.
- Shared store: `storeDir(cwd)` in `src/core/config.js` sits in the **main** folder, so every worktree shares one graph.
- Nothing in `src/core/` may import `vscode`, because the CLI, the hooks and the MCP server use it too.

## Scope

1. **Tags:** `src/core/graph/tags.js`.
   - Use exactly the scheme in `../plan.json` → `tagScheme`: Crockford base32 in lowercase, 6 characters, derived from sha256 of the key.
   - The keys are `<provider>:<full id>`, `plan:<id>`, `task:<plan>:<task>`, `thread:<uuid>` and `external:<…>`.
   - Expected results:
     - `claude:8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1` → `cc-mzatpq`
     - `plan:lineage-2026-12` → `cc-trn2vx`
     - `task:lineage-2026-12:T1` → `cc-8583p0`
   - On a collision, lengthen only the newer node's tag to 8 characters.
   - Export a tag regex: `/^cc-[0-9a-hjkmnp-tv-z]{6}([0-9a-hjkmnp-tv-z]{2})?$/`.
2. **Topic tags:** at most 5 lowercase `#words`.
   - Take them from the top folders and module names of the files a session touched, plus goal keywords that aren't stop words.
   - Run them through `redactSecrets` and `sanitize` first. No LLM.
3. **Graph store:** `src/core/graph/store.js` (the interface and a factory) and `src/core/graph/jsonl.js` (the storage).
   - Files: `<storeDir>/graph/graph.jsonl` and `<storeDir>/graph/graph.snapshot.json`.
   - Every write is one appended line under 4 KB (`fs.appendFileSync`), so two processes (hook, extension, MCP) writing together can't split a line.
   - Corrupt or partial lines are skipped, counted and reported by `verify()`. Loading never fails because of them.
   - Snapshot: fold the log into the snapshot once it passes 5,000 lines or 2 MB. Loading the snapshot plus the rest of the log must give the same result as replaying the whole log.
   - Cache the loaded graph in memory, keyed on the log's and the snapshot's size and modification time.
4. **Header fields in handoffs.** These are additions to format v1: old readers ignore unknown fields.
   - `- **Tag:** cc-xxxxxx`
   - `- **Parent:** cc-yyyyyy` (left out when there's none)
   - `- **Session IDs:** claude \`<full id>\`, codex \`<full id>\``
   - `- **Task:** cc-zzzzzz (T<n>)` when the session belongs to a task
   - `- **Topics:** #a #b`
   - Leave the existing `- **Sources:**` line **exactly as it is**, because `catalog.readMeta` builds session keys from it and existing keys must not change.
   - `readMeta` also parses the new fields. The `Session` type gains `tag`, `parent`, `task`, `topics` and `sessionIds`.
5. **A `## Lineage` section in handoffs:** parent, children, task, and up to 5 related sessions, as tags with titles. Add it to `RENDER_ORDER` after `Other recent sessions`.
6. **Writes:** `updateHandoff` and the hook path record:
   - the session node, the handoff node, and a `handoff_of` edge between them
   - an `on_branch` edge
   - `touches` edges for edited files (paths relative to the project, at most 50)
   - `continues` when a parent is found
7. **Finding the parent:**
   - `resumePrompt()` adds the line `CarryContext tag: cc-xxxxxx (continue from this session)`.
   - `detectParent(messages)` looks for that line, or for a handoff's `- **Tag:**` line, in the first two user messages.
   - Also cover the handoff Claude Code's SessionStart hook injects (`src/core/claudeHooks.js`). Find out how that text appears in the transcript, and document what you found.
8. **Backfill.** The first time the graph loads with an empty log:
   - Import every saved handoff. Their IDs are 8 characters only, so mark those nodes `partialId: true` and key them with `<provider>:<8 chars>`.
   - Import every `.carrycontext/tasks/*/plan.json`: plan node, task nodes, `part_of` edges, and `continues` from the plan's parent session.
   - Make backfill idempotent: running it again changes nothing.
9. **Queries on `GraphStore`.** All of them guard against cycles and limit depth.
   - `getNode`, `findBySession(provider, id)` (finds by full ID and also by 8-character prefix)
   - `neighbors(id, {types, direction})`, `ancestors(id, {depth})`, `descendants(id, {depth})`
   - `related(id, {limit})`: shared files, same branch, same task
   - `unplaced()`: session nodes with no `continues`, `part_of`, `related` or `root` edge, and no user decision recorded
   - `verify()`
10. **docs/LINEAGE.md:** the tag scheme, record format, edge types, the `GraphStore` API, header fields, and how to add a storage engine.

## Out of scope

- Any UI: tree rows (T3), resume (T2), the lineage panel (T3), the chat (T4).
- Compressing or archiving handoffs (T7). T1 only adds the `tombstone` record that T7 will write.
- MCP tools (T3 and T8).

## Contracts (other tasks build on these: change them only with a note under `## Contract changes` in your result)

**Record format** (one JSON object per line, `v: 1`):

```json
{"v":1,"op":"node","id":"cc-8583p0","kind":"task","attrs":{"title":"Identity and graph store","plan":"cc-trn2vx","status":"ready"},"by":"import","ts":"2026-12-09T00:00:00.000Z"}
{"v":1,"op":"edge","id":"e-<12 hex of sha256(from|type|to)>","from":"cc-8583p0","to":"cc-trn2vx","type":"part_of","by":"import","confidence":1,"ts":"…"}
{"v":1,"op":"unlink","edge":"e-…","by":"user","ts":"…"}
{"v":1,"op":"tombstone","id":"cc-…","reason":"handoff archived","by":"auto","ts":"…"}
```

- **Node kinds:** `session`, `handoff`, `plan`, `task`, `thread`, `branch`, `file`, `commit`, `external`.
- **Node attributes by kind:**

  | Kind | Attributes |
  |---|---|
  | `session` | `provider`, `sessionId` (full), `partialId?`, `title`, `branch`, `folder`, `firstAt`, `lastAt`, `topics[]` |
  | `handoff` | `file` (relative to the store), `at`, `session` (a tag) |
  | `task` | `plan`, `taskId`, `title`, `status`, `folder`, `branch` |
  | `thread` | `name` |
  | `external` | `url?`, `title`, `summary?` |

- **Edge types:**

  | Edge | Means |
  |---|---|
  | `continues` | child → parent |
  | `forks` | child → parent |
  | `merges` | from → into |
  | `part_of` | → task, plan or thread |
  | `related` | either way, stored once |
  | `touches` | → file |
  | `on_branch` | → branch |
  | `handoff_of` | handoff → session |
  | `result_of` | result → task |
  | `root` | a session the user kept as new |

- **`by`:** `explicit` (the tag was in the prompt), `auto` (scored), `user` (chosen by the user), `import`.
- **Idempotent:** node attributes merge, and the newest `ts` wins for each key. An edge with the same `id` is stored once. `unlink` hides an edge but never deletes the line.

**GraphStore API** (`require('./core/graph/store').openGraph(cwd)`): `addNode`, `addEdge`, `unlink`, `tombstone`, `getNode`, `findBySession`, `neighbors`, `ancestors`, `descendants`, `related`, `unplaced`, `nodes({kind})`, `verify`, `snapshot`. All synchronous. Reads come from the in-memory copy.

## Files

- **New:** `src/core/graph/tags.js`, `src/core/graph/store.js`, `src/core/graph/jsonl.js`, `src/core/graph/backfill.js`, `docs/LINEAGE.md`, `test/graph.test.js`, `test/tags.test.js`
- **Changed:** `src/core/handoff.js` (header, Lineage section, writes, resumePrompt), `src/core/catalog.js` (readMeta, Session type), `src/core/claudeHooks.js` (only if parent detection needs it), `test/handoff.test.js`, `test/catalog.test.js`

## Acceptance criteria

- [ ] The three tags under Scope 1 come out exactly as listed, and the tag regex accepts or rejects as specified.
- [ ] New handoffs have the Tag, Session IDs (full) and Topics lines, plus Parent and Task when they apply. The Sources line hasn't changed, and the catalog keys of existing fixture handoffs are identical before and after.
- [ ] Appending the same node or edge twice leaves one node or edge. `unlink` hides an edge, and the line is still in the file.
- [ ] Two child processes appending 500 records each at the same time leave 1,000 lines that all parse.
- [ ] A corrupt line in the middle is skipped and reported by `verify()`. The other records load.
- [ ] Snapshot plus remaining log equals replaying the whole log, checked by a test.
- [ ] Ancestors and descendants stop at cycles and respect `depth`.
- [ ] Backfill on a fixture store with 8-character IDs creates `partialId` nodes. Backfilling a plan.json gives the plan, task, `part_of` and `continues` records from this plan. Running backfill twice adds nothing.
- [ ] `resumePrompt` includes the tag line, and `detectParent` finds it, both from the resume prompt and from a pasted handoff.
- [ ] A synthetic graph of 5,000 sessions and about 25,000 edges loads in under 300 ms (measured in a test, with headroom for CI).
- [ ] `src/core/graph/*` doesn't import `vscode`, and `package.json` still has no `dependencies`.
- [ ] docs/LINEAGE.md describes everything under Contracts.

## Validation (run these, and paste the summary lines into result.md)

- `npm run check`
- `npm run test:coverage` (lines ≥ 90, functions ≥ 85, branches ≥ 75)
- `npm run eval`: no regressions, because the handoff rendering changes. If scores only move because of the new header lines, explain it and save the baseline only with the user's approval.
- `npm run test:vscode`

## Gotchas

- `renderDoc` is used for every handoff, including moved questions and stories (`writeMovedHandoff`, `seedStory`). Keep them all valid.
- `catalog.load` caches metadata in `handoffs/index.json` with `INDEX_VERSION = 1`. Bump it when `Meta` changes, so old caches are re-read.
- Codex and Gemini session IDs have different formats from Claude's. Store whatever the adapter returns as `ref.id`.
- The git rules in project memory: ask the user before every commit, branch or push, and don't add a Co-Authored-By line.

## Result

Write `result.md` next to this brief, in the format in [../README.md](../README.md#result-format-resultmd-written-by-the-tasks-session). In **Notes for dependent tasks**, include the final `GraphStore` signatures and anything you found about how SessionStart-injected handoffs appear in Claude transcripts.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-09 · user · Started in `~/projects/carrycontext-T1` on `feature/T1-identity-graph` from f7c6e5f.
- 2026-12-09 · cc-akg9df · T1 done: result.md written; committed as 6bc0ef1 on `feature/T1-identity-graph` (not pushed).
- 2026-12-10 · cc-mzatpq · Accepted: result.md checked against git (6bc0ef1), all evidence tests exist, check, test:coverage, eval and test:vscode re-run on the branch. Merged into main.
