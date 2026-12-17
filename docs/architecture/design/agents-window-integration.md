# Plan: CarryContext for VS Code's Agents window

> **Status: plan, nothing built yet** (2026-12-15). The findings below come from the seven Agents-window sessions on one Mac (Copilot agent `1.0.103` and `1.0.122`) and from GitHub's [Copilot CLI hooks reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference). The session format is not documented and may change.

## Goal

Every session started in VS Code's Agents window, in any project, should show up in CarryContext the way Claude Code, Codex and Antigravity chats do:

- **Logged:** read into handoffs, Compact All, search, usage stats and the secret audit.
- **Tagged by where it ran:** stored under the project and branch picked before the session started, and marked as an Agents-window session. A session with no git repo goes to the global store (`~/.carrycontext/global/`), as Antigravity chats without a project do.
- **Linked:** lineage connects it to related chats from any assistant.
- **Kept current:** the handoff updates when a session stops or ends, and a new session starts with the branch's handoff.
- **Shown like Antigravity:** its own source in settings, its own colour in the lineage graph, and its own Install/Remove commands.

## What the Agents window stores

Agents-window sessions are GitHub Copilot CLI sessions run by VS Code (`client_name: vscode-agent-host`). Each one has a folder in `~/.copilot/session-state/<sessionId>/`, or in `$COPILOT_HOME/session-state/` when `COPILOT_HOME` is set:

| File | What it holds | Used for |
|---|---|---|
| `workspace.yaml` | `id`, `cwd`, `git_root`, `repository`, `branch`, `client_name`, `name` (title, missing until set), `fork_count`, `summary_count`, `created_at`, `updated_at` | Project and branch tagging, the title, telling Agents-window sessions apart from the terminal CLI |
| `events.jsonl` | One JSON event per line: `session.start` / `session.resume` (with `context.cwd`, `branch`, `gitRoot`, `headCommit`), `user.message`, `assistant.message` (with `toolRequests`, `model`, `outputTokens`), `tool.execution_start` / `_complete` (with `toolName`, `arguments`, `success`), `session.usage_record`, `session.shutdown` (model metrics, code changes, premium requests), `hook.start` / `hook.end` | The conversation, tool calls and their results, edited files, usage |
| `checkpoints/index.md` | A table of compaction checkpoints | Telling that a session was compacted |
| `files/`, `research/` | Working files | Not read |

Copilot also keeps `~/.copilot/session-store.db` (SQLite: `sessions`, `turns`, `checkpoints`, `session_files`, `session_refs`). **CarryContext won't read it.** `events.jsonl` has the same information, and reading SQLite would need either a dependency or `node:sqlite` (see [Zero npm at runtime](#constraints)).

Seen on this machine:

- 3 of the 7 sessions have no `events.jsonl`. They were opened but never used, so they are skipped.
- A session started without a title has no `name`. The window shows it as "New Chat", so the title comes from its first request instead.
- A "side chat" (asking about a terminal command, for example) is a session of its own. Its `name` starts with `<side-chat-context>`.
- `user.message` holds both `content` (what was typed) and `transformedContent` (with injected context). Only `content` is read.
- `assistant.message` holds `reasoningText` and `reasoningOpaque`. These are never read, the same rule as for Antigravity.

## Design

### 1. Reader: the `copilot` provider reads sessions too

`copilot` is a target-only provider today, defined inline in [src/providers/index.js](../../../src/providers/index.js). It moves to `src/providers/copilot.js` and gains a reader, keeping its id and its handoff target (`.github/copilot-instructions.md`):

