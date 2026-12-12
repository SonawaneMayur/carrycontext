// @ts-check
// What the CarryContext chat shows its model: excerpts from the project's own knowledge, each
// under the tag it is cited by.
//
// Sources, best first: what the previous answer cited (so a follow-up keeps its subject), the
// search index's best matches (chats, handoffs and every file in the store, task briefs and
// results included), matching decisions from the decision log, then lineage neighbours of the
// best sessions (the session they continue, their task's brief and result, related sessions).
//
// Every excerpt goes through sanitize() and redactSecrets() and is wrapped as data, never as
// instructions. The whole block fits the model's budget. Nothing in here may import 'vscode'.
const fs = require('fs');
const path = require('path');
const { catalog } = require('../catalog');
const { storeDir } = require('../config');
const { readText, rel } = require('../util');
const { readHandoffText } = require('../pack');
const { sanitize } = require('../sanitize');
const { redactSecrets } = require('../../security/secrets');
const { searchIndex, tokenize } = require('../search');
const { searchDecisions } = require('../decisions');
const { openGraph } = require('../graph/store');
const { lineageOf, renderLineage } = require('../graph/lineage');
const { TAG_SOURCE, headerTag, isTag, keys, tagOf } = require('../graph/tags');

/** Words that say nothing about what to look for ("and what about its tests?" → "tests"). */
const STOP = new Set(
  'a an and are about all any as at be been but by can could did do does done for from had has have how i if in into is it its just me my of on or our so than that the their them then there these they this those to us was we were what when where which who whom why will with would you your yes no not also again more please tell show give know said say anything something'.split(' '),
);
const TASK_LINE = new RegExp(`^- \\*\\*Task:\\*\\* (${TAG_SOURCE})`, 'm');
const MIN_EXCERPT = 300;
const LINEAGE_CHARS = 500;

/**
 * @typedef {import('../search').Doc} Doc
 * @typedef {import('../search').Index} Index
 * @typedef {import('../graph/store').GraphStore} GraphStore
 *
 * @typedef {Object} Source
 * @property {string} tag        what the model cites it by
 * @property {'session' | 'task' | 'result' | 'plan' | 'file'} kind
 * @property {string} title      sanitized
 * @property {string} [file]     the file a citation opens (a handoff, brief or result), absolute
 * @property {Doc} [doc]         the search result it came from, when it did
 * @property {string[]} [words]  query words it matched, for its excerpt
 * @property {string[]} notes    decisions and lineage lines, already sanitized
 * @property {string} [body]     text to quote from
 *
 * @typedef {{question: string, answer: string, tags: string[]}} Turn   an earlier question and answer
 */

/** The words worth searching for in a question. */
const searchWords = (text) => [...new Set(tokenize(text).filter((w) => !STOP.has(w)))];

/** The project's lineage graph, or null when it can't be opened (the chat works without it). */
function openGraphSafe(cwd) {
  try {
    return openGraph(cwd);
  } catch {
    return null;
  }
}

/** Secrets, personal paths and the user name out; data that looks like our own markup defused. */
function clean(text, cwd, config) {
  const s = sanitize(String(text || ''), { cwd, redact: config.redact }).text;
  // Always, even with redaction turned off for summaries: the chat may send this to a model the
  // user never picked as a summarizer (VS Code's).
  return redactSecrets(s, config.redact?.extraPatterns).text.replace(/<(\/?)(excerpts?|conversation|question|turn)\b/gi, '‹$1$2');
}

/** A handoff or brief without its header lines, which are the same boilerplate everywhere. */
const bodyOf = (text) => {
  const i = text.indexOf('\n## ');
  return i >= 0 ? text.slice(i + 1) : text;
};

/**
 * text.slice(start, end) without the cut-off words at either end, so a secret is never split
 * into a piece the redaction patterns no longer recognise.
 */
function wholeWords(text, start, end) {
  let s = text.slice(start, end);
  if (start > 0 && !/\s/.test(text[start - 1])) s = s.replace(/^\S*\s?/, '');
  if (end < text.length && !/\s/.test(text[end])) s = s.replace(/\s?\S*$/, '');
  return `${start > 0 ? '…' : ''}${s.trim()}${end < text.length ? '…' : ''}`;
}

/** A word without a plural ending, so "databases" finds "database" and the other way round. */
const stem = (w) => (w.length > 4 ? w.replace(/(?:ies|es|s)$/, '') : w);
const MAX_HITS = 200;

