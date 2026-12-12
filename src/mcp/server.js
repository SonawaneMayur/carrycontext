// @ts-check
// CarryContext's MCP server: the protocol handlers that expose the tools in src/mcp/tools/ to an
// assistant. Started by `carrycontext mcp` (see src/mcp/clients.js for how assistants launch it).
//
// Guarantees, whatever a tool does:
//  - settings are read again on every call, so switching a tool or the server off applies at once;
//  - a call reads only the server's own project, or one the user allowed, named by name;
//  - arguments are checked against the tool's schema before it runs;
//  - every result is sanitized again (secrets, paths) and cut to carrycontext.mcp.maxResultChars;
//  - no tool writes project files or uses the network (report_task_result writes only to the plan's
//    files in CarryContext's own store).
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

/**
 * @param {Object} opts
 * @param {string} opts.cwd       the project this server belongs to
 * @param {string} opts.version   CarryContext's version, reported to the client
 * @param {() => import('../core/config').Config} [opts.getConfig]
 * @returns {import('./protocol').Handlers}
 */
function createServer({ cwd, version, getConfig = () => loadConfig(cwd) }) {
  const state = () => {
    const config = getConfig();
    const projects = resolveProjects(cwd, config.mcp.allowedProjects);
    return { config, projects, crossProject: projects.length > 1 };
  };

  return {
    initialize: (params) => ({
      protocolVersion: negotiateVersion(params.protocolVersion),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'carrycontext', title: 'CarryContext', version },
      instructions: placementAsked(state().config) ? `${INSTRUCTIONS}\n${PLACEMENT_LINE}` : INSTRUCTIONS,
    }),

    ping: () => ({}),

    'notifications/initialized': () => undefined,
    'notifications/cancelled': () => undefined,

    'tools/list': () => {
      const { config, crossProject } = state();
      return { tools: listTools().filter((t) => isEnabled(t, config)).map((t) => describe(t, crossProject)) };
    },

    'tools/call': async (params) => {
      const { config, projects, crossProject } = state();
      const tool = typeof params.name === 'string' ? getTool(params.name) : undefined;
      if (!tool) throw new RpcError(ERR.INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
      if (!isEnabled(tool, config)) {
        const why = config.mcp.enabled ? `carrycontext.mcp.tools.${tool.name} is false` : 'carrycontext.mcp.enabled is false';
        return toolError(`The ${tool.name} tool is turned off in CarryContext's settings (${why}).`);
      }
      let project = projects[0];
      try {
        const { project: name, ...args } = checkArgs(tool, params.arguments, crossProject);
        project = pickProject(projects, name);
        const text = await tool.run({ project, projects, config }, args);
        return { content: [{ type: 'text', text: finish(text, project, config) }] };
      } catch (e) {
        if (e instanceof ToolError) return toolError(finish(e.message, project, config));
        throw e;
      }
    },
  };
}

/** Sanitize (secrets, personal paths) against the project the text came from, and cap its length. */
const finish = (text, project, config) => truncate(sanitize(String(text), { cwd: project.cwd, redact: config.redact }).text, config.mcp.maxResultChars);

/** A tool failure the assistant can act on: reported in the result, as MCP specifies. */
const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true });

module.exports = { createServer, INSTRUCTIONS };
