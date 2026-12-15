// @ts-check
// The dashboard's tools (MCP Apps), served only by `carrycontext mcp --antigravity`. open_carrycontext
// is the model's way to open the dashboard; the app_* tools are for the dashboard itself
// (visibility ["app"]) and do what the VS Code sidebar's buttons do. Files are named as the
// catalog lists them, relative to the project, and only a file the catalog lists can be read.
const { registerTool, ToolError } = require('../registry');
const { APP_URI } = require('../appUri');
const { paths, gatherSessions, updateHandoff, saveActiveHandoff, syncTargets, resumePrompt } = require('../../core/handoff');
const { catalog } = require('../../core/catalog');
const { readHandoffText } = require('../../core/pack');
const { currentBranch } = require('../../core/git');
const { loadConfig } = require('../../core/config');
const { readText, rel, withLockAsync } = require('../../core/util');
const { listProviders } = require('../../providers');
const { getLlm } = require('../../llm');

const MAX_BRANCHES = 40;
const MAX_SESSIONS = 60;
const MAX_VERSIONS = 20;

// The CLI and the MCP server have no editor secret storage: keys come from the environment only.
const envKey = async (provider) => {
  const env = getLlm(provider)?.envKey;
  return env ? process.env[env] : undefined;
};

/** Every saved handoff file of the project, by the name the dashboard uses for it. */
function savedFiles(cwd) {
  /** @type {Map<string, string>} */
  const files = new Map();
  for (const b of catalog(cwd)) for (const s of b.sessions) for (const v of [{ file: s.file }, ...s.versions]) files.set(rel(cwd, v.file), v.file);
  return files;
}

/** What the dashboard shows for a project. Names only for other projects: never their paths. */
function dashboard(project, projects) {
  const cwd = project.cwd;
  const branches = catalog(cwd).slice(0, MAX_BRANCHES).map((b) => ({
    name: b.name || '',
    archived: Boolean(b.archived),
    at: b.at,
    sessions: b.sessions.slice(0, MAX_SESSIONS).map((s) => ({
      title: s.title || '',
      description: s.description || s.goal || '',
      at: s.at,
      providers: s.providers,
      tag: s.tag || '',
      verification: s.verification,
      file: rel(cwd, s.file),
      versions: s.versions.slice(0, MAX_VERSIONS).map((v) => ({ file: rel(cwd, v.file), at: v.at, description: v.description || '' })),
    })),
  }));
  return {
    projects: projects.map((p) => ({ name: p.name, home: p.home })),
    selected: project.name,
    branch: currentBranch(cwd) || '',
    handoff: readText(paths(cwd).handoff) || '',
    branches,
    providers: listProviders().filter((p) => p.target || p.launch).map((p) => ({ id: p.id, label: p.label })),
  };
}

const summary = (d) => `CarryContext · ${d.selected}${d.branch ? ` (${d.branch})` : ''}: ${d.branches.reduce((n, b) => n + b.sessions.length, 0)} saved handoffs on ${d.branches.length} branches.${d.handoff ? '' : ' No active handoff yet.'}`;

registerTool({
  name: 'open_carrycontext',
  title: 'Open CarryContext',
  description: "Open the CarryContext dashboard: the project's handoffs by branch, saved sessions, search, lineage and decisions.",
  properties: {},
  crossProject: true,
  app: 'opener',
  meta: {
    ui: { resourceUri: APP_URI },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'global', title: 'CarryContext' },
        { type: 'aux_pane', title: 'CarryContext', hideFloatingComposer: true },
      ],
    },
  },
  run({ project, projects }) {
    const d = dashboard(project, projects);
    return { text: summary(d), structured: d };
  },
});

registerTool({
  name: 'app_get_dashboard',
  title: 'Dashboard data',
  description: 'The dashboard: projects, the active handoff, saved handoffs by branch.',
  properties: {},
  crossProject: true,
  app: 'app',
  run({ project, projects }) {
    const d = dashboard(project, projects);
    return { text: summary(d), structured: d };
  },
});

registerTool({
  name: 'app_read_handoff',
  title: 'Read a saved handoff',
  description: 'One saved handoff (a version included), by the file name the dashboard lists.',
  properties: { file: { type: 'string', description: 'As listed by app_get_dashboard.', maxLength: 500 } },
  required: ['file'],
  crossProject: true,
  app: 'app',
  run({ project }, { file }) {
    const abs = savedFiles(project.cwd).get(file);
    if (!abs) throw new ToolError(`No saved handoff "${file}" in ${project.name}.`);
    const text = readHandoffText(abs);
    if (text == null) throw new ToolError(`"${file}" could not be read.`);
    return { text, structured: { file, text } };
  },
});

registerTool({
  name: 'app_compact_now',
  title: 'Compact now',
  description: "Update the project's handoff from its recent sessions, like VS Code's Compact All.",
  properties: {},
  crossProject: true,
  app: 'app',
  writes: true,
  async run({ project, projects }) {
    const cwd = project.cwd;
    const config = loadConfig(cwd);
    const res = await withLockAsync(paths(cwd).state, async () => {
      const sessions = await gatherSessions(cwd, config);
      if (!sessions.length) throw new ToolError(`No sessions in the last ${config.lookbackHours} hours in ${project.name}.`);
      return updateHandoff({ cwd, sessions, trigger: 'antigravity:dashboard', config, getApiKey: envKey });
    });
    const d = dashboard(project, projects);
    return { text: `Handoff updated${res.warning ? ` (${res.warning})` : ''}.`, structured: { ...d, warning: res.warning || '' } };
  },
});

registerTool({
  name: 'app_sync_targets',
  title: 'Sync handoff copies',
  description: "Copy the active handoff to each assistant's file (.claude/handoff.md, GEMINI.md, AGENTS.md...).",
  properties: {},
  crossProject: true,
  app: 'app',
  writes: true,
  idempotent: true,
  run({ project }) {
    const config = loadConfig(project.cwd);
    saveActiveHandoff(project.cwd, config);
    const files = syncTargets(project.cwd, config).map((f) => rel(project.cwd, f));
    return { text: files.length ? `Synced ${files.join(', ')}.` : 'No handoff to sync yet.', structured: { files } };
  },
});

registerTool({
  name: 'app_resume_prompt',
  title: 'Resume prompt',
  description: 'The prompt that starts a new chat from the active handoff, for one assistant.',
  properties: { provider: { type: 'string', description: 'Assistant id, e.g. claude, gemini, antigravity.', maxLength: 40 } },
  required: ['provider'],
  crossProject: true,
  app: 'app',
  run({ project }, { provider }) {
    if (!listProviders().some((p) => p.id === provider)) throw new ToolError(`Unknown assistant "${provider}".`);
    const text = resumePrompt(project.cwd, provider);
    return { text, structured: { provider, text } };
  },
});

module.exports = { dashboard };
