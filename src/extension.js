// @ts-check
const vscode = require('vscode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { saveConfig, normalizeConfig } = require('./core/config');
const { paths, loadState, gatherSessions, unsavedSessions, recentQuestions, moveQuestion, updateHandoff, activateBranch, saveActiveHandoff, syncTargets, resumePrompt, adoptLocalStore, storyPlan, startStory } = require('./core/handoff');
const { backup, listBackups, restore, today } = require('./core/backup');
const { catalog, search } = require('./core/catalog');
const { readHandoffText, logicalName, isPacked } = require('./core/pack');
const storageFeature = require('./features/storage');
const { usageSummary, renderReport, renderCsv } = require('./core/usage');
const { currentBranch, headFile, localBranches, defaultBase } = require('./core/git');
const { installClaudeHooks, updateHookSettings, writeHookScript, hooksInstalled, processPayload, pendingPayloads } = require('./core/claudeHooks');
const { getProvider, listProviders } = require('./providers');
const { getLlm, listLlms } = require('./llm');
const { ago, readText, readJson, listFiles, mtime, tildify, shellQuoteFor } = require('./core/util');
const { renderLogs } = require('./core/decisions');
const { buildPrBody, writeGitNote } = require('./core/prnote');
const { sanitize } = require('./core/sanitize');
const { runAudit, renderAuditReport } = require('./security/audit');
const agPlugin = require('./core/antigravityPlugin');
const { pendingStops, processStop } = require('./core/antigravityHooks');
const { loadConfig } = require('./core/config');
const { setupClient, removeClient, clientStatus, refreshLauncher } = require('./mcp/clients');
const { HandoffTree } = require('./sidebar');
const { register: registerResume } = require('./features/resume');
const { SearchView } = require('./searchView');

const POLL_MS = 30000;

/** @type {vscode.OutputChannel} */
let output;
/** @type {vscode.StatusBarItem} */
let status;
let busy = false;

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  output = vscode.window.createOutputChannel('CarryContext');
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'carrycontext.menu';
  context.subscriptions.push(output, status);

  const cliPath = path.join(context.extensionPath, 'bin', 'carrycontext.js');
  const getApiKey = async (provider) =>
    (await context.secrets.get(`carrycontext.apiKey.${provider}`)) || process.env[getLlm(provider)?.envKey || ''];

  const cwd = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const config = () => {
    const c = vscode.workspace.getConfiguration('carrycontext');
    // Settings that decide where data goes are machine-scoped in package.json, so VS Code
    // already ignores them in workspace settings. Reading only the user value as well means a
    // repo's .vscode/settings.json can never redirect summaries, whatever VS Code does.
    const user = (key, fallback) => {
      const v = c.inspect(key);
      return v?.globalValue !== undefined ? v.globalValue : v?.defaultValue !== undefined ? v.defaultValue : fallback;
    };
    return normalizeConfig({
      summarizer: {
        provider: user('summarizer.provider', 'none'),
        model: user('summarizer.model', ''),
        baseUrl: user('summarizer.baseUrl', ''),
      },
      sources: c.get('sources'),
      targets: c.get('targets'),
      lookbackHours: c.get('lookbackHours'),
      handoffLimit: c.get('handoffLimit'),
      maxTranscriptChars: user('maxTranscriptChars', 150000),
      autoUpdate: { enabled: c.get('autoUpdate.enabled', true), idleSeconds: c.get('autoUpdate.idleSeconds') },
      redact: { enabled: user('redact.enabled', true), extraPatterns: user('redact.extraPatterns', []) },
      verify: { enabled: c.get('verify.enabled', true) },
      usage: {
        showCost: c.get('usage.showCost', true),
        prices: c.get('usage.prices', {}),
        machineWatts: c.get('usage.machineWatts', 15),
        electricityPrice: c.get('usage.electricityPrice', 0),
      },
      backup: { folder: user('backup.folder', ''), keep: user('backup.keep', 7) },
      storage: {
        compressAfterDays: user('storage.compressAfterDays', 7),
        keepVersionsDays: user('storage.keepVersionsDays', 30),
        maxMB: user('storage.maxMB', 200),
      },
      stories: { branchPattern: c.get('stories.branchPattern', 'feature/{id}-{title}') },
      decisions: { log: user('decisions.log', true) },
      mcp: {
        enabled: user('mcp.enabled', true),
        tools: user('mcp.tools', {}),
        maxResultChars: user('mcp.maxResultChars', 20000),
        allowedProjects: user('mcp.allowedProjects', []),
      },
      prNotes: { sections: c.get('prNotes.sections', {}), maxChars: c.get('prNotes.maxChars', 6000), notesRef: c.get('prNotes.notesRef', 'carrycontext') },
      audit: {
        sources: user('audit.sources', ['claude', 'codex', 'gemini', 'antigravity']),
        includeStore: user('audit.includeStore', true),
        includeBackups: user('audit.includeBackups', true),
        maxFileMB: user('audit.maxFileMB', 256),
      },
      chat: { model: user('chat.model', 'auto') },
      advisor: { tiers: user('advisor.tiers', undefined) },
      tasks: { passModel: user('tasks.passModel', false), checkCommands: user('tasks.checkCommands', []) },
      lineage: {
        placement: user('lineage.placement', 'ask'),
        placementAutoThreshold: user('lineage.placementAutoThreshold', 0.9),
        placementRerank: user('lineage.placementRerank', false),
      },
    });
  };

  /** User-only settings that this workspace tries to set (they are ignored). */
  const workspaceOverrides = () => {
    const c = vscode.workspace.getConfiguration('carrycontext');
    return [
      'summarizer.provider',
      'summarizer.model',
      'summarizer.baseUrl',
      'maxTranscriptChars',
      'storage.compressAfterDays',
      'storage.keepVersionsDays',
      'storage.maxMB',
      'redact.enabled',
      'redact.extraPatterns',
      'decisions.log',
      'mcp.enabled',
      'mcp.tools',
      'mcp.maxResultChars',
      'mcp.allowedProjects',
      'audit.sources',
      'audit.includeStore',
      'audit.includeBackups',
      'audit.maxFileMB',
      'chat.model',
      'advisor.tiers',
      'tasks.passModel',
      'tasks.checkCommands',
      'lineage.placement',
      'lineage.placementAutoThreshold',
      'lineage.placementRerank',
    ].filter((key) => {
      const v = c.inspect(key);
      return v && (v.workspaceValue !== undefined || v.workspaceFolderValue !== undefined);
    });
  };
  const currentOnly = () => context.workspaceState.get('currentBranchOnly', false);
  const tree = new HandoffTree(cwd, config, currentOnly);
  const view = vscode.window.createTreeView('carrycontext.handoffs', { treeDataProvider: tree });
  context.subscriptions.push(view);
  // The search box above the list. Opening a chat without a handoff creates one from it.
  const searchView = new SearchView({
    cwd,
    config,
    getApiKey,
    openFile: (file) => (isPacked(file) ? vscode.commands.executeCommand('carrycontext.openPacked', file) : vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true })),
    createHandoff: (chat) => {
      const adapter = getProvider(chat.provider);
      return adapter ? run('Create handoff', () => compact([{ adapter, ref: chat.ref }], 'vscode:search')) : undefined;
    },
    // Select the result in the Handoffs list too, expanding its branch, without taking the focus.
    reveal: async (file) => {
      try {
        const row = await tree.findHandoff(file);
        if (row) await view.reveal(row, { select: true, focus: false, expand: false });
      } catch (e) {
        output.appendLine(`[warn] could not select ${file} in Handoffs: ${e.message}`);
      }
    },
    // Highlight every match in the Handoffs list and open up its branch, group and session.
    highlight: async (found) => {
      try {
        tree.setMatches(found);
        for (const row of await tree.matchingRows()) await view.reveal(row, { select: false, focus: false, expand: false });
      } catch (e) {
        output.appendLine(`[warn] could not highlight search matches in Handoffs: ${e.message}`);
      }
    },
    log: (line) => output.appendLine(line),
  });
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('carrycontext.search', searchView));
  // The CarryContext chat: @carrycontext in the Chat view, and VS Code's models for the panel's Ask AI.
  require('./features/chat').register(context, { cwd, config, getApiKey, index: () => searchView.index(), searchView, log: (line) => output.appendLine(line) });
  require('./features/lineage').register({ context, cwd, output }); // CarryContext: Show Lineage
  require('./features/tasks').register(context, { cwd, config, getApiKey, output }); // Plan Tasks…, Start Task…, Collect Task Results, /plan, /collect
  require('./features/placement').register(context, { cwd, config, getApiKey, log: (line) => output.appendLine(line), refresh: () => tree.refresh() }); // placing new chats
  require('./features/reportIssue').register(context, { cwd, config }); // Report an Issue…
  // The panel's filter button: the context key picks which of its two icons is shown.
  const showCurrentOnly = async (on) => {
    await context.workspaceState.update('currentBranchOnly', on);
    await vscode.commands.executeCommand('setContext', 'carrycontext.currentBranchOnly', on);
    view.description = on ? 'current branch only' : undefined;
    tree.refresh();
  };
  showCurrentOnly(currentOnly());

  // Hooks run the CLI outside VS Code: project settings go to .carrycontext/config.json and
  // user-only ones to the per-user config file (see src/core/config.js).
  const persistConfig = () => cwd() && saveConfig(cwd(), config());

  async function run(label, fn) {
    if (busy) return vscode.window.showInformationMessage('CarryContext is already updating the handoff.');
    busy = true;
    status.text = '$(sync~spin) Handoff';
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `CarryContext: ${label}` },
        fn,
      );
    } catch (e) {
      output.appendLine(`[error] ${label}: ${e.stack || e.message}`);
      vscode.window.showErrorMessage(`CarryContext: ${e.message}`);
    } finally {
      busy = false;
      refreshStatus();
    }
  }

  async function compact(sessions, trigger, { open = true } = {}) {
    const dir = cwd();
    if (!dir) return vscode.window.showWarningMessage('Open a folder first.');
    const res = await updateHandoff({ cwd: dir, sessions, trigger, config: config(), getApiKey });
    output.appendLine(`${new Date().toISOString()} ${trigger}: ${sessions.map((s) => `${s.ref.provider}:${s.ref.id}`).join(', ')}`);
    if (res.warning) {
      output.appendLine(`[warn] ${res.warning}`);
      vscode.window.showWarningMessage(`CarryContext: ${res.warning}`);
    }
    if (res.storage && 'warning' in res.storage && res.storage.warning) vscode.window.showWarningMessage(`CarryContext: ${res.storage.warning}`);
    if (open) await vscode.window.showTextDocument(vscode.Uri.file(res.sessionFile), { preview: true });
    return res;
  }

  function refreshStatus() {
    tree.refresh();
    searchView.invalidate();
    const dir = cwd();
    if (!dir) {
      status.text = '$(history) Handoff: no folder';
      status.tooltip = 'CarryContext needs an open folder. Click to open one.';
      status.command = 'vscode.openFolder';
      return status.show();
    }
    status.command = 'carrycontext.menu';
    const state = loadState(dir);
    const branch = currentBranch(dir);
    status.text = ['$(history) Handoff', branch, state.lastUpdated && ago(state.lastUpdated)].filter(Boolean).join(' · ');
    const v = state.verification;
    status.tooltip = [
      state.lastUpdated ? `Last handoff: ${state.lastUpdated} (${state.trigger}, ${state.summarizer})` : 'No handoff yet.',
      v && `Verification: ${v.verified} verified, ${v.unverified} unverified, ${v.contradicted} contradicted`,
      branch && `Branch: ${branch} (each branch keeps its own handoff)`,
      'Click for CarryContext actions',
    ]
      .filter(Boolean)
      .join('\n');
    status.show();
  }

  // Without the hooks, Claude Code chats aren't saved on compact or session end, and new chats
  // don't load the handoff. Ask when this folder has chats: "Not now" (or closing the message)
  // asks again in a week, "Don't ask again" stops for this workspace.
  async function askForHooks(dir) {
    const askAfter = context.workspaceState.get('claudeHooksAskAfter'); // ms, or -1 for never
    if (askAfter === -1 || (askAfter && Date.now() < askAfter)) return;
    const [chat] = await getProvider('claude').listSessions(dir, { limit: 1 });
    if (!chat) return;
    const answer = await vscode.window.showInformationMessage(
      'CarryContext: install the Claude Code hooks? Chats are then saved when you compact or end them, and new chats start from the handoff.',
      'Install hooks',
      'Not now',
      "Don't ask again",
    );
    if (answer === 'Install hooks') return commands['carrycontext.installClaudeHooks']();
    context.workspaceState.update('claudeHooksAskAfter', answer === "Don't ask again" ? -1 : Date.now() + 7 * 24 * 3600000);
  }

  async function drainInbox(minAgeMs) {
    const dir = cwd();
    if (!dir) return;
    for (const file of pendingPayloads(dir, minAgeMs)) {
      const res = await processPayload(dir, file, config(), getApiKey).catch((e) => output.appendLine(`[error] inbox: ${e.message}`));
      if (res && 'ignored' in res) output.appendLine(`${new Date().toISOString()} ignored hook payload ${path.basename(file)}: ${res.ignored}`);
      else if (res) output.appendLine(`${new Date().toISOString()} processed hook payload ${path.basename(file)}`);
    }
    for (const file of pendingStops(dir)) {
      if (Date.now() - mtime(file) < minAgeMs) continue;
      const res = await processStop(file, { loadConfig, getApiKey }).catch((e) => output.appendLine(`[error] antigravity inbox: ${e.message}`));
      if (res && 'ignored' in res) output.appendLine(`${new Date().toISOString()} ignored Antigravity payload ${path.basename(file)}: ${res.ignored}`);
      else if (res) output.appendLine(`${new Date().toISOString()} processed Antigravity payload ${path.basename(file)}`);
    }
  }

  // Auto-update: save each conversation with unsaved work once it has been idle long enough.
  async function poll() {
    const dir = cwd();
    // The window's folder was removed (a task folder after merging): writing anything would recreate it.
    if (dir && !fs.existsSync(dir)) return;
    if (dir) dailyBackup(dir);
    const c = config();
    if (!dir || busy || !c.autoUpdate.enabled) return;
    await drainInbox(10000);
    await saveUnsaved(dir, c, false);
  }

  // Once a day, the first time CarryContext runs that day, back up the project's shared store.
  let backedUp = '';
  let warnedSynced = false;
  function dailyBackup(dir) {
    if (backedUp === today()) return;
    try {
      const res = backup(dir, config());
      backedUp = today();
      if (res.made) output.appendLine(`${new Date().toISOString()} backed up to ${tildify(res.dir || '')}`);
      if (res.warning && !warnedSynced) {
        warnedSynced = true;
        vscode.window.showWarningMessage(res.warning);
      }
    } catch (e) {
      output.appendLine(`[error] backup: ${e.message}`);
    }
  }

  // The plugin's pinned copy and Node path go stale on updates: reinstall it (only when already installed).
  function refreshAntigravityPlugin() {
    try {
      const version = context.extension.packageJSON.version;
      if (!agPlugin.supported() || !agPlugin.needsRefresh(version)) return;
      const before = agPlugin.verify();
      agPlugin.install({ sourceRoot: context.extensionPath, nodePath: process.execPath, version });
      const altered = [...before.changed, ...before.missing];
      if (altered.length) {
        const shown = altered.slice(0, 5).join(', ') + (altered.length > 5 ? ', …' : '');
        vscode.window.showWarningMessage(`CarryContext: files in the Antigravity plugin were changed outside CarryContext, so they were restored: ${shown}`);
      }
    } catch (e) {
      output.appendLine(`[error] Antigravity plugin: ${e instanceof Error ? e.message : e}`);
    }
  }

  // Open each story folder that start-story asked for in a new window. Notes older than 10 minutes
  // (VS Code was closed when the story started) are dropped rather than opening windows later.
  function openRequestedFolders(dir) {
    for (const file of listFiles(paths(dir).requests, (f) => f.endsWith('.json'))) {
      const request = readJson(file, null);
      const age = Date.now() - mtime(file);
      fs.rmSync(file, { force: true });
      if (!request?.folder || age > 10 * 60000 || !fs.existsSync(request.folder)) continue;
      output.appendLine(`${new Date().toISOString()} opening ${request.branch} in a new window`);
      vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(request.folder), { forceNewWindow: true });
    }
  }

  // A folder start-story just made: start a new Claude Code chat, which loads the story's handoff.
  async function startChatIfAsked(dir) {
    const marker = path.join(paths(dir).dir, 'start-chat');
    const branch = readText(marker)?.trim();
    if (branch === undefined) return;
    fs.rmSync(marker, { force: true });
    await new Promise((r) => setTimeout(r, 1500)); // let Claude Code finish starting
    if ((await vscode.commands.getCommands(true)).includes('claude-vscode.newConversation')) {
      await vscode.commands.executeCommand('claude-vscode.newConversation');
    } else {
      vscode.window.showInformationMessage(`CarryContext: ${branch} is ready. Open your AI assistant here; its handoff says which story this is.`);
    }
  }

  /** Save conversations with unsaved work, each on its own: idle ones, or on a branch switch every one. */
  async function saveUnsaved(dir, c, switched) {
    const hooked = hooksInstalled(dir) ? ['claude'] : []; // the hooks save Claude's newest conversation
    for (const { adapter, ref } of await unsavedSessions(dir, c, { idleMs: c.autoUpdate.idleSeconds * 1000, hooked, switched })) {
      busy = true;
      try {
        await compact([{ adapter, ref }], `auto:${switched ? 'branch-switch' : 'idle'}:${adapter.id}`, { open: false });
      } catch (e) {
        output.appendLine(`[error] auto-update ${adapter.id}: ${e.message}`);
      } finally {
        busy = false;
        refreshStatus();
      }
    }
  }

  const commands = {
    'carrycontext.menu': async () => {
      const actions = [
        { label: '$(sync) Compact All', detail: 'Create a handoff from the latest session of every provider', command: 'carrycontext.compactAll' },
        { label: '$(arrow-swap) Switch To Provider…', detail: 'Continue this work in another assistant', command: 'carrycontext.switchProvider' },
        { label: '$(search) Find Handoff…', detail: 'Search saved handoffs by title, branch or any text inside', command: 'carrycontext.openHandoff' },
        { label: '$(comment-discussion) Create Handoff From a Session…', detail: 'Pick specific sessions', command: 'carrycontext.compactSession' },
        { label: '$(arrow-right) Move a Question…', detail: 'Take a question out of its chat: to a new chat, another branch, or nowhere', command: 'carrycontext.moveQuestion' },
        { label: '$(rocket) Start Stories in Their Own Folders…', detail: 'A branch, folder and window for each story, from its base', command: 'carrycontext.startStories' },
        { label: '$(archive) Back Up Now', detail: 'Copy this project’s handoffs and usage to your backup folder', command: 'carrycontext.backupNow' },
        { label: '$(database) Show Storage Use', detail: 'Where the saved handoffs, graph and backups take space, and what a cleanup would free', command: 'carrycontext.storageUse' },
        { label: '$(history) Restore From Backup…', detail: 'Put a daily backup back (what’s there now is backed up first)', command: 'carrycontext.restoreBackup' },
        { label: '$(clippy) Copy Resume Prompt', command: 'carrycontext.copyResumePrompt' },
        { label: '$(graph) Usage Report', detail: 'Tokens, models, active time and estimated cost, from the logs on this computer', command: 'carrycontext.usageReport' },
        { label: '$(law) Show Decision Log', detail: 'Every decision recorded on this project, and whether the log is unchanged since written', command: 'carrycontext.showDecisions' },
        { label: '$(git-pull-request) PR Description From Handoff…', detail: 'The goal, decisions and checks behind this branch, for a pull request or a git note', command: 'carrycontext.prDescription' },
        { label: '$(shield) Check for Leaked Secrets…', detail: 'Look for keys and tokens in assistant chat logs and CarryContext files; nothing is changed', command: 'carrycontext.auditSecrets' },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: '$(sparkle) Select Summarizer LLM…', detail: `Now: ${config().summarizer.provider}`, command: 'carrycontext.selectSummarizer' },
        { label: '$(key) Set API Key…', command: 'carrycontext.setApiKey' },
        {
          label: '$(plug) Install Claude Code Hooks',
          detail: cwd() && hooksInstalled(cwd() || '') ? 'Installed' : 'Not installed',
          command: 'carrycontext.installClaudeHooks',
        },
        { label: '$(server-process) Connect Assistants to the MCP Server…', detail: 'Let Claude, Gemini, Copilot or Codex read handoffs and decisions through tools', command: 'carrycontext.setupMcp' },
        { label: '$(layout-sidebar-left) Show CarryContext Panel', command: 'carrycontext.handoffs.focus' },
        { label: '$(book) Getting Started', detail: 'Every feature, step by step, with a button to try each', command: 'carrycontext.gettingStarted' },
      ];
      const pick = await vscode.window.showQuickPick(actions, { placeHolder: 'CarryContext' });
      if (pick?.command) await vscode.commands.executeCommand(pick.command);
    },

    'carrycontext.refreshView': () => refreshStatus(),

    // The walkthrough in package.json (contributes.walkthroughs), under Help → Welcome too.
    'carrycontext.gettingStarted': () =>
      vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#carrycontext.gettingStarted`, false),

    // Usage comes from the assistants' logs on this computer; nothing is sent anywhere. The
    // report opens as an unsaved tab, so nothing lands in the project unless you save it.
    'carrycontext.usageReport': async () => {
      const dir = cwd();
      if (!dir) return vscode.window.showWarningMessage('Open a folder first.');
      const summary = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CarryContext: reading usage' }, () =>
        usageSummary(dir, config()),
      );
      const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: renderReport(summary, path.basename(dir)) });
      await vscode.commands.executeCommand('markdown.showPreview', doc.uri).then(undefined, () => vscode.window.showTextDocument(doc));
    },

    'carrycontext.showDecisions': async () => {
      const dir = cwd();
      if (!dir) return vscode.window.showWarningMessage('Open a folder first.');
      await showMarkdown(renderLogs(dir));
    },

    // Read-only: the report opens as an unsaved tab and holds masked values only.
    'carrycontext.auditSecrets': async () => {
      const dir = cwd();
      if (!dir) return vscode.window.showWarningMessage('Open a folder first.');
      const scope = await vscode.window.showQuickPick(
        [
          { label: '$(folder) This project', detail: "This project's Claude Code, Codex and Gemini chats, .carrycontext and its backups", all: false },
          { label: '$(globe) All projects on this computer', detail: 'Every chat those assistants keep in your home folder, and every CarryContext backup', all: true },
        ],
        { placeHolder: 'Where should CarryContext look for leaked secrets? Nothing is changed or sent anywhere.' },
      );
      if (!scope) return;
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'CarryContext: checking for secrets', cancellable: true },
        (progress, token) => {
          let shown = 0;
          return runAudit(dir, config(), {
            all: scope.all,
            isCancelled: () => token.isCancellationRequested,
            onProgress: (done, total) => {
              const pct = total ? Math.floor((done * 100) / total) : 100;
              if (pct > shown) progress.report({ increment: pct - shown, message: `${done} of ${total} files` });
              shown = Math.max(shown, pct);
            },
          });
        },
      );
      await showMarkdown(renderAuditReport(result));
      if (result.secrets.length) {
        vscode.window.showWarningMessage(`CarryContext found ${result.secrets.length} secret${result.secrets.length === 1 ? '' : 's'} in ${result.occurrences} place${result.occurrences === 1 ? '' : 's'}. Rotate them first; the report says where they are.`);
      }
    },

    'carrycontext.prDescription': async () => {
      const dir = cwd();
      if (!dir) return vscode.window.showWarningMessage('Open a folder first.');
      let body;
      try {
        body = buildPrBody(dir, config());
      } catch (e) {
        return vscode.window.showWarningMessage(`CarryContext: ${e.message}`);
      }
      const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: body.text });
      await vscode.window.showTextDocument(doc, { preview: true });
      const action = await vscode.window.showInformationMessage(
        `"Why these changes" for ${body.branch ? `\`${body.branch}\`` : 'this project'}${body.cut ? ', shortened to carrycontext.prNotes.maxChars' : ''}. Edit it in the tab if you like, then:`,
        'Copy',
        'Save as Git Note',
      );
      if (!action) return;
      // Your edits are included, and checked for secrets again.
      const text = sanitize(doc.getText(), { cwd: dir, redact: config().redact }).text;
      if (action === 'Copy') {
        await vscode.env.clipboard.writeText(text);
        return vscode.window.showInformationMessage('Copied. Paste it into the pull request description.');
      }
      try {
        const note = writeGitNote(dir, text, config().prNotes.notesRef);
        const copy = await vscode.window.showInformationMessage(`Saved as a git note on ${note.commit} (${note.ref}). It stays on this computer until you push it.`, 'Copy Push Command');
        if (copy) await vscode.env.clipboard.writeText(note.push);
      } catch (e) {
        vscode.window.showErrorMessage(`CarryContext: ${e.message}`);
      }
    },

    // Opt-in, per assistant. Files in git and Codex's shared config are never edited.
    'carrycontext.setupMcp': async () => {
      const dir = cwd();
      if (!dir) return vscode.window.showWarningMessage('Open a folder first.');
      if (!config().mcp.enabled) return vscode.window.showWarningMessage('The MCP server is turned off (carrycontext.mcp.enabled in your user settings).');
      const pick = await vscode.window.showQuickPick(
        clientStatus(dir).map((c) => ({ label: c.label, description: c.configured ? 'connected' : c.manual ? 'shows the entry to add yourself' : '', id: c.id, configured: c.configured })),
        { placeHolder: "Connect which assistant? Its CarryContext tools only read this project's handoffs and decisions (and projects you allow)." },
      );
      if (!pick) return;
      if (pick.configured) {
        const off = await vscode.window.showInformationMessage(`${pick.label} already starts CarryContext's MCP server in this project.`, 'Disconnect');
        if (off && removeClient(dir, pick.id)) vscode.window.showInformationMessage(`Disconnected ${pick.label}. Restart it to unload the tools.`);
        return;
      }
      try {
        const res = setupClient(dir, pick.id, { cliPath, nodePath: process.execPath });
        if (res.status === 'manual') {
          const doc = await vscode.workspace.openTextDocument({ language: res.snippet?.startsWith('{') ? 'json' : 'plaintext', content: res.snippet || '' });
          await vscode.window.showTextDocument(doc, { preview: true });
          return vscode.window.showInformationMessage(res.reason || 'Add this entry to the assistant\'s MCP configuration.');
        }
        vscode.window.showInformationMessage(`${pick.label}: ${res.status === 'unchanged' ? 'already set up in' : res.created ? 'created' : 'updated'} ${tildify(res.file || '')}. Restart it to load CarryContext's tools.`);
      } catch (e) {
        vscode.window.showErrorMessage(`CarryContext: ${e.message}`);
      }
    },

    'carrycontext.exportUsage': async () => {
      const dir = cwd();
      if (!dir) return vscode.window.showWarningMessage('Open a folder first.');
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(os.homedir(), `carrycontext-usage-${path.basename(dir)}.csv`)),
        filters: { CSV: ['csv'] },
      });
      if (!target) return;
      fs.writeFileSync(target.fsPath, renderCsv(await usageSummary(dir, config())));
      vscode.window.showInformationMessage(`CarryContext: usage saved to ${tildify(target.fsPath)}`);
    },

    'carrycontext.showCurrentBranchOnly': () => showCurrentOnly(true),
    'carrycontext.showAllBranches': () => showCurrentOnly(false),

    'carrycontext.compactThisSession': (ref) => {
      const adapter = ref && getProvider(ref.provider);
      if (adapter) return run('Create handoff', () => compact([{ adapter, ref }], 'vscode:session'));
    },

    // Make a saved handoff the latest one again, and copy it to every provider.
    'carrycontext.restoreHandoff': async (item) => {
      const dir = cwd();
      const file = item?.resourceUri?.fsPath;
      if (!dir || !file) return;
      const text = readHandoffText(file); // a compressed or archived version too
      if (text === null) return vscode.window.showWarningMessage('CarryContext: that handoff could not be read.');
      fs.writeFileSync(paths(dir).handoff, text);
      saveActiveHandoff(dir, config()); // else the next session start would put the branch's older copy back
      syncTargets(dir, config());
      refreshStatus();
      vscode.window.showInformationMessage(`CarryContext: "${path.basename(logicalName(file), '.md')}" is now the latest handoff for every provider.`);
    },

    'carrycontext.copyHandoff': async (item) => {
      const dir = cwd();
      const file = item?.resourceUri?.fsPath || (dir && paths(dir).handoff);
      const text = file && readHandoffText(file);
      if (!text) return;
      await vscode.env.clipboard.writeText(text);
      vscode.window.showInformationMessage('Handoff copied. Paste it into any LLM chat.');
    },

    'carrycontext.compactAll': () =>
      run('Compact All', async () => {
        const sessions = await gatherSessions(cwd() || '', config());
        if (!sessions.length) throw new Error(`No sessions from ${config().sources.join(', ')} in the last ${config().lookbackHours}h for this folder.`);
        await compact(sessions, 'vscode:compact-all');
      }),

    'carrycontext.compactSession': async () => {
      const dir = cwd();
      if (!dir) return;
      const items = [];
      for (const id of config().sources) {
        const adapter = getProvider(id);
        if (!adapter?.listSessions) continue;
        for (const ref of await adapter.listSessions(dir, { limit: 15 })) {
          items.push({ label: ref.title || ref.id, description: `${adapter.label} · ${ago(ref.updatedAt)}`, adapter, ref });
        }
      }
      if (!items.length) return vscode.window.showInformationMessage('No sessions found for this folder.');
      const picked = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: 'Sessions to include in the handoff' });
      if (picked?.length) await run('Create handoff', () => compact(picked, 'vscode:manual'));
    },
    // A story in its own folder (git worktree), branch and window. Asks before creating anything;
    // nothing in this folder is switched or changed. (In a chat, the start-story skill does the same.)
    'carrycontext.startStories': async () => {
      const dir = cwd();
      if (!dir) return;
      const id = await vscode.window.showInputBox({ prompt: 'Story or ticket ID', placeHolder: '24173551 or ABC-123' });
      if (!id?.trim()) return;
      const title = (await vscode.window.showInputBox({ prompt: 'A short title (2 to 5 words), for the branch name', placeHolder: 'Outlook export' })) ?? '';
      const suggested = defaultBase(dir);
      const bases = [...new Set([suggested, ...localBranches(dir)].filter(Boolean))].map((b) => ({ label: b, description: b === suggested ? 'default' : '' }));
      const base = (await vscode.window.showQuickPick(bases, { placeHolder: 'Start the story from which branch?' }))?.label;
      if (!base) return;
      const plan = storyPlan(dir, config(), { id: id.trim(), title: title.trim(), base });
      const ok = await vscode.window.showInformationMessage(
        `Start story ${plan.id || plan.branch}?`,
        { modal: true, detail: `Branch: ${plan.branch}${plan.exists ? ' (exists: checked out as it is)' : ''}\nFrom: ${plan.exists ? 'the existing branch' : `${base}, fetched from origin first`}\nFolder: ${tildify(plan.folder)}\n\nOpens in a new window with a new chat. Nothing in this folder changes.` },
        'Start',
      );
      if (ok !== 'Start') return;
      const res = await run('Start story', async () => {
        const started = startStory(dir, config(), plan);
        if (hooksInstalled(dir)) installClaudeHooks(plan.folder, cliPath, process.execPath);
        return started;
      });
      if (res?.note) vscode.window.showWarningMessage(`CarryContext: ${res.note}`);
    },
    'carrycontext.backupNow': () => {
      const dir = cwd();
      if (!dir) return;
      const res = backup(dir, config(), { force: true });
      if (res.warning) vscode.window.showWarningMessage(res.warning);
      vscode.window.showInformationMessage(res.made ? `CarryContext: backed up to ${tildify(res.dir || '')}` : 'CarryContext: nothing to back up yet.');
    },
    'carrycontext.restoreBackup': async () => {
      const dir = cwd();
      if (!dir) return;
      const backups = listBackups(dir, config());
      if (!backups.length) return vscode.window.showInformationMessage('CarryContext: no backups of this project yet.');
      const pick = await vscode.window.showQuickPick(
        backups.map((b) => ({ label: b.name, description: /before-restore|from-/.test(b.name) ? 'made automatically before a change' : 'daily', backup: b })),
        { placeHolder: 'Restore which backup?' },
      );
      if (!pick) return;
      const ok = await vscode.window.showWarningMessage(
        `Restore the ${pick.label} backup?`,
        { modal: true, detail: "It replaces this project's handoffs per branch, their versions and the usage ledger. What's there now is backed up first, so you can undo this." },
        'Restore',
      );
      if (ok !== 'Restore') return;
      const res = restore(dir, config(), pick.label);
      activateBranch(dir, config());
      refreshStatus();
      vscode.window.showInformationMessage(`CarryContext: restored ${pick.label}. The state before it is in ${tildify(res.safety || '')}.`);
    },
    // A question asked in the wrong chat: take it, and the replies to it, out of that chat's handoff
    // and put it where it belongs. Claude Code's own chat history is never changed.
    'carrycontext.moveQuestion': async () => {
      const dir = cwd();
      if (!dir) return;
      const items = [];
      for (const session of await gatherSessions(dir, config())) {
        for (const question of await recentQuestions(dir, session)) {
          items.push({ label: oneLine(question.text), description: `${session.adapter.label} · ${ago(question.from)}`, session, question });
        }
      }
      if (!items.length) return vscode.window.showInformationMessage('No recent questions found in this folder’s chats.');
      const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Which question should move out of its chat?' });
      if (!picked) return;
      const here = currentBranch(dir);
      const destinations = [
        { label: '$(add) A new chat', detail: 'Saves it as its own handoff and copies a prompt to paste into a new chat', to: { kind: 'new' } },
        ...localBranches(dir)
          .filter((b) => b !== here)
          .map((b) => ({ label: `$(git-branch) ${b}`, detail: "Adds it to that branch's handoff, under Side questions", to: { kind: 'branch', branch: b } })),
        { label: '$(trash) Nowhere', detail: "Just leaves it out of this chat's handoff", to: { kind: 'drop' } },
      ];
      const dest = await vscode.window.showQuickPick(destinations, { placeHolder: `Move "${oneLine(picked.question.text, 50)}" to…` });
      if (!dest) return;
      const res = await run('Move question', () => moveQuestion({ cwd: dir, config: config(), session: picked.session, question: picked.question, to: dest.to, getApiKey }));
      if (!res) return; // run() has shown the error
      const forget = 'To make that chat forget it too, run /clear there: it restarts from the cleaned handoff.';
      if (dest.to.kind === 'new' && res.prompt) {
        await vscode.env.clipboard.writeText(res.prompt);
        vscode.window.showInformationMessage(`Moved. A prompt is on your clipboard: paste it into a new chat. ${forget}`);
      } else if (dest.to.kind === 'branch') {
        vscode.window.showInformationMessage(`Moved to ${dest.to.branch}: its next chat sees it under Side questions. ${forget}`);
      } else {
        vscode.window.showInformationMessage(`Left out of that chat's handoff. ${forget}`);
      }
    },

    'carrycontext.switchProvider': async () => {
      const dir = cwd();
      if (!dir) return;
      // Antigravity has no handoff copy of its own (it reads GEMINI.md and AGENTS.md) but can be opened.
      const targets = listProviders().filter((p) => p.target || p.launch?.app?.(dir));
      const pick = await vscode.window.showQuickPick(
        [
          ...targets.map((p) => ({ label: p.label, description: p.id, id: p.id })),
          { label: 'Clipboard (any other LLM)', description: 'copy handoff text', id: 'clipboard' },
        ],
        { placeHolder: 'Continue this work in…' },
      );
      if (!pick) return;
      const fresh = await vscode.window.showQuickPick(['Refresh handoff from latest sessions first', 'Use current handoff'], {
        placeHolder: `Handoff last updated ${loadState(dir).lastUpdated ? ago(loadState(dir).lastUpdated) : 'never'}`,
      });
      if (!fresh) return;
      if (fresh.startsWith('Refresh')) {
        const sessions = await gatherSessions(dir, config());
        if (sessions.length) await run('Compact All', () => compact(sessions, `vscode:switch:${pick.id}`, { open: false }));
      }
      if (!fs.existsSync(paths(dir).handoff)) return vscode.window.showWarningMessage('No handoff yet. Run "CarryContext: Compact All" first.');
      await launch(dir, pick.id);
    },

    // Find Handoff: sessions match on title, branch and description as you type; from three
    // characters on, the text of every saved version is searched too.
    'carrycontext.openHandoff': async () => {
      const dir = cwd();
      if (!dir) return;
      const latest = paths(dir).handoff;
      if (!fs.existsSync(latest)) return vscode.window.showInformationMessage('No handoff yet. Run "CarryContext: Compact All".');
      const where = (branch, at) => [branch.name, ago(at)].filter(Boolean).join(' · ');
      const branch = currentBranch(dir);
      /** @type {(vscode.QuickPickItem & {file?: string})[]} */
      const items = [{ label: `$(note) Latest handoff${branch ? ` · ${branch}` : ''}`, description: 'what assistants read', file: latest }];
      for (const b of catalog(dir)) {
        for (const s of b.sessions) items.push({ label: s.title, description: where(b, s.at), detail: s.description, file: s.file });
      }
      const pick = vscode.window.createQuickPick();
      pick.placeholder = 'Find a handoff by title, branch, description or any text inside';
      pick.matchOnDescription = true;
      pick.matchOnDetail = true;
      pick.items = items;
      pick.onDidChangeValue((value) => {
        const words = value.trim().toLowerCase().split(/\s+/);
        if (value.trim().length < 3) return void (pick.items = items);
        // Text matches only for sessions the list doesn't already show.
        const shown = new Set(
          items.filter((i) => words.every((w) => `${i.label} ${i.description || ''} ${i.detail || ''}`.toLowerCase().includes(w))).map((i) => i.file),
        );
        const found = search(dir, value).filter((h) => !shown.has(h.session.file));
        pick.items = found.length
          ? [
              ...items,
              { label: 'Found inside handoffs', kind: vscode.QuickPickItemKind.Separator },
              ...found.map((h) => ({ label: h.session.title, description: where(h.branch, h.at), detail: h.snippet, file: h.file, alwaysShow: true })),
            ]
          : items;
      });
      pick.onDidAccept(() => {
        const file = /** @type {{file?: string} | undefined} */ (pick.selectedItems[0])?.file;
        pick.hide();
        if (file) isPacked(file) ? vscode.commands.executeCommand('carrycontext.openPacked', file) : vscode.window.showTextDocument(vscode.Uri.file(file));
      });
      pick.onDidHide(() => pick.dispose());
      pick.show();
    },

    'carrycontext.copyResumePrompt': async () => {
      const dir = cwd();
      if (!dir) return;
      await vscode.env.clipboard.writeText(resumePrompt(dir, 'claude'));
      vscode.window.showInformationMessage('Resume prompt copied.');
    },

    'carrycontext.installClaudeHooks': () => {
      const dir = cwd();
      if (!dir) return;
      persistConfig();
      installClaudeHooks(dir, cliPath, process.execPath);
      vscode.window.showInformationMessage(
        'Claude Code hooks installed in .claude/settings.local.json: the handoff now refreshes on compact and session end, and new sessions load it. /compact-all is available in Claude Code.',
      );
    },

    'carrycontext.installAntigravityPlugin': async () => {
      if (!agPlugin.supported()) {
        vscode.window.showInformationMessage(`CarryContext: ${agPlugin.UNSUPPORTED}`);
        return;
      }
      const answer = await vscode.window.showWarningMessage(
        'Install the CarryContext plugin for Antigravity? It writes ~/.gemini/config/plugins/carrycontext/, which every Antigravity project shares: hooks that keep handoffs current, and a copy of CarryContext they run with this Node.js runtime. Nothing runs through npm.',
        { modal: true },
        'Install',
      );
      if (answer !== 'Install') return;
      try {
        const res = agPlugin.install({ sourceRoot: context.extensionPath, nodePath: process.execPath, version: context.extension.packageJSON.version });
        vscode.window.showInformationMessage(`CarryContext: the Antigravity plugin is installed in ${tildify(res.dir)}${res.backup ? ` (the old folder was saved in ${tildify(res.backup)})` : ''}. Restart Antigravity to load it.`);
      } catch (e) {
        vscode.window.showErrorMessage(`CarryContext: ${e instanceof Error ? e.message : e}`);
      }
    },

    'carrycontext.removeAntigravityPlugin': () => {
      try {
        const res = agPlugin.remove();
        vscode.window.showInformationMessage(`CarryContext: removed the Antigravity plugin (${res.removed} files).${res.left.length ? ` Left in place: ${res.left.join(', ')}.` : ''}`);
      } catch (e) {
        vscode.window.showErrorMessage(`CarryContext: ${e instanceof Error ? e.message : e}`);
      }
    },

    'carrycontext.selectSummarizer': async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'None (heuristic, offline)', id: 'none' },
          ...listLlms().map((l) => ({ label: l.label, description: l.local ? 'runs on this Mac · free · private' : l.defaultModel, id: l.id })),
        ],
        { placeHolder: 'Which LLM should write handoffs?' },
      );
      if (!pick) return;
      const c = vscode.workspace.getConfiguration('carrycontext');
      const llm = getLlm(pick.id);
      // A local model must be usable before switching to it; the first check builds its helper.
      if (llm?.status) {
        const s = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Checking ${llm.label}…` },
          () => llm.status(),
        );
        if (!s.ready) {
          if (s.detail) output.appendLine(`[apple] ${s.detail}`);
          return vscode.window.showWarningMessage(`${llm.label} isn't available: ${s.reason}`);
        }
      }
      // User settings only: these decide where your data goes (see workspaceOverrides).
      await c.update('summarizer.provider', pick.id, vscode.ConfigurationTarget.Global);
      if (pick.id === 'none') return;
      if (llm.local) {
        await c.update('summarizer.model', '', vscode.ConfigurationTarget.Global);
        return vscode.window.showInformationMessage(`Handoffs will be written by ${llm.label}. Nothing leaves your Mac.`);
      }
      const model = await vscode.window.showInputBox({ prompt: `Model for ${llm.label}`, value: c.get('summarizer.model') || llm.defaultModel });
      if (model !== undefined) await c.update('summarizer.model', model, vscode.ConfigurationTarget.Global);
      if (pick.id === 'openai-compatible' || pick.id === 'ollama') {
        const baseUrl = await vscode.window.showInputBox({ prompt: 'Base URL', value: c.get('summarizer.baseUrl') || (pick.id === 'ollama' ? 'http://localhost:11434' : 'https://openrouter.ai/api/v1') });
        if (baseUrl !== undefined) await c.update('summarizer.baseUrl', baseUrl, vscode.ConfigurationTarget.Global);
      }
      if (llm.needsKey || pick.id === 'openai-compatible') await commands['carrycontext.setApiKey'](pick.id);
    },

    'carrycontext.setApiKey': async (providerId) => {
      const id =
        typeof providerId === 'string'
          ? providerId
          : (await vscode.window.showQuickPick(listLlms().filter((l) => l.envKey).map((l) => ({ label: l.label, id: l.id }))))?.id;
      if (!id) return;
      const key = await vscode.window.showInputBox({ prompt: `API key for ${getLlm(id).label}`, password: true, ignoreFocusOut: true });
      if (!key) return;
      await context.secrets.store(`carrycontext.apiKey.${id}`, key);
      vscode.window.showInformationMessage(
        `Key saved in VS Code secret storage. Claude Code hooks run outside VS Code, so they read ${getLlm(id).envKey} from your shell environment instead.`,
      );
    },
  };

  for (const [id, fn] of Object.entries(commands)) context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  registerResume(context, { cwd, getProvider, shellQuote: (s) => shellQuote(s), launch, handoffFile: (dir) => paths(dir).handoff, output });
  storageFeature.register(context, { cwd, config, output, refresh: refreshStatus });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('carrycontext')) return;
      persistConfig();
      searchView.invalidate(); // the summarizer (Ask AI) or the sources may have changed
      if (e.affectsConfiguration('carrycontext.targets') && cwd()) syncTargets(cwd(), config());
    }),
  );

  const dir = cwd();
  output.appendLine(`${new Date().toISOString()} CarryContext activated. Folder: ${dir || '(none open)'}`);
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(refreshStatus));
  const overridden = workspaceOverrides();
  if (overridden.length) {
    output.appendLine(`[security] ignored workspace settings: ${overridden.join(', ')}`);
    if (!context.workspaceState.get('overridesWarned')) {
      context.workspaceState.update('overridesWarned', true);
      vscode.window
        .showWarningMessage(
          `CarryContext ignores ${overridden.map((k) => `"${k}"`).join(', ')} in this workspace's settings, so a project can't redirect your conversation data. Set them in your user settings instead.`,
          'Select Summarizer',
        )
        .then((a) => a && commands['carrycontext.selectSummarizer']());
    }
  }
  if (dir) {
    // A story folder made with CarryContext 0.8 kept its own data; it moves into the shared store once.
    try {
      if (adoptLocalStore(dir, config())) output.appendLine(`${new Date().toISOString()} moved this folder's handoffs and usage into the project's shared store`);
    } catch (e) {
      output.appendLine(`[error] moving this folder's data to the shared store: ${e.message}`);
    }
    persistConfig();
    dailyBackup(dir);
    openRequestedFolders(dir);
    startChatIfAsked(dir);
    // The extension path and Node path change on updates, so keep the MCP launcher and the hook script current.
    try {
      refreshLauncher(dir, cliPath, process.execPath);
    } catch (e) {
      output.appendLine(`[error] MCP launcher: ${e.message}`);
    }
    refreshAntigravityPlugin();
    if (hooksInstalled(dir)) {
      writeHookScript(dir, cliPath, process.execPath);
      updateHookSettings(dir, false); // e.g. adds the "compact" matcher to older installs
    }
    else if (config().sources.includes('claude')) {
      askForHooks(dir).catch((e) => output.appendLine(`[error] hooks reminder: ${e.message}`));
    }
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, '.carrycontext/{state.json,handoff.md,handoffs/**/*.md}'));
    watcher.onDidChange(refreshStatus);
    watcher.onDidCreate(refreshStatus);
    watcher.onDidDelete(refreshStatus);
    context.subscriptions.push(watcher);
    // "Open this story's folder" notes, left by start-story (from a chat or the command).
    const requests = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, '.carrycontext/requests/*.json'));
    requests.onDidCreate(() => openRequestedFolders(dir));
    context.subscriptions.push(requests);
    drainInbox(0);
    const timer = setInterval(() => poll().catch((e) => output.appendLine(`[error] poll: ${e.message}`)), POLL_MS);
    context.subscriptions.push({ dispose: () => clearInterval(timer) });
    const tick = setInterval(refreshStatus, 60000);
    context.subscriptions.push({ dispose: () => clearInterval(tick) });

    // Each git branch keeps its own handoff: swap the active one when HEAD changes.
    const onBranchChange = () => {
      const res = activateBranch(dir, config());
      refreshStatus();
      if (!res.changed) return;
      output.appendLine(`${new Date().toISOString()} branch ${res.branch}: handoff activated${res.inheritedFrom ? ` (new, from ${res.inheritedFrom})` : ''}`);
      vscode.window.setStatusBarMessage(
        res.inheritedFrom
          ? `CarryContext: new handoff for ${res.branch}, started from ${res.inheritedFrom}`
          : `CarryContext: switched to the ${res.branch} handoff`,
        5000,
      );
      // The branch you left is done for now: save its conversations (no hook fires on a switch).
      const c = config();
      if (c.autoUpdate.enabled && !busy) saveUnsaved(dir, c, true).catch((e) => output.appendLine(`[error] branch switch: ${e.message}`));
    };
    const head = headFile(dir);
    if (head) {
      onBranchChange();
      fs.watchFile(head, { interval: 2000 }, onBranchChange);
      context.subscriptions.push({ dispose: () => fs.unwatchFile(head, onBranchChange) });
    }
  }
  refreshStatus();
}

