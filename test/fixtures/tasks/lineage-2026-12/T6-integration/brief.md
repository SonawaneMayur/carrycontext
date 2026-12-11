<!-- carrycontext:task v1 -->
# Task T6: Integration and release

- **Tag:** cc-qs501m
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T1, T2, T3, T4, T5, T7, T8 and T9 all accepted
- **Unblocks:** the plan's completion
- **Branch:** feature/T6-integration (from `main` after all tasks are merged), then `main`
- **Model / effort:** Sonnet 5.5 / medium for the integration and docs, then `/code-review high` on the full change
- **Status:** blocked

## Goal

Deliver the plan as one complete, validated release: everything works together, the docs explain it, and there's a final report showing every task's result was checked.

## Scope

1. **Results check.** Run **Collect Task Results** (T5) on `lineage-2026-12`. Every task must be ✅. Resolve any ⚠️ or ❌ before going on, by sending the task back if needed.
2. **Check the pieces work together.** Each check is a manual run, recorded in result.md:
   - Start a chat from a handoff → it gets a `continues` edge (T1 and T2).
   - Resume it from CodeLens, the sidebar and a link (T2).
   - It appears in the lineage panel (T3).
   - Ask about it in `@carrycontext` and in the panel (T4).
   - `/plan` a small goal → start a task → `report_task_result` → Collect Results (T5).
   - Show Storage Use and Clean Up Now (T7).
   - Start a new Codex or Gemini chat → a placement suggestion appears (T8).
3. **Load test:** `test/scale.test.js` with a synthetic store of 5,000 sessions × 10 versions, about 25,000 edges and 2 plans. Targets:
   - catalog plus graph loads in under 500 ms
   - search after one change in under 300 ms
   - the store fits within the T7 budget
   - every session is either placed or in `unplaced()`

   Use generous limits, so the test isn't flaky in CI.
4. **Merge conflicts:** `package.json` contributions and `src/extension.js` lines are combined, never dropped. Check that every command in `package.json` is registered, and every registered command is in `package.json` (add a test if there isn't one).
5. **Docs:**
   - README: lineage, resume, chat, tasks, placement, storage.
   - `docs/CHEATSHEET.md`.
   - `docs/LINEAGE.md`, finished.
   - A CHANGELOG entry for the next version.
   - Walkthrough pages for lineage and chat (`test/walkthrough.test.js` must pass).
   - Setting descriptions in `package.json`.
6. **Minimum VS Code version:** collect T4's findings and **ask the user** whether to raise `engines.vscode`. Write down the decision.
7. **Release:** propose the version number to the user. After approval, `npm run package`, install the VSIX locally, and smoke-test it.
8. **Review:** `/code-review high` on `main...feature/T6-integration`. Fix the confirmed findings, then re-run validation.

## Out of scope

New features. Anything found missing goes back to its task (status `in-progress`, with an `## Updates` entry in that task's brief) or becomes a new task in plan.json.

## Files

- **New:** `test/scale.test.js`, a test that the commands in `package.json` and the registered commands match (if there isn't one already), walkthrough pages for lineage and chat
- **Changed:** `README.md`, `CHANGELOG.md`, `docs/CHEATSHEET.md`, `docs/LINEAGE.md`, `package.json` (version only with the user's approval; setting descriptions), plus whatever the merges need

## Acceptance criteria

- [ ] Collect Results shows ✅ for T1 to T5, T7 and T8, and report.md is attached.
- [ ] Every check in Scope 2 was done and recorded.
- [ ] The load test passes. Measured numbers are in result.md.
- [ ] Commands in `package.json` and registered commands match exactly (tested).
- [ ] The docs cover every new command and setting.
- [ ] `/code-review high` has no unresolved confirmed findings.
- [ ] The VSIX builds, installs and passes the smoke test.

## Validation

`npm run check` · `npm run test:coverage` · `npm run test:vscode` · `npm run eval` · the placement evals · `npm run package`

## Gotchas

- Ask the user before every git action, including merges, tags and pushes, and add no Co-Authored-By line.
- Don't put the user's email in any file. The repo uses the GitHub noreply address.

## Result

Write `result.md` here in the README's format. In addition, write `../report.md` (the final plan report), or let T5's Collect Results produce it, and link it at the top of `../README.md` under `## Updates`.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-10 · cc-mzatpq · Needs T9 (graph compaction) as well. The load test in Scope 3 should use T9's graph targets: ≤ 10 MB for the graph, and under 300 ms to load.
- 2026-12-11 · cc-mzatpq · Notes from wave 2 (still blocked on T5, T8 and T9): (1) T1's 300 ms load test is close to its limit and fails under load; T9 is asked to make it reliable, so check CI timing. (2) `npm run test:vscode` on macOS hung before its first check until a keychain prompt ("Code Safe Storage") from the test copy of VS Code was denied; worth a line in the test's README. (3) Integration fix 2c0ef8b exists because T3 and T2 read handoffs as plain files; in the final review, search for any other `readText`/`fs.readFileSync` on a handoff path. (4) T4's minimum VS Code version question is yours, as planned.
