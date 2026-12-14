// @ts-check
// Collect Results: check every task's result.md against git and the plan, and write report.md.
// For each task:
//
//   result       result.md exists (for a task that should have one) and is a task result for it
//   commits      each listed commit exists and is on the task branch (or, once the branch is
//                removed after merging, on the base branch)
//   files        the files it says it changed match `git diff <base>...<branch>`
//   acceptance   every criterion is ✅, and the result lists as many as the brief has
//   evidence     each test name quoted as evidence is found in test/, each file:line exists
//   contract     contract changes are flagged for the tasks that depend on it
//   order        no accepted task depends on one that isn't accepted
//   strays       no plan files in the task's folder or on its branch (strays.js)
//
// It only reads git and files. Nothing here runs project code: the optional Run checks is a
// button in VS Code (features/tasks.js), and checkCommands() only says what it would run.
//
// Nothing in here may import 'vscode'.
const path = require('path');
const { readText, readJson, writeFile } = require('../util');
const { git, branchExists } = require('../git');
const { expandBraces } = require('../advisor');
const { MARKERS, sections, dependents } = require('./render');
const { loadPlan, listPlans, TaskError } = require('./store');
const { parseResult } = require('./results');
const { findStrays, taskFolder } = require('./strays');

const OK = '✅';
const WARN = '⚠️';
const FAIL = '❌';
const NONE = '—';
const RANK = { [OK]: 0, [WARN]: 1, [FAIL]: 2 };
const NOT_STARTED = ['ready', 'blocked'];
const TEST_FILE = /\.(c|m)?(j|t)sx?$|\.py$|\.go$|\.rs$/;
const MAX_TEST_BYTES = 1024 * 1024;

/** @typedef {{name: string, mark: string, text: string, details?: string[]}} Check */
/** @typedef {import('./strays').Stray} Stray */
/** @typedef {{task: import('./render').PlanTask, mark: string, checks: Check[], strays: Stray[], note?: string}} TaskReport */

const worst = (marks) => marks.reduce((a, m) => (RANK[m] > RANK[a] ? m : a), OK);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (s, n = 160) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

/**
 * A git tree to read files from: the task branch, or the base when the branch is gone.
 * Caches the file list and the test files' text, since every criterion searches them.
 */
function treeReader(cwd, ref) {
  /** @type {string[] | null} */
  let files = null;
  /** @type {Map<string, string> | null} */
  let tests = null;
  const list = () => (files ??= (git(cwd, ['ls-tree', '-r', '--name-only', ref]) || '').split('\n').filter(Boolean));
  return {
    ref,
    files: list,
    has: (p) => list().includes(p) || list().some((f) => f.startsWith(p.endsWith('/') ? p : `${p}/`)),
    show: (p) => git(cwd, ['show', `${ref}:${p}`]),
    tests() {
      if (tests) return tests;
      tests = new Map();
      for (const f of list().filter((x) => /^(test|tests|spec|__tests__)\//.test(x) || /(^|\/)[^/]*\.(test|spec)\.[a-z]+$/.test(x))) {
        if (!TEST_FILE.test(f)) continue;
        const text = git(cwd, ['show', `${ref}:${f}`]);
        if (text && text.length <= MAX_TEST_BYTES) tests.set(f, text);
      }
      return tests;
    },
  };
}

/**
 * Whether `text` fits a template-literal test name ("${count} nodes lay out in under ${limit} ms"),
 * each placeholder standing for 1 to 40 characters. `partial`: `text` is a piece of a name shortened
 * with "…", so it may start and end anywhere in the template.
 */
function fitsTemplate(text, template, partial) {
  const tokens = template.split(/(\$\{[^}]*\})/).filter(Boolean).map((t) => (t.startsWith('${') ? null : t));
  const memo = new Map();
  const go = (i, k, off) => {
    // i: position in text; k: token; off: position inside a literal token
    if (i === text.length) return partial || (k === tokens.length || (k === tokens.length - 1 && tokens[k] === null && off > 0));
    if (k >= tokens.length) return false;
    const key = `${i},${k},${off}`;
    if (memo.has(key)) return memo.get(key);
    const t = tokens[k];
    let ok;
    if (t === null) ok = (off > 0 && go(i, k + 1, 0)) || (off < 40 && go(i + 1, k, off + 1));
    else ok = text[i] === t[off] && (off + 1 === t.length ? go(i + 1, k + 1, 0) : go(i + 1, k, off + 1));
    memo.set(key, ok);
    return ok;
  };
  if (!partial) return go(0, 0, 0);
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t === null ? go(0, k, 0) : [...t].some((_, off) => go(0, k, off))) return true;
  }
  return false;
}