/**
 * Up to three windows of `text` where most of `words` appear close together (each window holding
 * as many different words as possible, best first, shown in order), or its start. Cut at whole
 * words: call this before clean(), which then sees every token whole.
 */
function excerpt(text, words, max) {
  if (text.length <= max) return text.trim();
  const lower = text.toLowerCase();
  const stems = [...new Set(words.map(stem))].slice(0, 8);
  /** @type {[number, number][]} position, which word */
  const hits = [];
  stems.forEach((s, k) => {
    for (let i = lower.indexOf(s), n = 0; i >= 0 && n < MAX_HITS; i = lower.indexOf(s, i + s.length), n++) hits.push([i, k]);
  });
  if (!hits.length) return wholeWords(text, 0, max - 1);
  hits.sort((a, b) => a[0] - b[0]);
  const count = Math.min(3, stems.length);
  const width = Math.floor(max / count);
  // Each hit as a window starting a little before it: how many different words fall inside.
  const scored = hits.map(([pos], i) => {
    const start = Math.max(0, pos - Math.floor(width / 4));
    const seen = new Set();
    for (let j = i; j < hits.length && hits[j][0] < start + width - 20; j++) seen.add(hits[j][1]);
    return { start, score: seen.size };
  });
  scored.sort((a, b) => b.score - a.score || a.start - b.start);
  const chosen = [];
  for (const w of scored) {
    if (chosen.length >= count) break;
    if (chosen.every((c) => w.start >= c.start + width || w.start + width <= c.start)) chosen.push(w);
  }
  return chosen
    .sort((a, b) => a.start - b.start)
    .map((w) => wholeWords(text, w.start, w.start + width - 2))
    .join('\n');
}

/**
 * What a store file is, and its tag: a brief's or plan's `- **Tag:**`, a result's task, plan.json's tag.
 * @returns {{tag: string, kind: Source['kind']}}
 */
function fileTag(file, text) {
  if (path.basename(file) === 'plan.json') {
    try {
      const tag = JSON.parse(text).tag;
      return { tag: isTag(tag) ? tag : '', kind: 'plan' };
    } catch {
      return { tag: '', kind: 'plan' };
    }
  }
  const head = text.slice(0, 4000);
  if (head.startsWith('<!-- carrycontext:task-result')) return { tag: head.match(TASK_LINE)?.[1] || '', kind: 'result' };
  const kind = head.startsWith('<!-- carrycontext:task ') ? 'task' : head.startsWith('<!-- carrycontext:plan') ? 'plan' : 'file';
  return { tag: headerTag(text), kind };
}

/**
 * Finds tags for sessions and handoffs: the handoff's Tag line, else the graph, else (for a chat
 * that can be read) the tag its full id gives.
 */
class Tagger {
  /** @param {string} cwd @param {GraphStore | null} graph */
  constructor(cwd, graph) {
    this.cwd = cwd;
    this.graph = graph;
    /** @type {Map<string, import('../catalog').Session & {branch: string}>} */
    this.byKey = new Map();
    /** @type {Map<string, import('../catalog').Session & {branch: string}>} */
    this.byTag = new Map();
    /** @type {Map<string, string>} newest tagged session per branch */
    this.byBranch = new Map();
    for (const b of catalog(cwd)) {
      for (const s of b.sessions) {
        const strong = s.tag || this.fromKey(s.key) || this.fromHandoff(s.file);
        // A handoff saved before tags, with no graph to say whose it is: the handoff's own tag
        // (docs/LINEAGE.md, key "handoff:<file>"), so it can still be cited.
        const tag = strong || this.graph?.findByKey(keys.handoff(rel(storeDir(this.cwd), s.file)))?.id || tagOf(keys.handoff(rel(storeDir(this.cwd), s.file)));
        const entry = { ...s, branch: b.name, tag, weak: !strong };
        this.byKey.set(s.key, entry);
        if (!this.byTag.has(tag)) this.byTag.set(tag, entry);
        if (!this.byBranch.has(b.name)) this.byBranch.set(b.name, tag);
      }
    }
  }

  /** "claude:1a2b3c4d" or "claude:a+codex:b": the first part the graph knows. */
  fromKey(key) {
    if (!this.graph) return '';
    for (const part of key.split('+')) {
      const [provider, id] = [part.slice(0, part.indexOf(':')), part.slice(part.indexOf(':') + 1)];
      const node = provider && id ? this.graph.findBySession(provider, id) : undefined;
      if (node) return node.id;
    }
    return '';
  }

