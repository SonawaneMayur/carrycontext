// @ts-check
// Which projects an MCP server may read: always its own, plus the folders the user listed in
// carrycontext.mcp.allowedProjects (a user-only setting, so a repo can't add itself or others).
// Assistants refer to projects by name only. Paths never go into or come out of a tool call, so
// an assistant can't ask for a folder that isn't on the list, and never learns where one is.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolError } = require('./registry');

/** @typedef {import('./registry').Project} Project */

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

const expandHome = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(2)) : p);

/**
 * The server's own project first, then each allowed folder that exists, each with a short
 * unique name: the folder name, with its parent's name added when two share one.
 * @param {string} home
 * @param {string[]} allowed
 * @returns {Project[]}
 */
function resolveProjects(home, allowed) {
  const homeReal = real(home) || path.resolve(home);
  const seen = new Set([homeReal]);
  /** @type {string[]} */
  const others = [];
  for (const entry of allowed) {
    if (!path.isAbsolute(expandHome(entry))) continue; // a relative path would depend on where the server starts
    const dir = real(expandHome(entry));
    if (!dir || seen.has(dir) || !fs.statSync(dir).isDirectory()) continue;
    seen.add(dir);
    others.push(dir);
  }
  const all = [homeReal, ...others];
  const names = uniqueNames(all);
  return all.map((cwd, i) => ({ name: names[i], cwd: i === 0 ? home : cwd, home: i === 0 }));
}

/** "api", or "work/api" and "personal/api" when two folders are both called api. */
function uniqueNames(dirs) {
  const base = dirs.map((d) => path.basename(d) || d);
  const names = dirs.map((d, i) => (base.filter((b) => b === base[i]).length > 1 ? `${path.basename(path.dirname(d))}/${base[i]}` : base[i]));
  return names.map((n, i) => (names.indexOf(n) === i ? n : `${n}-${i + 1}`));
}

/**
 * The project a call asks for. No name means the server's own.
 * @param {Project[]} projects
 * @param {string | undefined} name
 * @returns {Project}
 */
function pickProject(projects, name) {
  if (name === undefined || name === '') return projects[0];
  const found = projects.find((p) => p.name === name);
  if (!found) throw new ToolError(`No project named "${name}" is available. Call list_projects to see the names you can use.`);
  return found;
}

module.exports = { resolveProjects, pickProject };
