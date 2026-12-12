<!-- carrycontext:task v1 -->
# Task T8: Placing new chats

- **Tag:** cc-j7smw9
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T1 and T4 accepted. Read their `result.md` files and `docs/LINEAGE.md` first.
- **Unblocks:** T6
- **Branch:** feature/T8-placement (from `main` after T1 and T4 are merged)
- **Model / effort:** Opus 5.5 / high. The hard parts are scoring accuracy and avoiding false links.
- **Status:** in-progress

## Goal

For every new chat, in any assistant, CarryContext suggests where it belongs in the lineage:
- a continuation of a session
- part of a task or plan
- related to a session
- the start of a new thread

The user decides with one click, or ignores it. Every chat ends up either placed or listed under **Unplaced**, so lineage stays complete wherever related work exists.

## Background

- After T1, the graph has session nodes, `continues`, `part_of`, `related` and `root` edges, and `GraphStore.unplaced()`. T3's panel already shows an Unplaced lane.
- New chats can be detected today: Claude Code, Codex and Gemini CLI transcripts are watched for idle saves, and Claude Code's SessionStart hook fires at the start.
- Copilot (agent mode), Cursor and other MCP clients can call CarryContext's MCP tools. Copilot ask mode and web chats (ChatGPT, claude.ai) aren't on disk.
- The user's decision: suggestions must never block or interrupt work, and wrong links must be rare.

## Scope

1. **Spotting new chats:** `src/core/placement/detect.js`.
   - A session is new when its node has no placement edge and no recorded decision.
   - Wait for content: the first substantive request (`isSubstantive` in `src/core/summarize.js`), or the first file it touches. A first message like "hi" isn't enough.
   - Resuming the same session ID isn't a new chat.
