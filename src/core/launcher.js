// @ts-check
// Shell code shared by the scripts that assistants run outside VS Code (the Claude Code hook
// script and the MCP launcher): find a Node.js runtime and run the CarryContext CLI with it.
const { shellQuote } = require('./util');

/**
 * Defines CLI, VSCODE_NODE and run_cli(): `node` on PATH, else the Node runtime bundled with
 * VS Code (ELECTRON_RUN_AS_NODE). run_cli returns 1 when neither works. Expects $DIR (the
 * project folder) to be set. Paths are single-quoted, so they can't run commands.
 * @param {string} cliPath
 * @param {string} nodePath
 */
const runCliShell = (cliPath, nodePath) => `CLI=${shellQuote(cliPath)}
VSCODE_NODE=${shellQuote(nodePath)}

run_cli() {
  if command -v node >/dev/null 2>&1 && [ -f "$CLI" ]; then
    node "$CLI" "$@" --cwd "$DIR"
  elif [ -x "$VSCODE_NODE" ] && [ -f "$CLI" ]; then
    ELECTRON_RUN_AS_NODE=1 "$VSCODE_NODE" "$CLI" "$@" --cwd "$DIR"
  else
    return 1
  fi
}`;

module.exports = { runCliShell };
