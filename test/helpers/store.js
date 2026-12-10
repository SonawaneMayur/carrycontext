// Builds saved handoffs on disk, with the modification times a store has after weeks of use, for
// the storage tests. The text is made to compress like real handoffs: measured on this project's
// own, one handoff gzips 2.7 times smaller on its own, and a session's versions, which repeat most
// of each other, compress much better together.
const fs = require('fs');
const path = require('path');

const DAY = 86400000;

/** A small seeded random generator, so a failing fixture can be rebuilt. */
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

const SYLLABLES = ['ca', 'rry', 'con', 'text', 'han', 'doff', 'ses', 'sion', 'graph', 'node', 'tag', 'file', 'bran', 'ch', 'sto', 're', 'ver', 'arch', 'ive', 'com', 'pre', 'ss', 'de', 'lete', 'pa', 'th', 'test', 'run', 'fix', 'add', 'up', 'date', 'read', 'write', 'cat', 'a', 'log', 'lin', 'eage'];
const WORDS = (() => {
  const r = rng(7);
  return Array.from({ length: 1500 }, () => Array.from({ length: 1 + Math.floor(r() * 3) }, () => SYLLABLES[Math.floor(r() * SYLLABLES.length)]).join(''));
})();

/** About `bytes` characters of handoff-like text: sentences, bullets, file paths and headings. */
function prose(seed, bytes) {
  const r = rng(seed);
  const word = () => WORDS[Math.floor(Math.pow(r(), 2.2) * WORDS.length)];
  let out = '';
  while (out.length < bytes) {
    const kind = r();
    const sentence = Array.from({ length: 6 + Math.floor(r() * 14) }, word).join(' ');
    if (kind < 0.2) out += `- \`src/${word()}/${word()}.js\`\n`;
    else if (kind < 0.35) out += `\n### ${word()} ${word()}\n\n`;
    else if (kind < 0.5) out += `- ${sentence}.\n`;
    else out += `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}. `;
  }
  return out;
}

/** A handoff document that catalog.readMeta understands, about 9 KB like the real ones. */
function handoffText({ title, id, branch, description, goal = `Work on ${title}`, shared = '', own = '' }) {
  return `<!-- carrycontext:handoff v1 -->
# Handoff: project${branch ? ` (${branch})` : ''}

> **To the assistant reading this:** this is a handoff from an earlier AI session (claude).
> Read it fully, check the current state of the files before you edit them, then continue from **Next steps**.
> Ask the user only if something here is unclear or out of date. Paths are relative to the project root.

- **Session:** ${title}
- **Description:** ${description}${branch ? `\n- **Branch:** ${branch}` : ''}
- **Updated:** 2026-12-01T10:00:00.000Z
- **Trigger:** test
- **Sources:** claude \`${id}\` (12 msgs)
- **Summarizer:** none

## Goal

${goal}

## Current state

${shared}${own}
`;
}

/**
 * Write one session's versions into a store, newest first by `ages` (days before `now`). Returns
 * what was written, in the same order, for checking later.
 * @param {string} cwd
 * @param {{slug: string | null, branch?: string, title: string, id: string, ages: number[], now?: number, bytes?: number}} s
 * @returns {{file: string, name: string, text: string, at: number, age: number}[]}
 */
function addSession(cwd, { slug, branch = slug ? slug.replace(/__/g, '/') : '', title, id, ages, now = Date.now(), bytes = 9000 }) {
  const dir = path.join(cwd, '.carrycontext', 'handoffs', ...(slug ? [slug] : []));
  fs.mkdirSync(dir, { recursive: true });
  const shared = prose(id.split('').reduce((n, c) => n * 31 + c.charCodeAt(0), 7), Math.round(bytes * 0.78));
  return ages.map((age, i) => {
    const name = `claude-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}--step-${ages.length - i}.md`;
    const text = handoffText({ title, id, branch, description: `step ${ages.length - i}`, shared, own: prose(1000 + i * 17 + id.length, Math.round(bytes * 0.18)) });
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    const at = now - age * DAY;
    fs.utimesSync(file, at / 1000, at / 1000);
    return { file, name, text, at, age };
  });
}

module.exports = { DAY, rng, prose, handoffText, addSession };
