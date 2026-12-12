<!-- carrycontext:task v1 -->
# Task T5: Planner, advisor, task handoffs and results

- **Tag:** cc-67wt72
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T1, T2 and T4 accepted. Read their `result.md` files and `docs/LINEAGE.md` first.
- **Unblocks:** T6
- **Branch:** feature/T5-planner (from `main` after T1, T2 and T4 are merged)
- **Model / effort:** Opus 5.5 / high. The hardest design in the plan: getting complete, validated results back from several sessions.
- **Status:** in-progress

## Goal

Turn what this plan did by hand into a product feature:
- Split a goal into tasks.
- Recommend a model and effort for each task, with a reason.
- Write a handoff per task.
- Start each task in its own folder.
- Collect the results into one validated report.

## Background

- **This plan is the reference example.** `.carrycontext/tasks/lineage-2026-12/` (README.md, plan.json, `T*/brief.md`, and `T*/result.md` once written) is **format v1**. What T5 generates must match its structure. Use this folder as a fixture to test against.
- `startStory` and `seedStory` in `src/core/handoff.js` already create a worktree and a branch, open a window, start a chat, and write a handoff into the shared store.
- Claim checking (`src/core/claims.js`) already compares what a session says it did with git and the recorded results.
- **Rule:** CarryContext never runs project code on its own. Running checks is an action the user starts.

## Scope

1. **Advisor:** `src/core/advisor.js`, rules only, so it's predictable and testable.
   - Signals: number of files and modules, whether the task changes a data format or contract, whether it touches security (secrets, links, shells, webviews), how many tasks depend on it, how unclear the request is (open questions), and whether it's docs only.
   - It outputs a tier, `light`, `standard` or `deep`, and a one-line reason.
   - The setting `carrycontext.advisor.tiers` maps each tier to a model and effort, per provider. Defaults:
     - Claude: light = Haiku 5.5 / low, standard = Sonnet 5.5 / medium, deep = Opus 5.5 / high
     - Codex and Gemini: **empty**, with a note telling users to set them. Don't make up model names for other providers.
   - An LLM may suggest a tier, but the rules decide, and the reason says so when they disagree.
