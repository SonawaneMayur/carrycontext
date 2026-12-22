# Changelog

All notable changes to CarryContext are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- **Handoffs written without an LLM summarizer** had a stale goal and an empty Next steps. The goal now follows a new, unrelated task instead of a goal carried over from an earlier handoff or compaction, and a greeting or resume prompt is never the goal. Next steps now comes from the assistant's last reply ("Next: …", "Still to do: …", "Want me to …?") instead of a placeholder or an outdated step. A step kept from the previous handoff after newer requests is marked as possibly done.

## [0.15.0] - 2026-12-15

### Added

- **Report an Issue or Suggest an Idea…** (Command Palette, or the **…** menu of the Handoffs view) opens GitHub's new-issue form in your browser, already filled in. A bug report gets your CarryContext, editor and OS versions, your sources and summarizer, which integrations are installed (Claude Code hooks, MCP connections, the Antigravity plugin) and what `.carrycontext/hook.log` holds: its routine handoff updates are only counted, because their file names are made from your requests, and only its errors and other messages are shown, at most 10, with handoff and transcript names replaced by `<handoff file>` and `<transcript>`. Secrets, your home folder, the project path and your user name are always removed, even with redaction turned off. **Show Details** shows the exact text first, read-only. Nothing is sent until you submit the issue on GitHub. An idea opens the feature form with nothing filled in.
- **Open VSX.** CarryContext is published to [Open VSX](https://open-vsx.org/extension/sonawanemayur/carrycontext) too, so Cursor, Antigravity, Windsurf and VSCodium can install it from their Extensions view. The maintainer steps are in CONTRIBUTING.md.

### Changed

- The bug report template lists Antigravity, and its log field also accepts what **Report an Issue** fills in.

### Fixed

- **A handoff written by `/compact-all` was undone by the next session start.** `/compact-all` writes `.carrycontext/handoff.md` and syncs it, but not the branch's own copy in `.carrycontext/branches/<branch>/`. The next `SessionStart` hook (in Claude Code after `/clear` or `/compact`, or in a VS Code Agents-window session, which also runs these hooks) put the branch's older copy back. Now a `handoff.md` that is newer than its branch's copy is saved as that copy (cleaned like every other write) before anything else, by every branch switch and session start, and by **sync**, the dashboard's **Sync Targets** and the hooks' fallback sync. The same fix keeps a version you chose to make the latest handoff in the sidebar. A branch copy that is newer than `handoff.md` still replaces it.

## [0.14.0] - 2026-12-14

### Added

- **Antigravity chats.** CarryContext reads Antigravity's chats (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`) into handoffs, **Compact All**, usage stats, the secret audit and lineage (yellow). It never reads the model's thinking or file contents. `antigravity` is in the default `carrycontext.sources` and `carrycontext.audit.sources`. The handoff reaches Antigravity's agent through `GEMINI.md` and `AGENTS.md`, as it does for Gemini CLI.
- **Antigravity plugin (opt-in).** **Install Antigravity Plugin** (asks first), **Remove Antigravity Plugin** and `carrycontext antigravity install [--node PATH] | remove | status` write `~/.gemini/config/plugins/carrycontext/`: hooks, a rule, a skill, an MCP config and two launch scripts, with its own copy of CarryContext's `bin/` and `src/` (no `node_modules`) and a `manifest.json` with the SHA-256 of every file. When VS Code starts, the extension checks the manifest, restores any changed file and warns which changed; it also reinstalls after an extension update. `--node` pins a Node.js path (use a stable link such as `/opt/homebrew/bin/node`); otherwise the Node that ran the install is pinned. Hooks never look Node up on `PATH`, and if the pinned Node is gone they reply `{}` and never block a chat. A prototype plugin that was there is backed up to `~/.carrycontext/backups/antigravity-plugin-<time>/`, a plugin that isn't CarryContext's is never overwritten, and Remove deletes only files the manifest lists.
- **Antigravity hooks.** `SessionStart` loads the current branch's handoff (secrets redacted, at most 6,000 characters, then a pointer to `get_handoff`) and tells the agent which `project` name to pass to the MCP tools. `Stop`, only when the agent is idle, writes a small payload to `.carrycontext/inbox/antigravity/`, and a detached worker updates the handoff under a lock (trigger `antigravity:Stop`); the extension processes any payload left over. Only listed fields are kept, and the user's message is never stored. The CLI is `carrycontext hook antigravity SessionStart|Stop`.
- **Chats with no project open** go to a global store, `~/.carrycontext/global/`, instead of a repo. **Forked chats** are linked as "continues" through Antigravity's `rootConversationId`, marked automatic, and can be unlinked.
- **Resume and Switch To Provider for Antigravity.** The resume prompt is copied to the clipboard and Antigravity is opened on the folder (`open -a Antigravity <folder>`, macOS only; elsewhere the prompt is only copied). Antigravity has no link that reopens one exact chat.
- **Dashboard in Antigravity.** `carrycontext mcp --antigravity` is one MCP server for all of Antigravity. It reads the global store, the folders Antigravity chats used in the last 90 days and `carrycontext.mcp.allowedProjects`. Its tool `open_carrycontext` opens a dashboard (MCP Apps) in Antigravity's left sidebar or right pane, with four tabs: **Handoffs** (handoff, branches, sessions, versions, **Compact Now**, **Sync Targets**, **Copy Resume Prompt**), **Search & Ask**, **Lineage** (with a "Place or link this chat" panel: link, unlink, confirm a guess, dismiss, keep as new thread, add a web chat) and **Decisions & tools** (decision log with its integrity badge, PR description, secret audit with masked values, storage use and clean up). Ask uses only local models (Ollama, Apple on-device) unless "Use API keys from the environment" is ticked; it can't use VS Code's language models. Clean up lists what it will remove and runs only that exact plan. The page is one self-contained file with no network access (a strict content security policy) and no SDK.
- **Zero npm at runtime.** A test (`test/no-npm-runtime.test.js`) fails the build on a dependency, a `require` that isn't relative, `npm` or `npx` run by shipped code (one is allowed: **Run checks**, behind its confirmation) or a remote script in shipped HTML.

### Changed

- The MCP server has 16 more switches under `carrycontext.mcp.tools`: `open_carrycontext` and the dashboard's tools, `app_get_dashboard`, `app_read_handoff`, `app_compact_now`, `app_sync_targets`, `app_resume_prompt`, `app_search`, `app_ask`, `app_decisions`, `app_pr_description`, `app_secret_audit`, `app_storage`, `app_storage_cleanup`, `app_lineage`, `app_lineage_placement` and `app_lineage_edit`. They are offered only by `mcp --antigravity`, never to Claude Code, Gemini CLI or VS Code, and they do only what the panel does. Other projects are named, never shown by path.
- **Run checks** (task plans) shows one confirmation that lists every command, with the full `package.json` script each runs, before anything runs.
- The lineage page's script is shared between VS Code and the dashboard (`src/mcp/ui/views/lineage-graph.js`). VS Code's view behaves the same.

### Security

- The Antigravity plugin is made only from CarryContext's own files, pinned to one Node.js and checked against a SHA-256 manifest. Nothing is fetched, no `npm install` runs, and the extension repairs any file that changed.
- The dashboard has no network access and no remote script, and its app-only tools are limited to what the panel can do.

### Known limits

- The dashboard and the hooks were tested by running their scripts, not inside Antigravity's own window.
- Whether Antigravity hides app-only tools from its model isn't confirmed.
- Resume opens Antigravity on the folder; it can't reopen an exact chat.
- The Antigravity plugin (hooks and dashboard) installs on macOS and Linux only; on Windows the install says so and changes nothing. Antigravity chats are still read into handoffs on Windows.

## [0.13.0] - 2026-12-12

### Added

- **Tags and lineage.** Every session, task and plan has a short tag (`cc-xxxxxx`) that never changes, written in its handoff beside the session's full id. A small graph in `.carrycontext/graph/` (no database, nothing sent anywhere) records which chat continued, split from or merged into which, and its task and plan. Chats and handoffs that already exist are imported the first time the graph is opened. **Show Lineage** draws it like a git log, with filters, and a session's row in the panel lists **Continued from**, **Continued in**, **Task** and **Related**. The MCP tool `get_lineage` gives assistants the same. The contract is in [docs/LINEAGE.md](docs/LINEAGE.md).
- **Resume.** The ▶ on a session row, a CodeLens above a handoff's **Tag** line, **Resume Session…** and the link `vscode://sonawanemayur.carrycontext/resume?tag=cc-xxxxxx` reopen the original Claude Code or Codex chat in the folder it ran in. A Claude Code session from this window's folder opens in Claude Code's chat panel; other sessions, and every session with `carrycontext.resume.openIn: "terminal"`, open in a terminal. A link shows the exact command and asks first; a chat that can't be resumed offers a new one from its handoff. **Copy Tag** and **Copy Session ID**.
- **CarryContext chat.** `@carrycontext` in VS Code's Chat view (and **Ask AI** in the panel) answers from your handoffs, decisions, lineage, task briefs and results, citing each fact by tag and naming the model that wrote the answer. The model has no tools and runs nothing. `carrycontext.chat.model` chooses it: the chat's own model, VS Code's language models, your summarizer, Apple on-device or Ollama. Commands: `/lineage`, `/plan`, `/collect`, `/place`.
- **Task plans.** **Plan Tasks…** splits a goal into tasks and recommends a model and effort for each by rules, with the reason (`carrycontext.advisor.tiers`; only Claude has defaults). **Start Task…** opens each in its own branch and folder (`<project>-T1-<plan id>`, so two plans' T1 never collide), with the brief. A task's session reports its result with the MCP tool `report_task_result`, and **Collect Task Results** checks every result against git (commits, changed files, acceptance criteria, evidence, contract changes, stray plan files) and writes one report. **Accept Task**, **Remove Task Folder…** and an opt-in **Run checks** (`carrycontext.tasks.checkCommands`).
- **Placing new chats.** A new Claude, Codex or Gemini chat gets one notification with where it probably belongs: the chat it continues or the task it is part of, with reasons. A tag in its first message links it at once. **Place Unplaced Chats…**, **Place a Chat…**, **Undo Placement**, an **Unplaced chats** group in the panel, `@carrycontext /place`, and the MCP tools `suggest_placement` and `link_session`. `carrycontext.lineage.placement` is `ask`, `auto` or `off`. **Place Unplaced Chats…** also lists a chat linked only by a guess nobody confirmed, and the CarryContext output logs each placement question and its answer.
- **Storage tiers.** Earlier versions of a handoff are compressed, then deleted as they age; finished branches are archived into one file each; `carrycontext.storage.maxMB` keeps the store under a limit. Each session's latest handoff is never removed. **Show Storage Use** and **Clean Up Now** (which shows what it will change first). A year of heavy use (5,000 sessions with 10 versions each, about 450 MB as saved) takes about 35 MB.
- **Graph compaction.** The graph keeps one node per session's handoffs, not one per version, rotates its log into compressed segments and loads from a snapshot: 5,000 sessions with about 24,000 edges take under 10 MB (they took 69.7 MB) and load in about 15 ms. The first import is about four times faster.
- Two walkthrough steps (lineage, chat), and a test that every command in `package.json` is registered and every registered command is in `package.json`.

### Changed

- **Search after a change is about nine times faster** on a large store: an unchanged session is no longer tokenized again when one handoff changes (5,000 sessions: 830 ms to 95 ms).
- The MCP server has four more tools (`get_lineage`, `suggest_placement`, `link_session`, `report_task_result`), each switchable under `carrycontext.mcp.tools`.
- The settings `carrycontext.chat.model`, `advisor.tiers`, `tasks.*`, `lineage.*` and `storage.*` are user-only.

### Fixed

- **Open handoff and Copy handoff** read handoffs the storage tiers compressed or archived (they read them as plain files).
- A task result no longer folds into its session's handoff node.
- **Collect Task Results** no longer reports a test file it cites as `test/x.test.js:12` as missing (the path was cut before its extension), understands `*` patterns in the files a result lists, and counts an unmet criterion as met by the user's decision only when `plan.json` names it (`{ "criterion": "…", "note": "…" }`); a plain-text decision is shown but excuses nothing.
- The chat reads a session's handoff in an archived branch.
- **A removed folder stays removed.** A window left open on a task folder that was removed after merging no longer writes handoff copies into it (which created the folder again).

### Upgrading

- **Update every window of a project together.** The graph format changed (one handoff node per session, a rotated log). An older CarryContext (0.12.x installed in another window, or a hook or MCP server started from it) reading the graph sees only its live log.
- If a process crashes while it holds `graph/graph.jsonl.lock`, the next write waits up to 30 seconds.
- **The first chat after upgrading may not be linked.** Handoffs written by 0.12 have no **Tag** line, so a chat that starts from one has nothing to continue from. Handoffs written from now on have one; to link that chat, use **Continue It** in its placement suggestion.
- `engines.vscode` stays `^1.85.0`. The Chat view and language-model API need VS Code 1.91; each is checked at run time, and without them the panel chat still answers.

## [0.12.0] - 2026-11-29

### Added

- **Getting Started walkthrough** in VS Code (**CarryContext: Getting Started**, the status bar menu, or Help → Welcome): eight steps, each with a short page and buttons that run the feature, ticked off as you use them.
- **Cheat sheet** ([docs/CHEATSHEET.md](docs/CHEATSHEET.md)): every feature with its command and CLI, the settings (which are user-only), and what CarryContext reads, writes, runs and sends, for security reviews. A test fails if a command is missing from it, or if a walkthrough button names a command that doesn't exist.

## [0.11.0] - 2026-11-29

### Added

- **Append-only decision log.** Every decision a handoff records also goes into `decisions.jsonl` beside that branch's handoff, one JSON line each, never rewritten. Each entry holds the SHA-256 of the one before, so an entry changed, removed or moved afterwards shows up: the handoff's Key decisions section says whether the log is intact, and `carrycontext decisions --verify` exits 1 when it isn't. Decisions already in a handoff are imported once. **Show Decision Log** and `carrycontext decisions [--branch] [--json]` show it. Off with `carrycontext.decisions.log` (user setting only).
- **Local MCP server.** `carrycontext mcp` gives any MCP assistant five read-only tools: `get_handoff`, `list_handoffs`, `search_handoffs`, `search_decisions` (typo-tolerant, with the log's integrity) and `list_projects`. **Connect Assistants to the MCP Server…** (or `carrycontext mcp setup claude|gemini|vscode|codex`) adds it to Claude Code's `.mcp.json`, Gemini CLI's `.gemini/settings.json` or VS Code's `.vscode/mcp.json`, merged into your own file and kept out of git; a file in git, and Codex's shared `~/.codex/config.toml`, are never edited (you get the entry to add yourself). Each server reads only its own project unless you list others in `carrycontext.mcp.allowedProjects`, which assistants then name by project name, never by path. Every tool can be switched off (`carrycontext.mcp.tools`), as can the server (`carrycontext.mcp.enabled`); results are sanitized again and capped (`carrycontext.mcp.maxResultChars`). All `mcp` settings are user-only.
- **PR descriptions from the handoff.** **PR Description From Handoff…** and `carrycontext pr-body` build a "Why these changes" section: the goal, the branch's logged decisions, verification counts with contradicted claims, and open next steps. No transcript text, sanitized, capped (`carrycontext.prNotes.maxChars`), each part switchable (`carrycontext.prNotes.sections`). Copy it, or save it as a git note on HEAD in `refs/notes/carrycontext` (`--git-note`; ref in `carrycontext.prNotes.notesRef`). Notes are never pushed.
- **Secret audit.** **Check for Leaked Secrets…** and `carrycontext audit [--all] [--json]` look for API keys, tokens, private keys and passwords in Claude Code, Codex and Gemini logs, and in CarryContext's own files and backups, for this project or every project on the computer. It finds exactly what redaction would remove (JSON escapes in transcripts are decoded first), groups repeats of one secret, shows masked values only, and says to rotate first. Read-only: nothing is changed or sent; the report opens as an unsaved tab, and the CLI exits 1 when it finds something. Which logs are read, and a size limit, are user settings (`carrycontext.audit.*`).

### Changed

- The decision log (outside git) and lock files are added to `.carrycontext/.gitignore`, and the log is included in backups.

### Fixed

- **A secret in a chat's first message could end up in a handoff's file name.** Saved handoffs are named after the session title and description, which come from your messages, and the name wasn't redacted: a key pasted in the first prompt became part of the file name in `.carrycontext/handoffs/` and of `index.json`, lowercased and cut short. Names are now redacted like the handoff itself. Found by the new secret audit; run **Check for Leaked Secrets…** to find files named before this fix, then rotate the key and delete them.

## [0.10.0] - 2026-11-24

### Added

- **Search box** at the top of the panel. It searches every Claude Code, Codex and Gemini chat in this folder as you type, chats with no handoff included, and every `.md`, `.json` and `.log` file in every folder of `.carrycontext` (earlier versions and copies of a handoff join their session), and tolerates typos (one per word up to seven letters, two from eight). Every-word matches come first, then partial ones; a match in the title ranks higher. Clicking a result opens its handoff, or creates one from the chat, and selects it in the Handoffs list below. As you type, every match is highlighted in that list (matched words lit up, with a search icon), down to the earlier versions that match, and its branch and groups are opened up. **Ask AI** sends your question and short, redacted excerpts of the best 20 matches (6 for Apple on-device) to the selected summarizer and links the sessions it names. Hidden when the summarizer is None. The box is a locked-down webview: no network, no remote content, results shown as plain text.

### Changed

- **The free summary uses Claude's own compaction summary.** When Claude Code has compacted a chat, the default (no-LLM) handoff takes the goal, current state, pending tasks, next step and errors-and-fixes from Claude's newest summary, instead of your first prompt and the last reply. Work after the compaction still comes first, and a next step older than your latest request says so. Claude's verbatim list of your messages and its code snippets are left out. The header shows `heuristic + claude compaction summary (time)`. Chats that were never compacted are unchanged.

## [0.9.0] - 2026-11-10

### Added

- **Parallel stories, each in its own folder.** **Start Stories in Their Own Folders…**, or saying so in a Claude Code chat (the new **start-story** skill shows the plan and asks first), gives each story a branch from its base (fetched first), a folder next to the project (a git worktree), a handoff saying which story it is, and a new window with a new Claude chat. Nothing in the folder you're in changes, and a branch made from origin doesn't track it, so it never pushes into its base.
- **One CarryContext per project.** Every story folder shares the main folder's handoffs per branch, their versions and the usage ledger: deleting a story folder loses nothing, and one panel and one Usage report cover every story. Each folder keeps its own active handoff. Story folders made with 0.8 move their data into the shared store once, backed up first. Two windows saving the ledger at once no longer overwrite each other.
- **Daily backups** of that shared data to `~/.carrycontext/backups`, readable only by you, the newest 7 kept, with **Back Up Now** and **Restore From Backup…** (which backs up the current state first). Settings `carrycontext.backup.folder` and `carrycontext.backup.keep` are user-only; a folder that syncs to the cloud gets a warning.
- `carrycontext start-story` in the CLI (`--dry-run` shows the plan), and a `cli` passthrough in the Claude Code hook script so the skill can run it.

### Changed

- `AGENTS.md` and `GEMINI.md` that hold only CarryContext's pointer are kept out of git, like Copilot's file; one with your own text, or one in git, is left alone. A finished story folder can then be removed without `--force`.

## [0.8.0] - 2026-11-08

### Added

- **Usage by feature:** a feature is the story ID in a branch name, so `feature/24114362` and `bugfix/24114362-x` count together (a branch without one is its own feature). Each feature shows its tokens and cost per LLM, active time, the span from first to last activity, and energy. The per-branch figures stay.
- **Codex usage:** tokens per reply from Codex's own logs, each reply counted once, the cached part as cache reads. OpenAI models have no built-in price; set yours in `carrycontext.usage.prices`.
- **Electricity:** your machine's energy during active AI time, estimated with `carrycontext.usage.machineWatts` (default 15 W), and its cost when you set `carrycontext.usage.electricityPrice`. The AI's data-center energy isn't included: it isn't published per request.
- **Machine:** the report and CSV name the computer by model and chip, never by its name.

### Changed

- **Usage keeps its history.** A session whose log is gone keeps the totals it was recorded with, so a feature's cost stays complete after Claude Code deletes old logs (about 30 days by default). Delete `.carrycontext/usage.json` to start over.
- The CSV export has two new columns, `feature` and `machine`.

### Fixed

- A question asked of a model without a price showed $0.00 in "Most expensive questions"; it now says "no price".

## [0.7.3] - 2026-11-08

### Added

- **Move a Question to Another Chat…:** asked something in the wrong chat? Pick the question (it takes the replies up to your next question with it) and move it to a new chat (its own handoff, plus a prompt on your clipboard), into another branch's handoff under **Side questions**, or nowhere. The chat it left is saved again without it and keeps it out on later saves. Claude Code's own chat history isn't changed: run `/clear` in that chat to make it forget the question too.

## [0.7.2] - 2026-11-07

### Added

- **Story check:** when the branch name has a story ID (`feature/24114362`, `bugfix/ABC-123-…`) and your messages mention another ID of the same kind but never the branch's own, Verification warns: "⚠️ story 24173551 discussed on `feature/24114362`: this branch is for story 24114362". Work on one story had been landing on another story's branch unnoticed. Dates and numbers of other lengths aren't treated as IDs.
- **The hooks reminder comes back.** It asked once per workspace, ever, so one dismissal meant chats were never saved on compact or session end and new chats didn't load the handoff. It now asks when the folder has Claude Code chats and no hooks; **Not now** asks again a week later, and **Don't ask again** stops for that workspace. If you dismissed it before, you'll be asked once more.

### Changed

- **Each session keeps 10 versions by default, down from 50.** Every new request in a long session saves a version, so a busy branch could hold over 50 near-identical files. On the next save, sessions with more than 10 keep their newest 10; each session's latest is always kept. Set `carrycontext.handoffLimit` to keep more.

### Fixed

- **"Files & code" listed files outside the project,** such as scratch folders, `/tmp` and the assistant's memory files. It now lists only the project's files.
- Rows of a markdown table you pasted were picked up as Key decisions when a cell said "must" or "never". Table rows are now skipped.

## [0.7.1] - 2026-11-02

### Fixed

- **Copilot's instructions file could put your conversation in a commit.** For Copilot, the whole handoff goes into `.github/copilot-instructions.md`, since Copilot's Ask mode can't open other files. 0.6.3 kept the other handoff copies out of git but not this file, so `git add .` would commit it (0.6.3's notes said Copilot's copy was covered; only `.github/handoff.md` was). Now the file holds the whole handoff only while CarryContext alone writes it, and it's kept out of git like the copies. A file you or your team keep (it's in git, or has your own text) gets a short pointer to `.github/handoff.md` instead, which Copilot's Agent mode follows. If you switched to Copilot before, check whether that file was committed.

### Changed

- README: a 7-step demo GIF and a screenshot of a fact-checked handoff, and installing from the VS Code Marketplace is now the first option.

## [0.7.0] - 2026-11-01

### Added

- **See what a fresh start saves.** Hovering a session in the panel now shows its handoff's size next to what continuing that session re-sends with every message, for example "~2.1k tokens, vs ~197.0k per message to continue the session". It's measured from the session's own log: the prompt size of its last reply, sub-agents left out. A handoff over 4k tokens is flagged, since the next session reads it with every message.

## [0.6.3] - 2026-11-01

### Added

- **Other sessions on a branch stay visible.** A branch's handoff showed only the session saved last, so a short side question could replace a long working session as the branch's context. The handoff now lists up to 5 other sessions saved on the branch within `lookbackHours`, one line each with where it stopped and a link to its full handoff.

### Fixed

- **Handoff copies stay out of git.** The copies written for each assistant (`.claude/handoff.md`, `.codex/handoff.md`, `.gemini/handoff.md`, and Copilot's and Cursor's) hold conversation text but were not ignored, so `git add .` would commit them. In a git repo they are now added to `.git/info/exclude`, git's local ignore list, which is never committed and leaves your `.gitignore` alone.

## [0.6.2] - 2026-10-31

### Added

- **Conversations are saved before you move on.** Starting another conversation used to leave the last one unsaved unless you compacted or ended it, because only each assistant's newest conversation was checked. Now every conversation with unsaved work is saved once it has been idle for 2 minutes, and on a branch switch all of them are saved at once, to the branch they happened on.

### Fixed

- **Switching back to `main` from a feature branch gave `main` the feature's context** ("Branched from `feature/…`"), as if `main` were a new branch made from it. A branch now inherits only from a branch it was made from; otherwise it starts with an empty handoff.
- Messages with no branch recorded (Gemini CLI) went to whichever branch was checked out when the handoff was written. They now go to the branch checked out when they were sent.

## [0.6.1] - 2026-10-30

### Fixed

- **A handoff could tell the next assistant to fix a test that never failed.** "npm test" written inside a heredoc, a quoted string or a file being edited counted as a test run, so an unrelated failing command became "❌ Fix the failing test". Only commands that actually run are checked now, and Node's test runner is recognized however it's started (`node --test`, `"$NODE" --test`).
- **Key decisions** no longer include questions or remarks that happen to contain "don't" ("how do I…?", "I don't have any yet"). Entries an earlier version picked this way are removed on the next save; decisions from an LLM summarizer or written by hand are kept as written.
- Handoffs were named after replies like "yes it looks right" or "that works for me".
- **Usage by branch** put work under "(no branch recorded)" when Claude Code logged `HEAD` instead of a branch, as it does for the whole of a session started before the folder became a git repo. That work now goes to the branch checked out at the time, read from git's own record of branch switches (`.git/logs/HEAD`) without running git.

### Changed

- Cost in usage stats now says **at API prices** in the panel and the report: on a Claude subscription it's what the same work would cost through the API, not what you pay.

## [0.6.0] - 2026-10-30

### Added

- **Usage stats**, read only from the logs on your computer (nothing is sent anywhere): replies, tokens, active time and estimated cost by branch, session, model, day and question. Open **Usage** in the panel or **Show Usage Report**; hover a branch or session for its figures; **Export Usage as CSV…** for spreadsheets; `carrycontext usage` in a terminal.
- Cost uses Anthropic API list prices built into CarryContext (as of October 2026), never fetched. Set your own in `carrycontext.usage.prices`, or hide cost with `carrycontext.usage.showCost`.
- Token counts are exact: each reply counts once, sub-agents included. A reply like "sure" counts toward the request before it.

## [0.5.0] - 2026-10-30

### Added

- **One row per session** in the panel, labeled with the session's title and what it was working on. Earlier versions are inside the row instead of filling the list.
- **Find Handoff** (🔍 at the top of the panel): search saved handoffs by title, branch, description or any text inside them, including earlier versions.
- **Hover a session** to see its goal, next steps and ✅/⚠️/❌ counts without opening the file.
- Branches with no handoff for 2 weeks fold into **Older branches**, and a filter at the top of the panel shows only the current branch.

### Changed

- `carrycontext.handoffLimit` now counts versions **per session** instead of per branch.
- Each assistant's newest sessions moved to **Recent conversations** at the bottom of the panel.
- The panel reads a small index of saved handoffs (`.carrycontext/handoffs/index.json`, rebuilt automatically) instead of every file, and only the newest transcripts to list conversations.

### Fixed

- **A busy session could delete other sessions' handoffs.** The per-branch limit removed the oldest files on the branch whatever session they came from. Now every session keeps its latest handoff.
- Handoffs were named after replies like "send", "sure" or "yes". The built-in summary now uses the latest request that says what the work is.
- Claude Code's background-task notices and "[Request interrupted by user]" markers were treated as your prompts and appeared as handoff names.
- Work Claude Code recorded on `HEAD` (for example mid-rebase, or in a repo with no commits yet) went into a separate "HEAD" group, so the branch's own handoff, the one assistants read, didn't get it. It now stays with the branch the session was on.

## [0.4.2] - 2026-10-27

### Fixed

- The citation (README and `CITATION.cff`) named version 0.1.0 and the first release date. It now names the current release and the title **CarryContext: AI Session Handoffs**, and the build checks that it stays current.

## [0.4.1] - 2026-10-27

### Changed

- Marketplace listing: title **CarryContext: AI Session Handoffs**, a clearer description, more search keywords, a **Free** label, and a Q&A link to GitHub issues.
- The **Changelog** tab on the Marketplace now shows these release notes (`CHANGELOG.md` is included in the package).

## [0.4.0] - 2026-10-25

### Added

- **Apple on-device summarizer (opt-in):** Apple Intelligence's on-device model writes handoffs, for free, without anything leaving your Mac. A small helper is built from source on first use and always runs inside a macOS sandbox: no network, no file writes, no reads in your home folder, an empty environment. It refuses to run without the sandbox. Select Summarizer checks the model is ready before switching. Supports strict JSON answers for upcoming features.
- `carrycontext doctor`: which summarizers are usable right now, plus git and hook status. Never prints key values.
- Summarizer prompts fit small-context models: the transcript is condensed, the previous handoff shortened, and a too-long request is retried once, shrunk using the model's token count. Code fences around an answer are removed.

## [0.3.1] - 2026-10-25

### Security

- **A cloned repo could redirect summaries and the API key sent with them.** The summarizer provider, model and URL were read from workspace settings and from a project's `.carrycontext/config.json`, so a malicious repo could point them at its own server. They are now user-only: machine-scoped in VS Code, and read by the CLI and hooks from a per-user config file, never from the project. Redaction settings and the transcript size limit are user-only too. Only matters if you had set a summarizer API key; the default (`none`) sends nothing.
- Summaries are only sent over https, or http to localhost (Ollama, LM Studio); URLs with credentials are refused before any request.
- Hook payloads in `.carrycontext/inbox/` are only processed when their transcript is in Claude Code's folder for the same project (symlinks resolved), and oversized payloads are ignored, so a planted file can't make CarryContext read another project's conversation.
- Numeric settings are kept in safe ranges; a handoff limit of 0 can no longer delete every saved handoff.

### Changed

- **Select Summarizer** saves to user settings. If you chose a summarizer before, choose it once more; CarryContext warns when a workspace tries to set these settings.

## [0.3.0] - 2026-10-25

### Added

- **Verified handoffs:** each handoff checks the session's claims against git and the session's recorded results: file edits, the last run of each test and build command, and commits it mentions. Results appear as a **Verification** section (✅ verified, ⚠️ unverified, ❌ contradicted) and a header line, and contradicted claims become the first **Next steps**. Never runs project code. Setting: `carrycontext.verify.enabled`.
- Transcript readers now record whether each tool call succeeded, and the exit code for shell commands (Claude Code, Codex, Gemini).
- Checker registry (`registerClaimChecker`) so new kinds of checks plug in without other changes.

### Changed

- "Check these" moved from **Repository state** into the new **Verification** section.

## [0.2.1] - 2026-10-25

### Changed

- Marketplace listing is marked **Preview** and has search keywords (Claude, Codex, Gemini, Copilot, Cursor, handoff, context, ...).
- The `.vsix` no longer includes development scripts.

## [0.2.0] - 2026-10-25

### Added

- **Secret redaction:** API keys, tokens, private keys, JWTs, passwords and URL credentials are replaced with `[REDACTED:<kind>]` in handoffs and in text sent to the summarizer LLM. Settings: `carrycontext.redact.enabled`, `carrycontext.redact.extraPatterns`.
- **Per-branch handoffs:** each git branch keeps its own handoff; switching branches switches the active one. New branches inherit the previous branch's context as Background.
- **Repository state from git** in every handoff, including a warning for files the session claims it edited that git shows no change for.
- **Append-only decision log:** Key decisions accumulate with date and branch tags and are never re-summarized away.
- **Reload after compaction:** the Claude Code SessionStart hook also runs after `/compact`.
- Test suite (`node:test`, no dependencies) with contract tests for providers, LLM clients and secret patterns; CI on Ubuntu and macOS; CodeQL scanning; Dependabot.
- `SECURITY.md`, `CONTRIBUTING.md`, issue and pull request templates.

### Changed

- Handoffs no longer contain absolute paths or the username: project paths become `./`, the home folder `~`, the username `<user>`.
- `state.json` stores hashes of transcript paths instead of the paths.
- Paths written into the Claude Code hook script are shell-quoted.

## [0.1.0] - 2026-10-20

### Added

- First release: Compact All, Claude Code hooks (PreCompact, SessionEnd, SessionStart), `/compact-all` command, named handoffs, sidebar panel, status bar menu, Switch To Provider for Claude Code, Codex, Gemini CLI, Copilot and Cursor, optional LLM summarizers (Anthropic, OpenAI, Gemini, Ollama, OpenAI-compatible).

[Unreleased]: https://github.com/SonawaneMayur/carrycontext/compare/v0.15.0...HEAD
[0.15.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.7.3...v0.8.0
[0.7.3]: https://github.com/SonawaneMayur/carrycontext/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/SonawaneMayur/carrycontext/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/SonawaneMayur/carrycontext/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.6.3...v0.7.0
[0.6.3]: https://github.com/SonawaneMayur/carrycontext/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/SonawaneMayur/carrycontext/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/SonawaneMayur/carrycontext/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/SonawaneMayur/carrycontext/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/SonawaneMayur/carrycontext/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/SonawaneMayur/carrycontext/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/SonawaneMayur/carrycontext/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/SonawaneMayur/carrycontext/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/SonawaneMayur/carrycontext/compare/4a22e03...v0.2.0
[0.1.0]: https://github.com/SonawaneMayur/carrycontext/commit/4a22e03
