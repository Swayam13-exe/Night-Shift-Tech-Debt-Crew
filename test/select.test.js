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
