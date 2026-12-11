// @ts-check
// Which model answers in the CarryContext chat. Setting carrycontext.chat.model:
//
//   auto        the first of these that works, in this order:
//                 1. the chat request's own model (the participant in VS Code's Chat view)
//                 2. a model from VS Code's language-model API (vscode.lm), in the panel
//                 3. the configured summarizer, when it isn't "none" and has its key
//                 4. Apple's on-device model, when status() says it's ready
//                 5. Ollama on localhost, after a 500 ms check
//   vscode-lm   only 1 and 2;   summarizer, apple, ollama   only that one.
//
// Every answer says which model it used. Nothing in here may import 'vscode': the VS Code part
// comes in as an adapter (`lm`, `requestModel`) that already speaks this file's ChatModel shape.
// Also meant for other features that need "whatever model is easy to reach" (T8's re-ranking).
const { getLlm } = require('../../llm');

/** The most any chat prompt may be: Copilot and others refuse or cut off much longer ones. */
const MAX_PROMPT_CHARS = 30000;
/** Ollama's default context is a few thousand tokens and it cuts longer prompts silently. */
const OLLAMA_CHARS = 8000;
const OLLAMA_URL = 'http://localhost:11434';
const OLLAMA_CHECK_MS = 500;
const MAX_ANSWER_TOKENS = 800;

/**
 * @typedef {Object} CompleteArgs
 * @property {string} system
 * @property {string} prompt
 * @property {any} [token]   a cancellation token, passed through to vscode.lm
 * @property {number} [maxTokens]   the longest answer, for CarryContext's own clients (default 800; the planner needs more)
 *
 * @typedef {Object} ChatModel
 * @property {string} id            'vscode-lm', 'summarizer', 'apple' or 'ollama'
 * @property {string} label         what the answer says wrote it, e.g. "GPT-4o (copilot)"
 * @property {number} contextChars  the longest prompt (system + prompt) to send it
 * @property {(a: CompleteArgs) => Promise<string>} complete
 *
 * @typedef {{select: () => Promise<ChatModel[]>}} LmAdapter   VS Code's language models, wrapped
 * @typedef {{id: string, reason: string}} Tried
 *
 * @typedef {Object} ChooseOptions
 * @property {string} [setting]            carrycontext.chat.model
 * @property {ChatModel} [requestModel]    the chat request's model (participant only)
 * @property {LmAdapter | null} [lm]       null when VS Code has no language-model API
 * @property {import('../config').Config} config
 * @property {(provider: string) => Promise<string | undefined>} getApiKey
 * @property {(id: string) => import('../../llm').LlmClient | undefined} [llms]   for tests
 * @property {(baseUrl: string, ms: number) => Promise<string[] | null>} [probeOllama]   model names, or null when not running
 * @property {string} [platform]
 */

class NoModelError extends Error {
  /** @param {string} message @param {Tried[]} tried */
  constructor(message, tried) {
    super(message);
    this.name = 'NoModelError';
    this.tried = tried;
  }
}

/** The models Ollama has, or null when nothing answers at `baseUrl` within `ms`. */
async function probeOllama(baseUrl, ms) {
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(ms) });
    if (!res.ok) return null;
    const data = await res.json();
    return (Array.isArray(data?.models) ? data.models : []).map((m) => String(m?.name || '')).filter(Boolean);
  } catch {
    return null;
  }
}

/** A ChatModel on one of CarryContext's own LLM clients (src/llm). */
function fromClient(id, client, { label, model, baseUrl, apiKey, contextChars }) {
  return {
    id,
    label,
    contextChars,
    /** @param {CompleteArgs} a */
    complete: (a) => client.complete({ model, baseUrl, apiKey, system: a.system, prompt: a.prompt, maxTokens: a.maxTokens || MAX_ANSWER_TOKENS }),
  };
}

const budgetOf = (client, provider) => Math.min(MAX_PROMPT_CHARS, client.contextChars || (provider === 'ollama' ? OLLAMA_CHARS : MAX_PROMPT_CHARS));

/**
 * Each step: a ChatModel when it works, or the reason it doesn't.
 * @param {ChooseOptions} o
 * @returns {Record<string, () => Promise<ChatModel | string>>}
 */
