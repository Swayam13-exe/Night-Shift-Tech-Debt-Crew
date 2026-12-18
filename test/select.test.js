import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasTests, selectSafe } from '../src/select.js';

const files = [
  'src/cart.js', 'src/price.js', 'src/lonely.js', 'src/auth/login.js', 'dist/out.js', 'README.md',
  'test/cart.test.js', 'test/money.test.js', 'pkg/test_tool.py', 'pkg/tool.py'
];
const sources = { 'test/money.test.js': "import { total } from '../src/price.js';" };
const readFile = (path) => sources[path] ?? '';

const candidate = (path, extra = {}) => ({
  key: path, path, rule: 'javascript:S3358', severity: 'MAJOR', minutes: 5, security: false, ...extra
});

test('finds tests by name or by import', () => {
  assert.ok(hasTests('src/cart.js', files, readFile));
  assert.ok(hasTests('src/price.js', files, readFile));
  assert.ok(hasTests('pkg/tool.py', files, readFile));
  assert.ok(!hasTests('src/lonely.js', files, readFile));
});

test('reads every import form', () => {
  for (const source of ["from '../src/price.js'", "import('../src/price.js')", "require ( '../src/price.js' )", "import\n'../src/price.js'"]) {
    assert.ok(hasTests('src/price.js', ['test/x.test.js'], () => source), source);
  }
});

test('handles long hostile test sources and paths quickly', () => {
  const started = performance.now();
  for (const source of [`from${' '.repeat(100_000)}x`, 'import('.repeat(20_000), `require${'('.repeat(100_000)}`]) {
    assert.equal(hasTests('src/price.js', ['test/x.test.js'], () => source), false);
  }
  const paths = [`${'a/'.repeat(5_000)}x.js`, `${'.min'.repeat(5_000)}/x.js`, `${'.test.'.repeat(1_000)}/x.js`, `${'test_'.repeat(2_000)}/x.js`];
  selectSafe(paths.map((path) => candidate(path)), { files: paths, readFile, maxMinutes: 15 });
  assert.ok(performance.now() - started < 2000);
});

test('takes only allowlisted rules, and S7773 needs a test like any other', () => {
  const allowedRules = ['javascript:S7773', 'javascript:S930'];
  const { selected, skipped } = selectSafe([
    candidate('src/cart.js', { key: 'number', rule: 'javascript:S7773' }),
    candidate('src/cart.js', { key: 'args', rule: 'javascript:S930' }),
    candidate('src/cart.js', { key: 'regex', rule: 'javascript:S5852' }),
    candidate('src/cart.js', { key: 'mechanical', rule: 'javascript:S1128' }),
    candidate('src/lonely.js', { key: 'untested', rule: 'javascript:S7773' })
  ], { files, readFile, maxMinutes: 15, allowedRules });
  assert.deepEqual(selected.map((item) => item.key), ['number', 'args']);
  const reasons = Object.fromEntries(skipped.map((item) => [item.key, item.reason]));
  assert.match(reasons.regex, /allowlist/);
  assert.match(reasons.mechanical, /allowlist/);
  assert.match(reasons.untested, /no tests/);
});

test('selects only safe issues and gives a reason for each skip', () => {
  const { selected, skipped } = selectSafe([
    candidate('src/cart.js'),
    candidate('src/lonely.js', { key: 'mechanical', rule: 'javascript:S1128' }),
    candidate('src/cart.js', { key: 'security', security: true }),
    candidate('src/cart.js', { key: 'blocker', severity: 'BLOCKER' }),
    candidate('src/cart.js', { key: 'slow', minutes: 60 }),
    candidate('src/gone.js'),
    candidate('README.md'),
    candidate('test/cart.test.js'),
    candidate('dist/out.js'),
    candidate('src/auth/login.js'),
    candidate('src/lonely.js')
  ], { files, readFile, maxMinutes: 15 });

  assert.deepEqual(selected.map((item) => item.key), ['src/cart.js', 'mechanical']);
  const reasons = Object.fromEntries(skipped.map((item) => [item.key, item.reason]));
  assert.match(reasons.security, /security/);
  assert.match(reasons.blocker, /blocker/);
  assert.match(reasons.slow, /15 minutes/);
  assert.match(reasons['src/gone.js'], /not in the repository/);
  assert.match(reasons['README.md'], /not a source/);
  assert.match(reasons['test/cart.test.js'], /test file/);
  assert.match(reasons['dist/out.js'], /generated/);
  assert.match(reasons['src/auth/login.js'], /sensitive/);
  assert.match(reasons['src/lonely.js'], /no tests/);
});
