<!-- carrycontext:task v1 -->
# Task T9: Graph compaction

- **Tag:** cc-fy0d6a
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T2, T3, T4 and T7 accepted and merged into `main`. Read their `result.md` files, T1's result and `docs/LINEAGE.md` first.
- **Unblocks:** T6
- **Branch:** feature/T9-graph-compaction (from `main` after T2, T3, T4 and T7 are merged)
- **Model / effort:** Sonnet 5.5 / high. A storage-format change with a migration. The design is set here, but old graphs must still load.
- **Status:** in-progress

## Goal

Keep the lineage graph small and fast as handoffs pile up, without ever breaking lineage between sessions, plans and tasks.

## Background

- T7's scale test (`test/storage.scale.test.js`: 5,000 sessions × 10 versions, a year of heavy use) measured the **graph at 69.7 MB**: the log is 29.8 MB and the snapshot 39.9 MB. That's twice the size of all the handoffs after T7's tiers (about 35 MB). The first open's import of 50,000 handoffs took about 10 s.
- **Cause 1:** T1 records every saved handoff *version* as its own node (`kind: 'handoff'`, key `handoff:<file>`) with a `handoff_of` edge (`recordHandoff` in `src/core/graph/lineage.js`). T7 then tombstones the versions it removes, and tombstoned nodes stay in the snapshot with all their edges.
- **Cause 2:** the log (`graph/graph.jsonl`) is never shortened. The snapshot records how far into the log it has read (`src/core/graph/jsonl.js`), but every line stays forever, and the snapshot is a second full copy.
- **Code that relies on per-version handoff nodes today** (check the merged code; this list was taken from the task branches):
  - T4 chat: `findByKey(keys.handoff(file))`, then `neighbors(…, ['handoff_of'])` to reach the session
  - T3 lineage view: handoff nodes by their `file`, through `handoff_of`, shown as "removed" when tombstoned
  - T7 storage: `forgetHandoffs(cwd, files, reason)` tombstones versions by `keys.handoff(...)`
- T1's contract already lets a node have **more than one key**. This design relies on that.
- The rules from T1 still hold: append-only, writes that can be repeated safely, a single line under 4 KB, writes from several processes at once, no runtime dependencies, no `vscode` import in `src/core/`.

## Scope

1. **One handoff node per session.**
   - `recordHandoff` adds each new version's `handoff:<file>` as an **extra key** on the session's single handoff node.
   - It updates `attrs.latest` (file and time) and keeps `attrs.versions` as a list of `{file, at}`, newest first, at most `handoffLimit` long.
   - `findByKey(handoff:<any version file>)` must still return that node, so the T3, T4 and T7 code keeps working without changes. If some of it does need a change, make it here and record it under Contract changes.
2. **Removing versions.** T7's `forgetHandoffs` stops tombstoning nodes for a session's version files. It writes a record that drops those files from `attrs.versions`, and the keys can stay. A whole handoff node is tombstoned only when its session's **latest** handoff is gone. That's rare, because T7 never deletes a latest.
3. **Reading older graphs.** When a graph has the old one-node-per-version shape, loading folds those nodes into one per session (by `attrs.session`). Their keys merge onto the surviving node, and duplicate `handoff_of` edges collapse.
   - This must be repeatable: loading the same log twice gives the same result.
   - Running old and new code side by side must stay safe. New code reads old records; old code reading new records must not crash, even if it shows fewer versions.
4. **Log rotation.** Once a snapshot has been written:
   - the part of the log it covers moves into a compressed segment, `graph/segments/<n>.jsonl.gz` (built-in `zlib` only)
   - the live log keeps only the records after the snapshot
   - segments are **kept for audit, never loaded** for normal reads; `verify({ deep: true })` replays them
   - rotation must be safe when two processes run at once: hooks, the extension and the MCP server may all hold the graph open. Use the store's lock, as T7's cleanup does.
5. **A lean snapshot.** It leaves out the attributes and the `touches` and `on_branch` edges of tombstoned nodes, but keeps the node itself (id, kind, keys, tombstone) and every lineage edge: `continues`, `forks`, `merges`, `part_of`, `related`, `root`, `result_of`. Ancestors and descendants never change because of compaction.
6. **A faster first import.** Backfilling 50,000 saved handoffs should take under 3 s, down from about 10 s. Build in memory, then write in a batch, instead of appending line by line.
7. **Docs:** update `docs/LINEAGE.md` (the handoff node, versions, segments, `verify({deep})`) and the storage section T7 added.

