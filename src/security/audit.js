// @ts-check
// Secret audit: look for API keys, tokens and passwords in what AI assistants keep on this
// computer (Claude Code, Codex and Gemini transcripts), and in CarryContext's own files and backups.
// Assistants save secrets they see or create into their logs. Those logs are plain files in
// your home folder, and backups, sync tools and shared screens can pass them on.
//
// Read-only: nothing is changed, deleted, written or sent. Findings hold masked values only (see
// maskSecret); raw values exist only in memory while a file is scanned, to group repeats.
// Detection is findSecrets(), so the audit reports exactly what redaction would remove.
//
// Where each assistant keeps its logs comes from its provider adapter (auditFiles), so a new
// provider is audited as soon as it implements that.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const zlib = require('zlib');
const { Readable } = require('stream');
const { storeDir, dataDir } = require('../core/config');
const { projectBackups, backupRoot } = require('../core/backup');
const { walkFiles, tildify } = require('../core/util');
const { readBundle } = require('../core/bundle');
const { listProviders } = require('../providers');
const { findSecrets, maskSecret } = require('./secrets');

// Compressed handoffs, archives and backup bundles hold the same text as the files above, so they are read too.
const STORE_FILES = /\.(md|mdc|json|jsonl|log|txt)(\.gz)?$|\.tar\.gz$/;
const BUNDLE = /\.tar\.gz$/;
const MAX_LOCATIONS = 20; // per secret in the report; the count covers all
const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const JSON_FILE = /\.jsonl?(\.gz)?$/;
const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g;
const UNESCAPED = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/**
 * A line of a JSON file with its string escapes decoded. Transcripts are JSON, so a pasted
 * `PASSWORD="..."` is stored as `PASSWORD=\"...\"`, which the patterns (written for plain text, as
 * redaction sees it) would miss. Decoding the whole line keeps line numbers right without
 * parsing it, which also works for pretty-printed files and lines cut short.
 */
const decodeJsonLine = (line) => line.replace(JSON_ESCAPE, (m, hex, ch) => (hex ? String.fromCharCode(parseInt(hex, 16)) : UNESCAPED[ch]));

/**
 * @typedef {'transcript' | 'store' | 'backup'} TargetKind
 * @typedef {{file: string, source: string, kind: TargetKind}} Target
 * @typedef {{file: string, line: number, source: string, kind: TargetKind}} Location
 * @typedef {{id: string, type: string, masked: string, count: number, locations: Location[]}} Secret
 *
 * @typedef {Object} AuditResult
 * @property {'project' | 'all'} scope
 * @property {string} project
 * @property {string} finishedAt
 * @property {number} filesScanned
 * @property {{file: string, reason: string}[]} skipped
 * @property {number} occurrences
 * @property {Secret[]} secrets   one per distinct secret, most occurrences first
 * @property {Record<string, {files: number, occurrences: number}>} bySource
 * @property {boolean} cancelled
 */

/**
 * What to scan: each audited provider's logs, then CarryContext's store and backups.
 * @param {string} cwd
 * @param {import('../core/config').Config} config
 * @param {{all?: boolean}} [opts]
 * @returns {Target[]}
 */
function auditTargets(cwd, config, { all = false } = {}) {
  /** @type {Target[]} */
  const out = [];
  for (const p of listProviders()) {
    if (!p.auditFiles || !config.audit.sources.includes(p.id)) continue;
    for (const file of p.auditFiles(cwd, { all })) out.push({ file, source: p.id, kind: 'transcript' });
  }
  if (config.audit.includeStore) {
    for (const dir of new Set([storeDir(cwd), dataDir(cwd)])) {
      for (const file of walkFiles(dir, { match: (n) => STORE_FILES.test(n), maxDepth: 6 })) out.push({ file, source: 'carrycontext', kind: 'store' });
    }
  }
  if (config.audit.includeBackups) {
    const root = all ? backupRoot(config) : projectBackups(cwd, config);
    for (const file of walkFiles(root, { match: (n) => STORE_FILES.test(n), maxDepth: 8 })) out.push({ file, source: 'carrycontext-backup', kind: 'backup' });
  }
  const seen = new Set();
  return out.filter((t) => (seen.has(t.file) ? false : (seen.add(t.file), true)));
}

