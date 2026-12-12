<!-- carrycontext:task-result v1 -->
# Result: T4 CarryContext chat

- **Task:** cc-eaybt6 (T4)
- **Plan:** cc-trn2vx
- **Session:** claude `7ed37dee-6681-4b65-9c43-2b073baeae30` (tag cc-jkq998)
- **Model / effort used:** Opus 5.5 / high
- **Branch:** feature/T4-chat
- **Commits:** 7f73f04 Add the CarryContext chat: @carrycontext and the panel thread (T4)
- **Status:** done

## Acceptance criteria

Test names are from `test/chat.test.js` unless another file is named.

- ✅ The order of model choices is tested with fake clients for each case: every one available, the first missing, all missing (gives the clear message), and the summarizer missing its key. (evidence:
  - "auto: every model available takes the first, in the participant (the request model) and the panel (VS Code)"
  - "auto: each missing model falls through to the next, with the reason"
  - "auto: a summarizer without its key is skipped; with none at all there is one clear message"
  - "a chosen model is the only one tried"
  - "the Ollama check gives up after 500 ms and reads the models it has")
- ✅ Every answer names the model that wrote it. (evidence:
  - `src/core/chat/answer.js:144` (`model: model.label`); `src/features/chat.js:147` ("Answered by …" in the participant); `src/searchView.js:325` (the panel)
  - tests "participant: the answer cites with anchors to real files, names its model, and has no tools", "panel: a multi-turn thread in memory, citations by key, New chat; no VS Code needed"
  - an answer that needed no model says so: "an answer with nothing to go on says so plainly, and names no model")
