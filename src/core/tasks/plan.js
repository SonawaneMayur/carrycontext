// @ts-check
// Planning: an LLM splits a goal into tasks as JSON; this file checks that JSON against a schema
// (retrying once with the problems when it fails), rejects unknown or circular `needs`, and adds
// the advisor's model, effort and reason to each task. Nothing is written here: the user reviews
// the plan first, and store.js writes it.
//
// Nothing in here may import 'vscode'.
const { check } = require('../schema');
const { advise, dependentsOf, normalizeTiers, TIERS } = require('../advisor');
const { sanitize } = require('../sanitize');
const { redactSecrets } = require('../../security/secrets');

const TASK_ID = '[A-Za-z][A-Za-z0-9]{0,11}';
const MAX_TASKS = 30;
/** A plan's JSON is long: 2 to 8 tasks with their scope and criteria. */
const ANSWER_TOKENS = 4000;
const text = (max, description) => ({ type: /** @type {const} */ ('string'), minLength: 1, maxLength: max, description });
const strings = (max, itemMax, minItems = 0) => ({ type: /** @type {const} */ ('array'), items: text(itemMax), maxItems: max, minItems });

/** One task as the planner proposes it. */
const TASK_SCHEMA = {
  type: /** @type {const} */ ('object'),
  required: ['id', 'title', 'goal', 'scope', 'outOfScope', 'files', 'needs', 'acceptance', 'validation'],
  properties: {
    id: { type: /** @type {const} */ ('string'), pattern: TASK_ID, description: 'a short id like T1: a letter, then letters or digits' },
    title: text(80),
    goal: text(2000),
    scope: strings(30, 1000, 1),
    outOfScope: strings(20, 500),
    files: strings(60, 200),
    needs: { type: /** @type {const} */ ('array'), items: { type: /** @type {const} */ ('string'), pattern: TASK_ID }, maxItems: MAX_TASKS },
    acceptance: strings(30, 1000, 1),
    validation: strings(20, 500),
    tier: { type: /** @type {const} */ ('string'), enum: TIERS },
    questions: strings(10, 500),
  },
};

/** The planner's whole answer. */
const PLAN_SCHEMA = {
  type: /** @type {const} */ ('object'),
  required: ['tasks'],
  properties: {
    title: text(100),
    goal: text(3000),
    tasks: { type: /** @type {const} */ ('array'), items: TASK_SCHEMA, minItems: 1, maxItems: MAX_TASKS },
  },
};

class PlanError extends Error {
  /** @param {string} message @param {string[]} problems */
  constructor(message, problems) {
    super(problems.length ? `${message}\n- ${problems.join('\n- ')}` : message);
    this.name = 'PlanError';
    this.problems = problems;
  }
}

/**
 * The JSON in an LLM's answer: a ```json block, or the outermost {…}.
 * @param {string} answer
 * @returns {{value?: any, error?: string}}
 */
function extractJson(answer) {
  const s = String(answer || '');
  const fenced = s.match(/```(?:json)?\s*\n([\s\S]*?)\n\s*```/);
  const candidate = fenced ? fenced[1] : s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1);
  if (!candidate.trim()) return { error: 'The answer has no JSON object in it.' };
  try {
    return { value: JSON.parse(candidate) };
  } catch (e) {
    return { error: `The JSON doesn't parse: ${e.message}.` };
  }
}

/**
 * Cycles in `needs`, each as "T1 → T2 → T1".
 * @param {{id: string, needs: string[]}[]} tasks
 */
function findCycles(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map(); // id → 1 visiting, 2 done
  /** @type {string[]} */
  const cycles = [];
  const visit = (id, trail) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) {
      cycles.push([...trail.slice(trail.indexOf(id)), id].join(' → '));
      return;
    }
    state.set(id, 1);
    // A task that needs itself is reported on its own (planProblems), not as a cycle.
    for (const n of byId.get(id)?.needs || []) if (byId.has(n) && n !== id) visit(n, [...trail, id]);
    state.set(id, 2);
  };
  for (const t of tasks) visit(t.id, []);
  return [...new Set(cycles)];
}

/**
 * Every problem with a proposed plan: schema, duplicate ids, unknown or own needs, cycles.
 * @param {any} value
 * @returns {string[]}
 */
