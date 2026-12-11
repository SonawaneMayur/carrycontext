// @ts-check
// The text of a plan's files, in format v1: README.md, plan.json, T*/brief.md, a task's starting
// handoff and the message that starts it. The reference is .carrycontext/tasks/lineage-2026-12 (a
// copy is in test/fixtures/tasks/): the same marker comments, header fields and sections, so a
// plan CarryContext writes reads like the one written by hand, and both are read the same way.
//
// Also the reader for these files: their header fields, their sections, and their outline (what
// the format test compares). Pure: no disk, no git, no 'vscode'.

const PLAN_FORMAT = 'carrycontext-plan/1';
const MARKERS = {
  plan: '<!-- carrycontext:plan v1 -->',
  task: '<!-- carrycontext:task v1 -->',
  result: '<!-- carrycontext:task-result v1 -->',
  report: '<!-- carrycontext:task-report v1 -->',
};
const STATUSES = /** @type {const} */ (['ready', 'blocked', 'in-progress', 'done', 'accepted', 'superseded']);
/** A task counts as started from these on: its brief is then append-only. */
const STARTED = ['in-progress', 'done', 'accepted', 'superseded'];

/** T1's tag scheme, as plan.json records it (docs/LINEAGE.md). */
const TAG_SCHEME = {
  format: 'cc-<6 chars>',
  alphabet: '0123456789abcdefghjkmnpqrstvwxyz',
  alphabetName: 'Crockford base32, lowercase (no i, l, o, u)',
  char: 'alphabet[sha256(key)[i] % 32] for i = 0..5',
  keys: { session: '<provider>:<full session id>', plan: 'plan:<plan id>', task: 'task:<plan id>:<task id>', thread: 'thread:<uuid>', external: 'external:<url or uuid>' },
  onCollision: 'lengthen to 8 chars for the newer node only; existing tags never change',
};

/**
 * @typedef {Object} PlanTask   a task as plan.json keeps it
 * @property {string} id
 * @property {string} tag
 * @property {string} title
 * @property {string} folder
 * @property {string} branch
 * @property {string} model
 * @property {string} effort
 * @property {string} [cliModel]   the model id the Claude CLI takes (--model), when the advisor knows it
 * @property {string} [tier]
 * @property {string} [reason]
 * @property {string[]} needs
 * @property {string} status
 * @property {string} [worktree]
 * @property {string} [startedFrom]
 *
 * @typedef {Object} PlanParent
 * @property {string} tag
 * @property {'session'} kind
 * @property {string} provider
 * @property {string} sessionId
 * @property {string} [branch]
 * @property {string} [title]
 *
 * @typedef {Object} PlanJson
 * @property {string} format
 * @property {string} id
 * @property {string} tag
 * @property {string} title
 * @property {string} [goal]
 * @property {string} created
 * @property {string} status
 * @property {string} [base]
 * @property {PlanParent} [parent]
 * @property {PlanTask[]} tasks
 * @property {{date: string, by: string, text: string}[]} updates
 *
 * @typedef {Object} TaskDetail   what a brief says beyond plan.json (from the planner)
 * @property {string} goal
 * @property {string[]} scope
 * @property {string[]} outOfScope
 * @property {string[]} files
 * @property {string[]} acceptance
 * @property {string[]} validation
 *
 * @typedef {{store: string, planDir: string}} Where   absolute paths: the shared store, and this plan's folder in it
 */

const list = (items, none = '_None._') => (items.length ? items.map((s) => `- ${s}`).join('\n') : none);
const numbered = (items, none = '_None._') => (items.length ? items.map((s, i) => `${i + 1}. ${s}`).join('\n') : none);
const and = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const modelLine = (t) => (t.model ? `${t.model} / ${t.effort}` : 'not set');
const sid = (p) => (p ? `${p.provider} \`${p.sessionId}\`` : '');