- ✅ Retrieval stays within the budget for a small model (apple) and a large one. Secrets in fixture handoffs are redacted in the prompt (tested). (evidence: "retrieval fits the budget of a small model (Apple) and a large one, and redacts secrets"; it checks system + prompt ≤ 8,000 characters (Apple's `contextChars`) and ≤ 30,000. A key in a chat and one added by hand to a saved handoff are both redacted, even with `redact.enabled` off. Also "excerpts are cut at whole words, so a secret is never split past redaction".)
- ✅ Prompt injection: a fixture excerpt containing instructions produces only text and references, with no command run (tested). (evidence: "prompt injection: an excerpt that gives orders produces only text and references; nothing is run". A model that obeys the excerpt runs nothing. The stream gets only `markdown`, `anchor`, `reference`, `button` and `progress` calls, and the only button is Resume for a real cited tag. A `command:` link becomes plain text, and an excerpt can't close its own `<excerpt>` wrapper, which "retrieval: sessions, decisions and task briefs under their tags; excerpts are wrapped as data" checks.)
- ✅ Citations map to real tags, and a made-up tag in model output isn't turned into a link (tested). (evidence: "citations: only tags of the given excerpts become links; made-up ones stay text"; in `test/search.test.js`, "SearchView: Ask AI answers in a thread with the model named; without any model it says how to get one".)
- ✅ Multi-turn: the second question can refer to the first ("and what about its tests?") and keeps context, in both surfaces. (evidence: "participant: a follow-up keeps the conversation ("and what about its tests?")"; "panel: a multi-turn thread in memory, citations by key, New chat; no VS Code needed". Both check that the second prompt carries the first question and answer, and that the session the first answer cited comes first, quoted around its tests.)
- ✅ On VS Code without the language-model or chat APIs, the extension still starts and the panel chat works with the other models (feature checks tested in `test:vscode`). (evidence:
  - `test/vscode/suite.js`: "chat: without the chat or language-model APIs, or with ones that refuse, the panel chat still answers with another model" and "chat: this VS Code has the chat and language-model APIs; the participant handler runs in the real extension host"
  - unit test "feature checks: without the chat or language-model APIs (or with ones that refuse) the extension still starts"
  - not run on an actual VS Code older than 1.91; see Open issues)
- ✅ `registerChatCommand` exists, and `/plan` and `/place` show their placeholders. (evidence: `src/features/chat.js:49`; "participant: /lineage reads the graph without a model; /plan and /place are placeholders until registered".)

## Validation

- `npm run check`: exit 0 ("all files pass the syntax check; package.json and the citation are valid").
- `npm run test:coverage`: exit 0. 325 tests: 324 pass, 0 fail, 1 skipped (the existing Apple-helper test T1 also reported). All files: lines 98.63%, functions 97.04%, branches 88.48%. New files:
  - `answer.js` 100% / 100% / 90.2%
  - `context.js` 98.6% / 93.3% / 84.5%
  - `models.js` 98.9% / 93.8% / 87.1%
  - `features/chat.js` 98.8% / 96.6% / 82.9%
- `npm run test:vscode`: exit 0, 8 passed, 0 failed, on VS Code 1.150.0. It ran with `NODE_PATH` set to the main checkout's `node_modules`, and with the main checkout's VS Code builds linked inside the worktree's git-ignored `.vscode-test/`.
- `npm run eval`: not run; the brief doesn't require it, and nothing in the summarizer changed.

### Manual check: "what did we decide about graph databases?" in this repo

Run from Node on Apple's on-device model (`carrycontext.chat.model: apple`), so nothing left the Mac. The lineage graph was **not** opened: the main store has no `graph/` yet, and opening it would run T1's first-open import. The chat read the shared store's handoffs, decision logs, task files and this folder's Claude chats.

1. **First run** (before two retrieval fixes): "The project's saved knowledge doesn't say…".
   - Cause: without the graph, handoffs saved before T1 (no `Tag` line) got no tag and were dropped.
   - Cause: excerpt windows sat at each word's first occurrence.
   - Both are fixed in the commit: a handoff falls back to its own `handoff:<file>` tag, and windows go where the question's words meet, with plurals folded. Both are tested ("excerpt windows go where the question's words meet…").
2. **After the fixes, run 1:** the content was right. It quoted the T1 brief: *"The user chose a graph data model in append-only plain files over a graph database. Their reasons: CarryContext has no runtime dependencies… VS Code ^1.85 ships Node 18, which has no node:sqlite. Handoffs must stay plain files… At 5,000 sessions the whole graph is only a few MB."* But it cited **cc-eaybt6** (this T4 brief), not **cc-8583p0** (the T1 brief, where the text is). The link was to a real excerpt, but the wrong one.
3. **Five more runs:** 0 of 5 right. Each quoted the T4 brief's own line *"manual: ask 'what did we decide about graph databases?' in this repo…"*, cited cc-eaybt6. The T4 brief contains the question word for word, so it ranks first and gets the best window. This conversation's transcript, also indexed, repeats it too. See Open issues 1.
4. **Panel, with screenshots** (the real `SearchView` on Apple, the same code):
   - Q1 quoted the same line, cited [cc-eaybt6].
   - The follow-up "and what about its tests?" got "The project's saved knowledge doesn't say…".

Screenshots, in [validation/](validation/). They are headless-Chrome renders of the panel's own page (`renderHtml`, unchanged) with VS Code Dark+ colours, replaying the messages the real `SearchView` sent. They are not window captures: macOS refused a screen capture from this process (no Screen Recording permission).
- [t4-panel-1.png](validation/t4-panel-1.png): the first answer, its citation button, the model line and the matching sessions.
- [t4-panel-2.png](validation/t4-panel-2.png): the thread after the follow-up, with **New chat**.
- [t4-panel-3.png](validation/t4-panel-3.png): the message when no model works. Every model was faked as missing, because Apple's is available on this Mac.

## Changed files

**New**
- `src/core/chat/models.js`: `chooseModel` (the `auto` order and the single-model settings), `NoModelError` with the quickest fix, `probeOllama` (500 ms). No `vscode` import.
- `src/core/chat/context.js`: `gatherContext`, which covers:
  - Sources, best first: the tags the last answer cited, search matches (chats, handoffs, task briefs, results, plan.json), decisions under their session's tag, and lineage neighbours (parent, task brief and result, a Lineage note).
  - Tags for each source, budget fitting, and `sanitize` plus `redactSecrets` on everything.
  - `<excerpt>` wrapping; markup inside an excerpt is defused.
- `src/core/chat/answer.js`: the system prompt, `ask`, `parseCitations` (only given tags link), `defang` (links in replies become plain text), `turnOf`.
- `src/features/chat.js`:
  - `register` (the participant and the panel's VS Code models), `registerChatCommand`, `chatFeatures`.
  - The VS Code model adapter, `historyFrom`.
  - `/ask`, `/lineage <tag>`, and the `/plan` and `/place` placeholders.
- `test/chat.test.js`: 22 tests.

**Changed**
- `src/searchView.js`:
  - Ask AI is a multi-turn thread kept in memory, with the model label, citation buttons that send back keys only, and **New chat**.
  - One question at a time.
  - The Ask button is always shown.
  - Asking clears the box.
- `src/core/search.js`: `askSessions` and its prompt are removed, now that the chat replaces it everywhere (only the panel used it). `snippet` is exported, though nothing uses it yet.
- `src/core/config.js`: `chat: {model: 'auto'}` in `DEFAULTS`, `chat` in `USER_ONLY`, `CHAT_MODELS`, normalization.
- `src/extension.js`: the `register` line, `chat.model` in `config()`, `chat.model` in the workspace-override list.
- `package.json`: `chatParticipants` (`carrycontext.chat`, with commands ask, lineage, plan and place), and the setting `carrycontext.chat.model` (machine scope).
- `test/search.test.js`: the `askSessions` tests moved to chat.test.js; the SearchView Ask AI test now covers the thread and the no-model message.
- `test/vscode/suite.js`: the two chat checks.

## Contract changes

1. **More files than the brief listed:**
   - `src/core/config.js` (the setting needs a default, normalization and user-only status).
   - `test/search.test.js` and `test/vscode/suite.js`.
   - Three edits in `src/extension.js` instead of one: the register line, plus the setting in `config()` and in the workspace-override list.
2. **`carrycontext.chat.model` is user-only** (machine scope, in `USER_ONLY`), like the summarizer, because it decides where handoff excerpts are sent. A repo can't set it.
3. **`askSessions` is gone**, replaced by the chat everywhere. The panel's Ask AI is now always shown; it used to be hidden without a summarizer.
4. **Chat prompts are always secret-redacted**, even with `redact.enabled: false`, because they may go to a model the user never chose as a summarizer (VS Code's).
5. **How sources get tags.**
   - Sessions:
     1. the handoff's `Tag` line;
     2. the graph (by session id, or the handoff node's `handoff_of`);
     3. the tag a readable chat's full id gives (the same as the graph's);
     4. the handoff's own `handoff:<file>` tag.
   - Task briefs, READMEs and plans: their `- **Tag:**` line.
   - Results: their `- **Task:**` tag.
   - `plan.json`: its `tag`.
   - Decisions: under the tag of the session that made them, else the newest handoff on their branch.
   - Store files with no tag (config.json, state.json, …) are never sent.
6. **Threads aren't written to the graph.** The brief says nothing about the conversation goes to disk, so `keys.thread(uuid)` isn't used, and a thread can't be a lineage parent. See Open issues.
7. **`/lineage <tag>` needs no model:** it renders `lineageOf` and `renderLineage` from the graph.

## Open issues

1. **Question echoes crowd out answers.** A text that quotes the question (like this brief's manual-check line, or an earlier chat that asked it) ranks first and gets the best window, and a small model repeats it (0/5 in the manual check). A fix was proposed, then declined during the session ("not right now"): move sources whose text contains the question verbatim to the end. It is **not** in the commit.
2. **Citation accuracy on small models.** Apple cited a real but wrong excerpt (cc-eaybt6 for text in cc-8583p0). Only tags of given excerpts can become links, so a citation is never invented, but it can point at the wrong one. Larger models weren't available on this machine (no Ollama, no summarizer, no Copilot in the test VS Code).
3. **Chat participants are deprecated in the Copilot harness.** VS Code's Chat Participants guide (dated 2026-12-09) says they "are not supported in the Copilot harness" and remain only for "Local harness compatibility". The user chose to build `@carrycontext` anyway. The panel chat and `vscode.lm` are unaffected.
4. **Minimum VS Code version per API used** (from the release notes; per-member versions not all confirmed). `engines` stays `^1.85.0`, and every API is checked at runtime. Raising it to `^1.91` (or `^1.95` for the picker's model) is a decision for the user.

   | API | Minimum |
   |---|---|
   | `vscode.chat.createChatParticipant`, the `chatParticipants` contribution and its `commands` | 1.91 (1.90 had it in Insiders only) |
   | `vscode.lm.selectChatModels`, `LanguageModelChat.sendRequest`, `LanguageModelChatMessage.User` | 1.91 |
   | `ChatRequest.model` (the model chosen in the Chat view) | probably 1.95, not confirmed; when it's missing the chat falls back to `vscode.lm` |
   | `ChatResponseStream.anchor`, `.reference`, `.button`, `.progress`, `ChatContext.history`, `ChatResult.metadata` | not confirmed per member; assumed 1.91 with the rest of the API |
5. **Not run on a real VS Code older than 1.91** (that needs a ~200 MB download). The older-version cases were simulated in VS Code 1.150 and in unit tests: no namespaces, and namespaces whose calls throw, as proposed APIs do. Both leave the extension running and the panel answering.
6. **The real `@carrycontext` registration isn't asserted.** No API lists participants. The suite drives the handler through `register()` in the real extension host, and the run log shows no registration error for `carrycontext.chat`.
7. **Opening the graph has a side effect.** The chat opens the lineage graph (`openGraph`). In a project with no `graph/` yet, such as this main store today, the first question runs T1's first-open import and creates `<store>/graph/`.
8. **Apple may build its helper on first use.** In `auto`, with no VS Code model and no summarizer, the first question may build the Apple helper (`status()`), which takes a few seconds.
9. **Thread tags (contract change 6).** Linking a session to a chat thread would need a `thread` node written to the graph, which would include its first question. That is a decision for later (T8 or the user).
10. **Docs and release are untouched.** CHANGELOG, README and walkthrough text for the chat and the setting are left to T6.
11. **Possible merge conflicts.** T2, T3 and T7 run in parallel and may also change `package.json`, `src/extension.js` or `src/searchView.js`.
12. **Leftover test links.** The worktree has a git-ignored `.vscode-test/` with links to the main checkout's VS Code builds. It can be deleted.
13. **The search box state is unchanged.** It still keeps what is typed in webview state (existing behaviour). Asking clears the box, so a question isn't kept there.

## Notes for dependent tasks

- **T5 (planner).** `const { registerChatCommand } = require('./features/chat')` (from `src/`).
  - `registerChatCommand('plan', (request, context, stream, token) => ChatResult)` replaces the placeholder. Disposing it brings the placeholder back.
  - `plan` is already listed under `chatParticipants` in package.json.
  - For a model: `chooseModel({ setting, lm, config, getApiKey })` from `src/core/chat/models.js` returns `{ model: { id, label, contextChars, complete({ system, prompt, token }) } }`, or throws `NoModelError` with a user-facing message. In VS Code, pass `lm: lmAdapter(vscode)` from `src/features/chat.js`.
- **T8 (placement).**
  - Use the same `chooseModel` for the optional re-ranking. It never picks a model the user's `carrycontext.chat.model` excludes.
  - `/place` goes through `registerChatCommand('place', …)`.
  - `gatherContext` (`src/core/chat/context.js`) shows how sessions, handoffs and task files map to tags without the graph.
- **T2 (resume).** Cited sessions get a `Resume <tag>` button calling `carrycontext.resumeSession` with the tag string as its only argument, and only when that command is registered. `/lineage <tag>` offers the same button for session nodes.
- **T3 (lineage view).** `/lineage <tag>` in the chat is text only (`renderLineage`). A "Show lineage" button can be added when `carrycontext.showLineage` exists.
- **T6 (integration).**
  - Document `@carrycontext`, Ask AI's thread and `carrycontext.chat.model`.
  - Decide whether to raise `engines.vscode`.
  - Consider the question-echo fix (Open issues 1) before release.