function planProblems(value) {
  const problems = check(PLAN_SCHEMA, value, 'plan');
  if (problems.length) return problems;
  /** @type {{id: string, needs: string[]}[]} */
  const tasks = value.tasks;
  const ids = tasks.map((t) => t.id);
  const lower = ids.map((id) => id.toLowerCase());
  lower.forEach((id, i) => {
    if (lower.indexOf(id) !== i) problems.push(`Task id "${ids[i]}" is used twice (ids are compared without case, because they become folder names).`);
  });
  for (const t of tasks) {
    for (const n of t.needs) {
      if (n === t.id) problems.push(`${t.id} needs itself.`);
      else if (!ids.includes(n)) problems.push(`${t.id} needs "${n}", which isn't a task in this plan (tasks: ${ids.join(', ')}).`);
    }
  }
  for (const c of findCycles(tasks)) problems.push(`The needs go round in a circle: ${c}. A task can't wait for itself.`);
  return problems;
}

/**
 * A checked plan, or the problems as a PlanError.
 * @param {any} value
 */
function validatePlan(value) {
  const problems = planProblems(value);
  if (problems.length) throw new PlanError('The plan was rejected:', problems);
  return value;
}

const SYSTEM = `You split a software goal into tasks that separate AI coding sessions can do in parallel, each on its own git branch.
Answer with one JSON object and nothing else:
{"title": "a short plan title", "goal": "the goal in two or three sentences",
 "tasks": [{"id": "T1", "title": "2 to 5 words", "goal": "what this task achieves",
   "scope": ["what to do, one item each"], "outOfScope": ["what not to do"],
   "files": ["paths it will create or change, relative to the project"],
   "needs": ["ids of tasks that must be finished first"],
   "acceptance": ["checkable criteria, each one testable"],
   "validation": ["commands or checks that prove it works"],
   "tier": "light | standard | deep (how hard you think it is)",
   "questions": ["anything unclear that the task must find out"]}]}
Rules: ids are T1, T2, … in order. needs only name earlier tasks and never form a circle. Prefer 2 to 8 tasks.
Keep tasks independent where possible, so several can run at once. Use only file paths from the project list you are given, or new ones next to them.`;

/**
 * The planner's prompt: the goal, and what the project has, cut to fit.
 * @param {string} goal
 * @param {{files?: string[], notes?: string, maxChars?: number}} [context]
 */
function planPrompt(goal, { files = [], notes = '', maxChars = 12000 } = {}) {
  const head = `Goal:\n${goal.trim()}\n\n${notes ? `Notes:\n${notes.trim()}\n\n` : ''}Project files (some):\n`;
  let list = '';
  for (const f of files) {
    if (head.length + list.length + f.length + 2 > maxChars) break;
    list += `${f}\n`;
  }
  return `${head}${list || '(none listed)\n'}`;
}

/**
 * Ask a model for a plan; retry once with the problems when its JSON is invalid.
 * @param {Object} opts
 * @param {string} opts.goal
 * @param {{complete: (a: {system: string, prompt: string, token?: any, maxTokens?: number}) => Promise<string>, contextChars?: number}} opts.model
 * @param {string[]} [opts.files]
 * @param {string} [opts.notes]
 * @param {any} [opts.token]
 * @returns {Promise<{plan: any, attempts: number}>}
 */
async function proposePlan({ goal, model, files = [], notes = '', token }) {
  if (!goal || !goal.trim()) throw new PlanError('Say what the plan is for: /plan <goal>.', []);
  const maxChars = Math.max(2000, Math.min(12000, (model.contextChars || 12000) - SYSTEM.length - 500));
  let prompt = planPrompt(goal, { files, notes, maxChars });
  /** @type {string[]} */
  let problems = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const answer = await model.complete({ system: SYSTEM, prompt, token, maxTokens: ANSWER_TOKENS });
    const { value, error } = extractJson(answer);
    problems = error ? [error] : planProblems(value);
    if (!problems.length) return { plan: value, attempts: attempt };
    prompt = `${planPrompt(goal, { files, notes, maxChars: maxChars - 2000 })}\nYour previous answer was rejected:\n- ${problems.join('\n- ')}\nAnswer again with the whole corrected JSON object only.`;
  }
  throw new PlanError('The planner gave an invalid plan twice:', problems);
}

