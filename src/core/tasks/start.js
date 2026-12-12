// @ts-check
// Start Task: the task's story, from plan.json. Reuses startStory (a branch in its own folder and
// window, with a new chat), after seeding the branch's handoff with the task's brief, so the new
// session starts from the task and the store's absolute paths. Then marks the task in-progress.
//
// The Claude CLI takes --model and --effort (checked with `claude --help`, Claude Code 2.1.341).
// When carrycontext.tasks.passModel is on, the new window starts `claude --model … --effort …`
// in a terminal with the start message, instead of a plain new chat. Otherwise the recommendation
// is only shown. Other providers' model choice stays in their own UI.
//
// Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { dataDir } = require('../config');
const { readText, writeFile, readJson, shellQuoteFor } = require('../util');
const { redactSecrets } = require('../../security/secrets');
const { gitAvailable, validBranchName, defaultBase, git } = require('../git');
const { storyPlan, startStory, branchPaths, renderDoc } = require('../handoff');
const { sections, startMessage } = require('./render');
const { TaskError, findTask, whereOf, changeStatuses, today } = require('./store');
const { EFFORTS } = require('../advisor');

const MARKER = 'start-task.json';
const CLI_MODEL = /^[A-Za-z0-9][\w.:-]{0,79}$/;

/** @type {{model: boolean, effort: boolean} | undefined} */
let flagsCache;

/**
 * Whether the Claude CLI takes --model and --effort, from its --help. Cached; false when it isn't installed.
 * @param {(bin: string, args: string[]) => string} [run]
 */
function claudeFlags(run) {
  if (!run && flagsCache) return flagsCache;
  let help = '';
  try {
    help = (run || ((bin, args) => execFileSync(bin, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })))('claude', ['--help']);
  } catch {
    help = '';
  }
  const flags = { model: /^\s*--model\b/m.test(help), effort: /^\s*--effort\b/m.test(help) };
  if (!run) flagsCache = flags;
  return flags;
}

/**
 * The terminal command that starts a task's Claude session with its model and effort, or null
 * when a value isn't safe to put in a command or the CLI doesn't take it.
 * @param {{cliModel?: string, effort?: string, message: string}} start
 * @param {{model: boolean, effort: boolean}} flags
 * @param {string} [platform]
 */
function claudeCommand(start, flags, platform = process.platform) {
  const quote = shellQuoteFor(platform);
  const args = ['claude'];
  if (flags.model && start.cliModel && CLI_MODEL.test(start.cliModel)) args.push('--model', start.cliModel);
  if (flags.effort && start.effort && EFFORTS.includes(start.effort)) args.push('--effort', start.effort);
  if (args.length === 1) return null;
  // One line: a line break inside a quoted argument breaks terminal launches on Windows cmd.
  return `${args.join(' ')} ${quote(start.message.replace(/\s*\n\s*/g, ' '))}`;
}

/**
 * The task's starting handoff: its brief, the store's paths, and the message to begin with.
 * @param {string} cwd
 * @param {any} config
 * @param {import('./store').PlanEntry} entry
 * @param {import('./render').PlanTask} task
 * @param {{folder: string, branch: string, base: string}} story
 */
