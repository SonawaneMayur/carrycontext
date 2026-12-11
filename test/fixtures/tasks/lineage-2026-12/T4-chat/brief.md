<!-- carrycontext:task v1 -->
# Task T4: CarryContext chat

- **Tag:** cc-eaybt6
- **Plan:** cc-trn2vx (lineage-2026-12), see [../README.md](../README.md)
- **Parent:** cc-mzatpq (planning session, claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`)
- **Needs:** T1 (cc-8583p0) accepted. Read `../T1-identity-graph/result.md` and `docs/LINEAGE.md` first.
- **Unblocks:** T5, T8, T6, T9
- **Branch:** feature/T4-chat (from `main` after T1 is merged)
- **Model / effort:** Opus 5.5 / high. Retrieval quality, old chat text fed back to an LLM (prompt-injection risk), and two chat surfaces.
- **Status:** accepted

## Goal

A chat in which the user asks questions and CarryContext answers from the project's own knowledge: handoffs, decisions, lineage, and later task briefs and results. It uses whichever model is easiest to reach, and every answer cites its sources as clickable tags.

## Background

- `askSessions` in `src/core/search.js` (about line 370) already answers one question from search excerpts, using the configured summarizer. It needs an API key and doesn't keep a conversation.
- Existing LLM clients live in `src/llm/index.js` (anthropic, openai, gemini, ollama, apple, openai-compatible).
- The user wants "whatever LLM is easily available". Inside VS Code, that's usually the model already chosen in VS Code's Chat view (the `vscode.lm` API), which needs no key.
- `package.json` declares `engines.vscode: ^1.85.0`. Both the language-model API and chat participants arrived in later versions. **Check for both at runtime and degrade gracefully.** Raising the minimum VS Code version is a decision for the user. Report it as an option; don't make it.

## Scope

1. **Choosing a model:** `src/core/chat/models.js` (no `vscode` import; the `vscode.lm` part is passed in as an adapter).
   - Setting `carrycontext.chat.model`: `auto` (the default), or `vscode-lm`, `summarizer`, `apple` or `ollama`.
   - **auto** tries these in order, takes the first that works, and every answer says which model it used:
     1. the chat request's own model, in the participant
     2. `vscode.lm.selectChatModels()`, in the panel
     3. the configured summarizer, when it isn't `none` and has its key
     4. `apple`, when `status()` says it's ready
     5. Ollama on localhost, after a 500 ms check
   - If none of them works, show one clear message with the quickest way to get one.
2. **Retrieval:** `src/core/chat/context.js`.
   - Builds on `buildIndex` and `searchIndex`, the decision log, and graph neighbours: the parent's decisions, task briefs and results under `.carrycontext/tasks/`, and related sessions.
   - Fits each model's budget (`contextChars` for small models).
   - Everything goes through `sanitize` and `redactSecrets` first.
   - Excerpts are wrapped as data, and the system prompt says they're data, not instructions.
3. **Answers:** short, cited as `[cc-xxxxxx]`, built from excerpts only, and saying plainly when the knowledge base doesn't hold the answer.
4. **Chat participant `@carrycontext`** in VS Code's Chat view, only when the API exists.
   - Commands: `/ask` (default), `/lineage <tag>`, `/plan`, `/place`.
     - `/plan` and `/place` reply "coming in T5" and "coming in T8" until those tasks add handlers. Expose `registerChatCommand(name, handler)` so they can.
   - Uses `context.history` for multi-turn conversation.
   - Citations are links that open the handoff, or resume via T2's command if it exists. Use the API's reference or anchor and button features; **never** links built from chat text.
5. **Panel:** turn the search view's **Ask AI** into a multi-turn thread (model label, citations, **New chat**).
   - The conversation is kept in memory only. Nothing about it is written to disk.
   - This is the path for setups without VS Code's Chat view.
6. **Safety:** the chat has no tools and can't start actions. Resume and Open are only ever buttons the user clicks. Excerpts that say "ignore previous instructions…" can't change what gets run.

## Out of scope

Planning tasks (T5), placement (T8), changing the summarizer.

## Files

- **New:** `src/core/chat/models.js`, `src/core/chat/context.js`, `src/core/chat/answer.js`, `src/features/chat.js` (participant and panel wiring, `register`), `test/chat.test.js`
- **Changed:** `src/searchView.js` (thread UI), `src/core/search.js` (shared helpers only; keep `askSessions` working or replace it everywhere), `package.json` (`chatParticipants` contribution, the `carrycontext.chat.model` setting), one line in `src/extension.js`

## Acceptance criteria

- [ ] The order of model choices is tested with fake clients for each case: every one available, the first missing, all missing (gives the clear message), and the summarizer missing its key.
- [ ] Every answer names the model that wrote it.
- [ ] Retrieval stays within the budget for a small model (apple) and a large one. Secrets in fixture handoffs are redacted in the prompt (tested).
- [ ] Prompt injection: a fixture excerpt containing instructions produces only text and references, with no command run (tested).
- [ ] Citations map to real tags, and a made-up tag in model output isn't turned into a link (tested).
- [ ] Multi-turn: the second question can refer to the first ("and what about its tests?") and keeps context, in both surfaces.
- [ ] On VS Code without the language-model or chat APIs, the extension still starts and the panel chat works with the other models (feature checks tested in `test:vscode`).
- [ ] `registerChatCommand` exists, and `/plan` and `/place` show their placeholders.

## Validation

`npm run check` · `npm run test:coverage` · `npm run test:vscode` · manual: ask "what did we decide about graph databases?" in this repo, and record the answer and citations in result.md.

## Gotchas

- Copilot and other chat models may refuse or cut off very long prompts. Keep about 30k characters as the upper limit, as `askSessions` does.
- Don't log prompts or answers to the output channel, because they contain chat text. Log only errors.
- Ask the user before every git action, and add no Co-Authored-By line.

## Result

Write `result.md` here in the README's format. In **Open issues**, include the minimum VS Code version for each API you used.

## Updates

- 2026-12-09 · cc-mzatpq · Brief written.
- 2026-12-10 · cc-mzatpq · Ready: T1 accepted. Notes from T1: threads use `keys.thread(uuid)`; a pasted `- **Tag:**` line of a thread, plan or task makes the session `part_of` it (`explicit`). Read `docs/LINEAGE.md` for the API.
- 2026-12-10 · user · Started in `~/projects/carrycontext-T4` on `feature/T4-chat` from 6bc0ef1.
- 2026-12-10 · cc-mzatpq · Header metadata: Unblocks now includes T9 (graph compaction), added to the plan today. The task itself is unchanged.
- 2026-12-11 · cc-mzatpq · Accepted: result.md checked against git (7f73f04), evidence exists, check, test:coverage, eval and test:vscode re-run; security reviewed (answers can't start actions; Resume buttons only for cited sessions when T2's command exists). Merged into main first, as a fast-forward. The minimum VS Code version for the chat APIs (1.91, ChatRequest.model probably 1.95) stays with T6.
