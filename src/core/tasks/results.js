// @ts-check
// Task results: what a task's session reports when it finishes, written as result.md in the README's
// format (render.js RESULT_FORMAT), and read back for Collect Results.
//
// reportResult() checks the report against a schema, writes result.md in the store (wherever the
// session runs), adds "## Revision N" on a later report instead of overwriting, records a
// `result_of` edge, and sets the task to done. adoptResults() does the status part for result.md
// files written by hand.
//
// Nothing in here may import 'vscode'.
const path = require('path');
const { readText, writeFile, withLock } = require('../util');
const { sanitize } = require('../sanitize');
const { redactSecrets } = require('../../security/secrets');
const { check } = require('../schema');
const { openGraph } = require('../graph/store');
const { keys } = require('../graph/tags');
const { git, currentBranch, defaultBase } = require('../git');
const { MARKERS, headerFields, sections } = require('./render');
const { TaskError, findTask, changeStatuses, listPlans } = require('./store');

const RESULT_STATUSES = ['done', 'partial', 'blocked'];
const str = (max, description) => ({ type: /** @type {const} */ ('string'), maxLength: max, description });

/** The report a task's session gives: the input of the MCP tool report_task_result. */
const RESULT_SCHEMA = {
  type: /** @type {const} */ ('object'),
  required: ['task', 'status', 'acceptance', 'validation', 'changedFiles'],
  properties: {
    task: { ...str(120, "The task's tag (cc-xxxxxx, from its brief), or <plan id>:T<n>"), minLength: 1 },
    status: { type: /** @type {const} */ ('string'), enum: RESULT_STATUSES, description: 'done, partial or blocked' },
    acceptance: {
      type: /** @type {const} */ ('array'),
      description: "Each acceptance criterion from the brief, whether it is met, and the evidence: a test name, or file:line",
      minItems: 1,
      maxItems: 60,
      items: {
        type: /** @type {const} */ ('object'),
        required: ['criterion', 'met', 'evidence'],
        properties: { criterion: { ...str(2000, 'copied from the brief'), minLength: 1 }, met: { type: /** @type {const} */ ('boolean'), description: 'true when met' }, evidence: { ...str(2000, 'test names in "quotes", or file:line; or why it is not met'), minLength: 1 } },
      },
    },
    validation: { type: /** @type {const} */ ('array'), description: 'Each validation command and its outcome, e.g. "npm test exit 0, 310 pass"', maxItems: 40, items: { ...str(1000), minLength: 1 } },
    changedFiles: {
      type: /** @type {const} */ ('array'),
      description: 'Every file the task changed, relative to the project',
      maxItems: 200,
      items: { type: /** @type {const} */ ('object'), required: ['path', 'note'], properties: { path: { ...str(300), minLength: 1 }, note: str(500, 'one line on what changed') } },
    },
    contractChanges: str(8000, 'Where this task differs from a contract in its brief, and why; or "None"'),
    openIssues: str(8000, 'Anything a later task or the user must know'),
    notes: str(8000, 'Notes for dependent tasks'),
    commits: { type: /** @type {const} */ ('array'), description: 'Leave out to list `git log <base>..<branch> --oneline`', maxItems: 100, items: { ...str(300), minLength: 1 } },
    session: str(200, 'Your provider and full session id, e.g. "claude 8f01aa46-…", if you know them'),
    model: str(100, 'Model / effort used, e.g. "Opus 5.5 / high"'),
  },
};

/**
 * @typedef {Object} ResultReport
 * @property {string} task
 * @property {'done' | 'partial' | 'blocked'} status
 * @property {{criterion: string, met: boolean, evidence: string}[]} acceptance
 * @property {string[]} validation
 * @property {{path: string, note: string}[]} changedFiles
 * @property {string} [contractChanges]
 * @property {string} [openIssues]
 * @property {string} [notes]
 * @property {string[]} [commits]
 * @property {string} [session]
 * @property {string} [model]
 */

const one = (s) => String(s).replace(/\s*\n\s*/g, ' ').trim();
const block = (s, none) => (s && s.trim() ? s.trim() : none);

/** `git log <base>..<branch> --oneline` from the folder the session runs in. */
function commitsOf(cwd, branch, base) {
  const out = branch && base ? git(cwd, ['log', '--oneline', '--no-decorate', `${base}..${branch}`]) : null;
  return out ? out.split('\n').filter(Boolean) : [];
}

/**
 * result.md's body (from the header list on), with sections at `level`.
 * @param {ResultReport} r
 * @param {{task: import('./render').PlanTask, planTag: string, branch: string, commits: string[]}} ctx
 * @param {number} level   2 for the first report, 3 inside "## Revision N"
 */
