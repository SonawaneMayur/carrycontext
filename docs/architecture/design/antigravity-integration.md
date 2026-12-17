# Implementation Plan: Unified, Multi-IDE CarryContext Architecture

> **Design history.** This is the original plan for the Antigravity integration, kept for reference. It is not a description of how the code works today. What shipped in 0.14.0 differs in three ways:
>
> - **No shared runtime in `~/.carrycontext/runtime/`.** The plugin carries its own pinned copy of CarryContext's `bin/` and `src/`, checked against a SHA-256 manifest, with no npm packages at runtime.
> - **No `ConversationService` lookup.** That private API needs a CSRF token and can change without notice. Forked chats are linked through the `rootConversationId` that Antigravity's hooks send.
> - **No separate `adapters/` registry.** Antigravity is a provider in `src/providers/`, next to Claude, Codex and Gemini.
>
> For what was actually built, see the 0.14.0 entry in [CHANGELOG.md](../../../CHANGELOG.md) and the Antigravity section of the [README](../../../README.md).

## Goal
Build a global, uninterruptable, **IDE-agnostic** CarryContext system anchored at `~/.gemini/config/plugins/carrycontext/` so that **Antigravity App (`v2.40.0`)**, **VS Code** (`sonawanemayur.carrycontext-0.13.0`), and **any future IDE or coding agent** (e.g., Cursor, Zed, JetBrains/ACP, Windsurf) share the exact same `.carrycontext/` data store, lifecycle behavior, MCP toolset, and UI/UX—covering both repository workspaces and top-level (no-workspace) sessions.

---

## Architecture Overview

The system is split into four strictly decoupled layers so adding a new IDE in the future requires **only one isolated adapter file (plus an optional thin host shim)** without modifying core storage, summarization, MCP, or UI code:

```mermaid
flowchart TB
  subgraph HOSTS["IDE / Agent Surfaces (Thin Host Shims)"]
    AGY["Antigravity Plugin (hooks.json + global/aux_pane)"]
    VSC["VS Code Extension (Sidebar + Commands)"]
    FUT["Future IDE / ACP / CLI Hook (Zed, Cursor, JetBrains...)"]
  end

  subgraph ADAPTERS["Layer 1: Pluggable IDE Adapters (1 file per IDE)"]
    A1["adapters/antigravity.js"]
    A2["adapters/claude.js / codex.js / gemini.js"]
    A3["adapters/<new-ide>.js + Contract Test"]
  end

  subgraph CORE["Layer 2: Pure Node Core & Ingestion Queue (Zero IDE Imports)"]
    ING["Canonical SessionEvent Pipeline + Lockfile Worker"]
    CC["CarryContext Core (handoff, catalog, decisions, graph, sanitize)"]
  end

  subgraph PROTO["Layer 3: Universal Protocol & UI"]
    MCP["Stdio MCP Server + MCP App (ui://carrycontext/app.html)"]
  end

  subgraph STORE["Layer 4: Versioned Shared Store"]
    REPO["<project>/.carrycontext/ + GEMINI.md / AGENTS.md"]
    GLOB["~/.carrycontext/global/ (non-workspace chats)"]
  end

  AGY & VSC & FUT -->|"Emit SessionEvent / Open UI"| ADAPTERS
  ADAPTERS -->|"Normalized Message[] & SessionRef"| ING
  ING --> CC
  CC <--> REPO & GLOB
  MCP <--> CC
  AGY & FUT <-->|"MCP + MCP Apps (ui://)"| MCP
  VSC <-->|"Direct Core + Shared Store"| CC
```

---

## Core Design Principles (Robust, Scalable & Maintainable)

