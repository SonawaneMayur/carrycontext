// @ts-check
// Activity Bar panel: the latest handoff; saved handoffs by branch (current first), one row
// per session with its earlier versions inside; branches idle for two weeks under "Older
// branches"; usage; and each provider's newest conversations at the bottom.
const vscode = require('vscode');
const fs = require('fs');
const { paths, loadState } = require('./core/handoff');
const { catalog } = require('./core/catalog');
const { usageSummary, describe, sessionOnBranch, handoffSize } = require('./core/usage');
const { currentBranch, branchSlug } = require('./core/git');
const { parseSections } = require('./core/summarize');
const { openGraph } = require('./core/graph/store');
const { sessionLinks } = require('./lineageView');
const { getProvider } = require('./providers');
const { tagOf } = require('./core/graph/tags');
const { ago, tildify } = require('./core/util');
const { readHandoffText, isPacked } = require('./core/pack');

const SESSIONS_PER_PROVIDER = 5;
/** Rows under "Unplaced chats"; Place Unplaced Chats… lists every one. */
const MAX_UNPLACED = 50;
const OLDER_AFTER_MS = 14 * 86400000;
const { Collapsed, Expanded, None } = vscode.TreeItemCollapsibleState;

/**
 * A row, plus what its children are made from.
 * @typedef {import('./core/catalog').Branch} Branch
 * @typedef {import('./core/catalog').Session} Session
 * @typedef {ReturnType<typeof sessionLinks>} Links  what a session continues, what continues it, its task and related sessions
 * @typedef {vscode.TreeItem & {kind?: string, branch?: Branch, session?: Session, branches?: Branch[], file?: string, chatKey?: string, resumeRef?: {tag?: string, provider?: string, sessionId?: string, file?: string}, links?: Links, members?: Links['children']}} Row
 * @typedef {{keys: Set<string>, files: Set<string>, words: string[]}} Matches  what the search box found
 */

/** At most this many matching rows are opened up per search, so the list stays usable. */
const MAX_REVEALED = 20;

class HandoffTree {
  /**
   * @param {() => string | undefined} cwd
   * @param {() => import('./core/config').Config} config
   * @param {() => boolean} currentOnly   show only the checked-out branch's handoffs
   */
  constructor(cwd, config, currentOnly) {
    this.cwd = cwd;
    this.config = config;
    this.currentOnly = currentOnly;
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChange.event;
    /** @type {WeakMap<Row, Row>} each row's parent, so VS Code can expand down to it (reveal) */
    this.parents = new WeakMap();
    /** @type {Matches | null} */
    this.matches = null;
  }

  /**
   * Highlight what the search box found: sessions by key ("claude:1a2b3c4d"), files by path.
   * Null clears it.
   * @param {{keys: string[], files: string[], words: string[]} | null} found
   */
  setMatches(found) {
    this.matches = found && (found.keys.length || found.files.length) ? { keys: new Set(found.keys), files: new Set(found.files), words: found.words } : null;
    this.refresh();
  }

  /** @param {Row} row */
  isMatch(row) {
    const m = this.matches;
    if (!m) return false;
    if (row.kind === 'session' && row.session) return m.keys.has(row.session.key) || m.files.has(row.session.file);
    if (row.chatKey) return m.keys.has(row.chatKey);
    return Boolean(row.file && m.files.has(row.file));
  }

  /**
   * The matching rows in tree order, at most MAX_REVEALED, to open up with reveal.
   * @returns {Promise<Row[]>}
   */
  async matchingRows() {
    if (!this.matches) return [];
    /** @type {Row[]} */
    const found = [];
    const visit = async (/** @type {Row | undefined} */ parent) => {
      for (const row of await this.getChildren(parent)) {
        if (found.length >= MAX_REVEALED) return;
        if (this.isMatch(row)) found.push(row);
        // Older branches and recent conversations are opened only to reach a match.
        if (row.kind === 'branch' || row.kind === 'older' || row.kind === 'session' || row.kind === 'conversations') await visit(row);
      }
    };
    await visit(undefined);
    return found;
  }

  refresh() {
    this._onDidChange.fire(undefined);
  }

  /** @param {Row} item */
  getTreeItem(item) {
    return item;
  }

  /** @param {Row} [parent] */
  async getChildren(parent) {
    const rows = await this.children(parent);
    for (const row of rows) {
      if (parent) this.parents.set(row, parent);
      if (this.isMatch(row)) highlight(row, this.matches?.words || []);
    }
    return rows;
  }

  /** @param {Row} item */
  getParent(item) {
    return this.parents.get(item);
  }

