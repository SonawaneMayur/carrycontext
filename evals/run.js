#!/usr/bin/env node
// Handoff quality evals: run the summarizer on fixed sessions and score what the next assistant
// would read. Unit tests check that the code does what it says; these check that the handoff is
// useful. See evals/README.md.
//
//   npm run eval                       heuristic summarizer, compared with evals/baseline.json
//   npm run eval -- --save             also save the scores as the new baseline
//   npm run eval -- --llm anthropic    an LLM summarizer instead (key from its env var, e.g. ANTHROPIC_API_KEY)
//   npm run eval -- --case secrets     only cases whose file name contains "secrets"
//   npm run eval -- --verbose          also print each handoff
const fs = require('fs');
const path = require('path');
const { heuristicSections, llmSections, mergeDecisions } = require('../src/core/summarize');
const { sanitize } = require('../src/core/sanitize');
const { getLlm } = require('../src/llm');
const { FAKE_SECRETS } = require('../test/helpers/fakeSecrets');

const DIR = __dirname;
// cases.local/ holds cases made from your own sessions. It is gitignored: real transcripts hold private text.
const CASE_DIRS = [path.join(DIR, 'cases'), path.join(DIR, 'cases.local')];
const BASELINE = path.join(DIR, 'baseline.json');
// A handoff is meant to be ~2K tokens; past ~3K it stops saving the next session much.
const DEFAULT_MAX_CHARS = 12000;
const PLACEHOLDER_NEXT = 'Continue from the most recent request above';
const REDACT = { enabled: true, extraPatterns: [] };

/** The checks, in report order. Each takes the case's expectation and the handoff, and says what failed. */
const lower = (s) => String(s || '').toLowerCase();
const missing = (text, words) => words.filter((w) => !lower(text).includes(lower(w)));
const present = (text, words) => words.filter((w) => lower(text).includes(lower(w)));
const mentions = (section) => (exp, h) => {
  const text = h.sections[section];
  if (exp.all) {
    const m = missing(text, exp.all);
    if (m.length) return `missing ${m.map((w) => `"${w}"`).join(', ')}`;
  }
  if (exp.any && !present(text, exp.any).length) return `mentions none of ${exp.any.map((w) => `"${w}"`).join(', ')}`;
  if (exp.none) {
    const p = present(text, exp.none);
    if (p.length) return `should not mention ${p.map((w) => `"${w}"`).join(', ')}`;
  }
  return '';
};

const CHECKS = {
  description: mentions('Short description'),
  goal: mentions('Goal'),
  'current state': mentions('Current state'),
  'next steps': (exp, h) =>
    h.sections['Next steps']?.includes(PLACEHOLDER_NEXT) ? 'only the placeholder "Continue from the most recent request"' : mentions('Next steps')(exp, h),
  'open tasks': mentions('Open tasks'),
  'decisions kept': (exp, h) => {
    const m = missing(h.sections['Key decisions'], exp);
    return m.length ? `missing ${m.map((w) => `"${w}"`).join(', ')}` : '';
  },
  'decisions noise': (exp, h) => {
    const p = present(h.sections['Key decisions'], exp);
    return p.length ? `lists non-decisions ${p.map((w) => `"${w}"`).join(', ')}` : '';
  },
  files: mentions('Files & code'),
  // Also catches a key with its punctuation stripped (ghp_abc → ghpabc), which the redactor no longer recognizes.
  'no secrets': (exp, h) => {
    const bare = (s) => s.replace(/[^A-Za-z0-9]/g, '');
    const leaked = exp.filter((name) => bare(h.doc).includes(bare(expand(`{{secret:${name}}}`))));
    return leaked.length ? `leaked ${leaked.join(', ')}` : '';
  },
  size: (max, h) => (h.doc.length > max ? `${h.doc.length} chars, over ${max}` : ''),
};

/** Fake secrets are written as {{secret:github-token}} so no real-looking key is committed. */
function expand(value) {
  if (typeof value === 'string') return value.replace(/\{\{secret:([\w-]+)\}\}/g, (_, k) => FAKE_SECRETS[k] ?? _);
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  return value;
}

function loadCases(filter) {
  return CASE_DIRS.filter((d) => fs.existsSync(d))
    .flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => path.join(d, f)))
    .filter((f) => !filter || path.basename(f).includes(filter))
    .map((file) => {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const messages = expand(raw.messages).map((m) => ({ provider: 'claude', ...m }));
      return { ...raw, name: path.basename(file, '.json'), local: file.includes('cases.local'), messages };
    });
}