1. **Adapter-per-IDE Isolation + Contract Tests**
   * Every IDE or assistant lives in a single self-contained file under `adapters/<ide>.js` implementing one normalized interface (`discoverSessions`, `readSession`, `readUsage`, `mapHookEvent`, `syncTarget`, `resumeSession`, `auditFiles`).
   * A shared `node --test` **adapter contract test suite** automatically validates every registered adapter against sanitized fixtures (matching CarryContext's existing `CONTRIBUTING.md` pattern). Supporting a new IDE later means adding `adapters/<new-ide>.js` + one fixture file—zero edits to core, hooks, MCP, or UI.
2. **Protocol-First UI & Tooling (MCP + SEP-1865 MCP Apps)**
   * All project queries, search, Q&A, lineage, decision logs, audits, and storage actions live behind the **MCP server**, never coupled to Antigravity-only or VS Code-only APIs.
   * The interactive UI (`ui/app.html`) uses the standard `@modelcontextprotocol/ext-apps` SDK and communicates exclusively through `app_*` MCP tools, so any current or future host supporting MCP / MCP Apps gets the identical experience automatically.
3. **Canonical Event Ingestion Queue (Uninterruptable & Concurrency-Safe)**
   * Whether triggered by an Antigravity `Stop` hook, a Claude Code hook, a file watcher, or a future IDE's ACP event, every trigger normalizes into one `SessionEvent` (`{ sourceIde, sessionId, cwd, branch, trigger, transcriptPath }`) pushed into a lock-protected, debounced, detached worker queue.
   * **`SessionStart` (fast path, < 100 ms):** Reads `.git/HEAD` and injects the branch handoff + verified decisions summary + `cc-xxxxxx` tag.
   * **`Stop` / background sync (non-blocking path):** Enqueues the event and spawns a detached background Node worker (`stdio: 'ignore'`, `.unref()`) with `withLock` coalescing so concurrent sessions across multiple IDEs never corrupt `.carrycontext/` or stall any chat turn.
4. **Shared Versioned Store & Safe Runtime Resolution**
   * Every repo uses CarryContext's native `.carrycontext/` layout (`handoff.md`, `branches/<slug>/handoff.md`, `handoffs/`, `decisions.jsonl`, `graph/graph.jsonl`, `tasks/`) plus standard cross-IDE target files (`GEMINI.md`, `AGENTS.md`, `.claude/handoff.md`, `.codex/handoff.md`, `.cursor/rules/handoff.mdc`).
   * Non-workspace chats write to `~/.carrycontext/global/` using the exact same schema, registered in `carrycontext.mcp.allowedProjects`.
   * Shared core logic lives in one place (`~/.carrycontext/runtime/`, resolving CarryContext core from the newest installed `sonawanemayur.carrycontext-*` with a pinned vendor fallback) so there is zero duplicated logic to maintain across IDEs.
5. **Secret Sanitization & Integrity**
   * All transcripts, tool calls, and MCP responses pass through CarryContext's `sanitize()` and `redactSecrets()` before hitting disk or returning to a model/UI.
   * Decision writes append to `decisions.jsonl` using CarryContext's SHA-256 hash chain so integrity verification (`carrycontext decisions --verify`) holds across every IDE.

---

## Component Breakdown

### Phase 1: Global Antigravity Plugin Scaffold (`~/.gemini/config/plugins/carrycontext/`)

Create the plugin directory with:
* `plugin.json` — Plugin metadata (`name: "carrycontext"`, `displayName: "CarryContext"`, `suggestedPrompts` for quick handoff, search, lineage, and task planning).
* `rules/AGENTS.md` — Concise always-on instructions telling Antigravity agents to respect injected `cc-xxxxxx` tags, consult `get_handoff` / `search_decisions` before altering prior architecture, and emit structured decision markers when choices are made.
* `skills/carrycontext/SKILL.md` — Interactive `/carrycontext` workflows matching VS Code's `@carrycontext` commands (`/ask`, `/lineage`, `/plan`, `/collect`, `/place`).

### Phase 2: Shared Adapter Registry & Antigravity Adapter (`adapters/registry.js` + `adapters/antigravity.js`)

Build a pure-Node (`>=22`, zero IDE imports) adapter registry modeled on CarryContext's `ProviderAdapter` contract ([types.js](../../../src/providers/types.js)), so Antigravity and every future IDE plug in uniformly:
* **Adapter Registry (`adapters/registry.js`):** Auto-registers built-in CarryContext providers (`claude`, `codex`, `gemini`, `copilot`, `cursor`) alongside custom adapters (`antigravity`, and future adapters like `zed`, `jetbrains`, `windsurf`) via `registerAdapter()`.
* **Antigravity Adapter (`adapters/antigravity.js`):**
  * **Transcript parser:** Reads `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC` steps, `tool_calls`, `created_at`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`).
  * **Metadata enrichment via `ConversationService`:** When `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are available, fetches `GetConversation` / `ListConversations` for user titles, tags, `parentConversationId` (forked conversations automatically map to `continues` lineage edges!), and project bindings.
  * **Handoff & target sync:** Calls CarryContext's `updateHandoff()` and `syncTargets()` so `GEMINI.md`, `AGENTS.md`, `.claude/handoff.md`, `.codex/handoff.md`, and `.cursor/rules/handoff.mdc` stay updated alongside `.carrycontext/`.
  * **Resuming Antigravity sessions:** Implements `resume` via `antigravity://` or `ConversationService` (`CreateConversation` / deep-link or resume prompt fallback).
* **Adding another IDE in the future:** Drop in `adapters/<ide>.js` + one fixture in `test/adapters.test.js`, and every hook, MCP tool, search index, and UI view picks it up automatically.

### Phase 3: Uninterruptable Lifecycle Hooks & Ingestion Queue (`hooks.json` + `scripts/hook.js` + `ingest.js`)

* **`SessionStart` hook:**
  * Detects whether the session has a workspace (`workspacePaths[0]` / `cwd`) or is a top-level global chat.
  * Runs `activate` for the current git branch and injects `handoff.md` + recent verified `decisions.jsonl` entries via `injectSteps` (`systemMessage`).
  * Records the injected `cc-xxxxxx` tag so `detectParent()` automatically creates an `auto` lineage edge (`continues`) if the user continues that thread.
* **`Stop` hook → `ingest.js` worker:**
  * Reads `conversationId`, `transcriptPath`, `workspacePaths`, `cwd`, and `executionNum` from `stdin`.
  * Enqueues a canonical `SessionEvent` and spawns a detached Node worker to:
    1. Parse new turns since the last offset recorded in `.carrycontext/state.json`.
    2. Extract claims, files touched, commands run, decisions, and usage stats.
    3. Write the updated branch handoff, append new hash-chained decisions, update the lineage graph, and enforce storage compaction tiers (`compressAfterDays`, `maxMB`).
  * Never blocks Antigravity's response loop; writes logs to `.carrycontext/hook.log`.

### Phase 4: Unified MCP + MCP App Server (`mcp_config.json` + `mcp-server.js` + `ui/app.html`)

Extend/wrap CarryContext's stdio MCP server ([server.js](../../../src/mcp/server.js)) to support both **model tools** and **Antigravity MCP Apps (`ui://carrycontext/app.html`)**:
* **Top-level Entrypoints (`com.google.antigravity/ui`):**
  * `type: "global"`, `title: "CarryContext"` → Adds **CarryContext** directly to Antigravity's **left-hand top-level sidebar** (full-page view).
  * `type: "aux_pane"`, `title: "CarryContext"`, `hideFloatingComposer: true` → Adds **CarryContext** to the **right-hand side pane** (`+` menu & tab), mirroring VS Code's Activity Bar / side panel.
* **Single-File Bundled UI (`ui/app.html` using `@modelcontextprotocol/ext-apps`):**
  Themed automatically with `applyHostStyleVariables` / `applyDocumentTheme` and structured into the exact same workflows as VS Code CarryContext:
  1. **Project & Branch Switcher:** Switch between discovered repositories (from Antigravity projects + `allowedProjects`) and `~/.carrycontext/global/`, plus a **"Current Branch Only"** toggle.
  2. **Handoffs & Sessions Tree:** View current branch handoff, saved sessions grouped by branch (with older branches collapsed), version history (`v1..vN`, including `.md.gz` and archived branches), **Compact Now**, **Sync Targets**, and **Copy Resume Prompt**.
  3. **Search & Ask:** Instant search across handoffs/sessions + AI Q&A citing `cc-xxxxxx` tags and files (mirroring `src/searchView.js`).
  4. **Lineage Graph:** Interactive node/edge viewer (`continues`, `part_of`, `on_branch`, `touches`) mirroring `src/lineageView.js`, with **Open/Fork Chat** and **Place Unplaced Chats**.
  5. **Decisions, Tasks, Audit & Storage:** Tamper-evident `decisions.jsonl` viewer with integrity badge (`intact` / `CHANGED`), **PR Description Generator**, **Task Plans / Collect Results**, **Secret Audit**, and **Storage Use / Clean Up Now**.
* **Model-callable & App-only (`visibility: ["app"]`) MCP Tools:**
  * Keeps all 8 CarryContext MCP tools (`get_handoff`, `search_handoffs`, `search_decisions`, `list_projects`, `get_lineage`, `suggest_placement`, `link_session`, `report_task_result`).
  * Adds app-only UI tools (`app_get_dashboard`, `app_compact_now`, `app_run_audit`, `app_cleanup_storage`, `app_build_pr_body`, `app_open_conversation`) so the UI never pollutes model context.

### Phase 5: Full Bidirectional Parity & Multi-IDE Maintainability

* **Shared Core Library (`~/.carrycontext/runtime/`):** Keep `adapters/`, `ingest.js`, and `mcp-server.js` outside IDE-specific plugin code so Antigravity, VS Code, CLI tools, and future IDEs (Zed, JetBrains ACP, Cursor, etc.) import from one versioned codebase instead of copy-pasting logic.
* **VS Code Bidirectional Parity:** Without touching VS Code, VS Code (`v0.13.0`) already reads `.carrycontext/` files written by Antigravity (handoffs, branches, decisions, lineage graph, search index). To make **VS Code → Antigravity** and **Antigravity → VS Code** 100% identical (including `Compact All`, `Usage`, `Secret Audit`, and `Resume` on Antigravity chats from inside VS Code):
  * Add `src/providers/antigravity.js` (a thin wrapper calling the shared adapter) in a local clone of `SonawaneMayur/carrycontext`, register it in `src/providers/index.js` + `src/mcp/clients.js`, run `npm test && npm run check`, and package the `.vsix` (ready to upstream as a PR).
* **Future IDE Onboarding Checklist (1-File Integration):**
  * *MCP-capable IDE (Zed, Cursor, JetBrains, Windsurf):* Point its MCP config at `carrycontext mcp-server` + drop a thin `adapters/<ide>.js` for its transcript/hook format.
  * *ACP / CLI agent:* Reuse the same `ingest.js` CLI command (`carrycontext-ingest --ide <id> --payload -`) from any lifecycle hook.

---

## Verification Plan

1. **Automated Unit & Contract Tests (Node `node:test`)**
   * **Adapter Contract Suite (`test/adapters.test.js`):** Verify every registered adapter (`antigravity`, `claude`, `codex`, `gemini`) satisfies the shared interface (`discoverSessions`, `readSession`, `readUsage`, `mapHookEvent`, `auditFiles`) against sanitized fixtures, including secret redaction and forked `parentConversationId` lineage.
   * **Hook & Concurrency Suite:** Test `SessionStart`, `Stop`, and `ingest.js` in an isolated temp `HOME` sandbox: verify strict protojson stdout schema (`injectSteps`), detached execution, lockfile safety under concurrent calls, and `.carrycontext/` + `~/.carrycontext/global/` output.
   * **MCP & MCP App Protocol Suite:** Verify `initialize`, `tools/list`, `resources/list`, `resources/read` (`text/html;profile=mcp-app`), and app-only tool visibility over stdio.
2. **Plugin Discovery & Live Antigravity Check**
   * Run Antigravity's `GetAllPlugins` RPC inventory check (`lsrpc`) to confirm `carrycontext` loads cleanly with zero collisions, hooks fire on a fresh chat and turn completion, and the **CarryContext** entry appears in the left-hand sidebar (`global`) and right-hand side pane (`aux_pane`).
3. **Cross-IDE Round-Trip Check (Antigravity ↔ VS Code)**
   * Start a chat in Antigravity on a test git repo → verify `.carrycontext/` handoff, `decisions.jsonl` hash-chain integrity (`carrycontext decisions --verify`), and `graph.jsonl` lineage appear in VS Code's CarryContext panel.
   * Run `Compact All` in VS Code → open a new Antigravity chat in that repo → verify `SessionStart` injects the updated handoff and `cc-xxxxxx` tag.

---

## Open Decisions Before Executing

1. **Summarizer mode for automatic `Stop` handoffs:**
   * *Option 1 (Recommended for speed & offline reliability):* Built-in heuristic summarizer (`summarizer.provider = "none"` — 0 cost, < 50 ms, never hits rate limits), with optional on-demand LLM compaction from the UI.
   * *Option 2:* Use an LLM API key / local Ollama / Apple on-device model automatically in the detached `Stop` worker.
2. **VS Code side parity:**
   * *Option 1 (Zero VS Code fork):* Keep your unmodified Marketplace `carrycontext-0.13.0` in VS Code (reads all Antigravity-written `.carrycontext/` handoffs, decisions, search, and lineage, though VS Code's `Compact All` only reads Claude/Codex/Gemini CLI).
   * *Option 2 (Full two-way parity):* Also clone `SonawaneMayur/carrycontext` locally (e.g. under `~/.gemini/antigravity/scratch/carrycontext`), add the `antigravity` provider + tests, and install the resulting `.vsix` in VS Code.
