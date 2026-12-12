// @ts-check
// The CarryContext chat in VS Code: the @carrycontext participant in the Chat view, and VS Code's
// language models for the panel's chat (src/searchView.js). Both APIs arrived after the oldest
// VS Code this extension supports (1.85), so each is checked at runtime: without them the
// participant is simply not there and the panel uses the other models (src/core/chat/models.js).
//
// The chat has no tools and starts nothing by itself. Citations are anchors to files this code
// looked up for tags the answer was given; Resume is a button the user clicks, and only when
// T2's command exists. Prompts and answers are never logged: only errors are.
const { chooseModel, NoModelError, MAX_PROMPT_CHARS } = require('../core/chat/models');
const { ask, defang, turnOf } = require('../core/chat/answer');
const { openGraphSafe } = require('../core/chat/context');
const { lineageOf, renderLineage } = require('../core/graph/lineage');
const { isTag } = require('../core/graph/tags');
const { catalog } = require('../core/catalog');

const PARTICIPANT_ID = 'carrycontext.chat';
/** Added by T2. Used only if it is registered. */
const RESUME_COMMAND = 'carrycontext.resumeSession';
const JUSTIFICATION = "CarryContext answers your question from this project's saved handoffs, decisions and lineage.";
const PLACEHOLDERS = {
  // Shown only while the task feature (src/features/tasks.js) hasn't registered its handlers.
  plan: 'Planning tasks from the chat (`/plan`) isn\'t available in this window. Use "CarryContext: Plan Tasks…" from the Command Palette.',
  collect: 'Collecting task results from the chat (`/collect`) isn\'t available in this window. Use "CarryContext: Collect Task Results" from the Command Palette.',
  place: 'Placing new chats in the lineage (`/place`) is coming in T8.',
};
const COMMAND_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * @typedef {(request: any, context: any, stream: any, token: any) => any} ChatCommandHandler
 * @typedef {Object} ChatDeps
 * @property {() => string | undefined} cwd
 * @property {() => import('../core/config').Config} config
 * @property {(provider: string) => Promise<string | undefined>} getApiKey
 * @property {() => Promise<import('../core/search').Index>} index
 * @property {(line: string) => void} [log]
 * @property {any} [vscode]   for tests; the real module otherwise
 * @property {Partial<import('../core/chat/models').ChooseOptions>} [models]   for tests: fake clients
 */

/** @type {Map<string, ChatCommandHandler>} */
const commands = new Map();

/**
 * Handle `/<name>` in the @carrycontext participant (T5 adds /plan, T8 /place). The name must
 * also be listed under chatParticipants in package.json for VS Code to offer it.
 * @param {string} name
 * @param {ChatCommandHandler} handler   called like a participant handler; its return is the ChatResult
 * @returns {{dispose: () => void}}
 */
function registerChatCommand(name, handler) {
  if (!COMMAND_NAME.test(name)) throw new Error(`Not a chat command name: ${name}`);
  if (typeof handler !== 'function') throw new Error('A chat command needs a handler function');
  if (name === 'ask') throw new Error('/ask is the chat itself and cannot be replaced');
  commands.set(name, handler);
  return { dispose: () => commands.get(name) === handler && commands.delete(name) };
}

/** Which chat APIs this VS Code has. Older versions may have the names but refuse the calls. */
function chatFeatures(vscode) {
  const has = (fn) => {
    try {
      return typeof fn() === 'function';
    } catch {
      return false;
    }
  };
  return {
    participant: has(() => vscode.chat.createChatParticipant),
    lm: has(() => vscode.lm.selectChatModels) && has(() => vscode.LanguageModelChatMessage.User),
  };
}

/**
 * One of VS Code's language models as a ChatModel. The system prompt goes first in the one user
 * message: the stable API has no system role.
 * @returns {import('../core/chat/models').ChatModel}
 */
