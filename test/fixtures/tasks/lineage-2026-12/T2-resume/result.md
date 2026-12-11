<!-- carrycontext:task-result v1 -->
# Result: T2 Resume and open sessions

- **Task:** cc-9wdz10 (T2)
- **Plan:** cc-trn2vx
- **Session:** claude `ccd9a3bc-7ff0-4121-914b-99bcc96d7f0c`
- **Model / effort used:** Sonnet 5.5 / medium
- **Branch:** feature/T2-resume
- **Commits:** abe8cd5 Add resume of the original session (T2). Not pushed.
- **Status:** partial (everything built, tested and committed; the manual run was not possible, see Open issues)

## Acceptance criteria
- ✅ Each provider's resume command is built correctly; hostile ids are rejected or quoted (evidence: `test/resume.test.js` "each provider builds its resume command…", "ids with quotes, semicolons, $(), backticks, spaces or newlines are rejected…", "whatever slips past the pattern is quoted… on both platforms"). Tested with `'`, `;`, `$()`, backticks, spaces, newline, empty, upper case, `--flag` suffix. Both the POSIX and `win32` quote branches are tested (`shellQuoteFor` in `src/core/util.js`).
- ✅ Link handling: a valid tag reaches the confirm dialog. Bad tags, extra or repeated parameters, `sessionId=`, `path=`, `command=` and other paths are rejected. An unknown tag, or a tag that isn't a session, gives an error (evidence: "links: only a valid tag is accepted", "links: an unknown tag, or one that is not a session…"; the dialog is `src/features/resume.js:95`, always on for links at line 151).
- ✅ Resuming from a worktree opens the terminal in that worktree's folder (evidence: "planResume: a session from a worktree runs in that worktree", real `git worktree add`, from the main folder and from the worktree).
- ✅ A partial id, a missing transcript, a missing CLI, a missing folder, a bad id or a provider without `resume` each return a reason, and the command shows **Start a new chat from its handoff** and **Copy handoff** with it (evidence: "planResume: every way a session can be un-resumable…"; UI at `src/features/resume.js` `fallback()`). The warning dialog itself is not exercised by an automated test.
- ✅ CodeLens appears on the Tag and Session IDs lines of a fixture handoff, and `Show lineage` is hidden while `carrycontext.showLineage` isn't registered (evidence: `test/vscode/suite.js` "a handoff shows Resume and Copy tag lenses…", run in real VS Code 1.150.0; `handoffLenses` in "CodeLens sits on the Tag and Session IDs lines…").
- ✅ Rows show ▶ (`resumable` context value, inline menu), the tag and full id on hover, and Copy Tag / Copy Session ID work (evidence: `test/sidebar.test.js` "one row per session…" and "empty states…"; `test/vscode/suite.js` "Copy Tag and Copy Session ID put the values on the clipboard").
- ✅ `result.md` records Gemini resume-by-ID and the Claude Code extension, with versions checked (below).
- ❌ Scope item 8, **resume prompt keeps T1's tag line**: no change needed or made. T1 already ends the line of `resumePrompt` with the tag (as the brief's 2026-12-10 update says); I did not add a test beyond the existing one ("a chat started from the resume prompt continues that session…" in `test/tags.test.js`).

## What was found

**CLI versions:** Claude Code 2.1.341 was installed afterwards (2026-12-10); its `claude --help` lists `--resume <session-id>`, matching the command built. `codex` and `gemini` are not installed on this machine, so their `--help` and `--version` were not run.

- **Claude:** `claude --resume <id>` with a UUID pattern, run in the session's own folder (Claude Code looks for the transcript under the folder it runs from).
- **Codex:** `codex resume <id>` and the UUID pattern are **not verified** against an installed Codex or against local rollout files (there are none under `~/.codex/sessions`). The id format is the one `session_meta.id` carries, which `listSessions()` already uses. The code says so in `src/providers/codex.js`. Check `codex --help` before trusting it.
- **Gemini: no `resume` field, deliberately.** Gemini CLI's own docs say `--resume` accepts `latest`, an index number or a session UUID ([session management](https://geminicli.com/docs/cli/session-management/)). But CarryContext's Gemini session ids are the chat file's name (`session-…`), not that UUID, which sits inside the JSON file. Passing our id would not resume the right chat, and `latest` or a number could open the wrong one. Gemini sessions use the handoff fallback. To enable it later: have `readSession` read the UUID out of the chat file, store it, and add `resume.terminal`, after running `gemini --help` on the installed version.
- **Claude Code VS Code extension:** the [docs](https://code.claude.com/docs/en/vs-code) describe a URI handler `vscode://anthropic.claude-code/open` with optional `prompt` and `session` parameters, and say that an unknown session starts a fresh conversation and that a session already open in a tab is focused. It is documented, so using it is allowed by the brief. I did **not** use it: I only read a search summary of the docs, not the page, no example URL with `session` was shown, and a fresh conversation on a miss would silently open the wrong chat. The terminal is used instead. It could be added as a preferred route for Claude later, after checking the exact format and the folder restriction.

