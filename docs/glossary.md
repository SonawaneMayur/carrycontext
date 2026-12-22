---
audience: "everyone"
owner: "Mayur Sonawane"
status: current
last_reviewed: 2026-12-15
describes: "CarryContext 0.15.0"
---

# Glossary

Words used across CarryContext's documents, in plain language. Other documents link here instead of explaining these again.

| Word | Meaning |
|---|---|
| **ADR** | Architecture decision record: a short file that records one technical decision, why it was made and what it costs. See [architecture/adr](architecture/adr/README.md). |
| **AGENTS.md** | A rulebook file most AI coding assistants read. An open standard, looked after by the Linux Foundation's Agentic AI Foundation. |
| **Assistant** (or provider) | An AI coding tool: Claude Code, Codex, Gemini CLI, Antigravity, GitHub Copilot, Cursor. |
| **Branch** | In git, a separate line of work, such as one feature or one bug fix. CarryContext keeps one handoff per branch. |
| **Compaction** (`/compact`) | The assistant shrinks a long session into a summary so it can keep going. Details are lost. |
| **Context** | Everything the assistant can see right now: the conversation so far plus the files it was given. It has a size limit. |
| **Decision log** | The list of decisions in a handoff. Entries are only added, never rewritten, so they survive every compaction. |
| **Handoff** | CarryContext's handover note, `.carrycontext/handoff.md`: goal, current state, decisions, files, open tasks, next steps. About 2K tokens. |
| **Hook** | A small script an assistant runs at a set moment, such as "session ending". CarryContext uses hooks to update and load the handoff. |
| **Lineage** | The record of which chat continued, split from or merged into which. See [LINEAGE.md](LINEAGE.md). |
| **MCP** | Model Context Protocol: a standard way for assistants to call outside tools. CarryContext runs an MCP server so assistants can look things up in past handoffs. |
| **Rulebook file** | A file an assistant reads at the start of every session: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, Cursor rules, Copilot instructions. People write it; it says *how to work* in a project. |
| **Session** (or chat) | One conversation with an assistant. |
| **Story folder** | A separate folder (a git worktree) for one story or task, on its own branch, in its own window. |
| **Summarizer** | What writes the handoff: an AI model you choose, or CarryContext's built-in rules when none is set. |
| **Tag** | A permanent short id for a session, task or plan, such as `cc-554s8z`. |
| **Token** | The unit AI models read and are billed in; roughly ¾ of a word. A long session can be 100,000+ tokens. |
| **Verification** | CarryContext checks what a session claims ("tests pass", "committed") against git and marks it ✅ / ⚠️ / ❌. |
| **Worktree** | A git feature that checks out another branch in a separate folder, so two branches can be worked on at once. |