function fromLanguageModel(vscode, m) {
  const tokens = Number(m.maxInputTokens) > 0 ? Number(m.maxInputTokens) : 8000;
  return {
    id: 'vscode-lm',
    label: `${m.name || m.id || 'VS Code model'}${m.vendor ? ` (${m.vendor})` : ''}`,
    contextChars: Math.min(MAX_PROMPT_CHARS, Math.max(4000, tokens * 3)),
    async complete({ system, prompt, token }) {
      const res = await m.sendRequest([vscode.LanguageModelChatMessage.User(`${system}\n\n${prompt}`)], { justification: JUSTIFICATION }, token);
      let out = '';
      for await (const chunk of res.text) out += chunk;
      return out;
    },
  };
}

/** VS Code's language models, or null when this VS Code has none. */
function lmAdapter(vscode) {
  if (!chatFeatures(vscode).lm) return null;
  return { select: async () => (await vscode.lm.selectChatModels()).map((m) => fromLanguageModel(vscode, m)) };
}

/**
 * The earlier questions and answers of this conversation, from VS Code's chat history: each
 * answer keeps them in its result's metadata.
 * @returns {import('../core/chat/context').Turn[]}
 */
function historyFrom(context) {
  const turns = [];
  let prompt = '';
  for (const t of context?.history || []) {
    if (t.participant !== PARTICIPANT_ID) continue;
    if (typeof t.prompt === 'string') {
      prompt = t.command && t.command !== 'ask' ? '' : t.prompt;
      continue;
    }
    const meta = t.result?.metadata;
    if (meta?.command === 'ask' && typeof meta.question === 'string') {
      turns.push({ question: meta.question, answer: String(meta.answer || ''), tags: (meta.tags || []).filter(isTag) });
    } else if (prompt && !meta?.command) {
      // No metadata (an older answer): the prompt and the answer's text.
      const answer = (t.response || []).map((p) => p?.value?.value ?? '').join('');
      if (answer) turns.push({ question: prompt, answer, tags: [] });
    }
    prompt = '';
  }
  return turns;
}

const escapeMd = (text) => String(text).replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');

async function hasCommand(vscode, id) {
  try {
    return (await vscode.commands.getCommands(true)).includes(id);
  } catch {
    return false;
  }
}

/** The answer, with its citations as anchors to the files this code found for them. */
async function renderAnswer(vscode, stream, answer) {
  for (const p of answer.parts) {
    if (p.type === 'text') stream.markdown(p.text);
    else if (p.source.file) stream.anchor(vscode.Uri.file(p.source.file), p.tag);
    else stream.markdown(`\`${p.tag}\``);
  }
  const cited = answer.tags.map((tag) => answer.sources.find((s) => s.tag === tag)).filter(Boolean);
  for (const s of cited) if (s.file) stream.reference(vscode.Uri.file(s.file));
  if (cited.some((s) => s.kind === 'session') && (await hasCommand(vscode, RESUME_COMMAND))) {
    for (const s of cited.filter((x) => x.kind === 'session').slice(0, 3)) stream.button({ command: RESUME_COMMAND, title: `Resume ${s.tag}`, arguments: [s.tag] });
  }
  const notes = [`Answered by ${escapeMd(answer.model)}`];
  if (answer.unknown.length) notes.push(`not linked, not in this project's saved knowledge: ${answer.unknown.map((t) => `\`${t}\``).join(', ')}`);
  stream.markdown(`\n\n_${notes.join(' · ')}_`);
}

/** `/lineage <tag>`: straight from the graph, no model. */
async function lineageReply(vscode, deps, prompt, stream) {
  const tag = String(prompt || '').trim().split(/\s+/)[0];
  if (!isTag(tag)) {
    stream.markdown('Give a tag, for example `/lineage cc-8583p0`. Handoffs show their tag in the `Tag` line.');
    return { metadata: { command: 'lineage' } };
  }
  const cwd = deps.cwd();
  const graph = cwd ? openGraphSafe(cwd) : null;
  const node = graph?.getNode(tag);
  if (!graph || !node) {
    stream.markdown(`\`${tag}\` isn't in this project's lineage.`);
    return { metadata: { command: 'lineage' } };
  }
  const text = renderLineage(lineageOf(graph, tag));
  stream.markdown(`**\`${tag}\`** · ${node.kind} · ${escapeMd(String(node.attrs.title || node.attrs.name || ''))}\n\n${text ? defang(text) : '_No lineage recorded for it yet._'}`);
  const saved = cwd ? catalog(cwd).flatMap((b) => b.sessions).find((s) => s.tag === tag) : undefined;
  if (saved) stream.reference(vscode.Uri.file(saved.file));
  if (node.kind === 'session' && (await hasCommand(vscode, RESUME_COMMAND))) stream.button({ command: RESUME_COMMAND, title: `Resume ${tag}`, arguments: [tag] });
  return { metadata: { command: 'lineage', tag } };
}