/** Tasks in the order they can run: each wave needs only earlier waves. */
function waves(/** @type {{id: string, needs: string[]}[]} */ tasks) {
  const done = new Set();
  const out = [];
  let left = tasks.slice();
  while (left.length) {
    const wave = left.filter((t) => t.needs.every((n) => done.has(n)));
    if (!wave.length) break; // a cycle: plan.js rejects these before anything is rendered
    out.push(wave.map((t) => t.id));
    for (const t of wave) done.add(t.id);
    left = left.filter((t) => !done.has(t.id));
  }
  return out;
}

/** Who needs this task. */
const dependents = (plan, id) => plan.tasks.filter((t) => t.needs.includes(id)).map((t) => t.id);

/** The plan's lineage as a tree, like the README of lineage-2026-12. */
function lineageTree(plan) {
  const width = Math.max(30, ...plan.tasks.map((t) => `${t.id} ${t.title}`.length + 2));
  const lines = [];
  const p = plan.parent;
  const indent = p ? '    ' : '';
  if (p) lines.push(`${p.tag}  planning session · ${p.provider} ${p.sessionId.slice(0, 8)}… · ${p.branch || 'no branch'}`, `└── ${plan.tag}  plan: ${plan.id}`);
  else lines.push(`${plan.tag}  plan: ${plan.id}`);
  plan.tasks.forEach((t, i) => {
    const name = `${t.id} ${t.title} `;
    lines.push(`${indent}${i === plan.tasks.length - 1 ? '└──' : '├──'} ${t.tag}  ${name}${'·'.repeat(Math.max(3, width - name.length))} needs: ${t.needs.join(' ') || 'none'}`);
  });
  return lines.join('\n');
}

