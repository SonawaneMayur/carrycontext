# CarryContext cheat sheet

CarryContext carries what an AI coding session knew into the next one, in any assistant (Claude Code, Codex, Gemini CLI, Antigravity, Copilot, Cursor). It runs on your computer; nothing is sent anywhere unless you choose an LLM to write summaries.

**In VS Code:** run any command from the Command Palette (`Cmd/Ctrl+Shift+P`, type `CarryContext`), or click CarryContext in the status bar. **Getting Started** walks through each feature with a button to try it. **CLI:** `node bin/carrycontext.js <command>` in the repo, or the `carrycontext` command. Run it with no arguments to see them all.

## Start in three steps

1. **Install Claude Code Hooks** (if you use Claude Code), or run **Compact All** after a session.
2. In a new session, any assistant, say: *"Read the handoff and continue."* Or use **Switch To Provider…**.
3. Optional: **Connect Assistants to the MCP Server…** so assistants fetch context with tools.

## Features

| Feature | What it does | VS Code | CLI |
|---|---|---|---|
| **Handoff** | Goal, state, decisions, files, checks and next steps from the newest chats, written where every assistant looks | **Compact All** · **Create Handoff From a Specific Session…** | `compact-all` · `show` · `sync` |
| **Automatic updates** | Updates the handoff when Claude compacts or a session ends, and loads it into new sessions | **Install Claude Code Hooks** | `hook claude` (used by the hooks) |
| **Switch assistant** | Puts the handoff where the chosen assistant looks and opens it with a resume prompt | **Switch To Provider…** · **Copy Resume Prompt** | `prompt <provider>` |
| **Resume a session** | Reopens the original chat in the assistant that ran it, in the folder it ran in (Claude Code: in its chat panel, or a terminal with `carrycontext.resume.openIn: "terminal"`); if it can't, offers a new chat from its handoff | ▶ on a session row · ▶ above a handoff's **Tag** line · `vscode://sonawanemayur.carrycontext/resume?tag=cc-xxxxxx` (asks first) · **Resume Session…** · **Copy Tag** · **Copy Session ID** | |
| **Per-branch context** | Each git branch has its own handoff; switching branches switches context | automatic | `activate` |
| **Verified handoffs** | Checks the session's claims (files edited, tests passed) against git and recorded results: ✅ ⚠️ ❌ | automatic | |
| **Search** | Typo-tolerant search over every chat and `.carrycontext` file; **Ask AI** answers from the matches | search box in the panel · **Find Handoff…** | |
| **Decision log** | Append-only, hash-chained record of every decision; flags any later edit | **Show Decision Log** | `decisions [--verify] [--json]` |
| **Lineage** | A git-graph of which chat continued, split from or merged into which, and its task and plan; filter it, or open a handoff from a node | **Show Lineage** · a session's row in the panel (Continued from, Continued in, Task, Related) | |
| **CarryContext chat** | Ask about this project: its handoffs, decisions, lineage, task briefs and results, with citations by tag. The model has no tools and runs nothing; every answer names the model that wrote it | `@carrycontext` in the Chat view (`/ask` · `/lineage <tag>` · `/plan <goal>` · `/collect` · `/place`) · **Ask AI** in the panel's search box | |
| **Placing new chats** | Suggests where each new chat belongs (the chat it continues, or its task), with reasons, in one notification you can ignore; a tag in the first message links it at once | the notification's **Continue It** · **Part of …** · **Choose…** · **Keep as New** · **Unplaced chats** in the panel · **Place Unplaced Chats…** · **Place a Chat…** (a web chat by its https link) · **Undo Placement** · `@carrycontext /place` | |
| **Antigravity chats** | Reads Antigravity's chats (never its thinking or file contents) into handoffs, usage, the secret audit and lineage; chats with no project open go to `~/.carrycontext/global/`; forked chats are linked as "continues". Resume copies the prompt and opens Antigravity on the folder (macOS) | **Compact All** · **Switch To Provider…** · **Copy Resume Prompt** | `compact-all` · `prompt antigravity` |
| **Antigravity plugin** | Opt-in hooks (`SessionStart` loads the handoff, `Stop` updates it) from a pinned copy of CarryContext in `~/.gemini/config/plugins/carrycontext/`, with a SHA-256 manifest the extension checks and repairs. `--node` pins the Node.js path | **Install Antigravity Plugin** · **Remove Antigravity Plugin** | `antigravity install [--node PATH]\|remove\|status` · `hook antigravity SessionStart\|Stop` (used by the hooks) |
| **Antigravity dashboard** | One MCP server for all of Antigravity; `open_carrycontext` opens a dashboard in its sidebar or right pane: **Handoffs**, **Search & Ask** (local models unless you tick the environment keys box), **Lineage** (with placement), **Decisions & tools** (decision log, PR description, secret audit, storage clean up). No network, no SDK | installed with the plugin | `mcp --antigravity` |
| **MCP server** | Tools for assistants: `get_handoff`, `list_handoffs`, `search_handoffs`, `search_decisions`, `get_lineage`, `list_projects` (read-only), `suggest_placement` and `link_session` (record a link the user agreed to), and `report_task_result` (writes a task's result.md in the store) | **Connect Assistants to the MCP Server…** | `mcp` · `mcp setup\|remove <assistant>` · `mcp status` |
| **PR descriptions** | "Why these changes": goal, decisions, checks, open steps; copy it or save it as a git note | **PR Description From Handoff…** | `pr-body [--git-note]` |
| **Secret audit** | Finds keys and tokens in assistant chat logs and CarryContext files, masked, with file and line | **Check for Leaked Secrets…** | `audit [--all] [--json]` |
| **Task plans** | Splits a goal into tasks with a recommended model and effort each (rules, with the reason), writes a brief per task, starts each in its own folder, and checks the results against git before you accept them. Nothing runs unless you click **Run checks** | **Plan Tasks…** · `/plan <goal>` · **Start Task…** · **Collect Task Results** · `/collect` · **Accept Task** · **Remove Task Folder…** | |
| **Parallel stories** | A branch, folder (git worktree) and window per story, all sharing one store | **Start Stories in Their Own Folders…** | `start-story --id ID --title T` |
| **Move a question** | Takes a side question out of a chat: to a new chat, another branch, or nowhere | **Move a Question to Another Chat…** | |
| **Usage and cost** | Tokens, active time and estimated cost per branch, session, model and question, from local logs | **Show Usage Report** · **Export Usage as CSV…** | `usage [--csv]` |
| **Backups** | Daily copies of handoffs, the lineage graph, decision logs and usage, as one compressed file, readable only by you | **Back Up Now** · **Restore From Backup…** | |
| **Storage** | Older versions are compressed, then deleted; finished branches are archived; a size limit keeps the store small. Each session's latest handoff is never removed | **Show Storage Use** · **Clean Up Now** | |
| **Summarizer** | Who writes the handoff: built-in (free, offline), Apple on-device, Ollama, or an API | **Select Summarizer LLM…** · **Set API Key…** | `doctor` |
| **Feedback** | A GitHub issue form filled in with your versions, setup and any errors in `hook.log` (secrets, paths and file names removed), opened in your browser to edit and submit | **Report an Issue or Suggest an Idea…** | |

**The panel** (CarryContext in the Activity Bar) lists handoffs by branch and session. Its title bar has **Show Current Branch Only** / **Show All Branches** and **Refresh**. A session's row has **Create Handoff From This Session**, **Use as Latest Handoff** and **Copy Handoff Text**. The ▶ on a row resumes that chat. **Show Actions…** opens the full menu.

## Settings

Search `carrycontext` in Settings. **User-only** settings can't be set by a project's `.vscode/settings.json` or `.carrycontext/config.json`, so a cloned repo can't redirect your data, open up access or switch off a protection.

| Area | Settings | User-only |
|---|---|---|
| Sources and targets | `sources`, `targets`, `lookbackHours`, `handoffLimit`, `autoUpdate.*`, `verify.enabled` | |
| Summarizer | `summarizer.provider`, `summarizer.model`, `summarizer.baseUrl`, `maxTranscriptChars` | ✅ |
| Redaction | `redact.enabled`, `redact.extraPatterns` | ✅ |
| Backups | `backup.folder`, `backup.keep` | ✅ |
| Decision log | `decisions.log` | ✅ |
| MCP server | `mcp.enabled`, `mcp.tools` (one switch per tool, 25 in all; 16 are the dashboard's `open_carrycontext` and `app_*`), `mcp.maxResultChars`, `mcp.allowedProjects` | ✅ |
| Secret audit | `audit.sources`, `audit.includeStore`, `audit.includeBackups`, `audit.maxFileMB` | ✅ |
| PR descriptions | `prNotes.sections`, `prNotes.maxChars`, `prNotes.notesRef` | |
| Usage | `usage.showCost`, `usage.prices`, `usage.machineWatts`, `usage.electricityPrice` | |
| Stories | `stories.branchPattern` | |
| Chat | `chat.model` (`auto`, `vscode-lm`, `summarizer`, `apple`, `ollama`) | ✅ |
| Lineage | `lineage.placement` (`ask`, `auto`, `off`), `lineage.placementAutoThreshold`, `lineage.placementRerank` | ✅ |
| Storage | `storage.compressAfterDays`, `storage.keepVersionsDays`, `storage.maxMB` | ✅ |
| Task plans | `advisor.tiers` (model and effort per tier and provider; only Claude has defaults), `tasks.passModel`, `tasks.checkCommands` | ✅ |

## For security reviewers

| | |
|---|---|
| **Reads** | Assistant chat logs on this computer: `~/.claude/projects` (or `CLAUDE_CONFIG_DIR`), `~/.codex/sessions` (or `CODEX_HOME`), `~/.gemini/tmp`, `~/.gemini/antigravity/brain`; the project's git state; its own `.carrycontext` files. The secret audit with **All projects** also reads `~/.claude/history.jsonl`, `~/.codex/history.jsonl` and every backup. |
| **Writes** | `.carrycontext/` in the project (handoffs, decision logs, state; git-ignored); copies of the handoff for each assistant (`.claude/handoff.md`, `.codex/handoff.md`, `.gemini/handoff.md`, ..., kept out of git) and a marked block in `AGENTS.md` / `GEMINI.md`; `~/.carrycontext/global/` for Antigravity chats with no project; only when you install the Antigravity plugin, `~/.gemini/config/plugins/carrycontext/` (its files are listed in a SHA-256 manifest); daily backups in `~/.carrycontext/backups` (owner-only); a per-user config file. Only when you ask: Claude Code hooks in `.claude/settings.local.json`, MCP entries in `.mcp.json`, `.gemini/settings.json` or `.vscode/mcp.json` (never a file in git), and git notes in `refs/notes/carrycontext`. |
| **Runs** | `git`; `sysctl`; on macOS for the Apple on-device model only: `xcode-select`, `xcrun swiftc` (builds its helper) and `sandbox-exec` (runs it with no network and no writes). Resume types `claude --resume <id>` or `codex resume <id>` into a terminal you can see, only for ids that look like a session id, and for a link only after you confirm the exact command. Run checks (after Collect Task Results, only when you click it) types `carrycontext.tasks.checkCommands`, or the folder's `check`, `test` and `test:coverage` scripts, into a visible terminal in each task's folder; with `tasks.passModel` on, Start Task types `claude --model … --effort …` into one in the new task folder. Remove Task Folder runs `git worktree remove` after you confirm. Assistants run `sh .carrycontext/hooks/*.sh` when hooks or MCP are set up. All with arguments passed directly, never through a shell. |
| **Sends** | Nothing by default. Only when you choose an LLM summarizer: the redacted, condensed chat goes to that one provider (`api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, or the URL you set, such as Ollama on `localhost:11434` or an OpenAI-compatible API), over https (http only to your own machine). **Report an Issue** only opens a GitHub link in your browser, and nothing is sent unless you submit the form there. No telemetry, no analytics, no update checks. |
| **Protects** | Secrets and personal paths are removed before anything is written or sent; API keys live in VS Code's secret storage; data-routing and access settings are user-only; the MCP server is stdio-only and read-only (except `report_task_result`, which only writes a plan's files in the store), limited to its own project unless you allow others by name; the secret audit and the decision-log check never change a file. |
| **Ships** | No runtime dependencies (a test fails the build on one, on `npm` or `npx` in shipped code, and on a remote script in shipped HTML); the Antigravity plugin is pinned to one Node.js and checked against a SHA-256 manifest. Releases are built by GitHub Actions with a `SHA256SUMS.txt`; CodeQL scans every change. |

More detail: [SECURITY.md](../SECURITY.md) (each claim has a test in `test/security.test.js`) and the [README](../README.md).