/**
 * Secrets in one line: what redaction would remove, plus the first line of a private key that
 * spans several lines (redaction removes the whole block; a line alone only shows its header).
 * @returns {import('./secrets').SecretHit[]}
 */
function lineHits(line, extra) {
  const hits = findSecrets(line, extra);
  if (!hits.some((h) => h.id === 'private-key')) {
    const m = PRIVATE_KEY_HEADER.exec(line);
    if (m) hits.push({ id: 'private-key', value: line.slice(m.index).trim(), index: m.index, generic: false });
  }
  return hits;
}

/**
 * Run the audit.
 * @param {string} cwd
 * @param {import('../core/config').Config} config
 * @param {{all?: boolean, onProgress?: (done: number, total: number) => void, isCancelled?: () => boolean}} [opts]
 * @returns {Promise<AuditResult>}
 */
async function runAudit(cwd, config, { all = false, onProgress = () => {}, isCancelled = () => false } = {}) {
  const targets = auditTargets(cwd, config, { all });
  const extra = config.redact?.extraPatterns || [];
  const maxBytes = config.audit.maxFileMB * 1024 * 1024;
  // Repeats are grouped by a keyed hash of the value. The key is random per run, so the grouping
  // keys can't be compared across runs or reversed into weak passwords.
  const runKey = crypto.randomBytes(32);
  /** @type {Map<string, Secret>} */
  const groups = new Map();
  /** @type {AuditResult} */
  const result = { scope: all ? 'all' : 'project', project: path.basename(cwd), finishedAt: '', filesScanned: 0, skipped: [], occurrences: 0, secrets: [], bySource: {}, cancelled: false };

  for (let i = 0; i < targets.length; i++) {
    if (isCancelled()) {
      result.cancelled = true;
      break;
    }
    onProgress(i, targets.length);
    const target = targets[i];
    let size;
    try {
      const st = fs.lstatSync(target.file);
      if (!st.isFile()) continue; // a symbolic link or something else: never followed
      size = st.size;
    } catch {
      continue; // removed since it was listed
    }
    if (size > maxBytes) {
      result.skipped.push({ file: tildify(target.file), reason: `larger than ${config.audit.maxFileMB} MB (carrycontext.audit.maxFileMB)` });
      continue;
    }
    const stats = (result.bySource[target.source] ||= { files: 0, occurrences: 0 });
    stats.files++;
    result.filesScanned++;
    try {
      // A backup bundle holds many files; each is read like the plain file it was.
      const parts = BUNDLE.test(target.file) ? readBundle(target.file, { maxBytes }).filter((e) => STORE_FILES.test(e.name)) : [{ name: '', data: null }];
      for (const part of parts) {
        const where = part.name ? `${target.file}#${part.name}` : target.file;
        const decode = JSON_FILE.test(part.name || target.file);
        const onLine = (line, lineNo) => {
          for (const hit of lineHits(decode ? decodeJsonLine(line) : line, extra)) {
            const key = crypto.createHmac('sha256', runKey).update(hit.value).digest('hex');
            let secret = groups.get(key);
            if (!secret) {
              secret = { id: '', type: hit.id, masked: maskSecret(hit), count: 0, locations: [] };
              groups.set(key, secret);
            }
            secret.count++;
            stats.occurrences++;
            result.occurrences++;
            if (secret.locations.length < MAX_LOCATIONS) secret.locations.push({ file: tildify(where), line: lineNo, source: target.source, kind: target.kind });
          }
        };
        if (part.data) await scanText(part.data.toString('utf8'), onLine);
        else await scanFile(target.file, onLine);
      }
    } catch (e) {
      result.skipped.push({ file: tildify(target.file), reason: `could not be read (${e.code || 'error'})` });
    }
  }
  onProgress(targets.length, targets.length);
  result.secrets = [...groups.values()].sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
  result.secrets.forEach((s, i) => (s.id = `S${i + 1}`));
  result.finishedAt = new Date().toISOString();
  return result;
}

