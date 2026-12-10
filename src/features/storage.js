// @ts-check
// The storage commands: Show Storage Use, Clean Up Now, and opening a handoff that is compressed or
// archived. The rules and numbers are in core/storage.js; this file only asks and shows.
const vscode = require('vscode');
const { storageUse, renderUse, cleanup, describeCleanup, readHandoffText, isPacked } = require('../core/storage');
const { logicalName } = require('../core/pack');

/** A compressed or archived handoff, opened as a document you can read but not edit. */
const SCHEME = 'carrycontext-packed';

/**
 * @param {vscode.ExtensionContext} context
 * @param {{cwd: () => string | undefined, config: () => import('../core/config').Config, output: vscode.OutputChannel, refresh: () => void}} deps
 */
function register(context, { cwd, config, output, refresh }) {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      // Only a handoff's address is read, never an arbitrary path.
      provideTextDocumentContent: (uri) => (isPacked(uri.query) ? readHandoffText(uri.query) : null) ?? '(This handoff could not be unpacked.)\n',
    }),

    vscode.commands.registerCommand('carrycontext.openPacked', async (file) => {
      if (typeof file !== 'string' || !isPacked(file)) return;
      const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${logicalName(file)}`, query: file });
      await vscode.window.showTextDocument(uri, { preview: true });
    }),

    vscode.commands.registerCommand('carrycontext.storageUse', async () => {
      const dir = cwd();
      if (!dir) return;
      const use = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CarryContext: measuring storage…' }, async () => storageUse(dir, config()));
      const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: renderUse(use) });
      await vscode.window.showTextDocument(doc, { preview: true });
      const pending = use.next.freed > 0 || use.next.archived.branches > 0;
      if (pending && (await vscode.window.showInformationMessage('CarryContext: a cleanup would free space.', 'Clean Up Now…')) === 'Clean Up Now…') {
        await vscode.commands.executeCommand('carrycontext.cleanUp');
      }
    }),

    // Shows what would change first; nothing is touched until you confirm.
    vscode.commands.registerCommand('carrycontext.cleanUp', async () => {
      const dir = cwd();
      if (!dir) return;
      const preview = cleanup(dir, config(), { dryRun: true });
      const ok = await vscode.window.showInformationMessage(
        'Clean up CarryContext’s store?',
        { modal: true, detail: `${describeCleanup(preview).join('\n')}\n\nEach session's latest handoff, the lineage graph, the decision logs and the usage ledger are never removed. Lineage keeps every removed handoff as a marker.` },
        'Clean Up',
      );
      if (ok !== 'Clean Up') return;
      const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'CarryContext: cleaning up…' }, async () => cleanup(dir, config()));
      output.appendLine(`${new Date().toISOString()} cleanup: ${describeCleanup(report).join(' | ')}`);
      refresh();
      if (report.busy) return void vscode.window.showInformationMessage('CarryContext: another cleanup is running. Nothing was changed.');
      if (report.errors.length || report.warning) vscode.window.showWarningMessage(`CarryContext: ${[report.warning, ...report.errors].filter(Boolean).join(' ')}`);
      else vscode.window.showInformationMessage(`CarryContext: ${describeCleanup(report).slice(-1)[0]}`);
    }),
  );
}

module.exports = { register, SCHEME };
