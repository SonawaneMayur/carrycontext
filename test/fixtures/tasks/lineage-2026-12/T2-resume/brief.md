<!-- carrycontext:task v1 -->
# Task T2: Resume and open sessions

- **Tag:** cc-9wdz10
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T1 (cc-8583p0) accepted. Read `../T1-identity-graph/result.md` and `docs/LINEAGE.md` first.
- **Unblocks:** T5, T6, T9
- **Branch:** feature/T2-resume (from `main` after T1 is merged)
- **Model / effort:** Sonnet 5.5 / medium. Well-specified wiring on top of T1.
- **Status:** accepted

## Goal

One click reopens the **original** session in the assistant that ran it, from the sidebar, from a handoff file, or from a link. When it can't be reopened, offer the next best thing.

## Background

- Today, **Switch To Provider** (`launch()` in `src/extension.js`, about line 865) starts a *new* chat from the handoff. Nothing reopens an existing session.
- After T1, every session node has its full `sessionId`, `provider` and `folder`, and every handoff has `- **Tag:**` and `- **Session IDs:**` lines.
- The user wants this to feel smoother than any other VS Code extension: no copying IDs, no hunting through terminals.

## Scope

1. **Adapter field:** add `resume` to `ProviderAdapter` in `src/providers/types.js`:
   `resume?: { terminal?: (sessionId, quote) => string, idPattern?: RegExp, check?: () => Promise<{ok: boolean, reason?: string}> }`.
   Fill it in for each provider:
   - **claude:** `claude --resume <id>`, with a UUID pattern.
   - **codex:** `codex resume <id>`. Check the ID format against the local Codex session files, and check the subcommand with `codex --help`.
   - **gemini:** check whether the installed Gemini CLI resumes a session *by ID* (`gemini --help`). If it can only resume `latest` or by number, **don't** use that, because it could open the wrong session. Use the fallback below instead, and say so in the result.
2. **Claude Code VS Code extension:** find out whether it has a *documented*, supported way to open a specific session in its panel. Use it only if it's documented; never rely on internal command IDs. Otherwise use the terminal. Write down what you found.
3. **Command:** `carrycontext.resumeSession` (a tag, or a tree row as argument):
   1. Look up the node with `findBySession` or `getNode`.
   2. Check `sessionId` against the provider's `idPattern`.
   3. Open a terminal in the session's own folder, which may be a worktree, and run the resume command, with everything passed through `shellQuote`.
4. **Fallback:** used when the session can't be resumed: the transcript is gone, the ID is partial (`partialId`), the provider has no `resume`, or the CLI isn't installed. Offer **Start a new chat from its handoff** (the existing `launch()`) and **Copy handoff**, and say plainly why.
5. **Sidebar:** an inline ▶ action on session rows (saved handoffs) and on recent-conversation rows, using `contextValue`. Hovering shows the tag and the full session ID, with Copy Tag and Copy Session ID in the context menu.
6. **CodeLens in handoff files:** on the `- **Tag:**` and `- **Session IDs:**` lines of handoffs in the store and in target copies (`.claude/handoff.md` and so on), show `▶ Resume in <Provider>`, `Show lineage` and `Copy tag`.
   - `Show lineage` calls `carrycontext.showLineage` only if that command exists (T3 adds it). Hide it otherwise.
7. **Link handler:** `vscode://sonawanemayur.carrycontext/resume?tag=cc-xxxxxx`.
   - Accept **only** a `tag` parameter that matches T1's tag regex. Reject everything else.
   - Look the tag up in the local graph. An unknown tag gets an error message.
   - **Always ask first**, in a modal that shows the exact command and folder.
   - Never take a session ID, path or command from the link.
8. **Resume prompt:** keep T1's tag line in `resumePrompt` when starting a new chat from a handoff, so the new session is linked as a child.

## Out of scope

The lineage panel (T3), the chat (T4), placing new chats (T8).

## Files

- **New:** `src/features/resume.js` (exports `register(context, deps)`), `src/core/resume.js` (builds commands, no `vscode` import), `test/resume.test.js`
- **Changed:** the `resume` fields in `src/providers/{claude,codex,gemini}.js` and `types.js`; one `register` line in `src/extension.js`; `package.json` (command, menus, the `onUri` activation event if needed); context values in `src/sidebar.js`

## Acceptance criteria

- [ ] Each provider's resume command is built correctly. Quoting is tested with IDs containing `'`, `;`, `$()` and spaces, all of which must be rejected by `idPattern` or quoted safely.
- [ ] Link handling: a valid tag opens the confirm dialog. Bad tags, extra parameters, `sessionId=` and path parameters are rejected. An unknown tag gets an error. All of this is tested.
- [ ] Resuming a session from a worktree opens the terminal in that worktree's folder.
- [ ] A partial ID, a missing transcript or a missing CLI leads to the fallback, with the reason shown.
- [ ] CodeLens appears on the tag lines of a fixture handoff, and the `Show lineage` lens is hidden when that command isn't registered.
- [ ] Rows show ▶ and the tag and full ID on hover. Copy Tag and Copy Session ID work.
- [ ] `result.md` records what was found for Gemini resume-by-ID and for the Claude Code extension, with the CLI versions checked.

## Validation

`npm run check` · `npm run test:coverage` · `npm run test:vscode`. Also do one manual run: resume this planning session (cc-mzatpq) from its handoff's CodeLens and note the result.

## Gotchas

- Windows quoting: `shellQuote` in `src/extension.js` handles `win32` separately. Test both branches.
- Don't run the resume command if `plainTerminalPrompt` is on, before the prompt reset finishes (check the existing `launch()` order).
- Ask the user before every git action, and add no Co-Authored-By line.

## Result

Write `result.md` here in the README's format.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-10 · cc-mzatpq · Ready: T1 accepted. Notes from T1: full session IDs come from `readMeta().sessionIds` (and `findBySession` also accepts the 8 characters a Sources line shows); `resumePrompt` already ends its line with the tag (same line, not a new one, because a line break breaks Windows `cmd` launches), and `updateHandoff` returns `tag`. Read the GraphStore API in `docs/LINEAGE.md` and in T1's result.md.
- 2026-12-10 · user · Started in `~/projects/carrycontext-T2` on `feature/T2-resume` from 6bc0ef1.
- 2026-12-10 · cc-mzatpq · Header metadata: Unblocks now includes T9 (graph compaction), added to the plan today. The task itself is unchanged.
- 2026-12-11 · cc-mzatpq · Accepted: result.md checked against git (abe8cd5), cited tests exist, check, test:coverage, eval and test:vscode re-run. Merged into main as 4127fd3 (conflict in test/vscode/suite.js: both sides' checks kept). User decision: the ❌ criterion (the resume prompt keeps T1's tag) counts as met, because T1 already did it. Integration fix 2c0ef8b: Copy handoff now reads the session's own handoff when T7 compressed or archived it (handoffToCopy in core/resume.js). Open: the manual resume was not run because the `claude` CLI is not on PATH; Codex and Gemini resume are unverified.
