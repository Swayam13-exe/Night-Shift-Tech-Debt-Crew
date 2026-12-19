import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effortMinutes, rankCoverage, rankIssues, uncoveredRanges } from '../src/rank.js';

const issue = (key, type, severity, effort, extra = {}) => ({
  key, type, severity, effort, rule: 'javascript:S1', component: 'o_r:src/a.js', message: 'm', ...extra
});

test('reads SonarQube effort text', () => {
  assert.equal(effortMinutes('5min'), 5);
  assert.equal(effortMinutes('1h30min'), 90);
  assert.equal(effortMinutes('1d'), 480);
  assert.equal(effortMinutes(undefined), Number.MAX_SAFE_INTEGER);
});

test('handles long hostile effort text quickly', () => {
  const started = performance.now();
  assert.equal(effortMinutes('1'.repeat(200_000)), Number.MAX_SAFE_INTEGER);
  assert.equal(effortMinutes(`${'1'.repeat(200_000)}x`), Number.MAX_SAFE_INTEGER);
  assert.ok(performance.now() - started < 1000);
});

test('ranks bugs first, then severity, then effort, then key', () => {
  const ranked = rankIssues([
    issue('smell-major', 'CODE_SMELL', 'MAJOR', '2min'),
    issue('smell-slow', 'CODE_SMELL', 'CRITICAL', '1h'),
    issue('smell-b', 'CODE_SMELL', 'CRITICAL', '5min'),
    issue('smell-a', 'CODE_SMELL', 'CRITICAL', '5min'),
    issue('unknown', 'OTHER', 'BLOCKER', '1min'),
    issue('bug', 'BUG', 'MINOR', '30min')
  ]);
  assert.deepEqual(ranked.map((item) => item.key), ['bug', 'smell-a', 'smell-b', 'smell-slow', 'smell-major', 'unknown']);
});

const file = (path, uncovered, extra = []) => ({
  key: `o_r:${path}`, path,
  measures: [{ metric: 'uncovered_lines', value: String(uncovered) }, { metric: 'lines_to_cover', value: '100' }, ...extra]
});

test('ranks files by uncovered lines, then path, and drops unreadable counts', () => {
  const ranked = rankCoverage([
    file('lib/b.js', 12), file('lib/a.js', 12), file('lib/big.js', 90, [{ metric: 'coverage', value: '10.0' }]),
    { key: 'o_r:lib/none.js', measures: [] }, file('lib/small.js', 3)
  ]);
  assert.deepEqual(ranked.map((item) => item.path), ['lib/big.js', 'lib/a.js', 'lib/b.js', 'lib/small.js']);
  assert.deepEqual(ranked[0], { path: 'lib/big.js', uncoveredLines: 90, linesToCover: 100, coverage: 10 });
  assert.equal(ranked[1].coverage, null);
  assert.equal(rankCoverage([{ key: 'o_r:x/y.js', measures: [{ metric: 'uncovered_lines', value: '5' }] }])[0].path, 'x/y.js');
});

test('breaks ties by plain character order, not locale', () => {
  const ranked = rankCoverage([file('lib/b.js', 5), file('lib/B.js', 5), file('lib/a.js', 5)]);
  assert.deepEqual(ranked.map((item) => item.path), ['lib/B.js', 'lib/a.js', 'lib/b.js']);
});

test('turns line hit data into uncovered ranges', () => {
  assert.deepEqual(uncoveredRanges('1=1;2=0;3=0;4=2;7=0;8=0;9=0;12=0'), [{ from: 2, to: 3 }, { from: 7, to: 9 }, { from: 12, to: 12 }]);
  assert.deepEqual(uncoveredRanges(undefined), []);
  assert.deepEqual(uncoveredRanges('x=0;3=1'), []);
});

test('keeps the path and flags security issues', () => {
  const [plain] = rankIssues([issue('a', 'CODE_SMELL', 'MINOR', '1min')]);
  assert.equal(plain.path, 'src/a.js');
  assert.equal(plain.security, false);
  assert.equal(plain.line, null);
  const [risky] = rankIssues([issue('b', 'BUG', 'MINOR', '1min', { impacts: [{ softwareQuality: 'SECURITY' }] })]);
  assert.equal(risky.security, true);
});