function mermaid(plan) {
  const label = (s) => s.replace(/["[\]{}()|<>]/g, ' ').replace(/\s+/g, ' ').trim();
  const lines = ['graph LR'];
  if (plan.parent) lines.push(`  P[${plan.parent.tag} planning session] --> PL[${plan.tag} plan]`);
  for (const t of plan.tasks) {
    const node = `${t.id}[${t.id} ${label(t.title)}]`;
    if (!t.needs.length) lines.push(`  PL${plan.parent ? '' : `[${plan.tag} plan]`} --> ${node}`);
    for (const n of t.needs) lines.push(`  ${n} --> ${node}`);
  }
  return lines.join('\n');
}

/** The message that starts a task's session. It names the store's absolute paths, so a session never chooses where plan files go. */
function startMessage(plan, task, where) {
  const dir = where.planDir;
  return `Read \`${dir}/README.md\`, then \`${dir}/${task.folder}/brief.md\`, and do that task. This plan's files live only in the main checkout's store: read and write them only under \`${dir}/\`. Don't create .carrycontext/tasks in your own folder, and don't commit result.md to git. Finish by calling CarryContext's \`report_task_result\` tool with task \`${task.tag}\`, or by writing \`${dir}/${task.folder}/result.md\` as the README's result format describes.`;
}

const RESULT_FORMAT = (store) => `Every task finishes with \`T<n>-…/result.md\` in this format. A task isn't \`done\` without it. The easiest way is CarryContext's MCP tool \`report_task_result\`: it checks the input, writes the file in the store (\`${store}\`) whatever folder the session runs in, and adds \`## Revision N\` on a later run.

\`\`\`markdown
${MARKERS.result}
# Result: T<n> <title>

- **Task:** cc-xxxxxx (T<n>)
- **Plan:** cc-xxxxxx
- **Session:** <provider> \`<full session id>\`
- **Model / effort used:** <model> / <effort>
- **Branch:** feature/T<n>-…
- **Commits:** <sha> <subject>, … (as listed by \`git log main..HEAD --oneline\`)
- **Status:** done | partial | blocked

## Acceptance criteria
- ✅ <criterion, copied from the brief> (evidence: <test name>, or <file:line>)
- ❌ <criterion> (why, and what is missing)

## Validation
- <command> exit 0, and its summary line

## Changed files
- \`path\`: one line on what changed

## Contract changes
None, or each place this task differs from a contract in its brief, with the reason.

## Open issues
Anything a later task or the user must know.

## Notes for dependent tasks
What a later task should know before building on this.
\`\`\``;

/**
 * README.md for a plan.
 * @param {PlanJson} plan
 * @param {Where} where
 */
function renderReadme(plan, where) {
  const order = waves(plan.tasks);
  const rows = plan.tasks.map((t) => `| ${t.id} ${t.title} | ${t.tag} | [${t.folder}](${t.folder}/brief.md) | ${modelLine(t)} | ${t.needs.join(' ') || 'none'} | ${t.status} |`);
  const example = plan.tasks[0];
  const p = plan.parent;
  return `${MARKERS.plan}
# Plan: ${plan.title}

- **Tag:** ${plan.tag}
- **Plan ID:** ${plan.id}
- **Parent:** ${p ? `${p.tag} (the ${p.provider} session \`${p.sessionId}\`)` : 'none (planned from VS Code)'}
- **Resume planning session:** ${p ? (p.provider === 'claude' ? `\`claude --resume ${p.sessionId}\`` : `CarryContext: Resume Session with ${p.tag}`) : 'none'}
- **Created:** ${plan.created}
- **Status:** ${plan.status}
- **Machine-readable copy:** [plan.json](plan.json). If this file and plan.json disagree, plan.json is correct.

## Goal

${plan.goal || plan.title}

## Lineage

\`\`\`
${lineageTree(plan)}
\`\`\`

\`\`\`mermaid
${mermaid(plan)}
\`\`\`

## Tasks

| Task | Tag | Folder | Model / effort | Needs | Status |
|---|---|---|---|---|---|
${rows.join('\n')}

Model and effort come from CarryContext's advisor (rules only): each brief's header says why.

**Status values:**

| Status | Meaning |
|---|---|
| \`ready\` | Its dependencies are accepted, so it can start. |
| \`blocked\` | Waiting on a dependency. |
| \`in-progress\` | A session is working on it. |
| \`done\` | Its session wrote \`result.md\`. |
| \`accepted\` | Main checked the result and merged the branch. |
| \`superseded\` | Replaced by another task. The brief names which one. |

**Order:**
${order.map((w, i) => `${i + 1}. ${w.length === 1 ? w[0] : `${and(w)}, in parallel`}`).join('\n')}

## How to run a task

1. Check that every task in its **Needs** list is \`accepted\` and merged into \`${plan.base || 'main'}\`.
2. Run **CarryContext: Start Task…** and pick the task. It creates the task's branch in its own folder, seeds its handoff with the brief, opens a new window, marks the task \`in-progress\` and shows the recommended model and effort.
3. In the new window, switch to that model and effort (in Claude Code, use \`/model\`), unless \`carrycontext.tasks.passModel\` passed them for you.
4. Give the assistant the message Start Task copied to your clipboard. For ${example ? example.id : 'a task'}, it is:
   > ${example ? startMessage(plan, example, where) : ''}

   **Why full paths:** a task's folder (a git worktree) has its own small \`.carrycontext/\` with **no \`tasks/\` folder**. A relative path from there points at nothing, and a \`result.md\` written there would be git-ignored, invisible to Collect Results, and deleted with the folder.

## Result format (\`result.md\`, written by the task's session)

${RESULT_FORMAT(where.store)}

## How main accepts a result

A task is \`accepted\` only after the main session checks all of the following. **CarryContext: Collect Task Results** does steps 1, 2, 4 and 6 and writes [report.md](report.md); it runs nothing unless you click **Run checks**.

1. Each commit listed in \`result.md\` exists on the task branch, and the changed files match what git shows.
2. Each acceptance criterion is ✅ and its evidence is real: the test exists, the line exists.
3. The validation commands pass when main runs them itself on the task branch.
4. Any contract change is acceptable to the tasks that depend on it. If not, the task goes back.
5. After the merge (which needs the user's approval), **CarryContext: Accept Task** sets the status to \`accepted\` in plan.json, here, and in the brief. Tasks whose dependencies are all accepted now become \`ready\`.
6. **Before the task's folder is removed,** search the folder (including its git-ignored \`.carrycontext/\`) and its branch for any \`result.md\` or other plan files written in the wrong place, and move them into this store. **CarryContext: Remove Task Folder…** refuses while any remain.

## Upkeep rules

These rules keep the plan readable from any one file and in lineage order.

1. **Every file names its own tag, the plan tag and its parent.** Start from any brief or result and you can reach the rest.
2. **Briefs are append-only once a task starts.** Changes go into the brief's \`## Updates\` section with the date, who made them (a session tag or "user") and why. Earlier text is never rewritten.
3. **plan.json holds the status.** CarryContext mirrors status changes into the table above and the brief's header in the same edit.
4. **Only the task's own session writes \`result.md\`.** A second attempt adds \`## Revision 2\` below the first. Nothing is deleted.
5. **Tasks are never deleted.** A task that's replaced gets status \`superseded\`, with \`Superseded by: cc-xxxxxx\`.
6. **Tags never change.** The scheme is in plan.json (\`tagScheme\`).
7. **The lineage graph has this plan:** CarryContext added the plan, its tasks and their edges when it wrote these files, so the plan can be browsed in the lineage view.

## Updates

${plan.updates.map(updateLine).join('\n')}
`;
}

const updateLine = (u) => `- ${u.date} · ${u.by} · ${u.text}`;

/**
 * A task's brief.
 * @param {PlanJson} plan
 * @param {PlanTask} task
 * @param {TaskDetail} detail
 * @param {Where} where
 * @param {{date: string, by: string}} written
 */
function renderBrief(plan, task, detail, where, written) {
  const p = plan.parent;
  const unblocks = dependents(plan, task.id);
  const needs = task.needs.length ? `${and(task.needs)} accepted. Read their \`result.md\` files first.` : 'none';
  const base = plan.base || 'main';
  return `${MARKERS.task}
# Task ${task.id}: ${task.title}

- **Tag:** ${task.tag}
- **Plan:** ${plan.tag} (${plan.id}), see [../README.md](../README.md)
- **Parent:** ${p ? `${p.tag} (planning session, ${sid(p)})` : `${plan.tag} (the plan)`}
- **Needs:** ${needs}
- **Unblocks:** ${unblocks.join(', ') || 'nothing yet'}
- **Branch:** ${task.branch} (from \`${base}\`${task.needs.length ? ` after ${and(task.needs)} ${task.needs.length === 1 ? 'is' : 'are'} merged` : ''})
- **Model / effort:** ${modelLine(task)}.${task.reason ? ` ${task.reason}` : ''}
- **Status:** ${task.status}

## Goal

${detail.goal}

## Background

- Part of the plan **${plan.title}**: ${plan.goal || plan.title}
- This brief was drafted by an LLM from that goal and reviewed before it was written. Check what it says against the code before relying on it.

## Scope

${numbered(detail.scope)}

## Out of scope

${list(detail.outOfScope)}

## Files

${list(detail.files.map((f) => `\`${f.replace(/`/g, '')}\``), '_Not listed._')}