/** Whether a quoted test name appears in the tree's test files, allowing for how quotes are escaped in source. */
function findTest(reader, name) {
  const texts = [...reader.tests().values()];
  const has = (s) => texts.some((t) => t.includes(s));
  if ([name, name.replace(/'/g, "\\'"), name.replace(/"/g, '\\"'), name.replace(/'/g, '’')].some(has)) return true;
  // Results shorten long names with "…", and quotes inside a name may be escaped in source: every
  // long enough piece must be there.
  const parts = name.split(/…|\.\.\.|["'`’‘“”\\]/).map((p) => p.trim()).filter((p) => p.length >= 8);
  if (parts.length > 0 && parts.every(has)) return true;
  // Names made from a template literal, e.g. test(`${count} nodes lay out in under ${limit} ms`).
  const templates = texts.flatMap((t) => [...t.matchAll(/`([^`\n]{0,300}\$\{[^`\n]{0,300})`/g)].map((m) => m[1]));
  const shortened = /…|\.\.\./.test(name);
  const pieces = shortened ? name.split(/…|\.\.\./).map((p) => p.trim()).filter((p) => p.length >= 4) : [name];
  return pieces.length > 0 && pieces.every((p) => templates.some((tpl) => fitsTemplate(p, tpl, shortened)));
}

/**
 * What an acceptance item's evidence names: test names in quotes, file:line, and project paths.
 * @param {string} text
 * @param {(p: string) => boolean} isTop   whether a path's first folder is in the project
 */
function evidenceOf(text, isTop) {
  const ev = text.includes('evidence:') ? text.slice(text.indexOf('evidence:')) : text;
  const names = [...ev.matchAll(/"([^"\n]{8,}?)"(?=[\s,;.)]|$)|“([^”\n]{8,}?)”/g)].map((m) => (m[1] || m[2]).trim());
  const lines = [...ev.matchAll(/(?<![\w/~.])((?:[\w.-]+\/)*[\w.-]+\.[A-Za-z]{1,6}):(\d+)(?:-\d+)?\b/g)].map((m) => ({ file: m[1], line: Number(m[2]) }));
  const paths = [...ev.matchAll(/(?<![\w/~.:])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z]{1,6})(?![\w/:]|\.\w)/g)].map((m) => m[1]).filter((p) => isTop(p) && !lines.some((l) => l.file === p));
  return { names: [...new Set(names)], lines, paths: [...new Set(paths)] };
}

/** Claimed changed files, with braces expanded and bare names put in the folder of the path before them. */
function claimedFiles(result) {
  const out = [];
  for (const p of result.changedFiles) {
    for (const f of expandBraces(p)) out.push(f.replace(/\s.*$/, ''));
  }
  // Lines like "- `src/providers/claude.js`, `codex.js`: …" name more files after the first.
  for (const line of (result.sections.get('Changed files') || '').split('\n')) {
    const lead = line.match(/^- (`[^`]+`(?:\s*,\s*`[^`]+`)+)/)?.[1];
    if (!lead) continue;
    const ticks = [...lead.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const dir = ticks[0].includes('/') ? ticks[0].slice(0, ticks[0].lastIndexOf('/') + 1) : '';
    for (const t of ticks.slice(1)) out.push(t.includes('/') ? t : `${dir}${t}`);
  }
  return [...new Set(out.filter((f) => f && !f.startsWith('.carrycontext/')))];
}

/**
 * Whether a claimed path covers a changed file: the same file, a folder (ends in "/"), or a pattern
 * with `*` (any characters but "/") or `**` (any characters at all), as in `evals/cases/*.json`.
 * @param {string} claim
 * @param {string} file
 */
function covers(claim, file) {
  if (claim === file || (claim.endsWith('/') && file.startsWith(claim))) return true;
  if (!claim.includes('*')) return false;
  // `**/` is any number of folders, including none; `**` alone any characters; `*` any characters but "/".
  const re = claim.split(/(\*\*\/|\*\*|\*)/).map((part) => (part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${re}${claim.endsWith('/') ? '.*' : '$'}`).test(file); // a pattern ending in "/" is a folder
}

/** Text compared without case, markdown emphasis, code marks or extra spaces. */
const squash = (t) => String(t).toLowerCase().replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
/** The shortest `criterion` a decision may name: shorter text would match criteria by chance. */
const MIN_CRITERION = 12;

/**
 * The decisions plan.json records for a task. A string is a note: the report shows it, and it
 * excuses nothing. `{ criterion, note }` is a decision about one acceptance criterion: an unmet
 * criterion whose text contains `criterion` counts as met by the user's decision.
 * @param {{decisions?: unknown}} task
 */
function decisionsOf(task) {
  const list = Array.isArray(task.decisions) ? task.decisions : [];
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} */
  const criteria = [];
  for (const d of list) {
    if (typeof d === 'string') notes.push(d);
    else if (d && typeof d === 'object') {
      const { criterion, note } = /** @type {{criterion?: unknown, note?: unknown}} */ (d);
      if (typeof note === 'string') notes.push(note);
      if (typeof criterion === 'string' && squash(criterion).length >= MIN_CRITERION) criteria.push(squash(criterion));
    }
  }
  return { notes, decidedFor: (/** @type {string} */ text) => criteria.some((c) => squash(text).includes(c)) };
}

/** How many acceptance criteria a brief lists. */
function briefCriteria(brief) {
  const body = brief ? sections(brief).get('Acceptance criteria') || '' : '';
  return body.split('\n').filter((l) => /^- \[[ xX]\]/.test(l)).length;
}

/**
 * Check one task.
 * @returns {TaskReport}
 */
function checkTask(cwd, entry, task, { base }) {
  const strays = findStrays(cwd, entry, task, { base });
  const strayCheck = () =>
    strays.length
      ? { name: 'strays', mark: WARN, text: `${plural(strays.length, 'plan file')} outside the store: Move to store`, details: strays.map((s) => `\`${s.shown}\`: ${s.why}${s.saved ? ' (a copy is already in the store)' : ''}`) }
      : { name: 'strays', mark: OK, text: "no plan files in the task's folder or on its branch" };
  const file = path.join(entry.dir, task.folder, 'result.md');
  const text = readText(file);
  if (text === null && (NOT_STARTED.includes(task.status) || task.status === 'superseded' || task.status === 'in-progress')) {
    const checks = strays.length ? [strayCheck()] : [];
    return { task, mark: checks.length ? WARN : NONE, checks, strays, note: task.status === 'in-progress' ? 'in progress, no result yet' : task.status === 'superseded' ? 'superseded' : 'not started' };
  }
  /** @type {Check[]} */
  const checks = [];
  if (text === null) {
    checks.push({ name: 'result', mark: FAIL, text: `no result.md, but the task is ${task.status}` });
    checks.push(orderCheck(entry, task));
    checks.push(strayCheck());
    return { task, mark: worst(checks.map((c) => c.mark)), checks, strays };
  }
  const result = parseResult(text);
  // Commits the main session recorded in plan.json count when the result lists none (e.g. work it committed itself).
  const recorded = Array.isArray(task.commits) ? task.commits.filter((c) => /^[0-9a-f]{7,40}$/.test(c)) : [];
  const commits = result.commits.length ? result.commits : recorded;
  const branchThere = !!task.branch && branchExists(cwd, task.branch);
  const ref = branchThere ? task.branch : base;
  const reader = treeReader(cwd, ref);

  // result
  const resultProblems = [];
  if (!result.marker) resultProblems.push(`doesn't start with ${MARKERS.result}`);
  if (result.task && result.task !== task.tag) resultProblems.push(`names task ${result.task}, not ${task.tag}`);
  checks.push(
    resultProblems.length
      ? { name: 'result', mark: FAIL, text: `result.md ${resultProblems.join(' and ')}` }
      : { name: 'result', mark: result.status === 'done' ? OK : result.status === 'blocked' ? FAIL : WARN, text: `result.md${result.revision > 1 ? `, revision ${result.revision}` : ''}: reported ${result.status || 'no status'}` },
  );

  // commits
  if (!commits.length) checks.push({ name: 'commits', mark: WARN, text: 'no commits listed' });
  else {
    const details = [];
    let mark = OK;
    for (const sha of commits) {
      if (git(cwd, ['cat-file', '-e', `${sha}^{commit}`]) === null) {
        mark = FAIL;
        details.push(`${sha} isn't in this repository`);
      } else if (git(cwd, ['merge-base', '--is-ancestor', sha, ref]) === null) {
        mark = FAIL;
        details.push(`${sha} isn't on ${ref}`);
      } else details.push(`${sha} is on ${ref}`);
    }
    const where = branchThere ? task.branch : `${base} (the branch ${task.branch} is gone, so after merging)`;
    const from = result.commits.length ? '' : ' (none in result.md; these are the ones plan.json records)';
    checks.push({ name: 'commits', mark, text: mark === OK ? `${plural(commits.length, 'commit')} on ${where}${from}` : details.filter((d) => d.includes("isn't")).join('; ') + from, details });
  }

  // changed files
  const claimed = claimedFiles(result);
  const actualList = branchThere
    ? (git(cwd, ['diff', '--name-only', `${base}...${task.branch}`]) || '').split('\n')
    : commits.flatMap((sha) => (git(cwd, ['show', '--name-only', '--format=', sha]) || '').split('\n'));
  const actual = new Set(actualList.filter(Boolean));
  if (!branchThere && !commits.length) checks.push({ name: 'files', mark: WARN, text: `can't compare: the branch ${task.branch} is gone and no commits are listed` });
  else if (!actual.size && !claimed.length) checks.push({ name: 'files', mark: WARN, text: 'no changed files claimed or found' });
  else {
    const missing = claimed.filter((c) => ![...actual].some((a) => covers(c, a)));
    const unlisted = [...actual].filter((a) => !claimed.some((c) => covers(c, a)) && !a.startsWith('.carrycontext/'));
    const mark = missing.length ? FAIL : unlisted.length ? WARN : OK;
    const parts = [`${plural(claimed.length, 'file')} claimed, ${actual.size} changed${branchThere ? ` in ${base}...${task.branch}` : ' by the listed commits'}`];
    if (missing.length) parts.push(`claimed but not changed: ${missing.slice(0, 8).map((m) => `\`${m}\``).join(', ')}${missing.length > 8 ? ', …' : ''}`);
    if (unlisted.length) parts.push(`changed but not listed: ${unlisted.slice(0, 8).map((m) => `\`${m}\``).join(', ')}${unlisted.length > 8 ? ', …' : ''}`);
    checks.push({ name: 'files', mark, text: parts.join('; ') });
  }

  // acceptance
  const unmet = result.acceptance.filter((a) => !a.met);
  const wanted = briefCriteria(readText(path.join(entry.dir, task.folder, 'brief.md')));
  if (!result.acceptance.length) checks.push({ name: 'acceptance', mark: FAIL, text: 'no acceptance criteria listed' });
  else if (unmet.length) {
    // A criterion that wasn't met counts as met only when plan.json records a decision that names
    // it ({ criterion, note }); a note that merely sounds related excuses nothing.
    const { notes, decidedFor } = decisionsOf(task);
    const decided = notes.map((d) => `plan.json records a decision: ${clip(d, 300)}`);
    if (unmet.every((a) => decidedFor(a.text)) && !(wanted && result.acceptance.length < wanted)) {
      const total = result.acceptance.length;
      checks.push({ name: 'acceptance', mark: OK, text: `${total - unmet.length} of ${total} met, ${unmet.length} by a decision of the user`, details: [...unmet.map((a) => clip(a.text.split('\n')[0])), ...decided] });
    } else checks.push({ name: 'acceptance', mark: FAIL, text: `${plural(unmet.length, 'criterion', 'criteria')} not met`, details: [...unmet.map((a) => clip(a.text.split('\n')[0])), ...decided] });
  }
  else if (wanted && result.acceptance.length < wanted) checks.push({ name: 'acceptance', mark: WARN, text: `all ${result.acceptance.length} listed are met, but the brief has ${wanted}` });
  else checks.push({ name: 'acceptance', mark: OK, text: `${result.acceptance.length} of ${result.acceptance.length} met` });

  // evidence
  const tops = new Set(reader.files().map((f) => f.split('/')[0]));
  const isTop = (p) => tops.has(p.split('/')[0]);
  const lost = [];
  let found = 0;
  let unchecked = 0;
  for (const item of result.acceptance.filter((a) => a.met)) {
    const ev = evidenceOf(item.text, isTop);
    if (!ev.names.length && !ev.lines.length && !ev.paths.length) {
      unchecked++;
      continue;
    }
    for (const name of ev.names) (findTest(reader, name) ? found++ : lost.push(`test "${clip(name, 100)}" isn't in ${ref}'s tests`));
    for (const { file: f, line } of ev.lines) {
      const full = f.includes('/') ? f : reader.files().filter((x) => path.posix.basename(x) === f).length === 1 ? reader.files().find((x) => path.posix.basename(x) === f) : '';
      const body = full ? reader.show(full) : null;
      if (body === null || body === undefined) lost.push(`\`${f}:${line}\`: no such file on ${ref}`);
      else if (body.split('\n').length < line) lost.push(`\`${f}:${line}\`: the file has only ${plural(body.split('\n').length, 'line')}`);
      else found++;
    }
    for (const p of ev.paths) (reader.has(p) ? found++ : lost.push(`\`${p}\` isn't on ${ref}`));
  }
  const note = unchecked ? ` (${plural(unchecked, 'criterion gives', 'criteria give')} no test name or file:line to check)` : '';
  checks.push(lost.length ? { name: 'evidence', mark: FAIL, text: `${plural(lost.length, 'piece')} of evidence not found${note}`, details: lost } : { name: 'evidence', mark: OK, text: `${plural(found, 'piece')} of evidence found${note}` });

  // contract changes
  const contract = result.contractChanges.trim();
  const needers = dependents(entry.plan, task.id);
  if (!contract || /^_?(none|no contract changes|n\/a)\b/i.test(contract)) checks.push({ name: 'contract', mark: OK, text: 'no contract changes' });
  else checks.push({ name: 'contract', mark: WARN, text: `contract changes: check them with ${needers.length ? needers.join(', ') : 'the main session'} before accepting`, details: [clip(contract.replace(/\s+/g, ' '), 400)] });

  checks.push(orderCheck(entry, task));
  checks.push(strayCheck());
  return { task, mark: worst(checks.map((c) => c.mark)), checks, strays };
}

/** An accepted task whose need isn't accepted is out of order. */
function orderCheck(entry, task) {
  const byId = new Map(entry.plan.tasks.map((t) => [t.id, t]));
  if (task.status !== 'accepted') return { name: 'order', mark: OK, text: task.needs.length ? `needs ${task.needs.join(', ')}` : 'needs nothing' };
  const early = task.needs.filter((n) => byId.get(n)?.status !== 'accepted');
  return early.length
    ? { name: 'order', mark: FAIL, text: `accepted, but ${early.map((n) => `${n} is ${byId.get(n)?.status || 'not in the plan'}`).join(', ')}` }
    : { name: 'order', mark: OK, text: task.needs.length ? `needs ${task.needs.join(', ')}, all accepted` : 'needs nothing' };
}

/**
 * Check every task of a plan.
 * @param {string} cwd
 * @param {string} planRef   id, tag or folder
 * @param {{now?: Date, base?: string}} [opts]
 */
function collect(cwd, planRef, { now = new Date(), base } = {}) {
  const entry = loadPlan(cwd, planRef);
  const b = base || entry.plan.base || 'main';
  const tasks = entry.plan.tasks.map((t) => checkTask(cwd, entry, t, { base: b }));
  const counted = tasks.filter((t) => t.mark !== NONE);
  const verdict = counted.length ? worst(counted.map((t) => t.mark)) : NONE;
  return { entry, base: b, at: now.toISOString(), tasks, verdict };
}

const VERDICT_TEXT = { [OK]: 'every result checks out', [WARN]: 'results check out, with warnings to look at', [FAIL]: 'some results need attention', [NONE]: 'no results to check yet' };

/**
 * report.md.
 * @param {ReturnType<typeof collect>} c
 */
function renderReport(c) {
  const { plan } = c.entry;
  const count = (m) => c.tasks.filter((t) => t.mark === m).length;
  const lines = [
    MARKERS.report,
    `# Report: ${plan.title}`,
    '',
    `- **Plan:** ${plan.tag} (${plan.id}), see [README.md](README.md)`,
    `- **Collected:** ${c.at}`,
    `- **Base branch:** ${c.base}`,
    `- **Verdict:** ${c.verdict} ${VERDICT_TEXT[c.verdict]} (${FAIL} ${count(FAIL)} · ${WARN} ${count(WARN)} · ${OK} ${count(OK)} · ${NONE} ${count(NONE)} not checked)`,
    '- **Checks run:** none. CarryContext only read git and the plan files; Run checks runs the validation commands, when you click it.',
    '',
    '## Summary',
    '',
    '| Task | Tag | Status | Verdict | Notes |',
    '|---|---|---|---|---|',
    ...c.tasks.map((t) => `| ${t.task.id} ${t.task.title} | ${t.task.tag} | ${t.task.status} | ${t.mark} | ${(t.note || t.checks.filter((x) => x.mark !== OK).map((x) => x.name).join(', ') || 'all checks pass').replace(/\|/g, '/')} |`),
  ];
  for (const t of c.tasks) {
    if (!t.checks.length) continue;
    lines.push('', `## ${t.task.id} ${t.task.title} ${t.mark}`, '');
    for (const x of t.checks) {
      lines.push(`- ${x.mark} **${x.name}:** ${x.text}`);
      for (const d of x.details || []) if (x.mark !== OK) lines.push(`  - ${d}`);
    }
  }
  lines.push('', '## How this was checked', '', 'Commits, changed files and evidence are read from each task branch, or from the base branch once a branch is removed after merging. Test names quoted as evidence are looked up in the test files of that tree, and `file:line` must exist there. Nothing was run.', '');
  return lines.join('\n');
}

/**
 * Collect, and write the plan's report.md.
 * @param {string} cwd
 * @param {string} planRef
 * @param {{now?: Date, base?: string}} [opts]
 */
function writeReport(cwd, planRef, opts) {
  const c = collect(cwd, planRef, opts);
  const file = path.join(c.entry.dir, 'report.md');
  writeFile(file, renderReport(c));
  return { ...c, file };
}

/** One line for a notification or the chat: the verdict and the counts. */
function summaryLine(c) {
  const by = (m) => c.tasks.filter((t) => t.mark === m).map((t) => t.task.id);
  const parts = [[FAIL, by(FAIL)], [WARN, by(WARN)], [OK, by(OK)]].filter(([, ids]) => ids.length).map(([m, ids]) => `${m} ${/** @type {string[]} */ (ids).join(' ')}`);
  return `${c.entry.plan.id}: ${c.verdict} ${VERDICT_TEXT[c.verdict]}${parts.length ? ` (${parts.join(' · ')})` : ''}`;
}

/**
 * What Run checks would run in a task's folder: carrycontext.tasks.checkCommands, else the check, test
 * and test:coverage scripts its package.json has. A derived command carries the script's raw body, so
 * the user can see exactly what it would run. Nothing is run here.
 * @param {string} folder
 * @param {string[]} [configured]
 * @returns {Array<{command: string, script?: string}>}
 */
function checkPlan(folder, configured = []) {
  if (configured.length) return configured.map((command) => ({ command }));
  const scripts = readJson(path.join(folder, 'package.json'), {})?.scripts || {};
  return ['check', 'test', 'test:coverage'].filter((s) => typeof scripts[s] === 'string').map((s) => ({ command: s === 'test' ? 'npm test' : `npm run ${s}`, script: scripts[s] }));
}

/** Just the commands of checkPlan(). */
const checkCommands = (folder, configured = []) => checkPlan(folder, configured).map((e) => e.command);

/** The plans worth collecting first: active ones, newest first. */
const activePlans = (cwd) => listPlans(cwd).filter((e) => e.plan.status !== 'done' && e.plan.status !== 'superseded').sort((a, b) => String(b.plan.created).localeCompare(String(a.plan.created)));

module.exports = { OK, WARN, FAIL, NONE, covers, decisionsOf, collect, checkTask, renderReport, writeReport, summaryLine, checkCommands, checkPlan, evidenceOf, findTest, fitsTemplate, claimedFiles, activePlans, taskFolder, TaskError };
