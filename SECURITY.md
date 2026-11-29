# Security policy

## Reporting a vulnerability

Please report security problems **privately**, not in a public issue:

1. Open https://github.com/SonawaneMayur/carrycontext/security/advisories/new (GitHub's private vulnerability reporting).
2. Describe the problem, how to reproduce it, and what an attacker could do.

You'll get a reply within 7 days. Fixes for confirmed issues are released as soon as possible, and you'll be credited in the release notes unless you prefer not to be.

## Supported versions

Only the latest release gets security fixes while CarryContext is in beta (0.x).

## What CarryContext does with your data

CarryContext reads AI assistant transcripts on your machine and writes handoff files into your project. Here is what it protects against, so reports can be checked against it.

| Concern | What CarryContext does |
|---|---|
| **Secrets in conversations** | API keys, tokens, private keys, JWTs, passwords in assignments and credentials in URLs are replaced with `[REDACTED:<kind>]` before anything is written or sent to a summarizer LLM. The handoff header says how many were removed. Patterns live in [`src/security/secrets.js`](src/security/secrets.js); add your own with `carrycontext.redact.extraPatterns`. |
| **Personal paths** | Absolute paths become `./` (project) and `~` (home); the bare username becomes `<user>`. `state.json` stores hashes of transcript paths, not the paths themselves. |
| **API keys** | Stored only in VS Code's secret storage, or read from your environment by the CLI. Never written to `config.json` or any handoff. |
| **Data sent off your machine** | Nothing, unless you choose an LLM summarizer. Then the sanitized, condensed transcript goes to that provider only (and, when you click **Ask AI** in the search box, your question with short sanitized excerpts of up to 20 matching sessions or `.carrycontext` files, such as `hook.log`), over https (plain http only to a server on your own machine, such as Ollama), never to a URL with a username or password in it. |
| **Settings from a cloned repo** | The settings that decide where data goes (summarizer, model, URL, transcript size), redaction, backups, the decision log, the MCP server and the secret audit are **user-only**: VS Code ignores them in a workspace's `.vscode/settings.json` (machine scope), and the CLI and hooks read them from your per-user config file (`~/Library/Application Support/carrycontext/config.json` on macOS, private to you), never from a project's `.carrycontext/config.json`. A repo can't redirect your summaries or the API key sent with them, or turn redaction off. Numbers such as the handoff limit are kept in safe ranges. |
| **Files planted in a repo** | A hook payload in `.carrycontext/inbox/` is only processed if its transcript is in Claude Code's folder for that same project (symlinks resolved) and the payload is small, so a repo can't make CarryContext read another project's conversation. |
| **Apple on-device model** | The helper is built on your Mac from the Swift source in this repo, into your private per-user cache folder (`/var/folders/…/C/carrycontext`, owner-only, outside your home folder). It always runs inside a macOS sandbox that blocks network access, file writes and reads in your home folder, with an empty environment, so shell API keys never reach it. If the sandbox can't be applied, it doesn't run. Prompts go through stdin, never the command line, and errors carry only codes and token counts. The model itself runs in an Apple system service, which Apple documents as on-device. |
| **Search box** | A webview whose Content Security Policy allows no network and no remote content, only its own script and style (each with a fresh random nonce). Results quote chat text, so they are shown as plain text, never as HTML. The page can only send a query or a result key back; the file to open is looked up in the extension, so a page can't name a file. |
| **Shell injection** | Paths written into the Claude Code hook script are single-quoted, so they can't run commands. Branch names are reduced to safe folder names. |
| **Your files** | Instruction files (`AGENTS.md`, `GEMINI.md`, Copilot instructions) are only changed between `<!-- carrycontext:start -->` and `<!-- carrycontext:end -->` markers. Claude settings are merged; only CarryContext's own hook entries are changed. |
| **Decision log** | `decisions.jsonl` is only ever appended to (under a lock, owner-only file), and each entry holds the SHA-256 of the one before, so a decision changed, removed or moved afterwards is reported in the handoff, by `carrycontext decisions --verify` (exit 1) and by the MCP tool. This detects edits; it can't prevent someone who rewrites the whole chain. Entries are sanitized before they are written. |
| **MCP server** | Local only: stdio, no network, no listening port. Its tools only read handoffs and decision logs; none writes project files or takes a path. A server reads only its own project unless you list other folders in `carrycontext.mcp.allowedProjects` (user-only), and assistants then pick those by name, so a prompt-injected request can't reach a project you didn't allow or learn where one is. Arguments are checked against each tool's schema, every result is sanitized again and capped, and every tool, or the whole server, can be switched off with effect on the next call. Setup is opt-in: it merges one entry into a config file you don't keep in git, never edits a tracked file or Codex's shared config, and the launcher it adds (paths single-quoted) is kept out of git. |
| **Secret audit** | Read-only: it opens files to scan them, never changes, deletes or sends one, and doesn't follow symbolic links. Reports show masked values only (a known token's first four characters, nothing of a password) and file and line. Repeats are grouped by a hash keyed with a random per-run key, so nothing in the report can be compared or reversed. Which logs are read can't be set by a repo, so a repo can't hide findings. |
| **PR descriptions and git notes** | Built from the goal, logged decisions, verification and next steps only, never transcript text, and sanitized again, including any edits you make before copying or saving. Git notes go to their own ref (name validated) and are never pushed. |
| **Committing handoffs** | `.carrycontext/.gitignore` keeps handoffs, history and state out of git, and provider copies (`.claude/handoff.md`, `.codex/handoff.md`, ...) are added to `.git/info/exclude`. The Copilot target writes the handoff into `.github/copilot-instructions.md`, which is not ignored; review it before committing. |

Redaction is pattern-based, so it can miss secrets in unusual formats. Treat handoffs like the conversations they come from.

Each of these is covered by tests in [`test/security.test.js`](test/security.test.js), and CodeQL scans every change.
