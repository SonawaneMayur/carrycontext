<!-- carrycontext:task-result v1 -->
# Result: T3 Lineage view and MCP tool

- **Task:** cc-y2nkcv (T3)
- **Plan:** cc-trn2vx
- **Session:** claude (full session id not available to this session)
- **Model / effort used:** Sonnet 5.5 / high
- **Branch:** feature/T3-lineage-view
- **Commits:** none. `git log main..HEAD --oneline` is empty: the work is uncommitted in `~/projects/carrycontext-T3`, because every git action needs your approval.
- **Status:** done

## Acceptance criteria

- ✅ Layout tests pass for a straight chain, a fork (1 → 3), a merge (3 → 1), a plan with 8 tasks, a cycle, cross-provider continues and unplaced nodes. (evidence: test/layout.test.js "a straight chain…", "a fork, 1 → 3…", "a merge, 3 → 1…", "a plan with 8 tasks…", "a cycle is drawn with one dashed back edge…", "chats of different providers continue each other…", "sessions that are placed nowhere go in their own lane…")
- ✅ 1,000 nodes lay out in under 100 ms, and 5,000 in under 500 ms. (evidence: layout.test.js "1000 nodes lay out in under 100 ms" and "5000 nodes…". Measured: about 4 ms and 15 ms.)
- ✅ Strict CSP (no `unsafe-inline`, no network), and chat text only through `textContent`. (evidence: lineageView.test.js "the page is locked down…", "chat-derived text only ever goes in with textContent…", "a hostile title travels as data and never reaches the page source")
- ✅ Messages carry only node keys. A made-up file path or command is ignored. (evidence: lineageView.test.js "a made-up key, file path or command in a message is ignored"; "a handoff node that names a file outside the store is never opened")
- ✅ Focus mode defaults to ±2 steps and the expand stubs work. (evidence: layout.test.js "Focus mode shows the node with 2 steps each way…", "clicking a stub shows 2 more steps…"; lineageView.test.js "Focus mode shows the node and 2 steps each way…", "the page asks for its data, then Focus here, stubs and the scope toggle…")
- ✅ The MCP tool returns correct ancestors and descendants for a fixture graph, rejects a bad tag, and respects its on/off setting. (evidence: mcp.test.js "get_lineage: a tag gives…", "…bad input is refused…", "…its on/off setting…")
- ✅ With this plan's `plan.json` imported by T1's backfill, the panel shows the plan under cc-mzatpq with the 8 task nodes. (evidence: layout.test.js "plan lineage-2026-12 imported by the backfill shows the plan under cc-mzatpq with its 8 tasks".) I also rendered the real page in headless Chrome, dark and light themes. It shows 8 task squares (T8 on top down to T1), each on its own lane with a dotted `part_of` line into the plan diamond (cc-trn2vx), and the plan joined by a `continues` line to the claude dot "Plan the lineage work" (cc-mzatpq) below it. Screenshots are in [validation/](validation/). They are headless-Chrome renders of the panel's own page (`renderHtml`, unchanged) with VS Code Dark+ / Light+ colours and a stand-in for `acquireVsCodeApi`, fed the data `buildGraphData` produces. They are not window captures of VS Code.
  - [t3-plan-focus-dark.png](validation/t3-plan-focus-dark.png), [t3-plan-focus-light.png](validation/t3-plan-focus-light.png): the plan with its 8 tasks and cc-mzatpq.
  - [t3-focus-stubs.png](validation/t3-focus-stubs.png): Focus mode with "+N earlier / +N later" stubs.
  - [t3-all-unplaced.png](validation/t3-all-unplaced.png): the whole graph with forks, a merge and the labelled Unplaced lane.
  - [t3-all-filtered.png](validation/t3-all-filtered.png): provider and text filters dimming the rest.
  - [t3-list.png](validation/t3-list.png): the List table.

Scope items beyond the criteria, also done: provider colours and kind shapes, hover, detail strip (Open handoff, Resume, Copy tag, Focus here), filters, Unplaced lane, List table, keyboard, sidebar rows, `showLineage` command. Checked in headless Chrome over DevTools: arrow keys (including parent/child), Enter, filter dimming, stub click, Focus here and hover. With 5,000 nodes loaded, 29 nodes are in the DOM and a scroll redraw takes about 1.2 ms (p95 1.4 ms).

## Validation

