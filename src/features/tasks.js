// @ts-check
// Task planning in VS Code: Plan Tasks… (and /plan in the chat), Start Task…, Collect Task Results
// (and /collect), Accept Task and Remove Task Folder…, plus a watcher that marks a task done when its
// result.md is written by hand. The work is in src/core/tasks/ and src/core/advisor.js.
//
// What runs, and when:
//   - Nothing is written before the user confirms a plan (Write plan).
//   - Collect Task Results only reads git and files, then writes report.md. Project code runs only
//     when the user clicks Run checks: carrycontext.tasks.checkCommands, in a visible terminal in
//     each task's folder.
//   - Start Task starts the Claude CLI with --model and --effort only when the user turned on
//     carrycontext.tasks.passModel.
const path = require('path');
const fs = require('fs');
const { chooseModel, NoModelError } = require('../core/chat/models');
const { lmAdapter, fromLanguageModel, registerChatCommand } = require('./chat');
const { currentBranch, defaultBase, git } = require('../core/git');
const { tildify } = require('../core/util');
const { storeDir } = require('../core/config');
const { normalizeTiers } = require('../core/advisor');
const { proposePlan, preparePlan, reviewText, editableJson, extractJson, planProblems, PlanError } = require('../core/tasks/plan');
const { TaskError, listPlans, loadPlan, findTask, writePlan, acceptTask, recentSession, tasksRoot } = require('../core/tasks/store');
const { adoptResults } = require('../core/tasks/results');
const { writeReport, summaryLine, checkPlan, activePlans, OK, NONE } = require('../core/tasks/collect');
const { moveStray, removeTaskFolder, taskFolder } = require('../core/tasks/strays');
const { taskStory, startTask, takeStartCommand, claudeFlags } = require('../core/tasks/start');

const PLANNER_FILES = 400;
/** A stray that Move to store still has to save. */
const unsaved = (s) => s.where === 'folder' || !s.saved;

/**
 * @typedef {Object} TasksDeps
 * @property {() => string | undefined} cwd
 * @property {() => import('../core/config').Config} config
 * @property {(provider: string) => Promise<string | undefined>} getApiKey
 * @property {{appendLine: (line: string) => void}} [output]
 * @property {any} [vscode]    for tests
 * @property {Partial<import('../core/chat/models').ChooseOptions>} [models]   for tests
 * @property {(cwd: string) => {model: boolean, effort: boolean}} [flags]   for tests
 */

/** The task settings: user-only (src/core/config.js USER_ONLY), so a repo can't choose what runs in a terminal. */
const taskSettings = (config) => ({ tiers: config.advisor?.tiers || normalizeTiers(undefined), passModel: config.tasks?.passModel === true, checkCommands: config.tasks?.checkCommands || [] });

