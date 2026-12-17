import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effortMinutes, rankIssues } from '../src/rank.js';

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

test('keeps the path and flags security issues', () => {
  const [plain] = rankIssues([issue('a', 'CODE_SMELL', 'MINOR', '1min')]);
  assert.equal(plain.path, 'src/a.js');
  assert.equal(plain.security, false);
  assert.equal(plain.line, null);
  const [risky] = rankIssues([issue('b', 'BUG', 'MINOR', '1min', { impacts: [{ softwareQuality: 'SECURITY' }] })]);
  assert.equal(risky.security, true);
});
