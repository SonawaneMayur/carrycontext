// @ts-check
// CarryContext: Show Lineage. Registers the command and keeps one lineage panel; the panel's page
// and everything it can do are in src/lineageView.js, which doesn't import 'vscode'.
const vscode = require('vscode');
const { LineageView } = require('../lineageView');
const { isTag } = require('../core/graph/tags');
const { isPacked } = require('../core/pack');

const RESUME_COMMAND = 'carrycontext.resumeSession'; // T2; the Resume button only shows when it exists

/**
 * The tag a command argument names: a tag, or a sidebar row for a session that has one.
 * @param {any} arg
 */
function tagFrom(arg) {
  const tag = typeof arg === 'string' ? arg : arg?.session?.tag;
  return typeof tag === 'string' && isTag(tag) ? tag : undefined;
}

/**
 * @param {{context: vscode.ExtensionContext, cwd: () => string | undefined, output: vscode.OutputChannel}} opts
 */
function register({ context, cwd, output }) {
  const view = new LineageView({
    cwd,
    // A compressed or archived handoff isn't a file an editor can open: it opens read-only (T7).
    openFile: (file) => (isPacked(file) ? vscode.commands.executeCommand('carrycontext.openPacked', file) : vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true })),
    canResume: async () => (await vscode.commands.getCommands(true)).includes(RESUME_COMMAND),
    resume: (tag) => vscode.commands.executeCommand(RESUME_COMMAND, tag),
    copy: async (text) => {
      await vscode.env.clipboard.writeText(text);
      vscode.window.setStatusBarMessage(`CarryContext: copied ${text}`, 2500);
    },
    log: (line) => output.appendLine(line),
  });
  /** @type {vscode.WebviewPanel | undefined} */
  let panel;

  context.subscriptions.push(
    vscode.commands.registerCommand('carrycontext.showLineage', (arg) => {
      const tag = tagFrom(arg);
      if (panel) {
        panel.reveal(undefined, false);
      } else {
        panel = vscode.window.createWebviewPanel('carrycontext.lineage', 'CarryContext Lineage', vscode.ViewColumn.Active, {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [],
        });
        const own = panel;
        view.attach(own.webview);
        own.onDidDispose(() => {
          view.detach();
          panel = undefined;
        });
        // The graph may have grown while the tab was hidden.
        own.onDidChangeViewState((e) => e.webviewPanel.visible && view.ready && view.push());
      }
      view.show(tag);
    }),
  );
}

module.exports = { register, tagFrom };
