// @ts-check
// The dashboard's Search & Ask and Decisions & tools tabs (MCP Apps), served only by
// `carrycontext mcp --antigravity`. Tools here are registered with app: 'app'.
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { registerTool, ToolError } = require('../registry');
const { paths } = require('../../core/handoff');
const { catalog } = require('../../core/catalog');
const { loadConfig } = require('../../core/config');
const { rel, withLockAsync } = require('../../core/util');
const { buildIndex, searchIndex } = require('../../core/search');
const { chooseModel, NoModelError } = require('../../core/chat/models');
const { ask } = require('../../core/chat/answer');
const { listLogs, verifyLog, searchDecisions } = require('../../core/decisions');
const { buildPrBody } = require('../../core/prnote');
const { currentBranch } = require('../../core/git');
const { runAudit } = require('../../security/audit');
const { storageUse, cleanup, describeCleanup } = require('../../core/storage');
const { getLlm } = require('../../llm');

const MAX_RESULTS = 30;
const MAX_ENTRIES = 100;
const MAX_SECRETS = 50;
const MAX_LOCATIONS = 20;

// No editor secret storage here: keys come from environment variables, and only when the user asked.
const envKey = async (provider) => {
  const env = getLlm(provider)?.envKey;
  return env ? process.env[env] : undefined;
};
const noKey = async () => undefined;

/** Saved handoff files by absolute path, to the name the dashboard uses for them. */
function savedNames(cwd) {
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const b of catalog(cwd)) for (const s of b.sessions) for (const v of [{ file: s.file }, ...s.versions]) names.set(v.file, rel(cwd, v.file));
  return names;
}

/** Text with this project's folder and the home folder made short, so no absolute path leaves. */
const scrub = (text, cwd) => String(text || '').split(cwd).join('.').split(os.homedir()).join('~');

/** A file as the dashboard may show it: relative to the project, else only its name. */
function shownPath(file, cwd) {
  const [name, inner] = String(file).split('#');
  const abs = name.startsWith('~') ? path.join(os.homedir(), name.slice(1)) : name;
  const r = path.relative(cwd, abs);
  const inside = r && !r.startsWith('..') && !path.isAbsolute(r);
  return `${inside ? r.split(path.sep).join('/') : path.basename(abs)}${inner ? `#${inner}` : ''}`;
}

registerTool({
  name: 'app_search',
  title: 'Search sessions',
  description: "Search the project's chats and saved handoffs (typo-tolerant), like the VS Code search box.",
  properties: { query: { type: 'string', description: 'Words to look for.', maxLength: 200 } },
  required: ['query'],
  crossProject: true,
  app: 'app',
  async run({ project }, { query }) {
    const cwd = project.cwd;
    const q = String(query).trim();
    if (!q) return { text: 'Type some words to search for.', structured: { query: q, results: [] } };
    const config = loadConfig(cwd);
    const names = savedNames(cwd);
    const results = searchIndex(await buildIndex(cwd, config.sources), q, { limit: MAX_RESULTS }).map((r) => ({
      title: r.doc.title || '',
      providers: r.doc.providers,
      branch: r.doc.branch || '',
      at: r.doc.at,
      snippet: scrub(r.snippet, cwd),
      partial: r.partial,
      file: (r.doc.handoffFile && names.get(r.doc.handoffFile)) || '',
    }));
    return { text: `${results.length} sessions match "${q}" in ${project.name}.`, structured: { query: q, results } };
  },
});

registerTool({
  name: 'app_ask',
  title: 'Ask about the project',
  description: "Answer a question from the project's saved knowledge with a model. Without useApiKeys only local models answer.",
  properties: {
    question: { type: 'string', description: 'The question.', maxLength: 1000 },
    useApiKeys: { type: 'boolean', description: 'Allow API keys from environment variables (default false: local models only).' },
  },
  required: ['question'],
  crossProject: true,
  app: 'app',
  async run({ project }, { question, useApiKeys = false }) {
    const cwd = project.cwd;
    const q = String(question).trim();
    if (!q) throw new ToolError('Type a question first.');
    const config = loadConfig(cwd);
    let model;
    try {
      ({ model } = await chooseModel({ setting: config.chat?.model, lm: null, config, getApiKey: useApiKeys ? envKey : noKey }));
    } catch (e) {
      if (!(e instanceof NoModelError)) throw e;
      const checked = e.tried.map((t) => t.reason.replace(/\.$/, '')).join('; ');
      const text = useApiKeys
        ? `No model could answer. Start a local model (Ollama: install it, then run "ollama pull llama3.1") or set an API key in the environment of the CarryContext server. Checked: ${checked}.`
        : `No local model could answer. Tick "Use API keys from the environment" to let a model that needs a key answer, or start a local model (Ollama: install it, then run "ollama pull llama3.1"; on a Mac, turn on Apple Intelligence). Checked: ${checked}.`;
      return { text, structured: { answered: false, text: scrub(text, cwd), model: '', sources: [] } };
    }
    const index = await buildIndex(cwd, config.sources);
    const a = await ask({ cwd, config, index, question: q, model });
    const names = savedNames(cwd);
    const sources = a.sources.map((s) => ({ tag: s.tag, title: s.title, file: (s.file && names.get(s.file)) || (s.doc?.handoffFile && names.get(s.doc.handoffFile)) || '' }));
    const text = scrub(a.text, cwd);
    return { text, structured: { answered: true, text, model: a.model, sources } };
  },
});