  /**
   * The session row for a saved handoff file (its latest or an earlier version), or undefined
   * when it isn't listed, e.g. its branch is hidden by the current-branch filter.
   * @param {string} file
   * @returns {Promise<Row | undefined>}
   */
  async findHandoff(file) {
    const has = (/** @type {Row} */ row) => row.session?.file === file || row.session?.versions.some((v) => v.file === file);
    for (const top of await this.getChildren()) {
      const branches = top.kind === 'older' ? await this.getChildren(top) : top.kind === 'branch' ? [top] : [];
      for (const branch of branches) {
        const found = (await this.getChildren(branch)).find(has);
        if (found) return found;
      }
    }
    return undefined;
  }

  /**
   * What a session's lineage rows are made from, or null when the graph knows nothing of it
   * (an older handoff, or no graph yet): such a session gets no lineage rows.
   * @param {Session} session
   * @returns {Links | null}
   */
  links(session) {
    const dir = this.cwd();
    if (!dir || !session.tag) return null;
    try {
      const graph = openGraph(dir);
      if (!graph.getNode(session.tag)) return null;
      const l = sessionLinks(graph, session.tag);
      return l.parent || l.children.length || l.task || l.related.length ? l : null;
    } catch {
      return null; // an unreadable graph never hides the handoffs
    }
  }

  /** @param {Row} [parent] */
  async children(parent) {
    const dir = this.cwd();
    if (!dir) return []; // shows the "open a folder" welcome view
    if (!parent) return this.rootItems(dir);
    const { kind, branch, session, branches } = parent;
    if (kind === 'branch' && branch) return branch.sessions.map((s) => sessionItem(s, branch, this.links(s)));
    if (kind === 'session' && session) return [...(parent.links ? lineageRows(session, parent.links) : []), ...session.versions.slice(1).map(versionItem)];
    if (kind === 'lineage-group' && parent.members) return parent.members.map((m) => linkItem(m.title, m, 'comment-discussion', `${parent.id}:${m.tag}`));
    if (kind === 'older' && branches) return branches.map((b) => branchItem(b, false));
    if (kind === 'conversations') return this.conversationItems(dir);
    if (kind === 'unplaced') return this.unplaced(dir).slice(0, MAX_UNPLACED).map(unplacedItem);
    return [];
  }

  /**
   * Hover text for a branch or session, with its usage, built the first time it is hovered.
   * @param {Row} item
   */
  async resolveTreeItem(item) {
    const dir = this.cwd();
    if (!dir || !item.branch || (item.kind !== 'branch' && item.kind !== 'session')) return item;
    const summary = await this.usage(dir);
    const showCost = this.config().usage?.showCost !== false;
    const { branch, session } = item;
    if (session) {
      const used = summary && sessionOnBranch(summary, session.key, branch.name);
      item.tooltip = sessionTooltip(session, branch, used ? describe(used, showCost) : '', used?.context);
    } else {
      const used = summary?.branches.find((b) => b.name === branch.name);
      item.tooltip = [String(item.label), `${count(branch)}, last handoff ${ago(branch.at)}`, used && `Usage: ${describe(used, showCost)}`].filter(Boolean).join('\n');
    }
    return item;
  }

  /** This project's usage, reused for 30 seconds so hovering several rows reads the logs once. */
  usage(dir) {
    if (!this._usage || this._usage.dir !== dir || Date.now() - this._usage.at > 30000) {
      this._usage = { dir, at: Date.now(), summary: usageSummary(dir, this.config()).catch(() => null) };
    }
    return this._usage.summary;
  }

  /** Chats nothing places in the lineage yet, newest first (the panel's Unplaced lane is the same list). */
  unplaced(dir) {
    try {
      return openGraph(dir).unplaced();
    } catch {
      return []; // an unreadable graph never hides the handoffs
    }
  }