## Acceptance criteria

${detail.acceptance.length ? detail.acceptance.map((a) => `- [ ] ${a}`).join('\n') : '_None listed._'}

## Validation

${list(detail.validation.map((v) => (/^[\w:./ -]+$/.test(v) && /^(npm|node|npx|yarn|pnpm|make|go|cargo|pytest|python)\b/.test(v) ? `\`${v}\`` : v)), '_None listed._')}

## Gotchas

- Task and plan IDs end up in branch and folder names, so keep them short.
- Plan files live only in the main checkout's store: \`${where.planDir}/\`. Never create \`.carrycontext/tasks\` in the task's folder.
- Ask the user before every git action.

## Result

Call CarryContext's \`report_task_result\` tool with task \`${task.tag}\`, or write \`${where.planDir}/${task.folder}/result.md\` in the README's format.

## Updates

${updateLine({ ...written, text: 'Brief written.' })}
`;
}

/** plan.json's text. */
const renderPlanJson = (/** @type {PlanJson} */ plan) => `${JSON.stringify(plan, null, 2)}\n`;

// ---------------------------------------------------------------------------------------------
// Reading these files

/** Lines outside ``` fences, with their index. */
function unfenced(text) {
  const out = [];
  let fence = '';
  text.split('\n').forEach((line, i) => {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) fence = m[1];
      else if (m[1][0] === fence[0] && m[1].length >= fence.length) fence = '';
      return;
    }
    if (!fence) out.push({ line, i });
  });
  return out;
}

