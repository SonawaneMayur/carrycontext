#!/usr/bin/env node
// @ts-check
// CarryContext CLI. Claude Code hooks call it, and it also works on its own:
//   carrycontext compact-all | sync | show | usage | prompt <provider> | decisions | pr-body | audit
//                | mcp [setup|remove|status] | hook claude --payload FILE | hook antigravity <event>
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig, ignoredProjectSettings, userConfigPath } = require('../src/core/config');
const { paths, gatherSessions, updateHandoff, activateBranch, saveActiveHandoff, syncTargets, resumePrompt, adoptLocalStore, storyPlan, startStory } = require('../src/core/handoff');
const { processPayload } = require('../src/core/claudeHooks');
const { readText } = require('../src/core/util');
const { getLlm, listLlms } = require('../src/llm');
const { gitAvailable } = require('../src/core/git');
const { hooksInstalled, installClaudeHooks } = require('../src/core/claudeHooks');
const { usageSummary, renderReport, renderCsv } = require('../src/core/usage');
const { listLogs, verifyLog, renderLogs, searchDecisions, countEntries } = require('../src/core/decisions');
const { buildPrBody, writeGitNote } = require('../src/core/prnote');
const { runAudit, renderAuditReport, auditJson } = require('../src/security/audit');
const { setupClient, removeClient, clientStatus, listClients, launcherPath } = require('../src/mcp/clients');
const { version } = require('../package.json');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      args[key] = next && !next.startsWith('--') ? argv[++i] : true;
    } else args._.push(argv[i]);
  }
  return args;
}

// The CLI has no access to VS Code's secret storage, so keys come from the environment.
const getApiKey = async (provider) => {
  const env = getLlm(provider)?.envKey;
  return env ? process.env[env] : undefined;
};

/**
 * `hook antigravity SessionStart|Stop`: Antigravity's payload on stdin, its reply on stdout. The
 * project comes from the payload, not the working folder (the plugin's). Always replies, even on
 * error, so a chat turn is never blocked. The worker run (--payload FILE) logs to hook.log.
 */