  rootItems(dir) {
    const current = currentBranch(dir);
    const currentSlug = current ? branchSlug(current) : null;
    const isCurrent = (b) => b.slug !== null && b.slug === currentSlug;
    let branches = catalog(dir);
    if (this.currentOnly() && currentSlug) branches = branches.filter(isCurrent);
    // The checked-out branch first, then the others by their latest handoff.
    const recent = branches.filter((b) => b.slug === null || isCurrent(b) || (!b.archived && Date.now() - b.at < OLDER_AFTER_MS));
    recent.sort((a, b) => Number(isCurrent(b)) - Number(isCurrent(a)));
    const older = branches.filter((b) => !recent.includes(b));

    /** @type {Row[]} */
    const items = [this.latestItem(dir), ...recent.map((b) => branchItem(b, isCurrent(b)))];
    if (older.length) items.push(group(`Older branches (${older.length})`, 'older', 'archive', 'no handoff for 2 weeks', { branches: older }));
    if (!branches.length) items.push(note(current && this.currentOnly() ? `No saved handoffs on ${current} yet` : 'Saved handoffs will appear here'));
    const loose = this.unplaced(dir).length;
    if (loose) {
      const row = group(`Unplaced chats (${loose})`, 'unplaced', 'question', 'not in the lineage yet');
      row.tooltip = 'Chats CarryContext has not placed in the lineage: what they continue, or the task they are part of. Click one to place it, or use Place Several… to place a few together.';
      row.contextValue = 'unplacedGroup';
      items.push(row);
    }
    items.push(usageItem(this.config().usage?.showCost !== false), group('Recent conversations', 'conversations', 'comment-discussion'));
    return items;
  }

  latestItem(dir) {
    const file = paths(dir).handoff;
    if (!fs.existsSync(file)) {
      const item = new vscode.TreeItem('No handoff yet: click to Compact All');
      item.iconPath = new vscode.ThemeIcon('add');
      item.command = { command: 'carrycontext.compactAll', title: 'Compact All' };
      return item;
    }
    const state = loadState(dir);
    const branch = currentBranch(dir);
    const item = new vscode.TreeItem(branch ? `Latest handoff · ${branch}` : 'Latest handoff');
    const v = state.verification;
    const checks = v ? [v.verified && `✅${v.verified}`, v.unverified && `⚠️${v.unverified}`, v.contradicted && `❌${v.contradicted}`].filter(Boolean).join(' ') : '';
    item.description = [checks, state.lastUpdated && ago(state.lastUpdated)].filter(Boolean).join(' · ');
    item.tooltip = `${state.trigger || ''} · ${state.summarizer || ''}\n${tildify(file)}`;
    item.iconPath = new vscode.ThemeIcon('note');
    item.contextValue = 'latest';
    item.resourceUri = vscode.Uri.file(file);
    Object.assign(item, { file });
    item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(file)] };
    return item;
  }

  async conversationItems(dir) {
    const items = [];
    for (const id of this.config().sources) {
      const adapter = getProvider(id);
      if (!adapter?.listSessions) continue;
      for (const ref of await adapter.listSessions(dir, { limit: SESSIONS_PER_PROVIDER })) {
        /** @type {Row} */
        const item = Object.assign(new vscode.TreeItem(ref.title || ref.id.slice(0, 8)), { chatKey: `${ref.provider}:${ref.id.slice(0, 8)}` });
        item.id = `chat:${ref.provider}:${ref.id}`;
        item.description = `${adapter.label} · ${ago(ref.updatedAt)}`;
        item.tooltip = `${tildify(ref.path)}\nClick to create a handoff from this conversation`;
        item.iconPath = new vscode.ThemeIcon('comment');
        item.contextValue = 'session resumable';
        item.resumeRef = { tag: tagOf(`${ref.provider}:${ref.id}`), provider: ref.provider, sessionId: ref.id };
        item.tooltip = `${item.tooltip}\n${item.resumeRef.tag} · ${ref.id}`;
        item.command = { command: 'carrycontext.compactThisSession', title: 'Create handoff', arguments: [ref] };
        items.push(item);
      }
    }
    if (!items.length) items.push(note(`No conversations from ${this.config().sources.join(', ')} in this folder yet`));
    return items;
  }
}

/**
 * A chat nothing places yet: click to choose where it belongs.
 * @param {import('./core/graph/model').Node} node
 */
function unplacedItem(node) {
  const a = node.attrs;
  /** @type {Row & {placeTag?: string}} */
  const item = Object.assign(new vscode.TreeItem(String(a.title || a.name || node.id)), { kind: 'unplaced-chat', placeTag: node.id });
  item.id = `unplaced:${node.id}`;
  const when = a.lastAt || node.updated;
  item.description = [node.kind === 'external' ? 'web chat' : a.provider, a.branch, when && Date.parse(when) ? ago(when) : ''].filter(Boolean).join(' · ');
  item.tooltip = `${node.id}${a.url ? `\n${a.url}` : ''}\nClick to choose where it belongs`;
  item.iconPath = new vscode.ThemeIcon(node.kind === 'external' ? 'globe' : 'comment');
  item.contextValue = 'unplacedChat';
  item.command = { command: 'carrycontext.placeSessions', title: 'Place Chat', arguments: [node.id] };
  return item;
}

/**
 * A branch, expanded when it is checked out.
 * @param {Branch} branch
 * @param {boolean} current
 */
