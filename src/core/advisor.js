// @ts-check
// Which model and effort a task needs, by rules only, so the advice is predictable and testable.
//
// Signals, each from the task as planned (title, goal, scope, files, needs, acceptance):
//   size         how many files, in how many modules (folders)
//   contract     whether it changes a data format, schema, protocol or API others rely on
//   security     whether it touches secrets, links, shells, terminals or webviews
//   dependents   how many other tasks need it
//   unclear      open questions: "?", "TBD", "decide", "find out", and any listed questions
//   docs only    every file is documentation
//
// They add up to points: light (0–1), standard (2–3) or deep (4+), and docs-only work is light
// unless it changes a contract or touches security. The setting carrycontext.advisor.tiers maps each
// tier to a model and effort per provider. Only Claude has defaults; other providers' model names
// are never guessed. An LLM may suggest a tier when it plans, but the rules decide, and the reason
// says so when the two disagree.
//
// Nothing in here may import 'vscode'.

const TIERS = /** @type {const} */ (['light', 'standard', 'deep']);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** @typedef {'light' | 'standard' | 'deep'} Tier */
/** @typedef {{model: string, effort: string, cliModel?: string}} TierModel */
/** @typedef {Record<string, Partial<Record<Tier, TierModel>>>} TierMap */

/** @type {TierMap} */
const DEFAULT_TIERS = {
  claude: {
    light: { model: 'Haiku 5.5', effort: 'low', cliModel: 'claude-haiku-5-5' },
    standard: { model: 'Sonnet 5.5', effort: 'medium', cliModel: 'claude-sonnet-5-5' },
    deep: { model: 'Opus 5.5', effort: 'high', cliModel: 'claude-opus-5-5' },
  },
  codex: {},
  gemini: {},
};

const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_NAME = /^[\w .:/()-]{1,60}$/;
const CLI_MODEL = /^[A-Za-z0-9][\w.:-]{0,79}$/;

const CONTRACT = /\b(schema|contracts?|protocol|migrat\w*|data formats?|file formats?|record formats?|wire formats?|format v\d|public api|apis?|breaking changes?|backwards?[- ]compat\w*|header lines?|plan\.json|\w+\.jsonl)\b/i;
const CONTRACT_FILE = /(^|\/)(schema|protocol|migrations?|types)(\.[\w]+|\/)|\.schema\.json$|(^|\/)docs\/[A-Z][A-Z_-]+\.md$/;
const SECURITY = /\b(secrets?|tokens?|credentials?|passwords?|api[- ]keys?|auth\w*|shells?|exec\w*|spawn\w*|terminals?|webviews?|links?|urls?|uri handlers?|sanitiz\w*|redact\w*|permissions?|csp|injection|xss|escap\w+)\b/i;
const SECURITY_FILE = /(^|\/)(security|auth)\/|webview|view\.js$/i;
const UNCLEAR = /\b(tbd|unclear|unknown|undecided|decide|investigate|find out|figure out|not sure|maybe|explore|spike)\b/gi;
const DOCS_FILE = /(^|\/)docs?\/|\.(md|mdx|markdown|txt|rst|adoc)$|(^|\/)(readme|changelog|contributing|license)(\.\w+)?$/i;

/**
 * "src/{a,b}.js" → ["src/a.js", "src/b.js"]: briefs list files that way.
 * @param {string} spec
 * @returns {string[]}
 */
function expandBraces(spec) {
  const m = spec.match(/^(.*?)\{([^{}]*)\}(.*)$/);
  if (!m) return [spec];
  return m[2].split(',').flatMap((part) => expandBraces(`${m[1]}${part.trim()}${m[3]}`));
}

/** The task's own words: what decides contract, security and how clear it is. */
// Redaction markers ("[REDACTED:…]") come from CarryContext, not the task: they aren't a security signal.
const wordsOf = (task) => [task.title, task.goal, ...(task.scope || []), ...(task.acceptance || [])].filter((s) => typeof s === 'string').join('\n').replace(/\[REDACTED[^\]]*\]/g, '');

/**
 * What the advisor looks at, from a task as planned.
 * @param {any} task   {title, goal, scope[], files[], acceptance[], questions?[]}
 * @param {{dependents?: number}} [ctx]
 */
