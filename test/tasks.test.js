// Task planning (src/core/tasks/, src/mcp/tools/tasks.js, src/features/tasks.js):
//
// - a plan's JSON is checked, and cycles, unknown needs and missing fields are refused with a message;
// - a written plan has format v1: the same header fields and sections as the reference plan
//   (test/fixtures/tasks/lineage-2026-12, a copy of .carrycontext/tasks/lineage-2026-12);
// - briefs are append-only once their task starts;
// - report_task_result writes result.md in the store from any folder, adds revisions, records result_of;
// - Collect Results catches each kind of problem, with the right mark, and runs nothing but git;
// - Accept Task keeps plan.json, the README and the briefs in step, and unblocks the right tasks;
// - stray plan files are found, moved to the store, and block removing a task's folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox, hasGit, git } = require('./helpers/env');

const env = sandbox();

// Every process the code under test starts, recorded before src/ is loaded (modules keep their own
// reference to child_process functions). Collect may run git and nothing else.
const cp = require('child_process');
const started = [];
for (const fn of ['execFileSync', 'execFile', 'spawn', 'spawnSync', 'execSync', 'exec']) {
  const original = cp[fn];
  cp[fn] = function (cmd, ...rest) {
    started.push(String(cmd));
    return original.call(this, cmd, ...rest);
  };
}

const { extractJson, findCycles, planProblems, validatePlan, proposePlan, preparePlan, reviewText, editableJson, PlanError } = require('../src/core/tasks/plan');
const { outline, headerFields, sections, README_FIELDS, BRIEF_FIELDS, RESULT_FIELDS, waves } = require('../src/core/tasks/render');
const store = require('../src/core/tasks/store');
const { reportResult, parseResult, adoptResults, RESULT_SCHEMA } = require('../src/core/tasks/results');
const { covers, decisionsOf, collect, writeReport, renderReport, summaryLine, checkCommands, checkPlan, evidenceOf, fitsTemplate, OK, WARN, FAIL, NONE } = require('../src/core/tasks/collect');
const { findStrays, moveStray, removeTaskFolder, taskFolder } = require('../src/core/tasks/strays');
const { claudeFlags, claudeCommand, startTask, takeStartCommand, taskStory } = require('../src/core/tasks/start');
const { openGraph } = require('../src/core/graph/store');
const { keys, tagOf } = require('../src/core/graph/tags');
const { normalizeConfig } = require('../src/core/config');
const { createServer } = require('../src/mcp/server');
const { FAKE_SECRETS } = require('./helpers/fakeSecrets');
test.after(() => env.cleanup());

const FIXTURE = path.join(__dirname, 'fixtures', 'tasks', 'lineage-2026-12');
const fixture = (f) => fs.readFileSync(path.join(FIXTURE, f), 'utf8');
const read = (f) => fs.readFileSync(f, 'utf8');
const readPlan = (entry) => JSON.parse(read(path.join(entry.dir, 'plan.json')));
const config = normalizeConfig({});
const DATE = new Date('2026-12-11T12:00:00Z');

/** A valid planner answer: T1, then T2 needing T1, then T3 needing both. */
function proposal(over = {}) {
  const t = (id, title, needs, extra = {}) => ({
    id,
    title,
    goal: `Do ${title.toLowerCase()}.`,
    scope: [`Build ${title.toLowerCase()}`],
    outOfScope: ['Anything else'],
    files: [`src/${id.toLowerCase()}.js`],
    needs,
    acceptance: [`${title} works`, `${title} is tested`],
    validation: ['npm test'],
    ...extra,
  });
  return { title: 'CSV export', goal: 'Export reports as CSV.', tasks: [t('T1', 'Export format', []), t('T2', 'Export button', ['T1']), t('T3', 'Export docs', ['T1', 'T2'])], ...over };
}

/** A git project whose .carrycontext is ignored, like a real one. */
function project() {
  const cwd = env.project({ git: true });
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.carrycontext/\n');
  fs.mkdirSync(path.join(cwd, 'test'));
  fs.writeFileSync(path.join(cwd, 'test', 'sample.test.js'), "test('the widget renders', () => {});\ntest(`${n} rows export in under ${ms} ms`, () => {});\n");
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', 'Add tests');
  return cwd;
}

/** A plan written into a project's store from the proposal. */
function planIn(cwd, p = proposal(), opts = {}) {
  return store.writePlan(cwd, preparePlan(validatePlan(p), { cwd }), { now: DATE, ...opts });
}

/** A branch from main with these files committed; returns its short sha. */
function branchWith(cwd, branch, files) {
  git(cwd, 'checkout', '-q', '-b', branch, 'main');
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
    fs.writeFileSync(path.join(cwd, f), text);
  }
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', `Work on ${branch}`);
  const sha = git(cwd, 'rev-parse', '--short', 'HEAD');
  git(cwd, 'checkout', '-q', 'main');
  return sha;
}

/** A report for report_task_result. */
const report = (task, over = {}) => ({
  task,
  status: 'done',
  acceptance: [{ criterion: 'It works', met: true, evidence: 'sample.test.js "the widget renders"' }],
  validation: ['npm test exit 0'],
  changedFiles: [{ path: 'src/a.js', note: 'new' }],
  ...over,
});

// ---------------------------------------------------------------------------------------------
// Planning

