// @ts-check
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { readJson, listFiles, walkFiles, mtime } = require('../core/util');

// Gemini CLI keeps per-project data in ~/.gemini/tmp/<sha256(cwd)>/
const tmpRoot = () => path.join(os.homedir(), '.gemini', 'tmp');
const projectTmp = (cwd) => path.join(tmpRoot(), crypto.createHash('sha256').update(cwd).digest('hex'));

/** @type {import('./types').ProviderAdapter} */
module.exports = {
  id: 'gemini',
  label: 'Gemini CLI',

  // Chats, checkpoints and logs: this project's folder, or every project's with `all`.
  auditFiles(cwd, { all = false } = {}) {
    return walkFiles(all ? tmpRoot() : projectTmp(cwd), { match: (n) => /\.(json|jsonl)$/.test(n), maxDepth: 4 });
  },

  async listSessions(cwd, { limit = Infinity } = {}) {
    const dir = projectTmp(cwd);
    const chats = listFiles(path.join(dir, 'chats'), (f) => f.endsWith('.json'));
    // Older CLI versions only write logs.json (user prompts only).
    const files = chats.length ? chats : listFiles(dir, (f) => f === 'logs.json');
    return files
      .map((file) => ({ provider: 'gemini', id: path.basename(file, '.json'), path: file, updatedAt: mtime(file) }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  },

  async readSession(ref) {
    const data = readJson(ref.path, null);
    if (!data) return [];
    /** @type {import('./types').Message[]} */
    const out = [];
    if (Array.isArray(data)) {
      for (const m of data) {
        if (m.message) out.push({ role: 'user', text: String(m.message), ts: m.timestamp, provider: 'gemini' });
      }
      return out;
    }
    for (const m of data.messages || []) {
      if (m.type !== 'user' && m.type !== 'gemini') continue;
      const text = typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join('\n');
      const tools = (m.toolCalls || []).map((t) => ({
        name: t.name,
        input: t.args,
        id: t.id,
        ok: t.status === 'success' ? true : t.status === 'error' ? false : undefined,
      }));
      if (!text && !tools.length) continue;
      out.push({ role: m.type === 'user' ? 'user' : 'assistant', text, tools, ts: m.timestamp, provider: 'gemini' });
    }
    return out;
  },

  target: {
    handoffFile: (cwd) => path.join(cwd, '.gemini', 'handoff.md'),
    instructionsFile: (cwd) => path.join(cwd, 'GEMINI.md'),
  },

  launch: {
    terminal: (prompt, quote) => `gemini -i ${quote(prompt)}`,
  },

  // No `resume` on purpose. Gemini CLI's `--resume` takes "latest" or a list number, as far as is documented
  // (could not be run here: gemini isn't installed), and our ids are `session-…` file names, so resuming
  // could open a different session than the one asked for. Resuming falls back to the handoff.
};