  fromHandoff(file) {
    const node = this.graph?.findByKey(keys.handoff(rel(storeDir(this.cwd), file)));
    const session = node && this.graph?.neighbors(node.id, { types: ['handoff_of'], direction: 'out' })[0];
    return session?.node.id || '';
  }

  /** @param {Doc} doc */
  ofDoc(doc) {
    const saved = this.byKey.get(doc.id);
    if (saved && !saved.weak) return saved.tag;
    if (doc.chat) {
      // The session's own tag beats its handoff's; both find it again later.
      const { provider, ref } = doc.chat;
      const tag = this.graph?.findBySession(provider, ref.id)?.id || tagOf(keys.session(provider, ref.id));
      if (saved && !this.byTag.has(tag)) this.byTag.set(tag, saved);
      return tag;
    }
    return saved?.tag || this.fromKey(doc.id);
  }

  /** The tag of the session(s) a decision came from ("claude:4f73b98c"), else its branch's newest. */
  ofDecision(session, branch) {
    for (const [, provider, id] of String(session || '').matchAll(/([a-z][\w-]*):([0-9A-Za-z-]{4,})/g)) {
      const tag = this.byKey.get(`${provider}:${id.slice(0, 8)}`)?.tag || this.graph?.findBySession(provider, id)?.id;
      if (tag) return tag;
    }
    return this.byBranch.get(branch) || '';
  }
}

const dateOf = (at) => (at ? new Date(at).toISOString().slice(0, 10) : '');

/**
 * Gather excerpts for `question`.
 * @param {Object} o
 * @param {string} o.cwd
 * @param {import('../config').Config} o.config
 * @param {Index} o.index            from buildIndex
 * @param {string} o.question
 * @param {Turn[]} [o.history]       earlier turns of this conversation, oldest first
 * @param {number} o.budget          characters the excerpt block may take
 * @param {boolean} [o.small]        a small model: fewer, shorter excerpts
 * @param {GraphStore | null} [o.graph]   default: the project's graph, if it opens
 * @returns {{sources: Source[], block: string}}
 */