test('plan JSON: cycles, unknown or own needs, duplicates and missing fields are refused, each with what is wrong', () => {
  assert.deepEqual(planProblems(proposal()), []);
  const cyc = proposal();
  cyc.tasks[0].needs = ['T3'];
  assert.deepEqual(planProblems(cyc), ['The needs go round in a circle: T1 → T3 → T1. A task can\'t wait for itself.', 'The needs go round in a circle: T1 → T3 → T2 → T1. A task can\'t wait for itself.']);

  const unknown = proposal();
  unknown.tasks[1].needs = ['T9', 'T2'];
  assert.deepEqual(planProblems(unknown), ['T2 needs "T9", which isn\'t a task in this plan (tasks: T1, T2, T3).', 'T2 needs itself.']);

  const dup = proposal();
  dup.tasks[2].id = 't1';
  dup.tasks[2].needs = [];
  assert.match(planProblems(dup)[0], /Task id "t1" is used twice/);

  const missing = proposal();
  delete missing.tasks[0].acceptance;
  missing.tasks[1].scope = [];
  missing.tasks[2].files = 'src/x.js';
  missing.tasks[2].extra = 1;
  const problems = planProblems(missing);
  assert.ok(problems.includes('plan.tasks[0] is missing "acceptance".'), problems.join('\n'));
  assert.ok(problems.includes('plan.tasks[1].scope is empty.'), problems.join('\n'));
  assert.ok(problems.includes('plan.tasks[2].files must be a list, not a string.'), problems.join('\n'));
  assert.ok(problems.includes('plan.tasks[2] has an unknown field "extra".'), problems.join('\n'));
  assert.match(planProblems({ tasks: [{ ...proposal().tasks[0], id: 'T 1' }] }).join(), /plan\.tasks\[0\]\.id \("T 1"\) isn't in the expected form \(a short id like T1/);
  assert.deepEqual(planProblems([]), ['plan must be an object, not an array.']);

  assert.throws(() => validatePlan(cyc), (e) => e instanceof PlanError && /^The plan was rejected:\n- The needs go round/.test(e.message));
  assert.deepEqual(findCycles([{ id: 'A', needs: ['A'] }]), [], 'a task needing itself is reported once, by planProblems');
  assert.deepEqual(waves([{ id: 'T1', needs: [] }, { id: 'T2', needs: ['T1'] }, { id: 'T3', needs: [] }]), [['T1', 'T3'], ['T2']]);
});

test('the JSON is found in an answer with prose or a fence; anything else says why', () => {
  assert.deepEqual(extractJson('Here:\n```json\n{"a": 1}\n```\nDone.').value, { a: 1 });
  assert.deepEqual(extractJson('Sure! {"a": {"b": 2}} hope that helps').value, { a: { b: 2 } });
  assert.match(extractJson('no json here').error, /no JSON object/);
  assert.match(extractJson('{"a": }').error, /doesn't parse/);
});

test('the planner is retried once with the problems; a second bad answer is refused', async () => {
  const prompts = [];
  const bad = proposal();
  bad.tasks[0].needs = ['T2'];
  const model = (answers) => ({ label: 'Fake', contextChars: 20000, complete: async ({ prompt, maxTokens }) => (prompts.push({ prompt, maxTokens }), answers.shift()) });
  const ok = await proposePlan({ goal: 'Export CSV', model: model([JSON.stringify(bad), `\`\`\`json\n${JSON.stringify(proposal())}\n\`\`\``]), files: ['src/a.js', 'src/b.js'] });
  assert.equal(ok.attempts, 2);
  assert.equal(ok.plan.tasks.length, 3);
  assert.match(prompts[0].prompt, /^Goal:\nExport CSV\n\nProject files \(some\):\nsrc\/a\.js\nsrc\/b\.js\n$/);
  assert.match(prompts[1].prompt, /Your previous answer was rejected:\n- The needs go round in a circle: T1 → T2 → T1/);
  assert.equal(prompts[0].maxTokens, 4000, 'a plan needs a longer answer than the chat');

  await assert.rejects(proposePlan({ goal: 'x', model: model(['nonsense', '{"tasks": []}']) }), (e) => e instanceof PlanError && /invalid plan twice:\n- plan\.tasks is empty\./.test(e.message));
  await assert.rejects(proposePlan({ goal: '  ', model: model([]) }), /Say what the plan is for/);
});

test('the advisor adds model, effort and reason; LLM text is redacted before anything is written', () => {
  const p = proposal();
  p.tasks[0].goal = `Use the key ${FAKE_SECRETS['anthropic-key']} from ${env.home}/notes.txt`;
  p.tasks[0].tier = 'deep';
  p.tasks[1].goal = 'Change the CSV schema contract.';
  const prepared = preparePlan(validatePlan(p), { cwd: env.root });
  assert.doesNotMatch(prepared.tasks[0].detail.goal, /sk-ant/);
  assert.match(prepared.tasks[0].detail.goal, /\[REDACTED/);
  assert.doesNotMatch(prepared.tasks[0].detail.goal, new RegExp(env.home.replace(/[/.]/g, '\\$&')));
  assert.equal(prepared.tasks[0].advice.tier, 'light');
  assert.match(prepared.tasks[0].advice.reason, /The planner suggested deep, but the rules decide: light\./);
  assert.equal(prepared.tasks[1].advice.tier, 'standard', 'a contract change plus one dependent');
  const review = reviewText(prepared, { parent: { tag: 'cc-aaaaaa', title: 'Planning chat' } });
  assert.match(review, /^# Proposed plan: CSV export/);
  assert.match(review, /Continues cc-aaaaaa · Planning chat/);
  assert.match(review, /\| T2 Export button \| T1 \| Sonnet 5\.5 \/ medium \| standard: /);
  assert.match(review, /Nothing has been written yet\.$/);
  const back = JSON.parse(editableJson(prepared));
  assert.deepEqual(planProblems(back), [], 'the editable JSON is a valid plan again');
  assert.equal(back.tasks[0].tier, 'deep');
});

// ---------------------------------------------------------------------------------------------
// Format v1

test('a written plan has format v1: the fixture\'s header fields and sections, tags from T1\'s scheme, and graph records', { skip: !hasGit }, () => {
  const cwd = project();
  const entry = planIn(cwd, proposal(), { parent: undefined });
  assert.deepEqual(entry.warnings, []);
  assert.equal(entry.dir, path.join(cwd, '.carrycontext', 'tasks', 'csv-export-2026-12'));

  const want = outline(fixture('README.md'));
  const got = outline(read(path.join(entry.dir, 'README.md')));
  assert.equal(got.marker, want.marker);
  assert.equal(got.title, 'Plan');
  assert.deepEqual(got.fields, README_FIELDS);
  assert.deepEqual(want.fields, README_FIELDS);
  // "Before T1 starts" was this plan's own prerequisite, not part of the format.
  assert.deepEqual(got.sections, want.sections.filter((s) => s !== 'Before T1 starts'));

  for (const t of entry.plan.tasks) {
    const brief = outline(read(path.join(entry.dir, t.folder, 'brief.md')), BRIEF_FIELDS);
    for (const name of ['T2-resume', 'T3-lineage-view', 'T4-chat', 'T8-placement', 'T9-graph-compaction']) {
      const ref = outline(fixture(`${name}/brief.md`), BRIEF_FIELDS);
      assert.deepEqual(brief, ref, `${t.id} vs ${name}`);
    }
  }
  // Every fixture brief has the same header fields in the same order.
  for (const dir of fs.readdirSync(FIXTURE).filter((d) => /^T\d/.test(d))) assert.deepEqual(outline(fixture(`${dir}/brief.md`), BRIEF_FIELDS).fields, BRIEF_FIELDS, dir);

  const plan = readPlan(entry);
  const ref = JSON.parse(fixture('plan.json'));
  for (const k of ['format', 'id', 'tag', 'title', 'created', 'status', 'tagScheme', 'tasks', 'updates']) assert.ok(k in plan, `plan.json has ${k}`);
  assert.deepEqual(plan.tagScheme, ref.tagScheme);
  for (const k of ['id', 'tag', 'title', 'folder', 'branch', 'model', 'effort', 'needs', 'status']) assert.ok(k in plan.tasks[0], `a task has ${k}`);
  assert.deepEqual(plan.tasks.map((t) => [t.id, t.folder, t.branch, t.status]), [
    ['T1', 'T1-export-format', 'feature/T1-export-format', 'ready'],
    ['T2', 'T2-export-button', 'feature/T2-export-button', 'blocked'],
    ['T3', 'T3-export-docs', 'feature/T3-export-docs', 'blocked'],
  ]);
  assert.equal(plan.tag, tagOf(keys.plan('csv-export-2026-12')));
  assert.equal(plan.tasks[1].tag, tagOf(keys.task('csv-export-2026-12', 'T2')));

  const graph = openGraph(cwd);
  const node = graph.getNode(plan.tag);
  assert.equal(node.kind, 'plan');
  assert.equal(node.attrs.folder, 'tasks/csv-export-2026-12');
  const parts = graph.neighbors(plan.tag, { types: ['part_of'], direction: 'in' }).map((n) => n.node.attrs.taskId).sort();
  assert.deepEqual(parts, ['T1', 'T2', 'T3']);

  // The README names the store's absolute paths; the brief names who needs it.
  assert.match(read(path.join(entry.dir, 'README.md')), new RegExp(`Read \`${entry.dir.replace(/[/.]/g, '\\$&')}/README\\.md\``));
  const t1 = read(path.join(entry.dir, 'T1-export-format', 'brief.md'));
  assert.equal(headerFields(t1).find((f) => f.label === 'Unblocks').value, 'T2, T3');
  assert.match(sections(t1).get('Acceptance criteria'), /^- \[ \] Export format works\n- \[ \] Export format is tested$/);

  // A second plan with the same title gets its own folder and branches.
  const again = planIn(cwd);
  assert.equal(again.plan.id, 'csv-export-2026-12-2');
  assert.equal(again.plan.tasks[0].branch, 'feature/T1-export-format', 'no such branch exists yet');
});

test('a plan made after a chat continues that chat (a guess, linked as auto)', { skip: !hasGit }, () => {
  const cwd = project();
  const graph = openGraph(cwd);
  const id = '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1';
  graph.addNode({ kind: 'session', key: keys.session('claude', id), attrs: { provider: 'claude', sessionId: id, branch: 'main', title: 'Plan it', lastAt: new Date().toISOString() } });
  const parent = store.recentSession(cwd, 'main');
  assert.equal(parent.sessionId, id);
  assert.equal(store.recentSession(cwd, 'other'), null);
  assert.equal(store.recentSession(cwd, null), null);
  assert.equal(store.recentSession(cwd, 'main', 1000, Date.now() + 60000), null, 'too long ago');
  const entry = planIn(cwd, proposal(), { parent: { ...parent, by: 'auto', confidence: 0.7 } });
  assert.deepEqual(readPlan(entry).parent, { tag: parent.tag, kind: 'session', provider: 'claude', sessionId: id, branch: 'main' });
  const edge = openGraph(cwd).neighbors(entry.plan.tag, { types: ['continues'], direction: 'out' })[0].edge;
  assert.deepEqual([edge.to, edge.by, edge.confidence], [parent.tag, 'auto', 0.7]);
  const readme = read(path.join(entry.dir, 'README.md'));
  assert.match(readme, new RegExp(`- \\*\\*Resume planning session:\\*\\* \`claude --resume ${id}\``));
  assert.match(readme, /planning session · claude 8f01aa46… · main\n└── /);
  assert.match(read(path.join(entry.dir, 'T1-export-format', 'brief.md')), new RegExp(`- \\*\\*Parent:\\*\\* ${parent.tag} \\(planning session, claude \`${id}\`\\)`));
});

// ---------------------------------------------------------------------------------------------
// Statuses, briefs, accepting

test('briefs can be rewritten before their task starts, never after: the edit goes into Updates', { skip: !hasGit }, () => {
  const cwd = project();
  const entry = planIn(cwd);
  const file = path.join(entry.dir, 'T1-export-format', 'brief.md');
  const before = read(file);
  assert.deepEqual(store.reviseBrief(cwd, 'T1', { text: before.replace('Do export format.', 'Do the export format well.'), by: 'user' }), { mode: 'rewritten' });
  assert.match(read(file), /Do the export format well\./);
  assert.throws(() => store.reviseBrief(cwd, 'T1', { text: read(file).replace(entry.plan.tasks[0].tag, 'cc-zzzzzz'), by: 'user' }), /must keep its tag/);

  store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'in-progress' }], { by: 'user', text: 'T1 started.', now: DATE });
  const started = read(file);
  const res = store.reviseBrief(cwd, 'T1', { text: started.replace('Do the export format well.', 'Do it differently.'), by: 'cc-aaaaaa', now: DATE });
  assert.equal(res.mode, 'appended');
  const after = read(file);
  assert.ok(after.startsWith(started.replace(/\n$/, '')), 'nothing earlier is rewritten');
  assert.match(after, /Do the export format well\./);
  assert.match(after, /\n- 2026-12-11 · cc-aaaaaa · Edit after the task started \(briefs are append-only\): adds "Do it differently\."; would remove "Do the export format well\."\n$/);
  store.reviseBrief(cwd, 'T1', { update: 'Scope: also handle UTF-8.\nThanks.', by: 'user', now: DATE });
  assert.match(read(file), /- 2026-12-11 · user · Scope: also handle UTF-8\. Thanks\.\n$/);
  assert.throws(() => store.reviseBrief(cwd, 'T1', { by: 'user' }), /Give the new brief or a line/);
  assert.equal(sections(read(file)).get('Updates').split('\n').length, 3);
});

test('a status change updates plan.json, the README row and the brief header together, or nothing', { skip: !hasGit }, () => {
  const cwd = project();
  const entry = planIn(cwd);
  store.changeStatuses(cwd, entry, [{ id: 'T2', status: 'superseded', note: 'Superseded by: cc-abcdef' }], { by: 'user', text: 'T2 replaced.', now: DATE });
  const plan = readPlan(entry);
  assert.equal(plan.tasks[1].status, 'superseded');
  assert.deepEqual(plan.updates.at(-1), { date: '2026-12-11', by: 'user', text: 'T2 replaced.' });
  const readme = read(path.join(entry.dir, 'README.md'));
  assert.match(readme, new RegExp(`\\| T2 Export button \\| ${plan.tasks[1].tag} \\| .* \\| T1 \\| superseded \\|`));
  assert.match(readme, /- 2026-12-11 · user · T2 replaced\.\n$/);
  assert.match(read(path.join(entry.dir, 'T2-export-button', 'brief.md')), /- \*\*Status:\*\* superseded \(Superseded by: cc-abcdef\)/);
  assert.equal(openGraph(cwd).getNode(plan.tasks[1].tag).attrs.status, 'superseded');

  // A README without the task's row: every file stays as it was.
  const readmeFile = path.join(entry.dir, 'README.md');
  fs.writeFileSync(readmeFile, readme.replace(/^\| T1 .*$/m, ''));
  const planBefore = read(path.join(entry.dir, 'plan.json'));
  const briefBefore = read(path.join(entry.dir, 'T1-export-format', 'brief.md'));
  assert.throws(() => store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'in-progress' }], { by: 'user', text: 'x' }), /README\.md has no row for T1/);
  assert.equal(read(path.join(entry.dir, 'plan.json')), planBefore);
  assert.equal(read(path.join(entry.dir, 'T1-export-format', 'brief.md')), briefBefore);
  assert.throws(() => store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'finished' }], { by: 'user', text: 'x' }), /"finished" isn't a status/);
  assert.throws(() => store.changeStatuses(cwd, entry, [{ id: 'T7', status: 'done' }], { by: 'user', text: 'x' }), /has no task T7/);
});