/** `/ask` (the default): an answer from the project's knowledge. */
async function askReply(vscode, deps, request, context, stream, token) {
  const cwd = deps.cwd();
  if (!cwd) {
    stream.markdown('Open a folder first: CarryContext answers from that project\'s handoffs.');
    return { metadata: { command: 'ask', error: 'no-folder' } };
  }
  const question = String(request.prompt || '').trim();
  if (!question) {
    stream.markdown('Ask about this project, for example: _what did we decide about graph databases?_');
    return { metadata: { command: 'ask', error: 'empty' } };
  }
  const config = deps.config();
  let chosen;
  try {
    chosen = await chooseModel({
      ...deps.models,
      setting: config.chat?.model,
      requestModel: request.model ? fromLanguageModel(vscode, request.model) : undefined,
      lm: lmAdapter(vscode),
      config,
      getApiKey: deps.getApiKey,
    });
  } catch (e) {
    if (!(e instanceof NoModelError)) throw e;
    stream.markdown(escapeMd(e.message));
    return { metadata: { command: 'ask', error: 'no-model' } };
  }
  stream.progress("Searching this project's handoffs, decisions and lineage…");
  const index = await deps.index();
  const answer = await ask({ cwd, config, index, question, history: historyFrom(context), model: chosen.model, token });
  await renderAnswer(vscode, stream, answer);
  return { metadata: { command: 'ask', ...turnOf(answer), model: answer.model } };
}

/**
 * The participant's handler.
 * @param {ChatDeps} deps
 */
async function handleRequest(deps, request, context, stream, token) {
  const vscode = deps.vscode || require('vscode');
  const name = request.command || 'ask';
  try {
    const custom = commands.get(name);
    if (custom) return await custom(request, context, stream, token);
    if (PLACEHOLDERS[name]) {
      stream.markdown(PLACEHOLDERS[name]);
      return { metadata: { command: name } };
    }
    if (name === 'lineage') return await lineageReply(vscode, deps, request.prompt, stream);
    return await askReply(vscode, deps, request, context, stream, token);
  } catch (e) {
    deps.log?.(`[error] chat /${name}: ${e.message}`);
    stream.markdown(`CarryContext couldn't answer: ${escapeMd(e.message)}`);
    return { errorDetails: { message: e.message }, metadata: { command: name, error: 'failed' } };
  }
}

/**
 * Register the participant (when VS Code has the chat API) and give the panel VS Code's models
 * (when it has the language-model API).
 * @param {{subscriptions: {dispose(): any}[], extensionUri?: any}} context
 * @param {ChatDeps & {searchView?: {useLanguageModels: (lm: any) => void}}} deps
 */
function register(context, deps) {
  const vscode = deps.vscode || require('vscode');
  const features = chatFeatures(vscode);
  deps.searchView?.useLanguageModels(features.lm ? lmAdapter(vscode) : null);
  let participant = false;
  if (features.participant) {
    try {
      const p = vscode.chat.createChatParticipant(PARTICIPANT_ID, (request, ctx, stream, token) => handleRequest({ ...deps, vscode }, request, ctx, stream, token));
      if (context.extensionUri && vscode.Uri.joinPath) p.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.png');
      context.subscriptions.push(p);
      participant = true;
    } catch (e) {
      deps.log?.(`[warn] the @carrycontext chat participant is not available in this VS Code: ${e.message}`);
    }
  }
  return { features, participant };
}

module.exports = { register, registerChatCommand, chatFeatures, handleRequest, historyFrom, lmAdapter, fromLanguageModel, PARTICIPANT_ID, RESUME_COMMAND, PLACEHOLDERS };
