// The task advisor (src/core/advisor.js): each tier comes from its signals, the reasons can be read,
// a planner's disagreeing tier is explained, and model names come only from the setting (Claude
// has defaults; other providers are empty on purpose).
const test = require('node:test');
const assert = require('node:assert/strict');
const { advise, signals, score, normalizeTiers, dependentsOf, expandBraces, DEFAULT_TIERS, TIERS } = require('../src/core/advisor');
const { normalizeConfig, USER_ONLY } = require('../src/core/config');

const task = (over = {}) => ({ title: 'Small fix', goal: 'Fix the label.', scope: ['Change the label text'], acceptance: ['The label reads Save'], files: ['src/ui/label.js'], ...over });

test('light: a small, clear change, and docs-only work', () => {
  const small = advise(task());
  assert.equal(small.tier, 'light');
  assert.match(small.reason, /^light: small: 1 file, no contract, security or open questions\.$/);
  assert.deepEqual([small.model, small.effort, small.cliModel], ['Haiku 5.5', 'low', 'claude-haiku-5-5']);

  // Many doc files and dependents still make docs-only work light.
  const docs = advise(task({ title: 'Write the guide', goal: 'Document the export.', files: ['docs/guide.md', 'README.md', 'CHANGELOG.md', 'docs/a.md', 'docs/b.md'] }), { dependents: 2 });
  assert.equal(docs.signals.docsOnly, true);
  assert.equal(docs.tier, 'light');
  assert.match(docs.reason, /^light: docs only; /);
});

test('standard: one risk signal, or a medium-sized task', () => {
  const security = advise(task({ goal: 'Show the report in a webview.' }));
  assert.equal(security.tier, 'standard');
  assert.match(security.reason, /touches security \("webview"\)/);

  const size = advise(task({ files: ['src/a/1.js', 'src/a/2.js', 'src/b/3.js', 'src/b/4.js', 'test/5.js'] }), { dependents: 1 });
  assert.equal(size.score, 2);
  assert.equal(size.tier, 'standard');
  assert.match(size.reason, /1 task depends on it/);
  assert.match(size.reason, /5 files in 3 modules/);
  assert.deepEqual([size.model, size.effort], ['Sonnet 5.5', 'medium']);

  const unclear = advise(task({ goal: 'Which cache should it use? Decide between the two.', questions: ['How big can it get?'] }));
  assert.equal(unclear.signals.questions, 3);
  assert.equal(unclear.tier, 'standard');
  assert.match(unclear.reason, /3 open questions/);
  assert.equal(advise(task({ goal: 'Which cache? TBD.' })).tier, 'light', 'one or two open questions alone are 1 point');
});

test('deep: a contract change with dependents, or many signals at once', () => {
  const contract = advise(task({ goal: 'Change the record format of plan.json.', files: ['src/core/graph/model.js', 'docs/LINEAGE.md'] }), { dependents: 3 });
  assert.equal(contract.tier, 'deep');
  assert.equal(contract.score, 4, 'contract 2 + 3 dependents 2');
  assert.match(contract.reason, /^deep: changes a data format or contract \("record format"\); 3 tasks depend on it\.$/);
  assert.deepEqual([contract.model, contract.effort, contract.cliModel], ['Opus 5.5', 'high', 'claude-opus-5-5']);

  // A contract file alone is enough to count as a contract signal.
  assert.equal(signals(task({ files: ['src/api/schema.json'] })).contract, 'src/api/schema.json');
  const files = Array.from({ length: 14 }, (_, i) => `src/m${i % 6}/f${i}.js`);
  const big = advise(task({ files, goal: 'Sanitize the shell command' }));
  assert.equal(big.tier, 'deep');
  assert.match(big.reason, /14 files in 6 modules; spread over 6 modules/);
});

test('when the planner suggests another tier, the rules decide and the reason says so', () => {
  const agreed = advise(task(), { suggested: 'light' });
  assert.doesNotMatch(agreed.reason, /planner/);
  const lower = advise(task({ goal: 'Change the API contract.' }), { suggested: 'light', dependents: 3 });
  assert.equal(lower.tier, 'deep');
  assert.match(lower.reason, /The planner suggested light, but the rules decide: deep\.$/);
  const higher = advise(task(), { suggested: 'deep' });
  assert.equal(higher.tier, 'light');
  assert.match(higher.reason, /suggested deep, but the rules decide: light/);
  assert.doesNotMatch(advise(task(), { suggested: 'enormous' }).reason, /planner/, 'an unknown suggestion is ignored');
});

