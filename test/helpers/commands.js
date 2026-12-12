// The command IDs the extension's source registers, found by reading it, so tests run without VS Code.
const fs = require('fs');
const path = require('path');

const sources = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : p.endsWith('.js') ? [p] : [];
  });

/** `'carrycontext.x': fn` entries of a command table, registerCommand('carrycontext.x', …), and the constants those calls use. */
function registeredCommands(root) {
  const ids = new Set();
  for (const file of sources(path.join(root, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^\s*'(carrycontext\.[A-Za-z]+)'\s*:\s*(?:async\b|\(|function\b|[A-Za-z_$][\w$]*\s*[,}\n])/gm)) ids.add(m[1]);
    for (const m of text.matchAll(/registerCommand\(\s*'(carrycontext\.[A-Za-z]+)'/g)) ids.add(m[1]);
    for (const m of text.matchAll(/const ([A-Z_]+) = '(carrycontext\.[A-Za-z]+)';/g)) {
      if (new RegExp(`registerCommand\\(\\s*${m[1]}\\b`).test(text)) ids.add(m[2]);
    }
  }
  return ids;
}

module.exports = { registeredCommands };
