import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPORTER, branchFor, parseVeto } from '../src/crew.js';
import { claimsDecision } from '../src/report.js';
import { fakeCrew, issue } from './fake-crew.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'crew-'));
const read = (file) => readFileSync(file, 'utf8');

test('hands work from role to role and reports it', async () => {
  const { result, run, journal, calls } = await fakeCrew(tempDir());
  assert.equal(result.status, 'finished');
  assert.equal(result.stopReason, 'no eligible issues are left');
  assert.equal(read(calls), 'fix a\nfix b\n');

  const log = read(journal.logFile).trim().split('\n').map((line) => JSON.parse(line));
  const roles = log.filter((line) => line.event === 'handoff').map((line) => line.agent);
  assert.deepEqual(roles, ['scout', 'planner_rules', 'planner', 'fixer', 'verifier', 'fixer', 'verifier', 'scout', 'planner_rules', 'reporter']);

  const report = read(result.reportFile);
  assert.match(report, /Two fixes\./);
  assert.match(report, /pr\/a \(tests passed, gate OK\)/);
  assert.match(report, /2 passed, 0 failed/);
  assert.match(report, /sensitive area/);
  assert.match(report, /vetoed by the planner: needs a decision: 1 \(src\/c\.js\)/);
  assert.equal(run.state.status, 'finished');
});

test('records the test baseline once, before any fix, and hands it to the verifier', async () => {
  const runsDir = tempDir();
  const order = [];
  const seen = [];
  const workspace = {
    testBaseline: async () => {
      order.push('baseline');
      return { failing: ['test/unit/auth.test.js'] };
    },
    fix: async () => {
      order.push('fix');
      return { committed: true };
    },
    verify: async ({ testBaseline }) => {
      seen.push(testBaseline);
      return { passed: true, tests: 'passed', gate: 'OK' };
    }
  };
  const first = await fakeCrew(runsDir, { workspace, config: { maxFixes: 1 } });
  assert.deepEqual(order, ['baseline', 'fix']);
  assert.deepEqual(seen, [['test/unit/auth.test.js']]);
  assert.deepEqual(first.run.state.steps['baseline:tests'], { failing: ['test/unit/auth.test.js'] });
  const second = await fakeCrew(tempDir(), { workspace, config: { ruleAllowlist: ['javascript:S930'] } });
  assert.match(read(second.result.reportFile), /rule is not on the allowlist for this target/);
});

test('counts a fix the verifier skips as skipped, not as an attempt, and logs it', async () => {
  const { result, journal } = await fakeCrew(tempDir(), {
    config: { maxFixes: 1 },
    workspace: { verify: async () => ({ passed: false, skipped: true, tests: 'not run', gate: 'not run', reason: 'isNaN/isFinite swap changes behavior for non-numbers' }) }
  });
  assert.match(read(result.reportFile), /isNaN\/isFinite swap changes behavior for non-numbers: 2/);
  assert.match(read(journal.logFile), /isNaN\/isFinite swap/);
  assert.doesNotMatch(result.stopReason, /limit of 1 verified fixes/);
});

test('stops at the fix limit and lists what was not attempted', async () => {
  const { result, calls } = await fakeCrew(tempDir(), { config: { maxFixes: 1 } });
  assert.equal(read(calls), 'fix a\n');
  assert.match(result.stopReason, /limit of 1 verified fixes/);
  assert.match(read(result.reportFile), /Verified fixes: 1\. Attempts: 1\./);
  assert.match(read(result.reportFile), /Approved but not attempted\n\n- javascript:S1128 in src\/b\.js/);
});

test('opens nothing when local tests fail and labels a fix whose tests did not run unverified', async () => {
  const verdicts = {
    a: { passed: false, tests: 'failed', gate: 'not run', reason: 'the tests failed, beyond the baseline: x' },
    b: { passed: false, tests: 'not run', gate: 'not run', reason: 'the test runner could not start' }
  };
  const published = [];
  const { result } = await fakeCrew(tempDir(), {
    workspace: {
      verify: async ({ issue: item }) => verdicts[item.key],
      publish: async () => published.push('x')
    }
  });
  const report = read(result.reportFile);
  assert.equal(published.length, 0);
  assert.match(report, /src\/a\.js: the tests failed, beyond the baseline: x/);
  assert.match(report, /- unverified: javascript:S1128 in src\/b\.js: the test runner could not start/);
  assert.match(report, /Unverified, look at local branch `crew\/b`/);
});

