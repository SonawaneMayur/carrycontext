---
audience: "everyone"
owner: "Mayur Sonawane"
status: current
last_reviewed: 2026-12-15
describes: "CarryContext 0.15.0"
---

# CarryContext documentation

Start here. Each document is written for one kind of reader and answers one question.

## What CarryContext is, in one minute

When a nurse's shift ends, they don't leave the next nurse to guess. They write a **handover note**: what's wrong with the patient, what was done, what was decided, what to do next. The next nurse reads one page and carries on.

AI coding assistants have no such note. A conversation with one can only hold so much. When it gets too long, when you start a new one, or when you switch to a different assistant, what it knew about your work is squeezed or lost, and you explain everything again.

**CarryContext writes that handover note automatically**, keeps one for each line of work (each git branch), checks it against what actually happened in the code, and puts it where every assistant looks when a new session starts: Claude Code, Codex, Gemini, Antigravity, Copilot or Cursor.

```mermaid
flowchart LR
  A["Session with one assistant<br/>(long, about to end)"] --> N["CarryContext writes<br/>a one-page handover note"]
  N --> B["Next session<br/>same or different assistant"]
  B --> C["Reads the note,<br/>continues the work"]
```

Unfamiliar words are in the [glossary](glossary.md).

## Which document is for you

| You are… | Your question | Read |
|---|---|---|
| **New to all this** | "What is this, in plain words?" | The section above, then the [glossary](glossary.md) |
| **Developer using CarryContext** | "How do I install and use it?" | [Repo README](../README.md), [Cheat sheet](CHEATSHEET.md) |
| **Contributor or reviewer** | "How is it built, and why this way?" | [Architecture overview](architecture/overview.md), [Decision records](architecture/adr/README.md), [Design documents](architecture/design/README.md), [Lineage spec](LINEAGE.md) |

## Map

```text
docs/
├── README.md                        this page
├── glossary.md                      shared words; other documents link here instead of re-explaining
├── CHEATSHEET.md                    every command and setting (reference)
├── LINEAGE.md                       lineage contract: tags, record format, storage, API
└── architecture/
    ├── overview.md                  arc42-lite with C4 diagrams
    ├── adr/                         architecture decision records, one per decision
    └── design/                      feature design documents (plans), with their status
```

## How these documents are kept up to date

| Rule | Why |
|---|---|
| **Every document starts with front matter:** audience, owner, status, last reviewed, and the version it describes. GitHub shows it as a table at the top. | A reader knows at once whether it's for them and whether it's current. |
| **Each fact lives in one place.** Other documents link to it. | Facts can't drift apart when there is only one copy. |
| **Decision records are never edited after they're accepted.** A changed decision gets a new record that supersedes the old one. | The history of *why* stays readable. |
| **Design documents are frozen once their feature ships**, except for link fixes. | They record what was planned; the overview and ADRs describe what exists. |
| **No version numbers in file names.** The version is in the front matter; history is in git and the [changelog](../CHANGELOG.md). | Renaming files breaks links. |
| **`npm test` checks the documents:** front matter is present; a document marked current or draft describes the same minor version as `package.json`; every link and anchor resolves; every `src/…` path the architecture names exists; the ADR and design indexes are complete. | Drift is caught automatically, and each minor release forces a review. |

| Document | Owner | Update when |
|---|---|---|
| Architecture overview | Contributors | A module, data file, trigger or extension point changes |
| Decision records | Contributors | A new architectural decision is made (add one; don't edit old ones) |
| Design documents | Whoever builds the feature | Status changes; once shipped, only link fixes |
| Cheat sheet | Contributors | A command or setting is added or renamed (a test fails if a command is missing) |
| Lineage spec | Contributors | The graph's tags, records, storage or API change (source files point to it) |
| Glossary | Anyone | A new term appears in any document |
