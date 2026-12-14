// @ts-check
// Shared shapes for provider adapters. No runtime code.

/**
 * A normalized chat message, independent of which tool produced it.
 * @typedef {Object} Message
 * @property {'user'|'assistant'|'system'} role
 * @property {string} text
 * @property {ToolCall[]} [tools]                   tool calls made in this turn
 * @property {string} [ts]                            ISO timestamp
 * @property {string} [provider]
 * @property {string} [branch]                        git branch checked out when the message was sent
 */

/**
 * A tool call, with its outcome when the transcript records one.
 * @typedef {Object} ToolCall
 * @property {string} name
 * @property {any} input
 * @property {string} [id]        provider's call id, used to match the result
 * @property {boolean} [ok]       true = succeeded, false = failed, undefined = unknown
 * @property {number} [exitCode]  for shell commands, when recorded
 */

/**
 * @typedef {Object} SessionRef
 * @property {string} provider
 * @property {string} id
 * @property {string} path
 * @property {number} updatedAt   epoch ms
 * @property {string} [title]    session name; readSession may fill it in (e.g. Claude's ai-title)
 * @property {{source: string, text: string, ts?: string}[]} [injected]  text a hook put into the session
 *   without anyone typing it, e.g. the handoff Claude Code's SessionStart hook prints (source "startup",
 *   "clear", "compact" or "resume"); readSession may fill it in. Used to find what a chat continues.
 */

/**
 * Where a provider expects to find the handoff in a new session.
 * - handoffFile: copy of handoff.md for this provider
 * - instructionsFile: file the provider always loads (AGENTS.md, GEMINI.md, ...);
 *   CarryContext adds a managed block pointing at handoffFile
 * - inline: put the whole handoff inside instructionsFile instead of pointing at it
 * - render: custom file format (e.g. Cursor .mdc frontmatter)
 * @typedef {Object} HandoffTarget
 * @property {(cwd: string) => string} handoffFile
 * @property {(cwd: string) => string} [instructionsFile]
 * @property {boolean} [inline]
 * @property {(doc: string) => string} [render]
 */

/**
 * Token usage of one model reply, as the assistant logged it on this computer.
 * @typedef {Object} UsageRecord
 * @property {string} model
 * @property {string} [ts]          ISO timestamp
 * @property {string} [branch]      git branch the reply was made on
 * @property {string} [question]    the user's request it answers
 * @property {boolean} [subagent]   made by a sub-agent of the session
 * @property {number} input         uncached input tokens
 * @property {number} output        output tokens, thinking included
 * @property {number} cacheRead
 * @property {number} cacheWrite5m
 * @property {number} cacheWrite1h
 * @property {boolean} [fast]       fast mode, which costs more
 */

/**
 * @typedef {Object} ProviderAdapter
 * @property {string} id
 * @property {string} label
 * @property {(cwd: string, opts?: {limit?: number}) => Promise<SessionRef[]>} [listSessions]  newest first, at most `limit`; omit for target-only providers
 * @property {(ref: SessionRef) => Promise<Message[]>} [readSession]
 * @property {(ref: SessionRef) => {title?: string, records: UsageRecord[]}} [readUsage]  token usage from local logs; omit if the provider doesn't log it
 * @property {(cwd: string, opts?: {all?: boolean}) => string[]} [auditFiles]  every local file holding this provider's conversations, for the secret audit: this project's, or every project's with `all`
 * @property {HandoffTarget} [target]
 * @property {{terminal?: (prompt: string, quote: (s: string) => string) => string, vscodeCommand?: string, app?: (cwd: string, platform?: string) => {command: string, args: string[]} | undefined}} [launch]
 *   app: a desktop app to open on the folder (run without a shell); the resume prompt goes to the clipboard
 * @property {{terminal?: (sessionId: string, quote: (s: string) => string) => string, idPattern?: RegExp, check?: () => Promise<{ok: boolean, reason?: string}>, exists?: (cwd: string, sessionId: string) => boolean, chat?: {extension: string, uri: (scheme: string, sessionId: string) => string}}} [resume]
 *   Reopening one existing session by its full id. terminal: the command to run, in the folder the session ran in.
 *   chat: the provider's VS Code extension can open the session in its chat panel through this link
 *   (`scheme` is VS Code's own, e.g. "vscode"); used for a session of the window's own folder.
 *   idPattern: what a valid id looks like; ids that don't match are never put in a command.
 *   check: whether the CLI is installed. exists: whether the transcript is still on this computer.
 *   Leave `resume` out when the CLI can't open a session by id (resuming "latest" could open the wrong one).
 */

module.exports = {};