function branchItem(branch, current) {
  const name = branch.slug === null ? 'Saved handoffs' : branch.name === 'HEAD' ? 'detached HEAD' : branch.name;
  /** @type {Row} */
  const item = Object.assign(new vscode.TreeItem(name, current || branch.slug === null ? Expanded : Collapsed), { kind: 'branch', branch });
  // A separate id while checked out, so switching to a branch expands it even if it was collapsed.
  item.id = `branch:${branch.slug ?? ''}${current ? ':current' : ''}`;
  item.description = current ? `current · ${count(branch)}` : `${count(branch)} · ${ago(branch.at)}`;
  item.iconPath = new vscode.ThemeIcon(branch.slug === null ? 'archive' : 'git-branch');
  return item;
}

/** @param {Branch} branch */
const count = (branch) => `${branch.sessions.length} session${branch.sessions.length === 1 ? '' : 's'}`;

/** Opens the usage report. */
function usageItem(showCost) {
  const item = new vscode.TreeItem('Usage');
  item.id = 'usage';
  item.description = showCost ? 'tokens, models, time, cost' : 'tokens, models, time';
  item.tooltip = 'Tokens, models, active time and cost at API prices by branch, session and question, from the logs on this computer. Nothing is sent anywhere.';
  item.iconPath = new vscode.ThemeIcon('graph');
  item.command = { command: 'carrycontext.usageReport', title: 'Show Usage Report' };
  return item;
}

/**
 * One row per session: opens its latest handoff, with its lineage and the earlier versions inside.
 * @param {Session} session
 * @param {Branch} branch
 * @param {Links | null} [links]
 */
function sessionItem(session, branch, links = null) {
  /** @type {Row} */
  const item = Object.assign(new vscode.TreeItem(session.title, session.versions.length > 1 || links ? Collapsed : None), { kind: 'session', session, branch, links: links || undefined });
  item.id = `session:${branch.slug ?? ''}:${session.key}`;
  item.description = [session.description, ago(session.at)].filter(Boolean).join(' · ');
  item.iconPath = new vscode.ThemeIcon('comment-discussion');
  opens(item, session.file);
  const first = session.sessionIds?.[0];
  if (session.tag || first) {
    item.contextValue = 'handoffFile resumable';
    item.resumeRef = { tag: session.tag || undefined, provider: first?.provider, sessionId: first?.id, file: session.file };
  }
  return item;
}

/**
 * "Continued from", "Continued in (n)", "Task" and "Related (n)" under a session. Each opens its
 * node in the lineage panel; the two with several sessions open into one row each.
 * @param {Session} session
 * @param {Links} links
 * @returns {Row[]}
 */
function lineageRows(session, links) {
  const owner = `lineage:${session.key}`;
  /** @type {Row[]} */
  const rows = [];
  const { parent, children, task, related } = links;
  if (parent) rows.push(linkItem(parent.fork ? 'Forked from' : 'Continued from', parent, 'arrow-up', `${owner}:from`, parent.title));
  if (children.length) rows.push(linkGroup(`Continued in (${children.length})`, 'arrow-down', children, `${owner}:in`));
  if (task) rows.push(linkItem(`Task: ${[task.taskId, task.title].filter(Boolean).join(' ')}`, task, 'tasklist', `${owner}:task`, task.plan));
  if (related.length) rows.push(linkGroup(`Related (${related.length})`, 'link', related, `${owner}:related`));
  return rows;
}

/**
 * A row that opens a node in the lineage panel.
 * @param {string} label
 * @param {{tag: string, title: string, provider?: string, branch?: string, at?: string, reasons?: string[]}} who
 * @param {string} icon
 * @param {string} id
 * @param {string} [description]
 */
function linkItem(label, who, icon, id, description) {
  /** @type {Row} */
  const item = Object.assign(new vscode.TreeItem(label), { kind: 'lineage' });
  item.id = id;
  item.description =
    description ?? [who.provider, who.branch, who.at && Date.parse(who.at) ? ago(who.at) : '', ...(who.reasons || [])].filter(Boolean).join(' · ');
  item.tooltip = `${who.tag}${who.title ? `\n${who.title}` : ''}\nClick to show it in the lineage panel`;
  item.iconPath = new vscode.ThemeIcon(icon);
  item.command = { command: 'carrycontext.showLineage', title: 'Show Lineage', arguments: [who.tag] };
  return item;
}

/** A collapsed row of sessions, each of which opens in the lineage panel. */
function linkGroup(label, icon, members, id) {
  /** @type {Row} */
  const item = Object.assign(new vscode.TreeItem(label, Collapsed), { kind: 'lineage-group', members });
  item.id = id;
  item.iconPath = new vscode.ThemeIcon(icon);
  return item;
}

