// @ts-check
// "Why these changes": a short section for a pull request, built from the branch's handoff and
// decision log, so reviewers see the reasons behind AI-assisted changes, not only the diff.
//
// It never includes transcript text: only the goal, logged decisions, verification results and
// open next steps, sanitized again and capped in length. Nothing is posted or pushed. You paste it,
// pipe it to `gh pr create --body-file -`, or save it as a git note and push that yourself.
// Shared by the extension and the CLI, so nothing in here may import 'vscode'.
const { execFileSync } = require('child_process');
const { paths, branchPaths } = require('./handoff');
const { parseSections, decisionEntries } = require('./summarize');
const { logFile, readLog, verifyEntries, countEntries } = require('./decisions');
const { currentBranch, gitAvailable } = require('./git');
const { readText } = require('./util');
const { sanitize } = require('./sanitize');

const MAX_NEXT_STEPS = 10;
const NOTES_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * @typedef {Object} PrBody
 * @property {string} text
 * @property {string | null} branch
 * @property {boolean} cut   whether it was shortened to prNotes.maxChars
 */

/** The text of a section up to its first blank line, on one line. */
const firstParagraph = (text = '') => text.trim().split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ');

/** Bullet lines of a section, without italic notes. */
const bullets = (text = '') => text.split('\n').filter((l) => /^\s*[-*] /.test(l) && !/^\s*[-*] _.*_$/.test(l)).map((l) => l.trim());

/**
 * @param {string} cwd
 * @param {import('./config').Config} config
 * @param {{branch?: string | null}} [opts]   default: the checked-out branch
 * @returns {PrBody}
 */
function buildPrBody(cwd, config, { branch = currentBranch(cwd) } = {}) {
  const doc = readText(branch ? branchPaths(cwd, branch).handoff : paths(cwd).handoff);
  if (!doc) throw new Error(`No handoff${branch ? ` for ${branch}` : ''} yet. Save a session first (Compact All).`);
  const sections = parseSections(doc);
  const want = config.prNotes.sections;
  const parts = ['## Why these changes', `_From the CarryContext handoff${branch ? ` for \`${branch}\`` : ''}: what was decided and checked while the work was done._`];

  if (want.goal && sections.Goal) parts.push(`**Goal:** ${firstParagraph(sections.Goal)}`);

  if (want.decisions) {
    const log = readLog(logFile(cwd, branch));
    const integrity = verifyEntries(log);
    const lines = log.entries.length
      ? log.entries.map((e) => `- ${e.text} _(${[e.ts.slice(0, 10), e.source].filter(Boolean).join(' · ')})_`)
      : decisionEntries(sections['Key decisions']).map((e) => `- ${e}`);
    if (lines.length) {
      const check = !log.entries.length ? '' : integrity.intact ? `\n\n_Decision log: ${countEntries(integrity.count)}, none changed since written._` : `\n\n_⚠️ Decision log: ${integrity.problem?.reason}._`;
      parts.push(`### Decisions\n\n${lines.join('\n')}${check}`);
    }
  }

  if (want.verification) {
    const summary = doc.match(/^- \*\*Verification:\*\* (.+)$/m)?.[1];
    const contradicted = bullets(sections.Verification).filter((l) => l.includes('❌'));
    if (summary || contradicted.length) parts.push(`### Verification\n\n${[summary && `${summary} (claims checked against git and recorded command results)`, ...contradicted].filter(Boolean).join('\n')}`);
  }

  if (want.nextSteps) {
    const open = bullets(sections['Next steps']).slice(0, MAX_NEXT_STEPS);
    if (open.length) parts.push(`### Still open\n\n${open.join('\n')}`);
  }

  const text = sanitize(parts.join('\n\n'), { cwd, redact: config.redact }).text;
  const { text: fitted, cut } = fit(text, config.prNotes.maxChars);
  return { text: `${fitted}\n`, branch, cut };
}

/** Cut at a line break below `max`, saying so, so a list item is never cut in half. */
function fit(text, max) {
  if (text.length <= max) return { text, cut: false };
  const note = '\n\n_…shortened; the full list is in the handoff._';
  const room = text.slice(0, Math.max(0, max - note.length));
  const at = room.lastIndexOf('\n');
  return { text: (at > 0 ? room.slice(0, at) : room).trimEnd() + note, cut: true };
}

/**
 * Save the text as a git note on a commit (HEAD by default), replacing an earlier one in the same
 * ref. Notes stay local until pushed, which CarryContext never does.
 * @param {string} cwd
 * @param {string} text
 * @param {string} ref    notes ref name, e.g. "carrycontext" for refs/notes/carrycontext
 * @param {string} [commit]
 */
function writeGitNote(cwd, text, ref, commit = 'HEAD') {
  if (!NOTES_REF.test(ref)) throw new Error(`Not a usable notes ref name: ${ref}`);
  if (!gitAvailable()) throw new Error('git is not available.');
  const run = (args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  let sha;
  try {
    sha = run(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
  } catch {
    throw new Error(`No commit "${commit}" to attach the note to.`);
  }
  try {
    run(['notes', `--ref=${ref}`, 'add', '--force', '--file=-', sha], text);
  } catch (e) {
    throw new Error(`git notes failed: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
  }
  return { ref: `refs/notes/${ref}`, commit: sha.slice(0, 12), push: `git push origin refs/notes/${ref}`, show: `git notes --ref=${ref} show ${sha.slice(0, 12)}` };
}

module.exports = { buildPrBody, writeGitNote };
