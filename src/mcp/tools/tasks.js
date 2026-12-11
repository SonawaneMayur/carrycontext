// @ts-check
// MCP tool for a task's session to report its result: it writes result.md in the plan's folder in
// the shared store, whatever folder the session runs in (a task's worktree has no tasks/ folder),
// adds "## Revision N" on a later report, links the result to its task in the lineage graph and
// sets the task to done. A task no plan knows is refused. See src/core/tasks/results.js.
const { registerTool, ToolError } = require('../registry');
const { RESULT_SCHEMA, reportResult } = require('../../core/tasks/results');
const { TaskError } = require('../../core/tasks/store');

registerTool({
  name: 'report_task_result',
  title: 'Report task result',
  description:
    "Report the result of a task from a CarryContext plan, when you finish it (or stop). Writes the task's result.md in the plan's store (never in your folder) in the plan's result format, and sets the task to done. Call it again after more work: it adds a revision and keeps the earlier one. `task` is the Tag in the brief's header.",
  properties: /** @type {any} */ (RESULT_SCHEMA.properties),
  required: RESULT_SCHEMA.required,
  writes: true,
  run({ project, config }, args) {
    let res;
    try {
      res = reportResult(project.cwd, args, { redact: config.redact });
    } catch (e) {
      if (e instanceof TaskError) throw new ToolError(e.message);
      throw e;
    }
    const { task, plan, file, revision, warnings } = res;
    return [
      `Wrote ${revision > 1 ? `revision ${revision} of ` : ''}${task.id}'s result: ${file}`,
      `Task ${task.tag} (${task.id}) of plan ${plan.tag} (${plan.id}) is ${task.status}.`,
      ...warnings.map((w) => `Note: ${w}`),
      'The main session checks it with Collect Task Results before accepting it.',
    ].join('\n');
  },
});

module.exports = {};
