# Handoff evals

Unit tests (`npm test`) check that the code does what it says. These evals check that the
**handoff is useful** to the next assistant: does it name the right goal and next step, keep real
decisions and drop noise, list the right files, and leak no secrets?

```sh
npm run eval                      # heuristic summarizer, compared with baseline.json
npm run eval -- --save            # accept the current scores as the new baseline
npm run eval -- --llm anthropic   # score an LLM summarizer (key from ANTHROPIC_API_KEY, OPENAI_API_KEY, ...)
npm run eval -- --case secrets    # only matching cases
npm run eval -- --verbose         # print each handoff
```

The run exits with code 1 when a check that passed in the baseline fails now. That's a regression.

## Workflow

1. Run `npm run eval` before changing the summarizer, the prompt or a provider adapter.
2. Make the change and run it again. Look for ↑ and ↓ in the table.
3. If the scores went up and nothing went down, run `npm run eval -- --save` and commit `baseline.json` with the change.

Each summarizer keeps its own baseline, so `--llm openai` and `--llm anthropic` can be compared.

## Cases

`cases/*.json` are made-up sessions that reproduce real failures. Each holds normalized
messages (see `src/providers/types.js`), an optional previous handoff (`prev`) and `expect`:

| Check | Expectation | Passes when |
| --- | --- | --- |
| `description`, `goal`, `current state`, `next steps`, `open tasks`, `files` | `{ "any": [], "all": [], "none": [] }` | that section mentions any / all / none of the words (case-insensitive) |
| `decisions kept` | `["text", ...]` | each text is in Key decisions |
| `decisions noise` | `["text", ...]` | none of them is in Key decisions |
| `no secrets` | `["github-token", ...]` | none of those keys from `test/helpers/fakeSecrets.js` appears, even with its punctuation stripped |
| `size` | number (default 12000) | the handoff is at most that many characters |

Write secrets as `{{secret:github-token}}` so no real-looking key is ever committed.
A "next steps" section that holds only the "Continue from the most recent request" placeholder always fails.

Put cases made from your own sessions in `cases.local/`. It's gitignored, because real transcripts hold private text.

## Placement evals

`npm run eval:placement` checks where new chats are placed in the lineage (`src/core/placement/score.js`), not the handoff.

```sh
npm run eval:placement                      # made-up cases, compared with evals/placement/baseline.json
npm run eval:placement -- --save            # accept the current scores as the new baseline
npm run eval:placement -- --case worktrees  # only matching cases
npm run eval:placement -- --verbose         # every chat: the truth, the top 3 and their reasons
```

Each case in `placement/cases/*.json` is a made-up project: its tasks, and its sessions with times, branch, folder, title, goal, files, first request and the true placement (`parent`: a session or task id, or `null` for a new thread). `{{resume:s1}}` and `{{tag:T1}}` in a first request become a resume prompt or a pasted Tag line; `injected` names a session whose handoff the SessionStart hook loaded. For each chat, its own links are hidden and the scorer places it. Sessions on a task's branch keep T1's automatic link to the task, as saving their handoffs would make it.

| Metric | Over | Target |
| --- | --- | --- |
| precision@1 | chats with a parent: the first suggestion (or the tag's target) is right | ≥ 0.8 |
| recall@3 | chats with a parent: the right one is among the 3 shown | |
| auto-link precision | every automatic link (a tag, or a score at or above 0.9 with no rival): it is right; one for a new thread is wrong | ≥ 0.95 |

The run exits with code 1 when a target is missed or a metric falls below the baseline. Cases from your own sessions go in `cases.local/placement/` (git-ignored) and stay out of the baseline.
