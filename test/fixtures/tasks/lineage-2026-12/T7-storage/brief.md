<!-- carrycontext:task v1 -->
# Task T7: Storage tiers

- **Tag:** cc-q5a65x
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T1 (cc-8583p0) accepted. Read `../T1-identity-graph/result.md` and `docs/LINEAGE.md` first.
- **Unblocks:** T6, T9
- **Branch:** feature/T7-storage (from `main` after T1 is merged)
- **Model / effort:** Sonnet 5.5 / high. The rules are clear, but deleting data has to be exactly right.
- **Status:** accepted

## Goal

Keep the store small and fast as projects grow, without ever breaking lineage and without losing a session's latest handoff.

## Background (measured 2026-12-09 in this repo)

| | Size |
|---|---|
| 34 saved handoffs | 314 KB (about 9 KB each) |
| The same handoffs, gzip-compressed | 61 KB (about 5×) |
| All backups | 3.8 MB |
| Claude Code's own transcripts for this project | 56 MB |

- **Projection at 20 sessions a day for a year (about 5,000 sessions):** up to about 450 MB under today's rule (`handoffLimit` = 10 versions per session). The target is about 10 to 15 MB, lineage included.
- **Speed matters more than space.** Search re-reads every file, so it slows down long before disk fills.

## Scope

1. **Version tiers** (a session's **latest** version always stays plain `.md`):
   - Earlier versions older than `carrycontext.storage.compressAfterDays` (default 7) become `.md.gz`, using the built-in `zlib`.
   - Earlier versions older than `carrycontext.storage.keepVersionsDays` (default 30) are deleted.
   - `handoffLimit` still caps the number of versions.
2. **Archive finished branches:** branches merged into the base, or deleted, and idle for 14 days.
   - Their handoffs move into one file, `handoffs/_archive/<slug>.jsonl.gz`, with one record per handoff: `{file, at, meta, text}`.
   - The catalog lists archived branches from the archive's index without unpacking it. Opening one unpacks only that handoff, into a read-only temporary document.
3. **Size limit:** `carrycontext.storage.maxMB` (default 200).
   - When over the limit, prune in this order: compressed versions, then archived versions, oldest first.
   - **Never** delete any session's latest handoff, the graph, the decision log or the usage ledger. If the limit still can't be met, warn once and stop.
4. **Lineage safety:** every handoff removed or archived gets a T1 `tombstone` record (archived, or deleted with its reason). Its node and edges stay, so lineage never breaks.
5. **Readers:**
   - `catalog`, `search`, `listSaved`, the MCP handoff tools and the chat's retrieval all read `.md.gz` and archives transparently. Put this in one helper, `readHandoffText(entry)`.
   - The search index updates only what changed (by size and modification time), archives included.
6. **Backups:** include `graph/`, and compress each backup into a single `.tar.gz`-style bundle made with built-in modules only, or else a gzip per file. Restore must still work, and so must restoring older uncompressed backups.
7. **Command: CarryContext: Show Storage Use.** It breaks usage down into latest, versions, compressed, archives, graph, decisions, usage and backups, with what the next cleanup would free. **Clean Up Now** runs the tiers immediately, showing a dry-run preview first.
8. **When cleanup runs:** after each handoff is saved, at most once an hour. Never at the same time as another cleanup: use a lock file in the store, the same way the hooks avoid running twice.

## Out of scope

Changing the handoff format (T1) or what the graph contains (T1).

## Files

- **New:** `src/core/storage.js`, `test/storage.test.js`
- **Changed:** `src/core/catalog.js`, `src/core/search.js`, `src/core/backup.js`, `src/core/handoff.js` (`pruneHistory` call), `src/mcp/tools/handoffs.js`, `package.json` (settings, command), one line in `src/extension.js` (or `src/features/storage.js`)

## Acceptance criteria

- [ ] Compressing and decompressing gives byte-identical text. The catalog's output (titles, keys, versions) is identical before and after compressing (tested).
- [ ] Archiving and then opening an archived handoff gives identical text. Archived branches are listed under "Older branches".
- [ ] No test can make cleanup delete a session's latest handoff, the graph, decisions or usage, under any settings or size limit.
- [ ] Every removed or archived handoff has a tombstone, and `ancestors` and `descendants` through it still work.
- [ ] A synthetic store of 5,000 sessions × 10 versions, run through the tiers, fits within 15 MB plus the graph. Record the measured size in result.md.
- [ ] Search after a change re-reads only the changed files (counted in a test).
- [ ] Old uncompressed backups still restore, and so do new compressed ones.
- [ ] Two cleanups running at the same time can't both proceed (lock tested).

## Validation

`npm run check` · `npm run test:coverage` · `npm run test:vscode` · manual: Show Storage Use on this repo, and paste the breakdown into result.md.

## Gotchas

- Clocks: use file modification times, never parse ages from file names.
- Windows: rename and replace can fail while a file is open. Write to a temp file and rename it, and retry once.
- Ask the user before every git action, and add no Co-Authored-By line.

## Result

Write `result.md` here in the README's format.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-10 · cc-mzatpq · Ready: T1 accepted. Notes from T1: implement storage engines through the `Engine` typedef in `src/core/graph/store.js` and `registerEngine`; `read()` must equal folding every record with `new Model().apply()` (see the snapshot test in test/graph.test.js). Scope addition: versions `pruneHistory` already deleted still have handoff nodes pointing at missing files, so tombstone those too (a one-time pass), as well as every version T7 removes from now on.
- 2026-12-10 · user · Started in `~/projects/carrycontext-T7` on `feature/T7-storage` from 6bc0ef1.
- 2026-12-10 · cc-mzatpq · Header metadata: Unblocks now includes T9 (graph compaction), added to the plan today. The task itself is unchanged.
- 2026-12-11 · cc-mzatpq · Accepted: result.md checked against git (96de256), cited tests exist, check, test:coverage, eval and test:vscode re-run. Merged into main as 341bc9e (conflicts in 6 files, both sides kept; one sidebar test relaxed because T2 marks rows 'resumable'). User decision: the size criterion becomes about 35 MB plus the graph (measured 34.8 MB), replacing the 15 MB estimate, which was wrong. The graph itself (69.7 MB) is T9's job. Open: synchronous cleanup in the save path, the '0 branchs' wording, a branch literally named `_archive`.
