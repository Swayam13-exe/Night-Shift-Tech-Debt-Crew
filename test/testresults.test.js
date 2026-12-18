import assert from 'node:assert/strict';
import { test } from 'node:test';
import { looksLikeTmpRace, newFailures, parseFailures } from '../src/testresults.js';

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

test('finds failures beyond the baseline and the tmp race', () => {
  assert.deepEqual(newFailures(['a', 'b'], ['a']), ['b']);
  assert.ok(looksLikeTmpRace("ENOENT: no such file '/x/tmp-12/y'"));
  assert.ok(!looksLikeTmpRace('attempt-1 failed'));
});
