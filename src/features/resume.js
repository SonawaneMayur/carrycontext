// @ts-check
// Reopen the original session of a chat: a command, the sidebar's ▶ action, CodeLens in handoff files
// and a vscode:// link. The logic that decides what to run lives in core/resume.js; this file is the
// VS Code side. Everything that runs goes through one place, resume(), so every way in asks the same
// questions and falls back the same way.
const path = require('path');
const vscode = require('vscode');
const { openGraph } = require('../core/graph/store');
const { isTag } = require('../core/graph/tags');
const { mainFolder } = require('../core/git');
const { parseResumeLink, lookup, planResume, handoffLenses, describePlan, handoffToCopy } = require('../core/resume');

const SHOW_LINEAGE = 'carrycontext.showLineage'; // added by T3; the lens is hidden until it exists

/**
 * @typedef {Object} Ref  what to resume
 * @property {string} [tag]
 * @property {string} [provider]
 * @property {string} [sessionId]
 * @property {string} [file]   the session's own handoff, for the fallback
 */

/**
 * @param {any} arg  a tag, a {tag} or {provider, sessionId} object, or a sidebar row
 * @returns {Ref | undefined}
 */
function refOf(arg) {
  if (typeof arg === 'string') return isTag(arg) ? { tag: arg } : undefined;
  const r = arg?.resumeRef || arg;
  if (!r || typeof r !== 'object') return undefined;
  if (r.tag !== undefined && !isTag(r.tag)) return undefined;
  if (!r.tag && !(r.provider && r.sessionId)) return undefined;
  return { tag: r.tag, provider: r.provider, sessionId: r.sessionId, file: r.file };
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {{
 *   cwd: () => string | undefined,
 *   getProvider: (id: string) => import('../providers/types').ProviderAdapter | undefined,
 *   shellQuote: (s: string) => string,
 *   launch: (cwd: string, providerId: string) => Promise<any>,
 *   handoffFile: (cwd: string) => string,
 *   output?: vscode.OutputChannel,
 * }} deps
 */
function register(context, deps) {
  const note = (/** @type {string} */ m) => deps.output?.appendLine(`[resume] ${m}`);

  /** The graph node to resume, or an error to show. */
  function find(/** @type {string} */ cwd, /** @type {Ref} */ ref) {
    let graph;
    try {
      graph = openGraph(cwd);
    } catch (e) {
      note(`graph unavailable: ${e instanceof Error ? e.message : e}`);
    }
    const found = graph ? lookup(graph, ref.tag ? { tag: ref.tag } : ref) : { error: 'The lineage graph could not be opened.' };
    if (found.node) return found;
    // The graph hasn't seen this session (yet), but the sidebar or a handoff gave its full id.
    if (ref.provider && ref.sessionId) {
      const folder = path.relative(mainFolder(cwd), cwd) || '.';
      return { node: /** @type {any} */ ({ attrs: { provider: ref.provider, sessionId: ref.sessionId, folder } }) };
    }
    return found;
  }

  async function fallback(/** @type {string} */ cwd, /** @type {Ref} */ ref, /** @type {string} */ reason, /** @type {string} */ provider) {
    const NEW = 'Start a new chat from its handoff';
    const COPY = 'Copy handoff';
    const pick = await vscode.window.showWarningMessage(`Can't reopen that session: ${reason}.`, NEW, COPY);
    if (pick === NEW) return provider ? deps.launch(cwd, provider) : undefined;
    if (pick === COPY) {
      const text = handoffToCopy(ref.file, deps.handoffFile(cwd));
      if (!text) return vscode.window.showInformationMessage('There is no handoff to copy yet.');
      await vscode.env.clipboard.writeText(text);
      return vscode.window.showInformationMessage('Handoff copied. Paste it as the first message in any LLM chat.');
    }
    return undefined;
  }

  /**
   * @param {Ref} ref
   * @param {{confirm?: boolean}} [opts]  confirm: show the exact command first, for links
   */
  async function resume(ref, { confirm = false } = {}) {
    const cwd = deps.cwd();
    if (!cwd) return vscode.window.showErrorMessage('Open a folder first.');
    const { node, error } = find(cwd, ref);
    if (!node) return vscode.window.showErrorMessage(error || 'That session is not known.');
    const provider = String(node.attrs.provider || ref.provider || '');
    const inChat = vscode.workspace.getConfiguration('carrycontext').get('resume.openIn', 'chat') === 'chat';
    const chat = inChat ? { scheme: vscode.env.uriScheme, installed: (/** @type {string} */ id) => Boolean(vscode.extensions.getExtension(id)) } : undefined;
    const plan = await planResume({ node, cwd, adapter: deps.getProvider(provider), quote: deps.shellQuote, chat });
    if (!plan.ok) return fallback(cwd, ref, plan.reason, provider);
    if (confirm) {
      const go = await vscode.window.showWarningMessage(`Resume this ${plan.label} session?`, { modal: true, detail: `This will ${plan.chat ? '' : 'run:\n\n'}${describePlan(plan)}` }, 'Resume');
      if (go !== 'Resume') return undefined;
    }
    if ('chat' in plan) {
      note(`opening ${plan.sessionId} in ${plan.label}'s chat panel`);
      await vscode.env.openExternal(vscode.Uri.parse(plan.chat));
      return undefined;
    }
    const term = vscode.window.createTerminal({ name: `${plan.label} · resume`, cwd: plan.folder });
    term.show();
    // Same order as launch(): the prompt reset first, so it is done before the command starts.
    if (vscode.workspace.getConfiguration('carrycontext').get('plainTerminalPrompt', false) && process.platform !== 'win32') {
      term.sendText(`PROMPT='$ '; PS1='$ '; clear`);
    }
    term.sendText(plan.command);
    return undefined;
  }

  /** The ref's tag and full session id, from the graph when the row only has one of them. */
  function identify(/** @type {Ref} */ ref) {
    const cwd = deps.cwd();
    if (ref.tag && ref.provider && ref.sessionId) return ref;
    const node = cwd ? find(cwd, ref).node : undefined;
    if (!node) return ref;
    return { ...ref, tag: ref.tag || node.id, provider: node.attrs.provider, sessionId: node.attrs.sessionId };
  }

  const copy = async (/** @type {string | undefined} */ text, /** @type {string} */ what) => {
    if (!text) return vscode.window.showInformationMessage(`No ${what} is recorded for this session yet.`);
    await vscode.env.clipboard.writeText(text);
    return vscode.window.showInformationMessage(`Copied ${what} ${text}`);
  };

  const pickRef = async (/** @type {any} */ arg) => {
    const ref = refOf(arg);
    if (ref) return ref;
    const typed = await vscode.window.showInputBox({ prompt: 'Tag of the session to resume', placeHolder: 'cc-xxxxxx', validateInput: (v) => (isTag(v.trim()) ? undefined : 'A tag looks like cc-abc123') });
    return typed ? { tag: typed.trim() } : undefined;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('carrycontext.resumeSession', async (arg) => {
      const ref = await pickRef(arg);
      return ref ? resume(ref) : undefined;
    }),
    vscode.commands.registerCommand('carrycontext.copyTag', (arg) => {
      const ref = refOf(arg);
      return copy(ref && identify(ref).tag, 'tag');
    }),
    vscode.commands.registerCommand('carrycontext.copySessionId', (arg) => {
      const ref = refOf(arg);
      return copy(ref && identify(ref).sessionId, 'session ID');
    }),

    // vscode://sonawanemayur.carrycontext/resume?tag=cc-xxxxxx: only a tag is taken from a link, and the
    // user always sees the exact command and folder before anything runs.
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        const link = parseResumeLink(uri);
        if (!link.ok) return void vscode.window.showErrorMessage(`CarryContext: ${link.reason}.`);
        await resume({ tag: link.tag }, { confirm: true });
      },
    }),

    vscode.languages.registerCodeLensProvider([{ scheme: 'file', pattern: '**/*.{md,mdc}' }], {
      async provideCodeLenses(doc) {
        const found = handoffLenses(doc.getText());
        if (!found.length) return [];
        const lineage = (await vscode.commands.getCommands(true)).includes(SHOW_LINEAGE);
        const dir = deps.cwd();
        const providerOf = (/** @type {string} */ tag) => {
          try {
            const id = dir && openGraph(dir).getNode(tag)?.attrs.provider;
            return id ? deps.getProvider(String(id))?.label : undefined;
          } catch {
            return undefined;
          }
        };
        /** @type {vscode.CodeLens[]} */
        const lenses = [];
        for (const item of found) {
          const range = new vscode.Range(item.line, 0, item.line, 0);
          const lens = (/** @type {string} */ title, /** @type {string} */ command, /** @type {any} */ arg) => lenses.push(new vscode.CodeLens(range, { title, command, arguments: [arg] }));
          if (item.kind === 'tag') {
            lens(`▶ Resume${providerOf(item.tag) ? ` in ${providerOf(item.tag)}` : ''}`, 'carrycontext.resumeSession', { tag: item.tag });
            if (lineage) lens('Show lineage', SHOW_LINEAGE, item.tag);
            lens('Copy tag', 'carrycontext.copyTag', { tag: item.tag });
          } else {
            for (const s of item.sessions) {
              const label = deps.getProvider(s.provider)?.label || s.provider;
              lens(`▶ Resume in ${label}${item.sessions.length > 1 ? ` (${s.id.slice(0, 8)})` : ''}`, 'carrycontext.resumeSession', { provider: s.provider, sessionId: s.id });
            }
          }
        }
        return lenses;
      },
    }),
  );
}

module.exports = { register, refOf };
