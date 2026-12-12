// @ts-check
// Placing new chats in the lineage, in VS Code. Every 30 seconds the newest chats of each assistant
// are looked at (src/core/placement/detect.js); a new one with content is scored (score.js) and,
// with carrycontext.lineage.placement:
//   ask (default)  one notification you can ignore: [Continue It] [Part of <task>] [Choose…] [Keep as New]
//   auto           linked without asking when the score reaches placementAutoThreshold, else asked
//   off            nothing
// Chats found within 60 seconds share one notification. Closing it dismisses the suggestion for
// good: the chat stays under Unplaced in the sidebar, where it can be placed later.
//
// Also: Place a Chat… (a web chat by its https link), Place Unplaced Chats… (one or several at once),
// Undo Placement, and /place in the @carrycontext chat. Nothing here blocks work: every question is
// a notification or a picker the user opened.
const { openGraph } = require('../core/graph/store');
const { isTag } = require('../core/graph/tags');
const { getProvider: realProvider } = require('../providers');
const { findNewChats, resolveChat, chatOf, Batcher } = require('../core/placement/detect');
const { scoreChat, candidateTexts, labelOf, secondOpinionPrompt, parseSecondOpinion, withSecondOpinion } = require('../core/placement/score');
const rec = require('../core/placement/record');
const { chooseModel } = require('../core/chat/models');
const { registerChatCommand, lmAdapter } = require('./chat');

/** @typedef {import('../core/graph/model').Node} Node */
/** @typedef {import('../core/graph/store').GraphStore} GraphStore */
/** @typedef {import('../core/placement/score').Suggestion} Suggestion */
/** @typedef {import('../core/placement/score').Candidate} Candidate */
/**
 * @typedef {Object} PlacementDeps
 * @property {() => string | undefined} cwd
 * @property {() => import('../core/config').Config} config
 * @property {(provider: string) => Promise<string | undefined>} getApiKey
 * @property {(line: string) => void} log
 * @property {() => void} [refresh]          the sidebar, after a placement
 * @property {any} [vscode]                  for tests; the real module otherwise
 * @property {(id: string) => any} [getProvider]
 * @property {(fn: () => void, ms: number) => any} [schedule]
 * @property {(timer: any) => void} [cancel]
 * @property {Partial<import('../core/chat/models').ChooseOptions>} [models]
 */

const POLL_MS = 30000;
const FIRST_POLL_MS = 5000;
const MAX_RELATED_CHOICES = 40;
const BUTTONS = { continue: 'Continue It', choose: 'Choose…', keep: 'Keep as New', many: 'Place Them…', keepAll: 'Keep All as New', undo: 'Undo' };

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const titleOf = (/** @type {Node} */ n) => clip(String(n.attrs.title || n.attrs.name || n.id).replace(/\s+/g, ' '), 60);
const verb = (type) => (type === 'part_of' ? 'is part of' : 'continues');
const taskButton = (/** @type {Node} */ t) => `Part of ${t.attrs.taskId || t.id}`;

class Placement {
  /** @param {PlacementDeps} deps */
  constructor(deps) {
    this.deps = deps;
    this.vscode = deps.vscode || require('vscode');
    this.getProvider = deps.getProvider || realProvider;
    /** Chats being asked about in this window (provider:id), so a scan doesn't ask twice. */
    this.asked = new Set();
    /** The last placement made in this window, for Undo Placement. @type {{text: string, edges: string[]} | null} */
    this.last = null;
    this.running = false;
    this.batcher = new Batcher({ onFlush: (items) => this.notify(items), schedule: deps.schedule, cancel: deps.cancel });
  }

  get settings() {
    const c = this.deps.config();
    return { config: c, mode: c.lineage?.placement || 'ask', threshold: c.lineage?.placementAutoThreshold ?? rec.DEFAULT_THRESHOLD };
  }

  /** @returns {GraphStore | null} */
  graph() {
    const dir = this.deps.cwd();
    return dir ? openGraph(dir) : null;
  }