function resultBody(r, ctx, level) {
  const h = '#'.repeat(level);
  const session = r.session ? (() => {
    const [provider, id] = r.session.trim().split(/\s+/, 2);
    return id ? `${provider} \`${id.replace(/`/g, '')}\`` : one(r.session);
  })() : 'not given';
  return `- **Task:** ${ctx.task.tag} (${ctx.task.id})
- **Plan:** ${ctx.planTag}
- **Session:** ${session}
- **Model / effort used:** ${r.model ? one(r.model) : 'not given'}
- **Branch:** ${ctx.branch || 'unknown'}
- **Commits:** ${ctx.commits.length ? ctx.commits.map(one).join(', ') : 'none yet'}
- **Status:** ${r.status}

${h} Acceptance criteria
${r.acceptance.map((a) => `- ${a.met ? '✅' : '❌'} ${one(a.criterion)} (${a.met ? 'evidence: ' : ''}${one(a.evidence)})`).join('\n')}

${h} Validation
${r.validation.length ? r.validation.map((v) => `- ${one(v)}`).join('\n') : '- Not run.'}

${h} Changed files
${r.changedFiles.length ? r.changedFiles.map((f) => `- \`${one(f.path).replace(/`/g, '')}\`${f.note ? `: ${one(f.note)}` : ''}`).join('\n') : '- None.'}

${h} Contract changes
${block(r.contractChanges, 'None.')}

${h} Open issues
${block(r.openIssues, 'None.')}

${h} Notes for dependent tasks
${block(r.notes, 'None.')}
`;
}

/** Everything a report says, made safe to write: secrets redacted, personal paths shortened. */
function cleanReport(r, cwd, redact) {
  const clean = (s) => (typeof s === 'string' ? sanitize(redactSecrets(s, redact?.extraPatterns).text, { cwd, redact }).text : s);
  const deep = (v) => (Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : clean(v));
  return /** @type {ResultReport} */ (deep(r));
}

/**
 * Write a task's result.md (or its next revision), record `result_of`, and set the task to done.
 * @param {string} cwd   the folder the session runs in (a task's worktree, or the main folder)
 * @param {any} input    a ResultReport, checked here
 * @param {{redact?: any, now?: Date}} [opts]
 * @returns {{file: string, revision: number, task: import('./render').PlanTask, plan: import('./render').PlanJson, status: string, warnings: string[]}}
 */
function reportResult(cwd, input, { redact, now = new Date() } = {}) {
  const problems = check(RESULT_SCHEMA, input, 'report');
  if (problems.length) throw new TaskError(`The result wasn't written:\n- ${problems.join('\n- ')}`);
  const { entry, task } = findTask(cwd, input.task);
  if (task.status === 'superseded') throw new TaskError(`${task.id} (${task.tag}) is superseded, so it takes no results.`);
  const r = cleanReport(input, cwd, redact);
  const here = currentBranch(cwd);
  const branch = here && here === task.branch ? here : task.branch;
  const base = entry.plan.base || defaultBase(cwd) || 'main';
  const commits = r.commits?.length ? r.commits : commitsOf(cwd, branch, base);
  const file = path.join(entry.dir, task.folder, 'result.md');
  const ctx = { task, planTag: entry.plan.tag, branch, commits };
  const revision = withLock(file, () => {
    const existing = readText(file);
    if (!existing || !existing.trim()) {
      writeFile(file, `${MARKERS.result}\n# Result: ${task.id} ${task.title}\n\n${resultBody(r, ctx, 2)}`);
      return 1;
    }
    const n = revisionsOf(existing).length + 1;
    writeFile(file, `${existing.replace(/\s+$/, '')}\n\n## Revision ${n}\n\n_${now.toISOString().slice(0, 10)}_\n\n${resultBody(r, ctx, 3)}`);
    return n;
  });
  /** @type {string[]} */
  const warnings = [];
  const by = sessionTag(cwd, r.session) || task.tag;
  let status = task.status;
  if (task.status === 'accepted') warnings.push(`${task.id} is already accepted, so its status stays accepted until it is checked again.`);
  else if (task.status !== 'done') {
    status = 'done';
    warnings.push(...changeStatuses(cwd, entry, [{ id: task.id, status }], { by, text: `${task.id} done: result.md written${revision > 1 ? ` (revision ${revision})` : ''}, status ${r.status}.`, now }).warnings);
  }
  warnings.push(...recordResult(cwd, entry, task, r.session));
  return { file, revision, task: { ...task, status }, plan: entry.plan, status, warnings };
}

/** The tag of the session a report names ("claude <id>"), when the graph knows it. */
function sessionTag(cwd, session) {
  const [provider, id] = String(session || '').trim().split(/\s+/, 2);
  if (!provider || !id) return '';
  try {
    return openGraph(cwd).findBySession(provider, id)?.id || '';
  } catch {
    return '';
  }
}