registerTool({
  name: 'app_decisions',
  title: 'Decision log',
  description: "The project's decision log by branch, newest first, with whether each log is unchanged since written.",
  properties: {
    query: { type: 'string', description: 'Only decisions matching these words.', maxLength: 300 },
  },
  crossProject: true,
  app: 'app',
  run({ project }, { query = '' }) {
    const cwd = project.cwd;
    const logs = listLogs(cwd).map((l) => {
      const v = verifyLog(l.file);
      const status = !v.intact ? 'changed' : v.count ? 'verified' : 'unverified';
      return { branch: l.branch || '', status, count: v.count, reason: v.intact ? '' : v.problem?.reason || 'changed' };
    });
    const found = searchDecisions(cwd, { query, limit: MAX_ENTRIES });
    const entries = found.map(({ branch, entry: e }) => ({ branch: branch || '', seq: e.seq, text: e.text, ts: e.ts, source: e.source || '' }));
    return { text: `${entries.length} decisions in ${project.name}.`, structured: { logs, entries } };
  },
});

registerTool({
  name: 'app_pr_description',
  title: 'PR description',
  description: "A pull request description ('Why these changes') for the current branch, built from its handoff and decision log.",
  properties: {},
  crossProject: true,
  app: 'app',
  run({ project }) {
    const cwd = project.cwd;
    let body;
    try {
      body = buildPrBody(cwd, loadConfig(cwd), { branch: currentBranch(cwd) });
    } catch (e) {
      throw new ToolError(scrub(e.message, cwd));
    }
    return { text: body.text, structured: { text: body.text, branch: body.branch || '', cut: body.cut } };
  },
});

registerTool({
  name: 'app_secret_audit',
  title: 'Secret audit',
  description: "Look for secrets in this project's assistant logs and CarryContext files. Values are masked; nothing is changed.",
  properties: {},
  crossProject: true,
  app: 'app',
  async run({ project }) {
    const cwd = project.cwd;
    const r = await runAudit(cwd, loadConfig(cwd));
    const secrets = r.secrets.slice(0, MAX_SECRETS).map((s) => ({
      id: s.id,
      type: s.type,
      masked: s.masked,
      count: s.count,
      locations: s.locations.slice(0, MAX_LOCATIONS).map((l) => ({ file: shownPath(l.file, cwd), line: l.line, source: l.source })),
    }));
    const out = { filesScanned: r.filesScanned, occurrences: r.occurrences, distinct: r.secrets.length, secrets, skipped: r.skipped.length, cancelled: r.cancelled };
    return { text: r.secrets.length ? `${r.secrets.length} distinct secrets in ${r.occurrences} places.` : 'No secrets found.', structured: out };
  },
});

registerTool({
  name: 'app_storage',
  title: 'Storage use',
  description: "How much disk CarryContext's store uses, and what the next cleanup would do.",
  properties: {},
  crossProject: true,
  app: 'app',
  run({ project }) {
    const cwd = project.cwd;
    const u = storageUse(cwd, loadConfig(cwd));
    const next = describeCleanup(u.next).map((l) => scrub(l, cwd));
    return { text: `The store holds ${(u.total / 1048576).toFixed(1)} MB.`, structured: { bytes: u.bytes, counts: u.counts, total: u.total, limit: u.limit, next, pending: u.next.freed > 0 || u.next.archived.branches > 0 } };
  },
});

registerTool({
  name: 'app_storage_cleanup',
  title: 'Clean up storage',
  description: 'Storage cleanup. Without confirm it only lists what would be removed and returns its plan id; with confirm and that plan id it does it, only if the plan is unchanged. A latest handoff is never removed.',
  properties: {
    confirm: { type: 'boolean', description: 'true to really clean up (default false: a dry run).' },
    plan: { type: 'string', description: 'The plan id the dry run returned. Required with confirm.', maxLength: 64 },
  },
  crossProject: true,
  app: 'app',
  writes: true,
  async run({ project }, { confirm = false, plan = '' }) {
    const cwd = project.cwd;
    const config = loadConfig(cwd);
    // A plan id fingerprints what the dry run showed: a cleanup runs only when a fresh dry run still
    // shows the same thing, so nothing is removed that the user did not see listed.
    const planOf = (lines) => crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32);
    const dry = describeCleanup(cleanup(cwd, config, { dryRun: true })).map((l) => scrub(l, cwd));
    if (!confirm) return { text: dry.join('\n'), structured: { dryRun: true, done: false, lines: dry, plan: planOf(dry) } };
    if (plan !== planOf(dry)) throw new ToolError('What a cleanup would remove has changed since it was listed. Check it again, then confirm.');
    const report = await withLockAsync(paths(cwd).state, async () => cleanup(cwd, config));
    const lines = describeCleanup(report).map((l) => scrub(l, cwd));
    return { text: lines.join('\n'), structured: { dryRun: false, done: !report.busy, lines, freed: report.freed, warning: scrub(report.warning, cwd) } };
  },
});

module.exports = { shownPath };