  /** Look for new chats; link the sure ones (auto mode) and queue the rest for one notification. */
  async scan() {
    const dir = this.deps.cwd();
    const { config, mode, threshold } = this.settings;
    if (!dir || mode === 'off' || this.running) return;
    this.running = true;
    try {
      const graph = openGraph(dir);
      const found = await findNewChats({ cwd: dir, config, graph, getProvider: this.getProvider, threshold, skip: (ref) => this.asked.has(`${ref.provider}:${ref.id}`) });
      for (const l of found.linked) this.deps.log(`${new Date().toISOString()} placement: ${l.node.id} was linked by the tag in its first messages`);
      if (!found.fresh.length) return;
      const texts = candidateTexts(dir, graph);
      for (const f of found.fresh) {
        this.asked.add(`${f.ref.provider}:${f.ref.id}`);
        const suggestion = await this.suggest(graph, f.chat, texts);
        if (mode === 'auto' && suggestion.auto) {
          const c = suggestion.auto;
          const { edge } = rec.place(graph, { session: f.node.id, target: c.target.id, type: c.type, by: 'auto', confidence: c.base, threshold });
          this.remember(`${labelOf(f.node)} ${verb(c.type)} ${labelOf(c.target)} (linked automatically, ${c.base.toFixed(2)})`, [edge.id]);
          this.vscode.window.setStatusBarMessage?.(`CarryContext: linked a new chat to ${c.target.id}`, 4000);
          continue;
        }
        const top = suggestion.candidates[0];
        this.deps.log(`${new Date().toISOString()} placement: will ask about ${f.node.id} (${top ? `${verb(top.type)} ${top.target.id}, ${top.score.toFixed(2)}` : 'no match'})`);
        this.batcher.add({ id: f.node.id, node: f.node, suggestion });
      }
    } catch (e) {
      this.deps.log(`[error] placement: ${e.message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Score a chat, with the model's second opinion when the user turned it on.
   * @param {GraphStore} graph
   * @param {import('../core/placement/score').Chat} chat
   * @param {Map<string, string>} [texts]
   * @returns {Promise<Suggestion>}
   */
  async suggest(graph, chat, texts) {
    const dir = /** @type {string} */ (this.deps.cwd());
    const { config, threshold } = this.settings;
    const s = scoreChat(graph, chat, { texts: texts || candidateTexts(dir, graph), threshold });
    if (!config.lineage?.placementRerank || s.ranked.length < 2) return s;
    try {
      const { model } = await chooseModel({ setting: config.chat?.model, lm: lmAdapter(this.vscode), config, getApiKey: this.deps.getApiKey, ...this.deps.models });
      const { system, prompt } = secondOpinionPrompt(chat, s.ranked, { cwd: dir });
      const reply = await model.complete({ system, prompt });
      return withSecondOpinion(s, parseSecondOpinion(reply, s.ranked), { threshold, model: model.label });
    } catch (e) {
      this.deps.log(`[warn] placement: no second opinion (${e.message})`);
      return s;
    }
  }

  /** One notification for everything found together. */
  async notify(items) {
    if (items.length === 1) return this.askOne(items[0]);
    const names = items.slice(0, 3).map((i) => `“${titleOf(i.node)}”`).join(', ') + (items.length > 3 ? ` and ${items.length - 3} more` : '');
    const pick = await this.vscode.window.showInformationMessage(`CarryContext: ${items.length} new chats can be placed in the lineage: ${names}.`, BUTTONS.many, BUTTONS.keepAll);
    const graph = this.graph();
    if (!graph) return;
    if (pick === BUTTONS.many) {
      for (const i of items) await this.choose(i.node, i.suggestion);
    } else if (pick === BUTTONS.keepAll) {
      const edges = items.flatMap((i) => rec.keepAsNew(graph, i.node.id, { threshold: this.settings.threshold }).edges.map((e) => e.id));
      this.done(`${items.length} chats kept as new threads`, edges);
    } else {
      for (const i of items) rec.dismiss(graph, i.node.id);
      this.deps.refresh?.();
    }
  }

  /** The notification for one chat. Closing it dismisses the suggestion. */
  async askOne({ node, suggestion }) {
    const top = suggestion.candidates[0];
    const session = suggestion.candidates.find((c) => c.type === 'continues');
    const task = suggestion.candidates.find((c) => c.type === 'part_of' && c.target.kind === 'task');
    const what = `the new ${node.attrs.provider || ''} chat “${titleOf(node)}”`.replace('  ', ' ');
    const message = top
      ? `CarryContext: ${what} probably ${verb(top.type)} ${labelOf(top.target)}: ${top.reasons[0]}.`
      : `CarryContext: ${what} matches no earlier chat or task. Keep it as a new thread?`;
    const buttons = [session && BUTTONS.continue, task && taskButton(task.target), BUTTONS.choose, BUTTONS.keep].filter(Boolean);
    this.deps.log(`${new Date().toISOString()} placement: asked about ${node.id}`);
    const pick = await this.vscode.window.showInformationMessage(message, ...buttons);
    this.deps.log(`${new Date().toISOString()} placement: ${node.id}: ${pick || 'closed (dismissed)'}`);
    const graph = this.graph();
    if (!graph) return;
    if (pick === BUTTONS.continue && session) return this.record(graph, node, session.target, 'continues', session.base);
    if (task && pick === taskButton(task.target)) return this.record(graph, node, task.target, 'part_of', task.base);
    if (pick === BUTTONS.choose) return this.choose(node, suggestion);
    if (pick === BUTTONS.keep) return this.keep(graph, node);
    rec.dismiss(graph, node.id);
    this.deps.refresh?.();
  }

  /**
   * The picker behind Choose…: the 3 candidates with their reasons, Related to… and Start new thread….
   * @param {Node} node
   * @param {Suggestion} suggestion
   */
  async choose(node, suggestion) {
    const vscode = this.vscode;
    const items = [
      ...suggestion.candidates.map((c) => ({
        label: `$(${c.type === 'part_of' ? 'tasklist' : 'arrow-up'}) ${c.type === 'part_of' ? 'Part of' : 'Continues'} ${labelOf(c.target)}`,
        description: `score ${c.score.toFixed(2)}`,
        detail: c.reasons.join(' · '),
        action: 'place',
        candidate: c,
      })),
      { label: '$(link) Related to…', detail: 'Pick one or more chats it is related to', action: 'related' },
      { label: '$(add) Start new thread…', detail: 'Keep it as the start of new work, with a name if you like', action: 'new' },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: `Where does “${titleOf(node)}” belong?`, matchOnDetail: true });
    const graph = this.graph();
    if (!pick || !graph) return;
    if (pick.action === 'place' && pick.candidate) return this.record(graph, node, pick.candidate.target, pick.candidate.type, pick.candidate.base);
    if (pick.action === 'related') return this.related(graph, node, suggestion);
    const name = await vscode.window.showInputBox({ prompt: 'A name for the new thread (optional)', placeHolder: 'e.g. Payments rework' });
    if (name === undefined) return;
    return this.keep(graph, node, name);
  }

  /** Related to…: several chats can be picked. */
  async related(graph, node, suggestion) {
    const first = suggestion.candidates.filter((c) => c.target.kind === 'session' || c.target.kind === 'external').map((c) => c.target);
    const recent = graph
      .nodes({ kind: 'session' })
      .concat(graph.nodes({ kind: 'external' }))
      .filter((n) => n.id !== node.id && !first.some((f) => f.id === n.id))
      .sort((a, b) => String(b.attrs.lastAt || b.updated).localeCompare(String(a.attrs.lastAt || a.updated)));
    const items = [...first, ...recent].slice(0, MAX_RELATED_CHOICES).map((n) => ({ label: labelOf(n), description: [n.attrs.provider, n.attrs.branch].filter(Boolean).join(' · '), node: n }));
    const picks = await this.vscode.window.showQuickPick(items, { placeHolder: 'Related to which chats?', canPickMany: true });
    if (!picks?.length) return;
    const edges = [];
    for (const p of picks) edges.push(rec.place(graph, { session: node.id, target: p.node.id, type: 'related', threshold: this.settings.threshold }).edge.id);
    this.done(`${labelOf(node)} is related to ${picks.map((p) => p.node.id).join(', ')}`, edges);
  }

  record(graph, node, target, type, confidence = 1) {
    try {
      const { edge } = rec.place(graph, { session: node.id, target: target.id, type, confidence: Math.round(confidence * 1000) / 1000, threshold: this.settings.threshold });
      this.done(`${labelOf(node)} ${verb(type)} ${labelOf(target)}`, [edge.id]);
    } catch (e) {
      this.vscode.window.showWarningMessage(`CarryContext: ${e.message}`);
    }
  }

  keep(graph, node, name = '') {
    const { edges, thread } = rec.keepAsNew(graph, node.id, { name, threshold: this.settings.threshold });
    this.done(`${labelOf(node)} starts a new thread${thread ? ` (${thread.attrs.name})` : ''}`, edges.map((e) => e.id));
  }

  remember(text, edges) {
    this.last = { text, edges };
    this.deps.log(`${new Date().toISOString()} placement: ${text}`);
    this.deps.refresh?.();
  }

  /** After a choice: say what was recorded, with Undo. Not awaited, so nothing waits on it. */
  done(text, edges) {
    this.remember(text, edges);
    Promise.resolve(this.vscode.window.showInformationMessage(`CarryContext: placed. ${text}.`, BUTTONS.undo)).then((pick) => {
      if (pick === BUTTONS.undo) this.undoLast();
    });
  }

  /** Undo Placement: the last placement in this window, as unlink records. */
  undoLast() {
    const graph = this.graph();
    if (!this.last || !graph) return void this.vscode.window.showInformationMessage('CarryContext: no placement to undo in this window. Show Lineage lists every link.');
    const { text, edges } = this.last;
    this.last = null;
    const n = rec.undo(graph, edges);
    this.deps.log(`${new Date().toISOString()} placement undone (${n} link${n === 1 ? '' : 's'}): ${text}`);
    this.deps.refresh?.();
    return this.vscode.window.setStatusBarMessage?.(`CarryContext: undone. ${text}`, 4000);
  }

  /**
   * Place Unplaced Chats…: one chat (from its sidebar row, by tag), or several picked at once.
   * @param {any} [arg]  a tag, or a sidebar row with `placeTag`
   */
  async placeUnplaced(arg) {
    const graph = this.graph();
    if (!graph) return void this.vscode.window.showWarningMessage('Open a folder first.');
    const tag = typeof arg === 'string' ? arg : arg?.placeTag;
    if (tag !== undefined) {
      const node = isTag(tag) ? graph.getNode(tag) : undefined;
      if (!node || !rec.CHAT_KINDS.includes(node.kind)) return void this.vscode.window.showWarningMessage(`CarryContext: ${tag} is not a chat in this project's lineage.`);
      return this.choose(node, await this.suggest(graph, await this.chatFor(graph, node)));
    }
    const loose = rec.unplacedChats(graph, { threshold: this.settings.threshold });
    if (!loose.length) return void this.vscode.window.showInformationMessage('CarryContext: every chat is placed in the lineage.');
    const none = new Set(graph.unplaced().map((n) => n.id));
    const picks = await this.vscode.window.showQuickPick(
      loose.map((n) => ({ label: labelOf(n), description: [n.attrs.provider || n.kind, n.attrs.branch, !none.has(n.id) && 'guessed link, not confirmed'].filter(Boolean).join(' · '), node: n })),
      { placeHolder: 'Place which chats? Pick several to place them together.', canPickMany: true },
    );
    if (!picks?.length) return;
    if (picks.length === 1) return this.choose(picks[0].node, await this.suggest(graph, await this.chatFor(graph, picks[0].node)));
    return this.placeMany(graph, picks.map((p) => p.node));
  }

  /** Several chats at once: one target for all, each kept as new, or one by one. */
  async placeMany(graph, nodes) {
    /** @type {Map<string, {c: Candidate, n: number}>} */
    const shared = new Map();
    for (const node of nodes) {
      for (const c of (await this.suggest(graph, await this.chatFor(graph, node))).candidates) {
        const had = shared.get(c.target.id);
        shared.set(c.target.id, { c: had && had.c.score > c.score ? had.c : c, n: (had?.n || 0) + 1 });
      }
    }
    const items = [
      ...[...shared.values()]
        .sort((a, b) => b.n - a.n || b.c.score - a.c.score)
        .map(({ c, n }) => ({ label: `${c.type === 'part_of' ? 'All part of' : 'All continue'} ${labelOf(c.target)}`, description: `suggested for ${n} of ${nodes.length}`, action: 'all', c })),
      { label: 'Keep each as a new thread', action: 'keep' },
      { label: 'Choose for each one…', action: 'each' },
    ];
    const pick = await this.vscode.window.showQuickPick(items, { placeHolder: `Place ${nodes.length} chats` });
    if (!pick) return;
    const threshold = this.settings.threshold;
    if (pick.action === 'each') {
      for (const node of nodes) await this.choose(node, await this.suggest(graph, await this.chatFor(graph, node)));
      return;
    }
    const edges = [];
    const failed = [];
    for (const node of nodes) {
      try {
        if (pick.action === 'keep') edges.push(...rec.keepAsNew(graph, node.id, { threshold }).edges.map((e) => e.id));
        else if (pick.c) edges.push(rec.place(graph, { session: node.id, target: pick.c.target.id, type: pick.c.type, threshold }).edge.id);
      } catch (e) {
        failed.push(`${node.id}: ${e.message}`);
      }
    }
    if (failed.length) this.vscode.window.showWarningMessage(`CarryContext: ${failed.length} not placed. ${failed.join(' ')}`);
    const placed = nodes.length - failed.length;
    if (!placed) return;
    this.done(pick.action === 'keep' ? `${placed} chats kept as new threads` : `${placed} chats ${pick.c?.type === 'part_of' ? 'are part of' : 'continue'} ${pick.c ? labelOf(pick.c.target) : ''}`, edges);
  }

  /** The chat as the scorer sees it, from its transcript when it is on this computer. */
  async chatFor(graph, node) {
    const dir = /** @type {string} */ (this.deps.cwd());
    if (node.kind === 'session') {
      const found = await resolveChat({ cwd: dir, config: this.settings.config, graph, getProvider: this.getProvider, session: node.id });
      if (!('error' in found)) return found.chat;
    }
    return chatOf(graph, node);
  }

  /** Place a Chat…: a chat that isn't on this computer, by its https link. */
  async placeExternal() {
    const vscode = this.vscode;
    const graph = this.graph();
    if (!graph) return void vscode.window.showWarningMessage('Open a folder first.');
    const validate = (v) => {
      try {
        rec.parseLink(v);
        return null;
      } catch (e) {
        return e.message;
      }
    };
    const url = await vscode.window.showInputBox({ prompt: 'Link to the chat (https://…), e.g. a ChatGPT or claude.ai conversation', placeHolder: 'https://', validateInput: validate, ignoreFocusOut: true });
    if (!url) return;
    const title = await vscode.window.showInputBox({ prompt: 'A title for it (optional)', ignoreFocusOut: true });
    if (title === undefined) return;
    const summary = await vscode.window.showInputBox({ prompt: 'What it was about, in a sentence (optional). It helps find where it belongs.', ignoreFocusOut: true });
    if (summary === undefined) return;
    let node;
    try {
      node = rec.addExternal(graph, { url, title, summary });
    } catch (e) {
      return void vscode.window.showWarningMessage(`CarryContext: ${e.message}`);
    }
    this.deps.refresh?.();
    return this.choose(node, await this.suggest(graph, chatOf(graph, node)));
  }

  /** `/place [tag or session id]` in the @carrycontext chat: suggestions with a button for each. */
  async chatCommand(request, _context, stream) {
    const dir = this.deps.cwd();
    if (!dir) {
      stream.markdown('Open a folder first.');
      return { metadata: { command: 'place' } };
    }
    const graph = openGraph(dir);
    const found = await resolveChat({ cwd: dir, config: this.settings.config, graph, getProvider: this.getProvider, session: String(request.prompt || '').trim().split(/\s+/)[0] });
    if ('error' in found) {
      stream.markdown(found.error);
      return { metadata: { command: 'place' } };
    }
    const { node } = found;
    const md = (t) => String(t).replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
    if (!rec.needsPlacement(graph, node.id, { threshold: this.settings.threshold })) {
      const placed = rec.placements(graph, node.id).map((p) => p.edge);
      stream.markdown(placed.length ? `\`${node.id}\` ${md(titleOf(node))} is placed: ${placed.map((e) => (e.type === 'root' ? 'a new thread' : `${e.type.replace('_', ' ')} \`${e.to}\``)).join(', ')}.` : `\`${node.id}\` ${md(titleOf(node))}: you chose not to place it.`);
      return { metadata: { command: 'place', tag: node.id } };
    }
    const s = await this.suggest(graph, found.chat);
    stream.markdown(`**\`${node.id}\`** ${md(titleOf(node))}\n\n${s.candidates.length ? s.candidates.map((c, i) => `${i + 1}. ${c.type === 'part_of' ? 'Part of' : 'Continues'} \`${c.target.id}\` ${md(titleOf(c.target))}: score ${c.score.toFixed(2)}, ${md(c.reasons.join('; '))}`).join('\n') : 'No earlier chat or task matches it.'}`);
    for (const c of s.candidates) stream.button({ command: PLACE_AS, title: `${c.type === 'part_of' ? 'Part of' : 'Continue'} ${c.target.id}`, arguments: [node.id, c.target.id, c.type] });
    stream.button({ command: PLACE_AS, title: 'Keep as new', arguments: [node.id, node.id, 'root'] });
    return { metadata: { command: 'place', tag: node.id } };
  }

  /** A button from /place: checked like any other placement, then recorded as the user's. */
  placeAs(session, target, type) {
    const graph = this.graph();
    if (!graph || !isTag(session) || !rec.PLACE_TYPES.includes(type)) return undefined;
    const node = graph.getNode(session);
    if (!node) return undefined;
    if (type === 'root') return this.keep(graph, node);
    const to = isTag(target) ? graph.getNode(target) : undefined;
    if (!to) return void this.vscode.window.showWarningMessage(`CarryContext: ${target} is not in this project's lineage.`);
    return this.record(graph, node, to, type);
  }

  dispose() {
    this.batcher.dispose();
  }
}

