---
audience: "contributors and reviewers"
owner: "Mayur Sonawane"
status: current
last_reviewed: 2026-12-15
describes: "CarryContext 0.15.0"
---

# CarryContext architecture overview

How CarryContext is built and why. It follows the [arc42](https://arc42.org) section order, trimmed, with [C4](https://c4model.com) diagrams at three zoom levels. The reasons behind the main choices are in the [decision records](adr/README.md); words are in the [glossary](../glossary.md).

## Goals and constraints

**Quality goals, in priority order**

1. **Trustworthy:** a handoff never leaks a secret and never presents an unchecked claim as fact.
2. **Never in the way:** a failure in CarryContext never blocks or slows an assistant.
3. **Portable:** one handoff, readable by any assistant and any person.
4. **Easy to extend:** a new assistant or summarizer is one module.

**Constraints**

| Constraint | Source |
|---|---|
| No runtime dependencies: Node's standard library only | [ADR 0001](adr/0001-zero-runtime-dependencies.md) |
| No CarryContext service; data stays on the machine | [ADR 0002](adr/0002-local-first.md) |
| Inputs are each assistant's own log format, which can change without notice | [ADR 0005](adr/0005-normalized-sessions-behind-provider-adapters.md) |
| VS Code 1.85+, Node.js 22+ for the CLI and hooks | `package.json` |

## Context (C4 level 1)

```mermaid
flowchart LR
  Dev(["Developer"])
  subgraph Assistants
    CL[Claude Code]
    CX[Codex CLI]
    GM[Gemini CLI]
    AG[Antigravity]
    CP[Copilot]
    CU[Cursor]
  end
  CC["<b>CarryContext</b><br/>reads sessions, writes handoffs"]
  Git[(git repository)]
  LLM["AI summarizer<br/>(optional, user's choice)"]

  Dev --> Assistants
  Dev --> CC
  Assistants -- "session logs on disk" --> CC
  CC -- "handoff in each assistant's startup files" --> Assistants
  CC -- "reads branch, commits, changes" --> Git
  CC -. "redacted text, only if configured" .-> LLM
```

CarryContext reads sessions from Claude Code, Codex, Gemini CLI and Antigravity, and writes to all six assistants. Copilot and Cursor keep no logs it can read, so they only receive.

## Containers (C4 level 2)

```mermaid
flowchart TB
  subgraph Machine["Developer's machine"]
    E1["<b>VS Code extension</b><br/>src/extension.js<br/>UI, timers, branch watch"]
    E2["<b>CLI</b><br/>bin/carrycontext.js<br/>run by hooks; works without VS Code"]
    E3["<b>MCP server</b><br/>src/mcp/<br/>JSON-RPC over stdio"]
    H["<b>Hooks</b><br/>Claude Code hook script,<br/>Antigravity plugin"]
    Core["<b>Core library</b><br/>src/core/, src/providers/, src/llm/, src/security/"]
    S[("<b>Project store</b><br/>.carrycontext/")]
    T[("<b>Assistant files</b><br/>.claude .codex .gemini .github .cursor,<br/>AGENTS.md, GEMINI.md")]
    B[("<b>User store</b><br/>~/.carrycontext/<br/>backups, global")]
    L[("<b>Assistant logs</b><br/>~/.claude, ~/.codex, ~/.gemini")]
  end
  H --> E2
  E1 --> Core
  E2 --> Core
  E3 --> Core
  L --> Core
  Core --> S
  Core --> T
  Core --> B
```

| Container | Runs when | Notes |
|---|---|---|
| **VS Code extension** | The editor is open | Commands, panel, search, lineage view, `@carrycontext` chat; saves idle conversations; watches `.git/HEAD` for branch switches. Webviews are locked down with a Content Security Policy. |
| **CLI** | A hook fires, or from a terminal | Same core as the extension. If no Node runtime is found, the hook leaves its payload in `.carrycontext/inbox/` for the extension. |
| **MCP server** | An assistant connected to it starts | Tools such as `get_handoff`, `search_handoffs`, `search_decisions`, `get_lineage`, `suggest_placement`, `link_session`. |
| **Hooks** | Claude Code: PreCompact, SessionEnd, SessionStart. Antigravity: SessionStart, Stop. | Installed by the user. The Antigravity plugin is a pinned copy of `bin/` and `src/` with a SHA-256 manifest checked on every start. |

## Components (C4 level 3)

| Component | Where | Responsibility |
|---|---|---|
| **Handoff pipeline** | `src/core/handoff.js` | Gather sessions, split by branch, build, save and distribute handoffs; activate branches; start stories. |
| **Summarizer** | `src/core/summarize.js`, `src/llm/` | AI summary, or rules plus the assistant's own compaction summary; the append-only decision merge. |
| **Verification** | `src/core/claims.js`, `src/core/git.js` | Check session claims against git and recorded results. `git.js` reads the branch from `.git/HEAD` directly and runs the `git` command, with timeouts, for the rest. |
| **Decision log** | `src/core/decisions.js` | One JSON line per decision, per branch, each carrying the SHA-256 of the one before so later edits are detectable. |
| **Sanitizer** | `src/core/sanitize.js`, `src/security/secrets.js` | Redact secrets, then shorten paths, on everything written or sent. |
| **Provider adapters** | `src/providers/` | Read each assistant's sessions, usage and audit files; where to write its handoff; how to launch and resume it. |
| **Hook integrations** | `src/core/claudeHooks.js`, `src/core/antigravityHooks.js`, `src/core/antigravityPlugin.js` | Install hooks and the plugin; handle their events. |
| **Lineage** | `src/core/graph/`, `src/core/placement/`, `src/core/resume.js` | Tags, the append-only graph, where a new chat belongs, reopening the original chat. Its contract (record format, storage engine, API) is the [lineage spec](../LINEAGE.md). |
| **Tasks** | `src/core/tasks/`, `src/core/advisor.js` | Plans, task folders, collecting results, model and effort advice by rules. |
| **Insight** | `src/core/usage.js`, `src/core/search.js`, `src/core/catalog.js`, `src/core/chat/`, `src/core/prnote.js` | Usage and cost, search, the panel's catalog, chat answers with citations, PR notes. |
| **Housekeeping** | `src/core/storage.js`, `src/core/pack.js`, `src/core/backup.js`, `src/core/bundle.js` | Compress and expire versions, archive finished branches, daily backups. |
| **UI** | `src/sidebar.js`, `src/searchView.js`, `src/lineageView.js`, `src/features/` | The panel, search box, lineage view and feature commands. |

## Runtime: the handoff pipeline

`updateHandoff()` in `src/core/handoff.js` is where every trigger ends.

```mermaid
flowchart TD
  T["Trigger<br/>hook · idle · branch switch · command"] --> R["1. Read sessions<br/>adapter.readSession() → normalized Messages"]
  R --> S["2. Merge in time order"]
  S --> B["3. Group messages by git branch<br/>(per message)"]
  B --> L["4. Record lineage"]
  L --> P["For each branch"]
  P --> V["5. Check claims against git"]
  V --> M["6. Summarize<br/>AI, or rules + compaction summary"]
  M --> D["7. Merge decisions (append-only)"]
  D --> X["8. Render and sanitize"]
  X --> W["9. Save branch handoff + named version"]
  W --> Y["10. Activate current branch; sync every assistant's copy"]
  Y --> Z["11. Tidy storage (at most hourly)"]
```

- **The normalized `Message`** (`src/providers/types.js`) is the only shape the core sees ([ADR 0005](adr/0005-normalized-sessions-behind-provider-adapters.md)).
- **Branches come from the messages,** so a session that spanned a switch is split between the branches it touched ([ADR 0003](adr/0003-one-handoff-per-branch.md)).
- **Lineage is optional to a save.** If recording fails, the handoff is still written without its tag lines.
- **The previous handoff feeds the next one.** Sections a transcript scan can't rebuild (decisions, gotchas) are carried over.

### Triggers

| Trigger | Source | Notes |
|---|---|---|
| `PreCompact`, `SessionEnd` | Claude Code hook → CLI | 30 s timeout; falls back to the inbox. |
| `SessionStart` (startup, clear, compact) | Claude Code hook → CLI | Activates the checked-out branch, then prints its handoff into the session. 10 s timeout. |
| `SessionStart`, `Stop` | Antigravity plugin → CLI | Stop writes a small payload; a detached worker updates under a lock. |
| Idle | Extension timer | Saves conversations with unsaved work after `autoUpdate.idleSeconds`. |
| Branch switch | Extension watches `.git/HEAD` every 2 s | Saves unsaved work to the branch it happened on, then swaps the active handoff. |
| Commands | Compact All, Create Handoff From a Specific Session…, `/compact-all`, MCP `app_compact_now` | Started by the user. |

## Deployment

| Artifact | Built from | Installed to |
|---|---|---|
| `.vsix` extension | The repo, packaged with `vsce`; `docs/`, tests and assistants' local folders are left out | VS Code Marketplace, Open VSX, or a release file with `SHA256SUMS.txt` |
| Claude Code hooks | Generated by **Install Claude Code Hooks** | `.carrycontext/hooks/` and the project's Claude Code settings; rewritten each time the extension starts |
| Antigravity plugin | A pinned copy of `bin/` and `src/` (no `node_modules`) | `~/.gemini/config/plugins/carrycontext/`, with `manifest.json` |
| MCP server | `bin/carrycontext.js` | Registered per assistant by **Connect Assistants to the MCP Server…** |

## Data

```text
.carrycontext/
├── handoff.md                   active handoff (checked-out branch); every assistant's copy is made from it
├── branches/<branch>/           each branch's handoff.md and decisions.jsonl (append-only)
├── handoffs/<branch>/           a named copy per session; older versions .md.gz, then expired
│   ├── index.json               cache for the panel and search, rebuilt when missing
│   └── _archive/                finished branches, one .jsonl.gz each
├── graph/                       lineage: append-only graph.jsonl plus compressed segments
├── tasks/<plan>/                plan.json, README.md, T*/brief.md, result.md, report.md
├── usage.json                   per-session usage ledger (no paths)
├── state.json                   processed transcripts (hashed paths), last update
├── inbox/, requests/            work left by hooks for the extension
├── hooks/                       generated hook scripts
└── storage.json                 when cleanup last ran
~/.carrycontext/
├── backups/<project>-<id>/      daily .tar.gz backups
└── global/                      chats with no project folder
```

`.carrycontext/` is git-ignored by default: a handoff can contain anything said in a chat. In a story folder (git worktree), the active handoff, state, inbox and hooks belong to that folder; branches, versions, graph, tasks and usage live in the main folder's store, shared by every story folder.

Storage is bounded: about 35 MB plus under 10 MB of graph for ~5,000 sessions a year. Each session's latest handoff, the graph, the decision logs and the usage ledger are never deleted.

## Crosscutting concerns

| Concern | Approach |
|---|---|
| **Secrets** | `sanitize()` runs on everything written or sent: secrets first (so a key inside a path is caught), then paths. Patterns are a registry. The secret audit scans assistant logs read-only. |
| **Failure** | Claude Code hooks time out and fall back to the inbox; Antigravity hooks reply `{}` when they can't run. Lineage failures don't stop a save. A process that crashes while writing the graph leaves a lock that delays the next write by up to 30 seconds, then the write goes on. |
| **Concurrency** | Antigravity's worker and storage cleanup run under locks; cleanup never runs alongside another. |
| **Privacy** | `state.json` keeps hashed transcript paths; the usage report names the machine by model and chip, never by hostname; the backup folder is a user-level setting. |

## Extension points

| To add | Do this |
|---|---|
| A new assistant | Write a `ProviderAdapter` (`src/providers/types.js`): `listSessions` and `readSession` to read it, `target` to write to it, and optionally `readUsage`, `auditFiles`, `launch`, `resume`. Register it in `src/providers/index.js`. A write-only assistant needs only `target`. |
| An AI summarizer | `registerLlm(id, { defaultModel, envKey, complete })` in `src/llm/index.js`. |
| A cleaning step | `registerSanitizer(id, fn)` in `src/core/sanitize.js`. |
| A secret pattern | `registerSecretPattern()` in `src/security/secrets.js`. |
| An MCP tool | A module in `src/mcp/tools/` that calls `registerTool()`. |

## Decisions

| ADR | Decision |
|---|---|
| [0001](adr/0001-zero-runtime-dependencies.md) | Zero runtime dependencies |
| [0002](adr/0002-local-first.md) | Local-first: read assistants' own logs, no CarryContext service |
| [0003](adr/0003-one-handoff-per-branch.md) | One handoff per git branch |
| [0004](adr/0004-append-only-decisions-and-lineage.md) | Append-only decision log and lineage graph |
| [0005](adr/0005-normalized-sessions-behind-provider-adapters.md) | One normalized session format behind provider adapters |

Plans for larger features, before and while they are built, are [design documents](design/README.md).

## Quality and tests

| Check | Command | What it guards |
|---|---|---|
| Unit tests | `npm test` | Behavior of every module, contract tests for providers, LLM clients and secret patterns, and these documents. |
| VS Code integration tests | CI | The extension in a real VS Code. |
| Handoff evals | `npm run eval` | Goal, next steps, decisions, files, no secrets, size; a regression fails the run. |
| Placement evals | `npm run eval:placement` | Where new chats are linked in the lineage. |
| CodeQL | CI | Static security analysis. |

## Risks and technical debt

| Item | Impact | Plan |
|---|---|---|
| Built-in summarizer keeps stale goals and placeholder next steps | Weak handoffs for users without an AI summarizer | Fix drafted, with eval cases that cover it |
| Assistants change their log formats | An adapter stops reading sessions | Contract tests per adapter; one module to fix |
| `src/extension.js` (~1,000 lines) and `src/core/handoff.js` (~930 lines) are large | Harder to change safely | Move features out into `src/features/` as they are touched |
| Windows isn't supported yet | Limits adoption | On the roadmap |
