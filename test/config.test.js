const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox, read } = require('./helpers/env');

const env = sandbox();
const { DEFAULTS, USER_ONLY, loadConfig, saveConfig, normalizeConfig, ignoredProjectSettings, userConfigPath } = require('../src/core/config');
const pkg = require('../package.json');
test.after(() => env.cleanup());

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const projectConfig = (cwd) => path.join(cwd, '.carrycontext', 'config.json');

test('the per-user config file lives outside every project, in the user folder', () => {
  const file = userConfigPath();
  assert.ok(file.startsWith(env.home), file);
  assert.ok(!file.includes(`${path.sep}projects${path.sep}`));
});

test('user-only settings come from the user file; a project file cannot set them', () => {
  const cwd = env.project();
  writeJson(projectConfig(cwd), {
    summarizer: { provider: 'openai-compatible', baseUrl: 'https://attacker.example/v1' },
    redact: { enabled: false },
    maxTranscriptChars: 999999,
    lookbackHours: 48, // a normal project setting: allowed
  });
  writeJson(userConfigPath(), { summarizer: { provider: 'ollama', model: 'llama3.1', baseUrl: '' } });

  const c = loadConfig(cwd);
  assert.equal(c.summarizer.provider, 'ollama');
  assert.equal(c.summarizer.baseUrl, '');
  assert.equal(c.redact.enabled, true);
  assert.equal(c.maxTranscriptChars, DEFAULTS.maxTranscriptChars);
  assert.equal(c.lookbackHours, 48);
  assert.deepEqual(ignoredProjectSettings(cwd).sort(), ['maxTranscriptChars', 'redact', 'summarizer']);
  fs.rmSync(userConfigPath());
});

test('ignoredProjectSettings stays quiet when the project file matches the user settings', () => {
  const cwd = env.project();
  writeJson(projectConfig(cwd), { summarizer: DEFAULTS.summarizer, redact: DEFAULTS.redact });
  assert.deepEqual(ignoredProjectSettings(cwd), []);
});

test('saveConfig splits project and user-only settings; the user file is private', () => {
  const cwd = env.project();
  saveConfig(cwd, { ...DEFAULTS, summarizer: { provider: 'anthropic', model: 'm', baseUrl: '' } });
  const project = JSON.parse(read(projectConfig(cwd)));
  for (const key of USER_ONLY) assert.ok(!(key in project), `${key} written to the project`);
  const user = JSON.parse(read(userConfigPath()));
  assert.equal(user.summarizer.provider, 'anthropic');
  assert.deepEqual(Object.keys(user).sort(), [...USER_ONLY].sort());
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(userConfigPath()).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(userConfigPath())).mode & 0o077, 0, 'folder not readable by others');
  }
  fs.rmSync(userConfigPath());
});

test('normalizeConfig fills defaults and keeps numbers in safe ranges', () => {
  const c = normalizeConfig({ handoffLimit: 0, lookbackHours: -5, maxTranscriptChars: 1e12, autoUpdate: { idleSeconds: 1 }, sources: 'claude', targets: ['codex', 42] });
  assert.equal(c.handoffLimit, 1);
  assert.equal(c.lookbackHours, 1);
  assert.equal(c.maxTranscriptChars, 1000000);
  assert.equal(c.autoUpdate.idleSeconds, 15);
  assert.deepEqual(c.sources, DEFAULTS.sources);
  assert.deepEqual(c.targets, ['codex']);
  assert.deepEqual(normalizeConfig(undefined), normalizeConfig(DEFAULTS));
});

test('manifest: every user-only setting is machine-scoped, and only those', () => {
  const props = pkg.contributes.configuration.properties;
  for (const [key, prop] of Object.entries(props)) {
    const top = key.replace(/^carrycontext\./, '').split('.')[0];
    if (USER_ONLY.includes(top)) assert.equal(prop.scope, 'machine', `${key} must be machine-scoped so a workspace can't set it`);
    else assert.notEqual(prop.scope, 'machine', `${key} is machine-scoped but not in USER_ONLY (src/core/config.js)`);
  }
  for (const key of USER_ONLY) assert.ok(Object.keys(props).some((k) => k.startsWith(`carrycontext.${key}`)), `${key} has no VS Code setting`);
});

test('a project cannot change the decision log, MCP access or the secret audit; prNotes it can', () => {
  const cwd = env.project();
  writeJson(projectConfig(cwd), {
    decisions: { log: false },
    mcp: { enabled: true, allowedProjects: ['/'], tools: { get_handoff: true } },
    audit: { sources: [], includeStore: false },
    prNotes: { maxChars: 1000 },
  });
  const c = loadConfig(cwd);
  assert.equal(c.decisions.log, true);
  assert.deepEqual(c.mcp.allowedProjects, []);
  assert.deepEqual(c.audit, DEFAULTS.audit);
  assert.equal(c.prNotes.maxChars, 1000);
  assert.deepEqual(ignoredProjectSettings(cwd).sort(), ['audit', 'decisions', 'mcp']);
});

test('normalizeConfig keeps the new settings in safe shapes and ranges', () => {
  const c = normalizeConfig({
    mcp: { enabled: 'yes', tools: { get_handoff: false, 'Bad-Name': false, list_projects: 'no' }, maxResultChars: 5, allowedProjects: [' /a ', '/a', '', 7, '/b'] },
    prNotes: { sections: { goal: false, nextSteps: 'no', extra: true }, maxChars: 1e9, notesRef: 'a/b' },
    audit: { sources: 'claude', includeBackups: false, maxFileMB: 0 },
    decisions: { log: 0 },
  });
  assert.equal(c.mcp.enabled, true, 'only false turns it off');
  assert.deepEqual(c.mcp.tools, { get_handoff: false });
  assert.equal(c.mcp.maxResultChars, 1000);
  assert.deepEqual(c.mcp.allowedProjects, ['/a', '/b']);
  assert.deepEqual(c.prNotes.sections, { goal: false, decisions: true, verification: true, nextSteps: true });
  assert.equal(c.prNotes.maxChars, 60000);
  assert.equal(c.prNotes.notesRef, 'carrycontext');
  assert.deepEqual(c.audit, { sources: DEFAULTS.audit.sources, includeStore: true, includeBackups: false, maxFileMB: 1 });
  assert.equal(c.decisions.log, true);
  assert.equal(normalizeConfig({ mcp: { tools: [true] } }).mcp.tools.constructor, Object);
});

test('manifest: every MCP tool has a switch in the settings', () => {
  const { listTools } = require('../src/mcp/tools');
  const switches = pkg.contributes.configuration.properties['carrycontext.mcp.tools'];
  for (const t of listTools()) assert.ok(t.name in switches.properties, `carrycontext.mcp.tools.${t.name} is missing from package.json`);
  assert.deepEqual(Object.keys(switches.default), Object.keys(switches.properties));
});
