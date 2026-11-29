// @ts-check
// MCP tool that lists the projects this server may read.
const { registerTool } = require('../registry');
const { paths } = require('../../core/handoff');
const { listLogs } = require('../../core/decisions');
const { currentBranch } = require('../../core/git');
const { mtime } = require('../../core/util');

registerTool({
  name: 'list_projects',
  title: 'List projects',
  description:
    'Projects whose handoffs and decisions you may read: this one, plus any the user allowed. Use a name from here as `project` in the other tools.',
  properties: {},
  run({ projects }) {
    const lines = projects.map((p) => {
      const updated = mtime(paths(p.cwd).handoff);
      const branch = currentBranch(p.cwd);
      const decisions = listLogs(p.cwd).length;
      return `- **${p.name}**${p.home ? ' (this project)' : ''}${branch ? ` · branch ${branch}` : ''} · ${updated ? `handoff updated ${new Date(updated).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'no handoff yet'}${decisions ? ` · ${decisions} decision log${decisions === 1 ? '' : 's'}` : ''}`;
    });
    const only = projects.length === 1 ? '\n\nOnly this project is available. The user can allow others in carrycontext.mcp.allowedProjects.' : '';
    return `# Projects\n\n${lines.join('\n')}${only}`;
  },
});

module.exports = {};