/** Markdown in an unsaved tab, shown as a preview: nothing lands in the project unless you save it. */
async function showMarkdown(content) {
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content });
  await vscode.commands.executeCommand('markdown.showPreview', doc.uri).then(undefined, () => vscode.window.showTextDocument(doc));
}

/** A message on one line, cut to `max` characters, for pickers. */
function oneLine(text, max = 80) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Hand the current handoff to the chosen provider. */
async function launch(cwd, providerId) {
  const handoffFile = paths(cwd).handoff;
  if (providerId === 'clipboard') {
    await vscode.env.clipboard.writeText(fs.readFileSync(handoffFile, 'utf8'));
    return vscode.window.showInformationMessage('Handoff copied. Paste it as the first message in any LLM chat.');
  }
  const provider = getProvider(providerId);
  // Make sure this provider has its copy even if it is not in carrycontext.targets.
  const cfg = vscode.workspace.getConfiguration('carrycontext');
  syncTargets(cwd, { targets: [providerId], handoffLimit: cfg.get('handoffLimit', 10) });
  const prompt = resumePrompt(cwd, providerId);

  if (provider.launch?.terminal) {
    const term = vscode.window.createTerminal({ name: `${provider.label} (CarryContext)`, cwd });
    term.show();
    // Hides user@host from the prompt, e.g. for screen recordings.
    if (vscode.workspace.getConfiguration('carrycontext').get('plainTerminalPrompt', false) && process.platform !== 'win32') {
      term.sendText(`PROMPT='$ '; PS1='$ '; clear`);
    }
    term.sendText(provider.launch.terminal(prompt, shellQuote));
  } else if (provider.launch?.vscodeCommand) {
    try {
      await vscode.commands.executeCommand(provider.launch.vscodeCommand, { query: prompt });
    } catch {
      await vscode.env.clipboard.writeText(prompt);
      vscode.window.showInformationMessage(`Open ${provider.label} and paste. The resume prompt is in your clipboard.`);
    }
  } else if (provider.launch?.app?.(cwd)) {
    const { command, args } = /** @type {{command: string, args: string[]}} */ (provider.launch.app(cwd));
    await vscode.env.clipboard.writeText(prompt);
    require('child_process').execFile(command, args, (err) => {
      if (err) vscode.window.showWarningMessage(`Couldn't open ${provider.label} (${err.message}). The resume prompt is in your clipboard: open this folder there and paste it into a new chat.`);
      else vscode.window.showInformationMessage(`Opening this folder in ${provider.label}. The resume prompt is in your clipboard: paste it into a new chat.`);
    });
  } else {
    await vscode.env.clipboard.writeText(prompt);
    vscode.window.showInformationMessage(`Handoff written for ${provider.label}. The resume prompt is in your clipboard.`);
  }
}

const shellQuote = (s) => shellQuoteFor(process.platform)(s);

function deactivate() {}

module.exports = { activate, deactivate };
