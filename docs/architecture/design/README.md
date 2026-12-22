---
audience: "contributors and reviewers"
owner: "Mayur Sonawane"
status: current
last_reviewed: 2026-12-15
describes: "CarryContext 0.15.0"
---

# Design documents

A design document is the plan for one larger feature, written *before* it's built: the problem, what was found, the proposed design and the steps. It answers "what are we going to build, and how?". Once the feature ships, the [architecture overview](../overview.md) and the [decision records](../adr/README.md) describe what was built, and the design document is kept as history.

## Lifecycle

```mermaid
flowchart LR
  P["<b>Proposed</b><br/>plan written,<br/>open for review"] --> B["<b>In progress</b><br/>being built"]
  B --> H["<b>History</b><br/>shipped; the overview<br/>and ADRs are current"]
  P --> X["<b>Dropped</b><br/>not built; the reason<br/>is noted here"]
```

## Rules

1. **One feature per file**, named after it in kebab-case: `feature-name.md`.
2. **Status lives in the index below**, not in the file name. Each file also opens with a note saying whether it describes the code as it is today.
3. **When a feature ships:** set it to *History*, add any lasting decision as an ADR, update the [architecture overview](../overview.md), and add a note at the top of the design document saying where the built version differs.
4. **After that, don't edit a design document** except to fix links. It records what was planned, not what exists.

## Index

| Design | Feature | Status | Built in | Now described by |
|---|---|---|---|---|
| [antigravity-integration.md](antigravity-integration.md) | Antigravity: read its chats, hooks, plugin, MCP dashboard | History | 0.14.0 | [Architecture overview](../overview.md), [CHANGELOG 0.14.0](../../../CHANGELOG.md) |
| [agents-window-integration.md](agents-window-integration.md) | VS Code Agents window and Copilot CLI: read and resume their sessions | Proposed | — | This plan |