- `listSessions(cwd)`: the folders in `session-state/` whose `workspace.yaml` `git_root` (or `cwd`) is this project, or a worktree of it, newest first. A folder with no `events.jsonl` is skipped. Only a plain UUID is accepted as a folder name, as `SAFE_ID` does for Antigravity.
- `readSession(ref)`: `user.message.content` becomes a user message. `assistant.message.content` becomes an assistant message. `tool.execution_start` / `_complete`, matched by `toolCallId`, become `ToolCall`s with `ok` set from `success`. `system.message`, `instruction.update`, `hook.*` and reasoning are dropped. Each message gets the branch from the latest `session.start` / `session.resume` context.
- `readUsage(ref)`: model and tokens from `session.usage_record` and `assistant.message`. The premium-request count from `session.shutdown` is kept as well, because Copilot bills by premium request, not by token.
- `auditFiles(cwd, {all})`: the `events.jsonl` and `workspace.yaml` of this project's sessions, or of every session with `all`.
- `ref.surface`: `agents-window` when `client_name` is `vscode-agent-host`, `cli` otherwise. Sessions from the terminal CLI are read too. The surface shows in the handoff's **Sources** line and in the sidebar, so you can see where each one ran.

Edited files come from `apply_patch`, `edit` and `create` tool calls. They feed lineage's related-file links the same way Claude's `Edit` calls do.

### 2. Placement: the project picked before the session

The project comes from `workspace.yaml`, which is written when the session starts. No guessing from edited files is needed, unlike Antigravity:

- `git_root` set: that repo, on `branch`. A worktree (`carrycontext-T1`, for example) is its own project, as it is for Claude Code today.
- Only `cwd` set (no git repo, like `~/projects/articles`): the global store, under the folder's name.
- `cwd` missing or not an absolute path: the session is skipped.

### 3. Lineage