test('does not count unverified fixes toward MAX_FIXES and leaves no ready pull request for them', async () => {
  const outcomes = {
    a: { status: 'unverified', url: 'https://github.example/pr/a', tests: 'passed', gate: 'not run', reason: 'the checks did not finish' },
    b: { status: 'pull_request', url: 'https://github.example/pr/b', tests: 'passed', gate: 'not run' }
  };
  const { result, calls } = await fakeCrew(tempDir(), {
    issues: [issue('a', 'src/a.js'), issue('b', 'src/b.js'), issue('d', 'src/d.js')],
    config: { maxFixes: 1 },
    workspace: { publish: async ({ issue: item }) => outcomes[item.key] ?? { status: 'pull_request', url: 'ready', tests: 'passed', gate: 'OK' } }
  });
  assert.equal(read(calls), 'fix a\nfix b\nfix d\n');
  assert.match(result.stopReason, /limit of 1 verified fixes/);
  const report = read(result.reportFile);
  assert.match(report, /unverified: javascript:S1128 in src\/a\.js: the checks did not finish/);
  assert.match(report, /unverified: javascript:S1128 in src\/b\.js: the tests or the quality gate did not run/);
  assert.doesNotMatch(report, /Review and merge: https:\/\/github\.example\/pr\/[ab]\b/);
  assert.match(report, /Review and merge: ready/);
});

test('MAX_ATTEMPTS ends a run of failed attempts, and the end reason does not claim a fix', async () => {
  const { result } = await fakeCrew(tempDir(), {
    config: { maxFixes: 5, maxAttempts: 2 },
    workspace: { fix: async () => ({ committed: false, reason: 'Tirion exited 1 (permission_fail): permission shell "npm test"' }) }
  });
  assert.match(result.stopReason, /limit of 2 attempts was reached \(0 verified\)/);
  assert.doesNotMatch(result.stopReason, /fixes/);
  assert.match(read(result.reportFile), /Verified fixes: 0\. Attempts: 2\./);
  assert.match(read(result.reportFile), /permission shell "npm test"/);
});

test('asks Gemini for the facts of the run only, with no time of day', () => {
  assert.doesNotMatch(REPORTER, /^Summarise last night/);
  assert.match(REPORTER, /Never mention a time of day/);
  assert.match(REPORTER, /only facts stated in the log/);
});

test('reports a closed pull request and its deleted branch as failed', async () => {
  const { result } = await fakeCrew(tempDir(), {
    config: { maxFixes: 1 },
    workspace: { publish: async () => ({ status: 'failed', url: 'https://github.example/pr/a', tests: 'passed', gate: 'ERROR', reason: 'the quality gate failed: new_coverage', closed: true, branchDeleted: true }) }
  });
  assert.match(read(result.reportFile), /new_coverage \(tests passed, gate ERROR; pull request closed, fix branch deleted: https:\/\/github\.example\/pr\/a\)/);
});

test('records a broken fix or publish and carries on', async () => {
  const { result } = await fakeCrew(tempDir(), {
    workspace: {
      fix: async ({ issue: item }) => {
        if (item.key === 'a') throw new Error('worktree exploded');
        return { committed: true };
      },
      publish: async () => {
        throw new Error('GitHub answered 403');
      }
    }
  });
  const report = read(result.reportFile);
  assert.match(report, /src\/a\.js: worktree exploded/);
  assert.match(report, /could not be reviewed: GitHub answered 403/);
});

test('skips issues that already have a pull request or share a file', async () => {
  const { result, calls } = await fakeCrew(tempDir(), {
    issues: [issue('a', 'src/a.js'), issue('a2', 'src/a.js'), issue('b', 'src/b.js')],
    github: { findPullRequest: async (branch) => (branch === 'crew/b' ? 'url' : undefined) }
  });
  assert.equal(read(calls), 'fix a\n');
  const report = read(result.reportFile);
  assert.match(report, /another fix in this file/);
  assert.match(report, /already has a pull request/);
});

