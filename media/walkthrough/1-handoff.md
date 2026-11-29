# Save your first handoff

A **handoff** is a short file that says what the last AI session was doing: the goal, the current state, decisions, files touched, what was checked and what's next. A new session reads it instead of starting from zero, or instead of re-sending a huge chat.

**Compact All** builds it from the newest Claude Code, Codex and Gemini CLI chats in this folder. It's written to `.carrycontext/handoff.md` and copied where each assistant looks (`.claude/handoff.md`, `.codex/handoff.md`, `.gemini/handoff.md`), with a pointer in `AGENTS.md` and `GEMINI.md`.

**Claude Code hooks** keep it current without you doing anything: they update the handoff when Claude compacts or a session ends, and load it into every new session.

Nothing leaves your computer: the built-in summary needs no LLM, and secrets and personal paths are removed before anything is written.