- `npm run check` exit 0
- `npm run test:coverage` exit 0. 349 tests: 348 pass, 0 fail, 1 skipped (the existing Apple-helper skip). Lines 98.71% / functions 97.63% / branches 88.66%.
- `npm run test:vscode` exit 0, 7 passed, 0 failed. This includes the new check "Show Lineage opens the lineage panel". It ran with `NODE_PATH` set to the main checkout's `node_modules` and the main checkout's VS Code builds linked inside a gitignored `.vscode-test/` in the worktree.
- `npm run eval`: no regressions. The failing checks (decision-noise, release-stale-goal and the others) are the same ones that fail in T1's baseline. No baseline was saved.

## Changed files

**New**
- `src/core/graph/layout.js`: pure rows, lanes and edge paths; `fullSubgraph`, `focusSubgraph` (Focus mode and stubs).
- `src/lineageView.js`: the locked-down page, `LineageView` (messages), `buildGraphData`, `handoffFor`, `sessionLinks`. No `vscode` import.
- `src/features/lineage.js`: `register()`, the `carrycontext.showLineage` command and its one panel.
- `src/mcp/tools/lineage.js`: `get_lineage`.
- `test/layout.test.js`, `test/lineageView.test.js`

**Changed**
- `src/sidebar.js`: Continued from / Forked from, Continued in (n), Task and Related (n) rows under a session; lazy children.
- `src/mcp/tools/index.js`: registers the tool.
- `src/extension.js`: one line, `require('./features/lineage').register(...)`.
- `package.json`: command `carrycontext.showLineage` (title "Show Lineage"), a Handoffs-view overflow menu entry, and the `get_lineage` setting and default.
- `test/mcp.test.js`: `get_lineage` added to the tool list, plus 5 new tests.
- `test/sidebar.test.js`: 2 new tests.
- `test/vscode/suite.js`: one new check.
- `docs/LINEAGE.md`: new section "Seeing lineage".
- `docs/CHEATSHEET.md`: a Lineage row and `get_lineage` in the MCP row. `test/walkthrough.test.js` requires every command to appear there.

## Contract changes

None to T1's contracts. Differences from the brief:
1. **Extra writes you approved:** `docs/CHEATSHEET.md` and `test/vscode/suite.js`, which the brief's file list did not name.
2. **The panel's scope toggle** is called Focus / All.
3. **Filters dim, they don't remove.** Non-matching nodes are dimmed so lines stay connected. The List view omits them.
4. **A task with a `branch` shares that branch's lane** (with its sessions). A task without one gets its own lane. Both are under the plan, never in its lane.
5. **Resume calls `carrycontext.resumeSession` with the session's tag.** T2's brief says it takes "a tag, or a tree row".

## Open issues

- **Nothing is committed.** Say when to commit, then to merge.
- **`README.md`, `CHANGELOG.md` and `media/walkthrough/5-mcp.md`** still list five MCP tools and don't mention the lineage panel. Left for T6, as T1 did.
- **The panel doesn't refresh by itself** when the graph grows while it is visible. It reloads on **Refresh**, when its tab is shown again, and when a command opens a node.
- **Plan and task nodes have no "Open handoff".** Only sessions do. A task's brief or a plan's README could be added later.
- **`get_lineage` opens the graph with T1's `openGraph`,** which on the very first open of a project runs the backfill and creates the log. That is a write, though the tool is annotated read-only; this is T1's design.
- **The page script itself is verified only by hand** in headless Chrome and in VS Code (the tab opens), not by a Node test. Its pure parts are tested: the layout, the data, the messages and the shared `matchesFilter`.
- **`.vscode-test/` in the worktree** holds links to the main checkout's VS Code builds. It is gitignored and can be deleted.

## Notes for dependent tasks

- **T6:** update README, CHANGELOG, the walkthrough page and the tool count (six tools now).
- **T2:** the Resume button appears once `carrycontext.resumeSession` is registered and is called with the session's tag. Nothing else is needed from the panel.
- **T4, T8:** `showLineage(tag)` opens any tag (session, handoff, task, plan, thread or external). `buildGraphData`, `sessionLinks` and `layout` are reusable. Sessions from `unplaced()` already appear in the labelled Unplaced lane, so T8 can reuse it.
- **T5:** plans and tasks you add to the graph show in the panel with no change. Their lanes come from `attrs.branch` (tasks) and the plan itself, and their order from `attrs.created` or the time the node was written.