/** The command /place's buttons run; not in the Command Palette. */
const PLACE_AS = 'carrycontext.placeChatAs';

/**
 * @param {{subscriptions: {dispose(): any}[]}} context
 * @param {PlacementDeps} deps
 */
function register(context, deps) {
  const p = new Placement(deps);
  const vscode = p.vscode;
  const schedule = deps.schedule || setTimeout;
  const cancel = deps.cancel || clearTimeout;
  let timer = schedule(function tick() {
    p.scan().finally(() => (timer = schedule(tick, POLL_MS)));
  }, FIRST_POLL_MS);
  context.subscriptions.push(
    { dispose: () => cancel(timer) },
    p,
    vscode.commands.registerCommand('carrycontext.placeChat', () => p.placeExternal()),
    vscode.commands.registerCommand('carrycontext.placeSessions', (arg) => p.placeUnplaced(arg)),
    vscode.commands.registerCommand('carrycontext.undoPlacement', () => p.undoLast()),
    vscode.commands.registerCommand(PLACE_AS, (session, target, type) => p.placeAs(session, target, type)),
    registerChatCommand('place', (request, ctx, stream) => p.chatCommand(request, ctx, stream)),
  );
  return p;
}

module.exports = { register, Placement, BUTTONS, POLL_MS, PLACE_AS };
