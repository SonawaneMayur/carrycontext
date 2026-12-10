// @ts-check
// MCP tools that read saved handoffs.
const { registerTool, ToolError } = require('../registry');
const { paths, branchPaths } = require('../../core/handoff');
const { catalog, search } = require('../../core/catalog');
const { currentBranch } = require('../../core/git');
const { readText, rel } = require('../../core/util');
const { isPacked } = require('../../core/pack');

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
/** Where a saved handoff is, for a listing: its path, marked when it is compressed or in an archive. */
const where = (cwd, file) => `${rel(cwd, file)}${isPacked(file) ? (file.endsWith('.md.gz') ? ', compressed' : ', archived') : ''}`;
const branchNames = (cwd) => catalog(cwd).map((b) => b.name).filter(Boolean);

registerTool({
  name: 'get_handoff',
  title: 'Get handoff',
  description:
    'The handoff for a branch: goal, current state, key decisions, verification, files, next steps. Without `branch`, the handoff of the branch checked out now. Start here when resuming work.',
  properties: {
    branch: { type: 'string', description: 'Git branch name. Leave it out for the checked-out branch.', maxLength: 250 },
  },
  crossProject: true,
  run({ project }, { branch }) {
    const file = branch ? branchPaths(project.cwd, branch).handoff : paths(project.cwd).handoff;
    const text = readText(file);
    if (text) return text;
    if (branch) {
      const known = branchNames(project.cwd);
      throw new ToolError(`No handoff for branch "${branch}" in ${project.name}.${known.length ? ` Branches with handoffs: ${known.join(', ')}.` : ''}`);
    }
    return `No handoff yet in ${project.name}${currentBranch(project.cwd) ? ` (branch ${currentBranch(project.cwd)})` : ''}. One is written when a session is saved.`;
  },
});

registerTool({
  name: 'list_handoffs',
  title: 'List saved handoffs',
  description: 'Saved handoffs by branch, newest first: one line per session with its title, what it was doing, when, which assistants, and verification counts. Handoffs of finished branches may be archived; they are listed and searched like the others.',
  properties: {
    branch: { type: 'string', description: 'Only this branch.', maxLength: 250 },
    limit: { type: 'integer', description: 'Most sessions to list (default 20).', minimum: 1, maximum: 200 },
  },
  crossProject: true,
  run({ project }, { branch, limit = 20 }) {
    const branches = catalog(project.cwd).filter((b) => branch === undefined || b.name === branch);
    if (!branches.length) return branch ? `No saved handoffs for branch "${branch}" in ${project.name}.` : `No saved handoffs in ${project.name} yet.`;
    const lines = [`# Saved handoffs · ${project.name}`];
    let left = limit;
    for (const b of branches) {
      if (left <= 0) break;
      lines.push('', `## ${b.name || '(no branch)'}`);
      for (const s of b.sessions.slice(0, left)) {
        const v = s.verification;
        const checks = v ? ` · ✅ ${v.verified} ⚠️ ${v.unverified} ❌ ${v.contradicted}` : '';
        const versions = s.versions.length > 1 ? ` · ${s.versions.length} versions` : '';
        lines.push(`- **${s.title || 'untitled'}**: ${s.description || s.goal || ''} _(${day(s.at)} · ${s.providers.join(', ') || 'unknown'}${versions}${checks} · ${where(project.cwd, s.file)})_`);
        left--;
      }
    }
    return lines.join('\n');
  },
});

registerTool({
  name: 'search_handoffs',
  title: 'Search saved handoffs',
  description: 'Saved handoffs containing every word of `query` (any branch, any session), newest first, with the text around the first match.',
  properties: {
    query: { type: 'string', description: 'Words to look for, e.g. "rate limit retry".', maxLength: 300 },
    limit: { type: 'integer', description: 'Most results (default 10).', minimum: 1, maximum: 50 },
  },
  required: ['query'],
  crossProject: true,
  run({ project }, { query, limit = 10 }) {
    if (!query.trim()) throw new ToolError('"query" is empty.');
    const hits = search(project.cwd, query, limit);
    if (!hits.length) return `No saved handoff in ${project.name} contains every word of "${query}".`;
    return [
      `# Handoffs matching "${query}" · ${project.name}`,
      ...hits.map((h) => `- **${h.session.title || 'untitled'}** on ${h.branch.name || '(no branch)'}, ${day(h.at)} (${where(project.cwd, h.file)}): ${h.snippet}`),
    ].join('\n');
  },
});

module.exports = {};
