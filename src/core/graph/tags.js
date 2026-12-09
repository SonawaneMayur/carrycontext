// @ts-check
// Permanent tags for sessions, handoffs, tasks and plans: "cc-" and 6 characters of Crockford base32
// (lowercase, without i, l, o and u), taken from the SHA-256 of a key that names the thing, such as
// "claude:<full session id>". The same key gives the same tag on any computer, so a tag written in
// a handoff, a plan or a prompt always finds its node again. See docs/LINEAGE.md.
//
// Also topic tags (#words) that say what a session was about, without an LLM.
//
// Shared by the extension, the CLI, hooks and the MCP server, so nothing in here may import 'vscode'.
const crypto = require('crypto');
const path = require('path');
const { sanitize } = require('../sanitize');

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
/** A tag: 6 characters, or 8 for the newer of two keys whose 6-character tags collide. */
const TAG_RE = /^cc-[0-9a-hjkmnp-tv-z]{6}([0-9a-hjkmnp-tv-z]{2})?$/;
/** The same, for building other patterns (no anchors, no capture group). */
const TAG_SOURCE = 'cc-[0-9a-hjkmnp-tv-z]{6}(?:[0-9a-hjkmnp-tv-z]{2})?';

/**
 * The tag of a key. Characters i = 0..length-1 are ALPHABET[sha256(key)[i] % 32], exactly as in
 * plan.json's tagScheme, so the 8-character tag of a key begins with its 6-character tag.
 * @param {string} key
 * @param {6 | 8} [length]
 */
function tagOf(key, length = 6) {
  const hash = crypto.createHash('sha256').update(key).digest();
  let out = 'cc-';
  for (let i = 0; i < length; i++) out += ALPHABET[hash[i] % 32];
  return out;
}

/** @param {unknown} value */
const isTag = (value) => typeof value === 'string' && TAG_RE.test(value);

/** The keys tags are made from. Keep in step with plan.json's tagScheme and docs/LINEAGE.md. */
const keys = {
  /** @param {string} provider @param {string} id  the provider's full session id */
  session: (provider, id) => `${provider}:${id}`,
  /** @param {string} id */
  plan: (id) => `plan:${id}`,
  /** @param {string} plan @param {string} task */
  task: (plan, task) => `task:${plan}:${task}`,
  /** @param {string} uuid */
  thread: (uuid) => `thread:${uuid}`,
  /** @param {string} ref  a URL or a uuid */
  external: (ref) => `external:${ref}`,
  /** @param {string} file  the handoff's path relative to the store, with forward slashes */
  handoff: (file) => `handoff:${file}`,
};

const HEADER_TAG = new RegExp(`^- \\*\\*Tag:\\*\\* (${TAG_SOURCE})\\s*$`, 'm');

/** The `- **Tag:**` of a handoff (or a plan file or brief) in `text`, from its header only; '' when it has none. */
function headerTag(text) {
  const m = String(text || '').split(/\n## /)[0].match(HEADER_TAG);
  return m ? m[1] : '';
}

// Words that say nothing about what a session was about.
const STOP_WORDS = new Set(
  `a about above after again against all also always am an and any are aren as at be because been before being below between both but by can cannot could did didn do does doesn doing don done down during each either else even ever every few for from further get gets getting give go goes going got had has have having he her here hers him his how however i if in into is isn it its itself just keep know last least let lets like look made make makes making many may me might more most much must my need needs never new next no nor not now of off on once one only onto or other our out over own please put rather really same see seem she should shouldn so some something still such sure take than thank thanks that the their them then there these they thing things think this those though through to too try under until up upon us use used uses using very via want wants was way we well were what when where whether which while who whom why will with within without would yes yet you your
add adds added adding build builds building change changes changed check create creates created fix fixes fixed implement implements implemented update updates updated write writes writing read reads start starts started continue continues finish show find work works working done okay help code file files folder folders line lines step steps part parts currently`.split(/\s+/),
);
// Folder names that only describe a project's layout.
const GENERIC_FOLDERS = new Set(
  'src source sources lib libs test tests spec specs __tests__ __test__ e2e app apps pkg packages internal cmd dist build out bin scripts script docs doc public static assets resources res core common shared utils util helpers helper vendor node_modules main java kotlin python js ts components'.split(' '),
);
// File names that say nothing about the module.
const GENERIC_FILES = new Set('index main mod init readme changelog license package package-lock yarn pnpm-lock tsconfig jsconfig setup util utils helpers types constants test tests spec'.split(' '));
const MAX_TOPICS = 5;

/** "claudeHooks" → "claude-hooks"; anything but letters, digits and dashes dropped; '' if it can't be a topic. */
function topicWord(raw, minLength = 3) {
  const w = String(raw)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (w.length < minLength || w.length > 30 || !/[a-z]/.test(w) || STOP_WORDS.has(w)) return '';
  return w;
}

/**
 * Up to 5 topic words for a session, most telling first: the module names and top folders of the
 * files it edited (and, with less weight, read), and the words of its goal that aren't stop words.
 * Paths and the goal go through sanitize() first (secrets, personal paths, the user name), so none
 * of those can become a topic. No LLM.
 * @param {{edited?: string[], read?: string[], goal?: string}} input  file paths relative to the project
 * @param {{cwd: string, redact?: {enabled?: boolean, extraPatterns?: string[]}}} ctx
 * @returns {string[]} lowercase words, without the '#'
 */
function topicTags({ edited = [], read = [], goal = '' }, { cwd, redact }) {
  const clean = (text) => sanitize(text, { cwd, redact }).text.replace(/\[REDACTED:[^\]]*\]/g, ' ');
  /** @type {Map<string, {score: number, first: number}>} */
  const scores = new Map();
  const add = (word, points) => {
    if (!word) return;
    const s = scores.get(word) || { score: 0, first: scores.size };
    s.score += points;
    scores.set(word, s);
  };
  const fromFile = (file, weight) => {
    const parts = clean(file).replace(/^\.\//, '').split(/[\\/]+/).filter(Boolean);
    if (!parts.length || parts.some((p) => p === '..' || p.startsWith('~') || p.startsWith('<'))) return;
    const stem = parts[parts.length - 1].split('.')[0]; // "graph.test.js" → "graph"; ".gitignore" → ''
    if (stem && !GENERIC_FILES.has(stem.toLowerCase())) add(topicWord(stem), 2 * weight);
    const folder = parts.slice(0, -1).find((p) => !p.startsWith('.') && !GENERIC_FOLDERS.has(p.toLowerCase()));
    if (folder) add(topicWord(folder), weight);
  };
  for (const file of edited) fromFile(file, 1);
  for (const file of read) fromFile(file, 0.5);
  const goalWords = new Set(clean(goal).split(/[^A-Za-z0-9_-]+/).map((w) => topicWord(w, 4)).filter(Boolean));
  for (const word of goalWords) add(word, 2);
  return [...scores]
    .sort((a, b) => b[1].score - a[1].score || a[1].first - b[1].first)
    .slice(0, MAX_TOPICS)
    .map(([word]) => word);
}

/** "#graph #store" for a handoff header. */
const formatTopics = (topics) => topics.map((t) => `#${t}`).join(' ');

/** A file path as a project-relative path with forward slashes, or '' when it is outside `cwd`. */
function projectPath(cwd, file) {
  const rel = path.isAbsolute(file) ? path.relative(cwd, file) : path.normalize(file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.startsWith('~')) return '';
  return rel.split(path.sep).join('/');
}

module.exports = { ALPHABET, TAG_RE, TAG_SOURCE, tagOf, isTag, keys, headerTag, topicTags, topicWord, formatTopics, projectPath };
