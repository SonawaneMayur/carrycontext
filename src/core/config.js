// @ts-check
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readJson, writeFile } = require('./util');
const { mainFolder } = require('./git');
const { DEFAULT_TIERS, normalizeTiers } = require('./advisor');

/**
 * @typedef {Object} Config
 * @property {{provider: string, model: string, baseUrl: string}} summarizer
 * @property {string[]} sources   providers whose transcripts are read
 * @property {string[]} targets   providers that receive a copy of handoff.md
 * @property {number} lookbackHours
 * @property {number} handoffLimit   versions of each session's handoff kept in .carrycontext/handoffs
 * @property {number} maxTranscriptChars
 * @property {{enabled: boolean, idleSeconds: number}} autoUpdate
 * @property {{enabled: boolean, extraPatterns: string[]}} redact   secret redaction (see src/security/secrets.js)
 * @property {{enabled: boolean}} verify   check the session's claims against git and recorded results
 * @property {{showCost: boolean, prices: Record<string, Price>, machineWatts: number, electricityPrice: number}} usage   token stats (see src/core/usage.js)
 * @property {{folder: string, keep: number}} backup   daily copies of the shared store ('' = ~/.carrycontext/backups; keep 0 = off)
 * @property {StorageConfig} storage   how the saved handoffs shrink as they age (see src/core/storage.js)
 * @property {{branchPattern: string}} stories   branch name for a new story: {id} and {title} are filled in
 * @property {{log: boolean}} decisions   append-only, hash-chained decision log beside each handoff (see src/core/decisions.js)
 * @property {McpConfig} mcp   local MCP server (see src/mcp/)
 * @property {PrNotesConfig} prNotes   "why" section for pull requests (see src/core/prnote.js)
 * @property {AuditConfig} audit   secret audit of assistant logs (see src/security/audit.js)
 * @property {{model: string}} chat   which model the CarryContext chat uses: one of CHAT_MODELS (see src/core/chat/models.js)
 * @property {{tiers: import('./advisor').TierMap}} advisor   model and effort per task tier and provider (see src/core/advisor.js)
 * @property {{passModel: boolean, checkCommands: string[]}} tasks   Start Task's --model/--effort, and what Run checks runs (see src/core/tasks/)
 * @property {LineageConfig} lineage   placing new chats in the lineage (see src/core/placement/)
 *
 * @typedef {Object} LineageConfig
 * @property {'ask' | 'auto' | 'off'} placement   ask where each new chat belongs; link the sure ones without asking; or neither
 * @property {number} placementAutoThreshold   the score (0.5 to 1) an automatic link needs, without the LLM's opinion
 * @property {boolean} placementRerank   ask the chat's model for a second opinion on the top 5 (a tie-breaker only)
 *
 * @typedef {Object} StorageConfig
 * @property {number} compressAfterDays   earlier versions older than this are gzip-compressed
 * @property {number} keepVersionsDays    earlier versions older than this are deleted
 * @property {number} maxMB               when the store is bigger, compressed then archived versions are deleted, oldest first
 *
 * @typedef {Object} McpConfig
 * @property {boolean} enabled
 * @property {Record<string, boolean>} tools   per-tool switch; a tool not listed uses its own default
 * @property {number} maxResultChars           longest text one tool call returns
 * @property {string[]} allowedProjects        other project folders the server may read (empty = only its own)
 *
 * @typedef {Object} PrNotesConfig
 * @property {{goal: boolean, decisions: boolean, verification: boolean, nextSteps: boolean}} sections
 * @property {number} maxChars
 * @property {string} notesRef   git notes ref: refs/notes/<notesRef>
 *
 * @typedef {Object} AuditConfig
 * @property {string[]} sources       providers whose logs are scanned
 * @property {boolean} includeStore   CarryContext's own .carrycontext files
 * @property {boolean} includeBackups CarryContext's backups
 * @property {number} maxFileMB       larger files are skipped and listed as skipped
 *
 * $ per million tokens for one model. Cache writes default to 1.25x input (5-minute) and 2x (1-hour).
 * @typedef {{input: number, output: number, cacheRead: number, cacheWrite5m?: number, cacheWrite1h?: number}} Price
 */