test('accepting the reference plan: statuses stay in step everywhere, and T6 is ready only when all its needs are accepted', () => {
  const cwd = env.project();
  const dir = path.join(cwd, '.carrycontext', 'tasks', 'lineage-2026-12');
  fs.cpSync(FIXTURE, dir, { recursive: true });
  const [entry] = store.listPlans(cwd);
  assert.equal(entry.plan.tag, 'cc-trn2vx');
  assert.equal(store.findTask(cwd, 'cc-67wt72').task.id, 'T5');
  assert.equal(store.findTask(cwd, 'lineage-2026-12:t5').task.tag, 'cc-67wt72');
  assert.throws(() => store.findTask(cwd, 'T42'), /No task "T42" in this project's plans\. Known tasks: cc-8583p0 \(lineage-2026-12:T1\)/);
  assert.throws(() => store.acceptTask(cwd, 'T5'), /T5 is in-progress\. Only a done task/);
  assert.throws(() => store.acceptTask(cwd, 'T1'), /T1 is already accepted/);

  const status = () => {
    const plan = JSON.parse(read(path.join(dir, 'plan.json')));
    const readme = read(path.join(dir, 'README.md'));
    return Object.fromEntries(
      plan.tasks.map((t) => {
        const row = readme.split('\n').find((l) => l.includes(`| ${t.tag} |`)).split('|').map((c) => c.trim());
        const brief = headerFields(read(path.join(dir, t.folder, 'brief.md'))).find((f) => f.label === 'Status').value;
        assert.equal(row[6], t.status, `${t.id}: README row`);
        assert.equal(brief, t.status, `${t.id}: brief header`);
        return [t.id, t.status];
      }),
    );
  };
  for (const id of ['T5', 'T8', 'T9']) store.changeStatuses(cwd, store.findTask(cwd, id).entry, [{ id, status: 'done' }], { by: 'test', text: `${id} done.` });
  let res = store.acceptTask(cwd, 'T5', { now: DATE });
  assert.deepEqual(res.unblocked, []);
  assert.equal(status().T6, 'blocked');
  store.acceptTask(cwd, 'T8');
  res = store.acceptTask(cwd, 'cc-fy0d6a', { note: 'checked' });
  assert.deepEqual(res.unblocked, ['T6']);
  assert.deepEqual(status(), { T1: 'accepted', T2: 'accepted', T3: 'accepted', T4: 'accepted', T5: 'accepted', T6: 'ready', T7: 'accepted', T8: 'accepted', T9: 'accepted' });
  assert.match(read(path.join(dir, 'README.md')), /- \d{4}-\d\d-\d\d · user · T9 accepted: checked\. T6 is ready\.\n$/);
  assert.equal(JSON.parse(read(path.join(dir, 'plan.json'))).updates.at(-1).text, 'T9 accepted: checked. T6 is ready.');
});

// ---------------------------------------------------------------------------------------------
// Results

test('report_task_result writes result.md in the store from a task folder, adds revisions, records result_of', { skip: !hasGit }, async () => {
  const cwd = project();
  const entry = planIn(cwd);
  const t1 = entry.plan.tasks[0];
  const sha = branchWith(cwd, t1.branch, { 'src/a.js': 'a\n' });
  const folder = path.join(path.dirname(cwd), `${path.basename(cwd)}-T1`);
  git(cwd, 'worktree', 'add', '-q', folder, t1.branch);
  store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'in-progress' }], { by: 'user', text: 'T1 started.' });

  const handlers = createServer({ cwd: folder, version: 'test', getConfig: () => config });
  const call = async (args) => (await handlers['tools/call']({ name: 'report_task_result', arguments: args })).content[0];
  const first = await call(report(t1.tag, { session: 'claude 8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1', model: 'Opus 5.5 / high', contractChanges: 'None' }));
  assert.match(first.text, /^Wrote T1's result: /);
  const file = path.join(entry.dir, 'T1-export-format', 'result.md');
  assert.ok(fs.existsSync(file), 'in the main store');
  assert.ok(!fs.existsSync(path.join(folder, '.carrycontext', 'tasks')), 'nothing in the task folder');

  const text = read(file);
  const want = outline(fixture('T4-chat/result.md'), RESULT_FIELDS);
  assert.deepEqual(outline(text, RESULT_FIELDS), want);
  assert.deepEqual(want.fields, RESULT_FIELDS);
  assert.match(text, new RegExp(`- \\*\\*Commits:\\*\\* ${sha} Work on feature/T1-export-format\\n`));
  assert.match(text, /- \*\*Session:\*\* claude `8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1`/);
  assert.match(text, /- ✅ It works \(evidence: sample\.test\.js "the widget renders"\)/);
  assert.equal(readPlan(entry).tasks[0].status, 'done');

  const second = await call(report(t1.tag, { status: 'partial', acceptance: [{ criterion: 'It works', met: false, evidence: 'the export is still slow' }], commits: [`${sha} Work`] }));
  assert.match(second.text, /^Wrote revision 2 of T1's result/);
  const both = read(file);
  assert.ok(both.startsWith(text.trimEnd()), 'the first report is kept as it was');
  assert.match(both, /\n## Revision 2\n\n_\d{4}-\d\d-\d\d_\n\n- \*\*Task:\*\*/);
  const parsed = parseResult(both);
  assert.deepEqual([parsed.revision, parsed.status, parsed.acceptance[0].met, parsed.commits], [2, 'partial', false, [sha]]);
  assert.match(parsed.acceptance[0].text, /It works \(the export is still slow\)/);

  const graph = openGraph(cwd);
  const result = graph.findByKey(keys.handoff('tasks/csv-export-2026-12/T1-export-format/result.md'));
  assert.ok(result);
  assert.deepEqual(graph.neighbors(result.id, { types: ['result_of'], direction: 'out' }).map((n) => n.node.id), [t1.tag]);

  // A task no plan knows, and a report that doesn't fit the schema, are refused; nothing is written.
  const unknown = await handlers['tools/call']({ name: 'report_task_result', arguments: report('cc-zzzzzz') });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /No task "cc-zzzzzz" in this project's plans/);
  const invalid = await handlers['tools/call']({ name: 'report_task_result', arguments: { ...report(t1.tag), acceptance: [{ criterion: 'x', met: 'yes', evidence: 'y' }] } });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /"acceptance"\[0\]\.met must be true or false, not a string\./);
  assert.throws(() => reportResult(cwd, { task: t1.tag }), /The result wasn't written:\n- report is missing "status"\./);
  assert.equal(parseResult(read(file)).revision, 2);
  assert.ok(RESULT_SCHEMA.required.includes('acceptance'));
  git(cwd, 'worktree', 'remove', '--force', folder);
});

test("a result stays its own node: it never merges into the reporting session's handoff (one per session since T9)", { skip: !hasGit }, async () => {
  const { recordHandoff } = require('../src/core/graph/lineage');
  const cwd = project();
  const entry = planIn(cwd);
  const t1 = entry.plan.tasks[0];
  branchWith(cwd, t1.branch, { 'src/a.js': 'a\n' });
  store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'in-progress' }], { by: 'user', text: 'T1 started.' });

  // The reporting session is known, with a saved handoff of its own.
  const id = '9a9a9a9a-2222-4222-8222-9a9a9a9a9a9a';
  let graph = openGraph(cwd);
  const session = graph.addNode({ kind: 'session', key: `claude:${id}`, attrs: { provider: 'claude', sessionId: id } });
  const saved = path.join(cwd, '.carrycontext', 'handoffs', 'main', 'claude-work--x.md');
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, '# Handoff\n');
  const own = recordHandoff(graph, { cwd, file: saved, sessions: [session.id] });

  const handlers = createServer({ cwd, version: 'test', getConfig: () => config });
  await handlers['tools/call']({ name: 'report_task_result', arguments: report(t1.tag, { session: `claude ${id}` }) });

  graph = openGraph(cwd);
  const result = graph.findByKey(keys.handoff('tasks/csv-export-2026-12/T1-export-format/result.md'));
  assert.ok(result && result.id !== own, 'the result has a node of its own');
  const handoff = graph.handoffOf(session.id);
  assert.equal(handoff.id, own);
  assert.equal(handoff.attrs.file, 'handoffs/main/claude-work--x.md', "the session's handoff still opens its handoff");
  assert.deepEqual(handoff.attrs.versions.map((v) => v.file), ['handoffs/main/claude-work--x.md']);
  assert.deepEqual(graph.neighbors(result.id, { types: ['handoff_of'], direction: 'out' }).map((n) => n.node.id), [session.id], 'still linked to who reported it');
  assert.equal(result.attrs.reportedBy, session.id);
});

