// @ts-check
// Secret detection and redaction. Patterns are a registry: add one with registerSecretPattern().
// Keep patterns specific (known token formats) so ordinary text isn't redacted.

/**
 * @typedef {Object} SecretPattern
 * @property {string} id            short name shown in the redaction marker, e.g. "github-token"
 * @property {RegExp} regex         must have the g flag
 * @property {(match: string, ...groups: string[]) => string} [replace]  keep parts of the match (e.g. a key name)
 * @property {(match: string, ...groups: string[]) => string} [secret]   the secret part of a match, when it is more than the value (default: the whole match)
 * @property {boolean} [generic]  the match is a value of any shape, so even its first characters are secret (shown fully masked)
 *
 * @typedef {Object} SecretHit
 * @property {string} id      pattern id
 * @property {string} value   the raw secret: callers must never print, log or store it
 * @property {number} index   offset of the match in the text
 * @property {boolean} generic
 */

const marker = (id) => `[REDACTED:${id}]`;

// Values that are obviously placeholders, not real secrets.
const PLACEHOLDER = /^(?:\$\{?[A-Z_]+\}?|<[^>]+>|x{4,}|\*{4,}|your[-_].*|changeme|example.*|\[REDACTED:[^\]]+\])$/i;

/** @type {SecretPattern[]} */
const patterns = [
  { id: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { id: 'anthropic-key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'openai-key', regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { id: 'github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g },
  { id: 'aws-access-key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'slack-token', regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { id: 'stripe-key', regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { id: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    id: 'url-credentials',
    regex: /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/]+):([^\s@/]+)@/gi,
    replace: (m, scheme, user, pass) => (PLACEHOLDER.test(pass) ? m : `${scheme}${user}:${marker('url-credentials')}@`),
    secret: (m, scheme, user, pass) => pass,
    generic: true,
  },
  {
    // password = "...", API_KEY: ..., client_secret=... (keeps the name, hides the value)
    id: 'secret-assignment',
    regex: /\b((?:[A-Z0-9_]*_)?(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token)\b["']?\s*[:=]\s*)(["']?)([^\s"'`,;)]{8,})\2/gi,
    replace: (m, prefix, quote, value) => (PLACEHOLDER.test(value) ? m : `${prefix}${quote}${marker('secret')}${quote}`),
    secret: (m, prefix, quote, value) => value,
    generic: true,
  },
];

/** @param {SecretPattern} pattern */
function registerSecretPattern(pattern) {
  if (!pattern.regex.global) throw new Error(`Secret pattern "${pattern.id}" needs the g flag`);
  patterns.push(pattern);
}

const listSecretPatterns = () => [...patterns];

/** Built-in patterns plus the user's own (carrycontext.redact.extraPatterns), which are generic. */
const withExtra = (extra) => [
  ...patterns,
  ...extra.map((source, i) => ({ id: `custom-${i + 1}`, regex: toRegex(source), generic: true })).filter((p) => p.regex),
];

/**
 * The one matching loop behind redactSecrets() and findSecrets(), so what the audit reports and
 * what redaction removes can never disagree. Patterns run in order on the text as redacted so
 * far, exactly as redaction does, so one secret is never counted twice.
 * @param {string} text
 * @param {string[]} extra
 * @param {(hit: SecretHit) => void} [onHit]
 */
function scan(text, extra, onHit) {
  /** @type {Record<string, number>} */
  const found = {};
  let out = text;
  for (const p of withExtra(extra)) {
    out = out.replace(p.regex, (...args) => {
      const match = args[0];
      const replaced = p.replace ? p.replace(...args) : marker(p.id);
      if (replaced === match) return match; // a placeholder, not a secret
      found[p.id] = (found[p.id] || 0) + 1;
      if (onHit) {
        const index = args.find((a, i) => i > 0 && typeof a === 'number');
        onHit({ id: p.id, value: p.secret ? p.secret(...args) : match, index: typeof index === 'number' ? index : -1, generic: Boolean(p.generic) });
      }
      return replaced;
    });
  }
  return { text: out, found };
}

/**
 * Replace secrets in text with [REDACTED:<id>] markers.
 * @param {string} text
 * @param {string[]} [extra]  additional regex sources from user settings
 * @returns {{text: string, found: Record<string, number>}}
 */
const redactSecrets = (text, extra = []) => scan(text, extra);

/**
 * Every secret redactSecrets() would remove, with its raw value for in-memory checks such as
 * the secret audit. The values must never be printed, logged or stored: show maskSecret() instead.
 * @param {string} text
 * @param {string[]} [extra]
 * @returns {SecretHit[]}
 */
function findSecrets(text, extra = []) {
  /** @type {SecretHit[]} */
  const hits = [];
  scan(text, extra, (hit) => hits.push(hit));
  return hits;
}

/**
 * A secret as it may be shown: the first characters of a known token format (they name the
 * format, e.g. "ghp_"), nothing of a generic value such as a password, and the length.
 * @param {Pick<SecretHit, 'value' | 'generic'>} hit
 */
function maskSecret({ value, generic }) {
  const v = value.trim();
  if (v.startsWith('-----BEGIN')) return `${v.split('\n')[0].split('-----').slice(0, 2).join('-----')}-----…(${v.length} chars)`;
  if (generic || v.length <= 8) return `••••(${v.length} chars)`;
  return `${v.slice(0, 4)}…(${v.length} chars)`;
}

function toRegex(source) {
  try {
    return new RegExp(source, 'g');
  } catch {
    return null; // an invalid user pattern must not break handoffs
  }
}

module.exports = { registerSecretPattern, listSecretPatterns, redactSecrets, findSecrets, maskSecret };