/** A node for the result file, `result_of` the task (and `handoff_of` the session, when known). */
function recordResult(cwd, entry, task, session) {
  try {
    const graph = openGraph(cwd);
    const taskNode = graph.findByKey(keys.task(entry.plan.id, task.id)) || graph.getNode(task.tag);
    if (!taskNode) return [`${task.id} isn't in the lineage graph, so the result wasn't linked to it.`];
    const file = `tasks/${entry.folder}/${task.folder}/result.md`;
    const tag = sessionTag(cwd, session);
    // Not `session`: since T9 a handoff record carrying a session is folded into that session's one
    // handoff node, which would then open result.md. The handoff_of edge below still names who reported it.
    const node = graph.addNode({ kind: 'handoff', key: keys.handoff(file), attrs: { file, at: new Date().toISOString(), ...(tag ? { reportedBy: tag } : {}) }, by: 'explicit' });
    graph.addEdge({ from: node.id, to: taskNode.id, type: 'result_of', by: 'explicit' });
    if (tag) graph.addEdge({ from: node.id, to: tag, type: 'handoff_of', by: 'explicit' });
    return [];
  } catch (e) {
    return [`The result isn't linked in the lineage graph: ${e.message}`];
  }
}

// ---------------------------------------------------------------------------------------------
// Reading results

/** Each report in a result.md: the first, then each "## Revision N", as text. */
function revisionsOf(text) {
  const parts = text.split(/^## Revision (\d+)\s*$/m);
  const out = [parts[0]];
  for (let i = 1; i < parts.length; i += 2) out.push(parts[i + 1] || '');
  return out.filter((p) => p.trim());
}

/**
 * The newest report in a result.md, parsed.
 * @param {string} text
 */
function parseResult(text) {
  const revisions = revisionsOf(text);
  const latest = revisions[revisions.length - 1] || '';
  // A revision's sections are "###"; one written by hand may use "##" like the first report.
  const level = revisions.length > 1 && /^### /m.test(latest) ? 3 : 2;
  // A revision's header list has no "# Result" title above it: give headerFields() one.
  const fields = Object.fromEntries(headerFields(level === 3 ? `# r\n${latest.replace(/^\s*_[^_\n]*_\s*$/m, '')}` : latest).map((f) => [f.label, f.value]));
  const secs = sections(latest, level);
  const acceptance = acceptanceItems(secs.get('Acceptance criteria') || '');
  return {
    marker: text.startsWith(MARKERS.result),
    revision: revisions.length,
    fields,
    task: (fields.Task || '').match(/cc-[0-9a-z]{6,8}/)?.[0] || '',
    status: (fields.Status || '').split(/[\s.,;(]/)[0],
    commits: [...new Set((fields.Commits || '').match(/\b[0-9a-f]{7,40}\b/g) || [])],
    acceptance,
    changedFiles: changedFiles(secs.get('Changed files') || ''),
    contractChanges: secs.get('Contract changes') || '',
    sections: secs,
  };
}

/** Acceptance items: each "- ✅/❌ …" line and the indented lines under it. */
function acceptanceItems(body) {
  /** @type {{met: boolean, text: string}[]} */
  const items = [];
  for (const line of body.split('\n')) {
    const m = line.match(/^- (✅|❌|⚠️)\s*(.*)$/);
    if (m) items.push({ met: m[1] === '✅', text: m[2] });
    else if (items.length && /^\s+\S/.test(line)) items[items.length - 1].text += `\n${line.trim()}`;
  }
  return items;
}

/** Paths under "Changed files": the backticked path that starts each item (braces kept). */
function changedFiles(body) {
  return body
    .split('\n')
    .map((l) => l.match(/^- `([^`]+)`/)?.[1])
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => /** @type {string} */ (p).trim().replace(/^\.\//, ''));
}

/**
 * Tasks whose result.md exists but whose status doesn't say so yet (a result written by hand):
 * set them to done. Only valid result files count, and only for tasks that started.
 * @param {string} cwd
 * @param {{now?: Date}} [opts]
 * @returns {{task: string, plan: string}[]}
 */
function adoptResults(cwd, { now } = {}) {
  const adopted = [];
  for (const entry of listPlans(cwd)) {
    for (const task of entry.plan.tasks) {
      if (task.status !== 'in-progress' && task.status !== 'ready') continue;
      const text = readText(path.join(entry.dir, task.folder, 'result.md'));
      if (!text || !text.startsWith(MARKERS.result)) continue;
      const parsed = parseResult(text);
      if (parsed.task && parsed.task !== task.tag) continue; // someone else's result, misfiled
      changeStatuses(cwd, entry, [{ id: task.id, status: 'done' }], { by: task.tag, text: `${task.id} done: result.md found.`, now });
      recordResult(cwd, entry, task, undefined);
      adopted.push({ task: task.id, plan: entry.plan.id });
    }
  }
  return adopted;
}

module.exports = { RESULT_SCHEMA, RESULT_STATUSES, reportResult, parseResult, revisionsOf, acceptanceItems, changedFiles, adoptResults, commitsOf };