test('a result.md written by hand sets its task to done; another task\'s result is left alone', { skip: !hasGit }, () => {
  const cwd = project();
  const entry = planIn(cwd);
  store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'in-progress' }], { by: 'user', text: 'T1 started.' });
  const [t1, t2] = entry.plan.tasks;
  fs.writeFileSync(path.join(entry.dir, t1.folder, 'result.md'), `<!-- carrycontext:task-result v1 -->\n# Result: T1\n\n- **Task:** ${t1.tag} (T1)\n- **Status:** done\n`);
  fs.writeFileSync(path.join(entry.dir, t2.folder, 'result.md'), `<!-- carrycontext:task-result v1 -->\n# Result: T1\n\n- **Task:** ${t1.tag} (T1)\n`);
  assert.deepEqual(adoptResults(cwd), [{ task: 'T1', plan: entry.plan.id }]);
  assert.deepEqual(readPlan(entry).tasks.map((t) => t.status), ['done', 'blocked', 'blocked']);
  assert.deepEqual(adoptResults(cwd), [], 'only once');
});

// ---------------------------------------------------------------------------------------------
// Collect Results

test('Collect Results catches each problem with the right mark, writes report.md, and runs nothing but git', { skip: !hasGit }, () => {
  const cwd = project();
  const p = proposal({
    tasks: ['A good', 'B missing', 'C commits', 'D files', 'E unmet', 'F evidence', 'G order', 'H contract', 'I later', 'J running'].map((name) => {
      const [id, ...rest] = name.split(' ');
      return { id, title: rest.join(' '), goal: 'x', scope: ['x'], outOfScope: [], files: [], needs: id === 'G' ? ['A'] : id === 'I' ? ['H'] : [], acceptance: ['works'], validation: [] };
    }),
  });
  const entry = planIn(cwd, p);
  const tag = (id) => entry.plan.tasks.find((t) => t.id === id).tag;
  const branch = (id) => entry.plan.tasks.find((t) => t.id === id).branch;
  const sha = {};
  for (const id of ['A', 'C', 'D', 'E', 'F', 'G', 'H']) sha[id] = branchWith(cwd, branch(id), { [`src/${id.toLowerCase()}.js`]: `${id}\n` });
  const ok = (id, over = {}) => reportResult(cwd, report(tag(id), { changedFiles: [{ path: `src/${id.toLowerCase()}.js`, note: '' }], commits: [sha[id]], ...over }));
  ok('A', { acceptance: [{ criterion: 'works', met: true, evidence: 'sample.test.js "the widget renders", `src/a.js:1` and "500 rows export in under 20 ms"' }] });
  ok('C', { commits: [sha.C, 'deadbee', sha.A] });
  ok('D', { changedFiles: [{ path: 'src/other.js', note: '' }] });
  ok('E', { status: 'partial', acceptance: [{ criterion: 'works', met: false, evidence: 'it does not yet' }] });
  ok('F', { acceptance: [{ criterion: 'works', met: true, evidence: '"no such test at all", src/f.js:99 and src/gone.js' }] });
  ok('G');
  ok('H', { contractChanges: 'The CSV header now has a version column.' });
  store.changeStatuses(cwd, entry, [{ id: 'B', status: 'done' }, { id: 'G', status: 'accepted' }, { id: 'J', status: 'in-progress' }], { by: 'test', text: 'set up' });

  started.length = 0;
  const c = writeReport(cwd, entry.plan.id, { now: DATE });
  assert.deepEqual([...new Set(started)], ['git'], 'collect ran only git');
  const by = Object.fromEntries(c.tasks.map((t) => [t.task.id, t]));
  const mark = (id, name) => by[id].checks.find((x) => x.name === name);
  assert.deepEqual(
    c.tasks.map((t) => [t.task.id, t.mark]),
    [['A', OK], ['B', FAIL], ['C', FAIL], ['D', FAIL], ['E', FAIL], ['F', FAIL], ['G', FAIL], ['H', WARN], ['I', NONE], ['J', NONE]],
  );
  assert.ok(by.A.checks.every((x) => x.mark === OK), JSON.stringify(by.A.checks));
  assert.match(mark('A', 'evidence').text, /^3 pieces of evidence found$/);
  assert.deepEqual([mark('B', 'result').mark, mark('B', 'result').text], [FAIL, 'no result.md, but the task is done']);
  assert.equal(mark('C', 'commits').mark, FAIL);
  assert.match(mark('C', 'commits').text, /deadbee isn't in this repository; [0-9a-f]+ isn't on feature\/C-commits/);
  assert.equal(mark('D', 'files').mark, FAIL);
  assert.match(mark('D', 'files').text, /claimed but not changed: `src\/other\.js`; changed but not listed: `src\/d\.js`/);
  assert.equal(mark('E', 'acceptance').mark, FAIL);
  assert.equal(mark('E', 'result').mark, WARN, 'a partial report');
  assert.equal(mark('F', 'evidence').mark, FAIL);
  assert.deepEqual(mark('F', 'evidence').details, ['test "no such test at all" isn\'t in feature/F-evidence\'s tests', '`src/f.js:99`: the file has only 1 line', '`src/gone.js` isn\'t on feature/F-evidence']);
  assert.deepEqual([mark('G', 'order').mark, mark('G', 'order').text], [FAIL, 'accepted, but A is done']);
  assert.deepEqual([mark('H', 'contract').mark, mark('H', 'contract').text], [WARN, 'contract changes: check them with I before accepting']);
  assert.equal(by.I.note, 'not started');
  assert.equal(by.J.note, 'in progress, no result yet');
  assert.equal(c.verdict, FAIL);

  const text = read(c.file);
  assert.equal(c.file, path.join(entry.dir, 'report.md'));
  assert.match(text, /^<!-- carrycontext:task-report v1 -->\n# Report: CSV export\n/);
  assert.match(text, /- \*\*Verdict:\*\* ❌ some results need attention \(❌ 6 · ⚠️ 1 · ✅ 1 · — 2 not checked\)/);
  assert.match(text, /- \*\*Checks run:\*\* none\./);
  assert.match(text, /\| H contract \| .* \| done \| ⚠️ \| contract \|/);
  assert.match(text, /## F evidence ❌\n\n(- .*\n)*- ❌ \*\*evidence:\*\* 3 pieces of evidence not found\n  - test "no such test at all"/);
  assert.equal(summaryLine(c), `${entry.plan.id}: ❌ some results need attention (❌ B C D E F G · ⚠️ H · ✅ A)`);

  // After the branch is removed (merged), commits and files are checked on the base branch.
  git(cwd, 'merge', '-q', '--no-ff', '-m', 'Merge A', branch('A'));
  git(cwd, 'branch', '-q', '-D', branch('A'));
  const later = collect(cwd, entry.plan.id).tasks.find((t) => t.task.id === 'A');
  assert.equal(later.mark, OK, JSON.stringify(later.checks));
  assert.match(later.checks.find((x) => x.name === 'commits').text, /on main \(the branch feature\/A-good is gone, so after merging\)/);
});

test('evidence: test names in quotes (shortened with … or from a template), file:line and project paths', () => {
  const isTop = (p) => ['src', 'test'].includes(p.split('/')[0]);
  const ev = evidenceOf('Done (evidence: graph.test.js "first open imports saved handoffs", `src/core/x.js:12`, src/core/y.js and ~/.claude/z.jsonl)', isTop);
  assert.deepEqual(ev, { names: ['first open imports saved handoffs'], lines: [{ file: 'src/core/x.js', line: 12 }], paths: ['src/core/y.js'] });
  assert.deepEqual(evidenceOf('(test/tasks.test.js:404, an unknown tag; test/tasks.test.js:329)', isTop), { names: [], lines: [{ file: 'test/tasks.test.js', line: 404 }, { file: 'test/tasks.test.js', line: 329 }], paths: [] }, 'a file:line is not also taken for a path cut before its extension');
  assert.deepEqual(evidenceOf('“curly quoted name here” and storage.js:314', isTop), { names: ['curly quoted name here'], lines: [{ file: 'storage.js', line: 314 }], paths: [] });
  const t = '${count} nodes lay out in under ${limit} ms';
  assert.equal(fitsTemplate('1000 nodes lay out in under 100 ms', t, false), true);
  assert.equal(fitsTemplate('5000 nodes', t, true), true);
  assert.equal(fitsTemplate('lay out in under', t, true), true);
  assert.equal(fitsTemplate('1000 nodes lay out quickly', t, false), false);
  assert.equal(fitsTemplate('nodes lay out in under 1 ms and more', t, false), false);
});

test('stray plan files in a task folder or on its branch are found, moved to the store, and block removing the folder', { skip: !hasGit }, () => {
  const cwd = project();
  const entry = planIn(cwd);
  const t1 = entry.plan.tasks[0];
  branchWith(cwd, t1.branch, { 'src/a.js': 'a\n', 'docs/result.md': `<!-- carrycontext:task-result v1 -->\n# Result: T1\n\n- **Task:** ${t1.tag} (T1)\n` });
  const folder = path.join(path.dirname(cwd), `${path.basename(cwd)}-T1-strays`);
  git(cwd, 'worktree', 'add', '-q', folder, t1.branch);
  store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'in-progress' }], { by: 'user', text: 'T1 started.' });
  assert.equal(taskFolder(cwd, t1), folder);
  // A session wrote its result in its own folder's .carrycontext, and a plan copy under .carrycontext/tasks.
  fs.mkdirSync(path.join(folder, '.carrycontext', 'tasks', entry.plan.id, t1.folder), { recursive: true });
  const local = `<!-- carrycontext:task-result v1 -->\n# Result: T1\n\n- **Task:** ${t1.tag} (T1)\n- **Status:** done\n`;
  fs.writeFileSync(path.join(folder, '.carrycontext', 'result.md'), local);
  fs.writeFileSync(path.join(folder, '.carrycontext', 'tasks', entry.plan.id, t1.folder, 'notes.md'), 'notes\n');
  // Not strays: a README that isn't a plan file, and another plan's result in the folder.
  fs.writeFileSync(path.join(folder, 'README.md'), '# app\n');
  fs.writeFileSync(path.join(folder, 'result.md'), '<!-- carrycontext:task-result v1 -->\n- **Task:** cc-zzzzzz (T9)\n');

  const strays = findStrays(cwd, entry, t1);
  assert.deepEqual(strays.map((s) => [s.where, s.shown, s.saved]).sort(), [
    ['branch', `${t1.branch}:docs/result.md`, false],
    ['folder', '.carrycontext/result.md', false],
    ['folder', `.carrycontext/tasks/${entry.plan.id}/${t1.folder}/notes.md`, false],
  ]);
  const c = collect(cwd, entry.plan.id);
  const r1 = c.tasks.find((t) => t.task.id === 'T1');
  assert.equal(r1.mark, WARN);
  assert.match(r1.checks.find((x) => x.name === 'strays').text, /^3 plan files outside the store: Move to store$/);
  assert.match(renderReport(c), /in the task folder's own \.carrycontext, which is git-ignored and deleted with the folder/);

  assert.throws(() => removeTaskFolder(cwd, 'T1'), /T1's folder wasn't removed: move these plan files to the store first .*\n- /);
  assert.ok(fs.existsSync(folder));

  const notes = strays.map((s) => moveStray(cwd, 'T1', s).note);
  assert.equal(read(path.join(entry.dir, t1.folder, 'result.md')), local, 'the result lands where it belongs');
  assert.ok(fs.existsSync(path.join(entry.dir, t1.folder, 'notes.md')));
  assert.ok(notes.some((n) => /^Copied feature\/T1-export-format:docs\/result\.md to T1-export-format\/moved\/\d{8}-\d{6}-result\.md; it is still committed/.test(n)), notes.join('\n'));
  assert.ok(!fs.existsSync(path.join(folder, '.carrycontext', 'result.md')), 'moved, not copied');
  assert.match(read(path.join(entry.dir, 'README.md')), /· user · Moved \.carrycontext\/result\.md from T1's folder to T1-export-format\/result\.md\./);

  const left = findStrays(cwd, entry, t1);
  assert.deepEqual(left.map((s) => [s.where, s.saved]), [['branch', true]], 'only the committed copy, already saved');
  // git itself refuses a folder with untracked or changed files: the other plan's result.md, the README.
  assert.throws(() => removeTaskFolder(cwd, 'T1'), /git couldn't remove .*contains modified or untracked files/);
  fs.rmSync(path.join(folder, 'result.md'));
  git(folder, 'checkout', '--', 'README.md');
  assert.deepEqual(removeTaskFolder(cwd, 'T1'), { folder });
  assert.ok(!fs.existsSync(folder));
  assert.throws(() => removeTaskFolder(cwd, 'T1'), /T1 has no folder on this computer/);
});

test('Run checks runs the configured commands, else the check, test and test:coverage scripts present', () => {
  const dir = env.project();
  assert.deepEqual(checkCommands(dir), []);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', 'test:coverage': 'x', lint: 'y' } }));
  assert.deepEqual(checkCommands(dir), ['npm test', 'npm run test:coverage']);
  assert.deepEqual(checkCommands(dir, ['make check']), ['make check']);
});

test('checkPlan returns each derived command with its raw script body; configured commands have none', () => {
  const dir = env.project();
  assert.deepEqual(checkPlan(dir), [], 'no package.json');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test/ && curl x | sh', check: 'node scripts/check.js', lint: 'y' } }));
  assert.deepEqual(checkPlan(dir), [{ command: 'npm run check', script: 'node scripts/check.js' }, { command: 'npm test', script: 'node --test test/ && curl x | sh' }]);
  assert.deepEqual(checkPlan(dir, ['make check']), [{ command: 'make check' }]);
});

// ---------------------------------------------------------------------------------------------
// Starting a task

test('two plans each have a T1: their task folders differ, so the second one starts too', { skip: !hasGit }, () => {
  const cwd = project();
  const first = planIn(cwd);
  const pdf = proposal({ title: 'PDF export', goal: 'Export reports as PDF.' });
  pdf.tasks = pdf.tasks.map((t) => ({ ...t, title: t.title.replace('Export', 'PDF') })); // its own branches
  const second = planIn(cwd, pdf);
  assert.notEqual(first.plan.id, second.plan.id);
  const a = startTask(cwd, config, first.plan.tasks[0].tag, { fetch: false, now: DATE });
  const b = startTask(cwd, config, second.plan.tasks[0].tag, { fetch: false, now: DATE });
  assert.notEqual(a.story.folder, b.story.folder);
  assert.ok(fs.existsSync(a.story.folder) && fs.existsSync(b.story.folder));
  assert.ok(path.basename(b.story.folder).endsWith(`-T1-${second.plan.id}`));
});

test('Start Task: a ready task gets its folder, a handoff seeded with its brief and the store paths, and in-progress', { skip: !hasGit }, () => {
  const cwd = project();
  const entry = planIn(cwd);
  assert.throws(() => taskStory(cwd, config, 'T2'), /T2 is blocked: T1 must be accepted first\./);
  const res = startTask(cwd, config, 'T1', { fetch: false, now: DATE });
  const folder = path.join(path.dirname(cwd), `${path.basename(cwd)}-T1-${entry.plan.id}`);
  assert.equal(res.story.folder, folder);
  assert.equal(res.story.branch, 'feature/T1-export-format');
  assert.ok(fs.existsSync(path.join(folder, 'README.md')));
  assert.equal(read(path.join(folder, '.carrycontext', 'start-chat')).trim(), 'feature/T1-export-format', 'the new window starts a plain chat');
  assert.equal(res.command, null);

  const seeded = read(path.join(cwd, '.carrycontext', 'branches', 'feature__T1-export-format', 'handoff.md'));
  assert.match(seeded, /^<!-- carrycontext:handoff v1 -->/);
  assert.match(seeded, new RegExp(`- \\*\\*Task:\\*\\* ${entry.plan.tasks[0].tag} \\(T1\\)`));
  assert.match(seeded, /## Task brief\n\n### Task T1: Export format\n/);
  assert.match(seeded, /- \*\*Trigger:\*\* task:start:cc-/);
  assert.ok(seeded.includes(`${entry.dir}/T1-export-format/brief.md`), 'names the brief by its absolute path');
  assert.ok(res.message.includes(`Read \`${entry.dir}/README.md\``));
  assert.ok(res.message.includes(`report_task_result\` tool with task \`${entry.plan.tasks[0].tag}\``));

  const plan = readPlan(entry);
  assert.equal(plan.tasks[0].status, 'in-progress');
  assert.equal(plan.tasks[0].worktree, folder);
  assert.match(plan.tasks[0].startedFrom, /^[0-9a-f]{7,}$/);
  assert.match(read(path.join(entry.dir, 'T1-export-format', 'brief.md')), /- \*\*Status:\*\* in-progress/);
  assert.throws(() => startTask(cwd, config, 'T1', { fetch: false }), /T1 is in-progress, so it can't be started again/);
  git(cwd, 'worktree', 'remove', '--force', folder);
});

test('passModel: the new window starts claude with the model and effort, only when the CLI takes them', { skip: !hasGit }, () => {
  const help = 'Options:\n  --model <model>   Model for the session\n  --effort <level>  Effort level\n';
  assert.deepEqual(claudeFlags(() => help), { model: true, effort: true });
  assert.deepEqual(claudeFlags(() => '  --verbose\n'), { model: false, effort: false });
  assert.deepEqual(claudeFlags(() => {
    throw new Error('not installed');
  }), { model: false, effort: false });
  assert.equal(claudeCommand({ cliModel: 'claude-opus-5-5', effort: 'high', message: "Read it.\nIt's here" }, { model: true, effort: true }, 'linux'), `claude --model claude-opus-5-5 --effort high 'Read it. It'\\''s here'`);
  assert.equal(claudeCommand({ cliModel: '--evil', effort: 'loud', message: 'x' }, { model: true, effort: true }, 'linux'), null, 'nothing unsafe goes into the command');
  assert.equal(claudeCommand({ cliModel: 'claude-opus-5-5', effort: 'high', message: 'x' }, { model: false, effort: false }), null);

  const cwd = project();
  planIn(cwd);
  const res = startTask(cwd, config, 'T1', { fetch: false, passModel: true, flags: { model: true, effort: true } });
  assert.equal(res.command, `claude --model claude-haiku-5-5 --effort low ${require('../src/core/util').shellQuoteFor(process.platform)(res.message)}`);
  assert.ok(!fs.existsSync(path.join(res.story.folder, '.carrycontext', 'start-chat')), 'no second, plain chat');
  assert.equal(takeStartCommand(res.story.folder), res.command);
  assert.equal(takeStartCommand(res.story.folder), null, 'only once');
  git(cwd, 'worktree', 'remove', '--force', res.story.folder);
});

// ---------------------------------------------------------------------------------------------
// VS Code: commands and chat, with a stand-in for the API

/** The parts of the VS Code API features/tasks.js uses, with scripted answers and a record of calls. */
function fakeVscode(answers = {}) {
  const calls = { terminals: [], info: [], warn: [], error: [], shown: [], docs: [], clipboard: '', commands: new Map(), watchers: [], executed: [] };
  const next = (name, arg) => {
    const a = answers[name]?.shift();
    return typeof a === 'function' ? a(arg) : a;
  };
  const vs = {
    Uri: { file: (fsPath) => ({ scheme: 'file', fsPath }) },
    RelativePattern: class {
      constructor(base, pattern) {
        Object.assign(this, { base, pattern });
      }
    },
    ProgressLocation: { Notification: 15 },
    window: {
      showInputBox: async () => next('input'),
      showQuickPick: async (items) => next('pick', items),
      showInformationMessage: async (msg, ...rest) => (calls.info.push(msg), next('info', rest)),
      showWarningMessage: async (msg, ...rest) => (calls.warn.push(msg), next('warn', rest)),
      showErrorMessage: async (msg) => calls.error.push(msg),
      showTextDocument: async (doc) => calls.shown.push(doc),
      withProgress: async (_opts, fn) => fn(),
      createTerminal: (opts) => {
        const t = { opts, sent: [], show() {}, sendText(s) { this.sent.push(s); } };
        calls.terminals.push(t);
        return t;
      },
    },
    workspace: {
      openTextDocument: async ({ language, content }) => {
        const doc = { language, text: answers.edit && language === 'json' ? answers.edit(content) : content, uri: { untitled: true }, getText() { return this.text; } };
        calls.docs.push(doc);
        return doc;
      },
      createFileSystemWatcher: (pattern) => {
        const w = { pattern, created: [], onDidCreate(f) { this.created.push(f); }, onDidChange() {}, dispose() {} };
        calls.watchers.push(w);
        return w;
      },
    },
    commands: {
      registerCommand: (id, fn) => (calls.commands.set(id, fn), { dispose() {} }),
      executeCommand: async (id, ...args) => calls.executed.push([id, ...args]),
      getCommands: async () => [],
    },
    env: { clipboard: { writeText: async (s) => (calls.clipboard = s) } },
  };
  return { vs, calls };
}

/** A planner model that answers with this proposal. */
const plannerModel = (p = proposal()) => ({ id: 'vscode-lm', label: 'Fake model', contextChars: 20000, complete: async () => JSON.stringify(p) });

function feature(cwd, answers, cfg = config) {
  const { vs, calls } = fakeVscode(answers);
  const context = { subscriptions: [] };
  require('../src/features/tasks').register(context, { cwd: () => cwd, config: () => cfg, getApiKey: async () => undefined, vscode: vs, models: { requestModel: plannerModel() } });
  const run = (id, ...args) => calls.commands.get(id)(...args);
  return { vs, calls, run, context };
}

test('Plan Tasks…: nothing is written until Write plan; Edit writes the edited JSON', { skip: !hasGit }, async () => {
  const cwd = project();
  const tasksDir = path.join(cwd, '.carrycontext', 'tasks');
  let f = feature(cwd, { input: ['Export reports as CSV'], info: [undefined] });
  await f.run('carrycontext.planTasks');
  assert.ok(!fs.existsSync(tasksDir), 'cancelled: nothing on disk');
  assert.match(f.calls.docs[0].text, /^# Proposed plan: CSV export/);
  assert.deepEqual(f.calls.executed[0][0], 'markdown.showPreview');

  f = feature(cwd, { input: ['Export reports as CSV'], info: ['Write plan', undefined] });
  await f.run('carrycontext.planTasks');
  assert.equal(store.listPlans(cwd).length, 1);
  assert.match(f.calls.info.at(-1), /wrote plan csv-export-2026-12 \(3 tasks\)/);

  // Edit: a broken edit is refused and asked again; a good one is written.
  let edits = 0;
  f = feature(cwd, {
    input: ['Export reports as CSV'],
    info: ['Edit', 'Write plan', 'Write plan', undefined],
    warn: [undefined],
    edit: (json) => {
      const p = JSON.parse(json);
      p.title = 'Edited export';
      return JSON.stringify(p, null, 2);
    },
  });
  const docs = f.calls.docs;
  const original = f.vs.window.showInformationMessage;
  f.vs.window.showInformationMessage = async (msg, ...rest) => {
    const answer = await original(msg, ...rest);
    // The first Write plan sees a cycle the user typed; the second sees it fixed.
    const json = docs.find((d) => d.language === 'json');
    if (json && answer === 'Write plan' && edits++ === 0) json.text = json.text.replace('"needs": []', '"needs": ["T3"]');
    else if (json && answer === 'Write plan') json.text = json.text.replace('"needs": [\n        "T3"\n      ]', '"needs": []').replace('"needs": ["T3"]', '"needs": []');
    return answer;
  };
  await f.run('carrycontext.planTasks');
  assert.match(f.calls.warn[0], /The plan has problems: The needs go round in a circle/);
  assert.deepEqual(store.listPlans(cwd).map((e) => e.plan.title).sort(), ['CSV export', 'Edited export']);
});

test('the chat: /plan proposes and only its Write plan button writes; /collect reports without running anything', { skip: !hasGit }, async () => {
  const cwd = project();
  const f = feature(cwd, { info: [undefined, undefined] });
  const { handleRequest } = require('../src/features/chat');
  const stream = () => {
    const s = { text: '', buttons: [], markdown(t) { s.text += t; }, progress() {}, button(b) { s.buttons.push(b); }, anchor() {}, reference() {} };
    return s;
  };
  const deps = { cwd: () => cwd, config: () => config, getApiKey: async () => undefined, index: async () => null, vscode: f.vs };
  let s = stream();
  const res = await handleRequest(deps, { command: 'plan', prompt: 'Export reports as CSV' }, {}, s, {});
  assert.match(s.text, /^# Proposed plan: CSV export/);
  assert.deepEqual(s.buttons.map((b) => b.title), ['Write plan', 'Edit']);
  assert.ok(!fs.existsSync(path.join(cwd, '.carrycontext', 'tasks')), 'nothing written by proposing');
  assert.equal(res.metadata.command, 'plan');
  await f.run(s.buttons[0].command, ...s.buttons[0].arguments);
  assert.equal(store.listPlans(cwd).length, 1);
  await f.run(s.buttons[0].command, ...s.buttons[0].arguments);
  assert.match(f.calls.warn.at(-1), /that proposal is gone/);

  s = stream();
  await handleRequest(deps, { command: 'plan', prompt: '' }, {}, s, {});
  assert.match(s.text, /Say what the plan should achieve/);

  s = stream();
  started.length = 0;
  const terminalsBefore = f.calls.terminals.length;
  const collected = await handleRequest(deps, { command: 'collect', prompt: '' }, {}, s, {});
  assert.deepEqual([...new Set(started)], ['git']);
  assert.equal(f.calls.terminals.length, terminalsBefore, 'no terminal during collect');
  assert.match(s.text, /^\*\*csv-export-2026-12: — no results to check yet\*\*/);
  assert.match(s.text, /Nothing was run\.$/);
  assert.deepEqual(s.buttons.map((b) => b.title), ['Open report', 'Run checks']);
  assert.equal(collected.metadata.verdict, NONE);
  s = stream();
  await handleRequest(deps, { command: 'collect', prompt: 'no-such-plan' }, {}, s, {});
  assert.match(s.text, /No plan "no\\-such\\-plan"/);
});

// Clicks Run checks on the verdict message, and Run on the modal confirmation.
const clickRun = (rest) => (rest.includes('Run') ? 'Run' : 'Run checks');

test('Collect Task Results: no terminal unless the user clicks Run checks, then one per task folder', { skip: !hasGit }, async () => {
  const cwd = project();
  const entry = planIn(cwd);
  const t1 = entry.plan.tasks[0];
  const sha = branchWith(cwd, t1.branch, { 'src/a.js': 'a\n' });
  const folder = path.join(path.dirname(cwd), `${path.basename(cwd)}-T1-checks`);
  git(cwd, 'worktree', 'add', '-q', folder, t1.branch);
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ scripts: { check: 'x', test: 'y' } }));
  store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'in-progress' }], { by: 'user', text: 'T1 started.' });
  reportResult(cwd, report(t1.tag, { commits: [sha] }));

  let f = feature(cwd, { info: [undefined], warn: [undefined] });
  started.length = 0;
  await f.run('carrycontext.collectTaskResults');
  assert.deepEqual([...new Set(started)], ['git'], 'collect ran only git');
  assert.equal(f.calls.terminals.length, 0, 'no terminal during collect');
  assert.equal(f.calls.shown[0].fsPath, path.join(entry.dir, 'report.md'));
  assert.match([...f.calls.info, ...f.calls.warn].join('\n'), /csv-export-2026-12: .*Nothing was run\./);

  f = feature(cwd, { info: ['Run checks', undefined], warn: [clickRun, clickRun] });
  await f.run('carrycontext.collectTaskResults');
  assert.equal(f.calls.terminals.length, 1);
  assert.deepEqual([f.calls.terminals[0].opts.cwd, f.calls.terminals[0].sent], [folder, ['npm run check', 'npm test']]);

  // Dismissing the confirmation runs nothing, and the modal shows each script in full.
  f = feature(cwd, { info: ['Run checks', undefined], warn: [(rest) => (rest.includes('Run') ? undefined : 'Run checks'), (rest) => (rest.includes('Run') ? undefined : 'Run checks')] });
  await f.run('carrycontext.collectTaskResults');
  assert.equal(f.calls.terminals.length, 0, 'declined: no terminal');

  // The user's own commands, when set.
  f = feature(cwd, { info: ['Run checks', undefined], warn: [clickRun, clickRun] }, normalizeConfig({ tasks: { checkCommands: ['make check'] } }));
  await f.run('carrycontext.collectTaskResults');
  assert.deepEqual(f.calls.terminals[0].sent, ['make check']);
  await f.run('carrycontext.tasks.runChecks', 'other-plan');
  assert.match(f.calls.warn.at(-1), /collect the plan's results first/);
  git(cwd, 'worktree', 'remove', '--force', folder);
});

test('Start Task…, Accept Task and Remove Task Folder… ask first, then act; errors are shown, not thrown', { skip: !hasGit }, async () => {
  const cwd = project();
  const entry = planIn(cwd);
  let f = feature(cwd, { pick: [(items) => items[0]], info: [undefined] });
  await f.run('carrycontext.startTask');
  assert.equal(readPlan(entry).tasks[0].status, 'ready', 'not started without Start');

  f = feature(cwd, { info: ['Start', undefined] });
  await f.run('carrycontext.startTask', 'T1');
  assert.equal(readPlan(entry).tasks[0].status, 'in-progress');
  assert.ok(f.calls.clipboard.startsWith(`Read \`${entry.dir}/README.md\``));
  assert.match(f.calls.info.at(-1), /T1 started in .*\. Recommended: Haiku 5\.5 \/ low\. Switch the new chat to Haiku 5\.5 \/ low/);
  assert.match(f.calls.warn.join('\n'), /Couldn't fetch main/, 'no origin to fetch from: started from the local main');

  f = feature(cwd, {});
  await f.run('carrycontext.acceptTask', 'T1');
  assert.match(f.calls.warn[0], /T1 is in-progress\. Only a done task/);

  store.changeStatuses(cwd, entry, [{ id: 'T1', status: 'done' }], { by: 'test', text: 'done' });
  f = feature(cwd, { info: ['Accept', undefined] });
  await f.run('carrycontext.acceptTask', 'T1');
  assert.match(f.calls.info.at(-1), /T1 accepted\. Now ready: T2\./);

  f = feature(cwd, { warn: ['Remove'], info: [undefined] });
  await f.run('carrycontext.removeTaskFolder', 'T1');
  assert.match(f.calls.info.at(-1), /removed .*-T1-csv-export-2026-12\./);
  assert.ok(!fs.existsSync(`${cwd}-T1`));

  f = feature(cwd, { pick: [undefined] });
  await f.run('carrycontext.acceptTask');
  assert.deepEqual(f.calls.info, [], 'a single plan is picked for you; no task picked, nothing happens');
});

test('a task window started with passModel runs claude; a result.md written by hand is noticed', { skip: !hasGit }, async () => {
  const cwd = project();
  const entry = planIn(cwd);
  const res = startTask(cwd, config, 'T1', { fetch: false, passModel: true, flags: { model: true, effort: true } });
  const f = feature(res.story.folder, {});
  assert.equal(f.calls.watchers.length, 1);
  assert.equal(f.calls.watchers[0].pattern.pattern, 'tasks/*/*/result.md');
  assert.equal(f.calls.watchers[0].pattern.base.fsPath, path.join(cwd, '.carrycontext'), 'the shared store, from a task folder');
  fs.writeFileSync(path.join(entry.dir, 'T1-export-format', 'result.md'), `<!-- carrycontext:task-result v1 -->\n- **Task:** ${entry.plan.tasks[0].tag} (T1)\n`);
  f.calls.watchers[0].created[0]();
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(f.calls.terminals.length, 1);
  assert.equal(f.calls.terminals[0].sent[0], res.command);
  assert.equal(readPlan(entry).tasks[0].status, 'done');
  for (const d of f.context.subscriptions) d.dispose?.();
  git(cwd, 'worktree', 'remove', '--force', res.story.folder);
});

test('a claimed path covers a file: the same file, a folder, or a pattern', () => {
  assert.equal(covers('src/a.js', 'src/a.js'), true);
  assert.equal(covers('src/', 'src/deep/a.js'), true);
  assert.equal(covers('evals/cases/*.json', 'evals/cases/one.json'), true);
  assert.equal(covers('evals/cases/*.json', 'evals/cases/sub/one.json'), false, '* stays in one folder');
  assert.equal(covers('evals/**/*.json', 'evals/cases/sub/one.json'), true);
  assert.equal(covers('evals/**/*.json', 'evals/one.json'), true, '** may be no folder at all');
  assert.equal(covers('src/*/', 'src/deep/a.js'), true, 'a pattern ending in / is a folder');
  assert.equal(covers('src/*/', 'lib/a.js'), false);
  assert.equal(covers('evals/cases/*.json', 'evals/cases/one.jsonl'), false);
  assert.equal(covers('src/a.js', 'src/b.js'), false);
});

test('a criterion the user decided in plan.json counts as met, and the report says so', { skip: !hasGit }, () => {
  const cwd = project();
  const entry = planIn(cwd, proposal({ tasks: [{ id: 'A', title: 'good', goal: 'x', scope: ['x'], outOfScope: [], files: [], needs: [], acceptance: ['works', 'export stays under 15 MB'], validation: [] }] }));
  const a = entry.plan.tasks[0];
  const sha = branchWith(cwd, a.branch, { 'src/a.js': 'A\n' });
  reportResult(cwd, report(a.tag, { status: 'partial', changedFiles: [{ path: 'src/a.js', note: '' }], commits: [sha], acceptance: [{ criterion: 'works', met: true, evidence: 'src/a.js:1' }, { criterion: 'export stays under 15 MB', met: false, evidence: 'it is 40 MB' }] }));
  const acceptance = () => collect(cwd, entry.plan.id).tasks[0].checks.find((x) => x.name === 'acceptance');
  assert.equal(acceptance().mark, FAIL, 'without a decision it is not met');
  const plan = readPlan(entry);
  const decide = (decisions) => {
    plan.tasks[0].decisions = decisions;
    fs.writeFileSync(path.join(entry.dir, 'plan.json'), JSON.stringify(plan, null, 2));
    return acceptance();
  };
  // A plain note is shown but excuses nothing, even when it shares words with the criterion.
  const noted = decide(['The export size limit is revised: it stays under 40 MB.']);
  assert.equal(noted.mark, FAIL, 'a note is not a decision about a criterion');
  assert.ok(noted.details.some((d) => d.includes('plan.json records a decision: The export size limit')), 'the note is still shown');
  const named = decide([{ criterion: 'Export **stays under** 15 MB', note: 'The limit is revised to 40 MB.' }]);
  assert.deepEqual([named.mark, named.text], [OK, '1 of 2 met, 1 by a decision of the user'], 'case, emphasis and spaces are ignored');
  assert.ok(named.details.some((d) => d.includes('The limit is revised to 40 MB.')));
  assert.equal(decide([{ criterion: 'loads in under 300 ms', note: 'fine' }]).mark, FAIL, 'a decision naming another criterion does not cover it');
  assert.equal(decide([{ criterion: '15 MB', note: 'too short to name one criterion' }]).mark, FAIL, 'a criterion under 12 characters names nothing');
  assert.equal(decide([{ note: 'no criterion named' }, 'Use Postgres for storage.']).mark, FAIL);
});

test('decisionsOf reads notes and named criteria, and ignores anything else', () => {
  const { notes, decidedFor } = decisionsOf({ decisions: ['a note', { criterion: 'Resume prompt keeps the tag', note: 'T1 did it' }, { criterion: 7 }, null, 3] });
  assert.deepEqual(notes, ['a note', 'T1 did it']);
  assert.equal(decidedFor('Scope item 8, **resume prompt keeps the tag** line: done by T1'), true);
  assert.equal(decidedFor('resume prompt keeps T1 tag'), false);
  assert.equal(decisionsOf({}).decidedFor('anything at all here'), false);
});