test('stops cleanly on the daily quota and finishes on the next start', async () => {
  const runsDir = tempDir();
  let exhausted = false;
  const first = await fakeCrew(runsDir, {
    turns: [() => {
      exhausted = true;
      throw new Error('quota');
    }],
    gate: { usage: () => ({ count: 500 }), get exhausted() { return exhausted; } }
  });
  assert.equal(first.result.status, 'stopped');
  assert.match(first.result.stopReason, /daily quota/);
  assert.ok(!existsSync(first.calls));
  assert.match(read(first.result.reportFile), /daily quota/);

  const second = await fakeCrew(runsDir);
  assert.equal(second.run.state.runId, first.run.state.runId);
  assert.equal(second.result.status, 'finished');
  assert.equal(read(second.calls), 'fix a\nfix b\n');
});

test('a crew killed in the middle of a fix resumes without repeating finished work', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'calls.txt');
  const script = `
    import { appendFileSync } from 'node:fs';
    import { fakeCrew } from ${JSON.stringify(new URL('./fake-crew.js', import.meta.url).href)};
    await fakeCrew(${JSON.stringify(runsDir)}, { workspace: { fix: async ({ issue }) => {
      appendFileSync(${JSON.stringify(marker)}, 'fix ' + issue.key + '\\n');
      if (issue.key === 'b') await new Promise(() => setInterval(() => {}, 1000));
      return { committed: true };
    } } });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  for (const started = Date.now(); !(existsSync(marker) && read(marker).includes('fix b')); ) {
    assert.ok(child.exitCode === null && Date.now() - started < 30_000, 'child never reached the second fix');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill('SIGKILL');
  await exited;

  const { result, run } = await fakeCrew(runsDir);
  assert.equal(result.status, 'finished');
  assert.equal(read(marker), 'fix a\nfix b\nfix b\n');
  assert.equal(run.state.steps['done:a'].status, 'pull_request');
  assert.equal(run.state.steps['done:b'].status, 'pull_request');
});

test('writes the report without a summary when that call fails', async () => {
  const approve = () => ({ content: '{"veto":[]}' });
  const refuse = () => {
    throw new Error('model down');
  };
  const { result, journal } = await fakeCrew(tempDir(), { turns: [approve, refuse] });
  assert.equal(result.status, 'finished');
  assert.doesNotMatch(read(result.reportFile), /## Summary/);
  assert.match(read(journal.logFile), /without a summary/);
});

test('a summary that claims something was merged, approved or reviewed is replaced by a fixed one from the log counts', async () => {
  const approve = () => ({ content: '{"veto":[]}' });
  for (const claim of ['Both fixes were merged.', 'The owner APPROVED the changes.', 'All of it was Reviewed.']) {
    const { result, journal } = await fakeCrew(tempDir(), { turns: [approve, () => ({ content: claim })] });
    const report = read(result.reportFile);
    assert.doesNotMatch(report, new RegExp(claim.replace('.', '\\.')));
    assert.match(report, /## Summary[^\n]*\n\nThe run ended because no eligible issues are left\. It made 3 verified fixes/);
    assert.match(read(journal.logFile), /summary_rejected/);
  }
  const ok = await fakeCrew(tempDir(), { turns: [approve, () => ({ content: 'Three draft pull requests are waiting.' })] });
  assert.match(read(ok.result.reportFile), /Three draft pull requests are waiting\./);
  assert.equal(claimsDecision('unreviewed and emerged'), false);
  assert.equal(claimsDecision(undefined), false);
  assert.equal(claimsDecision('Nothing was merged'), true);
});

test('handles a long hostile planner reply quickly', () => {
  const started = performance.now();
  for (const text of ['{'.repeat(200_000), '}'.repeat(200_000), `}${'x'.repeat(200_000)}{`]) {
    assert.equal(parseVeto(text, new Set()), null);
  }
  assert.ok(performance.now() - started < 1000);
});

test('reads planner replies and names branches safely', () => {
  const keys = new Set(['a']);
  assert.deepEqual(parseVeto('```json\n{"veto":[{"key":"a","reason":"r"},{"key":"zz","reason":"r"}]}\n```', keys), [{ key: 'a', reason: 'r' }]);
  assert.equal(parseVeto('looks fine to me', keys), null);
  assert.equal(branchFor('AY:x/..y'), 'crew/AY-x---y');
});