function steps(o) {
  const llms = o.llms || getLlm;
  return {
    request: async () => o.requestModel || 'this chat request has no model of its own',
    'vscode-lm': async () => {
      if (!o.lm) return "this VS Code has no language-model API (it needs VS Code 1.91 or later)";
      let models = [];
      try {
        models = await o.lm.select();
      } catch (e) {
        return `VS Code's language models aren't available (${e.message})`;
      }
      return models[0] || 'no chat model is installed in VS Code (GitHub Copilot Chat provides one)';
    },
    summarizer: async () => {
      const { provider, model, baseUrl } = o.config.summarizer;
      if (provider === 'none') return 'no summarizer is chosen';
      const client = llms(provider);
      if (!client) return `the summarizer "${provider}" is unknown`;
      if (provider === 'openai-compatible' && !baseUrl) return 'the openai-compatible summarizer has no base URL';
      const apiKey = await o.getApiKey(provider);
      if (client.needsKey && !apiKey) return `the summarizer ${client.label} has no API key`;
      if (client.status) {
        const s = await client.status();
        if (!s.ready) return `the summarizer ${client.label} isn't ready: ${s.reason || s.code}`;
      }
      const name = model || client.defaultModel;
      return fromClient('summarizer', client, { label: `${client.label}${name && name !== 'system' ? ` · ${name}` : ''}`, model: name, baseUrl, apiKey, contextChars: budgetOf(client, provider) });
    },
    apple: async () => {
      const client = llms('apple');
      if (!client?.status) return "Apple's on-device model isn't available here";
      const s = await client.status();
      if (!s.ready) return `Apple's on-device model isn't ready: ${s.reason || s.code}`;
      return fromClient('apple', client, { label: client.label, model: client.defaultModel, contextChars: budgetOf(client, 'apple') });
    },
    ollama: async () => {
      const client = llms('ollama');
      if (!client) return 'Ollama support is missing';
      const names = await (o.probeOllama || probeOllama)(OLLAMA_URL, OLLAMA_CHECK_MS);
      if (!names) return `Ollama isn't running on ${OLLAMA_URL.replace('http://', '')}`;
      const wanted = o.config.summarizer.provider === 'ollama' && o.config.summarizer.model;
      const name = wanted && names.some((n) => n === wanted || n === `${wanted}:latest`) ? wanted : names[0];
      if (!name) return 'Ollama is running but has no models (run: ollama pull llama3.1)';
      return fromClient('ollama', client, { label: `Ollama · ${name}`, model: name, baseUrl: OLLAMA_URL, contextChars: OLLAMA_CHARS });
    },
  };
}

/** Which steps each setting tries, in order. */
const ORDER = {
  auto: ['request', 'vscode-lm', 'summarizer', 'apple', 'ollama'],
  'vscode-lm': ['request', 'vscode-lm'],
  summarizer: ['summarizer'],
  apple: ['apple'],
  ollama: ['ollama'],
};

/** The one quickest way to get a model, for the message shown when there is none. */
function quickestFix(o, setting) {
  const mac = (o.platform || process.platform) === 'darwin';
  if (setting === 'summarizer') return 'choose one with "CarryContext: Select Summarizer LLM…", and set its API key';
  if (setting === 'apple') return "turn on Apple Intelligence (Apple-silicon Mac, macOS 26), or set carrycontext.chat.model to auto";
  if (setting === 'ollama') return 'install Ollama from ollama.com, then run: ollama pull llama3.1';
  if (o.lm) return 'install GitHub Copilot Chat (or another extension that provides a chat model) and sign in';
  if (setting === 'vscode-lm') return 'update VS Code to 1.91 or later and install GitHub Copilot Chat, or set carrycontext.chat.model to auto';
  return `choose a summarizer with an API key ("CarryContext: Select Summarizer LLM…")${mac ? ', turn on Apple Intelligence' : ''}, or install Ollama and run: ollama pull llama3.1`;
}

/**
 * The model to answer with: the first that works, in the order the setting gives.
 * @param {ChooseOptions} o
 * @returns {Promise<{model: ChatModel, setting: string, tried: Tried[]}>}
 * @throws {NoModelError} when none works, with one clear message and the quickest fix
 */
async function chooseModel(o) {
  const setting = ORDER[o.setting || 'auto'] ? o.setting || 'auto' : 'auto';
  const all = steps(o);
  /** @type {Tried[]} */
  const tried = [];
  for (const id of ORDER[setting]) {
    if (id === 'request' && !o.requestModel) continue; // the panel has no request model: not worth reporting
    let found;
    try {
      found = await all[id]();
    } catch (e) {
      found = e.message || String(e);
    }
    if (typeof found !== 'string') return { model: found, setting, tried };
    tried.push({ id, reason: found });
  }
  const why = tried.map((t) => t.reason.replace(/\.$/, '')).join('; ');
  throw new NoModelError(`No model is available for the CarryContext chat${setting === 'auto' ? '' : ` (carrycontext.chat.model is "${setting}")`}. Quickest way to get one: ${quickestFix(o, setting)}. (Checked: ${why}.)`, tried);
}

module.exports = { chooseModel, NoModelError, probeOllama, MAX_PROMPT_CHARS, OLLAMA_CHARS, OLLAMA_URL, ORDER };
