#!/usr/bin/env node
// Runs test/vscode/suite.js inside a real VS Code with this extension loaded from source.
// The unit tests use a fake VS Code API; this catches what they can't: activation errors,
// commands in package.json that are never registered, and a walkthrough or panel that won't open.
//
// Run with: npm run test:vscode
// On Linux without a display: xvfb-run -a npm run test:vscode
// VS Code is downloaded once into .vscode-test/. Set VSCODE_TEST_VERSION to test another
// version, e.g. 1.85.0 (the oldest that package.json "engines" allows).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests } = require('@vscode/test-electron');
const { git } = require('../helpers/env');

const root = path.join(__dirname, '..', '..');

async function main() {
  // A sandbox HOME, so the extension never reads or writes the real ~/.claude, ~/.codex or ~/.gemini.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'carrycontext-vscode-')));
  const home = path.join(tmp, 'home');
  const project = path.join(home, 'projects', 'sample');
  fs.mkdirSync(project, { recursive: true });
  git(project, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'README.md'), '# sample\n');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'Initial commit');

  // VS Code's profile, fresh each run. Not in tmp: VS Code puts a socket in it, and macOS
  // rejects socket paths over 103 characters, which the deep macOS temp folder exceeds.
  const userData = path.join(root, '.vscode-test', 'user-data');
  fs.rmSync(userData, { recursive: true, force: true });

  try {
    await runTests({
      version: process.env.VSCODE_TEST_VERSION || 'stable',
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite.js'),
      launchArgs: [
        project,
        '--disable-extensions', // only CarryContext, so another extension can't change the result
        '--disable-workspace-trust',
        `--user-data-dir=${userData}`,
      ],
      extensionTestsEnv: {
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
        CODEX_HOME: path.join(home, '.codex'),
        XDG_CONFIG_HOME: path.join(home, '.config'),
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        CARRYCONTEXT_TEST_HOME: home,
        CARRYCONTEXT_TEST_PROJECT: project,
      },
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`✖ VS Code integration tests failed: ${e.message || e}`);
  process.exit(1);
});