- **Same branch, shared files, same task:** these come for free once the reader exists. The graph's existing rules apply to any provider.
- **Forks and nesting:** in the window, "New Chat" appeared nested under "agents running status". Neither `workspace.yaml` nor `events.jsonl` records that link (`fork_count` was 0 for both). Where VS Code keeps it is [open question 1](#open-questions). Until it's found, such pairs show up as **Related** (same branch, close in time), and `link_session` can make the link explicit.
- **Side chats:** shown as children of the session they were opened from, marked automatic and unlinkable, the way Antigravity's `rootConversationId` forks are. If the parent can't be identified, the side chat is hidden from Compact All, which takes only the newest real session.
- **Colour:** a new `.p-copilot` entry in [src/mcp/ui/views/lineage-graph.js](../../../src/mcp/ui/views/lineage-graph.js), next to Antigravity's yellow, plus its equivalent in the sidebar graph.

### 4. Hooks: keeping the handoff current

From the hooks reference, the CLI reads hooks from:

| Level | Where | Notes |
|---|---|---|
| User | `~/.copilot/hooks/*.json` and the `hooks` field of `~/.copilot/settings.json` | Covers every project. This is the one to use |
| Repo | `.github/hooks/*.json`, `.github/copilot/settings*.json`, **`.claude/settings.json` and `.claude/settings.local.json`** | The `.claude` files are where CarryContext's Claude hooks already live |
| Plugin | `hooks.json` in a Copilot plugin | Plugin install is a possible alternative ([open question 4](#open-questions)) |

The plan is a user-level file, `~/.copilot/hooks/carrycontext.json`, so every project is covered without editing a tracked repo file. Three events are used, with the `exec` + `args` form so no shell parses the command:

| Event | Input (documented) | What CarryContext does |
|---|---|---|
| `sessionStart` | `sessionId`, `cwd`, `source` (`startup` / `resume` / `new`), `initialPrompt` | Prints `{"additionalContext": "..."}` with the branch's handoff (secrets redacted, at most 6,000 characters, then a pointer to `get_handoff`). Per the reference, only `additionalContext` is used. It also records `sessionId → cwd`, in case `workspace.yaml` is ever missing |
| `agentStop` | `sessionId`, `cwd`, `transcriptPath`, `stopReason`, `stop_hook_active` | Writes a small payload to `.carrycontext/inbox/copilot/` (or the global store's inbox) and exits. A detached worker updates the handoff under a lock. It never returns `decision: "block"` |
| `sessionEnd` | `sessionId`, `cwd`, `reason` | The same as `agentStop`, with the trigger `copilot:sessionEnd:<reason>` |

Hook rules carried over from Antigravity:

- **Only listed fields are kept.** `KEEP = ['sessionId', 'cwd', 'source', 'reason', 'stopReason', 'transcriptPath', 'timestamp']`. `prompt`, `initialPrompt`, `toolArgs` and `toolResult` are never stored.
- **No tool or prompt hooks.** `preToolUse` / `postToolUse` would run on every tool call.
- **Pinned and checked.** The hooks run a pinned Node.js and a pinned copy of CarryContext's `bin/` and `src/` in `~/.carrycontext/copilot/`, with a `manifest.json` of SHA-256 hashes. A missing Node makes the hook print `{}` and exit 0. The default timeout is 30 seconds, and a timeout never blocks the session.
- **Removable.** **Remove Copilot Hooks** deletes only the files the manifest lists.

**What happens today.** Copilot reads `.claude/settings.local.json`, so CarryContext's Claude hooks probably already run in Agents-window sessions in projects where Claude hooks are installed. This is unconfirmed ([open question 2](#open-questions)). Checking `claude-hook.sh` against Copilot's input:

- `SessionStart` prints the handoff as plain text. Copilot uses only `additionalContext`, so it is likely ignored. The handoff still reaches the agent through `AGENTS.md`.
- `SessionEnd` / `PreCompact` save the payload and call `hook claude`. Copilot's payload has no `transcript_path`, so [`processPayload`](../../../src/core/claudeHooks.js) returns without doing anything. That's harmless but wasteful.

Once the Copilot hooks exist, `claude-hook.sh` should check the payload's shape (snake_case `hook_event_name` / `transcript_path` = Claude) and exit early on anything else. That way a session is never handled twice and never handled as the wrong provider.

### 5. MCP and the dashboard

- **MCP:** **Connect Assistants to the MCP Server…** gains a "Copilot CLI / Agents window" entry. Copilot's user MCP config is shared by every project, so it gets the same treatment as Codex: CarryContext shows the entry for you to add rather than editing the file. Whether the Agents window also passes VS Code's `.vscode/mcp.json` servers to its sessions is [open question 3](#open-questions). If it does, the existing VS Code entry already covers it.
- **Dashboard:** `open_carrycontext` and the `app_*` tools are offered only by `mcp --antigravity`. Offering them to Copilot depends on the Agents window rendering MCP Apps. That is checked in Phase 4, and dropped if it doesn't.

## Phases

| Phase | What ships | Files |
|---|---|---|
| **1. Reader** | Agents-window and Copilot CLI sessions in handoffs, Compact All, search, the audit and lineage. `copilot` added to the default `carrycontext.sources` and `carrycontext.audit.sources`. Graph colour | `src/providers/copilot.js` (new), `src/providers/index.js`, `src/core/config.js`, `src/extension.js`, `package.json`, `src/mcp/ui/views/lineage-graph.js`, sidebar graph styles, `test/copilot.test.js` + `test/fixtures/copilot/` (synthetic sessions in the known format), `test/helpers/sessions.js` |
| **2. Usage** | Tokens per model and premium requests in the usage view | `src/core/usage.js`, `test/usage*.test.js` |
| **3. Hooks** | `carrycontext copilot install [--node PATH] \| remove \| status`, `carrycontext hook copilot sessionStart\|agentStop\|sessionEnd`, **Install / Remove Copilot Hooks** commands, the inbox worker, the extension restoring changed files on start, `claude-hook.sh` ignoring non-Claude payloads | `src/core/copilotHooks.js`, `src/core/copilotInstall.js` (new; shares the pinned-copy code with `antigravityPlugin.js` where it can), `bin/carrycontext.js`, `src/extension.js`, `src/core/claudeHooks.js`, `test/copilotHooks.test.js`, `test/copilotInstall.test.js`, `test/no-npm-runtime.test.js` |
| **4. MCP and dashboard** | The MCP connect entry. The dashboard only if the window renders MCP Apps | `src/mcp/clients.js`, `src/mcp/server.js` |
| **5. Docs** | README section "Agents window and Copilot CLI", removing "Copilot keeps no usage logs on your computer" and the "target-only" wording, a CHANGELOG entry | `README.md`, `CHANGELOG.md`, `docs/CHEATSHEET.md` |

Phases 1 and 2 need no install and change nothing outside `.carrycontext/`. They can ship before the hooks.

## Constraints

- **Zero npm at runtime.** No dependencies, no `npx`, no `node_modules`, no SQLite. The YAML reader for `workspace.yaml` is a small parser for flat `key: value` lines and `|-` blocks, written in the provider.
- **Local only.** Nothing is sent anywhere. The reader never reads reasoning, `files/` or `research/`.
- **Never edit a tracked file with a path on this computer.** Hooks go at user level, not in `.github/hooks/`.
- **Secrets.** Everything read goes through the same redaction as the other providers. `events.jsonl` holds full tool results (file contents, command output), so the audit must cover it.
- **Windows.** Phase 1 works anywhere. The hooks follow Antigravity's rule: macOS and Linux first. On Windows the install says so and changes nothing, until the `powershell` form has been tested.

## Verification

1. **Unit tests** against synthetic fixtures: listing by `git_root`, worktrees, no-repo sessions to the global store, skipping sessions with no events, side chats, title fallback, tool-call pairing, reasoning never read, `SAFE_ID`, `COPILOT_HOME`.
2. **Real sessions:** run the reader against the sessions in `~/.copilot/session-state/` on this machine and compare with what the window shows. This is read-only, and no session content goes into the repo.
3. **Hooks in the Agents window:** start a session in `carrycontext` and one in a folder with no repo, then check:
   - the agent quotes the handoff from `additionalContext`;
   - a payload lands in the inbox on stop and on end, and the handoff updates;
   - `hook.end` shows `success: true`;
   - nothing runs twice when `.claude/settings.local.json` hooks are also present.
4. **Evals:** add an `evals/cases/` case built from a synthetic Copilot session, so the summarizer is scored on its format too.
5. `npm run check`, `npm test`, `npm run eval`, and the VS Code integration tests.

## Open questions

1. **Where does VS Code keep the parent/child nesting** shown in the Sessions list? The likely place is VS Code's own storage for the Agents window (`globalStorage` or the `agent-sessions` workspace's storage). Read-only search, Phase 1.
2. **Do hooks from `~/.copilot/hooks/` and `.claude/settings*.json` run in Agents-window sessions,** or only in the terminal CLI? The reference doesn't mention VS Code's agent host. Every session logs `hook.start` / `hook.end` for every event, even in `shopdemo`, which has no hook config, so those events don't prove a hook ran. Test it with a hook that writes a file. Phase 3 depends on the answer.
3. **Does the Agents window pass VS Code's MCP servers to its sessions,** or only Copilot's own config?
4. **Install as user hooks or as a Copilot plugin?** A plugin (`~/.copilot/installed-plugins/`) could bundle the hooks, the MCP server and a skill, like the Antigravity plugin. But installing one goes through Copilot's plugin commands, which CarryContext would have to call. User hooks are simpler. Recommended: user hooks, and revisit once plugin installation from a local folder is confirmed.
5. **What does `agentStop`'s `transcriptPath` point to,** `events.jsonl` or something else? If it's `events.jsonl`, the worker can read it directly, without looking the session up.
6. **Provider id:** keep `copilot` for both the reader and the handoff target (recommended, one source per assistant), or add a separate `copilot-agents` id so Agents-window sessions can be turned on and off on their own? The `surface` tag covers display either way.
