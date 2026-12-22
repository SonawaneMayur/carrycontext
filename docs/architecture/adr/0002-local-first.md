---
status: accepted
date: 2026-12-15
supersedes: none
recorded: "after the fact; in place since 0.1.0"
---

# 0002. Local-first: read assistants' own logs, no CarryContext service

## Context

The data CarryContext needs (conversations, token usage, git state) already exists on the developer's machine: each assistant writes its own session logs. Conversations hold code, decisions and sometimes secrets. Many companies don't allow sending them to a new third party. Usage statistics were also wanted without calling any web API (decision of 2026-10-30).

## Decision

CarryContext **reads the assistants' own local logs** and **writes only to the project and the user's home folder**. There is no CarryContext server, account or telemetry. The only network call is an AI summarizer the user chooses and configures; local options (Ollama, Apple on-device) keep even that on the machine. Prices for the usage report are built in, never fetched.

## Consequences

- **Easier:** privacy review, offline use, no service to run or pay for, no account.
- **Harder:** each assistant's log format must be followed as it changes ([ADR 0005](0005-normalized-sessions-behind-provider-adapters.md)); assistants that keep no local logs (Copilot, Cursor) can only receive handoffs; no sync between machines or teammates; adoption can't be measured with telemetry.
- **Accepted cost:** team sharing must be designed later without a server.

## Alternatives considered

- **A hosted memory service:** easy sharing and sync, but a new place for sensitive data and a service to run.
- **Assistants' APIs:** not every assistant offers one, and it would need network access and accounts.
