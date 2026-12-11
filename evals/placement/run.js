#!/usr/bin/env node
// Placement evals: backtest the scorer (src/core/placement/score.js) on stores whose lineage is
// known. Each chat's own links are hidden, the scorer is asked where it belongs, and the answer is
// checked against the truth. See evals/README.md ("Placement evals").
//
//   npm run eval:placement                    made-up cases, compared with evals/placement/baseline.json
//   npm run eval:placement -- --save          also save the scores as the new baseline
//   npm run eval:placement -- --case worktree only cases whose file name contains "worktree"
//   npm run eval:placement -- --verbose       every chat: the truth, the top 3 and the reasons
//
// Metrics, over chats that have a known parent: precision@1 (the first suggestion is right) and
// recall@3 (the right one is among the 3 shown). Over every chat: auto-link precision, the share of
// automatic links (a tag, or a score at or above the threshold) that are right; a chat with no
// parent that gets an automatic link counts as wrong. Targets: precision@1 ≥ 0.8, auto ≥ 0.95.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = __dirname;
// Cases from real sessions stay on this computer: evals/cases.local/ is git-ignored.
const CASE_DIRS = [path.join(DIR, 'cases'), path.join(DIR, '..', 'cases.local', 'placement')];
const BASELINE = path.join(DIR, 'baseline.json');
const TARGETS = { precisionAt1: 0.8, autoPrecision: 0.95 };
const THRESHOLD = 0.9;

// Every store is built in a temporary home, so nothing here touches real data.
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carrycontext-placement-eval-')));
process.env.HOME = path.join(TMP, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
const { openGraph } = require('../../src/core/graph/store');
const { keys } = require('../../src/core/graph/tags');
const { linkBranch, linkFiles, resumeLine, BRANCH_TASK_CONFIDENCE } = require('../../src/core/graph/lineage');
const { scoreChat } = require('../../src/core/placement/score');

/**
 * A case: a project's tasks and sessions, each session with its true placement.
 * @typedef {{id: string, title?: string, branch?: string, folder?: string, status?: string}} CaseTask
 * @typedef {Object} CaseSession
 * @property {string} id
 * @property {string} start          ISO time of its first message
 * @property {string} end            of its last
 * @property {string} [branch]
 * @property {string} [folder]       '.' by default
 * @property {string} [title]
 * @property {string} [goal]         what its handoff says (the text signal reads it)
 * @property {string[]} [files]      files it touched
 * @property {string} first          its first request; {{resume:s1}} and {{tag:T1}} become a resume prompt or a pasted Tag line
 * @property {string} [injected]     a session whose handoff the SessionStart hook loaded into it
 * @property {string | null} parent  the truth: a session or task id it continues or is part of, or null for a new thread
 */

function loadCases(filter) {
  return CASE_DIRS.filter((d) => fs.existsSync(d))
    .flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => path.join(d, f)))
    .filter((f) => !filter || path.basename(f).includes(filter))
    .map((file) => ({ ...JSON.parse(fs.readFileSync(file, 'utf8')), name: path.basename(file, '.json'), local: !file.startsWith(path.join(DIR, 'cases')) }));
}

let projects = 0;

/**
 * The case's store with every link, except `hide`'s own: its placement is what is being guessed.
 * Sessions on a task's branch get T1's automatic link to it, as saving their handoff would.
 */
