<!-- carrycontext:plan v1 -->
# Plan: Lineage, resume, chat and task handoffs

- **Tag:** cc-trn2vx
- **Plan ID:** lineage-2026-12
- **Parent:** cc-mzatpq (the Claude Code planning session `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Resume planning session:** `claude --resume 8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`
- **Created:** 2026-12-09
- **Status:** active
- **Machine-readable copy:** [plan.json](plan.json). If this file and plan.json disagree, plan.json is correct.

## Goal

Make every AI chat in a project traceable and easy to pick up again:

- A unique tag for every session, task and plan, plus the session's full ID.
- A lineage graph that records which chat continued, split from, merged into or relates to which.
- One-click resume of the original session.
- A CarryContext chat that answers from the project's handoffs, decisions and lineage.
- Suggestions for where a new chat belongs.
- Task planning that recommends a model and effort for each task, writes a handoff per task, and collects the results into one validated report.
- Storage that stays small as projects grow.

## Lineage

```
cc-mzatpq  planning session · claude 8f01aa46… · main
└── cc-trn2vx  plan: lineage-2026-12
    ├── cc-8583p0  T1 Identity and graph store ············ needs: none
    ├── cc-9wdz10  T2 Resume and open sessions ············ needs: T1
    ├── cc-y2nkcv  T3 Lineage view and MCP tool ··········· needs: T1
    ├── cc-eaybt6  T4 CarryContext chat ··················· needs: T1
    ├── cc-q5a65x  T7 Storage tiers ······················· needs: T1
    ├── cc-67wt72  T5 Planner, advisor, results ··········· needs: T1 T2 T4
    ├── cc-j7smw9  T8 Placing new chats ··················· needs: T1 T4
    ├── cc-fy0d6a  T9 Graph compaction ···················· needs: T2 T3 T4 T7
    └── cc-qs501m  T6 Integration and release ············· needs: all
```

```mermaid
graph LR
  P[cc-mzatpq planning session] --> PL[cc-trn2vx plan]
  PL --> T1[T1 identity + graph]
  T1 --> T2[T2 resume] & T3[T3 lineage view] & T4[T4 chat] & T7[T7 storage]
  T2 --> T5[T5 planner + results]
  T4 --> T5
  T4 --> T8[T8 placement]
  T2 & T3 & T4 & T7 --> T9[T9 graph compaction]
  T2 & T3 & T5 & T7 & T8 & T9 --> T6[T6 integration]
```

## Tasks

| Task | Tag | Folder | Model / effort | Needs | Status |
|---|---|---|---|---|---|
| T1 Identity and graph store | cc-8583p0 | [T1-identity-graph](T1-identity-graph/brief.md) | Opus 5.5 / xhigh | none | accepted |
| T2 Resume and open sessions | cc-9wdz10 | [T2-resume](T2-resume/brief.md) | Sonnet 5.5 / medium | T1 | accepted |
| T3 Lineage view and MCP tool | cc-y2nkcv | [T3-lineage-view](T3-lineage-view/brief.md) | Sonnet 5.5 / high | T1 | accepted |
| T4 CarryContext chat | cc-eaybt6 | [T4-chat](T4-chat/brief.md) | Opus 5.5 / high | T1 | accepted |
| T5 Planner, advisor, results | cc-67wt72 | [T5-planner](T5-planner/brief.md) | Opus 5.5 / high | T1 T2 T4 | in-progress |
| T6 Integration and release | cc-qs501m | [T6-integration](T6-integration/brief.md) | Sonnet 5.5 / medium, then `/code-review high` | all | blocked |
| T7 Storage tiers | cc-q5a65x | [T7-storage](T7-storage/brief.md) | Sonnet 5.5 / high | T1 | accepted |
| T8 Placing new chats | cc-j7smw9 | [T8-placement](T8-placement/brief.md) | Opus 5.5 / high | T1 T4 | in-progress |
| T9 Graph compaction | cc-fy0d6a | [T9-graph-compaction](T9-graph-compaction/brief.md) | Sonnet 5.5 / high | T2 T3 T4 T7 | in-progress |

**Status values:**

| Status | Meaning |
|---|---|
| `ready` | Its dependencies are accepted, so it can start. |
| `blocked` | Waiting on a dependency. |
| `in-progress` | A session is working on it. |
| `done` | Its session wrote `result.md`. |
| `accepted` | Main checked the result and merged the branch. |
| `superseded` | Replaced by another task. The brief names which one. |

**Order:**
1. T1
2. T2, T3, T4 and T7, in parallel
3. T5, T8 and T9, in parallel
4. T6

## Before T1 starts

- [x] **P0:** Commit or branch the unfinished work on main (the `evals/` harness, and the changes in `src/core/summarize.js`, `test/summarize.test.js`, `.github/workflows/ci.yml`, `.gitignore`, `.vscodeignore`, `package.json` and `scripts/check.js`). Worktrees branch from commits, so task branches won't include uncommitted work.

## How to run a task

1. Check that every task in its **Needs** list is `accepted` and merged into `main`.
2. Run **CarryContext: Start Stories in Their Own Folders…** with the task ID as the story ID and the title from the table, e.g. `T1` and `identity graph`. That creates the branch `feature/T1-identity-graph` in its own folder and opens a new window.
3. In the new window, switch to the model and effort in the brief's header (in Claude Code, use `/model`).
4. Give the assistant this message, with your task's folder in both places:
   > Read `~/projects/carrycontext/.carrycontext/tasks/lineage-2026-12/README.md`, then `~/projects/carrycontext/.carrycontext/tasks/lineage-2026-12/T1-identity-graph/brief.md`, and do that task. This plan's files live only in the main checkout's store: read and write them only under `~/projects/carrycontext/.carrycontext/tasks/lineage-2026-12/`. Don't create `.carrycontext/tasks` in your own folder, and don't commit result.md to git. Finish by writing `~/projects/carrycontext/.carrycontext/tasks/lineage-2026-12/T1-identity-graph/result.md`, as the README's result format describes.

   **Why full paths:** a task's folder (a git worktree) has its own small `.carrycontext/` (local settings, hooks, handoff copies) with **no `tasks/` folder**. A relative path from there points at nothing, and a `result.md` written there would be git-ignored, invisible to the check, and deleted with the folder.
5. Set the task's status to `in-progress`: in plan.json, in the table above, and in the brief's header.

## Result format (`result.md`, written by the task's session)

Every task finishes by writing `T<n>-…/result.md` in this format. A task isn't `done` without it.

```markdown
<!-- carrycontext:task-result v1 -->
# Result: T<n> <title>

- **Task:** cc-xxxxxx (T<n>)
- **Plan:** cc-trn2vx
- **Session:** <provider> `<full session id>`
- **Model / effort used:** <model> / <effort>
- **Branch:** feature/T<n>-…
- **Commits:** <sha> <subject>, … (as listed by `git log main..HEAD --oneline`)
- **Status:** done | partial | blocked

## Acceptance criteria
- ✅ <criterion, copied from the brief> (evidence: <test name>, or <file:line>)
- ❌ <criterion> (why, and what is missing)

## Validation
- `npm run check` exit 0
- `npm run test:coverage` exit 0, lines 9x% / functions 9x% / branches 8x%
- `npm run test:vscode` exit 0 (or why it couldn't run)
- `npm run eval` no regressions (where the brief requires it)

## Changed files
- `path`: one line on what changed

## Contract changes
None, or each place this task differs from a contract in the brief or in docs/LINEAGE.md, with the reason.

## Open issues
Anything a later task or the user must know.

## Notes for dependent tasks
What T<x> should know before building on this.
```

## How main accepts a result

A task is `accepted` only after the main session checks all of the following:

1. Each commit listed in `result.md` exists on the task branch, and the changed files match what git shows.
2. Each acceptance criterion is ✅ and its evidence is real: the test exists, the line exists.
3. The validation commands pass when main runs them itself on the task branch.
4. Any contract change is acceptable to the tasks that depend on it. If not, the task goes back.
5. After the merge (which needs the user's approval), the status is set to `accepted` in plan.json, here, and in the brief. Tasks whose dependencies are all accepted now become `ready`.
6. **Before the task's folder is removed,** search the folder (including its git-ignored `.carrycontext/`) and its branch for any `result.md` or other plan files written in the wrong place. Move any found into this store first, and record it under `## Updates`. Removing a worktree deletes git-ignored files without warning.

From T5 onward, **Collect Results** does steps 1, 2, 4 and 6 automatically.

## Upkeep rules

These rules keep the plan readable from any one file and in lineage order.

1. **Every file names its own tag, the plan tag and its parent.** Start from any brief or result and you can reach the rest.
2. **Briefs are append-only once a task starts.** Changes go into the brief's `## Updates` section with the date, who made them (a session tag or "user") and why. Earlier text is never rewritten.
3. **plan.json holds the status.** Mirror status changes into the table above and the brief's header in the same edit. T5 automates this.
4. **Only the task's own session writes `result.md`.** A second attempt adds `## Revision 2` below the first. Nothing is deleted.
5. **Tasks are never deleted.** A task that's replaced gets status `superseded`, with `Superseded by: cc-xxxxxx`.
6. **Tags never change.** The scheme is in plan.json (`tagScheme`). T1 must keep it, so these tags remain valid in the graph.
7. **When T1 ships,** its migration imports plan.json into the lineage graph. The plan, the tasks, this session and their edges become real nodes, so this plan can be browsed in T3's lineage view.

## Updates

- 2026-12-09 · cc-mzatpq · Plan created from the planning session: tags and lineage, resume, the CarryContext chat, the model/effort advisor and task handoffs, graph instead of a graph database, storage tiers, placing new chats.
- 2026-12-09 · user · P0 done: committed as 5926957 and f7c6e5f, pushed to origin/main. T1 started in `~/projects/carrycontext-T1` on `feature/T1-identity-graph` from f7c6e5f.
- 2026-12-09 · cc-akg9df · T1 done: result.md written; committed as 6bc0ef1 on `feature/T1-identity-graph` (not pushed).
- 2026-12-10 · cc-mzatpq · T1 accepted ([result](T1-identity-graph/result.md), commit 6bc0ef1): every claim checked against git and all checks re-run on the branch. Merged into main by fast-forward. T2, T3, T4 and T7 are ready. Notes from T1 were added to the T2, T3, T5, T7 and T8 briefs.
- 2026-12-10 · user · T2, T3, T4 and T7 started in parallel, each in `~/projects/carrycontext-<id>` on its feature branch from 6bc0ef1.
- 2026-12-10 · cc-mzatpq · Paths fixed: task folders have no `tasks/` folder, so "How to run a task" now gives full paths into the main store and says why. Added step 6 to "How main accepts a result" (search the task's folder and branch for misplaced plan files before removing it). T2, T3, T4 and T7 were sent the path correction while running.
- 2026-12-10 · cc-jkq998 · T4 done: [result](T4-chat/result.md) and validation screenshots written; committed as 7f73f04 on `feature/T4-chat` (not pushed). Open issues include a declined fix for questions quoted in briefs crowding out answers, and the deprecation of chat participants in the Copilot harness.
- 2026-12-10 · cc-mzatpq · T9 Graph compaction added (user-approved): T7 measured the graph at 69.7 MB for 5,000 sessions × 10 versions, because every handoff version is a node and the log is never shortened. T9 needs T2, T3, T4 and T7, and T6 now needs T9 too. An early T9 worktree (`feature/T9`, from 6bc0ef1, no changes) was removed; start T9 again only once its needs are accepted.
- 2026-12-11 · cc-mzatpq · Wave 2 accepted: T4, T2, T3 and T7 merged into main in that order (7f73f04 fast-forward, then merge commits 4127fd3, 2fbbffe, 341bc9e), with conflicts resolved on `integration/wave-2` and every check re-run after each merge. Integration fix 2c0ef8b: Open handoff and Copy handoff read handoffs T7 compressed or archived. main pushed at 2c0ef8b. User decisions: T2's ❌ is met by T1; T7's size target is about 35 MB plus the graph. **T5, T8 and T9 are ready** and can run in parallel. Task folders and branches removed after the stray-file check.
- 2026-12-11 · cc-fy0d6a · T9 started in `~/projects/carrycontext-T9` on `feature/T9-graph-compaction` from 2c0ef8b.
- 2026-12-11 · user · T5 and T8 started in `~/projects/carrycontext-T5` and `-T8` on their feature branches from 2c0ef8b (T9's start is recorded above).
- 2026-12-11 · cc-mzatpq · Repair: a faulty edit by main at 23:11 UTC emptied this README and the T5 and T8 briefs. They were rebuilt from the copies the T5, T8 and T9 sessions printed at 23:08–23:09 UTC, plus the edits made after those copies (T9's start, and T5's and T8's status). Nothing else changed.
