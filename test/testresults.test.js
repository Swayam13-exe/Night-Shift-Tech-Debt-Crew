import assert from 'node:assert/strict';
import { test } from 'node:test';
import { looksLikeTmpRace, newFailures, parseFailures, specName, tapName } from '../src/testresults.js';

const spec = [
  '▶ suite',
  '  ✔ fine (1.2ms)',
  '  ✖ broken thing (0.5ms)',
  '▶ suite (3ms)',
  '✖ test\\unit\\auth.test.js (20ms)',
  'ℹ fail 2',
  '✖ failing tests:',
  '✖ broken thing (0.5ms)'
].join('\n');

test('reads failing tests from spec and TAP output', () => {
  assert.deepEqual(parseFailures(spec), ['broken thing', 'test/unit/auth.test.js']);
  assert.deepEqual(parseFailures('ok 1 - a\nnot ok 2 - b # TODO\n    not ok 1 - c'), ['b', 'c']);
  assert.deepEqual(parseFailures('\u001B[31m✖ red\u001B[39m (1ms)'), ['red']);
  assert.deepEqual(parseFailures(undefined), []);
});

test('keeps the exact old reading of spec and TAP lines', () => {
  assert.equal(specName('  ✖ name (12ms)'), 'name');
  assert.equal(specName('✖ name (1.5ms)  '), 'name');
  assert.equal(specName('✖ name'), 'name');
  assert.equal(specName('✖ (5ms)'), '(5ms)');
  assert.equal(specName('✖ a (1ms) (2ms)'), 'a (1ms)');
  assert.equal(specName('✖ a (fast)'), 'a (fast)');
  assert.equal(specName('✖name'), undefined);
  assert.equal(specName('✔ ok'), undefined);
  assert.equal(tapName('not ok 3 - name # note'), 'name');
  assert.equal(tapName('    not ok 1 - c'), 'c');
  assert.equal(tapName('not ok 2 - a#b'), 'a#b');
  assert.equal(tapName('not ok 2 - # x'), '# x');
  assert.equal(tapName('not ok x - c'), undefined);
  assert.deepEqual(parseFailures('✖ b\n✖ a\n✖ B'), ['B', 'a', 'b']);
});

test('reads very long hostile lines quickly', () => {
  const started = performance.now();
  for (const line of [`✖ ${' '.repeat(200_000)}x`, `✖ a${' (1'.repeat(100_000)}`, `✖ ${'a '.repeat(100_000)}(`, `not ok 1 - ${' '.repeat(200_000)}`, `not ok 1 - a${' #'.repeat(100_000)}`, `not ok 1 - ${'#'.repeat(200_000)}`]) {
    parseFailures(line);
  }
  assert.ok(performance.now() - started < 1000);
});

test('finds failures beyond the baseline and the tmp race', () => {
  assert.deepEqual(newFailures(['a', 'b'], ['a']), ['b']);
  assert.ok(looksLikeTmpRace("ENOENT: no such file '/x/tmp-12/y'"));
  assert.ok(!looksLikeTmpRace('attempt-1 failed'));
});
