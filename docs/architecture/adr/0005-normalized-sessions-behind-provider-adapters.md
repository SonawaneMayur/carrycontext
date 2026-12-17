---
status: accepted
date: 2026-12-15
supersedes: none
recorded: "after the fact; in place since 0.1.0"
---

# 0005. One normalized session format behind provider adapters

## Context

Every assistant logs sessions in its own format and place: Claude Code and Codex as JSON Lines in different shapes, Antigravity as a transcript under its "brain" folder, and so on. Formats change without notice. Each assistant also reads its startup context from a different file. If summarizing, verification, lineage and usage each understood every format, one vendor's change would break them all.

## Decision

Put **one adapter per assistant** behind a registry (`src/providers/index.js`), and have the core see **only normalized data** (`src/providers/types.js`):

- `Message`: role, text, tool calls with their outcomes, timestamp, provider, branch.
- `SessionRef`, `UsageRecord`: what a session is, and what each reply used.
- `HandoffTarget`: where the assistant reads the handoff, whether inline in its instructions file, and in what format.
- Optional `launch` and `resume`: how to open the assistant and reopen one session.

An assistant CarryContext can only write to (Copilot, Cursor) is an adapter with just a `target`.

## Consequences

- **Easier:** a new assistant is one module; a format change is fixed in one place; contract tests check every adapter the same way.
- **Harder:** the normalized shape is a lowest common denominator; details one assistant records (such as a model's thinking) are deliberately left out.
- **Accepted cost:** adapters must keep up with vendors' log formats.

## Alternatives considered

- **Parse each format where it's used:** fewer layers, but every feature breaks when a vendor changes its logs.
- **Ask assistants to export a common format:** not available today.