/** @type {Config} */
const DEFAULTS = {
  summarizer: { provider: 'none', model: '', baseUrl: '' },
  sources: ['claude', 'codex', 'gemini', 'antigravity'],
  targets: ['claude', 'codex', 'gemini'],
  lookbackHours: 24,
  handoffLimit: 10,
  maxTranscriptChars: 150000,
  autoUpdate: { enabled: true, idleSeconds: 120 },
  redact: { enabled: true, extraPatterns: [] },
  verify: { enabled: true },
  usage: { showCost: true, prices: {}, machineWatts: 15, electricityPrice: 0 },
  backup: { folder: '', keep: 7 },
  storage: { compressAfterDays: 7, keepVersionsDays: 30, maxMB: 200 },
  stories: { branchPattern: 'feature/{id}-{title}' },
  decisions: { log: true },
  mcp: { enabled: true, tools: {}, maxResultChars: 20000, allowedProjects: [] },
  prNotes: { sections: { goal: true, decisions: true, verification: true, nextSteps: true }, maxChars: 6000, notesRef: 'carrycontext' },
  audit: { sources: ['claude', 'codex', 'gemini', 'antigravity'], includeStore: true, includeBackups: true, maxFileMB: 256 },
  chat: { model: 'auto' },
  advisor: { tiers: DEFAULT_TIERS },
  tasks: { passModel: false, checkCommands: [] },
  lineage: { placement: 'ask', placementAutoThreshold: 0.9, placementRerank: false },
};

/** The models the chat can use; 'auto' takes the first that works (see src/core/chat/models.js). */
const CHAT_MODELS = ['auto', 'vscode-lm', 'summarizer', 'apple', 'ollama'];
/** How new chats are placed in the lineage (see src/core/placement/). */
const PLACEMENT_MODES = ['ask', 'auto', 'off'];

/**
 * Settings that decide where conversation data is sent, how much, and whether secrets are
 * redacted. Only the user can set them: in VS Code they are machine-scoped (a repo's
 * .vscode/settings.json is ignored), and the CLI reads them from the per-user config file,
 * never from a project's .carrycontext/config.json. Otherwise a cloned repo could redirect
 * summaries, and the API key sent with them, to its own server.
 */
// backup: a repo mustn't point your backups at a synced folder. storage: a repo mustn't make your
// saved handoffs expire sooner. decisions, audit: a repo mustn't
// switch off the protections that check its own history or hide findings. mcp: which projects and
// tools an assistant may read is yours to decide, not the repo's. chat: like the summarizer, it
// decides where your project's handoffs are sent. advisor, tasks: model names and commands that end up
// in a terminal (Start Task, Run checks); a cloned repo mustn't choose what runs there. lineage: a repo
// mustn't link your chats without asking, or send their first requests to a model for a second opinion.
const USER_ONLY = ['summarizer', 'redact', 'maxTranscriptChars', 'backup', 'storage', 'decisions', 'mcp', 'audit', 'chat', 'advisor', 'tasks', 'lineage'];

const dataDir = (cwd) => path.join(cwd, '.carrycontext');
/**
 * Where the data shared by every folder of a project lives: handoffs per branch, their versions and
 * the usage ledger. A story folder (git worktree) shares its main folder's; otherwise it's dataDir.
 */
const storeDir = (cwd) => dataDir(mainFolder(cwd));
const configPath = (cwd) => path.join(dataDir(cwd), 'config.json');

/** Per-user config file, outside every project. */
function userConfigPath() {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'carrycontext', 'config.json');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'carrycontext', 'config.json');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'carrycontext', 'config.json');
}

