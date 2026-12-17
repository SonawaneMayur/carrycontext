---
status: accepted
date: 2026-12-15
supersedes: none
recorded: "after the fact; shipped in 0.2.0"
---

# 0003. One handoff per git branch

## Context

Developers switch branches often: a feature, an urgent fix, a review. With one handoff per project, an assistant on the fix branch would read the feature branch's goal and next steps and act on them. A single session can also span a branch switch.

## Decision

Keep **one handoff per git branch** (`.carrycontext/branches/<branch>/handoff.md`), and make the checked-out branch's handoff the active one that every assistant reads.

- Assign each **message** to a branch: the branch the assistant recorded on it, else the branch checked out at its time. A session that spans a switch is split.
- Swap the active handoff when `.git/HEAD` changes (watched every 2 s), and at every Claude Code session start, even with VS Code closed.
- A new branch made from the previous one starts with a **Background** section carrying that branch's goal, decisions and gotchas.
- Story folders (git worktrees) share one store, so every branch's handoff is visible from the main window.

## Consequences

- **Easier:** no cross-contamination between lines of work; parallel stories; per-branch cost and PR descriptions.
- **Harder:** more files to store and tidy (handled by storage rules); messages from assistants that record no branch need the checkout history to place them.
- **Not yet handled:** merging a branch doesn't merge its handoff into the target branch's (roadmap R15).

## Alternatives considered

- **One handoff per project:** simpler, but mixes work across branches.
- **Commit the handoff on each branch:** git would switch it for free, but handoffs hold conversation text and would end up in history and pull requests.