## Validation
- `npm run check` exit 0
- `npm run test:coverage` exit 0: 317 tests, 316 pass, 1 skipped (not looked into), 0 fail. All files lines 98.64% / functions 97.25% / branches 88.57%. `src/core/resume.js` 100% lines / 90.67% branches. `src/features/resume.js` is only loaded inside VS Code, so it is covered by `test:vscode`, not by this report.
- `npm run test:vscode` exit 0, 8 passed, 0 failed, on VS Code 1.150.0 (run with `NODE_PATH` and links inside a real `.vscode-test/`, as in the worktree notes). The Agent Host "policy-context-unavailable" lines in its output are VS Code's own noise.
- `npm run eval` not run (the brief doesn't require it).
- **Manual run for cc-mzatpq (partly done, 2026-12-11):** no click in VS Code, and no interactive `claude` was started (it would append to the planning session). Done in code instead, with the real Claude 2.1.341 on PATH, against the main checkout: the graph there has no `cc-mzatpq` (the first-open import hasn't run in main yet), so a tag lookup says "No session with tag cc-mzatpq is known on this computer". Resuming by the handoff's Session IDs line (what its CodeLens passes) gives `claude --resume '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1'` in `~/projects/carrycontext`, and the transcript check finds `~/.claude/projects/-Users-you-projects-carrycontext/8f01aa46-….jsonl`. Still to do by hand: click the lens and confirm the terminal reopens the chat.

## Changed files
- `src/core/resume.js` (new): `planResume`, `parseResumeLink`, `lookup`, `handoffLenses`, `commandOnPath`, `cliCheck`, `UUID`. No `vscode` import.
- `src/features/resume.js` (new): `register(context, deps)`: `carrycontext.resumeSession`, `carrycontext.copyTag`, `carrycontext.copySessionId`, the `vscode://sonawanemayur.carrycontext/resume?tag=…` handler, the CodeLens provider.
- `test/resume.test.js` (new): 12 tests.
- `src/providers/types.js`: `resume` on `ProviderAdapter`.
- `src/providers/claude.js`, `codex.js`: filled `resume`. `gemini.js`: a comment explaining why it has none.
- `src/core/util.js`: `shellQuoteFor(platform)`; `src/extension.js` uses it for its `shellQuote` (same behaviour), plus one `registerResume(...)` line and its `require`.
- `src/sidebar.js`: `resumable` context values, `resumeRef` on rows, tag and session id in the hover.
- `package.json`: three commands, menus (▶ inline, Copy Tag / Copy Session ID), the `onUri` activation event, and the existing menu `when` clauses widened from `== value` to a `=~` match so they keep matching `handoffFile resumable` and `session resumable`.
- `docs/CHEATSHEET.md`: the new commands (a test requires every command to be listed), and a note under "Runs".
- `test/sidebar.test.js`: existing assertions updated for the new context values; new assertions for `resumeRef` and the hover.
- `test/vscode/suite.js`: two checks (CodeLens, copy commands).

## Contract changes
- The brief's `resume` shape is `{terminal, idPattern, check}`. I added an optional `exists(cwd, sessionId) => boolean` so a deleted transcript is caught before a terminal opens (the brief's "transcript is gone" fallback). Claude checks `~/.claude/projects/<folder>/<id>.jsonl`; Codex looks for a `rollout-*-<id>.jsonl` under `sessions/` of any age.
- `findBySession`/`getNode` are used as the brief says. When the graph hasn't recorded a session but a row or handoff gives its full provider and id, the session is resumed from that anyway, in the current folder (the graph may simply not have been written yet).
- `contextValue` is now `handoffFile resumable` (saved-session rows) and `session resumable` (recent-conversation rows). Anything matching `== 'handoffFile'` or `== 'session'` exactly must use a regex now.
- The Session IDs lens is one lens per listed session ("▶ Resume in Claude Code", with the first 8 characters when there are several); the Tag line has "▶ Resume in <Provider>" (provider from the graph), "Show lineage" (only if registered) and "Copy tag".

## Open issues
- Committed locally as abe8cd5; nothing was pushed. `.vscode-test/` in this worktree holds two links into the main checkout's VS Code builds (ignored by git).
- The click-through of the cc-mzatpq lens (above) and the Codex and Gemini CLI checks are still to do. The lens on the Tag line resolves the provider through the graph, so until T1's import has run in main, a tag-only link for an older session reports it as unknown; the Session IDs lens works regardless.
- Resume of a Claude session whose folder is a worktree depends on the graph's `folder` being relative to the main folder (`../app-T2`), as T1 records it. A removed worktree falls back with "the folder it ran in no longer exists".
- `plainTerminalPrompt` is respected in the same order as `launch()` (prompt reset first, then the command), but there is no automated test of that.

## Notes for dependent tasks
- **T3:** register `carrycontext.showLineage`; the lens already calls it with the tag as its argument, and appears on its own once the command exists.
- **T5:** `src/core/resume.js` has no `vscode` import, so it can be reused for "open the task's session". `planResume` returns `{ok:false, reason}` instead of throwing.
- Adding a provider's resume: give it `resume.terminal`, `idPattern`, and ideally `check` and `exists`. Leave `resume` out if it can only resume "latest" or by number.
