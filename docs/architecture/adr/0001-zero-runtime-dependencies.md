---
status: accepted
date: 2026-12-15
supersedes: none
recorded: "after the fact; in place since 0.1.0, made a rule on 2026-12-14"
---

# 0001. Zero runtime dependencies

## Context

CarryContext reads every AI conversation on the machine and writes into the repository and assistants' startup files. Anything it loads at runtime can see that data. Supply-chain attacks through npm packages are common, and hooks run outside VS Code with whatever Node they find. Users at security-conscious companies need to approve the extension quickly.

## Decision

Ship **no runtime dependencies**: Node's standard library only. No `node_modules` in the package, no `npx`, and no code paths found or downloaded at runtime. Code copied outside the extension (the Antigravity plugin) carries a SHA-256 manifest of every file, checked on every start.

Build and test tools never ship, so they may be used: the VS Code test runner is the only `devDependency`, and the packager runs through `npx` at build time.

## Consequences

- **Easier:** security review (the shipped code is the repo's code), no dependency updates to chase, a small package, hooks that run with any Node 22+.
- **Harder:** things a library would give are written in-house: the `.tar.gz` writer (`src/core/bundle.js`), the MCP protocol (`src/mcp/protocol.js`), the JSON-schema subset (`src/core/schema.js`), HTTP calls to AI providers (`src/llm/index.js`).
- **Accepted cost:** more code to maintain and test. Mitigated by contract tests and keeping each piece to the subset CarryContext needs.

## Alternatives considered

- **Bundle dependencies** with a bundler: still ships third-party code that must be reviewed and updated.
- **Use vendor SDKs** for AI providers: convenient, but each adds a dependency tree for a handful of HTTP calls.