/** Call onLine for each line of a file, streamed, so a large transcript never sits in memory whole. A .gz file is unpacked as it is read. */
function scanFile(file, onLine) {
  const source = fs.createReadStream(file);
  if (!file.endsWith('.gz')) return scanStream(source, onLine);
  const gunzip = zlib.createGunzip();
  source.on('error', (e) => gunzip.destroy(e));
  return scanStream(source.pipe(gunzip), onLine);
}

/** Call onLine for each line of a text held in memory. */
const scanText = (text, onLine) => scanStream(Readable.from([text]), onLine);

function scanStream(input, onLine) {
  return new Promise((resolve, reject) => {
    input.setEncoding('utf8');
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let n = 0;
    rl.on('line', (line) => onLine(line, ++n));
    rl.on('close', resolve);
    input.on('error', reject);
  });
}

const SOURCE_LABEL = { carrycontext: 'CarryContext files', 'carrycontext-backup': 'CarryContext backups' };
const sourceLabel = (id) => SOURCE_LABEL[id] || listProviders().find((p) => p.id === id)?.label || id;

/** The report as Markdown, for an unsaved editor tab or the terminal. */
function renderAuditReport(result) {
  const scope = result.scope === 'all' ? 'every project on this computer' : `the project ${result.project}`;
  const lines = [`# Secret audit · ${result.scope === 'all' ? 'all projects' : result.project}`, ''];
  lines.push(`Checked ${result.filesScanned} files from ${scope} on ${result.finishedAt.slice(0, 16).replace('T', ' ')} UTC. Nothing was changed or sent anywhere.${result.cancelled ? ' **Stopped before the end, so this is incomplete.**' : ''}`, '');
  if (!result.secrets.length) {
    lines.push('✅ **No secrets found.**', '', 'The check uses the same patterns as redaction, so a secret in an unusual format can still be missed.');
  } else {
    lines.push(
      `⚠️ **${result.secrets.length} distinct ${result.secrets.length === 1 ? 'secret' : 'secrets'} found in ${result.occurrences} ${result.occurrences === 1 ? 'place' : 'places'}.**`,
      '',
      '## What to do',
      '',
      '1. **Rotate each secret below first**: revoke it where it was issued and create a new one. Deleting a file does not undo a leak, because backups, sync tools or screenshots may already hold a copy.',
      '2. Then remove the files listed, if you no longer need them. CarryContext never changes them.',
      '3. Keep secrets out of chats: give assistants environment variables or a secrets manager instead of pasting values.',
      '',
      '## Secrets',
      '',
      '| | Type | Value (masked) | Found |',
      '|---|---|---|---|',
      ...result.secrets.map((s) => `| ${s.id} | ${s.type} | \`${s.masked}\` | ${s.count}× |`),
      '',
      '## Where',
      '',
    );
    for (const s of result.secrets) {
      lines.push(`**${s.id}** (${s.type}):`, ...s.locations.map((l) => `- ${sourceLabel(l.source)}: \`${l.file}\` line ${l.line}`));
      if (s.count > s.locations.length) lines.push(`- …and ${s.count - s.locations.length} more`);
      lines.push('');
    }
  }
  const sources = Object.entries(result.bySource);
  if (sources.length) {
    lines.push('## Checked', '', '| Source | Files | Secrets found |', '|---|---|---|', ...sources.map(([id, s]) => `| ${sourceLabel(id)} | ${s.files} | ${s.occurrences} |`), '');
  }
  if (result.skipped.length) lines.push('## Skipped', '', ...result.skipped.map((s) => `- \`${s.file}\`: ${s.reason}`), '');
  return `${lines.join('\n').trimEnd()}\n`;
}

/** The result as JSON, for scripts. Values are masked, as in the report. */
const auditJson = (result) => JSON.stringify({ version: 1, ...result, distinctSecrets: result.secrets.length }, null, 2);

module.exports = { auditTargets, runAudit, renderAuditReport, auditJson, decodeJsonLine };
