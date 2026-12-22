---
audience: "contributors and reviewers"
owner: "Mayur Sonawane"
status: current
last_reviewed: 2026-12-15
describes: "CarryContext 0.15.0"
---

# Architecture decision records

An architecture decision record (ADR) is a short file that records one technical decision: the situation, what was decided, and what it costs. They explain *why* the code is the way it is. The [architecture overview](../overview.md) explains *what* it is.

## Rules

1. **One decision per file**, numbered in order: `NNNN-short-title.md`.
2. **Never edit an accepted record**, except to fix a typo or a link, or to set its status to *Superseded by NNNN*. To change a decision, write a new record that supersedes it.
3. **Status** (in the front matter): `proposed`, `accepted`, `deprecated`, or `superseded by NNNN`.
4. Write one when a choice is hard to undo, affects several modules, or will make a reviewer ask "why?".

Records 0001 to 0005 were written on 2026-12-15 for decisions made earlier; each says when the decision first shipped.

## Index

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-zero-runtime-dependencies.md) | Zero runtime dependencies | Accepted |
| [0002](0002-local-first.md) | Local-first: read assistants' own logs, no CarryContext service | Accepted |
| [0003](0003-one-handoff-per-branch.md) | One handoff per git branch | Accepted |
| [0004](0004-append-only-decisions-and-lineage.md) | Append-only decision log and lineage graph | Accepted |
| [0005](0005-normalized-sessions-behind-provider-adapters.md) | One normalized session format behind provider adapters | Accepted |

## Template

```markdown
---
status: proposed
date: YYYY-MM-DD
supersedes: none
---

# NNNN. Title in plain words

## Context
The situation and the forces at play. What problem needs a decision?

## Decision
What we will do, in one or two sentences, then any detail.

## Consequences
What gets easier, what gets harder, and what we accept as the cost.

## Alternatives considered
Each option and why it wasn't chosen.
```
