<!-- carrycontext:task v1 -->
# Task T3: Lineage view and MCP tool

- **Tag:** cc-y2nkcv
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T1 (cc-8583p0) accepted. Read `../T1-identity-graph/result.md` and `docs/LINEAGE.md` first.
- **Unblocks:** T6, T9
- **Branch:** feature/T3-lineage-view (from `main` after T1 is merged)
- **Model / effort:** Sonnet 5.5 / high. A locked-down webview plus layout logic.
- **Status:** accepted

## Goal

Make lineage visible and easy to explore:
- a git-graph-style panel
- compact lineage rows in the sidebar
- an MCP tool, so assistants can follow lineage themselves

## Background

- Lineage is a graph with forks and merges, not a tree. That's why there are several views, each suited to a different use.
- The user chose a git-graph layout (a lane per branch) over a free-floating node graph. Developers know it, and it stays readable at hundreds of nodes.
- `src/searchView.js` is the model for a locked-down webview: a nonce'd script, no network, `localResourceRoots: []`, text set with `textContent`, and messages that carry only keys, which the extension resolves itself.

## Scope

1. **Layout:** `src/core/graph/layout.js`, pure and testable, no `vscode` import.
   - Input: a subgraph from `GraphStore`. Output: rows (by time), lanes (by branch; tasks get their own lane under the plan), and edge paths for continue, fork, merge and part_of.
   - Lanes are reused once a branch has no more nodes, as git graph does.
   - Cycles are drawn as a dashed "back" edge, never followed forever.
2. **Panel:** **CarryContext: Show Lineage** (`carrycontext.showLineage`, optional argument: a tag).
   - Dots are coloured by provider, with a shape per kind (session, task, plan, external).
   - Hover shows the title, tag, provider, branch, time and topics.
   - Clicking opens a detail strip with **Open handoff**, **Resume** (only if `carrycontext.resumeSession` exists, from T2), **Copy tag** and **Focus here**.
   - **Focus mode** (the default): the selected node with 2 steps of ancestors and descendants. Everything else is collapsed into "+N earlier" and "+N later" stubs that expand on click.
   - Filters: branch, provider, kind, topic, and a text box for a tag or title.
   - **Unplaced** sessions (`GraphStore.unplaced()`) appear in their own lane at the bottom, labelled, ready for T8.
   - Only the visible rows are drawn, so 5,000 nodes scroll smoothly. Rendering is SVG.
   - Keyboard: arrow keys move between nodes, Enter opens. A **List** toggle shows the same data as an accessible table.
3. **Sidebar:** under each session row in `src/sidebar.js`, add "Continued from", "Continued in (n)", "Task" and "Related (n)" rows, built lazily. Each opens the node in the panel.
4. **MCP tool `get_lineage`:** in `src/mcp/tools/lineage.js`, registered in `tools/index.js`.
   - Input: `tag`, or `session` (a full or 8-character ID), or `file`; plus `direction` (`up`, `down` or `both`) and `depth` (≤ 5).
   - Output: Markdown, with tags, titles, branches, dates and edge types.
   - Add its setting under `carrycontext.mcp.tools`, defaulting to on, as for the other tools.

## Out of scope

Resume logic (T2), placement decisions (T8; the Unplaced lane only shows them), chat (T4).

## Files

- **New:** `src/core/graph/layout.js`, `src/lineageView.js` (webview; keep the `vscode` import out of the parts you test), `src/features/lineage.js` (`register`), `src/mcp/tools/lineage.js`, `test/layout.test.js`, `test/lineageView.test.js`, plus additions to `test/mcp.test.js`
- **Changed:** `src/sidebar.js`, `src/mcp/tools/index.js`, `package.json` (command, MCP tool setting), one line in `src/extension.js`

## Acceptance criteria

- [ ] Layout tests pass for: a straight chain, a fork (1 → 3), a merge (3 → 1), a plan with 8 tasks, a cycle, cross-provider continues, and unplaced nodes.
- [ ] 1,000 nodes lay out in under 100 ms, and 5,000 in under 500 ms (in tests).
- [ ] The webview HTML has a strict CSP (no `unsafe-inline`, no network), and chat-derived text is set only with `textContent`. Tested as in `test/search.test.js` and the searchView tests.
- [ ] Messages from the webview carry only node keys. A made-up file path or command in a message is ignored (tested).
- [ ] Focus mode defaults to ±2 steps, and the expand stubs work.
- [ ] The MCP tool returns correct ancestors and descendants for a fixture graph, rejects a bad tag, and respects its on/off setting.
- [ ] When this plan's `plan.json` is imported by T1's backfill, the panel shows the plan under cc-mzatpq with the 8 task nodes. Take a screenshot, or describe it in result.md.

## Validation

`npm run check` · `npm run test:coverage` · `npm run test:vscode`

## Gotchas

- Keep the webview free of frameworks and CDNs: no dependencies, no network.
- Theme colours: use VS Code CSS variables (`--vscode-charts-*`) so light, dark and high-contrast themes all work.
- Ask the user before every git action, and add no Co-Authored-By line.

## Result

Write `result.md` here in the README's format.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-10 · cc-mzatpq · Ready: T1 accepted. Notes from T1: branch, file and commit nodes have readable ids (`branch:<name>`, `file:<path>`, `commit:<sha>`), not tags; handoff nodes are tagged from `handoff:<file>`. Hidden (unlinked) edges are left out unless `includeHidden`. Until T7 ships, some handoff nodes point at versions `pruneHistory` deleted: show them as missing, don't fail. Use `lineageOf` and `renderLineage` for text output.
- 2026-12-10 · user · Started in `~/projects/carrycontext-T3` on `feature/T3-lineage-view` from 6bc0ef1.
- 2026-12-10 · cc-mzatpq · Header metadata: Unblocks now includes T9 (graph compaction), added to the plan today. The task itself is unchanged.
- 2026-12-11 · cc-mzatpq · Accepted: the work was committed from main as 5ae3c8c with the user's approval (the T3 session had left it uncommitted); result.md checked against git, cited tests exist, check, test:coverage, eval and test:vscode re-run. Merged into main as 2fbbffe (conflicts in src/extension.js and the Row type in src/sidebar.js: both kept). Integration fix 2c0ef8b: Open handoff finds handoffs T7 compressed or archived (findHandoff in core/pack.js) and opens them read-only. The result does not give the session's full id; its transcript is under ~/.claude/projects/-Users-you-projects-carrycontext-T3/.
