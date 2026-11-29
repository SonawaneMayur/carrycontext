# Decisions that can't be quietly rewritten

Every decision a session makes ("use pnpm instead of npm", "never cache error responses") is kept in the handoff's **Key decisions**, and never summarized away.

Each one also goes into an **append-only log**, `decisions.jsonl`, where every entry carries a fingerprint of the one before. If anyone, human or AI, later edits, removes or reorders a decision, the handoff says so:

> ⚠️ Decision log: entry 7 was changed after it was written.

**Show Decision Log** lists every branch's decisions. `carrycontext decisions --verify` checks them from a terminal or CI.