test('score is the same for the same signals, whatever order they come in', () => {
  const a = score({ files: 6, modules: 2, contract: 'schema', security: '', dependents: 1, questions: 0, docsOnly: false });
  const b = score({ docsOnly: false, questions: 0, dependents: 1, security: '', contract: 'schema', modules: 2, files: 6 });
  assert.deepEqual(a, b);
  assert.equal(a.tier, 'deep');
  assert.equal(a.score, 4);
  assert.equal(score({ files: 6, modules: 2, contract: '', security: '', dependents: 1, questions: 0, docsOnly: false }).tier, 'standard');
});

test('other providers have no models until the user sets them; the note says how', () => {
  assert.deepEqual(DEFAULT_TIERS.codex, {});
  assert.deepEqual(DEFAULT_TIERS.gemini, {});
  const codex = advise(task(), { provider: 'codex' });
  assert.equal(codex.tier, 'light');
  assert.equal(codex.model, '');
  assert.match(codex.note, /No model is set for codex light tasks\. Set carrycontext\.advisor\.tiers\.codex\.light .*doesn't guess/);
  const set = normalizeTiers({ codex: { light: { model: 'my-model', effort: 'low' } } });
  assert.equal(advise(task(), { provider: 'codex', tiers: set }).model, 'my-model');
  assert.equal(advise(task(), { provider: 'codex', tiers: set }).note, undefined);
});

test('tier settings: only {model, effort} strings are kept, so odd text never reaches a command', () => {
  const t = normalizeTiers({
    claude: { deep: { model: 'Opus 9', effort: 'max', cliModel: 'claude-opus-9' }, standard: { model: 'x; rm -rf ~', effort: 'medium' }, light: null },
    gemini: { light: { model: 'gemini-x', effort: 'loud' } },
    'Bad Name': { deep: { model: 'm', effort: 'low' } },
    codex: { deep: { model: 'codex-big', effort: 'high', cliModel: '--dangerous flag' } },
  });
  assert.deepEqual(t.claude.deep, { model: 'Opus 9', effort: 'max', cliModel: 'claude-opus-9' });
  assert.deepEqual(t.claude.standard, DEFAULT_TIERS.claude.standard, 'a model name with ; is dropped, the default stays');
  assert.equal(t.claude.light, undefined, 'null removes a tier');
  assert.deepEqual(t.gemini, {}, 'an unknown effort is dropped');
  assert.equal(t['Bad Name'], undefined);
  assert.deepEqual(t.codex.deep, { model: 'codex-big', effort: 'high' }, 'a cliModel that looks like a flag is dropped');
  assert.deepEqual(normalizeTiers(null), DEFAULT_TIERS);
  assert.deepEqual(normalizeTiers([1]), DEFAULT_TIERS);
  assert.deepEqual(TIERS, ['light', 'standard', 'deep']);
});

test('config: advisor and tasks are user-only, with safe defaults', () => {
  assert.ok(USER_ONLY.includes('advisor') && USER_ONLY.includes('tasks'));
  const c = normalizeConfig({ tasks: { passModel: 'yes', checkCommands: ['npm test', 'echo a\nrm -rf ~', ' ', 3, 'npm run lint '] } });
  assert.equal(c.tasks.passModel, false, 'only true turns it on');
  assert.deepEqual(c.tasks.checkCommands, ['npm test', 'npm run lint'], 'no line breaks, no blanks');
  assert.deepEqual(c.advisor.tiers, DEFAULT_TIERS);
  assert.equal(normalizeConfig({ tasks: { passModel: true } }).tasks.passModel, true);
});

test('dependents are counted once per task; braces in file lists are expanded', () => {
  const counts = dependentsOf([{ id: 'T1', needs: [] }, { id: 'T2', needs: ['T1', 'T1'] }, { id: 'T3', needs: ['T1', 'T2', 'T9'] }]);
  assert.deepEqual([...counts], [['T1', 2], ['T2', 1], ['T3', 0]]);
  assert.deepEqual(expandBraces('src/core/tasks/{plan,render}.js'), ['src/core/tasks/plan.js', 'src/core/tasks/render.js']);
  assert.deepEqual(expandBraces('a/{b,c}/{d,e}.js'), ['a/b/d.js', 'a/b/e.js', 'a/c/d.js', 'a/c/e.js']);
  assert.equal(signals(task({ files: ['src/core/tasks/{plan,render,results,collect}.js', 'test/fixtures/tasks/'] })).files, 5);
  assert.equal(signals(task({ files: ['src/core/tasks/{plan,render,results,collect}.js', 'test/fixtures/tasks/'] })).modules, 2);
});