const pick = (obj, keep) => Object.fromEntries(Object.entries(obj || {}).filter(([k]) => keep(k)));
const isUserOnly = (k) => USER_ONLY.includes(k);

const clamp = (value, min, max, fallback) => (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback);
const strings = (value, fallback) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : fallback);
const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
/** Boolean switches by name, e.g. MCP tools; anything else is dropped. */
const switches = (value) =>
  Object.fromEntries(Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {}).filter(([k, v]) => /^[a-z][a-z0-9_]{0,63}$/.test(k) && typeof v === 'boolean'));
const NOTES_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Fill in defaults and keep values in safe ranges, whoever wrote them. For example a
 * handoffLimit of 0 would otherwise delete every saved handoff.
 * @returns {Config}
 */
function normalizeConfig(raw) {
  const c = raw || {};
  return {
    summarizer: { ...DEFAULTS.summarizer, ...(c.summarizer || {}) },
    sources: strings(c.sources, DEFAULTS.sources),
    targets: strings(c.targets, DEFAULTS.targets),
    lookbackHours: clamp(c.lookbackHours, 1, 24 * 90, DEFAULTS.lookbackHours),
    handoffLimit: clamp(c.handoffLimit, 1, 1000, DEFAULTS.handoffLimit),
    maxTranscriptChars: clamp(c.maxTranscriptChars, 2000, 1000000, DEFAULTS.maxTranscriptChars),
    autoUpdate: {
      enabled: c.autoUpdate?.enabled !== false,
      idleSeconds: clamp(c.autoUpdate?.idleSeconds, 15, 86400, DEFAULTS.autoUpdate.idleSeconds),
    },
    redact: { enabled: c.redact?.enabled !== false, extraPatterns: strings(c.redact?.extraPatterns, []) },
    verify: { enabled: c.verify?.enabled !== false },
    usage: {
      showCost: c.usage?.showCost !== false,
      prices: prices(c.usage?.prices),
      machineWatts: clamp(c.usage?.machineWatts, 1, 5000, DEFAULTS.usage.machineWatts),
      electricityPrice: clamp(c.usage?.electricityPrice, 0, 100, DEFAULTS.usage.electricityPrice),
    },
    backup: {
      folder: typeof c.backup?.folder === 'string' ? c.backup.folder.trim() : DEFAULTS.backup.folder,
      keep: clamp(c.backup?.keep, 0, 365, DEFAULTS.backup.keep),
    },
    storage: {
      compressAfterDays: clamp(c.storage?.compressAfterDays, 0, 3650, DEFAULTS.storage.compressAfterDays),
      // At least a day: 0 would delete every earlier version at the next cleanup.
      keepVersionsDays: clamp(c.storage?.keepVersionsDays, 1, 3650, DEFAULTS.storage.keepVersionsDays),
      maxMB: clamp(c.storage?.maxMB, 1, 1000000, DEFAULTS.storage.maxMB),
    },
    stories: {
      branchPattern: typeof c.stories?.branchPattern === 'string' && c.stories.branchPattern.includes('{id}') ? c.stories.branchPattern : DEFAULTS.stories.branchPattern,
    },
    decisions: { log: c.decisions?.log !== false },
    mcp: {
      enabled: c.mcp?.enabled !== false,
      tools: switches(c.mcp?.tools),
      maxResultChars: clamp(c.mcp?.maxResultChars, 1000, 500000, DEFAULTS.mcp.maxResultChars),
      allowedProjects: [...new Set(strings(c.mcp?.allowedProjects, []).map((p) => p.trim()).filter(Boolean))].slice(0, 100),
    },
    prNotes: {
      sections: Object.fromEntries(Object.entries(DEFAULTS.prNotes.sections).map(([k, v]) => [k, bool(c.prNotes?.sections?.[k], v)])),
      maxChars: clamp(c.prNotes?.maxChars, 500, 60000, DEFAULTS.prNotes.maxChars),
      notesRef: typeof c.prNotes?.notesRef === 'string' && NOTES_REF.test(c.prNotes.notesRef) ? c.prNotes.notesRef : DEFAULTS.prNotes.notesRef,
    },
    audit: {
      sources: strings(c.audit?.sources, DEFAULTS.audit.sources),
      includeStore: c.audit?.includeStore !== false,
      includeBackups: c.audit?.includeBackups !== false,
      maxFileMB: clamp(c.audit?.maxFileMB, 1, 4096, DEFAULTS.audit.maxFileMB),
    },
    chat: { model: CHAT_MODELS.includes(c.chat?.model) ? c.chat.model : DEFAULTS.chat.model },
    advisor: { tiers: normalizeTiers(c.advisor?.tiers) },
    tasks: {
      passModel: c.tasks?.passModel === true,
      // One command per line of the terminal: no line breaks, at most 20.
      checkCommands: strings(c.tasks?.checkCommands, []).map((s) => s.trim()).filter((s) => s && !/[\r\n]/.test(s)).slice(0, 20),
    },
    lineage: {
      placement: PLACEMENT_MODES.includes(c.lineage?.placement) ? c.lineage.placement : DEFAULTS.lineage.placement,
      // Below 0.5 a guess would link on a coin toss.
      placementAutoThreshold: clamp(c.lineage?.placementAutoThreshold, 0.5, 1, DEFAULTS.lineage.placementAutoThreshold),
      placementRerank: c.lineage?.placementRerank === true,
    },
  };
}