/** "Validation (run these…)" → "Validation": the name without its note. */
const sectionName = (heading) => heading.replace(/\s*\(.*\)\s*$/, '').trim();

/**
 * The `- **Label:** value` lines right under the title, in order.
 * @param {string} text
 * @returns {{label: string, value: string}[]}
 */
function headerFields(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^# /.test(l));
  const out = [];
  let begun = false;
  for (const line of lines.slice(start + 1)) {
    const m = line.match(/^- \*\*([^*]+?):\*\*\s?(.*)$/);
    if (m) {
      begun = true;
      out.push({ label: m[1], value: m[2].trim() });
    } else if (begun && !/^\s+\S/.test(line)) break; // indented lines continue a field
    else if (!begun && /^## /.test(line)) break;
  }
  return out;
}

const field = (text, label) => headerFields(text).find((f) => f.label === label)?.value;

/**
 * Sections at one heading level, outside code fences: name → body.
 * @param {string} text
 * @param {number} [level]
 * @returns {Map<string, string>}
 */
function sections(text, level = 2) {
  const lines = text.split('\n');
  const mark = `${'#'.repeat(level)} `;
  const heads = unfenced(text).filter(({ line }) => line.startsWith(mark));
  const out = new Map();
  heads.forEach((h, k) => {
    const end = k + 1 < heads.length ? heads[k + 1].i : nextHigher(lines, h.i, level);
    out.set(sectionName(h.line.slice(mark.length)), lines.slice(h.i + 1, end).join('\n').trim());
  });
  return out;
}

/** Where a section ends when no heading of its level follows: at the next higher heading, outside fences. */
function nextHigher(lines, from, level) {
  const higher = unfenced(lines.join('\n')).find(({ line, i }) => i > from && /^#{1,6} /.test(line) && line.indexOf(' ') < level);
  return higher ? higher.i : lines.length;
}

/**
 * What the format test compares: the marker, the title's form, the header labels and the section
 * names in order. Plan-specific header fields (any after the standard ones) and notes in headings are left out.
 * @param {string} text
 * @param {string[]} [labels]   keep only these header labels (the standard ones for the file's kind)
 */
function outline(text, labels) {
  const first = text.split('\n')[0];
  const title = text.split('\n').find((l) => /^# /.test(l)) || '';
  const fields = headerFields(text).map((f) => f.label);
  return {
    marker: first.startsWith('<!-- carrycontext:') ? first : '',
    title: title.replace(/^# (\w+)\b.*$/, '$1'),
    fields: labels ? fields.filter((l) => labels.includes(l)) : fields,
    sections: unfenced(text)
      .filter(({ line }) => /^## /.test(line))
      .map(({ line }) => sectionName(line.slice(3))),
  };
}

const README_FIELDS = ['Tag', 'Plan ID', 'Parent', 'Resume planning session', 'Created', 'Status', 'Machine-readable copy'];
const BRIEF_FIELDS = ['Tag', 'Plan', 'Parent', 'Needs', 'Unblocks', 'Branch', 'Model / effort', 'Status'];
const RESULT_FIELDS = ['Task', 'Plan', 'Session', 'Model / effort used', 'Branch', 'Commits', 'Status'];

module.exports = {
  PLAN_FORMAT,
  MARKERS,
  STATUSES,
  STARTED,
  TAG_SCHEME,
  README_FIELDS,
  BRIEF_FIELDS,
  RESULT_FIELDS,
  RESULT_FORMAT,
  renderReadme,
  renderBrief,
  renderPlanJson,
  startMessage,
  updateLine,
  waves,
  dependents,
  headerFields,
  field,
  sections,
  outline,
  unfenced,
};