2. **Planning:** `/plan <goal>` in the chat (registered through T4's `registerChatCommand`) and the command **CarryContext: Plan Tasks…**.
   - The LLM proposes tasks as JSON. Check the JSON against a schema in code, and retry once if it's invalid. Each task has: `id`, `title`, `goal`, `scope[]`, `outOfScope[]`, `files[]`, `needs[]`, `acceptance[]`, `validation[]`.
   - The advisor adds the model, effort and reason.
   - Reject circular `needs` and unknown task IDs.
   - Show the plan for review: a quick pick or a preview document with **Write plan**, **Edit** and **Cancel**. Nothing is written before the user confirms.
3. **Writing a plan:** create `.carrycontext/tasks/<plan-id>/` with README.md, plan.json and `T*/brief.md`, in format v1.
   - Tags follow T1's scheme.
   - Add graph records: plan node, task nodes, `part_of` edges, and `continues` from the session that asked.
   - Briefs are append-only after a task starts (see the README's upkeep rules). Enforce this in code: changes after the start go into `## Updates`.
4. **Starting a task:** **Start Task…** reuses `startStory` with the branch `feature/<id>-<title>`.
   - Seed the task's handoff with its brief. Mark the task `in-progress`. Show the recommended model and effort in the notification.
   - Find out whether the Claude CLI takes a model or effort argument (`claude --help`). If it does and the user turns on `carrycontext.tasks.passModel`, pass it. Otherwise only show the recommendation.
5. **Results coming back:**
   - **MCP tool `report_task_result`**, with input `{task, status, acceptance[], validation[], changedFiles[], contractChanges, openIssues, notes}`. It checks the input against a schema and writes `result.md` in the README's format. A later run adds `## Revision N` instead of overwriting. It records a `result_of` edge and sets the status to `done`.
   - Also watch for `result.md` files written by hand.
6. **Collect Results:** `/collect` and the command **CarryContext: Collect Task Results**. For each task it checks:
   - whether `result.md` exists
   - whether the listed commits exist on the task branch
   - whether the claimed changed files match `git diff main...<branch>`
   - whether every acceptance item is ✅ and its evidence exists (the test name found in `test/`, or `file:line` present)
   - contract changes, flagged for the tasks that depend on it
   - dependency order: no `accepted` task depends on one that isn't accepted

   The output is `.carrycontext/tasks/<plan-id>/report.md`, with ✅, ⚠️ or ❌ per task and an overall verdict. **Nothing runs by default.**
   - Optional **Run checks** button: runs the commands in `carrycontext.tasks.checkCommands` (a user setting; defaults to the `check`, `test` and `test:coverage` scripts if present) in a visible terminal on the task branch's folder.
7. **Accepting:** **Accept Task** updates the status in plan.json, the README table and the brief header, all in one write. It then sets dependent tasks whose needs are now all accepted to `ready`. The merge itself stays with the user.

## Out of scope

Merging branches automatically, and choosing the model inside other providers' UIs.

## Files

- **New:** `src/core/advisor.js`, `src/core/tasks/{plan,render,results,collect}.js`, `src/features/tasks.js`, `src/mcp/tools/tasks.js`, `test/advisor.test.js`, `test/tasks.test.js`, and `test/fixtures/tasks/lineage-2026-12/` (a copy of this plan as a fixture)
- **Changed:** `package.json` (commands and settings), `src/mcp/tools/index.js`, one line in `src/extension.js`

## Acceptance criteria

- [ ] Each tier is produced by its signals in tests. The reasons can be read, and a disagreement between the LLM and the rules is explained.
- [ ] Invalid plan JSON (cycles, unknown needs, missing fields) is rejected with a message that says what's wrong.
- [ ] A rendered plan matches format v1: the same header fields and sections as the fixture, checked by comparing the structure (not the exact text).
- [ ] Briefs can't be rewritten after their task starts. The edit goes into `## Updates` (tested).
- [ ] `report_task_result` writes a valid result.md, appends a revision on a second call, and records `result_of`.
- [ ] Collect Results catches each of these in tests: a missing result, a commit missing from the branch, changed files that don't match, an unmet criterion, evidence that doesn't exist, an accepted task whose dependency isn't accepted, and a contract change. Each gets the right ✅, ⚠️ or ❌.
- [ ] Nothing runs project code unless the user clicks **Run checks** (tested: no terminal is created during collect).
- [ ] Accepting updates plan.json, the README table and the brief header consistently, and unblocks the right tasks.

## Validation

`npm run check` · `npm run test:coverage` · `npm run test:vscode` · manual: run **Collect Task Results** on this plan, and attach the generated report.md summary to result.md.

## Gotchas

- Plan IDs and task IDs end up in branch and folder names. Run them through `slugify` and `validBranchName`.
- The text of briefs comes from an LLM. Pass it through `sanitize` and `redactSecrets` before writing.
- Ask the user before every git action, and add no Co-Authored-By line.

## Result

Write `result.md` here in the README's format.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-10 · cc-mzatpq · Notes from T1 (still blocked on T2 and T4): plans are imported into the graph only on its first open, so plans T5 writes must be added with `importPlan(graph, plan, folder)` from `src/core/graph/backfill.js`, keeping the tags plan.json gives. Status changes must be written with `addNode` without `fillOnly`, or the graph keeps the old status. Sessions on a task's branch already become `part_of` the task automatically (`auto`, 0.9) unless it is `superseded`.
- 2026-12-10 · cc-mzatpq · Scope addition (user-approved), from a path problem found while T2, T3, T4 and T7 ran: task sessions must never choose where plan files go. (1) `report_task_result` and every other writer of plan files resolve the location in code with `storeDir(cwd)` (from a worktree, that is the main checkout's `.carrycontext/`) and reject a `task` that isn't in a known plan. (2) Task handoffs and the message Start Task sends name the store's absolute paths. (3) Collect Results also searches each task's worktree (including its git-ignored `.carrycontext/`) and branch for stray `result.md` or plan files, and reports each one as ⚠️ with a one-click **Move to store**. (4) Removing a task's worktree from CarryContext first runs that search, and refuses while strays remain. Acceptance: tests for each of (1), (3) and (4).
- 2026-12-11 · cc-mzatpq · Ready: T2 and T4 accepted and merged (main 2c0ef8b). Useful from them: `handoffToCopy()` and the resume command `carrycontext.resumeSession` (T2); the chat's retrieval in `src/core/chat/context.js` (T4). Read handoffs only through `readHandoffText()` and locate a graph handoff with `findHandoff()` (both in `src/core/pack.js`), because T7 can compress or archive them.
- 2026-12-11 · cc-67wt72 · Started in `~/projects/carrycontext-T5` on `feature/T5-planner` from 2c0ef8b (recorded by main; the T5 session updated plan.json, the README table and this header).
- 2026-12-11 · cc-mzatpq · Repair: this brief was emptied by a faulty edit from main at 23:11 UTC and rebuilt from the copy the T5 session printed at 23:08 UTC, plus the status change and the line above. Nothing else changed.
