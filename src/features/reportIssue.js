// @ts-check
// CarryContext: Report an Issue… Asks bug or idea, says what the form will contain, then opens
// GitHub's new-issue page in the browser with it filled in. The text is built in
// src/core/issueReport.js. Nothing leaves the computer until the user submits the form on GitHub.
const vscode = require('vscode');
const os = require('os');
const path = require('path');
const { buildReport, issueUrl, logTail } = require('../core/issueReport');
const { paths } = require('../core/handoff');
const { hooksInstalled } = require('../core/claudeHooks');
const { clientStatus } = require('../mcp/clients');
const agPlugin = require('../core/antigravityPlugin');

/** Run a status check that may fail (a missing file, an unreadable setting) without stopping the report. */
const tryOr = (fn, fallback) => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/**
 * @param {vscode.ExtensionContext} context
 * @param {{cwd: () => string | undefined, config: () => any}} deps
 */
function register(context, { cwd, config }) {
  const collect = () => {
    const dir = cwd();
    const c = config();
    const ag = tryOr(() => (agPlugin.supported() ? agPlugin.verify() : null), undefined);
    return buildReport(
      {
        version: context.extension.packageJSON.version,
        appName: vscode.env.appName,
        appVersion: vscode.version,
        platform: `${process.platform} ${os.release()} (${process.arch})`,
        remote: vscode.env.remoteName,
        sources: c.sources || [],
        summarizer: c.summarizer?.provider || 'none',
        folderOpen: Boolean(dir),
        claudeHooks: dir ? tryOr(() => hooksInstalled(dir), undefined) : undefined,
        mcpClients: dir ? tryOr(() => clientStatus(dir).filter((s) => s.configured).map((s) => s.label), undefined) : undefined,
        antigravityPlugin: ag === null ? 'unsupported' : ag === undefined ? undefined : !ag.installed ? 'not installed' : ag.ok ? 'installed' : 'installed, with changed files',
        log: dir ? logTail(path.join(paths(dir).dir, 'hook.log')) : [],
      },
      { cwd: dir, redact: c.redact },
    );
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('carrycontext.reportIssue', async () => {
      const kind = await vscode.window.showQuickPick(
        [
          { label: '$(bug) Report a problem', description: 'something doesn\'t work as described', id: /** @type {const} */ ('bug') },
          { label: '$(lightbulb) Suggest an idea', description: 'a feature, or a new assistant to support', id: /** @type {const} */ ('feature') },
        ],
        { placeHolder: 'What would you like to send to the CarryContext project on GitHub?' },
      );
      if (!kind) return;
      const report = collect();
      const url = issueUrl(kind.id, report);
      if (kind.id === 'feature') return vscode.env.openExternal(vscode.Uri.parse(url));

      const answer = await vscode.window.showInformationMessage(
        'Open a new GitHub issue with these details filled in?',
        {
          modal: true,
          detail:
            'It includes your CarryContext, editor and OS versions, your sources and summarizer, which integrations are installed, and the latest lines of .carrycontext/hook.log. Secrets, your home folder, the project path and your user name are removed.\n\nNothing is sent until you submit the issue on GitHub, where you can edit or delete any of it first.',
        },
        'Open GitHub',
        'Show Details',
      );
      if (answer === 'Show Details') {
        const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: `**Versions:** ${report.versions}\n\n\`\`\`text\n${report.details}\n\`\`\`\n` });
        await vscode.window.showTextDocument(doc, { preview: true });
        const next = await vscode.window.showInformationMessage('CarryContext: these details will be filled in on GitHub.', 'Open GitHub');
        if (next !== 'Open GitHub') return;
      } else if (answer !== 'Open GitHub') return;
      await vscode.env.openExternal(vscode.Uri.parse(url));
    }),
  );
}

module.exports = { register };