2. **Scoring:** `src/core/placement/score.js`. Return the top 3 candidates, each with a score from 0 to 1 and the reasons, in plain words.

   | Signal | Effect |
   |---|---|
   | A tag in the first messages (T1's `detectParent`) | **Automatic `continues`, no question** |
   | The chat's folder is a task's worktree, or the first message is a task brief | Very high, as `part_of` the task |
   | Same branch and folder, and a candidate session ended in the last 2 hours | High |
   | File overlap (Jaccard of touched files) | Medium |
   | Text similarity with goals, decisions and titles (the existing search index) | Medium |
   | Optional LLM second opinion on the top 5 (`carrycontext.lineage.placementRerank`, off by default, through T4's model choice) | Tie-breaker only, and never the only reason for an automatic link |
3. **Asking:** one notification, which you can ignore, with **[Continue it] [Part of <task>] [Choose…] [Keep as new]**.
   - **Choose…** opens a list of the 3 candidates with their reasons, plus "Related to…" (more than one allowed) and "Start new thread…" (name optional).
   - Several new chats within 60 seconds get one notification together.
   - A dismissed suggestion is never shown again for that chat.
4. **Setting `carrycontext.lineage.placement`:**
   - `ask` (the default)
   - `auto`: link without asking only when the score is at least `placementAutoThreshold` (default 0.9) **and** the reason isn't only the LLM. Ask otherwise.
   - `off`
5. **Recording:** every choice is a graph edge with `by: user`, `auto` or `explicit`, plus its confidence. **Keep as new** writes a `root` edge. **Undo** is an `unlink` record, so the history stays intact.
6. **Unplaced:** a sidebar group listing unplaced chats, from which you can place several at once. T3's panel lane uses the same data.
7. **MCP tools:**
   - `suggest_placement`, with input `{session?}` (defaulting to the caller's newest session). Returns the candidates and their reasons.
   - `link_session`, with input `{session, target, type}`. Records the link, `by: user`, only when the assistant says the user confirmed it.
   - Add one line to the managed instruction block (AGENTS.md, GEMINI.md, copilot-instructions; reuse `upsertManagedBlock`): *"At the start of a new chat, call `suggest_placement`. If it returns a match, offer it to the user and call `link_session` only after they agree."*
8. **Place a Chat…** (for web chats and others not on disk): paste a link, which must be https, plus an optional title or summary. This creates an `external` node, which is then scored and placed like any other.
9. **Evals:** `evals/placement/`.
   - Backtest: take stores with known parents, hide those edges, run the scorer, and measure precision@1, recall@3 and auto-link precision.
   - Commit the made-up cases. Cases from real sessions stay local only (`evals/cases.local/` is already git-ignored).
   - Targets: precision@1 ≥ 0.8; auto-link precision ≥ 0.95 at the default threshold.
   - Save a baseline, as `evals/README.md` describes.

## Out of scope

Reading chats from web services, and changing how sessions are summarized.

## Files

- **New:** `src/core/placement/{detect,score,record}.js`, `src/features/placement.js`, `src/mcp/tools/placement.js`, `evals/placement/` (runner and cases), `test/placement.test.js`
- **Changed:** `src/sidebar.js` (Unplaced group), `src/mcp/tools/index.js`, the managed block text in `src/core/handoff.js` or wherever `upsertManagedBlock` is called, `package.json` (settings, commands, MCP tool settings), the T4 chat `/place` handler through `registerChatCommand`, one line in `src/extension.js`

## Acceptance criteria

- [ ] Each signal's effect on the score is tested. An explicit tag links automatically with `by: explicit`.
- [ ] An LLM-only reason can never produce an automatic link (tested).
- [ ] Resuming the same session isn't treated as new. Chats that open with only small talk wait for content. Ten chats within 60 seconds give one notification. A dismissed chat isn't asked about again. All tested.
- [ ] Keep as new writes `root`. Undo writes `unlink`. Both stay in the log.
- [ ] The MCP tools work, and `link_session` refuses unknown targets and bad types.
- [ ] Place a Chat… rejects links that aren't https and creates an `external` node.
- [ ] Evals meet the targets on the made-up cases, and the baseline is saved with the user's approval.
- [ ] Every session in a fixture store ends up either placed or in `unplaced()`, with none missing (tested; T6 repeats this on a large synthetic store).

## Validation

`npm run check` · `npm run test:coverage` · `npm run test:vscode` · `npm run eval` · the placement evals runner

## Gotchas

- Text similarity on short first messages produces false matches. Make a weak text-only score worth no more than a medium signal.
- Don't score against sessions from other projects. Keep everything inside this store.
- Ask the user before every git action, and add no Co-Authored-By line.

## Result

Write `result.md` here in the README's format, with the eval numbers.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-10 · cc-mzatpq · Notes from T1 (still blocked on T4), with a user decision attached: T1 links a new Claude chat to the handoff the SessionStart hook injected as `auto` with confidence 0.7 (`SESSION_START_CONFIDENCE`), without asking. The user's rule is that links are automatic only at or above `placementAutoThreshold` (0.9), otherwise asked. Scope addition: treat `auto` edges below the threshold as unconfirmed suggestions that T8 asks about (confirm keeps the edge as `by: user`; reject unlinks it), and make the handoff header's `Parent:` line mark automatic links (e.g. "cc-xxxxxx (automatic)"). Also from T1: automatic task links use 0.9 (`BRANCH_TASK_CONFIDENCE`); "Keep as new" is a `root` self-loop; a user unlink is never undone automatically.
- 2026-12-11 · cc-mzatpq · Ready: T4 accepted and merged (main 2c0ef8b). Use T4's model fallback for the optional second opinion. Read handoffs only through `readHandoffText()`/`findHandoff()` in `src/core/pack.js`, because T7 can compress or archive them.
- 2026-12-11 · user · Started in `~/projects/carrycontext-T8` on `feature/T8-placement` from 2c0ef8b.
- 2026-12-11 · cc-mzatpq · Repair: this brief was emptied by a faulty edit from main at 23:11 UTC and rebuilt from the copy the T8 session printed at 23:08 UTC, plus the status change and the line above. Nothing else changed.