/** Project files for the planner to name: what git tracks, sanitized later with the plan. */
function projectFiles(cwd) {
  const out = git(cwd, ['ls-files']);
  return (out || '').split('\n').filter((f) => f && !f.startsWith('.carrycontext/') && !/(^|\/)(node_modules|fixtures)\//.test(f)).slice(0, PLANNER_FILES);
}

/**
 * @param {{subscriptions: {dispose(): any}[], extensionPath?: string}} context
 * @param {TasksDeps} deps
 */
function register(context, deps) {
  const vscode = deps.vscode || require('vscode');
  const log = (line) => deps.output?.appendLine(line);
  /** Plans proposed in the chat, waiting for Write plan or Edit. Nothing is on disk yet. */
  const pending = new Map();
  /** The last collect, for Run checks and Move to store. */
  let lastCollect = null;

  const fail = (e) => {
    if (e instanceof TaskError || e instanceof PlanError || e instanceof NoModelError) return vscode.window.showWarningMessage(`CarryContext: ${e.message}`);
    log?.(`[error] tasks: ${e.stack || e.message}`);
    return vscode.window.showErrorMessage(`CarryContext: ${e.message}`);
  };
  const guard = (fn) => async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      return fail(e);
    }
  };
  const needFolder = () => {
    const dir = deps.cwd();
    if (!dir) throw new TaskError('Open a folder first.');
    return dir;
  };

  async function model(requestModel) {
    const config = deps.config();
    return (await chooseModel({ setting: config.chat?.model, requestModel, lm: lmAdapter(vscode), config, getApiKey: deps.getApiKey, ...deps.models })).model;
  }

  async function prepare(dir, goal, chatModel, token) {
    const m = chatModel || (await model());
    const { plan } = await proposePlan({ goal, model: m, files: projectFiles(dir), token });
    const prepared = preparePlan(plan, { cwd: dir, redact: deps.config().redact, tiers: taskSettings(deps.config()).tiers });
    return { prepared, parent: recentSession(dir, currentBranch(dir)), model: m.label };
  }

  async function showMarkdown(content) {
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content });
    await Promise.resolve(vscode.commands.executeCommand('markdown.showPreview', doc.uri)).catch(() => vscode.window.showTextDocument(doc));
  }

  function write(dir, { prepared, parent }) {
    const base = defaultBase(dir) || currentBranch(dir) || 'main';
    const entry = writePlan(dir, prepared, { parent: parent ? { ...parent, by: 'auto', confidence: 0.7 } : undefined, base });
    for (const w of entry.warnings) log?.(`[warn] ${w}`);
    vscode.window.showInformationMessage(`CarryContext: wrote plan ${entry.plan.id} (${entry.plan.tasks.length} tasks) in ${tildify(entry.dir)}. Start a ready task with "CarryContext: Start Task…".`);
    return vscode.window.showTextDocument(vscode.Uri.file(path.join(entry.dir, 'README.md')), { preview: true });
  }

  /** Edit a proposal as JSON, then Write plan from what the editor holds. */
  async function edit(dir, proposal) {
    const doc = await vscode.workspace.openTextDocument({ language: 'json', content: editableJson(proposal.prepared) });
    await vscode.window.showTextDocument(doc);
    for (;;) {
      const choice = await vscode.window.showInformationMessage('Edit the plan as JSON, then write it. Nothing is written until you choose Write plan.', 'Write plan', 'Cancel');
      if (choice !== 'Write plan') return;
      const { value, error } = extractJson(doc.getText());
      const problems = error ? [error] : planProblems(value);
      if (problems.length) {
        await vscode.window.showWarningMessage(`The plan has problems: ${problems.join(' ')}`, { modal: true });
        continue;
      }
      const prepared = preparePlan(value, { cwd: dir, redact: deps.config().redact, tiers: taskSettings(deps.config()).tiers });
      return write(dir, { prepared, parent: proposal.parent });
    }
  }

  /** Review a proposal: Write plan, Edit or Cancel. */
  async function review(dir, proposal) {
    await showMarkdown(reviewText(proposal.prepared, { parent: proposal.parent }));
    const choice = await vscode.window.showInformationMessage(
      `Write the plan "${proposal.prepared.title}" (${proposal.prepared.tasks.length} tasks)?`,
      { modal: true, detail: `It goes in ${tildify(tasksRoot(dir))}: README.md, plan.json and a brief per task. Proposed by ${proposal.model}; model and effort per task come from the advisor's rules.` },
      'Write plan',
      'Edit',
    );
    if (choice === 'Write plan') return write(dir, proposal);
    if (choice === 'Edit') return edit(dir, proposal);
  }

  /** A plan from a quick pick (or the only one). */
  async function pickPlan(dir, ref) {
    if (ref) return loadPlan(dir, ref);
    const plans = activePlans(dir).length ? activePlans(dir) : listPlans(dir);
    if (!plans.length) throw new TaskError(`There are no plans in ${tildify(tasksRoot(dir))} yet. Make one with "CarryContext: Plan Tasks…".`);
    if (plans.length === 1) return plans[0];
    const pick = await vscode.window.showQuickPick(
      plans.map((e) => ({ label: e.plan.title, description: `${e.plan.id} · ${e.plan.tag}`, detail: e.plan.tasks.map((t) => `${t.id} ${t.status}`).join(' · '), entry: e })),
      { placeHolder: 'Which plan?' },
    );
    return pick?.entry;
  }

  async function pickTask(dir, statuses, what, ref) {
    if (typeof ref === 'string' && ref) return ref;
    const entry = await pickPlan(dir);
    if (!entry) return undefined;
    const tasks = entry.plan.tasks.filter((t) => statuses.includes(t.status));
    if (!tasks.length) throw new TaskError(`${entry.plan.id} has no ${statuses.join(' or ')} task to ${what}.`);
    const pick = await vscode.window.showQuickPick(
      tasks.map((t) => ({ label: `${t.id} ${t.title}`, description: `${t.tag} · ${t.status}`, detail: t.model ? `${t.model} / ${t.effort}${t.reason ? ` · ${t.reason}` : ''}` : undefined, ref: t.tag })),
      { placeHolder: `Which task to ${what}?` },
    );
    return pick?.ref;
  }

  /** Terminals for the validation commands, one per task folder. Only ever from a click, and only after a modal confirmation showing exactly what will run. */
  async function runChecks(planId) {
    const c = lastCollect && (!planId || lastCollect.entry.plan.id === planId) ? lastCollect : null;
    if (!c) return vscode.window.showWarningMessage('CarryContext: collect the plan\'s results first.');
    const configured = taskSettings(deps.config()).checkCommands;
    const plan = [];
    for (const t of c.tasks.filter((x) => x.mark !== NONE)) {
      const folder = taskFolder(c.dir, t.task);
      const entries = folder ? checkPlan(folder, configured) : [];
      if (folder && entries.length) plan.push({ id: t.task.id, folder, entries });
    }
    if (!plan.length) return vscode.window.showInformationMessage('CarryContext: no task folder with checks to run (folders removed after merging, or no check, test or test:coverage script).');
    // Task folders are worktrees an AI agent wrote to, so a script may have been changed: show each body in full, never shortened.
    const detail = plan.map((p) => [`${p.id} \u2014 ${p.folder}`, ...p.entries.map((e) => (e.script === undefined ? `  ${e.command}   (from your carrycontext.tasks.checkCommands setting)` : `  ${e.command}   \u2192 ${e.script}`))].join('\n')).join('\n\n');
    const answer = await vscode.window.showWarningMessage('CarryContext: Run these commands? They come from each task folder\'s package.json, which an AI agent may have changed.', { modal: true, detail }, 'Run');
    if (answer !== 'Run') return undefined;
    const ran = [];
    for (const p of plan) {
      const terminal = vscode.window.createTerminal({ name: `CarryContext checks: ${p.id}`, cwd: p.folder });
      terminal.show(true);
      // One line each, run in order: `&&` isn't understood by every shell (Windows PowerShell 5).
      for (const { command } of p.entries) terminal.sendText(command);
      ran.push(p.id);
    }
    return vscode.window.showInformationMessage(`CarryContext: running checks for ${ran.join(', ')} in their folders' terminals.`);
  }

  function moveStrays(planId) {
    const c = lastCollect && (!planId || lastCollect.entry.plan.id === planId) ? lastCollect : null;
    if (!c) return undefined;
    const notes = [];
    // A committed copy already saved in the store needs nothing more (only git can take it off the branch).
    for (const t of c.tasks) for (const s of t.strays.filter(unsaved)) notes.push(moveStray(c.dir, t.task.tag, s).note);
    lastCollect = null;
    for (const n of notes) log?.(n);
    return vscode.window.showInformationMessage(`CarryContext: ${notes.length ? notes.join(' ') : 'nothing to move.'}`);
  }

  /** Collect, write report.md and say how it went. Never runs anything. */
  function collectNow(dir, entry) {
    const c = writeReport(dir, entry.plan.id);
    lastCollect = { ...c, dir };
    return c;
  }

  async function collectCommand(ref) {
    const dir = needFolder();
    const entry = await pickPlan(dir, typeof ref === 'string' ? ref : undefined);
    if (!entry) return;
    const c = collectNow(dir, entry);
    await vscode.window.showTextDocument(vscode.Uri.file(c.file), { preview: true });
    const strays = c.tasks.some((t) => t.strays.some(unsaved));
    const buttons = ['Run checks', ...(strays ? ['Move to store'] : [])];
    const show = c.verdict === OK || c.verdict === NONE ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
    const choice = await show(`CarryContext: ${summaryLine(c)}. Nothing was run.`, ...buttons);
    if (choice === 'Run checks') return runChecks(entry.plan.id);
    if (choice === 'Move to store') return moveStrays(entry.plan.id);
  }

  const commands = {
    'carrycontext.planTasks': async (goalArg) => {
      const dir = needFolder();
      const goal = typeof goalArg === 'string' && goalArg.trim() ? goalArg : await vscode.window.showInputBox({ prompt: 'What should the plan achieve?', placeHolder: 'Add CSV export to the reports page, with tests and docs', ignoreFocusOut: true });
      if (!goal?.trim()) return;
      const proposal = await vscode.window.withProgress({ location: vscode.ProgressLocation?.Notification ?? 15, title: 'CarryContext: planning tasks…' }, () => prepare(dir, goal));
      return review(dir, proposal);
    },
    'carrycontext.startTask': async (ref) => {
      const dir = needFolder();
      const chosen = await pickTask(dir, ['ready'], 'start', ref);
      if (!chosen) return;
      const config = deps.config();
      const { task, story } = taskStory(dir, config, chosen);
      const settings = taskSettings(deps.config());
      const recommended = task.model ? `${task.model} / ${task.effort}` : 'no model set for this tier';
      const ok = await vscode.window.showInformationMessage(
        `Start ${task.id} ${task.title}?`,
        {
          modal: true,
          detail: `Branch: ${story.branch}${story.exists ? ' (exists: checked out as it is)' : ''}\nFrom: ${story.base}\nFolder: ${tildify(story.folder)}\nRecommended: ${recommended}${task.reason ? `\n${task.reason}` : ''}\n\nOpens in a new window with a new chat, and marks the task in-progress.`,
        },
        'Start',
      );
      if (ok !== 'Start') return;
      const flags = settings.passModel ? (deps.flags || claudeFlags)(dir) : undefined;
      const res = startTask(dir, config, chosen, { passModel: settings.passModel, flags });
      if (context.extensionPath) {
        const { hooksInstalled, installClaudeHooks } = require('../core/claudeHooks');
        if (hooksInstalled(dir)) installClaudeHooks(res.story.folder, path.join(context.extensionPath, 'bin', 'carrycontext.js'), process.execPath);
      }
      await vscode.env.clipboard.writeText(res.message);
      if (res.story.note) vscode.window.showWarningMessage(`CarryContext: ${res.story.note}`);
      const how = res.command ? `Claude starts there with ${task.model} / ${task.effort}.` : `Switch the new chat to ${recommended} (in Claude Code: /model), then paste the start message from your clipboard.`;
      return vscode.window.showInformationMessage(`CarryContext: ${task.id} started in ${tildify(res.story.folder)}. Recommended: ${recommended}. ${how}`);
    },
    'carrycontext.collectTaskResults': collectCommand,
    'carrycontext.acceptTask': async (ref) => {
      const dir = needFolder();
      const chosen = await pickTask(dir, ['done'], 'accept', ref);
      if (!chosen) return;
      const { task } = findTask(dir, chosen);
      if (task.status !== 'done') throw new TaskError(`${task.id} is ${task.status}. Only a done task (its result.md written) can be accepted.`);
      const ok = await vscode.window.showInformationMessage(
        `Accept ${chosen}?`,
        { modal: true, detail: 'Sets it to accepted in plan.json, the README table and its brief, and sets tasks whose needs are now all accepted to ready. Merging its branch stays with you: do it before or after, as you prefer.' },
        'Accept',
      );
      if (ok !== 'Accept') return;
      const res = acceptTask(dir, chosen, { by: 'user' });
      for (const w of res.warnings) log?.(`[warn] ${w}`);
      return vscode.window.showInformationMessage(`CarryContext: ${res.task.id} accepted.${res.unblocked.length ? ` Now ready: ${res.unblocked.join(', ')}.` : ''}`);
    },
    'carrycontext.removeTaskFolder': async (ref) => {
      const dir = needFolder();
      const chosen = await pickTask(dir, ['done', 'accepted', 'superseded', 'in-progress'], 'remove the folder of', ref);
      if (!chosen) return;
      const ok = await vscode.window.showWarningMessage(
        `Remove the folder of ${chosen}?`,
        { modal: true, detail: "Runs git worktree remove (git refuses if it has uncommitted changes). The branch stays. CarryContext first checks the folder for plan files written in the wrong place, and won't remove it while any remain." },
        'Remove',
      );
      if (ok !== 'Remove') return;
      const res = removeTaskFolder(dir, chosen);
      return vscode.window.showInformationMessage(`CarryContext: removed ${tildify(res.folder)}.`);
    },
    // Buttons in the chat and in notifications; not in the Command Palette.
    'carrycontext.tasks.writePlan': async (id) => {
      const p = pending.get(id);
      if (!p) return vscode.window.showWarningMessage('CarryContext: that proposal is gone (VS Code restarted?). Ask /plan again.');
      pending.delete(id);
      return write(p.dir, p);
    },
    'carrycontext.tasks.editPlan': async (id) => {
      const p = pending.get(id);
      if (!p) return vscode.window.showWarningMessage('CarryContext: that proposal is gone (VS Code restarted?). Ask /plan again.');
      pending.delete(id);
      return edit(p.dir, p);
    },
    'carrycontext.tasks.runChecks': (planId) => runChecks(planId),
    'carrycontext.tasks.moveStrays': (planId) => moveStrays(planId),
  };
  for (const [id, fn] of Object.entries(commands)) context.subscriptions.push(vscode.commands.registerCommand(id, guard(fn)));

  // /plan and /collect in the @carrycontext chat.
  context.subscriptions.push(
    registerChatCommand('plan', async (request, _ctx, stream, token) => {
      const dir = deps.cwd();
      if (!dir) {
        stream.markdown('Open a folder first.');
        return { metadata: { command: 'plan', error: 'no-folder' } };
      }
      const goal = String(request.prompt || '').trim();
      if (!goal) {
        stream.markdown('Say what the plan should achieve: `/plan add CSV export to the reports page`.');
        return { metadata: { command: 'plan', error: 'empty' } };
      }
      stream.progress('Planning tasks…');
      let proposal;
      try {
        proposal = await prepare(dir, goal, request.model ? fromLanguageModel(vscode, request.model) : await model(), token);
      } catch (e) {
        if (!(e instanceof PlanError || e instanceof NoModelError)) throw e;
        stream.markdown(e.message);
        return { metadata: { command: 'plan', error: 'invalid' } };
      }
      const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      pending.set(id, { ...proposal, dir });
      stream.markdown(reviewText(proposal.prepared, { parent: proposal.parent }));
      stream.button({ command: 'carrycontext.tasks.writePlan', arguments: [id], title: 'Write plan' });
      stream.button({ command: 'carrycontext.tasks.editPlan', arguments: [id], title: 'Edit' });
      stream.markdown(`\n\n_Proposed by ${proposal.model}. To cancel, just don't write it._`);
      return { metadata: { command: 'plan', proposal: id } };
    }),
    registerChatCommand('collect', async (request, _ctx, stream) => {
      const dir = deps.cwd();
      if (!dir) {
        stream.markdown('Open a folder first.');
        return { metadata: { command: 'collect', error: 'no-folder' } };
      }
      const ref = String(request.prompt || '').trim();
      const plans = ref ? [loadPlan(dir, ref)] : activePlans(dir);
      if (!plans.length) {
        stream.markdown('There are no plans yet. Make one with `/plan <goal>`.');
        return { metadata: { command: 'collect', error: 'no-plan' } };
      }
      if (plans.length > 1) {
        stream.markdown(`Which plan? \`/collect <plan id>\`: ${plans.map((e) => `\`${e.plan.id}\``).join(', ')}`);
        return { metadata: { command: 'collect', error: 'which' } };
      }
      const c = collectNow(dir, plans[0]);
      stream.markdown(`**${summaryLine(c)}**\n\n| Task | Status | Verdict |\n|---|---|---|\n${c.tasks.map((t) => `| ${t.task.id} ${t.task.title} | ${t.task.status} | ${t.mark} |`).join('\n')}\n\nNothing was run.`);
      stream.button({ command: 'vscode.open', arguments: [vscode.Uri.file(c.file)], title: 'Open report' });
      stream.button({ command: 'carrycontext.tasks.runChecks', arguments: [c.entry.plan.id], title: 'Run checks' });
      if (c.tasks.some((t) => t.strays.some(unsaved))) stream.button({ command: 'carrycontext.tasks.moveStrays', arguments: [c.entry.plan.id], title: 'Move to store' });
      return { metadata: { command: 'collect', plan: c.entry.plan.id, verdict: c.verdict } };
    }),
  );

  const dir = deps.cwd();
  if (dir) {
    // A task window Start Task opened with passModel: start Claude with the task's model and effort.
    const command = takeStartCommand(dir);
    if (command) {
      setTimeout(() => {
        const terminal = vscode.window.createTerminal({ name: 'Claude (task)', cwd: dir });
        terminal.show();
        terminal.sendText(command);
      }, 1500);
    }
    // result.md written by hand (or by a session without the MCP tool): mark the task done.
    const store = storeDir(dir);
    if (vscode.RelativePattern && fs.existsSync(store)) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(store), 'tasks/*/*/result.md'));
      let timer;
      const adopt = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          try {
            for (const a of adoptResults(dir)) log?.(`${new Date().toISOString()} ${a.plan} ${a.task}: result.md found, set to done`);
          } catch (e) {
            log?.(`[warn] task results: ${e.message}`);
          }
        }, 1000);
      };
      watcher.onDidCreate(adopt);
      watcher.onDidChange(adopt);
      context.subscriptions.push(watcher, { dispose: () => clearTimeout(timer) });
    }
  }
  return { commands, pending };
}

module.exports = { register, taskSettings, projectFiles };