const rate = (v) => Number.isFinite(v) && v >= 0;

/** Price overrides by model id, numbers only; anything malformed is dropped. */
function prices(value) {
  /** @type {Record<string, Price>} */
  const out = {};
  for (const [model, p] of Object.entries(value && typeof value === 'object' ? value : {})) {
    if (!/^[a-z0-9][\w.:@-]*$/i.test(model) || !p || !rate(p.input) || !rate(p.output)) continue;
    out[model] = { input: p.input, output: p.output, cacheRead: rate(p.cacheRead) ? p.cacheRead : p.input / 10 };
    if (rate(p.cacheWrite5m)) out[model].cacheWrite5m = p.cacheWrite5m;
    if (rate(p.cacheWrite1h)) out[model].cacheWrite1h = p.cacheWrite1h;
  }
  return out;
}

/** Config shared by the extension and the CLI (hooks). Never holds API keys. */
function loadConfig(cwd) {
  const project = pick(readJson(configPath(cwd), {}), (k) => !isUserOnly(k));
  const user = pick(readJson(userConfigPath(), {}), isUserOnly);
  return normalizeConfig({ ...project, ...user });
}

/**
 * User-only settings in the project's config.json that differ from the user's own, i.e.
 * ones a project tried to change. They are ignored; callers can warn about them.
 */
function ignoredProjectSettings(cwd) {
  const project = pick(readJson(configPath(cwd), {}), isUserOnly);
  const effective = loadConfig(cwd);
  return Object.keys(project).filter((k) => JSON.stringify(normalizeConfig({ ...effective, [k]: project[k] })[k]) !== JSON.stringify(effective[k]));
}

/** Write project settings to the project and user-only settings to the per-user file. */
function saveConfig(cwd, config) {
  writeFile(configPath(cwd), JSON.stringify(pick(config, (k) => !isUserOnly(k)), null, 2) + '\n');
  saveUserConfig(pick(config, isUserOnly));
}

function saveUserConfig(values) {
  const file = userConfigPath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFile(file, JSON.stringify(values, null, 2) + '\n');
  if (process.platform !== 'win32') {
    // mkdir's mode only applies to a new folder, so tighten an existing one too.
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(file, 0o600);
  }
}

module.exports = { DEFAULTS, USER_ONLY, CHAT_MODELS, PLACEMENT_MODES, loadConfig, saveConfig, normalizeConfig, ignoredProjectSettings, userConfigPath, dataDir, storeDir };
