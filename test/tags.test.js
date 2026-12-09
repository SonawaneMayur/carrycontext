// Lineage tags (cc-xxxxxx) and topic tags (#words): see docs/LINEAGE.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sandbox } = require('./helpers/env');

const env = sandbox();
const { tagOf, isTag, keys, headerTag, topicTags, topicWord, formatTopics, projectPath, TAG_RE, ALPHABET } = require('../src/core/graph/tags');
test.after(() => env.cleanup());

test('the tags plan lineage-2026-12 gave out come out exactly', () => {
  assert.equal(tagOf(keys.session('claude', '8f01aa46-5dd3-4b9a-b1a4-827cb28c21c1')), 'cc-mzatpq');
  assert.equal(tagOf(keys.plan('lineage-2026-12')), 'cc-trn2vx');
  assert.equal(tagOf(keys.task('lineage-2026-12', 'T1')), 'cc-8583p0');
  assert.equal(tagOf(keys.task('lineage-2026-12', 'T8')), 'cc-j7smw9');
});

test('a tag is the same everywhere, and its 8-character form begins with its 6-character form', () => {
  const key = keys.thread('3f2b8c1e-0000-4000-8000-000000000000');
  assert.equal(tagOf(key), tagOf(key));
  assert.ok(tagOf(key, 8).startsWith(tagOf(key)));
  assert.equal(tagOf(key, 8).length, 11);
  assert.equal(keys.external('https://example.com/x'), 'external:https://example.com/x');
  assert.equal(keys.handoff('branches/main/handoffs/a.md'), 'handoff:branches/main/handoffs/a.md');
  assert.equal(ALPHABET.length, 32);
  assert.doesNotMatch(ALPHABET, /[ilou]/);
});

test('the tag pattern accepts 6 or 8 Crockford characters and nothing else', () => {
  for (const ok of ['cc-mzatpq', 'cc-8583p0', 'cc-7jjxfexg', 'cc-000000']) assert.ok(isTag(ok), ok);
  const bad = ['cc-mzatp', 'cc-mzatpq1', 'cc-mzatpqxyz', 'cc-MZATPQ', 'cc-mzatpi', 'cc-mzatpl', 'cc-mzatpo', 'cc-mzatpu', 'xx-mzatpq', ' cc-mzatpq', 'cc-mzatpq ', '', null, 42];
  for (const no of bad) assert.ok(!isTag(no), String(no));
  assert.ok(TAG_RE.test('cc-mzatpq'));
});

test("headerTag reads a handoff's Tag line, from its header only", () => {
  const doc = '# Handoff: app\n\n- **Session:** x\n- **Tag:** cc-mzatpq\n- **Parent:** cc-8583p0\n\n## Goal\n\n- **Tag:** cc-trn2vx\n';
  assert.equal(headerTag(doc), 'cc-mzatpq');
  assert.equal(headerTag('# Handoff\n\n## Goal\n\n- **Tag:** cc-trn2vx\n'), '', 'a Tag line inside a section is not the header');
  assert.equal(headerTag('- **Tag:** cc-nope'), '');
  assert.equal(headerTag(''), '');
  assert.equal(headerTag(undefined), '');
});

test('topic tags: module names, top folders and goal words, most telling first, at most 5', () => {
  const cwd = env.project();
  const topics = topicTags(
    {
      edited: ['src/core/graph/store.js', 'src/core/graph/jsonl.js', 'test/graph.test.js', 'src/core/index.js', '.github/workflows/ci.yml'],
      read: ['src/core/catalog.js'],
      goal: 'Please add the lineage graph store for the handoffs',
    },
    { cwd },
  );
  assert.ok(topics.length <= 5);
  assert.deepEqual(topics.slice(0, 3), ['graph', 'store', 'jsonl']);
  assert.ok(!topics.includes('index') && !topics.includes('src') && !topics.includes('core') && !topics.includes('please'), topics.join(' '));
  assert.equal(formatTopics(['graph', 'store']), '#graph #store');
  assert.deepEqual(topicTags({}, { cwd }), []);
});

test('topic tags never carry a secret, a home path or a stop word', () => {
  const cwd = env.project();
  const key = 'sk-ant-api03-' + 'A'.repeat(40);
  const topics = topicTags({ edited: [`${key}.js`, '../outside/thing.js', '~/notes/private.md'], goal: `use ${key} with the token and also the` }, { cwd });
  assert.ok(!topics.some((t) => /sk-ant|aaaa|outside|private|notes/.test(t)), topics.join(' '));
  assert.equal(topicWord('claudeHooks'), 'claude-hooks');
  assert.equal(topicWord('the'), '');
  assert.equal(topicWord('12345'), '', 'digits only');
  assert.equal(topicWord('x'.repeat(31)), '', 'too long');
});

test('projectPath: project-relative with forward slashes, or empty outside the project', () => {
  const cwd = env.project();
  assert.equal(projectPath(cwd, `${cwd}/src/a.js`), 'src/a.js');
  assert.equal(projectPath(cwd, './src/b.js'), 'src/b.js');
  assert.equal(projectPath(cwd, '/elsewhere/c.js'), '');
  assert.equal(projectPath(cwd, '../d.js'), '');
  assert.equal(projectPath(cwd, cwd), '');
});
