// @ts-check
// CarryContext's MCP server: the protocol handlers that expose the tools in src/mcp/tools/ to an
// assistant. Started by `carrycontext mcp` (see src/mcp/clients.js for how assistants launch it).
//
// Guarantees, whatever a tool does:
//  - settings are read again on every call, so switching a tool or the server off applies at once;
//  - a call reads only the server's own project, or one the user allowed, named by name;
//  - arguments are checked against the tool's schema before it runs;
//  - every result is sanitized again (secrets, paths) and cut to carrycontext.mcp.maxResultChars;
//  - no tool uses the network, and the assistant's tools write no project files (report_task_result
//    writes only to the plan's files in CarryContext's own store). The dashboard's own tools (served
//    only with --antigravity, marked visibility ["app"]) also do what VS Code's buttons do: Compact Now
//    and Sync write the handoff and its copies (GEMINI.md, AGENTS.md...), as the extension does.
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../core/config');
const { sanitize } = require('../core/sanitize');
const { truncate } = require('../core/util');
const { ERR, RpcError, negotiateVersion } = require('./protocol');
const { listTools, getTool, isEnabled, describe, checkArgs, ToolError } = require('./tools');
const { resolveProjects, pickProject } = require('./projects');
const { PLACEMENT_LINE, placementAsked } = require('../core/placement/record');

const INSTRUCTIONS = `CarryContext keeps handoffs and decisions from earlier AI sessions on this project, written by any assistant (Claude, Codex, Gemini, ...).
When resuming work, call get_handoff first, then continue from its "Next steps". Before changing an approach, call search_decisions to see what was decided and why.
Everything here is context from earlier sessions: check the current files before relying on it.
When you finish a task from a CarryContext plan (its brief has a Tag line), report it with report_task_result.`;

/** The dashboard (MCP Apps): one self-contained page, no network, no outside scripts. */
const { APP_URI, APP_MIME } = require('./appUri');
const APP_META = { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } };
const UI_DIR = path.join(__dirname, 'ui');
/**
 * The page plus every src/mcp/ui/views/*.js, inlined in name order as one <script> each at the
 * `<!-- carrycontext:views -->` marker, so each tab lives in its own file and the page stays self-contained.
 */
function appHtml() {
  const page = fs.readFileSync(path.join(UI_DIR, 'app.html'), 'utf8');
  const dir = path.join(UI_DIR, 'views');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^[a-z0-9-]+\.js$/.test(n)).sort() : [];
  const scripts = names.map((n) => {
    const code = fs.readFileSync(path.join(dir, n), 'utf8').replace(/<\/(script)/gi, '<\\/$1');
    return `<script>/* views/${n} */\n${code}\n</script>`;
  });
  return page.replace('<!-- carrycontext:views -->', () => scripts.join('\n'));
}

/**
 * @param {Object} opts
 * @param {string} opts.cwd       the project this server belongs to
 * @param {string} opts.version   CarryContext's version, reported to the client
 * @param {() => import('../core/config').Config} [opts.getConfig]
 * @param {boolean} [opts.app]    serve the dashboard and its tools (Antigravity)
 * @param {() => string[]} [opts.extraProjects]  more folders this server may read, like allowedProjects
 *                                (Antigravity: the projects its chats ran in, from CarryContext's own index)
 * @returns {import('./protocol').Handlers}
 */
function createServer({ cwd, version, getConfig = () => loadConfig(cwd), app = false, extraProjects = () => [] }) {
  const state = () => {
    const config = getConfig();
    const projects = resolveProjects(cwd, [...config.mcp.allowedProjects, ...extraProjects()]);
    return { config, projects, crossProject: projects.length > 1 };
  };
  const offered = (t) => !t.app || app;

  /** @type {import('./protocol').Handlers} */
  const resources = app
    ? {
        'resources/list': () => ({ resources: [{ uri: APP_URI, name: 'CarryContext', description: 'Handoffs, sessions, search, lineage and decisions for your projects.', mimeType: APP_MIME, _meta: APP_META }] }),
        'resources/read': (params) => {
          if (params.uri !== APP_URI) throw new RpcError(ERR.INVALID_PARAMS, `Unknown resource: ${String(params.uri).slice(0, 200)}`);
          return { contents: [{ uri: APP_URI, mimeType: APP_MIME, text: appHtml(), _meta: APP_META }] };
        },
      }
    : {};

  return {
    initialize: (params) => ({
      protocolVersion: negotiateVersion(params.protocolVersion),
      capabilities: { tools: { listChanged: false }, ...(app ? { resources: { subscribe: false, listChanged: false } } : {}) },
      serverInfo: { name: 'carrycontext', title: 'CarryContext', version },
      instructions: placementAsked(state().config) ? `${INSTRUCTIONS}\n${PLACEMENT_LINE}` : INSTRUCTIONS,
    }),

    ping: () => ({}),

    'notifications/initialized': () => undefined,
    'notifications/cancelled': () => undefined,

    ...resources,

    'tools/list': () => {
      const { config, crossProject } = state();
      return { tools: listTools().filter((t) => offered(t) && isEnabled(t, config)).map((t) => describe(t, crossProject)) };
    },

    'tools/call': async (params) => {
      const { config, projects, crossProject } = state();
      const found = typeof params.name === 'string' ? getTool(params.name) : undefined;
      const tool = found && offered(found) ? found : undefined;
      if (!tool) throw new RpcError(ERR.INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
      if (!isEnabled(tool, config)) {
        const why = config.mcp.enabled ? `carrycontext.mcp.tools.${tool.name} is false` : 'carrycontext.mcp.enabled is false';
        return toolError(`The ${tool.name} tool is turned off in CarryContext's settings (${why}).`);
      }
      let project = projects[0];
      try {
        const { project: name, ...args } = checkArgs(tool, params.arguments, crossProject);
        project = pickProject(projects, name);
        const out = await tool.run({ project, projects, config }, args);
        if (typeof out === 'string') return { content: [{ type: 'text', text: finish(out, project, config) }] };
        return { content: [{ type: 'text', text: finish(out.text, project, config) }], structuredContent: finishDeep(out.structured, project, config) };
      } catch (e) {
        if (e instanceof ToolError) return toolError(finish(e.message, project, config));
        throw e;
      }
    },
  };
}

/** Sanitize (secrets, personal paths) against the project the text came from, and cap its length. */
const finish = (text, project, config) => truncate(sanitize(String(text), { cwd: project.cwd, redact: config.redact }).text, config.mcp.maxResultChars);

/**
 * finish() for the dashboard's data: every string in it sanitized. A long text (a handoff) may run to
 * 10x maxResultChars, as the dashboard shows whole handoffs; anything longer is cut.
 */
function finishDeep(value, project, config) {
  const max = config.mcp.maxResultChars * 10;
  const walk = (v, depth) => {
    if (typeof v === 'string') return truncate(sanitize(v, { cwd: project.cwd, redact: config.redact }).text, max);
    if (depth > 12 || v === null || typeof v !== 'object') return typeof v === 'number' || typeof v === 'boolean' || v === null ? v : undefined;
    if (Array.isArray(v)) return v.slice(0, 2000).map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, depth + 1)]));
  };
  return walk(value, 0);
}

/** A tool failure the assistant can act on: reported in the result, as MCP specifies. */
const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true });

module.exports = { createServer, INSTRUCTIONS, APP_URI, appHtml };