function taskHandoff(cwd, config, entry, task, story) {
  const where = whereOf(cwd, entry);
  const briefFile = path.join(entry.dir, task.folder, 'brief.md');
  const brief = readText(briefFile) || '';
  const parts = sections(brief);
  const message = startMessage(entry.plan, task, where);
  const doc = renderDoc({
    cwd: story.folder,
    branch: story.branch,
    sections: {
      Goal: `Task ${task.id}: ${task.title}. ${parts.get('Goal') || ''}`.trim(),
      Background: [
        `Part of plan ${entry.plan.tag} (${entry.plan.id}): ${entry.plan.title}. Task tag ${task.tag}.`,
        `The brief is \`${briefFile}\` and the plan is \`${path.join(entry.dir, 'README.md')}\`. Plan files live only in the main checkout's store, under \`${entry.dir}/\`: never in this folder.`,
        task.model ? `Recommended model / effort: ${task.model} / ${task.effort}. ${task.reason || ''}`.trim() : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      'Current state': `_A new task on \`${story.branch}\`, from \`${story.base}\`. Nothing done yet._`,
      'Task brief': brief.replace(/^<!--[^\n]*-->\n/, '').replace(/^# /m, '### ').replace(/^## /gm, '#### '),
      'Next steps': `- ${message}`,
    },
    sources: [],
    trigger: `task:start:${task.tag}`,
    summarizer: 'none',
    session: story.branch,
    description: `task ${task.id} of ${entry.plan.id}`,
    lineage: { task: { tag: task.tag, taskId: task.id }, sessionIds: [], topics: [] },
  });
  // Secrets are redacted, but paths are left as they are: sanitize() would make the store's absolute
  // paths relative to the main folder, which point at nothing from the task's folder. The brief's
  // text was cleaned when the plan was written.
  return { doc: config.redact?.enabled === false ? doc : redactSecrets(doc, config.redact?.extraPatterns).text, message };
}

/**
 * What Start Task would do, without doing it.
 * @param {string} cwd
 * @param {any} config
 * @param {string} ref
 */
function taskStory(cwd, config, ref) {
  const { entry, task } = findTask(cwd, ref);
  if (task.status === 'blocked') {
    const waiting = task.needs.filter((n) => entry.plan.tasks.find((t) => t.id === n)?.status !== 'accepted');
    throw new TaskError(`${task.id} is blocked: ${waiting.join(', ') || 'its needs'} must be accepted first.`);
  }
  if (task.status !== 'ready') throw new TaskError(`${task.id} is ${task.status}, so it can't be started again. Only a ready task starts.`);
  const base = entry.plan.base || defaultBase(cwd) || 'main';
  const story = storyPlan(cwd, config, { id: task.id, title: task.title, base, branch: task.branch });
  // The folder also names the plan: every plan has a T1, and one plan's T1 must not take another's folder.
  story.folder = `${story.folder}-${String(entry.plan.id).replace(/[^\w.-]/g, '-')}`;
  return { entry, task, story };
}

/**
 * Start a ready task: seed its handoff, start its story, mark it in-progress.
 * @param {string} cwd
 * @param {any} config
 * @param {string} ref
 * @param {{fetch?: boolean, passModel?: boolean, flags?: {model: boolean, effort: boolean}, now?: Date, by?: string, cliModel?: string}} [opts]
 *   cliModel: the advisor's CLI model id for the task's tier (plan.json keeps only the display name)
 */
function startTask(cwd, config, ref, { fetch = true, passModel = false, flags, now = new Date(), by = 'user', cliModel } = {}) {
  const { entry, task, story } = taskStory(cwd, config, ref);
  if (!gitAvailable()) throw new TaskError('Starting a task needs git.');
  if (!validBranchName(cwd, story.branch)) throw new TaskError(`"${story.branch}" isn't a valid branch name.`);
  if (fs.existsSync(story.folder)) throw new TaskError(`${story.folder} already exists, so it was left alone.`);
  const seeded = branchPaths(cwd, story.branch).handoff;
  const { doc, message } = taskHandoff(cwd, config, entry, task, story);
  const fresh = !fs.existsSync(seeded);
  if (fresh) writeFile(seeded, doc); // startStory's own seed keeps a handoff that exists
  let started;
  try {
    started = startStory(cwd, config, story, { fetch });
  } catch (e) {
    if (fresh) fs.rmSync(seeded, { force: true });
    throw e;
  }
  /** @type {string | null} */
  let command = null;
  if (passModel) {
    command = claudeCommand({ cliModel: cliModel || task.cliModel, effort: task.effort, message }, flags || claudeFlags());
    if (command) {
      // The new window starts this command instead of a plain chat.
      fs.rmSync(path.join(dataDir(story.folder), 'start-chat'), { force: true });
      writeFile(path.join(dataDir(story.folder), MARKER), `${JSON.stringify({ task: task.tag, cliModel: cliModel || task.cliModel, effort: task.effort, message })}\n`);
    }
  }
  const head = git(cwd, ['rev-parse', '--short', story.branch]) || '';
  const res = changeStatuses(cwd, entry, [{ id: task.id, status: 'in-progress', set: { worktree: started.folder, ...(head ? { startedFrom: head } : {}) } }], {
    by,
    text: `${task.id} started in ${path.basename(started.folder)} on ${story.branch} from ${started.from}.`,
    now,
  });
  return { entry, task: { ...task, status: 'in-progress' }, story: started, message, command, warnings: res.warnings, date: today(now) };
}

/**
 * The command a new task window should start (passModel), once: the marker is removed when read.
 * @param {string} folder
 */
function takeStartCommand(folder, platform = process.platform) {
  const file = path.join(dataDir(folder), MARKER);
  const start = readJson(file, null);
  if (!start) return null;
  fs.rmSync(file, { force: true });
  if (typeof start.message !== 'string') return null;
  return claudeCommand(start, { model: true, effort: true }, platform);
}

module.exports = { claudeFlags, claudeCommand, taskHandoff, taskStory, startTask, takeStartCommand, MARKER };