/**
 * An earlier version of a session's handoff, named by when it was saved.
 * @param {import('./core/catalog').Version} version
 */
function versionItem(version) {
  const when = new Date(version.at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  /** @type {Row} */
  const item = Object.assign(new vscode.TreeItem(when), { kind: 'version', file: version.file });
  item.id = `version:${version.file}`;
  item.description = version.description;
  item.tooltip = tildify(version.file);
  item.iconPath = new vscode.ThemeIcon('history');
  return opens(item, version.file);
}

/** Make a row open `file`, with the "copy" and "use as latest" actions. */
function opens(item, file) {
  const uri = vscode.Uri.file(file);
  item.contextValue = 'handoffFile';
  item.resourceUri = uri;
  // A compressed or archived handoff isn't a file an editor can open: it opens as a read-only document.
  item.command = isPacked(file) ? { command: 'carrycontext.openPacked', title: 'Open', arguments: [file] } : { command: 'vscode.open', title: 'Open', arguments: [uri] };
  return item;
}

/**
 * What the session is about, what's next, what was verified and what it used, without opening the file.
 * @param {Session} session
 * @param {Branch} branch
 * @param {string} usage   e.g. "1.2M tokens · $4.10", or '' when unknown
 * @param {number} [context]  what continuing the session re-sent per message, in tokens
 */
function sessionTooltip(session, branch, usage, context) {
  const text = readHandoffText(session) || '';
  const next = (parseSections(text)['Next steps'] || '').split('\n').filter((l) => l.trim()).slice(0, 5);
  const v = session.verification;
  const earlier = session.versions.length - 1;
  const md = new vscode.MarkdownString();
  md.appendMarkdown('**').appendText(session.title).appendMarkdown('**\n\n');
  md.appendText([branch.name, session.providers.join(', '), `saved ${ago(session.at)}`].filter(Boolean).join(' · '));
  if (session.goal) md.appendMarkdown('\n\n**Goal:** ').appendText(session.goal);
  if (session.description && session.description !== session.goal) md.appendMarkdown('\n\n**Working on:** ').appendText(session.description);
  if (next.length) md.appendMarkdown(`\n\n**Next steps:**\n\n${next.join('\n')}`);
  if (v) md.appendMarkdown(`\n\n✅ ${v.verified} verified · ⚠️ ${v.unverified} unverified · ❌ ${v.contradicted} contradicted`);
  if (usage) md.appendMarkdown('\n\n**Usage:** ').appendText(usage);
  if (text) md.appendMarkdown('\n\n**Handoff:** ').appendText(handoffSize(text, context));
  const first = session.sessionIds?.[0];
  if (session.tag || first) md.appendMarkdown('\n\n**Tag:** ').appendText(session.tag || '(none yet)').appendMarkdown(first ? ' · **Session ID:** ' : '').appendText(first?.id || '');
  md.appendMarkdown('\n\n').appendText(`${earlier ? `${earlier} earlier version${earlier === 1 ? '' : 's'} · ` : ''}${tildify(session.file)}`);
  return md;
}

/**
 * Mark a row the search box matched: the matched words lit up in its label (the whole label
 * when they are only in the text) and a coloured search icon.
 * @param {Row} row
 * @param {string[]} words  lower-case words the search matched
 */
function highlight(row, words) {
  const label = typeof row.label === 'string' ? row.label : row.label?.label || '';
  const lower = label.toLowerCase();
  /** @type {[number, number][]} */
  const ranges = [];
  for (const w of words) {
    for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + w.length)) ranges.push([i, i + w.length]);
  }
  /** @type {[number, number][]} overlapping ranges ("comp" in "compact") merged */
  const merged = [];
  for (const r of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push(r);
  }
  row.label = { label, highlights: merged.length ? merged : [[0, label.length]] };
  row.iconPath = new vscode.ThemeIcon('search', new vscode.ThemeColor('list.highlightForeground'));
}

/** A collapsed group row. */
function group(label, kind, icon, description = '', extra = {}) {
  /** @type {Row} */
  const item = Object.assign(new vscode.TreeItem(label, Collapsed), { kind, ...extra });
  item.id = `group:${kind}`;
  item.description = description;
  item.iconPath = new vscode.ThemeIcon(icon);
  return item;
}

function note(label) {
  const item = new vscode.TreeItem(label);
  item.iconPath = new vscode.ThemeIcon('info');
  return item;
}

module.exports = { HandoffTree };