function gatherContext({ cwd, config, index, question, history = [], budget, small = false, graph }) {
  const g = graph === undefined ? openGraphSafe(cwd) : graph;
  const tagger = new Tagger(cwd, g);
  const max = small ? 6 : 14;
  /** @type {Map<string, Source>} */
  const byTag = new Map();
  const words = searchWords(question);
  const last = history[history.length - 1];

  /** @param {Source} s */
  const add = (s) => {
    if (!isTag(s.tag)) return undefined;
    const had = byTag.get(s.tag);
    if (had) {
      had.words = [...new Set([...(had.words || []), ...(s.words || [])])];
      had.file ||= s.file;
      had.notes.push(...s.notes);
      if (s.body && !had.body?.includes(s.body.slice(0, 200))) had.body = had.body ? `${had.body}\n\n${s.body}` : s.body;
      return had;
    }
    byTag.set(s.tag, s);
    return s;
  };

  /** @param {Doc} doc @param {string[]} matched */
  const addDoc = (doc, matched) => {
    if (doc.id.startsWith('file:')) {
      const text = readText(doc.handoffFile || '') || '';
      const { tag, kind } = fileTag(doc.handoffFile || '', text);
      return add({ tag, kind, title: clean(doc.title, cwd, config), file: doc.handoffFile, doc, words: matched, notes: [], body: bodyOf(text) });
    }
    const tag = tagger.ofDoc(doc);
    const handoff = doc.handoffFile ? bodyOf(readHandoffText(doc.handoffFile) || '') : ''; // plain, compressed or archived
    const title = [doc.title, doc.providers.join('+'), doc.branch, dateOf(doc.at)].filter(Boolean).join(' · ');
    return add({ tag, kind: 'session', title: clean(title, cwd, config), file: doc.handoffFile, doc, words: matched, notes: [], body: [handoff, doc.raw].filter(Boolean).join('\n\n') });
  };

  /** A tag from an earlier answer: the session, task or plan it names. */
  const addTag = (tag) => {
    if (byTag.has(tag)) return;
    const saved = tagger.byTag.get(tag);
    const doc = saved && index.docs.find((d) => d.id === saved.key);
    if (doc) return addDoc(doc, words);
    const fileDoc = index.docs.find((d) => d.id.startsWith('file:') && d.handoffFile && fileTag(d.handoffFile, readText(d.handoffFile) || '').tag === tag);
    if (fileDoc) return addDoc(fileDoc, words);
    const node = g?.getNode(tag);
    if (node) add({ tag, kind: node.kind === 'task' || node.kind === 'plan' ? node.kind : 'session', title: clean(String(node.attrs.title || node.id), cwd, config), notes: [], words });
  };

  // 1. What the previous answer cited: "and what about its tests?" is about the same thing.
  for (const tag of (last?.tags || []).slice(0, 3)) addTag(tag);
  // 2. The best matches for this question.
  const query = words.join(' ');
  for (const r of query ? searchIndex(index, query, { limit: max }) : []) addDoc(r.doc, r.words);
  // 3. Decisions about it, under the session (or branch) that made them.
  for (const { branch, entry } of query ? searchDecisions(cwd, { query, limit: small ? 4 : 10 }) : []) {
    const tag = tagger.ofDecision(entry.session, branch);
    const line = `Decision (${[entry.ts.slice(0, 10), branch].filter(Boolean).join(', ')}): ${clean(entry.text, cwd, config)}`;
    if (byTag.has(tag)) byTag.get(tag)?.notes.push(line);
    else {
      const saved = tagger.byTag.get(tag);
      const doc = saved && index.docs.find((d) => d.id === saved.key);
      const s = doc ? addDoc(doc, []) : undefined;
      s?.notes.push(line);
    }
  }
  // 4. Lineage of the best sessions: what they continue, their task's brief and result, related work.
  if (g) {
    for (const s of [...byTag.values()].filter((x) => x.kind === 'session').slice(0, 3)) {
      if (!g.getNode(s.tag)) continue;
      const info = lineageOf(g, s.tag);
      const text = renderLineage(info);
      if (text) s.notes.push(`Lineage:\n${clean(text, cwd, config).slice(0, LINEAGE_CHARS)}`);
      if (info.parent) addTag(info.parent.node.id);
      const folder = info.task?.attrs.folder;
      if (info.task && typeof folder === 'string' && !folder.includes('..')) {
        for (const name of ['brief.md', 'result.md']) {
          const file = path.join(storeDir(cwd), folder, name);
          if (!fs.existsSync(file)) continue;
          const text = readText(file) || '';
          const { kind } = fileTag(file, text);
          add({ tag: info.task.id, kind, title: clean(`${info.task.attrs.taskId || ''} ${info.task.attrs.title || ''}`.trim(), cwd, config), file, words, notes: [], body: bodyOf(text) });
        }
      }
    }
  }
  // 5. A follow-up: the previous question's matches too, after this one's.
  if (last) {
    const before = searchWords(last.question).join(' ');
    for (const r of before ? searchIndex(index, before, { limit: 3 }) : []) addDoc(r.doc, r.words);
  }

  const sources = [...byTag.values()].slice(0, max);
  if (!sources.length) return { sources, block: '' };
  const wrapper = 40; // <excerpts></excerpts> and newlines
  const each = Math.max(MIN_EXCERPT, Math.floor((budget - wrapper) / sources.length));
  const blocks = [];
  let used = wrapper;
  const kept = [];
  for (const s of sources) {
    const head = `<excerpt tag="${s.tag}" kind="${s.kind}" title="${s.title.replace(/["\n]/g, ' ').slice(0, 200)}">\n`;
    const room = Math.min(each, budget - used) - head.length - '\n</excerpt>\n'.length;
    if (room < 80) break;
    const notes = s.notes.join('\n').slice(0, Math.floor(room / 2));
    // Cut first (at whole words), then clean: cleaning a whole chat per question would be slow.
    const quote = s.body ? clean(excerpt(s.body, s.words || [], room - notes.length - 1), cwd, config) : '';
    const text = [notes, quote].filter(Boolean).join('\n').slice(0, room);
    const block = `${head}${text}\n</excerpt>\n`;
    blocks.push(block);
    used += block.length;
    kept.push(s);
  }
  return { sources: kept, block: kept.length ? `<excerpts>\n${blocks.join('')}</excerpts>` : '' };
}

module.exports = { gatherContext, searchWords, openGraphSafe, fileTag, excerpt, clean, STOP };
