// @ts-check
// MCP tool that searches the append-only decision log.
const { registerTool } = require('../registry');
const { listLogs, searchDecisions, verifyLog, countEntries } = require('../../core/decisions');

registerTool({
  name: 'search_decisions',
  title: 'Search decisions',
  description:
    'Decisions and constraints recorded on this project (append-only log, every branch), with when, where they came from and whether the log is unchanged since written. Without `query`, the newest. Check here before changing an approach.',
  properties: {
    query: { type: 'string', description: 'Words to look for (typos are tolerated). Leave it out for the newest decisions.', maxLength: 300 },
    branch: { type: 'string', description: 'Only this branch.', maxLength: 250 },
    limit: { type: 'integer', description: 'Most decisions (default 20).', minimum: 1, maximum: 200 },
  },
  crossProject: true,
  run({ project, config }, { query = '', branch, limit = 20 }) {
    const logs = listLogs(project.cwd).filter((l) => branch === undefined || l.branch === branch);
    if (!logs.length) {
      const off = config.decisions?.log === false ? ' The decision log is turned off (carrycontext.decisions.log).' : '';
      return `No decisions logged in ${project.name}${branch ? ` for branch "${branch}"` : ''} yet.${off}`;
    }
    const integrity = logs.map((l) => {
      const v = verifyLog(l.file);
      return `- ${l.branch || '(no branch)'}: ${v.intact ? `✅ ${countEntries(v.count)}, none changed since written` : `⚠️ ${v.problem?.reason}; treat its entries with care`}`;
    });
    const found = searchDecisions(project.cwd, { query, branch, limit });
    const head = query ? `# Decisions matching "${query}" · ${project.name}` : `# Newest decisions · ${project.name}`;
    const body = found.length
      ? found.map(({ branch: b, entry: e }) => `- ${e.text} _(${[b || '(no branch)', `#${e.seq}`, e.ts.slice(0, 10), e.source].filter(Boolean).join(' · ')})_`)
      : [`No decision matches "${query}".`];
    return [head, '', ...body, '', '**Log integrity:**', ...integrity].join('\n');
  },
});

module.exports = {};