/**
 * Text from an LLM, made safe to write: secrets redacted (always, like the chat), personal paths shortened.
 * @param {string} cwd
 * @param {{enabled?: boolean, extraPatterns?: string[]}} [redact]
 */
const cleaner = (cwd, redact) => (/** @type {string} */ s) => sanitize(redactSecrets(String(s), redact?.extraPatterns).text, { cwd, redact }).text.trim();

/**
 * Slug for folder and branch names, as handoff.js makes them.
 * @param {string} s
 * @param {number} [max]
 */
function slug(s, max = 40) {
  const out = String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (out.length <= max) return out || 'untitled';
  return out.slice(0, max).replace(/-[^-]*$/, '') || out.slice(0, max);
}

/**
 * A checked proposal, cleaned and advised: each task with its model, effort, tier and reason.
 * @param {any} proposal       passed validatePlan
 * @param {{cwd: string, redact?: any, tiers?: any, provider?: string}} opts
 */
function preparePlan(proposal, { cwd, redact, tiers, provider = 'claude' }) {
  const clean = cleaner(cwd, redact);
  const cleanAll = (items) => (items || []).map(clean).filter(Boolean);
  const tierMap = normalizeTiers(tiers);
  const counts = dependentsOf(proposal.tasks);
  const tasks = proposal.tasks.map((t) => {
    const detail = { goal: clean(t.goal), scope: cleanAll(t.scope), outOfScope: cleanAll(t.outOfScope), files: cleanAll(t.files), acceptance: cleanAll(t.acceptance), validation: cleanAll(t.validation), questions: cleanAll(t.questions) };
    const advice = advise({ title: t.title, ...detail }, { dependents: counts.get(t.id) || 0, suggested: t.tier, provider, tiers: tierMap });
    return { id: t.id, title: clean(t.title), needs: [...new Set(/** @type {string[]} */ (t.needs))], detail, advice, suggested: t.tier };
  });
  const title = clean(proposal.title || '') || tasks[0]?.title || 'Plan';
  return { title, goal: clean(proposal.goal || ''), tasks };
}

/**
 * A plan's review text: what Write plan would write, before anything is.
 * @param {ReturnType<typeof preparePlan>} prepared
 * @param {{parent?: {tag: string, title?: string}}} [opts]
 */
function reviewText(prepared, { parent } = {}) {
  const lines = [`# Proposed plan: ${prepared.title}`, '', prepared.goal || '', ''];
  if (parent) lines.push(`Continues ${parent.tag}${parent.title ? ` · ${parent.title}` : ''} (the most recent chat on this branch).`, '');
  lines.push('| Task | Needs | Model / effort | Why |', '|---|---|---|---|');
  for (const t of prepared.tasks) {
    const model = t.advice.model ? `${t.advice.model} / ${t.advice.effort}` : `${t.advice.tier} (no model set)`;
    lines.push(`| ${t.id} ${t.title.replace(/\|/g, '/')} | ${t.needs.join(' ') || 'none'} | ${model} | ${t.advice.reason.replace(/\|/g, '/')} |`);
  }
  for (const t of prepared.tasks) {
    lines.push('', `## ${t.id} ${t.title}`, '', t.detail.goal, '', '**Scope**', ...t.detail.scope.map((s) => `- ${s}`), '', '**Acceptance**', ...t.detail.acceptance.map((s) => `- ${s}`));
    if (t.detail.files.length) lines.push('', `**Files:** ${t.detail.files.map((f) => `\`${f}\``).join(', ')}`);
    if (t.advice.note) lines.push('', `_${t.advice.note}_`);
  }
  lines.push('', 'Nothing has been written yet.');
  return lines.join('\n');
}

/** The proposal as JSON a person can edit and give back. */
const editableJson = (prepared) =>
  JSON.stringify(
    {
      title: prepared.title,
      goal: prepared.goal,
      tasks: prepared.tasks.map((t) => ({ id: t.id, title: t.title, ...t.detail, questions: t.detail.questions?.length ? t.detail.questions : undefined, needs: t.needs, tier: t.suggested })),
    },
    null,
    2,
  );

module.exports = { TASK_SCHEMA, PLAN_SCHEMA, TASK_ID, SYSTEM, PlanError, extractJson, findCycles, planProblems, validatePlan, planPrompt, proposePlan, preparePlan, reviewText, editableJson, cleaner, slug };
