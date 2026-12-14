// @ts-check
// The built-in MCP tools. A new tool: add a module next to these that calls registerTool(), and
// require it here. Its on/off switch (carrycontext.mcp.tools.<name>) works without further code.
require('./handoffs');
require('./decisions');
require('./lineage');
require('./placement');
require('./projects');
require('./tasks');
require('./app'); // the dashboard's: listed only by `carrycontext mcp --antigravity`

module.exports = require('../registry');