async function antigravityHook(event, args) {
  const ag = require('../src/core/antigravityHooks');
  const loadFor = (dir) => loadConfig(dir);
  if (event === 'Stop' && args.payload) {
    const res = await ag.processStop(String(args.payload), { loadConfig: loadFor, getApiKey });
    if (res && 'ignored' in res) console.log(`${new Date().toISOString()} antigravity: ignored payload: ${res.ignored}`);
    else if (res) console.log(`${new Date().toISOString()} antigravity: updated ${res.sessionFile || res.file}${res.warning ? ' (' + res.warning + ')' : ''}`);
    return;
  }
  let reply = {};
  try {
    const payload = ag.readPayload(0);
    if (event === 'SessionStart') reply = ag.sessionStart(payload, loadFor);
    else if (event === 'Stop') ag.spoolStop(payload, __filename);
  } catch (e) {
    process.stderr.write(`carrycontext: ${e instanceof Error ? e.message : e}\n`);
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
}

/**
 * The Node.js runtime given with --node, kept as given (a stable link such as /opt/homebrew/bin/node
 * survives upgrades; its target doesn't). It must be an absolute path that runs as Node 18 or newer.
 */
function checkedNode(given) {
  if (!path.isAbsolute(given)) throw new Error(`--node needs an absolute path, not "${given}".`);
  let major = 0;
  try {
    const out = require('child_process').execFileSync(given, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin' } });
    major = Number(out.trim().split('.')[0]);
  } catch {
    throw new Error(`--node ${given} could not be run as Node.js.`);
  }
  if (!(major >= 18)) throw new Error(`--node ${given} is Node ${major || 'unknown'}; CarryContext needs 18 or newer.`);
  return given;
}

/** `antigravity install|remove|status`: the Antigravity plugin in ~/.gemini; no project needed. */
function antigravityPlugin(action, args) {
  const plugin = require('../src/core/antigravityPlugin');
  if (action === 'install') {
    const version = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
    const nodePath = args.node ? checkedNode(String(args.node)) : fs.realpathSync(process.execPath);
    const res = plugin.install({ sourceRoot: path.join(__dirname, '..'), nodePath, version });
    if (res.backup) console.log(`Backed up the existing plugin folder to ${res.backup}`);
    console.log(`Installed the CarryContext plugin ${res.version} in ${res.dir} (${res.files} files). Restart Antigravity to load it.`);
  } else if (action === 'remove') {
    const res = plugin.remove();
    console.log(`Removed ${res.removed} files from ${plugin.pluginDir()}.${res.left.length ? ` Left in place: ${res.left.join(', ')}` : ''}`);
  } else if (action === 'status') {
    const v = plugin.verify();
    if (!v.installed) return console.log(`Antigravity plugin: not installed (${plugin.pluginDir()})`);
    console.log(`Antigravity plugin: installed, version ${v.version}`);
    console.log(`  folder: ${plugin.pluginDir()}`);
    console.log(`  node: ${v.node}${v.nodeOk ? '' : ' (not found)'}`);
    if (v.changed.length) console.log(`  changed outside CarryContext: ${v.changed.join(', ')}`);
    if (v.missing.length) console.log(`  missing: ${v.missing.join(', ')}`);
    console.log(`  ${v.ok ? 'ok' : 'needs repair: run "carrycontext antigravity install"'}`);
    if (!v.ok) process.exitCode = 1;
  } else {
    console.error('usage: carrycontext antigravity install|remove|status');
    process.exitCode = 1;
  }
}

/**
 * `mcp --antigravity`: one server for all of Antigravity, with the dashboard. Its own project is the
 * global store; the projects Antigravity chats ran in (last 90 days) and allowedProjects are named
 * projects it may read. Settings come from the user config (via the global store's config).
 */
async function antigravityMcp() {
  console.log = console.error; // stdout is the protocol channel
  const { globalStoreRoot } = require('../src/core/antigravityHooks');
  const { recentProjects } = require('../src/providers/antigravity');
  const { ensureDir } = require('../src/core/util');
  const home = globalStoreRoot();
  ensureDir(home);
  if (!loadConfig(home).mcp.enabled) throw new Error('the MCP server is turned off (carrycontext.mcp.enabled is false)');
  const { serveStdio } = require('../src/mcp/protocol');
  const { createServer } = require('../src/mcp/server');
  await serveStdio(createServer({ cwd: home, version, app: true, extraProjects: () => recentProjects(90) }));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args._[0] === 'antigravity') return antigravityPlugin(args._[1], args);
  if (args._[0] === 'mcp' && !args._[1] && args.antigravity) return antigravityMcp();
  if (args._[0] === 'hook' && args._[1] === 'antigravity') return antigravityHook(args._[2], args);
  const cwd = path.resolve(String(args.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd()));
  const config = loadConfig(cwd);
  const ignored = ignoredProjectSettings(cwd);
  if (ignored.length) {
    console.error(`carrycontext: ignored ${ignored.join(', ')} in .carrycontext/config.json; these can only be set in your user config (${userConfigPath()})`);
  }
  const [cmd, sub] = args._;
  // A story folder made with CarryContext 0.8 kept its own data; it moves into the shared store once.
  adoptLocalStore(cwd, config);

  switch (cmd) {
    case 'compact-all': {
      const sessions = await gatherSessions(cwd, config);
      const res = await updateHandoff({ cwd, sessions, trigger: 'cli:compact-all', config, getApiKey });
      if (res.warning) console.error(res.warning);
      console.log(`Wrote ${res.file} and ${res.sessionFile} from ${sessions.map((s) => s.ref.provider).join(', ')}`);
      break;
    }
    case 'hook': {
      if (sub !== 'claude') throw new Error(`Unknown hook source "${sub}"`);
      const payload = String(args.payload || '');
      // An LLM summary can outlast the hook timeout, so finish in a detached process.
      if (config.summarizer.provider !== 'none' && !args.foreground) {
        const log = fs.openSync(path.join(paths(cwd).dir, 'hook.log'), 'a');
        spawn(process.execPath, [__filename, ...process.argv.slice(2), '--foreground'], {
          detached: true,
          stdio: ['ignore', log, log],
          env: process.env,
        }).unref();
        break;
      }
      const res = await processPayload(cwd, payload, config, getApiKey);
      if (res && 'ignored' in res) console.log(`${new Date().toISOString()} ignored payload: ${res.ignored}`);
      else if (res) console.log(`${new Date().toISOString()} updated ${res.sessionFile || res.file}${res.warning ? ' (' + res.warning + ')' : ''}`);
      break;
    }
    case 'activate': {
      const res = activateBranch(cwd, config);
      if (res.branch) console.log(`Active handoff: ${res.branch}${res.inheritedFrom ? ` (new, inherited from ${res.inheritedFrom})` : ''}`);
      break;
    }
    case 'sync':
      saveActiveHandoff(cwd, config); // a handoff written straight to .carrycontext/handoff.md becomes the branch's copy
      console.log(syncTargets(cwd, config).map((f) => path.relative(cwd, f)).join('\n') || 'No handoff to sync.');
      break;
    case 'show':
      console.log(readText(paths(cwd).handoff) || 'No handoff yet. Run: carrycontext compact-all');
      break;
    case 'doctor': {
      // Reports what is usable. Never prints key values, only whether one was found.
      const user = userConfigPath();
      console.log(`CarryContext doctor: ${path.basename(cwd)}`);
      console.log(`  Node ${process.version} · git ${gitAvailable() ? 'available' : 'not available'} · Claude Code hooks ${hooksInstalled(cwd) ? 'installed' : 'not installed'}`);
      console.log(`  User config: ${fs.existsSync(user) ? user : `${user} (not created yet)`}`);
      console.log(`  Summarizer in use: ${config.summarizer.provider}${config.summarizer.provider === 'none' ? ' (built-in, nothing is sent anywhere)' : ''}`);
      for (const llm of listLlms()) {
        let state;
        if (llm.status) {
          const s = await llm.status();
          state = s.ready ? `ready${s.contextSize ? `, ${s.contextSize}-token context` : ''}` : `unavailable: ${s.reason}${s.detail ? ` (${s.detail})` : ''}`;
        } else if (llm.envKey) {
          state = process.env[llm.envKey] ? `key found in ${llm.envKey}` : `no key in ${llm.envKey}${llm.needsKey ? '' : ' (optional)'}`;
        } else {
          state = 'no key needed';
        }
        console.log(`    ${llm.id.padEnd(18)} ${state}`);
      }
      break;
    }
    case 'prompt':
      console.log(resumePrompt(cwd, sub || 'claude'));
      break;
    case 'decisions': {
      // The append-only decision log. --verify exits 1 when any log was changed after it was written.
      const branch = args.branch === undefined ? undefined : String(args.branch);
      if (args.verify) {
        const logs = listLogs(cwd).filter((l) => branch === undefined || l.branch === branch);
        if (!logs.length) console.log('No decision log yet.');
        let broken = 0;
        for (const log of logs) {
          const v = verifyLog(log.file);
          if (!v.intact) broken++;
          console.log(`${v.intact ? 'ok     ' : 'CHANGED'} ${log.branch || '(no branch)'}: ${v.intact ? `${countEntries(v.count)}, none changed since written` : v.problem?.reason}`);
        }
        if (broken) process.exitCode = 1;
      } else if (args.json) {
        console.log(JSON.stringify(searchDecisions(cwd, { query: typeof args.query === 'string' ? args.query : '', branch, limit: 10000 }), null, 2));
      } else {
        process.stdout.write(renderLogs(cwd, { branch }));
      }
      break;
    }
    case 'pr-body': {
      // "Why these changes" for a pull request, from the handoff. Never posts or pushes anything.
      const body = buildPrBody(cwd, config, args.branch ? { branch: String(args.branch) } : {});
      if (args['git-note']) {
        const note = writeGitNote(cwd, body.text, config.prNotes.notesRef);
        console.error(`Saved as a git note on ${note.commit} in ${note.ref}. It stays on this computer until you run: ${note.push}`);
      }
      process.stdout.write(body.text);
      break;
    }
    case 'audit': {
      // Secrets in assistant logs and CarryContext's files. Read-only; exits 1 when any are found.
      const result = await runAudit(cwd, config, { all: Boolean(args.all) });
      process.stdout.write(args.json ? `${auditJson(result)}\n` : renderAuditReport(result));
      if (result.secrets.length) process.exitCode = 1;
      break;
    }
    case 'mcp': {
      if (sub === 'setup' || sub === 'remove') {
        const id = args._[2];
        if (!id) throw new Error(`mcp ${sub} needs an assistant: ${listClients().map((c) => c.id).join(', ')}`);
        if (sub === 'remove') {
          console.log(removeClient(cwd, id) ? `Removed CarryContext from ${id}'s MCP servers.` : `No CarryContext entry for ${id} to remove (files in git are never edited).`);
          break;
        }
        const res = setupClient(cwd, id, { cliPath: __filename, nodePath: process.execPath });
        if (res.status === 'manual') console.log(`${res.reason}\n\n${res.snippet}`);
        else console.log(res.status === 'unchanged' ? `${path.relative(cwd, res.file || '')} already starts CarryContext's MCP server.` : `${res.created ? 'Created' : 'Updated'} ${path.relative(cwd, res.file || '')}. Restart ${id} to load the server.`);
        break;
      }
      if (sub === 'status') {
        console.log(`MCP server: ${config.mcp.enabled ? 'on' : 'off (carrycontext.mcp.enabled)'} · launcher ${fs.existsSync(launcherPath(cwd)) ? 'written' : 'not written yet'} · other projects allowed: ${config.mcp.allowedProjects.length}`);
        for (const c of clientStatus(cwd)) console.log(`  ${c.id.padEnd(8)} ${c.manual ? 'add by hand (see: carrycontext mcp setup ' + c.id + ')' : c.configured ? 'connected' : 'not connected'}`);
        break;
      }
      if (sub) throw new Error(`Unknown mcp command "${sub}"`);
      // The server itself. stdout is the protocol channel, so anything else printed goes to stderr.
      console.log = console.error;
      if (!config.mcp.enabled) throw new Error('the MCP server is turned off (carrycontext.mcp.enabled is false)');
      const { serveStdio } = require('../src/mcp/protocol');
      const { createServer } = require('../src/mcp/server');
      await serveStdio(createServer({ cwd, version }));
      break;
    }
    case 'usage': {
      // From the logs on this computer only; nothing is sent anywhere.
      const summary = await usageSummary(cwd, config);
      process.stdout.write(args.csv ? renderCsv(summary) : renderReport(summary, path.basename(cwd)));
      break;
    }
    case 'start-story': {
      // A story in its own folder (git worktree) and branch. --dry-run only shows what would happen.
      if (!args.id && !args.branch) throw new Error('start-story needs --id (and usually --title), or --branch');
      const plan = storyPlan(cwd, config, { id: String(args.id || ''), title: String(args.title || ''), base: args.base ? String(args.base) : '', branch: args.branch ? String(args.branch) : '' });
      const where = path.relative(cwd, plan.folder);
      if (args['dry-run']) {
        console.log(`Story ${plan.id || plan.branch}${plan.title ? `: ${plan.title}` : ''}
  branch: ${plan.branch}${plan.exists ? ' (exists: checked out as it is)' : ' (new)'}
  from:   ${plan.exists ? '(existing branch)' : `${plan.base}${args['no-fetch'] ? '' : ', fetched from origin first'}`}
  folder: ${where}${fs.existsSync(plan.folder) ? ' (already exists: would be left alone)' : ''}`);
        break;
      }
      const res = startStory(cwd, config, plan, { fetch: !args['no-fetch'] });
      // The new folder gets the Claude Code hooks too, when this one has them.
      if (hooksInstalled(cwd)) installClaudeHooks(plan.folder, __filename, process.execPath);
      console.log(`Started ${res.branch} in ${where}, from ${res.exists ? 'the existing branch' : res.from}. VS Code opens it in a new window with a new chat.${res.note ? `\n${res.note}` : ''}`);
      break;
    }
    default:
      console.log(`usage: carrycontext <command> [--cwd DIR]

  compact-all          build handoff.md from the newest session of each source provider
  sync                 copy .carrycontext/handoff.md to every target provider
  activate             make the checked-out git branch's handoff the active one
  doctor               check git, hooks and which summarizers are usable
  show                 print the current handoff
  usage [--csv]        tokens, models, active time and estimated cost by branch, session and question
  prompt <provider>    print a prompt that tells <provider> to resume from the handoff
  decisions [--branch B] [--verify] [--json]
                       the append-only decision log; --verify exits 1 if it was changed
  pr-body [--branch B] [--git-note]
                       "why these changes" for a pull request; --git-note also saves it as a git note
  audit [--all] [--json]
                       look for secrets in assistant logs and CarryContext files (exits 1 if found)
  mcp                  run the MCP server for this project (assistants start it)
  mcp --antigravity    the Antigravity plugin's server: every Antigravity project, with the dashboard
  mcp setup|remove <assistant>
                       connect or disconnect claude, gemini, vscode or codex
  mcp status           which assistants are connected
  start-story --id ID --title T [--base B] [--branch NAME] [--no-fetch] [--dry-run]
                       start a story on its own branch, in its own folder (git worktree)
  hook claude          used by Claude Code hooks (reads --payload FILE)
  hook antigravity SessionStart|Stop
                       used by the Antigravity plugin's hooks (payload on stdin)
  antigravity install [--node PATH]|remove|status
                       install, remove or check the CarryContext plugin for Antigravity
                       (--node: the Node.js its hooks run, e.g. /opt/homebrew/bin/node)`);
  }
}

main().catch((e) => {
  console.error(`carrycontext: ${e.message}`);
  process.exit(1);
});