function build(c, hide) {
  const cwd = path.join(process.env.HOME, 'projects', `p${++projects}`);
  fs.mkdirSync(cwd, { recursive: true });
  const graph = openGraph(cwd, { backfill: false });
  const ids = new Map();
  const plan = graph.addNode({ kind: 'plan', key: keys.plan(`plan-${c.name}`), attrs: { planId: `plan-${c.name}`, title: c.about, folder: `tasks/plan-${c.name}` }, by: 'import' });
  for (const t of c.tasks || []) {
    const node = graph.addNode({
      kind: 'task',
      key: keys.task(`plan-${c.name}`, t.id),
      attrs: { plan: plan.id, taskId: t.id, title: t.title, branch: t.branch, status: t.status || 'ready', folder: `tasks/plan-${c.name}/${t.folder || t.id}` },
      by: 'import',
    });
    graph.addEdge({ from: node.id, to: plan.id, type: 'part_of', by: 'import' });
    ids.set(t.id, node.id);
  }
  const texts = new Map();
  for (const s of c.sessions) {
    const node = graph.addNode({
      kind: 'session',
      key: keys.session('claude', `${c.name}-${s.id}`),
      attrs: { provider: 'claude', sessionId: `${c.name}-${s.id}`, title: s.title || s.first.slice(0, 60), branch: s.branch, folder: s.folder || '.', firstAt: s.start, lastAt: s.end },
    });
    ids.set(s.id, node.id);
    if (s.branch) linkBranch(graph, node.id, s.branch, 'auto');
    linkFiles(graph, node.id, s.files || [], 'auto');
    texts.set(node.id, [s.title, s.goal].filter(Boolean).join('\n'));
  }
  for (const t of c.tasks || []) texts.set(ids.get(t.id), [t.id, t.title].filter(Boolean).join(' '));
  for (const s of c.sessions) {
    const from = ids.get(s.id);
    const task = (c.tasks || []).find((t) => t.branch && t.branch === s.branch && t.status !== 'superseded');
    if (s.id === hide) {
      if (task && s.parent !== task.id) graph.addEdge({ from, to: ids.get(task.id), type: 'part_of', by: 'auto', confidence: BRANCH_TASK_CONFIDENCE });
      continue;
    }
    if (task) graph.addEdge({ from, to: ids.get(task.id), type: 'part_of', by: 'auto', confidence: BRANCH_TASK_CONFIDENCE });
    if (s.parent) {
      const to = ids.get(s.parent);
      if (!to) throw new Error(`${c.name}: ${s.id}'s parent ${s.parent} is not in the case`);
      const isTask = (c.tasks || []).some((t) => t.id === s.parent);
      graph.addEdge({ from, to, type: isTask ? 'part_of' : 'continues', by: 'user' });
    } else {
      graph.addEdge({ from, to: from, type: 'root', by: 'user' });
    }
  }
  return { graph, ids, texts };
}

/** The chat as the scorer sees it when it is new. */
function chatOf(c, s, ids) {
  const first = s.first.replace(/\{\{resume:([\w-]+)\}\}/g, (_, id) => resumeLine(ids.get(id))).replace(/\{\{tag:([\w-]+)\}\}/g, (_, id) => `- **Tag:** ${ids.get(id)}`);
  const ts = s.start;
  const injected = s.injected ? [{ source: 'startup', text: `# Handoff\n\n- **Tag:** ${ids.get(s.injected)}\n`, ts: new Date(Date.parse(ts) - 1000).toISOString() }] : [];
  return { id: ids.get(s.id), branch: s.branch, folder: s.folder || '.', firstAt: s.start, files: s.files || [], text: first, messages: [{ role: 'user', text: first, ts }], injected };
}

function run(c) {
  const rows = [];
  for (const s of c.sessions) {
    const { graph, ids, texts } = build(c, s.id);
    const truth = s.parent ? ids.get(s.parent) : null;
    const result = scoreChat(graph, chatOf(c, s, ids), { texts, threshold: THRESHOLD });
    const shown = result.explicit ? [result.explicit.target.id] : result.candidates.map((x) => x.target.id);
    const auto = result.explicit?.target.id || result.auto?.target.id || null;
    rows.push({
      id: s.id,
      truth: s.parent,
      top: shown[0] ? [...ids].find(([, v]) => v === shown[0])?.[0] : null,
      at1: truth ? shown[0] === truth : null,
      at3: truth ? shown.slice(0, 3).includes(truth) : null,
      auto: auto ? { right: auto === truth, by: result.explicit ? 'tag' : 'score' } : null,
      candidates: result.explicit ? [{ id: s.parent, score: 1, reasons: result.explicit.reasons }] : result.candidates.map((x) => ({ id: [...ids].find(([, v]) => v === x.target.id)?.[0], score: x.score, reasons: x.reasons })),
    });
  }
  return rows;
}

