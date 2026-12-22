<img src="https://raw.githubusercontent.com/SonawaneMayur/carrycontext/main/media/icon.png" alt="CarryContext icon" width="96" align="right">

# CarryContext

By **[Mayur Sonawane](https://github.com/SonawaneMayur)** · [GitHub repo](https://github.com/SonawaneMayur/carrycontext) · MIT License

[![CI](https://github.com/SonawaneMayur/carrycontext/actions/workflows/ci.yml/badge.svg)](https://github.com/SonawaneMayur/carrycontext/actions/workflows/ci.yml)
[![CodeQL](https://github.com/SonawaneMayur/carrycontext/actions/workflows/codeql.yml/badge.svg)](https://github.com/SonawaneMayur/carrycontext/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Dependencies: none](https://img.shields.io/badge/dependencies-none-brightgreen)

Compact your AI coding sessions into one portable `handoff.md`, then pick up the work in a new session or in another provider's assistant (Claude Code, Codex, Gemini CLI, Antigravity, Copilot, Cursor, or any chat via the clipboard).

**Every feature on one page: [the cheat sheet](docs/CHEATSHEET.md).** In VS Code, **CarryContext: Getting Started** walks through each one with a button to try it.

**How it is designed and built: [the documentation index](docs/README.md)** (architecture, decision records, design documents, glossary).

![CarryContext in 7 steps: Claude Code finds a failing test, /compact writes a fact-checked handoff, Copilot picks it up and fixes the bug, and each branch keeps its own handoff](https://raw.githubusercontent.com/SonawaneMayur/carrycontext/main/docs/media/demo.gif)

## Install

In VS Code, open the Extensions view (`Cmd+Shift+X` / `Ctrl+Shift+X`), search for **CarryContext** and click **Install**, or open it on the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=sonawanemayur.carrycontext). The rocket icon appears in the Activity Bar.

**In Cursor, Antigravity, Windsurf or VSCodium:** these install from [Open VSX](https://open-vsx.org/extension/sonawanemayur/carrycontext). Search for **CarryContext** in their Extensions view, or use the release file below.

**Or from a release file:**

1. Download `carrycontext-<version>.vsix` from the [latest release](https://github.com/SonawaneMayur/carrycontext/releases/latest).
2. In the Extensions view, click **…** at the top, choose **Install from VSIX…** and pick the file.
3. Reload the window.

From a terminal: `code --install-extension carrycontext-<version>.vsix`. To check the download, compare `shasum -a 256 carrycontext-<version>.vsix` with `SHA256SUMS.txt` from the same release.

## Run it from source

No build step and no dependencies. Open this folder in VS Code and press **F5** to start an Extension Development Host. In that window, open a project and run commands from the Command Palette (`CarryContext: …`).

To package it: `npx @vscode/vsce package`, then install the `.vsix` file.

## Commands

| Command | What it does |
|---|---|
| **Compact All** | Reads the newest session of each source provider (default: claude, codex, gemini, antigravity) from the last 24h, merges them in time order, and writes the handoff everywhere |
| **Create Handoff From a Specific Session…** | Pick one or more sessions by hand |
| **Start Stories in Their Own Folders…** | A branch from the story's base, a folder next to the project (a git worktree) and a new window with a new chat, for each story (see [Working on several stories at once](#working-on-several-stories-at-once)) |
| **Back Up Now** / **Restore From Backup…** | Copy this project's handoffs and usage to your backup folder, or put a backup back (see [Backups](#backups)) |
| **Show Storage Use** / **Clean Up Now** | Where the saved handoffs, lineage graph and backups take space, and what a cleanup would free; Clean Up Now shows what it will change before it does anything (see [Storage](#storage)) |
| **Move a Question to Another Chat…** | Take a question, and the replies to it, out of the chat you asked it in: to a new chat, into another branch's handoff, or nowhere (see [Moving a question](#moving-a-question)) |
| **Switch To Provider…** | Optionally refreshes the handoff, writes it where the chosen provider looks, then opens that tool with a "resume from handoff" prompt |
| **Install Claude Code Hooks** | Refreshes the handoff on compact and session end, and loads it into new sessions |
| **Select Summarizer LLM… / Set API Key…** | Choose which LLM writes the handoff (or none) |
| **Find Handoff…** | Search saved handoffs by title, branch, description or any text inside them (also the 🔍 at the top of the panel) |
| **Copy Resume Prompt** | Copies a prompt that tells any assistant to read the handoff and continue |
| **Getting Started** | A step-by-step walkthrough of every feature, with a button to try each (also under Help → Welcome) |
| **Report an Issue or Suggest an Idea…** | Opens GitHub's issue form in your browser, filled in with your versions, setup and any errors in `hook.log`, with secrets, paths and file names removed. Nothing is sent until you submit it |
| **Show Decision Log** | Every decision recorded on this project, by branch, and whether the log is unchanged since written (see [Decision log](#decision-log)) |
| **PR Description From Handoff…** | The goal, decisions and checks behind this branch, to paste into a pull request or save as a git note (see [PR descriptions](#pr-descriptions-from-the-handoff)) |
| **Check for Leaked Secrets…** | Look for keys, tokens and passwords in assistant chat logs and CarryContext files; read-only (see [Secret audit](#secret-audit)) |
| **Connect Assistants to the MCP Server…** | Let Claude Code, Gemini CLI, Copilot or Codex read handoffs and decisions through tools (see [MCP server](#mcp-server)) |
| **Show Lineage** | A map of which chat continued, split from or merged into which, with its task and plan (see [Lineage](#lineage-resume-chat-tasks-and-placement)) |
| **Resume Session…** / **Copy Tag** / **Copy Session ID** | Reopen the original chat in the assistant that ran it, or copy what identifies it |
| **Plan Tasks…** / **Start Task…** / **Collect Task Results** / **Accept Task** / **Remove Task Folder…** | Split a goal into tasks with a recommended model and effort each, work each in its own folder, then check the results against git |
| **Place a Chat…** / **Place Unplaced Chats…** / **Undo Placement** | Say which chat a new chat continues, or which task it is part of |
| `@carrycontext` in the Chat view | Ask about this project's handoffs, decisions, lineage and tasks, with citations; `/lineage`, `/plan`, `/collect`, `/place` |
| **Install Antigravity Plugin** / **Remove Antigravity Plugin** | Hooks that keep handoffs current in Antigravity, and a dashboard there, from a pinned copy of CarryContext (see [Antigravity](#antigravity)) |
| **Show Usage Report / Export Usage as CSV…** | Tokens, models, active time and estimated cost by branch, session, model, day and question, from the logs on your computer (see [Usage stats](#usage-stats)) |

The status bar shows how long ago the handoff was updated. Click it to switch provider.

## The panel

The CarryContext icon in the Activity Bar opens a panel:

- **Search** (the box at the top): finds any session as you type: in every Claude Code, Codex, Gemini and Antigravity chat in this folder (including chats that were never saved) and in every `.md`, `.json` and `.log` file in every folder of `.carrycontext`, earlier handoff versions and copies included. Copies of a handoff count as one result. Typos are fine: "compoact" finds "compact" and "relese" finds "release". Matches in every word come first, then **Partly matching** ones. Every match is highlighted in the **Handoffs** list below (its session, the earlier versions that match, the latest handoff and the chat under Recent conversations), with its branch and groups opened up; clearing the box removes the highlights. Click a result to open its handoff, or to create one from a chat that has none, and select it in the list. With a summarizer LLM selected, **Ask AI** (or Cmd/Ctrl+Enter) asks it which sessions answer a question, such as "where did we decide to drop SQLite?". It sees only short excerpts of the best 20 matches (6 for the Apple on-device model), with secrets removed, and its answer links to them.
- **Latest handoff:** what every assistant reads now, with its ✅/⚠️/❌ verification counts.
- **One folder per branch,** the checked-out one first and open. Inside it, **one row per session**: its title, what it was working on, and when. Hover for the goal, next steps, verification and the handoff's size; click to open it. Earlier versions are inside the row.
- **Older branches:** branches with no handoff for 2 weeks, folded away.
- **Usage:** opens the usage report. Hover a branch or session for its tokens, active time and cost at API prices.
- **Handoff size:** a session's hover shows how many tokens its handoff is, next to what continuing that session re-sends with every message, for example "~2.1k tokens, vs ~197.0k per message to continue the session". That gap is what starting a new session from the handoff saves on every message. A handoff over 4k tokens is flagged, since the next session reads it with every message.
- **Recent conversations:** each assistant's newest sessions; click one to create a handoff from it.

At the top: **Find Handoff** (🔍), **Compact All**, **Switch To Provider**, a filter that shows only the current branch, and refresh.

## Lineage, resume, chat, tasks and placement

Every session, task and plan gets a short **tag** (`cc-xxxxxx`), written in its handoff next to the session's full id. Tags never change. CarryContext records which chat continued, split from or merged into which in a small graph on your computer, `.carrycontext/graph/`, shared by every story folder of the project. It uses no database and sends nothing anywhere. The contract is in [docs/LINEAGE.md](docs/LINEAGE.md).

- **Lineage.** **Show Lineage** (or the branch icon in the panel's title bar) draws the graph like a git log: sessions in a lane per branch, tasks and plans beside them. Filter by branch, provider, kind or topic; click a node to open its handoff, resume it or copy its tag. A session's row in the panel lists **Continued from**, **Continued in**, **Task** and **Related**. Assistants read the same through the MCP tool `get_lineage`.
- **Resume.** The ▶ on a session row, a CodeLens above a handoff's **Tag** line, **Resume Session…** and the link `vscode://sonawanemayur.carrycontext/resume?tag=cc-xxxxxx` reopen the original chat in the folder it ran in: a Claude Code session in Claude Code's chat panel when it ran in this window's folder, otherwise in a terminal (`claude --resume …`, `codex resume …`; `carrycontext.resume.openIn` picks). A link shows the exact command and asks first. If the chat can't be resumed (its transcript is gone, the CLI isn't installed), you are offered a new chat from its handoff instead.
- **Chat.** In VS Code's Chat view, `@carrycontext` answers from your handoffs, decisions, lineage, task briefs and results, and cites each fact by tag. The panel's **Ask AI** is the same chat. `carrycontext.chat.model` picks the model: `auto` takes the first that works (the chat's own model, VS Code's language models, your summarizer, Apple on-device, Ollama), and every answer says which wrote it. The model has no tools and can't run anything. Needs VS Code 1.91 for the Chat view; without it the panel still answers.
- **Tasks.** **Plan Tasks…** (or `@carrycontext /plan <goal>`) splits a goal into tasks and recommends a model and effort for each by rules, with the reason: how much it touches, whether it changes a format others rely on, security, how many tasks depend on it. Review the proposal, then **Start Task…** opens each in its own branch and folder. A finished task reports its result (the MCP tool `report_task_result`), and **Collect Task Results** checks every result against git (its commits, its changed files, its acceptance criteria and their evidence) and writes one report. Nothing runs unless you click **Run checks**. Only Claude has default models; set Codex and Gemini yourself in `carrycontext.advisor.tiers`.
- **Placement.** When a new chat starts, CarryContext suggests what it continues or which task it is part of, in one notification you can ignore: **Continue It**, **Part of …**, **Choose…** or **Keep as New**. A tag in the chat's first message (a resume prompt or a pasted handoff) links it at once. `carrycontext.lineage.placement` is `ask` (default), `auto` (links only above `carrycontext.lineage.placementAutoThreshold`) or `off`. Chats nothing has placed appear under **Unplaced chats**, and **Undo Placement** reverses the last link.
- **Storage.** Earlier handoff versions are compressed and then deleted as they age, finished branches are archived, and the graph's log is rotated into compressed segments, so a year of use (5,000 sessions) takes about 35 MB plus under 10 MB of graph, instead of about 450 MB. See [Storage](#storage).

**Upgrading.** The graph format changed in this release: an older CarryContext (an installed 0.12.x, or a hook or MCP server started from it) that reads a graph from this version sees only its live log. Update every window of a project together. If a process crashes while writing, `graph/graph.jsonl.lock` can make the next write wait up to 30 seconds before it goes on.

## Usage stats

**Usage** in the panel (or **CarryContext: Show Usage Report**) shows what your AI work used, by feature, branch, session, model, day and question: replies, tokens, active time, estimated cost and electricity. Your branches are usually features or stories, so a branch's total is roughly what that feature cost to build.

- **By feature.** A feature is the story ID in a branch name, so `feature/24114362` and `bugfix/24114362-x` count together; a branch without one is its own feature. Each feature shows its tokens and cost **per LLM**, active time, the span from first to last activity, and energy. The per-branch figures stay too.
- **Local only.** Everything comes from the assistants' own logs on your computer (Claude Code's `~/.claude/projects`, Codex's `~/.codex/sessions`, Antigravity's `~/.gemini/antigravity/brain`). Nothing is sent anywhere, and prices come from a table built into CarryContext, never from the internet.
- **Exact token counts.** Each reply counts once (Claude Code logs one reply as several lines), sub-agents included.
- **Estimated cost** at Anthropic API list prices (built in, as of October 2026). On a Claude subscription you don't pay per token, so read it as what the same work would cost through the API. Models without a built-in price show "no price": add them, or your own rates, in `carrycontext.usage.prices`, or hide cost with `carrycontext.usage.showCost`.
- **Active time** adds up the gaps between replies and skips breaks longer than 5 minutes.
- **Questions:** a request's cost includes the replies that follow it, and a reply like "sure" counts toward the request before it.
- **Electricity:** your machine's, during active AI time: active time × `carrycontext.usage.machineWatts` (default 15 W, a typical laptop while you develop). Set `carrycontext.usage.electricityPrice` (per kWh) to see what it cost. The AI's own data-center energy isn't included: it isn't published per request.
- **Machine:** the report names the computer by model and chip ("Mac17,7 · Apple M5 Max · 18 cores"), never by its name, which often contains yours.
- **Export:** **Export Usage as CSV…** writes one row per session, branch, model and day, with the feature and machine. Text a spreadsheet would run as a formula is neutralized.
- **A ledger that keeps up.** Totals per session are kept in `.carrycontext/usage.json` (git-ignored, no paths) and recomputed only when a log changes. A session whose log is gone keeps the totals it was recorded with, so a feature's cost stays complete even after Claude Code deletes old logs (after about 30 days by default). Delete the file to start over.
- **Other LLMs:** Codex and Antigravity usage are included; OpenAI and Gemini models have no built-in price, so set yours in `carrycontext.usage.prices`. Not included yet: Gemini CLI. Copilot and Cursor keep no usage logs on your computer.

## Where the handoff goes

| Location | Read by |
|---|---|
| `.carrycontext/handoff.md` | Handoff for the checked-out branch; the provider copies below are made from it |
| `.carrycontext/branches/<branch>/handoff.md` | Each git branch's own handoff (see [Branch-aware handoffs](#branch-aware-handoffs)) |
| `.carrycontext/handoffs/<branch>/<provider>-<session-name>--<short-description>.md` | A named copy of every handoff. Each session keeps its newest `carrycontext.handoffLimit` (default 10) |
| `.claude/handoff.md` | Claude Code, injected at session start by the SessionStart hook |
| `.codex/handoff.md` + block in `AGENTS.md` | Codex CLI |
| `.gemini/handoff.md` + block in `GEMINI.md` | Gemini CLI, and Antigravity's agent (with `AGENTS.md`) |
| `.github/handoff.md` + inlined in `.github/copilot-instructions.md` | Copilot Chat |
| `.cursor/rules/handoff.mdc` (`alwaysApply`) | Cursor |

Named copy examples:

```
.carrycontext/handoffs/claude-vs-code-compact-all-handoff-utility--add-named-handoff-files-per-session.md
.carrycontext/handoffs/codex-add-a-readme-to-carrycontext--write-usage-section.md
.carrycontext/handoffs/claude-codex-gemini-compact-all--fix-failing-tests.md
```

- **Session name:** the session's title in Claude Code (your `/rename` title, otherwise Claude Code's generated one), otherwise the session's first prompt. When Compact All merges several sessions, it is `compact-all`.
- **Short description:** at most 8 words on what was being worked on. An LLM summarizer writes it; the built-in summary uses the most recent request that says what the work is, skipping replies like "sure" or "send it".
- **Versions:** another handoff with the same session and description replaces that file; a new description creates a new file. The panel shows each session once, with its earlier files inside, and **Find Handoff…** searches them all.
- **Index:** `.carrycontext/handoffs/index.json` caches each file's title, branch and date for the panel and search. It's checked against the files on every read and rebuilt if it's deleted.

`carrycontext.targets` decides which of the provider copies are written. Instruction files only get a block between `<!-- carrycontext:start -->` and `<!-- carrycontext:end -->` markers; nothing else in them is changed.

## Working on several stories at once

A folder can have only one branch checked out, so two chats in one folder working on two branches would edit the same files. For stories in parallel, each story gets **its own folder**, a git worktree next to your project, on its own branch, in its own VS Code window with its own chats.

**Start them** with **Start Stories in Their Own Folders…**, or just say so in a Claude Code chat ("starting the sprint: 24173551 Outlook export, 24180000 invoice PDF off release/2026.11"). The **start-story** skill, installed with the Claude Code hooks, shows you each story's branch, base and folder and **asks before creating anything**. Then, for each story:

- **A branch** named by `carrycontext.stories.branchPattern` (default `feature/{id}-{title}`), from its base: your repo's default branch unless you name another. The base is fetched from origin first, so the story starts from the latest. The new branch doesn't track its base, so a plain `git push` never pushes into `develop`. An existing branch is checked out as it is.
- **A folder** next to your project, `myapp-24173551`, made with `git worktree add`. An existing folder is left alone.
- **A handoff** saying which story it is, with its base branch's context as background: not your current work's.
- **A new window** with a new Claude Code chat, which starts from that handoff.

Nothing in the folder you're in is switched, stashed, committed or deleted.

**One CarryContext for the project.** Every story folder shares the main folder's handoffs per branch, their versions and the usage ledger. The main window's panel shows every story, the Usage report covers all of them, and **deleting a story folder loses nothing**: when a story is done, `git worktree remove ../myapp-24173551` is safe for CarryContext's data. Each folder keeps its own active handoff for its assistants. Story folders made with 0.8 move their data into the shared store once, backed up first.

## Backups

Once a day, the first time CarryContext runs, it copies the project's handoffs per branch, their versions, the lineage graph, the decision logs and the usage ledger into one compressed file, `~/.carrycontext/backups/<project>-<id>/<date>.tar.gz` (any `tar -xzf` opens it), in a folder only you can read, and keeps the newest 7. Backups made by older versions are folders; they still restore. **Back Up Now** makes one any time. **Restore From Backup…** puts one back after backing up what's there now, so a restore can be undone. Claude Code's own chat logs aren't copied; the handoffs and the ledger keep what CarryContext needs.

Set `carrycontext.backup.folder` to choose another folder (CarryContext warns if it syncs to iCloud, Dropbox, OneDrive or Google Drive, which would upload conversation summaries) and `carrycontext.backup.keep` for how many to keep (0 turns them off). Both are user settings, so a cloned repo can't redirect your backups.

## Storage

Saved handoffs would grow without end, and searching re-reads them, so CarryContext thins them out as they age. A session's **latest** handoff always stays a plain `.md` file; the rules below touch only its earlier versions and finished branches:

- Earlier versions older than `carrycontext.storage.compressAfterDays` (default 7) become `.md.gz`, about 5 times smaller. The panel, search, the MCP tools and the chat read them as before.
- Earlier versions older than `carrycontext.storage.keepVersionsDays` (default 30) are deleted. `carrycontext.handoffLimit` still caps how many versions a session keeps.
- A branch that was merged into the base branch, or deleted, and has had no handoff for 14 days has its handoffs moved into one file, `handoffs/_archive/<branch>.jsonl.gz`. It stays in the panel under **Older branches**; opening one of its handoffs shows that handoff in a read-only tab.
- Over `carrycontext.storage.maxMB` (default 200), compressed versions and then archived ones are deleted, oldest first. If the limit still can't be met, you get one warning.

Never removed, whatever the settings: each session's latest handoff, the lineage graph, the decision logs and the usage ledger. The lineage graph keeps one handoff node per session and drops versions from it as they are deleted, so a chain of sessions stays connected. The graph itself stays small: older parts of its log move into compressed segments (`graph/segments/`), kept for audit.

This runs after a handoff is saved, at most once an hour, and never alongside another cleanup. **Show Storage Use** breaks down the store (latest, versions, compressed, archives, graph, decisions, usage, backups) and says what the next cleanup would free; **Clean Up Now** shows that preview and asks before it changes anything. The three settings are user settings, so a cloned repo can't make your handoffs expire sooner.

## Moving a question

Asked something in the wrong chat? **Move a Question to Another Chat…** lists your recent questions in this folder's chats (each with the replies up to your next question) and moves the one you pick:

- **A new chat:** saves it as a handoff of its own and copies a prompt to paste into a new chat.
- **Another branch:** adds it to that branch's handoff under **Side questions** (the newest 5), with a link to the full question and answer. That branch's own goal and state are left alone, and its next chat sees it.
- **Nowhere:** just leaves it out.

The chat it came from is saved again without it, versions saved since it was asked are removed, and later saves keep it out. Claude Code's own chat history isn't changed, so that chat still remembers the question until you run `/clear` there: it then restarts from the cleaned handoff.

## Branch-aware handoffs

In a git repo, every branch keeps its own handoff, so switching branches never leaves an assistant talking about the other branch's work.

- **Switching:** when you `git checkout` a branch, CarryContext makes that branch's handoff the active one and copies it to every assistant. In VS Code this happens within about 2 seconds; for Claude Code it also happens when a session starts, even with VS Code closed.
- **New branches:** a branch made from the previous one (`git switch -c`) starts with a **Background** section carrying over that branch's goal, decisions and gotchas. It's kept until the branch's own work replaces it. A branch with no handoff that wasn't made from the previous one, such as `main` when you come back from a feature branch, starts empty instead, so no assistant reads the other branch's context as its own.
- **Sessions that span a switch:** Claude Code records the branch on every message, so if you switch branches partway through a session, each part goes into the right branch's handoff. Codex sessions use the branch in their metadata; messages with no branch, such as Gemini CLI's, go to the branch that was checked out when they were sent.
- **Several sessions on one branch:** the handoff is written from the session saved last. Up to 5 other sessions saved on the same branch within `lookbackHours` are listed under **Other recent sessions**, one line each with where it stopped and a link to its full handoff, so a short side question can't hide earlier work.
- **Saved before you move on:** when you switch branches, every conversation with unsaved work is saved to the branch it happened on. No hook fires on a switch, so this covers Claude Code too. A conversation saved after the switch has no Verification section, because git only describes the checked-out branch; compact before switching for a verified one.
- **Where you see it:** the status bar shows the branch (`Handoff · feature/payments · 5m ago`), and [the panel](#the-panel) groups saved handoffs by branch with the current one first.

Branch folders replace `/` with `__`, so `feature/payments` is stored as `branches/feature__payments/`. Worktrees and detached HEADs (`detached-<sha>`) are supported. Messages Claude Code records with no branch (`HEAD`, for example mid-rebase) stay with the branch the session was on. Outside git, everything works as a single handoff, as before.

Not handled yet: merging a branch doesn't merge its handoff into the target branch's.

## Decision log

The **Key decisions** section only grows. Each handoff adds new decisions to the end, tagged with the date and branch, and never re-summarizes or drops earlier ones, so they survive any number of compactions.

- **With an LLM summarizer,** the LLM is asked for new decisions only; repeats are skipped by comparing text.
- **Without one,** CarryContext picks up rule-like statements from your messages, such as "don't publish my email" or "use pnpm instead of npm", tagged `user request`.
- **Reversals** are recorded as new entries ("Reverted: use Postgres instead of SQLite"), so the history stays readable.

```
- Use pnpm instead of npm. _(2026-10-25 · main · user request)_
- Store handoffs per branch, so contexts never mix _(2026-10-25 · main)_
```

**The log can't be quietly rewritten.** Each decision is also appended to `decisions.jsonl` beside the branch's handoff (`.carrycontext/branches/<branch>/`, or `.carrycontext/` outside git), one JSON line with when, where it came from (`user request`, the summarizer, `imported`) and which session. Nothing is ever rewritten, and each line holds the SHA-256 of the line before, so if an assistant or a person later edits, removes or reorders a decision, it shows:

```
_⚠️ Decision log `.carrycontext/branches/main/decisions.jsonl`: entry 7 was changed after it was written. Check it with `carrycontext decisions --verify`._
```

When it's intact, the handoff says so (`_Decision log: 12 entries, none changed since written._`). This makes edits visible; someone who rewrites the whole chain can still make it verify. **Show Decision Log** lists every branch's decisions; `carrycontext decisions --verify` exits 1 when a log was changed, for scripts and CI.

| Setting | Default | |
|---|---|---|
| `carrycontext.decisions.log` | `true` | Keep the log. User setting only, so a repo can't turn it off |

## MCP server

Any assistant that speaks the [Model Context Protocol](https://modelcontextprotocol.io) can ask CarryContext for context with tools, instead of reading a file:

| Tool | Returns |
|---|---|
| `get_handoff` | A branch's handoff, the checked-out branch's by default |
| `list_handoffs` | Saved handoffs by branch and session, with verification counts |
| `search_handoffs` | Saved handoffs containing every word of a query, with the text around it |
| `search_decisions` | Decisions from the log, typo-tolerant, with whether the log is intact |
| `list_projects` | The projects this server may read |
| `get_lineage` | Where a session came from and what came of it: its parents, children, task and plan, by tag, session id or edited file |
| `suggest_placement` | Where a new chat probably belongs, with the reasons (read-only) |
| `link_session` | Records a link between chats that you agreed to (writes the lineage graph only) |
| `report_task_result` | A task's session reports its result; writes that task's `result.md` in the plan's store and nothing else |

**Connect Assistants to the MCP Server…** (or `carrycontext mcp setup <assistant>`) connects one assistant at a time:

| Assistant | What CarryContext does |
|---|---|
| Claude Code | Adds a `carrycontext` entry to `.mcp.json` |
| Gemini CLI | Adds it to `.gemini/settings.json` |
| VS Code (Copilot agent mode) | Adds it to `.vscode/mcp.json` |
| Codex | Shows the block to add to `~/.codex/config.toml` yourself, since every project shares that file |

Your own entries and settings in those files are kept. A file CarryContext creates is kept out of git. A file that's already in git is never edited, because the entry holds a path on your computer; you get the entry to add yourself instead. Each entry starts `.carrycontext/hooks/mcp.sh`, which the extension rewrites when it starts, so updates never leave a stale path. **Disconnect** (or `carrycontext mcp remove <assistant>`) takes the entry out again. `carrycontext mcp status` shows which are connected. macOS and Linux for now, like the hooks.

**One project per server, unless you allow more.** A server reads only the project it was set up in. To let assistants read other projects' handoffs too, for example a backend and its frontend, list them in your user settings. Assistants then see a `project` argument and choose by name (`list_projects`), never by path:

```jsonc
"carrycontext.mcp.allowedProjects": ["~/work/api", "~/work/web"]
```

Keep this list short. Anything a project's files contain could try to talk an assistant into fetching another project's context, and only projects on the list can be fetched.

| Setting | Default | |
|---|---|---|
| `carrycontext.mcp.enabled` | `true` | Off: the server won't start, and every tool says it is off |
| `carrycontext.mcp.tools` | all on | A checkbox per tool. Applies to the next call, without restarting the assistant |
| `carrycontext.mcp.maxResultChars` | `20000` | Longest result of one call |
| `carrycontext.mcp.allowedProjects` | `[]` | Other project folders the server may read |

All four are user settings, so a repo can't open up access. Tools only read local files; none writes, runs commands or uses the network, and every result is redacted again.

**For Antigravity,** `carrycontext mcp --antigravity` is one server for all of Antigravity, with a dashboard. Its projects are the global store, the folders Antigravity chats used in the last 90 days and `carrycontext.mcp.allowedProjects`. It adds 16 tools, each with its own switch under `carrycontext.mcp.tools`: `open_carrycontext` and the app-only `app_*` tools the dashboard calls. Only `mcp --antigravity` offers them, never Claude Code, Gemini CLI or VS Code. See [Antigravity](#antigravity).

## PR descriptions from the handoff

Reviewers see the diff, not why it looks that way. **PR Description From Handoff…** (or `carrycontext pr-body`) builds a "Why these changes" section for the checked-out branch from what CarryContext recorded:

```markdown
## Why these changes

**Goal:** Add a response cache to the API.

### Decisions

- Always invalidate the cache on writes. _(2026-11-29 · user request)_
- Never cache error responses. _(2026-11-29 · user request)_

_Decision log: 2 entries, none changed since written._

### Verification

14 verified, 2 unverified, 0 contradicted (claims checked against git and recorded command results)

### Still open

- Add a test for cache expiry
```

It opens in a tab you can edit. Then **Copy** it into the pull request, or **Save as Git Note** to attach it to the commit (`refs/notes/carrycontext`). It never includes transcript text, and it is redacted again, edits included. Nothing is posted or pushed: `carrycontext pr-body | gh pr create --body-file -` uses it with the GitHub CLI, and `git push origin refs/notes/carrycontext` shares the notes when you want to.

| Setting | Default | |
|---|---|---|
| `carrycontext.prNotes.sections` | all on | Goal, decisions, verification, next steps: a checkbox each |
| `carrycontext.prNotes.maxChars` | `6000` | Longer descriptions are cut at a line break |
| `carrycontext.prNotes.notesRef` | `carrycontext` | Git notes go to `refs/notes/<name>` |

## Secret audit

AI assistants keep a log of every chat, and the keys and tokens in them: ones you pasted, and ones the assistant printed while working. **Check for Leaked Secrets…** (or `carrycontext audit`) looks through them:

- Claude Code transcripts (sub-agents' too), Codex rollouts of any date and Gemini CLI chats, for **this project** or **every project on this computer** (`--all`, which also covers Claude's and Codex's prompt histories)
- CarryContext's own `.carrycontext` files and backups

It uses the same patterns as redaction, so it reports exactly what redaction would remove, including your own `carrycontext.redact.extraPatterns`. The report groups each secret's repeats, shows only a masked value (`ghp_…(40 chars)`, nothing of a password) and every file and line it's in, and says what to do: **rotate first**, because deleting a file doesn't undo a leak. It's read-only: nothing is changed, deleted or sent, the report opens as an unsaved tab, and the CLI exits 1 when it finds something (`--json` for scripts).

| Setting | Default | |
|---|---|---|
| `carrycontext.audit.sources` | `["claude", "codex", "gemini", "antigravity"]` | Whose logs are read |
| `carrycontext.audit.includeStore` | `true` | Also CarryContext's `.carrycontext` files |
| `carrycontext.audit.includeBackups` | `true` | Also CarryContext's backups |
| `carrycontext.audit.maxFileMB` | `256` | Larger files are skipped and listed |

User settings only, so a repo can't hide its own findings.

## Verified handoffs

A summary can be wrong: a session may say it edited a file it never wrote, or that tests pass when the last run failed. Every handoff checks what the session claims against git and the session's own recorded results, and says what it found:

![Claude Code reports a failing test; the handoff it leaves marks the failure ❌ and makes fixing it the first next step](https://raw.githubusercontent.com/SonawaneMayur/carrycontext/main/docs/media/verified-handoff.png)

```
- **Verification:** 36 verified, 4 unverified, 0 contradicted

## Verification
- ❌ `src/webhook.js` edited: reported as edited, but the file doesn't exist
- ⚠️ `npm test`: passed at 11:05, but 2 files were edited afterwards
- ✅ `src/pay.js` edited: uncommitted change (modified)
- ✅ commit `4a09a1a` mentioned in the session: exists in this repo
```

| Checks | ✅ verified | ⚠️ unverified | ❌ contradicted |
|---|---|---|---|
| **File edits** (failed edits are ignored) | git shows a change, or a commit touched the file after the edit; outside git, the file changed after the edit | no change visible | the file doesn't exist |
| **Tests and builds** (`npm test`, `pytest`, `go test`, `cargo test`, `tsc`, `npm run build`, …): the last run of each | passed, nothing edited since | passed but files changed afterwards, or no result recorded | the last run failed |
| **Commits the session mentions** | the commit exists | not in this repo (another repo, or an example?) | (not used) |
| **Story on the branch**: when the branch name has a story ID (`feature/24114362`, `bugfix/ABC-123-…`) | (not used) | your messages mention another ID of the same kind, and never the branch's own: the work may be on the wrong branch | (not used) |

Each ❌ also becomes the first item under **Next steps**, so the next assistant fixes it instead of building on it, and an LLM summarizer is told not to describe it as done. The sidebar shows the counts next to **Latest handoff**.

Verification only reads git, the file system and the transcript; it never runs your project's code. Turn it off with `carrycontext.verify.enabled`. Claims made only in prose ("I migrated the database") aren't checked yet.

## Repository state from git

Every handoff includes a **Repository state** section read from git, not from the conversation, so the next assistant gets facts it can check:

- the branch, and how many commits it is ahead of `main` (or origin's default branch)
- the last commit
- uncommitted changes, without CarryContext's own files
- this branch's commits
- **Check these:** files the session reports editing that git shows no change for, which is a sign the summary may be wrong

The LLM summarizer gets the same facts and is told to trust git where it disagrees with the transcript. Git is only run when it's actually installed: on a Mac without the developer tools the section is skipped instead of triggering an install popup. A branch you aren't on keeps the snapshot from its last handoff.

## Claude Code integration

**Install Claude Code Hooks** adds three hooks to `.claude/settings.local.json`. When a folder has Claude Code chats but no hooks, CarryContext offers to install them; **Not now** asks again a week later, **Don't ask again** stops for that workspace.

- **PreCompact** (manual `/compact` and auto-compact) → refresh the handoff
- **SessionEnd** (exit, `/clear`, logout) → refresh the handoff
- **SessionStart** (`startup`, `clear` and `compact`) → print the current branch's handoff, so a new session starts with it and a compacted one gets it back right after the summary

The command also adds a **`/compact-all`** slash command (`.claude/commands/compact-all.md`). It has Claude write the handoff itself, which gives the best summary, and then copies it to every provider's location. A useful sequence is `/compact-all`, then `/compact` or `/clear`.

Hooks run `.carrycontext/hooks/claude-hook.sh`. That script runs `bin/carrycontext.js` with `node` if it's on your PATH, otherwise with the Node runtime bundled in VS Code. If neither is available, it leaves the hook payload in `.carrycontext/inbox/`, and the extension processes it the next time it runs.

## Saving without hooks

While VS Code is open, the extension checks every 30s for conversations in this folder with unsaved work. Once one has been idle for `carrycontext.autoUpdate.idleSeconds` (default 120), it's saved, each conversation on its own, so starting another conversation never leaves the last one unsaved. Claude Code's newest conversation is left to its hooks when they're installed; its earlier ones are saved this way. With an LLM summarizer, each save is one request; the default summary is free.

## Antigravity

CarryContext works with Antigravity, Google's VS Code-based IDE (the app and the editor), in four parts. The plugin and the dashboard are opt-in; reading chats is not.

- **Chats.** CarryContext reads Antigravity's chats from `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` into handoffs, **Compact All**, usage stats, the secret audit and the lineage graph (in yellow). It never reads the model's thinking or file contents. `antigravity` is in the default `carrycontext.sources` and `carrycontext.audit.sources`. The handoff reaches Antigravity's agent through `GEMINI.md` and `AGENTS.md`, as it does for Gemini CLI. A chat with no project open goes to a global store, `~/.carrycontext/global/`, instead of a repo. A forked chat is linked as "continues" through Antigravity's `rootConversationId`; the link is marked automatic and can be unlinked.
- **Plugin.** **Install Antigravity Plugin** (it asks first) or `carrycontext antigravity install [--node PATH]` writes `~/.gemini/config/plugins/carrycontext/`: `plugin.json`, `hooks.json`, `rules/AGENTS.md`, `skills/carrycontext/SKILL.md`, `mcp_config.json` and two scripts, `run-hook.sh` and `run-mcp.sh`. It holds its own copy of CarryContext's `bin/` and `src/` (no `node_modules`) and a `manifest.json` with the SHA-256 of every file. **Remove Antigravity Plugin** or `carrycontext antigravity remove` deletes only the files the manifest lists, inside that folder. `carrycontext antigravity status` shows whether every file still matches.
- **Hooks.** `SessionStart` loads the current branch's handoff (secrets redacted, at most 6,000 characters, then a pointer to `get_handoff`) and tells the agent which `project` name to pass to the MCP tools. `Stop`, only when the agent is idle, writes a small payload to `.carrycontext/inbox/antigravity/`, and a detached worker updates the handoff under a lock. The extension processes any payload left over. Only listed fields are kept; the user's message is never stored. The CLI form is `carrycontext hook antigravity SessionStart|Stop`.
- **Dashboard.** `carrycontext mcp --antigravity` (the plugin's `mcp_config.json` starts it) is one MCP server for all of Antigravity. Its tool `open_carrycontext` opens a dashboard (MCP Apps) in Antigravity's left sidebar or right pane:

| Tab | What it does |
|---|---|
| **Handoffs** | The handoff, branches, sessions and versions; **Compact Now**, **Sync Targets**, **Copy Resume Prompt** |
| **Search & Ask** | Search every chat and handoff, and ask a question about them. Ask uses only local models (Ollama, Apple on-device) unless you tick "Use API keys from the environment"; it can't use VS Code's language models |
| **Lineage** | The same page as VS Code's, plus a "Place or link this chat" panel: link, unlink, confirm a guess, dismiss, keep as new thread, add a web chat |
| **Decisions & tools** | The decision log with its integrity badge, a PR description, the secret audit (masked values), and storage use with a clean up. Clean up lists what it will remove first and runs only that exact plan |

The dashboard is one self-contained page with no network access (a strict content security policy) and no SDK. Its tools are app-only (`app_*`) and do only what the panel can do; other projects are named, never shown by path.

**Keeping the plugin as installed.** The plugin runs the Node.js it was installed with. `--node PATH` pins one (use a stable link such as `/opt/homebrew/bin/node`, so a Node upgrade doesn't break it); otherwise it pins the Node that ran the install. Hooks never look Node up on `PATH`. If the pinned Node is gone, a hook replies `{}` and never blocks a chat. When VS Code starts, the extension checks the manifest, restores any file that changed and warns which one, and it reinstalls the plugin after an extension update. A prototype plugin that was already there is backed up to `~/.carrycontext/backups/antigravity-plugin-<time>/` first. A plugin that isn't CarryContext's is never overwritten.

**Resume and Switch To Provider.** For an Antigravity chat, the resume prompt is copied to the clipboard and Antigravity is opened on the folder (`open -a Antigravity <folder>`, macOS only; elsewhere the prompt is only copied). Paste it into a new chat.

**Limits.**

- The dashboard and the hooks were tested by running their scripts, not inside Antigravity's own window.
- Whether Antigravity hides app-only tools from its model isn't confirmed. They only do what the panel can do.
- Resume can't reopen an exact chat: Antigravity has no link for it.
- The plugin (hooks and dashboard) installs on macOS and Linux only. Its hooks are shell scripts, and Antigravity on Windows hasn't been checked; on Windows the install says so and changes nothing. Reading Antigravity chats into handoffs works on Windows too.

## Summarizers

| `carrycontext.summarizer.provider` | Notes |
|---|---|
| `none` (default) | Free and offline. Pulls the goal, latest state, recent requests, files touched, commands run, and todos from the transcript. When Claude Code has compacted the chat, the goal, state, pending tasks, next step and gotchas come from Claude's own summary instead, at no extra cost. Keeps the decisions and gotchas from an earlier LLM-written handoff instead of discarding them |
| `anthropic`, `openai`, `gemini` | API keys entered with **Set API Key** go into VS Code secret storage. Hooks run outside VS Code, so they read `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY` from your environment |

The summarizer is chosen in your **user** settings (Select Summarizer saves it there); workspace settings for it are ignored on purpose, see [SECURITY.md](SECURITY.md). Without VS Code, set it in `~/Library/Application Support/carrycontext/config.json` (macOS) or `~/.config/carrycontext/config.json` (Linux), for example `{"summarizer": {"provider": "ollama", "model": "llama3.1"}}`.
| `ollama` | Local model, no key |
| `apple` | **Apple's on-device model (Apple Intelligence).** Free and private: it runs on your Mac inside a macOS sandbox with no network, no file writes and no access to your home folder. Needs an Apple-silicon Mac with macOS 26, Apple Intelligence turned on, and the Xcode Command Line Tools for a one-time 5-second build. Small context (4,096 tokens), so it's best for short sessions; long ones are condensed |
| `openai-compatible` | OpenRouter, Groq, Mistral, DeepSeek, LM Studio… Set `summarizer.baseUrl` and `OPENAI_COMPATIBLE_API_KEY` |

LLM summaries update the previous handoff rather than rewriting it from scratch. If the LLM call fails, the heuristic summary is used and the failure is noted in the handoff.

### Apple on-device model

Choose **Apple on-device** in **Select Summarizer**. CarryContext first checks that the model is ready: the first check builds a small helper from the Swift source shipped with the extension (about 5 seconds, once per version). If something's missing, it tells you the fix, such as turning on Apple Intelligence or running `xcode-select --install`, and keeps your current summarizer.

The helper runs inside a macOS sandbox with no network, no file writes and no reads in your home folder, and with an empty environment, so API keys in your shell never reach it. If the sandbox can't be applied, CarryContext refuses to run it. Prompts are redacted first and passed through stdin, not the command line. Details: [SECURITY.md](SECURITY.md).

`carrycontext doctor` shows whether the model, and every other summarizer, is usable right now.

## CLI

```sh
node bin/carrycontext.js compact-all --cwd /path/to/project
node bin/carrycontext.js sync          # copy .carrycontext/handoff.md to all targets
node bin/carrycontext.js show
node bin/carrycontext.js activate     # make the checked-out branch's handoff active
node bin/carrycontext.js doctor       # which summarizers are usable; never prints key values
node bin/carrycontext.js usage        # tokens, models, time and estimated cost (--csv for CSV)
node bin/carrycontext.js prompt codex  # print a resume prompt for codex
node bin/carrycontext.js decisions --verify   # the decision log; exits 1 if it was changed
node bin/carrycontext.js pr-body [--git-note] # "why these changes" for a pull request
node bin/carrycontext.js audit [--all] [--json]  # secrets in assistant logs; exits 1 if found
node bin/carrycontext.js mcp setup claude     # connect an assistant to the MCP server (also: remove, status)
node bin/carrycontext.js mcp --antigravity    # the Antigravity plugin's server, with the dashboard
node bin/carrycontext.js antigravity install [--node PATH]  # the Antigravity plugin (also: remove, status)
node bin/carrycontext.js hook antigravity Stop  # what the plugin's hooks run (also: SessionStart)
```

## Extending

**New assistant.** Write an adapter (shape in [src/providers/types.js](src/providers/types.js)) and register it in [src/providers/index.js](src/providers/index.js):

```js
registerProvider({
  id: 'aider',
  label: 'Aider',
  listSessions: async (cwd, { limit = Infinity } = {}) => [/* { provider, id, path, updatedAt } newest first, at most limit */],
  readSession: async (ref) => [/* { role, text, tools, ts, provider } */],
  target: {
    handoffFile: (cwd) => path.join(cwd, '.aider', 'handoff.md'),
    instructionsFile: (cwd) => path.join(cwd, 'CONVENTIONS.md'), // optional pointer block
  },
  launch: { terminal: (prompt, quote) => `aider --message ${quote(prompt)}` },
});
```

Leave out `listSessions`/`readSession` for a target-only provider (like Copilot and Cursor): context can be handed to it, but its sessions can't be read.

**New summarizer LLM.** Call `registerLlm(id, { label, defaultModel, envKey, needsKey, complete })` in [src/llm/index.js](src/llm/index.js).

**New MCP tool.** Add a module in [src/mcp/tools/](src/mcp/tools/), require it from `index.js`, and add its switch under `carrycontext.mcp.tools` in `package.json`. The server checks arguments against `properties`, adds `project` when other projects are allowed (`crossProject: true`), and sanitizes and caps whatever `run` returns:

```js
registerTool({
  name: 'list_gotchas',
  title: 'List gotchas',
  description: "The branch's Gotchas section.",
  properties: { branch: { type: 'string', description: 'Git branch name.', maxLength: 250 } },
  crossProject: true,
  run: ({ project }, { branch }) => parseSections(readText(branchPaths(project.cwd, branch).handoff) || '').Gotchas || 'None recorded.',
});
```

**New assistant for the MCP server.** Call `registerClient({ id, label, file, serversKey, entry })` in [src/mcp/clients.js](src/mcp/clients.js), or give `snippet` instead of `file` when its config is shared by every project. **Secret audit** of a new assistant's logs: give its provider adapter `auditFiles(cwd, { all })`.

## Security and privacy

- **Secrets are redacted** before anything is written or sent to a summarizer: API keys (Anthropic, OpenAI, GitHub, AWS, Google, Slack, Stripe), private keys, JWTs, passwords and URL credentials become `[REDACTED:<kind>]`. Add your own formats with `carrycontext.redact.extraPatterns`.
- **No personal paths:** handoffs use `./` and `~` instead of absolute paths, and `<user>` instead of your username.
- **Local by default:** nothing leaves your machine unless you pick an LLM summarizer, and then only the redacted transcript goes to that provider.
- **API keys** live in VS Code's secret storage (or your environment for the CLI), never in project files.
- **Repos can't redirect your data:** the summarizer, its URL and redaction are user-only settings, so a cloned repo's `.vscode/settings.json` or `.carrycontext/config.json` can't send your conversation or API key elsewhere. Summaries go over https only (http only to localhost).
- **The decision log shows tampering:** it is append-only and hash-chained, so a decision changed afterwards is flagged.
- **The MCP server is local and read-only:** stdio only, no network, one project unless you allow others by name, every tool switchable, results redacted again.
- **Zero npm at runtime:** CarryContext ships no dependencies, no `node_modules` and no `npx`, and runs no code it finds at run time. `test/no-npm-runtime.test.js` fails the build on a dependency, a `require` that isn't relative, `npm` or `npx` run by shipped code (only **Run checks**, behind its confirmation) or a remote script in shipped HTML.
- **The Antigravity plugin is pinned and checked:** it is built from CarryContext's own files, runs one Node.js chosen at install (no `PATH` lookup), and has a SHA-256 manifest. The extension restores any file that changed and says which. The dashboard has no network access.
- **The secret audit only reads:** it reports masked values with file and line, and never changes or sends a file.
- **Usage stats stay local:** read from the logs on your computer and priced from a built-in table, with no network call. Question text in the report is redacted like a handoff, and the cache stores no paths.

Details, and how to report a vulnerability privately: [SECURITY.md](SECURITY.md).

## Development

No dependencies; Node 22+ and git are all you need.

```sh
npm test               # the full suite, about a minute
npm run test:coverage  # with the coverage minimums CI enforces
npm run check          # syntax and manifest checks
```

The tests run in a sandbox with a temporary `HOME`, so they never touch your real assistant data. Providers, LLM clients and secret patterns have **contract tests**: register a new one and the shared tests check it automatically. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to extend CarryContext, and [CHANGELOG.md](CHANGELOG.md) for what changed.

## Layout

```
bin/carrycontext.js        CLI, also the entry point for Claude Code hooks
src/extension.js           VS Code commands, status bar, idle polling
src/sidebar.js             the panel
src/core/handoff.js        gather sessions → summarize → write per branch and mirror (no vscode import)
src/core/catalog.js        saved handoffs by branch and session, the index cache, search
src/core/usage.js          usage stats from local logs: tokens, active time, estimated cost (no network)
src/core/git.js            current branch from .git/HEAD; Repository state section from git
src/core/summarize.js      heuristic + LLM summaries, transcript condensing
src/core/claudeHooks.js    hook script, settings.local.json merge, /compact-all, inbox
src/core/decisions.js      append-only, hash-chained decision log per branch; verify, search
src/core/prnote.js         "why these changes" for pull requests; git notes
src/core/graph/*.js        the lineage graph: tags, records, store, layout, import (no vscode import)
src/core/resume.js         what resuming a session runs, and when it can't
src/core/chat/*.js         the CarryContext chat: retrieval, prompt, model choice, citations
src/core/tasks/*.js        task plans, results, the collected report; src/core/advisor.js picks model and effort
src/core/placement/*.js    where a new chat belongs: detection, scoring, recording
src/core/storage.js        the storage tiers: compress, delete, archive, size limit
src/features/*.js          the VS Code side of lineage, resume, chat, tasks, placement and storage
src/core/launcher.js       shell code that finds Node for scripts assistants run (hooks, MCP)
src/mcp/protocol.js        JSON-RPC over stdio (MCP transport)
src/mcp/server.js          MCP handlers: settings per call, allowlist, argument checks, sanitized results
src/mcp/registry.js        MCP tool registry and argument checking
src/mcp/projects.js        which projects a server may read (its own + carrycontext.mcp.allowedProjects)
src/mcp/tools/*.js         the MCP tools
src/mcp/ui/                the Antigravity dashboard: one HTML page and its views
src/mcp/clients.js         connecting assistants: config files, launcher, Codex snippet
src/security/audit.js      secret audit of assistant logs and CarryContext files (read-only)
src/core/antigravity*.js    the Antigravity plugin, its hooks and the global store
src/providers/*.js         transcript readers and handoff targets per assistant
src/llm/index.js           Anthropic, OpenAI, Gemini, Ollama, OpenAI-compatible clients
src/core/sanitize.js       cleaning pipeline for everything written or sent (secrets, paths)
src/security/secrets.js    secret patterns (registry)
test/                      node:test suites; test/helpers/ has the sandbox, session writers, mock LLM, VS Code stand-in
.github/                   CI, CodeQL, Dependabot, issue and PR templates
```

## Caveats

- Codex, Gemini and Antigravity transcript formats aren't documented and change between versions. Their readers are best-effort and tested against synthetic sessions in their known formats. Claude Code's reader was also tested against real transcripts.
- The panel (`src/sidebar.js`) is tested against a stand-in for the VS Code API. The rest of the VS Code glue (`src/extension.js`) isn't covered by automated tests yet; everything it calls is.
- `.carrycontext/.gitignore` excludes `handoff.md`, `handoffs/`, the inbox, state, usage and logs. In a git repo, the provider copies (`.claude/handoff.md`, `.codex/handoff.md`, ...) are added to `.git/info/exclude`, git's local ignore list, which is never committed and leaves your `.gitignore` alone. A copy you committed before stays tracked until you run `git rm --cached` on it. The Copilot target also writes the handoff into `.github/copilot-instructions.md`, which is your file and not ignored. Handoffs can contain anything from your conversations, so check that file before committing.

## Author

**Mayur Sonawane** ([@SonawaneMayur](https://github.com/SonawaneMayur)) created and maintains CarryContext. Issues and pull requests are welcome at [github.com/SonawaneMayur/carrycontext](https://github.com/SonawaneMayur/carrycontext/issues).

## Citation

If you use CarryContext in research, a write-up, or a derived project, please credit it. The repository includes [CITATION.cff](CITATION.cff), so GitHub's **"Cite this repository"** button gives APA and BibTeX formats.

```bibtex
@software{sonawane_carrycontext_2026,
  author  = {Sonawane, Mayur},
  title   = {CarryContext: AI Session Handoffs},
  year    = {2026},
  version = {0.15.0},
  url     = {https://github.com/SonawaneMayur/carrycontext},
  license = {MIT}
}
```

## License

[MIT](LICENSE) © 2026 Mayur Sonawane
