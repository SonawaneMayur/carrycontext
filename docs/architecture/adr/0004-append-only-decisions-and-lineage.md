---
status: accepted
date: 2026-12-15
supersedes: none
recorded: "after the fact; decision log shipped in 0.2.0, lineage graph in 0.13.0"
---

# 0004. Append-only decision log and lineage graph

## Context

Each handoff is rewritten from the latest session. A summary, by an AI or by rules, can drop a decision made three compactions ago ("no npm at runtime", "keep tokens in httpOnly cookies"), and a dropped decision is silently reversed by the next session. Likewise, which chat continued which is history that later saves shouldn't rewrite.

## Decision

Store both as **append-only logs**:

- **Decisions in the handoff:** the **Key decisions** section is rebuilt on every save from the previous handoff's list plus new entries. A summary may only *add* decisions, tagged with date and branch; repeats are skipped by comparing text.
- **Decision log:** each new decision is also appended to `branches/<branch>/decisions.jsonl`, one JSON line each. Every entry carries the SHA-256 of the one before, so an entry changed, removed or reordered later shows up when the log is verified (**Show Decision Log**). This makes edits detectable, not impossible: rewriting the whole chain would verify again.
- **Lineage:** `graph/graph.jsonl`, one record per session, handoff, task, plan and link; old parts are rotated into compressed segments, never rewritten.

## Consequences

- **Easier:** decisions survive any number of compactions; the log can be audited for later edits; earlier entries are never rewritten by a save.
- **Harder:** a wrong entry stays in the log; the rule-based summarizer can add non-decisions (the `decision-noise` eval tracks this). Entries it took from user messages are checked again on each merge, so ones that no longer qualify drop out of the rendered section.
- **Accepted cost:** the log grows; storage rules compress the graph, and the decision logs are small.

## Alternatives considered

- **Re-summarize decisions each time:** shorter, but exactly how decisions get lost.
- **A database (for example SQLite):** queries would be easier, but it adds a dependency ([ADR 0001](0001-zero-runtime-dependencies.md)) and isn't readable as text.