const ratio = (rows, key) => {
  const counted = rows.filter((r) => r[key] !== null);
  return { hits: counted.filter((r) => r[key]).length, total: counted.length };
};
const autoRatio = (rows) => {
  const linked = rows.filter((r) => r.auto);
  return { hits: linked.filter((r) => r.auto.right).length, total: linked.length };
};
const value = ({ hits, total }) => (total ? hits / total : 1);
const fmt = (r) => `${r.hits}/${r.total} = ${value(r).toFixed(2)}`;
const pad = (s, n) => String(s).padEnd(n);

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const cases = loadCases(opt('--case'));
  if (!cases.length) throw new Error('No cases found in evals/placement/cases');
  const all = [];
  const byCase = {};
  for (const c of cases) {
    const rows = run(c);
    all.push(...rows.map((r) => ({ ...r, case: c })));
    byCase[c.name] = { precisionAt1: ratio(rows, 'at1'), recallAt3: ratio(rows, 'at3'), autoPrecision: autoRatio(rows), local: c.local };
  }
  const total = { precisionAt1: ratio(all, 'at1'), recallAt3: ratio(all, 'at3'), autoPrecision: autoRatio(all) };
  const committed = all.filter((r) => !r.case.local);
  const saved = { precisionAt1: ratio(committed, 'at1'), recallAt3: ratio(committed, 'at3'), autoPrecision: autoRatio(committed) };
  const baseline = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')) : null;

  console.log(`\nCarryContext placement evals · ${cases.length} cases · ${all.length} chats · auto threshold ${THRESHOLD}\n`);
  console.log(`${pad('Case', 22)}${pad('precision@1', 18)}${pad('recall@3', 18)}auto-link precision`);
  for (const [name, m] of Object.entries(byCase)) console.log(`${pad(name + (m.local ? ' (local)' : ''), 22)}${pad(fmt(m.precisionAt1), 18)}${pad(fmt(m.recallAt3), 18)}${fmt(m.autoPrecision)}`);
  console.log(`${'─'.repeat(78)}\n${pad('All', 22)}${pad(fmt(total.precisionAt1), 18)}${pad(fmt(total.recallAt3), 18)}${fmt(total.autoPrecision)}`);
  if (baseline) {
    const was = (k) => baseline.metrics[k];
    console.log(`${pad('Baseline', 22)}${pad(fmt(was('precisionAt1')), 18)}${pad(fmt(was('recallAt3')), 18)}${fmt(was('autoPrecision'))}`);
  }
  console.log('');

  for (const r of all) {
    const wrong = r.at1 === false || (r.auto && !r.auto.right);
    if (!wrong && !args.includes('--verbose')) continue;
    console.log(`${wrong ? '✖' : '✔'} ${r.case.name} ${r.id}: truth ${r.truth || 'new thread'}, top ${r.top || 'none'}${r.auto ? `, linked automatically (${r.auto.by}) ${r.auto.right ? 'right' : 'WRONG'}` : ''}`);
    for (const x of r.candidates) console.log(`    ${pad(x.id, 6)} ${x.score.toFixed(2)}  ${x.reasons.join('; ')}`);
  }

  const failures = [];
  if (value(total.precisionAt1) < TARGETS.precisionAt1) failures.push(`precision@1 ${value(total.precisionAt1).toFixed(2)} is under the target ${TARGETS.precisionAt1}`);
  if (value(total.autoPrecision) < TARGETS.autoPrecision) failures.push(`auto-link precision ${value(total.autoPrecision).toFixed(2)} is under the target ${TARGETS.autoPrecision}`);
  if (baseline) {
    for (const k of Object.keys(saved)) if (value(saved[k]) + 1e-9 < value(baseline.metrics[k])) failures.push(`${k} fell from ${fmt(baseline.metrics[k])} to ${fmt(saved[k])}`);
  }
  if (args.includes('--save')) {
    // Local cases stay out of the committed baseline.
    const out = { threshold: THRESHOLD, metrics: saved, cases: Object.fromEntries(Object.entries(byCase).filter(([, m]) => !m.local).map(([k, m]) => [k, { precisionAt1: m.precisionAt1, recallAt3: m.recallAt3, autoPrecision: m.autoPrecision }])) };
    fs.writeFileSync(BASELINE, JSON.stringify(out, null, 2) + '\n');
    console.log('Saved the baseline to evals/placement/baseline.json');
  }
  if (failures.length) {
    console.log(`✖ ${failures.join('\n✖ ')}`);
    process.exitCode = 1;
  } else {
    console.log(`✔ targets met: precision@1 ≥ ${TARGETS.precisionAt1}, auto-link precision ≥ ${TARGETS.autoPrecision}${baseline ? '; nothing fell below the baseline' : ''}`);
  }
}

try {
  main();
} catch (e) {
  console.error(`eval: ${e.message}`);
  process.exitCode = 2;
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