function signals(task, { dependents = 0 } = {}) {
  const files = [...new Set((task.files || []).filter((f) => typeof f === 'string' && f.trim()).flatMap((f) => expandBraces(f.trim().replace(/^\.\//, ''))))];
  const modules = new Set(files.map((f) => (f.endsWith('/') ? f.replace(/\/$/, '') : f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.')));
  const text = wordsOf(task);
  const contract = text.match(CONTRACT)?.[0] || files.find((f) => CONTRACT_FILE.test(f)) || '';
  const security = text.match(SECURITY)?.[0] || files.find((f) => SECURITY_FILE.test(f)) || '';
  const questions = (Array.isArray(task.questions) ? task.questions.length : 0) + ([task.goal, ...(task.scope || [])].join('\n').match(/\?(\s|$)/g)?.length || 0) + (text.match(UNCLEAR)?.length || 0);
  const docsOnly = files.length > 0 && files.every((f) => DOCS_FILE.test(f));
  return { files: files.length, modules: modules.size, contract: String(contract).toLowerCase(), security: String(security).toLowerCase(), dependents, questions, docsOnly };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The tier the rules give, with the points behind it, strongest first.
 * @param {ReturnType<typeof signals>} s
 * @returns {{tier: Tier, score: number, why: string[]}}
 */
function score(s) {
  /** @type {{points: number, text: string}[]} */
  const parts = [];
  if (s.contract) parts.push({ points: 2, text: `changes a data format or contract ("${s.contract}")` });
  if (s.security) parts.push({ points: 2, text: `touches security ("${s.security}")` });
  if (s.dependents) parts.push({ points: s.dependents >= 3 ? 2 : 1, text: `${plural(s.dependents, 'task')} depend${s.dependents === 1 ? 's' : ''} on it` });
  if (s.questions) parts.push({ points: s.questions >= 3 ? 2 : 1, text: `${plural(s.questions, 'open question')}` });
  if (s.files >= 5) parts.push({ points: s.files >= 12 ? 2 : 1, text: `${plural(s.files, 'file')}${s.modules > 1 ? ` in ${plural(s.modules, 'module')}` : ''}` });
  if (s.modules >= 5) parts.push({ points: 1, text: `spread over ${plural(s.modules, 'module')}` });
  const total = parts.reduce((n, p) => n + p.points, 0);
  const why = parts.sort((a, b) => b.points - a.points).map((p) => p.text);
  if (s.docsOnly && !s.contract && !s.security) return { tier: 'light', score: total, why: ['docs only', ...why] };
  const tier = total >= 4 ? 'deep' : total >= 2 ? 'standard' : 'light';
  if (!why.length) why.push(s.files ? `small: ${plural(s.files, 'file')}, no contract, security or open questions` : 'small, with no contract, security or open questions');
  return { tier, score: total, why };
}

/**
 * Model and effort for each tier, per provider: the user's setting over the defaults. Entries that
 * aren't {model, effort} strings are dropped, so a bad setting can't put odd text in a command.
 * @param {any} raw   carrycontext.advisor.tiers
 * @returns {TierMap}
 */
function normalizeTiers(raw) {
  /** @type {TierMap} */
  const out = JSON.parse(JSON.stringify(DEFAULT_TIERS));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [provider, tiers] of Object.entries(raw)) {
    if (!PROVIDER_NAME.test(provider) || !tiers || typeof tiers !== 'object') continue;
    out[provider] = { ...(out[provider] || {}) };
    for (const tier of TIERS) {
      const t = tiers[tier];
      if (t === null) delete out[provider][tier];
      if (!t || typeof t.model !== 'string' || !MODEL_NAME.test(t.model.trim()) || !EFFORTS.includes(t.effort)) continue;
      out[provider][tier] = { model: t.model.trim(), effort: t.effort, ...(typeof t.cliModel === 'string' && CLI_MODEL.test(t.cliModel) ? { cliModel: t.cliModel } : {}) };
    }
  }
  return out;
}

/** What to tell users of a provider with no model set for a tier. */
const tierNote = (provider, tier) =>
  `No model is set for ${provider} ${tier} tasks. Set carrycontext.advisor.tiers.${provider}.${tier} to {"model": "…", "effort": "…"}: CarryContext doesn't guess other providers' model names.`;

/**
 * Advice for one task: its tier, a one-line reason, and the model and effort for `provider`.
 * @param {any} task
 * @param {{dependents?: number, suggested?: string, provider?: string, tiers?: TierMap}} [opts]
 *   suggested: the tier an LLM proposed, if any
 * @returns {{tier: Tier, reason: string, model: string, effort: string, cliModel?: string, note?: string, signals: ReturnType<typeof signals>, score: number}}
 */
function advise(task, { dependents = 0, suggested, provider = 'claude', tiers = DEFAULT_TIERS } = {}) {
  const s = signals(task, { dependents });
  const { tier, score: total, why } = score(s);
  let reason = `${tier}: ${why.join('; ')}.`;
  if (suggested && TIERS.includes(/** @type {any} */ (suggested)) && suggested !== tier) reason += ` The planner suggested ${suggested}, but the rules decide: ${tier}.`;
  const choice = tiers[provider]?.[tier];
  return {
    tier,
    reason,
    model: choice?.model || '',
    effort: choice?.effort || '',
    ...(choice?.cliModel ? { cliModel: choice.cliModel } : {}),
    ...(choice ? {} : { note: tierNote(provider, tier) }),
    signals: s,
    score: total,
  };
}

/**
 * How many tasks need each task.
 * @param {{id: string, needs?: string[]}[]} tasks
 */
function dependentsOf(tasks) {
  const count = new Map(tasks.map((t) => [t.id, 0]));
  for (const t of tasks) for (const n of new Set(t.needs || [])) if (count.has(n)) count.set(n, (count.get(n) || 0) + 1);
  return count;
}

module.exports = { TIERS, EFFORTS, DEFAULT_TIERS, signals, score, advise, normalizeTiers, dependentsOf, expandBraces, tierNote };