## Out of scope

- The handoff file tiers themselves (T7).
- The lineage UI (T3), except where it shows handoff versions.
- Changing tags or the tag scheme.

## Files

- **Changed:**
  - `src/core/graph/lineage.js` (`recordHandoff`)
  - `src/core/graph/model.js` (the fold, migration, lean snapshot state)
  - `src/core/graph/jsonl.js` (rotation, segments, `verify({deep})`)
  - `src/core/graph/store.js`
  - `src/core/graph/backfill.js` (batched import)
  - `src/core/storage.js` (`forgetHandoffs`)
  - T3 and T4 call sites only if they need it
  - `docs/LINEAGE.md`, `test/graph.test.js`, `test/storage.test.js`, `test/storage.scale.test.js`
- **New:** `test/graph.compaction.test.js`

## Acceptance criteria

- [ ] On T7's scale store (5,000 sessions × 10 versions, after the tiers), the graph is **≤ 10 MB on disk** for the live log plus the snapshot, and loads in **under 300 ms**. Segment sizes are reported separately. Record the measured numbers.
- [ ] For every session in that store, **ancestors and descendants are identical** before and after compaction and rotation (tested by comparing them all).
- [ ] `findByKey(handoff:<file>)` resolves for every version file that exists, before and after the change. T3's, T4's and T7's tests pass unchanged, or the changes are listed under Contract changes.
- [ ] A graph written by T1's code (one node per version) loads into the new shape. Loading it twice gives the same state (tested with a fixture written by the old code).
- [ ] Rotation is safe with two processes: one keeps appending while the other rotates. Every record ends up exactly once, either in a segment or in the live log, and `verify({deep: true})` reports no gaps (tested).
- [ ] A damaged segment is reported by `verify({deep: true})` and never affects normal loading (tested).
- [ ] The first import of 50,000 handoffs takes under 3 s on this machine. Record the number.
- [ ] Still no runtime dependencies, and no `vscode` import in `src/core/graph/`.

## Validation

- `npm run check`
- `npm run test:coverage` (lines ≥ 90, functions ≥ 85, branches ≥ 75)
- `npm run test:vscode`: from a worktree, run it with `NODE_PATH` and links inside a real `.vscode-test/`, as the earlier tasks did
- `npm run eval` (no regressions)
- the scale test, with its numbers pasted into result.md

## Gotchas

- **All plan files live only in the main checkout's store:** `~/projects/carrycontext/.carrycontext/tasks/lineage-2026-12/`. Your worktree has no `tasks/` folder. Write `result.md` there, at the full path.
- A segment file must be complete before the live log is shortened. Write it to a temporary file, flush it to disk, rename it, then shorten the log. A crash at any point must lose no records.
- Windows: renaming or shortening a file that another process holds open can fail. Retry once, and otherwise skip rotation this time. Never lose records.
- Ask the user before every git action. Add no Co-Authored-By line.

## Result

Write `~/projects/carrycontext/.carrycontext/tasks/lineage-2026-12/T9-graph-compaction/result.md` in the README's format, including the measured sizes and times.

## Updates

- 2026-12-10 · cc-mzatpq · Brief written, after T7 measured the graph at 69.7 MB for 5,000 sessions × 10 versions. The user approved adding T9.
- 2026-12-11 · cc-mzatpq · Ready: T2, T3, T4 and T7 accepted and merged (main 2c0ef8b). Two notes from the merge: (1) `findHandoff(storeRoot, rel)` in `src/core/pack.js` (used by the lineage panel's `handoffFor`) takes a handoff node's `attrs.file`; when handoffs become one node per session, make `handoffFor` walk `attrs.versions` newest first, and keep its tests passing. (2) T1's test "5,000 sessions and about 25,000 edges load in well under 300 ms" passes alone at 257–278 ms but failed on three branches when suites ran at the same time: make it reliable on slower CI machines as part of the load-time target, without hiding a real slowdown.