/** The handoff as CarryContext builds it: summarize, merge decisions into the log, sanitize. */
async function handoff(c, llm) {
  const prev = c.prev || {};
  const prevDoc = Object.entries(prev).map(([k, v]) => `## ${k}\n${v}`).join('\n\n');
  const sections = llm
    ? await llmSections(c.messages, prevDoc, { summarizer: { provider: llm }, maxTranscriptChars: 100000, redact: REDACT }, process.env[getLlm(llm)?.envKey || ''], '', c.cwd)
    : heuristicSections(c.messages, prev, c.cwd);
  sections['Key decisions'] = mergeDecisions(prev['Key decisions'], sections['Key decisions'], 'eval');
  const raw = Object.entries(sections).map(([k, v]) => `## ${k}\n${v || ''}`).join('\n\n');
  const doc = sanitize(raw, { cwd: c.cwd, redact: REDACT }).text;
  // Score the sanitized text, since that is what the next assistant reads.
  const clean = Object.fromEntries(doc.split(/^## /m).filter(Boolean).map((s) => [s.slice(0, s.indexOf('\n')).trim(), s.slice(s.indexOf('\n') + 1).trim()]));
  return { sections: clean, doc };
}

function score(c, h) {
  const expect = { size: DEFAULT_MAX_CHARS, ...c.expect };
  return Object.keys(CHECKS)
    .filter((k) => expect[k] !== undefined)
    .map((check) => ({ check, failure: CHECKS[check](expect[check], h) }));
}

const pct = (n, d) => (d ? Math.round((100 * n) / d) : 0);
const pad = (s, n) => String(s).padEnd(n);

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const llm = opt('--llm');
  if (llm && !getLlm(llm)) throw new Error(`Unknown provider "${llm}"`);
  const cases = loadCases(opt('--case'));
  if (!cases.length) throw new Error('No cases found in evals/cases');
  const summarizer = llm || 'heuristic';

  const results = [];
  for (const c of cases) {
    try {
      const h = await handoff(c, llm);
      results.push({ case: c, checks: score(c, h), h });
    } catch (e) {
      results.push({ case: c, error: e.message, checks: Object.keys(c.expect).map((check) => ({ check, failure: 'summarizer failed' })) });
    }
  }

  // By check: the number to watch when you change the summarizer.
  const byCheck = {};
  for (const r of results) for (const { check, failure } of r.checks) (byCheck[check] ||= []).push(!failure);
  const baseline = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8'))[summarizer] : null;

  console.log(`\nCarryContext handoff evals · summarizer: ${summarizer} · ${cases.length} cases\n`);
  console.log(`${pad('Check', 18)}${pad('Passed', 10)}${baseline ? 'vs baseline' : ''}`);
  for (const check of Object.keys(CHECKS).filter((k) => byCheck[k])) {
    const ok = byCheck[check].filter(Boolean).length;
    const was = baseline?.checks?.[check];
    const delta = was ? (ok > was.passed ? `↑ was ${was.passed}/${was.total}` : ok < was.passed ? `↓ was ${was.passed}/${was.total}` : '=') : '';
    console.log(`${pad(check, 18)}${pad(`${ok}/${byCheck[check].length}`, 10)}${delta}`);
  }
  const all = results.flatMap((r) => r.checks);
  const passed = all.filter((x) => !x.failure).length;
  console.log(`${'─'.repeat(40)}\n${pad('Total', 18)}${pad(`${passed}/${all.length}`, 10)}${pct(passed, all.length)}%\n`);

  const regressions = [];
  for (const r of results) {
    const failed = r.checks.filter((x) => x.failure);
    const before = baseline?.cases?.[r.case.name];
    for (const f of failed) if (before && !before.includes(f.check)) regressions.push(`${r.case.name}: ${f.check}`);
    if (failed.length || args.includes('--verbose')) {
      console.log(`${failed.length ? '✖' : '✔'} ${r.case.name}${r.case.local ? ' (local)' : ''} — ${r.case.about}`);
      if (r.error) console.log(`    error: ${r.error}`);
      for (const f of failed) console.log(`    ${pad(f.check, 16)}${f.failure}`);
      if (args.includes('--verbose') && r.h) console.log(r.h.doc.replace(/^/gm, '    │ '));
    }
  }

  if (args.includes('--save')) {
    const saved = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')) : {};
    saved[summarizer] = {
      checks: Object.fromEntries(Object.entries(byCheck).map(([k, v]) => [k, { passed: v.filter(Boolean).length, total: v.length }])),
      // Local cases stay out of the committed baseline.
      cases: Object.fromEntries(results.filter((r) => !r.case.local).map((r) => [r.case.name, r.checks.filter((x) => x.failure).map((x) => x.check)])),
    };
    fs.writeFileSync(BASELINE, JSON.stringify(saved, null, 2) + '\n');
    console.log(`\nSaved the baseline for ${summarizer} to evals/baseline.json`);
  }
  if (regressions.length) {
    console.log(`\n↓ ${regressions.length} check(s) passed in the baseline and fail now:\n${regressions.map((r) => `  - ${r}`).join('\n')}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`eval: ${e.message}`);
  process.exitCode = 2;
});
