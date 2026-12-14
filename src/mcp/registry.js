// @ts-check
// MCP tools as a registry. To add one, create a module in src/mcp/tools/ that calls registerTool()
// and require it from src/mcp/tools/index.js. Every tool can be switched off with
// carrycontext.mcp.tools.<name>; the server checks arguments against the tool's schema before
// calling it, so a tool only ever sees the properties it declared, with the right types.

/**
 * @typedef {{name: string, cwd: string, home: boolean}} Project
 *
 * @typedef {Object} ToolContext
 * @property {Project} project       the project this call reads (the server's own unless `project` was given)
 * @property {Project[]} projects    every project this server may read, its own first
 * @property {import('../core/config').Config} config
 *
 * @typedef {Object} PropertySchema
 * @property {'string' | 'integer' | 'boolean' | 'array' | 'object'} type
 * @property {string} description
 * @property {number} [maxLength]
 * @property {number} [minimum]
 * @property {number} [maximum]
 * @property {readonly string[]} [enum]
 * @property {any} [items]        for 'array': the items' schema (src/core/schema.js)
 * @property {number} [minItems]
 * @property {number} [maxItems]
 * @property {Record<string, any>} [properties]   for 'object'
 * @property {string[]} [required]
 *
 * @typedef {Object} Tool
 * @property {string} name           snake_case, also the key of its on/off setting
 * @property {string} title
 * @property {string} description    what it returns, for the assistant
 * @property {Record<string, PropertySchema>} properties
 * @property {string[]} [required]
 * @property {boolean} [crossProject]   accepts `project` (only offered when other projects are allowed)
 * @property {boolean} [defaultEnabled] on unless the user switches it off (default true)
 * @property {boolean} [writes]       it writes in CarryContext's store, never a project file: a task's result,
 *                                   or a link in the lineage graph; tools only read otherwise
 * @property {boolean} [idempotent]   a tool that writes, but where repeating the same call adds nothing
 * @property {'app' | 'opener'} [app]  part of the dashboard (MCP Apps): listed only by a server started
 *                                   with the dashboard (`carrycontext mcp --antigravity`). 'app': called by
 *                                   the dashboard only (visibility ["app"]); 'opener': the model opens it
 * @property {Record<string, any>} [meta]   the tool's `_meta` in tools/list
 * @property {(ctx: ToolContext, args: Record<string, any>) => ToolOutput | Promise<ToolOutput>} run
 *
 * @typedef {string | {text: string, structured: Record<string, any>}} ToolOutput   structured: for the dashboard
 */

/** Thrown by a tool for a problem the assistant can fix (bad branch, unknown project...). */
class ToolError extends Error {}

/** @type {Map<string, Tool>} */
const tools = new Map();
const { check } = require('../core/schema');

/** @param {Tool} tool */
function registerTool(tool) {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name)) throw new Error(`MCP tool name "${tool.name}" must be snake_case`);
  if (tools.has(tool.name)) throw new Error(`MCP tool "${tool.name}" is already registered`);
  tools.set(tool.name, tool);
}

const listTools = () => [...tools.values()];
const getTool = (name) => tools.get(name);

/** Whether the user's settings allow a tool: carrycontext.mcp.tools.<name>, else its default. */
const isEnabled = (tool, config) => config.mcp.enabled && (config.mcp.tools[tool.name] ?? tool.defaultEnabled !== false);

const PROJECT_PROPERTY = {
  type: /** @type {'string'} */ ('string'),
  description: 'Name of another project, as list_projects gives it. Leave it out for the project this server belongs to.',
  maxLength: 200,
};

/**
 * The tool as tools/list describes it. `project` is only offered when other projects are
 * allowed, so assistants don't try it otherwise.
 * @param {Tool} tool
 * @param {boolean} crossProject
 */
function describe(tool, crossProject) {
  const properties = { ...tool.properties, ...(tool.crossProject && crossProject ? { project: PROJECT_PROPERTY } : {}) };
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: { type: 'object', properties, required: tool.required || [], additionalProperties: false },
    // CarryContext tools read local files; the few that write only add to CarryContext's own store and
    // delete nothing. A writing tool is idempotent only when it says so (a repeated link adds nothing;
    // a repeated result adds a revision).
    annotations: { title: tool.title, readOnlyHint: !tool.writes, destructiveHint: false, idempotentHint: !tool.writes || tool.idempotent === true, openWorldHint: false },
    ...(tool.meta || tool.app === 'app' ? { _meta: { ...tool.meta, ...(tool.app === 'app' ? { ui: { ...tool.meta?.ui, visibility: ['app'] } } : {}) } } : {}),
  };
}

/**
 * Check arguments against a tool's schema: an object, only declared properties, required ones
 * present, right types and bounds. Returns the arguments; throws ToolError otherwise.
 * @param {Tool} tool
 * @param {any} args
 * @param {boolean} crossProject
 */
function checkArgs(tool, args, crossProject) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new ToolError('Arguments must be an object.');
  const { properties } = describe(tool, crossProject).inputSchema;
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      throw new ToolError(key === 'project' && tool.crossProject ? 'Only this project is available: other projects must be allowed in carrycontext.mcp.allowedProjects first.' : `Unknown argument "${key}".`);
    }
  }
  for (const key of tool.required || []) if (args[key] === undefined) throw new ToolError(`Missing argument "${key}".`);
  for (const [key, value] of Object.entries(args)) {
    const p = properties[key];
    if (p.type === 'string' && typeof value !== 'string') throw new ToolError(`"${key}" must be a string.`);
    if (p.type === 'boolean' && typeof value !== 'boolean') throw new ToolError(`"${key}" must be true or false.`);
    if (p.type === 'integer' && !Number.isInteger(value)) throw new ToolError(`"${key}" must be a whole number.`);
    if (p.maxLength !== undefined && typeof value === 'string' && value.length > p.maxLength) throw new ToolError(`"${key}" is longer than ${p.maxLength} characters.`);
    if (p.minimum !== undefined && value < p.minimum) throw new ToolError(`"${key}" must be at least ${p.minimum}.`);
    if (p.maximum !== undefined && value > p.maximum) throw new ToolError(`"${key}" must be at most ${p.maximum}.`);
    if (p.enum && !p.enum.includes(value)) throw new ToolError(`"${key}" must be one of ${p.enum.join(', ')}.`);
    if (p.type === 'array' || p.type === 'object') {
      const problems = check(/** @type {any} */ (p), value, `"${key}"`);
      if (problems.length) throw new ToolError(problems.join(' '));
    }
  }
  return args;
}

module.exports = { ToolError, registerTool, listTools, getTool, isEnabled, describe, checkArgs };
